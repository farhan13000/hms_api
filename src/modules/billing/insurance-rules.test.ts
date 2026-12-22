import { describe, expect, it } from 'vitest';
import {
  afterRemittance,
  ageBucket,
  claimAllows,
  estimateSplit,
  insuranceSplit,
  missingDocs,
  needsEnhancement,
  outstandingOf,
  preauthNext,
  remittanceError,
  schemeSplit,
  type SplitLine,
  type SplitPolicy,
} from './insurance-rules.js';

const RULES = {
  associatedSources: ['IPD_DAILY', 'IPD_VISIT', 'IP_MANUAL'],
  capExemptCategories: ['ICU', 'HDU', 'NICU'],
};
const POLICY: SplitPolicy = { roomRentCap: 500_000, proportionate: true, copayBp: 0, sumInsured: null };
const room = (amount: number, category = 'PRIVATE'): SplitLine => ({
  amount,
  sourceModule: 'IPD_DAILY',
  kind: 'ROOM',
  category,
  excluded: false,
});
const other = (amount: number, sourceModule: string, category: string | null = null): SplitLine => ({
  amount,
  sourceModule,
  kind: 'OTHER',
  category,
  excluded: false,
});

describe('insuranceSplit (room rent cap)', () => {
  it('the spec example: cap ₹5,000, room ₹8,000 → 62.5 % of the associated charges; medicines are not cut', () => {
    const s = insuranceSplit(
      [room(800_000), room(800_000), other(1_000_000, 'IPD_VISIT'), other(300_000, 'PHARMACY_IP')],
      POLICY,
      RULES,
    );
    expect(s.total).toBe(2_900_000);
    expect(s.ratioBp).toBe(6_250);
    expect(s.roomDifference).toBe(600_000); // 2 days × ₹3,000
    expect(s.proportionateDeduction).toBe(375_000); // visits ₹10,000 → payer ₹6,250
    expect(s.payer).toBe(2_900_000 - 600_000 - 375_000);
    expect(s.patient).toBe(975_000);
    expect(s.payer + s.patient).toBe(s.total);
  });

  it('a room within the cap cuts nothing; without a cap nothing is cut', () => {
    const lines = [room(400_000), other(200_000, 'IPD_VISIT')];
    expect(insuranceSplit(lines, POLICY, RULES)).toMatchObject({
      ratioBp: 10_000,
      roomDifference: 0,
      payer: 600_000,
    });
    const noCap = insuranceSplit(
      [room(900_000), other(100_000, 'IPD_VISIT')],
      { ...POLICY, roomRentCap: null },
      RULES,
    );
    expect(noCap).toMatchObject({ roomDifference: 0, proportionateDeduction: 0, payer: 1_000_000 });
  });

  it('ICU days are not capped and their charges are not cut', () => {
    const s = insuranceSplit([room(1_500_000, 'ICU'), other(200_000, 'IPD_DAILY', 'ICU')], POLICY, RULES);
    expect(s).toMatchObject({ roomDifference: 0, ratioBp: 10_000, payer: 1_700_000 });
  });

  it('without proportionate deduction only the room difference is the patient’s', () => {
    const s = insuranceSplit(
      [room(800_000), other(1_000_000, 'IPD_VISIT')],
      { ...POLICY, proportionate: false },
      RULES,
    );
    expect(s).toMatchObject({ roomDifference: 300_000, proportionateDeduction: 0, payer: 1_500_000 });
  });

  it('exclusions, co-pay, then the sum insured / approval limit', () => {
    const lines = [
      room(400_000),
      other(600_000, 'IP_MANUAL'),
      { ...other(100_000, 'IP_MANUAL'), excluded: true },
    ];
    const s = insuranceSplit(lines, { ...POLICY, copayBp: 1_000 }, RULES);
    expect(s.excluded).toBe(100_000);
    expect(s.copay).toBe(100_000); // 10 % of ₹10,000
    expect(s.payer).toBe(900_000);
    const capped = insuranceSplit(lines, { ...POLICY, copayBp: 1_000, sumInsured: 800_000 }, RULES, 700_000);
    expect(capped).toMatchObject({
      admissible: 900_000,
      overLimit: 200_000,
      payer: 700_000,
      patient: 400_000,
    });
  });

  it('rounds in whole paise: the payer never gets a fraction more', () => {
    const s = insuranceSplit(
      [room(300_001), other(333, 'IPD_VISIT')],
      { ...POLICY, roomRentCap: 100_000, copayBp: 333 },
      RULES,
    );
    expect(Number.isInteger(s.payer) && Number.isInteger(s.copay)).toBe(true);
    expect(s.payer + s.patient).toBe(s.total);
  });

  it('PM-JAY: the scheme pays the package, the hospital carries the extras, the patient pays nothing', () => {
    expect(schemeSplit(4_500_000, 4_000_000)).toEqual({ payer: 4_000_000, absorbed: 500_000, patient: 0 });
    expect(schemeSplit(3_000_000, 4_000_000)).toEqual({ payer: 3_000_000, absorbed: 0, patient: 0 });
  });

  it('the admission estimate shows the patient share of a room above the cap (BR-12)', () => {
    const e = estimateSplit(
      { roomRatePerDay: 800_000, days: 3, category: 'PRIVATE', associated: 600_000, other: 1_000_000 },
      POLICY,
      RULES,
    );
    expect(e.roomDifference).toBe(900_000);
    expect(e.proportionateDeduction).toBe(225_000);
    expect(e.patient).toBe(1_125_000);
  });

  it('warns at 85 % of the approved amount (BR-13)', () => {
    expect(needsEnhancement(84_999, 100_000, 8_500)).toBe(false);
    expect(needsEnhancement(85_000, 100_000, 8_500)).toBe(true);
    expect(needsEnhancement(1, 0, 8_500)).toBe(false);
  });
});

describe('pre-authorisation steps', () => {
  it('follows draft → sent → approved → enhancement → approved → final → final approved', () => {
    expect(preauthNext('DRAFT', 'submit')).toBe('SENT');
    expect(preauthNext('SENT', 'approve')).toBe('APPROVED');
    expect(preauthNext('APPROVED', 'enhance')).toBe('ENHANCEMENT_SENT');
    expect(preauthNext('ENHANCEMENT_SENT', 'approve')).toBe('APPROVED');
    expect(preauthNext('APPROVED', 'final')).toBe('FINAL_SENT');
    expect(preauthNext('FINAL_SENT', 'approve')).toBe('FINAL_APPROVED');
  });

  it('a query goes back to the request it came on', () => {
    expect(preauthNext('ENHANCEMENT_SENT', 'query')).toBe('QUERY');
    expect(preauthNext('QUERY', 'reply', 'ENHANCEMENT_SENT')).toBe('ENHANCEMENT_SENT');
    expect(preauthNext('QUERY', 'reply', null)).toBeNull();
  });

  it('refuses steps out of order', () => {
    expect(preauthNext('DRAFT', 'approve')).toBeNull();
    expect(preauthNext('APPROVED', 'submit')).toBeNull();
    expect(preauthNext('FINAL_APPROVED', 'enhance')).toBeNull();
    expect(preauthNext('REJECTED', 'reply', 'SENT')).toBeNull();
    expect(preauthNext('FINAL_APPROVED', 'cancel')).toBeNull();
  });

  it('lists the documents still missing', () => {
    expect(missingDocs(['ID_PROOF', 'POLICY_CARD', 'PRESCRIPTION'], ['POLICY_CARD'])).toEqual([
      'ID_PROOF',
      'PRESCRIPTION',
    ]);
  });
});

describe('claims and settlement', () => {
  const claim = { expected: 1_000_000, settled: 0, writtenOff: 0, recovered: 0 };

  it('checks the remittance adds up and never pays more than owed', () => {
    expect(
      remittanceError(claim, {
        gross: 900_000,
        tds: 90_000,
        net: 810_000,
        deductions: [{ amount: 100_000 }],
      }),
    ).toBeNull();
    expect(remittanceError(claim, { gross: 900_000, tds: 90_000, net: 800_000, deductions: [] })).toBe(
      'SETTLEMENT_MISMATCH',
    );
    expect(remittanceError(claim, { gross: 1_000_001, tds: 0, net: 1_000_001, deductions: [] })).toBe(
      'SETTLEMENT_EXCEEDS_CLAIM',
    );
    expect(
      remittanceError(claim, { gross: 900_000, tds: 0, net: 900_000, deductions: [{ amount: 100_001 }] }),
    ).toBe('SETTLEMENT_MISMATCH');
  });

  it('settled in full → SETTLED; the payer’s last word with money left → SHORT_PAID; a part payment waits', () => {
    expect(afterRemittance({ ...claim, settled: 1_000_000 }, 'SUBMITTED', false)).toBe('SETTLED');
    expect(afterRemittance({ ...claim, settled: 900_000 }, 'SUBMITTED', true)).toBe('SHORT_PAID');
    expect(afterRemittance({ ...claim, settled: 400_000 }, 'SUBMITTED', false)).toBe('SUBMITTED');
    // short payment written off / recovered: the claim reconciles to zero
    expect(outstandingOf({ ...claim, settled: 900_000, writtenOff: 60_000, recovered: 40_000 })).toBe(0);
  });

  it('allows each claim step only from the right status', () => {
    expect(claimAllows('DRAFT', 'submit')).toBe(true);
    expect(claimAllows('SUBMITTED', 'appeal')).toBe(false);
    expect(claimAllows('SHORT_PAID', 'appeal')).toBe(true);
    expect(claimAllows('SETTLED', 'settle')).toBe(false);
    expect(claimAllows('REJECTED', 'resolve')).toBe(true);
  });

  it('ages money owed in 30-day buckets', () => {
    expect(ageBucket('2027-01-01', '2027-01-31')).toBe('0-30');
    expect(ageBucket('2027-01-01', '2027-02-01')).toBe('31-60');
    expect(ageBucket('2027-01-01', '2027-03-31')).toBe('61-90');
    expect(ageBucket('2027-01-01', '2027-04-02')).toBe('90+');
  });
});
