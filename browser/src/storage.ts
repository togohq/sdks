/**
 * Where the SDK's identifiers live: one first-party cookie per key, on the
 * widest domain the browser accepts.
 *
 * WHY A COOKIE AND NOT `localStorage`, given that neither buys any extra
 * lifetime in Safari. Because the failure modes are asymmetric, and a silently
 * wrong answer is worse than a visible cost. `localStorage` is per-ORIGIN, so it splits one visitor across
 * `www.customer.com` and `app.customer.com` SILENTLY and in the direction of a
 * wrong answer: new-user counts inflate, funnels crossing that boundary never
 * complete, and nothing in the data says why. A cookie costs ~100 bytes on
 * every same-origin request on the customer's site — visible, measurable,
 * bounded — and it corrupts nothing. The multi-subdomain customer who never
 * reads the documentation is correct by default.
 *
 * A cookie is cross-SUBDOMAIN, not cross-domain. `www.customer.com` ↔
 * `app.customer.com`: yes. `customer.com` → `customer.io`: no, and that needs
 * link decoration, which is deliberately out of scope.
 *
 * THERE IS NO `storage` OPTION. Not `cookie | localStorage`, not
 * `cookie | memory`. `localStorage` is the mode that produces the silent split
 * above; `memory` would be a documented way to count every page load as a new
 * visitor, which inflates new-user counts by roughly the pages-per-visit ratio.
 * Degraded no-persistence below is something the environment does to us, never
 * something a customer can ask for. An enum value is additive later; removing
 * one from a published SDK is breaking.
 */

/** 400 days, in seconds. Chrome caps cookie lifetime there regardless. */
const MAX_AGE_SECONDS = 400 * 24 * 60 * 60;

const PROBE_NAME = '_togo_probe';

export type SameSite = 'Lax' | 'Strict' | 'None';

export interface StoreOptions {
  /** Pin the cookie domain instead of probing for it. */
  cookieDomain?: string;
  /** Default `Lax`. `None` forces `Secure`, which the browser requires. */
  cookieSameSite?: SameSite;
}

/**
 * The two substrates, and which key lives where.
 *
 * Identity in a cookie, the event queue in `localStorage`. That is not an
 * inconsistency: the two hold different data with opposite failure modes. A cookie cannot carry a
 * 500-event queue (~4 KB of ceiling, and every byte rides every same-origin
 * request), and `localStorage` cannot carry identity without silently splitting
 * one visitor across subdomains.
 */
export type Substrate = 'cookie' | 'local';

/**
 * Every key the SDK stores, and therefore the COMPLETE WITHDRAWAL SET.
 *
 * `clearAll()` iterates this list and dispatches on `substrate`, so withdrawal
 * deleting everything — ACROSS BOTH SUBSTRATES — is structural rather than a
 * second list somebody has to remember. A `forget()` that cleared the cookie
 * jar and left the queue would leave stamped events carrying the identifiers it
 * had just deleted, which is the worst possible version of "withdrawal stops
 * but does not delete".
 *
 * Adding a key means adding it here, in the same commit. Our own marketing site
 * carries a legacy key in its own `forget()` purely because that rule did not
 * exist when it was written, and a key nothing knows about is a key withdrawal cannot
 * remove.
 */
export const STORED_KEYS = [
  { key: 'togo.device_id', substrate: 'cookie' },
  { key: 'togo.anonymous_id', substrate: 'cookie' },
  { key: 'togo.user_id', substrate: 'cookie' },
  { key: 'togo.session', substrate: 'cookie' },
  { key: 'togo.queue', substrate: 'local' },
  { key: 'togo.experiments', substrate: 'local' },
] as const satisfies readonly { key: string; substrate: Substrate }[];

function substrateFor(key: string): Substrate {
  return STORED_KEYS.find((entry) => entry.key === key)?.substrate ?? 'cookie';
}

/**
 * `localStorage`, wrapped because it throws.
 *
 * Private browsing raises on ACCESS, not on write, and a full quota raises on
 * write — so both ends are guarded. A failed write means the queue is
 * memory-only for this page load, which loses durability and nothing else.
 */
function readLocal(key: string): string | undefined {
  try {
    return globalThis.localStorage?.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
}

function writeLocal(key: string, value: string): boolean {
  try {
    globalThis.localStorage?.setItem(key, value);
    return true;
  } catch {
    // QuotaExceededError, or a blocked store. Never propagates: an analytics
    // queue is not worth an exception on the customer's page.
    return false;
  }
}

function removeLocal(key: string): void {
  try {
    globalThis.localStorage?.removeItem(key);
  } catch {
    // As above.
  }
}

export interface Store {
  read(key: string): string | undefined;
  write(key: string, value: string): void;
  remove(key: string): void;
  /** Delete every key in `STORED_KEYS`. Consumed by consent withdrawal. */
  clearAll(): void;
  /** What the cookie was actually scoped to. `undefined` means host-only. */
  readonly domain: string | undefined;
  /** False when the environment refused to persist anything (private browsing, a blocked jar). */
  readonly persistent: boolean;
}

/**
 * Degraded no-persistence.
 *
 * MODULE-LEVEL ON PURPOSE, not per client. The documented behaviour is "a fresh
 * id per page LOAD", and a page load is this module's lifetime — so two
 * `init()` calls on one page must agree. Making it per-client would count one
 * page load as several visitors, which is the inflation this whole file exists
 * to avoid, reintroduced by the fallback meant to avoid it.
 */
const degraded = new Map<string, string>();

function canUseCookies(): boolean {
  try {
    return typeof document !== 'undefined' && typeof document.cookie === 'string';
  } catch {
    // Private browsing and sandboxed iframes THROW on access rather than
    // returning undefined. Principle 9: degrade, never throw out of the SDK.
    return false;
  }
}

function readCookie(name: string): string | undefined {
  try {
    for (const pair of document.cookie.split(';')) {
      const eq = pair.indexOf('=');
      if (eq < 0) continue;
      if (pair.slice(0, eq).trim() !== name) continue;
      return decodeURIComponent(pair.slice(eq + 1).trim());
    }
  } catch {
    // As above.
  }
  return undefined;
}

function serialize(
  name: string,
  value: string,
  maxAge: number,
  domain: string | undefined,
  sameSite: SameSite,
): string {
  // `None` is meaningless without `Secure` and the browser drops the cookie
  // outright, so it is forced rather than left to the caller to remember.
  const secure = sameSite === 'None' || isSecureContext();
  return (
    `${name}=${encodeURIComponent(value)}` +
    `; Path=/` +
    `; Max-Age=${maxAge}` +
    `; SameSite=${sameSite}` +
    (domain ? `; Domain=${domain}` : '') +
    (secure ? '; Secure' : '')
  );
}

function isSecureContext(): boolean {
  try {
    return typeof location !== 'undefined' && location.protocol === 'https:';
  } catch {
    return false;
  }
}

function writeCookie(cookie: string): boolean {
  try {
    document.cookie = cookie;
    return true;
  } catch {
    return false;
  }
}

/**
 * The domain walk-up probe.
 *
 * Setting `Domain=.customer.com` needs the registrable domain, and in a browser
 * that means either shipping a public suffix list — megabytes, against a 15 KB
 * budget — or probing. So: start at the full hostname, write a cookie, read it
 * back, widen by one label, and stop at the first refusal. The last candidate
 * that round-tripped is the widest domain this browser will accept.
 *
 * THE PROBE IS SAFE FOR EXACTLY THE REASON IT LOOKS UNSAFE. The browser already
 * enforces the public suffix list and refuses to set a cookie on `.co.uk` or
 * `.github.io`, so the walk-up stops where the PSL says it must without us
 * carrying the PSL. A customer on a shared host gets a host-only cookie and
 * nothing worse.
 *
 * Each probe uses a FRESH RANDOM VALUE and is deleted before the next attempt.
 * Without both, a cookie left behind by the narrower candidate is still
 * readable when the wider one is tested, and every candidate reports success —
 * which would scope the cookie to a public suffix if the browser allowed it,
 * and more usually just return the wrong answer with no symptom.
 */
function probeWidestDomain(token: string): string | undefined {
  let hostname: string;
  try {
    hostname = location.hostname;
  } catch {
    return undefined;
  }

  const labels = hostname.split('.');
  // `localhost`, a single-label intranet name, and an IP address all end up
  // host-only. An IP is handled by the probe itself — a `Domain` attribute on
  // one is refused — rather than by a special case we would have to keep right
  // for IPv6 as well.
  if (labels.length < 2) return undefined;

  let accepted: string | undefined;
  for (let i = 0; i <= labels.length - 2; i++) {
    const candidate = `.${labels.slice(i).join('.')}`;
    const value = `${token}${i}`;

    writeCookie(serialize(PROBE_NAME, value, 60, candidate, 'Lax'));
    const roundTripped = readCookie(PROBE_NAME) === value;
    // Delete before evaluating the next candidate, and on both the candidate
    // domain and host-only, because a browser that ignored the Domain
    // attribute will have stored it host-only.
    writeCookie(serialize(PROBE_NAME, '', 0, candidate, 'Lax'));
    writeCookie(serialize(PROBE_NAME, '', 0, undefined, 'Lax'));

    if (!roundTripped) break;
    accepted = candidate;
  }
  return accepted;
}

/**
 * Delete every stored key, WITHOUT needing a store instance.
 *
 * Withdrawal must not depend on being able to construct one. Building a store
 * runs the domain walk-up probe, which writes cookies — so a `clearAll()` that
 * required it would write to the device in service of a refusal, which is
 * self-defeating, and under `denied` the store is deliberately never created at
 * all.
 *
 * It needs no probe because it is not looking for where a cookie CAN be set: it
 * emits a deletion for host-only and for every domain suffix of the current
 * hostname. A deletion aimed at a domain that holds nothing is a no-op, so
 * over-deleting costs nothing — and it is strictly more thorough than deleting
 * on the resolved domain alone, which would miss a cookie written under a
 * different `cookieDomain` in an earlier session. The rule is that
 * withdrawal removes everything, not most things.
 */
export function eraseAll(sameSite: SameSite = 'Lax'): void {
  for (const entry of STORED_KEYS) {
    if (entry.substrate === 'local') {
      removeLocal(entry.key);
      degraded.delete(entry.key);
      continue;
    }

    // Host-only first, then every suffix. `.a.b.c`, `.b.c`, `.c` — the browser
    // ignores a deletion for a domain it never accepted.
    writeCookie(serialize(entry.key, '', 0, undefined, sameSite));
    let hostname = '';
    try {
      hostname = location.hostname;
    } catch {
      hostname = '';
    }
    const labels = hostname ? hostname.split('.') : [];
    for (let i = 0; i <= labels.length - 2; i++) {
      writeCookie(serialize(entry.key, '', 0, `.${labels.slice(i).join('.')}`, sameSite));
    }
    degraded.delete(entry.key);
  }
}

export function createStore(options: StoreOptions = {}, token = 'probe'): Store {
  const sameSite = options.cookieSameSite ?? 'Lax';
  const usable = canUseCookies();
  const domain = usable ? (options.cookieDomain ?? probeWidestDomain(token)) : undefined;

  // Asserted rather than assumed: a jar that accepts a write and stores nothing
  // (private browsing in some engines, a sandboxed iframe) must land in the
  // degraded path, not in a path that silently reads `undefined` forever.
  let persistent = false;
  if (usable) {
    const value = `${token}-rw`;
    writeCookie(serialize(PROBE_NAME, value, 60, domain, sameSite));
    persistent = readCookie(PROBE_NAME) === value;
    writeCookie(serialize(PROBE_NAME, '', 0, domain, sameSite));
    writeCookie(serialize(PROBE_NAME, '', 0, undefined, sameSite));
  }

  function remove(key: string): void {
    if (substrateFor(key) === 'local') {
      removeLocal(key);
      return;
    }
    if (!persistent) {
      degraded.delete(key);
      return;
    }
    // Delete on the resolved domain AND host-only. If the resolved domain has
    // changed since the value was written — the customer pinned `cookieDomain`,
    // or moved the site to a different subdomain — a single-domain delete
    // silently misses, and the whole point is that withdrawal deletes
    // everything rather than most things.
    writeCookie(serialize(key, '', 0, domain, sameSite));
    writeCookie(serialize(key, '', 0, undefined, sameSite));
  }

  /** Whether this store has said its local writes fail (D13): once per page load. */
  let warnedLocal = false;

  return {
    read(key) {
      // No `degraded` fallback for the local substrate, deliberately. The one
      // thing stored there is the event queue, and the queue already holds its
      // events in memory — so an in-memory mirror here would be a second copy
      // of the same data with no reader, and it would outlive the store that
      // wrote it. What a failed write costs is durability across a reload, and
      // nothing else.
      if (substrateFor(key) === 'local') return readLocal(key);
      return persistent ? readCookie(key) : degraded.get(key);
    },

    write(key, value) {
      if (substrateFor(key) === 'local') {
        // A full or blocked store means this page load's queue is memory-only:
        // the events still upload from memory, and are lost only if the page
        // closes first. Said ONCE per page load, as a warning and never through
        // `onError`: nothing is lost yet, and private
        // browsing refuses storage on every page, so a report would fill a
        // customer's error tracker with every private visitor. Nothing of the
        // customer's is ever deleted to make room.
        if (!writeLocal(key, value) && !warnedLocal) {
          warnedLocal = true;
          // eslint-disable-next-line no-console
          console.warn(
            '[togo] events cannot be saved on this device (storage is full or blocked); any not ' +
              'yet sent are lost if the page closes before they upload.',
          );
        }
        return;
      }
      if (persistent) {
        writeCookie(serialize(key, value, MAX_AGE_SECONDS, domain, sameSite));
        return;
      }
      degraded.set(key, value);
    },

    remove,

    clearAll() {
      for (const entry of STORED_KEYS) remove(entry.key);
    },

    domain,
    get persistent() {
      return persistent;
    },
  };
}
