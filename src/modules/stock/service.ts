// Stock (spec M05 + M11 stock rules, step A08): items, suppliers, GRN, purchase returns, adjustments, reports.
//
// The one rule everything here follows (spec BR-01 / BR-02): a balance changes ONLY through moveStock(), which
// changes the store x batch balance and writes the ledger row (with the balance after it) in the caller's
// transaction. Taking stock out is a conditional UPDATE ("... WHERE qty + change >= 0"): two sales of the last unit
// at the same moment both try it, the database lets one through and the other finds no row (409 INSUFFICIENT_STOCK).
// The CHECK (qty >= 0) in the migration is the last guard behind it.
import type { z } from 'zod';
import { Prisma, type StockLedgerType, type StockStoreType } from '../../generated/prisma/client.js';
import { audit } from '../../lib/audit.js';
import { AppError, conflict, notFound, unprocessable } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { toPaise } from '../../lib/money.js';
import { next } from '../../lib/numbering.js';
import { prisma, type Tx } from '../../lib/prisma.js';
import { addDays, dateIST, dbDateToString, stringToDbDate } from '../../lib/time.js';
import { getAppSetting } from '../settings/service.js';
import { fefoPick, grnTotals, sellable, type BatchStock } from './rules.js';
import type * as S from './schemas.js';

type In<T extends z.ZodType> = z.output<T>;
export type Meta = { actorId: string; ip?: string | null; requestId?: string | null };

const iso = (d: Date) => d.toISOString();
const n = (v: bigint) => toPaise(v);
const day = (d: Date) => dbDateToString(d);
/** Days from `from` to `to` (YYYY-MM-DD), negative when `to` is earlier. */
const daysBetween = (from: string, to: string) =>
  Math.round((stringToDbDate(to).getTime() - stringToDbDate(from).getTime()) / 86_400_000);
/** Multi-line stock writes hold more rows than a bill; they get more time than the 10 s default. */
export const STOCK_TX = { maxWait: 10_000, timeout: 60_000 } as const;

const itemNotFound = () => notFound('ITEM_NOT_FOUND', 'Item not found.');
const batchNotFound = () => notFound('BATCH_NOT_FOUND', 'Batch not found.');
const supplierNotFound = () => notFound('SUPPLIER_NOT_FOUND', 'Supplier not found.');
const isUnique = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';

// ================================================================================================================
// Store
// ================================================================================================================

/** Seed: the main store every sale and GRN uses until more stores arrive. */
export async function ensureMainStore(tx: Tx): Promise<boolean> {
  if (await tx.stockStore.findFirst({ where: { isMain: true } })) return false;
  await tx.stockStore.create({ data: { code: 'MAIN', name: 'Main medical store', isMain: true } });
  return true;
}

export async function mainStoreId(db: Tx = prisma): Promise<string> {
  const s = await db.stockStore.findFirst({ where: { isMain: true }, select: { id: true } });
  if (!s) throw conflict('STORE_NOT_CONFIGURED', 'The main store is missing: run the seed.');
  return s.id;
}

type StoreRow = Prisma.StockStoreGetPayload<object>;
const toStore = (r: StoreRow) => ({
  id: r.id,
  code: r.code,
  name: r.name,
  type: r.type,
  isMain: r.isMain,
  wardId: r.wardId,
  departmentId: r.departmentId,
  hasControlled: r.hasControlled,
  isConsignment: r.isConsignment,
  isActive: r.isActive,
  createdAt: iso(r.createdAt),
});
export type StoreView = ReturnType<typeof toStore>;
export type StoreInput = {
  code: string;
  name: string;
  type: Exclude<StockStoreType, 'MAIN'>;
  wardId?: string | null | undefined;
  /** DEPARTMENT stores (A22): the masters department */
  departmentId?: string | null | undefined;
  hasControlled: boolean;
  /** OT stores only: vendor-owned (consignment) stock */
  isConsignment?: boolean | undefined;
};
export type StoreChange = {
  name?: string | undefined;
  hasControlled?: boolean | undefined;
  isConsignment?: boolean | undefined;
  isActive?: boolean | undefined;
};
const storeNotFound = () => notFound('STORE_NOT_FOUND', 'Store not found.');

/** Stores (main first, then by code); a ward's floor stock store with wardId. */
export async function listStores(
  q: { type?: StockStoreType | undefined; wardId?: string | undefined; active?: boolean | undefined } = {},
) {
  const rows = await prisma.stockStore.findMany({
    where: {
      ...(q.type ? { type: q.type } : {}),
      ...(q.wardId ? { wardId: q.wardId } : {}),
      ...(q.active !== undefined ? { isActive: q.active } : {}),
    },
    orderBy: [{ isMain: 'desc' }, { code: 'asc' }],
  });
  return rows.map(toStore);
}

export async function storesByIds(ids: readonly string[], db: Tx = prisma) {
  if (!ids.length) return new Map<string, StoreView>();
  const rows = await db.stockStore.findMany({ where: { id: { in: [...new Set(ids)] } } });
  return new Map(rows.map((r) => [r.id, toStore(r)]));
}

export async function getStore(id: string, db: Tx = prisma): Promise<StoreView> {
  const r = await db.stockStore.findUnique({ where: { id } });
  if (!r) throw storeNotFound();
  return toStore(r);
}

/** A new ward floor-stock or satellite store (the main store is seeded). One active store per ward. */
export async function createStore(input: StoreInput, meta: Meta) {
  const wardId = input.type === 'WARD' ? (input.wardId ?? null) : null;
  const departmentId = input.type === 'DEPARTMENT' ? (input.departmentId ?? null) : null;
  if (input.type === 'DEPARTMENT' && !departmentId) {
    throw unprocessable('VALIDATION_FAILED', 'A department store needs its department.', [
      { path: 'body.departmentId', message: 'Required for a department store' },
    ]);
  }
  if (input.isConsignment && input.type !== 'OT') {
    throw unprocessable('VALIDATION_FAILED', 'Only an OT store can hold consignment stock.', [
      { path: 'body.isConsignment', message: 'OT stores only' },
    ]);
  }
  if (input.type === 'WARD' && !wardId) {
    throw unprocessable('VALIDATION_FAILED', 'A ward store needs its ward.', [
      { path: 'body.wardId', message: 'Required for a ward store' },
    ]);
  }
  try {
    return await prisma.$transaction(async (tx) => {
      if (wardId && (await tx.stockStore.findFirst({ where: { wardId, isActive: true } }))) {
        throw conflict('WARD_STORE_EXISTS', 'This ward already has a floor-stock store.');
      }
      const row = await tx.stockStore.create({
        data: {
          code: input.code.trim().toUpperCase(),
          name: input.name.trim(),
          type: input.type,
          wardId,
          departmentId,
          hasControlled: input.hasControlled,
          isConsignment: input.isConsignment ?? false,
        },
      });
      await audit(tx, {
        ...meta,
        action: 'create',
        entity: 'stock_store',
        entityId: row.id,
        after: toStore(row),
      });
      return toStore(row);
    });
  } catch (err) {
    if (isUnique(err)) throw conflict('CODE_EXISTS', 'A store with this code already exists.');
    throw err;
  }
}

export async function updateStore(id: string, input: StoreChange, meta: Meta) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.stockStore.findUnique({ where: { id } });
    if (!before) throw storeNotFound();
    if (input.isConsignment && before.type !== 'OT') {
      throw unprocessable('VALIDATION_FAILED', 'Only an OT store can hold consignment stock.', [
        { path: 'body.isConsignment', message: 'OT stores only' },
      ]);
    }
    if (before.isMain && input.isActive === false) {
      throw conflict('MAIN_STORE', 'The main store cannot be deactivated.');
    }
    const row = await tx.stockStore.update({
      where: { id },
      data: {
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
        ...(input.hasControlled !== undefined ? { hasControlled: input.hasControlled } : {}),
        ...(input.isConsignment !== undefined ? { isConsignment: input.isConsignment } : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
      },
    });
    await audit(tx, {
      ...meta,
      action: 'update',
      entity: 'stock_store',
      entityId: id,
      before: toStore(before),
      after: toStore(row),
    });
    return toStore(row);
  });
}

/** Units of each item a store holds (all batches), for par-level shortfalls. */
export async function storeItemQty(
  storeId: string,
  itemIds: readonly string[],
): Promise<Map<string, number>> {
  if (!itemIds.length) return new Map();
  const rows = await prisma.stockBalance.groupBy({
    by: ['itemId'],
    where: { storeId, itemId: { in: [...itemIds] } },
    _sum: { qty: true },
  });
  return new Map(rows.map((r) => [r.itemId, r._sum.qty ?? 0]));
}

export type RegisterLedgerRow = {
  id: string;
  storeId: string;
  itemId: string;
  batchId: string;
  type: StockLedgerType;
  qty: number;
  /** the store's stock of the item (all batches) right after this row */
  itemBalance: number;
  refType: string;
  refId: string;
  note: string | null;
  byId: string;
  at: Date;
};

/**
 * The stock ledger of some items, with the running balance per store x item (all batches) after each row: the
 * controlled drug registers are read from here, so a register balance is always the stock (spec W8). The running
 * sum is taken over the item's whole history (window function), then the date range is applied.
 */
export async function itemLedgerWithBalance(q: {
  itemIds: readonly string[];
  storeId?: string | undefined;
  from: Date;
  to: Date;
}): Promise<RegisterLedgerRow[]> {
  if (!q.itemIds.length) return [];
  const store = q.storeId ?? null;
  const rows = await prisma.$queryRaw<RegisterLedgerRow[]>`
    SELECT * FROM (
      SELECT id, store_id AS "storeId", item_id AS "itemId", batch_id AS "batchId", type::text AS type, qty,
             (SUM(qty) OVER (PARTITION BY store_id, item_id ORDER BY at, id))::int AS "itemBalance",
             ref_type AS "refType", ref_id AS "refId", note, by_id AS "byId", at
      FROM stock_ledger
      WHERE item_id = ANY(${[...q.itemIds]}::uuid[])
        AND (${store}::uuid IS NULL OR store_id = ${store}::uuid)
    ) r
    WHERE r.at >= ${q.from} AND r.at < ${q.to}
    ORDER BY r.at, r.id
    LIMIT 5000`;
  return rows;
}

// ================================================================================================================
// Items
// ================================================================================================================

type ItemRow = Prisma.StockItemGetPayload<object>;
const toItem = (i: ItemRow) => ({
  id: i.id,
  code: i.code,
  name: i.name,
  genericName: i.genericName,
  form: i.form,
  strength: i.strength,
  manufacturer: i.manufacturer,
  schedule: i.schedule,
  hsn: i.hsn,
  gstRateBp: i.gstRateBp,
  packSize: i.packSize,
  unit: i.unit,
  barcode: i.barcode,
  reorderLevel: i.reorderLevel,
  isActive: i.isActive,
  createdAt: iso(i.createdAt),
  updatedAt: iso(i.updatedAt),
});
export type StockItemView = ReturnType<typeof toItem>;

const pageArgs = (q: { page: number; pageSize: number }) => ({
  skip: (q.page - 1) * q.pageSize,
  take: q.pageSize,
});
const contains = (search: string) => ({ contains: search, mode: 'insensitive' as const });

export async function listItems(q: In<typeof S.ItemListQuery>) {
  const where: Prisma.StockItemWhereInput = {
    ...(q.active ? { isActive: q.active === 'true' } : {}),
    ...(q.search
      ? {
          OR: [
            { code: contains(q.search) },
            { name: contains(q.search) },
            { genericName: contains(q.search) },
            { barcode: q.search },
          ],
        }
      : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.stockItem.findMany({ where, orderBy: { name: 'asc' }, ...pageArgs(q) }),
    prisma.stockItem.count({ where }),
  ]);
  return { items: rows.map(toItem), total, page: q.page, pageSize: q.pageSize };
}

export async function getItem(id: string) {
  const row = await prisma.stockItem.findUnique({ where: { id } });
  if (!row) throw itemNotFound();
  return toItem(row);
}

/** A unique code or barcode taken by another item: 409 with the field that clashed. */
async function guardItemUnique<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (err) {
    if (isUnique(err)) {
      const target = JSON.stringify((err as Prisma.PrismaClientKnownRequestError).meta ?? {});
      throw target.includes('barcode')
        ? conflict('BARCODE_EXISTS', 'Another item already has this barcode.')
        : conflict('CODE_EXISTS', 'Another item already has this code.');
    }
    throw err;
  }
}

export function createItem(input: In<typeof S.CreateItem>, meta: Meta) {
  return guardItemUnique(() =>
    prisma.$transaction(async (tx) => {
      const row = await tx.stockItem.create({ data: input });
      const after = toItem(row);
      await audit(tx, { ...meta, action: 'create', entity: 'stock_item', entityId: row.id, after });
      return after;
    }),
  );
}

export function updateItem(id: string, input: In<typeof S.UpdateItem>, meta: Meta) {
  return guardItemUnique(() =>
    prisma.$transaction(async (tx) => {
      const before = await tx.stockItem.findUnique({ where: { id } });
      if (!before) throw itemNotFound();
      const row = await tx.stockItem.update({ where: { id }, data: input });
      const after = toItem(row);
      await audit(tx, {
        ...meta,
        action: 'update',
        entity: 'stock_item',
        entityId: id,
        before: toItem(before),
        after,
      });
      return after;
    }),
  );
}

/** Items by id, for the pharmacy (sale checks) and reports. */
export async function itemsByIds(ids: readonly string[], db: Tx = prisma) {
  if (!ids.length) return new Map<string, StockItemView>();
  const rows = await db.stockItem.findMany({ where: { id: { in: [...new Set(ids)] } } });
  return new Map(rows.map((r) => [r.id, toItem(r)]));
}

/** Ids of the items of one schedule (the controlled drug registers, A13). */
export async function itemIdsBySchedule(schedule: Prisma.StockItemWhereInput['schedule']): Promise<string[]> {
  const rows = await prisma.stockItem.findMany({ where: { schedule }, select: { id: true } });
  return rows.map((r) => r.id);
}

/** The item a scanned barcode or typed item code names, or null (MAR drug check, A12). */
export async function itemByCode(code: string): Promise<StockItemView | null> {
  const c = code.trim();
  if (!c) return null;
  const row = await prisma.stockItem.findFirst({
    where: { OR: [{ barcode: c }, { code: c.toUpperCase() }] },
  });
  return row ? toItem(row) : null;
}

/** What a sale may take today: the cut-off is "expiry after today + pharmacy.minShelfDaysAtSale". */
export async function saleCutoff() {
  const today = dateIST();
  const minDays = await getAppSetting('pharmacy.minShelfDaysAtSale');
  return { today, isSellable: (expiry: string) => sellable(expiry, today, minDays, addDays) };
}

/** A scanned barcode or a typed item code → the item and its sellable stock in the main store (spec W2). */
export async function lookupItem(code: string) {
  const row = await prisma.stockItem.findFirst({
    where: { OR: [{ barcode: code }, { code: code.toUpperCase() }] },
  });
  if (!row) throw notFound('ITEM_NOT_FOUND', `No item has the barcode or code "${code}".`);
  const store = await mainStoreId();
  const { isSellable } = await saleCutoff();
  const stock = await batchStock(prisma, store, row.id);
  const available = stock.filter((b) => isSellable(b.expiry)).reduce((a, b) => a + b.qty, 0);
  return { item: toItem(row), available };
}

// ================================================================================================================
// Suppliers
// ================================================================================================================

type SupplierRow = Prisma.StockSupplierGetPayload<object>;
const toSupplier = (s: SupplierRow) => ({
  id: s.id,
  name: s.name,
  gstin: s.gstin,
  drugLicenceNo: s.drugLicenceNo,
  contactName: s.contactName,
  phone: s.phone,
  email: s.email,
  address: s.address,
  isActive: s.isActive,
  createdAt: iso(s.createdAt),
});

export async function listSuppliers(q: In<typeof S.SupplierListQuery>) {
  const where: Prisma.StockSupplierWhereInput = {
    ...(q.active ? { isActive: q.active === 'true' } : {}),
    ...(q.search ? { OR: [{ name: contains(q.search) }, { gstin: contains(q.search) }] } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.stockSupplier.findMany({ where, orderBy: { name: 'asc' }, ...pageArgs(q) }),
    prisma.stockSupplier.count({ where }),
  ]);
  return { items: rows.map(toSupplier), total, page: q.page, pageSize: q.pageSize };
}

export function createSupplier(input: In<typeof S.CreateSupplier>, meta: Meta) {
  return prisma.$transaction(async (tx) => {
    const row = await tx.stockSupplier.create({ data: input });
    const after = toSupplier(row);
    await audit(tx, { ...meta, action: 'create', entity: 'stock_supplier', entityId: row.id, after });
    return after;
  });
}

export function updateSupplier(id: string, input: In<typeof S.UpdateSupplier>, meta: Meta) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.stockSupplier.findUnique({ where: { id } });
    if (!before) throw supplierNotFound();
    const row = await tx.stockSupplier.update({ where: { id }, data: input });
    const after = toSupplier(row);
    await audit(tx, {
      ...meta,
      action: 'update',
      entity: 'stock_supplier',
      entityId: id,
      before: toSupplier(before),
      after,
    });
    return after;
  });
}

async function activeSupplier(id: string) {
  const s = await prisma.stockSupplier.findUnique({ where: { id } });
  if (!s)
    throw unprocessable('SUPPLIER_NOT_FOUND', 'Supplier not found.', [
      { path: 'body.supplierId', message: 'Not found' },
    ]);
  if (!s.isActive) {
    throw unprocessable('SUPPLIER_INACTIVE', `${s.name} is inactive.`, [
      { path: 'body.supplierId', message: 'Inactive' },
    ]);
  }
  return s;
}

// ================================================================================================================
// The ledger: the only way stock changes
// ================================================================================================================

export type Movement = {
  storeId: string;
  batchId: string;
  itemId: string;
  /** + in, - out (never 0) */
  qty: number;
  type: StockLedgerType;
  refType: string;
  refId: string;
  note?: string | null;
  /** the error when there is not enough stock (default: a plain 409 INSUFFICIENT_STOCK) */
  onShort?: () => AppError;
};

/**
 * Changes one store x batch balance and writes its ledger row, inside the caller's transaction.
 * Out: UPDATE ... WHERE qty + change >= 0 (no row back = not enough stock). In: INSERT ... ON CONFLICT DO UPDATE
 * (the first receipt of a batch creates its balance). Either way the row stays locked until the transaction ends,
 * so the balance_after written to the ledger is exact. Returns the balance after the change.
 */
export async function moveStock(tx: Tx, m: Movement, meta: Meta): Promise<number> {
  if (!Number.isInteger(m.qty) || m.qty === 0) throw new RangeError(`stock movement of ${m.qty}`);
  const rows =
    m.qty < 0
      ? await tx.$queryRaw<{ qty: number }[]>`
          UPDATE stock_balances SET qty = qty + ${m.qty}::int, updated_at = now()
          WHERE store_id = ${m.storeId}::uuid AND batch_id = ${m.batchId}::uuid AND qty + ${m.qty}::int >= 0
          RETURNING qty`
      : await tx.$queryRaw<{ qty: number }[]>`
          INSERT INTO stock_balances (id, store_id, batch_id, item_id, qty, updated_at)
          VALUES (${newId()}::uuid, ${m.storeId}::uuid, ${m.batchId}::uuid, ${m.itemId}::uuid, ${m.qty}::int, now())
          ON CONFLICT (store_id, batch_id) DO UPDATE SET qty = stock_balances.qty + EXCLUDED.qty, updated_at = now()
          RETURNING qty`;
  const after = rows[0]?.qty;
  if (after === undefined) {
    throw m.onShort?.() ?? conflict('INSUFFICIENT_STOCK', 'Not enough stock of this batch.');
  }
  await tx.stockLedger.create({
    data: {
      storeId: m.storeId,
      batchId: m.batchId,
      itemId: m.itemId,
      type: m.type,
      qty: m.qty,
      balanceAfter: after,
      refType: m.refType,
      refId: m.refId,
      note: m.note ?? null,
      byId: meta.actorId,
    },
  });
  return after;
}

/** The store's stock of an item, every batch (for FEFO and the H1 register balance). */
export async function batchStock(
  db: Tx,
  storeId: string,
  itemId: string,
): Promise<(BatchStock & { mrp: number })[]> {
  const rows = await db.stockBalance.findMany({
    where: { storeId, itemId, qty: { gt: 0 } },
    include: { batch: true },
  });
  return rows.map((r) => ({
    batchId: r.batchId,
    batchNo: r.batch.batchNo,
    expiry: day(r.batch.expiry),
    qty: r.qty,
    mrp: n(r.batch.mrp),
  }));
}

/** Units of an item in a store after this transaction's changes (H1 register running balance). */
export async function itemQty(tx: Tx, storeId: string, itemId: string): Promise<number> {
  const r = await tx.stockBalance.aggregate({ where: { storeId, itemId }, _sum: { qty: true } });
  return r._sum.qty ?? 0;
}

export type BatchView = {
  id: string;
  itemId: string;
  batchNo: string;
  expiry: string;
  mrp: number;
  purchaseRate: number;
};
const toBatch = (b: Prisma.StockBatchGetPayload<object>): BatchView => ({
  id: b.id,
  itemId: b.itemId,
  batchNo: b.batchNo,
  expiry: day(b.expiry),
  mrp: n(b.mrp),
  purchaseRate: n(b.purchaseRate),
});

export async function batchesByIds(ids: readonly string[], db: Tx = prisma) {
  if (!ids.length) return new Map<string, BatchView>();
  const rows = await db.stockBatch.findMany({ where: { id: { in: [...new Set(ids)] } } });
  return new Map(rows.map((r) => [r.id, toBatch(r)]));
}

export async function batchByNo(itemId: string, batchNo: string): Promise<BatchView | null> {
  const row = await prisma.stockBatch.findUnique({
    where: { itemId_batchNo: { itemId, batchNo: batchNo.trim().toUpperCase() } },
  });
  return row ? toBatch(row) : null;
}

/**
 * FEFO suggestion for `qty` units of an item from the main store (spec W2 / BR-04): the earliest expiry first,
 * skipping expired and near-expiry batches (setting pharmacy.minShelfDaysAtSale).
 */
export async function fefo(itemId: string, qty: number, db: Tx = prisma) {
  const item = (await itemsByIds([itemId], db)).get(itemId);
  if (!item) throw itemNotFound();
  const store = await mainStoreId(db);
  const { isSellable } = await saleCutoff();
  const stock = await batchStock(db, store, itemId);
  const pick = fefoPick(stock, qty, isSellable);
  const mrpOf = new Map(stock.map((b) => [b.batchId, b.mrp]));
  return {
    item: { id: item.id, code: item.code, name: item.name, schedule: item.schedule },
    qty,
    available: pick.available,
    short: pick.short,
    picks: pick.picks.map((p) => ({ ...p, mrp: mrpOf.get(p.batchId)! })),
  };
}

// ================================================================================================================
// GRN (goods received)
// ================================================================================================================

const grnInclude = { lines: { orderBy: { sortOrder: 'asc' } } } as const satisfies Prisma.StockGrnInclude;
type GrnRow = Prisma.StockGrnGetPayload<{ include: typeof grnInclude }>;

async function toGrn(g: GrnRow) {
  const [supplier, items] = await Promise.all([
    prisma.stockSupplier.findUnique({ where: { id: g.supplierId }, select: { id: true, name: true } }),
    itemsByIds(g.lines.map((l) => l.itemId)),
  ]);
  return {
    ...grnSummary(g, supplier),
    lines: g.lines.map((l) => ({
      id: l.id,
      itemId: l.itemId,
      itemName: items.get(l.itemId)?.name ?? '-',
      batchNo: l.batchNo,
      expiry: day(l.expiry),
      qty: l.qty,
      freeQty: l.freeQty,
      rate: n(l.rate),
      mrp: n(l.mrp),
      gstRateBp: l.gstRateBp,
      taxable: n(l.taxable),
      gst: n(l.gst),
      amount: n(l.amount),
      batchId: l.batchId,
    })),
  };
}
const grnSummary = (g: Prisma.StockGrnGetPayload<object>, supplier: { id: string; name: string } | null) => ({
  id: g.id,
  grnNo: g.grnNo,
  supplier: supplier ?? { id: g.supplierId, name: '-' },
  invoiceNo: g.invoiceNo,
  invoiceDate: day(g.invoiceDate),
  status: g.status,
  taxable: n(g.taxable),
  gst: n(g.gst),
  total: n(g.total),
  note: g.note,
  createdById: g.createdById,
  finalizedAt: g.finalizedAt ? iso(g.finalizedAt) : null,
  cancelReason: g.cancelReason,
  createdAt: iso(g.createdAt),
});

export async function getGrn(id: string, db: Tx = prisma) {
  const row = await db.stockGrn.findUnique({ where: { id }, include: grnInclude });
  if (!row) throw notFound('GRN_NOT_FOUND', 'GRN not found.');
  return toGrn(row);
}

export async function listGrns(q: In<typeof S.GrnListQuery>) {
  const where = { status: q.status, supplierId: q.supplierId };
  const [rows, total] = await Promise.all([
    prisma.stockGrn.findMany({ where, orderBy: { createdAt: 'desc' }, ...pageArgs(q) }),
    prisma.stockGrn.count({ where }),
  ]);
  const suppliers = await prisma.stockSupplier.findMany({
    where: { id: { in: [...new Set(rows.map((r) => r.supplierId))] } },
    select: { id: true, name: true },
  });
  const byId = new Map(suppliers.map((s) => [s.id, s]));
  return {
    items: rows.map((r) => grnSummary(r, byId.get(r.supplierId) ?? null)),
    total,
    page: q.page,
    pageSize: q.pageSize,
  };
}

type GrnInput = In<typeof S.SaveGrn>;

/**
 * Checks GRN lines (spec BR-17 and the purchase rules): the item exists and is active, the expiry leaves at least
 * stock.minShelfDaysAtGrn days, and the MRP is not below the purchase rate. Returns the lines with GST rate and money.
 */
async function checkGrnLines(input: GrnInput) {
  const items = await itemsByIds(input.lines.map((l) => l.itemId));
  const minDays = await getAppSetting('stock.minShelfDaysAtGrn');
  const earliest = addDays(dateIST(), minDays);
  const lines = input.lines.map((l, i) => {
    const at = (f: string) => `body.lines.${i}.${f}`;
    const item = items.get(l.itemId);
    if (!item)
      throw unprocessable('ITEM_NOT_FOUND', 'Item not found.', [
        { path: at('itemId'), message: 'Not found' },
      ]);
    if (!item.isActive) {
      throw unprocessable('ITEM_INACTIVE', `${item.name} is inactive.`, [
        { path: at('itemId'), message: 'Inactive' },
      ]);
    }
    if (l.expiry < earliest) {
      throw unprocessable(
        'SHORT_EXPIRY',
        `${item.name} batch ${l.batchNo} expires on ${l.expiry}: stock must have at least ${minDays} days of shelf life.`,
        [{ path: at('expiry'), message: `Expires before ${earliest}` }],
      );
    }
    if (l.mrp < l.rate) {
      throw unprocessable('MRP_BELOW_RATE', `${item.name}: the MRP is below the purchase rate.`, [
        { path: at('mrp'), message: 'Below the purchase rate' },
      ]);
    }
    return { ...l, gstRateBp: l.gstRateBp ?? item.gstRateBp };
  });
  return { lines, totals: grnTotals(lines) };
}

async function writeGrnLines(tx: Tx, grnId: string, checked: Awaited<ReturnType<typeof checkGrnLines>>) {
  await tx.stockGrnLine.createMany({
    data: checked.lines.map((l, k) => ({
      grnId,
      itemId: l.itemId,
      batchNo: l.batchNo,
      expiry: stringToDbDate(l.expiry),
      qty: l.qty,
      freeQty: l.freeQty,
      rate: BigInt(l.rate),
      mrp: BigInt(l.mrp),
      gstRateBp: l.gstRateBp,
      taxable: BigInt(checked.totals.lines[k]!.taxable),
      gst: BigInt(checked.totals.lines[k]!.gst),
      amount: BigInt(checked.totals.lines[k]!.amount),
      sortOrder: k + 1,
    })),
  });
}

const duplicateInvoice = () =>
  conflict('DUPLICATE_SUPPLIER_INVOICE', "This supplier's invoice is already entered on another GRN.");

export async function createGrn(input: GrnInput, meta: Meta) {
  await activeSupplier(input.supplierId);
  const checked = await checkGrnLines(input);
  const store = await mainStoreId();
  try {
    const id = await prisma.$transaction(async (tx) => {
      const g = await tx.stockGrn.create({
        data: {
          supplierId: input.supplierId,
          storeId: store,
          invoiceNo: input.invoiceNo,
          invoiceDate: stringToDbDate(input.invoiceDate),
          note: input.note ?? null,
          taxable: BigInt(checked.totals.taxable),
          gst: BigInt(checked.totals.gst),
          total: BigInt(checked.totals.total),
          createdById: meta.actorId,
        },
      });
      await writeGrnLines(tx, g.id, checked);
      await audit(tx, {
        ...meta,
        action: 'create',
        entity: 'stock_grn',
        entityId: g.id,
        after: { invoiceNo: input.invoiceNo, total: checked.totals.total, lines: input.lines.length },
      });
      return g.id;
    });
    return getGrn(id);
  } catch (err) {
    if (isUnique(err)) throw duplicateInvoice();
    throw err;
  }
}

async function lockGrn(tx: Tx, id: string) {
  const rows = await tx.$queryRaw<
    { id: string }[]
  >`SELECT id::text AS id FROM stock_grns WHERE id = ${id}::uuid FOR UPDATE`;
  if (!rows[0]) throw notFound('GRN_NOT_FOUND', 'GRN not found.');
  const g = await tx.stockGrn.findUniqueOrThrow({ where: { id }, include: grnInclude });
  if (g.status !== 'DRAFT') {
    throw conflict(
      'INVALID_STATUS',
      g.status === 'FINAL' ? 'This GRN is already posted to stock.' : 'This GRN is cancelled.',
    );
  }
  return g;
}

/** Replaces a draft's header and lines (a draft is not yet stock; its lines may be rewritten). */
export async function updateGrn(id: string, input: GrnInput, meta: Meta) {
  await activeSupplier(input.supplierId);
  const checked = await checkGrnLines(input);
  try {
    await prisma.$transaction(async (tx) => {
      const before = await lockGrn(tx, id);
      await tx.stockGrnLine.deleteMany({ where: { grnId: id } });
      await tx.stockGrn.update({
        where: { id },
        data: {
          supplierId: input.supplierId,
          invoiceNo: input.invoiceNo,
          invoiceDate: stringToDbDate(input.invoiceDate),
          note: input.note ?? null,
          taxable: BigInt(checked.totals.taxable),
          gst: BigInt(checked.totals.gst),
          total: BigInt(checked.totals.total),
        },
      });
      await writeGrnLines(tx, id, checked);
      await audit(tx, {
        ...meta,
        action: 'update',
        entity: 'stock_grn',
        entityId: id,
        before: { invoiceNo: before.invoiceNo, total: n(before.total), lines: before.lines.length },
        after: { invoiceNo: input.invoiceNo, total: checked.totals.total, lines: input.lines.length },
      });
    });
  } catch (err) {
    if (isUnique(err)) throw duplicateInvoice();
    throw err;
  }
  return getGrn(id);
}

/**
 * Posts a draft GRN to stock (spec W8 / M11 GRN): number GRN/…, each line's batch found or created (same item +
 * batch no. must have the same expiry and MRP: 422 BATCH_DETAILS_DIFFER), qty + free qty added to the main store,
 * one PURCHASE ledger row per line. All or nothing.
 */
export async function finalizeGrn(id: string, meta: Meta) {
  const draft = await prisma.stockGrn.findUnique({ where: { id }, include: grnInclude });
  if (!draft) throw notFound('GRN_NOT_FOUND', 'GRN not found.');
  // the shelf-life rule again: a draft may have waited for days
  await checkGrnLines({
    supplierId: draft.supplierId,
    invoiceNo: draft.invoiceNo,
    invoiceDate: day(draft.invoiceDate),
    note: draft.note ?? undefined,
    lines: draft.lines.map((l) => ({
      itemId: l.itemId,
      batchNo: l.batchNo,
      expiry: day(l.expiry),
      qty: l.qty,
      freeQty: l.freeQty,
      rate: n(l.rate),
      mrp: n(l.mrp),
      gstRateBp: l.gstRateBp,
    })),
  });

  await prisma.$transaction(async (tx) => {
    const g = await lockGrn(tx, id);
    // Batches: create the new ones in one INSERT (an existing batch is left as it is), then read them all.
    await tx.stockBatch.createMany({
      data: g.lines.map((l) => ({
        itemId: l.itemId,
        batchNo: l.batchNo,
        expiry: l.expiry,
        mrp: l.mrp,
        purchaseRate: l.rate,
        supplierId: g.supplierId,
      })),
      skipDuplicates: true,
    });
    const batches = await tx.stockBatch.findMany({
      where: { OR: g.lines.map((l) => ({ itemId: l.itemId, batchNo: l.batchNo })) },
    });
    const batchOf = new Map(batches.map((b) => [`${b.itemId}|${b.batchNo}`, b]));
    const now = new Date();
    const grnNo = await next(tx, 'GRN', now);
    for (const [k, l] of g.lines.entries()) {
      const b = batchOf.get(`${l.itemId}|${l.batchNo}`)!;
      if (day(b.expiry) !== day(l.expiry) || b.mrp !== l.mrp) {
        throw unprocessable(
          'BATCH_DETAILS_DIFFER',
          `Batch ${l.batchNo} is already in stock with expiry ${day(b.expiry)} and MRP ${n(b.mrp)} paise. ` +
            'Check the pack; a different expiry or MRP needs its own batch number.',
          [{ path: `lines.${k}.batchNo`, message: 'Expiry or MRP differs from the stock' }],
        );
      }
      await tx.stockGrnLine.update({ where: { id: l.id }, data: { batchId: b.id } });
      await moveStock(
        tx,
        {
          storeId: g.storeId,
          batchId: b.id,
          itemId: l.itemId,
          qty: l.qty + l.freeQty,
          type: 'PURCHASE',
          refType: 'GRN',
          refId: g.id,
          note: grnNo,
        },
        meta,
      );
    }
    await tx.stockGrn.update({
      where: { id },
      data: { status: 'FINAL', grnNo, finalizedAt: now, finalizedById: meta.actorId },
    });
    await audit(tx, {
      ...meta,
      action: 'finalize',
      entity: 'stock_grn',
      entityId: id,
      before: { status: 'DRAFT' },
      after: { status: 'FINAL', grnNo, total: n(g.total), lines: g.lines.length },
    });
  }, STOCK_TX);
  return getGrn(id);
}

export async function cancelGrn(id: string, input: In<typeof S.CancelGrn>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    await lockGrn(tx, id);
    await tx.stockGrn.update({
      where: { id },
      data: { status: 'CANCELLED', cancelReason: input.reason, cancelledAt: new Date() },
    });
    await audit(tx, {
      ...meta,
      action: 'cancel',
      entity: 'stock_grn',
      entityId: id,
      before: { status: 'DRAFT' },
      after: { status: 'CANCELLED', reason: input.reason },
    });
  });
  return getGrn(id);
}

// ================================================================================================================
// Purchase returns, adjustments, expiry write-offs
// ================================================================================================================

const prInclude = { lines: true } as const satisfies Prisma.StockPurchaseReturnInclude;
type PrRow = Prisma.StockPurchaseReturnGetPayload<{ include: typeof prInclude }>;

async function toPurchaseReturns(rows: readonly PrRow[]) {
  const [suppliers, batches] = await Promise.all([
    prisma.stockSupplier.findMany({
      where: { id: { in: [...new Set(rows.map((r) => r.supplierId))] } },
      select: { id: true, name: true },
    }),
    batchesByIds(rows.flatMap((r) => r.lines.map((l) => l.batchId))),
  ]);
  const items = await itemsByIds([...batches.values()].map((b) => b.itemId));
  const sup = new Map(suppliers.map((s) => [s.id, s]));
  return rows.map((r) => ({
    id: r.id,
    returnNo: r.returnNo,
    supplier: sup.get(r.supplierId) ?? { id: r.supplierId, name: '-' },
    reason: r.reason,
    total: n(r.total),
    lines: r.lines.map((l) => {
      const b = batches.get(l.batchId);
      return {
        batchId: l.batchId,
        itemName: (b && items.get(b.itemId)?.name) ?? '-',
        batchNo: b?.batchNo ?? '-',
        qty: l.qty,
        rate: n(l.rate),
        amount: n(l.amount),
      };
    }),
    createdById: r.createdById,
    createdAt: iso(r.createdAt),
  }));
}

export async function listPurchaseReturns(q: In<typeof S.PurchaseReturnListQuery>) {
  const where = { supplierId: q.supplierId };
  const [rows, total] = await Promise.all([
    prisma.stockPurchaseReturn.findMany({
      where,
      include: prInclude,
      orderBy: { createdAt: 'desc' },
      ...pageArgs(q),
    }),
    prisma.stockPurchaseReturn.count({ where }),
  ]);
  return { items: await toPurchaseReturns(rows), total, page: q.page, pageSize: q.pageSize };
}

/** Units sent back to a supplier (expired, damaged, wrong supply), valued at the batch's purchase rate. */
export async function createPurchaseReturn(input: In<typeof S.CreatePurchaseReturn>, meta: Meta) {
  await activeSupplier(input.supplierId);
  const batches = await batchesByIds(input.lines.map((l) => l.batchId));
  const lines = input.lines.map((l, i) => {
    const b = batches.get(l.batchId);
    if (!b) {
      throw unprocessable('BATCH_NOT_FOUND', 'Batch not found.', [
        { path: `body.lines.${i}.batchId`, message: 'Not found' },
      ]);
    }
    return { ...l, batch: b, amount: l.qty * b.purchaseRate };
  });
  const store = await mainStoreId();
  const id = await prisma.$transaction(async (tx) => {
    const returnId = newId();
    const returnNo = await next(tx, 'PURCHASE_RETURN');
    await tx.stockPurchaseReturn.create({
      data: {
        id: returnId,
        returnNo,
        supplierId: input.supplierId,
        storeId: store,
        reason: input.reason,
        total: BigInt(lines.reduce((a, l) => a + l.amount, 0)),
        createdById: meta.actorId,
        lines: {
          create: lines.map((l) => ({
            batchId: l.batchId,
            qty: l.qty,
            rate: BigInt(l.batch.purchaseRate),
            amount: BigInt(l.amount),
          })),
        },
      },
    });
    for (const [i, l] of lines.entries()) {
      await moveStock(
        tx,
        {
          storeId: store,
          batchId: l.batchId,
          itemId: l.batch.itemId,
          qty: -l.qty,
          type: 'PURCHASE_RETURN',
          refType: 'PURCHASE_RETURN',
          refId: returnId,
          note: input.reason,
          onShort: () =>
            new AppError(
              409,
              'INSUFFICIENT_STOCK',
              `Batch ${l.batch.batchNo} has fewer than ${l.qty} units.`,
              [{ path: `body.lines.${i}.qty`, message: 'More than in stock' }],
            ),
        },
        meta,
      );
    }
    await audit(tx, {
      ...meta,
      action: 'create',
      entity: 'stock_purchase_return',
      entityId: returnId,
      after: {
        returnNo,
        reason: input.reason,
        lines: lines.map((l) => ({ batchId: l.batchId, qty: l.qty })),
      },
    });
    return returnId;
  }, STOCK_TX);
  const row = await prisma.stockPurchaseReturn.findUniqueOrThrow({ where: { id }, include: prInclude });
  return (await toPurchaseReturns([row]))[0]!;
}

type LedgerRow = Prisma.StockLedgerGetPayload<object>;
async function toLedger(rows: readonly LedgerRow[]) {
  const batches = await batchesByIds(rows.map((r) => r.batchId));
  return rows.map((r) => ({
    id: r.id,
    storeId: r.storeId,
    batchId: r.batchId,
    batchNo: batches.get(r.batchId)?.batchNo ?? '-',
    itemId: r.itemId,
    type: r.type,
    qty: r.qty,
    balanceAfter: r.balanceAfter,
    refType: r.refType,
    refId: r.refId,
    note: r.note,
    byId: r.byId,
    at: iso(r.at),
  }));
}

async function oneMovement(
  batchId: string,
  build: (b: BatchView) => Omit<Movement, 'storeId' | 'batchId' | 'itemId' | 'refId' | 'refType'>,
  meta: Meta,
  action: string,
) {
  const b = (await batchesByIds([batchId])).get(batchId);
  if (!b) throw batchNotFound();
  const m = build(b);
  const store = await mainStoreId();
  const refId = newId();
  const ledgerId = await prisma.$transaction(async (tx) => {
    await moveStock(
      tx,
      { ...m, storeId: store, batchId, itemId: b.itemId, refType: 'ADJUSTMENT', refId },
      meta,
    );
    const row = await tx.stockLedger.findFirstOrThrow({ where: { refId, batchId } });
    await audit(tx, {
      ...meta,
      action,
      entity: 'stock_batch',
      entityId: batchId,
      after: { type: m.type, qty: m.qty, balanceAfter: row.balanceAfter, note: m.note ?? null },
    });
    return row.id;
  });
  const row = await prisma.stockLedger.findUniqueOrThrow({ where: { id: ledgerId } });
  return (await toLedger([row]))[0]!;
}

/** A counted difference (found / lost / damaged) with its reason (spec BR-18; approval above a value: later). */
export function adjustStock(input: In<typeof S.Adjust>, meta: Meta) {
  return oneMovement(
    input.batchId,
    (b) => ({
      qty: input.qty,
      type: 'ADJUST',
      note: input.reason,
      onShort: () =>
        new AppError(409, 'INSUFFICIENT_STOCK', `Batch ${b.batchNo} has fewer than ${-input.qty} units.`, [
          { path: 'body.qty', message: 'More than in stock' },
        ]),
    }),
    meta,
    'adjust',
  );
}

/** Takes what is left of an expired batch out of sellable stock (spec F9: expired stock is blocked, then destroyed). */
export async function writeOffExpired(input: In<typeof S.WriteOff>, meta: Meta) {
  const b = (await batchesByIds([input.batchId])).get(input.batchId);
  if (!b) throw batchNotFound();
  if (b.expiry > dateIST()) {
    throw unprocessable('NOT_EXPIRED', `Batch ${b.batchNo} expires on ${b.expiry}; it has not expired yet.`);
  }
  const store = await mainStoreId();
  const bal = await prisma.stockBalance.findUnique({
    where: { storeId_batchId: { storeId: store, batchId: input.batchId } },
  });
  if (!bal || bal.qty === 0) throw conflict('INSUFFICIENT_STOCK', 'Nothing of this batch is left in stock.');
  return oneMovement(
    input.batchId,
    () => ({
      qty: -bal.qty,
      type: 'EXPIRE',
      note: input.reason ?? 'Expired',
      // someone sold or adjusted it in between: ask to retry with the new figure
      onShort: () => conflict('STOCK_CHANGED', 'The stock of this batch just changed. Try again.'),
    }),
    meta,
    'write_off',
  );
}

export async function listLedger(q: In<typeof S.LedgerQuery>) {
  const rows = await prisma.stockLedger.findMany({
    where: { itemId: q.itemId, batchId: q.batchId, storeId: q.storeId },
    orderBy: [{ at: 'desc' }, { id: 'desc' }],
    take: q.limit,
  });
  return { items: await toLedger(rows) };
}

// ================================================================================================================
// Reports (main store)
// ================================================================================================================

const balanceInclude = { batch: { include: { item: true } } } as const satisfies Prisma.StockBalanceInclude;
type BalanceRow = Prisma.StockBalanceGetPayload<{ include: typeof balanceInclude }>;
const batchRow = (r: BalanceRow) => ({
  batchId: r.batchId,
  batchNo: r.batch.batchNo,
  expiry: day(r.batch.expiry),
  mrp: n(r.batch.mrp),
  purchaseRate: n(r.batch.purchaseRate),
  qty: r.qty,
});

/** Stock by item with its batches (earliest expiry first). */
export async function stockByItem(q: In<typeof S.StockQuery>) {
  const store = q.storeId ?? (await mainStoreId());
  const where: Prisma.StockItemWhereInput = {
    ...(q.search
      ? {
          OR: [
            { code: contains(q.search) },
            { name: contains(q.search) },
            { genericName: contains(q.search) },
          ],
        }
      : {}),
    ...(q.includeEmpty === 'true'
      ? {}
      : { batches: { some: { balances: { some: { storeId: store, qty: { gt: 0 } } } } } }),
  };
  const [items, total] = await Promise.all([
    prisma.stockItem.findMany({ where, orderBy: { name: 'asc' }, ...pageArgs(q) }),
    prisma.stockItem.count({ where }),
  ]);
  const balances = await prisma.stockBalance.findMany({
    where: { storeId: store, itemId: { in: items.map((i) => i.id) }, qty: { gt: 0 } },
    include: balanceInclude,
  });
  return {
    items: items.map((i) => {
      const mine = balances
        .filter((b) => b.itemId === i.id)
        .map(batchRow)
        .sort((a, b) => (a.expiry < b.expiry ? -1 : a.expiry > b.expiry ? 1 : 0));
      return {
        item: { id: i.id, code: i.code, name: i.name, unit: i.unit, schedule: i.schedule },
        qty: mine.reduce((a, b) => a + b.qty, 0),
        value: mine.reduce((a, b) => a + b.qty * b.purchaseRate, 0),
        batches: mine,
      };
    }),
    total,
    page: q.page,
    pageSize: q.pageSize,
  };
}

async function expiryRows(expiry: Prisma.DateTimeFilter) {
  const store = await mainStoreId();
  const today = dateIST();
  const rows = await prisma.stockBalance.findMany({
    where: { storeId: store, qty: { gt: 0 }, batch: { expiry } },
    include: balanceInclude,
    orderBy: { batch: { expiry: 'asc' } },
    take: 1000,
  });
  return rows.map((r) => {
    const b = batchRow(r);
    return {
      item: { id: r.batch.item.id, code: r.batch.item.code, name: r.batch.item.name },
      ...b,
      daysLeft: daysBetween(today, b.expiry),
      value: b.qty * b.purchaseRate,
    };
  });
}

/** Batches still in stock that expire after today and within `days` days (spec F9: 90 / 60 / 30). */
export async function nearExpiry(q: In<typeof S.NearExpiryQuery>) {
  const days = q.days ?? (await getAppSetting('pharmacy.nearExpiryDays'));
  const today = dateIST();
  const items = await expiryRows({ gt: stringToDbDate(today), lte: stringToDbDate(addDays(today, days)) });
  return { days, items };
}

/** Batches in stock whose expiry date has come (expiry on or before today): to write off or return. */
export async function expired() {
  return { items: await expiryRows({ lte: stringToDbDate(dateIST()) }) };
}

/** Active items with a reorder level whose sellable (unexpired) stock is at or below it. */
export async function reorderList() {
  const store = await mainStoreId();
  const today = stringToDbDate(dateIST());
  const items = await prisma.stockItem.findMany({
    where: { isActive: true, reorderLevel: { gt: 0 } },
    orderBy: { name: 'asc' },
  });
  const sums = await prisma.stockBalance.groupBy({
    by: ['itemId'],
    where: { storeId: store, itemId: { in: items.map((i) => i.id) }, batch: { expiry: { gt: today } } },
    _sum: { qty: true },
  });
  const qtyOf = new Map(sums.map((s) => [s.itemId, s._sum.qty ?? 0]));
  return {
    items: items
      .map((i) => ({ i, qty: qtyOf.get(i.id) ?? 0 }))
      .filter(({ i, qty }) => qty <= i.reorderLevel)
      .map(({ i, qty }) => ({
        item: { id: i.id, code: i.code, name: i.name, unit: i.unit },
        reorderLevel: i.reorderLevel,
        qty,
        shortBy: i.reorderLevel - qty,
      })),
  };
}
