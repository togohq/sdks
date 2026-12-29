import {
  createClient,
  DEFAULT_ENDPOINT,
  writeKeyProblem,
  SDK_NAME,
  SDK_VERSION,
  type Client,
  type ClientOptions,
} from './client.js';
import type { AutocaptureOptions } from './autocapture.js';
import type { ConsentOptions, ConsentState, OnDenied } from './consent.js';
import type { ExperimentOptions, ExperimentResult, ExperimentStatus } from './experiments.js';
import type { PersonProperties, PersonPropertyUpdate } from './reserved.js';
import type { OnError, TogoError, TogoErrorCode } from './errors.js';
import { serverRuntime } from './runtime.js';
import type { DefinedEvent, DefinedPropertyValue } from './defined.js';
import { DEFAULT_SESSION_TIMEOUT_SECONDS, type SessionOptions } from './session.js';
import {
  ENVELOPE_VERSION,
  MAX_BATCH_SIZE,
  type PersonPropertyOps,
  type Properties,
  type PropertyValue,
  type PageContext,
  type RawBatch,
  type RawEvent,
} from './envelope.js';

export type {
  AutocaptureOptions,
  Client,
  ClientOptions,
  ConsentOptions,
  ConsentState,
  OnDenied,
  OnError,
  TogoError,
  TogoErrorCode,
  ExperimentOptions,
  ExperimentResult,
  ExperimentStatus,
  DefinedEvent,
  DefinedPropertyValue,
  PersonProperties,
  PersonPropertyOps,
  PersonPropertyUpdate,
  Properties,
  PropertyValue,
  PageContext,
  RawBatch,
  RawEvent,
  SessionOptions,
};
export { DEFAULT_SESSION_TIMEOUT_SECONDS, ENVELOPE_VERSION, MAX_BATCH_SIZE, SDK_NAME, SDK_VERSION };

/**
 * Start the SDK.
 *
 * Returns synchronously and never blocks. The credential check below is
 * fire-and-forget on purpose: `init()` has to be safe to call first thing at
 * start-up, because the landing pageview carries the referrer and the campaign
 * and must not wait on a network round trip — and because a consent decision
 * may not exist yet, and delaying `init()` for one loses that pageview.
 *
 * It NEVER starts a session. Both the web and iOS speculatively execute
 * application start-up — Chrome prerenders pages, iOS prewarms processes — and
 * a session minted there has no human in it. Sessions begin at the first
 * `track()`.
 */
export function init(options: ClientOptions): Client {
  // Before anything else, so nothing is created, stored or scheduled on a
  // server: a device SDK on a server disables itself. Inert
  // rather than thrown: Next.js renders a browser component on the server too,
  // and a throw there would fail the render of a page whose code is correct.
  const server = serverRuntime();
  if (server) {
    warnServerOnce(server);
    return inertClient(options);
  }

  const client = createClient(options);

  // Never throws, even here: a malformed key is a typo, an unsubstituted
  // environment variable, or a secret key pasted into a browser, and a throw
  // from `init()` would take the page down with it — on every load, if the
  // variable is missing only in production. So the client is returned inert,
  // with one error that says why.
  const problem = writeKeyProblem(options.writeKey);
  if (problem) {
    client.disable(problem, 'write_key_invalid');
    return client;
  }

  // After the key check, so a bad key does not make a request it was told not to.
  // Mints the ids when consent permits it, then fetches every experiment, listed
  // in `experiments` or not: one request per visitor per session, made now so
  // that no getExperiment() waits on a first connection. A prerendered page
  // mints nothing until it is shown.
  client.start();

  // Skipped entirely unless the consent state permits a request, which is the
  // one deliberate rule — nothing leaves
  // the device until a state permits it — rather than a rule for events and an
  // exception for this.
  if (permitsNetwork(options.consent)) {
    verifyCredential(options).then(
      // A rejected key disables the client: one error, no further requests,
      // and `track()` keeps returning normally. The check is asynchronous, so
      // there is no call stack to throw into — and throwing from a later
      // `track()` would let a revoked key take down a checkout handler.
      (failure) => {
        if (failure) client.disable(failure, 'write_key_rejected');
      },
      // Cannot reject — verifyCredential catches everything — but `.catch()` is
      // mandatory on a not-awaited call regardless of how sure you are the
      // callee cannot throw: Node terminates on an unhandled rejection.
      () => {},
    );
  }

  return client;
}

/**
 * May `init()` make a request at all?
 *
 * Mirrors `ConsentManager.permitted()` rather than calling it, because this
 * runs before the client — and therefore before the manager — exists. The two
 * are held together by `consent.test.ts`, which asserts no request is made
 * under either withholding state.
 */
function permitsNetwork(state: ConsentState | undefined): boolean {
  return state === undefined || state === 'not_required' || state === 'granted';
}

/**
 * Ask the edge whether this key is live.
 *
 * Answers that question and no other: the response carries liveness and
 * credential class, and never the resolved `project_id`. A client that held it
 * would be one step from a client that sent it, which is the invariant the
 * server-side resolution exists to protect.
 *
 * A dead key returns the message the client disables itself with. A timeout or
 * a 5xx returns none — an outage is not a wrong key, and must not stop capture
 * for the session.
 */
async function verifyCredential(options: ClientOptions): Promise<string | undefined> {
  const endpoint = (options.endpoint ?? DEFAULT_ENDPOINT).replace(/\/$/, '');

  let response: Response;
  try {
    response = await fetch(`${endpoint}/v1/key`, {
      method: 'GET',
      headers: { 'X-Write-Key': options.writeKey },
    });
  } catch {
    // A transient network failure at start-up must not disable analytics for
    // the session: that is for "your key is wrong", not "we are unreachable".
    warn('could not reach the ingest endpoint to verify the write key; continuing to queue');
    return undefined;
  }

  if (response.status === 401) {
    return (
      `the write key was rejected (401). No events will be captured on this page. ` +
      `Check that it is this project's current write key.`
    );
  }

  if (!response.ok) {
    warn(`write key verification returned ${response.status}; continuing to queue`);
  }

  return undefined;
}

/**
 * Once per process, not once per `init()`: server rendering calls `init()` on
 * every request, and a line per render would bury the logs it is meant to help.
 * A warning rather than an error, because server rendering a browser component
 * is correct code — the same `init()` runs in the browser afterwards.
 */
let warnedServer = false;
function warnServerOnce(runtime: string): void {
  if (warnedServer) return;
  warnedServer = true;
  warn(
    `@togohq/sdk-browser is running on a server (${runtime}, no document) and is disabled here: ` +
      `nothing is stored or sent. A server handles many people, and this SDK remembers one. ` +
      `To send events from server code, use @togohq/sdk-node, which takes the user on each call. ` +
      `If this is server rendering of a browser component, nothing is wrong — it runs in the browser.`,
  );
}

/**
 * The client `init()` returns on a server: every method a no-op, nothing read,
 * stored, scheduled or sent. Never `createClient()`, which would reach the
 * module-level fallback store every client in the process shares.
 */
function inertClient(options: ClientOptions): Client {
  // Returns no event id, because no event is queued on a server.
  const nothing = (): undefined => undefined;
  return {
    track: nothing,
    identify: nothing,
    setPersonProperties: nothing,
    reset: nothing,
    flush: () => Promise.resolve(),
    getAnonymousId: () => undefined,
    getDeviceId: () => undefined,
    getSessionId: () => undefined,
    setConsent: nothing,
    getConsent: () => options.consent ?? 'not_required',
    getExperiment: (experiment) =>
      Promise.resolve({ experiment, status: 'unavailable', variant: null, participating: false }),
  };
}

function warn(message: string): void {
  // eslint-disable-next-line no-console
  console.warn(`[togo] ${message}`);
}
