// Pure inpatient billing rules (A14, spec M08 F3 / F7 / F9): which days are charged, which rate applies, what the
// package covers, what a company pays, how deposits are set against the bill. No database: every rule is
// unit-tested on its own (ip-rules.test.ts). All amounts are integer paise.
import { addDays, dateIST, istInstant } from '../../lib/time.js';

// ---- daily bed / nursing charges ---------------------------------------------------------------------------------

/** A stretch of the stay in one bed (the IPD bed timeline). */
export type BedSegment = { category: string; fromAt: Date; toAt: Date | null };
export type ChargeDay = { date: string; category: string };

/**
 * The days a stay is charged for, with the bed category of each (spec F3 "midnight census").
 *
 * - A day is charged once it is over: a running stay is charged up to yesterday, so a day never changes after it
 *   was charged and a later run adds only the new days.
 * - The admission day is day 1. The discharge day is charged only when `chargeDischargeDay` is on. A stay that
 *   starts and ends on the same day is charged one day.
 * - The category is the bed held at the end of the day (the last bed for the discharge day), so a patient moved to
 *   the ICU in the evening pays the ICU rate for that day.
 */
export function chargeDays(
  stay: { admittedAt: Date; dischargedAt: Date | null; segments: readonly BedSegment[] },
  now: Date,
  chargeDischargeDay: boolean,
): ChargeDay[] {
  if (!stay.segments.length) return [];
  const first = dateIST(stay.admittedAt);
  const dates: string[] = [];
  if (stay.dischargedAt) {
    const last = dateIST(stay.dischargedAt);
    for (let d = first; d < last; d = addDays(d, 1)) dates.push(d);
    if (chargeDischargeDay && last > first) dates.push(last);
    if (!dates.length) dates.push(first);
  } else {
    const today = dateIST(now);
    for (let d = first; d < today; d = addDays(d, 1)) dates.push(d);
  }
  const end = stay.dischargedAt ?? now;
  return dates.map((date) => {
    const dayEnd = new Date(istInstant(addDays(date, 1), 0).getTime() - 1);
    const at = dayEnd < end ? dayEnd : end;
    return { date, category: bedAt(stay.segments, at) };
  });
}

/** The bed category held at an instant; at the very end of the stay, the last bed. */
function bedAt(segments: readonly BedSegment[], at: Date): string {
  const sorted = [...segments].sort((a, b) => a.fromAt.getTime() - b.fromAt.getTime());
  const open = sorted.find((s) => s.fromAt <= at && (s.toAt === null || s.toAt > at));
  if (open) return open.category;
  const before = sorted.filter((s) => s.fromAt <= at);
  return (before[before.length - 1] ?? sorted[0]!).category;
}

/** Room rent above the threshold per day carries GST (non-ICU rooms only; spec "GST & money rules"). */
const NO_ROOM_GST = new Set(['ICU', 'HDU', 'NICU']);
export function roomRentGstBp(category: string, ratePerDay: number, thresholdPaise: number, gstBp: number) {
  return !NO_ROOM_GST.has(category) && ratePerDay > thresholdPaise ? gstBp : 0;
}

// ---- tariffs -----------------------------------------------------------------------------------------------------

export type TariffRow = {
  serviceId: string;
  bedCategory: string | null;
  corporateId: string | null;
  /** an insurer / scheme rate (A15); a row has a company or an insurance payer, never both */
  insurancePayerId: string | null;
  rate: number;
  effectiveFrom: string;
  effectiveTo: string | null;
  isActive: boolean;
};

/**
 * The inpatient rate of a service on a date, or null when no tariff row applies (then the rate-list price is used).
 * The most specific row wins: bed category + payer, then payer, then bed category, then any; on a tie the
 * newest (latest effective-from). The payer is the stay's company or its insurer / scheme (A15).
 */
export function tariffRate(
  rows: readonly TariffRow[],
  q: {
    serviceId: string;
    category: string | null;
    corporateId: string | null;
    insurancePayerId?: string | null;
    date: string;
  },
): number | null {
  let best: { score: number; from: string; rate: number } | null = null;
  for (const r of rows) {
    if (!r.isActive || r.serviceId !== q.serviceId) continue;
    if (r.effectiveFrom > q.date || (r.effectiveTo !== null && r.effectiveTo < q.date)) continue;
    if (r.bedCategory !== null && r.bedCategory !== q.category) continue;
    if (r.corporateId !== null && r.corporateId !== q.corporateId) continue;
    if (r.insurancePayerId !== null && r.insurancePayerId !== (q.insurancePayerId ?? null)) continue;
    const score = (r.corporateId || r.insurancePayerId ? 2 : 0) + (r.bedCategory ? 1 : 0);
    if (!best || score > best.score || (score === best.score && r.effectiveFrom > best.from)) {
      best = { score, from: r.effectiveFrom, rate: r.rate };
    }
  }
  return best ? best.rate : null;
}

// ---- packages and company exclusions -----------------------------------------------------------------------------

export type RuleKind = 'SERVICE' | 'CATEGORY' | 'SOURCE';
/** One item of a package's inclusions / exclusions or a company's exclusions. */
export type Rule = { kind: RuleKind; ref: string; qty?: number; amount?: number };

/** What a rule looks at in a charge. qty is what is left after returns (qty - creditedQty). */
export type ChargeFacts = {
  id: string;
  serviceId: string | null;
  categoryId: string | null;
  sourceModule: string;
  qty: number;
  rate: number;
};

/**
 * When the stay ends for the daily charges. A discharged stay ends at its discharge. Once discharge is advised the
 * stay is billed before the patient leaves (discharge waits for billing clearance), so it counts as ending now:
 * today is charged by the discharge-day rule and a same-day stay gets its one day. If the patient stays on after
 * all, today is a day of the stay anyway, and the unique charge source keeps it from being charged twice.
 */
export function stayEnd(stay: { status: string; dischargedAt: Date | null }, now: Date): Date | null {
  if (stay.dischargedAt) return stay.dischargedAt;
  return stay.status === 'DISCHARGE_ADVISED' ? now : null;
}

export const DAILY_SOURCE = 'IPD_DAILY';
export const PACKAGE_SOURCE = 'PACKAGE';

/**
 * The day a charge belongs to (YYYY-MM-DD, IST), for the running bill "by day".
 * A daily bed / nursing charge belongs to its census day, which is in its source reference
 * (`admissionId:YYYY-MM-DD:serviceCode`): the catch-up may post several past days at once. Any other charge belongs to
 * the day it was posted.
 */
export function serviceDateOf(c: { sourceModule: string; sourceRef: string; createdAt: Date }): string {
  if (c.sourceModule === DAILY_SOURCE) {
    const day = c.sourceRef.split(':')[1];
    if (day && /^\d{4}-\d{2}-\d{2}$/.test(day)) return day;
  }
  return dateIST(c.createdAt);
}

export function matches(rule: Rule, c: ChargeFacts): boolean {
  if (rule.kind === 'SERVICE') return c.serviceId === rule.ref;
  if (rule.kind === 'CATEGORY') return c.categoryId === rule.ref;
  return c.sourceModule === rule.ref;
}

export type PackageTerms = { stayDays: number; inclusions: readonly Rule[]; exclusions: readonly Rule[] };
export type Coverage = { included: number; extra: number };

/**
 * How many units of each charge the package covers (billed at ₹0) and how many are extras (spec F3 / BR "package
 * inclusion"). Charges are taken in the order given (oldest first), so limits are used up by the earliest charges.
 *
 * - The package's own charge is always billed. Without a package everything is an extra.
 * - A charge matching an exclusion is an extra, even when an inclusion matches too.
 * - The first matching inclusion decides. Its qty limit counts units; its amount limit counts paise of whole units
 *   (a unit that does not fit in what is left is an extra, never split into paise).
 * - Bed and nursing days past the package's stay days are extras (counted per service, in date order).
 */
export function packageCoverage(
  charges: readonly ChargeFacts[],
  pkg: PackageTerms | null,
): Map<string, Coverage> {
  const out = new Map<string, Coverage>();
  const qtyLeft = new Map<number, number>();
  const amountLeft = new Map<number, number>();
  const daysSeen = new Map<string, number>();
  for (const c of charges) {
    const extra = () => out.set(c.id, { included: 0, extra: c.qty });
    if (!pkg || c.sourceModule === PACKAGE_SOURCE || c.qty <= 0) {
      extra();
      continue;
    }
    if (c.sourceModule === DAILY_SOURCE) {
      const key = c.serviceId ?? '';
      const day = (daysSeen.get(key) ?? 0) + 1;
      daysSeen.set(key, day);
      if (day > pkg.stayDays) {
        extra();
        continue;
      }
    }
    if (pkg.exclusions.some((r) => matches(r, c))) {
      extra();
      continue;
    }
    const k = pkg.inclusions.findIndex((r) => matches(r, c));
    if (k < 0) {
      extra();
      continue;
    }
    const rule = pkg.inclusions[k]!;
    let units = c.qty;
    if (rule.qty !== undefined) units = Math.min(units, qtyLeft.get(k) ?? rule.qty);
    if (rule.amount !== undefined && c.rate > 0) {
      units = Math.min(units, Math.floor((amountLeft.get(k) ?? rule.amount) / c.rate));
    }
    if (rule.qty !== undefined) qtyLeft.set(k, (qtyLeft.get(k) ?? rule.qty) - units);
    if (rule.amount !== undefined) amountLeft.set(k, (amountLeft.get(k) ?? rule.amount) - units * c.rate);
    out.set(c.id, { included: units, extra: c.qty - units });
  }
  return out;
}

/** For a corporate patient: the charges the patient pays because the company excludes them (spec F7 "split"). */
export function patientPays(charges: readonly ChargeFacts[], exclusions: readonly Rule[]): Set<string> {
  return new Set(charges.filter((c) => exclusions.some((r) => matches(r, c))).map((c) => c.id));
}

// ---- deposits, refunds, credit -----------------------------------------------------------------------------------

/** A deposit and what is left of it after adjustments and refunds (requested, approved or paid). */
export type DepositLeft = { paymentId: string; amount: number; adjusted: number; refunded: number };
export const depositLeft = (d: DepositLeft) => d.amount - d.adjusted - d.refunded;
export const depositsLeft = (ds: readonly DepositLeft[]) => ds.reduce((a, d) => a + depositLeft(d), 0);

/** Sets deposits against `due`, oldest deposit first, never more than due or than what is left of each. */
export function allocateDeposits(ds: readonly DepositLeft[], due: number) {
  const out: { paymentId: string; amount: number }[] = [];
  let rest = due;
  for (const d of ds) {
    if (rest <= 0) break;
    const take = Math.min(depositLeft(d), rest);
    if (take > 0) out.push({ paymentId: d.paymentId, amount: take });
    rest -= take;
  }
  return out;
}

/**
 * Splits a refund of deposit excess over the deposits (newest first, so the latest money goes back first).
 * Returns null when the amount is more than is left (REFUND_EXCEEDS_PAID: refund ≤ paid - billed, spec F9).
 */
export function refundFromDeposits(ds: readonly DepositLeft[], amount: number) {
  if (amount > depositsLeft(ds)) return null;
  const out: { paymentId: string; amount: number }[] = [];
  let rest = amount;
  for (const d of [...ds].reverse()) {
    if (rest <= 0) break;
    const take = Math.min(depositLeft(d), rest);
    if (take > 0) out.push({ paymentId: d.paymentId, amount: take });
    rest -= take;
  }
  return out;
}

/** A company may owe at most its credit limit (0 = no limit). */
export const withinCredit = (limit: number, outstanding: number, bill: number) =>
  limit === 0 || outstanding + bill <= limit;
