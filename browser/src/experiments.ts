import {
  MAX_ENVELOPE_EXPERIMENT_KEY_LENGTH,
  MAX_ENVELOPE_EXPERIMENTS_PER_EVENT,
} from './envelope.js';
import { RESERVED_EVENT_PREFIX } from './envelope.js';
import { isTestWriteKey } from './keys.js';
import {
  DEFAULT_ASSIGN_ENDPOINT,
  type ExperimentResult,
  type ExperimentStatus,
} from './experiment-result.js';
import type { SessionIdMode } from './session.js';
import type { Store } from './storage.js';

/**
 * `getExperiment()`. It asks the assignment service for every experiment at once,
 * caches the answers, records the exposure the first time a participant reaches
 * one, and stamps the variant on this device's later events.
 *
 * **One request per visitor per session answers every experiment**: the SDK asks
 * with no names at start-up, after `identify()` and after `reset()`, and the
 * service answers with every active and finished experiment, marked `complete`.
 * A page then never waits on the call that needs an answer — the alternative,
 * asking by name on that call, quietly gives a visitor far from the edge the
 * default variant, uncounted, whenever the first request is slow. Fetching is
 * not an exposure: nothing is recorded until the code asks.
 *
 * The cache is `localStorage`, beside the queue, because an assignment is
 * derivable: a per-origin cache can cost a refetch and never a split, which is
 * the opposite of the argument that keeps the ids in a cookie. It holds no rule
 * and no hash. Every number here is a deliberate choice.
 */

export { DEFAULT_ASSIGN_ENDPOINT };
export type { ExperimentResult, ExperimentStatus };

export const EXPERIMENTS_KEY = 'togo.experiments';

/** Past this a call resolves as `unavailable`; a later answer still fills the cache. */
const TIMEOUT_MS = 800;

/** The Worker's `ASSIGNMENT_MAX_EXPERIMENTS`: above it the request is refused whole. */
const MAX_NAMES_PER_REQUEST = 50;

/** A device offline for a while must not turn every `track()` into a refresh attempt. */
const REFRESH_INTERVAL_MS = 60_000;

export interface ExperimentOptions {
  /**
   * Not needed: the SDK fetches every experiment the project runs, once per
   * session. Still accepted, and does nothing more.
   */
  experiments?: string[];
  /** Where assignments come from. Defaults to the production Worker. */
  assignEndpoint?: string;
}

export interface Experiments {
  get(name: string): Promise<ExperimentResult>;
  /** Fetch the complete set unless a fresh one is stored. Never an exposure. */
  prefetch(): void;
  /** The stamp for an ordinary event tracked now, or `undefined` for none. */
  stampFor(eventName: string): Record<string, string> | undefined;
  /** Forget everything, for consent withdrawal. */
  clear(): void;
  /** For `reset()`: answers and stamps go, the record of who has entered stays. */
  forgetIdentity(): void;
}

interface ExperimentIds {
  anonymousId: string;
  deviceId: string;
  userId?: string;
}

export interface ExperimentDeps {
  writeKey: string;
  store: Store;
  endpoint: string;
  sessionMode: SessionIdMode;
  sessionId(): string | undefined;
  /**
   * The ids a request carries; `undefined` when consent withholds or the client
   * is off. `peek`: only ids that already exist, never minted — what the
   * complete fetch reads, because fetching must not be the first write.
   */
  ids(peek?: boolean): ExperimentIds | undefined;
  /** Send `$experiment_entered`. */
  enter(name: string, variant: string): void;
}

/** When an answer was fetched, how long it lives, and in which session. */
interface Fetched {
  at: number;
  ttl: number;
  /** The session it was fetched in. Absent means none existed yet; adopted by the next read. */
  ses?: string;
}

interface Entry extends Fetched {
  status: ExperimentStatus;
  variant: string | null;
  participating: boolean;
  unit?: ExperimentUnit;
}

/**
 * What is persisted, keyed by the ids: a new anonymous id starts over, and a new
 * `userId` keeps the record of what this device entered but drops the answers,
 * since `identify()` must refetch without counting anyone twice.
 */
interface Doc {
  a?: string;
  u?: string;
  e: Record<string, Entry>;
  /**
   * Present when `e` is the service's COMPLETE set, fetched then: a name missing
   * from it does not exist. Only a response marked `complete` sets it, because a
   * name missing from a named answer was only not asked.
   */
  c?: Fetched;
  /** Entered and still stamped: name → variant. */
  x: Record<string, string>;
  /**
   * The once-only record, `name:hash of the unit's value`. Apart from the stamps
   * because it must outlive `reset()`: a `device_id` or returning `user_id` is the
   * same unit afterwards, and a second entry would count it twice. Hashed so that
   * a `userId` is not left on the device after logout.
   */
  n?: Record<string, 1>;
}

type ExperimentUnit = 'anonymous_id' | 'user_id' | 'device_id';

/** Enough of them that a shared device keeps its record; few enough to stay small. */
const MAX_ENTERED_RECORDS = 200;

function hashUnit(value: string): string {
  let hash = 5381;
  for (let i = 0; i < value.length; i++) hash = (Math.imul(hash, 33) + value.charCodeAt(i)) | 0;
  return (hash >>> 0).toString(36);
}

function emptyDoc(ids?: ExperimentIds): Doc {
  return { a: ids?.anonymousId, u: ids?.userId, e: {}, x: {} };
}

export function createExperiments(deps: ExperimentDeps): Experiments {
  const test = isTestWriteKey(deps.writeKey);
  // A test key caches nothing and its stamp lasts the page load, so every
  // call under it shows the assignment service's current answer.
  let memory = emptyDoc();
  const seenThisPage = new Set<string>();
  const live = new Map<string, Promise<Entry | undefined>>();
  let batch: { names: Set<string>; done: Promise<Map<string, Entry> | undefined> } | undefined;
  /** The complete fetch in flight, and whose: every later call joins it. */
  let full: { key: string; done: Promise<unknown> } | undefined;
  let nextRefreshAt = 0;

  function load(ids: ExperimentIds): Doc {
    if (test) return memory;
    let doc: Doc | undefined;
    try {
      doc = JSON.parse(deps.store.read(EXPERIMENTS_KEY) ?? 'null') as Doc;
    } catch {
      // A corrupt record is a refetch, not an exception on the customer's page.
    }
    if (
      !doc ||
      typeof doc.e !== 'object' ||
      typeof doc.x !== 'object' ||
      doc.a !== ids.anonymousId
    ) {
      return { ...emptyDoc(ids), ...(doc?.n ? { n: doc.n } : {}) };
    }
    if (doc.u !== ids.userId) {
      doc.u = ids.userId;
      doc.e = {};
      delete doc.c;
    }
    return doc;
  }

  function save(doc: Doc): void {
    if (!test) deps.store.write(EXPERIMENTS_KEY, JSON.stringify(doc));
  }

  function fresh(doc: Doc, entry: Fetched, now: number): boolean {
    if (now < entry.at || now - entry.at >= entry.ttl * 1000) return false;
    if (deps.sessionMode !== 'sdk') return true;
    const current = deps.sessionId();
    if (entry.ses === undefined) {
      if (current !== undefined) {
        entry.ses = current;
        save(doc);
      }
      return true;
    }
    return entry.ses === current;
  }

  /** Is the stored set complete and current? Never under a test key: nothing sets `c` there. */
  function haveAll(doc: Doc, now: number): boolean {
    return doc.c !== undefined && fresh(doc, doc.c, now);
  }

  /**
   * Ask, and save what comes back. `names` absent is the complete set: saved
   * whole, and only from a response that says it is complete, because a name
   * missing from a named answer was only not asked. `ping` saves nothing: the
   * request is only so the service sees the call. Resolves either way: a
   * failure leaves whatever was stored.
   */
  async function send(
    ids: ExperimentIds,
    names?: string[],
    ping?: boolean,
  ): Promise<Map<string, Entry> | undefined> {
    const out = new Map<string, Entry>();
    let i = 0;
    do {
      let body: { maxAgeSeconds?: unknown; complete?: unknown; assignments?: unknown };
      try {
        const response = await fetch(`${deps.endpoint}/v1/assignments`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Write-Key': deps.writeKey },
          body: JSON.stringify(
            names ? { ...ids, experiments: names.slice(i, i + MAX_NAMES_PER_REQUEST) } : ids,
          ),
        });
        if (!response.ok) return out;
        body = (await response.json()) as typeof body;
      } catch {
        return out; // Offline is normal here, and a garbled body the same: `unavailable`.
      }
      // The answer belongs to the ids it was asked for. A reset or identify() that
      // landed while it was in flight means someone else's variant.
      const current = deps.ids();
      if (
        !current ||
        current.anonymousId !== ids.anonymousId ||
        current.userId !== ids.userId ||
        typeof body.assignments !== 'object' ||
        body.assignments === null ||
        (!names && body.complete !== true) ||
        ping
      ) {
        return out;
      }
      const ses = deps.sessionMode === 'sdk' ? deps.sessionId() : undefined;
      const fetched: Fetched = {
        at: Date.now(),
        ttl: typeof body.maxAgeSeconds === 'number' ? body.maxAgeSeconds : 0,
        ...(ses ? { ses } : {}),
      };
      const doc = load(ids);
      if (!names) {
        doc.e = {};
        doc.c = fetched;
      }
      for (const [name, value] of Object.entries(body.assignments)) {
        const answer = value as Entry | null;
        if (typeof answer?.status !== 'string') continue; // A drifted body: `unavailable`.
        const entry: Entry = { ...answer, ...fetched };
        out.set(name, entry);
        doc.e[name] = entry;
        // The only thing that ends a stamp.
        if (entry.status === 'finished') delete doc.x[name];
      }
      save(doc);
      i += MAX_NAMES_PER_REQUEST;
    } while (names && i < names.length);
    return out;
  }

  /** The complete fetch for these ids: the one in flight, or a new one. */
  function fetchAll(ids: ExperimentIds | undefined): Promise<unknown> | undefined {
    if (test || !ids) return undefined;
    const key = JSON.stringify([ids.anonymousId, ids.userId]);
    if (full?.key === key) return full.done;
    const current = { key, done: send(ids) };
    full = current;
    const settled = () => {
      if (full === current) full = undefined;
    };
    current.done.then(settled, settled);
    return current.done;
  }

  /**
   * A NAMED request: a test key's every call. One request per tick and one in
   * flight per name. Under a test key a later
   * tick is a new request, so a forced variant is seen at once; the coalescing
   * within a tick still applies, since that is one call site's burst and not a
   * cache.
   */
  function ask(name: string): Promise<Entry | undefined> {
    const known = live.get(name);
    if (known && !test) return known;
    if (!batch) {
      const names = new Set<string>();
      const next = {
        names,
        done: Promise.resolve().then(() => {
          batch = undefined;
          const ids = deps.ids();
          return ids && send(ids, [...names]);
        }),
      };
      batch = next;
    }
    batch.names.add(name);
    const pending = batch.done.then((answers) => answers?.get(name));
    if (!test) {
      live.set(name, pending);
      const settled = () => {
        if (live.get(name) === pending) live.delete(name);
      };
      pending.then(settled, settled);
    }
    return pending;
  }

  // The store never throws (`storage.ts`); `.catch()` regardless, because an
  // unhandled rejection on a not-awaited call takes a Node process down.
  function prefetch(): void {
    const ids = deps.ids(true);
    if (ids && !test && !haveAll(load(ids), Date.now())) fetchAll(ids)?.catch(() => undefined);
  }

  function timed<T>(promise: Promise<T>): Promise<T | undefined> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(undefined), TIMEOUT_MS);
      const done = (value?: T) => {
        clearTimeout(timer);
        resolve(value);
      };
      promise.then(done, () => done());
    });
  }

  function record(name: string, variant: string, unit: ExperimentUnit = 'anonymous_id'): void {
    if (test) {
      const key = `${name}\u0000${variant}`;
      memory.x[name] = variant;
      if (seenThisPage.has(key)) return;
      seenThisPage.add(key);
    } else {
      const ids = deps.ids();
      if (!ids) return;
      const doc = load(ids);
      doc.x[name] = variant;
      const value =
        unit === 'user_id' ? ids.userId : unit === 'device_id' ? ids.deviceId : ids.anonymousId;
      const key = `${name}:${hashUnit(value ?? '')}`;
      const entered = (doc.n ??= {});
      if (entered[key]) {
        save(doc);
        return;
      }
      entered[key] = 1;
      const keys = Object.keys(entered);
      if (keys.length > MAX_ENTERED_RECORDS) delete entered[keys[0]!];
      save(doc);
    }
    deps.enter(name, variant);
  }

  function answer(name: string, entry: Entry): ExperimentResult {
    const { status, variant, participating, unit } = entry;
    if (participating && variant !== null) record(name, variant, unit);
    return { experiment: name, status, variant, participating };
  }

  return {
    async get(name) {
      const unavailable: ExperimentResult = {
        experiment: name,
        status: 'unavailable',
        variant: null,
        participating: false,
      };
      try {
        if (
          typeof name !== 'string' ||
          name.length === 0 ||
          name.length > MAX_ENVELOPE_EXPERIMENT_KEY_LENGTH
        ) {
          return { ...unavailable, status: 'not_found' };
        }
        const ids = deps.ids();
        if (!ids) return unavailable;
        if (test) {
          const entry = await timed(ask(name));
          return entry ? answer(name, entry) : unavailable;
        }
        /**
         * From the set: an answer, or — from a complete one — `not_found` at once,
         * kept until the set is replaced (a new session, identify(), reset()), so
         * an experiment started meanwhile never flips a visitor mid-session. The
         * name is also sent ONCE by name, in the background, so the service still
         * sees production call a draft; its answer is not kept.
         */
        const read = (waited: boolean): ExperimentResult | undefined => {
          const doc = load(ids);
          const current = haveAll(doc, Date.now());
          const entry = doc.e[name];
          // A stale answer answers at once and refreshes, as it always has.
          if (entry) {
            if (!current) prefetch();
            return answer(name, entry);
          }
          // A name missing from a stale set may be an experiment started since:
          // worth the bounded wait, once.
          if (doc.c === undefined || (!current && !waited)) return undefined;
          const missing: Entry = {
            ...doc.c,
            status: 'not_found',
            variant: null,
            participating: false,
          };
          doc.e[name] = missing;
          save(doc);
          send(ids, [name], true).catch(() => undefined);
          return answer(name, missing);
        };
        const known = read(false);
        if (known) return known;
        // No current set: wait for the fetch in flight, or a new one, for at most
        // TIMEOUT_MS — each call its own bound, every call the same fetch. A stale
        // set answers once it is all there is, as a stale answer always has.
        await timed(fetchAll(ids) ?? Promise.resolve());
        return read(true) ?? unavailable;
      } catch {
        return unavailable;
      }
    },

    prefetch,

    stampFor(eventName) {
      if (eventName.startsWith(RESERVED_EVENT_PREFIX)) return undefined;
      const ids = deps.ids();
      if (!ids) return undefined;
      const doc = load(ids);
      const names = Object.keys(doc.x);
      if (names.length === 0) return undefined;
      // A stamp ends only on a fetched `finished`, so a page that never calls
      // getExperiment() still needs the set refreshed once it goes stale.
      const now = Date.now();
      if (!test && now >= nextRefreshAt && !haveAll(doc, now)) {
        nextRefreshAt = now + REFRESH_INTERVAL_MS;
        fetchAll(ids)?.catch(() => undefined);
      }
      return Object.fromEntries(
        names.slice(0, MAX_ENVELOPE_EXPERIMENTS_PER_EVENT).map((name) => [name, doc.x[name]!]),
      );
    },

    clear() {
      full = undefined;
      memory = emptyDoc();
      seenThisPage.clear();
      deps.store.remove(EXPERIMENTS_KEY);
    },

    forgetIdentity() {
      full = undefined;
      memory = emptyDoc();
      seenThisPage.clear();
      if (test) return;
      let entered: Doc['n'];
      try {
        entered = (JSON.parse(deps.store.read(EXPERIMENTS_KEY) ?? 'null') as Doc | null)?.n;
      } catch {
        // A corrupt record has nothing worth keeping.
      }
      if (entered) deps.store.write(EXPERIMENTS_KEY, JSON.stringify({ e: {}, x: {}, n: entered }));
      else deps.store.remove(EXPERIMENTS_KEY);
    },
  };
}
