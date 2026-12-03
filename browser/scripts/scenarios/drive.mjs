/**
 * Perform planned visitors against the real SDK.
 *
 * Two phases, because the edge corrects device clock skew. It computes
 * `event_time = clientEventTs + (receivedAt − clientSentTs)`, so a device whose
 * whole clock is days behind is a SKEWED device and its events are corrected to
 * now. What lands in the past is an event queued on a device and uploaded
 * later. So:
 *
 *  1. **Offline.** Every step runs at its planned time on a virtual `Date`, and
 *     the network is held: `/v1/events` rejects as offline, which the SDK
 *     already treats as offline and re-queues. Events accumulate with their real
 *     `clientEventTs`. Faking only `Date` is not enough — the SDK schedules a
 *     flush on a real `setTimeout`, and an upload fired mid-scenario carries a
 *     past `clientSentTs` that the edge would correct to now — so the runner also
 *     sets the flush interval past the run and the batch size to one upload,
 *     through the SDKs' internal tuning symbol rather than an option.
 *  2. **Release.** The clock moves to now, the network opens, and every client
 *     flushes. `clientSentTs` is now, and each event lands at its planned time.
 *     A `flush` step is the same release for one device, mid-scenario.
 *
 * **Every response is read here, and the run fails unless each batch was
 * accepted, each expected rejection came back, and nothing else was refused**.
 * The SDK cannot report it: `flush()` never throws, and a `401`
 * disables the client with one console line. Without this a mistyped key is a
 * green run that sent nothing.
 *
 * The SDK is passed in (`init`), so the CLI drives the built `dist/` and the
 * golden test drives `src/` — the same code either way.
 *
 * **A `server` step runs through `@togohq/sdk-node`**, the server SDK, never
 * this one: the person is named on the call (`{ userId }`), and there is no
 * device, session or `identify()`. It is bundled from `../node/src` on first
 * use (`loadServerSdk()`), so this package's clean-checkout test does not depend
 * on the other having been built — both live under `sdks/` and move together.
 */
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { deliveredEvents, MAX_EVENTS_PER_DEVICE } from './format.mjs';

/** Longer than any run: the SDK's own flush timer must never fire during one. */
const HOLD_MS = 24 * 60 * 60 * 1000;

/**
 * Both SDKs' harness-only batching knobs (`src/tuning.ts`): no customer option
 * sets them, by design, so the runner reaches them through the registry symbol.
 */
const TUNING = Symbol.for('togo.tuning');

let serverSdk;
/**
 * `@togohq/sdk-node`'s `init`, bundled from source in memory. Cached: a mix
 * drives thousands of plans through one module.
 */
export async function loadServerSdk() {
  serverSdk ??= (async () => {
    const entry = fileURLToPath(new URL('../../../node/src/index.ts', import.meta.url));
    const result = await build({
      entryPoints: [entry],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'node',
      target: 'node20',
      logLevel: 'silent',
    });
    const code = Buffer.from(result.outputFiles[0].text).toString('base64');
    return (await import(`data:text/javascript;base64,${code}`)).init;
  })();
  return serverSdk;
}

/** The fixture customer's site, under RFC 2606's reserved `.example`. */
const SITE_HOSTNAME = 'app.lumen.example';
/**
 * Every device's zone. Pinned, because the SDK reads `Intl` at `init()` and a
 * golden recorded on a laptop in Los Angeles must re-record in CI in UTC.
 */
const SITE_TIMEZONE = 'America/New_York';

/**
 * A browser client as the loop drives it. `stop()` disables it: a failed upload
 * left a backoff timer that would otherwise fire after the run, through the
 * real `fetch`.
 */
function browserClient(client) {
  return Object.assign(client, {
    stop: async () => client.disable('the scenario run is over'),
  });
}

/**
 * A server client shaped like the loop's other clients: `track(name, props)`
 * names `userId` on the call, which is what a server does — the SDK itself
 * remembers nobody. `stop()` is `shutdown()`, which clears its timer and stops
 * listening for the process exiting.
 */
function serverClient(client, userId) {
  return {
    track: (name, properties) => client.track(name, properties, { userId }),
    setPersonProperties: (ops) => client.setPersonProperties(ops, { userId }),
    flush: () => client.flush(),
    stop: () => client.shutdown(),
  };
}

/**
 * A browser's storage, one per device: a cookie jar, `localStorage`, and the
 * `location` the SDK's domain probe reads.
 *
 * **Not optional under Node.** With no `document`, `init()` recognises a server
 * and returns an inert client that sends nothing: a device SDK on a server
 * disables itself. That exists because the SDK's no-document fallback
 * store is MODULE-LEVEL (`storage.ts` → `degraded`), so every client in one
 * process would share one device id, one anonymous id, one stored `userId` and
 * one session. Giving each device its own jar is what a browser does, so the SDK
 * takes its cookie path, reports `deviceIdMode: "cookie"`, and a consent
 * withdrawal deletes real keys. Exported for the e2e journeys that call `init()`
 * directly.
 *
 * The jar refuses a `Domain` of one label (`.example`), which is the public
 * suffix refusal the probe walks up to; it keys cookies by name alone, because
 * the SDK never writes one name on two domains it means to keep apart.
 */
export function browserEnvironment() {
  const jar = new Map();
  const local = new Map();
  return {
    document: {
      visibilityState: 'visible',
      get cookie() {
        return [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
      },
      set cookie(text) {
        const [pair, ...attributes] = String(text).split(';');
        const eq = pair.indexOf('=');
        const name = pair.slice(0, eq).trim();
        const value = pair.slice(eq + 1).trim();
        let maxAge;
        for (const attribute of attributes) {
          const [key, raw = ''] = attribute.trim().split('=');
          const lower = key.toLowerCase();
          if (lower === 'domain' && raw.replace(/^\./, '').split('.').length < 2) return;
          if (lower === 'max-age') maxAge = Number(raw);
        }
        if (maxAge !== undefined && maxAge <= 0) jar.delete(name);
        else jar.set(name, value);
      },
    },
    // The landing page, with no referrer and no campaign: page context comes
    // out as `{ url, path: '/' }` on every event.
    location: { hostname: SITE_HOSTNAME, href: `https://${SITE_HOSTNAME}/`, search: '' },
    // A function, not an arrow: an arrow has no `prototype`, and a fake clock
    // (`vi.useFakeTimers()`) mirrors `Intl.DateTimeFormat.prototype` — over this
    // stub that threw "Object prototype may only be an Object or null".
    Intl: {
      DateTimeFormat: function DateTimeFormat() {
        return { resolvedOptions: () => ({ timeZone: SITE_TIMEZONE }) };
      },
    },
    localStorage: {
      getItem: (key) => (local.has(key) ? local.get(key) : null),
      setItem: (key, value) => local.set(key, String(value)),
      removeItem: (key) => local.delete(key),
    },
  };
}

const ENVIRONMENT_KEYS = ['document', 'location', 'Intl', 'localStorage'];

/** A server sender takes the scenario's default properties, and no device option. */
function serverOptions(base, init) {
  return init?.defaultProperties ? { ...base, defaultProperties: init.defaultProperties } : base;
}

/**
 * @param {ReturnType<import('./format.mjs').planVisitor>[]} plans
 * @param {{
 *   init: (options: object) => object,
 *   endpoint: string,
 *   writeKey: string,
 *   now: number,
 *   record?: boolean,
 *   fetch?: typeof fetch,
 * }} options
 *   `record`: answer every upload with a 202 instead of sending it, and keep the
 *   clock virtual at `now` through the release, so the batches are
 *   reproducible. `fetch`: the transport for a non-record run (a fake edge in a
 *   test).
 */
export async function drive(plans, options) {
  const { init, endpoint, writeKey, now, record = false } = options;
  const transport = options.fetch ?? globalThis.fetch;
  const hasServer = plans.some((plan) => plan.items.some((item) => item.actor === 'server'));
  const initServer = hasServer ? (options.initServer ?? (await loadServerSdk())) : undefined;

  const original = {
    Date: globalThis.Date,
    fetch: globalThis.fetch,
    error: console.error,
    warn: console.warn,
  };
  const RealDate = original.Date;
  const clock = { virtual: true, at: now, skew: 0 };

  class VirtualDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(VirtualDate.now());
      else super(...args);
    }
    static now() {
      return (clock.virtual ? clock.at : RealDate.now()) + clock.skew;
    }
  }

  const sent = [];
  const logs = [];
  let released = false;
  let premature = 0;
  let flushing = '';

  async function heldFetch(input, init) {
    const url = String(input);
    // The credential check `init()` makes. Answered here, because a mix starts
    // thousands of clients and each would make one; the CLI checks the key once,
    // for real, before the run.
    if (url.endsWith('/v1/key')) return json(200, { live: true, class: 'public_client' });
    if (!released) {
      premature += 1;
      throw new TypeError('offline: the scenario runner holds the network until the release');
    }
    const body = JSON.parse(String(init?.body));
    const response = record
      ? json(202, { accepted: body.events.length })
      : await transport(url, init);
    const text = await response.clone().text();
    sent.push({ client: flushing, body, status: response.status, response: parseJson(text) });
    return response;
  }

  const savedGlobals = Object.fromEntries(
    ENVIRONMENT_KEYS.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  /** Point the SDK's globals at one device's storage before anything calls it. */
  function enter(environment) {
    for (const key of ENVIRONMENT_KEYS) {
      Object.defineProperty(globalThis, key, {
        value: environment[key],
        configurable: true,
        writable: true,
      });
    }
  }

  /** Upload what one client holds, its device clock reading now (+ its skew). */
  async function upload(entry) {
    const saved = { ...clock };
    released = true;
    clock.virtual = record;
    clock.at = now;
    clock.skew = entry.skew;
    flushing = entry.label;
    enter(entry.environment);
    try {
      // One upload per call; a second is only for a client the SDK itself split.
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const before = sent.length;
        await entry.client.flush();
        if (sent.length === before || sent.at(-1).status >= 300) break;
      }
    } finally {
      Object.assign(clock, saved);
      released = false;
    }
  }

  const clients = [];
  globalThis.Date = VirtualDate;
  globalThis.fetch = heldFetch;
  console.error = (...args) => logs.push({ level: 'error', message: args.join(' ') });
  console.warn = (...args) => logs.push({ level: 'warn', message: args.join(' ') });
  try {
    // ── Phase 1: offline ─────────────────────────────────────────────────────
    for (const plan of plans) {
      const own = new Map();
      const entryFor = (item) => {
        const key = item.actor === 'server' ? 'server' : `device:${item.device}`;
        let entry = own.get(key);
        if (entry) {
          enter(entry.environment);
          return entry;
        }
        const environment = browserEnvironment();
        enter(environment);
        const base = {
          writeKey,
          endpoint,
          [TUNING]: { batchSize: MAX_EVENTS_PER_DEVICE, flushIntervalMs: HOLD_MS },
        };
        // The server sender: `@togohq/sdk-node`, naming the person on every
        // call. No device, no session, no identify(), and no id it made up.
        const client =
          item.actor === 'server'
            ? serverClient(initServer(serverOptions(base, plan.init)), plan.userId)
            : browserClient(init({ ...base, ...plan.init }));
        entry = {
          client,
          environment,
          label: `${plan.scenario}#${plan.n}:${item.actor === 'server' ? 'server' : item.device}`,
          skew: item.actor === 'server' ? 0 : plan.deviceClockOffsetMs,
        };
        own.set(key, entry);
        clients.push(entry);
        return entry;
      };

      for (const item of [...plan.items].sort((a, b) => a.timeMs - b.timeMs)) {
        clock.at = item.timeMs;
        clock.skew = item.actor === 'server' ? 0 : plan.deviceClockOffsetMs;
        const entry = entryFor(item);
        const { client } = entry;
        const { call } = item;
        if (call.track !== undefined) client.track(call.track, call.properties ?? {});
        else if (call.identify !== undefined) client.identify(call.identify);
        else if (call.setPersonProperties !== undefined)
          client.setPersonProperties(call.setPersonProperties);
        else if (call.setConsent !== undefined) client.setConsent(call.setConsent);
        else if (call.reset !== undefined) client.reset();
        // A mid-scenario `flush` uploads what this device holds so far, with its
        // clock reading now — so the events keep their planned times, exactly as
        // at the release. It is how a scenario says "this was sent before that".
        else if (call.flush !== undefined) await upload(entry);
      }
    }
    // Let anything the SDK started settle before the release.
    await new Promise((resolve) => setTimeout(resolve, 0));

    // ── Phase 2: release ─────────────────────────────────────────────────────
    for (const entry of clients) await upload(entry);
  } finally {
    // Stop every client before the globals go back. A failed upload left a
    // backoff timer that would otherwise fire minutes later, through the real
    // fetch, re-sending a batch after the run has reported — and keep the
    // process alive until it did. `disable` clears it; its one line is muted.
    console.error = () => {};
    for (const entry of clients) await entry.client.stop();
    for (const key of ENVIRONMENT_KEYS) {
      if (savedGlobals[key]) Object.defineProperty(globalThis, key, savedGlobals[key]);
      else delete globalThis[key];
    }
    globalThis.Date = original.Date;
    globalThis.fetch = original.fetch;
    console.error = original.error;
    console.warn = original.warn;
  }

  return { sent, logs, premature, problems: record ? [] : verify(plans, sent) };
}

/**
 * What the run promised against what the edge said: every batch accepted,
 * exactly the expected rejections, and per event name exactly the events the
 * plans deliver. `$` events (`$identify`, the profile carrier) are the SDK's own
 * and are not counted.
 */
export function verify(plans, sent) {
  const problems = [];
  const accepted = new Map();
  const rejected = [];
  for (const batch of sent) {
    if (batch.status < 200 || batch.status >= 300) {
      problems.push(
        `${batch.client}: upload answered ${batch.status} ${JSON.stringify(batch.response)}`,
      );
      continue;
    }
    const refused = new Map((batch.response?.rejected ?? []).map((r) => [r.eventId, r.reason]));
    for (const [index, event] of batch.body.events.entries()) {
      const reason = refused.get(event.eventId);
      // A `$session_started` takes the timestamp of the event that opened the
      // session, so that event's timestamp refusal is its refusal too — one
      // expected rejection, already accounted for by the step that caused it.
      // Any other refusal of it is not excused: an edge that does not accept
      // the name must fail this.
      const opener = batch.body.events[index + 1];
      const derived =
        event.eventName === '$session_started' &&
        reason !== undefined &&
        opener !== undefined &&
        refused.get(opener.eventId) === reason;
      if (derived) continue;
      if (reason) rejected.push(`${event.eventName} → ${reason}`);
      else if (!event.eventName.startsWith('$')) {
        accepted.set(event.eventName, (accepted.get(event.eventName) ?? 0) + 1);
      }
    }
  }

  const wanted = new Map();
  const wantedRejections = [];
  for (const plan of plans) {
    for (const event of deliveredEvents(plan)) {
      if (event.expectRejected)
        wantedRejections.push(`${event.eventName} → ${event.expectRejected}`);
      else wanted.set(event.eventName, (wanted.get(event.eventName) ?? 0) + 1);
    }
  }

  for (const name of new Set([...wanted.keys(), ...accepted.keys()])) {
    const want = wanted.get(name) ?? 0;
    const got = accepted.get(name) ?? 0;
    if (want !== got) problems.push(`${name}: ${got} accepted, ${want} expected`);
  }
  const missing = difference(wantedRejections, rejected);
  const unexpected = difference(rejected, wantedRejections);
  if (missing.length > 0)
    problems.push(`expected rejections that never came: ${missing.join(', ')}`);
  if (unexpected.length > 0) problems.push(`unexpected rejections: ${unexpected.join(', ')}`);
  return problems;
}

/** Per event name, the events the edge accepted — `$` events excluded. */
export function acceptedCounts(sent) {
  const counts = {};
  for (const batch of sent) {
    if (batch.status < 200 || batch.status >= 300) continue;
    const refused = new Set((batch.response?.rejected ?? []).map((r) => r.eventId));
    for (const event of batch.body.events) {
      if (refused.has(event.eventId) || event.eventName.startsWith('$')) continue;
      counts[event.eventName] = (counts[event.eventName] ?? 0) + 1;
    }
  }
  return counts;
}

/**
 * The batches with what the SDK mints at random — `eventId`, `anonymousId`,
 * `deviceId`, `sessionId` — replaced by stable placeholders in order of first
 * appearance, so a re-record compares equal. The SDK has no injectable id
 * source and should not grow one for a test.
 *
 * `sdk.version` is a placeholder too: it changes with every release, and a
 * golden that pinned it would fail the release's own `npm test` the moment the
 * version moved. The SDK's name stays, because which SDK sent a batch is the
 * scenario's subject.
 */
export const SDK_VERSION_PLACEHOLDER = '<sdk.version>';

export function normalize(sent) {
  const seen = {
    eventId: new Map(),
    anonymousId: new Map(),
    deviceId: new Map(),
    sessionId: new Map(),
  };
  const walk = (value) => {
    if (Array.isArray(value)) return value.map(walk);
    if (value === null || typeof value !== 'object') return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => {
        if (key in seen && typeof inner === 'string') {
          const ids = seen[key];
          if (!ids.has(inner)) ids.set(inner, `<${key}:${ids.size + 1}>`);
          return [key, ids.get(inner)];
        }
        if (key === 'sdk' && inner !== null && typeof inner === 'object' && 'version' in inner) {
          return [key, { ...inner, version: SDK_VERSION_PLACEHOLDER }];
        }
        return [key, walk(inner)];
      }),
    );
  };
  return sent.map((batch) => ({ client: batch.client, body: walk(batch.body) }));
}

function difference(left, right) {
  const pool = [...right];
  return left.filter((item) => {
    const i = pool.indexOf(item);
    if (i === -1) return true;
    pool.splice(i, 1);
    return false;
  });
}

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
