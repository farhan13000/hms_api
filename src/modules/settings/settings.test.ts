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
import { prisma } from '../../lib/prisma.js';
import { authRouter } from '../auth/routes.js';
import { settingsRouter } from './routes.js';
import { getAppSetting } from './service.js';

const router = Router();
router.use(authRouter);
router.use(settingsRouter);
const app = makeApp(router);

type Setting = { key: string; value: unknown; default: unknown; isDefault: boolean; description: string };
let admin: LoggedIn;
let accounts: LoggedIn;
const as = (s: { accessToken: string }) => ({ Authorization: `Bearer ${s.accessToken}` });
const put = (key: string, value: unknown, who = admin) =>
  request(app).put(`/settings/${key}`).set(as(who)).send({ value });

beforeAll(async () => {
  await ensureAuthSeed();
  admin = await loginAs(app, await createTestUser({ roles: ['ADMIN'] }));
  accounts = await loginAs(app, await createTestUser({ roles: ['ACCOUNTS'] }));
});
// Slow Neon runs can outlast the 15-minute access token (see keepFresh).
beforeEach(() => keepFresh(app, admin, accounts));
afterAll(async () => {
  await prisma.$disconnect();
});

describe('settings API', () => {
  it('lists every known setting with its default', async () => {
    const res = await request(app).get('/settings').set(as(admin));
    expect(res.status).toBe(200);
    const byKey = new Map(bodyOf<Setting[]>(res).map((s) => [s.key, s]));
    expect(byKey.get('billing.cashPaymentLimitPaise')).toMatchObject({ default: 19999900 });
    expect(byKey.get('opd.tokenFormat')?.default).toEqual({ prefix: 'T', padding: 3 });
    expect(byKey.get('pharmacy.nearExpiryDays')?.description).toBeTruthy();
  });

  it('updates a value (audited) and the service reads it back', async () => {
    const res = await put('pharmacy.nearExpiryDays', 60);
    expect(res.status).toBe(200);
    expect(bodyOf<Setting>(res)).toMatchObject({ value: 60, isDefault: false });
    expect(await getAppSetting('pharmacy.nearExpiryDays')).toBe(60);
    expect(
      await prisma.auditLog.count({ where: { entity: 'setting', entityId: 'pharmacy.nearExpiryDays' } }),
    ).toBe(1);
  });

  it('validates the value against the setting (422 with paths under body.value)', async () => {
    const time = await put('opd.tokenResetTime', '25:00');
    expect([time.status, problemOf(time).code]).toEqual([422, 'VALIDATION_FAILED']);

    const fmt = await put('opd.tokenFormat', { prefix: 'tok en', padding: 9 });
    expect((problemOf(fmt).errors ?? []).map((e) => e.path).sort()).toEqual([
      'body.value.padding',
      'body.value.prefix',
    ]);

    const money = await put('billing.cashPaymentLimitPaise', 1999.5);
    expect(money.status).toBe(422);

    const role = await put('billing.discountLimitBp', { CASHIER: 0, WIZARD: 500 });
    expect(role.status).toBe(422);
    const bp = await put('billing.discountLimitBp', { CASHIER: 20000 });
    expect(bp.status).toBe(422);
    expect((await put('billing.discountLimitBp', { CASHIER: 500, MANAGEMENT: 10000 })).status).toBe(200);

    const paper = await put('billing.receiptPaperSize', 'LETTER');
    expect(paper.status).toBe(422);
  });

  it('404 for an unknown key, 403 without admin.settings.manage', async () => {
    const unknown = await put('billing.nope', 1);
    expect([unknown.status, problemOf(unknown).code]).toEqual([404, 'SETTING_NOT_FOUND']);
    expect((await put('pharmacy.nearExpiryDays', 30, accounts)).status).toBe(403);
    expect((await request(app).get('/settings').set(as(accounts))).status).toBe(403);
  });
});
