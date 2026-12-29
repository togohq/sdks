import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TogoError } from './errors.js';
import { init as initClient } from './index.js';

/**
 * The shared response fixture: every answer an upload can get, and the outcome
 * every SDK owes it. The iOS, Android and .NET suites loop over the same file
 * through their own fake transports; this is the browser's half, through a
 * stubbed `fetch`, which follows every redirect itself — so a redirect reaches
 * this SDK as the answer its target gave, flagged `redirected`.
 */
interface Case {
  name: string;
  response: {
    status?: number;
    retryAfter?: number;
    thrown?: boolean;
    redirect?: number;
    to?: 'same-host' | 'other-host';
    then?: number;
    loop?: boolean;
  };
  expect: Expectation & { byTransport?: { follows: Expectation; refuses: Expectation } };
}
interface Expectation {
  outcome?: 'delivered' | 'retry' | 'drop' | 'disable';
  error?: string;
  warns?: boolean;
}

// A path, not a `URL`: jsdom replaces the global `URL`, which `readFileSync` refuses.
const FIXTURE = JSON.parse(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '../../scenarios/fixtures/responses.json'),
    'utf8',
  ),
) as { cases: Case[] };

const KEY = 'pk_test_abc';
const ENDPOINT = 'https://ingest.test';

const init: typeof initClient = (options) => initClient({ autocapture: false, ...options });

/** What `fetch` resolves to, or rejects with, for one answer of the case. */
function answer(response: Case['response']): Promise<Response> {
  if (response.thrown) return Promise.reject(new TypeError('Failed to fetch'));
  if (response.redirect !== undefined) {
    // fetch gives up on a redirect that never ends with a network error.
    if (response.loop) return Promise.reject(new TypeError('redirect count exceeded'));
    const target =
      response.to === 'same-host'
        ? `${ENDPOINT}/moved/v1/events`
        : 'https://elsewhere.example/v1/events';
    const followed = new Response(response.then === 204 ? null : '', { status: response.then });
    Object.defineProperty(followed, 'redirected', { value: true });
    Object.defineProperty(followed, 'url', { value: target });
    return Promise.resolve(followed);
  }
  const status = response.status!;
  const headers = response.retryAfter ? { 'Retry-After': String(response.retryAfter) } : undefined;
  const body = status === 202 ? JSON.stringify({ accepted: 1 }) : status === 204 ? null : '';
  return Promise.resolve(new Response(body, { status, headers }));
}

/** The case's answer for the first `times` uploads, then 202 for every one after. */
function stubFetch(response: Case['response'], times: number) {
  let answered = 0;
  const mock = vi.fn((url: string | URL) => {
    if (String(url).endsWith('/v1/key')) {
      return Promise.resolve(new Response(JSON.stringify({ live: true }), { status: 200 }));
    }
    // The experiments fetch a page makes once it has ids: not an upload.
    if (String(url).endsWith('/v1/assignments')) {
      return Promise.resolve(new Response('{"maxAgeSeconds":0,"assignments":{},"complete":true}'));
    }
    answered += 1;
    return answered <= times
      ? answer(response)
      : Promise.resolve(new Response(JSON.stringify({ accepted: 1 }), { status: 202 }));
  });
  vi.stubGlobal('fetch', mock);
  return mock;
}

function uploads(mock: ReturnType<typeof stubFetch>): string[][] {
  return mock.mock.calls
    .filter(([url]) => String(url).endsWith('/v1/events'))
    .map(([, request]) =>
      (
        JSON.parse(String((request as RequestInit).body)) as { events: { eventId: string }[] }
      ).events.map((event) => event.eventId),
    );
}

/** onError runs on a microtask, after the call that caused it. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  for (const name of document.cookie.split(';').map((c) => c.split('=')[0].trim())) {
    if (name) document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
  }
  localStorage.clear();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const notTheEdge = () =>
  warn.mock.calls.filter(([message]) => String(message).includes('not 202')).length;

describe('the shared response fixture', () => {
  it('has the cases to loop over', () => {
    // A moved or emptied file would otherwise make every case below vanish and pass.
    expect(FIXTURE.cases.length).toBeGreaterThanOrEqual(15);
  });

  for (const c of FIXTURE.cases) {
    const expected = c.expect.byTransport?.follows ?? c.expect;

    it(`${c.name}: ${expected.outcome}`, async () => {
      // Twice, so "warns once" is warning once over two such answers.
      const mock = stubFetch(c.response, expected.outcome === 'retry' ? 2 : 1);
      const errors: TogoError[] = [];
      const client = init({
        writeKey: KEY,
        endpoint: ENDPOINT,
        onError: (e) => void errors.push(e),
      });
      client.track('song_played', { level: 3 });
      await client.flush();
      await settle();
      // The event, and `$session_started` before it when this is the session's first.
      const [first] = uploads(mock);
      expect(first.length).toBeGreaterThan(0);

      switch (expected.outcome) {
        case 'delivered': {
          await client.flush();
          expect(uploads(mock)).toHaveLength(1);
          expect(errors).toEqual([]);
          break;
        }
        case 'retry': {
          await client.flush(); // the second answer like the first
          await client.flush(); // then 202
          await client.flush(); // and nothing left to send
          await settle();
          const sent = uploads(mock);
          expect(sent).toHaveLength(3);
          expect(sent[2]).toEqual(first);
          expect(errors).toEqual([]);
          if (expected.warns) expect(notTheEdge()).toBe(1);
          break;
        }
        case 'drop': {
          await client.flush();
          expect(uploads(mock)).toHaveLength(1);
          expect(errors.map((e) => [e.code, e.eventIds])).toEqual([[expected.error, first]]);
          break;
        }
        case 'disable': {
          await client.flush();
          expect(uploads(mock)).toHaveLength(1);
          expect(errors.map((e) => e.code)).toEqual([expected.error]);
          // Kept on this device: the next page load sends it.
          const next = stubFetch({ status: 202 }, 1);
          await init({ writeKey: KEY, endpoint: ENDPOINT }).flush();
          expect(uploads(next)[0]).toContain(first[0]);
          break;
        }
        default:
          throw new Error(`no outcome for "${c.name}"`);
      }
    });
  }
});
