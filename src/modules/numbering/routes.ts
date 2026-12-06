import { Router } from 'express';
import { type AuditRequest, auditMeta } from '../../lib/audit.js';
import { requireAuth, requirePermission } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { DocTypeParams, UpdateNumberingFormat } from './schemas.js';
import * as numbering from './service.js';

export const numberingRouter = Router();
const guard = [requireAuth(), requirePermission('admin.settings.manage')];
const meta = (req: AuditRequest) => ({ ...auditMeta(req), actorId: req.user!.id });

numberingRouter.get('/numbering-formats', ...guard, async (_req, res) => {
  res.json(await numbering.listFormats());
});
numberingRouter.put(
  '/numbering-formats/:docType',
  ...guard,
  validate({ params: DocTypeParams, body: UpdateNumberingFormat }),
  async (req, res) => {
    res.json(await numbering.updateFormat(req.params.docType, req.body, meta(req)));
  },
);
