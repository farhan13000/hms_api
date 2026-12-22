import { describe, expect, it } from 'vitest';
import { istInstant } from '../../lib/time.js';
import {
  allocateDeposits,
  chargeDays,
  DAILY_SOURCE,
  depositsLeft,
  PACKAGE_SOURCE,
  packageCoverage,
  patientPays,
  refundFromDeposits,
  roomRentGstBp,
  serviceDateOf,
  stayEnd,
  tariffRate,
  withinCredit,
  type ChargeFacts,
  type TariffRow,
} from './ip-rules.js';

/** An instant in IST: day "2027-01-04", "14:30". */
const at = (day: string, hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return istInstant(day, h! * 60 + m!);
};

describe('chargeDays (midnight census)', () => {
  const general = (from: Date, to: Date | null = null) => ({ category: 'GENERAL', fromAt: from, toAt: to });

  it('charges a running stay up to yesterday; today is charged after midnight', () => {
    const stay = {
      admittedAt: at('2027-01-04', '22:00'),
      dischargedAt: null,
      segments: [general(at('2027-01-04', '22:00'))],
    };
    expect(chargeDays(stay, at('2027-01-04', '23:00'), false)).toEqual([]);
    expect(chargeDays(stay, at('2027-01-05', '00:10'), false)).toEqual([
      { date: '2027-01-04', category: 'GENERAL' },
    ]);
    expect(chargeDays(stay, at('2027-01-07', '09:00'), false).map((d) => d.date)).toEqual([
      '2027-01-04',
      '2027-01-05',
      '2027-01-06',
    ]);
  });

  it('a repeat run gives the same days, so nothing is charged twice', () => {
    const stay = {
      admittedAt: at('2027-01-04', '10:00'),
      dischargedAt: null,
      segments: [general(at('2027-01-04', '10:00'))],
    };
    const now = at('2027-01-06', '08:00');
    expect(chargeDays(stay, now, false)).toEqual(chargeDays(stay, now, false));
  });

  it('the discharge day is charged only when the setting says so; a same-day stay is one day', () => {
    const stay = {
      admittedAt: at('2027-01-04', '10:00'),
      dischargedAt: at('2027-01-06', '11:00'),
      segments: [general(at('2027-01-04', '10:00'), at('2027-01-06', '11:00'))],
    };
    expect(chargeDays(stay, at('2027-01-09', '08:00'), false).map((d) => d.date)).toEqual([
      '2027-01-04',
      '2027-01-05',
    ]);
    expect(chargeDays(stay, at('2027-01-09', '08:00'), true).map((d) => d.date)).toEqual([
      '2027-01-04',
      '2027-01-05',
      '2027-01-06',
    ]);
    const daycare = {
      admittedAt: at('2027-01-04', '08:00'),
      dischargedAt: at('2027-01-04', '17:00'),
      segments: [general(at('2027-01-04', '08:00'), at('2027-01-04', '17:00'))],
    };
    expect(chargeDays(daycare, at('2027-01-05', '08:00'), false)).toEqual([
      { date: '2027-01-04', category: 'GENERAL' },
    ]);
    expect(chargeDays(daycare, at('2027-01-05', '08:00'), true)).toEqual([
      { date: '2027-01-04', category: 'GENERAL' },
    ]);
  });

  it('takes the bed held at the end of each day: moved to the ICU in the evening pays ICU that day', () => {
    const moved = at('2027-01-05', '19:00');
    const stay = {
      admittedAt: at('2027-01-04', '10:00'),
      dischargedAt: null,
      segments: [general(at('2027-01-04', '10:00'), moved), { category: 'ICU', fromAt: moved, toAt: null }],
    };
    expect(chargeDays(stay, at('2027-01-07', '08:00'), false)).toEqual([
      { date: '2027-01-04', category: 'GENERAL' },
      { date: '2027-01-05', category: 'ICU' },
      { date: '2027-01-06', category: 'ICU' },
    ]);
  });

  it('the discharge day takes the last bed', () => {
    const out = at('2027-01-05', '10:00');
    const stay = {
      admittedAt: at('2027-01-04', '10:00'),
      dischargedAt: out,
      segments: [{ category: 'PRIVATE', fromAt: at('2027-01-04', '10:00'), toAt: out }],
    };
    expect(chargeDays(stay, at('2027-01-06', '08:00'), true)).toEqual([
      { date: '2027-01-04', category: 'PRIVATE' },
      { date: '2027-01-05', category: 'PRIVATE' },
    ]);
  });
});

describe('room rent GST', () => {
  it('5 % only above ₹5,000 a day and never for ICU / HDU / NICU', () => {
    expect(roomRentGstBp('PRIVATE', 500_000, 500_000, 500)).toBe(0);
    expect(roomRentGstBp('PRIVATE', 500_001, 500_000, 500)).toBe(500);
    expect(roomRentGstBp('ICU', 900_000, 500_000, 500)).toBe(0);
    expect(roomRentGstBp('NICU', 900_000, 500_000, 500)).toBe(0);
  });
});

describe('tariffRate', () => {
  const row = (over: Partial<TariffRow>): TariffRow => ({
    serviceId: 'bed',
    bedCategory: null,
    corporateId: null,
    insurancePayerId: null,
    rate: 100,
    effectiveFrom: '2027-01-01',
    effectiveTo: null,
    isActive: true,
    ...over,
  });
  const rows = [
    row({ rate: 100 }),
    row({ bedCategory: 'PRIVATE', rate: 300 }),
    row({ corporateId: 'acme', rate: 90 }),
    row({ bedCategory: 'PRIVATE', corporateId: 'acme', rate: 250 }),
  ];
  const q = { serviceId: 'bed', category: 'PRIVATE', corporateId: null, date: '2027-02-01' };

  it('the most specific row wins: category + company, company, category, any', () => {
    expect(tariffRate(rows, { ...q, corporateId: 'acme' })).toBe(250);
    expect(tariffRate(rows, { ...q, category: 'GENERAL', corporateId: 'acme' })).toBe(90);
    expect(tariffRate(rows, q)).toBe(300);
    expect(tariffRate(rows, { ...q, category: 'GENERAL' })).toBe(100);
  });

  it('an insurer / scheme rate applies only to stays with that payer, like a company rate (A15)', () => {
    const withPayer = [...rows, row({ bedCategory: 'PRIVATE', insurancePayerId: 'star', rate: 200 })];
    expect(tariffRate(withPayer, { ...q, insurancePayerId: 'star' })).toBe(200);
    expect(tariffRate(withPayer, { ...q, insurancePayerId: 'other' })).toBe(300);
    expect(tariffRate(withPayer, q)).toBe(300);
  });

  it('honours the dates and the active flag; nothing applies: null (rate-list price)', () => {
    const dated = [
      row({ rate: 100, effectiveTo: '2027-03-31' }),
      row({ rate: 120, effectiveFrom: '2027-04-01' }),
      row({ rate: 999, effectiveFrom: '2027-01-01', isActive: false }),
    ];
    expect(tariffRate(dated, { ...q, category: null, date: '2027-03-31' })).toBe(100);
    expect(tariffRate(dated, { ...q, category: null, date: '2027-04-01' })).toBe(120);
    expect(tariffRate([], q)).toBeNull();
    expect(tariffRate(rows, { ...q, serviceId: 'nursing' })).toBeNull();
    expect(tariffRate(rows, { ...q, date: '2026-12-31' })).toBeNull();
  });

  it('on a tie the newest row wins', () => {
    const two = [row({ rate: 100 }), row({ rate: 110, effectiveFrom: '2027-01-15' })];
    expect(tariffRate(two, { ...q, category: null })).toBe(110);
  });
});

describe('packageCoverage', () => {
  let seq = 0;
  const charge = (over: Partial<ChargeFacts>): ChargeFacts => ({
    id: `c${++seq}`,
    serviceId: null,
    categoryId: null,
    sourceModule: 'IP_MANUAL',
    qty: 1,
    rate: 1000,
    ...over,
  });

  it('no package: everything is an extra; the package charge itself is always billed', () => {
    const c = [charge({}), charge({ sourceModule: PACKAGE_SOURCE, rate: 50_000 })];
    expect([...packageCoverage(c, null).values()]).toEqual([
      { included: 0, extra: 1 },
      { included: 0, extra: 1 },
    ]);
    const pkg = {
      stayDays: 3,
      inclusions: [{ kind: 'SOURCE' as const, ref: PACKAGE_SOURCE }],
      exclusions: [],
    };
    expect(packageCoverage([c[1]!], pkg).get(c[1]!.id)).toEqual({ included: 0, extra: 1 });
  });

  it('covers what an inclusion names; an exclusion wins over an inclusion', () => {
    const lab = charge({ categoryId: 'lab' });
    const implant = charge({ categoryId: 'lab', serviceId: 'implant' });
    const other = charge({ categoryId: 'radiology' });
    const pkg = {
      stayDays: 3,
      inclusions: [{ kind: 'CATEGORY' as const, ref: 'lab' }],
      exclusions: [{ kind: 'SERVICE' as const, ref: 'implant' }],
    };
    const cov = packageCoverage([lab, implant, other], pkg);
    expect(cov.get(lab.id)).toEqual({ included: 1, extra: 0 });
    expect(cov.get(implant.id)).toEqual({ included: 0, extra: 1 });
    expect(cov.get(other.id)).toEqual({ included: 0, extra: 1 });
  });

  it('a qty limit counts units across charges, oldest first; the rest is an extra', () => {
    const a = charge({ sourceModule: 'PHARMACY_IP', qty: 6 });
    const b = charge({ sourceModule: 'PHARMACY_IP', qty: 6 });
    const pkg = {
      stayDays: 3,
      inclusions: [{ kind: 'SOURCE' as const, ref: 'PHARMACY_IP', qty: 10 }],
      exclusions: [],
    };
    const cov = packageCoverage([a, b], pkg);
    expect(cov.get(a.id)).toEqual({ included: 6, extra: 0 });
    expect(cov.get(b.id)).toEqual({ included: 4, extra: 2 });
  });

  it('an amount limit takes whole units only', () => {
    const a = charge({ sourceModule: 'PHARMACY_IP', qty: 3, rate: 400 });
    const b = charge({ sourceModule: 'PHARMACY_IP', qty: 3, rate: 400 });
    const pkg = {
      stayDays: 3,
      inclusions: [{ kind: 'SOURCE' as const, ref: 'PHARMACY_IP', amount: 2000 }],
      exclusions: [],
    };
    const cov = packageCoverage([a, b], pkg);
    expect(cov.get(a.id)).toEqual({ included: 3, extra: 0 }); // 1200 used, 800 left
    expect(cov.get(b.id)).toEqual({ included: 2, extra: 1 }); // 2 x 400 = 800 fits, the third unit does not
  });

  it('bed and nursing days past the stay days are extras, counted per service', () => {
    const days = [1, 2, 3, 4].flatMap(() => [
      charge({ sourceModule: DAILY_SOURCE, serviceId: 'bed' }),
      charge({ sourceModule: DAILY_SOURCE, serviceId: 'nursing' }),
    ]);
    const pkg = { stayDays: 3, inclusions: [{ kind: 'SOURCE' as const, ref: DAILY_SOURCE }], exclusions: [] };
    const cov = packageCoverage(days, pkg);
    expect(days.map((d) => cov.get(d.id)!.included)).toEqual([1, 1, 1, 1, 1, 1, 0, 0]);
  });

  it('package math: bill = package price + extras', () => {
    const pkgCharge = charge({ sourceModule: PACKAGE_SOURCE, rate: 30_000 });
    const covered = charge({ categoryId: 'lab', rate: 2_000, qty: 2 });
    const extra = charge({ categoryId: 'radiology', rate: 5_000 });
    const pkg = { stayDays: 2, inclusions: [{ kind: 'CATEGORY' as const, ref: 'lab' }], exclusions: [] };
    const all = [pkgCharge, covered, extra];
    const cov = packageCoverage(all, pkg);
    const billed = all.reduce((a, c) => a + cov.get(c.id)!.extra * c.rate, 0);
    expect(billed).toBe(30_000 + 5_000);
  });
});

describe('company exclusions', () => {
  it('the patient pays what the company excludes', () => {
    const c = (id: string, categoryId: string | null, sourceModule = 'IP_MANUAL'): ChargeFacts => ({
      id,
      serviceId: null,
      categoryId,
      sourceModule,
      qty: 1,
      rate: 100,
    });
    const set = patientPays(
      [c('a', 'consumables'), c('b', 'lab'), c('c', null, 'PHARMACY_IP')],
      [{ kind: 'CATEGORY', ref: 'consumables' }],
    );
    expect([...set]).toEqual(['a']);
  });
});

describe('deposits', () => {
  const ds = [
    { paymentId: 'd1', amount: 10_000, adjusted: 0, refunded: 0 },
    { paymentId: 'd2', amount: 5_000, adjusted: 0, refunded: 0 },
  ];

  it('set against the bill oldest first, never more than due', () => {
    expect(allocateDeposits(ds, 12_000)).toEqual([
      { paymentId: 'd1', amount: 10_000 },
      { paymentId: 'd2', amount: 2_000 },
    ]);
    expect(allocateDeposits(ds, 4_000)).toEqual([{ paymentId: 'd1', amount: 4_000 }]);
    expect(allocateDeposits(ds, 0)).toEqual([]);
  });

  it('a refund never exceeds what is left (deposits - adjusted - refunds asked or paid); newest first', () => {
    const used = [
      { paymentId: 'd1', amount: 10_000, adjusted: 10_000, refunded: 0 },
      { paymentId: 'd2', amount: 5_000, adjusted: 2_000, refunded: 1_000 },
    ];
    expect(depositsLeft(used)).toBe(2_000);
    expect(refundFromDeposits(used, 2_001)).toBeNull();
    expect(refundFromDeposits(used, 2_000)).toEqual([{ paymentId: 'd2', amount: 2_000 }]);
    expect(refundFromDeposits(ds, 7_000)).toEqual([
      { paymentId: 'd2', amount: 5_000 },
      { paymentId: 'd1', amount: 2_000 },
    ]);
  });
});

describe('credit limit', () => {
  it('0 = no limit; otherwise outstanding + bill must fit', () => {
    expect(withinCredit(0, 9_999_999, 1)).toBe(true);
    expect(withinCredit(100_000, 60_000, 40_000)).toBe(true);
    expect(withinCredit(100_000, 60_000, 40_001)).toBe(false);
  });
});

describe('serviceDateOf', () => {
  const late = istInstant('2027-01-05', 630); // posted by a catch-up at 10:30 IST on 5 Jan
  it('a daily charge belongs to its census day, not to the day it was posted', () => {
    expect(
      serviceDateOf({ sourceModule: DAILY_SOURCE, sourceRef: 'adm-1:2027-01-02:IP-BED', createdAt: late }),
    ).toBe('2027-01-02');
  });
  it('any other charge belongs to the IST day it was posted', () => {
    expect(serviceDateOf({ sourceModule: 'PHARMACY_IP', sourceRef: 'pick-1', createdAt: late })).toBe(
      '2027-01-05',
    );
    // 23:30 IST on 4 Jan is 18:00 UTC on 4 Jan; 00:30 IST on 5 Jan is still 4 Jan in UTC
    expect(
      serviceDateOf({ sourceModule: 'IP_MANUAL', sourceRef: 'x', createdAt: istInstant('2027-01-05', 30) }),
    ).toBe('2027-01-05');
  });
  it('a daily reference without a date falls back to the posting day', () => {
    expect(serviceDateOf({ sourceModule: DAILY_SOURCE, sourceRef: 'odd', createdAt: late })).toBe(
      '2027-01-05',
    );
  });
});

describe('stayEnd (billing before the patient leaves)', () => {
  const now = at('2027-01-06', '11:00');
  it('a discharged stay ends at its discharge; a running stay has no end', () => {
    const out = at('2027-01-05', '18:00');
    expect(stayEnd({ status: 'DISCHARGED', dischargedAt: out }, now)).toBe(out);
    expect(stayEnd({ status: 'ADMITTED', dischargedAt: null }, now)).toBeNull();
  });
  it('once discharge is advised the stay ends now: a same-day stay is charged its one day', () => {
    const end = stayEnd({ status: 'DISCHARGE_ADVISED', dischargedAt: null }, now);
    expect(end).toBe(now);
    const sameDay = {
      admittedAt: at('2027-01-06', '08:00'),
      dischargedAt: end,
      segments: [{ category: 'GENERAL', fromAt: at('2027-01-06', '08:00'), toAt: null }],
    };
    expect(chargeDays(sameDay, now, false).map((d) => d.date)).toEqual(['2027-01-06']);
    // a longer stay: the discharge day only with chargeDischargeDay, as for a real discharge
    const longer = { ...sameDay, admittedAt: at('2027-01-04', '08:00') };
    longer.segments = [{ category: 'GENERAL', fromAt: at('2027-01-04', '08:00'), toAt: null }];
    expect(chargeDays(longer, now, false).map((d) => d.date)).toEqual(['2027-01-04', '2027-01-05']);
    expect(chargeDays(longer, now, true).map((d) => d.date)).toEqual([
      '2027-01-04',
      '2027-01-05',
      '2027-01-06',
    ]);
  });
});
