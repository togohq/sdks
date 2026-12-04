# Changelog

## [1.0.2] - 2026-12-04

Version 1.0.2 stops taking an image file name ending in `@2x` for an email address.

### Changed

- The **`DefaultProperties`** documentation says to list each one in every event's definition.
- The packages name their public source repository, `togohq/sdks`.

### Fixed

- A property name holding an image file name ending in `@2x` is no longer refused as an email
  address.

## [1.0.1] - 2026-12-02

This release improves redirect handling and fixes a send timing issue.

### Fixed

- The **send timing** issue where a send could end without arming the next timer is resolved,
  reducing delays in event tracking.
- The **/docs Endpoint** row now accurately describes the redirect handling behavior of the
  published package.
- The **redirect handling** now follows a 307 or 308 to the same host and port, and retries other
  redirects, aligning with other SDKs.

## [1.0.0] - 2026-11-24

The first release of TogoHq.Sdk for .NET provides robust event tracking and serverless function
integration.

### Added

- **TogoClient**: Provides core functionalities including `Track`, `SetPersonProperties`,
  `FlushAsync`, and `DisposeAsync` for event tracking.
- **Azure Functions Integration**: The `TogoHq.Sdk.Functions.Worker` package supports Azure
  Functions with isolated worker integration.
- **Serverless Environment Support**: Warns when the timer sends in a serverless function, ensuring
  efficient resource usage.
- **Event Size Limits**: Enforces a 256 KiB event limit and a 32 MiB queue limit, with evicted
  events reported.
- **OnError Reporting**: Reports every loss with detailed error codes, aiding in debugging and error
  tracking.
- **BREAKING:** **Property Management**: Supports typed `Email` and `Name` properties, with reserved
  property key handling.
- **AppVersion and AppBuild Options**: Allows setting application version and build information in
  event batches.
- **Environment Configuration**: Disables the client for invalid endpoint configurations, ensuring
  correct data routing.

### Changed

- **Semantic versioning.** The public API is now stable: from this version on, a breaking change
  ships only in a new major version.

### Migration

Replace `PersonPropertyOperations` with `PersonPropertyUpdate` for property management.

Before:

```csharp
client.SetPersonProperties(new PersonPropertyOperations { Email = user.email });
```

After:

```csharp
client.SetPersonProperties(new PersonPropertyUpdate { Email = user.email });
```
