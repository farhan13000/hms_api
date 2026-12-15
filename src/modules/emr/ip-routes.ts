import { type NextFunction, type Request, type Response, Router } from 'express';
import { type AuditRequest, auditMeta } from '../../lib/audit.js';
import { forbidden } from '../../lib/errors.js';
import { requireAuth, requirePermission } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { hasPermission } from '../auth/permissions.js';
import { deathRecordPdf, dischargeSummaryPdf } from './ip-pdf.js';
import * as S from './ip-schemas.js';
import * as ip from './ip-service.js';

export const emrInpatientRouter = Router();

const meta = (req: AuditRequest) => ({ ...auditMeta(req), actorId: req.user!.id });
const actor = async (req: Pick<Request, 'user'>): Promise<ip.Actor> => ({
  id: req.user!.id,
  canPrescribe: await hasPermission(req.user!.roles, 'emr.prescribe'),
  canSignAny: await hasPermission(req.user!.roles, 'emr.sign.any'),
});
const can = (code: string) => [requireAuth(), requirePermission(code)];
/** Any one of the permissions. */
const canAny = (...codes: string[]) => [
  requireAuth(),
  async (req: Request, _res: Response, next: NextFunction) => {
    for (const code of codes) if (await hasPermission(req.user!.roles, code)) return next();
    next(forbidden('PERMISSION_DENIED', `You do not have permission "${codes[0]}".`));
  },
];
const sendPdf = (res: Response, name: string, pdf: Buffer) =>
  res
    .type('application/pdf')
    .setHeader('Content-Disposition', `inline; filename="${name.replace(/[^A-Za-z0-9-]/g, '_')}.pdf"`)
    .send(pdf);

// ---- orders -----------------------------------------------------------------------------------------------------
emrInpatientRouter.post(
  '/emr/admissions/:admissionId/orders',
  ...can('emr.write'),
  validate({ params: S.AdmissionParams, body: S.CreateOrder }),
  async (req, res) => {
    res.status(201).json(await ip.createOrder(req.params.admissionId, req.body, await actor(req), meta(req)));
  },
);
emrInpatientRouter.get(
  '/emr/admissions/:admissionId/orders',
  ...canAny('emr.view', 'nursing.view'),
  validate({ params: S.AdmissionParams, query: S.OrderListQuery }),
  async (req, res) => {
    res.json(await ip.listOrders(req.params.admissionId, req.query));
  },
);
emrInpatientRouter.post(
  '/emr/orders/:id/stop',
  ...can('emr.write'),
  validate({ params: S.IdParams, body: S.StopOrder }),
  async (req, res) => {
    res.json(await ip.stopOrder(req.params.id, req.body, await actor(req), meta(req)));
  },
);
emrInpatientRouter.post(
  '/emr/orders/:id/complete',
  ...can('emr.write'),
  validate({ params: S.IdParams }),
  async (req, res) => {
    res.json(await ip.completeOrder(req.params.id, meta(req)));
  },
);

// ---- IP notes ---------------------------------------------------------------------------------------------------
emrInpatientRouter.post(
  '/emr/admissions/:admissionId/notes',
  ...can('emr.write'),
  validate({ params: S.AdmissionParams, body: S.CreateIpNote }),
  async (req, res) => {
    res.status(201).json(await ip.createIpNote(req.params.admissionId, req.body, meta(req)));
  },
);
emrInpatientRouter.get(
  '/emr/admissions/:admissionId/notes',
  ...can('emr.view'),
  validate({ params: S.AdmissionParams, query: S.IpNoteListQuery }),
  async (req, res) => {
    res.json(await ip.listIpNotes(req.params.admissionId, req.query));
  },
);
emrInpatientRouter.patch(
  '/emr/ip-notes/:id',
  ...can('emr.write'),
  validate({ params: S.IdParams, body: S.UpdateIpNote }),
  async (req, res) => {
    res.json(await ip.updateIpNote(req.params.id, req.body, meta(req)));
  },
);
emrInpatientRouter.post(
  '/emr/ip-notes/:id/sign',
  ...can('emr.sign'),
  validate({ params: S.IdParams }),
  async (req, res) => {
    res.json(await ip.signIpNote(req.params.id, meta(req)));
  },
);
emrInpatientRouter.post(
  '/emr/ip-notes/:id/addenda',
  ...can('emr.sign'),
  validate({ params: S.IdParams, body: S.AddAddendum }),
  async (req, res) => {
    res.status(201).json(await ip.addIpNoteAddendum(req.params.id, req.body, meta(req)));
  },
);

// ---- discharge summary ------------------------------------------------------------------------------------------
const ds = '/emr/admissions/:admissionId/discharge-summary';
emrInpatientRouter.get(ds, ...can('emr.view'), validate({ params: S.AdmissionParams }), async (req, res) => {
  res.json(await ip.getDischargeSummary(req.params.admissionId));
});
emrInpatientRouter.post(
  ds,
  ...can('emr.write'),
  validate({ params: S.AdmissionParams }),
  async (req, res) => {
    res.json(await ip.startDischargeSummary(req.params.admissionId, meta(req)));
  },
);
emrInpatientRouter.put(
  ds,
  ...can('emr.write'),
  validate({ params: S.AdmissionParams, body: S.SaveDischargeSummary }),
  async (req, res) => {
    res.json(await ip.saveDischargeSummary(req.params.admissionId, req.body, meta(req)));
  },
);
emrInpatientRouter.post(
  `${ds}/sign`,
  ...can('emr.sign'),
  validate({ params: S.AdmissionParams }),
  async (req, res) => {
    res.json(await ip.signDischargeSummary(req.params.admissionId, await actor(req), meta(req)));
  },
);
emrInpatientRouter.post(
  `${ds}/addenda`,
  ...can('emr.sign'),
  validate({ params: S.AdmissionParams, body: S.AddAddendum }),
  async (req, res) => {
    res
      .status(201)
      .json(await ip.addSummaryAddendum(req.params.admissionId, req.body, await actor(req), meta(req)));
  },
);
emrInpatientRouter.get(
  `${ds}/pdf`,
  ...can('emr.view'),
  validate({ params: S.AdmissionParams, query: S.PdfQuery }),
  async (req, res) => {
    const { name, pdf } = await dischargeSummaryPdf(req.params.admissionId);
    sendPdf(res, name, pdf);
  },
);

// ---- death record -----------------------------------------------------------------------------------------------
const dr = '/emr/admissions/:admissionId/death-record';
emrInpatientRouter.get(dr, ...can('emr.view'), validate({ params: S.AdmissionParams }), async (req, res) => {
  res.json(await ip.getDeathRecord(req.params.admissionId));
});
emrInpatientRouter.put(
  dr,
  ...can('emr.write'),
  validate({ params: S.AdmissionParams, body: S.SaveDeathRecord }),
  async (req, res) => {
    res.json(await ip.saveDeathRecord(req.params.admissionId, req.body, meta(req)));
  },
);
emrInpatientRouter.post(
  `${dr}/submit`,
  ...can('emr.sign'),
  validate({ params: S.AdmissionParams }),
  async (req, res) => {
    res.json(await ip.submitDeathRecord(req.params.admissionId, meta(req)));
  },
);
emrInpatientRouter.post(
  `${dr}/approve`,
  ...can('emr.death.approve'),
  validate({ params: S.AdmissionParams }),
  async (req, res) => {
    res.json(await ip.approveDeathRecord(req.params.admissionId, meta(req)));
  },
);
emrInpatientRouter.post(
  `${dr}/return`,
  ...can('emr.death.approve'),
  validate({ params: S.AdmissionParams, body: S.ReturnDeathRecord }),
  async (req, res) => {
    res.json(await ip.returnDeathRecord(req.params.admissionId, req.body, meta(req)));
  },
);
emrInpatientRouter.get(
  `${dr}/pdf`,
  ...can('emr.view'),
  validate({ params: S.AdmissionParams }),
  async (req, res) => {
    const { name, pdf } = await deathRecordPdf(req.params.admissionId);
    sendPdf(res, name, pdf);
  },
);
