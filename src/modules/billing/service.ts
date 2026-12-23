// OP billing (spec M08, step A07): charges, bills, discounts, payments, refunds, credit notes, cashier shifts.
//
// How a bill moves:
//   charges (OPEN) ─┐
//   rate-list ──────┴─> DRAFT bill (lines can change; discount) ─finalize─> FINAL (number, frozen)
//                                                                          │  payments (receipts), refunds
//                                                                          └─cancel─> CANCELLED + credit note
// Every write that touches money runs in one transaction that first locks the bill row (SELECT ... FOR UPDATE), so
// two cashiers working on the same bill take turns, and writes its audit row in the same transaction.
import type { z } from 'zod';
import type { BillingPaymentMode, Prisma } from '../../generated/prisma/client.js';
import { audit, auditTrail } from '../../lib/audit.js';
import { AppError, conflict, forbidden, notFound, unprocessable } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { toPaise } from '../../lib/money.js';
import { next } from '../../lib/numbering.js';
import { prisma, type Tx } from '../../lib/prisma.js';
import { addDays, dateIST, istInstant } from '../../lib/time.js';
import {
  payerTypeBriefs,
  payerTypeForBilling,
  servicesForBilling,
  type BillingService,
} from '../masters/service.js';
import { patientBriefs } from '../patient/service.js';
import { getAppSetting } from '../settings/service.js';
import { userNames } from '../users/service.js';
import {
  billTotals,
  discountBp,
  inclusiveBillTotals,
  returnCredit,
  discountLimitFor,
  shiftDifference,
  shiftExpected,
  type PerMode,
} from './rules.js';
import type * as S from './schemas.js';

type In<T extends z.ZodType> = z.output<T>;
export type Meta = { actorId: string; ip?: string | null; requestId?: string | null };
/** The signed-in user, for limits that depend on the role (discounts). */
export type Actor = { id: string; roles: readonly string[] };

const iso = (d: Date) => d.toISOString();
const isoOrNull = (d: Date | null) => (d ? iso(d) : null);
const n = (v: bigint) => toPaise(v);

// ---- errors -----------------------------------------------------------------------------------------------------
const invoiceNotFound = () => notFound('INVOICE_NOT_FOUND', 'Bill not found.');
const invoiceFinal = () =>
  conflict(
    'INVOICE_FINAL',
    'This bill is final and cannot be changed. Cancel it (credit note) and make a new one.',
  );
const invoiceCancelled = () => new AppError(409, 'INVALID_STATUS', 'This bill is cancelled.');
const discountPending = () =>
  conflict('DISCOUNT_PENDING', 'A discount on this bill is waiting for approval. Decide it first.');
const shiftNotOpen = () => conflict('SHIFT_NOT_OPEN', 'Open your cashier shift first.');
const sameUser = (what: string) =>
  forbidden('SAME_USER', `The person who asked for the ${what} cannot approve it. Another user must decide.`);
const pct = (bp: number) => `${(bp / 100).toFixed(2).replace(/\.?0+$/, '')} %`;

// ================================================================================================================
// Charges (other modules call addCharge inside their own transaction)
// ================================================================================================================

export type ChargeInput = {
  patientId: string;
  visitId?: string | null;
  serviceId?: string | null;
  description: string;
  qty: number;
  /** paise per unit, before GST */
  rate: number;
  gstRateBp?: number;
  hsnSac?: string | null;
  /** the module that gave the service, e.g. "OPD" */
  sourceModule: string;
  /** what was given, unique within the module, e.g. the visit id */
  sourceRef: string;
  /** the inpatient stay it belongs to (A14): the charge goes on the inpatient bill, not the OPD counter */
  admissionId?: string | null;
};

/**
 * Records a charge waiting to be billed, inside the caller's transaction (spec F3 / BR-01). source_module +
 * source_ref is unique: a retry or a repeated event finds the first charge and adds nothing (created: false;
 * spec TC-04 "one line; duplicate logged"). INSERT ... ON CONFLICT DO NOTHING is used instead of catching the
 * unique error, because an error would abort the caller's whole transaction.
 */
export async function addCharge(tx: Tx, c: ChargeInput, meta: Meta) {
  const { count } = await tx.billingCharge.createMany({
    data: [
      {
        patientId: c.patientId,
        visitId: c.visitId ?? null,
        serviceId: c.serviceId ?? null,
        description: c.description,
        qty: c.qty,
        rate: BigInt(c.rate),
        gstRateBp: c.gstRateBp ?? 0,
        hsnSac: c.hsnSac ?? null,
        sourceModule: c.sourceModule,
        sourceRef: c.sourceRef,
        admissionId: c.admissionId ?? null,
        createdById: meta.actorId,
      },
    ],
    skipDuplicates: true,
  });
  const row = await tx.billingCharge.findUniqueOrThrow({
    where: { sourceModule_sourceRef: { sourceModule: c.sourceModule, sourceRef: c.sourceRef } },
  });
  await audit(tx, {
    ...meta,
    action: count ? 'create' : 'duplicate_ignored',
    entity: 'billing_charge',
    entityId: row.id,
    after: count ? toCharge(row) : { sourceModule: c.sourceModule, sourceRef: c.sourceRef },
  });
  return { charge: toCharge(row), created: count === 1 };
}

/**
 * Where some charges of a module stand, by source_ref (lab, A16: may an OPD sample be collected?). `settled` = on a
 * FINAL bill with nothing left to pay (net - paid - payer share <= 0). A charge never made is missing from the map.
 */
export async function chargeStates(sourceModule: string, refs: readonly string[], db: Tx = prisma) {
  if (!refs.length) return new Map<string, ChargeState>();
  const rows = await db.billingCharge.findMany({
    where: { sourceModule, sourceRef: { in: [...new Set(refs)] } },
    include: {
      invoice: { select: { status: true, invoiceNo: true, net: true, paid: true, payerShare: true } },
    },
  });
  return new Map<string, ChargeState>(
    rows.map((c) => [
      c.sourceRef,
      {
        chargeId: c.id,
        status: c.status,
        admissionId: c.admissionId,
        invoiceNo: c.invoice?.invoiceNo ?? null,
        settled:
          c.status === 'BILLED' &&
          c.invoice?.status === 'FINAL' &&
          c.invoice.net - c.invoice.paid - c.invoice.payerShare <= 0n,
      },
    ]),
  );
}
export type ChargeState = {
  chargeId: string;
  status: 'OPEN' | 'BILLED' | 'CANCELLED';
  admissionId: string | null;
  invoiceNo: string | null;
  settled: boolean;
};

/**
 * Cancels a module's charge that is not on a bill yet, inside the caller's transaction (a lab test cancelled before
 * collection, A16). Returns "cancelled", "absent" (never charged or already cancelled) or "billed" (on a draft or
 * final bill: the bill has to change first; a refund goes through billing).
 */
export async function cancelOpenCharge(
  tx: Tx,
  ref: { sourceModule: string; sourceRef: string },
  reason: string,
  meta: Meta,
): Promise<'cancelled' | 'absent' | 'billed'> {
  const c = await tx.billingCharge.findUnique({
    where: { sourceModule_sourceRef: { sourceModule: ref.sourceModule, sourceRef: ref.sourceRef } },
  });
  if (!c || c.status === 'CANCELLED') return 'absent';
  const { count } = await tx.billingCharge.updateMany({
    where: { id: c.id, status: 'OPEN' },
    data: { status: 'CANCELLED', cancelReason: reason },
  });
  if (!count) return 'billed';
  await audit(tx, {
    ...meta,
    action: 'cancel',
    entity: 'billing_charge',
    entityId: c.id,
    before: { status: c.status },
    after: { status: 'CANCELLED', reason },
  });
  return 'cancelled';
}

/**
 * Moves a module's open charges onto an inpatient stay, inside the caller's transaction (ER, A19: the patient is
 * admitted from the ER, so the ER fee and procedures go on the inpatient bill instead of the OPD counter). Only OPEN
 * charges with no stay yet move; billed or cancelled ones stay where they are. Returns how many moved.
 */
export async function moveOpenChargesToAdmission(
  tx: Tx,
  ref: { sourceModule: string; sourceRefs: readonly string[]; admissionId: string },
  meta: Meta,
): Promise<number> {
  if (!ref.sourceRefs.length) return 0;
  const rows = await tx.billingCharge.findMany({
    where: {
      sourceModule: ref.sourceModule,
      sourceRef: { in: [...ref.sourceRefs] },
      status: 'OPEN',
      admissionId: null,
    },
    select: { id: true },
  });
  if (!rows.length) return 0;
  const ids = rows.map((r) => r.id);
  const { count } = await tx.billingCharge.updateMany({
    where: { id: { in: ids }, status: 'OPEN', admissionId: null },
    data: { admissionId: ref.admissionId },
  });
  for (const id of ids) {
    await audit(tx, {
      ...meta,
      action: 'move_to_admission',
      entity: 'billing_charge',
      entityId: id,
      before: { admissionId: null },
      after: { admissionId: ref.admissionId },
    });
  }
  return count;
}

export type ChargeRow = Prisma.BillingChargeGetPayload<object>;
export const toCharge = (c: ChargeRow) => ({
  id: c.id,
  patientId: c.patientId,
  visitId: c.visitId,
  serviceId: c.serviceId,
  description: c.description,
  qty: c.qty,
  creditedQty: c.creditedQty,
  rate: n(c.rate),
  amount: (c.qty - c.creditedQty) * n(c.rate),
  gstRateBp: c.gstRateBp,
  sourceModule: c.sourceModule,
  sourceRef: c.sourceRef,
  admissionId: c.admissionId,
  status: c.status,
  invoiceId: c.invoiceId,
  createdAt: iso(c.createdAt),
});

export type ChargeCreditInput = {
  /** the charge, as it was added */
  chargeSourceModule: string;
  chargeSourceRef: string;
  qty: number;
  /** what gives the units back, unique within the module (e.g. a return line id) */
  sourceModule: string;
  sourceRef: string;
  reason: string;
};

/**
 * Gives units of an open charge back, inside the caller's transaction (A13: medicines returned from the ward before
 * the inpatient bill). The credit row's source is unique, so a retried return credits nothing more (created:
 * false). The charge row is locked first; it must still be open (409 CHARGE_BILLED once it is on a bill: that needs
 * a credit note) and never gives back more than it charged (409 CREDIT_EXCEEDS_CHARGE). A charge whose every unit
 * came back is cancelled.
 */
export async function creditCharge(tx: Tx, c: ChargeCreditInput, meta: Meta) {
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM billing_charges
    WHERE source_module = ${c.chargeSourceModule} AND source_ref = ${c.chargeSourceRef}
    FOR UPDATE`;
  if (!locked[0]) throw notFound('CHARGE_NOT_FOUND', 'The charge to credit was not found.');
  const charge = await tx.billingCharge.findUniqueOrThrow({ where: { id: locked[0].id } });
  const done = await tx.billingChargeCredit.findUnique({
    where: { sourceModule_sourceRef: { sourceModule: c.sourceModule, sourceRef: c.sourceRef } },
  });
  if (done) return { charge: toCharge(charge), amount: n(done.amount), created: false };
  if (charge.status === 'BILLED') {
    throw conflict(
      'CHARGE_BILLED',
      `${charge.description} is already on a bill: return it with a credit note.`,
    );
  }
  if (charge.status !== 'OPEN' || charge.creditedQty + c.qty > charge.qty) {
    throw conflict(
      'CREDIT_EXCEEDS_CHARGE',
      `Only ${charge.status === 'OPEN' ? charge.qty - charge.creditedQty : 0} of ${charge.description} can be given back.`,
    );
  }
  const amount = BigInt(c.qty) * charge.rate;
  await tx.billingChargeCredit.create({
    data: {
      chargeId: charge.id,
      qty: c.qty,
      amount,
      sourceModule: c.sourceModule,
      sourceRef: c.sourceRef,
      reason: c.reason,
      createdById: meta.actorId,
    },
  });
  const creditedQty = charge.creditedQty + c.qty;
  const after = await tx.billingCharge.update({
    where: { id: charge.id },
    data:
      creditedQty === charge.qty
        ? { creditedQty, status: 'CANCELLED', cancelReason: `Returned: ${c.reason}` }
        : { creditedQty },
  });
  await audit(tx, {
    ...meta,
    action: 'credit',
    entity: 'billing_charge',
    entityId: charge.id,
    before: { creditedQty: charge.creditedQty, status: charge.status },
    after: { creditedQty, status: after.status, qty: c.qty, amount: n(amount), source: c.sourceRef },
  });
  return { charge: toCharge(after), amount: n(amount), created: true };
}

export async function listCharges(q: In<typeof S.ChargeListQuery>) {
  const rows = await prisma.billingCharge.findMany({
    // without admissionId: the OPD counter's charges only (inpatient charges go on the inpatient bill, A14)
    where: { patientId: q.patientId, status: q.status, admissionId: q.admissionId ?? null },
    orderBy: { createdAt: 'asc' },
    take: 200,
  });
  return { items: rows.map(toCharge) };
}

// ================================================================================================================
// Bills
// ================================================================================================================

const invoiceInclude = {
  lines: { orderBy: { sortOrder: 'asc' } },
  payments: {
    orderBy: { receivedAt: 'asc' },
    include: { refunds: { select: { amount: true, status: true } } },
  },
  refunds: { orderBy: { createdAt: 'asc' } },
  discountRequests: { where: { status: 'PENDING' } },
  creditNotes: { orderBy: { createdAt: 'asc' } },
} as const satisfies Prisma.BillingInvoiceInclude;
export type InvoiceRow = Prisma.BillingInvoiceGetPayload<{ include: typeof invoiceInclude }>;
type InvoicePlain = Prisma.BillingInvoiceGetPayload<object>;
type DiscountRequestRow = Prisma.BillingDiscountRequestGetPayload<object>;
type RefundRow = Prisma.BillingRefundGetPayload<object>;

export const LIVE_REFUND = ['REQUESTED', 'APPROVED', 'PAID'] as const;

const totalsOf = (i: InvoicePlain) => ({
  gross: n(i.gross),
  discount: n(i.discount),
  taxable: n(i.taxable),
  gst: n(i.gst),
  roundOff: Number(i.roundOff),
  net: n(i.net),
  paid: n(i.paid),
  refunded: n(i.refunded),
  credited: n(i.credited),
  payerShare: n(i.payerShare),
  // an insured inpatient bill: the insurer / scheme pays its share by claim, the patient only the rest (A15)
  due: n(i.net) - n(i.paid) - n(i.payerShare),
});

type Briefs = {
  patients: Awaited<ReturnType<typeof patientBriefs>>;
  payers: Awaited<ReturnType<typeof payerTypeBriefs>>;
  corporates: Map<string, { id: string; code: string; name: string }>;
};
async function briefsFor(
  rows: readonly { patientId: string | null; payerTypeId: string; corporateId: string | null }[],
): Promise<Briefs> {
  const corporateIds = [...new Set(rows.flatMap((r) => (r.corporateId ? [r.corporateId] : [])))];
  const [patients, payers, corporates] = await Promise.all([
    patientBriefs(rows.flatMap((r) => (r.patientId ? [r.patientId] : []))),
    payerTypeBriefs(rows.map((r) => r.payerTypeId)),
    corporateIds.length
      ? prisma.billingCorporate.findMany({
          where: { id: { in: corporateIds } },
          select: { id: true, code: true, name: true },
        })
      : [],
  ]);
  return { patients, payers, corporates: new Map(corporates.map((c) => [c.id, c])) };
}

const toSummary = (i: InvoicePlain, b: Briefs) => {
  const p = i.patientId ? b.patients.get(i.patientId) : undefined;
  return {
    id: i.id,
    invoiceNo: i.invoiceNo,
    kind: i.kind,
    status: i.status,
    patient: p ? { id: p.id, uhid: p.uhid, fullName: p.fullName } : null,
    customer: i.customerName ? { name: i.customerName, mobile: i.customerMobile } : null,
    visitId: i.visitId,
    admissionId: i.admissionId,
    corporate: i.corporateId ? (b.corporates.get(i.corporateId) ?? null) : null,
    payerType: b.payers.get(i.payerTypeId) ?? null,
    totals: totalsOf(i),
    finalizedAt: isoOrNull(i.finalizedAt),
    cancelledAt: isoOrNull(i.cancelledAt),
    createdAt: iso(i.createdAt),
  };
};

type LineAmount = { lineId: string; amount: number };
const toDiscountRequest = (r: DiscountRequestRow) => ({
  id: r.id,
  invoiceId: r.invoiceId,
  amount: n(r.amount),
  billAmount: n(r.billAmount),
  lines: (r.lines ?? []) as LineAmount[],
  basisPoints: r.basisPoints,
  reason: r.reason,
  note: r.note,
  status: r.status,
  requestedById: r.requestedById,
  decidedById: r.decidedById,
  decidedAt: isoOrNull(r.decidedAt),
  decisionNote: r.decisionNote,
  createdAt: iso(r.createdAt),
});

export const toRefund = (r: RefundRow) => ({
  id: r.id,
  refundNo: r.refundNo,
  invoiceId: r.invoiceId,
  accountId: r.accountId,
  paymentId: r.paymentId,
  mode: r.mode,
  amount: n(r.amount),
  reason: r.reason,
  status: r.status,
  requestedById: r.requestedById,
  decidedById: r.decidedById,
  decidedAt: isoOrNull(r.decidedAt),
  decisionNote: r.decisionNote,
  paidById: r.paidById,
  paidAt: isoOrNull(r.paidAt),
  reference: r.reference,
  createdAt: iso(r.createdAt),
});

type PaymentRow = Prisma.BillingPaymentGetPayload<{
  include: { refunds: { select: { amount: true; status: true } } };
}>;
export const toPayment = (p: PaymentRow, invoiceNo: string | null) => {
  const reserved = p.refunds
    .filter((r) => (LIVE_REFUND as readonly string[]).includes(r.status))
    .reduce((a, r) => a + n(r.amount), 0);
  return {
    id: p.id,
    receiptNo: p.receiptNo,
    kind: p.kind,
    invoiceId: p.invoiceId,
    invoiceNo,
    accountId: p.accountId,
    patientId: p.patientId,
    mode: p.mode,
    amount: n(p.amount),
    reference: p.reference,
    shiftId: p.shiftId,
    status: p.status,
    receivedById: p.receivedById,
    receivedAt: iso(p.receivedAt),
    refundable: p.status === 'CONFIRMED' ? n(p.amount) - reserved : 0,
  };
};

/** A line of a return credit note: units of a bill line given back and what they were worth. */
type ReturnedLine = { lineId: string; qty: number; amount: number };

const cancelNote = (i: InvoiceRow) => {
  const c = i.creditNotes.find((x) => x.kind === 'CANCEL');
  return c ? { creditNoteNo: c.creditNoteNo, amount: n(c.amount), createdAt: iso(c.createdAt) } : null;
};

const toInvoice = (i: InvoiceRow, b: Briefs) => ({
  ...toSummary(i, b),
  discount: i.discountReason
    ? {
        reason: i.discountReason,
        note: i.discountNote,
        byId: i.discountById,
        approvedById: i.discountApprovedById,
      }
    : null,
  pendingDiscount: i.discountRequests[0] ? toDiscountRequest(i.discountRequests[0]) : null,
  finalizedById: i.finalizedById,
  cancelReason: i.cancelReason,
  creditNote: cancelNote(i),
  returnNotes: i.creditNotes
    .filter((c) => c.kind === 'RETURN')
    .map((c) => ({
      creditNoteNo: c.creditNoteNo,
      amount: n(c.amount),
      reason: c.reason,
      lines: c.lines as ReturnedLine[],
      createdAt: iso(c.createdAt),
    })),
  lines: i.lines.map((l) => ({
    id: l.id,
    chargeId: l.chargeId,
    serviceId: l.serviceId,
    description: l.description,
    hsnSac: l.hsnSac,
    qty: l.qty,
    rate: n(l.rate),
    taxInclusive: l.taxInclusive,
    gross: n(l.gross),
    lineDiscount: n(l.lineDiscount),
    discount: n(l.discount),
    taxable: n(l.taxable),
    gstRateBp: l.gstRateBp,
    gst: n(l.gst),
    amount: n(l.amount),
    packageIncluded: l.packageIncluded,
    listAmount: l.listAmount === null ? null : n(l.listAmount),
  })),
  payments: i.payments.map((p) => toPayment(p, i.invoiceNo)),
  refunds: i.refunds.map(toRefund),
});

async function loadInvoice(db: Tx, id: string) {
  const row = await db.billingInvoice.findUnique({ where: { id }, include: invoiceInclude });
  if (!row) throw invoiceNotFound();
  return row;
}

/** A bill with everything the counter shows. */
export async function getInvoice(id: string, db: Tx = prisma) {
  const row = await loadInvoice(db, id);
  return toInvoice(row, await briefsFor([row]));
}

export async function listInvoices(q: In<typeof S.InvoiceListQuery>) {
  const createdAt =
    q.from || q.to
      ? {
          ...(q.from ? { gte: istInstant(q.from, 0) } : {}),
          ...(q.to ? { lt: istInstant(addDays(q.to, 1), 0) } : {}),
        }
      : undefined;
  const rows = await prisma.billingInvoice.findMany({
    where: {
      patientId: q.patientId,
      kind: q.kind,
      status: q.status,
      createdAt,
      ...(q.mode ? { payments: { some: { mode: q.mode, status: 'CONFIRMED' } } } : {}),
      ...(q.cashierId
        ? { OR: [{ createdById: q.cashierId }, { payments: { some: { receivedById: q.cashierId } } }] }
        : {}),
    },
    orderBy: { createdAt: 'desc' },
    take: q.limit,
  });
  const b = await briefsFor(rows);
  return { items: rows.map((r) => toSummary(r, b)) };
}

/**
 * Locks the bill row for the rest of the transaction (other writers on the same bill wait), then reads it.
 * Every money write starts here.
 */
export async function lockInvoice(tx: Tx, id: string) {
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT id::text AS id FROM billing_invoices WHERE id = ${id}::uuid FOR UPDATE`;
  if (!locked.length) throw invoiceNotFound();
  return loadInvoice(tx, id);
}

/** What the audit row keeps of a bill: status, number, totals and lines (no patient details). */
type Snapshotable = InvoicePlain & { lines: InvoiceRow['lines'] };
const snapshot = (i: Snapshotable) => ({
  status: i.status,
  invoiceNo: i.invoiceNo,
  totals: totalsOf(i),
  discount: i.discountReason
    ? { reason: i.discountReason, byId: i.discountById, approvedById: i.discountApprovedById }
    : null,
  lines: i.lines.map((l) => ({
    id: l.id,
    description: l.description,
    qty: l.qty,
    rate: n(l.rate),
    amount: n(l.amount),
  })),
});
/** The bill as it is now inside the transaction, for the audit row (2 small queries, not the full read). */
export const snapshotNow = async (tx: Tx, id: string) =>
  snapshot(
    await tx.billingInvoice.findUniqueOrThrow({
      where: { id },
      include: { lines: { orderBy: { sortOrder: 'asc' } } },
    }),
  );

function requireDraft(i: InvoicePlain) {
  if (i.status === 'FINAL') throw invoiceFinal();
  if (i.status === 'CANCELLED') throw invoiceCancelled();
}

export const isInpatientBill = (i: { kind: string }) => i.kind === 'IP' || i.kind === 'CORPORATE';
/** Lines of an inpatient bill come from the stay's charges and package; they are remade from the account (A14). */
function requireNotInpatient(i: InvoicePlain) {
  if (isInpatientBill(i)) {
    throw conflict(
      'INPATIENT_BILL',
      'This is an inpatient bill: make, finalise or reopen it from the inpatient account.',
    );
  }
}

/** The patient of an OP bill (only pharmacy walk-in bills have none, and those are never drafts). */
function patientOf(i: InvoicePlain): string {
  if (!i.patientId) throw conflict('INVALID_STATUS', 'This bill has no patient.');
  return i.patientId;
}

/** The discount to apply: on the bill, and per line (`lines` left out: keep each line's stored discount). */
type DiscountPlan = { bill: number; lines?: ReadonlyMap<string, number> };

/**
 * Recomputes a draft from its lines and discounts (rules.billTotals) and stores the line and bill totals.
 * Only lines whose numbers changed are written; a line's own discount is written with its totals in one UPDATE, so
 * the CHECKs (line discount within the line's discount, taxable = gross - discount) hold at every moment.
 */
export async function recompute(tx: Tx, invoiceId: string, plan: DiscountPlan) {
  const lines = await tx.billingInvoiceLine.findMany({ where: { invoiceId }, orderBy: { sortOrder: 'asc' } });
  const own = lines.map((l) => (plan.lines ? (plan.lines.get(l.id) ?? 0) : n(l.lineDiscount)));
  const t = billTotals(
    lines.map((l, k) => ({ qty: l.qty, rate: n(l.rate), gstRateBp: l.gstRateBp, lineDiscount: own[k] })),
    plan.bill,
  );
  for (const [k, l] of lines.entries()) {
    const c = t.lines[k]!;
    const same =
      n(l.lineDiscount) === own[k] &&
      n(l.discount) === c.discount &&
      n(l.gst) === c.gst &&
      n(l.amount) === c.amount;
    if (same) continue;
    await tx.billingInvoiceLine.update({
      where: { id: l.id },
      data: {
        lineDiscount: BigInt(own[k]!),
        discount: BigInt(c.discount),
        taxable: BigInt(c.taxable),
        gst: BigInt(c.gst),
        amount: BigInt(c.amount),
      },
    });
  }
  await tx.billingInvoice.update({
    where: { id: invoiceId },
    data: {
      gross: BigInt(t.gross),
      discount: BigInt(t.discount),
      billDiscount: BigInt(plan.bill),
      taxable: BigInt(t.taxable),
      gst: BigInt(t.gst),
      roundOff: BigInt(t.roundOff),
      net: BigInt(t.net),
    },
  });
}

type LineSource =
  { kind: 'charge'; charge: ChargeRow } | { kind: 'service'; service: BillingService; qty: number };

/** Writes lines (at the end of the bill) for claimed charges and rate-list services. Totals come from recompute. */
async function insertLines(tx: Tx, invoiceId: string, sources: readonly LineSource[]) {
  const last = await tx.billingInvoiceLine.findFirst({
    where: { invoiceId },
    orderBy: { sortOrder: 'desc' },
  });
  let order = (last?.sortOrder ?? 0) + 1;
  for (const s of sources) {
    const base =
      s.kind === 'charge'
        ? {
            chargeId: s.charge.id,
            serviceId: s.charge.serviceId,
            description: s.charge.description,
            hsnSac: s.charge.hsnSac,
            // units given back before billing are not billed (A13 inpatient returns)
            qty: s.charge.qty - s.charge.creditedQty,
            rate: n(s.charge.rate),
            gstRateBp: s.charge.gstRateBp,
          }
        : {
            chargeId: null,
            serviceId: s.service.id,
            description: s.service.name,
            hsnSac: s.service.hsnSac,
            qty: s.qty,
            rate: s.service.rate,
            gstRateBp: s.service.gstRateBp,
          };
    const gross = base.qty * base.rate;
    await tx.billingInvoiceLine.create({
      data: {
        ...base,
        invoiceId,
        rate: BigInt(base.rate),
        gross: BigInt(gross),
        discount: 0n,
        taxable: BigInt(gross),
        gst: 0n,
        amount: BigInt(gross),
        sortOrder: order++,
      },
    });
  }
}

/**
 * Moves open charges of the patient onto the bill (status BILLED). A charge already on another bill, cancelled,
 * or of another patient: 409 CHARGE_NOT_OPEN. The UPDATE ... WHERE status = 'OPEN' is the guard: two bills
 * claiming the same charge at the same moment cannot both win.
 */
export async function claimCharges(
  tx: Tx,
  invoiceId: string,
  patientId: string,
  ids: readonly string[],
  /** inpatient bills claim the stay's charges; OPD bills only charges without a stay */
  admissionId: string | null = null,
) {
  if (!ids.length) return [];
  const unique = [...new Set(ids)];
  const { count } = await tx.billingCharge.updateMany({
    where: { id: { in: unique }, patientId, status: 'OPEN', admissionId },
    data: { status: 'BILLED', invoiceId },
  });
  if (count !== unique.length) {
    throw conflict(
      'CHARGE_NOT_OPEN',
      'A charge is no longer open (already billed or cancelled). Reload the bill.',
    );
  }
  const rows = await tx.billingCharge.findMany({
    where: { id: { in: unique } },
    orderBy: { createdAt: 'asc' },
  });
  return rows;
}

async function lookupServices(items: readonly { serviceId: string }[], pathOf: (i: number) => string) {
  const services = await servicesForBilling(items.map((s) => s.serviceId));
  return items.map((s, i) => {
    const svc = services.get(s.serviceId);
    if (!svc)
      throw unprocessable('SERVICE_NOT_FOUND', 'Service not found.', [
        { path: pathOf(i), message: 'Not found' },
      ]);
    if (!svc.isActive) {
      throw unprocessable('SERVICE_INACTIVE', `${svc.name} is no longer offered.`, [
        { path: pathOf(i), message: 'Inactive' },
      ]);
    }
    return svc;
  });
}

/** A draft bill from open charges and / or rate-list services (spec W1). */
export async function createInvoice(input: In<typeof S.CreateInvoice>, meta: Meta) {
  const patient = (await patientBriefs([input.patientId])).get(input.patientId);
  if (!patient) throw notFound('PATIENT_NOT_FOUND', 'Patient not found.');
  const payer = await payerTypeForBilling(input.payerTypeId ? { id: input.payerTypeId } : { code: 'CASH' });
  if (!payer || !payer.isActive) {
    throw unprocessable(
      'PAYER_TYPE_NOT_FOUND',
      input.payerTypeId
        ? 'Payer type not found or inactive.'
        : 'The CASH payer type is missing: run the seed.',
      [{ path: 'body.payerTypeId', message: 'Not found' }],
    );
  }
  const services = await lookupServices(input.services, (i) => `body.services.${i}.serviceId`);

  // The transaction does only the writes; the full bill is read after it commits, so the database locks are held
  // for as short a time as possible (slow network hours otherwise hit the 10 s transaction limit).
  const id = await prisma.$transaction(async (tx) => {
    const created = await tx.billingInvoice.create({
      data: {
        patientId: patient.id,
        visitId: input.visitId ?? null,
        payerTypeId: payer.id,
        createdById: meta.actorId,
      },
    });
    const charges = await claimCharges(tx, created.id, patient.id, input.chargeIds);
    await insertLines(tx, created.id, [
      ...charges.map((charge) => ({ kind: 'charge' as const, charge })),
      ...services.map((service, i) => ({ kind: 'service' as const, service, qty: input.services[i]!.qty })),
    ]);
    await recompute(tx, created.id, { bill: 0 });
    const after = await snapshotNow(tx, created.id);
    await audit(tx, { ...meta, action: 'create', entity: 'billing_invoice', entityId: created.id, after });
    return created.id;
  });
  return getInvoice(id);
}

/**
 * Line changes remove the bill discount: it was given (or approved) for the old total, and keeping the amount on
 * a smaller bill would raise its percentage past the limit without anyone checking.
 */
async function dropDiscount(tx: Tx, i: InvoicePlain): Promise<DiscountPlan> {
  const none = { bill: 0, lines: new Map<string, number>() };
  if (i.discount === 0n && !i.discountReason) return none;
  await tx.billingInvoice.update({
    where: { id: i.id },
    data: { discountReason: null, discountNote: null, discountById: null, discountApprovedById: null },
  });
  return none;
}

export async function addLine(id: string, input: In<typeof S.AddLine>, meta: Meta) {
  const services = input.serviceId
    ? await lookupServices([{ serviceId: input.serviceId }], () => 'body.serviceId')
    : [];
  await prisma.$transaction(async (tx) => {
    const inv = await lockInvoice(tx, id);
    requireDraft(inv);
    requireNotInpatient(inv);
    if (inv.discountRequests.length) throw discountPending();
    const before = snapshot(inv);
    if (input.chargeId) {
      const [charge] = await claimCharges(tx, id, patientOf(inv), [input.chargeId]);
      await insertLines(tx, id, [{ kind: 'charge', charge: charge! }]);
    } else {
      await insertLines(tx, id, [{ kind: 'service', service: services[0]!, qty: input.qty }]);
    }
    await recompute(tx, id, await dropDiscount(tx, inv));
    const after = await snapshotNow(tx, id);
    await audit(tx, { ...meta, action: 'add_line', entity: 'billing_invoice', entityId: id, before, after });
  });
  return getInvoice(id);
}

export async function removeLine(id: string, lineId: string, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const inv = await lockInvoice(tx, id);
    requireDraft(inv);
    requireNotInpatient(inv);
    if (inv.discountRequests.length) throw discountPending();
    const line = inv.lines.find((l) => l.id === lineId);
    if (!line) throw notFound('LINE_NOT_FOUND', 'This line is not on the bill.');
    const before = snapshot(inv);
    // A draft line is not yet a financial document; the audit row keeps what it was.
    await tx.billingInvoiceLine.delete({ where: { id: lineId } });
    if (line.chargeId) {
      await tx.billingCharge.update({
        where: { id: line.chargeId },
        data: { status: 'OPEN', invoiceId: null },
      });
    }
    await recompute(tx, id, await dropDiscount(tx, inv));
    const after = await snapshotNow(tx, id);
    await audit(tx, {
      ...meta,
      action: 'remove_line',
      entity: 'billing_invoice',
      entityId: id,
      before,
      after,
    });
  });
  return getInvoice(id);
}

/** Changes the qty of a rate-list line. A charge line keeps what its module sent (422 LINE_QTY_FIXED). */
export async function updateLine(id: string, lineId: string, input: In<typeof S.UpdateLine>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const inv = await lockInvoice(tx, id);
    requireDraft(inv);
    requireNotInpatient(inv);
    if (inv.discountRequests.length) throw discountPending();
    const line = inv.lines.find((l) => l.id === lineId);
    if (!line) throw notFound('LINE_NOT_FOUND', 'This line is not on the bill.');
    if (line.chargeId) {
      throw unprocessable(
        'LINE_QTY_FIXED',
        'This line comes from a service given; its qty cannot change here.',
        [{ path: 'body.qty', message: 'Fixed by the source' }],
      );
    }
    const before = snapshot(inv);
    const plan = await dropDiscount(tx, inv);
    // One UPDATE keeps the CHECKs true (gross = qty x rate, taxable = gross - discount); recompute fills in GST.
    const gross = BigInt(input.qty) * line.rate;
    await tx.billingInvoiceLine.update({
      where: { id: lineId },
      data: { qty: input.qty, gross, lineDiscount: 0n, discount: 0n, taxable: gross, gst: 0n, amount: gross },
    });
    await recompute(tx, id, plan);
    const after = await snapshotNow(tx, id);
    await audit(tx, {
      ...meta,
      action: 'update_line',
      entity: 'billing_invoice',
      entityId: id,
      before,
      after,
    });
  });
  return getInvoice(id);
}

/** Who did what to a bill, oldest first: the bill, its charges, discount requests, payments and refunds. */
export async function invoiceAudit(id: string) {
  const inv = await prisma.billingInvoice.findUnique({
    where: { id },
    select: {
      id: true,
      lines: { select: { chargeId: true } },
      payments: { select: { id: true } },
      refunds: { select: { id: true } },
      discountRequests: { select: { id: true } },
    },
  });
  if (!inv) throw invoiceNotFound();
  const rows = await auditTrail(prisma, [
    { entity: 'billing_invoice', ids: [inv.id] },
    { entity: 'billing_charge', ids: inv.lines.flatMap((l) => (l.chargeId ? [l.chargeId] : [])) },
    { entity: 'billing_discount_request', ids: inv.discountRequests.map((r) => r.id) },
    { entity: 'billing_payment', ids: inv.payments.map((p) => p.id) },
    { entity: 'billing_refund', ids: inv.refunds.map((r) => r.id) },
  ]);
  const names = await userNames(rows.flatMap((r) => (r.actorId ? [r.actorId] : [])));
  return {
    items: rows.map((r) => ({
      id: r.id,
      at: iso(r.at),
      action: r.action,
      entity: r.entity,
      entityId: r.entityId,
      actor: r.actorId ? { id: r.actorId, name: names.get(r.actorId) ?? 'Unknown user' } : null,
      note: r.note,
    })),
  };
}

/** Users who have had a cashier shift, by name (the cashier filter of the bills list). */
export async function listCashiers() {
  const rows = await prisma.billingCashierShift.findMany({ distinct: ['userId'], select: { userId: true } });
  const names = await userNames(rows.map((r) => r.userId));
  return {
    items: [...names].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
  };
}

// ---- discount ---------------------------------------------------------------------------------------------------

/**
 * The highest discount this user may give without approval, in basis points: the best of their roles in the
 * setting billing.discountLimitBp, and only with the permission billing.discount (requested by the route caller).
 */
async function limitOf(actor: Actor, canDiscount: boolean) {
  if (!canDiscount) return 0;
  return discountLimitFor(actor.roles, await getAppSetting('billing.discountLimitBp'));
}

/**
 * Checks a discount proposal against the bill: every line exists, a line discount is at most its line, the bill
 * part at most what the line discounts leave. Returns the per-line map and the total.
 */
function checkProposal(inv: InvoiceRow, input: { amount: number; lines: readonly LineAmount[] }) {
  const lines = new Map<string, number>();
  for (const [k, l] of input.lines.entries()) {
    const line = inv.lines.find((x) => x.id === l.lineId);
    if (!line) {
      throw unprocessable('LINE_NOT_FOUND', 'A discounted line is not on this bill.', [
        { path: `body.lines.${k}.lineId`, message: 'Not on this bill' },
      ]);
    }
    const sum = (lines.get(l.lineId) ?? 0) + l.amount;
    if (sum > n(line.gross)) {
      throw unprocessable(
        'DISCOUNT_EXCEEDS_LINE',
        `The discount on ${line.description} is more than the line.`,
        [{ path: `body.lines.${k}.amount`, message: 'More than the line' }],
      );
    }
    if (sum > 0) lines.set(l.lineId, sum);
  }
  const lineTotal = [...lines.values()].reduce((a, b) => a + b, 0);
  if (input.amount > n(inv.gross) - lineTotal) {
    throw unprocessable('DISCOUNT_EXCEEDS_TOTAL', 'The discount is more than the bill.', [
      { path: 'body.amount', message: 'More than the bill' },
    ]);
  }
  return { lines, total: input.amount + lineTotal };
}

/**
 * Bill and line discounts (spec W6 / BR-09), set together. Within the user's limit (on the total) it applies at
 * once (status 200). Above it: 403 APPROVAL_LIMIT, or with requestApproval a pending request (status 202) that
 * another user decides. All zero removes the discount.
 */
export async function applyDiscount(
  id: string,
  input: In<typeof S.ApplyDiscount>,
  actor: Actor & { canDiscount: boolean },
  meta: Meta,
): Promise<{ status: 200 | 202; invoice: Awaited<ReturnType<typeof getInvoice>> }> {
  const limit = await limitOf(actor, actor.canDiscount);
  const status = await prisma.$transaction(async (tx) => {
    const inv = await lockInvoice(tx, id);
    requireDraft(inv);
    if (inv.discountRequests.length) throw discountPending();
    const gross = n(inv.gross);
    const { lines, total } = checkProposal(inv, input);
    const before = snapshot(inv);
    const bp = discountBp(total, gross);

    if (total === 0) {
      await recompute(tx, id, await dropDiscount(tx, inv));
    } else if (bp <= limit) {
      await tx.billingInvoice.update({
        where: { id },
        data: {
          discountReason: input.reason,
          discountNote: input.note ?? null,
          discountById: actor.id,
          discountApprovedById: null,
        },
      });
      await recompute(tx, id, { bill: input.amount, lines });
    } else if (!input.requestApproval) {
      throw new AppError(
        403,
        'APPROVAL_LIMIT',
        `This discount is ${pct(bp)} of the bill; your limit is ${pct(limit)}. Send it for approval.`,
        undefined,
        { basisPoints: bp, limitBasisPoints: limit },
      );
    } else {
      const req = await tx.billingDiscountRequest.create({
        data: {
          invoiceId: id,
          amount: BigInt(total),
          billAmount: BigInt(input.amount),
          lines: [...lines].map(([lineId, amount]) => ({ lineId, amount })),
          basisPoints: bp,
          reason: input.reason,
          note: input.note ?? null,
          requestedById: actor.id,
        },
      });
      await audit(tx, {
        ...meta,
        action: 'create',
        entity: 'billing_discount_request',
        entityId: req.id,
        after: toDiscountRequest(req),
      });
      return 202 as const;
    }
    const after = await snapshotNow(tx, id);
    await audit(tx, { ...meta, action: 'discount', entity: 'billing_invoice', entityId: id, before, after });
    return 200 as const;
  });
  return { status, invoice: await getInvoice(id) };
}

export async function listDiscountRequests(q: In<typeof S.DiscountRequestListQuery>) {
  const rows = await prisma.billingDiscountRequest.findMany({
    where: { status: q.status },
    orderBy: { createdAt: q.status === 'PENDING' ? 'asc' : 'desc' },
    take: 200,
  });
  return { items: rows.map(toDiscountRequest) };
}

/** Approve or reject a pending discount. Never by the requester; approving needs a limit that covers it. */
export async function decideDiscount(
  requestId: string,
  input: In<typeof S.Decide>,
  actor: Actor,
  meta: Meta,
) {
  const found = await prisma.billingDiscountRequest.findUnique({ where: { id: requestId } });
  if (!found) throw notFound('DISCOUNT_REQUEST_NOT_FOUND', 'Discount request not found.');
  if (found.requestedById === actor.id) throw sameUser('discount');
  const limit = await limitOf(actor, true);
  return prisma.$transaction(async (tx) => {
    const inv = await lockInvoice(tx, found.invoiceId);
    const req = await tx.billingDiscountRequest.findUniqueOrThrow({ where: { id: requestId } });
    if (req.status !== 'PENDING') throw conflict('ALREADY_DECIDED', 'This request was already decided.');
    if (input.approve && req.basisPoints > limit) {
      throw new AppError(
        403,
        'APPROVAL_LIMIT',
        `This discount is ${pct(req.basisPoints)}; your limit is ${pct(limit)}. A user with a higher limit must approve.`,
        undefined,
        { basisPoints: req.basisPoints, limitBasisPoints: limit },
      );
    }
    const decided = await tx.billingDiscountRequest.update({
      where: { id: requestId },
      data: {
        status: input.approve ? 'APPROVED' : 'REJECTED',
        decidedById: actor.id,
        decidedAt: new Date(),
        decisionNote: input.note ?? null,
      },
    });
    if (input.approve) {
      // Lines cannot change while a request is pending, so the gross it was asked for is still the gross.
      await tx.billingInvoice.update({
        where: { id: inv.id },
        data: {
          discountReason: req.reason,
          discountNote: req.note,
          discountById: req.requestedById,
          discountApprovedById: actor.id,
        },
      });
      const lines = new Map(((req.lines ?? []) as LineAmount[]).map((l) => [l.lineId, l.amount]));
      await recompute(tx, inv.id, { bill: n(req.billAmount), lines });
    }
    await audit(tx, {
      ...meta,
      action: input.approve ? 'approve' : 'reject',
      entity: 'billing_discount_request',
      entityId: requestId,
      before: toDiscountRequest(req),
      after: toDiscountRequest(decided),
    });
    return toDiscountRequest(decided);
  });
}

// ---- finalize / cancel ------------------------------------------------------------------------------------------

/** DRAFT → FINAL: takes the gapless bill number; from now on the bill never changes (spec BR-07). */
export async function finalize(id: string, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const inv = await lockInvoice(tx, id);
    requireNotInpatient(inv);
    await finalizeLocked(tx, inv, meta);
  });
  return getInvoice(id);
}

/** Gives a locked draft its number and freezes it. Inpatient bills take the IPB/… series (A14). */
export async function finalizeLocked(tx: Tx, inv: InvoiceRow, meta: Meta) {
  requireDraft(inv);
  if (inv.discountRequests.length) throw discountPending();
  if (!inv.lines.length) throw unprocessable('EMPTY_BILL', 'The bill has no lines.');
  // No recompute: every draft change already stored the totals (recompute), and the bill row is locked.
  const invoiceNo = await next(tx, isInpatientBill(inv) ? 'IP_INVOICE' : 'INVOICE');
  await tx.billingInvoice.update({
    where: { id: inv.id },
    data: { status: 'FINAL', invoiceNo, finalizedAt: new Date(), finalizedById: meta.actorId },
  });
  await audit(tx, {
    ...meta,
    action: 'finalize',
    entity: 'billing_invoice',
    entityId: inv.id,
    before: { status: 'DRAFT' },
    after: { ...snapshot(inv), status: 'FINAL', invoiceNo },
  });
  return invoiceNo;
}

/**
 * Cancels a bill (spec BR-08). A draft is simply cancelled. A final bill must have every payment refunded first,
 * and gets a credit note (CN/…) for what is left of its total. Either way its charges go back to OPEN, ready for a
 * new bill. Pharmacy bills are cancelled from the pharmacy (the stock must go back too): 409 PHARMACY_BILL here.
 */
export async function cancelInvoice(id: string, input: In<typeof S.CancelInvoice>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const inv = await lockInvoice(tx, id);
    if (inv.kind === 'PHARMACY') {
      throw conflict('PHARMACY_BILL', 'A pharmacy bill is cancelled or returned from the pharmacy counter.');
    }
    requireNotInpatient(inv);
    await cancelLocked(tx, inv, input.reason, meta);
  });
  return getInvoice(id);
}

export async function cancelLocked(tx: Tx, inv: InvoiceRow, reason: string, meta: Meta) {
  if (inv.status === 'CANCELLED') throw invoiceCancelled();
  if (inv.discountRequests.length) throw discountPending();
  if (inv.status === 'FINAL') {
    if (inv.refunds.some((r) => r.status === 'REQUESTED' || r.status === 'APPROVED')) {
      throw conflict('REFUND_IN_PROGRESS', 'A refund on this bill is not finished yet.');
    }
    if (inv.paid !== inv.refunded) {
      throw conflict(
        'UNREFUNDED_PAYMENTS',
        'This bill has payments that are not refunded. Refund them first, then cancel.',
      );
    }
  }
  const before = snapshot(inv);
  const now = new Date();
  await tx.billingInvoice.update({
    where: { id: inv.id },
    data: { status: 'CANCELLED', cancelReason: reason, cancelledAt: now, cancelledById: meta.actorId },
  });
  let creditNoteNo: string | null = null;
  if (inv.status === 'FINAL') {
    creditNoteNo = await next(tx, 'CREDIT_NOTE', now);
    await tx.billingCreditNote.create({
      data: {
        creditNoteNo,
        invoiceId: inv.id,
        kind: 'CANCEL',
        amount: inv.net - inv.credited,
        reason,
        createdById: meta.actorId,
      },
    });
  }
  await tx.billingCharge.updateMany({
    where: { invoiceId: inv.id, status: 'BILLED' },
    data: { status: 'OPEN', invoiceId: null },
  });
  const after = { ...before, status: 'CANCELLED', cancelReason: reason, creditNoteNo };
  await audit(tx, { ...meta, action: 'cancel', entity: 'billing_invoice', entityId: inv.id, before, after });
  return creditNoteNo;
}

// ================================================================================================================
// Pharmacy bills (A08): the pharmacy module calls these inside its own transaction, so the stock and the money
// change together or not at all.
// ================================================================================================================

export type PharmacyBillLine = {
  description: string;
  hsnSac: string | null;
  qty: number;
  /** selling price per unit, GST included */
  rate: number;
  gstRateBp: number;
};
export type PharmacyBillInput = {
  patientId: string | null;
  customerName: string | null;
  customerMobile: string | null;
  lines: readonly PharmacyBillLine[];
};

/**
 * A FINAL pharmacy bill in one go (the sale is the bill): MRP-based lines with GST worked back out
 * (rules.inclusiveBillTotals), the number from the pharmacy series (PH/26-27/0000001). Payment then goes through
 * the normal payment endpoint. Returns the bill line ids in the order of `lines`.
 */
export async function createPharmacyBill(tx: Tx, input: PharmacyBillInput, meta: Meta) {
  if (!input.lines.length) throw unprocessable('EMPTY_BILL', 'The bill has no lines.');
  const payer = await payerTypeForBilling({ code: 'CASH' });
  if (!payer) throw conflict('PAYER_TYPE_NOT_FOUND', 'The CASH payer type is missing: run the seed.');
  const t = inclusiveBillTotals(input.lines);
  const created = await tx.billingInvoice.create({
    data: {
      kind: 'PHARMACY',
      patientId: input.patientId,
      customerName: input.customerName,
      customerMobile: input.customerMobile,
      payerTypeId: payer.id,
      createdById: meta.actorId,
      gross: BigInt(t.gross),
      taxable: BigInt(t.taxable),
      gst: BigInt(t.gst),
      roundOff: BigInt(t.roundOff),
      net: BigInt(t.net),
    },
  });
  // Lines go in while the bill is still a draft (a trigger refuses lines on a final bill), all in one INSERT.
  const lineIds = input.lines.map(() => newId());
  await tx.billingInvoiceLine.createMany({
    data: input.lines.map((l, k) => {
      const c = t.lines[k]!;
      return {
        id: lineIds[k]!,
        invoiceId: created.id,
        description: l.description,
        hsnSac: l.hsnSac,
        qty: l.qty,
        rate: BigInt(l.rate),
        taxInclusive: true,
        gross: BigInt(c.gross),
        discount: 0n,
        taxable: BigInt(c.taxable),
        gstRateBp: l.gstRateBp,
        gst: BigInt(c.gst),
        amount: BigInt(c.amount),
        sortOrder: k + 1,
      };
    }),
  });
  const now = new Date();
  const invoiceNo = await next(tx, 'PHARMACY_SALE', now);
  await tx.billingInvoice.update({
    where: { id: created.id },
    data: { status: 'FINAL', invoiceNo, finalizedAt: now, finalizedById: meta.actorId },
  });
  await audit(tx, {
    ...meta,
    action: 'create',
    entity: 'billing_invoice',
    entityId: created.id,
    after: {
      kind: 'PHARMACY',
      status: 'FINAL',
      invoiceNo,
      totals: { gross: t.gross, taxable: t.taxable, gst: t.gst, roundOff: t.roundOff, net: t.net },
      lines: input.lines.map((l, k) => ({
        id: lineIds[k],
        description: l.description,
        qty: l.qty,
        rate: l.rate,
      })),
    },
  });
  return { id: created.id, invoiceNo, net: t.net, lineIds };
}

/** The totals a pharmacy bill of these lines would have (for the counter's quote; nothing is written). */
export const pharmacyBillTotals = (lines: readonly PharmacyBillLine[]) => inclusiveBillTotals(lines);

async function lockPharmacyBill(tx: Tx, id: string) {
  const inv = await lockInvoice(tx, id);
  if (inv.kind !== 'PHARMACY') throw conflict('INVALID_STATUS', 'This is not a pharmacy bill.');
  return inv;
}

/** Cancels an unpaid pharmacy bill (credit note for the full amount). Anything paid: 409 SALE_PAID. */
export async function cancelPharmacyBill(tx: Tx, invoiceId: string, reason: string, meta: Meta) {
  const inv = await lockPharmacyBill(tx, invoiceId);
  if (inv.status === 'CANCELLED') throw invoiceCancelled();
  if (inv.paid > 0n) {
    throw conflict('SALE_PAID', 'This sale is paid. Take the medicines back as a return instead.');
  }
  const creditNoteNo = await cancelLocked(tx, inv, reason, meta);
  return { creditNoteNo };
}

/**
 * Credits returned units of a paid pharmacy bill: a RETURN credit note (CN/…) for what they were worth
 * (rules.returnCredit), and refund requests for that amount against the bill's payments, oldest first. The refunds
 * then go through the normal approve / pay-out steps (a second person approves). The bill must be paid in full.
 * When the last unit of the bill comes back, the note covers the rest of the bill total (the rupee round-off too).
 */
export async function creditPharmacyReturn(
  tx: Tx,
  invoiceId: string,
  input: { lines: readonly { lineId: string; qty: number }[]; reason: string },
  meta: Meta,
) {
  const inv = await lockPharmacyBill(tx, invoiceId);
  if (inv.status !== 'FINAL') throw invoiceCancelled();
  if (inv.paid !== inv.net) {
    throw conflict('SALE_NOT_PAID', 'Only a fully paid sale can be returned. Cancel an unpaid sale instead.');
  }
  const returned = new Map<string, number>();
  for (const c of inv.creditNotes) {
    for (const l of c.lines as ReturnedLine[]) returned.set(l.lineId, (returned.get(l.lineId) ?? 0) + l.qty);
  }
  const noteLines: ReturnedLine[] = input.lines.map((r) => {
    const line = inv.lines.find((l) => l.id === r.lineId);
    if (!line) throw notFound('LINE_NOT_FOUND', 'This line is not on the bill.');
    const before = returned.get(r.lineId) ?? 0;
    if (before + r.qty > line.qty) {
      throw unprocessable(
        'RETURN_EXCEEDS_SOLD',
        `Only ${line.qty - before} of ${line.description} can come back.`,
      );
    }
    returned.set(r.lineId, before + r.qty);
    return { lineId: r.lineId, qty: r.qty, amount: returnCredit(n(line.amount), line.qty, before, r.qty) };
  });
  const allBack = inv.lines.every((l) => (returned.get(l.id) ?? 0) === l.qty);
  const left = n(inv.net) - n(inv.credited);
  const amount = allBack
    ? left
    : Math.min(
        left,
        noteLines.reduce((a, l) => a + l.amount, 0),
      );
  if (amount <= 0) throw unprocessable('NOTHING_TO_CREDIT', 'Nothing is left to credit on this bill.');

  // refunds: oldest payment first, each at most what is left of it
  const plan: { paymentId: string; mode: BillingPaymentMode; amount: number }[] = [];
  let owed = amount;
  for (const p of inv.payments) {
    if (owed === 0) break;
    const free = toPayment(p, inv.invoiceNo).refundable;
    if (free <= 0) continue;
    const take = Math.min(free, owed);
    plan.push({ paymentId: p.id, mode: p.mode, amount: take });
    owed -= take;
  }
  if (owed > 0) {
    throw conflict(
      'REFUND_IN_PROGRESS',
      'Refunds already asked for on this bill leave too little to refund.',
    );
  }

  const now = new Date();
  const creditNoteNo = await next(tx, 'CREDIT_NOTE', now);
  await tx.billingCreditNote.create({
    data: {
      creditNoteNo,
      invoiceId,
      kind: 'RETURN',
      amount: BigInt(amount),
      lines: noteLines,
      reason: input.reason,
      createdById: meta.actorId,
    },
  });
  await tx.billingInvoice.update({
    where: { id: invoiceId },
    data: { credited: { increment: BigInt(amount) } },
  });
  await audit(tx, {
    ...meta,
    action: 'credit_return',
    entity: 'billing_invoice',
    entityId: invoiceId,
    before: { credited: n(inv.credited) },
    after: { credited: n(inv.credited) + amount, creditNoteNo, lines: noteLines },
  });
  const refunds = [];
  for (const r of plan) {
    const row = await tx.billingRefund.create({
      data: {
        invoiceId,
        paymentId: r.paymentId,
        mode: r.mode,
        amount: BigInt(r.amount),
        reason: input.reason,
        requestedById: meta.actorId,
      },
    });
    const after = toRefund(row);
    await audit(tx, { ...meta, action: 'create', entity: 'billing_refund', entityId: row.id, after });
    refunds.push(after);
  }
  return { creditNoteNo, amount, lines: noteLines, refunds };
}

// ================================================================================================================
// Cashier shifts
// ================================================================================================================

type ShiftRow = Prisma.BillingCashierShiftGetPayload<object>;

/**
 * The cashier's open shift, locked FOR SHARE: a payment and the shift's close cannot overlap (close takes
 * FOR UPDATE and waits; a payment that waited for a close sees the shift closed and gets SHIFT_NOT_OPEN).
 */
export async function openShiftOf(tx: Tx, userId: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id::text AS id FROM billing_cashier_shifts
    WHERE user_id = ${userId}::uuid AND status = 'OPEN'::"BillingShiftStatus" FOR SHARE`;
  if (!rows[0]) throw shiftNotOpen();
  return rows[0].id;
}

async function expectedOf(db: Tx, shift: ShiftRow): Promise<{ expected: PerMode; paymentCount: number }> {
  const [payments, refunds] = await Promise.all([
    db.billingPayment.findMany({
      where: { shiftId: shift.id, status: 'CONFIRMED' },
      select: { mode: true, amount: true },
    }),
    db.billingRefund.findMany({
      where: { shiftId: shift.id, status: 'PAID' },
      select: { mode: true, amount: true },
    }),
  ]);
  const map = (r: { mode: BillingPaymentMode; amount: bigint }) => ({ mode: r.mode, amount: n(r.amount) });
  return {
    expected: shiftExpected(n(shift.openingCash), payments.map(map), refunds.map(map)),
    paymentCount: payments.length,
  };
}

async function toShift(db: Tx, s: ShiftRow) {
  const live = await expectedOf(db, s);
  return {
    id: s.id,
    userId: s.userId,
    status: s.status,
    openedAt: iso(s.openedAt),
    openingCash: n(s.openingCash),
    closedAt: isoOrNull(s.closedAt),
    expected: s.status === 'OPEN' ? live.expected : (s.expected as PerMode),
    counted: (s.counted as PerMode | null) ?? null,
    difference: s.difference === null ? null : Number(s.difference),
    differenceReason: s.differenceReason,
    approvedById: s.approvedById,
    approvedAt: isoOrNull(s.approvedAt),
    paymentCount: live.paymentCount,
  };
}

export async function openShift(input: In<typeof S.OpenShift>, meta: Meta) {
  const existing = await prisma.billingCashierShift.findFirst({
    where: { userId: meta.actorId, status: 'OPEN' },
  });
  if (existing) throw conflict('SHIFT_ALREADY_OPEN', 'Your shift is already open.');
  try {
    return await prisma.$transaction(async (tx) => {
      const row = await tx.billingCashierShift.create({
        data: { userId: meta.actorId, openingCash: BigInt(input.openingCash) },
      });
      const after = await toShift(tx, row);
      await audit(tx, { ...meta, action: 'open', entity: 'billing_cashier_shift', entityId: row.id, after });
      return after;
    });
  } catch (err) {
    // two opens at the same moment: the partial unique index lets one win
    if ((err as { code?: string }).code === 'P2002')
      throw conflict('SHIFT_ALREADY_OPEN', 'Your shift is already open.');
    throw err;
  }
}

export async function currentShift(userId: string) {
  const row = await prisma.billingCashierShift.findFirst({ where: { userId, status: 'OPEN' } });
  return { shift: row ? await toShift(prisma, row) : null };
}

/**
 * Closes the cashier's shift (spec W7 / BR-17): expected per mode is frozen, the counted amounts are stored.
 * No difference: CLOSED. A difference in any mode needs a reason and waits for approval (PENDING_APPROVAL).
 */
export async function closeShift(input: In<typeof S.CloseShift>, meta: Meta) {
  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT id::text AS id FROM billing_cashier_shifts
      WHERE user_id = ${meta.actorId}::uuid AND status = 'OPEN'::"BillingShiftStatus" FOR UPDATE`;
    if (!rows[0]) throw notFound('NO_OPEN_SHIFT', 'You have no open shift.');
    const shift = await tx.billingCashierShift.findUniqueOrThrow({ where: { id: rows[0].id } });
    const { expected } = await expectedOf(tx, shift);
    const diff = shiftDifference(expected, input.counted);
    const reason = input.reason?.trim() || null;
    if (diff.anyMode && (!reason || reason.length < 3)) {
      throw unprocessable('DIFFERENCE_REASON_REQUIRED', 'The counted amounts differ: write the reason.', [
        { path: 'body.reason', message: 'Reason needed for a difference' },
      ]);
    }
    const row = await tx.billingCashierShift.update({
      where: { id: shift.id },
      data: {
        status: diff.anyMode ? 'PENDING_APPROVAL' : 'CLOSED',
        closedAt: new Date(),
        expected,
        counted: input.counted,
        difference: BigInt(diff.total),
        differenceReason: diff.anyMode ? reason : null,
      },
    });
    const after = await toShift(tx, row);
    await audit(tx, { ...meta, action: 'close', entity: 'billing_cashier_shift', entityId: row.id, after });
    return after;
  });
}

export async function listShifts(q: In<typeof S.ShiftListQuery>) {
  const rows = await prisma.billingCashierShift.findMany({
    where: { status: q.status },
    orderBy: { openedAt: 'desc' },
    take: 100,
  });
  return { items: await Promise.all(rows.map((r) => toShift(prisma, r))) };
}

export async function approveShift(id: string, input: In<typeof S.ApproveShift>, meta: Meta) {
  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT id::text AS id FROM billing_cashier_shifts WHERE id = ${id}::uuid FOR UPDATE`;
    if (!rows[0]) throw notFound('SHIFT_NOT_FOUND', 'Shift not found.');
    const shift = await tx.billingCashierShift.findUniqueOrThrow({ where: { id } });
    if (shift.status !== 'PENDING_APPROVAL') {
      throw conflict('INVALID_STATUS', 'Only a shift closed with a difference waits for approval.');
    }
    if (shift.userId === meta.actorId) throw sameUser('shift close');
    const row = await tx.billingCashierShift.update({
      where: { id },
      data: { status: 'CLOSED', approvedById: meta.actorId, approvedAt: new Date() },
    });
    const after = await toShift(tx, row);
    await audit(tx, {
      ...meta,
      action: 'approve',
      entity: 'billing_cashier_shift',
      entityId: id,
      before: { status: shift.status },
      after: { ...after, note: input.note ?? null },
    });
    return after;
  });
}

// ================================================================================================================
// Payments
// ================================================================================================================

/**
 * Cash already taken: on this bill, and from this patient today (IST), both against the 269ST limit.
 * A pharmacy walk-in has no patient record, so only the bill counts for them.
 */
export async function cashTaken(tx: Tx, invoiceId: string | null, patientId: string | null, now: Date) {
  const dayStart = istInstant(dateIST(now), 0);
  const [onBill, today] = await Promise.all([
    invoiceId
      ? tx.billingPayment.aggregate({
          where: { invoiceId, mode: 'CASH', status: 'CONFIRMED' },
          _sum: { amount: true },
        })
      : { _sum: { amount: 0n } },
    patientId
      ? tx.billingPayment.aggregate({
          where: { patientId, mode: 'CASH', status: 'CONFIRMED', receivedAt: { gte: dayStart } },
          _sum: { amount: true },
        })
      : null,
  ]);
  const billCash = n(onBill._sum.amount ?? 0n);
  return { onBill: billCash, today: today ? n(today._sum.amount ?? 0n) : billCash };
}

/**
 * Takes a payment against a FINAL bill (spec F1): partial payments are fine, more than due is not
 * (422 PAYMENT_EXCEEDS_DUE). Cash: the total on the bill and the patient's cash today must stay within
 * billing.cashPaymentLimitPaise (Income Tax sec. 269ST; 422 CASH_LIMIT_269ST). Receipt number RC/… from numbering.
 * The route's Idempotency-Key makes a double click return the first payment instead of a second one.
 */
export async function collectPayment(input: In<typeof S.CollectPayment>, meta: Meta) {
  const cashLimit = input.mode === 'CASH' ? await getAppSetting('billing.cashPaymentLimitPaise') : 0;
  const result = await prisma.$transaction(async (tx) => {
    const shiftId = await openShiftOf(tx, meta.actorId);
    const inv = await lockInvoice(tx, input.invoiceId);
    if (inv.status !== 'FINAL') {
      throw conflict(
        'INVOICE_NOT_FINAL',
        inv.status === 'DRAFT' ? 'Finalize the bill before taking payment.' : 'This bill is cancelled.',
      );
    }
    const due = n(inv.net) - n(inv.paid) - n(inv.payerShare);
    if (input.amount > due) {
      throw unprocessable('PAYMENT_EXCEEDS_DUE', `Only ${due} paise is due on this bill.`, [
        { path: 'body.amount', message: 'More than due' },
      ]);
    }
    const now = new Date();
    if (input.mode === 'CASH') {
      // One patient's cash payments wait for each other, so two counters cannot both slip under the limit.
      await tx.$queryRaw`SELECT 1 AS ok FROM (SELECT pg_advisory_xact_lock(hashtextextended(${inv.patientId ?? inv.id}, 0))) AS l`;
      const taken = await cashTaken(tx, inv.id, inv.patientId, now);
      if (taken.onBill + input.amount > cashLimit || taken.today + input.amount > cashLimit) {
        throw unprocessable(
          'CASH_LIMIT_269ST',
          'Cash of ₹2 lakh or more for one bill or one day is not allowed (Income Tax sec. 269ST). Take the rest by UPI, card or cheque.',
          [{ path: 'body.amount', message: 'Over the cash limit' }],
        );
      }
    }
    const receiptNo = await next(tx, 'RECEIPT', now);
    const payment = await tx.billingPayment.create({
      data: {
        receiptNo,
        invoiceId: inv.id,
        patientId: inv.patientId,
        mode: input.mode,
        amount: BigInt(input.amount),
        reference: input.reference ?? null,
        shiftId,
        receivedById: meta.actorId,
        receivedAt: now,
      },
      include: { refunds: { select: { amount: true, status: true } } },
    });
    await tx.billingInvoice.update({
      where: { id: inv.id },
      data: { paid: { increment: BigInt(input.amount) } },
    });
    const after = toPayment(payment, inv.invoiceNo);
    await audit(tx, { ...meta, action: 'create', entity: 'billing_payment', entityId: payment.id, after });
    return after;
  });
  return result;
}

export async function getPayment(id: string) {
  const p = await prisma.billingPayment.findUnique({
    where: { id },
    include: {
      refunds: { select: { amount: true, status: true } },
      invoice: { select: { invoiceNo: true } },
    },
  });
  if (!p) throw notFound('PAYMENT_NOT_FOUND', 'Payment not found.');
  return toPayment(p, p.invoice?.invoiceNo ?? null);
}

// ================================================================================================================
// Refunds (two people: one asks, another approves; a cashier pays out)
// ================================================================================================================

/** Asks for (part of) a payment back, in the payment's mode. Never more than what is left of the payment. */
export async function requestRefund(input: In<typeof S.RequestRefund>, meta: Meta) {
  const payment = await prisma.billingPayment.findUnique({ where: { id: input.paymentId } });
  if (!payment) throw notFound('PAYMENT_NOT_FOUND', 'Payment not found.');
  if (!payment.invoiceId) {
    throw conflict(
      'DEPOSIT_REFUND',
      'This is an inpatient deposit: refund it from the inpatient account (deposit excess).',
    );
  }
  const invoiceId = payment.invoiceId;
  return prisma.$transaction(async (tx) => {
    const inv = await lockInvoice(tx, invoiceId);
    if (inv.status !== 'FINAL') throw conflict('INVALID_STATUS', 'Refunds are only on final bills.');
    if (payment.status !== 'CONFIRMED') throw conflict('INVALID_STATUS', 'This payment was reversed.');
    const reserved = inv.refunds
      .filter((r) => r.paymentId === payment.id && (LIVE_REFUND as readonly string[]).includes(r.status))
      .reduce((a, r) => a + n(r.amount), 0);
    const left = n(payment.amount) - reserved;
    if (input.amount > left) {
      throw unprocessable('REFUND_EXCEEDS_PAID', `At most ${left} paise of this payment can be refunded.`, [
        { path: 'body.amount', message: 'More than paid' },
      ]);
    }
    const row = await tx.billingRefund.create({
      data: {
        invoiceId: inv.id,
        paymentId: payment.id,
        mode: payment.mode,
        amount: BigInt(input.amount),
        reason: input.reason,
        requestedById: meta.actorId,
      },
    });
    const after = toRefund(row);
    await audit(tx, { ...meta, action: 'create', entity: 'billing_refund', entityId: row.id, after });
    return after;
  });
}

export async function listRefunds(q: In<typeof S.RefundListQuery>) {
  const rows = await prisma.billingRefund.findMany({
    where: { status: q.status, invoiceId: q.invoiceId },
    orderBy: { createdAt: 'desc' },
    take: q.limit,
  });
  return { items: rows.map(toRefund) };
}

async function lockRefund(tx: Tx, id: string) {
  const found = await tx.billingRefund.findUnique({
    where: { id },
    select: { invoiceId: true, accountId: true },
  });
  if (!found) throw notFound('REFUND_NOT_FOUND', 'Refund not found.');
  if (found.invoiceId) await lockInvoice(tx, found.invoiceId);
  // a deposit refund (A14) waits on its inpatient account instead
  else await tx.$queryRaw`SELECT id FROM billing_ip_accounts WHERE id = ${found.accountId}::uuid FOR UPDATE`;
  return tx.billingRefund.findUniqueOrThrow({ where: { id } });
}

export async function decideRefund(id: string, input: In<typeof S.Decide>, meta: Meta) {
  return prisma.$transaction(async (tx) => {
    const r = await lockRefund(tx, id);
    if (r.status !== 'REQUESTED') throw conflict('ALREADY_DECIDED', 'This refund was already decided.');
    if (r.requestedById === meta.actorId) throw sameUser('refund');
    const row = await tx.billingRefund.update({
      where: { id },
      data: {
        status: input.approve ? 'APPROVED' : 'REJECTED',
        decidedById: meta.actorId,
        decidedAt: new Date(),
        decisionNote: input.note ?? null,
      },
    });
    const after = toRefund(row);
    await audit(tx, {
      ...meta,
      action: input.approve ? 'approve' : 'reject',
      entity: 'billing_refund',
      entityId: id,
      before: toRefund(r),
      after,
    });
    return after;
  });
}

/** Pays out an approved refund from the cashier's open shift; the refund number RF/… is given now. */
export async function payRefund(id: string, input: In<typeof S.PayRefund>, meta: Meta) {
  return prisma.$transaction(async (tx) => {
    const shiftId = await openShiftOf(tx, meta.actorId);
    const r = await lockRefund(tx, id);
    if (r.status !== 'APPROVED') {
      throw conflict(
        'INVALID_STATUS',
        r.status === 'PAID' ? 'Already paid out.' : 'This refund is not approved.',
      );
    }
    if (r.mode !== 'CASH' && !input.reference) {
      throw unprocessable('REFERENCE_REQUIRED', 'Enter the UPI / card / cheque reference of the refund.', [
        { path: 'body.reference', message: 'Required' },
      ]);
    }
    const now = new Date();
    const refundNo = await next(tx, 'REFUND', now);
    const row = await tx.billingRefund.update({
      where: { id },
      data: {
        status: 'PAID',
        refundNo,
        paidById: meta.actorId,
        paidAt: now,
        shiftId,
        reference: input.reference ?? null,
      },
    });
    if (r.invoiceId) {
      await tx.billingInvoice.update({
        where: { id: r.invoiceId },
        data: { refunded: { increment: r.amount } },
      });
    }
    const after = toRefund(row);
    await audit(tx, {
      ...meta,
      action: 'pay',
      entity: 'billing_refund',
      entityId: id,
      before: toRefund(r),
      after,
    });
    return after;
  });
}

// ================================================================================================================
// For the PDFs
// ================================================================================================================

/** A payment with its bill and patient, for the receipt. */
export async function receiptData(paymentId: string) {
  const payment = await getPayment(paymentId);
  const invoice = payment.invoiceId ? await getInvoice(payment.invoiceId) : null;
  // an inpatient deposit (A14): the patient and IP number from its account
  let deposit: { ipNo: string; patient: { uhid: string; fullName: string } | null } | null = null;
  if (payment.accountId) {
    const acc = await prisma.billingIpAccount.findUniqueOrThrow({ where: { id: payment.accountId } });
    const p = (await patientBriefs([acc.patientId])).get(acc.patientId);
    deposit = { ipNo: acc.ipNo, patient: p ? { uhid: p.uhid, fullName: p.fullName } : null };
  }
  return { payment, invoice, deposit };
}
