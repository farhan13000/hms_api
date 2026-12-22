import { describe, expect, it } from 'vitest';
import {
  ageInDays,
  amrProblem,
  dayKeyIST,
  deltaCheck,
  evalFormula,
  flagFor,
  formulaCodes,
  groupTubes,
  pickRange,
  roundTo,
  sampleNo,
  turnaround,
  westgard,
  zScore,
  type Range,
} from './rules.js';

const range = (o: Partial<Range>): Range => ({
  id: 'r',
  sex: 'ANY',
  ageFromDays: null,
  ageToDays: null,
  condition: null,
  low: null,
  high: null,
  criticalLow: null,
  criticalHigh: null,
  text: null,
  effectiveFrom: new Date('2020-01-01'),
  ...o,
});
const YEAR = 365;

describe('reference range selection (spec: by age, sex, pregnancy)', () => {
  const ranges = [
    range({ id: 'any', low: 12, high: 16 }),
    range({ id: 'male', sex: 'M', ageFromDays: 18 * YEAR, low: 13, high: 17 }),
    range({ id: 'female', sex: 'F', ageFromDays: 18 * YEAR, low: 12, high: 15 }),
    range({ id: 'child', ageFromDays: 30, ageToDays: 18 * YEAR, low: 11, high: 14 }),
    range({ id: 'newborn', ageToDays: 30, low: 14, high: 22 }),
    range({ id: 'pregnant', sex: 'F', ageFromDays: 18 * YEAR, condition: 'PREGNANT', low: 11, high: 14 }),
  ];
  it('picks the most specific range for sex and age', () => {
    expect(pickRange(ranges, { sex: 'M', ageDays: 40 * YEAR })?.id).toBe('male');
    expect(pickRange(ranges, { sex: 'F', ageDays: 40 * YEAR })?.id).toBe('female');
    expect(pickRange(ranges, { sex: 'M', ageDays: 6 * YEAR })?.id).toBe('child');
    expect(pickRange(ranges, { sex: 'F', ageDays: 3 })?.id).toBe('newborn');
    expect(pickRange(ranges, { sex: 'OTHER', ageDays: 40 * YEAR })?.id).toBe('any');
  });
  it('uses a condition range only with the condition, and prefers it then', () => {
    expect(pickRange(ranges, { sex: 'F', ageDays: 30 * YEAR, condition: 'PREGNANT' })?.id).toBe('pregnant');
    expect(pickRange(ranges, { sex: 'F', ageDays: 30 * YEAR })?.id).toBe('female');
  });
  it('ignores ranges not yet in force and takes the latest version', () => {
    const v = [
      range({ id: 'old', effectiveFrom: new Date('2020-01-01') }),
      range({ id: 'new', effectiveFrom: new Date('2026-01-01') }),
      range({ id: 'future', effectiveFrom: new Date('2030-01-01') }),
    ];
    expect(pickRange(v, { sex: 'M', ageDays: 9000, at: new Date('2026-12-22') })?.id).toBe('new');
    expect(pickRange([], { sex: 'M', ageDays: 1 })).toBeNull();
  });
  it('counts age in whole days from the date of birth', () => {
    expect(ageInDays(new Date('2026-12-20'), new Date('2026-12-22T10:00:00Z'))).toBe(2);
    expect(ageInDays(new Date('2026-12-22'), new Date('2026-12-22T23:00:00Z'))).toBe(0);
  });
});

describe('flags and the measurable range', () => {
  const k = range({ low: 3.5, high: 5.1, criticalLow: 2.8, criticalHigh: 6.2 });
  it('flags L / H / LL / HH / N from the range (spec K⁺ example)', () => {
    expect(flagFor({ num: 6.9, text: null }, k)).toBe('HH');
    expect(flagFor({ num: 2.5, text: null }, k)).toBe('LL');
    expect(flagFor({ num: 5.5, text: null }, k)).toBe('H');
    expect(flagFor({ num: 3.2, text: null }, k)).toBe('L');
    expect(flagFor({ num: 4.2, text: null }, k)).toBe('N');
    expect(flagFor({ num: 9, text: null }, null)).toBe('N');
  });
  it('flags a text result that is not the normal text as abnormal', () => {
    const neg = range({ text: 'Negative' });
    expect(flagFor({ num: null, text: ' negative ' }, neg)).toBe('N');
    expect(flagFor({ num: null, text: 'Positive' }, neg)).toBe('A');
  });
  it('refuses a number outside the measurable range unless qualified or diluted (BR-10)', () => {
    const amr = { low: 5, high: 1000 };
    expect(amrProblem({ num: 1200, qualifier: null, dilution: null }, amr)).toMatch(/dilute/);
    expect(amrProblem({ num: 1000, qualifier: '>', dilution: null }, amr)).toBeNull();
    expect(amrProblem({ num: 1200, qualifier: '>', dilution: null }, amr)).toMatch(/top/);
    expect(amrProblem({ num: 5, qualifier: '<', dilution: null }, amr)).toBeNull();
    expect(amrProblem({ num: 3, qualifier: null, dilution: null }, amr)).toMatch(/Below/);
    expect(amrProblem({ num: 4800, qualifier: null, dilution: 10 }, amr)).toBeNull(); // reading 480
  });
});

describe('delta check (BR-07)', () => {
  const at = new Date('2026-12-22T06:00:00Z');
  const k = { kind: 'ABS' as const, value: 1, hours: 24 };
  it('fails when the change is above the rule within its hours', () => {
    const d = deltaCheck(6.9, { value: 4.2, at: new Date('2026-12-21T08:00:00Z') }, k, at);
    expect(d.fail).toBe(true);
    expect(d.delta).toBeCloseTo(2.7, 5);
    expect(deltaCheck(4.8, { value: 4.2, at: new Date('2026-12-21T08:00:00Z') }, k, at).fail).toBe(false);
  });
  it('passes when the previous result is older than the window, or there is none', () => {
    expect(deltaCheck(6.9, { value: 4.2, at: new Date('2026-12-20T00:00:00Z') }, k, at).fail).toBe(false);
    expect(deltaCheck(6.9, null, k, at)).toEqual({ delta: null, fail: false });
  });
  it('works in percent (creatinine > 50 % in 48 h)', () => {
    const crea = { kind: 'PCT' as const, value: 50, hours: 48 };
    expect(deltaCheck(3.1, { value: 1.9, at: new Date('2026-12-21T06:00:00Z') }, crea, at).fail).toBe(true);
    expect(deltaCheck(2.4, { value: 1.9, at: new Date('2026-12-21T06:00:00Z') }, crea, at).fail).toBe(false);
  });
});

describe('Westgard rules (spec W7)', () => {
  it('rejects 1-3s, 2-2s, R-4s, 4-1s and 10x; warns on 1-2s', () => {
    expect(westgard([0.2, -0.5, 3.4])).toBe('REJECT_1_3S');
    expect(westgard([0.1, 2.3, 2.1])).toBe('REJECT_2_2S');
    expect(westgard([0.1, -2.3, -2.6])).toBe('REJECT_2_2S');
    expect(westgard([0, 2.4, -2.2])).toBe('REJECT_R_4S');
    expect(westgard([1.2, 1.5, 1.1, 1.3])).toBe('REJECT_4_1S');
    expect(westgard([0.2, 0.4, 0.1, 0.6, 0.3, 0.2, 0.5, 0.1, 0.7, 0.4])).toBe('REJECT_10X');
    expect(westgard([0.3, -0.2, 2.4])).toBe('WARN_1_2S');
    expect(westgard([0.3, -0.2, 0.9])).toBe('PASS');
    expect(westgard([])).toBe('PASS');
  });
  it('works out z from the mean and SD', () => {
    expect(zScore(266, 250, 5)).toBe(3.2);
    expect(zScore(240, 250, 5)).toBe(-2);
  });
});

describe('tubes, numbers, TAT, formulas', () => {
  it('groups tests into tubes in the order of draw (spec W1)', () => {
    const tubes = groupTubes([
      { code: 'CBC', container: 'EDTA', sampleType: 'WHOLE_BLOOD', department: 'HAEM' },
      { code: 'GLU', container: 'FLUORIDE', sampleType: 'PLASMA', department: 'BIOCHEM' },
      { code: 'CREA', container: 'SST', sampleType: 'SERUM', department: 'BIOCHEM' },
      { code: 'PT', container: 'CITRATE', sampleType: 'PLASMA', department: 'COAG' },
      { code: 'HBA1C', container: 'EDTA', sampleType: 'WHOLE_BLOOD', department: 'BIOCHEM' },
      { code: 'UREA', container: 'SST', sampleType: 'SERUM', department: 'BIOCHEM' },
    ]);
    expect(tubes.map((t) => t.container)).toEqual(['CITRATE', 'SST', 'EDTA', 'FLUORIDE']);
    expect(tubes[1]!.items.map((i) => i.code)).toEqual(['CREA', 'UREA']);
    expect(tubes[2]!.items.map((i) => i.code)).toEqual(['CBC', 'HBA1C']);
    expect(tubes[2]!.department).toBe('HAEM');
  });
  it('numbers samples by day in India', () => {
    expect(sampleNo('261222', 412)).toBe('S261222-00412');
    expect(dayKeyIST(new Date('2026-12-22T19:00:00Z'))).toBe('261223'); // 00:30 IST next day
  });
  it('computes turnaround and breach against the priority target', () => {
    const t = turnaround(
      {
        createdAt: new Date('2026-12-22T05:00:00Z'),
        receivedAt: new Date('2026-12-22T05:20:00Z'),
        authorisedAt: new Date('2026-12-22T06:30:00Z'),
      },
      { priority: 'STAT', tatStatMin: 60, tatRoutineMin: 180 },
    );
    expect(t).toEqual({ orderToReportMin: 90, receiptToReportMin: 70, targetMin: 60, breached: true });
    const running = turnaround(
      {
        createdAt: new Date('2026-12-22T05:00:00Z'),
        receivedAt: new Date('2026-12-22T05:20:00Z'),
        authorisedAt: null,
      },
      { priority: 'ROUTINE', tatStatMin: 60, tatRoutineMin: 180 },
      new Date('2026-12-22T06:00:00Z'),
    );
    expect(running).toMatchObject({ receiptToReportMin: null, targetMin: 180, breached: false });
  });
  it('evaluates formula tests safely', () => {
    const v = new Map([
      ['TC', 200],
      ['HDL', 45],
      ['TG', 150],
    ]);
    expect(evalFormula('TC - HDL - TG / 5', v)).toBe(125);
    expect(evalFormula('(TC - HDL) / HDL', v)).toBeCloseTo(3.444, 3);
    expect(evalFormula('TC - LDLX', v)).toBeNull();
    expect(evalFormula('TC / 0', v)).toBeNull();
    expect(evalFormula('process.exit()', v)).toBeNull();
    expect(evalFormula('TC +', v)).toBeNull();
    expect(formulaCodes('tc - HDL - TG / 5')).toEqual(['TC', 'HDL', 'TG']);
    expect(roundTo(124.95, 1)).toBe(125);
    expect(roundTo(-2.25, 1)).toBe(-2.3);
  });
});
