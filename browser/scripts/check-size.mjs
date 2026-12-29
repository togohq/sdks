#!/usr/bin/env node
/**
 * A ceiling on what this SDK costs a customer's page.
 *
 * Same pattern as the ingest Worker's 400 KB budget and the marketing site's
 * 60 KB per-route budget: a hard number in the build, raised DELIBERATELY, in the same
 * commit as the reason. Raising it quietly is the failure mode; the number
 * existing is what makes the conversation happen.
 *
 * This one is the most load-bearing of the three, because it is the only budget
 * whose bytes land in somebody else's product. An over-budget Worker costs us
 * CPU we can go and fix; an over-budget SDK costs every customer page that
 * installs it, on a version we cannot recall, for as long as they do not
 * upgrade. There is no deploy that takes it back.
 *
 * WHY THIS LIVES HERE AND NOT IN THE ROOT. This package must build and test on
 * its own, with no notice and no refactor, and the litmus test is
 * `npm install && npm run build && npm test` in this directory from a clean
 * checkout. A gate wired into turbo or the root workspace would vanish the
 * moment the directory was lifted out — which is precisely when nobody is
 * watching the number. So it is a plain Node script with one devDependency, run
 * from this package's own `npm test`.
 *
 * MEASURES UNCOMPRESSED, MINIFIED BYTES, and gzip is printed but not gated. The
 * uncompressed number is the one that composes: `check-route-budget.mjs` counts
 * uncompressed bytes against 60 KB per route, so this budget can be subtracted
 * from that one. A gzip ceiling cannot be reconciled against it, and gzip also
 * varies with the customer's bundler and CDN, which makes it the wrong thing to
 * fail a build on.
 *
 * MEASURES THE WHOLE ENTRY POINT, not what a tree-shaking bundler would keep.
 * `sideEffects: false` means a customer importing one function gets less than
 * this, and that is a bonus rather than the budget — the number that belongs in
 * a ceiling is the one somebody gets for `import { createClient }`.
 *
 * Weighs `dist/`, because what ships is what `exports` points at, not what
 * `src/` happens to contain. `npm run size` builds first so the gate is
 * self-sufficient from anywhere, the same way `check-worker-size.mjs` runs its
 * own wrangler dry-run.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';

/**
 * 27 KB, uncompressed, minified, per published entry point.
 *
 * Why this number: a quarter of the www route ceiling, so adopting our own SDK on our
 * own site never becomes an argument about raising that gate; roughly a tenth of
 * the vendor SDK it replaces; loose enough for the durable offline queue, skew
 * correction, identity persistence, batching, backoff and error capture; and
 * tight enough that a single dependency — a UUID library, a UA parser, a
 * stack-trace parser — trips it on its own. That last property is the point.
 *
 * Raised from 15 KB on 2026-11-06, when the bundle stood at 15,358 bytes —
 * 2 under — and sending a reserved `$` name under a test key, so
 * `verify_tracking` reports it, took it to ~15.7 KB. Raised to 19 KB on
 * 2026-11-09 for `getExperiment()`, which took the bundle
 * to 19,353 bytes: the cache, the exposure record, the stamp and the test-key
 * path, all first-party and no dependency, and set here from the built size so
 * the number stays a gate rather than a target. Raised to 20 KB the same day, at
 * 19.4 KB, because a device or a returning user must count as one entry across
 * `reset()`, which needs a record of its own. Raised to 21 KB on 2026-11-13, at
 * 20,479 bytes, for `init({ onError })`: the reporter, the
 * codes and the drop sites took it to 21,504 after the longest message was cut.
 * Raised to 22 KB the same day, at 21,498 bytes, so the reserved-`$`-key log line
 * says what happened and what to do ("was not sent … Rename it without the $")
 * instead of `"$os" dropped: $ is reserved`, which every byte had been cut to fit.
 * Raised to 23 KB on 2026-11-22, at 22,526 bytes — 2 under — when an over-long
 * property value began being cut rather than refused, and `onError`
 * gained the `property` field, the kept event's id for a cut, and the value's
 * length in its message: 22,682 bytes, all first-party, no dependency.
 * Raised to 24 KB on 2026-11-23, at 23.9 KB, for the size limits:
 * an event over 256 KiB dropped and reported at track(), a
 * batch byte budget and the page-close budget, the queue measured in UTF-8 bytes,
 * a batch kept in storage until its response settles it, and the storage-failure
 * warning — each a loss a customer would otherwise not see, all first-party.
 * Raised to 25 KB the same day, at 24,575 bytes — 1 under — when the page-close
 * batch began skipping an event too big for it instead of stopping there, so one
 * large event at the head of the queue no longer keeps every event behind it from
 * leaving as the page closes: 24,584 bytes, all first-party.
 * Raised to 27 KB the same day, at 24,584 bytes, for web autocapture:
 * `$page_viewed` on load, on a change of path and
 * on a back/forward-cache restore, `$page_left` with the visible-time and scroll
 * trackers, the history wrapper, and the page-close batch leading with
 * `$page_left`: 26,731 bytes, all first-party. A second entry point was
 * refused: a customer who must know to import it does not get dwell.
 * Raised to 28 KB on 2026-12-28, at 27,391 bytes, for fetching every experiment
 * at start-up: one request answers every getExperiment(), and a name missing
 * from that complete answer is not_found at once, so no call waits on a first
 * connection and a slow one no longer hands a far-away visitor the default
 * variant uncounted: 27,785 bytes, all first-party.
 */
const CEILING_BYTES = 28 * 1024;

const SDK = fileURLToPath(new URL('../', import.meta.url));
const pkg = JSON.parse(readFileSync(join(SDK, 'package.json'), 'utf8'));
const problems = [];

/**
 * Every entry point `exports` publishes, so a new subpath is measured the day it
 * is added rather than the day somebody remembers to add it here.
 */
function publishedEntries(exports) {
  const entries = [];
  for (const [subpath, target] of Object.entries(exports ?? {})) {
    const file = typeof target === 'string' ? target : target?.default;
    if (typeof file === 'string' && file.endsWith('.js')) entries.push({ subpath, file });
  }
  return entries;
}

/**
 * Zero runtime dependencies, asserted rather than merely true today.
 *
 * The cheaper half of the budget and the half that does most of the work: the
 * byte ceiling catches a heavy dependency, this catches the light one that
 * arrives first and makes the heavy one look normal. It is also what keeps the
 * install honest — a transitive tree is a supply-chain surface on every customer
 * page, and a version range we do not control.
 */
/**
 * ALL THREE RUNTIME FIELDS, not just `dependencies`.
 *
 * `peerDependencies` and `optionalDependencies` both land in a consumer's
 * install, so checking only `dependencies` left the gate reporting "no runtime
 * dependencies" while either could be added freely. `peerDependencies` is the
 * one that matters here twice over: this repository bans it outright, and it
 * is the field whose whole purpose is to make a dependency somebody else's
 * problem — which for a public SDK means the customer's.
 */
const RUNTIME_DEP_FIELDS = ['dependencies', 'peerDependencies', 'optionalDependencies'];
const runtimeDeps = RUNTIME_DEP_FIELDS.flatMap((field) =>
  Object.keys(pkg[field] ?? {}).map((name) => `${name} (${field})`),
);
if (runtimeDeps.length > 0) {
  problems.push(
    `this SDK defines runtime dependencies (${runtimeDeps.join(', ')}), and it must have none. ` +
      `Vendor the few lines you need, or make the case in the commit that adds it.`,
  );
}

const entries = publishedEntries(pkg.exports);
if (entries.length === 0) {
  problems.push('package.json `exports` publishes no JavaScript entry point to weigh');
}

for (const { subpath, file } of entries) {
  let bundled;
  try {
    const result = await build({
      entryPoints: [join(SDK, file)],
      bundle: true,
      minify: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2020',
      write: false,
      logLevel: 'silent',
    });
    bundled = result.outputFiles[0].contents;
  } catch (error) {
    problems.push(
      `${subpath} → ${file} could not be bundled: ${error.message.split('\n')[0]}. ` +
        `Run \`npm run build\` first — this gate weighs dist/, not src/.`,
    );
    continue;
  }

  const bytes = bundled.byteLength;
  const gzipped = gzipSync(bundled).byteLength;
  const over = bytes > CEILING_BYTES;
  console.log(
    `${over ? '✗' : ' '} ${subpath.padEnd(10)} ${(bytes / 1024).toFixed(1)} KB minified ` +
      `(${(gzipped / 1024).toFixed(1)} KB gzip) of ${CEILING_BYTES / 1024} KB`,
  );
  if (over) {
    problems.push(
      `${subpath} ships ${(bytes / 1024).toFixed(1)} KB minified, over the ` +
        `${CEILING_BYTES / 1024} KB ceiling. These bytes land in a customer's page on a version ` +
        `we cannot recall. Drop the weight, or raise the ceiling in this file, in the same ` +
        `commit as the reason.`,
    );
  }
}

if (problems.length > 0) {
  console.error(`\n✗ check-size\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  process.exit(1);
}
console.log('✓ check-size: within budget, no runtime dependencies');
