// IPD admission & beds (A11, spec M03): wards / rooms / beds, the live bed board, admission requests with the
// waitlist and bed reservations, admission (IP number + bed), transfers with acceptance and handover, temporary
// absence, attendant passes with gate scans, and discharge with the clearance checklist.
//
// Concurrency: every change to a bed first locks the bed row (SELECT ... FOR UPDATE), and request / admission /
// transfer rows are locked before beds, always in that order, so two desks can never give one bed to two patients.
// Partial unique indexes (one current patient per bed, one active admission per patient, one open request per
// patient, one active reservation per bed) are the database backstop: a unique violation becomes a 409.
//
// Patient, doctor, department, visit and user data come only through those modules' services.
import type { z } from 'zod';
import { env } from '../../config/env.js';
import { Prisma } from '../../generated/prisma/client.js';
import { audit } from '../../lib/audit.js';
import { AppError, conflict, forbidden, notFound, unprocessable, type FieldError } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { next } from '../../lib/numbering.js';
import { prisma, type Tx } from '../../lib/prisma.js';
import { storage } from '../../lib/storage.js';
import { addDays, dateIST, dbDateToString, istInstant, stringToDbDate } from '../../lib/time.js';
import { onAdmittedFromEr, onErRequestCancelled } from '../er/hooks.js';
import { departmentBriefs, doctorBriefs, doctorForOpd } from '../masters/service.js';
import { getVisit } from '../opd/service.js';
import { markDeceased, patientBriefs, patientForAdmission } from '../patient/service.js';
import { getAppSetting } from '../settings/service.js';
import { userNames } from '../users/service.js';
import {
  canMoveBed,
  genderMismatch,
  insideSlots,
  passQr,
  readPassQr,
  RESTRICTED_VISITING,
  suggestBeds,
  waitlistScore,
  type BedStatus,
} from './rules.js';
import type * as S from './schemas.js';

type In<T extends z.ZodType> = z.output<T>;
export type Meta = { actorId: string; ip?: string | null; requestId?: string | null };
/** What the signed-in user may override (checked in routes.ts from their permissions). */
export type Overrides = { gender?: boolean; transfer?: boolean };

const iso = (d: Date) => d.toISOString();
const isoOrNull = (d: Date | null) => (d ? d.toISOString() : null);
const paise = (v: bigint | null) => (v === null ? null : Number(v));
const isUniqueViolation = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
/** Which unique index a P2002 hit (the driver adapter puts it in meta). */
const violated = (err: unknown, index: string) =>
  isUniqueViolation(err) &&
  JSON.stringify((err as Prisma.PrismaClientKnownRequestError).meta ?? {}).includes(index);

/**
 * Admit and request-cancel can also run another module's work in the same transaction (an ER bed request closes or
 * reopens the ER visit and moves its charges, A19), so they get more than Prisma's default 10 s.
 */
const HOOK_TX = { maxWait: 10_000, timeout: 30_000 } as const;
const ACTIVE: ('ADMITTED' | 'DISCHARGE_ADVISED')[] = ['ADMITTED', 'DISCHARGE_ADVISED'];
const OPEN_REQUEST: ('WAITING' | 'RESERVED')[] = ['WAITING', 'RESERVED'];
const OPEN_TRANSFER: ('REQUESTED' | 'ACCEPTED')[] = ['REQUESTED', 'ACCEPTED'];
const STATUS_LABEL: Record<BedStatus, string> = {
  AVAILABLE: 'available',
  RESERVED: 'reserved',
  OCCUPIED: 'occupied',
  CLEANING: 'being cleaned',
  BLOCKED: 'blocked',
  TEMP_ABSENT: 'held for a patient who is away',
};

const invalidState = (detail: string) => conflict('INVALID_STATE', detail);
const admissionNotFound = () => notFound('ADMISSION_NOT_FOUND', 'Admission not found.');
const requestNotFound = () => notFound('ADMISSION_REQUEST_NOT_FOUND', 'Admission request not found.');
const transferNotFound = () => notFound('TRANSFER_NOT_FOUND', 'Transfer not found.');
const bedNotFound = () => notFound('BED_NOT_FOUND', 'Bed not found.');
const activeAdmissionExists = () =>
  conflict('ACTIVE_ADMISSION_EXISTS', 'This patient is already admitted; discharge or transfer instead.');

// ================================================================================================================
// Names from other modules
// ================================================================================================================
type PatientBrief = { id: string; uhid: string; fullName: string; gender: string; ageYears: number | null };

async function lookups(q: {
  patients?: string[];
  doctors?: string[];
  departments?: string[];
  users?: string[];
}) {
  const [patients, doctors, departments, users] = await Promise.all([
    patientBriefs(q.patients ?? []),
    doctorBriefs(q.doctors ?? []),
    departmentBriefs(q.departments ?? []),
    userNames(q.users ?? []),
  ]);
  return {
    patient: (id: string): PatientBrief =>
      patients.get(id) ?? { id, uhid: '', fullName: '', gender: 'UNKNOWN', ageYears: null },
    doctor: (id: string) => ({ id, name: doctors.get(id)?.name ?? '' }),
    department: (id: string) => ({ id, name: departments.get(id)?.name ?? '' }),
    user: (id: string) => ({ id, name: users.get(id) ?? '' }),
    userOrNull: (id: string | null) => (id ? { id, name: users.get(id) ?? '' } : null),
  };
}
type Lookups = Awaited<ReturnType<typeof lookups>>;

// ================================================================================================================
// Wards, rooms, beds
// ================================================================================================================
type WardRow = Prisma.IpdWardGetPayload<object>;
type RoomRow = Prisma.IpdRoomGetPayload<object>;
type BedRow = Prisma.IpdBedGetPayload<object>;

const toWard = (w: WardRow, bedCount: number) => ({
  id: w.id,
  code: w.code,
  name: w.name,
  block: w.block,
  floor: w.floor,
  departmentId: w.departmentId,
  type: w.type,
  genderRule: w.genderRule,
  acceptanceRequired: w.acceptanceRequired,
  isActive: w.isActive,
  bedCount,
});
const toRoom = (r: RoomRow) => ({
  id: r.id,
  wardId: r.wardId,
  code: r.code,
  name: r.name,
  isActive: r.isActive,
});
const toBed = (b: BedRow) => ({
  id: b.id,
  code: b.code,
  wardId: b.wardId,
  roomId: b.roomId,
  category: b.category,
  tariffClass: b.tariffClass,
  equipment: b.equipment,
  isolationCapable: b.isolationCapable,
  isVirtual: b.isVirtual,
  status: b.status,
  statusSince: iso(b.statusSince),
  currentAdmissionId: b.currentAdmissionId,
  blockReason: b.blockReason,
  cleaningType: b.cleaningType,
  cleaningStartedAt: isoOrNull(b.cleaningStartedAt),
  isActive: b.isActive,
});
const wardRef = (w: { id: string; code: string; name: string }) => ({ id: w.id, code: w.code, name: w.name });

async function bedCounts(wardIds: string[]) {
  const rows = await prisma.ipdBed.groupBy({
    by: ['wardId'],
    where: { wardId: { in: wardIds }, isActive: true },
    _count: { _all: true },
  });
  return new Map(rows.map((r) => [r.wardId, r._count._all]));
}

export async function listWards(q: { includeInactive: boolean }) {
  const rows = await prisma.ipdWard.findMany({
    where: q.includeInactive ? {} : { isActive: true },
    orderBy: [{ block: 'asc' }, { floor: 'asc' }, { code: 'asc' }],
  });
  const counts = await bedCounts(rows.map((r) => r.id));
  return { items: rows.map((r) => toWard(r, counts.get(r.id) ?? 0)) };
}

async function requireDepartment(id: string | null | undefined) {
  if (!id) return;
  const d = (await departmentBriefs([id])).get(id);
  if (!d?.isActive) throw unprocessable('DEPARTMENT_NOT_FOUND', 'Department not found or inactive.');
}
/** Beds of the given wards / bed that have a patient or a hold: these may not be retired. */
async function bedsInUse(where: Prisma.IpdBedWhereInput) {
  return prisma.ipdBed.count({
    where: { ...where, status: { in: ['OCCUPIED', 'TEMP_ABSENT', 'RESERVED'] } },
  });
}

export async function createWard(input: In<typeof S.CreateWard>, meta: Meta) {
  await requireDepartment(input.departmentId);
  try {
    return await prisma.$transaction(async (tx) => {
      const row = await tx.ipdWard.create({ data: input });
      await audit(tx, { ...meta, action: 'create', entity: 'ipd_ward', entityId: row.id, after: row });
      return toWard(row, 0);
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict('WARD_CODE_TAKEN', `Ward code ${input.code} is already used.`);
    throw err;
  }
}

export async function updateWard(id: string, input: In<typeof S.UpdateWard>, meta: Meta) {
  await requireDepartment(input.departmentId);
  try {
    return await prisma.$transaction(async (tx) => {
      const before = await tx.ipdWard.findUnique({ where: { id } });
      if (!before) throw notFound('WARD_NOT_FOUND', 'Ward not found.');
      if (input.isActive === false && before.isActive && (await bedsInUse({ wardId: id }))) {
        throw conflict('WARD_IN_USE', 'A bed in this ward has a patient or a reservation.');
      }
      const row = await tx.ipdWard.update({ where: { id }, data: input });
      await audit(tx, { ...meta, action: 'update', entity: 'ipd_ward', entityId: id, before, after: row });
      return toWard(row, (await bedCounts([id])).get(id) ?? 0);
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict('WARD_CODE_TAKEN', `Ward code ${input.code} is already used.`);
    throw err;
  }
}

export async function listRooms(q: { wardId?: string; includeInactive: boolean }) {
  const rows = await prisma.ipdRoom.findMany({
    where: { ...(q.wardId ? { wardId: q.wardId } : {}), ...(q.includeInactive ? {} : { isActive: true }) },
    orderBy: [{ wardId: 'asc' }, { code: 'asc' }],
  });
  return { items: rows.map(toRoom) };
}

export async function createRoom(input: In<typeof S.CreateRoom>, meta: Meta) {
  const ward = await prisma.ipdWard.findUnique({ where: { id: input.wardId } });
  if (!ward) throw unprocessable('WARD_NOT_FOUND', 'Ward not found.');
  try {
    return await prisma.$transaction(async (tx) => {
      const row = await tx.ipdRoom.create({ data: input });
      await audit(tx, { ...meta, action: 'create', entity: 'ipd_room', entityId: row.id, after: row });
      return toRoom(row);
    });
  } catch (err) {
    if (isUniqueViolation(err))
      throw conflict('ROOM_CODE_TAKEN', `Room ${input.code} already exists in the ward.`);
    throw err;
  }
}

export async function updateRoom(id: string, input: In<typeof S.UpdateRoom>, meta: Meta) {
  try {
    return await prisma.$transaction(async (tx) => {
      const before = await tx.ipdRoom.findUnique({ where: { id } });
      if (!before) throw notFound('ROOM_NOT_FOUND', 'Room not found.');
      if (input.isActive === false && before.isActive && (await bedsInUse({ roomId: id }))) {
        throw conflict('ROOM_IN_USE', 'A bed in this room has a patient or a reservation.');
      }
      const row = await tx.ipdRoom.update({ where: { id }, data: input });
      await audit(tx, { ...meta, action: 'update', entity: 'ipd_room', entityId: id, before, after: row });
      return toRoom(row);
    });
  } catch (err) {
    if (isUniqueViolation(err))
      throw conflict('ROOM_CODE_TAKEN', `Room ${input.code} already exists in the ward.`);
    throw err;
  }
}

export async function listBeds(q: { wardId?: string; includeInactive: boolean }) {
  const rows = await prisma.ipdBed.findMany({
    where: { ...(q.wardId ? { wardId: q.wardId } : {}), ...(q.includeInactive ? {} : { isActive: true }) },
    orderBy: { code: 'asc' },
  });
  return { items: rows.map(toBed) };
}

async function requireRoomInWard(roomId: string | null | undefined, wardId: string) {
  if (!roomId) return;
  const room = await prisma.ipdRoom.findUnique({ where: { id: roomId } });
  if (!room || room.wardId !== wardId || !room.isActive) {
    throw unprocessable('ROOM_NOT_FOUND', 'Room not found in this ward.');
  }
}

export async function createBed(input: In<typeof S.CreateBed>, meta: Meta) {
  const ward = await prisma.ipdWard.findUnique({ where: { id: input.wardId } });
  if (!ward?.isActive) throw unprocessable('WARD_NOT_FOUND', 'Ward not found or inactive.');
  await requireRoomInWard(input.roomId, input.wardId);
  try {
    return await prisma.$transaction(async (tx) => {
      const row = await tx.ipdBed.create({ data: input });
      await tx.ipdBedStatusLog.create({
        data: { bedId: row.id, toStatus: 'AVAILABLE', reason: 'New bed', byId: meta.actorId },
      });
      await audit(tx, { ...meta, action: 'create', entity: 'ipd_bed', entityId: row.id, after: row });
      return toBed(row);
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict('BED_CODE_TAKEN', `Bed code ${input.code} is already used.`);
    throw err;
  }
}

export async function updateBed(id: string, input: In<typeof S.UpdateBed>, meta: Meta) {
  try {
    return await prisma.$transaction(async (tx) => {
      const before = await lockBed(tx, id);
      if (input.roomId !== undefined) await requireRoomInWard(input.roomId, before.wardId);
      if (input.isActive === false && ['OCCUPIED', 'TEMP_ABSENT', 'RESERVED'].includes(before.status)) {
        throw conflict('BED_IN_USE', `Bed ${before.code} has a patient or a reservation.`);
      }
      const row = await tx.ipdBed.update({ where: { id }, data: input });
      await audit(tx, { ...meta, action: 'update', entity: 'ipd_bed', entityId: id, before, after: row });
      return toBed(row);
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict('BED_CODE_TAKEN', `Bed code ${input.code} is already used.`);
    throw err;
  }
}

// ---- bed status: one place that changes it --------------------------------------------------------------------
/** Locks the bed row for this transaction (other writers wait) and reads it. */
async function lockBed(tx: Tx, id: string): Promise<BedRow> {
  await tx.$queryRaw`SELECT id FROM ipd_beds WHERE id = ${id}::uuid FOR UPDATE`;
  const bed = await tx.ipdBed.findUnique({ where: { id } });
  if (!bed) throw bedNotFound();
  return bed;
}

/**
 * Moves a locked bed to a new status, if the state machine allows it (else 409 INVALID_STATE), and logs it.
 * OCCUPIED needs the admission; CLEANING starts the turnaround clock (vacatedAt).
 */
async function moveBed(
  tx: Tx,
  bed: BedRow,
  to: BedStatus,
  o: {
    by: string | null;
    reason?: string | null;
    admissionId?: string;
    cleaningType?: 'NORMAL' | 'TERMINAL';
  },
): Promise<BedRow> {
  if (!canMoveBed(bed.status, to)) {
    throw invalidState(
      `Bed ${bed.code} is ${STATUS_LABEL[bed.status]}; it cannot become ${STATUS_LABEL[to]}.`,
    );
  }
  const now = new Date();
  const clearCleaning = { cleaningType: null, vacatedAt: null, cleaningStartedAt: null };
  const data: Prisma.IpdBedUpdateInput = { status: to, statusSince: now };
  if (to === 'OCCUPIED') {
    Object.assign(data, clearCleaning, {
      currentAdmissionId: o.admissionId ?? bed.currentAdmissionId,
      blockReason: null,
    });
  } else if (to === 'CLEANING') {
    Object.assign(data, {
      currentAdmissionId: null,
      cleaningType: o.cleaningType ?? 'NORMAL',
      vacatedAt: now,
      cleaningStartedAt: null,
    });
  } else if (to === 'AVAILABLE') {
    Object.assign(data, clearCleaning, { currentAdmissionId: null, blockReason: null });
  } else if (to === 'BLOCKED') {
    Object.assign(data, clearCleaning, { blockReason: o.reason ?? 'Blocked' });
  }
  const row = await tx.ipdBed.update({ where: { id: bed.id }, data });
  await tx.ipdBedStatusLog.create({
    data: {
      bedId: bed.id,
      fromStatus: bed.status,
      toStatus: to,
      reason: o.reason ?? null,
      admissionId: o.admissionId ?? bed.currentAdmissionId,
      byId: o.by,
    },
  });
  return row;
}

/** Block / unblock / cleaning started / ready, from the bed board (the route checks the permission per action). */
export async function setBedStatus(id: string, input: In<typeof S.BedStatusAction>, meta: Meta) {
  return prisma.$transaction(async (tx) => {
    const before = await lockBed(tx, id);
    let row: BedRow;
    switch (input.action) {
      case 'BLOCK':
        row = await moveBed(tx, before, 'BLOCKED', { by: meta.actorId, reason: input.reason });
        break;
      case 'UNBLOCK':
        if (before.status !== 'BLOCKED') throw invalidState(`Bed ${before.code} is not blocked.`);
        row = await moveBed(tx, before, 'AVAILABLE', {
          by: meta.actorId,
          reason: input.reason ?? 'Unblocked',
        });
        break;
      case 'START_CLEANING':
        if (before.status !== 'CLEANING')
          throw invalidState(`Bed ${before.code} is not waiting for cleaning.`);
        if (before.cleaningStartedAt)
          throw invalidState(`Cleaning of bed ${before.code} has already started.`);
        row = await tx.ipdBed.update({ where: { id }, data: { cleaningStartedAt: new Date() } });
        break;
      case 'READY':
        if (before.status !== 'CLEANING') throw invalidState(`Bed ${before.code} is not being cleaned.`);
        row = await moveBed(tx, before, 'AVAILABLE', {
          by: meta.actorId,
          reason: input.reason ?? 'Bed ready',
        });
        break;
    }
    await audit(tx, {
      ...meta,
      action: `bed.${input.action.toLowerCase()}`,
      entity: 'ipd_bed',
      entityId: id,
      before: { status: before.status, blockReason: before.blockReason },
      after: { status: row.status, blockReason: row.blockReason, cleaningStartedAt: row.cleaningStartedAt },
    });
    return toBed(row);
  });
}

// ================================================================================================================
// Reservations (a bed held for a request or a transfer)
// ================================================================================================================
type ReservationRow = Prisma.IpdBedReservationGetPayload<object>;

/** Ends a reservation; a bed it was holding goes back to Available. Call with the bed NOT locked yet. */
async function endReservation(
  tx: Tx,
  r: ReservationRow,
  status: 'EXPIRED' | 'CANCELLED' | 'USED',
  by: string | null,
) {
  await tx.ipdBedReservation.update({ where: { id: r.id }, data: { status, endedAt: new Date() } });
  if (status === 'USED') return;
  const bed = await lockBed(tx, r.bedId);
  if (bed.status === 'RESERVED') {
    await moveBed(tx, bed, 'AVAILABLE', {
      by,
      reason: status === 'EXPIRED' ? 'Reservation expired' : 'Reservation released',
    });
  }
}

/**
 * Releases reservations whose hold has passed (spec BR-05). Called before the board, the waitlist and every
 * allocation read, so no timer is needed (serverless-safe). Each one in its own short transaction; a reservation
 * already handled by a parallel call is skipped.
 */
export async function releaseExpiredReservations(now: Date = new Date()): Promise<number> {
  const due = await prisma.ipdBedReservation.findMany({
    where: { status: 'ACTIVE', holdUntil: { lt: now } },
    select: { id: true },
    take: 100,
  });
  let released = 0;
  for (const { id } of due) {
    released += await prisma.$transaction(async (tx) => {
      // lock order: request before bed; read the reservation again once the request is locked, because an
      // admission running at the same moment may just have used it
      const peek = await tx.ipdBedReservation.findUnique({ where: { id } });
      if (peek?.requestId) await lockRequest(tx, peek.requestId);
      const r = await tx.ipdBedReservation.findUnique({ where: { id } });
      if (!r || r.status !== 'ACTIVE' || r.holdUntil >= now) return 0;
      await endReservation(tx, r, 'EXPIRED', null);
      if (r.requestId) {
        await tx.ipdAdmissionRequest.updateMany({
          where: { id: r.requestId, status: 'RESERVED' },
          data: { status: 'WAITING' },
        });
      }
      if (r.transferId) {
        await tx.ipdTransfer.updateMany({
          where: { id: r.transferId, toBedId: r.bedId },
          data: { toBedId: null },
        });
      }
      await audit(tx, {
        actorId: null,
        action: 'expire',
        entity: 'ipd_bed_reservation',
        entityId: r.id,
        before: { status: 'ACTIVE', holdUntil: r.holdUntil },
        after: { status: 'EXPIRED' },
      });
      return 1;
    });
  }
  return released;
}

/** Free, active beds of an active ward, best first for the request (for 409 BED_NOT_AVAILABLE and the picker). */
async function suggestionsFor(db: Tx, req: RequestRow, patient: PatientBrief, limit = 5) {
  const beds = await db.ipdBed.findMany({
    where: { status: 'AVAILABLE', isActive: true, ward: { isActive: true }, category: req.bedCategory },
    include: { ward: true },
    orderBy: { code: 'asc' },
  });
  const maxAge = await getAppSetting('ipd.paediatricMaxAgeYears');
  const ranked = suggestBeds(
    { bedCategory: req.bedCategory, needs: req.needs, departmentId: req.departmentId, patient },
    beds,
    maxAge,
    limit,
  );
  const byId = new Map(beds.map((b) => [b.id, b]));
  return ranked.map((s) => ({ ...s, bed: byId.get(s.bedId)! }));
}

async function bedNotAvailable(db: Tx, bed: BedRow, req: RequestRow, patient: PatientBrief) {
  const suggestions = (await suggestionsFor(db, req, patient)).map((s) => ({
    bedId: s.bed.id,
    code: s.bed.code,
  }));
  return new AppError(
    409,
    'BED_NOT_AVAILABLE',
    `Bed ${bed.code} is ${STATUS_LABEL[bed.status]}. Choose another bed.`,
    undefined,
    { suggestions },
  );
}
/** A bed that may be given out (or reserved): active, in an active ward, not blocked. */
function assertUsableBed(bed: BedRow, ward: WardRow) {
  if (bed.status === 'BLOCKED') {
    throw new AppError(423, 'BED_BLOCKED', `Bed ${bed.code} is blocked: ${bed.blockReason ?? 'repair'}.`);
  }
  if (!bed.isActive || !ward.isActive) throw invalidState(`Bed ${bed.code} is not in use.`);
}

// ================================================================================================================
// Bed board
// ================================================================================================================
export async function bedBoard(q: In<typeof S.BoardQuery>) {
  await releaseExpiredReservations();
  const now = new Date();
  const [beds, waiting, cleaningTarget, absenceMax] = await Promise.all([
    prisma.ipdBed.findMany({
      where: {
        isActive: true,
        ward: { isActive: true, ...(q.block ? { block: q.block } : {}) },
        ...(q.wardId ? { wardId: q.wardId } : {}),
        ...(q.category ? { category: q.category } : {}),
        ...(q.status ? { status: q.status } : {}),
      },
      include: { ward: true, room: { select: { code: true } } },
      orderBy: [{ ward: { code: 'asc' } }, { code: 'asc' }],
    }),
    prisma.ipdAdmissionRequest.groupBy({
      by: ['priority'],
      where: { status: 'WAITING' },
      _count: { _all: true },
    }),
    getAppSetting('ipd.cleaningTargetMinutes'),
    getAppSetting('ipd.tempAbsenceMaxHours'),
  ]);
  const bedIds = beds.map((b) => b.id);
  const admissionIds = beds.flatMap((b) => (b.currentAdmissionId ? [b.currentAdmissionId] : []));
  const [admissions, reservations] = await Promise.all([
    prisma.ipdAdmission.findMany({ where: { id: { in: admissionIds } } }),
    prisma.ipdBedReservation.findMany({
      where: { bedId: { in: bedIds }, status: 'ACTIVE' },
      include: { request: { select: { patientId: true } } },
    }),
  ]);
  const transferIds = reservations.flatMap((r) => (r.transferId ? [r.transferId] : []));
  const transfers = await prisma.ipdTransfer.findMany({
    where: { id: { in: transferIds } },
    select: { id: true, admission: { select: { patientId: true } } },
  });
  const transferPatient = new Map(transfers.map((t) => [t.id, t.admission.patientId]));
  const names = await lookups({
    patients: [
      ...admissions.map((a) => a.patientId),
      ...reservations.flatMap((r) => (r.request ? [r.request.patientId] : [])),
      ...transfers.map((t) => t.admission.patientId),
    ],
  });
  const admissionById = new Map(admissions.map((a) => [a.id, a]));
  const reservationByBed = new Map(reservations.map((r) => [r.bedId, r]));

  const items = beds.map((b) => {
    const a = b.currentAdmissionId ? admissionById.get(b.currentAdmissionId) : undefined;
    const r = reservationByBed.get(b.id);
    const reservedFor =
      r?.request?.patientId ?? (r?.transferId ? transferPatient.get(r.transferId) : undefined);
    const since = (b.vacatedAt ?? b.statusSince).getTime();
    return {
      ...toBed(b),
      ward: { ...wardRef(b.ward), block: b.ward.block, floor: b.ward.floor, type: b.ward.type },
      roomCode: b.room?.code ?? null,
      occupant: a
        ? {
            admissionId: a.id,
            ipNo: a.ipNo,
            patient: names.patient(a.patientId),
            admittedAt: iso(a.admittedAt),
            status: a.status,
            expectedDischargeDate: a.expectedDischargeDate ? dbDateToString(a.expectedDischargeDate) : null,
            mlc: a.mlc,
          }
        : null,
      reservation: r
        ? {
            id: r.id,
            holdUntil: iso(r.holdUntil),
            requestId: r.requestId,
            transferId: r.transferId,
            patient: reservedFor ? names.patient(reservedFor) : null,
          }
        : null,
      flags: {
        cleaningOverdue: b.status === 'CLEANING' && now.getTime() - since > cleaningTarget * 60_000,
        absenceOverdue:
          b.status === 'TEMP_ABSENT' && now.getTime() - b.statusSince.getTime() > absenceMax * 3_600_000,
      },
    };
  });

  const empty = () => ({
    total: 0,
    AVAILABLE: 0,
    RESERVED: 0,
    OCCUPIED: 0,
    CLEANING: 0,
    BLOCKED: 0,
    TEMP_ABSENT: 0,
  });
  const byCategory = new Map<string, ReturnType<typeof empty>>();
  const totals = { ...empty(), virtual: 0 };
  for (const b of beds) {
    const c = byCategory.get(b.category) ?? empty();
    c.total += 1;
    c[b.status] += 1;
    byCategory.set(b.category, c);
    totals.total += 1;
    totals[b.status] += 1;
    if (b.isVirtual && (b.status === 'OCCUPIED' || b.status === 'TEMP_ABSENT')) totals.virtual += 1;
  }
  const waitCount = (p: string) => waiting.find((w) => w.priority === p)?._count._all ?? 0;
  return {
    beds: items,
    summary: [...byCategory].map(([category, c]) => ({ category: category as BedRow['category'], ...c })),
    totals,
    waitlist: {
      EMERGENCY: waitCount('EMERGENCY'),
      URGENT: waitCount('URGENT'),
      ELECTIVE: waitCount('ELECTIVE'),
    },
    generatedAt: iso(now),
  };
}

// ================================================================================================================
// Admission requests and the waitlist
// ================================================================================================================
const requestInclude = {
  reservations: { where: { status: 'ACTIVE' as const }, take: 1 },
} satisfies Prisma.IpdAdmissionRequestInclude;
type RequestRow = Prisma.IpdAdmissionRequestGetPayload<{ include: typeof requestInclude }>;

async function lockRequest(tx: Tx, id: string): Promise<RequestRow> {
  await tx.$queryRaw`SELECT id FROM ipd_admission_requests WHERE id = ${id}::uuid FOR UPDATE`;
  const row = await tx.ipdAdmissionRequest.findUnique({ where: { id }, include: requestInclude });
  if (!row) throw requestNotFound();
  return row;
}

async function toRequests(rows: RequestRow[], now: Date = new Date()) {
  const bedIds = rows.flatMap((r) => r.reservations.map((x) => x.bedId));
  const [names, beds] = await Promise.all([
    lookups({
      patients: rows.map((r) => r.patientId),
      doctors: rows.map((r) => r.doctorId),
      departments: rows.map((r) => r.departmentId),
      users: rows.map((r) => r.requestedById),
    }),
    prisma.ipdBed.findMany({ where: { id: { in: bedIds } }, select: { id: true, code: true } }),
  ]);
  const bedCode = new Map(beds.map((b) => [b.id, b.code]));
  return rows.map((r) => {
    const res = r.reservations[0];
    return {
      id: r.id,
      patient: names.patient(r.patientId),
      source: r.source,
      sourceRef: r.sourceRef,
      doctor: names.doctor(r.doctorId),
      department: names.department(r.departmentId),
      bedCategory: r.bedCategory,
      needs: r.needs,
      priority: r.priority,
      plannedAt: isoOrNull(r.plannedAt),
      expectedStayDays: r.expectedStayDays,
      estimate: paise(r.estimate),
      deposit: paise(r.deposit),
      clinicalNote: r.clinicalNote,
      status: r.status,
      cancelReason: r.cancelReason,
      waitingMinutes: Math.max(0, Math.floor((now.getTime() - r.createdAt.getTime()) / 60_000)),
      score: waitlistScore(r.priority, r.createdAt, now),
      reservation: res
        ? {
            id: res.id,
            bedId: res.bedId,
            bedCode: bedCode.get(res.bedId) ?? '',
            holdUntil: iso(res.holdUntil),
          }
        : null,
      requestedBy: names.user(r.requestedById),
      createdAt: iso(r.createdAt),
    };
  });
}
const oneRequest = async (row: RequestRow) => (await toRequests([row]))[0]!;

export async function createRequest(input: In<typeof S.CreateRequest>, meta: Meta) {
  const patient = await patientForAdmission(input.patientId);
  const doctor = await doctorForOpd(input.doctorId);
  if (!doctor?.isActive) throw unprocessable('DOCTOR_NOT_FOUND', 'Doctor not found or inactive.');
  if (input.source === 'OPD' && input.sourceRef) {
    const visit = await getVisit(input.sourceRef);
    if (visit.patient.id !== patient.id) {
      throw unprocessable('VISIT_PATIENT_MISMATCH', 'The OPD visit belongs to another patient.');
    }
  }
  const active = await prisma.ipdAdmission.findFirst({
    where: { patientId: patient.id, status: { in: ACTIVE } },
  });
  if (active) throw activeAdmissionExists();
  try {
    const row = await prisma.$transaction(async (tx) => {
      const created = await tx.ipdAdmissionRequest.create({
        data: {
          patientId: patient.id,
          source: input.source,
          sourceRef: input.sourceRef ?? null,
          doctorId: doctor.id,
          departmentId: doctor.department.id,
          bedCategory: input.bedCategory,
          needs: input.needs,
          priority: input.priority,
          plannedAt: input.plannedAt ?? null,
          expectedStayDays: input.expectedStayDays ?? null,
          estimate: input.estimate === undefined ? null : BigInt(input.estimate),
          deposit: input.deposit === undefined ? null : BigInt(input.deposit),
          clinicalNote: input.clinicalNote,
          requestedById: meta.actorId,
        },
        include: requestInclude,
      });
      await audit(tx, {
        ...meta,
        action: 'create',
        entity: 'ipd_admission_request',
        entityId: created.id,
        after: created,
      });
      return created;
    });
    return oneRequest(row);
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw conflict('ACTIVE_REQUEST_EXISTS', 'This patient already has an open admission request.');
    }
    throw err;
  }
}

export async function listRequests(q: In<typeof S.RequestListQuery>) {
  await releaseExpiredReservations();
  const rows = await prisma.ipdAdmissionRequest.findMany({
    where: {
      status: q.status === 'OPEN' ? { in: OPEN_REQUEST } : q.status,
      ...(q.priority ? { priority: q.priority } : {}),
      ...(q.patientId ? { patientId: q.patientId } : {}),
    },
    include: requestInclude,
    orderBy: { createdAt: q.status === 'OPEN' ? 'asc' : 'desc' },
    take: 200,
  });
  const items = await toRequests(rows);
  if (q.status === 'OPEN') items.sort((a, b) => b.score - a.score || a.createdAt.localeCompare(b.createdAt));
  return { items };
}

export async function getRequest(id: string) {
  const row = await prisma.ipdAdmissionRequest.findUnique({ where: { id }, include: requestInclude });
  if (!row) throw requestNotFound();
  return oneRequest(row);
}

export async function bedSuggestions(id: string) {
  await releaseExpiredReservations();
  const req = await prisma.ipdAdmissionRequest.findUnique({ where: { id }, include: requestInclude });
  if (!req) throw requestNotFound();
  const patient = (await lookups({ patients: [req.patientId] })).patient(req.patientId);
  const ranked = await suggestionsFor(prisma, req, patient);
  return {
    items: ranked.map((s) => ({
      bed: { id: s.bed.id, code: s.bed.code, category: s.bed.category, isVirtual: s.bed.isVirtual },
      ward: wardRef(s.bed.ward),
      score: s.score,
      reasons: s.reasons,
    })),
  };
}

/** Holds a bed for a request until ipd.reservationHoldHours after the planned time (or now). */
export async function reserveBed(id: string, input: In<typeof S.ReserveBed>, meta: Meta) {
  await releaseExpiredReservations();
  const hours = await getAppSetting('ipd.reservationHoldHours');
  try {
    await prisma.$transaction(async (tx) => {
      const req = await lockRequest(tx, id);
      if (!OPEN_REQUEST.includes(req.status as 'WAITING')) {
        throw invalidState(`This request is ${req.status.toLowerCase()}.`);
      }
      const old = req.reservations[0];
      if (old?.bedId === input.bedId) throw invalidState('This bed is already reserved for the request.');
      if (old) await endReservation(tx, old, 'CANCELLED', meta.actorId);
      const bed = await lockBed(tx, input.bedId);
      const ward = await tx.ipdWard.findUniqueOrThrow({ where: { id: bed.wardId } });
      assertUsableBed(bed, ward);
      if (bed.status !== 'AVAILABLE') {
        const patient = (await lookups({ patients: [req.patientId] })).patient(req.patientId);
        throw await bedNotAvailable(tx, bed, req, patient);
      }
      await moveBed(tx, bed, 'RESERVED', { by: meta.actorId, reason: 'Reserved for admission' });
      const from = Math.max(Date.now(), req.plannedAt?.getTime() ?? 0);
      const reservation = await tx.ipdBedReservation.create({
        data: {
          bedId: bed.id,
          requestId: req.id,
          holdUntil: new Date(from + hours * 3_600_000),
          createdById: meta.actorId,
        },
      });
      await tx.ipdAdmissionRequest.update({ where: { id }, data: { status: 'RESERVED' } });
      await audit(tx, {
        ...meta,
        action: 'reserve',
        entity: 'ipd_admission_request',
        entityId: id,
        before: { status: req.status, bedId: old?.bedId ?? null },
        after: { status: 'RESERVED', bedId: bed.id, holdUntil: reservation.holdUntil },
      });
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict('BED_NOT_AVAILABLE', 'Someone else just reserved this bed.');
    throw err;
  }
  return getRequest(id);
}

export async function cancelRequest(id: string, input: In<typeof S.CancelBody>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const req = await lockRequest(tx, id);
    if (!OPEN_REQUEST.includes(req.status as 'WAITING')) {
      throw invalidState(`This request is ${req.status.toLowerCase()}.`);
    }
    const res = req.reservations[0];
    if (res) await endReservation(tx, res, 'CANCELLED', meta.actorId);
    await tx.ipdAdmissionRequest.update({
      where: { id },
      data: { status: 'CANCELLED', cancelReason: input.reason },
    });
    if (req.source === 'ER' && req.sourceRef) {
      await onErRequestCancelled(tx, req.sourceRef, id, input.reason, meta);
    }
    await audit(tx, {
      ...meta,
      action: 'cancel',
      entity: 'ipd_admission_request',
      entityId: id,
      before: { status: req.status },
      after: { status: 'CANCELLED', cancelReason: input.reason },
    });
  }, HOOK_TX);
  return getRequest(id);
}

// ================================================================================================================
// Admissions
// ================================================================================================================
const admissionInclude = {
  assignments: { orderBy: { fromAt: 'asc' as const } },
  transfers: { orderBy: { requestedAt: 'asc' as const } },
  passes: { orderBy: { createdAt: 'asc' as const } },
  checklist: true,
  documents: { orderBy: { createdAt: 'asc' as const } },
} satisfies Prisma.IpdAdmissionInclude;
type AdmissionRow = Prisma.IpdAdmissionGetPayload<object>;
type AdmissionFull = Prisma.IpdAdmissionGetPayload<{ include: typeof admissionInclude }>;
type TransferRow = Prisma.IpdTransferGetPayload<object>;
type PassRow = Prisma.IpdAttendantPassGetPayload<object>;
type ItemRow = Prisma.IpdDischargeItemGetPayload<object>;

const CHECKLIST_ORDER = ['SUMMARY', 'NURSING', 'PHARMACY', 'REPORTS', 'BILLING', 'TPA'];

async function lockAdmission(tx: Tx, id: string): Promise<AdmissionRow> {
  await tx.$queryRaw`SELECT id FROM ipd_admissions WHERE id = ${id}::uuid FOR UPDATE`;
  const row = await tx.ipdAdmission.findUnique({ where: { id } });
  if (!row) throw admissionNotFound();
  return row;
}
function assertActive(a: AdmissionRow) {
  if (!ACTIVE.includes(a.status as 'ADMITTED')) {
    throw invalidState(`Admission ${a.ipNo} is ${a.status.toLowerCase().replace('_', ' ')}.`);
  }
}

/** Beds and wards by id (own tables), for views. */
async function bedsAndWards(bedIds: string[], wardIds: string[] = []) {
  const beds = await prisma.ipdBed.findMany({
    where: { id: { in: [...new Set(bedIds)] } },
    include: { ward: { select: { id: true, code: true, name: true, type: true } } },
  });
  const wards = await prisma.ipdWard.findMany({
    where: { id: { in: [...new Set(wardIds)] } },
    select: { id: true, code: true, name: true },
  });
  return { beds: new Map(beds.map((b) => [b.id, b])), wards: new Map(wards.map((w) => [w.id, w])) };
}
type Places = Awaited<ReturnType<typeof bedsAndWards>>;
const unknownWard = (id: string) => ({ id, code: '', name: '' });

function toSummary(a: AdmissionRow, names: Lookups, places: Places) {
  const bed = a.currentBedId ? places.beds.get(a.currentBedId) : undefined;
  return {
    id: a.id,
    ipNo: a.ipNo,
    patient: names.patient(a.patientId),
    status: a.status,
    bed: bed ? { id: bed.id, code: bed.code, ward: wardRef(bed.ward) } : null,
    bedStatus: bed?.status ?? null,
    doctor: names.doctor(a.doctorId),
    department: names.department(a.departmentId),
    priority: a.priority,
    payer: a.payer,
    mlc: a.mlc,
    admittedAt: iso(a.admittedAt),
    expectedDischargeDate: a.expectedDischargeDate ? dbDateToString(a.expectedDischargeDate) : null,
    dischargeAdvisedAt: isoOrNull(a.dischargeAdvisedAt),
    dischargeType: a.dischargeType,
    dischargedAt: isoOrNull(a.dischargedAt),
  };
}

function toTransfer(t: TransferRow, names: Lookups, places: Places) {
  const bedRef = (id: string) => ({ id, code: places.beds.get(id)?.code ?? '' });
  return {
    id: t.id,
    transferNo: t.transferNo,
    admissionId: t.admissionId,
    type: t.type,
    urgency: t.urgency,
    reason: t.reason,
    fromBed: bedRef(t.fromBedId),
    toWard: places.wards.get(t.toWardId) ?? unknownWard(t.toWardId),
    toBed: t.toBedId ? bedRef(t.toBedId) : null,
    status: t.status,
    requestedBy: names.user(t.requestedById),
    requestedAt: iso(t.requestedAt),
    acceptedBy: names.userOrNull(t.acceptedById),
    acceptedAt: isoOrNull(t.acceptedAt),
    acceptOverrideReason: t.acceptOverrideReason,
    handover: (t.handover as Record<string, unknown> | null) ?? null,
    completedAt: isoOrNull(t.completedAt),
    cancelReason: t.cancelReason,
  };
}

const toPass = (p: PassRow) => ({
  id: p.id,
  passNo: p.passNo,
  admissionId: p.admissionId,
  type: p.type,
  name: p.name,
  relation: p.relation,
  mobile: p.mobile,
  // a pass past its end reads as expired even before anything rewrites the row
  status: p.status === 'ACTIVE' && p.validTo && p.validTo <= new Date() ? ('EXPIRED' as const) : p.status,
  validFrom: iso(p.validFrom),
  validTo: isoOrNull(p.validTo),
  qr: passQr(p.id, env.FILE_URL_SECRET),
  revokedReason: p.revokedReason,
});

const toItem = (i: ItemRow, names: Lookups) => ({
  item: i.item,
  mandatory: i.mandatory,
  status: i.status,
  note: i.note,
  doneBy: names.userOrNull(i.doneById),
  doneAt: isoOrNull(i.doneAt),
});
const sortItems = <T extends { item: string }>(items: T[]) =>
  [...items].sort((a, b) => CHECKLIST_ORDER.indexOf(a.item) - CHECKLIST_ORDER.indexOf(b.item));

async function toDetail(a: AdmissionFull) {
  const names = await lookups({
    patients: [a.patientId],
    doctors: [a.doctorId],
    departments: [a.departmentId],
    users: [
      a.admittedById,
      ...a.transfers.flatMap((t) => [t.requestedById, ...(t.acceptedById ? [t.acceptedById] : [])]),
      ...a.checklist.flatMap((i) => (i.doneById ? [i.doneById] : [])),
      ...a.documents.map((d) => d.uploadedById),
    ],
  });
  const places = await bedsAndWards(
    [
      ...(a.currentBedId ? [a.currentBedId] : []),
      ...a.assignments.map((x) => x.bedId),
      ...a.transfers.flatMap((t) => [t.fromBedId, ...(t.toBedId ? [t.toBedId] : [])]),
    ],
    a.transfers.map((t) => t.toWardId),
  );
  return {
    ...toSummary(a, names, places),
    source: a.source,
    sourceRef: a.sourceRef,
    requestId: a.requestId,
    preauthRef: a.preauthRef,
    needs: a.needs,
    provisionalDiagnosis: a.provisionalDiagnosis,
    estimate: paise(a.estimate),
    deposit: paise(a.deposit),
    genderOverrideReason: a.genderOverrideReason,
    dischargePlannedAt: isoOrNull(a.dischargePlannedAt),
    dischargeDetails: (a.dischargeDetails as Record<string, unknown> | null) ?? null,
    cancelReason: a.cancelReason,
    admittedBy: names.user(a.admittedById),
    bedTimeline: a.assignments.map((x) => {
      const bed = places.beds.get(x.bedId);
      return {
        bedId: x.bedId,
        bedCode: bed?.code ?? '',
        ward: bed ? wardRef(bed.ward) : unknownWard(''),
        category: x.category,
        tariffClass: x.tariffClass,
        reason: x.reason,
        fromAt: iso(x.fromAt),
        toAt: isoOrNull(x.toAt),
      };
    }),
    transfers: a.transfers.map((t) => toTransfer(t, names, places)),
    passes: a.passes.map(toPass),
    checklist: sortItems(a.checklist.map((i) => toItem(i, names))),
    documents: a.documents.map((d) => ({
      id: d.id,
      kind: d.kind,
      contentType: d.contentType,
      size: d.size,
      uploadedBy: names.user(d.uploadedById),
      createdAt: iso(d.createdAt),
      url: storage.signedUrl(d.fileKey),
    })),
  };
}

export async function getAdmission(id: string) {
  const row = await prisma.ipdAdmission.findUnique({ where: { id }, include: admissionInclude });
  if (!row) throw admissionNotFound();
  return toDetail(row);
}

export async function listAdmissions(q: In<typeof S.AdmissionListQuery>) {
  const where: Prisma.IpdAdmissionWhereInput = {
    status: q.status === 'ACTIVE' ? { in: ACTIVE } : q.status,
    ...(q.patientId ? { patientId: q.patientId } : {}),
    ...(q.ipNo ? { ipNo: { contains: q.ipNo, mode: 'insensitive' } } : {}),
    ...(q.doctorId ? { doctorId: q.doctorId } : {}),
  };
  if (q.wardId) {
    const beds = await prisma.ipdBed.findMany({ where: { wardId: q.wardId }, select: { id: true } });
    where.currentBedId = { in: beds.map((b) => b.id) };
  }
  const [rows, total] = await Promise.all([
    prisma.ipdAdmission.findMany({
      where,
      orderBy: { admittedAt: 'desc' },
      skip: (q.page - 1) * q.pageSize,
      take: q.pageSize,
    }),
    prisma.ipdAdmission.count({ where }),
  ]);
  const [names, places] = await Promise.all([
    lookups({
      patients: rows.map((r) => r.patientId),
      doctors: rows.map((r) => r.doctorId),
      departments: rows.map((r) => r.departmentId),
    }),
    bedsAndWards(rows.flatMap((r) => (r.currentBedId ? [r.currentBedId] : []))),
  ]);
  return { items: rows.map((r) => toSummary(r, names, places)), total, page: q.page, pageSize: q.pageSize };
}

/**
 * Admit (spec F1 step 6): IP number, bed OCCUPIED, the first row of the bed timeline. Locks the request, then the
 * bed. The bed must be Available, or reserved for this very request.
 */
export async function admit(input: In<typeof S.Admit>, overrides: Overrides, meta: Meta) {
  await releaseExpiredReservations();
  const maxAge = await getAppSetting('ipd.paediatricMaxAgeYears');
  let id: string;
  try {
    id = await prisma.$transaction(async (tx) => {
      const req = await lockRequest(tx, input.requestId);
      if (!OPEN_REQUEST.includes(req.status as 'WAITING')) {
        throw invalidState(`This request is ${req.status.toLowerCase()}.`);
      }
      const patient = await patientForAdmission(req.patientId);
      const active = await tx.ipdAdmission.findFirst({
        where: { patientId: patient.id, status: { in: ACTIVE } },
      });
      if (active) throw activeAdmissionExists();

      // a reservation of this request on another bed is let go first (beds are always locked one at a time)
      const own = req.reservations[0];
      if (own && own.bedId !== input.bedId) await endReservation(tx, own, 'CANCELLED', meta.actorId);
      const bed = await lockBed(tx, input.bedId);
      const ward = await tx.ipdWard.findUniqueOrThrow({ where: { id: bed.wardId } });
      assertUsableBed(bed, ward);
      const heldForUs = bed.status === 'RESERVED' && own?.bedId === bed.id;
      if (bed.status !== 'AVAILABLE' && !heldForUs) throw await bedNotAvailable(tx, bed, req, patient);

      const mismatch = genderMismatch(ward.genderRule, patient, maxAge);
      if (mismatch && !input.genderOverrideReason) {
        throw unprocessable('GENDER_RULE', `${mismatch} An override with a reason is needed.`);
      }
      if (mismatch && !overrides.gender) {
        throw forbidden('PERMISSION_DENIED', 'You do not have permission "ipd.gender.override".');
      }

      const admissionId = newId();
      const ipNo = await next(tx, 'ADMISSION');
      const now = new Date();
      const row = await tx.ipdAdmission.create({
        data: {
          id: admissionId,
          ipNo,
          patientId: patient.id,
          requestId: req.id,
          source: req.source,
          sourceRef: req.sourceRef,
          priority: req.priority,
          doctorId: req.doctorId,
          departmentId: req.departmentId,
          admittedAt: now,
          admittedById: meta.actorId,
          currentBedId: bed.id,
          payer: input.payer,
          preauthRef: input.preauthRef ?? null,
          mlc: patient.isMlc,
          needs: req.needs,
          provisionalDiagnosis: input.provisionalDiagnosis ?? '',
          expectedDischargeDate: input.expectedDischargeDate
            ? stringToDbDate(input.expectedDischargeDate)
            : null,
          estimate: req.estimate,
          deposit: input.deposit === undefined ? req.deposit : BigInt(input.deposit),
          genderOverrideReason: mismatch ? input.genderOverrideReason! : null,
        },
      });
      await moveBed(tx, bed, 'OCCUPIED', { by: meta.actorId, reason: `Admitted ${ipNo}`, admissionId });
      if (heldForUs) await endReservation(tx, own, 'USED', meta.actorId);
      await tx.ipdBedAssignment.create({
        data: {
          admissionId,
          bedId: bed.id,
          category: bed.category,
          tariffClass: bed.tariffClass,
          reason: 'ADMIT',
          fromAt: now,
        },
      });
      await tx.ipdAdmissionRequest.update({ where: { id: req.id }, data: { status: 'ADMITTED' } });
      // from the ER (A19): the boarding ER visit closes and its open charges move to this stay
      if (req.source === 'ER' && req.sourceRef) {
        await onAdmittedFromEr(tx, req.sourceRef, { id: admissionId, admittedAt: now }, meta);
      }
      await audit(tx, {
        ...meta,
        action: 'admit',
        entity: 'ipd_admission',
        entityId: admissionId,
        after: { ...row, bedCode: bed.code, genderRuleOverridden: !!mismatch },
      });
      return admissionId;
    }, HOOK_TX);
  } catch (err) {
    if (violated(err, 'patient_active')) throw activeAdmissionExists();
    if (isUniqueViolation(err)) throw conflict('BED_NOT_AVAILABLE', 'Someone else just took this bed.');
    throw err;
  }
  return getAdmission(id);
}

export async function updateAdmission(id: string, input: In<typeof S.UpdateAdmission>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const before = await lockAdmission(tx, id);
    assertActive(before);
    const row = await tx.ipdAdmission.update({
      where: { id },
      data: {
        ...(input.expectedDischargeDate !== undefined
          ? {
              expectedDischargeDate: input.expectedDischargeDate
                ? stringToDbDate(input.expectedDischargeDate)
                : null,
            }
          : {}),
        ...(input.provisionalDiagnosis !== undefined
          ? { provisionalDiagnosis: input.provisionalDiagnosis }
          : {}),
        ...(input.preauthRef !== undefined ? { preauthRef: input.preauthRef } : {}),
      },
    });
    await audit(tx, {
      ...meta,
      action: 'update',
      entity: 'ipd_admission',
      entityId: id,
      before: {
        expectedDischargeDate: before.expectedDischargeDate,
        provisionalDiagnosis: before.provisionalDiagnosis,
        preauthRef: before.preauthRef,
      },
      after: {
        expectedDischargeDate: row.expectedDischargeDate,
        provisionalDiagnosis: row.provisionalDiagnosis,
        preauthRef: row.preauthRef,
      },
    });
  });
  return getAdmission(id);
}

/** Doctor transfer: another consultant (and their department) takes over the patient. */
export async function changeDoctor(id: string, input: In<typeof S.ChangeDoctor>, meta: Meta) {
  const doctor = await doctorForOpd(input.doctorId);
  if (!doctor?.isActive) throw unprocessable('DOCTOR_NOT_FOUND', 'Doctor not found or inactive.');
  await prisma.$transaction(async (tx) => {
    const a = await lockAdmission(tx, id);
    assertActive(a);
    if (a.doctorId === doctor.id)
      throw unprocessable('SAME_DOCTOR', 'This doctor is already the consultant.');
    await tx.ipdAdmission.update({
      where: { id },
      data: { doctorId: doctor.id, departmentId: doctor.department.id },
    });
    await audit(tx, {
      ...meta,
      action: 'change_doctor',
      entity: 'ipd_admission',
      entityId: id,
      before: { doctorId: a.doctorId, departmentId: a.departmentId },
      after: { doctorId: doctor.id, departmentId: doctor.department.id, reason: input.reason },
    });
  });
  return getAdmission(id);
}

/** Vacates the current bed of an admission: the bed goes to cleaning and the timeline row is closed. */
async function vacate(tx: Tx, a: AdmissionRow, by: string, reason: string, terminal: boolean) {
  const now = new Date();
  if (a.currentBedId) {
    const bed = await lockBed(tx, a.currentBedId);
    if (bed.currentAdmissionId === a.id) {
      await moveBed(tx, bed, 'CLEANING', {
        by,
        reason,
        admissionId: a.id,
        cleaningType:
          terminal || bed.category === 'ISOLATION' || a.needs.includes('ISOLATION') ? 'TERMINAL' : 'NORMAL',
      });
    }
  }
  await tx.ipdBedAssignment.updateMany({ where: { admissionId: a.id, toAt: null }, data: { toAt: now } });
  await tx.ipdAttendantPass.updateMany({
    where: { admissionId: a.id, status: 'ACTIVE' },
    data: { status: 'EXPIRED', validTo: now },
  });
  const open = await tx.ipdTransfer.findFirst({
    where: { admissionId: a.id, status: { in: OPEN_TRANSFER } },
  });
  if (open) {
    await tx.ipdTransfer.update({
      where: { id: open.id },
      data: { status: 'CANCELLED', cancelReason: reason },
    });
    const res = await tx.ipdBedReservation.findFirst({ where: { transferId: open.id, status: 'ACTIVE' } });
    if (res) await endReservation(tx, res, 'CANCELLED', by);
  }
}

/** Cancels an admission made in error (wrong patient / bed), only before any completed transfer. */
export async function cancelAdmission(id: string, input: In<typeof S.CancelBody>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const a = await lockAdmission(tx, id);
    if (a.status !== 'ADMITTED') throw invalidState(`Admission ${a.ipNo} is ${a.status.toLowerCase()}.`);
    const moved = await tx.ipdTransfer.count({ where: { admissionId: id, status: 'COMPLETED' } });
    if (moved) throw invalidState('The patient has already been transferred; discharge instead.');
    await vacate(tx, a, meta.actorId, 'Admission cancelled', false);
    await tx.ipdAdmission.update({
      where: { id },
      data: { status: 'CANCELLED', cancelReason: input.reason, currentBedId: null },
    });
    await audit(tx, {
      ...meta,
      action: 'cancel',
      entity: 'ipd_admission',
      entityId: id,
      before: { status: a.status, currentBedId: a.currentBedId },
      after: { status: 'CANCELLED', cancelReason: input.reason },
    });
  });
  return getAdmission(id);
}

// ---- documents --------------------------------------------------------------------------------------------------
export const DOCUMENT_TYPES: Record<string, string> = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpg',
  'image/png': 'png',
};
export const DOCUMENT_MAX_BYTES = 5 * 1024 * 1024;

/** Stores a signed consent / form scan. The file goes to lib/storage first; the row points at it. */
export async function uploadDocument(
  admissionId: string,
  kind: In<typeof S.DocumentKind>,
  file: { data: Buffer; contentType: string },
  meta: Meta,
) {
  const ext = DOCUMENT_TYPES[file.contentType];
  if (!ext) throw new AppError(415, 'FILE_TYPE_NOT_ALLOWED', 'Upload a PDF, JPEG or PNG file.');
  if (!file.data.length) throw unprocessable('FILE_EMPTY', 'The file is empty.');
  const a = await prisma.ipdAdmission.findUnique({ where: { id: admissionId } });
  if (!a) throw admissionNotFound();
  const docId = newId();
  const fileKey = `ipd/${admissionId}/${docId}.${ext}`;
  await storage.put(fileKey, file.data, file.contentType);
  const row = await prisma.$transaction(async (tx) => {
    const created = await tx.ipdDocument.create({
      data: {
        id: docId,
        admissionId,
        kind,
        fileKey,
        contentType: file.contentType,
        size: file.data.length,
        uploadedById: meta.actorId,
      },
    });
    await audit(tx, { ...meta, action: 'upload', entity: 'ipd_document', entityId: docId, after: created });
    return created;
  });
  const names = await lookups({ users: [meta.actorId] });
  return {
    id: row.id,
    kind: row.kind,
    contentType: row.contentType,
    size: row.size,
    uploadedBy: names.user(row.uploadedById),
    createdAt: iso(row.createdAt),
    url: storage.signedUrl(row.fileKey),
  };
}

// ================================================================================================================
// Transfers
// ================================================================================================================
async function lockTransfer(tx: Tx, id: string): Promise<TransferRow> {
  await tx.$queryRaw`SELECT id FROM ipd_transfers WHERE id = ${id}::uuid FOR UPDATE`;
  const row = await tx.ipdTransfer.findUnique({ where: { id } });
  if (!row) throw transferNotFound();
  return row;
}
async function oneTransfer(id: string) {
  const t = await prisma.ipdTransfer.findUnique({ where: { id } });
  if (!t) throw transferNotFound();
  const names = await lookups({ users: [t.requestedById, ...(t.acceptedById ? [t.acceptedById] : [])] });
  const places = await bedsAndWards([t.fromBedId, ...(t.toBedId ? [t.toBedId] : [])], [t.toWardId]);
  return toTransfer(t, names, places);
}

export async function listTransfers(q: { toWardId?: string }) {
  const rows = await prisma.ipdTransfer.findMany({
    where: { status: { in: OPEN_TRANSFER }, ...(q.toWardId ? { toWardId: q.toWardId } : {}) },
    orderBy: [{ urgency: 'asc' }, { requestedAt: 'asc' }],
    take: 200,
  });
  const names = await lookups({
    users: rows.flatMap((t) => [t.requestedById, ...(t.acceptedById ? [t.acceptedById] : [])]),
  });
  const places = await bedsAndWards(
    rows.flatMap((t) => [t.fromBedId, ...(t.toBedId ? [t.toBedId] : [])]),
    rows.map((t) => t.toWardId),
  );
  return { items: rows.map((t) => toTransfer(t, names, places)) };
}

/** Reserves a free bed of the target ward for a transfer (the old hold of the transfer is let go first). */
async function holdBedForTransfer(tx: Tx, t: { id: string; toWardId: string }, bedId: string, by: string) {
  const old = await tx.ipdBedReservation.findFirst({ where: { transferId: t.id, status: 'ACTIVE' } });
  if (old?.bedId === bedId) return;
  if (old) await endReservation(tx, old, 'CANCELLED', by);
  const bed = await lockBed(tx, bedId);
  if (bed.wardId !== t.toWardId)
    throw unprocessable('BED_NOT_IN_WARD', `Bed ${bed.code} is not in the target ward.`);
  const ward = await tx.ipdWard.findUniqueOrThrow({ where: { id: bed.wardId } });
  assertUsableBed(bed, ward);
  if (bed.status !== 'AVAILABLE') {
    throw conflict(
      'BED_NOT_AVAILABLE',
      `Bed ${bed.code} is ${STATUS_LABEL[bed.status]}. Choose another bed.`,
    );
  }
  await moveBed(tx, bed, 'RESERVED', { by, reason: 'Reserved for a transfer' });
  const hours = await getAppSetting('ipd.reservationHoldHours');
  await tx.ipdBedReservation.create({
    data: { bedId, transferId: t.id, holdUntil: new Date(Date.now() + hours * 3_600_000), createdById: by },
  });
  await tx.ipdTransfer.update({ where: { id: t.id }, data: { toBedId: bedId } });
}

export async function requestTransfer(admissionId: string, input: In<typeof S.CreateTransfer>, meta: Meta) {
  await releaseExpiredReservations();
  let id: string;
  try {
    id = await prisma.$transaction(async (tx) => {
      const a = await lockAdmission(tx, admissionId);
      assertActive(a);
      if (!a.currentBedId) throw invalidState('The patient has no bed.');
      const from = await tx.ipdBed.findUniqueOrThrow({ where: { id: a.currentBedId } });
      if (from.status === 'TEMP_ABSENT') {
        throw conflict('PATIENT_AWAY', 'The patient is away (OT / cath lab); mark the return first.');
      }
      const toWard = await tx.ipdWard.findUnique({ where: { id: input.toWardId } });
      if (!toWard?.isActive) throw unprocessable('WARD_NOT_FOUND', 'Target ward not found or inactive.');
      const transferNo = await next(tx, 'TRANSFER');
      const t = await tx.ipdTransfer.create({
        data: {
          transferNo,
          admissionId,
          type: input.type,
          urgency: input.urgency,
          reason: input.reason,
          fromBedId: from.id,
          toWardId: toWard.id,
          requestedById: meta.actorId,
        },
      });
      if (input.toBedId) {
        if (input.toBedId === from.id) throw unprocessable('SAME_BED', 'The patient is already in this bed.');
        await holdBedForTransfer(tx, t, input.toBedId, meta.actorId);
      }
      await audit(tx, { ...meta, action: 'request', entity: 'ipd_transfer', entityId: t.id, after: t });
      return t.id;
    });
  } catch (err) {
    if (violated(err, 'transfers_admission_open')) {
      throw conflict('TRANSFER_OPEN', 'This patient already has an open transfer.');
    }
    if (isUniqueViolation(err)) throw conflict('BED_NOT_AVAILABLE', 'Someone else just took this bed.');
    throw err;
  }
  return oneTransfer(id);
}

export async function acceptTransfer(id: string, input: In<typeof S.AcceptTransfer>, meta: Meta) {
  try {
    await prisma.$transaction(async (tx) => {
      const before = await tx.ipdTransfer.findUnique({ where: { id } });
      if (!before) throw transferNotFound();
      await lockAdmission(tx, before.admissionId);
      const t = await lockTransfer(tx, id);
      if (t.status !== 'REQUESTED') throw invalidState(`This transfer is ${t.status.toLowerCase()}.`);
      if (input.toBedId) await holdBedForTransfer(tx, t, input.toBedId, meta.actorId);
      await tx.ipdTransfer.update({
        where: { id },
        data: { status: 'ACCEPTED', acceptedById: meta.actorId, acceptedAt: new Date() },
      });
      await audit(tx, {
        ...meta,
        action: 'accept',
        entity: 'ipd_transfer',
        entityId: id,
        before: { status: t.status, toBedId: t.toBedId },
        after: { status: 'ACCEPTED', toBedId: input.toBedId ?? t.toBedId },
      });
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict('BED_NOT_AVAILABLE', 'Someone else just took this bed.');
    throw err;
  }
  return oneTransfer(id);
}

/**
 * Moves the patient (spec F2 step 5): old bed → cleaning, new bed → occupied, the timeline gets a new row (billing
 * charges the new rate from now). Needs the receiving ward's acceptance where the ward asks for it (BR-09), a
 * complete handover (BR-10) and, for an upgrade, the signed consent (BR-08).
 */
export async function completeTransfer(
  id: string,
  input: In<typeof S.CompleteTransfer>,
  overrides: Overrides,
  meta: Meta,
) {
  await releaseExpiredReservations();
  try {
    await prisma.$transaction(async (tx) => {
      const first = await tx.ipdTransfer.findUnique({ where: { id } });
      if (!first) throw transferNotFound();
      const a = await lockAdmission(tx, first.admissionId);
      const t = await lockTransfer(tx, id);
      if (!OPEN_TRANSFER.includes(t.status as 'REQUESTED')) {
        throw invalidState(`This transfer is ${t.status.toLowerCase()}.`);
      }
      assertActive(a);
      const toWard = await tx.ipdWard.findUniqueOrThrow({ where: { id: t.toWardId } });

      let overrideReason: string | null = null;
      if (toWard.acceptanceRequired && t.status !== 'ACCEPTED') {
        if (!input.overrideReason) {
          throw unprocessable(
            'TRANSFER_NOT_ACCEPTED',
            `Ward ${toWard.code} has not accepted this transfer yet.`,
          );
        }
        if (!overrides.transfer) {
          throw forbidden('PERMISSION_DENIED', 'You do not have permission "ipd.transfer.override".');
        }
        overrideReason = input.overrideReason;
      }
      const h = input.handover;
      const missing: FieldError[] = [
        ...(h.sbar.length < 10 ? [{ path: 'handover.sbar', message: 'Write the SBAR handover note' }] : []),
        ...(['pendingMeds', 'linesDrains', 'belongings', 'reports'] as const)
          .filter((k) => !h[k])
          .map((k) => ({ path: `handover.${k}`, message: 'Tick when handed over' })),
      ];
      if (missing.length) {
        throw unprocessable('HANDOVER_INCOMPLETE', 'The handover checklist is not complete.', missing);
      }
      if (t.type === 'UPGRADE') {
        const consent = await tx.ipdDocument.count({ where: { admissionId: a.id, kind: 'UPGRADE_CONSENT' } });
        if (!consent) throw unprocessable('FORM_REQUIRED', 'Upload the signed upgrade consent first.');
      }

      const targetId = input.toBedId ?? t.toBedId;
      if (!targetId) throw unprocessable('BED_REQUIRED', 'Choose the bed in the target ward.');
      if (targetId !== t.toBedId) await holdBedForTransfer(tx, t, targetId, meta.actorId);
      const res = await tx.ipdBedReservation.findFirst({ where: { transferId: t.id, status: 'ACTIVE' } });
      if (!res || res.bedId !== targetId)
        throw conflict('BED_NOT_AVAILABLE', 'The target bed is no longer held.');

      // old bed first, then the new one (both locked, one at a time)
      const from = await lockBed(tx, t.fromBedId);
      if (from.status === 'TEMP_ABSENT') {
        throw conflict('PATIENT_AWAY', 'The patient is away (OT / cath lab); mark the return first.');
      }
      const now = new Date();
      await moveBed(tx, from, 'CLEANING', {
        by: meta.actorId,
        reason: `Transfer ${t.transferNo}`,
        admissionId: a.id,
        cleaningType: from.category === 'ISOLATION' || a.needs.includes('ISOLATION') ? 'TERMINAL' : 'NORMAL',
      });
      await tx.ipdBedAssignment.updateMany({ where: { admissionId: a.id, toAt: null }, data: { toAt: now } });
      const to = await lockBed(tx, targetId);
      await moveBed(tx, to, 'OCCUPIED', {
        by: meta.actorId,
        reason: `Transfer ${t.transferNo}`,
        admissionId: a.id,
      });
      await endReservation(tx, res, 'USED', meta.actorId);
      await tx.ipdBedAssignment.create({
        data: {
          admissionId: a.id,
          bedId: to.id,
          category: to.category,
          tariffClass: to.tariffClass,
          reason: t.type === 'UPGRADE' ? 'UPGRADE' : t.type === 'DOWNGRADE' ? 'DOWNGRADE' : 'TRANSFER',
          fromAt: now,
        },
      });
      await tx.ipdAdmission.update({ where: { id: a.id }, data: { currentBedId: to.id } });
      await tx.ipdTransfer.update({
        where: { id },
        data: {
          status: 'COMPLETED',
          toBedId: to.id,
          handover: h,
          acceptOverrideReason: overrideReason,
          completedById: meta.actorId,
          completedAt: now,
        },
      });
      await audit(tx, {
        ...meta,
        action: 'complete',
        entity: 'ipd_transfer',
        entityId: id,
        before: { status: t.status, bedCode: from.code },
        after: { status: 'COMPLETED', bedCode: to.code, acceptOverrideReason: overrideReason },
      });
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict('BED_NOT_AVAILABLE', 'Someone else just took this bed.');
    throw err;
  }
  return oneTransfer(id);
}

export async function cancelTransfer(id: string, input: In<typeof S.CancelBody>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const first = await tx.ipdTransfer.findUnique({ where: { id } });
    if (!first) throw transferNotFound();
    await lockAdmission(tx, first.admissionId);
    const t = await lockTransfer(tx, id);
    if (!OPEN_TRANSFER.includes(t.status as 'REQUESTED')) {
      throw invalidState(`This transfer is ${t.status.toLowerCase()}.`);
    }
    const res = await tx.ipdBedReservation.findFirst({ where: { transferId: id, status: 'ACTIVE' } });
    if (res) await endReservation(tx, res, 'CANCELLED', meta.actorId);
    await tx.ipdTransfer.update({ where: { id }, data: { status: 'CANCELLED', cancelReason: input.reason } });
    await audit(tx, {
      ...meta,
      action: 'cancel',
      entity: 'ipd_transfer',
      entityId: id,
      before: { status: t.status },
      after: { status: 'CANCELLED', cancelReason: input.reason },
    });
  });
  return oneTransfer(id);
}

// ================================================================================================================
// Temporary absence (OT, cath lab, dialysis): the bed is held (BR-11)
// ================================================================================================================
async function setAbsence(admissionId: string, away: boolean, reason: string, meta: Meta) {
  return prisma.$transaction(async (tx) => {
    const a = await lockAdmission(tx, admissionId);
    assertActive(a);
    if (!a.currentBedId) throw invalidState('The patient has no bed.');
    const bed = await lockBed(tx, a.currentBedId);
    if (away && bed.status !== 'OCCUPIED')
      throw invalidState(`Bed ${bed.code} is ${STATUS_LABEL[bed.status]}.`);
    if (!away && bed.status !== 'TEMP_ABSENT') throw invalidState('The patient is not marked away.');
    const row = await moveBed(tx, bed, away ? 'TEMP_ABSENT' : 'OCCUPIED', {
      by: meta.actorId,
      reason,
      admissionId: a.id,
    });
    await audit(tx, {
      ...meta,
      action: away ? 'temporary_absence' : 'return',
      entity: 'ipd_admission',
      entityId: a.id,
      before: { bedStatus: bed.status },
      after: { bedStatus: row.status, reason },
    });
    return toBed(row);
  });
}
export const startAbsence = (admissionId: string, input: In<typeof S.TempAbsence>, meta: Meta) =>
  setAbsence(admissionId, true, input.reason, meta);
export const endAbsence = (admissionId: string, meta: Meta) =>
  setAbsence(admissionId, false, 'Returned', meta);

// ================================================================================================================
// Attendant passes and the gate
// ================================================================================================================
const passLive = (now: Date): Prisma.IpdAttendantPassWhereInput => ({
  status: 'ACTIVE',
  validFrom: { lte: now },
  OR: [{ validTo: null }, { validTo: { gt: now } }],
});

export async function issuePass(admissionId: string, input: In<typeof S.CreatePass>, meta: Meta) {
  const limits = await getAppSetting('ipd.attendantLimits');
  return prisma.$transaction(async (tx) => {
    const a = await lockAdmission(tx, admissionId); // also numbers the passes one at a time
    assertActive(a);
    const now = new Date();
    if (input.type === 'ATTENDANT') {
      const bed = a.currentBedId
        ? await tx.ipdBed.findUnique({ where: { id: a.currentBedId }, include: { ward: true } })
        : null;
      const limit = bed ? (limits[bed.ward.type] ?? 1) : 1;
      const live = await tx.ipdAttendantPass.count({
        where: { admissionId, type: 'ATTENDANT', ...passLive(now) },
      });
      if (live >= limit) {
        throw unprocessable(
          'PASS_LIMIT',
          `Only ${limit} attendant pass${limit === 1 ? '' : 'es'} allowed here; revoke one first.`,
        );
      }
    }
    const n = (await tx.ipdAttendantPass.count({ where: { admissionId } })) + 1;
    const row = await tx.ipdAttendantPass.create({
      data: {
        passNo: `PASS-${a.ipNo}-${n}`,
        admissionId,
        type: input.type,
        name: input.name,
        relation: input.relation,
        mobile: input.mobile,
        validFrom: now,
        // a visitor pass ends at midnight IST; an attendant pass lasts until discharge
        validTo: input.type === 'VISITOR' ? istInstant(addDays(dateIST(now), 1), 0) : null,
        issuedById: meta.actorId,
      },
    });
    await audit(tx, {
      ...meta,
      action: 'issue',
      entity: 'ipd_attendant_pass',
      entityId: row.id,
      after: { passNo: row.passNo, type: row.type, relation: row.relation, validTo: row.validTo },
    });
    return toPass(row);
  });
}

export async function revokePass(id: string, input: In<typeof S.CancelBody>, meta: Meta) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.ipdAttendantPass.findUnique({ where: { id } });
    if (!before) throw notFound('PASS_NOT_FOUND', 'Pass not found.');
    if (before.status !== 'ACTIVE') throw invalidState(`This pass is ${before.status.toLowerCase()}.`);
    const row = await tx.ipdAttendantPass.update({
      where: { id },
      data: { status: 'REVOKED', revokedReason: input.reason, revokedAt: new Date() },
    });
    await audit(tx, {
      ...meta,
      action: 'revoke',
      entity: 'ipd_attendant_pass',
      entityId: id,
      before: { status: before.status },
      after: { status: 'REVOKED', revokedReason: input.reason },
    });
    return toPass(row);
  });
}

/**
 * A gate scan. Every scan is written to the gate log (refused ones too) before the answer, so a refusal is
 * recorded even though it comes back as a 422.
 */
export async function scanPass(input: In<typeof S.ScanPass>, meta: Meta) {
  const now = new Date();
  const refuse = async (code: string, detail: string, pass?: PassRow) => {
    await prisma.ipdGateLog.create({
      data: {
        passId: pass?.id ?? null,
        admissionId: pass?.admissionId ?? null,
        direction: input.direction,
        allowed: false,
        refusal: code,
        byId: meta.actorId,
        at: now,
      },
    });
    return unprocessable(code, detail);
  };
  const passId = readPassQr(input.qr, env.FILE_URL_SECRET);
  if (!passId) throw await refuse('PASS_INVALID', 'This is not a pass issued by the hospital.');
  const pass = await prisma.ipdAttendantPass.findUnique({ where: { id: passId } });
  if (!pass) throw await refuse('PASS_INVALID', 'Pass not found.');
  if (pass.status !== 'ACTIVE' || pass.validFrom > now || (pass.validTo && pass.validTo <= now)) {
    const why = pass.status === 'REVOKED' ? 'revoked' : 'no longer valid';
    throw await refuse('PASS_INVALID', `Pass ${pass.passNo} is ${why}.`, pass);
  }
  const a = await prisma.ipdAdmission.findUniqueOrThrow({ where: { id: pass.admissionId } });
  if (!ACTIVE.includes(a.status as 'ADMITTED')) {
    throw await refuse('PASS_INVALID', `Pass ${pass.passNo} is no longer valid (patient discharged).`, pass);
  }
  const bed = a.currentBedId
    ? await prisma.ipdBed.findUnique({ where: { id: a.currentBedId }, include: { ward: true } })
    : null;
  if (input.direction === 'IN' && bed && RESTRICTED_VISITING.includes(bed.ward.type)) {
    const slots = await getAppSetting('ipd.icuVisitingHours');
    if (!insideSlots(now, slots)) {
      const hours = slots.map((s) => `${s.from}–${s.to}`).join(', ');
      throw await refuse('OUTSIDE_VISITING_HOURS', `${bed.ward.name} visiting hours: ${hours}.`, pass);
    }
  }
  await prisma.ipdGateLog.create({
    data: {
      passId: pass.id,
      admissionId: a.id,
      direction: input.direction,
      allowed: true,
      byId: meta.actorId,
      at: now,
    },
  });
  const names = await lookups({ patients: [a.patientId] });
  const patient = names.patient(a.patientId);
  return {
    allowed: true as const,
    direction: input.direction,
    pass: { passNo: pass.passNo, type: pass.type, name: pass.name, relation: pass.relation },
    patient: { uhid: patient.uhid, fullName: patient.fullName },
    bed: bed ? { code: bed.code, ward: wardRef(bed.ward) } : null,
  };
}

export async function gateLog(q: In<typeof S.GateLogQuery>) {
  const where: Prisma.IpdGateLogWhereInput = q.admissionId
    ? { admissionId: q.admissionId }
    : (() => {
        const day = q.date ?? dateIST();
        return { at: { gte: istInstant(day, 0), lt: istInstant(addDays(day, 1), 0) } };
      })();
  const rows = await prisma.ipdGateLog.findMany({ where, orderBy: { at: 'desc' }, take: 500 });
  const passes = await prisma.ipdAttendantPass.findMany({
    where: { id: { in: rows.flatMap((r) => (r.passId ? [r.passId] : [])) } },
    select: { id: true, passNo: true, name: true },
  });
  const passById = new Map(passes.map((p) => [p.id, p]));
  const names = await lookups({ users: rows.map((r) => r.byId) });
  return {
    items: rows.map((r) => ({
      id: r.id,
      at: iso(r.at),
      direction: r.direction,
      allowed: r.allowed,
      refusal: r.refusal,
      passNo: r.passId ? (passById.get(r.passId)?.passNo ?? null) : null,
      name: r.passId ? (passById.get(r.passId)?.name ?? null) : null,
      admissionId: r.admissionId,
      by: names.user(r.byId),
    })),
  };
}

// ================================================================================================================
// Discharge
// ================================================================================================================
export async function adviseDischarge(id: string, input: In<typeof S.DischargeAdvice>, meta: Meta) {
  const checklist = await getAppSetting('ipd.dischargeChecklist');
  await prisma.$transaction(async (tx) => {
    const a = await lockAdmission(tx, id);
    if (a.status !== 'ADMITTED') throw invalidState(`Admission ${a.ipNo} is ${a.status.toLowerCase()}.`);
    const items = checklist.filter((i) => i.item !== 'TPA' || a.payer !== 'CASH');
    await tx.ipdDischargeItem.deleteMany({ where: { admissionId: id } });
    await tx.ipdDischargeItem.createMany({
      data: items.map((i) => ({ admissionId: id, item: i.item, mandatory: i.mandatory })),
    });
    const now = new Date();
    await tx.ipdAdmission.update({
      where: { id },
      data: {
        status: 'DISCHARGE_ADVISED',
        dischargeAdvisedAt: now,
        dischargeAdvisedById: meta.actorId,
        dischargePlannedAt: input.plannedAt ?? null,
      },
    });
    await audit(tx, {
      ...meta,
      action: 'advise_discharge',
      entity: 'ipd_admission',
      entityId: id,
      before: { status: a.status },
      after: {
        status: 'DISCHARGE_ADVISED',
        plannedAt: input.plannedAt ?? null,
        items: items.map((i) => i.item),
      },
    });
  });
  return getAdmission(id);
}

export async function cancelDischargeAdvice(id: string, input: In<typeof S.CancelBody>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const a = await lockAdmission(tx, id);
    if (a.status !== 'DISCHARGE_ADVISED') throw invalidState('Discharge has not been advised.');
    await tx.ipdDischargeItem.deleteMany({ where: { admissionId: id } });
    await tx.ipdAdmission.update({
      where: { id },
      data: {
        status: 'ADMITTED',
        dischargeAdvisedAt: null,
        dischargeAdvisedById: null,
        dischargePlannedAt: null,
      },
    });
    await audit(tx, {
      ...meta,
      action: 'cancel_discharge_advice',
      entity: 'ipd_admission',
      entityId: id,
      before: { status: a.status, dischargeAdvisedAt: a.dischargeAdvisedAt },
      after: { status: 'ADMITTED', reason: input.reason },
    });
  });
  return getAdmission(id);
}

export async function clearItem(
  id: string,
  item: In<typeof S.ChecklistItem>,
  input: In<typeof S.Clearance>,
  meta: Meta,
) {
  return prisma.$transaction(async (tx) => {
    const a = await lockAdmission(tx, id);
    if (a.status !== 'DISCHARGE_ADVISED') throw invalidState('Discharge has not been advised.');
    const before = await tx.ipdDischargeItem.findUnique({
      where: { admissionId_item: { admissionId: id, item } },
    });
    if (!before) throw notFound('ITEM_NOT_FOUND', `${item} is not on this discharge checklist.`);
    if (input.status === 'NA' && before.mandatory) {
      throw unprocessable('ITEM_MANDATORY', `${item} is mandatory; it cannot be marked not applicable.`);
    }
    const row = await tx.ipdDischargeItem.update({
      where: { admissionId_item: { admissionId: id, item } },
      data: { status: input.status, note: input.note ?? null, doneById: meta.actorId, doneAt: new Date() },
    });
    await audit(tx, {
      ...meta,
      action: 'clear',
      entity: 'ipd_discharge_item',
      entityId: id,
      before: { item, status: before.status },
      after: { item, status: row.status, note: row.note },
    });
    return toItem(row, await lookups({ users: [meta.actorId] }));
  });
}

export async function dischargeCockpit(q: { wardId?: string }) {
  const where: Prisma.IpdAdmissionWhereInput = { status: 'DISCHARGE_ADVISED' };
  if (q.wardId) {
    const beds = await prisma.ipdBed.findMany({ where: { wardId: q.wardId }, select: { id: true } });
    where.currentBedId = { in: beds.map((b) => b.id) };
  }
  const rows = await prisma.ipdAdmission.findMany({
    where,
    include: { checklist: true },
    orderBy: { dischargeAdvisedAt: 'asc' },
    take: 200,
  });
  const [names, places] = await Promise.all([
    lookups({
      patients: rows.map((r) => r.patientId),
      doctors: rows.map((r) => r.doctorId),
      departments: rows.map((r) => r.departmentId),
      users: rows.flatMap((r) => r.checklist.flatMap((i) => (i.doneById ? [i.doneById] : []))),
    }),
    bedsAndWards(rows.flatMap((r) => (r.currentBedId ? [r.currentBedId] : []))),
  ]);
  const now = Date.now();
  return {
    items: rows.map((r) => ({
      ...toSummary(r, names, places),
      checklist: sortItems(r.checklist.map((i) => toItem(i, names))),
      pendingMandatory: r.checklist.filter((i) => i.mandatory && i.status !== 'DONE').length,
      advisedMinutesAgo: r.dischargeAdvisedAt
        ? Math.floor((now - r.dischargeAdvisedAt.getTime()) / 60_000)
        : 0,
    })),
  };
}

/**
 * Discharge. NORMAL / REFERRED need the advice and every mandatory clearance (BR-13); LAMA / DAMA the signed form
 * and a witness (BR-14); EXPIRED the cause and time of death, and marks the patient record deceased. The bed goes
 * to cleaning (terminal after a death or isolation, BR-16); passes expire; an open transfer is cancelled.
 */
export async function discharge(id: string, input: In<typeof S.Discharge>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const a = await lockAdmission(tx, id);
    assertActive(a);
    const need: FieldError[] = [];
    const needIf = (ok: unknown, path: string, message: string) => {
      if (!ok) need.push({ path, message });
    };
    if (input.type === 'NORMAL' || input.type === 'REFERRED') {
      if (a.status !== 'DISCHARGE_ADVISED') throw invalidState('Discharge has not been advised yet.');
      const pending = await tx.ipdDischargeItem.findMany({
        where: { admissionId: id, mandatory: true, status: { not: 'DONE' } },
      });
      if (pending.length) {
        throw unprocessable(
          'CLEARANCE_PENDING',
          `Clearances pending: ${sortItems(pending)
            .map((p) => p.item)
            .join(', ')}.`,
          sortItems(pending).map((p) => ({ path: `checklist.${p.item}`, message: 'Pending' })),
        );
      }
      if (input.type === 'REFERRED') needIf(input.referredTo, 'referredTo', 'Name the hospital referred to');
    }
    if (input.type === 'LAMA' || input.type === 'DAMA') {
      const form = await tx.ipdDocument.count({
        where: { admissionId: id, kind: input.type === 'LAMA' ? 'LAMA_FORM' : 'DAMA_FORM' },
      });
      if (!form) throw unprocessable('FORM_REQUIRED', `Upload the signed ${input.type} form first.`);
      needIf(input.witnessName, 'witnessName', 'A witness is required');
    }
    if (input.type === 'EXPIRED') {
      needIf(input.causeOfDeath, 'causeOfDeath', 'Cause of death is required');
      needIf(input.deathAt, 'deathAt', 'Time of death is required');
      if (input.deathAt && input.deathAt > new Date())
        need.push({ path: 'deathAt', message: 'Not in the future' });
    }
    if (input.type === 'ABSCONDED') needIf(input.note, 'note', 'Describe when the patient was last seen');
    if (need.length) throw unprocessable('DETAILS_REQUIRED', 'Some discharge details are missing.', need);

    await vacate(tx, a, meta.actorId, `Discharged (${input.type})`, input.type === 'EXPIRED');
    if (input.type === 'EXPIRED') await markDeceased(tx, a.patientId, meta);
    const details = Object.fromEntries(
      Object.entries({
        note: input.note,
        witnessName: input.witnessName,
        witnessRelation: input.witnessRelation,
        referredTo: input.referredTo,
        causeOfDeath: input.causeOfDeath,
        deathAt: input.deathAt?.toISOString(),
      }).filter(([, v]) => v !== undefined),
    );
    const now = new Date();
    await tx.ipdAdmission.update({
      where: { id },
      data: {
        status: 'DISCHARGED',
        dischargeType: input.type,
        dischargedAt: now,
        dischargedById: meta.actorId,
        dischargeDetails: details,
        currentBedId: null,
      },
    });
    await audit(tx, {
      ...meta,
      action: 'discharge',
      entity: 'ipd_admission',
      entityId: id,
      before: { status: a.status, currentBedId: a.currentBedId },
      after: { status: 'DISCHARGED', dischargeType: input.type, details },
    });
  });
  return getAdmission(id);
}

// ================================================================================================================
// For other modules
// ================================================================================================================
/**
 * Where an admitted patient is now (pharmacy issues to the ward, A13), or null when not admitted.
 */
export async function currentLocation(patientId: string) {
  const a = await prisma.ipdAdmission.findFirst({ where: { patientId, status: { in: ACTIVE } } });
  if (!a) return null;
  const bed = a.currentBedId
    ? await prisma.ipdBed.findUnique({ where: { id: a.currentBedId }, include: { ward: true } })
    : null;
  return {
    admissionId: a.id,
    ipNo: a.ipNo,
    status: a.status,
    bed: bed ? { id: bed.id, code: bed.code, status: bed.status } : null,
    ward: bed ? { ...wardRef(bed.ward), type: bed.ward.type } : null,
  };
}

/** The bed timeline of an admission, oldest first (billing charges bed rent from it, A14). */
export async function bedTimeline(admissionId: string) {
  const a = await prisma.ipdAdmission.findUnique({
    where: { id: admissionId },
    include: { assignments: { orderBy: { fromAt: 'asc' } } },
  });
  if (!a) throw admissionNotFound();
  return {
    admissionId: a.id,
    ipNo: a.ipNo,
    patientId: a.patientId,
    payer: a.payer,
    status: a.status,
    admittedAt: a.admittedAt,
    dischargedAt: a.dischargedAt,
    segments: a.assignments.map((x) => ({
      bedId: x.bedId,
      category: x.category,
      tariffClass: x.tariffClass,
      reason: x.reason,
      fromAt: x.fromAt,
      toAt: x.toAt,
    })),
  };
}

// ================================================================================================================
// For the inpatient EMR and nursing (A12): they never read ipd tables themselves.
// ================================================================================================================
export type AdmissionForEmr = {
  id: string;
  ipNo: string;
  patientId: string;
  doctorId: string;
  departmentId: string;
  status: AdmissionRow['status'];
  /** ADMITTED or DISCHARGE_ADVISED: orders, notes, vitals and doses may be recorded */
  active: boolean;
  admittedAt: Date;
  dischargeAdvisedAt: Date | null;
  dischargedAt: Date | null;
  dischargeType: AdmissionRow['dischargeType'];
  provisionalDiagnosis: string;
  mlc: boolean;
  bed: { code: string; wardId: string; wardName: string } | null;
};

/** The admission an inpatient record belongs to (inside the caller's transaction when given). */
export async function admissionForEmr(id: string, db: Tx = prisma): Promise<AdmissionForEmr> {
  const a = await db.ipdAdmission.findUnique({ where: { id } });
  if (!a) throw admissionNotFound();
  const bed = a.currentBedId
    ? await db.ipdBed.findUnique({ where: { id: a.currentBedId }, include: { ward: true } })
    : null;
  return {
    id: a.id,
    ipNo: a.ipNo,
    patientId: a.patientId,
    doctorId: a.doctorId,
    departmentId: a.departmentId,
    status: a.status,
    active: ACTIVE.includes(a.status as 'ADMITTED'),
    admittedAt: a.admittedAt,
    dischargeAdvisedAt: a.dischargeAdvisedAt,
    dischargedAt: a.dischargedAt,
    dischargeType: a.dischargeType,
    provisionalDiagnosis: a.provisionalDiagnosis,
    mlc: a.mlc,
    bed: bed ? { code: bed.code, wardId: bed.wardId, wardName: bed.ward.name } : null,
  };
}

/** The running admissions (of one ward), for the nursing ward list: one query for admissions, one for beds. */
export async function activeAdmissionsForEmr(
  q: { wardId?: string; doctorId?: string } = {},
): Promise<AdmissionForEmr[]> {
  const where: Prisma.IpdAdmissionWhereInput = {
    status: { in: ACTIVE },
    ...(q.doctorId ? { doctorId: q.doctorId } : {}),
  };
  if (q.wardId) {
    const beds = await prisma.ipdBed.findMany({ where: { wardId: q.wardId }, select: { id: true } });
    where.currentBedId = { in: beds.map((b) => b.id) };
  }
  const rows = await prisma.ipdAdmission.findMany({ where, orderBy: { admittedAt: 'asc' }, take: 500 });
  const beds = await prisma.ipdBed.findMany({
    where: { id: { in: rows.flatMap((r) => (r.currentBedId ? [r.currentBedId] : [])) } },
    include: { ward: true },
  });
  const bedOf = new Map(beds.map((b) => [b.id, { code: b.code, wardId: b.wardId, wardName: b.ward.name }]));
  return rows
    .map((a) => ({
      id: a.id,
      ipNo: a.ipNo,
      patientId: a.patientId,
      doctorId: a.doctorId,
      departmentId: a.departmentId,
      status: a.status,
      active: true,
      admittedAt: a.admittedAt,
      dischargeAdvisedAt: a.dischargeAdvisedAt,
      dischargedAt: a.dischargedAt,
      dischargeType: a.dischargeType,
      provisionalDiagnosis: a.provisionalDiagnosis,
      mlc: a.mlc,
      bed: a.currentBedId ? (bedOf.get(a.currentBedId) ?? null) : null,
    }))
    .sort((x, y) => (x.bed?.code ?? '').localeCompare(y.bed?.code ?? '', 'en', { numeric: true }));
}

/**
 * Another module's work clears one item of the discharge checklist, inside that module's transaction (the signed
 * discharge summary clears SUMMARY, A12; the pharmacy's returns clearance clears PHARMACY, A13).
 * Does nothing when discharge is not advised, the item is not on the checklist, or it is already done.
 */
export async function markChecklistItemDone(
  tx: Tx,
  admissionId: string,
  item: 'SUMMARY' | 'PHARMACY' | 'BILLING',
  note: string,
  meta: Meta,
): Promise<boolean> {
  const a = await lockAdmission(tx, admissionId);
  if (a.status !== 'DISCHARGE_ADVISED') return false;
  const before = await tx.ipdDischargeItem.findUnique({
    where: { admissionId_item: { admissionId, item } },
  });
  if (!before || before.status === 'DONE') return false;
  await tx.ipdDischargeItem.update({
    where: { admissionId_item: { admissionId, item } },
    data: { status: 'DONE', note, doneById: meta.actorId, doneAt: new Date() },
  });
  await audit(tx, {
    ...meta,
    action: 'clear',
    entity: 'ipd_discharge_item',
    entityId: admissionId,
    before: { item, status: before.status },
    after: { item, status: 'DONE', note },
  });
  return true;
}

/**
 * Undoes another module's clearance, inside that module's transaction (billing reopens a settled account, A14).
 * Does nothing once the patient has left, or when the item is not done.
 */
export async function markChecklistItemPending(
  tx: Tx,
  admissionId: string,
  item: 'BILLING',
  note: string,
  meta: Meta,
): Promise<boolean> {
  const a = await lockAdmission(tx, admissionId);
  if (a.status !== 'DISCHARGE_ADVISED') return false;
  const before = await tx.ipdDischargeItem.findUnique({
    where: { admissionId_item: { admissionId, item } },
  });
  if (!before || before.status !== 'DONE') return false;
  await tx.ipdDischargeItem.update({
    where: { admissionId_item: { admissionId, item } },
    data: { status: 'PENDING', note, doneById: null, doneAt: null },
  });
  await audit(tx, {
    ...meta,
    action: 'reopen',
    entity: 'ipd_discharge_item',
    entityId: admissionId,
    before: { item, status: before.status },
    after: { item, status: 'PENDING', note },
  });
  return true;
}

/** The signed discharge summary clears the SUMMARY item (see markChecklistItemDone). */
export const markSummaryItemDone = (tx: Tx, admissionId: string, meta: Meta) =>
  markChecklistItemDone(tx, admissionId, 'SUMMARY', 'Discharge summary signed', meta);

/** Admissions by id with their current ward and bed, for other modules' lists (pharmacy worklist, A13). */
export async function admissionBriefs(ids: readonly string[]) {
  type Brief = {
    id: string;
    ipNo: string;
    patientId: string;
    status: AdmissionRow['status'];
    ward: { id: string; code: string; name: string } | null;
    bedCode: string | null;
  };
  if (!ids.length) return new Map<string, Brief>();
  const rows = await prisma.ipdAdmission.findMany({
    where: { id: { in: [...new Set(ids)] } },
    select: { id: true, ipNo: true, patientId: true, status: true, currentBedId: true },
  });
  const beds = await prisma.ipdBed.findMany({
    where: { id: { in: rows.flatMap((r) => (r.currentBedId ? [r.currentBedId] : [])) } },
    include: { ward: { select: { id: true, code: true, name: true } } },
  });
  const bedOf = new Map(beds.map((b) => [b.id, b]));
  return new Map(
    rows.map((r): [string, Brief] => {
      const bed = r.currentBedId ? bedOf.get(r.currentBedId) : undefined;
      return [
        r.id,
        {
          id: r.id,
          ipNo: r.ipNo,
          patientId: r.patientId,
          status: r.status,
          ward: bed ? bed.ward : null,
          bedCode: bed ? bed.code : null,
        },
      ];
    }),
  );
}

/** Wards by id (code, name), for other modules' lists. */
export async function wardsByIds(ids: readonly string[]) {
  if (!ids.length) return new Map<string, { id: string; code: string; name: string }>();
  const rows = await prisma.ipdWard.findMany({
    where: { id: { in: [...new Set(ids)] } },
    select: { id: true, code: true, name: true },
  });
  return new Map(rows.map((r) => [r.id, r]));
}
