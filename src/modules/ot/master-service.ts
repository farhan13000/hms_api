// OT masters (A20): theatres, procedures and surgeon privileges (spec masters "theatres", BR-08).
import type { z } from 'zod';
import { Prisma } from '../../generated/prisma/client.js';
import { audit } from '../../lib/audit.js';
import { conflict, notFound, unprocessable } from '../../lib/errors.js';
import { prisma } from '../../lib/prisma.js';
import { doctorBriefs, doctorForEmr, servicesForBilling } from '../masters/service.js';
import { storesByIds } from '../stock/service.js';
import type * as S from './schemas.js';

export type Meta = { actorId: string; ip?: string | null; requestId?: string | null };
type In<T extends z.ZodType> = z.output<T>;
type Ref = { id: string; code: string; name: string };

const isUnique = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
const ref = (r: { id: string; code: string; name: string } | undefined, id: string | null): Ref | null =>
  id ? (r ? { id: r.id, code: r.code, name: r.name } : { id, code: '-', name: '-' }) : null;

// ---- theatres ------------------------------------------------------------------------------------------------------
type TheatreRow = Prisma.OtTheatreGetPayload<object>;
export async function toTheatres(rows: readonly TheatreRow[]) {
  const stores = await storesByIds(rows.flatMap((r) => (r.storeId ? [r.storeId] : [])));
  return rows.map((r) => ({
    id: r.id,
    code: r.code,
    name: r.name,
    complex: r.complex,
    emergencyReserved: r.emergencyReserved,
    store: ref(r.storeId ? stores.get(r.storeId) : undefined, r.storeId),
    sortOrder: r.sortOrder,
    isActive: r.isActive,
  }));
}
const oneTheatre = async (r: TheatreRow) => (await toTheatres([r]))[0]!;
const theatreNotFound = () => notFound('THEATRE_NOT_FOUND', 'Theatre not found.');

async function checkStore(storeId: string | null | undefined) {
  if (!storeId) return;
  const s = (await storesByIds([storeId])).get(storeId);
  if (!s || s.type !== 'OT' || !s.isActive) {
    throw unprocessable('STORE_NOT_OT', 'Choose an active OT store.', [
      { path: 'body.storeId', message: 'Not an OT store' },
    ]);
  }
}

export async function listTheatres(q: In<typeof S.TheatreListQuery>) {
  const rows = await prisma.otTheatre.findMany({
    where: {
      ...(q.includeInactive ? {} : { isActive: true }),
      ...(q.complex ? { complex: q.complex.toUpperCase() } : {}),
    },
    orderBy: [{ complex: 'asc' }, { sortOrder: 'asc' }, { code: 'asc' }],
  });
  return toTheatres(rows);
}

export async function createTheatre(input: In<typeof S.CreateTheatre>, meta: Meta) {
  await checkStore(input.storeId);
  try {
    return await prisma.$transaction(async (tx) => {
      const row = await tx.otTheatre.create({
        data: {
          code: input.code,
          name: input.name,
          complex: input.complex,
          emergencyReserved: input.emergencyReserved,
          storeId: input.storeId ?? null,
          sortOrder: input.sortOrder,
        },
      });
      await audit(tx, { ...meta, action: 'create', entity: 'ot_theatre', entityId: row.id, after: row });
      return oneTheatre(row);
    });
  } catch (err) {
    if (isUnique(err)) throw conflict('THEATRE_CODE_EXISTS', `Theatre ${input.code} already exists.`);
    throw err;
  }
}

export async function updateTheatre(id: string, input: In<typeof S.UpdateTheatre>, meta: Meta) {
  await checkStore(input.storeId);
  return prisma.$transaction(async (tx) => {
    const before = await tx.otTheatre.findUnique({ where: { id } });
    if (!before) throw theatreNotFound();
    const row = await tx.otTheatre.update({
      where: { id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.complex !== undefined ? { complex: input.complex } : {}),
        ...(input.emergencyReserved !== undefined ? { emergencyReserved: input.emergencyReserved } : {}),
        ...(input.storeId !== undefined ? { storeId: input.storeId } : {}),
        ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
      },
    });
    await audit(tx, { ...meta, action: 'update', entity: 'ot_theatre', entityId: id, before, after: row });
    return oneTheatre(row);
  });
}

// ---- procedures ----------------------------------------------------------------------------------------------------
type ProcedureRow = Prisma.OtProcedureGetPayload<object>;
export async function toProcedures(rows: readonly ProcedureRow[]) {
  const services = await servicesForBilling(
    rows.flatMap((r) => [r.surgeonServiceId, r.anaesthetistServiceId]).filter((v): v is string => !!v),
  );
  return rows.map((r) => ({
    id: r.id,
    code: r.code,
    name: r.name,
    sideRequired: r.sideRequired,
    defaultMinutes: r.defaultMinutes,
    implantExpected: r.implantExpected,
    surgeonService: ref(
      r.surgeonServiceId ? services.get(r.surgeonServiceId) : undefined,
      r.surgeonServiceId,
    ),
    anaesthetistService: ref(
      r.anaesthetistServiceId ? services.get(r.anaesthetistServiceId) : undefined,
      r.anaesthetistServiceId,
    ),
    isActive: r.isActive,
  }));
}
const oneProcedure = async (r: ProcedureRow) => (await toProcedures([r]))[0]!;
const procedureNotFound = () => notFound('PROCEDURE_NOT_FOUND', 'Procedure not found.');

async function checkServices(input: {
  surgeonServiceId?: string | null;
  anaesthetistServiceId?: string | null;
}) {
  // Pick only the two service fields: callers pass the whole procedure body.
  const ids = {
    surgeonServiceId: input.surgeonServiceId,
    anaesthetistServiceId: input.anaesthetistServiceId,
  };
  const wanted = Object.entries(ids).filter((e): e is [string, string] => !!e[1]);
  if (!wanted.length) return;
  const found = await servicesForBilling(wanted.map(([, v]) => v));
  const bad = wanted.filter(([, v]) => !found.get(v)?.isActive);
  if (bad.length) {
    throw unprocessable(
      'SERVICE_NOT_FOUND',
      'Choose an active rate-list service.',
      bad.map(([k]) => ({ path: `body.${k}`, message: 'Not found or inactive' })),
    );
  }
}

export async function listProcedures(q: In<typeof S.ProcedureListQuery>) {
  const rows = await prisma.otProcedure.findMany({
    where: {
      ...(q.includeInactive ? {} : { isActive: true }),
      ...(q.search
        ? {
            OR: [
              { name: { contains: q.search, mode: 'insensitive' } },
              { code: { contains: q.search.toUpperCase() } },
            ],
          }
        : {}),
    },
    orderBy: { name: 'asc' },
    take: 500,
  });
  return toProcedures(rows);
}

export async function createProcedure(input: In<typeof S.CreateProcedure>, meta: Meta) {
  await checkServices(input);
  try {
    return await prisma.$transaction(async (tx) => {
      const row = await tx.otProcedure.create({
        data: {
          code: input.code,
          name: input.name,
          sideRequired: input.sideRequired,
          defaultMinutes: input.defaultMinutes,
          implantExpected: input.implantExpected,
          surgeonServiceId: input.surgeonServiceId ?? null,
          anaesthetistServiceId: input.anaesthetistServiceId ?? null,
        },
      });
      await audit(tx, { ...meta, action: 'create', entity: 'ot_procedure', entityId: row.id, after: row });
      return oneProcedure(row);
    });
  } catch (err) {
    if (isUnique(err)) throw conflict('PROCEDURE_CODE_EXISTS', `Procedure ${input.code} already exists.`);
    throw err;
  }
}

export async function updateProcedure(id: string, input: In<typeof S.UpdateProcedure>, meta: Meta) {
  await checkServices(input);
  return prisma.$transaction(async (tx) => {
    const before = await tx.otProcedure.findUnique({ where: { id } });
    if (!before) throw procedureNotFound();
    const { isActive, ...rest } = input;
    const row = await tx.otProcedure.update({
      where: { id },
      data: {
        ...Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)),
        ...(isActive !== undefined ? { isActive } : {}),
      },
    });
    await audit(tx, { ...meta, action: 'update', entity: 'ot_procedure', entityId: id, before, after: row });
    return oneProcedure(row);
  });
}

// ---- privileges ----------------------------------------------------------------------------------------------------
type PrivilegeRow = Prisma.OtPrivilegeGetPayload<{ include: { procedure: true } }>;
async function toPrivileges(rows: readonly PrivilegeRow[]) {
  const doctors = await doctorBriefs(rows.map((r) => r.doctorId));
  return rows.map((r) => ({
    id: r.id,
    doctor: { id: r.doctorId, name: doctors.get(r.doctorId)?.name ?? '-' },
    procedure: { id: r.procedure.id, code: r.procedure.code, name: r.procedure.name },
    isActive: r.isActive,
  }));
}

export async function listPrivileges(q: In<typeof S.PrivilegeListQuery>) {
  const rows = await prisma.otPrivilege.findMany({
    where: {
      ...(q.doctorId ? { doctorId: q.doctorId } : {}),
      ...(q.procedureId ? { procedureId: q.procedureId } : {}),
    },
    include: { procedure: true },
    orderBy: { createdAt: 'asc' },
    take: 1000,
  });
  return toPrivileges(rows);
}

/** Grants a privilege, or re-activates a withdrawn one (one row per surgeon x procedure). */
export async function grantPrivilege(input: In<typeof S.GrantPrivilege>, meta: Meta) {
  const doctor = await doctorForEmr(input.doctorId);
  if (!doctor?.isActive) {
    throw unprocessable('DOCTOR_NOT_FOUND', 'Choose an active doctor.', [
      { path: 'body.doctorId', message: 'Not found' },
    ]);
  }
  const procedure = await prisma.otProcedure.findUnique({ where: { id: input.procedureId } });
  if (!procedure) {
    throw unprocessable('PROCEDURE_NOT_FOUND', 'Procedure not found.', [
      { path: 'body.procedureId', message: 'Not found' },
    ]);
  }
  return prisma.$transaction(async (tx) => {
    const row = await tx.otPrivilege.upsert({
      where: { doctorId_procedureId: { doctorId: input.doctorId, procedureId: input.procedureId } },
      create: { doctorId: input.doctorId, procedureId: input.procedureId, byId: meta.actorId },
      update: { isActive: true, byId: meta.actorId },
      include: { procedure: true },
    });
    await audit(tx, { ...meta, action: 'grant', entity: 'ot_privilege', entityId: row.id, after: row });
    return (await toPrivileges([row]))[0]!;
  });
}

export async function updatePrivilege(id: string, input: In<typeof S.UpdatePrivilege>, meta: Meta) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.otPrivilege.findUnique({ where: { id } });
    if (!before) throw notFound('PRIVILEGE_NOT_FOUND', 'Privilege not found.');
    const row = await tx.otPrivilege.update({
      where: { id },
      data: { isActive: input.isActive, byId: meta.actorId },
      include: { procedure: true },
    });
    await audit(tx, {
      ...meta,
      action: input.isActive ? 'restore' : 'withdraw',
      entity: 'ot_privilege',
      entityId: id,
      before,
      after: row,
    });
    return (await toPrivileges([row]))[0]!;
  });
}

/** BR-08: may this doctor perform this procedure? */
export async function isPrivileged(doctorId: string, procedureId: string): Promise<boolean> {
  const p = await prisma.otPrivilege.findUnique({
    where: { doctorId_procedureId: { doctorId, procedureId } },
  });
  return !!p?.isActive;
}
