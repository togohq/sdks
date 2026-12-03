import { defineConfig } from 'vitest/config';

/**
 * Here and not at a repository root, so `npm test` in this directory from a
 * clean checkout is the whole gate, with nothing above it. Node,
 * not jsdom: this SDK has no `document`, and that is what it is for.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
});
