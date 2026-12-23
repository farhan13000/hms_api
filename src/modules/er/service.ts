// Emergency visits (A19, spec M09 ER part: W1, W2, F1, F2, F4).
//
// How a visit moves:
//   quick registration (known / new / unknown patient, from a pre-alert or not) ─ ER-YYMMDD-NNNN, the ER fee as an
//     open charge (never asked for before treatment, BR-01) ─> ARRIVED
//   triage (vitals, red flags, suggested ESI, the nurse's final ESI + reason when different) ─> TRIAGED; re-triage
//     any time (a new row); ESI 3–5 get a re-triage due time
//   the doctor takes the patient (door-to-doctor) ─> IN_TREATMENT; treatment given and notes are recorded
//   disposition: ADMIT → an IPD bed request (source ER); with a free bed the patient is admitted at once, else the
//     visit BOARDS until IPD admits (er/hooks.ts closes it then and moves the open charges to the stay);
//     DISCHARGE / REFER / LAMA / DAMA / ABSCONDED / LWBS / DIED / BROUGHT_DEAD close the visit at once
//
// Merges (M01): rows stay on the patient id they were made with; reads show today's identity (currentPatientBriefs)
// and a patient's history includes records merged into them (mergedIdsOf).
import type { z } from 'zod';
import { Prisma } from '../../generated/prisma/client.js';
import { audit } from '../../lib/audit.js';
import { AppError, conflict, notFound, unprocessable, type FieldError } from '../../lib/errors.js';
import { send as notify } from '../../lib/notify.js';
import { prisma, type Tx } from '../../lib/prisma.js';
import { addDays, dateIST, istInstant } from '../../lib/time.js';
import { addCharge } from '../billing/service.js';
import { admit, cancelRequest, createRequest } from '../ipd/service.js';
import { statusForEr, type ErLabStatus } from '../lab/service.js';
import { servicesByCode, servicesForBilling } from '../masters/service.js';
import {
  currentPatientBriefs,
  flagMlc,
  markDeceased,
  mergedIdsOf,
  patientForEmergency,
  registerForEmergency,
} from '../patient/service.js';
import { getAppSetting } from '../settings/service.js';
import { userNames } from '../users/service.js';
import { CHARGE_SOURCE } from './hooks.js';
import {
  dayKeyIST,
  gcsTotal,
  hasVitals,
  minutesBetween,
  nextTriageAt,
  overTarget,
  redFlags,
  suggestEsi,
  unknownKind,
  unknownName,
  visitNo,
  type Vitals,
} from './rules.js';
import type * as S from './schemas.js';

export type Meta = { actorId: string; ip?: string | null; requestId?: string | null };
type In<T extends z.ZodType> = z.output<T>;

export const ER_TX = { maxWait: 10_000, timeout: 30_000 } as const;
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const isUniqueViolation = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
const violated = (err: unknown, index: string) =>
  isUniqueViolation(err) &&
  JSON.stringify((err as Prisma.PrismaClientKnownRequestError).meta ?? {}).includes(index);

const visitNotFound = () => notFound('ER_VISIT_NOT_FOUND', 'ER visit not found.');
const visitClosed = () => conflict('VISIT_CLOSED', 'This ER visit is closed.');
const bayOccupied = (code: string) => conflict('BAY_OCCUPIED', `Bay ${code} has another patient.`);
const invalid = (errors: FieldError[]) =>
  unprocessable('VALIDATION_FAILED', 'Some fields are missing or invalid.', errors);

/** Next number of a daily ER counter (kind VISIT or UNKNOWN_M / _F / _OTHER), inside the caller's transaction. */
async function nextCounter(tx: Tx, day: string, kind: string): Promise<number> {
  const rows = await tx.$queryRaw<{ n: number }[]>`
    INSERT INTO er_day_counters (day, kind, next_value) VALUES (${day}, ${kind}, 2)
    ON CONFLICT (day, kind) DO UPDATE SET next_value = er_day_counters.next_value + 1
    RETURNING next_value - 1 AS n`;
  return Number(rows[0]!.n);
}

async function lockVisit(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT id FROM er_visits WHERE id = ${id}::uuid FOR UPDATE`;
  const row = await tx.erVisit.findUnique({ where: { id } });
  if (!row) throw visitNotFound();
  return row;
}
type VisitRow = Prisma.ErVisitGetPayload<object>;
const openVisit = (v: VisitRow) => {
  if (v.status === 'CLOSED') throw visitClosed();
  return v;
};

// ================================================================================================================
// Views
// ================================================================================================================

const visitInclude = {
  bay: true,
  triages: { orderBy: { seq: 'asc' } },
  treatments: { orderBy: [{ givenAt: 'asc' }, { createdAt: 'asc' }] },
  notes: { orderBy: { createdAt: 'asc' } },
  mlcRecord: { select: { id: true, mlcNo: true, signedAt: true } },
} satisfies Prisma.ErVisitInclude;
type VisitFull = Prisma.ErVisitGetPayload<{ include: typeof visitInclude }>;
type Names = Map<string, string>;
const person = (names: Names, id: string | null) => (id ? { id, name: names.get(id) ?? 'Unknown' } : null);
const bayRef = (b: { id: string; code: string; zone: string } | null) =>
  b ? { id: b.id, code: b.code, zone: b.zone as In<typeof S.Zone> } : null;
export type ErPatient =
  Awaited<ReturnType<typeof currentPatientBriefs>> extends Map<string, infer P> ? P : never;
const missingPatient = (id: string): ErPatient => ({
  id,
  uhid: '',
  fullName: 'Unknown',
  gender: 'OTHER',
  ageYears: 0,
  isUnknown: false,
  mergedFrom: null,
});

export const toTriage = (t: VisitFull['triages'][number], names: Names) => {
  const vitals = (t.vitals ?? {}) as Vitals;
  return {
    id: t.id,
    seq: t.seq,
    complaint: t.complaint,
    vitals,
    gcs: gcsTotal(vitals),
    noVitalsReason: t.noVitalsReason,
    redFlags: t.redFlags,
    esiSuggested: t.esiSuggested,
    esiFinal: t.esiFinal,
    overrideReason: t.overrideReason,
    by: person(names, t.byId)!,
    at: t.at.toISOString(),
  };
};

async function toVisits(rows: VisitFull[], now = new Date()) {
  const userIds = rows.flatMap((v) => [
    ...(v.doctorUserId ? [v.doctorUserId] : []),
    ...(v.dispositionById ? [v.dispositionById] : []),
    ...v.triages.map((t) => t.byId),
    ...v.treatments.map((t) => t.byId),
    ...v.notes.map((n) => n.byId),
  ]);
  const visitIds = rows.map((v) => v.id);
  const [patients, names, services, codes] = await Promise.all([
    currentPatientBriefs(rows.map((v) => v.patientId)),
    userNames(userIds),
    servicesForBilling(rows.flatMap((v) => v.treatments.flatMap((t) => (t.serviceId ? [t.serviceId] : [])))),
    visitIds.length
      ? prisma.erCode.findMany({
          where: { visitId: { in: visitIds } },
          orderBy: { activatedAt: 'asc' },
          select: { id: true, codeNo: true, type: true, status: true, visitId: true },
        })
      : Promise.resolve([]),
  ]);
  return rows.map((v) => ({
    id: v.id,
    visitNo: v.visitNo,
    patient: patients.get(v.patientId) ?? missingPatient(v.patientId),
    arrivalMode: v.arrivalMode,
    broughtBy: v.broughtBy,
    preAlertId: v.preAlertId,
    complaint: v.complaint,
    status: v.status,
    arrivedAt: v.arrivedAt.toISOString(),
    triagedAt: iso(v.triagedAt),
    seenAt: iso(v.seenAt),
    doctor: person(names, v.doctorUserId),
    esi: v.esi,
    nextTriageAt: iso(v.nextTriageAt),
    bay: bayRef(v.bay),
    mlc: v.mlc,
    mlcRecord: v.mlcRecord
      ? { id: v.mlcRecord.id, mlcNo: v.mlcRecord.mlcNo, signed: v.mlcRecord.signedAt != null }
      : null,
    disposition: v.disposition,
    dispositionDetails: (v.dispositionDetails as Record<string, unknown> | null) ?? null,
    dispositionAt: iso(v.dispositionAt),
    dispositionBy: person(names, v.dispositionById),
    admitDecisionAt: iso(v.admitDecisionAt),
    admissionRequestId: v.admissionRequestId,
    admissionId: v.admissionId,
    leftErAt: iso(v.leftErAt),
    minutesInEr: minutesBetween(v.arrivedAt, v.leftErAt ?? now),
    triages: v.triages.map((t) => toTriage(t, names)),
    treatments: v.treatments.map((t) => {
      const s = t.serviceId ? services.get(t.serviceId) : undefined;
      return {
        id: t.id,
        kind: t.kind,
        description: t.description,
        dose: t.dose,
        route: t.route,
        service: s ? { id: s.id, code: s.code, name: s.name } : null,
        qty: t.qty,
        givenAt: t.givenAt.toISOString(),
        by: person(names, t.byId)!,
      };
    }),
    notes: v.notes.map((n) => ({
      id: n.id,
      parentId: n.parentId,
      text: n.text,
      by: person(names, n.byId)!,
      at: n.createdAt.toISOString(),
    })),
    codes: codes
      .filter((c) => c.visitId === v.id)
      .map((c) => ({ id: c.id, codeNo: c.codeNo, type: c.type, status: c.status })),
    version: v.version,
  }));
}

export async function getVisit(id: string) {
  const row = await prisma.erVisit.findUnique({ where: { id }, include: visitInclude });
  if (!row) throw visitNotFound();
  return (await toVisits([row]))[0]!;
}

export async function listVisits(q: In<typeof S.VisitListQuery>) {
  const where: Prisma.ErVisitWhereInput = {};
  if (q.patientId) where.patientId = { in: await mergedIdsOf(q.patientId) };
  if (q.status === 'OPEN') where.status = { not: 'CLOSED' };
  if (q.status === 'CLOSED') where.status = 'CLOSED';
  if (q.date) where.arrivedAt = { gte: istInstant(q.date, 0), lt: istInstant(addDays(q.date, 1), 0) };
  const rows = await prisma.erVisit.findMany({
    where,
    include: { bay: true },
    orderBy: { arrivedAt: 'desc' },
    take: q.limit,
  });
  const patients = await currentPatientBriefs(rows.map((r) => r.patientId));
  return rows.map((v) => ({
    id: v.id,
    visitNo: v.visitNo,
    patient: patients.get(v.patientId) ?? missingPatient(v.patientId),
    arrivalMode: v.arrivalMode,
    complaint: v.complaint,
    status: v.status,
    esi: v.esi,
    bay: bayRef(v.bay),
    mlc: v.mlc,
    disposition: v.disposition,
    arrivedAt: v.arrivedAt.toISOString(),
    leftErAt: iso(v.leftErAt),
  }));
}

// ================================================================================================================
// Bays
// ================================================================================================================

async function toBays(rows: Prisma.ErBayGetPayload<object>[]) {
  const open = rows.length
    ? await prisma.erVisit.findMany({
        where: { bayId: { in: rows.map((b) => b.id) }, status: { not: 'CLOSED' } },
        select: { id: true, visitNo: true, bayId: true },
      })
    : [];
  return rows.map((b) => {
    const v = open.find((o) => o.bayId === b.id);
    return {
      id: b.id,
      code: b.code,
      name: b.name,
      zone: b.zone,
      sortOrder: b.sortOrder,
      isActive: b.isActive,
      occupiedBy: v ? { visitId: v.id, visitNo: v.visitNo } : null,
    };
  });
}

export async function listBays(q: In<typeof S.BayListQuery>) {
  const rows = await prisma.erBay.findMany({
    where: q.includeInactive ? {} : { isActive: true },
    orderBy: [{ zone: 'asc' }, { sortOrder: 'asc' }, { code: 'asc' }],
  });
  return toBays(rows);
}

export async function createBay(input: In<typeof S.CreateBay>, meta: Meta) {
  try {
    const row = await prisma.$transaction(async (tx) => {
      const created = await tx.erBay.create({ data: input });
      await audit(tx, { ...meta, action: 'create', entity: 'er_bay', entityId: created.id, after: created });
      return created;
    });
    return (await toBays([row]))[0]!;
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict('BAY_CODE_EXISTS', `Bay ${input.code} already exists.`);
    throw err;
  }
}

export async function updateBay(id: string, input: In<typeof S.UpdateBay>, meta: Meta) {
  const row = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM er_bays WHERE id = ${id}::uuid FOR UPDATE`;
    const before = await tx.erBay.findUnique({ where: { id } });
    if (!before) throw notFound('BAY_NOT_FOUND', 'ER bay not found.');
    if (input.isActive === false) {
      const busy = await tx.erVisit.findFirst({ where: { bayId: id, status: { not: 'CLOSED' } } });
      if (busy) throw bayOccupied(before.code);
    }
    const after = await tx.erBay.update({ where: { id }, data: input });
    await audit(tx, { ...meta, action: 'update', entity: 'er_bay', entityId: id, before, after });
    return after;
  });
  return (await toBays([row]))[0]!;
}

/**
 * Puts the visit in a bay (or none), inside the caller's transaction. The bay must be active and free: the bay row
 * is locked, so two nurses putting patients in the same bay take turns and the second gets 409 BAY_OCCUPIED.
 */
async function bayFor(tx: Tx, visitId: string, bayId: string | null | undefined) {
  if (!bayId) return null;
  await tx.$queryRaw`SELECT id FROM er_bays WHERE id = ${bayId}::uuid FOR UPDATE`;
  const bay = await tx.erBay.findUnique({ where: { id: bayId } });
  if (!bay?.isActive) throw unprocessable('BAY_NOT_FOUND', 'ER bay not found or retired.');
  const other = await tx.erVisit.findFirst({
    where: { bayId, status: { not: 'CLOSED' }, id: { not: visitId } },
  });
  if (other) throw bayOccupied(bay.code);
  return bay;
}

// ================================================================================================================
// Registration (W1 step 1, F1, F2)
// ================================================================================================================

/** The ER registration fee service (setting er.feeServiceCode), or null when not set up / inactive. */
async function feeService() {
  const code = await getAppSetting('er.feeServiceCode');
  if (!code) return null;
  const s = (await servicesByCode([code])).get(code);
  return s?.isActive ? s : null;
}

export async function createVisit(input: In<typeof S.CreateVisit>, meta: Meta) {
  const now = new Date();
  const arrivedAt = input.arrivedAt ?? now;
  if (arrivedAt.getTime() > now.getTime() + 60_000 || arrivedAt.getTime() < now.getTime() - 6 * 3_600_000) {
    throw invalid([{ path: 'body.arrivedAt', message: 'Must be within the last 6 hours' }]);
  }
  const existing =
    input.patient.kind === 'EXISTING' ? await patientForEmergency(input.patient.patientId) : null;
  if (existing) {
    const open = await prisma.erVisit.findFirst({
      where: { patientId: existing.id, status: { not: 'CLOSED' } },
    });
    if (open) throw conflict('ER_VISIT_OPEN', `This patient is already in the ER (${open.visitNo}).`);
  }
  const [fee, deskMobile] = await Promise.all([feeService(), getAppSetting('er.deskMobile')]);
  const day = dayKeyIST(arrivedAt);
  let id: string;
  try {
    id = await prisma.$transaction(async (tx) => {
      if (input.preAlertId) {
        await tx.$queryRaw`SELECT id FROM er_pre_alerts WHERE id = ${input.preAlertId}::uuid FOR UPDATE`;
        const pa = await tx.erPreAlert.findUnique({ where: { id: input.preAlertId } });
        if (!pa) throw unprocessable('PRE_ALERT_NOT_FOUND', 'Pre-alert not found.');
        if (pa.status !== 'EXPECTED')
          throw conflict('PRE_ALERT_CLOSED', `This pre-alert is ${pa.status.toLowerCase()}.`);
        await tx.erPreAlert.update({ where: { id: pa.id }, data: { status: 'ARRIVED' } });
      }

      let patientId: string;
      const p = input.patient;
      if (p.kind === 'EXISTING') {
        patientId = existing!.id;
        if (input.mlc) await flagMlc(tx, patientId, meta);
      } else if (p.kind === 'NEW') {
        const brief = await registerForEmergency(
          tx,
          {
            firstName: p.firstName,
            lastName: p.lastName,
            gender: p.gender,
            ageYears: p.ageYears,
            mobile: p.mobile,
            isUnknown: false,
            isMlc: input.mlc,
          },
          meta,
        );
        patientId = brief.id;
      } else {
        const n = await nextCounter(tx, day, unknownKind(p.gender));
        const brief = await registerForEmergency(
          tx,
          {
            ...unknownName(p.gender, n),
            gender: p.gender,
            ageYears: p.approxAgeYears,
            mobile: deskMobile,
            isUnknown: true,
            isMlc: input.mlc,
          },
          meta,
        );
        patientId = brief.id;
      }

      const no = visitNo(day, await nextCounter(tx, day, 'VISIT'));
      const visit = await tx.erVisit.create({
        data: {
          visitNo: no,
          patientId,
          arrivalMode: input.arrivalMode,
          broughtBy: input.broughtBy,
          preAlertId: input.preAlertId ?? null,
          complaint: input.complaint,
          arrivedAt,
          mlc: input.mlc,
          createdById: meta.actorId,
        },
      });
      // the fee is an open charge: billed later (OPD counter, or the inpatient bill when admitted)
      if (fee) {
        await addCharge(
          tx,
          {
            patientId,
            serviceId: fee.id,
            description: fee.name,
            qty: 1,
            rate: fee.rate,
            gstRateBp: fee.gstRateBp,
            hsnSac: fee.hsnSac,
            sourceModule: CHARGE_SOURCE,
            sourceRef: visit.id,
          },
          meta,
        );
      }
      await audit(tx, {
        ...meta,
        action: 'create',
        entity: 'er_visit',
        entityId: visit.id,
        after: { ...visit, patientKind: p.kind },
      });
      return visit.id;
    }, ER_TX);
  } catch (err) {
    if (violated(err, 'er_visits_patient_open_key')) {
      throw conflict('ER_VISIT_OPEN', 'This patient is already in the ER.');
    }
    throw err;
  }
  return getVisit(id);
}

// ================================================================================================================
// Triage (W1 steps 2–5, BR-02)
// ================================================================================================================

export function previewEsi(input: In<typeof S.EsiPreview>) {
  return {
    esi: suggestEsi({ vitals: input.vitals, highRisk: input.highRisk, resources: input.resources }),
    gcs: gcsTotal(input.vitals),
    redFlags: redFlags(input.vitals),
  };
}

export async function triage(id: string, input: In<typeof S.TriageInput>, meta: Meta) {
  const vitals: Vitals = input.vitals;
  const suggested = suggestEsi({ vitals, highRisk: input.highRisk, resources: input.resources });
  const flags = redFlags(vitals);
  const errors: FieldError[] = [];
  if (!hasVitals(vitals) && !input.noVitalsReason) {
    errors.push({
      path: 'body.noVitalsReason',
      message: 'Record the vitals, or say why they were not taken',
    });
  }
  if (input.esiFinal !== suggested && !input.overrideReason) {
    errors.push({
      path: 'body.overrideReason',
      message: `The suggested ESI is ${suggested}: give a reason for ESI ${input.esiFinal}`,
    });
  }
  if (errors.length) throw invalid(errors);
  const retriage = await getAppSetting('er.retriageMinutes');

  await prisma.$transaction(async (tx) => {
    const visit = openVisit(await lockVisit(tx, id));
    const now = new Date();
    const seq = (await tx.erTriage.count({ where: { visitId: id } })) + 1;
    const bay = input.bayId === undefined ? undefined : await bayFor(tx, id, input.bayId);
    const row = await tx.erTriage.create({
      data: {
        visitId: id,
        seq,
        complaint: input.complaint,
        vitals,
        noVitalsReason: input.noVitalsReason,
        redFlags: flags,
        esiSuggested: suggested,
        esiFinal: input.esiFinal,
        overrideReason: input.esiFinal === suggested ? null : input.overrideReason,
        byId: meta.actorId,
        at: now,
      },
    });
    await tx.erVisit.update({
      where: { id },
      data: {
        esi: input.esiFinal,
        triagedAt: visit.triagedAt ?? now,
        nextTriageAt: nextTriageAt(input.esiFinal, now, retriage),
        complaint: input.complaint,
        status: visit.status === 'ARRIVED' ? 'TRIAGED' : visit.status,
        ...(bay === undefined ? {} : { bayId: bay?.id ?? null }),
        version: { increment: 1 },
      },
    });
    await audit(tx, {
      ...meta,
      action: seq === 1 ? 'triage' : 'retriage',
      entity: 'er_visit',
      entityId: id,
      before: { esi: visit.esi },
      after: {
        triageId: row.id,
        seq,
        esiSuggested: suggested,
        esiFinal: input.esiFinal,
        override: input.esiFinal !== suggested ? input.overrideReason : null,
        redFlags: flags,
        doorToTriageMinutes: seq === 1 ? minutesBetween(visit.arrivedAt, now) : undefined,
      },
    });
  });
  return getVisit(id);
}

// ================================================================================================================
// Treatment (F1 steps 5–6)
// ================================================================================================================

/** The doctor takes the patient: door-to-doctor time (first time only), the treating doctor, IN_TREATMENT. */
export async function take(id: string, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const visit = openVisit(await lockVisit(tx, id));
    const now = new Date();
    await tx.erVisit.update({
      where: { id },
      data: {
        seenAt: visit.seenAt ?? now,
        doctorUserId: meta.actorId,
        status: visit.status === 'ARRIVED' || visit.status === 'TRIAGED' ? 'IN_TREATMENT' : visit.status,
        version: { increment: 1 },
      },
    });
    await audit(tx, {
      ...meta,
      action: 'take',
      entity: 'er_visit',
      entityId: id,
      before: { doctorUserId: visit.doctorUserId, status: visit.status },
      after: {
        doctorUserId: meta.actorId,
        doorToDoctorMinutes: visit.seenAt ? undefined : minutesBetween(visit.arrivedAt, now),
      },
    });
  });
  return getVisit(id);
}

export async function updateVisit(id: string, input: In<typeof S.UpdateVisit>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const visit = openVisit(await lockVisit(tx, id));
    const bay = input.bayId === undefined ? undefined : await bayFor(tx, id, input.bayId);
    const data: Prisma.ErVisitUpdateInput = { version: { increment: 1 } };
    if (bay !== undefined) data.bay = bay ? { connect: { id: bay.id } } : { disconnect: true };
    if (input.complaint !== undefined) data.complaint = input.complaint;
    if (input.mlc) {
      data.mlc = true;
      await flagMlc(tx, visit.patientId, meta);
    }
    const after = await tx.erVisit.update({ where: { id }, data });
    await audit(tx, {
      ...meta,
      action: 'update',
      entity: 'er_visit',
      entityId: id,
      before: { bayId: visit.bayId, complaint: visit.complaint, mlc: visit.mlc },
      after: { bayId: after.bayId, complaint: after.complaint, mlc: after.mlc },
    });
  });
  return getVisit(id);
}

/**
 * Records treatment given. A rate-list service makes an open charge (source ER, one per treatment row); it goes on
 * the inpatient bill if the patient is admitted (er/hooks.ts). Boarding patients keep getting care, so only a
 * closed visit refuses.
 */
export async function addTreatment(id: string, input: In<typeof S.CreateTreatment>, meta: Meta) {
  let service: Awaited<ReturnType<typeof feeService>> = null;
  if (input.serviceCode) {
    service = (await servicesByCode([input.serviceCode])).get(input.serviceCode) ?? null;
    if (!service?.isActive) {
      throw unprocessable('SERVICE_NOT_FOUND', `Service ${input.serviceCode} not found or inactive.`);
    }
  }
  await prisma.$transaction(async (tx) => {
    const visit = openVisit(await lockVisit(tx, id));
    const givenAt = input.givenAt ?? new Date();
    if (givenAt < visit.arrivedAt || givenAt.getTime() > Date.now() + 60_000) {
      throw invalid([{ path: 'body.givenAt', message: 'Must be between arrival and now' }]);
    }
    const row = await tx.erTreatment.create({
      data: {
        visitId: id,
        kind: input.kind,
        description: input.description,
        dose: input.dose,
        route: input.route,
        serviceId: service?.id ?? null,
        qty: input.qty,
        givenAt,
        byId: meta.actorId,
      },
    });
    if (service) {
      await addCharge(
        tx,
        {
          patientId: visit.patientId,
          serviceId: service.id,
          description: service.name,
          qty: input.qty,
          rate: service.rate,
          gstRateBp: service.gstRateBp,
          hsnSac: service.hsnSac,
          sourceModule: CHARGE_SOURCE,
          sourceRef: row.id,
          admissionId: visit.admissionId,
        },
        meta,
      );
    }
    await audit(tx, { ...meta, action: 'treat', entity: 'er_treatment', entityId: row.id, after: row });
  });
  return getVisit(id);
}

/** A note is signed when saved; corrections are addenda (parentId). A closed visit takes addenda only. */
export async function addNote(id: string, input: In<typeof S.CreateNote>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const visit = await lockVisit(tx, id);
    if (input.parentId) {
      const parent = await tx.erNote.findUnique({ where: { id: input.parentId } });
      if (!parent || parent.visitId !== id)
        throw unprocessable('NOTE_NOT_FOUND', 'Note not found on this visit.');
    } else if (visit.status === 'CLOSED') {
      throw conflict('VISIT_CLOSED', 'This ER visit is closed: add an addendum to a note instead.');
    }
    const row = await tx.erNote.create({
      data: { visitId: id, parentId: input.parentId ?? null, text: input.text, byId: meta.actorId },
    });
    await audit(tx, {
      ...meta,
      action: input.parentId ? 'addendum' : 'create',
      entity: 'er_note',
      entityId: row.id,
      after: row,
    });
  });
  return getVisit(id);
}

// ================================================================================================================
// Disposition (F4)
// ================================================================================================================

type Disposition = In<typeof S.DispositionInput>;

/** What is kept of the disposition form (the type itself is its own column). */
function detailsOf(input: Disposition): Record<string, unknown> {
  const rest: Record<string, unknown> = { ...input };
  delete rest.type;
  if (input.type === 'ADMIT') {
    // the bed and payer belong to the admission, not to the ER record
    delete rest.bedId;
    delete rest.payer;
  }
  if (input.type === 'DIED') rest.diedAt = (input.diedAt ?? new Date()).toISOString();
  return rest;
}

/**
 * Closes the visit (or, for ADMIT, starts boarding). A boarding visit may still end another way (LAMA, death…):
 * its IPD bed request is cancelled first. ADMIT with a bed admits at once; if that fails (the bed was just taken)
 * the visit stays boarding and the reason comes back as a warning.
 */
export async function dispose(id: string, input: Disposition, meta: Meta) {
  const warnings: string[] = [];
  let visit = await prisma.erVisit.findUnique({
    where: { id },
    include: { mlcRecord: { select: { id: true } } },
  });
  if (!visit) throw visitNotFound();
  openVisit(visit);
  if (visit.status === 'BOARDING') {
    if (input.type === 'ADMIT') {
      throw conflict(
        'VISIT_BOARDING',
        'This patient is already waiting for a bed (admit from the IPD desk).',
      );
    }
    if (visit.admissionRequestId) {
      await cancelRequest(
        visit.admissionRequestId,
        { reason: `ER disposition changed to ${input.type}` },
        meta,
      );
    }
    visit = (await prisma.erVisit.findUnique({
      where: { id },
      include: { mlcRecord: { select: { id: true } } },
    }))!;
  }
  if (input.type === 'LWBS' && visit.seenAt) {
    throw unprocessable(
      'LWBS_AFTER_SEEN',
      'The patient was seen by a doctor: use LAMA or absconded instead.',
    );
  }

  if (input.type === 'ADMIT') {
    const request = await createRequest(
      {
        patientId: visit.patientId,
        source: 'ER',
        sourceRef: visit.id,
        doctorId: input.doctorId,
        bedCategory: input.bedCategory,
        needs: input.needs,
        priority: 'EMERGENCY',
        clinicalNote: input.clinicalNote,
      },
      meta,
    );
    await prisma.$transaction(async (tx) => {
      const v = openVisit(await lockVisit(tx, id));
      const now = new Date();
      await tx.erVisit.update({
        where: { id },
        data: {
          status: 'BOARDING',
          disposition: 'ADMIT',
          dispositionDetails: detailsOf(input) as Prisma.InputJsonValue,
          dispositionAt: now,
          dispositionById: meta.actorId,
          admitDecisionAt: now,
          admissionRequestId: request.id,
          version: { increment: 1 },
        },
      });
      await audit(tx, {
        ...meta,
        action: 'disposition',
        entity: 'er_visit',
        entityId: id,
        before: { status: v.status },
        after: { status: 'BOARDING', disposition: 'ADMIT', admissionRequestId: request.id },
      });
    });
    if (input.bedId) {
      try {
        await admit(
          {
            requestId: request.id,
            bedId: input.bedId,
            payer: input.payer,
            provisionalDiagnosis: input.provisionalDiagnosis ?? undefined,
          },
          {},
          meta,
        );
      } catch (err) {
        if (!(err instanceof AppError)) throw err;
        warnings.push(`NOT_ADMITTED: ${err.code} ${err.message}`.trim());
      }
    }
    return { visit: await getVisit(id), warnings };
  }

  const dead = input.type === 'DIED' || input.type === 'BROUGHT_DEAD';
  await prisma.$transaction(async (tx) => {
    const v = openVisit(await lockVisit(tx, id));
    const now = new Date();
    // brought dead is always medico-legal (spec edge case: MLC + police)
    const mlc = v.mlc || input.type === 'BROUGHT_DEAD';
    if (mlc && !v.mlc) await flagMlc(tx, v.patientId, meta);
    await tx.erVisit.update({
      where: { id },
      data: {
        status: 'CLOSED',
        disposition: input.type,
        dispositionDetails: detailsOf(input) as Prisma.InputJsonValue,
        dispositionAt: now,
        dispositionById: meta.actorId,
        leftErAt: now,
        bayId: null,
        mlc,
        version: { increment: 1 },
      },
    });
    if (dead) await markDeceased(tx, v.patientId, meta);
    await audit(tx, {
      ...meta,
      action: 'disposition',
      entity: 'er_visit',
      entityId: id,
      before: { status: v.status },
      after: { status: 'CLOSED', disposition: input.type, minutesInEr: minutesBetween(v.arrivedAt, now) },
    });
  });
  const mlcNow = visit.mlc || input.type === 'BROUGHT_DEAD';
  if (mlcNow && !visit.mlcRecord && (dead || input.type === 'ABSCONDED')) warnings.push('MLC_RECORD_MISSING');
  if (input.type === 'ABSCONDED' && mlcNow && !input.policeInformed) warnings.push('INFORM_POLICE');
  return { visit: await getVisit(id), warnings };
}

// ================================================================================================================
// Track board (W2)
// ================================================================================================================

export async function board(now = new Date()) {
  const [doctor, triageTarget, boardingLimit] = await Promise.all([
    getAppSetting('er.doctorTargetMinutes'),
    getAppSetting('er.triageTargetMinutes'),
    getAppSetting('er.boardingAlertMinutes'),
  ]);
  const [open, lwbsToday, preAlerts, activeCodes] = await Promise.all([
    prisma.erVisit.findMany({ where: { status: { not: 'CLOSED' } }, include: { bay: true } }),
    prisma.erVisit.count({
      where: { disposition: 'LWBS', dispositionAt: { gte: istInstant(dateIST(now), 0) } },
    }),
    listPreAlerts(now),
    prisma.erCode.findMany({ where: { status: 'ACTIVE' }, orderBy: { activatedAt: 'asc' } }),
  ]);
  const [patients, names, lab] = await Promise.all([
    currentPatientBriefs(open.map((v) => v.patientId)),
    userNames(open.flatMap((v) => (v.doctorUserId ? [v.doctorUserId] : []))),
    statusForEr(new Map(open.map((v) => [v.patientId, v.arrivedAt]))),
  ]);
  const noLab: ErLabStatus = { pending: 0, critical: false, tests: [] };
  const codeOf = (visitId: string) => {
    const c = activeCodes.find((x) => x.visitId === visitId);
    return c ? { id: c.id, codeNo: c.codeNo, type: c.type, status: c.status } : null;
  };
  // ESI 1 first, then patients not triaged yet, then ESI 2…5; within a level by arrival
  const rank = (esi: number | null) => (esi == null ? 1.5 : esi);
  const rows = open
    .sort((a, b) => rank(a.esi) - rank(b.esi) || a.arrivedAt.getTime() - b.arrivedAt.getTime())
    .map((v) => {
      const boardingMinutes =
        v.status === 'BOARDING' && v.admitDecisionAt ? minutesBetween(v.admitDecisionAt, now) : null;
      return {
        visitId: v.id,
        visitNo: v.visitNo,
        patient: patients.get(v.patientId) ?? missingPatient(v.patientId),
        complaint: v.complaint,
        status: v.status,
        esi: v.esi,
        bay: bayRef(v.bay),
        doctor: person(names, v.doctorUserId),
        mlc: v.mlc,
        arrivedAt: v.arrivedAt.toISOString(),
        minutesInEr: minutesBetween(v.arrivedAt, now),
        overTarget: overTarget(v, now, { doctor, triage: triageTarget }),
        retriageDue: v.nextTriageAt != null && v.nextTriageAt <= now,
        nextTriageAt: iso(v.nextTriageAt),
        lab: lab.get(v.patientId) ?? noLab,
        disposition: v.disposition,
        boardingMinutes,
        activeCode: codeOf(v.id),
      };
    });
  return {
    counts: {
      inEr: open.length,
      waitingTriage: open.filter((v) => v.status === 'ARRIVED').length,
      boarding: rows.filter((r) => r.boardingMinutes != null).length,
      boardingOverLimit: rows.filter((r) => (r.boardingMinutes ?? 0) > boardingLimit).length,
      lwbsToday,
    },
    rows,
    preAlerts,
    activeCodes: activeCodes.map((c) => ({
      id: c.id,
      codeNo: c.codeNo,
      type: c.type,
      status: c.status,
      location: c.location,
      activatedAt: c.activatedAt.toISOString(),
    })),
  };
}

// ================================================================================================================
// Ambulance pre-alerts (W2 annotation 5)
// ================================================================================================================

type PreAlertRow = Prisma.ErPreAlertGetPayload<{ include: { visit: { select: { id: true } } } }>;
const toPreAlert = (p: PreAlertRow, now = new Date()) => ({
  id: p.id,
  source: p.source,
  unitNo: p.unitNo,
  eta: p.eta.toISOString(),
  etaMinutes: Math.round((p.eta.getTime() - now.getTime()) / 60_000),
  complaint: p.complaint,
  vitals: (p.vitals ?? {}) as Record<string, unknown>,
  gender: p.gender,
  ageYears: p.ageYears,
  status: p.status,
  visitId: p.visit?.id ?? null,
  createdAt: p.createdAt.toISOString(),
});

/** Expected ambulances, soonest first (ones more than 2 hours overdue drop off the list). */
export async function listPreAlerts(now = new Date()) {
  const rows = await prisma.erPreAlert.findMany({
    where: { status: 'EXPECTED', eta: { gte: new Date(now.getTime() - 2 * 3_600_000) } },
    include: { visit: { select: { id: true } } },
    orderBy: { eta: 'asc' },
  });
  return rows.map((r) => toPreAlert(r, now));
}

export async function createPreAlert(input: In<typeof S.CreatePreAlert>, meta: Meta) {
  const mobiles = await getAppSetting('er.preAlertMobiles');
  const row = await prisma.$transaction(async (tx) => {
    const created = await tx.erPreAlert.create({
      data: {
        source: input.source,
        unitNo: input.unitNo,
        eta: new Date(Date.now() + input.etaMinutes * 60_000),
        complaint: input.complaint,
        vitals: input.vitals,
        gender: input.gender ?? null,
        ageYears: input.ageYears ?? null,
        createdById: meta.actorId,
      },
      include: { visit: { select: { id: true } } },
    });
    for (const to of mobiles) {
      await notify(
        {
          channel: 'sms',
          to,
          template: 'er.prealert',
          data: { source: input.source, complaint: input.complaint, etaMinutes: input.etaMinutes },
        },
        tx,
      );
    }
    await audit(tx, {
      ...meta,
      action: 'create',
      entity: 'er_pre_alert',
      entityId: created.id,
      after: created,
    });
    return created;
  });
  return toPreAlert(row);
}

export async function cancelPreAlert(id: string, input: In<typeof S.CancelBody>, meta: Meta) {
  const row = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM er_pre_alerts WHERE id = ${id}::uuid FOR UPDATE`;
    const before = await tx.erPreAlert.findUnique({ where: { id } });
    if (!before) throw notFound('PRE_ALERT_NOT_FOUND', 'Pre-alert not found.');
    if (before.status !== 'EXPECTED') {
      throw conflict('PRE_ALERT_CLOSED', `This pre-alert is ${before.status.toLowerCase()}.`);
    }
    const after = await tx.erPreAlert.update({
      where: { id },
      data: { status: 'CANCELLED' },
      include: { visit: { select: { id: true } } },
    });
    await audit(tx, {
      ...meta,
      action: 'cancel',
      entity: 'er_pre_alert',
      entityId: id,
      before: { status: before.status },
      after: { status: 'CANCELLED', reason: input.reason },
    });
    return after;
  });
  return toPreAlert(row);
}
