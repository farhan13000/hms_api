import { describe, expect, it } from 'vitest';
import { assertTestBranch } from './branch-guard.js';

const testUrl = (pooled: boolean) =>
  `postgresql://u:p@ep-test-123${pooled ? '-pooler' : ''}.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`;
const devUrl = (pooled: boolean) =>
  `postgresql://u:p@ep-dev-456${pooled ? '-pooler' : ''}.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`;

const testEnv = { DB_BRANCH: 'test', DATABASE_URL: testUrl(true), DIRECT_URL: testUrl(false) };
const devEnv = { DB_BRANCH: 'dev', DATABASE_URL: devUrl(true), DIRECT_URL: devUrl(false) };

describe('test branch guard', () => {
  it('allows the test branch', () => {
    expect(() => assertTestBranch(testEnv, devEnv)).not.toThrow();
  });

  it('refuses when DB_BRANCH is not "test"', () => {
    expect(() => assertTestBranch({ ...testEnv, DB_BRANCH: 'dev' }, devEnv)).toThrow(/must be "test"/);
    expect(() => assertTestBranch({ ...testEnv, DB_BRANCH: undefined }, devEnv)).toThrow(/\(unset\)/);
  });

  it('refuses when a connection string is missing', () => {
    expect(() => assertTestBranch({ ...testEnv, DIRECT_URL: undefined })).toThrow(/must both be set/);
  });

  it('refuses when pooled and direct point to different branches', () => {
    expect(() => assertTestBranch({ ...testEnv, DIRECT_URL: devUrl(false) })).toThrow(/different branches/);
  });

  it('refuses when .env.test points to the dev branch, even if DB_BRANCH says "test"', () => {
    const wrong = { DB_BRANCH: 'test', DATABASE_URL: devUrl(true), DIRECT_URL: devUrl(false) };
    expect(() => assertTestBranch(wrong, devEnv)).toThrow(/same Neon branch as \.env/);
  });
});
