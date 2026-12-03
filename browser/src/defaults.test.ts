import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createDefaults } from './defaults.js';

let errors: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  errors = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('createDefaults', () => {
  it('merges the defaults under the event properties', () => {
    const merge = createDefaults({ source: 'web', environment: 'prod' });
    expect(merge('page_viewed', { page_type: 'landing' })).toEqual({
      source: 'web',
      environment: 'prod',
      page_type: 'landing',
    });
  });

  it('lets the event win a collision, and says so once per key', () => {
    const merge = createDefaults({ source: 'web' });
    expect(merge('download_clicked', { source: 'app' })).toEqual({ source: 'app' });
    expect(merge('download_clicked', { source: 'app' })).toEqual({ source: 'app' });

    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0]?.[0])).toMatch(/^\[togo\].*download_clicked.*"source"/);
  });

  it('treats an undefined value as absent: the default survives and nothing is logged', () => {
    const merge = createDefaults({ source: 'web' });
    const properties = { source: undefined } as unknown as Record<string, string>;
    expect(merge('page_viewed', properties)).toEqual({ source: 'web' });
    expect(errors).not.toHaveBeenCalled();
  });

  it('logs nothing when nothing collides — the positive half of the log above', () => {
    createDefaults({ source: 'web' })('page_viewed', { page_type: 'landing' });
    expect(errors).not.toHaveBeenCalled();
  });

  it('is fixed at creation: mutating the object passed in changes nothing', () => {
    const defaults: Record<string, string> = { source: 'web' };
    const merge = createDefaults(defaults);
    defaults.source = 'changed';
    defaults.extra = 'added';
    expect(merge('page_viewed', {})).toEqual({ source: 'web' });
  });

  it('returns the event properties untouched when there are no defaults', () => {
    const properties = { page_type: 'landing' };
    expect(createDefaults(undefined)('page_viewed', properties)).toBe(properties);
  });
});
