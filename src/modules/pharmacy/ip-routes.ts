import { type NextFunction, type Request, type Response, Router } from 'express';
import { type AuditRequest, auditMeta } from '../../lib/audit.js';
import { forbidden } from '../../lib/errors.js';
import { requireAuth, requirePermission } from '../../middleware/auth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate } from '../../middleware/validate.js';
import { hasPermission } from '../auth/permissions.js';
import * as S from './ip-schemas.js';
import * as ip from './ip-service.js';

export const pharmacyInpatientRouter = Router();

const meta = (req: AuditRequest) => ({ ...auditMeta(req), actorId: req.user!.id });
const can = (code: string) => [requireAuth(), requirePermission(code)];
/** Any one of the permissions. */
const canAny = (...codes: string[]) => [
  requireAuth(),
  async (req: Request, _res: Response, next: NextFunction) => {
    for (const code of codes) if (await hasPermission(req.user!.roles, code)) return next();
    next(forbidden('PERMISSION_DENIED', `You do not have permission "${codes[0]}".`));
  },
];
const view = can('pharmacy.ip.view');
const dispense = can('pharmacy.ip.dispense');
const r = pharmacyInpatientRouter;

// ---- stores and par levels --------------------------------------------------------------------------------------
r.get('/pharmacy/stores', ...view, validate({ query: S.StoreListQuery }), async (req, res) => {
  res.json(await ip.stores(req.query));
});
r.post(
  '/pharmacy/stores',
  ...can('pharmacy.store.manage'),
  validate({ body: S.CreateStore }),
  async (req, res) => {
    res.status(201).json(await ip.addStore(req.body, meta(req)));
  },
);
r.patch(
  '/pharmacy/stores/:id',
  ...can('pharmacy.store.manage'),
  validate({ params: S.IdParams, body: S.UpdateStore }),
  async (req, res) => {
    res.json(await ip.changeStore(req.params.id, req.body, meta(req)));
  },
);
r.get('/pharmacy/stores/:id/par-levels', ...view, validate({ params: S.IdParams }), async (req, res) => {
  res.json(await ip.parLevels(req.params.id));
});
r.put(
  '/pharmacy/stores/:id/par-levels',
  ...can('pharmacy.indent.create'),
  validate({ params: S.IdParams, body: S.SetParLevels }),
  async (req, res) => {
    res.json(await ip.setParLevels(req.params.id, req.body, meta(req)));
  },
);

// ---- worklist and verification ----------------------------------------------------------------------------------
r.get('/pharmacy/ip/worklist', ...view, validate({ query: S.WorklistQuery }), async (req, res) => {
  res.json(await ip.worklist(req.query));
});
r.get(
  '/pharmacy/ip/admissions/:admissionId/orders',
  ...canAny('pharmacy.ip.view', 'emr.view'),
  validate({ params: S.AdmissionParams }),
  async (req, res) => {
    res.json(await ip.admissionOrders(req.params.admissionId));
  },
);
r.post(
  '/pharmacy/ip/orders/:orderId/verify',
  ...can('pharmacy.ip.verify'),
  validate({ params: S.OrderParams, body: S.VerifyOrder }),
  async (req, res) => {
    res.json(await ip.verifyOrder(req.params.orderId, req.body, meta(req)));
  },
);
r.post(
  '/pharmacy/ip/orders/:orderId/query',
  ...can('pharmacy.ip.verify'),
  validate({ params: S.OrderParams, body: S.QueryOrder }),
  async (req, res) => {
    res.json(await ip.queryOrder(req.params.orderId, req.body, meta(req)));
  },
);
r.post(
  '/pharmacy/ip/orders/:orderId/answer',
  ...can('emr.write'),
  validate({ params: S.OrderParams, body: S.QueryOrder }),
  async (req, res) => {
    res.json(await ip.answerQuery(req.params.orderId, req.body, meta(req)));
  },
);

// ---- issues, indents, transfers ---------------------------------------------------------------------------------
r.get('/pharmacy/indents', ...view, validate({ query: S.IndentListQuery }), async (req, res) => {
  res.json(await ip.listIndents(req.query));
});
r.get('/pharmacy/indents/:id', ...view, validate({ params: S.IdParams }), async (req, res) => {
  res.json(await ip.getIndent(req.params.id));
});
r.post(
  '/pharmacy/ip/issues',
  ...dispense,
  idempotency(),
  validate({ body: S.CreateIssue }),
  async (req, res) => {
    res.status(201).json(await ip.createIssue(req.body, meta(req)));
  },
);
r.post(
  '/pharmacy/indents',
  ...can('pharmacy.indent.create'),
  idempotency(),
  validate({ body: S.CreateIndent }),
  async (req, res) => {
    res.status(201).json(await ip.createIndent(req.body, meta(req)));
  },
);
r.post(
  '/pharmacy/indents/from-par',
  ...can('pharmacy.indent.create'),
  idempotency(),
  validate({ body: S.IndentFromPar }),
  async (req, res) => {
    res.status(201).json(await ip.indentFromPar(req.body, meta(req)));
  },
);
r.post(
  '/pharmacy/transfers',
  ...can('stock.transfer'),
  idempotency(),
  validate({ body: S.CreateTransfer }),
  async (req, res) => {
    res.status(201).json(await ip.createTransfer(req.body, meta(req)));
  },
);
r.post(
  '/pharmacy/indents/:id/pick',
  ...dispense,
  validate({ params: S.IdParams, body: S.PickIndent }),
  async (req, res) => {
    res.json(await ip.pickIndent(req.params.id, req.body, meta(req)));
  },
);
r.post('/pharmacy/indents/:id/check', ...dispense, validate({ params: S.IdParams }), async (req, res) => {
  res.json(await ip.checkIndent(req.params.id, meta(req)));
});
r.post(
  '/pharmacy/indents/:id/dispatch',
  ...dispense,
  validate({ params: S.IdParams, body: S.DispatchIndent }),
  async (req, res) => {
    res.json(await ip.dispatchIndent(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/pharmacy/indents/:id/receive',
  ...can('pharmacy.indent.receive'),
  validate({ params: S.IdParams, body: S.ReceiveIndent }),
  async (req, res) => {
    res.json(await ip.receiveIndent(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/pharmacy/indents/:id/resolve',
  ...dispense,
  validate({ params: S.IdParams, body: S.ResolvePick }),
  async (req, res) => {
    res.json(await ip.resolvePick(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/pharmacy/indents/:id/cancel',
  ...canAny('pharmacy.ip.dispense', 'pharmacy.indent.create', 'stock.transfer'),
  validate({ params: S.IdParams, body: S.CancelIndent }),
  async (req, res) => {
    const canDispense = await hasPermission(req.user!.roles, 'pharmacy.ip.dispense');
    res.json(await ip.cancelIndent(req.params.id, req.body, { canDispense }, meta(req)));
  },
);
r.post('/pharmacy/cart-fill/run', ...dispense, validate({ body: S.RunCartFill }), async (req, res) => {
  res.json(await ip.runCartFill(req.body, meta(req)));
});
r.post(
  '/pharmacy/ward-stock/use',
  ...can('pharmacy.ward.use'),
  idempotency(),
  validate({ body: S.WardUse }),
  async (req, res) => {
    res.status(201).json(await ip.recordWardUse(req.body, meta(req)));
  },
);

// ---- returns and clearance --------------------------------------------------------------------------------------
r.get(
  '/pharmacy/ip/admissions/:admissionId/issued',
  ...view,
  validate({ params: S.AdmissionParams }),
  async (req, res) => {
    res.json(await ip.issuedForAdmission(req.params.admissionId));
  },
);
r.get('/pharmacy/ip/returns', ...view, validate({ query: S.ReturnListQuery }), async (req, res) => {
  res.json(await ip.listReturns(req.query));
});
r.post(
  '/pharmacy/ip/returns',
  ...can('pharmacy.return.request'),
  idempotency(),
  validate({ body: S.CreateReturn }),
  async (req, res) => {
    res.status(201).json(await ip.createReturn(req.body, meta(req)));
  },
);
r.post(
  '/pharmacy/ip/returns/:id/accept',
  ...can('pharmacy.return'),
  validate({ params: S.IdParams, body: S.AcceptReturn }),
  async (req, res) => {
    res.json(await ip.acceptReturn(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/pharmacy/ip/returns/:id/reject',
  ...can('pharmacy.return'),
  validate({ params: S.IdParams, body: S.RejectReturn }),
  async (req, res) => {
    res.json(await ip.rejectReturn(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/pharmacy/ip/admissions/:admissionId/clear',
  ...can('pharmacy.return'),
  validate({ params: S.AdmissionParams, body: S.PharmacyClear }),
  async (req, res) => {
    res.json(await ip.pharmacyClear(req.params.admissionId, req.body, meta(req)));
  },
);

// ---- controlled drugs -------------------------------------------------------------------------------------------
r.get(
  '/pharmacy/registers/:type',
  ...can('pharmacy.register.view'),
  validate({ params: S.RegisterParams, query: S.RegisterQuery }),
  async (req, res) => {
    res.json(await ip.controlledRegister(req.params.type, req.query));
  },
);
r.post('/pharmacy/controlled/wastage', ...dispense, validate({ body: S.Wastage }), async (req, res) => {
  res.status(201).json(await ip.recordWastage(req.body, meta(req)));
});
