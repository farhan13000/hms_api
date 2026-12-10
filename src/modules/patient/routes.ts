import { Router } from 'express';
import { type AuditRequest, auditMeta } from '../../lib/audit.js';
import { requireAuth, requirePermission } from '../../middleware/auth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate } from '../../middleware/validate.js';
import { hasPermission } from '../auth/permissions.js';
import { patientCardPdf } from './card.js';
import * as S from './schemas.js';
import * as patients from './service.js';

export const patientRouter = Router();

const meta = (req: AuditRequest) => ({ ...auditMeta(req), actorId: req.user!.id });
const view = [requireAuth(), requirePermission('patient.view')];
const create = [requireAuth(), requirePermission('patient.create')];
const edit = [requireAuth(), requirePermission('patient.edit')];
const merge = [requireAuth(), requirePermission('patient.merge')];

// Static paths before "/patients/:id" so "search" is never taken for an id.
patientRouter.get('/patients/search', ...view, validate({ query: S.SearchQuery }), async (req, res) => {
  res.json(await patients.searchPatients(req.query.q));
});
patientRouter.post(
  '/patients/duplicate-check',
  ...create,
  validate({ body: S.DuplicateCheck }),
  async (req, res) => {
    res.json(await patients.checkDuplicates(req.body));
  },
);
patientRouter.post(
  '/patients',
  ...create,
  idempotency(),
  validate({ body: S.CreatePatient }),
  async (req, res) => {
    res.status(201).json(await patients.createPatient(req.body, meta(req)));
  },
);
patientRouter.get('/patients/:id', ...view, validate({ params: S.IdParams }), async (req, res) => {
  res.json(await patients.getPatient(req.params.id));
});
patientRouter.patch(
  '/patients/:id',
  ...edit,
  validate({ params: S.IdParams, body: S.UpdatePatient }),
  async (req, res) => {
    const canEditSensitive = await hasPermission(req.user!.roles, 'patient.edit_sensitive');
    res.json(await patients.updatePatient(req.params.id, req.body, meta(req), { canEditSensitive }));
  },
);
patientRouter.post(
  '/patients/:id/merge',
  ...merge,
  validate({ params: S.IdParams, body: S.MergePatients }),
  async (req, res) => {
    res.json(await patients.mergePatients(req.params.id, req.body, meta(req)));
  },
);
patientRouter.get('/patients/:id/card', ...view, validate({ params: S.IdParams }), async (req, res) => {
  const { uhid, pdf } = await patientCardPdf(req.params.id);
  res
    .type('application/pdf')
    .setHeader('Content-Disposition', `inline; filename="card-${uhid.replace(/[^A-Za-z0-9-]/g, '_')}.pdf"`)
    .send(pdf);
});
patientRouter.post(
  '/patients/:id/alerts',
  ...edit,
  validate({ params: S.IdParams, body: S.CreateAlert }),
  async (req, res) => {
    res.status(201).json(await patients.addAlert(req.params.id, req.body, meta(req)));
  },
);
patientRouter.post(
  '/patients/:id/alerts/:alertId/deactivate',
  ...edit,
  validate({ params: S.AlertParams }),
  async (req, res) => {
    res.json(await patients.deactivateAlert(req.params.id, req.params.alertId, meta(req)));
  },
);
