import { defineConfig } from 'vitest/config';

/**
 * This config lives HERE and not at the repository root, and that is
 * deliberate twice over.
 *
 * This package must build and test on its own, with no notice and no
 * refactor, and the litmus test is `npm install && npm run build && npm test`
 * in this directory from a clean checkout. A config wired into an outer root
 * would vanish the moment this directory was lifted out.
 *
 * And there must be no Vitest config at any repository root above it, because
 * Vitest walks UPWARD looking for one — so a root config is inherited by every
 * per-package run, matches nothing relative to that package, and
 * `--passWithNoTests` then turns the whole suite into a no-op.
 *
 * `jsdom` because the storage layer is a cookie jar and `document.cookie` is
 * the thing under test. Its jar is `tough-cookie`, which does enforce the
 * public suffix list — verified: it accepts `.example.com` and refuses `.com`
 * and `.co.uk` — so the domain walk-up probe is genuinely exercised here. It is
 * still NOT Chrome, which is why the probe also owes one real-browser check.
 */
export default defineConfig({
  test: {
    environment: 'jsdom',
    environmentOptions: {
      // A three-label host, so the probe has something to walk up: the widest
      // acceptable domain is `.example.com`, with `.www.shop.example.com` and
      // `.shop.example.com` accepted on the way and `.com` refused. A
      // two-label URL would let a probe that returns the FIRST candidate pass.
      jsdom: { url: 'https://www.shop.example.com/' },
    },
  },
});
