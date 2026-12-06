import type { RequestHandler } from 'express';

/** Guards never read params, query or body, so they declare them `unknown`: they then fit in front of
 *  validate() without forcing Express to merge their types with the parsed ones. */
type Guard = RequestHandler<Record<string, string>, unknown, unknown, unknown>;
import { forbidden, unauthorized } from '../lib/errors.js';
import { hasPermission } from '../modules/auth/permissions.js';
import { verifyAccessToken } from '../modules/auth/tokens.js';

/**
 * Requires a valid access token ("Authorization: Bearer <token>") and sets req.user.
 *
 * A user who still has to change a temporary password may only reach the routes that opt in with
 * { allowPendingPasswordChange: true } (GET /auth/me, POST /auth/change-password, POST /auth/logout-all);
 * everything else answers 403 PASSWORD_CHANGE_REQUIRED.
 *
 * The token is checked by signature and expiry only (no database lookup per request). After logout the
 * access token stays usable until it expires (at most 15 min); the refresh session is gone, so no new one
 * can be obtained.
 */
export function requireAuth(options: { allowPendingPasswordChange?: boolean } = {}): Guard {
  return async (req, _res, next) => {
    const header = req.get('authorization') ?? '';
    const match = /^Bearer\s+(\S+)$/i.exec(header);
    if (!match?.[1]) return next(unauthorized('AUTH_REQUIRED', 'Sign in first.'));
    const claims = await verifyAccessToken(match[1]);
    req.user = { id: claims.sub, roles: claims.roles, sessionId: claims.sid, mustChangePassword: claims.pwc };
    if (claims.pwc && !options.allowPendingPasswordChange) {
      return next(forbidden('PASSWORD_CHANGE_REQUIRED', 'Change your temporary password first.'));
    }
    next();
  };
}

/**
 * Allows the request only if one of the user's roles has `code` (ADMIN has every permission).
 * Use after requireAuth():  router.post('/refunds', requireAuth(), requirePermission('billing.refund'), ...)
 */
export function requirePermission(code: string): Guard {
  return async (req, _res, next) => {
    if (!req.user) return next(unauthorized('AUTH_REQUIRED', 'Sign in first.'));
    if (await hasPermission(req.user.roles, code)) return next();
    next(forbidden('PERMISSION_DENIED', `You do not have permission "${code}".`));
  };
}
