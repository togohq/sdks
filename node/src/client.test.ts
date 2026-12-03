import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RawBatch } from '../../browser/src/envelope.js';
import { TUNING, type Tuning } from '../../browser/src/tuning.js';
import { resetReservedKeyLogs } from '../../browser/src/reserved.js';
import { SDK_VERSION, init, type NodeClientOptions } from './index.js';

const WRITE_KEY = 'togo_pkl_0123456789abcdef0123456789abcdef';

/** Options with the harness-only batching knobs, which no caller's type admits. */
function tuned(options: NodeClientOptions, tuning: Tuning): NodeClientOptions {
  return Object.assign(options, { [TUNING]: tuning });
}

type Call = { url: string; init: RequestInit };

/** Records every request; `/v1/events` answers with whatever `answers` holds next. */
function mockFetch(answers: (() => Response | Promise<Response>)[] = []) {
  const calls: Call[] = [];
  const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (url.endsWith('/v1/key')) return new Response('{"live":true}', { status: 200 });
    const next = answers.shift();
    return next ? next() : new Response('{"accepted":1}', { status: 202 });
  });
  vi.stubGlobal('fetch', fetchMock);
  const batches = () =>
    calls
      .filter((c) => c.url.endsWith('/v1/events'))
      .map((c) => JSON.parse(String(c.init.body)) as RawBatch);
  return { calls, batches };
}

/** The variables that turn the serverless warning on (`SERVERLESS_ENV` in client.ts). */
const SERVERLESS_VARIABLES = [
  'AWS_LAMBDA_FUNCTION_NAME',
  'FUNCTIONS_WORKER_RUNTIME',
  'VERCEL',
  'NETLIFY',
];

let error: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  error = vi.spyOn(console, 'error').mockImplementation(() => {});
  // Never the developer's shell: a run inside a function host or a Vercel
  // container must assert what it asserts anywhere else.
  for (const name of SERVERLESS_VARIABLES) vi.stubEnv(name, '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('the eventId each call returns', () => {
  // What a test collects and hands to verify_tracking as eventIds: it must
  // be the id the event is sent under.
  it('is the id of the event it sent, for track() and setPersonProperties()', async () => {
    const { batches } = mockFetch();
    const client = init({ writeKey: WRITE_KEY });
    const ids = [
      client.track('order_paid', { plan: 'pro' }, { userId: 'alice' }),
      client.setPersonProperties({ set: { plan: 'pro' } }, { userId: 'alice' }),
    ];
    await client.shutdown();
    expect(ids.every((id) => typeof id === 'string')).toBe(true);
    expect(
      batches()
        .flatMap((b) => b.events)
        .map((e) => e.eventId),
    ).toEqual(ids);
  });

  it('is undefined when nothing is queued', async () => {
    mockFetch();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const client = init({ writeKey: WRITE_KEY });
    expect(client.track('order_paid', {}, {})).toBeUndefined();
    expect(client.track('$pageview', {}, { userId: 'alice' })).toBeUndefined();
    expect(client.setPersonProperties({}, { userId: 'alice' })).toBeUndefined();
    await client.shutdown();
    expect(client.track('order_paid', {}, { userId: 'alice' })).toBeUndefined();
  });
});

describe('the person on every call', () => {
  it('keeps two interleaved people apart — nothing is remembered between calls', async () => {
    // The regression the browser SDK had under Node, where an identify() for one
    // request stamped the next request's events.
    const { batches } = mockFetch();
    const client = init({ writeKey: WRITE_KEY });
    client.track('order_paid', { plan: 'pro' }, { userId: 'alice' });
    client.track('order_paid', { plan: 'free' }, { userId: 'bob' });
    client.track('invite_sent', {}, { userId: 'alice' });
    await client.shutdown();

    const events = batches().flatMap((b) => b.events);
    expect(events.map((e) => e.userId)).toEqual(['alice', 'bob', 'alice']);
  });

  it('never generates an anonymousId, a deviceId or a sessionId', async () => {
    const { batches } = mockFetch();
    const client = init({ writeKey: WRITE_KEY });
    client.track('order_paid', {}, { userId: 'alice' });
    await client.shutdown();

    const [event] = batches()[0]!.events;
    expect(event).not.toHaveProperty('anonymousId');
    expect(event).not.toHaveProperty('deviceId');
    expect(event).not.toHaveProperty('sessionId');
  });

  it('forwards the browser ids it is given, and never a deviceId', async () => {
    const { batches } = mockFetch();
    const client = init({ writeKey: WRITE_KEY });
    client.track(
      'order_paid',
      {},
      // A caller passing a deviceId anyway, from an untyped call site.
      {
        userId: 'alice',
        anonymousId: 'anon_from_cookie',
        sessionId: 'sess_1',
        deviceId: 'd',
      } as never,
    );
    await client.shutdown();

    const [event] = batches()[0]!.events;
    expect(event).toMatchObject({
      userId: 'alice',
      anonymousId: 'anon_from_cookie',
      sessionId: 'sess_1',
    });
    expect(event).not.toHaveProperty('deviceId');
  });

  it('forwards a per-call sessionId and sends no $session_started', async () => {
    // `sdk-node` joins the session a browser started (its `getSessionId()`) and starts none.
    const { batches } = mockFetch();
    const client = init({ writeKey: WRITE_KEY });
    client.track('order_paid', {}, { userId: 'alice', sessionId: 'sess_1' });
    await client.shutdown();

    const events = batches().flatMap((batch) => batch.events);
    expect(events.map((event) => event.eventName)).toEqual(['order_paid']);
    expect(events[0]).toMatchObject({ sessionId: 'sess_1' });
  });

  it('drops an event naming no person, says why, and does not throw', async () => {
    const { batches } = mockFetch();
    const client = init({ writeKey: WRITE_KEY });
    expect(() => client.track('order_paid', {}, {})).not.toThrow();
    expect(() => client.track('order_paid', {}, undefined as never)).not.toThrow();
    client.track('order_paid', {}, { anonymousId: 'anon_1' }); // the positive half
    await client.shutdown();

    expect(batches().flatMap((b) => b.events)).toHaveLength(1);
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/names no person/));
  });
});

describe('the batch', () => {
  it('defines no device and no session mode, and names the SDK', async () => {
    const { batches } = mockFetch();
    const client = init({ writeKey: WRITE_KEY });
    client.track('order_paid', {}, { userId: 'alice' });
    await client.shutdown();

    const batch = batches()[0]!;
    expect(batch).not.toHaveProperty('deviceIdMode');
    expect(batch).not.toHaveProperty('sessionIdMode');
    expect(batch.events[0]!.sdk).toEqual({ name: 'sdk-node', version: SDK_VERSION });
  });

  it('sends appVersion and appBuild as the batch app, never a device', async () => {
    const { batches } = mockFetch();
    const client = init({ writeKey: WRITE_KEY, appVersion: '2.4.0', appBuild: '412' });
    client.track('order_paid', {}, { userId: 'alice' });
    await client.shutdown();
    const batch = batches()[0]!;
    expect(batch.app).toEqual({ version: '2.4.0', build: '412' });
    expect(batch).not.toHaveProperty('device');
    expect(batch.events[0]).not.toHaveProperty('app');
  });

  it('sends no app when neither option is given', async () => {
    const { batches } = mockFetch();
    const client = init({ writeKey: WRITE_KEY });
    client.track('order_paid', {}, { userId: 'alice' });
    await client.shutdown();
    expect(batches()[0]).not.toHaveProperty('app');
    expect(batches()[0]).not.toHaveProperty('device');
  });

  it('sends a generated binding with its version, and no taxonomy version', async () => {
    const { batches } = mockFetch();
    const client = init({ writeKey: WRITE_KEY });
    client.track(
      { eventName: 'order_paid', eventVersion: 2, properties: { seats: 3 } },
      { userId: 'alice' },
    );
    await client.shutdown();
    const [event] = batches()[0]!.events;
    expect(event).toMatchObject({
      eventName: 'order_paid',
      eventVersion: 2,
      properties: { seats: 3 },
    });
    expect(event).not.toHaveProperty('taxonomyVersion');
  });

  it('sends person properties on the carrier event, without a session', async () => {
    const { batches } = mockFetch();
    const client = init({ writeKey: WRITE_KEY });
    client.setPersonProperties({ set: { plan: 'pro' } }, { userId: 'alice' });
    await client.shutdown();
    const [event] = batches()[0]!.events;
    expect(event).toMatchObject({
      eventName: '$set_person_properties',
      userId: 'alice',
      personProperties: { set: { plan: 'pro' } },
    });
  });

  it('refuses a $ name of its own choosing under a live key, and our own carrier name', async () => {
    const { batches } = mockFetch();
    const client = init({ writeKey: WRITE_KEY });
    client.track('$pageview', {}, { userId: 'alice' });
    // The edge accepts the carrier, so it must never pass through track().
    client.track('$set_person_properties', {}, { userId: 'alice' });
    await client.shutdown();
    expect(batches()).toHaveLength(0);
    expect(error).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/reserved/));
  });

  it('says nothing about a $ name it drops for another reason first', async () => {
    // The reserved message under a test key says the event is sent; it must
    // never precede a drop for no person, which would be two contradictory lines.
    mockFetch();
    const client = init({ writeKey: 'togo_pkt_0123456789abcdef0123456789abcdef' });
    expect(client.track('$pageview', {}, {})).toBeUndefined();
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/names no person/));
    await client.shutdown();
  });

  it('logs a non-string event name rather than dropping it silently', async () => {
    mockFetch();
    const client = init({ writeKey: WRITE_KEY });
    const bad = { eventName: 42, properties: {} } as unknown as Parameters<typeof client.track>[0];
    expect(client.track(bad as never, { userId: 'alice' })).toBeUndefined();
    expect(error).toHaveBeenCalledWith(
      expect.stringMatching(/name must be 1 to 255 characters \(got number\)/),
    );
    await client.shutdown();
  });

  it('sends a $ name under a test key, so verify_tracking reports the refusal', async () => {
    // A `$` event name is never stored: the edge refuses it as
    // `event_name_reserved`, and the inspector shows it with its fix.
    const { batches } = mockFetch();
    const client = init({ writeKey: 'togo_pkt_0123456789abcdef0123456789abcdef' });
    const id = client.track('$pageview', {}, { userId: 'alice' });
    expect(client.track('$identify', {}, { userId: 'alice' })).toBeUndefined();
    await client.shutdown();
    const events = batches().flatMap((b) => b.events);
    expect(events.map((e) => e.eventName)).toEqual(['$pageview']);
    expect(events[0]!.eventId).toBe(id);
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/verify_tracking/));
  });
});

describe('delivery', () => {
  it('splits a batch by bytes, so a large event cannot take its neighbours down with a 413', async () => {
    const { batches } = mockFetch();
    const client = init({ writeKey: WRITE_KEY });
    // Twenty-five events of ~200 KB each, inside the 256 KiB event limit: one
    // batch by count, over the 4 MiB batch limit by bytes.
    const big = Object.fromEntries(
      Array.from({ length: 200 }, (_, i) => [`p${i}`, 'x'.repeat(1_000)]),
    );
    const users = Array.from({ length: 25 }, (_, i) => `u${i}`);
    for (const userId of users) client.track('report_exported', big, { userId });
    await client.shutdown();

    const sent = batches();
    expect(sent.length).toBeGreaterThan(1);
    for (const batch of sent)
      expect(JSON.stringify(batch).length).toBeLessThan(4 * 1024 * 1024 + 16 * 1024);
    expect(sent.flatMap((b) => b.events.map((e) => e.userId))).toEqual(users);
  });

  it('bounds every request, so a hung connection cannot hold shutdown() forever', async () => {
    const { calls } = mockFetch();
    const client = init({ writeKey: WRITE_KEY });
    client.track('order_paid', {}, { userId: 'alice' });
    await client.shutdown();
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call.init.signal).toBeInstanceOf(AbortSignal);
  });

  it('retries a 5xx inside flush(), with the same eventIds, before it resolves', async () => {
    // A serverless handler's flush() is its last chance: the backoff timer may
    // never run in a frozen process, so a blip is retried before returning.
    const { batches } = mockFetch([() => new Response('', { status: 503 })]);
    const client = init({ writeKey: WRITE_KEY });
    client.track('order_paid', {}, { userId: 'alice' });

    await client.flush();

    const sent = batches();
    expect(sent).toHaveLength(2);
    expect(sent[1]!.events[0]!.eventId).toBe(sent[0]!.events[0]!.eventId);
    await client.shutdown();
  });

  it('stops after two quick retries and leaves the batch to the background retry', async () => {
    vi.useFakeTimers();
    const unavailable = () => new Response('', { status: 503 });
    const { batches } = mockFetch([unavailable, unavailable, unavailable]);
    const client = init({ writeKey: WRITE_KEY });
    client.track('order_paid', {}, { userId: 'alice' });

    const flushing = client.flush();
    await vi.advanceTimersByTimeAsync(1_000);
    await flushing;
    expect(batches()).toHaveLength(3);

    // The quick retries do not count toward the backoff: one failed flush is
    // attempt 1, so the background retry comes within 2 × 10 s, not at 60 s.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(batches()).toHaveLength(4);
    await client.shutdown();
  });

  it('spends at most a couple of seconds on quick retries, so a hung edge cannot hold a handler', async () => {
    // Each quick retry gets what is left of the budget as its timeout, so a
    // hang after a fast first failure ends with the budget, not after 10 s more.
    // Real time: AbortSignal.timeout is not driven by a fake clock.
    const hang = (_url: string, init: RequestInit) =>
      new Promise<Response>((_, reject) =>
        init.signal?.addEventListener('abort', () => reject(new Error('timeout'))),
      );
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        if (url.endsWith('/v1/key')) return new Response('{}', { status: 200 });
        calls.push(url);
        if (calls.length === 1) throw new Error('offline');
        return hang(url, init);
      }),
    );
    const client = init({ writeKey: WRITE_KEY });
    client.track('order_paid', {}, { userId: 'alice' });

    const started = Date.now();
    await client.flush();
    expect(Date.now() - started).toBeLessThan(2_500);
    expect(calls).toHaveLength(2);
    mockFetch();
    await client.shutdown();
  }, 10_000);

  it('does not quick-retry a 429 without a usable Retry-After either', async () => {
    const { batches } = mockFetch([() => new Response('', { status: 429 })]);
    const client = init({ writeKey: WRITE_KEY });
    client.track('order_paid', {}, { userId: 'alice' });
    await client.flush();
    expect(batches()).toHaveLength(1);
    await client.shutdown();
  });

  it('does not hold flush() for a 429: its Retry-After is longer than a handler should wait', async () => {
    const { batches } = mockFetch([
      () => new Response('', { status: 429, headers: { 'Retry-After': '60' } }),
    ]);
    const client = init({ writeKey: WRITE_KEY });
    client.track('order_paid', {}, { userId: 'alice' });
    await client.flush();
    expect(batches()).toHaveLength(1);
    await client.shutdown();
  });

  it('a rejected key disables the client and says so, with the count it lost', async () => {
    const { batches } = mockFetch([() => new Response('', { status: 401 })]);
    const client = init({ writeKey: WRITE_KEY });
    client.track('order_paid', {}, { userId: 'alice' });
    await client.flush();
    client.track('order_paid', {}, { userId: 'bob' });
    await client.shutdown();

    expect(batches()).toHaveLength(1);
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/rejected \(401\).*1 queued event/));
  });

  it('a secret key sends nothing at all, not even the key check', async () => {
    const { calls } = mockFetch();
    const client = init({ writeKey: 'togo_sk_abc' });
    client.track('order_paid', {}, { userId: 'alice' });
    await client.shutdown();
    expect(calls).toHaveLength(0);
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/SECRET key/));
  });

  it('shutdown() drains the queue, and a track() after it is a logged no-op', async () => {
    const { batches } = mockFetch();
    const client = init(tuned({ writeKey: WRITE_KEY }, { batchSize: 2 }));
    for (let i = 0; i < 5; i += 1) client.track('order_paid', {}, { userId: `u${i}` });
    await client.shutdown();
    expect(batches().flatMap((b) => b.events)).toHaveLength(5);

    client.track('order_paid', {}, { userId: 'late' });
    await client.flush();
    expect(batches().flatMap((b) => b.events)).toHaveLength(5);
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/after shutdown/));
  });

  it('shutdown() says how many events it could not deliver, never silently', async () => {
    const offline = () => Promise.reject(new Error('offline'));
    mockFetch([offline, offline, offline]);
    const client = init({ writeKey: WRITE_KEY });
    client.track('order_paid', {}, { userId: 'alice' });
    await client.shutdown();
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/1 event\(s\) were not delivered/));
  });

  it('sends what is queued when the process would exit, and stops listening after shutdown()', async () => {
    const { batches } = mockFetch();
    const before = process.listenerCount('beforeExit');
    const client = init({ writeKey: WRITE_KEY });
    expect(process.listenerCount('beforeExit')).toBe(before + 1);

    client.track('order_paid', {}, { userId: 'alice' });
    process.emit('beforeExit', 0);
    await vi.waitFor(() => expect(batches()).toHaveLength(1));

    await client.shutdown();
    expect(process.listenerCount('beforeExit')).toBe(before);
  });
});

describe('withFlush()', () => {
  it('sends the queue before the wrapped handler resolves, with its value unchanged', async () => {
    const { batches } = mockFetch();
    const client = init({ writeKey: WRITE_KEY });
    const handler = client.withFlush(async (orderId: string) => {
      client.track('order_paid', { orderId }, { userId: 'alice' });
      return { statusCode: 200 };
    });

    await expect(handler('o_1')).resolves.toEqual({ statusCode: 200 });
    expect(batches().flatMap((b) => b.events)).toHaveLength(1);
    await client.shutdown();
  });

  it('sends the queue when the handler throws, and rethrows what it threw', async () => {
    const { batches } = mockFetch();
    const client = init({ writeKey: WRITE_KEY });
    const failure = new Error('payment declined');
    const handler = client.withFlush(() => {
      client.track('payment_failed', {}, { userId: 'alice' });
      throw failure;
    });

    await expect(handler()).rejects.toBe(failure);
    expect(batches().flatMap((b) => b.events)).toHaveLength(1);
    await client.shutdown();
  });
});

describe('the serverless warning (a serverless function is a batch)', () => {
  // A local run never freezes, so a handler that forgets to flush still has
  // its events sent by the timer and every test-key check passes. The timer
  // sending twice with no flush() between is the one signal the SDK has: once
  // is a handler running past the interval before it flushes.
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers();
  });
  const serverlessWarnings = () =>
    warn.mock.calls.filter(([line]) => String(line).includes('serverless function'));

  /** Track, then let the interval timer send it. */
  async function timerSend(client: ReturnType<typeof init>, user: string) {
    client.track('order_paid', {}, { userId: user });
    await vi.advanceTimersByTimeAsync(10_000);
  }

  it('warns once, naming the variable and the fix, when the timer sends twice with no flush between', async () => {
    vi.stubEnv('AWS_LAMBDA_FUNCTION_NAME', 'checkout');
    const { batches } = mockFetch();
    const client = init({ writeKey: WRITE_KEY });
    await timerSend(client, 'alice');
    expect(serverlessWarnings()).toHaveLength(0);
    await timerSend(client, 'bob');
    await timerSend(client, 'carol');

    expect(batches()).toHaveLength(3);
    expect(serverlessWarnings()).toHaveLength(1);
    expect(String(serverlessWarnings()[0]![0])).toMatch(
      /^\[togo\] .*twice by the 10-second timer with no flush\(\).*AWS_LAMBDA_FUNCTION_NAME is set.*withFlush\(handler\).*flush\(\)/,
    );
    await client.shutdown();
  });

  it.each(['FUNCTIONS_WORKER_RUNTIME', 'VERCEL', 'NETLIFY'])(
    'treats %s as serverless',
    async (name) => {
      vi.stubEnv(name, '1');
      mockFetch();
      const client = init({ writeKey: WRITE_KEY });
      await timerSend(client, 'alice');
      await timerSend(client, 'bob');
      expect(serverlessWarnings()).toHaveLength(1);
      await client.shutdown();
    },
  );

  it('says nothing when a handler runs past the interval and then flushes, by hand or by withFlush()', async () => {
    vi.stubEnv('VERCEL', '1');
    const { batches } = mockFetch();
    const client = init({ writeKey: WRITE_KEY });
    const longHandler = async () => {
      client.track('import_started', {}, { userId: 'alice' });
      await new Promise((resolve) => setTimeout(resolve, 12_000)); // the timer fires in here
      await client.flush();
    };
    const wrapped = client.withFlush(async () => {
      client.track('import_started', {}, { userId: 'bob' });
      await new Promise((resolve) => setTimeout(resolve, 12_000));
    });
    for (const run of [longHandler, wrapped, longHandler, wrapped]) {
      const running = run();
      await vi.advanceTimersByTimeAsync(12_000);
      await running;
    }

    expect(batches()).toHaveLength(4);
    expect(serverlessWarnings()).toHaveLength(0);
    await client.shutdown();
  });

  it('says nothing when the flush is handed to waitUntil, or awaited, before the timer', async () => {
    vi.stubEnv('AWS_LAMBDA_FUNCTION_NAME', 'checkout');
    mockFetch();
    const client = init({ writeKey: WRITE_KEY });
    for (const user of ['alice', 'bob', 'carol']) {
      client.track('order_paid', {}, { userId: user });
      const waitUntil = (promise: Promise<unknown>) => void promise.catch(() => {});
      waitUntil(client.flush());
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(serverlessWarnings()).toHaveLength(0);
    await client.shutdown();
  });

  it('says nothing when a flush failed and the backoff timer sends instead', async () => {
    // The handler did flush; an outage is not the missing-flush bug.
    vi.stubEnv('AWS_LAMBDA_FUNCTION_NAME', 'checkout');
    const unavailable = () => new Response('', { status: 503 });
    const { batches } = mockFetch([unavailable, unavailable, unavailable]);
    const client = init({ writeKey: WRITE_KEY });
    client.track('order_paid', {}, { userId: 'alice' });
    const flushing = client.flush();
    await vi.advanceTimersByTimeAsync(1_000);
    await flushing;
    await vi.advanceTimersByTimeAsync(20_000);
    await timerSend(client, 'bob');
    expect(batches()).toHaveLength(5);
    expect(serverlessWarnings()).toHaveLength(0);
    await client.shutdown();
  });

  it('says nothing on a long-running server, where the timer is how events are sent', async () => {
    const { batches } = mockFetch();
    const client = init({ writeKey: WRITE_KEY });
    await timerSend(client, 'alice');
    await timerSend(client, 'bob');
    expect(batches()).toHaveLength(2);
    expect(serverlessWarnings()).toHaveLength(0);
    await client.shutdown();
  });

  it('never reports the warning to onError, which is for events lost', async () => {
    vi.stubEnv('AWS_LAMBDA_FUNCTION_NAME', 'checkout');
    mockFetch();
    const onError = vi.fn();
    const client = init({ writeKey: WRITE_KEY, onError });
    await timerSend(client, 'alice');
    await timerSend(client, 'bob');
    expect(serverlessWarnings()).toHaveLength(1);
    expect(onError).not.toHaveBeenCalled();
    await client.shutdown();
  });
});

describe('batching options', () => {
  // Batching is cost, so the options only go up from the defaults.
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('raises a batchSize below 100 to 100, and says how to send at once', async () => {
    vi.useFakeTimers();
    const { batches } = mockFetch();
    const client = init({ writeKey: WRITE_KEY, batchSize: 1 });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/batchSize 1 .*using 100.*flush\(\)/));

    client.track('order_paid', {}, { userId: 'alice' });
    client.track('order_paid', {}, { userId: 'bob' });
    await vi.advanceTimersByTimeAsync(0);
    expect(batches()).toHaveLength(0);
    await client.shutdown();
  });

  it('takes the interval in seconds, 10 to 60, and waits it out', async () => {
    vi.useFakeTimers();
    const { batches } = mockFetch();
    const client = init({ writeKey: WRITE_KEY, flushIntervalSeconds: 30 });
    client.track('order_paid', {}, { userId: 'alice' });

    await vi.advanceTimersByTimeAsync(29_000);
    expect(batches()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(batches()).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
    await client.shutdown();
  });

  it('clamps an interval outside 10–60 seconds and says so', async () => {
    mockFetch();
    const client = init({ writeKey: WRITE_KEY, flushIntervalSeconds: 1 });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/flushIntervalSeconds 1 .*using 10/));
    await client.shutdown();
  });

  it('says nothing about a flushIntervalMs key whose value is undefined', async () => {
    // Config spread with an unset environment variable must not warn on every cold start.
    mockFetch();
    const client = init({ writeKey: WRITE_KEY, flushIntervalMs: undefined } as NodeClientOptions);
    expect(warn).not.toHaveBeenCalled();
    await client.shutdown();
  });

  it('ignores the removed flushIntervalMs and names its replacement', async () => {
    mockFetch();
    const client = init({ writeKey: WRITE_KEY, flushIntervalMs: 1 } as NodeClientOptions);
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/flushIntervalMs .*flushIntervalSeconds/),
    );
    await client.shutdown();
  });
});

describe('defaultProperties', () => {
  it('stamps every track(), both forms, and never the person-properties carrier', async () => {
    const { batches } = mockFetch();
    const client = init({ writeKey: WRITE_KEY, defaultProperties: { service: 'billing' } });
    client.track('order_paid', { plan: 'pro' }, { userId: 'alice' });
    client.track(
      { eventName: 'invoice_sent', eventVersion: 2, properties: { amount: 5 } },
      { userId: 'bob' },
    );
    client.setPersonProperties({ set: { plan: 'pro' } }, { userId: 'alice' });
    await client.shutdown();

    const events = batches().flatMap((b) => b.events);
    expect(events.map((e) => e.properties)).toEqual([
      { service: 'billing', plan: 'pro' },
      { service: 'billing', amount: 5 },
      {},
    ]);
  });

  it('lets the event win a collision and logs it once', async () => {
    const { batches } = mockFetch();
    const client = init({ writeKey: WRITE_KEY, defaultProperties: { service: 'billing' } });
    client.track('order_paid', { service: 'checkout' }, { userId: 'alice' });
    client.track('order_paid', { service: 'checkout' }, { userId: 'bob' });
    await client.shutdown();

    const events = batches().flatMap((b) => b.events);
    expect(events.map((e) => e.properties.service)).toEqual(['checkout', 'checkout']);
    const collisions = error.mock.calls.filter(([m]) => String(m).includes('default property'));
    expect(collisions).toHaveLength(1);
  });

  it('sends no timezone and no page: a server is not the person’s device', async () => {
    const { batches } = mockFetch();
    const client = init({ writeKey: WRITE_KEY, defaultProperties: { service: 'billing' } });
    client.track('order_paid', {}, { userId: 'alice' });
    await client.shutdown();
    const [event] = batches()[0]!.events;
    expect(event).not.toHaveProperty('timezone');
    expect(event).not.toHaveProperty('page');
  });
});

describe('getExperiment', () => {
  const answers = () =>
    new Response(
      JSON.stringify({
        maxAgeSeconds: 3600,
        assignments: { cta: { status: 'active', variant: 'b', participating: true } },
      }),
      { status: 200 },
    );

  function serving(respond: () => Response | Promise<Response> = answers) {
    const calls: Call[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        if (url.endsWith('/v1/key')) return new Response('{"live":true}', { status: 200 });
        if (url.endsWith('/v1/assignments')) return respond();
        return new Response('{"accepted":1}', { status: 202 });
      }),
    );
    const assignments = () => calls.filter((c) => c.url.endsWith('/v1/assignments'));
    const events = () =>
      calls
        .filter((c) => c.url.endsWith('/v1/events'))
        .flatMap((c) => (JSON.parse(String(c.init.body)) as RawBatch).events);
    return { assignments, events };
  }

  it('records one exposure for a participant, and stamps nothing', async () => {
    const { assignments, events } = serving();
    const client = init({
      writeKey: WRITE_KEY,
      endpoint: 'https://in.test',
      assignEndpoint: 'https://assign.test',
    });
    await expect(client.getExperiment('cta', { userId: 'u1' })).resolves.toEqual({
      experiment: 'cta',
      status: 'active',
      variant: 'b',
      participating: true,
    });
    await client.getExperiment('cta', { userId: 'u1' });
    client.track('purchase', undefined, { userId: 'u1' });
    await client.flush();

    expect(assignments()).toHaveLength(1);
    const body = JSON.parse(String(assignments()[0]!.init.body));
    expect(body).toEqual({ userId: 'u1', experiments: ['cta'] });
    const entered = events().filter((e) => e.eventName === '$experiment_entered');
    expect(entered).toHaveLength(1);
    expect(entered[0]!.properties).toEqual({ experiment: 'cta', variant: 'b' });
    expect(events().find((e) => e.eventName === 'purchase')).not.toHaveProperty('experiments');
    await client.shutdown();
  });

  it('never rejects, and answers unavailable with no person or no network', async () => {
    const { assignments } = serving(() => {
      throw new Error('offline');
    });
    const client = init({ writeKey: WRITE_KEY, assignEndpoint: 'https://assign.test' });
    await expect(client.getExperiment('cta', {})).resolves.toMatchObject({ status: 'unavailable' });
    expect(assignments()).toHaveLength(0);
    await expect(client.getExperiment('cta', { userId: 'u1' })).resolves.toMatchObject({
      status: 'unavailable',
      variant: null,
    });
    expect(assignments()).toHaveLength(1);
    await client.shutdown();
  });

  it('under a test key, every call is a request and an exposure records once per variant', async () => {
    let variant = 'a';
    const { assignments, events } = serving(
      () =>
        new Response(
          JSON.stringify({
            maxAgeSeconds: 3600,
            assignments: { cta: { status: 'draft', variant, participating: true } },
          }),
          { status: 200 },
        ),
    );
    const client = init({ writeKey: 'togo_pkt_abc', assignEndpoint: 'https://assign.test' });
    await client.getExperiment('cta', { anonymousId: 'a1' });
    await client.getExperiment('cta', { anonymousId: 'a1' });
    variant = 'b';
    await client.getExperiment('cta', { anonymousId: 'a1' });
    await client.flush();
    expect(assignments()).toHaveLength(3);
    expect(events().filter((e) => e.eventName === '$experiment_entered')).toHaveLength(2);
    await client.shutdown();
  });

  it('caches per person, per maxAge, and a customer cannot send the exposure', async () => {
    const { assignments, events } = serving();
    const client = init({ writeKey: WRITE_KEY, assignEndpoint: 'https://assign.test' });
    await client.getExperiment('cta', { userId: 'u1' });
    await client.getExperiment('cta', { userId: 'u2' });
    expect(assignments()).toHaveLength(2);
    expect(
      client.track('$experiment_entered', { experiment: 'cta', variant: 'z' }, { userId: 'u1' }),
    ).toBeUndefined();
    await client.flush();
    expect(events().filter((e) => e.eventName === '$experiment_entered')).toHaveLength(2);
    await client.shutdown();
  });
});

// Reserved properties: the same rule as the browser SDK, from
// the same source (`../../browser/src/reserved.ts`).
describe('reserved $ property keys and the typed person properties', () => {
  const TEST_KEY = 'togo_pkt_0123456789abcdef0123456789abcdef';
  const reservedLogs = () =>
    error.mock.calls.map(([m]) => String(m)).filter((m) => m.includes('property_reserved'));
  beforeEach(() => resetReservedKeyLogs());

  it('drops a $ key from track() and defaultProperties under a live key, logs it, and still sends', async () => {
    const { batches } = mockFetch();
    const client = init({ writeKey: WRITE_KEY, defaultProperties: { $country: 'JP' } });
    expect(typeof client.track('x', { $os: 'y', plan: 'pro' }, { userId: 'alice' })).toBe('string');
    await client.shutdown();
    expect(batches()[0]!.events[0]!.properties).toEqual({ plan: 'pro' });
    expect(reservedLogs()).toHaveLength(2);
  });

  it('sends a $ key unchanged under a test key, and reports it there too', async () => {
    const { batches } = mockFetch();
    const codes: string[] = [];
    const client = init({ writeKey: TEST_KEY, onError: (e) => void codes.push(e.code) });
    client.track('x', { $os: 'y', plan: 'pro' }, { userId: 'alice' });
    client.setPersonProperties({ set: { $email: 'a@b.co' } }, { userId: 'alice' });
    await client.shutdown();
    const [event, profile] = batches().flatMap((b) => b.events);
    expect(event!.properties).toEqual({ $os: 'y', plan: 'pro' });
    expect(profile!.personProperties).toEqual({ set: { $email: 'a@b.co' } });
    expect(reservedLogs()).toHaveLength(2);
    expect(codes).toEqual(['property_reserved', 'person_property_reserved']);
  });

  // Names the SDK will not send: the browser SDK's rule, from the
  // same source.
  it('drops a property name the registry cannot hold under a live key, sends it under a test key, reports it under both', async () => {
    const bad = { ['p'.repeat(256)]: 1, 'Plan Type': 'pro' };
    for (const [writeKey, sent] of [
      [WRITE_KEY, { 'Plan Type': 'pro' }],
      [TEST_KEY, bad],
    ] as const) {
      resetReservedKeyLogs();
      const { batches } = mockFetch();
      const codes: string[] = [];
      const client = init({ writeKey, onError: (e) => void codes.push(e.code) });
      client.track('Plan Selected', bad, { userId: 'alice' });
      client.setPersonProperties({ set: { 'a\u0000b': 1 } }, { userId: 'alice' });
      await client.shutdown();
      expect(batches()[0]!.events[0]!.properties).toEqual(sent);
      expect(codes).toEqual(['property_name_invalid', 'person_property_name_invalid']);
    }
  });

  it('writes the typed email and name as $email and $name; null removes', async () => {
    const { batches } = mockFetch();
    const client = init({ writeKey: WRITE_KEY });
    client.setPersonProperties({ email: 'a@b.co', name: 'Ada' }, { userId: 'alice' });
    client.setPersonProperties({ name: null }, { userId: 'alice' });
    await client.shutdown();
    expect(
      batches()
        .flatMap((b) => b.events)
        .map((e) => e.personProperties),
    ).toEqual([{ set: { $email: 'a@b.co', $name: 'Ada' } }, { set: { $name: null } }]);
  });

  it('drops a hand-typed $ person key under a live key; nothing left sends nothing', async () => {
    const { batches } = mockFetch();
    const client = init({ writeKey: WRITE_KEY });
    expect(client.setPersonProperties({ set: { $email: 'a@b.co' } }, { userId: 'alice' })).toBe(
      undefined,
    );
    client.setPersonProperties({ set: { plan: 'pro' }, unset: ['$name'] }, { userId: 'alice' });
    await client.shutdown();
    expect(
      batches()
        .flatMap((b) => b.events)
        .map((e) => e.personProperties),
    ).toEqual([{ set: { plan: 'pro' }, unset: [] }]);
    expect(reservedLogs()).toHaveLength(2);
  });
});

// The same rule as the browser SDK, from the same source
// (`../../browser/src/limits.ts`): an over-long value is cut, never refused.
describe('an over-long property value', () => {
  const TEST_KEY = 'togo_pkt_0123456789abcdef0123456789abcdef';
  const long = 'x'.repeat(1500);

  it('is reported through onError with its property and the kept event, cut under a live key, and sent', async () => {
    const { batches } = mockFetch();
    const reported: [string, readonly string[], string | undefined][] = [];
    const client = init({
      writeKey: WRITE_KEY,
      onError: (e) => void reported.push([e.code, e.eventIds, e.property]),
    });
    const eventId = client.track('a', { url: long, plan: 'pro' }, { userId: 'alice' });
    const writeId = client.setPersonProperties({ set: { bio: long } }, { userId: 'alice' });
    await client.shutdown();
    const [event, write] = batches()[0]!.events;
    expect(event!.properties).toEqual({ url: long.slice(0, 1024), plan: 'pro' });
    expect(write!.personProperties).toEqual({ set: { bio: long.slice(0, 1024) } });
    // The id of the event that was kept, so it can be found in Live View.
    expect(reported).toEqual([
      ['envelope_property_value_too_long', [eventId], 'url'],
      ['envelope_property_value_too_long', [writeId], 'bio'],
    ]);
  });

  it('is sent whole under a test key, so the inspector shows the edge cut it', async () => {
    const { batches } = mockFetch();
    const codes: string[] = [];
    const client = init({ writeKey: TEST_KEY, onError: (e) => void codes.push(e.code) });
    client.track('a', { url: long }, { userId: 'alice' });
    await client.shutdown();
    expect(batches()[0]!.events[0]!.properties).toEqual({ url: long });
    expect(codes).toEqual(['envelope_property_value_too_long']);
  });

  it('reports the cut on the newest event a full queue kept, and the evicted oldest as queue_full', async () => {
    const { batches } = mockFetch();
    const reported: [string, readonly string[]][] = [];
    const client = init({
      writeKey: WRITE_KEY,
      maxQueueSize: 1,
      onError: (e) => void reported.push([e.code, e.eventIds]),
    });
    const a = client.track('a', {}, { userId: 'alice' });
    const b = client.track('b', { url: long }, { userId: 'alice' });
    await client.shutdown();
    expect(batches().flatMap((x) => x.events.map((e) => e.eventName))).toEqual(['b']);
    expect(reported).toEqual([
      ['envelope_property_value_too_long', [b]],
      ['queue_full', [a]],
    ]);
  });
});

// The same rule as the browser SDK, from the same source: past 256
// properties the first 256 in sort order are kept, and the event with them.
describe('more than 256 properties', () => {
  const TEST_KEY = 'togo_pkt_0123456789abcdef0123456789abcdef';
  const wide = (n: number) =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${String(i).padStart(3, '0')}`, i]));

  it('keeps the first 256 under a live key, keeps the event, and reports it with the kept id', async () => {
    const { batches } = mockFetch();
    const reported: [string, readonly string[], string | undefined][] = [];
    const client = init({
      writeKey: WRITE_KEY,
      onError: (e) => void reported.push([e.code, e.eventIds, e.property]),
    });
    const eventId = client.track('a', wide(300), { userId: 'alice' });
    const writeId = client.setPersonProperties(
      { email: 'a@b.co', set: wide(256), unset: Object.keys(wide(300)) },
      { userId: 'alice' },
    );
    await client.shutdown();
    const [event, write] = batches()[0]!.events;
    expect(Object.keys(event!.properties)).toEqual(Object.keys(wide(256)));
    // `$email` is counted with `set` and sorts first, so the last customer key goes.
    const set = write!.personProperties!.set!;
    expect(Object.keys(set)).toHaveLength(256);
    expect(set).toHaveProperty('$email', 'a@b.co');
    expect(set).not.toHaveProperty('p255');
    expect(write!.personProperties!.unset).toEqual(Object.keys(wide(256)));
    expect(reported).toEqual([
      ['envelope_properties_too_many', [eventId], undefined],
      ['envelope_properties_too_many', [writeId], undefined],
      ['envelope_properties_too_many', [writeId], undefined],
    ]);
  });

  it('sends all of them under a test key, so the edge drops the same keys where the inspector shows it', async () => {
    const { batches } = mockFetch();
    const codes: string[] = [];
    const client = init({ writeKey: TEST_KEY, onError: (e) => void codes.push(e.code) });
    client.track('a', wide(300), { userId: 'alice' });
    await client.shutdown();
    expect(Object.keys(batches()[0]!.events[0]!.properties)).toHaveLength(300);
    expect(codes).toEqual(['envelope_properties_too_many']);
  });

  it('reports the drop on the newest event a full queue kept', async () => {
    mockFetch();
    const codes: string[] = [];
    const client = init({
      writeKey: WRITE_KEY,
      maxQueueSize: 1,
      onError: (e) => void codes.push(e.code),
    });
    client.track('a', {}, { userId: 'alice' });
    client.track('b', wide(300), { userId: 'alice' });
    await client.shutdown();
    expect(codes).toEqual(['envelope_properties_too_many', 'queue_full']);
  });
});

describe('onError', () => {
  type Reported = { code: string; eventIds: readonly string[]; eventName?: string };
  let reported: Reported[];
  const onError = (e: Reported) => {
    reported.push({ code: e.code, eventIds: e.eventIds, eventName: e.eventName });
  };
  beforeEach(() => {
    reported = [];
  });

  it('reports each SDK-side drop with its code', async () => {
    mockFetch();
    const client = init({ writeKey: WRITE_KEY, onError });
    client.track('order_paid', {}, {});
    client.track(7 as unknown as string, {}, { userId: 'alice' });
    client.track('$pageview', {}, { userId: 'alice' });
    await client.shutdown();
    client.track('order_paid', {}, { userId: 'alice' });
    await client.flush();
    expect(reported.map((e) => [e.code, e.eventName])).toEqual([
      ['identity_missing', 'order_paid'],
      ['event_name_empty', undefined],
      ['event_name_reserved', '$pageview'],
      ['client_shutdown', 'order_paid'],
    ]);
  });

  it('drops an empty or over-long name alone, never failing the batch beside it', async () => {
    // code-review on PR #185: the edge refuses the WHOLE batch for one such name.
    const { batches } = mockFetch();
    const client = init({ writeKey: WRITE_KEY, onError });
    client.track('', {}, { userId: 'alice' });
    client.track('x'.repeat(256), {}, { userId: 'alice' });
    client.track('order_paid', {}, { userId: 'alice' });
    await client.shutdown();
    expect(reported.map((e) => e.code)).toEqual(['event_name_empty', 'event_name_too_long']);
    expect(batches().flatMap((b) => b.events.map((e) => e.eventName))).toEqual(['order_paid']);
  });

  it('evicts the oldest from a full queue and reports every id together at the next send', async () => {
    const { batches } = mockFetch();
    const client = init({ writeKey: WRITE_KEY, onError, maxQueueSize: 1 });
    const a = client.track('a', {}, { userId: 'alice' });
    const b = client.track('b', {}, { userId: 'alice' });
    client.track('c', {}, { userId: 'alice' });
    await client.shutdown();
    expect(reported).toEqual([{ code: 'queue_full', eventIds: [a, b], eventName: 'a' }]);
    expect(batches().flatMap((x) => x.events.map((e) => e.eventName))).toEqual(['c']);
  });

  it('drops an event over 256 KiB at track(), never sends it, and reports it', async () => {
    const { batches } = mockFetch();
    const client = init({ writeKey: WRITE_KEY, onError });
    const big = Object.fromEntries(
      // 256 properties at the 1,024-character value cap: legal by every field
      // cap, and over 256 KiB with the names around them.
      Array.from({ length: 256 }, (_, i) => [`p${i}`, 'x'.repeat(1_024)]),
    );
    const tooBig = client.track('report_exported', big, { userId: 'alice' });
    client.track('order_paid', {}, { userId: 'alice' });
    await client.shutdown();
    expect(tooBig).toBeUndefined();
    expect(reported.map((e) => [e.code, e.eventName])).toContainEqual([
      'event_too_large',
      'report_exported',
    ]);
    expect(batches().flatMap((x) => x.events.map((e) => e.eventName))).toEqual(['order_paid']);
  });

  it('reports a 401 with the ids of the queue it dropped', async () => {
    mockFetch([() => new Response('', { status: 401 })]);
    const client = init({ writeKey: WRITE_KEY, onError });
    const id = client.track('a', {}, { userId: 'alice' });
    await client.flush();
    expect(reported).toEqual([
      { code: 'write_key_rejected', eventIds: [id], eventName: undefined },
    ]);
  });

  it('reports a malformed key once, as write_key_invalid', async () => {
    mockFetch();
    const client = init({ writeKey: 'undefined', onError });
    client.track('a', {}, { userId: 'alice' });
    await client.shutdown();
    expect(reported.map((e) => e.code)).toEqual(['write_key_invalid']);
  });

  it('reports an edge rejection with its code, id and name', async () => {
    mockFetch([
      async () =>
        new Response(
          JSON.stringify({
            accepted: 0,
            rejected: [{ eventId: sent, reason: 'timestamp_too_old' }],
          }),
          { status: 202 },
        ),
    ]);
    const client = init({ writeKey: WRITE_KEY, onError });
    const sent = client.track('a', {}, { userId: 'alice' })!;
    await client.flush();
    expect(reported).toEqual([{ code: 'timestamp_too_old', eventIds: [sent], eventName: 'a' }]);
  });

  it('reports what shutdown() could not deliver, with the ids lost', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('unreachable');
      }),
    );
    const client = init({ writeKey: WRITE_KEY, onError });
    const id = client.track('a', {}, { userId: 'alice' });
    await client.shutdown();
    expect(reported).toEqual([
      { code: 'shutdown_flush_failed', eventIds: [id], eventName: undefined },
    ]);
  });

  it('flush() and shutdown() wait for an async onError to finish', async () => {
    // A serverless function returns after withFlush(); an error still being
    // delivered then would be lost with the instance.
    mockFetch();
    const delivered: string[] = [];
    const client = init({
      writeKey: WRITE_KEY,
      onError: async (e) => {
        await sleep(50);
        delivered.push(e.code);
      },
    });
    client.track('a', {}, {});
    await client.flush();
    expect(delivered).toEqual(['identity_missing']);
  });

  it('a callback that throws or rejects is logged; the client keeps working', async () => {
    const { batches } = mockFetch();
    let calls = 0;
    const client = init({
      writeKey: WRITE_KEY,
      onError: () => {
        calls += 1;
        if (calls === 1) throw new Error('down');
        return Promise.reject(new Error('still down'));
      },
    });
    client.track('a', {}, {});
    client.track('b', {}, {});
    client.track('c', {}, { userId: 'alice' });
    await client.shutdown();
    expect(calls).toBe(2);
    expect(batches().flatMap((b) => b.events.map((e) => e.eventName))).toEqual(['c']);
    expect(error).toHaveBeenCalledWith('[togo] onError threw: Error: down');
    expect(error).toHaveBeenCalledWith('[togo] onError threw: Error: still down');
  });

  it('is never called for a clean send, or inside the call that caused it', async () => {
    const { batches } = mockFetch();
    const client = init({ writeKey: WRITE_KEY, onError });
    client.track('a', {}, {});
    expect(reported).toEqual([]);
    client.track('b', {}, { userId: 'alice' });
    await client.shutdown();
    expect(reported.map((e) => e.code)).toEqual(['identity_missing']);
    expect(batches()).toHaveLength(1);
  });
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('retrying', () => {
  it('sends nothing around the backoff when new events reach the batch count, then drains on the timer', async () => {
    vi.useFakeTimers();
    const { batches } = mockFetch([() => new Response('', { status: 503 })]);
    const client = init({ writeKey: WRITE_KEY });
    // The positive half: with no backoff, reaching the batch count sends at once.
    for (let i = 0; i < 100; i += 1) client.track('a', {}, { userId: `u${i}` });
    await vi.advanceTimersByTimeAsync(0);
    expect(batches()).toHaveLength(1);
    // That send failed. A second batch-count of events inside the backoff sends nothing.
    for (let i = 0; i < 100; i += 1) client.track('b', {}, { userId: `u${i}` });
    await vi.advanceTimersByTimeAsync(0);
    expect(batches()).toHaveLength(1);
    // The one retry timer fires, and the first success drains the backlog.
    await vi.advanceTimersByTimeAsync(60_000);
    const delivered = batches()
      .slice(1)
      .flatMap((x) => x.events.map((e) => e.eventName));
    expect(delivered.filter((name) => name === 'a')).toHaveLength(100);
    expect(delivered.filter((name) => name === 'b')).toHaveLength(100);
    await client.shutdown();
  });
});

describe('the queue byte bound', () => {
  it('evicts the oldest past 32 MiB though the count is far under 10,000, reporting every id', async () => {
    const { batches } = mockFetch();
    const reported: { code: string; eventIds: readonly string[] }[] = [];
    const client = init({
      writeKey: WRITE_KEY,
      onError: (e) => void reported.push({ code: e.code, eventIds: e.eventIds }),
      // Nothing sends until shutdown(), so the queue holds every event.
      ...({
        [Symbol.for('togo.tuning')]: { batchSize: 100_000, flushIntervalMs: 3_600_000 },
      } as object),
    });
    // ~250 KiB each, under the event limit: 140 of them are ~35 MiB.
    const big = Object.fromEntries(
      Array.from({ length: 240 }, (_, i) => [`p${i}`, 'x'.repeat(1_024)]),
    );
    const ids = Array.from({ length: 140 }, (_, i) => client.track('a', big, { userId: `u${i}` })!);
    await client.shutdown();
    const full = reported.filter((e) => e.code === 'queue_full');
    expect(full).toHaveLength(1);
    const evicted = full[0]!.eventIds;
    // The OLDEST went, in order, and everything after them was sent.
    expect(evicted).toEqual(ids.slice(0, evicted.length));
    expect(evicted.length).toBeGreaterThan(0);
    const sent = batches().flatMap((b) => b.events.map((e) => e.eventId));
    expect(sent).toEqual(ids.slice(evicted.length));
    const sentBytes = batches().reduce((n, b) => n + JSON.stringify(b.events).length, 0);
    expect(sentBytes).toBeLessThanOrEqual(32 * 1024 * 1024 + 140 * 64);
  });
});
