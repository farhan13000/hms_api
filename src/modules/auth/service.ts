import { audit } from '../../lib/audit.js';
import { AppError, badRequest, unauthorized } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { dummyHash, hashPassword, verifyPassword } from '../../lib/passwords.js';
import { prisma } from '../../lib/prisma.js';
import { hasPermission, permissionsForRoles } from './permissions.js';
import { hashToken, newRefreshToken, SESSION_TTL_MS, signAccessToken } from './tokens.js';

export const MAX_FAILED_LOGINS = 5;
export const LOCK_MINUTES = 15;

type Client = { ip?: string | null; userAgent?: string | null; requestId?: string | null };

export type SessionTokens = {
  accessToken: string;
  accessTokenExpiresAt: Date;
  /** goes into the httpOnly cookie, never into the JSON body */
  refreshToken: string;
  sessionExpiresAt: Date;
};

const INVALID = () => unauthorized('INVALID_CREDENTIALS', 'Wrong username or password.');

async function issueTokens(
  user: { id: string; mustChangePassword: boolean; roles: { roleCode: string }[] },
  sessionId: string,
  refreshToken: string,
  sessionExpiresAt: Date,
): Promise<SessionTokens> {
  const { token, expiresAt } = await signAccessToken({
    sub: user.id,
    roles: user.roles.map((r) => r.roleCode),
    sid: sessionId,
    pwc: user.mustChangePassword,
  });
  return { accessToken: token, accessTokenExpiresAt: expiresAt, refreshToken, sessionExpiresAt };
}

const failure = (client: Client, entityId: string, reason: string, extra: Record<string, unknown> = {}) =>
  prisma.$transaction((tx) =>
    audit(tx, {
      actorId: null,
      action: 'login.failure',
      entity: 'auth_user',
      entityId,
      after: { reason, ...extra },
      ip: client.ip,
      requestId: client.requestId,
    }),
  );

/**
 * Username + password → tokens. Rules:
 * - unknown username and wrong password give the same 401 INVALID_CREDENTIALS (and take the same time);
 * - 5 wrong passwords in a row lock the account for 15 minutes (423 ACCOUNT_LOCKED);
 * - a deactivated user gets 403 ACCOUNT_INACTIVE (only after the right password, so it reveals nothing);
 * - success resets the counter and starts a session family that ends 8 h later.
 * Every attempt is audited (login.success / login.failure).
 */
export async function login(
  input: { username: string; password: string },
  client: Client,
): Promise<SessionTokens> {
  const username = input.username.trim().toLowerCase();
  const user = await prisma.authUser.findUnique({ where: { username }, include: { roles: true } });

  if (!user) {
    await verifyPassword(await dummyHash(), input.password);
    await failure(client, username, 'unknown_user');
    throw INVALID();
  }

  const now = new Date();
  if (user.lockedUntil && user.lockedUntil > now) {
    await failure(client, user.id, 'locked');
    throw lockedError(user.lockedUntil, now);
  }

  if (!(await verifyPassword(user.passwordHash, input.password))) {
    // Count the failure in one statement so parallel attempts cannot skip the lock.
    // The lock end comes from the API clock (not the database's now()), the same clock the check above uses.
    const lockUntil = new Date(now.getTime() + LOCK_MINUTES * 60_000);
    const [row] = await prisma.$queryRaw<{ locked_until: Date | null }[]>`
      UPDATE auth_users SET
        failed_logins = CASE WHEN failed_logins + 1 >= ${MAX_FAILED_LOGINS} THEN 0 ELSE failed_logins + 1 END,
        locked_until  = CASE WHEN failed_logins + 1 >= ${MAX_FAILED_LOGINS}
                             THEN ${lockUntil}::timestamptz ELSE locked_until END
      WHERE id = ${user.id}::uuid
      RETURNING locked_until`;
    const lockedNow = !!row?.locked_until && row.locked_until > now;
    await failure(client, user.id, 'wrong_password', { locked: lockedNow });
    if (lockedNow && row?.locked_until) throw lockedError(row.locked_until, now);
    throw INVALID();
  }

  if (!user.isActive) {
    await failure(client, user.id, 'inactive');
    throw new AppError(
      403,
      'ACCOUNT_INACTIVE',
      'This account has been deactivated. Contact the administrator.',
    );
  }

  const { token, hash } = newRefreshToken();
  const sessionExpiresAt = new Date(now.getTime() + SESSION_TTL_MS);
  const session = await prisma.$transaction(async (tx) => {
    await tx.authUser.update({
      where: { id: user.id },
      data: { failedLogins: 0, lockedUntil: null, lastLoginAt: now },
    });
    const created = await tx.authSession.create({
      data: {
        userId: user.id,
        refreshTokenHash: hash,
        family: newId(),
        expiresAt: sessionExpiresAt,
        ip: client.ip ?? null,
        userAgent: client.userAgent?.slice(0, 500) ?? null,
      },
    });
    await audit(tx, {
      actorId: user.id,
      action: 'login.success',
      entity: 'auth_user',
      entityId: user.id,
      ip: client.ip,
      requestId: client.requestId,
    });
    return created;
  });
  return issueTokens(user, session.id, token, sessionExpiresAt);
}

function lockedError(until: Date, now: Date) {
  const minutes = Math.max(1, Math.ceil((until.getTime() - now.getTime()) / 60_000));
  return new AppError(
    423,
    'ACCOUNT_LOCKED',
    `Too many wrong passwords. Try again in ${minutes} minute(s).`,
    undefined,
    { lockedUntil: until.toISOString() }, // lets the web app show the time in any language
  );
}

/** Revokes every live session of a family (logout, or a stolen token being reused). */
async function revokeFamily(family: string): Promise<void> {
  await prisma.authSession.updateMany({
    where: { family, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

/**
 * Refresh token → new tokens (rotation). The old token is revoked and a new one issued in the same family,
 * keeping the family's fixed end time. Presenting a token that was already rotated means it was copied:
 * the whole family is revoked (401 REFRESH_TOKEN_REUSED) and the user must sign in again.
 */
export async function refresh(refreshToken: string | undefined, client: Client): Promise<SessionTokens> {
  if (!refreshToken) throw unauthorized('REFRESH_TOKEN_MISSING', 'Sign in again.');
  const session = await prisma.authSession.findUnique({
    where: { refreshTokenHash: hashToken(refreshToken) },
    include: { user: { include: { roles: true } } },
  });
  if (!session) throw unauthorized('REFRESH_TOKEN_INVALID', 'Sign in again.');

  const reused = async () => {
    await revokeFamily(session.family);
    await prisma.$transaction((tx) =>
      audit(tx, {
        actorId: session.userId,
        action: 'auth.refresh_reuse',
        entity: 'auth_session',
        entityId: session.family,
        ip: client.ip,
        requestId: client.requestId,
      }),
    );
    return unauthorized('REFRESH_TOKEN_REUSED', 'This sign-in was used elsewhere. Sign in again.');
  };

  if (session.revokedAt) throw await reused();
  if (session.expiresAt <= new Date())
    throw unauthorized('SESSION_EXPIRED', 'Your session has ended. Sign in again.');
  if (!session.user.isActive) {
    await revokeFamily(session.family);
    throw unauthorized('ACCOUNT_INACTIVE', 'This account has been deactivated.');
  }

  const { token, hash } = newRefreshToken();
  const next = await prisma.$transaction(async (tx) => {
    // Only one caller can revoke the old row; a parallel second use of the same token counts as reuse.
    const { count } = await tx.authSession.updateMany({
      where: { id: session.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (count === 0) return null;
    return tx.authSession.create({
      data: {
        userId: session.userId,
        refreshTokenHash: hash,
        family: session.family,
        expiresAt: session.expiresAt,
        ip: client.ip ?? null,
        userAgent: client.userAgent?.slice(0, 500) ?? null,
      },
    });
  });
  if (!next) throw await reused();
  return issueTokens(session.user, next.id, token, session.expiresAt);
}

/** Ends this sign-in (the refresh token's whole family). Unknown or missing tokens are ignored. */
export async function logout(refreshToken: string | undefined, client: Client): Promise<void> {
  if (!refreshToken) return;
  const session = await prisma.authSession.findUnique({
    where: { refreshTokenHash: hashToken(refreshToken) },
  });
  if (!session) return;
  await revokeFamily(session.family);
  await prisma.$transaction((tx) =>
    audit(tx, {
      actorId: session.userId,
      action: 'logout',
      entity: 'auth_user',
      entityId: session.userId,
      ip: client.ip,
      requestId: client.requestId,
    }),
  );
}

/** Ends every sign-in of the user on every device. Returns how many sessions were revoked. */
export async function logoutAll(userId: string, client: Client): Promise<number> {
  return prisma.$transaction(async (tx) => {
    const { count } = await tx.authSession.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    await audit(tx, {
      actorId: userId,
      action: 'logout.all',
      entity: 'auth_user',
      entityId: userId,
      after: { sessionsRevoked: count },
      ip: client.ip,
      requestId: client.requestId,
    });
    return count;
  });
}

/** The signed-in user with roles and the permissions those roles grant (for menus and <Can>). */
export async function me(userId: string) {
  const user = await prisma.authUser.findUnique({ where: { id: userId }, include: { roles: true } });
  if (!user || !user.isActive) throw unauthorized('AUTH_REQUIRED', 'Sign in again.');
  const roles = user.roles.map((r) => r.roleCode).sort();
  return {
    id: user.id,
    username: user.username,
    name: user.name,
    mobile: user.mobile,
    mustChangePassword: user.mustChangePassword,
    lastLoginAt: user.lastLoginAt,
    roles,
    permissions: await permissionsForRoles(roles),
  };
}

/**
 * Changes the user's own password (also how a temporary password is replaced). Every other session of the
 * user is revoked; the current one continues with a fresh access token (pwc = false).
 */
export async function changePassword(
  current: { userId: string; sessionId: string },
  input: { currentPassword: string; newPassword: string },
  client: Client,
): Promise<{ accessToken: string; accessTokenExpiresAt: Date }> {
  const user = await prisma.authUser.findUnique({ where: { id: current.userId }, include: { roles: true } });
  if (!user || !user.isActive) throw unauthorized('AUTH_REQUIRED', 'Sign in again.');
  if (!(await verifyPassword(user.passwordHash, input.currentPassword))) {
    throw badRequest('CURRENT_PASSWORD_WRONG', 'The current password is wrong.', [
      { path: 'currentPassword', message: 'Wrong password' },
    ]);
  }
  if (input.newPassword === input.currentPassword) {
    throw badRequest('PASSWORD_UNCHANGED', 'Choose a password different from the current one.', [
      { path: 'newPassword', message: 'Must be different from the current password' },
    ]);
  }
  if (input.newPassword.toLowerCase().includes(user.username)) {
    throw badRequest('PASSWORD_CONTAINS_USERNAME', 'The password must not contain the username.', [
      { path: 'newPassword', message: 'Must not contain the username' },
    ]);
  }

  const passwordHash = await hashPassword(input.newPassword);
  const updated = await prisma.$transaction(async (tx) => {
    const u = await tx.authUser.update({
      where: { id: user.id },
      data: { passwordHash, mustChangePassword: false },
      include: { roles: true },
    });
    await tx.authSession.updateMany({
      where: { userId: user.id, revokedAt: null, id: { not: current.sessionId } },
      data: { revokedAt: new Date() },
    });
    await audit(tx, {
      actorId: user.id,
      action: 'password.change',
      entity: 'auth_user',
      entityId: user.id,
      ip: client.ip,
      requestId: client.requestId,
    });
    return u;
  });
  const { token, expiresAt } = await signAccessToken({
    sub: updated.id,
    roles: updated.roles.map((r) => r.roleCode),
    sid: current.sessionId,
    pwc: false,
  });
  return { accessToken: token, accessTokenExpiresAt: expiresAt };
}

/**
 * A second person confirms an action with their own username and password (MAR witness for a high-risk drug, A12).
 * Returns their user id, or throws 422 WITNESS_INVALID. A wrong password counts toward their login lockout,
 * so the witness box cannot be used to guess passwords. Nothing else of a login happens (no session).
 */
export async function verifyWitness(
  input: { username: string; password: string },
  permission: string,
): Promise<{ id: string; username: string }> {
  const invalid = (detail: string) =>
    new AppError(422, 'WITNESS_INVALID', detail, [{ path: 'witness', message: detail }]);
  const username = input.username.trim().toLowerCase();
  const user = await prisma.authUser.findUnique({ where: { username }, include: { roles: true } });
  if (!user) {
    await verifyPassword(await dummyHash(), input.password);
    throw invalid('Witness username or password is wrong.');
  }
  const now = new Date();
  if (user.lockedUntil && user.lockedUntil > now) throw invalid('The witness account is locked.');
  if (!(await verifyPassword(user.passwordHash, input.password))) {
    const lockUntil = new Date(now.getTime() + LOCK_MINUTES * 60_000);
    await prisma.$executeRaw`
      UPDATE auth_users SET
        failed_logins = CASE WHEN failed_logins + 1 >= ${MAX_FAILED_LOGINS} THEN 0 ELSE failed_logins + 1 END,
        locked_until  = CASE WHEN failed_logins + 1 >= ${MAX_FAILED_LOGINS}
                             THEN ${lockUntil}::timestamptz ELSE locked_until END
      WHERE id = ${user.id}::uuid`;
    throw invalid('Witness username or password is wrong.');
  }
  if (!user.isActive) throw invalid('The witness account is deactivated.');
  if (
    !(await hasPermission(
      user.roles.map((r) => r.roleCode),
      permission,
    ))
  ) {
    throw invalid('The witness may not give medicines.');
  }
  if (user.failedLogins > 0) {
    await prisma.authUser.update({ where: { id: user.id }, data: { failedLogins: 0 } });
  }
  return { id: user.id, username: user.username };
}

/**
 * The signed-in user types their password again to sign (lab authorisation, A16: the e-sign). Throws 422
 * SIGNATURE_INVALID on a wrong password; like the witness check, a wrong password counts toward the login lockout.
 */
export async function confirmOwnPassword(userId: string, password: string): Promise<void> {
  const invalid = (detail: string) =>
    new AppError(422, 'SIGNATURE_INVALID', detail, [{ path: 'body.password', message: detail }]);
  const user = await prisma.authUser.findUnique({ where: { id: userId } });
  if (!user || !user.isActive) throw invalid('Your account cannot sign.');
  const now = new Date();
  if (user.lockedUntil && user.lockedUntil > now) throw invalid('Your account is locked for a while.');
  if (!(await verifyPassword(user.passwordHash, password))) {
    const lockUntil = new Date(now.getTime() + LOCK_MINUTES * 60_000);
    await prisma.$executeRaw`
      UPDATE auth_users SET
        failed_logins = CASE WHEN failed_logins + 1 >= ${MAX_FAILED_LOGINS} THEN 0 ELSE failed_logins + 1 END,
        locked_until  = CASE WHEN failed_logins + 1 >= ${MAX_FAILED_LOGINS}
                             THEN ${lockUntil}::timestamptz ELSE locked_until END
      WHERE id = ${user.id}::uuid`;
    throw invalid('The password is wrong.');
  }
  if (user.failedLogins > 0) {
    await prisma.authUser.update({ where: { id: user.id }, data: { failedLogins: 0 } });
  }
}
