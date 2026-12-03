import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { InternalClient } from './client.js';
import type { TogoError } from './errors.js';
import type { DefinedEvent } from './defined.js';
import {
  MAX_ENVELOPE_PROPERTIES_PER_EVENT,
  MAX_ENVELOPE_PROPERTY_VALUE_LENGTH,
} from './envelope.js';
import { init } from './index.js';
import { capCount, capValues, keepProperties, truncateValue, type Cut } from './limits.js';

/**
 * The structural caps, through the client.
 *
 * A map over the property count keeps its first 256 keys in sort order,
 * and a string value over the length is cut: both
 * reported through `onError`, applied under a live key and sent whole under a
 * test key. `track()` never
 * throws, because an analytics call must not take down the handler it sits in.
 */

const TEST_KEY = 'togo_pkt_abc';
const LIVE_KEY = 'pk_live_abc';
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

function sentEvents(f: ReturnType<typeof mockFetch>) {
  return f.mock.calls
    .filter(([url]) => String(url).endsWith('/v1/events'))
    .flatMap(
      ([, i]) =>
        (JSON.parse(String((i as RequestInit).body)) as { events: Record<string, unknown>[] })
          .events,
    )
    .filter((event) => event['eventName'] !== '$session_started');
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

function start(options: Parameters<typeof init>[0]) {
  const client = init(options) as InternalClient;
  live.push(client);
  return client;
}

/** Let microtasks settle, so onError has run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  clearCookies();
  localStorage.clear();
  live = [];
  fetchMock = mockFetch();
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  for (const client of live) client.stop();
  live = [];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function overLongValue() {
  return { bio: 'x'.repeat(MAX_ENVELOPE_PROPERTY_VALUE_LENGTH + 1) };
}

/** `n` properties named `p000`, `p001`, … so sort order is numeric order. */
function wide(n: number) {
  const properties: Record<string, number> = {};
  for (let i = 0; i < n; i++) properties[`p${String(i).padStart(3, '0')}`] = i;
  return properties;
}

function tooManyProperties() {
  return wide(MAX_ENVELOPE_PROPERTIES_PER_EVENT + 1);
}

/** Every console.error line, joined, for matching. */
function errors(): string {
  return vi
    .mocked(console.error)
    .mock.calls.map(([m]) => String(m))
    .join('\n');
}

describe.each([TEST_KEY, LIVE_KEY])('under %s', (writeKey) => {
  it('reports a value over the length cap through onError — the property and the kept event — and never throws', async () => {
    const reported: TogoError[] = [];
    const client = start({ writeKey, endpoint: ENDPOINT, onError: (e) => void reported.push(e) });
    let id: string | undefined;
    expect(() => (id = client.track('Sign Up', overLongValue()))).not.toThrow();
    await settle();
    // The event is kept, so its id is the one to look up in Live View.
    expect(id).toBeDefined();
    expect(reported).toEqual([
      expect.objectContaining({
        code: 'envelope_property_value_too_long',
        eventName: 'Sign Up',
        eventIds: [id],
        property: 'bio',
      }),
    ]);
    // The length, never the value.
    expect(reported[0]!.message).not.toContain('x'.repeat(50));
  });

  it('names the event, the property and the cap, so the fix needs no docs lookup', () => {
    const client = start({ writeKey, endpoint: ENDPOINT });
    client.track('Sign Up', overLongValue());
    expect(errors()).toMatch(/"Sign Up" property "bio" is 1025 characters: /);
    expect(errors()).toMatch(new RegExp(`its first ${MAX_ENVELOPE_PROPERTY_VALUE_LENGTH} `));
  });

  it('reports once per event name and key — a long URL on every page view is one report', () => {
    const client = start({ writeKey, endpoint: ENDPOINT });
    client.track('Sign Up', overLongValue());
    client.track('Sign Up', overLongValue());
    expect(vi.mocked(console.error)).toHaveBeenCalledTimes(1);
    // The positive half: another event with the same key is its own report.
    client.track('Log In', overLongValue());
    expect(vi.mocked(console.error)).toHaveBeenCalledTimes(2);
  });

  it('leaves a value exactly AT the cap whole, and reports nothing', async () => {
    // The off-by-one that would otherwise ship: a `>=` would cut every legal
    // value of the maximum length.
    const client = start({ writeKey, endpoint: ENDPOINT });
    const value = 'x'.repeat(MAX_ENVELOPE_PROPERTY_VALUE_LENGTH);
    client.track(defined({ properties: { bio: value } }));
    await client.flush();
    expect(console.error).not.toHaveBeenCalled();
    expect((sentEvents(fetchMock)[0]!.properties as Record<string, string>).bio).toBe(value);
  });

  it('reports too many properties through onError — the kept event, the count and the names — and keeps the event', async () => {
    const reported: TogoError[] = [];
    const client = start({ writeKey, endpoint: ENDPOINT, onError: (e) => void reported.push(e) });
    let id: string | undefined;
    expect(() => (id = client.track('Checkout', wide(300)))).not.toThrow();
    await settle();
    expect(id).toBeDefined();
    expect(reported).toEqual([
      expect.objectContaining({
        code: 'envelope_properties_too_many',
        eventName: 'Checkout',
        eventIds: [id],
      }),
    ]);
    // About many properties, so no one `property`; the message names ten.
    expect(reported[0]!.property).toBeUndefined();
    expect(reported[0]!.message).toMatch(
      /"Checkout" has 300 properties: .*256 in sort order and (dropped|drops) p256, p257, .*p265 and 34 more \(envelope_properties_too_many\)/,
    );
  });

  it('reports once per event name — a spread object on every call is one report', () => {
    const client = start({ writeKey, endpoint: ENDPOINT });
    client.track('Checkout', tooManyProperties());
    client.track('Checkout', tooManyProperties());
    expect(vi.mocked(console.error)).toHaveBeenCalledTimes(1);
    client.track('Refund', tooManyProperties());
    expect(vi.mocked(console.error)).toHaveBeenCalledTimes(2);
  });

  it('accepts exactly the cap many properties, and reports nothing', () => {
    const client = start({ writeKey, endpoint: ENDPOINT });
    client.track(defined({ properties: wide(MAX_ENVELOPE_PROPERTIES_PER_EVENT) }));
    expect(console.error).not.toHaveBeenCalled();
  });

  it('checks before the consent gate, so a pending page still learns', () => {
    // The violation is about the payload, not about whether it is permitted to
    // leave the device.
    const client = start({ writeKey, endpoint: ENDPOINT, consent: 'pending' });
    client.track(defined({ properties: overLongValue() }));
    expect(errors()).toMatch(/envelope_property_value_too_long/);
  });
});

describe('what is sent, past the value length', () => {
  const value = 'x'.repeat(MAX_ENVELOPE_PROPERTY_VALUE_LENGTH + 500);

  it('a live key cuts the value to the cap, keeping the event and its other values', async () => {
    const client = start({ writeKey: LIVE_KEY, endpoint: ENDPOINT });
    client.track(defined({ properties: { bio: value, path: '/pricing' } }));
    await client.flush();
    const events = sentEvents(fetchMock);
    expect(events).toHaveLength(1);
    expect(events[0]!.properties).toEqual({
      bio: value.slice(0, MAX_ENVELOPE_PROPERTY_VALUE_LENGTH),
      path: '/pricing',
    });
    expect(errors()).toMatch(/"bio" is 1524 characters: cut to its first 1024 /);
  });

  it('a test key sends it whole, so the edge cuts it where verify_tracking shows the cut', async () => {
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    client.track(defined({ properties: { bio: value } }));
    await client.flush();
    expect((sentEvents(fetchMock)[0]!.properties as Record<string, string>).bio).toBe(value);
    expect(errors()).toMatch(/sent whole for verify_tracking; Togo keeps its first/);
  });

  it('a live key cuts a profile value in set and setOnce too', async () => {
    const client = start({ writeKey: LIVE_KEY, endpoint: ENDPOINT });
    client.setPersonProperties({ set: { bio: value }, setOnce: { first: value, plan: 'pro' } });
    await client.flush();
    const write = sentEvents(fetchMock).find((e) => e['personProperties'] !== undefined)!;
    expect(write['personProperties']).toEqual({
      set: { bio: value.slice(0, MAX_ENVELOPE_PROPERTY_VALUE_LENGTH) },
      setOnce: { first: value.slice(0, MAX_ENVELOPE_PROPERTY_VALUE_LENGTH), plan: 'pro' },
    });
  });
});

describe('what is sent, past 256 properties', () => {
  it('a live key keeps the first 256 in sort order, the event and its id', async () => {
    const client = start({ writeKey: LIVE_KEY, endpoint: ENDPOINT });
    client.track('Checkout', wide(300));
    await client.flush();
    const [event] = sentEvents(fetchMock);
    expect(Object.keys(event!.properties as object)).toEqual(Object.keys(wide(256)));
  });

  it('a test key sends all of them, so the edge drops the same keys where verify_tracking shows it', async () => {
    const client = start({ writeKey: TEST_KEY, endpoint: ENDPOINT });
    client.track('Checkout', wide(300));
    await client.flush();
    expect(Object.keys(sentEvents(fetchMock)[0]!.properties as object)).toHaveLength(300);
    expect(errors()).toMatch(/sent whole for verify_tracking; Togo keeps the first 256/);
  });

  it('counts the map before the name checks, so a dropped name is never also reported', async () => {
    // `$a` sorts first and is kept by the count, then dropped as reserved:
    // the edge counts it too, so the live key must.
    const reported: TogoError[] = [];
    const client = start({
      writeKey: LIVE_KEY,
      endpoint: ENDPOINT,
      onError: (e) => void reported.push(e),
    });
    client.track('Checkout', { ...wide(256), $a: 1 });
    await client.flush();
    const sent = Object.keys(sentEvents(fetchMock)[0]!.properties as object);
    expect(sent).toHaveLength(255);
    expect(sent).not.toContain('p255');
    expect(reported.map((e) => e.code).sort()).toEqual([
      'envelope_properties_too_many',
      'property_reserved',
    ]);
  });

  it('counts the merged defaults with the call, as the edge sees them', async () => {
    const client = start({
      writeKey: LIVE_KEY,
      endpoint: ENDPOINT,
      defaultProperties: { zz_default: 'x' },
    });
    client.track('Checkout', wide(256));
    await client.flush();
    const sent = sentEvents(fetchMock)[0]!.properties as Record<string, unknown>;
    expect(Object.keys(sent)).toHaveLength(256);
    expect(sent).not.toHaveProperty('zz_default');
  });

  it("a live key cuts each profile map on its own, counting set's $email with it", async () => {
    const client = start({ writeKey: LIVE_KEY, endpoint: ENDPOINT });
    const names = Object.keys(wide(300));
    client.setPersonProperties({
      email: 'a@b.co',
      set: wide(256),
      setOnce: wide(10),
      unset: names,
    });
    await client.flush();
    const write = sentEvents(fetchMock).find((e) => e['personProperties'] !== undefined)!;
    const ops = write['personProperties'] as {
      set: Record<string, unknown>;
      setOnce: Record<string, unknown>;
      unset: string[];
    };
    // `$email` sorts first, so it is kept and the last customer key is not.
    expect(Object.keys(ops.set)).toHaveLength(256);
    expect(ops.set).toHaveProperty('$email', 'a@b.co');
    expect(ops.set).not.toHaveProperty('p255');
    expect(Object.keys(ops.setOnce)).toHaveLength(10);
    expect(ops.unset).toEqual(names.slice(0, 256));
  });
});

describe('a long value on a key the cap drops (code-review on PR #232)', () => {
  it.each([TEST_KEY, LIVE_KEY])(
    'is reported as dropped, never also as cut, under %s — and a kept key is still cut',
    async (writeKey) => {
      const reported: TogoError[] = [];
      const client = start({ writeKey, endpoint: ENDPOINT, onError: (e) => void reported.push(e) });
      const long = 'x'.repeat(MAX_ENVELOPE_PROPERTY_VALUE_LENGTH + 1);
      // `a_url` sorts first and is kept; `zzz_url` sorts last and is dropped.
      client.track('Checkout', { ...wide(256), a_url: long, zzz_url: long });
      await settle();
      expect(reported.map((e) => [e.code, e.property]).sort()).toEqual([
        ['envelope_properties_too_many', undefined],
        ['envelope_property_value_too_long', 'a_url'],
      ]);
    },
  );
});

describe('the once-only keys of a cut and a drop never collide (code-review on PR #232)', () => {
  it('reports a drop on "promo" after a cut on "#promo"\'s property named "properties"', async () => {
    const reported: string[] = [];
    const client = start({
      writeKey: LIVE_KEY,
      endpoint: ENDPOINT,
      onError: (e) => void reported.push(e.code),
    });
    client.track('#promo', { properties: 'x'.repeat(MAX_ENVELOPE_PROPERTY_VALUE_LENGTH + 1) });
    client.track('promo', wide(300));
    await settle();
    expect(reported).toEqual(['envelope_property_value_too_long', 'envelope_properties_too_many']);
  });
});

describe("the platform's own names past 256", () => {
  it('keeps the email and name a profile write sets, however many names sort before them', async () => {
    const client = start({ writeKey: LIVE_KEY, endpoint: ENDPOINT });
    // `#` sorts before `$`: in a plain sort these 300 would push `$email` out.
    const set = Object.fromEntries(
      Array.from({ length: 300 }, (_, i) => [`#${String(i).padStart(4, '0')}`, i]),
    );
    client.setPersonProperties({ email: 'a@b.co', name: 'Ada', set });
    await client.flush();
    const write = sentEvents(fetchMock).find((e) => e['personProperties'] !== undefined)!;
    const kept = (write['personProperties'] as { set: Record<string, unknown> }).set;
    expect(Object.keys(kept)).toHaveLength(256);
    expect(kept).toMatchObject({ $email: 'a@b.co', $name: 'Ada' });
    expect(kept).not.toHaveProperty('#0254');
  });
});

describe('the once-only report (code-review on PR #231)', () => {
  it('is not used up by an event consent denied, so the first sent one is reported', async () => {
    const reported: TogoError[] = [];
    const client = start({
      writeKey: LIVE_KEY,
      endpoint: ENDPOINT,
      consent: 'denied',
      onError: (e) => void reported.push(e),
    });
    client.track('Sign Up', overLongValue());
    client.setConsent('granted');
    const id = client.track('Sign Up', overLongValue());
    await settle();
    expect(reported.map((e) => [e.code, e.eventIds])).toEqual([
      ['envelope_property_value_too_long', [id]],
    ]);
  });

  it('belongs to each client: one client reporting a cut does not silence another', async () => {
    const first: string[] = [];
    const second: string[] = [];
    start({
      writeKey: LIVE_KEY,
      endpoint: ENDPOINT,
      onError: (e) => void first.push(e.code),
    }).track('Sign Up', overLongValue());
    start({
      writeKey: TEST_KEY,
      endpoint: ENDPOINT,
      onError: (e) => void second.push(e.code),
    }).track('Sign Up', overLongValue());
    await settle();
    expect(first).toEqual(['envelope_property_value_too_long']);
    expect(second).toEqual(['envelope_property_value_too_long']);
  });
});

describe('the check functions report rather than throw', () => {
  it('collects a drop, leaving the report to the caller, and leaves a map within the cap as the same object', () => {
    // This is what keeps the production path incapable of throwing even if it
    // calls these by mistake: the module has no `throw` in it at all.
    const cuts: Cut[] = [];
    const within = wide(MAX_ENVELOPE_PROPERTIES_PER_EVENT);
    expect(capCount('e', within, LIVE_KEY, cuts)).toBe(within);
    expect(cuts).toEqual([]);
    expect(Object.keys(capCount('e', tooManyProperties(), LIVE_KEY, cuts))).toHaveLength(256);
    expect(cuts.map((cut) => cut[3])).toEqual(['envelope_properties_too_many']);
  });

  it('sorts by UTF-16 code unit, never by insertion order', () => {
    // Integer-like keys, which JavaScript iterates first, sort as strings, and
    // `$` precedes digits. A character outside the Basic Multilingual Plane
    // (0xD835…) sorts before a full-width letter (0xFF5A).
    const keys = [...Object.keys(wide(254)), 'ｚ', '𝒜', '10', '9'];
    expect(keepProperties(keys)?.dropped).toEqual(['𝒜', 'ｚ']);
    expect(keepProperties(keys)?.kept.slice(0, 2)).toEqual(['10', '9']);
  });

  it('cuts only strings, and leaves a map with nothing over the cap as the same object', () => {
    const values = { count: 999_999_999, flag: true, nothing: null, ok: 'short' };
    const cuts: unknown[] = [];
    expect(capValues('e', values, LIVE_KEY, [])).toBe(values);
    expect(cuts).toEqual([]);
  });

  it('never splits a surrogate pair', () => {
    const MAX = MAX_ENVELOPE_PROPERTY_VALUE_LENGTH;
    expect(truncateValue(`${'a'.repeat(MAX - 1)}😀tail`)).toBe('a'.repeat(MAX - 1));
    // The positive half: an emoji wholly inside the cap is kept.
    expect(truncateValue(`${'a'.repeat(MAX - 2)}😀tail`)).toBe(`${'a'.repeat(MAX - 2)}😀`);
  });
});
