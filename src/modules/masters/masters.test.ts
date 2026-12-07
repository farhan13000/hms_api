import { Router } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createTestUser,
  ensureAuthSeed,
  keepFresh,
  loginAs,
  type LoggedIn,
} from '../../../test/auth-helpers.js';
import { bodyOf, makeApp, problemOf } from '../../../test/make-app.js';
import { newId } from '../../lib/ids.js';
import { prisma } from '../../lib/prisma.js';
import { authRouter } from '../auth/routes.js';
import { mastersRouter } from './routes.js';

const router = Router();
router.use(authRouter);
router.use(mastersRouter);
const app = makeApp(router);

type Item = { id: string; code: string; name: string; isActive: boolean };
type Page<T> = { items: T[]; total: number; page: number; pageSize: number };
type Doctor = Item & { consultationFee: number; followUpFee: number; followUpDays: number; department: Item };
type Service = Item & { rate: number; gstRateBp: number; category: Item; department: Item | null };

let admin: LoggedIn & { id: string };
let accounts: LoggedIn;
let receptionist: LoggedIn;
const as = (s: { accessToken: string }) => ({ Authorization: `Bearer ${s.accessToken}` });
/** Codes unique per run: the test branch is wiped before each run, but tests inside a run must not collide. */
const code = (p: string) => `${p}-${Math.random().toString(36).slice(2, 8)}`.toUpperCase();

const post = (path: string, body: unknown, who: LoggedIn = admin) =>
  request(app)
    .post(path)
    .set(as(who))
    .send(body as object);
const patch = (path: string, body: unknown) =>
  request(app)
    .patch(path)
    .set(as(admin))
    .send(body as object);
const get = (path: string, who: LoggedIn = admin) => request(app).get(path).set(as(who));

async function department(type = 'CLINICAL') {
  const res = await post('/masters/departments', { code: code('D'), name: 'Test Department', type });
  expect(res.status).toBe(201);
  return bodyOf<Item>(res);
}
async function category() {
  const res = await post('/masters/service-categories', { code: code('C'), name: 'Test Category' });
  expect(res.status).toBe(201);
  return bodyOf<Item>(res);
}

beforeAll(async () => {
  await ensureAuthSeed();
  const a = await createTestUser({ roles: ['ADMIN'] });
  admin = { ...(await loginAs(app, a)), id: a.id };
  accounts = await loginAs(app, await createTestUser({ roles: ['ACCOUNTS'] }));
  receptionist = await loginAs(app, await createTestUser({ roles: ['RECEPTIONIST'] }));
});
// Slow Neon runs can outlast the 15-minute access token (see keepFresh).
beforeEach(() => keepFresh(app, admin, accounts, receptionist));
afterAll(async () => {
  await prisma.$disconnect();
});

describe('departments', () => {
  it('creates (code upper-cased), lists, updates, deactivates and audits', async () => {
    const c = code('card');
    const res = await post('/masters/departments', {
      code: c.toLowerCase(),
      name: '  Cardiology ',
      type: 'CLINICAL',
    });
    expect(res.status).toBe(201);
    const dep = bodyOf<Item>(res);
    expect(dep).toMatchObject({ code: c, name: 'Cardiology', isActive: true });

    const list = bodyOf<Page<Item>>(await get(`/masters/departments?search=${c.toLowerCase()}`));
    expect(list.items.map((d) => d.id)).toEqual([dep.id]);
    expect(list).toMatchObject({ total: 1, page: 1, pageSize: 20 });

    const upd = await patch(`/masters/departments/${dep.id}`, { name: 'Cardiology & CTVS' });
    expect(upd.status).toBe(200);
    expect(bodyOf<Item>(upd).name).toBe('Cardiology & CTVS');

    const off = await post(`/masters/departments/${dep.id}/deactivate`, {});
    expect(bodyOf<Item>(off).isActive).toBe(false);
    const on = await post(`/masters/departments/${dep.id}/activate`, {});
    expect(bodyOf<Item>(on).isActive).toBe(true);

    const actions = await prisma.auditLog.findMany({
      where: { entity: 'masters_department', entityId: dep.id },
      orderBy: { at: 'asc' },
      select: { action: true, actorId: true },
    });
    expect(actions.map((a) => a.action)).toEqual(['create', 'update', 'deactivate', 'activate']);
    expect(actions.every((a) => a.actorId === admin.id)).toBe(true);
  });

  it('rejects a duplicate code (409 CODE_EXISTS, also case-insensitively and on rename)', async () => {
    const a = await department();
    const dup = await post('/masters/departments', {
      code: a.code.toLowerCase(),
      name: 'Other',
      type: 'CLINICAL',
    });
    expect(dup.status).toBe(409);
    expect(problemOf(dup).code).toBe('CODE_EXISTS');

    const b = await department();
    const rename = await patch(`/masters/departments/${b.id}`, { code: a.code });
    expect(rename.status).toBe(409);
    expect(problemOf(rename).code).toBe('CODE_EXISTS');
  });

  it('validates the body (422 with field paths) and ids (404 / 422)', async () => {
    const bad = await post('/masters/departments', { code: 'a b', name: 'X', type: 'WARD' });
    expect(bad.status).toBe(422);
    expect(problemOf(bad).code).toBe('VALIDATION_FAILED');
    expect((problemOf(bad).errors ?? []).map((e) => e.path).sort()).toEqual([
      'body.code',
      'body.name',
      'body.type',
    ]);

    expect((await patch(`/masters/departments/${newId()}`, { name: 'Nobody' })).status).toBe(404);
    expect(problemOf(await patch(`/masters/departments/${newId()}`, { name: 'Nobody' })).code).toBe(
      'DEPARTMENT_NOT_FOUND',
    );
    expect((await patch('/masters/departments/not-a-uuid', { name: 'Nobody' })).status).toBe(422);
    expect((await patch(`/masters/departments/${newId()}`, {})).status).toBe(422);
  });

  it('options hide deactivated departments; the list can still show them', async () => {
    const dep = await department();
    const opts = async () =>
      bodyOf<Item[]>(await get(`/masters/departments/options?search=${dep.code}`, receptionist)).map(
        (d) => d.id,
      );
    expect(await opts()).toEqual([dep.id]);

    await post(`/masters/departments/${dep.id}/deactivate`, {});
    expect(await opts()).toEqual([]);
    const inactive = bodyOf<Page<Item>>(await get(`/masters/departments?search=${dep.code}&active=false`));
    expect(inactive.items.map((d) => d.id)).toEqual([dep.id]);
  });
});

describe('doctors', () => {
  it('round-trips fees in paise and returns the department', async () => {
    const dep = await department();
    const res = await post('/masters/doctors', {
      code: code('dr'),
      name: 'Dr. Test Sinha',
      qualification: 'MBBS, MD',
      departmentId: dep.id,
      consultationFee: 50050,
      followUpFee: 0,
    });
    expect(res.status).toBe(201);
    const dr = bodyOf<Doctor>(res);
    expect(dr).toMatchObject({ consultationFee: 50050, followUpFee: 0, followUpDays: 7 });
    expect(dr.department).toMatchObject({ id: dep.id, code: dep.code });

    const row = await prisma.mastersDoctor.findUniqueOrThrow({ where: { id: dr.id } });
    expect(row.consultationFee).toBe(50050n);
  });

  it('rejects rupee decimals, negative fees, an unknown or inactive department, and a bad user link', async () => {
    const dep = await department();
    const base = {
      code: code('dr'),
      name: 'Dr. Rules',
      departmentId: dep.id,
      consultationFee: 500,
      followUpFee: 0,
    };

    const money = await post('/masters/doctors', { ...base, consultationFee: 499.5, followUpFee: -1 });
    expect(money.status).toBe(422);
    expect((problemOf(money).errors ?? []).map((e) => e.path).sort()).toEqual([
      'body.consultationFee',
      'body.followUpFee',
    ]);

    const unknown = await post('/masters/doctors', { ...base, departmentId: newId() });
    expect([unknown.status, problemOf(unknown).code]).toEqual([422, 'UNKNOWN_DEPARTMENT']);

    const off = await department();
    await post(`/masters/departments/${off.id}/deactivate`, {});
    const inactive = await post('/masters/doctors', { ...base, departmentId: off.id });
    expect([inactive.status, problemOf(inactive).code]).toEqual([422, 'DEPARTMENT_INACTIVE']);

    const ghost = await post('/masters/doctors', { ...base, userId: newId() });
    expect([ghost.status, problemOf(ghost).code]).toEqual([422, 'UNKNOWN_USER']);

    const user = await createTestUser({ roles: ['DOCTOR'] });
    expect((await post('/masters/doctors', { ...base, userId: user.id })).status).toBe(201);
    const twice = await post('/masters/doctors', { ...base, code: code('dr'), userId: user.id });
    expect([twice.status, problemOf(twice).code]).toEqual([409, 'USER_ALREADY_LINKED']);
  });

  it('options show only active doctors in active departments', async () => {
    const dep = await department();
    const mk = async () =>
      bodyOf<Doctor>(
        await post('/masters/doctors', {
          code: code('dr'),
          name: 'Dr. Picker',
          departmentId: dep.id,
          consultationFee: 30000,
          followUpFee: 15000,
        }),
      );
    const [a, b] = [await mk(), await mk()];
    const opts = async () =>
      bodyOf<Doctor[]>(await get(`/masters/doctors/options?departmentId=${dep.id}`, receptionist)).map(
        (d) => d.id,
      );
    expect((await opts()).sort()).toEqual([a.id, b.id].sort());

    await post(`/masters/doctors/${a.id}/deactivate`, {});
    expect(await opts()).toEqual([b.id]);

    await post(`/masters/departments/${dep.id}/deactivate`, {});
    expect(await opts()).toEqual([]);
  });
});

describe('services (rate list)', () => {
  it('creates with GST in basis points (default 0), filters by category, hides inactive in options', async () => {
    const cat = await category();
    const lab = await post('/masters/services', {
      code: code('lab'),
      name: 'CBC',
      categoryId: cat.id,
      rate: 30000,
    });
    expect(lab.status).toBe(201);
    expect(bodyOf<Service>(lab)).toMatchObject({ rate: 30000, gstRateBp: 0, department: null, hsnSac: null });

    const tv = await post('/masters/services', {
      code: code('tv'),
      name: 'Television (per day)',
      categoryId: cat.id,
      rate: 20000,
      gstRateBp: 1800,
      hsnSac: '999311',
    });
    expect(bodyOf<Service>(tv)).toMatchObject({ gstRateBp: 1800, category: { id: cat.id } });

    const list = bodyOf<Page<Service>>(await get(`/masters/services?categoryId=${cat.id}`));
    expect(list.total).toBe(2);

    await post(`/masters/services/${bodyOf<Service>(tv).id}/deactivate`, {});
    const opts = bodyOf<Service[]>(await get(`/masters/services/options?categoryId=${cat.id}`, receptionist));
    expect(opts.map((s) => s.id)).toEqual([bodyOf<Service>(lab).id]);
  });

  it('validates GST, HSN/SAC and the category', async () => {
    const cat = await category();
    const bad = await post('/masters/services', {
      code: code('s'),
      name: 'Bad',
      categoryId: cat.id,
      rate: 100,
      gstRateBp: 10001,
      hsnSac: '12',
    });
    expect((problemOf(bad).errors ?? []).map((e) => e.path).sort()).toEqual([
      'body.gstRateBp',
      'body.hsnSac',
    ]);

    const unknown = await post('/masters/services', {
      code: code('s'),
      name: 'X1',
      categoryId: newId(),
      rate: 100,
    });
    expect(problemOf(unknown).code).toBe('UNKNOWN_CATEGORY');

    await post(`/masters/service-categories/${cat.id}/deactivate`, {});
    const inactive = await post('/masters/services', {
      code: code('s'),
      name: 'X2',
      categoryId: cat.id,
      rate: 100,
    });
    expect([inactive.status, problemOf(inactive).code]).toEqual([422, 'CATEGORY_INACTIVE']);
  });
});

describe('payer types', () => {
  it('works like the other masters (create, duplicate, options)', async () => {
    const c = code('pay');
    expect((await post('/masters/payer-types', { code: c, name: 'Corporate test' })).status).toBe(201);
    expect(problemOf(await post('/masters/payer-types', { code: c, name: 'Again' })).code).toBe(
      'CODE_EXISTS',
    );
    const opts = bodyOf<Item[]>(await get(`/masters/payer-types/options?search=${c}`, receptionist));
    expect(opts.map((p) => p.code)).toEqual([c]);
  });
});

describe('permissions', () => {
  it('view needs admin.masters.view, writes need admin.masters.manage, pickers only sign-in', async () => {
    expect((await get('/masters/services', accounts)).status).toBe(200);
    expect((await get('/masters/services', receptionist)).status).toBe(403);
    expect((await post('/masters/payer-types', { code: code('p'), name: 'Nope' }, accounts)).status).toBe(
      403,
    );
    expect((await get('/masters/doctors/options', receptionist)).status).toBe(200);
    expect((await request(app).get('/masters/doctors/options')).status).toBe(401);
  });
});

describe('hospital profile', () => {
  it('is public by name only, readable when signed in, and editable with admin.settings.manage', async () => {
    const before = await request(app).get('/hospital/public');
    expect(before.status).toBe(200);
    expect(Object.keys(bodyOf<object>(before))).toEqual(['name']);

    const bad = await request(app)
      .put('/hospital')
      .set(as(admin))
      .send({ name: 'Sunrise Hospital', gstin: '10ABC', email: 'nope' });
    expect((problemOf(bad).errors ?? []).map((e) => e.path).sort()).toEqual(['body.email', 'body.gstin']);

    const forbidden = await request(app)
      .put('/hospital')
      .set(as(accounts))
      .send({ name: 'Sunrise Hospital' });
    expect(forbidden.status).toBe(403);

    const ok = await request(app)
      .put('/hospital')
      .set(as(admin))
      .send({ name: 'Sunrise Hospital', address: 'Patna', gstin: '10aabcu9603r1zm' });
    expect(ok.status).toBe(200);
    expect(bodyOf<{ gstin: string; logoFileKey: null }>(ok)).toMatchObject({
      gstin: '10AABCU9603R1ZM',
      logoFileKey: null,
    });

    expect(bodyOf<{ name: string }>(await request(app).get('/hospital/public')).name).toBe(
      'Sunrise Hospital',
    );
    expect(bodyOf<{ address: string }>(await get('/hospital', receptionist)).address).toBe('Patna');
    expect(await prisma.auditLog.count({ where: { entity: 'masters_hospital_profile' } })).toBeGreaterThan(0);
  });
});
