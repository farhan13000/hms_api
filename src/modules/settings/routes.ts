import { Router } from 'express';
import { type AuditRequest, auditMeta } from '../../lib/audit.js';
import { requireAuth, requirePermission } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { SettingKeyParams, UpdateSettingBody } from './schemas.js';
import * as settings from './service.js';

export const settingsRouter = Router();
const guard = [requireAuth(), requirePermission('admin.settings.manage')];
const meta = (req: AuditRequest) => ({ ...auditMeta(req), actorId: req.user!.id });

settingsRouter.get('/settings', ...guard, async (_req, res) => {
  res.json(await settings.listSettings());
});
settingsRouter.put(
  '/settings/:key',
  ...guard,
  validate({ params: SettingKeyParams, body: UpdateSettingBody }),
  async (req, res) => {
    res.json(await settings.updateSetting(req.params.key, req.body.value, meta(req)));
  },
);
