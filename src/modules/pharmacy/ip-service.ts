// Inpatient pharmacy (spec M05 IP parts, step A13).
//
// One document type carries every delivery out of a pharmacy store, the "indent" (spec indent entity):
//   PATIENT    verified medication orders for one patient (STAT / new orders), created already picked
//   CART_FILL  the daily 24-hour supply for one patient (one per admission per day), created already picked
//   FLOOR_STOCK / CRASH_CART  a ward's own stock, raised by the ward sister
//   TRANSFER   store to store
// Steps: RAISED → PICKED → CHECKED → DISPATCHED → RECEIVED (PARTIAL when something did not arrive).
//   - dispatch: the stock leaves the sending store (ISSUE for a patient, TRANSFER_OUT for a store); Schedule X /
//     NDPS needs a second pharmacist's sign
//   - receive (ward scan of the bag): a patient issue is charged for what arrived (billing addCharge, source
//     PHARMACY_IP + pick id, so a retry never charges twice); a store delivery goes into the receiving store
//   - what did not arrive is resolved by the pharmacy: back into stock, or recorded as lost
// Returns: the nurse asks, the pharmacist accepts line by line; resaleable units go back into stock and every
// accepted unit is credited once on the patient's charge (billing creditCharge, source = the return line).
// Orders, admissions and wards come from the emr / ipd services; stock moves only through stock's moveStock.
import type { z } from 'zod';
import { Prisma, type PharmacyIndentType } from '../../generated/prisma/client.js';
import { audit } from '../../lib/audit.js';
import { AppError, conflict, forbidden, notFound, unprocessable } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { toPaise } from '../../lib/money.js';
import { next } from '../../lib/numbering.js';
import { prisma, type Tx } from '../../lib/prisma.js';
import { addDays, dateIST, dbDateToString, istInstant, stringToDbDate } from '../../lib/time.js';
import { verifyWitness } from '../auth/service.js';
import { addCharge, creditCharge } from '../billing/service.js';
import { medicationOrdersForPharmacy, type MedicationOrderForPharmacy } from '../emr/ip-service.js';
import {
  activeAdmissionsForEmr,
  admissionBriefs,
  admissionForEmr,
  markChecklistItemDone,
  wardsByIds,
} from '../ipd/service.js';
import { givenDoseCounts } from '../nursing/mar.js';
import { courseEnd, marSchedule, parseOrderFrequency } from '../nursing/rules.js';
import { patientBriefs } from '../patient/service.js';
import { getAppSetting } from '../settings/service.js';
import { fefoPick } from '../stock/rules.js';
import {
  STOCK_TX,
  batchStock,
  batchesByIds,
  createStore,
  getStore,
  itemIdsBySchedule,
  itemLedgerWithBalance,
  itemsByIds,
  listStores,
  mainStoreId,
  moveStock,
  storeItemQty,
  storesByIds,
  updateStore,
  type StockItemView,
  type StoreView,
} from '../stock/service.js';
import { userNames } from '../users/service.js';
import {
  byWaiting,
  cartFillQty,
  cartFillWindow,
  defaultUnitsPerDose,
  lastCutoff,
  needsWitness,
  parShortfall,
  rateFromMrp,
  REGISTER_SCHEDULES,
  statClock,
  usableForCourse,
  type RegisterType,
} from './ip-rules.js';
import type * as S from './ip-schemas.js';

type In<T extends z.ZodType> = z.output<T>;
export type Meta = { actorId: string; ip?: string | null; requestId?: string | null };

const iso = (d: Date) => d.toISOString();
const isoOrNull = (d: Date | null) => (d ? d.toISOString() : null);
const n = (v: bigint) => toPaise(v);
const day = (d: Date) => dbDateToString(d);
const person = (names: Map<string, string>, id: string) => ({ id, name: names.get(id) ?? '-' });
const personOrNull = (names: Map<string, string>, id: string | null) => (id ? person(names, id) : null);
const itemBrief = (i: StockItemView) => ({
  id: i.id,
  code: i.code,
  name: i.name,
  unit: i.unit,
  schedule: i.schedule,
  barcode: i.barcode,
});
const isUnique = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';

/** Billing sources: a patient's medicine charge (per pick / ward-use batch) and its return credit (per line). */
const CHARGE_SOURCE = 'PHARMACY_IP';
const CREDIT_SOURCE = 'PHARMACY_IP_RETURN';
/** Stock ledger references written by this module (the controlled registers join on them). */
const REF = {
  dispatch: 'PHARMACY_INDENT',
  receipt: 'PHARMACY_INDENT_RECEIPT',
  restock: 'PHARMACY_INDENT_RESTOCK',
  ret: 'PHARMACY_IP_RETURN',
  wardUse: 'PHARMACY_WARD_USE',
  wastage: 'PHARMACY_WASTAGE',
} as const;
const PATIENT_TYPES: readonly PharmacyIndentType[] = ['PATIENT', 'CART_FILL'];
const isPatientType = (t: PharmacyIndentType) => PATIENT_TYPES.includes(t);
/** Not finished: still to go out, on the way, or with units not resolved. */
const OPEN_STATUSES = ['RAISED', 'PICKED', 'CHECKED', 'DISPATCHED', 'PARTIAL'] as const;
const CONTROLLED: readonly string[] = REGISTER_SCHEDULES;

const indentNotFound = () => notFound('INDENT_NOT_FOUND', 'Issue / indent not found.');
const invalidState = (detail: string) => conflict('INVALID_STATE', detail);
const shortStock = (item: StockItemView, available: number, path?: string) =>
  new AppError(
    409,
    'INSUFFICIENT_STOCK',
    `Only ${available} ${item.unit}(s) of ${item.name} are in stock for this.`,
    path ? [{ path, message: `${available} available` }] : undefined,
  );

// ================================================================================================================
// Stores and par levels
// ================================================================================================================

type WardBrief = { id: string; code: string; name: string };
const storeView = (s: StoreView, wards: Map<string, WardBrief>) => ({
  id: s.id,
  code: s.code,
  name: s.name,
  type: s.type,
  isMain: s.isMain,
  ward: s.wardId ? (wards.get(s.wardId) ?? { id: s.wardId, code: '-', name: '-' }) : null,
  hasControlled: s.hasControlled,
  isConsignment: s.isConsignment,
  isActive: s.isActive,
  createdAt: s.createdAt,
});
async function storeViews(rows: readonly StoreView[]) {
  const wards = await wardsByIds(rows.flatMap((r) => (r.wardId ? [r.wardId] : [])));
  return rows.map((r) => storeView(r, wards));
}

export async function stores(q: In<typeof S.StoreListQuery>) {
  return { items: await storeViews(await listStores(q)) };
}

export async function addStore(input: In<typeof S.CreateStore>, meta: Meta) {
  if (input.type === 'WARD' && input.wardId && !(await wardsByIds([input.wardId])).size) {
    throw unprocessable('WARD_NOT_FOUND', 'Ward not found.', [{ path: 'body.wardId', message: 'Not found' }]);
  }
  const s = await createStore(input, meta);
  return (await storeViews([s]))[0]!;
}

export async function changeStore(id: string, input: In<typeof S.UpdateStore>, meta: Meta) {
  const s = await updateStore(id, input, meta);
  return (await storeViews([s]))[0]!;
}

/** An active store that may send stock (not a ward's floor stock); the main store when none is given. */
async function sendingStore(id: string | undefined, path: string): Promise<StoreView> {
  const s = await getStore(id ?? (await mainStoreId()));
  if (!s.isActive)
    throw unprocessable('STORE_INACTIVE', `${s.name} is inactive.`, [{ path, message: 'Inactive' }]);
  if (s.type === 'WARD') {
    throw unprocessable('STORE_NOT_ALLOWED', 'A ward floor-stock store does not send stock.', [
      { path, message: 'Ward store' },
    ]);
  }
  return s;
}
async function activeStore(id: string, path: string): Promise<StoreView> {
  const s = await getStore(id);
  if (!s.isActive)
    throw unprocessable('STORE_INACTIVE', `${s.name} is inactive.`, [{ path, message: 'Inactive' }]);
  return s;
}

export async function parLevels(storeId: string) {
  await getStore(storeId);
  const rows = await prisma.pharmacyParLevel.findMany({ where: { storeId } });
  const ids = rows.map((r) => r.itemId);
  const [items, onHand] = await Promise.all([itemsByIds(ids), storeItemQty(storeId, ids)]);
  return {
    storeId,
    items: rows
      .filter((r) => items.has(r.itemId))
      .map((r) => {
        const have = onHand.get(r.itemId) ?? 0;
        return {
          item: itemBrief(items.get(r.itemId)!),
          parQty: r.parQty,
          onHand: have,
          shortfall: Math.max(0, r.parQty - have),
        };
      })
      .sort((a, b) => a.item.name.localeCompare(b.item.name)),
  };
}

export async function setParLevels(storeId: string, input: In<typeof S.SetParLevels>, meta: Meta) {
  await activeStore(storeId, 'params.id');
  const items = await itemsByIds(input.items.map((i) => i.itemId));
  input.items.forEach((l, i) => {
    if (!items.has(l.itemId)) {
      throw unprocessable('ITEM_NOT_FOUND', 'Item not found.', [
        { path: `body.items.${i}.itemId`, message: 'Not found' },
      ]);
    }
  });
  await prisma.$transaction(async (tx) => {
    for (const l of input.items) {
      if (l.parQty === 0) {
        await tx.pharmacyParLevel.deleteMany({ where: { storeId, itemId: l.itemId } });
      } else {
        await tx.pharmacyParLevel.upsert({
          where: { storeId_itemId: { storeId, itemId: l.itemId } },
          create: { storeId, itemId: l.itemId, parQty: l.parQty, updatedById: meta.actorId },
          update: { parQty: l.parQty, updatedById: meta.actorId },
        });
      }
    }
    await audit(tx, {
      ...meta,
      action: 'set_par',
      entity: 'stock_store',
      entityId: storeId,
      after: { items: input.items },
    });
  });
  return parLevels(storeId);
}

// ================================================================================================================
// Order verification
// ================================================================================================================

type ReviewRow = Prisma.PharmacyOrderReviewGetPayload<object>;
function reviewView(r: ReviewRow, items: Map<string, StockItemView>, names: Map<string, string>) {
  const item = r.itemId ? items.get(r.itemId) : undefined;
  return {
    orderId: r.orderId,
    status: r.status,
    item: item ? itemBrief(item) : null,
    unitsPerDose: r.unitsPerDose,
    note: r.note,
    queryText: r.queryText,
    answerText: r.answerText,
    answeredBy: personOrNull(names, r.answeredById),
    answeredAt: isoOrNull(r.answeredAt),
    reviewedBy: person(names, r.reviewedById),
    reviewedAt: iso(r.reviewedAt),
  };
}
async function oneReviewView(r: ReviewRow) {
  const [items, names] = await Promise.all([
    itemsByIds(r.itemId ? [r.itemId] : []),
    userNames([r.reviewedById, ...(r.answeredById ? [r.answeredById] : [])]),
  ]);
  return reviewView(r, items, names);
}

async function medicationOrder(orderId: string): Promise<MedicationOrderForPharmacy> {
  const [o] = await medicationOrdersForPharmacy({ orderIds: [orderId] });
  if (!o) throw notFound('ORDER_NOT_FOUND', 'Medication order not found.');
  return o;
}
const notActive = (o: MedicationOrderForPharmacy) =>
  conflict('ORDER_NOT_ACTIVE', `Order ${o.orderNo} is ${o.status.toLowerCase()}.`);

/**
 * The pharmacist verifies an order (spec W1 / BR-03): the stock item to dispense (the doctor's own, or the one a
 * generic is mapped to) and how many stock units one dose takes. Verifying again replaces the decision.
 */
export async function verifyOrder(orderId: string, input: In<typeof S.VerifyOrder>, meta: Meta) {
  const o = await medicationOrder(orderId);
  if (o.status !== 'ACTIVE') throw notActive(o);
  const before = await prisma.pharmacyOrderReview.findUnique({ where: { orderId } });
  const itemId = input.itemId ?? before?.itemId ?? o.stockItemId;
  if (!itemId) {
    throw unprocessable('ITEM_REQUIRED', `${o.drugName} names no stock item: choose the item to dispense.`, [
      { path: 'body.itemId', message: 'Required' },
    ]);
  }
  const item = (await itemsByIds([itemId])).get(itemId);
  if (!item || !item.isActive) {
    throw unprocessable('ITEM_NOT_FOUND', 'Item not found or inactive.', [
      { path: 'body.itemId', message: 'Not found' },
    ]);
  }
  const unitsPerDose = input.unitsPerDose ?? before?.unitsPerDose ?? defaultUnitsPerDose(o.dose, o.doseUnit);
  const row = await prisma.$transaction(async (tx) => {
    const data = {
      status: 'VERIFIED' as const,
      itemId,
      unitsPerDose,
      note: input.note,
      reviewedById: meta.actorId,
      reviewedAt: new Date(),
    };
    const r = await tx.pharmacyOrderReview.upsert({
      where: { orderId },
      create: { orderId, admissionId: o.admissionId, patientId: o.patientId, ...data },
      update: data,
    });
    await audit(tx, {
      ...meta,
      action: 'verify',
      entity: 'pharmacy_order_review',
      entityId: orderId,
      before: before
        ? { status: before.status, itemId: before.itemId, unitsPerDose: before.unitsPerDose }
        : null,
      after: { status: r.status, itemId, unitsPerDose, note: input.note },
    });
    return r;
  });
  return oneReviewView(row);
}

/** A question to the doctor (spec F2): the order cannot be issued until it is verified again. */
export async function queryOrder(orderId: string, input: In<typeof S.QueryOrder>, meta: Meta) {
  const o = await medicationOrder(orderId);
  if (o.status !== 'ACTIVE') throw notActive(o);
  const before = await prisma.pharmacyOrderReview.findUnique({ where: { orderId } });
  const row = await prisma.$transaction(async (tx) => {
    const data = {
      status: 'QUERY' as const,
      queryText: input.text,
      answerText: null,
      answeredById: null,
      answeredAt: null,
      reviewedById: meta.actorId,
      reviewedAt: new Date(),
    };
    const r = await tx.pharmacyOrderReview.upsert({
      where: { orderId },
      create: {
        orderId,
        admissionId: o.admissionId,
        patientId: o.patientId,
        itemId: o.stockItemId,
        unitsPerDose: defaultUnitsPerDose(o.dose, o.doseUnit),
        ...data,
      },
      update: data,
    });
    await audit(tx, {
      ...meta,
      action: 'query',
      entity: 'pharmacy_order_review',
      entityId: orderId,
      before: before ? { status: before.status } : null,
      after: { status: 'QUERY', queryText: input.text },
    });
    return r;
  });
  return oneReviewView(row);
}

/** The doctor answers the pharmacist's query; the pharmacist then verifies (or the doctor changes the order). */
export async function answerQuery(orderId: string, input: In<typeof S.QueryOrder>, meta: Meta) {
  await medicationOrder(orderId);
  const row = await prisma.$transaction(async (tx) => {
    const before = await tx.pharmacyOrderReview.findUnique({ where: { orderId } });
    if (!before || before.status !== 'QUERY') {
      throw conflict('NO_OPEN_QUERY', 'The pharmacy has no open question on this order.');
    }
    const r = await tx.pharmacyOrderReview.update({
      where: { orderId },
      data: { answerText: input.text, answeredById: meta.actorId, answeredAt: new Date() },
    });
    await audit(tx, {
      ...meta,
      action: 'answer',
      entity: 'pharmacy_order_review',
      entityId: orderId,
      after: { answerText: input.text },
    });
    return r;
  });
  return oneReviewView(row);
}

// ---- order rows (worklist, admission orders) --------------------------------------------------------------------

/** Units sent per order on issues that were not cancelled. */
async function issuedUnits(orderIds: readonly string[]): Promise<Map<string, number>> {
  if (!orderIds.length) return new Map();
  const lines = await prisma.pharmacyIndentLine.findMany({
    where: { orderId: { in: [...orderIds] }, indent: { status: { not: 'CANCELLED' } } },
    select: { orderId: true, picks: { select: { qty: true } }, qty: true },
  });
  const out = new Map<string, number>();
  for (const l of lines) {
    const units = l.picks.length ? l.picks.reduce((a, p) => a + p.qty, 0) : l.qty;
    out.set(l.orderId!, (out.get(l.orderId!) ?? 0) + units);
  }
  return out;
}

async function orderRows(orders: readonly MedicationOrderForPharmacy[], now: Date) {
  if (!orders.length) return [];
  const ids = orders.map((o) => o.id);
  const [reviews, issued, admissions, limits, cutoff] = await Promise.all([
    prisma.pharmacyOrderReview.findMany({ where: { orderId: { in: ids } } }),
    issuedUnits(ids),
    admissionBriefs(orders.map((o) => o.admissionId)),
    getAppSetting('pharmacy.statTargetMinutes'),
    getAppSetting('pharmacy.cartFillCutoff'),
  ]);
  const reviewOf = new Map(reviews.map((r) => [r.orderId, r]));
  const itemIds = orders.flatMap((o) => {
    const r = reviewOf.get(o.id);
    return [r?.itemId ?? o.stockItemId].filter((x): x is string => !!x);
  });
  const userIds = [
    ...orders.map((o) => o.orderedById),
    ...reviews.flatMap((r) => [r.reviewedById, ...(r.answeredById ? [r.answeredById] : [])]),
  ];
  const [items, names, patients] = await Promise.all([
    itemsByIds(itemIds),
    userNames(userIds),
    patientBriefs(orders.map((o) => o.patientId)),
  ]);
  const cutoffAt = lastCutoff(now, cutoff);
  return orders.map((o) => {
    const r = reviewOf.get(o.id);
    const itemId = r?.itemId ?? o.stockItemId;
    const item = itemId ? items.get(itemId) : undefined;
    const a = admissions.get(o.admissionId);
    const p = patients.get(o.patientId);
    return {
      order: {
        id: o.id,
        orderNo: o.orderNo,
        title: o.title,
        drugName: o.drugName,
        genericName: o.genericName,
        dose: o.dose,
        doseUnit: o.doseUnit,
        route: o.route,
        frequency: o.frequencyText,
        prn: o.prn,
        highRisk: o.highRisk,
        priority: o.priority,
        status: o.status,
        durationDays: o.durationDays,
        instructions: o.instructions,
        warnings: o.warnings,
        orderedBy: person(names, o.orderedById),
        orderedAt: iso(o.orderedAt),
      },
      admission: {
        id: o.admissionId,
        ipNo: a?.ipNo ?? '-',
        ward: a?.ward ?? null,
        bedCode: a?.bedCode ?? null,
      },
      patient: { id: o.patientId, uhid: p?.uhid ?? '-', name: p?.fullName ?? '-' },
      item: item ? itemBrief(item) : null,
      review: r ? reviewView(r, items, names) : null,
      issuedUnits: issued.get(o.id) ?? 0,
      ...statClock(o.orderedAt, now, limits),
      afterCutoff: o.orderedAt > cutoffAt,
    };
  });
}

const isStat = (o: MedicationOrderForPharmacy) =>
  o.priority === 'STAT' || o.frequencyText.toUpperCase() === 'STAT';

/** A patient's medication orders (all statuses) with the pharmacy's review: the doctor sees queries here. */
export async function admissionOrders(admissionId: string) {
  await admissionForEmr(admissionId);
  const orders = await medicationOrdersForPharmacy({ admissionIds: [admissionId] });
  return { items: await orderRows(orders, new Date()) };
}

/**
 * The inpatient pharmacy lanes (spec W4): STAT orders not issued yet, longest waiting first (spec BR-09 clock);
 * other running orders never issued yet; cart fills, floor stock / transfers and patient issues in progress.
 */
export async function worklist(q: In<typeof S.WorklistQuery>) {
  const now = new Date();
  const cutoff = await getAppSetting('pharmacy.cartFillCutoff');
  const cutoffAt = lastCutoff(now, cutoff);
  const want = (lane: NonNullable<typeof q.lane>) => !q.lane || q.lane === lane;

  let stat: Awaited<ReturnType<typeof orderRows>> = [];
  let fresh: Awaited<ReturnType<typeof orderRows>> = [];
  if (want('stat') || want('new')) {
    const admissions = await activeAdmissionsForEmr(q.wardId ? { wardId: q.wardId } : {});
    const orders = await medicationOrdersForPharmacy({
      admissionIds: admissions.map((a) => a.id),
      activeOnly: true,
    });
    const issued = await issuedUnits(orders.map((o) => o.id));
    const waiting = byWaiting(orders.filter((o) => !issued.has(o.id)));
    if (want('stat')) stat = await orderRows(waiting.filter(isStat), now);
    if (want('new'))
      fresh = await orderRows(
        waiting.filter((o) => !isStat(o)),
        now,
      );
  }

  const indentLane = async (types: PharmacyIndentType[]) => {
    const rows = await prisma.pharmacyIndent.findMany({
      where: {
        type: { in: types },
        status: { in: [...OPEN_STATUSES] },
        ...(q.wardId ? { wardId: q.wardId } : {}),
      },
      include: indentInclude,
      orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
      take: 200,
    });
    return indentViews(rows);
  };
  return {
    now: iso(now),
    cutoffAt: iso(cutoffAt),
    nextCutoffAt: iso(new Date(cutoffAt.getTime() + 24 * 3_600_000)),
    stat,
    new: fresh,
    cartFill: want('cartFill') ? await indentLane(['CART_FILL']) : [],
    floorStock: want('floorStock') ? await indentLane(['FLOOR_STOCK', 'CRASH_CART', 'TRANSFER']) : [],
    issues: want('issues') ? await indentLane(['PATIENT']) : [],
  };
}

// ================================================================================================================
// Indents: views and shared helpers
// ================================================================================================================

const indentInclude = {
  lines: { orderBy: { sortOrder: 'asc' }, include: { picks: { orderBy: { id: 'asc' } } } },
} as const satisfies Prisma.PharmacyIndentInclude;
type IndentRow = Prisma.PharmacyIndentGetPayload<{ include: typeof indentInclude }>;
type PickRow = IndentRow['lines'][number]['picks'][number];

const openDiscrepancy = (p: PickRow) => p.receivedQty !== null && p.receivedQty < p.qty && !p.resolution;

async function indentViews(rows: readonly IndentRow[]) {
  if (!rows.length) return [];
  const lines = rows.flatMap((r) => r.lines);
  const picks = lines.flatMap((l) => l.picks);
  const admissionIds = rows.flatMap((r) => (r.admissionId ? [r.admissionId] : []));
  const userIds = rows.flatMap((r) =>
    [r.raisedById, r.pickedById, r.checkedById, r.dispatchedById, r.witnessById, r.receivedById].filter(
      (x): x is string => !!x,
    ),
  );
  const [items, batches, storesById, wards, patients, names, admissions] = await Promise.all([
    itemsByIds(lines.map((l) => l.itemId)),
    batchesByIds(picks.map((p) => p.batchId)),
    storesByIds(rows.flatMap((r) => [r.fromStoreId, ...(r.toStoreId ? [r.toStoreId] : [])])),
    wardsByIds(rows.flatMap((r) => (r.wardId ? [r.wardId] : []))),
    patientBriefs(rows.flatMap((r) => (r.patientId ? [r.patientId] : []))),
    userNames(userIds),
    admissionBriefs(admissionIds),
  ]);
  const storeBrief = (id: string) => {
    const s = storesById.get(id);
    return { id, code: s?.code ?? '-', name: s?.name ?? '-' };
  };
  return rows.map((r) => ({
    id: r.id,
    indentNo: r.indentNo,
    type: r.type,
    status: r.status,
    priority: r.priority,
    fromStore: storeBrief(r.fromStoreId),
    toStore: r.toStoreId ? storeBrief(r.toStoreId) : null,
    ward: r.wardId ? (wards.get(r.wardId) ?? null) : null,
    admission: r.admissionId ? { id: r.admissionId, ipNo: admissions.get(r.admissionId)?.ipNo ?? '-' } : null,
    patient: r.patientId
      ? {
          id: r.patientId,
          uhid: patients.get(r.patientId)?.uhid ?? '-',
          name: patients.get(r.patientId)?.fullName ?? '-',
        }
      : null,
    cartFillDate: r.cartFillDate ? day(r.cartFillDate) : null,
    note: r.note,
    raisedBy: person(names, r.raisedById),
    raisedAt: iso(r.createdAt),
    pickedBy: personOrNull(names, r.pickedById),
    pickedAt: isoOrNull(r.pickedAt),
    checkedBy: personOrNull(names, r.checkedById),
    checkedAt: isoOrNull(r.checkedAt),
    dispatchedBy: personOrNull(names, r.dispatchedById),
    dispatchedAt: isoOrNull(r.dispatchedAt),
    witness: personOrNull(names, r.witnessById),
    receivedBy: personOrNull(names, r.receivedById),
    receivedAt: isoOrNull(r.receivedAt),
    cancelReason: r.cancelReason,
    discrepancy: r.lines.some((l) => l.picks.some(openDiscrepancy)),
    lines: r.lines.map((l) => {
      const item = items.get(l.itemId);
      return {
        id: l.id,
        item: item
          ? itemBrief(item)
          : { id: l.itemId, code: '-', name: '-', unit: 'unit', schedule: 'NONE' as const, barcode: null },
        orderId: l.orderId,
        qty: l.qty,
        picks: l.picks.map((p) => ({
          id: p.id,
          batchId: p.batchId,
          batchNo: batches.get(p.batchId)?.batchNo ?? '-',
          expiry: batches.get(p.batchId)?.expiry ?? '-',
          qty: p.qty,
          receivedQty: p.receivedQty,
          resolution: p.resolution,
          resolveReason: p.resolveReason,
          returnedQty: p.returnedQty,
        })),
      };
    }),
  }));
}

async function loadIndent(id: string, db: Tx = prisma): Promise<IndentRow> {
  const r = await db.pharmacyIndent.findUnique({ where: { id }, include: indentInclude });
  if (!r) throw indentNotFound();
  return r;
}
export async function getIndent(id: string) {
  return (await indentViews([await loadIndent(id)]))[0]!;
}

export async function listIndents(q: In<typeof S.IndentListQuery>) {
  const where: Prisma.PharmacyIndentWhereInput = {
    ...(q.type ? { type: q.type } : {}),
    ...(q.status ? { status: q.status } : {}),
    ...(q.open === 'true' ? { status: { in: [...OPEN_STATUSES] } } : {}),
    ...(q.open === 'false' ? { status: { in: ['RECEIVED', 'CANCELLED'] } } : {}),
    ...(q.wardId ? { wardId: q.wardId } : {}),
    ...(q.admissionId ? { admissionId: q.admissionId } : {}),
    ...(q.storeId ? { OR: [{ fromStoreId: q.storeId }, { toStoreId: q.storeId }] } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.pharmacyIndent.findMany({
      where,
      include: indentInclude,
      orderBy: [{ createdAt: 'desc' }],
      skip: (q.page - 1) * q.pageSize,
      take: q.pageSize,
    }),
    prisma.pharmacyIndent.count({ where }),
  ]);
  return { items: await indentViews(rows), total };
}

type PlannedPick = { batchId: string; qty: number };

/**
 * The batches a line takes (spec FEFO): a chosen batch must be the item's and stay in date past the course end +
 * pharmacy.ipBufferDays (422 EXPIRY_BEFORE_COURSE_END); otherwise the earliest expiry that does, split over batches
 * when needed. Not enough usable stock: 409 INSUFFICIENT_STOCK (or 422 EXPIRY_BEFORE_COURSE_END when the stock is
 * there but expires too soon). Nothing is held: dispatch takes the stock and fails if it has gone.
 */
async function planPicks(
  storeId: string,
  item: StockItemView,
  qty: number,
  opts: { batchId?: string | undefined; courseEnd: string | null; bufferDays: number; path: string },
): Promise<PlannedPick[]> {
  const today = dateIST();
  const usable = (expiry: string) => usableForCourse(expiry, today, opts.courseEnd, opts.bufferDays);
  const stock = await batchStock(prisma, storeId, item.id);
  const tooSoon = () =>
    unprocessable(
      'EXPIRY_BEFORE_COURSE_END',
      `${item.name}: the stock in hand expires before the course ends (+${opts.bufferDays} days). Use a later batch.`,
      [{ path: opts.path, message: 'Expires too soon' }],
    );
  if (opts.batchId) {
    const b = (await batchesByIds([opts.batchId])).get(opts.batchId);
    if (!b || b.itemId !== item.id) {
      throw unprocessable('BATCH_MISMATCH', `That batch is not ${item.name}.`, [
        { path: opts.path, message: 'Wrong batch or medicine' },
      ]);
    }
    if (!usable(b.expiry)) throw tooSoon();
    const have = stock.find((s) => s.batchId === b.id)?.qty ?? 0;
    if (have < qty) throw shortStock(item, have, opts.path);
    return [{ batchId: b.id, qty }];
  }
  const pick = fefoPick(stock, qty, usable);
  if (pick.short) {
    const all = stock.reduce((a, s) => a + s.qty, 0);
    if (all >= qty) throw tooSoon();
    throw shortStock(item, pick.available, opts.path);
  }
  return pick.picks.map((p) => ({ batchId: p.batchId, qty: p.qty }));
}

const courseEndDate = (o: MedicationOrderForPharmacy) => {
  const end = courseEnd({ startAt: o.startAt, stopAt: o.stopAt, durationDays: o.durationDays });
  return end ? dateIST(end) : null;
};

type NewLine = { itemId: string; orderId?: string | null; qty: number; picks?: PlannedPick[] };

/** Writes a new indent with its lines (and picks when already picked), inside the caller's transaction. */
async function writeIndent(
  tx: Tx,
  data: Omit<Prisma.PharmacyIndentUncheckedCreateInput, 'indentNo' | 'lines' | 'picks'>,
  lines: readonly NewLine[],
  meta: Meta,
): Promise<string> {
  const indentNo = await next(tx, 'INDENT');
  const indent = await tx.pharmacyIndent.create({ data: { ...data, indentNo } });
  for (const [i, l] of lines.entries()) {
    const line = await tx.pharmacyIndentLine.create({
      data: {
        indentId: indent.id,
        itemId: l.itemId,
        orderId: l.orderId ?? null,
        qty: l.qty,
        sortOrder: i + 1,
      },
    });
    if (l.picks?.length) {
      await tx.pharmacyIndentPick.createMany({
        data: l.picks.map((p) => ({
          indentId: indent.id,
          lineId: line.id,
          itemId: l.itemId,
          batchId: p.batchId,
          qty: p.qty,
        })),
      });
    }
  }
  await audit(tx, {
    ...meta,
    action: 'create',
    entity: 'pharmacy_indent',
    entityId: indent.id,
    after: { indentNo, type: data.type, status: data.status, lines },
  });
  return indent.id;
}

/** Active stock items for store lines (422 ITEM_NOT_FOUND / ITEM_INACTIVE with the line's path). */
async function storeLineItems(lines: readonly { itemId: string }[], path: string) {
  const items = await itemsByIds(lines.map((l) => l.itemId));
  lines.forEach((l, i) => {
    const item = items.get(l.itemId);
    if (!item) {
      throw unprocessable('ITEM_NOT_FOUND', 'Item not found.', [
        { path: `${path}.${i}.itemId`, message: 'Not found' },
      ]);
    }
    if (!item.isActive) {
      throw unprocessable('ITEM_INACTIVE', `${item.name} is inactive.`, [
        { path: `${path}.${i}.itemId`, message: 'Inactive' },
      ]);
    }
  });
  return items;
}

// ================================================================================================================
// Creating issues, indents and transfers
// ================================================================================================================

/**
 * Verified orders for one patient (spec F4: STAT at once; new orders): picked FEFO right away (status PICKED).
 * Every order must be the admission's, running, and verified (409 RX_NOT_VERIFIED, spec BR-03).
 */
export async function createIssue(input: In<typeof S.CreateIssue>, meta: Meta) {
  const adm = await admissionForEmr(input.admissionId);
  if (!adm.active)
    throw conflict('ADMISSION_NOT_ACTIVE', `Admission ${adm.ipNo} is ${adm.status.toLowerCase()}.`);
  const store = await sendingStore(input.fromStoreId, 'body.fromStoreId');
  const orders = new Map(
    (await medicationOrdersForPharmacy({ orderIds: input.lines.map((l) => l.orderId) })).map((o) => [
      o.id,
      o,
    ]),
  );
  const reviews = new Map(
    (
      await prisma.pharmacyOrderReview.findMany({
        where: { orderId: { in: input.lines.map((l) => l.orderId) } },
      })
    ).map((r) => [r.orderId, r]),
  );
  const bufferDays = await getAppSetting('pharmacy.ipBufferDays');
  const items = await itemsByIds([...reviews.values()].flatMap((r) => (r.itemId ? [r.itemId] : [])));
  const lines: NewLine[] = [];
  for (const [i, l] of input.lines.entries()) {
    const at = (f: string) => `body.lines.${i}.${f}`;
    const o = orders.get(l.orderId);
    if (!o || o.admissionId !== adm.id) {
      throw unprocessable('ORDER_NOT_FOUND', 'Not a medication order of this admission.', [
        { path: at('orderId'), message: 'Not found' },
      ]);
    }
    if (o.status !== 'ACTIVE') throw notActive(o);
    const r = reviews.get(o.id);
    const item = r?.itemId ? items.get(r.itemId) : undefined;
    if (!r || r.status !== 'VERIFIED' || !item) {
      throw new AppError(
        409,
        'RX_NOT_VERIFIED',
        `Order ${o.orderNo} (${o.drugName}) has not been verified by a pharmacist.`,
        [{ path: at('orderId'), message: 'Not verified' }],
      );
    }
    const picks = await planPicks(store.id, item, l.qty, {
      batchId: l.batchId,
      courseEnd: courseEndDate(o),
      bufferDays,
      path: at(l.batchId ? 'batchId' : 'qty'),
    });
    lines.push({ itemId: item.id, orderId: o.id, qty: l.qty, picks });
  }
  const anyStat = input.lines.some((l) => isStat(orders.get(l.orderId)!));
  const id = await prisma.$transaction(
    (tx) =>
      writeIndent(
        tx,
        {
          type: 'PATIENT',
          status: 'PICKED',
          priority: input.priority ?? (anyStat ? 'STAT' : 'ROUTINE'),
          fromStoreId: store.id,
          wardId: adm.bed?.wardId ?? null,
          admissionId: adm.id,
          patientId: adm.patientId,
          note: input.note,
          raisedById: meta.actorId,
          pickedById: meta.actorId,
          pickedAt: new Date(),
        },
        lines,
        meta,
      ),
    STOCK_TX,
  );
  return getIndent(id);
}

/** A ward's floor stock / crash cart indent (spec W5), raised by the ward sister; picked by the pharmacy. */
export async function createIndent(input: In<typeof S.CreateIndent>, meta: Meta) {
  const to = await activeStore(input.toStoreId, 'body.toStoreId');
  const from = await sendingStore(input.fromStoreId, 'body.fromStoreId');
  if (from.id === to.id) {
    throw unprocessable('SAME_STORE', 'The sending and receiving store are the same.', [
      { path: 'body.toStoreId', message: 'Same store' },
    ]);
  }
  await storeLineItems(input.lines, 'body.lines');
  const id = await prisma.$transaction((tx) =>
    writeIndent(
      tx,
      {
        type: input.type,
        status: 'RAISED',
        priority: input.priority,
        fromStoreId: from.id,
        toStoreId: to.id,
        wardId: to.wardId,
        note: input.note,
        raisedById: meta.actorId,
      },
      input.lines.map((l) => ({ itemId: l.itemId, qty: l.qty })),
      meta,
    ),
  );
  return getIndent(id);
}

/** The shortfall up to the store's par levels (spec F6 imprest top-up) as one floor-stock indent. */
export async function indentFromPar(input: In<typeof S.IndentFromPar>, meta: Meta) {
  const par = await parLevels(input.toStoreId);
  const short = parShortfall(
    par.items.map((p) => ({ itemId: p.item.id, parQty: p.parQty })),
    new Map(par.items.map((p) => [p.item.id, p.onHand])),
  );
  if (!short.length) throw conflict('NOTHING_TO_INDENT', 'Every item is at its par level.');
  return createIndent(
    {
      type: 'FLOOR_STOCK',
      toStoreId: input.toStoreId,
      fromStoreId: input.fromStoreId,
      priority: 'ROUTINE',
      note: input.note || 'Par level top-up',
      lines: short.map((s) => ({ itemId: s.itemId, qty: s.qty })),
    },
    meta,
  );
}

/** Store to store (spec "transfers"): out at dispatch, in when the receiving store scans it. */
export async function createTransfer(input: In<typeof S.CreateTransfer>, meta: Meta) {
  const from = await activeStore(input.fromStoreId, 'body.fromStoreId');
  const to = await activeStore(input.toStoreId, 'body.toStoreId');
  if (from.id === to.id) {
    throw unprocessable('SAME_STORE', 'The sending and receiving store are the same.', [
      { path: 'body.toStoreId', message: 'Same store' },
    ]);
  }
  await storeLineItems(input.lines, 'body.lines');
  const id = await prisma.$transaction((tx) =>
    writeIndent(
      tx,
      {
        type: 'TRANSFER',
        status: 'RAISED',
        priority: 'ROUTINE',
        fromStoreId: from.id,
        toStoreId: to.id,
        wardId: to.wardId,
        note: input.note,
        raisedById: meta.actorId,
      },
      input.lines.map((l) => ({ itemId: l.itemId, qty: l.qty })),
      meta,
    ),
  );
  return getIndent(id);
}

// ================================================================================================================
// Pick → check → dispatch → receive (→ resolve), cancel
// ================================================================================================================

/**
 * Status change guarded by the status the caller saw: UPDATE ... WHERE status IN (...). Two people pressing the
 * same button at once cannot both win (the second gets 409 INVALID_STATE).
 */
async function moveStatus(
  tx: Tx,
  r: IndentRow,
  from: readonly IndentRow['status'][],
  data: Prisma.PharmacyIndentUncheckedUpdateManyInput,
  action: string,
  meta: Meta,
  extra: Record<string, unknown> = {},
) {
  const { count } = await tx.pharmacyIndent.updateMany({
    where: { id: r.id, status: { in: [...from] } },
    data,
  });
  if (count !== 1) throw invalidState(`${r.indentNo} has changed meanwhile; reload it.`);
  await audit(tx, {
    ...meta,
    action,
    entity: 'pharmacy_indent',
    entityId: r.id,
    before: { status: r.status },
    after: { status: data.status ?? r.status, ...extra },
  });
}

/** (Re-)pick the batches: RAISED / PICKED / CHECKED → PICKED (a re-pick needs a new check). */
export async function pickIndent(id: string, input: In<typeof S.PickIndent>, meta: Meta) {
  const r = await loadIndent(id);
  if (!['RAISED', 'PICKED', 'CHECKED'].includes(r.status)) {
    throw invalidState(`${r.indentNo} is ${r.status.toLowerCase()}: it cannot be picked now.`);
  }
  const chosen = new Map((input.lines ?? []).map((l) => [l.lineId, l.picks]));
  for (const lineId of chosen.keys()) {
    if (!r.lines.some((l) => l.id === lineId)) {
      throw unprocessable('LINE_NOT_FOUND', 'Not a line of this indent.', [
        { path: 'body.lines', message: lineId },
      ]);
    }
  }
  const [items, orders, bufferDays] = await Promise.all([
    itemsByIds(r.lines.map((l) => l.itemId)),
    medicationOrdersForPharmacy({ orderIds: r.lines.flatMap((l) => (l.orderId ? [l.orderId] : [])) }),
    getAppSetting('pharmacy.ipBufferDays'),
  ]);
  const orderOf = new Map(orders.map((o) => [o.id, o]));
  const plan: { lineId: string; itemId: string; picks: PlannedPick[] }[] = [];
  for (const [i, l] of r.lines.entries()) {
    const item = items.get(l.itemId)!;
    const o = l.orderId ? orderOf.get(l.orderId) : undefined;
    const end = o ? courseEndDate(o) : null;
    const want = chosen.get(l.id);
    let picks: PlannedPick[] = [];
    if (want) {
      const total = want.reduce((a, p) => a + p.qty, 0);
      if (total !== l.qty) {
        throw unprocessable('PICK_QTY_MISMATCH', `${item.name}: pick ${l.qty} in all (picked ${total}).`, [
          { path: `body.lines.${i}.picks`, message: `${l.qty} needed` },
        ]);
      }
      for (const p of want) {
        picks.push(
          ...(await planPicks(r.fromStoreId, item, p.qty, {
            batchId: p.batchId,
            courseEnd: end,
            bufferDays,
            path: `body.lines.${i}.picks`,
          })),
        );
      }
    } else {
      picks = await planPicks(r.fromStoreId, item, l.qty, {
        courseEnd: end,
        bufferDays,
        path: `lines.${i}.qty`,
      });
    }
    plan.push({ lineId: l.id, itemId: l.itemId, picks });
  }
  await prisma.$transaction(async (tx) => {
    await moveStatus(
      tx,
      r,
      ['RAISED', 'PICKED', 'CHECKED'],
      {
        status: 'PICKED',
        pickedById: meta.actorId,
        pickedAt: new Date(),
        checkedById: null,
        checkedAt: null,
      },
      'pick',
      meta,
      { picks: plan },
    );
    // the earlier pick was only a plan (no stock moved before dispatch), so it is replaced
    await tx.pharmacyIndentPick.deleteMany({ where: { indentId: r.id } });
    await tx.pharmacyIndentPick.createMany({
      data: plan.flatMap((p) =>
        p.picks.map((b) => ({
          indentId: r.id,
          lineId: p.lineId,
          itemId: p.itemId,
          batchId: b.batchId,
          qty: b.qty,
        })),
      ),
    });
  }, STOCK_TX);
  return getIndent(id);
}

/** Is anything on the indent high-alert (the order's flag, or the item named in emr.highRiskDrugs)? */
async function hasHighAlert(r: IndentRow): Promise<boolean> {
  const orderIds = r.lines.flatMap((l) => (l.orderId ? [l.orderId] : []));
  const orders = await medicationOrdersForPharmacy({ orderIds });
  if (orders.some((o) => o.highRisk)) return true;
  const [items, words] = await Promise.all([
    itemsByIds(r.lines.map((l) => l.itemId)),
    getAppSetting('emr.highRiskDrugs'),
  ]);
  return [...items.values()].some((i) => {
    const text = `${i.name} ${i.genericName ?? ''}`.toLowerCase();
    return words.some((w) => text.includes(w));
  });
}

/** Pharmacist check: PICKED → CHECKED. High-alert medicines need someone other than the picker (spec BR-20). */
export async function checkIndent(id: string, meta: Meta) {
  const r = await loadIndent(id);
  if (r.status !== 'PICKED') throw invalidState(`${r.indentNo} is ${r.status.toLowerCase()}, not picked.`);
  if (r.pickedById === meta.actorId && (await hasHighAlert(r))) {
    throw forbidden(
      'SAME_PERSON',
      'A high-alert medicine must be checked by someone other than the person who picked it.',
    );
  }
  await prisma.$transaction((tx) =>
    moveStatus(
      tx,
      r,
      ['PICKED'],
      { status: 'CHECKED', checkedById: meta.actorId, checkedAt: new Date() },
      'check',
      meta,
    ),
  );
  return getIndent(id);
}

/**
 * Dispatch: CHECKED → DISPATCHED. The stock leaves the sending store now (ISSUE to a patient, TRANSFER_OUT to a
 * store); Schedule X / NDPS needs a second pharmacist's sign (spec BR-08) and gets a register entry.
 */
export async function dispatchIndent(id: string, input: In<typeof S.DispatchIndent>, meta: Meta) {
  const r = await loadIndent(id);
  if (r.status !== 'CHECKED') throw invalidState(`${r.indentNo} is ${r.status.toLowerCase()}, not checked.`);
  const picks = r.lines.flatMap((l) => l.picks);
  if (!picks.length) throw invalidState(`${r.indentNo} has nothing picked.`);
  const items = await itemsByIds(r.lines.map((l) => l.itemId));
  const controlled = [...items.values()].filter((i) => CONTROLLED.includes(i.schedule));
  let witnessId: string | null = null;
  if (controlled.some((i) => needsWitness(i.schedule))) {
    if (!input.witness) {
      throw unprocessable('WITNESS_REQUIRED', 'Schedule X / NDPS drugs need a second pharmacist to sign.', [
        { path: 'body.witness', message: 'Required' },
      ]);
    }
    const w = await verifyWitness(input.witness, 'pharmacy.ip.dispense');
    if (w.id === meta.actorId) throw forbidden('SAME_PERSON', 'The witness must be someone else.');
    witnessId = w.id;
  }
  const details = controlled.length ? await registerDetails(r) : null;
  const patientIssue = isPatientType(r.type);
  await prisma.$transaction(async (tx) => {
    await moveStatus(
      tx,
      r,
      ['CHECKED'],
      {
        status: 'DISPATCHED',
        dispatchedById: meta.actorId,
        dispatchedAt: new Date(),
        witnessById: witnessId,
      },
      'dispatch',
      meta,
    );
    for (const p of picks) {
      const item = items.get(p.itemId)!;
      await moveStock(
        tx,
        {
          storeId: r.fromStoreId,
          batchId: p.batchId,
          itemId: p.itemId,
          qty: -p.qty,
          type: patientIssue ? 'ISSUE' : 'TRANSFER_OUT',
          refType: REF.dispatch,
          refId: r.id,
          note: r.indentNo,
          onShort: () => shortStock(item, 0),
        },
        meta,
      );
    }
    if (details) {
      await tx.pharmacyControlledEntry.create({
        data: {
          refType: REF.dispatch,
          refId: r.id,
          ...details,
          signById: meta.actorId,
          witnessById: witnessId,
        },
      });
    }
  }, STOCK_TX);
  return getIndent(id);
}

/** Who a controlled movement was for: the patient and ward, the prescribing doctor (spec W8 columns). */
async function registerDetails(r: IndentRow) {
  const [patients, wards, orders] = await Promise.all([
    patientBriefs(r.patientId ? [r.patientId] : []),
    wardsByIds(r.wardId ? [r.wardId] : []),
    medicationOrdersForPharmacy({ orderIds: r.lines.flatMap((l) => (l.orderId ? [l.orderId] : [])) }),
  ]);
  const doctors = await userNames(orders.map((o) => o.orderedById));
  return {
    patientId: r.patientId,
    patientName: r.patientId ? (patients.get(r.patientId)?.fullName ?? null) : null,
    ward: r.wardId ? (wards.get(r.wardId)?.name ?? null) : null,
    prescriberName: orders.length
      ? [...new Set(orders.map((o) => doctors.get(o.orderedById) ?? '-'))].join(', ')
      : null,
    prescriberRegNo: null,
    remarks: r.indentNo,
  };
}

/** "Paracetamol 500 mg · B:AB123 · Exp 06/28" on the patient's charge. */
const chargeText = (item: StockItemView, batchNo: string, expiry: string) =>
  `${item.name}${item.strength ? ` ${item.strength}` : ''} · B:${batchNo} · Exp ${expiry.slice(5, 7)}/${expiry.slice(2, 4)}`;

/**
 * The ward receives by scanning the bag (spec W5 / BR-11): DISPATCHED → RECEIVED, or PARTIAL when something did not
 * arrive. A patient issue is charged now for what arrived (addCharge per pick: a retry charges nothing twice); a
 * store delivery goes into the receiving store (TRANSFER_IN).
 */
export async function receiveIndent(id: string, input: In<typeof S.ReceiveIndent>, meta: Meta) {
  const r = await loadIndent(id);
  if (r.status !== 'DISPATCHED')
    throw invalidState(`${r.indentNo} is ${r.status.toLowerCase()}, not on its way.`);
  if (input.scannedCode !== r.indentNo) {
    throw unprocessable('BAG_MISMATCH', `This is not the bag of ${r.indentNo}.`, [
      { path: 'body.scannedCode', message: 'Wrong bag' },
    ]);
  }
  const picks = r.lines.flatMap((l) => l.picks);
  const got = new Map<string, number>();
  for (const [i, p] of (input.picks ?? []).entries()) {
    const pick = picks.find((x) => x.id === p.pickId);
    if (!pick) {
      throw unprocessable('PICK_NOT_FOUND', 'Not a pick of this delivery.', [
        { path: `body.picks.${i}.pickId`, message: 'Not found' },
      ]);
    }
    if (p.receivedQty > pick.qty) {
      throw unprocessable('RECEIVED_EXCEEDS_SENT', `Only ${pick.qty} were sent.`, [
        { path: `body.picks.${i}.receivedQty`, message: `At most ${pick.qty}` },
      ]);
    }
    got.set(p.pickId, p.receivedQty);
  }
  const [items, batches] = await Promise.all([
    itemsByIds(picks.map((p) => p.itemId)),
    batchesByIds(picks.map((p) => p.batchId)),
  ]);
  const missing = picks.some((p) => (got.get(p.id) ?? p.qty) < p.qty);
  await prisma.$transaction(async (tx) => {
    await moveStatus(
      tx,
      r,
      ['DISPATCHED'],
      { status: missing ? 'PARTIAL' : 'RECEIVED', receivedById: meta.actorId, receivedAt: new Date() },
      'receive',
      meta,
      {
        received: Object.fromEntries(picks.map((p) => [p.id, got.get(p.id) ?? p.qty])),
        note: input.note ?? null,
      },
    );
    for (const p of picks) {
      const received = got.get(p.id) ?? p.qty;
      await tx.pharmacyIndentPick.update({ where: { id: p.id }, data: { receivedQty: received } });
      if (!received) continue;
      const item = items.get(p.itemId)!;
      if (isPatientType(r.type)) {
        const b = batches.get(p.batchId)!;
        await addCharge(
          tx,
          {
            patientId: r.patientId!,
            description: chargeText(item, b.batchNo, b.expiry),
            qty: received,
            rate: rateFromMrp(b.mrp, item.gstRateBp),
            gstRateBp: item.gstRateBp,
            hsnSac: item.hsn,
            sourceModule: CHARGE_SOURCE,
            sourceRef: p.id,
            admissionId: r.admissionId,
          },
          meta,
        );
      } else {
        await moveStock(
          tx,
          {
            storeId: r.toStoreId!,
            batchId: p.batchId,
            itemId: p.itemId,
            qty: received,
            type: 'TRANSFER_IN',
            refType: REF.receipt,
            refId: r.id,
            note: r.indentNo,
          },
          meta,
        );
      }
    }
  }, STOCK_TX);
  return getIndent(id);
}

/**
 * Units that did not arrive (spec TC-11): RESTOCKED puts them back into the sending store (they were found there),
 * LOST records them with the reason. PARTIAL → RECEIVED when nothing is left open.
 */
export async function resolvePick(id: string, input: In<typeof S.ResolvePick>, meta: Meta) {
  const r = await loadIndent(id);
  if (r.status !== 'PARTIAL') throw invalidState(`${r.indentNo} has nothing missing.`);
  const picks = r.lines.flatMap((l) => l.picks);
  const p = picks.find((x) => x.id === input.pickId);
  if (!p) throw notFound('PICK_NOT_FOUND', 'Not a pick of this delivery.');
  if (!openDiscrepancy(p)) throw conflict('NOTHING_TO_RESOLVE', 'This pick arrived in full or is resolved.');
  const missing = p.qty - (p.receivedQty ?? 0);
  const othersOpen = picks.some((x) => x.id !== p.id && openDiscrepancy(x));
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.pharmacyIndentPick.updateMany({
      where: { id: p.id, resolution: null },
      data: {
        resolution: input.resolution,
        resolveReason: input.reason,
        resolvedById: meta.actorId,
        resolvedAt: new Date(),
      },
    });
    if (count !== 1) throw conflict('NOTHING_TO_RESOLVE', 'This pick is resolved already.');
    if (input.resolution === 'RESTOCKED') {
      await moveStock(
        tx,
        {
          storeId: r.fromStoreId,
          batchId: p.batchId,
          itemId: p.itemId,
          qty: missing,
          type: 'RETURN',
          refType: REF.restock,
          refId: p.id,
          note: `${r.indentNo}: ${input.reason}`,
        },
        meta,
      );
    }
    if (!othersOpen) {
      await moveStatus(tx, r, ['PARTIAL'], { status: 'RECEIVED' }, 'resolve', meta, {
        pickId: p.id,
        resolution: input.resolution,
        missing,
      });
    } else {
      await audit(tx, {
        ...meta,
        action: 'resolve',
        entity: 'pharmacy_indent',
        entityId: r.id,
        after: { pickId: p.id, resolution: input.resolution, missing, reason: input.reason },
      });
    }
  }, STOCK_TX);
  return getIndent(id);
}

/** Cancel before dispatch (nothing has moved yet): the pharmacy, or the person who raised it. */
export async function cancelIndent(
  id: string,
  input: In<typeof S.CancelIndent>,
  actor: { canDispense: boolean },
  meta: Meta,
) {
  const r = await loadIndent(id);
  if (!['RAISED', 'PICKED', 'CHECKED'].includes(r.status)) {
    throw invalidState(
      `${r.indentNo} is ${r.status.toLowerCase()}: only one not dispatched yet can be cancelled.`,
    );
  }
  if (!actor.canDispense && r.raisedById !== meta.actorId) {
    throw forbidden('FORBIDDEN', 'Only the pharmacy or the person who raised it may cancel it.');
  }
  await prisma.$transaction((tx) =>
    moveStatus(
      tx,
      r,
      ['RAISED', 'PICKED', 'CHECKED'],
      { status: 'CANCELLED', cancelReason: input.reason },
      'cancel',
      meta,
      { reason: input.reason },
    ),
  );
  return getIndent(id);
}

// ================================================================================================================
// Daily cart fill (spec F5)
// ================================================================================================================

/** Per order: units received on the ward and units accepted back (issues not cancelled). */
async function suppliedPerOrder(orderIds: readonly string[]) {
  const received = new Map<string, number>();
  const returned = new Map<string, number>();
  if (!orderIds.length) return { received, returned };
  const lines = await prisma.pharmacyIndentLine.findMany({
    where: { orderId: { in: [...orderIds] }, indent: { status: { not: 'CANCELLED' } } },
    select: { orderId: true, picks: { select: { receivedQty: true, returnedQty: true } } },
  });
  for (const l of lines) {
    for (const p of l.picks) {
      received.set(l.orderId!, (received.get(l.orderId!) ?? 0) + (p.receivedQty ?? 0));
      returned.set(l.orderId!, (returned.get(l.orderId!) ?? 0) + p.returnedQty);
    }
  }
  return { received, returned };
}

type SkipReason = 'NOT_VERIFIED' | 'NO_ITEM' | 'ENOUGH_ON_WARD' | 'NO_DOSES' | 'NO_STOCK';

/**
 * The 24-hour cart fill for a day: for every admitted patient (of a ward), the verified running orders' doses due
 * from that day's cut-off for 24 hours, minus what is still on the ward (received − given − returned). One
 * CART_FILL issue per admission per day, already picked FEFO; a repeat run counts it as "already" (the unique
 * (admission, day) row is the guard). Orders that cannot go are listed with the reason.
 */
export async function runCartFill(input: In<typeof S.RunCartFill>, meta: Meta) {
  const date = input.date ?? dateIST();
  const [cutoff, slotTimes, bufferDays] = await Promise.all([
    getAppSetting('pharmacy.cartFillCutoff'),
    getAppSetting('nursing.marSlotTimes'),
    getAppSetting('pharmacy.ipBufferDays'),
  ]);
  const window = cartFillWindow(date, cutoff);
  const store = await sendingStore(input.fromStoreId, 'body.fromStoreId');
  const admissions = await activeAdmissionsForEmr(input.wardId ? { wardId: input.wardId } : {});
  const existing = await prisma.pharmacyIndent.findMany({
    where: {
      type: 'CART_FILL',
      cartFillDate: stringToDbDate(date),
      admissionId: { in: admissions.map((a) => a.id) },
    },
    select: { admissionId: true },
  });
  const done = new Set(existing.map((r) => r.admissionId!));
  const todo = admissions.filter((a) => !done.has(a.id));
  const orders = await medicationOrdersForPharmacy({ admissionIds: todo.map((a) => a.id), activeOnly: true });
  const ids = orders.map((o) => o.id);
  const [reviews, given, supplied] = await Promise.all([
    prisma.pharmacyOrderReview.findMany({ where: { orderId: { in: ids } } }),
    givenDoseCounts(ids),
    suppliedPerOrder(ids),
  ]);
  const reviewOf = new Map(reviews.map((r) => [r.orderId, r]));
  const items = await itemsByIds(reviews.flatMap((r) => (r.itemId ? [r.itemId] : [])));

  const skipped: { orderId: string; orderNo: string; admissionId: string; reason: SkipReason }[] = [];
  const perAdmission = new Map<string, NewLine[]>();
  for (const o of orders) {
    const skip = (reason: SkipReason) =>
      skipped.push({ orderId: o.id, orderNo: o.orderNo, admissionId: o.admissionId, reason });
    const freq = parseOrderFrequency(o.prn ? 'SOS' : o.frequencyText);
    const end = courseEnd({ startAt: o.startAt, stopAt: o.stopAt, durationDays: o.durationDays });
    const to = end && end < window.to ? end : window.to;
    const doses = freq
      ? marSchedule(freq, o.dose, { from: window.from, to }, slotTimes, o.startAt).length
      : 0;
    if (!doses) {
      skip('NO_DOSES');
      continue;
    }
    const r = reviewOf.get(o.id);
    if (!r || r.status !== 'VERIFIED') {
      skip('NOT_VERIFIED');
      continue;
    }
    const item = r.itemId ? items.get(r.itemId) : undefined;
    if (!item) {
      skip('NO_ITEM');
      continue;
    }
    const qty = cartFillQty({
      dosesInWindow: doses,
      unitsPerDose: r.unitsPerDose,
      received: supplied.received.get(o.id) ?? 0,
      givenDoses: given.get(o.id) ?? 0,
      returned: supplied.returned.get(o.id) ?? 0,
    });
    if (!qty) {
      skip('ENOUGH_ON_WARD');
      continue;
    }
    let picks: PlannedPick[];
    try {
      picks = await planPicks(store.id, item, qty, { courseEnd: courseEndDate(o), bufferDays, path: 'body' });
    } catch (err) {
      if (err instanceof AppError && (err.status === 409 || err.status === 422)) {
        skip('NO_STOCK');
        continue;
      }
      throw err;
    }
    const lines = perAdmission.get(o.admissionId) ?? [];
    lines.push({ itemId: item.id, orderId: o.id, qty, picks });
    perAdmission.set(o.admissionId, lines);
  }

  const created: string[] = [];
  let already = done.size;
  for (const a of todo) {
    const lines = perAdmission.get(a.id);
    if (!lines?.length) continue;
    try {
      created.push(
        await prisma.$transaction(
          (tx) =>
            writeIndent(
              tx,
              {
                type: 'CART_FILL',
                status: 'PICKED',
                priority: 'ROUTINE',
                fromStoreId: store.id,
                wardId: a.bed?.wardId ?? null,
                admissionId: a.id,
                patientId: a.patientId,
                cartFillDate: stringToDbDate(date),
                note: `Cart fill ${date}`,
                raisedById: meta.actorId,
                pickedById: meta.actorId,
                pickedAt: new Date(),
              },
              lines,
              meta,
            ),
          STOCK_TX,
        ),
      );
    } catch (err) {
      // another run made this admission's cart fill a moment ago
      if (!isUnique(err)) throw err;
      already++;
    }
  }
  const rows = created.length
    ? await prisma.pharmacyIndent.findMany({
        where: { id: { in: created } },
        include: indentInclude,
        orderBy: { createdAt: 'asc' },
      })
    : [];
  return {
    date,
    from: iso(window.from),
    to: iso(window.to),
    created: await indentViews(rows),
    already,
    skipped,
  };
}

// ================================================================================================================
// Ward floor-stock use (spec F6)
// ================================================================================================================

/**
 * A medicine given from ward floor stock: taken FEFO (in-date batches) out of the ward store (WARD_USE) and, when
 * it was for a patient, charged to them (one charge per batch).
 */
export async function recordWardUse(input: In<typeof S.WardUse>, meta: Meta) {
  const store = await activeStore(input.storeId, 'body.storeId');
  if (store.type !== 'WARD') {
    throw unprocessable('STORE_NOT_WARD', 'Floor-stock use is recorded on a ward store.', [
      { path: 'body.storeId', message: 'Not a ward store' },
    ]);
  }
  const item = (await itemsByIds([input.itemId])).get(input.itemId);
  if (!item) {
    throw unprocessable('ITEM_NOT_FOUND', 'Item not found.', [{ path: 'body.itemId', message: 'Not found' }]);
  }
  const adm = input.admissionId ? await admissionForEmr(input.admissionId) : null;
  if (adm && !adm.active) {
    throw conflict('ADMISSION_NOT_ACTIVE', `Admission ${adm.ipNo} is ${adm.status.toLowerCase()}.`);
  }
  const picks = await planPicks(store.id, item, input.qty, {
    courseEnd: null,
    bufferDays: 0,
    path: 'body.qty',
  });
  const batches = await batchesByIds(picks.map((p) => p.batchId));
  const id = newId();
  const controlled = CONTROLLED.includes(item.schedule);
  const patient = adm ? (await patientBriefs([adm.patientId])).get(adm.patientId) : undefined;
  await prisma.$transaction(async (tx) => {
    for (const p of picks) {
      await moveStock(
        tx,
        {
          storeId: store.id,
          batchId: p.batchId,
          itemId: item.id,
          qty: -p.qty,
          type: 'WARD_USE',
          refType: REF.wardUse,
          refId: id,
          note: input.note ?? null,
          onShort: () => shortStock(item, 0, 'body.qty'),
        },
        meta,
      );
      if (adm) {
        const b = batches.get(p.batchId)!;
        await addCharge(
          tx,
          {
            patientId: adm.patientId,
            description: chargeText(item, b.batchNo, b.expiry),
            qty: p.qty,
            rate: rateFromMrp(b.mrp, item.gstRateBp),
            gstRateBp: item.gstRateBp,
            hsnSac: item.hsn,
            sourceModule: CHARGE_SOURCE,
            sourceRef: `${id}:${p.batchId}`,
            admissionId: adm.id,
          },
          meta,
        );
      }
    }
    if (controlled) {
      await tx.pharmacyControlledEntry.create({
        data: {
          refType: REF.wardUse,
          refId: id,
          patientId: adm?.patientId ?? null,
          patientName: patient?.fullName ?? null,
          ward: adm?.bed?.wardName ?? null,
          signById: meta.actorId,
          remarks: input.note ?? 'Given from floor stock',
        },
      });
    }
    await audit(tx, {
      ...meta,
      action: 'ward_use',
      entity: 'stock_store',
      entityId: store.id,
      after: { id, itemId: item.id, qty: input.qty, admissionId: adm?.id ?? null, picks },
    });
  }, STOCK_TX);
  return {
    id,
    storeId: store.id,
    item: itemBrief(item),
    picks: picks.map((p) => ({ batchId: p.batchId, batchNo: batches.get(p.batchId)!.batchNo, qty: p.qty })),
    charged: !!adm,
  };
}

// ================================================================================================================
// OT use (A20): implants, drugs and consumables used on a patient in the OT
// ================================================================================================================

export type OtUsePlan = {
  store: StoreView;
  item: StockItemView;
  picks: { batchId: string; batchNo: string; expiry: string; qty: number; mrp: number }[];
};

/**
 * Plans what an OT store gives for a patient (outside any transaction): a named batch (an implant's lot) or FEFO over
 * in-date batches. 422 STORE_NOT_OT / ITEM_NOT_FOUND, 409 INSUFFICIENT_STOCK. Nothing is held: takeOtUse fails if the
 * stock has gone meanwhile.
 */
export async function planOtUse(
  input: { storeId: string; itemId: string; qty: number; batchId?: string | undefined },
  path: string,
): Promise<OtUsePlan> {
  const store = await activeStore(input.storeId, path);
  if (store.type !== 'OT') {
    throw unprocessable('STORE_NOT_OT', `${store.name} is not an OT store.`, [{ path, message: 'Not an OT store' }]);
  }
  const item = (await itemsByIds([input.itemId])).get(input.itemId);
  if (!item) throw unprocessable('ITEM_NOT_FOUND', 'Item not found.', [{ path, message: 'Not found' }]);
  const picks = await planPicks(store.id, item, input.qty, {
    batchId: input.batchId,
    courseEnd: null,
    bufferDays: 0,
    path,
  });
  const batches = await batchesByIds(picks.map((p) => p.batchId));
  return {
    store,
    item,
    picks: picks.map((p) => {
      const b = batches.get(p.batchId)!;
      return { batchId: p.batchId, batchNo: b.batchNo, expiry: b.expiry, qty: p.qty, mrp: b.mrp };
    }),
  };
}

/**
 * Takes a planned OT use out of the store (ledger OT_USE) and charges the patient, inside the caller's transaction:
 * one charge per batch, source OT, source_ref `${refId}:${batchId}`, so a retry with the same refId charges nothing
 * twice. Schedule X / NDPS drugs also go in the controlled register.
 */
export async function takeOtUse(
  tx: Tx,
  plan: OtUsePlan,
  use: {
    refType: string;
    refId: string;
    patientId: string;
    admissionId: string;
    patientName?: string | null;
    note?: string | null;
  },
  meta: Meta,
) {
  const { store, item } = plan;
  for (const p of plan.picks) {
    await moveStock(
      tx,
      {
        storeId: store.id,
        batchId: p.batchId,
        itemId: item.id,
        qty: -p.qty,
        type: 'OT_USE',
        refType: use.refType,
        refId: use.refId,
        note: use.note ?? null,
        onShort: () => shortStock(item, 0),
      },
      meta,
    );
    await addCharge(
      tx,
      {
        patientId: use.patientId,
        description: chargeText(item, p.batchNo, p.expiry),
        qty: p.qty,
        rate: rateFromMrp(p.mrp, item.gstRateBp),
        gstRateBp: item.gstRateBp,
        hsnSac: item.hsn,
        sourceModule: 'OT',
        sourceRef: `${use.refId}:${p.batchId}`,
        admissionId: use.admissionId,
      },
      meta,
    );
  }
  if (CONTROLLED.includes(item.schedule)) {
    await tx.pharmacyControlledEntry.create({
      data: {
        refType: use.refType,
        refId: use.refId,
        patientId: use.patientId,
        patientName: use.patientName ?? null,
        ward: store.name,
        signById: meta.actorId,
        remarks: use.note ?? 'Used in the OT',
      },
    });
  }
}

// ================================================================================================================
// Returns from the ward (spec W6, F7)
// ================================================================================================================

/** Picks of the admission's patient issues that reached the ward, with what has come back / is on its way back. */
async function admissionPicks(admissionId: string, db: Tx = prisma) {
  const picks = await db.pharmacyIndentPick.findMany({
    where: {
      indent: { admissionId, type: { in: [...PATIENT_TYPES] }, status: { in: ['RECEIVED', 'PARTIAL'] } },
      receivedQty: { gt: 0 },
    },
    include: { indent: { select: { indentNo: true, receivedAt: true, fromStoreId: true } } },
    orderBy: { id: 'asc' },
  });
  const pending = await db.pharmacyIpReturnLine.groupBy({
    by: ['pickId'],
    where: { pickId: { in: picks.map((p) => p.id) }, ret: { status: 'REQUESTED' } },
    _sum: { qty: true },
  });
  const pendingOf = new Map(pending.map((p) => [p.pickId, p._sum.qty ?? 0]));
  return picks.map((p) => {
    const waiting = pendingOf.get(p.id) ?? 0;
    return {
      ...p,
      pending: waiting,
      returnable: Math.max(0, (p.receivedQty ?? 0) - p.returnedQty - waiting),
    };
  });
}

export async function issuedForAdmission(admissionId: string) {
  await admissionForEmr(admissionId);
  const picks = await admissionPicks(admissionId);
  const [items, batches] = await Promise.all([
    itemsByIds(picks.map((p) => p.itemId)),
    batchesByIds(picks.map((p) => p.batchId)),
  ]);
  return {
    items: picks.map((p) => ({
      pickId: p.id,
      indentNo: p.indent.indentNo,
      item: itemBrief(items.get(p.itemId)!),
      batchId: p.batchId,
      batchNo: batches.get(p.batchId)?.batchNo ?? '-',
      expiry: batches.get(p.batchId)?.expiry ?? '-',
      received: p.receivedQty ?? 0,
      returned: p.returnedQty,
      pendingReturn: p.pending,
      returnable: p.returnable,
      receivedAt: iso(p.indent.receivedAt ?? new Date(0)),
    })),
  };
}

const returnInclude = { lines: { orderBy: { id: 'asc' } } } as const satisfies Prisma.PharmacyIpReturnInclude;
type ReturnRow = Prisma.PharmacyIpReturnGetPayload<{ include: typeof returnInclude }>;

async function returnViews(rows: readonly ReturnRow[]) {
  if (!rows.length) return [];
  const lines = rows.flatMap((r) => r.lines);
  const [items, batches, patients, names, admissions] = await Promise.all([
    itemsByIds(lines.map((l) => l.itemId)),
    batchesByIds(lines.map((l) => l.batchId)),
    patientBriefs(rows.map((r) => r.patientId)),
    userNames(rows.flatMap((r) => [r.requestedById, ...(r.decidedById ? [r.decidedById] : [])])),
    admissionBriefs(rows.map((r) => r.admissionId)),
  ]);
  return rows.map((r) => ({
    id: r.id,
    returnNo: r.returnNo,
    kind: r.kind,
    status: r.status,
    admission: { id: r.admissionId, ipNo: admissions.get(r.admissionId)?.ipNo ?? '-' },
    patient: {
      id: r.patientId,
      uhid: patients.get(r.patientId)?.uhid ?? '-',
      name: patients.get(r.patientId)?.fullName ?? '-',
    },
    reason: r.reason,
    requestedBy: person(names, r.requestedById),
    requestedAt: iso(r.createdAt),
    decidedBy: personOrNull(names, r.decidedById),
    decidedAt: isoOrNull(r.decidedAt),
    rejectReason: r.rejectReason,
    credit: n(r.credit),
    lines: r.lines.map((l) => ({
      id: l.id,
      pickId: l.pickId,
      item: itemBrief(items.get(l.itemId)!),
      batchId: l.batchId,
      batchNo: batches.get(l.batchId)?.batchNo ?? '-',
      qty: l.qty,
      acceptedQty: l.acceptedQty,
      condition: l.condition,
    })),
  }));
}
async function loadReturn(id: string, db: Tx = prisma) {
  const r = await db.pharmacyIpReturn.findUnique({ where: { id }, include: returnInclude });
  if (!r) throw notFound('RETURN_NOT_FOUND', 'Return not found.');
  return r;
}
const getReturn = async (id: string) => (await returnViews([await loadReturn(id)]))[0]!;

export async function listReturns(q: In<typeof S.ReturnListQuery>) {
  const rows = await prisma.pharmacyIpReturn.findMany({
    where: {
      ...(q.status ? { status: q.status } : {}),
      ...(q.kind ? { kind: q.kind } : {}),
      ...(q.admissionId ? { admissionId: q.admissionId } : {}),
    },
    include: returnInclude,
    // discharge returns first (the bed and the bill wait for them, spec BR-13), then oldest first
    orderBy: [{ kind: 'desc' }, { createdAt: 'asc' }],
    take: 200,
  });
  return { items: await returnViews(rows) };
}

/** The nurse sends unused medicines back: against what reached the ward (422 RETURN_EXCEEDS_ISSUED). */
export async function createReturn(input: In<typeof S.CreateReturn>, meta: Meta) {
  const adm = await admissionForEmr(input.admissionId);
  if (input.kind === 'WARD' && !adm.active) {
    throw conflict('ADMISSION_NOT_ACTIVE', `Admission ${adm.ipNo} is ${adm.status.toLowerCase()}.`);
  }
  if (input.kind === 'DISCHARGE' && !['DISCHARGE_ADVISED', 'DISCHARGED'].includes(adm.status)) {
    throw invalidState('Discharge returns start once discharge is advised.');
  }
  const id = await prisma.$transaction(async (tx) => {
    const picks = new Map((await admissionPicks(adm.id, tx)).map((p) => [p.id, p]));
    const asked = new Map<string, number>();
    input.lines.forEach((l, i) => {
      const p = picks.get(l.pickId);
      const total = (asked.get(l.pickId) ?? 0) + l.qty;
      if (!p || total > p.returnable) {
        throw unprocessable(
          'RETURN_EXCEEDS_ISSUED',
          p ? `Only ${p.returnable} of that batch can come back.` : 'That was not issued to this patient.',
          [{ path: `body.lines.${i}.qty`, message: p ? `At most ${p.returnable}` : 'Not issued' }],
        );
      }
      asked.set(l.pickId, total);
    });
    const returnNo = await next(tx, 'IP_RETURN');
    const r = await tx.pharmacyIpReturn.create({
      data: {
        returnNo,
        kind: input.kind,
        admissionId: adm.id,
        patientId: adm.patientId,
        reason: input.reason,
        requestedById: meta.actorId,
        lines: {
          create: input.lines.map((l) => {
            const p = picks.get(l.pickId)!;
            return { pickId: p.id, itemId: p.itemId, batchId: p.batchId, qty: l.qty };
          }),
        },
      },
    });
    await audit(tx, {
      ...meta,
      action: 'create',
      entity: 'pharmacy_ip_return',
      entityId: r.id,
      after: { returnNo, kind: input.kind, lines: input.lines },
    });
    return r.id;
  });
  return getReturn(id);
}

/** Why the pharmacy cannot clear the patient yet (null when it can). */
async function clearanceBlock(tx: Tx, admissionId: string, exceptReturnId?: string) {
  const waiting = await tx.pharmacyIpReturn.count({
    where: { admissionId, status: 'REQUESTED', ...(exceptReturnId ? { id: { not: exceptReturnId } } : {}) },
  });
  if (waiting)
    return conflict('RETURNS_PENDING', 'A return from the ward is still waiting for the pharmacy.');
  const open = await tx.pharmacyIndent.count({
    where: { admissionId, type: { in: [...PATIENT_TYPES] }, status: { in: [...OPEN_STATUSES] } },
  });
  if (open) {
    return conflict(
      'DELIVERIES_PENDING',
      'An issue to this patient is not received (or resolved) yet: finish or cancel it.',
    );
  }
  return null;
}

/**
 * The pharmacist accepts a return line by line (spec W6): resaleable units go back into the store they came from;
 * every accepted unit is credited once on the patient's charge (billing creditCharge, unique per return line).
 * Schedule X / NDPS returns need a witness and go into the register. The last discharge return clears the
 * pharmacy item of the discharge checklist (spec F7 pharmacy.returns_cleared).
 */
export async function acceptReturn(id: string, input: In<typeof S.AcceptReturn>, meta: Meta) {
  const r = await loadReturn(id);
  if (r.status !== 'REQUESTED') throw invalidState(`${r.returnNo} is ${r.status.toLowerCase()}.`);
  const decided = new Map(input.lines.map((l) => [l.lineId, l]));
  if (
    decided.size !== input.lines.length ||
    decided.size !== r.lines.length ||
    r.lines.some((l) => !decided.has(l.id))
  ) {
    throw unprocessable('LINES_MISMATCH', 'Decide every line of the return once.', [
      { path: 'body.lines', message: `${r.lines.length} lines` },
    ]);
  }
  input.lines.forEach((l, i) => {
    const line = r.lines.find((x) => x.id === l.lineId)!;
    if (l.acceptedQty > line.qty) {
      throw unprocessable('ACCEPTED_EXCEEDS_RETURNED', `Only ${line.qty} were sent back.`, [
        { path: `body.lines.${i}.acceptedQty`, message: `At most ${line.qty}` },
      ]);
    }
  });
  const items = await itemsByIds(r.lines.map((l) => l.itemId));
  const controlledBack = r.lines.filter(
    (l) => CONTROLLED.includes(items.get(l.itemId)!.schedule) && decided.get(l.id)!.acceptedQty > 0,
  );
  let witnessId: string | null = null;
  if (controlledBack.some((l) => needsWitness(items.get(l.itemId)!.schedule))) {
    if (!input.witness) {
      throw unprocessable('WITNESS_REQUIRED', 'Schedule X / NDPS returns need a second pharmacist to sign.', [
        { path: 'body.witness', message: 'Required' },
      ]);
    }
    const w = await verifyWitness(input.witness, 'pharmacy.ip.dispense');
    if (w.id === meta.actorId) throw forbidden('SAME_PERSON', 'The witness must be someone else.');
    witnessId = w.id;
  }
  const picks = new Map(
    (
      await prisma.pharmacyIndentPick.findMany({
        where: { id: { in: r.lines.map((l) => l.pickId) } },
        include: { indent: { select: { fromStoreId: true } } },
      })
    ).map((p) => [p.id, p]),
  );
  const patient = (await patientBriefs([r.patientId])).get(r.patientId);
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.pharmacyIpReturn.updateMany({
      where: { id: r.id, status: 'REQUESTED' },
      data: { status: 'ACCEPTED', decidedById: meta.actorId, decidedAt: new Date() },
    });
    if (count !== 1) throw invalidState(`${r.returnNo} has been decided meanwhile.`);
    let credit = 0;
    for (const line of r.lines) {
      const d = decided.get(line.id)!;
      await tx.pharmacyIpReturnLine.update({
        where: { id: line.id },
        data: { acceptedQty: d.acceptedQty, condition: d.condition },
      });
      if (!d.acceptedQty) continue;
      // never more back than reached the ward (the CHECK on returned_qty <= received_qty is the last guard)
      const bumped = await tx.$executeRaw`
        UPDATE pharmacy_indent_picks SET returned_qty = returned_qty + ${d.acceptedQty}::int
        WHERE id = ${line.pickId}::uuid AND returned_qty + ${d.acceptedQty}::int <= COALESCE(received_qty, 0)`;
      if (bumped !== 1) {
        throw unprocessable('RETURN_EXCEEDS_ISSUED', 'More would come back than reached the ward.', [
          { path: 'body.lines', message: line.id },
        ]);
      }
      if (d.condition === 'RESALEABLE') {
        await moveStock(
          tx,
          {
            storeId: picks.get(line.pickId)!.indent.fromStoreId,
            batchId: line.batchId,
            itemId: line.itemId,
            qty: d.acceptedQty,
            type: 'RETURN',
            refType: REF.ret,
            refId: r.id,
            note: r.returnNo,
          },
          meta,
        );
      }
      const c = await creditCharge(
        tx,
        {
          chargeSourceModule: CHARGE_SOURCE,
          chargeSourceRef: line.pickId,
          qty: d.acceptedQty,
          sourceModule: CREDIT_SOURCE,
          sourceRef: line.id,
          reason: `${r.returnNo} (${d.condition.toLowerCase()})`,
        },
        meta,
      );
      credit += c.amount;
    }
    await tx.pharmacyIpReturn.update({ where: { id: r.id }, data: { credit: BigInt(credit) } });
    if (controlledBack.length) {
      await tx.pharmacyControlledEntry.create({
        data: {
          refType: REF.ret,
          refId: r.id,
          patientId: r.patientId,
          patientName: patient?.fullName ?? null,
          signById: meta.actorId,
          witnessById: witnessId,
          remarks: `${r.returnNo}: ${r.reason}`,
        },
      });
    }
    await audit(tx, {
      ...meta,
      action: 'accept',
      entity: 'pharmacy_ip_return',
      entityId: r.id,
      before: { status: 'REQUESTED' },
      after: { status: 'ACCEPTED', lines: input.lines, credit },
    });
    if (r.kind === 'DISCHARGE' && !(await clearanceBlock(tx, r.admissionId, r.id))) {
      await markChecklistItemDone(tx, r.admissionId, 'PHARMACY', 'Pharmacy returns cleared', meta);
    }
  }, STOCK_TX);
  return getReturn(id);
}

export async function rejectReturn(id: string, input: In<typeof S.RejectReturn>, meta: Meta) {
  const r = await loadReturn(id);
  if (r.status !== 'REQUESTED') throw invalidState(`${r.returnNo} is ${r.status.toLowerCase()}.`);
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.pharmacyIpReturn.updateMany({
      where: { id: r.id, status: 'REQUESTED' },
      data: {
        status: 'REJECTED',
        decidedById: meta.actorId,
        decidedAt: new Date(),
        rejectReason: input.reason,
      },
    });
    if (count !== 1) throw invalidState(`${r.returnNo} has been decided meanwhile.`);
    await audit(tx, {
      ...meta,
      action: 'reject',
      entity: 'pharmacy_ip_return',
      entityId: r.id,
      before: { status: 'REQUESTED' },
      after: { status: 'REJECTED', reason: input.reason },
    });
  });
  return getReturn(id);
}

/**
 * For the inpatient bill's discharge checklist (billing, A14): why the pharmacy side is not finished (a return
 * waiting for the pharmacy, an issue not received yet), or null when it is.
 */
export async function pharmacyPendingForAdmission(admissionId: string) {
  const block = await clearanceBlock(prisma, admissionId);
  return block ? { code: block.code, detail: block.detail } : null;
}

/** The pharmacy item of the discharge checklist (spec F7): nothing waiting to come back or still on its way. */
export async function pharmacyClear(admissionId: string, input: In<typeof S.PharmacyClear>, meta: Meta) {
  const adm = await admissionForEmr(admissionId);
  if (adm.status !== 'DISCHARGE_ADVISED') throw invalidState('Discharge has not been advised.');
  const cleared = await prisma.$transaction(async (tx) => {
    const block = await clearanceBlock(tx, admissionId);
    if (block) throw block;
    return markChecklistItemDone(tx, admissionId, 'PHARMACY', input.note || 'Pharmacy returns cleared', meta);
  });
  return { admissionId, cleared };
}

// ================================================================================================================
// Controlled drugs: registers and wastage (spec W8, F10)
// ================================================================================================================

/**
 * A controlled drug register read from the stock ledger: every movement of the schedule's drugs with the running
 * balance per store x drug, so the balance always equals the stock (spec W8 "matches system stock"). Patient,
 * prescriber and signs come from this module's register details (inpatient) or the H1 register (counter sales).
 */
export async function controlledRegister(type: RegisterType, q: In<typeof S.RegisterQuery>) {
  if (q.to < q.from) {
    throw unprocessable('VALIDATION_FAILED', 'The end date is before the start date.', [
      { path: 'query.to', message: 'Before from' },
    ]);
  }
  let itemIds = await itemIdsBySchedule(type);
  if (q.itemId) itemIds = itemIds.filter((i) => i === q.itemId);
  const rows = await itemLedgerWithBalance({
    itemIds,
    storeId: q.storeId,
    from: istInstant(q.from, 0),
    to: istInstant(addDays(q.to, 1), 0),
  });
  const refs = rows.map((r) => ({ refType: r.refType, refId: r.refId }));
  const saleIds = rows.filter((r) => r.refType === 'PHARMACY_SALE').map((r) => r.refId);
  const saleReturnIds = rows.filter((r) => r.refType === 'PHARMACY_RETURN').map((r) => r.refId);
  const [entries, h1] = await Promise.all([
    refs.length ? prisma.pharmacyControlledEntry.findMany({ where: { OR: refs } }) : Promise.resolve([]),
    saleIds.length || saleReturnIds.length
      ? prisma.pharmacyH1Register.findMany({
          where: { OR: [{ saleId: { in: saleIds }, returnId: null }, { returnId: { in: saleReturnIds } }] },
        })
      : Promise.resolve([]),
  ]);
  const entryOf = new Map(entries.map((e) => [`${e.refType}:${e.refId}`, e]));
  const saleOf = new Map(h1.filter((h) => !h.returnId).map((h) => [h.saleId, h]));
  const returnOf = new Map(h1.filter((h) => h.returnId).map((h) => [h.returnId!, h]));
  const [items, batches, storesById, names] = await Promise.all([
    itemsByIds(rows.map((r) => r.itemId)),
    batchesByIds(rows.map((r) => r.batchId)),
    storesByIds(rows.map((r) => r.storeId)),
    userNames([
      ...rows.map((r) => r.byId),
      ...entries.flatMap((e) => [e.signById, ...(e.witnessById ? [e.witnessById] : [])]),
    ]),
  ]);
  return {
    type,
    from: q.from,
    to: q.to,
    entries: rows.map((r) => {
      const e = entryOf.get(`${r.refType}:${r.refId}`);
      const h =
        r.refType === 'PHARMACY_SALE'
          ? saleOf.get(r.refId)
          : r.refType === 'PHARMACY_RETURN'
            ? returnOf.get(r.refId)
            : undefined;
      const s = storesById.get(r.storeId);
      return {
        id: r.id,
        at: iso(r.at),
        store: { id: r.storeId, code: s?.code ?? '-', name: s?.name ?? '-' },
        item: itemBrief(items.get(r.itemId)!),
        batchNo: batches.get(r.batchId)?.batchNo ?? '-',
        movement: r.type,
        qtyIn: r.qty > 0 ? r.qty : 0,
        qtyOut: r.qty < 0 ? -r.qty : 0,
        balance: r.itemBalance,
        refType: r.refType,
        refId: r.refId,
        patientName: e?.patientName ?? h?.patientName ?? null,
        ward: e?.ward ?? null,
        prescriberName: e?.prescriberName ?? h?.prescriberName ?? null,
        prescriberRegNo: e?.prescriberRegNo ?? h?.prescriberRegNo ?? null,
        signBy: person(names, e?.signById ?? r.byId),
        witness: personOrNull(names, e?.witnessById ?? null),
        remarks: e?.remarks ?? r.note,
      };
    }),
  };
}

/** A broken / spoilt Schedule X / NDPS unit: out of the store with a witness, into the register (spec F10). */
export async function recordWastage(input: In<typeof S.Wastage>, meta: Meta) {
  const store = await activeStore(input.storeId, 'body.storeId');
  const b = (await batchesByIds([input.batchId])).get(input.batchId);
  if (!b) throw notFound('BATCH_NOT_FOUND', 'Batch not found.');
  const item = (await itemsByIds([b.itemId])).get(b.itemId)!;
  if (!needsWitness(item.schedule)) {
    throw unprocessable(
      'NOT_CONTROLLED',
      `${item.name} is not a Schedule X / NDPS drug: use a stock adjustment.`,
      [{ path: 'body.batchId', message: 'Not controlled' }],
    );
  }
  const w = await verifyWitness(input.witness, 'pharmacy.ip.dispense');
  if (w.id === meta.actorId) throw forbidden('SAME_PERSON', 'The witness must be someone else.');
  const id = newId();
  const balanceAfter = await prisma.$transaction(async (tx) => {
    const after = await moveStock(
      tx,
      {
        storeId: store.id,
        batchId: b.id,
        itemId: item.id,
        qty: -input.qty,
        type: 'WASTAGE',
        refType: REF.wastage,
        refId: id,
        note: input.reason,
        onShort: () => shortStock(item, 0, 'body.qty'),
      },
      meta,
    );
    await tx.pharmacyControlledEntry.create({
      data: {
        refType: REF.wastage,
        refId: id,
        signById: meta.actorId,
        witnessById: w.id,
        remarks: input.reason,
      },
    });
    await audit(tx, {
      ...meta,
      action: 'wastage',
      entity: 'stock_store',
      entityId: store.id,
      after: { id, batchId: b.id, qty: input.qty, reason: input.reason, witnessId: w.id },
    });
    return after;
  }, STOCK_TX);
  return { id, storeId: store.id, batchId: b.id, qty: input.qty, balanceAfter };
}
