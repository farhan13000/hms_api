// Nursing (A12, spec M04): the ward list, vitals with NEWS2 (stored by the EMR module), the admission assessment,
// fall / pressure-sore risk scores, intake / output, shift notes, SBAR handovers, care tasks and the MAR with the
// bedside checks (right patient, drug, dose, time; a witness for high-risk drugs).
// Admission, order, vitals, patient, stock item and user data come only through those modules' services.
import type { z } from 'zod';
import { Prisma } from '../../generated/prisma/client.js';
import { audit } from '../../lib/audit.js';
import { conflict, notFound, unprocessable } from '../../lib/errors.js';
import { prisma, type Tx } from '../../lib/prisma.js';
import { verifyWitness } from '../auth/service.js';
import {
  eventTime,
  latestVitalsMany,
  listOrders,
  medicationOrderForMar,
  medicationOrdersForMar,
  recordWardVitals,
  vitalsOrderHoursMany,
  wardVitals,
  type MedicationOrderForMar,
} from '../emr/ip-service.js';
import { activeAdmissionsForEmr, admissionForEmr, type AdmissionForEmr } from '../ipd/service.js';
import { doctorBriefs } from '../masters/service.js';
import { patientBriefs } from '../patient/service.js';
import { getAppSetting } from '../settings/service.js';
import { itemByCode, itemsByIds } from '../stock/service.js';
import { userNames } from '../users/service.js';
import { topUpDoses } from './mar.js';
import {
  braden,
  courseEnd,
  doseTiming,
  ioBalance,
  isLateEntry,
  morse,
  outsideWindow,
  shiftAt,
} from './rules.js';
import type * as S from './schemas.js';

type In<T extends z.ZodType> = z.output<T>;
export type Meta = { actorId: string; ip?: string | null; requestId?: string | null };

const HOUR = 3_600_000;
const iso = (d: Date) => d.toISOString();
const isoOrNull = (d: Date | null) => (d ? d.toISOString() : null);
const person = (names: Map<string, string>, id: string) => ({ id, name: names.get(id) ?? '' });
const personOrNull = (names: Map<string, string>, id: string | null) => (id ? person(names, id) : null);

/** The admission, which must be running to record on it (409 INVALID_STATE). */
async function activeAdmission(id: string, db: Tx = prisma): Promise<AdmissionForEmr> {
  const a = await admissionForEmr(id, db);
  if (!a.active) {
    throw conflict('INVALID_STATE', `Admission ${a.ipNo} is ${a.status.toLowerCase().replace('_', ' ')}.`);
  }
  return a;
}

// ================================================================================================================
// Ward list
// ================================================================================================================
export async function wardOverview(q: In<typeof S.WardQuery>) {
  const now = new Date();
  const admissions = await activeAdmissionsForEmr(q);
  const ids = admissions.map((a) => a.id);
  const [patients, doctors, vitals, vitalsHours, defaultHours, window, dueDoses, tasks, risks] =
    await Promise.all([
      patientBriefs(admissions.map((a) => a.patientId)),
      doctorBriefs(admissions.map((a) => a.doctorId)),
      latestVitalsMany(ids),
      vitalsOrderHoursMany(ids),
      getAppSetting('nursing.vitalsEveryHours'),
      getAppSetting('nursing.marWindowMinutes'),
      prisma.nursingMarDose.findMany({
        where: {
          admissionId: { in: ids },
          status: 'DUE',
          scheduledAt: { lte: new Date(now.getTime() + HOUR) },
        },
        select: { admissionId: true, scheduledAt: true },
      }),
      prisma.nursingTask.groupBy({
        by: ['admissionId'],
        where: { admissionId: { in: ids }, status: 'OPEN' },
        _count: true,
      }),
      prisma.nursingRiskScore.findMany({
        where: { admissionId: { in: ids } },
        orderBy: { at: 'desc' },
        distinct: ['admissionId', 'kind'],
      }),
    ]);
  const taskCount = new Map(tasks.map((t) => [t.admissionId, t._count]));
  const items = admissions.map((a) => {
    const p = patients.get(a.patientId);
    const v = vitals.get(a.id);
    const every = vitalsHours.get(a.id) ?? defaultHours;
    const dueAt = v ? new Date(new Date(v.at).getTime() + every * HOUR) : a.admittedAt;
    const doses = dueDoses
      .filter((d) => d.admissionId === a.id)
      .map((d) => doseTiming(d.scheduledAt, now, window));
    const risk = (kind: 'MORSE' | 'BRADEN') =>
      risks.find((r) => r.admissionId === a.id && r.kind === kind)?.level ?? null;
    return {
      admissionId: a.id,
      ipNo: a.ipNo,
      patient: {
        id: a.patientId,
        uhid: p?.uhid ?? '',
        fullName: p?.fullName ?? '',
        gender: p?.gender ?? 'UNKNOWN',
        ageYears: p?.ageYears ?? null,
      },
      bed: a.bed,
      doctor: { id: a.doctorId, name: doctors.get(a.doctorId)?.name ?? '' },
      status: a.status,
      news2: v?.news2 ?? null,
      news2Risk: v?.news2Risk ?? null,
      vitalsDueAt: iso(dueAt),
      vitalsOverdue: dueAt < now,
      dosesDueNow: doses.filter((t) => t === 'DUE_NOW').length,
      dosesOverdue: doses.filter((t) => t === 'OVERDUE' || t === 'MISSED').length,
      openTasks: taskCount.get(a.id) ?? 0,
      fallRisk: risk('MORSE'),
      pressureRisk: risk('BRADEN'),
    };
  });
  return { items, asOf: iso(now) };
}

// ================================================================================================================
// Vitals (stored by the EMR module; nursing adds when the next set is due)
// ================================================================================================================
export const recordVitals = (admissionId: string, input: In<typeof S.RecordWardVitals>, meta: Meta) =>
  recordWardVitals(admissionId, input, meta);

export async function vitalsChart(admissionId: string) {
  const a = await admissionForEmr(admissionId);
  const [items, ordered, fallback] = await Promise.all([
    wardVitals(admissionId),
    vitalsOrderHoursMany([admissionId]),
    getAppSetting('nursing.vitalsEveryHours'),
  ]);
  const everyHours = ordered.get(admissionId) ?? fallback;
  const last = items[0];
  const nextDueAt = last ? new Date(new Date(last.at).getTime() + everyHours * HOUR) : a.admittedAt;
  return { items, everyHours, nextDueAt: iso(nextDueAt), overdue: a.active && nextDueAt < new Date() };
}

// ================================================================================================================
// Admission assessment
// ================================================================================================================
type AssessmentRow = Prisma.NursingAssessmentGetPayload<object>;
async function toAssessment(r: AssessmentRow) {
  const names = await userNames([r.createdById, r.updatedById]);
  return {
    id: r.id,
    admissionId: r.admissionId,
    data: r.data as Record<string, unknown>,
    createdBy: person(names, r.createdById),
    updatedBy: person(names, r.updatedById),
    createdAt: iso(r.createdAt),
    updatedAt: iso(r.updatedAt),
  };
}

export async function getAssessment(admissionId: string) {
  await admissionForEmr(admissionId);
  const row = await prisma.nursingAssessment.findUnique({ where: { admissionId } });
  if (!row) throw notFound('ASSESSMENT_NOT_FOUND', 'The admission assessment has not been written yet.');
  return toAssessment(row);
}

export async function saveAssessment(admissionId: string, input: In<typeof S.SaveAssessment>, meta: Meta) {
  const a = await activeAdmission(admissionId);
  const data = input.data as Prisma.InputJsonValue;
  const row = await prisma.$transaction(async (tx) => {
    const before = await tx.nursingAssessment.findUnique({ where: { admissionId } });
    const after = await tx.nursingAssessment.upsert({
      where: { admissionId },
      create: {
        admissionId,
        patientId: a.patientId,
        data,
        createdById: meta.actorId,
        updatedById: meta.actorId,
      },
      update: { data, updatedById: meta.actorId },
    });
    await audit(tx, {
      ...meta,
      action: before ? 'update' : 'create',
      entity: 'nursing_assessment',
      entityId: after.id,
      before: before ?? undefined,
      after,
    });
    return after;
  });
  return toAssessment(row);
}

// ================================================================================================================
// Risk scores
// ================================================================================================================
type RiskRow = Prisma.NursingRiskScoreGetPayload<object>;
const toRisk = (r: RiskRow, names: Map<string, string>) => ({
  id: r.id,
  admissionId: r.admissionId,
  kind: r.kind,
  items: r.items as Record<string, unknown>,
  score: r.score,
  level: r.level,
  recordedBy: person(names, r.recordedById),
  at: iso(r.at),
});

export async function recordRiskScore(admissionId: string, input: In<typeof S.RecordRiskScore>, meta: Meta) {
  const a = await activeAdmission(admissionId);
  const { score, level } = input.kind === 'MORSE' ? morse(input.items) : braden(input.items);
  const row = await prisma.$transaction(async (tx) => {
    const created = await tx.nursingRiskScore.create({
      data: {
        admissionId,
        patientId: a.patientId,
        kind: input.kind,
        items: input.items,
        score,
        level,
        recordedById: meta.actorId,
      },
    });
    await audit(tx, {
      ...meta,
      action: 'create',
      entity: 'nursing_risk_score',
      entityId: created.id,
      after: created,
    });
    return created;
  });
  return toRisk(row, await userNames([row.recordedById]));
}

export async function listRiskScores(admissionId: string) {
  await admissionForEmr(admissionId);
  const rows = await prisma.nursingRiskScore.findMany({
    where: { admissionId },
    orderBy: { at: 'desc' },
    take: 200,
  });
  const names = await userNames(rows.map((r) => r.recordedById));
  return { items: rows.map((r) => toRisk(r, names)) };
}

// ================================================================================================================
// Intake / output
// ================================================================================================================
type IoRow = Prisma.NursingIoEntryGetPayload<object>;
const toIo = (r: IoRow, names: Map<string, string>) => ({
  id: r.id,
  direction: r.direction,
  kind: r.kind,
  volumeMl: r.volumeMl,
  note: r.note,
  at: iso(r.at),
  recordedBy: person(names, r.recordedById),
});

export async function recordIo(admissionId: string, input: In<typeof S.RecordIo>, meta: Meta) {
  const a = await activeAdmission(admissionId);
  const at = eventTime(input.at, new Date(), a.admittedAt, 'body.at');
  const row = await prisma.$transaction(async (tx) => {
    const created = await tx.nursingIoEntry.create({
      data: {
        admissionId,
        patientId: a.patientId,
        direction: input.direction,
        kind: input.kind,
        volumeMl: input.volumeMl,
        note: input.note,
        at,
        recordedById: meta.actorId,
      },
    });
    await audit(tx, {
      ...meta,
      action: 'create',
      entity: 'nursing_io_entry',
      entityId: created.id,
      after: created,
    });
    return created;
  });
  return toIo(row, await userNames([row.recordedById]));
}

export async function ioChart(admissionId: string) {
  await admissionForEmr(admissionId);
  const [rows, dayStart] = await Promise.all([
    prisma.nursingIoEntry.findMany({ where: { admissionId }, orderBy: { at: 'desc' }, take: 2000 }),
    getAppSetting('nursing.ioDayStart'),
  ]);
  const names = await userNames(rows.map((r) => r.recordedById));
  return { items: rows.map((r) => toIo(r, names)), days: ioBalance(rows, dayStart), dayStart };
}

// ================================================================================================================
// Shift notes and handovers (append-only)
// ================================================================================================================
type NoteRow = Prisma.NursingNoteGetPayload<object>;
const toNote = (r: NoteRow, names: Map<string, string>) => ({
  id: r.id,
  admissionId: r.admissionId,
  shift: r.shift,
  text: r.text,
  eventAt: iso(r.eventAt),
  lateEntry: r.lateEntry,
  author: person(names, r.authorId),
  createdAt: iso(r.createdAt),
});

export async function createNote(admissionId: string, input: In<typeof S.CreateNote>, meta: Meta) {
  const a = await activeAdmission(admissionId);
  const now = new Date();
  const eventAt = eventTime(input.eventAt, now, a.admittedAt);
  const shift = input.shift ?? shiftAt(eventAt, await getAppSetting('nursing.shiftStarts'));
  const row = await prisma.$transaction(async (tx) => {
    const created = await tx.nursingNote.create({
      data: {
        admissionId,
        patientId: a.patientId,
        shift,
        text: input.text,
        eventAt,
        lateEntry: isLateEntry(eventAt, now),
        authorId: meta.actorId,
      },
    });
    await audit(tx, {
      ...meta,
      action: 'create',
      entity: 'nursing_note',
      entityId: created.id,
      after: created,
    });
    return created;
  });
  return toNote(row, await userNames([row.authorId]));
}

export async function listNotes(admissionId: string) {
  await admissionForEmr(admissionId);
  const rows = await prisma.nursingNote.findMany({
    where: { admissionId },
    orderBy: { eventAt: 'desc' },
    take: 500,
  });
  const names = await userNames(rows.map((r) => r.authorId));
  return { items: rows.map((r) => toNote(r, names)) };
}

type HandoverRow = Prisma.NursingHandoverGetPayload<object>;
const toHandover = (r: HandoverRow, names: Map<string, string>) => ({
  id: r.id,
  admissionId: r.admissionId,
  shift: r.shift,
  situation: r.situation,
  background: r.background,
  assessment: r.assessment,
  recommendation: r.recommendation,
  givenBy: person(names, r.givenById),
  createdAt: iso(r.createdAt),
});

export async function createHandover(admissionId: string, input: In<typeof S.CreateHandover>, meta: Meta) {
  const a = await activeAdmission(admissionId);
  const shift = input.shift ?? shiftAt(new Date(), await getAppSetting('nursing.shiftStarts'));
  const row = await prisma.$transaction(async (tx) => {
    const created = await tx.nursingHandover.create({
      data: {
        admissionId,
        patientId: a.patientId,
        shift,
        situation: input.situation,
        background: input.background,
        assessment: input.assessment,
        recommendation: input.recommendation,
        givenById: meta.actorId,
      },
    });
    await audit(tx, {
      ...meta,
      action: 'create',
      entity: 'nursing_handover',
      entityId: created.id,
      after: created,
    });
    return created;
  });
  return toHandover(row, await userNames([row.givenById]));
}

export async function listHandovers(admissionId: string) {
  await admissionForEmr(admissionId);
  const rows = await prisma.nursingHandover.findMany({
    where: { admissionId },
    orderBy: { createdAt: 'desc' },
    take: 200,
  });
  const names = await userNames(rows.map((r) => r.givenById));
  return { items: rows.map((r) => toHandover(r, names)) };
}

// ================================================================================================================
// Care tasks
// ================================================================================================================
type TaskRow = Prisma.NursingTaskGetPayload<object>;
function toTask(r: TaskRow, names: Map<string, string>, now = new Date()) {
  return {
    id: r.id,
    admissionId: r.admissionId,
    orderId: r.orderId,
    title: r.title,
    dueAt: isoOrNull(r.dueAt),
    overdue: r.status === 'OPEN' && !!r.dueAt && r.dueAt < now,
    status: r.status,
    note: r.note,
    doneBy: personOrNull(names, r.doneById),
    doneAt: isoOrNull(r.doneAt),
    cancelReason: r.cancelReason,
    createdBy: person(names, r.createdById),
    createdAt: iso(r.createdAt),
  };
}
const taskNames = (rows: TaskRow[]) =>
  userNames(rows.flatMap((r) => [r.createdById, ...(r.doneById ? [r.doneById] : [])]));

export async function createTask(admissionId: string, input: In<typeof S.CreateTask>, meta: Meta) {
  const a = await activeAdmission(admissionId);
  if (input.orderId) {
    const orders = await listOrders(admissionId, { status: 'ALL' });
    if (!orders.items.some((o) => o.id === input.orderId)) {
      throw unprocessable('UNKNOWN_ORDER', 'This order is not one of this admission.', [
        { path: 'body.orderId', message: 'Unknown order' },
      ]);
    }
  }
  const row = await prisma.$transaction(async (tx) => {
    const created = await tx.nursingTask.create({
      data: {
        admissionId,
        patientId: a.patientId,
        orderId: input.orderId ?? null,
        title: input.title,
        dueAt: input.dueAt ? new Date(input.dueAt) : null,
        note: input.note,
        createdById: meta.actorId,
      },
    });
    await audit(tx, {
      ...meta,
      action: 'create',
      entity: 'nursing_task',
      entityId: created.id,
      after: created,
    });
    return created;
  });
  return toTask(row, await taskNames([row]));
}

export async function listTasks(admissionId: string, q: In<typeof S.TaskListQuery>) {
  await admissionForEmr(admissionId);
  const rows = await prisma.nursingTask.findMany({
    where: { admissionId, ...(q.status === 'OPEN' ? { status: 'OPEN' } : {}) },
    orderBy: [{ status: 'asc' }, { dueAt: 'asc' }, { createdAt: 'asc' }],
    take: 500,
  });
  const names = await taskNames(rows);
  return { items: rows.map((r) => toTask(r, names)) };
}

async function closeTask(id: string, done: boolean, text: string | undefined, meta: Meta) {
  const row = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM nursing_tasks WHERE id = ${id}::uuid FOR UPDATE`;
    const before = await tx.nursingTask.findUnique({ where: { id } });
    if (!before) throw notFound('TASK_NOT_FOUND', 'Task not found.');
    if (before.status !== 'OPEN')
      throw conflict('TASK_NOT_OPEN', `This task is ${before.status.toLowerCase()}.`);
    const after = await tx.nursingTask.update({
      where: { id },
      data: done
        ? { status: 'DONE', doneById: meta.actorId, doneAt: new Date(), ...(text ? { note: text } : {}) }
        : { status: 'CANCELLED', cancelReason: text! },
    });
    await audit(tx, {
      ...meta,
      action: done ? 'complete' : 'cancel',
      entity: 'nursing_task',
      entityId: id,
      before: { status: before.status },
      after: { status: after.status, note: after.note, cancelReason: after.cancelReason },
    });
    return after;
  });
  return toTask(row, await taskNames([row]));
}
export const completeTask = (id: string, input: In<typeof S.CompleteTask>, meta: Meta) =>
  closeTask(id, true, input.note, meta);
export const cancelTask = (id: string, input: In<typeof S.CancelTask>, meta: Meta) =>
  closeTask(id, false, input.reason, meta);

// ================================================================================================================
// MAR
// ================================================================================================================
type DoseRow = Prisma.NursingMarDoseGetPayload<object>;
const num = (d: Prisma.Decimal) => d.toNumber();

function toDose(r: DoseRow, names: Map<string, string>, now: Date, windowMinutes: number) {
  return {
    id: r.id,
    orderId: r.orderId,
    scheduledAt: iso(r.scheduledAt),
    dose: num(r.dose),
    prn: r.prn,
    status: r.status,
    timing: r.status === 'DUE' ? doseTiming(r.scheduledAt, now, windowMinutes) : null,
    givenAt: isoOrNull(r.givenAt),
    doseGiven: r.doseGiven ? num(r.doseGiven) : null,
    late: r.late,
    reason: r.reason,
    recordedBy: personOrNull(names, r.recordedById),
    witness: personOrNull(names, r.witnessById),
    recordedAt: isoOrNull(r.recordedAt),
  };
}
const doseNames = (rows: DoseRow[]) =>
  userNames(rows.flatMap((r) => [r.recordedById, r.witnessById].filter((x): x is string => !!x)));

/**
 * Running scheduled orders whose doses end less than a day ahead get topped up (open-ended orders hold 48 h;
 * courses longer than 30 days are generated in parts).
 */
async function topUp(orders: MedicationOrderForMar[], now: Date) {
  const running = orders.filter((o) => o.status === 'ACTIVE' && !o.prn);
  if (!running.length) return;
  const last = await prisma.nursingMarDose.groupBy({
    by: ['orderId'],
    where: { orderId: { in: running.map((o) => o.id) } },
    _max: { scheduledAt: true },
  });
  const lastAt = new Map(last.map((l) => [l.orderId, l._max.scheduledAt]));
  const soon = now.getTime() + 24 * HOUR;
  const stale = running.filter((o) => {
    const end = courseEnd(o);
    const latest = lastAt.get(o.id);
    if (!latest) return !end || end.getTime() > now.getTime();
    return latest.getTime() < soon && (!end || end.getTime() > latest.getTime());
  });
  if (stale.length) await topUpDoses(stale, now);
}

export async function mar(admissionId: string, q: In<typeof S.MarQuery>) {
  await admissionForEmr(admissionId);
  const now = new Date();
  const from = q.from ? new Date(q.from) : new Date(now.getTime() - 24 * HOUR);
  const to = q.to ? new Date(q.to) : new Date(now.getTime() + 24 * HOUR);
  if (to <= from || to.getTime() - from.getTime() > 31 * 24 * HOUR) {
    throw unprocessable('INVALID_RANGE', 'Choose a range of up to 31 days.', [
      { path: 'query.to', message: 'After from, up to 31 days' },
    ]);
  }
  const orders = await medicationOrdersForMar(admissionId);
  await topUp(orders, now);
  const [doses, windowMinutes, items] = await Promise.all([
    prisma.nursingMarDose.findMany({
      where: { admissionId, scheduledAt: { gte: from, lt: to } },
      orderBy: { scheduledAt: 'asc' },
    }),
    getAppSetting('nursing.marWindowMinutes'),
    itemsByIds(orders.flatMap((o) => (o.stockItemId ? [o.stockItemId] : []))),
  ]);
  const names = await doseNames(doses);
  return {
    admissionId,
    from: iso(from),
    to: iso(to),
    windowMinutes,
    orders: orders
      // stopped orders stay on the MAR only while they have doses in the range
      .filter((o) => o.status === 'ACTIVE' || doses.some((d) => d.orderId === o.id))
      .map((o) => ({
        orderId: o.id,
        orderNo: o.orderNo,
        status: o.status,
        title: o.title,
        drugName: o.drugName,
        genericName: o.genericName,
        dose: o.dose,
        doseUnit: o.doseUnit,
        route: o.route,
        frequency: o.frequency,
        prn: o.prn,
        highRisk: o.highRisk,
        stockItemId: o.stockItemId,
        itemCode: o.stockItemId ? (items.get(o.stockItemId)?.code ?? null) : null,
        barcode: o.stockItemId ? (items.get(o.stockItemId)?.barcode ?? null) : null,
        startAt: iso(o.startAt),
        stopAt: isoOrNull(o.stopAt),
        doses: doses.filter((d) => d.orderId === o.id).map((d) => toDose(d, names, now, windowMinutes)),
      })),
  };
}

const norm = (s: string | null | undefined) => (s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

type Scan = {
  wristbandCode: string;
  drugCode: string;
  doseGiven: number;
  witness?: { username: string; password: string } | undefined;
};

/**
 * The bedside checks, all before anything is written (spec: "match? MAR given, else block + reason"):
 * right patient (the wristband's IP number or UHID), right drug (the scanned item is the ordered one, or has the
 * ordered generic), right dose (as ordered), and a second nurse for a high-risk drug. Returns the witness.
 */
async function bedsideChecks(
  a: AdmissionForEmr,
  order: MedicationOrderForMar,
  expectedDose: number,
  scan: Scan,
  meta: Meta,
): Promise<string | null> {
  const patient = (await patientBriefs([a.patientId])).get(a.patientId);
  const band = norm(scan.wristbandCode);
  if (band !== norm(a.ipNo) && band !== norm(patient?.uhid)) {
    throw unprocessable(
      'PATIENT_MISMATCH',
      'Wrong patient: the wristband scanned is not this patient. Do not give.',
      [{ path: 'body.wristbandCode', message: 'Not this patient' }],
    );
  }
  const item = await itemByCode(scan.drugCode);
  const rightDrug =
    !!item &&
    ((order.stockItemId !== null && item.id === order.stockItemId) ||
      (!!item.genericName && norm(item.genericName) === norm(order.genericName)));
  if (!rightDrug) {
    throw unprocessable('DRUG_MISMATCH', `Wrong medicine: the order is for ${order.drugName}. Do not give.`, [
      { path: 'body.drugCode', message: item ? `Scanned ${item.name}` : 'Unknown barcode' },
    ]);
  }
  if (Math.abs(scan.doseGiven - expectedDose) > 0.0005) {
    throw unprocessable('DOSE_MISMATCH', `The dose due is ${expectedDose} ${order.doseUnit}.`, [
      { path: 'body.doseGiven', message: `Due: ${expectedDose} ${order.doseUnit}` },
    ]);
  }
  if (!order.highRisk) return null;
  if (!scan.witness) {
    throw unprocessable('WITNESS_REQUIRED', 'High-risk medicine: a second nurse must check and confirm.', [
      { path: 'body.witness', message: 'Second nurse needed' },
    ]);
  }
  const witness = await verifyWitness(scan.witness, 'nursing.mar.administer');
  if (witness.id === meta.actorId) {
    throw unprocessable('WITNESS_INVALID', 'The witness must be a different person.', [
      { path: 'witness', message: 'Someone else must witness' },
    ]);
  }
  return witness.id;
}

function givenTime(value: string | undefined, now: Date): Date {
  const at = value ? new Date(value) : now;
  if (at > new Date(now.getTime() + 5 * 60_000) || at < new Date(now.getTime() - 24 * HOUR)) {
    throw unprocessable('INVALID_GIVEN_TIME', 'The time given must be within the last 24 hours.', [
      { path: 'body.givenAt', message: 'Within the last 24 hours' },
    ]);
  }
  return at;
}

async function lockDose(tx: Tx, id: string): Promise<DoseRow> {
  await tx.$queryRaw`SELECT id FROM nursing_mar_doses WHERE id = ${id}::uuid FOR UPDATE`;
  const row = await tx.nursingMarDose.findUnique({ where: { id } });
  if (!row) throw notFound('DOSE_NOT_FOUND', 'Dose not found.');
  return row;
}
const notDue = (d: DoseRow) => conflict('DOSE_NOT_DUE', `This dose is already ${d.status.toLowerCase()}.`);

async function oneDose(row: DoseRow) {
  const windowMinutes = await getAppSetting('nursing.marWindowMinutes');
  return toDose(row, await doseNames([row]), new Date(), windowMinutes);
}

export async function administer(id: string, input: In<typeof S.Administer>, meta: Meta) {
  const dose = await prisma.nursingMarDose.findUnique({ where: { id } });
  if (!dose) throw notFound('DOSE_NOT_FOUND', 'Dose not found.');
  if (dose.status !== 'DUE') throw notDue(dose);
  const [a, order, windowMinutes] = await Promise.all([
    activeAdmission(dose.admissionId),
    medicationOrderForMar(dose.orderId),
    getAppSetting('nursing.marWindowMinutes'),
  ]);
  const now = new Date();
  const givenAt = givenTime(input.givenAt, now);
  const late = outsideWindow(dose.scheduledAt, givenAt, windowMinutes);
  if (late && !input.reason?.trim()) {
    throw unprocessable(
      'LATE_REASON_REQUIRED',
      `This dose was due at a different time (more than ${windowMinutes} minutes away). Give the reason.`,
      [{ path: 'body.reason', message: 'Reason for the time' }],
    );
  }
  const witnessId = await bedsideChecks(a, order, num(dose.dose), input, meta);
  const row = await prisma.$transaction(async (tx) => {
    const before = await lockDose(tx, id);
    if (before.status !== 'DUE') throw notDue(before);
    const after = await tx.nursingMarDose.update({
      where: { id },
      data: {
        status: 'GIVEN',
        givenAt,
        doseGiven: new Prisma.Decimal(input.doseGiven),
        scannedCode: input.drugCode,
        patientScanOk: true,
        drugScanOk: true,
        late,
        reason: input.reason?.trim() || null,
        recordedById: meta.actorId,
        witnessById: witnessId,
        recordedAt: now,
      },
    });
    await audit(tx, {
      ...meta,
      action: 'administer',
      entity: 'nursing_mar_dose',
      entityId: id,
      before,
      after,
    });
    return after;
  });
  return oneDose(row);
}

export async function notGiven(id: string, input: In<typeof S.NotGiven>, meta: Meta) {
  const row = await prisma.$transaction(async (tx) => {
    const before = await lockDose(tx, id);
    if (before.status !== 'DUE') throw notDue(before);
    const after = await tx.nursingMarDose.update({
      where: { id },
      data: {
        status: input.status,
        reason: input.reason,
        recordedById: meta.actorId,
        recordedAt: new Date(),
      },
    });
    await audit(tx, {
      ...meta,
      action: input.status === 'HELD' ? 'hold' : 'refuse',
      entity: 'nursing_mar_dose',
      entityId: id,
      before,
      after,
    });
    return after;
  });
  return oneDose(row);
}

/** An as-needed (SOS) dose: recorded as given at the time given, after the same bedside checks. */
export async function givePrn(admissionId: string, input: In<typeof S.GivePrn>, meta: Meta) {
  const a = await activeAdmission(admissionId);
  const order = await medicationOrderForMar(input.orderId);
  if (order.admissionId !== admissionId) {
    throw notFound('ORDER_NOT_FOUND', 'This order is not one of this admission.');
  }
  if (order.status !== 'ACTIVE') {
    throw conflict('ORDER_NOT_ACTIVE', `Order ${order.orderNo} is ${order.status.toLowerCase()}.`);
  }
  if (!order.prn) {
    throw unprocessable('NOT_PRN', 'This medicine is given on schedule: give it from its planned dose.', [
      { path: 'body.orderId', message: 'Not an as-needed order' },
    ]);
  }
  const now = new Date();
  const givenAt = givenTime(input.givenAt, now);
  const witnessId = await bedsideChecks(a, order, order.dose, input, meta);
  const row = await prisma.$transaction(async (tx) => {
    const created = await tx.nursingMarDose.create({
      data: {
        orderId: order.id,
        admissionId,
        patientId: a.patientId,
        scheduledAt: givenAt,
        dose: new Prisma.Decimal(order.dose),
        prn: true,
        status: 'GIVEN',
        givenAt,
        doseGiven: new Prisma.Decimal(input.doseGiven),
        scannedCode: input.drugCode,
        patientScanOk: true,
        drugScanOk: true,
        reason: input.reason,
        recordedById: meta.actorId,
        witnessById: witnessId,
        recordedAt: now,
      },
    });
    await audit(tx, {
      ...meta,
      action: 'administer',
      entity: 'nursing_mar_dose',
      entityId: created.id,
      after: created,
    });
    return created;
  });
  return oneDose(row);
}
