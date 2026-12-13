// Appointments, check-in, walk-ins, tokens, the doctor queue and the day-end job (spec M02, step A06).
import type { z } from 'zod';
import { Prisma } from '../../generated/prisma/client.js';
import { audit } from '../../lib/audit.js';
import { AppError, notFound, unprocessable } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { send as notify } from '../../lib/notify.js';
import { prisma, type Tx } from '../../lib/prisma.js';
import {
  addDays,
  dateIST,
  dbDateToString,
  formatIST,
  hhmmToMinute,
  istInstant,
  minuteOfDayIST,
  minuteToHHMM,
  stringToDbDate,
} from '../../lib/time.js';
import { addCharge } from '../billing/service.js';
import { doctorBriefs, doctorForUser } from '../masters/service.js';
import { patientBriefs, patientForVisit } from '../patient/service.js';
import { getAppSetting } from '../settings/service.js';
import {
  ageFlags,
  creditMinutes,
  feeFor,
  queueBase,
  queueOrder,
  tokenDay,
  tokenLabel,
  type PriorityFlag,
} from './rules.js';
import {
  currentRoom,
  dayPlan,
  LIVE_APPOINTMENT,
  lock,
  lockDay,
  requireDoctor,
  slotGrid,
  type Meta,
} from './schedule.js';
import type * as S from './schemas.js';

type In<T extends z.ZodType> = z.output<T>;
const iso = (d: Date) => d.toISOString();
const isoOrNull = (d: Date | null) => (d ? iso(d) : null);

const invalidStatus = (what: string, status: string, action: string) =>
  new AppError(
    409,
    'INVALID_STATUS',
    `This ${what} is ${status.toLowerCase().replace('_', ' ')}; it cannot be ${action}.`,
  );
const appointmentNotFound = () => notFound('APPOINTMENT_NOT_FOUND', 'Appointment not found.');
const duplicateVisit = () =>
  new AppError(409, 'DUPLICATE_VISIT', "This patient is already in this doctor's queue.");
const visitNotFound = () => notFound('VISIT_NOT_FOUND', 'Visit not found.');
const isUniqueViolation = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';

/** Today's token day (tokens restart at opd.tokenResetTime). */
export async function today(now: Date = new Date()) {
  return tokenDay(now, await getAppSetting('opd.tokenResetTime'));
}

// ---- responses --------------------------------------------------------------------------------------------------
const appointmentInclude = { visit: { select: { id: true, tokenLabel: true } } } as const;
type AppointmentRow = Prisma.OpdAppointmentGetPayload<{ include: typeof appointmentInclude }>;
type VisitRow = Prisma.OpdVisitGetPayload<object>;
type Briefs = {
  patients: Awaited<ReturnType<typeof patientBriefs>>;
  doctors: Awaited<ReturnType<typeof doctorBriefs>>;
};

async function briefsFor(rows: readonly { patientId: string; doctorId: string }[]): Promise<Briefs> {
  const [patients, doctors] = await Promise.all([
    patientBriefs(rows.map((r) => r.patientId)),
    doctorBriefs(rows.map((r) => r.doctorId)),
  ]);
  return { patients, doctors };
}
const unknownPatient = (id: string) => ({ id, uhid: '', fullName: '', gender: 'UNKNOWN', ageYears: null });
const unknownDoctor = (id: string) => ({ id, name: '', department: { id, name: '' } });

function toAppointment(a: AppointmentRow, b: Briefs) {
  return {
    id: a.id,
    patient: b.patients.get(a.patientId) ?? unknownPatient(a.patientId),
    doctor: b.doctors.get(a.doctorId) ?? unknownDoctor(a.doctorId),
    date: dbDateToString(a.date),
    slotTime: minuteToHHMM(a.slotMinute),
    slotMinutes: a.slotMinutes,
    startsAt: iso(a.startsAt),
    room: a.room,
    type: a.type,
    source: a.source,
    status: a.status,
    visitId: a.visit?.id ?? null,
    token: a.visit?.tokenLabel ?? null,
    cancelReason: a.cancelReason,
    cancelledAt: isoOrNull(a.cancelledAt),
    createdAt: iso(a.createdAt),
    updatedAt: iso(a.updatedAt),
  };
}

function toVisit(v: VisitRow, b: Briefs) {
  return {
    id: v.id,
    patient: b.patients.get(v.patientId) ?? unknownPatient(v.patientId),
    doctor: b.doctors.get(v.doctorId) ?? unknownDoctor(v.doctorId),
    appointmentId: v.appointmentId,
    visitDate: dbDateToString(v.visitDate),
    tokenNo: v.tokenNo,
    token: v.tokenLabel,
    room: v.room,
    priorityFlags: v.priorityFlags,
    status: v.status,
    checkedInAt: iso(v.checkedInAt),
    calledAt: isoOrNull(v.calledAt),
    startedAt: isoOrNull(v.startedAt),
    completedAt: isoOrNull(v.completedAt),
    fee: {
      paise: Number(v.feePaise),
      kind: v.feeKind,
      reason: v.feeReason,
      followUpOfVisitId: v.followUpOfVisitId,
    },
  };
}
const oneAppointment = async (a: AppointmentRow) => toAppointment(a, await briefsFor([a]));
const oneVisit = async (v: VisitRow) => toVisit(v, await briefsFor([v]));

// ---- SMS --------------------------------------------------------------------------------------------------------
async function sms(
  tx: Tx,
  template: 'booked' | 'rescheduled' | 'cancelled',
  a: { date: Date; slotMinute: number; room: string | null },
  to: { mobile: string; uhid: string },
  doctorName: string,
) {
  const date = dbDateToString(a.date);
  await notify(
    {
      channel: 'sms',
      to: to.mobile,
      template: `opd.appointment_${template}`,
      data: {
        uhid: to.uhid,
        doctor: doctorName,
        date: formatIST(istInstant(date, a.slotMinute), 'dd-MM-yyyy'),
        time: formatIST(istInstant(date, a.slotMinute), 'hh:mm a'),
        room: a.room,
      },
    },
    tx,
  );
}

// ---- booking ----------------------------------------------------------------------------------------------------

/** Spec: bookings from today up to opd.bookingWindowDays ahead. */
async function assertBookingWindow(date: string) {
  const days = await getAppSetting('opd.bookingWindowDays');
  const first = dateIST();
  const last = addDays(first, days);
  if (date < first || date > last) {
    throw unprocessable(
      'OUTSIDE_BOOKING_WINDOW',
      `Appointments can be booked from today up to ${days} days ahead.`,
      [{ path: 'body.date', message: `Between today and ${days} days ahead` }],
    );
  }
}

/** Spec validation rule: a FOLLOW_UP booking needs an earlier visit with the same doctor. */
async function assertFollowUpAllowed(patientId: string, doctorId: string) {
  const earlier = await prisma.opdVisit.findFirst({
    where: { patientId, doctorId, status: { not: 'NO_SHOW' } },
    select: { id: true },
  });
  if (!earlier) {
    throw unprocessable('FOLLOW_UP_NOT_ALLOWED', 'A follow-up needs an earlier visit with the same doctor.', [
      { path: 'body.type', message: 'No earlier visit with this doctor' },
    ]);
  }
}

/**
 * Finds the slot on the doctor's grid and checks it can be booked. Called under the day lock, so the checks see
 * every booking made before (the partial unique index catches anything else).
 */
async function takeSlot(
  tx: Tx,
  q: { doctorId: string; patientId: string; date: string; minute: number; ignoreAppointmentId?: string },
) {
  const { sessions } = await slotGrid(tx, q.doctorId, q.date, { ignoreAppointmentId: q.ignoreAppointmentId });
  const session = sessions.find((s) => s.slots.some((sl) => sl.minute === q.minute));
  const slot = session?.slots.find((sl) => sl.minute === q.minute);
  if (!session || !slot)
    throw notFound('SLOT_NOT_FOUND', 'The doctor has no slot at this time on this date.');
  if (slot.status === 'BLOCKED') {
    throw unprocessable('SLOT_BLOCKED', 'The doctor is on leave at this time.', [
      { path: 'body.slotTime', message: 'Doctor on leave' },
    ]);
  }
  if (slot.status === 'PAST') {
    throw unprocessable('SLOT_IN_PAST', 'This slot is over.', [
      { path: 'body.slotTime', message: 'Slot is over' },
    ]);
  }

  const duplicate = await tx.opdAppointment.findFirst({
    where: {
      patientId: q.patientId,
      doctorId: q.doctorId,
      date: stringToDbDate(q.date),
      status: LIVE_APPOINTMENT,
      ...(q.ignoreAppointmentId ? { id: { not: q.ignoreAppointmentId } } : {}),
    },
    select: { id: true, slotMinute: true },
  });
  if (duplicate) {
    throw new AppError(
      409,
      'DUPLICATE_APPOINTMENT',
      `This patient already has an appointment with this doctor that day at ${minuteToHHMM(duplicate.slotMinute)}. Reschedule it instead.`,
      undefined,
      { appointmentId: duplicate.id },
    );
  }
  if (slot.status === 'BOOKED') {
    const free = sessions.flatMap((s) => s.slots).filter((sl) => sl.status === 'FREE');
    const later = free.filter((sl) => sl.minute > q.minute);
    throw new AppError(409, 'SLOT_TAKEN', 'Someone booked this slot first. Choose another.', undefined, {
      nextFree: (later.length ? later : free).slice(0, 3).map((sl) => sl.time),
    });
  }
  if (slot.status === 'FULL') {
    throw new AppError(409, 'SESSION_FULL', `This session already has ${session.maxPatients} appointments.`);
  }
  return session;
}

export async function bookAppointment(input: In<typeof S.BookAppointment>, meta: Meta) {
  const patient = await patientForVisit(input.patientId);
  const doctor = await requireDoctor(input.doctorId, { active: true });
  await assertBookingWindow(input.date);
  if (input.type === 'FOLLOW_UP') await assertFollowUpAllowed(patient.id, doctor.id);
  const minute = hhmmToMinute(input.slotTime);

  try {
    return await prisma.$transaction(async (tx) => {
      await lockDay(tx, doctor.id, input.date);
      const session = await takeSlot(tx, {
        doctorId: doctor.id,
        patientId: patient.id,
        date: input.date,
        minute,
      });
      const row = await tx.opdAppointment.create({
        data: {
          patientId: patient.id,
          doctorId: doctor.id,
          date: stringToDbDate(input.date),
          slotMinute: minute,
          slotMinutes: session.slotMinutes,
          startsAt: istInstant(input.date, minute),
          room: session.room,
          type: input.type,
          source: input.source,
          bookedById: meta.actorId,
        },
        include: appointmentInclude,
      });
      await sms(tx, 'booked', row, patient, doctor.name);
      const appointment = toAppointment(row, {
        patients: new Map([[patient.id, patient]]),
        doctors: new Map([[doctor.id, doctor]]),
      });
      await audit(tx, {
        ...meta,
        action: 'create',
        entity: 'opd_appointment',
        entityId: row.id,
        after: appointment,
      });
      return appointment;
    });
  } catch (err) {
    // The day lock makes this unreachable in practice; the unique index is the last line of defence.
    if (isUniqueViolation(err))
      throw new AppError(409, 'SLOT_TAKEN', 'Someone booked this slot first. Choose another.');
    throw err;
  }
}

export async function listAppointments(q: In<typeof S.AppointmentListQuery>) {
  const rows = await prisma.opdAppointment.findMany({
    where: {
      ...(q.date ? { date: stringToDbDate(q.date) } : {}),
      ...(q.doctorId ? { doctorId: q.doctorId } : {}),
      ...(q.patientId ? { patientId: q.patientId } : {}),
      ...(q.status ? { status: q.status } : {}),
    },
    include: appointmentInclude,
    orderBy: [{ date: q.date ? 'asc' : 'desc' }, { slotMinute: 'asc' }],
    take: 500,
  });
  const b = await briefsFor(rows);
  return { items: rows.map((r) => toAppointment(r, b)) };
}

export async function getAppointment(id: string) {
  const row = await prisma.opdAppointment.findUnique({ where: { id }, include: appointmentInclude });
  if (!row) throw appointmentNotFound();
  return oneAppointment(row);
}

/** Moves a BOOKED appointment to another slot (same doctor). The audit row keeps the old date and time. */
export async function rescheduleAppointment(
  id: string,
  input: In<typeof S.RescheduleAppointment>,
  meta: Meta,
) {
  const found = await prisma.opdAppointment.findUnique({ where: { id }, include: appointmentInclude });
  if (!found) throw appointmentNotFound();
  if (found.status !== 'BOOKED') throw invalidStatus('appointment', found.status, 'rescheduled');
  const patient = await patientForVisit(found.patientId);
  const doctor = await requireDoctor(found.doctorId, { active: true });
  await assertBookingWindow(input.date);
  const minute = hhmmToMinute(input.slotTime);

  try {
    return await prisma.$transaction(async (tx) => {
      await lockDay(tx, doctor.id, input.date);
      const session = await takeSlot(tx, {
        doctorId: doctor.id,
        patientId: patient.id,
        date: input.date,
        minute,
        ignoreAppointmentId: id,
      });
      const { count } = await tx.opdAppointment.updateMany({
        where: { id, status: 'BOOKED' },
        data: {
          date: stringToDbDate(input.date),
          slotMinute: minute,
          slotMinutes: session.slotMinutes,
          startsAt: istInstant(input.date, minute),
          room: session.room,
        },
      });
      if (count === 0) throw invalidStatus('appointment', 'no longer booked', 'rescheduled');
      const row = await tx.opdAppointment.findUniqueOrThrow({ where: { id }, include: appointmentInclude });
      await sms(tx, 'rescheduled', row, patient, doctor.name);
      const b = await briefsFor([row]);
      const after = toAppointment(row, b);
      await audit(tx, {
        ...meta,
        action: 'reschedule',
        entity: 'opd_appointment',
        entityId: id,
        before: toAppointment(found, b),
        after,
      });
      return after;
    });
  } catch (err) {
    if (isUniqueViolation(err))
      throw new AppError(409, 'SLOT_TAKEN', 'Someone booked this slot first. Choose another.');
    throw err;
  }
}

export async function cancelAppointment(id: string, input: In<typeof S.CancelAppointment>, meta: Meta) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.opdAppointment.findUnique({ where: { id }, include: appointmentInclude });
    if (!before) throw appointmentNotFound();
    const { count } = await tx.opdAppointment.updateMany({
      where: { id, status: 'BOOKED' },
      data: {
        status: 'CANCELLED',
        cancelReason: input.reason,
        cancelledAt: new Date(),
        cancelledById: meta.actorId,
      },
    });
    if (count === 0) throw invalidStatus('appointment', before.status, 'cancelled');
    const row = await tx.opdAppointment.findUniqueOrThrow({ where: { id }, include: appointmentInclude });
    const b = await briefsFor([row]);
    const after = toAppointment(row, b);
    const patient = await patientForVisit(row.patientId).catch(() => null);
    if (patient) await sms(tx, 'cancelled', row, patient, after.doctor.name);
    await audit(tx, {
      ...meta,
      action: 'cancel',
      entity: 'opd_appointment',
      entityId: id,
      before: toAppointment(before, b),
      after,
    });
    return after;
  });
}

// ---- visits and tokens ------------------------------------------------------------------------------------------

/**
 * The next token for a doctor on a token day, in one statement: the first check-in inserts 1, later ones add 1.
 * The row stays locked until the transaction ends, so check-ins for the same doctor take turns: numbers are
 * sequential, never repeat, and a failed check-in rolls its number back (no gaps).
 */
async function nextToken(tx: Tx, doctorId: string, day: string): Promise<number> {
  const [row] = await tx.$queryRaw<{ last_no: number }[]>`
    INSERT INTO opd_token_counters (doctor_id, day, last_no) VALUES (${doctorId}::uuid, ${day}::date, 1)
    ON CONFLICT (doctor_id, day) DO UPDATE SET last_no = opd_token_counters.last_no + 1
    RETURNING last_no`;
  return row!.last_no;
}

type VisitInput = {
  patient: Awaited<ReturnType<typeof patientForVisit>>;
  doctor: Awaited<ReturnType<typeof requireDoctor>>;
  day: string;
  now: Date;
  flags: PriorityFlag[];
  appointment: { id: string; startsAt: Date; room: string | null } | null;
  room: string | null;
};

/** Creates a visit with its token and fee, inside the caller's transaction. */
async function createVisit(tx: Tx, v: VisitInput, meta: Meta) {
  const active = await tx.opdVisit.findFirst({
    where: {
      patientId: v.patient.id,
      doctorId: v.doctor.id,
      visitDate: stringToDbDate(v.day),
      status: { in: ['WAITING', 'CALLED', 'IN_CONSULT'] },
    },
    select: { tokenLabel: true },
  });
  if (active) {
    throw new AppError(
      409,
      'DUPLICATE_VISIT',
      `This patient is already in this doctor's queue (token ${active.tokenLabel}).`,
    );
  }

  // Follow-up fee (step A06 point 3): the latest full-fee visit with this doctor decides.
  const lastFull = await tx.opdVisit.findFirst({
    where: {
      patientId: v.patient.id,
      doctorId: v.doctor.id,
      feeKind: 'FULL',
      status: { not: 'NO_SHOW' },
      visitDate: { lte: stringToDbDate(v.day) },
    },
    orderBy: [{ visitDate: 'desc' }, { checkedInAt: 'desc' }],
    select: { id: true, visitDate: true, followUp: { select: { id: true } } },
  });
  const fee = feeFor(
    v.doctor,
    lastFull
      ? { id: lastFull.id, visitDate: dbDateToString(lastFull.visitDate), followUpUsed: !!lastFull.followUp }
      : null,
    v.day,
  );

  const [format, grace] = await Promise.all([
    getAppSetting('opd.tokenFormat'),
    getAppSetting('opd.lateGraceMinutes'),
  ]);
  const flags = [...new Set<PriorityFlag>([...v.flags, ...ageFlags(v.patient.ageYears)])];

  // The consultation fee waits at the billing counter (step A07). Same transaction: no visit without its charge;
  // source OPD + the visit id is unique, so a retried check-in never charges twice. A free visit has no charge.
  // Written BEFORE the token, with the visit id chosen here, so the token counter row stays locked only briefly.
  const visitId = newId();
  if (fee.feePaise > 0) {
    await addCharge(
      tx,
      {
        patientId: v.patient.id,
        visitId,
        description: `${fee.feeKind === 'FOLLOW_UP' ? 'Follow-up consultation' : 'Consultation'}: ${v.doctor.name}`,
        qty: 1,
        rate: fee.feePaise,
        gstRateBp: 0,
        sourceModule: 'OPD',
        sourceRef: visitId,
      },
      meta,
    );
  }

  // The token is taken last, so the counter row (which makes other check-ins for this doctor wait) is held only for
  // the insert and the audit row. Two check-ins of the same patient at the same moment both pass the check above;
  // the partial unique index then refuses the second (the caller turns that into 409 DUPLICATE_VISIT), and the
  // unique follow_up_of_visit_id keeps "one follow-up per full-fee visit" true whatever happens.
  const tokenNo = await nextToken(tx, v.doctor.id, v.day);
  const row = await tx.opdVisit.create({
    data: {
      id: visitId,
      patientId: v.patient.id,
      doctorId: v.doctor.id,
      departmentId: v.doctor.department.id,
      appointmentId: v.appointment?.id ?? null,
      visitDate: stringToDbDate(v.day),
      tokenNo,
      tokenLabel: tokenLabel(tokenNo, format),
      room: v.room,
      priorityFlags: flags,
      queueBaseAt: queueBase(v.now, v.appointment?.startsAt ?? null, grace),
      checkedInAt: v.now,
      feePaise: BigInt(fee.feePaise),
      feeKind: fee.feeKind,
      feeReason: fee.feeReason,
      followUpOfVisitId: fee.followUpOfVisitId,
      createdById: meta.actorId,
    },
  });
  const visit = toVisit(row, {
    patients: new Map([[v.patient.id, v.patient]]),
    doctors: new Map([[v.doctor.id, v.doctor]]),
  });
  await audit(tx, { ...meta, action: 'create', entity: 'opd_visit', entityId: row.id, after: visit });
  return { row, visit };
}

/** Checks in a BOOKED appointment on its day: creates the visit with a token; the appointment becomes CHECKED_IN. */
export async function checkIn(id: string, input: In<typeof S.CheckIn>, meta: Meta) {
  const found = await prisma.opdAppointment.findUnique({ where: { id }, include: appointmentInclude });
  if (!found) throw appointmentNotFound();
  if (found.status !== 'BOOKED') throw invalidStatus('appointment', found.status, 'checked in');
  const now = new Date();
  const day = await today(now);
  if (dbDateToString(found.date) !== day) {
    throw unprocessable(
      'NOT_TODAY',
      `This appointment is for ${formatIST(found.startsAt, 'dd-MM-yyyy')}, not today.`,
    );
  }
  const patient = await patientForVisit(found.patientId);
  const doctor = await requireDoctor(found.doctorId);

  try {
    const visit = await prisma.$transaction(async (tx) => {
      // First, so a second check-in of the same appointment (double click) waits here and then finds it done.
      const { count } = await tx.opdAppointment.updateMany({
        where: { id, status: 'BOOKED' },
        data: { status: 'CHECKED_IN' },
      });
      if (count === 0) throw invalidStatus('appointment', 'no longer booked', 'checked in');
      const { visit } = await createVisit(
        tx,
        { patient, doctor, day, now, flags: input.priorityFlags, appointment: found, room: found.room },
        meta,
      );
      await audit(tx, {
        ...meta,
        action: 'check_in',
        entity: 'opd_appointment',
        entityId: id,
        before: { status: found.status },
        after: { status: 'CHECKED_IN', visitId: visit.id, token: visit.token },
      });
      return visit;
    });
    return { ...visit, position: await positionOf(visit.id, doctor.id, day) };
  } catch (err) {
    if (isUniqueViolation(err)) throw duplicateVisit();
    throw err;
  }
}

/** A walk-in visit with a token for today. A patient with a booking for this doctor today is checked in instead. */
export async function walkIn(input: In<typeof S.WalkIn>, meta: Meta) {
  const patient = await patientForVisit(input.patientId);
  const doctor = await requireDoctor(input.doctorId, { active: true });
  const now = new Date();
  const day = await today(now);

  try {
    const visit = await prisma.$transaction(async (tx) => {
      const plan = await dayPlan(tx, doctor.id, day);
      if (plan.onLeave) {
        throw unprocessable('DOCTOR_ON_LEAVE', `${doctor.name} is on leave today.`, [
          { path: 'body.doctorId', message: 'Doctor on leave today' },
        ]);
      }
      const booked = await tx.opdAppointment.findFirst({
        where: { patientId: patient.id, doctorId: doctor.id, date: stringToDbDate(day), status: 'BOOKED' },
        select: { id: true, slotMinute: true },
      });
      if (booked) {
        throw new AppError(
          409,
          'APPOINTMENT_EXISTS',
          `This patient has an appointment with this doctor today at ${minuteToHHMM(booked.slotMinute)}. Check it in instead.`,
          undefined,
          { appointmentId: booked.id },
        );
      }
      const room = currentRoom(plan.sessions, minuteOfDayIST(now));
      const { visit } = await createVisit(
        tx,
        { patient, doctor, day, now, flags: input.priorityFlags, appointment: null, room },
        meta,
      );
      return visit;
    });
    return { ...visit, position: await positionOf(visit.id, doctor.id, day) };
  } catch (err) {
    if (isUniqueViolation(err)) throw duplicateVisit();
    throw err;
  }
}

// ---- queue ------------------------------------------------------------------------------------------------------

/** The waiting visits of a doctor on a day, in queue order (spec queue position algorithm). */
async function waitingInOrder(db: Tx, doctorId: string, day: string) {
  const [rows, priority, emergency] = await Promise.all([
    db.opdVisit.findMany({ where: { doctorId, visitDate: stringToDbDate(day), status: 'WAITING' } }),
    getAppSetting('opd.priorityCreditMinutes'),
    getAppSetting('opd.emergencyCreditMinutes'),
  ]);
  return queueOrder(
    rows.map((r) => ({
      row: r,
      tokenNo: r.tokenNo,
      baseAt: r.queueBaseAt,
      creditMinutes: creditMinutes(r.priorityFlags, { priority, emergency }),
    })),
  ).map((x) => x.row);
}

async function positionOf(visitId: string, doctorId: string, day: string) {
  const order = await waitingInOrder(prisma, doctorId, day);
  const i = order.findIndex((r) => r.id === visitId);
  return i < 0 ? null : i + 1;
}

/** A patient's OPD visits, newest first (patient profile > Visits; asked for by W05). */
export async function listVisits(q: In<typeof S.VisitListQuery>) {
  const rows = await prisma.opdVisit.findMany({
    where: { patientId: q.patientId },
    orderBy: [{ visitDate: 'desc' }, { checkedInAt: 'desc' }],
    take: q.limit,
  });
  const b = await briefsFor(rows);
  return { items: rows.map((r) => toVisit(r, b)) };
}

/** The doctor-master record linked to the signed-in user (the doctor's own queue page; asked for by W05). */
export async function myDoctor(userId: string) {
  const doctor = await doctorForUser(userId);
  if (!doctor) throw notFound('NOT_A_DOCTOR', 'Your user is not linked to a doctor in the doctor master.');
  return doctor;
}

export async function getVisit(id: string) {
  const row = await prisma.opdVisit.findUnique({ where: { id } });
  if (!row) throw visitNotFound();
  const position =
    row.status === 'WAITING' ? await positionOf(id, row.doctorId, dbDateToString(row.visitDate)) : null;
  return { ...(await oneVisit(row)), position };
}

export async function getQueue(doctorId: string, date?: string) {
  const doctor = await requireDoctor(doctorId);
  const day = date ?? (await today());
  const [all, waiting] = await Promise.all([
    prisma.opdVisit.findMany({ where: { doctorId, visitDate: stringToDbDate(day) } }),
    waitingInOrder(prisma, doctorId, day),
  ]);
  const b = await briefsFor(all);
  const count = (s: string) => all.filter((v) => v.status === s).length;
  return {
    doctor: { id: doctor.id, name: doctor.name, department: doctor.department },
    date: day,
    nowServing: all
      .filter((v) => v.status === 'CALLED' || v.status === 'IN_CONSULT')
      .sort((x, y) => (y.calledAt?.getTime() ?? 0) - (x.calledAt?.getTime() ?? 0))
      .map((v) => toVisit(v, b)),
    waiting: waiting.map((v, i) => ({ ...toVisit(v, b), position: i + 1 })),
    counts: {
      waiting: count('WAITING'),
      called: count('CALLED'),
      inConsult: count('IN_CONSULT'),
      completed: count('COMPLETED'),
      noShow: count('NO_SHOW'),
    },
  };
}

/** Calls the first waiting patient (queue order). Two clicks at once call two patients one after the other. */
export async function callNext(doctorId: string, meta: Meta) {
  await requireDoctor(doctorId);
  const day = await today();
  const row = await prisma.$transaction(async (tx) => {
    await lock(tx, `opd.queue:${doctorId}:${day}`);
    const [first] = await waitingInOrder(tx, doctorId, day);
    if (!first) throw new AppError(409, 'QUEUE_EMPTY', 'Nobody is waiting for this doctor.');
    const called = await tx.opdVisit.update({
      where: { id: first.id },
      data: { status: 'CALLED', calledAt: new Date() },
    });
    await audit(tx, {
      ...meta,
      action: 'call',
      entity: 'opd_visit',
      entityId: first.id,
      before: { status: first.status },
      after: { status: called.status, calledAt: iso(called.calledAt!) },
    });
    return called;
  });
  return oneVisit(row);
}

/**
 * One step of the visit state machine (spec BR-16): WAITING → CALLED → IN_CONSULT → COMPLETED, each with its time.
 * The update only matches the expected status, so a wrong or repeated step answers 409 INVALID_STATUS.
 */
async function step(
  id: string,
  meta: Meta,
  t: { from: 'CALLED' | 'IN_CONSULT'; to: 'IN_CONSULT' | 'COMPLETED'; action: string; verb: string },
) {
  const row = await prisma.$transaction(async (tx) => {
    const before = await tx.opdVisit.findUnique({ where: { id } });
    if (!before) throw visitNotFound();
    const now = new Date();
    const { count } = await tx.opdVisit.updateMany({
      where: { id, status: t.from },
      data: { status: t.to, ...(t.to === 'IN_CONSULT' ? { startedAt: now } : { completedAt: now }) },
    });
    if (count === 0) throw invalidStatus('visit', before.status, t.verb);
    if (before.appointmentId) {
      await tx.opdAppointment.updateMany({
        where: { id: before.appointmentId, status: t.from === 'CALLED' ? 'CHECKED_IN' : 'IN_CONSULT' },
        data: { status: t.to },
      });
    }
    const after = await tx.opdVisit.findUniqueOrThrow({ where: { id } });
    await audit(tx, {
      ...meta,
      action: t.action,
      entity: 'opd_visit',
      entityId: id,
      before: { status: before.status },
      after: { status: after.status, at: iso(now) },
    });
    return after;
  });
  return oneVisit(row);
}

export const startConsult = (id: string, meta: Meta) =>
  step(id, meta, { from: 'CALLED', to: 'IN_CONSULT', action: 'start', verb: 'started' });
export const completeConsult = (id: string, meta: Meta) =>
  step(id, meta, { from: 'IN_CONSULT', to: 'COMPLETED', action: 'complete', verb: 'completed' });

/**
 * The patient did not come when called (or left): a WAITING or CALLED visit becomes NO_SHOW, and its appointment too.
 * Asked for by W05 (doctor's queue page); the day end does the same for whatever is left at night.
 */
export async function markNoShow(id: string, meta: Meta) {
  const row = await prisma.$transaction(async (tx) => {
    const before = await tx.opdVisit.findUnique({ where: { id } });
    if (!before) throw visitNotFound();
    const { count } = await tx.opdVisit.updateMany({
      where: { id, status: { in: ['WAITING', 'CALLED'] } },
      data: { status: 'NO_SHOW' },
    });
    if (count === 0) throw invalidStatus('visit', before.status, 'marked as no-show');
    if (before.appointmentId) {
      await tx.opdAppointment.updateMany({
        where: { id: before.appointmentId, status: 'CHECKED_IN' },
        data: { status: 'NO_SHOW' },
      });
    }
    await audit(tx, {
      ...meta,
      action: 'no_show',
      entity: 'opd_visit',
      entityId: id,
      before: { status: before.status },
      after: { status: 'NO_SHOW' },
    });
    return tx.opdVisit.findUniqueOrThrow({ where: { id } });
  });
  return oneVisit(row);
}

// ---- day end ----------------------------------------------------------------------------------------------------

/**
 * Closes an OPD day (spec BR-08 "NO_SHOW at session end"): bookings never checked in and visits still waiting or
 * called become NO_SHOW. Only for a day that is over (before today's token day; default the previous one), so it
 * can never empty a running OPD. Visits left IN_CONSULT are counted, not changed. Safe to run again.
 */
export async function dayEnd(input: In<typeof S.DayEnd>, meta: Meta) {
  const current = await today();
  const date = input.date ?? addDays(current, -1);
  if (date >= current) {
    throw unprocessable('DAY_NOT_OVER', 'Only a day that is over can be closed.', [
      { path: 'body.date', message: `Before ${current}` },
    ]);
  }
  const d = stringToDbDate(date);
  return prisma.$transaction(async (tx) => {
    const visits = await tx.opdVisit.findMany({
      where: { visitDate: d, status: { in: ['WAITING', 'CALLED'] } },
      select: { id: true, appointmentId: true },
    });
    await tx.opdVisit.updateMany({
      where: { id: { in: visits.map((v) => v.id) } },
      data: { status: 'NO_SHOW' },
    });
    const fromVisits = visits.flatMap((v) => (v.appointmentId ? [v.appointmentId] : []));
    const booked = await tx.opdAppointment.findMany({
      where: { date: d, status: 'BOOKED' },
      select: { id: true },
    });
    const appointmentIds = [...booked.map((a) => a.id), ...fromVisits];
    await tx.opdAppointment.updateMany({
      where: { id: { in: appointmentIds }, status: { in: ['BOOKED', 'CHECKED_IN'] } },
      data: { status: 'NO_SHOW' },
    });
    const stillInConsult = await tx.opdVisit.count({ where: { visitDate: d, status: 'IN_CONSULT' } });
    const result = { date, appointmentsNoShow: booked.length, visitsNoShow: visits.length, stillInConsult };
    await audit(tx, {
      ...meta,
      action: 'day_end',
      entity: 'opd_day',
      entityId: date,
      after: { ...result, appointmentIds, visitIds: visits.map((v) => v.id) },
    });
    return result;
  });
}
