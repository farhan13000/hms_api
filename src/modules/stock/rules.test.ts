import { describe, expect, it } from 'vitest';
import { addDays } from '../../lib/time.js';
import { belowMrpBp, fefoPick, grnLineTotals, grnTotals, sellable } from './rules.js';

describe('GRN money', () => {
  it('taxable = qty x rate (free units not charged), GST on top half up', () => {
    expect(grnLineTotals({ qty: 100, rate: 150, gstRateBp: 1200 })).toEqual({
      taxable: 15_000,
      gst: 1_800,
      amount: 16_800,
    });
    // 3 x ₹0.35 = 105 paise at 5 % = 5.25 → 5
    expect(grnLineTotals({ qty: 3, rate: 35, gstRateBp: 500 })).toEqual({
      taxable: 105,
      gst: 5,
      amount: 110,
    });
    expect(grnLineTotals({ qty: 0, rate: 500, gstRateBp: 1200 })).toEqual({ taxable: 0, gst: 0, amount: 0 });
  });

  it('GRN totals are the sums of the lines', () => {
    const t = grnTotals([
      { qty: 100, rate: 150, gstRateBp: 1200 },
      { qty: 3, rate: 35, gstRateBp: 500 },
    ]);
    expect(t).toMatchObject({ taxable: 15_105, gst: 1_805, total: 16_910 });
  });
});

describe('sellable (shelf life at sale)', () => {
  it('expiry must be after today + the margin', () => {
    expect(sellable('2027-01-31', '2027-01-01', 30, addDays)).toBe(false); // exactly 30 days: not sold
    expect(sellable('2027-02-01', '2027-01-01', 30, addDays)).toBe(true);
    expect(sellable('2027-01-01', '2027-01-01', 0, addDays)).toBe(false); // expires today
    expect(sellable('2027-01-02', '2027-01-01', 0, addDays)).toBe(true);
  });
});

describe('fefoPick (first expiry, first out)', () => {
  const ok = (e: string) => e > '2027-02-01';
  const stock = [
    { batchId: 'c', batchNo: 'C3', expiry: '2028-01-31', qty: 50 },
    { batchId: 'a', batchNo: 'A1', expiry: '2027-06-30', qty: 4 },
    { batchId: 'x', batchNo: 'X9', expiry: '2027-01-31', qty: 100 }, // too close to expiry: skipped
    { batchId: 'b', batchNo: 'B2', expiry: '2027-06-30', qty: 10 },
    { batchId: 'z', batchNo: 'Z0', expiry: '2027-03-31', qty: 0 }, // empty: skipped
  ];

  it('takes the earliest expiry first, lower batch no. first on the same day, and splits', () => {
    const r = fefoPick(stock, 20, ok);
    expect(r.picks.map((p) => [p.batchId, p.qty])).toEqual([
      ['a', 4],
      ['b', 10],
      ['c', 6],
    ]);
    expect(r).toMatchObject({ available: 64, short: false });
  });

  it('a small qty comes from one batch', () => {
    expect(fefoPick(stock, 3, ok).picks).toEqual([
      { batchId: 'a', batchNo: 'A1', expiry: '2027-06-30', qty: 3 },
    ]);
  });

  it('short when the sellable stock is not enough (the expired batch does not count)', () => {
    const r = fefoPick(stock, 65, ok);
    expect(r).toMatchObject({ available: 64, short: true });
  });
});

describe('belowMrpBp (discount below MRP, rounded up)', () => {
  it('basis points of the MRP, never in the seller favour', () => {
    expect(belowMrpBp(9_000, 10_000)).toBe(1000);
    expect(belowMrpBp(9_999, 10_000)).toBe(1);
    expect(belowMrpBp(2, 3)).toBe(3334); // 33.33.. % → 33.34 %
    expect(belowMrpBp(10_000, 10_000)).toBe(0);
    expect(belowMrpBp(10_500, 10_000)).toBe(0);
  });
});
