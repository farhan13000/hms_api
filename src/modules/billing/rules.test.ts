import { describe, expect, it } from 'vitest';
import {
  billTotals,
  discountBp,
  discountLimitFor,
  percentageBp,
  inclusiveBillTotals,
  inclusiveSplit,
  returnCredit,
  roundToRupee,
  shiftDifference,
  shiftExpected,
  spread,
} from './rules.js';

describe('percentageBp (GST of a line, half up to the paisa)', () => {
  it('rounds half up', () => {
    expect(percentageBp(10_000, 1800)).toBe(1800);
    expect(percentageBp(1_005, 500)).toBe(50); // 50.25 → 50
    expect(percentageBp(1_010, 500)).toBe(51); // 50.5 → 51
    expect(percentageBp(12_345, 0)).toBe(0);
  });
});

describe('spread (bill discount over lines)', () => {
  it('adds up exactly and follows the weights', () => {
    expect(spread(100, [1, 1, 1])).toEqual([34, 33, 33]);
    expect(spread(1000, [30_000, 10_000])).toEqual([750, 250]);
    expect(spread(0, [5, 5])).toEqual([0, 0]);
    expect(spread(7, [0, 10])).toEqual([0, 7]);
    const parts = spread(99_999, [12_345, 67_890, 1, 333]);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(99_999);
  });
  it('gives the leftover paise to the largest remainders, earlier line on a tie', () => {
    expect(spread(5, [1, 2, 2])).toEqual([1, 2, 2]);
    expect(spread(1, [1, 1])).toEqual([1, 0]);
  });
});

describe('roundToRupee', () => {
  it('rounds the bill total half up to the rupee', () => {
    expect(roundToRupee(10_050)).toBe(10_100);
    expect(roundToRupee(10_049)).toBe(10_000);
    expect(roundToRupee(0)).toBe(0);
  });
});

describe('billTotals', () => {
  it('exempt consultation: net = gross', () => {
    const t = billTotals([{ qty: 1, rate: 50_000, gstRateBp: 0 }]);
    expect(t).toMatchObject({
      gross: 50_000,
      discount: 0,
      taxable: 50_000,
      gst: 0,
      roundOff: 0,
      net: 50_000,
    });
  });

  it('GST per line on the discounted amount, then rounds the total to the rupee', () => {
    // ₹100.45 x 1 at 18 % and ₹50 x 2 exempt, ₹10 bill discount
    const t = billTotals(
      [
        { qty: 1, rate: 10_045, gstRateBp: 1800 },
        { qty: 2, rate: 5_000, gstRateBp: 0 },
      ],
      1_000,
    );
    expect(t.gross).toBe(20_045);
    // discount split by gross: 1000 x 10045/20045 = 501.12 → 501; 1000 x 10000/20045 = 498.87 → 499
    expect(t.lines.map((l) => l.discount)).toEqual([501, 499]);
    expect(t.lines[0]).toMatchObject({ taxable: 9_544, gst: 1_718 }); // 9544 x 18 % = 1717.92 → 1718
    expect(t.lines[1]).toMatchObject({ taxable: 9_501, gst: 0, amount: 9_501 });
    expect(t.taxable).toBe(19_045);
    expect(t.gst).toBe(1_718);
    // 9544 + 1718 + 9501 = 20763 → ₹208.00, round off +37
    expect(t.net).toBe(20_800);
    expect(t.roundOff).toBe(37);
    expect(t.taxable + t.gst + t.roundOff).toBe(t.net);
  });

  it('a full discount gives a zero bill', () => {
    const t = billTotals([{ qty: 3, rate: 333, gstRateBp: 500 }], 999);
    expect(t).toMatchObject({ taxable: 0, gst: 0, net: 0, roundOff: 0 });
  });

  it('line discounts first, then the bill discount spread over what is left', () => {
    const t = billTotals(
      [
        { qty: 1, rate: 10_000, gstRateBp: 0, lineDiscount: 2_000 },
        { qty: 1, rate: 10_000, gstRateBp: 1800 },
      ],
      1_800,
    );
    // bases 8000 and 10000 → bill discount 1800 splits 800 / 1000
    expect(t.lines.map((l) => l.discount)).toEqual([2_800, 1_000]);
    expect(t.lines[1]).toMatchObject({ taxable: 9_000, gst: 1_620 });
    expect(t).toMatchObject({
      gross: 20_000,
      discount: 3_800,
      taxable: 16_200,
      gst: 1_620,
      net: 17_800,
      roundOff: -20,
    });
  });

  it('refuses a line discount above its line, and a bill discount above what lines leave', () => {
    expect(() => billTotals([{ qty: 1, rate: 100, gstRateBp: 0, lineDiscount: 101 }])).toThrow(RangeError);
    expect(() => billTotals([{ qty: 1, rate: 100, gstRateBp: 0, lineDiscount: 60 }], 41)).toThrow(RangeError);
  });

  it('refuses a discount above the gross', () => {
    expect(() => billTotals([{ qty: 1, rate: 100, gstRateBp: 0 }], 101)).toThrow(RangeError);
  });

  it('round off stays within -49..+50 paise', () => {
    for (const rate of [1, 49, 50, 51, 99, 149, 150, 12_345]) {
      const t = billTotals([{ qty: 1, rate, gstRateBp: 0 }]);
      expect(t.roundOff).toBeGreaterThanOrEqual(-49);
      expect(t.roundOff).toBeLessThanOrEqual(50);
    }
  });
});

describe('discount limits', () => {
  it('discountBp rounds up, never in the user favour', () => {
    expect(discountBp(1_000, 10_000)).toBe(1000);
    expect(discountBp(1_001, 10_000)).toBe(1001);
    expect(discountBp(1, 300)).toBe(34);
    expect(discountBp(0, 0)).toBe(0);
  });
  it('the best of the user roles; ADMIN has none; unknown roles 0', () => {
    const limits = { CASHIER: 0, BILLING_EXECUTIVE: 1000, ACCOUNTS: 2000 };
    expect(discountLimitFor(['CASHIER'], limits)).toBe(0);
    expect(discountLimitFor(['CASHIER', 'ACCOUNTS'], limits)).toBe(2000);
    expect(discountLimitFor(['NURSE'], limits)).toBe(0);
    expect(discountLimitFor(['ADMIN'], limits)).toBe(10_000);
  });
});

describe('shift expected amounts', () => {
  it('opening cash + payments - refunds per mode', () => {
    const e = shiftExpected(
      50_000,
      [
        { mode: 'CASH', amount: 30_000 },
        { mode: 'UPI', amount: 20_000 },
        { mode: 'CASH', amount: 10_000 },
        { mode: 'CARD', amount: 5_000 },
      ],
      [{ mode: 'CASH', amount: 4_000 }],
    );
    expect(e).toEqual({ CASH: 86_000, UPI: 20_000, CARD: 5_000, CHEQUE: 0 });
    expect(shiftDifference(e, { ...e })).toEqual({ total: 0, anyMode: false });
    expect(shiftDifference(e, { ...e, CASH: 85_900 })).toEqual({ total: -100, anyMode: true });
    // short in one mode, over in another: total 0 but still a difference
    expect(shiftDifference(e, { ...e, CASH: 85_900, UPI: 20_100 })).toEqual({ total: 0, anyMode: true });
  });
});

describe('pharmacy bills: MRP includes GST', () => {
  it('works GST back out of the amount, half up, and the two always add up', () => {
    expect(inclusiveSplit(11_200, 1200)).toEqual({ taxable: 10_000, gst: 1_200 }); // ₹112 at 12 %
    expect(inclusiveSplit(10_500, 500)).toEqual({ taxable: 10_000, gst: 500 });
    expect(inclusiveSplit(9_999, 0)).toEqual({ taxable: 9_999, gst: 0 });
    // ₹1 at 12 %: 100 x 10000 / 11200 = 89.29 → 89, GST 11
    expect(inclusiveSplit(100, 1200)).toEqual({ taxable: 89, gst: 11 });
    // ₹1.05 at 5 %: exactly 100 + 5
    expect(inclusiveSplit(105, 500)).toEqual({ taxable: 100, gst: 5 });
    for (const amount of [1, 7, 333, 12_345, 99_999]) {
      for (const bp of [0, 500, 1200, 1800]) {
        const s = inclusiveSplit(amount, bp);
        expect(s.taxable + s.gst).toBe(amount);
        expect(s.gst).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it('bill totals: amount = qty x rate per line, GST inside, net rounded to the rupee', () => {
    const t = inclusiveBillTotals([
      { qty: 10, rate: 245, gstRateBp: 1200 }, // 10 tablets at ₹2.45 = ₹24.50
      { qty: 1, rate: 8_990, gstRateBp: 500 }, // one syrup ₹89.90
    ]);
    expect(t.lines.map((l) => l.amount)).toEqual([2_450, 8_990]);
    expect(t.lines[0]).toEqual({ gross: 2_450, discount: 0, taxable: 2_188, gst: 262, amount: 2_450 });
    expect(t.lines[1]).toEqual({ gross: 8_990, discount: 0, taxable: 8_562, gst: 428, amount: 8_990 });
    expect(t.gross).toBe(11_440);
    expect(t.taxable + t.gst).toBe(11_440);
    expect(t.net).toBe(11_400); // ₹114.40 → ₹114
    expect(t.roundOff).toBe(-40);
  });

  it('return credit: running total, so small returns add up to exactly the line amount', () => {
    expect(returnCredit(1_000, 3, 0, 1)).toBe(333);
    expect(returnCredit(1_000, 3, 1, 1)).toBe(334); // 667 - 333
    expect(returnCredit(1_000, 3, 2, 1)).toBe(333); // 1000 - 667
    expect(returnCredit(1_000, 3, 0, 3)).toBe(1_000);
    expect(() => returnCredit(1_000, 3, 2, 2)).toThrow(RangeError);
    expect(() => returnCredit(1_000, 3, 0, 0)).toThrow(RangeError);
  });
});
