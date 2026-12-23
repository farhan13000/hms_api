import type { z } from 'zod';
import type { Prisma } from '../../generated/prisma/client.js';
import { audit } from '../../lib/audit.js';
import { AppError, notFound, unprocessable, type FieldError } from '../../lib/errors.js';
import { send as notify } from '../../lib/notify.js';
import { next as nextNumber } from '../../lib/numbering.js';
import { prisma, type Tx } from '../../lib/prisma.js';
import { POSSIBLE_MATCH, scoreCandidate, STRONG_MATCH } from './duplicates.js';
import {
  ageFromDob,
  dateToDob,
  dobToDate,
  estimatedDob,
  fullName,
  hasValidCheckDigit,
  maskMobile,
  MAX_AGE_YEARS,
  normaliseMobile,
  searchName,
  todayIST,
  UHID_PATTERN,
  withCheckDigit,
} from './rules.js';
import type * as S from './schemas.js';

type In<T extends z.ZodType> = z.output<T>;
/** Who made a change, for the audit row. */
export type Meta = { actorId: string; ip?: string | null; requestId?: string | null };

const ENTITY = 'patient_patient';
const include = {
  alerts: { where: { isActive: true }, orderBy: { createdAt: 'asc' } },
  mergedInto: { select: { id: true, uhid: true } },
} satisfies Prisma.PatientPatientInclude;
type Row = Prisma.PatientPatientGetPayload<{ include: typeof include }>;
type AlertRow = Prisma.PatientAlertGetPayload<object>;

const iso = (d: Date) => d.toISOString();
/** Drops keys whose value is undefined (not sent), so they never overwrite a value or count as a change. */
const sent = <T extends object>(o: T): T =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
/** A copy of `o` without `keys`. */
function without<T extends object, K extends keyof T>(o: T, keys: readonly K[]): Omit<T, K> {
  const copy = { ...o };
  for (const k of keys) delete copy[k];
  return copy;
}
const patientNotFound = () => notFound('PATIENT_NOT_FOUND', 'Patient not found.');
const merged = (row: { mergedInto: { id: string; uhid: string } | null }) =>
  new AppError(409, 'PATIENT_MERGED', 'This record was merged into another patient.', undefined, {
    survivor: row.mergedInto,
  });
const versionConflict = () =>
  new AppError(409, 'VERSION_CONFLICT', 'Someone else saved this patient first. Reload and try again.');

// ---- responses --------------------------------------------------------------------------------------------------
const toAlert = (a: AlertRow) => ({
  id: a.id,
  text: a.text,
  severity: a.severity,
  isActive: a.isActive,
  createdAt: iso(a.createdAt),
});

function toPatient(p: Row) {
  const dob = dateToDob(p.dateOfBirth);
  return {
    id: p.id,
    uhid: p.uhid,
    status: p.status,
    mergedInto: p.mergedInto,
    title: p.title,
    firstName: p.firstName,
    middleName: p.middleName,
    lastName: p.lastName,
    fullName: fullName(p),
    gender: p.gender,
    dateOfBirth: dob,
    dobEstimated: p.dobEstimated,
    ageYears: ageFromDob(dob),
    relativeName: p.relativeName,
    relativeType: p.relativeType,
    mobile: p.mobile,
    altMobile: p.altMobile,
    email: p.email,
    addressLine: p.addressLine,
    city: p.city,
    district: p.district,
    state: p.state,
    pincode: p.pincode,
    bloodGroup: p.bloodGroup,
    maritalStatus: p.maritalStatus,
    category: p.category,
    defaultPayer: p.defaultPayer,
    guardianName: p.guardianName,
    guardianRelation: p.guardianRelation,
    guardianMobile: p.guardianMobile,
    emergencyContactName: p.emergencyContactName,
    emergencyContactRelation: p.emergencyContactRelation,
    emergencyContactMobile: p.emergencyContactMobile,
    abhaNumber: p.abhaNumber,
    isMlc: p.isMlc,
    isUnknown: p.isUnknown,
    photoFileKey: p.photoFileKey,
    profileComplete: p.profileComplete,
    registrationSource: p.registrationSource,
    alerts: p.alerts.map(toAlert),
    version: p.version,
    createdAt: iso(p.createdAt),
    updatedAt: iso(p.updatedAt),
  };
}

type SummaryRow = Pick<
  Row,
  | 'id'
  | 'uhid'
  | 'status'
  | 'mergedInto'
  | 'firstName'
  | 'middleName'
  | 'lastName'
  | 'relativeName'
  | 'relativeType'
  | 'gender'
  | 'dateOfBirth'
  | 'dobEstimated'
  | 'mobile'
  | 'profileComplete'
>;
const summarySelect = {
  id: true,
  uhid: true,
  status: true,
  mergedInto: { select: { id: true, uhid: true } },
  firstName: true,
  middleName: true,
  lastName: true,
  relativeName: true,
  relativeType: true,
  gender: true,
  dateOfBirth: true,
  dobEstimated: true,
  mobile: true,
  profileComplete: true,
} satisfies Prisma.PatientPatientSelect;

const toSummary = (p: SummaryRow) => ({
  id: p.id,
  uhid: p.uhid,
  status: p.status,
  mergedInto: p.mergedInto,
  fullName: fullName(p),
  relativeName: p.relativeName,
  relativeType: p.relativeType,
  gender: p.gender,
  ageYears: ageFromDob(dateToDob(p.dateOfBirth)),
  dobEstimated: p.dobEstimated,
  mobileMasked: maskMobile(p.mobile),
  profileComplete: p.profileComplete,
});

// ---- rules on the whole record ----------------------------------------------------------------------------------

/** DOB as stored: the given date, or 1 July of the estimated year when only an age was given. */
function resolveDob(input: { dateOfBirth?: string; ageYears?: number }) {
  if (input.dateOfBirth !== undefined) return { dob: input.dateOfBirth, dobEstimated: false };
  if (input.ageYears !== undefined) return { dob: estimatedDob(input.ageYears), dobEstimated: true };
  return null;
}

type State = {
  dob: string;
  guardianName?: string | null;
  guardianRelation?: string | null;
  guardianMobile?: string | null;
  addressLine?: string | null;
  city?: string | null;
  state?: string | null;
  pincode?: string | null;
};

/** The address a FULL registration needs; a profile is complete once these are filled. */
const ADDRESS_FIELDS = ['addressLine', 'city', 'state', 'pincode'] as const;
const hasAddress = (s: State) => ADDRESS_FIELDS.every((f) => !!s[f]);

/** Rules across fields, checked on the record as it will be saved (create and edit). */
function checkRecord(s: State, opts: { requireAddress: boolean }) {
  const errors: FieldError[] = [];
  if (s.dob > todayIST()) errors.push({ path: 'body.dateOfBirth', message: 'Cannot be in the future' });
  const age = ageFromDob(s.dob);
  if (age > MAX_AGE_YEARS)
    errors.push({ path: 'body.dateOfBirth', message: `Age must be ${MAX_AGE_YEARS} or less` });
  // Spec BR-06: under 18 a guardian (name, relation, mobile) is required.
  if (age < 18) {
    for (const f of ['guardianName', 'guardianRelation', 'guardianMobile'] as const) {
      if (!s[f]) errors.push({ path: `body.${f}`, message: 'Required for a patient under 18' });
    }
  }
  if (opts.requireAddress) {
    for (const f of ADDRESS_FIELDS) {
      if (!s[f]) errors.push({ path: `body.${f}`, message: 'Required for a full registration' });
    }
  }
  if (errors.length) throw unprocessable('VALIDATION_FAILED', 'Some fields are missing or invalid.', errors);
}

// ---- duplicates -------------------------------------------------------------------------------------------------
type CandidateRow = {
  id: string;
  dob: string;
  dob_estimated: boolean;
  gender: string;
  mobile: string;
  pincode: string | null;
  name_sim: number;
  rel_sim: number | null;
};

type MatchQuery = {
  firstName: string;
  middleName?: string | null;
  lastName?: string | null;
  relativeName?: string | null;
  gender: string;
  dob: string;
  dobEstimated: boolean;
  mobile: string;
  pincode?: string | null;
  excludeId?: string;
};

/**
 * Scored possible duplicates (60+), best first. Candidates are patients (not merged) whose name is a trigram match
 * or who share the mobile; anyone else scores at most 55 (DOB 20 + relative 15 + gender 10 + pincode 10) and
 * would never show.
 */
async function findDuplicates(db: Tx, q: MatchQuery) {
  const name = searchName(q);
  const relative = q.relativeName ? q.relativeName.toLowerCase() : null;
  const rows = await db.$queryRaw<CandidateRow[]>`
    SELECT p.id::text AS id, p.date_of_birth::text AS dob, p.dob_estimated, p.gender::text AS gender, p.mobile,
           p.pincode, similarity(p.search_name, ${name})::float8 AS name_sim,
           CASE WHEN p.relative_name IS NULL OR ${relative}::text IS NULL THEN NULL
                ELSE similarity(lower(p.relative_name), ${relative}::text)::float8 END AS rel_sim
    FROM patient_patients p
    WHERE p.status <> 'MERGED'
      AND (${q.excludeId ?? null}::uuid IS NULL OR p.id <> ${q.excludeId ?? null}::uuid)
      AND (p.search_name % ${name} OR p.mobile = ${q.mobile})
    ORDER BY name_sim DESC
    LIMIT 20`;
  const scored = rows
    .map((r) => ({
      id: r.id,
      ...scoreCandidate(q, {
        gender: r.gender,
        dob: r.dob,
        dobEstimated: r.dob_estimated,
        mobile: r.mobile,
        pincode: r.pincode,
        nameSimilarity: r.name_sim,
        relativeSimilarity: r.rel_sim,
      }),
    }))
    .filter((c) => c.score >= POSSIBLE_MATCH)
    .sort((a, b) => b.score - a.score)
    .slice(0, 10);
  if (scored.length === 0) return [];
  const patients = await db.patientPatient.findMany({
    where: { id: { in: scored.map((c) => c.id) } },
    select: summarySelect,
  });
  const byId = new Map(patients.map((p) => [p.id, toSummary(p)]));
  return scored.flatMap((c) => {
    const patient = byId.get(c.id);
    return patient ? [{ patient, score: c.score, matched: c.matched }] : [];
  });
}

export async function checkDuplicates(input: In<typeof S.DuplicateCheck>) {
  const { dob, dobEstimated } = resolveDob(input)!;
  const candidates = await findDuplicates(prisma, {
    ...input,
    dob,
    dobEstimated,
    excludeId: input.excludePatientId,
  });
  return { candidates };
}

// ---- create -----------------------------------------------------------------------------------------------------

/**
 * Registers a patient. In one transaction: lock on the mobile (two counters registering the same family at the
 * same moment take turns, so the second sees the first), duplicate check, UHID from the gapless series, the row and
 * its audit row. A strong match (85+) refuses with 409 DUPLICATE_SUSPECTED unless duplicateOverride.reason is
 * given; the reason and the matches go into the audit row. Any failure rolls back, so no UHID is used up.
 */
export async function createPatient(input: In<typeof S.CreatePatient>, meta: Meta) {
  const { mode, duplicateOverride } = input;
  const fields = sent(without(input, ['mode', 'duplicateOverride', 'dateOfBirth', 'ageYears']));
  const { dob, dobEstimated } = resolveDob(input)!;
  checkRecord({ ...fields, dob }, { requireAddress: mode === 'FULL' });

  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM (SELECT pg_advisory_xact_lock(hashtext(${`patient.mobile:${input.mobile}`}))) l`;
    const strong = (await findDuplicates(tx, { ...fields, dob, dobEstimated })).filter(
      (c) => c.score >= STRONG_MATCH,
    );
    if (strong.length && !duplicateOverride) {
      throw new AppError(
        409,
        'DUPLICATE_SUSPECTED',
        'This patient seems to be registered already. Open the existing record, or give a reason to register a new one.',
        undefined,
        {
          candidates: strong.map((c) => ({
            patientId: c.patient.id,
            uhid: c.patient.uhid,
            fullName: c.patient.fullName,
            score: c.score,
            matched: c.matched,
          })),
        },
      );
    }
    const uhid = withCheckDigit(await nextNumber(tx, 'UHID'));
    const row = await tx.patientPatient.create({
      data: {
        ...fields,
        uhid,
        dateOfBirth: dobToDate(dob),
        dobEstimated,
        searchName: searchName(fields),
        profileComplete: hasAddress({ ...fields, dob }),
        registeredById: meta.actorId,
      },
      include,
    });
    const patient = toPatient(row);
    await audit(tx, {
      ...meta,
      action: 'create',
      entity: ENTITY,
      entityId: row.id,
      after: {
        ...patient,
        ...(duplicateOverride
          ? {
              duplicateOverride: {
                reason: duplicateOverride.reason,
                candidates: strong.map((c) => ({ uhid: c.patient.uhid, score: c.score })),
              },
            }
          : {}),
      },
    });
    return patient;
  });
}

// ---- read -------------------------------------------------------------------------------------------------------
export async function getPatient(id: string) {
  const row = await prisma.patientPatient.findUnique({ where: { id }, include });
  if (!row) throw patientNotFound();
  if (row.status === 'MERGED') throw merged(row);
  return toPatient(row);
}

/**
 * One search box (spec W1): a mobile finds the whole family on it; a UHID (with or without its check digit) or a
 * 14-digit ABHA number finds that record (a merged UHID too, so the screen can redirect to the survivor); anything
 * else is a name: part of it (contains) or a misspelling (trigram word similarity), best match first. Top 20;
 * merged records only for an exact UHID.
 */
export async function searchPatients(q: string) {
  const text = q.trim();
  const upper = text.toUpperCase();
  const digits = text.replace(/[\s+-]/g, '');
  let rows: SummaryRow[];

  if (/^[\d\s+-]+$/.test(text) && normaliseMobile(text)) {
    rows = await prisma.patientPatient.findMany({
      where: { mobile: normaliseMobile(text)!, status: { not: 'MERGED' } },
      orderBy: { createdAt: 'asc' },
      take: 20,
      select: summarySelect,
    });
  } else if (/^\d{14}$/.test(digits) && /^[\d\s-]+$/.test(text)) {
    rows = await prisma.patientPatient.findMany({
      where: { abhaNumber: digits },
      take: 20,
      select: summarySelect,
    });
  } else if (UHID_PATTERN.test(upper)) {
    // With a check digit it must be right; without one, the number alone finds the record.
    const where: Prisma.PatientPatientWhereInput = /-\d$/.test(upper)
      ? hasValidCheckDigit(upper)
        ? { uhid: upper }
        : { id: { in: [] } }
      : { uhid: { startsWith: `${upper}-` } };
    rows = await prisma.patientPatient.findMany({ where, take: 20, select: summarySelect });
  } else {
    const like = `%${text.toLowerCase().replace(/[\\%_]/g, '\\$&')}%`;
    const needle = text.toLowerCase();
    const ids = await prisma.$transaction(async (tx) => {
      // word similarity 0.4 instead of pg_trgm's default 0.6: catches "Suneeta" for "Sunita" (only this query)
      await tx.$executeRaw`SET LOCAL pg_trgm.word_similarity_threshold = 0.4`;
      return tx.$queryRaw<{ id: string }[]>`
        SELECT id::text AS id FROM patient_patients
        WHERE status <> 'MERGED' AND (search_name LIKE ${like} OR ${needle} <% search_name)
        ORDER BY word_similarity(${needle}, search_name) DESC, created_at DESC
        LIMIT 20`;
    });
    const found = await prisma.patientPatient.findMany({
      where: { id: { in: ids.map((r) => r.id) } },
      select: summarySelect,
    });
    const order = new Map(ids.map((r, i) => [r.id, i]));
    rows = found.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
  }
  return { items: rows.map(toSummary) };
}

// ---- edit -------------------------------------------------------------------------------------------------------
const SENSITIVE = ['firstName', 'middleName', 'lastName', 'gender'] as const;

/**
 * Edits a patient. The client sends the version it read (409 VERSION_CONFLICT if someone saved in between).
 * Name, gender and date of birth are sensitive (spec BR-04): they need patient.edit_sensitive and a reason
 * (422 SENSITIVE_FIELD otherwise). Replacing an estimated DOB with the real one is a normal edit (spec edge case).
 * A new mobile gets a message on the old and the new number (spec BR-17).
 */
export async function updatePatient(
  id: string,
  input: In<typeof S.UpdatePatient>,
  meta: Meta,
  opts: { canEditSensitive: boolean },
) {
  const { version, reason } = input;
  const fields = sent(without(input, ['version', 'reason', 'dateOfBirth', 'ageYears']));
  return prisma.$transaction(async (tx) => {
    const before = await tx.patientPatient.findUnique({ where: { id }, include });
    if (!before) throw patientNotFound();
    if (before.status === 'MERGED') throw merged(before);
    if (before.version !== version) throw versionConflict();

    const newDob = resolveDob(input);
    const oldDob = dateToDob(before.dateOfBirth);
    const dobChanged = !!newDob && (newDob.dob !== oldDob || newDob.dobEstimated !== before.dobEstimated);
    const sensitive: string[] = SENSITIVE.filter((f) => f in fields && (fields[f] ?? null) !== before[f]);
    if (dobChanged && !(before.dobEstimated && newDob && !newDob.dobEstimated)) sensitive.push('dateOfBirth');
    if (sensitive.length) {
      if (!opts.canEditSensitive) {
        throw unprocessable(
          'SENSITIVE_FIELD',
          'Name, gender and date of birth can only be changed by an authorised user, with a reason.',
          sensitive.map((f) => ({ path: `body.${f}`, message: 'Needs a change request' })),
        );
      }
      if (!reason) {
        throw unprocessable('VALIDATION_FAILED', 'Some fields are missing or invalid.', [
          { path: 'body.reason', message: 'Say why name, gender or date of birth changes' },
        ]);
      }
    }

    const next = { ...before, ...fields };
    const dob = newDob?.dob ?? oldDob;
    checkRecord({ ...next, dob }, { requireAddress: false });

    const { count } = await tx.patientPatient.updateMany({
      where: { id, version },
      data: {
        ...fields,
        ...(newDob ? { dateOfBirth: dobToDate(newDob.dob), dobEstimated: newDob.dobEstimated } : {}),
        searchName: searchName(next),
        profileComplete: hasAddress({ ...next, dob }),
        version: { increment: 1 },
      },
    });
    if (count === 0) throw versionConflict();
    const after = await tx.patientPatient.findUniqueOrThrow({ where: { id }, include });

    if (fields.mobile && fields.mobile !== before.mobile) {
      for (const to of [before.mobile, fields.mobile]) {
        await notify(
          { channel: 'sms', to, template: 'patient.mobile_changed', data: { uhid: before.uhid } },
          tx,
        );
      }
    }
    await audit(tx, {
      ...meta,
      action: 'update',
      entity: ENTITY,
      entityId: id,
      before: toPatient(before),
      after: { ...toPatient(after), ...(sensitive.length ? { reason, sensitiveFields: sensitive } : {}) },
    });
    return toPatient(after);
  });
}

// ---- merge ------------------------------------------------------------------------------------------------------

/**
 * Merges two records of the same person (spec F5, simplified: the approval queue and unmerge come later). The
 * survivor keeps its UHID and details; the other record becomes MERGED and points at it, records already merged into
 * it are re-pointed, and its alerts move to the survivor. The default survivor is the older UHID (spec BR-10: the
 * patient already carries that card). A snapshot of the merged record is kept for a later unmerge.
 */
export async function mergePatients(id: string, input: In<typeof S.MergePatients>, meta: Meta) {
  if (input.otherPatientId === id) {
    throw unprocessable('MERGE_SAME_PATIENT', 'Choose two different patients to merge.', [
      { path: 'body.otherPatientId', message: 'Must be another patient' },
    ]);
  }
  if (input.survivorId && input.survivorId !== id && input.survivorId !== input.otherPatientId) {
    throw unprocessable('VALIDATION_FAILED', 'Some fields are missing or invalid.', [
      { path: 'body.survivorId', message: 'Must be one of the two patients' },
    ]);
  }
  return prisma.$transaction(async (tx) => {
    // Lock both rows (in id order, so two opposite merges cannot deadlock).
    await tx.$queryRaw`
      SELECT id FROM patient_patients WHERE id IN (${id}::uuid, ${input.otherPatientId}::uuid) ORDER BY id FOR UPDATE`;
    const [a, b] = await Promise.all([
      tx.patientPatient.findUnique({ where: { id }, include }),
      tx.patientPatient.findUnique({ where: { id: input.otherPatientId }, include }),
    ]);
    if (!a || !b) throw patientNotFound();
    for (const p of [a, b]) if (p.status === 'MERGED') throw merged(p);

    const olderFirst = a.createdAt.getTime() <= b.createdAt.getTime() ? [a, b] : [b, a];
    const survivor = input.survivorId ? (input.survivorId === a.id ? a : b) : olderFirst[0]!;
    const loser = survivor.id === a.id ? b : a;

    await tx.patientPatient.update({
      where: { id: loser.id },
      data: { status: 'MERGED', mergedIntoId: survivor.id, version: { increment: 1 } },
    });
    await tx.patientPatient.updateMany({
      where: { mergedIntoId: loser.id },
      data: { mergedIntoId: survivor.id },
    });
    await tx.patientAlert.updateMany({ where: { patientId: loser.id }, data: { patientId: survivor.id } });
    await tx.patientMerge.create({
      data: {
        survivorId: survivor.id,
        mergedId: loser.id,
        reason: input.reason,
        snapshotBefore: toPatient(loser),
        mergedById: meta.actorId,
      },
    });
    const kept = await tx.patientPatient.findUniqueOrThrow({ where: { id: survivor.id }, include });
    await audit(tx, {
      ...meta,
      action: 'merge',
      entity: ENTITY,
      entityId: loser.id,
      before: toPatient(loser),
      after: { status: 'MERGED', mergedInto: { id: kept.id, uhid: kept.uhid }, reason: input.reason },
    });
    return { survivor: toPatient(kept), merged: { id: loser.id, uhid: loser.uhid } };
  });
}

// ---- alerts -----------------------------------------------------------------------------------------------------
async function livePatient(tx: Tx, id: string) {
  const row = await tx.patientPatient.findUnique({
    where: { id },
    select: { id: true, status: true, mergedInto: { select: { id: true, uhid: true } } },
  });
  if (!row) throw patientNotFound();
  if (row.status === 'MERGED') throw merged(row);
  return row;
}

/** A patient's active banner alerts (the EMR checks prescriptions against allergy alerts, A09). */
export async function activeAlerts(patientId: string) {
  const rows = await prisma.patientAlert.findMany({
    where: { patientId, isActive: true },
    orderBy: { createdAt: 'asc' },
  });
  return rows.map(toAlert);
}

export function addAlert(patientId: string, input: In<typeof S.CreateAlert>, meta: Meta) {
  return prisma.$transaction(async (tx) => {
    await livePatient(tx, patientId);
    const row = await tx.patientAlert.create({ data: { ...input, patientId, createdById: meta.actorId } });
    await audit(tx, {
      ...meta,
      action: 'create',
      entity: 'patient_alert',
      entityId: row.id,
      after: { ...toAlert(row), patientId },
    });
    return toAlert(row);
  });
}

export function deactivateAlert(patientId: string, alertId: string, meta: Meta) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.patientAlert.findFirst({ where: { id: alertId, patientId } });
    if (!before) throw notFound('PATIENT_ALERT_NOT_FOUND', 'Alert not found.');
    const row = await tx.patientAlert.update({ where: { id: alertId }, data: { isActive: false } });
    await audit(tx, {
      ...meta,
      action: 'deactivate',
      entity: 'patient_alert',
      entityId: alertId,
      before: toAlert(before),
      after: toAlert(row),
    });
    return toAlert(row);
  });
}

// ---- for the card -----------------------------------------------------------------------------------------------
export async function getCardData(id: string) {
  const p = await getPatient(id);
  return {
    uhid: p.uhid,
    fullName: p.fullName,
    ageYears: p.ageYears,
    gender: p.gender,
    bloodGroup: p.bloodGroup,
    emergencyMobile: p.emergencyContactMobile ?? p.guardianMobile,
  };
}

// ---- for other modules (OPD) ------------------------------------------------------------------------------------
const briefSelect = {
  id: true,
  uhid: true,
  status: true,
  firstName: true,
  middleName: true,
  lastName: true,
  gender: true,
  dateOfBirth: true,
  mobile: true,
  mergedInto: { select: { id: true, uhid: true } },
} satisfies Prisma.PatientPatientSelect;
type BriefRow = Prisma.PatientPatientGetPayload<{ select: typeof briefSelect }>;
const toBrief = (p: BriefRow) => ({
  id: p.id,
  uhid: p.uhid,
  fullName: fullName(p),
  gender: p.gender,
  ageYears: ageFromDob(dateToDob(p.dateOfBirth)),
});

/**
 * A patient who may get an appointment or a visit: 404 PATIENT_NOT_FOUND, 409 PATIENT_MERGED (with the survivor),
 * 423 PATIENT_BLOCKED when deceased or inactive (spec M02 validation rules). The mobile is for the SMS.
 */
export async function patientForVisit(id: string) {
  const row = await prisma.patientPatient.findUnique({ where: { id }, select: briefSelect });
  if (!row) throw patientNotFound();
  if (row.status === 'MERGED') throw merged(row);
  if (row.status === 'DECEASED' || row.status === 'INACTIVE') {
    throw new AppError(423, 'PATIENT_BLOCKED', `This patient's record is ${row.status.toLowerCase()}.`);
  }
  return { ...toBrief(row), mobile: row.mobile };
}

/** Name, UHID, gender and age of several patients (merged ones too), for lists in other modules. */
export async function patientBriefs(ids: readonly string[]) {
  if (!ids.length) return new Map<string, ReturnType<typeof toBrief>>();
  const rows = await prisma.patientPatient.findMany({
    where: { id: { in: [...new Set(ids)] } },
    select: briefSelect,
  });
  return new Map(rows.map((r) => [r.id, toBrief(r)]));
}

/**
 * What the lab needs to choose a reference range and to send the report (A16): the brief, the date of birth (null
 * when not recorded), the record status and the mobile. Missing ids are absent from the map.
 */
export async function patientsForLab(ids: readonly string[]) {
  if (!ids.length) return new Map<string, LabPatient>();
  const rows = await prisma.patientPatient.findMany({
    where: { id: { in: [...new Set(ids)] } },
    select: briefSelect,
  });
  return new Map<string, LabPatient>(
    rows.map((r) => [
      r.id,
      { ...toBrief(r), status: r.status, dateOfBirth: r.dateOfBirth ?? null, mobile: r.mobile ?? null },
    ]),
  );
}
export type LabPatient = ReturnType<typeof toBrief> & {
  status: string;
  dateOfBirth: Date | null;
  mobile: string | null;
};

/**
 * A patient who may be admitted (IPD, A11): the same blocking as patientForVisit, plus the MLC flag that the
 * admission copies and the date of birth for the paediatric-ward rule.
 */
export async function patientForAdmission(id: string) {
  const row = await prisma.patientPatient.findUnique({
    where: { id },
    select: { ...briefSelect, isMlc: true },
  });
  if (!row) throw patientNotFound();
  if (row.status === 'MERGED') throw merged(row);
  if (row.status === 'DECEASED' || row.status === 'INACTIVE') {
    throw new AppError(423, 'PATIENT_BLOCKED', `This patient's record is ${row.status.toLowerCase()}.`);
  }
  return { ...toBrief(row), isMlc: row.isMlc };
}

/**
 * Marks a patient deceased, inside the caller's transaction (IPD discharge of type EXPIRED, A11).
 * New visits and admissions are then refused with 423 PATIENT_BLOCKED. A merged record is left alone.
 */
export async function markDeceased(tx: Tx, id: string, meta: Meta) {
  const before = await tx.patientPatient.findUnique({ where: { id }, select: { id: true, status: true } });
  if (!before) throw patientNotFound();
  if (before.status === 'DECEASED' || before.status === 'MERGED') return;
  await tx.patientPatient.update({
    where: { id },
    data: { status: 'DECEASED', version: { increment: 1 } },
  });
  await audit(tx, {
    ...meta,
    action: 'mark_deceased',
    entity: ENTITY,
    entityId: id,
    before: { status: before.status },
    after: { status: 'DECEASED' },
  });
}

// ---- emergency (ER, A19) ----------------------------------------------------------------------------------------

export type EmergencyPatientInput = {
  firstName: string;
  lastName?: string | null;
  gender: 'M' | 'F' | 'OTHER';
  ageYears: number;
  /** the patient's mobile, or the ER desk number for an unknown patient */
  mobile: string;
  isUnknown: boolean;
  isMlc: boolean;
};

/**
 * Registers a patient at the ER desk, inside the ER's transaction (spec M09 F1 / F2, BR-01: treatment never waits).
 * Unlike createPatient there is no duplicate block and no guardian / address rule: the record is a quick profile
 * that the front office completes later, or merges into the real record (an unknown patient). UHID from the
 * gapless series, registration source ER.
 */
export async function registerForEmergency(tx: Tx, input: EmergencyPatientInput, meta: Meta) {
  const dob = estimatedDob(input.ageYears);
  const fields = { firstName: input.firstName, lastName: input.lastName ?? null };
  const uhid = withCheckDigit(await nextNumber(tx, 'UHID'));
  const row = await tx.patientPatient.create({
    data: {
      ...fields,
      uhid,
      gender: input.gender,
      dateOfBirth: dobToDate(dob),
      dobEstimated: true,
      mobile: input.mobile,
      searchName: searchName(fields),
      profileComplete: false,
      registrationSource: 'ER',
      isUnknown: input.isUnknown,
      isMlc: input.isMlc,
      registeredById: meta.actorId,
    },
    include,
  });
  const patient = toPatient(row);
  await audit(tx, { ...meta, action: 'create', entity: ENTITY, entityId: row.id, after: patient });
  return toBrief(row);
}

/**
 * The patient the ER may open a visit for: 404 PATIENT_NOT_FOUND, 409 PATIENT_MERGED (with the survivor). A deceased
 * record is refused (423 PATIENT_BLOCKED); an inactive one is not (emergency care is never refused).
 */
export async function patientForEmergency(id: string) {
  const row = await prisma.patientPatient.findUnique({ where: { id }, select: { ...briefSelect, isMlc: true } });
  if (!row) throw patientNotFound();
  if (row.status === 'MERGED') throw merged(row);
  if (row.status === 'DECEASED') throw new AppError(423, 'PATIENT_BLOCKED', "This patient's record is deceased.");
  return { ...toBrief(row), isMlc: row.isMlc };
}

/** Sets the MLC flag on a patient inside the caller's transaction (an ER visit marked medico-legal). */
export async function flagMlc(tx: Tx, id: string, meta: Meta) {
  const { count } = await tx.patientPatient.updateMany({
    where: { id, isMlc: false },
    data: { isMlc: true, version: { increment: 1 } },
  });
  if (count) {
    await audit(tx, { ...meta, action: 'flag_mlc', entity: ENTITY, entityId: id, after: { isMlc: true } });
  }
}

/**
 * A patient id and every record merged into it (M01 merge keeps the other modules' rows on the merged id). Other
 * modules list a patient's history with it, so records of an unknown patient show under the real UHID (M09 BR-03).
 */
export async function mergedIdsOf(id: string): Promise<string[]> {
  const rows = await prisma.patientPatient.findMany({ where: { mergedIntoId: id }, select: { id: true } });
  return [id, ...rows.map((r) => r.id)];
}

/**
 * Like patientBriefs, but a merged record shows as the record it was merged into (with mergedFrom = its own
 * brief), so lists show today's identity of the patient.
 */
export async function currentPatientBriefs(ids: readonly string[]) {
  type Current = ReturnType<typeof toBrief> & {
    isUnknown: boolean;
    mergedFrom: { id: string; uhid: string } | null;
  };
  const out = new Map<string, Current>();
  if (!ids.length) return out;
  const select = { ...briefSelect, isUnknown: true } satisfies Prisma.PatientPatientSelect;
  const rows = await prisma.patientPatient.findMany({ where: { id: { in: [...new Set(ids)] } }, select });
  const survivorIds = rows.flatMap((r) => (r.mergedInto ? [r.mergedInto.id] : []));
  const survivors = survivorIds.length
    ? new Map(
        (await prisma.patientPatient.findMany({ where: { id: { in: survivorIds } }, select })).map((r) => [
          r.id,
          r,
        ]),
      )
    : new Map<string, (typeof rows)[number]>();
  for (const r of rows) {
    const s = r.mergedInto ? survivors.get(r.mergedInto.id) : undefined;
    out.set(
      r.id,
      s
        ? { ...toBrief(s), isUnknown: s.isUnknown, mergedFrom: { id: r.id, uhid: r.uhid } }
        : { ...toBrief(r), isUnknown: r.isUnknown, mergedFrom: null },
    );
  }
  return out;
}
