import { type NextFunction, type Request, type Response, Router } from 'express';
import { type AuditRequest, auditMeta } from '../../lib/audit.js';
import { forbidden } from '../../lib/errors.js';
import { requireAuth, requirePermission } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { hasPermission } from '../auth/permissions.js';
import { prescriptionPdf } from './pdf.js';
import * as S from './schemas.js';
import * as emr from './service.js';

export const emrRouter = Router();

const meta = (req: AuditRequest) => ({ ...auditMeta(req), actorId: req.user!.id });
/** The signed-in user and whether they may sign other doctors' visits (emr.sign.any). */
const actor = async (req: Pick<Request, 'user'>): Promise<emr.Actor> => ({
  id: req.user!.id,
  canSignAny: await hasPermission(req.user!.roles, 'emr.sign.any'),
});
const can = (code: string) => [requireAuth(), requirePermission(code)];
/** Vitals are taken by the nurse (nursing.vitals.record) or by the doctor (emr.write). */
const vitalsGuard = [
  requireAuth(),
  async (req: Request, _res: Response, next: NextFunction) => {
    const roles = req.user!.roles;
    if ((await hasPermission(roles, 'nursing.vitals.record')) || (await hasPermission(roles, 'emr.write'))) {
      return next();
    }
    next(forbidden('PERMISSION_DENIED', 'You do not have permission "nursing.vitals.record".'));
  },
];

emrRouter.post(
  '/emr/visits/:visitId/vitals',
  ...vitalsGuard,
  validate({ params: S.VisitParams, body: S.RecordVitals }),
  async (req, res) => {
    res.status(201).json(await emr.recordVitals(req.params.visitId, req.body, meta(req)));
  },
);
emrRouter.get(
  '/emr/visits/:visitId/summary',
  ...can('emr.view'),
  validate({ params: S.VisitParams }),
  async (req, res) => {
    res.json(await emr.visitSummary(req.params.visitId, await actor(req)));
  },
);

emrRouter.put(
  '/emr/visits/:visitId/note',
  ...can('emr.write'),
  validate({ params: S.VisitParams, body: S.SaveNote }),
  async (req, res) => {
    res.json(await emr.saveNote(req.params.visitId, req.body, meta(req)));
  },
);
emrRouter.post(
  '/emr/visits/:visitId/note/sign',
  ...can('emr.sign'),
  validate({ params: S.VisitParams }),
  async (req, res) => {
    res.json(await emr.signNote(req.params.visitId, await actor(req), meta(req)));
  },
);
emrRouter.post(
  '/emr/visits/:visitId/note/addenda',
  ...can('emr.sign'),
  validate({ params: S.VisitParams, body: S.AddAddendum }),
  async (req, res) => {
    res.status(201).json(await emr.addAddendum(req.params.visitId, req.body, await actor(req), meta(req)));
  },
);

emrRouter.put(
  '/emr/visits/:visitId/prescription',
  ...can('emr.prescribe'),
  validate({ params: S.VisitParams, body: S.SavePrescription }),
  async (req, res) => {
    res.json(await emr.savePrescription(req.params.visitId, req.body, meta(req)));
  },
);
emrRouter.post(
  '/emr/visits/:visitId/prescription/sign',
  ...can('emr.sign'),
  validate({ params: S.VisitParams }),
  async (req, res) => {
    res.json(await emr.signPrescription(req.params.visitId, await actor(req), meta(req)));
  },
);
emrRouter.get(
  '/emr/prescriptions/:id/pdf',
  ...can('emr.view'),
  validate({ params: S.IdParams, query: S.PdfQuery }),
  async (req, res) => {
    const { name, pdf } = await prescriptionPdf(req.params.id, req.query.size);
    res
      .type('application/pdf')
      .setHeader('Content-Disposition', `inline; filename="${name.replace(/[^A-Za-z0-9-]/g, '_')}.pdf"`)
      .send(pdf);
  },
);
emrRouter.get('/emr/drugs', ...can('emr.prescribe'), validate({ query: S.DrugQuery }), async (req, res) => {
  res.json(await emr.searchDrugs(req.query));
});

emrRouter.get(
  '/emr/patients/:patientId/history',
  ...can('emr.view'),
  validate({ params: S.PatientParams, query: S.HistoryQuery }),
  async (req, res) => {
    res.json(await emr.patientHistory(req.params.patientId, req.query));
  },
);

emrRouter.get(
  '/emr/templates',
  ...can('emr.write'),
  validate({ query: S.TemplateListQuery }),
  async (req, res) => {
    res.json(await emr.listTemplates(req.user!.id, req.query));
  },
);
emrRouter.post(
  '/emr/templates',
  ...can('emr.write'),
  validate({ body: S.CreateTemplate }),
  async (req, res) => {
    res.status(201).json(await emr.createTemplate(req.body, meta(req)));
  },
);
emrRouter.patch(
  '/emr/templates/:id',
  ...can('emr.write'),
  validate({ params: S.IdParams, body: S.UpdateTemplate }),
  async (req, res) => {
    res.json(await emr.updateTemplate(req.params.id, req.body, meta(req)));
  },
);
