// Pure inpatient pharmacy rules (spec M05 IP parts, step A13): no database, so each is unit-tested on its own.
// Dates are IST calendar days as 'YYYY-MM-DD' strings (they compare correctly as text).
import { assertPaise } from '../../lib/money.js';
import { addDays, dateIST, hhmmToMinute, istInstant, minuteOfDayIST } from '../../lib/time.js';

/** Dose units that are counted in stock units one for one (a dose of "2 tab" takes 2 tablets). */
const COUNTED_UNITS = new Set([
  'tab',
  'tabs',
  'tablet',
  'tablets',
  'cap',
  'caps',
  'capsule',
  'capsules',
  'vial',
  'vials',
  'amp',
  'amps',
  'ampoule',
  'ampoules',
  'sachet',
  'sachets',
  'suppository',
  'patch',
  'bag',
  'bottle',
  'unit dose',
]);

/**
 * Stock units per dose suggested when the pharmacist verifies an order: the dose itself for counted units
 * (tablets, capsules, vials …, rounded up: half a tablet still takes one), else 1 (an injection of 500 mg is one vial;
 * the pharmacist corrects it when a dose needs more). Always 1–100.
 */
export function defaultUnitsPerDose(dose: number, doseUnit: string): number {
  if (!COUNTED_UNITS.has(doseUnit.trim().toLowerCase())) return 1;
  return Math.min(100, Math.max(1, Math.ceil(dose - 1e-9)));
}

/**
 * Spec FEFO rule 1 for inpatients: a batch must still be in date `bufferDays` after the course ends (or after today
 * when the course has no end / already ended). Expiry and dates are 'YYYY-MM-DD'.
 */
export function usableForCourse(expiry: string, today: string, courseEnd: string | null, bufferDays: number) {
  const last = courseEnd && courseEnd > today ? courseEnd : today;
  return expiry > addDays(last, bufferDays);
}

/** STAT clock (spec BR-09): minutes waiting since the order, escalate at `escalate`, late after `target`. */
export function statClock(orderedAt: Date, now: Date, limits: { escalate: number; target: number }) {
  const waitingMinutes = Math.max(0, Math.floor((now.getTime() - orderedAt.getTime()) / 60_000));
  return {
    waitingMinutes,
    escalate: waitingMinutes >= limits.escalate,
    overTarget: waitingMinutes > limits.target,
  };
}

/** Worklist order: oldest first (the order waiting longest is at the top), ties by order no. */
export function byWaiting<T extends { orderedAt: Date; orderNo: string }>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) =>
    a.orderedAt.getTime() === b.orderedAt.getTime()
      ? a.orderNo.localeCompare(b.orderNo)
      : a.orderedAt.getTime() - b.orderedAt.getTime(),
  );
}

/**
 * The 24-hour cart fill window for a day (spec F5): from that day's cut-off (IST) for 24 hours. The supply is for the
 * doses due in it. `date` is the cart fill day ('YYYY-MM-DD').
 */
export function cartFillWindow(date: string, cutoff: string): { from: Date; to: Date } {
  const from = istInstant(date, hhmmToMinute(cutoff));
  return { from, to: new Date(from.getTime() + 24 * 3_600_000) };
}

/** The most recent cut-off at or before `now` (orders written after it are "new orders", BR-10). */
export function lastCutoff(now: Date, cutoff: string): Date {
  const today = dateIST(now);
  const minute = hhmmToMinute(cutoff);
  return minuteOfDayIST(now) >= minute ? istInstant(today, minute) : istInstant(addDays(today, -1), minute);
}

/**
 * How many units the cart fill sends for one order (spec F5 "doses − what is left in the ward"): units for the doses
 * due in the window minus what is still on the ward (received − given − returned, never below 0); never below 0.
 */
export function cartFillQty(o: {
  dosesInWindow: number;
  unitsPerDose: number;
  received: number;
  givenDoses: number;
  returned: number;
}): number {
  const need = o.dosesInWindow * o.unitsPerDose;
  const left = Math.max(0, o.received - o.givenDoses * o.unitsPerDose - o.returned);
  return Math.max(0, need - left);
}

/**
 * The charge rate (before GST, per unit) for an inpatient issue at MRP: MRP includes GST, so the rate is worked back
 * (half up to the paisa), the same way a pharmacy bill line works its GST back.
 */
export function rateFromMrp(mrp: number, gstRateBp: number): number {
  assertPaise(mrp, 'MRP');
  return Math.floor((mrp * 10_000 * 2 + (10_000 + gstRateBp)) / (2 * (10_000 + gstRateBp)));
}

/** Par level shortfall (spec W5): what tops each item back up to its par (0 when at or above it). */
export function parShortfall(
  par: readonly { itemId: string; parQty: number }[],
  onHand: Map<string, number>,
) {
  return par
    .map((p) => ({ itemId: p.itemId, parQty: p.parQty, onHand: onHand.get(p.itemId) ?? 0 }))
    .map((p) => ({ ...p, qty: Math.max(0, p.parQty - p.onHand) }))
    .filter((p) => p.qty > 0);
}

/** Controlled drugs (spec BR-08): Schedule X and NDPS issues and wastage need a second person's sign. */
export const needsWitness = (schedule: string) => schedule === 'X' || schedule === 'NDPS';
/** Drugs that have a register (spec W8). */
export const REGISTER_SCHEDULES = ['H1', 'X', 'NDPS'] as const;
export type RegisterType = (typeof REGISTER_SCHEDULES)[number];
