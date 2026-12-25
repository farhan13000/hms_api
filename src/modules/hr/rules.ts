// HR core (A23, spec M10): pure rules, no database. Dates are YYYY-MM-DD strings (calendar days), instants are
// epoch milliseconds. Leave quantities are whole HALF-days (2 = one day), so nothing is a float.

const DAY_MS = 86_400_000;
const dayNo = (date: string) => Math.round(Date.parse(`${date}T00:00:00Z`) / DAY_MS);
const fromDayNo = (n: number) => new Date(n * DAY_MS).toISOString().slice(0, 10);
/** Whole days from `from` to `to` (negative when `to` is earlier). */
export const daysBetween = (from: string, to: string) => dayNo(to) - dayNo(from);
export const plusDays = (date: string, n: number) => fromDayNo(dayNo(date) + n);
/** Monday of the ISO week the date falls in. */
export const mondayOf = (date: string) => {
  const n = dayNo(date);
  const weekday = (new Date(n * DAY_MS).getUTCDay() + 6) % 7; // Monday 0 ... Sunday 6
  return fromDayNo(n - weekday);
};
export function datesIn(from: string, to: string): string[] {
  const out: string[] = [];
  for (let n = dayNo(from); n <= dayNo(to) && out.length < 400; n++) out.push(fromDayNo(n));
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Credentials and clinical standing (BR-02, BR-03)
// ---------------------------------------------------------------------------------------------------------------

export type Category = 'DOCTOR' | 'NURSE' | 'PARAMEDICAL' | 'ADMIN' | 'SUPPORT' | 'CONTRACT' | 'CONSULTANT';
/** Staff who may only work clinically with a verified, current council registration (BR-02). */
export const CLINICAL: readonly Category[] = ['DOCTOR', 'NURSE', 'CONSULTANT'];
export const isClinical = (c: Category) => CLINICAL.includes(c);

export type CredentialState = 'PENDING' | 'ACTIVE' | 'EXPIRING' | 'EXPIRED' | 'REVOKED';
export type CredentialLike = {
  type: string;
  status: 'SUBMITTED' | 'VERIFIED' | 'REVOKED';
  validTill: string | null;
  hardStop: boolean;
};

/**
 * Where a credential stands today. Valid THROUGH validTill (it lapses the day after). Not verified yet = PENDING
 * (counts for nothing). EXPIRING inside the widest reminder window (default 90 days).
 */
export function credentialState(
  c: Pick<CredentialLike, 'status' | 'validTill'>,
  today: string,
  windowDays: number,
): { state: CredentialState; daysLeft: number | null } {
  const daysLeft = c.validTill ? daysBetween(today, c.validTill) : null;
  if (c.status === 'REVOKED') return { state: 'REVOKED', daysLeft };
  if (c.status === 'SUBMITTED') return { state: 'PENDING', daysLeft };
  if (daysLeft === null) return { state: 'ACTIVE', daysLeft };
  if (daysLeft < 0) return { state: 'EXPIRED', daysLeft };
  return { state: daysLeft <= windowDays ? 'EXPIRING' : 'ACTIVE', daysLeft };
}

const isCurrent = (s: CredentialState) => s === 'ACTIVE' || s === 'EXPIRING';

export type Standing =
  | { ok: true; reason: null; detail: null }
  | { ok: false; reason: 'NO_COUNCIL_REG' | 'CREDENTIAL_EXPIRED'; detail: string };

/**
 * May this person work clinically today?
 * - clinical staff need at least one verified, unexpired COUNCIL_REG (BR-02);
 * - for every credential type that has a hard-stop row, at least one verified row of that type must be current:
 *   when they have all lapsed, clinical privileges are suspended (BR-03). A renewal is a new row, so the old
 *   expired row stops mattering as soon as the new one is verified.
 */
export function clinicalStanding(
  category: Category,
  credentials: readonly CredentialLike[],
  today: string,
  windowDays: number,
): Standing {
  const live = credentials
    .filter((c) => c.status !== 'REVOKED')
    .map((c) => ({ ...c, state: credentialState(c, today, windowDays).state }));
  const types = [...new Set(live.filter((c) => c.hardStop).map((c) => c.type))];
  for (const type of types) {
    const ofType = live.filter((c) => c.type === type && c.state !== 'PENDING');
    if (ofType.length && !ofType.some((c) => isCurrent(c.state))) {
      return { ok: false, reason: 'CREDENTIAL_EXPIRED', detail: `${type} has expired.` };
    }
  }
  if (isClinical(category)) {
    const regs = live.filter((c) => c.type === 'COUNCIL_REG');
    if (!regs.some((c) => isCurrent(c.state))) {
      return regs.some((c) => c.state === 'EXPIRED')
        ? { ok: false, reason: 'CREDENTIAL_EXPIRED', detail: 'The council registration has expired.' }
        : { ok: false, reason: 'NO_COUNCIL_REG', detail: 'No verified council registration.' };
    }
  }
  return { ok: true, reason: null, detail: null };
}

/**
 * The reminder to send today for a credential, if any: the smallest window (90 / 30 / 7) it has entered and not been
 * reminded for yet. `reminded` is the window last reminded for (null = never).
 */
export function reminderDue(daysLeft: number | null, windows: readonly number[], reminded: number | null) {
  if (daysLeft === null || daysLeft < 0) return null;
  const entered = [...windows].sort((a, b) => a - b).find((w) => daysLeft <= w);
  if (entered === undefined) return null;
  return reminded === null || entered < reminded ? entered : null;
}

// ---------------------------------------------------------------------------------------------------------------
// Roster rules (BR-06): rest, weekly hours, nights in a row, weekly off, leave, coverage
// ---------------------------------------------------------------------------------------------------------------

export type ShiftDef = {
  code: string;
  startMinute: number;
  endMinute: number;
  isNight: boolean;
  isOff: boolean;
};
export type RosterRules = {
  minRestHours: number;
  maxWeeklyHours: number;
  maxConsecutiveNights: number;
  weeklyOffRequired: boolean;
};
export type RosterEntryLike = { employeeId: string; date: string; shiftCode: string };
export type Requirement = { shiftCode: string; category: Category | null; minStaff: number };
export type ViolationRule =
  'REST' | 'WEEKLY_HOURS' | 'CONSECUTIVE_NIGHTS' | 'WEEKLY_OFF' | 'ON_LEAVE' | 'COVERAGE';
export type Violation = {
  rule: ViolationRule;
  employeeId: string | null;
  date: string;
  shiftCode: string | null;
  detail: string;
};

/** A shift's span in minutes counted from day 0; one that ends at or before its start ends the next day (N 20-08). */
export function shiftSpan(date: string, s: ShiftDef) {
  const start = dayNo(date) * 1440 + s.startMinute;
  const end = dayNo(date) * 1440 + s.endMinute + (s.endMinute <= s.startMinute ? 1440 : 0);
  return { start, end, minutes: end - start };
}
const hours = (m: number) => `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}`;

/**
 * Every rule a roster breaks inside [from, to].
 * - entries: everyone's shifts (a day without an entry is an off day); include a few days before `from` so the rest
 *   and nights-in-a-row rules see across the boundary;
 * - onLeave(employeeId, date): approved leave that day;
 * - people: category per employee (coverage of a category-specific requirement).
 */
export function checkRoster(input: {
  from: string;
  to: string;
  entries: readonly RosterEntryLike[];
  shifts: ReadonlyMap<string, ShiftDef>;
  rules: RosterRules;
  requirements: readonly Requirement[];
  people: ReadonlyMap<string, { category: Category }>;
  onLeave: (employeeId: string, date: string) => boolean;
}): Violation[] {
  const { from, to, shifts, rules } = input;
  const out: Violation[] = [];
  const inPeriod = (d: string) => d >= from && d <= to;
  const working = input.entries
    .map((e) => ({ ...e, shift: shifts.get(e.shiftCode) }))
    .filter((e): e is RosterEntryLike & { shift: ShiftDef } => !!e.shift && !e.shift.isOff);

  const byPerson = new Map<string, typeof working>();
  for (const e of working) byPerson.set(e.employeeId, [...(byPerson.get(e.employeeId) ?? []), e]);

  for (const [employeeId, list] of byPerson) {
    list.sort((a, b) => a.date.localeCompare(b.date) || a.shift.startMinute - b.shift.startMinute);

    // rest between the end of one shift and the start of the next (a night then a morning: 0 h)
    for (let i = 1; i < list.length; i++) {
      const prev = list[i - 1]!;
      const cur = list[i]!;
      const gap = shiftSpan(cur.date, cur.shift).start - shiftSpan(prev.date, prev.shift).end;
      if (gap < rules.minRestHours * 60 && inPeriod(cur.date)) {
        out.push({
          rule: 'REST',
          employeeId,
          date: cur.date,
          shiftCode: cur.shiftCode,
          detail: `${gap <= 0 ? 'No' : `Only ${hours(gap)}`} rest after ${prev.shiftCode} on ${prev.date} (minimum ${rules.minRestHours}h).`,
        });
      }
    }

    // nights in a row
    let run = 0;
    let lastNight: string | null = null;
    for (const e of list) {
      if (!e.shift.isNight) continue;
      run = lastNight && daysBetween(lastNight, e.date) === 1 ? run + 1 : 1;
      lastNight = e.date;
      if (run === rules.maxConsecutiveNights + 1 && inPeriod(e.date)) {
        out.push({
          rule: 'CONSECUTIVE_NIGHTS',
          employeeId,
          date: e.date,
          shiftCode: e.shiftCode,
          detail: `More than ${rules.maxConsecutiveNights} nights in a row.`,
        });
      }
    }

    // hours in a Monday-Sunday week (a night counts on the day it starts)
    const weekMinutes = new Map<string, number>();
    for (const e of list) {
      if (!inPeriod(e.date)) continue;
      const w = mondayOf(e.date);
      weekMinutes.set(w, (weekMinutes.get(w) ?? 0) + shiftSpan(e.date, e.shift).minutes);
    }
    for (const [week, minutes] of weekMinutes) {
      if (minutes > rules.maxWeeklyHours * 60) {
        out.push({
          rule: 'WEEKLY_HOURS',
          employeeId,
          date: week < from ? from : week,
          shiftCode: null,
          detail: `${hours(minutes)} in the week of ${week} (maximum ${rules.maxWeeklyHours}h).`,
        });
      }
    }

    // at least one day off (no shift, OFF or leave) in every full week inside the period
    if (rules.weeklyOffRequired) {
      const workDays = new Set(list.map((e) => e.date));
      for (let w = mondayOf(from); w <= to; w = plusDays(w, 7)) {
        const week = datesIn(w, plusDays(w, 6));
        if (week[0]! < from || week[6]! > to) continue;
        if (week.every((d) => workDays.has(d) && !input.onLeave(employeeId, d))) {
          out.push({
            rule: 'WEEKLY_OFF',
            employeeId,
            date: w,
            shiftCode: null,
            detail: `No day off in the week of ${w}.`,
          });
        }
      }
    }

    // rostered on a day of approved leave
    for (const e of list) {
      if (inPeriod(e.date) && input.onLeave(employeeId, e.date)) {
        out.push({
          rule: 'ON_LEAVE',
          employeeId,
          date: e.date,
          shiftCode: e.shiftCode,
          detail: `On approved leave on ${e.date}.`,
        });
      }
    }
  }

  // coverage: minimum staff per shift per day (people on leave do not count)
  for (const date of datesIn(from, to)) {
    for (const req of input.requirements) {
      if (req.minStaff <= 0) continue;
      const count = working.filter(
        (e) =>
          e.date === date &&
          e.shiftCode === req.shiftCode &&
          !input.onLeave(e.employeeId, date) &&
          (!req.category || input.people.get(e.employeeId)?.category === req.category),
      ).length;
      if (count < req.minStaff) {
        out.push({
          rule: 'COVERAGE',
          employeeId: null,
          date,
          shiftCode: req.shiftCode,
          detail: `${req.shiftCode}: ${count} of ${req.minStaff}${req.category ? ` ${req.category}` : ''} staff.`,
        });
      }
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.rule.localeCompare(b.rule));
}

// ---------------------------------------------------------------------------------------------------------------
// Leave balance maths (half-days)
// ---------------------------------------------------------------------------------------------------------------

export type Accrual = 'MONTHLY' | 'YEARLY' | 'NONE';

/**
 * Half-days earned in `year` up to `asOf`, never before the joining month:
 * MONTHLY credits annual/12 at the start of each month (12 days a year → 1 day each month, EL 30 → 2.5 days);
 * YEARLY credits the whole quota on 1 January, pro-rata by the months left when the person joined that year;
 * NONE (comp-off, LOP) earns nothing by itself. Rounded down to a whole half-day.
 */
export function accruedHalfDays(
  type: { accrual: Accrual; annualHalfDays: number },
  year: number,
  asOf: string,
  joinDate: string,
): number {
  if (type.accrual === 'NONE') return 0;
  const asOfYear = Number(asOf.slice(0, 4));
  if (asOfYear < year) return 0;
  const joinYear = Number(joinDate.slice(0, 4));
  if (joinYear > year) return 0;
  const firstMonth = joinYear === year ? Number(joinDate.slice(5, 7)) : 1;
  const lastMonth = type.accrual === 'YEARLY' ? 12 : asOfYear > year ? 12 : Number(asOf.slice(5, 7));
  const months = Math.max(0, lastMonth - firstMonth + 1);
  return Math.floor((type.annualHalfDays * months) / 12);
}

/** Days a request takes, in half-days: calendar days from `from` to `to` (both counted); a half day is 1. */
export function requestHalfDays(from: string, to: string, halfDay: boolean): number {
  if (halfDay) return 1;
  return (daysBetween(from, to) + 1) * 2;
}

export type Balance = { opening: number; adjusted: number; accrued: number; used: number; pending: number };
/** What may still be applied for: opening + adjustments + accrued − approved − pending. */
export const availableHalfDays = (b: Balance) => b.opening + b.adjusted + b.accrued - b.used - b.pending;
/** Next year's opening: what is left this year (approved leave only), capped by the type's carry-forward limit. */
export const carryForward = (b: Omit<Balance, 'pending'>, carryMax: number) =>
  Math.max(0, Math.min(b.opening + b.adjusted + b.accrued - b.used, carryMax));

// ---------------------------------------------------------------------------------------------------------------
// Attendance of one day from the roster and the punches
// ---------------------------------------------------------------------------------------------------------------

export type AttendanceRules = { graceMinutes: number; halfDayMinutes: number; overtimeAfterMinutes: number };
export type DayStatus = 'PRESENT' | 'HALF_DAY' | 'ABSENT' | 'LEAVE' | 'OFF' | 'MISSED_PUNCH';
export type DayResult = {
  status: DayStatus;
  firstIn: number | null;
  lastOut: number | null;
  workedMinutes: number;
  lateMinutes: number;
  earlyMinutes: number;
  overtimeMinutes: number;
};

/**
 * A day's attendance. shift: the rostered span (epoch ms) or null for no shift / OFF. punches: that day's punches
 * (the first counts as in, the last as out). Leave wins over punches; one punch is a MISSED_PUNCH (regularise);
 * worked less than halfDayMinutes is a HALF_DAY; late / early count only beyond the grace minutes; overtime only past
 * the shift end by more than overtimeAfterMinutes. Work on an off day is all overtime.
 */
export function dayAttendance(input: {
  shift: { start: number; end: number } | null;
  punches: readonly number[];
  leave: 'FULL' | 'HALF' | null;
  rules: AttendanceRules;
}): DayResult {
  const { shift, rules } = input;
  const sorted = [...input.punches].sort((a, b) => a - b);
  const firstIn = sorted[0] ?? null;
  const lastOut = sorted.length > 1 ? sorted[sorted.length - 1]! : null;
  const worked = firstIn !== null && lastOut !== null ? Math.round((lastOut - firstIn) / 60_000) : 0;
  const base = {
    firstIn,
    lastOut,
    workedMinutes: worked,
    lateMinutes: 0,
    earlyMinutes: 0,
    overtimeMinutes: 0,
  };
  if (input.leave === 'FULL') return { ...base, status: 'LEAVE' };
  if (!shift) return { ...base, status: worked > 0 ? 'PRESENT' : 'OFF', overtimeMinutes: worked };
  if (firstIn === null) return { ...base, status: input.leave === 'HALF' ? 'HALF_DAY' : 'ABSENT' };
  if (lastOut === null) return { ...base, status: 'MISSED_PUNCH' };
  const late = Math.round((firstIn - shift.start) / 60_000);
  const early = Math.round((shift.end - lastOut) / 60_000);
  const over = Math.round((lastOut - shift.end) / 60_000);
  return {
    ...base,
    status: input.leave === 'HALF' || worked < rules.halfDayMinutes ? 'HALF_DAY' : 'PRESENT',
    lateMinutes: late > rules.graceMinutes ? late : 0,
    earlyMinutes: early > rules.graceMinutes ? early : 0,
    overtimeMinutes: over > rules.overtimeAfterMinutes ? over : 0,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Masking (BR-17)
// ---------------------------------------------------------------------------------------------------------------

/** "ABCDE1234F" → "XXXXXX234F"; keeps the last 4 characters. */
export const maskTail = (v: string | null, keep = 4) =>
  v ? `${'X'.repeat(Math.max(0, v.length - keep))}${v.slice(-keep)}` : null;

/** Biometric CSV: "code,timestamp" rows (header optional); timestamp ISO or "YYYY-MM-DD HH:mm[:ss]" in IST. */
export function parsePunchCsv(text: string): { rows: { code: string; at: string }[]; errors: string[] } {
  const rows: { code: string; at: string }[] = [];
  const errors: string[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line) return;
    const [code, stamp] = line.split(',').map((x) => x.trim().replace(/^"|"$/g, ''));
    if (i === 0 && code && !/\d/.test(stamp ?? '')) return; // header
    if (!code || !stamp) return void errors.push(`Line ${i + 1}: expected "employee code, time".`);
    const local = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(:\d{2})?$/.exec(stamp);
    const iso = local ? `${local[1]}T${local[2]}${local[3] ?? ':00'}+05:30` : stamp;
    const ms = Date.parse(iso);
    if (Number.isNaN(ms)) return void errors.push(`Line ${i + 1}: "${stamp}" is not a time.`);
    rows.push({ code, at: new Date(ms).toISOString() });
  });
  return { rows, errors };
}
