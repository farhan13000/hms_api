import { describe, expect, it } from 'vitest';
import {
  braden,
  doseTiming,
  ioBalance,
  ioDayOf,
  isLateEntry,
  marSchedule,
  morse,
  news2,
  outsideWindow,
  parseOrderFrequency,
  scheduleWindow,
  shiftAt,
} from './rules.js';

const SLOTS = { three: ['08:00', '14:00', '20:00'], four: ['06:00', '12:00', '18:00', '22:00'] };
/** An IST wall-clock time as an instant. */
const ist = (s: string) => new Date(`${s}+05:30`);
const times = (doses: { at: Date }[]) => doses.map((d) => d.at.toISOString());

describe('parseOrderFrequency', () => {
  it('reads slot notation, abbreviations, every-N-hours, STAT and SOS', () => {
    expect(parseOrderFrequency('1-0-1')).toEqual({ kind: 'SLOTS', text: '1-0-1', slots: [1, 0, 1] });
    expect(parseOrderFrequency('tds')).toEqual({ kind: 'SLOTS', text: '1-1-1', slots: [1, 1, 1] });
    expect(parseOrderFrequency('q6h')).toEqual({ kind: 'EVERY', text: 'Q6H', hours: 6 });
    expect(parseOrderFrequency('STAT')).toEqual({ kind: 'STAT', text: 'STAT' });
    expect(parseOrderFrequency('prn')).toEqual({ kind: 'PRN', text: 'SOS' });
  });
  it('refuses what it cannot read', () => {
    expect(parseOrderFrequency('Q5H')).toBeNull();
    expect(parseOrderFrequency('twice')).toBeNull();
    expect(parseOrderFrequency('0-0-0')).toBeNull();
  });
});

describe('marSchedule', () => {
  it('puts a 1-0-1 order at the morning and night slot times, from the start, for the course', () => {
    const start = ist('2026-12-15T10:30:00');
    const window = scheduleWindow({ startAt: start, durationDays: 2 }, start);
    const doses = marSchedule(parseOrderFrequency('1-0-1')!, 500, window, SLOTS);
    // 10:30 start: today's 08:00 is past; 20:00 today, 08:00 + 20:00 tomorrow, 08:00 the day after (< 10:30)
    expect(times(doses)).toEqual(
      ['2026-12-15T20:00:00', '2026-12-16T08:00:00', '2026-12-16T20:00:00', '2026-12-17T08:00:00'].map((s) =>
        ist(s).toISOString(),
      ),
    );
    expect(doses.every((d) => d.dose === 500)).toBe(true);
  });

  it('multiplies the dose by the slot units and uses the 4-slot times for 1-1-1-1', () => {
    const start = ist('2026-12-15T00:00:00');
    const half = marSchedule(
      parseOrderFrequency('½-0-1')!,
      10,
      { from: start, to: ist('2026-12-16T00:00:00') },
      SLOTS,
    );
    expect(half.map((d) => d.dose)).toEqual([5, 10]);
    const qid = marSchedule(
      parseOrderFrequency('QID')!,
      1,
      { from: start, to: ist('2026-12-16T00:00:00') },
      SLOTS,
    );
    expect(times(qid)).toEqual(
      ['06:00', '12:00', '18:00', '22:00'].map((t) => ist(`2026-12-15T${t}:00`).toISOString()),
    );
  });

  it('spaces Q8H doses from the start time', () => {
    const start = ist('2026-12-15T09:15:00');
    const doses = marSchedule(
      parseOrderFrequency('Q8H')!,
      1,
      { from: start, to: ist('2026-12-16T09:15:00') },
      SLOTS,
    );
    expect(times(doses)).toEqual(
      ['2026-12-15T09:15:00', '2026-12-15T17:15:00', '2026-12-16T01:15:00'].map((s) => ist(s).toISOString()),
    );
  });

  it('gives a STAT order one dose and a PRN order none', () => {
    const start = ist('2026-12-15T09:15:00');
    const w = { from: start, to: ist('2026-12-17T00:00:00') };
    expect(marSchedule(parseOrderFrequency('STAT')!, 1, w, SLOTS)).toEqual([{ at: start, dose: 1 }]);
    expect(marSchedule(parseOrderFrequency('SOS')!, 1, w, SLOTS)).toEqual([]);
  });

  it('is the same when generated again later (top-up keeps the same times)', () => {
    const start = ist('2026-12-15T09:15:00');
    const f = parseOrderFrequency('Q6H')!;
    const first = marSchedule(f, 1, scheduleWindow({ startAt: start }, start), SLOTS);
    const later = marSchedule(f, 1, scheduleWindow({ startAt: start }, ist('2026-12-16T09:15:00')), SLOTS);
    expect(times(later).slice(0, first.length)).toEqual(times(first));
    expect(later.length).toBeGreaterThan(first.length);
  });

  it('holds an open order 48 h ahead, a set course to its end, and never more than 30 days', () => {
    const start = ist('2026-12-15T08:00:00');
    expect(scheduleWindow({ startAt: start }, start).to).toEqual(ist('2026-12-17T08:00:00'));
    expect(scheduleWindow({ startAt: start, durationDays: 5 }, start).to).toEqual(ist('2026-12-20T08:00:00'));
    expect(scheduleWindow({ startAt: start, durationDays: 90 }, start).to).toEqual(
      ist('2027-01-14T08:00:00'),
    );
    const stop = ist('2026-12-16T12:00:00');
    expect(scheduleWindow({ startAt: start, stopAt: stop, durationDays: 5 }, start).to).toEqual(stop);
  });
});

describe('dose timing', () => {
  const at = ist('2026-12-15T08:00:00');
  const plus = (min: number) => new Date(at.getTime() + min * 60_000);
  it('reads upcoming, due now, overdue and missed against the window', () => {
    expect(doseTiming(at, plus(-90), 60)).toBe('UPCOMING');
    expect(doseTiming(at, plus(45), 60)).toBe('DUE_NOW');
    expect(doseTiming(at, plus(90), 60)).toBe('OVERDUE');
    expect(doseTiming(at, plus(300), 60)).toBe('MISSED');
  });
  it('flags a dose given outside ± the window', () => {
    expect(outsideWindow(at, plus(60), 60)).toBe(false);
    expect(outsideWindow(at, plus(61), 60)).toBe(true);
    expect(outsideWindow(at, plus(-61), 60)).toBe(true);
  });
});

describe('news2', () => {
  const normal = {
    respRate: 16,
    spo2: 98,
    onOxygen: false,
    bpSystolic: 120,
    pulse: 72,
    consciousness: 'A',
    temperatureF: 98.6,
  };
  it('scores a normal set 0 and a missing parameter as not scored', () => {
    expect(news2(normal)).toEqual({ score: 0, redScore: false, risk: 'LOW' });
    expect(news2({ ...normal, spo2: null })).toBeNull();
  });
  it('flags a single 3 as low-medium', () => {
    expect(news2({ ...normal, consciousness: 'V' })).toEqual({
      score: 3,
      redScore: true,
      risk: 'LOW_MEDIUM',
    });
  });
  it('adds up a sick patient', () => {
    // RR 26 (3) + SpO2 93 (2) + O2 (2) + SBP 95 (2) + pulse 115 (2) + A (0) + 102.2 °F = 39.0 °C (1) = 12
    const sick = {
      ...normal,
      respRate: 26,
      spo2: 93,
      onOxygen: true,
      bpSystolic: 95,
      pulse: 115,
      temperatureF: 102.2,
    };
    expect(news2(sick)).toEqual({ score: 12, redScore: true, risk: 'HIGH' });
    expect(news2({ ...normal, respRate: 22, pulse: 112, temperatureF: 101 })?.risk).toBe('MEDIUM');
  });
});

describe('risk scores', () => {
  it('Morse: levels at 25 and 45', () => {
    const base = {
      historyOfFalling: false,
      secondaryDiagnosis: false,
      ambulatoryAid: 'NONE',
      ivOrHeparinLock: false,
      gait: 'NORMAL',
      mentalStatus: 'ORIENTED',
    } as const;
    expect(morse(base)).toEqual({ score: 0, level: 'LOW' });
    expect(morse({ ...base, historyOfFalling: true })).toEqual({ score: 25, level: 'MODERATE' });
    expect(morse({ ...base, historyOfFalling: true, ivOrHeparinLock: true })).toEqual({
      score: 45,
      level: 'HIGH',
    });
  });
  it('Braden: lower is worse', () => {
    const all = (n: number) => ({
      sensoryPerception: n,
      moisture: n,
      activity: n,
      mobility: n,
      nutrition: n,
      frictionShear: Math.min(n, 3),
    });
    expect(braden(all(4))).toEqual({ score: 23, level: 'NONE' });
    expect(braden(all(3))).toEqual({ score: 18, level: 'MILD' });
    expect(braden(all(2))).toEqual({ score: 12, level: 'HIGH' });
    expect(braden(all(1))).toEqual({ score: 6, level: 'SEVERE' });
  });
});

describe('intake / output', () => {
  it('puts an entry before the day start on the previous I/O day', () => {
    expect(ioDayOf(ist('2026-12-16T07:59:00'), '08:00')).toBe('2026-12-15');
    expect(ioDayOf(ist('2026-12-16T08:00:00'), '08:00')).toBe('2026-12-16');
  });
  it('totals intake, output and the balance per day', () => {
    const days = ioBalance(
      [
        { direction: 'INTAKE', kind: 'IV', volumeMl: 1000, at: ist('2026-12-15T10:00:00') },
        { direction: 'INTAKE', kind: 'ORAL', volumeMl: 300, at: ist('2026-12-16T02:00:00') },
        { direction: 'OUTPUT', kind: 'URINE', volumeMl: 800, at: ist('2026-12-15T18:00:00') },
        { direction: 'OUTPUT', kind: 'URINE', volumeMl: 200, at: ist('2026-12-16T09:00:00') },
      ],
      '08:00',
    );
    expect(days.map((d) => [d.day, d.intakeMl, d.outputMl, d.balanceMl])).toEqual([
      ['2026-12-16', 0, 200, -200],
      ['2026-12-15', 1300, 800, 500],
    ]);
    expect(days[1]!.byKind).toEqual({ 'INTAKE:IV': 1000, 'INTAKE:ORAL': 300, 'OUTPUT:URINE': 800 });
  });
});

describe('shifts and late entries', () => {
  const starts = { morning: '08:00', evening: '14:00', night: '20:00' };
  it('reads the shift from the time', () => {
    expect(shiftAt(ist('2026-12-15T08:00:00'), starts)).toBe('MORNING');
    expect(shiftAt(ist('2026-12-15T19:59:00'), starts)).toBe('EVENING');
    expect(shiftAt(ist('2026-12-15T03:00:00'), starts)).toBe('NIGHT');
  });
  it('marks a note written over an hour after the event as late', () => {
    const event = ist('2026-12-15T08:00:00');
    expect(isLateEntry(event, ist('2026-12-15T09:00:00'))).toBe(false);
    expect(isLateEntry(event, ist('2026-12-15T09:01:00'))).toBe(true);
  });
});
