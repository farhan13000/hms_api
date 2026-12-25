// Materials (A22, spec M11): the pure rules, with no database, so they are tested on their own (rules.test.ts).
// Approval matrix routing, the sourcing route of a PR line, L1 among quotes, vendor compliance, the GRN shelf-life
// check, the 3-way match of an invoice line, the payment due date (MSME rule) and the reorder suggestion.
import { addDays } from '../../lib/time.js';

// ---- approval matrix (spec "Sourcing & approval rules", BR-06) ------------------------------------------------------

export type ApprovalMatrix = {
  bands: readonly { upTo: number | null; level: number; label: string }[];
  categoryMinLevel: Readonly<Record<string, number>>;
};
export type Level = { level: number; label: string };

/**
 * The level a PR / PO of `value` paise needs: the first band whose upTo covers the value, raised to the highest
 * category minimum among its items (capital equipment needs the Materials Manager whatever the value).
 */
export function requiredLevel(value: number, categories: readonly string[], m: ApprovalMatrix): Level {
  const last = m.bands.at(-1)!;
  const band = m.bands.find((b) => b.upTo === null || value <= b.upTo) ?? last;
  const categoryMin = Math.max(0, ...categories.map((c) => m.categoryMinLevel[c] ?? 0));
  if (categoryMin <= band.level) return { level: band.level, label: band.label };
  const raised = m.bands.find((b) => b.level >= categoryMin) ?? last;
  return { level: raised.level, label: raised.label };
}

/** The highest level a user can approve at, from their permissions procurement.approve.l1..l4 (0 = none). */
export const approverLevel = (held: readonly boolean[]) =>
  held.reduce((top, has, i) => (has ? i + 1 : top), 0);

export type ApprovalCheck = 'OK' | 'SELF' | 'LIMIT';
/** Maker-checker first (the requester never approves their own, TC-06), then the limit (TC-05). */
export function checkApproval(a: {
  requesterId: string;
  approverId: string;
  approverLevel: number;
  requiredLevel: number;
}): ApprovalCheck {
  if (a.requesterId === a.approverId) return 'SELF';
  if (a.approverLevel < a.requiredLevel) return 'LIMIT';
  return 'OK';
}

// ---- sourcing route ---------------------------------------------------------------------------------------------

export type Route = 'CONTRACT' | 'SINGLE_QUOTE' | 'RFQ' | 'TENDER';
export type SourcingLimits = { singleQuoteMax: number; rfqMax: number; minQuotes: number };

/**
 * How a PR line is bought: a valid rate contract → direct PO; else by its estimated value: up to singleQuoteMax one
 * quote, up to rfqMax an RFQ, above that a tender (capital items above singleQuoteMax go to tender too).
 */
export function sourcingRoute(
  l: { hasContract: boolean; value: number; isCapital: boolean },
  limits: SourcingLimits,
): Route {
  if (l.hasContract) return 'CONTRACT';
  if (l.value <= limits.singleQuoteMax) return 'SINGLE_QUOTE';
  if (l.isCapital || l.value > limits.rfqMax) return 'TENDER';
  return 'RFQ';
}

// ---- RFQ: L1 among the technically qualified (BR-05) --------------------------------------------------------------

/** The vendor with the lowest total among PASS quotes (ties: the earlier quote). null when none passed. */
export function l1Vendor(
  quotes: readonly { vendorId: string; total: number; technical: string; submittedAt: Date }[],
): string | null {
  const passed = quotes
    .filter((q) => q.technical === 'PASS')
    .sort((a, b) => a.total - b.total || a.submittedAt.getTime() - b.submittedAt.getTime());
  return passed[0]?.vendorId ?? null;
}

// ---- vendor compliance (BR-02, TC-02) ------------------------------------------------------------------------------

export type VendorKyc = {
  status: 'PENDING_KYC' | 'ACTIVE' | 'BLOCKED';
  gstin: string | null;
  gstStatus: 'UNVERIFIED' | 'ACTIVE' | 'SUSPENDED' | 'CANCELLED';
  pan: string | null;
  bankVerified: boolean;
  licences: readonly { kind: string; number: string; validTo: string }[];
};

/** What stops a PO to this vendor today (empty = compliant). Used to activate a vendor and before every PO. */
export function vendorProblems(v: Omit<VendorKyc, 'status'>, today: string): string[] {
  const out: string[] = [];
  if (!v.gstin) out.push('No GSTIN');
  else if (v.gstStatus !== 'ACTIVE') out.push(`GSTIN ${v.gstStatus.toLowerCase()} on the GST portal`);
  if (!v.pan) out.push('No PAN');
  if (!v.bankVerified) out.push('Bank account not verified');
  for (const l of v.licences)
    if (l.validTo < today) out.push(`${l.kind} ${l.number} expired on ${l.validTo}`);
  return out;
}
export function poBlockers(v: VendorKyc, today: string): string[] {
  const status =
    v.status === 'BLOCKED'
      ? ['Vendor is blocked']
      : v.status === 'PENDING_KYC'
        ? ['Vendor KYC is pending']
        : [];
  return [...status, ...vendorProblems(v, today)];
}

// ---- GRN shelf life (BR-09, TC-10) ---------------------------------------------------------------------------------

const DAY = 86_400_000;
const days = (from: string, to: string) =>
  Math.round((new Date(`${to}T00:00:00Z`).getTime() - new Date(`${from}T00:00:00Z`).getTime()) / DAY);

/**
 * Enough shelf life left? With the item's minimum % and the manufacture date: remaining ≥ pct of the whole life.
 * Otherwise the hospital minimum: at least `minMonths` x 30 days to expiry.
 */
export function shelfLife(l: {
  expiry: string;
  receivedOn: string;
  mfgDate?: string | null;
  minPct?: number | null;
  minMonths: number;
}): { ok: boolean; remainingDays: number; neededDays: number } {
  const remainingDays = days(l.receivedOn, l.expiry);
  const neededDays =
    l.minPct && l.mfgDate ? Math.ceil((days(l.mfgDate, l.expiry) * l.minPct) / 100) : l.minMonths * 30;
  return { ok: remainingDays >= neededDays, remainingDays, neededDays };
}

// ---- 3-way match (spec "3-way match & payment", BR-12, TC-14) -------------------------------------------------------

export type MatchResult = 'MATCHED' | 'QTY_DIFF' | 'RATE_DIFF' | 'TAX_DIFF' | 'NO_GRN';
export type Tolerance = { ratePctBp: number; rateCapPaise: number };

/**
 * One invoice line against its PO line: quantity billed ≤ accepted on GRNs not yet invoiced (tolerance 0); rate
 * within the tolerance of the PO rate (per unit ≤ ratePctBp, and the line difference ≤ rateCapPaise); GST rate
 * exactly the PO's. The first failure in that order is the result.
 */
export function matchLine(
  inv: { qty: number; rate: number; gstRateBp: number },
  po: { rate: number; gstRateBp: number; receivedQty: number; invoicedQty: number },
  tol: Tolerance,
): { result: MatchResult; detail: string | null } {
  const open = po.receivedQty - po.invoicedQty;
  if (po.receivedQty === 0) return { result: 'NO_GRN', detail: 'Nothing received on a GRN yet' };
  if (inv.qty > open) {
    return { result: 'QTY_DIFF', detail: `Billed ${inv.qty}, received and not yet invoiced ${open}` };
  }
  const diff = Math.abs(inv.rate - po.rate);
  const unitLimit = Math.floor((po.rate * tol.ratePctBp) / 10_000);
  if (diff > unitLimit || diff * inv.qty > tol.rateCapPaise) {
    return { result: 'RATE_DIFF', detail: `Rate ${inv.rate} paise, PO rate ${po.rate} paise` };
  }
  if (inv.gstRateBp !== po.gstRateBp) {
    return { result: 'TAX_DIFF', detail: `GST ${inv.gstRateBp / 100}%, PO ${po.gstRateBp / 100}%` };
  }
  return { result: 'MATCHED', detail: null };
}

const ORDER: MatchResult[] = ['NO_GRN', 'QTY_DIFF', 'RATE_DIFF', 'TAX_DIFF'];
/** The invoice's result: the worst line (NO_GRN before QTY_DIFF before RATE_DIFF before TAX_DIFF). */
export const overallMatch = (results: readonly MatchResult[]): MatchResult =>
  ORDER.find((r) => results.includes(r)) ?? 'MATCHED';

// ---- due date (BR-13, TC-16) -------------------------------------------------------------------------------------

/**
 * MSME vendor: the agreed days capped at the legal maximum (45), or 15 days without an agreement, from acceptance
 * (the later of the invoice date and the last GRN). Others: the PO payment terms from the invoice date.
 */
export function dueDate(
  d: {
    invoiceDate: string;
    lastGrnOn: string | null;
    isMsme: boolean;
    agreementDays: number | null;
    paymentTermsDays: number;
  },
  msme: { maxWithAgreement: number; withoutAgreement: number },
): string {
  if (!d.isMsme) return addDays(d.invoiceDate, d.paymentTermsDays);
  const from = d.lastGrnOn && d.lastGrnOn > d.invoiceDate ? d.lastGrnOn : d.invoiceDate;
  const n =
    d.agreementDays === null ? msme.withoutAgreement : Math.min(d.agreementDays, msme.maxWithAgreement);
  return addDays(from, n);
}

// ---- reorder (spec F2, BR-15) ---------------------------------------------------------------------------------------

/**
 * Below reorder? position = on hand + on order. Order up to the max level (twice the reorder level when no max is
 * set). Urgent when a V item's stock on hand is below its safety stock.
 */
export function reorderSuggestion(s: {
  onHand: number;
  onOrder: number;
  reorderLevel: number;
  maxLevel: number;
  safetyStock: number;
  ved: string | null;
}): { qty: number; urgent: boolean } | null {
  if (s.reorderLevel <= 0) return null;
  const position = s.onHand + s.onOrder;
  if (position >= s.reorderLevel) return null;
  const target = s.maxLevel > s.reorderLevel ? s.maxLevel : s.reorderLevel * 2;
  return { qty: target - position, urgent: s.ved === 'V' && s.onHand < s.safetyStock };
}
