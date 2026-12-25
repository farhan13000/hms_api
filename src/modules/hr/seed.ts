// HR core (A23): default shifts and leave types every hospital starts with (pnpm db:seed; safe to run again).
// The hospital edits them afterwards (/hr/shifts, /hr/leave-types); the seed only adds what is missing.
import type { Tx } from '../../lib/prisma.js';

// minutes from midnight IST; an end before the start ends the next day (spec: M 08-14, E 14-20, N 20-08)
const SHIFTS = [
  { code: 'M', name: 'Morning', startMinute: 480, endMinute: 840, isNight: false, isOff: false },
  { code: 'E', name: 'Evening', startMinute: 840, endMinute: 1200, isNight: false, isOff: false },
  { code: 'N', name: 'Night', startMinute: 1200, endMinute: 480, isNight: true, isOff: false },
  { code: 'G', name: 'General', startMinute: 540, endMinute: 1020, isNight: false, isOff: false },
  { code: 'OFF', name: 'Weekly off', startMinute: 0, endMinute: 0, isNight: false, isOff: true },
];

// quotas in half-days: an illustration until the hospital's leave policy is entered
const LEAVE_TYPES = [
  {
    code: 'CL',
    name: 'Casual leave',
    paid: true,
    accrual: 'MONTHLY',
    annualHalfDays: 24,
    carryMaxHalfDays: 0,
    noticeDays: 1,
  },
  {
    code: 'SL',
    name: 'Sick leave',
    paid: true,
    accrual: 'YEARLY',
    annualHalfDays: 24,
    carryMaxHalfDays: 24,
    noticeDays: 0,
  },
  {
    code: 'EL',
    name: 'Earned leave',
    paid: true,
    accrual: 'MONTHLY',
    annualHalfDays: 36,
    carryMaxHalfDays: 60,
    noticeDays: 7,
  },
  {
    code: 'ML',
    name: 'Maternity leave',
    paid: true,
    accrual: 'NONE',
    annualHalfDays: 0,
    carryMaxHalfDays: 0,
    noticeDays: 0,
  },
  {
    code: 'CO',
    name: 'Compensatory off',
    paid: true,
    accrual: 'NONE',
    annualHalfDays: 0,
    carryMaxHalfDays: 0,
    noticeDays: 0,
  },
  {
    code: 'LOP',
    name: 'Loss of pay',
    paid: false,
    accrual: 'NONE',
    annualHalfDays: 0,
    carryMaxHalfDays: 0,
    noticeDays: 0,
    unlimited: true,
  },
] as const;

/** Adds the default shifts and leave types that are missing; returns the codes created. */
export async function ensureHrDefaults(tx: Tx): Promise<string[]> {
  const created: string[] = [];
  for (const s of SHIFTS) {
    if (await tx.hrShift.findUnique({ where: { code: s.code } })) continue;
    await tx.hrShift.create({ data: s });
    created.push(`shift ${s.code}`);
  }
  for (const t of LEAVE_TYPES) {
    if (await tx.hrLeaveType.findUnique({ where: { code: t.code } })) continue;
    await tx.hrLeaveType.create({ data: { ...t } });
    created.push(`leave ${t.code}`);
  }
  return created;
}
