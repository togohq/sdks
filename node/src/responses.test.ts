import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TogoError } from '../../browser/src/errors.js';
import { init } from './index.js';

/**
 * The shared response fixture: every answer an upload can get, and the outcome
 * every SDK owes it. The browser, iOS, Android and .NET suites loop over the
 * same file; this is Node's half, through a stubbed `fetch`. This SDK asks for
 * `redirect: 'manual'`, so a redirect reaches it as itself and it follows a
 * same-host 307 or 308 by hand — the `refuses` side of `byTransport`.
 */
interface Case {
  name: string;
  response: {
    status?: number;
    retryAfter?: number;
    thrown?: boolean;
    redirect?: number;
    to?: 'same-host' | 'same-host-other-port' | 'other-host';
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

const FIXTURE = JSON.parse(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '../../scenarios/fixtures/responses.json'),
    'utf8',
  ),
) as { cases: Case[] };

const WRITE_KEY = 'togo_pkl_0123456789abcdef0123456789abcdef';
const ENDPOINT = 'https://in.togohq.ai';

const MOVED = '/moved/v1/events';
const ELSEWHERE = '/elsewhere/v1/events';
const OTHER_PORT = '/other-port/v1/events';

function redirect(status: number, location: string): Response {
  return new Response(null, { status, headers: { Location: location } });
}

function plain(status: number, retryAfter?: number): Response {
  const headers = retryAfter ? { 'Retry-After': String(retryAfter) } : undefined;
  const body = status === 202 ? '{"accepted":1}' : status === 204 ? null : '';
  return new Response(body, { status, headers });
}

/**
 * The case's answer to the first `times` uploads, then 202. A redirect's target
 * is a path of its own, so a request that followed one is told apart from a
 * fresh upload; `uploads` holds only the fresh ones.
 */
function stubFetch(response: Case['response'], times: number) {
  const uploads: string[][] = [];
  const modes: (string | undefined)[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, request: RequestInit) => {
      if (url.endsWith('/v1/key')) return new Response('{"live":true}', { status: 200 });
      modes.push(request.redirect);
      const path = new URL(url).pathname;
      if (path === MOVED) {
        return response.loop ? redirect(307, `${ENDPOINT}${MOVED}`) : plain(response.then!);
      }
      if (path === ELSEWHERE || path === OTHER_PORT) return plain(response.then!);
      const body = JSON.parse(String(request.body)) as { events: { eventId: string }[] };
      uploads.push(body.events.map((event) => event.eventId));
      if (uploads.length > times) return plain(202);
      if (response.thrown) throw new TypeError('fetch failed');
      if (response.redirect !== undefined) {
        const to =
          response.to === 'same-host'
            ? `${ENDPOINT}${MOVED}`
            : response.to === 'same-host-other-port'
              ? `${ENDPOINT}:8443${OTHER_PORT}`
              : `https://elsewhere.example${ELSEWHERE}`;
        return redirect(response.redirect, to);
      }
      return plain(response.status!, response.retryAfter);
    }),
  );
  return { uploads, modes };
}

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.useFakeTimers();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const notTheEdge = () =>
  warn.mock.calls.filter(([message]) => String(message).includes('not 202')).length;

describe('the shared response fixture', () => {
  it('has the cases to loop over', () => {
    // A moved or emptied file would otherwise make every case below vanish and pass.
    expect(FIXTURE.cases.length).toBeGreaterThanOrEqual(15);
  });

  for (const c of FIXTURE.cases) {
    const expected = c.expect.byTransport?.refuses ?? c.expect;

    it(`${c.name}: ${expected.outcome}`, async () => {
      // Twice, so "warns once" is warning once over two such answers.
      const { uploads, modes } = stubFetch(c.response, expected.outcome === 'retry' ? 2 : 1);
      const errors: TogoError[] = [];
      const client = init({
        writeKey: WRITE_KEY,
        endpoint: ENDPOINT,
        onError: (e) => void errors.push(e),
      });
      client.track('order_paid', { plan: 'pro' }, { userId: 'alice' });

      // flush() retries a retryable answer itself, and the background retry
      // (or a 429's Retry-After) runs on the timers, so run them out.
      const flushing = client.flush();
      await vi.advanceTimersByTimeAsync(120_000);
      await flushing;
      await client.flush();
      const [first] = uploads;
      expect(first).toHaveLength(1);
      // Every request, the followed ones too, refuses fetch's own following.
      expect(new Set(modes)).toEqual(new Set(['manual']));

      switch (expected.outcome) {
        case 'delivered':
          expect(uploads).toHaveLength(1);
          expect(errors).toEqual([]);
          break;
        case 'retry':
          // The case's answer twice, then 202, and nothing after it.
          expect(uploads).toHaveLength(3);
          expect(uploads[2]).toEqual(first);
          expect(errors).toEqual([]);
          if (expected.warns) expect(notTheEdge()).toBe(1);
          break;
        case 'drop':
          expect(uploads).toHaveLength(1);
          expect(errors.map((e) => [e.code, e.eventIds])).toEqual([[expected.error, first]]);
          break;
        case 'disable':
          // Held in memory, never sent again by this process.
          expect(uploads).toHaveLength(1);
          expect(errors.map((e) => e.code)).toEqual([expected.error]);
          break;
        default:
          throw new Error(`no outcome for "${c.name}"`);
      }
      await client.shutdown();
    });
  }
});
