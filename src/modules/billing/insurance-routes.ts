// Insurance, TPA and government schemes (A15): thin routes over insurance-service (and ip-service for the split of
// the running bill). Paths and schemas: insurance-schemas.ts.
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { type AuditRequest, auditMeta } from '../../lib/audit.js';
import { forbidden } from '../../lib/errors.js';
import { requireAuth, requirePermission } from '../../middleware/auth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate } from '../../middleware/validate.js';
import { hasPermission } from '../auth/permissions.js';
import * as S from './insurance-schemas.js';
import * as ins from './insurance-service.js';
import { insuranceSplitView } from './ip-service.js';

export const insuranceRouter = Router();

const meta = (req: AuditRequest) => ({ ...auditMeta(req), actorId: req.user!.id });
const can = (code: string) => [requireAuth(), requirePermission(code)];
const canAny = (...codes: string[]) => [
  requireAuth(),
  async (req: Pick<Request, 'user'>, _res: Response, next: NextFunction) => {
    for (const code of codes) if (await hasPermission(req.user!.roles, code)) return next();
    next(forbidden('PERMISSION_DENIED', `You do not have permission "${codes[0]}".`));
  },
];
const view = can('insurance.view');
const r = insuranceRouter;

// ---- payers --------------------------------------------------------------------------------------------------------
r.get(
  '/insurance/payers',
  ...canAny('insurance.view', 'billing.ip.view'),
  validate({ query: S.PayerListQuery }),
  async (req, res) => {
    res.json(await ins.listPayers(req.query));
  },
);
r.post(
  '/insurance/payers',
  ...can('insurance.payer.manage'),
  validate({ body: S.CreatePayer }),
  async (req, res) => {
    res.status(201).json(await ins.createPayer(req.body, meta(req)));
  },
);
r.patch(
  '/insurance/payers/:id',
  ...can('insurance.payer.manage'),
  validate({ params: S.IdParams, body: S.UpdatePayer }),
  async (req, res) => {
    res.json(await ins.updatePayer(req.params.id, req.body, meta(req)));
  },
);

// ---- the policy, the split and the estimate -------------------------------------------------------------------
r.get(
  '/billing/ip-accounts/:id/insurance',
  ...canAny('insurance.view', 'billing.ip.view'),
  validate({ params: S.IdParams }),
  async (req, res) => {
    res.json(await ins.accountInsurance(req.params.id));
  },
);
r.put(
  '/billing/ip-accounts/:id/insurance',
  ...can('insurance.preauth'),
  validate({ params: S.IdParams, body: S.SetPolicy }),
  async (req, res) => {
    res.json(await ins.setPolicy(req.params.id, req.body, meta(req)));
  },
);
r.delete(
  '/billing/ip-accounts/:id/insurance',
  ...can('insurance.preauth'),
  validate({ params: S.IdParams }),
  async (req, res) => {
    res.json(await ins.removePolicy(req.params.id, meta(req)));
  },
);
r.get(
  '/billing/ip-accounts/:id/insurance/split',
  ...canAny('insurance.view', 'billing.ip.view'),
  validate({ params: S.IdParams }),
  async (req, res) => {
    res.json(await insuranceSplitView(req.params.id, meta(req)));
  },
);
r.post(
  '/insurance/estimate',
  ...canAny('insurance.view', 'billing.ip.view', 'ipd.admit'),
  validate({ body: S.Estimate }),
  async (req, res) => {
    res.json(await ins.estimate(req.body));
  },
);

// ---- pre-authorisation ------------------------------------------------------------------------------------------
r.post(
  '/billing/ip-accounts/:id/preauths',
  ...can('insurance.preauth'),
  validate({ params: S.IdParams, body: S.CreatePreauth }),
  async (req, res) => {
    res.status(201).json(await ins.createPreauth(req.params.id, req.body, meta(req)));
  },
);
r.get('/insurance/preauths', ...view, validate({ query: S.PreauthListQuery }), async (req, res) => {
  res.json(await ins.listPreauths(req.query));
});
r.post(
  '/insurance/preauths/:id/actions',
  ...can('insurance.preauth'),
  validate({ params: S.IdParams, body: S.PreauthAction }),
  async (req, res) => {
    res.json(await ins.preauthAction(req.params.id, req.body, meta(req)));
  },
);

// ---- documents ------------------------------------------------------------------------------------------------------
r.post(
  '/billing/ip-accounts/:id/insurance/documents',
  ...canAny('insurance.preauth', 'insurance.claim.manage'),
  express.raw({ type: Object.keys(ins.DOCUMENT_TYPES), limit: ins.DOCUMENT_MAX_BYTES }),
  validate({ params: S.IdParams, query: S.DocumentQuery }),
  async (req, res) => {
    const contentType = (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    // an unsupported type is never parsed, so the body is not a Buffer: the service answers 415 for it
    const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    res
      .status(201)
      .json(await ins.uploadDocument(req.params.id, req.query, { data, contentType }, meta(req)));
  },
);

// ---- claims ---------------------------------------------------------------------------------------------------------
r.get('/insurance/claims', ...view, validate({ query: S.ClaimListQuery }), async (req, res) => {
  res.json(await ins.listClaims(req.query));
});
r.get('/insurance/ageing', ...canAny('insurance.view', 'billing.ip.view'), async (_req, res) => {
  res.json(await ins.ageing());
});
r.get('/insurance/claims/:id', ...view, validate({ params: S.IdParams }), async (req, res) => {
  res.json(await ins.getClaim(req.params.id));
});
r.get('/insurance/claims/:id/pack', ...view, validate({ params: S.IdParams }), async (req, res) => {
  res.json(await ins.claimPack(req.params.id));
});
r.post(
  '/insurance/claims/:id/actions',
  ...can('insurance.claim.manage'),
  validate({ params: S.IdParams, body: S.ClaimAction }),
  async (req, res) => {
    res.json(await ins.claimAction(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/insurance/claims/:id/settlements',
  ...can('insurance.settle'),
  idempotency(),
  validate({ params: S.IdParams, body: S.RecordSettlement }),
  async (req, res) => {
    res.status(201).json(await ins.recordSettlement(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/insurance/claims/:id/write-off',
  ...can('insurance.writeoff'),
  validate({ params: S.IdParams, body: S.CloseShortfall }),
  async (req, res) => {
    res.json(await ins.writeOff(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/insurance/claims/:id/recover',
  ...can('insurance.settle'),
  validate({ params: S.IdParams, body: S.CloseShortfall }),
  async (req, res) => {
    res.json(await ins.recover(req.params.id, req.body, meta(req)));
  },
);
