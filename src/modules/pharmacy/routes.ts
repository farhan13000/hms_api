import { Router } from 'express';
import { type AuditRequest, auditMeta } from '../../lib/audit.js';
import { requireAuth, requirePermission } from '../../middleware/auth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate } from '../../middleware/validate.js';
import { hasPermission } from '../auth/permissions.js';
import * as S from './schemas.js';
import * as pharmacy from './service.js';

export const pharmacyRouter = Router();

const meta = (req: AuditRequest) => ({ ...auditMeta(req), actorId: req.user!.id });
const can = (code: string) => [requireAuth(), requirePermission(code)];
const view = can('pharmacy.view');
const sell = can('pharmacy.sell');
const takeBack = can('pharmacy.return');

pharmacyRouter.get('/pharmacy/fefo', ...sell, validate({ query: S.FefoQuery }), async (req, res) => {
  res.json(await pharmacy.fefo(req.query.itemId, req.query.qty));
});

pharmacyRouter.post('/pharmacy/sales/quote', ...sell, validate({ body: S.QuoteSale }), async (req, res) => {
  const canDiscount = await hasPermission(req.user!.roles, 'pharmacy.discount');
  res.json(await pharmacy.quoteSale(req.body, { canDiscount }));
});
pharmacyRouter.post(
  '/pharmacy/sales',
  ...sell,
  idempotency(),
  validate({ body: S.CreateSale }),
  async (req, res) => {
    const canDiscount = await hasPermission(req.user!.roles, 'pharmacy.discount');
    res.status(201).json(await pharmacy.createSale(req.body, { canDiscount }, meta(req)));
  },
);
pharmacyRouter.get('/pharmacy/sales', ...view, validate({ query: S.SaleListQuery }), async (req, res) => {
  res.json(await pharmacy.listSales(req.query));
});
pharmacyRouter.get('/pharmacy/sales/:id', ...view, validate({ params: S.IdParams }), async (req, res) => {
  res.json(await pharmacy.getSale(req.params.id));
});
pharmacyRouter.post(
  '/pharmacy/sales/:id/cancel',
  ...sell,
  validate({ params: S.IdParams, body: S.CancelSale }),
  async (req, res) => {
    res.json(await pharmacy.cancelSale(req.params.id, req.body, meta(req)));
  },
);
pharmacyRouter.post(
  '/pharmacy/sales/:id/returns',
  ...takeBack,
  idempotency(),
  validate({ params: S.IdParams, body: S.ReturnSale }),
  async (req, res) => {
    res.status(201).json(await pharmacy.returnSale(req.params.id, req.body, meta(req)));
  },
);

pharmacyRouter.get('/pharmacy/h1-register', ...view, validate({ query: S.H1Query }), async (req, res) => {
  res.json(await pharmacy.h1Register(req.query));
});
pharmacyRouter.get(
  '/pharmacy/reports/daily-sales',
  ...view,
  validate({ query: S.DailyQuery }),
  async (req, res) => {
    res.json(await pharmacy.dailySales(req.query));
  },
);
