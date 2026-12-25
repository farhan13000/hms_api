// Materials (A22, spec M11): procure-to-pay. Rate contracts, purchase requisitions with the approval matrix, RFQs
// (sealed quotes, comparative, L1 award), purchase orders (vendor / contract / quote / NPPA cap checks, versions),
// GRNs against a PO with the quality check, vendor invoices with the 3-way match, and the MSME ageing report.
// Items, vendors, stores and the stock ledger belong to the stock module: this file calls its service functions.
// Department indents, consumption and reorder are in stores.ts.
import type { z } from 'zod';
import { Prisma } from '../../generated/prisma/client.js';
import { audit } from '../../lib/audit.js';
import { conflict, forbidden, notFound, unprocessable } from '../../lib/errors.js';
import { toPaise } from '../../lib/money.js';
import { next } from '../../lib/numbering.js';
import { prisma, type Tx } from '../../lib/prisma.js';
import { addDays, dateIST, dbDateToString, stringToDbDate } from '../../lib/time.js';
import { getAppSetting } from '../settings/service.js';
import {
  grnsForPo,
  lastPurchaseRates,
  materialItemsByIds,
  postPoGrn,
  vendorsByIds,
  type MaterialItemView,
  type PoGrnLine,
  type VendorKycView,
} from '../stock/master.js';
import { grnLineTotals } from '../stock/rules.js';
import { getStore, mainStoreId } from '../stock/service.js';
import { userNames } from '../users/service.js';
import {
  checkApproval,
  dueDate,
  l1Vendor,
  matchLine,
  overallMatch,
  poBlockers,
  requiredLevel,
  shelfLife,
  sourcingRoute,
  type Level,
} from './rules.js';
import type * as S from './schemas.js';

type In<T extends z.ZodType> = z.output<T>;
export type Meta = { actorId: string; ip?: string | null; requestId?: string | null };
/** The approver's level from procurement.approve.l1..l4 (worked out in the route). */
export type Approver = { level: number };

export const MAT_TX = { maxWait: 10_000, timeout: 60_000 } as const;
const iso = (d: Date) => d.toISOString();
const isoOrNull = (d: Date | null) => (d ? d.toISOString() : null);
const day = (d: Date) => dbDateToString(d);
const n = (v: bigint) => toPaise(v);
const isUnique = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);

export const itemRef = (items: Map<string, MaterialItemView>, id: string) => {
  const i = items.get(id);
  return { id, code: i?.code ?? '-', name: i?.name ?? '-', unit: i?.unit ?? '-' };
};
export const person = (names: Map<string, string>, id: string | null) =>
  id ? { id, name: names.get(id) ?? '-' } : null;
const vendorRef = (vendors: Map<string, VendorKycView>, id: string) => ({
  id,
  name: vendors.get(id)?.name ?? '-',
});

async function loadItems(ids: readonly string[], db: Tx = prisma) {
  const items = await materialItemsByIds(ids, db);
  for (const [k, id] of ids.entries()) {
    const i = items.get(id);
    if (!i)
      throw unprocessable('ITEM_NOT_FOUND', 'Item not found.', [
        { path: `body.lines.${k}.itemId`, message: 'Not found' },
      ]);
  }
  return items;
}

async function vendorFor(id: string, db: Tx = prisma) {
  const v = (await vendorsByIds([id], db)).get(id);
  if (!v)
    throw unprocessable('VENDOR_NOT_FOUND', 'Vendor not found.', [
      { path: 'body.vendorId', message: 'Not found' },
    ]);
  return v;
}

/** 422 VENDOR_NOT_COMPLIANT when the vendor may not get a PO today (spec BR-02, TC-02). */
function assertCompliant(v: VendorKycView) {
  const problems = poBlockers(v, dateIST());
  if (problems.length) {
    throw unprocessable('VENDOR_NOT_COMPLIANT', `${v.name} cannot get a PO: ${problems.join('; ')}.`, [
      { path: 'body.vendorId', message: problems.join('; ') },
    ]);
  }
}

/** 403 MAKER_CHECKER / APPROVAL_LIMIT (spec BR-06, TC-05, TC-06). */
function assertCanApprove(requesterId: string, approverId: string, approver: Approver, required: Level) {
  const r = checkApproval({
    requesterId,
    approverId,
    approverLevel: approver.level,
    requiredLevel: required.level,
  });
  if (r === 'SELF')
    throw forbidden('MAKER_CHECKER', 'You raised this yourself: someone else must approve it.');
  if (r === 'LIMIT') {
    throw forbidden(
      'APPROVAL_LIMIT',
      `This needs approval at level ${required.level} (${required.label}); you approve up to level ${approver.level}.`,
    );
  }
}

async function levelFor(value: number, categories: readonly string[]) {
  return requiredLevel(value, categories, await getAppSetting('procurement.approvalMatrix'));
}
async function labelOf(level: number) {
  const m = await getAppSetting('procurement.approvalMatrix');
  return { level, label: m.bands.find((b) => b.level === level)?.label ?? `Level ${level}` };
}

// ================================================================================================================
// Rate contracts
// ================================================================================================================

type ContractRow = Prisma.MaterialsRateContractGetPayload<object>;

async function contractViews(rows: ContractRow[]) {
  const [vendors, items] = await Promise.all([
    vendorsByIds(rows.map((r) => r.vendorId)),
    materialItemsByIds(rows.map((r) => r.itemId)),
  ]);
  const today = dateIST();
  return rows.map((r) => ({
    id: r.id,
    vendor: vendorRef(vendors, r.vendorId),
    item: itemRef(items, r.itemId),
    rate: n(r.rate),
    validFrom: day(r.validFrom),
    validTo: day(r.validTo),
    moq: r.moq,
    leadDays: r.leadDays,
    terms: r.terms,
    status: r.status,
    cancelReason: r.cancelReason,
    validToday: r.status === 'ACTIVE' && day(r.validFrom) <= today && today <= day(r.validTo),
    createdAt: iso(r.createdAt),
  }));
}

export async function listContracts(q: In<typeof S.ContractListQuery>) {
  const on = q.validOn ? stringToDbDate(q.validOn) : undefined;
  const rows = await prisma.materialsRateContract.findMany({
    where: {
      itemId: q.itemId,
      vendorId: q.vendorId,
      ...(on ? { status: 'ACTIVE', validFrom: { lte: on }, validTo: { gte: on } } : {}),
    },
    orderBy: [{ validTo: 'desc' }, { createdAt: 'desc' }],
    take: 500,
  });
  return contractViews(rows);
}

/** The rate contract for vendor + item valid on `date` (the lowest rate when no vendor is given). */
export async function validContract(db: Tx, itemId: string, vendorId: string | null, date: string) {
  const d = stringToDbDate(date);
  return db.materialsRateContract.findFirst({
    where: {
      itemId,
      ...(vendorId ? { vendorId } : {}),
      status: 'ACTIVE',
      validFrom: { lte: d },
      validTo: { gte: d },
    },
    orderBy: { rate: 'asc' },
  });
}

export async function createContract(input: In<typeof S.CreateContract>, meta: Meta) {
  const [vendor, items] = await Promise.all([vendorFor(input.vendorId), materialItemsByIds([input.itemId])]);
  const item = items.get(input.itemId);
  if (!item)
    throw unprocessable('ITEM_NOT_FOUND', 'Item not found.', [{ path: 'body.itemId', message: 'Not found' }]);
  if (item.priceCap !== null && input.rate > item.priceCap) {
    throw unprocessable(
      'PRICE_CAP_EXCEEDED',
      `${item.name}: rate above the NPPA ceiling of ${item.priceCap} paise.`,
      [{ path: 'body.rate', message: `At most ${item.priceCap}` }],
    );
  }
  return prisma.$transaction(async (tx) => {
    const overlap = await tx.materialsRateContract.findFirst({
      where: {
        vendorId: vendor.id,
        itemId: item.id,
        status: 'ACTIVE',
        validFrom: { lte: stringToDbDate(input.validTo) },
        validTo: { gte: stringToDbDate(input.validFrom) },
      },
    });
    if (overlap) {
      throw conflict(
        'CONTRACT_OVERLAP',
        `${vendor.name} already has a contract for ${item.name} from ${day(overlap.validFrom)} to ${day(overlap.validTo)}.`,
      );
    }
    const row = await tx.materialsRateContract.create({
      data: {
        vendorId: vendor.id,
        itemId: item.id,
        rate: BigInt(input.rate),
        validFrom: stringToDbDate(input.validFrom),
        validTo: stringToDbDate(input.validTo),
        moq: input.moq,
        leadDays: input.leadDays,
        terms: input.terms ?? null,
        createdById: meta.actorId,
      },
    });
    await audit(tx, {
      ...meta,
      action: 'create',
      entity: 'materials_rate_contract',
      entityId: row.id,
      after: {
        vendorId: vendor.id,
        itemId: item.id,
        rate: input.rate,
        validFrom: input.validFrom,
        validTo: input.validTo,
      },
    });
    return (await contractViews([row]))[0]!;
  });
}

export async function cancelContract(id: string, input: In<typeof S.CancelBody>, meta: Meta) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.materialsRateContract.findUnique({ where: { id } });
    if (!before) throw notFound('CONTRACT_NOT_FOUND', 'Rate contract not found.');
    if (before.status !== 'ACTIVE')
      throw conflict('CONTRACT_NOT_ACTIVE', 'This contract is already cancelled.');
    const row = await tx.materialsRateContract.update({
      where: { id },
      data: { status: 'CANCELLED', cancelReason: input.reason },
    });
    await audit(tx, {
      ...meta,
      action: 'cancel',
      entity: 'materials_rate_contract',
      entityId: id,
      before: { status: before.status },
      after: { status: 'CANCELLED', reason: input.reason },
    });
    return (await contractViews([row]))[0]!;
  });
}

// ================================================================================================================
// Purchase requisitions
// ================================================================================================================

const prInclude = {
  lines: { orderBy: { sortOrder: 'asc' } },
} as const satisfies Prisma.MaterialsRequisitionInclude;
type PrRow = Prisma.MaterialsRequisitionGetPayload<{ include: typeof prInclude }>;

async function prViews(rows: PrRow[]) {
  const [items, names, m] = await Promise.all([
    materialItemsByIds(rows.flatMap((r) => r.lines.map((l) => l.itemId))),
    userNames(rows.flatMap((r) => [r.requestedById, r.decidedById].filter((x): x is string => !!x))),
    getAppSetting('procurement.approvalMatrix'),
  ]);
  return rows.map((r) => ({
    id: r.id,
    prNo: r.prNo,
    source: r.source,
    urgency: r.urgency,
    storeId: r.storeId,
    departmentId: r.departmentId,
    justification: r.justification,
    status: r.status,
    estValue: n(r.estValue),
    required: {
      level: r.requiredLevel,
      label: m.bands.find((b) => b.level === r.requiredLevel)?.label ?? `Level ${r.requiredLevel}`,
    },
    requestedBy: person(names, r.requestedById),
    decidedBy: person(names, r.decidedById),
    decidedAt: isoOrNull(r.decidedAt),
    decisionReason: r.decisionReason,
    createdAt: iso(r.createdAt),
    lines: r.lines.map((l) => ({
      id: l.id,
      item: { ...itemRef(items, l.itemId), category: items.get(l.itemId)?.category ?? 'SURGICAL' },
      qty: l.qty,
      estRate: n(l.estRate),
      estValue: n(l.estValue),
      route: l.route,
      contractId: l.contractId,
      orderedQty: l.orderedQty,
      note: l.note,
    })),
  }));
}
export type PrView = Awaited<ReturnType<typeof prViews>>[number];

export async function getPr(id: string, db: Tx = prisma) {
  const row = await db.materialsRequisition.findUnique({ where: { id }, include: prInclude });
  if (!row) throw notFound('PR_NOT_FOUND', 'Purchase requisition not found.');
  return (await prViews([row]))[0]!;
}

export async function listPrs(q: In<typeof S.PrListQuery>) {
  const where = { status: q.status, source: q.source };
  const [rows, total] = await Promise.all([
    prisma.materialsRequisition.findMany({
      where,
      include: prInclude,
      orderBy: [{ urgency: 'desc' }, { createdAt: 'desc' }],
      skip: (q.page - 1) * q.pageSize,
      take: q.pageSize,
    }),
    prisma.materialsRequisition.count({ where }),
  ]);
  return { items: await prViews(rows), total, page: q.page, pageSize: q.pageSize };
}

export type PrDraft = {
  source: 'MANUAL' | 'AUTO_REORDER' | 'PHARMACY' | 'CAPITAL';
  urgency: 'ROUTINE' | 'URGENT';
  storeId?: string | undefined;
  departmentId?: string | undefined;
  justification?: string | undefined;
  lines: { itemId: string; qty: number; estRate?: number | undefined; note?: string | undefined }[];
};

/**
 * Raises a PR in the caller's transaction. Each line's estimated rate: the cheapest valid rate contract, else the
 * last GRN rate, else the requester's estimate. The route comes from the contract / value (spec "Sourcing rules"),
 * the approval level from the total and the item categories.
 */
export async function createPrTx(tx: Tx, d: PrDraft, meta: Meta) {
  const ids = d.lines.map((l) => l.itemId);
  const [items, lastRates, limits] = await Promise.all([
    loadItems(ids, tx),
    lastPurchaseRates(ids, tx),
    getAppSetting('procurement.sourcingLimits'),
  ]);
  const today = dateIST();
  const lines = [];
  for (const [k, l] of d.lines.entries()) {
    const item = items.get(l.itemId)!;
    if (!item.isActive) {
      throw unprocessable('ITEM_INACTIVE', `${item.name} is inactive.`, [
        { path: `body.lines.${k}.itemId`, message: 'Inactive' },
      ]);
    }
    const contract = await validContract(tx, item.id, null, today);
    const estRate = contract ? n(contract.rate) : (lastRates.get(item.id)?.rate ?? l.estRate);
    if (estRate === undefined) {
      throw unprocessable(
        'VALIDATION_FAILED',
        `No contract or past purchase rate for ${item.name}: give an estimate.`,
        [{ path: `body.lines.${k}.estRate`, message: 'Required for this item' }],
      );
    }
    const estValue = estRate * l.qty;
    lines.push({
      itemId: item.id,
      qty: l.qty,
      estRate: BigInt(estRate),
      estValue: BigInt(estValue),
      route: sourcingRoute(
        { hasContract: !!contract, value: estValue, isCapital: item.isCapital || d.source === 'CAPITAL' },
        limits,
      ),
      contractId: contract?.id ?? null,
      note: l.note ?? null,
      sortOrder: k,
    });
  }
  const estValue = sum(lines.map((l) => Number(l.estValue)));
  const level = await levelFor(
    estValue,
    lines.map((l) => items.get(l.itemId)!.category),
  );
  const prNo = await next(tx, 'PURCHASE_REQ');
  const pr = await tx.materialsRequisition.create({
    data: {
      prNo,
      source: d.source,
      urgency: d.urgency,
      storeId: d.storeId ?? null,
      departmentId: d.departmentId ?? null,
      justification: d.justification ?? null,
      estValue: BigInt(estValue),
      requiredLevel: level.level,
      requestedById: meta.actorId,
      lines: { create: lines },
    },
  });
  await audit(tx, {
    ...meta,
    action: 'create',
    entity: 'materials_requisition',
    entityId: pr.id,
    after: {
      prNo,
      source: d.source,
      urgency: d.urgency,
      estValue,
      requiredLevel: level.level,
      lines: lines.length,
    },
  });
  return pr.id;
}

export async function createPr(input: In<typeof S.CreatePr>, meta: Meta) {
  const id = await prisma.$transaction((tx) => createPrTx(tx, input, meta), MAT_TX);
  return getPr(id);
}

export async function decidePr(id: string, input: In<typeof S.Decide>, approver: Approver, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const pr = await tx.materialsRequisition.findUnique({ where: { id } });
    if (!pr) throw notFound('PR_NOT_FOUND', 'Purchase requisition not found.');
    if (pr.status !== 'SUBMITTED')
      throw conflict('PR_NOT_PENDING', `This PR is already ${pr.status.toLowerCase()}.`);
    if (input.decision === 'APPROVE') {
      assertCanApprove(pr.requestedById, meta.actorId, approver, await labelOf(pr.requiredLevel));
    }
    const status = input.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED';
    // conditional update: two approvers at the same moment, one wins
    const done = await tx.materialsRequisition.updateMany({
      where: { id, status: 'SUBMITTED' },
      data: {
        status,
        decidedById: meta.actorId,
        decidedAt: new Date(),
        decisionReason: input.reason ?? null,
      },
    });
    if (!done.count) throw conflict('PR_NOT_PENDING', 'This PR was decided a moment ago.');
    await audit(tx, {
      ...meta,
      action: input.decision === 'APPROVE' ? 'approve' : 'reject',
      entity: 'materials_requisition',
      entityId: id,
      before: { status: 'SUBMITTED' },
      after: { status, reason: input.reason ?? null, level: approver.level },
    });
  });
  return getPr(id);
}

// ================================================================================================================
// RFQ (sealed quotes, comparative, award)
// ================================================================================================================

const rfqInclude = {
  lines: { orderBy: { sortOrder: 'asc' } },
  quotes: { orderBy: { submittedAt: 'asc' } },
} as const satisfies Prisma.MaterialsRfqInclude;
type RfqRow = Prisma.MaterialsRfqGetPayload<{ include: typeof rfqInclude }>;
type QuoteLine = {
  rfqLineId: string;
  rate: number;
  gstRateBp: number;
  leadDays: number | null;
  make: string | null;
};
const quoteLines = (q: { lines: Prisma.JsonValue }) =>
  Array.isArray(q.lines) ? (q.lines as QuoteLine[]) : [];

async function rfqView(r: RfqRow) {
  const [vendors, items] = await Promise.all([
    vendorsByIds([...r.vendorIds, ...(r.awardedVendorId ? [r.awardedVendorId] : [])]),
    materialItemsByIds(r.lines.map((l) => l.itemId)),
  ]);
  const sealed = r.status === 'OPEN';
  return {
    id: r.id,
    rfqNo: r.rfqNo,
    title: r.title,
    closesAt: iso(r.closesAt),
    status: r.status,
    sealed,
    vendors: r.vendorIds.map((v) => vendorRef(vendors, v)),
    lines: r.lines.map((l) => ({
      id: l.id,
      item: itemRef(items, l.itemId),
      qty: l.qty,
      spec: l.spec,
      prLineId: l.prLineId,
    })),
    quotesReceived: r.quotes.length,
    // sealed (spec BR-04, TC-07): nobody sees a rate before the RFQ is opened after its close time
    quotes: sealed
      ? null
      : r.quotes.map((q) => ({
          id: q.id,
          vendor: vendorRef(vendors, q.vendorId),
          lines: quoteLines(q),
          total: n(q.total),
          technical: q.technical,
          technicalNote: q.technicalNote,
          submittedAt: iso(q.submittedAt),
        })),
    openedAt: isoOrNull(r.openedAt),
    awardedVendor: r.awardedVendorId ? vendorRef(vendors, r.awardedVendorId) : null,
    deviationReason: r.deviationReason,
    createdAt: iso(r.createdAt),
  };
}

async function rfqRow(id: string, db: Tx = prisma) {
  const row = await db.materialsRfq.findUnique({ where: { id }, include: rfqInclude });
  if (!row) throw notFound('RFQ_NOT_FOUND', 'RFQ not found.');
  return row;
}
export const getRfq = async (id: string) => rfqView(await rfqRow(id));

export async function listRfqs(q: In<typeof S.RfqListQuery>) {
  const where = { status: q.status };
  const [rows, total] = await Promise.all([
    prisma.materialsRfq.findMany({
      where,
      include: rfqInclude,
      orderBy: { createdAt: 'desc' },
      skip: (q.page - 1) * q.pageSize,
      take: q.pageSize,
    }),
    prisma.materialsRfq.count({ where }),
  ]);
  return { items: await Promise.all(rows.map(rfqView)), total, page: q.page, pageSize: q.pageSize };
}

export async function createRfq(input: In<typeof S.CreateRfq>, meta: Meta) {
  if (input.closesAt.getTime() <= Date.now()) {
    throw unprocessable('VALIDATION_FAILED', 'The close time must be in the future.', [
      { path: 'body.closesAt', message: 'In the future' },
    ]);
  }
  const vendorIds = [...new Set(input.vendorIds)];
  const vendors = await vendorsByIds(vendorIds);
  for (const [k, v] of vendorIds.entries()) {
    const found = vendors.get(v);
    if (!found)
      throw unprocessable('VENDOR_NOT_FOUND', 'Vendor not found.', [
        { path: `body.vendorIds.${k}`, message: 'Not found' },
      ]);
    if (found.status === 'BLOCKED') {
      throw unprocessable('VENDOR_NOT_COMPLIANT', `${found.name} is blocked.`, [
        { path: `body.vendorIds.${k}`, message: 'Blocked' },
      ]);
    }
  }
  await loadItems(input.lines.map((l) => l.itemId));
  const id = await prisma.$transaction(async (tx) => {
    const rfqNo = await next(tx, 'RFQ');
    const row = await tx.materialsRfq.create({
      data: {
        rfqNo,
        title: input.title,
        closesAt: input.closesAt,
        vendorIds,
        createdById: meta.actorId,
        lines: {
          create: input.lines.map((l, k) => ({
            itemId: l.itemId,
            qty: l.qty,
            spec: l.spec ?? null,
            prLineId: l.prLineId ?? null,
            sortOrder: k,
          })),
        },
      },
    });
    await audit(tx, {
      ...meta,
      action: 'create',
      entity: 'materials_rfq',
      entityId: row.id,
      after: { rfqNo, closesAt: iso(input.closesAt), vendors: vendorIds.length, lines: input.lines.length },
    });
    return row.id;
  });
  return getRfq(id);
}

/** A vendor's quote (entered by purchase until the vendor portal), every RFQ line, before the close time. */
export async function submitQuote(id: string, input: In<typeof S.SubmitQuote>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const r = await rfqRow(id, tx);
    if (r.status !== 'OPEN' || r.closesAt.getTime() <= Date.now()) {
      throw conflict('RFQ_CLOSED', 'This RFQ no longer takes quotes.');
    }
    if (!r.vendorIds.includes(input.vendorId)) {
      throw unprocessable('VENDOR_NOT_INVITED', 'This vendor was not invited to the RFQ.', [
        { path: 'body.vendorId', message: 'Not invited' },
      ]);
    }
    const byLine = new Map(input.lines.map((l) => [l.rfqLineId, l]));
    const missing = r.lines.filter((l) => !byLine.has(l.id));
    const extra = input.lines.filter((l) => !r.lines.some((x) => x.id === l.rfqLineId));
    if (missing.length || extra.length || byLine.size !== input.lines.length) {
      throw unprocessable('VALIDATION_FAILED', 'Quote every RFQ line exactly once.', [
        { path: 'body.lines', message: `${missing.length} line(s) missing, ${extra.length} unknown` },
      ]);
    }
    const lines: QuoteLine[] = r.lines.map((l) => {
      const q = byLine.get(l.id)!;
      return {
        rfqLineId: l.id,
        rate: q.rate,
        gstRateBp: q.gstRateBp,
        leadDays: q.leadDays ?? null,
        make: q.make ?? null,
      };
    });
    const total = sum(r.lines.map((l) => byLine.get(l.id)!.rate * l.qty));
    const data = {
      lines,
      total: BigInt(total),
      technical: 'PENDING' as const,
      technicalNote: null,
      enteredById: meta.actorId,
      submittedAt: new Date(),
    };
    const q = await tx.materialsQuote.upsert({
      where: { rfqId_vendorId: { rfqId: id, vendorId: input.vendorId } },
      create: { rfqId: id, vendorId: input.vendorId, ...data },
      update: data,
    });
    // the rates stay out of the audit row until the RFQ is opened (sealed)
    await audit(tx, {
      ...meta,
      action: 'quote',
      entity: 'materials_rfq',
      entityId: id,
      after: { quoteId: q.id, vendorId: input.vendorId },
    });
  });
  return getRfq(id);
}

export async function openRfq(id: string, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const r = await rfqRow(id, tx);
    if (r.status !== 'OPEN') throw conflict('RFQ_NOT_OPEN', `This RFQ is already ${r.status.toLowerCase()}.`);
    if (r.closesAt.getTime() > Date.now()) {
      throw conflict('RFQ_SEALED', `Quotes are sealed until ${iso(r.closesAt)} (spec BR-04).`);
    }
    await tx.materialsRfq.update({
      where: { id },
      data: { status: 'OPENED', openedAt: new Date(), openedById: meta.actorId },
    });
    await audit(tx, {
      ...meta,
      action: 'open',
      entity: 'materials_rfq',
      entityId: id,
      after: { quotes: r.quotes.length },
    });
  });
  return getRfq(id);
}

export async function evaluateQuote(
  id: string,
  quoteId: string,
  input: In<typeof S.TechnicalEval>,
  meta: Meta,
) {
  await prisma.$transaction(async (tx) => {
    const r = await rfqRow(id, tx);
    if (r.status !== 'OPENED')
      throw conflict('RFQ_NOT_OPENED', 'Quotes are evaluated after the RFQ is opened, before the award.');
    const q = r.quotes.find((x) => x.id === quoteId);
    if (!q) throw notFound('QUOTE_NOT_FOUND', 'Quote not found.');
    await tx.materialsQuote.update({
      where: { id: quoteId },
      data: { technical: input.technical, technicalNote: input.note ?? null },
    });
    await audit(tx, {
      ...meta,
      action: 'technical',
      entity: 'materials_rfq',
      entityId: id,
      before: { quoteId, technical: q.technical },
      after: { quoteId, technical: input.technical, note: input.note ?? null },
    });
  });
  return getRfq(id);
}

export async function comparative(id: string) {
  const r = await rfqRow(id);
  if (r.status === 'OPEN' || r.status === 'CANCELLED') {
    throw conflict('RFQ_SEALED', 'The comparative statement is ready once the RFQ is opened.');
  }
  const itemIds = r.lines.map((l) => l.itemId);
  const [vendors, items, lastRates, limits] = await Promise.all([
    vendorsByIds(r.quotes.map((q) => q.vendorId)),
    materialItemsByIds(itemIds),
    lastPurchaseRates(itemIds),
    getAppSetting('procurement.sourcingLimits'),
  ]);
  const quotes = r.quotes.map((q) => ({ ...q, total: n(q.total), lines: quoteLines(q) }));
  const l1 = l1Vendor(quotes);
  const ranked = quotes.filter((q) => q.technical === 'PASS').sort((a, b) => a.total - b.total);
  return {
    rfqId: r.id,
    minQuotes: limits.minQuotes,
    enoughQuotes: quotes.length >= limits.minQuotes,
    l1VendorId: l1,
    vendors: quotes.map((q) => ({
      vendor: vendorRef(vendors, q.vendorId),
      total: q.total,
      technical: q.technical,
      rank: q.technical === 'PASS' ? ranked.findIndex((x) => x.id === q.id) + 1 : null,
    })),
    lines: r.lines.map((l) => {
      const cap = items.get(l.itemId)?.priceCap ?? null;
      return {
        rfqLineId: l.id,
        item: itemRef(items, l.itemId),
        qty: l.qty,
        lastPurchaseRate: lastRates.get(l.itemId)?.rate ?? null,
        priceCap: cap,
        quotes: quotes.map((q) => {
          const ql = q.lines.find((x) => x.rfqLineId === l.id)!;
          return {
            vendorId: q.vendorId,
            rate: ql.rate,
            gstRateBp: ql.gstRateBp,
            overCap: cap !== null && ql.rate > cap,
          };
        }),
      };
    }),
  };
}

/** Award to a technically passed vendor; any other than L1 needs a written reason (spec BR-05, TC-08). */
export async function awardRfq(id: string, input: In<typeof S.Award>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const r = await rfqRow(id, tx);
    if (r.status !== 'OPENED') throw conflict('RFQ_NOT_OPENED', 'Only an opened RFQ can be awarded.');
    const q = r.quotes.find((x) => x.vendorId === input.vendorId);
    if (!q)
      throw unprocessable('QUOTE_NOT_FOUND', 'This vendor has no quote.', [
        { path: 'body.vendorId', message: 'No quote' },
      ]);
    if (q.technical !== 'PASS') {
      throw unprocessable('QUOTE_NOT_QUALIFIED', 'Only a technically passed quote can be awarded.', [
        { path: 'body.vendorId', message: `Technical: ${q.technical}` },
      ]);
    }
    const l1 = l1Vendor(r.quotes.map((x) => ({ ...x, total: n(x.total) })));
    if (l1 !== input.vendorId && !input.reason) {
      throw unprocessable(
        'L1_REASON_REQUIRED',
        'This is not the lowest qualified quote (L1): write the reason.',
        [{ path: 'body.reason', message: 'Required when not L1' }],
      );
    }
    await tx.materialsRfq.update({
      where: { id },
      data: {
        status: 'AWARDED',
        awardedVendorId: input.vendorId,
        deviationReason: l1 === input.vendorId ? null : input.reason!,
        awardedById: meta.actorId,
        awardedAt: new Date(),
      },
    });
    await audit(tx, {
      ...meta,
      action: 'award',
      entity: 'materials_rfq',
      entityId: id,
      after: { vendorId: input.vendorId, l1, total: n(q.total), reason: input.reason ?? null },
    });
  });
  return getRfq(id);
}

// ================================================================================================================
// Purchase orders
// ================================================================================================================

const poInclude = {
  lines: { orderBy: { lineNo: 'asc' } },
  revisions: { orderBy: { version: 'asc' } },
} as const satisfies Prisma.MaterialsPoInclude;
type PoRow = Prisma.MaterialsPoGetPayload<{ include: typeof poInclude }>;

async function poView(p: PoRow, db: Tx = prisma) {
  const [vendors, items, names, store, grns, required] = await Promise.all([
    vendorsByIds([p.vendorId], db),
    materialItemsByIds(
      p.lines.map((l) => l.itemId),
      db,
    ),
    userNames(
      [p.createdById, p.approvedById, ...p.revisions.map((r) => r.byId)].filter((x): x is string => !!x),
    ),
    getStore(p.storeId, db),
    grnsForPo(p.id, db),
    labelOf(p.requiredLevel),
  ]);
  return {
    id: p.id,
    poNo: p.poNo,
    version: p.version,
    vendor: vendorRef(vendors, p.vendorId),
    type: p.type,
    status: p.status,
    store: { id: store.id, name: store.name },
    prId: p.prId,
    rfqId: p.rfqId,
    paymentTermsDays: p.paymentTermsDays,
    deliveryBy: p.deliveryBy ? day(p.deliveryBy) : null,
    taxable: n(p.taxable),
    gst: n(p.gst),
    total: n(p.total),
    required,
    note: p.note,
    createdBy: person(names, p.createdById),
    approvedBy: person(names, p.approvedById),
    approvedAt: isoOrNull(p.approvedAt),
    sentAt: isoOrNull(p.sentAt),
    acknowledgedAt: isoOrNull(p.acknowledgedAt),
    closedAt: isoOrNull(p.closedAt),
    cancelReason: p.cancelReason,
    createdAt: iso(p.createdAt),
    lines: p.lines.map((l) => ({
      id: l.id,
      lineNo: l.lineNo,
      item: { ...itemRef(items, l.itemId), tracking: items.get(l.itemId)?.tracking ?? 'NONE' },
      qty: l.qty,
      rate: n(l.rate),
      gstRateBp: l.gstRateBp,
      taxable: n(l.taxable),
      gst: n(l.gst),
      amount: n(l.amount),
      receivedQty: l.receivedQty,
      invoicedQty: l.invoicedQty,
      balance: Math.max(0, l.qty - l.receivedQty),
      prLineId: l.prLineId,
      contractId: l.contractId,
    })),
    revisions: p.revisions.map((r) => ({
      version: r.version,
      reason: r.reason,
      by: person(names, r.byId),
      at: iso(r.at),
    })),
    grns,
  };
}
export type PoView = Awaited<ReturnType<typeof poView>>;

async function poRow(id: string, db: Tx = prisma) {
  const row = await db.materialsPo.findUnique({ where: { id }, include: poInclude });
  if (!row) throw notFound('PO_NOT_FOUND', 'Purchase order not found.');
  return row;
}
export const getPo = async (id: string, db: Tx = prisma) => poView(await poRow(id, db), db);

/** Locks the PO row: GRNs, invoices and amendments of one PO run one at a time. */
const lockPo = (tx: Tx, id: string) =>
  tx.$queryRaw`SELECT id FROM materials_pos WHERE id = ${id}::uuid FOR UPDATE`;

export async function listPos(q: In<typeof S.PoListQuery>) {
  const where = { status: q.status, vendorId: q.vendorId };
  const [rows, total] = await Promise.all([
    prisma.materialsPo.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (q.page - 1) * q.pageSize,
      take: q.pageSize,
    }),
    prisma.materialsPo.count({ where }),
  ]);
  const vendors = await vendorsByIds(rows.map((r) => r.vendorId));
  return {
    items: rows.map((p) => ({
      id: p.id,
      poNo: p.poNo,
      version: p.version,
      vendor: vendorRef(vendors, p.vendorId),
      type: p.type,
      status: p.status,
      total: n(p.total),
      deliveryBy: p.deliveryBy ? day(p.deliveryBy) : null,
      createdAt: iso(p.createdAt),
    })),
    total,
    page: q.page,
    pageSize: q.pageSize,
  };
}

type LineIn = { itemId: string; qty: number; rate: number; gstRateBp?: number | undefined };

/**
 * The price rules of PO lines (spec BR-03, BR-07, TC-03, TC-04): never above the awarded quote (RFQ PO), never
 * above the vendor's valid rate contract, never above the NPPA ceiling. Returns the priced lines with totals.
 */
async function priceLines(
  tx: Tx,
  vendorId: string,
  lines: readonly LineIn[],
  items: Map<string, MaterialItemView>,
  quoteRates: Map<string, number> | null,
) {
  const today = dateIST();
  const out = [];
  for (const [k, l] of lines.entries()) {
    const item = items.get(l.itemId)!;
    const path = `body.lines.${k}.rate`;
    if (quoteRates) {
      const quoted = quoteRates.get(item.id);
      if (quoted === undefined) {
        throw unprocessable('VALIDATION_FAILED', `${item.name} is not on the awarded quote.`, [
          { path: `body.lines.${k}.itemId`, message: 'Not on the RFQ' },
        ]);
      }
      if (l.rate > quoted) {
        throw unprocessable(
          'RATE_ABOVE_CONTRACT',
          `${item.name}: rate above the awarded quote (${quoted} paise).`,
          [{ path, message: `At most ${quoted}` }],
        );
      }
    }
    const contract = await validContract(tx, item.id, vendorId, today);
    if (contract && l.rate > n(contract.rate)) {
      throw unprocessable(
        'RATE_ABOVE_CONTRACT',
        `${item.name}: rate above the rate contract (${n(contract.rate)} paise).`,
        [{ path, message: `At most ${n(contract.rate)}` }],
      );
    }
    if (item.priceCap !== null && l.rate > item.priceCap) {
      throw unprocessable(
        'PRICE_CAP_EXCEEDED',
        `${item.name}: rate above the NPPA ceiling (${item.priceCap} paise).`,
        [{ path, message: `At most ${item.priceCap}` }],
      );
    }
    const gstRateBp = l.gstRateBp ?? item.gstRateBp;
    const t = grnLineTotals({ qty: l.qty, rate: l.rate, gstRateBp });
    out.push({
      itemId: item.id,
      qty: l.qty,
      rate: l.rate,
      gstRateBp,
      ...t,
      contractId: contract?.id ?? null,
    });
  }
  return out;
}

async function quoteRatesOf(tx: Tx, rfqId: string, vendorId: string) {
  const r = await rfqRow(rfqId, tx);
  if (r.status !== 'AWARDED' || r.awardedVendorId !== vendorId) {
    throw conflict('RFQ_NOT_AWARDED', 'The RFQ is not awarded to this vendor.');
  }
  const q = r.quotes.find((x) => x.vendorId === vendorId)!;
  const byLine = new Map(quoteLines(q).map((l) => [l.rfqLineId, l.rate]));
  return new Map(r.lines.map((l) => [l.itemId, byLine.get(l.id)!]));
}

export async function createPo(input: In<typeof S.CreatePo>, meta: Meta) {
  const vendor = await vendorFor(input.vendorId);
  assertCompliant(vendor);
  const storeId = input.storeId ?? (await mainStoreId());
  await getStore(storeId);
  const items = await loadItems(input.lines.map((l) => l.itemId));
  const id = await prisma.$transaction(async (tx) => {
    const quoteRates = input.rfqId ? await quoteRatesOf(tx, input.rfqId, vendor.id) : null;
    const priced = await priceLines(tx, vendor.id, input.lines, items, quoteRates);

    // PR lines: the PR must be approved and the line must still have units to order
    if (input.lines.some((l) => l.prLineId) && !input.prId) {
      throw unprocessable('VALIDATION_FAILED', 'Give the PR of the PR lines.', [
        { path: 'body.prId', message: 'Required with prLineId' },
      ]);
    }
    if (input.prId) {
      const pr = await tx.materialsRequisition.findUnique({
        where: { id: input.prId },
        include: { lines: true },
      });
      if (!pr)
        throw unprocessable('PR_NOT_FOUND', 'PR not found.', [{ path: 'body.prId', message: 'Not found' }]);
      if (pr.status !== 'APPROVED')
        throw conflict('PR_NOT_APPROVED', `PR ${pr.prNo} is ${pr.status.toLowerCase()}, not approved.`);
      for (const [k, l] of input.lines.entries()) {
        if (!l.prLineId) continue;
        const pl = pr.lines.find((x) => x.id === l.prLineId);
        if (!pl || pl.itemId !== l.itemId) {
          throw unprocessable('VALIDATION_FAILED', 'This PR line is not on the PR (or is another item).', [
            { path: `body.lines.${k}.prLineId`, message: 'Not on the PR' },
          ]);
        }
        const done = await tx.materialsRequisitionLine.updateMany({
          where: { id: pl.id, orderedQty: { lte: pl.qty - l.qty } },
          data: { orderedQty: { increment: l.qty } },
        });
        if (!done.count) {
          throw unprocessable(
            'QTY_EXCEEDS_PR',
            `Only ${pl.qty - pl.orderedQty} units of this PR line are left to order.`,
            [{ path: `body.lines.${k}.qty`, message: `At most ${pl.qty - pl.orderedQty}` }],
          );
        }
      }
      const left = await tx.materialsRequisitionLine.count({
        where: { prId: pr.id, orderedQty: { lt: tx.materialsRequisitionLine.fields.qty } },
      });
      if (!left) await tx.materialsRequisition.update({ where: { id: pr.id }, data: { status: 'CLOSED' } });
    }

    const total = sum(priced.map((l) => l.amount));
    const level = await levelFor(
      total,
      priced.map((l) => items.get(l.itemId)!.category),
    );
    const poNo = await next(tx, 'PURCHASE_ORDER');
    const type = input.type ?? (priced.every((l) => l.contractId) ? 'CONTRACT' : 'STANDARD');
    const po = await tx.materialsPo.create({
      data: {
        poNo,
        vendorId: vendor.id,
        type,
        storeId,
        prId: input.prId ?? null,
        rfqId: input.rfqId ?? null,
        paymentTermsDays: input.paymentTermsDays ?? vendor.paymentTermsDays,
        deliveryBy: input.deliveryBy ? stringToDbDate(input.deliveryBy) : null,
        taxable: BigInt(sum(priced.map((l) => l.taxable))),
        gst: BigInt(sum(priced.map((l) => l.gst))),
        total: BigInt(total),
        requiredLevel: level.level,
        note: input.note ?? null,
        createdById: meta.actorId,
        lines: {
          create: priced.map((l, k) => ({
            lineNo: k + 1,
            itemId: l.itemId,
            qty: l.qty,
            rate: BigInt(l.rate),
            gstRateBp: l.gstRateBp,
            taxable: BigInt(l.taxable),
            gst: BigInt(l.gst),
            amount: BigInt(l.amount),
            prLineId: input.lines[k]!.prLineId ?? null,
            contractId: l.contractId,
          })),
        },
      },
    });
    await audit(tx, {
      ...meta,
      action: 'create',
      entity: 'materials_po',
      entityId: po.id,
      after: { poNo, vendorId: vendor.id, type, total, requiredLevel: level.level, lines: priced.length },
    });
    return po.id;
  }, MAT_TX);
  return getPo(id);
}

/** Approval by the matrix; the vendor is checked again (it may have been blocked since the draft). */
export async function approvePo(id: string, approver: Approver, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    await lockPo(tx, id);
    const po = await poRow(id, tx);
    if (po.status !== 'DRAFT')
      throw conflict('PO_NOT_DRAFT', `This PO is ${po.status.toLowerCase()}, not waiting for approval.`);
    assertCanApprove(po.createdById, meta.actorId, approver, await labelOf(po.requiredLevel));
    assertCompliant(await vendorFor(po.vendorId, tx));
    // an amended PO that had already received goods goes back to PARTIAL
    const status = po.lines.some((l) => l.receivedQty > 0) ? 'PARTIAL' : 'APPROVED';
    await tx.materialsPo.update({
      where: { id },
      data: { status, approvedById: meta.actorId, approvedAt: new Date() },
    });
    await audit(tx, {
      ...meta,
      action: 'approve',
      entity: 'materials_po',
      entityId: id,
      before: { status: 'DRAFT' },
      after: { status, version: po.version, level: approver.level },
    });
  });
  return getPo(id);
}

const snapshot = (p: PoRow) => ({
  version: p.version,
  status: p.status,
  total: n(p.total),
  paymentTermsDays: p.paymentTermsDays,
  deliveryBy: p.deliveryBy ? day(p.deliveryBy) : null,
  lines: p.lines.map((l) => ({
    lineNo: l.lineNo,
    itemId: l.itemId,
    qty: l.qty,
    rate: n(l.rate),
    gstRateBp: l.gstRateBp,
  })),
});

/**
 * Amendment (spec "PO versioned"): the old PO is kept as a revision, the lines are replaced, version + 1 and the PO
 * needs approval again. A line that has received goods stays (same item, quantity not below what arrived).
 */
export async function amendPo(id: string, input: In<typeof S.AmendPo>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    await lockPo(tx, id);
    const po = await poRow(id, tx);
    if (!['APPROVED', 'SENT', 'ACKNOWLEDGED', 'PARTIAL'].includes(po.status)) {
      throw conflict('PO_NOT_AMENDABLE', `A ${po.status.toLowerCase()} PO cannot be amended.`);
    }
    const items = await loadItems(
      input.lines.map((l) => l.itemId),
      tx,
    );
    const byNo = new Map(po.lines.map((l) => [l.lineNo, l]));
    for (const [k, l] of input.lines.entries()) {
      if (l.lineNo === undefined) continue;
      const old = byNo.get(l.lineNo);
      if (!old || old.itemId !== l.itemId) {
        throw unprocessable('VALIDATION_FAILED', `Line ${l.lineNo} is not on the PO with this item.`, [
          { path: `body.lines.${k}.lineNo`, message: 'Unknown line or another item' },
        ]);
      }
      if (l.qty < old.receivedQty) {
        throw unprocessable(
          'QTY_BELOW_RECEIVED',
          `Line ${l.lineNo} has already received ${old.receivedQty} units.`,
          [{ path: `body.lines.${k}.qty`, message: `At least ${old.receivedQty}` }],
        );
      }
    }
    const kept = new Set(input.lines.map((l) => l.lineNo).filter((x): x is number => x !== undefined));
    const dropped = po.lines.filter((l) => !kept.has(l.lineNo));
    const busy = dropped.find((l) => l.receivedQty > 0 || l.invoicedQty > 0);
    if (busy)
      throw conflict('LINE_HAS_RECEIPTS', `Line ${busy.lineNo} has received goods and cannot be removed.`);

    // A line raised from a PR keeps the PR's ordered count right: more units only while the PR line has them left,
    // fewer (or a dropped line) give units back; the PR reopens or closes to match.
    const prDelta = new Map<string, number>();
    for (const l of input.lines) {
      const old = l.lineNo === undefined ? undefined : byNo.get(l.lineNo);
      if (old?.prLineId) prDelta.set(old.prLineId, (prDelta.get(old.prLineId) ?? 0) + l.qty - old.qty);
    }
    for (const l of dropped) {
      if (l.prLineId) prDelta.set(l.prLineId, (prDelta.get(l.prLineId) ?? 0) - l.qty);
    }
    for (const [prLineId, delta] of prDelta) {
      if (!delta) continue;
      const pl = await tx.materialsRequisitionLine.findUniqueOrThrow({ where: { id: prLineId } });
      const done = await tx.materialsRequisitionLine.updateMany({
        where: { id: prLineId, orderedQty: { lte: pl.qty - delta } },
        data: { orderedQty: { increment: delta } },
      });
      if (!done.count) {
        throw unprocessable(
          'QTY_EXCEEDS_PR',
          `Only ${pl.qty - pl.orderedQty} more units of this PR line are left to order.`,
          [{ path: 'body.lines', message: `At most ${pl.qty - pl.orderedQty} more` }],
        );
      }
    }
    if (po.prId && prDelta.size) {
      const left = await tx.materialsRequisitionLine.count({
        where: { prId: po.prId, orderedQty: { lt: tx.materialsRequisitionLine.fields.qty } },
      });
      await tx.materialsRequisition.updateMany({
        where: { id: po.prId, status: left ? 'CLOSED' : 'APPROVED' },
        data: { status: left ? 'APPROVED' : 'CLOSED' },
      });
    }

    const quoteRates = po.rfqId ? await quoteRatesOf(tx, po.rfqId, po.vendorId) : null;
    const priced = await priceLines(tx, po.vendorId, input.lines, items, quoteRates);
    const before = snapshot(po);
    await tx.materialsPoRevision.create({
      data: { poId: id, version: po.version, snapshot: before, reason: input.reason, byId: meta.actorId },
    });
    let nextNo = Math.max(0, ...po.lines.map((l) => l.lineNo));
    for (const l of dropped) await tx.materialsPoLine.delete({ where: { id: l.id } });
    for (const [k, l] of priced.entries()) {
      const lineNo = input.lines[k]!.lineNo;
      const data = {
        qty: l.qty,
        rate: BigInt(l.rate),
        gstRateBp: l.gstRateBp,
        taxable: BigInt(l.taxable),
        gst: BigInt(l.gst),
        amount: BigInt(l.amount),
        contractId: l.contractId,
      };
      if (lineNo !== undefined)
        await tx.materialsPoLine.update({ where: { poId_lineNo: { poId: id, lineNo } }, data });
      else
        await tx.materialsPoLine.create({ data: { ...data, poId: id, lineNo: ++nextNo, itemId: l.itemId } });
    }
    const total = sum(priced.map((l) => l.amount));
    const level = await levelFor(
      total,
      priced.map((l) => items.get(l.itemId)!.category),
    );
    await tx.materialsPo.update({
      where: { id },
      data: {
        version: { increment: 1 },
        status: 'DRAFT',
        approvedById: null,
        approvedAt: null,
        taxable: BigInt(sum(priced.map((l) => l.taxable))),
        gst: BigInt(sum(priced.map((l) => l.gst))),
        total: BigInt(total),
        requiredLevel: level.level,
        ...(input.paymentTermsDays !== undefined ? { paymentTermsDays: input.paymentTermsDays } : {}),
        ...(input.deliveryBy !== undefined
          ? { deliveryBy: input.deliveryBy ? stringToDbDate(input.deliveryBy) : null }
          : {}),
      },
    });
    await audit(tx, {
      ...meta,
      action: 'amend',
      entity: 'materials_po',
      entityId: id,
      before,
      after: { version: po.version + 1, total, reason: input.reason, lines: priced.length },
    });
  }, MAT_TX);
  return getPo(id);
}

async function movePo(
  id: string,
  from: readonly string[],
  data: Prisma.MaterialsPoUpdateInput,
  action: string,
  meta: Meta,
) {
  await prisma.$transaction(async (tx) => {
    await lockPo(tx, id);
    const po = await poRow(id, tx);
    if (!from.includes(po.status))
      throw conflict('PO_WRONG_STATUS', `Not possible for a ${po.status.toLowerCase()} PO.`);
    const row = await tx.materialsPo.update({ where: { id }, data });
    await audit(tx, {
      ...meta,
      action,
      entity: 'materials_po',
      entityId: id,
      before: { status: po.status },
      after: { status: row.status },
    });
  });
  return getPo(id);
}
export const sendPo = (id: string, meta: Meta) =>
  movePo(id, ['APPROVED'], { status: 'SENT', sentAt: new Date() }, 'send', meta);
export const acknowledgePo = (id: string, meta: Meta) =>
  movePo(id, ['SENT'], { status: 'ACKNOWLEDGED', acknowledgedAt: new Date() }, 'acknowledge', meta);

/** Cancel before anything arrives; units taken from a PR go back to it. */
export async function cancelPo(id: string, input: In<typeof S.CancelBody>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    await lockPo(tx, id);
    const po = await poRow(id, tx);
    if (!['DRAFT', 'APPROVED', 'SENT', 'ACKNOWLEDGED'].includes(po.status)) {
      throw conflict('PO_WRONG_STATUS', `A ${po.status.toLowerCase()} PO cannot be cancelled.`);
    }
    if (po.lines.some((l) => l.receivedQty > 0))
      throw conflict('PO_HAS_RECEIPTS', 'Goods have arrived: short-close it instead.');
    for (const l of po.lines) {
      if (!l.prLineId) continue;
      await tx.materialsRequisitionLine.update({
        where: { id: l.prLineId },
        data: { orderedQty: { decrement: l.qty } },
      });
    }
    if (po.prId) {
      await tx.materialsRequisition.updateMany({
        where: { id: po.prId, status: 'CLOSED' },
        data: { status: 'APPROVED' },
      });
    }
    await tx.materialsPo.update({ where: { id }, data: { status: 'CANCELLED', cancelReason: input.reason } });
    await audit(tx, {
      ...meta,
      action: 'cancel',
      entity: 'materials_po',
      entityId: id,
      before: { status: po.status },
      after: { status: 'CANCELLED', reason: input.reason },
    });
  });
  return getPo(id);
}

export async function shortClosePo(id: string, input: In<typeof S.CancelBody>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    await lockPo(tx, id);
    const po = await poRow(id, tx);
    if (
      !['PARTIAL', 'SENT', 'ACKNOWLEDGED', 'APPROVED'].includes(po.status) ||
      !po.lines.some((l) => l.receivedQty > 0)
    ) {
      throw conflict(
        'PO_WRONG_STATUS',
        'Only a partly received PO is short-closed (cancel one with nothing received).',
      );
    }
    await tx.materialsPo.update({
      where: { id },
      data: { status: 'SHORT_CLOSED', cancelReason: input.reason },
    });
    await audit(tx, {
      ...meta,
      action: 'short_close',
      entity: 'materials_po',
      entityId: id,
      before: { status: po.status },
      after: { status: 'SHORT_CLOSED', reason: input.reason },
    });
    await closeIfDone(tx, id);
  });
  return getPo(id);
}

/** A received (or short-closed) PO with every received unit invoiced and paid is CLOSED (spec lifecycle). */
async function closeIfDone(tx: Tx, poId: string) {
  const po = await poRow(poId, tx);
  if (!['RECEIVED', 'SHORT_CLOSED'].includes(po.status)) return;
  if (po.lines.some((l) => l.invoicedQty < l.receivedQty)) return;
  const open = await tx.materialsInvoice.count({
    where: { poId, status: { in: ['MATCHED', 'EXCEPTION', 'APPROVED'] } },
  });
  if (open) return;
  if (!po.lines.some((l) => l.receivedQty > 0)) return;
  await tx.materialsPo.update({ where: { id: poId }, data: { status: 'CLOSED', closedAt: new Date() } });
}

// ================================================================================================================
// GRN against a PO, with the quality check
// ================================================================================================================

const NO_EXPIRY = '2099-12-31';

/**
 * Posts a GRN for a PO (spec F7, W6): accepted ≤ PO balance (+ the excess setting; TC-09), batch / expiry / serials
 * as the item's tracking needs, minimum shelf life (TC-10; accepted below it only with procurement.grn.override and
 * a QC note). Accepted units go into the PO's store in the same transaction (TC-11); rejected units never do.
 * Invoices waiting for this GRN are matched again at once (spec edge case "Invoice before GRN").
 */
export async function createGrn(input: In<typeof S.CreateGrn>, canOverride: boolean, meta: Meta) {
  const [minMonths, excessBp] = await Promise.all([
    getAppSetting('procurement.minShelfLifeMonths'),
    getAppSetting('procurement.grnExcessPct'),
  ]);
  const result = await prisma.$transaction(async (tx) => {
    await lockPo(tx, input.poId);
    const po = await tx.materialsPo.findUnique({ where: { id: input.poId }, include: { lines: true } });
    if (!po)
      throw unprocessable('PO_NOT_FOUND', 'Purchase order not found.', [
        { path: 'body.poId', message: 'Not found' },
      ]);
    if (!['APPROVED', 'SENT', 'ACKNOWLEDGED', 'PARTIAL'].includes(po.status)) {
      throw conflict('PO_NOT_OPEN', `PO ${po.poNo} is ${po.status.toLowerCase()}: no GRN against it.`);
    }
    const items = await materialItemsByIds(
      po.lines.map((l) => l.itemId),
      tx,
    );
    const today = dateIST();
    const taken = new Map<string, number>();
    const lines: PoGrnLine[] = [];
    for (const [k, l] of input.lines.entries()) {
      const p = `body.lines.${k}`;
      const pl = po.lines.find((x) => x.id === l.poLineId);
      if (!pl)
        throw unprocessable('VALIDATION_FAILED', 'This line is not on the PO.', [
          { path: `${p}.poLineId`, message: 'Not on the PO' },
        ]);
      const item = items.get(pl.itemId)!;
      const already = taken.get(pl.id) ?? 0;
      const balance = pl.qty - pl.receivedQty - already;
      const allowed = balance + Math.floor((pl.qty * excessBp) / 10_000);
      if (l.acceptedQty > allowed) {
        throw unprocessable(
          'QTY_EXCEEDS_PO_BALANCE',
          `${item.name}: ${l.acceptedQty} accepted, PO balance ${balance}.`,
          [{ path: `${p}.acceptedQty`, message: `PO balance ${balance}` }],
        );
      }
      taken.set(pl.id, already + l.acceptedQty);
      let batchNo = l.batchNo?.trim().toUpperCase();
      let expiry = l.expiry;
      let override = false;
      if (l.acceptedQty > 0) {
        const need = (what: string, field: string) =>
          unprocessable('TRACKING_REQUIRED', `${item.name} needs ${what} (tracking ${item.tracking}).`, [
            { path: `${p}.${field}`, message: 'Required for this item' },
          ]);
        if (['BATCH', 'BATCH_EXPIRY'].includes(item.tracking) && !batchNo)
          throw need('the batch no.', 'batchNo');
        if (item.tracking === 'BATCH_EXPIRY' && !expiry) throw need('the expiry date', 'expiry');
        if (item.tracking === 'SERIAL') {
          const serials = new Set(l.serials.map((s) => s.trim().toUpperCase()));
          if (serials.size !== l.acceptedQty || serials.size !== l.serials.length) {
            throw unprocessable(
              'TRACKING_REQUIRED',
              `${item.name}: one distinct serial no. per accepted unit.`,
              [{ path: `${p}.serials`, message: `${l.acceptedQty} distinct serials` }],
            );
          }
        }
        batchNo ??= item.tracking === 'SERIAL' ? 'SERIAL' : 'NA';
        if (item.tracking !== 'BATCH_EXPIRY') expiry ??= NO_EXPIRY;
        if (item.tracking === 'BATCH_EXPIRY') {
          const s = shelfLife({
            expiry: expiry!,
            receivedOn: today,
            mfgDate: l.mfgDate,
            minPct: item.minShelfLifePct,
            minMonths,
          });
          if (!s.ok) {
            if (!l.acceptShortShelfLife) {
              throw unprocessable(
                'SHELF_LIFE_LT_MIN',
                `${item.name} batch ${batchNo}: ${s.remainingDays} days to expiry, at least ${s.neededDays} needed. Reject it, or accept with approval.`,
                [{ path: `${p}.expiry`, message: `At least ${s.neededDays} days of shelf life` }],
              );
            }
            if (!canOverride)
              throw forbidden(
                'PERMISSION_DENIED',
                'Accepting short shelf life needs procurement.grn.override.',
              );
            if (!l.qcNote) {
              throw unprocessable('VALIDATION_FAILED', 'Write why the short shelf life is accepted.', [
                { path: `${p}.qcNote`, message: 'Required with acceptShortShelfLife' },
              ]);
            }
            override = true;
          }
        }
      }
      const rate = n(pl.rate);
      lines.push({
        poLineId: pl.id,
        itemId: pl.itemId,
        batchNo: batchNo ?? 'NA',
        expiry: expiry ?? NO_EXPIRY,
        mfgDate: l.mfgDate ?? null,
        receivedQty: l.receivedQty,
        qty: l.acceptedQty,
        rejectedQty: l.receivedQty - l.acceptedQty,
        rejectReason: l.rejectReason ?? null,
        rate,
        mrp: l.mrp ?? rate + Math.round((rate * pl.gstRateBp) / 10_000),
        gstRateBp: pl.gstRateBp,
        serials: l.serials.map((s) => s.trim().toUpperCase()),
        qcNote: l.qcNote ?? null,
        shelfLifeOverride: override,
      });
    }
    if (!lines.some((l) => l.receivedQty > 0)) {
      throw unprocessable('VALIDATION_FAILED', 'Nothing was received.', [
        { path: 'body.lines', message: 'Received 0' },
      ]);
    }
    const grn = await postPoGrn(
      tx,
      {
        poId: po.id,
        supplierId: po.vendorId,
        storeId: po.storeId,
        invoiceNo: input.invoiceNo,
        invoiceDate: input.invoiceDate,
        irn: input.irn,
        note: input.note,
        lines,
      },
      meta,
    );
    for (const [lineId, qty] of taken) {
      if (qty > 0)
        await tx.materialsPoLine.update({ where: { id: lineId }, data: { receivedQty: { increment: qty } } });
    }
    const after = await tx.materialsPoLine.findMany({ where: { poId: po.id } });
    const accepted = sum(lines.map((l) => l.qty));
    if (accepted > 0) {
      const status = after.every((l) => l.receivedQty >= l.qty) ? 'RECEIVED' : 'PARTIAL';
      await tx.materialsPo.update({ where: { id: po.id }, data: { status } });
    }
    // invoices that arrived before the goods: match them again now
    const waiting = await tx.materialsInvoice.findMany({
      where: { poId: po.id, status: 'EXCEPTION' },
      select: { id: true },
    });
    for (const w of waiting) await rematchTx(tx, w.id, meta);
    return {
      grn: { id: grn.id, grnNo: grn.grnNo, total: grn.total },
      accepted,
      rejected: sum(lines.map((l) => l.rejectedQty)),
    };
  }, MAT_TX);
  return { ...result, po: await getPo(input.poId) };
}

// ================================================================================================================
// Vendor invoices: the 3-way match
// ================================================================================================================

const invInclude = {
  lines: { orderBy: { sortOrder: 'asc' } },
} as const satisfies Prisma.MaterialsInvoiceInclude;
type InvRow = Prisma.MaterialsInvoiceGetPayload<{ include: typeof invInclude }>;

async function invoiceViews(rows: InvRow[], db: Tx = prisma) {
  const poIds = [...new Set(rows.map((r) => r.poId))];
  const [vendors, pos, names] = await Promise.all([
    vendorsByIds(
      rows.map((r) => r.vendorId),
      db,
    ),
    db.materialsPo.findMany({ where: { id: { in: poIds } }, include: { lines: true } }),
    userNames(rows.map((r) => r.approvedById).filter((x): x is string => !!x)),
  ]);
  const poLine = new Map(pos.flatMap((p) => p.lines.map((l) => [l.id, l] as const)));
  const items = await materialItemsByIds(
    [...poLine.values()].map((l) => l.itemId),
    db,
  );
  const poNo = new Map(pos.map((p) => [p.id, p.poNo]));
  return rows.map((r) => ({
    id: r.id,
    vendor: vendorRef(vendors, r.vendorId),
    invoiceNo: r.invoiceNo,
    invoiceDate: day(r.invoiceDate),
    irn: r.irn,
    po: { id: r.poId, poNo: poNo.get(r.poId) ?? '-' },
    status: r.status,
    matchResult: r.matchResult,
    taxable: n(r.taxable),
    gst: n(r.gst),
    total: n(r.total),
    dueDate: day(r.dueDate),
    isMsme: r.isMsme,
    overrideReason: r.overrideReason,
    approvedBy: person(names, r.approvedById),
    approvedAt: isoOrNull(r.approvedAt),
    paidOn: r.paidOn ? day(r.paidOn) : null,
    utr: r.utr,
    erpVoucher: r.erpVoucher,
    cancelReason: r.cancelReason,
    createdAt: iso(r.createdAt),
    lines: r.lines.map((l) => {
      const pl = poLine.get(l.poLineId);
      return {
        id: l.id,
        poLineId: l.poLineId,
        item: itemRef(items, pl?.itemId ?? ''),
        qty: l.qty,
        rate: n(l.rate),
        gstRateBp: l.gstRateBp,
        amount: n(l.amount),
        poRate: pl ? n(pl.rate) : 0,
        poGstRateBp: pl?.gstRateBp ?? 0,
        result: l.result,
        detail: l.detail,
      };
    }),
  }));
}

export async function getInvoice(id: string, db: Tx = prisma) {
  const row = await db.materialsInvoice.findUnique({ where: { id }, include: invInclude });
  if (!row) throw notFound('INVOICE_NOT_FOUND', 'Invoice not found.');
  return (await invoiceViews([row], db))[0]!;
}

export async function listInvoices(q: In<typeof S.InvoiceListQuery>) {
  const where = { status: q.status, vendorId: q.vendorId, poId: q.poId };
  const [rows, total] = await Promise.all([
    prisma.materialsInvoice.findMany({
      where,
      include: invInclude,
      orderBy: [{ dueDate: 'asc' }, { createdAt: 'desc' }],
      skip: (q.page - 1) * q.pageSize,
      take: q.pageSize,
    }),
    prisma.materialsInvoice.count({ where }),
  ]);
  return { items: await invoiceViews(rows), total, page: q.page, pageSize: q.pageSize };
}

type PoLineRow = Prisma.MaterialsPoLineGetPayload<object>;

/** Matches lines against their PO lines; returns the results, the overall result and the due date. */
async function runMatch(
  tx: Tx,
  po: { id: string; paymentTermsDays: number; lines: PoLineRow[] },
  vendor: VendorKycView,
  invoiceDate: string,
  lines: readonly { poLineId: string; qty: number; rate: number; gstRateBp: number }[],
) {
  const [tol, msme, grns] = await Promise.all([
    getAppSetting('procurement.matchTolerance'),
    getAppSetting('procurement.msmeDays'),
    grnsForPo(po.id, tx),
  ]);
  const results = lines.map((l) => {
    const pl = po.lines.find((x) => x.id === l.poLineId)!;
    return matchLine(
      l,
      { rate: n(pl.rate), gstRateBp: pl.gstRateBp, receivedQty: pl.receivedQty, invoicedQty: pl.invoicedQty },
      tol,
    );
  });
  const due = dueDate(
    {
      invoiceDate,
      lastGrnOn: grns.at(-1)?.receivedOn ?? null,
      isMsme: vendor.isMsme,
      agreementDays: vendor.msmeAgreementDays,
      paymentTermsDays: po.paymentTermsDays,
    },
    msme,
  );
  return { results, overall: overallMatch(results.map((r) => r.result)), due };
}

/**
 * Enters a vendor invoice against a PO and 3-way matches it at once (spec F9, W7): a clean match is MATCHED (its
 * quantities count as invoiced), anything else is an EXCEPTION that blocks payment (TC-14). One invoice number per
 * vendor (TC-15: 409 DUPLICATE_INVOICE). The due date follows the MSME rule (TC-16).
 */
export async function createInvoice(input: In<typeof S.CreateInvoice>, meta: Meta) {
  const id = await prisma.$transaction(async (tx) => {
    await lockPo(tx, input.poId);
    const po = await tx.materialsPo.findUnique({ where: { id: input.poId }, include: { lines: true } });
    if (!po)
      throw unprocessable('PO_NOT_FOUND', 'Purchase order not found.', [
        { path: 'body.poId', message: 'Not found' },
      ]);
    if (['DRAFT', 'CANCELLED'].includes(po.status))
      throw conflict('PO_NOT_OPEN', `PO ${po.poNo} is ${po.status.toLowerCase()}.`);
    for (const [k, l] of input.lines.entries()) {
      if (!po.lines.some((x) => x.id === l.poLineId)) {
        throw unprocessable('VALIDATION_FAILED', 'This line is not on the PO.', [
          { path: `body.lines.${k}.poLineId`, message: 'Not on the PO' },
        ]);
      }
    }
    const dup = await tx.materialsInvoice.findFirst({
      where: { vendorId: po.vendorId, invoiceNo: input.invoiceNo, status: { not: 'CANCELLED' } },
      select: { id: true },
    });
    if (dup)
      throw conflict('DUPLICATE_INVOICE', `Invoice ${input.invoiceNo} of this vendor is already entered.`);
    const vendor = await vendorFor(po.vendorId, tx);
    const m = await runMatch(tx, po, vendor, input.invoiceDate, input.lines);
    const totals = input.lines.map((l) => grnLineTotals(l));
    let row;
    try {
      row = await tx.materialsInvoice.create({
        data: {
          vendorId: po.vendorId,
          invoiceNo: input.invoiceNo,
          invoiceDate: stringToDbDate(input.invoiceDate),
          irn: input.irn ?? null,
          poId: po.id,
          status: m.overall === 'MATCHED' ? 'MATCHED' : 'EXCEPTION',
          matchResult: m.overall,
          taxable: BigInt(sum(totals.map((t) => t.taxable))),
          gst: BigInt(sum(totals.map((t) => t.gst))),
          total: BigInt(sum(totals.map((t) => t.amount))),
          dueDate: stringToDbDate(m.due),
          isMsme: vendor.isMsme,
          createdById: meta.actorId,
          lines: {
            create: input.lines.map((l, k) => ({
              poLineId: l.poLineId,
              qty: l.qty,
              rate: BigInt(l.rate),
              gstRateBp: l.gstRateBp,
              taxable: BigInt(totals[k]!.taxable),
              gst: BigInt(totals[k]!.gst),
              amount: BigInt(totals[k]!.amount),
              result: m.results[k]!.result,
              detail: m.results[k]!.detail,
              sortOrder: k,
            })),
          },
        },
      });
    } catch (err) {
      if (isUnique(err))
        throw conflict('DUPLICATE_INVOICE', `Invoice ${input.invoiceNo} of this vendor is already entered.`);
      throw err;
    }
    if (m.overall === 'MATCHED') {
      for (const l of input.lines)
        await tx.materialsPoLine.update({
          where: { id: l.poLineId },
          data: { invoicedQty: { increment: l.qty } },
        });
    }
    await audit(tx, {
      ...meta,
      action: 'create',
      entity: 'materials_invoice',
      entityId: row.id,
      after: {
        invoiceNo: input.invoiceNo,
        poId: po.id,
        total: n(row.total),
        match: m.overall,
        dueDate: m.due,
      },
    });
    return row.id;
  }, MAT_TX);
  return getInvoice(id);
}

/** Matches an EXCEPTION invoice again (after a GRN, an amendment or a debit note). */
async function rematchTx(tx: Tx, id: string, meta: Meta) {
  const inv = await tx.materialsInvoice.findUnique({ where: { id }, include: invInclude });
  if (!inv) throw notFound('INVOICE_NOT_FOUND', 'Invoice not found.');
  if (inv.status !== 'EXCEPTION')
    throw conflict('INVOICE_NOT_EXCEPTION', `This invoice is ${inv.status.toLowerCase()}.`);
  const po = (await tx.materialsPo.findUnique({ where: { id: inv.poId }, include: { lines: true } }))!;
  const vendor = await vendorFor(inv.vendorId, tx);
  const lines = inv.lines.map((l) => ({
    poLineId: l.poLineId,
    qty: l.qty,
    rate: n(l.rate),
    gstRateBp: l.gstRateBp,
  }));
  const m = await runMatch(tx, po, vendor, day(inv.invoiceDate), lines);
  for (const [k, l] of inv.lines.entries()) {
    await tx.materialsInvoiceLine.update({
      where: { id: l.id },
      data: { result: m.results[k]!.result, detail: m.results[k]!.detail },
    });
  }
  const matched = m.overall === 'MATCHED';
  await tx.materialsInvoice.update({
    where: { id },
    data: {
      status: matched ? 'MATCHED' : 'EXCEPTION',
      matchResult: m.overall,
      dueDate: stringToDbDate(m.due),
    },
  });
  if (matched) {
    for (const l of lines)
      await tx.materialsPoLine.update({
        where: { id: l.poLineId },
        data: { invoicedQty: { increment: l.qty } },
      });
  }
  await audit(tx, {
    ...meta,
    action: 'match',
    entity: 'materials_invoice',
    entityId: id,
    before: { matchResult: inv.matchResult },
    after: { matchResult: m.overall, dueDate: m.due },
  });
  return m.overall;
}

export async function rematchInvoice(id: string, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const inv = await tx.materialsInvoice.findUnique({ where: { id }, select: { poId: true } });
    if (!inv) throw notFound('INVOICE_NOT_FOUND', 'Invoice not found.');
    await lockPo(tx, inv.poId);
    await rematchTx(tx, id, meta);
  }, MAT_TX);
  return getInvoice(id);
}

/**
 * Approves an invoice for payment (spec BR-12): a MATCHED one directly; an EXCEPTION only with an override reason by
 * someone holding procurement.invoice.override (409 MATCH_EXCEPTION otherwise). The override counts as invoiced
 * only what was received and not yet invoiced.
 */
export async function approveInvoice(
  id: string,
  input: In<typeof S.ApproveInvoice>,
  canOverride: boolean,
  meta: Meta,
) {
  await prisma.$transaction(async (tx) => {
    const head = await tx.materialsInvoice.findUnique({ where: { id }, select: { poId: true } });
    if (!head) throw notFound('INVOICE_NOT_FOUND', 'Invoice not found.');
    await lockPo(tx, head.poId);
    const inv = (await tx.materialsInvoice.findUnique({ where: { id }, include: invInclude }))!;
    if (inv.status === 'EXCEPTION') {
      if (!input.overrideReason) {
        throw conflict(
          'MATCH_EXCEPTION',
          `3-way match failed (${inv.matchResult}): payment blocked until it is resolved.`,
        );
      }
      if (!canOverride)
        throw forbidden(
          'PERMISSION_DENIED',
          'Paying a mismatched invoice needs procurement.invoice.override.',
        );
      const poLines = await tx.materialsPoLine.findMany({ where: { poId: inv.poId } });
      for (const l of inv.lines) {
        const pl = poLines.find((x) => x.id === l.poLineId)!;
        const count = Math.min(l.qty, pl.receivedQty - pl.invoicedQty);
        if (count > 0)
          await tx.materialsPoLine.update({
            where: { id: pl.id },
            data: { invoicedQty: { increment: count } },
          });
      }
    } else if (inv.status !== 'MATCHED') {
      throw conflict('INVOICE_WRONG_STATUS', `This invoice is ${inv.status.toLowerCase()}.`);
    }
    await tx.materialsInvoice.update({
      where: { id },
      data: {
        status: 'APPROVED',
        approvedById: meta.actorId,
        approvedAt: new Date(),
        ...(inv.status === 'EXCEPTION'
          ? { overrideReason: input.overrideReason!, overrideById: meta.actorId }
          : {}),
      },
    });
    await audit(tx, {
      ...meta,
      action: inv.status === 'EXCEPTION' ? 'approve_override' : 'approve',
      entity: 'materials_invoice',
      entityId: id,
      before: { status: inv.status, matchResult: inv.matchResult },
      after: { status: 'APPROVED', overrideReason: input.overrideReason ?? null },
    });
  });
  return getInvoice(id);
}

export async function payInvoice(id: string, input: In<typeof S.PayInvoice>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const inv = await tx.materialsInvoice.findUnique({ where: { id } });
    if (!inv) throw notFound('INVOICE_NOT_FOUND', 'Invoice not found.');
    if (inv.status !== 'APPROVED')
      throw conflict('INVOICE_NOT_APPROVED', 'Only an approved invoice is paid.');
    await lockPo(tx, inv.poId);
    await tx.materialsInvoice.update({
      where: { id },
      data: {
        status: 'PAID',
        paidOn: stringToDbDate(input.paidOn),
        utr: input.utr,
        erpVoucher: input.erpVoucher ?? null,
      },
    });
    await audit(tx, {
      ...meta,
      action: 'pay',
      entity: 'materials_invoice',
      entityId: id,
      before: { status: 'APPROVED' },
      after: { status: 'PAID', paidOn: input.paidOn, utr: input.utr },
    });
    await closeIfDone(tx, inv.poId);
  });
  return getInvoice(id);
}

/** Cancels an invoice not yet approved (wrong entry, vendor's credit note); a matched one frees its quantities. */
export async function cancelInvoice(id: string, input: In<typeof S.CancelBody>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const inv = await tx.materialsInvoice.findUnique({ where: { id }, include: invInclude });
    if (!inv) throw notFound('INVOICE_NOT_FOUND', 'Invoice not found.');
    if (!['MATCHED', 'EXCEPTION'].includes(inv.status)) {
      throw conflict('INVOICE_WRONG_STATUS', `A ${inv.status.toLowerCase()} invoice cannot be cancelled.`);
    }
    await lockPo(tx, inv.poId);
    if (inv.status === 'MATCHED') {
      for (const l of inv.lines)
        await tx.materialsPoLine.update({
          where: { id: l.poLineId },
          data: { invoicedQty: { decrement: l.qty } },
        });
    }
    await tx.materialsInvoice.update({
      where: { id },
      data: { status: 'CANCELLED', cancelReason: input.reason },
    });
    await audit(tx, {
      ...meta,
      action: 'cancel',
      entity: 'materials_invoice',
      entityId: id,
      before: { status: inv.status },
      after: { status: 'CANCELLED', reason: input.reason },
    });
  });
  return getInvoice(id);
}

/** Unpaid MSME invoices by due date (spec TC-16 "ageing report"; BR-13). */
export async function msmeAgeing() {
  const asOf = dateIST();
  const rows = await prisma.materialsInvoice.findMany({
    where: { isMsme: true, status: { in: ['MATCHED', 'EXCEPTION', 'APPROVED'] } },
    orderBy: { dueDate: 'asc' },
    take: 1000,
  });
  const vendors = await vendorsByIds(rows.map((r) => r.vendorId));
  const out = rows.map((r) => {
    const due = day(r.dueDate);
    const daysToDue = Math.round(
      (stringToDbDate(due).getTime() - stringToDbDate(asOf).getTime()) / 86_400_000,
    );
    const bucket: 'OVERDUE' | 'DUE_7' | 'LATER' =
      daysToDue < 0 ? 'OVERDUE' : due <= addDays(asOf, 7) ? 'DUE_7' : 'LATER';
    return {
      invoiceId: r.id,
      invoiceNo: r.invoiceNo,
      vendor: vendorRef(vendors, r.vendorId),
      status: r.status,
      total: n(r.total),
      dueDate: due,
      daysToDue,
      bucket,
    };
  });
  const total = (b: string) => sum(out.filter((r) => r.bucket === b).map((r) => r.total));
  return {
    asOf,
    totals: { overdue: total('OVERDUE'), due7: total('DUE_7'), later: total('LATER') },
    rows: out,
  };
}
