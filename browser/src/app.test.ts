import { afterEach, describe, expect, it, vi } from 'vitest';
import { readApp } from './app.js';
import { MAX_APP_DEVICE_FIELD_LENGTH } from './envelope.js';

describe('readApp', () => {
  afterEach(() => vi.restoreAllMocks());

  it('builds the batch app object from the two options', () => {
    expect(readApp('2.4.0', '412')).toEqual({ version: '2.4.0', build: '412' });
    expect(readApp('2.4.0', undefined)).toEqual({ version: '2.4.0' });
    expect(readApp(undefined, '412')).toEqual({ build: '412' });
  });

  it('is undefined when neither was given, so a batch carries no empty object', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(readApp(undefined, undefined)).toBeUndefined();
    expect(error).not.toHaveBeenCalled();
  });

  it('leaves out, and names, a value the edge would drop', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const tooLong = 'x'.repeat(MAX_APP_DEVICE_FIELD_LENGTH + 1);
    expect(readApp(tooLong, '7')).toEqual({ build: '7' });
    expect(readApp('', 7)).toBeUndefined();
    expect(error).toHaveBeenCalledTimes(3);
    expect(String(error.mock.calls[0]![0])).toMatch(/^\[togo\] appVersion must be a string/);
    expect(String(error.mock.calls[2]![0])).toMatch(/^\[togo\] appBuild must be a string/);
  });
});
