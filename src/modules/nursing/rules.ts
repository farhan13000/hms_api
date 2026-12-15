// Pure nursing rules (no database): the MAR dose schedule, NEWS2, the Morse fall and Braden pressure-sore scores,
// the intake / output balance and the shift of a time. Unit-tested without Neon (rules.test.ts).
import { addDays, dateIST, hhmmToMinute, istInstant, minuteOfDayIST } from '../../lib/time.js';
import { parseFrequency } from '../emr/rules.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

// ---- order frequency ---------------------------------------------------------------------------------------------

/**
 * How often a medication order is given:
 * - SLOTS: "1-0-1", "1-1-1-1", "BD", "TDS", "HS" … (A09 notation): units per time of day
 * - EVERY: "Q4H", "Q6H", "Q8H", "Q12H", "Q24H": every N hours from the start
 * - STAT: once, at the start
 * - PRN: when needed ("SOS", "PRN"): nothing is scheduled; each dose is recorded when given
 */
export type OrderFrequency =
  | { kind: 'SLOTS'; text: string; slots: number[] }
  | { kind: 'EVERY'; text: string; hours: number }
  | { kind: 'STAT'; text: 'STAT' }
  | { kind: 'PRN'; text: 'SOS' };

const EVERY_HOURS = new Set([1, 2, 3, 4, 6, 8, 12, 24]);

/** Reads what the doctor typed; null when it cannot be read (422 with the field). */
export function parseOrderFrequency(input: string): OrderFrequency | null {
  const raw = input.trim().toUpperCase().replace(/\s+/g, '');
  const q = /^Q(\d{1,2})H$/.exec(raw);
  if (q) {
    const hours = Number(q[1]);
    return EVERY_HOURS.has(hours) ? { kind: 'EVERY', text: `Q${hours}H`, hours } : null;
  }
  const f = parseFrequency(raw);
  if (!f) return null;
  if (f.prn) return { kind: 'PRN', text: 'SOS' };
  if (!f.slots) return { kind: 'STAT', text: 'STAT' };
  return { kind: 'SLOTS', text: f.text, slots: f.slots };
}

// ---- MAR schedule ------------------------------------------------------------------------------------------------

export type SlotTimes = { three: readonly string[]; four: readonly string[] };
export type PlannedDose = { at: Date; dose: number };

/** Longest stretch a schedule is generated for in one go (a longer course is topped up as it runs). */
export const MAX_SCHEDULE_DAYS = 30;
/** An order with no end gets this much ahead, topped up whenever the MAR is read. */
export const OPEN_HORIZON_HOURS = 48;

/** When the order's doses end: its stop time, else start + duration days, else null (open-ended). */
export function courseEnd(o: {
  startAt: Date;
  stopAt?: Date | null;
  durationDays?: number | null;
}): Date | null {
  if (o.stopAt) return o.stopAt;
  if (o.durationDays) return new Date(o.startAt.getTime() + o.durationDays * DAY);
  return null;
}

/**
 * The window the MAR should hold doses for, as of `now`: the whole course up to 30 days from the start, or for an
 * open-ended order up to 48 h past now (never past 30 days ahead of now).
 */
export function scheduleWindow(
  o: { startAt: Date; stopAt?: Date | null; durationDays?: number | null },
  now: Date,
): { from: Date; to: Date } {
  const end = courseEnd(o);
  const horizon = new Date(Math.max(now.getTime(), o.startAt.getTime()) + OPEN_HORIZON_HOURS * HOUR);
  const cap = new Date(Math.max(now.getTime(), o.startAt.getTime()) + MAX_SCHEDULE_DAYS * DAY);
  const to = end ? new Date(Math.min(end.getTime(), cap.getTime())) : horizon;
  return { from: o.startAt, to };
}

/**
 * The planned doses of an order inside [from, to): each with its time and the amount due then
 * (dose × the slot's units for a "1-0-1" style frequency). Deterministic, so generating twice gives the same times
 * (the database's unique (order, time) then skips the ones already there).
 * - SLOTS: every IST day, at the configured clock time of each non-zero slot
 * - EVERY: start, start + N h, …
 * - STAT: the start only (when inside the window)
 * - PRN: none
 */
export function marSchedule(
  freq: OrderFrequency,
  dose: number,
  window: { from: Date; to: Date },
  slotTimes: SlotTimes,
  startAt: Date = window.from,
): PlannedDose[] {
  const { from, to } = window;
  if (to <= from) return [];
  const inside = (t: Date) => t >= from && t < to && t >= startAt;
  const out: PlannedDose[] = [];
  switch (freq.kind) {
    case 'PRN':
      return [];
    case 'STAT':
      return inside(startAt) ? [{ at: startAt, dose }] : [];
    case 'EVERY': {
      const step = freq.hours * HOUR;
      const first = Math.max(0, Math.ceil((from.getTime() - startAt.getTime()) / step));
      for (let t = startAt.getTime() + first * step; t < to.getTime(); t += step) {
        out.push({ at: new Date(t), dose });
      }
      return out;
    }
    case 'SLOTS': {
      const times = (freq.slots.length === 4 ? slotTimes.four : slotTimes.three).map(hhmmToMinute);
      const lastDay = dateIST(to);
      for (let day = dateIST(from); day <= lastDay; day = addDays(day, 1)) {
        freq.slots.forEach((units, i) => {
          if (!units) return;
          const at = istInstant(day, times[i]!);
          if (inside(at)) out.push({ at, dose: roundDose(dose * units) });
        });
      }
      return out.sort((a, b) => a.at.getTime() - b.at.getTime());
    }
  }
}

const roundDose = (n: number) => Math.round(n * 1000) / 1000;

/** A planned dose's state on the MAR at `now` (DUE ones only): due soon, due now, overdue or missed. */
export function doseTiming(
  scheduledAt: Date,
  now: Date,
  windowMinutes: number,
): 'UPCOMING' | 'DUE_NOW' | 'OVERDUE' | 'MISSED' {
  const diff = (now.getTime() - scheduledAt.getTime()) / 60_000;
  if (diff < -windowMinutes) return 'UPCOMING';
  if (diff <= windowMinutes) return 'DUE_NOW';
  // a dose still not given after 4 windows has been missed (the next one is usually due by then)
  if (diff <= windowMinutes * 4) return 'OVERDUE';
  return 'MISSED';
}

/** Given outside ± the window: late (or early) and needs a reason. */
export const outsideWindow = (scheduledAt: Date, givenAt: Date, windowMinutes: number) =>
  Math.abs(givenAt.getTime() - scheduledAt.getTime()) > windowMinutes * 60_000;

// ---- NEWS2 (Royal College of Physicians, 2017; SpO2 scale 1) ------------------------------------------------------

export type News2Input = {
  respRate?: number | null;
  spo2?: number | null;
  onOxygen?: boolean | null;
  bpSystolic?: number | null;
  pulse?: number | null;
  /** A = alert; C = new confusion, V = voice, P = pain, U = unresponsive */
  consciousness?: string | null;
  temperatureF?: number | null;
};

export type News2 = {
  score: number;
  /** a single parameter scored 3 */
  redScore: boolean;
  /** LOW 0–4 (LOW_MEDIUM when any one parameter is 3), MEDIUM 5–6, HIGH 7+ */
  risk: 'LOW' | 'LOW_MEDIUM' | 'MEDIUM' | 'HIGH';
};

const band = (v: number, bands: [number, number][]): number => {
  for (const [upTo, points] of bands) if (v <= upTo) return points;
  return bands[bands.length - 1]![1];
};

/** NEWS2, or null when a parameter is missing (a partial set is not scored). */
export function news2(v: News2Input): News2 | null {
  const { respRate, spo2, onOxygen, bpSystolic, pulse, consciousness, temperatureF } = v;
  if (
    respRate == null ||
    spo2 == null ||
    onOxygen == null ||
    bpSystolic == null ||
    pulse == null ||
    !consciousness ||
    temperatureF == null
  ) {
    return null;
  }
  const tempC = Math.round((((temperatureF - 32) * 5) / 9) * 10) / 10;
  const parts = [
    band(respRate, [
      [8, 3],
      [11, 1],
      [20, 0],
      [24, 2],
      [Infinity, 3],
    ]),
    band(spo2, [
      [91, 3],
      [93, 2],
      [95, 1],
      [Infinity, 0],
    ]),
    onOxygen ? 2 : 0,
    band(bpSystolic, [
      [90, 3],
      [100, 2],
      [110, 1],
      [219, 0],
      [Infinity, 3],
    ]),
    band(pulse, [
      [40, 3],
      [50, 1],
      [90, 0],
      [110, 1],
      [130, 2],
      [Infinity, 3],
    ]),
    consciousness.toUpperCase() === 'A' ? 0 : 3,
    band(tempC, [
      [35.0, 3],
      [36.0, 1],
      [38.0, 0],
      [39.0, 1],
      [Infinity, 2],
    ]),
  ];
  const score = parts.reduce((a, b) => a + b, 0);
  const redScore = parts.includes(3);
  const risk = score >= 7 ? 'HIGH' : score >= 5 ? 'MEDIUM' : redScore ? 'LOW_MEDIUM' : 'LOW';
  return { score, redScore, risk };
}

// ---- Morse fall scale ---------------------------------------------------------------------------------------------

export type MorseInput = {
  historyOfFalling: boolean;
  secondaryDiagnosis: boolean;
  ambulatoryAid: 'NONE' | 'CRUTCHES_CANE_WALKER' | 'FURNITURE';
  ivOrHeparinLock: boolean;
  gait: 'NORMAL' | 'WEAK' | 'IMPAIRED';
  mentalStatus: 'ORIENTED' | 'FORGETS_LIMITATIONS';
};

/** Morse fall score 0–125: LOW 0–24, MODERATE 25–44, HIGH 45+. */
export function morse(m: MorseInput): { score: number; level: 'LOW' | 'MODERATE' | 'HIGH' } {
  const score =
    (m.historyOfFalling ? 25 : 0) +
    (m.secondaryDiagnosis ? 15 : 0) +
    { NONE: 0, CRUTCHES_CANE_WALKER: 15, FURNITURE: 30 }[m.ambulatoryAid] +
    (m.ivOrHeparinLock ? 20 : 0) +
    { NORMAL: 0, WEAK: 10, IMPAIRED: 20 }[m.gait] +
    (m.mentalStatus === 'FORGETS_LIMITATIONS' ? 15 : 0);
  return { score, level: score >= 45 ? 'HIGH' : score >= 25 ? 'MODERATE' : 'LOW' };
}

// ---- Braden scale -------------------------------------------------------------------------------------------------

/** Each 1 (worst) to 4 (best); friction 1 to 3. */
export type BradenInput = {
  sensoryPerception: number;
  moisture: number;
  activity: number;
  mobility: number;
  nutrition: number;
  frictionShear: number;
};

/** Braden score 6–23 (lower = higher risk): SEVERE ≤9, HIGH 10–12, MODERATE 13–14, MILD 15–18, NONE 19+. */
export function braden(b: BradenInput): {
  score: number;
  level: 'SEVERE' | 'HIGH' | 'MODERATE' | 'MILD' | 'NONE';
} {
  const score = b.sensoryPerception + b.moisture + b.activity + b.mobility + b.nutrition + b.frictionShear;
  const level =
    score <= 9 ? 'SEVERE' : score <= 12 ? 'HIGH' : score <= 14 ? 'MODERATE' : score <= 18 ? 'MILD' : 'NONE';
  return { score, level };
}

// ---- intake / output -----------------------------------------------------------------------------------------------

export type IoEntry = { direction: 'INTAKE' | 'OUTPUT'; kind: string; volumeMl: number; at: Date };
export type IoDay = {
  /** the IST date the I/O day starts on */
  day: string;
  intakeMl: number;
  outputMl: number;
  balanceMl: number;
  byKind: Record<string, number>;
};

/** The I/O day an entry belongs to: a day runs from dayStart (HH:mm IST) to the same time next day. */
export function ioDayOf(at: Date, dayStart: string): string {
  const day = dateIST(at);
  return minuteOfDayIST(at) < hhmmToMinute(dayStart) ? addDays(day, -1) : day;
}

/** Totals per I/O day, newest day first. */
export function ioBalance(entries: readonly IoEntry[], dayStart: string): IoDay[] {
  const days = new Map<string, IoDay>();
  for (const e of entries) {
    const day = ioDayOf(e.at, dayStart);
    const d = days.get(day) ?? { day, intakeMl: 0, outputMl: 0, balanceMl: 0, byKind: {} };
    if (e.direction === 'INTAKE') d.intakeMl += e.volumeMl;
    else d.outputMl += e.volumeMl;
    d.balanceMl = d.intakeMl - d.outputMl;
    const key = `${e.direction}:${e.kind}`;
    d.byKind[key] = (d.byKind[key] ?? 0) + e.volumeMl;
    days.set(day, d);
  }
  return [...days.values()].sort((a, b) => (a.day < b.day ? 1 : -1));
}

// ---- shifts and late entries ---------------------------------------------------------------------------------------

export type ShiftStarts = { morning: string; evening: string; night: string };

/** The shift a time falls in. */
export function shiftAt(at: Date, starts: ShiftStarts): 'MORNING' | 'EVENING' | 'NIGHT' {
  const m = minuteOfDayIST(at);
  const morning = hhmmToMinute(starts.morning);
  const evening = hhmmToMinute(starts.evening);
  const night = hhmmToMinute(starts.night);
  if (m >= morning && m < evening) return 'MORNING';
  if (m >= evening && m < night) return 'EVENING';
  return 'NIGHT';
}

/** Spec BR-02: a note written more than an hour after the event is a late entry. */
export const LATE_ENTRY_MINUTES = 60;
export const isLateEntry = (eventAt: Date, writtenAt: Date) =>
  writtenAt.getTime() - eventAt.getTime() > LATE_ENTRY_MINUTES * 60_000;
