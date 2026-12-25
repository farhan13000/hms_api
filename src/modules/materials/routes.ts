// Materials (A22): thin routes over service.ts (procure-to-pay) and stores.ts (indents, consumption, reorder).
// Item master and vendor KYC are stock-module functions (stock/master.ts) served here under /materials.
//
// Permissions: procurement.view (reads), item.manage, vendor.manage / vendor.verify, contract.manage, pr.create,
// approve.l1..l4 (approval matrix levels: the route works out the highest one held), rfq.manage, po.create,
// grn.create (+ grn.override), invoice.manage (+ invoice.override), invoice.pay, indent.create / indent.approve,
// issue, consume, reports.
import { Router, type NextFunction, type Request, type Response } from 'express';
import { type AuditRequest, auditMeta } from '../../lib/audit.js';
import { forbidden } from '../../lib/errors.js';
import { requireAuth, requirePermission } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { hasPermission } from '../auth/permissions.js';
import * as master from '../stock/master.js';
import { approverLevel, poBlockers } from './rules.js';
import { poPdf } from './pdf.js';
import * as S from './schemas.js';
import * as mat from './service.js';
import * as stores from './stores.js';

export const materialsRouter = Router();

const meta = (req: AuditRequest) => ({ ...auditMeta(req), actorId: req.user!.id });
const can = (code: string) => [requireAuth(), requirePermission(code)];
/** Any one of the codes (e.g. any approval level). */
const canAny = (...codes: string[]) => [
  requireAuth(),
  async (req: Pick<Request, 'user'>, _res: Response, next: NextFunction) => {
    for (const code of codes) if (await hasPermission(req.user!.roles, code)) return next();
    next(forbidden('PERMISSION_DENIED', `You do not have permission "${codes[0]}".`));
  },
];
const LEVELS = [
  'procurement.approve.l1',
  'procurement.approve.l2',
  'procurement.approve.l3',
  'procurement.approve.l4',
];
const approver = async (req: Pick<Request, 'user'>) => ({
  level: approverLevel(await Promise.all(LEVELS.map((c) => hasPermission(req.user!.roles, c)))),
});
const r = materialsRouter;
const id = { params: S.IdParams };
const today = () => new Date().toISOString().slice(0, 10);
const withCompliance = (v: master.VendorView) => ({
  ...v,
  compliance: poBlockers({ ...v, bankVerified: v.bank.verified, licences: v.licences }, today()),
});

// ---- items ----------------------------------------------------------------------------------------------------------
r.get(
  '/materials/items',
  ...can('procurement.view'),
  validate({ query: S.ItemListQuery }),
  async (req, res) => {
    res.json(await master.listMaterialItems(req.query));
  },
);
r.post(
  '/materials/items',
  ...can('procurement.item.manage'),
  validate({ body: S.CreateMaterialItem }),
  async (req, res) => {
    res.status(201).json(await master.createMaterialItem(req.body, meta(req)));
  },
);
r.get('/materials/items/:id', ...can('procurement.view'), validate(id), async (req, res) => {
  res.json(await master.getMaterialItem(req.params.id));
});
r.patch(
  '/materials/items/:id',
  ...can('procurement.item.manage'),
  validate({ ...id, body: S.UpdateMaterialItem }),
  async (req, res) => {
    res.json(await master.updateMaterialItem(req.params.id, req.body, meta(req)));
  },
);

// ---- vendors --------------------------------------------------------------------------------------------------------
r.get(
  '/materials/vendors',
  ...can('procurement.view'),
  validate({ query: S.VendorListQuery }),
  async (req, res) => {
    const page = await master.listVendors(req.query);
    res.json({ ...page, items: page.items.map(withCompliance) });
  },
);
r.post(
  '/materials/vendors',
  ...can('procurement.vendor.manage'),
  validate({ body: S.CreateVendor }),
  async (req, res) => {
    res.status(201).json(withCompliance(await master.createVendor(req.body, meta(req))));
  },
);
r.get('/materials/vendors/:id', ...can('procurement.view'), validate(id), async (req, res) => {
  res.json(withCompliance(await master.getVendor(req.params.id)));
});
r.patch(
  '/materials/vendors/:id',
  ...can('procurement.vendor.manage'),
  validate({ ...id, body: S.UpdateVendor }),
  async (req, res) => {
    res.json(withCompliance(await master.updateVendor(req.params.id, req.body, meta(req))));
  },
);
r.post(
  '/materials/vendors/:id/verify-gstin',
  ...can('procurement.vendor.manage'),
  validate({ ...id, body: S.GstCheck }),
  async (req, res) => {
    res.json(withCompliance(await master.recordGstCheck(req.params.id, req.body, meta(req))));
  },
);
r.post(
  '/materials/vendors/:id/verify-bank',
  ...can('procurement.vendor.verify'),
  validate(id),
  async (req, res) => {
    res.json(withCompliance(await master.verifyVendorBank(req.params.id, meta(req))));
  },
);
r.post(
  '/materials/vendors/:id/status',
  ...can('procurement.vendor.manage'),
  validate({ ...id, body: S.VendorStatusChange }),
  async (req, res) => {
    const check = (v: master.VendorKycView) => poBlockers({ ...v, status: 'ACTIVE' }, today());
    res.json(withCompliance(await master.setVendorStatus(req.params.id, req.body, check, meta(req))));
  },
);

// ---- rate contracts -------------------------------------------------------------------------------------------------
r.get(
  '/materials/rate-contracts',
  ...can('procurement.view'),
  validate({ query: S.ContractListQuery }),
  async (req, res) => {
    res.json(await mat.listContracts(req.query));
  },
);
r.post(
  '/materials/rate-contracts',
  ...can('procurement.contract.manage'),
  validate({ body: S.CreateContract }),
  async (req, res) => {
    res.status(201).json(await mat.createContract(req.body, meta(req)));
  },
);
r.post(
  '/materials/rate-contracts/:id/cancel',
  ...can('procurement.contract.manage'),
  validate({ ...id, body: S.CancelBody }),
  async (req, res) => {
    res.json(await mat.cancelContract(req.params.id, req.body, meta(req)));
  },
);

// ---- stores ---------------------------------------------------------------------------------------------------------
r.get('/materials/stores', ...can('procurement.view'), async (_req, res) => {
  res.json(await stores.listMaterialStores());
});
r.post(
  '/materials/stores',
  ...can('procurement.item.manage'),
  validate({ body: S.CreateDeptStore }),
  async (req, res) => {
    res.status(201).json(await stores.createDeptStore(req.body, meta(req)));
  },
);

// ---- purchase requisitions ------------------------------------------------------------------------------------------
r.get(
  '/materials/requisitions',
  ...can('procurement.view'),
  validate({ query: S.PrListQuery }),
  async (req, res) => {
    res.json(await mat.listPrs(req.query));
  },
);
r.post(
  '/materials/requisitions',
  ...can('procurement.pr.create'),
  validate({ body: S.CreatePr }),
  async (req, res) => {
    res.status(201).json(await mat.createPr(req.body, meta(req)));
  },
);
r.get('/materials/requisitions/:id', ...can('procurement.view'), validate(id), async (req, res) => {
  res.json(await mat.getPr(req.params.id));
});
r.post(
  '/materials/requisitions/:id/decide',
  ...canAny(...LEVELS),
  validate({ ...id, body: S.Decide }),
  async (req, res) => {
    res.json(await mat.decidePr(req.params.id, req.body, await approver(req), meta(req)));
  },
);

// ---- RFQs -----------------------------------------------------------------------------------------------------------
r.get(
  '/materials/rfqs',
  ...can('procurement.view'),
  validate({ query: S.RfqListQuery }),
  async (req, res) => {
    res.json(await mat.listRfqs(req.query));
  },
);
r.post(
  '/materials/rfqs',
  ...can('procurement.rfq.manage'),
  validate({ body: S.CreateRfq }),
  async (req, res) => {
    res.status(201).json(await mat.createRfq(req.body, meta(req)));
  },
);
r.get('/materials/rfqs/:id', ...can('procurement.view'), validate(id), async (req, res) => {
  res.json(await mat.getRfq(req.params.id));
});
r.post(
  '/materials/rfqs/:id/quotes',
  ...can('procurement.rfq.manage'),
  validate({ ...id, body: S.SubmitQuote }),
  async (req, res) => {
    res.status(201).json(await mat.submitQuote(req.params.id, req.body, meta(req)));
  },
);
r.post('/materials/rfqs/:id/open', ...can('procurement.rfq.manage'), validate(id), async (req, res) => {
  res.json(await mat.openRfq(req.params.id, meta(req)));
});
r.post(
  '/materials/rfqs/:id/quotes/:quoteId/technical',
  ...can('procurement.rfq.manage'),
  validate({ params: S.QuoteParams, body: S.TechnicalEval }),
  async (req, res) => {
    res.json(await mat.evaluateQuote(req.params.id, req.params.quoteId, req.body, meta(req)));
  },
);
r.get('/materials/rfqs/:id/comparative', ...can('procurement.view'), validate(id), async (req, res) => {
  res.json(await mat.comparative(req.params.id));
});
r.post(
  '/materials/rfqs/:id/award',
  ...can('procurement.rfq.manage'),
  validate({ ...id, body: S.Award }),
  async (req, res) => {
    res.json(await mat.awardRfq(req.params.id, req.body, meta(req)));
  },
);

// ---- purchase orders ------------------------------------------------------------------------------------------------
r.get('/materials/pos', ...can('procurement.view'), validate({ query: S.PoListQuery }), async (req, res) => {
  res.json(await mat.listPos(req.query));
});
r.post(
  '/materials/pos',
  ...can('procurement.po.create'),
  validate({ body: S.CreatePo }),
  async (req, res) => {
    res.status(201).json(await mat.createPo(req.body, meta(req)));
  },
);
r.get('/materials/pos/:id/pdf', ...can('procurement.view'), validate(id), async (req, res) => {
  const { name, pdf } = await poPdf(req.params.id);
  res
    .type('application/pdf')
    .setHeader('Content-Disposition', `inline; filename="${name.replace(/[^A-Za-z0-9-]/g, '_')}.pdf"`)
    .send(pdf);
});
r.get('/materials/pos/:id', ...can('procurement.view'), validate(id), async (req, res) => {
  res.json(await mat.getPo(req.params.id));
});
r.post('/materials/pos/:id/approve', ...canAny(...LEVELS), validate(id), async (req, res) => {
  res.json(await mat.approvePo(req.params.id, await approver(req), meta(req)));
});
r.post(
  '/materials/pos/:id/amend',
  ...can('procurement.po.create'),
  validate({ ...id, body: S.AmendPo }),
  async (req, res) => {
    res.json(await mat.amendPo(req.params.id, req.body, meta(req)));
  },
);
r.post('/materials/pos/:id/send', ...can('procurement.po.create'), validate(id), async (req, res) => {
  res.json(await mat.sendPo(req.params.id, meta(req)));
});
r.post('/materials/pos/:id/acknowledge', ...can('procurement.po.create'), validate(id), async (req, res) => {
  res.json(await mat.acknowledgePo(req.params.id, meta(req)));
});
r.post(
  '/materials/pos/:id/cancel',
  ...can('procurement.po.create'),
  validate({ ...id, body: S.CancelBody }),
  async (req, res) => {
    res.json(await mat.cancelPo(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/materials/pos/:id/short-close',
  ...can('procurement.po.create'),
  validate({ ...id, body: S.CancelBody }),
  async (req, res) => {
    res.json(await mat.shortClosePo(req.params.id, req.body, meta(req)));
  },
);

// ---- GRN ------------------------------------------------------------------------------------------------------------
r.post(
  '/materials/grns',
  ...can('procurement.grn.create'),
  validate({ body: S.CreateGrn }),
  async (req, res) => {
    const canOverride = await hasPermission(req.user!.roles, 'procurement.grn.override');
    res.status(201).json(await mat.createGrn(req.body, canOverride, meta(req)));
  },
);

// ---- invoices -------------------------------------------------------------------------------------------------------
r.get(
  '/materials/invoices',
  ...can('procurement.view'),
  validate({ query: S.InvoiceListQuery }),
  async (req, res) => {
    res.json(await mat.listInvoices(req.query));
  },
);
r.post(
  '/materials/invoices',
  ...can('procurement.invoice.manage'),
  validate({ body: S.CreateInvoice }),
  async (req, res) => {
    res.status(201).json(await mat.createInvoice(req.body, meta(req)));
  },
);
r.get('/materials/invoices/:id', ...can('procurement.view'), validate(id), async (req, res) => {
  res.json(await mat.getInvoice(req.params.id));
});
r.post(
  '/materials/invoices/:id/match',
  ...can('procurement.invoice.manage'),
  validate(id),
  async (req, res) => {
    res.json(await mat.rematchInvoice(req.params.id, meta(req)));
  },
);
r.post(
  '/materials/invoices/:id/approve',
  ...can('procurement.invoice.manage'),
  validate({ ...id, body: S.ApproveInvoice }),
  async (req, res) => {
    const canOverride = await hasPermission(req.user!.roles, 'procurement.invoice.override');
    res.json(await mat.approveInvoice(req.params.id, req.body, canOverride, meta(req)));
  },
);
r.post(
  '/materials/invoices/:id/pay',
  ...can('procurement.invoice.pay'),
  validate({ ...id, body: S.PayInvoice }),
  async (req, res) => {
    res.json(await mat.payInvoice(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/materials/invoices/:id/cancel',
  ...can('procurement.invoice.manage'),
  validate({ ...id, body: S.CancelBody }),
  async (req, res) => {
    res.json(await mat.cancelInvoice(req.params.id, req.body, meta(req)));
  },
);
r.get('/materials/reports/msme-ageing', ...can('procurement.reports'), async (_req, res) => {
  res.json(await mat.msmeAgeing());
});

// ---- indents, issues, consumption -----------------------------------------------------------------------------------
r.get(
  '/materials/indents',
  ...can('procurement.view'),
  validate({ query: S.IndentListQuery }),
  async (req, res) => {
    res.json(await stores.listIndents(req.query));
  },
);
r.post(
  '/materials/indents',
  ...can('procurement.indent.create'),
  validate({ body: S.CreateIndent }),
  async (req, res) => {
    res.status(201).json(await stores.createIndent(req.body, meta(req)));
  },
);
r.get('/materials/indents/:id', ...can('procurement.view'), validate(id), async (req, res) => {
  res.json(await stores.getIndent(req.params.id));
});
r.post(
  '/materials/indents/:id/approve',
  ...can('procurement.indent.approve'),
  validate({ ...id, body: S.ApproveIndent }),
  async (req, res) => {
    res.json(await stores.approveIndent(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/materials/indents/:id/issue',
  ...can('procurement.issue'),
  validate({ ...id, body: S.IssueBody }),
  async (req, res) => {
    res.json(await stores.issueIndent(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/materials/issues/:id/receive',
  ...can('procurement.indent.create'),
  validate({ ...id, body: S.ReceiveIssue }),
  async (req, res) => {
    res.json(await stores.receiveIssue(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/materials/consume',
  ...can('procurement.consume'),
  validate({ body: S.Consume }),
  async (req, res) => {
    res.status(201).json(await stores.consume(req.body, meta(req)));
  },
);

// ---- reorder ----------------------------------------------------------------------------------------------------
r.get(
  '/materials/reorder',
  ...can('procurement.reports'),
  validate({ query: S.ReorderQuery }),
  async (req, res) => {
    res.json(await stores.reorderReport(req.query));
  },
);
r.post('/materials/reorder/run', ...can('procurement.pr.create'), async (req, res) => {
  res.status(201).json(await stores.runReorder(meta(req)));
});
