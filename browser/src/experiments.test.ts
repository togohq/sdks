import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { InternalClient } from './client.js';
import { EXPERIMENTS_KEY } from './experiments.js';
import { init } from './index.js';

/**
 * `getExperiment()`, through the client: the SDK cases of the experiments
 * specification. Each negative has its positive half — an assertion that nothing
 * was sent proves nothing until the same channel is shown to send: the channel that
 * must stay quiet is shown to carry the event once the condition changes.
 */

const LIVE = 'togo_pkl_exp';
const TEST = 'togo_pkt_exp';
const ASSIGN = 'https://assign.test';

type Answer = {
  status: string;
  variant: string | null;
  participating: boolean;
  unit?: 'anonymous_id' | 'user_id' | 'device_id';
};

let answers: Record<string, Answer>;
let maxAgeSeconds: number;
let live: InternalClient[] = [];

function fetchDouble() {
  return vi.fn((url: string | URL, init?: RequestInit) => {
    const href = String(url);
    if (href.endsWith('/v1/key')) {
      return Promise.resolve(
        new Response(JSON.stringify({ live: true, class: 'public_client' }), { status: 200 }),
      );
    }
    if (href.endsWith('/v1/assignments')) {
      // No names is the complete set, as the Worker answers it.
      const asked = (JSON.parse(String(init!.body)) as { experiments?: string[] }).experiments;
      const assignments = Object.fromEntries(
        (asked ?? Object.keys(answers)).map((name) => [
          name,
          answers[name] ?? { status: 'not_found', variant: null, participating: false },
        ]),
      );
      return Promise.resolve(
        new Response(
          JSON.stringify({ maxAgeSeconds, assignments, ...(asked ? {} : { complete: true }) }),
          { status: 200 },
        ),
      );
    }
    return Promise.resolve(new Response(JSON.stringify({ accepted: 1 }), { status: 202 }));
  });
}

let fetchMock: ReturnType<typeof fetchDouble>;

function assignmentRequests(): { experiments?: string[]; userId?: string }[] {
  return fetchMock.mock.calls
    .filter(([url]) => String(url).endsWith('/v1/assignments'))
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)));
}

/** The requests that asked by name: a test key's, and the one background ask per missing name. */
function namedRequests(): string[][] {
  return assignmentRequests().flatMap((request) =>
    request.experiments ? [request.experiments] : [],
  );
}

/** A complete answer, as the double sends it, for a response held back by a test. */
function completeResponse(): Response {
  return new Response(JSON.stringify({ maxAgeSeconds, assignments: answers, complete: true }), {
    status: 200,
  });
}

/** A fetch whose answer the test releases, and the release. */
function holdNextFetch(): (response: Response) => void {
  let release: (response: Response) => void = () => undefined;
  fetchMock.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        release = resolve;
      }),
  );
  return (response) => release(response);
}

function sentEvents(): Record<string, unknown>[] {
  return fetchMock.mock.calls
    .filter(([url]) => String(url).endsWith('/v1/events'))
    .flatMap(
      ([, init]) =>
        (JSON.parse(String((init as RequestInit).body)) as { events: Record<string, unknown>[] })
          .events,
    );
}

function entered(): Record<string, unknown>[] {
  return sentEvents().filter((event) => event['eventName'] === '$experiment_entered');
}

function start(options: Partial<Parameters<typeof init>[0]> = {}): InternalClient {
  const client = init({
    writeKey: LIVE,
    endpoint: 'https://ingest.test',
    assignEndpoint: ASSIGN,
    ...options,
  }) as InternalClient;
  live.push(client);
  return client;
}

function clearAll(): void {
  localStorage.clear();
  for (const pair of document.cookie.split(';')) {
    const name = pair.split('=')[0]?.trim();
    if (!name) continue;
    for (const d of ['', '; Domain=.example.com', '; Domain=.shop.example.com']) {
      document.cookie = `${name}=; Path=/; Max-Age=0${d}`;
    }
  }
}

beforeEach(() => {
  clearAll();
  answers = { cta: { status: 'active', variant: 'b', participating: true } };
  maxAgeSeconds = 3600;
  fetchMock = fetchDouble();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  for (const client of live) client.stop();
  live = [];
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the return contract', () => {
  it('returns the Worker’s answer', async () => {
    const client = start();
    await expect(client.getExperiment('cta')).resolves.toEqual({
      experiment: 'cta',
      status: 'active',
      variant: 'b',
      participating: true,
    });
  });

  it('never rejects: a network failure and a bad response resolve unavailable', async () => {
    const unavailable = {
      experiment: 'cta',
      status: 'unavailable',
      variant: null,
      participating: false,
    };
    fetchMock.mockRejectedValueOnce(new Error('offline')); // init()'s fetch, which the call joins.
    const client = start();
    await expect(client.getExperiment('cta')).resolves.toEqual(unavailable);
    fetchMock.mockResolvedValueOnce(new Response('nope', { status: 503 }));
    await expect(client.getExperiment('cta')).resolves.toEqual(unavailable);
    await expect(client.getExperiment('cta')).resolves.toMatchObject({ variant: 'b' });
  });

  it('resolves unavailable after 800 ms, and a later answer still fills the cache', async () => {
    vi.useFakeTimers();
    const release = holdNextFetch(); // init()'s fetch, which the call joins.
    const client = start();
    const call = client.getExperiment('cta');
    await vi.advanceTimersByTimeAsync(800);
    await expect(call).resolves.toMatchObject({ status: 'unavailable', variant: null });

    release(completeResponse());
    await vi.advanceTimersByTimeAsync(0);
    await expect(client.getExperiment('cta')).resolves.toMatchObject({
      status: 'active',
      variant: 'b',
    });
    expect(assignmentRequests()).toHaveLength(1);
  });

  it('init() asks once for every experiment, and every call answers from that one request', async () => {
    answers['hero'] = { status: 'active', variant: 'a', participating: true };
    const client = start();
    const results = await Promise.all([
      client.getExperiment('cta'),
      client.getExperiment('hero'),
      client.getExperiment('cta'),
    ]);
    expect(results.map((result) => result.variant)).toEqual(['b', 'a', 'b']);
    const requests = assignmentRequests();
    expect(requests).toHaveLength(1);
    expect(requests[0]).not.toHaveProperty('experiments');
  });

  it('answers not_found for a name that can never be defined, with no named request', async () => {
    const client = start();
    await expect(client.getExperiment('')).resolves.toMatchObject({
      status: 'not_found',
      variant: null,
    });
    expect(namedRequests()).toHaveLength(0);
  });
});

describe('experiments, the SDK cases', () => {
  it('1. pending consent sends no request and returns unavailable; granted then fetches', async () => {
    const client = start({ consent: 'pending' });
    await expect(client.getExperiment('cta')).resolves.toMatchObject({
      status: 'unavailable',
      variant: null,
    });
    expect(assignmentRequests()).toHaveLength(0);
    expect(localStorage.getItem(EXPERIMENTS_KEY)).toBeNull();

    client.setConsent('granted');
    await expect(client.getExperiment('cta')).resolves.toMatchObject({
      status: 'active',
      variant: 'b',
    });
    expect(assignmentRequests()).toHaveLength(1);
  });

  it('2. the exposure fires once, across repeat calls and across page loads', async () => {
    const first = start();
    await first.getExperiment('cta');
    await first.getExperiment('cta');
    first.stop();

    const second = start();
    await second.getExperiment('cta');
    await second.flush();
    expect(entered().map((event) => event['properties'])).toEqual([
      { experiment: 'cta', variant: 'b' },
    ]);
    // The second page load answered from the cache: its call made no request.
    expect(assignmentRequests()).toHaveLength(1);
  });

  it('3. a preload is not an exposure; the next call is, and costs no second request', async () => {
    const client = start({ experiments: ['cta'] });
    await vi.waitFor(() => expect(assignmentRequests()).toHaveLength(1));
    await client.flush();
    expect(entered()).toHaveLength(0);

    await client.getExperiment('cta');
    await client.flush();
    expect(entered()).toHaveLength(1);
    expect(assignmentRequests()).toHaveLength(1);
  });

  it('4. reset() clears the cache and stamp, and a new anonymous id enters again', async () => {
    const client = start();
    await client.getExperiment('cta');
    await client.flush();
    client.track('before');
    client.reset();
    client.track('after');
    await client.flush();
    const after = sentEvents().find((event) => event['eventName'] === 'after');
    expect(after?.['experiments']).toBeUndefined();

    await client.getExperiment('cta');
    await client.flush();
    expect(assignmentRequests()).toHaveLength(2);
    expect(entered()).toHaveLength(2);
  });

  it('counts a device once across reset(), and refetches it', async () => {
    answers['device_exp'] = {
      status: 'active',
      variant: 'b',
      participating: true,
      unit: 'device_id',
    };
    const client = start();
    await client.getExperiment('device_exp');
    await client.flush();
    expect(entered()).toHaveLength(1);

    client.reset();
    await client.getExperiment('device_exp');
    client.track('purchase');
    await client.flush();
    expect(assignmentRequests()).toHaveLength(2);
    expect(entered()).toHaveLength(1);
    // Still in the experiment, so still stamped.
    const purchase = sentEvents().find((event) => event['eventName'] === 'purchase');
    expect(purchase?.['experiments']).toEqual({ device_exp: 'b' });
  });

  it('counts a returning user once across logout, and a second user separately', async () => {
    answers['user_exp'] = { status: 'active', variant: 'b', participating: true, unit: 'user_id' };
    const client = start();
    client.identify('alice');
    await client.getExperiment('user_exp');
    await client.flush();
    expect(entered()).toHaveLength(1);

    client.reset();
    client.identify('alice');
    await client.getExperiment('user_exp');
    await client.flush();
    expect(entered()).toHaveLength(1);

    client.reset();
    client.identify('bob');
    await client.getExperiment('user_exp');
    await client.flush();
    expect(entered()).toHaveLength(2);
  });

  it('leaves no user id on the device after logout', async () => {
    answers['user_exp'] = { status: 'active', variant: 'b', participating: true, unit: 'user_id' };
    const client = start();
    client.identify('alice-distinctive-id');
    await client.getExperiment('user_exp');
    client.reset();
    expect(localStorage.getItem(EXPERIMENTS_KEY)).not.toContain('alice-distinctive-id');
  });

  it('forgets the entered record too when consent is withdrawn', async () => {
    const client = start();
    await client.getExperiment('cta');
    client.setConsent('denied');
    expect(localStorage.getItem(EXPERIMENTS_KEY)).toBeNull();
  });

  it('5. a non-participant is never stamped, and records no exposure', async () => {
    answers['out'] = { status: 'active', variant: 'a', participating: false };
    const client = start();
    await expect(client.getExperiment('out')).resolves.toMatchObject({
      variant: 'a',
      participating: false,
    });
    client.track('purchase');
    await client.flush();
    expect(entered()).toHaveLength(0);
    const purchase = sentEvents().find((event) => event['eventName'] === 'purchase');
    expect(purchase).toBeDefined();
    expect(purchase).not.toHaveProperty('experiments');
  });

  it('6. an event tracked before exposure carries no stamp, and the one after it does', async () => {
    const client = start();
    client.track('before');
    await client.getExperiment('cta');
    client.track('after');
    await client.flush();
    const byName = Object.fromEntries(sentEvents().map((event) => [event['eventName'], event]));
    expect(byName['before']).not.toHaveProperty('experiments');
    expect(byName['after']!['experiments']).toEqual({ cta: 'b' });
    // The exposure event itself is no later ordinary event.
    expect(byName['$experiment_entered']).not.toHaveProperty('experiments');
  });

  it('7. a finished experiment stops being stamped', async () => {
    const client = start();
    await client.getExperiment('cta');
    client.track('stamped');
    await client.flush();

    answers['cta'] = { status: 'finished', variant: 'b', participating: false };
    maxAgeSeconds = 0;
    fetchMock.mockClear();
    // Age the cached set past its life, as a later session would find it.
    const doc = JSON.parse(localStorage.getItem(EXPERIMENTS_KEY)!);
    doc.e.cta.ttl = 0;
    doc.c.ttl = 0;
    localStorage.setItem(EXPERIMENTS_KEY, JSON.stringify(doc));

    // A stale entry answers at once and refreshes; the refresh reports finished.
    await expect(client.getExperiment('cta')).resolves.toMatchObject({ status: 'active' });
    await vi.waitFor(() => expect(assignmentRequests()).toHaveLength(1));
    await vi.waitFor(() => {
      expect(JSON.parse(localStorage.getItem(EXPERIMENTS_KEY)!).x.cta).toBeUndefined();
    });

    client.track('unstamped');
    await client.flush();
    const byName = Object.fromEntries(sentEvents().map((event) => [event['eventName'], event]));
    expect(byName['unstamped']).not.toHaveProperty('experiments');
  });

  it('7b. a page that never calls getExperiment still ends the stamp, off a track()', async () => {
    const client = start();
    await client.getExperiment('cta');
    await client.flush();
    client.stop();
    fetchMock.mockClear();
    answers['cta'] = { status: 'finished', variant: 'b', participating: false };
    const doc = JSON.parse(localStorage.getItem(EXPERIMENTS_KEY)!);
    doc.e.cta.ttl = 0;
    doc.c.ttl = 0;
    localStorage.setItem(EXPERIMENTS_KEY, JSON.stringify(doc));

    const next = start();
    next.track('first_event');
    await vi.waitFor(() => expect(assignmentRequests()).toHaveLength(1));
    await vi.waitFor(() => {
      expect(JSON.parse(localStorage.getItem(EXPERIMENTS_KEY)!).x.cta).toBeUndefined();
    });
    next.track('second_event');
    await next.flush();
    const byName = Object.fromEntries(sentEvents().map((event) => [event['eventName'], event]));
    expect(byName['first_event']!['experiments']).toEqual({ cta: 'b' });
    expect(byName['second_event']).not.toHaveProperty('experiments');
  });

  it('8. a second page load inside one session does not refetch; a new session does', async () => {
    const first = start();
    first.track('open_session');
    await first.getExperiment('cta');
    first.stop();

    const second = start();
    await second.getExperiment('cta');
    expect(assignmentRequests()).toHaveLength(1);
    second.stop();

    // Past the 30-minute idle window, on the only clock a session reads.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 31 * 60_000 });

    const third = start();
    await third.getExperiment('cta');
    await vi.waitFor(() => expect(assignmentRequests()).toHaveLength(2));
  });

  it('9. identify() refetches, and a user_id experiment then returns an assignment', async () => {
    answers['pro'] = { status: 'active', variant: 'a', participating: false };
    const client = start();
    await client.getExperiment('pro');

    answers['pro'] = { status: 'active', variant: 'b', participating: true };
    client.identify('user_1');
    await expect(client.getExperiment('pro')).resolves.toMatchObject({
      variant: 'b',
      participating: true,
    });
    const requests = assignmentRequests();
    expect(requests).toHaveLength(2);
    expect(requests[1]!.userId).toBe('user_1');
  });

  it('10. under a test key, forcing a second variant returns it and records a second event', async () => {
    const client = start({ writeKey: TEST });
    await expect(client.getExperiment('cta')).resolves.toMatchObject({ variant: 'b' });
    await client.getExperiment('cta');
    await client.flush();
    expect(entered()).toHaveLength(1);

    answers['cta'] = { status: 'draft', variant: 'c', participating: true };
    await expect(client.getExperiment('cta')).resolves.toMatchObject({ variant: 'c' });
    client.track('purchase');
    await client.flush();

    expect(assignmentRequests()).toHaveLength(3);
    expect(entered().map((event) => (event['properties'] as { variant: string }).variant)).toEqual([
      'b',
      'c',
    ]);
    const purchase = sentEvents().find((event) => event['eventName'] === 'purchase');
    expect(purchase!['experiments']).toEqual({ cta: 'c' });
    // Nothing persisted under a test key.
    expect(localStorage.getItem(EXPERIMENTS_KEY)).toBeNull();
  });
});

describe('the complete set', () => {
  it('answers a listed and an unlisted experiment after init() with no further request', async () => {
    answers['unlisted'] = { status: 'active', variant: 'x', participating: true };
    const client = start({ experiments: ['cta'] });
    client.track('page_shown');
    await vi.waitFor(() => expect(assignmentRequests()).toHaveLength(1));
    await expect(client.getExperiment('cta')).resolves.toMatchObject({ variant: 'b' });
    await expect(client.getExperiment('unlisted')).resolves.toMatchObject({ variant: 'x' });
    expect(assignmentRequests()).toHaveLength(1);
  });

  it('identify() fetches at once; a user_id call before it lands waits for it', async () => {
    answers['pro'] = { status: 'active', variant: 'a', participating: false, unit: 'user_id' };
    const client = start();
    await client.getExperiment('pro'); // The anonymous set is in.

    answers['pro'] = { status: 'active', variant: 'b', participating: true, unit: 'user_id' };
    const release = holdNextFetch();
    client.identify('member_1');
    // Sent by identify() itself, before any call asks.
    expect(assignmentRequests()).toHaveLength(2);
    const call = client.getExperiment('pro');
    release(completeResponse());
    await expect(call).resolves.toMatchObject({ variant: 'b', participating: true });
    const requests = assignmentRequests();
    expect(requests).toHaveLength(2);
    expect(requests[1]).toMatchObject({ userId: 'member_1' });
    expect(requests[1]).not.toHaveProperty('experiments');
  });

  it('an anonymous fetch still in flight at identify() never fills the member’s cache', async () => {
    answers['pro'] = { status: 'active', variant: 'a', participating: true, unit: 'user_id' };
    const releaseAnonymous = holdNextFetch();
    const client = start(); // The page's first ids: its complete fetch goes now.
    expect(assignmentRequests()).toHaveLength(1);
    const releaseMember = holdNextFetch();
    client.identify('member_1');
    // The anonymous answer lands after identify(), carrying the anonymous variant.
    releaseAnonymous(completeResponse());
    await vi.waitFor(() => expect(assignmentRequests()).toHaveLength(2));
    expect(JSON.parse(localStorage.getItem(EXPERIMENTS_KEY) ?? '{"e":{}}').e).toEqual({});

    answers['pro'] = { status: 'active', variant: 'b', participating: true, unit: 'user_id' };
    releaseMember(completeResponse());
    await expect(client.getExperiment('pro')).resolves.toMatchObject({ variant: 'b' });
  });

  it('a name missing from a complete set is not_found at once, and asked by name once', async () => {
    const client = start();
    await client.getExperiment('cta');
    const release = holdNextFetch(); // The background ask, held: the caller must not wait on it.
    await expect(client.getExperiment('draft_in_prod')).resolves.toMatchObject({
      status: 'not_found',
      variant: null,
    });
    await expect(client.getExperiment('draft_in_prod')).resolves.toMatchObject({
      status: 'not_found',
    });
    expect(namedRequests()).toEqual([['draft_in_prod']]);
    release(
      new Response(
        JSON.stringify({
          maxAgeSeconds,
          assignments: {
            draft_in_prod: { status: 'not_found', variant: null, participating: false },
          },
        }),
        { status: 200 },
      ),
    );
    await vi.waitFor(() =>
      expect(JSON.parse(localStorage.getItem(EXPERIMENTS_KEY)!).e.draft_in_prod).toBeDefined(),
    );
    await client.getExperiment('draft_in_prod');
    expect(namedRequests()).toEqual([['draft_in_prod']]);
  });

  it('an experiment started after the set was fetched stays not_found for the session', async () => {
    const client = start();
    await client.getExperiment('cta');
    // Started since: the background ask is answered with a variant…
    answers['late'] = { status: 'active', variant: 'b', participating: true };
    await expect(client.getExperiment('late')).resolves.toMatchObject({ status: 'not_found' });
    await vi.waitFor(() => expect(namedRequests()).toEqual([['late']]));
    await new Promise((resolve) => setTimeout(resolve, 0));
    // …which never turns a visitor who was shown the default into one in the test.
    await expect(client.getExperiment('late')).resolves.toMatchObject({
      status: 'not_found',
      participating: false,
    });
    await client.flush();
    expect(
      entered().map((event) => (event['properties'] as { experiment: string }).experiment),
    ).toEqual(['cta']);
  });

  it('never answers not_found from a set the service did not mark complete', async () => {
    // A Worker that predates the complete set answers without the flag.
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ maxAgeSeconds, assignments: {} }), { status: 200 }),
    );
    const client = start();
    await expect(client.getExperiment('cta')).resolves.toMatchObject({ status: 'unavailable' });
  });

  it('regression 2026-12-27: a first fetch slower than 800 ms still serves the next call', async () => {
    vi.useFakeTimers();
    answers['install_path'] = {
      status: 'active',
      variant: 'one_command',
      participating: true,
      unit: 'user_id',
    };
    const release = holdNextFetch();
    const client = start(); // The dashboard: no list of names.
    // A click while the first connection is still being made gets the default…
    const early = client.getExperiment('install_path');
    await vi.advanceTimersByTimeAsync(800);
    await expect(early).resolves.toMatchObject({ status: 'unavailable' });
    // …the answer lands at 1.5 s, and the next click is answered from it.
    await vi.advanceTimersByTimeAsync(700);
    release(completeResponse());
    await vi.advanceTimersByTimeAsync(0);
    await expect(client.getExperiment('install_path')).resolves.toMatchObject({
      variant: 'one_command',
      participating: true,
    });
    expect(assignmentRequests()).toHaveLength(1);
    await client.flush();
    expect(entered()).toHaveLength(1);
  });

  it('a call made while the fetch is in flight joins it rather than asking again', async () => {
    vi.useFakeTimers();
    const client = start();
    const release = holdNextFetch();
    const first = client.getExperiment('cta');
    await vi.advanceTimersByTimeAsync(300);
    const second = client.getExperiment('cta');
    await vi.advanceTimersByTimeAsync(200);
    release(completeResponse());
    await vi.advanceTimersByTimeAsync(0);
    await expect(first).resolves.toMatchObject({ variant: 'b' });
    await expect(second).resolves.toMatchObject({ variant: 'b' });
    expect(assignmentRequests()).toHaveLength(1);
  });

  it('fetches nothing under pending consent, and fetches once granted', async () => {
    const client = start({ consent: 'pending' });
    await Promise.resolve();
    expect(assignmentRequests()).toHaveLength(0);
    client.setConsent('granted');
    client.track('page_shown'); // Held while pending, so it is no write until now.
    await vi.waitFor(() => expect(assignmentRequests()).toHaveLength(1));
    expect(assignmentRequests()[0]).not.toHaveProperty('experiments');
  });

  it('a new visitor: init() mints the ids and asks at once, with no event or call', async () => {
    // Autocapture off, so nothing but init() itself can be what asked.
    const client = start({ autocapture: false });
    expect(client.getAnonymousId()).toBeTruthy();
    expect(assignmentRequests()).toHaveLength(1);
    client.track('page_shown');
    await client.getExperiment('cta');
    expect(assignmentRequests()).toHaveLength(1);
  });

  it('a prerendered new visitor: nothing minted or asked until the page is shown', async () => {
    Object.defineProperty(document, 'prerendering', { configurable: true, value: true });
    try {
      const client = start({ autocapture: false });
      expect(client.getAnonymousId()).toBeUndefined();
      expect(assignmentRequests()).toHaveLength(0);
      Object.defineProperty(document, 'prerendering', { configurable: true, value: false });
      document.dispatchEvent(new Event('prerenderingchange'));
      expect(client.getAnonymousId()).toBeTruthy();
      expect(assignmentRequests()).toHaveLength(1);
    } finally {
      delete (document as { prerendering?: boolean }).prerendering;
    }
  });

  it('pending consent: init() mints nothing, and granting mints and asks', async () => {
    const client = start({ consent: 'pending', autocapture: false });
    expect(client.getAnonymousId()).toBeUndefined();
    expect(document.cookie).not.toContain('togo.');
    client.setConsent('granted');
    expect(client.getAnonymousId()).toBeTruthy();
    await vi.waitFor(() => expect(assignmentRequests()).toHaveLength(1));
  });

  it('a returning visitor: init() asks at once, before any event or call', async () => {
    start().track('page_shown');
    await vi.waitFor(() => expect(assignmentRequests()).toHaveLength(1));
    // A new session, as the next visit would be.
    localStorage.clear();
    const stored = document.cookie;
    expect(stored).not.toBe('');
    fetchMock.mockClear();
    start({ autocapture: false });
    expect(assignmentRequests()).toHaveLength(1);
  });

  it('fetches nothing under denied consent', async () => {
    start({ consent: 'denied' });
    await Promise.resolve();
    expect(assignmentRequests()).toHaveLength(0);
  });

  it('reset() fetches the next visitor’s set at once', async () => {
    const client = start();
    await client.getExperiment('cta');
    const before = client.getAnonymousId();
    client.reset();
    await vi.waitFor(() => expect(assignmentRequests()).toHaveLength(2));
    expect(assignmentRequests()[1]!).not.toHaveProperty('userId');
    expect(client.getAnonymousId()).not.toBe(before);
  });

  it('a test key makes no complete fetch and asks by name on every call', async () => {
    const client = start({ writeKey: TEST });
    await Promise.resolve();
    expect(assignmentRequests()).toHaveLength(0);
    await client.getExperiment('cta');
    await client.getExperiment('cta');
    expect(namedRequests()).toEqual([['cta'], ['cta']]);
  });
});

describe('recording', () => {
  it('a queued offline event keeps the stamp it was tracked with', async () => {
    const client = start();
    await client.getExperiment('cta');
    client.track('offline_click');
    answers['cta'] = { status: 'finished', variant: 'b', participating: false };
    const doc = JSON.parse(localStorage.getItem(EXPERIMENTS_KEY)!);
    doc.x = {};
    localStorage.setItem(EXPERIMENTS_KEY, JSON.stringify(doc));
    await client.flush();
    const event = sentEvents().find((e) => e['eventName'] === 'offline_click');
    expect(event!['experiments']).toEqual({ cta: 'b' });
  });

  it('caps a device’s stamp below the edge, rather than having the event refused', async () => {
    const client = start();
    const doc = {
      a: client.getAnonymousId() ?? '',
      e: {},
      x: Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`exp_${i}`, 'b'])),
    };
    await client.getExperiment('cta');
    doc.a = client.getAnonymousId()!;
    localStorage.setItem(EXPERIMENTS_KEY, JSON.stringify(doc));
    client.track('purchase');
    await client.flush();
    const purchase = sentEvents().find((event) => event['eventName'] === 'purchase');
    expect(Object.keys(purchase!['experiments'] as object)).toHaveLength(64);
  });

  it('deletes the cache on withdrawal, and the next call sends nothing', async () => {
    const client = start();
    await client.getExperiment('cta');
    expect(localStorage.getItem(EXPERIMENTS_KEY)).not.toBeNull();

    client.setConsent('denied');
    expect(localStorage.getItem(EXPERIMENTS_KEY)).toBeNull();
    fetchMock.mockClear();
    await expect(client.getExperiment('cta')).resolves.toMatchObject({ status: 'unavailable' });
    expect(assignmentRequests()).toHaveLength(0);
  });

  it('a track($experiment_entered) by a customer is dropped', async () => {
    const client = start({ writeKey: TEST });
    expect(
      client.track('$experiment_entered', { experiment: 'cta', variant: 'b' }),
    ).toBeUndefined();
    await client.flush();
    expect(entered()).toHaveLength(0);
  });

  it('a disabled client answers unavailable and sends nothing', async () => {
    const client = start({ writeKey: 'not-a-key' });
    await expect(client.getExperiment('cta')).resolves.toMatchObject({ status: 'unavailable' });
    expect(assignmentRequests()).toHaveLength(0);
  });
});
