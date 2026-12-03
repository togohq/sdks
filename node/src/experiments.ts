import {
  DEFAULT_ASSIGN_ENDPOINT,
  type ExperimentResult,
  type ExperimentStatus,
} from '../../browser/src/experiment-result.js';
import { isTestWriteKey } from '../../browser/src/keys.js';

export { DEFAULT_ASSIGN_ENDPOINT };
export type { ExperimentResult, ExperimentStatus };

/**
 * `getExperiment(name, { userId })` on a server. Exposures only: a server holds
 * no per-person state between calls, so it records `$experiment_entered` and does
 * not stamp later events.
 *
 * The cache is in memory and bounded, because a long-lived process serves every
 * user it will ever see: past the bound the oldest entry goes, and the cost is a
 * refetch and at most a repeated exposure, never a wrong answer.
 */

const TIMEOUT_MS = 800;
const MAX_CACHED = 10_000;

export interface ExperimentPerson {
  userId?: string;
  anonymousId?: string;
}

interface Cached {
  result: ExperimentResult;
  expiresAt: number;
  entered: boolean;
}

export interface NodeExperimentDeps {
  writeKey: string;
  endpoint: string;
  /** False once the client is closed or disabled. */
  active(): boolean;
  /** Send `$experiment_entered`; returns the event id it queued. */
  enter(name: string, variant: string, person: ExperimentPerson): void;
}

export interface NodeExperiments {
  get(name: string, person: ExperimentPerson): Promise<ExperimentResult>;
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function unavailable(experiment: string): ExperimentResult {
  return { experiment, status: 'unavailable', variant: null, participating: false };
}

export function createNodeExperiments(deps: NodeExperimentDeps): NodeExperiments {
  const test = isTestWriteKey(deps.writeKey);
  const cache = new Map<string, Cached>();
  /** Under a test key: which experiment and variant this process has recorded. */
  const seen = new Set<string>();

  function remember(key: string, value: Cached): void {
    cache.delete(key);
    cache.set(key, value);
    if (cache.size > MAX_CACHED) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  }

  function record(
    name: string,
    variant: string,
    person: ExperimentPerson,
    who: string,
    cached?: Cached,
  ): void {
    if (test) {
      const key = `${who}\u0000${name}\u0000${variant}`;
      if (seen.has(key)) return;
      if (seen.size >= MAX_CACHED) seen.clear();
      seen.add(key);
    } else {
      if (!cached || cached.entered) return;
      cached.entered = true;
    }
    deps.enter(name, variant, person);
  }

  async function fetchAnswer(
    name: string,
    userId: string | undefined,
    anonymousId: string | undefined,
  ): Promise<{ result: ExperimentResult; maxAgeSeconds: number } | undefined> {
    let response: Response;
    try {
      response = await fetch(`${deps.endpoint}/v1/assignments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Write-Key': deps.writeKey },
        body: JSON.stringify({
          ...(userId === undefined ? {} : { userId }),
          ...(anonymousId === undefined ? {} : { anonymousId }),
          experiments: [name],
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      return undefined;
    }
    if (!response.ok) return undefined;
    try {
      const body = (await response.json()) as {
        maxAgeSeconds?: unknown;
        assignments?: Record<
          string,
          { status: ExperimentStatus; variant: string | null; participating: boolean }
        >;
      };
      const answer = body.assignments?.[name];
      if (
        answer === undefined ||
        typeof answer.status !== 'string' ||
        typeof answer.participating !== 'boolean'
      ) {
        return undefined;
      }
      return {
        result: {
          experiment: name,
          status: answer.status,
          variant: answer.variant,
          participating: answer.participating,
        },
        maxAgeSeconds: typeof body.maxAgeSeconds === 'number' ? body.maxAgeSeconds : 0,
      };
    } catch {
      return undefined;
    }
  }

  return {
    async get(name, person) {
      try {
        if (!deps.active()) return unavailable(name);
        const userId = nonEmpty(person?.userId);
        const anonymousId = nonEmpty(person?.anonymousId);
        if (userId === undefined && anonymousId === undefined) return unavailable(name);
        const who = `${userId ?? ''}\u0000${anonymousId ?? ''}`;
        const key = `${who}\u0000${name}`;
        if (!test) {
          const hit = cache.get(key);
          if (hit && hit.expiresAt > Date.now()) {
            remember(key, hit);
            if (hit.result.participating && hit.result.variant !== null) {
              record(name, hit.result.variant, { userId, anonymousId }, who, hit);
            }
            return hit.result;
          }
        }
        const fetched = await fetchAnswer(name, userId, anonymousId);
        if (!fetched) return unavailable(name);
        const entry: Cached = {
          result: fetched.result,
          expiresAt: Date.now() + fetched.maxAgeSeconds * 1000,
          entered: cache.get(key)?.entered ?? false,
        };
        if (!test) remember(key, entry);
        if (fetched.result.participating && fetched.result.variant !== null) {
          record(name, fetched.result.variant, { userId, anonymousId }, who, entry);
        }
        return fetched.result;
      } catch {
        return unavailable(name);
      }
    },
  };
}
