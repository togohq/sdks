import {
  createConsentManager,
  type ConsentManager,
  type ConsentOptions,
  type ConsentState,
} from './consent.js';
import type { DefinedEvent } from './defined.js';
import { readApp } from './app.js';
import { startAutocapture, type AutocaptureOptions } from './autocapture.js';
import { createDefaults } from './defaults.js';
import {
  createExperiments,
  DEFAULT_ASSIGN_ENDPOINT,
  type ExperimentOptions,
  type ExperimentResult,
} from './experiments.js';
import { createReporter, logError, type OnError, type TogoErrorCode } from './errors.js';
import { keyClass } from './keys.js';
import { capCount, capValues, reportCuts, type Cut } from './limits.js';
import {
  checkKeys,
  checkReservedName,
  toPersonOps,
  TYPED_PERSON_PROPERTIES,
  type PersonPropertyUpdate,
} from './reserved.js';
import {
  ENVELOPE_VERSION,
  EXPERIMENT_ENTERED_EVENT,
  IDENTIFY_EVENT,
  MAX_EVENT_BYTES,
  MAX_EVENT_NAME_LENGTH,
  PERSON_PROPERTIES_CARRIER_EVENT,
  MAX_EVENT_AGE_MS,
  SESSION_STARTED_EVENT,
  PAGE_LEFT_EVENT,
  PAGE_VIEWED_EVENT,
  type PageContext,
  type PersonPropertyOps,
  type Properties,
  type RawBatch,
  type RawEvent,
} from './envelope.js';
import { readLanding, readPage, readTimezone } from './page.js';
import { createQueue, utf8Length } from './queue.js';
import { createSessionManager, type SessionManager, type SessionOptions } from './session.js';
import { createStore, eraseAll, type SameSite, type Store } from './storage.js';
import { TUNING, type Tuning } from './tuning.js';

export const SDK_NAME = 'sdk-browser';
export const SDK_VERSION = '2.7.0';

/** Where events go when the host does not say. */
export const DEFAULT_ENDPOINT = 'https://in.togohq.ai';

/** Ceiling on one backoff interval. Past this, waiting longer buys nothing. */
const MAX_BACKOFF_MS = 5 * 60_000;

/**
 * Consecutive automatic retries before the SDK stops rescheduling.
 *
 * Not a retention limit: the events stay queued for the next `track()` or page
 * load. This only stops an unbounded spin on a deterministic failure, which
 * would otherwise fill the queue with a batch that can never succeed and evict
 * the events that would have.
 */
const MAX_FLUSH_ATTEMPTS = 8;

/**
 * A request carries up to this many events, and the first queued event waits
 * at most this long. Fixed, not options — `tuning.ts` says why. An event that
 * must leave now (a click that navigates away) is followed by `flush()`.
 *
 * Five seconds, not longer, because of the visitor who leaves after one page:
 * what the `pagehide` flush misses (iOS Safari skips it) waits in the queue
 * for a next page load that visitor never makes, and a longer interval means
 * more of the landing page's events are waiting when they go.
 */
const BATCH_SIZE = 50;
const FLUSH_INTERVAL_MS = 5_000;

/**
 * A batch's byte budget: 1 MiB, less room for the
 * batch's own fields. The browser sets no limit on a `fetch` body; the limit is
 * the visitor's connection — a slow mobile one takes seconds per megabyte, and a
 * failed upload sends the whole batch again.
 */
const BATCH_BYTES = 1024 * 1024 - 16 * 1024;
/**
 * The page-close batch's budget: a request that must finish after the page is
 * gone (`keepalive`) shares 64 KiB per page under the Fetch standard, and one
 * over it is refused. 60,000 bytes is the `keepalive` cut below, less room for
 * the batch's own fields; an event too big for it waits for the next page load.
 */
const PAGE_CLOSE_BATCH_BYTES = 60_000 - 2_048;

const DEVICE_ID_KEY = 'togo.device_id';
const ANONYMOUS_ID_KEY = 'togo.anonymous_id';
const USER_ID_KEY = 'togo.user_id';

export type { SameSite };

const ids = (events: { eventId: string }[]): string[] => events.map((event) => event.eventId);

export interface ClientOptions {
  /** The project's write key, `togo_pkl_…` or `togo_pkt_…`. Resolved to a project server-side, never here. */
  writeKey: string;
  /** Ingest origin. Defaults to the production edge. */
  endpoint?: string;
  /** Override the generated device id (Node, or a host that owns identity). */
  deviceId?: string;
  /** Pin the cookie domain instead of probing for the widest one the browser accepts. */
  cookieDomain?: string;
  /** Default `Lax`. */
  cookieSameSite?: SameSite;
  /**
   * Properties stamped on every `track()` event — `{ source: 'web_marketing' }`.
   * Set once here and never changed. An event's own value for the same key
   * wins, and the collision is logged once. Define each one like any other event
   * property: list it in every event's definition.
   */
  defaultProperties?: Properties;
  /**
   * Your app's version and build — `appVersion: '2.4.0'`, `appBuild: '412'` —
   * sent once per batch and read as `$app_version` and `$app_build`, so a chart
   * splits by release. Each 1–64 characters. Neither is sent unless given.
   */
  appVersion?: string;
  appBuild?: string;
  /**
   * `false` sends no page context: no URL, path, referrer or campaign. For a
   * site whose URLs are themselves sensitive. The timezone is still sent.
   */
  pageContext?: boolean;
  /**
   * Page views and how each one ends, sent with no code of yours: `$page_viewed`
   * when a page is shown (a load, a single-page app's change of path, a back
   * button restore) and `$page_left` when the view ends, with the time the page
   * was visible and how far down it was seen. Two events a page view. On by
   * default; `false` turns both off, or `{ pageViewed: false }` /
   * `{ pageLeft: false }` one. `scrollRoot` names the element that scrolls when
   * your app does not scroll the document. Do not also send your own page view.
   */
  autocapture?: boolean | AutocaptureOptions;
  /**
   * Called once for every event — or part of one — that will not be recorded,
   * and once when the client stops sending, in production too. Pass it to the
   * app's error tracker: `onError: (e) => Sentry.captureMessage(e.message)`.
   * Never for consent `denied`. Always after the call that caused it returns;
   * what it throws is logged. The console still shows every one.
   */
  onError?: OnError;
}

export interface ClientOptions extends SessionOptions, ConsentOptions, ExperimentOptions {}

/** What `submit()` carries beyond a name and properties. */
interface SubmitExtras {
  eventVersion?: number;
  personProperties?: PersonPropertyOps;
  timezone?: string;
  page?: PageContext;
  /**
   * The session to stamp, never touching the session: `$page_left` carries its
   * view's and is never activity. Present means
   * fixed, even when it is `undefined`.
   */
  session?: string;
}

/**
 * The public surface.
 *
 * **Nothing on it throws.** A refusal — a reserved name, an over-cap property,
 * a rejected write key — is a `console.error` naming the problem, never an
 * exception, because an analytics call must not be able to take down the
 * checkout handler it sits in. That holds under both key classes.
 */
export interface Client {
  /**
   * Send an event: `track('Sign Up', { plan: 'pro' })`. The name is stored
   * exactly as given and is queried by that same name — no slug is derived;
   * nothing has to be defined first.
   *
   * Names starting with `$` are reserved for Togo's own events and are refused
   * — logged every time, and never stored. Under a live key the event is
   * dropped here; under a test key it is sent, so `verify_tracking` reports it
   * as an `event_name_reserved` error with its fix. The names Togo sends
   * itself — `$identify`, `$set_person_properties`, `$session_started` — are
   * dropped under both. A property key starting with `$`, here or in
   * `defaultProperties`, is reserved too: under a live key it is dropped with
   * a log and the event is still sent; under a test key it is sent, so
   * `verify_tracking` reports `property_reserved`.
   *
   * Returns the `eventId` it queued — what `verify_tracking` checks by
   * `eventIds` in a test — or `undefined` when nothing will be sent: a refused
   * name, consent denied, or a disabled client (a malformed write key, one the
   * background check has already rejected, or `init()` on a server). Under
   * pending consent the event is held with this id and sent under it once
   * consent is granted, or discarded if it is denied. An id means queued, not
   * arrived: the edge can still reject the event.
   */
  track(eventName: string, properties?: Properties): string | undefined;
  /** Send a generated binding's payload — the optional defined-events tier. Returns the `eventId`, as above. */
  track(event: DefinedEvent): string | undefined;
  /**
   * Asserts the authenticated identity. `userId` is yours; the person it
   * resolves to is ours. Prefer an opaque internal id to an email address: an email
   * changes, which splits the person in two, and it rides on every event.
   *
   * The `userId` is remembered on this device (with the same consent rules as
   * the other ids) and rides on every later event, across reloads and tabs —
   * so calling this once at login is enough. Calling it again with the same
   * `userId` does nothing. A NEW `userId` sends one `$identify` event that
   * links this device to the user at once; a DIFFERENT one than the user
   * already signed in first calls `reset()`, because a login as somebody else
   * is a logout that was missed. To say something ABOUT the person, use
   * `setPersonProperties()`.
   *
   * Returns the `$identify` event's `eventId`, or `undefined` when it sends
   * nothing — the same `userId` again, or the cases `track()` lists.
   */
  identify(userId: string): string | undefined;
  /**
   * Updates the person's profile:
   * `setPersonProperties({ email: 'ada@example.com', name: 'Ada', set: { plan: 'pro' } })`.
   * `email` and `name` are Togo's reserved person properties, typed, and stored
   * as `$email` and `$name` — set them here, never as keys in `set`. For your
   * own keys, `set` overwrites, `setOnce` keeps the earliest value, `unset`
   * removes a key; a `null` in `set`, `email` or `name` removes it too. A `$`
   * key in `set`, `setOnce` or `unset` is dropped under a live key with a log,
   * as in `track()`.
   *
   * Works before or after `identify()`. Before it, the profile belongs to the
   * anonymous visitor and carries forward when they sign up. One call is one
   * `$set_person_properties` event, through the same consent gate as
   * `track()`; an empty call sends nothing. Values are stored on the person's
   * profile, never on event rows, and only defined keys (plus `$email` and
   * `$name`) are kept.
   *
   * Returns the profile write's `eventId`, or `undefined` when it sends nothing
   * — an empty call, or the cases `track()` lists.
   */
  setPersonProperties(update: PersonPropertyUpdate): string | undefined;
  /**
   * Call this whenever a user logs out. It starts a new anonymous visitor on
   * this device, so the next person to use it is not counted as the last one.
   * Without it, everything the next person does — events and profile changes —
   * is attributed to the previous user, and nothing can separate them
   * afterwards. Keeps the device id; rotates the anonymous id and the session.
   */
  reset(): void;
  flush(): Promise<void>;
  /** Read-only. Never mints — returns what is already stored, or nothing. */
  getAnonymousId(): string | undefined;
  /** Read-only. Never mints. */
  getDeviceId(): string | undefined;
  /**
   * Read-only. **Never mints** — returns nothing when there is no session.
   *
   * A form submission must not be the thing that writes to a device: a getter
   * that minted would start a session just by reading the id to attach to a form.
   */
  getSessionId(): string | undefined;
  /**
   * Set the consent state. Idempotent, callable at any time.
   *
   * This is the answer to "is there a way to change the decision" — yes, and it
   * is the same call. There is no separate `optOut()`: two ways to say one thing
   * drift.
   */
  setConsent(state: ConsentState): void;
  /** The current state. `pending` is a real answer and is not a refusal. */
  getConsent(): ConsentState;
  /**
   * Which variant of an experiment this device gets. Call it where the code
   * branches, and keep a default path: `variant` is `null` when there is no
   * answer. Always a Promise, resolving within 800 ms, and it never rejects.
   *
   * A participant's first call records `$experiment_entered`, once per unit per
   * experiment, and later events carry the variant. There is no separate logging
   * call. Under a test key each call is a request.
   */
  getExperiment(name: string): Promise<ExperimentResult>;
}

/** The internal shape `init()` builds. Deliberately absent from `Client`. */
export interface InternalClient extends Client {
  /**
   * Stop capturing for the rest of this page: log `message` once as an error
   * and make every later call a no-op. For a write key the edge rejected.
   * The durable queue is KEPT: a 401 can be a key minted seconds ago that has
   * not reached the edge yet, and the events already on the device are
   * retried on the next page load rather than erased. The queue's age and
   * size bounds are what evict them if the key never works.
   */
  readonly disable: (message: string, code?: TogoErrorCode) => void;
  /**
   * The identifier store, so consent withdrawal can delete every key in it.
   *
   * Internal and absent from `Client`. It is here rather than behind a public
   * `forget()` because withdrawal is one half of `setConsent('denied')` and
   * belongs with that call, not as a second way to say the same thing.
   */
  readonly store: Store;
  /** Detach the teardown listener. Tests need it; a page load does not. */
  readonly stop: () => void;
  /**
   * `init()`'s step: mint the ids when consent permits a write and a person can
   * see the page (on a prerendered page, when it is shown), then fetch every
   * experiment. Not under a test key, which asks by name on every call. Never an
   * exposure.
   */
  readonly start: () => void;
}

function randomId(): string {
  const c = globalThis.crypto;
  if (c && 'randomUUID' in c) {
    try {
      return c.randomUUID();
    } catch {
      // randomUUID is absent in Safari before 15.4 AND THROWS in any
      // non-secure context rather than returning undefined, so the feature
      // check above is not enough on its own. Our own site found this the hard way:
      // a consented visitor on an older browser produced no analytics at all.
    }
  }
  const values = c?.getRandomValues?.(new Uint8Array(16));
  if (values) {
    values[6] = (values[6]! & 0x0f) | 0x40;
    values[8] = (values[8]! & 0x3f) | 0x80;
    const hex = Array.from(values, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  // Last resort for a host with no WebCrypto at all. Never reached in a browser
  // we support. These are dedupe keys and install ids, not secrets — but the
  // ordering matters: getRandomValues before Math.random, always.
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
    const r = (Math.random() * 16) | 0;
    return (ch === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

/**
 * Read a persisted id, minting and storing one if there is none.
 *
 * Both ids the SDK owns have to survive a page load; the difference between
 * them is only when they are REPLACED. `device_id` never is. `anonymous_id` is,
 * on `reset()` — and only on `reset()`.
 *
 * When the store is not persistent the id is per page load, so the
 * visitor is UNDER-counted as several rather than mis-attributed to one. The
 * direction matters more than the fallback.
 */
function persistentId(store: Store, key: string): string {
  const stored = store.read(key);
  if (stored) return stored;
  const fresh = randomId();
  store.write(key, fresh);
  return fresh;
}

/**
 * Is there a human behind this event?
 *
 * Chrome's speculation rules PRERENDER pages, so `init()` and even a `track()`
 * can run for a page nobody ever saw. A session opened there manufactures a
 * session with no human in it, and it lands directly on bounce rate and
 * sessions-per-user — both moving in the direction that reads as a product
 * problem rather than as a measurement artefact.
 *
 * `document.prerendering` is the modern signal; `visibilityState === 'prerender'`
 * is the older one, and both are checked because a browser that only has the
 * second is a browser that would otherwise open sessions for nobody.
 *
 * **`hidden` is deliberately NOT treated as absent.** A backgrounded tab is a
 * real tab belonging to a real person who switched away, and refusing to open a
 * session there would lose every visit that began in a background tab.
 */
function hasHumanPresent(): boolean {
  try {
    if (typeof document === 'undefined') return true; // Node, a server SDK: no prerender concept.
    const doc = document as Document & { prerendering?: boolean };
    return doc.prerendering !== true && doc.visibilityState !== ('prerender' as never);
  } catch {
    return true;
  }
}

/**
 * Why this string cannot be a write key, or `undefined` if it can be. Checked
 * locally, before any request, so a missing environment variable or a secret
 * key pasted into a browser is named at `init()` rather than as a 401. The
 * prefixes are in `keys.ts`, shared with the server SDK.
 */
export function writeKeyProblem(writeKey: string): string | undefined {
  const kind = keyClass(writeKey);
  if (kind === 'write') return undefined;
  if (kind === 'secret') {
    return (
      'writeKey is a SECRET key, not a write key. Never put it in a browser — rotate it if ' +
      "this code has shipped — and use the project's write key (togo_pkt_… or togo_pkl_…). No events will be " +
      'captured.'
    );
  }
  return (
    'writeKey is not a write key (togo_pkt_… or togo_pkl_…). Check for an ' +
    'unsubstituted environment ' +
    'variable. No events will be captured.'
  );
}

export function createClient(options: ClientOptions): InternalClient {
  // An older caller's `batchSize` or `flushIntervalMs` is ignored without a log:
  // TypeScript refuses it, and ignoring it loses nothing — the events go in
  // the default batches. The budget had 47 bytes left, and a warning was 120.
  const tuning: Tuning = (options as { [TUNING]?: Tuning })[TUNING] ?? {};
  const batchSize = tuning.batchSize ?? BATCH_SIZE;
  const flushIntervalMs = tuning.flushIntervalMs ?? FLUSH_INTERVAL_MS;
  const endpoint = (options.endpoint ?? DEFAULT_ENDPOINT).replace(/\/$/, '');

  const consent: ConsentManager = createConsentManager(options);
  const report = createReporter(options.onError);

  const withDefaults = createDefaults(options.defaultProperties);
  // Which over-long values this client has already reported (`limits.ts`).
  const reportedCuts = new Set<string>();
  const app = readApp(options.appVersion, options.appBuild);
  // Read once: the zone of the device and how this page load arrived. Reading
  // them stores nothing on the device, so neither waits for consent.
  const timezone = readTimezone();
  const landing = options.pageContext === false ? undefined : readLanding();

  /**
   * Timezone and page context for a `track()` event, read NOW — in `track()`,
   * before the consent branch — so an event held in the pending buffer is
   * released with the page it happened on, not the page of the decision.
   */
  function context(): Pick<SubmitExtras, 'timezone' | 'page'> {
    return { timezone, page: readPage(landing) };
  }

  /**
   * The store is built LAZILY, on the first operation consent permits.
   *
   * `createStore()` is not inert: it runs the domain walk-up probe and a
   * read/write verification, which means it WRITES cookies to the device —
   * transiently, and then deletes them, but written all the same. Doing that at
   * `init()` touched terminal equipment before the banner was answered, which
   * is the whole thing the `pending` state exists to prevent. ePrivacy governs
   * "storing information… in the terminal equipment"; a cookie deleted in the
   * same tick was still stored.
   *
   * The existing test missed it because it matched on `togo.` and the probe is
   * named `_togo_probe`. Nothing persisted, so the symptom was invisible — the
   * fix is about what the SDK DID, not about what it left behind.
   */
  let storeHandle: Store | undefined;
  function storeFor(): Store {
    storeHandle ??= createStore(
      {
        ...(options.cookieDomain ? { cookieDomain: options.cookieDomain } : {}),
        ...(options.cookieSameSite ? { cookieSameSite: options.cookieSameSite } : {}),
      },
      randomId(),
    );
    return storeHandle;
  }

  /**
   * A store that does nothing until consent permits one to exist.
   *
   * The managers below hold a reference for the life of the client, so they
   * cannot be handed a store that does not exist yet — this proxies instead,
   * and every method is a no-op while consent withholds. `session` and `queue`
   * are both already gated by their callers; this is the belt that makes the
   * probe itself impossible to trigger early.
   */
  const store: Store = {
    read: (key) => (consent.permitted() ? storeFor().read(key) : undefined),
    write: (key, value) => {
      if (consent.permitted()) storeFor().write(key, value);
    },
    // Deletion is NOT gated and does not build a store. It is the one operation
    // a withdrawal must always be able to perform — and it has to work when no
    // store was ever created, which is precisely the `denied` case. `eraseAll`
    // needs no probe (see storage.ts) and is more thorough than the resolved
    // domain alone.
    remove: (key) => {
      if (storeHandle) storeHandle.remove(key);
      else eraseAll(options.cookieSameSite ?? 'Lax');
    },
    clearAll: () => {
      if (storeHandle) storeHandle.clearAll();
      else eraseAll(options.cookieSameSite ?? 'Lax');
    },
    get domain() {
      return storeHandle?.domain;
    },
    get persistent() {
      return storeHandle?.persistent ?? false;
    },
  };

  const session: SessionManager = createSessionManager(store, options, randomId, logError);

  /**
   * Where `deviceId` came from, which is what says HOW LONG IT LASTS.
   *
   * `custom` first: a host-supplied id is a host-supplied id whatever the jar
   * does, and its stability is the host's business rather than ours. Then the
   * substrate, asserted rather than assumed — `store.persistent` is the
   * verified read-back from `createStore()`, so a jar that accepts a write and
   * keeps nothing reports `memory` instead of claiming a cookie it does not
   * have.
   *
   * The web SDK has no third substrate to report: there is deliberately no
   * `storage` option (storage.ts), so `idfv`, `keychain` and `app_set_id` are
   * values the MOBILE SDKs will add. Nothing here enumerates them, and the
   * edge bounds the charset rather than the vocabulary, so adding one later is
   * a change in one SDK and nothing else.
   */
  function deviceIdMode(): string {
    if (options.deviceId !== undefined) return 'custom';
    return store.persistent ? 'cookie' : 'memory';
  }

  /**
   * The signed-in user, STORED beside the anonymous id so a reload, a new tab or a restarted browser still knows who
   * is signed in — which is what keeps `user_id` on every event and lets
   * `identify()` notice a different user. Read at construction (a read is not a
   * write), written only when consent permits a write, removed by `reset()`, and
   * deleted with every other key on withdrawal (`STORED_KEYS`).
   */
  let userId: string | undefined =
    consent.state() === 'denied' ? undefined : store.read(USER_ID_KEY);

  /**
   * Identifiers are minted at the first moment storage is permitted AND a person
   * can see the page — `init()` itself, on an ordinary load with consent not
   * required or already granted, so the experiment fetch can start there.
   *
   * Never before consent permits a write, and never "minted now, persisted
   * later" — that form is the one that writes to a device before the banner is
   * answered, which is the whole thing consent is about. Never on a prerendered
   * page either, which may never be shown: the ids wait until it is. Until then
   * these stay `undefined`, and the never-mint readers return `undefined` too.
   *
   * `anonymousId` is PERSISTED and rotated only by `reset()`. It has to survive
   * a page load: an in-memory value is re-minted on every navigation, which
   * makes one visitor reading five pages resolve to five different persons.
   * What keeps it from outliving the signed-in session is `reset()`, not
   * volatility.
   */
  let deviceId: string | undefined;
  let anonymousId: string | undefined;

  /** `peek`: only if an anonymous id is already stored — a read, never the minting write. */
  function identity(peek?: boolean): { deviceId: string; anonymousId: string } | undefined {
    if (!consent.permitted()) return undefined;
    if (peek && !(anonymousId ?? store.read(ANONYMOUS_ID_KEY))) return undefined;
    const first = anonymousId === undefined;
    deviceId ??= options.deviceId ?? persistentId(store, DEVICE_ID_KEY);
    anonymousId ??= persistentId(store, ANONYMOUS_ID_KEY);
    // The first moment this page has ids — minted or read — is when the complete
    // set can be asked for without the fetch being the write that mints them.
    if (first) experiments.prefetch();
    return { deviceId, anonymousId };
  }

  /**
   * Mint the ids if consent permits a write and a person can see the page, then
   * fetch every experiment. On a prerendered page a returning visitor's set is
   * still fetched — fetching is not an exposure — but nothing is minted for a
   * page nobody may see until it is shown.
   */
  let awaitingShown = false;
  function begin(): void {
    if (disabled) return;
    if (hasHumanPresent()) identity();
    experiments.prefetch();
    if (hasHumanPresent() || awaitingShown) return;
    awaitingShown = true;
    const doc = document;
    const shown = (): void => {
      doc.removeEventListener('prerenderingchange', shown);
      awaitingShown = false;
      begin();
    };
    doc.addEventListener('prerenderingchange', shown);
  }

  const queue = createQueue(store, {
    maxEventAgeMs: MAX_EVENT_AGE_MS,
    onDrop: (events, code) =>
      report(
        code,
        // Two causes fill it, and the fix differs: a device offline for long, or
        // events large enough to reach the byte bound — the OLDEST go either way
        // so check what track() is given.
        `${events.length} event(s) dropped: ` +
          (code === 'queue_full'
            ? 'queue full (long offline, or large events), oldest first'
            : 'older than 7 days'),
        ids(events),
      ),
  });

  // Nothing here until a method is called: no id is minted and no request sent.
  const experiments = createExperiments({
    writeKey: options.writeKey,
    store,
    endpoint: (options.assignEndpoint ?? DEFAULT_ASSIGN_ENDPOINT).replace(/\/$/, ''),
    sessionMode: session.mode,
    sessionId: () => session.current(),
    ids: (peek) => {
      if (disabled) return undefined;
      const ids = identity(peek);
      return ids && { ...ids, ...(userId ? { userId } : {}) };
    },
    enter: (name, variant) => {
      submit(EXPERIMENT_ENTERED_EVENT, { experiment: name, variant }, context());
    },
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Consecutive failed attempts. Reset by any outcome that is not a retry. */
  let attempt = 0;
  /** Set once by `disable()`; nothing is queued or sent after it. */
  let disabled = false;
  /** An answer that is not the edge's was logged once; the next ones are only retried. */
  let warnedNotTheEdge = false;

  function disable(message: string, code?: TogoErrorCode): void {
    if (disabled) return;
    disabled = true;
    // No code: stopped on purpose (a test harness), which is not an error to report.
    if (code) report(code, message);
    else logError(message);
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    // Nothing will be sent, so nothing should keep listening or wrapping
    // `history` for the rest of the page's life.
    autocapture?.stop();
  }

  /**
   * `.catch()`, not `void` — for every call that is not awaited, and it is categorical.
   *
   * `void somePromise` does not handle a rejection, and Node terminates on an
   * unhandled one, so a best-effort flush that rejects takes the whole host
   * down. `flush()` is written not to reject, and that is exactly the reasoning
   * a handler in our own API shipped on before its own test caught it as a
   * non-zero exit code while every assertion passed. "However sure you are the
   * callee cannot reject" is the rule's wording.
   */
  function flushDetached(): void {
    flush().catch((error: unknown) => {
      logError(
        `a background flush failed unexpectedly: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  function scheduleFlush(delayMs = flushIntervalMs): void {
    if (timer !== undefined) return;
    timer = setTimeout(flushDetached, delayMs);
  }

  /**
   * Exponential backoff with JITTER.
   *
   * The jitter is not a nicety. Without it every client that queued during one
   * outage retries on the same schedule, and the retry storm arrives at the
   * moment the backlog is already at its ceiling — we would be the load that
   * stops the recovery.
   */
  function backoffMs(): number {
    const exponential = Math.min(flushIntervalMs * 2 ** attempt, MAX_BACKOFF_MS);
    return Math.round(exponential * (0.5 + Math.random() / 2));
  }

  /** The send in progress, so two flushes never send the same events twice. */
  let inFlight: Promise<void> | undefined;
  /** Set while `pagehide` queues the last `$page_left`. */
  let closing = false;

  function flush(pageClose = false, first?: string): Promise<void> {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (disabled) return Promise.resolve();
    // The page-close send never waits on one in flight: that one may be a large
    // batch without `keepalive`, which the browser cancels as the page goes, so
    // only a send of its own leaves (code-review on PR #235). Events it shares
    // with the one in flight are sent twice under the same ids, which the edge
    // and the curation job keep once.
    if (pageClose) return sendOnce(true, first);
    // One send at a time: a batch stays in the queue until its response settles
    // it (D8), so a second flush would read the same events.
    inFlight ??= sendOnce(pageClose).finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  }

  async function sendOnce(pageClose: boolean, first?: string): Promise<void> {
    // Under `denied` the stored queue is deleted rather than sent, and under
    // `pending` it is neither read nor sent. This is the gate that matters most
    // in this file: consent state is NOT persisted — the customer's CMP asserts
    // it on every page load — so a persisted queue is the one path by which a
    // withdrawn visitor's events could still upload, and from a DIFFERENT
    // ORIGIN than the one `setConsent('denied')` was called on. Flushing
    // eagerly at start-up would do exactly that.
    if (!consent.permitted()) return;

    queue.hydrate();
    // READ, not taken: the batch stays in storage until a
    // response settles it, so a tab that closes mid-upload leaves it for the
    // next page load rather than losing it. A batch the browser did deliver as
    // the page closed is sent again then, under the same eventIds, and the edge
    // and the curation job keep one of each. The page-close batch must fit the
    // browser's `keepalive` budget, so it skips an event too big for it and may
    // be empty (D3).
    const events = pageClose
      ? queue.peek(batchSize, PAGE_CLOSE_BATCH_BYTES, true, first)
      : queue.peek(batchSize, BATCH_BYTES);
    if (events.length === 0) return;
    const sent = ids(events);
    // In flight: the queue's bounds leave these alone until the answer.
    if (!pageClose) queue.sending(sent, true);
    const settle = (): void => queue.remove(sent);

    // Stamped here, not at track() time: this is the device clock at the moment
    // of upload, and it is what lets the server measure this device's skew. A
    // retried batch gets a FRESH reading on its next attempt, which is the
    // requirement — the offset is only meaningful for the attempt that actually
    // reaches us, so a retry carrying the first attempt's reading would
    // mis-correct every event in it by the time spent waiting.
    const batch: RawBatch = {
      envelopeVersion: ENVELOPE_VERSION,
      clientSentTs: new Date().toISOString(),
      // Resolved HERE and not at `init()`, because `store.persistent` is only
      // knowable once the store exists — and the store is built lazily, at the
      // first write consent permits. At flush time there are queued events, so
      // that write has already happened.
      deviceIdMode: deviceIdMode(),
      sessionIdMode: session.mode,
      ...(app && { app }),
      events,
    };

    function retry(delayMs: number): void {
      // The events never left the queue, so there is nothing to put back; they
      // are evictable again until the next send.
      queue.sending(sent, false);
      attempt += 1;
      // Capped CONSECUTIVE automatic retries, not capped retention. Past the
      // cap we stop spinning on what is probably a deterministic failure, and
      // the events stay in the durable queue for the next `track()` or the next
      // page load. Nothing is dropped here — the age and size bounds are the
      // only things that evict, deliberately, because dropping on attempt N
      // would be silent data loss chosen by a number nobody tuned.
      if (attempt <= MAX_FLUSH_ATTEMPTS) scheduleFlush(delayMs);
    }

    const body = JSON.stringify(batch);

    let response: Response;
    try {
      response = await fetch(`${endpoint}/v1/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Write-Key': options.writeKey },
        body,
        // Only when it fits: a browser refuses a keepalive body over 64 KiB as
        // a network error, and a retry carries the same body, so an over-size
        // batch would never leave. Without keepalive a large batch still sends;
        // it just may not survive the page unloading, and stays queued if not.
        keepalive: utf8Length(body) < 6e4,
      });
    } catch {
      // Network failure is expected in normal operation (offline, flaky mobile
      // connection, an ad blocker). Retry rather than throw — the caller's
      // `track()` must never become a source of unhandled rejections in their app.
      retry(backoffMs());
      return;
    }

    // The edge's own refusals, which mean the same through a redirect or not: a
    // 307 or 308 keeps the POST, so what its target answers with one of these
    // is the edge's answer, and the table below acts on it.
    const edgeRefusal =
      response.status === 401 ||
      response.status === 413 ||
      response.status === 429 ||
      response.status >= 500;
    if (
      response.status !== 202 &&
      (response.status < 400 || (response.redirected && !edgeRefusal))
    ) {
      // Not the edge's answer. The edge says only 202, 4xx or 5xx, so another
      // success is something else answering for it — a captive portal's 200
      // with its own sign-in page, a proxy — and `fetch` follows every
      // redirect, so after a 301, 302 or 303 the POST became a GET without its
      // body, and the 200 or 405 that GET got says nothing about the batch.
      // Read as delivered (or as the edge's 4xx refusal) the batch would be
      // dropped with no error anywhere, so it is kept and retried, and said
      // once: a retry only helps if the cause was transient. A 307 or 308 that
      // kept the POST and reached the edge ends in the edge's own answer.
      if (!warnedNotTheEdge) {
        warnedNotTheEdge = true;
        // eslint-disable-next-line no-console
        console.warn(
          `[togo] the ingest endpoint answered ${response.status}` +
            (response.redirected ? ` after a redirect to ${response.url}` : '') +
            `, not 202; ${events.length} event(s) are kept and retried. ` +
            `Point endpoint at the URL that answers, not one that redirects.`,
        );
      }
      retry(backoffMs());
      return;
    }

    if (response.status === 429) {
      // Quota. `Retry-After` is the server telling us when, which beats any
      // guess we would make; the backoff is the fallback for a header that is
      // absent or unparseable.
      const after = Number(response.headers.get('Retry-After'));
      retry(Number.isFinite(after) && after > 0 ? after * 1000 : backoffMs());
      return;
    }

    if (response.status >= 500) {
      // EVERY 5xx, not only 503. The edge returns the platform's 500 whenever
      // the failure is above our code, and a client that retries only the
      // status the server is supposed to send drops data whenever the server is
      // wrong — which is the case worth designing for.
      retry(backoffMs());
      return;
    }

    attempt = 0;

    if (response.status === 401) {
      queue.sending(sent, false);
      // A key revoked mid-session, or one not yet live at the edge. Stop
      // rather than make a refused request every flush — and leave the batch
      // queued, so a key that starts working by the next page load loses nothing.
      disable(
        `the write key was rejected (401). No more events will be captured on this ` +
          `page; ${queue.size()} queued event(s) are kept on this device and retried ` +
          `on the next page load. Check the key.`,
        'write_key_rejected',
      );
      return;
    }

    if (response.status === 413) {
      // The request was over the edge's limit. That is the CALLER's payload,
      // not our bug. Dropped and reported, and the next batch goes at once
      // rather than waiting out the interval.
      settle();
      report(
        'batch_too_large',
        `a batch was too large (413); ${events.length} event(s) dropped`,
        ids(events),
      );
      if (queue.size() > 0) scheduleFlush(0);
      return;
    }

    if (response.status >= 400) {
      // Request-scoped and deterministic: retrying would fail identically
      // forever. A 400 here means the envelope itself was unreadable, which is
      // a bug in THIS SDK rather than in the caller — so it is logged loudly
      // under either key class.
      settle();
      report(
        'batch_rejected',
        `a batch was rejected (${response.status}); ${events.length} event(s) dropped. ` +
          `A bug in @togohq/sdk-browser, not in your code.`,
        ids(events),
      );
      return;
    }

    settle();
    await surfaceRejections(response, events);

    // More waiting than one batch could carry: keep going rather than waiting
    // out the interval, which is what drains a backlog after reconnecting.
    if (queue.size() > 0) scheduleFlush(0);
  }

  /**
   * Show the per-event refusals a 202 can carry, under both key classes.
   *
   * These events are GONE — there is no quarantine and no retry that recovers
   * them — and since `track()` never throws, this array is the only
   * notice anyone ever gets. So it is an error in production too: an over-cap
   * property is a bug in the caller's code that costs them data on every call.
   */
  async function surfaceRejections(response: Response, sent: RawEvent[]): Promise<void> {
    try {
      const body = (await response.clone().json()) as {
        rejected?: { eventId: string; reason: TogoErrorCode }[];
      };
      for (const { eventId, reason } of body.rejected ?? []) {
        // The name, not the id, in the message, so an error tracker groups one
        // bug's events together; the id is in `eventIds`.
        const eventName = sent.find((event) => event.eventId === eventId)?.eventName;
        report(
          reason,
          `"${eventName}" was rejected (${reason}): ` +
            `https://togohq.ai/docs/reference/event-diagnostics#${reason}`,
          [eventId],
          eventName,
        );
      }
    } catch {
      // A 202 with an unreadable body is not worth surfacing anything about.
    }
  }

  /**
   * Queue one event, unless it is over 256 KiB as UTF-8 JSON: then it is dropped here, never sent, and reported under every key — an
   * event that large is a payload, not a fact about what a person did. False
   * when it was not queued.
   */
  function enqueue(event: RawEvent): boolean {
    if (disabled) return false;
    let bytes = 0;
    try {
      bytes = utf8Length(JSON.stringify(event));
    } catch {
      // Unserializable (a BigInt, a cycle). Dropped here, never queued: a batch
      // now stays queued until its response settles it, so one such event would
      // make every later batch's JSON.stringify throw and nothing on the page
      // would ever be sent again (code-review on PR #235).
      report(
        'property_value_invalid',
        `"${event.eventName}" not sent: a property value is not JSON (a BigInt or a cycle)`,
        [event.eventId],
        event.eventName,
      );
      return false;
    }
    if (bytes > MAX_EVENT_BYTES) {
      report(
        'event_too_large',
        `"${event.eventName}" not sent: ${bytes} bytes, over ${MAX_EVENT_BYTES}. Send only what a chart needs`,
        [event.eventId],
        event.eventName,
      );
      return false;
    }
    queue.hydrate();
    queue.add(event);
    // Not while the page closes: an ordinary send would take part of the
    // `keepalive` budget the page-close send needs.
    if (queue.size() >= batchSize && !closing) flushDetached();
    else scheduleFlush();
    return true;
  }

  /**
   * The one gate every event goes through, defined and untyped alike.
   *
   * Three outcomes: buffered in memory (`pending`), dropped (`denied`), or
   * stamped and queued. Routing BOTH forms of `track()` — and our own `$`
   * events — through here is what keeps any of them from being a consent
   * bypass.
   */
  function submit(
    eventName: string,
    properties: Properties,
    versions: SubmitExtras = {},
    // The property-count drops the caller already collected, counted on the map
    // as sent before the name checks (`capCount()`).
    cuts: Cut[] = [],
  ): string | undefined {
    if (disabled) return undefined;
    const traits = versions.personProperties;
    // Checked BEFORE the consent branch so a consent-gated page still learns,
    // and on the trait maps too, which carry the same ceilings (`limits.ts`).
    // An over-long value: cut under a live key and sent whole under a test key,
    // for the inspector to show the edge's cut — and reported, with
    // the drops, once the event has its id, so the report names the event that
    // was kept.
    const tell = (eventId: string) =>
      reportCuts(cuts, reportedCuts, (code, message, property) =>
        report(code, message, [eventId], eventName, property),
      );
    const cap = <T extends Properties | undefined>(values: T): T =>
      capValues(eventName, values, options.writeKey, cuts);
    properties = cap(properties);
    // An absent map stays absent on the wire: `JSON.stringify` drops `undefined`.
    if (traits)
      versions = {
        ...versions,
        personProperties: { ...traits, set: cap(traits.set), setOnce: cap(traits.setOnce) },
      };

    if (consent.isPending()) {
      // Nothing stored, nothing sent, no identifier minted. The event is held
      // with only what the caller gave us plus the time it happened — the
      // timestamp is kept because the whole point is to rescue the landing
      // pageview and its campaign, which is worthless stamped at decision time.
      // The id is minted now and held with it, so the caller's id is the one
      // the released event arrives under.
      const eventId = randomId();
      const evicted = consent.buffer({
        eventName,
        properties,
        clientEventTs: new Date().toISOString(),
        eventId,
        ...(userId ? { userId } : {}),
        ...versions,
      });
      tell(eventId);
      if (evicted)
        report(
          'queue_full',
          `"${evicted.eventName}" dropped: over consentBufferMaxEvents awaiting consent`,
          evicted.eventId ? [evicted.eventId] : [],
          evicted.eventName,
        );
      return eventId;
    }

    // denied: onDenied is 'drop', a choice, so nothing is reported either.
    if (!consent.permitted()) return undefined;

    const stamped = stamp(eventName, properties, Date.now(), versions);
    if (!stamped) return undefined;
    if (!enqueue(stamped)) return undefined;
    tell(stamped.eventId);
    return stamped.eventId;
  }

  function stamp(
    eventName: string,
    properties: Properties,
    occurredAtMs: number,
    versions: SubmitExtras = {},
    held?: {
      sessionId: string | undefined;
      userId: string | undefined;
      eventId: string | undefined;
    },
  ): RawEvent | undefined {
    const ids = identity();
    if (!ids) return undefined;

    // Stamped now, so a queued event keeps it. A released event has none: it was
    // held because nothing could be read or stored yet.
    const stampedExperiments = held ? undefined : experiments.stampFor(eventName);
    // A released event carries the userId of its call, not of the release.
    const eventUserId = held ? held.userId : userId;
    const sessionId = held
      ? held.sessionId
      : 'session' in versions
        ? versions.session
        : session.touch(Date.now(), hasHumanPresent(), (id) =>
            sessionStarted(id, occurredAtMs, eventUserId, versions.page ? versions : context()),
          );
    return {
      eventName,
      clientEventTs: new Date(occurredAtMs).toISOString(),
      eventId: held?.eventId ?? randomId(),
      anonymousId: ids.anonymousId,
      deviceId: ids.deviceId,
      ...(eventUserId ? { userId: eventUserId } : {}),
      // Omitted entirely when there is no session. Absent means absent: the
      // read path EXCLUDES null from session metrics rather than grouping it as
      // one session, so a sentinel here would become a bucket holding every
      // sessionless event in the project.
      ...(sessionId ? { sessionId } : {}),
      ...(versions.eventVersion !== undefined ? { eventVersion: versions.eventVersion } : {}),
      properties,
      ...(versions.personProperties ? { personProperties: versions.personProperties } : {}),
      // Both read from the device, never from customer code. An absent one is
      // an `undefined` key, which the JSON on the way to the edge drops.
      timezone: versions.timezone,
      page: versions.page,
      ...(stampedExperiments ? { experiments: stampedExperiments } : {}),
      sdk: { name: SDK_NAME, version: SDK_VERSION },
    };
  }

  /**
   * `$session_started`, queued immediately before the event that opened the
   * session, carrying that event's time and page. It
   * goes through `stamp()` and `enqueue()` like any event: the caller holds
   * consent and a present human already, and it joins the offline queue.
   *
   * `$identify` and the profile carrier are not given page context, but a
   * session they open still started on a page, so that is read here.
   */
  function sessionStarted(
    sessionId: string,
    occurredAtMs: number,
    startedBy: string | undefined,
    where: Pick<SubmitExtras, 'timezone' | 'page'>,
  ): void {
    const started = stamp(
      SESSION_STARTED_EVENT,
      {},
      occurredAtMs,
      { timezone: where.timezone, page: where.page },
      { sessionId, userId: startedBy, eventId: undefined },
    );
    if (started) enqueue(started);
  }

  /**
   * Release what was held, under the identifiers minted on the decision.
   *
   * One session for the whole buffer: these events happened before any decision
   * existed, they are contiguous by construction, and cutting them by a clock
   * that was not running is an invention. If that session is new, its
   * `$session_started` takes the first held event's time, and the page of the
   * first held event that has one (a held `$identify` carries none).
   */
  function releaseBuffer(): void {
    const held = consent.drain();
    if (held.length === 0) return;

    const sessionId = session.touch(Date.now(), hasHumanPresent(), (id) => {
      const first = held[0]!;
      sessionStarted(
        id,
        Date.parse(first.clientEventTs),
        first.userId,
        held.find((event) => event.page) ?? context(),
      );
    });
    for (const event of held) {
      const stamped = stamp(
        event.eventName,
        event.properties,
        Date.parse(event.clientEventTs),
        // A held event IS its extras: `stamp()` reads only the fields it names.
        event,
        { sessionId, userId: event.userId, eventId: event.eventId },
      );
      if (stamped) enqueue(stamped);
    }
  }

  /**
   * `pagehide`, not `beforeunload` and not `unload`.
   *
   * The other two are unreliable on mobile Safari and they break the
   * back/forward cache — registering one makes a page ineligible for it, so
   * the navigation the customer's users actually notice gets slower in exchange
   * for an event we would not have received anyway.
   *
   */
  function onPageHide(): void {
    // DISCARD if pending, flush if permitted. Flushing an undecided buffer
    // because the tab closed is precisely what the gate was for — it would turn
    // "no decision" into "sent anyway" at the one moment nobody is watching.
    if (consent.isPending()) {
      consent.discard();
      return;
    }
    // The view's `$page_left`, queued here and not by a listener of its own,
    // so it is in the queue before the page-close batch reads it, and first in
    // that batch.
    closing = true;
    left = undefined;
    autocapture?.end();
    closing = false;
    // The page-close batch: only what fits the browser's `keepalive` budget.
    // The rest stays queued for the next page load.
    flush(true, left).catch(() => undefined);
  }

  const teardownTarget: EventTarget | undefined =
    typeof addEventListener === 'function' ? (globalThis as unknown as EventTarget) : undefined;
  teardownTarget?.addEventListener('pagehide', onPageHide);

  // The construction-time half of the withdrawal purge. A customer whose CMP
  // says `denied` at load has a stored queue on THIS origin that an earlier
  // `setConsent('denied')` on a sibling subdomain could not reach —
  // `localStorage` is per-origin — so it is deleted here rather than read.
  // Without this, the first permitted flush on this origin would upload events
  // from before the refusal.
  if (consent.state() === 'denied') queue.clear();

  /**
   * Autocapture's page view: its page, zone and session, read when it began,
   * for its `$page_left` to carry. Read even when `$page_viewed` is off.
   */
  let view: Pick<SubmitExtras, 'timezone' | 'page'> & { session?: string } = {};
  /** The id of the `$page_left` just queued, for the page-close batch to lead with. */
  let left: string | undefined;
  const autocapture = startAutocapture(options.autocapture, {
    view(send) {
      const where = context();
      if (send && !disabled) submit(PAGE_VIEWED_EVENT, {}, where);
      view = { ...where, session: session.current() };
    },
    leave(measures) {
      // The view's session, or — when the view began before consent and had
      // none — the current one, without touching it.
      if (!disabled)
        left = submit(PAGE_LEFT_EVENT, measures, {
          ...view,
          session: view.session ?? session.current(),
        });
    },
  });

  function detachTeardown(): void {
    autocapture?.stop();
    teardownTarget?.removeEventListener('pagehide', onPageHide);
  }

  /** Logout: the body of `reset()`, also run by `identify()` for a different user. */
  function resetIdentity(): void {
    // Keep deviceId, rotate anonymousId. The device is still the same device;
    // the person using it may not be, so the next anonymous stretch must not
    // be attributable to the one that just ended.
    userId = undefined;
    // Removing is not writing, so this needs no consent check: a stored id
    // outliving the logout would put the next person's events on this user.
    store.remove(USER_ID_KEY);
    // Rotate only if we had one to rotate. After a `denied` or before the
    // first permitted write there is nothing stored, and minting here would
    // be a write on a device that has not permitted one.
    if (consent.permitted()) {
      anonymousId = randomId();
      store.write(ANONYMOUS_ID_KEY, anonymousId);
    } else {
      anonymousId = undefined;
    }
    // One call, three keys. The session half is the same argument as the
    // anonymous half: the device is the same, the person may not be, and the
    // next stretch must not be attributable to the one that just ended.
    // Nothing is minted here — the NEXT event opens the new session, because
    // a session never starts without an event behind it.
    session.clear();
    experiments.forgetIdentity();
  }

  return {
    track(nameOrEvent: string | DefinedEvent, properties?: Properties) {
      const defined = typeof nameOrEvent === 'string' ? undefined : nameOrEvent;
      const eventName = defined ? defined.eventName : (nameOrEvent as string);
      // `$` names are ours: dropped here, or sent under a test key for the
      // edge to refuse where verify_tracking shows it (`reserved.ts`). Checked
      // here, not in submit(), which sends ours.
      // An empty or over-long name fails the edge's schema for the whole batch —
      // a 400 that would drop every good event queued beside it. Refused here,
      // per event, like a reserved name.
      if (
        typeof eventName !== 'string' ||
        eventName.length === 0 ||
        eventName.length > MAX_EVENT_NAME_LENGTH
      ) {
        const named = typeof eventName === 'string' && eventName.length > 0;
        report(
          named ? 'event_name_too_long' : 'event_name_empty',
          `an event was not sent: its name must be 1 to ${MAX_EVENT_NAME_LENGTH} ` +
            `characters (got ${typeof eventName === 'string' ? eventName.length : typeof eventName}).`,
          [],
          named ? eventName : undefined,
        );
        return undefined;
      }
      // A disabled client sends nothing and has already said why once.
      const reserved = disabled ? undefined : checkReservedName(eventName, options.writeKey);
      if (reserved) {
        // Sent under a test key: the edge's refusal reaches onError, never both.
        if (reserved.send) logError(reserved.message);
        else {
          report('event_name_reserved', reserved.message, [], eventName);
          return undefined;
        }
      }
      // Defaults and context on `track()` events only — never on `$identify`
      // or `$set_person_properties`, which are a claim and a profile write.
      // A customer's `$` keys, sent or default, are checked after the merge
      // (`reserved.ts`).
      const merged = withDefaults(eventName, defined ? defined.properties : (properties ?? {}));
      // The property count first, on the merged map as sent, so the name checks
      // after it see what the edge would.
      const cuts: Cut[] = [];
      return submit(
        eventName,
        disabled
          ? merged
          : checkKeys(
              capCount(eventName, merged, options.writeKey, cuts),
              options.writeKey,
              (message, code, property) => report(code, message, [], eventName, property),
            ),
        defined ? { eventVersion: defined.eventVersion, ...context() } : context(),
        cuts,
      );
    },

    // Identity only — profile properties go through setPersonProperties(),
    // never identify() — in three cases: the same user changes nothing, a different one is a logout
    // the application forgot, and a new one is linked at once by `$identify` —
    // the claim that ties this browser's anonymous id to the user, sent now
    // rather than whenever the next event happens to be.
    identify(id) {
      if (id === userId) return undefined;
      if (userId !== undefined) resetIdentity();
      userId = id;
      if (consent.permitted()) store.write(USER_ID_KEY, id);
      const eventId = submit(IDENTIFY_EVENT, {});
      // The unit changed: a `user_id` experiment read just after sign-in finds the
      // member's answer, or this fetch already in flight.
      experiments.prefetch();
      return eventId;
    },

    // A carrier event of its own rather than waiting for the next `track()`: a
    // user who fills in a form and leaves would otherwise take the profile with
    // them. The server applies it and does not store it as an event (Decision 7).
    setPersonProperties(update) {
      // `email` and `name` become `$email` and `$name` here; the wire keeps
      // `{ set, setOnce, unset }` (`reserved.ts`).
      // The property count first, on each map as sent — `set` with the `$email`
      // and `$name` the SDK adds — before the name checks.
      const cuts: Cut[] = [];
      const cap = <T extends Properties | string[] | undefined>(
        map: T,
        name: string,
        extra?: string[],
      ) => capCount(PERSON_PROPERTIES_CARRIER_EVENT, map, options.writeKey, cuts, name, extra);
      const ops = disabled
        ? undefined
        : toPersonOps(
            {
              ...update,
              set: cap(
                update.set,
                'set',
                TYPED_PERSON_PROPERTIES.filter((field) => update[field] !== undefined).map(
                  (field) => '$' + field,
                ),
              ),
              setOnce: cap(update.setOnce, 'setOnce'),
              unset: cap(update.unset, 'unset'),
            },
            options.writeKey,
            (message, code, property) => report(code, message, [], undefined, property),
          );
      return ops && submit(PERSON_PROPERTIES_CARRIER_EVENT, {}, { personProperties: ops }, cuts);
    },

    reset() {
      resetIdentity();
      experiments.prefetch();
    },

    // Never `flush` itself: a handler passed as `onClick={client.flush}` would
    // hand its event in as the page-close flag.
    // And after any send in flight: that one read the queue before the events
    // the caller just tracked, so the caller's flush must start a send of its own.
    flush: async () => {
      if (inFlight) await inFlight.catch(() => undefined);
      return flush();
    },

    // READ the store, do not just report the in-memory handle.
    //
    // With lazy minting these are `undefined` until the first permitted write,
    // and an earlier version returned the handle alone — so on a fresh page
    // load with a perfectly good cookie sitting there, both returned
    // `undefined` until something called `track()`. Their own JSDoc says they
    // return what is stored.
    //
    // Reading an EXISTING value is not minting: principle 5 is about not
    // WRITING to a device before it is permitted, and a read is not a write.
    // `getSessionId()` already did it this way, which is what made the
    // inconsistency visible.
    getAnonymousId: () => anonymousId ?? store.read(ANONYMOUS_ID_KEY),
    getDeviceId: () => deviceId ?? options.deviceId ?? store.read(DEVICE_ID_KEY),
    getSessionId: () => session.current(),

    setConsent(next) {
      const change = consent.set(next);
      if (change.from === change.to) return;

      if (next === 'denied') {
        // Delete the stored queue before anything else can read it. This is
        // the half the cross-origin case needs: `setConsent('denied')` on
        // `app.` cannot reach `www.`'s `localStorage`, so `www.` must purge on
        // its own next load — which is what the construction-time branch below
        // the client does.
        queue.clear();
        experiments.clear();
      }

      if (change.eraseStorage) {
        // Every key in the withdrawal set, across both substrates. Then the
        // in-memory handles, or the next event would be stamped with
        // identifiers that no longer exist on the device.
        store.clearAll();
        deviceId = undefined;
        anonymousId = undefined;
      }

      if (next === 'denied') consent.discard();
      // A `userId` asserted while writes were not permitted is persisted at the
      // first moment they are, like the ids minted then.
      if (userId !== undefined && consent.permitted()) store.write(USER_ID_KEY, userId);
      if (change.flushBuffer) releaseBuffer();
      // The first moment a write is permitted: the ids and the fetch init() could not make.
      begin();
    },

    getConsent: () => consent.state(),

    getExperiment: (name) => experiments.get(name),
    start: begin,

    store,
    stop: detachTeardown,
    disable,
  };
}
