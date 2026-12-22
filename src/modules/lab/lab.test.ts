// Laboratory (A16) through the API: ordering and billing, tubes and samples, results with ranges by age / sex,
// critical calls, QC lock, authorisation with e-sign and reports, amendment versions, TAT, and the EMR hook.
import { randomInt } from 'node:crypto';
import { Router } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestUser, keepFresh, loginAs, type LoggedIn } from '../../../test/auth-helpers.js';
import {
  admitPatient,
  as,
  client,
  fails,
  ok,
  setUpCast,
  type Cast,
} from '../../../test/inpatient-fixtures.js';
import { makeApp } from '../../../test/make-app.js';
import { newId } from '../../lib/ids.js';
import { prisma } from '../../lib/prisma.js';
import { stringToDbDate } from '../../lib/time.js';
import { authRouter } from '../auth/routes.js';
import { billingRouter } from '../billing/routes.js';
import { emrInpatientRouter } from '../emr/ip-routes.js';
import { ipdRouter } from '../ipd/routes.js';
import { ensureCashPayerType } from '../masters/seed.js';
import { labRouter } from './routes.js';

const router = Router();
router.use(authRouter);
router.use(ipdRouter);
router.use(emrInpatientRouter);
router.use(billingRouter);
router.use(labRouter);
const app = makeApp(router);
const { get, post, patch } = client(app);

type Result = {
  id: string;
  version: number;
  value: number | null;
  display: string;
  flag: string;
  critical: boolean;
  refLow: number | null;
  refHigh: number | null;
  status: string;
  deltaFail: boolean;
  amendReason: string | null;
};
type Item = {
  id: string;
  lineId: string;
  status: string;
  sampleId: string | null;
  recollectOfId: string | null;
  test: { code: string };
  tat: {
    orderToReportMin: number | null;
    receiptToReportMin: number | null;
    targetMin: number;
    breached: boolean;
  };
  result: Result | null;
};
type Sample = { id: string; sampleNo: string; container: string; status: string; tests: string[] };
type Order = {
  id: string;
  orderNo: string;
  source: string;
  emrOrderId: string | null;
  paymentPending: boolean;
  lines: { id: string; code: string; status: string; charge: { status: string; settled: boolean } | null }[];
  items: Item[];
  samples: Sample[];
  reports: { id: string; reportNo: string; version: number; amended: boolean; results: number }[];
};
type Patient = { id: string; uhid: string };

let cast: Cast;
let tech: LoggedIn;
let path: LoggedIn; // pathologist
let cashier: LoggedIn;
let pathPassword: string;
let categoryId: string;
const HOUR = 3_600_000;
const tag = randomInt(36 ** 4)
  .toString(36)
  .toUpperCase();
let seq = 0;
const code = (p: string) => `${p}${tag}_${++seq}`;

beforeAll(async () => {
  cast = await setUpCast(app);
  await prisma.$transaction((tx) => ensureCashPayerType(tx));
  await prisma.setting.deleteMany({
    where: { OR: [{ key: { startsWith: 'lab.' } }, { key: { startsWith: 'billing.' } }] },
  });
  const techUser = await createTestUser({ roles: ['LAB_TECHNICIAN'] });
  const pathUser = await createTestUser({ roles: ['PATHOLOGIST'] });
  const cashierUser = await createTestUser({ roles: ['CASHIER'] });
  pathPassword = pathUser.password;
  [tech, path, cashier] = await Promise.all([
    loginAs(app, techUser),
    loginAs(app, pathUser),
    loginAs(app, cashierUser),
  ]);
  ok(await post('/billing/shifts', { openingCash: 0 }, cashier), 201);
  const cat = await prisma.mastersServiceCategory.create({
    data: { code: `LAB${randomInt(1e9)}`, name: 'Lab test' },
  });
  categoryId = cat.id;
});
beforeEach(async () => {
  await keepFresh(app, cast.doctor, cast.nurse, cast.admin, tech, path, cashier);
});
afterAll(async () => {
  await prisma.setting.deleteMany({
    where: { OR: [{ key: { startsWith: 'lab.' } }, { key: { startsWith: 'ipd.' } }] },
  });
  await prisma.$disconnect();
});

// ---- helpers -------------------------------------------------------------------------------------------------------
async function newPatient(gender: 'M' | 'F', dob: string): Promise<Patient> {
  const lastName = `Lab${randomInt(1e9)}`;
  const row = await prisma.patientPatient.create({
    data: {
      uhid: `TEST/LAB/${newId()}`,
      firstName: 'Lab',
      lastName,
      searchName: `lab ${lastName.toLowerCase()}`,
      gender,
      dateOfBirth: stringToDbDate(dob),
      mobile: `9${String(randomInt(1e9)).padStart(9, '0')}`,
    },
  });
  return { id: row.id, uhid: row.uhid };
}
const service = (name: string, rate: bigint) =>
  prisma.mastersService.create({ data: { code: `LAB${randomInt(1e9)}`, name, categoryId, rate } });

async function newTest(body: Record<string, unknown> = {}) {
  return ok<{ id: string; code: string }>(
    await post(
      '/lab/tests',
      {
        code: code('T'),
        name: 'Test analyte',
        department: 'BIOCHEM',
        sampleType: 'SERUM',
        container: 'SST',
        unit: 'mg/dL',
        decimals: 1,
        tatStatMin: 60,
        tatRoutineMin: 240,
        ...body,
      },
      path,
    ),
    201,
  );
}
/** Haemoglobin with sex / age ranges (made-up limits for the test, not clinical advice). */
const hbRanges = [
  { sex: 'M', ageFromDays: 4380, low: 13, high: 17, criticalLow: 7, criticalHigh: 20 },
  { sex: 'F', ageFromDays: 4380, low: 12, high: 15, criticalLow: 7, criticalHigh: 20 },
  { sex: 'ANY', ageFromDays: 0, ageToDays: 4380, low: 11, high: 14, criticalLow: 7, criticalHigh: 20 },
];
const newHb = () =>
  newTest({
    name: 'Haemoglobin',
    department: 'HAEM',
    sampleType: 'WHOLE_BLOOD',
    container: 'EDTA',
    unit: 'g/dL',
    ranges: hbRanges,
  });

const order = async (patient: Patient, codes: string[], extra: Record<string, unknown> = {}) =>
  ok<Order>(
    await post('/lab/orders', { patientId: patient.id, codes, priority: 'STAT', ...extra }, cast.doctor),
    201,
  );
const labels = async (o: Order) => ok<Order>(await post(`/lab/orders/${o.id}/labels`, {}, cast.nurse));
const collect = (sampleId: string, scan: string) =>
  post(`/lab/samples/${sampleId}/collect`, { patientScan: scan, site: 'Left arm' }, cast.nurse);
const receive = async (sampleNos: string[], expected: string[] = []) =>
  ok<{ received: string[]; missing: string[]; unknown: string[]; notCollected: string[] }>(
    await post('/lab/samples/receive', { sampleNos, expectedSampleNos: expected }, tech),
  );
const getOrder = async (id: string) => ok<Order>(await get(`/lab/orders/${id}`, path));

/** Ordered (STAT, so no payment wait), labelled, collected and received: ready for results. */
async function ready(patient: Patient, codes: string[], extra: Record<string, unknown> = {}) {
  const o = await labels(await order(patient, codes, extra));
  for (const s of o.samples) ok(await collect(s.id, patient.uhid));
  await receive(o.samples.map((s) => s.sampleNo));
  return getOrder(o.id);
}
const itemOf = (o: Order, testCode: string) =>
  o.items.find((i) => i.test.code === testCode && i.status !== 'REJECTED')!;
const enter = (entries: Record<string, unknown>[], who = tech) => post('/lab/results', { entries }, who);
const verify = (resultIds: string[]) => post('/lab/results/verify', { resultIds }, tech);
const authorise = (resultIds: string[], password = pathPassword) =>
  post('/lab/results/authorise', { resultIds, password }, path);
const logCall = (resultId: string, extra: Record<string, unknown> = {}) =>
  post(
    '/lab/critical-calls',
    { resultId, informedTo: 'Dr Mehta', role: 'Doctor', readBack: true, ...extra },
    tech,
  );

/** Enter, verify and authorise one value; returns the result and the report. */
async function release(o: Order, testCode: string, value: number) {
  const r = ok<{ results: Result[] }>(await enter([{ itemId: itemOf(o, testCode).id, value }])).results[0]!;
  ok(await verify([r.id]));
  if (r.critical) ok(await logCall(r.id), 201);
  const a = ok<{ reports: { reportId: string; reportNo: string; version: number }[] }>(
    await authorise([r.id]),
  );
  return { result: r, report: a.reports[0]! };
}

// ---- tests -----------------------------------------------------------------------------------------------------------
describe('ordering, tubes and samples', () => {
  it('groups tests into tubes in draw order with daily sample numbers; a wrong wristband is refused', async () => {
    const hb = await newHb();
    const glu = await newTest({ name: 'Glucose' });
    const pt = await newTest({
      name: 'Prothrombin time',
      department: 'COAG',
      sampleType: 'PLASMA',
      container: 'CITRATE',
      unit: 's',
    });
    const p = await newPatient('M', '1980-05-05');
    const o = await labels(await order(p, [hb.code, glu.code, pt.code]));
    expect(o.orderNo).toMatch(/^LAB\/\d{4}-\d{2}\/\d{6}$/);
    expect(o.samples.map((s) => s.container)).toEqual(['CITRATE', 'SST', 'EDTA']);
    for (const s of o.samples) expect(s.sampleNo).toMatch(/^S\d{6}-\d{5}$/);
    fails(await post(`/lab/orders/${o.id}/labels`, {}, cast.nurse), 409, 'NOTHING_TO_LABEL');

    const other = await newPatient('F', '1990-01-01');
    fails(await collect(o.samples[0]!.id, other.uhid), 409, 'PATIENT_MISMATCH');
    ok(await collect(o.samples[0]!.id, p.uhid.toLowerCase()));
    fails(await collect(o.samples[0]!.id, p.uhid), 409, 'LAB_SAMPLE_STATE');

    const r = await receive(
      [o.samples[0]!.sampleNo, o.samples[1]!.sampleNo, 'S000000-99999'],
      o.samples.map((s) => s.sampleNo),
    );
    expect(r.received).toEqual([o.samples[0]!.sampleNo]);
    expect(r.notCollected).toEqual([o.samples[1]!.sampleNo]);
    expect(r.unknown).toEqual(['S000000-99999']);
    expect(r.missing).toEqual([o.samples[2]!.sampleNo]);
  });

  it('an outpatient test is charged at order and collected only after payment (STAT may skip)', async () => {
    const svc = await service('Lipid test', 45_000n);
    const t = await newTest({ name: 'Cholesterol', serviceId: svc.id });
    const p = await newPatient('F', '1975-02-02');
    const o = await labels(await order(p, [t.code], { priority: 'ROUTINE' }));
    expect(o.source).toBe('WALK_IN');
    expect(o.paymentPending).toBe(true);
    const charge = await prisma.billingCharge.findFirstOrThrow({
      where: { sourceModule: 'LAB', sourceRef: o.lines[0]!.id },
    });
    expect(charge.rate).toBe(45_000n);
    fails(await collect(o.samples[0]!.id, p.uhid), 409, 'PAYMENT_PENDING');

    const draft = ok<{ id: string }>(
      await request(app)
        .post('/billing/invoices')
        .set(as(cashier))
        .set('Idempotency-Key', newId())
        .send({ patientId: p.id, chargeIds: [charge.id] }),
      201,
    );
    const fin = ok<{ id: string; totals: { net: number } }>(
      await post(`/billing/invoices/${draft.id}/finalize`, {}, cashier),
    );
    const paid = await request(app)
      .post('/billing/payments')
      .set(as(cashier))
      .set('Idempotency-Key', newId())
      .send({ invoiceId: fin.id, mode: 'CASH', amount: fin.totals.net });
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    const after = ok<Order>(await collect(o.samples[0]!.id, p.uhid));
    expect(after.paymentPending).toBe(false);
    expect(after.samples[0]!.status).toBe('COLLECTED');

    // cancelling a billed test is refused; an unbilled one cancels its charge
    fails(
      await post(
        `/lab/orders/${o.id}/lines/${o.lines[0]!.id}/cancel`,
        { reason: 'Changed mind' },
        cast.doctor,
      ),
      409,
      'LAB_ALREADY_COLLECTED',
    );
    const o2 = await order(p, [t.code], { priority: 'ROUTINE' });
    const c2 = ok<Order>(
      await post(
        `/lab/orders/${o2.id}/lines/${o2.lines[0]!.id}/cancel`,
        { reason: 'Ordered twice' },
        cast.doctor,
      ),
    );
    expect(c2.lines[0]!.status).toBe('CANCELLED');
    expect(c2.items[0]!.status).toBe('CANCELLED');
    expect(
      (await prisma.billingCharge.findFirstOrThrow({ where: { sourceRef: o2.lines[0]!.id } })).status,
    ).toBe('CANCELLED');
  });

  it('a rejected tube re-orders its tests in a new tube; a panel and its own test in one order is refused', async () => {
    const glu = await newTest({ name: 'Glucose' });
    const urea = await newTest({ name: 'Urea' });
    const p = await newPatient('M', '1970-07-07');
    const o = await ready(p, [glu.code, urea.code]);
    const tube = o.samples[0]!;
    const after = ok<Order>(
      await post(`/lab/samples/${tube.id}/reject`, { reason: 'HAEMOLYSED', note: 'Pink serum' }, tech),
    );
    expect(after.samples.find((s) => s.id === tube.id)!.status).toBe('REJECTED');
    const fresh = after.samples.find((s) => s.id !== tube.id)!;
    expect(fresh.status).toBe('LABELLED');
    expect(fresh.tests.sort()).toEqual([glu.code, urea.code].sort());
    expect(after.items.filter((i) => i.status === 'REJECTED')).toHaveLength(2);
    expect(after.items.filter((i) => i.status === 'ORDERED').every((i) => i.recollectOfId)).toBe(true);

    const panel = ok<{ code: string }>(
      await post('/lab/panels', { code: code('P'), name: 'Renal', testIds: [glu.id, urea.id] }, path),
      201,
    );
    fails(
      await post('/lab/orders', { patientId: p.id, codes: [panel.code, glu.code] }, cast.doctor),
      422,
      'LAB_TEST_DUPLICATE',
    );
    const viaPanel = await order(p, [panel.code]);
    expect(viaPanel.lines).toHaveLength(1);
    expect(viaPanel.items).toHaveLength(2);
  });
});

describe('results', () => {
  it(
    'picks the reference range by age and sex and snapshots it on the result',
    { timeout: 180_000 },
    async () => {
      const hb = await newHb();
      const man = await newPatient('M', '1985-01-01');
      const woman = await newPatient('F', '1985-01-01');
      const child = await newPatient(
        'M',
        new Date(Date.now() - 5 * 365 * 24 * HOUR).toISOString().slice(0, 10),
      );
      const results: Record<string, Result> = {};
      for (const [name, p] of Object.entries({ man, woman, child })) {
        const o = await ready(p, [hb.code]);
        results[name] = ok<{ results: Result[] }>(
          await enter([{ itemId: itemOf(o, hb.code).id, value: 12.5 }]),
        ).results[0]!;
      }
      expect(results.man).toMatchObject({ flag: 'L', refLow: 13, refHigh: 17, critical: false });
      expect(results.woman).toMatchObject({ flag: 'N', refLow: 12, refHigh: 15 });
      expect(results.child).toMatchObject({ flag: 'N', refLow: 11, refHigh: 14 });
    },
  );

  it(
    'refuses a number outside the measuring range unless qualified or diluted; works out formula tests',
    { timeout: 180_000 },
    async () => {
      const glu = await newTest({ name: 'Glucose', amrLow: 10, amrHigh: 600 });
      const p = await newPatient('M', '1960-01-01');
      const o = await ready(p, [glu.code]);
      const id = itemOf(o, glu.code).id;
      fails(await enter([{ itemId: id, value: 750 }]), 422, 'OUT_OF_AMR');
      const q = ok<{ results: Result[] }>(await enter([{ itemId: id, value: 600, qualifier: '>' }]))
        .results[0]!;
      expect(q.display).toBe('> 600.0');
      const d = ok<{ results: Result[] }>(await enter([{ itemId: id, value: 750, dilution: 10 }]))
        .results[0]!;
      expect(d.version).toBe(2); // a rerun is a new version (the refused 750 stored nothing)
      expect((await prisma.labResult.findMany({ where: { itemId: id, status: 'SUPERSEDED' } })).length).toBe(
        1,
      );

      const tc = await newTest({ name: 'Total cholesterol' });
      const hdl = await newTest({ name: 'HDL' });
      const tg = await newTest({ name: 'Triglycerides' });
      const ldl = await newTest({
        name: 'LDL (calculated)',
        resultType: 'FORMULA',
        formula: `${tc.code} - ${hdl.code} - ${tg.code} / 5`,
      });
      const lo = await ready(p, [tc.code, hdl.code, tg.code, ldl.code]);
      fails(await enter([{ itemId: itemOf(lo, ldl.code).id, value: 1 }]), 422, 'FORMULA_COMPUTED');
      const made = ok<{ results: Result[] }>(
        await enter([
          { itemId: itemOf(lo, tc.code).id, value: 200 },
          { itemId: itemOf(lo, hdl.code).id, value: 50 },
          { itemId: itemOf(lo, tg.code).id, value: 150 },
        ]),
      );
      expect(made.results.find((r) => r.display === '120.0')).toBeTruthy(); // 200 - 50 - 150/5
    },
  );

  it('a critical result cannot be authorised until the call is logged with read-back', async () => {
    const hb = await newHb();
    const p = await newPatient('F', '1950-01-01');
    const o = await ready(p, [hb.code]);
    const r = ok<{ results: Result[]; critical: string[] }>(
      await enter([{ itemId: itemOf(o, hb.code).id, value: 5.2 }]),
    );
    expect(r.results[0]).toMatchObject({ flag: 'LL', critical: true });
    expect(r.critical).toEqual([r.results[0]!.id]);
    ok(await verify([r.results[0]!.id]));
    fails(await authorise([r.results[0]!.id]), 422, 'CRITICAL_CALL_MISSING');
    const pending = ok<{ resultId: string; escalate: boolean }[]>(await get('/lab/critical', tech));
    expect(pending.some((x) => x.resultId === r.results[0]!.id)).toBe(true);
    expect((await logCall(r.results[0]!.id, { readBack: false })).status).toBe(422);
    const call = ok<{ minutes: number; informedTo: string }>(await logCall(r.results[0]!.id), 201);
    expect(call.informedTo).toBe('Dr Mehta');
    const a = ok<{ reports: { reportNo: string; version: number }[] }>(await authorise([r.results[0]!.id]));
    expect(a.reports[0]!.reportNo).toMatch(/^RPT\/\d{2}-\d{2}\/\d{7}$/);
    expect(a.reports[0]!.version).toBe(1);
    const after = ok<{ resultId: string }[]>(await get('/lab/critical', tech));
    expect(after.some((x) => x.resultId === r.results[0]!.id)).toBe(false);
  });

  it('authorising needs the pathologist’s own password; the report PDF is stored with its hash', async () => {
    const glu = await newTest({ name: 'Glucose' });
    const p = await newPatient('M', '1990-01-01');
    const o = await ready(p, [glu.code]);
    const r = ok<{ results: Result[] }>(await enter([{ itemId: itemOf(o, glu.code).id, value: 98 }]))
      .results[0]!;
    fails(await authorise([r.id]), 409, 'LAB_RESULT_STATE'); // not verified yet
    ok(await verify([r.id]));
    fails(await authorise([r.id], 'wrong-password'), 422, 'SIGNATURE_INVALID');
    ok(await authorise([r.id]));
    const after = await getOrder(o.id);
    expect(after.reports).toHaveLength(1);
    const pdf = await request(app).get(`/lab/reports/${after.reports[0]!.id}/pdf`).set(as(cast.doctor));
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toContain('application/pdf');
    const row = await prisma.labReport.findUniqueOrThrow({ where: { id: after.reports[0]!.id } });
    expect(row.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('computes turnaround time against the STAT / routine target', async () => {
    const glu = await newTest({ name: 'Glucose', tatStatMin: 60, tatRoutineMin: 240 });
    const p = await newPatient('F', '1988-08-08');
    const o = await ready(p, [glu.code]);
    await release(o, glu.code, 101);
    const done = itemOf(await getOrder(o.id), glu.code);
    expect(done.status).toBe('AUTHORISED');
    expect(done.tat).toMatchObject({ targetMin: 60, breached: false });
    expect(done.tat.orderToReportMin).toBeGreaterThanOrEqual(0);
    expect(done.tat.receiptToReportMin).toBeGreaterThanOrEqual(0);
    // received 3 hours (ordered 3 h 10 min) before it was reported: over the 60-minute STAT target
    const item = await prisma.labOrderItem.findUniqueOrThrow({ where: { id: done.id } });
    const reportedAt = item.authorisedAt!.getTime();
    await prisma.labOrderItem.update({
      where: { id: done.id },
      data: { createdAt: new Date(reportedAt - 190 * 60_000), receivedAt: new Date(reportedAt - 3 * HOUR) },
    });
    const late = itemOf(await getOrder(o.id), glu.code);
    expect(late.tat).toMatchObject({ orderToReportMin: 190, receiptToReportMin: 180, breached: true });
  });
});

describe('amendment', () => {
  it('an authorised result is never overwritten: amendment makes a new version and an amended report', async () => {
    const glu = await newTest({ name: 'Glucose' });
    const p = await newPatient('M', '1979-09-09');
    const o = await ready(p, [glu.code]);
    const { result } = await release(o, glu.code, 180);

    const amend = (body: Record<string, unknown>) => post(`/lab/results/${result.id}/amend`, body, path);
    expect((await amend({ value: 108, password: pathPassword })).status).toBe(422); // reason required (VALIDATION_FAILED)
    fails(
      await amend({ value: 108, reason: 'Transcription error', password: 'nope' }),
      422,
      'SIGNATURE_INVALID',
    );
    const a = ok<{ reports: { version: number }[] }>(
      await amend({ value: 108, reason: 'Transcription error', password: pathPassword }),
    );
    expect(a.reports[0]!.version).toBe(2);

    const rows = await prisma.labResult.findMany({
      where: { itemId: itemOf(o, glu.code).id },
      orderBy: { version: 'asc' },
    });
    expect(rows.map((r) => [r.version, r.status, Number(r.valueNum)])).toEqual([
      [1, 'SUPERSEDED', 180],
      [2, 'AUTHORISED', 108],
    ]);
    expect(rows[1]!.amendReason).toBe('Transcription error');
    const after = await getOrder(o.id);
    expect(after.reports.map((r) => [r.version, r.amended])).toEqual([
      [1, false],
      [2, true],
    ]);
    fails(
      await post(
        `/lab/results/${result.id}/amend`,
        { value: 1, reason: 'Again', password: pathPassword },
        path,
      ),
      409,
      'LAB_RESULT_STATE',
    );

    // the database itself refuses to change or delete a result row that was authorised
    await expect(
      prisma.labResult.update({ where: { id: rows[1]!.id }, data: { valueNum: 99 } }),
    ).rejects.toThrow();
    await expect(prisma.labResult.delete({ where: { id: rows[0]!.id } })).rejects.toThrow();
    const msgs = await prisma.notifyMessage.findMany({ where: { template: 'lab.report_amended' } });
    expect(msgs.length).toBeGreaterThan(0);
  });
});

describe('quality control', () => {
  it('a Westgard reject locks the analyzer + test until a corrective action and a passing run', async () => {
    const glu = await newTest({ name: 'Glucose' });
    const analyzer = ok<{ id: string }>(
      await post('/lab/analyzers', { code: code('AN'), name: 'Chem 1', department: 'BIOCHEM' }, path),
      201,
    );
    const mat = ok<{ id: string }>(
      await post(
        '/lab/qc/materials',
        { analyzerId: analyzer.id, testId: glu.id, lot: 'L1', level: 1, mean: 100, sd: 5 },
        path,
      ),
      201,
    );
    const run = (value: number) => post('/lab/qc/runs', { materialId: mat.id, value }, tech);
    const bad = ok<{ run: { outcome: string; z: number }; locked: boolean }>(await run(120), 201);
    expect(bad.run).toMatchObject({ outcome: 'REJECT_1_3S', z: 4 });
    expect(bad.locked).toBe(true);

    const p = await newPatient('F', '1982-02-02');
    const o = await ready(p, [glu.code]);
    const r = ok<{ results: Result[] }>(
      await enter([{ itemId: itemOf(o, glu.code).id, value: 95, analyzerId: analyzer.id }]),
    ).results[0]!;
    fails(await verify([r.id]), 423, 'QC_LOCKED');
    const wl = ok<{ item: { id: string }; qcLocked: boolean }[]>(
      await get('/lab/worklist?status=TO_VERIFY', tech),
    );
    expect(wl.find((w) => w.item.id === itemOf(o, glu.code).id)?.qcLocked).toBe(true);

    // a passing run without a corrective action does not unlock
    expect(ok<{ locked: boolean; unlocked: boolean }>(await run(101), 201)).toMatchObject({
      locked: true,
      unlocked: false,
    });
    const locks = ok<{ id: string }[]>(await get('/lab/qc/locks?open=true', tech));
    const lock = locks.find(Boolean)!;
    expect((await post(`/lab/qc/locks/${lock.id}/action`, { action: 'Recalibrated' }, tech)).status).toBe(
      403,
    );
    ok(await post(`/lab/qc/locks/${lock.id}/action`, { action: 'Recalibrated; fresh control vial' }, path));
    expect(ok<{ locked: boolean; unlocked: boolean }>(await run(99), 201)).toMatchObject({
      locked: false,
      unlocked: true,
    });
    ok(await verify([r.id]));
    const chart = ok<{ runs: unknown[] }>(await get(`/lab/qc/runs?materialId=${mat.id}`, tech));
    expect(chart.runs).toHaveLength(3);
  });
});

describe('inpatients', () => {
  it('an EMR LAB order with a lab code makes the lab order; it is charged at collection; stopping cancels', async () => {
    const svc = await service('CBC', 30_000n);
    const hb = await newTest({
      name: 'Haemoglobin',
      department: 'HAEM',
      sampleType: 'WHOLE_BLOOD',
      container: 'EDTA',
      serviceId: svc.id,
      ranges: hbRanges,
    });
    const { a } = await admitPatient(app, cast);
    const emr = ok<{ id: string }>(
      await post(
        `/emr/admissions/${a.id}/orders`,
        { category: 'LAB', title: 'Hb', code: hb.code, priority: 'URGENT' },
        cast.doctor,
      ),
      201,
    );
    const list = ok<{ id: string }[]>(await get(`/lab/orders?admissionId=${a.id}`, cast.nurse));
    expect(list).toHaveLength(1);
    const o = await labels(await getOrder(list[0]!.id));
    expect(o).toMatchObject({ source: 'IPD', emrOrderId: emr.id });
    expect(o.lines[0]!.charge).toBeNull(); // not charged until collected
    ok(await collect(o.samples[0]!.id, a.ipNo));
    const charge = await prisma.billingCharge.findFirstOrThrow({
      where: { sourceModule: 'LAB', sourceRef: o.lines[0]!.id },
    });
    expect(charge.admissionId).toBe(a.id);
    expect(charge.rate).toBe(30_000n);

    // an unknown code stays a plain EMR order; a stopped order cancels the tests not collected
    ok(
      await post(
        `/emr/admissions/${a.id}/orders`,
        { category: 'LAB', title: 'Something else', code: 'NOPE' },
        cast.doctor,
      ),
      201,
    );
    expect(ok<unknown[]>(await get(`/lab/orders?admissionId=${a.id}`, cast.nurse))).toHaveLength(1);
    const emr2 = ok<{ id: string }>(
      await post(
        `/emr/admissions/${a.id}/orders`,
        { category: 'LAB', title: 'Hb again', code: hb.code },
        cast.doctor,
      ),
      201,
    );
    ok(await post(`/emr/orders/${emr2.id}/stop`, { reason: 'Not needed' }, cast.doctor));
    const stopped = await prisma.labOrder.findUniqueOrThrow({
      where: { emrOrderId: emr2.id },
      include: { items: true, lines: true },
    });
    expect(stopped.items.every((i) => i.status === 'CANCELLED')).toBe(true);
    expect(stopped.lines[0]!.status).toBe('CANCELLED');
  });
});

describe('permissions', () => {
  it('only lab roles enter results; a nurse cannot authorise; masters need lab.master.manage', async () => {
    expect(
      (await post('/lab/results', { entries: [{ itemId: newId(), value: 1 }] }, cast.nurse)).status,
    ).toBe(403);
    expect((await post('/lab/results/authorise', { resultIds: [newId()], password: 'x' }, tech)).status).toBe(
      403,
    );
    expect(
      (
        await post(
          '/lab/tests',
          { code: 'X', name: 'X', department: 'HAEM', sampleType: 'SERUM', container: 'SST' },
          tech,
        )
      ).status,
    ).toBe(403);
    expect((await patch(`/lab/analyzers/${newId()}`, { name: 'X1' }, cast.doctor)).status).toBe(403);
  });
});
