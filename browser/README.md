# @togohq/sdk-browser

Browser event SDK for [Togo](https://www.togohq.ai): product analytics with an AI analyst. Zero
runtime dependencies, at most 27 KB minified.

```bash
npm install @togohq/sdk-browser
```

```ts
import { init } from '@togohq/sdk-browser';

const analytics = init({ writeKey: 'togo_pkt_…' }); // test key; togo_pkl_… in production

analytics.track('Sign Up', { plan: 'pro' });
analytics.identify('user_123'); // after sign-in
analytics.reset(); // on sign-out
```

It also sends each page view and how it ended (`$page_viewed`, `$page_left`: visible time and scroll
depth), two events a view; `init({ autocapture: false })` turns them off.

Browser only — on a server, use [`@togohq/sdk-node`](https://www.npmjs.com/package/@togohq/sdk-node).
Write keys are public and can only send events. Nothing on the client throws; problems are logged
to the console as `[togo] …`, and passed to
[`onError`](https://www.togohq.ai/docs/reference/sdk-browser#onerror) when you give one, so
events lost in production reach your error tracker.

## Documentation

**The docs are the reference, and this README only points at them**, so the two cannot disagree:

- [Every method and option](https://www.togohq.ai/docs/reference/sdk-browser)
- Install guides: [Next.js](https://www.togohq.ai/docs/nextjs) ·
  [React](https://www.togohq.ai/docs/react) · [plain HTML](https://www.togohq.ai/docs/html) ·
  [with your AI agent](https://www.togohq.ai/docs/install)
- [Identify people](https://www.togohq.ai/docs/guides/identify) ·
  [Person properties](https://www.togohq.ai/docs/guides/person-properties) ·
  [Consent](https://www.togohq.ai/docs/guides/consent) ·
  [Sessions](https://www.togohq.ai/docs/concepts/sessions)
- [What never goes in an event](https://www.togohq.ai/docs/concepts/personal-data)
- [No events showing up](https://www.togohq.ai/docs/troubleshooting)

Every page has a Markdown version at its URL plus `.md`.

## License

Apache-2.0
