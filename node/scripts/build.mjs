#!/usr/bin/env node
/**
 * One bundled ESM file, plus definitions.
 *
 * The envelope, the limits, the key classes and the default-properties merge
 * are SOURCE in `../browser/src`, shared rather than published as a third
 * package: a `@togohq/sdk-core` would be a runtime dependency of both SDKs,
 * which the zero-dependency rule refuses.
 * So esbuild bundles them in here, and tsc emits definitions for both trees —
 * which is why `types` points under `dist/types/node/src/`. Both directories
 * sit side by side in every checkout of this repository, so nothing reaches
 * outside it.
 */
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const packageDir = fileURLToPath(new URL('..', import.meta.url));
rmSync(new URL('../dist', import.meta.url), { recursive: true, force: true });

await build({
  absWorkingDir: packageDir,
  entryPoints: ['src/index.ts'],
  outfile: 'dist/index.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  legalComments: 'none',
  sourcemap: false,
});

execFileSync('npx', ['tsc', '-p', 'tsconfig.json'], { cwd: packageDir, stdio: 'inherit' });
