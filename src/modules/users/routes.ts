import { Router } from 'express';
import { type AuditRequest, auditMeta } from '../../lib/audit.js';
import { requireAuth, requirePermission } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import {
  CreateUserBody,
  ListUsersQuery,
  SetRolesBody,
  UpdateUserBody,
  UserIdParams,
  UserNamesQuery,
} from './schemas.js';
import * as users from './service.js';

export const usersRouter = Router();

const meta = (req: AuditRequest) => ({ ...auditMeta(req), actorId: req.user!.id });
const view = [requireAuth(), requirePermission('admin.users.view')];
const manage = [requireAuth(), requirePermission('admin.users.manage')];

// Staff names only (no username, roles or contact), so any signed-in user may ask: screens show "received by".
usersRouter.get('/users/names', requireAuth(), validate({ query: UserNamesQuery }), async (req, res) => {
  const names = await users.userNames(req.query.ids);
  res.json({ items: [...names].map(([id, name]) => ({ id, name })) });
});

usersRouter.get('/admin/users', ...view, validate({ query: ListUsersQuery }), async (req, res) => {
  res.json(await users.listUsers(req.query));
});

usersRouter.post('/admin/users', ...manage, validate({ body: CreateUserBody }), async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.status(201).json(await users.createUser(req.body, meta(req)));
});

usersRouter.patch(
  '/admin/users/:id',
  ...manage,
  validate({ params: UserIdParams, body: UpdateUserBody }),
  async (req, res) => {
    res.json(await users.updateUser(req.params.id, req.body, meta(req)));
  },
);

usersRouter.post(
  '/admin/users/:id/deactivate',
  ...manage,
  validate({ params: UserIdParams }),
  async (req, res) => {
    res.json(await users.setActive(req.params.id, false, meta(req)));
  },
);

usersRouter.post(
  '/admin/users/:id/activate',
  ...manage,
  validate({ params: UserIdParams }),
  async (req, res) => {
    res.json(await users.setActive(req.params.id, true, meta(req)));
  },
);

usersRouter.post(
  '/admin/users/:id/reset-password',
  ...manage,
  validate({ params: UserIdParams }),
  async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(await users.resetPassword(req.params.id, meta(req)));
  },
);

usersRouter.put(
  '/admin/users/:id/roles',
  ...manage,
  validate({ params: UserIdParams, body: SetRolesBody }),
  async (req, res) => {
    res.json(await users.setRoles(req.params.id, req.body.roles, meta(req)));
  },
);

usersRouter.get('/admin/roles', ...view, async (_req, res) => {
  res.json(await users.listRoles());
});
