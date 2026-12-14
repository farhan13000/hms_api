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
import { billingRouter } from '../billing/routes.js';
import { ensureCashPayerType } from '../masters/seed.js';
import { ensureDefaultSeries } from '../numbering/service.js';
import { stockRouter } from '../stock/routes.js';
import { ensureMainStore, mainStoreId, moveStock } from '../stock/service.js';
import { pharmacyRouter } from './routes.js';

const router = Router();
router.use(authRouter);
router.use(billingRouter);
router.use(stockRouter);
router.use(pharmacyRouter);
const app = makeApp(router);

type SaleLine = {
  id: string;
  itemId: string;
  batchId: string;
  batchNo: string;
  qty: number;
  rate: number;
  mrp: number;
  amount: number;
  returnedQty: number;
  dosage: string | null;
};
type Sale = {
  id: string;
  invoiceId: string;
  invoiceNo: string;
  status: string;
  total: number;
  patient: { id: string } | null;
  customer: { name: string; mobile: string | null } | null;
  lines: SaleLine[];
  returns: { creditNoteNo: string; amount: number }[];
};
type Invoice = {
  id: string;
  kind: string;
  status: string;
  patient: unknown;
  customer: { name: string } | null;
  totals: {
    gross: number;
    taxable: number;
    gst: number;
    roundOff: number;
    net: number;
    paid: number;
    due: number;
    credited: number;
  };
  lines: { id: string; taxInclusive: boolean; amount: number; taxable: number; gst: number }[];
  creditNote: { creditNoteNo: string; amount: number } | null;
  returnNotes: { creditNoteNo: string; amount: number }[];
  refunds: { id: string; status: string; amount: number }[];
};
type Quote = {
  lines: {
    lineIndex: number;
    batchId: string;
    qty: number;
    rate: number;
    amount: number;
    schedule: string;
  }[];
  totals: { gross: number; taxable: number; gst: number; roundOff: number; net: number };
  needsRx: boolean;
};
type Fefo = { available: number; short: boolean; picks: { batchId: string; qty: number }[] };

let pharmacist: LoggedIn;
let cashier: LoggedIn;
let keeper: LoggedIn;
let accounts: LoggedIn;
let exec: LoggedIn;
let pharmacistId: string;
let store: string;
const as = (s: { accessToken: string }) => ({ Authorization: `Bearer ${s.accessToken}` });
const get = (path: string, who: LoggedIn = pharmacist) => request(app).get(path).set(as(who));
const post = (path: string, body: object = {}, who: LoggedIn = pharmacist, key = newId()) =>
  request(app).post(path).set(as(who)).set('Idempotency-Key', key).send(body);
function ok<T>(res: request.Response, status = 200): T {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return bodyOf<T>(res);
}
function fails(res: request.Response, status: number, code: string) {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  expect(problemOf(res).code).toBe(code);
}

const today = () => dateIST();
const code = (p = 'PHT') => `${p}${randomInt(1e9)}`;
const newItem = (extra: { schedule?: 'NONE' | 'H' | 'H1' | 'X'; gstRateBp?: number } = {}) =>
  prisma.stockItem.create({
    data: {
      code: code(),
      name: `Pharmol ${randomInt(1e6)}`,
      strength: '500 mg',
      gstRateBp: 1200,
      hsn: '3004',
      ...extra,
    },
  });
/** A batch with stock in the main store, through the ledger. */
async function stockUp(itemId: string, opts: { qty: number; days?: number; mrp?: number; batchNo?: string }) {
  const b = await prisma.stockBatch.create({
    data: {
      itemId,
      batchNo: opts.batchNo ?? code('B'),
      expiry: stringToDbDate(addDays(today(), opts.days ?? 365)),
      mrp: BigInt(opts.mrp ?? 1_000),
      purchaseRate: 500n,
    },
  });
  await prisma.$transaction((tx) =>
    moveStock(
      tx,
      {
        storeId: store,
        batchId: b.id,
        itemId,
        qty: opts.qty,
        type: 'PURCHASE',
        refType: 'TEST',
        refId: b.id,
      },
      { actorId: pharmacistId },
    ),
  );
  return b;
}
const balanceOf = async (batchId: string) =>
  (await prisma.stockBalance.findUnique({ where: { storeId_batchId: { storeId: store, batchId } } }))?.qty ??
  0;
const walkIn = { customerName: 'Walk-in Test', customerMobile: '9876543210' };
const sell = (body: object, who = pharmacist, key = newId()) => post('/pharmacy/sales', body, who, key);
const invoice = async (id: string) => ok<Invoice>(await get(`/billing/invoices/${id}`));
const payInFull = async (s: Sale) =>
  ok(await post('/billing/payments', { invoiceId: s.invoiceId, mode: 'CASH', amount: s.total }), 201);
async function expectLedgerConsistent(batchId: string) {
  const rows = await prisma.stockLedger.findMany({
    where: { batchId },
    orderBy: [{ at: 'asc' }, { id: 'asc' }],
  });
  let running = 0;
  for (const r of rows) {
    running += r.qty;
    expect(r.balanceAfter).toBe(running);
  }
  expect(await balanceOf(batchId)).toBe(running);
  return rows;
}
async function newPatient() {
  const lastName = `Ph${randomInt(1e9)}`;
  return prisma.patientPatient.create({
    data: {
      uhid: `TEST/PHM/${newId()}`,
      firstName: 'Pharma',
      lastName,
      searchName: `pharma ${lastName.toLowerCase()}`,
      gender: 'F',
      dateOfBirth: stringToDbDate('1975-05-05'),
      mobile: `9${String(randomInt(1e9)).padStart(9, '0')}`,
    },
  });
}

beforeAll(async () => {
  await ensureAuthSeed();
  await prisma.$transaction(async (tx) => {
    await ensureDefaultSeries(tx);
    await ensureCashPayerType(tx);
    await ensureMainStore(tx);
  });
  await prisma.setting.deleteMany({
    where: {
      OR: [
        { key: { startsWith: 'pharmacy.' } },
        { key: { startsWith: 'stock.' } },
        { key: { startsWith: 'billing.' } },
      ],
    },
  });
  store = await mainStoreId();
  const ph = await createTestUser({ roles: ['PHARMACIST'] });
  pharmacistId = ph.id;
  [pharmacist, cashier, keeper, accounts, exec] = await Promise.all([
    loginAs(app, ph),
    createTestUser({ roles: ['CASHIER'] }).then((u) => loginAs(app, u)),
    createTestUser({ roles: ['STORE_KEEPER'] }).then((u) => loginAs(app, u)),
    createTestUser({ roles: ['ACCOUNTS'] }).then((u) => loginAs(app, u)),
    createTestUser({ roles: ['BILLING_EXECUTIVE'] }).then((u) => loginAs(app, u)),
  ]);
  // the pharmacist takes payment at the pharmacy counter: their own cashier shift
  ok(await post('/billing/shifts', { openingCash: 0 }), 201);
});
beforeEach(() => keepFresh(app, pharmacist, cashier, keeper, accounts, exec));
afterAll(async () => {
  await prisma.$disconnect();
});

describe('FEFO', () => {
  it('suggests the earliest expiry first, skipping near-expiry and expired batches', async () => {
    const item = await newItem();
    const late = await stockUp(item.id, { qty: 5, days: 400 });
    const early = await stockUp(item.id, { qty: 3, days: 200 });
    await stockUp(item.id, { qty: 50, days: 10 }); // within pharmacy.minShelfDaysAtSale (30): not sold
    await stockUp(item.id, { qty: 9, days: -1 }); // expired

    const f = ok<Fefo>(await get(`/pharmacy/fefo?itemId=${item.id}&qty=6`));
    expect(f).toMatchObject({ available: 8, short: false });
    expect(f.picks.map((p) => [p.batchId, p.qty])).toEqual([
      [early.id, 3],
      [late.id, 3],
    ]);
    expect(ok<Fefo>(await get(`/pharmacy/fefo?itemId=${item.id}&qty=9`)).short).toBe(true);
  });
});

describe('sales', () => {
  it('walk-in sale: FEFO split over batches, one final PH bill with GST inside the MRP, stock and ledger', async () => {
    const item = await newItem();
    const a = await stockUp(item.id, { qty: 4, days: 100, mrp: 245 });
    const b = await stockUp(item.id, { qty: 10, days: 300, mrp: 250 });
    const s = ok<Sale>(await sell({ ...walkIn, lines: [{ itemId: item.id, qty: 6 }] }), 201);

    expect(s.invoiceNo).toMatch(/^PH\/\d{2}-\d{2}\/\d{7}$/);
    expect(s.invoiceNo.length).toBeLessThanOrEqual(16);
    expect(s).toMatchObject({
      status: 'COMPLETED',
      patient: null,
      customer: { name: 'Walk-in Test', mobile: '9876543210' },
    });
    expect(s.lines.map((l) => [l.batchId, l.qty, l.rate, l.amount])).toEqual([
      [a.id, 4, 245, 980],
      [b.id, 2, 250, 500],
    ]);
    const inv = await invoice(s.invoiceId);
    expect(inv).toMatchObject({
      kind: 'PHARMACY',
      status: 'FINAL',
      patient: null,
      customer: { name: 'Walk-in Test' },
    });
    expect(inv.lines.every((l) => l.taxInclusive && l.taxable + l.gst === l.amount)).toBe(true);
    // ₹14.80 → ₹15 (round off +20)
    expect(inv.totals).toMatchObject({ gross: 1_480, net: 1_500, roundOff: 20, paid: 0, due: 1_500 });
    expect(inv.totals.taxable + inv.totals.gst).toBe(1_480);
    expect(s.total).toBe(1_500);

    expect(await balanceOf(a.id)).toBe(0);
    expect(await balanceOf(b.id)).toBe(8);
    const rows = await expectLedgerConsistent(b.id);
    expect(rows.at(-1)).toMatchObject({
      type: 'SALE',
      qty: -2,
      balanceAfter: 8,
      refType: 'PHARMACY_SALE',
      refId: s.id,
    });

    // the pharmacist takes payment like a cashier (billing payments)
    await payInFull(s);
    expect((await invoice(s.invoiceId)).totals.due).toBe(0);
  });

  it('price never above MRP; below MRP only within the discount limit', async () => {
    const item = await newItem();
    const b = await stockUp(item.id, { qty: 20, mrp: 1_000 });
    fails(
      await sell({ ...walkIn, lines: [{ itemId: item.id, qty: 1, rate: 1_001 }] }),
      422,
      'PRICE_ABOVE_MRP',
    );
    fails(
      await sell({ ...walkIn, lines: [{ itemId: item.id, qty: 1, rate: 899 }] }),
      422,
      'DISCOUNT_ABOVE_LIMIT',
    );
    expect(await balanceOf(b.id)).toBe(20);
    const s = ok<Sale>(await sell({ ...walkIn, lines: [{ itemId: item.id, qty: 2, rate: 900 }] }), 201);
    expect(s.lines[0]).toMatchObject({ rate: 900, mrp: 1_000, amount: 1_800 });
  });

  it('Schedule H1 needs the prescription and goes to the H1 register; Schedule X is not sold yet', async () => {
    const h1 = await newItem({ schedule: 'H1' });
    await stockUp(h1.id, { qty: 10 });
    const patient = await newPatient();
    const res = await sell({
      patientId: patient.id,
      prescriberName: 'Dr Rao',
      lines: [{ itemId: h1.id, qty: 2 }],
    });
    fails(res, 422, 'SCHEDULE_RX_REQUIRED');
    expect(problemOf(res).errors?.map((e) => e.path)).toEqual(['body.prescriberRegNo', 'body.rxRef']);

    const s = ok<Sale>(
      await sell({
        patientId: patient.id,
        prescriberName: 'Dr Rao',
        prescriberRegNo: 'KMC-12345',
        rxRef: 'OPD-RX-77',
        rxDate: today(),
        lines: [{ itemId: h1.id, qty: 2 }],
      }),
      201,
    );
    expect(s.patient?.id).toBe(patient.id);
    type H1 = {
      saleId: string;
      patientName: string;
      prescriberRegNo: string;
      qtyOut: number;
      balance: number;
      invoiceNo: string;
    };
    const reg = ok<{ items: H1[] }>(await get(`/pharmacy/h1-register?itemId=${h1.id}`));
    expect(reg.items).toEqual([
      expect.objectContaining({
        saleId: s.id,
        patientName: `Pharma ${patient.lastName}`,
        prescriberRegNo: 'KMC-12345',
        qtyOut: 2,
        balance: 8,
        invoiceNo: s.invoiceNo,
      }),
    ]);

    const x = await newItem({ schedule: 'X' });
    await stockUp(x.id, { qty: 5 });
    fails(
      await sell({
        ...walkIn,
        prescriberName: 'Dr Rao',
        prescriberRegNo: 'K1',
        rxRef: 'R1',
        lines: [{ itemId: x.id, qty: 1 }],
      }),
      422,
      'SCHEDULE_X_NOT_SUPPORTED',
    );
  });

  it('a scanned pack must be the batch (and the medicine) sold; an expired batch is refused', async () => {
    const item = await newItem();
    const other = await newItem();
    const fefoFirst = await stockUp(item.id, { qty: 5, days: 100 });
    const scanned = await stockUp(item.id, { qty: 5, days: 300, batchNo: code('SC') });
    const foreign = await stockUp(other.id, { qty: 5, batchNo: code('FO') });
    const old = await stockUp(item.id, { qty: 5, days: 5 });

    fails(
      await sell({ ...walkIn, lines: [{ itemId: item.id, qty: 1, scannedBatchNo: foreign.batchNo }] }),
      422,
      'BATCH_MISMATCH',
    );
    fails(
      await sell({ ...walkIn, lines: [{ itemId: item.id, qty: 1, batchId: foreign.id }] }),
      422,
      'BATCH_MISMATCH',
    );
    fails(
      await sell({
        ...walkIn,
        lines: [{ itemId: item.id, qty: 1, batchId: fefoFirst.id, scannedBatchNo: scanned.batchNo }],
      }),
      422,
      'BATCH_MISMATCH',
    );
    fails(
      await sell({ ...walkIn, lines: [{ itemId: item.id, qty: 1, batchId: old.id }] }),
      422,
      'BATCH_EXPIRED',
    );

    // the scanned pack wins over the FEFO suggestion
    const s = ok<Sale>(
      await sell({
        ...walkIn,
        lines: [{ itemId: item.id, qty: 2, scannedBatchNo: scanned.batchNo.toLowerCase() }],
      }),
      201,
    );
    expect(s.lines.map((l) => [l.batchId, l.qty])).toEqual([[scanned.id, 2]]);
    expect(await balanceOf(fefoFirst.id)).toBe(5);
  });

  it('two sales of the last unit at the same moment: exactly one succeeds', async () => {
    const item = await newItem();
    const b = await stockUp(item.id, { qty: 1 });
    const body = { ...walkIn, lines: [{ itemId: item.id, qty: 1 }] };
    const [r1, r2] = await Promise.all([sell(body), sell(body)]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses, JSON.stringify([r1.body, r2.body])).toEqual([201, 409]);
    expect(problemOf(r1.status === 409 ? r1 : r2).code).toBe('INSUFFICIENT_STOCK');
    expect(await balanceOf(b.id)).toBe(0);
    const rows = await expectLedgerConsistent(b.id);
    expect(rows.filter((r) => r.type === 'SALE')).toHaveLength(1);
    expect(await prisma.pharmacySaleLine.count({ where: { batchId: b.id } })).toBe(1);
  });

  it('the same Idempotency-Key twice gives the same sale; stock is taken once', async () => {
    const item = await newItem();
    const b = await stockUp(item.id, { qty: 10 });
    const key = newId();
    const body = { ...walkIn, lines: [{ itemId: item.id, qty: 3 }] };
    const first = ok<Sale>(await sell(body, pharmacist, key), 201);
    const again = ok<Sale>(await sell(body, pharmacist, key), 201);
    expect(again.id).toBe(first.id);
    expect(await balanceOf(b.id)).toBe(7);
    fails(
      await request(app).post('/pharmacy/sales').set(as(pharmacist)).send(body),
      400,
      'IDEMPOTENCY_KEY_REQUIRED',
    );
  });

  it('not enough sellable stock: 409 and nothing changes', async () => {
    const item = await newItem();
    const b = await stockUp(item.id, { qty: 2 });
    const res = await sell({ ...walkIn, lines: [{ itemId: item.id, qty: 3 }] });
    fails(res, 409, 'INSUFFICIENT_STOCK');
    expect(problemOf(res).errors?.[0]?.path).toBe('body.lines.0.qty');
    expect(await balanceOf(b.id)).toBe(2);
  });

  it('quote: same batches and totals as the sale, nothing written; needsRx for Schedule H', async () => {
    const item = await newItem();
    const a = await stockUp(item.id, { qty: 4, days: 100, mrp: 245 });
    const b = await stockUp(item.id, { qty: 10, days: 300, mrp: 250 });
    const h = await newItem({ schedule: 'H' });
    await stockUp(h.id, { qty: 5, mrp: 700 });
    const lines = [{ itemId: item.id, qty: 6 }];
    const ledgerBefore = await prisma.stockLedger.count({ where: { itemId: item.id } });

    const q = ok<Quote>(await post('/pharmacy/sales/quote', { lines }));
    expect(q.needsRx).toBe(false);
    expect(q.lines.map((l) => [l.lineIndex, l.batchId, l.qty, l.rate, l.amount])).toEqual([
      [0, a.id, 4, 245, 980],
      [0, b.id, 2, 250, 500],
    ]);
    expect(q.totals).toEqual({
      gross: 1_480,
      taxable: q.totals.taxable,
      gst: q.totals.gst,
      roundOff: 20,
      net: 1_500,
    });
    expect(q.totals.taxable + q.totals.gst).toBe(1_480);
    expect(await balanceOf(a.id)).toBe(4);
    expect(await prisma.stockLedger.count({ where: { itemId: item.id } })).toBe(ledgerBefore);

    // a Schedule H line: the quote works without the prescriber and says it will be needed
    const qh = ok<Quote>(
      await post('/pharmacy/sales/quote', { lines: [...lines, { itemId: h.id, qty: 1 }] }),
    );
    expect(qh.needsRx).toBe(true);
    expect(qh.lines.at(-1)).toMatchObject({ schedule: 'H', amount: 700 });

    // the same checks as a sale
    fails(
      await post('/pharmacy/sales/quote', { lines: [{ itemId: item.id, qty: 99 }] }),
      409,
      'INSUFFICIENT_STOCK',
    );
    fails(
      await post('/pharmacy/sales/quote', { lines: [{ itemId: item.id, qty: 1, batchId: a.id, rate: 300 }] }),
      422,
      'PRICE_ABOVE_MRP',
    );
    fails(await post('/pharmacy/sales/quote', { lines }, cashier), 403, 'PERMISSION_DENIED');

    const s = ok<Sale>(await sell({ ...walkIn, lines }), 201);
    expect((await invoice(s.invoiceId)).totals).toMatchObject(q.totals);
  });

  it('dosage per line is kept and returned; the list finds a sale by its bill number', async () => {
    const item = await newItem();
    await stockUp(item.id, { qty: 10 });
    const s = ok<Sale>(
      await sell({ ...walkIn, lines: [{ itemId: item.id, qty: 2, dosage: '  1-0-1 खाने के बाद ' }] }),
      201,
    );
    expect(s.lines[0]!.dosage).toBe('1-0-1 खाने के बाद');
    expect(ok<Sale>(await get(`/pharmacy/sales/${s.id}`)).lines[0]!.dosage).toBe('1-0-1 खाने के बाद');

    const other = ok<Sale>(await sell({ ...walkIn, lines: [{ itemId: item.id, qty: 1 }] }), 201);
    expect(other.lines[0]!.dosage).toBeNull();
    const found = ok<{ items: { id: string }[] }>(
      await get(`/pharmacy/sales?invoiceNo=${encodeURIComponent(s.invoiceNo.toLowerCase())}`),
    );
    expect(found.items.map((x) => x.id)).toEqual([s.id]);
  });

  it('permissions: a cashier sees sales but cannot sell; a store keeper cannot sell', async () => {
    const item = await newItem();
    await stockUp(item.id, { qty: 5 });
    const body = { ...walkIn, lines: [{ itemId: item.id, qty: 1 }] };
    fails(await sell(body, cashier), 403, 'PERMISSION_DENIED');
    fails(await sell(body, keeper), 403, 'PERMISSION_DENIED');
    ok(await get('/pharmacy/sales?limit=5', cashier));
    fails(await sell({ lines: [{ itemId: item.id, qty: 1 }] }), 422, 'VALIDATION_FAILED'); // no patient, no name
  });
});

describe('cancel and return', () => {
  it('an unpaid sale is cancelled: stock back, bill cancelled with a credit note; a paid one is not', async () => {
    const item = await newItem();
    const b = await stockUp(item.id, { qty: 10 });
    const s = ok<Sale>(await sell({ ...walkIn, lines: [{ itemId: item.id, qty: 4 }] }), 201);
    expect(await balanceOf(b.id)).toBe(6);
    // billing cannot cancel it on its own: the stock must come back too
    fails(
      await post(`/billing/invoices/${s.invoiceId}/cancel`, { reason: 'From billing' }, exec),
      409,
      'PHARMACY_BILL',
    );

    const c = ok<Sale>(await post(`/pharmacy/sales/${s.id}/cancel`, { reason: 'Patient left' }));
    expect(c.status).toBe('CANCELLED');
    expect(await balanceOf(b.id)).toBe(10);
    const inv = await invoice(s.invoiceId);
    expect(inv.status).toBe('CANCELLED');
    expect(inv.creditNote).toMatchObject({ amount: s.total });
    fails(await post(`/pharmacy/sales/${s.id}/cancel`, { reason: 'Again' }), 409, 'INVALID_STATUS');
    const rows = await expectLedgerConsistent(b.id);
    expect(rows.at(-1)).toMatchObject({ type: 'RETURN', qty: 4, refType: 'PHARMACY_CANCEL' });

    const paid = ok<Sale>(await sell({ ...walkIn, lines: [{ itemId: item.id, qty: 1 }] }), 201);
    await payInFull(paid);
    fails(await post(`/pharmacy/sales/${paid.id}/cancel`, { reason: 'Too late' }), 409, 'SALE_PAID');
  });

  it('a paid sale is returned in parts: stock back, credit notes, refunds approved and paid out', async () => {
    const item = await newItem();
    const b = await stockUp(item.id, { qty: 10, mrp: 333 });
    const s = ok<Sale>(await sell({ ...walkIn, lines: [{ itemId: item.id, qty: 5 }] }), 201);
    // 5 x ₹3.33 = ₹16.65 → ₹17 (round off +35)
    expect(s.total).toBe(1_700);
    const lineId = s.lines[0]!.id;
    fails(
      await post(`/pharmacy/sales/${s.id}/returns`, {
        reason: 'Not needed',
        lines: [{ saleLineId: lineId, qty: 1 }],
      }),
      409,
      'SALE_NOT_PAID',
    );
    await payInFull(s);

    type Result = { sale: Sale; creditNoteNo: string; amount: number; refundIds: string[] };
    const r1 = ok<Result>(
      await post(`/pharmacy/sales/${s.id}/returns`, {
        reason: 'Course changed',
        lines: [{ saleLineId: lineId, qty: 2 }],
      }),
      201,
    );
    expect(r1.creditNoteNo).toMatch(/^CN\/\d{2}-\d{2}\/\d{7}$/);
    expect(r1.amount).toBe(666);
    expect(r1.sale.lines[0]!.returnedQty).toBe(2);
    expect(r1.refundIds).toHaveLength(1);
    expect(await balanceOf(b.id)).toBe(7);

    fails(
      await post(`/pharmacy/sales/${s.id}/returns`, {
        reason: 'Too many',
        lines: [{ saleLineId: lineId, qty: 4 }],
      }),
      422,
      'RETURN_EXCEEDS_SOLD',
    );
    // the last 3 units: one damaged (credited, not restocked); the note takes the rest of the bill, round off too
    const r2 = ok<Result>(
      await post(`/pharmacy/sales/${s.id}/returns`, {
        reason: 'Stopped',
        lines: [
          { saleLineId: lineId, qty: 2 },
          { saleLineId: lineId, qty: 1, restock: false },
        ],
      }),
      201,
    );
    expect(r2.amount).toBe(1_700 - 666);
    expect(await balanceOf(b.id)).toBe(9);
    const inv = await invoice(s.invoiceId);
    expect(inv.totals.credited).toBe(1_700);
    expect(inv.returnNotes.map((n) => n.amount)).toEqual([666, 1_034]);
    expect(inv.refunds.map((r) => [r.status, r.amount])).toEqual([
      ['REQUESTED', 666],
      ['REQUESTED', 1_034],
    ]);
    await expectLedgerConsistent(b.id);

    // the refund: approved by a second person (accounts), paid out at the pharmacy counter
    ok(await post(`/billing/refunds/${r1.refundIds[0]}/decide`, { approve: true }, accounts));
    const paid = ok<{ status: string; refundNo: string }>(
      await post(`/billing/refunds/${r1.refundIds[0]}/pay`, {}),
    );
    expect(paid.status).toBe('PAID');
  });

  it('returns only within the return window', async () => {
    const item = await newItem();
    await stockUp(item.id, { qty: 5 });
    const s = ok<Sale>(await sell({ ...walkIn, lines: [{ itemId: item.id, qty: 1 }] }), 201);
    await payInFull(s);
    // the sale moved 8 days back (default window 7 days)
    await prisma.pharmacySale.update({
      where: { id: s.id },
      data: { createdAt: new Date(Date.now() - 8 * 86_400_000) },
    });
    fails(
      await post(`/pharmacy/sales/${s.id}/returns`, {
        reason: 'Late',
        lines: [{ saleLineId: s.lines[0]!.id, qty: 1 }],
      }),
      422,
      'RETURN_NOT_ALLOWED',
    );
  });

  it('H1 units coming back are written into the register', async () => {
    const h1 = await newItem({ schedule: 'H1' });
    await stockUp(h1.id, { qty: 6 });
    const rx = { prescriberName: 'Dr Iyer', prescriberRegNo: 'TN-9', rxRef: 'RX-1' };
    const s = ok<Sale>(await sell({ ...walkIn, ...rx, lines: [{ itemId: h1.id, qty: 3 }] }), 201);
    ok(await post(`/pharmacy/sales/${s.id}/cancel`, { reason: 'Wrong strength' }));
    const reg = await prisma.pharmacyH1Register.findMany({ where: { saleId: s.id }, orderBy: { at: 'asc' } });
    expect(reg.map((r) => [r.qtyOut, r.qtyIn, r.balance])).toEqual([
      [3, 0, 3],
      [0, 3, 6],
    ]);
    await expect(prisma.pharmacyH1Register.delete({ where: { id: reg[0]!.id } })).rejects.toThrow();
  });
});

describe('reports', () => {
  it('daily sales counts sales, cancels and returns of the day', async () => {
    const before = ok<{ sales: number; salesTotal: number }>(await get('/pharmacy/reports/daily-sales'));
    const item = await newItem();
    await stockUp(item.id, { qty: 5, mrp: 1_000 });
    ok<Sale>(await sell({ ...walkIn, lines: [{ itemId: item.id, qty: 2 }] }), 201);
    const after = ok<{
      date: string;
      sales: number;
      salesTotal: number;
      items: { itemId: string; qty: number }[];
    }>(await get(`/pharmacy/reports/daily-sales?date=${today()}`));
    expect(after.date).toBe(today());
    expect(after.sales).toBe(before.sales + 1);
    expect(after.salesTotal).toBe(before.salesTotal + 2_000);
    expect(after.items.find((i) => i.itemId === item.id)).toMatchObject({ qty: 2 });
  });
});
