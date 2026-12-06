import { createHash, randomBytes } from 'node:crypto';
import { errors as joseErrors, jwtVerify, SignJWT } from 'jose';
import { env } from '../../config/env.js';
import { unauthorized } from '../../lib/errors.js';

export const DEFAULT_ACCESS_TOKEN_TTL_SECONDS = 15 * 60; // 15 min

/** 15 min. Outside production ACCESS_TOKEN_TTL_SECONDS may shorten it (e.g. 60) to try token refresh by hand. */
export const accessTokenTtlSeconds = (): number =>
  env.NODE_ENV !== 'production' && env.ACCESS_TOKEN_TTL_SECONDS
    ? env.ACCESS_TOKEN_TTL_SECONDS
    : DEFAULT_ACCESS_TOKEN_TTL_SECONDS;
export const SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 8 h from login (fixed for the whole session family)
export const REFRESH_COOKIE = 'hms_rt';
export const REFRESH_COOKIE_PATH = '/api/v1/auth';

const ISSUER = 'hms-api';
const AUDIENCE = 'hms';
const key = new TextEncoder().encode(env.JWT_SECRET);

export type AccessClaims = {
  /** user id */
  sub: string;
  roles: string[];
  /** session id (auth_sessions.id) */
  sid: string;
  /** true while the user must change a temporary password */
  pwc: boolean;
};

/** Signs an access token (15 min, see accessTokenTtlSeconds) (HS256). It is sent in the JSON body and kept in memory by the web app. */
export async function signAccessToken(claims: AccessClaims): Promise<{ token: string; expiresAt: Date }> {
  const expiresAt = new Date(Date.now() + accessTokenTtlSeconds() * 1000);
  const token = await new SignJWT({ roles: claims.roles, sid: claims.sid, pwc: claims.pwc })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(claims.sub)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(Math.floor(expiresAt.getTime() / 1000))
    .sign(key);
  return { token, expiresAt };
}

/** Verifies signature, issuer, audience and expiry. Throws 401 TOKEN_EXPIRED / TOKEN_INVALID. */
export async function verifyAccessToken(token: string): Promise<AccessClaims> {
  try {
    const { payload } = await jwtVerify(token, key, {
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ['HS256'],
    });
    const roles = payload.roles;
    if (
      typeof payload.sub !== 'string' ||
      typeof payload.sid !== 'string' ||
      !Array.isArray(roles) ||
      !roles.every((r) => typeof r === 'string')
    ) {
      throw unauthorized('TOKEN_INVALID', 'The access token is not valid.');
    }
    return { sub: payload.sub, sid: payload.sid, roles, pwc: payload.pwc === true };
  } catch (err) {
    if (err instanceof joseErrors.JWTExpired)
      throw unauthorized('TOKEN_EXPIRED', 'The access token has expired.');
    if (err instanceof joseErrors.JOSEError)
      throw unauthorized('TOKEN_INVALID', 'The access token is not valid.');
    throw err;
  }
}

/** sha256 of a refresh token: only this is stored, so a database leak does not leak usable tokens. */
export const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex');

/** A new random 256-bit refresh token and its hash. */
export function newRefreshToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: hashToken(token) };
}
