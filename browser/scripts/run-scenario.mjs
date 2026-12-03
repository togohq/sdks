#!/usr/bin/env node
/**
 * Drive the built SDK through a scenario or a mix from `../scenarios/`.
 *
 *   node scripts/run-scenario.mjs <name> --endpoint <url> --write-key <key>
 *   node scripts/run-scenario.mjs <name> --record [--out <file>]
 *   node scripts/run-scenario.mjs --update-expected [<name>…]
 *
 * Send mode checks the key once (`GET /v1/key`), runs every visitor offline on a
 * virtual clock, releases the network, and exits non-zero unless every upload
 * was accepted with exactly the expected rejections. Record mode answers every
 * upload itself and prints the normalized batches — the golden envelopes under
 * `../scenarios/expected/` are this output for a fixed seed and clock.
 *
 * Needs `npm run build` first: it imports `dist/`, as a customer would.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { acceptedCounts, drive, normalize } from './scenarios/drive.mjs';
import {
  DEFAULT_ROOT,
  funnelCounts,
  load,
  loadFunnels,
  planMix,
  planVisitor,
  scenarioNames,
} from './scenarios/format.mjs';

/** The golden recordings' clock, seed and run id. Changing one re-records all. */
export const GOLDEN = { now: Date.parse('2026-10-21T12:00:00.000Z'), seed: 1, runId: 'golden' };

const USAGE = `
Drive the SDK through a scenario or a mix in ../scenarios/.

  run-scenario.mjs <name> --endpoint <url> --write-key <key> [--seed <n>] [--run-id <id>]
  run-scenario.mjs <name> --record [--out <file>]
  run-scenario.mjs --update-expected [<name>…]     every scenario when none is named
`;

function parseArgs(argv) {
  const options = { names: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) throw new Error(`${arg} needs a value`);
      i += 1;
      return next;
    };
    if (arg === '--endpoint') options.endpoint = value();
    else if (arg === '--write-key') options.writeKey = value();
    else if (arg === '--seed') options.seed = Number(value());
    else if (arg === '--run-id') options.runId = value();
    else if (arg === '--out') options.out = value();
    else if (arg === '--root') options.root = value();
    else if (arg === '--record') options.record = true;
    else if (arg === '--update-expected') options.updateExpected = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg.startsWith('--')) throw new Error(`unknown argument ${arg}`);
    else options.names.push(arg);
  }
  return options;
}

/** Plans for a scenario or a mix, by name. */
export function plansFor(name, { now, runId, seed, root = DEFAULT_ROOT }) {
  const loaded = load(name, root);
  if (loaded.kind === 'mix') {
    return {
      plans: planMix(loaded.mix, { now, runId, seed: seed ?? loaded.mix.seed }),
      mix: loaded.mix,
    };
  }
  return { plans: [planVisitor(loaded.scenario, { seed: seed ?? 1, n: 1, now, runId })] };
}

/** One scenario's golden recording: the normalized batches under `GOLDEN`. */
export async function recordGolden(name, init, root = DEFAULT_ROOT) {
  const { plans } = plansFor(name, { ...GOLDEN, root });
  const { sent } = await drive(plans, {
    init,
    endpoint: 'https://in.example.test',
    writeKey: 'togo_pkt_scenarioRecordingKey00',
    now: GOLDEN.now,
    record: true,
  });
  return {
    scenario: name,
    now: new Date(GOLDEN.now).toISOString(),
    seed: GOLDEN.seed,
    batches: normalize(sent),
  };
}

async function checkKey(endpoint, writeKey) {
  let response;
  try {
    response = await fetch(`${endpoint.replace(/\/$/, '')}/v1/key`, {
      headers: { 'X-Write-Key': writeKey },
    });
  } catch (error) {
    throw new Error(
      `the edge is not answering at ${endpoint}: ${error instanceof Error ? error.message : error}`,
    );
  }
  if (response.status === 401)
    throw new Error(`the edge refused the write key (401): ${writeKey.slice(0, 13)}…`);
  if (!response.ok) throw new Error(`GET /v1/key answered ${response.status}`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  const root = options.root ?? DEFAULT_ROOT;
  const { init } = await import(new URL('../dist/index.js', import.meta.url).href);

  if (options.updateExpected) {
    const names = options.names.length > 0 ? options.names : scenarioNames(root);
    for (const name of names) {
      const golden = await recordGolden(name, init, root);
      writeFileSync(join(root, 'expected', `${name}.json`), `${JSON.stringify(golden, null, 2)}\n`);
      process.stdout.write(`  expected/${name}.json — ${golden.batches.length} batch(es)\n`);
    }
    return 0;
  }

  if (options.names.length !== 1) throw new Error('name one scenario or mix');
  const [name] = options.names;

  if (options.record) {
    const golden = await recordGolden(name, init, root);
    const text = `${JSON.stringify(golden, null, 2)}\n`;
    if (options.out) writeFileSync(options.out, text);
    else process.stdout.write(text);
    return 0;
  }

  if (!options.endpoint || !options.writeKey)
    throw new Error('--endpoint and --write-key, or --record');
  const result = await run(name, options);
  if (options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else printSummary(result);
  return result.problems.length > 0 ? 1 : 0;
}

/**
 * Send one scenario or mix to an edge. Exported for the orchestration in the
 * monorepo, which seeds the customer first and then calls this.
 */
export async function run(name, { endpoint, writeKey, init, seed, runId, root = DEFAULT_ROOT }) {
  const sdkInit = init ?? (await import(new URL('../dist/index.js', import.meta.url).href)).init;
  await checkKey(endpoint, writeKey);
  const now = Date.now();
  const id = runId ?? now.toString(36);
  const { plans, mix } = plansFor(name, { now, runId: id, seed, root });
  const { sent, logs, premature, problems } = await drive(plans, {
    init: sdkInit,
    endpoint,
    writeKey,
    now,
  });
  return {
    name,
    kind: mix ? 'mix' : 'scenario',
    runId: id,
    visitors: plans.length,
    uploads: sent.length,
    premature,
    accepted: acceptedCounts(sent),
    funnels: funnelCounts(plans, loadFunnels(root)).filter((f) => f.counts[0] > 0),
    problems,
    sdkErrors: logs.filter((log) => log.level === 'error').length,
  };
}

export function printSummary(result) {
  const lines = [
    `${result.kind} ${result.name}: ${result.visitors} visitor(s), ${result.uploads} upload(s), run ${result.runId}`,
    '',
    '  accepted, by event name:',
    ...Object.entries(result.accepted)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, count]) => `    ${String(count).padStart(6)}  ${name}`),
  ];
  if (result.funnels.length > 0) {
    lines.push('', '  funnels — visitors reaching each step:');
    for (const funnel of result.funnels) {
      lines.push(`    ${funnel.id} ${funnel.name}: ${funnel.counts.join(' → ')}`);
    }
  }
  if (result.premature > 0) {
    lines.push(
      '',
      `  ${result.premature} upload(s) attempted before the release were held and retried`,
    );
  }
  lines.push('');
  if (result.problems.length === 0)
    lines.push('  OK — every upload accepted, every expected rejection returned');
  else lines.push('  FAILED:', ...result.problems.map((p) => `    - ${p}`));
  process.stdout.write(`${lines.join('\n')}\n`);
}

if (import.meta.url === new URL(process.argv[1], 'file:').href) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(
        `run-scenario: ${error instanceof Error ? error.message : error}\n${USAGE}`,
      );
      process.exitCode = 1;
    },
  );
}
