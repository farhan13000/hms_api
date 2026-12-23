// Emergency codes (A19, spec M09 F5, F6, BR-07): code blue, stroke, STEMI, trauma, mass casualty, paediatric —
// anywhere in the hospital, not only the ER.
//
//   activate ─ CB/26-27/0091 from the gapless CODE_EVENT series; the team for that code type (setting er.codeTeams)
//     is messaged through the notification service in the same transaction; STEMI / stroke / trauma get the door
//     time as their first milestone
//   timeline: team arrived, CPR, rhythm, shock, drug, airway, milestones (ECG, CT, needle, balloon…), notes —
//     append-only
//   close with the outcome (ROSC, died, transferred, stood down)
import type { z } from 'zod';
import type { Prisma } from '../../generated/prisma/client.js';
import { audit } from '../../lib/audit.js';
import { conflict, notFound, unprocessable } from '../../lib/errors.js';
import { send as notify } from '../../lib/notify.js';
import { next } from '../../lib/numbering.js';
import { prisma, type Tx } from '../../lib/prisma.js';
import { currentPatientBriefs } from '../patient/service.js';
import { getAppSetting } from '../settings/service.js';
import { userNames } from '../users/service.js';
import { codeIntervals } from './rules.js';
import type * as S from './schemas.js';
import type { Meta } from './service.js';

type In<T extends z.ZodType> = z.output<T>;
const codeNotFound = () => notFound('CODE_NOT_FOUND', 'Code not found.');
const codeClosed = () => conflict('CODE_CLOSED', 'This code is closed.');
/** Codes that run against door-to-treatment targets (spec F6): the door time starts their timeline. */
const TIMED = ['STEMI', 'STROKE', 'TRAUMA'];

const include = { events: { orderBy: [{ at: 'asc' }, { createdAt: 'asc' }] } } satisfies Prisma.ErCodeInclude;
type CodeRow = Prisma.ErCodeGetPayload<{ include: typeof include }>;

async function toCodes(rows: CodeRow[]) {
  const [patients, names] = await Promise.all([
    currentPatientBriefs(rows.flatMap((c) => (c.patientId ? [c.patientId] : []))),
    userNames(
      rows.flatMap((c) => [
        c.activatedById,
        ...(c.closedById ? [c.closedById] : []),
        ...c.events.map((e) => e.byId),
      ]),
    ),
  ]);
  const person = (id: string) => ({ id, name: names.get(id) ?? 'Unknown' });
  return rows.map((c) => {
    const milestones = (c.milestones ?? {}) as Record<string, string>;
    return {
      id: c.id,
      codeNo: c.codeNo,
      type: c.type,
      location: c.location,
      patient: c.patientId ? (patients.get(c.patientId) ?? null) : null,
      visitId: c.visitId,
      status: c.status,
      activatedAt: c.activatedAt.toISOString(),
      activatedBy: person(c.activatedById),
      teamArrivedAt: c.teamArrivedAt?.toISOString() ?? null,
      milestones,
      intervals: codeIntervals({ activatedAt: c.activatedAt, teamArrivedAt: c.teamArrivedAt, milestones }),
      outcome: c.outcome,
      closedAt: c.closedAt?.toISOString() ?? null,
      closedBy: c.closedById ? person(c.closedById) : null,
      events: c.events.map((e) => ({
        id: e.id,
        kind: e.kind,
        milestone: e.milestone,
        detail: e.detail,
        at: e.at.toISOString(),
        by: person(e.byId),
      })),
    };
  });
}

export async function getCode(id: string) {
  const row = await prisma.erCode.findUnique({ where: { id }, include });
  if (!row) throw codeNotFound();
  return (await toCodes([row]))[0]!;
}

export async function listCodes(q: In<typeof S.CodeListQuery>) {
  const rows = await prisma.erCode.findMany({
    where: {
      ...(q.status === 'ALL' ? {} : { status: q.status }),
      ...(q.type ? { type: q.type } : {}),
      ...(q.patientId ? { patientId: q.patientId } : {}),
    },
    include,
    orderBy: { activatedAt: 'desc' },
    take: q.limit,
  });
  return toCodes(rows);
}

export async function activateCode(input: In<typeof S.ActivateCode>, meta: Meta) {
  let patientId = input.patientId ?? null;
  let door = input.doorAt ?? null;
  if (input.visitId) {
    const visit = await prisma.erVisit.findUnique({ where: { id: input.visitId } });
    if (!visit) throw unprocessable('ER_VISIT_NOT_FOUND', 'ER visit not found.');
    if (patientId && patientId !== visit.patientId) {
      throw unprocessable('VALIDATION_FAILED', 'Some fields are missing or invalid.', [
        { path: 'body.patientId', message: 'Not the patient of this ER visit' },
      ]);
    }
    patientId = visit.patientId;
    door ??= visit.arrivedAt;
  } else if (patientId) {
    if (!(await currentPatientBriefs([patientId])).size) {
      throw unprocessable('PATIENT_NOT_FOUND', 'Patient not found.');
    }
  }
  const teams = await getAppSetting('er.codeTeams');
  const mobiles = teams[input.type] ?? [];
  const id = await prisma.$transaction(async (tx) => {
    const now = new Date();
    const codeNo = await next(tx, 'CODE_EVENT');
    const milestones = TIMED.includes(input.type) && door ? { DOOR: door.toISOString() } : {};
    const row = await tx.erCode.create({
      data: {
        codeNo,
        type: input.type,
        location: input.location,
        patientId,
        visitId: input.visitId ?? null,
        activatedAt: now,
        activatedById: meta.actorId,
        milestones,
      },
    });
    // BR-07: the page goes out with the activation (the sender works the queue); the count is on the timeline
    for (const to of mobiles) {
      await notify(
        {
          channel: 'sms',
          to,
          template: 'code.activated',
          data: { codeNo, type: input.type, location: input.location },
        },
        tx,
      );
    }
    await tx.erCodeEvent.create({
      data: {
        codeId: row.id,
        kind: 'NOTE',
        detail: mobiles.length ? `Team paged (${mobiles.length})` : 'No code team set up for this code type',
        at: now,
        byId: meta.actorId,
      },
    });
    await audit(tx, { ...meta, action: 'activate', entity: 'er_code', entityId: row.id, after: row });
    return row.id;
  });
  return getCode(id);
}

async function lockCode(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT id FROM er_codes WHERE id = ${id}::uuid FOR UPDATE`;
  const row = await tx.erCode.findUnique({ where: { id } });
  if (!row) throw codeNotFound();
  return row;
}

export async function addCodeEvent(id: string, input: In<typeof S.CodeEventInput>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const code = await lockCode(tx, id);
    if (code.status === 'CLOSED') throw codeClosed();
    const at = input.at ?? new Date();
    // the door time may be before activation (the patient arrived first); everything else happens during the code
    const earliest =
      input.milestone === 'DOOR' ? new Date(code.activatedAt.getTime() - 24 * 3_600_000) : code.activatedAt;
    if (at < earliest || at.getTime() > Date.now() + 60_000) {
      throw unprocessable('VALIDATION_FAILED', 'Some fields are missing or invalid.', [
        { path: 'body.at', message: 'Must be between the activation and now' },
      ]);
    }
    const data: Prisma.ErCodeUpdateInput = {};
    if (input.kind === 'TEAM_ARRIVED' && !code.teamArrivedAt) data.teamArrivedAt = at;
    if (input.kind === 'MILESTONE' && input.milestone) {
      data.milestones = {
        ...((code.milestones ?? {}) as Record<string, string>),
        [input.milestone]: at.toISOString(),
      };
    }
    if (Object.keys(data).length) await tx.erCode.update({ where: { id }, data });
    const row = await tx.erCodeEvent.create({
      data: {
        codeId: id,
        kind: input.kind,
        milestone: input.kind === 'MILESTONE' ? input.milestone : null,
        detail: input.detail,
        at,
        byId: meta.actorId,
      },
    });
    await audit(tx, { ...meta, action: 'event', entity: 'er_code', entityId: id, after: row });
  });
  return getCode(id);
}

export async function closeCode(id: string, input: In<typeof S.CloseCode>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const code = await lockCode(tx, id);
    if (code.status === 'CLOSED') throw codeClosed();
    const now = new Date();
    await tx.erCode.update({
      where: { id },
      data: { status: 'CLOSED', outcome: input.outcome, closedAt: now, closedById: meta.actorId },
    });
    await tx.erCodeEvent.create({
      data: {
        codeId: id,
        kind: 'NOTE',
        detail: `Closed: ${input.outcome}${input.note ? ` — ${input.note}` : ''}`,
        at: now,
        byId: meta.actorId,
      },
    });
    await audit(tx, {
      ...meta,
      action: 'close',
      entity: 'er_code',
      entityId: id,
      before: { status: code.status },
      after: { status: 'CLOSED', outcome: input.outcome, note: input.note },
    });
  });
  return getCode(id);
}
