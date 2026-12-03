#!/usr/bin/env node
/**
 * The PUBLISHED package must work, not just `dist/` in this directory.
 *
 * `check-node-import.mjs` imports `dist/` by path, which cannot see what
 * `npm publish` would ship: a file left out of `files`, an `exports` map that
 * points at nothing, a `types` path that does not exist. So this packs the
 * tarball exactly as `npm publish` would, installs it into an empty project,
 * and imports it by its package name twice — once in plain Node and once through
 * a bundler (esbuild, already a devDependency for the size check), because
 * those are the two ways a customer loads it.
 *
 * It also reads every file in the tarball for references into the closed
 * repository — a design doc, a decision record, the repository's agent
 * instructions, an internal package or path.
 * The source's comments are written for us, and `removeComments` in
 * `tsconfig.json` is what keeps them out of `dist/`; a build change that brought
 * them back, or a CHANGELOG line citing a PRD, would ship to every customer
 * who opens `node_modules` and could not be taken back.
 *
 * Run from this package's own `npm test`, after `npm run size` has built
 * `dist/`, so the gate travels with the package rather than with any outer
 * build that might wrap it.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { internalReferences } from './internal-reference.mjs';

const packageDir = fileURLToPath(new URL('..', import.meta.url));
const { name, types } = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
const work = mkdtempSync(join(tmpdir(), 'togo-sdk-pack-'));

function fail(message) {
  console.error(`check-pack: ${message}`);
  process.exitCode = 1;
}

try {
  const [packed] = JSON.parse(
    execFileSync('npm', ['pack', '--json', '--pack-destination', work], {
      cwd: packageDir,
      encoding: 'utf8',
      // `prepublishOnly` is not run by `npm pack`; the build already ran.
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
    `import { init } from '${name}';\nif (typeof init !== 'function') process.exit(1);\n`,
  );
  execFileSync('node', ['node.mjs'], { cwd: app, stdio: 'inherit' });

  writeFileSync(join(app, 'entry.js'), `import { init } from '${name}';\nwindow.togo = init;\n`);
  const bundled = await build({
    absWorkingDir: app,
    entryPoints: ['entry.js'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    logLevel: 'silent',
  });
  if (bundled.outputFiles[0].text.length === 0) fail('the bundler produced nothing');

  if (process.exitCode !== 1) {
    console.log(
      `  ${packed.filename} installs, imports in Node and bundles (${packed.entryCount} files)`,
    );
  }
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
} finally {
  rmSync(work, { recursive: true, force: true });
}
