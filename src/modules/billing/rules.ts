// Pure billing arithmetic (spec M08 "GST & money rules"); no database, so every rule is unit-tested on its own.
// All amounts are integer paise. The ONE rounding rule is "half up" (lib/money.ts), used in exactly three places:
//   1. GST of a line: taxable x rate, rounded to whole paise          (percentageBp)
//   2. the bill total: rounded to the whole rupee, the change shown as "round off"
//   3. a discount as a share of the gross, for the limit check: rounded UP (never in the user's favour)
// A bill discount is spread over the lines in proportion to their gross, so line discounts add up to it exactly.

import { assertPaise, percentageBp, sum } from '../../lib/money.js';

/** lineDiscount: the line's own discount in paise (0 when left out). */
export type LineInput = { qty: number; rate: number; gstRateBp: number; lineDiscount?: number };
export type LineTotals = {
  gross: number;
  discount: number;
  taxable: number;
  gst: number;
  amount: number;
};
export type BillTotals = {
  gross: number;
  discount: number;
  taxable: number;
  gst: number;
  roundOff: number;
  net: number;
  lines: LineTotals[];
};

/** a / b rounded half up, for a >= 0 and b > 0 (BigInt so large bills stay exact). */
function divHalfUp(a: bigint, b: bigint): bigint {
  return (a * 2n + b) / (2n * b);
}

/** `bp` basis points of `amount` paise, half up (lib/money, shared with stock GRN lines). */
export { percentageBp };

/**
 * Splits `total` over `weights` in proportion, in whole paise that add up exactly ("largest remainder"):
 * each part gets floor(total x weight / sum); the paise left over go one each to the parts with the largest
 * remainder (the earlier line on a tie). spread(100, [1, 1, 1]) → [34, 33, 33].
 */
export function spread(total: number, weights: readonly number[]): number[] {
  const all = BigInt(sum(weights));
  if (total === 0 || all === 0n) return weights.map(() => 0);
  const t = BigInt(total);
  const parts = weights.map((w, i) => {
    const exact = t * BigInt(w);
    return { i, floor: exact / all, rest: exact % all };
  });
  let left = t - parts.reduce((acc, p) => acc + p.floor, 0n);
  const order = [...parts].sort((a, b) => (b.rest === a.rest ? a.i - b.i : b.rest > a.rest ? 1 : -1));
  for (const p of order) {
    if (left <= 0n) break;
    p.floor += 1n;
    left -= 1n;
  }
  return parts.map((p) => Number(p.floor));
}

/** The bill total rounded to the whole rupee, half up: 10_050 → 10_100, 10_049 → 10_000. */
export const roundToRupee = (paise: number): number => Number(divHalfUp(BigInt(paise), 100n)) * 100;

/**
 * Every total of a bill. A line may carry its own discount (`lineDiscount`, at most its gross); the bill discount is
 * then spread over what is left of each line, so it can never exceed the bill after line discounts.
 *   gross_i = qty x rate; base_i = gross_i - lineDiscount_i; share_i = its part of the bill discount (by base_i)
 *   discount_i = lineDiscount_i + share_i; taxable_i = gross_i - discount_i
 *   gst_i = taxable_i x rate, half up; amount_i = taxable_i + gst_i
 *   net = sum(amount_i) rounded to the rupee; roundOff = net - sum(amount_i)  (between -49 and +50 paise)
 */
export function billTotals(lines: readonly LineInput[], billDiscount = 0): BillTotals {
  const grosses = lines.map((l) => assertPaise(l.qty * l.rate, 'line gross'));
  const own = lines.map((l, i) => {
    const d = l.lineDiscount ?? 0;
    if (d < 0 || d > grosses[i]!) throw new RangeError(`line discount ${d} is outside 0..${grosses[i]}`);
    return d;
  });
  const bases = grosses.map((g, i) => g - own[i]!);
  const left = sum(bases);
  if (billDiscount < 0 || billDiscount > left) {
    throw new RangeError(`discount ${billDiscount} is outside 0..${left}`);
  }
  const shares = spread(billDiscount, bases);
  const out = lines.map((l, i) => {
    const discount = own[i]! + shares[i]!;
    const taxable = grosses[i]! - discount;
    const gst = percentageBp(taxable, l.gstRateBp);
    return { gross: grosses[i]!, discount, taxable, gst, amount: taxable + gst };
  });
  const exact = sum(out.map((l) => l.amount));
  const net = roundToRupee(exact);
  return {
    gross: sum(grosses),
    discount: sum(out.map((l) => l.discount)),
    taxable: sum(out.map((l) => l.taxable)),
    gst: sum(out.map((l) => l.gst)),
    roundOff: net - exact,
    net,
    lines: out,
  };
}

/** A discount as basis points of the gross, rounded UP: ₹10.01 off ₹100 → 1001 (10.01 %); 1 paisa off ₹3 → 34. */
export function discountBp(discount: number, gross: number): number {
  if (gross <= 0) return discount > 0 ? 10_000 : 0;
  const d = BigInt(discount) * 10_000n;
  const g = BigInt(gross);
  return Number((d + g - 1n) / g);
}

/**
 * The highest discount (basis points) a user may give: the best of their roles in the setting billing.discountLimitBp.
 * ADMIN has every permission, so no limit. Roles not in the setting: 0.
 */
export function discountLimitFor(roles: readonly string[], limits: Partial<Record<string, number>>): number {
  if (roles.includes('ADMIN')) return 10_000;
  return Math.max(0, ...roles.map((r) => limits[r] ?? 0));
}

export const PAYMENT_MODES = ['CASH', 'UPI', 'CARD', 'CHEQUE'] as const;
export type PaymentMode = (typeof PAYMENT_MODES)[number];
export type PerMode = Record<PaymentMode, number>;

export const zeroPerMode = (): PerMode => ({ CASH: 0, UPI: 0, CARD: 0, CHEQUE: 0 });

/**
 * What a shift should hold at close, per mode: payments taken minus refunds paid out in the shift; CASH also
 * includes the opening cash (float).
 */
export function shiftExpected(
  openingCash: number,
  payments: readonly { mode: PaymentMode; amount: number }[],
  refunds: readonly { mode: PaymentMode; amount: number }[],
): PerMode {
  const out = zeroPerMode();
  out.CASH = openingCash;
  for (const p of payments) out[p.mode] += p.amount;
  for (const r of refunds) out[r.mode] -= r.amount;
  return out;
}

/** counted - expected over all modes (negative = short), and whether any single mode differs. */
export function shiftDifference(expected: PerMode, counted: PerMode): { total: number; anyMode: boolean } {
  const diffs = PAYMENT_MODES.map((m) => counted[m] - expected[m]);
  return { total: sum(diffs), anyMode: diffs.some((d) => d !== 0) };
}

// ---- pharmacy bills (A08): the price includes GST -----------------------------------------------------------------

/**
 * Works GST back out of an amount that already includes it (a medicine's MRP), with the same half-up rule:
 *   taxable = amount x 10000 / (10000 + rate), half up;  gst = amount - taxable (so the two always add up).
 * inclusiveSplit(11_200, 1200) → { taxable: 10_000, gst: 1_200 } (₹112 at 12 % GST).
 */
export function inclusiveSplit(amount: number, gstRateBp: number): { taxable: number; gst: number } {
  assertPaise(amount);
  if (gstRateBp < 0 || gstRateBp > 10_000) throw new RangeError(`GST rate ${gstRateBp} bp is out of range`);
  const taxable = Number(divHalfUp(BigInt(amount) * 10_000n, BigInt(10_000 + gstRateBp)));
  return { taxable, gst: amount - taxable };
}

/** A line of a tax-inclusive bill: qty x rate, where rate already contains GST (no discount: the rate is the price). */
export type InclusiveLineInput = { qty: number; rate: number; gstRateBp: number };

/**
 * Every total of a tax-inclusive (pharmacy) bill: amount_i = qty x rate, GST worked back per line (inclusiveSplit),
 * net = sum(amount_i) rounded to the rupee, roundOff = net - sum(amount_i).
 */
export function inclusiveBillTotals(lines: readonly InclusiveLineInput[]): BillTotals {
  const out = lines.map((l) => {
    const gross = assertPaise(l.qty * l.rate, 'line gross');
    return { gross, discount: 0, ...inclusiveSplit(gross, l.gstRateBp), amount: gross };
  });
  const exact = sum(out.map((l) => l.amount));
  const net = roundToRupee(exact);
  return {
    gross: exact,
    discount: 0,
    taxable: sum(out.map((l) => l.taxable)),
    gst: sum(out.map((l) => l.gst)),
    roundOff: net - exact,
    net,
    lines: out,
  };
}

/**
 * What a return of some units of a line is worth: the line amount for all units returned so far (half up), minus
 * what the earlier returns already credited. Working on the running total means many small returns add up to
 * exactly the line amount: returnCredit(1000, 3, 0, 1) → 333, then (1000, 3, 1, 2) → 667 - 333 = 334.
 */
export function returnCredit(
  lineAmount: number,
  lineQty: number,
  returnedBefore: number,
  qty: number,
): number {
  if (qty < 1 || returnedBefore < 0 || returnedBefore + qty > lineQty) {
    throw new RangeError(`cannot return ${qty} of ${lineQty} (${returnedBefore} returned before)`);
  }
  const upTo = (q: number) => Number(divHalfUp(BigInt(lineAmount) * BigInt(q), BigInt(lineQty)));
  return upTo(returnedBefore + qty) - upTo(returnedBefore);
}
