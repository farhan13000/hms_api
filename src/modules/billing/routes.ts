import { Router, type Response } from 'express';
import { type AuditRequest, auditMeta } from '../../lib/audit.js';
import { requireAuth, requirePermission } from '../../middleware/auth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate } from '../../middleware/validate.js';
import { hasPermission } from '../auth/permissions.js';
import { invoicePdf, receiptPdf } from './pdf.js';
import * as S from './schemas.js';
import * as billing from './service.js';

export const billingRouter = Router();

const meta = (req: AuditRequest) => ({ ...auditMeta(req), actorId: req.user!.id });
const actor = (req: AuditRequest) => ({ id: req.user!.id, roles: req.user!.roles });
const can = (code: string) => [requireAuth(), requirePermission(code)];
const view = can('billing.view');
const create = can('billing.create');
const collect = can('billing.collect');
const cancel = can('billing.cancel');
const refund = can('billing.refund');
const approveDiscount = can('billing.discount.approve');
const approveShift = can('billing.shift.approve');

const sendPdf = (res: Response, name: string, pdf: Buffer) =>
  res
    .type('application/pdf')
    .setHeader('Content-Disposition', `inline; filename="${name.replace(/[^A-Za-z0-9-]/g, '_')}.pdf"`)
    .send(pdf);

// ---- charges ----------------------------------------------------------------------------------------------------
billingRouter.get('/billing/charges', ...view, validate({ query: S.ChargeListQuery }), async (req, res) => {
  res.json(await billing.listCharges(req.query));
});

// ---- bills ------------------------------------------------------------------------------------------------------
billingRouter.post(
  '/billing/invoices',
  ...create,
  idempotency(),
  validate({ body: S.CreateInvoice }),
  async (req, res) => {
    res.status(201).json(await billing.createInvoice(req.body, meta(req)));
  },
);
billingRouter.get('/billing/invoices', ...view, validate({ query: S.InvoiceListQuery }), async (req, res) => {
  res.json(await billing.listInvoices(req.query));
});
billingRouter.get('/billing/invoices/:id', ...view, validate({ params: S.IdParams }), async (req, res) => {
  res.json(await billing.getInvoice(req.params.id));
});
billingRouter.post(
  '/billing/invoices/:id/lines',
  ...create,
  validate({ params: S.IdParams, body: S.AddLine }),
  async (req, res) => {
    res.json(await billing.addLine(req.params.id, req.body, meta(req)));
  },
);
billingRouter.delete(
  '/billing/invoices/:id/lines/:lineId',
  ...create,
  validate({ params: S.LineParams }),
  async (req, res) => {
    res.json(await billing.removeLine(req.params.id, req.params.lineId, meta(req)));
  },
);
billingRouter.patch(
  '/billing/invoices/:id/lines/:lineId',
  ...create,
  validate({ params: S.LineParams, body: S.UpdateLine }),
  async (req, res) => {
    res.json(await billing.updateLine(req.params.id, req.params.lineId, req.body, meta(req)));
  },
);
billingRouter.get(
  '/billing/invoices/:id/audit',
  ...view,
  validate({ params: S.IdParams }),
  async (req, res) => {
    res.json(await billing.invoiceAudit(req.params.id));
  },
);
billingRouter.get('/billing/cashiers', ...view, async (_req, res) => {
  res.json(await billing.listCashiers());
});
// Anyone who makes bills may ask for a discount; giving one within the role's limit needs billing.discount.
billingRouter.post(
  '/billing/invoices/:id/discount',
  ...create,
  validate({ params: S.IdParams, body: S.ApplyDiscount }),
  async (req, res) => {
    const canDiscount = await hasPermission(req.user!.roles, 'billing.discount');
    const { status, invoice } = await billing.applyDiscount(
      req.params.id,
      req.body,
      { ...actor(req), canDiscount },
      meta(req),
    );
    res.status(status).json(invoice);
  },
);
billingRouter.post(
  '/billing/invoices/:id/finalize',
  ...create,
  validate({ params: S.IdParams }),
  async (req, res) => {
    res.json(await billing.finalize(req.params.id, meta(req)));
  },
);
billingRouter.post(
  '/billing/invoices/:id/cancel',
  ...cancel,
  validate({ params: S.IdParams, body: S.CancelInvoice }),
  async (req, res) => {
    res.json(await billing.cancelInvoice(req.params.id, req.body, meta(req)));
  },
);
billingRouter.get(
  '/billing/invoices/:id/pdf',
  ...view,
  validate({ params: S.IdParams }),
  async (req, res) => {
    const { name, pdf } = await invoicePdf(req.params.id);
    sendPdf(res, name, pdf);
  },
);

// ---- discount approval ------------------------------------------------------------------------------------------
billingRouter.get(
  '/billing/discount-requests',
  ...approveDiscount,
  validate({ query: S.DiscountRequestListQuery }),
  async (req, res) => {
    res.json(await billing.listDiscountRequests(req.query));
  },
);
billingRouter.post(
  '/billing/discount-requests/:id/decide',
  ...approveDiscount,
  validate({ params: S.IdParams, body: S.Decide }),
  async (req, res) => {
    res.json(await billing.decideDiscount(req.params.id, req.body, actor(req), meta(req)));
  },
);

// ---- payments ---------------------------------------------------------------------------------------------------
billingRouter.post(
  '/billing/payments',
  ...collect,
  idempotency(),
  validate({ body: S.CollectPayment }),
  async (req, res) => {
    res.status(201).json(await billing.collectPayment(req.body, meta(req)));
  },
);
billingRouter.get(
  '/billing/payments/:id/receipt',
  ...view,
  validate({ params: S.IdParams }),
  async (req, res) => {
    const { name, pdf } = await receiptPdf(req.params.id);
    sendPdf(res, name, pdf);
  },
);

// ---- refunds ----------------------------------------------------------------------------------------------------
billingRouter.post(
  '/billing/refunds',
  ...refund,
  idempotency(),
  validate({ body: S.RequestRefund }),
  async (req, res) => {
    res.status(201).json(await billing.requestRefund(req.body, meta(req)));
  },
);
billingRouter.get('/billing/refunds', ...view, validate({ query: S.RefundListQuery }), async (req, res) => {
  res.json(await billing.listRefunds(req.query));
});
billingRouter.post(
  '/billing/refunds/:id/decide',
  ...refund,
  validate({ params: S.IdParams, body: S.Decide }),
  async (req, res) => {
    res.json(await billing.decideRefund(req.params.id, req.body, meta(req)));
  },
);
billingRouter.post(
  '/billing/refunds/:id/pay',
  ...collect,
  idempotency(),
  validate({ params: S.IdParams, body: S.PayRefund }),
  async (req, res) => {
    res.json(await billing.payRefund(req.params.id, req.body, meta(req)));
  },
);

// ---- cashier shifts (static paths before "/billing/shifts/:id") -------------------------------------------------
billingRouter.post('/billing/shifts', ...collect, validate({ body: S.OpenShift }), async (req, res) => {
  res.status(201).json(await billing.openShift(req.body, meta(req)));
});
billingRouter.get('/billing/shifts/current', ...collect, async (req, res) => {
  res.json(await billing.currentShift(req.user!.id));
});
billingRouter.post(
  '/billing/shifts/current/close',
  ...collect,
  validate({ body: S.CloseShift }),
  async (req, res) => {
    res.json(await billing.closeShift(req.body, meta(req)));
  },
);
billingRouter.get(
  '/billing/shifts',
  ...approveShift,
  validate({ query: S.ShiftListQuery }),
  async (req, res) => {
    res.json(await billing.listShifts(req.query));
  },
);
billingRouter.post(
  '/billing/shifts/:id/approve',
  ...approveShift,
  validate({ params: S.IdParams, body: S.ApproveShift }),
  async (req, res) => {
    res.json(await billing.approveShift(req.params.id, req.body, meta(req)));
  },
);
