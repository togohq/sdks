import type { Properties } from './envelope.js';

/**
 * Web autocapture: a page view, and when it ends, how long the page was visible
 * and how far down it was seen. On by default; `init({ autocapture: false })`
 * turns all of it off, history patch included.
 *
 * Two events a view, each charged like any event:
 *
 * - `$page_viewed` when a page is shown: on load (after a prerender ends), on a
 *   single-page app's change of PATH, and on a back/forward-cache restore. A
 *   change of only the query or the fragment is the same page.
 * - `$page_left` when the view ends: at `pagehide` (the client calls `end()`),
 *   or at the change of path that starts the next view. It carries the page and
 *   session of the view it measures, never of the moment it is sent — after
 *   `pushState` the URL already names the next page.
 *
 * `$page_left`'s three numbers:
 *
 * - `visible_duration_ms`: time with `document.visibilityState === 'visible'`,
 *   never wall-clock, so a tab left in the background adds nothing. At most 24
 *   hours.
 * - `max_scroll_page_percent`: how far down the visitor saw, as a percent of
 *   the page's height — `(scrollTop + clientHeight) / scrollHeight × 100`, the
 *   maximum over the view, one decimal, 0.0–100.0. A page that fits the screen
 *   reads 100.0.
 * - `viewport_page_percent`: what percent of the page one screen showed —
 *   `clientHeight / scrollHeight × 100`, one decimal, at least 0.1 — read at the
 *   SAME moment as the maximum, so both describe one page height even when the
 *   page grows later (lazy images, infinite scroll). It is the depth of a
 *   visitor who never scrolled, and the maximum divided by it is the number of
 *   screens scrolled.
 *
 * The worked example. One pricing page, read down to its pricing table:
 *
 *   |                            | Desktop            | Phone            |
 *   | Page height, screen height | 3,000 px, 1,000 px | 9,000 px, 700 px |
 *   | viewport_page_percent      | 33.3               | 7.8              |
 *   | max_scroll_page_percent    | 66.7               | 66.7             |
 *   | Screens scrolled           | 2.0                | 8.6              |
 *
 * The same content reached reads the same depth; the effort differs by four
 * times, and only the ratio shows it. A visitor who never scrolled reads 33.3
 * on that desktop: the first screen, not "a third of the way down". Because a
 * phone reflows a page into a much taller one, compare scroll depth within a
 * device class, never as one number across devices. A ratio, not pixels:
 * screen and page sizes in pixels would fingerprint the visitor.
 *
 * Both scroll numbers are omitted when they cannot be measured: no layout, or
 * an app that scrolls an element instead of the document (pass that element's
 * selector as `scrollRoot`), which would otherwise read 100.0 on every view.
 */
export interface AutocaptureOptions {
  /** `false` sends no `$page_viewed`. */
  pageViewed?: boolean;
  /** `false` sends no `$page_left`. */
  pageLeft?: boolean;
  /** A CSS selector for the element that scrolls, when the app does not scroll the document. */
  scrollRoot?: string;
}

export interface AutocaptureHooks {
  /** A view began; `send` is false when only `$page_left` is on. */
  view(send: boolean): void;
  /** The current view ended, with its measures. */
  leave(measures: Properties): void;
}

/** Ends the current view now, sending its `$page_left`; and stops everything. */
export interface Autocapture {
  end(): void;
  stop(): void;
}

const DAY_MS = 86_400_000;
const PERCENT = (value: number) => Math.round(Math.min(100, Math.max(0, value)) * 10) / 10;

export function startAutocapture(
  option: boolean | AutocaptureOptions | undefined,
  hooks: AutocaptureHooks,
): Autocapture | undefined {
  if (
    option === false ||
    typeof document === 'undefined' ||
    typeof history === 'undefined' ||
    typeof addEventListener !== 'function'
  )
    return undefined;
  const { pageViewed = true, pageLeft = true, scrollRoot } = option === true ? {} : (option ?? {});
  if (!pageViewed && !pageLeft) return undefined;
  const doc = document as Document & { prerendering?: boolean };

  let path: string | undefined;
  let visibleMs = 0;
  let since: number | undefined;
  let maxScroll: number | undefined;
  let viewport: number | undefined;
  let elsewhere = false;

  /** The `scrollRoot` element, looked up until it exists and then kept for the view. */
  let found: Element | null = null;
  function root(): Element | null {
    if (scrollRoot && !found?.isConnected) found = doc.querySelector(scrollRoot);
    return found || doc.scrollingElement || doc.documentElement;
  }

  function measure(el = root()): void {
    if (!el || el.scrollHeight <= 0) return;
    const depth = PERCENT(((el.scrollTop + el.clientHeight) / el.scrollHeight) * 100);
    if (maxScroll === undefined || depth > maxScroll) {
      maxScroll = depth;
      viewport = Math.max(0.1, PERCENT((el.clientHeight / el.scrollHeight) * 100));
    }
  }

  function onScroll(event: Event): void {
    const target = event.target as Element;
    const el = root();
    if (target === (doc as unknown) || target === el) measure(el);
    // An element that scrolls the page's content: tall, and taller inside than
    // out. A carousel, a code block or a text box is not one.
    else if (
      target.scrollHeight > target.clientHeight &&
      target.clientHeight * 2 > (el?.clientHeight ?? 0)
    )
      elsewhere = true;
  }

  function onVisibility(): void {
    if (path === undefined) return;
    if (doc.visibilityState === 'visible') since ??= Date.now();
    else if (since !== undefined) {
      visibleMs += Date.now() - since;
      since = undefined;
    }
  }

  /**
   * `loaded` is a document of its own: a load, a prerender ending, a bfcache
   * restore. A single-page app's change of path is not — its old content and
   * scroll position are still there until the router renders and scrolls, so
   * its first depth comes from the scroll events that follow.
   */
  function begin(loaded = true): void {
    if (doc.prerendering) return;
    path = location.pathname;
    visibleMs = 0;
    since = doc.visibilityState === 'visible' ? Date.now() : undefined;
    maxScroll = viewport = undefined;
    elsewhere = false;
    if (loaded) measure();
    hooks.view(pageViewed);
  }

  /**
   * `last` reads the page once more: at `pagehide` it is still this view's. At
   * a change of path it may already be the next page's — routers render
   * before or after `pushState`, and the back button restores the next page's
   * scroll — so the view keeps what its scroll events measured.
   */
  function end(last = true): void {
    if (path === undefined) return;
    path = undefined;
    if (!pageLeft) return;
    if (last) measure();
    const el = root();
    // An element scrolled while the document cannot: the document's 100.0
    // would be a wrong answer, so the depth is omitted rather than sent.
    const unseen = elsewhere && !!el && el.scrollHeight <= el.clientHeight;
    const measures: Properties = {
      visible_duration_ms: Math.min(
        DAY_MS,
        Math.round(visibleMs + (since === undefined ? 0 : Date.now() - since)),
      ),
    };
    if (maxScroll !== undefined && !unseen) {
      measures['max_scroll_page_percent'] = maxScroll;
      measures['viewport_page_percent'] = viewport!;
    }
    hooks.leave(measures);
  }

  /** A change of path is a new view; a query or fragment change is not. */
  function moved(): void {
    if (path === undefined || location.pathname === path) return;
    end(false);
    begin(false);
  }

  // Wrapped, never replaced: the original runs first and its result is
  // returned, so nothing of ours can stop a navigation.
  const patched: [string, unknown, unknown][] = [];
  for (const name of ['pushState', 'replaceState'] as const) {
    const original = history[name];
    const wrapper = function (this: History, ...args: Parameters<History['pushState']>) {
      const result = original.apply(this, args);
      try {
        moved();
      } catch {
        // Ours, never the navigation's.
      }
      return result;
    };
    history[name] = wrapper;
    patched.push([name, original, wrapper]);
  }

  function onShow(event: Event): void {
    // A back/forward-cache restore: the visitor came back, a new view.
    if ((event as PageTransitionEvent).persisted) begin();
  }
  function onPrerendered(): void {
    if (path === undefined) begin();
  }

  const listeners: [EventTarget, string, (event: Event) => void, AddEventListenerOptions?][] = [
    [globalThis as unknown as EventTarget, 'popstate', moved],
    [globalThis as unknown as EventTarget, 'pageshow', onShow],
    [doc, 'visibilitychange', onVisibility],
    [doc, 'prerenderingchange', onPrerendered],
    [doc, 'scroll', onScroll, { capture: true, passive: true }],
  ];
  for (const [target, type, listener, options] of listeners)
    target.addEventListener(type, listener, options);

  // After `init()` returns: a bad write key has disabled the client by then,
  // and an `identify()` right after `init()` is on the first page view.
  let stopped = false;
  Promise.resolve()
    .then(() => stopped || begin())
    .catch(() => undefined);

  return {
    end,
    stop() {
      stopped = true;
      for (const [target, type, listener, options] of listeners)
        target.removeEventListener(type, listener, options);
      // Unwrapped only if nothing wrapped ours since; otherwise left calling
      // through, which a later wrapper still depends on.
      for (const [name, original, wrapper] of patched)
        if (history[name as 'pushState'] === wrapper)
          history[name as 'pushState'] = original as History['pushState'];
    },
  };
}
