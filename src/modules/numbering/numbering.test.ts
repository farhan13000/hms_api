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
import { next } from '../../lib/numbering.js';
import { prisma } from '../../lib/prisma.js';
import { financialYear } from '../../lib/time.js';
import { authRouter } from '../auth/routes.js';
import { DOC_TYPE_KEYS } from './catalog.js';
import { numberingRouter } from './routes.js';
import { ensureDefaultSeries } from './service.js';

const router = Router();
router.use(authRouter);
router.use(numberingRouter);
const app = makeApp(router);

type Format = {
  docType: string;
  fy: string;
  prefix: string;
  padding: number;
  nextValue: number;
  preview: string;
};
let admin: LoggedIn;
let accounts: LoggedIn;
const as = (s: { accessToken: string }) => ({ Authorization: `Bearer ${s.accessToken}` });
const fy = financialYear(new Date()).label;
/** bills print the short year: "26-27" */
const shortFy = fy.slice(2);

beforeAll(async () => {
  await ensureAuthSeed();
  await prisma.$transaction((tx) => ensureDefaultSeries(tx));
  admin = await loginAs(app, await createTestUser({ roles: ['ADMIN'] }));
  accounts = await loginAs(app, await createTestUser({ roles: ['ACCOUNTS'] }));
});
// Slow Neon runs can outlast the 15-minute access token (see keepFresh).
beforeEach(() => keepFresh(app, admin, accounts));
afterAll(async () => {
  await prisma.$disconnect();
});

describe('numbering formats API', () => {
  it('lists every document type with a preview of the next number', async () => {
    const res = await request(app).get('/numbering-formats').set(as(admin));
    expect(res.status).toBe(200);
    const list = bodyOf<Format[]>(res);
    expect(list.map((f) => f.docType)).toEqual([...DOC_TYPE_KEYS]);
    const receipt = list.find((f) => f.docType === 'RECEIPT')!;
    expect(receipt).toMatchObject({ fy, prefix: 'RC', padding: 7, shortFy: true });
    expect(receipt.preview).toBe(`RC/${shortFy}/${String(receipt.nextValue).padStart(7, '0')}`);
    const uhid = list.find((f) => f.docType === 'UHID')!;
    expect(uhid).toMatchObject({ prefix: 'UHID', padding: 6, shortFy: false });
  });

  it('changes prefix and padding without moving the count back (audited)', async () => {
    await prisma.$transaction((tx) => next(tx, 'REFUND'));
    await prisma.$transaction((tx) => next(tx, 'REFUND'));
    const before = bodyOf<Format[]>(await request(app).get('/numbering-formats').set(as(admin))).find(
      (f) => f.docType === 'REFUND',
    )!;

    const res = await request(app)
      .put('/numbering-formats/REFUND')
      .set(as(admin))
      .send({ prefix: 'cn', padding: 4 });
    expect(res.status).toBe(200);
    const after = bodyOf<Format>(res);
    expect(after).toMatchObject({ prefix: 'CN', padding: 4, nextValue: before.nextValue });
    expect(after.preview).toBe(`CN/${shortFy}/${String(before.nextValue).padStart(4, '0')}`);

    // The next real number uses the new format and continues the count.
    expect(await prisma.$transaction((tx) => next(tx, 'REFUND'))).toBe(after.preview);
    expect(await prisma.auditLog.count({ where: { entity: 'number_format', entityId: 'REFUND' } })).toBe(1);
  });

  it('validates prefix, padding and the document type; needs admin.settings.manage', async () => {
    const bad = await request(app)
      .put('/numbering-formats/INVOICE')
      .set(as(admin))
      .send({ prefix: '1/X', padding: 2 });
    expect((problemOf(bad).errors ?? []).map((e) => e.path).sort()).toEqual(['body.padding', 'body.prefix']);
    const type = await request(app)
      .put('/numbering-formats/PAYSLIP')
      .set(as(admin))
      .send({ prefix: 'PS', padding: 6 });
    expect(type.status).toBe(422);
    expect((await request(app).get('/numbering-formats').set(as(accounts))).status).toBe(403);
  });

  it('keeps bill and credit-note numbers within the 16 characters GST allows', async () => {
    const long = await request(app)
      .put('/numbering-formats/INVOICE')
      .set(as(admin))
      .send({ prefix: 'OPBILL', padding: 7 }); // OPBILL/26-27/0000001 = 20 characters
    expect(long.status).toBe(422);
    expect(problemOf(long).code).toBe('NUMBER_TOO_LONG');
    const ok = await request(app)
      .put('/numbering-formats/INVOICE')
      .set(as(admin))
      .send({ prefix: 'OP', padding: 7 });
    expect(ok.status).toBe(200);
  });
});
