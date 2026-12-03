/**
 * The scenario format: load, validate, and turn a scenario into a timeline.
 *
 * A scenario is what an app does with the SDK — `track`, `identify`,
 * `setPersonProperties`, `setConsent`, `reset`, `flush` — never what goes over
 * the wire, so the same file can drive a second SDK. Everything here is plain
 * data in, plain data out: no SDK, no network, no clock. `drive.mjs` performs
 * the timeline this module produces.
 *
 * Spec: ../scenarios/README.md.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** `../scenarios/`, beside this package — the two always ship together. */
export const DEFAULT_ROOT = fileURLToPath(new URL('../../../scenarios/', import.meta.url));

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * Where a visitor's events may land: no earlier than `now − WINDOW_MS`, no later
 * than `now − END_MARGIN_MS`.
 *
 * Six and a half days, not seven, because the edge and the SDK both refuse an
 * event older than `MAX_EVENT_AGE_MS` (7 days) — measured at upload, which is
 * after planning — and an event planned at the very edge would be refused for
 * the minutes the run took. The margin at the end keeps the last event in the
 * past however the device clock is skewed.
 */
export const WINDOW_MS = 6 * DAY + 12 * HOUR;
export const END_MARGIN_MS = MINUTE;

/** A step with no `at` follows the previous one after this much, seeded. */
export const DEFAULT_GAP_MS = { min: 2 * SECOND, max: 20 * SECOND };

/**
 * One upload per device. `drive.mjs` sets the SDK's batch size to this, which
 * is also the edge's `MAX_BATCH_SIZE`; a scenario that queued more on one
 * device would be split across uploads the runner does not control.
 */
export const MAX_EVENTS_PER_DEVICE = 500;

export const VERBS = [
  'track',
  'identify',
  'setPersonProperties',
  'setConsent',
  'reset',
  'flush',
  'include',
];
const STEP_KEYS = new Set([...VERBS, 'properties', 'at', 'actor', 'device', 'expectRejected']);
const SCENARIO_KEYS = new Set([
  '$schema',
  'name',
  'description',
  'init',
  'deviceClockOffsetMs',
  'steps',
]);
const MIX_KEYS = new Set(['$schema', 'name', 'description', 'seed', 'scenarios']);
/** The `init()` options a scenario may set. Transport options are the runner's. */
const INIT_KEYS = new Set(['consent', 'onDenied', 'sessionTimeoutSeconds', 'defaultProperties']);
const CONSENT_STATES = ['not_required', 'pending', 'granted', 'denied'];
const DEVICE_NAME = /^[a-z][a-z0-9_]{0,31}$/;
const NAME = /^[a-z][a-z0-9_]*$/;

// ── Loading ──────────────────────────────────────────────────────────────────

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * A scenario or a mix, by name. **A name is never both** — the command takes
 * either, so the validator refuses the ambiguity rather than picking one.
 */
export function load(name, root = DEFAULT_ROOT) {
  const scenarioPath = join(root, 'scenarios', `${name}.json`);
  const mixPath = join(root, 'mixes', `${name}.json`);
  const isScenario = existsSync(scenarioPath);
  const isMix = existsSync(mixPath);
  if (isScenario && isMix) throw new Error(`"${name}" is both a scenario and a mix; rename one`);
  if (isScenario) return { kind: 'scenario', scenario: loadScenario(name, root) };
  if (isMix) return { kind: 'mix', mix: loadMix(name, root) };
  throw new Error(`no scenario or mix named "${name}" under ${root}`);
}

export function loadScenario(name, root = DEFAULT_ROOT) {
  return validateScenario(readJson(join(root, 'scenarios', `${name}.json`)), root, name);
}

export function loadMix(name, root = DEFAULT_ROOT) {
  const mix = readJson(join(root, 'mixes', `${name}.json`));
  const problems = [];
  for (const key of Object.keys(mix)) {
    if (!MIX_KEYS.has(key)) problems.push(`unknown key "${key}"`);
  }
  if (mix.name !== name) problems.push(`name must be "${name}", the file's name`);
  if (!Number.isSafeInteger(mix.seed)) problems.push('seed must be an integer');
  if (!Array.isArray(mix.scenarios) || mix.scenarios.length === 0) {
    problems.push('scenarios must be a non-empty array');
  }
  if (problems.length > 0) throw new Error(`mix ${name}: ${problems.join('; ')}`);

  const entries = mix.scenarios.map((entry, i) => {
    if (!Number.isSafeInteger(entry.weight) || entry.weight < 1) {
      throw new Error(`mix ${name} scenarios[${i}]: weight must be a positive integer`);
    }
    return { scenario: loadScenario(entry.scenario, root), weight: entry.weight };
  });
  return { name: mix.name, description: mix.description, seed: mix.seed, entries };
}

/** Every scenario file's name, for `--all` and the golden test. */
export function scenarioNames(root = DEFAULT_ROOT) {
  const dir = join(root, 'scenarios');
  return readdirSync(dir)
    .filter((file) => file.endsWith('.json'))
    .map((file) => file.slice(0, -'.json'.length))
    .sort();
}

// ── Validation ───────────────────────────────────────────────────────────────

/**
 * Expand `include`s and refuse every shape the runner cannot perform honestly.
 * Throws one error listing every problem, so a scenario is fixed in one pass.
 */
export function validateScenario(raw, root = DEFAULT_ROOT, expectedName = raw?.name) {
  const where = `scenario ${expectedName ?? '?'}`;
  const problems = [];
  for (const key of Object.keys(raw ?? {})) {
    if (!SCENARIO_KEYS.has(key)) problems.push(`unknown key "${key}"`);
  }
  if (raw?.name !== expectedName || !NAME.test(String(raw?.name))) {
    problems.push(`name must be "${expectedName}", lowercase snake_case, the file's name`);
  }
  for (const key of Object.keys(raw?.init ?? {})) {
    if (!INIT_KEYS.has(key)) {
      problems.push(`init.${key} is not a scenario option (${[...INIT_KEYS].join(', ')})`);
    }
  }
  if (raw?.init?.consent !== undefined && !CONSENT_STATES.includes(raw.init.consent)) {
    problems.push(`init.consent must be one of ${CONSENT_STATES.join(', ')}`);
  }
  const offset = raw?.deviceClockOffsetMs ?? 0;
  if (!Number.isSafeInteger(offset) || Math.abs(offset) > DAY) {
    problems.push('deviceClockOffsetMs must be an integer within a day');
  }
  if (!Array.isArray(raw?.steps) || raw.steps.length === 0) {
    problems.push('steps must be a non-empty array');
  }
  if (problems.length > 0) throw new Error(`${where}: ${problems.join('; ')}`);

  const steps = expand(raw.steps, root, [raw.name], problems);
  steps.forEach((step) => checkStep(step, problems));
  if (problems.length === 0) checkTimeline(steps, problems);
  if (problems.length > 0) throw new Error(`${where}: ${problems.join('; ')}`);

  return {
    name: raw.name,
    description: raw.description ?? '',
    init: raw.init ?? {},
    deviceClockOffsetMs: offset,
    steps,
  };
}

/**
 * Inline `include`s: a fragment under `fragments/`, or another scenario.
 * Each expanded step remembers where it came from, so a problem names it.
 */
function expand(steps, root, chain, problems) {
  const out = [];
  steps.forEach((step, i) => {
    const origin = `${chain.at(-1)}.steps[${i}]`;
    if (step === null || typeof step !== 'object' || Array.isArray(step)) {
      problems.push(`${origin}: a step is an object`);
      return;
    }
    if (step.include === undefined) {
      out.push({ ...step, origin });
      return;
    }
    const name = step.include;
    if (Object.keys(step).length !== 1) {
      problems.push(`${origin}: include takes no other keys`);
      return;
    }
    if (chain.includes(name)) {
      problems.push(`${origin}: include "${name}" is circular (${[...chain, name].join(' → ')})`);
      return;
    }
    const path = [
      join(root, 'fragments', `${name}.json`),
      join(root, 'scenarios', `${name}.json`),
    ].find(existsSync);
    if (!path) {
      problems.push(`${origin}: no fragment or scenario named "${name}"`);
      return;
    }
    const included = readJson(path);
    if (!Array.isArray(included.steps)) {
      problems.push(`${origin}: "${name}" has no steps`);
      return;
    }
    out.push(...expand(included.steps, root, [...chain, name], problems));
  });
  return out;
}

function checkStep(step, problems) {
  const at = step.origin;
  const verbs = VERBS.filter((verb) => step[verb] !== undefined);
  if (verbs.length !== 1) {
    problems.push(
      `${at}: exactly one of ${VERBS.join(', ')} (found ${verbs.join(', ') || 'none'})`,
    );
    return;
  }
  const [verb] = verbs;
  for (const key of Object.keys(step)) {
    if (key !== 'origin' && !STEP_KEYS.has(key)) problems.push(`${at}: unknown key "${key}"`);
  }
  if (step.properties !== undefined && verb !== 'track') {
    problems.push(`${at}: properties belong to track`);
  }
  if (step.actor !== undefined && !['client', 'server'].includes(step.actor)) {
    problems.push(`${at}: actor is client or server`);
  }
  if (step.actor === 'server' && verb !== 'track') {
    problems.push(
      `${at}: a server step only tracks — the server SDK names the scenario's user on every call`,
    );
  }
  if (step.actor === 'server' && step.device !== undefined) {
    problems.push(`${at}: a server step has no device`);
  }
  if (step.device !== undefined && !DEVICE_NAME.test(String(step.device))) {
    problems.push(`${at}: device is a short lowercase name`);
  }
  if (step.expectRejected !== undefined) {
    if (verb !== 'track') problems.push(`${at}: expectRejected belongs to track`);
    if (typeof step.expectRejected !== 'string' || !NAME.test(step.expectRejected)) {
      problems.push(`${at}: expectRejected is a RejectionCode, e.g. timestamp_too_far_future`);
    }
  }
  if (step.at !== undefined) {
    const parsed = parseAt(step.at);
    if (!parsed) {
      problems.push(`${at}: at is "+<duration>", "now", or "now±<duration>" (e.g. +40s, +1d2h)`);
    } else if (parsed.kind === 'absolute' && step.expectRejected === undefined) {
      // An absolute time is how a step reaches past now on purpose. Anything
      // else placed absolutely would dodge the window the timeline enforces.
      problems.push(`${at}: an absolute at ("${step.at}") is only for a step with expectRejected`);
    }
  }
  switch (verb) {
    case 'track':
      if (typeof step.track !== 'string' || step.track.length === 0) {
        problems.push(`${at}: track names an event`);
      } else if (step.track.startsWith('$')) {
        problems.push(`${at}: "$" names are the SDK's own and are refused by track()`);
      }
      for (const [key, value] of Object.entries(step.properties ?? {})) {
        if (value !== null && !['string', 'number', 'boolean'].includes(typeof value)) {
          problems.push(`${at}: property ${key} must be a primitive`);
        }
        // Reserved properties travel in typed envelope objects, never in
        // `properties`: a scenario that sent
        // one would only record the live-key drop, for every SDK replaying it.
        if (key.startsWith('$')) problems.push(`${at}: property ${key}: "$" keys are reserved`);
      }
      break;
    case 'identify':
      if (typeof step.identify !== 'string' || step.identify.length === 0) {
        problems.push(`${at}: identify takes a userId, usually "{{userId}}"`);
      }
      break;
    case 'setPersonProperties': {
      const ops = step.setPersonProperties;
      const keys = Object.keys(ops ?? {});
      if (
        keys.length === 0 ||
        keys.some((key) => !['email', 'name', 'set', 'setOnce', 'unset'].includes(key))
      ) {
        problems.push(`${at}: setPersonProperties takes email, name, set, setOnce and unset`);
      }
      // `email` and `name` are typed parameters, written as `$email`/`$name`
      // by the SDK; as keys, plain or `$`, the server drops them.
      for (const key of [...Object.keys(ops?.set ?? {}), ...Object.keys(ops?.setOnce ?? {})]) {
        if (key.startsWith('$') || key === 'email' || key === 'name') {
          problems.push(`${at}: person property ${key} is reserved — use the typed email or name`);
        }
      }
      break;
    }
    case 'setConsent':
      if (!CONSENT_STATES.includes(step.setConsent)) {
        problems.push(`${at}: setConsent is one of ${CONSENT_STATES.join(', ')}`);
      }
      break;
    case 'reset':
      if (step.reset !== true) problems.push(`${at}: reset is true`);
      break;
    case 'flush':
      // Any step may flush. The runner uploads with the device clock reading
      // NOW, never the step's past time — a past clientSentTs would have the edge
      // correct those events onto the upload, the wrong day.
      if (step.flush !== true) problems.push(`${at}: flush is true`);
      break;
    default:
      break;
  }
}

/**
 * The span check: with every unspecified gap at its MAXIMUM, the relative steps
 * must fit in the window, and no device may queue more than one upload.
 */
function checkTimeline(steps, problems) {
  // The largest offset, not the last: an absolute step's offset is undefined,
  // and a scenario ending on one would otherwise skip this check entirely.
  const longest = relativeOffsets(steps, () => DEFAULT_GAP_MS.max);
  const span = Math.max(0, ...longest.filter((offset) => offset !== undefined));
  const room = WINDOW_MS - END_MARGIN_MS;
  if (span > room) {
    problems.push(
      `spans ${formatDuration(span)} at most; a scenario fits in ${formatDuration(room)} ` +
        `because the edge refuses an event older than 7 days`,
    );
  }
  // Every call that queues an event counts: `identify` sends `$identify` and
  // `setPersonProperties` sends its carrier into the same queue as `track`. The
  // server sender names the person on each call and sends no `$identify`.
  const perDevice = new Map();
  for (const step of steps) {
    const queues =
      step.track !== undefined ||
      step.identify !== undefined ||
      step.setPersonProperties !== undefined;
    if (!queues) continue;
    const device = step.actor === 'server' ? '(server)' : (step.device ?? 'browser');
    perDevice.set(device, (perDevice.get(device) ?? 0) + 1);
  }
  for (const [device, events] of perDevice) {
    if (events > MAX_EVENTS_PER_DEVICE) {
      problems.push(`${events} events on ${device}; at most ${MAX_EVENTS_PER_DEVICE} per device`);
    }
  }
}

// ── Time ─────────────────────────────────────────────────────────────────────

const UNIT_MS = { ms: 1, s: SECOND, m: MINUTE, h: HOUR, d: DAY };

/** `1d2h30m`, `40s`, `500ms` → milliseconds; undefined when it is not one. */
export function parseDuration(text) {
  if (typeof text !== 'string' || text.length === 0) return undefined;
  let total = 0;
  let rest = text;
  while (rest.length > 0) {
    const match = /^(\d+)(ms|s|m|h|d)/.exec(rest);
    if (!match) return undefined;
    total += Number(match[1]) * UNIT_MS[match[2]];
    rest = rest.slice(match[0].length);
  }
  return total;
}

/** `+40s` advances; `now`, `now+10m`, `now-5m` are absolute, from the run's now. */
export function parseAt(at) {
  if (typeof at !== 'string') return undefined;
  if (at.startsWith('+')) {
    const ms = parseDuration(at.slice(1));
    return ms === undefined ? undefined : { kind: 'relative', ms };
  }
  if (at === 'now') return { kind: 'absolute', ms: 0 };
  const match = /^now([+-])(.+)$/.exec(at);
  if (!match) return undefined;
  const ms = parseDuration(match[2]);
  return ms === undefined ? undefined : { kind: 'absolute', ms: match[1] === '-' ? -ms : ms };
}

function formatDuration(ms) {
  const days = Math.floor(ms / DAY);
  const hours = Math.floor((ms % DAY) / HOUR);
  return `${days}d${hours}h`;
}

/**
 * Each step's offset from the visitor's start, for the relative steps; an
 * absolute step does not move the cursor. The first step sits at zero unless
 * it says otherwise.
 */
function relativeOffsets(steps, gap) {
  const offsets = [];
  let cursor = 0;
  steps.forEach((step, i) => {
    const at = step.at === undefined ? undefined : parseAt(step.at);
    if (at?.kind === 'absolute') {
      offsets.push(undefined);
      return;
    }
    cursor += at ? at.ms : i === 0 ? 0 : gap();
    offsets.push(cursor);
  });
  return offsets;
}

// ── Plans ────────────────────────────────────────────────────────────────────

/** mulberry32 — small, seedable, and the same in every runtime. */
export function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A visitor's own seed: the run's seed and its number, mixed. */
function visitorSeed(seed, n) {
  return (Math.imul(seed >>> 0, 0x9e3779b1) ^ Math.imul(n, 0x85ebca6b)) >>> 0;
}

/**
 * `{{userId}}`, `{{n}}` and `{{chars:N}}` in a string; other values untouched.
 *
 * `{{userId}}` carries the run id, so a second run into the same project adds a
 * second population of PEOPLE rather than more events on the first run's.
 */
function fill(value, vars) {
  if (typeof value !== 'string') return value;
  return value.replace(/\{\{(userId|n|chars:(\d+))\}\}/g, (_, name, count) => {
    if (name === 'userId') return vars.userId;
    if (name === 'n') return String(vars.n);
    return 'x'.repeat(Number(count));
  });
}

function fillDeep(value, vars) {
  if (Array.isArray(value)) return value.map((item) => fillDeep(item, vars));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fillDeep(v, vars)]));
  }
  return fill(value, vars);
}

/**
 * One visitor's timeline: every step with its wall-clock time, its device and
 * its actor, templates filled.
 *
 * The visitor starts at a seeded point in the window, late enough that its
 * last relative step still lands before `now − END_MARGIN_MS`. So a bounce is
 * anywhere in the week, and a five-day trial can only start in its first day
 * and a half — which is what a real week of traffic looks like.
 */
export function planVisitor(scenario, { seed, n, now, runId }) {
  const random = prng(visitorSeed(seed, n));
  const gap = () =>
    DEFAULT_GAP_MS.min + Math.floor(random() * (DEFAULT_GAP_MS.max - DEFAULT_GAP_MS.min));
  const offsets = relativeOffsets(scenario.steps, gap);
  const span = Math.max(0, ...offsets.filter((o) => o !== undefined));
  const latestStart = now - END_MARGIN_MS - span;
  const earliestStart = now - WINDOW_MS;
  const start = latestStart - Math.floor(random() * (latestStart - earliestStart));

  const vars = { userId: `u_${runId}_${n}`, n };
  const items = scenario.steps.map((step, i) => {
    const at = step.at === undefined ? undefined : parseAt(step.at);
    const { origin, at: _at, actor, device, expectRejected, ...call } = step;
    return {
      timeMs: at?.kind === 'absolute' ? now + at.ms : start + offsets[i],
      actor: actor ?? 'client',
      device: actor === 'server' ? undefined : (device ?? 'browser'),
      ...(expectRejected ? { expectRejected } : {}),
      call: fillDeep(call, vars),
      origin,
    };
  });
  return {
    scenario: scenario.name,
    n,
    userId: vars.userId,
    init: fillDeep(scenario.init, vars),
    deviceClockOffsetMs: scenario.deviceClockOffsetMs,
    items,
  };
}

/** Every visitor of a mix, numbered from 1 in the mix's order. */
export function planMix(mix, { now, runId, seed = mix.seed }) {
  const plans = [];
  for (const entry of mix.entries) {
    for (let i = 0; i < entry.weight; i += 1) {
      plans.push(planVisitor(entry.scenario, { seed, n: plans.length + 1, now, runId }));
    }
  }
  return plans;
}

// ── What should arrive ───────────────────────────────────────────────────────

/**
 * The events a plan should DELIVER, in time order: consent applied as the SDK
 * applies it (`pending` holds; leaving `pending` for `granted` or
 * `not_required` releases; `denied` drops what is held AND what is queued but
 * not yet uploaded, because the SDK clears its queue), `$` calls left out. Per
 * device, because consent is per client. A `flush` step is an upload, so what
 * it sent survives a later denial.
 */
export function deliveredEvents(plan) {
  const consent = new Map();
  const held = new Map();
  const unsent = new Map();
  const out = [];
  const deliver = (key, events) => {
    out.push(...events);
    unsent.set(key, [...(unsent.get(key) ?? []), ...events]);
  };
  const ordered = [...plan.items].sort((a, b) => a.timeMs - b.timeMs);
  for (const item of ordered) {
    const key = item.actor === 'server' ? '(server)' : item.device;
    const state =
      consent.get(key) ??
      (item.actor === 'server' ? 'not_required' : (plan.init.consent ?? 'not_required'));
    consent.set(key, state);
    if (item.call.flush !== undefined) {
      unsent.delete(key);
      continue;
    }
    const next = item.call.setConsent;
    if (next !== undefined) {
      if (next === state) continue;
      consent.set(key, next);
      if (state === 'pending' && (next === 'granted' || next === 'not_required')) {
        deliver(key, held.get(key) ?? []);
      }
      if (next !== 'pending') held.delete(key);
      if (next === 'denied') {
        const cleared = new Set(unsent.get(key) ?? []);
        unsent.delete(key);
        const kept = out.filter((event) => !cleared.has(event));
        out.length = 0;
        out.push(...kept);
      }
      continue;
    }
    if (item.call.track === undefined) continue;
    const event = {
      eventName: item.call.track,
      properties: item.call.properties ?? {},
      ...(item.expectRejected ? { expectRejected: item.expectRejected } : {}),
    };
    if (state === 'pending') held.set(key, [...(held.get(key) ?? []), event]);
    else if (state !== 'denied') deliver(key, [event]);
  }
  return out;
}

function matches(event, matcher) {
  if (event.eventName !== matcher.event) return false;
  return Object.entries(matcher.where ?? {}).every(
    ([key, value]) => event.properties[key] === value,
  );
}

/**
 * Per funnel, how many visitors reach each step, in order — the numbers a chart
 * of this mix must show. A step is `{ event, where? }` or `{ anyOf: [...] }`.
 */
export function funnelCounts(plans, funnels) {
  return funnels.map((funnel) => {
    const counts = funnel.steps.map(() => 0);
    for (const plan of plans) {
      const events = deliveredEvents(plan).filter((event) => !event.expectRejected);
      let step = 0;
      for (const event of events) {
        if (step === funnel.steps.length) break;
        const want = funnel.steps[step];
        const alternatives = want.anyOf ?? [want];
        if (alternatives.some((matcher) => matches(event, matcher))) {
          counts[step] += 1;
          step += 1;
        }
      }
    }
    return { id: funnel.id, name: funnel.name, steps: funnel.steps, counts };
  });
}

export function loadFunnels(root = DEFAULT_ROOT) {
  return readJson(join(root, 'funnels.json')).funnels;
}
