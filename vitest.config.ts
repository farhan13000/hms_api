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
    testTimeout: 20_000,
    hookTimeout: 120_000,
  },
});
