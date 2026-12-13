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
import { prisma } from '../../lib/prisma.js';
import { addDays, dateIST, stringToDbDate } from '../../lib/time.js';
import { authRouter } from '../auth/routes.js';
import { ensureDefaultSeries } from '../numbering/service.js';
import { stockRouter } from './routes.js';
import { ensureMainStore, mainStoreId, moveStock } from './service.js';

const router = Router();
router.use(authRouter);
router.use(stockRouter);
const app = makeApp(router);

type Item = { id: string; code: string; name: string; barcode: string | null; isActive: boolean };
type Grn = {
  id: string;
  grnNo: string | null;
  status: string;
  taxable: number;
  gst: number;
  total: number;
  lines: { id: string; batchId: string | null; qty: number; freeQty: number; amount: number }[];
};
type Ledger = {
  id: string;
  type: string;
  qty: number;
  balanceAfter: number;
  batchId: string;
  refType: string;
};
type ItemStock = {
  item: { id: string };
  qty: number;
  batches: { batchId: string; batchNo: string; qty: number }[];
};
type ExpiryRow = { item: { id: string }; batchId: string; qty: number; daysLeft: number };

let keeper: LoggedIn;
let pharmacist: LoggedIn;
let cashier: LoggedIn;
let keeperId: string;
let supplierId: string;
let store: string;
const as = (s: { accessToken: string }) => ({ Authorization: `Bearer ${s.accessToken}` });
const get = (path: string, who: LoggedIn = keeper) => request(app).get(path).set(as(who));
const post = (path: string, body: object = {}, who: LoggedIn = keeper) =>
  request(app).post(path).set(as(who)).send(body);
const put = (path: string, body: object, who: LoggedIn = keeper) =>
  request(app).put(path).set(as(who)).send(body);
const patch = (path: string, body: object, who: LoggedIn = keeper) =>
  request(app).patch(path).set(as(who)).send(body);
function ok<T>(res: request.Response, status = 200): T {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return bodyOf<T>(res);
}
function fails(res: request.Response, status: number, code: string) {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  expect(problemOf(res).code).toBe(code);
}

const today = () => dateIST();
const code = (p = 'STK') => `${p}${randomInt(1e9)}`;
async function newItem(extra: object = {}) {
  return ok<Item>(
    await post('/stock/items', {
      code: code(),
      name: `Testamol ${randomInt(1e6)}`,
      gstRateBp: 1200,
      ...extra,
    }),
    201,
  );
}
const grnBody = (lines: object[], invoiceNo = code('INV')) => ({
  supplierId,
  invoiceNo,
  invoiceDate: today(),
  lines,
});
const line = (itemId: string, extra: object = {}) => ({
  itemId,
  batchNo: code('B'),
  expiry: addDays(today(), 400),
  qty: 100,
  rate: 150,
  mrp: 250,
  ...extra,
});
async function receive(lines: object[]) {
  const g = ok<Grn>(await post('/stock/grns', grnBody(lines)), 201);
  return ok<Grn>(await post(`/stock/grns/${g.id}/finalize`));
}
const balanceOf = async (batchId: string) =>
  (await prisma.stockBalance.findUnique({ where: { storeId_batchId: { storeId: store, batchId } } }))?.qty ??
  0;
/** A batch put straight into stock (e.g. one too close to expiry for a GRN), through the ledger as always. */
async function batchInStock(itemId: string, expiry: string, qty: number) {
  const b = await prisma.stockBatch.create({
    data: { itemId, batchNo: code('D'), expiry: stringToDbDate(expiry), mrp: 500n, purchaseRate: 300n },
  });
  await prisma.$transaction((tx) =>
    moveStock(
      tx,
      { storeId: store, batchId: b.id, itemId, qty, type: 'ADJUST', refType: 'TEST', refId: b.id },
      { actorId: keeperId },
    ),
  );
  return b.id;
}
/** Every ledger row of a batch, oldest first: each balance_after = the one before + qty, the last = the balance. */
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

beforeAll(async () => {
  await ensureAuthSeed();
  await prisma.$transaction(async (tx) => {
    await ensureDefaultSeries(tx);
    await ensureMainStore(tx);
  });
  await prisma.setting.deleteMany({
    where: { OR: [{ key: { startsWith: 'pharmacy.' } }, { key: { startsWith: 'stock.' } }] },
  });
  store = await mainStoreId();
  const k = await createTestUser({ roles: ['STORE_KEEPER'] });
  keeperId = k.id;
  [keeper, pharmacist, cashier] = await Promise.all([
    loginAs(app, k),
    createTestUser({ roles: ['PHARMACIST'] }).then((u) => loginAs(app, u)),
    createTestUser({ roles: ['CASHIER'] }).then((u) => loginAs(app, u)),
  ]);
  supplierId = ok<{ id: string }>(
    await post('/stock/suppliers', { name: `Test Pharma ${randomInt(1e6)}`, gstin: '27AAPFU0939F1ZV' }),
    201,
  ).id;
});
beforeEach(() => keepFresh(app, keeper, pharmacist, cashier));
afterAll(async () => {
  await prisma.$disconnect();
});

describe('items and suppliers', () => {
  it('adds, finds by barcode or code, changes and hides an item; codes and barcodes stay unique', async () => {
    const barcode = `890${randomInt(1e9)}`;
    const item = await newItem({ barcode, schedule: 'H', packSize: 10, unit: 'tablet', reorderLevel: 20 });
    expect(item).toMatchObject({ barcode, isActive: true });
    fails(await post('/stock/items', { code: item.code, name: 'Other' }), 409, 'CODE_EXISTS');
    fails(await post('/stock/items', { code: code(), name: 'Other', barcode }), 409, 'BARCODE_EXISTS');

    const byBarcode = ok<{ item: Item; available: number }>(await get(`/stock/items/lookup?code=${barcode}`));
    expect(byBarcode).toMatchObject({ item: { id: item.id }, available: 0 });
    const byCode = ok<{ item: Item }>(
      await get(`/stock/items/lookup?code=${item.code.toLowerCase()}`, pharmacist),
    );
    expect(byCode.item.id).toBe(item.id);
    fails(await get('/stock/items/lookup?code=NOPE-NOT-THERE'), 404, 'ITEM_NOT_FOUND');

    const off = ok<Item>(await patch(`/stock/items/${item.id}`, { isActive: false, barcode: null }));
    expect(off).toMatchObject({ isActive: false, barcode: null });
    expect(await prisma.auditLog.count({ where: { entity: 'stock_item', entityId: item.id } })).toBe(2);
  });

  it('permissions: the pharmacist keeps the drug list; a cashier sees no stock', async () => {
    ok(await post('/stock/items', { code: code(), name: 'Pharmacist item' }, pharmacist), 201);
    fails(await get('/stock/items', cashier), 403, 'PERMISSION_DENIED');
    fails(await post('/stock/suppliers', { name: 'Nope' }, cashier), 403, 'PERMISSION_DENIED');
  });

  it('suppliers: GSTIN checked, searchable', async () => {
    fails(await post('/stock/suppliers', { name: 'Bad GST', gstin: '12345' }), 422, 'VALIDATION_FAILED');
    const name = `Search Pharma ${randomInt(1e6)}`;
    ok(await post('/stock/suppliers', { name, drugLicenceNo: 'MH-123' }), 201);
    const list = ok<{ items: { name: string }[] }>(
      await get(`/stock/suppliers?search=${encodeURIComponent(name)}`),
    );
    expect(list.items.map((s) => s.name)).toEqual([name]);
  });
});

describe('GRN (goods received)', () => {
  it('a draft adds nothing; finalize posts qty + free units, numbers the GRN and writes the ledger', async () => {
    const a = await newItem();
    const b = await newItem({ gstRateBp: 500 });
    const draft = ok<Grn>(
      await post(
        '/stock/grns',
        grnBody([
          line(a.id, { qty: 100, freeQty: 10, rate: 150 }),
          line(b.id, { qty: 3, rate: 35, mrp: 60 }),
        ]),
      ),
      201,
    );
    // 100 x 150 = 15000 + 12 % = 16800; 3 x 35 = 105 + 5 % (5.25 → 5) = 110
    expect(draft).toMatchObject({ status: 'DRAFT', grnNo: null, taxable: 15_105, gst: 1_805, total: 16_910 });
    expect(await prisma.stockBalance.count({ where: { itemId: a.id } })).toBe(0);

    const final = ok<Grn>(await post(`/stock/grns/${draft.id}/finalize`));
    expect(final.status).toBe('FINAL');
    expect(final.grnNo).toMatch(/^GRN\/\d{4}-\d{2}\/\d{6}$/);
    const batchA = final.lines[0]!.batchId!;
    expect(await balanceOf(batchA)).toBe(110);
    expect(await balanceOf(final.lines[1]!.batchId!)).toBe(3);
    const rows = await expectLedgerConsistent(batchA);
    expect(rows.map((r) => [r.type, r.qty, r.refType])).toEqual([['PURCHASE', 110, 'GRN']]);
    fails(await post(`/stock/grns/${draft.id}/finalize`), 409, 'INVALID_STATUS');

    const stock = ok<{ items: ItemStock[] }>(
      await get(`/stock/balances?search=${encodeURIComponent(a.name)}`),
    );
    expect(stock.items.map((i) => [i.item.id, i.qty])).toEqual([[a.id, 110]]);
  });

  it('the same batch again adds to it; a different expiry or MRP for that batch no. is refused', async () => {
    const a = await newItem();
    const first = await receive([line(a.id, { batchNo: 'SAME1', qty: 10 })]);
    const batchId = first.lines[0]!.batchId!;
    const second = await receive([line(a.id, { batchNo: 'same1', qty: 5, freeQty: 1 })]);
    expect(second.lines[0]!.batchId).toBe(batchId);
    expect(await balanceOf(batchId)).toBe(16);
    await expectLedgerConsistent(batchId);

    const other = ok<Grn>(
      await post('/stock/grns', grnBody([line(a.id, { batchNo: 'SAME1', expiry: addDays(today(), 500) })])),
      201,
    );
    fails(await post(`/stock/grns/${other.id}/finalize`), 422, 'BATCH_DETAILS_DIFFER');
    expect(await balanceOf(batchId)).toBe(16);
    const stillDraft = await prisma.stockGrn.findUniqueOrThrow({ where: { id: other.id } });
    expect(stillDraft).toMatchObject({ status: 'DRAFT', grnNo: null });
  });

  it('refuses short expiry, MRP below the rate and the same supplier invoice twice', async () => {
    const a = await newItem();
    fails(
      await post('/stock/grns', grnBody([line(a.id, { expiry: addDays(today(), 60) })])),
      422,
      'SHORT_EXPIRY',
    );
    fails(await post('/stock/grns', grnBody([line(a.id, { rate: 300, mrp: 250 })])), 422, 'MRP_BELOW_RATE');
    fails(await post('/stock/grns', grnBody([line(a.id, { qty: 0, freeQty: 0 })])), 422, 'VALIDATION_FAILED');

    const invoiceNo = code('INV');
    const g = ok<Grn>(await post('/stock/grns', grnBody([line(a.id)], invoiceNo)), 201);
    fails(await post('/stock/grns', grnBody([line(a.id)], invoiceNo)), 409, 'DUPLICATE_SUPPLIER_INVOICE');
    // a cancelled draft frees the invoice number
    ok(await post(`/stock/grns/${g.id}/cancel`, { reason: 'Entered twice' }));
    ok(await post('/stock/grns', grnBody([line(a.id)], invoiceNo)), 201);
    fails(await post(`/stock/grns/${g.id}/finalize`), 409, 'INVALID_STATUS');
  });

  it('a draft can be rewritten before finalize', async () => {
    const a = await newItem();
    const g = ok<Grn>(await post('/stock/grns', grnBody([line(a.id, { qty: 10 })])), 201);
    const changed = ok<Grn>(
      await put(`/stock/grns/${g.id}`, grnBody([line(a.id, { qty: 20 }), line(a.id, { qty: 5 })])),
    );
    expect(changed.lines.map((l) => l.qty)).toEqual([20, 5]);
    const final = ok<Grn>(await post(`/stock/grns/${g.id}/finalize`));
    fails(await put(`/stock/grns/${g.id}`, grnBody([line(a.id)])), 409, 'INVALID_STATUS');
    expect(await balanceOf(final.lines[0]!.batchId!)).toBe(20);
  });
});

describe('returns to supplier, adjustments, write-offs', () => {
  it('a purchase return takes stock out (never below zero) with its own number', async () => {
    const a = await newItem();
    const g = await receive([line(a.id, { qty: 30, rate: 150 })]);
    const batchId = g.lines[0]!.batchId!;
    fails(
      await post('/stock/purchase-returns', { supplierId, reason: 'Damaged', lines: [{ batchId, qty: 31 }] }),
      409,
      'INSUFFICIENT_STOCK',
    );
    expect(await balanceOf(batchId)).toBe(30);
    const r = ok<{ returnNo: string; total: number }>(
      await post('/stock/purchase-returns', { supplierId, reason: 'Damaged', lines: [{ batchId, qty: 4 }] }),
      201,
    );
    expect(r.returnNo).toMatch(/^PRT\/\d{4}-\d{2}\/\d{6}$/);
    expect(r.total).toBe(600);
    expect(await balanceOf(batchId)).toBe(26);
    const rows = await expectLedgerConsistent(batchId);
    expect(rows.at(-1)).toMatchObject({ type: 'PURCHASE_RETURN', qty: -4, balanceAfter: 26 });
  });

  it('an adjustment needs a reason and stock.adjust; the ledger shows the balance after it', async () => {
    const a = await newItem();
    const batchId = (await receive([line(a.id, { qty: 10 })])).lines[0]!.batchId!;
    fails(await post('/stock/adjustments', { batchId, qty: -2 }), 422, 'VALIDATION_FAILED');
    fails(
      await post('/stock/adjustments', { batchId, qty: -2, reason: 'Broken strip' }, pharmacist),
      403,
      'PERMISSION_DENIED',
    );
    const e = ok<Ledger>(await post('/stock/adjustments', { batchId, qty: -2, reason: 'Broken strip' }), 201);
    expect(e).toMatchObject({ type: 'ADJUST', qty: -2, balanceAfter: 8 });
    fails(
      await post('/stock/adjustments', { batchId, qty: -9, reason: 'Counted less' }),
      409,
      'INSUFFICIENT_STOCK',
    );
    ok(await post('/stock/adjustments', { batchId, qty: 1, reason: 'Found one' }), 201);
    const ledger = ok<{ items: Ledger[] }>(await get(`/stock/ledger?batchId=${batchId}`));
    expect(ledger.items.map((l) => l.balanceAfter)).toEqual([9, 8, 10]);
    await expectLedgerConsistent(batchId);
  });

  it('reports: near expiry within N days, expired, reorder; an expired batch is written off', async () => {
    const a = await newItem({ reorderLevel: 50 });
    const soon = await batchInStock(a.id, addDays(today(), 10), 7);
    const later = await batchInStock(a.id, addDays(today(), 200), 10);
    const gone = await batchInStock(a.id, addDays(today(), -3), 4);

    const near = ok<{ days: number; items: ExpiryRow[] }>(await get('/stock/near-expiry?days=30'));
    expect(near.days).toBe(30);
    const mine = near.items.filter((r) => r.item.id === a.id);
    expect(mine).toEqual([expect.objectContaining({ batchId: soon, qty: 7, daysLeft: 10 })]);

    const exp = ok<{ items: ExpiryRow[] }>(await get('/stock/expired'));
    expect(exp.items.filter((r) => r.item.id === a.id)).toEqual([
      expect.objectContaining({ batchId: gone, daysLeft: -3 }),
    ]);

    // reorder counts unexpired stock only: 7 + 10 = 17 <= 50
    const re = ok<{ items: { item: { id: string }; qty: number; shortBy: number }[] }>(
      await get('/stock/reorder'),
    );
    expect(re.items.find((r) => r.item.id === a.id)).toMatchObject({ qty: 17, shortBy: 33 });

    fails(await post('/stock/write-offs', { batchId: later }), 422, 'NOT_EXPIRED');
    const w = ok<Ledger>(
      await post('/stock/write-offs', { batchId: gone, reason: 'Expired, to destroy' }),
      201,
    );
    expect(w).toMatchObject({ type: 'EXPIRE', qty: -4, balanceAfter: 0 });
    fails(await post('/stock/write-offs', { batchId: gone }), 409, 'INSUFFICIENT_STOCK');
    await expectLedgerConsistent(gone);
  });

  it('the ledger cannot be edited or deleted', async () => {
    const a = await newItem();
    const batchId = await batchInStock(a.id, addDays(today(), 300), 5);
    const row = await prisma.stockLedger.findFirstOrThrow({ where: { batchId } });
    await expect(prisma.stockLedger.update({ where: { id: row.id }, data: { qty: 50 } })).rejects.toThrow();
    await expect(prisma.stockLedger.delete({ where: { id: row.id } })).rejects.toThrow();
    // and a balance never goes below zero, even written directly
    await expect(
      prisma.stockBalance.update({
        where: { storeId_batchId: { storeId: store, batchId } },
        data: { qty: -1 },
      }),
    ).rejects.toThrow();
  });
});
