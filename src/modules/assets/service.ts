// Assets (A22, spec M11 biomedical: W8, F12, BR-16..BR-19): the asset register with QR tags, PPM / calibration plans
// and the job scheduler, breakdown tickets (priority from criticality, P1 pages biomed, downtime), condemnation by
// committee (proposer ≠ approver) and the uptime / MTTR / PPM compliance report.
import type { z } from 'zod';
import { Prisma } from '../../generated/prisma/client.js';
import { audit } from '../../lib/audit.js';
import { conflict, forbidden, notFound, unprocessable } from '../../lib/errors.js';
import { toPaise } from '../../lib/money.js';
import { send as notify } from '../../lib/notify.js';
import { next } from '../../lib/numbering.js';
import { prisma, type Tx } from '../../lib/prisma.js';
import { addDays, dateIST, dbDateToString, stringToDbDate } from '../../lib/time.js';
import { getAppSetting } from '../settings/service.js';
import { userNames } from '../users/service.js';
import { mttrMinutes, nextDueAfter, priorityOf, scheduleIn, uptime } from './rules.js';
import type * as S from './schemas.js';

type In<T extends z.ZodType> = z.output<T>;
export type Meta = { actorId: string; ip?: string | null; requestId?: string | null };

const TX = { maxWait: 10_000, timeout: 30_000 } as const;
const iso = (d: Date) => d.toISOString();
const isoOrNull = (d: Date | null) => (d ? d.toISOString() : null);
const day = (d: Date) => dbDateToString(d);
const dayOrNull = (d: Date | null) => (d ? dbDateToString(d) : null);
const dbDay = (s: string | null | undefined) => (s ? stringToDbDate(s) : null);
const isUnique = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
const person = (names: Map<string, string>, id: string | null) =>
  id ? { id, name: names.get(id) ?? '-' } : null;
const assetNotFound = () => notFound('ASSET_NOT_FOUND', 'Asset not found.');
const ticketNotFound = () => notFound('TICKET_NOT_FOUND', 'Ticket not found.');
const RETIRED = ['CONDEMNED', 'DISPOSED'];

type AssetRow = Prisma.AssetsAssetGetPayload<{ include: { plans: true } }>;
type PlanRow = Prisma.AssetsPlanGetPayload<object>;
type TicketRow = Prisma.AssetsTicketGetPayload<{ include: { asset: true } }>;

const planView = (p: PlanRow, today: string) => ({
  id: p.id,
  kind: p.kind,
  months: p.months,
  checklist: p.checklist,
  nextDue: day(p.nextDue),
  lastDoneOn: dayOrNull(p.lastDoneOn),
  isActive: p.isActive,
  overdue: p.isActive && day(p.nextDue) < today,
});

const summary = (a: AssetRow, today: string) => {
  const active = a.plans.filter((p) => p.isActive);
  const nextDue = active.map((p) => day(p.nextDue)).sort()[0] ?? null;
  return {
    id: a.id,
    tag: a.tag,
    name: a.name,
    assetType: a.assetType,
    make: a.make,
    model: a.model,
    serialNo: a.serialNo,
    location: a.location,
    departmentId: a.departmentId,
    criticality: a.criticality,
    status: a.status,
    nextDue,
    overdue: !RETIRED.includes(a.status) && nextDue !== null && nextDue < today,
  };
};

async function ticketViews(rows: TicketRow[]) {
  const [names, targets] = await Promise.all([
    userNames(rows.flatMap((t) => [t.reportedById, t.assignedToId]).filter((x): x is string => !!x)),
    getAppSetting('assets.responseMinutes'),
  ]);
  return rows.map((t) => ({
    id: t.id,
    ticketNo: t.ticketNo,
    asset: {
      id: t.asset.id,
      tag: t.asset.tag,
      name: t.asset.name,
      location: t.asset.location,
      criticality: t.asset.criticality,
    },
    type: t.type,
    priority: t.priority,
    status: t.status,
    symptom: t.symptom,
    planId: t.planId,
    dueOn: dayOrNull(t.dueOn),
    reportedBy: person(names, t.reportedById),
    reportedAt: iso(t.reportedAt),
    respondBy:
      t.type === 'BREAKDOWN' ? iso(new Date(t.reportedAt.getTime() + targets[t.priority] * 60_000)) : null,
    assignedTo: person(names, t.assignedToId),
    respondedAt: isoOrNull(t.respondedAt),
    resolvedAt: isoOrNull(t.resolvedAt),
    resolution: t.resolution,
    standbyAssetId: t.standbyAssetId,
    vendorCall: t.vendorCall,
    parts: t.parts,
    checklist: Array.isArray(t.checklist) ? (t.checklist as { line: string; ok: boolean }[]) : null,
    certificateNo: t.certificateNo,
    tookDown: t.tookDown,
  }));
}
const ticketView = async (t: TicketRow) => (await ticketViews([t]))[0]!;

/** What covers a repair today: warranty first, then the AMC / CMC contract. */
function cover(a: AssetRow, today: string): 'WARRANTY' | 'AMC' | 'CMC' | 'NONE' {
  if (a.warrantyTo && day(a.warrantyTo) >= today) return 'WARRANTY';
  if (a.amcType !== 'NONE' && a.amcTo && day(a.amcTo) >= today) return a.amcType;
  return 'NONE';
}

export async function getAsset(id: string, db: Tx = prisma) {
  const a = await db.assetsAsset.findUnique({
    where: { id },
    include: { plans: { orderBy: { nextDue: 'asc' } } },
  });
  if (!a) throw assetNotFound();
  const now = new Date();
  const today = dateIST(now);
  const yearAgo = new Date(now.getTime() - 365 * 86_400_000);
  const [open, downs, names] = await Promise.all([
    db.assetsTicket.findMany({
      where: { assetId: id, status: { in: ['OPEN', 'IN_PROGRESS'] } },
      include: { asset: true },
      orderBy: { reportedAt: 'desc' },
    }),
    db.assetsDowntime.findMany({ where: { assetId: id, OR: [{ to: null }, { to: { gt: yearAgo } }] } }),
    userNames([a.condemnProposedById, a.condemnApprovedById].filter((x): x is string => !!x)),
  ]);
  const up = uptime(downs, a.createdAt > yearAgo ? a.createdAt : yearAgo, now, now);
  return {
    ...summary(a, today),
    itemId: a.itemId,
    grnId: a.grnId,
    cost: a.cost === null ? null : toPaise(a.cost),
    installedOn: dayOrNull(a.installedOn),
    warrantyTo: dayOrNull(a.warrantyTo),
    amcType: a.amcType,
    amcVendorId: a.amcVendorId,
    amcTo: dayOrNull(a.amcTo),
    cover: cover(a, today),
    loanVendorId: a.loanVendorId,
    loanReturnBy: dayOrNull(a.loanReturnBy),
    condemnReason: a.condemnReason,
    condemnProposedBy: person(names, a.condemnProposedById),
    condemnProposedAt: isoOrNull(a.condemnProposedAt),
    condemnApprovedBy: person(names, a.condemnApprovedById),
    condemnedAt: isoOrNull(a.condemnedAt),
    disposedAt: isoOrNull(a.disposedAt),
    disposalRef: a.disposalRef,
    createdAt: iso(a.createdAt),
    plans: a.plans.map((p) => planView(p, today)),
    openTickets: await ticketViews(open),
    uptime12m: { uptimePct: up.uptimePct, downMinutes: up.downMinutes },
  };
}

export async function listAssets(q: In<typeof S.AssetListQuery>) {
  const today = dateIST();
  const where: Prisma.AssetsAssetWhereInput = {
    status: q.status,
    criticality: q.criticality,
    departmentId: q.departmentId,
    ...(q.overdue
      ? {
          status: { notIn: ['CONDEMNED', 'DISPOSED'] },
          plans: { some: { isActive: true, nextDue: { lt: stringToDbDate(today) } } },
        }
      : {}),
    ...(q.search
      ? {
          OR: [
            { tag: { contains: q.search, mode: 'insensitive' } },
            { name: { contains: q.search, mode: 'insensitive' } },
            { serialNo: { contains: q.search, mode: 'insensitive' } },
            { location: { contains: q.search, mode: 'insensitive' } },
          ],
        }
      : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.assetsAsset.findMany({
      where,
      include: { plans: true },
      orderBy: [{ criticality: 'asc' }, { tag: 'asc' }],
      skip: (q.page - 1) * q.pageSize,
      take: q.pageSize,
    }),
    prisma.assetsAsset.count({ where }),
  ]);
  return { items: rows.map((a) => summary(a, today)), total, page: q.page, pageSize: q.pageSize };
}

export async function lookupAsset(tag: string) {
  const a = await prisma.assetsAsset.findUnique({
    where: { tag: tag.trim().toUpperCase() },
    include: { plans: true },
  });
  if (!a) throw assetNotFound();
  return summary(a, dateIST());
}

/**
 * Registers an asset (spec BR-16): tag from the AST series (printed as the QR label); a CRITICAL or HIGH asset gets
 * at least one PPM plan at commissioning. Vendor demo / trial equipment is ON_LOAN with a return date.
 */
export async function createAsset(input: In<typeof S.CreateAsset>, meta: Meta) {
  const loaned = !!input.onLoan;
  if (!loaned && input.criticality !== 'NORMAL' && !input.plans.some((p) => p.kind === 'PPM')) {
    throw unprocessable(
      'PPM_PLAN_REQUIRED',
      `A ${input.criticality.toLowerCase()} device gets a PPM plan when it is commissioned.`,
      [{ path: 'body.plans', message: 'Add a PPM plan' }],
    );
  }
  try {
    const id = await prisma.$transaction(async (tx) => {
      const tag = await next(tx, 'ASSET_TAG');
      const row = await tx.assetsAsset.create({
        data: {
          tag,
          name: input.name,
          assetType: input.assetType,
          make: input.make ?? null,
          model: input.model ?? null,
          serialNo: input.serialNo?.toUpperCase() ?? null,
          location: input.location ?? null,
          departmentId: input.departmentId ?? null,
          criticality: input.criticality,
          cost: input.cost === undefined ? null : BigInt(input.cost),
          installedOn: dbDay(input.installedOn),
          warrantyTo: dbDay(input.warrantyTo),
          amcType: input.amcType,
          amcVendorId: input.amcVendorId ?? null,
          amcTo: dbDay(input.amcTo),
          itemId: input.itemId ?? null,
          grnId: input.grnId ?? null,
          status: loaned ? 'ON_LOAN' : 'IN_SERVICE',
          loanVendorId: input.onLoan?.vendorId ?? null,
          loanReturnBy: dbDay(input.onLoan?.returnBy),
          createdById: meta.actorId,
          plans: {
            create: input.plans.map((p) => ({
              kind: p.kind,
              months: p.months,
              nextDue: stringToDbDate(p.nextDue),
              checklist: p.checklist,
            })),
          },
        },
      });
      await audit(tx, {
        ...meta,
        action: 'create',
        entity: 'assets_asset',
        entityId: row.id,
        after: {
          tag,
          name: input.name,
          criticality: input.criticality,
          status: row.status,
          plans: input.plans.length,
        },
      });
      return row.id;
    }, TX);
    return getAsset(id);
  } catch (err) {
    if (isUnique(err)) throw conflict('SERIAL_EXISTS', 'Another asset already has this serial no.');
    throw err;
  }
}

export async function updateAsset(id: string, input: In<typeof S.UpdateAsset>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const before = await tx.assetsAsset.findUnique({ where: { id } });
    if (!before) throw assetNotFound();
    const { warrantyTo, amcTo, loanReturnBy, ...rest } = input;
    const row = await tx.assetsAsset.update({
      where: { id },
      data: {
        ...rest,
        ...(warrantyTo !== undefined ? { warrantyTo: dbDay(warrantyTo) } : {}),
        ...(amcTo !== undefined ? { amcTo: dbDay(amcTo) } : {}),
        ...(loanReturnBy !== undefined ? { loanReturnBy: dbDay(loanReturnBy) } : {}),
      },
    });
    await audit(tx, {
      ...meta,
      action: 'update',
      entity: 'assets_asset',
      entityId: id,
      before: {
        location: before.location,
        departmentId: before.departmentId,
        criticality: before.criticality,
      },
      after: {
        location: row.location,
        departmentId: row.departmentId,
        criticality: row.criticality,
        changed: Object.keys(input),
      },
    });
  });
  return getAsset(id);
}

export async function addPlan(assetId: string, input: In<typeof S.AddPlan>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const a = await tx.assetsAsset.findUnique({ where: { id: assetId } });
    if (!a) throw assetNotFound();
    if (RETIRED.includes(a.status))
      throw conflict('ASSET_RETIRED', `This asset is ${a.status.toLowerCase()}.`);
    const p = await tx.assetsPlan.create({
      data: {
        assetId,
        kind: input.kind,
        months: input.months,
        nextDue: stringToDbDate(input.nextDue),
        checklist: input.checklist,
      },
    });
    await audit(tx, {
      ...meta,
      action: 'create',
      entity: 'assets_plan',
      entityId: p.id,
      after: { assetId, ...input },
    });
  });
  return getAsset(assetId);
}

export async function updatePlan(id: string, input: In<typeof S.UpdatePlan>, meta: Meta) {
  const assetId = await prisma.$transaction(async (tx) => {
    const before = await tx.assetsPlan.findUnique({ where: { id } });
    if (!before) throw notFound('PLAN_NOT_FOUND', 'Plan not found.');
    const { nextDue, ...rest } = input;
    await tx.assetsPlan.update({
      where: { id },
      data: { ...rest, ...(nextDue ? { nextDue: stringToDbDate(nextDue) } : {}) },
    });
    await audit(tx, {
      ...meta,
      action: 'update',
      entity: 'assets_plan',
      entityId: id,
      before: { months: before.months, nextDue: day(before.nextDue), isActive: before.isActive },
      after: input,
    });
    return before.assetId;
  });
  return getAsset(assetId);
}

// ================================================================================================================
// Tickets
// ================================================================================================================

async function ticketRow(id: string, db: Tx = prisma) {
  const t = await db.assetsTicket.findUnique({ where: { id }, include: { asset: true } });
  if (!t) throw ticketNotFound();
  return t;
}
export const getTicket = async (id: string) => ticketView(await ticketRow(id));

export async function listTickets(q: In<typeof S.TicketListQuery>) {
  const where: Prisma.AssetsTicketWhereInput = {
    type: q.type,
    priority: q.priority,
    assetId: q.assetId,
    status: q.open ? { in: ['OPEN', 'IN_PROGRESS'] } : q.status,
  };
  const [rows, total] = await Promise.all([
    prisma.assetsTicket.findMany({
      where,
      include: { asset: true },
      orderBy: [{ priority: 'asc' }, { reportedAt: 'desc' }],
      skip: (q.page - 1) * q.pageSize,
      take: q.pageSize,
    }),
    prisma.assetsTicket.count({ where }),
  ]);
  return { items: await ticketViews(rows), total, page: q.page, pageSize: q.pageSize };
}

/**
 * Anyone reports a breakdown from the asset's QR (spec F12, TC-19): priority from criticality (CRITICAL = P1),
 * biomed on-call phones paged for P1 / P2, a device that cannot be used goes DOWN with a downtime period opened.
 */
export async function raiseTicket(assetId: string, input: In<typeof S.RaiseTicket>, meta: Meta) {
  const id = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM assets_assets WHERE id = ${assetId}::uuid FOR UPDATE`;
    const a = await tx.assetsAsset.findUnique({ where: { id: assetId } });
    if (!a) throw assetNotFound();
    if (RETIRED.includes(a.status))
      throw conflict('ASSET_RETIRED', `This asset is ${a.status.toLowerCase()}.`);
    const priority = priorityOf(a.criticality);
    const takeDown = input.deviceDown && (a.status === 'IN_SERVICE' || a.status === 'ON_LOAN');
    const ticketNo = await next(tx, 'MAINT_TICKET');
    const now = new Date();
    const t = await tx.assetsTicket.create({
      data: {
        ticketNo,
        assetId,
        type: 'BREAKDOWN',
        priority,
        symptom: input.symptom,
        reportedById: meta.actorId,
        reportedAt: now,
        tookDown: takeDown,
      },
    });
    if (takeDown) {
      await tx.assetsAsset.update({ where: { id: assetId }, data: { status: 'DOWN' } });
      await tx.assetsDowntime.create({ data: { assetId, ticketId: t.id, from: now } });
    }
    if (priority !== 'P3') {
      for (const to of await getAppSetting('assets.biomedMobiles')) {
        await notify(
          {
            channel: 'sms',
            to,
            template: 'assets.breakdown',
            data: { priority, tag: a.tag, asset: a.name, location: a.location, ticketNo },
          },
          tx,
        );
      }
    }
    await audit(tx, {
      ...meta,
      action: 'create',
      entity: 'assets_ticket',
      entityId: t.id,
      after: { ticketNo, assetId, priority, tookDown: takeDown },
    });
    return t.id;
  }, TX);
  return getTicket(id);
}

export async function respondTicket(id: string, input: In<typeof S.Respond>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const t = await ticketRow(id, tx);
    if (t.status !== 'OPEN') throw conflict('TICKET_NOT_OPEN', `This ticket is ${t.status.toLowerCase()}.`);
    await tx.assetsTicket.update({
      where: { id },
      data: {
        status: 'IN_PROGRESS',
        respondedAt: new Date(),
        assignedToId: meta.actorId,
        standbyAssetId: input.standbyAssetId ?? null,
        vendorCall: input.vendorCall ?? null,
      },
    });
    if (t.asset.status === 'DOWN')
      await tx.assetsAsset.update({ where: { id: t.assetId }, data: { status: 'UNDER_REPAIR' } });
    await audit(tx, {
      ...meta,
      action: 'respond',
      entity: 'assets_ticket',
      entityId: id,
      before: { status: 'OPEN' },
      after: { status: 'IN_PROGRESS', standbyAssetId: input.standbyAssetId ?? null },
    });
  });
  return getTicket(id);
}

/**
 * Resolves a ticket. Breakdown: the device is back in service and its downtime closes (unless another open ticket
 * still holds it down). PPM / calibration: the plan's next due date moves on the calendar; a calibration needs its
 * certificate number.
 */
export async function resolveTicket(id: string, input: In<typeof S.Resolve>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const t = await ticketRow(id, tx);
    if (!['OPEN', 'IN_PROGRESS'].includes(t.status))
      throw conflict('TICKET_CLOSED', `This ticket is ${t.status.toLowerCase()}.`);
    if (t.type === 'CALIBRATION' && !input.certificateNo) {
      throw unprocessable('VALIDATION_FAILED', 'A calibration is closed with its certificate number.', [
        { path: 'body.certificateNo', message: 'Required for a calibration' },
      ]);
    }
    const now = new Date();
    const doneOn = input.doneOn ?? dateIST(now);
    await tx.assetsTicket.update({
      where: { id },
      data: {
        status: 'RESOLVED',
        resolvedAt: now,
        respondedAt: t.respondedAt ?? now,
        assignedToId: t.assignedToId ?? meta.actorId,
        resolution: input.resolution,
        parts: input.parts ?? t.parts,
        vendorCall: input.vendorCall ?? t.vendorCall,
        checklist: input.checklist ?? Prisma.DbNull,
        certificateNo: input.certificateNo ?? null,
      },
    });
    let nextDue: string | null = null;
    if (t.tookDown) await bringUp(tx, t.assetId, id, now);
    if (t.planId && t.dueOn) {
      const plan = await tx.assetsPlan.findUnique({ where: { id: t.planId } });
      if (plan) {
        nextDue = nextDueAfter(day(t.dueOn), doneOn, plan.months);
        await tx.assetsPlan.update({
          where: { id: plan.id },
          data: { lastDoneOn: stringToDbDate(doneOn), nextDue: stringToDbDate(nextDue) },
        });
      }
    }
    await audit(tx, {
      ...meta,
      action: 'resolve',
      entity: 'assets_ticket',
      entityId: id,
      before: { status: t.status },
      after: { status: 'RESOLVED', doneOn, nextDue, certificateNo: input.certificateNo ?? null },
    });
  });
  return getTicket(id);
}

/** Closes this ticket's downtime; the asset is IN_SERVICE again when no other ticket still holds it down. */
async function bringUp(tx: Tx, assetId: string, ticketId: string, now: Date) {
  await tx.assetsDowntime.updateMany({ where: { assetId, ticketId, to: null }, data: { to: now } });
  const stillDown = await tx.assetsDowntime.count({ where: { assetId, to: null } });
  if (stillDown) return;
  const a = await tx.assetsAsset.findUnique({ where: { id: assetId } });
  if (a && ['DOWN', 'UNDER_REPAIR'].includes(a.status)) {
    await tx.assetsAsset.update({
      where: { id: assetId },
      data: { status: a.loanVendorId ? 'ON_LOAN' : 'IN_SERVICE' },
    });
  }
}

export async function cancelTicket(id: string, input: In<typeof S.CancelTicket>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const t = await ticketRow(id, tx);
    if (!['OPEN', 'IN_PROGRESS'].includes(t.status))
      throw conflict('TICKET_CLOSED', `This ticket is ${t.status.toLowerCase()}.`);
    const now = new Date();
    await tx.assetsTicket.update({
      where: { id },
      data: { status: 'CANCELLED', resolvedAt: now, resolution: `Cancelled: ${input.reason}` },
    });
    if (t.tookDown) await bringUp(tx, t.assetId, id, now);
    await audit(tx, {
      ...meta,
      action: 'cancel',
      entity: 'assets_ticket',
      entityId: id,
      before: { status: t.status },
      after: { status: 'CANCELLED', reason: input.reason },
    });
  });
  return getTicket(id);
}

// ================================================================================================================
// PPM / calibration schedule
// ================================================================================================================

/**
 * Makes a PPM / CALIBRATION job for every active plan of a working asset due on or before `to` that has no open job
 * yet (spec F12 "schedule → checklist → certificate"). Priority from the device criticality.
 */
export async function generatePpm(input: In<typeof S.GeneratePpm>, meta: Meta) {
  const ids = await prisma.$transaction(
    async (tx) => {
      const plans = await tx.assetsPlan.findMany({
        where: {
          isActive: true,
          nextDue: { lte: stringToDbDate(input.to) },
          asset: { status: { notIn: ['CONDEMNED', 'DISPOSED'] } },
        },
        include: { asset: true },
        orderBy: { nextDue: 'asc' },
        take: 2000,
      });
      const busy = new Set(
        (
          await tx.assetsTicket.findMany({
            where: { planId: { in: plans.map((p) => p.id) }, status: { in: ['OPEN', 'IN_PROGRESS'] } },
            select: { planId: true },
          })
        ).map((t) => t.planId),
      );
      const made: string[] = [];
      for (const p of plans) {
        if (busy.has(p.id)) continue;
        const ticketNo = await next(tx, 'MAINT_TICKET');
        const t = await tx.assetsTicket.create({
          data: {
            ticketNo,
            assetId: p.assetId,
            type: p.kind,
            priority: priorityOf(p.asset.criticality),
            planId: p.id,
            dueOn: p.nextDue,
            symptom: `${p.kind === 'PPM' ? 'Preventive maintenance' : 'Calibration'} due ${day(p.nextDue)}`,
            reportedById: meta.actorId,
          },
        });
        made.push(t.id);
      }
      await audit(tx, {
        ...meta,
        action: 'generate',
        entity: 'assets_ppm',
        entityId: input.to,
        after: { to: input.to, created: made.length },
      });
      return made;
    },
    { maxWait: 10_000, timeout: 60_000 },
  );
  const rows = await prisma.assetsTicket.findMany({
    where: { id: { in: ids } },
    include: { asset: true },
    orderBy: { dueOn: 'asc' },
  });
  return { created: ids.length, tickets: await ticketViews(rows) };
}

/** Every PPM / calibration visit due in [from, to] (overdue ones first; TC-20), with the open job if any. */
export async function ppmDue(q: In<typeof S.DueQuery>) {
  const today = dateIST();
  const plans = await prisma.assetsPlan.findMany({
    where: {
      isActive: true,
      nextDue: { lte: stringToDbDate(q.to) },
      asset: { status: { notIn: ['CONDEMNED', 'DISPOSED'] } },
    },
    include: { asset: true },
    take: 5000,
  });
  const open = await prisma.assetsTicket.findMany({
    where: { planId: { in: plans.map((p) => p.id) }, status: { in: ['OPEN', 'IN_PROGRESS'] } },
    select: { id: true, planId: true, dueOn: true },
  });
  const openOf = new Map(open.map((t) => [`${t.planId}|${t.dueOn ? day(t.dueOn) : ''}`, t.id]));
  const rows = plans.flatMap((p) =>
    scheduleIn({ nextDue: day(p.nextDue), months: p.months }, q.from, q.to).map((dueOn) => ({
      asset: {
        id: p.asset.id,
        tag: p.asset.tag,
        name: p.asset.name,
        criticality: p.asset.criticality,
        location: p.asset.location,
      },
      planId: p.id,
      kind: p.kind,
      dueOn,
      overdue: dueOn < today,
      openTicketId: openOf.get(`${p.id}|${dueOn}`) ?? null,
    })),
  );
  return rows.sort((a, b) => a.dueOn.localeCompare(b.dueOn) || a.asset.tag.localeCompare(b.asset.tag));
}

// ================================================================================================================
// Condemnation (BR-19)
// ================================================================================================================

export async function proposeCondemn(id: string, input: In<typeof S.Condemn>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const a = await tx.assetsAsset.findUnique({ where: { id } });
    if (!a) throw assetNotFound();
    if (RETIRED.includes(a.status))
      throw conflict('ASSET_RETIRED', `This asset is already ${a.status.toLowerCase()}.`);
    if (a.loanVendorId)
      throw conflict('ASSET_ON_LOAN', 'A loaned device goes back to the vendor; it is not condemned.');
    await tx.assetsAsset.update({
      where: { id },
      data: { condemnReason: input.reason, condemnProposedById: meta.actorId, condemnProposedAt: new Date() },
    });
    await audit(tx, {
      ...meta,
      action: 'condemn_propose',
      entity: 'assets_asset',
      entityId: id,
      after: { reason: input.reason },
    });
  });
  return getAsset(id);
}

/** The committee approves (never the proposer): CONDEMNED, plans stop, open PPM jobs are cancelled. */
export async function approveCondemn(id: string, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const a = await tx.assetsAsset.findUnique({ where: { id } });
    if (!a) throw assetNotFound();
    if (RETIRED.includes(a.status))
      throw conflict('ASSET_RETIRED', `This asset is already ${a.status.toLowerCase()}.`);
    if (!a.condemnProposedById)
      throw conflict('NOT_PROPOSED', 'Condemnation has not been proposed by biomed.');
    if (a.condemnProposedById === meta.actorId)
      throw forbidden('MAKER_CHECKER', 'You proposed this: someone else must approve it.');
    const now = new Date();
    await tx.assetsAsset.update({
      where: { id },
      data: { status: 'CONDEMNED', condemnApprovedById: meta.actorId, condemnedAt: now },
    });
    await tx.assetsPlan.updateMany({ where: { assetId: id }, data: { isActive: false } });
    await tx.assetsTicket.updateMany({
      where: { assetId: id, status: { in: ['OPEN', 'IN_PROGRESS'] } },
      data: { status: 'CANCELLED', resolvedAt: now, resolution: 'Cancelled: asset condemned' },
    });
    await tx.assetsDowntime.updateMany({ where: { assetId: id, to: null }, data: { to: now } });
    await audit(tx, {
      ...meta,
      action: 'condemn_approve',
      entity: 'assets_asset',
      entityId: id,
      before: { status: a.status },
      after: { status: 'CONDEMNED', reason: a.condemnReason },
    });
  });
  return getAsset(id);
}

export async function disposeAsset(id: string, input: In<typeof S.Dispose>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const a = await tx.assetsAsset.findUnique({ where: { id } });
    if (!a) throw assetNotFound();
    if (a.status !== 'CONDEMNED') throw conflict('NOT_CONDEMNED', 'Only a condemned asset is disposed of.');
    await tx.assetsAsset.update({
      where: { id },
      data: { status: 'DISPOSED', disposedAt: new Date(), disposalRef: input.disposalRef },
    });
    await audit(tx, {
      ...meta,
      action: 'dispose',
      entity: 'assets_asset',
      entityId: id,
      before: { status: 'CONDEMNED' },
      after: { status: 'DISPOSED', disposalRef: input.disposalRef },
    });
  });
  return getAsset(id);
}

// ================================================================================================================
// Uptime report
// ================================================================================================================

/** Uptime, breakdowns and MTTR per asset over [from, to] (IST days), and PPM compliance (jobs due, done on time). */
export async function uptimeReport(q: In<typeof S.UptimeQuery>) {
  if (q.to < q.from) {
    throw unprocessable('VALIDATION_FAILED', 'The period ends before it starts.', [
      { path: 'query.to', message: 'Before from' },
    ]);
  }
  // IST midnight of `from` to IST midnight after `to`
  const from = new Date(`${q.from}T00:00:00+05:30`);
  const to = new Date(`${addDays(q.to, 1)}T00:00:00+05:30`);
  const now = new Date();
  const assets = await prisma.assetsAsset.findMany({
    where: {
      criticality: q.criticality,
      createdAt: { lt: to },
      OR: [{ status: { notIn: ['CONDEMNED', 'DISPOSED'] } }, { condemnedAt: { gt: from } }],
    },
    orderBy: { tag: 'asc' },
    take: 5000,
  });
  const ids = assets.map((a) => a.id);
  const [downs, breakdowns, jobs] = await Promise.all([
    prisma.assetsDowntime.findMany({
      where: { assetId: { in: ids }, from: { lt: to }, OR: [{ to: null }, { to: { gt: from } }] },
    }),
    prisma.assetsTicket.findMany({
      where: {
        assetId: { in: ids },
        type: 'BREAKDOWN',
        reportedAt: { gte: from, lt: to },
        status: { not: 'CANCELLED' },
      },
    }),
    prisma.assetsTicket.findMany({
      where: {
        assetId: { in: ids },
        type: { in: ['PPM', 'CALIBRATION'] },
        dueOn: { gte: stringToDbDate(q.from), lte: stringToDbDate(q.to) },
        status: { not: 'CANCELLED' },
      },
    }),
  ]);
  const rows = assets.map((a) => {
    const start = a.createdAt > from ? a.createdAt : from;
    const u = uptime(
      downs.filter((d) => d.assetId === a.id),
      start,
      to,
      now,
    );
    const mine = breakdowns.filter((t) => t.assetId === a.id);
    const resolved = mine.filter((t): t is typeof t & { resolvedAt: Date } => t.resolvedAt !== null);
    return {
      asset: { id: a.id, tag: a.tag, name: a.name, criticality: a.criticality },
      downMinutes: u.downMinutes,
      uptimePct: u.uptimePct,
      breakdowns: mine.length,
      mttrMinutes: mttrMinutes(resolved),
    };
  });
  const onTime = jobs.filter(
    (j) => j.status === 'RESOLVED' && j.resolvedAt && j.dueOn && dateIST(j.resolvedAt) <= day(j.dueOn),
  );
  const allResolved = breakdowns.filter((t): t is typeof t & { resolvedAt: Date } => t.resolvedAt !== null);
  const avg = rows.length
    ? Math.round((rows.reduce((s, r) => s + r.uptimePct, 0) / rows.length) * 100) / 100
    : 100;
  return {
    from: q.from,
    to: q.to,
    summary: {
      assets: rows.length,
      uptimePct: avg,
      breakdowns: breakdowns.length,
      mttrMinutes: mttrMinutes(allResolved),
      ppmCompliancePct: jobs.length ? Math.round((onTime.length / jobs.length) * 10_000) / 100 : null,
    },
    rows,
  };
}
