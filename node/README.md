# @togohq/sdk-node

Server event SDK for [Togo](https://www.togohq.ai): product analytics with an AI analyst. Zero
runtime dependencies. Node 20 or later.

```bash
npm install @togohq/sdk-node
```

```ts
import { init } from '@togohq/sdk-node';

// One client per process, shared by every request.
const analytics = init({ writeKey: process.env.TOGO_WRITE_KEY! });

// Name the person on every call — the same userId the browser passes to identify().
analytics.track('order_paid', { plan: 'pro' }, { userId: user.id });

// In a serverless function, wrap the handler so the queue is sent before it returns.
export const handler = analytics.withFlush(async (event) => {
  analytics.track('order_paid', { plan: 'pro' }, { userId: event.userId });
});
```

In browser code, use [`@togohq/sdk-browser`](https://www.npmjs.com/package/@togohq/sdk-browser).
Nothing on the client throws; problems are logged as `[togo] …`, and passed to
[`onError`](https://www.togohq.ai/docs/reference/sdk-node#onerror) when you give one.

## Documentation

**The docs are the reference, and this README only points at them**, so the two cannot disagree:

- [Every method and option](https://www.togohq.ai/docs/reference/sdk-node)
- [Node.js and serverless functions](https://www.togohq.ai/docs/node) — including why
  `withFlush()` or `flush()` before returning matters
- [Send events for the right person](https://www.togohq.ai/docs/guides/server-events)
- [Server events are missing](https://www.togohq.ai/docs/troubleshooting/server-events)

Every page has a Markdown version at its URL plus `.md`.

## License

Apache-2.0
