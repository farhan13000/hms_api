// Inpatient EMR (A12, spec M04): doctor orders (CPOE) with the MAR schedule, IP notes (progress / consultant visit /
// referral; draft → signed, then addenda), the discharge summary (auto-filled, signed, then addenda) and the death
// record (MCCD; drafted, submitted, approved by a second person). Keyed by the IPD admission.
// Admission, patient, doctor, stock item, billing and user data come only through those modules' services.
import type { z } from 'zod';
import { Prisma } from '../../generated/prisma/client.js';
import { audit } from '../../lib/audit.js';
import { conflict, forbidden, notFound, unprocessable, type FieldError } from '../../lib/errors.js';
import { next } from '../../lib/numbering.js';
import { prisma, type Tx } from '../../lib/prisma.js';
import { dbDateToString, formatDateIST, stringToDbDate } from '../../lib/time.js';
import { addCharge } from '../billing/service.js';
import { admissionForEmr, markSummaryItemDone, type AdmissionForEmr } from '../ipd/service.js';
import { departmentBriefs, doctorBriefs, doctorForEmr, doctorForUser } from '../masters/service.js';
import { anyDoseGiven, cancelDosesFrom, scheduleDoses, type MarOrder } from '../nursing/mar.js';
import { isLateEntry, news2, parseOrderFrequency } from '../nursing/rules.js';
import { cancelFromEmr as cancelLabFromEmr, createFromEmr as createLabFromEmr } from '../lab/service.js';
import { activeAlerts } from '../patient/service.js';
import { getAppSetting } from '../settings/service.js';
import { itemsByIds } from '../stock/service.js';
import { userNames } from '../users/service.js';
import type * as S from './ip-schemas.js';
import {
  allergyWarnings,
  duplicateWarnings,
  outOfRange,
  type RxLineForCheck,
  type RxWarning,
} from './rules.js';

type In<T extends z.ZodType> = z.output<T>;
export type Meta = { actorId: string; ip?: string | null; requestId?: string | null };
/** Who is asking, with the permissions the rules depend on (read in routes.ts). */
export type Actor = { id: string; canPrescribe?: boolean; canSignAny?: boolean };

const iso = (d: Date) => d.toISOString();
const isoOrNull = (d: Date | null) => (d ? d.toISOString() : null);
const isUniqueViolation = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
const person = (names: Map<string, string>, id: string) => ({ id, name: names.get(id) ?? '' });
const personOrNull = (names: Map<string, string>, id: string | null) => (id ? person(names, id) : null);

const invalidState = (detail: string) => conflict('INVALID_STATE', detail);
/**
 * Placing or stopping a medication order writes up to a month of MAR doses in one transaction, and signing a visit
 * note or the summary also writes to billing / the IPD checklist: on a slow database link that can pass Prisma's
 * default 10 s, so these transactions get 30 s (stock uses 60 s for the same reason).
 */
const IP_TX = { maxWait: 10_000, timeout: 30_000 } as const;

/** The admission, which must be running (ADMITTED / DISCHARGE_ADVISED) to record on it. */
async function activeAdmission(id: string, db: Tx = prisma): Promise<AdmissionForEmr> {
  const a = await admissionForEmr(id, db);
  if (!a.active) throw invalidState(`Admission ${a.ipNo} is ${a.status.toLowerCase().replace('_', ' ')}.`);
  return a;
}

/** The admission's doctor (linked user) or emr.sign.any. */
async function requireAdmittingDoctor(a: AdmissionForEmr, actor: Actor) {
  if (actor.canSignAny) return;
  const doctor = await doctorForEmr(a.doctorId);
  if (!doctor?.userId || doctor.userId !== actor.id) {
    throw forbidden('NOT_ADMITTING_DOCTOR', "Only the admission's doctor can sign this.");
  }
}

// ================================================================================================================
// Orders
// ================================================================================================================
const orderInclude = { medication: true } as const satisfies Prisma.EmrOrderInclude;
type OrderRow = Prisma.EmrOrderGetPayload<{ include: typeof orderInclude }>;

function toOrder(o: OrderRow, names: Map<string, string>, dosesScheduled = 0) {
  const m = o.medication;
  return {
    id: o.id,
    orderNo: o.orderNo,
    admissionId: o.admissionId,
    patientId: o.patientId,
    category: o.category,
    priority: o.priority,
    status: o.status,
    title: o.title,
    code: o.code,
    everyHours: o.everyHours,
    details: (o.details ?? null) as Record<string, unknown> | null,
    note: o.note,
    startAt: iso(o.startAt),
    stopAt: isoOrNull(o.stopAt),
    medication: m
      ? {
          stockItemId: m.stockItemId,
          drugName: m.drugName,
          genericName: m.genericName,
          dose: m.dose.toNumber(),
          doseUnit: m.doseUnit,
          route: m.route,
          frequency: m.frequency,
          prn: m.prn,
          timing: m.timing,
          durationDays: m.durationDays,
          instructions: m.instructions,
          highRisk: m.highRisk,
        }
      : null,
    warnings: ((o.warnings ?? []) as RxWarning[]).map((w) => ({
      type: w.type,
      message: w.message,
      ...(w.alertText ? { alertText: w.alertText } : {}),
    })),
    orderedBy: person(names, o.orderedById),
    orderedAt: iso(o.createdAt),
    stoppedBy: personOrNull(names, o.stoppedById),
    stoppedAt: isoOrNull(o.stoppedAt),
    stopReason: o.stopReason,
    dosesScheduled,
  };
}
const orderNames = (rows: OrderRow[]) =>
  userNames(rows.flatMap((r) => [r.orderedById, ...(r.stoppedById ? [r.stoppedById] : [])]));

/** Insulin, heparin, KCl … (setting emr.highRiskDrugs; part of the drug or generic name is enough). */
async function isHighRisk(drugName: string, genericName: string): Promise<boolean> {
  const list = await getAppSetting('emr.highRiskDrugs');
  const text = `${drugName} ${genericName}`.toLowerCase();
  return list.some((word) => text.includes(word));
}

/** Allergy warnings for the new drug, and duplicates against the admission's running medication orders. */
async function orderWarnings(
  patientId: string,
  admissionId: string,
  line: Omit<RxLineForCheck, 'lineNo'>,
): Promise<RxWarning[]> {
  const [alerts, classes, running] = await Promise.all([
    activeAlerts(patientId),
    getAppSetting('emr.allergyClasses'),
    prisma.emrMedicationOrder.findMany({
      where: { order: { admissionId, status: 'ACTIVE' } },
      select: { stockItemId: true, drugName: true, genericName: true },
    }),
  ]);
  const NEW = 0;
  const lines: RxLineForCheck[] = [
    { lineNo: NEW, ...line },
    ...running.map((r, i) => ({ lineNo: i + 1, ...r })),
  ];
  const allergy = allergyWarnings(
    [lines[0]!],
    alerts.map((a) => a.text),
    classes,
  );
  const duplicates = duplicateWarnings(lines)
    .filter((w) => w.lineNos.includes(NEW))
    .map((w) => ({
      ...w,
      message: `${line.genericName ?? line.drugName} is already ordered for this patient (${w.lineNos.length - 1} running order${w.lineNos.length > 2 ? 's' : ''})`,
    }));
  return [...allergy, ...duplicates];
}

export async function createOrder(
  admissionId: string,
  input: In<typeof S.CreateOrder>,
  actor: Actor,
  meta: Meta,
) {
  if (input.category === 'MEDICATION' && !actor.canPrescribe) {
    throw forbidden('PERMISSION_DENIED', 'You do not have permission "emr.prescribe".');
  }
  const a = await activeAdmission(admissionId);
  const startAt = input.startAt ? new Date(input.startAt) : new Date();
  const stopAt = input.stopAt ? new Date(input.stopAt) : null;
  if (stopAt && stopAt <= startAt) {
    throw unprocessable('INVALID_STOP', 'The stop time must be after the start.', [
      { path: 'body.stopAt', message: 'Must be after the start' },
    ]);
  }

  let medication: Prisma.EmrMedicationOrderCreateWithoutOrderInput | undefined;
  let warnings: RxWarning[] = [];
  let title: string;
  if (input.category === 'MEDICATION') {
    const m = input.medication;
    if (m.stockItemId && !(await itemsByIds([m.stockItemId])).has(m.stockItemId)) {
      throw unprocessable('UNKNOWN_ITEM', 'This drug is not in the item master.', [
        { path: 'body.medication.stockItemId', message: 'Unknown item' },
      ]);
    }
    const freq = parseOrderFrequency(m.frequency)!;
    const prn = m.prn || freq.kind === 'PRN';
    medication = {
      stockItemId: m.stockItemId,
      drugName: m.drugName,
      genericName: m.genericName,
      dose: new Prisma.Decimal(m.dose),
      doseUnit: m.doseUnit,
      route: m.route,
      frequency: freq.text,
      prn,
      timing: m.timing,
      durationDays: m.durationDays,
      instructions: m.instructions,
      highRisk: await isHighRisk(m.drugName, m.genericName),
    };
    warnings = await orderWarnings(a.patientId, admissionId, {
      stockItemId: m.stockItemId,
      drugName: m.drugName,
      genericName: m.genericName,
    });
    title = `${m.drugName} ${m.dose} ${m.doseUnit} ${m.route} ${prn && freq.kind !== 'PRN' ? `${freq.text} PRN` : freq.text}`;
  } else {
    title = input.title;
  }

  const slotTimes = await getAppSetting('nursing.marSlotTimes');
  const { row, scheduled } = await prisma.$transaction(async (tx) => {
    const orderNo = await next(tx, 'ORDER');
    const created = await tx.emrOrder.create({
      data: {
        orderNo,
        admissionId,
        patientId: a.patientId,
        category: input.category,
        priority: input.priority,
        title,
        code: input.category === 'MEDICATION' ? null : (input.code ?? null),
        everyHours: input.category === 'NURSING' ? (input.everyHours ?? null) : null,
        details:
          input.category === 'MEDICATION' || !input.details
            ? Prisma.DbNull
            : (input.details as Prisma.InputJsonValue),
        note: input.note,
        startAt,
        stopAt,
        warnings: warnings.length ? (warnings as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
        orderedById: meta.actorId,
        ...(medication ? { medication: { create: medication } } : {}),
      },
      include: orderInclude,
    });
    const doses = created.medication ? await scheduleDoses(tx, marOrder(created), slotTimes) : 0;
    await audit(tx, { ...meta, action: 'create', entity: 'emr_order', entityId: created.id, after: created });
    if (created.category === 'LAB') {
      // A16: a code naming a lab test / panel (or several, comma separated) makes the lab order now
      await createLabFromEmr(
        tx,
        {
          emrOrderId: created.id,
          admissionId,
          patientId: a.patientId,
          code: created.code,
          priority: created.priority,
          note: created.note,
        },
        meta,
      );
    }
    return { row: created, scheduled: doses };
  }, IP_TX);
  return toOrder(row, await orderNames([row]), scheduled);
}

function marOrder(o: OrderRow): MarOrder {
  const m = o.medication!;
  return {
    id: o.id,
    admissionId: o.admissionId,
    patientId: o.patientId,
    frequency: m.frequency,
    prn: m.prn,
    dose: m.dose.toNumber(),
    startAt: o.startAt,
    stopAt: o.stopAt,
    durationDays: m.durationDays,
  };
}

export async function listOrders(admissionId: string, q: In<typeof S.OrderListQuery>) {
  await admissionForEmr(admissionId);
  const rows = await prisma.emrOrder.findMany({
    where: {
      admissionId,
      ...(q.status === 'ACTIVE' ? { status: 'ACTIVE' } : {}),
      ...(q.category ? { category: q.category } : {}),
    },
    include: orderInclude,
    orderBy: { createdAt: 'desc' },
    take: 500,
  });
  const names = await orderNames(rows);
  return { items: rows.map((r) => toOrder(r, names)) };
}

async function lockOrder(tx: Tx, id: string): Promise<OrderRow> {
  await tx.$queryRaw`SELECT id FROM emr_orders WHERE id = ${id}::uuid FOR UPDATE`;
  const row = await tx.emrOrder.findUnique({ where: { id }, include: orderInclude });
  if (!row) throw notFound('ORDER_NOT_FOUND', 'Order not found.');
  return row;
}
const notActive = (o: OrderRow) =>
  conflict('ORDER_NOT_ACTIVE', `Order ${o.orderNo} is ${o.status.toLowerCase()}.`);

/**
 * Stops an order with a reason: CANCELLED when nothing was given yet, else DISCONTINUED. The MAR doses still due
 * from now on are cancelled; earlier ones stay on the MAR (given, held or missed).
 */
export async function stopOrder(id: string, input: In<typeof S.StopOrder>, actor: Actor, meta: Meta) {
  const row = await prisma.$transaction(async (tx) => {
    const before = await lockOrder(tx, id);
    if (before.category === 'MEDICATION' && !actor.canPrescribe) {
      throw forbidden('PERMISSION_DENIED', 'You do not have permission "emr.prescribe".');
    }
    if (before.status !== 'ACTIVE') throw notActive(before);
    const now = new Date();
    // a medication order "ran" once a dose was given; a diet / nursing instruction once it started;
    // a test or procedure that is stopped was not done (A15 / A16 will know more)
    const given = before.medication
      ? await anyDoseGiven(tx, id)
      : (before.category === 'DIET' || before.category === 'NURSING') && before.startAt < now;
    const cancelled = await cancelDosesFrom(tx, id, now);
    const after = await tx.emrOrder.update({
      where: { id },
      data: {
        status: given ? 'DISCONTINUED' : 'CANCELLED',
        stoppedById: actor.id,
        stoppedAt: now,
        stopReason: input.reason,
      },
      include: orderInclude,
    });
    await audit(tx, {
      ...meta,
      action: 'stop',
      entity: 'emr_order',
      entityId: id,
      before: { status: before.status },
      after: { status: after.status, reason: input.reason, dosesCancelled: cancelled },
    });
    if (before.category === 'LAB') await cancelLabFromEmr(tx, id, input.reason, meta);
    return after;
  }, IP_TX);
  return toOrder(row, await orderNames([row]));
}

export async function completeOrder(id: string, meta: Meta) {
  const row = await prisma.$transaction(async (tx) => {
    const before = await lockOrder(tx, id);
    if (before.status !== 'ACTIVE') throw notActive(before);
    const now = new Date();
    const cancelled = await cancelDosesFrom(tx, id, now);
    const after = await tx.emrOrder.update({
      where: { id },
      data: { status: 'COMPLETED', stopAt: before.stopAt && before.stopAt < now ? before.stopAt : now },
      include: orderInclude,
    });
    await audit(tx, {
      ...meta,
      action: 'complete',
      entity: 'emr_order',
      entityId: id,
      before: { status: before.status },
      after: { status: after.status, dosesCancelled: cancelled },
    });
    return after;
  }, IP_TX);
  return toOrder(row, await orderNames([row]));
}

// ---- for nursing (MAR, vitals frequency) ----------------------------------------------------------------------

export type MedicationOrderForMar = MarOrder & {
  orderNo: string;
  status: OrderRow['status'];
  title: string;
  stockItemId: string | null;
  drugName: string;
  genericName: string;
  doseUnit: string;
  route: string;
  highRisk: boolean;
};
const forMar = (o: OrderRow): MedicationOrderForMar => ({
  ...marOrder(o),
  orderNo: o.orderNo,
  status: o.status,
  title: o.title,
  stockItemId: o.medication!.stockItemId,
  drugName: o.medication!.drugName,
  genericName: o.medication!.genericName,
  doseUnit: o.medication!.doseUnit,
  route: o.medication!.route,
  highRisk: o.medication!.highRisk,
});

/** The admission's medication orders (all statuses; the MAR shows stopped ones' past doses too). */
export async function medicationOrdersForMar(admissionId: string): Promise<MedicationOrderForMar[]> {
  const rows = await prisma.emrOrder.findMany({
    where: { admissionId, category: 'MEDICATION' },
    include: orderInclude,
    orderBy: { createdAt: 'asc' },
  });
  return rows.map(forMar);
}

/** One medication order, inside the caller's transaction (MAR administration). */
export async function medicationOrderForMar(
  orderId: string,
  db: Tx = prisma,
): Promise<MedicationOrderForMar> {
  const row = await db.emrOrder.findUnique({ where: { id: orderId }, include: orderInclude });
  if (!row?.medication) throw notFound('ORDER_NOT_FOUND', 'Medication order not found.');
  return forMar(row);
}

// ---- for the inpatient pharmacy (A13) ----------------------------------------------------------------------------

export type MedicationOrderForPharmacy = MedicationOrderForMar & {
  priority: OrderRow['priority'];
  frequencyText: string;
  durationDays: number | null;
  instructions: string;
  /** allergy / duplicate warnings shown to the doctor (the pharmacist sees them again) */
  warnings: { type: string; message: string }[];
  orderedById: string;
  orderedAt: Date;
};

/**
 * Medication orders for the pharmacy: by id, or of some admissions (running ones only with active).
 * Oldest first, so a STAT lane built from them is in waiting order.
 */
export async function medicationOrdersForPharmacy(q: {
  orderIds?: readonly string[];
  admissionIds?: readonly string[];
  activeOnly?: boolean;
}): Promise<MedicationOrderForPharmacy[]> {
  if ((q.orderIds && !q.orderIds.length) || (q.admissionIds && !q.admissionIds.length)) return [];
  const rows = await prisma.emrOrder.findMany({
    where: {
      category: 'MEDICATION',
      ...(q.orderIds ? { id: { in: [...q.orderIds] } } : {}),
      ...(q.admissionIds ? { admissionId: { in: [...q.admissionIds] } } : {}),
      ...(q.activeOnly ? { status: 'ACTIVE' } : {}),
    },
    include: orderInclude,
    orderBy: { createdAt: 'asc' },
    take: 2000,
  });
  return rows.map((o) => ({
    ...forMar(o),
    priority: o.priority,
    frequencyText: o.medication!.frequency,
    durationDays: o.medication!.durationDays,
    instructions: o.medication!.instructions,
    warnings: ((o.warnings ?? []) as RxWarning[]).map((w) => ({ type: w.type, message: w.message })),
    orderedById: o.orderedById,
    orderedAt: o.createdAt,
  }));
}

/** "Vitals every N hours" from the doctor's running NURSING order with code VITALS, or null. */
export async function vitalsOrderHours(admissionId: string): Promise<number | null> {
  const row = await prisma.emrOrder.findFirst({
    where: { admissionId, category: 'NURSING', code: 'VITALS', status: 'ACTIVE', everyHours: { not: null } },
    orderBy: { createdAt: 'desc' },
  });
  return row?.everyHours ?? null;
}

/** Running "vitals every N hours" orders of several admissions (ward list). */
export async function vitalsOrderHoursMany(admissionIds: readonly string[]): Promise<Map<string, number>> {
  if (!admissionIds.length) return new Map();
  const rows = await prisma.emrOrder.findMany({
    where: {
      admissionId: { in: [...admissionIds] },
      category: 'NURSING',
      code: 'VITALS',
      status: 'ACTIVE',
      everyHours: { not: null },
    },
    orderBy: { createdAt: 'asc' },
  });
  // the newest order of each admission wins
  return new Map(rows.map((r) => [r.admissionId, r.everyHours!]));
}

// ================================================================================================================
// Ward vitals (A12): emr_vitals rows keyed by the admission, with NEWS2. Recorded from the nursing screens.
// ================================================================================================================
type VitalsRow = Prisma.EmrVitalsGetPayload<object>;
const dec = (d: Prisma.Decimal | null) => (d === null ? null : d.toNumber());

function toWardVitals(r: VitalsRow, names: Map<string, string>) {
  const score = news2({
    respRate: r.respRate,
    spo2: r.spo2,
    onOxygen: r.onOxygen,
    bpSystolic: r.bpSystolic,
    pulse: r.pulse,
    consciousness: r.consciousness,
    temperatureF: dec(r.temperatureF),
  });
  return {
    id: r.id,
    admissionId: r.admissionId!,
    temperatureF: dec(r.temperatureF),
    pulse: r.pulse,
    bpSystolic: r.bpSystolic,
    bpDiastolic: r.bpDiastolic,
    respRate: r.respRate,
    spo2: r.spo2,
    weightKg: dec(r.weightKg),
    onOxygen: r.onOxygen,
    consciousness: r.consciousness,
    news2: r.news2,
    news2Risk: score?.risk ?? null,
    outOfRange: r.outOfRange,
    recordedBy: person(names, r.recordedById),
    at: iso(r.at),
  };
}
export type WardVitalsView = ReturnType<typeof toWardVitals>;

export type WardVitalsInput = {
  temperatureF?: number | null;
  pulse?: number | null;
  bpSystolic?: number | null;
  bpDiastolic?: number | null;
  respRate?: number | null;
  spo2?: number | null;
  weightKg?: number | null;
  onOxygen?: boolean | null;
  consciousness?: string | null;
  at?: string;
  confirmOutOfRange: boolean;
};

export async function recordWardVitals(admissionId: string, input: WardVitalsInput, meta: Meta) {
  const a = await activeAdmission(admissionId);
  const { confirmOutOfRange, at, ...values } = input;
  const unusual = outOfRange(values);
  if (unusual.length && !confirmOutOfRange) {
    throw unprocessable(
      'VITALS_OUT_OF_RANGE',
      'Some values are outside the usual range. Check them and confirm.',
      unusual.map((e) => ({ path: `body.${e.path}`, message: e.message })),
    );
  }
  const when = eventTime(at, new Date(), a.admittedAt, 'body.at');
  const score = news2(values);
  const row = await prisma.$transaction(async (tx) => {
    const created = await tx.emrVitals.create({
      data: {
        admissionId,
        patientId: a.patientId,
        ...values,
        news2: score?.score ?? null,
        outOfRange: unusual.length > 0,
        recordedById: meta.actorId,
        at: when,
      },
    });
    await audit(tx, {
      ...meta,
      action: 'create',
      entity: 'emr_vitals',
      entityId: created.id,
      after: created,
    });
    return created;
  });
  return toWardVitals(row, await userNames([row.recordedById]));
}

/** The admission's vitals, newest first. */
export async function wardVitals(admissionId: string, take = 200) {
  const rows = await prisma.emrVitals.findMany({ where: { admissionId }, orderBy: { at: 'desc' }, take });
  const names = await userNames(rows.map((r) => r.recordedById));
  return rows.map((r) => toWardVitals(r, names));
}

/** The latest vitals of several admissions (ward list): time and NEWS2. */
export async function latestVitalsMany(admissionIds: readonly string[]) {
  if (!admissionIds.length) return new Map<string, WardVitalsView>();
  const rows = await prisma.emrVitals.findMany({
    where: { admissionId: { in: [...admissionIds] } },
    orderBy: { at: 'desc' },
    distinct: ['admissionId'],
  });
  return new Map(rows.map((r) => [r.admissionId!, toWardVitals(r, new Map())]));
}

// ================================================================================================================
// IP notes
// ================================================================================================================
const ipNoteInclude = { addenda: { orderBy: { at: 'asc' } } } as const satisfies Prisma.EmrIpNoteInclude;
type IpNoteRow = Prisma.EmrIpNoteGetPayload<{ include: typeof ipNoteInclude }>;

async function toIpNotes(rows: IpNoteRow[]) {
  const doctorIds = rows.flatMap((r) => [r.doctorId, r.referToDoctorId].filter((x): x is string => !!x));
  const [names, doctors, departments] = await Promise.all([
    userNames(rows.flatMap((r) => [r.authorId, ...r.addenda.map((a) => a.authorId)])),
    doctorBriefs(doctorIds),
    departmentBriefs(rows.flatMap((r) => (r.referToDepartmentId ? [r.referToDepartmentId] : []))),
  ]);
  const ref = (map: Map<string, { id: string; name: string }>, id: string | null) => {
    const x = id ? map.get(id) : undefined;
    return x ? { id: x.id, name: x.name } : null;
  };
  return rows.map((n) => ({
    id: n.id,
    admissionId: n.admissionId,
    patientId: n.patientId,
    type: n.type,
    subjective: n.subjective,
    objective: n.objective,
    assessment: n.assessment,
    plan: n.plan,
    referToDepartment: ref(departments, n.referToDepartmentId),
    referToDoctor: ref(doctors, n.referToDoctorId),
    doctor: ref(doctors, n.doctorId),
    eventAt: iso(n.eventAt),
    lateEntry: isLateEntry(n.eventAt, n.createdAt),
    status: n.status,
    author: person(names, n.authorId),
    signedAt: isoOrNull(n.signedAt),
    createdAt: iso(n.createdAt),
    updatedAt: iso(n.updatedAt),
    addenda: n.addenda.map((x) => ({
      id: x.id,
      text: x.text,
      reason: x.reason,
      author: person(names, x.authorId),
      at: iso(x.at),
    })),
  }));
}
async function oneIpNote(id: string) {
  const row = await prisma.emrIpNote.findUnique({ where: { id }, include: ipNoteInclude });
  if (!row) throw notFound('NOTE_NOT_FOUND', 'Note not found.');
  return (await toIpNotes([row]))[0]!;
}

async function checkReferral(input: {
  referToDepartmentId?: string | null;
  referToDoctorId?: string | null;
}) {
  const errors: FieldError[] = [];
  if (input.referToDepartmentId && !(await departmentBriefs([input.referToDepartmentId])).size) {
    errors.push({ path: 'body.referToDepartmentId', message: 'Unknown department' });
  }
  if (input.referToDoctorId && !(await doctorBriefs([input.referToDoctorId])).size) {
    errors.push({ path: 'body.referToDoctorId', message: 'Unknown doctor' });
  }
  if (errors.length) throw unprocessable('UNKNOWN_REFERENCE', 'Check the referral.', errors);
}

/** A recorded time: default now; between admission and now (5 minutes of clock drift allowed). */
export function eventTime(
  value: string | undefined,
  now: Date,
  admittedAt: Date,
  path = 'body.eventAt',
): Date {
  const at = value ? new Date(value) : now;
  if (at > new Date(now.getTime() + 5 * 60_000) || at < admittedAt) {
    throw unprocessable('INVALID_EVENT_TIME', 'The time must be between admission and now.', [
      { path, message: 'Between admission and now' },
    ]);
  }
  return at;
}

export async function createIpNote(admissionId: string, input: In<typeof S.CreateIpNote>, meta: Meta) {
  const a = await activeAdmission(admissionId);
  await checkReferral(input);
  let doctorId: string | null = null;
  if (input.type === 'CONSULTANT_VISIT') {
    doctorId = input.doctorId ?? (await doctorForUser(meta.actorId))?.id ?? null;
    if (!doctorId || !(await doctorBriefs([doctorId])).size) {
      throw unprocessable('NOT_A_DOCTOR', 'Choose the visiting doctor.', [
        { path: 'body.doctorId', message: 'Choose the doctor' },
      ]);
    }
  }
  const now = new Date();
  const row = await prisma.$transaction(async (tx) => {
    const created = await tx.emrIpNote.create({
      data: {
        admissionId,
        patientId: a.patientId,
        type: input.type,
        subjective: input.subjective,
        objective: input.objective,
        assessment: input.assessment,
        plan: input.plan,
        referToDepartmentId: input.referToDepartmentId ?? null,
        referToDoctorId: input.referToDoctorId ?? null,
        doctorId,
        eventAt: eventTime(input.eventAt, now, a.admittedAt),
        authorId: meta.actorId,
      },
    });
    await audit(tx, {
      ...meta,
      action: 'create',
      entity: 'emr_ip_note',
      entityId: created.id,
      after: created,
    });
    return created;
  });
  return oneIpNote(row.id);
}

export async function listIpNotes(admissionId: string, q: In<typeof S.IpNoteListQuery>) {
  await admissionForEmr(admissionId);
  const rows = await prisma.emrIpNote.findMany({
    where: { admissionId, ...(q.type ? { type: q.type } : {}) },
    include: ipNoteInclude,
    orderBy: { eventAt: 'desc' },
    take: 500,
  });
  return { items: await toIpNotes(rows) };
}

async function lockIpNote(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT id FROM emr_ip_notes WHERE id = ${id}::uuid FOR UPDATE`;
  const row = await tx.emrIpNote.findUnique({ where: { id } });
  if (!row) throw notFound('NOTE_NOT_FOUND', 'Note not found.');
  return row;
}
const noteLocked = () =>
  conflict('NOTE_LOCKED', 'This note is signed and can no longer be changed. Add an addendum instead.');
const notAuthor = () => forbidden('NOT_AUTHOR', 'Only the writer of the note can change or sign it.');

export async function updateIpNote(id: string, input: In<typeof S.UpdateIpNote>, meta: Meta) {
  await checkReferral(input);
  await prisma.$transaction(async (tx) => {
    const before = await lockIpNote(tx, id);
    if (before.status === 'SIGNED') throw noteLocked();
    if (before.authorId !== meta.actorId) throw notAuthor();
    const a = await admissionForEmr(before.admissionId, tx);
    const { eventAt, ...rest } = input;
    const after = await tx.emrIpNote.update({
      where: { id },
      data: { ...rest, ...(eventAt ? { eventAt: eventTime(eventAt, new Date(), a.admittedAt) } : {}) },
    });
    await audit(tx, { ...meta, action: 'update', entity: 'emr_ip_note', entityId: id, before, after });
  });
  return oneIpNote(id);
}

/**
 * Signs the note (its writer). A consultant visit note then adds one visit charge for the visiting doctor at their
 * consultation fee (billing; open until the IPD bill, A14). The charge is keyed by the note, so it is made once.
 */
export async function signIpNote(id: string, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const before = await lockIpNote(tx, id);
    if (before.status === 'SIGNED') throw noteLocked();
    if (before.authorId !== meta.actorId) throw notAuthor();
    if (![before.subjective, before.objective, before.assessment, before.plan].some((t) => t.trim())) {
      throw unprocessable('NOTE_INCOMPLETE', 'Write the note before signing it.', [
        { path: 'assessment', message: 'Write the note' },
      ]);
    }
    const after = await tx.emrIpNote.update({
      where: { id },
      data: { status: 'SIGNED', signedAt: new Date() },
    });
    await audit(tx, { ...meta, action: 'sign', entity: 'emr_ip_note', entityId: id, before, after });
    if (before.type === 'CONSULTANT_VISIT' && before.doctorId) {
      const [doctor, a] = await Promise.all([
        doctorForEmr(before.doctorId),
        admissionForEmr(before.admissionId, tx),
      ]);
      if (doctor && doctor.consultationFee > 0) {
        await addCharge(
          tx,
          {
            patientId: before.patientId,
            description: `Consultant visit: ${doctor.name} (${a.ipNo}, ${formatDateIST(before.eventAt)})`,
            qty: 1,
            rate: doctor.consultationFee,
            sourceModule: 'IPD_VISIT',
            sourceRef: id,
            admissionId: before.admissionId,
          },
          meta,
        );
      }
    }
  }, IP_TX);
  return oneIpNote(id);
}

export async function addIpNoteAddendum(id: string, input: In<typeof S.AddAddendum>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const note = await lockIpNote(tx, id);
    if (note.status !== 'SIGNED') {
      throw conflict(
        'NOTE_NOT_SIGNED',
        'The note is still a draft: change the draft instead of adding an addendum.',
      );
    }
    const row = await tx.emrIpNoteAddendum.create({
      data: { noteId: id, text: input.text, reason: input.reason, authorId: meta.actorId },
    });
    await audit(tx, {
      ...meta,
      action: 'create',
      entity: 'emr_ip_note_addendum',
      entityId: row.id,
      after: row,
    });
  });
  return oneIpNote(id);
}

// ================================================================================================================
// Discharge summary
// ================================================================================================================
const summaryInclude = {
  addenda: { orderBy: { at: 'asc' } },
} as const satisfies Prisma.EmrDischargeSummaryInclude;
type SummaryRow = Prisma.EmrDischargeSummaryGetPayload<{ include: typeof summaryInclude }>;
type DischargeMed = In<typeof S.SaveDischargeSummary>['medications'] extends (infer T)[] | undefined
  ? T
  : never;

async function toSummary(s: SummaryRow, ipNo: string) {
  const names = await userNames([
    s.updatedById,
    ...(s.signedById ? [s.signedById] : []),
    ...s.addenda.map((a) => a.authorId),
  ]);
  return {
    id: s.id,
    admissionId: s.admissionId,
    patientId: s.patientId,
    ipNo,
    status: s.status,
    finalDiagnosis: s.finalDiagnosis,
    icd10Code: s.icd10Code,
    otherDiagnoses: s.otherDiagnoses,
    presentingComplaints: s.presentingComplaints,
    procedures: s.procedures,
    investigations: s.investigations,
    hospitalCourse: s.hospitalCourse,
    conditionAtDischarge: s.conditionAtDischarge,
    medications: s.medications as DischargeMed[],
    adviceEn: s.adviceEn,
    adviceHi: s.adviceHi,
    followUpDate: s.followUpDate ? dbDateToString(s.followUpDate) : null,
    followUpNote: s.followUpNote,
    updatedBy: person(names, s.updatedById),
    updatedAt: iso(s.updatedAt),
    signedBy: personOrNull(names, s.signedById),
    signedAt: isoOrNull(s.signedAt),
    addenda: s.addenda.map((x) => ({
      id: x.id,
      text: x.text,
      reason: x.reason,
      author: person(names, x.authorId),
      at: iso(x.at),
    })),
  };
}

export async function getDischargeSummary(admissionId: string) {
  const a = await admissionForEmr(admissionId);
  const row = await prisma.emrDischargeSummary.findUnique({
    where: { admissionId },
    include: summaryInclude,
  });
  if (!row) throw notFound('SUMMARY_NOT_FOUND', 'The discharge summary has not been started.');
  return toSummary(row, a.ipNo);
}

/** "dd-MM-yyyy: title" per order, oldest first. */
const orderLines = (rows: { title: string; startAt: Date }[]) =>
  rows.map((o) => `${formatDateIST(o.startAt)}: ${o.title}`).join('\n');

/** The first draft, from what the record already holds. */
async function draftFromAdmission(a: AdmissionForEmr) {
  const [orders, firstNote] = await Promise.all([
    prisma.emrOrder.findMany({
      where: { admissionId: a.id, status: { not: 'CANCELLED' } },
      include: orderInclude,
      orderBy: { startAt: 'asc' },
    }),
    prisma.emrIpNote.findFirst({
      where: { admissionId: a.id, type: 'PROGRESS', subjective: { not: '' } },
      orderBy: { eventAt: 'asc' },
    }),
  ]);
  const of = (...c: OrderRow['category'][]) => orders.filter((o) => c.includes(o.category));
  const meds: DischargeMed[] = orders
    .filter((o) => o.status === 'ACTIVE' && o.medication && !o.medication.prn)
    .map((o) => {
      const m = o.medication!;
      return {
        drugName: m.drugName,
        genericName: m.genericName,
        dose: `${m.dose.toNumber()} ${m.doseUnit}`,
        frequency: m.frequency,
        timing: m.timing,
        durationDays: null,
        instructionsEn: m.instructions,
        instructionsHi: '',
      };
    });
  const where = a.bed ? ` to ${a.bed.wardName}, bed ${a.bed.code}` : '';
  return {
    finalDiagnosis: a.provisionalDiagnosis,
    presentingComplaints: firstNote?.subjective ?? '',
    procedures: orderLines(of('PROCEDURE')),
    investigations: orderLines(of('LAB', 'RADIOLOGY')),
    hospitalCourse: `Admitted on ${formatDateIST(a.admittedAt)}${where} (${a.ipNo}).`,
    medications: meds as unknown as Prisma.InputJsonValue,
  };
}

/** Starts the summary with the auto-filled draft (or returns the one already started). */
export async function startDischargeSummary(admissionId: string, meta: Meta) {
  const a = await admissionForEmr(admissionId);
  if (a.status === 'CANCELLED') throw invalidState(`Admission ${a.ipNo} was cancelled.`);
  const existing = await prisma.emrDischargeSummary.findUnique({ where: { admissionId } });
  if (!existing) {
    const draft = await draftFromAdmission(a);
    try {
      await prisma.$transaction(async (tx) => {
        const row = await tx.emrDischargeSummary.create({
          data: {
            ...draft,
            admissionId,
            patientId: a.patientId,
            createdById: meta.actorId,
            updatedById: meta.actorId,
          },
        });
        await audit(tx, {
          ...meta,
          action: 'create',
          entity: 'emr_discharge_summary',
          entityId: row.id,
          after: row,
        });
      });
    } catch (err) {
      // started by someone else at the same moment: theirs is returned
      if (!isUniqueViolation(err)) throw err;
    }
  }
  return getDischargeSummary(admissionId);
}

async function lockSummary(tx: Tx, admissionId: string) {
  await tx.$queryRaw`SELECT id FROM emr_discharge_summaries WHERE admission_id = ${admissionId}::uuid FOR UPDATE`;
  const row = await tx.emrDischargeSummary.findUnique({ where: { admissionId } });
  if (!row) throw notFound('SUMMARY_NOT_FOUND', 'The discharge summary has not been started.');
  return row;
}
const summaryLocked = () =>
  conflict(
    'SUMMARY_LOCKED',
    'The discharge summary is signed and can no longer be changed. Add an addendum instead.',
  );

export async function saveDischargeSummary(
  admissionId: string,
  input: In<typeof S.SaveDischargeSummary>,
  meta: Meta,
) {
  await prisma.$transaction(async (tx) => {
    const before = await lockSummary(tx, admissionId);
    if (before.status === 'SIGNED') throw summaryLocked();
    const { followUpDate, medications, ...rest } = input;
    const after = await tx.emrDischargeSummary.update({
      where: { id: before.id },
      data: {
        ...rest,
        ...(followUpDate !== undefined
          ? { followUpDate: followUpDate ? stringToDbDate(followUpDate) : null }
          : {}),
        ...(medications !== undefined ? { medications: medications } : {}),
        updatedById: meta.actorId,
      },
    });
    await audit(tx, {
      ...meta,
      action: 'update',
      entity: 'emr_discharge_summary',
      entityId: before.id,
      before,
      after,
    });
  });
  return getDischargeSummary(admissionId);
}

/**
 * The admission's doctor (or emr.sign.any) signs, once discharge is advised (or after discharge). It then never
 * changes (addenda only), and the SUMMARY item of the discharge checklist is cleared in the same transaction.
 */
export async function signDischargeSummary(admissionId: string, actor: Actor, meta: Meta) {
  const a = await admissionForEmr(admissionId);
  if (a.status !== 'DISCHARGE_ADVISED' && a.status !== 'DISCHARGED') {
    throw invalidState('Advise discharge before signing the discharge summary.');
  }
  await requireAdmittingDoctor(a, actor);
  await prisma.$transaction(async (tx) => {
    const before = await lockSummary(tx, admissionId);
    if (before.status === 'SIGNED') throw summaryLocked();
    const missing: FieldError[] = [];
    if (!before.finalDiagnosis.trim())
      missing.push({ path: 'finalDiagnosis', message: 'Write the final diagnosis' });
    if (!before.icd10Code) missing.push({ path: 'icd10Code', message: 'Give the ICD-10 code' });
    if (!before.conditionAtDischarge.trim()) {
      missing.push({ path: 'conditionAtDischarge', message: 'Write the condition at discharge' });
    }
    if (missing.length) {
      throw unprocessable('SUMMARY_INCOMPLETE', 'Fill in the summary before signing it.', missing);
    }
    const after = await tx.emrDischargeSummary.update({
      where: { id: before.id },
      data: { status: 'SIGNED', signedAt: new Date(), signedById: actor.id, updatedById: actor.id },
    });
    await audit(tx, {
      ...meta,
      action: 'sign',
      entity: 'emr_discharge_summary',
      entityId: before.id,
      before,
      after,
    });
    await markSummaryItemDone(tx, admissionId, meta);
  }, IP_TX);
  return getDischargeSummary(admissionId);
}

export async function addSummaryAddendum(
  admissionId: string,
  input: In<typeof S.AddAddendum>,
  actor: Actor,
  meta: Meta,
) {
  await requireAdmittingDoctor(await admissionForEmr(admissionId), actor);
  await prisma.$transaction(async (tx) => {
    const s = await lockSummary(tx, admissionId);
    if (s.status !== 'SIGNED') {
      throw conflict('SUMMARY_NOT_SIGNED', 'The summary is still a draft: change the draft instead.');
    }
    const row = await tx.emrDischargeSummaryAddendum.create({
      data: { summaryId: s.id, text: input.text, reason: input.reason, authorId: actor.id },
    });
    await audit(tx, {
      ...meta,
      action: 'create',
      entity: 'emr_discharge_summary_addendum',
      entityId: row.id,
      after: row,
    });
  });
  return getDischargeSummary(admissionId);
}

/** Everything the summary PDF prints. */
export async function dischargeSummaryForPrint(admissionId: string) {
  const a = await admissionForEmr(admissionId);
  const summary = await getDischargeSummary(admissionId);
  const doctor = await doctorForEmr(a.doctorId);
  return { admission: a, summary, doctor };
}

// ================================================================================================================
// Death record (MCCD)
// ================================================================================================================
type DeathRow = Prisma.EmrDeathRecordGetPayload<object>;

async function toDeath(d: DeathRow, ipNo: string) {
  const names = await userNames(
    [d.updatedById, d.submittedById, d.approvedById].filter((x): x is string => !!x),
  );
  return {
    id: d.id,
    admissionId: d.admissionId,
    patientId: d.patientId,
    ipNo,
    status: d.status,
    deathAt: isoOrNull(d.deathAt),
    causeA: d.causeA,
    intervalA: d.intervalA,
    causeB: d.causeB,
    intervalB: d.intervalB,
    causeC: d.causeC,
    intervalC: d.intervalC,
    otherConditions: d.otherConditions,
    manner: d.manner,
    pregnancyRelated: d.pregnancyRelated,
    autopsy: d.autopsy,
    summary: d.summary,
    updatedBy: person(names, d.updatedById),
    updatedAt: iso(d.updatedAt),
    submittedBy: personOrNull(names, d.submittedById),
    submittedAt: isoOrNull(d.submittedAt),
    approvedBy: personOrNull(names, d.approvedById),
    approvedAt: isoOrNull(d.approvedAt),
    returnReason: d.returnReason,
  };
}

export async function getDeathRecord(admissionId: string) {
  const a = await admissionForEmr(admissionId);
  const row = await prisma.emrDeathRecord.findUnique({ where: { admissionId } });
  if (!row) throw notFound('DEATH_RECORD_NOT_FOUND', 'No death record has been written for this admission.');
  return toDeath(row, a.ipNo);
}

async function lockDeath(tx: Tx, admissionId: string) {
  await tx.$queryRaw`SELECT id FROM emr_death_records WHERE admission_id = ${admissionId}::uuid FOR UPDATE`;
  return tx.emrDeathRecord.findUnique({ where: { admissionId } });
}
const deathLocked = (d: DeathRow) =>
  conflict(
    'DEATH_RECORD_LOCKED',
    `The death record is ${d.status.toLowerCase()} and can no longer be changed.`,
  );

function checkDeathTime(deathAt: Date | null | undefined, a: AdmissionForEmr) {
  if (!deathAt) return;
  if (deathAt < a.admittedAt || deathAt > new Date(Date.now() + 5 * 60_000)) {
    throw unprocessable('INVALID_DEATH_TIME', 'The time of death must be between admission and now.', [
      { path: 'body.deathAt', message: 'Between admission and now' },
    ]);
  }
}

/** Creates or changes the draft (the doctor writes it; anyone with emr.write may keep it up to date). */
export async function saveDeathRecord(admissionId: string, input: In<typeof S.SaveDeathRecord>, meta: Meta) {
  const a = await admissionForEmr(admissionId);
  if (a.status === 'CANCELLED') throw invalidState(`Admission ${a.ipNo} was cancelled.`);
  const { deathAt, ...rest } = input;
  const at = deathAt === undefined ? undefined : deathAt ? new Date(deathAt) : null;
  checkDeathTime(at, a);
  try {
    await prisma.$transaction(async (tx) => {
      const before = await lockDeath(tx, admissionId);
      if (before && before.status !== 'DRAFT') throw deathLocked(before);
      const data = { ...rest, ...(at !== undefined ? { deathAt: at } : {}), updatedById: meta.actorId };
      const after = before
        ? await tx.emrDeathRecord.update({ where: { id: before.id }, data })
        : await tx.emrDeathRecord.create({
            data: { ...data, admissionId, patientId: a.patientId, createdById: meta.actorId },
          });
      await audit(tx, {
        ...meta,
        action: before ? 'update' : 'create',
        entity: 'emr_death_record',
        entityId: after.id,
        before: before ?? undefined,
        after,
      });
    });
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw conflict('VERSION_CONFLICT', 'The death record was saved elsewhere just now. Try again.');
    }
    throw err;
  }
  return getDeathRecord(admissionId);
}

export async function submitDeathRecord(admissionId: string, meta: Meta) {
  const a = await admissionForEmr(admissionId);
  await prisma.$transaction(async (tx) => {
    const before = await lockDeath(tx, admissionId);
    if (!before) throw notFound('DEATH_RECORD_NOT_FOUND', 'Write the death record first.');
    if (before.status !== 'DRAFT') throw deathLocked(before);
    const missing: FieldError[] = [];
    if (!before.deathAt) missing.push({ path: 'deathAt', message: 'Give the date and time of death' });
    if (!before.causeA.trim()) missing.push({ path: 'causeA', message: 'Give the immediate cause (a)' });
    if (!before.summary.trim()) missing.push({ path: 'summary', message: 'Write the death summary' });
    if (missing.length) {
      throw unprocessable(
        'DEATH_RECORD_INCOMPLETE',
        'Fill in the death record before submitting it.',
        missing,
      );
    }
    checkDeathTime(before.deathAt, a);
    const after = await tx.emrDeathRecord.update({
      where: { id: before.id },
      data: { status: 'SUBMITTED', submittedById: meta.actorId, submittedAt: new Date(), returnReason: null },
    });
    await audit(tx, {
      ...meta,
      action: 'submit',
      entity: 'emr_death_record',
      entityId: before.id,
      before,
      after,
    });
  });
  return getDeathRecord(admissionId);
}

async function decideDeath(admissionId: string, approve: boolean, reason: string | null, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const before = await lockDeath(tx, admissionId);
    if (!before)
      throw notFound('DEATH_RECORD_NOT_FOUND', 'No death record has been written for this admission.');
    if (before.status !== 'SUBMITTED') {
      throw conflict('DEATH_RECORD_NOT_SUBMITTED', `The death record is ${before.status.toLowerCase()}.`);
    }
    if (approve && before.submittedById === meta.actorId) {
      throw forbidden(
        'SAME_PERSON',
        'The death record must be approved by someone other than the person who submitted it.',
      );
    }
    const after = await tx.emrDeathRecord.update({
      where: { id: before.id },
      data: approve
        ? { status: 'APPROVED', approvedById: meta.actorId, approvedAt: new Date() }
        : { status: 'DRAFT', returnReason: reason },
    });
    await audit(tx, {
      ...meta,
      action: approve ? 'approve' : 'return',
      entity: 'emr_death_record',
      entityId: before.id,
      before,
      after,
    });
  });
  return getDeathRecord(admissionId);
}
export const approveDeathRecord = (admissionId: string, meta: Meta) =>
  decideDeath(admissionId, true, null, meta);
export const returnDeathRecord = (admissionId: string, input: In<typeof S.ReturnDeathRecord>, meta: Meta) =>
  decideDeath(admissionId, false, input.reason, meta);

export async function deathRecordForPrint(admissionId: string) {
  const a = await admissionForEmr(admissionId);
  const record = await getDeathRecord(admissionId);
  if (record.status !== 'APPROVED') {
    throw conflict('DEATH_RECORD_NOT_APPROVED', 'The death certificate prints once it is approved.');
  }
  const doctor = await doctorForEmr(a.doctorId);
  return { admission: a, record, doctor };
}
