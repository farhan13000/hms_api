import { Router } from 'express';
import { type AuditRequest, auditMeta } from '../../lib/audit.js';
import { requireAuth, requirePermission } from '../../middleware/auth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate } from '../../middleware/validate.js';
import { hasPermission } from '../auth/permissions.js';
import { interimBillPdf } from './ip-pdf.js';
import * as S from './ip-schemas.js';
import * as ip from './ip-service.js';

export const billingInpatientRouter = Router();

const meta = (req: AuditRequest) => ({ ...auditMeta(req), actorId: req.user!.id });
const can = (code: string) => [requireAuth(), requirePermission(code)];
const view = can('billing.ip.view');
const finalise = can('billing.ip.finalise');
const r = billingInpatientRouter;

// ---- masters: companies, tariffs, packages ------------------------------------------------------------------------
r.get('/billing/corporates', ...view, validate({ query: S.MasterListQuery }), async (req, res) => {
  res.json(await ip.listCorporates(req.query));
});
r.post(
  '/billing/corporates',
  ...can('billing.corporate.manage'),
  validate({ body: S.CreateCorporate }),
  async (req, res) => {
    res.status(201).json(await ip.createCorporate(req.body, meta(req)));
  },
);
r.patch(
  '/billing/corporates/:id',
  ...can('billing.corporate.manage'),
  validate({ params: S.IdParams, body: S.UpdateCorporate }),
  async (req, res) => {
    res.json(await ip.updateCorporate(req.params.id, req.body, meta(req)));
  },
);
r.get('/billing/corporates/:id/outstanding', ...view, validate({ params: S.IdParams }), async (req, res) => {
  res.json(await ip.corporateOutstanding(req.params.id));
});
r.get('/billing/tariffs', ...view, validate({ query: S.TariffListQuery }), async (req, res) => {
  res.json(await ip.listTariffs(req.query));
});
r.post(
  '/billing/tariffs',
  ...can('billing.tariff.manage'),
  validate({ body: S.CreateTariff }),
  async (req, res) => {
    res.status(201).json(await ip.createTariff(req.body, meta(req)));
  },
);
r.patch(
  '/billing/tariffs/:id',
  ...can('billing.tariff.manage'),
  validate({ params: S.IdParams, body: S.UpdateTariff }),
  async (req, res) => {
    res.json(await ip.updateTariff(req.params.id, req.body, meta(req)));
  },
);
r.get('/billing/packages', ...view, validate({ query: S.PackageListQuery }), async (req, res) => {
  res.json(await ip.listPackages(req.query));
});
r.post(
  '/billing/packages',
  ...can('billing.package.manage'),
  validate({ body: S.CreatePackage }),
  async (req, res) => {
    res.status(201).json(await ip.createPackage(req.body, meta(req)));
  },
);
r.patch(
  '/billing/packages/:id',
  ...can('billing.package.manage'),
  validate({ params: S.IdParams, body: S.UpdatePackage }),
  async (req, res) => {
    res.json(await ip.updatePackage(req.params.id, req.body, meta(req)));
  },
);

// ---- accounts ----------------------------------------------------------------------------------------------------
r.get('/billing/ip-accounts', ...view, validate({ query: S.IpAccountListQuery }), async (req, res) => {
  res.json(await ip.listAccounts(req.query));
});
// before /:id so "daily-charges" and "by-admission" are not taken for an id
r.post('/billing/ip-accounts/daily-charges/run', ...finalise, async (req, res) => {
  res.json(await ip.runDailyCharges(meta(req)));
});
r.get(
  '/billing/ip-accounts/by-admission/:admissionId',
  ...view,
  validate({ params: S.AdmissionParams }),
  async (req, res) => {
    res.json(await ip.accountByAdmission(req.params.admissionId, meta(req)));
  },
);
r.get('/billing/ip-accounts/:id', ...view, validate({ params: S.IdParams }), async (req, res) => {
  res.json(await ip.getAccount(req.params.id, meta(req)));
});
r.get('/billing/ip-accounts/:id/charges', ...view, validate({ params: S.IdParams }), async (req, res) => {
  res.json(await ip.accountCharges(req.params.id, meta(req)));
});
r.get(
  '/billing/ip-accounts/:id/interim-bill',
  ...view,
  validate({ params: S.IdParams }),
  async (req, res) => {
    res.json(await ip.interimBill(req.params.id, meta(req)));
  },
);
r.get(
  '/billing/ip-accounts/:id/interim-bill/pdf',
  ...view,
  validate({ params: S.IdParams }),
  async (req, res) => {
    const { name, pdf } = await interimBillPdf(req.params.id, meta(req));
    res
      .type('application/pdf')
      .setHeader('Content-Disposition', `inline; filename="${name.replace(/[^A-Za-z0-9-]/g, '_')}.pdf"`)
      .send(pdf);
  },
);
r.post(
  '/billing/ip-accounts/:id/deposits',
  ...can('billing.ip.deposit'),
  idempotency(),
  validate({ params: S.IdParams, body: S.CollectDeposit }),
  async (req, res) => {
    res.status(201).json(await ip.collectDeposit(req.params.id, req.body, meta(req)));
  },
);
r.put(
  '/billing/ip-accounts/:id/package',
  ...finalise,
  validate({ params: S.IdParams, body: S.SetPackage }),
  async (req, res) => {
    res.json(await ip.setPackage(req.params.id, req.body, meta(req)));
  },
);
r.put(
  '/billing/ip-accounts/:id/payer',
  ...finalise,
  validate({ params: S.IdParams, body: S.SetPayer }),
  async (req, res) => {
    res.json(await ip.setPayer(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/billing/ip-accounts/:id/charges',
  ...finalise,
  validate({ params: S.IdParams, body: S.AddIpCharge }),
  async (req, res) => {
    res.status(201).json(await ip.addDeskCharge(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/billing/ip-accounts/:id/charges/:chargeId/cancel',
  ...finalise,
  validate({ params: S.ChargeParams, body: S.CancelIpCharge }),
  async (req, res) => {
    res.json(await ip.cancelDeskCharge(req.params.id, req.params.chargeId, req.body, meta(req)));
  },
);
r.get(
  '/billing/ip-accounts/:id/discharge-checklist',
  ...view,
  validate({ params: S.IdParams }),
  async (req, res) => {
    res.json(await ip.dischargeChecklist(req.params.id, meta(req)));
  },
);
r.post(
  '/billing/ip-accounts/:id/bill',
  ...finalise,
  idempotency(),
  validate({ params: S.IdParams }),
  async (req, res) => {
    res.json(await ip.makeBill(req.params.id, meta(req)));
  },
);
r.post(
  '/billing/ip-accounts/:id/finalise',
  ...finalise,
  idempotency(),
  validate({ params: S.IdParams, body: S.Finalise }),
  async (req, res) => {
    const canApproveCredit = await hasPermission(req.user!.roles, 'billing.credit.approve');
    res.json(await ip.finalise(req.params.id, req.body, { canApproveCredit }, meta(req)));
  },
);
r.post(
  '/billing/ip-accounts/:id/refunds',
  ...finalise,
  idempotency(),
  validate({ params: S.IdParams, body: S.DepositRefund }),
  async (req, res) => {
    res.status(201).json(await ip.requestDepositRefund(req.params.id, req.body, meta(req)));
  },
);
r.post('/billing/ip-accounts/:id/clear', ...finalise, validate({ params: S.IdParams }), async (req, res) => {
  res.json(await ip.clear(req.params.id, meta(req)));
});
r.post(
  '/billing/ip-accounts/:id/reopen',
  ...can('billing.ip.reopen'),
  validate({ params: S.IdParams, body: S.Reopen }),
  async (req, res) => {
    res.json(await ip.reopen(req.params.id, req.body, meta(req)));
  },
);
