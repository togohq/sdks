import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

import { SDK_VERSION } from './index.js';

describe('the version', () => {
  it('SDK_VERSION and package.json agree, so sdk.version on the wire names the published release', async () => {
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    expect(SDK_VERSION).toBe(pkg.version);
  });
});
