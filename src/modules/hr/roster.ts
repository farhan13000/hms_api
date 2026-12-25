// HR core (A23, spec M10 roster + attendance): the shift master, minimum staff per shift, the roster grid (drafts,
// rule check, publish with an override reason, BR-06 / BR-07), shift swaps (same category and grade, TC-08),
// punches from devices / CSV (never deleted, BR-08), day-by-day attendance and regularisation.
import { audit } from '../../lib/audit.js';
import { conflict, forbidden, notFound, unprocessable } from '../../lib/errors.js';
import { prisma, type Tx } from '../../lib/prisma.js';
import { addDays, hhmmToMinute, istInstant, minuteToHHMM } from '../../lib/time.js';
import { getAppSetting } from '../settings/service.js';
import { userNames } from '../users/service.js';
import {
  approvedLeave,
  brief,
  day,
  dbDay,
  employeeNotFound,
  iso,
  isoOrNull,
  isUnique,
  isWorking,
  person,
  today,
  TX,
  type In,
  type Meta,
} from './common.js';
import {
  checkRoster,
  dayAttendance,
  datesIn,
  parsePunchCsv,
  shiftSpan,
  type RosterEntryLike,
  type ShiftDef,
  type Violation,
} from './rules.js';
import type * as S from './schemas.js';

// ---- shifts ----------------------------------------------------------------------------------------------------------

type ShiftRow = Awaited<ReturnType<typeof prisma.hrShift.findFirstOrThrow>>;
const shiftView = (s: ShiftRow) => ({
  id: s.id,
  code: s.code,
  name: s.name,
  start: minuteToHHMM(s.startMinute),
  end: minuteToHHMM(s.endMinute),
  hours: s.isOff ? 0 : shiftSpan('2000-01-01', s).minutes / 60,
  isNight: s.isNight,
  isOff: s.isOff,
  isActive: s.isActive,
});

export async function listShifts() {
  const rows = await prisma.hrShift.findMany({ orderBy: [{ isOff: 'asc' }, { startMinute: 'asc' }] });
  return rows.map(shiftView);
}

async function shiftMap(db: Tx = prisma) {
  const rows = await db.hrShift.findMany();
  return new Map<string, ShiftRow & ShiftDef>(rows.map((s) => [s.code, s]));
}

export async function createShift(input: In<typeof S.CreateShift>, meta: Meta) {
  const startMinute = hhmmToMinute(input.start);
  const endMinute = hhmmToMinute(input.end);
  if (startMinute === endMinute) {
    throw unprocessable('VALIDATION_FAILED', 'A shift cannot start and end at the same time.', [
      { path: 'body.end', message: 'Same as the start' },
    ]);
  }
  try {
    return await prisma.$transaction(async (tx) => {
      const s = await tx.hrShift.create({
        data: { code: input.code, name: input.name, startMinute, endMinute, isNight: input.isNight },
      });
      await audit(tx, { ...meta, action: 'create', entity: 'hr_shift', entityId: s.id, after: shiftView(s) });
      return shiftView(s);
    });
  } catch (err) {
    if (isUnique(err)) throw conflict('SHIFT_EXISTS', `Shift ${input.code} already exists.`);
    throw err;
  }
}

export async function updateShift(id: string, input: In<typeof S.UpdateShift>, meta: Meta) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.hrShift.findUnique({ where: { id } });
    if (!before) throw notFound('SHIFT_NOT_FOUND', 'Shift not found.');
    if (before.isOff && (input.start || input.end || input.isNight !== undefined)) {
      throw conflict('SHIFT_IS_OFF', 'The weekly off has no times.');
    }
    const startMinute = input.start ? hhmmToMinute(input.start) : before.startMinute;
    const endMinute = input.end ? hhmmToMinute(input.end) : before.endMinute;
    if (!before.isOff && startMinute === endMinute) {
      throw unprocessable('VALIDATION_FAILED', 'A shift cannot start and end at the same time.', [
        { path: 'body.end', message: 'Same as the start' },
      ]);
    }
    const after = await tx.hrShift.update({
      where: { id },
      data: { name: input.name, startMinute, endMinute, isNight: input.isNight, isActive: input.isActive },
    });
    await audit(tx, {
      ...meta,
      action: 'update',
      entity: 'hr_shift',
      entityId: id,
      before: shiftView(before),
      after: shiftView(after),
    });
    return shiftView(after);
  });
}

// ---- requirements ------------------------------------------------------------------------------------------------------

export async function getRequirements(departmentId: string) {
  const rows = await prisma.hrRosterRequirement.findMany({
    where: { departmentId },
    orderBy: [{ shiftCode: 'asc' }, { category: 'asc' }],
  });
  return {
    departmentId,
    items: rows.map((r) => ({ shiftCode: r.shiftCode, category: r.category, minStaff: r.minStaff })),
  };
}

export async function setRequirements(input: In<typeof S.Requirements>, meta: Meta) {
  const shifts = await shiftMap();
  input.items.forEach((it, i) => {
    const s = shifts.get(it.shiftCode);
    if (!s || s.isOff) {
      throw unprocessable('SHIFT_NOT_FOUND', `No working shift ${it.shiftCode}.`, [
        { path: `body.items.${i}.shiftCode`, message: 'Not found' },
      ]);
    }
  });
  const keys = input.items.map((it) => `${it.shiftCode}/${it.category ?? ''}`);
  if (new Set(keys).size !== keys.length) {
    throw unprocessable('VALIDATION_FAILED', 'Each shift and category once.', [
      { path: 'body.items', message: 'Duplicate line' },
    ]);
  }
  await prisma.$transaction(async (tx) => {
    const before = await getRequirements(input.departmentId);
    await tx.hrRosterRequirement.deleteMany({ where: { departmentId: input.departmentId } });
    await tx.hrRosterRequirement.createMany({
      data: input.items.map((it) => ({ departmentId: input.departmentId, ...it })),
    });
    await audit(tx, {
      ...meta,
      action: 'roster.requirements',
      entity: 'masters_department',
      entityId: input.departmentId,
      before: before.items,
      after: input.items,
    });
  });
  return getRequirements(input.departmentId);
}

// ---- roster ------------------------------------------------------------------------------------------------------------

/** Rule check for some people over [from, to]: their shifts in every department, a week either side for context. */
async function violationsFor(
  employeeIds: string[],
  from: string,
  to: string,
  departmentId: string | null,
  db: Tx = prisma,
  replace: (entries: RosterEntryLike[]) => RosterEntryLike[] = (x) => x,
) {
  const [shifts, rules, requirements, people, rows, leave] = await Promise.all([
    shiftMap(db),
    getAppSetting('hr.roster'),
    departmentId ? db.hrRosterRequirement.findMany({ where: { departmentId } }) : Promise.resolve([]),
    db.hrEmployee.findMany({ where: { id: { in: employeeIds } }, select: { id: true, category: true } }),
    db.hrRosterEntry.findMany({
      where: {
        employeeId: { in: employeeIds },
        date: { gte: dbDay(addDays(from, -7)), lte: dbDay(addDays(to, 7)) },
      },
    }),
    approvedLeave(employeeIds, addDays(from, -7), addDays(to, 7), db),
  ]);
  // coverage counts only this department's shifts; the person rules see every department
  const entries = replace(
    rows.map((r) => ({ employeeId: r.employeeId, date: day(r.date), shiftCode: r.shiftCode })),
  );
  const inDept = new Set(
    rows
      .filter((r) => !departmentId || r.departmentId === departmentId)
      .map((r) => `${r.employeeId}/${day(r.date)}`),
  );
  const personal = checkRoster({
    from,
    to,
    entries,
    shifts,
    rules,
    requirements: [],
    people: new Map(),
    onLeave: (e, d) => !!leave.get(e)?.get(d) && !leave.get(e)!.get(d)!.half,
  });
  const coverage = departmentId
    ? checkRoster({
        from,
        to,
        entries: entries.filter((e) => inDept.has(`${e.employeeId}/${e.date}`)),
        shifts,
        rules: {
          ...rules,
          minRestHours: 0,
          maxWeeklyHours: 10_000,
          maxConsecutiveNights: 10_000,
          weeklyOffRequired: false,
        },
        requirements: requirements.map((r) => ({
          shiftCode: r.shiftCode,
          category: r.category,
          minStaff: r.minStaff,
        })),
        people: new Map(people.map((p) => [p.id, { category: p.category }])),
        onLeave: (e, d) => !!leave.get(e)?.get(d) && !leave.get(e)!.get(d)!.half,
      }).filter((v) => v.rule === 'COVERAGE')
    : [];
  return [...personal.filter((v) => v.rule !== 'COVERAGE'), ...coverage].sort(
    (a, b) => a.date.localeCompare(b.date) || a.rule.localeCompare(b.rule),
  );
}

/** The roster grid of a department: its staff on the rolls plus anyone rostered there, day by day. */
export async function getRoster(q: { departmentId: string; from: string; to: string }) {
  const { departmentId, from, to } = q;
  const entries = await prisma.hrRosterEntry.findMany({
    where: { departmentId, date: { gte: dbDay(from), lte: dbDay(to) } },
  });
  const people = await prisma.hrEmployee.findMany({
    where: {
      OR: [
        { departmentId, status: { in: ['PROBATION', 'CONFIRMED', 'NOTICE'] } },
        { id: { in: [...new Set(entries.map((e) => e.employeeId))] } },
      ],
    },
    orderBy: [{ category: 'asc' }, { name: 'asc' }],
  });
  const ids = people.map((p) => p.id);
  const [leave, violations, last] = await Promise.all([
    approvedLeave(ids, from, to),
    violationsFor(ids, from, to, departmentId),
    prisma.hrRosterPublish.findFirst({ where: { departmentId }, orderBy: { at: 'desc' } }),
  ]);
  const names = await userNames(last ? [last.byId] : []);
  const dates = datesIn(from, to);
  const key = (e: string, d: string) => `${e}/${d}`;
  const byKey = new Map(entries.map((e) => [key(e.employeeId, day(e.date)), e]));
  return {
    departmentId,
    from,
    to,
    people: people.map((p) => ({
      id: p.id,
      empNo: p.empNo,
      name: p.name,
      category: p.category,
      grade: p.grade,
      days: dates.map((d) => {
        const e = byKey.get(key(p.id, d));
        return {
          date: d,
          entryId: e?.id ?? null,
          shiftCode: e?.shiftCode ?? null,
          published: e?.published ?? false,
          changeReason: e?.changeReason ?? null,
          leave: leave.get(p.id)?.get(d)?.code ?? null,
        };
      }),
    })),
    drafts: entries.filter((e) => !e.published).length,
    violations,
    lastPublish: last
      ? {
          at: iso(last.at),
          by: person(names, last.byId),
          overrideReason: last.overrideReason,
          violations: (last.violations as unknown[]).length,
        }
      : null,
  };
}

/**
 * Save shifts as drafts. A day already published needs a reason (it becomes a draft again until re-published).
 * The person must be on the rolls; a day rostered in another department is refused (ROSTERED_ELSEWHERE).
 */
export async function saveRoster(input: In<typeof S.SaveRoster>, meta: Meta) {
  const shifts = await shiftMap();
  input.entries.forEach((e, i) => {
    if (!shifts.get(e.shiftCode)?.isActive) {
      throw unprocessable('SHIFT_NOT_FOUND', `No active shift ${e.shiftCode}.`, [
        { path: `body.entries.${i}.shiftCode`, message: 'Not found' },
      ]);
    }
  });
  const keys = input.entries.map((e) => `${e.employeeId}/${e.date}`);
  if (new Set(keys).size !== keys.length) {
    throw unprocessable('VALIDATION_FAILED', 'One shift per person per day.', [
      { path: 'body.entries', message: 'Duplicate day' },
    ]);
  }
  const ids = [...new Set(input.entries.map((e) => e.employeeId))];
  await prisma.$transaction(async (tx) => {
    const people = await tx.hrEmployee.findMany({ where: { id: { in: ids } } });
    for (const id of ids) {
      const p = people.find((x) => x.id === id);
      if (!p) throw employeeNotFound();
      if (!isWorking(p.status))
        throw conflict('EMPLOYEE_NOT_ACTIVE', `${p.name} is ${p.status.toLowerCase()}.`);
    }
    const dates = input.entries.map((e) => dbDay(e.date));
    const existing = await tx.hrRosterEntry.findMany({
      where: { employeeId: { in: ids }, date: { in: dates } },
    });
    const changes: { employeeId: string; date: string; from: string | null; to: string }[] = [];
    for (const e of input.entries) {
      const cur = existing.find((x) => x.employeeId === e.employeeId && day(x.date) === e.date);
      if (cur && cur.departmentId !== input.departmentId) {
        const name = people.find((p) => p.id === e.employeeId)!.name;
        throw conflict('ROSTERED_ELSEWHERE', `${name} is rostered in another department on ${e.date}.`);
      }
      if (cur?.shiftCode === e.shiftCode) continue;
      if (cur?.published && !input.reason) {
        throw unprocessable('REASON_REQUIRED', `${e.date} is published; give a reason for the change.`, [
          { path: 'body.reason', message: 'Required to change a published day' },
        ]);
      }
      if (cur) {
        await tx.hrRosterEntry.update({
          where: { id: cur.id },
          data: {
            shiftCode: e.shiftCode,
            published: false,
            changeReason: cur.published ? input.reason! : cur.changeReason,
            updatedById: meta.actorId,
          },
        });
      } else {
        await tx.hrRosterEntry.create({
          data: {
            departmentId: input.departmentId,
            employeeId: e.employeeId,
            date: dbDay(e.date),
            shiftCode: e.shiftCode,
            updatedById: meta.actorId,
          },
        });
      }
      changes.push({ employeeId: e.employeeId, date: e.date, from: cur?.shiftCode ?? null, to: e.shiftCode });
    }
    if (changes.length) {
      await audit(tx, {
        ...meta,
        action: 'roster.save',
        entity: 'masters_department',
        entityId: input.departmentId,
        after: { changes, reason: input.reason ?? null },
      });
    }
  }, TX);
  const sorted = input.entries.map((e) => e.date).sort();
  return getRoster({ departmentId: input.departmentId, from: sorted[0]!, to: sorted[sorted.length - 1]! });
}

const ruleProblem = (violations: Violation[], names: Map<string, string>) =>
  unprocessable(
    'ROSTER_RULE',
    `${violations.length} roster rule(s) broken; fix them or publish with an override reason.`,
    violations.slice(0, 50).map((v) => ({
      path: `roster.${v.date}${v.employeeId ? `.${names.get(v.employeeId) ?? v.employeeId}` : ''}`,
      message: `${v.rule}: ${v.detail}`,
    })),
  );

/**
 * Publish a department's roster for [from, to]. With broken rules: refused (422 ROSTER_RULE, the violations in
 * errors[]) unless an override reason is given by someone with hr.roster.approve (Nursing Superintendent, BR-06).
 */
export async function publishRoster(
  input: In<typeof S.PublishRoster>,
  actor: { canOverride: boolean },
  meta: Meta,
) {
  const roster = await getRoster(input);
  const v = roster.violations;
  if (v.length && !input.overrideReason) {
    throw ruleProblem(v, new Map(roster.people.map((p) => [p.id, p.name])));
  }
  if (v.length && !actor.canOverride) {
    throw forbidden(
      'OVERRIDE_NOT_ALLOWED',
      'Only the nursing superintendent / management can override roster rules.',
    );
  }
  await prisma.$transaction(async (tx) => {
    const res = await tx.hrRosterEntry.updateMany({
      where: {
        departmentId: input.departmentId,
        date: { gte: dbDay(input.from), lte: dbDay(input.to) },
        published: false,
      },
      data: { published: true },
    });
    const pub = await tx.hrRosterPublish.create({
      data: {
        departmentId: input.departmentId,
        from: dbDay(input.from),
        to: dbDay(input.to),
        violations: v,
        overrideReason: v.length ? input.overrideReason! : null,
        byId: meta.actorId,
      },
    });
    await audit(tx, {
      ...meta,
      action: 'roster.publish',
      entity: 'masters_department',
      entityId: input.departmentId,
      after: {
        publishId: pub.id,
        from: input.from,
        to: input.to,
        entries: res.count,
        violations: v.length,
        overrideReason: pub.overrideReason,
      },
    });
  }, TX);
  return getRoster(input);
}

// ---- swaps ------------------------------------------------------------------------------------------------------------

type SwapRow = Awaited<ReturnType<typeof prisma.hrRosterSwap.findFirstOrThrow>>;

async function swapViews(rows: SwapRow[]) {
  const entryIds = rows.flatMap((r) => [r.entryAId, r.entryBId]);
  const entries = await prisma.hrRosterEntry.findMany({
    where: { id: { in: entryIds } },
    include: { employee: { select: { id: true, empNo: true, name: true } } },
  });
  const names = await userNames(
    rows.flatMap((r) => [r.requestedById, r.decidedById]).filter((x): x is string => !!x),
  );
  const side = (id: string) => {
    const e = entries.find((x) => x.id === id)!;
    return { entryId: e.id, employee: brief(e.employee), date: day(e.date), shiftCode: e.shiftCode };
  };
  return rows.map((r) => ({
    id: r.id,
    a: side(r.entryAId),
    b: side(r.entryBId),
    reason: r.reason,
    status: r.status,
    requestedBy: person(names, r.requestedById),
    decidedBy: person(names, r.decidedById),
    decidedAt: isoOrNull(r.decidedAt),
    decisionNote: r.decisionNote,
    createdAt: iso(r.createdAt),
  }));
}

export async function listSwaps(q: In<typeof S.StatusQuery>) {
  const where = q.status ? { status: q.status } : {};
  const [rows, total] = await Promise.all([
    prisma.hrRosterSwap.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (q.page - 1) * q.pageSize,
      take: q.pageSize,
    }),
    prisma.hrRosterSwap.count({ where }),
  ]);
  return { items: await swapViews(rows), total, page: q.page, pageSize: q.pageSize };
}

async function swapPair(db: Tx, aId: string, bId: string) {
  const rows = await db.hrRosterEntry.findMany({
    where: { id: { in: [aId, bId] } },
    include: { employee: true },
  });
  const a = rows.find((r) => r.id === aId);
  const b = rows.find((r) => r.id === bId);
  if (!a || !b) throw notFound('ROSTER_ENTRY_NOT_FOUND', 'Roster entry not found.');
  return { a, b };
}

/**
 * Ask to swap two rostered shifts. Same department, future days, two different people of the same category and
 * grade (a staff nurse cannot swap with a senior sister, TC-08). One of the two, or a roster manager, may ask.
 */
export async function requestSwap(
  input: In<typeof S.RequestSwap>,
  actor: { id: string; canManage: boolean },
  meta: Meta,
) {
  const { a, b } = await swapPair(prisma, input.entryAId, input.entryBId);
  if (a.employeeId === b.employeeId)
    throw unprocessable('VALIDATION_FAILED', 'Choose shifts of two different people.');
  if (a.departmentId !== b.departmentId)
    throw conflict('SWAP_DEPARTMENT', 'Both shifts must be in the same department.');
  if (day(a.date) < today() || day(b.date) < today())
    throw conflict('SWAP_PAST', 'Past shifts cannot be swapped.');
  if (a.employee.category !== b.employee.category || (a.employee.grade ?? '') !== (b.employee.grade ?? '')) {
    throw unprocessable(
      'SWAP_GRADE_MISMATCH',
      `${a.employee.name} (${a.employee.category} ${a.employee.grade ?? '-'}) and ${b.employee.name} (${b.employee.category} ${b.employee.grade ?? '-'}) are not the same category and grade.`,
    );
  }
  if (!actor.canManage && a.employee.userId !== actor.id && b.employee.userId !== actor.id) {
    throw forbidden('NOT_YOUR_SHIFT', 'You can only ask to swap your own shift.');
  }
  const open = await prisma.hrRosterSwap.findFirst({
    where: {
      status: 'PENDING',
      OR: [{ entryAId: { in: [a.id, b.id] } }, { entryBId: { in: [a.id, b.id] } }],
    },
  });
  if (open) throw conflict('SWAP_PENDING', 'One of these shifts already has a swap waiting for a decision.');
  const row = await prisma.$transaction(async (tx) => {
    const s = await tx.hrRosterSwap.create({
      data: { entryAId: a.id, entryBId: b.id, reason: input.reason, requestedById: actor.id },
    });
    await audit(tx, {
      ...meta,
      action: 'roster.swap.request',
      entity: 'hr_roster_swap',
      entityId: s.id,
      after: {
        a: [a.employee.empNo, day(a.date), a.shiftCode],
        b: [b.employee.empNo, day(b.date), b.shiftCode],
      },
    });
    return s;
  });
  return (await swapViews([row]))[0]!;
}

/**
 * Approve: on each of the two dates the two people exchange what they had (a missing day counts as OFF), so A works
 * B's shift and B works A's. The rules are checked again on the result; a broken rule refuses the swap.
 */
export async function decideSwap(id: string, input: In<typeof S.Decide>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const s = await tx.hrRosterSwap.findUnique({ where: { id } });
    if (!s) throw notFound('SWAP_NOT_FOUND', 'Swap request not found.');
    if (s.status !== 'PENDING') throw conflict('SWAP_NOT_PENDING', `This swap is ${s.status.toLowerCase()}.`);
    if (input.approve) {
      const { a, b } = await swapPair(tx, s.entryAId, s.entryBId);
      const dates = [...new Set([day(a.date), day(b.date)])];
      const people = [a.employeeId, b.employeeId];
      const current = await tx.hrRosterEntry.findMany({
        where: { employeeId: { in: people }, date: { in: dates.map(dbDay) } },
      });
      const codeOf = (emp: string, d: string) =>
        current.find((c) => c.employeeId === emp && day(c.date) === d)?.shiftCode ?? 'OFF';
      const next = dates.flatMap((d) => [
        { employeeId: a.employeeId, date: d, shiftCode: codeOf(b.employeeId, d) },
        { employeeId: b.employeeId, date: d, shiftCode: codeOf(a.employeeId, d) },
      ]);
      const sorted = [...dates].sort();
      const from = sorted[0]!;
      const to = sorted[sorted.length - 1]!;
      // only what the swap itself breaks counts: a rule broken before it is not the swap's fault
      const sig = (v: Violation) => `${v.rule}/${v.employeeId}/${v.date}`;
      const before = new Set((await violationsFor(people, from, to, null, tx)).map(sig));
      const after = await violationsFor(people, from, to, null, tx, (entries) => [
        ...entries.filter((e) => !next.some((n) => n.employeeId === e.employeeId && n.date === e.date)),
        ...next,
      ]);
      const violations = after.filter((v) => !before.has(sig(v)));
      if (violations.length) {
        throw ruleProblem(
          violations,
          new Map([
            [a.employeeId, a.employee.name],
            [b.employeeId, b.employee.name],
          ]),
        );
      }
      for (const n of next) {
        await tx.hrRosterEntry.upsert({
          where: { employeeId_date: { employeeId: n.employeeId, date: dbDay(n.date) } },
          create: {
            departmentId: a.departmentId,
            employeeId: n.employeeId,
            date: dbDay(n.date),
            shiftCode: n.shiftCode,
            published: true,
            changeReason: `Swap: ${s.reason}`,
            updatedById: meta.actorId,
          },
          update: { shiftCode: n.shiftCode, changeReason: `Swap: ${s.reason}`, updatedById: meta.actorId },
        });
      }
    }
    const status = input.approve ? 'APPROVED' : 'REJECTED';
    await tx.hrRosterSwap.update({
      where: { id },
      data: { status, decidedById: meta.actorId, decidedAt: new Date(), decisionNote: input.note ?? null },
    });
    await audit(tx, {
      ...meta,
      action: input.approve ? 'roster.swap.approve' : 'roster.swap.reject',
      entity: 'hr_roster_swap',
      entityId: id,
      before: { status: 'PENDING' },
      after: { status, note: input.note ?? null },
    });
  }, TX);
  return (await swapViews([await prisma.hrRosterSwap.findUniqueOrThrow({ where: { id } })]))[0]!;
}

/** Exit: shifts after the last working day are removed (punches never are). */
export async function clearRosterAfter(tx: Tx, employeeId: string, lastDay: string) {
  return tx.hrRosterEntry.deleteMany({ where: { employeeId, date: { gt: dbDay(lastDay) } } });
}

/** The next days of one person's roster (self-service). */
export async function rosterOf(employeeId: string, from: string, to: string) {
  const [rows, shifts] = await Promise.all([
    prisma.hrRosterEntry.findMany({
      where: { employeeId, published: true, date: { gte: dbDay(from), lte: dbDay(to) } },
      orderBy: { date: 'asc' },
    }),
    shiftMap(),
  ]);
  return rows.map((r) => {
    const s = shifts.get(r.shiftCode);
    return {
      date: day(r.date),
      shiftCode: r.shiftCode,
      start: s && !s.isOff ? minuteToHHMM(s.startMinute) : null,
      end: s && !s.isOff ? minuteToHHMM(s.endMinute) : null,
    };
  });
}

// ---- punches and attendance ----------------------------------------------------------------------------------------

/**
 * Add punches (device / API batch or CSV). The same person + instant is stored once, so re-sending a batch or
 * re-importing a file adds nothing twice. Punches are never edited or deleted (BR-08).
 */
export async function addPunches(
  list: { employeeId?: string; empNo?: string; at: string; deviceId?: string }[],
  source: 'DEVICE' | 'CSV' | 'MANUAL',
  meta: Meta,
  errors: string[] = [],
) {
  const ids = list.map((p) => p.employeeId).filter((x): x is string => !!x);
  const nos = list.map((p) => p.empNo).filter((x): x is string => !!x);
  const people = await prisma.hrEmployee.findMany({
    where: { OR: [{ id: { in: ids } }, { empNo: { in: nos } }] },
    select: { id: true, empNo: true },
  });
  const unknown = new Set<string>();
  const data: { employeeId: string; at: Date; source: string; deviceId: string | null; byId: string }[] = [];
  for (const p of list) {
    const e = people.find((x) => (p.employeeId ? x.id === p.employeeId : x.empNo === p.empNo));
    if (!e) {
      unknown.add(p.employeeId ?? p.empNo ?? '?');
      continue;
    }
    const at = new Date(p.at);
    if (Number.isNaN(at.getTime())) {
      errors.push(`${p.empNo ?? p.employeeId}: "${p.at}" is not a time.`);
      continue;
    }
    data.push({ employeeId: e.id, at, source, deviceId: p.deviceId ?? null, byId: meta.actorId });
  }
  const added = await prisma.$transaction(async (tx) => {
    const res = data.length ? await tx.hrPunch.createMany({ data, skipDuplicates: true }) : { count: 0 };
    await audit(tx, {
      ...meta,
      action: 'attendance.punches',
      entity: 'hr_punch',
      entityId: meta.actorId,
      after: { source, received: list.length, added: res.count, unknown: unknown.size },
    });
    return res.count;
  }, TX);
  return { added, duplicates: data.length - added, unknown: [...unknown], errors };
}

export async function importPunchCsv(text: string, meta: Meta) {
  const { rows, errors } = parsePunchCsv(text);
  if (!rows.length && !errors.length) throw unprocessable('FILE_EMPTY', 'The file has no punches.');
  return addPunches(
    rows.map((r) => ({ empNo: r.code, at: r.at })),
    'CSV',
    meta,
    errors,
  );
}

/**
 * Day-by-day attendance for some people over [from, to]: the roster shift (published or not), the punches inside
 * the shift window (4 h before the start to 6 h after the end; a day without a shift takes that IST day's punches),
 * approved leave and the day's regularisation state.
 */
export async function attendanceFor(employeeIds: string[], from: string, to: string) {
  const people = await prisma.hrEmployee.findMany({
    where: { id: { in: employeeIds } },
    orderBy: { name: 'asc' },
    select: { id: true, empNo: true, name: true },
  });
  const ids = people.map((p) => p.id);
  const [shifts, rules, roster, punches, leave, regs] = await Promise.all([
    shiftMap(),
    getAppSetting('hr.attendance'),
    prisma.hrRosterEntry.findMany({
      where: { employeeId: { in: ids }, date: { gte: dbDay(from), lte: dbDay(to) } },
    }),
    prisma.hrPunch.findMany({
      where: {
        employeeId: { in: ids },
        at: { gte: istInstant(addDays(from, -1), 0), lt: istInstant(addDays(to, 2), 0) },
      },
      orderBy: { at: 'asc' },
    }),
    approvedLeave(ids, from, to),
    prisma.hrRegularisation.findMany({
      where: {
        employeeId: { in: ids },
        date: { gte: dbDay(from), lte: dbDay(to) },
        status: { not: 'CANCELLED' },
      },
      orderBy: { createdAt: 'asc' },
    }),
  ]);
  return {
    from,
    to,
    people: people.map((p) => {
      const used = new Set<string>();
      const mine = punches.filter((x) => x.employeeId === p.id);
      const days = datesIn(from, to).map((d) => {
        const entry = roster.find((r) => r.employeeId === p.id && day(r.date) === d);
        const s = entry ? shifts.get(entry.shiftCode) : undefined;
        const working = s && !s.isOff ? s : null;
        const span = working
          ? (() => {
              const start = istInstant(d, working.startMinute).getTime();
              return { start, end: start + shiftSpan(d, working).minutes * 60_000 };
            })()
          : null;
        const lo = span ? span.start - 4 * 3_600_000 : istInstant(d, 0).getTime();
        const hi = span ? span.end + 6 * 3_600_000 : istInstant(addDays(d, 1), 0).getTime();
        const dayPunches = mine.filter((x) => !used.has(x.id) && x.at.getTime() >= lo && x.at.getTime() < hi);
        dayPunches.forEach((x) => used.add(x.id));
        const lv = leave.get(p.id)?.get(d);
        const r = dayAttendance({
          shift: span,
          punches: dayPunches.map((x) => x.at.getTime()),
          leave: lv ? (lv.half ? 'HALF' : 'FULL') : null,
          rules,
        });
        const reg = regs.filter((x) => x.employeeId === p.id && day(x.date) === d).pop();
        return {
          date: d,
          shiftCode: entry?.shiftCode ?? null,
          status: r.status,
          firstIn: r.firstIn === null ? null : new Date(r.firstIn).toISOString(),
          lastOut: r.lastOut === null ? null : new Date(r.lastOut).toISOString(),
          workedMinutes: r.workedMinutes,
          lateMinutes: r.lateMinutes,
          earlyMinutes: r.earlyMinutes,
          overtimeMinutes: r.overtimeMinutes,
          punches: dayPunches.map((x) => ({ at: iso(x.at), source: x.source })),
          regularisation: reg?.status ?? null,
          halfLeave: lv?.half ?? false,
        };
      });
      return {
        id: p.id,
        empNo: p.empNo,
        name: p.name,
        days: days.map(({ halfLeave: _h, ...rest }) => rest),
        totals: {
          present: days.reduce(
            (n, x) => n + (x.status === 'PRESENT' ? 1 : x.status === 'HALF_DAY' ? 0.5 : 0),
            0,
          ),
          absent: days.filter((x) => x.status === 'ABSENT').length,
          leave: days.reduce((n, x) => n + (x.status === 'LEAVE' ? 1 : x.halfLeave ? 0.5 : 0), 0),
          lateDays: days.filter((x) => x.lateMinutes > 0).length,
          overtimeMinutes: days.reduce((n, x) => n + x.overtimeMinutes, 0),
        },
      };
    }),
  };
}

export async function getAttendance(q: In<typeof S.AttendanceQuery>) {
  const ids = q.employeeId
    ? [q.employeeId]
    : (
        await prisma.hrEmployee.findMany({
          where: { departmentId: q.departmentId, status: { in: ['PROBATION', 'CONFIRMED', 'NOTICE'] } },
          select: { id: true },
        })
      ).map((e) => e.id);
  if (q.employeeId && !(await prisma.hrEmployee.findUnique({ where: { id: q.employeeId } }))) {
    throw employeeNotFound();
  }
  return attendanceFor(ids, q.from, q.to);
}

// ---- regularisation ---------------------------------------------------------------------------------------------------

const regInclude = { employee: { select: { id: true, empNo: true, name: true, userId: true } } } as const;
type RegRow = Awaited<ReturnType<typeof loadReg>>;
const loadReg = (db: Tx, id: string) =>
  db.hrRegularisation.findUniqueOrThrow({ where: { id }, include: regInclude });

async function regViews(rows: RegRow[]) {
  const names = await userNames(
    rows.flatMap((r) => [r.requestedById, r.decidedById]).filter((x): x is string => !!x),
  );
  return rows.map((r) => ({
    id: r.id,
    employee: brief(r.employee),
    date: day(r.date),
    inAt: isoOrNull(r.inAt),
    outAt: isoOrNull(r.outAt),
    reason: r.reason,
    status: r.status,
    requestedBy: person(names, r.requestedById),
    decidedBy: person(names, r.decidedById),
    decidedAt: isoOrNull(r.decidedAt),
    decisionNote: r.decisionNote,
    createdAt: iso(r.createdAt),
  }));
}

/** A missed punch / on-duty request for one past day; the times must fall on that day (or the night after it). */
export async function requestRegularisation(
  employeeId: string,
  input: In<typeof S.RequestRegularisation>,
  meta: Meta,
) {
  const e = await prisma.hrEmployee.findUnique({ where: { id: employeeId } });
  if (!e) throw employeeNotFound();
  if (!isWorking(e.status)) throw conflict('EMPLOYEE_NOT_ACTIVE', `${e.name} is ${e.status.toLowerCase()}.`);
  if (input.date > today()) {
    throw unprocessable('VALIDATION_FAILED', 'Only a past day or today can be regularised.', [
      { path: 'body.date', message: 'In the future' },
    ]);
  }
  const lo = istInstant(input.date, 0).getTime();
  const hi = istInstant(addDays(input.date, 2), 0).getTime();
  for (const [k, v] of [
    ['inAt', input.inAt],
    ['outAt', input.outAt],
  ] as const) {
    if (v && (Date.parse(v) < lo || Date.parse(v) >= hi)) {
      throw unprocessable('VALIDATION_FAILED', 'The time must be on that day (or the night after it).', [
        { path: `body.${k}`, message: 'Not on that day' },
      ]);
    }
  }
  const open = await prisma.hrRegularisation.findFirst({
    where: { employeeId, date: dbDay(input.date), status: 'PENDING' },
  });
  if (open) throw conflict('REGULARISATION_PENDING', 'A request for this day is already waiting.');
  const id = await prisma.$transaction(async (tx) => {
    const r = await tx.hrRegularisation.create({
      data: {
        employeeId,
        date: dbDay(input.date),
        inAt: input.inAt ? new Date(input.inAt) : null,
        outAt: input.outAt ? new Date(input.outAt) : null,
        reason: input.reason,
        requestedById: meta.actorId,
      },
    });
    await audit(tx, {
      ...meta,
      action: 'attendance.regularise.request',
      entity: 'hr_regularisation',
      entityId: r.id,
      after: { employee: e.empNo, date: input.date, inAt: input.inAt ?? null, outAt: input.outAt ?? null },
    });
    return r.id;
  });
  return (await regViews([await loadReg(prisma, id)]))[0]!;
}

/** Approve (the times become REGULARISATION punches next to the original ones) or reject; not your own. */
export async function decideRegularisation(id: string, input: In<typeof S.Decide>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const r = await tx.hrRegularisation.findUnique({ where: { id }, include: regInclude });
    if (!r) throw notFound('REGULARISATION_NOT_FOUND', 'Regularisation request not found.');
    if (r.status !== 'PENDING')
      throw conflict('REGULARISATION_NOT_PENDING', `This request is ${r.status.toLowerCase()}.`);
    if (r.employee.userId === meta.actorId || r.requestedById === meta.actorId) {
      throw conflict('SELF_APPROVAL', 'Someone else must decide your own request.');
    }
    if (input.approve) {
      const at = [r.inAt, r.outAt].filter((x): x is Date => !!x);
      await tx.hrPunch.createMany({
        data: at.map((t) => ({
          employeeId: r.employeeId,
          at: t,
          source: 'REGULARISATION',
          regularisationId: r.id,
          byId: meta.actorId,
        })),
        skipDuplicates: true,
      });
    }
    const status = input.approve ? 'APPROVED' : 'REJECTED';
    await tx.hrRegularisation.update({
      where: { id },
      data: { status, decidedById: meta.actorId, decidedAt: new Date(), decisionNote: input.note ?? null },
    });
    await audit(tx, {
      ...meta,
      action: input.approve ? 'attendance.regularise.approve' : 'attendance.regularise.reject',
      entity: 'hr_regularisation',
      entityId: id,
      before: { status: 'PENDING' },
      after: { status, note: input.note ?? null },
    });
  });
  return (await regViews([await loadReg(prisma, id)]))[0]!;
}

export async function listRegularisations(q: In<typeof S.StatusQuery>, employeeId?: string) {
  const where = { ...(q.status ? { status: q.status } : {}), ...(employeeId ? { employeeId } : {}) };
  const [rows, total] = await Promise.all([
    prisma.hrRegularisation.findMany({
      where,
      include: regInclude,
      orderBy: { createdAt: 'desc' },
      skip: (q.page - 1) * q.pageSize,
      take: q.pageSize,
    }),
    prisma.hrRegularisation.count({ where }),
  ]);
  return { items: await regViews(rows), total, page: q.page, pageSize: q.pageSize };
}
