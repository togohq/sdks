/**
 * `onError`: every loss reaches the customer's own code, in production too
 * — since `track()` never throws, this is the only notice a loss gets. Shared by
 * every JavaScript SDK in this repository — the server
 * SDK bundles this file from source.
 *
 * **It fires exactly when something will not be recorded**: an event, a
 * value dropped from one, or the tail of a value cut to the length cap — in
 * production; under a test key, also a name production would drop. Never for a
 * choice (consent `denied`), a no-op (the same `userId` again) or a retry still
 * pending — so a customer can send every call to an error tracker without it
 * turning into noise. Warnings are never carried; `verify_tracking` owns them.
 *
 * **One loss, one call.** Where the SDK drops, the SDK reports. Where it logs
 * and SENDS anyway (too many properties), the edge's rejection reports it,
 * never both. **Two exceptions, both reported by the SDK under every key and
 * sent whole under a test key, for `verify_tracking`:** a name the platform
 * cannot use — a `$` name, or one the registry cannot hold — and a value over
 * the length cap, which a live key cuts. Production would drop or cut it, and the inspector has
 * no `onError` of its own, so nothing reports it twice.
 */

/**
 * The codes, permanent once published: add one, never rename one or change its
 * meaning, because customer code switches on them. A new one is named
 * `<thing>_<ending>`, the ending from a fixed list — `session_id_invalid`,
 * `property_value_wrong_type`, never `invalid_property_type` — which the
 * server's naming checks enforce.
 *
 * Where a `verify_tracking` diagnostic means the same thing, its code is reused,
 * so a test failure and a production error read alike. The rest name failures
 * that never reach a server. Hand-written rather than imported, so the package
 * depends on nothing; a contract test on the server side holds the reused ones to
 * `DIAGNOSTIC_CODES` and every `RejectionCode` to this list.
 *
 * A runtime array for that test only: nothing in the SDK reads it, so it is
 * tree-shaken out of the published bundle.
 */
export const ERROR_CODES = [
  // Reused from the diagnostic catalog: dropped by the SDK.
  'event_name_reserved',
  'event_name_too_long',
  'property_reserved',
  'person_property_reserved',
  'property_name_invalid',
  'person_property_name_invalid',
  'identity_missing',
  'timestamp_too_old',
  // Reused: an over-long value, cut rather than dropped.
  'envelope_property_value_too_long',
  // Reused: every `RejectionCode` the edge can return per event.
  'timestamp_too_far_future',
  'envelope_properties_too_many',
  'envelope_experiments_too_large',
  'event_too_large',
  'session_id_invalid',
  // Only an SDK can see these.
  'event_name_empty',
  'queue_full',
  'client_shutdown',
  'shutdown_flush_failed',
  'write_key_invalid',
  'write_key_rejected',
  'batch_too_large',
  'batch_rejected',
  // A value JSON cannot carry — a BigInt or a cycle here, any unsupported type in
  // .NET — and, in .NET only, an Endpoint that cannot be parsed.
  'property_value_invalid',
  'client_config_invalid',
] as const;

export type TogoErrorCode = (typeof ERROR_CODES)[number];

export interface TogoError {
  /**
   * What went wrong. From the edge this is its `RejectionCode`, which may be
   * one added after this SDK was built — treat an unknown code as a drop.
   */
  code: TogoErrorCode;
  /** What the console shows, without the `[togo] ` prefix: the problem and the fix. */
  message: string;
  /**
   * The events this is about, by the id `track()` returned: the events lost,
   * or for `envelope_property_value_too_long` the event that was kept with a
   * value cut. Empty when it is about the client.
   */
  eventIds: readonly string[];
  /** The raw event name, when it concerns one event. */
  eventName?: string;
  /**
   * The property name when it concerns one property — a reserved or unusable
   * name, or a value cut to the length cap — as the message shows it: its first
   * 64 characters, with an email address in it replaced. Never the value.
   */
  property?: string;
}

/** Called after the call that caused it has returned. Its errors are logged, never thrown. */
export type OnError = (error: TogoError) => unknown;

export type Report = (
  code: TogoErrorCode,
  message: string,
  eventIds?: readonly string[],
  eventName?: string,
  property?: string,
) => void;

/** Every message the SDK logs is an error with the `[togo] ` prefix. */
export function logError(message: string): void {
  // eslint-disable-next-line no-console
  console.error(`[togo] ${message}`);
}

/**
 * Log, then hand the error to `onError`.
 *
 * The callback runs on a microtask, never inside the caller's `track()`, and
 * one promise chain catches both a throw and a rejected promise — so a broken
 * error tracker can neither take down the customer's handler nor stop the
 * flush loop (never an unhandled rejection, which Node turns into a crash). `pending` lets the server
 * SDK wait for delivery before a process exits.
 */
export function createReporter(
  onError: OnError | undefined,
  pending?: (delivery: Promise<unknown>) => void,
): Report {
  return (code, message, eventIds = [], eventName, property) => {
    logError(message);
    if (!onError) return;
    // `eventName: undefined` rather than absent: the same to every reader, and
    // each byte here lands in a customer's page.
    const delivery = Promise.resolve<TogoError>({ code, message, eventIds, eventName, property })
      .then(onError)
      .then(undefined, (thrown: unknown) => logError(`onError threw: ${String(thrown)}`));
    pending?.(delivery);
  };
}
