import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MAX_BATCH_BYTES, MAX_EVENT_AGE_MS, type RawEvent } from './envelope.js';
import { createQueue, MAX_QUEUED_BYTES, MAX_QUEUED_EVENTS, QUEUE_KEY } from './queue.js';
import { createStore, type Store } from './storage.js';

/**
 * The durable queue, against the real `localStorage` jsdom provides.
 *
 * Items 18–22 of the session management specification's test plan. The first three lose data
 * silently when they are wrong, which is why they are here rather than left to
 * the client-level suite.
 */

let store: Store;
let n: number;

function event(overrides: Partial<RawEvent> = {}): RawEvent {
  n += 1;
  return {
    eventName: 'page_viewed',
    clientEventTs: new Date().toISOString(),
    eventId: `event-${n}`,
    anonymousId: 'anon-1',
    deviceId: 'device-1',
    properties: {},
    sdk: { name: 'sdk-browser', version: '0.1.0' },
    ...overrides,
  };
}

function clearCookies() {
  for (const pair of document.cookie.split(';')) {
    const name = pair.split('=')[0]?.trim();
    if (!name) continue;
    for (const d of ['', '; Domain=.example.com', '; Domain=.shop.example.com']) {
      document.cookie = `${name}=; Path=/; Max-Age=0${d}`;
    }
  }
}

beforeEach(() => {
  clearCookies();
  localStorage.clear();
  store = createStore({}, 'tok');
  n = 0;
});

afterEach(() => vi.restoreAllMocks());

const AGE = { maxEventAgeMs: MAX_EVENT_AGE_MS };

/** Every queued event, oldest first, read without removing (the queue's `peek`). */
const all = (queue: { peek(limit: number, maxBytes: number): RawEvent[] }) =>
  queue.peek(10_000, Number.MAX_SAFE_INTEGER);

describe('durability', () => {
  it('survives a simulated reload', () => {
    // Item 18, and the whole reason the queue is in localStorage rather than in
    // the cookie: ~4 KB of cookie ceiling cannot hold a batch, and every cookie
    // byte rides every same-origin request on the customer's site.
    const first = createQueue(store, AGE);
    first.hydrate();
    first.add(event({ eventId: 'survivor' }));

    const second = createQueue(createStore({}, 'tok2'), AGE);
    second.hydrate();

    expect(second.size()).toBe(1);
    expect(all(second)[0]!.eventId).toBe('survivor');
  });

  it('carries the identifiers the event was STAMPED with, not fresh ones', () => {
    // This is what makes the per-origin split cost delivery latency rather than
    // attribution. The ids were copied in at track() time from the SHARED
    // cookie, so whichever origin eventually flushes them, they are right.
    const first = createQueue(store, AGE);
    first.hydrate();
    first.add(event({ anonymousId: 'anon-original', sessionId: 'session-original' }));

    const second = createQueue(createStore({}, 'tok2'), AGE);
    second.hydrate();
    const [restored] = all(second);

    expect(restored!.anonymousId).toBe('anon-original');
    expect(restored!.sessionId).toBe('session-original');
  });

  it('removes the key entirely when it drains, rather than storing []', () => {
    // An empty array is still ~100 bytes of storage on a device, and a key that
    // exists is a key withdrawal has to remember. Absent is cleaner.
    const queue = createQueue(store, AGE);
    queue.hydrate();
    queue.add(event());
    expect(localStorage.getItem(QUEUE_KEY)).toBeTruthy();

    queue.remove(all(queue).map((e) => e.eventId));
    expect(localStorage.getItem(QUEUE_KEY)).toBeNull();
  });
});

describe('the age bound', () => {
  it('drops an event already older than MAX_EVENT_AGE_MS, locally', () => {
    // Item 21. Dropped HERE rather than uploaded to be rejected: the edge
    // refuses it with a RejectionCode, so sending it costs a round trip and
    // returns a refusal for something the client could already see — and it
    // would crowd out events that can still land.
    const old = new Date(Date.now() - MAX_EVENT_AGE_MS - 60_000).toISOString();
    store.write(
      QUEUE_KEY,
      JSON.stringify([
        event({ eventId: 'stale', clientEventTs: old }),
        event({ eventId: 'fresh' }),
      ]),
    );

    const queue = createQueue(store, AGE);
    queue.hydrate();

    expect(all(queue).map((e) => e.eventId)).toEqual(['fresh']);
  });

  it('keeps an event just inside the window', () => {
    // The paired positive. Without it, "drops the stale one" would pass against
    // an implementation that dropped everything on hydrate.
    const recent = new Date(Date.now() - MAX_EVENT_AGE_MS + 60_000).toISOString();
    store.write(QUEUE_KEY, JSON.stringify([event({ eventId: 'inside', clientEventTs: recent })]));

    const queue = createQueue(store, AGE);
    queue.hydrate();

    expect(all(queue).map((e) => e.eventId)).toEqual(['inside']);
  });

  it('rewrites storage immediately, so dropped events do not linger', () => {
    // Filtering in memory and leaving the old value on disk means the stale
    // events are re-read and re-dropped on every load, and sit on the device
    // until a successful send that may never come.
    const old = new Date(Date.now() - MAX_EVENT_AGE_MS - 60_000).toISOString();
    store.write(QUEUE_KEY, JSON.stringify([event({ eventId: 'stale', clientEventTs: old })]));

    createQueue(store, AGE).hydrate();

    expect(localStorage.getItem(QUEUE_KEY)).toBeNull();
  });

  it('keeps an event whose timestamp will not parse', () => {
    // An unparseable clock is not a reason to delete somebody's data. The edge
    // has the authority to refuse it; the client does not get to guess.
    store.write(QUEUE_KEY, JSON.stringify([event({ eventId: 'odd', clientEventTs: 'nonsense' })]));

    const queue = createQueue(store, AGE);
    queue.hydrate();
    expect(queue.size()).toBe(1);
  });
});

describe('the bounds', () => {
  it('drops the OLDEST past the count bound', () => {
    // Item 22. The newest events are the ones a debugging customer is looking
    // for, and an unbounded queue is a quota leak on a page we do not control.
    const queue = createQueue(store, { ...AGE, maxEvents: 3 });
    queue.hydrate();
    for (let i = 0; i < 5; i++) queue.add(event({ eventId: `e${i}` }));

    expect(all(queue).map((e) => e.eventId)).toEqual(['e2', 'e3', 'e4']);
  });

  it('drops events past the byte bound', () => {
    // A count bound alone cannot stop a few hundred fat events from filling the
    // ~5 MB origin quota, which is why both exist.
    const fat = { padding: 'x'.repeat(400) };
    const queue = createQueue(store, { ...AGE, maxBytes: 1500 });
    queue.hydrate();
    for (let i = 0; i < 10; i++) queue.add(event({ eventId: `e${i}`, properties: fat }));

    expect(all(queue).length).toBeLessThan(10);
  });

  it('evicts the OLDEST when bytes are the constraint, never by size', () => {
    // Largest-first, which this replaced, dropped the same KINDS of event every
    // time a queue filled — some events are reliably bigger than others — and so
    // quietly under-counted exactly those. Oldest-first loses in time order.
    const queue = createQueue(store, { ...AGE, maxBytes: 4000 });
    queue.hydrate();
    queue.add(event({ eventId: 'old-1' }));
    queue.add(event({ eventId: 'old-2' }));
    queue.add(event({ eventId: 'big', properties: { blob: 'x'.repeat(3500) } }));
    queue.add(event({ eventId: 'new' }));

    expect(all(queue).map((e) => e.eventId)).toEqual(['big', 'new']);
  });

  it('does not evict at all when everything fits', () => {
    // The paired positive: no admission rule on size, only eviction past the bound.
    const queue = createQueue(store, { ...AGE, maxBytes: 100_000 });
    queue.hydrate();
    queue.add(event({ eventId: 'good-1' }));
    queue.add(event({ eventId: 'biggish', properties: { blob: 'x'.repeat(5000) } }));

    expect(all(queue).map((e) => e.eventId)).toEqual(['good-1', 'biggish']);
  });

  it('counts UTF-8 bytes, not characters', () => {
    // 1,000 three-byte characters are 3,000 bytes: over a 2,500-byte bound,
    // though 1,000 characters would fit.
    const queue = createQueue(store, { ...AGE, maxBytes: 2500 });
    queue.hydrate();
    queue.add(event({ eventId: 'first' }));
    queue.add(event({ eventId: 'cjk', properties: { text: '漢'.repeat(1000) } }));

    expect(all(queue).map((e) => e.eventId)).toEqual(['cjk']);
  });

  it('never empties itself entirely to satisfy the byte bound', () => {
    // One event larger than the whole budget must still be held and offered.
    // Dropping it would be a silent refusal of a legal event decided by a
    // number nobody tuned.
    const queue = createQueue(store, { ...AGE, maxBytes: 10 });
    queue.hydrate();
    queue.add(event({ eventId: 'enormous', properties: { padding: 'x'.repeat(1000) } }));

    expect(queue.size()).toBe(1);
  });

  it('throws nothing when the store refuses the write', () => {
    // QuotaExceededError on setItem. The queue becomes memory-only for this
    // page load, which loses durability and nothing else.
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });

    const queue = createQueue(createStore({}, 'tok3'), AGE);
    expect(() => {
      queue.hydrate();
      queue.add(event());
    }).not.toThrow();
    expect(queue.size()).toBe(1);
  });
});

describe('a batch stays queued until its response settles it', () => {
  it('reads a batch without removing it, oldest first', () => {
    const queue = createQueue(store, AGE);
    queue.hydrate();
    queue.add(event({ eventId: 'first' }));
    queue.add(event({ eventId: 'second' }));

    expect(queue.peek(1, Number.MAX_SAFE_INTEGER).map((e) => e.eventId)).toEqual(['first']);
    expect(queue.size()).toBe(2);
  });

  it('keeps a batch in storage while it is out, so a closed tab does not lose it', () => {
    const queue = createQueue(store, AGE);
    queue.hydrate();
    queue.add(event({ eventId: 'in-flight' }));
    queue.peek(10, Number.MAX_SAFE_INTEGER);

    const next = createQueue(createStore({}, 'tok4'), AGE);
    next.hydrate();
    expect(all(next).map((e) => e.eventId)).toEqual(['in-flight']);
  });

  it('removes only the settled events, and those already gone are no error', () => {
    const queue = createQueue(store, AGE);
    queue.hydrate();
    queue.add(event({ eventId: 'a' }));
    queue.add(event({ eventId: 'b' }));
    queue.remove(['a', 'never-queued']);

    expect(all(queue).map((e) => e.eventId)).toEqual(['b']);
  });

  it('stops a batch at its byte budget, but always offers at least one event', () => {
    const queue = createQueue(store, AGE);
    queue.hydrate();
    queue.add(event({ eventId: 'big', properties: { blob: 'x'.repeat(2000) } }));
    queue.add(event({ eventId: 'small' }));

    expect(queue.peek(10, 500).map((e) => e.eventId)).toEqual(['big']);
  });

  it('offers nothing to a page-close batch no event fits', () => {
    const queue = createQueue(store, AGE);
    queue.hydrate();
    queue.add(event({ eventId: 'big', properties: { blob: 'x'.repeat(2000) } }));

    expect(queue.peek(10, 500, true)).toEqual([]);
    expect(queue.peek(10, 5000, true).map((e) => e.eventId)).toEqual(['big']);
  });

  it('skips, in a page-close batch, an event that does not fit rather than stopping there', () => {
    // An ordinary batch stops at the first event over its budget. The page-close
    // batch has one chance to leave, so one large event at the head must not keep
    // everything behind it in the queue.
    const queue = createQueue(store, AGE);
    queue.hydrate();
    queue.add(event({ eventId: 'a' }));
    queue.add(event({ eventId: 'big', properties: { blob: 'x'.repeat(2000) } }));
    queue.add(event({ eventId: 'b' }));
    queue.add(event({ eventId: 'c' }));

    expect(queue.peek(10, 1000).map((e) => e.eventId)).toEqual(['a']);
    expect(queue.peek(10, 1000, true).map((e) => e.eventId)).toEqual(['a', 'b', 'c']);
    // Its count limit holds, counted over what it takes, not what it skips.
    expect(queue.peek(2, 1000, true).map((e) => e.eventId)).toEqual(['a', 'b']);
    // And it reads without removing: what it skipped is still queued, in order.
    expect(all(queue).map((e) => e.eventId)).toEqual(['a', 'big', 'b', 'c']);
  });
});

describe('a corrupted stored value', () => {
  it('is discarded rather than thrown', () => {
    store.write(QUEUE_KEY, 'not json');
    const queue = createQueue(store, AGE);

    expect(() => queue.hydrate()).not.toThrow();
    expect(queue.size()).toBe(0);
    expect(localStorage.getItem(QUEUE_KEY)).toBeNull();
  });

  it('is discarded when it parses to the wrong shape', () => {
    store.write(QUEUE_KEY, JSON.stringify({ not: 'an array' }));
    const queue = createQueue(store, AGE);
    queue.hydrate();
    expect(queue.size()).toBe(0);
  });

  it('keeps the valid entries and drops only the unrecognisable ones', () => {
    store.write(QUEUE_KEY, JSON.stringify([event({ eventId: 'good' }), { junk: true }, null]));
    const queue = createQueue(store, AGE);
    queue.hydrate();
    expect(all(queue).map((e) => e.eventId)).toEqual(['good']);
  });
});

describe('hydrate', () => {
  it('reads storage once, so a later add is not overwritten by a re-read', () => {
    const queue = createQueue(store, AGE);
    queue.hydrate();
    queue.add(event({ eventId: 'added' }));
    queue.hydrate();

    expect(all(queue).map((e) => e.eventId)).toEqual(['added']);
  });

  it('clear() stops a later hydrate from resurrecting the queue', () => {
    // Withdrawal has to be final. A clear() that left `hydrated` false would
    // re-read whatever a sibling tab wrote back, which is a deleted queue
    // reappearing.
    store.write(QUEUE_KEY, JSON.stringify([event({ eventId: 'withdrawn' })]));
    const queue = createQueue(store, AGE);
    queue.clear();
    queue.hydrate();

    expect(queue.size()).toBe(0);
  });
});

describe('the queue bound versus the edge bound', () => {
  it('holds strictly less than one upload can carry', () => {
    // THE INVARIANT THAT REPLACES A CLIENT-SIDE BATCH CHECK. Because the queue
    // can never hold more bytes than an upload may contain, this SDK
    // structurally cannot build a batch the edge refuses with 413 — which is a
    // stronger property than checking for one afterwards.
    //
    // It is asserted rather than assumed because it is exactly the kind of
    // thing that silently stops being true when somebody tunes one of the two
    // numbers. The batch byte budget (client.ts) now keeps each upload under
    // its own limit too.
    expect(MAX_QUEUED_BYTES).toBeLessThan(MAX_BATCH_BYTES);
  });

  it('bounds by count as well, below the queue byte ceiling', () => {
    expect(MAX_QUEUED_EVENTS).toBeGreaterThan(0);
    expect(MAX_QUEUED_EVENTS).toBeLessThanOrEqual(MAX_QUEUED_BYTES);
  });
});

describe('an unserializable property', () => {
  it('throws nothing out of add(), even under a live key', () => {
    // `Properties` types values as primitives, but a JavaScript caller has
    // no compile-time check — so a BigInt or a
    // circular object can reach here at runtime, and `persist()` runs
    // synchronously inside `add()`, inside `track()`. Throwing there is the one
    // thing production is promised never to do.
    const queue = createQueue(store, AGE);
    queue.hydrate();

    expect(() => queue.add(event({ properties: { n: 1n as unknown as string } }))).not.toThrow();
    expect(queue.size()).toBe(1);
  });

  it('leaves the existing stored queue alone rather than clearing it', () => {
    // Discarding deliverable events because an undeliverable one arrived would
    // be the fallback causing the loss it exists to prevent.
    const queue = createQueue(store, AGE);
    queue.hydrate();
    queue.add(event({ eventId: 'deliverable' }));
    const before = localStorage.getItem(QUEUE_KEY);

    queue.add(event({ eventId: 'bad', properties: { n: 1n as unknown as string } }));

    expect(localStorage.getItem(QUEUE_KEY)).toBe(before);
    expect(localStorage.getItem(QUEUE_KEY)).toContain('deliverable');
  });
});

describe('onDrop: every eviction is reported, once per persist', () => {
  it('names the events the count bound dropped, as queue_full', () => {
    const onDrop = vi.fn();
    const queue = createQueue(store, { ...AGE, maxEvents: 3, onDrop });
    queue.hydrate();
    for (let i = 0; i < 5; i++) queue.add(event({ eventId: `e${i}` }));

    expect(onDrop.mock.calls).toEqual([
      [[expect.objectContaining({ eventId: 'e0' })], 'queue_full'],
      [[expect.objectContaining({ eventId: 'e1' })], 'queue_full'],
    ]);
  });

  it('names the oldest events the byte bound evicted, as queue_full', () => {
    const onDrop = vi.fn();
    const queue = createQueue(store, { ...AGE, maxBytes: 4000, onDrop });
    queue.hydrate();
    queue.add(event({ eventId: 'good' }));
    queue.add(event({ eventId: 'large', properties: { blob: 'x'.repeat(8000) } }));

    expect(onDrop).toHaveBeenCalledTimes(1);
    expect(onDrop).toHaveBeenCalledWith(
      [expect.objectContaining({ eventId: 'good' })],
      'queue_full',
    );
  });

  it('names the events the age bound dropped, as timestamp_too_old, and only those', () => {
    const onDrop = vi.fn();
    const old = new Date(Date.now() - MAX_EVENT_AGE_MS - 60_000).toISOString();
    store.write(
      QUEUE_KEY,
      JSON.stringify([
        event({ eventId: 'stale', clientEventTs: old }),
        event({ eventId: 'fresh' }),
      ]),
    );

    createQueue(store, { ...AGE, onDrop }).hydrate();

    expect(onDrop).toHaveBeenCalledTimes(1);
    expect(onDrop).toHaveBeenCalledWith(
      [expect.objectContaining({ eventId: 'stale' })],
      'timestamp_too_old',
    );
  });

  it('is never called when nothing was dropped', () => {
    // The positive half of every case above: the same hook, nothing evicted.
    const onDrop = vi.fn();
    const queue = createQueue(store, { ...AGE, onDrop });
    queue.hydrate();
    for (let i = 0; i < 5; i++) queue.add(event());
    queue.peek(2, Number.MAX_SAFE_INTEGER);
    queue.remove([all(queue)[0]!.eventId]);

    expect(onDrop).not.toHaveBeenCalled();
  });
});

describe('an event in flight (code-review on PR #235)', () => {
  it('is never evicted by either bound, so a delivered event is not reported lost', () => {
    const onDrop = vi.fn();
    const queue = createQueue(store, { ...AGE, maxEvents: 2, onDrop });
    queue.hydrate();
    queue.add(event({ eventId: 'sending' }));
    queue.sending(['sending'], true);
    queue.add(event({ eventId: 'b' }));
    queue.add(event({ eventId: 'c' }));

    expect(all(queue).map((e) => e.eventId)).toEqual(['sending', 'c']);
    expect(onDrop).toHaveBeenCalledWith([expect.objectContaining({ eventId: 'b' })], 'queue_full');
  });

  it('is evictable again once released — the positive half', () => {
    const queue = createQueue(store, { ...AGE, maxEvents: 1 });
    queue.hydrate();
    queue.add(event({ eventId: 'a' }));
    queue.sending(['a'], true);
    queue.sending(['a'], false);
    queue.add(event({ eventId: 'b' }));

    expect(all(queue).map((e) => e.eventId)).toEqual(['b']);
  });
});
