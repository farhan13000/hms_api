// Pure stock rules (spec M05 / M11): no database, so each is unit-tested on its own.
// Dates are IST calendar days as 'YYYY-MM-DD' strings (they compare correctly as text).
import { assertPaise, percentageBp, sum } from '../../lib/money.js';

/** A GRN line's money: taxable = qty x rate (free units are not charged), GST on top, half up to the paisa. */
export function grnLineTotals(l: { qty: number; rate: number; gstRateBp: number }) {
  const taxable = assertPaise(l.qty * l.rate, 'GRN line');
  const gst = percentageBp(taxable, l.gstRateBp);
  return { taxable, gst, amount: taxable + gst };
}

export function grnTotals(lines: readonly { qty: number; rate: number; gstRateBp: number }[]) {
  const each = lines.map(grnLineTotals);
  return {
    lines: each,
    taxable: sum(each.map((l) => l.taxable)),
    gst: sum(each.map((l) => l.gst)),
    total: sum(each.map((l) => l.amount)),
  };
}

/**
 * The first day a batch may NOT be sold any more is its expiry day minus the safety margin; so a batch is sellable
 * when expiry > today + minShelfDays. minShelfDays 0: a batch expiring today is no longer sold.
 */
export const sellable = (
  expiry: string,
  today: string,
  minShelfDays: number,
  addDays: (d: string, n: number) => string,
) => expiry > addDays(today, minShelfDays);

export type BatchStock = { batchId: string; batchNo: string; expiry: string; qty: number };

/**
 * FEFO (first expiry, first out; spec BR-04): takes `want` units from the batches that expire first, skipping the
 * ones that are not sellable (expired or too close to expiry) and empty ones. On the same expiry the lower batch no.
 * goes first, so the pick is always the same for the same stock.
 * Returns the picks and how much sellable stock there is in all; short = it is not enough.
 */
export function fefoPick(
  batches: readonly BatchStock[],
  want: number,
  isSellable: (expiry: string) => boolean,
) {
  const usable = batches
    .filter((b) => b.qty > 0 && isSellable(b.expiry))
    .sort((a, b) =>
      a.expiry === b.expiry ? a.batchNo.localeCompare(b.batchNo) : a.expiry < b.expiry ? -1 : 1,
    );
  const available = usable.reduce((a, b) => a + b.qty, 0);
  const picks: { batchId: string; batchNo: string; expiry: string; qty: number }[] = [];
  let left = want;
  for (const b of usable) {
    if (left <= 0) break;
    const take = Math.min(b.qty, left);
    picks.push({ batchId: b.batchId, batchNo: b.batchNo, expiry: b.expiry, qty: take });
    left -= take;
  }
  return { picks, available, short: left > 0 };
}

/** A selling price below MRP as a discount in basis points, rounded UP (never in the seller's favour). */
export function belowMrpBp(rate: number, mrp: number): number {
  if (mrp <= 0 || rate >= mrp) return 0;
  const d = BigInt(mrp - rate) * 10_000n;
  return Number((d + BigInt(mrp) - 1n) / BigInt(mrp));
}
