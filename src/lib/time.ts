import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';

// Timestamps are stored in UTC (timestamptz). India Standard Time (Asia/Kolkata, UTC+05:30, no DST) is used
// only for display (PDFs, reports) and for business-day rules such as the financial year.
export const IST = 'Asia/Kolkata';

/** Formats a UTC instant in IST with a date-fns pattern. */
export const formatIST = (date: Date, pattern: string): string => formatInTimeZone(date, IST, pattern);

/** "06-12-2026" (DD-MM-YYYY, the format used on every screen and printout). */
export const formatDateIST = (date: Date): string => formatIST(date, 'dd-MM-yyyy');

/** "06-12-2026 03:45 PM" (12-hour IST). */
export const formatDateTimeIST = (date: Date): string => formatIST(date, 'dd-MM-yyyy hh:mm a');

/** Calendar parts of `date` as seen in IST. */
export function istParts(date: Date): { year: number; month: number; day: number } {
  const [year, month, day] = formatIST(date, 'yyyy-MM-dd').split('-').map(Number);
  return { year: year!, month: month!, day: day! };
}

export type FinancialYear = {
  /** "2026-27" */
  label: string;
  /** 2026 for 2026-27 */
  startYear: number;
  /** 1 April 00:00 IST as a UTC instant */
  start: Date;
  /** 1 April of the next year 00:00 IST (exclusive end) */
  end: Date;
};

/**
 * Indian financial year (April to March) that `date` falls in, judged by the IST calendar date:
 * 31-03-2027 23:59 IST → "2026-27"; 01-04-2027 00:00 IST → "2027-28".
 */
export function financialYear(date: Date = new Date()): FinancialYear {
  const { year, month } = istParts(date);
  const startYear = month >= 4 ? year : year - 1;
  return {
    label: `${startYear}-${String((startYear + 1) % 100).padStart(2, '0')}`,
    startYear,
    start: fromZonedTime(`${startYear}-04-01T00:00:00`, IST),
    end: fromZonedTime(`${startYear + 1}-04-01T00:00:00`, IST),
  };
}
