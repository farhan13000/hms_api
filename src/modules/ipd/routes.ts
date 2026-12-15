import express, { type NextFunction, type Request, type Response, Router } from 'express';
import { type AuditRequest, auditMeta } from '../../lib/audit.js';
import { forbidden } from '../../lib/errors.js';
import { requireAuth, requirePermission } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { hasPermission } from '../auth/permissions.js';
import * as S from './schemas.js';
import * as ipd from './service.js';

export const ipdRouter = Router();

const meta = (req: AuditRequest) => ({ ...auditMeta(req), actorId: req.user!.id });
const can = (code: string) => [requireAuth(), requirePermission(code)];
/** Signed in and holding at least one of the permissions. */
const canAny = (...codes: string[]) => [
  requireAuth(),
  async (req: Request, _res: Response, next: NextFunction) => {
    for (const code of codes) if (await hasPermission(req.user!.roles, code)) return next();
    next(forbidden('PERMISSION_DENIED', `You do not have permission "${codes[0]}".`));
  },
];
const overrides = async (req: Pick<Request, 'user'>): Promise<ipd.Overrides> => ({
  gender: await hasPermission(req.user!.roles, 'ipd.gender.override'),
  transfer: await hasPermission(req.user!.roles, 'ipd.transfer.override'),
});

// ---- wards / rooms / beds ---------------------------------------------------------------------------------------
ipdRouter.get('/ipd/wards', ...can('ipd.view'), validate({ query: S.MasterListQuery }), async (req, res) => {
  res.json(await ipd.listWards(req.query));
});
ipdRouter.post(
  '/ipd/wards',
  ...can('ipd.master.manage'),
  validate({ body: S.CreateWard }),
  async (req, res) => {
    res.status(201).json(await ipd.createWard(req.body, meta(req)));
  },
);
ipdRouter.patch(
  '/ipd/wards/:id',
  ...can('ipd.master.manage'),
  validate({ params: S.IdParams, body: S.UpdateWard }),
  async (req, res) => {
    res.json(await ipd.updateWard(req.params.id, req.body, meta(req)));
  },
);
ipdRouter.get('/ipd/rooms', ...can('ipd.view'), validate({ query: S.MasterListQuery }), async (req, res) => {
  res.json(await ipd.listRooms(req.query));
});
ipdRouter.post(
  '/ipd/rooms',
  ...can('ipd.master.manage'),
  validate({ body: S.CreateRoom }),
  async (req, res) => {
    res.status(201).json(await ipd.createRoom(req.body, meta(req)));
  },
);
ipdRouter.patch(
  '/ipd/rooms/:id',
  ...can('ipd.master.manage'),
  validate({ params: S.IdParams, body: S.UpdateRoom }),
  async (req, res) => {
    res.json(await ipd.updateRoom(req.params.id, req.body, meta(req)));
  },
);
ipdRouter.get('/ipd/beds/board', ...can('ipd.view'), validate({ query: S.BoardQuery }), async (req, res) => {
  res.json(await ipd.bedBoard(req.query));
});
ipdRouter.get('/ipd/beds', ...can('ipd.view'), validate({ query: S.MasterListQuery }), async (req, res) => {
  res.json(await ipd.listBeds(req.query));
});
ipdRouter.post(
  '/ipd/beds',
  ...can('ipd.master.manage'),
  validate({ body: S.CreateBed }),
  async (req, res) => {
    res.status(201).json(await ipd.createBed(req.body, meta(req)));
  },
);
ipdRouter.patch(
  '/ipd/beds/:id',
  ...can('ipd.master.manage'),
  validate({ params: S.IdParams, body: S.UpdateBed }),
  async (req, res) => {
    res.json(await ipd.updateBed(req.params.id, req.body, meta(req)));
  },
);
ipdRouter.patch(
  '/ipd/beds/:id/status',
  requireAuth(),
  validate({ params: S.IdParams, body: S.BedStatusAction }),
  async (req, res) => {
    // blocking is a manager's call; cleaning steps are housekeeping / the ward
    const code =
      req.body.action === 'BLOCK' || req.body.action === 'UNBLOCK' ? 'ipd.bed.manage' : 'ipd.bed.status';
    if (!(await hasPermission(req.user!.roles, code))) {
      throw forbidden('PERMISSION_DENIED', `You do not have permission "${code}".`);
    }
    res.json(await ipd.setBedStatus(req.params.id, req.body, meta(req)));
  },
);

// ---- admission requests -----------------------------------------------------------------------------------------
ipdRouter.post(
  '/ipd/admission-requests',
  ...can('ipd.request.create'),
  validate({ body: S.CreateRequest }),
  async (req, res) => {
    res.status(201).json(await ipd.createRequest(req.body, meta(req)));
  },
);
ipdRouter.get(
  '/ipd/admission-requests',
  ...can('ipd.view'),
  validate({ query: S.RequestListQuery }),
  async (req, res) => {
    res.json(await ipd.listRequests(req.query));
  },
);
ipdRouter.get(
  '/ipd/admission-requests/:id',
  ...can('ipd.view'),
  validate({ params: S.IdParams }),
  async (req, res) => {
    res.json(await ipd.getRequest(req.params.id));
  },
);
ipdRouter.get(
  '/ipd/admission-requests/:id/bed-suggestions',
  ...can('ipd.view'),
  validate({ params: S.IdParams }),
  async (req, res) => {
    res.json(await ipd.bedSuggestions(req.params.id));
  },
);
ipdRouter.post(
  '/ipd/admission-requests/:id/reserve',
  ...can('ipd.request.create'),
  validate({ params: S.IdParams, body: S.ReserveBed }),
  async (req, res) => {
    res.json(await ipd.reserveBed(req.params.id, req.body, meta(req)));
  },
);
ipdRouter.post(
  '/ipd/admission-requests/:id/cancel',
  ...can('ipd.request.create'),
  validate({ params: S.IdParams, body: S.CancelBody }),
  async (req, res) => {
    res.json(await ipd.cancelRequest(req.params.id, req.body, meta(req)));
  },
);

// ---- admissions -------------------------------------------------------------------------------------------------
ipdRouter.post('/ipd/admissions', ...can('ipd.admit'), validate({ body: S.Admit }), async (req, res) => {
  res.status(201).json(await ipd.admit(req.body, await overrides(req), meta(req)));
});
ipdRouter.get(
  '/ipd/admissions',
  ...can('ipd.view'),
  validate({ query: S.AdmissionListQuery }),
  async (req, res) => {
    res.json(await ipd.listAdmissions(req.query));
  },
);
ipdRouter.get(
  '/ipd/admissions/:id',
  ...can('ipd.view'),
  validate({ params: S.IdParams }),
  async (req, res) => {
    res.json(await ipd.getAdmission(req.params.id));
  },
);
ipdRouter.patch(
  '/ipd/admissions/:id',
  ...can('ipd.edd.update'),
  validate({ params: S.IdParams, body: S.UpdateAdmission }),
  async (req, res) => {
    res.json(await ipd.updateAdmission(req.params.id, req.body, meta(req)));
  },
);
ipdRouter.post(
  '/ipd/admissions/:id/cancel',
  ...can('ipd.admit'),
  validate({ params: S.IdParams, body: S.CancelBody }),
  async (req, res) => {
    res.json(await ipd.cancelAdmission(req.params.id, req.body, meta(req)));
  },
);
// The file is the raw request body (no multipart library); other content types leave req.body unparsed → 415.
ipdRouter.post(
  '/ipd/admissions/:id/documents',
  ...canAny('ipd.admit', 'ipd.discharge', 'ipd.transfer'),
  express.raw({ type: Object.keys(ipd.DOCUMENT_TYPES), limit: ipd.DOCUMENT_MAX_BYTES }),
  validate({ params: S.IdParams, query: S.DocumentQuery }),
  async (req, res) => {
    const contentType = (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    // an unsupported type is never parsed, so the body is not a Buffer: the service answers 415 for it
    const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    res
      .status(201)
      .json(await ipd.uploadDocument(req.params.id, req.query.kind, { data, contentType }, meta(req)));
  },
);

// ---- transfers --------------------------------------------------------------------------------------------------
ipdRouter.post(
  '/ipd/admissions/:id/transfers',
  ...can('ipd.transfer'),
  validate({ params: S.IdParams, body: S.CreateTransfer }),
  async (req, res) => {
    res.status(201).json(await ipd.requestTransfer(req.params.id, req.body, meta(req)));
  },
);
ipdRouter.get(
  '/ipd/transfers',
  ...can('ipd.view'),
  validate({ query: S.TransferListQuery }),
  async (req, res) => {
    res.json(await ipd.listTransfers(req.query));
  },
);
ipdRouter.post(
  '/ipd/transfers/:id/accept',
  ...can('ipd.transfer.accept'),
  validate({ params: S.IdParams, body: S.AcceptTransfer }),
  async (req, res) => {
    res.json(await ipd.acceptTransfer(req.params.id, req.body, meta(req)));
  },
);
ipdRouter.post(
  '/ipd/transfers/:id/complete',
  ...can('ipd.transfer'),
  validate({ params: S.IdParams, body: S.CompleteTransfer }),
  async (req, res) => {
    res.json(await ipd.completeTransfer(req.params.id, req.body, await overrides(req), meta(req)));
  },
);
ipdRouter.post(
  '/ipd/transfers/:id/cancel',
  ...can('ipd.transfer'),
  validate({ params: S.IdParams, body: S.CancelBody }),
  async (req, res) => {
    res.json(await ipd.cancelTransfer(req.params.id, req.body, meta(req)));
  },
);

ipdRouter.post(
  '/ipd/admissions/:id/change-doctor',
  ...can('ipd.transfer'),
  validate({ params: S.IdParams, body: S.ChangeDoctor }),
  async (req, res) => {
    res.json(await ipd.changeDoctor(req.params.id, req.body, meta(req)));
  },
);

// ---- temporary absence ------------------------------------------------------------------------------------------
ipdRouter.post(
  '/ipd/admissions/:id/temporary-absence',
  ...can('ipd.transfer'),
  validate({ params: S.IdParams, body: S.TempAbsence }),
  async (req, res) => {
    res.json(await ipd.startAbsence(req.params.id, req.body, meta(req)));
  },
);
ipdRouter.post(
  '/ipd/admissions/:id/return',
  ...can('ipd.transfer'),
  validate({ params: S.IdParams }),
  async (req, res) => {
    res.json(await ipd.endAbsence(req.params.id, meta(req)));
  },
);

// ---- passes -----------------------------------------------------------------------------------------------------
ipdRouter.post(
  '/ipd/admissions/:id/passes',
  ...can('ipd.pass.manage'),
  validate({ params: S.IdParams, body: S.CreatePass }),
  async (req, res) => {
    res.status(201).json(await ipd.issuePass(req.params.id, req.body, meta(req)));
  },
);
ipdRouter.post(
  '/ipd/passes/scan',
  ...can('ipd.pass.manage'),
  validate({ body: S.ScanPass }),
  async (req, res) => {
    res.json(await ipd.scanPass(req.body, meta(req)));
  },
);
ipdRouter.post(
  '/ipd/passes/:id/revoke',
  ...can('ipd.pass.manage'),
  validate({ params: S.IdParams, body: S.CancelBody }),
  async (req, res) => {
    res.json(await ipd.revokePass(req.params.id, req.body, meta(req)));
  },
);
ipdRouter.get('/ipd/gate-log', ...can('ipd.view'), validate({ query: S.GateLogQuery }), async (req, res) => {
  res.json(await ipd.gateLog(req.query));
});

// ---- discharge --------------------------------------------------------------------------------------------------
ipdRouter.post(
  '/ipd/admissions/:id/discharge-advice',
  ...can('ipd.discharge.advise'),
  validate({ params: S.IdParams, body: S.DischargeAdvice }),
  async (req, res) => {
    res.json(await ipd.adviseDischarge(req.params.id, req.body, meta(req)));
  },
);
ipdRouter.post(
  '/ipd/admissions/:id/discharge-advice/cancel',
  ...can('ipd.discharge.advise'),
  validate({ params: S.IdParams, body: S.CancelBody }),
  async (req, res) => {
    res.json(await ipd.cancelDischargeAdvice(req.params.id, req.body, meta(req)));
  },
);
ipdRouter.post(
  '/ipd/admissions/:id/clearances/:item',
  ...can('ipd.discharge.clear'),
  validate({ params: S.ClearanceParams, body: S.Clearance }),
  async (req, res) => {
    res.json(await ipd.clearItem(req.params.id, req.params.item, req.body, meta(req)));
  },
);
ipdRouter.get(
  '/ipd/discharges',
  ...can('ipd.view'),
  validate({ query: S.DischargeListQuery }),
  async (req, res) => {
    res.json(await ipd.dischargeCockpit(req.query));
  },
);
ipdRouter.post(
  '/ipd/admissions/:id/discharge',
  ...can('ipd.discharge'),
  validate({ params: S.IdParams, body: S.Discharge }),
  async (req, res) => {
    res.json(await ipd.discharge(req.params.id, req.body, meta(req)));
  },
);
