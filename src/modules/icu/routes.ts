// ICU (A21): thin routes over service.ts. Paths and schemas: schemas.ts.
//
// Permissions: icu.view (board, stays, flowsheet, SOFA preview, alarms, report), icu.chart.write (values, verify /
// artefact, devices, infusions), icu.admit (start a stay, weight / code status / phase), icu.rounds (SOFA snapshot,
// bundles, daily goals), icu.alarm (acknowledge, escalate), icu.family (family updates), icu.transfer (transfer out).
import { Router } from 'express';
import { type AuditRequest, auditMeta } from '../../lib/audit.js';
import { requireAuth, requirePermission } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import * as S from './schemas.js';
import * as icu from './service.js';

export const icuRouter = Router();

const meta = (req: AuditRequest) => ({ ...auditMeta(req), actorId: req.user!.id });
const can = (code: string) => [requireAuth(), requirePermission(code)];
const r = icuRouter;
const id = { params: S.IdParams };

r.get('/icu/params', ...can('icu.view'), (_req, res) => {
  res.json(icu.listParams());
});
r.get('/icu/board', ...can('icu.view'), validate({ query: S.BoardQuery }), async (req, res) => {
  res.json(await icu.board(req.query));
});

// ---- stays ---------------------------------------------------------------------------------------------------------
r.post('/icu/stays', ...can('icu.admit'), validate({ body: S.StartStay }), async (req, res) => {
  res.status(201).json(await icu.startStay(req.body, meta(req)));
});
r.get('/icu/stays', ...can('icu.view'), validate({ query: S.StayListQuery }), async (req, res) => {
  res.json(await icu.listStays(req.query));
});
r.get('/icu/stays/:id', ...can('icu.view'), validate(id), async (req, res) => {
  res.json(await icu.getStay(req.params.id));
});
r.patch('/icu/stays/:id', ...can('icu.admit'), validate({ ...id, body: S.UpdateStay }), async (req, res) => {
  res.json(await icu.updateStay(req.params.id, req.body, meta(req)));
});

// ---- flowsheet -----------------------------------------------------------------------------------------------------
r.get('/icu/stays/:id/flowsheet', ...can('icu.view'), validate({ ...id, query: S.FlowsheetQuery }), async (req, res) => {
  res.json(await icu.flowsheet(req.params.id, req.query));
});
r.post(
  '/icu/stays/:id/flowsheet',
  ...can('icu.chart.write'),
  validate({ ...id, body: S.RecordValues }),
  async (req, res) => {
    res.status(201).json(await icu.recordValues(req.params.id, req.body, meta(req)));
  },
);
r.patch('/icu/flowsheet/:id', ...can('icu.chart.write'), validate({ ...id, body: S.EditValue }), async (req, res) => {
  res.json(await icu.editValue(req.params.id, req.body, meta(req)));
});
r.post('/icu/flowsheet/:id/verify', ...can('icu.chart.write'), validate(id), async (req, res) => {
  res.json(await icu.verifyValue(req.params.id, meta(req)));
});
r.post(
  '/icu/flowsheet/:id/artefact',
  ...can('icu.chart.write'),
  validate({ ...id, body: S.ArtefactInput }),
  async (req, res) => {
    res.json(await icu.markArtefact(req.params.id, req.body, meta(req)));
  },
);

// ---- devices and infusions -----------------------------------------------------------------------------------------
r.post('/icu/stays/:id/devices', ...can('icu.chart.write'), validate({ ...id, body: S.AddDevice }), async (req, res) => {
  res.status(201).json(await icu.addDevice(req.params.id, req.body, meta(req)));
});
r.post(
  '/icu/devices/:id/remove',
  ...can('icu.chart.write'),
  validate({ ...id, body: S.RemoveDevice }),
  async (req, res) => {
    res.json(await icu.removeDevice(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/icu/stays/:id/infusions',
  ...can('icu.chart.write'),
  validate({ ...id, body: S.StartInfusion }),
  async (req, res) => {
    res.status(201).json(await icu.startInfusion(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/icu/infusions/:id/rate',
  ...can('icu.chart.write'),
  validate({ ...id, body: S.InfusionRate }),
  async (req, res) => {
    res.json(await icu.changeRate(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/icu/infusions/:id/stop',
  ...can('icu.chart.write'),
  validate({ ...id, body: S.StopInfusion }),
  async (req, res) => {
    res.json(await icu.stopInfusion(req.params.id, req.body, meta(req)));
  },
);

// ---- scores and rounds ---------------------------------------------------------------------------------------------
r.get('/icu/stays/:id/sofa', ...can('icu.view'), validate({ ...id, query: S.SofaQuery }), async (req, res) => {
  res.json(await icu.computeSofa(req.params.id, req.query.at));
});
r.post('/icu/stays/:id/sofa', ...can('icu.rounds'), validate(id), async (req, res) => {
  res.status(201).json(await icu.saveSofa(req.params.id, meta(req)));
});
r.post('/icu/stays/:id/bundles', ...can('icu.rounds'), validate({ ...id, body: S.SaveBundle }), async (req, res) => {
  res.json(await icu.saveBundle(req.params.id, req.body, meta(req)));
});
r.put('/icu/stays/:id/goals', ...can('icu.rounds'), validate({ ...id, body: S.SaveGoals }), async (req, res) => {
  res.json(await icu.saveGoals(req.params.id, req.body, meta(req)));
});

// ---- alarms --------------------------------------------------------------------------------------------------------
r.get('/icu/alarms', ...can('icu.view'), validate({ query: S.AlarmQuery }), async (req, res) => {
  res.json(await icu.listAlarms(req.query));
});
r.post('/icu/alarms/escalate', ...can('icu.alarm'), async (_req, res) => {
  res.json(await icu.escalateDue());
});
r.post('/icu/alarms/:id/ack', ...can('icu.alarm'), validate({ ...id, body: S.AckAlarm }), async (req, res) => {
  res.json(await icu.ackAlarm(req.params.id, req.body, meta(req)));
});

// ---- family, transfer out, report ----------------------------------------------------------------------------------
r.post(
  '/icu/stays/:id/family-updates',
  ...can('icu.family'),
  validate({ ...id, body: S.FamilyInput }),
  async (req, res) => {
    res.status(201).json(await icu.addFamilyUpdate(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/icu/stays/:id/transfer-out',
  ...can('icu.transfer'),
  validate({ ...id, body: S.TransferOut }),
  async (req, res) => {
    res.json(await icu.transferOut(req.params.id, req.body, meta(req)));
  },
);
r.get('/icu/reports/bundles', ...can('icu.view'), validate({ query: S.ReportQuery }), async (req, res) => {
  res.json(await icu.bundleReport(req.query));
});
