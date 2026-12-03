import type { PageContext, PersonPropertyOps, Properties } from './envelope.js';

/**
 * Consent: four states, and `init()` is never delayed.
 *
 * The rejected alternative was "delay `init()` until consent is known", and it
 * loses the most valuable event on an acquisition surface: the landing pageview
 * carries the referrer and the UTM parameters, and by the time somebody has read
 * a banner and clicked Accept they may have navigated. So `init()` is always
 * safe to call first, synchronously, and takes a state.
 *
 * **ePrivacy Art 5(3) is technology-neutral** — it governs "storing
 * information, or gaining access to information already stored, in the terminal
 * equipment" — so cookie-versus-`localStorage` is not a compliance lever, and
 * "terminal equipment" is not "browser". That is why this module is
 * platform-neutral from the first commit rather than a web feature somebody
 * ports later.
 *
 * **The customer carries the legal determination.** This SDK states the
 * mechanism precisely and nothing more. Never describe any mode as
 * "consent-free", "GDPR-compliant", "cookie-banner-free" or "no personal data
 * collected".
 */

export type ConsentState = 'not_required' | 'pending' | 'granted' | 'denied';

/**
 * What to do once consent is refused.
 *
 * Only `'drop'` exists, and the type says so rather than accepting a value it
 * would ignore. `'cookieless'` is the server-hash identity mode and it is a
 * future phase — offering it now would be a documented mode that silently does
 * nothing, which is exactly the class of failure this SDK refuses: a silent
 * no-op where a loud error belongs. Adding the
 * value later is additive; accepting it today and ignoring it is not
 * recoverable.
 */
export type OnDenied = 'drop';

export interface ConsentOptions {
  /**
   * **Default `not_required`, NOT `pending`.**
   *
   * A `pending` default would mean every customer who never calls
   * `setConsent()` buffers forever and sends nothing — green, silent, zero
   * data. That is the worst failure there is — a silent zero that reads as
   * "nothing happened" — wearing a privacy badge. Every
   * comparable vendor defaults the same way: the customer who needs a gate opts
   * into it.
   */
  consent?: ConsentState;
  /** Default `'drop'`. */
  onDenied?: OnDenied;
  /** Default 100. Oldest dropped. Memory only — see below. */
  consentBufferMaxEvents?: number;
}

/**
 * One un-sent event, held with no device identifiers attached.
 *
 * `userId` is the exception because it is the caller's assertion at the moment
 * of the call, not something we mint on the device: stamped at release instead,
 * an `identify('A', traits)` followed by `identify('B')` before the decision
 * would write A's traits to B's profile.
 */
export interface BufferedEvent {
  eventName: string;
  properties: Properties;
  clientEventTs: string;
  /**
   * Minted at the call and returned to it, so a released event arrives under
   * the id its caller already holds. Random per event and held in memory only
   * — it names an event, never a device or a person, so it is not an
   * identifier the pending state forbids minting.
   */
  eventId?: string;
  userId?: string;
  eventVersion?: number;
  personProperties?: PersonPropertyOps;
  /** Read at `track()`, so a released event carries the page it happened on. */
  timezone?: string;
  page?: PageContext;
}

const DEFAULT_BUFFER_MAX = 100;

export interface ConsentManager {
  state(): ConsentState;
  /** May the SDK store on this device and send from it? */
  permitted(): boolean;
  /** Is a decision still being collected? */
  isPending(): boolean;
  /** Hold an event while pending. Returns the oldest held event when the bound dropped it. */
  buffer(event: BufferedEvent): BufferedEvent | undefined;
  /** Take everything held, emptying the buffer. */
  drain(): BufferedEvent[];
  /** Throw the buffer away without sending it. */
  discard(): void;
  set(next: ConsentState): ConsentTransition;
}

export interface ConsentTransition {
  from: ConsentState;
  to: ConsentState;
  /** Mint identifiers and flush what was held. */
  flushBuffer: boolean;
  /** Delete every stored key. */
  eraseStorage: boolean;
}

export function createConsentManager(options: ConsentOptions = {}): ConsentManager {
  let current: ConsentState = options.consent ?? 'not_required';
  const max = options.consentBufferMaxEvents ?? DEFAULT_BUFFER_MAX;

  /**
   * The pending buffer: in MEMORY, bounded by count, and **not storage**.
   *
   * It holds no identifier and persists nothing, which is precisely the
   * property consent requires — it is _not writing_ rather than _writing
   * somewhere else_. That distinction is why there is no `storage: 'memory'`
   * option: the buffer is a queue, and a queue is not a storage mode.
   *
   * No time bound. The teardown path covers the real case and a second number
   * is a second thing to explain. The case it misses is a long-lived SPA whose
   * banner is never answered, where `max` events sit in memory for an hour.
   */
  let held: BufferedEvent[] = [];

  function permitted(): boolean {
    return current === 'not_required' || current === 'granted';
  }

  return {
    state: () => current,
    permitted,
    isPending: () => current === 'pending',

    buffer(event) {
      held.push(event);
      // Oldest dropped. The newest events are the ones most likely to matter
      // on the decision, and an unbounded buffer is a memory leak on a page we
      // do not control. One push evicts at most one.
      return held.length > max ? held.shift() : undefined;
    },

    drain() {
      const taken = held;
      held = [];
      return taken;
    },

    discard() {
      held = [];
    },

    set(next) {
      const from = current;
      current = next;

      // `not_required` → anything is treated as the corresponding transition
      // from `granted`, which falls out of both being permitted states.
      const wasPermitted = from === 'not_required' || from === 'granted';

      return {
        from,
        to: next,
        // pending → granted mints identifiers and flushes the buffer UNDER
        // THEM. Nothing else flushes it: a decision is the only thing that
        // releases held events.
        flushBuffer: from === 'pending' && (next === 'granted' || next === 'not_required'),
        // Withdrawal DELETES, it does not merely stop. A retained identifier is
        // storage on the device, which is the thing consent was for, and
        // GDPR Art 7(3) requires withdrawal to be as easy as granting.
        eraseStorage: next === 'denied' && wasPermitted,
      };
    },
  };
}
