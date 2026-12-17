// Medical store counter (spec M05 OP pharmacy, step A08): sales, cancels, returns, the Schedule H1 register.
//
// A sale in one step:
//   1. checks, before any write: the patient or walk-in name, each item (active, schedule rules), the batch
//      (FEFO pick, or the one chosen / scanned), the price (never above MRP; below MRP only within the limit)
//   2. one transaction: stock out per batch (conditional decrement + ledger, stock module), the FINAL pharmacy bill
//      (billing module, PH/26-27/…), the sale and its lines, H1 register rows.
// Payment is then taken on the bill like any other (POST /billing/payments).
// An unpaid sale is cancelled (stock back, credit note); a paid one is returned (stock back, credit note, refund
// requests that a second person approves in billing).
import type { z } from 'zod';
import type { Prisma } from '../../generated/prisma/client.js';
import { audit } from '../../lib/audit.js';
import { AppError, conflict, forbidden, notFound, unprocessable, type FieldError } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { toPaise } from '../../lib/money.js';
import { prisma, type Tx } from '../../lib/prisma.js';
import { addDays, dateIST, dbDateToString, istInstant, stringToDbDate } from '../../lib/time.js';
import {
  cancelPharmacyBill,
  createPharmacyBill,
  creditPharmacyReturn,
  pharmacyBillTotals,
} from '../billing/service.js';
import { patientBriefs } from '../patient/service.js';
import { getAppSetting } from '../settings/service.js';
import { fefoPick, belowMrpBp } from '../stock/rules.js';
import {
  STOCK_TX,
  batchByNo,
  batchStock,
  batchesByIds,
  itemQty,
  itemsByIds,
  mainStoreId,
  moveStock,
  saleCutoff,
  type StockItemView,
} from '../stock/service.js';
import type * as S from './schemas.js';

type In<T extends z.ZodType> = z.output<T>;
export type Meta = { actorId: string; ip?: string | null; requestId?: string | null };
/** The seller: whether they hold pharmacy.discount decides if a price below MRP is allowed. */
export type Seller = { canDiscount: boolean };

const iso = (d: Date) => d.toISOString();
const n = (v: bigint) => toPaise(v);
const day = (d: Date) => dbDateToString(d);
const saleNotFound = () => notFound('SALE_NOT_FOUND', 'Sale not found.');
const shortOf = (item: StockItemView, available: number, path: string) =>
  new AppError(
    409,
    'INSUFFICIENT_STOCK',
    `Only ${available} ${item.unit}(s) of ${item.name} can be sold now.`,
    [{ path, message: `${available} available` }],
  );
/** "Paracetamol 500 mg · B:AB123 · Exp 06/28" on the bill. */
const lineText = (item: StockItemView, batchNo: string, expiry: string) =>
  `${item.name}${item.strength ? ` ${item.strength}` : ''} · B:${batchNo} · Exp ${expiry.slice(5, 7)}/${expiry.slice(2, 4)}`;

// ================================================================================================================
// FEFO suggestion
// ================================================================================================================

export { fefo } from '../stock/service.js';

// ================================================================================================================
// Sales
// ================================================================================================================

type Pick = {
  lineIndex: number;
  item: StockItemView;
  batchId: string;
  batchNo: string;
  expiry: string;
  mrp: number;
  qty: number;
  rate: number;
  dosage: string | null;
};
type SaleCart = In<typeof S.QuoteSale> &
  Partial<Record<'prescriberName' | 'prescriberRegNo' | 'rxRef', string | null>>;

/**
 * Every check of a sale, before anything is written. Returns one pick per batch used.
 * checkRx false (the quote): the prescriber is not asked for yet; needsRx says it will be.
 */
async function planSale(input: SaleCart, seller: Seller, checkRx = true) {
  const items = await itemsByIds(input.lines.map((l) => l.itemId));
  const store = await mainStoreId();
  const { isSellable } = await saleCutoff();
  const maxBp = await getAppSetting('pharmacy.maxDiscountBp');

  // schedule rules first (spec BR-08): a missing prescription is one clear error for the whole form
  const rxMissing: FieldError[] = [];
  for (const [i, l] of input.lines.entries()) {
    const item = items.get(l.itemId);
    const at = `body.lines.${i}.itemId`;
    if (!item) throw unprocessable('ITEM_NOT_FOUND', 'Item not found.', [{ path: at, message: 'Not found' }]);
    if (!item.isActive) {
      throw unprocessable('ITEM_INACTIVE', `${item.name} is no longer sold.`, [
        { path: at, message: 'Inactive' },
      ]);
    }
    if (item.schedule === 'X' || item.schedule === 'NDPS') {
      // controlled drugs go out only through the inpatient pharmacy (register + double sign, A13)
      throw unprocessable(
        'SCHEDULE_X_NOT_SUPPORTED',
        `${item.name} is a ${item.schedule === 'X' ? 'Schedule X' : 'NDPS'} drug: it is issued only to inpatients.`,
        [{ path: at, message: 'Schedule X' }],
      );
    }
    if (checkRx && (item.schedule === 'H' || item.schedule === 'H1') && !rxMissing.length) {
      if (!input.prescriberName)
        rxMissing.push({ path: 'body.prescriberName', message: 'Required for Schedule H / H1' });
      if (!input.prescriberRegNo)
        rxMissing.push({ path: 'body.prescriberRegNo', message: 'Required for Schedule H / H1' });
      if (!input.rxRef) rxMissing.push({ path: 'body.rxRef', message: 'Required for Schedule H / H1' });
      if (rxMissing.length) {
        throw unprocessable(
          'SCHEDULE_RX_REQUIRED',
          `${item.name} is a Schedule ${item.schedule} drug: enter the doctor's name, registration no. and prescription reference.`,
          rxMissing,
        );
      }
    }
  }

  const picks: Pick[] = [];
  for (const [i, l] of input.lines.entries()) {
    const item = items.get(l.itemId)!;
    const at = (f: string) => `body.lines.${i}.${f}`;
    let batches: Omit<Pick, 'rate' | 'lineIndex' | 'item' | 'dosage'>[];
    if (l.batchId || l.scannedBatchNo) {
      // a chosen or scanned batch (spec BR-05): it must be this item's, and the pack in hand must be that batch
      const b = l.batchId
        ? (await batchesByIds([l.batchId])).get(l.batchId)
        : await batchByNo(item.id, l.scannedBatchNo!);
      if (!b || b.itemId !== item.id || (l.scannedBatchNo && b.batchNo !== l.scannedBatchNo)) {
        throw unprocessable(
          'BATCH_MISMATCH',
          `The scanned pack is not ${l.batchId && b ? `batch ${b.batchNo} of ` : ''}${item.name}. Check the pack.`,
          [{ path: at(l.scannedBatchNo ? 'scannedBatchNo' : 'batchId'), message: 'Wrong batch or medicine' }],
        );
      }
      if (!isSellable(b.expiry)) {
        throw unprocessable(
          'BATCH_EXPIRED',
          `Batch ${b.batchNo} of ${item.name} expires on ${b.expiry}: do not sell it.`,
          [{ path: at('batchId'), message: 'Expired or too close to expiry' }],
        );
      }
      batches = [{ batchId: b.id, batchNo: b.batchNo, expiry: b.expiry, mrp: b.mrp, qty: l.qty }];
    } else {
      const stock = await batchStock(prisma, store, item.id);
      const pick = fefoPick(stock, l.qty, isSellable);
      if (pick.short) throw shortOf(item, pick.available, at('qty'));
      const mrpOf = new Map(stock.map((s) => [s.batchId, s.mrp]));
      batches = pick.picks.map((p) => ({ ...p, mrp: mrpOf.get(p.batchId)! }));
    }
    for (const b of batches) {
      // price (spec BR-06): never above MRP; below it needs pharmacy.discount and stays within the setting
      const rate = l.rate ?? b.mrp;
      if (rate > b.mrp) {
        throw unprocessable(
          'PRICE_ABOVE_MRP',
          `${item.name} batch ${b.batchNo}: the price is above its MRP (${b.mrp} paise).`,
          [{ path: at('rate'), message: 'Above MRP' }],
        );
      }
      if (rate < b.mrp) {
        if (!seller.canDiscount) {
          throw forbidden(
            'DISCOUNT_NOT_ALLOWED',
            'You may not sell below MRP (needs the pharmacy discount permission).',
          );
        }
        if (belowMrpBp(rate, b.mrp) > maxBp) {
          throw unprocessable(
            'DISCOUNT_ABOVE_LIMIT',
            `${item.name}: at most ${maxBp / 100} % below MRP is allowed.`,
            [{ path: at('rate'), message: 'Too far below MRP' }],
          );
        }
      }
      picks.push({ ...b, lineIndex: i, item, rate, dosage: l.dosage ?? null });
    }
  }
  const needsRx = input.lines.some((l) => ['H', 'H1'].includes(items.get(l.itemId)!.schedule));
  return { store, picks, needsRx };
}

const billLines = (picks: readonly Pick[]) =>
  picks.map((p) => ({
    description: lineText(p.item, p.batchNo, p.expiry),
    hsnSac: p.item.hsn,
    qty: p.qty,
    rate: p.rate,
    gstRateBp: p.item.gstRateBp,
  }));

/**
 * What a cart would cost, without selling it (W07 counter): the same checks as a sale, the batches FEFO would take
 * and the bill totals worked out by billing's rule. Nothing is written or held: stock may still change before the
 * sale (the sale then answers 409 INSUFFICIENT_STOCK).
 */
export async function quoteSale(input: In<typeof S.QuoteSale>, seller: Seller) {
  const { picks, needsRx } = await planSale(input, seller, false);
  const t = pharmacyBillTotals(billLines(picks));
  return {
    lines: picks.map((p, k) => ({
      lineIndex: p.lineIndex,
      itemId: p.item.id,
      itemName: p.item.name,
      schedule: p.item.schedule,
      batchId: p.batchId,
      batchNo: p.batchNo,
      expiry: p.expiry,
      qty: p.qty,
      rate: p.rate,
      mrp: p.mrp,
      gstRateBp: p.item.gstRateBp,
      taxable: t.lines[k]!.taxable,
      gst: t.lines[k]!.gst,
      amount: t.lines[k]!.amount,
    })),
    totals: { gross: t.gross, taxable: t.taxable, gst: t.gst, roundOff: t.roundOff, net: t.net },
    needsRx,
  };
}

/** Sells medicines in one step (spec W2 / F2): stock out, bill, register. See the top of this file. */
export async function createSale(input: In<typeof S.CreateSale>, seller: Seller, meta: Meta) {
  let patientName: string | null = input.customerName ?? null;
  if (input.patientId) {
    const p = (await patientBriefs([input.patientId])).get(input.patientId);
    if (!p) {
      throw unprocessable('PATIENT_NOT_FOUND', 'Patient not found.', [
        { path: 'body.patientId', message: 'Not found' },
      ]);
    }
    patientName = p.fullName;
  }
  const { store, picks } = await planSale(input, seller);
  const saleId = newId();

  await prisma.$transaction(async (tx) => {
    const h1: Prisma.PharmacyH1RegisterCreateManyInput[] = [];
    for (const p of picks) {
      await moveStock(
        tx,
        {
          storeId: store,
          batchId: p.batchId,
          itemId: p.item.id,
          qty: -p.qty,
          type: 'SALE',
          refType: 'PHARMACY_SALE',
          refId: saleId,
          // the FEFO read happened before the transaction; someone else may have sold it meanwhile
          onShort: () => shortOf(p.item, 0, `body.lines.${p.lineIndex}.qty`),
        },
        meta,
      );
      if (p.item.schedule === 'H1') {
        h1.push({
          storeId: store,
          itemId: p.item.id,
          batchId: p.batchId,
          patientId: input.patientId ?? null,
          patientName: patientName!,
          prescriberName: input.prescriberName!,
          prescriberRegNo: input.prescriberRegNo!,
          rxRef: input.rxRef!,
          qtyOut: p.qty,
          balance: await itemQty(tx, store, p.item.id),
          saleId,
          byId: meta.actorId,
        });
      }
    }
    const bill = await createPharmacyBill(
      tx,
      {
        patientId: input.patientId ?? null,
        customerName: input.patientId ? null : (input.customerName ?? null),
        customerMobile: input.patientId ? null : (input.customerMobile ?? null),
        lines: billLines(picks),
      },
      meta,
    );
    // the bill lines hold the money of each line; the sale line keeps the same amount (qty x rate)
    await tx.pharmacySale.create({
      data: {
        id: saleId,
        storeId: store,
        patientId: input.patientId ?? null,
        customerName: input.patientId ? null : (input.customerName ?? null),
        customerMobile: input.patientId ? null : (input.customerMobile ?? null),
        prescriberName: input.prescriberName ?? null,
        prescriberRegNo: input.prescriberRegNo ?? null,
        rxRef: input.rxRef ?? null,
        rxDate: input.rxDate ? stringToDbDate(input.rxDate) : null,
        invoiceId: bill.id,
        invoiceNo: bill.invoiceNo,
        total: BigInt(bill.net),
        soldById: meta.actorId,
        lines: {
          create: picks.map((p, k) => ({
            itemId: p.item.id,
            batchId: p.batchId,
            qty: p.qty,
            rate: BigInt(p.rate),
            mrp: BigInt(p.mrp),
            gstRateBp: p.item.gstRateBp,
            amount: BigInt(p.qty * p.rate),
            invoiceLineId: bill.lineIds[k]!,
            dosage: p.dosage,
            sortOrder: k + 1,
          })),
        },
      },
    });
    if (h1.length) await tx.pharmacyH1Register.createMany({ data: h1 });
    await audit(tx, {
      ...meta,
      action: 'create',
      entity: 'pharmacy_sale',
      entityId: saleId,
      after: {
        invoiceNo: bill.invoiceNo,
        total: bill.net,
        walkIn: !input.patientId,
        lines: picks.map((p) => ({ itemId: p.item.id, batchId: p.batchId, qty: p.qty, rate: p.rate })),
      },
    });
  }, STOCK_TX);
  return getSale(saleId);
}

const saleInclude = {
  lines: { orderBy: { sortOrder: 'asc' } },
  returns: { orderBy: { createdAt: 'asc' }, include: { lines: true } },
} as const satisfies Prisma.PharmacySaleInclude;
type SaleRow = Prisma.PharmacySaleGetPayload<{ include: typeof saleInclude }>;
type SalePlain = Prisma.PharmacySaleGetPayload<object>;

async function patientsOf(rows: readonly SalePlain[]) {
  return patientBriefs(rows.flatMap((r) => (r.patientId ? [r.patientId] : [])));
}
const toSummary = (s: SalePlain, patients: Awaited<ReturnType<typeof patientsOf>>) => {
  const p = s.patientId ? patients.get(s.patientId) : undefined;
  return {
    id: s.id,
    invoiceId: s.invoiceId,
    invoiceNo: s.invoiceNo,
    status: s.status,
    patient: p ? { id: p.id, uhid: p.uhid, fullName: p.fullName } : null,
    customer: s.customerName ? { name: s.customerName, mobile: s.customerMobile } : null,
    total: n(s.total),
    soldById: s.soldById,
    createdAt: iso(s.createdAt),
  };
};

export async function getSale(id: string) {
  const s = await prisma.pharmacySale.findUnique({ where: { id }, include: saleInclude });
  if (!s) throw saleNotFound();
  return toSale(s);
}

async function toSale(s: SaleRow) {
  const [patients, items, batches, windowDays] = await Promise.all([
    patientsOf([s]),
    itemsByIds(s.lines.map((l) => l.itemId)),
    batchesByIds(s.lines.map((l) => l.batchId)),
    getAppSetting('pharmacy.returnWindowDays'),
  ]);
  return {
    ...toSummary(s, patients),
    prescriber: s.prescriberName
      ? {
          name: s.prescriberName,
          regNo: s.prescriberRegNo,
          rxRef: s.rxRef,
          rxDate: s.rxDate ? day(s.rxDate) : null,
        }
      : null,
    cancelReason: s.cancelReason,
    cancelledAt: s.cancelledAt ? iso(s.cancelledAt) : null,
    lines: s.lines.map((l) => {
      const item = items.get(l.itemId);
      const b = batches.get(l.batchId);
      return {
        id: l.id,
        itemId: l.itemId,
        itemName: item?.name ?? '-',
        schedule: item?.schedule ?? 'NONE',
        batchId: l.batchId,
        batchNo: b?.batchNo ?? '-',
        expiry: b?.expiry ?? '',
        qty: l.qty,
        rate: n(l.rate),
        mrp: n(l.mrp),
        gstRateBp: l.gstRateBp,
        amount: n(l.amount),
        returnedQty: l.returnedQty,
        dosage: l.dosage,
        invoiceLineId: l.invoiceLineId,
      };
    }),
    returns: s.returns.map((r) => ({
      id: r.id,
      reason: r.reason,
      amount: n(r.amount),
      creditNoteNo: r.creditNoteNo,
      lines: r.lines.map((l) => ({ saleLineId: l.saleLineId, qty: l.qty, amount: n(l.amount) })),
      createdById: r.createdById,
      createdAt: iso(r.createdAt),
    })),
    returnableUntil: addDays(dateIST(s.createdAt), windowDays),
  };
}

const istRange = (from?: string, to?: string) =>
  from || to
    ? {
        ...(from ? { gte: istInstant(from, 0) } : {}),
        ...(to ? { lt: istInstant(addDays(to, 1), 0) } : {}),
      }
    : undefined;

export async function listSales(q: In<typeof S.SaleListQuery>) {
  const rows = await prisma.pharmacySale.findMany({
    where: {
      patientId: q.patientId,
      invoiceNo: q.invoiceNo,
      status: q.status,
      createdAt: istRange(q.from, q.to),
    },
    orderBy: { createdAt: 'desc' },
    take: q.limit,
  });
  const patients = await patientsOf(rows);
  return { items: rows.map((r) => toSummary(r, patients)) };
}

async function lockSale(tx: Tx, id: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id::text AS id FROM pharmacy_sales WHERE id = ${id}::uuid FOR UPDATE`;
  if (!rows[0]) throw saleNotFound();
  const s = await tx.pharmacySale.findUniqueOrThrow({ where: { id }, include: saleInclude });
  if (s.status === 'CANCELLED') throw conflict('INVALID_STATUS', 'This sale is cancelled.');
  return s;
}

/** Puts H1 units back into the register (cancel / return): qty in, with the balance after. */
async function h1Back(
  tx: Tx,
  s: SaleRow,
  back: readonly { itemId: string; batchId: string; qty: number }[],
  returnId: string | null,
  meta: Meta,
) {
  const items = await itemsByIds(
    back.map((b) => b.itemId),
    tx,
  );
  const rows: Prisma.PharmacyH1RegisterCreateManyInput[] = [];
  for (const b of back) {
    if (items.get(b.itemId)?.schedule !== 'H1') continue;
    const first = await tx.pharmacyH1Register.findFirst({ where: { saleId: s.id, itemId: b.itemId } });
    if (!first) continue;
    rows.push({
      storeId: s.storeId,
      itemId: b.itemId,
      batchId: b.batchId,
      patientId: first.patientId,
      patientName: first.patientName,
      prescriberName: first.prescriberName,
      prescriberRegNo: first.prescriberRegNo,
      rxRef: first.rxRef,
      qtyIn: b.qty,
      balance: await itemQty(tx, s.storeId, b.itemId),
      saleId: s.id,
      returnId,
      byId: meta.actorId,
    });
  }
  if (rows.length) await tx.pharmacyH1Register.createMany({ data: rows });
}

/** Cancels an unpaid sale: every unit back on the shelf, the bill cancelled with a credit note. */
export async function cancelSale(id: string, input: In<typeof S.CancelSale>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const s = await lockSale(tx, id);
    const { creditNoteNo } = await cancelPharmacyBill(tx, s.invoiceId, input.reason, meta);
    const back = s.lines
      .filter((l) => l.qty - l.returnedQty > 0)
      .map((l) => ({ itemId: l.itemId, batchId: l.batchId, qty: l.qty - l.returnedQty }));
    for (const b of back) {
      await moveStock(
        tx,
        {
          storeId: s.storeId,
          batchId: b.batchId,
          itemId: b.itemId,
          qty: b.qty,
          type: 'RETURN',
          refType: 'PHARMACY_CANCEL',
          refId: s.id,
          note: input.reason,
        },
        meta,
      );
    }
    await h1Back(tx, s, back, null, meta);
    await tx.pharmacySale.update({
      where: { id },
      data: {
        status: 'CANCELLED',
        cancelReason: input.reason,
        cancelledAt: new Date(),
        cancelledById: meta.actorId,
      },
    });
    await audit(tx, {
      ...meta,
      action: 'cancel',
      entity: 'pharmacy_sale',
      entityId: id,
      before: { status: 'COMPLETED' },
      after: { status: 'CANCELLED', reason: input.reason, creditNoteNo },
    });
  }, STOCK_TX);
  return getSale(id);
}

/**
 * Takes medicines back from a paid sale (spec W6 OP return / BR-12): within pharmacy.returnWindowDays of the sale,
 * at most what is left of each line. Restocked units go back to their batch (ledger RETURN); billing writes a
 * RETURN credit note and refund requests for what the units were worth.
 */
export async function returnSale(id: string, input: In<typeof S.ReturnSale>, meta: Meta) {
  const found = await prisma.pharmacySale.findUnique({ where: { id }, select: { createdAt: true } });
  if (!found) throw saleNotFound();
  const days = await getAppSetting('pharmacy.returnWindowDays');
  const lastDay = addDays(dateIST(found.createdAt), days);
  if (dateIST() > lastDay) {
    throw unprocessable(
      'RETURN_NOT_ALLOWED',
      `Returns for this sale were taken until ${lastDay} (${days} days).`,
    );
  }
  const returnId = newId();
  const result = await prisma.$transaction(async (tx) => {
    const s = await lockSale(tx, id);
    const left = new Map(s.lines.map((l) => [l.id, l.qty - l.returnedQty]));
    const lines = input.lines.map((r, i) => {
      const line = s.lines.find((l) => l.id === r.saleLineId);
      if (!line) {
        throw unprocessable('LINE_NOT_FOUND', 'This line is not on the sale.', [
          { path: `body.lines.${i}.saleLineId`, message: 'Not on this sale' },
        ]);
      }
      const can = left.get(line.id)!;
      if (r.qty > can) {
        throw unprocessable('RETURN_EXCEEDS_SOLD', `Only ${can} unit(s) of this line can come back.`, [
          { path: `body.lines.${i}.qty`, message: `At most ${can}` },
        ]);
      }
      left.set(line.id, can - r.qty);
      return { ...r, line };
    });
    const credit = await creditPharmacyReturn(
      tx,
      s.invoiceId,
      { lines: lines.map((l) => ({ lineId: l.line.invoiceLineId, qty: l.qty })), reason: input.reason },
      meta,
    );
    await tx.pharmacySaleReturn.create({
      data: {
        id: returnId,
        saleId: s.id,
        reason: input.reason,
        amount: BigInt(credit.amount),
        creditNoteNo: credit.creditNoteNo,
        createdById: meta.actorId,
        lines: {
          create: lines.map((l, k) => ({
            saleLineId: l.line.id,
            qty: l.qty,
            amount: BigInt(credit.lines[k]!.amount),
          })),
        },
      },
    });
    for (const l of lines) {
      await tx.pharmacySaleLine.update({
        where: { id: l.line.id },
        data: { returnedQty: { increment: l.qty } },
      });
    }
    const back = lines
      .filter((l) => l.restock)
      .map((l) => ({ itemId: l.line.itemId, batchId: l.line.batchId, qty: l.qty }));
    for (const b of back) {
      await moveStock(
        tx,
        {
          storeId: s.storeId,
          batchId: b.batchId,
          itemId: b.itemId,
          qty: b.qty,
          type: 'RETURN',
          refType: 'PHARMACY_RETURN',
          refId: returnId,
          note: input.reason,
        },
        meta,
      );
    }
    await h1Back(tx, s, back, returnId, meta);
    await audit(tx, {
      ...meta,
      action: 'return',
      entity: 'pharmacy_sale',
      entityId: s.id,
      after: {
        returnId,
        creditNoteNo: credit.creditNoteNo,
        amount: credit.amount,
        lines: lines.map((l) => ({ saleLineId: l.line.id, qty: l.qty, restock: l.restock })),
      },
    });
    return credit;
  }, STOCK_TX);
  return {
    sale: await getSale(id),
    creditNoteNo: result.creditNoteNo,
    amount: result.amount,
    refundIds: result.refunds.map((r) => r.id),
  };
}

// ================================================================================================================
// Reports
// ================================================================================================================

/** The Schedule H1 register (Drugs and Cosmetics Rules: name of patient and prescriber, drug, quantity). */
export async function h1Register(q: In<typeof S.H1Query>) {
  const rows = await prisma.pharmacyH1Register.findMany({
    where: { itemId: q.itemId, at: istRange(q.from, q.to) },
    orderBy: [{ at: 'desc' }, { id: 'desc' }],
    take: q.limit,
  });
  const [items, batches, sales] = await Promise.all([
    itemsByIds(rows.map((r) => r.itemId)),
    batchesByIds(rows.map((r) => r.batchId)),
    prisma.pharmacySale.findMany({
      where: { id: { in: [...new Set(rows.map((r) => r.saleId))] } },
      select: { id: true, invoiceNo: true },
    }),
  ]);
  const invoiceOf = new Map(sales.map((s) => [s.id, s.invoiceNo]));
  return {
    items: rows.map((r) => ({
      id: r.id,
      at: iso(r.at),
      item: { id: r.itemId, name: items.get(r.itemId)?.name ?? '-' },
      batchNo: batches.get(r.batchId)?.batchNo ?? '-',
      patientId: r.patientId,
      patientName: r.patientName,
      prescriberName: r.prescriberName,
      prescriberRegNo: r.prescriberRegNo,
      rxRef: r.rxRef,
      qtyOut: r.qtyOut,
      qtyIn: r.qtyIn,
      balance: r.balance,
      saleId: r.saleId,
      invoiceNo: invoiceOf.get(r.saleId) ?? null,
      byId: r.byId,
    })),
  };
}

/** One IST day: sales (not cancelled), cancels, returns, and what sold most. */
export async function dailySales(q: In<typeof S.DailyQuery>) {
  const date = q.date ?? dateIST();
  const at = istRange(date, date);
  const [sales, returns] = await Promise.all([
    prisma.pharmacySale.findMany({ where: { createdAt: at }, include: { lines: true } }),
    prisma.pharmacySaleReturn.findMany({ where: { createdAt: at }, select: { amount: true } }),
  ]);
  const done = sales.filter((s) => s.status === 'COMPLETED');
  const byItem = new Map<string, { qty: number; amount: number }>();
  for (const l of done.flatMap((s) => s.lines)) {
    const cur = byItem.get(l.itemId) ?? { qty: 0, amount: 0 };
    byItem.set(l.itemId, { qty: cur.qty + l.qty, amount: cur.amount + n(l.amount) });
  }
  const names = await itemsByIds([...byItem.keys()]);
  const salesTotal = done.reduce((a, s) => a + n(s.total), 0);
  const returnsTotal = returns.reduce((a, r) => a + n(r.amount), 0);
  return {
    date,
    sales: done.length,
    cancelled: sales.length - done.length,
    salesTotal,
    returns: returns.length,
    returnsTotal,
    netTotal: salesTotal - returnsTotal,
    items: [...byItem.entries()]
      .map(([itemId, v]) => ({ itemId, name: names.get(itemId)?.name ?? '-', ...v }))
      .sort((a, b) => b.amount - a.amount),
  };
}
