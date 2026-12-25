// Surgery cases (A20, spec M09 OT part: W4–W6, F7–F10).
//
// How a case moves:
//   request (surgeon with the privilege, BR-08; side where it matters) ─> REQUESTED
//   theatre slot (no theatre / surgeon / anaesthetist overlap, emergency theatre kept free, BR-13) ─> SCHEDULED; it
//     turns PRE_OP_READY by itself once a fit, valid PAC and a complete pre-op checklist are there (and back if not)
//   into the OT (IN_OT time, or the sign-in): only PRE_OP_READY, or an urgent / emergency case with a logged reason
//     (BR-09) ─> IN_OT; the ward bed is held (IPD "away")
//   WHO checklist as hard gates: sign-in before induction, time-out before the incision (BR-10), closure before the
//     sign-out, the sign-out only with matching counts (BR-11), labelled specimens and the implant when expected;
//     nobody leaves the OT without the sign-out ─> OUT ─> PACU; the surgeon, anaesthetist and OT time are charged
//   recovery (Aldrete, pain) ─> discharge to the ward (bed back) or ICU (IPD transfer request) ─> DONE
//   POSTPONED / CANCELLED with a reason any time before the OT.
//
// Implants and consumables come out of the theatre's OT store through the pharmacy (planOtUse / takeOtUse): ledger
// OT_USE and one charge per batch whose source ref is the implant / use id, so a retry never charges twice.
import type { z } from 'zod';
import { Prisma, type OtCaseStatus, type OtChecklistStage } from '../../generated/prisma/client.js';
import { audit } from '../../lib/audit.js';
import { AppError, conflict, forbidden, notFound, unprocessable, type FieldError } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { send as notify } from '../../lib/notify.js';
import { next } from '../../lib/numbering.js';
import { prisma, type Tx } from '../../lib/prisma.js';
import { storage } from '../../lib/storage.js';
import { addDays, dateIST, istInstant, stringToDbDate, dbDateToString } from '../../lib/time.js';
import { verifyWitness } from '../auth/service.js';
import { ipServiceRate } from '../billing/ip-service.js';
import { addCharge } from '../billing/service.js';
import {
  admissionBriefs,
  admissionForEmr,
  endAbsence,
  requestTransfer,
  startAbsence,
} from '../ipd/service.js';
import { doctorBriefs, doctorForEmr, servicesByCode, servicesForBilling } from '../masters/service.js';
import { currentPatientBriefs, patientsForLab } from '../patient/service.js';
import { planOtUse, takeOtUse } from '../pharmacy/ip-service.js';
import { assertClinicallyActive } from '../hr/service.js';
import { getAppSetting } from '../settings/service.js';
import { batchByNo, itemByCode, itemsByIds } from '../stock/service.js';
import { userNames } from '../users/service.js';
import { isPrivileged, toTheatres } from './master-service.js';
import {
  addMinutes,
  aldreteTotal,
  antibioticProblem,
  checkAnswers,
  countMismatches,
  otBlocks,
  pacuProblem,
  PREOP_ITEMS,
  preopProblems,
  readiness,
  scanMatches,
  stageItems,
  timeOrderProblem,
  type Answer,
  type Stage,
  type TimeEvent,
} from './rules.js';
import type * as S from './schemas.js';

export type Meta = { actorId: string; ip?: string | null; requestId?: string | null };
type In<T extends z.ZodType> = z.output<T>;

export const OT_TX = { maxWait: 10_000, timeout: 30_000 } as const;
const CHARGE_SOURCE = 'OT';
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const isUnique = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';

const caseNotFound = () => notFound('OT_CASE_NOT_FOUND', 'Surgery case not found.');
const invalidState = (detail: string) => conflict('INVALID_STATE', detail);
const gate = (code: string, detail: string, errors?: FieldError[]) => unprocessable(code, detail, errors);

/** Before the OT: the case may still be scheduled, prepared, postponed or cancelled. */
const BEFORE_OT: readonly OtCaseStatus[] = ['REQUESTED', 'SCHEDULED', 'PRE_OP_READY', 'POSTPONED'];
/** Holding a theatre slot (the overlap check looks at these). */
const HOLDS_SLOT: readonly OtCaseStatus[] = ['SCHEDULED', 'PRE_OP_READY', 'IN_OT'];

const detailInclude = {
  procedure: true,
  theatre: true,
  pacs: { orderBy: { at: 'desc' } },
  preop: true,
  checklists: { orderBy: { completedAt: 'asc' } },
  anaesthesia: { orderBy: [{ at: 'asc' }, { createdAt: 'asc' }] },
  notes: { orderBy: { at: 'asc' } },
  counts: { orderBy: [{ kind: 'asc' }, { item: 'asc' }] },
  specimens: { orderBy: { at: 'asc' } },
  implants: { orderBy: { at: 'asc' } },
  consumption: { orderBy: { at: 'asc' } },
  pacu: { orderBy: { at: 'asc' } },
  addenda: { orderBy: { createdAt: 'asc' } },
} as const satisfies Prisma.OtCaseInclude;
type CaseRow = Prisma.OtCaseGetPayload<{ include: typeof detailInclude }>;

const summaryInclude = {
  procedure: true,
  theatre: true,
  pacs: { orderBy: { at: 'desc' }, take: 1 },
  preop: { select: { complete: true } },
  checklists: { select: { stage: true } },
} as const satisfies Prisma.OtCaseInclude;
type SummaryRow = Prisma.OtCaseGetPayload<{ include: typeof summaryInclude }>;

// ================================================================================================================
// Views
// ================================================================================================================

type Lookups = Awaited<ReturnType<typeof lookups>>;
async function lookups(rows: readonly SummaryRow[], users: readonly string[] = []) {
  const [patients, admissions, doctors, names] = await Promise.all([
    currentPatientBriefs(rows.map((r) => r.patientId)),
    admissionBriefs(rows.map((r) => r.admissionId)),
    doctorBriefs(rows.flatMap((r) => [r.surgeonId, ...(r.anaesthetistId ? [r.anaesthetistId] : [])])),
    userNames(users),
  ]);
  return {
    patient: (id: string) => {
      const p = patients.get(id);
      return p
        ? { id: p.id, uhid: p.uhid, fullName: p.fullName, gender: p.gender, ageYears: p.ageYears }
        : { id, uhid: '-', fullName: '-', gender: '-', ageYears: null };
    },
    ipNo: (id: string) => admissions.get(id)?.ipNo ?? '-',
    doctor: (id: string) => ({ id, name: doctors.get(id)?.name ?? '-' }),
    user: (id: string) => ({ id, name: names.get(id) ?? '-' }),
  };
}

const ref = (r: { id: string; code: string; name: string }) => ({ id: r.id, code: r.code, name: r.name });
const pacBrief = (p: { fitness: 'FIT' | 'FIT_WITH_RISK' | 'UNFIT'; validTill: Date } | undefined) =>
  p ? { fitness: p.fitness, validTill: dbDateToString(p.validTill) } : null;

function stageOf(r: Pick<SummaryRow, 'checklists' | 'incisionAt' | 'closureAt' | 'outAt' | 'pacuOutAt'>) {
  const done = new Set(r.checklists.map((c) => c.stage));
  if (r.pacuOutAt) return 'PACU_OUT' as const;
  if (r.outAt) return 'OUT' as const;
  if (done.has('SIGN_OUT')) return 'SIGN_OUT' as const;
  if (r.closureAt) return 'CLOSURE' as const;
  if (r.incisionAt) return 'INCISION' as const;
  if (done.has('TIME_OUT')) return 'TIME_OUT' as const;
  if (done.has('SIGN_IN')) return 'SIGN_IN' as const;
  return 'NONE' as const;
}

function toSummary(r: SummaryRow, l: Lookups, now: Date) {
  const late =
    r.schedStart && !r.inOtAt && (r.status === 'SCHEDULED' || r.status === 'PRE_OP_READY')
      ? Math.max(0, Math.floor((now.getTime() - r.schedStart.getTime()) / 60_000))
      : 0;
  return {
    id: r.id,
    caseNo: r.caseNo,
    status: r.status,
    priority: r.priority,
    patient: l.patient(r.patientId),
    admissionId: r.admissionId,
    ipNo: l.ipNo(r.admissionId),
    procedure: ref(r.procedure),
    procedureDetail: r.procedureDetail,
    side: r.side,
    surgeon: l.doctor(r.surgeonId),
    anaesthetist: r.anaesthetistId ? l.doctor(r.anaesthetistId) : null,
    anaesthesiaType: r.anaesthesiaType,
    theatre: r.theatre ? ref(r.theatre) : null,
    schedStart: iso(r.schedStart),
    schedEnd: iso(r.schedEnd),
    expectedMinutes: r.expectedMinutes,
    stage: stageOf(r),
    readiness: readiness(pacBrief(r.pacs[0]), !!r.preop?.complete, dateIST(now)),
    delayedMinutes: late,
  };
}

async function summaries(rows: readonly SummaryRow[]) {
  const l = await lookups(rows);
  const now = new Date();
  return rows.map((r) => toSummary(r, l, now));
}

type Override = { reason: string; byId: string; at: string };
type Airway = {
  mallampati: number;
  mouthOpening: string | null;
  neckMovement: string | null;
  difficultAirway: boolean;
};
type Handover = { situation: string; background: string; assessment: string; recommendation: string };

async function checklistItemsFor(): Promise<Record<Stage, ReturnType<typeof stageItems>>> {
  const extra = await getAppSetting('ot.checklistExtraItems');
  return {
    SIGN_IN: stageItems('SIGN_IN', extra),
    TIME_OUT: stageItems('TIME_OUT', extra),
    SIGN_OUT: stageItems('SIGN_OUT', extra),
  };
}

/** What stops the sign-out right now (shown on the case; signOut() throws the first one). */
function signOutBlockers(r: CaseRow): { code: string; detail: string; errors?: FieldError[] }[] {
  const out: { code: string; detail: string; errors?: FieldError[] }[] = [];
  const done = new Set(r.checklists.map((c) => c.stage));
  if (!done.has('TIME_OUT')) out.push({ code: 'TIME_OUT_PENDING', detail: 'The time-out is not done.' });
  if (!r.closureAt) out.push({ code: 'CLOSURE_PENDING', detail: 'Record the closure time first.' });
  if (!r.counts.length)
    out.push({ code: 'COUNT_MISSING', detail: 'No swab / needle / instrument count recorded.' });
  const bad = countMismatches(r.counts);
  if (bad.length) {
    out.push({
      code: 'COUNT_MISMATCH',
      detail: `Count does not match: ${bad.map((b) => `${b.item} (expected ${b.expected}, counted ${b.final ?? '-'})`).join(', ')}.`,
      errors: bad.map((b) => ({ path: `counts.${b.kind}.${b.item}`, message: `Expected ${b.expected}` })),
    });
  }
  if (r.specimens.some((s) => !s.labelled)) {
    out.push({ code: 'SPECIMEN_UNLABELLED', detail: 'A specimen is not labelled.' });
  }
  if (r.procedure.implantExpected && !r.implants.length) {
    out.push({ code: 'IMPLANT_MISSING', detail: 'This procedure expects an implant: scan it first.' });
  }
  return out;
}

async function toCase(r: CaseRow) {
  const userIds = [
    ...r.pacs.map((p) => p.byId),
    ...(r.preop ? [r.preop.byId] : []),
    ...r.checklists.map((c) => c.completedById),
    ...r.anaesthesia.map((a) => a.byId),
    ...(r.anaesthesiaSignedById ? [r.anaesthesiaSignedById] : []),
    ...r.notes.map((n) => n.byId),
    ...r.specimens.map((s) => s.byId),
    ...r.implants.flatMap((i) => [i.byId, ...(i.verifiedById ? [i.verifiedById] : [])]),
    ...r.consumption.map((c) => c.byId),
    ...r.pacu.map((p) => p.byId),
    ...(r.pacuDischargedById ? [r.pacuDischargedById] : []),
    ...r.addenda.map((a) => a.byId),
    ...(r.emergencyOverride ? [(r.emergencyOverride as Override).byId] : []),
  ];
  const [l, items, checklistItems] = await Promise.all([
    lookups([r], userIds),
    itemsByIds([...r.implants.map((i) => i.itemId), ...r.consumption.map((c) => c.itemId)]),
    checklistItemsFor(),
  ]);
  const itemRef = (id: string) => {
    const it = items.get(id);
    return it ? { id, code: it.code, name: it.name } : { id, code: '-', name: '-' };
  };
  const pac = r.pacs[0];
  const preopItems = (r.preop?.items ?? {}) as Record<string, Answer>;
  const npoSince = typeof preopItems.npoSince === 'string' ? preopItems.npoSince : null;
  const override = r.emergencyOverride as Override | null;
  const done = new Set(r.checklists.map((c) => c.stage));
  return {
    ...toSummary(r, l, new Date()),
    diagnosis: r.diagnosis,
    assistant: r.assistant,
    requirements: r.requirements,
    emrOrderId: r.emrOrderId,
    emergencyOverride: override
      ? { reason: override.reason, by: l.user(override.byId), at: override.at }
      : null,
    reason: r.reason,
    times: {
      inOt: iso(r.inOtAt),
      induction: iso(r.inductionAt),
      incision: iso(r.incisionAt),
      closure: iso(r.closureAt),
      out: iso(r.outAt),
      pacuOut: iso(r.pacuOutAt),
    },
    pac: pac
      ? {
          id: pac.id,
          asa: pac.asa,
          asaEmergency: pac.asaEmergency,
          airway: pac.airway as Airway,
          comorbidities: pac.comorbidities,
          investigations: pac.investigations,
          plan: pac.plan,
          fitness: pac.fitness,
          validTill: dbDateToString(pac.validTill),
          by: l.user(pac.byId),
          at: pac.at.toISOString(),
        }
      : null,
    preop: r.preop
      ? {
          items: Object.fromEntries(Object.entries(preopItems).filter(([k]) => k !== 'npoSince')),
          npoSince,
          complete: r.preop.complete,
          problems: preopProblems(preopItems, npoSince ? new Date(npoSince) : null, r),
          by: l.user(r.preop.byId),
          updatedAt: r.preop.updatedAt.toISOString(),
        }
      : null,
    preopItems: [...PREOP_ITEMS],
    checklistItems,
    checklists: r.checklists.map((c) => ({
      stage: c.stage,
      items: c.items as Record<string, unknown>,
      team: c.team as { name: string; role: string }[],
      completedBy: l.user(c.completedById),
      completedAt: c.completedAt.toISOString(),
    })),
    incisionAllowed: done.has('TIME_OUT'),
    signOutBlockers: done.has('SIGN_OUT') ? [] : signOutBlockers(r).map((b) => b.detail),
    anaesthesia: {
      entries: r.anaesthesia.map((a) => ({
        id: a.id,
        kind: a.kind,
        at: a.at.toISOString(),
        data: a.data as Record<string, unknown>,
        by: l.user(a.byId),
      })),
      signedBy: r.anaesthesiaSignedById ? l.user(r.anaesthesiaSignedById) : null,
      signedAt: iso(r.anaesthesiaSignedAt),
    },
    notes: r.notes.map((n) => ({ id: n.id, text: n.text, by: l.user(n.byId), at: n.at.toISOString() })),
    counts: r.counts.map((c) => ({
      id: c.id,
      kind: c.kind,
      item: c.item,
      startQty: c.startQty,
      addedQty: c.addedQty,
      finalQty: c.finalQty,
      match: c.finalQty !== null && c.finalQty === c.startQty + c.addedQty,
    })),
    countMismatches: countMismatches(r.counts).map((m) => ({
      ...m,
      kind: m.kind as CaseRow['counts'][number]['kind'],
    })),
    specimens: r.specimens.map((s) => ({
      id: s.id,
      description: s.description,
      site: s.site,
      histopathology: s.histopathology,
      labelled: s.labelled,
      by: l.user(s.byId),
      at: s.at.toISOString(),
    })),
    implants: r.implants.map((i) => ({
      id: i.id,
      item: itemRef(i.itemId),
      lot: i.lot,
      serial: i.serial,
      udi: i.udi,
      gtin: i.gtin,
      manual: i.manual,
      verifiedBy: i.verifiedById ? l.user(i.verifiedById) : null,
      stickerUrl: i.stickerFileKey ? storage.signedUrl(i.stickerFileKey) : null,
      consignment: i.consignment,
      by: l.user(i.byId),
      at: i.at.toISOString(),
    })),
    consumption: r.consumption.map((c) => ({
      id: c.id,
      item: itemRef(c.itemId),
      qty: c.qty,
      picks: c.picks as { batchId: string; batchNo: string; qty: number }[],
      note: c.note,
      by: l.user(c.byId),
      at: c.at.toISOString(),
    })),
    pacu: {
      entries: r.pacu.map((p) => ({
        id: p.id,
        aldrete: p.aldrete as {
          activity: number;
          respiration: number;
          circulation: number;
          consciousness: number;
          saturation: number;
        },
        aldreteTotal: p.aldreteTotal,
        pain: p.pain,
        vitals: (p.vitals ?? null) as Record<string, unknown> | null,
        note: p.note,
        by: l.user(p.byId),
        at: p.at.toISOString(),
      })),
      destination: r.pacuDestination,
      handover: (r.handover ?? null) as Handover | null,
      dischargedBy: r.pacuDischargedById ? l.user(r.pacuDischargedById) : null,
    },
    addenda: r.addenda.map((a) => ({
      id: a.id,
      record: a.record,
      stage: a.stage,
      text: a.text,
      by: l.user(a.byId),
      at: a.createdAt.toISOString(),
    })),
    version: r.version,
  };
}

async function loadCase(id: string, db: Tx = prisma): Promise<CaseRow> {
  const r = await db.otCase.findUnique({ where: { id }, include: detailInclude });
  if (!r) throw caseNotFound();
  return r;
}
export async function getCase(id: string) {
  return toCase(await loadCase(id));
}
const result = async (id: string, warnings: string[] = []) => ({ case: await getCase(id), warnings });

/** Locks the case row for the rest of the transaction, then reads it with every record. */
async function lockCase(tx: Tx, id: string): Promise<CaseRow> {
  const rows = await tx.$queryRaw<
    { id: string }[]
  >`SELECT id FROM ot_cases WHERE id = ${id}::uuid FOR UPDATE`;
  if (!rows.length) throw caseNotFound();
  return loadCase(id, tx);
}

const bump = { version: { increment: 1 } } as const;

// ================================================================================================================
// Lists and the board
// ================================================================================================================

function dayRange(date: string) {
  return { gte: istInstant(date, 0), lt: istInstant(addDays(date, 1), 0) };
}

export async function listCases(q: In<typeof S.CaseListQuery>) {
  const rows = await prisma.otCase.findMany({
    where: {
      ...(q.status ? { status: q.status } : {}),
      ...(q.patientId ? { patientId: q.patientId } : {}),
      ...(q.admissionId ? { admissionId: q.admissionId } : {}),
      ...(q.surgeonId ? { surgeonId: q.surgeonId } : {}),
      ...(q.theatreId ? { theatreId: q.theatreId } : {}),
      ...(q.from || q.to
        ? {
            schedStart: {
              ...(q.from ? { gte: istInstant(q.from, 0) } : {}),
              ...(q.to ? { lt: istInstant(addDays(q.to, 1), 0) } : {}),
            },
          }
        : {}),
    },
    include: summaryInclude,
    orderBy: [{ schedStart: { sort: 'desc', nulls: 'first' } }, { createdAt: 'desc' }],
    take: q.limit,
  });
  return summaries(rows);
}

const PRIORITY_RANK = { EMERGENCY: 0, URGENT: 1, ELECTIVE: 2 } as const;

export async function board(q: In<typeof S.BoardQuery>) {
  const date = q.date ?? dateIST();
  const complex = q.complex?.toUpperCase();
  const theatres = await prisma.otTheatre.findMany({
    where: { isActive: true, ...(complex ? { complex } : {}) },
    orderBy: [{ complex: 'asc' }, { sortOrder: 'asc' }, { code: 'asc' }],
  });
  const [cases, waiting] = await Promise.all([
    prisma.otCase.findMany({
      where: {
        theatreId: { in: theatres.map((t) => t.id) },
        schedStart: dayRange(date),
        status: { not: 'CANCELLED' },
      },
      include: summaryInclude,
      orderBy: { schedStart: 'asc' },
    }),
    prisma.otCase.findMany({
      where: { status: { in: ['REQUESTED', 'POSTPONED'] } },
      include: summaryInclude,
      orderBy: { createdAt: 'asc' },
      take: 200,
    }),
  ]);
  const all = await summaries([...cases, ...waiting]);
  const views = await toTheatres(theatres);
  const scheduled = all.slice(0, cases.length);
  return {
    date,
    theatres: views.map((t) => ({ theatre: t, cases: scheduled.filter((c) => c.theatre?.id === t.id) })),
    waiting: all.slice(cases.length).sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]),
  };
}

// ================================================================================================================
// Request, schedule, postpone, cancel
// ================================================================================================================

async function activeDoctor(id: string, path: string) {
  const d = await doctorForEmr(id);
  if (!d?.isActive)
    throw unprocessable('DOCTOR_NOT_FOUND', 'Choose an active doctor.', [{ path, message: 'Not found' }]);
  return d;
}

export async function createCase(input: In<typeof S.CreateCase>, meta: Meta) {
  const adm = await admissionForEmr(input.admissionId);
  if (!adm.active)
    throw conflict('ADMISSION_NOT_ACTIVE', `Admission ${adm.ipNo} is ${adm.status.toLowerCase()}.`);
  const procedure = await prisma.otProcedure.findUnique({ where: { id: input.procedureId } });
  if (!procedure?.isActive) {
    throw unprocessable('PROCEDURE_NOT_FOUND', 'Choose an active procedure.', [
      { path: 'body.procedureId', message: 'Not found' },
    ]);
  }
  if (procedure.sideRequired && input.side === 'NA') {
    throw unprocessable('VALIDATION_FAILED', `${procedure.name} needs the side (L / R / bilateral).`, [
      { path: 'body.side', message: 'Side is required for this procedure' },
    ]);
  }
  const surgeon = await activeDoctor(input.surgeonId, 'body.surgeonId');
  // HR (A23, M10 BR-03): a lapsed registration / suspension stops booking, whatever the OT privilege says
  await assertClinicallyActive({ doctorId: surgeon.id });
  if (!(await isPrivileged(surgeon.id, procedure.id))) {
    throw forbidden('NOT_PRIVILEGED', `${surgeon.name} has no privilege for ${procedure.name}.`);
  }
  if (input.anaesthetistId) await activeDoctor(input.anaesthetistId, 'body.anaesthetistId');
  const id = await prisma.$transaction(async (tx) => {
    const caseNo = await next(tx, 'SURGERY_CASE');
    const row = await tx.otCase.create({
      data: {
        caseNo,
        patientId: adm.patientId,
        admissionId: adm.id,
        procedureId: procedure.id,
        procedureDetail: input.procedureDetail,
        diagnosis: input.diagnosis,
        side: input.side,
        surgeonId: surgeon.id,
        assistant: input.assistant,
        anaesthetistId: input.anaesthetistId ?? null,
        anaesthesiaType: input.anaesthesiaType,
        priority: input.priority,
        expectedMinutes: input.expectedMinutes ?? procedure.defaultMinutes,
        requirements: input.requirements,
        emrOrderId: input.emrOrderId ?? null,
        requestedById: meta.actorId,
      },
    });
    await audit(tx, { ...meta, action: 'request', entity: 'ot_case', entityId: row.id, after: row });
    return row.id;
  }, OT_TX);
  return getCase(id);
}

/** REQUESTED / SCHEDULED / PRE_OP_READY follow the slot and the readiness (PAC + pre-op) by themselves. */
function settled(status: OtCaseStatus, hasSlot: boolean, ready: boolean): OtCaseStatus {
  if (!BEFORE_OT.includes(status)) return status;
  if (!hasSlot) return status === 'POSTPONED' ? 'POSTPONED' : 'REQUESTED';
  return ready ? 'PRE_OP_READY' : 'SCHEDULED';
}
const readyNow = (r: CaseRow) => readiness(pacBrief(r.pacs[0]), !!r.preop?.complete, dateIST()).ready;

const conflictError = (detail: string) => conflict('OT_SLOT_CONFLICT', detail);

export async function scheduleCase(id: string, input: In<typeof S.ScheduleCase>, meta: Meta) {
  if (input.anaesthetistId) await activeDoctor(input.anaesthetistId, 'body.anaesthetistId');
  const [allowOverlap, keepFree] = await Promise.all([
    getAppSetting('ot.allowSurgeonOverlap'),
    getAppSetting('ot.keepEmergencyFree'),
  ]);
  await prisma.$transaction(async (tx) => {
    const c = await lockCase(tx, id);
    if (!BEFORE_OT.includes(c.status)) throw invalidState(`Case ${c.caseNo} is ${c.status.toLowerCase()}.`);
    // the theatre row lock and per-person advisory locks keep two bookings from passing the overlap check together
    const theatres = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM ot_theatres WHERE id = ${input.theatreId}::uuid FOR UPDATE`;
    const theatre = theatres.length
      ? await tx.otTheatre.findUnique({ where: { id: input.theatreId } })
      : null;
    if (!theatre?.isActive) {
      throw unprocessable('THEATRE_NOT_FOUND', 'Choose an active theatre.', [
        { path: 'body.theatreId', message: 'Not found or inactive' },
      ]);
    }
    if (keepFree && theatre.emergencyReserved && c.priority === 'ELECTIVE') {
      throw conflictError(`${theatre.name} is kept free for emergencies: book an elective case elsewhere.`);
    }
    const anaesthetistId = input.anaesthetistId !== undefined ? input.anaesthetistId : c.anaesthetistId;
    for (const person of [c.surgeonId, anaesthetistId].filter((v): v is string => !!v)) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`ot:${person}`}))`;
    }
    const minutes = input.expectedMinutes ?? c.expectedMinutes;
    const start = input.start;
    const end = addMinutes(start, minutes);
    const clash = await tx.otCase.findFirst({
      where: {
        id: { not: c.id },
        status: { in: [...HOLDS_SLOT] },
        schedStart: { lt: end },
        schedEnd: { gt: start },
        OR: [
          { theatreId: theatre.id },
          ...(allowOverlap ? [] : [{ surgeonId: c.surgeonId }]),
          ...(anaesthetistId ? [{ anaesthetistId }] : []),
        ],
      },
      include: { theatre: true },
    });
    if (clash) {
      const who =
        clash.theatreId === theatre.id
          ? `${theatre.name} is booked`
          : clash.surgeonId === c.surgeonId && !allowOverlap
            ? 'The surgeon is operating'
            : 'The anaesthetist is busy';
      throw conflictError(
        `${who} then (case ${clash.caseNo}${clash.theatre ? `, ${clash.theatre.code}` : ''}).`,
      );
    }
    const row = await tx.otCase.update({
      where: { id: c.id },
      data: {
        theatreId: theatre.id,
        schedStart: start,
        schedEnd: end,
        expectedMinutes: minutes,
        anaesthetistId: anaesthetistId ?? null,
        status: settled(c.status === 'POSTPONED' ? 'SCHEDULED' : c.status, true, readyNow(c)),
        ...bump,
      },
    });
    await audit(tx, {
      ...meta,
      action: 'schedule',
      entity: 'ot_case',
      entityId: c.id,
      before: { theatreId: c.theatreId, schedStart: c.schedStart, status: c.status },
      after: {
        theatreId: row.theatreId,
        schedStart: row.schedStart,
        schedEnd: row.schedEnd,
        status: row.status,
      },
    });
  }, OT_TX);
  return getCase(id);
}

async function tellCoordinators(tx: Tx, c: CaseRow, template: string, reason: string) {
  const mobiles = await getAppSetting('ot.coordinatorMobiles');
  for (const to of mobiles) {
    await notify({ channel: 'sms', to, template, data: { caseNo: c.caseNo, reason } }, tx);
  }
}

export async function postponeCase(id: string, input: In<typeof S.ReasonBody>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const c = await lockCase(tx, id);
    if (!['REQUESTED', 'SCHEDULED', 'PRE_OP_READY'].includes(c.status)) {
      throw invalidState(`Case ${c.caseNo} is ${c.status.toLowerCase()}.`);
    }
    await tx.otCase.update({
      where: { id },
      data: {
        status: 'POSTPONED',
        theatreId: null,
        schedStart: null,
        schedEnd: null,
        reason: input.reason,
        ...bump,
      },
    });
    await tellCoordinators(tx, c, 'ot.case.postponed', input.reason);
    await audit(tx, {
      ...meta,
      action: 'postpone',
      entity: 'ot_case',
      entityId: id,
      before: { status: c.status, theatreId: c.theatreId, schedStart: c.schedStart },
      after: { status: 'POSTPONED', reason: input.reason },
    });
  }, OT_TX);
  return getCase(id);
}

export async function cancelCase(id: string, input: In<typeof S.ReasonBody>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const c = await lockCase(tx, id);
    if (!BEFORE_OT.includes(c.status)) throw invalidState(`Case ${c.caseNo} is ${c.status.toLowerCase()}.`);
    await tx.otCase.update({ where: { id }, data: { status: 'CANCELLED', reason: input.reason, ...bump } });
    await tellCoordinators(tx, c, 'ot.case.cancelled', input.reason);
    await audit(tx, {
      ...meta,
      action: 'cancel',
      entity: 'ot_case',
      entityId: id,
      before: { status: c.status },
      after: { status: 'CANCELLED', reason: input.reason },
    });
  }, OT_TX);
  return getCase(id);
}

// ================================================================================================================
// PAC and pre-op
// ================================================================================================================

const beforeOt = (c: CaseRow) => {
  if (!BEFORE_OT.includes(c.status)) throw invalidState(`Case ${c.caseNo} is ${c.status.toLowerCase()}.`);
};

export async function recordPac(id: string, input: In<typeof S.PacInput>, meta: Meta) {
  const today = dateIST();
  const validTill = input.validTill ?? addDays(today, await getAppSetting('ot.pacValidDays'));
  if (validTill < today) {
    throw unprocessable('VALIDATION_FAILED', 'The PAC cannot be valid only in the past.', [
      { path: 'body.validTill', message: 'Today or later' },
    ]);
  }
  await prisma.$transaction(async (tx) => {
    const c = await lockCase(tx, id);
    beforeOt(c);
    const pac = await tx.otPac.create({
      data: {
        caseId: id,
        asa: input.asa,
        asaEmergency: input.asaEmergency,
        airway: input.airway,
        comorbidities: input.comorbidities,
        investigations: input.investigations,
        plan: input.plan,
        fitness: input.fitness,
        validTill: stringToDbDate(validTill),
        byId: meta.actorId,
      },
    });
    const ready = readiness({ fitness: pac.fitness, validTill }, !!c.preop?.complete, today).ready;
    await tx.otCase.update({
      where: { id },
      data: { status: settled(c.status, !!c.theatreId, ready), ...bump },
    });
    await audit(tx, { ...meta, action: 'pac', entity: 'ot_case', entityId: id, after: pac });
  }, OT_TX);
  return getCase(id);
}

export async function savePreop(id: string, input: In<typeof S.PreopInput>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const c = await lockCase(tx, id);
    beforeOt(c);
    const before = (c.preop?.items ?? {}) as Record<string, Answer>;
    const items: Record<string, Answer> = { ...before, ...(input.items as Record<string, Answer>) };
    if (input.npoSince !== undefined) {
      if (input.npoSince) items.npoSince = input.npoSince.toISOString();
      else delete items.npoSince;
    }
    const npo = typeof items.npoSince === 'string' ? new Date(items.npoSince) : null;
    const answers = Object.fromEntries(Object.entries(items).filter(([k]) => k !== 'npoSince'));
    const complete = preopProblems(answers, npo, c).length === 0;
    const row = await tx.otPreop.upsert({
      where: { caseId: id },
      create: { caseId: id, items, complete, byId: meta.actorId },
      update: { items, complete, byId: meta.actorId },
    });
    const ready = readiness(pacBrief(c.pacs[0]), complete, dateIST()).ready;
    await tx.otCase.update({
      where: { id },
      data: { status: settled(c.status, !!c.theatreId, ready), ...bump },
    });
    await audit(tx, {
      ...meta,
      action: 'preop',
      entity: 'ot_case',
      entityId: id,
      before: c.preop ? { items: before, complete: c.preop.complete } : null,
      after: { items: row.items, complete },
    });
  }, OT_TX);
  return getCase(id);
}

// ================================================================================================================
// Into the OT, the WHO checklist and the case times
// ================================================================================================================

/**
 * BR-09: the patient goes into the OT only when PRE_OP_READY (checked again now: a PAC may have expired), or for an
 * urgent / emergency case with a reason, which is logged on the case. Returns what to write on the case.
 */
function enterOtGate(c: CaseRow, emergencyReason: string | undefined, meta: Meta, now: Date) {
  if (c.status === 'REQUESTED' || c.status === 'POSTPONED' || !c.theatreId) {
    throw invalidState(`Case ${c.caseNo} has no theatre slot yet.`);
  }
  if (c.status !== 'SCHEDULED' && c.status !== 'PRE_OP_READY') {
    throw invalidState(`Case ${c.caseNo} is ${c.status.toLowerCase()}.`);
  }
  const r = readiness(pacBrief(c.pacs[0]), !!c.preop?.complete, dateIST(now));
  if (r.ready) return { inOtAt: now, status: 'IN_OT' as const };
  if (c.priority !== 'ELECTIVE' && emergencyReason) {
    return {
      inOtAt: now,
      status: 'IN_OT' as const,
      emergencyOverride: {
        reason: emergencyReason,
        byId: meta.actorId,
        at: now.toISOString(),
        missing: r.missing,
      },
    };
  }
  throw gate('PREOP_NOT_READY', `Not ready for the OT: ${r.missing.join('; ')}.`, [
    { path: 'readiness', message: r.missing.join('; ') },
  ]);
}

async function familyUpdate(tx: Tx, c: CaseRow, stage: 'IN_OT' | 'PACU' | 'WARD' | 'ICU', at: Date) {
  if (!(await getAppSetting('ot.familyUpdates'))) return;
  const p = (await patientsForLab([c.patientId])).get(c.patientId);
  if (!p?.mobile) return;
  await notify(
    {
      channel: 'sms',
      to: p.mobile,
      template: 'ot.tracker',
      data: { caseNo: c.caseNo, stage, at: at.toISOString() },
    },
    tx,
  );
}

/** IPD steps run after the OT change is saved: a refusal there never undoes the OT record (returned as a warning). */
async function ipdStep(step: () => Promise<unknown>, warning: string, warnings: string[]) {
  try {
    await step();
  } catch (err) {
    warnings.push(`${warning}: ${err instanceof AppError ? err.detail : 'IPD could not do it'}`);
  }
}

const STAGE_OF_PARAM: Record<In<typeof S.StageParam>, OtChecklistStage> = {
  'sign-in': 'SIGN_IN',
  'time-out': 'TIME_OUT',
  'sign-out': 'SIGN_OUT',
};
export const stageOfParam = (p: In<typeof S.StageParam>) => STAGE_OF_PARAM[p];

export async function completeChecklist(
  id: string,
  stage: OtChecklistStage,
  input: In<typeof S.ChecklistInput>,
  meta: Meta,
) {
  const now = new Date();
  const defs = (await checklistItemsFor())[stage];
  const windowMinutes = await getAppSetting('ot.antibioticWindowMinutes');
  const pre = await loadCase(id);
  if (stage === 'SIGN_IN') {
    if (!input.scan) {
      throw unprocessable('VALIDATION_FAILED', 'Scan the patient wristband.', [
        { path: 'body.scan', message: 'Required at sign-in' },
      ]);
    }
    const [patient] = [...(await currentPatientBriefs([pre.patientId])).values()];
    const ipNo = (await admissionBriefs([pre.admissionId])).get(pre.admissionId)?.ipNo ?? '';
    if (!scanMatches(input.scan, patient?.uhid ?? '', ipNo)) {
      // a wrong patient in the OT is an incident (spec edge case): kept although the request fails
      await audit(prisma, {
        ...meta,
        action: 'wrong_patient_blocked',
        entity: 'ot_case',
        entityId: id,
        after: { stage, scanned: input.scan },
      });
      throw conflict(
        'PATIENT_MISMATCH',
        `The wristband is not ${pre.caseNo}'s patient. Stop and check identity.`,
      );
    }
  }
  const warnings: string[] = [];
  let entered = false;
  try {
    await prisma.$transaction(async (tx) => {
      const c = await lockCase(tx, id);
      const done = new Set(c.checklists.map((x) => x.stage));
      if (done.has(stage))
        throw conflict('STAGE_DONE', `The ${stage.toLowerCase().replace('_', '-')} is already done.`);
      const problems = checkAnswers(defs, input.items as Record<string, Answer>).map((p) => ({
        path: `body.items.${p.key}`,
        message: p.message,
      }));
      let data: Prisma.OtCaseUpdateInput = {};
      if (stage === 'SIGN_IN') {
        if (!c.inOtAt) {
          const g = enterOtGate(c, input.emergencyReason, meta, now);
          data = {
            inOtAt: g.inOtAt,
            status: g.status,
            ...(g.emergencyOverride ? { emergencyOverride: g.emergencyOverride } : {}),
          };
          entered = true;
        } else if (c.status !== 'IN_OT') throw invalidState(`Case ${c.caseNo} is ${c.status.toLowerCase()}.`);
      } else {
        if (c.status !== 'IN_OT') throw invalidState(`Case ${c.caseNo} is ${c.status.toLowerCase()}.`);
        if (!done.has('SIGN_IN')) throw gate('SIGN_IN_PENDING', 'Do the sign-in first.');
      }
      if (stage === 'TIME_OUT' && input.items.antibioticGiven === true) {
        const p = antibioticProblem(input.antibioticGivenAt ?? null, now, windowMinutes);
        if (p) problems.push({ path: 'body.antibioticGivenAt', message: p });
      }
      if (stage === 'SIGN_OUT') {
        const blocker = signOutBlockers(c)[0];
        if (blocker) {
          if (blocker.code === 'COUNT_MISMATCH') await countAlert(c, blocker.detail, meta);
          throw gate(blocker.code, blocker.detail, blocker.errors);
        }
      }
      if (problems.length)
        throw unprocessable('VALIDATION_FAILED', 'Every checklist item must be answered.', problems);
      const items: Record<string, unknown> = { ...input.items };
      if (stage === 'TIME_OUT' && input.antibioticGivenAt)
        items.antibioticGivenAt = input.antibioticGivenAt.toISOString();
      if (stage === 'SIGN_IN') items.scan = input.scan;
      await tx.otChecklist.create({
        data: {
          caseId: id,
          stage,
          items: items as Prisma.InputJsonValue,
          team: input.team,
          completedById: meta.actorId,
          completedAt: now,
        },
      });
      await tx.otCase.update({ where: { id }, data: { ...data, ...bump } });
      if (entered) await familyUpdate(tx, c, 'IN_OT', now);
      await audit(tx, {
        ...meta,
        action: `checklist_${stage.toLowerCase()}`,
        entity: 'ot_case',
        entityId: id,
        after: {
          stage,
          items,
          team: input.team,
          ...(data.emergencyOverride ? { emergencyOverride: data.emergencyOverride } : {}),
        },
      });
    }, OT_TX);
  } catch (err) {
    if (isUnique(err))
      throw conflict('STAGE_DONE', `The ${stage.toLowerCase().replace('_', '-')} is already done.`);
    throw err;
  }
  if (entered)
    await ipdStep(
      () => startAbsence(pre.admissionId, { reason: `OT: ${pre.caseNo}` }, meta),
      'Ward bed not marked away',
      warnings,
    );
  return result(id, warnings);
}

/**
 * F9: a closing count that does not match alerts the OT in-charge (and is on the case for the surgeon). Saved in its
 * own transaction: the sign-out that found it fails, the alert must not.
 */
async function countAlert(c: CaseRow, detail: string, meta: Meta) {
  const mobiles = await getAppSetting('ot.inChargeMobiles');
  await prisma.$transaction(async (tx) => {
    for (const to of mobiles) {
      await notify(
        { channel: 'sms', to, template: 'ot.count.mismatch', data: { caseNo: c.caseNo, detail } },
        tx,
      );
    }
    await audit(tx, {
      ...meta,
      action: 'count_mismatch_alert',
      entity: 'ot_case',
      entityId: c.id,
      after: { detail },
    });
  });
}

export async function addChecklistAddendum(
  id: string,
  stage: OtChecklistStage,
  input: In<typeof S.AddendumInput>,
  meta: Meta,
) {
  await prisma.$transaction(async (tx) => {
    const c = await lockCase(tx, id);
    if (!c.checklists.some((x) => x.stage === stage)) {
      throw conflict('STAGE_NOT_DONE', 'Only a completed stage takes an addendum.');
    }
    const row = await tx.otAddendum.create({
      data: { caseId: id, record: 'CHECKLIST', stage, text: input.text, byId: meta.actorId },
    });
    await audit(tx, { ...meta, action: 'addendum', entity: 'ot_case', entityId: id, after: row });
  });
  return getCase(id);
}

const TIME_FIELD: Record<TimeEvent, 'inOtAt' | 'inductionAt' | 'incisionAt' | 'closureAt' | 'outAt'> = {
  IN_OT: 'inOtAt',
  INDUCTION: 'inductionAt',
  INCISION: 'incisionAt',
  CLOSURE: 'closureAt',
  OUT: 'outAt',
};

export async function recordTime(id: string, input: In<typeof S.TimeInput>, meta: Meta) {
  const now = new Date();
  const at = input.at ?? now;
  if (at.getTime() > now.getTime() + 5 * 60_000) {
    throw unprocessable('VALIDATION_FAILED', 'A case time cannot be in the future.', [
      { path: 'body.at', message: 'In the future' },
    ]);
  }
  const pre = await loadCase(id);
  // charges are priced before the transaction (the tariff lookup makes its own queries)
  const charges = input.event === 'OUT' ? await planCharges(pre, at) : null;
  const warnings: string[] = [...(charges?.warnings ?? [])];
  await prisma.$transaction(async (tx) => {
    const c = await lockCase(tx, id);
    const field = TIME_FIELD[input.event];
    if (c[field])
      throw conflict('TIME_RECORDED', `${input.event} is already recorded; correct it with an addendum.`);
    const done = new Set(c.checklists.map((x) => x.stage));
    let data: Prisma.OtCaseUpdateInput = { [field]: at };
    if (input.event === 'IN_OT') {
      const g = enterOtGate(c, input.emergencyReason, meta, at);
      data = {
        inOtAt: at,
        status: g.status,
        ...(g.emergencyOverride ? { emergencyOverride: g.emergencyOverride } : {}),
      };
    } else {
      if (c.status !== 'IN_OT') throw invalidState(`Case ${c.caseNo} is ${c.status.toLowerCase()}.`);
      if (input.event === 'INDUCTION' && !done.has('SIGN_IN')) {
        throw gate('SIGN_IN_PENDING', 'Do the sign-in before induction.');
      }
      if (input.event === 'INCISION' && !done.has('TIME_OUT')) {
        throw gate('TIME_OUT_PENDING', 'No incision time before the time-out is complete.');
      }
      if (input.event === 'CLOSURE' && !c.incisionAt)
        throw gate('INCISION_PENDING', 'Record the incision first.');
      if (input.event === 'OUT') {
        if (!done.has('SIGN_OUT'))
          throw gate('SIGN_OUT_PENDING', 'No patient leaves the OT without the sign-out.');
        data = { outAt: at, status: 'PACU' };
      }
    }
    const order = timeOrderProblem(input.event, at, {
      IN_OT: c.inOtAt,
      INDUCTION: c.inductionAt,
      INCISION: c.incisionAt,
      CLOSURE: c.closureAt,
      OUT: c.outAt,
    });
    if (order) throw unprocessable('VALIDATION_FAILED', order, [{ path: 'body.at', message: order }]);
    await tx.otCase.update({ where: { id }, data: { ...data, ...bump } });
    if (input.event === 'IN_OT') await familyUpdate(tx, c, 'IN_OT', at);
    if (input.event === 'OUT') {
      for (const ch of charges!.lines) await addCharge(tx, ch, meta);
      await familyUpdate(tx, c, 'PACU', at);
    }
    await audit(tx, {
      ...meta,
      action: `time_${input.event.toLowerCase()}`,
      entity: 'ot_case',
      entityId: id,
      after: { ...data, ...(charges ? { charges: charges.lines.map((l) => l.sourceRef) } : {}) },
    });
  }, OT_TX);
  if (input.event === 'IN_OT') {
    await ipdStep(
      () => startAbsence(pre.admissionId, { reason: `OT: ${pre.caseNo}` }, meta),
      'Ward bed not marked away',
      warnings,
    );
  }
  return result(id, warnings);
}

/**
 * OT charges at "out of OT": surgeon fee and anaesthetist fee (the procedure's services) and OT time (ot.timeServiceCode
 * per started ot.timeBlockMinutes), priced on the stay tariff. Source refs case:SURGEON / :ANAESTHETIST / :OT_TIME.
 */
async function planCharges(c: CaseRow, outAt: Date) {
  const warnings: string[] = [];
  const [timeCode, block] = await Promise.all([
    getAppSetting('ot.timeServiceCode'),
    getAppSetting('ot.timeBlockMinutes'),
  ]);
  const byId = await servicesForBilling(
    [c.procedure.surgeonServiceId, c.anaesthetistId ? c.procedure.anaesthetistServiceId : null].filter(
      (v): v is string => !!v,
    ),
  );
  const time = timeCode ? (await servicesByCode([timeCode])).get(timeCode) : undefined;
  const lines: Parameters<typeof addCharge>[1][] = [];
  const add = async (
    s: Awaited<ReturnType<typeof servicesForBilling>> extends Map<string, infer V> ? V | undefined : never,
    what: string,
    key: string,
    qty: number,
    missing: string,
  ) => {
    if (!s?.isActive) {
      warnings.push(missing);
      return;
    }
    lines.push({
      patientId: c.patientId,
      serviceId: s.id,
      description: `${s.name} · ${what} · ${c.caseNo}`,
      qty,
      rate: await ipServiceRate(c.admissionId, s),
      gstRateBp: s.gstRateBp,
      hsnSac: s.hsnSac,
      sourceModule: CHARGE_SOURCE,
      sourceRef: `${c.id}:${key}`,
      admissionId: c.admissionId,
    });
  };
  await add(
    c.procedure.surgeonServiceId ? byId.get(c.procedure.surgeonServiceId) : undefined,
    c.procedure.name,
    'SURGEON',
    1,
    'SURGEON_FEE_NOT_CHARGED: the procedure has no active surgeon-fee service',
  );
  if (c.anaesthetistId) {
    await add(
      c.procedure.anaesthetistServiceId ? byId.get(c.procedure.anaesthetistServiceId) : undefined,
      'anaesthesia',
      'ANAESTHETIST',
      1,
      'ANAESTHETIST_FEE_NOT_CHARGED: the procedure has no active anaesthetist-fee service',
    );
  }
  const blocks = otBlocks(c.inOtAt ?? outAt, outAt, block);
  await add(
    time,
    `OT time ${blocks} x ${block} min`,
    'OT_TIME',
    blocks,
    'OT_TIME_NOT_CHARGED: ot.timeServiceCode has no active service',
  );
  return { lines, warnings };
}

// ================================================================================================================
// Anaesthesia record, notes, counts, specimens
// ================================================================================================================

const inOt = (c: CaseRow) => {
  if (c.status !== 'IN_OT')
    throw invalidState(`Case ${c.caseNo} is ${c.status.toLowerCase()}: the patient is not in the OT.`);
};
const inOtOrPacu = (c: CaseRow) => {
  if (c.status !== 'IN_OT' && c.status !== 'PACU') {
    throw invalidState(`Case ${c.caseNo} is ${c.status.toLowerCase()}.`);
  }
};
const beforeSignOut = (c: CaseRow) => {
  inOt(c);
  if (c.checklists.some((x) => x.stage === 'SIGN_OUT')) {
    throw conflict('SIGNED_OUT', 'The sign-out is done: this record is closed (use an addendum).');
  }
};

export async function addAnaesthesiaEntries(id: string, input: In<typeof S.AnaesthesiaInput>, meta: Meta) {
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    const c = await lockCase(tx, id);
    inOtOrPacu(c);
    if (c.anaesthesiaSignedAt)
      throw conflict('RECORD_SIGNED', 'The anaesthesia record is signed: use an addendum.');
    await tx.otAnaesthesiaEntry.createMany({
      data: input.entries.map((e) => ({
        caseId: id,
        kind: e.kind,
        at: e.at ?? now,
        data: e.data,
        byId: meta.actorId,
      })),
    });
    await audit(tx, {
      ...meta,
      action: 'anaesthesia_entries',
      entity: 'ot_case',
      entityId: id,
      after: input.entries,
    });
  });
  return getCase(id);
}

export async function signAnaesthesia(id: string, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const c = await lockCase(tx, id);
    if (c.anaesthesiaSignedAt) throw conflict('RECORD_SIGNED', 'The anaesthesia record is already signed.');
    if (!c.outAt) throw invalidState('Sign the anaesthesia record once the patient is out of the OT.');
    if (!c.anaesthesia.length) throw unprocessable('RECORD_EMPTY', 'The anaesthesia record has no entries.');
    const at = new Date();
    await tx.otCase.update({
      where: { id },
      data: { anaesthesiaSignedById: meta.actorId, anaesthesiaSignedAt: at, ...bump },
    });
    await audit(tx, {
      ...meta,
      action: 'anaesthesia_sign',
      entity: 'ot_case',
      entityId: id,
      after: { signedAt: at },
    });
  });
  return getCase(id);
}

export async function addAnaesthesiaAddendum(id: string, input: In<typeof S.AddendumInput>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const c = await lockCase(tx, id);
    if (!c.anaesthesiaSignedAt)
      throw conflict('RECORD_NOT_SIGNED', 'Add entries directly until the record is signed.');
    const row = await tx.otAddendum.create({
      data: { caseId: id, record: 'ANAESTHESIA', text: input.text, byId: meta.actorId },
    });
    await audit(tx, { ...meta, action: 'addendum', entity: 'ot_case', entityId: id, after: row });
  });
  return getCase(id);
}

export async function addNote(id: string, input: In<typeof S.NoteInput>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const c = await lockCase(tx, id);
    inOtOrPacu(c);
    const row = await tx.otNote.create({ data: { caseId: id, text: input.text, byId: meta.actorId } });
    await audit(tx, { ...meta, action: 'note', entity: 'ot_case', entityId: id, after: row });
  });
  return getCase(id);
}

export async function saveCounts(id: string, input: In<typeof S.CountsInput>, meta: Meta) {
  const keys = input.lines.map((l) => `${l.kind}:${l.item.toLowerCase()}`);
  if (new Set(keys).size !== keys.length) {
    throw unprocessable('VALIDATION_FAILED', 'An item appears twice.', [
      { path: 'body.lines', message: 'Duplicate item' },
    ]);
  }
  await prisma.$transaction(async (tx) => {
    const c = await lockCase(tx, id);
    beforeSignOut(c);
    for (const l of input.lines) {
      await tx.otCount.upsert({
        where: { caseId_kind_item: { caseId: id, kind: l.kind, item: l.item } },
        create: {
          caseId: id,
          kind: l.kind,
          item: l.item,
          startQty: l.startQty,
          addedQty: l.addedQty,
          finalQty: l.finalQty ?? null,
          byId: meta.actorId,
        },
        update: {
          startQty: l.startQty,
          addedQty: l.addedQty,
          finalQty: l.finalQty ?? null,
          byId: meta.actorId,
        },
      });
    }
    await audit(tx, {
      ...meta,
      action: 'counts',
      entity: 'ot_case',
      entityId: id,
      before: c.counts.map((x) => ({
        kind: x.kind,
        item: x.item,
        startQty: x.startQty,
        addedQty: x.addedQty,
        finalQty: x.finalQty,
      })),
      after: input.lines,
    });
  });
  return getCase(id);
}

export async function addSpecimen(id: string, input: In<typeof S.SpecimenInput>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const c = await lockCase(tx, id);
    beforeSignOut(c);
    const row = await tx.otSpecimen.create({
      data: {
        caseId: id,
        description: input.description,
        site: input.site,
        histopathology: input.histopathology,
        labelled: input.labelled,
        byId: meta.actorId,
      },
    });
    await audit(tx, { ...meta, action: 'specimen', entity: 'ot_case', entityId: id, after: row });
  });
  return getCase(id);
}

// ================================================================================================================
// Implants and OT consumables
// ================================================================================================================

function theatreStore(c: CaseRow): string {
  if (!c.theatre?.storeId) {
    throw unprocessable('THEATRE_NO_STORE', `${c.theatre?.name ?? 'The theatre'} has no OT store set.`);
  }
  return c.theatre.storeId;
}

/**
 * BR-12: an implant is scanned (or typed in and verified by a second person). It is taken out of the theatre's OT
 * store (its lot = the batch) and charged once: the implant id is the charge's source, and item + lot + serial is
 * unique, so the same implant can never be recorded (or charged) twice.
 */
export async function addImplant(id: string, input: In<typeof S.ImplantInput>, meta: Meta) {
  const pre = await loadCase(id);
  beforeSignOut(pre);
  const storeId = theatreStore(pre);
  const item = input.itemId
    ? (await itemsByIds([input.itemId])).get(input.itemId)
    : await itemByCode(input.scan ?? '');
  if (!item) {
    throw unprocessable('ITEM_NOT_FOUND', 'No item has this barcode / code.', [
      { path: input.itemId ? 'body.itemId' : 'body.scan', message: 'Not found' },
    ]);
  }
  const batch = await batchByNo(item.id, input.lot);
  if (!batch) {
    throw unprocessable('LOT_NOT_FOUND', `${item.name} has no lot ${input.lot} in stock.`, [
      { path: 'body.lot', message: 'Unknown lot' },
    ]);
  }
  let verifiedById: string | null = null;
  if (input.manual) {
    const w = await verifyWitness(input.witness!, 'ot.nursing');
    if (w.id === meta.actorId) {
      throw unprocessable('WITNESS_SAME_USER', 'Another person must verify a typed-in implant.', [
        { path: 'body.witness', message: 'Not yourself' },
      ]);
    }
    verifiedById = w.id;
  }
  const plan = await planOtUse({ storeId, itemId: item.id, qty: 1, batchId: batch.id }, 'body.lot');
  const patient = (await currentPatientBriefs([pre.patientId])).get(pre.patientId);
  try {
    await prisma.$transaction(async (tx) => {
      const c = await lockCase(tx, id);
      beforeSignOut(c);
      const implantId = newId();
      const row = await tx.otImplant.create({
        data: {
          id: implantId,
          caseId: id,
          patientId: c.patientId,
          itemId: item.id,
          batchId: batch.id,
          lot: batch.batchNo,
          serial: input.serial,
          udi: input.udi,
          gtin: input.gtin,
          manual: input.manual,
          verifiedById,
          storeId,
          consignment: plan.store.isConsignment,
          byId: meta.actorId,
        },
      });
      await takeOtUse(
        tx,
        plan,
        {
          refType: 'OT_IMPLANT',
          refId: implantId,
          patientId: c.patientId,
          admissionId: c.admissionId,
          patientName: patient?.fullName ?? null,
          note: `Implant ${c.caseNo}${input.serial ? ` SN ${input.serial}` : ''}`,
        },
        meta,
      );
      await audit(tx, { ...meta, action: 'implant', entity: 'ot_case', entityId: id, after: row });
    }, OT_TX);
  } catch (err) {
    if (isUnique(err)) {
      throw conflict(
        'IMPLANT_DUPLICATE',
        `${item.name} lot ${input.lot}${input.serial ? ` serial ${input.serial}` : ''} is already recorded.`,
      );
    }
    throw err;
  }
  return getCase(id);
}

export const STICKER_TYPES: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'application/pdf': 'pdf',
};
export const STICKER_MAX_BYTES = 5 * 1024 * 1024;

export async function uploadSticker(
  id: string,
  implantId: string,
  file: { data: Buffer; contentType: string },
  meta: Meta,
) {
  const ext = STICKER_TYPES[file.contentType];
  if (!ext) throw new AppError(415, 'FILE_TYPE_NOT_ALLOWED', 'Upload a JPEG, PNG or PDF.');
  if (!file.data.length) throw unprocessable('FILE_EMPTY', 'The file is empty.');
  const implant = await prisma.otImplant.findUnique({ where: { id: implantId } });
  if (!implant || implant.caseId !== id) throw notFound('IMPLANT_NOT_FOUND', 'Implant not found.');
  const key = `ot/${id}/${implantId}-${newId()}.${ext}`;
  await storage.put(key, file.data, file.contentType);
  await prisma.$transaction(async (tx) => {
    await tx.otImplant.update({ where: { id: implantId }, data: { stickerFileKey: key } });
    await audit(tx, {
      ...meta,
      action: 'implant_sticker',
      entity: 'ot_case',
      entityId: id,
      before: { stickerFileKey: implant.stickerFileKey },
      after: { implantId, stickerFileKey: key },
    });
  });
  return getCase(id);
}

export async function addConsumption(id: string, input: In<typeof S.ConsumptionInput>, meta: Meta) {
  const pre = await loadCase(id);
  inOtOrPacu(pre);
  const storeId = theatreStore(pre);
  const plan = await planOtUse({ storeId, itemId: input.itemId, qty: input.qty }, 'body.qty');
  const patient = (await currentPatientBriefs([pre.patientId])).get(pre.patientId);
  await prisma.$transaction(async (tx) => {
    const c = await lockCase(tx, id);
    inOtOrPacu(c);
    const useId = newId();
    const picks = plan.picks.map((p) => ({ batchId: p.batchId, batchNo: p.batchNo, qty: p.qty }));
    const row = await tx.otConsumption.create({
      data: {
        id: useId,
        caseId: id,
        storeId,
        itemId: plan.item.id,
        qty: input.qty,
        picks,
        note: input.note,
        byId: meta.actorId,
      },
    });
    await takeOtUse(
      tx,
      plan,
      {
        refType: 'OT_CONSUMPTION',
        refId: useId,
        patientId: c.patientId,
        admissionId: c.admissionId,
        patientName: patient?.fullName ?? null,
        note: input.note ?? `OT ${c.caseNo}`,
      },
      meta,
    );
    await audit(tx, { ...meta, action: 'consumption', entity: 'ot_case', entityId: id, after: row });
  }, OT_TX);
  return getCase(id);
}

// ================================================================================================================
// Recovery (PACU)
// ================================================================================================================

export async function addPacuEntry(id: string, input: In<typeof S.PacuInput>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const c = await lockCase(tx, id);
    if (c.status !== 'PACU') throw invalidState(`Case ${c.caseNo} is not in recovery.`);
    const row = await tx.otPacuEntry.create({
      data: {
        caseId: id,
        aldrete: input.aldrete,
        aldreteTotal: aldreteTotal(input.aldrete),
        pain: input.pain,
        ...(input.vitals ? { vitals: input.vitals } : {}),
        note: input.note,
        byId: meta.actorId,
      },
    });
    await audit(tx, { ...meta, action: 'pacu_score', entity: 'ot_case', entityId: id, after: row });
  });
  return getCase(id);
}

/** F10: out of recovery at Aldrete >= ot.pacuMinAldrete with pain controlled; ward bed back, or an ICU transfer. */
export async function dischargePacu(id: string, input: In<typeof S.PacuDischargeInput>, meta: Meta) {
  const [minAldrete, maxPain] = await Promise.all([
    getAppSetting('ot.pacuMinAldrete'),
    getAppSetting('ot.pacuMaxPain'),
  ]);
  const now = new Date();
  const c = await prisma.$transaction(async (tx) => {
    const c = await lockCase(tx, id);
    if (c.status !== 'PACU') throw invalidState(`Case ${c.caseNo} is not in recovery.`);
    const last = c.pacu[c.pacu.length - 1] ?? null;
    const problem = pacuProblem(last, minAldrete, maxPain);
    if (problem) throw gate('PACU_NOT_READY', `Not ready to leave recovery: ${problem}.`);
    await tx.otCase.update({
      where: { id },
      data: {
        status: 'DONE',
        pacuOutAt: now,
        pacuDestination: input.destination,
        handover: input.handover,
        pacuDischargedById: meta.actorId,
        ...bump,
      },
    });
    await familyUpdate(tx, c, input.destination, now);
    await audit(tx, {
      ...meta,
      action: 'pacu_discharge',
      entity: 'ot_case',
      entityId: id,
      after: { destination: input.destination, icuWardId: input.icuWardId ?? null, handover: input.handover },
    });
    return c;
  }, OT_TX);
  const warnings: string[] = [];
  if (c.inOtAt) await ipdStep(() => endAbsence(c.admissionId, meta), 'Ward bed not marked back', warnings);
  if (input.destination === 'ICU') {
    await ipdStep(
      () =>
        requestTransfer(
          c.admissionId,
          {
            type: 'STEP_UP',
            urgency: 'IMMEDIATE',
            reason: `From OT recovery (${c.caseNo})`,
            toWardId: input.icuWardId!,
          },
          meta,
        ),
      'ICU transfer not requested',
      warnings,
    );
  }
  return result(id, warnings);
}
