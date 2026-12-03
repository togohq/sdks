import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ClientOptions, InternalClient } from './client.js';
import { init } from './index.js';
import { TUNING } from './tuning.js';

/**
 * Web autocapture: `$page_viewed` and `$page_left`, through the real client
 * against a fetch double. The numbered cases (in each test name) are the specification's test cases.
 */

const TEST_KEY = 'pk_test_abc';
const ENDPOINT = 'https://ingest.test';

type Sent = { eventName: string; properties: Record<string, unknown>; [key: string]: unknown };

let fetchMock: ReturnType<typeof vi.fn>;
let clients: InternalClient[];

function mockFetch() {
  return vi.fn((url: string | URL) =>
    Promise.resolve(
      String(url).endsWith('/v1/key')
        ? new Response(JSON.stringify({ live: true, class: 'public_client' }), { status: 200 })
        : new Response(JSON.stringify({ accepted: 1 }), { status: 202 }),
    ),
  );
}

function uploads(): { events: Sent[] }[] {
  return fetchMock.mock.calls
    .filter(([url]) => String(url).endsWith('/v1/events'))
    .map(([, request]) => JSON.parse(String((request as RequestInit).body)));
}

/**
 * Every event received, once: a page-close send and a later flush can carry the
 * same event, which the edge keeps once by its id.
 */
function sent(): Sent[] {
  const seen = new Set<unknown>();
  return uploads()
    .flatMap((batch) => batch.events)
    .filter((event) => !seen.has(event['eventId']) && seen.add(event['eventId']));
}

const names = () => sent().map((event) => event.eventName);
const ofName = (name: string) => sent().filter((event) => event.eventName === name);

/** A client with a long flush interval, so a test decides when events leave. */
function start(options: Partial<ClientOptions> = {}): InternalClient {
  const client = init(
    Object.assign(
      { writeKey: TEST_KEY, endpoint: ENDPOINT, ...options },
      { [TUNING]: { flushIntervalMs: 60_000 } },
    ),
  ) as InternalClient;
  clients.push(client);
  return client;
}

/** Let the deferred first view and any send settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** The document's scroll geometry, as a layout engine would report it. */
function layout(geometry: { scrollTop?: number; clientHeight: number; scrollHeight: number }) {
  const element = document.documentElement;
  for (const [key, value] of Object.entries({ scrollTop: 0, ...geometry }))
    Object.defineProperty(element, key, { configurable: true, value });
}

function scrollTo(scrollTop: number) {
  Object.defineProperty(document.documentElement, 'scrollTop', {
    configurable: true,
    value: scrollTop,
  });
  document.dispatchEvent(new Event('scroll'));
}

function visibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
  document.dispatchEvent(new Event('visibilitychange'));
}

function pagehide() {
  globalThis.dispatchEvent(new Event('pagehide'));
}

function pageshow(persisted: boolean) {
  const event = new Event('pageshow');
  Object.defineProperty(event, 'persisted', { value: persisted });
  globalThis.dispatchEvent(event);
}

beforeEach(() => {
  localStorage.clear();
  for (const pair of document.cookie.split(';')) {
    const name = pair.split('=')[0]?.trim();
    if (!name) continue;
    for (const domain of ['', '; Domain=.example.com', '; Domain=.shop.example.com'])
      document.cookie = `${name}=; Path=/; Max-Age=0${domain}`;
  }
  history.replaceState(null, '', '/');
  visibility('visible');
  layout({ clientHeight: 1_000, scrollHeight: 3_000 });
  fetchMock = mockFetch();
  vi.stubGlobal('fetch', fetchMock);
  clients = [];
});

afterEach(() => {
  for (const client of clients) client.stop?.();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (document as { prerendering?: boolean }).prerendering;
});

describe('$page_viewed', () => {
  it('sends exactly one per load, with page context (1)', async () => {
    history.replaceState(null, '', '/pricing?utm_source=x#plans');
    const client = start();
    await settle();
    await client.flush();
    const views = ofName('$page_viewed');
    expect(views).toHaveLength(1);
    expect(views[0]!['page']).toMatchObject({ path: '/pricing' });
    expect(views[0]!.properties).toEqual({});
    // It opened the session, so the session's start precedes it.
    expect(names()).toEqual(['$session_started', '$page_viewed']);
  });

  it('waits for a prerender to end, and mints no session meanwhile (2)', async () => {
    Object.defineProperty(document, 'prerendering', { configurable: true, value: true });
    const client = start();
    await settle();
    await client.flush();
    expect(names()).toEqual([]);
    expect(client.getSessionId()).toBeUndefined();

    Object.defineProperty(document, 'prerendering', { configurable: true, value: false });
    document.dispatchEvent(new Event('prerenderingchange'));
    await client.flush();
    expect(names()).toEqual(['$session_started', '$page_viewed']);
  });

  it('sends nothing for a change of only the query or fragment (3, 15)', async () => {
    const client = start();
    await settle();
    history.pushState(null, '', '/?tab=2');
    history.replaceState(null, '', '/#section');
    globalThis.dispatchEvent(new PopStateEvent('popstate'));
    await client.flush();
    expect(ofName('$page_viewed')).toHaveLength(1);
    expect(ofName('$page_left')).toHaveLength(0);
  });

  it('autocapture: false sends nothing and leaves history unpatched (4, 16)', async () => {
    const before = history.pushState;
    const client = start({ autocapture: false });
    await settle();
    expect(history.pushState).toBe(before);
    history.pushState(null, '', '/next');
    pagehide();
    await client.flush();
    expect(names()).toEqual([]);
  });

  it('per-event false turns off only that event (4)', async () => {
    const client = start({ autocapture: { pageViewed: false } });
    await settle();
    pagehide();
    await settle();
    expect(names()).toContain('$page_left');
    expect(names()).not.toContain('$page_viewed');

    fetchMock.mockClear();
    const other = start({ autocapture: { pageLeft: false } });
    await settle();
    pagehide();
    await other.flush();
    expect(names()).toContain('$page_viewed');
    expect(names()).not.toContain('$page_left');
    void client;
  });

  it('buffers under pending, and a granted release carries the page it was captured on (5)', async () => {
    history.replaceState(null, '', '/landing');
    const client = start({ consent: 'pending' });
    await settle();
    history.pushState(null, '', '/second');
    expect(names()).toEqual([]);
    client.setConsent('granted');
    await client.flush();
    const views = ofName('$page_viewed');
    expect(views.map((view) => (view['page'] as { path: string }).path)).toEqual([
      '/landing',
      '/second',
    ]);
    const left = ofName('$page_left');
    expect((left[0]!['page'] as { path: string }).path).toBe('/landing');
  });

  it('discards the pending buffer at pagehide, $page_left included (5, 17)', async () => {
    const client = start({ consent: 'pending' });
    await settle();
    pagehide();
    client.setConsent('granted');
    await client.flush();
    expect(names()).toEqual([]);
  });

  it('cannot be sent by a customer, under either key class (6)', async () => {
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const writeKey of [TEST_KEY, 'pk_live_abc']) {
      const client = start({
        writeKey,
        autocapture: false,
        onError: (error) => void errors.push(error.code),
      });
      expect(client.track('$page_viewed')).toBeUndefined();
      expect(client.track('$page_left')).toBeUndefined();
      await client.flush();
    }
    expect(names()).toEqual([]);
    expect(errors.filter((code) => code === 'event_name_reserved')).toHaveLength(4);
  });

  it('sends a second view on a back/forward-cache restore, and one $page_left per view (9, 12)', async () => {
    const client = start();
    await settle();
    pagehide();
    pageshow(true);
    pagehide();
    pageshow(false);
    pagehide();
    await settle();
    await client.flush();
    expect(ofName('$page_viewed')).toHaveLength(2);
    expect(ofName('$page_left')).toHaveLength(2);
  });
});

describe('$page_left', () => {
  it('excludes hidden time: visible 10 s, hidden 60 s, visible 5 s is 15,000 (13)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const client = start();
    await settle();
    vi.advanceTimersByTime(10_000);
    visibility('hidden');
    vi.advanceTimersByTime(60_000);
    visibility('visible');
    vi.advanceTimersByTime(5_000);
    pagehide();
    await settle();
    void client;
    expect(ofName('$page_left')[0]!.properties['visible_duration_ms']).toBe(15_000);
  });

  it('keeps the deepest point, as the worked example reads it (14)', async () => {
    // The desktop column: 3,000 px page, 1,000 px screen, read to 2,000 px.
    const client = start();
    await settle();
    scrollTo(1_000);
    scrollTo(200);
    pagehide();
    await settle();
    void client;
    expect(ofName('$page_left')[0]!.properties).toMatchObject({
      max_scroll_page_percent: 66.7,
      viewport_page_percent: 33.3,
    });
  });

  it('reads 100.0 for a page that fits the screen (14)', async () => {
    layout({ clientHeight: 1_000, scrollHeight: 1_000 });
    start();
    await settle();
    pagehide();
    await settle();
    expect(ofName('$page_left')[0]!.properties).toMatchObject({
      max_scroll_page_percent: 100,
      viewport_page_percent: 100,
    });
  });

  it('keeps both values from the moment of maximum depth when the page grows after (14)', async () => {
    start();
    await settle();
    scrollTo(1_000);
    // A lazy image below the fold doubles the page.
    layout({ scrollTop: 1_000, clientHeight: 1_000, scrollHeight: 6_000 });
    pagehide();
    await settle();
    expect(ofName('$page_left')[0]!.properties).toMatchObject({
      max_scroll_page_percent: 66.7,
      viewport_page_percent: 33.3,
    });
  });

  it('never reads a viewport below 0.1, and omits both when nothing can be measured (14)', async () => {
    layout({ clientHeight: 10, scrollHeight: 100_000 });
    start();
    await settle();
    pagehide();
    await settle();
    expect(ofName('$page_left')[0]!.properties['viewport_page_percent']).toBe(0.1);

    fetchMock.mockClear();
    layout({ clientHeight: 0, scrollHeight: 0 });
    start();
    await settle();
    pagehide();
    await settle();
    const properties = ofName('$page_left')[0]!.properties;
    expect(properties).not.toHaveProperty('max_scroll_page_percent');
    expect(properties).not.toHaveProperty('viewport_page_percent');
  });

  it('omits the depth when an element scrolled and the document cannot (Risk 8)', async () => {
    layout({ clientHeight: 1_000, scrollHeight: 1_000 });
    start();
    await settle();
    const inner = document.createElement('div');
    Object.defineProperty(inner, 'clientHeight', { value: 900 });
    Object.defineProperty(inner, 'scrollHeight', { value: 5_000 });
    document.body.append(inner);
    inner.dispatchEvent(new Event('scroll', { bubbles: true }));
    pagehide();
    await settle();
    inner.remove();
    expect(ofName('$page_left')[0]!.properties).not.toHaveProperty('max_scroll_page_percent');
  });

  it('keeps a short page’s depth when only a carousel or a code block scrolled (code-review)', async () => {
    layout({ clientHeight: 1_000, scrollHeight: 1_000 });
    start();
    await settle();
    // A horizontal carousel: nothing to scroll vertically.
    const carousel = document.createElement('div');
    Object.defineProperty(carousel, 'clientHeight', { value: 300 });
    Object.defineProperty(carousel, 'scrollHeight', { value: 300 });
    // A small code block that does scroll vertically.
    const code = document.createElement('pre');
    Object.defineProperty(code, 'clientHeight', { value: 200 });
    Object.defineProperty(code, 'scrollHeight', { value: 800 });
    document.body.append(carousel, code);
    carousel.dispatchEvent(new Event('scroll'));
    code.dispatchEvent(new Event('scroll'));
    pagehide();
    await settle();
    carousel.remove();
    code.remove();
    expect(ofName('$page_left')[0]!.properties).toMatchObject({ max_scroll_page_percent: 100 });
  });

  it('does not start a new view with the old page’s depth on a change of path (code-review)', async () => {
    start();
    await settle();
    scrollTo(2_000);
    // The old page, scrolled to its bottom, is still in place as the path changes.
    history.pushState(null, '', '/next');
    // The router renders the new page and scrolls it to its top.
    scrollTo(0);
    pagehide();
    await settle();
    const depth = Object.fromEntries(
      ofName('$page_left').map((event) => [
        (event['page'] as { path: string }).path,
        event.properties['max_scroll_page_percent'],
      ]),
    );
    expect(depth).toEqual({ '/': 100, '/next': 33.3 });
  });

  it('ends a view on a change of path with its own depth, not the next page’s (code-review)', async () => {
    start();
    await settle();
    scrollTo(1_000);
    // A router that renders the next page — one that fits the screen —
    // before it updates history.
    layout({ clientHeight: 1_000, scrollHeight: 1_000 });
    history.pushState(null, '', '/short');
    pagehide();
    await settle();
    const first = ofName('$page_left').find(
      (event) => (event['page'] as { path: string }).path === '/',
    )!;
    expect(first.properties).toMatchObject({
      max_scroll_page_percent: 66.7,
      viewport_page_percent: 33.3,
    });
  });

  it('on a change of path, ends the old view with the OLD page, then starts the new one (15)', async () => {
    history.replaceState(null, '', '/from');
    const client = start();
    await settle();
    history.pushState(null, '', '/to');
    history.pushState(null, '', '/back');
    history.back();
    await client.flush();
    const flow = sent()
      .filter((event) => event.eventName !== '$session_started')
      .map((event) => `${event.eventName} ${(event['page'] as { path: string }).path}`);
    expect(flow.slice(0, 4)).toEqual([
      '$page_viewed /from',
      '$page_left /from',
      '$page_viewed /to',
      '$page_left /to',
    ]);
  });

  it('carries its view’s session and is never session activity (P2-D5)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const client = start();
    await settle();
    const session = client.getSessionId();
    // Idle past the 30-minute timeout, then the tab closes.
    vi.advanceTimersByTime(31 * 60_000);
    pagehide();
    await settle();
    const left = ofName('$page_left');
    expect(left[0]!['sessionId']).toBe(session);
    expect(ofName('$session_started')).toHaveLength(1);
    // Nothing was extended: the session is still over.
    expect(client.getSessionId()).toBeUndefined();
  });

  it('stops when the client is disabled: no listener, history unwrapped (code-review)', async () => {
    const original = history.pushState;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    start({ writeKey: 'not-a-key' });
    await settle();
    expect(history.pushState).toBe(original);
    pagehide();
    await settle();
    expect(names()).toEqual([]);
  });

  it('calls the original history method and returns its value (16)', async () => {
    const original = history.pushState;
    const client = start();
    await settle();
    expect(history.pushState(null, '', '/x')).toBeUndefined();
    expect(location.pathname).toBe('/x');
    client.stop?.();
    // Unwrapped on stop.
    expect(history.pushState).toBe(original);
  });
});

describe('the page-close batch leads with $page_left (P2-D5, 18)', () => {
  const huge = () =>
    Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`p${i}`, 'x'.repeat(1_000)]));
  /** The page-close send: the last upload, which must use `keepalive`. */
  const closeBatch = () => {
    const call = fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/v1/events')).at(-1);
    expect((call?.[1] as RequestInit | undefined)?.keepalive).toBe(true);
    return call
      ? (JSON.parse(String((call[1] as RequestInit).body)) as { events: Sent[] }).events.map(
          (event) => event.eventName,
        )
      : [];
  };

  it('behind a queued event over 57,952 bytes', async () => {
    const client = start();
    await settle();
    client.track('huge', huge());
    pagehide();
    await settle();
    expect(closeBatch()[0]).toBe('$page_left');
    expect(closeBatch()).not.toContain('huge');
  });

  it('behind 60 queued events, with no ordinary send started at close', async () => {
    // Offline: every upload fails, so every event stays queued, and no send is
    // in flight when the page closes — the moment an enqueue at the batch size
    // would start an ordinary send of its own.
    fetchMock.mockImplementation((url: string | URL) =>
      String(url).endsWith('/v1/key')
        ? Promise.resolve(new Response('{"live":true}', { status: 200 }))
        : Promise.reject(new TypeError('offline')),
    );
    const client = start();
    await settle();
    for (let i = 0; i < 60; i += 1) client.track(`e${i}`);
    await settle();
    const sends = () =>
      fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/v1/events')).length;
    const before = sends();
    pagehide();
    await settle();
    // One send at close, the page-close one: no ordinary send beside it.
    expect(sends()).toBe(before + 1);
    expect(closeBatch()[0]).toBe('$page_left');
    expect(closeBatch()).toHaveLength(50);
    void client;
  });

  it('behind 57,952 bytes of smaller events', async () => {
    const client = start();
    await settle();
    for (let i = 0; i < 30; i += 1)
      client.track(`e${i}`, { blob: 'x'.repeat(1_000), b: 'y'.repeat(1_000) });
    pagehide();
    await settle();
    expect(closeBatch()[0]).toBe('$page_left');
    // What it left behind stays queued: an explicit flush still has events.
    fetchMock.mockClear();
    await client.flush();
    expect(sent().length).toBeGreaterThan(0);
  });
});
