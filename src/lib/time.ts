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

// ---- calendar dates and times of day in IST (OPD schedules, appointments) -----------------------------------------
// A calendar date travels as "YYYY-MM-DD" (Postgres DATE); a time of day as minutes after midnight IST (600 = 10:00).

/** The IST calendar date of an instant, "YYYY-MM-DD". */
export const dateIST = (date: Date = new Date()): string => formatIST(date, 'yyyy-MM-dd');

/** Minutes after midnight IST of an instant (10:30 IST → 630). */
export function minuteOfDayIST(date: Date): number {
  const [h, m] = formatIST(date, 'HH:mm').split(':').map(Number);
  return h! * 60 + m!;
}

/** The instant of a calendar date + minutes after midnight IST. */
export const istInstant = (date: string, minute: number): Date =>
  fromZonedTime(`${date}T${minuteToHHMM(minute)}:00`, IST);

/** "YYYY-MM-DD" plus n days (n may be negative). */
export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** ISO weekday of a calendar date: 1 = Monday ... 7 = Sunday. */
export const isoWeekday = (date: string): number => new Date(`${date}T00:00:00Z`).getUTCDay() || 7;

/** A Postgres DATE column comes back as midnight UTC: "YYYY-MM-DD". */
export const dbDateToString = (d: Date): string => d.toISOString().slice(0, 10);
/** "YYYY-MM-DD" → the Date Prisma writes to a DATE column. */
export const stringToDbDate = (date: string): Date => new Date(`${date}T00:00:00Z`);

/** 630 → "10:30" */
export const minuteToHHMM = (minute: number): string =>
  `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
/** "10:30" → 630 ("24:00" → 1440, for the end of a session at midnight). */
export function hhmmToMinute(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h! * 60 + m!;
}
