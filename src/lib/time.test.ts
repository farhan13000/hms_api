import { describe, expect, it } from 'vitest';
import {
  addDays,
  dateIST,
  financialYear,
  formatDateIST,
  formatDateTimeIST,
  hhmmToMinute,
  isoWeekday,
  istInstant,
  minuteOfDayIST,
  minuteToHHMM,
} from './time.js';

describe('time: IST formatting', () => {
  it('shows UTC instants in IST (UTC+05:30)', () => {
    const d = new Date('2026-12-06T10:15:00Z'); // 15:45 IST
    expect(formatDateIST(d)).toBe('06-12-2026');
    expect(formatDateTimeIST(d)).toBe('06-12-2026 03:45 PM');
  });
  it('uses the IST date even when UTC is still on the previous day', () => {
    expect(formatDateIST(new Date('2026-12-05T19:00:00Z'))).toBe('06-12-2026'); // 00:30 IST
  });
});

describe('time: financial year (April to March, IST)', () => {
  it.each([
    ['2026-12-06T10:00:00Z', '2026-27'],
    ['2027-03-31T18:29:59Z', '2026-27'], // 31-03-2027 23:59:59 IST
    ['2027-03-31T18:30:00Z', '2027-28'], // 01-04-2027 00:00 IST
    ['2026-04-01T00:00:00Z', '2026-27'],
    ['2026-01-15T00:00:00Z', '2025-26'],
    ['1999-06-01T00:00:00Z', '1999-00'],
  ])('%s → %s', (iso, label) => {
    expect(financialYear(new Date(iso)).label).toBe(label);
  });
  it('gives the IST start and exclusive end as UTC instants', () => {
    const fy = financialYear(new Date('2026-12-06T10:00:00Z'));
    expect(fy.startYear).toBe(2026);
    expect(fy.start.toISOString()).toBe('2026-03-31T18:30:00.000Z');
    expect(fy.end.toISOString()).toBe('2027-03-31T18:30:00.000Z');
  });
});

describe('time: IST dates and times of day', () => {
  it('reads the IST date and minute of an instant', () => {
    const late = new Date('2027-01-04T19:00:00Z'); // 05-01-2027 00:30 IST
    expect(dateIST(late)).toBe('2027-01-05');
    expect(minuteOfDayIST(late)).toBe(30);
  });

  it('turns a date + time of day in IST back into an instant', () => {
    expect(istInstant('2027-01-05', 630).toISOString()).toBe('2027-01-05T05:00:00.000Z');
  });

  it('adds days across months and years, and knows the ISO weekday', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2027-03-01', -1)).toBe('2027-02-28');
    expect(isoWeekday('2027-01-04')).toBe(1); // Monday
    expect(isoWeekday('2027-01-10')).toBe(7); // Sunday
  });

  it('converts HH:MM and minutes both ways', () => {
    expect(minuteToHHMM(605)).toBe('10:05');
    expect(hhmmToMinute('10:05')).toBe(605);
    expect(hhmmToMinute('24:00')).toBe(1440);
  });
});
