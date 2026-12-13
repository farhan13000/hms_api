import { z } from 'zod';
import { problemResponses, registry } from '../../lib/openapi.js';

const Username = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9._-]{3,32}$/, '3-32 characters: letters, digits, dot, dash or underscore');
const Mobile = z.string().regex(/^[6-9]\d{9}$/, 'A 10-digit Indian mobile number');
const Name = z.string().trim().min(2, 'At least 2 characters').max(100);
const RoleCodes = z
  .array(z.string().regex(/^[A-Z_]{2,40}$/))
  .min(1, 'Give at least one role')
  .max(10);

export const UserIdParams = z.object({ id: z.uuid() });

export const ListUsersQuery = z.object({
  search: z.string().trim().max(100).optional(),
  active: z.enum(['true', 'false']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

export const CreateUserBody = registry.register(
  'CreateUserRequest',
  z.object({ username: Username, name: Name, mobile: Mobile.optional(), roles: RoleCodes }),
);
export const UpdateUserBody = registry.register(
  'UpdateUserRequest',
  z
    .object({ name: Name.optional(), mobile: Mobile.nullable().optional() })
    .refine((v) => v.name !== undefined || v.mobile !== undefined, 'Change at least one field'),
);
export const SetRolesBody = registry.register('SetUserRolesRequest', z.object({ roles: RoleCodes }));

export const UserSummary = registry.register(
  'UserSummary',
  z.object({
    id: z.uuid(),
    username: z.string(),
    name: z.string(),
    mobile: z.string().nullable(),
    isActive: z.boolean(),
    mustChangePassword: z.boolean(),
    lockedUntil: z.string().openapi({ format: 'date-time' }).nullable(),
    lastLoginAt: z.string().openapi({ format: 'date-time' }).nullable(),
    createdAt: z.string().openapi({ format: 'date-time' }),
    roles: z.array(z.string()),
  }),
);
const UserList = registry.register(
  'UserList',
  z.object({
    items: z.array(UserSummary),
    total: z.number().int(),
    page: z.number().int(),
    pageSize: z.number().int(),
  }),
);
const UserWithPassword = registry.register(
  'UserWithTemporaryPassword',
  z.object({
    user: UserSummary,
    temporaryPassword: z
      .string()
      .openapi({ description: 'Shown once; the user must change it at first sign-in' }),
  }),
);
const TemporaryPassword = registry.register('TemporaryPassword', z.object({ temporaryPassword: z.string() }));
const RoleList = registry.register(
  'RoleList',
  z.array(z.object({ code: z.string(), name: z.string(), permissions: z.array(z.string()) })),
);

const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });
const body = (schema: z.ZodType) => ({ body: { content: { 'application/json': { schema } } } });
const security = [{ bearerAuth: [] }];
const tags = ['admin: users'];
const errors = problemResponses(401, 403, 404, 409, 422);

registry.registerPath({
  method: 'get',
  path: '/admin/users',
  operationId: 'listUsers',
  tags,
  security,
  summary: 'List users (admin.users.view)',
  request: { query: ListUsersQuery },
  responses: { 200: { description: 'Users', ...json(UserList) }, ...problemResponses(401, 403) },
});
registry.registerPath({
  method: 'post',
  path: '/admin/users',
  operationId: 'createUser',
  tags,
  security,
  summary: 'Create a user with a temporary password (admin.users.manage)',
  request: body(CreateUserBody),
  responses: { 201: { description: 'Created', ...json(UserWithPassword) }, ...errors },
});
registry.registerPath({
  method: 'patch',
  path: '/admin/users/{id}',
  operationId: 'updateUser',
  tags,
  security,
  summary: 'Edit name / mobile (admin.users.manage)',
  request: { params: UserIdParams, ...body(UpdateUserBody) },
  responses: { 200: { description: 'Updated', ...json(UserSummary) }, ...errors },
});
registry.registerPath({
  method: 'post',
  path: '/admin/users/{id}/deactivate',
  operationId: 'deactivateUser',
  tags,
  security,
  summary: 'Deactivate a user and sign them out everywhere (admin.users.manage)',
  request: { params: UserIdParams },
  responses: { 200: { description: 'Deactivated', ...json(UserSummary) }, ...errors },
});
registry.registerPath({
  method: 'post',
  path: '/admin/users/{id}/activate',
  operationId: 'activateUser',
  tags,
  security,
  summary: 'Activate a user again (admin.users.manage)',
  request: { params: UserIdParams },
  responses: { 200: { description: 'Activated', ...json(UserSummary) }, ...errors },
});
registry.registerPath({
  method: 'post',
  path: '/admin/users/{id}/reset-password',
  operationId: 'resetUserPassword',
  tags,
  security,
  summary: 'Give a new temporary password, unlock and sign out everywhere (admin.users.manage)',
  request: { params: UserIdParams },
  responses: { 200: { description: 'New temporary password', ...json(TemporaryPassword) }, ...errors },
});
registry.registerPath({
  method: 'put',
  path: '/admin/users/{id}/roles',
  operationId: 'setUserRoles',
  tags,
  security,
  summary: 'Replace the roles of a user (admin.users.manage)',
  request: { params: UserIdParams, ...body(SetRolesBody) },
  responses: { 200: { description: 'Roles set', ...json(UserSummary) }, ...errors },
});
registry.registerPath({
  method: 'get',
  path: '/admin/roles',
  operationId: 'listRoles',
  tags,
  security,
  summary: 'Roles with their permissions (admin.users.view)',
  responses: { 200: { description: 'Roles', ...json(RoleList) }, ...problemResponses(401, 403) },
});

// ---- staff names (any signed-in user) -----------------------------------------------------------------------------
export const UserNamesQuery = z.object({
  ids: z
    .string()
    .transform((v) => [
      ...new Set(
        v
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    ])
    .pipe(z.array(z.uuid()).min(1).max(100))
    .openapi({ type: 'string', description: 'Comma-separated user ids (at most 100)' }),
});
export const UserName = registry.register('UserName', z.object({ id: z.uuid(), name: z.string() }));
registry.registerPath({
  method: 'get',
  path: '/users/names',
  operationId: 'getUserNames',
  tags: ['users'],
  security: [{ bearerAuth: [] }],
  summary: 'Names of staff users by id (for "received by" / "approved by"); unknown ids are left out',
  request: { query: UserNamesQuery },
  responses: {
    200: {
      description: 'Names',
      content: { 'application/json': { schema: z.object({ items: z.array(UserName) }) } },
    },
    ...problemResponses(401, 422),
  },
});
