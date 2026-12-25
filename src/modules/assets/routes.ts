// Assets (A22): thin routes over service.ts. Paths and schemas: schemas.ts.
//
// Permissions: assets.view (register, tickets, PPM due, uptime), assets.manage (register, plans),
// assets.ticket (report a breakdown: every clinical role), assets.maintenance (attend / resolve / cancel tickets,
// make PPM jobs, propose condemnation), assets.condemn (approve condemnation, disposal).
import { Router } from 'express';
import { type AuditRequest, auditMeta } from '../../lib/audit.js';
import { requireAuth, requirePermission } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { labelsPdf } from './pdf.js';
import * as S from './schemas.js';
import * as assets from './service.js';

export const assetsRouter = Router();

const meta = (req: AuditRequest) => ({ ...auditMeta(req), actorId: req.user!.id });
const can = (code: string) => [requireAuth(), requirePermission(code)];
const r = assetsRouter;
const id = { params: S.IdParams };

// fixed paths first, so "/assets/tickets" is not read as an asset id
r.get('/assets/labels.pdf', ...can('assets.view'), validate({ query: S.LabelsQuery }), async (req, res) => {
  const pdf = await labelsPdf(req.query.ids);
  res
    .type('application/pdf')
    .setHeader('Content-Disposition', 'inline; filename="asset-labels.pdf"')
    .send(pdf);
});
r.get('/assets/lookup', ...can('assets.ticket'), validate({ query: S.LookupQuery }), async (req, res) => {
  res.json(await assets.lookupAsset(req.query.tag));
});
r.get('/assets/tickets', ...can('assets.view'), validate({ query: S.TicketListQuery }), async (req, res) => {
  res.json(await assets.listTickets(req.query));
});
r.post(
  '/assets/tickets/:id/respond',
  ...can('assets.maintenance'),
  validate({ ...id, body: S.Respond }),
  async (req, res) => {
    res.json(await assets.respondTicket(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/assets/tickets/:id/resolve',
  ...can('assets.maintenance'),
  validate({ ...id, body: S.Resolve }),
  async (req, res) => {
    res.json(await assets.resolveTicket(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/assets/tickets/:id/cancel',
  ...can('assets.maintenance'),
  validate({ ...id, body: S.CancelTicket }),
  async (req, res) => {
    res.json(await assets.cancelTicket(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/assets/ppm/generate',
  ...can('assets.maintenance'),
  validate({ body: S.GeneratePpm }),
  async (req, res) => {
    res.status(201).json(await assets.generatePpm(req.body, meta(req)));
  },
);
r.get('/assets/ppm/due', ...can('assets.view'), validate({ query: S.DueQuery }), async (req, res) => {
  res.json(await assets.ppmDue(req.query));
});
r.get(
  '/assets/reports/uptime',
  ...can('assets.view'),
  validate({ query: S.UptimeQuery }),
  async (req, res) => {
    res.json(await assets.uptimeReport(req.query));
  },
);
r.patch(
  '/assets/plans/:id',
  ...can('assets.manage'),
  validate({ ...id, body: S.UpdatePlan }),
  async (req, res) => {
    res.json(await assets.updatePlan(req.params.id, req.body, meta(req)));
  },
);

// ---- register -------------------------------------------------------------------------------------------------------
r.get('/assets', ...can('assets.view'), validate({ query: S.AssetListQuery }), async (req, res) => {
  res.json(await assets.listAssets(req.query));
});
r.post('/assets', ...can('assets.manage'), validate({ body: S.CreateAsset }), async (req, res) => {
  res.status(201).json(await assets.createAsset(req.body, meta(req)));
});
r.get('/assets/:id', ...can('assets.view'), validate(id), async (req, res) => {
  res.json(await assets.getAsset(req.params.id));
});
r.patch(
  '/assets/:id',
  ...can('assets.manage'),
  validate({ ...id, body: S.UpdateAsset }),
  async (req, res) => {
    res.json(await assets.updateAsset(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/assets/:id/plans',
  ...can('assets.manage'),
  validate({ ...id, body: S.AddPlan }),
  async (req, res) => {
    res.status(201).json(await assets.addPlan(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/assets/:id/tickets',
  ...can('assets.ticket'),
  validate({ ...id, body: S.RaiseTicket }),
  async (req, res) => {
    res.status(201).json(await assets.raiseTicket(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/assets/:id/condemn',
  ...can('assets.maintenance'),
  validate({ ...id, body: S.Condemn }),
  async (req, res) => {
    res.json(await assets.proposeCondemn(req.params.id, req.body, meta(req)));
  },
);
r.post('/assets/:id/condemn/approve', ...can('assets.condemn'), validate(id), async (req, res) => {
  res.json(await assets.approveCondemn(req.params.id, meta(req)));
});
r.post(
  '/assets/:id/dispose',
  ...can('assets.condemn'),
  validate({ ...id, body: S.Dispose }),
  async (req, res) => {
    res.json(await assets.disposeAsset(req.params.id, req.body, meta(req)));
  },
);
