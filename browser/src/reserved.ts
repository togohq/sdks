import {
  RESERVED_EVENT_NAMES,
  RESERVED_EVENT_PREFIX,
  type PersonPropertyOps,
  type Properties,
} from './envelope.js';
import { isTestWriteKey } from './keys.js';

/**
 * What `track()` does with a customer's event name starting with `$`, shared by
 * every JavaScript SDK in `sdks/` (the server SDK bundles this file from source).
 *
 * **`$` names are ours** (`RESERVED_EVENT_PREFIX`), and the edge refuses any it
 * does not define with `event_name_reserved`. Nothing about one is ever stored,
 * whichever key sends it; the key decides only where the refusal is seen:
 *
 * - **A test key sends it**, so the edge's refusal reaches the test inspector
 *   and `verify_tracking` reports the event as an error with its fix — the
 *   channel a coding agent is told to read. Dropped here, it would only be
 *   missing, and `track()` would return no id to check.
 * - **A live key drops it here**, because the edge would refuse it anyway and
 *   production has no inspector to show the refusal to.
 *
 * **Every name the edge accepts is dropped under both**: `$identify` and
 * `$set_person_properties` would be read as our control signals, a hand-sent
 * `$experiment_entered` as an exposure that never happened, and a reserved event
 * as one the SDK sent — `track('$session_started')` would be counted as a
 * visit, not refused.
 *
 * Logged on every call, never thrown — an analytics call must not take down the
 * handler it sits in. The fix in the message is the `event_name_reserved`
 * diagnostic's, so the log and `verify_tracking` never tell an agent two things.
 */
export interface ReservedName {
  /** Whether `track()` sends the event anyway, for the edge to refuse. */
  send: boolean;
  message: string;
}

/**
 * `undefined` for every name outside the reservation. Under a test key the
 * edge's `event_name_reserved` rejection is what reaches `onError`, so the SDK
 * only logs; dropped here, it reports. One message for every case, because
 * each byte of it lands in a customer's page (the size budget).
 */
export function checkReservedName(eventName: string, writeKey: string): ReservedName | undefined {
  if (!eventName.startsWith(RESERVED_EVENT_PREFIX)) return undefined;
  const send = !RESERVED_EVENT_NAMES.includes(eventName) && isTestWriteKey(writeKey);
  return {
    send,
    message:
      `"${eventName}" ${send ? 'is sent for verify_tracking to report, and refused' : 'was not sent'}: ` +
      `"$" names are reserved for Togo (event_name_reserved). If another tool forwards its ` +
      `events to Togo, stop it; otherwise rename the event without the "$".`,
  };
}

/**
 * The names the platform cannot use, in a `track()` call's properties, the
 * merged `defaultProperties`, and a profile write's `set`, `setOnce` and
 * `unset`. A customer's name is otherwise the exact string sent — stored,
 * shown and queried as given, with no derived slug — so two rules, one behaviour:
 *
 * - **A name starting with `$`** is reserved for Togo — `property_reserved` or
 *   `person_property_reserved`.
 * - **A name the registry cannot hold** — empty, over `MAX_NAME_LENGTH`, with a
 *   control character or an email address — would be stored and never be
 *   queryable: `property_name_invalid` or `person_property_name_invalid`.
 *
 * **Every key class reports it through `onError`**, because a test run is
 * where a developer is watching. **A live key drops the name** and still sends
 * the event — losing a whole event for one name would be dropping data to
 * enforce a naming rule. **A test key sends it unchanged as well**, so
 * `verify_tracking` reports the same code with its fix; it is still a loss in
 * the sense that matters, since production would drop it.
 *
 * Reported once per name for the life of the page (or the server process),
 * never thrown — a bad name in `defaultProperties` would otherwise log on every
 * `track()`. The properties of a reserved event the SDK sends itself
 * (`$experiment_entered`'s `experiment`) never pass through here.
 *
 * Returns what is left — a copy under a live key, the same map under a test
 * key. The messages say what happened and why, and name the code that
 * `verify_tracking` explains with the fix; a test pins them, so do not trim
 * them back for bytes.
 */
const logged = new Set<string>();

/** Tests only — tree-shaken from the published bundle, which never calls it. */
export function resetReservedKeyLogs(): void {
  logged.clear();
}

/**
 * The name rule, copied from the server's `nameProblem()` rather than imported,
 * and held equal to it by a contract test on the server side.
 */
export const MAX_NAME_LENGTH = 255;
export const NAME_EMAIL_PATTERN = emailPattern('', 'i');
export const NAME_CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * `local@domain.tld`, unless what follows the `@` is one label and a file
 * extension: `button@2x.png` is a file. Held to `fixtures/email-cases.json` in
 * the shared scenarios, as every SDK's own version is. `delimiters` are
 * characters an address also stops at.
 */
export function emailPattern(delimiters: string, flags: string): RegExp {
  const not = `[^\\s@<>()[\\]",;:${delimiters}`;
  return new RegExp(
    `${not}]+@(?!${not}.]+\\.(?:png|jpg|jpeg|gif|webp|svg|mp3|mp4|wav|ogg|ttf|otf|json|xml|txt|html|css|js|lua|pdf)(?![a-z0-9-]|\\.[a-z0-9]))${not}]+\\.[a-z]{2,}`,
    flags,
  );
}

/** Whether the registry can hold this name — the server's `nameProblem() === undefined`. */
export function isHoldableName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= MAX_NAME_LENGTH &&
    !NAME_CONTROL_CHARACTER.test(name) &&
    !NAME_EMAIL_PATTERN.test(name)
  );
}

/**
 * The code a refused name is reported under — the one `verify_tracking` gives
 * the same mistake under a test key: an event's property, or a profile's.
 */
export type NameCode =
  | 'property_reserved'
  | 'person_property_reserved'
  | 'property_name_invalid'
  | 'person_property_name_invalid';

export function checkKeys<T extends Properties | string[] | undefined>(
  keys: T,
  writeKey: string,
  log: (message: string, code: NameCode, property: string) => void,
  person = false,
): T {
  if (!keys) return keys;
  const test = isTestWriteKey(writeKey);
  const scope = person ? 'person_property_' : 'property_';
  const list = Array.isArray(keys);
  const kept = (list ? keys : Object.keys(keys)).filter((key) => {
    const reserved = key.startsWith(RESERVED_EVENT_PREFIX);
    if (!reserved && isHoldableName(key)) return true;
    const code = (scope + (reserved ? 'reserved' : 'name_invalid')) as NameCode;
    // The name as a developer can find it in their code — its first 64
    // characters, enough to search for — never an address in it.
    const shown = key.slice(0, 64).replace(NAME_EMAIL_PATTERN, '<email>');
    if (!logged.has(code + key))
      log(
        `"${shown}" ${test ? 'is sent for verify_tracking to report' : 'was not sent'}: ` +
          (reserved
            ? 'names starting with "$" are reserved for Togo'
            : `a property name is 1 to ${MAX_NAME_LENGTH} characters, with no control character or email address`) +
          ` (${code}).`,
        code,
        shown,
      );
    logged.add(code + key);
    return test;
  });
  return (
    list ? kept : Object.fromEntries(kept.map((key) => [key, (keys as Properties)[key]]))
  ) as T;
}

/**
 * The reserved person properties a customer sets through a typed parameter of
 * `setPersonProperties()`, never through a key.
 * The SDK writes each as its `$` name — `$email`, `$name` — into the profile
 * write's `set`. Hand-written rather than imported; a contract test on the
 * server side holds it equal to the
 * server's `PLATFORM_PERSON_PROPERTIES`.
 */
export const TYPED_PERSON_PROPERTIES = ['email', 'name'] as const;
export type TypedPersonProperty = (typeof TYPED_PERSON_PROPERTIES)[number];

/**
 * A profile write's own keys. `email` and `name` are refused by the type, at
 * no runtime cost: they are the typed parameters, and a `set: { email }` would
 * be dropped by the server as `person_property_reserved`.
 */
export type PersonProperties = Properties & { [K in TypedPersonProperty]?: never };

/**
 * What `setPersonProperties()` takes: `email` and `name` typed — overwrite, and
 * `null` removes — beside `set` (overwrite; `null` removes), `setOnce` (keeps
 * the earliest value) and `unset` for the project's own keys.
 */
export type PersonPropertyUpdate = { [K in TypedPersonProperty]?: string | null } & {
  set?: PersonProperties;
  setOnce?: PersonProperties;
  unset?: string[];
};

/**
 * The wire's `personProperties`, from a `setPersonProperties()` call: names
 * checked as above, then the typed fields written as their `$` names, after the
 * check so the SDK's own are never dropped. `undefined` when nothing is left
 * to send.
 */
export function toPersonOps(
  update: PersonPropertyUpdate,
  writeKey: string,
  log: (message: string, code: NameCode, property: string) => void,
): PersonPropertyOps | undefined {
  let set = checkKeys(update.set, writeKey, log, true) as Properties | undefined;
  for (const field of TYPED_PERSON_PROPERTIES) {
    if (update[field] !== undefined)
      set = { ...set, [RESERVED_EVENT_PREFIX + field]: update[field] };
  }
  const ops: PersonPropertyOps = {
    set,
    setOnce: checkKeys(update.setOnce, writeKey, log, true),
    unset: checkKeys(update.unset, writeKey, log, true),
  };
  // An empty write sends nothing, rather than a carrier with nothing on it.
  return [set, ops.setOnce, ops.unset].some((part) => part && Object.keys(part).length > 0)
    ? ops
    : undefined;
}
