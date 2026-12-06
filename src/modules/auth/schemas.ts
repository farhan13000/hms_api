import { z } from 'zod';
import { PasswordSchema } from '../../lib/passwords.js';
import { problemResponses, registry } from '../../lib/openapi.js';

registry.registerComponent('securitySchemes', 'bearerAuth', {
  type: 'http',
  scheme: 'bearer',
  bearerFormat: 'JWT',
});

export const LoginBody = registry.register(
  'LoginRequest',
  z.object({
    username: z.string().trim().min(1, 'Enter your username').max(64),
    password: z.string().min(1, 'Enter your password').max(128),
  }),
);

export const ChangePasswordBody = registry.register(
  'ChangePasswordRequest',
  z.object({ currentPassword: z.string().min(1).max(128), newPassword: PasswordSchema }),
);

export const AccessTokenResponse = registry.register(
  'AccessTokenResponse',
  z.object({
    accessToken: z.string(),
    accessTokenExpiresAt: z.string().openapi({ format: 'date-time' }),
  }),
);

export const SessionResponse = registry.register(
  'SessionResponse',
  z.object({
    accessToken: z.string(),
    accessTokenExpiresAt: z.string().openapi({ format: 'date-time' }),
    sessionExpiresAt: z
      .string()
      .openapi({ format: 'date-time', description: 'Sign in again after this time' }),
  }),
);

export const MeResponse = registry.register(
  'Me',
  z.object({
    id: z.uuid(),
    username: z.string(),
    name: z.string(),
    mobile: z.string().nullable(),
    mustChangePassword: z.boolean(),
    lastLoginAt: z.string().openapi({ format: 'date-time' }).nullable(),
    roles: z.array(z.string()),
    permissions: z.array(z.string()),
  }),
);

const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });
const bearer = [{ bearerAuth: [] }];
const cookieNote = 'The refresh token travels in the httpOnly cookie hms_rt (path /api/v1/auth).';

registry.registerPath({
  method: 'post',
  path: '/auth/login',
  operationId: 'login',
  tags: ['auth'],
  summary: 'Sign in with username and password',
  description: `Returns the access token and sets the refresh cookie. ${cookieNote} 5 wrong passwords lock the account for 15 minutes; 10 attempts per minute per IP.`,
  request: { body: { content: { 'application/json': { schema: LoginBody } } } },
  responses: {
    200: { description: 'Signed in', ...json(SessionResponse) },
    ...problemResponses(401, 403, 422, 423, 429),
  },
});
registry.registerPath({
  method: 'post',
  path: '/auth/refresh',
  operationId: 'refreshSession',
  tags: ['auth'],
  summary: 'Get a new access token (rotates the refresh cookie)',
  description: cookieNote,
  responses: { 200: { description: 'New tokens', ...json(SessionResponse) }, ...problemResponses(401) },
});
registry.registerPath({
  method: 'post',
  path: '/auth/logout',
  operationId: 'logout',
  tags: ['auth'],
  summary: 'Sign out of this session',
  description: `Revokes the session behind the refresh cookie and clears it. ${cookieNote}`,
  responses: { 204: { description: 'Signed out' } },
});
registry.registerPath({
  method: 'post',
  path: '/auth/logout-all',
  operationId: 'logoutAll',
  tags: ['auth'],
  summary: 'Sign out on every device',
  security: bearer,
  responses: { 204: { description: 'All sessions revoked' }, ...problemResponses(401) },
});
registry.registerPath({
  method: 'get',
  path: '/auth/me',
  operationId: 'getMe',
  tags: ['auth'],
  summary: 'The signed-in user, roles and permissions',
  security: bearer,
  responses: { 200: { description: 'Current user', ...json(MeResponse) }, ...problemResponses(401) },
});
registry.registerPath({
  method: 'post',
  path: '/auth/change-password',
  operationId: 'changePassword',
  tags: ['auth'],
  summary: 'Change your own password',
  description:
    'Also replaces a temporary password. Other sessions are signed out; returns a fresh access token.',
  security: bearer,
  request: { body: { content: { 'application/json': { schema: ChangePasswordBody } } } },
  responses: {
    200: { description: 'Password changed', ...json(AccessTokenResponse) },
    ...problemResponses(400, 401, 422),
  },
});
