// M01 registration rules that need no database: UHID check digit, name and mobile clean-up, DOB / age.
// Kept pure so they are unit-tested on their own (rules.test.ts).
import { istParts } from '../../lib/time.js';

// ---- UHID check digit ------------------------------------------------------------------------------------------

/**
 * Luhn check digit over the digits of `text` (letters and separators ignored). The same scheme as credit card
 * numbers: it catches every single wrong digit and most swaps of two neighbouring digits, the usual typing
 * mistakes at a counter.
 */
export function luhnDigit(text: string): number {
  const digits = text.replace(/\D/g, '');
  let sum = 0;
  // Walk from the right; every second digit, starting with the rightmost, is doubled (as if the check digit
  // were already appended to its right).
  for (let i = digits.length - 1, double = true; i >= 0; i--, double = !double) {
    let d = Number(digits[i]);
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return (10 - (sum % 10)) % 10;
}

/** "UHID/2026-27/000123" (from lib/numbering) → "UHID/2026-27/000123-7". */
export const withCheckDigit = (number: string): string => `${number}-${luhnDigit(number)}`;

/** True when `uhid` ends in "-<digit>" and that digit is right. */
export function hasValidCheckDigit(uhid: string): boolean {
  const m = /^(.+)-(\d)$/.exec(uhid);
  return !!m && luhnDigit(m[1]!) === Number(m[2]);
}

/** Looks like a UHID: PREFIX/YYYY-YY/NUMBER with an optional "-check digit". */
export const UHID_PATTERN = /^[A-Z0-9]{1,10}\/\d{4}-\d{2}\/\d+(-\d)?$/;

// ---- names ------------------------------------------------------------------------------------------------------

/** Letters (any script, with its vowel signs / marks), spaces, dots and apostrophes (spec: validation rules). */
export const NAME_PATTERN = /^\p{L}[\p{L}\p{M} .']*$/u;

/**
 * Trims, collapses inner spaces and title-cases each word part: "  ramesh   KUMAR " → "Ramesh Kumar",
 * "d'souza" → "D'Souza", "s.k. rao" → "S.K. Rao".
 */
export function titleCase(name: string): string {
  return name
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .replace(/(^|[\s.'])(\p{L})/gu, (_m, sep: string, ch: string) => sep + ch.toUpperCase());
}

/** The full name as shown: first, middle, last (missing parts skipped). */
export const fullName = (p: { firstName: string; middleName?: string | null; lastName?: string | null }) =>
  [p.firstName, p.middleName, p.lastName].filter(Boolean).join(' ');

/** Lower-case full name stored in search_name for trigram search. */
export const searchName = (p: Parameters<typeof fullName>[0]) => fullName(p).toLowerCase();

// ---- mobile -----------------------------------------------------------------------------------------------------

/**
 * Indian mobile to 10 digits: spaces / dashes removed, a leading +91, 91 or 0 dropped. Returns null when the
 * result is not 10 digits starting 6-9 (spec: mobile rule).
 */
export function normaliseMobile(input: string): string | null {
  let d = input.replace(/[\s-]/g, '');
  if (d.startsWith('+91')) d = d.slice(3);
  else if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  else if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  return /^[6-9]\d{9}$/.test(d) ? d : null;
}

/** "9876543212" → "98xxxxxx12" (search results; spec W1 note 3). */
export const maskMobile = (mobile: string) => `${mobile.slice(0, 2)}xxxxxx${mobile.slice(-2)}`;

// ---- date of birth and age --------------------------------------------------------------------------------------

export const MAX_AGE_YEARS = 120;

/** Today's calendar date in IST as "YYYY-MM-DD". */
export function todayIST(now: Date = new Date()): string {
  const { year, month, day } = istParts(now);
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** Only an age was given: DOB is 1 July of (this year in IST − age) and flagged as estimated (spec W2 note 3). */
export function estimatedDob(ageYears: number, now: Date = new Date()): string {
  return `${istParts(now).year - ageYears}-07-01`;
}

/** Completed years between `dob` ("YYYY-MM-DD") and today in IST. */
export function ageFromDob(dob: string, now: Date = new Date()): number {
  const [y, m, d] = dob.split('-').map(Number) as [number, number, number];
  const t = istParts(now);
  const hadBirthday = t.month > m || (t.month === m && t.day >= d);
  return t.year - y - (hadBirthday ? 0 : 1);
}

/** "YYYY-MM-DD" → the Date Prisma stores in a DATE column (UTC midnight). */
export const dobToDate = (dob: string) => new Date(`${dob}T00:00:00.000Z`);
/** A DATE column value → "YYYY-MM-DD". */
export const dateToDob = (d: Date) => d.toISOString().slice(0, 10);
