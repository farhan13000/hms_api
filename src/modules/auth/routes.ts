import { type CookieOptions, type Request, type Response, Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { env } from '../../config/env.js';
import { AppError } from '../../lib/errors.js';
import { PostgresRateLimitStore } from '../../lib/rate-limit-store.js';
import { requireAuth } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { ChangePasswordBody, LoginBody } from './schemas.js';
import * as auth from './service.js';
import type { SessionTokens } from './service.js';
import { REFRESH_COOKIE, REFRESH_COOKIE_PATH } from './tokens.js';

export const authRouter = Router();

const client = (req: Pick<Request, 'ip' | 'get' | 'requestId'>) => ({
  ip: req.ip ?? null,
  userAgent: req.get('user-agent') ?? null,
  requestId: req.requestId,
});

// The refresh cookie: httpOnly (scripts cannot read it), SameSite=Lax, only sent to /api/v1/auth, and Secure
// everywhere except local development over http://localhost.
const cookieOptions = (): CookieOptions => ({
  httpOnly: true,
  secure: env.NODE_ENV === 'production',
  sameSite: 'lax',
  path: REFRESH_COOKIE_PATH,
});

function sendSession(res: Response, tokens: SessionTokens) {
  res.cookie(REFRESH_COOKIE, tokens.refreshToken, { ...cookieOptions(), expires: tokens.sessionExpiresAt });
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    accessToken: tokens.accessToken,
    accessTokenExpiresAt: tokens.accessTokenExpiresAt.toISOString(),
    sessionExpiresAt: tokens.sessionExpiresAt.toISOString(),
  });
}

const readRefreshCookie = (req: Request): string | undefined => {
  const value = (req.cookies as Record<string, unknown> | undefined)?.[REFRESH_COOKIE];
  return typeof value === 'string' ? value : undefined;
};

// 10 login attempts per minute per IP, counted in the database (works across serverless instances).
const loginLimiter = rateLimit({
  windowMs: 60_000,
  limit: env.LOGIN_RATE_LIMIT_PER_MINUTE,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  store: new PostgresRateLimitStore('login'),
  handler: (_req, _res, next) =>
    next(
      new AppError(429, 'TOO_MANY_LOGIN_ATTEMPTS', 'Too many sign-in attempts. Wait a minute and try again.'),
    ),
});

authRouter.post('/auth/login', loginLimiter, validate({ body: LoginBody }), async (req, res) => {
  sendSession(res, await auth.login(req.body, client(req)));
});

authRouter.post('/auth/refresh', async (req, res) => {
  try {
    sendSession(res, await auth.refresh(readRefreshCookie(req), client(req)));
  } catch (err) {
    res.clearCookie(REFRESH_COOKIE, cookieOptions());
    throw err;
  }
});

authRouter.post('/auth/logout', async (req, res) => {
  await auth.logout(readRefreshCookie(req), client(req));
  res.clearCookie(REFRESH_COOKIE, cookieOptions());
  res.status(204).end();
});

authRouter.post('/auth/logout-all', requireAuth({ allowPendingPasswordChange: true }), async (req, res) => {
  await auth.logoutAll(req.user!.id, client(req));
  res.clearCookie(REFRESH_COOKIE, cookieOptions());
  res.status(204).end();
});

authRouter.get('/auth/me', requireAuth({ allowPendingPasswordChange: true }), async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(await auth.me(req.user!.id));
});

authRouter.post(
  '/auth/change-password',
  requireAuth({ allowPendingPasswordChange: true }),
  validate({ body: ChangePasswordBody }),
  async (req, res) => {
    const result = await auth.changePassword(
      { userId: req.user!.id, sessionId: req.user!.sessionId },
      req.body,
      client(req),
    );
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      accessToken: result.accessToken,
      accessTokenExpiresAt: result.accessTokenExpiresAt.toISOString(),
    });
  },
);
