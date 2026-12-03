import type { Properties } from './envelope.js';

/**
 * Default properties: set once at `init()`, stamped on every `track()` event.
 * Shared by `@togohq/sdk-browser` and `@togohq/sdk-node`, so the merge and the
 * collision rule are one implementation.
 *
 * **Fixed at `init()`.** The map is copied, so mutating the object passed in
 * changes nothing, and there is no `register()`: on a server, process-wide
 * mutable state is exactly what lands one request's value on the next
 * request's person.
 *
 * **On a collision the event's value wins, and the SDK says so** — once per
 * key per client, under both key classes, like the other checks the SDK logs.
 * A silent winner is how a website's 4,800 downloads dropped out of every
 * report filtered by `source` for over a week, on another vendor's SDK; a
 * collision is nearly always a naming mistake, and the log shows it on the
 * first local page view. A deliberate per-event override still works.
 *
 * Never applied to `$identify` or `$set_person_properties`: those carry an
 * identity claim and a profile write, not an event, and the server stores
 * neither as a row.
 */
export function createDefaults(
  defaults: Properties | undefined,
): (eventName: string, properties: Properties) => Properties {
  const fixed: Properties = { ...defaults };
  const reported = new Set<string>();

  return (eventName, properties) => {
    if (Object.keys(fixed).length === 0) return properties;
    const merged: Properties = { ...fixed };
    for (const key of Object.keys(properties)) {
      const value = properties[key];
      // An `undefined` from untyped code is no value: it must not erase the
      // default, which the JSON to the edge would then drop without a trace.
      if (value === undefined) continue;
      if (Object.prototype.hasOwnProperty.call(fixed, key) && !reported.has(key)) {
        reported.add(key);
        // eslint-disable-next-line no-console
        console.error(`[togo] "${eventName}" overrides default property "${key}".`);
      }
      merged[key] = value;
    }
    return merged;
  };
}
