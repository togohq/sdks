# Togo SDKs

Open-source SDKs for [Togo](https://www.togohq.ai): product analytics with an AI analyst. They send
your app's events to Togo, and nothing else. Apache-2.0 licensed, with no runtime dependencies.

| Package                                                                                                        | For                                  | Docs                                                                                                        |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| [`@togohq/sdk-browser`](https://www.npmjs.com/package/@togohq/sdk-browser) — [`browser/`](browser)             | Websites and web apps, at most 27 KB | [Install](https://www.togohq.ai/docs/html) · [Reference](https://www.togohq.ai/docs/reference/sdk-browser)  |
| [`@togohq/sdk-node`](https://www.npmjs.com/package/@togohq/sdk-node) — [`node/`](node)                         | Node.js servers, jobs and functions  | [Install](https://www.togohq.ai/docs/node) · [Reference](https://www.togohq.ai/docs/reference/sdk-node)     |
| [`TogoHq.Sdk`](https://www.nuget.org/packages/TogoHq.Sdk), `TogoHq.Sdk.Functions.Worker` — [`dotnet/`](dotnet) | .NET 8+ services and Azure Functions | [Install](https://www.togohq.ai/docs/dotnet) · [Reference](https://www.togohq.ai/docs/reference/sdk-dotnet) |

The mobile and game SDKs each live in their own repository, because their package managers install
from a repository root:

- **iOS** — [togohq/sdk-ios](https://github.com/togohq/sdk-ios), Swift Package Manager ·
  [docs](https://www.togohq.ai/docs/ios)
- **Android** — [togohq/sdk-android](https://github.com/togohq/sdk-android), Gradle ·
  [docs](https://www.togohq.ai/docs/android)
- **Solar2D** — [togohq/sdk-solar2d](https://github.com/togohq/sdk-solar2d), `plugin.togohq` ·
  [docs](https://www.togohq.ai/docs/solar2d)

## Quick start

```bash
npm install @togohq/sdk-browser
```

```ts
import { init } from '@togohq/sdk-browser';

const analytics = init({ writeKey: 'togo_pkt_…' }); // a test key; togo_pkl_… in production

analytics.track('Sign Up', { plan: 'pro' });
```

Each package's own README has its quick start; the docs have the rest.

## What is in this repository

- `browser/`, `node/`, `dotnet/` — one package each, with its own lockfile, build and tests.
  `node/` shares the event envelope and its limits with `browser/` by relative import, and bundles
  them when it builds, so neither package depends on a third.
- `scenarios/` — scripted journeys through an SDK, written as the calls an app makes, and the
  exact batches each one must produce. Every SDK replays them in its own tests, so all of them send
  the same thing for the same calls.

Every package builds and tests on its own, from a clean checkout:

```bash
cd browser && npm ci && npm run build && npm test
cd node && npm ci && npm run build && npm test
cd dotnet && dotnet test   # the .NET 10 SDK or later
```

## How this repository is maintained

This repository is published from Togo's own: each release adds one commit here with that
version's changes, tagged `<package>@<version>` (for example `sdk-browser@2.6.0`). Pull requests are
welcome and reviewed here; an accepted one is applied to the source and ships in the next release,
with you credited as its author. [CONTRIBUTING.md](CONTRIBUTING.md) has the details.

Found a security problem? Please report it privately, never in an issue: [SECURITY.md](SECURITY.md).

## License

[Apache-2.0](LICENSE).
