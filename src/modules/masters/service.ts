import type { z } from 'zod';
import type { Prisma } from '../../generated/prisma/client.js';
import { audit } from '../../lib/audit.js';
import { conflict, notFound, unprocessable } from '../../lib/errors.js';
import { toPaise } from '../../lib/money.js';
import { prisma, type Tx } from '../../lib/prisma.js';
import { findUserStatus } from '../users/service.js';
import { codeExists, guardCode, listWhere, pageArgs, type ListParams, type Meta } from './common.js';
import type * as S from './schemas.js';

type In<T extends z.ZodType> = z.output<T>;
const iso = (d: Date) => d.toISOString();

// Every change: one transaction with the write and its audit row (entity = table name, before / after as sent).
async function audited<T>(
  meta: Meta,
  entity: string,
  action: string,
  run: (tx: Tx) => Promise<{ id: string; before?: unknown; after: unknown; result: T }>,
): Promise<T> {
  return prisma.$transaction(async (tx) => {
    const { id, before, after, result } = await run(tx);
    await audit(tx, { ...meta, action, entity, entityId: id, before, after });
    return result;
  });
}

const missing = (what: string) =>
  notFound(`${what.toUpperCase().replace(/ /g, '_')}_NOT_FOUND`, `${what} not found.`);

// ================================================================================================================
// Departments
// ================================================================================================================
type DepartmentRow = Prisma.MastersDepartmentGetPayload<object>;
const toDepartment = (d: DepartmentRow) => ({
  id: d.id,
  code: d.code,
  name: d.name,
  type: d.type,
  isActive: d.isActive,
  updatedAt: iso(d.updatedAt),
});

export async function listDepartments(q: ListParams & { type?: In<typeof S.DepartmentType> }) {
  const where: Prisma.MastersDepartmentWhereInput = { ...listWhere(q), ...(q.type ? { type: q.type } : {}) };
  const [rows, total] = await Promise.all([
    prisma.mastersDepartment.findMany({ where, orderBy: { name: 'asc' }, ...pageArgs(q) }),
    prisma.mastersDepartment.count({ where }),
  ]);
  return { items: rows.map(toDepartment), total, page: q.page, pageSize: q.pageSize };
}

export async function departmentOptions(q: {
  search?: string;
  limit: number;
  type?: In<typeof S.DepartmentType>;
}) {
  const rows = await prisma.mastersDepartment.findMany({
    where: { ...listWhere({ search: q.search }), isActive: true, ...(q.type ? { type: q.type } : {}) },
    orderBy: { name: 'asc' },
    take: q.limit,
  });
  return rows.map((d) => ({ id: d.id, code: d.code, name: d.name, type: d.type }));
}

export function createDepartment(input: In<typeof S.CreateDepartment>, meta: Meta) {
  return guardCode(input.code, () =>
    audited(meta, 'masters_department', 'create', async (tx) => {
      if (await tx.mastersDepartment.findUnique({ where: { code: input.code } }))
        throw codeExists(input.code);
      const row = await tx.mastersDepartment.create({ data: input });
      return { id: row.id, after: toDepartment(row), result: toDepartment(row) };
    }),
  );
}

export function updateDepartment(id: string, input: In<typeof S.UpdateDepartment>, meta: Meta) {
  return guardCode(input.code, () =>
    audited(meta, 'masters_department', 'update', async (tx) => {
      const before = await tx.mastersDepartment.findUnique({ where: { id } });
      if (!before) throw missing('Department');
      if (
        input.code &&
        input.code !== before.code &&
        (await tx.mastersDepartment.findUnique({ where: { code: input.code } }))
      ) {
        throw codeExists(input.code);
      }
      const row = await tx.mastersDepartment.update({ where: { id }, data: input });
      return { id, before: toDepartment(before), after: toDepartment(row), result: toDepartment(row) };
    }),
  );
}

export function setDepartmentActive(id: string, isActive: boolean, meta: Meta) {
  return audited(meta, 'masters_department', isActive ? 'activate' : 'deactivate', async (tx) => {
    const before = await tx.mastersDepartment.findUnique({ where: { id } });
    if (!before) throw missing('Department');
    const row = await tx.mastersDepartment.update({ where: { id }, data: { isActive } });
    return { id, before: toDepartment(before), after: toDepartment(row), result: toDepartment(row) };
  });
}

// ================================================================================================================
// Service categories and payer types: code + name, the same rules
// ================================================================================================================
type SimpleRow = { id: string; code: string; name: string; isActive: boolean; updatedAt: Date };
const toSimple = (r: SimpleRow) => ({
  id: r.id,
  code: r.code,
  name: r.name,
  isActive: r.isActive,
  updatedAt: iso(r.updatedAt),
});

type SimpleDelegate = {
  findUnique(args: { where: { id: string } | { code: string } }): Promise<SimpleRow | null>;
  findMany(args: object): Promise<SimpleRow[]>;
  count(args: object): Promise<number>;
  create(args: { data: { code: string; name: string } }): Promise<SimpleRow>;
  update(args: { where: { id: string }; data: object }): Promise<SimpleRow>;
};

/** The five operations for a code + name master (Prisma model chosen by `pick`). */
function simpleMaster(entity: string, label: string, pick: (db: Tx) => SimpleDelegate) {
  return {
    async list(q: ListParams) {
      const where = listWhere(q);
      const db = pick(prisma);
      const [rows, total] = await Promise.all([
        db.findMany({ where, orderBy: { name: 'asc' }, ...pageArgs(q) }),
        db.count({ where }),
      ]);
      return { items: rows.map(toSimple), total, page: q.page, pageSize: q.pageSize };
    },
    async options(q: { search?: string; limit: number }) {
      const rows = await pick(prisma).findMany({
        where: { ...listWhere({ search: q.search }), isActive: true },
        orderBy: { name: 'asc' },
        take: q.limit,
      });
      return rows.map((r) => ({ id: r.id, code: r.code, name: r.name }));
    },
    create(input: { code: string; name: string }, meta: Meta) {
      return guardCode(input.code, () =>
        audited(meta, entity, 'create', async (tx) => {
          if (await pick(tx).findUnique({ where: { code: input.code } })) throw codeExists(input.code);
          const row = await pick(tx).create({ data: input });
          return { id: row.id, after: toSimple(row), result: toSimple(row) };
        }),
      );
    },
    update(id: string, input: { code?: string; name?: string }, meta: Meta) {
      return guardCode(input.code, () =>
        audited(meta, entity, 'update', async (tx) => {
          const before = await pick(tx).findUnique({ where: { id } });
          if (!before) throw missing(label);
          if (
            input.code &&
            input.code !== before.code &&
            (await pick(tx).findUnique({ where: { code: input.code } }))
          ) {
            throw codeExists(input.code);
          }
          const row = await pick(tx).update({ where: { id }, data: input });
          return { id, before: toSimple(before), after: toSimple(row), result: toSimple(row) };
        }),
      );
    },
    setActive(id: string, isActive: boolean, meta: Meta) {
      return audited(meta, entity, isActive ? 'activate' : 'deactivate', async (tx) => {
        const before = await pick(tx).findUnique({ where: { id } });
        if (!before) throw missing(label);
        const row = await pick(tx).update({ where: { id }, data: { isActive } });
        return { id, before: toSimple(before), after: toSimple(row), result: toSimple(row) };
      });
    },
  };
}

export const serviceCategories = simpleMaster(
  'masters_service_category',
  'Service category',
  (db) => db.mastersServiceCategory,
);
export const payerTypes = simpleMaster('masters_payer_type', 'Payer type', (db) => db.mastersPayerType);

// ================================================================================================================
// Doctors
// ================================================================================================================
const doctorInclude = { department: { select: { id: true, code: true, name: true } } } as const;
type DoctorRow = Prisma.MastersDoctorGetPayload<{ include: typeof doctorInclude }>;
const toDoctor = (d: DoctorRow) => ({
  id: d.id,
  code: d.code,
  userId: d.userId,
  name: d.name,
  qualification: d.qualification,
  registrationNo: d.registrationNo,
  registrationCouncil: d.registrationCouncil,
  department: d.department,
  consultationFee: toPaise(d.consultationFee),
  followUpFee: toPaise(d.followUpFee),
  followUpDays: d.followUpDays,
  isActive: d.isActive,
  updatedAt: iso(d.updatedAt),
});

/** A doctor must belong to an active department. */
async function assertActiveDepartment(tx: Tx, id: string, path = 'body.departmentId') {
  const dep = await tx.mastersDepartment.findUnique({ where: { id } });
  if (!dep)
    throw unprocessable('UNKNOWN_DEPARTMENT', 'This department does not exist.', [
      { path, message: 'Unknown department' },
    ]);
  if (!dep.isActive)
    throw unprocessable('DEPARTMENT_INACTIVE', `The department "${dep.name}" is deactivated.`, [
      { path, message: 'Department is deactivated' },
    ]);
}

/** The linked sign-in account must exist, be active and not belong to another doctor. */
async function assertLinkableUser(tx: Tx, userId: string, doctorId?: string) {
  const user = await findUserStatus(userId);
  if (!user || !user.isActive) {
    throw unprocessable('UNKNOWN_USER', 'This user does not exist or is deactivated.', [
      { path: 'body.userId', message: 'Unknown or inactive user' },
    ]);
  }
  const other = await tx.mastersDoctor.findUnique({ where: { userId } });
  if (other && other.id !== doctorId)
    throw conflict('USER_ALREADY_LINKED', `This user is already linked to doctor ${other.name}.`);
}

export async function listDoctors(q: ListParams & { departmentId?: string }) {
  const where: Prisma.MastersDoctorWhereInput = {
    ...listWhere(q),
    ...(q.departmentId ? { departmentId: q.departmentId } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.mastersDoctor.findMany({
      where,
      include: doctorInclude,
      orderBy: { name: 'asc' },
      ...pageArgs(q),
    }),
    prisma.mastersDoctor.count({ where }),
  ]);
  return { items: rows.map(toDoctor), total, page: q.page, pageSize: q.pageSize };
}

/** Active doctors in active departments, with their fees (for the OPD registration screen). */
export async function doctorOptions(q: { search?: string; limit: number; departmentId?: string }) {
  const rows = await prisma.mastersDoctor.findMany({
    where: {
      ...listWhere({ search: q.search }),
      isActive: true,
      department: { isActive: true },
      ...(q.departmentId ? { departmentId: q.departmentId } : {}),
    },
    include: doctorInclude,
    orderBy: { name: 'asc' },
    take: q.limit,
  });
  return rows.map((d) => {
    const { id, code, name, qualification, department, consultationFee, followUpFee, followUpDays } =
      toDoctor(d);
    return { id, code, name, qualification, department, consultationFee, followUpFee, followUpDays };
  });
}

export function createDoctor(input: In<typeof S.CreateDoctor>, meta: Meta) {
  return guardCode(input.code, () =>
    audited(meta, 'masters_doctor', 'create', async (tx) => {
      if (await tx.mastersDoctor.findUnique({ where: { code: input.code } })) throw codeExists(input.code);
      await assertActiveDepartment(tx, input.departmentId);
      if (input.userId) await assertLinkableUser(tx, input.userId);
      const row = await tx.mastersDoctor.create({
        data: {
          ...input,
          qualification: input.qualification ?? '',
          consultationFee: BigInt(input.consultationFee),
          followUpFee: BigInt(input.followUpFee),
        },
        include: doctorInclude,
      });
      return { id: row.id, after: toDoctor(row), result: toDoctor(row) };
    }),
  );
}

export function updateDoctor(id: string, input: In<typeof S.UpdateDoctor>, meta: Meta) {
  return guardCode(input.code, () =>
    audited(meta, 'masters_doctor', 'update', async (tx) => {
      const before = await tx.mastersDoctor.findUnique({ where: { id }, include: doctorInclude });
      if (!before) throw missing('Doctor');
      if (
        input.code &&
        input.code !== before.code &&
        (await tx.mastersDoctor.findUnique({ where: { code: input.code } }))
      ) {
        throw codeExists(input.code);
      }
      if (input.departmentId && input.departmentId !== before.departmentId)
        await assertActiveDepartment(tx, input.departmentId);
      if (input.userId) await assertLinkableUser(tx, input.userId, id);
      const { consultationFee, followUpFee, ...rest } = input;
      const row = await tx.mastersDoctor.update({
        where: { id },
        data: {
          ...rest,
          ...(consultationFee !== undefined ? { consultationFee: BigInt(consultationFee) } : {}),
          ...(followUpFee !== undefined ? { followUpFee: BigInt(followUpFee) } : {}),
        },
        include: doctorInclude,
      });
      return { id, before: toDoctor(before), after: toDoctor(row), result: toDoctor(row) };
    }),
  );
}

export function setDoctorActive(id: string, isActive: boolean, meta: Meta) {
  return audited(meta, 'masters_doctor', isActive ? 'activate' : 'deactivate', async (tx) => {
    const before = await tx.mastersDoctor.findUnique({ where: { id }, include: doctorInclude });
    if (!before) throw missing('Doctor');
    const row = await tx.mastersDoctor.update({ where: { id }, data: { isActive }, include: doctorInclude });
    return { id, before: toDoctor(before), after: toDoctor(row), result: toDoctor(row) };
  });
}

// ================================================================================================================
// Services (rate list)
// ================================================================================================================
const serviceInclude = {
  category: { select: { id: true, code: true, name: true } },
  department: { select: { id: true, code: true, name: true } },
} as const;
type ServiceRow = Prisma.MastersServiceGetPayload<{ include: typeof serviceInclude }>;
const toService = (s: ServiceRow) => ({
  id: s.id,
  code: s.code,
  name: s.name,
  category: s.category,
  department: s.department,
  rate: toPaise(s.rate),
  gstRateBp: s.gstRateBp,
  hsnSac: s.hsnSac,
  isActive: s.isActive,
  updatedAt: iso(s.updatedAt),
});

async function assertActiveCategory(tx: Tx, id: string) {
  const cat = await tx.mastersServiceCategory.findUnique({ where: { id } });
  const path = 'body.categoryId';
  if (!cat)
    throw unprocessable('UNKNOWN_CATEGORY', 'This service category does not exist.', [
      { path, message: 'Unknown category' },
    ]);
  if (!cat.isActive)
    throw unprocessable('CATEGORY_INACTIVE', `The category "${cat.name}" is deactivated.`, [
      { path, message: 'Category is deactivated' },
    ]);
}

export async function listServices(q: ListParams & { categoryId?: string; departmentId?: string }) {
  const where: Prisma.MastersServiceWhereInput = {
    ...listWhere(q),
    ...(q.categoryId ? { categoryId: q.categoryId } : {}),
    ...(q.departmentId ? { departmentId: q.departmentId } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.mastersService.findMany({
      where,
      include: serviceInclude,
      orderBy: { name: 'asc' },
      ...pageArgs(q),
    }),
    prisma.mastersService.count({ where }),
  ]);
  return { items: rows.map(toService), total, page: q.page, pageSize: q.pageSize };
}

/** Active services in active categories (for the billing screen's search). */
export async function serviceOptions(q: { search?: string; limit: number; categoryId?: string }) {
  const rows = await prisma.mastersService.findMany({
    where: {
      ...listWhere({ search: q.search }),
      isActive: true,
      category: { isActive: true },
      ...(q.categoryId ? { categoryId: q.categoryId } : {}),
    },
    orderBy: { name: 'asc' },
    take: q.limit,
  });
  return rows.map((s) => ({
    id: s.id,
    code: s.code,
    name: s.name,
    categoryId: s.categoryId,
    rate: toPaise(s.rate),
    gstRateBp: s.gstRateBp,
  }));
}

export function createService(input: In<typeof S.CreateService>, meta: Meta) {
  return guardCode(input.code, () =>
    audited(meta, 'masters_service', 'create', async (tx) => {
      if (await tx.mastersService.findUnique({ where: { code: input.code } })) throw codeExists(input.code);
      await assertActiveCategory(tx, input.categoryId);
      if (input.departmentId) await assertActiveDepartment(tx, input.departmentId);
      const row = await tx.mastersService.create({
        data: { ...input, hsnSac: input.hsnSac ?? null, rate: BigInt(input.rate) },
        include: serviceInclude,
      });
      return { id: row.id, after: toService(row), result: toService(row) };
    }),
  );
}

export function updateService(id: string, input: In<typeof S.UpdateService>, meta: Meta) {
  return guardCode(input.code, () =>
    audited(meta, 'masters_service', 'update', async (tx) => {
      const before = await tx.mastersService.findUnique({ where: { id }, include: serviceInclude });
      if (!before) throw missing('Service');
      if (
        input.code &&
        input.code !== before.code &&
        (await tx.mastersService.findUnique({ where: { code: input.code } }))
      ) {
        throw codeExists(input.code);
      }
      if (input.categoryId && input.categoryId !== before.categoryId)
        await assertActiveCategory(tx, input.categoryId);
      if (input.departmentId && input.departmentId !== before.departmentId)
        await assertActiveDepartment(tx, input.departmentId);
      const { rate, ...rest } = input;
      const row = await tx.mastersService.update({
        where: { id },
        data: { ...rest, ...(rate !== undefined ? { rate: BigInt(rate) } : {}) },
        include: serviceInclude,
      });
      return { id, before: toService(before), after: toService(row), result: toService(row) };
    }),
  );
}

export function setServiceActive(id: string, isActive: boolean, meta: Meta) {
  return audited(meta, 'masters_service', isActive ? 'activate' : 'deactivate', async (tx) => {
    const before = await tx.mastersService.findUnique({ where: { id }, include: serviceInclude });
    if (!before) throw missing('Service');
    const row = await tx.mastersService.update({
      where: { id },
      data: { isActive },
      include: serviceInclude,
    });
    return { id, before: toService(before), after: toService(row), result: toService(row) };
  });
}

// ================================================================================================================
// Hospital profile (one row)
// ================================================================================================================
type ProfileRow = Prisma.MastersHospitalProfileGetPayload<object>;
const toProfile = (p: ProfileRow) => ({
  name: p.name,
  address: p.address,
  gstin: p.gstin,
  phone: p.phone,
  email: p.email,
  registrationNo: p.registrationNo,
  logoFileKey: p.logoFileKey,
  updatedAt: iso(p.updatedAt),
});

export async function getHospitalProfile() {
  const row = await prisma.mastersHospitalProfile.findUnique({ where: { id: 1 } });
  if (!row) throw notFound('HOSPITAL_PROFILE_NOT_SET', 'The hospital profile has not been set up yet.');
  return toProfile(row);
}

/** For the login page: only the name (public). */
export async function getPublicHospital() {
  const row = await prisma.mastersHospitalProfile.findUnique({ where: { id: 1 }, select: { name: true } });
  return { name: row?.name ?? null };
}

export function updateHospitalProfile(input: In<typeof S.UpdateHospitalProfile>, meta: Meta) {
  return audited(meta, 'masters_hospital_profile', 'update', async (tx) => {
    const before = await tx.mastersHospitalProfile.findUnique({ where: { id: 1 } });
    const data = {
      name: input.name,
      address: input.address,
      gstin: input.gstin ?? null,
      phone: input.phone ?? null,
      email: input.email ?? null,
      registrationNo: input.registrationNo ?? null,
    };
    const row = await tx.mastersHospitalProfile.upsert({
      where: { id: 1 },
      create: { id: 1, ...data },
      update: data,
    });
    return {
      id: '1',
      before: before ? toProfile(before) : undefined,
      after: toProfile(row),
      result: toProfile(row),
    };
  });
}

// ================================================================================================================
// For other modules (OPD)
// ================================================================================================================
const doctorBrief = (d: DoctorRow) => ({
  id: d.id,
  name: d.name,
  department: { id: d.department.id, name: d.department.name },
});

/** A doctor with fees and status, or null (OPD checks isActive itself). */
export async function doctorForOpd(id: string) {
  const d = await prisma.mastersDoctor.findUnique({
    where: { id },
    include: { department: { select: { id: true, code: true, name: true, isActive: true } } },
  });
  if (!d) return null;
  return {
    ...doctorBrief(d),
    isActive: d.isActive && d.department.isActive,
    consultationFee: toPaise(d.consultationFee),
    followUpFee: toPaise(d.followUpFee),
    followUpDays: d.followUpDays,
  };
}

/** The doctor linked to a sign-in account (name, department, isActive), or null. */
export async function doctorForUser(userId: string) {
  const d = await prisma.mastersDoctor.findUnique({ where: { userId }, include: doctorInclude });
  return d ? { ...doctorBrief(d), isActive: d.isActive } : null;
}

/**
 * A doctor with the sign-in link and registration details, or null: the EMR checks who may sign a visit's note and
 * prints the doctor's name, qualification and registration no. on the prescription (A09).
 */
export async function doctorForEmr(id: string) {
  const d = await prisma.mastersDoctor.findUnique({ where: { id }, include: doctorInclude });
  return d ? toDoctor(d) : null;
}

/** Name and department of several doctors, for lists in other modules. */
export async function doctorBriefs(ids: readonly string[]) {
  if (!ids.length) return new Map<string, ReturnType<typeof doctorBrief>>();
  const rows = await prisma.mastersDoctor.findMany({
    where: { id: { in: [...new Set(ids)] } },
    include: doctorInclude,
  });
  return new Map(rows.map((r) => [r.id, doctorBrief(r)]));
}

/** Name, code and status of several departments (active or not), for lists in other modules (IPD, A11). */
export async function departmentBriefs(ids: readonly string[]) {
  if (!ids.length) return new Map<string, { id: string; code: string; name: string; isActive: boolean }>();
  const rows = await prisma.mastersDepartment.findMany({
    where: { id: { in: [...new Set(ids)] } },
    select: { id: true, code: true, name: true, isActive: true },
  });
  return new Map(rows.map((r) => [r.id, r]));
}

// ================================================================================================================
// For billing (A07)
// ================================================================================================================

export type BillingService = {
  id: string;
  code: string;
  name: string;
  /** paise, before GST */
  rate: number;
  gstRateBp: number;
  hsnSac: string | null;
  isActive: boolean;
  /** the rate-list category (inpatient packages and company exclusions match on it, A14) */
  categoryId: string;
};

const toBillingService = (s: {
  id: string;
  code: string;
  name: string;
  rate: bigint;
  gstRateBp: number;
  hsnSac: string | null;
  isActive: boolean;
  categoryId: string;
}): BillingService => ({
  id: s.id,
  code: s.code,
  name: s.name,
  rate: toPaise(s.rate),
  gstRateBp: s.gstRateBp,
  hsnSac: s.hsnSac,
  isActive: s.isActive,
  categoryId: s.categoryId,
});

/** Rate-list services by code (the daily bed / nursing services of inpatient billing, A14). */
export async function servicesByCode(codes: readonly string[]): Promise<Map<string, BillingService>> {
  if (!codes.length) return new Map();
  const rows = await prisma.mastersService.findMany({ where: { code: { in: [...new Set(codes)] } } });
  return new Map(rows.map((s) => [s.code, toBillingService(s)]));
}

/** Rate-list services by id (active or not; billing refuses inactive ones itself), with the rate in paise. */
export async function servicesForBilling(ids: readonly string[]): Promise<Map<string, BillingService>> {
  if (!ids.length) return new Map();
  const rows = await prisma.mastersService.findMany({ where: { id: { in: [...new Set(ids)] } } });
  return new Map(rows.map((s) => [s.id, toBillingService(s)]));
}

/** A payer type by id, or by code (e.g. "CASH" for a self-paying patient); null when there is none. */
export async function payerTypeForBilling(by: { id: string } | { code: string }) {
  const row = await prisma.mastersPayerType.findUnique({
    where: 'id' in by ? { id: by.id } : { code: by.code },
  });
  return row ? { id: row.id, code: row.code, name: row.name, isActive: row.isActive } : null;
}

/** Names of payer types, for bill lists. */
export async function payerTypeBriefs(ids: readonly string[]) {
  if (!ids.length) return new Map<string, { id: string; code: string; name: string }>();
  const rows = await prisma.mastersPayerType.findMany({ where: { id: { in: [...new Set(ids)] } } });
  return new Map(rows.map((r) => [r.id, { id: r.id, code: r.code, name: r.name }]));
}

/** The hospital header for printed bills and receipts; a placeholder name when the profile is not set yet. */
export async function hospitalForPrint() {
  const row = await prisma.mastersHospitalProfile.findUnique({ where: { id: 1 } });
  return {
    name: row?.name ?? 'Hospital',
    address: row?.address ?? '',
    gstin: row?.gstin ?? null,
    phone: row?.phone ?? null,
    email: row?.email ?? null,
    registrationNo: row?.registrationNo ?? null,
  };
}
