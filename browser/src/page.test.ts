import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { InternalClient } from './client.js';
import { MAX_ENVELOPE_PROPERTY_VALUE_LENGTH, type RawEvent } from './envelope.js';
import { init as initClient } from './index.js';

/**
 * These tests are about what the client does with the customer's own calls, so
 * autocapture's page views would only be noise in every assertion. Its own
 * tests, in `autocapture.test.ts`, turn it on.
 */
const init: typeof initClient = (options) => initClient({ autocapture: false, ...options });
import { redactEmails } from './page.js';

/**
 * Page context, timezone and default properties through the real client.
 * jsdom's page is
 * `https://www.shop.example.com/` (vitest.config.ts); each case navigates with
 * `history.replaceState`, which is how a single-page app changes route.
 */

const KEY = 'togo_pkt_abc';
const ENDPOINT = 'https://ingest.test';

let fetchMock: ReturnType<typeof vi.fn>;
let live: InternalClient[] = [];

function start(options: Partial<Parameters<typeof init>[0]> = {}) {
  const client = init({ writeKey: KEY, endpoint: ENDPOINT, ...options }) as InternalClient;
  live.push(client);
  return client;
}

function sent(): RawEvent[] {
  return fetchMock.mock.calls
    .filter(([url]) => String(url).endsWith('/v1/events'))
    .flatMap(
      ([, request]) => JSON.parse(String((request as RequestInit).body)).events as RawEvent[],
    )
    .filter((event) => event.eventName !== '$session_started');
}

function referrer(value: string) {
  Object.defineProperty(document, 'referrer', { configurable: true, get: () => value });
}

beforeEach(() => {
  localStorage.clear();
  history.replaceState(null, '', '/');
  referrer('');
  fetchMock = vi.fn((url: string | URL) =>
    Promise.resolve(
      String(url).endsWith('/v1/key')
        ? new Response(JSON.stringify({ live: true, class: 'public_client' }), { status: 200 })
        : new Response(JSON.stringify({ accepted: 1 }), { status: 202 }),
    ),
  );
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  for (const client of live) client.stop();
  live = [];
  delete (document as unknown as Record<string, unknown>).referrer;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('redactEmails', () => {
  it.each([
    ['/parent@example.com/reset/tok_1', '/REDACTED_EMAIL/reset/tok_1'],
    ['/parent%40example.com/reset/tok_1', '/REDACTED_EMAIL/reset/tok_1'],
    ['/a/b@c.co.uk/x', '/a/REDACTED_EMAIL/x'],
    ['jane@example.com', 'REDACTED_EMAIL'],
    ['/one@a.io/two@b.io', '/REDACTED_EMAIL/REDACTED_EMAIL'],
    // A malformed escape elsewhere must not hide an encoded address.
    ['/%E0%A4%A/u/jane%40example.com', '/%E0%A4%A/u/REDACTED_EMAIL'],
    // Only the address is touched; the rest keeps the browser's spelling.
    ['/u/jane%40x.io/caf%C3%A9', '/u/REDACTED_EMAIL/caf%C3%A9'],
    ['/a%2Fb/jane%40x.io', '/a%2Fb/REDACTED_EMAIL'],
  ])('%s → %s', (input, output) => {
    expect(redactEmails(input)).toBe(output);
  });

  it.each(['/pricing', '/caf%C3%A9', '/@handle', '/a@b', '/%E0%A4%A'])(
    'leaves %s exactly as written',
    (input) => {
      expect(redactEmails(input)).toBe(input);
    },
  );
});

describe('page context', () => {
  it('sends origin + path, never the query string or the fragment', async () => {
    history.replaceState(null, '', '/pricing?email=a@b.co&utm_source=x#tok_9');
    const client = start();
    client.track('page_viewed');
    await client.flush();

    const [event] = sent();
    expect(event?.page?.url).toBe('https://www.shop.example.com/pricing');
    expect(event?.page?.path).toBe('/pricing');
    expect(event?.page?.utm).toEqual({ source: 'x' });
    expect(JSON.stringify(event)).not.toContain('a@b.co');
    expect(JSON.stringify(event)).not.toContain('tok_9');
  });

  it('reads only the five utm_* keys, by name', async () => {
    history.replaceState(
      null,
      '',
      '/?utm_source=s&utm_medium=m&utm_campaign=c&utm_term=t&utm_content=n&gclid=g&utm_other=o',
    );
    const client = start();
    client.track('page_viewed');
    await client.flush();
    expect(sent()[0]?.page?.utm).toEqual({
      source: 's',
      medium: 'm',
      campaign: 'c',
      term: 't',
      content: 'n',
    });
  });

  it('replaces an email address in the path, url, referrer and a utm value', async () => {
    history.replaceState(null, '', '/parent@example.com/reset/tok_1?utm_campaign=jane@example.com');
    referrer('https://mail.example.org/u/bob%40example.org/inbox?q=1');
    const client = start();
    client.track('page_viewed');
    await client.flush();

    const page = sent()[0]?.page;
    expect(page?.path).toBe('/REDACTED_EMAIL/reset/tok_1');
    expect(page?.url).toBe('https://www.shop.example.com/REDACTED_EMAIL/reset/tok_1');
    expect(page?.referrer).toBe('https://mail.example.org/u/REDACTED_EMAIL/inbox');
    expect(page?.utm).toEqual({ campaign: 'REDACTED_EMAIL' });
  });

  it('sends the referrer without its query string, and omits an empty one', async () => {
    referrer('https://news.example.org/post?id=7&ref=x');
    const first = start();
    first.track('page_viewed');
    await first.flush();
    expect(sent()[0]?.page?.referrer).toBe('https://news.example.org/post');

    fetchMock.mockClear();
    referrer('');
    const second = start();
    second.track('page_viewed');
    await second.flush();
    expect(sent()[0]?.page).not.toHaveProperty('referrer');
  });

  it('reads the path per event, and the referrer and campaign once per page load', async () => {
    // A single-page app: init() once, then pushState. A path read at init()
    // would credit every page view of the visit to the landing page.
    history.replaceState(null, '', '/landing?utm_source=newsletter');
    referrer('https://search.example.org/');
    const client = start();
    client.track('page_viewed');
    history.pushState(null, '', '/pricing');
    referrer('https://www.shop.example.com/landing');
    client.track('page_viewed');
    await client.flush();

    const [landing, pricing] = sent();
    expect(landing?.page?.path).toBe('/landing');
    expect(pricing?.page?.path).toBe('/pricing');
    expect(pricing?.page?.referrer).toBe('https://search.example.org/');
    expect(pricing?.page?.utm).toEqual({ source: 'newsletter' });
  });

  it('omits a field over the cap rather than truncating it', async () => {
    history.replaceState(null, '', `/${'a'.repeat(MAX_ENVELOPE_PROPERTY_VALUE_LENGTH)}`);
    const client = start();
    client.track('page_viewed');
    await client.flush();
    const page = sent()[0]?.page;
    expect(page).not.toHaveProperty('path');
    expect(page).not.toHaveProperty('url');
  });

  it('pageContext: false sends no page, and still sends the timezone', async () => {
    history.replaceState(null, '', '/pricing?utm_source=x');
    const client = start({ pageContext: false });
    client.track('page_viewed');
    await client.flush();
    const [event] = sent();
    expect(event).not.toHaveProperty('page');
    expect(event?.timezone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });

  it('a pending-consent event is released with the page it happened on', async () => {
    history.replaceState(null, '', '/landing');
    const client = start({ consent: 'pending' });
    client.track('page_viewed');
    history.pushState(null, '', '/settings');
    client.setConsent('granted');
    await client.flush();
    expect(sent()[0]?.page?.path).toBe('/landing');
  });
});

describe('timezone', () => {
  it('is an IANA name on every track() event', async () => {
    const client = start();
    client.track('page_viewed');
    client.track('signed_up');
    await client.flush();
    for (const event of sent()) {
      expect(event.timezone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    }
  });
});

describe('defaultProperties through the client', () => {
  it('stamps track() events — both forms — and never $identify or $set_person_properties', async () => {
    const client = start({ defaultProperties: { source: 'web', environment: 'prod' } });
    client.track('page_viewed', { page_type: 'landing' });
    client.track({ eventName: 'signed_up', eventVersion: 1, properties: { method: 'email' } });
    client.identify('user_1');
    client.setPersonProperties({ set: { plan: 'pro' } });
    await client.flush();

    const byName = Object.fromEntries(sent().map((event) => [event.eventName, event]));
    expect(byName.page_viewed?.properties).toEqual({
      source: 'web',
      environment: 'prod',
      page_type: 'landing',
    });
    expect(byName.signed_up?.properties).toEqual({
      source: 'web',
      environment: 'prod',
      method: 'email',
    });
    for (const name of ['$identify', '$set_person_properties']) {
      expect(byName[name]?.properties).toEqual({});
      expect(byName[name]).not.toHaveProperty('page');
      expect(byName[name]).not.toHaveProperty('timezone');
    }
  });

  it('survives reset(): the defaults describe the surface, not the person', async () => {
    const client = start({ defaultProperties: { source: 'web' } });
    client.identify('user_1');
    client.reset();
    client.track('page_viewed');
    await client.flush();
    expect(sent().find((e) => e.eventName === 'page_viewed')?.properties).toEqual({
      source: 'web',
    });
  });

  it('reports a merged map over the property cap', () => {
    const defaults = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`d${i}`, i]));
    const own = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`e${i}`, i]));
    const client = start({ defaultProperties: defaults });
    client.track('page_viewed', own);
    expect(vi.mocked(console.error).mock.calls.flat().join('\n')).toMatch(
      /"page_viewed" has 300 properties: .*first 256/,
    );
  });
});
