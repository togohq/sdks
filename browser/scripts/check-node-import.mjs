#!/usr/bin/env node
/**
 * The built package must import in plain Node, with no bundler.
 *
 * `tsc` emits import specifiers exactly as written, and `moduleResolution:
 * "bundler"` accepts `'./client'` without an extension — which every bundler
 * resolves and plain Node refuses (`Cannot find module …/dist/client`). Vite
 * hid it from the browser journeys for weeks; a Node server, a backfill script
 * or a test runner hit it on the first import. So every relative import in
 * `src/` carries `.js`, and this gate imports `dist/` the way Node does.
 *
 * Run from this package's own `npm test`, after `npm run size` has built
 * `dist/`, so the gate travels with the package rather than with any outer
 * build that might wrap it.
 */
const sdk = await import(new URL('../dist/index.js', import.meta.url).href);
if (typeof sdk.init !== 'function') {
  console.error('dist/index.js imported, but exports no init()');
  process.exit(1);
}
console.log('  dist/index.js imports in plain Node');
