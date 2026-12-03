import { createClient, type NodeClient, type NodeClientOptions } from './client.js';

export type { DefinedEvent, DefinedPropertyValue } from '../../browser/src/defined.js';
export type { PersonPropertyOps, Properties, PropertyValue } from '../../browser/src/envelope.js';
export type { OnError, TogoError, TogoErrorCode } from '../../browser/src/errors.js';
export type { PersonProperties, PersonPropertyUpdate } from '../../browser/src/reserved.js';
export type { NodeClient, NodeClientOptions, Person } from './client.js';
export { DEFAULT_ENDPOINT, SDK_NAME, SDK_VERSION } from './client.js';

/**
 * Start a server client. Create ONE per process and share it: it holds no
 * person, so every request can use it — the person is named on each call.
 *
 * Returns synchronously and never throws. A malformed key returns a client that
 * sends nothing and says why once; the key is checked against the edge in the
 * background, and a rejected one disables the client the same way.
 */
export function init(options: NodeClientOptions): NodeClient {
  return createClient(options);
}
