import { MAX_APP_DEVICE_FIELD_LENGTH, type AppInfo } from './envelope.js';
import { logError } from './errors.js';

/**
 * The batch's `app` object, from `init({ appVersion, appBuild })` — shared by
 * `@togohq/sdk-browser` and `@togohq/sdk-node`, and the same object every SDK
 * sends, native ones included. Read once at `init()`: one client is one build.
 *
 * Undefined when neither was given, so a batch carries no empty object. A value
 * that is not a 1–64 character string is left out and logged once, at
 * `init()` — the edge would drop it anyway, and saying so here names the option
 * on the first local run rather than leaving `$app_version` silently empty.
 */
export function readApp(version: unknown, build: unknown): AppInfo | undefined {
  const app: AppInfo = {};
  for (const [name, key, value] of [
    ['appVersion', 'version', version],
    ['appBuild', 'build', build],
  ] as const) {
    if (value === undefined) continue;
    if (typeof value === 'string' && value && value.length <= MAX_APP_DEVICE_FIELD_LENGTH) {
      app[key] = value;
    } else {
      logError(`${name} must be a string of 1–${MAX_APP_DEVICE_FIELD_LENGTH} characters; not sent`);
    }
  }
  return app.version || app.build ? app : undefined;
}
