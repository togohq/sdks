import { afterEach, describe, expect, it, vi } from 'vitest';
import { serverRuntime } from './runtime.js';

/**
 * A device SDK on a server disables itself. The suite runs in
 * jsdom, so "a server" is made by removing `document`; Node's own `process` is
 * what then identifies the runtime, exactly as on a real server.
 */
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

const WRITE_KEY = 'togo_pkl_0123456789abcdef0123456789abcdef';

/** A fresh module, so the once-per-process warning starts unset. */
async function freshInit() {
  return (await import('./index.js')).init;
}

describe('serverRuntime', () => {
  it('runs normally on a page — a document is present', () => {
    expect(serverRuntime()).toBeUndefined();
  });

  it('names Node when there is no document', () => {
    vi.stubGlobal('document', undefined);
    expect(serverRuntime()).toBe('Node.js');
  });

  it('runs normally in a browser web worker, which has no document either', () => {
    vi.stubGlobal('document', undefined);
    vi.stubGlobal('importScripts', () => {});
    expect(serverRuntime()).toBeUndefined();
  });

  it('names Bun before Node, because Bun also reports process.versions.node', () => {
    vi.stubGlobal('document', undefined);
    vi.stubGlobal('Bun', {});
    expect(serverRuntime()).toBe('Bun');
  });
});

describe('init() on a server', () => {
  it('returns an inert client: nothing is sent, stored or minted, and nothing throws', async () => {
    vi.stubGlobal('document', undefined);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const init = await freshInit();

    const client = init({ writeKey: WRITE_KEY });
    client.identify('jane');
    client.track('order_paid', { plan: 'pro' });
    client.setPersonProperties({ set: { plan: 'pro' } });
    await client.flush();

    // Not even the credential check: a disabled SDK makes no request at all.
    expect(fetchMock).not.toHaveBeenCalled();
    expect(client.getAnonymousId()).toBeUndefined();
    expect(client.getDeviceId()).toBeUndefined();
    expect(client.getSessionId()).toBeUndefined();
  });

  it('warns once per process, naming the server SDK, however many times init() runs', async () => {
    // Server rendering calls init() on every request; one line, not one per render.
    vi.stubGlobal('document', undefined);
    vi.stubGlobal('fetch', vi.fn());
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const init = await freshInit();

    init({ writeKey: WRITE_KEY });
    init({ writeKey: WRITE_KEY });
    init({ writeKey: WRITE_KEY });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toMatch(/running on a server \(Node\.js, no document\)/);
    expect(warn.mock.calls[0]?.[0]).toMatch(/@togohq\/sdk-node/);
    expect(error).not.toHaveBeenCalled();
  });

  it('still runs on a page: the positive half, so a check refusing everywhere fails here', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response('{}', { status: 200 })));
    vi.stubGlobal('fetch', fetchMock);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const init = await freshInit();

    init({ writeKey: WRITE_KEY });

    expect(fetchMock).toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalledWith(expect.stringMatching(/running on a server/));
  });
});
