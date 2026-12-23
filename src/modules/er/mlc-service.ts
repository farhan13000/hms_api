// Medico-legal cases (A19, spec M09 W3, F3, BR-04, BR-05, BR-19).
//
//   register (police station + intimation time required: 422 MLC_INTIMATION_MISSING) ─ MLC/26-27/01287 from the
//     gapless MLC series, inside the same transaction; the visit and the patient are flagged MLC
//   edit while unsigned (version check) ─> sign (needs at least one injury entry) ─> addenda only (409 RECORD_SIGNED)
//   evidence handovers are appended at any time (chain of custody)
//
// Treatment never waits for any of this (BR-01): the MLC can be made after the visit closed. Privacy tier 3: the
// routes allow only er.mlc; a merge leaves the MLC number as it was.
import type { z } from 'zod';
import { Prisma } from '../../generated/prisma/client.js';
import { audit } from '../../lib/audit.js';
import { conflict, notFound, unprocessable } from '../../lib/errors.js';
import { send as notify } from '../../lib/notify.js';
import { next } from '../../lib/numbering.js';
import { prisma, type Tx } from '../../lib/prisma.js';
import { addDays, istInstant } from '../../lib/time.js';
import { currentPatientBriefs, flagMlc, mergedIdsOf } from '../patient/service.js';
import { getAppSetting } from '../settings/service.js';
import { userNames } from '../users/service.js';
import type * as S from './schemas.js';
import type { Meta } from './service.js';

type In<T extends z.ZodType> = z.output<T>;
type Police = { station: string; officer: string | null; intimatedAt: string; mode: string | null };
type Evidence = { item: string; sealedBy: string; handedTo: string; at: string; byId: string };

const mlcNotFound = () => notFound('MLC_NOT_FOUND', 'MLC record not found.');
const recordSigned = () => conflict('RECORD_SIGNED', 'This MLC record is signed: add an addendum instead.');

/** Police details as saved; station and intimation time are required (spec validation, TC-04). */
function policeOf(
  p:
    | { station?: string | null; officer?: string | null; intimatedAt?: Date; mode?: string }
    | null
    | undefined,
): Police {
  if (!p?.station || !p.intimatedAt) {
    throw unprocessable(
      'MLC_INTIMATION_MISSING',
      'Record the police intimation (police station and time) before saving the MLC.',
      [
        ...(!p?.station ? [{ path: 'body.police.station', message: 'Required' }] : []),
        ...(!p?.intimatedAt ? [{ path: 'body.police.intimatedAt', message: 'Required' }] : []),
      ],
    );
  }
  if (p.intimatedAt.getTime() > Date.now() + 60_000) {
    throw unprocessable('VALIDATION_FAILED', 'Some fields are missing or invalid.', [
      { path: 'body.police.intimatedAt', message: 'Cannot be in the future' },
    ]);
  }
  return {
    station: p.station,
    officer: p.officer ?? null,
    intimatedAt: p.intimatedAt.toISOString(),
    mode: p.mode ?? null,
  };
}

const include = {
  visit: { select: { visitNo: true } },
  addenda: { orderBy: { createdAt: 'asc' } },
} satisfies Prisma.ErMlcInclude;
type MlcRow = Prisma.ErMlcGetPayload<{ include: typeof include }>;

async function toMlc(row: MlcRow) {
  const evidence = (row.evidence ?? []) as Evidence[];
  const police = row.police as Police;
  const [patients, names] = await Promise.all([
    currentPatientBriefs([row.patientId]),
    userNames([
      row.createdById,
      ...(row.signedById ? [row.signedById] : []),
      ...row.addenda.map((a) => a.byId),
      ...evidence.map((e) => e.byId),
    ]),
  ]);
  const person = (id: string) => ({ id, name: names.get(id) ?? 'Unknown' });
  return {
    id: row.id,
    mlcNo: row.mlcNo,
    visitId: row.visitId,
    visitNo: row.visit.visitNo,
    patient: patients.get(row.patientId)!,
    type: row.type,
    broughtBy: (row.broughtBy as Record<string, unknown> | null) ?? null,
    incidentAt: row.incidentAt?.toISOString() ?? null,
    incidentPlace: row.incidentPlace,
    identificationMarks: row.identificationMarks,
    injuries: (row.injuries ?? []) as Record<string, unknown>[],
    nature: row.nature,
    police,
    evidence: evidence.map(({ byId, ...e }) => ({ ...e, by: person(byId) })),
    signedBy: row.signedById ? person(row.signedById) : null,
    signedAt: row.signedAt?.toISOString() ?? null,
    addenda: row.addenda.map((a) => ({
      id: a.id,
      text: a.text,
      by: person(a.byId),
      at: a.createdAt.toISOString(),
    })),
    createdBy: person(row.createdById),
    createdAt: row.createdAt.toISOString(),
    version: row.version,
  };
}

export async function getMlc(id: string) {
  const row = await prisma.erMlc.findUnique({ where: { id }, include });
  if (!row) throw mlcNotFound();
  return toMlc(row);
}

/** The MLC register (spec reports: MLC register for the MLC officer and legal), newest first. */
export async function listMlc(q: In<typeof S.MlcListQuery>) {
  const where: Prisma.ErMlcWhereInput = {};
  if (q.patientId) where.patientId = { in: await mergedIdsOf(q.patientId) };
  if (q.from || q.to) {
    where.createdAt = {
      ...(q.from ? { gte: istInstant(q.from, 0) } : {}),
      ...(q.to ? { lt: istInstant(addDays(q.to, 1), 0) } : {}),
    };
  }
  const rows = await prisma.erMlc.findMany({
    where,
    include: { visit: { select: { visitNo: true } } },
    orderBy: { createdAt: 'desc' },
    take: q.limit,
  });
  const patients = await currentPatientBriefs(rows.map((r) => r.patientId));
  return rows.map((r) => {
    const police = r.police as Police;
    return {
      id: r.id,
      mlcNo: r.mlcNo,
      visitNo: r.visit.visitNo,
      patient: patients.get(r.patientId)!,
      type: r.type,
      policeStation: police.station,
      intimatedAt: police.intimatedAt,
      signed: r.signedAt != null,
      createdAt: r.createdAt.toISOString(),
    };
  });
}

export async function createMlc(visitId: string, input: In<typeof S.CreateMlc>, meta: Meta) {
  const police = policeOf(input.police);
  const mobiles = await getAppSetting('er.mlcMobiles');
  let id: string;
  try {
    id = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM er_visits WHERE id = ${visitId}::uuid FOR UPDATE`;
      const visit = await tx.erVisit.findUnique({ where: { id: visitId }, include: { mlcRecord: true } });
      if (!visit) throw notFound('ER_VISIT_NOT_FOUND', 'ER visit not found.');
      if (visit.mlcRecord) throw conflict('MLC_EXISTS', `This visit already has ${visit.mlcRecord.mlcNo}.`);
      const mlcNo = await next(tx, 'MLC');
      const row = await tx.erMlc.create({
        data: {
          mlcNo,
          visitId,
          patientId: visit.patientId,
          type: input.type,
          broughtBy: input.broughtBy ?? Prisma.DbNull,
          incidentAt: input.incidentAt ?? null,
          incidentPlace: input.incidentPlace,
          identificationMarks: input.identificationMarks,
          injuries: input.injuries,
          nature: input.nature ?? null,
          police,
          createdById: meta.actorId,
        },
      });
      if (!visit.mlc) {
        await tx.erVisit.update({ where: { id: visitId }, data: { mlc: true, version: { increment: 1 } } });
      }
      await flagMlc(tx, visit.patientId, meta);
      // the message carries the register number and time only (no patient details)
      for (const to of mobiles) {
        await notify(
          {
            channel: 'sms',
            to,
            template: 'er.mlc.registered',
            data: { mlcNo, intimatedAt: police.intimatedAt },
          },
          tx,
        );
      }
      await audit(tx, { ...meta, action: 'create', entity: 'er_mlc', entityId: row.id, after: row });
      return row.id;
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      throw conflict('MLC_EXISTS', 'This visit already has an MLC record.');
    }
    throw err;
  }
  return getMlc(id);
}

async function lockMlc(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT id FROM er_mlc_records WHERE id = ${id}::uuid FOR UPDATE`;
  const row = await tx.erMlc.findUnique({ where: { id } });
  if (!row) throw mlcNotFound();
  return row;
}

export async function updateMlc(id: string, input: In<typeof S.UpdateMlc>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const before = await lockMlc(tx, id);
    if (before.signedAt) throw recordSigned();
    if (before.version !== input.version) {
      throw conflict('VERSION_CONFLICT', 'Someone else changed this MLC record. Reload and try again.');
    }
    const old = before.police as Police;
    const police = input.police
      ? policeOf({
          station: input.police.station === undefined ? old.station : input.police.station,
          officer: input.police.officer === undefined ? old.officer : input.police.officer,
          intimatedAt: input.police.intimatedAt ?? new Date(old.intimatedAt),
          mode: input.police.mode ?? old.mode ?? undefined,
        })
      : undefined;
    const data: Prisma.ErMlcUpdateInput = { version: { increment: 1 } };
    if (input.type) data.type = input.type;
    if (input.broughtBy !== undefined) data.broughtBy = input.broughtBy ?? Prisma.DbNull;
    if (input.incidentAt !== undefined) data.incidentAt = input.incidentAt;
    if (input.incidentPlace !== undefined) data.incidentPlace = input.incidentPlace;
    if (input.identificationMarks !== undefined) data.identificationMarks = input.identificationMarks;
    if (input.injuries) data.injuries = input.injuries;
    if (input.nature !== undefined) data.nature = input.nature;
    if (police) data.police = police;
    const after = await tx.erMlc.update({ where: { id }, data });
    await audit(tx, { ...meta, action: 'update', entity: 'er_mlc', entityId: id, before, after });
  });
  return getMlc(id);
}

export async function signMlc(id: string, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const before = await lockMlc(tx, id);
    if (before.signedAt) throw recordSigned();
    if (!((before.injuries ?? []) as unknown[]).length) {
      throw unprocessable(
        'MLC_INJURIES_MISSING',
        'Record the injuries (or "no external injury") before signing the MLC.',
      );
    }
    const now = new Date();
    await tx.erMlc.update({
      where: { id },
      data: { signedById: meta.actorId, signedAt: now, version: { increment: 1 } },
    });
    await audit(tx, {
      ...meta,
      action: 'sign',
      entity: 'er_mlc',
      entityId: id,
      after: { signedById: meta.actorId, signedAt: now.toISOString() },
    });
  });
  return getMlc(id);
}

export async function addAddendum(id: string, input: In<typeof S.MlcAddendumInput>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    await lockMlc(tx, id);
    const row = await tx.erMlcAddendum.create({ data: { mlcId: id, text: input.text, byId: meta.actorId } });
    await audit(tx, { ...meta, action: 'addendum', entity: 'er_mlc', entityId: id, after: row });
  });
  return getMlc(id);
}

/** Appends an evidence handover (item, sealed by, handed to, time); earlier entries never change. */
export async function addEvidence(id: string, input: In<typeof S.EvidenceInput>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const before = await lockMlc(tx, id);
    const at = input.at ?? new Date();
    if (at.getTime() > Date.now() + 60_000) {
      throw unprocessable('VALIDATION_FAILED', 'Some fields are missing or invalid.', [
        { path: 'body.at', message: 'Cannot be in the future' },
      ]);
    }
    const entry: Evidence = {
      item: input.item,
      sealedBy: input.sealedBy,
      handedTo: input.handedTo,
      at: at.toISOString(),
      byId: meta.actorId,
    };
    const evidence = [...((before.evidence ?? []) as Evidence[]), entry];
    await tx.erMlc.update({ where: { id }, data: { evidence, version: { increment: 1 } } });
    await audit(tx, { ...meta, action: 'evidence', entity: 'er_mlc', entityId: id, after: entry });
  });
  return getMlc(id);
}
