// Doctor schedules (weekly sessions), leave / extra sessions and the slot grid of a date.
import type { z } from 'zod';
import type { Prisma } from '../../generated/prisma/client.js';
import { audit } from '../../lib/audit.js';
import { AppError, notFound, unprocessable } from '../../lib/errors.js';
import { prisma, type Tx } from '../../lib/prisma.js';
import {
  addDays,
  dateIST,
  dbDateToString,
  hhmmToMinute,
  isoWeekday,
  minuteOfDayIST,
  minuteToHHMM,
  stringToDbDate,
} from '../../lib/time.js';
import { doctorForOpd } from '../masters/service.js';
import { byStart, onLeave, overlaps, slotStarts, type Leave, type Session } from './rules.js';
import type * as S from './schemas.js';

type In<T extends z.ZodType> = z.output<T>;
export type Meta = { actorId: string; ip?: string | null; requestId?: string | null };

const iso = (d: Date) => d.toISOString();
/** Statuses that hold a slot: a cancelled or no-show booking frees it (same rule as the partial unique index). */
export const LIVE_APPOINTMENT: Prisma.EnumOpdAppointmentStatusFilter = { notIn: ['CANCELLED', 'NO_SHOW'] };

/**
 * A transaction-scoped lock on a name: a second transaction asking for the same name waits until the first ends.
 * Used so that two counters working on the same doctor and day take turns (checks then see each other's rows).
 */
export async function lock(tx: Tx, name: string) {
  await tx.$queryRaw`SELECT 1 FROM (SELECT pg_advisory_xact_lock(hashtext(${name}))) l`;
}
/** The lock for bookings of one doctor on one date (book, reschedule, leave). */
export const lockDay = (tx: Tx, doctorId: string, date: string) => lock(tx, `opd.day:${doctorId}:${date}`);

export async function requireDoctor(id: string, opts: { active?: boolean } = {}) {
  const doctor = await doctorForOpd(id);
  if (!doctor) throw notFound('DOCTOR_NOT_FOUND', 'Doctor not found.');
  if (opts.active && !doctor.isActive) {
    throw unprocessable('DOCTOR_INACTIVE', `${doctor.name} is deactivated (or the department is).`, [
      { path: 'body.doctorId', message: 'Doctor is deactivated' },
    ]);
  }
  return doctor;
}

const overlap = (detail: string) => new AppError(409, 'SCHEDULE_OVERLAP', detail);

// ---- weekly sessions --------------------------------------------------------------------------------------------
type ScheduleRow = Prisma.OpdDoctorScheduleGetPayload<object>;
const toSchedule = (s: ScheduleRow) => ({
  id: s.id,
  doctorId: s.doctorId,
  weekday: s.weekday,
  startTime: minuteToHHMM(s.startMinute),
  endTime: minuteToHHMM(s.endMinute),
  slotMinutes: s.slotMinutes,
  maxPatients: s.maxPatients,
  room: s.room,
  isActive: s.isActive,
  updatedAt: iso(s.updatedAt),
});
const DAYS = ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

/**
 * Spec: two sessions of the same doctor never overlap, and a room is never given to two sessions at once.
 * Runs under the doctor's (and the room's) schedule lock, so two admins saving at once cannot both pass.
 */
async function assertNoOverlap(
  tx: Tx,
  s: { doctorId: string; weekday: number; startMinute: number; endMinute: number; room: string | null },
  excludeId?: string,
) {
  await lock(tx, `opd.schedule:${s.doctorId}`);
  if (s.room) await lock(tx, `opd.room:${s.room.toLowerCase()}`);
  const others = await tx.opdDoctorSchedule.findMany({
    where: {
      weekday: s.weekday,
      isActive: true,
      ...(excludeId ? { id: { not: excludeId } } : {}),
      OR: [
        { doctorId: s.doctorId },
        ...(s.room ? [{ room: { equals: s.room, mode: 'insensitive' as const } }] : []),
      ],
    },
  });
  const range = { start: s.startMinute, end: s.endMinute };
  for (const o of others) {
    if (!overlaps(range, { start: o.startMinute, end: o.endMinute })) continue;
    const when = `${DAYS[o.weekday]} ${minuteToHHMM(o.startMinute)}-${minuteToHHMM(o.endMinute)}`;
    throw overlap(
      o.doctorId === s.doctorId
        ? `This doctor already has a session on ${when}.`
        : `Room ${o.room} is taken by another doctor on ${when}.`,
    );
  }
}

export async function listSchedules(q: In<typeof S.ScheduleListQuery>) {
  const rows = await prisma.opdDoctorSchedule.findMany({
    where: {
      isActive: true,
      ...(q.doctorId ? { doctorId: q.doctorId } : {}),
      ...(q.weekday ? { weekday: q.weekday } : {}),
    },
    orderBy: [{ doctorId: 'asc' }, { weekday: 'asc' }, { startMinute: 'asc' }],
  });
  return { items: rows.map(toSchedule) };
}

export async function createSchedule(input: In<typeof S.CreateSchedule>, meta: Meta) {
  await requireDoctor(input.doctorId, { active: true });
  const data = {
    doctorId: input.doctorId,
    weekday: input.weekday,
    startMinute: hhmmToMinute(input.startTime),
    endMinute: hhmmToMinute(input.endTime),
    slotMinutes: input.slotMinutes,
    maxPatients: input.maxPatients,
    room: input.room ?? null,
  };
  return prisma.$transaction(async (tx) => {
    await assertNoOverlap(tx, data);
    const row = await tx.opdDoctorSchedule.create({ data: { ...data, createdById: meta.actorId } });
    await audit(tx, {
      ...meta,
      action: 'create',
      entity: 'opd_schedule',
      entityId: row.id,
      after: toSchedule(row),
    });
    return toSchedule(row);
  });
}

export async function updateSchedule(id: string, input: In<typeof S.UpdateSchedule>, meta: Meta) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.opdDoctorSchedule.findUnique({ where: { id } });
    if (!before || !before.isActive) throw notFound('SCHEDULE_NOT_FOUND', 'Schedule not found.');
    const next = {
      weekday: input.weekday ?? before.weekday,
      startMinute: input.startTime ? hhmmToMinute(input.startTime) : before.startMinute,
      endMinute: input.endTime ? hhmmToMinute(input.endTime) : before.endMinute,
      slotMinutes: input.slotMinutes ?? before.slotMinutes,
      maxPatients: input.maxPatients ?? before.maxPatients,
      room: input.room === undefined ? before.room : input.room,
    };
    const length = next.endMinute - next.startMinute;
    if (length <= 0) {
      throw unprocessable('VALIDATION_FAILED', 'Some fields are missing or invalid.', [
        { path: 'body.endTime', message: 'Must be after the start time' },
      ]);
    }
    if (next.maxPatients * next.slotMinutes > length) {
      throw unprocessable('VALIDATION_FAILED', 'Some fields are missing or invalid.', [
        {
          path: 'body.maxPatients',
          message: `At most ${Math.floor(length / next.slotMinutes)} (one slot each)`,
        },
      ]);
    }
    await assertNoOverlap(tx, { ...next, doctorId: before.doctorId }, id);
    const row = await tx.opdDoctorSchedule.update({ where: { id }, data: next });
    await audit(tx, {
      ...meta,
      action: 'update',
      entity: 'opd_schedule',
      entityId: id,
      before: toSchedule(before),
      after: toSchedule(row),
    });
    return toSchedule(row);
  });
}

export async function deactivateSchedule(id: string, meta: Meta) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.opdDoctorSchedule.findUnique({ where: { id } });
    if (!before) throw notFound('SCHEDULE_NOT_FOUND', 'Schedule not found.');
    const row = await tx.opdDoctorSchedule.update({ where: { id }, data: { isActive: false } });
    await audit(tx, {
      ...meta,
      action: 'deactivate',
      entity: 'opd_schedule',
      entityId: id,
      before: toSchedule(before),
      after: toSchedule(row),
    });
    return toSchedule(row);
  });
}

// ---- one date: sessions, leave and slots ------------------------------------------------------------------------
type ExceptionRow = Prisma.OpdScheduleExceptionGetPayload<object>;
export type DaySession = Session;

/** The sessions of a doctor on a date (weekly ones + extra sessions) and the leave that day. */
export async function dayPlan(db: Tx, doctorId: string, date: string) {
  const [weekly, exceptions] = await Promise.all([
    db.opdDoctorSchedule.findMany({ where: { doctorId, weekday: isoWeekday(date), isActive: true } }),
    db.opdScheduleException.findMany({ where: { doctorId, date: stringToDbDate(date), isActive: true } }),
  ]);
  const sessions: DaySession[] = byStart([
    ...weekly.map((s) => ({
      id: s.id,
      kind: 'WEEKLY' as const,
      startMinute: s.startMinute,
      endMinute: s.endMinute,
      slotMinutes: s.slotMinutes,
      maxPatients: s.maxPatients,
      room: s.room,
    })),
    ...exceptions
      .filter((e) => e.type === 'EXTRA_SESSION')
      .map((e) => ({
        id: e.id,
        kind: 'EXTRA' as const,
        startMinute: e.startMinute!,
        endMinute: e.endMinute!,
        slotMinutes: e.slotMinutes!,
        maxPatients: e.maxPatients!,
        room: e.room,
      })),
  ]);
  const leaves: Leave[] = exceptions
    .filter((e) => e.type === 'LEAVE')
    .map((e) => ({ startMinute: e.startMinute, endMinute: e.endMinute }));
  return { sessions, leaves, onLeave: leaves.some((l) => l.startMinute === null) };
}

/** The room of the session running now, else the day's first session (for walk-ins and the TV). */
export function currentRoom(sessions: readonly DaySession[], minute: number): string | null {
  const now = sessions.find((s) => minute >= s.startMinute && minute < s.endMinute);
  return (now ?? sessions[0])?.room ?? null;
}

export type SlotStatus = 'FREE' | 'BOOKED' | 'BLOCKED' | 'PAST' | 'FULL';

/**
 * The slot grid of a doctor on a date. A slot is BOOKED (a live appointment holds it), BLOCKED (leave), PAST (it has
 * ended), FULL (its session already has max patients) or FREE. `ignoreAppointmentId` leaves one booking out, so a
 * reschedule can see its own slot as free.
 */
export async function slotGrid(
  db: Tx,
  doctorId: string,
  date: string,
  opts: { now?: Date; ignoreAppointmentId?: string } = {},
) {
  const now = opts.now ?? new Date();
  const plan = await dayPlan(db, doctorId, date);
  const booked = await db.opdAppointment.findMany({
    where: {
      doctorId,
      date: stringToDbDate(date),
      status: LIVE_APPOINTMENT,
      ...(opts.ignoreAppointmentId ? { id: { not: opts.ignoreAppointmentId } } : {}),
    },
    select: { id: true, slotMinute: true },
  });
  const byMinute = new Map(booked.map((b) => [b.slotMinute, b.id]));
  const today = dateIST(now);
  const nowMinute = minuteOfDayIST(now);
  const sessions = plan.sessions.map((s) => {
    const starts = slotStarts(s);
    const count = starts.filter((m) => byMinute.has(m)).length;
    const slots = starts.map((m) => {
      const appointmentId = byMinute.get(m) ?? null;
      let status: SlotStatus = 'FREE';
      if (appointmentId) status = 'BOOKED';
      else if (onLeave(m, s.slotMinutes, plan.leaves)) status = 'BLOCKED';
      else if (date < today || (date === today && m + s.slotMinutes <= nowMinute)) status = 'PAST';
      else if (count >= s.maxPatients) status = 'FULL';
      return { minute: m, time: minuteToHHMM(m), status, appointmentId };
    });
    return { ...s, booked: count, slots };
  });
  return { plan, sessions };
}

export async function getSlots(doctorId: string, date: string) {
  await requireDoctor(doctorId);
  const { plan, sessions } = await slotGrid(prisma, doctorId, date);
  return {
    doctorId,
    date,
    onLeave: plan.onLeave,
    sessions: sessions.map((s) => ({
      id: s.id,
      kind: s.kind,
      startTime: minuteToHHMM(s.startMinute),
      endTime: minuteToHHMM(s.endMinute),
      slotMinutes: s.slotMinutes,
      maxPatients: s.maxPatients,
      booked: s.booked,
      room: s.room,
      slots: s.slots.map(({ time, status, appointmentId }) => ({ time, status, appointmentId })),
    })),
  };
}

// ---- leave and extra sessions -----------------------------------------------------------------------------------
const toException = (e: ExceptionRow) => ({
  id: e.id,
  doctorId: e.doctorId,
  date: dbDateToString(e.date),
  type: e.type,
  startTime: e.startMinute === null ? null : minuteToHHMM(e.startMinute),
  endTime: e.endMinute === null ? null : minuteToHHMM(e.endMinute),
  slotMinutes: e.slotMinutes,
  maxPatients: e.maxPatients,
  room: e.room,
  reason: e.reason,
  isActive: e.isActive,
  createdAt: iso(e.createdAt),
});

const appointmentsBooked = (count: number, what: string) =>
  new AppError(
    409,
    'APPOINTMENTS_BOOKED',
    `${count} booked appointment${count === 1 ? '' : 's'} ${what}. Reschedule or cancel ${count === 1 ? 'it' : 'them'} first.`,
  );

export async function listExceptions(q: In<typeof S.ExceptionListQuery>) {
  const from = q.from ?? dateIST();
  const to = q.to ?? addDays(from, 60);
  const rows = await prisma.opdScheduleException.findMany({
    where: {
      isActive: true,
      date: { gte: stringToDbDate(from), lte: stringToDbDate(to) },
      ...(q.doctorId ? { doctorId: q.doctorId } : {}),
    },
    orderBy: [{ date: 'asc' }, { startMinute: 'asc' }],
  });
  return { items: rows.map(toException) };
}

/**
 * Adds leave or an extra session. Leave may not hide booked appointments (spec BR-03: slots never vanish without
 * telling the patient), so it is refused while any are booked in its hours. An extra session may not overlap the
 * doctor's sessions that day. Runs under the day lock, so no booking slips in at the same moment.
 */
export async function createException(input: In<typeof S.CreateException>, meta: Meta) {
  await requireDoctor(input.doctorId, { active: input.type === 'EXTRA_SESSION' });
  if (input.date < dateIST()) {
    throw unprocessable('DATE_IN_PAST', 'Leave and extra sessions are for today or later.', [
      { path: 'body.date', message: 'Today or later' },
    ]);
  }
  const startMinute = input.startTime ? hhmmToMinute(input.startTime) : null;
  const endMinute = input.endTime ? hhmmToMinute(input.endTime) : null;
  return prisma.$transaction(async (tx) => {
    await lockDay(tx, input.doctorId, input.date);
    const { sessions } = await slotGrid(tx, input.doctorId, input.date);
    if (input.type === 'LEAVE') {
      const leave = [{ startMinute, endMinute }];
      const hit = sessions.flatMap((s) =>
        s.slots.filter((sl) => sl.status === 'BOOKED' && onLeave(sl.minute, s.slotMinutes, leave)),
      );
      if (hit.length) throw appointmentsBooked(hit.length, 'fall in this leave');
    } else {
      const range = { start: startMinute!, end: endMinute! };
      const clash = sessions.find((s) => overlaps(range, { start: s.startMinute, end: s.endMinute }));
      if (clash) {
        throw overlap(
          `This doctor already has a session ${minuteToHHMM(clash.startMinute)}-${minuteToHHMM(clash.endMinute)} that day.`,
        );
      }
    }
    const row = await tx.opdScheduleException.create({
      data: {
        doctorId: input.doctorId,
        date: stringToDbDate(input.date),
        type: input.type,
        startMinute,
        endMinute,
        slotMinutes: input.type === 'EXTRA_SESSION' ? input.slotMinutes! : null,
        maxPatients: input.type === 'EXTRA_SESSION' ? input.maxPatients! : null,
        room: input.room ?? null,
        reason: input.reason,
        createdById: meta.actorId,
      },
    });
    await audit(tx, {
      ...meta,
      action: 'create',
      entity: 'opd_schedule_exception',
      entityId: row.id,
      after: toException(row),
    });
    return toException(row);
  });
}

export async function deactivateException(id: string, meta: Meta) {
  const found = await prisma.opdScheduleException.findUnique({ where: { id } });
  if (!found) throw notFound('SCHEDULE_EXCEPTION_NOT_FOUND', 'Leave or extra session not found.');
  const date = dbDateToString(found.date);
  return prisma.$transaction(async (tx) => {
    await lockDay(tx, found.doctorId, date);
    const before = await tx.opdScheduleException.findUniqueOrThrow({ where: { id } });
    if (before.type === 'EXTRA_SESSION' && before.isActive) {
      const { sessions } = await slotGrid(tx, before.doctorId, date);
      const own = sessions.find((s) => s.id === id);
      if (own?.booked) throw appointmentsBooked(own.booked, 'are in this extra session');
    }
    const row = await tx.opdScheduleException.update({ where: { id }, data: { isActive: false } });
    await audit(tx, {
      ...meta,
      action: 'deactivate',
      entity: 'opd_schedule_exception',
      entityId: id,
      before: toException(before),
      after: toException(row),
    });
    return toException(row);
  });
}
