import { describe, expect, it } from 'vitest';
import { addMonths, mttrMinutes, nextDueAfter, priorityOf, scheduleIn, uptime } from './rules.js';

describe('ticket priority', () => {
  it('follows the device criticality', () => {
    expect(priorityOf('CRITICAL')).toBe('P1');
    expect(priorityOf('HIGH')).toBe('P2');
    expect(priorityOf('NORMAL')).toBe('P3');
  });
});

describe('PPM schedule generation', () => {
  it('adds months, falling back to the month end', () => {
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28');
    expect(addMonths('2027-11-30', 3)).toBe('2028-02-29');
    expect(addMonths('2026-12-05', 12)).toBe('2027-12-05');
  });
  it('lists the due dates of a quarterly plan in a window', () => {
    expect(scheduleIn({ nextDue: '2026-12-05', months: 3 }, '2026-12-01', '2027-12-31')).toEqual([
      '2026-12-05',
      '2027-03-05',
      '2027-06-05',
      '2027-09-05',
      '2027-12-05',
    ]);
  });
  it('steps from the plan date so month ends do not drift (31 → 30 → 31)', () => {
    expect(scheduleIn({ nextDue: '2027-01-31', months: 1 }, '2027-01-01', '2027-04-30')).toEqual([
      '2027-01-31',
      '2027-02-28',
      '2027-03-31',
      '2027-04-30',
    ]);
  });
  it('an overdue visit is listed once, then the future ones', () => {
    expect(scheduleIn({ nextDue: '2026-11-20', months: 6 }, '2026-12-25', '2027-06-30')).toEqual([
      '2026-11-20',
      '2027-05-20',
    ]);
    expect(scheduleIn({ nextDue: '2027-08-01', months: 6 }, '2026-12-25', '2027-06-30')).toEqual([]);
  });
  it('after a job the next visit keeps the calendar', () => {
    expect(nextDueAfter('2026-12-05', '2026-12-05', 3)).toBe('2027-03-05');
    // done late (after the next visit date was already past): skip to the first visit after the job
    expect(nextDueAfter('2026-12-05', '2027-03-10', 3)).toBe('2027-06-05');
    // done early
    expect(nextDueAfter('2026-12-05', '2026-11-28', 3)).toBe('2027-03-05');
  });
});

describe('uptime and MTTR', () => {
  const t = (s: string) => new Date(`2026-12-${s}:00.000Z`);
  it('counts downtime inside the window once, an open period up to now', () => {
    const r = uptime(
      [
        { from: t('01T00:00'), to: t('01T12:00') },
        { from: t('01T06:00'), to: t('01T18:00') }, // overlaps the first
        { from: t('09T00:00'), to: null }, // still down
        { from: t('20T00:00'), to: t('21T00:00') }, // after now: ignored
      ],
      t('01T00:00'),
      t('11T00:00'),
      t('10T00:00'),
    );
    // window = 9 days (to now); down = 18 h + 24 h = 42 h
    expect(r.downMinutes).toBe(42 * 60);
    expect(r.uptimePct).toBe(80.56);
  });
  it('100% with no downtime; MTTR is the mean repair time', () => {
    expect(uptime([], t('01T00:00'), t('02T00:00'), t('05T00:00'))).toEqual({
      downMinutes: 0,
      uptimePct: 100,
    });
    expect(
      mttrMinutes([
        { reportedAt: t('01T00:00'), resolvedAt: t('01T01:00') },
        { reportedAt: t('02T00:00'), resolvedAt: t('02T03:00') },
      ]),
    ).toBe(120);
    expect(mttrMinutes([])).toBeNull();
  });
});
