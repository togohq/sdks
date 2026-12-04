import { readApp } from '../../browser/src/app.js';
import type { DefinedEvent } from '../../browser/src/defined.js';
import { createDefaults } from '../../browser/src/defaults.js';
import {
  ENVELOPE_VERSION,
  EXPERIMENT_ENTERED_EVENT,
  MAX_EVENT_BYTES,
  MAX_EVENT_NAME_LENGTH,
  MAX_BATCH_SIZE,
  PERSON_PROPERTIES_CARRIER_EVENT,
  type Properties,
  type RawBatch,
  type RawEvent,
} from '../../browser/src/envelope.js';
import {
  createReporter,
  logError,
  type OnError,
  type TogoErrorCode,
} from '../../browser/src/errors.js';
import { keyClass } from '../../browser/src/keys.js';
import { capCount, capValues, reportCuts, type Cut } from '../../browser/src/limits.js';
import {
  checkKeys,
  checkReservedName,
  toPersonOps,
  TYPED_PERSON_PROPERTIES,
  type PersonPropertyUpdate,
} from '../../browser/src/reserved.js';
import { TUNING, type Tuning } from '../../browser/src/tuning.js';
import {
  createNodeExperiments,
  DEFAULT_ASSIGN_ENDPOINT,
  type ExperimentPerson,
  type ExperimentResult,
} from './experiments.js';

/**
 * The envelope's `sdk.name`. Wire format, and permanent once published: the
 * curation job maps it to `event_source = 'server'`, and it lands on every row
 * as `context.sdk_name`. One name everywhere — the `node` directory, `@togohq/sdk-node`.
 */
export const SDK_NAME = 'sdk-node';
export const SDK_VERSION = '2.5.3';
export const DEFAULT_ENDPOINT = 'https://in.togohq.ai';

/**
 * A batch's byte budget: 4 MiB, every server SDK's batch limit, set on its own
 * rather than derived from the edge's 5 MiB `MAX_BATCH_BYTES` — a datacenter
 * network, so the limit is the edge's less headroom.
 * Without one, a 413 would drop every event in a count-packed batch for one
 * oversized neighbour.
 */
const BATCH_BYTE_BUDGET = 4 * 1024 * 1024;
const encoder = new TextEncoder();

/**
 * Up to `max` events from the front of the queue whose JSON fits the budget —
 * and always at least one, so an event too large to send alone is the only
 * thing a 413 costs.
 */
/**
 * The queue's byte bound, beside its 10,000-event count:
 * 32 MiB — eight full batches, ~1.5% of a 2 GiB container. The queue lives in
 * the customer's process while the endpoint is unreachable, and a count alone
 * would let 10,000 events of 256 KiB hold 2.5 GiB of it.
 */
const MAX_QUEUE_BYTES = 32 * 1024 * 1024;

/** One event's JSON as UTF-8 bytes — the unit every size limit is in. Measured once per event. */
const sizes = new WeakMap<RawEvent, number>();
function sizeOf(event: RawEvent): number {
  let size = sizes.get(event);
  if (size === undefined) {
    size = encoder.encode(JSON.stringify(event)).length;
    sizes.set(event, size);
  }
  return size;
}

function takeBatch(queue: RawEvent[], max: number): RawEvent[] {
  let bytes = 0;
  let count = 0;
  while (count < queue.length && count < max) {
    const size = sizeOf(queue[count]!) + 1;
    if (count > 0 && bytes + size > BATCH_BYTE_BUDGET) break;
    bytes += size;
    count += 1;
  }
  return queue.splice(0, count);
}

/**
 * Who an event is about, named on EVERY call, because a server process serves
 * many people and must remember none of them between calls.
 *
 * At least one of `userId` and `anonymousId` is required. The SDK never makes
 * one up: `userId` is yours, and `anonymousId` is only ever the browser's,
 * forwarded — read it from `@togohq/sdk-browser`'s cookie or send it up from the
 * page. There is no `deviceId`: a server is not the person's device, so its
 * events carry no device context at all.
 */
export interface Person {
  userId?: string;
  anonymousId?: string;
  /**
   * Pass only the browser's `getSessionId()`, forwarded, so a server-confirmed
   * purchase joins the visit it belongs to. It defines nothing: a server has no
   * sessions, so this SDK never generates one and never sends a start event.
   * Your own identifier for a session is an ordinary event property.
   */
  sessionId?: string;
}

export interface NodeClientOptions {
  /** The project's write key (`togo_pkl_…` or `togo_pkt_…`). */
  writeKey: string;
  /** Defaults to `https://in.togohq.ai`. */
  endpoint?: string;
  /** Where experiment assignments come from. Defaults to the production Worker. */
  assignEndpoint?: string;
  /**
   * Events per request: 100 (the default) to 500. Only ever raised — a backfill
   * sends fewer, fuller requests. To send at once, `await flush()`.
   */
  batchSize?: number;
  /**
   * How long an event may wait before it is sent: 10 (the default) to 60
   * seconds. Seconds, and the unit in the name, because a server SDK in any
   * other language takes seconds or a duration type, and a millisecond number
   * copied from another vendor's option fails here by name rather than by
   * waiting hours.
   */
  flushIntervalSeconds?: number;
  /**
   * Properties stamped on every `track()` event — `{ service: 'billing' }`. Set
   * once here and never changed: there is no `register()`, because state a
   * request could change would land on the next request's person. An event's
   * own value for the same key wins, and the collision is logged once. Define
   * each one like any other event property: list it in every event's definition.
   */
  defaultProperties?: Properties;
  /**
   * Your service's version and build — `appVersion: '2.4.0'`, `appBuild: '412'`
   * — sent once per batch and read as `$app_version` and `$app_build`, so a
   * chart splits by release. Each 1–64 characters. Neither is sent unless given.
   */
  appVersion?: string;
  appBuild?: string;
  /**
   * Events held in memory while the endpoint is unreachable. Default 10,000.
   * Past it, new events are dropped — with an error, never silently.
   */
  maxQueueSize?: number;
  /**
   * Called once for every event — or part of one — that will not be recorded,
   * and once when the client stops sending. Pass it to the service's error
   * tracker: `onError: (e) => Sentry.captureMessage(e.message)`. Always after
   * the call that caused it returns; what it throws is logged. `flush()`,
   * `withFlush()` and `shutdown()` wait for it, up to 2 seconds, so a function
   * that is about to end still reports. The log still shows every one.
   */
  onError?: OnError;
}

export interface NodeClient {
  /**
   * Record an event about `person`. Never throws. Returns the `eventId` it
   * queued — what `verify_tracking` checks by `eventIds` in a test — or
   * `undefined` when nothing was queued: no person, a reserved `$` name
   * under a live key (a test key sends it, for `verify_tracking` to report), after
   * `shutdown()`, a disabled client (a malformed write key, or one the
   * background check has already rejected) or a full queue. An id means
   * queued, not arrived. A property key starting with `$`, here or in
   * `defaultProperties`, is reserved for Togo: dropped with a log under a live
   * key, the event still sent; sent under a test key, so `verify_tracking`
   * reports `property_reserved`.
   */
  track(eventName: string, properties: Properties | undefined, person: Person): string | undefined;
  /** Record a generated binding's event about `person`. Never throws. Returns the `eventId`, as above. */
  track(event: DefinedEvent, person: Person): string | undefined;
  /**
   * Update `person`'s profile:
   * `setPersonProperties({ email: 'ada@example.com', name: 'Ada', set: { plan: 'pro' } }, { userId })`.
   * `email` and `name` are Togo's reserved person properties, typed, stored as
   * `$email` and `$name` — set them here, never as keys in `set`; `null`
   * removes one. For your own keys, `set` overwrites, `setOnce` keeps the
   * earliest value and `unset` removes. A `$` key in `set`, `setOnce` or
   * `unset` is dropped under a live key with a log, as in `track()`. Never
   * throws. Returns the `eventId` of the profile write it queued, or
   * `undefined` when it sent nothing — an empty call, or the cases `track()`
   * lists.
   */
  setPersonProperties(
    update: PersonPropertyUpdate,
    person: Omit<Person, 'sessionId'>,
  ): string | undefined;
  /**
   * Which variant of an experiment this person gets. Always a Promise, resolving
   * within 800 ms, and it never rejects: `variant` is `null` when there is no
   * answer. A participant's first call records `$experiment_entered`; a server
   * holds no state between calls, so later events are not stamped. A `device_id`
   * experiment is a non-participant here, because a server has no device.
   */
  getExperiment(name: string, person: ExperimentPerson): Promise<ExperimentResult>;
  /**
   * Send everything queued now. A send that fails on the network or with a
   * 5xx is retried twice within about a second before `flush()` resolves, then
   * left to the background retry. Never rejects.
   */
  flush(): Promise<void>;
  /**
   * Wrap a serverless handler so the queue is sent before it returns — after
   * the handler resolves or throws, with what it returned or threw unchanged:
   * `export const handler = analytics.withFlush(async (event) => { … })`.
   * The platform may freeze the process the moment a handler returns, and a
   * frozen process runs no timer, so this is what a Lambda, Azure Function or
   * Vercel function needs.
   */
  withFlush<A extends unknown[], R>(
    handler: (...args: A) => R | Promise<R>,
  ): (...args: A) => Promise<R>;
  /**
   * Send everything queued and stop. Call it before the process exits — in a
   * serverless handler, `withFlush()` or `await flush()` before returning
   * instead. Never rejects.
   */
  shutdown(): Promise<void>;
}

const MAX_BACKOFF_MS = 60_000;

/**
 * How one send ended. `retrying`: a network failure or `5xx`, worth a quick
 * retry. `throttled`: a `429` with no usable `Retry-After`, left to the
 * backoff. `stopped`: a `429` with one, or a `401` — a timer or nothing.
 */
type Outcome = 'drained' | 'retrying' | 'throttled' | 'stopped';
/**
 * Every request gives up after this long. Without it one hung connection held
 * `inFlight` forever — every later flush waited on it, and `shutdown()` on
 * `SIGTERM` never returned, so the process was killed at the platform's grace
 * period with the queue still in it. A timeout is a network failure: the batch
 * is requeued and retried with the same eventIds.
 */
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * The batching bounds. Batching is cost: every request is a Worker invocation,
 * three Queue operations and a key read whatever it carries, so the options
 * only go UP from the defaults (`browser/src/tuning.ts` has the reasoning). An
 * out-of-range value is clamped and said so once, never thrown.
 */
const BATCH_SIZE = { min: 100, max: MAX_BATCH_SIZE };
const FLUSH_INTERVAL_SECONDS = { min: 10, max: 60 };

/**
 * The waits between the retries inside an explicit `flush()`. In a serverless
 * function that flush is the last chance — the backoff timer may never run in
 * a frozen process — so a blip gets two quick retries before the handler
 * returns. Short, because the caller is holding a response for them; the
 * eventIds are unchanged, so a retry of a batch that did land is deduplicated.
 */
const FLUSH_RETRY_DELAYS_MS = [200, 800];
/**
 * The quick retries' whole budget, waits and requests together. A retry gets
 * what is left as its timeout, and none starts once it is spent — so `flush()`
 * never holds a handler longer than its first attempt could on its own (a
 * Lambda's default timeout is 3 s; three full `REQUEST_TIMEOUT_MS` would be 30).
 */
const FLUSH_RETRY_BUDGET_MS = 2_000;

/** `value` within `range`, the default when it is not a number, and a log when it was moved. */
function bounded(
  name: string,
  value: unknown,
  fallback: number,
  range: { min: number; max: number },
  log: (message: string) => void,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    log(`${name} must be a number from ${range.min} to ${range.max}; using ${fallback}.`);
    return fallback;
  }
  const clamped = Math.min(Math.max(value, range.min), range.max);
  if (clamped !== value) {
    log(
      `${name} ${value} is outside ${range.min}–${range.max}; using ${clamped}.` +
        (value < range.min ? ' To send events at once, await flush().' : ''),
    );
  }
  return clamped;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The environment variables that say the process is a serverless function,
 * which the platform freezes once a handler returns, so each invocation is a
 * batch that must be flushed before it ends. Vercel and Netlify functions run on Lambda
 * and set the first too; `vercel dev` and Azure Functions Core Tools set theirs
 * locally, which is where a coding agent sees the warning.
 */
const SERVERLESS_ENV = [
  'AWS_LAMBDA_FUNCTION_NAME',
  'FUNCTIONS_WORKER_RUNTIME',
  'VERCEL',
  'NETLIFY',
];

/** The first serverless variable this process has set, if any. */
function serverlessEnv(): string | undefined {
  const env = typeof process === 'undefined' ? undefined : process.env;
  return SERVERLESS_ENV.find((name) => nonEmpty(env?.[name]) !== undefined);
}

/** How long `flush()` and `shutdown()` wait for `onError` to settle. */
const DELIVERY_WAIT_MS = 2_000;

/** How many 307 or 308 redirects one upload follows before keeping the batch. */
const MAX_REDIRECTS = 3;

/**
 * Where a 307 or 308 points, when that is the same place: the same host and
 * port, `http` to `https` on the default ports included, `https` to `http`
 * never. Anything else is not followed.
 */
function sameHostRedirect(from: string, response: Response): string | undefined {
  if (response.status !== 307 && response.status !== 308) return undefined;
  const location = response.headers.get('Location');
  if (!location) return undefined;
  let source: URL;
  let to: URL;
  try {
    source = new URL(from);
    to = new URL(location, from);
  } catch {
    return undefined;
  }
  if (to.protocol !== 'https:' && to.protocol !== 'http:') return undefined;
  if (source.protocol === 'https:' && to.protocol !== 'https:') return undefined;
  if (to.hostname.toLowerCase() !== source.hostname.toLowerCase()) return undefined;
  const port = (url: URL) => url.port || (url.protocol === 'https:' ? '443' : '80');
  const upgrade =
    source.protocol === 'http:' &&
    port(source) === '80' &&
    to.protocol === 'https:' &&
    port(to) === '443';
  return port(to) === port(source) || upgrade ? to.href : undefined;
}

/** Never throws from here down: an analytics call must not take down the handler it sits in. */
export function createClient(options: NodeClientOptions): NodeClient {
  const endpoint = (options.endpoint ?? DEFAULT_ENDPOINT).replace(/\/$/, '');
  const warn = (message: string): void => {
    // eslint-disable-next-line no-console
    console.warn(`[togo] ${message}`);
  };
  /** An answer that is not the edge's was logged once; the next ones are only retried. */
  let warnedNotTheEdge = false;
  if ((options as { flushIntervalMs?: unknown }).flushIntervalMs !== undefined) {
    warn(
      'flushIntervalMs is no longer an option and was ignored; use flushIntervalSeconds (10–60). ' +
        'To send events at once, await flush().',
    );
  }
  const tuning: Tuning = (options as { [TUNING]?: Tuning })[TUNING] ?? {};
  const batchSize =
    tuning.batchSize ?? bounded('batchSize', options.batchSize, BATCH_SIZE.min, BATCH_SIZE, warn);
  const flushIntervalMs =
    tuning.flushIntervalMs ??
    bounded(
      'flushIntervalSeconds',
      options.flushIntervalSeconds,
      FLUSH_INTERVAL_SECONDS.min,
      FLUSH_INTERVAL_SECONDS,
      warn,
    ) * 1000;
  const maxQueueSize = Math.max(1, options.maxQueueSize ?? 10_000);
  // One client is one build: read once, sent on every batch.
  const app = readApp(options.appVersion, options.appBuild);

  const queue: RawEvent[] = [];
  const withDefaults = createDefaults(options.defaultProperties);
  // Which over-long values this client has already reported (`limits.ts`).
  const reportedCuts = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  /**
   * The serverless warning, given when the SDK sees a serverless runtime and
   * no `flush()`: said once per process, never through
   * `onError`, because nothing is lost yet. `timerSends` counts the interval
   * timer's sends since the last `flush()` call.
   */
  const serverless = serverlessEnv();
  let warnedServerless = false;
  let timerSends = 0;
  let attempt = 0;
  let inFlight: Promise<void> | undefined;
  let disabled = false;
  let closed = false;
  let lastOutcome: Outcome = 'drained';
  /** The queue's bytes, kept as it changes so an enqueue never sums the backlog. */
  let queueBytes = 0;
  /**
   * When automatic sends may resume: set by a failure's
   * backoff or a `429`'s `Retry-After`, cleared by any send that settles. There
   * is ONE retry timer, and new events never send around it — otherwise an
   * outage's retry rate grows with the customer's traffic.
   */
  let holdUntil = 0;
  /**
   * What a full queue evicted, reported together at the next send attempt:
   * the ids and the first name only, never the events — during an outage they
   * would otherwise hold every evicted property in memory, past the 32 MiB
   * bound (code-review on PR #235).
   */
  let evicted: string[] = [];
  let evictedName: string | undefined;

  /** `onError` deliveries not yet settled, which `flushNow()` waits for. */
  const deliveries = new Set<Promise<unknown>>();
  const report = createReporter(options.onError, (delivery) => {
    deliveries.add(delivery);
    delivery.finally(() => deliveries.delete(delivery)).catch(() => {});
  });

  function disable(message: string, code: TogoErrorCode): void {
    if (disabled) return;
    disabled = true;
    clearTimer();
    const lost = queue.splice(0).map((event) => event.eventId);
    queueBytes = 0;
    report(
      code,
      lost.length > 0 ? `${message} ${lost.length} queued event(s) were dropped.` : message,
      lost,
    );
  }

  const kind = keyClass(options.writeKey);
  if (kind !== 'write') {
    disable(
      kind === 'secret'
        ? "writeKey is a SECRET key, not a write key. Use the project's write key " +
            '(togo_pkl_… or togo_pkt_…). No events will be sent.'
        : 'writeKey is not a write key (togo_pkl_… or togo_pkt_…). Check for an ' +
            'unset environment variable. No events will be sent.',
      'write_key_invalid',
    );
  }

  function clearTimer(): void {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  }

  /**
   * Unref'd, so an idle client never holds a process open — `beforeExit`
   * below sends what is left when the process would otherwise end.
   */
  function scheduleFlush(delayMs?: number): void {
    if (timer !== undefined || disabled) return;
    const byInterval = delayMs === undefined;
    timer = setTimeout(() => {
      timer = undefined;
      if (byInterval) warnIfServerless();
      flush().catch(() => {});
    }, delayMs ?? flushIntervalMs);
    timer.unref?.();
  }

  /**
   * The interval timer is about to send events no `flush()` sent. ONE such send
   * is normal: a handler that runs past the interval and then flushes, by
   * `withFlush()`, by hand or through `waitUntil`, lets the timer fire once
   * first. TWO in a row with no `flush()` call between them is code that never
   * flushes — a handler returning with its events still queued, which here
   * the process happened to survive (a local emulator, a warm instance thawed
   * for the next call) and next time may not.
   */
  function warnIfServerless(): void {
    if (serverless === undefined || queue.length === 0) return;
    timerSends += 1;
    if (warnedServerless || timerSends < 2) return;
    warnedServerless = true;
    warn(
      `events were sent twice by the ${flushIntervalMs / 1000}-second timer with no flush() ` +
        `between, in a serverless function (${serverless} is set). The platform can freeze the ` +
        'function once a handler returns, and events still queued then are lost. Wrap every ' +
        'handler that tracks in analytics.withFlush(handler), or await analytics.flush() before ' +
        'it returns.',
    );
  }

  /** Exponential, capped, with jitter, so a fleet recovering from one outage does not retry in step. */
  function backoffMs(): number {
    const base = Math.max(flushIntervalMs, 1_000);
    const exponential = Math.min(base * 2 ** attempt, MAX_BACKOFF_MS);
    return Math.round(exponential * (0.5 + Math.random() / 2));
  }

  /** Put events back at the front after a send that did not settle them. */
  function requeue(events: RawEvent[]): void {
    queue.unshift(...events);
    for (const event of events) queueBytes += sizeOf(event);
  }

  /**
   * Queue one event, evicting the OLDEST past either bound: the
   * newest are the ones a developer debugging is looking at, and
   * an eviction rule by size would drop the same kinds of event every time.
   * Every evicted id is reported, together, at the next send attempt — one
   * `onError` call per retry rather than one per event during an outage.
   */
  function enqueue(event: RawEvent): string {
    queue.push(event);
    queueBytes += sizeOf(event);
    while (queue.length > 1 && (queue.length > maxQueueSize || queueBytes > MAX_QUEUE_BYTES)) {
      const oldest = queue.shift()!;
      queueBytes -= sizeOf(oldest);
      evictedName ??= oldest.eventName;
      evicted.push(oldest.eventId);
    }
    // During a backoff, reaching the batch count does not send: the one
    // retry timer does. Otherwise a busy server would send a doomed request per
    // batch-count of events, each waiting out its timeout.
    if (queue.length >= batchSize && Date.now() >= holdUntil) flush().catch(() => {});
    else scheduleFlush();
    return event.eventId;
  }

  /** Report what a full queue evicted since the last report, every id in one call. */
  function reportEvicted(): void {
    if (evicted.length === 0) return;
    const lost = evicted;
    const name = evictedName;
    evicted = [];
    evictedName = undefined;
    report(
      'queue_full',
      `the in-memory queue was full (${maxQueueSize} events or ${MAX_QUEUE_BYTES / 1024 / 1024} MiB) ` +
        `while the ingest endpoint was unreachable; the ${lost.length} oldest event(s) were dropped.`,
      lost,
      name,
    );
  }

  /**
   * The one gate every event passes. Logs and drops what can never become a
   * valid event; logs and SENDS one with too many properties, for the edge to
   * refuse with a code; reports an over-long value and cuts it under a live
   * key, sending it whole under a test key for the inspector, because the value that crosses the
   * limit is usually a real visitor's long URL that no test run shows, and
   * refusing the event would lose it.
   */
  function submit(
    eventName: string,
    properties: Properties,
    person: Person | undefined,
    extras: Pick<RawEvent, 'eventVersion' | 'personProperties'> = {},
    fromTrack = false,
    // A profile write's property-count drops, which `setPersonProperties()`
    // collected on the maps as sent, before the name checks.
    cuts: Cut[] = [],
  ): string | undefined {
    if (disabled) return undefined;
    // An empty or over-long name fails the edge's schema for the WHOLE batch —
    // a 400 that would drop every other person's events queued beside it.
    // Refused here, per event, as the browser SDK does.
    if (
      typeof eventName !== 'string' ||
      eventName.length === 0 ||
      eventName.length > MAX_EVENT_NAME_LENGTH
    ) {
      const named = typeof eventName === 'string' && eventName.length > 0;
      report(
        named ? 'event_name_too_long' : 'event_name_empty',
        `an event was dropped: its name must be 1 to ${MAX_EVENT_NAME_LENGTH} characters ` +
          `(got ${typeof eventName === 'string' ? eventName.length : typeof eventName}).`,
        [],
        named ? eventName : undefined,
      );
      return undefined;
    }
    if (closed) {
      report(
        'client_shutdown',
        `"${eventName}" was tracked after shutdown() and was dropped.`,
        [],
        eventName,
      );
      return undefined;
    }
    const userId = nonEmpty(person?.userId);
    const anonymousId = nonEmpty(person?.anonymousId);
    if (userId === undefined && anonymousId === undefined) {
      report(
        'identity_missing',
        `"${eventName}" names no person, so it was dropped. Pass { userId } — your own id for ` +
          `the signed-in user — or { anonymousId } forwarded from the browser SDK. A server ` +
          `never makes one up.`,
        [],
        eventName,
      );
      return undefined;
    }
    // `$` names are ours: dropped here, or sent under a test key for the edge
    // to refuse where verify_tracking shows it (`reserved.ts`). A `track()`
    // name only — the carrier is ours — and after every other drop, so the log
    // never says "sent" about an event that is then dropped.
    if (fromTrack) {
      const reserved = checkReservedName(eventName, options.writeKey);
      if (reserved) {
        // Sent under a test key: the edge's refusal reaches onError, never both.
        if (reserved.send) logError(reserved.message);
        else {
          report('event_name_reserved', reserved.message, [], eventName);
          return undefined;
        }
      }
      // A customer's property names, sent or default: a `$` name or one the
      // registry cannot hold is reported under every key, dropped under a live
      // key and sent under a test key (`reserved.ts`).
      //
      // The property count first, on the merged map as sent, so the name checks
      // see what the edge would: past 256, the first 256 in sort order are kept
      // under a live key and all are sent under a test key. Dropping the excess rather than the event,
      // because what crosses the limit is usually an object spread into
      // `properties` that no test run shows.
      properties = checkKeys(
        capCount(eventName, properties, options.writeKey, cuts),
        options.writeKey,
        (message, code, property) => report(code, message, [], eventName, property),
      );
    }
    const traits = extras.personProperties;
    // An over-long value: cut under a live key and sent whole under a test key,
    // for the inspector to show the edge's cut — reported below,
    // with the drops, with the id of the event that was kept.
    const cap = <T extends Properties | undefined>(values: T): T =>
      capValues(eventName, values, options.writeKey, cuts);
    properties = cap(properties);
    if (traits) {
      extras = {
        ...extras,
        personProperties: {
          ...traits,
          ...(traits.set && { set: cap(traits.set) }),
          ...(traits.setOnce && { setOnce: cap(traits.setOnce) }),
        },
      };
    }

    const sessionId = nonEmpty(person?.sessionId);
    const eventId = crypto.randomUUID();
    const event: RawEvent = {
      eventName,
      clientEventTs: new Date().toISOString(),
      eventId,
      ...(userId !== undefined ? { userId } : {}),
      ...(anonymousId !== undefined ? { anonymousId } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
      properties,
      sdk: { name: SDK_NAME, version: SDK_VERSION },
      ...extras,
    };
    // Over 256 KiB as UTF-8 JSON, the event is dropped here and never sent,
    // under every key: an event that large is a payload,
    // not a fact about what a person did.
    if (sizeOf(event) > MAX_EVENT_BYTES) {
      report(
        'event_too_large',
        `"${eventName}" was not sent: its JSON is ${sizeOf(event)} bytes, over the ` +
          `${MAX_EVENT_BYTES}-byte limit. Send only the few values a chart needs, not a whole object.`,
        [eventId],
        eventName,
      );
      return undefined;
    }
    const queued = enqueue(event);
    // The queue always takes the newest event (a full one evicts its oldest),
    // so a cut is reported on the event that was kept.
    if (queued)
      reportCuts(cuts, reportedCuts, (code, message, property) =>
        report(code, message, [eventId], eventName, property),
      );
    return queued;
  }

  async function sendOnce(timeoutMs: number): Promise<Outcome> {
    reportEvicted();
    while (queue.length > 0 && !disabled) {
      const events = takeBatch(queue, batchSize);
      for (const event of events) queueBytes -= sizeOf(event);
      // No `deviceIdMode`: there is no device. No `sessionIdMode`: the SDK has
      // no sessions, and a forwarded id's provenance is the browser's. No
      // `device` either, for the first reason; `app` only when it was given.
      const batch: RawBatch = {
        envelopeVersion: ENVELOPE_VERSION,
        clientSentTs: new Date().toISOString(),
        ...(app && { app }),
        events,
      };

      let response: Response;
      try {
        // Every redirect comes back as itself (`manual`), and only a 307 or 308
        // to the same place is followed, by hand: the write key goes where the
        // developer pointed it and nowhere else, and a 301, 302 or 303 would
        // turn the POST into a body-less GET. One deadline for every hop, so a
        // redirect cannot stretch a send past its budget.
        const signal = AbortSignal.timeout(timeoutMs);
        const body = JSON.stringify(batch);
        let target = `${endpoint}/v1/events`;
        for (let hops = 0; ; hops += 1) {
          response = await fetch(target, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Write-Key': options.writeKey },
            body,
            signal,
            redirect: 'manual',
          });
          const next =
            hops < MAX_REDIRECTS && !disabled ? sameHostRedirect(target, response) : undefined;
          if (next === undefined) break;
          target = next;
        }
      } catch {
        requeue(events);
        return 'retrying';
      }

      if (response.status !== 202 && response.status < 400) {
        // Not the edge's answer: it says only 202, 4xx or 5xx. Another success
        // is a proxy answering for it, and a redirect not followed above is a
        // 301, 302 or 303, another host or port, or one hop too many. Read as
        // delivered the batch would be lost with no error, so it is kept and
        // retried, and said once, naming where a redirect points.
        requeue(events);
        if (!warnedNotTheEdge) {
          warnedNotTheEdge = true;
          const to =
            response.status >= 300
              ? ` (a redirect to ${response.headers.get('Location') ?? 'no address'})`
              : '';
          warn(
            `the ingest endpoint answered ${response.status}${to}, not 202; ${events.length} ` +
              `event(s) are kept and retried. Point endpoint at the URL that answers, not one that redirects.`,
          );
        }
        return 'retrying';
      }

      if (response.status === 429 || response.status >= 500) {
        requeue(events);
        const after = Number(response.headers.get('Retry-After'));
        if (response.status === 429 && Number.isFinite(after) && after > 0) {
          attempt += 1;
          holdUntil = Date.now() + after * 1000;
          clearTimer();
          timer = setTimeout(() => {
            timer = undefined;
            flush().catch(() => {});
          }, after * 1000);
          timer.unref?.();
          return 'stopped';
        }
        return response.status === 429 ? 'throttled' : 'retrying';
      }

      attempt = 0;
      holdUntil = 0;
      if (response.status === 401) {
        requeue(events);
        disable(
          'the write key was rejected (401). No more events will be sent. Check the key.',
          'write_key_rejected',
        );
        return 'stopped';
      }
      if (response.status === 413) {
        report(
          'batch_too_large',
          `the ingest endpoint refused a batch as too large (413); ${events.length} event(s) were ` +
            `dropped. This is almost always one event with a very large property value.`,
          events.map((event) => event.eventId),
        );
        continue;
      }
      if (response.status >= 400) {
        report(
          'batch_rejected',
          `the ingest endpoint rejected a batch (${response.status}); ${events.length} event(s) ` +
            `were dropped. This is a bug in @togohq/sdk-node, not in your integration.`,
          events.map((event) => event.eventId),
        );
        continue;
      }
      await surfaceRejections(response, events);
    }
    return 'drained';
  }

  /** Per-event refusals on a 202: those events are gone, and this log is the only notice. */
  async function surfaceRejections(response: Response, sent: RawEvent[]): Promise<void> {
    try {
      const body = (await response.json()) as {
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
   * One send of the queue. `quick` marks one of `flushNow()`'s retries, which
   * does not count toward the backoff: two retries a second apart are one
   * failure, and counting them pushed the next background retry from ~10 s to
   * the 60 s ceiling after a single blip.
   */
  function flush(timeoutMs = REQUEST_TIMEOUT_MS, quick = false): Promise<void> {
    clearTimer();
    if (disabled || queue.length === 0) return inFlight ?? Promise.resolve();
    // One send at a time, so two flushes cannot take the same events twice.
    inFlight ??= sendOnce(timeoutMs)
      .then((outcome) => {
        lastOutcome = outcome;
        if (outcome === 'retrying' || outcome === 'throttled') {
          if (!quick) attempt += 1;
          const backoff = backoffMs();
          holdUntil = Date.now() + backoff;
          scheduleFlush(backoff);
        } else if (outcome === 'drained' && queue.length > 0) {
          scheduleFlush(0);
        }
      })
      .catch(() => {})
      .finally(() => {
        inFlight = undefined;
      });
    return inFlight;
  }

  /**
   * The public `flush()`: one attempt, then the quick retries, each only while
   * the last attempt failed in a way worth retrying. Never a `429`, with or
   * without a usable `Retry-After`: the project is over its rate limit, and a
   * retry in a second is load on exactly the limiter that refused it.
   */
  async function flushNow(): Promise<void> {
    // The code flushes: the serverless warning's count starts again.
    timerSends = 0;
    await sendNow();
    // What the sends reported reaches `onError` before a function that is
    // about to end returns — bounded, so a hung error tracker cannot hold it.
    await delivered();
  }

  /**
   * `onError` deliveries settled, or `DELIVERY_WAIT_MS` passed. The timer is
   * unref'd and cleared, so the wait never keeps a process alive by itself.
   */
  async function delivered(): Promise<void> {
    if (deliveries.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all(deliveries),
      new Promise((resolve) => {
        timer = setTimeout(resolve, DELIVERY_WAIT_MS);
        timer.unref?.();
      }),
    ]);
    clearTimeout(timer);
  }

  async function sendNow(): Promise<void> {
    await flush();
    const started = Date.now();
    for (const delay of FLUSH_RETRY_DELAYS_MS) {
      if (disabled || queue.length === 0 || lastOutcome !== 'retrying') return;
      const left = FLUSH_RETRY_BUDGET_MS - (Date.now() - started) - delay;
      if (left <= 0) return;
      clearTimer();
      await sleep(delay);
      await flush(left, true);
    }
  }

  /**
   * A script that tracks and then ends never calls a timer back — the timer is
   * unref'd — so the queue is sent here, when the event loop would otherwise
   * empty. A sent request keeps the loop alive until it settles.
   */
  const onBeforeExit = (): void => {
    if (queue.length > 0 && !disabled && inFlight === undefined) flush().catch(() => {});
  };
  process.on('beforeExit', onBeforeExit);

  async function shutdown(): Promise<void> {
    if (closed) return;
    closed = true;
    process.off('beforeExit', onBeforeExit);
    await flushNow();
    clearTimer();
    reportEvicted();
    if (queue.length > 0 && !disabled) {
      const lost = queue.splice(0);
      queueBytes = 0;
      report(
        'shutdown_flush_failed',
        `shutdown() could not reach the ingest endpoint; ${lost.length} event(s) were not ` +
          `delivered and are lost with this process.`,
        lost.map((event) => event.eventId),
      );
      await delivered();
    }
  }

  const experiments = createNodeExperiments({
    writeKey: options.writeKey,
    endpoint: (options.assignEndpoint ?? DEFAULT_ASSIGN_ENDPOINT).replace(/\/$/, ''),
    active: () => !disabled && !closed,
    enter: (name, variant, person) => {
      submit(EXPERIMENT_ENTERED_EVENT, { experiment: name, variant }, person);
    },
  });

  if (!disabled)
    verifyCredential(endpoint, options.writeKey).then(
      (failure) => {
        if (failure) disable(failure, 'write_key_rejected');
      },
      () => {},
    );

  return {
    track(
      eventOrName: string | DefinedEvent,
      propertiesOrPerson?: Properties | Person,
      maybePerson?: Person,
    ): string | undefined {
      try {
        if (typeof eventOrName === 'string') {
          const properties = (propertiesOrPerson as Properties | undefined) ?? {};
          return submit(eventOrName, withDefaults(eventOrName, properties), maybePerson, {}, true);
        }
        const { eventName, properties, eventVersion } = eventOrName;
        return submit(
          eventName,
          withDefaults(eventName, properties),
          propertiesOrPerson as Person,
          {
            eventVersion,
          },
          true,
        );
      } catch {
        // Never throws — whatever the caller passed.
        return undefined;
      }
    },
    setPersonProperties(update, person) {
      try {
        if (disabled) return undefined;
        // `email` and `name` become `$email` and `$name`; `$` keys are checked
        // as in `track()`. An empty write sends nothing (`reserved.ts`).
        // The property count first, on each map as sent — `set` with the
        // `$email` and `$name` added below — before the name checks.
        const cuts: Cut[] = [];
        const cap = <T extends Properties | string[] | undefined>(
          map: T,
          name: string,
          extra?: string[],
        ) => capCount(PERSON_PROPERTIES_CARRIER_EVENT, map, options.writeKey, cuts, name, extra);
        const typed = TYPED_PERSON_PROPERTIES.filter((field) => update[field] !== undefined);
        const ops = toPersonOps(
          {
            ...update,
            set: cap(
              update.set,
              'set',
              typed.map((field) => '$' + field),
            ),
            setOnce: cap(update.setOnce, 'setOnce'),
            unset: cap(update.unset, 'unset'),
          },
          options.writeKey,
          (message, code, property) => report(code, message, [], undefined, property),
        );
        if (!ops) return undefined;
        const { sessionId: _ignored, ...who } = person as Person;
        return submit(
          PERSON_PROPERTIES_CARRIER_EVENT,
          {},
          who,
          { personProperties: ops },
          false,
          cuts,
        );
      } catch {
        // Never throws.
        return undefined;
      }
    },
    getExperiment: (name, person) => experiments.get(name, person),
    flush: flushNow,
    withFlush(handler) {
      return async (...args) => {
        try {
          return await handler(...args);
        } finally {
          await flushNow();
        }
      };
    },
    shutdown,
  };
}

/**
 * Ask the edge whether this key is live, once. A dead key returns the message
 * the client disables itself with; an unreachable edge returns none — an
 * outage is not a wrong key.
 */
async function verifyCredential(endpoint: string, writeKey: string): Promise<string | undefined> {
  try {
    const response = await fetch(`${endpoint}/v1/key`, {
      method: 'GET',
      headers: { 'X-Write-Key': writeKey },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.status === 401) {
      return "the write key was rejected (401). No events will be sent. Check that it is this project's current write key.";
    }
  } catch {
    // Unreachable at start-up: keep queueing, and let the sends retry.
  }
  return undefined;
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
