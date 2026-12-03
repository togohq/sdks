/**
 * The wire format, hand-written.
 *
 * This DELIBERATELY duplicates the definition in the server's envelope schema.
 *
 * It is the reason this SDK can be lifted into its own repository at any moment
 * without a refactor: it shares no code with the server, only a contract. An
 * envelope contract test on the server side asserts the two definitions still
 * agree, so the duplication cannot drift silently.
 *
 * Do not "fix" this by importing from the server's types package: a dependency
 * on closed code is exactly what would stop this package standing on its own.
 */

export const ENVELOPE_VERSION = 2;
export const MAX_BATCH_SIZE = 500;

/**
 * What the edge accepts as a `sessionId` on the wire, wherever it came from:
 * the id this SDK minted, a server SDK's forwarded one, or an id an installed
 * SDK before 2.0 was given by its host.
 *
 * Duplicated from the server's types like everything else here, and held in
 * agreement by the envelope contract test. The SDK does not enforce it — the
 * edge is the authority — but it is the one bound a caller forwarding an id
 * can usefully be told about before they ship.
 */
export const SESSION_ID_PATTERN = /^[A-Za-z0-9_.:@+%-]{1,128}$/;

/**
 * How old an event may be when it is UPLOADED, 7 days.
 *
 * The edge rejects anything older with a `RejectionCode`, so the durable queue
 * drops it locally instead: sending it costs a round trip and returns a refusal
 * for something the client could already see, and it would crowd out events
 * that can still land.
 *
 * This is a DATA-LOSS DIAL and the client half must never be tighter than the
 * server's, or valid events are discarded before they are offered. The
 * envelope contract test enumerates it for exactly that reason.
 *
 * `MAX_EVENT_FUTURE_MS` has deliberately NOT moved here. Clamping a timestamp
 * that is too far in the future needs a clock you trust, and the client's own
 * clock is the suspect one — that clamp is the edge's alone.
 */
export const MAX_EVENT_AGE_MS = 7 * 24 * 60 * 60_000;

/**
 * The structural caps, duplicated from the server's types like everything else
 * here and held in agreement by the envelope contract test.
 *
 * The SDK is the FEEDBACK LOOP and the edge is the AUTHORITY. These numbers
 * exist here so a development build can tell a developer immediately, at the
 * call site, instead of letting the event reach the edge and come back as a
 * `RejectionCode` in an array nobody reads. A client cap that drifted below the
 * server's would silently discard valid events, which is why the contract test
 * enumerates rather than spot-checks.
 *
 * **A map over the property count keeps its first 256 keys in sort order** and
 * **a string value over the length is cut**, rather than the event being
 * refused: the event that crosses either is usually an object spread into
 * `properties` or a real visitor's long URL, which no test run shows. Both
 * reported, applied under a live key and sent whole under a test key
 * (`limits.ts`). Never thrown.
 *
 * **`ENVELOPE_` is in the name because event definitions have their own,
 * stricter caps** — 64 properties and a per-property `maxLength` — which bound
 * what a tracking plan may DEFINE. Those are the useful ones for a developer,
 * because they are per property and per event; these are the absolute floor
 * underneath them.
 */
export const MAX_ENVELOPE_PROPERTY_VALUE_LENGTH = 1024;
export const MAX_ENVELOPE_PROPERTIES_PER_EVENT = 256;
/** How many dropped names an `envelope_properties_too_many` report carries. */
export const MAX_REPORTED_DROPPED_PROPERTIES = 10;
/** The edge's per-request limit (5 MiB). The SDK packs well below it: `BATCH_BYTES` in client.ts. */
export const MAX_BATCH_BYTES = 5 * 1024 * 1024;
/** The most one event's JSON may weigh, as UTF-8 bytes; over it the SDK drops it at `track()`. */
export const MAX_EVENT_BYTES = 256 * 1024;
/**
 * Bounds on one event's `experiments` stamp, duplicated and held by the contract
 * test. Unlike the caps above, the SDK fills this map, so it stops at them
 * rather than sending an event the edge would refuse.
 */
export const MAX_ENVELOPE_EXPERIMENTS_PER_EVENT = 64;
export const MAX_ENVELOPE_EXPERIMENT_KEY_LENGTH = 64;
/** An IANA zone name is at most ~30 characters; the edge drops one over this. */
export const MAX_TIMEZONE_LENGTH = 64;
/**
 * The longest event name the edge admits. A longer (or empty) name fails the
 * edge's schema for the WHOLE batch, so the client refuses it per event.
 */
export const MAX_EVENT_NAME_LENGTH = 255;

export type PropertyValue = string | number | boolean | null;
export type Properties = Record<string, PropertyValue>;

/**
 * Operations on the PERSON this event belongs to, not on the event.
 *
 * Stored on the person's profile and never on the event row, so an email
 * address sent here is held where it can be erased in one place. Applied per
 * key by the time the event happened, not the order it arrived in: `set`
 * overwrites, `setOnce` keeps the earliest value, `unset` removes the key.
 * A `null` in `set` removes the key too.
 *
 * Identified or not: before `identify()`, the profile belongs to the anonymous
 * visitor and carries forward when they sign up — linked if the `userId` is
 * new, merged key by key if it already has a profile. Only keys defined as
 * person properties (plus `$email` and `$name`) are kept.
 *
 * The wire shape. `setPersonProperties()` takes `PersonPropertyUpdate`
 * (`reserved.ts`), whose typed `email` and `name` it writes into `set` as
 * `$email` and `$name`.
 */
export interface PersonPropertyOps {
  set?: Properties;
  setOnce?: Properties;
  unset?: string[];
}

/**
 * The event name `setPersonProperties()` sends a profile write on. A carrier:
 * the server applies its `personProperties` and does not store it as an event.
 * The `$` keeps it outside every tracking plan, where names are snake_case.
 */
export const PERSON_PROPERTIES_CARRIER_EVENT = '$set_person_properties';

/**
 * The event `identify()` sends when the signed-in user changes: it links this
 * browser's anonymous id to the user at once. Like the carrier above, the server
 * applies it and does not store it as an event.
 */
export const IDENTIFY_EVENT = '$identify';

/**
 * The exposure `getExperiment()` records for a participant. Unlike the two above
 * it is stored as an event: a reserved event, which Togo defines.
 */
export const EXPERIMENT_ENTERED_EVENT = '$experiment_entered';

/**
 * Sent at the moment the SDK creates a session, immediately before the event
 * that caused it.
 */
export const SESSION_STARTED_EVENT = '$session_started';

/** Autocapture: a page shown, and the end of that view. */
export const PAGE_VIEWED_EVENT = '$page_viewed';
export const PAGE_LEFT_EVENT = '$page_left';

/**
 * Reserved events the SDK sends itself — a `$` name a customer can never send or
 * define, so it never collides with theirs. A row like any
 * other event, which the two control events above are not.
 */
export const SENT_RESERVED_EVENTS: readonly string[] = [
  SESSION_STARTED_EVENT,
  EXPERIMENT_ENTERED_EVENT,
  // A mobile SDK's app lifecycle; this SDK never sends them.
  '$app_installed',
  '$app_updated',
  '$app_opened',
  // Web autocapture.
  PAGE_VIEWED_EVENT,
  PAGE_LEFT_EVENT,
];

/**
 * Every event name starting with this is ours. `RESERVED_EVENT_NAMES` holds the
 * ones the server accepts; the prefix is reserved whole so a reserved event we
 * add later (an autocaptured `$pageview`) can never collide with a customer's.
 * A customer call naming one is logged and dropped under both key classes,
 * because the server would read it as our signal rather than their event.
 */
export const RESERVED_EVENT_PREFIX = '$';

/** The `$` names the server accepts: the control events and the reserved events. */
export const RESERVED_EVENT_NAMES: readonly string[] = [
  PERSON_PROPERTIES_CARRIER_EVENT,
  IDENTIFY_EVENT,
  ...SENT_RESERVED_EVENTS,
];

export interface RawEvent {
  /**
   * The event name as the client sent it.
   *
   * Define it in your tracking plan before you send it: the server stores an
   * undefined event but no report or query can name it. The server does not
   * check your tracking plan at collection time, so an undefined name comes
   * back accepted — the generated bindings are what catch it, at build time.
   */
  eventName: string;
  /**
   * Device clock when the event OCCURRED, ISO-8601 UTC.
   *
   * The server does not use this directly. It corrects it by the offset
   * measured between `RawBatch.clientSentTs` and the server's receipt time, so
   * an event queued offline lands on the day it actually happened.
   */
  clientEventTs: string;
  /** Idempotency key. Stable across retries of the same logical event. */
  eventId: string;
  /**
   * Pre-login identity. Persisted across page loads, rotated by reset().
   *
   * Durable within one pre-login stretch, never across a logout — an id that did
   * not survive a page load would make one visitor a new person per navigation.
   *
   * Optional on the wire because a server SDK sends one only when it forwards a
   * device's, and never mints one. The browser SDK always sends it. An event
   * must carry this or `userId`; the edge refuses one with neither
   * (`identity_missing`).
   */
  anonymousId?: string;
  /**
   * Per-install identifier. Context only — it never identifies a person.
   *
   * Optional on the wire because a server has no device and never sends one;
   * the edge records no device context for a batch without it. The browser SDK
   * always sends it.
   */
  deviceId?: string;
  userId?: string;
  /**
   * The session, decided HERE. The server stores what it is given and has no
   * sessionization of its own.
   *
   * Omit it and the event has no session — absent means absent, never "the
   * server will work it out". A `sessionTimeoutSeconds` of `0` or less disables
   * sessions and omits this field; it must never be read as instant expiry,
   * which would mint one session per event.
   *
   * The id is opaque and random. Never `deviceId:startTime` — an id with a
   * device-clock timestamp in it gets charted as a session start, and the
   * device clock is the thing the server spends four timestamps correcting.
   */
  sessionId?: string;
  eventVersion?: number;
  properties: Properties;
  /** Person-property operations, identified or anonymous. See `PersonPropertyOps`. */
  personProperties?: PersonPropertyOps;
  /**
   * The device's IANA time zone (`Europe/Berlin`), read at `init()`. A device
   * SDK sends it; a server SDK never does — its zone is a datacenter's.
   */
  timezone?: string;
  /**
   * Experiment name → variant: the still-active experiments this device entered,
   * stamped when the event is tracked. Never a customer field; `getExperiment()`
   * is what fills it. An event queued offline keeps the stamp it was tracked with.
   */
  experiments?: Record<string, string>;
  /** Where a web event happened and how the visit arrived. See `PageContext`. */
  page?: PageContext;
  sdk: { name: string; version: string };
}

/**
 * Filled by the browser SDK, never by customer code, and never a property: the
 * server writes these to typed columns, so a page chart needs no property name.
 * Every string is at most `MAX_ENVELOPE_PROPERTY_VALUE_LENGTH`; one over it is
 * omitted, never truncated.
 */
export interface PageContext {
  /** `origin + pathname`. No query string and no fragment, ever. Read per event. */
  url?: string;
  /** `pathname`. Read per event, so a single-page app's route is right. */
  path?: string;
  /** The referrer's `origin + pathname`. Read once per page load. */
  referrer?: string;
  /** The landing URL's five `utm_*` values. Read once per page load. */
  utm?: { source?: string; medium?: string; campaign?: string; term?: string; content?: string };
}

export interface RawBatch {
  envelopeVersion: typeof ENVELOPE_VERSION;
  // Consent is deliberately NOT on the wire. It decides whether this SDK may
  // store on the device and send at all, and that is the whole of its job —
  // the backend has no second question to ask of it, so the assertion would be
  // an unverified field nothing acts on. Obtaining consent before this SDK
  // sends anything is the integrator's responsibility. A line comment and not
  // JSDoc: JSDoc documents the NEXT member, so as a doc comment this attached
  // itself to `clientSentTs` and was dropped from the emitted `.d.ts`.
  /**
   * Device clock at the moment this batch is sent, ISO-8601 UTC.
   *
   * Required. This is what lets the server measure this device's clock offset
   * and correct every event in the batch; without it, offline events are
   * attributed to their upload time.
   */
  clientSentTs: string;
  /**
   * Where `deviceId` came from, and therefore HOW LONG IT LASTS.
   *
   * This SDK emits `cookie`, `memory` (the jar refused to persist) or `custom`
   * (the host supplied `deviceId`). The mobile SDKs will add `idfv`,
   * `keychain` and `app_set_id` — four materially different stability
   * guarantees in one column, and nothing in a `device_id` VALUE says which.
   *
   * Batch-level because a mode is stable for the lifetime of one `init()`. The
   * server fans it out onto every event row, since that is the only place it
   * can be joined to afterwards.
   *
   * Optional on the wire: a direct HTTP integration defines neither mode, and
   * the server stores NULL rather than inventing one.
   */
  deviceIdMode?: string;
  /**
   * WHO DECIDED WHERE THE SESSION ENDS: `sdk` (30-minute idle window plus the
   * 24-hour hard cap), `custom` (the host supplied the id and it wins), or
   * `disabled` (`sessionTimeoutSeconds <= 0`, no `sessionId` emitted).
   *
   * A different question from the field above, deliberately. A device id means
   * what its storage says; a session id means what its cutting rule says. Two
   * sessions both held in this SDK's cookie but cut by different rules are
   * still not comparable, and that is the hazard this reports.
   */
  sessionIdMode?: string;
  /**
   * The customer's app build: what the developer passed to
   * `init({ appVersion, appBuild })`. Absent when they passed neither. The
   * server writes it to `context.app_version` and `context.app_build`, read as
   * `$app_version` and `$app_build`. Batch-level: one upload, one build.
   */
  app?: AppInfo;
  /**
   * The device as a NATIVE SDK knows it. Never sent by this SDK — a browser's
   * device comes from its User-Agent — and declared here only because this file
   * is the wire format the server's contract tests hold it to.
   */
  device?: DeviceInfo;
  events: RawEvent[];
}

/**
 * The bound on each `app` and `device` string. The server drops one past it
 * rather than refusing the batch; this SDK never sends one.
 */
export const MAX_APP_DEVICE_FIELD_LENGTH = 64;

/** The customer's app version and build. Each at most `MAX_APP_DEVICE_FIELD_LENGTH`. */
export interface AppInfo {
  version?: string;
  build?: string;
}

/**
 * A native device: `os` (`iOS`), `osVersion` (`18.1`), `model` — the hardware
 * id, `iPhone16,1` — and `deviceType`, `mobile` or `tablet`. `manufacturer`
 * (`samsung`) is sent by the Android SDK only.
 */
export interface DeviceInfo {
  os?: string;
  osVersion?: string;
  model?: string;
  deviceType?: string;
  manufacturer?: string;
}
