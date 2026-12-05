import { spawnSync } from 'node:child_process';
import { assertTestBranch } from './branch-guard.js';
import { readEnvFile } from './env-files.js';

// Runs once before all tests: check that we are on the Neon test branch, then reset it and apply
// every migration, so each test run starts from an empty, up-to-date database.
export default function setup(): void {
  const testEnv = readEnvFile('.env.test');
  assertTestBranch(testEnv, readEnvFile('.env'));

  const result = spawnSync('pnpm', ['exec', 'prisma', 'migrate', 'reset', '--force'], {
    env: { ...process.env, ...testEnv, ENV_FILE: '.env.test' },
    stdio: 'pipe',
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  if (result.status !== 0) {
    throw new Error(`prisma migrate reset failed on the test branch:\n${result.stderr || result.stdout}`);
  }
}
