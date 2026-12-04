import {
  MAX_ENVELOPE_PROPERTY_VALUE_LENGTH,
  MAX_TIMEZONE_LENGTH,
  type PageContext,
} from './envelope.js';
import { emailPattern } from './reserved.js';

/**
 * Page context and timezone, read on the device.
 *
 * **Where the event happened is read per event; how the visit arrived is read
 * once.** A single-page app calls `init()` once and changes route with
 * `pushState`, so a path read at `init()` would credit every page view of the
 * visit to the landing page — a chart that is wrong and looks right. The
 * referrer and the campaign describe the arrival, so the landing page's are
 * the right ones for every event of the page load.
 *
 * **No personal data in event properties, enforced on the device.** The query string and the fragment never travel;
 * only the five `utm_*` keys are read out of the query, by name. Every email
 * address in what does travel is replaced with `REDACTED_EMAIL` — a constant, never a
 * hash: a hash of an address is reversible by anyone holding a list of
 * addresses, and "this is a different address" is the linkage that makes it
 * personal data. A token in a path (`/reset/tok_…`) is NOT detected; this
 * narrows the exposure, it does not close it.
 */

/**
 * `local@domain.tld`. The server's email detector, with
 * the URL delimiters `/ ? # & =` added to both excluded classes, so a match
 * stops at a path segment instead of swallowing the slash before it.
 * A contract test on the server side holds the two together:
 * nothing this sends may trip the server's detector.
 */
const EMAIL = emailPattern('/?#&=', 'gi');
const REDACTED = 'REDACTED_EMAIL';
const UTM_KEYS = ['source', 'medium', 'campaign', 'term', 'content'] as const;

/**
 * Replace every email address, written with `@` or with its escape `%40`, so
 * `/parent%40example.com/` is caught too. Only `%40` is decoded, never the
 * whole string: a malformed escape elsewhere would make `decodeURIComponent`
 * throw and hide the address, and decoding `%2F` or `%C3%A9` would respell —
 * or restructure — the rest of the path, splitting one route into two.
 */
export function redactEmails(text: string): string {
  const raw = text.replace(EMAIL, REDACTED);
  const at = raw.replace(/%40/gi, '@');
  const redacted = at.replace(EMAIL, REDACTED);
  return redacted === at ? raw : redacted;
}

/** Over the edge's cap, a field is omitted — never truncated. */
function bounded(text: string | null | undefined, max = MAX_ENVELOPE_PROPERTY_VALUE_LENGTH) {
  return text && text.length <= max ? text : undefined;
}

/** `origin + pathname` of an absolute URL, redacted; nothing else of it. */
function originAndPath(href: string): { url?: string; path?: string } {
  try {
    const parsed = new URL(href);
    const path = redactEmails(parsed.pathname);
    return { url: bounded(parsed.origin + path), path: bounded(path) };
  } catch {
    return {};
  }
}

/** What describes the arrival: read once, at `init()`. Stores nothing. */
export type Landing = Pick<PageContext, 'referrer' | 'utm'>;

export function readLanding(): Landing | undefined {
  if (typeof location === 'undefined') return undefined;
  const landing: Landing = {};
  const referrer = typeof document === 'undefined' ? '' : document.referrer;
  if (referrer) landing.referrer = originAndPath(referrer).url;
  const query = new URLSearchParams(location.search);
  const utm: NonNullable<Landing['utm']> = {};
  for (const key of UTM_KEYS) {
    const value = bounded(redactEmails(query.get(`utm_${key}`) ?? ''));
    if (value) utm[key] = value;
  }
  if (Object.keys(utm).length > 0) landing.utm = utm;
  return landing;
}

/** Where this event happened, plus the landing. Read at `track()` time. */
export function readPage(landing: Landing | undefined): PageContext | undefined {
  if (landing === undefined) return undefined;
  // An absent field is an `undefined` key, which the JSON to the edge drops.
  return { ...originAndPath(location.href), ...landing };
}

/** The device's IANA zone, or nothing on a host without `Intl`. */
export function readTimezone(): string | undefined {
  try {
    return bounded(Intl.DateTimeFormat().resolvedOptions().timeZone, MAX_TIMEZONE_LENGTH);
  } catch {
    return undefined;
  }
}
