import type { Store } from './storage.js';

/**
 * The session, decided HERE. The server stores what it is given and has no
 * sessionization of its own.
 *
 * One record, written as a unit: `{ id, startedAt, lastActivityAt }`.
 */

export const SESSION_KEY = 'togo.session';

/**
 * 30 minutes. One number on every platform — see below.
 *
 * **Seconds, not milliseconds**, because this is the cross-language spec and
 * not a JavaScript detail: every SDK takes durations in the language's
 * duration type or in seconds named as such, and a
 * Lua or Python SDK written from a millisecond constant comes out as
 * `session_timeout_ms`. The arithmetic below stays in ms, because `Date.now()`
 * is.
 */
export const DEFAULT_SESSION_TIMEOUT_SECONDS = 30 * 60;

/**
 * 24 hours, and **NOT configurable on any platform** — which is why it is not
 * exported from the package: a public constant for a setting nobody can change
 * is API surface with nothing behind it.
 *
 * The idle timeout alone never fires for an open tab with a heartbeat or an app
 * held in the foreground, so without this cap that session runs forever and its
 * duration becomes a property of the tab rather than of the visit. PostHog
 * shipped this cap after exactly that bug.
 */
export const SESSION_HARD_CAP_SECONDS = 24 * 60 * 60;

interface SessionRecord {
  id: string;
  startedAt: number;
  lastActivityAt: number;
}

export interface SessionOptions {
  /**
   * Idle window, in seconds. Default 1800 (30 minutes).
   *
   * **`<= 0` DISABLES sessions and emits no `sessionId` at all.** It must never
   * be read as instant expiry, which would mint one session per event and
   * inflate every session count in the product. A `0` from a mis-read
   * environment variable is a realistic accident, and this is also how a source
   * defines it has no session concept: a server SDK, a backfill, an import.
   *
   * Anything above 86400 behaves as 86400, because the 24-hour hard cap ends the
   * session first — so a larger value is logged as a probable millisecond
   * number, which is ~21 days for `1800000` and reads as day-long sessions.
   */
  sessionTimeoutSeconds?: number;
  /**
   * @deprecated Use `sessionTimeoutSeconds`. Still honoured — ignoring it would
   * turn a `0` that disabled sessions back on — and `sessionTimeoutSeconds`
   * wins when both are set.
   */
  sessionTimeoutMs?: number;
}

/**
 * Who decided where the session ends. Reported to the backend per batch and
 * stored on every event row, because `session_id` alone does not say which
 * rule produced it and two sessions cut by different rules are not comparable.
 *
 * Defined HERE rather than recomputed at the call site: the two values are the
 * two branches of `createSessionManager` below. A version before 2.0 could also
 * report `custom`, for an id its host supplied, so the server still reads it:
 * an installed SDK does not upgrade on our schedule.
 */
export type SessionIdMode = 'sdk' | 'disabled';

export interface SessionManager {
  /** Which of the two rules below is in force. Stable for this client. */
  readonly mode: SessionIdMode;
  /**
   * Called on EVERY event. Returns the id to stamp, or `undefined` for no
   * session.
   *
   * `canStart` is false when there is no human present — a prerendered page.
   * Such an event joins an open session if there is one and **never opens one**.
   *
   * `onStart` is called with the new id at the one moment a session is
   * created, and at no other: a continuing session, a disabled one and a
   * prerendered page never call it.
   */
  touch(now: number, canStart: boolean, onStart?: (id: string) => void): string | undefined;
  /** Read-only. **Never mints**, including when there is no session. */
  current(): string | undefined;
  /** Drop the record, so the next event starts a new session. For `reset()`. */
  clear(): void;
}

function parse(raw: string | undefined): SessionRecord | undefined {
  if (!raw) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (
      typeof value === 'object' &&
      value !== null &&
      typeof (value as SessionRecord).id === 'string' &&
      typeof (value as SessionRecord).startedAt === 'number' &&
      typeof (value as SessionRecord).lastActivityAt === 'number'
    ) {
      return value as SessionRecord;
    }
  } catch {
    // A corrupted or hand-edited cookie is not worth an exception on the
    // customer's page. Treat it as no session: the next event opens a fresh
    // one, which under-counts by one session rather than throwing.
  }
  return undefined;
}

/**
 * Has this session ended?
 *
 * Three independent cuts, and the third is the one people get wrong.
 */
function isOver(record: SessionRecord, now: number, timeoutMs: number): boolean {
  const idle = now - record.lastActivityAt;
  const age = now - record.startedAt;

  // A clock correction mid-session must not be TRUSTED TO EXTEND one. A
  // negative interval means the device clock moved backwards — an NTP
  // correction, a manual change, a reboot — and the honest response is to cut,
  // because the alternative is a session whose duration is a measurement of the
  // correction.
  if (idle < 0 || age < 0) return true;

  if (idle > timeoutMs) return true;
  return age > SESSION_HARD_CAP_SECONDS * 1000;
}

export function createSessionManager(
  store: Store,
  options: SessionOptions,
  mintId: () => string,
  log?: (message: string) => void,
): SessionManager {
  const seconds = options.sessionTimeoutSeconds;
  // Past the cap the value changes nothing, so the only thing it can be is a
  // millisecond number in the seconds field — `1800000` for 30 minutes, which
  // the cap would otherwise hide as day-long sessions. Logged, never clamped:
  // clamping would not change the behaviour either.
  if (seconds! > SESSION_HARD_CAP_SECONDS) log?.('sessionTimeoutSeconds is seconds, max 86400');
  // `!= null`, so a `null` from a config loader means "not set", as it did
  // under `??` — not `0`, which would turn sessions off. And a NaN — `Number()`
  // of an unset environment variable — fails `raw === raw` (only NaN does) and
  // gets the default, rather than an idle cut that never fires. The default is
  // written out because the budget is bytes: `1800 * 1000` is not folded.
  const raw = seconds != null ? seconds * 1000 : (options.sessionTimeoutMs ?? NaN);
  // eslint-disable-next-line no-self-compare
  const timeoutMs = raw === raw ? raw : 1_800_000; // DEFAULT_SESSION_TIMEOUT_SECONDS in ms

  // Disabled. Emits NO sessionId, rather than a new one per event.
  if (timeoutMs <= 0) {
    return {
      mode: 'disabled',
      touch: () => undefined,
      current: () => undefined,
      clear: () => {},
    };
  }

  function load(): SessionRecord | undefined {
    return parse(store.read(SESSION_KEY));
  }

  function save(record: SessionRecord): void {
    store.write(SESSION_KEY, JSON.stringify(record));
  }

  return {
    mode: 'sdk',
    touch(now, canStart, onStart) {
      const existing = load();

      if (existing && !isOver(existing, now, timeoutMs)) {
        // `lastActivityAt` advances on EVERY event, not on every start-up.
        // Our own marketing site shipped the other version: it wrote the timestamp only in
        // `start()`, so the window measured time since the last NAVIGATION
        // rather than the last activity, and somebody reading one long page for
        // forty minutes started a new session on their next click.
        //
        // But only for an event with a human behind it. Activity is an event,
        // not a render — the same file records the inverse mistake, where an
        // A/B arm assignment computed on mount would have kept a session alive
        // for a page nobody looked at. A prerendered page is a render, so it
        // joins the session without extending it.
        if (canStart) save({ ...existing, lastActivityAt: now });
        return existing.id;
      }

      // No live session. Opening one needs a human present: Chrome's
      // speculation rules prerender pages, and a session minted there has
      // nobody in it. That lands directly on bounce rate and sessions-per-user,
      // both of which move in the direction that looks like a product problem.
      if (!canStart) return undefined;

      // The id is OPAQUE AND RANDOM. Never `deviceId:startTime`, never a
      // timestamp: Amplitude's session_id literally is a device-clock
      // millisecond value, which is the uncorrected clock the whole skew
      // correction exists to fix, and an id with a readable start time in it
      // gets charted as a session start. Ordering comes from `event_time`.
      const fresh: SessionRecord = { id: mintId(), startedAt: now, lastActivityAt: now };
      save(fresh);
      onStart?.(fresh.id);
      return fresh.id;
    },

    current() {
      const existing = load();
      if (!existing) return undefined;
      // A read must not mint and must not extend, but it also must not report a
      // session that has already ended — that would hand a caller an id no
      // subsequent event will carry.
      return isOver(existing, Date.now(), timeoutMs) ? undefined : existing.id;
    },

    clear() {
      store.remove(SESSION_KEY);
    },
  };
}
