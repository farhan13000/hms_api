// Operation theatre (A20): thin routes over master-service (theatres, procedures, privileges) and service (cases).
// Paths and schemas: schemas.ts.
//
// Permissions: ot.view (board, cases), ot.request (surgeon books), ot.schedule (OT coordinator: slot, postpone,
// cancel), ot.pac (anaesthetist), ot.preop, ot.checklist (WHO stages + case times), ot.anaesthesia, ot.nursing
// (counts, specimens, implants, consumables), ot.notes.write, ot.pacu, ot.master.manage.
import express, { Router } from 'express';
import { type AuditRequest, auditMeta } from '../../lib/audit.js';
import { requireAuth, requirePermission } from '../../middleware/auth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate } from '../../middleware/validate.js';
import * as masters from './master-service.js';
import * as S from './schemas.js';
import * as ot from './service.js';

export const otRouter = Router();

const meta = (req: AuditRequest) => ({ ...auditMeta(req), actorId: req.user!.id });
const can = (code: string) => [requireAuth(), requirePermission(code)];
const r = otRouter;
const StageParams = S.IdParams.extend({ stage: S.StageParam });

// ---- masters -------------------------------------------------------------------------------------------------------
r.get('/ot/theatres', ...can('ot.view'), validate({ query: S.TheatreListQuery }), async (req, res) => {
  res.json(await masters.listTheatres(req.query));
});
r.post('/ot/theatres', ...can('ot.master.manage'), validate({ body: S.CreateTheatre }), async (req, res) => {
  res.status(201).json(await masters.createTheatre(req.body, meta(req)));
});
r.patch(
  '/ot/theatres/:id',
  ...can('ot.master.manage'),
  validate({ params: S.IdParams, body: S.UpdateTheatre }),
  async (req, res) => {
    res.json(await masters.updateTheatre(req.params.id, req.body, meta(req)));
  },
);
r.get('/ot/procedures', ...can('ot.view'), validate({ query: S.ProcedureListQuery }), async (req, res) => {
  res.json(await masters.listProcedures(req.query));
});
r.post(
  '/ot/procedures',
  ...can('ot.master.manage'),
  validate({ body: S.CreateProcedure }),
  async (req, res) => {
    res.status(201).json(await masters.createProcedure(req.body, meta(req)));
  },
);
r.patch(
  '/ot/procedures/:id',
  ...can('ot.master.manage'),
  validate({ params: S.IdParams, body: S.UpdateProcedure }),
  async (req, res) => {
    res.json(await masters.updateProcedure(req.params.id, req.body, meta(req)));
  },
);
r.get('/ot/privileges', ...can('ot.view'), validate({ query: S.PrivilegeListQuery }), async (req, res) => {
  res.json(await masters.listPrivileges(req.query));
});
r.post(
  '/ot/privileges',
  ...can('ot.master.manage'),
  validate({ body: S.GrantPrivilege }),
  async (req, res) => {
    res.status(201).json(await masters.grantPrivilege(req.body, meta(req)));
  },
);
r.patch(
  '/ot/privileges/:id',
  ...can('ot.master.manage'),
  validate({ params: S.IdParams, body: S.UpdatePrivilege }),
  async (req, res) => {
    res.json(await masters.updatePrivilege(req.params.id, req.body, meta(req)));
  },
);

// ---- cases ---------------------------------------------------------------------------------------------------------
r.post('/ot/cases', ...can('ot.request'), validate({ body: S.CreateCase }), async (req, res) => {
  res.status(201).json(await ot.createCase(req.body, meta(req)));
});
r.get('/ot/cases', ...can('ot.view'), validate({ query: S.CaseListQuery }), async (req, res) => {
  res.json(await ot.listCases(req.query));
});
r.get('/ot/board', ...can('ot.view'), validate({ query: S.BoardQuery }), async (req, res) => {
  res.json(await ot.board(req.query));
});
r.get('/ot/cases/:id', ...can('ot.view'), validate({ params: S.IdParams }), async (req, res) => {
  res.json(await ot.getCase(req.params.id));
});
r.patch(
  '/ot/cases/:id/schedule',
  ...can('ot.schedule'),
  validate({ params: S.IdParams, body: S.ScheduleCase }),
  async (req, res) => {
    res.json(await ot.scheduleCase(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/ot/cases/:id/postpone',
  ...can('ot.schedule'),
  validate({ params: S.IdParams, body: S.ReasonBody }),
  async (req, res) => {
    res.json(await ot.postponeCase(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/ot/cases/:id/cancel',
  ...can('ot.schedule'),
  validate({ params: S.IdParams, body: S.ReasonBody }),
  async (req, res) => {
    res.json(await ot.cancelCase(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/ot/cases/:id/pac',
  ...can('ot.pac'),
  validate({ params: S.IdParams, body: S.PacInput }),
  async (req, res) => {
    res.status(201).json(await ot.recordPac(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/ot/cases/:id/preop',
  ...can('ot.preop'),
  validate({ params: S.IdParams, body: S.PreopInput }),
  async (req, res) => {
    res.json(await ot.savePreop(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/ot/cases/:id/checklist/:stage',
  ...can('ot.checklist'),
  validate({ params: StageParams, body: S.ChecklistInput }),
  async (req, res) => {
    const stage = ot.stageOfParam(req.params.stage);
    res.status(201).json(await ot.completeChecklist(req.params.id, stage, req.body, meta(req)));
  },
);
r.post(
  '/ot/cases/:id/checklist/:stage/addenda',
  ...can('ot.checklist'),
  validate({ params: StageParams, body: S.AddendumInput }),
  async (req, res) => {
    const stage = ot.stageOfParam(req.params.stage);
    res.status(201).json(await ot.addChecklistAddendum(req.params.id, stage, req.body, meta(req)));
  },
);
r.post(
  '/ot/cases/:id/times',
  ...can('ot.checklist'),
  validate({ params: S.IdParams, body: S.TimeInput }),
  async (req, res) => {
    res.json(await ot.recordTime(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/ot/cases/:id/anaesthesia',
  ...can('ot.anaesthesia'),
  validate({ params: S.IdParams, body: S.AnaesthesiaInput }),
  async (req, res) => {
    res.status(201).json(await ot.addAnaesthesiaEntries(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/ot/cases/:id/anaesthesia/sign',
  ...can('ot.anaesthesia'),
  validate({ params: S.IdParams }),
  async (req, res) => {
    res.json(await ot.signAnaesthesia(req.params.id, meta(req)));
  },
);
r.post(
  '/ot/cases/:id/anaesthesia/addenda',
  ...can('ot.anaesthesia'),
  validate({ params: S.IdParams, body: S.AddendumInput }),
  async (req, res) => {
    res.status(201).json(await ot.addAnaesthesiaAddendum(req.params.id, req.body, meta(req)));
  },
);
r.put(
  '/ot/cases/:id/counts',
  ...can('ot.nursing'),
  validate({ params: S.IdParams, body: S.CountsInput }),
  async (req, res) => {
    res.json(await ot.saveCounts(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/ot/cases/:id/specimens',
  ...can('ot.nursing'),
  validate({ params: S.IdParams, body: S.SpecimenInput }),
  async (req, res) => {
    res.status(201).json(await ot.addSpecimen(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/ot/cases/:id/notes',
  ...can('ot.notes.write'),
  validate({ params: S.IdParams, body: S.NoteInput }),
  async (req, res) => {
    res.status(201).json(await ot.addNote(req.params.id, req.body, meta(req)));
  },
);
// implants and consumables move stock and money: a repeated request with the same Idempotency-Key gets the first answer
r.post(
  '/ot/cases/:id/implants',
  ...can('ot.nursing'),
  idempotency(),
  validate({ params: S.IdParams, body: S.ImplantInput }),
  async (req, res) => {
    res.status(201).json(await ot.addImplant(req.params.id, req.body, meta(req)));
  },
);
// The photo is the raw request body (no multipart library); other content types leave req.body unparsed → 415.
r.post(
  '/ot/cases/:id/implants/:implantId/sticker',
  ...can('ot.nursing'),
  express.raw({ type: Object.keys(ot.STICKER_TYPES), limit: ot.STICKER_MAX_BYTES }),
  validate({ params: S.ImplantParams }),
  async (req, res) => {
    const contentType = (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    res
      .status(201)
      .json(await ot.uploadSticker(req.params.id, req.params.implantId, { data, contentType }, meta(req)));
  },
);
r.post(
  '/ot/cases/:id/consumption',
  ...can('ot.nursing'),
  idempotency(),
  validate({ params: S.IdParams, body: S.ConsumptionInput }),
  async (req, res) => {
    res.status(201).json(await ot.addConsumption(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/ot/cases/:id/pacu',
  ...can('ot.pacu'),
  validate({ params: S.IdParams, body: S.PacuInput }),
  async (req, res) => {
    res.status(201).json(await ot.addPacuEntry(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/ot/cases/:id/pacu/discharge',
  ...can('ot.pacu'),
  validate({ params: S.IdParams, body: S.PacuDischargeInput }),
  async (req, res) => {
    res.json(await ot.dischargePacu(req.params.id, req.body, meta(req)));
  },
);
