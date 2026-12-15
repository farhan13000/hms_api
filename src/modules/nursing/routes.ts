import { Router } from 'express';
import { type AuditRequest, auditMeta } from '../../lib/audit.js';
import { requireAuth, requirePermission } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import * as S from './schemas.js';
import * as nursing from './service.js';

export const nursingRouter = Router();

const meta = (req: AuditRequest) => ({ ...auditMeta(req), actorId: req.user!.id });
const can = (code: string) => [requireAuth(), requirePermission(code)];
const base = '/nursing/admissions/:admissionId';
const adm = { params: S.AdmissionParams };
const one = { params: S.IdParams };

nursingRouter.get(
  '/nursing/ward',
  ...can('nursing.view'),
  validate({ query: S.WardQuery }),
  async (req, res) => {
    res.json(await nursing.wardOverview(req.query));
  },
);

nursingRouter.post(
  `${base}/vitals`,
  ...can('nursing.vitals.record'),
  validate({ ...adm, body: S.RecordWardVitals }),
  async (req, res) => {
    res.status(201).json(await nursing.recordVitals(req.params.admissionId, req.body, meta(req)));
  },
);
nursingRouter.get(`${base}/vitals`, ...can('nursing.view'), validate(adm), async (req, res) => {
  res.json(await nursing.vitalsChart(req.params.admissionId));
});

nursingRouter.get(`${base}/assessment`, ...can('nursing.view'), validate(adm), async (req, res) => {
  res.json(await nursing.getAssessment(req.params.admissionId));
});
nursingRouter.put(
  `${base}/assessment`,
  ...can('nursing.notes.write'),
  validate({ ...adm, body: S.SaveAssessment }),
  async (req, res) => {
    res.json(await nursing.saveAssessment(req.params.admissionId, req.body, meta(req)));
  },
);

nursingRouter.post(
  `${base}/risk-scores`,
  ...can('nursing.notes.write'),
  validate({ ...adm, body: S.RecordRiskScore }),
  async (req, res) => {
    res.status(201).json(await nursing.recordRiskScore(req.params.admissionId, req.body, meta(req)));
  },
);
nursingRouter.get(`${base}/risk-scores`, ...can('nursing.view'), validate(adm), async (req, res) => {
  res.json(await nursing.listRiskScores(req.params.admissionId));
});

nursingRouter.post(
  `${base}/io`,
  ...can('nursing.notes.write'),
  validate({ ...adm, body: S.RecordIo }),
  async (req, res) => {
    res.status(201).json(await nursing.recordIo(req.params.admissionId, req.body, meta(req)));
  },
);
nursingRouter.get(`${base}/io`, ...can('nursing.view'), validate(adm), async (req, res) => {
  res.json(await nursing.ioChart(req.params.admissionId));
});

nursingRouter.post(
  `${base}/notes`,
  ...can('nursing.notes.write'),
  validate({ ...adm, body: S.CreateNote }),
  async (req, res) => {
    res.status(201).json(await nursing.createNote(req.params.admissionId, req.body, meta(req)));
  },
);
nursingRouter.get(`${base}/notes`, ...can('nursing.view'), validate(adm), async (req, res) => {
  res.json(await nursing.listNotes(req.params.admissionId));
});

nursingRouter.post(
  `${base}/handovers`,
  ...can('nursing.notes.write'),
  validate({ ...adm, body: S.CreateHandover }),
  async (req, res) => {
    res.status(201).json(await nursing.createHandover(req.params.admissionId, req.body, meta(req)));
  },
);
nursingRouter.get(`${base}/handovers`, ...can('nursing.view'), validate(adm), async (req, res) => {
  res.json(await nursing.listHandovers(req.params.admissionId));
});

nursingRouter.post(
  `${base}/tasks`,
  ...can('nursing.notes.write'),
  validate({ ...adm, body: S.CreateTask }),
  async (req, res) => {
    res.status(201).json(await nursing.createTask(req.params.admissionId, req.body, meta(req)));
  },
);
nursingRouter.get(
  `${base}/tasks`,
  ...can('nursing.view'),
  validate({ ...adm, query: S.TaskListQuery }),
  async (req, res) => {
    res.json(await nursing.listTasks(req.params.admissionId, req.query));
  },
);
nursingRouter.post(
  '/nursing/tasks/:id/done',
  ...can('nursing.notes.write'),
  validate({ ...one, body: S.CompleteTask }),
  async (req, res) => {
    res.json(await nursing.completeTask(req.params.id, req.body, meta(req)));
  },
);
nursingRouter.post(
  '/nursing/tasks/:id/cancel',
  ...can('nursing.notes.write'),
  validate({ ...one, body: S.CancelTask }),
  async (req, res) => {
    res.json(await nursing.cancelTask(req.params.id, req.body, meta(req)));
  },
);

nursingRouter.get(
  `${base}/mar`,
  ...can('nursing.view'),
  validate({ ...adm, query: S.MarQuery }),
  async (req, res) => {
    res.json(await nursing.mar(req.params.admissionId, req.query));
  },
);
nursingRouter.post(
  '/nursing/mar/:id/administer',
  ...can('nursing.mar.administer'),
  validate({ ...one, body: S.Administer }),
  async (req, res) => {
    res.json(await nursing.administer(req.params.id, req.body, meta(req)));
  },
);
nursingRouter.post(
  '/nursing/mar/:id/not-given',
  ...can('nursing.mar.administer'),
  validate({ ...one, body: S.NotGiven }),
  async (req, res) => {
    res.json(await nursing.notGiven(req.params.id, req.body, meta(req)));
  },
);
nursingRouter.post(
  `${base}/mar/prn`,
  ...can('nursing.mar.administer'),
  validate({ ...adm, body: S.GivePrn }),
  async (req, res) => {
    res.status(201).json(await nursing.givePrn(req.params.admissionId, req.body, meta(req)));
  },
);
