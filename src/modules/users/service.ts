import type { z } from 'zod';
import { type Prisma } from '../../generated/prisma/client.js';
import { audit } from '../../lib/audit.js';
import { conflict, notFound, unprocessable } from '../../lib/errors.js';
import { generateTemporaryPassword, hashPassword } from '../../lib/passwords.js';
import { prisma, type Tx } from '../../lib/prisma.js';
import { SUPER_ROLE } from '../auth/catalog.js';
import type { CreateUserBody, ListUsersQuery, UpdateUserBody } from './schemas.js';

type Meta = { actorId: string; ip?: string | null; requestId?: string | null };

const include = { roles: { select: { roleCode: true } } } as const;
type UserRow = Prisma.AuthUserGetPayload<{ include: typeof include }>;

/** What admins (and the audit log) see of a user: never the password hash. */
export function toSummary(u: UserRow) {
  return {
    id: u.id,
    username: u.username,
    name: u.name,
    mobile: u.mobile,
    isActive: u.isActive,
    mustChangePassword: u.mustChangePassword,
    lockedUntil: u.lockedUntil?.toISOString() ?? null,
    lastLoginAt: u.lastLoginAt?.toISOString() ?? null,
    createdAt: u.createdAt.toISOString(),
    roles: u.roles.map((r) => r.roleCode).sort(),
  };
}

async function getUser(tx: Tx, id: string): Promise<UserRow> {
  const u = await tx.authUser.findUnique({ where: { id }, include });
  if (!u) throw notFound('USER_NOT_FOUND', 'User not found.');
  return u;
}

async function assertRolesExist(tx: Tx, roles: string[]) {
  const found = await tx.authRole.findMany({ where: { code: { in: roles } }, select: { code: true } });
  const missing = roles.filter((r) => !found.some((f) => f.code === r));
  if (missing.length) {
    throw unprocessable('UNKNOWN_ROLE', `Unknown role(s): ${missing.join(', ')}.`, [
      { path: 'body.roles', message: `Unknown: ${missing.join(', ')}` },
    ]);
  }
}

export async function listUsers(q: z.output<typeof ListUsersQuery>) {
  const where: Prisma.AuthUserWhereInput = {
    ...(q.active ? { isActive: q.active === 'true' } : {}),
    ...(q.search
      ? {
          OR: [
            { username: { contains: q.search.toLowerCase() } },
            { name: { contains: q.search, mode: 'insensitive' } },
            { mobile: { contains: q.search } },
          ],
        }
      : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.authUser.findMany({
      where,
      include,
      orderBy: { username: 'asc' },
      skip: (q.page - 1) * q.pageSize,
      take: q.pageSize,
    }),
    prisma.authUser.count({ where }),
  ]);
  return { items: rows.map(toSummary), total, page: q.page, pageSize: q.pageSize };
}

export async function createUser(input: z.output<typeof CreateUserBody>, meta: Meta) {
  const temporaryPassword = generateTemporaryPassword();
  const passwordHash = await hashPassword(temporaryPassword);
  const user = await prisma.$transaction((tx) => insertUser(tx, input, passwordHash, meta));
  return { user: toSummary(user), temporaryPassword };
}

async function insertUser(
  tx: Tx,
  input: z.output<typeof CreateUserBody>,
  passwordHash: string,
  meta: Meta,
): Promise<UserRow> {
  const roles = [...new Set(input.roles)];
  await assertRolesExist(tx, roles);
  if (await tx.authUser.findUnique({ where: { username: input.username } })) {
    throw conflict('USERNAME_TAKEN', `The username "${input.username}" is already taken.`);
  }
  const created = await tx.authUser.create({
    data: {
      username: input.username,
      name: input.name,
      mobile: input.mobile ?? null,
      passwordHash,
      mustChangePassword: true,
      roles: { create: roles.map((roleCode) => ({ roleCode })) },
    },
    include,
  });
  await audit(tx, {
    ...meta,
    action: 'create',
    entity: 'auth_user',
    entityId: created.id,
    after: toSummary(created),
  });
  return created;
}

/**
 * For HR joining (A23): the same as createUser, inside the caller's transaction, so the employee and the sign-in are
 * made together or not at all. The temporary password is returned once.
 */
export async function createUserTx(tx: Tx, input: z.output<typeof CreateUserBody>, meta: Meta) {
  const temporaryPassword = generateTemporaryPassword();
  const user = await insertUser(tx, input, await hashPassword(temporaryPassword), meta);
  return { user: toSummary(user), temporaryPassword };
}

export async function updateUser(id: string, input: z.output<typeof UpdateUserBody>, meta: Meta) {
  return prisma.$transaction(async (tx) => {
    const before = await getUser(tx, id);
    const after = await tx.authUser.update({
      where: { id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.mobile !== undefined ? { mobile: input.mobile } : {}),
      },
      include,
    });
    await audit(tx, {
      ...meta,
      action: 'update',
      entity: 'auth_user',
      entityId: id,
      before: toSummary(before),
      after: toSummary(after),
    });
    return toSummary(after);
  });
}

/** Deactivating also revokes every session, so the user cannot get a new access token. */
export async function setActive(id: string, isActive: boolean, meta: Meta) {
  if (!isActive && id === meta.actorId)
    throw conflict('CANNOT_DEACTIVATE_SELF', 'You cannot deactivate your own account.');
  return prisma.$transaction((tx) => setActiveTx(tx, id, isActive, meta));
}

/** setActive inside the caller's transaction (HR exit / suspension disables the sign-in, BR-05). */
export async function setActiveTx(tx: Tx, id: string, isActive: boolean, meta: Meta & { reason?: string }) {
  const before = await getUser(tx, id);
  const after = await tx.authUser.update({ where: { id }, data: { isActive }, include });
  if (!isActive) {
    await tx.authSession.updateMany({
      where: { userId: id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }
  await audit(tx, {
    actorId: meta.actorId,
    ip: meta.ip,
    requestId: meta.requestId,
    action: isActive ? 'activate' : 'deactivate',
    entity: 'auth_user',
    entityId: id,
    before: toSummary(before),
    after: { ...toSummary(after), ...(meta.reason ? { reason: meta.reason } : {}) },
  });
  return toSummary(after);
}

/** New temporary password: must be changed at next sign-in; unlocks the account; signs out everywhere. */
export async function resetPassword(id: string, meta: Meta) {
  const temporaryPassword = generateTemporaryPassword();
  const passwordHash = await hashPassword(temporaryPassword);
  await prisma.$transaction(async (tx) => {
    const before = await getUser(tx, id);
    const after = await tx.authUser.update({
      where: { id },
      data: { passwordHash, mustChangePassword: true, failedLogins: 0, lockedUntil: null },
      include,
    });
    await tx.authSession.updateMany({
      where: { userId: id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    await audit(tx, {
      ...meta,
      action: 'password.reset',
      entity: 'auth_user',
      entityId: id,
      before: toSummary(before),
      after: toSummary(after),
    });
  });
  return { temporaryPassword };
}

export async function setRoles(id: string, rolesInput: string[], meta: Meta) {
  const roles = [...new Set(rolesInput)];
  if (id === meta.actorId && !roles.includes(SUPER_ROLE)) {
    const self = await prisma.authUserRole.findUnique({
      where: { userId_roleCode: { userId: id, roleCode: SUPER_ROLE } },
    });
    if (self) throw conflict('CANNOT_REMOVE_OWN_ADMIN', 'You cannot remove the ADMIN role from yourself.');
  }
  return prisma.$transaction((tx) => setRolesTx(tx, id, roles, meta));
}

/** setRoles inside the caller's transaction (an HR role change keeps the sign-in's roles in step, BR-01). */
export async function setRolesTx(tx: Tx, id: string, rolesInput: string[], meta: Meta) {
  const roles = [...new Set(rolesInput)];
  const before = await getUser(tx, id);
  await assertRolesExist(tx, roles);
  await tx.authUserRole.deleteMany({ where: { userId: id, roleCode: { notIn: roles } } });
  await tx.authUserRole.createMany({
    data: roles.map((roleCode) => ({ userId: id, roleCode })),
    skipDuplicates: true,
  });
  const after = await getUser(tx, id);
  await audit(tx, {
    ...meta,
    action: 'roles.set',
    entity: 'auth_user',
    entityId: id,
    before: { roles: toSummary(before).roles },
    after: { roles: toSummary(after).roles },
  });
  return toSummary(after);
}

/** Username and active flag of several users (HR shows the linked sign-in). */
export async function userBriefs(ids: readonly string[]) {
  if (!ids.length) return new Map<string, { id: string; username: string; isActive: boolean }>();
  const rows = await prisma.authUser.findMany({
    where: { id: { in: [...new Set(ids)] } },
    select: { id: true, username: true, isActive: true },
  });
  return new Map(rows.map((r) => [r.id, r]));
}

export async function listRoles() {
  const roles = await prisma.authRole.findMany({
    orderBy: { code: 'asc' },
    include: { permissions: { select: { permissionCode: true }, orderBy: { permissionCode: 'asc' } } },
  });
  return roles.map((r) => ({
    code: r.code,
    name: r.name,
    permissions: r.permissions.map((p) => p.permissionCode),
  }));
}

/** For other modules (e.g. linking a doctor to a sign-in account): does the user exist, and is it active? */
export async function findUserStatus(id: string): Promise<{ id: string; isActive: boolean } | null> {
  return prisma.authUser.findUnique({ where: { id }, select: { id: true, isActive: true } });
}

/** Display names of users (for "received by", "approved by" on screens and in other modules). */
/** Mobile numbers of active staff (lab amendment notices to the ordering doctor, A16). No mobile: absent. */
export async function userMobiles(ids: readonly string[]) {
  if (!ids.length) return new Map<string, string>();
  const rows = await prisma.authUser.findMany({
    where: { id: { in: [...new Set(ids)] }, isActive: true, mobile: { not: null } },
    select: { id: true, mobile: true },
  });
  return new Map(rows.map((r) => [r.id, r.mobile!]));
}

export async function userNames(ids: readonly string[]) {
  if (!ids.length) return new Map<string, string>();
  const rows = await prisma.authUser.findMany({
    where: { id: { in: [...new Set(ids)] } },
    select: { id: true, name: true },
  });
  return new Map(rows.map((r) => [r.id, r.name]));
}
