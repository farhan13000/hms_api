// Pure ICU rules (A21): no database.
import { describe, expect, it } from 'vitest';
import {
  bundleResult,
  checkLimits,
  deviceDays,
  doseMcgKgMin,
  escalationLevel,
  gcsTotal,
  icuDay,
  istDay,
  mapFrom,
  pressorOf,
  sofa,
  sofaCardiovascular,
  sofaRenal,
  sofaRespiration,
  unmetCriteria,
  valueProblem,
} from './rules.js';

describe('flowsheet values', () => {
  it('checks ranges, text and the GCS verbal T', () => {
    expect(valueProblem('HR', 80)).toBeNull();
    expect(valueProblem('FIO2', 15)).toMatch(/Between 21 and 100/);
    expect(valueProblem('HR', 'fast')).toBe('Enter a number');
    expect(valueProblem('VENT_MODE', 'SIMV')).toBeNull();
    expect(valueProblem('VENT_MODE', ' ')).toBe('Enter a short text');
    expect(valueProblem('GCS_V', 'T')).toBeNull();
    expect(valueProblem('GCS_V', 6)).toMatch(/1-5/);
    expect(valueProblem('NOPE', 1)).toBe('Unknown parameter');
  });
  it('works out MAP and the GCS total', () => {
    expect(mapFrom(120, 80)).toBe(93);
    expect(gcsTotal(4, 5, 6)).toBe(15);
    expect(gcsTotal(2, 'T', 5)).toBeNull();
    expect(gcsTotal(2, null, 5)).toBeNull();
  });
});

describe('infusions', () => {
  it('knows the pressors by either name', () => {
    expect(pressorOf('Noradrenaline 8 mg / 50 ml')).toBe('NOREPINEPHRINE');
    expect(pressorOf('Adrenaline')).toBe('EPINEPHRINE');
    expect(pressorOf('Dobutamine')).toBe('DOBUTAMINE');
    expect(pressorOf('Dopamine')).toBe('DOPAMINE');
    expect(pressorOf('Midazolam')).toBeNull();
  });
  it('gives the dose in mcg/kg/min', () => {
    // 8 mg in 50 ml = 160 mcg/ml; 6 ml/h for 80 kg = 960 / 80 / 60 = 0.2
    expect(doseMcgKgMin(6, 160, 80)).toBe(0.2);
    expect(doseMcgKgMin(6, 160, null)).toBeNull();
  });
});

describe('SOFA', () => {
  it('scores respiration with and without support', () => {
    expect(sofaRespiration(80, 100, true)).toBe(4);
    expect(sofaRespiration(80, 100, false)).toBe(2);
    expect(sofaRespiration(150, 50, true)).toBe(1); // P/F 300: not below 300
    expect(sofaRespiration(95, 21)).toBe(0);
    expect(sofaRespiration(null, 40)).toBeNull();
  });
  it('scores the cardiovascular part from pressors before MAP', () => {
    expect(sofaCardiovascular(65, { NOREPINEPHRINE: 0.2 })).toBe(4);
    expect(sofaCardiovascular(65, { NOREPINEPHRINE: 0.05 })).toBe(3);
    expect(sofaCardiovascular(null, { DOBUTAMINE: 5 })).toBe(2);
    expect(sofaCardiovascular(65, {})).toBe(1);
    expect(sofaCardiovascular(75, {})).toBe(0);
    expect(sofaCardiovascular(null, {})).toBeNull();
  });
  it('takes the worse of creatinine and urine for the kidney', () => {
    expect(sofaRenal(1.5, 150)).toBe(4);
    expect(sofaRenal(3.6, null)).toBe(3);
    expect(sofaRenal(null, 1500)).toBe(0);
    expect(sofaRenal(null, null)).toBeNull();
  });
  it('adds the parts and lists what is missing', () => {
    const r = sofa({
      pao2: 80,
      fio2: 100,
      ventilated: true,
      platelets: 40,
      bilirubin: 2.5,
      map: 65,
      pressors: {},
      gcs: 14,
      creatinine: null,
      urineMl24h: null,
    });
    expect(r.parts).toEqual({ respiration: 4, coagulation: 3, liver: 2, cardiovascular: 1, cns: 1, renal: null });
    expect(r.total).toBe(11);
    expect(r.missing).toEqual(['renal']);
    expect(r.complete).toBe(false);
  });
});

describe('alarms', () => {
  const limits = [
    { param: 'SPO2', low: 88, priority: 'WARNING' as const },
    { param: 'SPO2', low: 80, priority: 'CRISIS' as const },
    { param: 'HR', high: 140, priority: 'WARNING' as const },
    { param: 'HR', low: 40, high: 180, priority: 'CRISIS' as const },
  ];
  it('picks the most serious limit broken', () => {
    expect(checkLimits('SPO2', 92, limits)).toBeNull();
    expect(checkLimits('SPO2', 85, limits)).toEqual({ priority: 'WARNING', direction: 'LOW', limit: 88 });
    expect(checkLimits('SPO2', 75, limits)).toEqual({ priority: 'CRISIS', direction: 'LOW', limit: 80 });
    expect(checkLimits('HR', 190, limits)).toEqual({ priority: 'CRISIS', direction: 'HIGH', limit: 180 });
    expect(checkLimits('HR', 35, limits)).toEqual({ priority: 'CRISIS', direction: 'LOW', limit: 40 });
  });
  it('escalates by age', () => {
    const e = { inChargeSeconds: 60, residentSeconds: 180 };
    expect(escalationLevel(59, e)).toBe(0);
    expect(escalationLevel(60, e)).toBe(1);
    expect(escalationLevel(200, e)).toBe(2);
  });
});

describe('bundles and transfer', () => {
  const defs = [
    { key: 'head', label: 'Head up' },
    { key: 'sedation', label: 'Sedation hold', allowNa: true },
  ];
  it('needs every item, N/A only where allowed', () => {
    expect(bundleResult(defs, { head: true, sedation: 'NA' })).toEqual({ problems: [], compliant: true });
    expect(bundleResult(defs, { head: false, sedation: true }).compliant).toBe(false);
    expect(bundleResult(defs, { head: 'NA', sedation: true }).problems).toEqual([
      { key: 'head', message: 'Not applicable is not allowed here' },
    ]);
    expect(bundleResult(defs, { head: true, extra: true }).problems.map((p) => p.key)).toEqual(['sedation', 'extra']);
  });
  it('lists unmet transfer criteria', () => {
    expect(unmetCriteria(defs, { head: true })).toEqual(['sedation']);
  });
});

describe('days', () => {
  it('uses IST days', () => {
    // 20:00 UTC on the 1st is 01:30 IST on the 2nd
    expect(istDay(new Date('2026-12-01T20:00:00Z'))).toBe('2026-12-02');
    expect(icuDay(new Date('2026-12-01T20:00:00Z'), new Date('2026-12-04T05:00:00Z'))).toBe(3);
  });
  it('counts device days clipped to the window', () => {
    const inAt = new Date('2026-12-01T06:00:00Z');
    const out = new Date('2026-12-05T06:00:00Z');
    expect(deviceDays(inAt, out, '2026-12-01', '2026-12-31')).toHaveLength(5);
    expect(deviceDays(inAt, out, '2026-12-03', '2026-12-04')).toEqual(['2026-12-03', '2026-12-04']);
    expect(deviceDays(inAt, null, '2026-12-01', '2026-12-31', new Date('2026-12-02T06:00:00Z'))).toHaveLength(2);
  });
});
