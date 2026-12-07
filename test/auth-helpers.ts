import { randomInt } from 'node:crypto';
import type { Express } from 'express';
import request from 'supertest';
import { hashPassword } from '../src/lib/passwords.js';
import { prisma } from '../src/lib/prisma.js';
import { seedAuth } from '../src/modules/auth/seed.js';

export const TEST_PASSWORD = 'Ward7-Night4';

/** Every test client gets its own IP, so the login rate limit (10 per IP per minute) only bites where a test wants it. */
export const newIp = () => `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}`;

let seeded: Promise<unknown> | undefined;
/** Roles + permissions (idempotent; once per test file). */
export const ensureAuthSeed = () => (seeded ??= seedAuth(prisma));

export async function createTestUser(
  opts: { roles?: string[]; password?: string; isActive?: boolean; mustChangePassword?: boolean } = {},
) {
  const password = opts.password ?? TEST_PASSWORD;
  const username = `u${Date.now().toString(36)}${randomInt(1e6)}`;
  const user = await prisma.authUser.create({
    data: {
      username,
      name: 'Test User',
      passwordHash: await hashPassword(password),
      isActive: opts.isActive ?? true,
      mustChangePassword: opts.mustChangePassword ?? false,
      roles: { create: (opts.roles ?? []).map((roleCode) => ({ roleCode })) },
    },
  });
  return { id: user.id, username, password };
}

/** The value of one cookie from a response's Set-Cookie headers, plus the full header line. */
export function cookieFrom(res: { headers: Record<string, unknown> }, name: string) {
  const raw = res.headers['set-cookie'];
  const lines = Array.isArray(raw) ? (raw as string[]) : typeof raw === 'string' ? [raw] : [];
  const line = lines.find((l) => l.startsWith(`${name}=`));
  return { line, value: line ? decodeURIComponent(line.slice(name.length + 1).split(';')[0]!) : undefined };
}

export type LoggedIn = {
  accessToken: string;
  refreshToken: string;
  ip: string;
  sessionExpiresAt: string;
  /** When accessToken was issued (Date.now()), for keepFresh. */
  issuedAt: number;
};

export async function loginAs(app: Express, user: { username: string; password: string }): Promise<LoggedIn> {
  const ip = newIp();
  const res = await request(app)
    .post('/auth/login')
    .set('X-Forwarded-For', ip)
    .send({ username: user.username, password: user.password });
  if (res.status !== 200) throw new Error(`login failed: ${res.status} ${JSON.stringify(res.body)}`);
  const body = res.body as { accessToken: string; sessionExpiresAt: string };
  return {
    accessToken: body.accessToken,
    sessionExpiresAt: body.sessionExpiresAt,
    refreshToken: cookieFrom(res, 'hms_rt').value!,
    ip,
    issuedAt: Date.now(),
  };
}

const REFRESH_AFTER_MS = 10 * 60 * 1000;

/**
 * Access tokens live 15 minutes. Test files that sign in once in beforeAll can run longer than that when Neon is
 * slow (masters.test.ts once took 22 minutes and every later test got 401). Call this in beforeEach: sessions
 * older than 10 minutes get a new access token through POST /auth/refresh, as the web app does. The objects are
 * updated in place, so the variables holding them keep working. The router under test must include authRouter.
 */
export async function keepFresh(app: Express, ...sessions: LoggedIn[]): Promise<void> {
  for (const s of sessions) {
    if (Date.now() - s.issuedAt < REFRESH_AFTER_MS) continue;
    const res = await request(app)
      .post('/auth/refresh')
      .set('X-Forwarded-For', s.ip)
      .set('Cookie', `hms_rt=${encodeURIComponent(s.refreshToken)}`);
    if (res.status !== 200) throw new Error(`refresh failed: ${res.status} ${JSON.stringify(res.body)}`);
    s.accessToken = (res.body as { accessToken: string }).accessToken;
    s.refreshToken = cookieFrom(res, 'hms_rt').value!;
    s.issuedAt = Date.now();
  }
}
