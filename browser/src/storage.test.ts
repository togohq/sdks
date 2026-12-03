import { CookieJar, JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createStore, eraseAll, STORED_KEYS } from './storage.js';

/**
 * The jsdom URL is `https://www.shop.example.com/` (see `vitest.config.ts`), so
 * the probe has a real walk-up to do: `.www.shop.example.com` and
 * `.shop.example.com` are accepted on the way to `.example.com`, and `.com` is
 * refused by the public suffix list. A two-label host would let a probe that
 * simply returned its first candidate pass every assertion below.
 */
const WIDEST = '.example.com';

function clearCookies() {
  for (const pair of document.cookie.split(';')) {
    const name = pair.split('=')[0]?.trim();
    if (!name) continue;
    for (const d of ['', `; Domain=${WIDEST}`, '; Domain=.shop.example.com']) {
      document.cookie = `${name}=; Path=/; Max-Age=0${d}`;
    }
  }
}

/** Every `Set-Cookie`-shaped string the code handed to `document.cookie`. */
function recordWrites() {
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
  return {
    writes,
    restore: () => {
      delete (document as unknown as Record<string, unknown>).cookie;
      Object.defineProperty(Document.prototype, 'cookie', original);
    },
  };
}

beforeEach(() => {
  clearCookies();
  localStorage.clear();
});
afterEach(() => vi.restoreAllMocks());

describe('the domain walk-up probe', () => {
  it('scopes the cookie to the widest domain the browser accepts', () => {
    // The entire point: `www.customer.com` → `app.customer.com` is the most
    // common place one visitor silently becomes two, and this is what prevents
    // it. The probe stops where the public suffix list says it must WITHOUT the
    // SDK carrying the PSL — megabytes against a 15 KB budget.
    const store = createStore({}, 'tok');
    expect(store.domain).toBe(WIDEST);
  });

  it('never scopes to a public suffix', () => {
    const store = createStore({}, 'tok');
    expect(store.domain).not.toBe('.com');
  });

  it('leaves no probe cookie behind', () => {
    // Each candidate's cookie must be deleted before the next is tested, or a
    // leftover from the narrower domain is still readable when the wider one is
    // tried and EVERY candidate reports success. The probe would then return
    // the wrong answer with no symptom — so this is not tidiness, it is the
    // correctness condition.
    createStore({}, 'tok');
    expect(document.cookie).not.toContain('_togo_probe');
  });

  it('honours an explicit cookieDomain without probing', () => {
    const { writes, restore } = recordWrites();
    try {
      const store = createStore({ cookieDomain: '.shop.example.com' }, 'tok');
      expect(store.domain).toBe('.shop.example.com');
      // One read/write verification write pair, not a walk-up.
      expect(writes.filter((w) => w.includes('_togo_probe=tok0'))).toHaveLength(0);
    } finally {
      restore();
    }
  });

  it('falls back to a host-only cookie on a single-label host', () => {
    // `localhost`, an intranet name, an IP address. A `Domain` attribute is
    // refused or meaningless, and host-only is the correct answer rather than
    // an error.
    vi.spyOn(globalThis, 'location', 'get').mockReturnValue({
      ...location,
      hostname: 'localhost',
      protocol: 'http:',
    } as Location);

    const store = createStore({}, 'tok');
    expect(store.domain).toBeUndefined();
    expect(store.persistent).toBe(true);
  });
});

describe('cookie attributes', () => {
  function attributesFor(options: Parameters<typeof createStore>[0] = {}) {
    const { writes, restore } = recordWrites();
    try {
      const store = createStore(options, 'tok');
      store.write('togo.device_id', 'device-1');
      return writes.find((w) => w.startsWith('togo.device_id=device-1'))!;
    } finally {
      restore();
    }
  }

  it('sets Path=/ so the cookie is readable from every route', () => {
    expect(attributesFor()).toContain('Path=/');
  });

  it('sets a 400-day Max-Age', () => {
    // Chrome caps cookie lifetime at 400 days regardless, so this is the
    // ceiling rather than an ambition.
    expect(attributesFor()).toContain(`Max-Age=${400 * 24 * 60 * 60}`);
  });

  it('defaults to SameSite=Lax', () => {
    expect(attributesFor()).toContain('SameSite=Lax');
  });

  it('sets Secure on an https page', () => {
    expect(attributesFor()).toContain('Secure');
  });

  it('forces Secure when SameSite=None, which the browser requires', () => {
    // `None` without `Secure` is dropped outright by the browser, so leaving it
    // to the caller to remember means a silently identifier-less visitor.
    expect(attributesFor({ cookieSameSite: 'None' })).toMatch(/SameSite=None.*Secure/);
  });

  it('never sets HttpOnly, because the SDK has to read it', () => {
    expect(attributesFor()).not.toContain('HttpOnly');
  });

  it('round-trips a value through the jar', () => {
    const store = createStore({}, 'tok');
    store.write('togo.anonymous_id', 'anon-1');
    expect(store.read('togo.anonymous_id')).toBe('anon-1');
  });

  it('round-trips a value needing encoding', () => {
    const store = createStore({}, 'tok');
    store.write('togo.session', '{"id":"s 1"}');
    expect(store.read('togo.session')).toBe('{"id":"s 1"}');
  });
});

describe('the withdrawal set', () => {
  it('clearAll deletes every key in STORED_KEYS', () => {
    // Asserted against the exported list rather than a hand-written subset,
    // which is the withdrawal rule made structural: adding a key to the list is
    // what makes withdrawal delete it, so the two cannot drift. Our own marketing
    // site carries a legacy key in its own forget() purely because that rule did
    // not exist.
    const store = createStore({}, 'tok');
    for (const { key } of STORED_KEYS) store.write(key, `value-for-${key}`);
    for (const { key } of STORED_KEYS) expect(store.read(key)).toBe(`value-for-${key}`);

    store.clearAll();

    for (const { key } of STORED_KEYS) expect(store.read(key)).toBeUndefined();
  });

  it('lists every key, with its substrate', () => {
    // A positive assertion on the CONTENTS, not only on the delete loop. The
    // test above would pass just as happily against an empty list, which is
    // exactly the shape of assertion this repository has been bitten by.
    //
    // The substrate column is what makes withdrawal
    // span both stores without a second list: clearAll() dispatches on it.
    expect([...STORED_KEYS]).toEqual([
      { key: 'togo.device_id', substrate: 'cookie' },
      { key: 'togo.anonymous_id', substrate: 'cookie' },
      // The signed-in user survives a
      // reload, and withdrawal deletes it with the rest.
      { key: 'togo.user_id', substrate: 'cookie' },
      { key: 'togo.session', substrate: 'cookie' },
      { key: 'togo.queue', substrate: 'local' },
      // Beside the queue, for the same reason: per-origin is fine for what is
      // derivable, and withdrawal deletes it with the rest.
      { key: 'togo.experiments', substrate: 'local' },
    ]);
  });

  it('clearAll reaches localStorage, not only the cookie jar', () => {
    // The asymmetry is the risk: three keys in one store and one in another, so
    // a delete loop that only knew about cookies would pass every assertion
    // above except this one.
    const store = createStore({}, 'tok');
    store.write('togo.queue', '[{"eventId":"x"}]');
    expect(localStorage.getItem('togo.queue')).toBeTruthy();

    store.clearAll();

    expect(localStorage.getItem('togo.queue')).toBeNull();
    expect(store.read('togo.queue')).toBeUndefined();
  });

  it('deletes on the host-only domain as well as the resolved one', () => {
    // If the resolved domain changed since the value was written — the customer
    // pinned cookieDomain, or moved to a different subdomain — a
    // single-domain delete silently misses, and the whole point of the
    // withdrawal set is that it deletes everything rather than most things.
    const { writes, restore } = recordWrites();
    try {
      createStore({}, 'tok').clearAll();
      const deviceDeletes = writes.filter(
        (w) => w.startsWith('togo.device_id=;') && w.includes('Max-Age=0'),
      );
      expect(deviceDeletes.some((w) => w.includes(`Domain=${WIDEST}`))).toBe(true);
      expect(deviceDeletes.some((w) => !w.includes('Domain='))).toBe(true);
    } finally {
      restore();
    }
  });
});

describe('a jar that cannot persist', () => {
  /** Accepts writes and stores nothing — the silent shape, not the throwing one. */
  function silentJar() {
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

  it('reports itself as not persistent rather than silently reading nothing', () => {
    // The failure mode being avoided: a store the SDK believes in that holds
    // nothing, so every read returns undefined and every id is re-minted
    // without anything saying why.
    const jar = silentJar();
    try {
      expect(createStore({}, 'tok').persistent).toBe(false);
    } finally {
      jar.restore();
    }
  });

  it('still reads back what it was given, in memory', () => {
    const jar = silentJar();
    try {
      const store = createStore({}, 'tok');
      store.write('togo.device_id', 'device-1');
      expect(store.read('togo.device_id')).toBe('device-1');
    } finally {
      jar.restore();
    }
  });

  it('clearAll works in the degraded path too', () => {
    const jar = silentJar();
    try {
      const store = createStore({}, 'tok');
      store.write('togo.device_id', 'device-1');
      store.clearAll();
      expect(store.read('togo.device_id')).toBeUndefined();
    } finally {
      jar.restore();
    }
  });

  it('throws nothing when the jar raises on access', () => {
    const original = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie')!;
    Object.defineProperty(document, 'cookie', {
      configurable: true,
      get: () => {
        throw new Error('blocked');
      },
      set: () => {
        throw new Error('blocked');
      },
    });
    try {
      expect(() => {
        const store = createStore({}, 'tok');
        store.write('togo.device_id', 'device-1');
        store.read('togo.device_id');
        store.clearAll();
      }).not.toThrow();
    } finally {
      delete (document as unknown as Record<string, unknown>).cookie;
      Object.defineProperty(Document.prototype, 'cookie', original);
    }
  });
});

describe('the thing the cookie is actually for', () => {
  /**
   * `www.` and `app.` are ONE visitor, asserted end to end rather than inferred
   * from the `Domain` attribute.
   *
   * Two jsdom windows on sibling subdomains sharing one cookie jar — which is
   * what a browser is. This is the most common place in this whole product
   * where one visitor silently becomes two: with `localStorage`, which is
   * per-ORIGIN, the two reads below would return different ids, new-user counts
   * would inflate, every funnel crossing the boundary would never complete, and
   * nothing in the data would say why. The asymmetry — a silently wrong answer
   * against a visible cost — is why the SDK picks the
   * cookie: its cost is ~100 bytes a request, visible and bounded, and it
   * corrupts nothing.
   */
  function windowOn(hostname: string, jar: CookieJar) {
    const dom = new JSDOM('', { url: `https://${hostname}/`, cookieJar: jar });
    return dom.window;
  }

  function withWindow<T>(win: Window & typeof globalThis, fn: () => T): T {
    const document_ = globalThis.document;
    const location_ = globalThis.location;
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: win.document,
    });
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      value: win.location,
    });
    try {
      return fn();
    } finally {
      Object.defineProperty(globalThis, 'document', { configurable: true, value: document_ });
      Object.defineProperty(globalThis, 'location', { configurable: true, value: location_ });
    }
  }

  it('reads the same identifier from a sibling subdomain', () => {
    const jar = new CookieJar();
    const www = windowOn('www.shop.example.com', jar) as unknown as Window & typeof globalThis;
    const app = windowOn('app.shop.example.com', jar) as unknown as Window & typeof globalThis;

    const written = withWindow(www, () => {
      const store = createStore({}, 'tok');
      expect(store.domain).toBe(WIDEST);
      store.write('togo.device_id', 'device-1');
      return store.read('togo.device_id');
    });

    const readBack = withWindow(app, () => createStore({}, 'tok').read('togo.device_id'));

    expect(written).toBe('device-1');
    expect(readBack).toBe('device-1');
  });

  it('does NOT cross to a different registrable domain', () => {
    // A cookie is cross-subdomain, not cross-domain. `customer.com` →
    // `customer.io` needs link decoration, which is deliberately out of scope —
    // and claiming otherwise in documentation would be the false claim.
    const jar = new CookieJar();
    const here = windowOn('www.shop.example.com', jar) as unknown as Window & typeof globalThis;
    const elsewhere = windowOn('www.other.test', jar) as unknown as Window & typeof globalThis;

    withWindow(here, () => createStore({}, 'tok').write('togo.device_id', 'device-1'));
    const readBack = withWindow(elsewhere, () => createStore({}, 'tok').read('togo.device_id'));

    expect(readBack).toBeUndefined();
  });
});

describe('eraseAll — withdrawal without a store', () => {
  it('deletes every key with no store instance and no probe', () => {
    // Withdrawal must not depend on being able to CONSTRUCT a store. Building
    // one runs the domain probe, which writes cookies — so a withdrawal that
    // required it would write to the device in service of a refusal, and under
    // `denied` the store is deliberately never created at all. That was a real
    // regression: gating the store on consent silently turned the
    // construction-time purge into a no-op.
    const seed = createStore({}, 'tok');
    for (const { key } of STORED_KEYS) seed.write(key, 'value');
    for (const { key, substrate } of STORED_KEYS) {
      if (substrate === 'cookie') expect(document.cookie).toContain(key);
      else expect(localStorage.getItem(key)).toBe('value');
    }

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
      eraseAll();
    } finally {
      delete (document as unknown as Record<string, unknown>).cookie;
      Object.defineProperty(Document.prototype, 'cookie', original);
    }

    for (const { key, substrate } of STORED_KEYS) {
      if (substrate === 'cookie') expect(document.cookie).not.toContain(key);
      else expect(localStorage.getItem(key)).toBeNull();
    }
    // And it probed for nothing on the way.
    expect(writes.some((w) => w.startsWith('_togo_probe'))).toBe(false);
  });

  it('aims a deletion at every domain suffix, not just the resolved one', () => {
    // More thorough than the resolved domain alone, which would miss a cookie
    // written under a different `cookieDomain` in an earlier session. A
    // deletion aimed at a domain holding nothing is a no-op, so over-deleting
    // costs nothing.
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
      eraseAll();
    } finally {
      delete (document as unknown as Record<string, unknown>).cookie;
      Object.defineProperty(Document.prototype, 'cookie', original);
    }

    const deviceDeletes = writes.filter((w) => w.startsWith('togo.device_id='));
    expect(deviceDeletes.some((w) => !w.includes('Domain='))).toBe(true);
    expect(deviceDeletes.some((w) => w.includes('Domain=.example.com'))).toBe(true);
    expect(deviceDeletes.some((w) => w.includes('Domain=.shop.example.com'))).toBe(true);
  });
});
