/**
 * Is this a server, where a device SDK must not run?
 *
 * A device SDK on a server disables itself. A device SDK remembers ONE person —
 * the anonymous id, the signed-in `userId`, the session — because a device has
 * one person on it at a time. A server process serves many, so whatever it remembered for one request would be stamped onto the
 * next request's events: plausible charts, wrong people, and no error. So the
 * SDK recognises the case and goes inert rather than running.
 *
 * Returns the runtime's name for the message, or `undefined` to run normally.
 *
 * **A `document` means a page**, or a harness that supplies one (jsdom, the
 * scenario runner's per-device cookie jar) — either way somewhere the SDK's
 * cookie path works and one client means one visitor. Checked first, so a test
 * environment is never mistaken for a server.
 *
 * **No `document` alone is not enough.** A browser web worker has none either
 * and is still one person's device, so it is excluded by `importScripts`, which
 * only a worker scope defines. Then a server is positively identified — Bun
 * before Node, because Bun also reports `process.versions.node`. A runtime that
 * is neither a page, a worker nor a known server is left to run as before:
 * refusing on a guess would disable the SDK somewhere it may be correct.
 */
export function serverRuntime(): string | undefined {
  if (typeof document !== 'undefined') return undefined;
  const scope = globalThis as unknown as {
    importScripts?: unknown;
    Deno?: unknown;
    Bun?: unknown;
    EdgeRuntime?: unknown;
    process?: { versions?: { node?: unknown } };
    navigator?: { userAgent?: unknown };
  };
  if (typeof scope.importScripts === 'function') return undefined;
  if (scope.Deno !== undefined) return 'Deno';
  if (scope.Bun !== undefined) return 'Bun';
  if (typeof scope.process?.versions?.node === 'string') return 'Node.js';
  if (typeof scope.EdgeRuntime === 'string') return 'an edge runtime';
  if (scope.navigator?.userAgent === 'Cloudflare-Workers') return 'Cloudflare Workers';
  return undefined;
}
