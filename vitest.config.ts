import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const root = fileURLToPath(new URL('.', import.meta.url)).replace(/\\/g, '/');

// Tests run against package sources, so no build is needed before `npm test`.
// Browser-side test files opt into a DOM with a `// @vitest-environment happy-dom` docblock.
export default defineConfig({
  resolve: {
    alias: [
      { find: /^@reins\/hub\/broker$/, replacement: `${root}packages/hub/src/broker.ts` },
      { find: /^@reins\/(core|hub|driver|agent|mcp|electron|tab)$/, replacement: `${root}packages/$1/src/index.ts` },
      { find: /^@reins\/electron\/(renderer|bridge|adopt|page)$/, replacement: `${root}packages/electron/src/$1.ts` },
      // The Hermes Desktop plugin imports its host's SDK: a stand-in, so that its source runs in a test.
      { find: '@hermes/plugin-sdk', replacement: `${root}packages/electron/test/stubs/hermes-sdk.ts` },
    ],
  },
  test: {
    include: ['conformance/**/*.test.ts', 'packages/*/test/**/*.test.ts', 'examples/*/test/**/*.test.ts'],
    setupFiles: [`${root}scripts/vitest-setup.ts`],
    testTimeout: 15000,
    hookTimeout: 15000,
    // Many tests measure real time (rate limits, timeouts, cool-offs). On a small CI runner,
    // running the files one after another keeps them from starving each other.
    fileParallelism: !process.env.CI,
    // For the same reason a test that fails on a shared runner is tried again there, twice.
    // A real regression fails every time; locally nothing is retried.
    retry: process.env.CI ? 2 : 0,
  },
});
