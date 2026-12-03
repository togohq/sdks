import {
  MAX_ENVELOPE_PROPERTIES_PER_EVENT,
  MAX_ENVELOPE_PROPERTY_VALUE_LENGTH,
  MAX_REPORTED_DROPPED_PROPERTIES,
  RESERVED_EVENT_PREFIX,
  type Properties,
} from './envelope.js';
import { isTestWriteKey } from './keys.js';
import { NAME_EMAIL_PATTERN, TYPED_PERSON_PROPERTIES } from './reserved.js';

/**
 * The structural caps at the call site, shared by every JavaScript SDK in
 * `sdks/` (the server SDK bundles this file from source). The numbers are the
 * edge's, hand-duplicated in `envelope.ts` and held in agreement by
 * `envelope.contract.test.ts`, which ENUMERATES every cap the server exports so
 * a cap added there cannot be one the client never learned.
 *
 * Never thrown: an analytics call must not take down the handler it sits in.
 */

/**
 * There is no batch-size check in this module, deliberately.
 *
 * The edge's `MAX_BATCH_BYTES` is a real cap and it is enforced there as a
 * `413`. The durable queue is bounded at `MAX_QUEUED_BYTES`, which is below it,
 * so an upload this SDK builds is **almost** always smaller — and the exception
 * matters enough to name, because an earlier version of this comment said
 * "cannot trip it" flatly and that was an overclaim.
 *
 * **The one case that reaches `413`:** the eviction loop keeps at least one
 * event, so a single event larger than the entire byte budget is held, taken
 * alone, and refused alone. Under a live key every string value is cut to the
 * value cap before it is queued (`capValues()`), which makes that event rare;
 * under a test key a value is sent whole. A client-side batch check still would
 * not help — the event is already over the cap, and refusing to queue it would
 * be an admission decision taken from the client's copy of a server number (see
 * `queue.ts`). What handles it is the `413` branch in `client.ts`, which drops
 * the batch and says so without blaming the SDK for the caller's payload.
 */

/**
 * The property names the SDK writes into a map itself — `$email` and `$name`
 * from `setPersonProperties({ email, name })` — which the property cap always
 * keeps. The server's `PLATFORM_PROPERTY_NAMES`, derived here from the typed
 * fields and held to it by a contract test on the server side.
 */
const PLATFORM_PROPERTY_NAMES: readonly string[] = TYPED_PERSON_PROPERTIES.map(
  (field) => RESERVED_EVENT_PREFIX + field,
);

/**
 * The keys that survive the property cap and the ones dropped, or `undefined`
 * within it — the server's `keepProperties()`, copied rather than imported so
 * this package depends on nothing, and held equal to it by the server's envelope
 * contract test.
 *
 * **Two tiers**: every name in `PLATFORM_PROPERTY_NAMES` first, so a
 * profile write never loses the email or name the SDK wrote for it; then the
 * rest in **ascending UTF-16 code-unit order** — `sort()` with no comparator —
 * until 256 are kept. Never insertion order, which a native SDK's dictionary
 * does not have and JavaScript reorders for integer-like keys — every SDK and
 * the edge must keep the same keys.
 */
export function keepProperties(
  keys: readonly string[],
): { kept: string[]; dropped: string[] } | undefined {
  if (keys.length <= MAX_ENVELOPE_PROPERTIES_PER_EVENT) return undefined;
  // Distinct names: an `unset` list may repeat one, and a repeat is not a key.
  const unique = [...new Set(keys)];
  if (unique.length <= MAX_ENVELOPE_PROPERTIES_PER_EVENT) return undefined;
  const platform = unique.filter((key) => PLATFORM_PROPERTY_NAMES.includes(key));
  const rest = unique.filter((key) => !PLATFORM_PROPERTY_NAMES.includes(key)).sort();
  const room = MAX_ENVELOPE_PROPERTIES_PER_EVENT - platform.length;
  return { kept: [...platform, ...rest.slice(0, room)], dropped: rest.slice(room) };
}

/**
 * A map — or the `unset` list — over 256 keys **keeps its first 256 in sort
 * order and drops the rest; the event is kept**. The event that
 * crosses the cap is nearly always an object spread into `properties`, whose
 * width grows with a real user's data, so no test run rules it out.
 *
 * - **Counted on the map as it goes on the wire**, before the reserved and
 *   unusable-name drops (`checkKeys()`), because the edge does not make those:
 *   a test key's map must be cut exactly as a live key's. `extra` names keys
 *   the SDK adds after this call — a profile write's `$email` and `$name` —
 *   so they are counted too.
 * - **Every key class reports it**, once per event name and map for the life of
 *   the client, collected into `cuts` and reported by the caller once the event
 *   has its id and was accepted, exactly as a cut value is.
 * - **A live key drops here**; **a test key sends it whole**, so the edge's
 *   identical drop reaches the inspector.
 *
 * Returns the map itself when within the cap — the usual case, no copy.
 */
export function capCount<T extends Properties | string[] | undefined>(
  eventName: string,
  values: T,
  writeKey: string,
  cuts: Cut[],
  map = 'properties',
  extra: readonly string[] = [],
): T {
  if (!values) return values;
  const list = Array.isArray(values);
  const own = list ? values : Object.keys(values);
  const cap = keepProperties(list ? own : [...new Set([...own, ...extra])]);
  if (!cap) return values;
  const test = isTestWriteKey(writeKey);
  const names = cap.dropped.slice(0, MAX_REPORTED_DROPPED_PROPERTIES).map(shownName);
  const more = cap.dropped.length - names.length;
  cuts.push([
    '#' + eventName + '\n' + map,
    '',
    `"${eventName}"${map === 'properties' ? '' : ' ' + map} has ${cap.kept.length + cap.dropped.length} properties: ` +
      (test ? SENT_WHOLE : 'kept') +
      ` the first ${MAX_ENVELOPE_PROPERTIES_PER_EVENT} in sort order and ${test ? 'drops' : 'dropped'} ` +
      names.join(', ') +
      (more > 0 ? ` and ${more} more` : '') +
      ` (${TOO_MANY}).`,
    TOO_MANY,
  ]);
  if (test) return values;
  const kept = new Set(cap.kept);
  const left = own.filter((key) => kept.has(key));
  return (
    list ? left : Object.fromEntries(left.map((key) => [key, (values as Properties)[key]]))
  ) as T;
}

/** Shared by both reports, written once so the bundle carries one copy (the size budget). */
const SENT_WHOLE = 'sent whole for verify_tracking; Togo keeps';
const TOO_MANY = 'envelope_properties_too_many';
const TOO_LONG = 'envelope_property_value_too_long';

/** A name as a report shows it: its first 64 characters, an email address replaced. */
function shownName(key: string): string {
  return key.slice(0, 64).replace(NAME_EMAIL_PATTERN, '<email>');
}

/**
 * `value` cut to `MAX_ENVELOPE_PROPERTY_VALUE_LENGTH` UTF-16 code units, never
 * through a surrogate pair — the server's `truncatePropertyValue()`, copied
 * rather than imported and held equal to it by the server's envelope contract
 * test.
 */
export function truncateValue(value: string): string {
  const end = MAX_ENVELOPE_PROPERTY_VALUE_LENGTH;
  if (value.length <= end) return value;
  const high = value.charCodeAt(end - 1);
  return value.slice(0, high >= 0xd800 && high <= 0xdbff ? end - 1 : end);
}

/**
 * A cut or drop to report: its once-only key, the property as the message shows
 * it (empty for a drop, which is about many), the message, and its code.
 */
export type Cut = [
  once: string,
  property: string,
  message: string,
  code: 'envelope_property_value_too_long' | 'envelope_properties_too_many',
];

/**
 * Reports each cut not yet in `reported` and records it there — at REPORT time,
 * never at cut time, so a cut on an event that was then not sent (consent
 * denied, no identity, a full queue) is never counted as told. `reported` is
 * the client's own: one client must not use up another's report (code-review
 * on PR #231).
 */
export function reportCuts(
  cuts: readonly Cut[],
  reported: Set<string>,
  report: (code: Cut[3], message: string, property: string | undefined) => void,
): void {
  for (const [once, property, message, code] of cuts) {
    if (reported.has(once)) continue;
    reported.add(once);
    report(code, message, property || undefined);
  }
}

/**
 * A string value over `MAX_ENVELOPE_PROPERTY_VALUE_LENGTH` is **truncated,
 * never refused** — the edge cuts it to the same length, and the
 * event is kept.
 *
 * Why, because it is not the obvious answer: the value that crosses the cap is
 * nearly always one the developer does not control and will not see in testing
 * — a real visitor's URL with a long tracking query string. No test run can
 * rule it out, so the question is what it costs when it happens in production
 * with nobody watching. Refusing the event lost the whole event; cutting the
 * value loses its tail, in a known way. The cost accepted is that two values
 * sharing their first 1,024 characters group together.
 *
 * - **Every key class reports it through `onError`**, once per event name and
 *   key for the life of the client — a long URL in a `page_viewed` property
 *   would otherwise report on every page. This function only collects the cut
 *   into `cuts`; the caller reports it (`reportCuts()`) once the event has its
 *   id and is really being sent, so `eventIds` names the event that was kept.
 * - **A live key cuts it here**, so a long value never fills the offline queue.
 * - **A test key sends it whole**, so the edge's cut reaches the test inspector
 *   and `verify_tracking` reports `envelope_property_value_too_long` with its
 *   fix — the channel a coding agent is told to read.
 *
 * The message carries the property's name and the value's length, never the
 * value: `onError` is wired to error trackers, and a long value is the likeliest
 * to hold a token or typed text. The developer has the value at the call.
 *
 * Returns the map itself when nothing is over — the usual case, no copy.
 */
export function capValues<T extends Properties | undefined>(
  eventName: string,
  values: T,
  writeKey: string,
  cuts: Cut[],
): T {
  if (!values) return values;
  const test = isTestWriteKey(writeKey);
  // A map still over the property cap is a test key's, sent whole: the edge
  // drops these keys before it cuts a value, so none of them is reported as
  // cut — one loss, one report, the same under either key (code-review on
  // PR #232). A live key's map is already within the cap.
  const keys = Object.keys(values);
  const dropped = keepProperties(keys)?.dropped;
  let out: Properties | undefined;
  for (const key of keys) {
    const value = values[key];
    if (typeof value !== 'string' || value.length <= MAX_ENVELOPE_PROPERTY_VALUE_LENGTH) continue;
    if (dropped?.includes(key)) continue;
    const shown = shownName(key);
    // `=` here and `#` on a drop: a different first character, so a cut's
    // once-only key can never equal a drop's, whatever the names hold.
    cuts.push([
      '=' + eventName + '\n' + key,
      shown,
      `"${eventName}" property "${shown}" is ${value.length} characters: ` +
        (test ? SENT_WHOLE : 'cut to') +
        ` its first ${MAX_ENVELOPE_PROPERTY_VALUE_LENGTH} (${TOO_LONG}).`,
      TOO_LONG,
    ]);
    if (!test) {
      out ??= { ...values };
      out[key] = truncateValue(value);
    }
  }
  return (out ?? values) as T;
}
