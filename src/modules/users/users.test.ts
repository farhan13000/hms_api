import { Router } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createTestUser,
  ensureAuthSeed,
  keepFresh,
  loginAs,
  newIp,
  type LoggedIn,
} from '../../../test/auth-helpers.js';
import { bodyOf, makeApp, problemOf } from '../../../test/make-app.js';
import { newId } from '../../lib/ids.js';
import { prisma } from '../../lib/prisma.js';
import { authRouter } from '../auth/routes.js';
import { usersRouter } from './routes.js';

const router = Router();
router.use(authRouter);
router.use(usersRouter);
const app = makeApp(router);

type User = { id: string; username: string; isActive: boolean; mustChangePassword: boolean; roles: string[] };
let admin: LoggedIn & { id: string };
const as = (s: { accessToken: string }) => ({ Authorization: `Bearer ${s.accessToken}` });
const uniqueName = () => `staff.${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;

async function createViaApi(body: Record<string, unknown>) {
  return request(app).post('/admin/users').set(as(admin)).send(body);
}

beforeAll(async () => {
  await ensureAuthSeed();
  const u = await createTestUser({ roles: ['ADMIN'] });
  admin = { ...(await loginAs(app, u)), id: u.id };
});
// Slow Neon runs can outlast the 15-minute access token (see keepFresh).
beforeEach(() => keepFresh(app, admin));
afterAll(async () => {
  await prisma.$disconnect();
});

describe('admin users API', () => {
  it('creates a user with a temporary password that must be changed at first sign-in', async () => {
    const username = uniqueName();
    const res = await createViaApi({
      username: username.toUpperCase(),
      name: 'Asha Verma',
      mobile: '9876543210',
      roles: ['CASHIER'],
    });
    expect(res.status).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
    const { user, temporaryPassword } = bodyOf<{ user: User; temporaryPassword: string }>(res);
    expect(user).toMatchObject({ username, isActive: true, mustChangePassword: true, roles: ['CASHIER'] });
    expect(user).not.toHaveProperty('passwordHash');
    expect(temporaryPassword).toHaveLength(12);

    const login = await request(app)
      .post('/auth/login')
      .set('X-Forwarded-For', newIp())
      .send({ username, password: temporaryPassword });
    expect(login.status).toBe(200);

    const row = await prisma.auditLog.findFirstOrThrow({
      where: { entity: 'auth_user', entityId: user.id, action: 'create' },
    });
    expect(row.actorId).toBe(admin.id);
    expect(JSON.stringify(row)).not.toMatch(/passwordHash|argon2/);
    expect(JSON.stringify(row)).not.toContain(temporaryPassword);
  });

  it('rejects a taken username (409), an unknown role (422) and a bad body (422)', async () => {
    const username = uniqueName();
    expect((await createViaApi({ username, name: 'One', roles: ['NURSE'] })).status).toBe(201);
    const dup = await createViaApi({ username, name: 'Two', roles: ['NURSE'] });
    expect(dup.status).toBe(409);
    expect(problemOf(dup).code).toBe('USERNAME_TAKEN');

    const role = await createViaApi({ username: uniqueName(), name: 'Three', roles: ['WIZARD'] });
    expect(role.status).toBe(422);
    expect(problemOf(role).code).toBe('UNKNOWN_ROLE');

    const bad = await createViaApi({ username: 'a b', name: 'X', mobile: '12345', roles: [] });
    expect(bad.status).toBe(422);
    expect(problemOf(bad).code).toBe('VALIDATION_FAILED');
    const paths = (problemOf(bad).errors ?? []).map((e) => e.path).sort();
    expect(paths).toEqual(
      expect.arrayContaining(['body.username', 'body.name', 'body.mobile', 'body.roles']),
    );
  });

  it('lists users with search, active filter and paging', async () => {
    const username = uniqueName();
    await createViaApi({ username, name: 'Findable Person', roles: ['DOCTOR'] });
    const res = await request(app)
      .get('/admin/users')
      .query({ search: 'findable', pageSize: 5 })
      .set(as(admin));
    expect(res.status).toBe(200);
    const list = bodyOf<{ items: User[]; total: number; page: number; pageSize: number }>(res);
    expect(list.items.some((u) => u.username === username)).toBe(true);
    expect(list).toMatchObject({ page: 1, pageSize: 5 });

    const inactive = await request(app).get('/admin/users').query({ active: 'false' }).set(as(admin));
    expect(bodyOf<{ items: User[] }>(inactive).items.every((u) => !u.isActive)).toBe(true);
  });

  it('edits name and mobile, with before / after in the audit', async () => {
    const { user } = bodyOf<{ user: User }>(
      await createViaApi({ username: uniqueName(), name: 'Old Name', roles: ['NURSE'] }),
    );
    const res = await request(app)
      .patch(`/admin/users/${user.id}`)
      .set(as(admin))
      .send({ name: 'New Name', mobile: '9123456780' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ name: 'New Name', mobile: '9123456780' });
    const row = await prisma.auditLog.findFirstOrThrow({ where: { entityId: user.id, action: 'update' } });
    expect(row.before).toMatchObject({ name: 'Old Name' });
    expect(row.after).toMatchObject({ name: 'New Name' });

    const missing = await request(app)
      .patch(`/admin/users/${newId()}`)
      .set(as(admin))
      .send({ name: 'Nobody Here' });
    expect(missing.status).toBe(404);
    expect(problemOf(missing).code).toBe('USER_NOT_FOUND');
  });

  it('deactivating signs the user out everywhere; activating lets them back in', async () => {
    const target = await createTestUser({ roles: ['NURSE'] });
    const s = await loginAs(app, target);
    const off = await request(app).post(`/admin/users/${target.id}/deactivate`).set(as(admin));
    expect(off.status).toBe(200);
    expect(bodyOf<User>(off).isActive).toBe(false);
    const refresh = await request(app)
      .post('/auth/refresh')
      .set('Cookie', `hms_rt=${encodeURIComponent(s.refreshToken)}`);
    expect(refresh.status).toBe(401);
    expect((await request(app).post('/auth/login').set('X-Forwarded-For', newIp()).send(target)).status).toBe(
      403,
    );

    const on = await request(app).post(`/admin/users/${target.id}/activate`).set(as(admin));
    expect(bodyOf<User>(on).isActive).toBe(true);
    expect((await request(app).post('/auth/login').set('X-Forwarded-For', newIp()).send(target)).status).toBe(
      200,
    );
    const actions = (await prisma.auditLog.findMany({ where: { entityId: target.id } })).map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(['deactivate', 'activate']));
  });

  it('an admin cannot deactivate themself (409)', async () => {
    const res = await request(app).post(`/admin/users/${admin.id}/deactivate`).set(as(admin));
    expect(res.status).toBe(409);
    expect(problemOf(res).code).toBe('CANNOT_DEACTIVATE_SELF');
  });

  it('reset-password gives a new temporary password, unlocks the account and ends sessions', async () => {
    const target = await createTestUser({ roles: ['NURSE'] });
    const s = await loginAs(app, target);
    await prisma.authUser.update({
      where: { id: target.id },
      data: { failedLogins: 5, lockedUntil: new Date(Date.now() + 600_000) },
    });
    const res = await request(app).post(`/admin/users/${target.id}/reset-password`).set(as(admin));
    expect(res.status).toBe(200);
    const { temporaryPassword } = bodyOf<{ temporaryPassword: string }>(res);
    expect(
      (
        await request(app)
          .post('/auth/refresh')
          .set('Cookie', `hms_rt=${encodeURIComponent(s.refreshToken)}`)
      ).status,
    ).toBe(401);
    expect((await request(app).post('/auth/login').set('X-Forwarded-For', newIp()).send(target)).status).toBe(
      401,
    );
    const login = await request(app)
      .post('/auth/login')
      .set('X-Forwarded-For', newIp())
      .send({ username: target.username, password: temporaryPassword });
    expect(login.status).toBe(200);
    const row = await prisma.authUser.findUniqueOrThrow({ where: { id: target.id } });
    expect(row).toMatchObject({ mustChangePassword: true, failedLogins: 0, lockedUntil: null });
  });

  it('replaces roles; an admin cannot remove ADMIN from themself', async () => {
    const target = await createTestUser({ roles: ['NURSE'] });
    const res = await request(app)
      .put(`/admin/users/${target.id}/roles`)
      .set(as(admin))
      .send({ roles: ['WARD_SISTER', 'NURSE'] });
    expect(res.status).toBe(200);
    expect(bodyOf<User>(res).roles).toEqual(['NURSE', 'WARD_SISTER']);
    const again = await request(app)
      .put(`/admin/users/${target.id}/roles`)
      .set(as(admin))
      .send({ roles: ['DOCTOR'] });
    expect(bodyOf<User>(again).roles).toEqual(['DOCTOR']);
    const row = await prisma.auditLog.findFirstOrThrow({
      where: { entityId: target.id, action: 'roles.set' },
      orderBy: { at: 'desc' },
    });
    expect(row.after).toEqual({ roles: ['DOCTOR'] });

    const self = await request(app)
      .put(`/admin/users/${admin.id}/roles`)
      .set(as(admin))
      .send({ roles: ['DOCTOR'] });
    expect(self.status).toBe(409);
    expect(problemOf(self).code).toBe('CANNOT_REMOVE_OWN_ADMIN');
    expect(
      (await request(app).put(`/admin/users/${target.id}/roles`).set(as(admin)).send({ roles: [] })).status,
    ).toBe(422);
  });

  it('lists roles with their permissions', async () => {
    const res = await request(app).get('/admin/roles').set(as(admin));
    expect(res.status).toBe(200);
    const roles = bodyOf<{ code: string; permissions: string[] }[]>(res);
    expect(roles).toHaveLength(24);
    expect(roles.find((r) => r.code === 'CASHIER')?.permissions).toContain('billing.collect');
  });

  it('gives staff names by id to any signed-in user, nothing more', async () => {
    const other = await createTestUser({ roles: ['RECEPTIONIST'] });
    const reception = await loginAs(app, other);
    const res = await request(app)
      .get(`/users/names?ids=${admin.id},${other.id},${newId()}`)
      .set(as(reception));
    expect(res.status).toBe(200);
    const { items } = bodyOf<{ items: { id: string; name: string }[] }>(res);
    expect(items).toHaveLength(2);
    expect(items).toContainEqual({ id: other.id, name: 'Test User' });
    expect(Object.keys(items[0]!).sort()).toEqual(['id', 'name']);
    expect((await request(app).get('/users/names?ids=not-a-uuid').set(as(reception))).status).toBe(422);
    expect((await request(app).get(`/users/names?ids=${admin.id}`)).status).toBe(401);
  });

  it('needs admin.users.view to read and admin.users.manage to change', async () => {
    const mgmt = await loginAs(app, await createTestUser({ roles: ['CASHIER'] }));
    const list = await request(app).get('/admin/users').set(as(mgmt));
    expect(list.status).toBe(403);
    expect(problemOf(list).code).toBe('PERMISSION_DENIED');
    const create = await request(app)
      .post('/admin/users')
      .set(as(mgmt))
      .send({ username: uniqueName(), name: 'Sneaky', roles: ['ADMIN'] });
    expect(create.status).toBe(403);
    expect((await request(app).get('/admin/users')).status).toBe(401);
  });
});
