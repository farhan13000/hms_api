// OPD EMR (A09, spec M04): vitals, the consult note (draft → signed, then addenda), the prescription (draft → signed,
// with allergy / duplicate warnings) and each doctor's templates. One note and one prescription per OPD visit.
// Visit, doctor, patient, stock item and user data come only through those modules' services.
import type { z } from 'zod';
import { Prisma } from '../../generated/prisma/client.js';
import { audit } from '../../lib/audit.js';
import { conflict, forbidden, notFound, unprocessable, type FieldError } from '../../lib/errors.js';
import { next } from '../../lib/numbering.js';
import { prisma, type Tx } from '../../lib/prisma.js';
import { dbDateToString, stringToDbDate } from '../../lib/time.js';
import { doctorForEmr } from '../masters/service.js';
import { assertClinicallyActive } from '../hr/service.js';
import { getVisit, listVisits } from '../opd/service.js';
import { activeAlerts } from '../patient/service.js';
import { getAppSetting } from '../settings/service.js';
import { itemsByIds, listItems, type StockItemView } from '../stock/service.js';
import { userNames } from '../users/service.js';
import {
  allergyWarnings,
  bmi,
  courseUnits,
  duplicateWarnings,
  outOfRange,
  parseFrequency,
  type RxLineForCheck,
  type RxWarning,
} from './rules.js';
import * as S from './schemas.js';

type In<T extends z.ZodType> = z.output<T>;
export type Meta = { actorId: string; ip?: string | null; requestId?: string | null };
/** Who is asking: signing is for the visit's doctor (their user) or for holders of emr.sign.any. */
export type Actor = { id: string; canSignAny: boolean };

const iso = (d: Date) => d.toISOString();
const isoOrNull = (d: Date | null) => (d ? d.toISOString() : null);
const dec = (d: Prisma.Decimal | null) => (d === null ? null : d.toNumber());
const isUniqueViolation = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
const person = (names: Map<string, string>, id: string) => ({ id, name: names.get(id) ?? '' });

// ---- the visit --------------------------------------------------------------------------------------------------
type Visit = Awaited<ReturnType<typeof getVisit>>;

/** The visit (404 VISIT_NOT_FOUND); writes are refused on a no-show visit (409 VISIT_NOT_OPEN). */
async function visitFor(visitId: string, write = false): Promise<Visit> {
  const v = await getVisit(visitId);
  if (write && v.status === 'NO_SHOW') {
    throw conflict('VISIT_NOT_OPEN', 'This visit was marked as a no-show; nothing can be recorded on it.');
  }
  return v;
}

/** May this user sign the visit's note and prescription? The visit's doctor (linked user) or emr.sign.any. */
async function maySign(visit: Visit, actor: Actor): Promise<boolean> {
  if (actor.canSignAny) return true;
  const doctor = await doctorForEmr(visit.doctor.id);
  return !!doctor?.userId && doctor.userId === actor.id;
}
async function requireSigner(visit: Visit, actor: Actor) {
  if (!(await maySign(visit, actor))) {
    throw forbidden('NOT_VISITS_DOCTOR', "Only the visit's doctor can sign this.");
  }
}

// ================================================================================================================
// Vitals
// ================================================================================================================
type VitalsRow = Prisma.EmrVitalsGetPayload<object>;
const toVitals = (r: VitalsRow, names: Map<string, string>) => ({
  id: r.id,
  visitId: r.visitId,
  temperatureF: dec(r.temperatureF),
  pulse: r.pulse,
  bpSystolic: r.bpSystolic,
  bpDiastolic: r.bpDiastolic,
  respRate: r.respRate,
  spo2: r.spo2,
  weightKg: dec(r.weightKg),
  heightCm: dec(r.heightCm),
  bmi: dec(r.bmi),
  outOfRange: r.outOfRange,
  recordedBy: person(names, r.recordedById),
  at: iso(r.at),
});

export async function recordVitals(visitId: string, input: In<typeof S.RecordVitals>, meta: Meta) {
  const visit = await visitFor(visitId, true);
  const { confirmOutOfRange, ...values } = input;
  const unusual = outOfRange(values);
  if (unusual.length && !confirmOutOfRange) {
    throw unprocessable(
      'VITALS_OUT_OF_RANGE',
      'Some values are outside the usual range. Check them and confirm.',
      unusual.map((e) => ({ path: `body.${e.path}`, message: e.message })),
    );
  }
  const row = await prisma.$transaction(async (tx) => {
    const created = await tx.emrVitals.create({
      data: {
        visitId,
        patientId: visit.patient.id,
        ...values,
        bmi: bmi(values.weightKg, values.heightCm),
        outOfRange: unusual.length > 0,
        recordedById: meta.actorId,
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
  return toVitals(row, await userNames([row.recordedById]));
}

async function vitalsOf(visitId: string) {
  const rows = await prisma.emrVitals.findMany({ where: { visitId }, orderBy: { at: 'desc' } });
  const names = await userNames(rows.map((r) => r.recordedById));
  return rows.map((r) => toVitals(r, names));
}

// ================================================================================================================
// Consult note
// ================================================================================================================
const noteInclude = { addenda: { orderBy: { at: 'asc' } } } as const satisfies Prisma.EmrConsultNoteInclude;
type NoteRow = Prisma.EmrConsultNoteGetPayload<{ include: typeof noteInclude }>;

async function toNote(n: NoteRow) {
  const names = await userNames([
    n.updatedById,
    ...(n.signedById ? [n.signedById] : []),
    ...n.addenda.map((a) => a.authorId),
  ]);
  return {
    id: n.id,
    visitId: n.visitId,
    patientId: n.patientId,
    doctorId: n.doctorId,
    complaints: n.complaints,
    history: n.history,
    examination: n.examination,
    diagnosis: n.diagnosis,
    icd10Code: n.icd10Code,
    advice: n.advice,
    followUpDate: n.followUpDate ? dbDateToString(n.followUpDate) : null,
    status: n.status,
    signedAt: isoOrNull(n.signedAt),
    signedBy: n.signedById ? person(names, n.signedById) : null,
    updatedBy: person(names, n.updatedById),
    updatedAt: iso(n.updatedAt),
    addenda: n.addenda.map((a) => ({
      id: a.id,
      text: a.text,
      reason: a.reason,
      author: person(names, a.authorId),
      at: iso(a.at),
    })),
  };
}

/** Locks the visit's note row (if any) for the rest of the transaction, so sign and save cannot cross. */
async function lockNote(tx: Tx, visitId: string) {
  await tx.$queryRaw`SELECT id FROM emr_consult_notes WHERE visit_id = ${visitId}::uuid FOR UPDATE`;
  return tx.emrConsultNote.findUnique({ where: { visitId } });
}
const noteLocked = () =>
  conflict('NOTE_LOCKED', 'This note is signed and can no longer be changed. Add an addendum instead.');

/** Creates or replaces the draft note (autosave). */
export async function saveNote(visitId: string, input: In<typeof S.SaveNote>, meta: Meta) {
  const visit = await visitFor(visitId, true);
  const data = {
    ...input,
    followUpDate: input.followUpDate ? stringToDbDate(input.followUpDate) : null,
    updatedById: meta.actorId,
  };
  try {
    await prisma.$transaction(async (tx) => {
      const before = await lockNote(tx, visitId);
      if (before?.status === 'SIGNED') throw noteLocked();
      const after = before
        ? await tx.emrConsultNote.update({ where: { id: before.id }, data })
        : await tx.emrConsultNote.create({
            data: {
              ...data,
              visitId,
              patientId: visit.patient.id,
              doctorId: visit.doctor.id,
              createdById: meta.actorId,
            },
          });
      await audit(tx, {
        ...meta,
        action: before ? 'update' : 'create',
        entity: 'emr_consult_note',
        entityId: after.id,
        before: before ?? undefined,
        after,
      });
    });
  } catch (err) {
    // two first saves of the same visit at the same moment: one wins, the other is asked to try again
    if (isUniqueViolation(err))
      throw conflict('VERSION_CONFLICT', 'The note was saved elsewhere just now. Try again.');
    throw err;
  }
  return getNote(visitId);
}

async function getNote(visitId: string) {
  const row = await prisma.emrConsultNote.findUnique({ where: { visitId }, include: noteInclude });
  if (!row) throw notFound('NOTE_NOT_FOUND', 'No note has been written for this visit yet.');
  return toNote(row);
}

export async function signNote(visitId: string, actor: Actor, meta: Meta) {
  const visit = await visitFor(visitId, true);
  await requireSigner(visit, actor);
  await prisma.$transaction(async (tx) => {
    const before = await lockNote(tx, visitId);
    if (!before) throw notFound('NOTE_NOT_FOUND', 'Save the note before signing it.');
    if (before.status === 'SIGNED') throw noteLocked();
    const missing: FieldError[] = [];
    if (!before.complaints.trim()) missing.push({ path: 'complaints', message: 'Write the complaints' });
    if (!before.diagnosis.trim()) missing.push({ path: 'diagnosis', message: 'Write the diagnosis' });
    if (missing.length)
      throw unprocessable('NOTE_INCOMPLETE', 'Fill in the note before signing it.', missing);
    const after = await tx.emrConsultNote.update({
      where: { id: before.id },
      data: { status: 'SIGNED', signedAt: new Date(), signedById: actor.id, updatedById: actor.id },
    });
    await audit(tx, {
      ...meta,
      action: 'sign',
      entity: 'emr_consult_note',
      entityId: after.id,
      before,
      after,
    });
  });
  return getNote(visitId);
}

export async function addAddendum(
  visitId: string,
  input: In<typeof S.AddAddendum>,
  actor: Actor,
  meta: Meta,
) {
  const visit = await visitFor(visitId);
  await requireSigner(visit, actor);
  await prisma.$transaction(async (tx) => {
    const note = await lockNote(tx, visitId);
    if (!note) throw notFound('NOTE_NOT_FOUND', 'No note has been written for this visit yet.');
    if (note.status !== 'SIGNED') {
      throw conflict(
        'NOTE_NOT_SIGNED',
        'The note is still a draft: change the draft instead of adding an addendum.',
      );
    }
    const row = await tx.emrNoteAddendum.create({
      data: { noteId: note.id, text: input.text, reason: input.reason, authorId: actor.id },
    });
    await audit(tx, { ...meta, action: 'create', entity: 'emr_note_addendum', entityId: row.id, after: row });
  });
  return getNote(visitId);
}

// ================================================================================================================
// Prescription
// ================================================================================================================
const rxInclude = { items: { orderBy: { lineNo: 'asc' } } } as const satisfies Prisma.EmrPrescriptionInclude;
type RxRow = Prisma.EmrPrescriptionGetPayload<{ include: typeof rxInclude }>;

/** The allergy and duplicate warnings for these lines (spec CDS rules; A09 warns, it never blocks). */
async function warningsFor(patientId: string, lines: readonly RxLineForCheck[]): Promise<RxWarning[]> {
  if (!lines.length) return [];
  const [alerts, classes] = await Promise.all([activeAlerts(patientId), getAppSetting('emr.allergyClasses')]);
  return [
    ...allergyWarnings(
      lines,
      alerts.map((a) => a.text),
      classes,
    ),
    ...duplicateWarnings(lines),
  ];
}

async function toRx(r: RxRow) {
  const [items, names, warnings] = await Promise.all([
    itemsByIds(r.items.flatMap((i) => (i.stockItemId ? [i.stockItemId] : []))),
    userNames(r.signedById ? [r.signedById] : []),
    warningsFor(r.patientId, r.items),
  ]);
  return {
    id: r.id,
    visitId: r.visitId,
    patientId: r.patientId,
    doctorId: r.doctorId,
    rxNo: r.rxNo,
    status: r.status,
    signedAt: isoOrNull(r.signedAt),
    signedBy: r.signedById ? person(names, r.signedById) : null,
    updatedAt: iso(r.updatedAt),
    items: r.items.map((i) => {
      const f = parseFrequency(i.frequency);
      return {
        lineNo: i.lineNo,
        stockItemId: i.stockItemId,
        drugName: i.drugName,
        genericName: i.genericName,
        schedule: i.stockItemId ? (items.get(i.stockItemId)?.schedule ?? null) : null,
        dose: i.dose,
        frequency: i.frequency,
        perDay: f?.perDay ?? null,
        courseUnits: f ? courseUnits(f, i.durationDays) : null,
        timing: i.timing,
        durationDays: i.durationDays,
        route: i.route,
        instructionsEn: i.instructionsEn,
        instructionsHi: i.instructionsHi,
      };
    }),
    warnings,
  };
}

async function lockRx(tx: Tx, visitId: string) {
  await tx.$queryRaw`SELECT id FROM emr_prescriptions WHERE visit_id = ${visitId}::uuid FOR UPDATE`;
  return tx.emrPrescription.findUnique({ where: { visitId }, include: rxInclude });
}
const rxLocked = () => conflict('RX_LOCKED', 'This prescription is signed and can no longer be changed.');

/**
 * The lines as stored: a drug from the item master prints as the item's name with its generic; a free-text line
 * prints the generic the doctor typed. 422 STOCK_ITEM_NOT_FOUND for an unknown or inactive item.
 */
async function rxLines(items: In<typeof S.SavePrescription>['items'], errorPath = 'body.items') {
  const master = await itemsByIds(items.flatMap((i) => (i.stockItemId ? [i.stockItemId] : [])));
  const errors: FieldError[] = [];
  const lines = items.map((input, k) => {
    const { stockItemId, genericName, ...rest } = input;
    const item: StockItemView | undefined = stockItemId ? master.get(stockItemId) : undefined;
    if (stockItemId && !item?.isActive) {
      errors.push({ path: `${errorPath}.${k}.stockItemId`, message: 'This drug is not in the item master' });
    }
    return {
      ...rest,
      lineNo: k + 1,
      stockItemId,
      drugName: item ? item.name : (genericName ?? ''),
      genericName: genericName ?? item?.genericName ?? null,
    };
  });
  if (errors.length)
    throw unprocessable('STOCK_ITEM_NOT_FOUND', 'Some drugs are not in the item master.', errors);
  return lines;
}

/** Creates or replaces the draft prescription (its lines are replaced as a whole). */
export async function savePrescription(visitId: string, input: In<typeof S.SavePrescription>, meta: Meta) {
  const visit = await visitFor(visitId, true);
  const lines = await rxLines(input.items);
  try {
    await prisma.$transaction(async (tx) => {
      const before = await lockRx(tx, visitId);
      if (before?.status === 'SIGNED') throw rxLocked();
      const rx = before
        ? await tx.emrPrescription.update({ where: { id: before.id }, data: { updatedById: meta.actorId } })
        : await tx.emrPrescription.create({
            data: {
              visitId,
              patientId: visit.patient.id,
              doctorId: visit.doctor.id,
              createdById: meta.actorId,
              updatedById: meta.actorId,
            },
          });
      // a draft's lines are replaced; once signed, a trigger refuses any change to them
      if (before) await tx.emrPrescriptionItem.deleteMany({ where: { prescriptionId: rx.id } });
      if (lines.length) {
        await tx.emrPrescriptionItem.createMany({
          data: lines.map((l) => ({ ...l, prescriptionId: rx.id })),
        });
      }
      await audit(tx, {
        ...meta,
        action: before ? 'update' : 'create',
        entity: 'emr_prescription',
        entityId: rx.id,
        before: before ?? undefined,
        after: { ...rx, items: lines },
      });
    });
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw conflict('VERSION_CONFLICT', 'The prescription was saved elsewhere just now. Try again.');
    }
    throw err;
  }
  return getRxOfVisit(visitId);
}

async function getRxOfVisit(visitId: string) {
  const row = await prisma.emrPrescription.findUnique({ where: { visitId }, include: rxInclude });
  if (!row) throw notFound('RX_NOT_FOUND', 'No prescription has been written for this visit yet.');
  return toRx(row);
}

/** Signs the prescription and gives it the Rx number (lib/numbering, series PRESCRIPTION). Warnings stay warnings. */
export async function signPrescription(visitId: string, actor: Actor, meta: Meta) {
  const visit = await visitFor(visitId, true);
  await requireSigner(visit, actor);
  // HR (A23, M10 BR-03): a doctor whose registration has lapsed / who is suspended cannot sign a prescription
  await assertClinicallyActive({ userId: actor.id });
  const signed = await prisma.$transaction(async (tx) => {
    const before = await lockRx(tx, visitId);
    if (!before) throw notFound('RX_NOT_FOUND', 'Save the prescription before signing it.');
    if (before.status === 'SIGNED') throw rxLocked();
    if (!before.items.length) throw unprocessable('RX_EMPTY', 'Add at least one medicine before signing.');
    // the warnings shown at signing go into the audit row: signing with a warning is the doctor's informed decision
    const warnings = await warningsFor(before.patientId, before.items);
    const rxNo = await next(tx, 'PRESCRIPTION');
    const after = await tx.emrPrescription.update({
      where: { id: before.id },
      data: { status: 'SIGNED', rxNo, signedAt: new Date(), signedById: actor.id, updatedById: actor.id },
      include: rxInclude,
    });
    await audit(tx, {
      ...meta,
      action: 'sign',
      entity: 'emr_prescription',
      entityId: after.id,
      before: { status: before.status },
      after: { status: after.status, rxNo, warnings },
    });
    return after;
  });
  return toRx(signed);
}

/** A prescription by id (the PDF), with the visit for the header. */
export async function prescriptionForPrint(id: string) {
  const row = await prisma.emrPrescription.findUnique({ where: { id }, include: rxInclude });
  if (!row) throw notFound('RX_NOT_FOUND', 'Prescription not found.');
  if (row.status !== 'SIGNED') throw conflict('RX_NOT_SIGNED', 'Sign the prescription before printing it.');
  const [rx, visit, note, vitals, doctor] = await Promise.all([
    toRx(row),
    getVisit(row.visitId),
    prisma.emrConsultNote.findUnique({ where: { visitId: row.visitId } }),
    prisma.emrVitals.findFirst({
      where: { visitId: row.visitId, weightKg: { not: null } },
      orderBy: { at: 'desc' },
    }),
    doctorForEmr(row.doctorId),
  ]);
  return {
    rx,
    visit,
    doctor,
    weightKg: vitals ? dec(vitals.weightKg) : null,
    diagnosis: note?.diagnosis ?? '',
    advice: note?.advice ?? '',
    followUpDate: note?.followUpDate ? dbDateToString(note.followUpDate) : null,
  };
}

/** Active drugs for the prescription grid's search (only what a prescription needs: no stock, no prices). */
export async function searchDrugs(q: In<typeof S.DrugQuery>) {
  const { items } = await listItems({ search: q.search, active: 'true', page: 1, pageSize: q.limit });
  return {
    items: items.map((i) => ({
      id: i.id,
      code: i.code,
      name: i.name,
      genericName: i.genericName,
      form: i.form,
      strength: i.strength,
      schedule: i.schedule,
    })),
  };
}

// ================================================================================================================
// Summary and history
// ================================================================================================================
export async function visitSummary(visitId: string, actor: Actor) {
  const visit = await visitFor(visitId);
  const [alerts, vitals, noteRow, rxRow, canSign] = await Promise.all([
    activeAlerts(visit.patient.id),
    vitalsOf(visitId),
    prisma.emrConsultNote.findUnique({ where: { visitId }, include: noteInclude }),
    prisma.emrPrescription.findUnique({ where: { visitId }, include: rxInclude }),
    maySign(visit, actor),
  ]);
  return {
    visit: {
      id: visit.id,
      visitDate: visit.visitDate,
      token: visit.token,
      status: visit.status,
      patient: visit.patient,
      doctor: visit.doctor,
    },
    alerts: alerts.map((a) => ({ id: a.id, text: a.text, severity: a.severity })),
    vitals,
    note: noteRow ? await toNote(noteRow) : null,
    prescription: rxRow ? await toRx(rxRow) : null,
    canSign,
  };
}

/** Past OPD visits of a patient, newest first, with the note's diagnosis and the prescription lines. */
export async function patientHistory(patientId: string, q: In<typeof S.HistoryQuery>) {
  const { items: visits } = await listVisits({ patientId, limit: q.limit });
  const ids = visits.map((v) => v.id);
  const [notes, rxs] = await Promise.all([
    prisma.emrConsultNote.findMany({ where: { visitId: { in: ids } } }),
    prisma.emrPrescription.findMany({ where: { visitId: { in: ids } }, include: rxInclude }),
  ]);
  const noteOf = new Map(notes.map((n) => [n.visitId, n]));
  const rxOf = new Map(rxs.map((r) => [r.visitId, r]));
  return {
    items: visits.map((v) => {
      const n = noteOf.get(v.id);
      const r = rxOf.get(v.id);
      return {
        visit: { id: v.id, visitDate: v.visitDate, token: v.token, status: v.status, doctor: v.doctor },
        note: n
          ? {
              status: n.status,
              complaints: n.complaints,
              diagnosis: n.diagnosis,
              icd10Code: n.icd10Code,
              followUpDate: n.followUpDate ? dbDateToString(n.followUpDate) : null,
            }
          : null,
        prescription: r
          ? {
              id: r.id,
              rxNo: r.rxNo,
              status: r.status,
              items: r.items.map((i) => ({
                drugName: i.drugName,
                dose: i.dose,
                frequency: i.frequency,
                durationDays: i.durationDays,
              })),
            }
          : null,
      };
    }),
  };
}

// ================================================================================================================
// Templates (each doctor's own favourites)
// ================================================================================================================
type TemplateRow = Prisma.EmrTemplateGetPayload<object>;
const toTemplate = (t: TemplateRow) => ({
  id: t.id,
  type: t.type,
  name: t.name,
  content: t.content as In<typeof S.Template>['content'],
  isActive: t.isActive,
  createdAt: iso(t.createdAt),
  updatedAt: iso(t.updatedAt),
});
const nameTaken = () => conflict('TEMPLATE_NAME_TAKEN', 'You already have a template with this name.');

export async function listTemplates(ownerId: string, q: In<typeof S.TemplateListQuery>) {
  const rows = await prisma.emrTemplate.findMany({
    where: { ownerId, isActive: true, ...(q.type ? { type: q.type } : {}) },
    orderBy: [{ type: 'asc' }, { name: 'asc' }],
  });
  return { items: rows.map(toTemplate) };
}

/** An RX_SET's lines must still be valid drugs; content is stored as checked (frequency in 1-0-1 form). */
async function checkContent(type: 'NOTE' | 'RX_SET', content: unknown) {
  const schema = type === 'NOTE' ? S.NoteContent : S.RxSetContent;
  const parsed = schema.safeParse(content);
  if (!parsed.success) {
    throw unprocessable(
      'VALIDATION_FAILED',
      'Some fields are missing or invalid.',
      parsed.error.issues.map((i) => ({
        path: ['body', 'content', ...i.path].join('.'),
        message: i.message,
      })),
    );
  }
  if (type === 'RX_SET') {
    await rxLines((parsed.data as In<typeof S.RxSetContent>).items, 'body.content.items');
  }
  return parsed.data as Prisma.InputJsonValue;
}

export async function createTemplate(input: In<typeof S.CreateTemplate>, meta: Meta) {
  const content = await checkContent(input.type, input.content);
  try {
    const row = await prisma.$transaction(async (tx) => {
      const created = await tx.emrTemplate.create({
        data: { ownerId: meta.actorId, type: input.type, name: input.name, content },
      });
      await audit(tx, {
        ...meta,
        action: 'create',
        entity: 'emr_template',
        entityId: created.id,
        after: created,
      });
      return created;
    });
    return toTemplate(row);
  } catch (err) {
    if (isUniqueViolation(err)) throw nameTaken();
    throw err;
  }
}

export async function updateTemplate(id: string, input: In<typeof S.UpdateTemplate>, meta: Meta) {
  const before = await prisma.emrTemplate.findUnique({ where: { id } });
  if (!before || before.ownerId !== meta.actorId) throw notFound('TEMPLATE_NOT_FOUND', 'Template not found.');
  const content = input.content === undefined ? undefined : await checkContent(before.type, input.content);
  try {
    const row = await prisma.$transaction(async (tx) => {
      const after = await tx.emrTemplate.update({
        where: { id },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(content !== undefined ? { content } : {}),
          ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
        },
      });
      await audit(tx, { ...meta, action: 'update', entity: 'emr_template', entityId: id, before, after });
      return after;
    });
    return toTemplate(row);
  } catch (err) {
    if (isUniqueViolation(err)) throw nameTaken();
    throw err;
  }
}
