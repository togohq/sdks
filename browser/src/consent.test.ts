import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { InternalClient } from './client.js';
import type { DefinedEvent } from './defined.js';
import { init as initClient } from './index.js';

/**
 * These tests are about what the client does with the customer's own calls, so
 * autocapture's page views would only be noise in every assertion. Its own
 * tests, in `autocapture.test.ts`, turn it on.
 */
const init: typeof initClient = (options) => initClient({ autocapture: false, ...options });
import { STORED_KEYS } from './storage.js';

/**
 * Consent, end to end through the client rather than against the state machine.
 *
 * It is written this way because the thing that can be wrong is the WIRING: a
 * correct state machine next to a `track()` that queues anyway is a green suite
 * and a product that stores on every device regardless.
 *
 * **Two rule-11 obligations apply to this file specifically, and both have
 * bitten this repository.**
 *
 * First: never assert that nothing was sent without proving the channel can
 * send. "No events while pending" is exactly the shape of the assertion that
 * held no matter what the consent gate did, because with no API key the site
 * installed a noop backend. Every negative here has its positive half — the
 * same channel delivering once consent is given — and neither ships alone.
 *
 * Second: mutation-test before trusting. Delete the storage write and the
 * pending branch and the buffer bound, and confirm the matching assertions go
 * red. All six of this repository's e2e tests passed while two deliberately
 * broken builds also passed.
 */

const TEST_KEY = 'pk_test_abc';
const ENDPOINT = 'https://ingest.test';

function defined(overrides: Partial<DefinedEvent> = {}): DefinedEvent {
  return {
    eventName: 'page_viewed',
    eventVersion: 1,
    properties: { path: '/pricing' },
    ...overrides,
  };
}

function mockFetch() {
  return vi.fn((url: string | URL) =>
    Promise.resolve(
      String(url).endsWith('/v1/key')
        ? new Response(JSON.stringify({ live: true, class: 'public_client' }), { status: 200 })
        : new Response(JSON.stringify({ accepted: 1 }), { status: 202 }),
    ),
  );
}

type Batch = { consent?: string; events: Record<string, unknown>[] };

/** Every POST body, parsed, with nothing removed. */
function uploads(f: ReturnType<typeof mockFetch>): Batch[] {
  return f.mock.calls
    .filter(([url]) => String(url).endsWith('/v1/events'))
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as Batch);
}

/**
 * The POST bodies without `$session_started`, which has its own tests: this
 * suite asserts what happens to the caller's own events.
 */
function sentBatches(f: ReturnType<typeof mockFetch>): Batch[] {
  return uploads(f)
    .map((b) => ({ ...b, events: b.events.filter((e) => e['eventName'] !== '$session_started') }))
    .filter((b) => b.events.length > 0);
}

function sentEvents(f: ReturnType<typeof mockFetch>) {
  return sentBatches(f).flatMap((b) => b.events);
}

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
    for (const d of ['', '; Domain=.example.com', '; Domain=.shop.example.com']) {
      document.cookie = `${name}=; Path=/; Max-Age=0${d}`;
    }
  }
}

let fetchMock: ReturnType<typeof mockFetch>;
let live: InternalClient[] = [];

/**
 * `init()`, with the client registered for teardown.
 *
 * Every client attaches a `pagehide` listener, which is right in a page — there
 * is one client and it should flush when the page goes — and wrong across
 * tests, where listeners from earlier cases are still attached and all fire on
 * one `dispatchEvent`. The first version of the teardown test below saw six
 * events from five previous clients and read it as the gate failing.
 *
 * `stop()` is on the internal shape rather than on `Client`: the public surface
 * is deliberately closed — every method on it is one a customer can depend on — and
 * a page does not need to detach a listener it will lose on navigation anyway.
 */
function start(options: Parameters<typeof init>[0]) {
  const client = init(options) as InternalClient;
  live.push(client);
  return client;
}

beforeEach(() => {
  clearCookies();
  clearStorage();
  live = [];
  fetchMock = mockFetch();
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  for (const client of live) client.stop();
  live = [];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('$session_started under consent', () => {
  it('sends none while pending; on granted, it arrives with the session it began', async () => {
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'pending' });
    client.track('landing', { source: 'ad' });
    await client.flush();
    expect(uploads(fetchMock)).toEqual([]);

    client.setConsent('granted');
    await client.flush();

    const events = uploads(fetchMock).flatMap((b) => b.events);
    expect(events.map((e) => e['eventName'])).toEqual(['$session_started', 'landing']);
    const [startEvent, landing] = events as [Record<string, unknown>, Record<string, unknown>];
    expect(startEvent['sessionId']).toBeTruthy();
    expect(startEvent['sessionId']).toBe(landing['sessionId']);
    expect(startEvent['clientEventTs']).toBe(landing['clientEventTs']);
    expect(startEvent['page']).toEqual(landing['page']);
  });

  it('one session for the buffer: one start, before the first held event', async () => {
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'pending' });
    client.track('a');
    client.track('b');
    client.setConsent('granted');
    await client.flush();

    expect(
      uploads(fetchMock)
        .flatMap((b) => b.events)
        .map((e) => e['eventName']),
    ).toEqual(['$session_started', 'a', 'b']);
  });

  it('a held $identify first still gets a page from the buffer', async () => {
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'pending' });
    client.identify('user_1');
    client.track('landing');
    client.setConsent('granted');
    await client.flush();

    const events = uploads(fetchMock).flatMap((b) => b.events);
    expect(events.map((e) => e['eventName'])).toEqual(['$session_started', '$identify', 'landing']);
    expect(events[0]!['page']).toEqual(events[2]!['page']);
    expect(events[0]!['userId']).toBe('user_1');
  });

  it('sends none when denied, and a held start never leaves on a decision to deny', async () => {
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'pending' });
    client.track('landing');
    client.setConsent('denied');
    await client.flush();
    expect(uploads(fetchMock)).toEqual([]);
  });
});

describe('the default state', () => {
  it('is not_required, so a customer who never calls setConsent still gets data', () => {
    // A `pending` default would mean every integration that never calls
    // setConsent() buffers forever and sends nothing — green, silent, zero
    // data. That is the worst failure there is — a silent zero that reads as
    // "nothing happened" — wearing a privacy badge, and
    // every comparable vendor defaults the same way.
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    expect(client.getConsent()).toBe('not_required');
  });

  it('sends immediately under the default', async () => {
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    client.track(defined());
    await client.flush();
    expect(sentEvents(fetchMock)).toHaveLength(1);
  });
});

describe('pending', () => {
  it('stores nothing and sends nothing', async () => {
    // THE NEGATIVE HALF. On its own this assertion is worthless — it would hold
    // against an SDK that never sent anything at all. Its positive half is the
    // next test, and the two ship together.
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'pending' });
    client.track(defined());
    await client.flush();

    expect(sentEvents(fetchMock)).toHaveLength(0);
    expect(document.cookie).not.toContain('togo.');
    expect(client.getAnonymousId()).toBeUndefined();
    expect(client.getDeviceId()).toBeUndefined();
  });

  it('THE POSITIVE HALF: the same channel delivers once consent is granted', async () => {
    // Proves the channel can send, so the test above is about the gate rather
    // than about a broken transport.
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'pending' });
    client.track(defined());
    expect(sentEvents(fetchMock)).toHaveLength(0);

    client.setConsent('granted');
    await client.flush();

    expect(sentEvents(fetchMock)).toHaveLength(1);
    expect(document.cookie).toContain('togo.');
  });

  it('returns an id while pending, and the released event arrives under it', async () => {
    // A test run under a consent banner still collects its ids: the event is
    // held with the id it was given, never re-minted at release.
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'pending' });
    const id = client.track(defined());
    expect(typeof id).toBe('string');

    client.setConsent('granted');
    await client.flush();
    expect(sentEvents(fetchMock).map((event) => event.eventId)).toEqual([id]);
  });

  it('flushes held events under the NEWLY MINTED identifiers', async () => {
    // The ids did not exist when the events were tracked, so they cannot have
    // been stamped then. This asserts they are stamped on release and that the
    // values match what the client now reports — a buffer flushed with blank
    // ids would pass a bare "was it sent" assertion.
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'pending' });
    client.track(defined());
    client.track(defined({ eventName: 'signed_up' }));

    client.setConsent('granted');
    await client.flush();

    const events = sentEvents(fetchMock);
    expect(events).toHaveLength(2);
    for (const event of events) {
      expect(event.anonymousId).toBe(client.getAnonymousId());
      expect(event.deviceId).toBe(client.getDeviceId());
    }
  });

  it('holds a profile write while pending and releases it with the userId', async () => {
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'pending' });
    client.identify('user_9');
    client.setPersonProperties({ set: { plan: 'pro' } });
    expect(sentEvents(fetchMock)).toHaveLength(0);

    client.setConsent('granted');
    await client.flush();

    const events = sentEvents(fetchMock);
    expect(events.map((e) => e.eventName)).toEqual(['$identify', '$set_person_properties']);
    expect(events[1]).toMatchObject({
      userId: 'user_9',
      personProperties: { set: { plan: 'pro' } },
    });
  });

  it('persists a userId asserted while pending only once consent is granted', () => {
    // A cookie written before the decision is the thing consent exists to stop.
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'pending' });
    client.identify('user_9');
    expect(document.cookie).not.toContain('togo.user_id');
    client.setConsent('granted');
    expect(document.cookie).toContain('togo.user_id=user_9');
  });

  it('releases a buffered profile write under the userId of the call, not of the release', async () => {
    // Stamped at release, A's traits would land on B's profile, and after a
    // reset() they would go out with no userId and be refused at the edge.
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'pending' });
    client.identify('user_a');
    client.setPersonProperties({ set: { plan: 'pro' } });
    client.identify('user_b');
    client.track({ eventName: 'after_b', properties: {} });
    client.reset();
    client.track({ eventName: 'after_reset', properties: {} });

    client.setConsent('granted');
    await client.flush();

    const events = sentEvents(fetchMock);
    // identify('user_b') over a different user resets first (Decision 11), so
    // its `$identify` goes out under a fresh anonymous id.
    expect(events.map((e) => [e.eventName, e.userId])).toEqual([
      ['$identify', 'user_a'],
      ['$set_person_properties', 'user_a'],
      ['$identify', 'user_b'],
      ['after_b', 'user_b'],
      ['after_reset', undefined],
    ]);
  });

  it('drops a profile write when consent is denied', async () => {
    // Positive half above: the same call is delivered once granted.
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'denied' });
    client.setPersonProperties({ set: { plan: 'pro' } });
    await client.flush();
    expect(sentEvents(fetchMock)).toHaveLength(0);
  });

  it('keeps the time the event HAPPENED, not the time consent arrived', async () => {
    // The whole reason the buffer exists is to rescue the landing pageview and
    // its campaign. Stamped at decision time it would be attributed to the
    // moment somebody clicked Accept, which is a different page and often a
    // different referrer.
    vi.useFakeTimers();
    try {
      const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'pending' });
      client.track(defined());
      const trackedAt = new Date().toISOString();

      vi.advanceTimersByTime(45_000);
      client.setConsent('granted');
      await client.flush();

      expect(sentEvents(fetchMock)[0]!.clientEventTs).toBe(trackedAt);
    } finally {
      vi.useRealTimers();
    }
  });

  it('puts the released events in ONE session', async () => {
    // They happened before any clock was running, they are contiguous by
    // construction, and cutting them by a session that did not exist is an
    // invention.
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'pending' });
    client.track(defined());
    client.track(defined());
    client.setConsent('granted');
    await client.flush();

    const sessions = new Set(sentEvents(fetchMock).map((e) => e.sessionId));
    expect(sessions.size).toBe(1);
    expect([...sessions][0]).toBeTruthy();
  });

  it('bounds the buffer, dropping the OLDEST', async () => {
    const client = init({
      writeKey: TEST_KEY,
      endpoint: ENDPOINT,
      consent: 'pending',
      consentBufferMaxEvents: 3,
    });
    for (let i = 0; i < 6; i++) client.track(defined({ eventName: `event_${i}` }));

    client.setConsent('granted');
    await client.flush();

    const names = sentEvents(fetchMock).map((e) => e.eventName);
    expect(names).toEqual(['event_3', 'event_4', 'event_5']);
  });

  it('is a real answer from getConsent, not a refusal', () => {
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'pending' });
    expect(client.getConsent()).toBe('pending');
  });

  it('releases the buffer on a grant, and the batch says nothing about consent', async () => {
    // A pending batch is never uploaded. What the grant produces is an ordinary
    // batch — consent decided whether to send it and then has no further say,
    // which is why no consent marker rides along.
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'pending' });
    client.track(defined());
    client.setConsent('granted');
    await client.flush();

    expect(sentEvents(fetchMock)).toHaveLength(1);
    expect(sentBatches(fetchMock)[0]).not.toHaveProperty('consent');
  });
});

describe('denied', () => {
  it('drops events and stores nothing', async () => {
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'denied' });
    client.track(defined());
    await client.flush();

    expect(sentEvents(fetchMock)).toHaveLength(0);
    expect(document.cookie).not.toContain('togo.');
  });

  it('THE POSITIVE HALF: the same client sends once consent is granted', async () => {
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'denied' });
    client.track(defined());
    expect(sentEvents(fetchMock)).toHaveLength(0);

    client.setConsent('granted');
    client.track(defined());
    await client.flush();
    expect(sentEvents(fetchMock)).toHaveLength(1);
  });

  it('discards a pending buffer rather than sending it', async () => {
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'pending' });
    client.track(defined());
    client.setConsent('denied');
    client.setConsent('granted');
    await client.flush();

    expect(sentEvents(fetchMock)).toHaveLength(0);
  });

  it('discards it for real, so a RE-OPENED banner cannot release it later', async () => {
    // The test above passes even when `denied` never empties the buffer,
    // because `denied → granted` does not release one — so it was green for the
    // wrong reason and a mutation deleting the discard survived it.
    //
    // This is the path that exposes it, and it is a real sequence rather than a
    // contrived one: a CMP that shows the banner again after a refusal puts the
    // SDK back into `pending`, and the next grant DOES release the buffer. With
    // the discard missing, events tracked before an explicit refusal are
    // uploaded after a later grant — the gate failing in the one direction
    // nobody checks.
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'pending' });
    client.track(defined({ eventName: 'before_refusal' }));

    client.setConsent('denied');
    client.setConsent('pending'); // banner re-opened
    client.track(defined({ eventName: 'after_reopen' }));
    client.setConsent('granted');
    await client.flush();

    expect(sentEvents(fetchMock).map((e) => e.eventName)).toEqual(['after_reopen']);
  });

  it('stitches nothing when consent is later granted', async () => {
    // Fresh identifiers, and the discontinuity is permanent and deliberate.
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'granted' });
    client.track(defined());
    const before = client.getAnonymousId();

    client.setConsent('denied');
    client.setConsent('granted');
    client.track(defined());

    expect(client.getAnonymousId()).toBeTruthy();
    expect(client.getAnonymousId()).not.toBe(before);
  });
});

describe('withdrawal deletes, it does not merely stop', () => {
  it('removes EVERY key in the withdrawal set', async () => {
    // Asserted against STORED_KEYS rather than a hand-written subset, which is
    // the rule that a key added to storage is a key withdrawal deletes, made
    // structural. A retained identifier is storage on the
    // device, which is the thing consent was for, and GDPR Art 7(3) requires
    // withdrawal to be as easy as granting.
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'granted' });
    client.track(defined());
    for (const { key } of STORED_KEYS.slice(0, 2)) expect(document.cookie).toContain(key);

    client.setConsent('denied');

    for (const { key, substrate } of STORED_KEYS) {
      if (substrate === 'cookie') expect(document.cookie).not.toContain(key);
      else expect(localStorage.getItem(key)).toBeNull();
    }
  });

  it('forgets the in-memory handles too', () => {
    // Deleting the cookies and keeping the values in memory would stamp the
    // next event with identifiers that no longer exist on the device — a
    // withdrawal that looks complete and is not.
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'granted' });
    client.track(defined());
    expect(client.getAnonymousId()).toBeTruthy();

    client.setConsent('denied');

    expect(client.getAnonymousId()).toBeUndefined();
    expect(client.getDeviceId()).toBeUndefined();
  });

  it('treats not_required → denied as a withdrawal, not a no-op', async () => {
    // `not_required` → anything is the corresponding transition from
    // `granted`. Treating it as "nothing was consented, so nothing to delete"
    // would leave a device storing identifiers after an explicit refusal.
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    client.track(defined());
    expect(document.cookie).toContain('togo.');

    client.setConsent('denied');
    expect(document.cookie).not.toContain('togo.');
  });
});

describe('setConsent', () => {
  it('is idempotent', async () => {
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'granted' });
    client.track(defined());
    const before = client.getAnonymousId();

    client.setConsent('granted');
    client.setConsent('granted');

    expect(client.getAnonymousId()).toBe(before);
  });

  it('is callable before any event', async () => {
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'pending' });
    expect(() => client.setConsent('granted')).not.toThrow();
    client.track(defined());
    await client.flush();
    expect(sentEvents(fetchMock)).toHaveLength(1);
  });

  it('reports the state it was given', () => {
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'pending' });
    for (const state of ['granted', 'denied', 'not_required', 'pending'] as const) {
      client.setConsent(state);
      expect(client.getConsent()).toBe(state);
    }
  });
});

describe('consent and the wire', () => {
  // The uploaded batch carries NO consent field. Consent governs whether this
  // SDK may store and send; once it has, the backend has no second question to
  // ask, so the assertion would be an unverified field nothing acts on.
  // Asserted rather than merely deleted,
  // because `consent` remains an SDK option and the natural assumption is that
  // it reaches us.
  for (const state of ['not_required', 'granted'] as const) {
    it(`sends no consent field under ${state}`, async () => {
      const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: state });
      client.track(defined());
      await client.flush();

      const batch = sentBatches(fetchMock)[0]!;
      expect(batch).not.toHaveProperty('consent');
      // The WHOLE key set, not just the absence above: a pinned list is what
      // makes a new envelope field a deliberate edit here rather than
      // something that appears unreviewed. `deviceIdMode` and `sessionIdMode`
      // are id PROVENANCE — which store minted the id and which rule cut the
      // session — and neither records a consent decision.
      expect(Object.keys(batch).sort()).toEqual([
        'clientSentTs',
        'deviceIdMode',
        'envelopeVersion',
        'events',
        'sessionIdMode',
      ]);
    });
  }
});

describe('teardown', () => {
  it('DISCARDS a pending buffer rather than flushing it', async () => {
    // Flushing an undecided buffer because the tab closed is precisely what the
    // gate was for — it would turn "no decision" into "sent anyway" at the one
    // moment nobody is watching.
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'pending' });
    client.track(defined());

    window.dispatchEvent(new Event('pagehide'));
    await Promise.resolve();

    expect(sentEvents(fetchMock)).toHaveLength(0);

    // And it is gone, not merely unsent: a later grant releases nothing.
    client.setConsent('granted');
    await client.flush();
    expect(sentEvents(fetchMock)).toHaveLength(0);
  });

  it('THE POSITIVE HALF: flushes on teardown when sending is permitted', async () => {
    // Without this, the assertion above would hold against a `pagehide`
    // handler that was never wired up at all.
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    client.track(defined());

    window.dispatchEvent(new Event('pagehide'));
    await vi.waitFor(() => expect(sentEvents(fetchMock)).toHaveLength(1));
  });
});

describe('a persisted queue is never flushed before consent permits it', () => {
  /**
   * This is the single most load-bearing gate in the SDK and it exists because
   * CONSENT STATE IS NOT PERSISTED — the customer's CMP asserts it on every page
   * load. So a durable queue is the one path by which a withdrawn visitor's
   * events could still upload, and from a DIFFERENT ORIGIN than the one
   * `setConsent('denied')` was called on, because `localStorage` is per-origin.
   */

  /** Put events in storage as if an earlier page load had queued them. */
  function seedQueue(names: string[]) {
    localStorage.setItem(
      'togo.queue',
      JSON.stringify(
        names.map((eventName, i) => ({
          eventName,
          clientEventTs: new Date().toISOString(),
          eventId: `seeded-${i}`,
          anonymousId: 'anon-earlier',
          deviceId: 'device-earlier',
          properties: {},
          sdk: { name: 'sdk-browser', version: '0.1.0' },
        })),
      ),
    );
  }

  it('sends nothing while pending, and does not even read the queue', async () => {
    seedQueue(['from_earlier_load']);
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'pending' });
    await client.flush();

    expect(sentEvents(fetchMock)).toHaveLength(0);
    // Still on disk, untouched — not consumed and then held in memory, which
    // would lose it if the page closed.
    expect(localStorage.getItem('togo.queue')).toContain('from_earlier_load');
  });

  it('THE POSITIVE HALF: the seeded queue IS delivered once granted', async () => {
    // Without this the assertion above would hold against an SDK that never
    // flushed a persisted queue at all — which would be silent, permanent data
    // loss rather than a gate.
    seedQueue(['from_earlier_load']);
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'pending' });
    await client.flush();
    expect(sentEvents(fetchMock)).toHaveLength(0);

    client.setConsent('granted');
    await client.flush();

    expect(sentEvents(fetchMock).map((e) => e.eventName)).toEqual(['from_earlier_load']);
  });

  it('DELETES a queue left on this origin when the state is already denied', async () => {
    // The cross-origin case, and the reason this is checked at construction
    // rather than only on transition: `setConsent('denied')` on `app.` cannot
    // reach `www.`'s localStorage, so `www.` must purge on its own next load.
    // Reading it and holding it would be just as wrong — the refusal has
    // already happened.
    seedQueue(['from_before_the_refusal']);
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'denied' });

    expect(localStorage.getItem('togo.queue')).toBeNull();

    // And granting later resurrects nothing.
    client.setConsent('granted');
    await client.flush();
    expect(sentEvents(fetchMock)).toHaveLength(0);
  });

  it('deletes the queue on withdrawal mid-session', async () => {
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'granted' });
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new Error('offline'))),
    );
    client.track(defined({ eventName: 'before_withdrawal' }));
    await client.flush();
    expect(localStorage.getItem('togo.queue')).toContain('before_withdrawal');

    client.setConsent('denied');
    expect(localStorage.getItem('togo.queue')).toBeNull();
  });

  it('writes NOTHING to the cookie jar while pending — including a probe', async () => {
    // The domain walk-up probe writes cookies and deletes them, so an earlier
    // version of this suite saw an empty jar and passed while `init()` was
    // touching the device before the banner was answered. ePrivacy governs
    // "storing information… in the terminal equipment"; a cookie deleted in the
    // same tick was still stored.
    //
    // So this watches the SETTER rather than the final state, and matches the
    // probe's own name — `_togo_probe`, which `togo.` does not cover.
    const original = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie')!;
    const writes: string[] = [];
    Object.defineProperty(document, 'cookie', {
      configurable: true,
      get: () => original.get!.call(document),
      set: (v: string) => {
        writes.push(v);
        original.set!.call(document, v);
      },
    });
    try {
      start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'pending' });
      expect(writes).toEqual([]);
    } finally {
      delete (document as unknown as Record<string, unknown>).cookie;
      Object.defineProperty(Document.prototype, 'cookie', original);
    }
  });

  it('THE POSITIVE HALF: it does probe once consent permits it', async () => {
    // Without this, the assertion above would hold against an SDK whose store
    // never worked at all.
    const original = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie')!;
    const writes: string[] = [];
    Object.defineProperty(document, 'cookie', {
      configurable: true,
      get: () => original.get!.call(document),
      set: (v: string) => {
        writes.push(v);
        original.set!.call(document, v);
      },
    });
    try {
      const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'pending' });
      client.setConsent('granted');
      client.track(defined());
      expect(writes.some((w) => w.startsWith('_togo_probe'))).toBe(true);
      expect(writes.some((w) => w.startsWith('togo.device_id'))).toBe(true);
    } finally {
      delete (document as unknown as Record<string, unknown>).cookie;
      Object.defineProperty(Document.prototype, 'cookie', original);
    }
  });

  it('makes NO request at all while pending, not even the credential check', async () => {
    // One rule — nothing leaves the device until a state permits it — rather
    // than a rule for events and an exception for the credential check.
    start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'pending' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('makes no request while denied either', async () => {
    start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'denied' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('THE POSITIVE HALF: it does verify the credential under the default', async () => {
    start({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    await vi.waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(`${ENDPOINT}/v1/key`, expect.anything()),
    );
  });

  it('does not re-queue an in-flight batch after a withdrawal', async () => {
    // The race: a flush is in flight when the visitor clicks Reject.
    // setConsent('denied') clears the queue, and the retry path would then
    // persist the already-taken batch straight back — events from before an
    // explicit refusal, uploaded on the next permitted load.
    let release: (r: Response) => void = () => {};
    const slow = vi.fn((url: string | URL) =>
      String(url).endsWith('/v1/key')
        ? Promise.resolve(new Response('{}', { status: 200 }))
        : new Promise<Response>((resolve) => {
            release = resolve;
          }),
    );
    vi.stubGlobal('fetch', slow);

    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'granted' });
    client.track(defined({ eventName: 'before_refusal' }));
    const inFlight = client.flush();

    client.setConsent('denied');
    // The server now fails the in-flight request, which is what reaches retry().
    release(new Response('', { status: 503 }));
    await inFlight;

    expect(localStorage.getItem('togo.queue')).toBeNull();
  });

  it('writes no queue at all while pending', async () => {
    // The buffer is memory, not storage. If a pending event reached the durable
    // queue it would be storage on a device that has not permitted any — and it
    // would survive the teardown discard.
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'pending' });
    client.track(defined());
    await client.flush();

    expect(localStorage.getItem('togo.queue')).toBeNull();
  });
});

describe('track(name) is not a consent bypass', () => {
  it('buffers while pending, like any other event', async () => {
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'pending' });

    client.track('Some Undefined Event');
    await client.flush();
    expect(sentEvents(fetchMock)).toHaveLength(0);

    client.setConsent('granted');
    await client.flush();
    expect(sentEvents(fetchMock)).toHaveLength(1);
  });

  it('is dropped while denied', async () => {
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT, consent: 'denied' });

    client.track('Some Undefined Event');
    await client.flush();
    expect(sentEvents(fetchMock)).toHaveLength(0);
  });
});
