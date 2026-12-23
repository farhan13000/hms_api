// Laboratory orders and samples (A16, spec M06 F1–F3 / F9, W1–W3).
//
// How a test moves:
//   order (OPD visit / walk-in here; IPD from an EMR LAB order, same transaction) ─ one line per test or panel
//     (the billable unit) and one item per test
//   OPD / walk-in: charged when ordered (billing charge, source LAB / line id); IPD: charged when collected
//   labels: the open items are grouped into tubes (container + sample type, draw order), each tube numbered
//     S + YYMMDD + 5 digits from a daily counter
//   collect (patient scan must match; OPD needs a settled bill unless STAT) ─> receive in the lab (batch scan,
//     missing tubes reported) ─> results (result-service.ts) ─> verify ─> authorise + report
//   reject (haemolysed, clotted…): the tube's tests are ordered again in a new tube
import type { z } from 'zod';
import type { Prisma } from '../../generated/prisma/client.js';
import { audit } from '../../lib/audit.js';
import { AppError, conflict, notFound, unprocessable } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { next } from '../../lib/numbering.js';
import { prisma, type Tx } from '../../lib/prisma.js';
import { ipServiceRate } from '../billing/ip-service.js';
import { addCharge, cancelOpenCharge, chargeStates } from '../billing/service.js';
import { admissionBriefs, admissionForEmr } from '../ipd/service.js';
import { doctorBriefs, doctorForUser, servicesForBilling } from '../masters/service.js';
import { getVisit } from '../opd/service.js';
import { patientBriefs, patientForVisit } from '../patient/service.js';
import { getAppSetting } from '../settings/service.js';
import { userNames } from '../users/service.js';
import { aliquotNo, dayKeyIST, groupTubes, sampleNo, turnaround } from './rules.js';
import type * as S from './schemas.js';

export type Meta = { actorId: string; ip?: string | null; requestId?: string | null };
/** Who is looking: privacy tier 3 results (HIV, genetic) are shown only to the lab and the ordering doctor. */
export type Viewer = { id: string; labStaff: boolean };
type In<T extends z.ZodType> = z.output<T>;

export const CHARGE_SOURCE = 'LAB';
export const LAB_TX = { maxWait: 10_000, timeout: 30_000 } as const;
const OPEN_ITEM = ['ORDERED', 'COLLECTED', 'RECEIVED', 'RESULTED', 'VERIFIED'] as const;
const num = (d: Prisma.Decimal | null | undefined) => (d == null ? null : Number(d));
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

// ================================================================================================================
// Views
// ================================================================================================================

const orderInclude = {
  lines: { orderBy: { createdAt: 'asc' } },
  items: {
    orderBy: { createdAt: 'asc' },
    include: {
      results: { orderBy: { version: 'desc' }, include: { _count: { select: { criticalCalls: true } } } },
    },
  },
  samples: { orderBy: { createdAt: 'asc' } },
  reports: { orderBy: [{ version: 'asc' }] },
} satisfies Prisma.LabOrderInclude;
export type OrderRow = Prisma.LabOrderGetPayload<{ include: typeof orderInclude }>;
type ItemRow = OrderRow['items'][number];
export type ResultRow = ItemRow['results'][number];
type TestBrief = Prisma.LabTestGetPayload<object>;

/** The value as printed: "> 1000", "6.9" (with the test's decimals) or the text. */
export function displayValue(
  r: { valueNum: Prisma.Decimal | null; qualifier: string | null; valueText: string | null },
  decimals: number,
): string {
  if (r.valueNum != null) {
    const v = Number(r.valueNum).toFixed(decimals);
    return r.qualifier ? `${r.qualifier} ${v}` : v;
  }
  return r.valueText ?? '';
}

/** The item's current result: the newest version that is not superseded. */
export const currentResult = (results: readonly ResultRow[]) =>
  results.find((r) => r.status !== 'SUPERSEDED') ?? null;

type Names = Map<string, string>;
const person = (names: Names, id: string | null) => (id ? { id, name: names.get(id) ?? 'Unknown' } : null);

export function toResult(r: ResultRow, test: TestBrief, names: Names, hidden: boolean) {
  return {
    id: r.id,
    version: r.version,
    value: hidden ? null : num(r.valueNum),
    qualifier: hidden ? null : (r.qualifier as '<' | '>' | null),
    text: hidden ? null : r.valueText,
    display: hidden ? '•••' : displayValue(r, test.decimals),
    unit: r.unit,
    flag: hidden ? ('N' as const) : r.flag,
    critical: hidden ? false : r.critical,
    refLow: num(r.refLow),
    refHigh: num(r.refHigh),
    refText: r.refText,
    deltaPrev: hidden ? null : num(r.deltaPrev),
    deltaFail: hidden ? false : r.deltaFail,
    dilution: r.dilution,
    analyzerId: r.analyzerId,
    comment: hidden ? null : r.comment,
    status: r.status,
    enteredBy: person(names, r.enteredById)!,
    enteredAt: r.enteredAt.toISOString(),
    verifiedBy: person(names, r.verifiedById),
    verifiedAt: iso(r.verifiedAt),
    authorisedBy: person(names, r.authorisedById),
    authorisedAt: iso(r.authorisedAt),
    amendReason: r.amendReason,
    criticalCalled: r._count.criticalCalls > 0,
    hidden,
  };
}

export function toItem(
  it: ItemRow,
  ctx: {
    tests: Map<string, TestBrief>;
    samples: Map<string, string>;
    names: Names;
    priority: OrderRow['priority'];
  },
  hidden: boolean,
  now = new Date(),
) {
  const t = ctx.tests.get(it.testId)!;
  const r = currentResult(it.results);
  return {
    id: it.id,
    lineId: it.lineId,
    test: {
      id: t.id,
      code: t.code,
      name: t.name,
      department: t.department,
      unit: t.unit,
      resultType: t.resultType,
      options: t.options,
      decimals: t.decimals,
    },
    status: it.status,
    sampleId: it.sampleId,
    sampleNo: it.sampleId ? (ctx.samples.get(it.sampleId) ?? null) : null,
    recollectOfId: it.recollectOfId,
    cancelReason: it.cancelReason,
    collectedAt: iso(it.collectedAt),
    receivedAt: iso(it.receivedAt),
    resultedAt: iso(it.resultedAt),
    verifiedAt: iso(it.verifiedAt),
    authorisedAt: iso(it.authorisedAt),
    tat: turnaround(
      it,
      { priority: ctx.priority, tatStatMin: t.tatStatMin, tatRoutineMin: t.tatRoutineMin },
      now,
    ),
    result: r ? toResult(r, t, ctx.names, hidden) : null,
  };
}

export async function testsById(ids: readonly string[], db: Tx = prisma) {
  if (!ids.length) return new Map<string, TestBrief>();
  const rows = await db.labTest.findMany({ where: { id: { in: [...new Set(ids)] } } });
  return new Map(rows.map((t) => [t.id, t]));
}

/** May this viewer see tier-3 values of this order? The lab, the person who ordered and the ordering doctor. */
async function restrictedVisible(o: Pick<OrderRow, 'orderedById' | 'doctorId'>, viewer: Viewer) {
  if (viewer.labStaff || o.orderedById === viewer.id) return true;
  if (!o.doctorId) return false;
  return (await doctorForUser(viewer.id))?.id === o.doctorId;
}

export async function toOrders(rows: OrderRow[], viewer: Viewer) {
  const items = rows.flatMap((o) => o.items);
  const results = items.flatMap((i) => i.results);
  const [patients, admissions, doctors, tests, charges] = await Promise.all([
    patientBriefs(rows.map((o) => o.patientId)),
    admissionBriefs(rows.flatMap((o) => (o.admissionId ? [o.admissionId] : []))),
    doctorBriefs(rows.flatMap((o) => (o.doctorId ? [o.doctorId] : []))),
    testsById(items.map((i) => i.testId)),
    chargeStates(
      CHARGE_SOURCE,
      rows.flatMap((o) => o.lines.flatMap((l) => (l.chargeRef ? [l.chargeRef] : []))),
    ),
  ]);
  const names = await userNames(
    [
      ...rows.map((o) => o.orderedById),
      ...rows.flatMap((o) => o.samples.flatMap((s) => [s.collectedById, s.receivedById])),
      ...rows.flatMap((o) => o.reports.map((r) => r.signedById)),
      ...results.flatMap((r) => [r.enteredById, r.verifiedById, r.authorisedById]),
    ].filter((v): v is string => !!v),
  );
  const now = new Date();
  const out = [];
  for (const o of rows) {
    const p = patients.get(o.patientId);
    const a = o.admissionId ? admissions.get(o.admissionId) : undefined;
    const d = o.doctorId ? doctors.get(o.doctorId) : undefined;
    const samples = new Map(o.samples.map((s) => [s.id, s.sampleNo]));
    const anyRestricted = o.items.some((i) => (tests.get(i.testId)?.privacyTier ?? 1) >= 3);
    const canSee = !anyRestricted || (await restrictedVisible(o, viewer));
    const lines = o.lines.map((l) => {
      const c = l.chargeRef ? charges.get(l.chargeRef) : undefined;
      return {
        id: l.id,
        code: l.code,
        name: l.name,
        status: l.status,
        cancelReason: l.cancelReason,
        charge: c ? { status: c.status, settled: c.settled, invoiceNo: c.invoiceNo } : null,
      };
    });
    out.push({
      id: o.id,
      orderNo: o.orderNo,
      source: o.source,
      patient: p
        ? { id: p.id, uhid: p.uhid, fullName: p.fullName, gender: p.gender, ageYears: p.ageYears }
        : { id: o.patientId, uhid: '', fullName: 'Unknown', gender: 'UNKNOWN', ageYears: null },
      visitId: o.visitId,
      admissionId: o.admissionId,
      emrOrderId: o.emrOrderId,
      bed: a?.bedCode && a.ward ? { code: a.bedCode, wardName: a.ward.name } : null,
      priority: o.priority,
      doctor: d ? { id: d.id, name: d.name } : null,
      referredBy: o.referredBy,
      clinicalInfo: o.clinicalInfo,
      condition: o.condition,
      orderedBy: person(names, o.orderedById)!,
      createdAt: o.createdAt.toISOString(),
      paymentPending:
        o.source !== 'IPD' &&
        lines.some(
          (l) => l.status === 'ACTIVE' && l.charge && l.charge.status !== 'CANCELLED' && !l.charge.settled,
        ),
      lines,
      items: o.items.map((i) =>
        toItem(
          i,
          { tests, samples, names, priority: o.priority },
          !canSee && (tests.get(i.testId)?.privacyTier ?? 1) >= 3,
          now,
        ),
      ),
      samples: o.samples.map((s) => ({
        id: s.id,
        sampleNo: s.sampleNo,
        parentId: s.parentId,
        orderId: s.orderId,
        sampleType: s.sampleType,
        container: s.container,
        department: s.department,
        status: s.status,
        tests: o.items.filter((i) => i.sampleId === s.id).map((i) => tests.get(i.testId)?.code ?? ''),
        collectedAt: iso(s.collectedAt),
        collectedBy: person(names, s.collectedById),
        site: s.site,
        notCollectedReason: s.notCollectedReason,
        receivedAt: iso(s.receivedAt),
        receivedBy: person(names, s.receivedById),
        rejectReason: s.rejectReason,
        rejectNote: s.rejectNote,
      })),
      reports: o.reports.map((r) => ({
        id: r.id,
        reportNo: r.reportNo,
        version: r.version,
        amended: r.amended,
        amendReason: r.amendReason,
        signedBy: person(names, r.signedById)!,
        signedAt: r.signedAt.toISOString(),
        results: r.resultIds.length,
      })),
    });
  }
  return out;
}

export async function getOrder(id: string, viewer: Viewer) {
  const row = await prisma.labOrder.findUnique({ where: { id }, include: orderInclude });
  if (!row) throw notFound('LAB_ORDER_NOT_FOUND', 'Lab order not found.');
  return (await toOrders([row], viewer))[0]!;
}

export async function listOrders(q: In<typeof S.OrderListQuery>) {
  let admissionIds: string[] | undefined;
  if (q.wardId) {
    const open = await prisma.labOrder.findMany({
      where: { source: 'IPD', items: { some: { status: { in: [...OPEN_ITEM] } } } },
      select: { admissionId: true },
      distinct: ['admissionId'],
    });
    const briefs = await admissionBriefs(open.flatMap((o) => (o.admissionId ? [o.admissionId] : [])));
    admissionIds = [...briefs.values()].filter((a) => a.ward?.id === q.wardId).map((a) => a.id);
  }
  const rows = await prisma.labOrder.findMany({
    where: {
      ...(q.patientId ? { patientId: q.patientId } : {}),
      ...(q.visitId ? { visitId: q.visitId } : {}),
      ...(q.admissionId ? { admissionId: q.admissionId } : {}),
      ...(admissionIds ? { admissionId: { in: admissionIds } } : {}),
      ...(q.source ? { source: q.source } : {}),
      ...(q.priority ? { priority: q.priority } : {}),
      ...(q.pending ? { items: { some: { status: { in: [...OPEN_ITEM] } } } } : {}),
    },
    include: { items: { select: { testId: true, status: true } } },
    orderBy: [{ createdAt: 'desc' }],
    take: q.limit,
  });
  const [patients, admissions, tests] = await Promise.all([
    patientBriefs(rows.map((o) => o.patientId)),
    admissionBriefs(rows.flatMap((o) => (o.admissionId ? [o.admissionId] : []))),
    testsById(rows.flatMap((o) => o.items.map((i) => i.testId))),
  ]);
  const rank = { STAT: 0, URGENT: 1, ROUTINE: 2 } as const;
  return rows
    .map((o) => {
      const p = patients.get(o.patientId);
      const a = o.admissionId ? admissions.get(o.admissionId) : undefined;
      return {
        id: o.id,
        orderNo: o.orderNo,
        source: o.source,
        patient: p
          ? { id: p.id, uhid: p.uhid, fullName: p.fullName, gender: p.gender, ageYears: p.ageYears }
          : { id: o.patientId, uhid: '', fullName: 'Unknown', gender: 'UNKNOWN', ageYears: null },
        bed: a?.bedCode && a.ward ? { code: a.bedCode, wardName: a.ward.name } : null,
        priority: o.priority,
        createdAt: o.createdAt.toISOString(),
        tests: o.items.map((i) => ({ code: tests.get(i.testId)?.code ?? '', status: i.status })),
        pending: o.items.filter((i) => (OPEN_ITEM as readonly string[]).includes(i.status)).length,
      };
    })
    .sort((a, b) => (q.pending ? rank[a.priority] - rank[b.priority] : 0));
}

// ================================================================================================================
// Ordering
// ================================================================================================================

type Resolved = {
  code: string;
  name: string;
  testId: string | null;
  panelId: string | null;
  serviceId: string | null;
  tests: { id: string; code: string }[];
};

/** Codes to tests / panels (active only). Unknown codes are returned separately. */
async function resolveCodes(codes: readonly string[], db: Tx = prisma) {
  const [tests, panels] = await Promise.all([
    db.labTest.findMany({ where: { code: { in: [...codes] }, isActive: true } }),
    db.labPanel.findMany({
      where: { code: { in: [...codes] }, isActive: true },
      include: {
        tests: {
          orderBy: { sortOrder: 'asc' },
          include: { test: { select: { id: true, code: true, isActive: true } } },
        },
      },
    }),
  ]);
  const found: Resolved[] = [];
  const unknown: string[] = [];
  for (const code of codes) {
    const p = panels.find((x) => x.code === code);
    const t = tests.find((x) => x.code === code);
    if (p) {
      found.push({
        code,
        name: p.name,
        testId: null,
        panelId: p.id,
        serviceId: p.serviceId,
        tests: p.tests.filter((x) => x.test.isActive).map((x) => ({ id: x.test.id, code: x.test.code })),
      });
    } else if (t) {
      found.push({
        code,
        name: t.name,
        testId: t.id,
        panelId: null,
        serviceId: t.serviceId,
        tests: [{ id: t.id, code }],
      });
    } else unknown.push(code);
  }
  return { found, unknown };
}

/** The same test twice in one order (e.g. a panel and one of its tests) is refused: 422 LAB_TEST_DUPLICATE. */
function checkDuplicates(found: Resolved[]) {
  const seen = new Map<string, string>();
  for (const r of found) {
    for (const t of r.tests) {
      const other = seen.get(t.id);
      if (other) {
        throw unprocessable('LAB_TEST_DUPLICATE', `${t.code} is in both ${other} and ${r.code}.`, [
          { path: 'body.codes', message: `${t.code} twice` },
        ]);
      }
      seen.set(t.id, r.code);
    }
  }
}

/** Lines and items of a new order (inside its transaction). Returns the lines with their charge service. */
async function createLines(tx: Tx, orderId: string, found: Resolved[]) {
  const lines: (Resolved & { lineId: string })[] = [];
  for (const r of found) {
    const lineId = newId();
    await tx.labOrderLine.create({
      data: { id: lineId, orderId, testId: r.testId, panelId: r.panelId, code: r.code, name: r.name },
    });
    await tx.labOrderItem.createMany({ data: r.tests.map((t) => ({ orderId, lineId, testId: t.id })) });
    lines.push({ ...r, lineId });
  }
  return lines;
}

/**
 * Orders tests for an outpatient visit or a walk-in (spec F1). Each line with a rate-list service is charged now
 * (billing charge LAB / line id; the cashier bills it); a line without a service is not charged (recorded in
 * decisions: the master should link one).
 */
export async function createOrder(input: In<typeof S.CreateOrder>, viewer: Viewer, meta: Meta) {
  const patient = await patientForVisit(input.patientId);
  let doctorId = input.doctorId ?? null;
  if (input.visitId) {
    const visit = await getVisit(input.visitId);
    if (visit.patient.id !== patient.id) {
      throw unprocessable('VISIT_MISMATCH', 'This visit belongs to another patient.', [
        { path: 'body.visitId', message: 'Another patient' },
      ]);
    }
    if (visit.status === 'NO_SHOW')
      throw conflict('VISIT_NOT_OPEN', 'The patient did not come for this visit.');
    doctorId ??= visit.doctor.id;
  }
  if (doctorId && !(await doctorBriefs([doctorId])).has(doctorId)) {
    throw unprocessable('DOCTOR_NOT_FOUND', 'Doctor not found.', [
      { path: 'body.doctorId', message: 'Not found' },
    ]);
  }
  const { found, unknown } = await resolveCodes(input.codes);
  if (unknown.length) {
    throw unprocessable(
      'LAB_CODE_UNKNOWN',
      `Unknown or inactive tests: ${unknown.join(', ')}.`,
      unknown.map((c) => ({
        path: `body.codes.${input.codes.indexOf(c)}`,
        message: `${c} is not orderable`,
      })),
    );
  }
  if (found.some((r) => !r.tests.length)) {
    throw unprocessable('LAB_PANEL_EMPTY', 'A panel has no active tests.', [
      { path: 'body.codes', message: 'Empty panel' },
    ]);
  }
  checkDuplicates(found);
  const services = await servicesForBilling(found.flatMap((r) => (r.serviceId ? [r.serviceId] : [])));

  const id = await prisma.$transaction(async (tx) => {
    const orderNo = await next(tx, 'LAB_ORDER');
    const order = await tx.labOrder.create({
      data: {
        orderNo,
        patientId: patient.id,
        source: input.visitId ? 'OPD' : 'WALK_IN',
        visitId: input.visitId ?? null,
        priority: input.priority,
        doctorId,
        referredBy: input.referredBy,
        clinicalInfo: input.clinicalInfo,
        condition: input.condition ?? null,
        orderedById: meta.actorId,
      },
    });
    const lines = await createLines(tx, order.id, found);
    for (const l of lines) {
      const s = l.serviceId ? services.get(l.serviceId) : undefined;
      if (!s || !s.isActive) continue;
      await addCharge(
        tx,
        {
          patientId: patient.id,
          visitId: input.visitId ?? null,
          serviceId: s.id,
          description: `${l.name} (${orderNo})`,
          qty: 1,
          rate: s.rate,
          gstRateBp: s.gstRateBp,
          hsnSac: s.hsnSac,
          sourceModule: CHARGE_SOURCE,
          sourceRef: l.lineId,
        },
        meta,
      );
      await tx.labOrderLine.update({ where: { id: l.lineId }, data: { chargeRef: l.lineId } });
    }
    await audit(tx, {
      ...meta,
      action: 'create',
      entity: 'lab_order',
      entityId: order.id,
      after: { ...order, codes: input.codes },
    });
    return order.id;
  }, LAB_TX);
  return getOrder(id, viewer);
}

/**
 * The lab order of an inpatient EMR LAB order (A16 hook, inside the EMR transaction). The EMR code names a lab test
 * or panel; when it names none, nothing is made (the order stays a plain EMR order) and null is returned.
 * IPD tests are charged at collection.
 */
export async function createFromEmr(
  tx: Tx,
  o: {
    emrOrderId: string;
    admissionId: string;
    patientId: string;
    code: string | null;
    priority: 'ROUTINE' | 'URGENT' | 'STAT';
    note: string | null;
  },
  meta: Meta,
): Promise<string | null> {
  if (!o.code) return null;
  const codes = [
    ...new Set(
      o.code
        .split(/[,\s]+/)
        .map((c) => c.trim().toUpperCase())
        .filter(Boolean),
    ),
  ];
  const { found, unknown } = await resolveCodes(codes, tx);
  if (!found.length || unknown.length || found.some((r) => !r.tests.length)) return null;
  checkDuplicates(found);
  const a = await admissionForEmr(o.admissionId, tx);
  const orderNo = await next(tx, 'LAB_ORDER');
  const order = await tx.labOrder.create({
    data: {
      orderNo,
      patientId: o.patientId,
      source: 'IPD',
      admissionId: o.admissionId,
      emrOrderId: o.emrOrderId,
      priority: o.priority,
      doctorId: a.doctorId,
      clinicalInfo: o.note ?? '',
      orderedById: meta.actorId,
    },
  });
  await createLines(tx, order.id, found);
  await audit(tx, {
    ...meta,
    action: 'create',
    entity: 'lab_order',
    entityId: order.id,
    after: { ...order, codes },
  });
  return order.id;
}

/**
 * The EMR order was stopped (A16 hook, inside the EMR transaction): tests not collected yet are cancelled, their
 * unused tubes too. Collected tests go on (the sample is in the lab). Returns how many tests were cancelled.
 */
export async function cancelFromEmr(tx: Tx, emrOrderId: string, reason: string, meta: Meta) {
  const order = await tx.labOrder.findUnique({ where: { emrOrderId }, select: { id: true } });
  if (!order) return 0;
  await lockOrder(tx, order.id);
  const items = await tx.labOrderItem.findMany({ where: { orderId: order.id, status: 'ORDERED' } });
  return cancelItems(tx, order.id, items, `Order stopped: ${reason}`, meta);
}

async function lockOrder(tx: Tx, id: string) {
  const rows = await tx.$queryRaw<
    { id: string }[]
  >`SELECT id FROM lab_orders WHERE id = ${id}::uuid FOR UPDATE`;
  if (!rows.length) throw notFound('LAB_ORDER_NOT_FOUND', 'Lab order not found.');
}

/** Cancels ORDERED items; a tube left without tests is cancelled; a line left without tests is cancelled. */
async function cancelItems(
  tx: Tx,
  orderId: string,
  items: { id: string; lineId: string; sampleId: string | null }[],
  reason: string,
  meta: Meta,
) {
  if (!items.length) return 0;
  const { count } = await tx.labOrderItem.updateMany({
    where: { id: { in: items.map((i) => i.id) }, status: 'ORDERED' },
    data: { status: 'CANCELLED', cancelReason: reason },
  });
  for (const sampleId of new Set(items.flatMap((i) => (i.sampleId ? [i.sampleId] : [])))) {
    const left = await tx.labOrderItem.count({ where: { sampleId, status: { not: 'CANCELLED' } } });
    if (!left) {
      await tx.labSample.updateMany({
        where: { id: sampleId, status: { in: ['LABELLED', 'NOT_COLLECTED'] } },
        data: { status: 'CANCELLED' },
      });
    }
  }
  for (const lineId of new Set(items.map((i) => i.lineId))) {
    const left = await tx.labOrderItem.count({ where: { lineId, status: { notIn: ['CANCELLED'] } } });
    if (left) continue;
    const line = await tx.labOrderLine.update({
      where: { id: lineId },
      data: { status: 'CANCELLED', cancelReason: reason },
    });
    if (line.chargeRef) {
      await cancelOpenCharge(tx, { sourceModule: CHARGE_SOURCE, sourceRef: line.chargeRef }, reason, meta);
    }
  }
  await audit(tx, {
    ...meta,
    action: 'cancel',
    entity: 'lab_order',
    entityId: orderId,
    after: { items: items.map((i) => i.id), reason },
  });
  return count;
}

/**
 * Cancels a test or panel that is not collected yet (spec F1 "cancel before collection"). A charge already on a bill
 * cannot be taken back here: 409 CHARGE_BILLED (the bill is changed or refunded at billing first).
 */
export async function cancelLine(
  orderId: string,
  lineId: string,
  reason: string,
  viewer: Viewer,
  meta: Meta,
) {
  await prisma.$transaction(async (tx) => {
    await lockOrder(tx, orderId);
    const line = await tx.labOrderLine.findFirst({
      where: { id: lineId, orderId },
      include: { items: true },
    });
    if (!line) throw notFound('LAB_LINE_NOT_FOUND', 'Test not found on this order.');
    if (line.status === 'CANCELLED')
      throw conflict('LAB_LINE_CANCELLED', `${line.code} is already cancelled.`);
    if (line.items.some((i) => !['ORDERED', 'CANCELLED', 'REJECTED'].includes(i.status))) {
      throw conflict('LAB_ALREADY_COLLECTED', `The sample for ${line.code} is already collected.`);
    }
    if (line.chargeRef) {
      const c = (await chargeStates(CHARGE_SOURCE, [line.chargeRef], tx)).get(line.chargeRef);
      if (c?.status === 'BILLED') {
        throw conflict(
          'CHARGE_BILLED',
          `${line.code} is on bill ${c.invoiceNo ?? ''}: change or refund the bill at billing first.`,
        );
      }
    }
    await cancelItems(
      tx,
      orderId,
      line.items.filter((i) => i.status === 'ORDERED'),
      reason,
      meta,
    );
    // a line whose items were all rejected and not re-ordered has nothing left to cancel item-wise
    await tx.labOrderLine.updateMany({
      where: { id: lineId, status: 'ACTIVE' },
      data: { status: 'CANCELLED', cancelReason: reason },
    });
    if (line.chargeRef) {
      await cancelOpenCharge(tx, { sourceModule: CHARGE_SOURCE, sourceRef: line.chargeRef }, reason, meta);
    }
  }, LAB_TX);
  return getOrder(orderId, viewer);
}

// ================================================================================================================
// Samples
// ================================================================================================================

/** The next sample number of the day (India), inside the caller's transaction; the counter row stays locked. */
async function nextSampleNo(tx: Tx, at = new Date()) {
  const day = dayKeyIST(at);
  const rows = await tx.$queryRaw<{ n: number }[]>`
    INSERT INTO lab_sample_counters (day, next_value) VALUES (${day}, 2)
    ON CONFLICT (day) DO UPDATE SET next_value = lab_sample_counters.next_value + 1
    RETURNING next_value - 1 AS n`;
  return sampleNo(day, Number(rows[0]!.n));
}

/** Tubes for the given ORDERED items without a tube (inside the caller's transaction). */
async function labelItems(tx: Tx, order: { id: string; patientId: string }, itemIds: readonly string[]) {
  const items = await tx.labOrderItem.findMany({
    where: { id: { in: [...itemIds] }, status: 'ORDERED', sampleId: null },
  });
  const tests = await testsById(
    items.map((i) => i.testId),
    tx,
  );
  const tubes = groupTubes(
    items.map((i) => {
      const t = tests.get(i.testId)!;
      return {
        id: i.id,
        container: t.container,
        sampleType: t.sampleType,
        department: t.department,
      };
    }),
  );
  const made: string[] = [];
  for (const tube of tubes) {
    const s = await tx.labSample.create({
      data: {
        sampleNo: await nextSampleNo(tx),
        orderId: order.id,
        patientId: order.patientId,
        sampleType: tube.sampleType as Prisma.LabSampleCreateInput['sampleType'],
        container: tube.container,
        department: tube.department as Prisma.LabSampleCreateInput['department'],
      },
    });
    await tx.labOrderItem.updateMany({
      where: { id: { in: tube.items.map((i) => i.id) } },
      data: { sampleId: s.id },
    });
    made.push(s.sampleNo);
  }
  return made;
}

/** Groups the order's open tests into tubes and numbers them (spec W1 "print labels"). Again later adds new tubes only. */
export async function makeLabels(orderId: string, viewer: Viewer, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    await lockOrder(tx, orderId);
    const order = await tx.labOrder.findUniqueOrThrow({ where: { id: orderId } });
    const open = await tx.labOrderItem.findMany({
      where: { orderId, status: 'ORDERED', sampleId: null },
      select: { id: true },
    });
    if (!open.length) throw conflict('NOTHING_TO_LABEL', 'Every test of this order already has a tube.');
    const made = await labelItems(
      tx,
      order,
      open.map((i) => i.id),
    );
    await audit(tx, {
      ...meta,
      action: 'label',
      entity: 'lab_order',
      entityId: orderId,
      after: { samples: made },
    });
  }, LAB_TX);
  return getOrder(orderId, viewer);
}

async function lockSample(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT id FROM lab_samples WHERE id = ${id}::uuid FOR UPDATE`;
  const s = await tx.labSample.findUnique({ where: { id }, include: { items: true, order: true } });
  if (!s) throw notFound('LAB_SAMPLE_NOT_FOUND', 'Sample not found.');
  return s;
}
const sampleState = (s: { sampleNo: string; status: string }) =>
  conflict('LAB_SAMPLE_STATE', `Tube ${s.sampleNo} is ${s.status.toLowerCase().replace('_', ' ')}.`);

/**
 * Collected (spec F2, BR-01 / BR-03): the scanned wristband (IP no.) or UHID must be this patient (409
 * PATIENT_MISMATCH). An outpatient's tests must be on a paid bill first (409 PAYMENT_PENDING) unless the setting is
 * off or the order is STAT and STAT may skip. An inpatient's tests are charged now at the ward's tariff.
 */
export async function collect(sampleId: string, input: In<typeof S.Collect>, viewer: Viewer, meta: Meta) {
  const at = input.collectedAt ? new Date(input.collectedAt) : new Date();
  if (at.getTime() > Date.now() + 60_000) {
    throw unprocessable('FUTURE_TIME', 'The collection time cannot be in the future.', [
      { path: 'body.collectedAt', message: 'In the future' },
    ]);
  }
  const pre = await prisma.labSample.findUnique({
    where: { id: sampleId },
    include: { order: true, items: true },
  });
  if (!pre) throw notFound('LAB_SAMPLE_NOT_FOUND', 'Sample not found.');
  const patient = (await patientBriefs([pre.patientId])).get(pre.patientId);
  const scan = input.patientScan.trim().toUpperCase();
  let matches = patient?.uhid.toUpperCase() === scan;
  if (!matches && pre.order.admissionId) {
    matches = (await admissionForEmr(pre.order.admissionId)).ipNo.toUpperCase() === scan;
  }
  if (!matches) {
    throw new AppError(
      409,
      'PATIENT_MISMATCH',
      'The scanned wristband / card is not this patient. Do not collect.',
    );
  }
  // IPD: the rate of each line not charged yet, worked out before the transaction (tariff lookups)
  const lineIds = [...new Set(pre.items.filter((i) => i.status === 'ORDERED').map((i) => i.lineId))];
  const lines = await prisma.labOrderLine.findMany({ where: { id: { in: lineIds } } });
  const ipRates = new Map<
    string,
    { serviceId: string; rate: number; name: string; gst: number; hsn: string | null }
  >();
  if (pre.order.source === 'IPD' && pre.order.admissionId) {
    const masters = await prisma.labTest.findMany({
      where: { id: { in: lines.flatMap((l) => (l.testId ? [l.testId] : [])) } },
      select: { id: true, serviceId: true },
    });
    const panels = await prisma.labPanel.findMany({
      where: { id: { in: lines.flatMap((l) => (l.panelId ? [l.panelId] : [])) } },
      select: { id: true, serviceId: true },
    });
    const serviceOf = new Map([...masters, ...panels].map((m) => [m.id, m.serviceId]));
    const services = await servicesForBilling([...serviceOf.values()].filter((v): v is string => !!v));
    for (const l of lines) {
      if (l.chargeRef || l.status !== 'ACTIVE') continue;
      const sid = serviceOf.get(l.testId ?? l.panelId ?? '');
      const s = sid ? services.get(sid) : undefined;
      if (!s || !s.isActive) continue;
      ipRates.set(l.id, {
        serviceId: s.id,
        rate: await ipServiceRate(pre.order.admissionId, s),
        name: l.name,
        gst: s.gstRateBp,
        hsn: s.hsnSac,
      });
    }
  } else if (await getAppSetting('lab.collectBeforePayment')) {
    const stat = pre.order.priority === 'STAT' && (await getAppSetting('lab.statSkipsPayment'));
    if (!stat) {
      const refs = lines.flatMap((l) => (l.chargeRef && l.status === 'ACTIVE' ? [l.chargeRef] : []));
      const states = await chargeStates(CHARGE_SOURCE, refs);
      const unpaid = lines.filter((l) => {
        const c = l.chargeRef ? states.get(l.chargeRef) : undefined;
        return c && c.status !== 'CANCELLED' && !c.settled;
      });
      if (unpaid.length) {
        throw new AppError(
          409,
          'PAYMENT_PENDING',
          `Bill and collect payment first: ${unpaid.map((l) => l.code).join(', ')}.`,
        );
      }
    }
  }

  await prisma.$transaction(async (tx) => {
    const s = await lockSample(tx, sampleId);
    if (s.status !== 'LABELLED' && s.status !== 'NOT_COLLECTED') throw sampleState(s);
    const order = await tx.labOrder.findUniqueOrThrow({ where: { id: s.orderId } });
    for (const [lineId, r] of ipRates) {
      await addCharge(
        tx,
        {
          patientId: s.patientId,
          admissionId: order.admissionId,
          serviceId: r.serviceId,
          description: `${r.name} (${order.orderNo})`,
          qty: 1,
          rate: r.rate,
          gstRateBp: r.gst,
          hsnSac: r.hsn,
          sourceModule: CHARGE_SOURCE,
          sourceRef: lineId,
        },
        meta,
      );
      await tx.labOrderLine.update({ where: { id: lineId }, data: { chargeRef: lineId } });
    }
    await tx.labSample.update({
      where: { id: sampleId },
      data: {
        status: 'COLLECTED',
        collectedAt: at,
        collectedById: meta.actorId,
        site: input.site,
        notCollectedReason: null,
      },
    });
    await tx.labOrderItem.updateMany({
      where: { sampleId, status: 'ORDERED' },
      data: { status: 'COLLECTED', collectedAt: at },
    });
    await audit(tx, {
      ...meta,
      action: 'collect',
      entity: 'lab_sample',
      entityId: sampleId,
      before: { status: s.status },
      after: { status: 'COLLECTED', collectedAt: at, site: input.site },
    });
  }, LAB_TX);
  return getOrder(pre.orderId, viewer);
}

/** Could not be collected (patient refused, not available, difficult vein…): the tube can be collected later. */
export async function notCollected(sampleId: string, reason: string, viewer: Viewer, meta: Meta) {
  const orderId = await prisma.$transaction(async (tx) => {
    const s = await lockSample(tx, sampleId);
    if (s.status !== 'LABELLED') throw sampleState(s);
    await tx.labSample.update({
      where: { id: sampleId },
      data: { status: 'NOT_COLLECTED', notCollectedReason: reason },
    });
    await audit(tx, {
      ...meta,
      action: 'not_collected',
      entity: 'lab_sample',
      entityId: sampleId,
      before: { status: s.status },
      after: { status: 'NOT_COLLECTED', reason },
    });
    return s.orderId;
  });
  return getOrder(orderId, viewer);
}

/**
 * Receives scanned tubes in the lab (spec F3): collected tubes become received; the rest are reported back
 * (already received, not collected, unknown). Tubes on the transport list that were not scanned are "missing".
 */
export async function receive(input: In<typeof S.Receive>, meta: Meta) {
  const scanned = [...new Set(input.sampleNos.map((n) => n.toUpperCase()))];
  const out = {
    received: [] as string[],
    alreadyReceived: [] as string[],
    notCollected: [] as string[],
    unknown: [] as string[],
  };
  await prisma.$transaction(async (tx) => {
    const rows = await tx.labSample.findMany({ where: { sampleNo: { in: scanned } } });
    const now = new Date();
    for (const no of scanned) {
      const s = rows.find((r) => r.sampleNo === no);
      if (!s) {
        out.unknown.push(no);
        continue;
      }
      if (s.status === 'RECEIVED') {
        out.alreadyReceived.push(no);
        continue;
      }
      const { count } = await tx.labSample.updateMany({
        where: { id: s.id, status: 'COLLECTED' },
        data: {
          status: 'RECEIVED',
          receivedAt: now,
          receivedById: meta.actorId,
          transportBox: input.transportBox,
          transportTempC: input.temperatureC ?? null,
        },
      });
      if (!count) {
        out.notCollected.push(no);
        continue;
      }
      await tx.labOrderItem.updateMany({
        where: { sampleId: s.id, status: 'COLLECTED' },
        data: { status: 'RECEIVED', receivedAt: now },
      });
      out.received.push(no);
    }
    if (out.received.length) {
      await audit(tx, {
        ...meta,
        action: 'receive',
        entity: 'lab_sample',
        entityId: rows.find((r) => r.sampleNo === out.received[0])!.id,
        after: { samples: out.received, box: input.transportBox, temperatureC: input.temperatureC ?? null },
      });
    }
  }, LAB_TX);
  const seen = new Set(scanned);
  return { ...out, missing: input.expectedSampleNos.map((n) => n.toUpperCase()).filter((n) => !seen.has(n)) };
}

/**
 * Rejects a tube (spec F3, BR-02): its tests become REJECTED and are ordered again in a new tube for re-collection
 * (no new charge: the line is the same). Only tubes whose tests have no result yet.
 */
export async function reject(sampleId: string, input: In<typeof S.Reject>, viewer: Viewer, meta: Meta) {
  const orderId = await prisma.$transaction(async (tx) => {
    const s = await lockSample(tx, sampleId);
    if (s.status !== 'COLLECTED' && s.status !== 'RECEIVED') throw sampleState(s);
    const live = s.items.filter((i) => i.status === 'COLLECTED' || i.status === 'RECEIVED');
    if (s.items.some((i) => ['RESULTED', 'VERIFIED', 'AUTHORISED'].includes(i.status))) {
      throw conflict('LAB_SAMPLE_HAS_RESULTS', `Tube ${s.sampleNo} already has results: amend them instead.`);
    }
    const now = new Date();
    await tx.labSample.update({
      where: { id: sampleId },
      data: {
        status: 'REJECTED',
        rejectReason: input.reason,
        rejectNote: input.note,
        rejectedAt: now,
        rejectedById: meta.actorId,
      },
    });
    await tx.labOrderItem.updateMany({
      where: { id: { in: live.map((i) => i.id) } },
      data: { status: 'REJECTED', cancelReason: `Sample rejected: ${input.reason}` },
    });
    const again: string[] = [];
    for (const i of live) {
      const n = await tx.labOrderItem.create({
        data: { orderId: s.orderId, lineId: i.lineId, testId: i.testId, recollectOfId: i.id },
      });
      again.push(n.id);
    }
    const made = await labelItems(tx, s.order, again);
    await audit(tx, {
      ...meta,
      action: 'reject',
      entity: 'lab_sample',
      entityId: sampleId,
      before: { status: s.status },
      after: { status: 'REJECTED', reason: input.reason, note: input.note, recollect: made },
    });
    return s.orderId;
  }, LAB_TX);
  return getOrder(orderId, viewer);
}

/** Moves one department's tests of a received tube to an aliquot (child tube "<parent>-A1"), spec F3. */
export async function aliquot(sampleId: string, input: In<typeof S.Aliquot>, viewer: Viewer, meta: Meta) {
  const orderId = await prisma.$transaction(async (tx) => {
    const s = await lockSample(tx, sampleId);
    if (s.status !== 'RECEIVED') throw sampleState(s);
    const tests = await testsById(
      s.items.map((i) => i.testId),
      tx,
    );
    const live = s.items.filter((i) => i.status === 'RECEIVED');
    const move = live.filter((i) => tests.get(i.testId)?.department === input.department);
    if (!move.length)
      throw conflict('ALIQUOT_EMPTY', `Tube ${s.sampleNo} has no ${input.department} test waiting.`);
    if (move.length === live.length) {
      throw conflict(
        'ALIQUOT_NOT_NEEDED',
        `Every waiting test of tube ${s.sampleNo} is ${input.department}.`,
      );
    }
    const n = (await tx.labSample.count({ where: { parentId: s.id } })) + 1;
    const child = await tx.labSample.create({
      data: {
        sampleNo: aliquotNo(s.sampleNo, n),
        parentId: s.id,
        orderId: s.orderId,
        patientId: s.patientId,
        sampleType: s.sampleType,
        container: s.container,
        department: input.department,
        status: 'RECEIVED',
        collectedAt: s.collectedAt,
        collectedById: s.collectedById,
        receivedAt: new Date(),
        receivedById: meta.actorId,
      },
    });
    await tx.labOrderItem.updateMany({
      where: { id: { in: move.map((i) => i.id) } },
      data: { sampleId: child.id },
    });
    await audit(tx, {
      ...meta,
      action: 'aliquot',
      entity: 'lab_sample',
      entityId: child.id,
      after: { parent: s.sampleNo, sampleNo: child.sampleNo, items: move.map((i) => i.id) },
    });
    return s.orderId;
  });
  return getOrder(orderId, viewer);
}

export { orderInclude };

// ================================================================================================================
// For the ER track board (A19)
// ================================================================================================================

export type ErLabStatus = {
  /** tests ordered since the time given and not authorised yet */
  pending: number;
  /** a current result of one of those tests (authorised or not) is critical */
  critical: boolean;
  tests: { code: string; name: string; status: string; critical: boolean }[];
};

/**
 * The lab side of each ER patient since they arrived (spec M09 W2 "pending" column): per patient id, the tests
 * ordered at or after `since[patientId]`, how many are still open, and whether any result is critical. Values of
 * privacy tier 3 tests are not involved (only the critical flag, as the lab's own critical list shows it).
 */
export async function statusForEr(since: ReadonlyMap<string, Date>): Promise<Map<string, ErLabStatus>> {
  const out = new Map<string, ErLabStatus>();
  if (!since.size) return out;
  const oldest = new Date(Math.min(...[...since.values()].map((d) => d.getTime())));
  const orders = await prisma.labOrder.findMany({
    where: { patientId: { in: [...since.keys()] }, createdAt: { gte: oldest } },
    select: {
      patientId: true,
      createdAt: true,
      items: {
        where: { status: { notIn: ['CANCELLED'] } },
        select: {
          testId: true,
          status: true,
          results: { orderBy: { version: 'desc' }, select: { status: true, critical: true } },
        },
      },
    },
  });
  const tests = await testsById(orders.flatMap((o) => o.items.map((i) => i.testId)));
  for (const o of orders) {
    const from = since.get(o.patientId);
    if (!from || o.createdAt < from) continue;
    const row = out.get(o.patientId) ?? { pending: 0, critical: false, tests: [] };
    for (const it of o.items) {
      const t = tests.get(it.testId);
      const current = it.results.find((r) => r.status !== 'SUPERSEDED');
      const critical = current?.critical ?? false;
      if (it.status !== 'AUTHORISED' && it.status !== 'REJECTED') row.pending++;
      row.critical ||= critical;
      row.tests.push({ code: t?.code ?? '', name: t?.name ?? '', status: it.status, critical });
    }
    out.set(o.patientId, row);
  }
  return out;
}
