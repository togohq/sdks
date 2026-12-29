# Changelog

## [2.7.0] - 2026-12-29

Version 2.7.0 improves experiment fetching and ID minting based on consent.

### Added

- **`init()`** now mints IDs when consent permits, allowing a new visitor's experiments to be
  fetched immediately. This ensures that experiments are available without delay when consent is
  granted or not required.

### Changed

- Experiments are now fetched once per session, rather than on the call that needs them. This change
  reduces latency for `getExperiment()` calls by providing immediate responses from a pre-fetched
  set.

### Fixed

- A `not_found` result from a complete experiment set now persists until the set is replaced,
  preventing incorrect variant assignments in subsequent calls.

## [2.6.1] - 2026-12-04

Version 2.6.1 stops taking an image file name ending in `@2x` for an email address.

### Changed

- The **`defaultProperties`** documentation says to list each one in every event's definition.

### Fixed

- An image file name ending in `@2x` in a property name, page path, referrer or campaign value is no
  longer taken for an email address, so the name is accepted and the value is sent as it is.

## [2.6.0] - 2026-12-03

Version 2.6.0 introduces repository metadata and improves internal reference handling.

### Changed

- The package now includes repository metadata, linking to the source repository on GitHub. This
  change will allow users to access the source directly from the npm package page.
- Comments in the SDK now explain their purpose directly, without referencing internal documents,
  making the codebase clearer for public access.

### Fixed

- The internal-reference matcher now correctly identifies relative paths within the repository,
  ensuring accurate path detection.

## [2.5.1] - 2026-12-02

Version 2.5.1 improves handling of HTTP redirects and updates documentation for `identify()`.

### Changed

- Documentation for **`identify()`** now clarifies that it prefers, but does not require, a
  non-email ID.

### Fixed

- Improved handling of HTTP redirects: a success other than 202, or any answer through a redirect,
  now keeps and retries the batch, preventing data loss.
- An edge refusal that comes through a followed 307 or 308 is now acted on, not retried, ensuring
  correct client behavior.

## [2.5.0] - 2026-11-24

Version 2.5.0 introduces web autocapture and improves event handling.

### Added

- **Web Autocapture**: Automatically captures `$page_viewed` and `$page_left` events with visible
  time and scroll depth.

### Changed

- **`AutocaptureOptions`** is now exported from the package entry point, simplifying type imports.

### Fixed

- **Autocapture**: Disabled clients now correctly stop autocapture, preventing unnecessary event
  listeners.
- **Autocapture**: Correctly handles scroll events from elements like carousels, ensuring accurate
  page depth measurement.
- **Autocapture**: Ensures a view ended by a path change retains its own scroll depth.
- **Autocapture**: New views in single-page apps no longer start with the previous page's scroll
  depth.
- The page-close batch now skips oversized events instead of stopping, ensuring other events are
  sent.
- A full queue no longer evicts events that are currently uploading, preventing false loss reports.
- The page-close send now operates independently of ongoing uploads, ensuring events are sent before
  page unload.
- Unserializable events are dropped at `track()` to prevent blocking subsequent batches.

## [2.4.0] - 2026-11-21

Version 2.4.0 introduces property name validation and error reporting.

### Added

- Property names over 64 characters, with control characters, or containing an email address are now
  reported through **`onError`** as `property_name_invalid` or `person_property_name_invalid` for
  profile writes. Reserved names are reported as `property_reserved`.

### Changed

- Invalid property names are now reported under a test key, allowing for verification of tracking.
  In live keys, the name is dropped and the rest of the data is sent.

### Fixed

- Documentation scenarios no longer reference internal ADRs, ensuring clarity in public
  documentation.

## [2.3.0] - 2026-11-19

Version 2.3.0 introduces new app lifecycle events and device information capabilities.

### Added

- **`device.manufacturer`** is now included in the batch envelope, allowing for more precise device
  identification. This field is optional and is bounded at 64 characters.
- New reserved events **`$app_installed`**, **`$app_updated`**, and **`$app_opened`** have been
  defined, with specific sources that can send each event.
- **`init({ appVersion, appBuild })`** now supports sending app version and build information once
  per upload. Each value must be between 1 and 64 characters.
- The batch envelope now includes optional **`app`** and **`device`** objects, with fields such as
  version, build, os, osVersion, model, and deviceType. Each string is bounded at 64 characters.

## [2.2.0] - 2026-11-18

Version 2.2.0 updates error and diagnostic codes for improved clarity.

### Changed

- **BREAKING:** **BREAKING:** Error and diagnostic codes have been renamed for consistency and
  clarity. For example, `invalid_property_type` is now `property_value_wrong_type`, and
  `shutdown_undelivered` is now `shutdown_flush_failed`. Update any handlers that switch on these
  codes to use the new names.

### Migration

Update error and diagnostic code handlers to use the new code names.

Before:

```ts
onError: (e) => {
  if (e.code === 'shutdown_undelivered') {
    handleShutdownError();
  }
};
```

After:

```ts
onError: (e) => {
  if (e.code === 'shutdown_flush_failed') {
    handleShutdownError();
  }
};
```

## [2.1.0] - 2026-11-14

Version 2.1.0 adds `onError` and the typed `email` and `name` profile parameters, and reserves property keys starting with `$`.

### Added

- **`init({ onError })`** is called once for every event, or part of one, that will not be recorded, and once when the client stops sending, in production too. Pass it to your error tracker: `onError: (e) => Sentry.captureMessage(e.message)`. Each error carries a `code`.
- **`setPersonProperties({ email, name })`** sets a person's email address and name through typed parameters. `null` removes one.

### Changed

- **BREAKING:** `email` and `name` are no longer keys of `set` or `setOnce`: pass them as the `email` and `name` parameters. A plain `email` or `name` key in `set` no longer type-checks, and the server drops one as `person_property_reserved`.
- **BREAKING:** A property key starting with `$` is reserved for Togo. Under a live key the SDK drops it, logs it once and still sends the event; under a test key it is sent, so `verify_tracking` reports `property_reserved` or `person_property_reserved`.

### Fixed

- A `queue_full` caused by one oversized event names that event, instead of reading as being offline.

### Migration

Pass email and name as parameters of `setPersonProperties()`, not as keys of `set`.

Before:

```ts
setPersonProperties({ set: { email: user.email, name: user.name } });
```

After:

```ts
setPersonProperties({ email: user.email, name: user.name });
```

## [2.0.0] - 2026-11-12

Version 2.0.0 introduces breaking changes to session management and experiment tracking.

### Added

- **`getExperiment(name)`** is introduced to manage experiment assignments, caching results and
  recording `$experiment_entered` events.
- **`$session_started`** is now automatically sent by the SDK, marking the start of a session.

### Changed

- The SDK now owns every session ID, automatically generating and managing them internally.

### Removed

- **BREAKING:** **BREAKING:** `init({ sessionId })` and `SessionIdMode 'custom'` options are
  removed. Session IDs are now managed by the SDK.

### Fixed

- The reserved-name log now correctly follows other drops, and non-string names are logged and
  dropped.

### Migration

Remove custom session ID initialization and rely on SDK-managed session IDs.

Before:

```js
init({ sessionId: 'custom-id' });
```

After:

```js
init();
```

## [1.3.0] - 2026-11-05

Version 1.3.0 introduces session timeout in seconds and fixes session timeout handling.

### Added

- **`sessionTimeoutSeconds`** is now available to set session idle timeout in seconds, defaulting to 1800.

### Deprecated

- **`sessionTimeoutMs`** is deprecated in favor of `sessionTimeoutSeconds` and will be removed in a
  future version.

### Removed

- **BREAKING:** **BREAKING:** `DEFAULT_SESSION_TIMEOUT_MS` is now `DEFAULT_SESSION_TIMEOUT_SECONDS`,
  and `SESSION_HARD_CAP_MS` is no longer exported.
- **BREAKING:** **BREAKING:** `batchSize` and `flushIntervalMs` options are removed; batching is
  fixed at 50 events or 5 seconds.

### Fixed

- A null or NaN session timeout now defaults correctly, preventing sessions from being turned off
  unintentionally.

### Migration

Update session timeout and batching configurations to use new constants and options.

Before:

```ts
(DEFAULT_SESSION_TIMEOUT_MS, sessionTimeoutMs, batchSize, flushIntervalMs);
```

After:

```ts
(DEFAULT_SESSION_TIMEOUT_SECONDS, sessionTimeoutSeconds);
```

## [1.2.0] - 2026-11-04

Version 1.2.0 introduces event ID returns and updates email handling rules.

### Added

- **`track()`, `identify()`, `setPersonProperties()`** now return the `eventId` of the event they
  queued, or `undefined` when no event is sent.

### Changed

- Session IDs are no longer rejected for resembling emails; diagnostics attach to TEST events only.

### Removed

- **BREAKING:** The governance wire's `declared` and `contractSha256` are now `defined` and
  `definitionSha256`; `DeclaredEvent` is now `DefinedEvent`.

### Fixed

- The scenario driver's Intl stub now survives a fake clock by using a regular function instead of
  an arrow function.

### Migration

Update governance wire and event types to use 'defined' instead of 'declared'.

Before:

```ts
(DeclaredEvent, declared, contractSha256);
```

After:

```ts
(DefinedEvent, defined, definitionSha256);
```

## [1.1.1] - 2026-10-29

Version 1.1.1 fixes email redaction to use a consistent placeholder.

### Fixed

- **Email redaction** now uses `REDACTED_EMAIL` as the placeholder for email addresses in page
  fields, ensuring consistency.

## [1.1.0] - 2026-10-29

Version 1.1.0 introduces default properties, timezone, and page context features.

### Added

- **`init({ defaultProperties })`** now allows setting default properties that are stamped on every
  `track()` call. The browser SDK reads the device timezone at initialization, and page context
  includes URL and path per event, with referrer and UTM parameters captured once at init.

### Fixed

- **Email redaction** now correctly decodes only `%40` in email addresses from page fields,
  preventing malformed escape errors and ensuring proper redaction.
- An undefined event value no longer erases a default property, ensuring that undefined values are
  treated as absent.

## [1.0.0] - 2026-10-24

The first stable release. No changes visible to developers since 0.1.0.

### Changed

- **Semantic versioning.** The public API is now stable: from this version on, a breaking change
  ships only in a new major version.

## [0.1.0] - 2026-10-22

The first release.

### Added

- **`init({ writeKey })`** returns a client synchronously and never blocks. The write key is
  verified in the background; a rejected or malformed key logs one error and stops capture for the
  page. Write keys are `togo_pkl_…` (live) and `togo_pkt_…` (test); a secret key (`togo_sk…`) is
  refused before any request.
- **`track(name, properties)`.** Event names are stored exactly as sent and need no declaration.
  `track()` also accepts the payload of a generated binding, for compile-time checks. Names
  starting with `$` are reserved and refused.
- **`identify(userId)`, `setPersonProperties()` and `reset()`.** `reset()` rotates the anonymous id
  and the session, and keeps the device id.
- **Nothing on the client throws.** A bad key, an over-limit property or a reserved name is a
  `console.error` naming the problem, and the call returns normally.
- **Identity in a first-party cookie** on the widest domain the browser accepts, so `www.` and
  `app.` on one site are one visitor. Identifiers are minted at the first permitted write, never at
  `init()`. `getAnonymousId()`, `getDeviceId()` and `getSessionId()` read them without minting.
- **Sessions:** a 30-minute idle window (`sessionTimeoutMs`), a 24-hour hard cap that is not
  configurable, and no session on a prerendered page. `sessionTimeoutMs <= 0` disables sessions and
  sends no session id. A `sessionId` you supply wins, and the SDK then keeps no session state.
- **Consent:** `not_required` (default), `pending`, `granted` and `denied`, with `setConsent()` and
  `getConsent()`. `pending` stores and sends nothing and holds events in a bounded memory buffer;
  `denied` deletes every stored key. The consent state is never sent to the server.
- **A durable offline queue**, bounded by count and bytes. Network errors and `5xx` responses
  retry with jittered exponential backoff and the same event ids; `429` honours `Retry-After`; a
  `4xx` is never retried.
- **Clock-skew correction:** every event carries the time it happened and every batch the time it
  was uploaded, so an event queued offline lands on the day it occurred.
- **Browser only.** On a server runtime `init()` returns an inert client and logs one warning.
- Zero runtime dependencies, and a 15 KB minified ceiling enforced at build time.
