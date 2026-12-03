import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createSessionManager,
  DEFAULT_SESSION_TIMEOUT_SECONDS,
  SESSION_HARD_CAP_SECONDS,
  SESSION_KEY,
  type SessionOptions,
} from './session.js';
import { createStore, type Store } from './storage.js';

/**
 * These are the cross-platform conformance cases from
 * the session management specification's test plan, items 1–7 and 13. They are the
 * set a native SDK has to pass before it ships, which is why they are written
 * against the manager rather than against the client: the behaviour is
 * platform-neutral and only the substrate differs.
 *
 * Every failure mode here lands toward MORE sessions, so the symptom is a
 * plausible number rather than an error. That is the class this product can
 * least afford and the reason this file is long.
 */

const MINUTE = 60_000;
const HARD_CAP_MS = SESSION_HARD_CAP_SECONDS * 1000;
let store: Store;
let ids: number;

function mintId(): string {
  ids += 1;
  return `session-${ids}`;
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

beforeEach(() => {
  clearCookies();
  clearStorage();
  store = createStore({}, 'tok');
  ids = 0;
});

/** A human is present unless a test says otherwise. */
const PRESENT = true;
const PRERENDER = false;

describe('the idle cut', () => {
  it('two events 31 minutes apart are two sessions; a minute apart, one', () => {
    // Conformance item 1. The headline case, and the one a customer would
    // notice first.
    const manager = createSessionManager(store, {}, mintId);
    const t0 = 1_700_000_000_000;

    expect(manager.touch(t0, PRESENT)).toBe('session-1');
    expect(manager.touch(t0 + MINUTE, PRESENT)).toBe('session-1');
    expect(manager.touch(t0 + MINUTE + 31 * MINUTE, PRESENT)).toBe('session-2');
  });

  it('measures idle time from the LAST EVENT, not from the session start', () => {
    // Conformance item 7, and our own marketing site shipped the other version: it wrote
    // the timestamp only in start(), so the window measured time since the last
    // NAVIGATION rather than the last activity — and somebody reading one long
    // page for forty minutes started a new session on their next click.
    //
    // The intervals here are load-bearing and an earlier version of this test
    // got them wrong. Each GAP must be under the 30-minute timeout while the
    // TOTAL elapsed exceeds it — otherwise the broken implementation, which
    // measures from the session start, is still inside the window and the test
    // passes against it. Found by mutation: deleting the per-event write left
    // this suite entirely green.
    //
    // So: an event every ten minutes for two hours. Every gap is 10 minutes;
    // the session is two hours old by the end.
    const manager = createSessionManager(store, {}, mintId);
    const t0 = 1_700_000_000_000;

    let last = '';
    for (let minutes = 0; minutes <= 120; minutes += 10) {
      last = manager.touch(t0 + minutes * MINUTE, PRESENT)!;
    }
    expect(last).toBe('session-1');
    expect(ids).toBe(1);
  });

  it('writes the advanced timestamp to storage, not just to memory', () => {
    // The other half: advancing an in-memory copy and never persisting it would
    // pass the test above within one page load and cut the session on the next
    // navigation — which is the same wrong answer, one reload later.
    const manager = createSessionManager(store, {}, mintId);
    const t0 = 1_700_000_000_000;

    manager.touch(t0, PRESENT);
    manager.touch(t0 + 20 * MINUTE, PRESENT);

    const record = JSON.parse(store.read(SESSION_KEY)!) as {
      startedAt: number;
      lastActivityAt: number;
    };
    expect(record.startedAt).toBe(t0);
    expect(record.lastActivityAt).toBe(t0 + 20 * MINUTE);
  });

  it('honours a custom sessionTimeoutSeconds', () => {
    // A customer wanting Amplitude's mobile behaviour writes 300.
    const manager = createSessionManager(store, { sessionTimeoutSeconds: 300 }, mintId);
    const t0 = 1_700_000_000_000;

    expect(manager.touch(t0, PRESENT)).toBe('session-1');
    expect(manager.touch(t0 + 6 * MINUTE, PRESENT)).toBe('session-2');
  });

  it('defaults to 30 minutes, in seconds', () => {
    expect(DEFAULT_SESSION_TIMEOUT_SECONDS).toBe(1800);
  });

  // A null from a config loader and a NaN from `Number(process.env.UNSET)` are
  // "not set": the default, never sessions off and never an idle cut that
  // cannot fire. Both are plausible wrong numbers, so neither may be silent.
  it.each([
    ['a null sessionTimeoutSeconds', { sessionTimeoutSeconds: null }],
    ['a NaN sessionTimeoutSeconds', { sessionTimeoutSeconds: Number.NaN }],
    ['a null sessionTimeoutMs', { sessionTimeoutMs: null }],
    ['a NaN sessionTimeoutMs', { sessionTimeoutMs: Number.NaN }],
  ])('treats %s as the 30-minute default', (_, options) => {
    const manager = createSessionManager(store, options as SessionOptions, mintId);
    const t0 = 1_700_000_000_000;

    expect(manager.mode).toBe('sdk');
    expect(manager.touch(t0, PRESENT)).toBe('session-1');
    expect(manager.touch(t0 + 29 * MINUTE, PRESENT)).toBe('session-1');
    expect(manager.touch(t0 + 60 * MINUTE, PRESENT)).toBe('session-2');
  });
});

describe('the deprecated sessionTimeoutMs', () => {
  // Still honoured, because ignoring it is not neutral: a `0` that disabled
  // sessions would silently turn them back on.
  it('still sets the idle window', () => {
    const manager = createSessionManager(store, { sessionTimeoutMs: 5 * MINUTE }, mintId);
    const t0 = 1_700_000_000_000;

    expect(manager.touch(t0, PRESENT)).toBe('session-1');
    expect(manager.touch(t0 + 4 * MINUTE, PRESENT)).toBe('session-1');
    expect(manager.touch(t0 + 10 * MINUTE, PRESENT)).toBe('session-2');
  });

  it('still disables sessions at 0', () => {
    expect(createSessionManager(store, { sessionTimeoutMs: 0 }, mintId).mode).toBe('disabled');
  });

  it('loses to sessionTimeoutSeconds when both are set', () => {
    const manager = createSessionManager(
      store,
      { sessionTimeoutSeconds: 0, sessionTimeoutMs: 5 * MINUTE },
      mintId,
    );
    expect(manager.mode).toBe('disabled');
  });
});

describe('a sessionTimeoutSeconds above the hard cap', () => {
  // `1800000` is what a millisecond habit types for 30 minutes. In seconds it is
  // ~21 days, which the hard cap hides as day-long sessions — a plausible
  // number, so it is said out loud.
  it('logs a probable millisecond value', () => {
    const log = vi.fn();
    createSessionManager(store, { sessionTimeoutSeconds: 1_800_000 }, mintId, log);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain('sessionTimeoutSeconds');
  });

  it('logs nothing at or below the cap', () => {
    const log = vi.fn();
    createSessionManager(store, { sessionTimeoutSeconds: 86_400 }, mintId, log);
    createSessionManager(store, { sessionTimeoutSeconds: 1800 }, mintId, log);
    createSessionManager(store, { sessionTimeoutSeconds: 0 }, mintId, log);
    createSessionManager(store, {}, mintId, log);
    expect(log).not.toHaveBeenCalled();
  });
});

describe('the 24-hour hard cap', () => {
  it('cuts a session held open for 25 hours by continuous activity', () => {
    // Conformance item 3. The idle timeout alone NEVER fires for an open tab
    // with a heartbeat, so without this cap that session runs forever and its
    // duration measures the tab rather than the visit.
    const manager = createSessionManager(store, {}, mintId);
    const t0 = 1_700_000_000_000;

    // An event every ten minutes for 25 hours: the idle cut can never fire.
    let last = '';
    for (let minutes = 0; minutes <= 25 * 60; minutes += 10) {
      last = manager.touch(t0 + minutes * MINUTE, PRESENT)!;
    }
    expect(last).not.toBe('session-1');
  });

  it('is not configurable — a huge sessionTimeoutSeconds does not defeat it', () => {
    // The cap is the floor under every configuration. If `sessionTimeoutSeconds`
    // could exceed it, a customer setting a week-long timeout would get
    // week-long sessions and every duration metric would become meaningless.
    const manager = createSessionManager(
      store,
      { sessionTimeoutSeconds: 30 * 24 * 60 * 60 },
      mintId,
    );
    const t0 = 1_700_000_000_000;

    expect(manager.touch(t0, PRESENT)).toBe('session-1');
    expect(manager.touch(t0 + HARD_CAP_MS + MINUTE, PRESENT)).toBe('session-2');
  });

  it('is 24 hours, in seconds', () => {
    expect(SESSION_HARD_CAP_SECONDS).toBe(86_400);
  });
});

describe('the clock-jump cut', () => {
  it('cuts rather than extends when the interval is negative', () => {
    // Conformance item 4. A clock correction mid-session must not be TRUSTED TO
    // EXTEND one: the alternative is a session whose duration is a measurement
    // of the correction. Cutting is the honest direction.
    const manager = createSessionManager(store, {}, mintId);
    const t0 = 1_700_000_000_000;

    expect(manager.touch(t0, PRESENT)).toBe('session-1');
    expect(manager.touch(t0 - 10 * MINUTE, PRESENT)).toBe('session-2');
  });

  it('cuts on a jump backwards past the session start', () => {
    const manager = createSessionManager(store, {}, mintId);
    const t0 = 1_700_000_000_000;

    manager.touch(t0, PRESENT);
    expect(manager.touch(t0 - HARD_CAP_MS, PRESENT)).toBe('session-2');
  });
});

describe('sessionTimeoutSeconds <= 0 disables sessions', () => {
  it('emits NO sessionId, rather than one per event', () => {
    // Conformance item 2, and the single most consequential misreading in this
    // whole feature. Read as instant expiry, `0` mints one session per event
    // and inflates every session count in the product — a plausible number, not
    // an error. A `0` from a mis-read environment variable is a realistic
    // accident.
    const manager = createSessionManager(store, { sessionTimeoutSeconds: 0 }, mintId);
    const t0 = 1_700_000_000_000;

    expect(manager.touch(t0, PRESENT)).toBeUndefined();
    expect(manager.touch(t0 + MINUTE, PRESENT)).toBeUndefined();
    expect(manager.touch(t0 + 60 * MINUTE, PRESENT)).toBeUndefined();
    expect(ids).toBe(0);
  });

  it('treats a negative timeout the same way', () => {
    const manager = createSessionManager(store, { sessionTimeoutSeconds: -1 }, mintId);
    expect(manager.touch(1_700_000_000_000, PRESENT)).toBeUndefined();
  });

  it('writes nothing to storage', () => {
    const manager = createSessionManager(store, { sessionTimeoutSeconds: 0 }, mintId);
    manager.touch(1_700_000_000_000, PRESENT);
    expect(store.read(SESSION_KEY)).toBeUndefined();
  });

  it('getSessionId reports nothing', () => {
    const manager = createSessionManager(store, { sessionTimeoutSeconds: 0 }, mintId);
    manager.touch(1_700_000_000_000, PRESENT);
    expect(manager.current()).toBeUndefined();
  });
});

describe('reporting a new session', () => {
  const t0 = 1_700_000_000_000;

  it('calls onStart once, with the new id, when it mints', () => {
    const manager = createSessionManager(store, {}, mintId);
    const onStart = vi.fn();
    const id = manager.touch(t0, PRESENT, onStart);
    expect(id).toBeTruthy();
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(onStart).toHaveBeenCalledWith(id);
  });

  it('does not call it for a continuing session', () => {
    const manager = createSessionManager(store, {}, mintId);
    manager.touch(t0, PRESENT);
    const onStart = vi.fn();
    manager.touch(t0 + MINUTE, PRESENT, onStart);
    expect(onStart).not.toHaveBeenCalled();
  });

  it('calls it again after the idle timeout and after clear()', () => {
    const manager = createSessionManager(store, {}, mintId);
    manager.touch(t0, PRESENT);
    const onStart = vi.fn();
    manager.touch(t0 + 31 * MINUTE, PRESENT, onStart);
    expect(onStart).toHaveBeenCalledTimes(1);
    manager.clear();
    manager.touch(t0 + 32 * MINUTE, PRESENT, onStart);
    expect(onStart).toHaveBeenCalledTimes(2);
  });

  it('does not call it when sessions are disabled, or with no human present', () => {
    const onStart = vi.fn();
    createSessionManager(store, { sessionTimeoutSeconds: 0 }, mintId).touch(t0, PRESENT, onStart);
    createSessionManager(store, {}, mintId).touch(t0, PRERENDER, onStart);
    expect(onStart).not.toHaveBeenCalled();
  });
});

describe('a session id passed to the manager', () => {
  it('is ignored: JavaScript can still pass the removed option', () => {
    const manager = createSessionManager(store, { sessionId: 'theirs' } as SessionOptions, mintId);
    expect(manager.mode).toBe('sdk');
    expect(manager.touch(1_700_000_000_000, PRESENT)).not.toBe('theirs');
    expect(manager.current()).not.toBe('theirs');
  });
});

describe('a session never starts without a human', () => {
  it('opens no session on a prerendered page', () => {
    // Conformance item 15. Chrome's speculation rules prerender pages, so a
    // session minted there has nobody in it — and it lands directly on bounce
    // rate and sessions-per-user, both moving in the direction that reads as a
    // product problem.
    const manager = createSessionManager(store, {}, mintId);

    expect(manager.touch(1_700_000_000_000, PRERENDER)).toBeUndefined();
    expect(store.read(SESSION_KEY)).toBeUndefined();
    expect(ids).toBe(0);
  });

  it('joins an open session from a prerendered page without extending it', () => {
    // Activity is an event, not a render. The same site's analytics records the
    // inverse mistake from the other direction: an A/B arm assignment computed
    // on mount deliberately does not touch the session, because extending the
    // window on it would let a page nobody looked at keep a session alive.
    const manager = createSessionManager(store, {}, mintId);
    const t0 = 1_700_000_000_000;

    manager.touch(t0, PRESENT);
    expect(manager.touch(t0 + 20 * MINUTE, PRERENDER)).toBe('session-1');

    // The prerender did not advance lastActivityAt, so the idle window is still
    // measured from t0 — and 31 minutes after t0 the session is over.
    expect(manager.touch(t0 + 31 * MINUTE, PRESENT)).toBe('session-2');
  });

  it('opens a session on the first real event after a prerender', () => {
    const manager = createSessionManager(store, {}, mintId);
    const t0 = 1_700_000_000_000;

    manager.touch(t0, PRERENDER);
    expect(manager.touch(t0 + 1000, PRESENT)).toBe('session-1');
  });
});

describe('getSessionId never mints', () => {
  it('returns nothing before the first event', () => {
    // A form submission must not be the thing that writes to a device: a getter
    // that minted would start a session just by reading the id for a form.
    const manager = createSessionManager(store, {}, mintId);
    expect(manager.current()).toBeUndefined();
    expect(store.read(SESSION_KEY)).toBeUndefined();
    expect(ids).toBe(0);
  });

  it('returns nothing for a session that has already expired', () => {
    // Reporting an expired id would hand a caller a value no subsequent event
    // will carry — so a form submission would be stamped with one session and
    // the pageview after it with another.
    const manager = createSessionManager(store, { sessionTimeoutSeconds: 60 }, mintId);
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    manager.touch(1_700_000_000_000, PRESENT);
    expect(manager.current()).toBe('session-1');

    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000 + 2 * MINUTE);
    expect(manager.current()).toBeUndefined();
    vi.restoreAllMocks();
  });

  it('does not extend the session', () => {
    const manager = createSessionManager(store, {}, mintId);
    const t0 = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockReturnValue(t0 + 20 * MINUTE);

    manager.touch(t0, PRESENT);
    const before = store.read(SESSION_KEY);
    manager.current();
    expect(store.read(SESSION_KEY)).toBe(before);
    vi.restoreAllMocks();
  });
});

describe('persistence', () => {
  it('continues a session across a simulated process restart', () => {
    // Conformance item 5. Two managers over one store stand in for two page
    // loads: the record round-trips through the cookie, so a navigation does
    // not start a new session.
    const t0 = 1_700_000_000_000;
    const first = createSessionManager(store, {}, mintId);
    expect(first.touch(t0, PRESENT)).toBe('session-1');

    const second = createSessionManager(createStore({}, 'tok2'), {}, mintId);
    expect(second.touch(t0 + MINUTE, PRESENT)).toBe('session-1');
  });

  it('cuts across a restart that lands outside the window', () => {
    const t0 = 1_700_000_000_000;
    createSessionManager(store, {}, mintId).touch(t0, PRESENT);

    const second = createSessionManager(createStore({}, 'tok2'), {}, mintId);
    expect(second.touch(t0 + 31 * MINUTE, PRESENT)).toBe('session-2');
  });

  it('treats a corrupted record as no session rather than throwing', () => {
    // A hand-edited or truncated cookie is not worth an exception on the
    // customer's page. Under-counting by one session beats a thrown error.
    store.write(SESSION_KEY, 'not json at all');
    const manager = createSessionManager(store, {}, mintId);

    // Asserted on touch() rather than current(), because current() reads the
    // real clock — it backs the no-argument getSessionId() — while touch() is
    // handed the batch's timestamp. A fixed `now` in the past is expired by the
    // time current() looks.
    expect(() => manager.touch(1_700_000_000_000, PRESENT)).not.toThrow();
    expect(manager.touch(1_700_000_000_000, PRESENT)).toBe('session-1');
  });

  it('treats a structurally wrong record as no session', () => {
    store.write(SESSION_KEY, JSON.stringify({ id: 'x' }));
    const manager = createSessionManager(store, {}, mintId);
    expect(manager.touch(1_700_000_000_000, PRESENT)).toBe('session-1');
  });
});

describe('clear', () => {
  it('makes the next event a new session', () => {
    const manager = createSessionManager(store, {}, mintId);
    const t0 = 1_700_000_000_000;

    expect(manager.touch(t0, PRESENT)).toBe('session-1');
    manager.clear();
    expect(manager.touch(t0 + MINUTE, PRESENT)).toBe('session-2');
  });

  it('mints nothing by itself — a session needs an event behind it', () => {
    const manager = createSessionManager(store, {}, mintId);
    manager.touch(1_700_000_000_000, PRESENT);
    manager.clear();

    expect(manager.current()).toBeUndefined();
    expect(ids).toBe(1);
  });
});

describe('the id itself', () => {
  it('is opaque — it contains no timestamp and no device id', () => {
    // Principle 8. Amplitude's session_id literally IS a device-clock
    // millisecond value, which is the uncorrected clock the whole skew
    // correction exists to fix — and an id with a readable start time in it
    // gets charted as a session start. Ordering comes from event_time.
    const t0 = 1_700_000_000_000;
    const manager = createSessionManager(store, {}, () => 'a1b2c3d4-e5f6-4788-9a0b-1c2d3e4f5061');

    const id = manager.touch(t0, PRESENT)!;
    expect(id).not.toContain(String(t0));
    expect(id).not.toContain(String(t0).slice(0, 8));
  });
});

describe('the defined mode', () => {
  it('reports sdk for the default timeout', () => {
    expect(createSessionManager(store, {}, mintId).mode).toBe('sdk');
  });

  it('reports disabled for a timeout of zero or less', () => {
    expect(createSessionManager(store, { sessionTimeoutSeconds: 0 }, mintId).mode).toBe('disabled');
    expect(createSessionManager(store, { sessionTimeoutSeconds: -1 }, mintId).mode).toBe(
      'disabled',
    );
  });
});
