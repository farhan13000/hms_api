// Insurance, TPA and schemes (A15) through the API: the policy split with a room rent cap, pre-authorisation with
// documents and enhancement, the final bill's payer share, the claim, remittances, short payment and recovery from
// the patient; a PM-JAY package stay; a reimbursement policy. Admissions come from the IPD API.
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
import { insuranceRouter } from './insurance-routes.js';
import { ensureSchemes } from './insurance-seed.js';
import { billingInpatientRouter } from './ip-routes.js';
import { billingRouter } from './routes.js';

const router = Router();
router.use(authRouter);
router.use(ipdRouter);
router.use(billingRouter);
router.use(billingInpatientRouter);
router.use(insuranceRouter);
const app = makeApp(router);

type Summary = { billable: number; insuranceShare: number; hospitalAbsorbs: number; patientShare: number };
type Account = {
  id: string;
  status: string;
  summary: Summary;
  insurance: { approved: number | null; enhancementDue: boolean; preauth: { status: string } | null } | null;
  invoices: { id: string; kind: string; status: string }[];
};
type Split = {
  insuranceShare: number;
  patientShare: number;
  hospitalAbsorbs: number;
  enhancementDue: boolean;
  split: { roomDifference: number; ratioBp: number; proportionateDeduction: number; payer: number } | null;
};
type Preauth = { id: string; status: string; approved: number; missingDocs: string[] };
type ClaimSummary = {
  id: string;
  claimNo: string;
  status: string;
  expected: number;
  absorbed: number;
  outstanding: number;
};
type Insurance = { claims: ClaimSummary[]; preauths: Preauth[] };
type Claim = ClaimSummary & { settled: number; tds: number; recovered: number; missingDocs: string[] };
type Bill = { totals: { net: number; paid: number; payerShare: number; due: number } };

const FLOW_TIMEOUT = 240_000;
const PDF = Buffer.from('%PDF-1.4\n% test document\n');

let cast: Cast;
let exec: LoggedIn;
let desk: LoggedIn;
let accounts: LoggedIn;
let cashier: LoggedIn;
let serviceId: string; // a desk service, ₹300 (IP_MANUAL: an associated charge)

const get = (path: string, who: LoggedIn) => request(app).get(path).set(as(who));
const post = (path: string, body: object, who: LoggedIn) =>
  request(app).post(path).set(as(who)).set('Idempotency-Key', newId()).send(body);
const put = (path: string, body: object, who: LoggedIn) => request(app).put(path).set(as(who)).send(body);
const upload = (accountId: string, kind: string, who: LoggedIn) =>
  request(app)
    .post(`/billing/ip-accounts/${accountId}/insurance/documents?kind=${kind}`)
    .set(as(who))
    .set('Content-Type', 'application/pdf')
    .send(PDF);
const act = (preauthId: string, body: object) => post(`/insurance/preauths/${preauthId}/actions`, body, desk);

async function admittedDaysAgo(days: number) {
  const { a } = await admitPatient(app, cast);
  const at = istInstant(addDays(dateIST(), -days), 600);
  await prisma.ipdAdmission.update({ where: { id: a.id }, data: { admittedAt: at } });
  await prisma.ipdBedAssignment.updateMany({ where: { admissionId: a.id }, data: { fromAt: at } });
  return a;
}
/** The bed rate of the stay (rate list or a general-bed tariff another test file added); nursing is ₹500. */
async function bedRate(accountId: string) {
  const { items } = ok<{ items: { sourceModule: string; rate: number; description: string }[] }>(
    await get(`/billing/ip-accounts/${accountId}/charges`, exec),
  );
  return items.find((l) => l.sourceModule === 'IPD_DAILY' && !l.description.startsWith('Nursing'))!.rate;
}
const accountOf = async (admissionId: string) =>
  ok<Account>(await get(`/billing/ip-accounts/by-admission/${admissionId}`, exec));
const insuranceOf = async (accountId: string) =>
  ok<Insurance>(await get(`/billing/ip-accounts/${accountId}/insurance`, desk));
const newPayer = async (body: object) =>
  ok<{ id: string }>(
    await post(
      '/insurance/payers',
      { code: `INS${randomInt(1e8)}`, name: 'Test Health Insurance', ...body },
      desk,
    ),
    201,
  );
/** Discharge advised and the bill made. */
async function readyToFinalise(admissionId: string, accountId: string) {
  ok(await post(`/ipd/admissions/${admissionId}/discharge-advice`, {}, cast.doctor));
  ok(await post(`/billing/ip-accounts/${accountId}/bill`, {}, exec));
}
/** A pre-auth sent and approved for `amount`. */
async function approvedPreauth(accountId: string, amount: number) {
  const p = ok<Preauth>(
    await post(`/billing/ip-accounts/${accountId}/preauths`, { estimate: amount }, desk),
    201,
  );
  ok(await act(p.id, { action: 'submit' }));
  return ok<Preauth>(await act(p.id, { action: 'approve', amount, payerRef: 'AL-1' }));
}

beforeAll(async () => {
  cast = await setUpCast(app);
  await prisma.setting.deleteMany({
    where: { OR: [{ key: { startsWith: 'billing.' } }, { key: { startsWith: 'insurance.' } }] },
  });
  await prisma.$transaction(async (tx) => {
    await ensureCashPayerType(tx);
    await ensureInpatientBillingMasters(tx);
    await ensureSchemes(tx);
  });
  const login = async (roles: string[]) => loginAs(app, await createTestUser({ roles }));
  exec = await login(['BILLING_EXECUTIVE']);
  desk = await login(['INSURANCE_DESK']);
  accounts = await login(['ACCOUNTS']);
  cashier = await login(['CASHIER']);
  ok(await post('/billing/shifts', { openingCash: 0 }, cashier), 201);
  const category = await prisma.mastersServiceCategory.create({
    data: { code: `INT${randomInt(1e9)}`, name: 'Insurance test procedures' },
  });
  const svc = await prisma.mastersService.create({
    data: { code: `INT${randomInt(1e9)}`, name: 'Dressing (large)', categoryId: category.id, rate: 30_000n },
  });
  serviceId = svc.id;
});

describe('cashless insurance with a room rent cap', () => {
  it(
    'splits the bill, needs an approval, puts the payer share on the final bill and follows the claim to recovery',
    async () => {
      const payer = await newPayer({
        type: 'INSURER',
        preauthDocs: ['ID_PROOF'],
        claimDocs: ['FINAL_BILL', 'DISCHARGE_SUMMARY'],
        claimDays: 15,
      });
      const a = await admittedDaysAgo(2);
      const acc = await accountOf(a.id);
      ok(await post(`/billing/ip-accounts/${acc.id}/charges`, { serviceId, qty: 2 }, exec), 201);
      // cap ₹800 on a ₹1,000 (or ₹1,200) room: only cap / rate of the associated charges (nursing + dressings)
      ok(
        await put(
          `/billing/ip-accounts/${acc.id}/insurance`,
          { payerId: payer.id, policyNo: 'POL-1', roomRentCap: 80_000, sumInsured: 5_000_000 },
          desk,
        ),
      );
      const corp = await prisma.billingCorporate.create({
        data: { code: `CO${randomInt(1e8)}`, name: 'Test Co', creditLimit: 10_000_000n, creditDays: 30 },
      });
      fails(
        await put(`/billing/ip-accounts/${acc.id}/payer`, { corporateId: corp.id }, exec),
        409,
        'PAYER_CONFLICT',
      );

      const split = ok<Split>(await get(`/billing/ip-accounts/${acc.id}/insurance/split`, desk));
      const bed = await bedRate(acc.id);
      const ratioBp = Math.floor((80_000 * 10_000) / bed);
      const associated = 2 * 50_000 + 2 * 30_000;
      const deduction = associated - Math.floor((associated * ratioBp) / 10_000);
      expect(split.split).toMatchObject({
        roomDifference: 2 * (bed - 80_000),
        ratioBp,
        proportionateDeduction: deduction,
      });
      const total = 2 * bed + 2 * 50_000 + 2 * 30_000;
      const admissible = total - 2 * (bed - 80_000) - deduction;
      expect(split.insuranceShare).toBe(admissible);

      // no approval yet: the final bill waits
      await readyToFinalise(a.id, acc.id);
      fails(await post(`/billing/ip-accounts/${acc.id}/finalise`, {}, exec), 409, 'PREAUTH_NOT_APPROVED');

      // pre-auth: documents first, then the payer's answers
      const p = ok<Preauth>(
        await post(`/billing/ip-accounts/${acc.id}/preauths`, { estimate: 300_000 }, desk),
        201,
      );
      expect(p.missingDocs).toEqual(['ID_PROOF']);
      fails(
        await post(`/billing/ip-accounts/${acc.id}/preauths`, { estimate: 1 }, desk),
        409,
        'PREAUTH_EXISTS',
      );
      fails(await act(p.id, { action: 'submit' }), 422, 'PREAUTH_DOCS_MISSING');
      ok(await upload(acc.id, 'ID_PROOF', desk), 201);
      expect(ok<Preauth>(await act(p.id, { action: 'submit' })).status).toBe('SENT');
      expect(ok<Preauth>(await act(p.id, { action: 'approve', amount: 200_000 })).approved).toBe(200_000);
      fails(await act(p.id, { action: 'approve', amount: 1 }), 409, 'PREAUTH_STEP_NOT_ALLOWED');
      // the bill is above 85 % of the approval: ask for more
      const capped = await accountOf(a.id);
      expect(capped.insurance).toMatchObject({ approved: 200_000, enhancementDue: true });
      expect(capped.summary.insuranceShare).toBe(200_000);
      ok(await act(p.id, { action: 'enhance', amount: 300_000 }));
      ok(await act(p.id, { action: 'query', note: 'Send the OT notes' }));
      expect(ok<Preauth>(await act(p.id, { action: 'reply' })).status).toBe('ENHANCEMENT_SENT');
      ok(await act(p.id, { action: 'approve', amount: 300_000 }));

      // the final bill: the insurer pays the admissible part, the patient the rest
      const fin = ok<Account>(await post(`/billing/ip-accounts/${acc.id}/finalise`, {}, exec));
      expect(fin.status).toBe('FINALISED');
      const ip = fin.invoices.find((i) => i.kind === 'IP' && i.status === 'FINAL')!;
      const b1 = ok<Bill>(await get(`/billing/invoices/${ip.id}`, exec));
      expect(b1.totals).toMatchObject({ net: total, payerShare: admissible, due: total - admissible });
      // the patient cannot pay the insurer's part
      fails(
        await post(
          '/billing/payments',
          { invoiceId: ip.id, mode: 'CASH', amount: total - admissible + 1 },
          cashier,
        ),
        422,
        'PAYMENT_EXCEEDS_DUE',
      );

      // the claim: drafted at the final bill, sent once the pack is complete
      const [claim] = (await insuranceOf(acc.id)).claims;
      expect(claim).toMatchObject({ status: 'DRAFT', expected: admissible, absorbed: 0 });
      expect(claim!.claimNo).toMatch(/^CLM\//);
      fails(
        await post(`/insurance/claims/${claim!.id}/actions`, { action: 'submit' }, desk),
        422,
        'CLAIM_DOCS_MISSING',
      );
      ok(await upload(acc.id, 'DISCHARGE_SUMMARY', desk), 201);
      expect(
        ok<Claim>(await post(`/insurance/claims/${claim!.id}/actions`, { action: 'submit' }, desk)).status,
      ).toBe('SUBMITTED');
      const pack = ok<{ items: { kind: string; present: boolean }[]; missingDocs: string[] }>(
        await get(`/insurance/claims/${claim!.id}/pack`, desk),
      );
      expect(pack.missingDocs).toEqual([]);
      expect(pack.items.map((i) => i.kind)).toEqual(['FINAL_BILL', 'ID_PROOF', 'DISCHARGE_SUMMARY']);
      // with the payer: the account cannot be reopened
      fails(
        await post(`/billing/ip-accounts/${acc.id}/reopen`, { reason: 'Missed a charge' }, accounts),
        409,
        'CLAIM_SUBMITTED',
      );

      // remittance: must add up, never more than owed; the payer's final word leaves a short payment
      const pay = (body: object) => post(`/insurance/claims/${claim!.id}/settlements`, body, accounts);
      const base = { utr: 'UTR0001', paidOn: dateIST() };
      fails(await pay({ ...base, gross: 250_000, tds: 25_000, net: 200_000 }), 422, 'SETTLEMENT_MISMATCH');
      fails(
        await pay({ ...base, gross: admissible + 1, tds: 0, net: admissible + 1 }),
        422,
        'SETTLEMENT_EXCEEDS_CLAIM',
      );
      const short = admissible - 250_000;
      const s1 = ok<Claim>(
        await pay({
          ...base,
          gross: 250_000,
          tds: 25_000,
          net: 225_000,
          deductions: [{ reason: 'Non-medical items', amount: short }],
          final: true,
        }),
        201,
      );
      expect(s1).toMatchObject({ status: 'SHORT_PAID', settled: 250_000, tds: 25_000, outstanding: short });
      fails(await pay({ ...base, gross: 100, tds: 0, net: 100 }), 409, 'DUPLICATE_UTR');

      // the shortfall: the desk cannot write it off; accounts moves it to the patient
      fails(
        await post(`/insurance/claims/${claim!.id}/write-off`, { reason: 'Small amount' }, desk),
        403,
        'PERMISSION_DENIED',
      );
      const rec = ok<Claim>(
        await post(`/insurance/claims/${claim!.id}/recover`, { reason: 'Policy limit' }, accounts),
      );
      expect(rec).toMatchObject({ status: 'RECOVERED', recovered: short, outstanding: 0 });
      const b2 = ok<Bill>(await get(`/billing/invoices/${ip.id}`, exec));
      expect(b2.totals).toMatchObject({ payerShare: 250_000, due: total - 250_000 });
    },
    FLOW_TIMEOUT,
  );
});

describe('PM-JAY package stay', () => {
  it(
    'the scheme pays the package, the patient nothing, the hospital carries the rest; never charged to the patient',
    async () => {
      const pmjay = await prisma.billingInsurancePayer.findUniqueOrThrow({ where: { code: 'PMJAY' } });
      const pkg = ok<{ id: string }>(
        await post(
          '/billing/packages',
          {
            code: `PK${randomInt(1e6)}`,
            name: 'Hernia repair (scheme)',
            amount: 300_000,
            stayDays: 1,
            insurancePayerId: pmjay.id,
            inclusions: [{ kind: 'SOURCE', ref: 'IP_MANUAL' }], // nothing of the kind is charged in this stay
          },
          exec,
        ),
        201,
      );
      const a = await admittedDaysAgo(2);
      const acc = await accountOf(a.id);
      ok(
        await put(
          `/billing/ip-accounts/${acc.id}/insurance`,
          { payerId: pmjay.id, policyNo: 'PMJAY-123' },
          desk,
        ),
      );
      await approvedPreauth(acc.id, 300_000);
      await readyToFinalise(a.id, acc.id);
      fails(await post(`/billing/ip-accounts/${acc.id}/finalise`, {}, exec), 422, 'SCHEME_PACKAGE_REQUIRED');

      ok(await put(`/billing/ip-accounts/${acc.id}/package`, { packageId: pkg.id }, exec));
      ok(await post(`/billing/ip-accounts/${acc.id}/bill`, {}, exec));
      const stay = 2 * (await bedRate(acc.id)) + 2 * 50_000;
      const view = await accountOf(a.id);
      expect(view.summary).toMatchObject({
        billable: 300_000 + stay,
        insuranceShare: 300_000 + stay,
        hospitalAbsorbs: stay,
        patientShare: 0,
      });
      const fin = ok<Account>(await post(`/billing/ip-accounts/${acc.id}/finalise`, {}, exec));
      expect(fin.status).toBe('SETTLED'); // nothing for the patient to pay
      const [claim] = (await insuranceOf(acc.id)).claims;
      expect(claim).toMatchObject({ expected: 300_000, absorbed: stay });

      ok(await post(`/insurance/claims/${claim!.id}/actions`, { action: 'submit' }, desk));
      ok(
        await post(`/insurance/claims/${claim!.id}/actions`, { action: 'reject', note: 'Not covered' }, desk),
      );
      fails(
        await post(`/insurance/claims/${claim!.id}/recover`, { reason: 'Rejected' }, accounts),
        409,
        'SCHEME_NO_PATIENT_CHARGE',
      );
      const mgmt = await loginAs(app, await createTestUser({ roles: ['MANAGEMENT'] }));
      const off = ok<Claim>(
        await post(`/insurance/claims/${claim!.id}/write-off`, { reason: 'Appeal lost' }, mgmt),
      );
      expect(off).toMatchObject({ status: 'WRITTEN_OFF', outstanding: 0 });
    },
    FLOW_TIMEOUT,
  );
});

describe('reimbursement, reopening and the desk tools', () => {
  it(
    'a reimbursement policy needs no approval and leaves the whole bill to the patient; a draft claim is cancelled on reopen',
    async () => {
      const payer = await newPayer({ type: 'INSURER' });
      const a = await admittedDaysAgo(1);
      const acc = await accountOf(a.id);
      ok(
        await put(
          `/billing/ip-accounts/${acc.id}/insurance`,
          { payerId: payer.id, policyNo: 'R-1', cashless: false },
          desk,
        ),
      );
      await readyToFinalise(a.id, acc.id);
      const fin = ok<Account>(await post(`/billing/ip-accounts/${acc.id}/finalise`, {}, exec));
      expect(fin.summary.insuranceShare).toBe(0);
      expect((await insuranceOf(acc.id)).claims).toHaveLength(0);
      ok(
        await post(
          `/billing/ip-accounts/${acc.id}/reopen`,
          { reason: 'Policy is cashless after all' },
          accounts,
        ),
      );

      // now cashless: approval, final bill, draft claim; reopening cancels the draft claim
      ok(await put(`/billing/ip-accounts/${acc.id}/insurance`, { payerId: payer.id, policyNo: 'R-1' }, desk));
      await approvedPreauth(acc.id, 1_000_000);
      ok(await post(`/billing/ip-accounts/${acc.id}/bill`, {}, exec));
      ok(await post(`/billing/ip-accounts/${acc.id}/finalise`, {}, exec));
      expect((await insuranceOf(acc.id)).claims.map((c) => c.status)).toEqual(['DRAFT']);
      ok(await post(`/billing/ip-accounts/${acc.id}/reopen`, { reason: 'Missed a charge' }, accounts));
      expect((await insuranceOf(acc.id)).claims.map((c) => c.status)).toEqual(['CANCELLED']);
    },
    FLOW_TIMEOUT,
  );

  it('estimates the patient share of a planned stay; ages what payers owe', async () => {
    const est = ok<{ roomDifference: number; proportionateDeduction: number; patient: number }>(
      await post(
        '/insurance/estimate',
        {
          roomRentCap: 500_000,
          category: 'PRIVATE',
          roomRatePerDay: 800_000,
          days: 3,
          associated: 600_000,
          other: 1_000_000,
        },
        exec,
      ),
    );
    expect(est).toEqual(
      expect.objectContaining({
        roomDifference: 900_000,
        proportionateDeduction: 225_000,
        patient: 1_125_000,
      }),
    );
    const ageing = ok<{ rows: { kind: string; total: number }[]; totals: Record<string, number> }>(
      await get('/insurance/ageing', accounts),
    );
    expect(Object.keys(ageing.totals)).toEqual(['0-30', '31-60', '61-90', '90+']);
    for (const r of ageing.rows) expect(r.total).toBeGreaterThan(0);
  });
});
