#!/usr/bin/env node
/**
 * The PUBLISHED package must work, not just `dist/` in this directory: pack the
 * tarball as `npm publish` would, install it into an empty project, check that
 * `types` exists and nothing internal shipped, and import it by name in Node —
 * with no `document`, which is where this SDK runs.
 *
 * Mirrors `../browser/scripts/check-pack.mjs`, minus the browser bundle.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { internalReferences } from '../../browser/scripts/internal-reference.mjs';

const packageDir = fileURLToPath(new URL('..', import.meta.url));
const { name, types } = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
const work = mkdtempSync(join(tmpdir(), 'togo-sdk-node-pack-'));

function fail(message) {
  console.error(`check-pack: ${message}`);
  process.exitCode = 1;
}

try {
  const [packed] = JSON.parse(
    execFileSync('npm', ['pack', '--json', '--pack-destination', work], {
      cwd: packageDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
    }),
  );
  const app = join(work, 'app');
  execFileSync('mkdir', [app]);
  writeFileSync(
    join(app, 'package.json'),
    JSON.stringify({ name: 'app', type: 'module', private: true }),
  );
  execFileSync(
    'npm',
    ['install', '--no-audit', '--no-fund', '--silent', join(work, packed.filename)],
    {
      cwd: app,
      stdio: ['ignore', 'ignore', 'inherit'],
    },
  );

  const installed = join(app, 'node_modules', ...name.split('/'));
  if (!existsSync(join(installed, types))) fail(`the tarball has no ${types}, which "types" names`);

  for (const file of readdirSync(installed, { recursive: true, withFileTypes: true })) {
    if (!file.isFile()) continue;
    const path = join(file.parentPath, file.name);
    for (const { line, match } of internalReferences(readFileSync(path, 'utf8'))) {
      fail(`${path.slice(installed.length + 1)}:${line} references "${match}"`);
    }
  }

  writeFileSync(
    join(app, 'node.mjs'),
    `import { init, SDK_NAME } from '${name}';\n` +
      `if (typeof init !== 'function' || SDK_NAME !== 'sdk-node') process.exit(1);\n`,
  );
  execFileSync('node', ['node.mjs'], { cwd: app, stdio: 'inherit' });

  if (process.exitCode !== 1) {
    console.log(`  ${packed.filename} installs and imports in Node (${packed.entryCount} files)`);
  }
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
} finally {
  rmSync(work, { recursive: true, force: true });
}
