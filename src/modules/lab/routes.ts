// Laboratory (A16): thin routes over master-service, service (orders, samples), result-service (results, reports,
// critical calls) and qc-service. Paths and schemas: schemas.ts.
import { Router, type NextFunction, type Request, type Response } from 'express';
import { type AuditRequest, auditMeta } from '../../lib/audit.js';
import { forbidden } from '../../lib/errors.js';
import { requireAuth, requirePermission } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { hasPermission } from '../auth/permissions.js';
import * as master from './master-service.js';
import * as qc from './qc-service.js';
import * as results from './result-service.js';
import * as S from './schemas.js';
import * as lab from './service.js';

export const labRouter = Router();

const meta = (req: AuditRequest) => ({ ...auditMeta(req), actorId: req.user!.id });
const can = (code: string) => [requireAuth(), requirePermission(code)];
const canAny = (...codes: string[]) => [
  requireAuth(),
  async (req: Pick<Request, 'user'>, _res: Response, next: NextFunction) => {
    for (const code of codes) if (await hasPermission(req.user!.roles, code)) return next();
    next(forbidden('PERMISSION_DENIED', `You do not have permission "${codes[0]}".`));
  },
];
/** Lab staff see privacy tier 3 values; others only on their own orders (service.ts). */
const viewer = async (req: Pick<Request, 'user'>): Promise<lab.Viewer> => ({
  id: req.user!.id,
  labStaff:
    (await hasPermission(req.user!.roles, 'lab.result.enter')) ||
    (await hasPermission(req.user!.roles, 'lab.result.authorise')),
});
const r = labRouter;

// ---- masters -------------------------------------------------------------------------------------------------------
r.get('/lab/tests', ...can('lab.view'), validate({ query: S.TestListQuery }), async (req, res) => {
  res.json(await master.listTests(req.query));
});
r.post('/lab/tests', ...can('lab.master.manage'), validate({ body: S.CreateTest }), async (req, res) => {
  res.status(201).json(await master.createTest(req.body, meta(req)));
});
r.patch(
  '/lab/tests/:id',
  ...can('lab.master.manage'),
  validate({ params: S.IdParams, body: S.UpdateTest }),
  async (req, res) => {
    res.json(await master.updateTest(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/lab/tests/:id/ranges',
  ...can('lab.master.manage'),
  validate({ params: S.IdParams, body: S.CreateRange }),
  async (req, res) => {
    res.status(201).json(await master.addRange(req.params.id, req.body, meta(req)));
  },
);
r.patch(
  '/lab/ranges/:id',
  ...can('lab.master.manage'),
  validate({ params: S.IdParams, body: S.UpdateRange }),
  async (req, res) => {
    res.json(await master.setRangeActive(req.params.id, req.body, meta(req)));
  },
);
r.get(
  '/lab/panels',
  ...can('lab.view'),
  validate({ query: S.TestListQuery.pick({ includeInactive: true }) }),
  async (req, res) => {
    res.json(await master.listPanels(req.query.includeInactive));
  },
);
r.post('/lab/panels', ...can('lab.master.manage'), validate({ body: S.CreatePanel }), async (req, res) => {
  res.status(201).json(await master.createPanel(req.body, meta(req)));
});
r.patch(
  '/lab/panels/:id',
  ...can('lab.master.manage'),
  validate({ params: S.IdParams, body: S.UpdatePanel }),
  async (req, res) => {
    res.json(await master.updatePanel(req.params.id, req.body, meta(req)));
  },
);
r.get('/lab/analyzers', ...canAny('lab.view', 'lab.qc.enter'), async (_req, res) => {
  res.json(await master.listAnalyzers());
});
r.post(
  '/lab/analyzers',
  ...can('lab.master.manage'),
  validate({ body: S.CreateAnalyzer }),
  async (req, res) => {
    res.status(201).json(await master.createAnalyzer(req.body, meta(req)));
  },
);
r.patch(
  '/lab/analyzers/:id',
  ...can('lab.master.manage'),
  validate({ params: S.IdParams, body: S.UpdateAnalyzer }),
  async (req, res) => {
    res.json(await master.updateAnalyzer(req.params.id, req.body, meta(req)));
  },
);
r.get(
  '/lab/catalog',
  ...canAny('lab.order', 'lab.view'),
  validate({ query: S.CatalogQuery }),
  async (req, res) => {
    res.json(await master.catalog(req.query.search));
  },
);

// ---- orders and samples ------------------------------------------------------------------------------------------
r.get('/lab/orders', ...can('lab.view'), validate({ query: S.OrderListQuery }), async (req, res) => {
  res.json(await lab.listOrders(req.query));
});
r.post('/lab/orders', ...can('lab.order'), validate({ body: S.CreateOrder }), async (req, res) => {
  res.status(201).json(await lab.createOrder(req.body, await viewer(req), meta(req)));
});
r.get('/lab/orders/:id', ...can('lab.view'), validate({ params: S.IdParams }), async (req, res) => {
  res.json(await lab.getOrder(req.params.id, await viewer(req)));
});
r.post(
  '/lab/orders/:id/lines/:lineId/cancel',
  ...can('lab.order'),
  validate({ params: S.OrderLineParams, body: S.CancelLine }),
  async (req, res) => {
    res.json(
      await lab.cancelLine(req.params.id, req.params.lineId, req.body.reason, await viewer(req), meta(req)),
    );
  },
);
r.post(
  '/lab/orders/:id/labels',
  ...canAny('lab.sample.collect', 'lab.order'),
  validate({ params: S.IdParams }),
  async (req, res) => {
    res.json(await lab.makeLabels(req.params.id, await viewer(req), meta(req)));
  },
);
r.post(
  '/lab/samples/receive',
  ...can('lab.sample.receive'),
  validate({ body: S.Receive }),
  async (req, res) => {
    res.json(await lab.receive(req.body, meta(req)));
  },
);
r.post(
  '/lab/samples/:id/collect',
  ...can('lab.sample.collect'),
  validate({ params: S.IdParams, body: S.Collect }),
  async (req, res) => {
    res.json(await lab.collect(req.params.id, req.body, await viewer(req), meta(req)));
  },
);
r.post(
  '/lab/samples/:id/not-collected',
  ...can('lab.sample.collect'),
  validate({ params: S.IdParams, body: S.NotCollected }),
  async (req, res) => {
    res.json(await lab.notCollected(req.params.id, req.body.reason, await viewer(req), meta(req)));
  },
);
r.post(
  '/lab/samples/:id/reject',
  ...can('lab.sample.receive'),
  validate({ params: S.IdParams, body: S.Reject }),
  async (req, res) => {
    res.json(await lab.reject(req.params.id, req.body, await viewer(req), meta(req)));
  },
);
r.post(
  '/lab/samples/:id/aliquots',
  ...can('lab.sample.receive'),
  validate({ params: S.IdParams, body: S.Aliquot }),
  async (req, res) => {
    res.json(await lab.aliquot(req.params.id, req.body, await viewer(req), meta(req)));
  },
);

// ---- results, reports, critical values ------------------------------------------------------------------------
r.get(
  '/lab/worklist',
  ...canAny('lab.result.enter', 'lab.result.verify'),
  validate({ query: S.WorklistQuery }),
  async (req, res) => {
    res.json(await results.worklist(req.query));
  },
);
r.post('/lab/results', ...can('lab.result.enter'), validate({ body: S.EnterResults }), async (req, res) => {
  res.json(await results.enterResults(req.body, meta(req)));
});
r.post(
  '/lab/results/verify',
  ...can('lab.result.verify'),
  validate({ body: S.ResultIds }),
  async (req, res) => {
    res.json(await results.verifyResults(req.body.resultIds, meta(req)));
  },
);
r.post(
  '/lab/results/authorise',
  ...can('lab.result.authorise'),
  validate({ body: S.Authorise }),
  async (req, res) => {
    res.json(await results.authorise(req.body, meta(req)));
  },
);
r.post(
  '/lab/results/:id/send-back',
  ...canAny('lab.result.verify', 'lab.result.authorise'),
  validate({ params: S.IdParams, body: S.SendBack }),
  async (req, res) => {
    res.json(await results.sendBack(req.params.id, req.body.reason, meta(req)));
  },
);
r.post(
  '/lab/results/:id/amend',
  ...can('lab.result.amend'),
  validate({ params: S.IdParams, body: S.Amend }),
  async (req, res) => {
    res.json(await results.amend(req.params.id, req.body, meta(req)));
  },
);
r.get(
  '/lab/results/:id/critical-calls',
  ...can('lab.view'),
  validate({ params: S.IdParams }),
  async (req, res) => {
    res.json(await results.callsForResult(req.params.id));
  },
);
r.get(
  '/lab/authorise-queue',
  ...can('lab.result.authorise'),
  validate({ query: S.WorklistQuery.pick({ department: true }) }),
  async (req, res) => {
    res.json(await results.authoriseQueue(req.query.department, await viewer(req)));
  },
);
r.get(
  '/lab/patients/:id/cumulative',
  ...can('lab.view'),
  validate({ params: S.IdParams, query: S.CumulativeQuery }),
  async (req, res) => {
    res.json(await results.cumulative(req.params.id, req.query.testCodes));
  },
);
r.post(
  '/lab/critical-calls',
  ...can('lab.critical.log'),
  validate({ body: S.CreateCriticalCall }),
  async (req, res) => {
    res.status(201).json(await results.logCriticalCall(req.body, meta(req)));
  },
);
r.get('/lab/critical', ...canAny('lab.critical.log', 'lab.result.authorise'), async (_req, res) => {
  res.json(await results.pendingCritical());
});
r.get('/lab/reports/:id/pdf', ...can('lab.view'), validate({ params: S.IdParams }), async (req, res) => {
  const { name, pdf } = await results.reportPdf(req.params.id);
  res
    .type('application/pdf')
    .setHeader('Content-Disposition', `inline; filename="${name.replace(/[^A-Za-z0-9-]/g, '_')}.pdf"`)
    .send(pdf);
});

// ---- quality control -----------------------------------------------------------------------------------------------
const qcView = canAny('lab.qc.enter', 'lab.qc.manage');
r.get('/lab/qc/materials', ...qcView, validate({ query: S.QcMaterialQuery }), async (req, res) => {
  res.json(await qc.listMaterials(req.query));
});
r.post(
  '/lab/qc/materials',
  ...can('lab.qc.manage'),
  validate({ body: S.CreateQcMaterial }),
  async (req, res) => {
    res.status(201).json(await qc.createMaterial(req.body, meta(req)));
  },
);
r.patch(
  '/lab/qc/materials/:id',
  ...can('lab.qc.manage'),
  validate({ params: S.IdParams, body: S.UpdateQcMaterial }),
  async (req, res) => {
    res.json(await qc.updateMaterial(req.params.id, req.body, meta(req)));
  },
);
r.post('/lab/qc/runs', ...can('lab.qc.enter'), validate({ body: S.CreateQcRun }), async (req, res) => {
  res.status(201).json(await qc.recordRun(req.body, meta(req)));
});
r.get('/lab/qc/runs', ...qcView, validate({ query: S.QcRunQuery }), async (req, res) => {
  res.json(await qc.chart(req.query));
});
r.get(
  '/lab/qc/locks',
  ...canAny('lab.qc.enter', 'lab.qc.manage', 'lab.view'),
  validate({ query: S.QcLockQuery }),
  async (req, res) => {
    res.json(await qc.listLocks(req.query.open));
  },
);
r.post(
  '/lab/qc/locks/:id/action',
  ...can('lab.qc.manage'),
  validate({ params: S.IdParams, body: S.QcAction }),
  async (req, res) => {
    res.json(await qc.correctiveAction(req.params.id, req.body.action, meta(req)));
  },
);
