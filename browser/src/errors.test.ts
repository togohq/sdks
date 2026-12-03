import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { InternalClient } from './client.js';
import { MAX_ENVELOPE_PROPERTY_VALUE_LENGTH, MAX_EVENT_NAME_LENGTH } from './envelope.js';
import type { TogoError } from './errors.js';
import { init as initClient } from './index.js';

/**
 * These tests are about what the client does with the customer's own calls, so
 * autocapture's page views would only be noise in every assertion. Its own
 * tests, in `autocapture.test.ts`, turn it on.
 */
const init: typeof initClient = (options) => initClient({ autocapture: false, ...options });
import { resetReservedKeyLogs } from './reserved.js';

/**
 * `init({ onError })`: every loss reaches the customer's
 * code once, with its code and the ids lost — and nothing that is not a loss.
 */

const LIVE_KEY = 'togo_pkl_0123456789abcdef012345';
const TEST_KEY = 'togo_pkt_0123456789abcdef012345';
const ENDPOINT = 'https://ingest.test';

type Answer = (events: { eventId: string }[]) => Response;

/** `/v1/key` is live; `/v1/events` answers with `answer` given the batch it received. */
function stubFetch(answer?: Answer, key: Response = new Response('{"live":true}')) {
  const fetchMock = vi.fn(async (url: string | URL, request?: RequestInit) => {
    if (String(url).endsWith('/v1/key')) return key.clone();
    const { events } = JSON.parse(String(request?.body)) as { events: { eventId: string }[] };
    return answer ? answer(events) : new Response('{"accepted":1}', { status: 202 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

/** Every event refused by the edge with `reason`, as a 202 carries it. */
const rejectAll =
  (reason: string): Answer =>
  (events) =>
    new Response(
      JSON.stringify({
        accepted: 0,
        rejected: events.map(({ eventId }) => ({ eventId, reason })),
      }),
      { status: 202 },
    );

/** Let microtasks and the credential check settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

let errors: TogoError[];
const onError = (error: TogoError) => {
  errors.push(error);
};

function start(writeKey = LIVE_KEY, extra: object = {}) {
  return init({ writeKey, endpoint: ENDPOINT, onError, ...extra }) as InternalClient;
}

beforeEach(() => {
  localStorage.clear();
  resetReservedKeyLogs();
  errors = [];
  stubFetch();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('dropped by the SDK', () => {
  it('reports an empty or non-string name as event_name_empty', async () => {
    const client = start();
    client.track('');
    client.track(42 as unknown as string);
    await settle();
    expect(errors.map((e) => [e.code, e.eventIds, e.eventName])).toEqual([
      ['event_name_empty', [], undefined],
      ['event_name_empty', [], undefined],
    ]);
  });

  it('reports an over-long name as event_name_too_long, with the name', async () => {
    const name = 'x'.repeat(MAX_EVENT_NAME_LENGTH + 1);
    start().track(name);
    await settle();
    expect(errors).toEqual([
      expect.objectContaining({ code: 'event_name_too_long', eventIds: [], eventName: name }),
    ]);
  });

  it('reports a $ name dropped under a live key as event_name_reserved', async () => {
    const client = start();
    expect(client.track('$pageview')).toBeUndefined();
    await settle();
    expect(errors).toEqual([
      expect.objectContaining({ code: 'event_name_reserved', eventName: '$pageview' }),
    ]);
  });

  it('reports a $ property key once per key, and still sends the event', async () => {
    const fetchMock = stubFetch();
    const client = start();
    client.track('order_paid', { $plan: 'pro', amount: 1 });
    client.track('order_paid', { $plan: 'pro', amount: 2 });
    await client.flush();
    await settle();
    expect(errors).toEqual([
      expect.objectContaining({
        code: 'property_reserved',
        eventName: 'order_paid',
        property: '$plan',
      }),
    ]);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/v1/events'))).toHaveLength(
      1,
    );
  });

  it('reports a $ key in a profile write as person_property_reserved, the code verify_tracking uses', async () => {
    // code-review on PR #185: it was reported as the event-property code.
    const client = start();
    client.setPersonProperties({ set: { $plan: 'pro', plan: 'pro' } });
    client.track('order_paid', { $plan: 'pro' });
    await settle();
    expect(errors.map((e) => [e.code, e.property])).toEqual([
      ['person_property_reserved', '$plan'],
      ['property_reserved', '$plan'],
    ]);
  });

  it('names an unusable property by its first 64 characters, never an email address in it', async () => {
    const client = start();
    client.track('order_paid', { ['k'.repeat(300)]: 1, 'ada@example.com': 2 });
    await settle();
    expect(errors.map((e) => [e.code, e.property])).toEqual([
      ['property_name_invalid', 'k'.repeat(64)],
      ['property_name_invalid', '<email>'],
    ]);
  });

  it('drops an event over 256 KiB at track() and reports it as event_too_large', async () => {
    stubFetch(() => {
      throw new TypeError('offline');
    });
    const client = start();
    const small = client.track('page_viewed');
    // 256 properties at the value cap: legal by every field cap, over 256 KiB
    // with their names. Never queued, so it can never evict anything either.
    const blob = Object.fromEntries(
      Array.from({ length: 256 }, (_, i) => [
        `p${i}`,
        'x'.repeat(MAX_ENVELOPE_PROPERTY_VALUE_LENGTH),
      ]),
    );
    const huge = client.track('upload_done', blob);
    await settle();
    expect(small).toBeDefined();
    expect(huge).toBeUndefined();
    expect(errors).toEqual([
      expect.objectContaining({ code: 'event_too_large', eventName: 'upload_done' }),
    ]);
    client.stop();
  });

  it('reports the event the pending-consent buffer evicted as queue_full', async () => {
    const client = start(LIVE_KEY, { consent: 'pending', consentBufferMaxEvents: 1 });
    const first = client.track('page_viewed');
    client.track('signed_up');
    await settle();
    expect(errors).toEqual([
      expect.objectContaining({ code: 'queue_full', eventIds: [first], eventName: 'page_viewed' }),
    ]);
  });

  it('reports a malformed key once, as write_key_invalid, and nothing after', async () => {
    const client = start('undefined');
    client.track('page_viewed');
    await settle();
    expect(errors.map((e) => e.code)).toEqual(['write_key_invalid']);
  });
});

describe('refused by the edge', () => {
  it('reports each rejected event with its RejectionCode, its id, its name and the fix page', async () => {
    stubFetch(rejectAll('timestamp_too_far_future'));
    const client = start();
    const id = client.track('order_paid');
    await client.flush();
    await settle();
    expect(errors).toEqual([
      {
        code: 'timestamp_too_far_future',
        eventIds: [id],
        eventName: 'order_paid',
        message: expect.stringContaining('event-diagnostics#timestamp_too_far_future'),
      },
    ]);
  });

  it('reports too many properties from the SDK, at the call, and keeps the event', async () => {
    // Dropped past 256, never refused: the edge accepts the event, so the SDK's
    // report is the only one. Its id is the kept event's, for Live View.
    const client = start();
    const properties = Object.fromEntries(Array.from({ length: 257 }, (_, i) => [`p${i}`, i]));
    const id = client.track('order_paid', properties);
    await settle();
    expect(errors.map((e) => [e.code, e.eventIds, e.eventName, e.property])).toEqual([
      ['envelope_properties_too_many', [id], 'order_paid', undefined],
    ]);
    await client.flush();
    await settle();
    expect(errors).toHaveLength(1);
  });

  it('reports an over-long value from the SDK, at the call, and keeps the event', async () => {
    // Cut, never refused: the edge accepts the event, so the SDK's report is
    // the only one. Its id is the kept event's, for finding it in Live View.
    const client = start();
    const id = client.track('order_paid', {
      note: 'x'.repeat(MAX_ENVELOPE_PROPERTY_VALUE_LENGTH + 1),
    });
    await settle();
    expect(errors.map((e) => [e.code, e.eventIds, e.eventName, e.property])).toEqual([
      ['envelope_property_value_too_long', [id], 'order_paid', 'note'],
    ]);
    await client.flush();
    await settle();
    expect(errors).toHaveLength(1);
  });

  it('reports a $ name under a test key once, from the edge', async () => {
    // Sent so verify_tracking shows it; the edge's refusal is the report.
    stubFetch(rejectAll('event_name_reserved'));
    const client = start(TEST_KEY);
    const id = client.track('$pageview');
    expect(id).toBeDefined();
    await client.flush();
    await settle();
    expect(errors.map((e) => [e.code, e.eventIds])).toEqual([['event_name_reserved', [id]]]);
  });

  it('reports a 413 as batch_too_large, with every id in the batch', async () => {
    stubFetch(() => new Response('', { status: 413 }));
    const client = start();
    const ids = [client.track('a'), client.track('b')];
    await client.flush();
    await settle();
    expect(errors).toEqual([expect.objectContaining({ code: 'batch_too_large', eventIds: ids })]);
  });

  it('reports another 4xx as batch_rejected', async () => {
    stubFetch(() => new Response('', { status: 400 }));
    const client = start();
    const id = client.track('a');
    await client.flush();
    await settle();
    expect(errors).toEqual([expect.objectContaining({ code: 'batch_rejected', eventIds: [id] })]);
  });

  it('reports a 401 on a send once, as write_key_rejected with no ids — the browser keeps them', async () => {
    stubFetch(() => new Response('', { status: 401 }));
    const client = start();
    client.track('a');
    await client.flush();
    client.track('b');
    await client.flush();
    await settle();
    expect(errors).toEqual([expect.objectContaining({ code: 'write_key_rejected', eventIds: [] })]);
  });

  it('reports a 401 from the credential check as write_key_rejected', async () => {
    stubFetch(undefined, new Response('', { status: 401 }));
    start();
    await settle();
    await settle();
    expect(errors.map((e) => e.code)).toEqual(['write_key_rejected']);
  });
});

describe('what is not a loss is never reported', () => {
  it('consent denied, the same userId twice, an empty profile write, a clean send', async () => {
    const denied = start(LIVE_KEY, { consent: 'denied' });
    denied.track('page_viewed');

    const client = start();
    client.identify('user-1');
    client.identify('user-1');
    client.setPersonProperties({});
    // The positive half: the same client, the same channel, sending for real.
    const id = client.track('page_viewed');
    await client.flush();
    await settle();

    expect(id).toBeDefined();
    expect(errors).toEqual([]);
  });

  it('a retry that is still pending (offline) is not reported', async () => {
    stubFetch(() => {
      throw new TypeError('offline');
    });
    const client = start();
    client.track('page_viewed');
    await client.flush();
    await settle();
    expect(errors).toEqual([]);
    client.stop();
  });
});

describe('the callback cannot hurt the SDK or the caller (D5)', () => {
  it('is never called inside the call that caused it', async () => {
    const client = start();
    client.track('');
    expect(errors).toEqual([]);
    await settle();
    expect(errors).toHaveLength(1);
  });

  it('a callback that throws or rejects is logged, and the next send still happens', async () => {
    let calls = 0;
    const fetchMock = stubFetch(rejectAll('timestamp_too_old'));
    const client = init({
      writeKey: LIVE_KEY,
      endpoint: ENDPOINT,
      onError: () => {
        calls += 1;
        if (calls === 1) throw new Error('tracker down');
        return Promise.reject(new Error('tracker still down'));
      },
    });
    client.track('a');
    await client.flush();
    client.track('b');
    await client.flush();
    await settle();

    expect(calls).toBe(2);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/v1/events'))).toHaveLength(
      2,
    );
    expect(console.error).toHaveBeenCalledWith('[togo] onError threw: Error: tracker down');
    expect(console.error).toHaveBeenCalledWith('[togo] onError threw: Error: tracker still down');
  });

  it('without onError, every loss is still logged', async () => {
    const client = init({ writeKey: LIVE_KEY, endpoint: ENDPOINT });
    client.track('');
    await settle();
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('[togo] an event was not sent'),
    );
  });
});
