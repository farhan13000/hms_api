// Laboratory masters (A16, spec M06 W9 / data model): tests with their reference ranges, panels and profiles,
// analyzers, and the orderable catalog with rate-list prices. Clinical values (intervals, critical limits) are the
// Lab Director's: the API stores and versions them (a range is retired, never edited), it does not invent them.
import type { z } from 'zod';
import type { Prisma } from '../../generated/prisma/client.js';
import { audit } from '../../lib/audit.js';
import { conflict, notFound, unprocessable } from '../../lib/errors.js';
import { prisma } from '../../lib/prisma.js';
import { dbDateToString, stringToDbDate } from '../../lib/time.js';
import { servicesForBilling } from '../masters/service.js';
import { formulaCodes } from './rules.js';
import type * as S from './schemas.js';

type Meta = { actorId: string; ip?: string | null; requestId?: string | null };
type In<T extends z.ZodType> = z.output<T>;
const num = (d: Prisma.Decimal | null | undefined) => (d == null ? null : Number(d));

const testInclude = {
  ranges: {
    orderBy: [{ isActive: 'desc' }, { sex: 'asc' }, { ageFromDays: 'asc' }, { effectiveFrom: 'desc' }],
  },
} satisfies Prisma.LabTestInclude;
type TestRow = Prisma.LabTestGetPayload<{ include: typeof testInclude }>;
type RangeRow = TestRow['ranges'][number];

export const toRange = (r: RangeRow) => ({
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
  effectiveFrom: dbDateToString(r.effectiveFrom),
  isActive: r.isActive,
});

async function serviceRefs(ids: readonly (string | null)[]) {
  const map = await servicesForBilling(ids.filter((v): v is string => !!v));
  return (id: string | null) => {
    const s = id ? map.get(id) : undefined;
    return s ? { id: s.id, code: s.code, name: s.name, rate: s.rate } : null;
  };
}

async function toTests(rows: TestRow[]) {
  const svc = await serviceRefs(rows.map((r) => r.serviceId));
  return rows.map((t) => ({
    id: t.id,
    code: t.code,
    name: t.name,
    loinc: t.loinc,
    department: t.department,
    sampleType: t.sampleType,
    container: t.container,
    minVolumeMl: num(t.minVolumeMl),
    method: t.method,
    unit: t.unit,
    resultType: t.resultType,
    options: t.options,
    formula: t.formula,
    decimals: t.decimals,
    amrLow: num(t.amrLow),
    amrHigh: num(t.amrHigh),
    tatStatMin: t.tatStatMin,
    tatRoutineMin: t.tatRoutineMin,
    delta:
      t.deltaKind && t.deltaValue != null && t.deltaHours != null
        ? { kind: t.deltaKind, value: Number(t.deltaValue), hours: t.deltaHours }
        : null,
    autoVerify: t.autoVerify,
    nablScope: t.nablScope,
    privacyTier: t.privacyTier,
    service: svc(t.serviceId),
    sortOrder: t.sortOrder,
    isActive: t.isActive,
    ranges: t.ranges.map(toRange),
  }));
}

async function testById(id: string) {
  const row = await prisma.labTest.findUnique({ where: { id }, include: testInclude });
  if (!row) throw notFound('LAB_TEST_NOT_FOUND', 'Lab test not found.');
  return (await toTests([row]))[0]!;
}

export async function listTests(q: In<typeof S.TestListQuery>) {
  const rows = await prisma.labTest.findMany({
    where: {
      ...(q.includeInactive ? {} : { isActive: true }),
      ...(q.department ? { department: q.department } : {}),
      ...(q.search
        ? {
            OR: [
              { code: { contains: q.search, mode: 'insensitive' } },
              { name: { contains: q.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    },
    include: testInclude,
    orderBy: [{ department: 'asc' }, { sortOrder: 'asc' }, { code: 'asc' }],
  });
  return toTests(rows);
}

/** Checks that a linked rate-list service exists and is active (422 SERVICE_INVALID). */
async function checkService(serviceId: string | null | undefined) {
  if (!serviceId) return;
  const s = (await servicesForBilling([serviceId])).get(serviceId);
  if (!s || !s.isActive) {
    throw unprocessable('SERVICE_INVALID', 'Choose an active rate-list service.', [
      { path: 'body.serviceId', message: 'Not an active service' },
    ]);
  }
}

/** A formula may only use active numeric tests (and not itself): 422 FORMULA_INVALID. */
async function checkFormula(code: string, formula: string | null | undefined) {
  if (!formula) return;
  const codes = formulaCodes(formula);
  const bad = (detail: string) =>
    unprocessable('FORMULA_INVALID', detail, [{ path: 'body.formula', message: detail }]);
  if (codes === null || !codes.length) throw bad('The formula cannot be read.');
  if (codes.includes(code)) throw bad('A formula cannot use its own test.');
  const found = await prisma.labTest.findMany({
    where: { code: { in: codes }, isActive: true, resultType: { in: ['NUMERIC', 'FORMULA'] } },
    select: { code: true },
  });
  const missing = codes.filter((c) => !found.some((f) => f.code === c));
  if (missing.length) throw bad(`Unknown or non-numeric tests in the formula: ${missing.join(', ')}.`);
}

function checkAmr(low: number | null | undefined, high: number | null | undefined) {
  if (low != null && high != null && low >= high) {
    throw unprocessable('AMR_INVALID', 'The measuring range low must be below its high.', [
      { path: 'body.amrHigh', message: 'Must be above the low' },
    ]);
  }
}

const rangeData = (r: In<typeof S.CreateRange>) => ({
  sex: r.sex,
  ageFromDays: r.ageFromDays ?? null,
  ageToDays: r.ageToDays ?? null,
  condition: r.condition?.toUpperCase() ?? null,
  low: r.low ?? null,
  high: r.high ?? null,
  criticalLow: r.criticalLow ?? null,
  criticalHigh: r.criticalHigh ?? null,
  text: r.text,
  ...(r.effectiveFrom ? { effectiveFrom: stringToDbDate(r.effectiveFrom) } : {}),
});

export async function createTest(input: In<typeof S.CreateTest>, meta: Meta) {
  if (await prisma.labTest.findUnique({ where: { code: input.code }, select: { id: true } })) {
    throw conflict('LAB_CODE_TAKEN', `A test with code ${input.code} exists.`);
  }
  await checkService(input.serviceId);
  await checkFormula(input.code, input.resultType === 'FORMULA' ? input.formula : null);
  checkAmr(input.amrLow, input.amrHigh);
  const { ranges, delta, ...fields } = input;
  const id = await prisma.$transaction(async (tx) => {
    const t = await tx.labTest.create({
      data: {
        ...fields,
        formula: input.resultType === 'FORMULA' ? input.formula : null,
        options: input.resultType === 'OPTION' ? input.options : [],
        minVolumeMl: input.minVolumeMl ?? null,
        amrLow: input.amrLow ?? null,
        amrHigh: input.amrHigh ?? null,
        serviceId: input.serviceId ?? null,
        deltaKind: delta?.kind ?? null,
        deltaValue: delta?.value ?? null,
        deltaHours: delta?.hours ?? null,
        ranges: { create: ranges.map(rangeData) },
      },
    });
    await audit(tx, { ...meta, action: 'create', entity: 'lab_test', entityId: t.id, after: input });
    return t.id;
  });
  return testById(id);
}

export async function updateTest(id: string, input: In<typeof S.UpdateTest>, meta: Meta) {
  const before = await prisma.labTest.findUnique({ where: { id } });
  if (!before) throw notFound('LAB_TEST_NOT_FOUND', 'Lab test not found.');
  if (input.serviceId !== undefined) await checkService(input.serviceId);
  const resultType = input.resultType ?? before.resultType;
  if (resultType === 'FORMULA') {
    const formula = input.formula !== undefined ? input.formula : before.formula;
    if (!formula) {
      throw unprocessable('FORMULA_INVALID', 'Write the formula.', [
        { path: 'body.formula', message: 'Required' },
      ]);
    }
    await checkFormula(before.code, formula);
  }
  const options = input.options ?? before.options;
  if (resultType === 'OPTION' && options.length < 2) {
    throw unprocessable('OPTIONS_REQUIRED', 'An option test needs at least 2 choices.', [
      { path: 'body.options', message: 'At least 2' },
    ]);
  }
  checkAmr(
    input.amrLow !== undefined ? input.amrLow : num(before.amrLow),
    input.amrHigh !== undefined ? input.amrHigh : num(before.amrHigh),
  );
  const { delta, ...fields } = input;
  await prisma.$transaction(async (tx) => {
    await tx.labTest.update({
      where: { id },
      data: {
        ...fields,
        ...(delta !== undefined
          ? {
              deltaKind: delta?.kind ?? null,
              deltaValue: delta?.value ?? null,
              deltaHours: delta?.hours ?? null,
            }
          : {}),
      },
    });
    await audit(tx, { ...meta, action: 'update', entity: 'lab_test', entityId: id, before, after: input });
  });
  return testById(id);
}

export async function addRange(testId: string, input: In<typeof S.CreateRange>, meta: Meta) {
  const test = await prisma.labTest.findUnique({ where: { id: testId }, select: { id: true } });
  if (!test) throw notFound('LAB_TEST_NOT_FOUND', 'Lab test not found.');
  await prisma.$transaction(async (tx) => {
    const r = await tx.labReferenceRange.create({ data: { testId, ...rangeData(input) } });
    await audit(tx, {
      ...meta,
      action: 'create',
      entity: 'lab_reference_range',
      entityId: r.id,
      after: input,
    });
  });
  return testById(testId);
}

/** A range is never edited (reports keep a snapshot anyway): it is retired and a new one added. */
export async function setRangeActive(id: string, input: In<typeof S.UpdateRange>, meta: Meta) {
  const before = await prisma.labReferenceRange.findUnique({ where: { id } });
  if (!before) throw notFound('LAB_RANGE_NOT_FOUND', 'Reference range not found.');
  await prisma.$transaction(async (tx) => {
    await tx.labReferenceRange.update({ where: { id }, data: { isActive: input.isActive } });
    await audit(tx, {
      ...meta,
      action: 'update',
      entity: 'lab_reference_range',
      entityId: id,
      before: { isActive: before.isActive },
      after: input,
    });
  });
  return testById(before.testId);
}

// ---- panels ------------------------------------------------------------------------------------------------------
const panelInclude = {
  tests: {
    orderBy: { sortOrder: 'asc' },
    include: { test: { select: { id: true, code: true, name: true } } },
  },
} satisfies Prisma.LabPanelInclude;
type PanelRow = Prisma.LabPanelGetPayload<{ include: typeof panelInclude }>;

async function toPanels(rows: PanelRow[]) {
  const svc = await serviceRefs(rows.map((r) => r.serviceId));
  return rows.map((p) => ({
    id: p.id,
    code: p.code,
    name: p.name,
    type: p.type,
    service: svc(p.serviceId),
    isActive: p.isActive,
    tests: p.tests.map((t) => t.test),
  }));
}

async function panelById(id: string) {
  const row = await prisma.labPanel.findUnique({ where: { id }, include: panelInclude });
  if (!row) throw notFound('LAB_PANEL_NOT_FOUND', 'Panel not found.');
  return (await toPanels([row]))[0]!;
}

export async function listPanels(includeInactive: boolean) {
  const rows = await prisma.labPanel.findMany({
    where: includeInactive ? {} : { isActive: true },
    include: panelInclude,
    orderBy: { code: 'asc' },
  });
  return toPanels(rows);
}

async function checkPanelTests(testIds: readonly string[]) {
  const unique = [...new Set(testIds)];
  const found = await prisma.labTest.count({ where: { id: { in: unique }, isActive: true } });
  if (found !== unique.length) {
    throw unprocessable('LAB_TEST_INVALID', 'Every test in a panel must be an active test.', [
      { path: 'body.testIds', message: 'Unknown or inactive test' },
    ]);
  }
  return unique;
}

export async function createPanel(input: In<typeof S.CreatePanel>, meta: Meta) {
  const taken =
    (await prisma.labPanel.findUnique({ where: { code: input.code }, select: { id: true } })) ??
    (await prisma.labTest.findUnique({ where: { code: input.code }, select: { id: true } }));
  if (taken) throw conflict('LAB_CODE_TAKEN', `Code ${input.code} is used by a test or panel.`);
  await checkService(input.serviceId);
  const testIds = await checkPanelTests(input.testIds);
  const id = await prisma.$transaction(async (tx) => {
    const p = await tx.labPanel.create({
      data: {
        code: input.code,
        name: input.name,
        type: input.type,
        serviceId: input.serviceId ?? null,
        tests: { create: testIds.map((testId, i) => ({ testId, sortOrder: i })) },
      },
    });
    await audit(tx, { ...meta, action: 'create', entity: 'lab_panel', entityId: p.id, after: input });
    return p.id;
  });
  return panelById(id);
}

export async function updatePanel(id: string, input: In<typeof S.UpdatePanel>, meta: Meta) {
  const before = await prisma.labPanel.findUnique({ where: { id }, include: { tests: true } });
  if (!before) throw notFound('LAB_PANEL_NOT_FOUND', 'Panel not found.');
  if (input.serviceId !== undefined) await checkService(input.serviceId);
  const testIds = input.testIds ? await checkPanelTests(input.testIds) : null;
  await prisma.$transaction(async (tx) => {
    await tx.labPanel.update({
      where: { id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.serviceId !== undefined ? { serviceId: input.serviceId } : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
      },
    });
    if (testIds) {
      await tx.labPanelTest.deleteMany({ where: { panelId: id } });
      await tx.labPanelTest.createMany({
        data: testIds.map((testId, i) => ({ panelId: id, testId, sortOrder: i })),
      });
    }
    await audit(tx, {
      ...meta,
      action: 'update',
      entity: 'lab_panel',
      entityId: id,
      before: { ...before, tests: before.tests.map((t) => t.testId) },
      after: input,
    });
  });
  return panelById(id);
}

// ---- analyzers ---------------------------------------------------------------------------------------------------
async function toAnalyzers(rows: Prisma.LabAnalyzerGetPayload<object>[]) {
  const locks = rows.length
    ? await prisma.labQcLock.findMany({
        where: { analyzerId: { in: rows.map((r) => r.id) }, unlockedAt: null },
        orderBy: { lockedAt: 'asc' },
      })
    : [];
  const tests = locks.length
    ? await prisma.labTest.findMany({
        where: { id: { in: locks.map((l) => l.testId) } },
        select: { id: true, code: true },
      })
    : [];
  const code = new Map(tests.map((t) => [t.id, t.code]));
  return rows.map((a) => ({
    id: a.id,
    code: a.code,
    name: a.name,
    department: a.department,
    status: a.status,
    isActive: a.isActive,
    qcLocks: locks
      .filter((l) => l.analyzerId === a.id)
      .map((l) => ({
        id: l.id,
        testId: l.testId,
        testCode: code.get(l.testId) ?? '',
        lockedAt: l.lockedAt.toISOString(),
      })),
  }));
}

export async function listAnalyzers() {
  return toAnalyzers(await prisma.labAnalyzer.findMany({ orderBy: [{ isActive: 'desc' }, { code: 'asc' }] }));
}

async function analyzerById(id: string) {
  const row = await prisma.labAnalyzer.findUnique({ where: { id } });
  if (!row) throw notFound('LAB_ANALYZER_NOT_FOUND', 'Analyzer not found.');
  return (await toAnalyzers([row]))[0]!;
}

export async function createAnalyzer(input: In<typeof S.CreateAnalyzer>, meta: Meta) {
  if (await prisma.labAnalyzer.findUnique({ where: { code: input.code }, select: { id: true } })) {
    throw conflict('LAB_CODE_TAKEN', `An analyzer with code ${input.code} exists.`);
  }
  const id = await prisma.$transaction(async (tx) => {
    const a = await tx.labAnalyzer.create({ data: input });
    await audit(tx, { ...meta, action: 'create', entity: 'lab_analyzer', entityId: a.id, after: input });
    return a.id;
  });
  return analyzerById(id);
}

export async function updateAnalyzer(id: string, input: In<typeof S.UpdateAnalyzer>, meta: Meta) {
  const before = await prisma.labAnalyzer.findUnique({ where: { id } });
  if (!before) throw notFound('LAB_ANALYZER_NOT_FOUND', 'Analyzer not found.');
  await prisma.$transaction(async (tx) => {
    await tx.labAnalyzer.update({ where: { id }, data: input });
    await audit(tx, {
      ...meta,
      action: 'update',
      entity: 'lab_analyzer',
      entityId: id,
      before,
      after: input,
    });
  });
  return analyzerById(id);
}

// ---- catalog (what can be ordered) -----------------------------------------------------------------------------
export async function catalog(search?: string) {
  const match = search
    ? {
        OR: [
          { code: { contains: search, mode: 'insensitive' as const } },
          { name: { contains: search, mode: 'insensitive' as const } },
        ],
      }
    : {};
  const [tests, panels] = await Promise.all([
    prisma.labTest.findMany({ where: { isActive: true, ...match }, orderBy: { code: 'asc' }, take: 200 }),
    prisma.labPanel.findMany({
      where: { isActive: true, ...match },
      include: { tests: { include: { test: { select: { department: true } } } } },
      orderBy: { code: 'asc' },
      take: 100,
    }),
  ]);
  const svc = await serviceRefs([...tests.map((t) => t.serviceId), ...panels.map((p) => p.serviceId)]);
  return [
    ...panels.map((p) => {
      const depts = new Set(p.tests.map((t) => t.test.department));
      return {
        kind: 'PANEL' as const,
        id: p.id,
        code: p.code,
        name: p.name,
        department: depts.size === 1 ? [...depts][0]! : null,
        rate: svc(p.serviceId)?.rate ?? null,
        tests: p.tests.length,
      };
    }),
    ...tests.map((t) => ({
      kind: 'TEST' as const,
      id: t.id,
      code: t.code,
      name: t.name,
      department: t.department,
      rate: svc(t.serviceId)?.rate ?? null,
      tests: 1,
    })),
  ];
}
