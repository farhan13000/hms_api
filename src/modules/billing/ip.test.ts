// Inpatient billing (A14) through the API: daily charges, deposits, packages, company bills, the final bill,
// refunds of deposit excess and reopening. Admissions come from the IPD API (test/inpatient-fixtures.ts).
import { randomInt } from 'node:crypto';
import { Router } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { admitPatient, as, fails, ok, setUpCast, type Cast } from '../../../test/inpatient-fixtures.js';
import { createTestUser, loginAs, type LoggedIn } from '../../../test/auth-helpers.js';
import { makeApp } from '../../../test/make-app.js';
import { newId } from '../../lib/ids.js';
import { prisma } from '../../lib/prisma.js';
import { addDays, dateIST, istInstant } from '../../lib/time.js';
import { authRouter } from '../auth/routes.js';
import { ipdRouter } from '../ipd/routes.js';
import { ensureCashPayerType, ensureInpatientBillingMasters } from '../masters/seed.js';
import { billingInpatientRouter } from './ip-routes.js';
import { billingRouter } from './routes.js';
import { addCharge, creditCharge } from './service.js';

const router = Router();
router.use(authRouter);
router.use(ipdRouter);
router.use(billingRouter);
router.use(billingInpatientRouter);
const app = makeApp(router);

type Payment = { id: string; receiptNo: string; kind: string; amount: number };
type Refund = { id: string; refundNo: string | null; status: string; amount: number };
type Summary = {
  charges: number;
  packageIncluded: number;
  gst: number;
  billable: number;
  companyShare: number;
  patientShare: number;
  deposits: number;
  depositsLeft: number;
  balance: number;
};
type InvoiceSummary = {
  id: string;
  invoiceNo: string | null;
  kind: string;
  status: string;
  totals: { net: number; paid: number; due: number; gst: number };
};
type Account = {
  id: string;
  status: string;
  admission: { id: string; ipNo: string };
  summary: Summary;
  groups: { group: string; amount: number; included: number; count: number }[];
  deposits: Payment[];
  invoices: InvoiceSummary[];
};
type Line = {
  chargeId: string;
  group: string;
  sourceModule: string;
  serviceDate: string;
  qty: number;
  rate: number;
  gstRateBp: number;
  includedQty: number;
  payer: string;
};
type Bill = {
  id: string;
  invoiceNo: string | null;
  status: string;
  totals: { net: number; paid: number; due: number };
  lines: {
    description: string;
    qty: number;
    rate: number;
    packageIncluded: boolean;
    listAmount: number | null;
  }[];
  creditNote: { creditNoteNo: string } | null;
};

/** The long end-to-end flows (~30 requests each) need more than the default 60 s on a slow database. */
const FLOW_TIMEOUT = 240_000;

let cast: Cast;
let cashier: LoggedIn;
let exec: LoggedIn;
let accounts: LoggedIn;
let serviceId: string; // a desk service, ₹300, in its own category
let categoryId: string;
let actorId: string; // who adds charges from "other modules" in these tests

const get = (path: string, who: LoggedIn) => request(app).get(path).set(as(who));
const post = (path: string, body: object, who: LoggedIn) =>
  request(app).post(path).set(as(who)).set('Idempotency-Key', newId()).send(body);
const put = (path: string, body: object, who: LoggedIn) => request(app).put(path).set(as(who)).send(body);

const today = () => dateIST();
/** Admits a patient and moves the admission (and its bed) back `days` days, to 10:00 IST. */
async function admittedDaysAgo(days: number) {
  const { a, patient } = await admitPatient(app, cast);
  const at = istInstant(addDays(today(), -days), 600);
  await prisma.ipdAdmission.update({ where: { id: a.id }, data: { admittedAt: at } });
  await prisma.ipdBedAssignment.updateMany({ where: { admissionId: a.id }, data: { fromAt: at } });
  return { a, patient };
}
const accountOf = async (admissionId: string, who: LoggedIn = exec) =>
  ok<Account>(await get(`/billing/ip-accounts/by-admission/${admissionId}`, who));
const lines = async (id: string) =>
  ok<{ items: Line[] }>(await get(`/billing/ip-accounts/${id}/charges`, exec)).items;
const bill = async (id: string) => ok<Bill>(await get(`/billing/invoices/${id}`, exec));

beforeAll(async () => {
  cast = await setUpCast(app);
  await prisma.setting.deleteMany({ where: { key: { startsWith: 'billing.' } } });
  await prisma.$transaction(async (tx) => {
    await ensureCashPayerType(tx);
    await ensureInpatientBillingMasters(tx);
  });
  actorId = (await createTestUser({ roles: ['ACCOUNTS'] })).id;
  const login = async (roles: string[]) => loginAs(app, await createTestUser({ roles }));
  cashier = await login(['CASHIER']);
  exec = await login(['BILLING_EXECUTIVE']);
  accounts = await login(['ACCOUNTS']);
  ok(await post('/billing/shifts', { openingCash: 0 }, cashier), 201);
  const category = await prisma.mastersServiceCategory.create({
    data: { code: `IPT${randomInt(1e9)}`, name: 'Inpatient test procedures' },
  });
  categoryId = category.id;
  const svc = await prisma.mastersService.create({
    data: { code: `IPT${randomInt(1e9)}`, name: 'Dressing (large)', categoryId, rate: 30_000n },
  });
  serviceId = svc.id;
  // the bed rate for a general bed: ₹1,200 a day (the rate-list price is ₹1,000)
  const bed = await prisma.mastersService.findUniqueOrThrow({ where: { code: 'IP-BED' } });
  ok(
    await post(
      '/billing/tariffs',
      { serviceId: bed.id, bedCategory: 'GENERAL', rate: 120_000, effectiveFrom: '2026-01-01' },
      accounts,
    ),
    201,
  );
});

describe('daily bed and nursing charges', () => {
  it('charges each finished day once, also when read at the same moment; the general-bed tariff applies', async () => {
    const { a } = await admittedDaysAgo(3);
    // three desks open the account at once: still one account, still one charge per day and service
    const views = await Promise.all(
      [1, 2, 3].map(() => get(`/billing/ip-accounts/by-admission/${a.id}`, exec)),
    );
    for (const v of views) expect(v.status, JSON.stringify(v.body)).toBe(200);
    const acc = await accountOf(a.id);
    expect(new Set(views.map((v) => (v.body as Account).id))).toEqual(new Set([acc.id]));
    const daily = (await lines(acc.id)).filter((l) => l.group === 'IPD_DAILY');
    expect(daily).toHaveLength(6); // 3 days x (bed + nursing)
    expect(daily.filter((l) => l.rate === 120_000)).toHaveLength(3);
    expect(daily.filter((l) => l.rate === 50_000)).toHaveLength(3);
    // posted together by one catch-up, yet each line keeps its census day (the running bill "by day")
    expect([...new Set(daily.map((l) => l.serviceDate))].sort()).toEqual(
      [3, 2, 1].map((n) => addDays(today(), -n)),
    );
    expect(daily.every((l) => l.sourceModule === 'IPD_DAILY')).toBe(true);
    expect(acc.summary.charges).toBe(3 * 120_000 + 3 * 50_000);
    // the daily run (scheduler) adds nothing more today
    const run = ok<{ charges: number }>(await post('/billing/ip-accounts/daily-charges/run', {}, exec));
    expect(run.charges).toBe(0);
    expect((await lines(acc.id)).filter((l) => l.group === 'IPD_DAILY')).toHaveLength(6);
  });

  it('a same-day stay is charged its day once discharge is advised (billed before the patient leaves)', async () => {
    const { a } = await admitPatient(app, cast);
    const before = await accountOf(a.id);
    expect((await lines(before.id)).filter((l) => l.group === 'IPD_DAILY')).toHaveLength(0);
    ok(await post(`/ipd/admissions/${a.id}/discharge-advice`, {}, cast.doctor));
    const acc = await accountOf(a.id);
    const daily = (await lines(acc.id)).filter((l) => l.group === 'IPD_DAILY');
    expect(daily.map((l) => l.serviceDate)).toEqual([today(), today()]); // bed + nursing, once
    expect((await lines((await accountOf(a.id)).id)).filter((l) => l.group === 'IPD_DAILY')).toHaveLength(2);
  });

  it('a reversed day stays reversed; medicines cannot be reversed at the desk', async () => {
    const { a } = await admittedDaysAgo(1);
    const acc = await accountOf(a.id);
    const day = (await lines(acc.id)).find((l) => l.group === 'IPD_DAILY')!;
    fails(
      await post(`/billing/ip-accounts/${acc.id}/charges/${day.chargeId}/cancel`, { reason: 'x' }, exec),
      422,
      'VALIDATION_FAILED',
    );
    ok(
      await post(
        `/billing/ip-accounts/${acc.id}/charges/${day.chargeId}/cancel`,
        { reason: 'Waived by MS' },
        exec,
      ),
    );
    const after = await accountOf(a.id);
    expect((await lines(after.id)).filter((l) => l.group === 'IPD_DAILY')).toHaveLength(1);
    const { patientId } = await prisma.ipdAdmission.findUniqueOrThrow({ where: { id: a.id } });
    const meds = await prisma.$transaction((tx) =>
      addCharge(
        tx,
        {
          patientId,
          admissionId: a.id,
          description: 'Tab test 500 mg',
          qty: 2,
          rate: 1_000,
          gstRateBp: 1200,
          sourceModule: 'PHARMACY_IP',
          sourceRef: newId(),
        },
        { actorId },
      ),
    );
    fails(
      await post(
        `/billing/ip-accounts/${acc.id}/charges/${meds.charge.id}/cancel`,
        { reason: 'Not given' },
        exec,
      ),
      409,
      'CHARGE_NOT_REVERSIBLE',
    );
  });
});

describe('deposits, final bill, refund of the excess, reopen', () => {
  it(
    'final bill = charges - adjustments; deposits are set against it; the excess refund never exceeds what is left',
    async () => {
      const { a } = await admittedDaysAgo(2);
      const acc = await accountOf(a.id);
      const dep = ok<Payment>(
        await post(`/billing/ip-accounts/${acc.id}/deposits`, { mode: 'CASH', amount: 1_000_000 }, cashier),
        201,
      );
      expect(dep.kind).toBe('DEPOSIT');
      expect(dep.receiptNo).toMatch(/^RC\//);
      // a deposit is not refunded through the bill refund endpoint
      fails(
        await post('/billing/refunds', { paymentId: dep.id, amount: 100, reason: 'Test refund' }, accounts),
        409,
        'DEPOSIT_REFUND',
      );
      ok(await post(`/billing/ip-accounts/${acc.id}/charges`, { serviceId, qty: 2 }, exec), 201);

      // not ready: discharge not advised, no bill made
      const early = await post(`/billing/ip-accounts/${acc.id}/finalise`, {}, exec);
      fails(early, 409, 'DISCHARGE_CHECKLIST_PENDING');
      const open = (early.body as { errors: { path: string }[] }).errors.map((e) => e.path);
      expect(open).toEqual(expect.arrayContaining(['DISCHARGE_ADVISED', 'BILL_MADE']));

      ok(await post(`/ipd/admissions/${a.id}/discharge-advice`, {}, cast.doctor));
      const made = ok<Account>(await post(`/billing/ip-accounts/${acc.id}/bill`, {}, exec));
      const draft = made.invoices.find((i) => i.kind === 'IP' && i.status === 'DRAFT')!;
      const expected = 2 * 120_000 + 2 * 50_000 + 2 * 30_000; // 2 bed days, 2 nursing days, 2 dressings
      expect(draft.totals.net).toBe(expected);
      // the draft cannot be changed or finalised from the bill counter
      fails(
        await post(`/billing/invoices/${draft.id}/lines`, { serviceId, qty: 1 }, exec),
        409,
        'INPATIENT_BILL',
      );
      fails(await post(`/billing/invoices/${draft.id}/finalize`, {}, exec), 409, 'INPATIENT_BILL');

      const fin = ok<Account>(await post(`/billing/ip-accounts/${acc.id}/finalise`, {}, exec));
      const final = await bill(fin.invoices.find((i) => i.kind === 'IP')!.id);
      expect(final.invoiceNo).toMatch(/^IPB\/\d{2}-\d{2}\/\d{7}$/);
      expect(final.totals).toMatchObject({ net: expected, paid: expected, due: 0 });
      expect(fin.status).toBe('SETTLED');
      expect(fin.summary.depositsLeft).toBe(1_000_000 - expected);
      const item = await prisma.ipdDischargeItem.findUniqueOrThrow({
        where: { admissionId_item: { admissionId: a.id, item: 'BILLING' } },
      });
      expect(item.status).toBe('DONE');

      // refund of the excess: never more than is left
      const left = 1_000_000 - expected;
      fails(
        await post(
          `/billing/ip-accounts/${acc.id}/refunds`,
          { amount: left + 1, reason: 'Excess deposit' },
          exec,
        ),
        422,
        'REFUND_EXCEEDS_PAID',
      );
      const asked = ok<{ items: Refund[] }>(
        await post(
          `/billing/ip-accounts/${acc.id}/refunds`,
          { amount: left, reason: 'Excess deposit' },
          exec,
        ),
        201,
      );
      expect(asked.items.map((r) => r.amount)).toEqual([left]);
      fails(
        await post(`/billing/ip-accounts/${acc.id}/refunds`, { amount: 1, reason: 'Excess deposit' }, exec),
        422,
        'REFUND_EXCEEDS_PAID',
      );
      ok(await post(`/billing/refunds/${asked.items[0]!.id}/decide`, { approve: true }, accounts));
      const paid = ok<Refund>(await post(`/billing/refunds/${asked.items[0]!.id}/pay`, {}, cashier));
      expect(paid.refundNo).toMatch(/^RF\//);

      // reopen: the bill is cancelled with a credit note, the deposit is free again, billing clearance undone
      const re = ok<Account>(
        await post(`/billing/ip-accounts/${acc.id}/reopen`, { reason: 'Missed a procedure' }, accounts),
      );
      expect(re.status).toBe('OPEN');
      expect(re.summary.depositsLeft).toBe(expected);
      const cancelled = await bill(final.id);
      expect(cancelled.status).toBe('CANCELLED');
      expect(cancelled.creditNote?.creditNoteNo).toMatch(/^CN\//);
      const again = await prisma.ipdDischargeItem.findUniqueOrThrow({
        where: { admissionId_item: { admissionId: a.id, item: 'BILLING' } },
      });
      expect(again.status).toBe('PENDING');
    },
    FLOW_TIMEOUT,
  );

  it('a deposit needs an open account and an open shift; cash of ₹2 lakh a day is refused', async () => {
    const { a } = await admittedDaysAgo(0);
    const acc = await accountOf(a.id);
    fails(
      await post(`/billing/ip-accounts/${acc.id}/deposits`, { mode: 'CASH', amount: 100 }, exec),
      409,
      'SHIFT_NOT_OPEN',
    );
    fails(
      await post(`/billing/ip-accounts/${acc.id}/deposits`, { mode: 'CASH', amount: 20_000_000 }, cashier),
      422,
      'CASH_LIMIT_269ST',
    );
    ok(
      await post(
        `/billing/ip-accounts/${acc.id}/deposits`,
        { mode: 'UPI', amount: 20_000_000, reference: 'UTR1' },
        cashier,
      ),
      201,
    );
  });
});

describe('packages', () => {
  it(
    'covers its days and items at ₹0; days past the stay and items over the limit are extras',
    async () => {
      const pkg = ok<{ id: string }>(
        await post(
          '/billing/packages',
          {
            code: `PK${randomInt(1e6)}`,
            name: 'Minor surgery, 1 day',
            amount: 400_000,
            stayDays: 1,
            inclusions: [
              { kind: 'SOURCE', ref: 'IPD_DAILY' },
              { kind: 'SERVICE', ref: serviceId, qty: 1 },
            ],
          },
          exec,
        ),
        201,
      );
      const { a } = await admittedDaysAgo(3);
      const acc = await accountOf(a.id);
      ok(await put(`/billing/ip-accounts/${acc.id}/package`, { packageId: pkg.id }, exec));
      ok(await post(`/billing/ip-accounts/${acc.id}/charges`, { serviceId, qty: 2 }, exec), 201);
      const view = await accountOf(a.id);
      // covered: day 1 bed + nursing, one dressing
      expect(view.summary.packageIncluded).toBe(120_000 + 50_000 + 30_000);
      const extras = 400_000 + 2 * 120_000 + 2 * 50_000 + 30_000;
      expect(view.summary.billable).toBe(extras);

      ok(await post(`/ipd/admissions/${a.id}/discharge-advice`, {}, cast.doctor));
      const made = ok<Account>(await post(`/billing/ip-accounts/${acc.id}/bill`, {}, exec));
      const draft = await bill(made.invoices.find((i) => i.kind === 'IP' && i.status === 'DRAFT')!.id);
      expect(draft.totals.net).toBe(extras);
      const covered = draft.lines.filter((l) => l.packageIncluded);
      expect(covered).toHaveLength(3);
      expect(covered.every((l) => l.rate === 0)).toBe(true);
      expect(covered.reduce((s, l) => s + (l.listAmount ?? 0), 0)).toBe(200_000);
      // removing the package once the bill is made: remake the bill first
      ok(await put(`/billing/ip-accounts/${acc.id}/package`, { packageId: null }, exec));
      fails(
        await post(`/billing/ip-accounts/${acc.id}/finalise`, {}, exec),
        409,
        'DISCHARGE_CHECKLIST_PENDING',
      );
    },
    FLOW_TIMEOUT,
  );
});

describe('company (corporate) patients', () => {
  it(
    'splits the bill, holds the credit limit, and lists what the company owes',
    async () => {
      const corp = ok<{ id: string }>(
        await post(
          '/billing/corporates',
          {
            code: `CO${randomInt(1e6)}`,
            name: 'Acme Steel Ltd',
            creditLimit: 100_000,
            creditDays: 30,
            exclusions: [{ kind: 'CATEGORY', ref: categoryId }],
          },
          accounts,
        ),
        201,
      );
      const { a } = await admittedDaysAgo(1);
      const acc = await accountOf(a.id);
      ok(await put(`/billing/ip-accounts/${acc.id}/payer`, { corporateId: corp.id }, exec));
      ok(await post(`/billing/ip-accounts/${acc.id}/charges`, { serviceId, qty: 1 }, exec), 201);
      const view = await accountOf(a.id);
      expect(view.summary.companyShare).toBe(120_000 + 50_000);
      expect(view.summary.patientShare).toBe(30_000);

      ok(await post(`/ipd/admissions/${a.id}/discharge-advice`, {}, cast.doctor));
      const made = ok<Account>(await post(`/billing/ip-accounts/${acc.id}/bill`, {}, exec));
      expect(made.invoices.map((i) => i.kind).sort()).toEqual(['CORPORATE', 'IP']);
      // ₹1,700 is past the ₹1,000 limit: the executive cannot finalise; accounts can, with a reason
      fails(
        await post(`/billing/ip-accounts/${acc.id}/finalise`, { creditOverrideReason: 'Agreed by MD' }, exec),
        422,
        'CREDIT_LIMIT',
      );
      fails(await post(`/billing/ip-accounts/${acc.id}/finalise`, {}, accounts), 422, 'CREDIT_LIMIT');
      const fin = ok<Account>(
        await post(
          `/billing/ip-accounts/${acc.id}/finalise`,
          { creditOverrideReason: 'Agreed by MD' },
          accounts,
        ),
      );
      expect(fin.status).toBe('FINALISED');
      const patientBill = fin.invoices.find((i) => i.kind === 'IP')!;
      expect(patientBill.totals.due).toBe(30_000);
      fails(await post(`/billing/ip-accounts/${acc.id}/clear`, {}, exec), 409, 'BALANCE_DUE');
      ok(
        await post('/billing/payments', { invoiceId: patientBill.id, mode: 'CASH', amount: 30_000 }, cashier),
        201,
      );
      const cleared = ok<Account>(await post(`/billing/ip-accounts/${acc.id}/clear`, {}, exec));
      expect(cleared.status).toBe('SETTLED');

      const owed = ok<{ total: number; items: { due: number; overdue: boolean }[] }>(
        await get(`/billing/corporates/${corp.id}/outstanding`, exec),
      );
      expect(owed.total).toBe(170_000);
      expect(owed.items).toEqual([expect.objectContaining({ due: 170_000, overdue: false })]);
    },
    FLOW_TIMEOUT,
  );
});

describe('charges from other modules', () => {
  it('medicines returned before the bill lower it; they are billed GST-exempt at the GST-inclusive price', async () => {
    const { a } = await admittedDaysAgo(0);
    const acc = await accountOf(a.id);
    const patientId = (await prisma.ipdAdmission.findUniqueOrThrow({ where: { id: a.id } })).patientId;
    const ref = newId();
    const meta = { actorId };
    await prisma.$transaction(async (tx) => {
      await addCharge(
        tx,
        {
          patientId,
          admissionId: a.id,
          description: 'Inj test 1 g',
          qty: 5,
          rate: 10_000, // ₹100 + 12 % GST = ₹112 a unit
          gstRateBp: 1200,
          sourceModule: 'PHARMACY_IP',
          sourceRef: ref,
        },
        meta,
      );
      await creditCharge(
        tx,
        {
          chargeSourceModule: 'PHARMACY_IP',
          chargeSourceRef: ref,
          qty: 2,
          sourceModule: 'PHARMACY_IP_RETURN',
          sourceRef: newId(),
          reason: 'Returned from the ward',
        },
        meta,
      );
    });
    const meds = (await lines(acc.id)).find((l) => l.group === 'PHARMACY_IP')!;
    expect(meds).toMatchObject({ qty: 3, rate: 11_200, gstRateBp: 0 });
    // the OPD counter does not see inpatient charges
    const opd = ok<{ items: { id: string }[] }>(await get(`/billing/charges?patientId=${patientId}`, exec));
    expect(opd.items).toEqual([]);
    fails(
      await post('/billing/invoices', { patientId, chargeIds: [meds.chargeId], services: [] }, exec),
      409,
      'CHARGE_NOT_OPEN',
    );
  });
});
