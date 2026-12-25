// HR core (A23, spec M10 leave): leave types, balances (opening + adjustments + accrual − approved − pending, all in
// half-days), apply (LEAVE_BALANCE when short), approve / reject by someone else, cancel, year-end carry-forward.
import { audit } from '../../lib/audit.js';
import { conflict, forbidden, notFound, unprocessable } from '../../lib/errors.js';
import { prisma, type Tx } from '../../lib/prisma.js';
import { addDays } from '../../lib/time.js';
import { userNames } from '../users/service.js';
import {
  brief,
  day,
  daysToHalf,
  dbDay,
  employeeNotFound,
  halfToDays,
  isUnique,
  isWorking,
  iso,
  isoOrNull,
  lockEmployee,
  person,
  today,
  TX,
  type In,
  type Meta,
} from './common.js';
import { accruedHalfDays, availableHalfDays, carryForward, requestHalfDays } from './rules.js';
import type * as S from './schemas.js';

type TypeRow = Awaited<ReturnType<typeof prisma.hrLeaveType.findFirstOrThrow>>;
const typeView = (t: TypeRow) => ({
  id: t.id,
  code: t.code,
  name: t.name,
  paid: t.paid,
  accrual: t.accrual,
  annualDays: halfToDays(t.annualHalfDays),
  carryMaxDays: halfToDays(t.carryMaxHalfDays),
  unlimited: t.unlimited,
  noticeDays: t.noticeDays,
  isActive: t.isActive,
});

export async function listLeaveTypes() {
  const rows = await prisma.hrLeaveType.findMany({ orderBy: { code: 'asc' } });
  return rows.map(typeView);
}

export async function createLeaveType(input: In<typeof S.CreateLeaveType>, meta: Meta) {
  try {
    return await prisma.$transaction(async (tx) => {
      const t = await tx.hrLeaveType.create({
        data: {
          code: input.code,
          name: input.name,
          paid: input.paid,
          accrual: input.accrual,
          annualHalfDays: daysToHalf(input.annualDays),
          carryMaxHalfDays: daysToHalf(input.carryMaxDays),
          unlimited: input.unlimited,
          noticeDays: input.noticeDays,
        },
      });
      await audit(tx, {
        ...meta,
        action: 'create',
        entity: 'hr_leave_type',
        entityId: t.id,
        after: typeView(t),
      });
      return typeView(t);
    });
  } catch (err) {
    if (isUnique(err)) throw conflict('LEAVE_TYPE_EXISTS', `Leave type ${input.code} already exists.`);
    throw err;
  }
}

export async function updateLeaveType(id: string, input: In<typeof S.UpdateLeaveType>, meta: Meta) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.hrLeaveType.findUnique({ where: { id } });
    if (!before) throw notFound('LEAVE_TYPE_NOT_FOUND', 'Leave type not found.');
    const after = await tx.hrLeaveType.update({
      where: { id },
      data: {
        name: input.name,
        annualHalfDays: input.annualDays === undefined ? undefined : daysToHalf(input.annualDays),
        carryMaxHalfDays: input.carryMaxDays === undefined ? undefined : daysToHalf(input.carryMaxDays),
        noticeDays: input.noticeDays,
        isActive: input.isActive,
      },
    });
    await audit(tx, {
      ...meta,
      action: 'update',
      entity: 'hr_leave_type',
      entityId: id,
      before: typeView(before),
      after: typeView(after),
    });
    return typeView(after);
  });
}

// ---- balances ------------------------------------------------------------------------------------------------------

type BalanceNumbers = {
  type: TypeRow;
  opening: number;
  adjusted: number;
  accrued: number;
  used: number;
  pending: number;
};

/** Every leave type's balance of one employee for one year, in half-days. */
async function balancesOf(
  db: Tx,
  employeeId: string,
  year: number,
  asOf = today(),
): Promise<BalanceNumbers[]> {
  const e = await db.hrEmployee.findUnique({ where: { id: employeeId }, select: { joinDate: true } });
  if (!e) throw employeeNotFound();
  const [types, stored, requests] = await Promise.all([
    db.hrLeaveType.findMany({ orderBy: { code: 'asc' } }),
    db.hrLeaveBalance.findMany({ where: { employeeId, year } }),
    db.hrLeaveRequest.groupBy({
      by: ['leaveTypeId', 'status'],
      where: {
        employeeId,
        status: { in: ['APPROVED', 'PENDING'] },
        from: { gte: dbDay(`${year}-01-01`), lte: dbDay(`${year}-12-31`) },
      },
      _sum: { halfDays: true },
    }),
  ]);
  const sum = (typeId: string, status: string) =>
    requests.find((r) => r.leaveTypeId === typeId && r.status === status)?._sum.halfDays ?? 0;
  return types
    .map((type) => {
      const row = stored.find((b) => b.leaveTypeId === type.id);
      return {
        type,
        opening: row?.openingHalfDays ?? 0,
        adjusted: row?.adjustedHalfDays ?? 0,
        accrued: accruedHalfDays(type, year, asOf, day(e.joinDate)),
        used: sum(type.id, 'APPROVED'),
        pending: sum(type.id, 'PENDING'),
      };
    })
    .filter((b) => b.type.isActive || b.opening || b.adjusted || b.used || b.pending);
}

const balanceView = (b: BalanceNumbers, year: number) => ({
  leaveType: { id: b.type.id, code: b.type.code, name: b.type.name, unlimited: b.type.unlimited },
  year,
  opening: halfToDays(b.opening),
  adjusted: halfToDays(b.adjusted),
  accrued: halfToDays(b.accrued),
  used: halfToDays(b.used),
  pending: halfToDays(b.pending),
  available: b.type.unlimited ? 0 : halfToDays(availableHalfDays(b)),
});

export async function leaveBalances(employeeId: string, year = Number(today().slice(0, 4))) {
  return (await balancesOf(prisma, employeeId, year)).map((b) => balanceView(b, year));
}

/** HR credit / debit (comp-off earned, a correction). A debit may not take the balance below zero. */
export async function adjustLeave(employeeId: string, input: In<typeof S.AdjustLeave>, meta: Meta) {
  const half = daysToHalf(input.days);
  await prisma.$transaction(async (tx) => {
    await lockEmployee(tx, employeeId);
    const all = await balancesOf(tx, employeeId, input.year);
    const b = all.find((x) => x.type.id === input.leaveTypeId);
    if (!b) throw notFound('LEAVE_TYPE_NOT_FOUND', 'Leave type not found.');
    if (half < 0 && !b.type.unlimited && availableHalfDays(b) + half < 0) {
      throw unprocessable(
        'LEAVE_BALANCE',
        `Only ${halfToDays(availableHalfDays(b))} day(s) of ${b.type.code} left.`,
        [{ path: 'body.days', message: 'More than the balance' }],
      );
    }
    const row = await tx.hrLeaveBalance.upsert({
      where: {
        employeeId_leaveTypeId_year: { employeeId, leaveTypeId: input.leaveTypeId, year: input.year },
      },
      create: { employeeId, leaveTypeId: input.leaveTypeId, year: input.year, adjustedHalfDays: half },
      update: { adjustedHalfDays: { increment: half } },
    });
    await audit(tx, {
      ...meta,
      action: 'leave.adjust',
      entity: 'hr_employee',
      entityId: employeeId,
      before: { type: b.type.code, year: input.year, adjusted: halfToDays(b.adjusted) },
      after: {
        type: b.type.code,
        year: input.year,
        adjusted: halfToDays(row.adjustedHalfDays),
        reason: input.reason,
      },
    });
  }, TX);
  return leaveBalances(employeeId, input.year);
}

/** Year end: next year's opening for everyone on the rolls = what is left (approved leave only), capped per type. */
export async function carryForwardLeave(year: number, meta: Meta) {
  const employees = await prisma.hrEmployee.findMany({
    where: { status: { notIn: ['EXITED', 'ABSCONDED', 'OFFERED'] } },
    select: { id: true },
  });
  let count = 0;
  for (const e of employees) {
    await prisma.$transaction(async (tx) => {
      const all = await balancesOf(tx, e.id, year, `${year}-12-31`);
      const lines = all.map((b) => ({ b, opening: carryForward(b, b.type.carryMaxHalfDays) }));
      for (const { b, opening } of lines) {
        await tx.hrLeaveBalance.upsert({
          where: {
            employeeId_leaveTypeId_year: { employeeId: e.id, leaveTypeId: b.type.id, year: year + 1 },
          },
          create: { employeeId: e.id, leaveTypeId: b.type.id, year: year + 1, openingHalfDays: opening },
          update: { openingHalfDays: opening },
        });
      }
      await audit(tx, {
        ...meta,
        action: 'leave.carry_forward',
        entity: 'hr_employee',
        entityId: e.id,
        after: {
          year: year + 1,
          opening: Object.fromEntries(lines.map((l) => [l.b.type.code, halfToDays(l.opening)])),
        },
      });
    }, TX);
    count++;
  }
  return { employees: count };
}

// ---- requests ------------------------------------------------------------------------------------------------------

const requestInclude = {
  employee: { select: { id: true, empNo: true, name: true, userId: true, departmentId: true } },
  leaveType: { select: { id: true, code: true, name: true } },
} as const;
type RequestRow = Awaited<ReturnType<typeof loadRequest>>;
const loadRequest = (db: Tx, id: string) =>
  db.hrLeaveRequest.findUniqueOrThrow({ where: { id }, include: requestInclude });

async function requestViews(rows: RequestRow[]) {
  const names = await userNames(
    rows.flatMap((r) => [r.appliedById, r.decidedById]).filter((x): x is string => !!x),
  );
  return rows.map((r) => ({
    id: r.id,
    employee: brief(r.employee),
    leaveType: r.leaveType,
    from: day(r.from),
    to: day(r.to),
    halfDay: r.halfDay,
    days: halfToDays(r.halfDays),
    reason: r.reason,
    status: r.status,
    appliedBy: person(names, r.appliedById),
    decidedBy: person(names, r.decidedById),
    decidedAt: isoOrNull(r.decidedAt),
    decisionNote: r.decisionNote,
    createdAt: iso(r.createdAt),
  }));
}
const oneView = async (row: RequestRow) => (await requestViews([row]))[0]!;

const shortOf = (b: BalanceNumbers, need: number) =>
  unprocessable(
    'LEAVE_BALANCE',
    `Only ${halfToDays(Math.max(0, availableHalfDays(b)))} day(s) of ${b.type.code} available; ${halfToDays(need)} asked.`,
    [{ path: 'body.to', message: 'More than the balance' }],
  );

/**
 * Apply for leave (self-service or HR on someone's behalf). Refused: not on the rolls, an inactive type, less
 * notice than the type asks (self-service only), overlapping another request, or more than the balance (unless the
 * type is unlimited, LOP). The employee row is locked so two requests at once cannot both spend the same days.
 */
export async function applyLeave(
  employeeId: string,
  input: In<typeof S.ApplyLeave>,
  actor: { id: string; self: boolean },
  meta: Meta,
) {
  const halfDays = requestHalfDays(input.from, input.to, input.halfDay);
  const year = Number(input.from.slice(0, 4));
  const id = await prisma.$transaction(async (tx) => {
    await lockEmployee(tx, employeeId);
    const e = await tx.hrEmployee.findUnique({ where: { id: employeeId } });
    if (!e) throw employeeNotFound();
    if (!isWorking(e.status))
      throw conflict('EMPLOYEE_NOT_ACTIVE', `${e.name} is ${e.status.toLowerCase()}.`);
    const type = await tx.hrLeaveType.findUnique({ where: { id: input.leaveTypeId } });
    if (!type?.isActive) {
      throw unprocessable('LEAVE_TYPE_NOT_FOUND', 'Choose an active leave type.', [
        { path: 'body.leaveTypeId', message: 'Not found' },
      ]);
    }
    if (actor.self && type.noticeDays > 0 && input.from < addDays(today(), type.noticeDays)) {
      throw unprocessable('LEAVE_NOTICE', `${type.code} needs ${type.noticeDays} day(s) notice.`, [
        { path: 'body.from', message: `At least ${type.noticeDays} day(s) ahead` },
      ]);
    }
    const clash = await tx.hrLeaveRequest.findFirst({
      where: {
        employeeId,
        status: { in: ['PENDING', 'APPROVED'] },
        from: { lte: dbDay(input.to) },
        to: { gte: dbDay(input.from) },
      },
    });
    if (clash) {
      throw conflict('LEAVE_OVERLAP', `Already has leave from ${day(clash.from)} to ${day(clash.to)}.`);
    }
    if (!type.unlimited) {
      const b = (await balancesOf(tx, employeeId, year)).find((x) => x.type.id === type.id)!;
      if (availableHalfDays(b) < halfDays) throw shortOf(b, halfDays);
    }
    const row = await tx.hrLeaveRequest.create({
      data: {
        employeeId,
        leaveTypeId: type.id,
        from: dbDay(input.from),
        to: dbDay(input.to),
        halfDay: input.halfDay,
        halfDays,
        reason: input.reason,
        appliedById: actor.id,
      },
    });
    await audit(tx, {
      ...meta,
      action: 'leave.apply',
      entity: 'hr_leave_request',
      entityId: row.id,
      after: {
        employee: e.empNo,
        type: type.code,
        from: input.from,
        to: input.to,
        days: halfToDays(halfDays),
      },
    });
    return row.id;
  }, TX);
  return oneView(await loadRequest(prisma, id));
}

/** Approve (the balance is checked again) or reject; nobody decides their own leave. */
export async function decideLeave(id: string, input: In<typeof S.Decide>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const r = await tx.hrLeaveRequest.findUnique({ where: { id }, include: requestInclude });
    if (!r) throw notFound('LEAVE_NOT_FOUND', 'Leave request not found.');
    await lockEmployee(tx, r.employeeId);
    const current = await loadRequest(tx, id);
    if (current.status !== 'PENDING')
      throw conflict('LEAVE_NOT_PENDING', `This request is ${current.status.toLowerCase()}.`);
    if (r.employee.userId === meta.actorId || r.appliedById === meta.actorId) {
      throw conflict('SELF_APPROVAL', 'Someone else must decide your own leave request.');
    }
    if (input.approve) {
      const type = await tx.hrLeaveType.findUniqueOrThrow({ where: { id: r.leaveTypeId } });
      if (!type.unlimited) {
        // this request is still counted as pending, so available ≥ 0 means it fits
        const b = (await balancesOf(tx, r.employeeId, r.from.getUTCFullYear())).find(
          (x) => x.type.id === type.id,
        )!;
        if (availableHalfDays(b) < 0) throw shortOf({ ...b, pending: b.pending - r.halfDays }, r.halfDays);
      }
    }
    const status = input.approve ? 'APPROVED' : 'REJECTED';
    await tx.hrLeaveRequest.update({
      where: { id },
      data: { status, decidedById: meta.actorId, decidedAt: new Date(), decisionNote: input.note ?? null },
    });
    await audit(tx, {
      ...meta,
      action: input.approve ? 'leave.approve' : 'leave.reject',
      entity: 'hr_leave_request',
      entityId: id,
      before: { status: 'PENDING' },
      after: { status, note: input.note ?? null },
    });
  }, TX);
  return oneView(await loadRequest(prisma, id));
}

/** Cancel: the applicant while pending or before it starts; HR (hr.employee.manage) at any time. */
export async function cancelLeave(
  id: string,
  reason: string,
  actor: { id: string; canManage: boolean },
  meta: Meta,
) {
  await prisma.$transaction(async (tx) => {
    const r = await tx.hrLeaveRequest.findUnique({ where: { id }, include: requestInclude });
    if (!r) throw notFound('LEAVE_NOT_FOUND', 'Leave request not found.');
    if (r.status !== 'PENDING' && r.status !== 'APPROVED') {
      throw conflict('LEAVE_NOT_CANCELLABLE', `This request is ${r.status.toLowerCase()}.`);
    }
    const own = r.employee.userId === actor.id;
    if (!actor.canManage) {
      if (!own) throw forbidden('PERMISSION_DENIED', 'Only the applicant or HR can cancel this leave.');
      if (r.status === 'APPROVED' && day(r.from) <= today()) {
        throw conflict('LEAVE_STARTED', 'This leave has started; ask HR to cancel it.');
      }
    }
    await tx.hrLeaveRequest.update({ where: { id }, data: { status: 'CANCELLED', decisionNote: reason } });
    await audit(tx, {
      ...meta,
      action: 'leave.cancel',
      entity: 'hr_leave_request',
      entityId: id,
      before: { status: r.status },
      after: { status: 'CANCELLED', reason },
    });
  });
  return oneView(await loadRequest(prisma, id));
}

export async function listLeave(q: In<typeof S.LeaveListQuery>) {
  const where = {
    ...(q.status ? { status: q.status } : {}),
    ...(q.employeeId ? { employeeId: q.employeeId } : {}),
    ...(q.departmentId ? { employee: { departmentId: q.departmentId } } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.hrLeaveRequest.findMany({
      where,
      include: requestInclude,
      orderBy: [{ from: q.status === 'PENDING' ? 'asc' : 'desc' }, { createdAt: 'desc' }],
      skip: (q.page - 1) * q.pageSize,
      take: q.pageSize,
    }),
    prisma.hrLeaveRequest.count({ where }),
  ]);
  return { items: await requestViews(rows), total, page: q.page, pageSize: q.pageSize };
}

/** The latest requests of one employee (self-service). */
export async function leaveRequestsOf(employeeId: string, take = 20) {
  const rows = await prisma.hrLeaveRequest.findMany({
    where: { employeeId },
    include: requestInclude,
    orderBy: { from: 'desc' },
    take,
  });
  return requestViews(rows);
}

/** Exit: pending / approved leave after the last working day is cancelled. */
export async function cancelLeaveAfter(tx: Tx, employeeId: string, lastDay: string) {
  return tx.hrLeaveRequest.updateMany({
    where: { employeeId, status: { in: ['PENDING', 'APPROVED'] }, from: { gt: dbDay(lastDay) } },
    data: { status: 'CANCELLED', decisionNote: 'Exit' },
  });
}
