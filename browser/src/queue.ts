import { MAX_BATCH_SIZE, type RawEvent } from './envelope.js';
import type { Store } from './storage.js';

/**
 * The durable event queue — one of the few places a fallback is right rather
 * than a loud failure, because the failure is expected in normal operation.
 *
 * Offline is normal operation for a browser SDK, so a failed send re-queues
 * rather than throwing, and the queue survives a reload. It lives in
 * `localStorage` rather than in the cookie: ~4 KB of cookie ceiling cannot hold
 * a 500-event batch, and every cookie byte rides every same-origin HTTP request
 * on the customer's site.
 *
 * **The per-origin split costs delivery latency, not attribution.** A queue
 * written on `www.customer.com` is invisible from `app.customer.com`, so
 * stranded events wait for that origin's next page load. But the events are
 * ALREADY STAMPED — `device_id`, `anonymous_id` and `session_id` were copied in
 * at `track()` time from the shared cookie — so whichever origin eventually
 * flushes them, they carry the right identity and land on the day they happened
 * through skew correction. Identity in `localStorage` is the inverse: it splits
 * one visitor into two silently and permanently.
 */

export const QUEUE_KEY = 'togo.queue';

/**
 * Bounds, both of them, because either alone leaves a hole: 1,000 events or 1 MiB of the queue's JSON as UTF-8.
 *
 * A count bound alone cannot stop a few fat events from filling the ~5 MB
 * origin quota the customer's own app shares — 1 MiB of events is at most ~2 MB
 * of storage, which keeps 2 bytes per character — and the whole queue is
 * rewritten on every `track()`, so its size is main-thread work. A byte bound
 * alone lets a flood of tiny events make that rewrite quadratic. 1,000 typical
 * events are ~0.5 MB, so the bytes bind only on large ones; 1 MiB holds three at
 * the 256 KiB event limit. For an ad-blocked visitor a full queue is the steady
 * state, which is why neither is larger.
 */
export const MAX_QUEUED_EVENTS = MAX_BATCH_SIZE * 2;
export const MAX_QUEUED_BYTES = 1024 * 1024;

/** The UTF-8 length of `text`, without allocating it — the unit every size limit is in (D1). */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      // A surrogate pair is one 4-byte character.
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

export interface QueueOptions {
  /** Events older than this are dropped locally rather than uploaded. */
  maxEventAgeMs: number;
  maxEvents?: number;
  maxBytes?: number;
  /** Told about every event a bound evicts, which is lost. Never about a send. */
  onDrop?: (events: RawEvent[], code: 'queue_full' | 'timestamp_too_old') => void;
}

export interface DurableQueue {
  /** Load from storage once, dropping anything already too old. */
  hydrate(): void;
  add(event: RawEvent): void;
  /**
   * Up to `limit` events, oldest first, whose JSON totals at most `maxBytes` —
   * always at least one — WITHOUT removing them: a batch leaves storage only
   * when a response settles it, so a tab closing
   * mid-upload leaves it for the next page load, not for nobody.
   *
   * `pageClose` is the batch sent as the page goes, which must fit the
   * browser's `keepalive` budget: the event `first` names leads it, then the
   * oldest events that fit, SKIPPING one that does not rather than stopping
   * there, so one large event cannot keep everything behind it from leaving. It
   * may be empty. What it skips stays queued for the next page load.
   */
  peek(limit: number, maxBytes: number, pageClose?: boolean, first?: string): RawEvent[];
  /** Remove these events, wherever they are; an id already gone is no error. */
  remove(eventIds: readonly string[]): void;
  /** Mark events as in an upload (`true`) or no longer (`false`): the bounds never evict one in flight. */
  sending(eventIds: readonly string[], inFlight: boolean): void;
  size(): number;
  /** Forget everything, in memory and in storage. */
  clear(): void;
}

function isRawEvent(value: unknown): value is RawEvent {
  if (typeof value !== 'object' || value === null) return false;
  const event = value as RawEvent;
  return typeof event.eventId === 'string' && typeof event.eventName === 'string';
}

export function createQueue(store: Store, options: QueueOptions): DurableQueue {
  const maxEvents = options.maxEvents ?? MAX_QUEUED_EVENTS;
  const maxBytes = options.maxBytes ?? MAX_QUEUED_BYTES;

  let events: RawEvent[] = [];
  /** Ids of events in an upload that has not been answered: never evicted. */
  const sending = new Set<string>();
  let hydrated = false;

  function tooOld(event: RawEvent, now: number): boolean {
    const occurred = Date.parse(event.clientEventTs);
    if (Number.isNaN(occurred)) return false;
    return now - occurred > options.maxEventAgeMs;
  }

  /**
   * `JSON.stringify`, which can THROW.
   *
   * A BigInt property raises `TypeError`, and a circular object raises on the
   * cycle. `Properties` types values as primitives, but a JavaScript caller
   * has no compile-time check — so it could hand us either, and `persist()` runs
   * synchronously inside `add()`, inside `track()`.
   *
   * That made `track()` throw, which the client promises it never does. So the serialization is guarded: an unserializable queue is left
   * un-persisted rather than allowed to take down the customer's page, and the
   * events stay in memory for this page load.
   */
  function serialize(value: RawEvent[]): string | undefined {
    try {
      return JSON.stringify(value);
    } catch {
      return undefined;
    }
  }

  /** One event's JSON as UTF-8 bytes, measured once. Zero for one that cannot be serialized. */
  const sizes = new WeakMap<RawEvent, number>();
  function sizeOf(event: RawEvent): number {
    let size = sizes.get(event);
    if (size === undefined) {
      const text = serialize([event]);
      size = text === undefined ? 0 : utf8Length(text) - 2;
      sizes.set(event, size);
    }
    return size;
  }

  function persist(): void {
    // BOTH bounds drop the OLDEST. The byte bound
    // dropped the LARGEST until 2026-11-23, to keep one monster from costing
    // hundreds of good events — but some events are reliably bigger than others
    // (a page view with a long URL, an event carrying a list), so largest-first
    // dropped the same KINDS of event every time a queue filled and quietly
    // under-counted exactly those in every chart. Oldest-first loses events in
    // time order, not by kind; the monster is gone another way, since no SDK
    // queues an event over 256 KiB (D2).
    //
    // Never the newest, so a queue of one event over the bound is written as it
    // is (D6), and never an event in flight: its upload may be about to succeed,
    // and reporting it lost would be a false loss (code-review on PR #235).
    const dropped: RawEvent[] = [];
    let excess = events.length - maxEvents;
    let total = 2;
    for (const event of events) total += sizeOf(event) + 1;
    const newest = events[events.length - 1];
    events = events.filter((event) => {
      if ((excess <= 0 && total <= maxBytes) || event === newest || sending.has(event.eventId))
        return true;
      excess -= 1;
      total -= sizeOf(event) + 1;
      dropped.push(event);
      return false;
    });
    const serialized = serialize(events);
    // Unserializable: keep the events in memory for this page load and leave
    // whatever is on disk alone. Clearing it would discard deliverable events
    // because an undeliverable one arrived.
    if (serialized !== undefined) {
      if (events.length === 0) store.remove(QUEUE_KEY);
      else store.write(QUEUE_KEY, serialized);
    }
    // Once per persist, for every event either bound evicted.
    if (dropped.length > 0) options.onDrop?.(dropped, 'queue_full');
  }

  return {
    hydrate() {
      if (hydrated) return;
      hydrated = true;

      const raw = store.read(QUEUE_KEY);
      if (!raw) return;

      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        // A truncated or hand-edited value. Drop it: an unreadable queue is
        // worth less than an exception on the customer's page, and keeping it
        // would mean re-parsing the same garbage on every load.
        store.remove(QUEUE_KEY);
        return;
      }
      if (!Array.isArray(parsed)) {
        store.remove(QUEUE_KEY);
        return;
      }

      // Dropped HERE rather than uploaded to be rejected. The edge refuses
      // anything older than MAX_EVENT_AGE_MS with a RejectionCode, so sending
      // it costs a round trip and returns a refusal for something the client
      // could already see — and it would crowd out events that can still land.
      const now = Date.now();
      const readable = parsed.filter(isRawEvent);
      events = readable.filter((event) => !tooOld(event, now));
      if (events.length < readable.length)
        options.onDrop?.(
          readable.filter((event) => tooOld(event, now)),
          'timestamp_too_old',
        );

      // Rewrite immediately, so the dropped events do not sit in storage until
      // the next successful send.
      persist();
    },

    add(event) {
      events.push(event);
      persist();
    },

    peek(limit, maxBytes, pageClose, first) {
      const batch: RawEvent[] = [];
      let total = 0;
      // Stable: `first` moves to the front and the rest keep their order.
      const order = first
        ? [...events].sort((a, b) => +(b.eventId === first) - +(a.eventId === first))
        : events;
      for (const event of order) {
        if (batch.length >= limit) break;
        const size = sizeOf(event) + 1;
        if (total + size > maxBytes) {
          // The page-close batch skips what does not fit; an ordinary one
          // stops, but always offers its first event.
          if (pageClose) continue;
          if (batch.length > 0) break;
        }
        batch.push(event);
        total += size;
      }
      return batch;
    },

    sending(eventIds, inFlight) {
      for (const id of eventIds) {
        if (inFlight) sending.add(id);
        else sending.delete(id);
      }
    },

    remove(eventIds) {
      for (const id of eventIds) sending.delete(id);
      const gone = new Set(eventIds);
      const before = events.length;
      events = events.filter((event) => !gone.has(event.eventId));
      if (events.length !== before) persist();
    },

    size: () => events.length,

    clear() {
      events = [];
      hydrated = true;
      store.remove(QUEUE_KEY);
    },
  };
}
