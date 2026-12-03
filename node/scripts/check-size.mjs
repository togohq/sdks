#!/usr/bin/env node
/**
 * Zero runtime dependencies and 16 KB minified per published entry point —
 * the runtime-SDK budget, applied here as in `../browser/scripts/check-size.mjs`.
 *
 * A server SDK's bytes do not land in a customer's page, so the ceiling buys
 * less here than in the browser. It is kept because what it mostly catches is
 * a DEPENDENCY — a UUID library, a retry library, an HTTP client — arriving and
 * making the next one look normal, and a server's install tree is a supply-chain
 * surface all the same. Run from this package's own `npm test`, so the gate
 * survives extraction.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';

const CEILING_BYTES = 16 * 1024;
const SDK = fileURLToPath(new URL('../', import.meta.url));
const pkg = JSON.parse(readFileSync(join(SDK, 'package.json'), 'utf8'));
const problems = [];

const runtimeDeps = ['dependencies', 'peerDependencies', 'optionalDependencies'].flatMap((field) =>
  Object.keys(pkg[field] ?? {}).map((name) => `${name} (${field})`),
);
if (runtimeDeps.length > 0) {
  problems.push(
    `this SDK defines runtime dependencies (${runtimeDeps.join(', ')}), and it must have none.`,
  );
}

for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
  const file = typeof target === 'string' ? target : target?.default;
  if (typeof file !== 'string') continue;
  const result = await build({
    entryPoints: [join(SDK, file)],
    bundle: true,
    minify: true,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    write: false,
    logLevel: 'silent',
  });
  const bytes = result.outputFiles[0].contents.byteLength;
  const gzipped = gzipSync(result.outputFiles[0].contents).byteLength;
  const over = bytes > CEILING_BYTES;
  console.log(
    `${over ? '✗' : ' '} ${subpath.padEnd(10)} ${(bytes / 1024).toFixed(1)} KB minified ` +
      `(${(gzipped / 1024).toFixed(1)} KB gzip) of ${CEILING_BYTES / 1024} KB`,
  );
  if (over) {
    problems.push(
      `${subpath} ships ${(bytes / 1024).toFixed(1)} KB minified, over the ${CEILING_BYTES / 1024} KB ` +
        `ceiling. Drop the weight, or raise the ceiling in this file, in the same commit as the reason.`,
    );
  }
}

if (problems.length > 0) {
  console.error(`\n✗ check-size\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  process.exit(1);
}
console.log('✓ check-size: within budget, no runtime dependencies');
