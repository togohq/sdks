import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DefinedEvent } from './defined.js';
import type { TogoError } from './errors.js';
import type { ClientOptions, InternalClient } from './client.js';
import { init as initClient } from './index.js';

/**
 * These tests are about what the client does with the customer's own calls, so
 * autocapture's page views would only be noise in every assertion. Its own
 * tests, in `autocapture.test.ts`, turn it on.
 */
const init: typeof initClient = (options) => initClient({ autocapture: false, ...options });
import { resetReservedKeyLogs } from './reserved.js';
import { TUNING, type Tuning } from './tuning.js';

const TEST_KEY = 'pk_test_abc';
const LIVE_KEY = 'pk_live_abc';
const ENDPOINT = 'https://ingest.test';

/** Options with the harness-only batching knobs, which no caller's type admits. */
function tuned(options: ClientOptions, tuning: Tuning): ClientOptions {
  return Object.assign(options, { [TUNING]: tuning });
}

function defined(overrides: Partial<DefinedEvent> = {}): DefinedEvent {
  return {
    eventName: 'page_viewed',
    eventVersion: 1,
    properties: { path: '/pricing' },
    ...overrides,
  };
}

/**
 * A fetch double that answers both routes this SDK calls.
 *
 * `/v1/key` has to be answered explicitly rather than falling through to a
 * generic 200: `init()` fires it on every construction, so a double that only
 * knows about `/v1/events` leaves every test racing an unhandled request and
 * reading the credential check's response as an event response.
 */
function mockFetch(options: { key?: Response | Error; events?: Response | Error } = {}) {
  return vi.fn((url: string | URL, init?: RequestInit) => {
    const href = String(url);
    const spec = href.endsWith('/v1/key') ? options.key : options.events;
    if (spec instanceof Error) return Promise.reject(spec);
    if (spec) return Promise.resolve(spec.clone());
    void init;
    return Promise.resolve(
      href.endsWith('/v1/key')
        ? new Response(JSON.stringify({ live: true, class: 'public_client' }), { status: 200 })
        : new Response(JSON.stringify({ accepted: 1 }), { status: 202 }),
    );
  });
}

/** Every event the double received, across all batches, in order. */
function sentEvents(fetchMock: ReturnType<typeof mockFetch>) {
  return sentBatches(fetchMock).flatMap((b: { events: Record<string, unknown>[] }) => b.events);
}

/** Every POST body the double received, parsed, with nothing removed. */
function uploads(fetchMock: ReturnType<typeof mockFetch>) {
  return fetchMock.mock.calls
    .filter(([url]) => String(url).endsWith('/v1/events'))
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)));
}

/**
 * The POST bodies with `$session_started` taken out, and any body left empty
 * dropped: the suite is about the caller's own events, and the start event has
 * its own describe below, which reads `uploads()`.
 */
function sentBatches(fetchMock: ReturnType<typeof mockFetch>) {
  return uploads(fetchMock)
    .map((b: { events: Record<string, unknown>[] }) => ({
      ...b,
      events: b.events.filter((e) => e['eventName'] !== '$session_started'),
    }))
    .filter((b: { events: unknown[] }) => b.events.length > 0);
}

/** Every event as uploaded, the start events included, in order. */
function uploadedEvents(fetchMock: ReturnType<typeof mockFetch>) {
  return uploads(fetchMock).flatMap((b: { events: Record<string, unknown>[] }) => b.events);
}

/** Wipe the jsdom cookie jar between tests, so one test cannot seed the next. */
/**
 * The durable queue lives in `localStorage`, so it must be cleared between
 * tests too. Without this, a queue left by an earlier case is HYDRATED by the
 * next one and its events are interleaved — which shifts every index-based
 * assertion and reads as the implementation losing a field.
 */
function clearStorage() {
  localStorage.clear();
}

function clearCookies() {
  for (const pair of document.cookie.split(';')) {
    const name = pair.split('=')[0]?.trim();
    if (!name) continue;
    for (const domain of ['', '; Domain=.example.com', '; Domain=.shop.example.com']) {
      document.cookie = `${name}=; Path=/; Max-Age=0${domain}`;
    }
  }
}

/**
 * Make `document.cookie` behave like a blocked jar: accept writes, store
 * nothing. That is the shape that matters — a jar that THREW would be caught by
 * any try/catch, where one that silently discards is what produces a store the
 * SDK believes in and that holds nothing.
 */
function blockCookies() {
  const original = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie')!;
  Object.defineProperty(document, 'cookie', {
    configurable: true,
    get: () => '',
    set: () => {},
  });
  return {
    restore: () => {
      delete (document as unknown as Record<string, unknown>).cookie;
      Object.defineProperty(Document.prototype, 'cookie', original);
    },
  };
}

let fetchMock: ReturnType<typeof mockFetch>;

beforeEach(() => {
  clearCookies();
  clearStorage();
  fetchMock = mockFetch();
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('init', () => {
  it('returns synchronously without awaiting the credential check', async () => {
    // init() must be safe to call first thing at start-up: the landing pageview
    // carries the referrer and the campaign, and by the time a round trip
    // finished the visitor may have navigated. Asserted by tracking and
    // flushing before the credential response is allowed to resolve.
    let resolveKey: (r: Response) => void = () => {};
    fetchMock = vi.fn((url: string | URL) =>
      String(url).endsWith('/v1/key')
        ? new Promise<Response>((resolve) => {
            resolveKey = resolve;
          })
        : Promise.resolve(new Response(JSON.stringify({ accepted: 1 }), { status: 202 })),
    ) as unknown as ReturnType<typeof mockFetch>;
    vi.stubGlobal('fetch', fetchMock);

    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    client.track(defined());
    await client.flush();

    expect(sentBatches(fetchMock)).toHaveLength(1);
    resolveKey(new Response('{}', { status: 200 }));
  });

  it.each([
    ['sk_live_oops', /SECRET/],
    ['togo_ska_0123456789', /SECRET/],
    ['togo_skc_0123456789', /SECRET/],
    ['', /not a write key/],
    ['undefined', /not a write key/],
  ])(
    'returns an inert client for %j: one error, no request, no throw',
    async (writeKey, message) => {
      // A typo, an unsubstituted environment variable, or a secret key pasted
      // into a browser. A throw here would take the page down on every load.
      let client: ReturnType<typeof init> | undefined;
      expect(() => {
        client = init({ writeKey, endpoint: ENDPOINT });
      }).not.toThrow();
      expect(() => client!.track('Sign Up')).not.toThrow();
      await client!.flush();
      expect(console.error).toHaveBeenCalledTimes(1);
      expect(console.error).toHaveBeenCalledWith(expect.stringMatching(message));
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    'togo_pkt_0123456789abcdef012345',
    'togo_pkl_0123456789abcdef012345',
    'togo_pkl_0123456789abcdef',
    'pk_test_abc',
    'pk_live_abc',
  ])('accepts %s as a write key', async (writeKey) => {
    const client = init({ writeKey, endpoint: ENDPOINT });
    client.track('Sign Up');
    await client.flush();
    expect(console.error).not.toHaveBeenCalled();
    expect(sentBatches(fetchMock)).toHaveLength(1);
  });

  it('verifies the credential with a GET and the key in a header', async () => {
    init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    await vi.waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        `${ENDPOINT}/v1/key`,
        expect.objectContaining({ method: 'GET', headers: { 'X-Write-Key': TEST_KEY } }),
      ),
    );
  });
});

describe('a rejected write key', () => {
  const unauthorized = () => new Response(JSON.stringify({ live: false }), { status: 401 });

  it.each([TEST_KEY, LIVE_KEY])(
    'under %s: logs one error, stops capturing, and never throws',
    async (writeKey) => {
      // A revoked key must not be able to take down a checkout handler, and
      // every event under it would be refused anyway.
      const f = mockFetch({ key: unauthorized() });
      vi.stubGlobal('fetch', f);
      const client = init({ writeKey, endpoint: ENDPOINT });
      await vi.waitFor(() =>
        expect(console.error).toHaveBeenCalledWith(expect.stringContaining('401')),
      );

      expect(() => client.track('Sign Up')).not.toThrow();
      expect(() => client.track(defined())).not.toThrow();
      await client.flush();
      expect(f.mock.calls.filter(([url]) => String(url).endsWith('/v1/events'))).toHaveLength(0);
      expect(console.error).toHaveBeenCalledTimes(1);
    },
  );

  it('a key revoked mid-session disables the client at the first refused batch', async () => {
    const f = mockFetch({ events: unauthorized() });
    vi.stubGlobal('fetch', f);
    const client = init({ writeKey: LIVE_KEY, endpoint: ENDPOINT });
    client.track('Sign Up');
    await client.flush();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('401'));

    client.track('Sign Up');
    await client.flush();
    expect(f.mock.calls.filter(([url]) => String(url).endsWith('/v1/events'))).toHaveLength(1);
    expect(console.error).toHaveBeenCalledTimes(1);
  });

  it('keeps the queued events on the device when a 401 disables it, for the next page load', async () => {
    // A key minted seconds ago can 401 before it reaches the edge; erasing the
    // durable queue would turn that transient refusal into permanent loss.
    vi.stubGlobal('fetch', mockFetch({ events: unauthorized() }));
    const refused = init({ writeKey: LIVE_KEY, endpoint: ENDPOINT });
    refused.track('Sign Up', { attempt: 1 });
    await refused.flush();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('401'));
    (refused as InternalClient).stop();

    // The next page load, with the key now live, delivers it.
    const working = mockFetch();
    vi.stubGlobal('fetch', working);
    const next = init({ writeKey: LIVE_KEY, endpoint: ENDPOINT });
    await next.flush();
    expect(
      sentBatches(working)
        .flatMap((b) => b.events)
        .map((e) => e.eventName),
    ).toContain('Sign Up');
  });
});

describe('a credential check that cannot complete', () => {
  it('does not throw under pk_test_ on a 5xx', async () => {
    // The throw is for "your key is wrong". Turning a transient outage into a
    // crash on a developer's page teaches them to remove the SDK.
    vi.stubGlobal('fetch', mockFetch({ key: new Response('', { status: 503 }) }));
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    await vi.waitFor(() => expect(console.warn).toHaveBeenCalled());
    expect(() => client.track(defined())).not.toThrow();
  });

  it('does not throw under pk_test_ when the request itself fails', async () => {
    vi.stubGlobal('fetch', mockFetch({ key: new Error('offline') }));
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    await vi.waitFor(() => expect(console.warn).toHaveBeenCalled());
    expect(() => client.track(defined())).not.toThrow();
  });

  it('produces no unhandled rejection from a background flush either', async () => {
    // The rule is categorical: every not-awaited call gets a `.catch()`, however
    // sure you are the callee cannot reject. Three `void flush()` calls were
    // relying on flush() being written not to throw — which is exactly the
    // reasoning a handler in our own API shipped on before its own test caught
    // it as a non-zero EXIT CODE while every assertion passed.
    const onUnhandled = vi.fn();
    process.on('unhandledRejection', onUnhandled);
    try {
      // A store that throws on every access makes the internals fail in a way
      // flush() does not expect, which is the only honest way to test this.
      const original = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie')!;
      Object.defineProperty(document, 'cookie', {
        configurable: true,
        get: () => {
          throw new Error('jar exploded');
        },
        set: () => {
          throw new Error('jar exploded');
        },
      });
      try {
        const client = init(tuned({ writeKey: TEST_KEY, endpoint: ENDPOINT }, { batchSize: 1 }));
        client.track(defined());
        await new Promise((resolve) => setTimeout(resolve, 20));
      } finally {
        delete (document as unknown as Record<string, unknown>).cookie;
        Object.defineProperty(Document.prototype, 'cookie', original);
      }
      expect(onUnhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('produces no unhandled rejection', async () => {
    // `void somePromise` does not handle a rejection, and Node
    // terminates on an unhandled one — so a best-effort call that rejects takes
    // the whole host down. A handler in our own API shipped without a .catch()
    // and its own test caught it as a non-zero EXIT CODE while every assertion
    // passed, which is the other half of the lesson.
    const onUnhandled = vi.fn();
    process.on('unhandledRejection', onUnhandled);
    try {
      vi.stubGlobal('fetch', mockFetch({ key: new Error('offline') }));
      init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(onUnhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('the eventId each call returns', () => {
  // What a test run collects and hands to verify_tracking as eventIds:
  // it must be the id the event is sent under.
  it('is the id of the event it sent, for track(), identify() and setPersonProperties()', async () => {
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    const ids = [
      client.track('Sign Up', { plan: 'pro' }),
      client.track(defined()),
      client.identify('user_1'),
      client.setPersonProperties({ set: { plan: 'pro' } }),
    ];
    await client.flush();
    expect(ids.every((id) => typeof id === 'string')).toBe(true);
    expect(sentEvents(fetchMock).map((event) => event.eventId)).toEqual(ids);
  });

  it('is undefined when nothing is sent', async () => {
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    client.identify('user_1');
    expect(client.identify('user_1')).toBeUndefined();
    expect(client.setPersonProperties({})).toBeUndefined();
    expect(client.track('$pageview')).toBeUndefined();
    expect(client.track('')).toBeUndefined();
    client.setConsent('denied');
    expect(client.track('Sign Up')).toBeUndefined();
  });
});

describe('track', () => {
  it('sends the write key in a header, never in the body', async () => {
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    client.track(defined());
    await client.flush();

    const [, requestInit] = fetchMock.mock.calls.find(([url]) =>
      String(url).endsWith('/v1/events'),
    )!;
    expect((requestInit as RequestInit).headers).toMatchObject({ 'X-Write-Key': TEST_KEY });
    expect(String((requestInit as RequestInit).body)).not.toContain(TEST_KEY);
  });

  it('carries the definition versions the binding supplied', async () => {
    // The binding is what knows these. A hand-rolled payload would send an
    // event with no definition version attached, which is why the type refuses
    // one (call-sites.typecheck.ts).
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    client.track(defined({ eventVersion: 3 }));
    await client.flush();

    expect(sentBatches(fetchMock)[0].events[0]).toMatchObject({
      eventName: 'page_viewed',
      eventVersion: 3,
    });
  });

  it('stamps a unique eventId per event', async () => {
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    client.track(defined());
    client.track(defined({ eventName: 'signed_up' }));
    await client.flush();

    const [a, b] = sentBatches(fetchMock)[0].events;
    expect(a.eventId).not.toBe(b.eventId);
  });

  it('sends clientSentTs on the batch, stamped at flush and not at track', async () => {
    // This is the device clock at the moment of UPLOAD, and it is what lets the
    // server measure skew: event_time = clientEventTs + (receivedAt −
    // clientSentTs). Stamping it at track() time collapses the measurement.
    vi.useFakeTimers();
    try {
      const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
      client.track(defined());
      const trackedAt = new Date().toISOString();
      vi.advanceTimersByTime(3_000);
      await client.flush();

      const batch = sentBatches(fetchMock)[0];
      expect(batch.events[0].clientEventTs).toBe(trackedAt);
      expect(batch.clientSentTs).not.toBe(trackedAt);
    } finally {
      vi.useRealTimers();
    }
  });

  it('flushes automatically once 50 events are queued, without waiting out the interval', async () => {
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    // 48 + the session's `$session_started` is 49 queued.
    for (let i = 0; i < 48; i++) client.track(defined());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(uploads(fetchMock)).toHaveLength(0);
    client.track(defined());
    await vi.waitFor(() => expect(uploads(fetchMock)).toHaveLength(1));
    expect(uploadedEvents(fetchMock)).toHaveLength(50);
  });

  it('sends keepalive only when the body fits under the browser 64 KiB keepalive limit', async () => {
    // A browser refuses an over-size keepalive body as a network error, and the
    // retry carries the same body — so a large batch with keepalive never leaves.
    const keepalive = () =>
      fetchMock.mock.calls
        .filter(([url]) => String(url).endsWith('/v1/events'))
        .map(([, init]) => (init as RequestInit).keepalive);
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    client.track('small', { plan: 'pro' });
    await client.flush();
    const long = 'x'.repeat(1_000);
    for (let i = 0; i < 49; i++) client.track('large', { a: long, b: long });
    await client.flush();
    await vi.waitFor(() => expect(keepalive()).toEqual([true, false]));
  });

  it('ignores the removed batchSize and flushIntervalMs: an older caller still batches', async () => {
    // Batching is cost: every request is a Worker invocation and three Queue
    // operations whatever it carries, so an older caller's options are not obeyed.
    const client = init({
      writeKey: TEST_KEY,
      endpoint: ENDPOINT,
      batchSize: 1,
      flushIntervalMs: 0,
    } as ClientOptions);
    client.track(defined());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sentBatches(fetchMock)).toHaveLength(0);
  });
});

describe('identity', () => {
  it('reports an EXISTING stored id on a fresh page load, before any event', () => {
    // Lazy minting is about not WRITING before it is permitted; a read is not a
    // write. An earlier version returned only the in-memory handle, so on a
    // fresh load with a perfectly good cookie present both readers answered
    // `undefined` until something called track() — contradicting their own
    // JSDoc, and inconsistent with getSessionId(), which always read the store.
    const first = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    first.track(defined());
    const stored = { anon: first.getAnonymousId(), device: first.getDeviceId() };
    expect(stored.anon).toBeTruthy();

    const second = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    expect(second.getAnonymousId()).toBe(stored.anon);
    expect(second.getDeviceId()).toBe(stored.device);
  });

  it('still reports nothing when there is genuinely nothing stored', () => {
    // The paired negative. Without it, "reads the store" would hold against a
    // reader that minted on read — which is the behaviour principle 5 forbids.
    // Pending consent, because an ordinary init() now mints (the next test).
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'pending' });
    expect(client.getAnonymousId()).toBeUndefined();
    expect(document.cookie).not.toContain('togo.');
  });

  it('mints at init() when a write is permitted, and nothing before one is', () => {
    // Principle 5: identifiers are minted at the first moment storage is
    // permitted — at init() when consent is not required — and never "minted
    // now, persisted later", which is the version that writes to a device
    // before the banner is answered.
    const pending = init({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'pending' });
    expect(pending.getAnonymousId()).toBeUndefined();
    expect(pending.getDeviceId()).toBeUndefined();
    expect(document.cookie).not.toContain('togo.');
    (pending as unknown as { stop: () => void }).stop();

    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    expect(client.getAnonymousId()).toBeTruthy();
    expect(client.getDeviceId()).toBeTruthy();
    expect(document.cookie).toContain('togo.');
  });

  it('attaches userId only after identify, and drops it on reset', async () => {
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    client.track(defined());
    client.identify('user_9');
    client.track(defined());
    client.reset();
    client.track(defined());
    await client.flush();

    const events = sentEvents(fetchMock);
    expect(events.map((e) => [e.eventName, e.userId])).toEqual([
      ['page_viewed', undefined],
      ['$identify', 'user_9'],
      ['page_viewed', 'user_9'],
      ['page_viewed', undefined],
    ]);
  });

  describe('identify() remembers the user and links at once', () => {
    it('keeps the userId across a reload, so every event still carries it', async () => {
      const first = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
      first.identify('user_9');
      await first.flush();
      (first as unknown as { stop: () => void }).stop();

      // A second client on the same cookie jar is a page load.
      const reloaded = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
      reloaded.track(defined());
      await reloaded.flush();
      expect(sentEvents(fetchMock).at(-1)).toMatchObject({
        eventName: 'page_viewed',
        userId: 'user_9',
      });
    });

    it('sends one $identify for a new user, and nothing for the same user again', async () => {
      const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
      client.identify('user_9');
      client.identify('user_9');
      await client.flush();
      const reloaded = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
      reloaded.identify('user_9'); // the app re-identifying on every page load
      await reloaded.flush();

      const identifies = sentEvents(fetchMock).filter((e) => e.eventName === '$identify');
      expect(identifies).toHaveLength(1);
      expect(identifies[0]).toMatchObject({
        userId: 'user_9',
        anonymousId: client.getAnonymousId(),
        properties: {},
      });
    });

    it('resets first when a different user signs in, even after a reload', async () => {
      const bob = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
      bob.identify('bob');
      await bob.flush();
      const bobAnonymous = bob.getAnonymousId();

      const reloaded = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
      reloaded.identify('jane'); // Bob's logout forgot reset()
      await reloaded.flush();

      const jane = sentEvents(fetchMock).find((e) => e.userId === 'jane');
      expect(jane?.eventName).toBe('$identify');
      expect(jane?.anonymousId).not.toBe(bobAnonymous);
    });

    it('forgets the stored user on reset()', async () => {
      const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
      client.identify('user_9');
      client.reset();
      expect(document.cookie).not.toContain('togo.user_id');

      const reloaded = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
      reloaded.track(defined());
      await reloaded.flush();
      expect(sentEvents(fetchMock).at(-1)?.userId).toBeUndefined();
    });
  });

  it('sends a profile write on one $set_person_properties carrier, under the userId', async () => {
    // The carrier exists so a profile does not wait for the next track(): a
    // user who fills in a form and leaves would otherwise take it along.
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    client.identify('user_9');
    client.setPersonProperties({ set: { plan: 'pro' }, setOnce: { first_plan: 'free' } });
    await client.flush();

    const events = sentEvents(fetchMock).filter((e) => e.eventName !== '$identify');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      eventName: '$set_person_properties',
      userId: 'user_9',
      properties: {},
      personProperties: { set: { plan: 'pro' }, setOnce: { first_plan: 'free' } },
    });
  });

  it('sends a profile write before identify, under the anonymous id', async () => {
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    client.setPersonProperties({ set: { company_size: '11-50' } });
    await client.flush();

    const events = sentEvents(fetchMock);
    expect(events).toHaveLength(1);
    expect(events[0]!.eventName).toBe('$set_person_properties');
    expect(events[0]!.userId).toBeUndefined();
    expect(events[0]!.anonymousId).toBe(client.getAnonymousId());
  });

  it('sends nothing for an empty profile write', async () => {
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    client.setPersonProperties({ set: {}, unset: [] });
    client.track(defined());
    await client.flush();

    const events = sentEvents(fetchMock);
    expect(events).toHaveLength(1);
    expect(events[0]!.eventName).toBe('page_viewed');
    expect(events[0]!.personProperties).toBeUndefined();
  });

  it.each([TEST_KEY, LIVE_KEY])(
    'reports an over-long profile value under %s, as it does for an event property, and never throws',
    (writeKey) => {
      const client = init({ writeKey, endpoint: ENDPOINT });
      expect(() => client.setPersonProperties({ set: { bio: 'x'.repeat(1025) } })).not.toThrow();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('envelope_property_value_too_long'),
      );
    },
  );

  it('rotates anonymousId on reset and keeps deviceId', () => {
    // They diverge at exactly one event: logout. reset() rotates anonymousId so
    // the next anonymous stretch is not attributed to the person who just left,
    // and keeps deviceId so "this browser" stays answerable — which is what
    // distinguishes a shared device from a merge bug.
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    client.track(defined());
    const before = { anon: client.getAnonymousId(), device: client.getDeviceId() };
    expect(before.anon).toBeTruthy();

    client.reset();

    expect(client.getAnonymousId()).not.toBe(before.anon);
    expect(client.getAnonymousId()).toBeTruthy();
    expect(client.getDeviceId()).toBe(before.device);
  });

  it('persists both ids across a page load', () => {
    // The track() calls are load-bearing. An earlier version of this test read
    // the ids straight after init() and compared them across two clients —
    // which, once minting became lazy, compared `undefined` to `undefined` and
    // passed while testing nothing. Exactly the assertion shape this repository
    // has been bitten by.
    const first = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    first.track(defined());
    const ids = { anon: first.getAnonymousId(), device: first.getDeviceId() };
    expect(ids.anon).toBeTruthy();
    expect(ids.device).toBeTruthy();

    const second = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    second.track(defined());
    expect(second.getAnonymousId()).toBe(ids.anon);
    expect(second.getDeviceId()).toBe(ids.device);
  });

  it('survives a reset across a page load', () => {
    const first = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    first.track(defined());
    first.reset();
    const rotated = first.getAnonymousId();
    expect(rotated).toBeTruthy();

    const second = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    second.track(defined());
    expect(second.getAnonymousId()).toBe(rotated);
  });

  it('the readers never mint — reading writes nothing', () => {
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    client.track(defined());
    const before = document.cookie;
    client.getAnonymousId();
    client.getDeviceId();
    client.getSessionId();
    expect(document.cookie).toBe(before);
  });

  it('still mints ids, and throws nothing, when the jar refuses writes', () => {
    // Private browsing and a sandboxed iframe THROW on access rather than
    // returning undefined, and an analytics id is not worth an exception that
    // takes out the customer's page — one of the few places a silent fallback
    // is right, because the failure is expected in normal operation.
    const blocked = blockCookies();
    try {
      const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
      expect(() => {
        client.track(defined());
        client.reset();
      }).not.toThrow();
      expect(client.getAnonymousId()).toBeTruthy();
      expect(client.getDeviceId()).toBeTruthy();
    } finally {
      blocked.restore();
    }
  });

  it('agrees with itself within ONE page load when the jar refuses writes', () => {
    // The degraded behaviour is documented as a fresh id per page LOAD, and a
    // page load is the module's lifetime — so two init() calls on one page must
    // agree. Asserting they must DIFFER would have made one page load count as
    // several visitors: the exact inflation the cookie exists to avoid,
    // reintroduced by the fallback meant to avoid it.
    const blocked = blockCookies();
    try {
      const first = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
      first.track(defined());
      const second = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
      second.track(defined());

      expect(second.getAnonymousId()).toBe(first.getAnonymousId());
      expect(second.getDeviceId()).toBe(first.getDeviceId());
    } finally {
      blocked.restore();
    }
  });
});

describe('the response contract', () => {
  /** Stub a new double AND keep the handle, or the assertions read the old one. */
  function withEventResponse(spec: Response | Error) {
    const mock = mockFetch({ events: spec });
    vi.stubGlobal('fetch', mock);
    return mock;
  }

  it('retries a 500 with the SAME eventId rather than dropping the batch', async () => {
    // 500 specifically, not 503. The edge returns 500 on a failed enqueue
    // whenever the try/catch is missing or the platform errors above our code,
    // and `503`-only was the bug this rule replaces. The eventId has to be
    // identical or the retry is a duplicate the curation job cannot collapse.
    const mock = withEventResponse(new Response('', { status: 500 }));
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    client.track(defined());
    await client.flush();
    await client.flush();

    const batches = sentBatches(mock);
    expect(batches).toHaveLength(2);
    expect(batches[1].events[0].eventId).toBe(batches[0].events[0].eventId);
  });

  it('retries a 503 too', async () => {
    const mock = withEventResponse(new Response('', { status: 503 }));
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    client.track(defined());
    await client.flush();
    await client.flush();
    expect(sentBatches(mock)).toHaveLength(2);
  });

  it('does NOT retry a 400 — the request will fail identically forever', async () => {
    const mock = withEventResponse(new Response('', { status: 400 }));
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    client.track(defined());
    await client.flush();
    await client.flush();
    expect(sentBatches(mock)).toHaveLength(1);
  });

  it('does NOT retry a 202 — the paired positive for the two above', async () => {
    // Without this, "retries on 5xx" would also pass for an implementation that
    // retried everything, and "does not retry a 400" would pass for one that
    // retried nothing.
    const mock = withEventResponse(new Response(JSON.stringify({ accepted: 1 }), { status: 202 }));
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    client.track(defined());
    await client.flush();
    await client.flush();
    expect(sentBatches(mock)).toHaveLength(1);
  });

  it('re-queues events when the network fails rather than losing them', async () => {
    const failing = withEventResponse(new Error('offline'));
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    client.track(defined());
    await expect(client.flush()).resolves.toBeUndefined();
    expect(sentBatches(failing)).toHaveLength(1);

    // Then the network comes back and the event is delivered, which is the half
    // that proves the re-queue kept it rather than merely not throwing.
    const working = mockFetch();
    vi.stubGlobal('fetch', working);
    await client.flush();
    expect(sentBatches(working)).toHaveLength(1);
  });
});

describe('sessions, through the client', () => {
  // The manager has its own suite; these assert the WIRING — that the id
  // reaches the envelope, that init() does not start one, and that reset()
  // rotates it. Each of those is a place the behaviour can be correct and the
  // plumbing wrong.

  it('stamps a sessionId on the event', async () => {
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    client.track(defined());
    await client.flush();

    expect(sentBatches(fetchMock)[0].events[0].sessionId).toMatch(/\S/);
  });

  it('puts the same session on two events a minute apart', async () => {
    vi.useFakeTimers();
    try {
      const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
      client.track(defined());
      vi.advanceTimersByTime(60_000);
      client.track(defined());
      await client.flush();

      // Read across batches, not within one: advancing 60 s also fires the
      // 5-second flush interval, so the two events arrive in separate uploads.
      // That is correct behaviour and it is why the first version of this test
      // read `undefined` — the session spans batches, which is the point.
      const [a, b] = sentEvents(fetchMock);
      expect(b!.sessionId).toBe(a!.sessionId);
    } finally {
      vi.useRealTimers();
    }
  });

  it('starts no session at init() — only the first track() does', async () => {
    // Conformance item 15's client half. Nothing is written and getSessionId()
    // reports nothing, so a page that is prerendered and never seen leaves no
    // trace at all.
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    expect(client.getSessionId()).toBeUndefined();
    expect(document.cookie).not.toContain('togo.session');

    client.track(defined());
    expect(client.getSessionId()).toBeTruthy();
  });

  it('omits sessionId entirely when sessions are disabled', async () => {
    // Not null, not an empty string: ABSENT. The read path excludes a NULL from
    // session metrics, and a sentinel would become a bucket holding every
    // sessionless event in the project.
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT, sessionTimeoutSeconds: 0 });
    client.track(defined());
    await client.flush();

    const event = sentBatches(fetchMock)[0].events[0];
    expect('sessionId' in event).toBe(false);
  });

  it('still disables sessions for the deprecated sessionTimeoutMs: 0, end to end', async () => {
    // The one deprecated path whose loss is silent: if init() stopped passing
    // it through, a customer's disabled sessions would turn back on. The
    // session manager's own test cannot see that; this one can.
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT, sessionTimeoutMs: 0 });
    client.track(defined());
    await client.flush();

    const [batch] = sentBatches(fetchMock);
    expect('sessionId' in batch.events[0]).toBe(false);
    expect(batch.sessionIdMode).toBe('disabled');
  });

  it('sends appVersion and appBuild once per batch as app, and no app when neither is given', async () => {
    // The server writes them to context.app_version and
    // app_build, read as $app_version and $app_build.
    const client = init({
      writeKey: TEST_KEY,
      endpoint: ENDPOINT,
      appVersion: '2.4.0',
      appBuild: '412',
    });
    client.track(defined());
    client.track(defined());
    await client.flush();
    const [batch] = sentBatches(fetchMock);
    expect(batch.app).toEqual({ version: '2.4.0', build: '412' });
    for (const event of batch.events) expect(event).not.toHaveProperty('app');

    fetchMock.mockClear();
    const plain = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    plain.track(defined());
    await plain.flush();
    expect(sentBatches(fetchMock)[0]).not.toHaveProperty('app');
  });

  it('reset() rotates the session as well as the anonymous id', async () => {
    // One call, three keys — and the deviceId is the one that stays.
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    client.track(defined());
    const before = {
      session: client.getSessionId(),
      anon: client.getAnonymousId(),
      device: client.getDeviceId(),
    };

    client.reset();
    client.track(defined());

    expect(client.getSessionId()).not.toBe(before.session);
    expect(client.getAnonymousId()).not.toBe(before.anon);
    expect(client.getDeviceId()).toBe(before.device);
  });

  it('getSessionId() does not mint — a form submission must not write', async () => {
    // A getter that minted would start a session just by reading the id for a form.
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    const before = document.cookie;
    expect(client.getSessionId()).toBeUndefined();
    expect(document.cookie).toBe(before);
  });
});

describe('$session_started', () => {
  const startsOf = (events: Record<string, unknown>[]) =>
    events.filter((e) => e['eventName'] === '$session_started');

  it('precedes the event that opened the session, with its time, session and page', async () => {
    history.pushState(null, '', '/pricing?utm_source=newsletter');
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    client.track('checkout_started', { plan: 'pro' });
    await client.flush();

    const events = uploadedEvents(fetchMock);
    expect(events.map((e) => e['eventName'])).toEqual(['$session_started', 'checkout_started']);
    const [start, cause] = events as [Record<string, unknown>, Record<string, unknown>];
    expect(start['sessionId']).toBeTruthy();
    expect(start['sessionId']).toBe(cause['sessionId']);
    expect(start['clientEventTs']).toBe(cause['clientEventTs']);
    expect(start['page']).toEqual(cause['page']);
    expect(start['timezone']).toBe(cause['timezone']);
    expect(start['anonymousId']).toBe(cause['anonymousId']);
    expect(start['deviceId']).toBe(cause['deviceId']);
    // Its own event, carrying no properties and none of the caller's defaults.
    expect(start['eventId']).not.toBe(cause['eventId']);
    expect(start['properties']).toEqual({});
  });

  it('starts one session for the first of several events, and none for the rest', async () => {
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    client.track('a');
    client.track('b');
    client.track('c');
    await client.flush();

    const events = uploadedEvents(fetchMock);
    expect(events.map((e) => e['eventName'])).toEqual(['$session_started', 'a', 'b', 'c']);
  });

  it('sends none when a session continues, and one each past the timeout and past reset()', async () => {
    vi.useFakeTimers();
    try {
      const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
      client.track('first');
      vi.advanceTimersByTime(60_000);
      client.track('second'); // One minute later: still the session.
      vi.advanceTimersByTime(31 * 60_000);
      client.track('after_timeout');
      client.reset();
      client.track('after_reset');
      await client.flush();

      const events = uploadedEvents(fetchMock);
      expect(events.map((e) => e['eventName'])).toEqual([
        '$session_started',
        'first',
        'second',
        '$session_started',
        'after_timeout',
        '$session_started',
        'after_reset',
      ]);
      const starts = startsOf(events);
      expect(new Set(starts.map((e) => e['sessionId'])).size).toBe(3);
      // Each start joins the session of the event right after it.
      for (const [index, event] of events.entries()) {
        if (event['eventName'] === '$session_started') {
          expect(event['sessionId']).toBe(events[index + 1]!['sessionId']);
        }
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends none when sessions are disabled', async () => {
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT, sessionTimeoutSeconds: 0 });
    client.track('first');
    await client.flush();
    expect(uploadedEvents(fetchMock).map((e) => e['eventName'])).toEqual(['first']);
  });

  it('sends none on a prerendered page, and one on the first event after it is seen', async () => {
    const doc = document as Document & { prerendering?: boolean };
    Object.defineProperty(doc, 'prerendering', { configurable: true, value: true });
    try {
      const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
      client.track('while_prerendered');
      expect(client.getSessionId()).toBeUndefined();
      Object.defineProperty(doc, 'prerendering', { configurable: true, value: false });
      client.track('once_seen');
      await client.flush();

      expect(uploadedEvents(fetchMock).map((e) => e['eventName'])).toEqual([
        'while_prerendered',
        '$session_started',
        'once_seen',
      ]);
    } finally {
      delete (doc as unknown as Record<string, unknown>)['prerendering'];
    }
  });

  it('a session opened by identify() still records where it began', async () => {
    history.pushState(null, '', '/account');
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    client.identify('user_1');
    await client.flush();

    const [start, identify] = uploadedEvents(fetchMock) as [
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(identify['eventName']).toBe('$identify');
    expect(identify['page']).toBeUndefined();
    expect(start['eventName']).toBe('$session_started');
    expect((start['page'] as { path: string }).path).toBe('/account');
    expect(start['userId']).toBe('user_1');
  });

  it('survives an offline flush in order, through the durable queue', async () => {
    fetchMock = mockFetch({ events: new Error('offline') });
    vi.stubGlobal('fetch', fetchMock);
    vi.useFakeTimers();
    try {
      const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
      client.track('offline_event');
      await client.flush();

      vi.useRealTimers();
      fetchMock = mockFetch();
      vi.stubGlobal('fetch', fetchMock);
      await client.flush();
      await vi.waitFor(() =>
        expect(uploadedEvents(fetchMock).map((e) => e['eventName'])).toEqual([
          '$session_started',
          'offline_event',
        ]),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('a customer cannot send one, under either key class', async () => {
    for (const writeKey of [TEST_KEY, LIVE_KEY]) {
      const client = init({ writeKey, endpoint: ENDPOINT });
      expect(client.track('$session_started', { fake: true })).toBeUndefined();
      await client.flush();
      expect(uploadedEvents(fetchMock)).toEqual([]);
      client.reset();
    }
  });

  it('ignores init({ sessionId }): the SDK mints the id and sends the start event', async () => {
    const client = init({
      writeKey: TEST_KEY,
      endpoint: ENDPOINT,
      sessionId: 'x',
    } as unknown as ClientOptions);
    client.track('first');
    await client.flush();

    const [start, first] = uploadedEvents(fetchMock) as [
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(start['eventName']).toBe('$session_started');
    expect(first['sessionId']).toBe(start['sessionId']);
    expect(first['sessionId']).not.toBe('x');
    expect(uploads(fetchMock)[0].sessionIdMode).toBe('sdk');
  });
});

describe('the durable queue, through the client', () => {
  it('delivers events queued while offline once the network returns', async () => {
    // The rule-9 carve-out, end to end. The positive half is load-bearing: "it
    // did not throw" would hold against an SDK that silently dropped the batch.
    const offline = mockFetch({ events: new Error('offline') });
    vi.stubGlobal('fetch', offline);
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    client.track(defined({ eventName: 'while_offline' }));
    await client.flush();
    expect(sentEvents(offline)).toHaveLength(1); // attempted

    const online = mockFetch();
    vi.stubGlobal('fetch', online);
    await client.flush();

    expect(sentEvents(online).map((e) => e.eventName)).toEqual(['while_offline']);
  });

  it('survives a reload and delivers on the next page load', async () => {
    const offline = mockFetch({ events: new Error('offline') });
    vi.stubGlobal('fetch', offline);
    const first = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    first.track(defined({ eventName: 'before_reload' }));
    await first.flush();
    first.stop?.();

    // A new client stands in for a new page load.
    const online = mockFetch();
    vi.stubGlobal('fetch', online);
    const second = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    await second.flush();

    expect(sentEvents(online).map((e) => e.eventName)).toEqual(['before_reload']);
  });

  it('stamps clientSentTs at the SUCCESSFUL attempt, not the first', async () => {
    // Skew correction is `eventTime = clientEventTs + (receivedAt −
    // clientSentTs)`. A retry carrying the first attempt's reading would
    // mis-correct every event in it by however long the client spent waiting,
    // which is exactly the error the four-timestamp scheme exists to remove.
    // `setSystemTime` rather than `advanceTimersByTime`: advancing would FIRE
    // the scheduled retry, and that in-flight flush takes the events — so the
    // explicit flush below would find an empty queue and assert nothing. What
    // this test needs is a moved wall clock, not elapsed timers.
    vi.useFakeTimers();
    try {
      const failing = mockFetch({ events: new Response('', { status: 503 }) });
      vi.stubGlobal('fetch', failing);
      const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
      client.track(defined());
      await client.flush();
      const firstAttempt = String(sentBatches(failing)[0]!.clientSentTs);

      vi.setSystemTime(Date.now() + 120_000);
      const working = mockFetch();
      vi.stubGlobal('fetch', working);
      await client.flush();

      const delivered = String(sentBatches(working)[0]!.clientSentTs);
      expect(delivered).not.toBe(firstAttempt);
      expect(Date.parse(delivered)).toBeGreaterThan(Date.parse(firstAttempt) + 100_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('backs off per Retry-After on a 429', async () => {
    vi.useFakeTimers();
    try {
      const limited = mockFetch({
        events: new Response('', { status: 429, headers: { 'Retry-After': '30' } }),
      });
      vi.stubGlobal('fetch', limited);
      const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
      client.track(defined());
      await client.flush();
      expect(sentBatches(limited)).toHaveLength(1);

      // Nothing before the server said so.
      await vi.advanceTimersByTimeAsync(20_000);
      expect(sentBatches(limited)).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(15_000);
      expect(sentBatches(limited).length).toBeGreaterThan(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the batch across a 429 rather than dropping it', async () => {
    const limited = mockFetch({ events: new Response('', { status: 429 }) });
    vi.stubGlobal('fetch', limited);
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    client.track(defined({ eventName: 'rate_limited' }));
    await client.flush();

    const working = mockFetch();
    vi.stubGlobal('fetch', working);
    await client.flush();
    expect(sentEvents(working).map((e) => e.eventName)).toEqual(['rate_limited']);
  });

  it('blames the payload, not the SDK, on a 413', async () => {
    // The earlier version told the customer a 413 was "a bug in
    // @togohq/sdk-browser", which sends somebody to file an issue against the SDK
    // for an event they can fix in a line.
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', mockFetch({ events: new Response('', { status: 413 }) }));
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    client.track(defined());
    await client.flush();

    expect(error).toHaveBeenCalledWith(expect.stringContaining('too large'));
    expect(error).not.toHaveBeenCalledWith(expect.stringContaining('bug in @togohq/sdk-browser'));
  });

  it('still blames the SDK on a 400, which IS ours', async () => {
    // The paired positive for the message split: a 400 means the envelope was
    // unreadable, and that is this SDK's fault.
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', mockFetch({ events: new Response('', { status: 400 }) }));
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    client.track(defined());
    await client.flush();

    expect(error).toHaveBeenCalledWith(expect.stringContaining('bug in @togohq/sdk-browser'));
  });

  it('drops a 4xx batch loudly instead of retrying forever', async () => {
    // A 400 is deterministic: retrying would fail identically forever, and the
    // events would crowd out ones that can still land. It is a bug in the SDK
    // rather than in the caller, so it is logged as an error under either key
    // class.
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', mockFetch({ events: new Response('', { status: 400 }) }));
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    client.track(defined());
    await client.flush();

    expect(error).toHaveBeenCalledWith(expect.stringContaining('bug in @togohq/sdk-browser'));

    const working = mockFetch();
    vi.stubGlobal('fetch', working);
    await client.flush();
    expect(sentEvents(working)).toHaveLength(0);
  });

  it.each([TEST_KEY, LIVE_KEY])('surfaces rejected[] as an error under %s', async (writeKey) => {
    // These events are GONE — no quarantine, no retry recovers them — so this
    // array is the only notice anyone ever gets.
    vi.stubGlobal(
      'fetch',
      mockFetch({
        events: new Response(
          JSON.stringify({
            accepted: 0,
            rejected: [{ eventId: 'abc', reason: 'timestamp_too_far_future' }],
          }),
          { status: 202 },
        ),
      }),
    );
    const client = init({ writeKey, endpoint: ENDPOINT });
    client.track(defined());
    await client.flush();

    await vi.waitFor(() =>
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('timestamp_too_far_future'),
      ),
    );
  });

  it('drains a backlog larger than one batch in one go', async () => {
    // Built offline so the whole backlog is genuinely queued, then flushed
    // once. Without the chained reschedule a single flush would send one batch
    // and leave the rest waiting out the interval, which is what makes a
    // reconnect after a long offline stretch take minutes to catch up.
    vi.stubGlobal('fetch', mockFetch({ events: new Error('offline') }));
    const client = init(tuned({ writeKey: TEST_KEY, endpoint: ENDPOINT }, { batchSize: 2 }));
    for (let i = 0; i < 5; i++) client.track(defined({ eventName: `e${i}` }));
    await client.flush();

    const working = mockFetch();
    vi.stubGlobal('fetch', working);
    await client.flush();

    await vi.waitFor(() => expect(sentEvents(working)).toHaveLength(5));
    expect(sentBatches(working).length).toBeGreaterThan(1);
  });
});

describe('track(name, properties)', () => {
  it('sends a name exactly as given, with its properties, and no definition versions', async () => {
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    client.track('Sign Up', { plan: 'pro', count: 3 });
    client.track('checkout_started');
    await client.flush();

    const [signUp, checkout] = sentBatches(fetchMock)[0].events;
    expect(signUp).toMatchObject({ eventName: 'Sign Up', properties: { plan: 'pro', count: 3 } });
    expect(signUp.eventVersion).toBeUndefined();
    expect(checkout).toMatchObject({ eventName: 'checkout_started', properties: {} });
  });

  it('warns about nothing — an undefined name is the normal path now', async () => {
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    vi.mocked(console.warn).mockClear();
    vi.mocked(console.error).mockClear();
    client.track('Sign Up');
    expect(console.warn).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

  // `pk_test_` is not a test key to the server: only `togo_pkt_` is.
  it.each([TEST_KEY, LIVE_KEY, 'togo_pkl_0123456789abcdefghijkl'])(
    'refuses a reserved $ name under the live key %s: logs, sends nothing, never throws',
    async (writeKey) => {
      const fetchMock = mockFetch();
      vi.stubGlobal('fetch', fetchMock);
      const client = init({ writeKey, endpoint: ENDPOINT });
      for (const name of ['$identify', '$pageview', '$']) {
        expect(() => client.track(name)).not.toThrow();
      }
      expect(() => client.track(defined({ eventName: '$identify' }))).not.toThrow();
      await client.flush();
      expect(
        fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/v1/events')),
      ).toHaveLength(0);
      expect(
        vi.mocked(console.error).mock.calls.filter(([m]) => String(m).includes('reserved')),
      ).toHaveLength(4);
    },
  );

  it('drops a reserved event the SDK sends under a test key too: it would be counted, not refused', async () => {
    // The edge ACCEPTS `$session_started`, so unlike `$pageview` a forwarded
    // copy would not come back as an `event_name_reserved` diagnostic.
    const fetchMock = mockFetch();
    vi.stubGlobal('fetch', fetchMock);
    const client = init({ writeKey: 'togo_pkt_0123456789abcdefghijkl', endpoint: ENDPOINT });
    expect(() => client.track('$session_started')).not.toThrow();
    await client.flush();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/v1/events'))).toHaveLength(
      0,
    );
  });

  it('logs no reserved-name error from a disabled client, which has already said why', async () => {
    const client = init({ writeKey: 'not_a_key', endpoint: ENDPOINT });
    vi.mocked(console.error).mockClear();
    expect(client.track('$pageview')).toBeUndefined();
    expect(
      vi.mocked(console.error).mock.calls.filter(([m]) => String(m).includes('reserved')),
    ).toHaveLength(0);
  });

  it('sends a reserved $ name under a test key, so verify_tracking reports the refusal', async () => {
    // Dropped here, the event would only be missing from verify_tracking, with
    // no id to check. Sent, the edge refuses it as `event_name_reserved` and the
    // inspector shows it with its fix.
    const fetchMock = mockFetch();
    vi.stubGlobal('fetch', fetchMock);
    const client = init({ writeKey: 'togo_pkt_0123456789abcdefghijkl', endpoint: ENDPOINT });
    const id = client.track('$pageview');
    expect(typeof id).toBe('string');
    // Our own control names are dropped under a test key too: the edge would
    // accept `$identify` as an identity claim rather than refuse it.
    expect(client.track('$identify')).toBeUndefined();
    expect(client.track(defined({ eventName: '$set_person_properties' }))).toBeUndefined();
    await client.flush();
    const sent = sentEvents(fetchMock);
    expect(sent.map((e) => e.eventName)).toEqual(['$pageview']);
    expect(sent[0].eventId).toBe(id);
    const logged = vi
      .mocked(console.error)
      .mock.calls.map(([m]) => String(m))
      .filter((m) => m.includes('reserved'));
    expect(logged).toHaveLength(3);
    expect(logged[0]).toMatch(/verify_tracking/);
    expect(logged[0]).toMatch(/without the "\$"/);
  });

  it('refuses an empty or over-long name per event, so the rest of the batch still sends', async () => {
    // The edge's schema bounds eventName to 1–255 characters, and a schema
    // failure is a 400 for the WHOLE batch.
    const client = init({ writeKey: LIVE_KEY, endpoint: ENDPOINT });
    expect(() => client.track('x'.repeat(256))).not.toThrow();
    expect(() => client.track('')).not.toThrow();
    expect(() => client.track(undefined as unknown as string)).not.toThrow();
    client.track('x'.repeat(255));
    client.track('Sign Up');
    await client.flush();
    expect(sentBatches(fetchMock)[0].events.map((e: { eventName: string }) => e.eventName)).toEqual(
      ['x'.repeat(255), 'Sign Up'],
    );
    expect(
      vi.mocked(console.error).mock.calls.filter(([m]) => String(m).includes('1 to 255')),
    ).toHaveLength(3);
  });

  it('still sends its own $identify — the reservation binds callers, not the SDK', async () => {
    const fetchMock = mockFetch();
    vi.stubGlobal('fetch', fetchMock);
    const client = init({ writeKey: LIVE_KEY, endpoint: ENDPOINT });
    client.identify('user-1');
    await client.flush();
    const sent = fetchMock.mock.calls
      .filter(([url]) => String(url).endsWith('/v1/events'))
      .flatMap(
        ([, i]) =>
          (JSON.parse(String((i as RequestInit).body)) as { events: { eventName: string }[] })
            .events,
      );
    expect(sent.map((e) => e.eventName)).toContain('$identify');
  });
});

// A customer's `$` property key is
// reserved. `togo_pkl_`/`pk_test_` are live keys to the server; only
// `togo_pkt_` is a test key.
describe('reserved $ property keys and the typed person properties', () => {
  const SERVER_TEST_KEY = 'togo_pkt_0123456789abcdefghijkl';
  const reservedLogs = () =>
    vi
      .mocked(console.error)
      .mock.calls.map(([m]) => String(m))
      .filter((m) => m.includes('property_reserved'));
  beforeEach(() => resetReservedKeyLogs());

  it('drops a $ key from track() under a live key, logs it, and still sends the event', async () => {
    const client = init({ writeKey: LIVE_KEY, endpoint: ENDPOINT });
    expect(typeof client.track('x', { $os: 'y', plan: 'pro' })).toBe('string');
    client.track(defined({ properties: { $os: 'y', path: '/' } }));
    await client.flush();
    const [plain, bound] = sentEvents(fetchMock);
    expect(plain.properties).toEqual({ plan: 'pro' });
    expect(bound.properties).toEqual({ path: '/' });
    // Once per key: the second `$os` is dropped without a second line.
    expect(reservedLogs()).toHaveLength(1);
    // The wording is the point of the line (check-size.mjs, 22 KB): it says
    // nothing was sent and why, and names the code verify_tracking explains.
    expect(reservedLogs()[0]).toContain(
      '"$os" was not sent: names starting with "$" are reserved for Togo (property_reserved).',
    );
  });

  it('sends a $ key unchanged under a test key, and reports it there too', async () => {
    const errors: TogoError[] = [];
    const client = init({
      writeKey: SERVER_TEST_KEY,
      endpoint: ENDPOINT,
      onError: (error) => void errors.push(error),
    });
    client.track('x', { $os: 'y', plan: 'pro' });
    await client.flush();
    expect(sentEvents(fetchMock)[0].properties).toEqual({ $os: 'y', plan: 'pro' });
    expect(reservedLogs()).toEqual([
      '[togo] "$os" is sent for verify_tracking to report: names starting with "$" are reserved for Togo (property_reserved).',
    ]);
    expect(errors.map((e) => [e.code, e.eventName])).toEqual([['property_reserved', 'x']]);
  });

  it('drops a $ key in defaultProperties under a live key, logging it once, not on every event', async () => {
    const live = init({
      writeKey: LIVE_KEY,
      endpoint: ENDPOINT,
      defaultProperties: { $country: 'JP', service: 'web' },
    });
    live.track('a');
    live.track('b');
    await live.flush();
    expect(sentEvents(fetchMock).map((e) => e.properties)).toEqual([
      { service: 'web' },
      { service: 'web' },
    ]);
    expect(reservedLogs()).toHaveLength(1);
  });

  it('writes the typed email and name as $email and $name in set', async () => {
    const client = init({ writeKey: LIVE_KEY, endpoint: ENDPOINT });
    client.setPersonProperties({ email: 'a@b.co', name: 'Ada', set: { plan: 'pro' } });
    client.setPersonProperties({ email: null });
    await client.flush();
    const [first, second] = sentEvents(fetchMock).map((e) => e.personProperties);
    expect(first).toEqual({ set: { plan: 'pro', $email: 'a@b.co', $name: 'Ada' } });
    // `null` in `set` removes the key on the server.
    expect(second).toEqual({ set: { $email: null } });
    expect(reservedLogs()).toHaveLength(0);
  });

  it('drops a hand-typed $ person key under a live key, from set, setOnce and unset', async () => {
    const client = init({ writeKey: LIVE_KEY, endpoint: ENDPOINT });
    client.setPersonProperties({
      set: { $email: 'a@b.co', plan: 'pro' },
      setOnce: { $first: 'x' },
      unset: ['$name', 'old'],
    });
    // Nothing left after the drop is an empty call, which sends nothing.
    expect(client.setPersonProperties({ set: { $email: 'a@b.co' } })).toBeUndefined();
    await client.flush();
    const sent = sentEvents(fetchMock);
    expect(sent).toHaveLength(1);
    expect(sent[0].personProperties).toEqual({ set: { plan: 'pro' }, setOnce: {}, unset: ['old'] });
    // $email, $first and $name, each once — the second $email call adds no line.
    expect(reservedLogs()).toHaveLength(3);
    // No advice that is wrong for a profile key: the code carries the fix.
    expect(reservedLogs()[0]).toBe(
      '[togo] "$email" was not sent: names starting with "$" are reserved for Togo (person_property_reserved).',
    );
  });

  it('sends a hand-typed $ person key under a test key, for person_property_reserved', async () => {
    const client = init({ writeKey: SERVER_TEST_KEY, endpoint: ENDPOINT });
    client.setPersonProperties({ set: { $email: 'a@b.co' } });
    await client.flush();
    expect(sentEvents(fetchMock)[0].personProperties).toEqual({ set: { $email: 'a@b.co' } });
  });

  // A name the registry cannot hold
  // would be stored and never be queryable, so it is reported under every key.
  const LONG = 'p'.repeat(256);
  const BAD = { [LONG]: 1, 'tab\there': 2, 'ada@customer.io': 3, '': 4, 'Plan Type': 'pro' };
  const invalidLogs = () =>
    vi
      .mocked(console.error)
      .mock.calls.map(([m]) => String(m))
      .filter((m) => m.includes('_name_invalid'));

  it('drops a property name the registry cannot hold under a live key, reporting each once', async () => {
    const errors: TogoError[] = [];
    const client = init({
      writeKey: LIVE_KEY,
      endpoint: ENDPOINT,
      onError: (error) => void errors.push(error),
    });
    client.track('Plan Selected', BAD);
    client.track('Plan Selected', BAD);
    await client.flush();
    // Any other name is kept exactly as sent: a customer's name is the name,
    // with no derived slug.
    expect(sentEvents(fetchMock).map((e) => e.properties)).toEqual([
      { 'Plan Type': 'pro' },
      { 'Plan Type': 'pro' },
    ]);
    expect(errors.map((e) => e.code)).toEqual(Array(4).fill('property_name_invalid'));
    expect(invalidLogs()).toHaveLength(4);
    // The name as the code has it, cut to 64 characters, never an address in it.
    expect(invalidLogs()).toContain(
      `[togo] "${'p'.repeat(64)}" was not sent: a property name is 1 to 255 characters, with no control character or email address (property_name_invalid).`,
    );
    expect(invalidLogs().join('')).not.toContain('ada@customer.io');
    expect(invalidLogs().join('')).toContain('"<email>"');
  });

  it('sends a property name the registry cannot hold under a test key, and reports it', async () => {
    const errors: TogoError[] = [];
    const client = init({
      writeKey: SERVER_TEST_KEY,
      endpoint: ENDPOINT,
      onError: (error) => void errors.push(error),
    });
    client.track('Plan Selected', BAD);
    await client.flush();
    expect(sentEvents(fetchMock)[0].properties).toEqual(BAD);
    expect(errors.map((e) => e.code)).toEqual(Array(4).fill('property_name_invalid'));
    expect(invalidLogs()[0]).toContain('is sent for verify_tracking to report');
  });

  it('checks a profile name the same way, under person_property_name_invalid', async () => {
    const errors: TogoError[] = [];
    const client = init({
      writeKey: LIVE_KEY,
      endpoint: ENDPOINT,
      onError: (error) => void errors.push(error),
    });
    client.setPersonProperties({ set: { [LONG]: 1, Tier: 'gold' }, unset: ['a\u0000b'] });
    await client.flush();
    expect(sentEvents(fetchMock)[0].personProperties).toEqual({
      set: { Tier: 'gold' },
      unset: [],
    });
    expect(errors.map((e) => e.code)).toEqual([
      'person_property_name_invalid',
      'person_property_name_invalid',
    ]);
  });

  it('sends nothing for an empty call, or one with only undefined typed fields', async () => {
    const client = init({ writeKey: LIVE_KEY, endpoint: ENDPOINT });
    expect(client.setPersonProperties({})).toBeUndefined();
    expect(client.setPersonProperties({ email: undefined, set: {} })).toBeUndefined();
    await client.flush();
    expect(sentEvents(fetchMock)).toHaveLength(0);
  });
});

describe('size limits, through the client', () => {
  const pause = () => new Promise((resolve) => setTimeout(resolve, 20));

  it('drops a batch refused with 413, reports every id, and sends the next batch at once (D4)', async () => {
    let refused = false;
    fetchMock = vi.fn((url: string | URL) => {
      if (String(url).endsWith('/v1/key'))
        return Promise.resolve(new Response('{"live":true}', { status: 200 }));
      if (String(url).endsWith('/v1/assignments'))
        return Promise.resolve(
          new Response('{"maxAgeSeconds":0,"assignments":{},"complete":true}'),
        );
      if (!refused) {
        refused = true;
        return Promise.resolve(new Response('{"error":"batch_too_large"}', { status: 413 }));
      }
      return Promise.resolve(new Response('{"accepted":1}', { status: 202 }));
    });
    vi.stubGlobal('fetch', fetchMock);
    const errors: TogoError[] = [];
    const client = init(
      tuned(
        { writeKey: TEST_KEY, endpoint: ENDPOINT, onError: (e) => void errors.push(e) },
        { batchSize: 2, flushIntervalMs: 60_000 },
      ),
    );
    client.track(defined({ eventName: 'first' }));
    client.track(defined({ eventName: 'second' }));
    client.track(defined({ eventName: 'third' }));
    await client.flush();
    await pause();
    // The second upload went without waiting out the 60 s interval.
    expect(uploads(fetchMock).length).toBeGreaterThanOrEqual(2);
    expect(errors.filter((e) => e.code === 'batch_too_large')).toHaveLength(1);
    expect(uploadedEvents(fetchMock).map((e) => e['eventName'])).toContain('third');
  });

  it('keeps a batch in storage while its upload has no answer — a closed tab loses nothing (D8)', async () => {
    // A fetch that never settles: the tab closing mid-upload, from the SDK's side.
    fetchMock = vi.fn((url: string | URL) =>
      String(url).endsWith('/v1/key')
        ? Promise.resolve(new Response('{"live":true}', { status: 200 }))
        : new Promise<Response>(() => undefined),
    );
    vi.stubGlobal('fetch', fetchMock);
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    const id = client.track(defined({ eventName: 'in_flight' }));
    void client.flush();
    await pause();
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/v1/events'))).toBe(true);
    // Sent, unanswered, and still on the device for the next page load.
    expect(localStorage.getItem('togo.queue')).toContain(id!);
  });

  it('removes a batch from storage once its upload is answered — the positive half', async () => {
    const client = init({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    const id = client.track(defined({ eventName: 'delivered' }));
    await client.flush();
    expect(localStorage.getItem('togo.queue') ?? '').not.toContain(id!);
  });

  it('keeps sending from memory when storage refuses a write, warns once, and calls onError never (D13)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    const errors: TogoError[] = [];
    const client = init({
      writeKey: TEST_KEY,
      endpoint: ENDPOINT,
      onError: (e) => void errors.push(e),
    });
    client.track(defined({ eventName: 'one' }));
    client.track(defined({ eventName: 'two' }));
    await client.flush();
    expect(sentEvents(fetchMock).map((e) => e['eventName'])).toEqual(['one', 'two']);
    expect(warn.mock.calls.filter(([m]) => String(m).includes('cannot be saved'))).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  it('sends at page close only what fits the keepalive budget, leaving a larger event queued (D3)', async () => {
    const client = init(
      tuned({ writeKey: TEST_KEY, endpoint: ENDPOINT }, { flushIntervalMs: 60_000 }),
    );
    client.track(
      defined({
        eventName: 'big',
        properties: { blob: 'x'.repeat(1_000), more: 'y'.repeat(1_000) },
      }),
    );
    // Over 60,000 bytes on its own: many values at the cap.
    client.track(
      defined({
        eventName: 'huge',
        properties: Object.fromEntries(
          Array.from({ length: 70 }, (_, i) => [`p${i}`, 'x'.repeat(1_000)]),
        ),
      }),
    );
    globalThis.dispatchEvent(new Event('pagehide'));
    await pause();
    const calls = fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/v1/events'));
    expect(calls.length).toBeGreaterThan(0);
    // The page-close upload itself: keepalive, and only what fits it. Should the
    // page stay (a pagehide also fires on a back/forward-cache navigation), the
    // ordinary path sends the rest afterwards, without keepalive.
    const [first] = calls;
    expect((first![1] as RequestInit).keepalive).toBe(true);
    const firstNames = (
      JSON.parse(String((first![1] as RequestInit).body)) as { events: { eventName: string }[] }
    ).events.map((e) => e.eventName);
    expect(firstNames).toContain('big');
    expect(firstNames).not.toContain('huge');
    client.stop?.();
  });
  it('sends at page close the events behind one too big for it (D3)', async () => {
    const client = init(
      tuned({ writeKey: TEST_KEY, endpoint: ENDPOINT }, { flushIntervalMs: 60_000 }),
    );
    // Over 60,000 bytes on its own, and first in the queue.
    client.track(
      defined({
        eventName: 'huge',
        properties: Object.fromEntries(
          Array.from({ length: 70 }, (_, i) => [`p${i}`, 'x'.repeat(1_000)]),
        ),
      }),
    );
    client.track(defined({ eventName: 'after_one' }));
    client.track(defined({ eventName: 'after_two' }));
    globalThis.dispatchEvent(new Event('pagehide'));
    await pause();
    const [first] = fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/v1/events'));
    expect((first![1] as RequestInit).keepalive).toBe(true);
    const names = (
      JSON.parse(String((first![1] as RequestInit).body)) as { events: { eventName: string }[] }
    ).events.map((e) => e.eventName);
    // The session's start precedes `huge`; the stopping rule sent it alone.
    expect(names).toEqual(['$session_started', 'after_one', 'after_two']);
    client.stop?.();
  });
});

describe('an unserializable value (code-review on PR #235)', () => {
  it('is dropped at track() and reported, so it can never block the queue behind it', async () => {
    const errors: TogoError[] = [];
    const client = init({
      writeKey: TEST_KEY,
      endpoint: ENDPOINT,
      onError: (e) => void errors.push(e),
    });
    const bad = client.track(
      defined({ eventName: 'bad', properties: { n: 10n as unknown as string } }),
    );
    client.track(defined({ eventName: 'good' }));
    await client.flush();
    expect(bad).toBeUndefined();
    expect(errors.map((e) => e.code)).toContain('property_value_invalid');
    expect(sentEvents(fetchMock).map((e) => e['eventName'])).toEqual(['good']);
  });
});

describe('the page-close send (code-review on PR #235)', () => {
  it('goes out with keepalive even while a send without it is in flight', async () => {
    let pending = 0;
    fetchMock = vi.fn((url: string | URL, init?: RequestInit) => {
      if (String(url).endsWith('/v1/key'))
        return Promise.resolve(new Response('{"live":true}', { status: 200 }));
      if (String(url).endsWith('/v1/assignments'))
        return Promise.resolve(
          new Response('{"maxAgeSeconds":0,"assignments":{},"complete":true}'),
        );
      // The first upload never answers: the large batch the browser will cancel.
      if (pending++ === 0) return new Promise<Response>(() => undefined);
      void init;
      return Promise.resolve(new Response('{"accepted":1}', { status: 202 }));
    });
    vi.stubGlobal('fetch', fetchMock);
    const client = init(
      tuned({ writeKey: TEST_KEY, endpoint: ENDPOINT }, { flushIntervalMs: 60_000 }),
    );
    client.track(defined({ eventName: 'small' }));
    void client.flush();
    await new Promise((resolve) => setTimeout(resolve, 10));
    globalThis.dispatchEvent(new Event('pagehide'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    const uploads = fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/v1/events'));
    expect(uploads.length).toBe(2);
    expect((uploads[1]![1] as RequestInit).keepalive).toBe(true);
  });
});
