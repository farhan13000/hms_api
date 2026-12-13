import { randomInt } from 'node:crypto';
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
import { addDays, dateIST, stringToDbDate } from '../../lib/time.js';
import { authRouter } from '../auth/routes.js';
import { ensureCashPayerType } from '../masters/seed.js';
import { ensureDefaultSeries } from '../numbering/service.js';
import { opdRouter } from '../opd/routes.js';
import { billingRouter } from './routes.js';
import { addCharge } from './service.js';

const router = Router();
router.use(authRouter);
router.use(opdRouter);
router.use(billingRouter);
const app = makeApp(router);

type Totals = {
  gross: number;
  discount: number;
  taxable: number;
  gst: number;
  roundOff: number;
  net: number;
  paid: number;
  refunded: number;
  due: number;
};
type Line = {
  id: string;
  chargeId: string | null;
  serviceId: string | null;
  qty: number;
  gross: number;
  lineDiscount: number;
  discount: number;
  gst: number;
  amount: number;
};
type Invoice = {
  id: string;
  invoiceNo: string | null;
  status: string;
  totals: Totals;
  lines: Line[];
  pendingDiscount: { id: string; basisPoints: number } | null;
  discount: { reason: string; approvedById: string | null } | null;
  creditNote: { creditNoteNo: string; amount: number } | null;
  payments: Payment[];
};
type Payment = { id: string; receiptNo: string; amount: number; refundable: number; mode: string };
type Refund = { id: string; refundNo: string | null; status: string; amount: number; mode: string };
type Charge = { id: string; status: string; rate: number; visitId: string | null; sourceModule: string };
type Shift = {
  id: string;
  status: string;
  expected: Record<string, number>;
  difference: number | null;
  paymentCount: number;
};

let cashier: LoggedIn;
let exec: LoggedIn;
let exec2: LoggedIn;
let accounts: LoggedIn;
let accounts2: LoggedIn;
let management: LoggedIn;
let reception: LoggedIn;
let cashierId: string;
let categoryId: string;
let departmentId: string;
let consult: { id: string }; // exempt service ₹300
let dressing: { id: string }; // ₹100.45 at 18 % GST
let costly: { id: string }; // ₹2,10,000 exempt (cash limit)
const as = (s: { accessToken: string }) => ({ Authorization: `Bearer ${s.accessToken}` });

const get = (path: string, who: LoggedIn = cashier) => request(app).get(path).set(as(who));
const post = (path: string, body: object = {}, who: LoggedIn = cashier, key = newId()) =>
  request(app).post(path).set(as(who)).set('Idempotency-Key', key).send(body);
const del = (path: string, who: LoggedIn = cashier) => request(app).delete(path).set(as(who));
const patch = (path: string, body: object, who: LoggedIn = cashier) =>
  request(app).patch(path).set(as(who)).send(body);
/** A PDF response as bytes. */
const getPdf = (path: string, who: LoggedIn = cashier) =>
  get(path, who)
    .buffer(true)
    .parse((r, done) => {
      const chunks: Buffer[] = [];
      r.on('data', (c: Buffer) => chunks.push(c));
      r.on('end', () => done(null, Buffer.concat(chunks)));
    });
function ok<T>(res: request.Response, status = 200): T {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return bodyOf<T>(res);
}
function fails(res: request.Response, status: number, code: string) {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  expect(problemOf(res).code).toBe(code);
}

const letters = (n: number) =>
  Array.from({ length: n }, () => String.fromCharCode(97 + randomInt(26))).join('');
async function newPatient(firstName = 'Bill') {
  const lastName = `Test${letters(8)}`;
  const row = await prisma.patientPatient.create({
    data: {
      uhid: `TEST/BIL/${newId()}`,
      firstName,
      lastName,
      searchName: `${firstName.toLowerCase()} ${lastName.toLowerCase()}`,
      gender: 'M',
      dateOfBirth: stringToDbDate('1980-01-15'),
      mobile: `9${String(randomInt(1e9)).padStart(9, '0')}`,
    },
  });
  return { id: row.id };
}
const service = (name: string, rate: bigint, gstRateBp = 0) =>
  prisma.mastersService.create({
    data: {
      code: `BIL${randomInt(1e9)}`,
      name,
      categoryId,
      rate,
      gstRateBp,
      hsnSac: gstRateBp ? '3005' : null,
    },
  });
/** An open charge written through the billing service, as another module would. */
async function charge(patientId: string, rate: number, ref = newId()) {
  const { charge } = await prisma.$transaction((tx) =>
    addCharge(
      tx,
      { patientId, description: 'Test charge', qty: 1, rate, sourceModule: 'TEST', sourceRef: ref },
      { actorId: cashierId },
    ),
  );
  return charge;
}
const draft = async (body: object, who: LoggedIn = cashier) =>
  ok<Invoice>(await post('/billing/invoices', body, who), 201);
const finalize = async (id: string, who: LoggedIn = cashier) =>
  ok<Invoice>(await post(`/billing/invoices/${id}/finalize`, {}, who));
/** A final bill for a new patient: one exempt service of ₹300 by default. */
async function finalBill(services = [{ serviceId: consult.id, qty: 1 }]) {
  const p = await newPatient();
  const inv = await draft({ patientId: p.id, services });
  return { patientId: p.id, ...(await finalize(inv.id)) };
}
const pay = (invoiceId: string, amount: number, mode = 'CASH', who = cashier, key = newId()) =>
  post(
    '/billing/payments',
    { invoiceId, mode, amount, ...(mode === 'CASH' ? {} : { reference: `REF${randomInt(1e6)}` }) },
    who,
    key,
  );
const suffix = (no: string | null) => Number(no!.split('/').at(-1));
const NUMBER = /^[A-Z][A-Z0-9-]*\/\d{2}-\d{2}\/\d+$/; // e.g. OP/26-27/0000001 (prefixes are settings)

beforeAll(async () => {
  await ensureAuthSeed();
  await prisma.$transaction(async (tx) => {
    await ensureDefaultSeries(tx);
    await ensureCashPayerType(tx);
  });
  // Billing defaults (other test files may change these settings)
  await prisma.setting.deleteMany({ where: { key: { startsWith: 'billing.' } } });
  const cat = await prisma.mastersServiceCategory.create({
    data: { code: `BIL${randomInt(1e9)}`, name: 'Billing test' },
  });
  categoryId = cat.id;
  const dep = await prisma.mastersDepartment.create({
    data: { code: `BIL${randomInt(1e9)}`, name: 'Billing test dept', type: 'CLINICAL' },
  });
  departmentId = dep.id;
  [consult, dressing, costly] = await Promise.all([
    service('Procedure', 30_000n),
    service('Dressing kit', 10_045n, 1800),
    service('Big procedure', 21_000_000n),
  ]);
  const cashierUser = await createTestUser({ roles: ['CASHIER'] });
  const execUser = await createTestUser({ roles: ['BILLING_EXECUTIVE'] });
  cashierId = cashierUser.id;
  [cashier, exec, exec2, accounts, accounts2, management, reception] = await Promise.all([
    loginAs(app, cashierUser),
    loginAs(app, execUser),
    createTestUser({ roles: ['BILLING_EXECUTIVE'] }).then((u) => loginAs(app, u)),
    createTestUser({ roles: ['ACCOUNTS'] }).then((u) => loginAs(app, u)),
    createTestUser({ roles: ['ACCOUNTS'] }).then((u) => loginAs(app, u)),
    createTestUser({ roles: ['MANAGEMENT'] }).then((u) => loginAs(app, u)),
    createTestUser({ roles: ['RECEPTIONIST'] }).then((u) => loginAs(app, u)),
  ]);
  ok(await post('/billing/shifts', { openingCash: 0 }, cashier), 201);
});
beforeEach(() => keepFresh(app, cashier, exec, exec2, accounts, accounts2, management, reception));
afterAll(async () => {
  await prisma.$disconnect();
});

describe('charges', () => {
  it('addCharge is idempotent on source module + reference (a retry never charges twice)', async () => {
    const p = await newPatient();
    const ref = newId();
    const first = await charge(p.id, 12_300, ref);
    const again = await prisma.$transaction((tx) =>
      addCharge(
        tx,
        { patientId: p.id, description: 'Retry', qty: 1, rate: 99_999, sourceModule: 'TEST', sourceRef: ref },
        { actorId: cashierId },
      ),
    );
    expect(again).toMatchObject({ created: false, charge: { id: first.id, rate: 12_300 } });
    expect(await prisma.billingCharge.count({ where: { sourceModule: 'TEST', sourceRef: ref } })).toBe(1);
    expect(
      await prisma.auditLog.count({
        where: { entity: 'billing_charge', entityId: first.id, action: 'duplicate_ignored' },
      }),
    ).toBe(1);
  });

  it('an OPD walk-in leaves the consultation fee as an open charge for the visit', async () => {
    const p = await newPatient();
    const doctor = await prisma.mastersDoctor.create({
      data: {
        code: `BIL${randomInt(1e9)}`,
        name: `Dr ${letters(6)}`,
        departmentId,
        consultationFee: 45_000n,
        followUpFee: 15_000n,
      },
    });
    const visit = ok<{ id: string }>(
      await post(
        '/opd/visits/walk-in',
        { patientId: p.id, doctorId: doctor.id, priorityFlags: [] },
        reception,
      ),
      201,
    );
    const { items } = ok<{ items: Charge[] }>(await get(`/billing/charges?patientId=${p.id}`));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ visitId: visit.id, rate: 45_000, status: 'OPEN', sourceModule: 'OPD' });
  });
});

describe('bills', () => {
  it('builds a draft from charges and services with GST per line and the total rounded to the rupee', async () => {
    const p = await newPatient();
    const c = await charge(p.id, 50_000);
    const inv = await draft({
      patientId: p.id,
      chargeIds: [c.id],
      services: [{ serviceId: dressing.id, qty: 1 }],
    });
    expect(inv).toMatchObject({ status: 'DRAFT', invoiceNo: null });
    // 50000 exempt + 10045 with 18 % GST (1808.1 → 1808) = 61853 → ₹619.00, round off +47
    expect(inv.totals).toMatchObject({ gross: 60_045, gst: 1_808, roundOff: 47, net: 61_900, due: 61_900 });
    expect((await prisma.billingCharge.findUniqueOrThrow({ where: { id: c.id } })).status).toBe('BILLED');

    // the same charge cannot go on a second bill
    fails(await post('/billing/invoices', { patientId: p.id, chargeIds: [c.id] }), 409, 'CHARGE_NOT_OPEN');
    // a charge of another patient neither
    const other = await newPatient();
    const theirs = await charge(other.id, 1_000);
    fails(
      await post('/billing/invoices', { patientId: p.id, chargeIds: [theirs.id] }),
      409,
      'CHARGE_NOT_OPEN',
    );
  });

  it('adds and removes lines while draft; a removed charge is open again; a final bill is frozen', async () => {
    const p = await newPatient();
    const c = await charge(p.id, 20_000);
    let inv = await draft({ patientId: p.id, services: [{ serviceId: consult.id, qty: 2 }] });
    inv = ok<Invoice>(await post(`/billing/invoices/${inv.id}/lines`, { chargeId: c.id }));
    expect(inv.totals.gross).toBe(80_000);
    const line = inv.lines.find((l) => l.chargeId === c.id)!;
    inv = ok<Invoice>(await del(`/billing/invoices/${inv.id}/lines/${line.id}`));
    expect(inv.totals.gross).toBe(60_000);
    expect((await prisma.billingCharge.findUniqueOrThrow({ where: { id: c.id } })).status).toBe('OPEN');

    const final = await finalize(inv.id);
    expect(final.invoiceNo).toMatch(NUMBER);
    fails(await post(`/billing/invoices/${inv.id}/lines`, { serviceId: consult.id }), 409, 'INVOICE_FINAL');
    fails(await del(`/billing/invoices/${inv.id}/lines/${final.lines[0]!.id}`), 409, 'INVOICE_FINAL');
    fails(await post(`/billing/invoices/${inv.id}/finalize`), 409, 'INVOICE_FINAL');
    // the database refuses too (trigger), whatever the code does
    await expect(
      prisma.billingInvoiceLine.update({ where: { id: final.lines[0]!.id }, data: { description: 'x' } }),
    ).rejects.toThrow();
  });

  it('refuses an empty bill at finalize and inactive services', async () => {
    const p = await newPatient();
    let inv = await draft({ patientId: p.id, services: [{ serviceId: consult.id, qty: 1 }] });
    inv = ok<Invoice>(await del(`/billing/invoices/${inv.id}/lines/${inv.lines[0]!.id}`));
    fails(await post(`/billing/invoices/${inv.id}/finalize`), 422, 'EMPTY_BILL');
    const old = await service('Old service', 1_000n);
    await prisma.mastersService.update({ where: { id: old.id }, data: { isActive: false } });
    fails(await post(`/billing/invoices/${inv.id}/lines`, { serviceId: old.id }), 422, 'SERVICE_INACTIVE');
  });

  it('gives gapless, consecutive bill numbers, also when finalized at the same moment', async () => {
    const drafts = await Promise.all(
      [1, 2, 3].map(async () => {
        const p = await newPatient();
        return draft({ patientId: p.id, services: [{ serviceId: consult.id, qty: 1 }] });
      }),
    );
    // a cancelled draft takes no number
    ok(await post(`/billing/invoices/${drafts[2]!.id}/cancel`, { reason: 'Patient left' }, exec));
    const finals = await Promise.all(drafts.slice(0, 2).map((d) => finalize(d.id)));
    const another = await finalBill();
    const numbers = [...finals.map((f) => suffix(f.invoiceNo)), suffix(another.invoiceNo)].sort(
      (a, b) => a - b,
    );
    expect(numbers[1]).toBe(numbers[0]! + 1);
    expect(numbers[2]).toBe(numbers[1]! + 1);
    expect(finals[0]!.invoiceNo!.length).toBeLessThanOrEqual(16);
  });
});

describe('discounts', () => {
  it('within the role limit applies at once; above it needs approval from another user with a high enough limit', async () => {
    const p = await newPatient();
    const inv = await draft({ patientId: p.id, services: [{ serviceId: consult.id, qty: 10 }] }); // ₹3,000

    // cashier: limit 0 and no billing.discount
    fails(
      await post(`/billing/invoices/${inv.id}/discount`, { amount: 1_000, reason: 'HARDSHIP' }),
      403,
      'APPROVAL_LIMIT',
    );

    // billing executive: 10 % applies (spread over the line)
    const ten = ok<Invoice>(
      await post(`/billing/invoices/${inv.id}/discount`, { amount: 30_000, reason: 'STAFF' }, exec),
    );
    expect(ten.totals).toMatchObject({ discount: 30_000, net: 270_000 });
    expect(ten.lines[0]!.discount).toBe(30_000);

    // 15 %: above the limit → 403, or a pending request with requestApproval
    fails(
      await post(`/billing/invoices/${inv.id}/discount`, { amount: 45_000, reason: 'HARDSHIP' }, exec),
      403,
      'APPROVAL_LIMIT',
    );
    const pending = ok<Invoice>(
      await post(
        `/billing/invoices/${inv.id}/discount`,
        { amount: 45_000, reason: 'HARDSHIP', note: 'Poor family', requestApproval: true },
        exec,
      ),
      202,
    );
    expect(pending.pendingDiscount).toMatchObject({ basisPoints: 1500 });
    const requestId = pending.pendingDiscount!.id;
    fails(await post(`/billing/invoices/${inv.id}/finalize`), 409, 'DISCOUNT_PENDING');
    fails(
      await post(`/billing/invoices/${inv.id}/lines`, { serviceId: consult.id }),
      409,
      'DISCOUNT_PENDING',
    );

    // never the requester; another executive's 10 % does not cover 15 %
    fails(
      await post(`/billing/discount-requests/${requestId}/decide`, { approve: true }, exec),
      403,
      'SAME_USER',
    );
    fails(
      await post(`/billing/discount-requests/${requestId}/decide`, { approve: true }, exec2),
      403,
      'APPROVAL_LIMIT',
    );
    // the cashier may not decide at all
    expect((await post(`/billing/discount-requests/${requestId}/decide`, { approve: true })).status).toBe(
      403,
    );

    const listed = ok<{ items: { id: string }[] }>(await get('/billing/discount-requests', accounts));
    expect(listed.items.map((r) => r.id)).toContain(requestId);
    ok(await post(`/billing/discount-requests/${requestId}/decide`, { approve: true, note: 'OK' }, accounts));
    const after = ok<Invoice>(await get(`/billing/invoices/${inv.id}`));
    expect(after.totals).toMatchObject({ discount: 45_000, net: 255_000 });
    expect(after.discount).toMatchObject({ reason: 'HARDSHIP' });
    expect(after.discount!.approvedById).not.toBeNull();
    fails(
      await post(`/billing/discount-requests/${requestId}/decide`, { approve: false }, management),
      409,
      'ALREADY_DECIDED',
    );

    // a line change removes the discount (it was approved for the old total)
    const changed = ok<Invoice>(await post(`/billing/invoices/${inv.id}/lines`, { serviceId: consult.id }));
    expect(changed.totals).toMatchObject({ discount: 0, gross: 330_000 });
    expect(changed.discount).toBeNull();
  });

  it('refuses a discount above the bill', async () => {
    const p = await newPatient();
    const inv = await draft({ patientId: p.id, services: [{ serviceId: consult.id, qty: 1 }] });
    fails(
      await post(`/billing/invoices/${inv.id}/discount`, { amount: 30_001, reason: 'VIP' }, exec),
      422,
      'DISCOUNT_EXCEEDS_TOTAL',
    );
  });
});

describe('line discounts', () => {
  it('discounts single lines and the bill together; the role limit counts both', async () => {
    const p = await newPatient();
    const inv = await draft({
      patientId: p.id,
      services: [
        { serviceId: consult.id, qty: 10 }, // ₹3,000 exempt
        { serviceId: dressing.id, qty: 1 }, // ₹100.45 + 18 %
      ],
    });
    const consultLine = inv.lines.find((l) => l.serviceId === consult.id)!;
    const dressingLine = inv.lines.find((l) => l.serviceId === dressing.id)!;
    const url = `/billing/invoices/${inv.id}/discount`;

    const lineOnly = ok<Invoice>(
      await post(
        url,
        { amount: 0, lines: [{ lineId: consultLine.id, amount: 20_000 }], reason: 'STAFF' },
        exec,
      ),
    );
    const c1 = lineOnly.lines.find((l) => l.id === consultLine.id)!;
    expect(c1).toMatchObject({ lineDiscount: 20_000, discount: 20_000, amount: 280_000 });
    expect(lineOnly.lines.find((l) => l.id === dressingLine.id)).toMatchObject({
      lineDiscount: 0,
      discount: 0,
    });
    expect(lineOnly.totals.discount).toBe(20_000);

    // ₹200 on the line + ₹100 on the bill: the bill share is spread over what is left of every line
    const both = ok<Invoice>(
      await post(
        url,
        { amount: 10_000, lines: [{ lineId: consultLine.id, amount: 20_000 }], reason: 'STAFF' },
        exec,
      ),
    );
    expect(both.totals.discount).toBe(30_000);
    expect(both.lines.reduce((a, l) => a + l.discount, 0)).toBe(30_000);
    const c2 = both.lines.find((l) => l.id === consultLine.id)!;
    expect(c2.lineDiscount).toBe(20_000);
    expect(c2.discount).toBeGreaterThan(20_000);
    expect(both.lines.find((l) => l.id === dressingLine.id)!.discount).toBeGreaterThan(0);

    // the same line twice counts as one total; a line that is not on the bill
    fails(
      await post(
        url,
        {
          amount: 0,
          lines: [
            { lineId: dressingLine.id, amount: 6_000 },
            { lineId: dressingLine.id, amount: 6_000 },
          ],
          reason: 'STAFF',
        },
        exec,
      ),
      422,
      'DISCOUNT_EXCEEDS_LINE',
    );
    fails(
      await post(url, { amount: 0, lines: [{ lineId: newId(), amount: 100 }], reason: 'STAFF' }, exec),
      422,
      'LINE_NOT_FOUND',
    );
    // bill share above what the lines leave
    fails(
      await post(
        url,
        { amount: 300_000, lines: [{ lineId: consultLine.id, amount: 20_000 }], reason: 'STAFF' },
        exec,
      ),
      422,
      'DISCOUNT_EXCEEDS_TOTAL',
    );

    // above 10 % in total → a request that keeps the line split, applied as asked when approved
    const pending = ok<Invoice>(
      await post(
        url,
        {
          amount: 15_000,
          lines: [{ lineId: consultLine.id, amount: 30_000 }],
          reason: 'HARDSHIP',
          requestApproval: true,
        },
        exec,
      ),
      202,
    );
    const requests = ok<{ items: { id: string; amount: number; billAmount: number; lines: unknown[] }[] }>(
      await get('/billing/discount-requests', accounts),
    );
    expect(requests.items.find((r) => r.id === pending.pendingDiscount!.id)).toMatchObject({
      amount: 45_000,
      billAmount: 15_000,
      lines: [{ lineId: consultLine.id, amount: 30_000 }],
    });
    ok(
      await post(
        `/billing/discount-requests/${pending.pendingDiscount!.id}/decide`,
        { approve: true },
        accounts,
      ),
    );
    const approved = ok<Invoice>(await get(`/billing/invoices/${inv.id}`));
    expect(approved.totals.discount).toBe(45_000);
    expect(approved.lines.find((l) => l.id === consultLine.id)!.lineDiscount).toBe(30_000);

    // all zero removes it
    const none = ok<Invoice>(await post(url, { amount: 0, reason: 'STAFF' }, exec));
    expect(none.totals.discount).toBe(0);
    expect(none.lines.every((l) => l.lineDiscount === 0 && l.discount === 0)).toBe(true);
  });

  it('changes the qty of a rate-list line while draft (dropping any discount); charge lines keep theirs', async () => {
    const p = await newPatient();
    const c = await charge(p.id, 50_000);
    const inv = await draft({
      patientId: p.id,
      chargeIds: [c.id],
      services: [{ serviceId: dressing.id, qty: 1 }],
    });
    const dressingLine = inv.lines.find((l) => l.serviceId === dressing.id)!;
    const chargeLine = inv.lines.find((l) => l.chargeId === c.id)!;
    ok(await post(`/billing/invoices/${inv.id}/discount`, { amount: 5_000, reason: 'STAFF' }, exec));

    const three = ok<Invoice>(
      await patch(`/billing/invoices/${inv.id}/lines/${dressingLine.id}`, { qty: 3 }),
    );
    const line = three.lines.find((l) => l.id === dressingLine.id)!;
    expect(line).toMatchObject({ qty: 3, gross: 30_135, discount: 0 });
    expect(line.gst).toBe(5_424); // 18 % of ₹301.35, half-up
    expect(three.totals.discount).toBe(0);
    expect(three.discount).toBeNull();

    fails(
      await patch(`/billing/invoices/${inv.id}/lines/${chargeLine.id}`, { qty: 2 }),
      422,
      'LINE_QTY_FIXED',
    );
    fails(await patch(`/billing/invoices/${inv.id}/lines/${newId()}`, { qty: 2 }), 404, 'LINE_NOT_FOUND');
    expect((await patch(`/billing/invoices/${inv.id}/lines/${dressingLine.id}`, { qty: 0 })).status).toBe(
      422,
    );
    expect(
      (await patch(`/billing/invoices/${inv.id}/lines/${dressingLine.id}`, { qty: 2 }, reception)).status,
    ).toBe(403);

    await finalize(inv.id);
    fails(
      await patch(`/billing/invoices/${inv.id}/lines/${dressingLine.id}`, { qty: 2 }),
      409,
      'INVOICE_FINAL',
    );
  });
});

describe('bills list, audit trail and cashiers', () => {
  it('filters bills by date, payment mode and cashier', async () => {
    const a = await finalBill();
    ok(await pay(a.id, 30_000, 'UPI'), 201);
    const b = await finalBill();
    ok(await pay(b.id, 30_000, 'CASH'), 201);
    const list = async (q: string) =>
      ok<{ items: { id: string }[] }>(await get(`/billing/invoices?limit=200&${q}`)).items.map((i) => i.id);

    const today = dateIST();
    const upi = await list(`mode=UPI&from=${today}&to=${today}`);
    expect(upi).toContain(a.id);
    expect(upi).not.toContain(b.id);
    expect(await list(`patientId=${b.patientId}&mode=CASH`)).toEqual([b.id]);
    expect(await list(`patientId=${b.patientId}&cashierId=${cashierId}`)).toEqual([b.id]);
    expect(await list(`patientId=${b.patientId}&cashierId=${newId()}`)).toEqual([]);
    expect(await list(`patientId=${b.patientId}&from=${addDays(today, 1)}`)).toEqual([]);
    expect(await list(`patientId=${b.patientId}&to=${addDays(today, -1)}`)).toEqual([]);
    expect((await get(`/billing/invoices?from=${today}&to=${addDays(today, -1)}`)).status).toBe(422);
  });

  it('shows who did what to a bill, oldest first, with names', async () => {
    const p = await newPatient();
    const c = await charge(p.id, 30_000);
    const inv = await draft({ patientId: p.id, chargeIds: [c.id] });
    ok(await post(`/billing/invoices/${inv.id}/discount`, { amount: 1_000, reason: 'STAFF' }, exec));
    await finalize(inv.id);
    ok(await pay(inv.id, 29_000), 201);

    const trail = ok<{
      items: { action: string; entity: string; actor: { id: string; name: string } | null; at: string }[];
    }>(await get(`/billing/invoices/${inv.id}/audit`, reception));
    const steps = trail.items.map((r) => `${r.entity}:${r.action}`);
    expect(steps).toEqual(
      expect.arrayContaining([
        'billing_invoice:create',
        'billing_invoice:discount',
        'billing_invoice:finalize',
        'billing_payment:create',
      ]),
    );
    expect(steps.indexOf('billing_invoice:create')).toBeLessThan(steps.indexOf('billing_payment:create'));
    expect([...trail.items].map((r) => r.at)).toEqual(trail.items.map((r) => r.at).sort());
    const created = trail.items.find((r) => r.action === 'create' && r.entity === 'billing_invoice')!;
    expect(created.actor).toEqual({ id: cashierId, name: 'Test User' });
    fails(await get(`/billing/invoices/${newId()}/audit`), 404, 'INVOICE_NOT_FOUND');
  });

  it('lists users who have had a cashier shift', async () => {
    const res = ok<{ items: { id: string; name: string }[] }>(await get('/billing/cashiers', reception));
    expect(res.items).toContainEqual({ id: cashierId, name: 'Test User' });
  });
});

describe('payments', () => {
  it('takes partial payments on final bills only, never more than due, with consecutive receipts', async () => {
    const p = await newPatient();
    const d = await draft({ patientId: p.id, services: [{ serviceId: consult.id, qty: 1 }] });
    fails(await pay(d.id, 10_000), 409, 'INVOICE_NOT_FINAL');
    await finalize(d.id);
    const first = ok<Payment>(await pay(d.id, 10_000), 201);
    const second = ok<Payment>(await pay(d.id, 15_000, 'UPI'), 201);
    expect(first.receiptNo).toMatch(NUMBER);
    expect(suffix(second.receiptNo)).toBe(suffix(first.receiptNo) + 1);
    fails(await pay(d.id, 5_001), 422, 'PAYMENT_EXCEEDS_DUE');
    ok(await pay(d.id, 5_000, 'CARD'), 201);
    const inv = ok<Invoice>(await get(`/billing/invoices/${d.id}`));
    expect(inv.totals).toMatchObject({ paid: 30_000, due: 0 });
    // UPI / card / cheque need a reference
    const noRef = await post('/billing/payments', { invoiceId: d.id, mode: 'UPI', amount: 1 });
    expect(noRef.status).toBe(422);
  });

  it('the same Idempotency-Key twice gives one payment (double click)', async () => {
    const bill = await finalBill();
    const key = newId();
    const a = ok<Payment>(await pay(bill.id, 30_000, 'CASH', cashier, key), 201);
    const b = await pay(bill.id, 30_000, 'CASH', cashier, key);
    expect(b.status).toBe(201);
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect(bodyOf<Payment>(b).receiptNo).toBe(a.receiptNo);
    expect(await prisma.billingPayment.count({ where: { invoiceId: bill.id } })).toBe(1);
  });

  it('needs an open shift', async () => {
    const bill = await finalBill();
    const noShift = await loginAs(app, await createTestUser({ roles: ['CASHIER'] }));
    fails(await pay(bill.id, 1_000, 'CASH', noShift), 409, 'SHIFT_NOT_OPEN');
  });

  it('blocks cash of ₹2 lakh or more per bill and per patient per day (269ST)', async () => {
    const bill = await finalBill([{ serviceId: costly.id, qty: 1 }]); // ₹2,10,000
    fails(await pay(bill.id, 21_000_000), 422, 'CASH_LIMIT_269ST');
    ok(await pay(bill.id, 19_999_900), 201); // ₹1,99,999 cash is fine
    fails(await pay(bill.id, 100), 422, 'CASH_LIMIT_269ST');
    ok(await pay(bill.id, 1_000_100, 'UPI'), 201); // the rest by UPI
    // another bill of the same patient on the same day: still over the day's cash
    const d = await draft({ patientId: bill.patientId, services: [{ serviceId: consult.id, qty: 1 }] });
    await finalize(d.id);
    fails(await pay(d.id, 100), 422, 'CASH_LIMIT_269ST');
  });
});

describe('refunds and cancel', () => {
  it('two people: one asks, another approves, a cashier pays out; never more than paid', async () => {
    const bill = await finalBill([{ serviceId: consult.id, qty: 2 }]); // ₹600
    const payment = ok<Payment>(await pay(bill.id, 60_000), 201);
    // the cashier may not ask for refunds
    expect(
      (await post('/billing/refunds', { paymentId: payment.id, amount: 100, reason: 'Test' })).status,
    ).toBe(403);
    fails(
      await post(
        '/billing/refunds',
        { paymentId: payment.id, amount: 60_001, reason: 'Service not given' },
        accounts,
      ),
      422,
      'REFUND_EXCEEDS_PAID',
    );
    const r = ok<Refund>(
      await post(
        '/billing/refunds',
        { paymentId: payment.id, amount: 40_000, reason: 'Service not given' },
        accounts,
      ),
      201,
    );
    expect(r).toMatchObject({ status: 'REQUESTED', mode: 'CASH', refundNo: null });
    // what is asked for already counts: only ₹200 is left
    fails(
      await post('/billing/refunds', { paymentId: payment.id, amount: 20_001, reason: 'Again' }, accounts2),
      422,
      'REFUND_EXCEEDS_PAID',
    );
    fails(await post(`/billing/refunds/${r.id}/pay`), 409, 'INVALID_STATUS');
    fails(await post(`/billing/refunds/${r.id}/decide`, { approve: true }, accounts), 403, 'SAME_USER');
    ok(await post(`/billing/refunds/${r.id}/decide`, { approve: true }, accounts2));
    const paid = ok<Refund>(await post(`/billing/refunds/${r.id}/pay`, {}));
    expect(paid.status).toBe('PAID');
    expect(paid.refundNo).toMatch(NUMBER);
    const inv = ok<Invoice>(await get(`/billing/invoices/${bill.id}`));
    expect(inv.totals).toMatchObject({ paid: 60_000, refunded: 40_000 });
    expect(inv.payments[0]!.refundable).toBe(20_000);

    // a rejected request frees its amount
    const r2 = ok<Refund>(
      await post('/billing/refunds', { paymentId: payment.id, amount: 20_000, reason: 'Rest' }, accounts),
      201,
    );
    ok(await post(`/billing/refunds/${r2.id}/decide`, { approve: false, note: 'No' }, accounts2));
    ok(
      await post('/billing/refunds', { paymentId: payment.id, amount: 20_000, reason: 'Rest' }, accounts2),
      201,
    );
  });

  it('a final bill cancels only when every payment is refunded, with a credit note; charges reopen', async () => {
    const p = await newPatient();
    const c = await charge(p.id, 30_000);
    const d = await draft({ patientId: p.id, chargeIds: [c.id] });
    const bill = await finalize(d.id);
    const payment = ok<Payment>(await pay(bill.id, 30_000), 201);

    // the cashier has no billing.cancel
    expect((await post(`/billing/invoices/${bill.id}/cancel`, { reason: 'Wrong patient' })).status).toBe(403);
    fails(
      await post(`/billing/invoices/${bill.id}/cancel`, { reason: 'Wrong patient' }, exec),
      409,
      'UNREFUNDED_PAYMENTS',
    );
    const r = ok<Refund>(
      await post(
        '/billing/refunds',
        { paymentId: payment.id, amount: 30_000, reason: 'Wrong patient' },
        accounts,
      ),
      201,
    );
    fails(
      await post(`/billing/invoices/${bill.id}/cancel`, { reason: 'Wrong patient' }, exec),
      409,
      'REFUND_IN_PROGRESS',
    );
    ok(await post(`/billing/refunds/${r.id}/decide`, { approve: true }, accounts2));
    ok(await post(`/billing/refunds/${r.id}/pay`, {}));

    const cancelled = ok<Invoice>(
      await post(`/billing/invoices/${bill.id}/cancel`, { reason: 'Wrong patient' }, exec),
    );
    expect(cancelled.status).toBe('CANCELLED');
    expect(cancelled.invoiceNo).toBe(bill.invoiceNo); // the number stays: never reused
    expect(cancelled.creditNote).toMatchObject({ amount: 30_000 });
    expect(cancelled.creditNote!.creditNoteNo).toMatch(NUMBER);
    expect((await prisma.billingCharge.findUniqueOrThrow({ where: { id: c.id } })).status).toBe('OPEN');
    fails(
      await post(`/billing/invoices/${bill.id}/cancel`, { reason: 'Again' }, exec),
      409,
      'INVALID_STATUS',
    );
    fails(await pay(bill.id, 100), 409, 'INVOICE_NOT_FINAL');
    // the reopened charge goes on a new bill
    ok(await post('/billing/invoices', { patientId: p.id, chargeIds: [c.id] }), 201);
  });
});

describe('cashier shifts', () => {
  it('expected = opening cash + payments - cash refunds; a difference needs a reason and another user’s approval', async () => {
    const user = await createTestUser({ roles: ['CASHIER', 'ACCOUNTS'] });
    const me = await loginAs(app, user);
    ok<Shift>(await post('/billing/shifts', { openingCash: 50_000 }, me), 201);
    fails(await post('/billing/shifts', { openingCash: 0 }, me), 409, 'SHIFT_ALREADY_OPEN');

    const bill = await finalBill([{ serviceId: consult.id, qty: 3 }]); // ₹900
    const cash = ok<Payment>(await pay(bill.id, 60_000, 'CASH', me), 201);
    ok(await pay(bill.id, 30_000, 'UPI', me), 201);
    const r = ok<Refund>(
      await post('/billing/refunds', { paymentId: cash.id, amount: 10_000, reason: 'Excess' }, me),
      201,
    );
    ok(await post(`/billing/refunds/${r.id}/decide`, { approve: true }, accounts));
    ok(await post(`/billing/refunds/${r.id}/pay`, {}, me));

    const { shift } = ok<{ shift: Shift }>(await get('/billing/shifts/current', me));
    expect(shift.expected).toEqual({ CASH: 100_000, UPI: 30_000, CARD: 0, CHEQUE: 0 });
    expect(shift.paymentCount).toBe(2);

    const counted = { CASH: 99_000, UPI: 30_000, CARD: 0, CHEQUE: 0 };
    fails(await post('/billing/shifts/current/close', { counted }, me), 422, 'DIFFERENCE_REASON_REQUIRED');
    const closed = ok<Shift>(
      await post('/billing/shifts/current/close', { counted, reason: 'Change given twice' }, me),
    );
    expect(closed).toMatchObject({ status: 'PENDING_APPROVAL', difference: -1_000 });
    // after close: no payments on this shift
    fails(await pay(bill.id, 100, 'CASH', me), 409, 'SHIFT_NOT_OPEN');

    fails(await post(`/billing/shifts/${closed.id}/approve`, {}, me), 403, 'SAME_USER');
    const list = ok<{ items: Shift[] }>(await get('/billing/shifts', accounts));
    expect(list.items.map((s) => s.id)).toContain(closed.id);
    const approved = ok<Shift>(
      await post(`/billing/shifts/${closed.id}/approve`, { note: 'Checked' }, accounts),
    );
    expect(approved.status).toBe('CLOSED');
    fails(await post(`/billing/shifts/${closed.id}/approve`, {}, accounts2), 409, 'INVALID_STATUS');
  });

  it('closes straight away when the counted amounts match', async () => {
    const me = await loginAs(app, await createTestUser({ roles: ['CASHIER'] }));
    ok(await post('/billing/shifts', { openingCash: 20_000 }, me), 201);
    const closed = ok<Shift>(
      await post(
        '/billing/shifts/current/close',
        { counted: { CASH: 20_000, UPI: 0, CARD: 0, CHEQUE: 0 } },
        me,
      ),
    );
    expect(closed).toMatchObject({ status: 'CLOSED', difference: 0 });
    expect(ok<{ shift: Shift | null }>(await get('/billing/shifts/current', me)).shift).toBeNull();
  });
});

describe('PDFs', () => {
  it('prints the bill (A4) with a Hindi name in Devanagari, and receipts on every paper size', async () => {
    const p = await newPatient('रमेश');
    const d = await draft({
      patientId: p.id,
      services: [
        { serviceId: consult.id, qty: 1 },
        { serviceId: dressing.id, qty: 2 },
      ],
    });
    fails(await get(`/billing/invoices/${d.id}/pdf`), 409, 'INVOICE_NOT_FINAL');
    await finalize(d.id);
    const pdf = await getPdf(`/billing/invoices/${d.id}/pdf`);
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toContain('application/pdf');
    const body = (pdf.body as Buffer).toString('latin1');
    expect(body.startsWith('%PDF')).toBe(true);
    expect(body).toContain('NotoSansDevanagari'); // the Hindi name used the Devanagari font
    expect(body).toContain('NotoSans-');

    const payment = ok<Payment>(await pay(d.id, 10_000), 201);
    for (const size of ['THERMAL_80MM', 'A5', 'A4']) {
      await prisma.setting.upsert({
        where: { key: 'billing.receiptPaperSize' },
        create: { key: 'billing.receiptPaperSize', value: size },
        update: { value: size },
      });
      const receipt = await getPdf(`/billing/payments/${payment.id}/receipt`);
      expect(receipt.status).toBe(200);
      expect((receipt.body as Buffer).subarray(0, 4).toString()).toBe('%PDF');
    }
    await prisma.setting.deleteMany({ where: { key: 'billing.receiptPaperSize' } });
  });
});

describe('permissions', () => {
  it('needs billing permissions', async () => {
    const p = await newPatient();
    const body = { patientId: p.id, services: [{ serviceId: consult.id, qty: 1 }] };
    expect((await post('/billing/invoices', body, reception)).status).toBe(403); // view only
    expect((await get('/billing/shifts', cashier)).status).toBe(403); // shift approval list
    expect((await get('/billing/discount-requests', cashier)).status).toBe(403);
    expect((await post('/billing/shifts', { openingCash: 0 }, accounts)).status).toBe(403); // not a cashier
  });
});
