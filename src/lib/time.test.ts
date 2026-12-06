import { describe, expect, it } from 'vitest';
import { financialYear, formatDateIST, formatDateTimeIST } from './time.js';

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
