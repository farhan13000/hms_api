import { Writable } from 'node:stream';
import { Router } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  TEST_PASSWORD,
  cookieFrom,
  createTestUser,
  ensureAuthSeed,
  loginAs,
  newIp,
} from '../../../test/auth-helpers.js';
import { bodyOf, makeApp, problemOf } from '../../../test/make-app.js';
import { env } from '../../config/env.js';
import { createLogger } from '../../lib/logger.js';
import { prisma } from '../../lib/prisma.js';
import { requireAuth, requirePermission } from '../../middleware/auth.js';
import { clearPermissionCache } from './permissions.js';
import { authRouter } from './routes.js';

// Routes that only exist in this test, to exercise the guards.
const probe = Router();
probe.get('/probe/any', requireAuth(), (req, res) => {
  res.json({ userId: req.user!.id });
});
probe.get('/probe/collect', requireAuth(), requirePermission('billing.collect'), (_req, res) => {
  res.json({ ok: true });
});
const router = Router();
router.use(authRouter);
router.use(probe);
const app = makeApp(router);
// Tests that sign in 6-11 times in a row: each sign-in is a few Neon round trips,
// which can exceed the 20 s default on a slow day.
const LOGIN_HEAVY_TIMEOUT = 60_000;

const login = (username: string, password: string, ip = newIp()) =>
  request(app).post('/auth/login').set('X-Forwarded-For', ip).send({ username, password });
const refreshWith = (token: string) =>
  request(app)
    .post('/auth/refresh')
    .set('Cookie', `hms_rt=${encodeURIComponent(token)}`);
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

beforeAll(async () => {
  await ensureAuthSeed();
  clearPermissionCache();
});
afterAll(async () => {
  await prisma.$disconnect();
});

describe('POST /auth/login', () => {
  it('signs in: access token in the body, refresh token in an httpOnly cookie, audit login.success', async () => {
    const user = await createTestUser({ roles: ['CASHIER'] });
    const res = await login(user.username.toUpperCase(), user.password);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const body = bodyOf<{ accessToken: string; accessTokenExpiresAt: string; sessionExpiresAt: string }>(res);
    expect(body.accessToken.split('.')).toHaveLength(3);
    const ttlMs = Date.parse(body.sessionExpiresAt) - Date.now();
    expect(ttlMs).toBeGreaterThan(7.9 * 3600_000);
    expect(ttlMs).toBeLessThanOrEqual(8 * 3600_000);

    const { line, value } = cookieFrom(res, 'hms_rt');
    expect(value).toMatch(/^[A-Za-z0-9_-]{43}$/); // 256 bits, base64url
    expect(line).toMatch(/HttpOnly/);
    expect(line).toMatch(/SameSite=Lax/);
    expect(line).toMatch(/Path=\/api\/v1\/auth/);
    expect(line).not.toMatch(/Secure/); // test env; production sets it (below)

    const session = await prisma.authSession.findFirstOrThrow({ where: { userId: user.id } });
    expect(session.refreshTokenHash).not.toBe(value); // stored hashed
    expect(session.refreshTokenHash).toMatch(/^[0-9a-f]{64}$/);
    const row = await prisma.auditLog.findFirst({ where: { entityId: user.id, action: 'login.success' } });
    expect(row).not.toBeNull();
    const after = await prisma.authUser.findUniqueOrThrow({ where: { id: user.id } });
    expect(after.lastLoginAt).not.toBeNull();
  });

  it('marks the cookie Secure in production', async () => {
    const user = await createTestUser();
    const mutable = env as { NODE_ENV: string };
    const original = mutable.NODE_ENV;
    mutable.NODE_ENV = 'production';
    try {
      const res = await login(user.username, user.password);
      expect(res.status).toBe(200);
      expect(cookieFrom(res, 'hms_rt').line).toMatch(/; Secure/);
    } finally {
      mutable.NODE_ENV = original;
    }
  });

  it('rejects a wrong password with 401 INVALID_CREDENTIALS and audits login.failure', async () => {
    const user = await createTestUser();
    const res = await login(user.username, 'Wrong-pass1');
    expect(res.status).toBe(401);
    expect(problemOf(res).code).toBe('INVALID_CREDENTIALS');
    expect(cookieFrom(res, 'hms_rt').value).toBeUndefined();
    const row = await prisma.auditLog.findFirst({ where: { entityId: user.id, action: 'login.failure' } });
    expect(row).not.toBeNull();
  });

  it('gives an unknown user the same 401 as a wrong password', async () => {
    const res = await login('nobody-here', 'Wrong-pass1');
    expect(res.status).toBe(401);
    expect(problemOf(res).code).toBe('INVALID_CREDENTIALS');
  });

  it(
    'locks the account for 15 minutes after 5 failures (423), even for the right password',
    async () => {
      const user = await createTestUser();
      const ip = newIp();
      const codes: (string | undefined)[] = [];
      for (let i = 0; i < 5; i++) codes.push(problemOf(await login(user.username, 'Wrong-pass1', ip)).code);
      expect(codes).toEqual([...Array<string>(4).fill('INVALID_CREDENTIALS'), 'ACCOUNT_LOCKED']);

      const res = await login(user.username, user.password, ip);
      expect(res.status).toBe(423);
      expect(problemOf(res).code).toBe('ACCOUNT_LOCKED');
      const row = await prisma.authUser.findUniqueOrThrow({ where: { id: user.id } });
      expect(bodyOf<{ lockedUntil: string }>(res).lockedUntil).toBe(row.lockedUntil!.toISOString());
      // set by the API clock during the 5th attempt, a few seconds ago
      const lockMs = row.lockedUntil!.getTime() - Date.now();
      expect(lockMs).toBeGreaterThan(14 * 60_000);
      expect(lockMs).toBeLessThanOrEqual(15 * 60_000);
    },
    LOGIN_HEAVY_TIMEOUT,
  );

  it('a successful sign-in resets the failure count', async () => {
    const user = await createTestUser();
    const ip = newIp();
    for (let i = 0; i < 3; i++) await login(user.username, 'Wrong-pass1', ip);
    expect((await login(user.username, user.password, ip)).status).toBe(200);
    const row = await prisma.authUser.findUniqueOrThrow({ where: { id: user.id } });
    expect(row.failedLogins).toBe(0);
  });

  it('refuses a deactivated user with 403 ACCOUNT_INACTIVE', async () => {
    const user = await createTestUser({ isActive: false });
    const res = await login(user.username, user.password);
    expect(res.status).toBe(403);
    expect(problemOf(res).code).toBe('ACCOUNT_INACTIVE');
  });

  it(
    'rate-limits sign-in attempts per IP: the 11th within a minute gets 429',
    async () => {
      const ip = newIp();
      const statuses: number[] = [];
      for (let i = 0; i < 11; i++) statuses.push((await login(`ghost${i}`, 'Wrong-pass1', ip)).status);
      expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
      expect(statuses[10]).toBe(429);
      const res = await login('ghost', 'Wrong-pass1', ip);
      expect(problemOf(res).code).toBe('TOO_MANY_LOGIN_ATTEMPTS');
      // another IP is not affected
      expect((await login('ghost', 'Wrong-pass1')).status).toBe(401);
    },
    LOGIN_HEAVY_TIMEOUT,
  );

  it('validates the body (422)', async () => {
    const res = await request(app)
      .post('/auth/login')
      .set('X-Forwarded-For', newIp())
      .send({ username: 'x' });
    expect(res.status).toBe(422);
  });
});

describe('POST /auth/refresh', () => {
  it('rotates the refresh token and keeps the session end fixed', async () => {
    const user = await createTestUser();
    const s = await loginAs(app, user);
    const res = await refreshWith(s.refreshToken);
    expect(res.status).toBe(200);
    const next = cookieFrom(res, 'hms_rt').value!;
    expect(next).toBeDefined();
    expect(next).not.toBe(s.refreshToken);
    const body = bodyOf<{ accessToken: string; sessionExpiresAt: string }>(res);
    expect(body.sessionExpiresAt).toBe(s.sessionExpiresAt);
    expect((await request(app).get('/probe/any').set(bearer(body.accessToken))).status).toBe(200);
  });

  it('reuse of an old token revokes the whole family (401 REFRESH_TOKEN_REUSED)', async () => {
    const user = await createTestUser();
    const s = await loginAs(app, user);
    const second = cookieFrom(await refreshWith(s.refreshToken), 'hms_rt').value!;

    const reuse = await refreshWith(s.refreshToken);
    expect(reuse.status).toBe(401);
    expect(problemOf(reuse).code).toBe('REFRESH_TOKEN_REUSED');
    expect(cookieFrom(reuse, 'hms_rt').line).toMatch(/Expires=Thu, 01 Jan 1970/); // cookie cleared

    const afterReuse = await refreshWith(second);
    expect(afterReuse.status).toBe(401);
    const open = await prisma.authSession.count({ where: { userId: user.id, revokedAt: null } });
    expect(open).toBe(0);
    const row = await prisma.auditLog.findFirst({
      where: { action: 'auth.refresh_reuse', actorId: user.id },
    });
    expect(row).not.toBeNull();
  });

  it('needs the cookie (401 REFRESH_TOKEN_MISSING) and rejects an unknown token', async () => {
    const missing = await request(app).post('/auth/refresh');
    expect(problemOf(missing).code).toBe('REFRESH_TOKEN_MISSING');
    const unknown = await refreshWith('not-a-real-token');
    expect(unknown.status).toBe(401);
    expect(problemOf(unknown).code).toBe('REFRESH_TOKEN_INVALID');
  });

  it('refuses after the 8-hour session has ended', async () => {
    const user = await createTestUser();
    const s = await loginAs(app, user);
    await prisma.authSession.updateMany({
      where: { userId: user.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const res = await refreshWith(s.refreshToken);
    expect(res.status).toBe(401);
    expect(problemOf(res).code).toBe('SESSION_EXPIRED');
  });

  it('refuses a user deactivated after signing in', async () => {
    const user = await createTestUser();
    const s = await loginAs(app, user);
    await prisma.authUser.update({ where: { id: user.id }, data: { isActive: false } });
    const res = await refreshWith(s.refreshToken);
    expect(res.status).toBe(401);
    expect(problemOf(res).code).toBe('ACCOUNT_INACTIVE');
  });
});

describe('logout', () => {
  it('POST /auth/logout revokes the session, clears the cookie and audits', async () => {
    const user = await createTestUser();
    const s = await loginAs(app, user);
    const res = await request(app)
      .post('/auth/logout')
      .set('Cookie', `hms_rt=${encodeURIComponent(s.refreshToken)}`);
    expect(res.status).toBe(204);
    expect(cookieFrom(res, 'hms_rt').line).toMatch(/Expires=Thu, 01 Jan 1970/);
    expect((await refreshWith(s.refreshToken)).status).toBe(401);
    const row = await prisma.auditLog.findFirst({ where: { entityId: user.id, action: 'logout' } });
    expect(row).not.toBeNull();
  });

  it('POST /auth/logout without a cookie is still 204', async () => {
    expect((await request(app).post('/auth/logout')).status).toBe(204);
  });

  it(
    'POST /auth/logout-all ends every session of the user',
    async () => {
      const user = await createTestUser();
      const a = await loginAs(app, user);
      const b = await loginAs(app, user);
      const res = await request(app).post('/auth/logout-all').set(bearer(a.accessToken));
      expect(res.status).toBe(204);
      expect((await refreshWith(a.refreshToken)).status).toBe(401);
      expect((await refreshWith(b.refreshToken)).status).toBe(401);
      expect((await request(app).post('/auth/logout-all')).status).toBe(401);
    },
    LOGIN_HEAVY_TIMEOUT,
  );
});

describe('GET /auth/me and the guards', () => {
  it('returns the user with roles and expanded permissions', async () => {
    const user = await createTestUser({ roles: ['CASHIER'] });
    const s = await loginAs(app, user);
    const res = await request(app).get('/auth/me').set(bearer(s.accessToken));
    expect(res.status).toBe(200);
    const me = bodyOf<{ username: string; roles: string[]; permissions: string[] }>(res);
    expect(me.username).toBe(user.username);
    expect(me.roles).toEqual(['CASHIER']);
    expect(me.permissions).toContain('billing.collect');
    expect(me.permissions).not.toContain('billing.refund');
    expect(res.body).not.toHaveProperty('passwordHash');
  });

  it('requireAuth: 401 AUTH_REQUIRED without a token, TOKEN_INVALID for a bad one', async () => {
    const none = await request(app).get('/probe/any');
    expect(none.status).toBe(401);
    expect(problemOf(none).code).toBe('AUTH_REQUIRED');
    const bad = await request(app).get('/probe/any').set(bearer('abc.def.ghi'));
    expect(bad.status).toBe(401);
    expect(problemOf(bad).code).toBe('TOKEN_INVALID');
  });

  it('requirePermission: allowed for CASHIER and ADMIN, 403 PERMISSION_DENIED for RECEPTIONIST', async () => {
    const cashier = await loginAs(app, await createTestUser({ roles: ['CASHIER'] }));
    const admin = await loginAs(app, await createTestUser({ roles: ['ADMIN'] }));
    const reception = await loginAs(app, await createTestUser({ roles: ['RECEPTIONIST'] }));
    expect((await request(app).get('/probe/collect').set(bearer(cashier.accessToken))).status).toBe(200);
    expect((await request(app).get('/probe/collect').set(bearer(admin.accessToken))).status).toBe(200);
    const denied = await request(app).get('/probe/collect').set(bearer(reception.accessToken));
    expect(denied.status).toBe(403);
    expect(problemOf(denied).code).toBe('PERMISSION_DENIED');
  });

  it('follows the role-to-permission mapping in the database (after the cache is cleared)', async () => {
    const user = await createTestUser({ roles: ['HOD'] });
    const s = await loginAs(app, user);
    expect((await request(app).get('/probe/collect').set(bearer(s.accessToken))).status).toBe(403);
    await prisma.authRolePermission.create({ data: { roleCode: 'HOD', permissionCode: 'billing.collect' } });
    try {
      clearPermissionCache();
      expect((await request(app).get('/probe/collect').set(bearer(s.accessToken))).status).toBe(200);
    } finally {
      await prisma.authRolePermission.delete({
        where: { roleCode_permissionCode: { roleCode: 'HOD', permissionCode: 'billing.collect' } },
      });
      clearPermissionCache();
    }
  });
});

describe('POST /auth/change-password', () => {
  it('a temporary password blocks everything except me / change-password / logout-all until it is changed', async () => {
    const user = await createTestUser({ roles: ['CASHIER'], mustChangePassword: true });
    const s = await loginAs(app, user);
    const other = await loginAs(app, user);

    const blocked = await request(app).get('/probe/any').set(bearer(s.accessToken));
    expect(blocked.status).toBe(403);
    expect(problemOf(blocked).code).toBe('PASSWORD_CHANGE_REQUIRED');
    expect((await request(app).get('/auth/me').set(bearer(s.accessToken))).status).toBe(200);

    const change = (body: object) =>
      request(app).post('/auth/change-password').set(bearer(s.accessToken)).send(body);
    expect(problemOf(await change({ currentPassword: 'Wrong-pass1', newPassword: 'Fresh-pass9' })).code).toBe(
      'CURRENT_PASSWORD_WRONG',
    );
    expect(problemOf(await change({ currentPassword: TEST_PASSWORD, newPassword: TEST_PASSWORD })).code).toBe(
      'PASSWORD_UNCHANGED',
    );
    expect(
      problemOf(await change({ currentPassword: TEST_PASSWORD, newPassword: `${user.username}9x` })).code,
    ).toBe('PASSWORD_CONTAINS_USERNAME');
    expect((await change({ currentPassword: TEST_PASSWORD, newPassword: 'short' })).status).toBe(422);

    const ok = await change({ currentPassword: TEST_PASSWORD, newPassword: 'Fresh-pass9' });
    expect(ok.status).toBe(200);
    const { accessToken } = bodyOf<{ accessToken: string }>(ok);
    expect((await request(app).get('/probe/any').set(bearer(accessToken))).status).toBe(200);

    // the other session is signed out, this one keeps its refresh token
    expect((await refreshWith(other.refreshToken)).status).toBe(401);
    expect((await refreshWith(s.refreshToken)).status).toBe(200);
    expect((await login(user.username, 'Fresh-pass9')).status).toBe(200);
    const row = await prisma.auditLog.findFirst({ where: { entityId: user.id, action: 'password.change' } });
    expect(row).not.toBeNull();
    expect(JSON.stringify(row)).not.toContain('Fresh-pass9');
  });
});

describe('logs', () => {
  it('never contain the password, the access token or the refresh token', async () => {
    const lines: string[] = [];
    const log = createLogger(
      new Writable({
        write(chunk: Buffer, _enc, done) {
          lines.push(chunk.toString());
          done();
        },
      }),
    );
    log.level = 'debug';
    const logged = makeApp(router, { logger: log });
    const user = await createTestUser();

    const s = await loginAs(logged, user);
    const refreshed = await request(logged)
      .post('/auth/refresh')
      .set('Cookie', `hms_rt=${encodeURIComponent(s.refreshToken)}`);
    const next = cookieFrom(refreshed, 'hms_rt').value!;
    await request(logged).get('/auth/me').set(bearer(s.accessToken));
    await request(logged)
      .post('/auth/change-password')
      .set(bearer(s.accessToken))
      .send({ currentPassword: user.password, newPassword: 'Other-pass7' });

    const output = lines.join('');
    expect(output.length).toBeGreaterThan(0);
    for (const secret of [user.password, 'Other-pass7', s.accessToken, s.refreshToken, next]) {
      expect(output).not.toContain(secret);
    }
  });
});
