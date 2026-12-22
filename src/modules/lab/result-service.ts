// Laboratory results, verification, authorisation, reports and critical calls (A16, spec M06 F4–F6 / F11, W4–W7).
//
//   enter (range picked by age / sex / condition, flag, AMR, delta) ─ a new entry before verification is a rerun:
//     new version, the old one SUPERSEDED ─> verify (technician; blocked by a QC lock) ─> authorise (pathologist,
//     password e-sign; blocked by a QC lock or a critical result without a call log) ─> report version (PDF + sha256)
//   amend an authorised result: new AUTHORISED version with a reason, the old one SUPERSEDED (the database refuses
//     any other change to an authorised row), a new report version marked amended, doctor and patient notified
//   formula tests (e.g. LDL) are worked out when their inputs in the same order are entered
import { createHash } from 'node:crypto';
import type { z } from 'zod';
import type { Prisma } from '../../generated/prisma/client.js';
import { audit } from '../../lib/audit.js';
import { AppError, conflict, notFound, unprocessable } from '../../lib/errors.js';
import { next } from '../../lib/numbering.js';
import { send } from '../../lib/notify.js';
import { prisma, type Tx } from '../../lib/prisma.js';
import { storage } from '../../lib/storage.js';
import { confirmOwnPassword } from '../auth/service.js';
import { admissionBriefs } from '../ipd/service.js';
import { doctorBriefs, doctorForEmr, hospitalForPrint } from '../masters/service.js';
import { patientBriefs, patientsForLab, type LabPatient } from '../patient/service.js';
import { getAppSetting } from '../settings/service.js';
import { userMobiles, userNames } from '../users/service.js';
import { referenceText, renderReport, type ReportRow } from './pdf.js';
import {
  ageInDays,
  amrProblem,
  deltaCheck,
  evalFormula,
  flagFor,
  formulaCodes,
  isCritical,
  minutesBetween,
  pickRange,
  roundTo,
  type Range,
} from './rules.js';
import type * as S from './schemas.js';
import {
  currentResult,
  displayValue,
  getOrder,
  LAB_TX,
  orderInclude,
  testsById,
  toItem,
  toResult,
  type Meta,
  type OrderRow,
  type Viewer,
} from './service.js';

type In<T extends z.ZodType> = z.output<T>;
type TestRow = Prisma.LabTestGetPayload<object>;
const num = (d: Prisma.Decimal | null | undefined) => (d == null ? null : Number(d));
const ADULT_DAYS = 30 * 365;
const resultInclude = { _count: { select: { criticalCalls: true } } } satisfies Prisma.LabResultInclude;

// ================================================================================================================
// Working out a result
// ================================================================================================================

type Entry = {
  value?: number | null;
  qualifier?: '<' | '>' | null;
  text?: string | null;
  analyzerId?: string | null;
  dilution?: number | null;
  comment?: string | null;
};

async function activeRanges(testIds: readonly string[], db: Tx = prisma) {
  const rows = await db.labReferenceRange.findMany({
    where: { testId: { in: [...testIds] }, isActive: true },
  });
  const out = new Map<string, Range[]>();
  for (const r of rows) {
    const list = out.get(r.testId) ?? [];
    list.push({
      id: r.id,
      sex: r.sex,
      ageFromDays: r.ageFromDays,
      ageToDays: r.ageToDays,
      condition: r.condition,
      low: num(r.low),
      high: num(r.high),
      criticalLow: num(r.criticalLow),
      criticalHigh: num(r.criticalHigh),
      text: r.text,
      effectiveFrom: r.effectiveFrom,
    });
    out.set(r.testId, list);
  }
  return out;
}

/** The patient's latest authorised result of a test from another order item (delta check, cumulative view). */
async function previousResult(db: Tx, patientId: string, testId: string, notItemId: string) {
  const r = await db.labResult.findFirst({
    where: { patientId, testId, status: 'AUTHORISED', itemId: { not: notItemId } },
    orderBy: { enteredAt: 'desc' },
  });
  return r;
}

/**
 * The stored fields of a result from what was entered (spec F4, BR-07 / BR-10 / BR-11): unit and reference interval
 * from the master (snapshot), flag, critical, AMR (422 OUT_OF_AMR), delta. Field errors use `path` for the entry.
 */
async function workOut(
  db: Tx,
  path: string,
  e: Entry,
  ctx: {
    test: TestRow;
    ranges: Range[];
    patient: LabPatient;
    condition: string | null;
    itemId: string;
    at: Date;
  },
) {
  const t = ctx.test;
  const bad = (code: string, message: string) => unprocessable(code, message, [{ path, message }]);
  let valueNum: number | null = null;
  let valueText: string | null = null;
  let qualifier: '<' | '>' | null = null;
  if (t.resultType === 'NUMERIC' || t.resultType === 'FORMULA') {
    if (e.value == null) throw bad('VALUE_REQUIRED', `Enter a number for ${t.code}.`);
    qualifier = e.qualifier ?? null;
    valueNum = roundTo(e.value, t.decimals);
    const amr = amrProblem(
      { num: e.value, qualifier, dilution: e.dilution ?? null },
      { low: num(t.amrLow), high: num(t.amrHigh) },
    );
    if (amr) throw bad('OUT_OF_AMR', `${t.code}: ${amr}`);
  } else {
    const text = e.text?.trim();
    if (!text) throw bad('VALUE_REQUIRED', `Enter the result for ${t.code}.`);
    if (t.resultType === 'OPTION' && !t.options.includes(text)) {
      throw bad('OPTION_INVALID', `${t.code}: choose one of ${t.options.join(', ')}.`);
    }
    valueText = text;
  }
  const ageDays = ctx.patient.dateOfBirth ? ageInDays(ctx.patient.dateOfBirth, ctx.at) : ADULT_DAYS;
  const range = pickRange(ctx.ranges, {
    sex: ctx.patient.gender,
    ageDays,
    condition: ctx.condition,
    at: ctx.at,
  });
  const flag = flagFor({ num: valueNum, text: valueText }, range);
  let delta: { delta: number | null; fail: boolean } = { delta: null, fail: false };
  if (valueNum != null && t.deltaKind && t.deltaValue != null && t.deltaHours != null) {
    const prev = await previousResult(db, ctx.patient.id, t.id, ctx.itemId);
    delta = deltaCheck(
      valueNum,
      prev?.valueNum != null ? { value: Number(prev.valueNum), at: prev.enteredAt } : null,
      { kind: t.deltaKind, value: Number(t.deltaValue), hours: t.deltaHours },
      ctx.at,
    );
  }
  return {
    valueNum,
    qualifier,
    valueText,
    unit: t.unit,
    flag,
    refLow: range?.low ?? null,
    refHigh: range?.high ?? null,
    refText: range?.text ?? null,
    critical: isCritical(flag),
    analyzerId: e.analyzerId ?? null,
    dilution: e.dilution ?? null,
    deltaPrev: delta.delta == null ? null : roundTo(delta.delta, Math.max(t.decimals, 2)),
    deltaFail: delta.fail,
    comment: e.comment ?? null,
  };
}

async function checkAnalyzers(ids: readonly (string | null | undefined)[]) {
  const wanted = [...new Set(ids.filter((v): v is string => !!v))];
  if (!wanted.length) return;
  const found = await prisma.labAnalyzer.count({ where: { id: { in: wanted }, isActive: true } });
  if (found !== wanted.length) {
    throw unprocessable('ANALYZER_INVALID', 'Choose an active analyzer.', [
      { path: 'body.entries', message: 'Unknown analyzer' },
    ]);
  }
}

/** Open QC locks among (analyzer, test) pairs: "analyzerId|testId". */
async function lockedPairs(db: Tx, pairs: readonly { analyzerId: string | null; testId: string }[]) {
  const withAnalyzer = pairs.filter((p): p is { analyzerId: string; testId: string } => !!p.analyzerId);
  if (!withAnalyzer.length) return new Set<string>();
  const locks = await db.labQcLock.findMany({
    where: {
      unlockedAt: null,
      OR: withAnalyzer.map((p) => ({ analyzerId: p.analyzerId, testId: p.testId })),
    },
  });
  return new Set(locks.map((l) => `${l.analyzerId}|${l.testId}`));
}

function qcLocked(codes: string[]) {
  return new AppError(
    423,
    'QC_LOCKED',
    `Quality control failed for ${codes.join(', ')} on this analyzer: fix it and pass QC before releasing results.`,
  );
}

// ================================================================================================================
// Entering, verifying, sending back
// ================================================================================================================

/**
 * Enters results (spec F4). An item that already has an entered result gets a new version (rerun / dilution), the
 * old one is SUPERSEDED. A verified result must be sent back first (409 LAB_RESULT_VERIFIED). Formula tests of the
 * same order are worked out afterwards.
 */
export async function enterResults(input: In<typeof S.EnterResults>, meta: Meta) {
  const ids = input.entries.map((e) => e.itemId);
  if (new Set(ids).size !== ids.length) {
    throw unprocessable('ITEM_TWICE', 'A test appears twice.', [
      { path: 'body.entries', message: 'Duplicate test' },
    ]);
  }
  await checkAnalyzers(input.entries.map((e) => e.analyzerId));
  const created = await prisma.$transaction(async (tx) => {
    const items = await tx.labOrderItem.findMany({
      where: { id: { in: ids } },
      include: { order: true, results: { orderBy: { version: 'desc' } } },
    });
    const tests = await testsById(
      items.map((i) => i.testId),
      tx,
    );
    const ranges = await activeRanges([...tests.keys()], tx);
    const patients = await patientsForLab(items.map((i) => i.order.patientId));
    const at = new Date();
    const made: string[] = [];
    for (const [n, e] of input.entries.entries()) {
      const path = `body.entries.${n}`;
      const item = items.find((i) => i.id === e.itemId);
      if (!item) throw notFound('LAB_ITEM_NOT_FOUND', 'Test not found.');
      const test = tests.get(item.testId)!;
      if (test.resultType === 'FORMULA') {
        throw unprocessable('FORMULA_COMPUTED', `${test.code} is calculated: enter its inputs.`, [
          { path, message: 'Calculated' },
        ]);
      }
      if (item.status === 'VERIFIED') {
        throw conflict('LAB_RESULT_VERIFIED', `${test.code} is verified: send it back before changing it.`);
      }
      if (item.status !== 'RECEIVED' && item.status !== 'RESULTED') {
        throw conflict(
          'LAB_ITEM_STATE',
          `${test.code} is ${item.status.toLowerCase()}: no result can be entered.`,
        );
      }
      const data = await workOut(tx, path, e, {
        test,
        ranges: ranges.get(test.id) ?? [],
        patient: patients.get(item.order.patientId)!,
        condition: item.order.condition,
        itemId: item.id,
        at,
      });
      made.push(await saveVersion(tx, item, test, data, at, meta));
    }
    for (const orderId of new Set(items.map((i) => i.orderId))) {
      made.push(...(await workOutFormulas(tx, orderId, at, meta)));
    }
    return made;
  }, LAB_TX);
  const rows = await prisma.labResult.findMany({ where: { id: { in: created } }, include: resultInclude });
  const [tests, names] = await Promise.all([
    testsById(rows.map((r) => r.testId)),
    userNames(rows.map((r) => r.enteredById)),
  ]);
  return {
    results: rows.map((r) => toResult(r, tests.get(r.testId)!, names, false)),
    critical: rows.filter((r) => r.critical).map((r) => r.id),
  };
}

type ItemWithResults = Prisma.LabOrderItemGetPayload<{ include: { results: true } }> & {
  order: { patientId: string };
};

/** Saves a result version for an item (previous entered / verified version SUPERSEDED) and marks the item RESULTED. */
async function saveVersion(
  tx: Tx,
  item: ItemWithResults,
  test: TestRow,
  data: Awaited<ReturnType<typeof workOut>>,
  at: Date,
  meta: Meta,
) {
  const prev = item.results.find((r) => r.status !== 'SUPERSEDED') ?? null;
  const version = (item.results[0]?.version ?? 0) + 1;
  if (prev) {
    await tx.labResult.update({ where: { id: prev.id }, data: { status: 'SUPERSEDED', supersededAt: at } });
  }
  const r = await tx.labResult.create({
    data: {
      itemId: item.id,
      testId: test.id,
      patientId: item.order.patientId,
      version,
      ...data,
      enteredById: meta.actorId,
      enteredAt: at,
    },
  });
  await tx.labOrderItem.update({
    where: { id: item.id },
    data: { status: 'RESULTED', resultedAt: at, verifiedAt: null },
  });
  await audit(tx, {
    ...meta,
    action: prev ? 'rerun' : 'enter',
    entity: 'lab_result',
    entityId: r.id,
    before: prev
      ? { id: prev.id, value: num(prev.valueNum) ?? prev.valueText, version: prev.version }
      : undefined,
    after: { version, value: data.valueNum ?? data.valueText, flag: data.flag, critical: data.critical },
  });
  return r.id;
}

/** Formula items of an order whose inputs all have a current numeric result: worked out (new version on change). */
async function workOutFormulas(tx: Tx, orderId: string, at: Date, meta: Meta) {
  const items = await tx.labOrderItem.findMany({
    where: { orderId },
    include: {
      order: { select: { patientId: true, condition: true } },
      results: { orderBy: { version: 'desc' } },
    },
  });
  const tests = await testsById(
    items.map((i) => i.testId),
    tx,
  );
  const values = new Map<string, number>();
  for (const i of items) {
    const r = currentResult(i.results.map((x) => ({ ...x, _count: { criticalCalls: 0 } })));
    if (r?.valueNum != null && !r.qualifier) values.set(tests.get(i.testId)!.code, Number(r.valueNum));
  }
  const made: string[] = [];
  const formulas = items.filter(
    (i) =>
      tests.get(i.testId)!.resultType === 'FORMULA' && (i.status === 'RECEIVED' || i.status === 'RESULTED'),
  );
  if (!formulas.length) return made;
  const ranges = await activeRanges(
    formulas.map((i) => i.testId),
    tx,
  );
  const patient = (await patientsForLab([items[0]!.order.patientId])).get(items[0]!.order.patientId)!;
  for (const i of formulas) {
    const t = tests.get(i.testId)!;
    const codes = formulaCodes(t.formula ?? '');
    if (!codes.length || codes.some((c) => !values.has(c))) continue;
    const v = evalFormula(t.formula!, values);
    if (v == null || !Number.isFinite(v)) continue;
    const rounded = roundTo(v, t.decimals);
    const current = i.results.find((r) => r.status !== 'SUPERSEDED');
    if (current?.valueNum != null && Number(current.valueNum) === rounded) continue;
    const data = await workOut(
      tx,
      'body.entries',
      { value: rounded, comment: 'Calculated' },
      { test: t, ranges: ranges.get(t.id) ?? [], patient, condition: i.order.condition, itemId: i.id, at },
    ).catch(() => null); // a calculated value outside the AMR is left for the technician to review
    if (!data) continue;
    made.push(await saveVersion(tx, i, t, data, at, meta));
    values.set(t.code, rounded);
  }
  return made;
}

async function loadResults(tx: Tx, ids: readonly string[]) {
  const rows = await tx.labResult.findMany({
    where: { id: { in: [...ids] } },
    include: { ...resultInclude, item: true },
  });
  const missing = ids.filter((id) => !rows.some((r) => r.id === id));
  if (missing.length) throw notFound('LAB_RESULT_NOT_FOUND', 'Result not found.');
  return rows;
}

async function resultViews(ids: readonly string[]) {
  const rows = await prisma.labResult.findMany({ where: { id: { in: [...ids] } }, include: resultInclude });
  const [tests, names] = await Promise.all([
    testsById(rows.map((r) => r.testId)),
    userNames(
      rows.flatMap((r) => [r.enteredById, r.verifiedById, r.authorisedById]).filter((v): v is string => !!v),
    ),
  ]);
  return rows.map((r) => toResult(r, tests.get(r.testId)!, names, false));
}

/** Technical verification (spec F5): entered results only; a QC lock on the analyzer + test blocks (423). */
export async function verifyResults(resultIds: readonly string[], meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const rows = await loadResults(tx, resultIds);
    const tests = await testsById(
      rows.map((r) => r.testId),
      tx,
    );
    const wrong = rows.filter((r) => r.status !== 'ENTERED');
    if (wrong.length) {
      throw conflict(
        'LAB_RESULT_STATE',
        `Only entered results can be verified: ${wrong.map((r) => tests.get(r.testId)!.code).join(', ')}.`,
      );
    }
    const locked = await lockedPairs(tx, rows);
    const blocked = rows.filter((r) => locked.has(`${r.analyzerId}|${r.testId}`));
    if (blocked.length) throw qcLocked(blocked.map((r) => tests.get(r.testId)!.code));
    const now = new Date();
    const { count } = await tx.labResult.updateMany({
      where: { id: { in: [...resultIds] }, status: 'ENTERED' },
      data: { status: 'VERIFIED', verifiedById: meta.actorId, verifiedAt: now },
    });
    if (count !== resultIds.length) throw conflict('LAB_RESULT_STATE', 'A result changed meanwhile: reload.');
    await tx.labOrderItem.updateMany({
      where: { id: { in: rows.map((r) => r.itemId) } },
      data: { status: 'VERIFIED', verifiedAt: now },
    });
    for (const r of rows) {
      await audit(tx, {
        ...meta,
        action: 'verify',
        entity: 'lab_result',
        entityId: r.id,
        before: { status: 'ENTERED' },
        after: { status: 'VERIFIED' },
      });
    }
  }, LAB_TX);
  return resultViews(resultIds);
}

/** A verified result back to the bench (the pathologist or a senior technician disagrees). */
export async function sendBack(id: string, reason: string, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const [r] = await loadResults(tx, [id]);
    if (r!.status !== 'VERIFIED')
      throw conflict('LAB_RESULT_STATE', 'Only a verified result can be sent back.');
    await tx.labResult.update({
      where: { id },
      data: { status: 'ENTERED', verifiedById: null, verifiedAt: null },
    });
    await tx.labOrderItem.update({
      where: { id: r!.itemId },
      data: { status: 'RESULTED', verifiedAt: null },
    });
    await audit(tx, {
      ...meta,
      action: 'send_back',
      entity: 'lab_result',
      entityId: id,
      before: { status: 'VERIFIED' },
      after: { status: 'ENTERED', reason },
    });
  });
  return (await resultViews([id]))[0]!;
}

// ================================================================================================================
// Authorising, amending, reports
// ================================================================================================================

/**
 * Authorises verified results with the pathologist's password as e-sign (spec F5, BR-04 / BR-08): 423 QC_LOCKED,
 * 422 CRITICAL_CALL_MISSING (a critical result needs its call logged first). One report version per order.
 */
export async function authorise(input: In<typeof S.Authorise>, meta: Meta) {
  await confirmOwnPassword(meta.actorId, input.password);
  const reports = await prisma.$transaction(async (tx) => {
    const rows = await loadResults(tx, input.resultIds);
    const tests = await testsById(
      rows.map((r) => r.testId),
      tx,
    );
    const code = (r: { testId: string }) => tests.get(r.testId)!.code;
    const wrong = rows.filter((r) => r.status !== 'VERIFIED');
    if (wrong.length) {
      throw conflict(
        'LAB_RESULT_STATE',
        `Only verified results can be authorised: ${wrong.map(code).join(', ')}.`,
      );
    }
    const locked = await lockedPairs(tx, rows);
    const blocked = rows.filter((r) => locked.has(`${r.analyzerId}|${r.testId}`));
    if (blocked.length) throw qcLocked(blocked.map(code));
    const uncalled = rows.filter((r) => r.critical && r._count.criticalCalls === 0);
    if (uncalled.length) {
      throw unprocessable(
        'CRITICAL_CALL_MISSING',
        `Inform the doctor / nurse and log the call first: ${uncalled.map(code).join(', ')}.`,
        uncalled.map((r) => ({ path: 'body.resultIds', message: `${code(r)} is critical` })),
      );
    }
    const now = new Date();
    const { count } = await tx.labResult.updateMany({
      where: { id: { in: input.resultIds }, status: 'VERIFIED' },
      data: { status: 'AUTHORISED', authorisedById: meta.actorId, authorisedAt: now },
    });
    if (count !== input.resultIds.length)
      throw conflict('LAB_RESULT_STATE', 'A result changed meanwhile: reload.');
    await tx.labOrderItem.updateMany({
      where: { id: { in: rows.map((r) => r.itemId) } },
      data: { status: 'AUTHORISED', authorisedAt: now },
    });
    for (const r of rows) {
      await audit(tx, {
        ...meta,
        action: 'authorise',
        entity: 'lab_result',
        entityId: r.id,
        before: { status: 'VERIFIED' },
        after: { status: 'AUTHORISED' },
      });
    }
    const out = [];
    for (const orderId of new Set(rows.map((r) => r.item.orderId))) {
      out.push(await issueReport(tx, orderId, now, meta, null));
    }
    return out;
  }, LAB_TX);
  return { reports };
}

/**
 * Amends an authorised result (spec F6, BR-09): never overwritten — a new AUTHORISED version with the reason, the
 * old one SUPERSEDED, a new report version marked amended; the ordering doctor and the patient are notified.
 */
export async function amend(id: string, input: In<typeof S.Amend>, meta: Meta) {
  await confirmOwnPassword(meta.actorId, input.password);
  const reports = await prisma.$transaction(async (tx) => {
    const [r] = await loadResults(tx, [id]);
    if (r!.status !== 'AUTHORISED') {
      throw conflict('LAB_RESULT_STATE', 'Only the current authorised result can be amended.');
    }
    const item = await tx.labOrderItem.findUniqueOrThrow({
      where: { id: r!.itemId },
      include: { order: true, results: { orderBy: { version: 'desc' } } },
    });
    const test = (await testsById([item.testId], tx)).get(item.testId)!;
    if (test.resultType === 'FORMULA' && input.value == null) {
      throw unprocessable('VALUE_REQUIRED', 'Enter the corrected value.', [
        { path: 'body.value', message: 'Required' },
      ]);
    }
    if (r!.analyzerId && (await lockedPairs(tx, [r!])).size) throw qcLocked([test.code]);
    const now = new Date();
    const data = await workOut(
      tx,
      'body',
      {
        value: input.value,
        qualifier: input.qualifier,
        text: input.text,
        analyzerId: r!.analyzerId,
        dilution: r!.dilution,
        comment: input.comment,
      },
      {
        test,
        ranges: (await activeRanges([test.id], tx)).get(test.id) ?? [],
        patient: (await patientsForLab([item.order.patientId])).get(item.order.patientId)!,
        condition: item.order.condition,
        itemId: item.id,
        at: now,
      },
    );
    await tx.labResult.update({ where: { id }, data: { status: 'SUPERSEDED', supersededAt: now } });
    const created = await tx.labResult.create({
      data: {
        itemId: item.id,
        testId: test.id,
        patientId: item.order.patientId,
        version: item.results[0]!.version + 1,
        ...data,
        status: 'AUTHORISED',
        enteredById: meta.actorId,
        enteredAt: now,
        verifiedById: meta.actorId,
        verifiedAt: now,
        authorisedById: meta.actorId,
        authorisedAt: now,
        amendReason: input.reason,
      },
    });
    await tx.labOrderItem.update({ where: { id: item.id }, data: { authorisedAt: now } });
    await audit(tx, {
      ...meta,
      action: 'amend',
      entity: 'lab_result',
      entityId: created.id,
      before: { id, value: num(r!.valueNum) ?? r!.valueText, flag: r!.flag, version: r!.version },
      after: {
        value: data.valueNum ?? data.valueText,
        flag: data.flag,
        version: created.version,
        reason: input.reason,
      },
    });
    return [await issueReport(tx, item.orderId, now, meta, input.reason)];
  }, LAB_TX);
  return { reports };
}

const fileKeyFor = (reportNo: string, version: number, at: Date) =>
  `lab-reports/${at.getUTCFullYear()}/${reportNo.replace(/[^A-Za-z0-9-]/g, '-')}-v${version}.pdf`;

/**
 * A new report version of an order (inside the caller's transaction): every current authorised result of the
 * order, the PDF stored with its sha256. One report number per order; the version goes up each time.
 */
async function issueReport(tx: Tx, orderId: string, at: Date, meta: Meta, amendReason: string | null) {
  const order = await tx.labOrder.findUniqueOrThrow({ where: { id: orderId }, include: orderInclude });
  const last = order.reports[order.reports.length - 1];
  const reportNo = last?.reportNo ?? (await next(tx, 'LAB_REPORT'));
  const version = (last?.version ?? 0) + 1;
  const data = await reportData(tx, order, at, meta.actorId, { reportNo, version, amendReason });
  const pdf = await renderReport(data.print);
  const sha256 = createHash('sha256').update(pdf).digest('hex');
  const fileKey = fileKeyFor(reportNo, version, at);
  await storage.put(fileKey, pdf, 'application/pdf');
  const report = await tx.labReport.create({
    data: {
      reportNo,
      version,
      orderId,
      patientId: order.patientId,
      resultIds: data.resultIds,
      amended: !!amendReason,
      amendReason,
      fileKey,
      sha256,
      signedById: meta.actorId,
      signedAt: at,
    },
  });
  await audit(tx, {
    ...meta,
    action: amendReason ? 'amend' : 'issue',
    entity: 'lab_report',
    entityId: report.id,
    after: { reportNo, version, results: data.resultIds.length, sha256, amendReason },
  });
  // notices (queued with this transaction): the patient (outpatients) and, for an amendment, the ordering doctor
  if (order.source !== 'IPD' && data.patient?.mobile) {
    await send(
      {
        channel: 'sms',
        to: data.patient.mobile,
        template: amendReason ? 'lab.report_amended' : 'lab.report_ready',
        data: { reportNo, version },
      },
      tx,
    );
  }
  if (amendReason && order.doctorId) {
    const doctor = await doctorForEmr(order.doctorId);
    const mobile = doctor?.userId ? (await userMobiles([doctor.userId])).get(doctor.userId) : undefined;
    if (mobile) {
      await send(
        {
          channel: 'sms',
          to: mobile,
          template: 'lab.report_amended_doctor',
          data: { reportNo, version, uhid: data.patient?.uhid ?? '', reason: amendReason },
        },
        tx,
      );
    }
  }
  return { orderId, reportId: report.id, reportNo, version };
}

async function reportData(
  tx: Tx,
  order: OrderRow,
  at: Date,
  signerId: string,
  r: { reportNo: string; version: number; amendReason: string | null },
) {
  const [hospital, patients, names, tests] = await Promise.all([
    hospitalForPrint(),
    patientsForLab([order.patientId]),
    userNames([signerId]),
    testsById(
      order.items.map((i) => i.testId),
      tx,
    ),
  ]);
  const patient = patients.get(order.patientId) ?? null;
  const doctor = order.doctorId ? (await doctorBriefs([order.doctorId])).get(order.doctorId) : undefined;
  let location = order.source === 'WALK_IN' ? 'Walk-in' : 'OPD';
  if (order.admissionId) {
    const a = (await admissionBriefs([order.admissionId])).get(order.admissionId);
    location = a ? `${a.ipNo}${a.ward ? ` · ${a.ward.name} ${a.bedCode ?? ''}` : ''}`.trim() : 'IPD';
  }
  const done = order.items
    .map((i) => ({ i, res: currentResult(i.results) }))
    .filter(
      (x): x is { i: (typeof order.items)[number]; res: NonNullable<typeof x.res> } =>
        x.res?.status === 'AUTHORISED',
    )
    .sort((a, b) => {
      const ta = tests.get(a.i.testId)!;
      const tb = tests.get(b.i.testId)!;
      return (
        ta.department.localeCompare(tb.department) ||
        ta.sortOrder - tb.sortOrder ||
        ta.code.localeCompare(tb.code)
      );
    });
  const rows: ReportRow[] = done.map(({ i, res }) => {
    const t = tests.get(i.testId)!;
    return {
      department: t.department,
      name: t.name,
      method: t.method,
      display: displayValue(res, t.decimals),
      flag: res.flag,
      unit: res.unit,
      reference: referenceText(num(res.refLow), num(res.refHigh), res.refText),
      nabl: t.nablScope,
      comment: res.comment,
      amended: !!res.amendReason,
    };
  });
  const times = (pick: (i: (typeof done)[number]['i']) => Date | null) =>
    done.map((x) => pick(x.i)).filter((d): d is Date => !!d);
  const collected = times((i) => i.collectedAt);
  const received = times((i) => i.receivedAt);
  return {
    resultIds: done.map((x) => x.res.id),
    patient,
    print: {
      hospital: {
        name: hospital.name,
        address: hospital.address ?? null,
        phone: hospital.phone ?? null,
        registrationNo: hospital.registrationNo ?? null,
      },
      reportNo: r.reportNo,
      version: r.version,
      amended: !!r.amendReason,
      amendReason: r.amendReason,
      orderNo: order.orderNo,
      patient: {
        fullName: patient?.fullName ?? 'Unknown',
        uhid: patient?.uhid ?? '',
        ageYears: patient?.ageYears ?? null,
        gender: patient?.gender ?? 'UNKNOWN',
      },
      location,
      doctor: doctor?.name ?? order.referredBy,
      collectedAt: collected.length ? new Date(Math.min(...collected.map((d) => d.getTime()))) : null,
      receivedAt: received.length ? new Date(Math.max(...received.map((d) => d.getTime()))) : null,
      reportedAt: at,
      signedBy: names.get(signerId) ?? 'Pathologist',
      rows,
    },
  };
}

/** The stored PDF of a report version (byte for byte what was signed). */
export async function reportPdf(id: string) {
  const r = await prisma.labReport.findUnique({ where: { id } });
  if (!r) throw notFound('LAB_REPORT_NOT_FOUND', 'Report not found.');
  const file = await storage.get(r.fileKey);
  if (!file) throw notFound('LAB_REPORT_FILE_MISSING', 'The report file is missing from storage.');
  return { name: `${r.reportNo}-v${r.version}`, pdf: file.data };
}

// ================================================================================================================
// Worklists and views
// ================================================================================================================

const departmentTests = async (department: string) =>
  (
    await prisma.labTest.findMany({
      where: { department: department as TestRow['department'] },
      select: { id: true },
    })
  ).map((t) => t.id);

/** The bench worklist (spec W4): received tests to enter, or entered tests to verify; STAT first, then oldest. */
export async function worklist(q: In<typeof S.WorklistQuery>) {
  const items = await prisma.labOrderItem.findMany({
    where: {
      status: q.status === 'TO_ENTER' ? 'RECEIVED' : 'RESULTED',
      ...(q.department ? { testId: { in: await departmentTests(q.department) } } : {}),
      ...(q.priority ? { order: { priority: q.priority } } : {}),
      ...(q.status === 'TO_ENTER' ? {} : { results: { some: { status: 'ENTERED' } } }),
    },
    include: {
      order: true,
      sample: { select: { sampleNo: true } },
      results: { orderBy: { version: 'desc' }, include: resultInclude },
    },
    orderBy: { receivedAt: 'asc' },
    take: q.limit,
  });
  const rows = items;
  const [tests, patients, names] = await Promise.all([
    testsById(rows.map((i) => i.testId)),
    patientBriefs(rows.map((i) => i.order.patientId)),
    userNames(
      rows.flatMap((i) =>
        i.results.flatMap((r) => [r.enteredById, r.verifiedById]).filter((v): v is string => !!v),
      ),
    ),
  ]);
  const previous = await Promise.all(
    rows.map((i) => previousResult(prisma, i.order.patientId, i.testId, i.id)),
  );
  const locked = await lockedPairs(
    prisma,
    rows.flatMap((i) => {
      const r = currentResult(i.results);
      return r ? [{ analyzerId: r.analyzerId, testId: i.testId }] : [];
    }),
  );
  const rank = { STAT: 0, URGENT: 1, ROUTINE: 2 } as const;
  return rows
    .map((i, n) => {
      const t = tests.get(i.testId)!;
      const p = patients.get(i.order.patientId);
      const prev = previous[n];
      const r = currentResult(i.results);
      return {
        orderId: i.orderId,
        orderNo: i.order.orderNo,
        priority: i.order.priority,
        patient: p
          ? { id: p.id, uhid: p.uhid, fullName: p.fullName, gender: p.gender, ageYears: p.ageYears }
          : { id: i.order.patientId, uhid: '', fullName: 'Unknown', gender: 'UNKNOWN', ageYears: null },
        sampleNo: i.sample?.sampleNo ?? null,
        item: toItem(
          i,
          {
            tests,
            samples: new Map(i.sampleId && i.sample ? [[i.sampleId, i.sample.sampleNo]] : []),
            names,
            priority: i.order.priority,
          },
          false,
        ),
        previous: prev
          ? { display: displayValue(prev, t.decimals), flag: prev.flag, at: prev.enteredAt.toISOString() }
          : null,
        qcLocked: !!r && locked.has(`${r.analyzerId}|${i.testId}`),
      };
    })
    .sort((a, b) => rank[a.priority] - rank[b.priority]);
}

/** Verified results waiting for the pathologist, grouped by order: critical first, then abnormal, then oldest. */
export async function authoriseQueue(department: string | undefined, viewer: Viewer) {
  const orders = await prisma.labOrder.findMany({
    where: {
      items: {
        some: {
          status: 'VERIFIED',
          ...(department ? { testId: { in: await departmentTests(department) } } : {}),
        },
      },
    },
    include: orderInclude,
    orderBy: { createdAt: 'asc' },
    take: 200,
  });
  const views = await Promise.all(orders.map((o) => getOrder(o.id, viewer)));
  return views
    .map((o) => {
      const items = o.items.filter(
        (i) => i.status === 'VERIFIED' && (!department || i.test.department === department),
      );
      return {
        orderId: o.id,
        orderNo: o.orderNo,
        priority: o.priority,
        patient: o.patient,
        critical: items.some((i) => i.result?.critical),
        abnormal: items.some((i) => i.result && i.result.flag !== 'N'),
        items,
      };
    })
    .sort((a, b) => Number(b.critical) - Number(a.critical) || Number(b.abnormal) - Number(a.abnormal));
}

/** A patient's authorised results over time (spec W6 cumulative view), oldest first, per test. */
export async function cumulative(patientId: string, codes: readonly string[]) {
  const tests = codes.length ? await prisma.labTest.findMany({ where: { code: { in: [...codes] } } }) : null;
  const rows = await prisma.labResult.findMany({
    where: {
      patientId,
      status: 'AUTHORISED',
      ...(tests ? { testId: { in: tests.map((t) => t.id) } } : {}),
    },
    include: { item: { include: { order: { select: { orderNo: true } } } } },
    orderBy: { enteredAt: 'asc' },
    take: 2000,
  });
  const byId = await testsById(rows.map((r) => r.testId));
  const out = new Map<string, { code: string; name: string; unit: string | null; points: unknown[] }>();
  for (const r of rows) {
    const t = byId.get(r.testId)!;
    if (t.privacyTier >= 3) continue; // tier 3 is never in the cumulative view
    const series = out.get(t.code) ?? { code: t.code, name: t.name, unit: t.unit, points: [] };
    series.points.push({
      at: (r.item.collectedAt ?? r.enteredAt).toISOString(),
      value: num(r.valueNum),
      display: displayValue(r, t.decimals),
      flag: r.flag,
      orderNo: r.item.order.orderNo,
    });
    out.set(t.code, series);
  }
  return { tests: [...out.values()] };
}

// ================================================================================================================
// Critical values
// ================================================================================================================

type CallRow = Prisma.LabCriticalCallGetPayload<object>;
async function toCalls(rows: CallRow[]) {
  const names = await userNames(rows.map((r) => r.informedById));
  return rows.map((c) => ({
    id: c.id,
    resultId: c.resultId,
    detectedAt: c.detectedAt.toISOString(),
    informedTo: c.informedTo,
    role: c.role,
    phone: c.phone,
    informedAt: c.informedAt.toISOString(),
    minutes: minutesBetween(c.detectedAt, c.informedAt) ?? 0,
    readBack: c.readBack,
    note: c.note,
    informedBy: { id: c.informedById, name: names.get(c.informedById) ?? 'Unknown' },
  }));
}

/** Records the call about a critical result (spec F11, BR-08): who was told, when, with read-back. */
export async function logCriticalCall(input: In<typeof S.CreateCriticalCall>, meta: Meta) {
  const informedAt = input.informedAt ? new Date(input.informedAt) : new Date();
  if (informedAt.getTime() > Date.now() + 60_000) {
    throw unprocessable('FUTURE_TIME', 'The call time cannot be in the future.', [
      { path: 'body.informedAt', message: 'In the future' },
    ]);
  }
  const row = await prisma.$transaction(async (tx) => {
    const r = await tx.labResult.findUnique({ where: { id: input.resultId } });
    if (!r) throw notFound('LAB_RESULT_NOT_FOUND', 'Result not found.');
    if (!r.critical || r.status === 'SUPERSEDED') {
      throw conflict('NOT_CRITICAL', 'This result is not a current critical value.');
    }
    if (informedAt < r.enteredAt) {
      throw unprocessable('CALL_BEFORE_RESULT', 'The call cannot be before the result was entered.', [
        { path: 'body.informedAt', message: 'Before the result' },
      ]);
    }
    const c = await tx.labCriticalCall.create({
      data: {
        resultId: r.id,
        detectedAt: r.enteredAt,
        informedTo: input.informedTo,
        role: input.role,
        phone: input.phone,
        informedAt,
        readBack: input.readBack,
        note: input.note,
        informedById: meta.actorId,
      },
    });
    await audit(tx, { ...meta, action: 'create', entity: 'lab_critical_call', entityId: c.id, after: c });
    return c;
  });
  return (await toCalls([row]))[0]!;
}

export async function callsForResult(resultId: string) {
  if (!(await prisma.labResult.findUnique({ where: { id: resultId }, select: { id: true } }))) {
    throw notFound('LAB_RESULT_NOT_FOUND', 'Result not found.');
  }
  return toCalls(
    await prisma.labCriticalCall.findMany({ where: { resultId }, orderBy: { informedAt: 'asc' } }),
  );
}

/** Critical results nobody has been told about yet, oldest first; "escalate" past the escalation minutes. */
export async function pendingCritical() {
  const escalateAfter = await getAppSetting('lab.criticalEscalationMinutes');
  const rows = await prisma.labResult.findMany({
    where: { critical: true, status: { not: 'SUPERSEDED' }, criticalCalls: { none: {} } },
    include: { item: { include: { order: true } } },
    orderBy: { enteredAt: 'asc' },
    take: 200,
  });
  const [tests, patients, admissions, doctors] = await Promise.all([
    testsById(rows.map((r) => r.testId)),
    patientBriefs(rows.map((r) => r.patientId)),
    admissionBriefs(rows.flatMap((r) => (r.item.order.admissionId ? [r.item.order.admissionId] : []))),
    doctorBriefs(rows.flatMap((r) => (r.item.order.doctorId ? [r.item.order.doctorId] : []))),
  ]);
  const now = new Date();
  return rows.map((r) => {
    const t = tests.get(r.testId)!;
    const o = r.item.order;
    const p = patients.get(r.patientId);
    const a = o.admissionId ? admissions.get(o.admissionId) : undefined;
    const d = o.doctorId ? doctors.get(o.doctorId) : undefined;
    const minutes = minutesBetween(r.enteredAt, now) ?? 0;
    return {
      resultId: r.id,
      orderId: o.id,
      orderNo: o.orderNo,
      patient: p
        ? { id: p.id, uhid: p.uhid, fullName: p.fullName, gender: p.gender, ageYears: p.ageYears }
        : { id: r.patientId, uhid: '', fullName: 'Unknown', gender: 'UNKNOWN', ageYears: null },
      bed: a?.bedCode && a.ward ? { code: a.bedCode, wardName: a.ward.name } : null,
      doctor: d ? { id: d.id, name: d.name } : null,
      test: { code: t.code, name: t.name },
      display: displayValue(r, t.decimals),
      unit: r.unit,
      flag: r.flag,
      detectedAt: r.enteredAt.toISOString(),
      minutes,
      escalate: minutes >= escalateAfter,
    };
  });
}
