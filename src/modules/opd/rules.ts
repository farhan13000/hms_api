// Pure OPD rules (no database): slots from a schedule, the token day, token labels, fees and the queue order.
// The service feeds them rows; the unit tests in rules.test.ts check them without Neon.
import { addDays, dateIST, hhmmToMinute, minuteOfDayIST } from '../../lib/time.js';

// ---- slots ------------------------------------------------------------------------------------------------------

/** One OPD session on a date: a weekly schedule row, or an extra session from the exceptions. */
export type Session = {
  id: string;
  kind: 'WEEKLY' | 'EXTRA';
  startMinute: number;
  endMinute: number;
  slotMinutes: number;
  maxPatients: number;
  room: string | null;
};
/** A leave on that date: no times = the whole day. */
export type Leave = { startMinute: number | null; endMinute: number | null };

/** Slot start times of a session: every slotMinutes from the start, while the whole slot fits before the end. */
export function slotStarts(s: Pick<Session, 'startMinute' | 'endMinute' | 'slotMinutes'>): number[] {
  const out: number[] = [];
  for (let m = s.startMinute; m + s.slotMinutes <= s.endMinute; m += s.slotMinutes) out.push(m);
  return out;
}

/** True when a slot [start, start + minutes) overlaps a leave. */
export function onLeave(start: number, minutes: number, leaves: readonly Leave[]): boolean {
  return leaves.some(
    (l) => l.startMinute === null || (start < (l.endMinute ?? 1440) && start + minutes > l.startMinute),
  );
}

/** The session a slot time belongs to (it must be one of the session's slot starts), or undefined. */
export function sessionOfSlot<S extends Session>(sessions: readonly S[], minute: number): S | undefined {
  return sessions.find(
    (s) =>
      minute >= s.startMinute &&
      minute + s.slotMinutes <= s.endMinute &&
      (minute - s.startMinute) % s.slotMinutes === 0,
  );
}

/** Two time ranges [a, b) and [c, d) overlap. */
export const overlaps = (a: { start: number; end: number }, b: { start: number; end: number }) =>
  a.start < b.end && b.start < a.end;

/** Sessions sorted by start time. */
export const byStart = <S extends Pick<Session, 'startMinute'>>(sessions: readonly S[]) =>
  [...sessions].sort((a, b) => a.startMinute - b.startMinute);

// ---- token day and labels ---------------------------------------------------------------------------------------

/**
 * The token day of an instant: tokens start again at 1 at opd.tokenResetTime (IST). Before that time it is still
 * the previous day's OPD, e.g. with "06:00", 05:30 IST on the 5th belongs to the 4th; with "00:00" it is the date.
 */
export function tokenDay(now: Date, resetTime: string): string {
  const today = dateIST(now);
  return minuteOfDayIST(now) < hhmmToMinute(resetTime) ? addDays(today, -1) : today;
}

/** 7 with { prefix "T", padding 3 } → "T-007"; with no prefix → "007". */
export const tokenLabel = (n: number, fmt: { prefix: string; padding: number }) => {
  const digits = String(n).padStart(fmt.padding, '0');
  return fmt.prefix ? `${fmt.prefix}-${digits}` : digits;
};

// ---- fee --------------------------------------------------------------------------------------------------------

export type FeeDoctor = { consultationFee: number; followUpFee: number; followUpDays: number };
/** The patient's latest full-fee visit with this doctor; followUpUsed when a follow-up visit already came from it. */
export type FullFeeVisit = { id: string; visitDate: string; followUpUsed: boolean };

/**
 * Spec BR-10 / step A06: a revisit to the same doctor within the doctor's follow-up days after a full-fee visit
 * pays the follow-up fee, once per full-fee visit; otherwise the consultation fee. The reason is stored on the visit.
 * Days count by date: visit on the 3rd with 7 follow-up days → follow-up fee up to and including the 10th.
 */
export function feeFor(doctor: FeeDoctor, previous: FullFeeVisit | null, visitDate: string) {
  const inWindow = !!previous && visitDate <= addDays(previous.visitDate, doctor.followUpDays);
  const [y, m, d] = previous ? previous.visitDate.split('-') : [];
  if (previous && inWindow && !previous.followUpUsed) {
    return {
      feeKind: 'FOLLOW_UP' as const,
      feePaise: doctor.followUpFee,
      followUpOfVisitId: previous.id,
      feeReason: `Follow-up of the visit on ${d}-${m}-${y} (within ${doctor.followUpDays} days)`,
    };
  }
  return {
    feeKind: 'FULL' as const,
    feePaise: doctor.consultationFee,
    followUpOfVisitId: null,
    feeReason: !previous
      ? 'Consultation fee'
      : inWindow
        ? `Consultation fee: the follow-up after the visit on ${d}-${m}-${y} was already used`
        : `Consultation fee: more than ${doctor.followUpDays} days since the visit on ${d}-${m}-${y}`,
  };
}

// ---- queue order (spec "Queue position algorithm") -------------------------------------------------------------

export type PriorityFlag = 'SENIOR' | 'CHILD' | 'PREGNANT' | 'DIVYANG' | 'EMERGENCY';
export const MAX_POSITIONS_AHEAD = 5;

/** Flags the age sets by itself at check-in: 60 or older → SENIOR, under 5 → CHILD. */
export function ageFlags(ageYears: number | null): PriorityFlag[] {
  if (ageYears === null) return [];
  if (ageYears >= 60) return ['SENIOR'];
  if (ageYears < 5) return ['CHILD'];
  return [];
}

/** Queue credit in minutes: the largest that any flag gives (flags do not add up). */
export function creditMinutes(
  flags: readonly PriorityFlag[],
  setting: { priority: number; emergency: number },
): number {
  return Math.max(0, ...flags.map((f) => (f === 'EMERGENCY' ? setting.emergency : setting.priority)));
}

/**
 * Where a checked-in patient starts in the queue (before priority): an appointment patient by the slot time, or by
 * the check-in time if more than the grace minutes late (spec BR-06); a walk-in by the check-in time. Coming early
 * does not move anyone ahead of their slot time.
 */
export function queueBase(checkedInAt: Date, slotAt: Date | null, graceMinutes: number): Date {
  if (!slotAt) return checkedInAt;
  return checkedInAt.getTime() > slotAt.getTime() + graceMinutes * 60_000 ? checkedInAt : slotAt;
}

export type QueueItem = { tokenNo: number; baseAt: Date; creditMinutes: number };

/**
 * The waiting order. Without priority it is by base time (token number on a tie). Priority moves a patient earlier
 * by their credit (sort key = base time − credit), but never more than 5 places ahead of where they would stand
 * without it (spec BR-07).
 *
 * How the cap works: the list is filled one place at a time. For place p, only patients whose place without priority
 * is p + 5 or earlier may take it; of those, the one with the smallest sort key does. The patient who would stand
 * first without priority is always allowed, so every place is filled.
 */
export function queueOrder<T extends QueueItem>(items: readonly T[]): T[] {
  const natural = [...items].sort((a, b) => a.baseAt.getTime() - b.baseAt.getTime() || a.tokenNo - b.tokenNo);
  const key = (x: T) => x.baseAt.getTime() - x.creditMinutes * 60_000;
  const remaining = natural.map((item, index) => ({ item, index }));
  const out: T[] = [];
  for (let place = 0; remaining.length; place++) {
    let best = -1;
    for (let i = 0; i < remaining.length; i++) {
      const r = remaining[i]!;
      if (r.index > place + MAX_POSITIONS_AHEAD) break; // remaining stays in natural order
      if (best < 0) {
        best = i;
        continue;
      }
      const b = remaining[best]!;
      if (key(r.item) < key(b.item) || (key(r.item) === key(b.item) && r.index < b.index)) best = i;
    }
    out.push(remaining.splice(best, 1)[0]!.item);
  }
  return out;
}
