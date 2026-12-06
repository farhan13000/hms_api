import { afterEach, describe, expect, it } from 'vitest';
import { env } from '../../config/env.js';
import {
  DEFAULT_ACCESS_TOKEN_TTL_SECONDS,
  accessTokenTtlSeconds,
  signAccessToken,
  verifyAccessToken,
} from './tokens.js';

const mutable = env as { NODE_ENV: string; ACCESS_TOKEN_TTL_SECONDS?: number };
const original = { NODE_ENV: mutable.NODE_ENV, ttl: mutable.ACCESS_TOKEN_TTL_SECONDS };
afterEach(() => {
  mutable.NODE_ENV = original.NODE_ENV;
  mutable.ACCESS_TOKEN_TTL_SECONDS = original.ttl;
});

const claims = { sub: '0190a0b0-0000-7000-8000-000000000001', roles: ['CASHIER'], sid: 's1', pwc: false };

describe('access token lifetime', () => {
  it('is 15 minutes by default', async () => {
    mutable.ACCESS_TOKEN_TTL_SECONDS = undefined;
    expect(accessTokenTtlSeconds()).toBe(DEFAULT_ACCESS_TOKEN_TTL_SECONDS);
    const { expiresAt } = await signAccessToken(claims);
    expect(Math.round((expiresAt.getTime() - Date.now()) / 1000)).toBe(900);
  });

  it('can be shortened outside production (ACCESS_TOKEN_TTL_SECONDS)', async () => {
    mutable.ACCESS_TOKEN_TTL_SECONDS = 60;
    const { token, expiresAt } = await signAccessToken(claims);
    expect(Math.round((expiresAt.getTime() - Date.now()) / 1000)).toBe(60);
    await expect(verifyAccessToken(token)).resolves.toMatchObject({ sub: claims.sub, roles: ['CASHIER'] });
  });

  it('ignores the setting in production', () => {
    mutable.ACCESS_TOKEN_TTL_SECONDS = 60;
    mutable.NODE_ENV = 'production';
    expect(accessTokenTtlSeconds()).toBe(900);
  });
});
