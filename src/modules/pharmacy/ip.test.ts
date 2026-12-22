// Inpatient pharmacy (A13): verification, the STAT queue, issue → receive with charges, returns credited exactly once,
// transfers posting both stores, cart fill, the NDPS register and the pharmacy discharge clearance.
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
import { addDays, dateIST, stringToDbDate } from '../../lib/time.js';
import { authRouter } from '../auth/routes.js';
import { billingInpatientRouter } from '../billing/ip-routes.js';
import { billingRouter } from '../billing/routes.js';
import { creditCharge } from '../billing/service.js';
import { emrInpatientRouter } from '../emr/ip-routes.js';
import { ipdRouter } from '../ipd/routes.js';
import { ensureCashPayerType, ensureInpatientBillingMasters } from '../masters/seed.js';
import { nursingRouter } from '../nursing/routes.js';
import { stockRouter } from '../stock/routes.js';
import { ensureMainStore, mainStoreId, moveStock } from '../stock/service.js';
import { pharmacyInpatientRouter } from './ip-routes.js';

const router = Router();
router.use(authRouter);
router.use(ipdRouter);
router.use(emrInpatientRouter);
router.use(nursingRouter);
router.use(billingRouter);
router.use(billingInpatientRouter);
router.use(stockRouter);
router.use(pharmacyInpatientRouter);
const app = makeApp(router);
const { get } = client(app);
/** POST with an Idempotency-Key (the endpoints that create stock / charge documents need one). */
const post = (path: string, body: object, who: LoggedIn, key = newId()) =>
  request(app).post(path).set(as(who)).set('Idempotency-Key', key).send(body);
const put = (path: string, body: object, who: LoggedIn) => request(app).put(path).set(as(who)).send(body);

type Pick = { id: string; batchId: string; qty: number; receivedQty: number | null; returnedQty: number };
type Indent = {
  id: string;
  indentNo: string;
  type: string;
  status: string;
  priority: string;
  discrepancy: boolean;
  witness: { id: string } | null;
  lines: { id: string; qty: number; orderId: string | null; item: { id: string }; picks: Pick[] }[];
};
type OrderRow = {
  order: { id: string; orderNo: string };
  review: {
    status: string;
    unitsPerDose: number;
    queryText: string | null;
    answerText: string | null;
  } | null;
  escalate: boolean;
  waitingMinutes: number;
};
type Worklist = { stat: OrderRow[]; new: OrderRow[]; issues: Indent[] };
type IpReturn = { id: string; status: string; credit: number; lines: { id: string; qty: number }[] };

let cast: Cast;
let pharm: LoggedIn;
let pharm2: LoggedIn;
let pharm2Creds: { username: string; password: string };
let pharmId: string;
let main: string;

beforeAll(async () => {
  cast = await setUpCast(app);
  await prisma.setting.deleteMany({ where: { key: { startsWith: 'pharmacy.' } } });
  await prisma.$transaction(async (tx) => {
    await ensureMainStore(tx);
    await ensureCashPayerType(tx);
    await ensureInpatientBillingMasters(tx);
  });
  main = await mainStoreId();
  const p1 = await createTestUser({ roles: ['PHARMACIST'] });
  const p2 = await createTestUser({ roles: ['PHARMACIST'] });
  pharmId = p1.id;
  pharm2Creds = { username: p2.username, password: p2.password };
  pharm = await loginAs(app, p1);
  pharm2 = await loginAs(app, p2);
});
beforeEach(async () => {
  await keepFresh(app, cast.admin, cast.sister, cast.doctor, cast.nurse, cast.nurse2, pharm, pharm2);
});
afterAll(async () => {
  await prisma.setting.deleteMany({
    where: {
      OR: [
        { key: { startsWith: 'ipd.' } },
        { key: { startsWith: 'nursing.' } },
        { key: { startsWith: 'emr.' } },
        { key: { startsWith: 'pharmacy.' } },
      ],
    },
  });
  await prisma.$disconnect();
});

const today = () => dateIST();
const tag = () => randomInt(1e9).toString(36).toUpperCase();

/** A drug with stock in a store: one batch per entry (expiry in days from today), MRP ₹112 incl. 12 % GST. */
async function drugWithStock(
  name: string,
  batches: { qty: number; expiryDays: number }[],
  extra: { schedule?: 'NONE' | 'H1' | 'X' | 'NDPS'; genericName?: string; storeId?: string } = {},
) {
  const item = await prisma.stockItem.create({
    data: {
      code: `IPD${tag()}`,
      name: `${name} ${tag()}`,
      genericName: extra.genericName ?? name,
      strength: '500 mg',
      gstRateBp: 1200,
      hsn: '3004',
      barcode: `891${randomInt(1e9)}`,
      schedule: extra.schedule ?? 'NONE',
    },
  });
  const ids: string[] = [];
  for (const b of batches) {
    const batch = await prisma.stockBatch.create({
      data: {
        itemId: item.id,
        batchNo: `B${tag()}`,
        expiry: stringToDbDate(addDays(today(), b.expiryDays)),
        mrp: 11_200n,
        purchaseRate: 8_000n,
      },
    });
    await prisma.$transaction((tx) =>
      moveStock(
        tx,
        {
          storeId: extra.storeId ?? main,
          batchId: batch.id,
          itemId: item.id,
          qty: b.qty,
          type: 'PURCHASE',
          refType: 'TEST',
          refId: batch.id,
        },
        { actorId: pharmId },
      ),
    );
    ids.push(batch.id);
  }
  return { item, batchIds: ids };
}

const stockOf = async (storeId: string, itemId: string) =>
  (await prisma.stockBalance.aggregate({ where: { storeId, itemId }, _sum: { qty: true } }))._sum.qty ?? 0;

/** Every ledger row of the store x batch adds up: balance_after = the one before + qty; the last = the balance. */
async function expectLedgerConsistent(storeId: string, batchId: string) {
  const rows = await prisma.stockLedger.findMany({
    where: { storeId, batchId },
    orderBy: [{ at: 'asc' }, { id: 'asc' }],
  });
  let running = 0;
  for (const r of rows) {
    running += r.qty;
    expect(r.balanceAfter).toBe(running);
  }
  const bal = await prisma.stockBalance.findUnique({ where: { storeId_batchId: { storeId, batchId } } });
  expect(bal?.qty ?? 0).toBe(running);
  return rows;
}

async function order(
  admissionId: string,
  med: {
    itemId?: string;
    drugName: string;
    frequency: string;
    dose?: number;
    doseUnit?: string;
    durationDays?: number;
    priority?: 'STAT' | 'ROUTINE';
  },
) {
  return ok<{ id: string; orderNo: string }>(
    await post(
      `/emr/admissions/${admissionId}/orders`,
      {
        category: 'MEDICATION',
        priority: med.priority ?? 'ROUTINE',
        medication: {
          ...(med.itemId ? { stockItemId: med.itemId } : {}),
          drugName: med.drugName,
          genericName: med.drugName,
          dose: med.dose ?? 1,
          doseUnit: med.doseUnit ?? 'tab',
          route: 'ORAL',
          frequency: med.frequency,
          ...(med.durationDays ? { durationDays: med.durationDays } : {}),
        },
      },
      cast.doctor,
    ),
    201,
  );
}

const verify = (orderId: string, body: object = {}) =>
  post(`/pharmacy/ip/orders/${orderId}/verify`, body, pharm);

/** Issue → check → dispatch → receive in full; returns the received indent. */
async function issueAndReceive(admissionId: string, orderId: string, qty: number, checker: LoggedIn = pharm) {
  const issue = ok<Indent>(
    await post('/pharmacy/ip/issues', { admissionId, lines: [{ orderId, qty }] }, pharm),
    201,
  );
  ok(await post(`/pharmacy/indents/${issue.id}/check`, {}, checker));
  ok(await post(`/pharmacy/indents/${issue.id}/dispatch`, {}, pharm));
  return ok<Indent>(
    await post(`/pharmacy/indents/${issue.id}/receive`, { scannedCode: issue.indentNo }, cast.nurse),
  );
}

describe('order verification and the worklist', () => {
  it('STAT orders wait at the top, oldest first, escalated after 20 minutes; other running orders are new orders', async () => {
    const { a, wardId } = await admitPatient(app, cast);
    const { item } = await drugWithStock('Ceftriaxone', [{ qty: 50, expiryDays: 400 }]);
    const first = await order(a.id, {
      itemId: item.id,
      drugName: item.name,
      frequency: 'STAT',
      priority: 'STAT',
    });
    const second = await order(a.id, {
      itemId: item.id,
      drugName: item.name,
      frequency: 'STAT',
      priority: 'STAT',
    });
    const routine = await order(a.id, {
      itemId: item.id,
      drugName: item.name,
      frequency: '1-0-1',
      durationDays: 5,
    });
    // the first STAT order has been waiting 25 minutes
    await prisma.emrOrder.update({
      where: { id: first.id },
      data: { createdAt: new Date(Date.now() - 25 * 60_000) },
    });

    const w = ok<Worklist>(await get(`/pharmacy/ip/worklist?wardId=${wardId}`, pharm));
    expect(w.stat.map((r) => r.order.id)).toEqual([first.id, second.id]);
    expect(w.stat[0]).toMatchObject({ escalate: true });
    expect(w.stat[0]!.waitingMinutes).toBeGreaterThanOrEqual(25);
    expect(w.stat[1]).toMatchObject({ escalate: false });
    expect(w.new.map((r) => r.order.id)).toEqual([routine.id]);

    // once issued, a STAT order leaves the lane; the issue shows in the issues lane
    ok(await verify(first.id));
    const issue = ok<Indent>(
      await post('/pharmacy/ip/issues', { admissionId: a.id, lines: [{ orderId: first.id, qty: 1 }] }, pharm),
      201,
    );
    expect(issue).toMatchObject({ type: 'PATIENT', status: 'PICKED', priority: 'STAT' });
    const after = ok<Worklist>(await get(`/pharmacy/ip/worklist?wardId=${wardId}`, pharm));
    expect(after.stat.map((r) => r.order.id)).toEqual([second.id]);
    expect(after.issues.map((i) => i.id)).toEqual([issue.id]);
  });

  it('no issue before verification (409 RX_NOT_VERIFIED); a query blocks it until verified again; the doctor answers', async () => {
    const { a } = await admitPatient(app, cast);
    const { item } = await drugWithStock('Amoxicillin', [{ qty: 50, expiryDays: 400 }]);
    const o = await order(a.id, {
      itemId: item.id,
      drugName: item.name,
      frequency: '1-1-1',
      dose: 2,
      durationDays: 5,
    });
    const issue = (qty = 6) =>
      post('/pharmacy/ip/issues', { admissionId: a.id, lines: [{ orderId: o.id, qty }] }, pharm);
    fails(await issue(), 409, 'RX_NOT_VERIFIED');

    const v = ok<{ status: string; unitsPerDose: number }>(await verify(o.id));
    expect(v).toMatchObject({ status: 'VERIFIED', unitsPerDose: 2 });
    ok(
      await post(
        `/pharmacy/ip/orders/${o.id}/query`,
        { text: 'Dose looks high for her age: confirm 1 g TDS?' },
        pharm,
      ),
    );
    fails(await issue(), 409, 'RX_NOT_VERIFIED');
    // a nurse cannot verify
    fails(await post(`/pharmacy/ip/orders/${o.id}/verify`, {}, cast.nurse), 403, 'PERMISSION_DENIED');
    ok(await post(`/pharmacy/ip/orders/${o.id}/answer`, { text: 'Confirmed, continue.' }, cast.doctor));
    const seen = ok<{ items: OrderRow[] }>(await get(`/pharmacy/ip/admissions/${a.id}/orders`, cast.doctor));
    expect(seen.items[0]!.review).toMatchObject({ status: 'QUERY', answerText: 'Confirmed, continue.' });
    ok(await verify(o.id));
    ok(await issue(), 201);

    // a generic-only order needs the item chosen at verification
    const generic = await order(a.id, { drugName: 'Pantoprazole', frequency: '1-0-0', durationDays: 3 });
    fails(await verify(generic.id), 422, 'ITEM_REQUIRED');
    ok(await verify(generic.id, { itemId: item.id, unitsPerDose: 1 }));
  });
});

describe('issue to the ward', () => {
  it('pick FEFO → check → dispatch takes the stock → the ward scans the bag; a missing unit is PARTIAL and restocked on resolve; only what arrived is charged', async () => {
    const { a, patient } = await admitPatient(app, cast);
    const { item, batchIds } = await drugWithStock('Paracetamol', [
      { qty: 4, expiryDays: 300 },
      { qty: 20, expiryDays: 600 },
    ]);
    const o = await order(a.id, {
      itemId: item.id,
      drugName: item.name,
      frequency: '1-0-1',
      durationDays: 5,
    });
    ok(await verify(o.id));
    const issue = ok<Indent>(
      await post('/pharmacy/ip/issues', { admissionId: a.id, lines: [{ orderId: o.id, qty: 6 }] }, pharm),
      201,
    );
    // FEFO: the earlier batch first, then the next
    expect(issue.lines[0]!.picks.map((p) => [p.batchId, p.qty])).toEqual([
      [batchIds[0], 4],
      [batchIds[1], 2],
    ]);
    fails(await post(`/pharmacy/indents/${issue.id}/dispatch`, {}, pharm), 409, 'INVALID_STATE');
    ok(await post(`/pharmacy/indents/${issue.id}/check`, {}, pharm));
    const sent = ok<Indent>(await post(`/pharmacy/indents/${issue.id}/dispatch`, {}, pharm));
    expect(sent.status).toBe('DISPATCHED');
    expect(await stockOf(main, item.id)).toBe(18);
    const out = await expectLedgerConsistent(main, batchIds[0]!);
    expect(out.at(-1)).toMatchObject({ type: 'ISSUE', qty: -4, refType: 'PHARMACY_INDENT', refId: issue.id });

    fails(
      await post(`/pharmacy/indents/${issue.id}/receive`, { scannedCode: 'IND/2026-27/999999' }, cast.nurse),
      422,
      'BAG_MISMATCH',
    );
    const second = sent.lines[0]!.picks[1]!;
    const got = ok<Indent>(
      await post(
        `/pharmacy/indents/${issue.id}/receive`,
        { scannedCode: issue.indentNo, picks: [{ pickId: second.id, receivedQty: 1 }] },
        cast.nurse,
      ),
    );
    expect(got).toMatchObject({ status: 'PARTIAL', discrepancy: true });
    fails(
      await post(`/pharmacy/indents/${issue.id}/receive`, { scannedCode: issue.indentNo }, cast.nurse),
      409,
      'INVALID_STATE',
    );
    const charges = await prisma.billingCharge.findMany({
      where: { patientId: patient.id, sourceModule: 'PHARMACY_IP' },
      orderBy: { qty: 'desc' },
    });
    // 4 + 1 units at ₹112 MRP = ₹100 before 12 % GST
    expect(charges.map((c) => [c.qty, Number(c.rate), c.gstRateBp])).toEqual([
      [4, 10_000, 1200],
      [1, 10_000, 1200],
    ]);

    const done = ok<Indent>(
      await post(
        `/pharmacy/indents/${issue.id}/resolve`,
        { pickId: second.id, resolution: 'RESTOCKED', reason: 'Found on the dispatch bench' },
        pharm,
      ),
    );
    expect(done).toMatchObject({ status: 'RECEIVED', discrepancy: false });
    expect(await stockOf(main, item.id)).toBe(19);
    await expectLedgerConsistent(main, batchIds[1]!);
  });

  it('a high-alert medicine is checked by someone other than the picker (403 SAME_PERSON)', async () => {
    const { a } = await admitPatient(app, cast);
    const { item } = await drugWithStock('Insulin Actrapid', [{ qty: 10, expiryDays: 400 }], {
      genericName: 'Insulin regular',
    });
    const o = await order(a.id, {
      itemId: item.id,
      drugName: item.name,
      frequency: 'STAT',
      priority: 'STAT',
      dose: 1,
      doseUnit: 'vial',
    });
    ok(await verify(o.id));
    const issue = ok<Indent>(
      await post('/pharmacy/ip/issues', { admissionId: a.id, lines: [{ orderId: o.id, qty: 1 }] }, pharm),
      201,
    );
    fails(await post(`/pharmacy/indents/${issue.id}/check`, {}, pharm), 403, 'SAME_PERSON');
    ok(await post(`/pharmacy/indents/${issue.id}/check`, {}, pharm2));
  });

  it('a batch that expires before the course ends (+7 days) is refused; FEFO skips it', async () => {
    const { a } = await admitPatient(app, cast);
    const { item, batchIds } = await drugWithStock('Azithromycin', [{ qty: 30, expiryDays: 12 }]);
    const o = await order(a.id, {
      itemId: item.id,
      drugName: item.name,
      frequency: '1-0-0',
      durationDays: 10,
    });
    ok(await verify(o.id));
    const issue = (body: object) =>
      post('/pharmacy/ip/issues', { admissionId: a.id, lines: [{ orderId: o.id, qty: 5, ...body }] }, pharm);
    fails(await issue({}), 422, 'EXPIRY_BEFORE_COURSE_END');
    const later = await prisma.stockBatch.create({
      data: {
        itemId: item.id,
        batchNo: `L${tag()}`,
        expiry: stringToDbDate(addDays(today(), 90)),
        mrp: 11_200n,
        purchaseRate: 8_000n,
      },
    });
    await prisma.$transaction((tx) =>
      moveStock(
        tx,
        {
          storeId: main,
          batchId: later.id,
          itemId: item.id,
          qty: 10,
          type: 'PURCHASE',
          refType: 'TEST',
          refId: later.id,
        },
        { actorId: pharmId },
      ),
    );
    fails(await issue({ batchId: batchIds[0] }), 422, 'EXPIRY_BEFORE_COURSE_END');
    const ok1 = ok<Indent>(await issue({}), 201);
    expect(ok1.lines[0]!.picks.map((p) => p.batchId)).toEqual([later.id]);
  });
});

describe('returns', () => {
  it('a return credits the patient’s charge exactly once; resaleable units go back on the shelf; a billed charge needs a credit note', async () => {
    const { a } = await admitPatient(app, cast);
    const { item, batchIds } = await drugWithStock('Pantoprazole', [{ qty: 20, expiryDays: 500 }]);
    const o = await order(a.id, {
      itemId: item.id,
      drugName: item.name,
      frequency: '1-0-1',
      durationDays: 5,
    });
    ok(await verify(o.id));
    const got = await issueAndReceive(a.id, o.id, 6);
    const pick = got.lines[0]!.picks[0]!;
    expect(await stockOf(main, item.id)).toBe(14);

    const issued = ok<{ items: { pickId: string; returnable: number }[] }>(
      await get(`/pharmacy/ip/admissions/${a.id}/issued`, cast.nurse),
    );
    expect(issued.items).toEqual([expect.objectContaining({ pickId: pick.id, returnable: 6 })]);
    fails(
      await post(
        '/pharmacy/ip/returns',
        { admissionId: a.id, kind: 'WARD', reason: 'Changed to IV', lines: [{ pickId: pick.id, qty: 7 }] },
        cast.nurse,
      ),
      422,
      'RETURN_EXCEEDS_ISSUED',
    );
    const ret = ok<IpReturn>(
      await post(
        '/pharmacy/ip/returns',
        { admissionId: a.id, kind: 'WARD', reason: 'Changed to IV', lines: [{ pickId: pick.id, qty: 4 }] },
        cast.nurse,
      ),
      201,
    );
    // 2 of them still on their way back: only 2 more can be asked for
    fails(
      await post(
        '/pharmacy/ip/returns',
        { admissionId: a.id, kind: 'WARD', reason: 'Again', lines: [{ pickId: pick.id, qty: 3 }] },
        cast.nurse,
      ),
      422,
      'RETURN_EXCEEDS_ISSUED',
    );
    // a nurse cannot accept
    fails(
      await post(`/pharmacy/ip/returns/${ret.id}/accept`, { lines: [] }, cast.nurse),
      403,
      'PERMISSION_DENIED',
    );
    const accepted = ok<IpReturn>(
      await post(
        `/pharmacy/ip/returns/${ret.id}/accept`,
        { lines: [{ lineId: ret.lines[0]!.id, acceptedQty: 3, condition: 'RESALEABLE' }] },
        pharm,
      ),
    );
    expect(accepted).toMatchObject({ status: 'ACCEPTED', credit: 30_000 });
    expect(await stockOf(main, item.id)).toBe(17);
    await expectLedgerConsistent(main, batchIds[0]!);
    fails(
      await post(
        `/pharmacy/ip/returns/${ret.id}/accept`,
        { lines: [{ lineId: ret.lines[0]!.id, acceptedQty: 3, condition: 'RESALEABLE' }] },
        pharm,
      ),
      409,
      'INVALID_STATE',
    );

    const charge = await prisma.billingCharge.findUniqueOrThrow({
      where: { sourceModule_sourceRef: { sourceModule: 'PHARMACY_IP', sourceRef: pick.id } },
    });
    expect(charge).toMatchObject({ qty: 6, creditedQty: 3, status: 'OPEN' });
    expect(await prisma.billingChargeCredit.count({ where: { chargeId: charge.id } })).toBe(1);
    // the same return line credited again (a retry) adds nothing
    const again = await prisma.$transaction((tx) =>
      creditCharge(
        tx,
        {
          chargeSourceModule: 'PHARMACY_IP',
          chargeSourceRef: pick.id,
          qty: 3,
          sourceModule: 'PHARMACY_IP_RETURN',
          sourceRef: ret.lines[0]!.id,
          reason: 'retry',
        },
        { actorId: pharmId },
      ),
    );
    expect(again.created).toBe(false);
    expect((await prisma.billingCharge.findUniqueOrThrow({ where: { id: charge.id } })).creditedQty).toBe(3);

    // the inpatient bill (A14: admission charges are billed only from the stay's account) takes the 3 units still charged
    const account = ok<{ id: string }>(await get(`/billing/ip-accounts/by-admission/${a.id}`, cast.admin));
    ok(await post(`/billing/ip-accounts/${account.id}/bill`, {}, cast.admin));
    const billed = await prisma.billingInvoiceLine.findMany({ where: { chargeId: charge.id } });
    expect(billed.map((l) => l.qty)).toEqual([3]);
    // once billed, a return is no longer credited on the charge
    const late = ok<IpReturn>(
      await post(
        '/pharmacy/ip/returns',
        { admissionId: a.id, kind: 'WARD', reason: 'Left over', lines: [{ pickId: pick.id, qty: 1 }] },
        cast.nurse,
      ),
      201,
    );
    fails(
      await post(
        `/pharmacy/ip/returns/${late.id}/accept`,
        { lines: [{ lineId: late.lines[0]!.id, acceptedQty: 1, condition: 'RESALEABLE' }] },
        pharm,
      ),
      409,
      'CHARGE_BILLED',
    );
    // nothing of that attempt stayed
    expect(await stockOf(main, item.id)).toBe(17);
  }, 240_000); // ~35 requests incl. the inpatient bill: slow on the test database

  it('discharge returns clear the pharmacy checklist item; the clearance waits while a return is pending', async () => {
    const { a } = await admitPatient(app, cast);
    const { item } = await drugWithStock('Cefixime', [{ qty: 20, expiryDays: 500 }]);
    const o = await order(a.id, {
      itemId: item.id,
      drugName: item.name,
      frequency: '1-0-1',
      durationDays: 5,
    });
    ok(await verify(o.id));
    const got = await issueAndReceive(a.id, o.id, 4);
    fails(await post(`/pharmacy/ip/admissions/${a.id}/clear`, {}, pharm), 409, 'INVALID_STATE');
    ok(await post(`/ipd/admissions/${a.id}/discharge-advice`, {}, cast.doctor));

    const ret = ok<IpReturn>(
      await post(
        '/pharmacy/ip/returns',
        {
          admissionId: a.id,
          kind: 'DISCHARGE',
          reason: 'Discharged',
          lines: [{ pickId: got.lines[0]!.picks[0]!.id, qty: 2 }],
        },
        cast.nurse,
      ),
      201,
    );
    fails(await post(`/pharmacy/ip/admissions/${a.id}/clear`, {}, pharm), 409, 'RETURNS_PENDING');
    ok(
      await post(
        `/pharmacy/ip/returns/${ret.id}/accept`,
        { lines: [{ lineId: ret.lines[0]!.id, acceptedQty: 2, condition: 'QUARANTINE' }] },
        pharm,
      ),
    );
    // quarantined: credited but not back on the shelf
    expect(await stockOf(main, item.id)).toBe(16);
    const item1 = await prisma.ipdDischargeItem.findUniqueOrThrow({
      where: { admissionId_item: { admissionId: a.id, item: 'PHARMACY' } },
    });
    expect(item1).toMatchObject({ status: 'DONE', note: 'Pharmacy returns cleared' });
    expect(
      ok<{ cleared: boolean }>(await post(`/pharmacy/ip/admissions/${a.id}/clear`, {}, pharm)),
    ).toMatchObject({
      cleared: false,
    });
  });
});

describe('stores, transfers and floor stock', () => {
  it('a transfer posts both stores: out of the main store at dispatch, into the ward store at receipt; floor-stock use is charged; par shortfall is indented', async () => {
    const { a, patient, wardId } = await admitPatient(app, cast);
    const ward = ok<{ id: string; type: string }>(
      await post(
        '/pharmacy/stores',
        { code: `W${tag()}`, name: 'Ward floor stock', type: 'WARD', wardId },
        cast.admin,
      ),
      201,
    );
    fails(
      await post('/pharmacy/stores', { code: `W${tag()}`, name: 'Second', type: 'WARD', wardId }, cast.admin),
      409,
      'WARD_STORE_EXISTS',
    );
    const { item, batchIds } = await drugWithStock('Ondansetron', [{ qty: 30, expiryDays: 400 }]);
    const t = ok<Indent>(
      await post(
        '/pharmacy/transfers',
        { fromStoreId: main, toStoreId: ward.id, lines: [{ itemId: item.id, qty: 10 }] },
        pharm,
      ),
      201,
    );
    expect(t).toMatchObject({ type: 'TRANSFER', status: 'RAISED' });
    ok(await post(`/pharmacy/indents/${t.id}/pick`, {}, pharm));
    ok(await post(`/pharmacy/indents/${t.id}/check`, {}, pharm));
    ok(await post(`/pharmacy/indents/${t.id}/dispatch`, {}, pharm));
    // on its way: out of the main store, not yet in the ward
    expect(await stockOf(main, item.id)).toBe(20);
    expect(await stockOf(ward.id, item.id)).toBe(0);
    ok(await post(`/pharmacy/indents/${t.id}/receive`, { scannedCode: t.indentNo }, cast.nurse));
    expect(await stockOf(ward.id, item.id)).toBe(10);
    const outRows = await expectLedgerConsistent(main, batchIds[0]!);
    const inRows = await expectLedgerConsistent(ward.id, batchIds[0]!);
    expect(outRows.at(-1)).toMatchObject({ type: 'TRANSFER_OUT', qty: -10, refId: t.id });
    expect(inRows.at(-1)).toMatchObject({ type: 'TRANSFER_IN', qty: 10, refId: t.id });

    const used = ok<{ charged: boolean }>(
      await post(
        '/pharmacy/ward-stock/use',
        { storeId: ward.id, itemId: item.id, qty: 2, admissionId: a.id },
        cast.nurse,
      ),
      201,
    );
    expect(used.charged).toBe(true);
    expect(await stockOf(ward.id, item.id)).toBe(8);
    expect(
      await prisma.billingCharge.count({
        where: { patientId: patient.id, sourceModule: 'PHARMACY_IP', qty: 2 },
      }),
    ).toBe(1);
    fails(
      await post('/pharmacy/ward-stock/use', { storeId: main, itemId: item.id, qty: 1 }, cast.nurse),
      422,
      'STORE_NOT_WARD',
    );

    ok(
      await put(
        `/pharmacy/stores/${ward.id}/par-levels`,
        { items: [{ itemId: item.id, parQty: 15 }] },
        cast.sister,
      ),
    );
    const top = ok<Indent>(
      await post('/pharmacy/indents/from-par', { toStoreId: ward.id }, cast.sister),
      201,
    );
    expect(top).toMatchObject({ type: 'FLOOR_STOCK', status: 'RAISED' });
    expect(top.lines.map((l) => [l.item.id, l.qty])).toEqual([[item.id, 7]]);
    // the ward sister may cancel her own indent before dispatch
    ok(await post(`/pharmacy/indents/${top.id}/cancel`, { reason: 'Raised twice' }, cast.sister));
  });
});

describe('cart fill', () => {
  it('sends the next 24 hours of doses for verified orders, once per patient per day; unverified orders are listed', async () => {
    const { a, wardId } = await admitPatient(app, cast);
    const { item } = await drugWithStock('Metronidazole', [{ qty: 40, expiryDays: 500 }]);
    const o = await order(a.id, {
      itemId: item.id,
      drugName: item.name,
      frequency: '1-0-1',
      durationDays: 7,
    });
    const unverified = await order(a.id, {
      itemId: item.id,
      drugName: item.name,
      frequency: '1-1-1',
      durationDays: 7,
    });
    ok(await verify(o.id));
    // tomorrow's cut-off (16:00) to the day after: the 20:00 and 08:00 doses
    const date = addDays(today(), 1);
    const run = ok<{
      created: Indent[];
      already: number;
      skipped: { orderId: string; reason: string }[];
    }>(await post('/pharmacy/cart-fill/run', { date, wardId }, pharm));
    expect(run.created).toHaveLength(1);
    expect(run.created[0]).toMatchObject({ type: 'CART_FILL', status: 'PICKED' });
    expect(run.created[0]!.lines.map((l) => [l.orderId, l.qty])).toEqual([[o.id, 2]]);
    expect(run.skipped).toEqual([
      expect.objectContaining({ orderId: unverified.id, reason: 'NOT_VERIFIED' }),
    ]);

    const again = ok<{ created: Indent[]; already: number }>(
      await post('/pharmacy/cart-fill/run', { date, wardId }, pharm),
    );
    expect(again).toMatchObject({ created: [], already: 1 });
  });
});

describe('controlled drugs', () => {
  it('NDPS issue needs a second pharmacist; the register balance equals the stock after every movement', async () => {
    const { a, patient } = await admitPatient(app, cast);
    const { item, batchIds } = await drugWithStock('Morphine 10 mg inj', [{ qty: 10, expiryDays: 400 }], {
      schedule: 'NDPS',
      genericName: 'Morphine sulphate',
    });
    const o = await order(a.id, {
      itemId: item.id,
      drugName: item.name,
      frequency: 'STAT',
      priority: 'STAT',
      dose: 1,
      doseUnit: 'amp',
    });
    ok(await verify(o.id));
    const issue = ok<Indent>(
      await post('/pharmacy/ip/issues', { admissionId: a.id, lines: [{ orderId: o.id, qty: 2 }] }, pharm),
      201,
    );
    ok(await post(`/pharmacy/indents/${issue.id}/check`, {}, pharm2));
    fails(await post(`/pharmacy/indents/${issue.id}/dispatch`, {}, pharm), 422, 'WITNESS_REQUIRED');
    fails(
      await post(`/pharmacy/indents/${issue.id}/dispatch`, { witness: pharm2Creds }, pharm2),
      403,
      'SAME_PERSON',
    );
    const sent = ok<Indent>(
      await post(`/pharmacy/indents/${issue.id}/dispatch`, { witness: pharm2Creds }, pharm),
    );
    expect(sent.witness).not.toBeNull();
    ok(await post(`/pharmacy/indents/${issue.id}/receive`, { scannedCode: issue.indentNo }, cast.nurse));

    // a broken ampoule in the store, witnessed
    fails(
      await post(
        '/pharmacy/controlled/wastage',
        { storeId: main, batchId: batchIds[0], qty: 1, reason: 'Ampoule broken', witness: pharm2Creds },
        pharm2,
      ),
      403,
      'SAME_PERSON',
    );
    ok(
      await post(
        '/pharmacy/controlled/wastage',
        { storeId: main, batchId: batchIds[0], qty: 1, reason: 'Ampoule broken', witness: pharm2Creds },
        pharm,
      ),
      201,
    );
    // one unused ampoule comes back
    const ret = ok<IpReturn>(
      await post(
        '/pharmacy/ip/returns',
        {
          admissionId: a.id,
          kind: 'WARD',
          reason: 'Not needed',
          lines: [{ pickId: sent.lines[0]!.picks[0]!.id, qty: 1 }],
        },
        cast.nurse,
      ),
      201,
    );
    fails(
      await post(
        `/pharmacy/ip/returns/${ret.id}/accept`,
        { lines: [{ lineId: ret.lines[0]!.id, acceptedQty: 1, condition: 'RESALEABLE' }] },
        pharm,
      ),
      422,
      'WITNESS_REQUIRED',
    );
    ok(
      await post(
        `/pharmacy/ip/returns/${ret.id}/accept`,
        {
          lines: [{ lineId: ret.lines[0]!.id, acceptedQty: 1, condition: 'RESALEABLE' }],
          witness: pharm2Creds,
        },
        pharm,
      ),
    );

    const reg = ok<{
      entries: {
        movement: string;
        qtyIn: number;
        qtyOut: number;
        balance: number;
        patientName: string | null;
        witness: { id: string } | null;
        store: { id: string };
      }[];
    }>(await get(`/pharmacy/registers/NDPS?itemId=${item.id}&from=${today()}&to=${today()}`, pharm));
    expect(reg.entries.map((e) => [e.movement, e.qtyIn, e.qtyOut, e.balance])).toEqual([
      ['PURCHASE', 10, 0, 10],
      ['ISSUE', 0, 2, 8],
      ['WASTAGE', 0, 1, 7],
      ['RETURN', 1, 0, 8],
    ]);
    expect(reg.entries[1]!.patientName).toContain(patient.lastName!);
    expect(reg.entries[1]!.witness).not.toBeNull();
    expect(reg.entries.at(-1)!.balance).toBe(await stockOf(main, item.id));
    // a nurse cannot read the register
    fails(
      await get(`/pharmacy/registers/NDPS?from=${today()}&to=${today()}`, cast.nurse),
      403,
      'PERMISSION_DENIED',
    );
  });
});
