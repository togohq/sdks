# Changelog

## [2.5.3] - 2026-12-04

Version 2.5.3 stops taking an image file name ending in `@2x` for an email address.

### Changed

- The **`defaultProperties`** documentation says to list each one in every event's definition.

### Fixed

- A property name holding an image file name ending in `@2x` is no longer refused as an email
  address.

## [2.5.2] - 2026-12-03

Version 2.5.2 updates documentation for clarity and repository links for visibility.

### Changed

- Updated comments in the SDK to state reasons directly, removing references to internal documents.

## [2.5.1] - 2026-12-02

Version 2.5.1 improves redirect handling and fixes batch delivery issues.

### Fixed

- **Redirect Handling**: The SDK now refuses fetch's own redirects and only follows a 307 or 308 to
  the same host and port, improving security by not sending the write key to unintended
  destinations.
- **Batch Delivery**: A success response other than 202, or any answer through a redirect, now keeps
  and retries the batch, preventing data loss.

## [2.5.0] - 2026-11-24

Version 2.5.0 introduces new limits on event and property names and improves serverless function
warnings.

### Added

- **Event and Property Name Length**: Event and property names can now be up to 255 characters,
  allowing for greater flexibility and compatibility with other tools.
- **Serverless Warning**: A warning is now logged when the timer sends in a serverless function,
  helping to identify potential data loss issues.

### Changed

- **`onError`** now includes the property name for reports about unusable names and cuts, providing
  more detailed error information.

### Fixed

- **Serverless Warning Logic**: The serverless warning now requires two timer sends with no flush
  between, correcting previous behavior.
- **Memory Usage**: Only the IDs of evicted events are held until they are reported, reducing memory
  usage during outages.

## [2.4.0] - 2026-11-21

Version 2.4.0 improves error reporting for invalid property names.

### Changed

- **Error Reporting** now includes detailed messages for invalid property names, such as those over
  64 characters, containing control characters, or holding an email address. These are reported
  through `onError` as `property_name_invalid` or `person_property_name_invalid` for profile writes.

## [2.3.0] - 2026-11-19

Version 2.3.0 introduces app version and build options, and adds device manufacturer information.

### Added

- **`init()`** now accepts `appVersion` and `appBuild` options, sending the app object once per
  request. Each value must be 1–64 characters.
- **DeviceInfoSchema** now includes an optional `manufacturer` field, which is bounded at 64
  characters and dropped if exceeded.

## [2.2.0] - 2026-11-18

Version 2.2.0 updates error and diagnostic codes in `onError`, requiring changes to error handlers.

### Changed

- **BREAKING:** **BREAKING:** `onError` codes `envelope_too_many_properties` and
  `shutdown_undelivered` are now `envelope_properties_too_many` and `shutdown_flush_failed`. Update
  handlers that switch on these names.

### Migration

Update `onError` handlers to use the new error code names.

Before:

```ts
onError((error) => {
  if (error.code === 'envelope_too_many_properties') {
    handleTooManyProperties();
  }
});
```

After:

```ts
onError((error) => {
  if (error.code === 'envelope_properties_too_many') {
    handleTooManyProperties();
  }
});
```

## [2.1.0] - 2026-11-14

Version 2.1.0 adds `onError` and the typed `email` and `name` profile parameters, and reserves property keys starting with `$`.

### Added

- **`init({ onError })`** is called once for every event, or part of one, that will not be recorded, and once when the client stops sending. `flush()` waits for it. Pass it to your error tracker. Each error carries a `code`.
- **`setPersonProperties({ email, name }, person)`** sets a person's email address and name through typed parameters. `null` removes one.

### Changed

- **BREAKING:** `email` and `name` are no longer keys of `set` or `setOnce`: pass them as the `email` and `name` parameters. A plain `email` or `name` key in `set` no longer type-checks, and the server drops one as `person_property_reserved`.
- **BREAKING:** A property key starting with `$` is reserved for Togo. Under a live key the SDK drops it, logs it once and still sends the event; under a test key it is sent, so `verify_tracking` reports `property_reserved` or `person_property_reserved`.

### Fixed

- An empty or over-long event name is dropped on its own, instead of with the whole batch it was in.

### Migration

Pass email and name as parameters of `setPersonProperties()`, not as keys of `set`.

Before:

```ts
setPersonProperties({ set: { email: user.email, name: user.name } }, { userId });
```

After:

```ts
setPersonProperties({ email: user.email, name: user.name }, { userId });
```

## [2.0.0] - 2026-11-12

Version 2.0.0 introduces experiment tracking and removes custom session ID support.

### Added

- **`getExperiment()`** is now available for experiment tracking, sending `$experiment_entered`
  events.

### Changed

- The SDK now forwards session IDs from the browser's `getSessionId()` only, without sending
  `$session_started`.

### Removed

- **BREAKING:** Custom session ID support via `init({ sessionId })` and `SessionIdMode 'custom'` is
  removed.

### Fixed

- The reserved-name log in the Node SDK now correctly follows other drops, and non-string names are
  logged.

### Migration

Replace custom session ID usage with ordinary event properties.

Before:

```js
init({ sessionId: 'custom-id' });
```

After:

```js
track('event_name', { sessionId: 'custom-id' });
```

## [1.3.1] - 2026-11-05

Version 1.3.1 corrects the 1.3.0 changelog. No code changed.

### Fixed

- The 1.3.0 entry in this changelog now describes the Node SDK's changes: `withFlush()`,
  `flushIntervalSeconds` replacing `flushIntervalMs`, the `batchSize` range and the `flush()`
  retry. It had listed browser-only session changes.

## [1.3.0] - 2026-11-05

Version 1.3.0 adds `withFlush()` for serverless handlers and takes the flush interval in seconds.

### Added

- **`withFlush(handler)`** wraps a serverless handler so the queue is sent after it returns or
  throws, with its result passed through unchanged.

### Changed

- **BREAKING:** `flushIntervalSeconds` (10 to 60, default 10) replaces `flushIntervalMs`. A
  `flushIntervalMs` passed to `init()` is ignored, with a warning naming the replacement.
- **`batchSize`** accepts 100 to 500. A value outside that range is moved into it, with a warning.
- **`flush()`** retries a network failure or a server error within a 2-second budget before it
  resolves, and never retries a `429`.

### Migration

Replace `flushIntervalMs` with `flushIntervalSeconds`, and wrap serverless handlers in `withFlush()`.

Before:

```ts
const analytics = init({ writeKey, flushIntervalMs: 10_000 });
```

After:

```ts
const analytics = init({ writeKey, flushIntervalSeconds: 10 });
export const handler = analytics.withFlush(async (event) => {
  analytics.track('order_paid', {}, { userId: event.userId });
});
```

## [1.2.0] - 2026-11-04

This version introduces event ID returns and updates terminology for event definitions.

### Added

- **`track()`**, **`identify()`**, and **`setPersonProperties()`** now return the `eventId` of the
  event they queued, or `undefined` when no event is sent.

### Changed

- **BREAKING:** Terminology updated: "declare" and "contract" are now "define" and "definition"
  across the SDK, aligning with internal naming conventions.

### Migration

Update code to use the new terminology for event definitions.

Before:

```js
declareEvent(); // uses 'declare' terminology
```

After:

```js
defineEvent(); // uses 'define' terminology
```

## [1.1.0] - 2026-10-29

This version introduces default properties and fixes an event value handling issue.

### Added

- **`init({ defaultProperties })`** now supports default properties, fixed at initialization and
  stamped on every `track()` call.

### Fixed

- An undefined event value no longer erases a default property, ensuring consistent property
  handling.

## [1.0.0] - 2026-10-24

The first stable release. The SDK is unchanged since 0.1.0; what changes is the promise.

### Changed

- **Semantic versioning.** The public API is now stable: from this version on, a breaking change
  ships only in a new major version.

## [0.1.0] - 2026-10-23

The first release.

### Added

- **The server SDK.** `init({ writeKey })` returns one client per process, and `track()` and
  `setPersonProperties()` name the person on every call with a `userId`, a forwarded
  `anonymousId`, or both. The SDK never generates an id, never sends a
  `deviceId`, and has no sessions — a forwarded `sessionId` is passed through. An event naming
  nobody is dropped with an error.
- Batching, retry with jittered backoff on network errors, `5xx` and `429`, a bounded in-memory
  queue, `flush()`, and `shutdown()`. Queued events are sent before a script exits on its own.
- Nothing throws. A malformed or secret key, or one the endpoint rejects, disables the client
  with one error.
