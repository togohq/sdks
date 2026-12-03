// @vitest-environment node
/**
 * The scenarios against the SDK's source (../scenarios/README.md): the
 * golden batches, the validator, clock skew, and the runner's own verdicts.
 *
 * Node, not jsdom: the runner gives every device its own storage, and a jsdom
 * `document` underneath would be a second cookie jar shared by all of them.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { init } from '../../src/index.js';
import { GOLDEN, plansFor, recordGolden } from '../run-scenario.mjs';
import { drive, verify } from './drive.mjs';
import {
  DEFAULT_ROOT,
  WINDOW_MS,
  funnelCounts,
  load,
  loadFunnels,
  parseAt,
  planVisitor,
  scenarioNames,
  validateScenario,
} from './format.mjs';

const expected = (name) =>
  JSON.parse(readFileSync(join(DEFAULT_ROOT, 'expected', `${name}.json`), 'utf8'));

describe('golden envelopes', () => {
  /**
   * The cross-SDK contract: a second SDK replays the same file and must produce
   * these batches. A diff here on an envelope change is the review signal — run
   * `node scripts/run-scenario.mjs --update-expected` and read it.
   */
  it.each(scenarioNames())('%s re-records to its expected batches', async (name) => {
    expect(await recordGolden(name, init)).toEqual(expected(name));
  });

  it('records a mid-scenario upload before a consent withdrawal, and nothing after it', () => {
    const events = expected('consent_withdrawn')
      .batches.flatMap((b) => b.body.events)
      .filter((e) => !e.eventName.startsWith('$'));
    expect(events.map((e) => e.properties.page_type)).toEqual(['landing', 'pricing', 'features']);
  });

  it('gives a second device its own ids, and the server sender none at all but the userId', () => {
    const [laptop, phone, server] = expected('direct_purchase').batches;
    const ids = (batch, key) => new Set(batch.body.events.map((e) => e[key]));
    expect(ids(laptop, 'deviceId')).not.toEqual(ids(phone, 'deviceId'));
    // Through @togohq/sdk-node: no device, no session, no identify, no made-up id.
    expect(server.body).not.toHaveProperty('deviceIdMode');
    expect(server.body).not.toHaveProperty('sessionIdMode');
    for (const event of server.body.events) {
      expect(event.sdk.name).toBe('sdk-node');
      expect(event.userId).toBe('u_golden_1');
      expect(event).not.toHaveProperty('anonymousId');
      expect(event).not.toHaveProperty('deviceId');
      expect(event).not.toHaveProperty('sessionId');
      expect(event.eventName).not.toBe('$identify');
    }
  });
});

describe('clock skew', () => {
  /**
   * Test case 3. The edge's correction is `clientEventTs + (receivedAt −
   * clientSentTs)`; with one upload, equal `clientEventTs − clientSentTs` per
   * event means equal `event_time`. The device clock itself is three hours out.
   */
  it('skewed_device yields trial_converts’ event times once corrected', () => {
    const offsets = (name) =>
      expected(name).batches.flatMap((batch) =>
        batch.body.events.map(
          (e) => Date.parse(e.clientEventTs) - Date.parse(batch.body.clientSentTs),
        ),
      );
    expect(offsets('skewed_device')).toEqual(offsets('trial_converts'));
    const [browser] = expected('skewed_device').batches;
    expect(Date.parse(browser.body.clientSentTs)).toBe(GOLDEN.now - 3 * 60 * 60 * 1000);
  });
});

describe('the validator', () => {
  const base = { name: 'x', steps: [{ track: 'page_viewed' }] };
  const refuses = (scenario, message) =>
    expect(() => validateScenario({ ...base, ...scenario }, DEFAULT_ROOT, 'x')).toThrow(message);

  it('refuses an absolute time without an expected rejection', () => {
    refuses({ steps: [{ track: 'a', at: 'now+10m' }] }, /only for a step with expectRejected/);
  });

  it('refuses a scenario longer than the window', () => {
    refuses({ steps: [{ track: 'a' }, { track: 'b', at: '+7d' }] }, /fits in 6d11h/);
    // Ending on an absolute step must not hide the span of the relative ones.
    const late = { track: 'c', at: 'now+10m', expectRejected: 'timestamp_too_far_future' };
    refuses({ steps: [{ track: 'a' }, { track: 'b', at: '+7d' }, late] }, /fits in 6d11h/);
  });

  it('counts identify and setPersonProperties against the per-device cap', () => {
    const tracks = Array.from({ length: 499 }, () => ({ track: 'a', at: '+1s' }));
    const profile = { setPersonProperties: { set: { plan: 'pro' } } };
    refuses({ steps: [...tracks, { identify: 'u' }, profile] }, /501 events on browser/);
  });

  it('refuses unknown verbs, keys, init options and two verbs on one step', () => {
    refuses({ steps: [{ page: 'x' }] }, /exactly one of/);
    refuses({ steps: [{ track: 'a', identify: 'u' }] }, /exactly one of/);
    refuses({ steps: [{ track: 'a', when: '+1s' }] }, /unknown key "when"/);
    refuses({ init: { endpoint: 'https://x' } }, /init.endpoint is not a scenario option/);
  });

  it('refuses what a server step or a device cannot be', () => {
    refuses({ steps: [{ identify: 'u', actor: 'server' }] }, /server step only tracks/);
    refuses({ steps: [{ track: 'a', actor: 'server', device: 'phone' }] }, /no device/);
    refuses({ steps: [{ track: 'a', device: 'Phone 2' }] }, /short lowercase name/);
  });

  it('refuses a $ property key and an email or name person key', () => {
    refuses({ steps: [{ track: 'a', properties: { $os: 'x' } }] }, /"\$" keys are reserved/);
    refuses({ steps: [{ setPersonProperties: { set: { email: 'a@example.com' } } }] }, /typed/);
    refuses({ steps: [{ setPersonProperties: { setOnce: { $name: 'A' } } }] }, /typed/);
  });

  it('sends no $ key in any committed scenario’s properties — D1 holds for every SDK', () => {
    // Validated on load too; asserted against the goldens, which are the wire.
    for (const name of scenarioNames()) {
      for (const event of expected(name).batches.flatMap((b) => b.body.events)) {
        expect(Object.keys(event.properties).filter((key) => key.startsWith('$'))).toEqual([]);
      }
    }
  });

  it('refuses a $ name, a nested property and an unknown include', () => {
    refuses({ steps: [{ track: '$identify' }] }, /SDK's own/);
    refuses({ steps: [{ track: 'a', properties: { p: { q: 1 } } }] }, /must be a primitive/);
    refuses({ steps: [{ include: 'nope' }] }, /no fragment or scenario named "nope"/);
  });

  it('parses relative and absolute times', () => {
    expect(parseAt('+1d2h')).toEqual({ kind: 'relative', ms: 26 * 60 * 60 * 1000 });
    expect(parseAt('now-5m')).toEqual({ kind: 'absolute', ms: -5 * 60 * 1000 });
    expect(parseAt('in 5m')).toBeUndefined();
  });

  it('loads every committed scenario and mix', () => {
    for (const name of scenarioNames()) expect(load(name).kind).toBe('scenario');
    expect(load('b2c_subscription_week').kind).toBe('mix');
  });
});

describe('the default mix', () => {
  const { plans } = plansFor('b2c_subscription_week', { now: GOLDEN.now, runId: 'r' });

  it('places every relative event inside the window, before now', () => {
    for (const plan of plans) {
      for (const item of plan.items) {
        expect(item.timeMs).toBeLessThan(GOLDEN.now);
        expect(item.timeMs).toBeGreaterThanOrEqual(GOLDEN.now - WINDOW_MS);
      }
    }
  });

  it('computes each funnel from the weights', () => {
    const funnels = Object.fromEntries(
      funnelCounts(plans, loadFunnels()).map((f) => [f.id, f.counts]),
    );
    // Acquisition: all 1,000 but the 6 existing subscribers land; everyone but
    // them and the 599 bounces reaches pricing; the 195 who sign up create an
    // account.
    expect(funnels.F1).toEqual([994, 395, 195]);
    // Three cancellers: every defined event is sent by more than one or two
    // people, so a chart of it is never one person's behaviour.
    expect(funnels.F6).toEqual([3, 3]);
    expect(funnels.F3).toEqual([115, 65, 65, 65]);
    expect(funnels.F4).toEqual([55, 25, 25]);
  });
});

describe('the runner’s verdict', () => {
  /** A fake edge: accepts everything, refusing the event ids `refuse` picks. */
  function edge(refuse = () => undefined, status = 202) {
    return async (_url, request) => {
      const body = JSON.parse(String(request.body));
      const rejected = body.events
        .map((event) => ({ eventId: event.eventId, reason: refuse(event) }))
        .filter((r) => r.reason);
      return new Response(
        JSON.stringify({ accepted: body.events.length - rejected.length, rejected }),
        {
          status,
        },
      );
    };
  }
  const send = (name, fetch) =>
    drive(plansFor(name, { now: Date.now(), runId: 't' }).plans, {
      init,
      endpoint: 'https://in.example.test',
      writeKey: 'togo_pkt_scenarioRunnerTestKey000',
      now: Date.now(),
      fetch,
    });

  it('passes when the edge refuses exactly the expected events', async () => {
    const refuse = (e) =>
      e.properties.page_type === 'blog' ? 'timestamp_too_far_future' : undefined;
    const { problems, premature } = await send('rejected_events', edge(refuse));
    expect(problems).toEqual([]);
    expect(premature).toBe(0);
  });

  it('fails when an expected rejection never comes back', async () => {
    const { problems } = await send('rejected_events', edge());
    expect(problems.join('\n')).toMatch(/expected rejections that never came/);
  });

  it('leaves no retry timer behind when an upload fails', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      const { problems } = await send('bounce', edge(undefined, 503));
      expect(problems.join('\n')).toMatch(/answered 503/);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails when the edge refuses the key at upload, though flush() never throws', async () => {
    const { problems } = await send('bounce', edge(undefined, 401));
    expect(problems.join('\n')).toMatch(/answered 401/);
  });

  /**
   * The delivery model against the real SDK, on the two consent transitions no
   * shipped scenario exercises: the SDK must send exactly what the model says,
   * or verify() fails a correct run.
   */
  it.each([
    [
      'pending → not_required releases what was held',
      'pending',
      [{ track: 'a' }, { track: 'b' }, { setConsent: 'not_required' }, { track: 'c' }],
    ],
    [
      'denied with no flush between clears what was queued',
      'granted',
      [{ track: 'a' }, { flush: true }, { track: 'b' }, { setConsent: 'denied' }, { track: 'c' }],
    ],
  ])('models the SDK: %s', async (_label, consent, steps) => {
    const now = Date.now();
    const scenario = { name: 'consent_model', init: { consent }, deviceClockOffsetMs: 0, steps };
    const plans = [planVisitor(scenario, { seed: 1, n: 1, now, runId: 't' })];
    const { problems } = await drive(plans, {
      init,
      endpoint: 'https://in.example.test',
      writeKey: 'togo_pkt_scenarioRunnerTestKey000',
      now,
      fetch: edge(),
    });
    expect(problems).toEqual([]);
  });

  it('fails when an event the plan delivers is refused', async () => {
    const { problems } = await send(
      'bounce',
      edge(() => 'timestamp_too_old'),
    );
    expect(problems.join('\n')).toMatch(/page_viewed: 0 accepted, 1 expected/);
  });
});

describe('verify and the session start event', () => {
  const planWith = (reason) => [
    {
      init: {},
      items: [
        {
          actor: 'client',
          device: 'browser',
          timeMs: 0,
          expectRejected: reason,
          call: { track: 'page_viewed', properties: {} },
        },
      ],
    },
  ];
  const batch = (rejected) => [
    {
      client: 'x',
      status: 202,
      response: { accepted: 0, rejected },
      body: {
        events: [
          { eventName: '$session_started', eventId: 's' },
          { eventName: 'page_viewed', eventId: 'e' },
        ],
      },
    },
  ];

  it('excuses a start event refused for the same reason as the event that opened it', () => {
    expect(
      verify(
        planWith('timestamp_too_far_future'),
        batch([
          { eventId: 's', reason: 'timestamp_too_far_future' },
          { eventId: 'e', reason: 'timestamp_too_far_future' },
        ]),
      ),
    ).toEqual([]);
  });

  it('never excuses an edge that refuses the name', () => {
    expect(
      verify(
        planWith('timestamp_too_far_future'),
        batch([
          { eventId: 's', reason: 'event_name_reserved' },
          { eventId: 'e', reason: 'timestamp_too_far_future' },
        ]),
      ),
    ).toEqual(['unexpected rejections: $session_started → event_name_reserved']);
  });
});
