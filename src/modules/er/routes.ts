// Emergency (A19): thin routes over service (visits, triage, treatment, disposition, board, pre-alerts),
// mlc-service and code-service. Paths and schemas: schemas.ts.
//
// Permissions: er.register (desk + triage nurse), er.triage, er.treat (treatment, notes), er.disposition (doctor:
// take the patient, close the visit), er.mlc (MLC, privacy tier 3), er.master.manage (bays), code.activate (any
// clinical staff), code.record (the recorder).
import { Router, type NextFunction, type Request, type Response } from 'express';
import { type AuditRequest, auditMeta } from '../../lib/audit.js';
import { forbidden } from '../../lib/errors.js';
import { requireAuth, requirePermission } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { hasPermission } from '../auth/permissions.js';
import * as codes from './code-service.js';
import * as mlc from './mlc-service.js';
import * as S from './schemas.js';
import * as er from './service.js';

export const erRouter = Router();

const meta = (req: AuditRequest) => ({ ...auditMeta(req), actorId: req.user!.id });
const can = (code: string) => [requireAuth(), requirePermission(code)];
const canAny = (...permissions: string[]) => [
  requireAuth(),
  async (req: Pick<Request, 'user'>, _res: Response, next: NextFunction) => {
    for (const code of permissions) if (await hasPermission(req.user!.roles, code)) return next();
    next(forbidden('PERMISSION_DENIED', `You do not have permission "${permissions[0]}".`));
  },
];
const r = erRouter;

// ---- bays ----------------------------------------------------------------------------------------------------------
r.get('/er/bays', ...can('er.view'), validate({ query: S.BayListQuery }), async (req, res) => {
  res.json(await er.listBays(req.query));
});
r.post('/er/bays', ...can('er.master.manage'), validate({ body: S.CreateBay }), async (req, res) => {
  res.status(201).json(await er.createBay(req.body, meta(req)));
});
r.patch(
  '/er/bays/:id',
  ...can('er.master.manage'),
  validate({ params: S.IdParams, body: S.UpdateBay }),
  async (req, res) => {
    res.json(await er.updateBay(req.params.id, req.body, meta(req)));
  },
);

// ---- visits --------------------------------------------------------------------------------------------------------
r.post('/er/visits', ...can('er.register'), validate({ body: S.CreateVisit }), async (req, res) => {
  res.status(201).json(await er.createVisit(req.body, meta(req)));
});
r.get('/er/visits', ...can('er.view'), validate({ query: S.VisitListQuery }), async (req, res) => {
  res.json(await er.listVisits(req.query));
});
r.get('/er/visits/:id', ...can('er.view'), validate({ params: S.IdParams }), async (req, res) => {
  res.json(await er.getVisit(req.params.id));
});
r.patch(
  '/er/visits/:id',
  ...canAny('er.triage', 'er.treat'),
  validate({ params: S.IdParams, body: S.UpdateVisit }),
  async (req, res) => {
    res.json(await er.updateVisit(req.params.id, req.body, meta(req)));
  },
);
r.post('/er/triage/preview', ...can('er.triage'), validate({ body: S.EsiPreview }), (req, res) => {
  res.json(er.previewEsi(req.body));
});
r.post(
  '/er/visits/:id/triage',
  ...can('er.triage'),
  validate({ params: S.IdParams, body: S.TriageInput }),
  async (req, res) => {
    res.status(201).json(await er.triage(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/er/visits/:id/take',
  ...can('er.disposition'),
  validate({ params: S.IdParams }),
  async (req, res) => {
    res.json(await er.take(req.params.id, meta(req)));
  },
);
r.post(
  '/er/visits/:id/treatments',
  ...can('er.treat'),
  validate({ params: S.IdParams, body: S.CreateTreatment }),
  async (req, res) => {
    res.status(201).json(await er.addTreatment(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/er/visits/:id/notes',
  ...can('er.treat'),
  validate({ params: S.IdParams, body: S.CreateNote }),
  async (req, res) => {
    res.status(201).json(await er.addNote(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/er/visits/:id/disposition',
  ...can('er.disposition'),
  validate({ params: S.IdParams, body: S.DispositionInput }),
  async (req, res) => {
    res.json(await er.dispose(req.params.id, req.body, meta(req)));
  },
);

// ---- board + pre-alerts --------------------------------------------------------------------------------------------
r.get('/er/board', ...can('er.view'), async (_req, res) => {
  res.json(await er.board());
});
r.get('/er/pre-alerts', ...can('er.view'), async (_req, res) => {
  res.json(await er.listPreAlerts());
});
r.post('/er/pre-alerts', ...can('er.register'), validate({ body: S.CreatePreAlert }), async (req, res) => {
  res.status(201).json(await er.createPreAlert(req.body, meta(req)));
});
r.post(
  '/er/pre-alerts/:id/cancel',
  ...can('er.register'),
  validate({ params: S.IdParams, body: S.CancelBody }),
  async (req, res) => {
    res.json(await er.cancelPreAlert(req.params.id, req.body, meta(req)));
  },
);

// ---- MLC (privacy tier 3: er.mlc only) -----------------------------------------------------------------------------
r.post(
  '/er/visits/:id/mlc',
  ...can('er.mlc'),
  validate({ params: S.IdParams, body: S.CreateMlc }),
  async (req, res) => {
    res.status(201).json(await mlc.createMlc(req.params.id, req.body, meta(req)));
  },
);
r.get('/er/mlc', ...can('er.mlc'), validate({ query: S.MlcListQuery }), async (req, res) => {
  res.json(await mlc.listMlc(req.query));
});
r.get('/er/mlc/:id', ...can('er.mlc'), validate({ params: S.IdParams }), async (req, res) => {
  res.json(await mlc.getMlc(req.params.id));
});
r.patch(
  '/er/mlc/:id',
  ...can('er.mlc'),
  validate({ params: S.IdParams, body: S.UpdateMlc }),
  async (req, res) => {
    res.json(await mlc.updateMlc(req.params.id, req.body, meta(req)));
  },
);
r.post('/er/mlc/:id/sign', ...can('er.mlc'), validate({ params: S.IdParams }), async (req, res) => {
  res.json(await mlc.signMlc(req.params.id, meta(req)));
});
r.post(
  '/er/mlc/:id/addenda',
  ...can('er.mlc'),
  validate({ params: S.IdParams, body: S.MlcAddendumInput }),
  async (req, res) => {
    res.status(201).json(await mlc.addAddendum(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/er/mlc/:id/evidence',
  ...can('er.mlc'),
  validate({ params: S.IdParams, body: S.EvidenceInput }),
  async (req, res) => {
    res.status(201).json(await mlc.addEvidence(req.params.id, req.body, meta(req)));
  },
);

// ---- codes ---------------------------------------------------------------------------------------------------------
r.post('/codes', ...can('code.activate'), validate({ body: S.ActivateCode }), async (req, res) => {
  res.status(201).json(await codes.activateCode(req.body, meta(req)));
});
r.get(
  '/codes',
  ...canAny('code.activate', 'code.record', 'er.view'),
  validate({ query: S.CodeListQuery }),
  async (req, res) => {
    res.json(await codes.listCodes(req.query));
  },
);
r.get(
  '/codes/:id',
  ...canAny('code.activate', 'code.record', 'er.view'),
  validate({ params: S.IdParams }),
  async (req, res) => {
    res.json(await codes.getCode(req.params.id));
  },
);
r.post(
  '/codes/:id/events',
  ...can('code.record'),
  validate({ params: S.IdParams, body: S.CodeEventInput }),
  async (req, res) => {
    res.status(201).json(await codes.addCodeEvent(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/codes/:id/close',
  ...can('code.record'),
  validate({ params: S.IdParams, body: S.CloseCode }),
  async (req, res) => {
    res.json(await codes.closeCode(req.params.id, req.body, meta(req)));
  },
);
