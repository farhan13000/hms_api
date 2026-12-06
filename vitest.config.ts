import { defineConfig } from 'vitest/config';
import { readEnvFile } from './test/env-files.js';

// Tests always use .env.test (Neon branch "test"); test/global-setup.ts refuses to run otherwise.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    env: readEnvFile('.env.test'),
    globalSetup: ['./test/global-setup.ts'],
    fileParallelism: false,
    // Every request goes to Neon over the internet (~120 ms a round trip, a sign-in ~1-1.5 s), and some tests
    // sign in up to 11 times; 60 s leaves room for a slow hour without hiding a real hang for long.
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
