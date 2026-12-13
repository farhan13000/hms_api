import { Router } from 'express';
import { type AuditRequest, auditMeta } from '../../lib/audit.js';
import { requireAuth, requirePermission } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import * as S from './schemas.js';
import * as stock from './service.js';

export const stockRouter = Router();

const meta = (req: AuditRequest) => ({ ...auditMeta(req), actorId: req.user!.id });
const can = (code: string) => [requireAuth(), requirePermission(code)];
const view = can('stock.view');
const master = can('stock.master');
const receive = can('stock.receive');
const adjust = can('stock.adjust');

// ---- items ------------------------------------------------------------------------------------------------------
stockRouter.get('/stock/items', ...view, validate({ query: S.ItemListQuery }), async (req, res) => {
  res.json(await stock.listItems(req.query));
});
stockRouter.post('/stock/items', ...master, validate({ body: S.CreateItem }), async (req, res) => {
  res.status(201).json(await stock.createItem(req.body, meta(req)));
});
// before /stock/items/:id, so "lookup" is not read as an id
stockRouter.get('/stock/items/lookup', ...view, validate({ query: S.ItemLookupQuery }), async (req, res) => {
  res.json(await stock.lookupItem(req.query.code));
});
stockRouter.get('/stock/items/:id', ...view, validate({ params: S.IdParams }), async (req, res) => {
  res.json(await stock.getItem(req.params.id));
});
stockRouter.patch(
  '/stock/items/:id',
  ...master,
  validate({ params: S.IdParams, body: S.UpdateItem }),
  async (req, res) => {
    res.json(await stock.updateItem(req.params.id, req.body, meta(req)));
  },
);

// ---- suppliers --------------------------------------------------------------------------------------------------
stockRouter.get('/stock/suppliers', ...view, validate({ query: S.SupplierListQuery }), async (req, res) => {
  res.json(await stock.listSuppliers(req.query));
});
stockRouter.post('/stock/suppliers', ...master, validate({ body: S.CreateSupplier }), async (req, res) => {
  res.status(201).json(await stock.createSupplier(req.body, meta(req)));
});
stockRouter.patch(
  '/stock/suppliers/:id',
  ...master,
  validate({ params: S.IdParams, body: S.UpdateSupplier }),
  async (req, res) => {
    res.json(await stock.updateSupplier(req.params.id, req.body, meta(req)));
  },
);

// ---- GRN --------------------------------------------------------------------------------------------------------
stockRouter.get('/stock/grns', ...view, validate({ query: S.GrnListQuery }), async (req, res) => {
  res.json(await stock.listGrns(req.query));
});
stockRouter.post('/stock/grns', ...receive, validate({ body: S.SaveGrn }), async (req, res) => {
  res.status(201).json(await stock.createGrn(req.body, meta(req)));
});
stockRouter.get('/stock/grns/:id', ...view, validate({ params: S.IdParams }), async (req, res) => {
  res.json(await stock.getGrn(req.params.id));
});
stockRouter.put(
  '/stock/grns/:id',
  ...receive,
  validate({ params: S.IdParams, body: S.SaveGrn }),
  async (req, res) => {
    res.json(await stock.updateGrn(req.params.id, req.body, meta(req)));
  },
);
stockRouter.post(
  '/stock/grns/:id/finalize',
  ...receive,
  validate({ params: S.IdParams }),
  async (req, res) => {
    res.json(await stock.finalizeGrn(req.params.id, meta(req)));
  },
);
stockRouter.post(
  '/stock/grns/:id/cancel',
  ...receive,
  validate({ params: S.IdParams, body: S.CancelGrn }),
  async (req, res) => {
    res.json(await stock.cancelGrn(req.params.id, req.body, meta(req)));
  },
);

// ---- returns to suppliers, adjustments, write-offs ------------------------------------------------------------------
stockRouter.get(
  '/stock/purchase-returns',
  ...view,
  validate({ query: S.PurchaseReturnListQuery }),
  async (req, res) => {
    res.json(await stock.listPurchaseReturns(req.query));
  },
);
stockRouter.post(
  '/stock/purchase-returns',
  ...adjust,
  validate({ body: S.CreatePurchaseReturn }),
  async (req, res) => {
    res.status(201).json(await stock.createPurchaseReturn(req.body, meta(req)));
  },
);
stockRouter.post('/stock/adjustments', ...adjust, validate({ body: S.Adjust }), async (req, res) => {
  res.status(201).json(await stock.adjustStock(req.body, meta(req)));
});
stockRouter.post('/stock/write-offs', ...adjust, validate({ body: S.WriteOff }), async (req, res) => {
  res.status(201).json(await stock.writeOffExpired(req.body, meta(req)));
});

// ---- ledger and reports -------------------------------------------------------------------------------------------
stockRouter.get('/stock/ledger', ...view, validate({ query: S.LedgerQuery }), async (req, res) => {
  res.json(await stock.listLedger(req.query));
});
stockRouter.get('/stock/balances', ...view, validate({ query: S.StockQuery }), async (req, res) => {
  res.json(await stock.stockByItem(req.query));
});
stockRouter.get('/stock/near-expiry', ...view, validate({ query: S.NearExpiryQuery }), async (req, res) => {
  res.json(await stock.nearExpiry(req.query));
});
stockRouter.get('/stock/expired', ...view, async (_req, res) => {
  res.json(await stock.expired());
});
stockRouter.get('/stock/reorder', ...view, async (_req, res) => {
  res.json(await stock.reorderList());
});
