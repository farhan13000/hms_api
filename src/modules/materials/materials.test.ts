// Materials (A22, spec M11) through the API: item master duplicates, vendor KYC, the approval matrix on PRs
// (maker-checker, level limit), PO price rules (contract, NPPA cap, vendor compliance), the sealed RFQ with L1 award,
// GRN with QC (PO balance, shelf life, stock in), the 3-way match blocking payment, MSME due date, invoice before GRN,
// department indents with partial issue and receipt, consumption, the reorder PR and permissions.
import { randomInt } from 'node:crypto';
import { Router } from 'express';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestUser, keepFresh, loginAs, type LoggedIn } from '../../../test/auth-helpers.js';
import { client, fails, ok, setUpCast, unique, type Cast } from '../../../test/inpatient-fixtures.js';
import { makeApp } from '../../../test/make-app.js';
import { prisma } from '../../lib/prisma.js';
import { addDays, dateIST } from '../../lib/time.js';
import { authRouter } from '../auth/routes.js';
import { ensureMainStore, mainStoreId } from '../stock/service.js';
import { materialsRouter } from './routes.js';

const router = Router();
router.use(authRouter);
router.use(materialsRouter);
const app = makeApp(router);
const { get, post, patch } = client(app);

type Item = { id: string; code: string; name: string };
type Vendor = {
  id: string;
  status: string;
  compliance: string[];
  gstStatus: string;
  bank: { verified: boolean; accountNo: string };
};
type PrLine = { id: string; route: string; orderedQty: number; estRate: number };
type Pr = {
  id: string;
  prNo: string;
  status: string;
  urgency: string;
  source: string;
  required: { level: number };
  lines: PrLine[];
};
type PoLine = {
  id: string;
  lineNo: number;
  qty: number;
  receivedQty: number;
  invoicedQty: number;
  balance: number;
};
type Po = {
  id: string;
  poNo: string;
  status: string;
  version: number;
  type: string;
  total: number;
  lines: PoLine[];
  revisions: unknown[];
};
type Invoice = {
  id: string;
  status: string;
  matchResult: string;
  dueDate: string;
  lines: { result: string }[];
};
type Indent = {
  id: string;
  status: string;
  lines: {
    id: string;
    qty: number;
    approvedQty: number | null;
    issuedQty: number;
    receivedQty: number;
    backorder: number;
  }[];
  issues: { id: string; status: string; lines: { id: string; qty: number; receivedQty: number | null }[] }[];
};

let cast: Cast;
let purchase: LoggedIn; // PURCHASE_OFFICER: approves at level 1
let purchase2: LoggedIn;
let mgmt: LoggedIn; // MANAGEMENT: levels 2-4, invoice override
let accounts: LoggedIn; // ACCOUNTS: invoices, pay, bank verify
let store: LoggedIn; // STORE_KEEPER: GRN, issue
let mainStore: string;
const rnd = (digits: number) => String(randomInt(10 ** digits)).padStart(digits, '0');
const today = dateIST();
const farExpiry = addDays(today, 730);
const materialsMobile = `9${rnd(9)}`;

async function stockOf(storeId: string, itemId: string) {
  const r = await prisma.stockBalance.aggregate({ where: { storeId, itemId }, _sum: { qty: true } });
  return r._sum.qty ?? 0;
}

async function newItem(extra: Record<string, unknown> = {}) {
  return ok<Item>(
    await post(
      '/materials/items',
      { name: unique('Cannula '), category: 'SURGICAL', gstRateBp: 1200, ...extra },
      purchase,
    ),
    201,
  );
}

async function activeVendor(opts: { msme?: boolean } = {}) {
  const v = ok<Vendor>(
    await post(
      '/materials/vendors',
      {
        name: unique('MedSupply '),
        gstin: `27ABCDE${rnd(4)}F1Z5`,
        pan: `ABCDE${rnd(4)}F`,
        bank: { accountNo: `5010${rnd(8)}`, ifsc: 'HDFC0001234', name: 'HDFC Bank' },
        ...(opts.msme ? { msmeUdyam: `UDYAM-MH-01-${rnd(7)}`, msmeType: 'MICRO' } : {}),
        paymentTermsDays: 60,
      },
      purchase,
    ),
    201,
  );
  ok(await post(`/materials/vendors/${v.id}/verify-gstin`, { status: 'ACTIVE' }, purchase));
  ok(await post(`/materials/vendors/${v.id}/verify-bank`, {}, accounts));
  return ok<Vendor>(await post(`/materials/vendors/${v.id}/status`, { status: 'ACTIVE' }, purchase));
}

/** A PO under ₹1 lakh made by purchase and approved by purchase2 (level 1). */
async function approvedPo(vendorId: string, lines: { itemId: string; qty: number; rate: number }[]) {
  const po = ok<Po>(await post('/materials/pos', { vendorId, lines }, purchase), 201);
  return ok<Po>(await post(`/materials/pos/${po.id}/approve`, {}, purchase2));
}

beforeAll(async () => {
  cast = await setUpCast(app);
  await prisma.$transaction((tx) => ensureMainStore(tx));
  mainStore = await mainStoreId();
  await prisma.setting.deleteMany({ where: { key: { startsWith: 'procurement.' } } });
  await prisma.setting.create({ data: { key: 'procurement.materialsMobiles', value: [materialsMobile] } });
  const login = async (roles: string[]) => loginAs(app, await createTestUser({ roles }));
  [purchase, purchase2, mgmt, accounts, store] = await Promise.all([
    login(['PURCHASE_OFFICER']),
    login(['PURCHASE_OFFICER']),
    login(['MANAGEMENT']),
    login(['ACCOUNTS']),
    login(['STORE_KEEPER']),
  ]);
}, 300_000);

beforeEach(async () => {
  await keepFresh(app, cast.admin, cast.hod, cast.nurse, purchase, purchase2, mgmt, accounts, store);
});

describe('item master and vendor KYC', () => {
  it('refuses a duplicate item (same name, spec and pack) (TC-01)', async () => {
    const name = unique('Gloves M ');
    const a = ok<Item>(
      await post(
        '/materials/items',
        { name, category: 'SURGICAL', spec: 'Nitrile', packSize: 100 },
        purchase,
      ),
      201,
    );
    expect(a.code).toMatch(/^ITM-SUR-\d{5}$/);
    fails(
      await post(
        '/materials/items',
        { name: name.toUpperCase(), category: 'SURGICAL', spec: 'nitrile', packSize: 100 },
        purchase,
      ),
      409,
      'DUPLICATE_ITEM',
    );
    // another pack size is another item
    ok(
      await post('/materials/items', { name, category: 'SURGICAL', spec: 'Nitrile', packSize: 50 }, purchase),
      201,
    );
  });

  it('a vendor starts PENDING_KYC, activates only with KYC complete; a cancelled GSTIN blocks it (TC-02)', async () => {
    const v = ok<Vendor>(
      await post('/materials/vendors', { name: unique('NoKyc '), gstin: `27ABCDE${rnd(4)}F1Z5` }, purchase),
      201,
    );
    expect(v.status).toBe('PENDING_KYC');
    expect(v.compliance).toEqual(
      expect.arrayContaining(['Vendor KYC is pending', 'No PAN', 'Bank account not verified']),
    );
    fails(
      await post(`/materials/vendors/${v.id}/status`, { status: 'ACTIVE' }, purchase),
      422,
      'VENDOR_NOT_COMPLIANT',
    );
    const item = await newItem();
    fails(
      await post(
        '/materials/pos',
        { vendorId: v.id, lines: [{ itemId: item.id, qty: 1, rate: 100 }] },
        purchase,
      ),
      422,
      'VENDOR_NOT_COMPLIANT',
    );

    const good = await activeVendor();
    expect(good.status).toBe('ACTIVE');
    expect(good.compliance).toEqual([]);
    expect(good.bank.accountNo).toMatch(/^X+\d{4}$/);
    // a bank change: unverified again, Finance told (BR-20)
    const finance = `9${rnd(9)}`;
    await prisma.setting.upsert({
      where: { key: 'procurement.financeMobiles' },
      create: { key: 'procurement.financeMobiles', value: [finance] },
      update: { value: [finance] },
    });
    const changed = ok<Vendor>(
      await patch(
        `/materials/vendors/${good.id}`,
        { bank: { accountNo: `6020${rnd(8)}`, ifsc: 'ICIC0000001', name: 'ICICI' } },
        purchase,
      ),
    );
    expect(changed.bank.verified).toBe(false);
    expect(changed.compliance).toContain('Bank account not verified');
    expect(
      await prisma.notifyMessage.count({ where: { to: finance, template: 'materials.vendor_bank_changed' } }),
    ).toBe(1);
    // GSTIN cancelled on the portal: blocked
    const blocked = ok<Vendor>(
      await post(`/materials/vendors/${good.id}/verify-gstin`, { status: 'CANCELLED' }, purchase),
    );
    expect(blocked.status).toBe('BLOCKED');
    fails(
      await post(
        '/materials/pos',
        { vendorId: good.id, lines: [{ itemId: item.id, qty: 1, rate: 100 }] },
        purchase,
      ),
      422,
      'VENDOR_NOT_COMPLIANT',
    );
  });
});

describe('approval matrix routing', () => {
  it('maker-checker, then the level of the value (TC-05, TC-06)', async () => {
    const item = await newItem();
    // ₹500 x 100 = ₹50,000: level 1, single quote (≤ ₹25k? no: RFQ)
    const small = ok<Pr>(
      await post(
        '/materials/requisitions',
        { justification: 'Ward demand', lines: [{ itemId: item.id, qty: 100, estRate: 500_00 }] },
        purchase,
      ),
      201,
    );
    expect(small.prNo).toMatch(/^PR\/\d{2}-\d{2}\/\d{5}$/);
    expect(small.required.level).toBe(1);
    expect(small.lines[0]!.route).toBe('RFQ');
    fails(
      await post(`/materials/requisitions/${small.id}/decide`, { decision: 'APPROVE' }, purchase),
      403,
      'MAKER_CHECKER',
    );
    expect(
      ok<Pr>(await post(`/materials/requisitions/${small.id}/decide`, { decision: 'APPROVE' }, purchase2))
        .status,
    ).toBe('APPROVED');
    fails(
      await post(`/materials/requisitions/${small.id}/decide`, { decision: 'APPROVE' }, mgmt),
      409,
      'PR_NOT_PENDING',
    );

    // ₹5,000 x 100 = ₹5 lakh: level 2 (Materials Manager)
    const big = ok<Pr>(
      await post(
        '/materials/requisitions',
        { justification: 'New ICU', lines: [{ itemId: item.id, qty: 100, estRate: 5_000_00 }] },
        purchase,
      ),
      201,
    );
    expect(big.required).toEqual({ level: 2, label: 'Materials Manager' });
    const limit = fails(
      await post(`/materials/requisitions/${big.id}/decide`, { decision: 'APPROVE' }, purchase2),
      403,
      'APPROVAL_LIMIT',
    );
    expect(limit.detail).toContain('level 2');
    expect(
      ok<Pr>(await post(`/materials/requisitions/${big.id}/decide`, { decision: 'APPROVE' }, mgmt)).status,
    ).toBe('APPROVED');

    // a nurse has no approval level at all
    fails(
      await post(
        `/materials/requisitions/${big.id}/decide`,
        { decision: 'REJECT', reason: 'x'.repeat(5) },
        cast.nurse,
      ),
      403,
      'PERMISSION_DENIED',
    );
    // an equipment item needs level 2 whatever the value
    const eq = await newItem({ category: 'EQUIPMENT', isCapital: true });
    const cap = ok<Pr>(
      await post(
        '/materials/requisitions',
        { justification: 'Spare', lines: [{ itemId: eq.id, qty: 1, estRate: 100_00 }] },
        purchase,
      ),
      201,
    );
    expect(cap.required.level).toBe(2);
    expect(cap.lines[0]!.route).toBe('SINGLE_QUOTE');
  });
});

describe('purchase orders', () => {
  it('contract rate, NPPA cap, PR quantities, approval and amendment (TC-03, TC-04)', async () => {
    const vendor = await activeVendor();
    const item = await newItem();
    const stent = await newItem({
      category: 'IMPLANT',
      name: unique('DES stent '),
      priceCap: 30_000_00,
      tracking: 'SERIAL',
    });
    ok(
      await post(
        '/materials/rate-contracts',
        {
          vendorId: vendor.id,
          itemId: item.id,
          rate: 38_00,
          validFrom: addDays(today, -30),
          validTo: addDays(today, 300),
        },
        purchase,
      ),
      201,
    );
    fails(
      await post(
        '/materials/rate-contracts',
        { vendorId: vendor.id, itemId: item.id, rate: 37_00, validFrom: today, validTo: addDays(today, 10) },
        purchase,
      ),
      409,
      'CONTRACT_OVERLAP',
    );
    fails(
      await post(
        '/materials/pos',
        { vendorId: vendor.id, lines: [{ itemId: item.id, qty: 10, rate: 39_00 }] },
        purchase,
      ),
      422,
      'RATE_ABOVE_CONTRACT',
    );
    fails(
      await post(
        '/materials/pos',
        { vendorId: vendor.id, lines: [{ itemId: stent.id, qty: 1, rate: 31_000_00 }] },
        purchase,
      ),
      422,
      'PRICE_CAP_EXCEEDED',
    );

    // a PR line on contract: the PO takes it and closes the PR
    const pr = ok<Pr>(
      await post(
        '/materials/requisitions',
        { justification: 'Stock', lines: [{ itemId: item.id, qty: 200 }] },
        purchase,
      ),
      201,
    );
    expect(pr.lines[0]).toMatchObject({ route: 'CONTRACT', estRate: 38_00 });
    fails(
      await post(
        '/materials/pos',
        {
          vendorId: vendor.id,
          prId: pr.id,
          lines: [{ itemId: item.id, qty: 200, rate: 38_00, prLineId: pr.lines[0]!.id }],
        },
        purchase,
      ),
      409,
      'PR_NOT_APPROVED',
    );
    ok(await post(`/materials/requisitions/${pr.id}/decide`, { decision: 'APPROVE' }, purchase2));
    fails(
      await post(
        '/materials/pos',
        {
          vendorId: vendor.id,
          prId: pr.id,
          lines: [{ itemId: item.id, qty: 201, rate: 38_00, prLineId: pr.lines[0]!.id }],
        },
        purchase,
      ),
      422,
      'QTY_EXCEEDS_PR',
    );
    const po = ok<Po>(
      await post(
        '/materials/pos',
        {
          vendorId: vendor.id,
          prId: pr.id,
          lines: [{ itemId: item.id, qty: 200, rate: 38_00, prLineId: pr.lines[0]!.id }],
        },
        purchase,
      ),
      201,
    );
    expect(po).toMatchObject({
      status: 'DRAFT',
      type: 'CONTRACT',
      version: 1,
      total: 200 * 38_00 + Math.round(200 * 38_00 * 0.12),
    });
    expect(po.poNo).toMatch(/^PO\/\d{2}-\d{2}\/\d{5}$/);
    expect(ok<Pr>(await get(`/materials/requisitions/${pr.id}`, purchase)).status).toBe('CLOSED');
    fails(await post(`/materials/pos/${po.id}/approve`, {}, purchase), 403, 'MAKER_CHECKER');
    expect(ok<Po>(await post(`/materials/pos/${po.id}/approve`, {}, purchase2)).status).toBe('APPROVED');
    expect(ok<Po>(await post(`/materials/pos/${po.id}/send`, {}, purchase)).status).toBe('SENT');

    // amendment: never more than the PR asked; fewer units go back to the PR (it reopens); new version, approval again
    fails(
      await post(
        `/materials/pos/${po.id}/amend`,
        { reason: 'Ward asked for more', lines: [{ lineNo: 1, itemId: item.id, qty: 250, rate: 38_00 }] },
        purchase,
      ),
      422,
      'QTY_EXCEEDS_PR',
    );
    const amended = ok<Po>(
      await post(
        `/materials/pos/${po.id}/amend`,
        { reason: 'Budget cut this month', lines: [{ lineNo: 1, itemId: item.id, qty: 150, rate: 38_00 }] },
        purchase,
      ),
    );
    expect(amended).toMatchObject({ status: 'DRAFT', version: 2 });
    expect(amended.revisions).toHaveLength(1);
    const reopened = ok<Pr>(await get(`/materials/requisitions/${pr.id}`, purchase));
    expect(reopened.status).toBe('APPROVED');
    expect(reopened.lines[0]!.orderedQty).toBe(150);
    expect(ok<Po>(await post(`/materials/pos/${po.id}/approve`, {}, purchase2)).status).toBe('APPROVED');
    // cancel gives the PR units back
    expect(
      ok<Po>(await post(`/materials/pos/${po.id}/cancel`, { reason: 'Vendor cannot supply' }, purchase))
        .status,
    ).toBe('CANCELLED');
    const back = ok<Pr>(await get(`/materials/requisitions/${pr.id}`, purchase));
    expect(back.status).toBe('APPROVED');
    expect(back.lines[0]!.orderedQty).toBe(0);
  });

  it('RFQ: quotes sealed until the close time, L1 among the qualified, a reason for any other (TC-07, TC-08)', async () => {
    const [a, b, c] = await Promise.all([activeVendor(), activeVendor(), activeVendor()]);
    const item = await newItem({ name: unique('Vent circuit ') });
    const closesAt = new Date(Date.now() + 15_000);
    type Rfq = {
      id: string;
      status: string;
      sealed: boolean;
      quotesReceived: number;
      quotes: { id: string; vendor: { id: string } }[] | null;
      lines: { id: string }[];
    };
    const rfq = ok<Rfq>(
      await post(
        '/materials/rfqs',
        {
          title: 'Ventilator circuits',
          closesAt: closesAt.toISOString(),
          vendorIds: [a.id, b.id, c.id],
          lines: [{ itemId: item.id, qty: 600 }],
        },
        purchase,
      ),
      201,
    );
    const line = rfq.lines[0]!.id;
    const quote = (vendorId: string, rate: number) =>
      post(
        `/materials/rfqs/${rfq.id}/quotes`,
        { vendorId, lines: [{ rfqLineId: line, rate, gstRateBp: 1200 }] },
        purchase,
      );
    ok(await quote(a.id, 412_00), 201);
    ok(await quote(b.id, 388_00), 201);
    const sealed = ok<Rfq>(await quote(c.id, 395_00), 201);
    expect(sealed).toMatchObject({ sealed: true, quotesReceived: 3, quotes: null });
    fails(await post(`/materials/rfqs/${rfq.id}/open`, {}, purchase), 409, 'RFQ_SEALED');
    fails(await get(`/materials/rfqs/${rfq.id}/comparative`, purchase), 409, 'RFQ_SEALED');

    await new Promise((r) => setTimeout(r, Math.max(0, closesAt.getTime() - Date.now() + 500)));
    fails(await quote(a.id, 300_00), 409, 'RFQ_CLOSED');
    const opened = ok<Rfq>(await post(`/materials/rfqs/${rfq.id}/open`, {}, purchase));
    expect(opened.quotes).toHaveLength(3);
    const qOf = (v: string) => opened.quotes!.find((q) => q.vendor.id === v)!.id;
    ok(
      await post(`/materials/rfqs/${rfq.id}/quotes/${qOf(a.id)}/technical`, { technical: 'PASS' }, purchase),
    );
    ok(
      await post(`/materials/rfqs/${rfq.id}/quotes/${qOf(b.id)}/technical`, { technical: 'PASS' }, purchase),
    );
    ok(
      await post(
        `/materials/rfqs/${rfq.id}/quotes/${qOf(c.id)}/technical`,
        { technical: 'FAIL', note: 'No heater wire' },
        purchase,
      ),
    );
    const cs = ok<{
      l1VendorId: string;
      enoughQuotes: boolean;
      vendors: { vendor: { id: string }; rank: number | null }[];
    }>(await get(`/materials/rfqs/${rfq.id}/comparative`, purchase));
    expect(cs.l1VendorId).toBe(b.id);
    expect(cs.enoughQuotes).toBe(true);
    expect(cs.vendors.find((v) => v.vendor.id === c.id)!.rank).toBeNull();

    fails(
      await post(`/materials/rfqs/${rfq.id}/award`, { vendorId: c.id, reason: 'Cheaper' }, purchase),
      422,
      'QUOTE_NOT_QUALIFIED',
    );
    fails(
      await post(`/materials/rfqs/${rfq.id}/award`, { vendorId: a.id }, purchase),
      422,
      'L1_REASON_REQUIRED',
    );
    ok(
      await post(
        `/materials/rfqs/${rfq.id}/award`,
        { vendorId: a.id, reason: 'Faster delivery for MICU' },
        purchase,
      ),
    );
    // the PO never goes above the awarded quote
    fails(
      await post(
        '/materials/pos',
        { vendorId: a.id, rfqId: rfq.id, lines: [{ itemId: item.id, qty: 600, rate: 413_00 }] },
        purchase,
      ),
      422,
      'RATE_ABOVE_CONTRACT',
    );
    fails(
      await post(
        '/materials/pos',
        { vendorId: b.id, rfqId: rfq.id, lines: [{ itemId: item.id, qty: 600, rate: 388_00 }] },
        purchase,
      ),
      409,
      'RFQ_NOT_AWARDED',
    );
    ok(
      await post(
        '/materials/pos',
        { vendorId: a.id, rfqId: rfq.id, lines: [{ itemId: item.id, qty: 600, rate: 412_00 }] },
        purchase,
      ),
      201,
    );
  });
});

describe('GRN and the 3-way match', () => {
  it('GRN: PO balance, tracking, shelf life; accepted units into stock (TC-09, TC-10, TC-11)', async () => {
    const vendor = await activeVendor();
    const item = await newItem();
    const po = await approvedPo(vendor.id, [{ itemId: item.id, qty: 100, rate: 42_00 }]);
    const line = po.lines[0]!.id;
    const grn = (l: Record<string, unknown>, who: LoggedIn = store) =>
      post(
        '/materials/grns',
        { poId: po.id, invoiceNo: unique('CH'), invoiceDate: today, lines: [{ poLineId: line, ...l }] },
        who,
      );
    fails(
      await grn({ receivedQty: 120, acceptedQty: 120, batchNo: 'B1', expiry: farExpiry }),
      422,
      'QTY_EXCEEDS_PO_BALANCE',
    );
    fails(await grn({ receivedQty: 10, acceptedQty: 10, expiry: farExpiry }), 422, 'TRACKING_REQUIRED');
    fails(
      await grn({ receivedQty: 10, acceptedQty: 10, batchNo: 'B2', expiry: addDays(today, 90) }),
      422,
      'SHELF_LIFE_LT_MIN',
    );
    fails(
      await grn({
        receivedQty: 10,
        acceptedQty: 10,
        batchNo: 'B2',
        expiry: addDays(today, 90),
        acceptShortShelfLife: true,
        qcNote: 'Urgent need',
      }),
      403,
      'PERMISSION_DENIED',
    );
    const before = await stockOf(mainStore, item.id);
    const first = ok<{ grn: { grnNo: string }; accepted: number; rejected: number; po: Po }>(
      await grn({
        receivedQty: 70,
        acceptedQty: 60,
        rejectReason: 'DAMAGE',
        batchNo: unique('B'),
        expiry: farExpiry,
      }),
      201,
    );
    expect(first).toMatchObject({ accepted: 60, rejected: 10 });
    expect(first.po.status).toBe('PARTIAL');
    expect(first.po.lines[0]).toMatchObject({ receivedQty: 60, balance: 40 });
    expect(await stockOf(mainStore, item.id)).toBe(before + 60);
    // the override, by someone allowed to (admin), with a note
    const second = ok<{ po: Po }>(
      await grn(
        {
          receivedQty: 40,
          acceptedQty: 40,
          batchNo: unique('S'),
          expiry: addDays(today, 100),
          acceptShortShelfLife: true,
          qcNote: 'Only stock in the city',
        },
        cast.admin,
      ),
      201,
    );
    expect(second.po.status).toBe('RECEIVED');
    expect(await stockOf(mainStore, item.id)).toBe(before + 100);
    fails(
      await grn({ receivedQty: 1, acceptedQty: 1, batchNo: 'B9', expiry: farExpiry }),
      409,
      'PO_NOT_OPEN',
    );
  });

  it('invoice rate +7% blocks payment; duplicate invoice; MSME due date; paid PO closes (TC-14, TC-15, TC-16)', async () => {
    const vendor = await activeVendor({ msme: true });
    const item = await newItem({ tracking: 'NONE' });
    const po = await approvedPo(vendor.id, [{ itemId: item.id, qty: 100, rate: 42_00 }]);
    const line = po.lines[0]!.id;
    ok(
      await post(
        '/materials/grns',
        {
          poId: po.id,
          invoiceNo: unique('DC'),
          invoiceDate: today,
          lines: [{ poLineId: line, receivedQty: 100, acceptedQty: 100 }],
        },
        store,
      ),
      201,
    );

    const invNo = unique('INV');
    const bad = ok<Invoice>(
      await post(
        '/materials/invoices',
        {
          poId: po.id,
          invoiceNo: invNo,
          invoiceDate: today,
          lines: [{ poLineId: line, qty: 100, rate: 45_00, gstRateBp: 1200 }],
        },
        accounts,
      ),
      201,
    );
    expect(bad).toMatchObject({ status: 'EXCEPTION', matchResult: 'RATE_DIFF' });
    fails(await post(`/materials/invoices/${bad.id}/approve`, {}, accounts), 409, 'MATCH_EXCEPTION');
    fails(
      await post(`/materials/invoices/${bad.id}/approve`, { overrideReason: 'Vendor insists' }, accounts),
      403,
      'PERMISSION_DENIED',
    );
    fails(
      await post(
        '/materials/invoices',
        {
          poId: po.id,
          invoiceNo: invNo,
          invoiceDate: today,
          lines: [{ poLineId: line, qty: 100, rate: 42_00, gstRateBp: 1200 }],
        },
        accounts,
      ),
      409,
      'DUPLICATE_INVOICE',
    );
    ok(
      await post(
        `/materials/invoices/${bad.id}/cancel`,
        { reason: 'Vendor sends a corrected invoice' },
        accounts,
      ),
    );

    const good = ok<Invoice>(
      await post(
        '/materials/invoices',
        {
          poId: po.id,
          invoiceNo: invNo,
          invoiceDate: today,
          lines: [{ poLineId: line, qty: 100, rate: 42_00, gstRateBp: 1200 }],
        },
        accounts,
      ),
      201,
    );
    // MSME without an agreement: 15 days from acceptance (the GRN today)
    expect(good).toMatchObject({ status: 'MATCHED', matchResult: 'MATCHED', dueDate: addDays(today, 15) });
    // billing the same units twice is a QTY_DIFF
    const twice = ok<Invoice>(
      await post(
        '/materials/invoices',
        {
          poId: po.id,
          invoiceNo: unique('INV'),
          invoiceDate: today,
          lines: [{ poLineId: line, qty: 1, rate: 42_00, gstRateBp: 1200 }],
        },
        accounts,
      ),
      201,
    );
    expect(twice.matchResult).toBe('QTY_DIFF');
    ok(await post(`/materials/invoices/${twice.id}/cancel`, { reason: 'Duplicate billing' }, accounts));

    const ageing = ok<{ rows: { invoiceId: string; bucket: string }[] }>(
      await get('/materials/reports/msme-ageing', accounts),
    );
    expect(ageing.rows.find((r) => r.invoiceId === good.id)?.bucket).toBe('LATER');

    expect(ok<Invoice>(await post(`/materials/invoices/${good.id}/approve`, {}, accounts)).status).toBe(
      'APPROVED',
    );
    fails(
      await post(`/materials/invoices/${good.id}/pay`, { paidOn: today, utr: 'UTR99211' }, purchase),
      403,
      'PERMISSION_DENIED',
    );
    expect(
      ok<Invoice>(
        await post(`/materials/invoices/${good.id}/pay`, { paidOn: today, utr: 'UTR99211' }, accounts),
      ).status,
    ).toBe('PAID');
    const closed = ok<Po>(await get(`/materials/pos/${po.id}`, purchase));
    expect(closed.status).toBe('CLOSED');
    expect(closed.lines[0]).toMatchObject({ receivedQty: 100, invoicedQty: 100 });
  });

  it('an invoice before the GRN waits (NO_GRN) and matches on the GRN; an override pays a mismatch', async () => {
    const vendor = await activeVendor();
    const item = await newItem({ tracking: 'NONE' });
    const po = await approvedPo(vendor.id, [{ itemId: item.id, qty: 50, rate: 10_00 }]);
    const line = po.lines[0]!.id;
    const early = ok<Invoice>(
      await post(
        '/materials/invoices',
        {
          poId: po.id,
          invoiceNo: unique('INV'),
          invoiceDate: today,
          lines: [{ poLineId: line, qty: 50, rate: 10_00, gstRateBp: 1200 }],
        },
        accounts,
      ),
      201,
    );
    expect(early).toMatchObject({ status: 'EXCEPTION', matchResult: 'NO_GRN', dueDate: addDays(today, 60) });
    ok(
      await post(
        '/materials/grns',
        {
          poId: po.id,
          invoiceNo: unique('DC'),
          invoiceDate: today,
          lines: [{ poLineId: line, receivedQty: 50, acceptedQty: 50 }],
        },
        store,
      ),
      201,
    );
    expect(ok<Invoice>(await get(`/materials/invoices/${early.id}`, accounts))).toMatchObject({
      status: 'MATCHED',
      matchResult: 'MATCHED',
    });

    // tax mismatch paid on an override by someone allowed (admin), with the reason kept
    const po2 = await approvedPo(vendor.id, [{ itemId: item.id, qty: 5, rate: 10_00 }]);
    ok(
      await post(
        '/materials/grns',
        {
          poId: po2.id,
          invoiceNo: unique('DC'),
          invoiceDate: today,
          lines: [{ poLineId: po2.lines[0]!.id, receivedQty: 5, acceptedQty: 5 }],
        },
        store,
      ),
      201,
    );
    const tax = ok<Invoice>(
      await post(
        '/materials/invoices',
        {
          poId: po2.id,
          invoiceNo: unique('INV'),
          invoiceDate: today,
          lines: [{ poLineId: po2.lines[0]!.id, qty: 5, rate: 10_00, gstRateBp: 1800 }],
        },
        accounts,
      ),
      201,
    );
    expect(tax.matchResult).toBe('TAX_DIFF');
    const paid = ok<Invoice & { overrideReason: string }>(
      await post(
        `/materials/invoices/${tax.id}/approve`,
        { overrideReason: 'GST notification changed the rate' },
        cast.admin,
      ),
    );
    expect(paid).toMatchObject({ status: 'APPROVED', overrideReason: 'GST notification changed the rate' });
  });
});

describe('department stores', () => {
  it('indent → approve (cut) → partial FEFO issue → receive with a shortfall → consume (TC-12)', async () => {
    const dep = await prisma.mastersDepartment.create({
      data: { code: unique('LAB'), name: 'Lab test department', type: 'CLINICAL' },
    });
    const sub = ok<{ id: string; type: string }>(
      await post(
        '/materials/stores',
        { code: unique('LABST'), name: 'Lab sub-store', departmentId: dep.id },
        cast.admin,
      ),
      201,
    );
    expect(sub.type).toBe('DEPARTMENT');
    const vendor = await activeVendor();
    const item = await newItem();
    const po = await approvedPo(vendor.id, [{ itemId: item.id, qty: 100, rate: 5_00 }]);
    // two batches: the earlier expiry goes first
    ok(
      await post(
        '/materials/grns',
        {
          poId: po.id,
          invoiceNo: unique('DC'),
          invoiceDate: today,
          lines: [
            {
              poLineId: po.lines[0]!.id,
              receivedQty: 60,
              acceptedQty: 60,
              batchNo: unique('LATE'),
              expiry: addDays(today, 900),
            },
            {
              poLineId: po.lines[0]!.id,
              receivedQty: 40,
              acceptedQty: 40,
              batchNo: unique('EARLY'),
              expiry: addDays(today, 400),
            },
          ],
        },
        store,
      ),
      201,
    );
    const ind = ok<Indent>(
      await post(
        '/materials/indents',
        { toStoreId: sub.id, lines: [{ itemId: item.id, qty: 150 }] },
        cast.hod,
      ),
      201,
    );
    fails(await post(`/materials/indents/${ind.id}/issue`, {}, store), 409, 'INDENT_NOT_APPROVED');
    fails(
      await post(`/materials/indents/${ind.id}/approve`, { decision: 'APPROVE' }, cast.hod),
      403,
      'MAKER_CHECKER',
    );
    const approved = ok<Indent>(
      await post(
        `/materials/indents/${ind.id}/approve`,
        { decision: 'APPROVE', lines: [{ lineId: ind.lines[0]!.id, approvedQty: 120 }] },
        cast.admin,
      ),
    );
    expect(approved.lines[0]!.approvedQty).toBe(120);

    const issued = ok<Indent>(await post(`/materials/indents/${ind.id}/issue`, {}, store));
    expect(issued.status).toBe('PARTIAL');
    expect(issued.lines[0]).toMatchObject({ issuedQty: 100, backorder: 20 });
    expect(issued.issues[0]!.lines.map((l) => l.qty)).toEqual([40, 60]);
    expect(await stockOf(mainStore, item.id)).toBe(0);
    expect(await stockOf(sub.id, item.id)).toBe(0); // in transit
    fails(await post(`/materials/indents/${ind.id}/issue`, {}, store), 409, 'NOTHING_TO_ISSUE');

    const issue = issued.issues[0]!;
    const received = ok<Indent>(
      await post(
        `/materials/issues/${issue.id}/receive`,
        { lines: [{ issueLineId: issue.lines[1]!.id, receivedQty: 55 }], note: 'One box torn' },
        cast.hod,
      ),
    );
    expect(received.issues[0]!.status).toBe('RECEIVED');
    expect(received.lines[0]!.receivedQty).toBe(95);
    expect(received.status).toBe('PARTIAL'); // 20 still on backorder
    expect(await stockOf(sub.id, item.id)).toBe(95);
    fails(await post(`/materials/issues/${issue.id}/receive`, {}, cast.hod), 409, 'ISSUE_RECEIVED');

    const used = ok<{ lines: { qty: number }[] }>(
      await post('/materials/consume', { storeId: sub.id, lines: [{ itemId: item.id, qty: 30 }] }, store),
      201,
    );
    expect(used.lines.reduce((s, l) => s + l.qty, 0)).toBe(30);
    expect(await stockOf(sub.id, item.id)).toBe(65);
    fails(
      await post('/materials/consume', { storeId: sub.id, lines: [{ itemId: item.id, qty: 66 }] }, store),
      409,
      'INSUFFICIENT_STOCK',
    );
    const ledger = await prisma.stockLedger.findMany({
      where: { itemId: item.id, storeId: sub.id },
      orderBy: { at: 'asc' },
    });
    expect(ledger.map((l) => l.type)).toEqual(['TRANSFER_IN', 'TRANSFER_IN', 'CONSUME']);
  });

  it('reorder: below the level (on hand + on order) raises one urgent AUTO_REORDER PR for V items', async () => {
    const vital = await newItem({
      name: unique('Vital circuit '),
      ved: 'V',
      reorderLevel: 500,
      maxLevel: 1200,
      safetyStock: 200,
    });
    const rows = ok<{ item: { id: string }; suggestQty: number; urgent: boolean }[]>(
      await get('/materials/reorder', purchase),
    );
    expect(rows.find((r) => r.item.id === vital.id)).toMatchObject({ suggestQty: 1200, urgent: true });
    const run = ok<{ pr: Pr | null; urgent: number }>(
      await post('/materials/reorder/run', {}, purchase),
      201,
    );
    expect(run.pr).toMatchObject({ source: 'AUTO_REORDER', urgency: 'URGENT', status: 'SUBMITTED' });
    expect(run.urgent).toBeGreaterThanOrEqual(1);
    expect(
      await prisma.notifyMessage.count({
        where: { to: materialsMobile, template: 'materials.urgent_reorder' },
      }),
    ).toBe(1);
    // the units now on an open PR are not suggested again
    const again = ok<{ item: { id: string } }[]>(await get('/materials/reorder', purchase));
    expect(again.find((r) => r.item.id === vital.id)).toBeUndefined();
  });
});

describe('permissions', () => {
  it('a nurse cannot buy; purchase cannot pay; store keeper cannot approve a PO', async () => {
    const vendor = await activeVendor();
    const item = await newItem();
    fails(
      await post(
        '/materials/pos',
        { vendorId: vendor.id, lines: [{ itemId: item.id, qty: 1, rate: 100 }] },
        cast.nurse,
      ),
      403,
      'PERMISSION_DENIED',
    );
    fails(
      await post('/materials/items', { name: unique('X '), category: 'LINEN' }, store),
      403,
      'PERMISSION_DENIED',
    );
    const po = ok<Po>(
      await post(
        '/materials/pos',
        { vendorId: vendor.id, lines: [{ itemId: item.id, qty: 1, rate: 100 }] },
        purchase,
      ),
      201,
    );
    fails(await post(`/materials/pos/${po.id}/approve`, {}, store), 403, 'PERMISSION_DENIED');
  });
});
