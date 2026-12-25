// HR core (A23): helpers shared by the HR service files (employees, roster / attendance, leave).
import type { z } from 'zod';
import { Prisma } from '../../generated/prisma/client.js';
import { notFound } from '../../lib/errors.js';
import { prisma, type Tx } from '../../lib/prisma.js';
import { dateIST, dbDateToString, stringToDbDate } from '../../lib/time.js';
import { datesIn } from './rules.js';

export type In<T extends z.ZodType> = z.output<T>;
export type Meta = { actorId: string; ip?: string | null; requestId?: string | null };

export const TX = { maxWait: 10_000, timeout: 30_000 } as const;
export const iso = (d: Date) => d.toISOString();
export const isoOrNull = (d: Date | null) => (d ? d.toISOString() : null);
export const day = (d: Date) => dbDateToString(d);
export const dayOrNull = (d: Date | null) => (d ? dbDateToString(d) : null);
export const dbDay = (s: string) => stringToDbDate(s);
export const today = () => dateIST();
export const isUnique = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
export const person = (names: Map<string, string>, id: string | null) =>
  id ? { id, name: names.get(id) ?? '-' } : null;
export const halfToDays = (h: number) => h / 2;
export const daysToHalf = (d: number) => Math.round(d * 2);

export const employeeNotFound = () => notFound('EMPLOYEE_NOT_FOUND', 'Employee not found.');
export const brief = (e: { id: string; empNo: string; name: string }) => ({
  id: e.id,
  empNo: e.empNo,
  name: e.name,
});

/** Statuses of someone who has joined and is still on the rolls (may be rostered, apply leave, punch). */
export const WORKING = ['PROBATION', 'CONFIRMED', 'NOTICE'] as const;
export const isWorking = (s: string) => (WORKING as readonly string[]).includes(s);
/** Off the rolls or suspended: no clinical work, no sign-in. */
export const INACTIVE = ['EXITED', 'SUSPENDED', 'ABSCONDED'] as const;
export const isInactive = (s: string) => (INACTIVE as readonly string[]).includes(s);

/** The employee linked to a sign-in (self-service), or 404 NOT_AN_EMPLOYEE. */
export async function employeeOfUser(userId: string) {
  const e = await prisma.hrEmployee.findUnique({ where: { userId } });
  if (!e) throw notFound('NOT_AN_EMPLOYEE', 'Your sign-in is not linked to an employee record.');
  return e;
}

/** Locks the employee row for the rest of the transaction (leave balance checks cannot race). */
export async function lockEmployee(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT id FROM hr_employees WHERE id = ${id}::uuid FOR UPDATE`;
}

export type LeaveDay = { code: string; half: boolean };
/** Approved leave per employee per date inside [from, to]. */
export async function approvedLeave(
  employeeIds: readonly string[],
  from: string,
  to: string,
  db: Tx = prisma,
) {
  const out = new Map<string, Map<string, LeaveDay>>();
  if (!employeeIds.length) return out;
  const rows = await db.hrLeaveRequest.findMany({
    where: {
      employeeId: { in: [...new Set(employeeIds)] },
      status: 'APPROVED',
      from: { lte: dbDay(to) },
      to: { gte: dbDay(from) },
    },
    include: { leaveType: { select: { code: true } } },
  });
  for (const r of rows) {
    const map = out.get(r.employeeId) ?? new Map<string, LeaveDay>();
    for (const d of datesIn(day(r.from), day(r.to))) {
      if (d >= from && d <= to) map.set(d, { code: r.leaveType.code, half: r.halfDay });
    }
    out.set(r.employeeId, map);
  }
  return out;
}
