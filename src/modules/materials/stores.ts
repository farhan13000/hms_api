// Materials (A22, spec M11 W2 / F1 / F2): department sub-stores, indents (raise → HOD approve → FEFO issue →
// receive), consumption from a sub-store and the reorder report / auto-reorder PR. Stock moves through the stock
// module's moveStock (ledger + balance in one transaction): TRANSFER_OUT from the central store at dispatch,
// TRANSFER_IN at the sub-store on receipt, CONSUME when a department uses it.
import type { z } from 'zod';
import type { Prisma } from '../../generated/prisma/client.js';
import { audit } from '../../lib/audit.js';
import { conflict, forbidden, notFound, unprocessable } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { send as notify } from '../../lib/notify.js';
import { next } from '../../lib/numbering.js';
import { prisma, type Tx } from '../../lib/prisma.js';
import { getAppSetting } from '../settings/service.js';
import { materialItemsByIds, reorderItems, storeFefo, storeQtyByItem } from '../stock/master.js';
import { batchesByIds, createStore, getStore, listStores, mainStoreId, moveStock } from '../stock/service.js';
import { userNames } from '../users/service.js';
import { reorderSuggestion } from './rules.js';
import type * as S from './schemas.js';
import { createPrTx, getPr, itemRef, MAT_TX, person, type Meta } from './service.js';

type In<T extends z.ZodType> = z.output<T>;
const iso = (d: Date) => d.toISOString();
const isoOrNull = (d: Date | null) => (d ? d.toISOString() : null);
const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);

// ================================================================================================================
// Stores
// ================================================================================================================

const storeView = (s: Awaited<ReturnType<typeof getStore>>) => ({
  id: s.id,
  code: s.code,
  name: s.name,
  type: s.type,
  isMain: s.isMain,
  departmentId: s.departmentId,
  isActive: s.isActive,
});

/** The main store and the department sub-stores (the places materials move between). */
export async function listMaterialStores() {
  const [main, dept] = await Promise.all([listStores({ type: 'MAIN' }), listStores({ type: 'DEPARTMENT' })]);
  return [...main, ...dept].map(storeView);
}

export async function createDeptStore(input: In<typeof S.CreateDeptStore>, meta: Meta) {
  const s = await createStore(
    {
      code: input.code,
      name: input.name,
      type: 'DEPARTMENT',
      departmentId: input.departmentId,
      hasControlled: false,
    },
    meta,
  );
  return storeView(s);
}

// ================================================================================================================
// Indents and issues
// ================================================================================================================

const indentInclude = {
  lines: { orderBy: { sortOrder: 'asc' } },
  issues: { include: { lines: true }, orderBy: { issuedAt: 'asc' } },
} as const satisfies Prisma.MaterialsIndentInclude;
type IndentRow = Prisma.MaterialsIndentGetPayload<{ include: typeof indentInclude }>;

async function indentViews(rows: IndentRow[]) {
  const storeIds = [...new Set(rows.flatMap((r) => [r.toStoreId, r.fromStoreId]))];
  const [stores, items, batches, names] = await Promise.all([
    Promise.all(storeIds.map((id) => getStore(id))),
    materialItemsByIds(rows.flatMap((r) => r.lines.map((l) => l.itemId))),
    batchesByIds(rows.flatMap((r) => r.issues.flatMap((i) => i.lines.map((l) => l.batchId)))),
    userNames(
      rows
        .flatMap((r) => [
          r.raisedById,
          r.approvedById,
          ...r.issues.flatMap((i) => [i.issuedById, i.receivedById]),
        ])
        .filter((x): x is string => !!x),
    ),
  ]);
  const store = new Map(stores.map((s) => [s.id, { id: s.id, name: s.name }]));
  return rows.map((r) => ({
    id: r.id,
    indentNo: r.indentNo,
    toStore: store.get(r.toStoreId)!,
    fromStore: store.get(r.fromStoreId)!,
    urgency: r.urgency,
    status: r.status,
    note: r.note,
    raisedBy: person(names, r.raisedById),
    approvedBy: person(names, r.approvedById),
    approvedAt: isoOrNull(r.approvedAt),
    rejectReason: r.rejectReason,
    createdAt: iso(r.createdAt),
    lines: r.lines.map((l) => ({
      id: l.id,
      item: itemRef(items, l.itemId),
      qty: l.qty,
      approvedQty: l.approvedQty,
      issuedQty: l.issuedQty,
      receivedQty: l.receivedQty,
      backorder: Math.max(0, (l.approvedQty ?? 0) - l.issuedQty),
    })),
    issues: r.issues.map((i) => ({
      id: i.id,
      issueNo: i.issueNo,
      status: i.status,
      issuedBy: person(names, i.issuedById),
      issuedAt: iso(i.issuedAt),
      receivedBy: person(names, i.receivedById),
      receivedAt: isoOrNull(i.receivedAt),
      note: i.note,
      lines: i.lines.map((l) => {
        const b = batches.get(l.batchId);
        return {
          id: l.id,
          indentLineId: l.indentLineId,
          item: itemRef(items, l.itemId),
          batchNo: b?.batchNo ?? '-',
          expiry: b?.expiry ?? '-',
          qty: l.qty,
          receivedQty: l.receivedQty,
        };
      }),
    })),
  }));
}

export async function getIndent(id: string, db: Tx = prisma) {
  const row = await db.materialsIndent.findUnique({ where: { id }, include: indentInclude });
  if (!row) throw notFound('INDENT_NOT_FOUND', 'Indent not found.');
  return (await indentViews([row]))[0]!;
}

export async function listIndents(q: In<typeof S.IndentListQuery>) {
  const where: Prisma.MaterialsIndentWhereInput = {
    status: q.status,
    ...(q.storeId ? { OR: [{ toStoreId: q.storeId }, { fromStoreId: q.storeId }] } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.materialsIndent.findMany({
      where,
      include: indentInclude,
      orderBy: [{ urgency: 'desc' }, { createdAt: 'desc' }],
      skip: (q.page - 1) * q.pageSize,
      take: q.pageSize,
    }),
    prisma.materialsIndent.count({ where }),
  ]);
  return { items: await indentViews(rows), total, page: q.page, pageSize: q.pageSize };
}

export async function createIndent(input: In<typeof S.CreateIndent>, meta: Meta) {
  const to = await getStore(input.toStoreId);
  if (to.type !== 'DEPARTMENT' || !to.isActive) {
    throw unprocessable('VALIDATION_FAILED', 'Indents are raised by an active department store.', [
      { path: 'body.toStoreId', message: 'Not an active department store' },
    ]);
  }
  const fromStoreId = input.fromStoreId ?? (await mainStoreId());
  if (fromStoreId === to.id) {
    throw unprocessable('VALIDATION_FAILED', 'A store cannot indent from itself.', [
      { path: 'body.fromStoreId', message: 'Same store' },
    ]);
  }
  await getStore(fromStoreId);
  const items = await materialItemsByIds(input.lines.map((l) => l.itemId));
  for (const [k, l] of input.lines.entries()) {
    if (!items.get(l.itemId)?.isActive) {
      throw unprocessable('ITEM_NOT_FOUND', 'Item not found or inactive.', [
        { path: `body.lines.${k}.itemId`, message: 'Not found' },
      ]);
    }
  }
  const id = await prisma.$transaction(async (tx) => {
    const indentNo = await next(tx, 'INDENT');
    const row = await tx.materialsIndent.create({
      data: {
        indentNo,
        toStoreId: to.id,
        fromStoreId,
        urgency: input.urgency,
        note: input.note ?? null,
        raisedById: meta.actorId,
        lines: { create: input.lines.map((l, k) => ({ itemId: l.itemId, qty: l.qty, sortOrder: k })) },
      },
    });
    await audit(tx, {
      ...meta,
      action: 'create',
      entity: 'materials_indent',
      entityId: row.id,
      after: { indentNo, toStoreId: to.id, fromStoreId, lines: input.lines.length },
    });
    return row.id;
  });
  return getIndent(id);
}

/** The HOD / in-charge approves (may cut quantities) or rejects; never the person who raised it. */
export async function approveIndent(id: string, input: In<typeof S.ApproveIndent>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const ind = await tx.materialsIndent.findUnique({ where: { id }, include: { lines: true } });
    if (!ind) throw notFound('INDENT_NOT_FOUND', 'Indent not found.');
    if (ind.status !== 'RAISED')
      throw conflict('INDENT_NOT_PENDING', `This indent is already ${ind.status.toLowerCase()}.`);
    if (ind.raisedById === meta.actorId)
      throw forbidden('MAKER_CHECKER', 'You raised this indent: someone else must approve it.');
    if (input.decision === 'REJECT') {
      await tx.materialsIndent.update({
        where: { id },
        data: { status: 'REJECTED', rejectReason: input.reason! },
      });
    } else {
      const cut = new Map((input.lines ?? []).map((l) => [l.lineId, l.approvedQty]));
      for (const [k, [lineId, qty]] of [...cut.entries()].entries()) {
        const l = ind.lines.find((x) => x.id === lineId);
        if (!l || qty > l.qty) {
          throw unprocessable(
            'VALIDATION_FAILED',
            'Approve at most what was asked, on a line of this indent.',
            [{ path: `body.lines.${k}.approvedQty`, message: l ? `At most ${l.qty}` : 'Not on the indent' }],
          );
        }
      }
      for (const l of ind.lines) {
        await tx.materialsIndentLine.update({
          where: { id: l.id },
          data: { approvedQty: cut.get(l.id) ?? l.qty },
        });
      }
      await tx.materialsIndent.update({
        where: { id },
        data: { status: 'APPROVED', approvedById: meta.actorId, approvedAt: new Date() },
      });
    }
    await audit(tx, {
      ...meta,
      action: input.decision === 'APPROVE' ? 'approve' : 'reject',
      entity: 'materials_indent',
      entityId: id,
      before: { status: 'RAISED' },
      after: {
        status: input.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED',
        cuts: input.lines ?? [],
        reason: input.reason ?? null,
      },
    });
  });
  return getIndent(id);
}

/**
 * The central store issues what is approved and not yet issued, FEFO from its stock (spec F1, BR-11). Stock leaves
 * the central store now (TRANSFER_OUT) and reaches the sub-store when it is received. What is not in stock stays on
 * backorder (indent PARTIAL; TC-12); nothing in stock at all → 409 NOTHING_TO_ISSUE.
 */
export async function issueIndent(id: string, input: In<typeof S.IssueBody>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM materials_indents WHERE id = ${id}::uuid FOR UPDATE`;
    const ind = await tx.materialsIndent.findUnique({ where: { id }, include: { lines: true } });
    if (!ind) throw notFound('INDENT_NOT_FOUND', 'Indent not found.');
    if (!['APPROVED', 'PARTIAL'].includes(ind.status)) {
      throw conflict('INDENT_NOT_APPROVED', `A ${ind.status.toLowerCase()} indent cannot be issued.`);
    }
    const issueId = newId();
    const picks: { line: (typeof ind.lines)[number]; batchId: string; qty: number }[] = [];
    for (const l of ind.lines) {
      const want = (l.approvedQty ?? 0) - l.issuedQty;
      if (want <= 0) continue;
      const pick = await storeFefo(tx, ind.fromStoreId, l.itemId, want);
      for (const p of pick.picks) picks.push({ line: l, batchId: p.batchId, qty: p.qty });
    }
    if (!picks.length)
      throw conflict('NOTHING_TO_ISSUE', 'None of the approved items is in stock in the issuing store.');
    const issueNo = await next(tx, 'MATERIAL_ISSUE');
    await tx.materialsIssue.create({
      data: {
        id: issueId,
        issueNo,
        indentId: id,
        issuedById: meta.actorId,
        note: input.note ?? null,
        lines: {
          create: picks.map((p) => ({
            indentLineId: p.line.id,
            itemId: p.line.itemId,
            batchId: p.batchId,
            qty: p.qty,
          })),
        },
      },
    });
    for (const p of picks) {
      await moveStock(
        tx,
        {
          storeId: ind.fromStoreId,
          batchId: p.batchId,
          itemId: p.line.itemId,
          qty: -p.qty,
          type: 'TRANSFER_OUT',
          refType: 'MATERIAL_ISSUE',
          refId: issueId,
          note: issueNo,
        },
        meta,
      );
    }
    const issued = new Map<string, number>();
    for (const p of picks) issued.set(p.line.id, (issued.get(p.line.id) ?? 0) + p.qty);
    for (const [lineId, qty] of issued) {
      await tx.materialsIndentLine.update({ where: { id: lineId }, data: { issuedQty: { increment: qty } } });
    }
    const lines = await tx.materialsIndentLine.findMany({ where: { indentId: id } });
    const full = lines.every((l) => l.issuedQty >= (l.approvedQty ?? 0));
    await tx.materialsIndent.update({ where: { id }, data: { status: full ? 'ISSUED' : 'PARTIAL' } });
    await audit(tx, {
      ...meta,
      action: 'issue',
      entity: 'materials_indent',
      entityId: id,
      before: { status: ind.status },
      after: { status: full ? 'ISSUED' : 'PARTIAL', issueNo, units: sum(picks.map((p) => p.qty)) },
    });
  }, MAT_TX);
  return getIndent(id);
}

/**
 * The sub-store receives an issue (spec "receive scan"): what arrived goes into its stock (TRANSFER_IN); a shortfall
 * stays recorded on the line as a discrepancy (spec edge case "Sub-store receives less than issued").
 */
export async function receiveIssue(issueId: string, input: In<typeof S.ReceiveIssue>, meta: Meta) {
  const indentId = await prisma.$transaction(async (tx) => {
    const issue = await tx.materialsIssue.findUnique({
      where: { id: issueId },
      include: { lines: true, indent: true },
    });
    if (!issue) throw notFound('ISSUE_NOT_FOUND', 'Issue not found.');
    if (issue.status !== 'IN_TRANSIT') throw conflict('ISSUE_RECEIVED', 'This issue was already received.');
    const got = new Map(input.lines.map((l) => [l.issueLineId, l.receivedQty]));
    for (const [k, l] of input.lines.entries()) {
      const il = issue.lines.find((x) => x.id === l.issueLineId);
      if (!il || l.receivedQty > il.qty) {
        throw unprocessable(
          'VALIDATION_FAILED',
          'Receive at most what was issued, on a line of this issue.',
          [{ path: `body.lines.${k}.receivedQty`, message: il ? `At most ${il.qty}` : 'Not on the issue' }],
        );
      }
    }
    const done = await tx.materialsIssue.updateMany({
      where: { id: issueId, status: 'IN_TRANSIT' },
      data: {
        status: 'RECEIVED',
        receivedById: meta.actorId,
        receivedAt: new Date(),
        ...(input.note ? { note: input.note } : {}),
      },
    });
    if (!done.count) throw conflict('ISSUE_RECEIVED', 'This issue was received a moment ago.');
    const short: { itemId: string; issued: number; received: number }[] = [];
    for (const il of issue.lines) {
      const qty = got.get(il.id) ?? il.qty;
      await tx.materialsIssueLine.update({ where: { id: il.id }, data: { receivedQty: qty } });
      if (qty < il.qty) short.push({ itemId: il.itemId, issued: il.qty, received: qty });
      if (qty > 0) {
        await moveStock(
          tx,
          {
            storeId: issue.indent.toStoreId,
            batchId: il.batchId,
            itemId: il.itemId,
            qty,
            type: 'TRANSFER_IN',
            refType: 'MATERIAL_ISSUE',
            refId: issueId,
            note: issue.issueNo,
          },
          meta,
        );
        await tx.materialsIndentLine.update({
          where: { id: il.indentLineId },
          data: { receivedQty: { increment: qty } },
        });
      }
    }
    // the indent is RECEIVED when nothing is on backorder and no other issue is still on the way
    const lines = await tx.materialsIndentLine.findMany({ where: { indentId: issue.indentId } });
    const inTransit = await tx.materialsIssue.count({
      where: { indentId: issue.indentId, status: 'IN_TRANSIT' },
    });
    if (!inTransit && lines.every((l) => l.issuedQty >= (l.approvedQty ?? 0))) {
      await tx.materialsIndent.update({ where: { id: issue.indentId }, data: { status: 'RECEIVED' } });
    }
    await audit(tx, {
      ...meta,
      action: 'receive',
      entity: 'materials_issue',
      entityId: issueId,
      before: { status: 'IN_TRANSIT' },
      after: { status: 'RECEIVED', discrepancies: short },
    });
    return issue.indentId;
  }, MAT_TX);
  return getIndent(indentId);
}

/** A department uses items from its sub-store: FEFO, ledger CONSUME (409 INSUFFICIENT_STOCK when short). */
export async function consume(input: In<typeof S.Consume>, meta: Meta) {
  const store = await getStore(input.storeId);
  if (store.type !== 'DEPARTMENT') {
    throw unprocessable('VALIDATION_FAILED', 'Consumption is recorded from a department store.', [
      { path: 'body.storeId', message: 'Not a department store' },
    ]);
  }
  const refId = newId();
  return prisma.$transaction(async (tx) => {
    const out: { itemId: string; batchNo: string; expiry: string; qty: number }[] = [];
    for (const [k, l] of input.lines.entries()) {
      const pick = await storeFefo(tx, store.id, l.itemId, l.qty);
      if (pick.short) {
        throw conflict('INSUFFICIENT_STOCK', `Line ${k + 1}: only ${pick.available} units in ${store.name}.`);
      }
      for (const p of pick.picks) {
        await moveStock(
          tx,
          {
            storeId: store.id,
            batchId: p.batchId,
            itemId: l.itemId,
            qty: -p.qty,
            type: 'CONSUME',
            refType: 'MATERIAL_CONSUME',
            refId,
            note: input.note ?? null,
          },
          meta,
        );
        out.push({ itemId: l.itemId, batchNo: p.batchNo, expiry: p.expiry, qty: p.qty });
      }
    }
    await audit(tx, {
      ...meta,
      action: 'consume',
      entity: 'stock_store',
      entityId: store.id,
      after: { refId, lines: out.length, units: sum(out.map((o) => o.qty)) },
    });
    return { lines: out };
  }, MAT_TX);
}

// ================================================================================================================
// Reorder
// ================================================================================================================

/** Units on open POs per item for a store (approved and not yet received), and on open PR lines. */
async function pipeline(storeId: string, itemIds: readonly string[], db: Tx = prisma) {
  const poLines = await db.materialsPoLine.findMany({
    where: {
      itemId: { in: [...itemIds] },
      po: { storeId, status: { in: ['DRAFT', 'APPROVED', 'SENT', 'ACKNOWLEDGED', 'PARTIAL'] } },
    },
    select: { itemId: true, qty: true, receivedQty: true },
  });
  const prLines = await db.materialsRequisitionLine.findMany({
    where: { itemId: { in: [...itemIds] }, pr: { status: { in: ['SUBMITTED', 'APPROVED'] } } },
    select: { itemId: true, qty: true, orderedQty: true },
  });
  const onOrder = new Map<string, number>();
  for (const l of poLines)
    onOrder.set(l.itemId, (onOrder.get(l.itemId) ?? 0) + Math.max(0, l.qty - l.receivedQty));
  const onPr = new Map<string, number>();
  for (const l of prLines) onPr.set(l.itemId, (onPr.get(l.itemId) ?? 0) + Math.max(0, l.qty - l.orderedQty));
  return { onOrder, onPr };
}

/**
 * Items whose position (on hand + on order) is below the reorder level (spec F2): suggested quantity up to the max
 * level, urgent when a V item is below its safety stock. Units already on an open PR are shown, not re-suggested.
 */
export async function reorderReport(q: In<typeof S.ReorderQuery>, db: Tx = prisma) {
  const storeId = q.storeId ?? (await mainStoreId(db));
  const items = await reorderItems(db);
  const ids = items.map((i) => i.id);
  const [onHand, { onOrder, onPr }] = await Promise.all([
    storeQtyByItem(storeId, ids, db),
    pipeline(storeId, ids, db),
  ]);
  const rows = [];
  for (const i of items) {
    const s = reorderSuggestion({
      onHand: onHand.get(i.id) ?? 0,
      onOrder: (onOrder.get(i.id) ?? 0) + (onPr.get(i.id) ?? 0),
      reorderLevel: i.reorderLevel,
      maxLevel: i.maxLevel,
      safetyStock: i.safetyStock,
      ved: i.ved,
    });
    if (!s) continue;
    rows.push({
      item: { id: i.id, code: i.code, name: i.name, unit: i.unit, category: i.category, ved: i.ved },
      onHand: onHand.get(i.id) ?? 0,
      onOrder: onOrder.get(i.id) ?? 0,
      onOpenPr: onPr.get(i.id) ?? 0,
      reorderLevel: i.reorderLevel,
      maxLevel: i.maxLevel,
      safetyStock: i.safetyStock,
      suggestQty: s.qty,
      urgent: s.urgent,
    });
  }
  return rows.sort((a, b) => Number(b.urgent) - Number(a.urgent) || a.item.name.localeCompare(b.item.name));
}

/** One AUTO_REORDER PR for the main store from the reorder report; urgent when any V item broke its safety stock
 *  (Materials Manager phones told, spec BR-15). Nothing below reorder → { pr: null }. */
export async function runReorder(meta: Meta) {
  const made = await prisma.$transaction(async (tx) => {
    const rows = await reorderReport({}, tx);
    if (!rows.length) return null;
    const urgentRows = rows.filter((r) => r.urgent);
    const urgent = urgentRows.length > 0;
    const id = await createPrTx(
      tx,
      {
        source: 'AUTO_REORDER',
        urgency: urgent ? 'URGENT' : 'ROUTINE',
        justification: 'Auto reorder: stock below the reorder level',
        // no contract and no past GRN: estimate 0 (shown as such; purchase prices it on the RFQ / PO)
        lines: rows.map((r) => ({ itemId: r.item.id, qty: r.suggestQty, estRate: 0 })),
      },
      meta,
    );
    if (urgent) {
      for (const to of await getAppSetting('procurement.materialsMobiles')) {
        await notify(
          {
            channel: 'sms',
            to,
            template: 'materials.urgent_reorder',
            data: { items: urgentRows.map((r) => r.item.name).slice(0, 5) },
          },
          tx,
        );
      }
    }
    return { id, lines: rows.length, urgent: urgentRows.length };
  }, MAT_TX);
  if (!made) return { pr: null, lines: 0, urgent: 0 };
  return { pr: await getPr(made.id), lines: made.lines, urgent: made.urgent };
}
