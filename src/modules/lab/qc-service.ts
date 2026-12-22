// Internal quality control (A16, spec M06 F9 / W8, BR-04 / BR-05): control materials (lot, level, target mean and
// SD per analyzer + test), control runs checked with the Westgard rules over the recent z-scores, and the QC lock.
//
//   a rejecting run (1-3s, 2-2s, R-4s, 4-1s, 10x) locks the analyzer + test: its results cannot be verified or
//   authorised (423 QC_LOCKED) ─> corrective action recorded ─> the next passing run (pass or 1-2s warning) unlocks.
//   Runs before the lock no longer count after it (the Westgard history starts again after the failed run).
import type { z } from 'zod';
import type { Prisma } from '../../generated/prisma/client.js';
import { audit } from '../../lib/audit.js';
import { conflict, notFound, unprocessable } from '../../lib/errors.js';
import { prisma } from '../../lib/prisma.js';
import { dateIST, dbDateToString, stringToDbDate } from '../../lib/time.js';
import { userNames } from '../users/service.js';
import { isQcReject, westgard, zScore } from './rules.js';
import type * as S from './schemas.js';
import type { Meta } from './service.js';

type In<T extends z.ZodType> = z.output<T>;
/** How many recent runs of the analyzer + test the Westgard rules look at (10x needs ten). */
const HISTORY = 10;

type MaterialRow = Prisma.LabQcMaterialGetPayload<object>;

async function toMaterials(rows: MaterialRow[]) {
  const [analyzers, tests] = await Promise.all([
    prisma.labAnalyzer.findMany({
      where: { id: { in: rows.map((r) => r.analyzerId) } },
      select: { id: true, code: true, name: true },
    }),
    prisma.labTest.findMany({
      where: { id: { in: rows.map((r) => r.testId) } },
      select: { id: true, code: true, name: true, unit: true },
    }),
  ]);
  return rows.map((m) => ({
    id: m.id,
    analyzer: analyzers.find((a) => a.id === m.analyzerId)!,
    test: tests.find((t) => t.id === m.testId)!,
    lot: m.lot,
    level: m.level,
    expiry: m.expiry ? dbDateToString(m.expiry) : null,
    mean: Number(m.mean),
    sd: Number(m.sd),
    isActive: m.isActive,
  }));
}

async function materialById(id: string) {
  const m = await prisma.labQcMaterial.findUnique({ where: { id } });
  if (!m) throw notFound('QC_MATERIAL_NOT_FOUND', 'Control material not found.');
  return m;
}

export async function listMaterials(q: In<typeof S.QcMaterialQuery>) {
  const rows = await prisma.labQcMaterial.findMany({
    where: {
      ...(q.analyzerId ? { analyzerId: q.analyzerId } : {}),
      ...(q.testId ? { testId: q.testId } : {}),
      ...(q.includeInactive ? {} : { isActive: true }),
    },
    orderBy: [{ analyzerId: 'asc' }, { testId: 'asc' }, { level: 'asc' }],
  });
  return toMaterials(rows);
}

export async function createMaterial(input: In<typeof S.CreateQcMaterial>, meta: Meta) {
  const [analyzer, test] = await Promise.all([
    prisma.labAnalyzer.findUnique({ where: { id: input.analyzerId } }),
    prisma.labTest.findUnique({ where: { id: input.testId } }),
  ]);
  if (!analyzer?.isActive) {
    throw unprocessable('ANALYZER_INVALID', 'Choose an active analyzer.', [
      { path: 'body.analyzerId', message: 'Not active' },
    ]);
  }
  if (!test?.isActive || test.resultType !== 'NUMERIC') {
    throw unprocessable('LAB_TEST_INVALID', 'QC is for active numeric tests.', [
      { path: 'body.testId', message: 'Not an active numeric test' },
    ]);
  }
  const m = await prisma.$transaction(async (tx) => {
    const row = await tx.labQcMaterial.create({
      data: { ...input, expiry: input.expiry ? stringToDbDate(input.expiry) : null },
    });
    await audit(tx, { ...meta, action: 'create', entity: 'lab_qc_material', entityId: row.id, after: input });
    return row;
  });
  return (await toMaterials([m]))[0]!;
}

export async function updateMaterial(id: string, input: In<typeof S.UpdateQcMaterial>, meta: Meta) {
  const before = await materialById(id);
  const m = await prisma.$transaction(async (tx) => {
    const row = await tx.labQcMaterial.update({ where: { id }, data: input });
    await audit(tx, {
      ...meta,
      action: 'update',
      entity: 'lab_qc_material',
      entityId: id,
      before,
      after: input,
    });
    return row;
  });
  return (await toMaterials([m]))[0]!;
}

type RunRow = Prisma.LabQcRunGetPayload<object>;
async function toRuns(rows: RunRow[]) {
  const names = await userNames(rows.map((r) => r.byId));
  return rows.map((r) => ({
    id: r.id,
    materialId: r.materialId,
    value: Number(r.value),
    z: Number(r.z),
    outcome: r.outcome,
    runAt: r.runAt.toISOString(),
    by: { id: r.byId, name: names.get(r.byId) ?? 'Unknown' },
  }));
}

/**
 * Records a control value (spec F9): z-score against the material's mean / SD, Westgard over the analyzer + test's
 * recent runs (all levels, since the last lock). A reject locks; a passing run after a corrective action unlocks.
 */
export async function recordRun(input: In<typeof S.CreateQcRun>, meta: Meta) {
  const m = await materialById(input.materialId);
  if (!m.isActive) throw conflict('QC_MATERIAL_INACTIVE', 'This control material is retired.');
  if (m.expiry && dbDateToString(m.expiry) < dateIST()) {
    throw unprocessable('QC_MATERIAL_EXPIRED', `Lot ${m.lot} expired on ${dbDateToString(m.expiry)}.`, [
      { path: 'body.materialId', message: 'Expired' },
    ]);
  }
  const z = zScore(input.value, Number(m.mean), Number(m.sd));
  const result = await prisma.$transaction(async (tx) => {
    // one run at a time per analyzer + test: the open lock (if any) and the history must not change under us
    await tx.$queryRaw`SELECT id FROM lab_analyzers WHERE id = ${m.analyzerId}::uuid FOR UPDATE`;
    const lastLock = await tx.labQcLock.findFirst({
      where: { analyzerId: m.analyzerId, testId: m.testId },
      orderBy: { lockedAt: 'desc' },
    });
    const since = lastLock ? await tx.labQcRun.findUnique({ where: { id: lastLock.runId } }) : null;
    const history = await tx.labQcRun.findMany({
      where: { analyzerId: m.analyzerId, testId: m.testId, ...(since ? { runAt: { gt: since.runAt } } : {}) },
      orderBy: { runAt: 'desc' },
      take: HISTORY - 1,
    });
    const outcome = westgard([...history.reverse().map((r) => Number(r.z)), z]);
    const run = await tx.labQcRun.create({
      data: {
        materialId: m.id,
        analyzerId: m.analyzerId,
        testId: m.testId,
        value: input.value,
        z,
        outcome,
        byId: meta.actorId,
      },
    });
    const open = lastLock && !lastLock.unlockedAt ? lastLock : null;
    let locked = !!open;
    let unlocked = false;
    if (isQcReject(outcome) && !open) {
      await tx.labQcLock.create({
        data: { analyzerId: m.analyzerId, testId: m.testId, runId: run.id, lockedAt: run.runAt },
      });
      locked = true;
    } else if (!isQcReject(outcome) && open?.action) {
      await tx.labQcLock.update({
        where: { id: open.id },
        data: { unlockedAt: run.runAt, unlockRunId: run.id },
      });
      locked = false;
      unlocked = true;
    }
    await audit(tx, {
      ...meta,
      action: 'create',
      entity: 'lab_qc_run',
      entityId: run.id,
      after: { materialId: m.id, value: input.value, z, outcome, locked, unlocked },
    });
    return { run, locked, unlocked };
  });
  return { run: (await toRuns([result.run]))[0]!, locked: result.locked, unlocked: result.unlocked };
}

/** Levey-Jennings data of a control material between two dates (IST days; default the last 30 days). */
export async function chart(q: In<typeof S.QcRunQuery>) {
  const m = await materialById(q.materialId);
  const to = q.to ?? dateIST();
  const from = q.from ?? dbDateToString(new Date(stringToDbDate(to).getTime() - 29 * 86_400_000));
  const runs = await prisma.labQcRun.findMany({
    where: {
      materialId: m.id,
      runAt: {
        gte: new Date(`${from}T00:00:00+05:30`),
        lt: new Date(new Date(`${to}T00:00:00+05:30`).getTime() + 86_400_000),
      },
    },
    orderBy: { runAt: 'asc' },
    take: 1000,
  });
  return { material: (await toMaterials([m]))[0]!, runs: await toRuns(runs) };
}

type LockRow = Prisma.LabQcLockGetPayload<object>;
async function toLocks(rows: LockRow[]) {
  const [analyzers, tests, runs, names] = await Promise.all([
    prisma.labAnalyzer.findMany({
      where: { id: { in: rows.map((r) => r.analyzerId) } },
      select: { id: true, code: true, name: true },
    }),
    prisma.labTest.findMany({
      where: { id: { in: rows.map((r) => r.testId) } },
      select: { id: true, code: true, name: true },
    }),
    prisma.labQcRun.findMany({
      where: { id: { in: rows.map((r) => r.runId) } },
      select: { id: true, outcome: true },
    }),
    userNames(rows.flatMap((r) => (r.actionById ? [r.actionById] : []))),
  ]);
  return rows.map((l) => ({
    id: l.id,
    analyzer: analyzers.find((a) => a.id === l.analyzerId)!,
    test: tests.find((t) => t.id === l.testId)!,
    outcome: runs.find((r) => r.id === l.runId)!.outcome,
    lockedAt: l.lockedAt.toISOString(),
    action: l.action,
    actionBy: l.actionById ? { id: l.actionById, name: names.get(l.actionById) ?? 'Unknown' } : null,
    unlockedAt: l.unlockedAt ? l.unlockedAt.toISOString() : null,
  }));
}

export async function listLocks(open: boolean) {
  return toLocks(
    await prisma.labQcLock.findMany({
      where: open ? { unlockedAt: null } : {},
      orderBy: { lockedAt: 'desc' },
      take: 200,
    }),
  );
}

/** Records the corrective action of an open lock (recalibration, new reagent…); a passing run then unlocks. */
export async function correctiveAction(id: string, action: string, meta: Meta) {
  const row = await prisma.$transaction(async (tx) => {
    const lock = await tx.labQcLock.findUnique({ where: { id } });
    if (!lock) throw notFound('QC_LOCK_NOT_FOUND', 'QC lock not found.');
    if (lock.unlockedAt) throw conflict('QC_LOCK_CLOSED', 'This lock is already released.');
    const after = await tx.labQcLock.update({ where: { id }, data: { action, actionById: meta.actorId } });
    await audit(tx, {
      ...meta,
      action: 'corrective_action',
      entity: 'lab_qc_lock',
      entityId: id,
      before: { action: lock.action },
      after: { action },
    });
    return after;
  });
  return (await toLocks([row]))[0]!;
}
