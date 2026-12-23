import { describe, expect, it } from 'vitest';
import {
  codeIntervals,
  dayKeyIST,
  gcsTotal,
  hasVitals,
  minutesBetween,
  nextTriageAt,
  overTarget,
  redFlags,
  suggestEsi,
  unknownName,
  visitNo,
} from './rules.js';

describe('gcsTotal', () => {
  it('adds the three parts, or null when one is missing', () => {
    expect(gcsTotal({ gcsE: 2, gcsV: 3, gcsM: 5 })).toBe(10);
    expect(gcsTotal({ gcsE: 2, gcsM: 5 })).toBeNull();
  });
});

describe('redFlags', () => {
  it('TC-02: GCS 10 and HR 124 raise GCS and heart-rate flags', () => {
    expect(redFlags({ gcsE: 2, gcsV: 3, gcsM: 5, hr: 124 })).toEqual(['GCS_LT_13', 'HR_GT_120']);
  });
  it('the W1 example (BP 92/60, HR 124, SpO2 91, RR 26, GCS 10)', () => {
    expect(redFlags({ sbp: 92, dbp: 60, hr: 124, spo2: 91, rr: 26, gcsE: 2, gcsV: 3, gcsM: 5 })).toEqual([
      'GCS_LT_13',
      'HR_GT_120',
      'SPO2_LT_92',
    ]);
  });
  it('normal vitals raise none; edges are exclusive', () => {
    expect(
      redFlags({ sbp: 120, hr: 120, rr: 30, spo2: 92, tempC: 39.5, pain: 6, gcsE: 4, gcsV: 4, gcsM: 5 }),
    ).toEqual([]);
  });
  it('low and high extremes', () => {
    expect(redFlags({ hr: 45, rr: 8, sbp: 210, tempC: 34.5, pain: 8 })).toEqual([
      'HR_LT_50',
      'RR_LT_10',
      'SBP_GT_200',
      'TEMP_LT_35',
      'SEVERE_PAIN',
    ]);
    expect(redFlags({ noPulse: true, apnoea: true, unresponsive: true })).toEqual([
      'NO_PULSE',
      'APNOEA',
      'UNRESPONSIVE',
    ]);
  });
});

describe('suggestEsi', () => {
  it('ESI 1 for no pulse, apnoea, unresponsive, GCS ≤ 8 or SpO2 < 90', () => {
    expect(suggestEsi({ vitals: { noPulse: true } })).toBe(1);
    expect(suggestEsi({ vitals: { apnoea: true } })).toBe(1);
    expect(suggestEsi({ vitals: { unresponsive: true } })).toBe(1);
    expect(suggestEsi({ vitals: { gcsE: 1, gcsV: 2, gcsM: 5 } })).toBe(1);
    expect(suggestEsi({ vitals: { spo2: 88, onOxygen: true } })).toBe(1);
  });
  it('TC-02: GCS 10, HR 124 suggests ESI 2', () => {
    expect(suggestEsi({ vitals: { gcsE: 2, gcsV: 3, gcsM: 5, hr: 124, spo2: 91 } })).toBe(2);
  });
  it('ESI 2 for danger vitals without a red flag, or the high-risk judgement', () => {
    expect(suggestEsi({ vitals: { hr: 105 } })).toBe(2);
    expect(suggestEsi({ vitals: { rr: 22 } })).toBe(2);
    expect(suggestEsi({ vitals: { hr: 80 }, highRisk: true })).toBe(2);
  });
  it('stable patients by resources: 2+ → 3, 1 → 4, 0 → 5, unknown → 3', () => {
    const vitals = { sbp: 120, hr: 80, rr: 16, spo2: 98 };
    expect(suggestEsi({ vitals, resources: 3 })).toBe(3);
    expect(suggestEsi({ vitals, resources: 1 })).toBe(4);
    expect(suggestEsi({ vitals, resources: 0 })).toBe(5);
    expect(suggestEsi({ vitals })).toBe(3);
  });
});

describe('hasVitals', () => {
  it('needs at least one measured value (flags alone do not count)', () => {
    expect(hasVitals({})).toBe(false);
    expect(hasVitals({ onOxygen: true })).toBe(false);
    expect(hasVitals({ pain: 0 })).toBe(true);
  });
});

describe('nextTriageAt', () => {
  const at = new Date('2026-12-24T10:00:00Z');
  const minutes = { '3': 30, '4': 60, '5': 90 };
  it('no timer for ESI 1–2', () => {
    expect(nextTriageAt(1, at, minutes)).toBeNull();
    expect(nextTriageAt(2, at, minutes)).toBeNull();
  });
  it('ESI 3–5 by the setting (TC-03: an ESI 3 patient is due again well before 60 min)', () => {
    expect(nextTriageAt(3, at, minutes)?.toISOString()).toBe('2026-12-24T10:30:00.000Z');
    expect(nextTriageAt(5, at, minutes)?.toISOString()).toBe('2026-12-24T11:30:00.000Z');
  });
});

describe('numbering and names', () => {
  it('visit number ER-YYMMDD-NNNN on the IST day', () => {
    // 20:00 UTC on 15 Nov is 01:30 on 16 Nov in India
    expect(dayKeyIST(new Date('2026-11-15T20:00:00Z'))).toBe('261116');
    expect(visitNo('261116', 231)).toBe('ER-261116-0231');
  });
  it('unknown patient names', () => {
    expect(unknownName('M', 4)).toEqual({ firstName: 'Unknown', lastName: 'Male 4' });
    expect(unknownName('F', 1)).toEqual({ firstName: 'Unknown', lastName: 'Female 1' });
    expect(unknownName('OTHER', 2)).toEqual({ firstName: 'Unknown', lastName: 'Person 2' });
  });
});

describe('overTarget', () => {
  const targets = { doctor: { '1': 0, '2': 10, '3': 30, '4': 60, '5': 120 }, triage: 5 };
  const arrivedAt = new Date('2026-12-24T10:00:00Z');
  const at = (min: number) => new Date(arrivedAt.getTime() + min * 60_000);
  it('by ESI target while not seen; untriaged by the triage target', () => {
    expect(overTarget({ esi: 2, arrivedAt, seenAt: null }, at(10), targets)).toBe(false);
    expect(overTarget({ esi: 2, arrivedAt, seenAt: null }, at(11), targets)).toBe(true);
    expect(overTarget({ esi: null, arrivedAt, seenAt: null }, at(6), targets)).toBe(true);
    expect(overTarget({ esi: 3, arrivedAt, seenAt: at(5) }, at(200), targets)).toBe(false);
  });
});

describe('codeIntervals', () => {
  it('door-to-balloon, door-to-ECG and team response', () => {
    const activatedAt = new Date('2026-12-24T10:00:00Z');
    expect(
      codeIntervals({
        activatedAt,
        teamArrivedAt: new Date('2026-12-24T10:03:20Z'),
        milestones: {
          DOOR: '2026-12-24T09:55:00Z',
          ECG: '2026-12-24T10:01:00Z',
          BALLOON: '2026-12-24T11:10:00Z',
        },
      }),
    ).toEqual({
      teamResponseSeconds: 200,
      doorToEcg: 6,
      doorToCt: null,
      doorToNeedle: null,
      doorToBalloon: 75,
    });
  });
  it('minutesBetween never goes negative', () => {
    expect(minutesBetween(new Date('2026-12-24T10:00:00Z'), new Date('2026-12-24T09:00:00Z'))).toBe(0);
  });
});
