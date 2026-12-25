// Assets (A22, spec M11 biomedical): pure rules for ticket priority, the PPM / calibration schedule and uptime.
// Dates are YYYY-MM-DD strings (calendar days, no time zone), times are Date.

export type Criticality = 'CRITICAL' | 'HIGH' | 'NORMAL';
export type Priority = 'P1' | 'P2' | 'P3';

/** A breakdown's priority comes from the device: CRITICAL → P1 (30 min response, BR-18), HIGH → P2, NORMAL → P3. */
export const priorityOf = (c: Criticality): Priority => (c === 'CRITICAL' ? 'P1' : c === 'HIGH' ? 'P2' : 'P3');

/** `date` plus whole months; a day past the end of the month falls back to its last day (31-01 + 1 → 28/29-02). */
export function addMonths(date: string, months: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const first = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(d, last));
  return first.toISOString().slice(0, 10);
}

/**
 * Due dates of a plan inside [from, to]: its next due date, then every `months` after it. Dates before `from`
 * (overdue) are not repeated: only the plan's own next due date can be overdue, and it is returned when ≤ to.
 */
export function scheduleIn(plan: { nextDue: string; months: number }, from: string, to: string): string[] {
  const out: string[] = [];
  let due = plan.nextDue;
  if (due <= to && due < from) out.push(due);
  for (let i = 0; due <= to && i < 500; i++) {
    if (due >= from) out.push(due);
    due = addMonths(plan.nextDue, plan.months * (i + 1));
  }
  return out;
}

/**
 * After a job done on `doneOn` for the visit due on `dueOn`, the next due date keeps the calendar: dueOn plus whole
 * cycles until it is after doneOn (a late job does not push every later visit back; an early one does not skip one).
 */
export function nextDueAfter(dueOn: string, doneOn: string, months: number): string {
  let k = 1;
  let next = addMonths(dueOn, months);
  while (next <= doneOn && k < 500) next = addMonths(dueOn, months * ++k);
  return next;
}

/**
 * Uptime of one asset over [from, to): the minutes covered by its downtime periods (an open period runs to `now`),
 * clipped to the window; overlapping periods count once.
 */
export function uptime(
  periods: readonly { from: Date; to: Date | null }[],
  from: Date,
  to: Date,
  now: Date,
): { downMinutes: number; uptimePct: number } {
  const end = Math.min(to.getTime(), now.getTime());
  const windowMs = Math.max(0, end - from.getTime());
  const clipped = periods
    .map((p) => [Math.max(p.from.getTime(), from.getTime()), Math.min((p.to ?? now).getTime(), end)] as const)
    .filter(([a, b]) => b > a)
    .sort((a, b) => a[0] - b[0]);
  let down = 0;
  let cursor = -Infinity;
  for (const [a, b] of clipped) {
    const start = Math.max(a, cursor);
    if (b > start) down += b - start;
    cursor = Math.max(cursor, b);
  }
  const downMinutes = Math.round(down / 60_000);
  const uptimePct = windowMs === 0 ? 100 : Math.round(((windowMs - down) / windowMs) * 10_000) / 100;
  return { downMinutes, uptimePct };
}

/** Mean time to repair in minutes over resolved tickets (reported → resolved); null when none. */
export function mttrMinutes(tickets: readonly { reportedAt: Date; resolvedAt: Date }[]): number | null {
  if (!tickets.length) return null;
  const total = tickets.reduce((s, t) => s + (t.resolvedAt.getTime() - t.reportedAt.getTime()), 0);
  return Math.round(total / tickets.length / 60_000);
}
