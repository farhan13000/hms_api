// HR core (A23, spec M10): the employee master and joining (makes / links the sign-in, BR-01 / BR-05), employment
// events, suspension, documents, credentials (verification, expiry) and clinical privileges (committee grant with a
// review date, automatic suspension when a hard-stop credential lapses, BR-02..BR-04), exit (disables the sign-in,
// TC-19), the daily job and the staff self-service record. Roster / attendance: roster.ts; leave: leave.ts.
//
// Lifecycle: OFFERED ─join→ PROBATION ─confirm→ CONFIRMED ─exit→ NOTICE ─complete→ EXITED (ABSCONDED);
//            PROBATION / CONFIRMED / NOTICE ⇄ SUSPENDED.
import { audit } from '../../lib/audit.js';
import { AppError, conflict, forbidden, notFound, unprocessable } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { send as notify } from '../../lib/notify.js';
import { next } from '../../lib/numbering.js';
import { prisma, type Tx } from '../../lib/prisma.js';
import { addDays } from '../../lib/time.js';
import { storage } from '../../lib/storage.js';
import { departmentBriefs, doctorBriefs, doctorForEmr } from '../masters/service.js';
import { getAppSetting } from '../settings/service.js';
import {
  createUserTx,
  findUserStatus,
  listRoles,
  setActiveTx,
  setRolesTx,
  userBriefs,
  userNames,
} from '../users/service.js';
import {
  brief,
  day,
  dayOrNull,
  dbDay,
  employeeNotFound,
  employeeOfUser,
  iso,
  isoOrNull,
  isInactive,
  isUnique,
  isWorking,
  person,
  today,
  TX,
  type In,
  type Meta,
} from './common.js';
import { cancelLeaveAfter, leaveBalances, leaveRequestsOf } from './leave.js';
import { attendanceFor, clearRosterAfter, listRegularisations, rosterOf } from './roster.js';
import {
  clinicalStanding,
  credentialState,
  isClinical,
  maskTail,
  reminderDue,
  type Category,
  type CredentialLike,
} from './rules.js';
import type * as S from './schemas.js';

const include = {
  onboarding: { orderBy: { key: 'asc' } },
  documents: { orderBy: { createdAt: 'desc' } },
  credentials: { orderBy: { createdAt: 'desc' } },
  privileges: { orderBy: { createdAt: 'desc' } },
  events: { orderBy: { at: 'desc' }, take: 50 },
  exit: true,
} as const;
type Full = NonNullable<Awaited<ReturnType<typeof loadFull>>>;
type CredRow = Full['credentials'][number];
type PrivRow = Full['privileges'][number];
type ExitRow = NonNullable<Full['exit']>;
type ClearanceLine = {
  key: string;
  label: string;
  clearedById: string | null;
  clearedAt: string | null;
  note: string | null;
};

const loadFull = (db: Tx, id: string) => db.hrEmployee.findUnique({ where: { id }, include });
const credNotFound = () => notFound('CREDENTIAL_NOT_FOUND', 'Credential not found.');
const privNotFound = () => notFound('PRIVILEGE_NOT_FOUND', 'Privilege not found.');
const exitNotFound = () => notFound('EXIT_NOT_FOUND', 'Exit not found.');
const reminderWindow = async () => Math.max(...(await getAppSetting('hr.credentialReminderDays')));

const asCredLike = (c: CredRow): CredentialLike => ({
  type: c.type,
  status: c.status,
  validTill: dayOrNull(c.validTill),
  hardStop: c.hardStop,
});

/** May the person work clinically today: on the rolls and every hard-stop credential current (BR-02 / BR-03). */
function standingOf(e: { status: string; category: string }, creds: CredRow[], on: string, window: number) {
  if (isInactive(e.status)) {
    return {
      ok: false,
      reason: 'EMPLOYEE_INACTIVE' as const,
      detail: `Employee is ${e.status.toLowerCase()}.`,
    };
  }
  return clinicalStanding(e.category as Category, creds.map(asCredLike), on, window);
}

/** An ACTIVE privilege reads as SUSPENDED while the standing is not ok, before the daily job has written it. */
function privilegeView(
  p: PrivRow,
  names: Map<string, string>,
  standing: { ok: boolean; reason: string | null },
  on: string,
) {
  const derived = p.status === 'ACTIVE' && !standing.ok;
  return {
    id: p.id,
    code: p.code,
    level: p.level,
    status: derived ? ('SUSPENDED' as const) : p.status,
    reviewDue: dayOrNull(p.reviewDue),
    reviewOverdue: p.status === 'ACTIVE' && !!p.reviewDue && day(p.reviewDue) < on,
    note: p.note,
    requestedBy: person(names, p.requestedById),
    decidedBy: person(names, p.decidedById),
    decidedAt: isoOrNull(p.decidedAt),
    decisionNote: p.decisionNote,
    suspendReason: derived ? standing.reason : p.suspendReason,
  };
}

function credentialView(c: CredRow, names: Map<string, string>, on: string, window: number) {
  const { state, daysLeft } = credentialState(
    { status: c.status, validTill: dayOrNull(c.validTill) },
    on,
    window,
  );
  return {
    id: c.id,
    type: c.type,
    number: c.number,
    issuingBody: c.issuingBody,
    validFrom: dayOrNull(c.validFrom),
    validTill: dayOrNull(c.validTill),
    hardStop: c.hardStop,
    state,
    daysLeft,
    verifyMethod: c.verifyMethod as 'PORTAL' | 'LETTER' | 'ORIGINAL' | null,
    verifiedBy: person(names, c.verifiedById),
    verifiedAt: isoOrNull(c.verifiedAt),
    revokeReason: c.revokeReason,
    fileUrl: c.fileKey ? storage.signedUrl(c.fileKey) : null,
    createdAt: iso(c.createdAt),
  };
}

function exitView(x: ExitRow, names: Map<string, string>) {
  const lines = x.clearance as ClearanceLine[];
  return {
    id: x.id,
    type: x.type,
    noticeDate: day(x.noticeDate),
    lastWorkingDay: day(x.lastWorkingDay),
    reason: x.reason,
    status: x.status,
    clearance: lines.map((l) => ({
      key: l.key,
      label: l.label,
      cleared: !!l.clearedAt,
      clearedBy: person(names, l.clearedById),
      clearedAt: l.clearedAt,
      note: l.note,
    })),
    clearancePending: lines.filter((l) => !l.clearedAt).length,
    completedBy: person(names, x.completedById),
    completedAt: isoOrNull(x.completedAt),
  };
}

const exitPeople = (x: ExitRow | null) =>
  x ? [x.completedById, ...(x.clearance as ClearanceLine[]).map((l) => l.clearedById)] : [];

type SummaryRow = Awaited<ReturnType<typeof prisma.hrEmployee.findFirstOrThrow>> & { credentials: CredRow[] };
function summaryView(
  e: SummaryRow,
  depts: Map<string, { id: string; name: string }>,
  on: string,
  window: number,
) {
  const d = e.departmentId ? depts.get(e.departmentId) : undefined;
  return {
    id: e.id,
    empNo: e.empNo,
    name: e.name,
    mobile: e.mobile,
    category: e.category,
    status: e.status,
    department: d ? { id: d.id, name: d.name } : null,
    designation: e.designation,
    grade: e.grade,
    joinDate: day(e.joinDate),
    hasLogin: !!e.userId,
    standing: standingOf(e, e.credentials, on, window),
  };
}

/** The full employee record (masked PAN / bank account, BR-17). */
export async function getEmployee(id: string, db: Tx = prisma) {
  const e = await loadFull(db, id);
  if (!e) throw employeeNotFound();
  const on = today();
  const window = await reminderWindow();
  const [names, depts, users, doctors] = await Promise.all([
    userNames(
      [
        ...e.onboarding.map((o) => o.doneById),
        ...e.credentials.map((c) => c.verifiedById),
        ...e.privileges.flatMap((p) => [p.requestedById, p.decidedById]),
        ...e.events.map((v) => v.byId),
        ...exitPeople(e.exit),
      ].filter((x): x is string => !!x),
    ),
    departmentBriefs(e.departmentId ? [e.departmentId] : []),
    userBriefs(e.userId ? [e.userId] : []),
    doctorBriefs(e.doctorId ? [e.doctorId] : []),
  ]);
  const standing = standingOf(e, e.credentials, on, window);
  const doctor = e.doctorId ? doctors.get(e.doctorId) : undefined;
  return {
    ...summaryView(e, depts, on, window),
    dob: dayOrNull(e.dob),
    gender: e.gender,
    email: e.email,
    address: e.address,
    roles: e.roles,
    confirmedOn: dayOrNull(e.confirmedOn),
    exitedOn: dayOrNull(e.exitedOn),
    suspendReason: e.suspendReason,
    pan: maskTail(e.pan),
    aadhaarLast4: e.aadhaarLast4,
    uan: e.uan,
    esicNo: e.esicNo,
    bankName: e.bankName,
    bankAccount: maskTail(e.bankAccount),
    bankIfsc: e.bankIfsc,
    bankVerified: e.bankVerified,
    user: e.userId ? (users.get(e.userId) ?? null) : null,
    doctor: doctor ? { id: doctor.id, name: doctor.name } : null,
    onboarding: e.onboarding.map((o) => ({
      key: o.key,
      label: o.label,
      mandatory: o.mandatory,
      done: !!o.doneAt,
      doneBy: person(names, o.doneById),
      doneAt: isoOrNull(o.doneAt),
      note: o.note,
    })),
    documents: e.documents.map((d) => ({
      id: d.id,
      kind: d.kind,
      label: d.label,
      url: storage.signedUrl(d.fileKey),
      createdAt: iso(d.createdAt),
    })),
    credentials: e.credentials.map((c) => credentialView(c, names, on, window)),
    privileges: e.privileges.map((p) => privilegeView(p, names, standing, on)),
    events: e.events.map((v) => ({
      id: v.id,
      event: v.event,
      effectiveOn: day(v.effectiveOn),
      before: v.before,
      after: v.after,
      note: v.note,
      by: person(names, v.byId),
      at: iso(v.at),
    })),
    exit: e.exit ? exitView(e.exit, names) : null,
  };
}

/** What the audit log keeps of an employee: no PAN, Aadhaar digits or bank account. */
const auditShape = (e: Awaited<ReturnType<typeof prisma.hrEmployee.findFirstOrThrow>>) => ({
  empNo: e.empNo,
  name: e.name,
  mobile: e.mobile,
  category: e.category,
  status: e.status,
  departmentId: e.departmentId,
  designation: e.designation,
  grade: e.grade,
  roles: e.roles,
  joinDate: day(e.joinDate),
  userId: e.userId,
  doctorId: e.doctorId,
  pan: maskTail(e.pan),
  bankAccount: maskTail(e.bankAccount),
  bankIfsc: e.bankIfsc,
  bankVerified: e.bankVerified,
});

// ---- employees -------------------------------------------------------------------------------------------------------

export async function listEmployees(q: In<typeof S.EmployeeListQuery>) {
  const s = q.search?.trim();
  const where = {
    ...(q.status ? { status: q.status } : {}),
    ...(q.category ? { category: q.category } : {}),
    ...(q.departmentId ? { departmentId: q.departmentId } : {}),
    ...(s
      ? {
          OR: [
            { name: { contains: s, mode: 'insensitive' as const } },
            { empNo: { contains: s, mode: 'insensitive' as const } },
            { mobile: { contains: s } },
          ],
        }
      : {}),
  };
  const [rows, total, window] = await Promise.all([
    prisma.hrEmployee.findMany({
      where,
      include: { credentials: true },
      orderBy: { name: 'asc' },
      skip: (q.page - 1) * q.pageSize,
      take: q.pageSize,
    }),
    prisma.hrEmployee.count({ where }),
    reminderWindow(),
  ]);
  const depts = await departmentBriefs(rows.map((r) => r.departmentId).filter((x): x is string => !!x));
  const on = today();
  return {
    items: rows.map((r) => summaryView(r, depts, on, window)),
    total,
    page: q.page,
    pageSize: q.pageSize,
  };
}

async function checkDepartment(id: string | null | undefined, path: string) {
  if (!id) return;
  const d = (await departmentBriefs([id])).get(id);
  if (!d?.isActive)
    throw unprocessable('DEPARTMENT_NOT_FOUND', 'Choose an active department.', [
      { path, message: 'Not found' },
    ]);
}
async function checkDoctor(id: string | null | undefined) {
  if (!id) return;
  if (!(await doctorForEmr(id))) {
    throw unprocessable('DOCTOR_NOT_FOUND', 'Doctor not found.', [
      { path: 'body.doctorId', message: 'Not found' },
    ]);
  }
}
async function checkRoles(roles: readonly string[], path: string) {
  if (!roles.length) return;
  const known = new Set((await listRoles()).map((r) => r.code));
  const bad = roles.filter((r) => !known.has(r));
  if (bad.length)
    throw unprocessable('UNKNOWN_ROLE', `Unknown role(s): ${bad.join(', ')}.`, [
      { path, message: bad.join(', ') },
    ]);
}
const doctorLinked = () => conflict('DOCTOR_LINKED', 'That doctor is already linked to another employee.');

/** New employee (OFFERED, number EMP/26-27/00001) with the joining checklist from settings. */
export async function createEmployee(input: In<typeof S.CreateEmployee>, meta: Meta) {
  await Promise.all([
    checkDepartment(input.departmentId, 'body.departmentId'),
    checkDoctor(input.doctorId),
    checkRoles(input.roles, 'body.roles'),
  ]);
  const checklist = await getAppSetting('hr.onboardingChecklist');
  try {
    const id = await prisma.$transaction(async (tx) => {
      const empNo = await next(tx, 'EMPLOYEE');
      const e = await tx.hrEmployee.create({
        data: {
          empNo,
          name: input.name,
          dob: input.dob ? dbDay(input.dob) : null,
          gender: input.gender ?? null,
          mobile: input.mobile,
          email: input.email ?? null,
          address: input.address ?? null,
          category: input.category,
          departmentId: input.departmentId ?? null,
          designation: input.designation,
          grade: input.grade ?? null,
          roles: [...new Set(input.roles)],
          joinDate: dbDay(input.joinDate),
          pan: input.pan ?? null,
          aadhaarLast4: input.aadhaarLast4 ?? null,
          uan: input.uan ?? null,
          esicNo: input.esicNo ?? null,
          bankName: input.bankName ?? null,
          bankAccount: input.bankAccount ?? null,
          bankIfsc: input.bankIfsc ?? null,
          doctorId: input.doctorId ?? null,
          createdById: meta.actorId,
          onboarding: {
            create: checklist.map((c) => ({ key: c.key, label: c.label, mandatory: c.mandatory })),
          },
        },
      });
      await audit(tx, {
        ...meta,
        action: 'create',
        entity: 'hr_employee',
        entityId: e.id,
        after: auditShape(e),
      });
      return e.id;
    }, TX);
    return getEmployee(id);
  } catch (err) {
    if (isUnique(err)) throw doctorLinked();
    throw err;
  }
}

const BANK = ['bankName', 'bankAccount', 'bankIfsc'] as const;

/** Change personal / statutory / bank details. A bank change clears "verified" (payroll pays only verified banks). */
export async function updateEmployee(id: string, input: In<typeof S.UpdateEmployee>, meta: Meta) {
  await checkDoctor(input.doctorId);
  try {
    await prisma.$transaction(async (tx) => {
      const before = await tx.hrEmployee.findUnique({ where: { id } });
      if (!before) throw employeeNotFound();
      if (input.joinDate && before.status !== 'OFFERED') {
        throw conflict('ALREADY_JOINED', 'The joining date cannot change after joining.');
      }
      const bankChanged = BANK.some((k) => input[k] !== undefined && input[k] !== before[k]);
      const { dob, joinDate, bankVerified, ...rest } = input;
      const after = await tx.hrEmployee.update({
        where: { id },
        data: {
          ...rest,
          ...(dob !== undefined ? { dob: dob ? dbDay(dob) : null } : {}),
          ...(joinDate ? { joinDate: dbDay(joinDate) } : {}),
          ...(bankChanged ? { bankVerified: false } : bankVerified !== undefined ? { bankVerified } : {}),
        },
      });
      await audit(tx, {
        ...meta,
        action: 'update',
        entity: 'hr_employee',
        entityId: id,
        before: auditShape(before),
        after: auditShape(after),
      });
    });
  } catch (err) {
    if (isUnique(err)) throw doctorLinked();
    throw err;
  }
  return getEmployee(id);
}

export async function setOnboardingItem(
  id: string,
  key: string,
  input: In<typeof S.OnboardingDone>,
  meta: Meta,
) {
  await prisma.$transaction(async (tx) => {
    const item = await tx.hrOnboardingItem.findUnique({ where: { employeeId_key: { employeeId: id, key } } });
    if (!item) throw notFound('ITEM_NOT_FOUND', 'Checklist line not found.');
    await tx.hrOnboardingItem.update({
      where: { id: item.id },
      data: input.done
        ? { doneAt: new Date(), doneById: meta.actorId, note: input.note ?? item.note }
        : { doneAt: null, doneById: null, note: input.note ?? item.note },
    });
    await audit(tx, {
      ...meta,
      action: 'onboarding',
      entity: 'hr_employee',
      entityId: id,
      before: { key, done: !!item.doneAt },
      after: { key, done: input.done, note: input.note ?? null },
    });
  });
  return getEmployee(id);
}

async function event(
  tx: Tx,
  employeeId: string,
  ev: string,
  effectiveOn: string,
  meta: Meta,
  extra: { before?: object; after?: object; note?: string | null } = {},
) {
  await tx.hrEmployeeEvent.create({
    data: {
      employeeId,
      event: ev,
      effectiveOn: dbDay(effectiveOn),
      before: extra.before ?? undefined,
      after: extra.after ?? undefined,
      note: extra.note ?? null,
      byId: meta.actorId,
    },
  });
}

/**
 * Joining (TC-02 / TC-03). Refused while a mandatory onboarding line is open (ONBOARDING_INCOMPLETE) and, for
 * clinical staff, without a verified current council registration (BR-02). Makes the sign-in with the employee's
 * roles (temporary password, shown once) or links an existing one; without either, the person joins without a
 * sign-in (support staff). Joining is on or before today: the sign-in works from the joining day (BR-05).
 */
export async function joinEmployee(id: string, input: In<typeof S.Join>, meta: Meta) {
  const window = await reminderWindow();
  const on = today();
  let temporaryPassword: string | null = null;
  await prisma.$transaction(async (tx) => {
    const e = await loadFull(tx, id);
    if (!e) throw employeeNotFound();
    if (e.status !== 'OFFERED') throw conflict('ALREADY_JOINED', `${e.name} has already joined.`);
    const open = e.onboarding.filter((o) => o.mandatory && !o.doneAt);
    if (open.length) {
      throw unprocessable(
        'ONBOARDING_INCOMPLETE',
        `Finish the joining checklist first: ${open.map((o) => o.label).join(', ')}.`,
        open.map((o) => ({ path: `onboarding.${o.key}`, message: o.label })),
      );
    }
    if (isClinical(e.category)) {
      const s = clinicalStanding(e.category, e.credentials.map(asCredLike), on, window);
      if (!s.ok)
        throw unprocessable(
          s.reason,
          `${e.name}: ${s.detail} Clinical staff join only with a current registration.`,
        );
    }
    const joinDate = input.joinDate ?? day(e.joinDate);
    if (joinDate > on) {
      throw unprocessable('JOIN_DATE_FUTURE', 'Join on the joining day (the sign-in works from that day).', [
        { path: 'body.joinDate', message: 'In the future' },
      ]);
    }
    let userId: string | null = null;
    if (input.linkUserId) {
      const u = await findUserStatus(input.linkUserId);
      if (!u?.isActive) {
        throw unprocessable('USER_NOT_FOUND', 'Choose an active sign-in account.', [
          { path: 'body.linkUserId', message: 'Not found' },
        ]);
      }
      if (await tx.hrEmployee.findUnique({ where: { userId: u.id } })) {
        throw conflict('USER_LINKED', 'That sign-in already belongs to another employee.');
      }
      userId = u.id;
    } else if (input.username) {
      if (!e.roles.length) {
        throw unprocessable(
          'ROLES_REQUIRED',
          'Give the employee at least one role before making a sign-in.',
          [{ path: 'roles', message: 'No roles' }],
        );
      }
      const made = await createUserTx(
        tx,
        { username: input.username, name: e.name, mobile: e.mobile, roles: e.roles },
        meta,
      );
      userId = made.user.id;
      temporaryPassword = made.temporaryPassword;
    }
    await tx.hrEmployee.update({
      where: { id },
      data: { status: 'PROBATION', joinDate: dbDay(joinDate), userId },
    });
    await event(tx, id, 'JOIN', joinDate, meta, { after: { status: 'PROBATION', userId, roles: e.roles } });
    await audit(tx, {
      ...meta,
      action: 'join',
      entity: 'hr_employee',
      entityId: id,
      before: { status: e.status },
      after: { status: 'PROBATION', joinDate, userId },
    });
  }, TX);
  return { employee: await getEmployee(id), temporaryPassword };
}

/** Confirm, transfer, promote or change sign-in roles (kept in step on the linked sign-in, BR-01). */
export async function addEvent(id: string, input: In<typeof S.AddEvent>, meta: Meta) {
  if (input.event === 'TRANSFER') {
    if (!input.departmentId) {
      throw unprocessable('VALIDATION_FAILED', 'Choose the new department.', [
        { path: 'body.departmentId', message: 'Required' },
      ]);
    }
    await checkDepartment(input.departmentId, 'body.departmentId');
  }
  if (input.event === 'PROMOTION' && !input.designation && input.grade === undefined) {
    throw unprocessable('VALIDATION_FAILED', 'Give the new designation or grade.', [
      { path: 'body.designation', message: 'Required' },
    ]);
  }
  if (input.event === 'ROLES') {
    if (!input.roles)
      throw unprocessable('VALIDATION_FAILED', 'Give the roles.', [
        { path: 'body.roles', message: 'Required' },
      ]);
    await checkRoles(input.roles, 'body.roles');
  }
  await prisma.$transaction(async (tx) => {
    const e = await tx.hrEmployee.findUnique({ where: { id } });
    if (!e) throw employeeNotFound();
    if (!isWorking(e.status) && e.status !== 'SUSPENDED') {
      throw conflict('EMPLOYEE_NOT_ACTIVE', `${e.name} is ${e.status.toLowerCase()}.`);
    }
    let before: object = {};
    let data: Record<string, unknown> = {};
    switch (input.event) {
      case 'CONFIRM':
        if (e.status !== 'PROBATION') throw conflict('NOT_ON_PROBATION', `${e.name} is not on probation.`);
        before = { status: e.status };
        data = { status: 'CONFIRMED', confirmedOn: dbDay(input.effectiveOn) };
        break;
      case 'TRANSFER':
        before = { departmentId: e.departmentId };
        data = { departmentId: input.departmentId };
        break;
      case 'PROMOTION':
        before = { designation: e.designation, grade: e.grade };
        data = {
          designation: input.designation ?? e.designation,
          grade: input.grade === undefined ? e.grade : input.grade,
        };
        break;
      case 'ROLES': {
        const roles = [...new Set(input.roles)];
        before = { roles: e.roles };
        data = { roles };
        if (e.userId) {
          if (!roles.length) throw unprocessable('ROLES_REQUIRED', 'A sign-in needs at least one role.');
          await setRolesTx(tx, e.userId, roles, meta);
        }
        break;
      }
    }
    await tx.hrEmployee.update({ where: { id }, data });
    await event(tx, id, input.event, input.effectiveOn, meta, {
      before,
      after: data,
      note: input.note ?? null,
    });
    await audit(tx, {
      ...meta,
      action: `event.${input.event.toLowerCase()}`,
      entity: 'hr_employee',
      entityId: id,
      before,
      after: data,
    });
  }, TX);
  return getEmployee(id);
}

/** Suspend: the sign-in is disabled and active privileges are suspended (BR-05). */
export async function suspendEmployee(id: string, reason: string, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const e = await tx.hrEmployee.findUnique({ where: { id } });
    if (!e) throw employeeNotFound();
    if (!isWorking(e.status))
      throw conflict('EMPLOYEE_NOT_ACTIVE', `${e.name} is ${e.status.toLowerCase()}.`);
    if (e.userId === meta.actorId) throw conflict('CANNOT_SUSPEND_SELF', 'You cannot suspend yourself.');
    await tx.hrEmployee.update({ where: { id }, data: { status: 'SUSPENDED', suspendReason: reason } });
    if (e.userId) await setActiveTx(tx, e.userId, false, { ...meta, reason: `HR suspension: ${reason}` });
    await tx.hrPrivilege.updateMany({
      where: { employeeId: id, status: 'ACTIVE' },
      data: { status: 'SUSPENDED', suspendReason: 'EMPLOYEE_SUSPENDED', suspendedAt: new Date() },
    });
    await event(tx, id, 'SUSPEND', today(), meta, {
      before: { status: e.status },
      after: { status: 'SUSPENDED' },
      note: reason,
    });
    await audit(tx, {
      ...meta,
      action: 'suspend',
      entity: 'hr_employee',
      entityId: id,
      before: { status: e.status },
      after: { status: 'SUSPENDED', reason },
    });
  }, TX);
  return getEmployee(id);
}

/** End a suspension: back to the status before it, sign-in enabled, privileges suspended by it restored. */
export async function reinstateEmployee(id: string, note: string | undefined, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const e = await tx.hrEmployee.findUnique({ where: { id } });
    if (!e) throw employeeNotFound();
    if (e.status !== 'SUSPENDED') throw conflict('NOT_SUSPENDED', `${e.name} is not suspended.`);
    const last = await tx.hrEmployeeEvent.findFirst({
      where: { employeeId: id, event: 'SUSPEND' },
      orderBy: { at: 'desc' },
    });
    const prior = ((last?.before as { status?: string } | null)?.status ?? 'CONFIRMED') as
      'PROBATION' | 'CONFIRMED' | 'NOTICE';
    await tx.hrEmployee.update({ where: { id }, data: { status: prior, suspendReason: null } });
    if (e.userId) await setActiveTx(tx, e.userId, true, meta);
    await tx.hrPrivilege.updateMany({
      where: { employeeId: id, status: 'SUSPENDED', suspendReason: 'EMPLOYEE_SUSPENDED' },
      data: { status: 'ACTIVE', suspendReason: null, suspendedAt: null },
    });
    await event(tx, id, 'REINSTATE', today(), meta, {
      before: { status: 'SUSPENDED' },
      after: { status: prior },
      note: note ?? null,
    });
    await audit(tx, {
      ...meta,
      action: 'reinstate',
      entity: 'hr_employee',
      entityId: id,
      before: { status: 'SUSPENDED' },
      after: { status: prior },
    });
  }, TX);
  return getEmployee(id);
}

export const UPLOAD_EXT: Record<string, string> = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpg',
  'image/png': 'png',
};
export const UPLOAD_MAX_BYTES = 5 * 1024 * 1024;
type Upload = { data: Buffer; contentType: string };
function checkUpload(file: Upload) {
  const ext = UPLOAD_EXT[file.contentType];
  if (!ext) throw new AppError(415, 'FILE_TYPE_NOT_ALLOWED', 'Upload a PDF, JPEG or PNG.');
  if (!file.data.length) throw unprocessable('FILE_EMPTY', 'The file is empty.');
  return ext;
}

export async function uploadDocument(id: string, q: In<typeof S.DocumentQuery>, file: Upload, meta: Meta) {
  const ext = checkUpload(file);
  if (!(await prisma.hrEmployee.findUnique({ where: { id }, select: { id: true } })))
    throw employeeNotFound();
  const fileKey = `hr/${id}/${q.kind.toLowerCase()}-${newId()}.${ext}`;
  await storage.put(fileKey, file.data, file.contentType);
  await prisma.$transaction(async (tx) => {
    const d = await tx.hrDocument.create({
      data: {
        employeeId: id,
        kind: q.kind,
        label: q.label,
        fileKey,
        contentType: file.contentType,
        byId: meta.actorId,
      },
    });
    await audit(tx, {
      ...meta,
      action: 'document',
      entity: 'hr_employee',
      entityId: id,
      after: { documentId: d.id, kind: q.kind, label: q.label },
    });
  });
  return getEmployee(id);
}

// ---- credentials -----------------------------------------------------------------------------------------------------

export async function addCredential(id: string, input: In<typeof S.AddCredential>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const e = await tx.hrEmployee.findUnique({ where: { id } });
    if (!e) throw employeeNotFound();
    if (e.status === 'EXITED') throw conflict('EMPLOYEE_NOT_ACTIVE', `${e.name} has left.`);
    const c = await tx.hrCredential.create({
      data: {
        employeeId: id,
        type: input.type,
        number: input.number,
        issuingBody: input.issuingBody,
        validFrom: input.validFrom ? dbDay(input.validFrom) : null,
        validTill: input.validTill ? dbDay(input.validTill) : null,
        hardStop: input.hardStop ?? input.type === 'COUNCIL_REG',
        createdById: meta.actorId,
      },
    });
    await audit(tx, {
      ...meta,
      action: 'credential.add',
      entity: 'hr_credential',
      entityId: c.id,
      after: {
        employee: e.empNo,
        type: c.type,
        number: c.number,
        validTill: input.validTill ?? null,
        hardStop: c.hardStop,
      },
    });
  });
  return getEmployee(id);
}

async function credentialFor(tx: Tx, id: string) {
  const c = await tx.hrCredential.findUnique({ where: { id } });
  if (!c) throw credNotFound();
  return c;
}

/**
 * Verified against the council portal / letter / original. A renewal verified here does not by itself bring
 * auto-suspended privileges back: reinstating them is the committee's decision (/hr/privileges/{id}/reinstate).
 */
export async function verifyCredential(id: string, input: In<typeof S.VerifyCredential>, meta: Meta) {
  const c = await prisma.$transaction(async (tx) => {
    const c = await credentialFor(tx, id);
    if (c.status !== 'SUBMITTED')
      throw conflict('CREDENTIAL_NOT_PENDING', `This credential is ${c.status.toLowerCase()}.`);
    await tx.hrCredential.update({
      where: { id },
      data: {
        status: 'VERIFIED',
        verifyMethod: input.method,
        verifiedById: meta.actorId,
        verifiedAt: new Date(),
      },
    });
    await audit(tx, {
      ...meta,
      action: 'credential.verify',
      entity: 'hr_credential',
      entityId: id,
      before: { status: c.status },
      after: { status: 'VERIFIED', method: input.method },
    });
    return c;
  });
  return getEmployee(c.employeeId);
}

export async function revokeCredential(id: string, reason: string, meta: Meta) {
  const c = await prisma.$transaction(async (tx) => {
    const c = await credentialFor(tx, id);
    if (c.status === 'REVOKED') throw conflict('CREDENTIAL_REVOKED', 'Already revoked.');
    await tx.hrCredential.update({ where: { id }, data: { status: 'REVOKED', revokeReason: reason } });
    await audit(tx, {
      ...meta,
      action: 'credential.revoke',
      entity: 'hr_credential',
      entityId: id,
      before: { status: c.status },
      after: { status: 'REVOKED', reason },
    });
    return c;
  });
  return getEmployee(c.employeeId);
}

export async function uploadCredentialFile(id: string, file: Upload, meta: Meta) {
  const ext = checkUpload(file);
  const c = await credentialFor(prisma, id);
  const fileKey = `hr/${c.employeeId}/credential-${id}-${newId()}.${ext}`;
  await storage.put(fileKey, file.data, file.contentType);
  await prisma.$transaction(async (tx) => {
    await tx.hrCredential.update({ where: { id }, data: { fileKey } });
    await audit(tx, {
      ...meta,
      action: 'credential.file',
      entity: 'hr_credential',
      entityId: id,
      before: { fileKey: c.fileKey },
      after: { fileKey },
    });
  });
  return getEmployee(c.employeeId);
}

/** Verified credentials expired or expiring within `days`, for staff on the rolls; a renewed one drops off the list. */
export async function expiringCredentials(days: number) {
  const on = today();
  const window = await reminderWindow();
  const rows = await prisma.hrCredential.findMany({
    where: {
      status: 'VERIFIED',
      validTill: { not: null, lte: dbDay(addDays(on, days)) },
      employee: { status: { notIn: ['EXITED', 'ABSCONDED'] } },
    },
    include: { employee: { select: { id: true, empNo: true, name: true, category: true } } },
    orderBy: { validTill: 'asc' },
  });
  const renewed = await prisma.hrCredential.findMany({
    where: {
      status: 'VERIFIED',
      employeeId: { in: [...new Set(rows.map((r) => r.employeeId))] },
      OR: [{ validTill: null }, { validTill: { gt: dbDay(addDays(on, days)) } }],
    },
    select: { employeeId: true, type: true },
  });
  const names = await userNames(rows.map((r) => r.verifiedById).filter((x): x is string => !!x));
  return rows
    .filter((r) => !renewed.some((n) => n.employeeId === r.employeeId && n.type === r.type))
    .map((r) => ({
      ...credentialView(r, names, on, window),
      employee: { ...brief(r.employee), category: r.employee.category },
    }));
}

// ---- privileges ------------------------------------------------------------------------------------------------------

export async function requestPrivilege(id: string, input: In<typeof S.RequestPrivilege>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const e = await tx.hrEmployee.findUnique({ where: { id } });
    if (!e) throw employeeNotFound();
    if (!isWorking(e.status))
      throw conflict('EMPLOYEE_NOT_ACTIVE', `${e.name} is ${e.status.toLowerCase()}.`);
    const open = await tx.hrPrivilege.findFirst({
      where: { employeeId: id, code: input.code, status: { in: ['REQUESTED', 'ACTIVE', 'SUSPENDED'] } },
    });
    if (open) throw conflict('PRIVILEGE_EXISTS', `${input.code} is already ${open.status.toLowerCase()}.`);
    const p = await tx.hrPrivilege.create({
      data: {
        employeeId: id,
        code: input.code,
        level: input.level,
        note: input.note ?? null,
        requestedById: meta.actorId,
      },
    });
    await audit(tx, {
      ...meta,
      action: 'privilege.request',
      entity: 'hr_privilege',
      entityId: p.id,
      after: { employee: e.empNo, code: p.code, level: p.level },
    });
  });
  return getEmployee(id);
}

async function privilegeWithEmployee(tx: Tx, id: string) {
  const p = await tx.hrPrivilege.findUnique({
    where: { id },
    include: { employee: { include: { credentials: true } } },
  });
  if (!p) throw privNotFound();
  return p;
}

/** The committee + MS decide (BR-04): a grant needs a future review date and current credentials (TC-04). */
export async function decidePrivilege(id: string, input: In<typeof S.DecidePrivilege>, meta: Meta) {
  const window = await reminderWindow();
  const p = await prisma.$transaction(async (tx) => {
    const p = await privilegeWithEmployee(tx, id);
    if (p.status !== 'REQUESTED')
      throw conflict('PRIVILEGE_NOT_PENDING', `This privilege is ${p.status.toLowerCase()}.`);
    if (input.approve) {
      const s = standingOf(p.employee, p.employee.credentials, today(), window);
      if (!s.ok)
        throw unprocessable(
          s.reason === 'EMPLOYEE_INACTIVE' ? 'EMPLOYEE_NOT_ACTIVE' : s.reason,
          `${p.employee.name}: ${s.detail}`,
        );
      if (input.reviewDue! <= today()) {
        throw unprocessable('VALIDATION_FAILED', 'The review date must be in the future.', [
          { path: 'body.reviewDue', message: 'Not in the future' },
        ]);
      }
    }
    const status = input.approve ? 'ACTIVE' : 'REJECTED';
    await tx.hrPrivilege.update({
      where: { id },
      data: {
        status,
        reviewDue: input.approve ? dbDay(input.reviewDue!) : null,
        decidedById: meta.actorId,
        decidedAt: new Date(),
        decisionNote: input.note ?? null,
      },
    });
    await audit(tx, {
      ...meta,
      action: input.approve ? 'privilege.grant' : 'privilege.reject',
      entity: 'hr_privilege',
      entityId: id,
      before: { status: p.status },
      after: { status, reviewDue: input.reviewDue ?? null, note: input.note ?? null },
    });
    return p;
  });
  return getEmployee(p.employeeId);
}

async function setPrivilege(
  id: string,
  to: 'SUSPENDED' | 'ACTIVE' | 'REVOKED',
  reason: string | null,
  meta: Meta,
) {
  const window = await reminderWindow();
  const p = await prisma.$transaction(async (tx) => {
    const p = await privilegeWithEmployee(tx, id);
    const allowed = {
      SUSPENDED: ['ACTIVE'],
      ACTIVE: ['SUSPENDED'],
      REVOKED: ['REQUESTED', 'ACTIVE', 'SUSPENDED'],
    }[to];
    if (!allowed.includes(p.status))
      throw conflict('PRIVILEGE_STATE', `This privilege is ${p.status.toLowerCase()}.`);
    if (to === 'ACTIVE') {
      const s = standingOf(p.employee, p.employee.credentials, today(), window);
      if (!s.ok)
        throw unprocessable(
          s.reason === 'EMPLOYEE_INACTIVE' ? 'EMPLOYEE_NOT_ACTIVE' : s.reason,
          `${p.employee.name}: ${s.detail}`,
        );
    }
    await tx.hrPrivilege.update({
      where: { id },
      data:
        to === 'ACTIVE'
          ? { status: 'ACTIVE', suspendReason: null, suspendedAt: null }
          : {
              status: to,
              suspendReason: reason,
              suspendedAt: to === 'SUSPENDED' ? new Date() : p.suspendedAt,
            },
    });
    await audit(tx, {
      ...meta,
      action: `privilege.${to.toLowerCase()}`,
      entity: 'hr_privilege',
      entityId: id,
      before: { status: p.status },
      after: { status: to, reason },
    });
    return p;
  });
  return getEmployee(p.employeeId);
}
export const suspendPrivilege = (id: string, reason: string, meta: Meta) =>
  setPrivilege(id, 'SUSPENDED', reason, meta);
export const reinstatePrivilege = (id: string, note: string | undefined, meta: Meta) =>
  setPrivilege(id, 'ACTIVE', note ?? null, meta);
export const revokePrivilege = (id: string, reason: string, meta: Meta) =>
  setPrivilege(id, 'REVOKED', reason, meta);

export async function listPrivileges(q: In<typeof S.PrivilegeListQuery>) {
  const where = { ...(q.status ? { status: q.status } : {}), ...(q.code ? { code: q.code } : {}) };
  const [rows, total, window] = await Promise.all([
    prisma.hrPrivilege.findMany({
      where,
      include: { employee: { include: { credentials: true } } },
      orderBy: { createdAt: 'desc' },
      skip: (q.page - 1) * q.pageSize,
      take: q.pageSize,
    }),
    prisma.hrPrivilege.count({ where }),
    reminderWindow(),
  ]);
  const names = await userNames(
    rows.flatMap((p) => [p.requestedById, p.decidedById]).filter((x): x is string => !!x),
  );
  const on = today();
  return {
    items: rows.map((p) => ({
      ...privilegeView(p, names, standingOf(p.employee, p.employee.credentials, on, window), on),
      employee: brief(p.employee),
    })),
    total,
    page: q.page,
    pageSize: q.pageSize,
  };
}

/** May this person do `code` today? (OT booking, NDPS prescribing...). */
export async function checkPrivilege(q: { employeeId?: string; doctorId?: string; code: string }) {
  const e = await prisma.hrEmployee.findFirst({
    where: q.employeeId ? { id: q.employeeId } : { doctorId: q.doctorId },
    include: { credentials: true, privileges: { where: { code: q.code }, orderBy: { createdAt: 'desc' } } },
  });
  if (!e) return { allowed: false, level: null, reason: 'NOT_AN_EMPLOYEE' as const, detail: 'No HR record.' };
  const s = standingOf(e, e.credentials, today(), await reminderWindow());
  if (!s.ok) return { allowed: false, level: null, reason: s.reason, detail: s.detail };
  const p = e.privileges.find((x) => x.status === 'ACTIVE' || x.status === 'SUSPENDED');
  if (!p)
    return {
      allowed: false,
      level: null,
      reason: 'NOT_GRANTED' as const,
      detail: `${q.code} is not granted.`,
    };
  if (p.status === 'SUSPENDED')
    return { allowed: false, level: p.level, reason: 'SUSPENDED' as const, detail: p.suspendReason };
  return { allowed: true, level: p.level, reason: null, detail: null };
}

/**
 * For clinical modules (OT booking, prescription signing): refuses a doctor whose HR record says they may not work
 * clinically today (suspended / exited, or a hard-stop credential lapsed, BR-03). Someone without an HR record is
 * not affected (HR may not be in use yet).
 */
export async function assertClinicallyActive(by: { doctorId: string } | { userId: string }) {
  const e = await prisma.hrEmployee.findFirst({
    where: 'doctorId' in by ? { doctorId: by.doctorId } : { userId: by.userId },
    include: { credentials: true },
  });
  if (!e) return;
  const s = standingOf(e, e.credentials, today(), await reminderWindow());
  if (!s.ok)
    throw forbidden('PRIVILEGES_SUSPENDED', `${e.name}: clinical privileges are suspended (${s.detail})`);
}

// ---- exit --------------------------------------------------------------------------------------------------------------

async function exitFor(tx: Tx, id: string) {
  const x = await tx.hrExit.findUnique({ where: { id }, include: { employee: true } });
  if (!x) throw exitNotFound();
  return x;
}

/** Start an exit: NOTICE until the last working day, with the clearance checklist from settings. */
export async function startExit(id: string, input: In<typeof S.StartExit>, meta: Meta) {
  const lines = await getAppSetting('hr.exitClearance');
  await prisma.$transaction(async (tx) => {
    const e = await tx.hrEmployee.findUnique({ where: { id }, include: { exit: true } });
    if (!e) throw employeeNotFound();
    if (!isWorking(e.status) && e.status !== 'SUSPENDED')
      throw conflict('EMPLOYEE_NOT_ACTIVE', `${e.name} is ${e.status.toLowerCase()}.`);
    if (e.exit && e.exit.status !== 'WITHDRAWN')
      throw conflict('EXIT_EXISTS', `${e.name} already has an exit in progress.`);
    const clearance: ClearanceLine[] = lines.map((l) => ({
      key: l.key,
      label: l.label,
      clearedById: null,
      clearedAt: null,
      note: null,
    }));
    const data = {
      type: input.type,
      noticeDate: dbDay(input.noticeDate),
      lastWorkingDay: dbDay(input.lastWorkingDay),
      reason: input.reason,
      status: 'INITIATED' as const,
      clearance,
      priorStatus: e.status,
      initiatedById: meta.actorId,
      completedById: null,
      completedAt: null,
    };
    const x = e.exit
      ? await tx.hrExit.update({ where: { id: e.exit.id }, data })
      : await tx.hrExit.create({ data: { employeeId: id, ...data } });
    if (e.status !== 'SUSPENDED') await tx.hrEmployee.update({ where: { id }, data: { status: 'NOTICE' } });
    await audit(tx, {
      ...meta,
      action: 'exit.start',
      entity: 'hr_employee',
      entityId: id,
      before: { status: e.status },
      after: { exitId: x.id, type: input.type, lastWorkingDay: input.lastWorkingDay },
    });
  });
  return getEmployee(id);
}

export async function clearExitItem(id: string, key: string, input: In<typeof S.Clear>, meta: Meta) {
  const x = await prisma.$transaction(async (tx) => {
    const x = await exitFor(tx, id);
    if (x.status !== 'INITIATED') throw conflict('EXIT_NOT_OPEN', `This exit is ${x.status.toLowerCase()}.`);
    const lines = x.clearance as ClearanceLine[];
    const line = lines.find((l) => l.key === key);
    if (!line) throw notFound('ITEM_NOT_FOUND', 'Clearance line not found.');
    const updated = lines.map((l) =>
      l.key !== key
        ? l
        : input.cleared
          ? {
              ...l,
              clearedById: meta.actorId,
              clearedAt: new Date().toISOString(),
              note: input.note ?? l.note,
            }
          : { ...l, clearedById: null, clearedAt: null, note: input.note ?? l.note },
    );
    await tx.hrExit.update({ where: { id }, data: { clearance: updated } });
    await audit(tx, {
      ...meta,
      action: 'exit.clearance',
      entity: 'hr_exit',
      entityId: id,
      before: { key, cleared: !!line.clearedAt },
      after: { key, cleared: input.cleared, note: input.note ?? null },
    });
    return x;
  });
  return getEmployee(x.employeeId);
}

/** Close an exit inside a transaction: EXITED (or ABSCONDED), sign-in off, privileges revoked, later shifts / leave gone. */
async function completeExitTx(tx: Tx, x: Awaited<ReturnType<typeof exitFor>>, meta: Meta) {
  const lwd = day(x.lastWorkingDay);
  const status = x.type === 'ABSCONDING' ? 'ABSCONDED' : 'EXITED';
  await tx.hrEmployee.update({ where: { id: x.employeeId }, data: { status, exitedOn: x.lastWorkingDay } });
  if (x.employee.userId) {
    const u = await findUserStatus(x.employee.userId);
    if (u?.isActive)
      await setActiveTx(tx, x.employee.userId, false, { ...meta, reason: `Exit (${x.type.toLowerCase()})` });
  }
  await tx.hrPrivilege.updateMany({
    where: { employeeId: x.employeeId, status: { in: ['REQUESTED', 'ACTIVE', 'SUSPENDED'] } },
    data: { status: 'REVOKED', suspendReason: 'EXIT' },
  });
  const shifts = await clearRosterAfter(tx, x.employeeId, lwd);
  const leave = await cancelLeaveAfter(tx, x.employeeId, lwd);
  await tx.hrExit.update({
    where: { id: x.id },
    data: { status: 'COMPLETED', completedById: meta.actorId, completedAt: new Date() },
  });
  await event(tx, x.employeeId, 'EXIT', lwd, meta, {
    before: { status: x.employee.status },
    after: { status, type: x.type },
  });
  await audit(tx, {
    ...meta,
    action: 'exit.complete',
    entity: 'hr_employee',
    entityId: x.employeeId,
    before: { status: x.employee.status },
    after: { status, lastWorkingDay: lwd, shiftsRemoved: shifts.count, leaveCancelled: leave.count },
  });
}

/** On / after the last working day (TC-19). Full and final settlement (payroll, A24) waits for the clearance. */
export async function completeExit(id: string, meta: Meta) {
  const x = await prisma.$transaction(async (tx) => {
    const x = await exitFor(tx, id);
    if (x.status !== 'INITIATED') throw conflict('EXIT_NOT_OPEN', `This exit is ${x.status.toLowerCase()}.`);
    if (day(x.lastWorkingDay) > today())
      throw conflict('EXIT_NOT_DUE', `The last working day is ${day(x.lastWorkingDay)}.`);
    if (x.employee.userId === meta.actorId)
      throw conflict('CANNOT_EXIT_SELF', 'Someone else must complete your exit.');
    await completeExitTx(tx, x, meta);
    return x;
  }, TX);
  return getEmployee(x.employeeId);
}

export async function withdrawExit(id: string, reason: string, meta: Meta) {
  const x = await prisma.$transaction(async (tx) => {
    const x = await exitFor(tx, id);
    if (x.status !== 'INITIATED') throw conflict('EXIT_NOT_OPEN', `This exit is ${x.status.toLowerCase()}.`);
    if (day(x.lastWorkingDay) < today()) throw conflict('EXIT_PAST', 'The last working day has passed.');
    await tx.hrExit.update({ where: { id }, data: { status: 'WITHDRAWN' } });
    if (x.employee.status === 'NOTICE')
      await tx.hrEmployee.update({ where: { id: x.employeeId }, data: { status: x.priorStatus } });
    await audit(tx, {
      ...meta,
      action: 'exit.withdraw',
      entity: 'hr_employee',
      entityId: x.employeeId,
      before: { status: x.employee.status },
      after: { status: x.priorStatus, reason },
    });
    return x;
  });
  return getEmployee(x.employeeId);
}

export async function listExits(q: In<typeof S.ExitListQuery>) {
  const where = q.status ? { status: q.status } : {};
  const [rows, total] = await Promise.all([
    prisma.hrExit.findMany({
      where,
      include: { employee: { select: { id: true, empNo: true, name: true } } },
      orderBy: { lastWorkingDay: 'asc' },
      skip: (q.page - 1) * q.pageSize,
      take: q.pageSize,
    }),
    prisma.hrExit.count({ where }),
  ]);
  const names = await userNames(
    rows.flatMap((x) => exitPeople(x as unknown as ExitRow)).filter((x): x is string => !!x),
  );
  return {
    items: rows.map((x) => ({ ...exitView(x as unknown as ExitRow, names), employee: brief(x.employee) })),
    total,
    page: q.page,
    pageSize: q.pageSize,
  };
}

// ---- daily job ---------------------------------------------------------------------------------------------------------

/**
 * Run once a day (a cron from D01; until then by hand or from the HR screen). Idempotent:
 * - ACTIVE privileges of anyone whose standing is not ok are written as SUSPENDED (CREDENTIAL_EXPIRED); HR and the
 *   person are told (BR-03, TC-05);
 * - expiry reminders at 90 / 30 / 7 days, each once;
 * - exits past their last working day are completed (sign-in off).
 */
export async function runDaily(meta: Meta) {
  const on = today();
  const windows = await getAppSetting('hr.credentialReminderDays');
  const window = Math.max(...windows);
  const hrMobiles = await getAppSetting('hr.mobiles');
  let privilegesSuspended = 0;
  let remindersSent = 0;
  let exitsCompleted = 0;

  const holders = await prisma.hrEmployee.findMany({
    where: { privileges: { some: { status: 'ACTIVE' } } },
    include: { credentials: true, privileges: { where: { status: 'ACTIVE' } } },
  });
  for (const e of holders) {
    const s = standingOf(e, e.credentials, on, window);
    if (s.ok) continue;
    await prisma.$transaction(async (tx) => {
      const res = await tx.hrPrivilege.updateMany({
        where: { employeeId: e.id, status: 'ACTIVE' },
        data: { status: 'SUSPENDED', suspendReason: s.reason, suspendedAt: new Date() },
      });
      privilegesSuspended += res.count;
      await audit(tx, {
        ...meta,
        action: 'privilege.auto_suspend',
        entity: 'hr_employee',
        entityId: e.id,
        after: { reason: s.reason, detail: s.detail, privileges: e.privileges.map((p) => p.code) },
      });
      for (const to of [e.mobile, ...hrMobiles]) {
        await notify(
          {
            channel: 'sms',
            to,
            template: 'hr.privileges_suspended',
            data: { empNo: e.empNo, name: e.name, detail: s.detail },
          },
          tx,
        );
      }
    });
  }

  const creds = await prisma.hrCredential.findMany({
    where: {
      status: 'VERIFIED',
      validTill: { gte: dbDay(on), lte: dbDay(addDays(on, window)) },
      employee: { status: { notIn: ['EXITED', 'ABSCONDED'] } },
    },
    include: { employee: { select: { empNo: true, name: true, mobile: true } } },
  });
  for (const c of creds) {
    const { daysLeft } = credentialState({ status: c.status, validTill: day(c.validTill!) }, on, window);
    const due = reminderDue(daysLeft, windows, c.remindedDays);
    if (due === null) continue;
    await prisma.$transaction(async (tx) => {
      await tx.hrCredential.update({ where: { id: c.id }, data: { remindedDays: due } });
      for (const to of [c.employee.mobile, ...hrMobiles]) {
        await notify(
          {
            channel: 'sms',
            to,
            template: 'hr.credential_expiring',
            data: {
              empNo: c.employee.empNo,
              name: c.employee.name,
              type: c.type,
              validTill: day(c.validTill!),
              daysLeft,
            },
          },
          tx,
        );
      }
    });
    remindersSent++;
  }

  const due = await prisma.hrExit.findMany({
    where: { status: 'INITIATED', lastWorkingDay: { lt: dbDay(on) } },
    select: { id: true },
  });
  for (const { id } of due) {
    await prisma.$transaction(async (tx) => {
      const x = await exitFor(tx, id);
      if (x.status === 'INITIATED') await completeExitTx(tx, x, meta);
    }, TX);
    exitsCompleted++;
  }

  const reviewsOverdue = await prisma.hrPrivilege.count({
    where: { status: 'ACTIVE', reviewDue: { lt: dbDay(on) } },
  });
  return { privilegesSuspended, remindersSent, exitsCompleted, reviewsOverdue };
}

// ---- self-service ------------------------------------------------------------------------------------------------------

/** The signed-in person's own HR record (no permission needed; 404 NOT_AN_EMPLOYEE when not linked). */
export async function getMe(userId: string) {
  const me = await employeeOfUser(userId);
  const full = await getEmployee(me.id);
  const on = today();
  const [balances, roster, leaveRequests, regs] = await Promise.all([
    leaveBalances(me.id),
    rosterOf(me.id, on, addDays(on, 13)),
    leaveRequestsOf(me.id),
    listRegularisations({ page: 1, pageSize: 20 }, me.id),
  ]);
  const {
    id,
    empNo,
    name,
    mobile,
    category,
    status,
    department,
    designation,
    grade,
    joinDate,
    hasLogin,
    standing,
    roles,
  } = full;
  return {
    employee: {
      id,
      empNo,
      name,
      mobile,
      category,
      status,
      department,
      designation,
      grade,
      joinDate,
      hasLogin,
      standing,
      roles,
    },
    credentials: full.credentials,
    privileges: full.privileges,
    balances,
    roster,
    leaveRequests,
    regularisations: regs.items,
  };
}

export async function myAttendance(userId: string, from: string, to: string) {
  const me = await employeeOfUser(userId);
  return attendanceFor([me.id], from, to);
}

export const myEmployeeId = async (userId: string) => (await employeeOfUser(userId)).id;
