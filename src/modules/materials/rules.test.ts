import { describe, expect, it } from 'vitest';
import {
  approverLevel,
  checkApproval,
  dueDate,
  l1Vendor,
  matchLine,
  overallMatch,
  poBlockers,
  reorderSuggestion,
  requiredLevel,
  shelfLife,
  sourcingRoute,
  vendorProblems,
  type ApprovalMatrix,
} from './rules.js';

const L = 1_00_000_00; // ₹1 lakh in paise
const matrix: ApprovalMatrix = {
  bands: [
    { upTo: L, level: 1, label: 'Purchase Manager' },
    { upTo: 10 * L, level: 2, label: 'Materials Manager' },
    { upTo: 50 * L, level: 3, label: 'CFO' },
    { upTo: null, level: 4, label: 'CEO' },
  ],
  categoryMinLevel: { EQUIPMENT: 2 },
};

describe('approval matrix routing', () => {
  it('picks the band by value, inclusive of the upper limit', () => {
    expect(requiredLevel(L, [], matrix)).toEqual({ level: 1, label: 'Purchase Manager' });
    expect(requiredLevel(L + 1, [], matrix).level).toBe(2);
    expect(requiredLevel(10 * L, [], matrix).level).toBe(2);
    expect(requiredLevel(49 * L, [], matrix)).toEqual({ level: 3, label: 'CFO' });
    expect(requiredLevel(500 * L, [], matrix)).toEqual({ level: 4, label: 'CEO' });
  });
  it('raises the level to the category minimum (capital equipment)', () => {
    expect(requiredLevel(5_000_00, ['SURGICAL', 'EQUIPMENT'], matrix)).toEqual({
      level: 2,
      label: 'Materials Manager',
    });
    expect(requiredLevel(20 * L, ['EQUIPMENT'], matrix).level).toBe(3);
  });
  it('the approver level is the highest permission held', () => {
    expect(approverLevel([false, false, false, false])).toBe(0);
    expect(approverLevel([true, false, false, false])).toBe(1);
    expect(approverLevel([false, true, true, false])).toBe(3);
  });
  it('maker-checker first, then the limit', () => {
    const base = { requesterId: 'a', approverId: 'b', requiredLevel: 2 };
    expect(checkApproval({ ...base, approverLevel: 2 })).toBe('OK');
    expect(checkApproval({ ...base, approverLevel: 1 })).toBe('LIMIT');
    expect(checkApproval({ ...base, approverId: 'a', approverLevel: 4 })).toBe('SELF');
  });
});

describe('sourcing route', () => {
  const limits = { singleQuoteMax: 25_000_00, rfqMax: 10 * L, minQuotes: 3 };
  it('contract first, then by value', () => {
    expect(sourcingRoute({ hasContract: true, value: 99 * L, isCapital: false }, limits)).toBe('CONTRACT');
    expect(sourcingRoute({ hasContract: false, value: 25_000_00, isCapital: false }, limits)).toBe(
      'SINGLE_QUOTE',
    );
    expect(sourcingRoute({ hasContract: false, value: 25_000_01, isCapital: false }, limits)).toBe('RFQ');
    expect(sourcingRoute({ hasContract: false, value: 10 * L + 1, isCapital: false }, limits)).toBe('TENDER');
    expect(sourcingRoute({ hasContract: false, value: 2 * L, isCapital: true }, limits)).toBe('TENDER');
  });
});

describe('L1 among technically qualified quotes', () => {
  const t = (s: number) => new Date(1_800_000_000_000 + s);
  it('skips failed and pending quotes; ties go to the earlier quote', () => {
    expect(
      l1Vendor([
        { vendorId: 'C', total: 100, technical: 'FAIL', submittedAt: t(1) },
        { vendorId: 'B', total: 200, technical: 'PASS', submittedAt: t(3) },
        { vendorId: 'A', total: 200, technical: 'PASS', submittedAt: t(2) },
        { vendorId: 'D', total: 150, technical: 'PENDING', submittedAt: t(1) },
      ]),
    ).toBe('A');
    expect(l1Vendor([{ vendorId: 'C', total: 1, technical: 'FAIL', submittedAt: t(1) }])).toBeNull();
  });
});

describe('vendor compliance', () => {
  const ok = {
    gstin: '27AAAPL1234C1ZV',
    gstStatus: 'ACTIVE' as const,
    pan: 'AAAPL1234C',
    bankVerified: true,
    licences: [{ kind: 'Drug licence', number: 'DL-1', validTo: '2027-03-31' }],
  };
  it('a complete, active vendor has no problems', () => {
    expect(vendorProblems(ok, '2026-12-25')).toEqual([]);
    expect(poBlockers({ ...ok, status: 'ACTIVE' }, '2026-12-25')).toEqual([]);
  });
  it('lists a cancelled GSTIN, missing PAN, unverified bank and expired licence', () => {
    expect(
      vendorProblems({ ...ok, gstStatus: 'CANCELLED', pan: null, bankVerified: false }, '2027-04-01'),
    ).toEqual([
      'GSTIN cancelled on the GST portal',
      'No PAN',
      'Bank account not verified',
      'Drug licence DL-1 expired on 2027-03-31',
    ]);
    expect(poBlockers({ ...ok, status: 'BLOCKED' }, '2026-12-25')).toEqual(['Vendor is blocked']);
  });
});

describe('GRN shelf life', () => {
  it('uses the hospital minimum in months without a manufacture date', () => {
    expect(shelfLife({ expiry: '2027-06-20', receivedOn: '2026-12-25', minMonths: 6 })).toEqual({
      ok: false,
      remainingDays: 177,
      neededDays: 180,
    });
    expect(shelfLife({ expiry: '2027-07-01', receivedOn: '2026-12-25', minMonths: 6 }).ok).toBe(true);
  });
  it('uses the item % of the whole life when the manufacture date is given', () => {
    // 2 years of life, 75% = 548 days needed; 500 left
    const r = shelfLife({
      expiry: '2028-01-01',
      mfgDate: '2026-01-01',
      receivedOn: '2026-08-19',
      minPct: 75,
      minMonths: 6,
    });
    expect(r).toEqual({ ok: false, remainingDays: 500, neededDays: 548 });
  });
});

describe('3-way match', () => {
  const tol = { ratePctBp: 50, rateCapPaise: 10_000 };
  const po = { rate: 42_00, gstRateBp: 1200, receivedQty: 100, invoicedQty: 0 };
  it('matches within the tolerance', () => {
    expect(matchLine({ qty: 100, rate: 42_00, gstRateBp: 1200 }, po, tol).result).toBe('MATCHED');
    // +21 paise a unit is 0.5%; 100 units = ₹21 on the line, under ₹100
    expect(matchLine({ qty: 100, rate: 42_21, gstRateBp: 1200 }, po, tol).result).toBe('MATCHED');
  });
  it('rate +7% is a RATE_DIFF (TC-14)', () => {
    expect(matchLine({ qty: 100, rate: 45_00, gstRateBp: 1200 }, po, tol).result).toBe('RATE_DIFF');
  });
  it('the line cap catches a small per-unit difference on a big quantity', () => {
    const big = { rate: 10_000_00, gstRateBp: 1200, receivedQty: 1000, invoicedQty: 0 };
    // ₹1 a unit is 0.01%, but on 1000 units it is ₹1000 > ₹100
    expect(matchLine({ qty: 1000, rate: 10_001_00, gstRateBp: 1200 }, big, tol).result).toBe('RATE_DIFF');
  });
  it('quantity above what was received and not yet invoiced; nothing received at all', () => {
    expect(matchLine({ qty: 61, rate: 42_00, gstRateBp: 1200 }, { ...po, invoicedQty: 40 }, tol)).toEqual({
      result: 'QTY_DIFF',
      detail: 'Billed 61, received and not yet invoiced 60',
    });
    expect(matchLine({ qty: 1, rate: 42_00, gstRateBp: 1200 }, { ...po, receivedQty: 0 }, tol).result).toBe(
      'NO_GRN',
    );
  });
  it('tax exact', () => {
    expect(matchLine({ qty: 10, rate: 42_00, gstRateBp: 1800 }, po, tol).result).toBe('TAX_DIFF');
  });
  it('the invoice takes its worst line', () => {
    expect(overallMatch(['MATCHED', 'TAX_DIFF', 'RATE_DIFF'])).toBe('RATE_DIFF');
    expect(overallMatch(['MATCHED', 'MATCHED'])).toBe('MATCHED');
  });
});

describe('payment due date', () => {
  const msme = { maxWithAgreement: 45, withoutAgreement: 15 };
  const base = { invoiceDate: '2026-11-17', lastGrnOn: '2026-11-15', paymentTermsDays: 60 };
  it('MSME: agreed days capped at 45, from acceptance (TC-16)', () => {
    expect(dueDate({ ...base, isMsme: true, agreementDays: 60 }, msme)).toBe('2027-01-01');
    expect(dueDate({ ...base, isMsme: true, agreementDays: 30 }, msme)).toBe('2026-12-17');
    expect(dueDate({ ...base, isMsme: true, agreementDays: null }, msme)).toBe('2026-12-02');
    // goods accepted after the invoice: count from the GRN
    expect(dueDate({ ...base, lastGrnOn: '2026-11-20', isMsme: true, agreementDays: null }, msme)).toBe(
      '2026-12-05',
    );
  });
  it('others: PO terms from the invoice date', () => {
    expect(dueDate({ ...base, isMsme: false, agreementDays: null }, msme)).toBe('2027-01-16');
  });
});

describe('reorder suggestion', () => {
  const s = { onHand: 1000, onOrder: 500, reorderLevel: 4000, maxLevel: 12000, safetyStock: 1500, ved: 'V' };
  it('orders up to the max level from the position (on hand + on order)', () => {
    expect(reorderSuggestion(s)).toEqual({ qty: 10_500, urgent: true });
    expect(reorderSuggestion({ ...s, ved: 'E' })).toEqual({ qty: 10_500, urgent: false });
    expect(reorderSuggestion({ ...s, maxLevel: 0 })).toEqual({ qty: 6_500, urgent: true });
  });
  it('nothing when the position covers the reorder level, or no level is set', () => {
    expect(reorderSuggestion({ ...s, onOrder: 3000 })).toBeNull();
    expect(reorderSuggestion({ ...s, reorderLevel: 0 })).toBeNull();
  });
});
