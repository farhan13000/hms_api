// HR core (A23, spec M10) through the API: joining (onboarding checklist, council registration, the sign-in made /
// linked; TC-02 / TC-03), credential expiry suspending privileges and clinical work (TC-04 / TC-05), roster rules
// and publishing with an override (TC-06 / TC-07), swaps across grades (TC-08), punches and regularisation (BR-08),
// leave balance (TC-11), exit disabling the sign-in (TC-19), self-service and permissions.
import { randomInt } from 'node:crypto';
import { Router } from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createTestUser,
  ensureAuthSeed,
  keepFresh,
  loginAs,
  TEST_PASSWORD,
  type LoggedIn,
} from '../../../test/auth-helpers.js';
import { client, fails, ok, unique } from '../../../test/inpatient-fixtures.js';
import { makeApp } from '../../../test/make-app.js';
import { AppError } from '../../lib/errors.js';
import { prisma } from '../../lib/prisma.js';
import { addDays, dateIST, stringToDbDate } from '../../lib/time.js';
import { authRouter } from '../auth/routes.js';
import { ensureDefaultSeries } from '../numbering/service.js';
import { hrRouter } from './routes.js';
import { ensureHrDefaults } from './seed.js';
import { assertClinicallyActive } from './service.js';

const router = Router();
router.use(authRouter);
router.use(hrRouter);
const app = makeApp(router);
const { get, post, put, patch } = client(app);

type Employee = {
  id: string;
  empNo: string;
  status: string;
  hasLogin: boolean;
  pan: string | null;
  bankAccount: string | null;
  bankVerified: boolean;
  standing: { ok: boolean; reason: string | null };
  user: { id: string; username: string; isActive: boolean } | null;
  onboarding: { key: string; mandatory: boolean; done: boolean }[];
  credentials: { id: string; type: string; state: string; daysLeft: number | null }[];
  privileges: {
    id: string;
    code: string;
    status: string;
    suspendReason: string | null;
    reviewDue: string | null;
  }[];
  exit: { id: string; status: string; clearancePending: number } | null;
};
type Roster = {
  people: {
    id: string;
    days: { date: string; entryId: string | null; shiftCode: string | null; published: boolean }[];
  }[];
  drafts: number;
  violations: { rule: string; employeeId: string | null; date: string }[];
  lastPublish: { overrideReason: string | null; violations: number } | null;
};
type Balance = {
  leaveType: { code: string };
  available: number;
  used: number;
  pending: number;
  adjusted: number;
};
type Leave = { id: string; status: string; days: number };
type Attendance = {
  people: {
    id: string;
    days: { date: string; status: string; lateMinutes: number; punches: { source: string }[] }[];
  }[];
};

const today = dateIST();
const mobile = () => `9${String(randomInt(1e9)).padStart(9, '0')}`;
let hrx: LoggedIn; // HR executive
let mgmt: LoggedIn; // committee + MS
let nsupt: LoggedIn; // nursing superintendent: drafts and may override (WARD_SISTER + MANAGEMENT)
let hod: LoggedIn;
let nurse: LoggedIn; // no HR permission
let deptId: string;
let doctorId: string;

beforeAll(async () => {
  await ensureAuthSeed();
  await prisma.$transaction(
    async (tx) => {
      await ensureDefaultSeries(tx);
      await ensureHrDefaults(tx);
    },
    { maxWait: 10_000, timeout: 30_000 },
  );
  await prisma.setting.deleteMany({ where: { key: { startsWith: 'hr.' } } });
  const dep = await prisma.mastersDepartment.create({
    data: { code: `HR${randomInt(1e9)}`, name: 'HR test ward', type: 'CLINICAL' },
  });
  deptId = dep.id;
  const doc = await prisma.mastersDoctor.create({
    data: {
      code: `HR${randomInt(1e9)}`,
      name: 'Dr HR Test',
      departmentId: dep.id,
      consultationFee: 50_000n,
      followUpFee: 20_000n,
    },
  });
  doctorId = doc.id;
  const login = async (roles: string[]) => loginAs(app, await createTestUser({ roles }));
  [hrx, mgmt, nsupt, hod, nurse] = await Promise.all([
    login(['HR_EXECUTIVE']),
    login(['MANAGEMENT']),
    login(['WARD_SISTER', 'MANAGEMENT']),
    login(['HOD']),
    login(['NURSE']),
  ]);
}, 300_000);

beforeEach(async () => {
  await keepFresh(app, hrx, mgmt, nsupt, hod, nurse);
});

const newEmployee = async (extra: Record<string, unknown> = {}) =>
  ok<Employee>(
    await post(
      '/hr/employees',
      {
        name: unique('Staff '),
        mobile: mobile(),
        category: 'SUPPORT',
        designation: 'Ward assistant',
        departmentId: deptId,
        joinDate: today,
        ...extra,
      },
      hrx,
    ),
    201,
  );

const tickAll = async (e: Employee) => {
  for (const o of e.onboarding) await post(`/hr/employees/${e.id}/onboarding/${o.key}`, { done: true }, hrx);
};

const addReg = async (id: string, validTill: string) => {
  const e = ok<Employee>(
    await post(
      `/hr/employees/${id}/credentials`,
      { type: 'COUNCIL_REG', number: unique('REG'), issuingBody: 'State Medical Council', validTill },
      hrx,
    ),
    201,
  );
  const credId = e.credentials[0]!.id;
  return ok<Employee>(await post(`/hr/credentials/${credId}/verify`, { method: 'PORTAL' }, hrx));
};

/** On the rolls (PROBATION), optionally linked to an existing sign-in; clinical staff get a council registration. */
const joined = async (extra: Record<string, unknown> = {}, linkUserId?: string) => {
  const e = await newEmployee(extra);
  await tickAll(e);
  if (['DOCTOR', 'NURSE', 'CONSULTANT'].includes(String(extra.category)))
    await addReg(e.id, addDays(today, 400));
  const res = ok<{ employee: Employee }>(
    await post(`/hr/employees/${e.id}/join`, linkUserId ? { linkUserId } : {}, hrx),
  );
  return res.employee;
};

describe('joining (TC-02, TC-03)', () => {
  it('refused while onboarding is open or a clinician has no verified registration; then makes the sign-in', async () => {
    const e = await newEmployee({
      category: 'NURSE',
      designation: 'Staff nurse',
      roles: ['NURSE'],
      pan: 'abcde1234f',
      bankAccount: '123456789012',
      bankIfsc: 'SBIN0001234',
    });
    expect(e.empNo).toMatch(/^EMP\/\d{2}-\d{2}\/\d{5}$/);
    expect(e).toMatchObject({
      status: 'OFFERED',
      hasLogin: false,
      pan: 'XXXXXX234F',
      bankAccount: 'XXXXXXXX9012',
    });
    const username = `hr${randomInt(1e9)}`;

    fails(await post(`/hr/employees/${e.id}/join`, { username }, hrx), 422, 'ONBOARDING_INCOMPLETE');
    await tickAll(e);
    fails(await post(`/hr/employees/${e.id}/join`, { username }, hrx), 422, 'NO_COUNCIL_REG');
    // recorded but not verified yet: still no
    await post(
      `/hr/employees/${e.id}/credentials`,
      {
        type: 'COUNCIL_REG',
        number: unique('NUR'),
        issuingBody: 'Nursing Council',
        validTill: addDays(today, 365),
      },
      hrx,
    );
    fails(await post(`/hr/employees/${e.id}/join`, { username }, hrx), 422, 'NO_COUNCIL_REG');
    const reg = ok<Employee>(await get(`/hr/employees/${e.id}`, hrx)).credentials[0]!;
    ok(await post(`/hr/credentials/${reg.id}/verify`, { method: 'ORIGINAL' }, hrx));

    fails(
      await post(`/hr/employees/${e.id}/join`, { username, joinDate: addDays(today, 3) }, hrx),
      422,
      'JOIN_DATE_FUTURE',
    );
    const res = ok<{ employee: Employee; temporaryPassword: string }>(
      await post(`/hr/employees/${e.id}/join`, { username }, hrx),
    );
    expect(res.temporaryPassword).toEqual(expect.any(String));
    expect(res.employee).toMatchObject({
      status: 'PROBATION',
      hasLogin: true,
      user: { username, isActive: true },
    });
    const roles = await prisma.authUserRole.findMany({ where: { userId: res.employee.user!.id } });
    expect(roles.map((r) => r.roleCode)).toEqual(['NURSE']);
    fails(await post(`/hr/employees/${e.id}/join`, { username }, hrx), 409, 'ALREADY_JOINED');

    // the new sign-in works with the temporary password (and must change it)
    const login = await request(app).post('/auth/login').send({ username, password: res.temporaryPassword });
    expect(login.status).toBe(200);

    // a bank change clears "verified"
    ok(await patch(`/hr/employees/${e.id}`, { bankVerified: true }, hrx));
    const changed = ok<Employee>(await patch(`/hr/employees/${e.id}`, { bankAccount: '999988887777' }, hrx));
    expect(changed).toMatchObject({ bankVerified: false, bankAccount: 'XXXXXXXX7777' });
    // roles kept in step with the sign-in
    ok(
      await post(
        `/hr/employees/${e.id}/events`,
        { event: 'ROLES', effectiveOn: today, roles: ['WARD_SISTER'] },
        hrx,
      ),
    );
    const after = await prisma.authUserRole.findMany({ where: { userId: res.employee.user!.id } });
    expect(after.map((r) => r.roleCode)).toEqual(['WARD_SISTER']);
  });
});

describe('credentials and privileges (TC-04, TC-05, BR-03, BR-04)', () => {
  it('a lapsed council registration suspends privileges and clinical work; renewal + committee reinstate', async () => {
    const e = await joined({ category: 'DOCTOR', designation: 'Consultant surgeon', doctorId });
    const reg = e.credentials.find((c) => c.type === 'COUNCIL_REG')!;
    let emp = ok<Employee>(
      await post(`/hr/employees/${e.id}/privileges`, { code: 'PROC_LAP_CHOLE', level: 'INDEPENDENT' }, hrx),
      201,
    );
    const lap = emp.privileges.find((p) => p.code === 'PROC_LAP_CHOLE')!;
    // HR cannot grant (committee + MS only); a grant needs a review date
    fails(
      await post(`/hr/privileges/${lap.id}/decide`, { approve: true, reviewDue: addDays(today, 365) }, hrx),
      403,
      'PERMISSION_DENIED',
    );
    fails(await post(`/hr/privileges/${lap.id}/decide`, { approve: true }, mgmt), 422, 'VALIDATION_FAILED');
    emp = ok<Employee>(
      await post(`/hr/privileges/${lap.id}/decide`, { approve: true, reviewDue: addDays(today, 365) }, mgmt),
    );
    expect(emp.privileges.find((p) => p.id === lap.id)).toMatchObject({ status: 'ACTIVE' });
    expect(
      ok<{ allowed: boolean }>(
        await get(`/hr/privileges/check?doctorId=${doctorId}&code=PROC_LAP_CHOLE`, nurse),
      ).allowed,
    ).toBe(true);
    await assertClinicallyActive({ doctorId });

    // a second request waits while the registration lapses (time passes: valid till yesterday)
    emp = ok<Employee>(
      await post(`/hr/employees/${e.id}/privileges`, { code: 'NDPS', level: 'INDEPENDENT' }, hrx),
      201,
    );
    const ndps = emp.privileges.find((p) => p.code === 'NDPS')!;
    await prisma.hrCredential.update({
      where: { id: reg.id },
      data: { validTill: stringToDbDate(addDays(today, -1)) },
    });

    emp = ok<Employee>(await get(`/hr/employees/${e.id}`, hrx));
    expect(emp.standing).toMatchObject({ ok: false, reason: 'CREDENTIAL_EXPIRED' });
    expect(emp.credentials.find((c) => c.id === reg.id)).toMatchObject({ state: 'EXPIRED', daysLeft: -1 });
    // shown suspended at once, before the daily job writes it
    expect(emp.privileges.find((p) => p.id === lap.id)).toMatchObject({
      status: 'SUSPENDED',
      suspendReason: 'CREDENTIAL_EXPIRED',
    });
    expect(
      ok<{ allowed: boolean; reason: string }>(
        await get(`/hr/privileges/check?employeeId=${e.id}&code=PROC_LAP_CHOLE`, nurse),
      ),
    ).toMatchObject({
      allowed: false,
      reason: 'CREDENTIAL_EXPIRED',
    });
    await expect(assertClinicallyActive({ doctorId })).rejects.toBeInstanceOf(AppError);
    await expect(assertClinicallyActive({ doctorId })).rejects.toMatchObject({
      code: 'PRIVILEGES_SUSPENDED',
    });
    // TC-04: no grant on an expired registration
    fails(
      await post(`/hr/privileges/${ndps.id}/decide`, { approve: true, reviewDue: addDays(today, 365) }, mgmt),
      422,
      'CREDENTIAL_EXPIRED',
    );

    // the daily job writes the suspension and tells the person (TC-05); running it again changes nothing
    const before = await prisma.notifyMessage.count({ where: { template: 'hr.privileges_suspended' } });
    const run = ok<{ privilegesSuspended: number }>(await post('/hr/jobs/daily', {}, hrx));
    expect(run.privilegesSuspended).toBeGreaterThanOrEqual(1);
    expect(await prisma.hrPrivilege.findUnique({ where: { id: lap.id } })).toMatchObject({
      status: 'SUSPENDED',
      suspendReason: 'CREDENTIAL_EXPIRED',
    });
    expect(
      await prisma.notifyMessage.count({ where: { template: 'hr.privileges_suspended' } }),
    ).toBeGreaterThan(before);
    ok(await post('/hr/jobs/daily', {}, hrx));
    expect((await prisma.hrPrivilege.findUnique({ where: { id: lap.id } }))!.status).toBe('SUSPENDED');

    // reinstating needs a current registration; the renewal alone does not bring the privilege back
    fails(await post(`/hr/privileges/${lap.id}/reinstate`, {}, mgmt), 422, 'CREDENTIAL_EXPIRED');
    emp = await addReg(e.id, addDays(today, 5 * 365));
    expect(emp.standing.ok).toBe(true);
    expect(emp.privileges.find((p) => p.id === lap.id)!.status).toBe('SUSPENDED');
    emp = ok<Employee>(
      await post(`/hr/privileges/${lap.id}/reinstate`, { note: 'Renewed registration seen' }, mgmt),
    );
    expect(emp.privileges.find((p) => p.id === lap.id)!.status).toBe('ACTIVE');
    await assertClinicallyActive({ doctorId });
  }, 180_000);

  it('expiry reminders at 90 / 30 / 7 days go once; the expiring list drops a renewed credential', async () => {
    const e = await joined({ category: 'NURSE', designation: 'Staff nurse' });
    const reg = e.credentials.find((c) => c.type === 'COUNCIL_REG')!;
    await prisma.hrCredential.update({
      where: { id: reg.id },
      data: { validTill: stringToDbDate(addDays(today, 20)) },
    });
    const list = ok<{ id: string; state: string }[]>(await get('/hr/credentials/expiring?days=30', hrx));
    expect(list.find((c) => c.id === reg.id)).toMatchObject({ state: 'EXPIRING' });
    ok(await post('/hr/jobs/daily', {}, hrx));
    expect((await prisma.hrCredential.findUnique({ where: { id: reg.id } }))!.remindedDays).toBe(30);
    const sent = await prisma.notifyMessage.count({ where: { template: 'hr.credential_expiring' } });
    ok(await post('/hr/jobs/daily', {}, hrx));
    expect(await prisma.notifyMessage.count({ where: { template: 'hr.credential_expiring' } })).toBe(sent);
    await addReg(e.id, addDays(today, 3 * 365));
    const after = ok<{ id: string }[]>(await get('/hr/credentials/expiring?days=30', hrx));
    expect(after.some((c) => c.id === reg.id)).toBe(false);
  });
});

describe('roster (TC-06, TC-07, TC-08)', () => {
  // a Monday-Sunday week well ahead, so every day is in the future
  const monday = (() => {
    const d = addDays(today, 21);
    const wd = new Date(`${d}T00:00:00Z`).getUTCDay();
    return addDays(d, (8 - wd) % 7);
  })();
  const day = (i: number) => addDays(monday, i);

  it('N then M breaks the rest rule; coverage gaps; publish needs an override reason from the superintendent', async () => {
    const dept = await prisma.mastersDepartment.create({
      data: { code: `RS${randomInt(1e9)}`, name: 'Roster ward', type: 'CLINICAL' },
    });
    const a = await joined({
      category: 'NURSE',
      designation: 'Staff nurse',
      grade: 'N1',
      departmentId: dept.id,
    });
    const b = await joined({
      category: 'NURSE',
      designation: 'Staff nurse',
      grade: 'N1',
      departmentId: dept.id,
    });
    const c = await joined({
      category: 'NURSE',
      designation: 'Senior sister',
      grade: 'N3',
      departmentId: dept.id,
    });
    ok(
      await put(
        '/hr/roster/requirements',
        { departmentId: dept.id, items: [{ shiftCode: 'M', category: 'NURSE', minStaff: 2 }] },
        nsupt,
      ),
    );

    let r = ok<Roster>(
      await put(
        '/hr/roster',
        {
          departmentId: dept.id,
          entries: [
            { employeeId: a.id, date: day(0), shiftCode: 'N' },
            { employeeId: a.id, date: day(1), shiftCode: 'M' }, // no rest after the night (TC-06)
            { employeeId: b.id, date: day(0), shiftCode: 'M' },
            { employeeId: c.id, date: day(0), shiftCode: 'M' },
            { employeeId: b.id, date: day(1), shiftCode: 'M' },
            { employeeId: c.id, date: day(1), shiftCode: 'E' },
          ],
        },
        hod,
      ),
    );
    expect(r.drafts).toBe(6);
    const range = `departmentId=${dept.id}&from=${day(0)}&to=${day(1)}`;
    r = ok<Roster>(await get(`/hr/roster?${range}`, hod));
    expect(r.violations.map((v) => [v.rule, v.employeeId, v.date])).toEqual([['REST', a.id, day(1)]]);

    // a day short of staff (TC-07): b moves to E on day 1 → M has only a
    ok<Roster>(
      await put(
        '/hr/roster',
        { departmentId: dept.id, entries: [{ employeeId: b.id, date: day(1), shiftCode: 'E' }] },
        hod,
      ),
    );
    r = ok<Roster>(await get(`/hr/roster?${range}`, hod));
    expect(r.violations.map((v) => v.rule).sort()).toEqual(['COVERAGE', 'REST']);

    const body = { departmentId: dept.id, from: day(0), to: day(1) };
    const refused = fails(await post('/hr/roster/publish', body, hod), 422, 'ROSTER_RULE');
    expect(refused.errors?.length).toBe(2);
    fails(
      await post('/hr/roster/publish', { ...body, overrideReason: 'Short staffed this week' }, hod),
      403,
      'OVERRIDE_NOT_ALLOWED',
    );
    r = ok<Roster>(
      await post('/hr/roster/publish', { ...body, overrideReason: 'Short staffed this week' }, nsupt),
    );
    expect(r.drafts).toBe(0);
    expect(r.lastPublish).toMatchObject({ overrideReason: 'Short staffed this week', violations: 2 });

    // a published day changes only with a reason, and becomes a draft again
    fails(
      await put(
        '/hr/roster',
        { departmentId: dept.id, entries: [{ employeeId: a.id, date: day(1), shiftCode: 'OFF' }] },
        hod,
      ),
      422,
      'REASON_REQUIRED',
    );
    r = ok<Roster>(
      await put(
        '/hr/roster',
        {
          departmentId: dept.id,
          entries: [{ employeeId: a.id, date: day(1), shiftCode: 'OFF' }],
          reason: 'Fix the rest rule',
        },
        hod,
      ),
    );
    expect(r.drafts).toBe(1);
    // the nurse sees nothing of it
    fails(await get(`/hr/roster?${range}`, nurse), 403, 'PERMISSION_DENIED');

    // TC-08: a staff nurse cannot swap with a senior sister; two staff nurses can (b is off the day after, so taking
    // a's night breaks no rule)
    ok(
      await put(
        '/hr/roster',
        {
          departmentId: dept.id,
          entries: [{ employeeId: b.id, date: day(1), shiftCode: 'OFF' }],
          reason: 'Rest day',
        },
        hod,
      ),
    );
    const grid = ok<Roster>(await get(`/hr/roster?${range}`, hod));
    const entry = (emp: string, i: number) => grid.people.find((p) => p.id === emp)!.days[i]!.entryId!;
    fails(
      await post(
        '/hr/roster/swaps',
        { entryAId: entry(b.id, 0), entryBId: entry(c.id, 0), reason: 'Family function' },
        hod,
      ),
      422,
      'SWAP_GRADE_MISMATCH',
    );
    const swap = ok<{ id: string; status: string }>(
      await post(
        '/hr/roster/swaps',
        { entryAId: entry(a.id, 0), entryBId: entry(b.id, 0), reason: 'Family function' },
        hod,
      ),
      201,
    );
    fails(
      await post(
        '/hr/roster/swaps',
        { entryAId: entry(a.id, 0), entryBId: entry(b.id, 0), reason: 'Again' },
        hod,
      ),
      409,
      'SWAP_PENDING',
    );
    expect(
      ok<{ status: string }>(await post(`/hr/roster/swaps/${swap.id}/decide`, { approve: true }, hod)).status,
    ).toBe('APPROVED');
    const swapped = ok<Roster>(await get(`/hr/roster?${range}`, hod));
    const code = (emp: string, i: number) => swapped.people.find((p) => p.id === emp)!.days[i]!.shiftCode;
    expect([code(a.id, 0), code(b.id, 0)]).toEqual(['M', 'N']);
  }, 300_000);
});

describe('attendance (BR-08)', () => {
  it('punches stored once, day status from roster + punches, a missed punch regularised by someone else', async () => {
    const e = await joined({ category: 'SUPPORT', designation: 'Housekeeping' });
    const d = addDays(today, -1);
    ok(
      await put(
        '/hr/roster',
        { departmentId: deptId, entries: [{ employeeId: e.id, date: d, shiftCode: 'G' }] },
        hrx,
      ),
    );
    const at = (hhmm: string) => new Date(`${d}T${hhmm}:00+05:30`).toISOString();
    // G is 09:00-17:00: in at 09:25 (late), no out punch
    const batch = {
      punches: [
        { empNo: e.empNo, at: at('09:25'), deviceId: 'GATE-1' },
        { empNo: 'EMP/XX/0', at: at('09:00') },
      ],
    };
    expect(ok(await post('/hr/attendance/punches', batch, hrx))).toEqual({
      added: 1,
      duplicates: 0,
      unknown: ['EMP/XX/0'],
      errors: [],
    });
    expect(ok(await post('/hr/attendance/punches', batch, hrx))).toMatchObject({ added: 0, duplicates: 1 });
    // the CSV export of the same device adds nothing new either
    const csv = await request(app)
      .post('/hr/attendance/import')
      .set('Authorization', `Bearer ${hrx.accessToken}`)
      .set('Content-Type', 'text/csv')
      .send(`code,time\n${e.empNo},${d} 09:25\n`);
    expect(csv.status).toBe(200);
    expect(csv.body).toMatchObject({ added: 0, duplicates: 1 });

    const q = `/hr/attendance?employeeId=${e.id}&from=${d}&to=${d}`;
    let att = ok<Attendance>(await get(q, hrx));
    expect(att.people[0]!.days[0]).toMatchObject({ status: 'MISSED_PUNCH' });

    const reg = ok<{ id: string; status: string }>(
      await post(
        `/hr/employees/${e.id}/regularisations`,
        { date: d, outAt: at('17:10'), reason: 'Device was down at exit' },
        hrx,
      ),
      201,
    );
    fails(
      await post(
        `/hr/employees/${e.id}/regularisations`,
        { date: d, outAt: at('17:10'), reason: 'Again please' },
        hrx,
      ),
      409,
      'REGULARISATION_PENDING',
    );
    fails(await post(`/hr/regularisations/${reg.id}/decide`, { approve: true }, hrx), 409, 'SELF_APPROVAL');
    const other = await loginAs(app, await createTestUser({ roles: ['HR_EXECUTIVE'] }));
    ok(await post(`/hr/regularisations/${reg.id}/decide`, { approve: true }, other));
    att = ok<Attendance>(await get(q, hrx));
    expect(att.people[0]!.days[0]).toMatchObject({ status: 'PRESENT', lateMinutes: 25 });
    expect(att.people[0]!.days[0]!.punches.map((p) => p.source)).toEqual(['DEVICE', 'REGULARISATION']);
    // no API edits or deletes a punch (BR-08)
    const punch = await prisma.hrPunch.findFirstOrThrow({ where: { employeeId: e.id } });
    expect(
      (
        await request(app)
          .delete(`/hr/attendance/punches/${punch.id}`)
          .set('Authorization', `Bearer ${hrx.accessToken}`)
      ).status,
    ).toBe(404);
  });
});

describe('leave (TC-11) and self-service', () => {
  it('apply within the balance; LEAVE_BALANCE when short; approval by someone else; cancel; LOP unlimited', async () => {
    const user = await createTestUser({ roles: ['NURSE'] });
    const e = await joined({ category: 'SUPPORT', designation: 'Ward assistant' }, user.id);
    const me = await loginAs(app, user);
    const types = ok<{ id: string; code: string }[]>(await get('/hr/leave-types', me));
    const CO = types.find((t) => t.code === 'CO')!.id;
    const LOP = types.find((t) => t.code === 'LOP')!.id;
    // two weekdays in one calendar year, a few days ahead
    const base = today.slice(5) > '12-10' ? `${Number(today.slice(0, 4)) + 1}-01-12` : addDays(today, 5);
    const year = Number(base.slice(0, 4));
    const d1 = base;
    const d2 = addDays(base, 1);

    // comp-off earned: 1.5 days
    const bal = ok<Balance[]>(
      await post(
        `/hr/employees/${e.id}/leave-adjustments`,
        { leaveTypeId: CO, year, days: 1.5, reason: 'Worked on a holiday' },
        hrx,
      ),
    );
    expect(bal.find((b) => b.leaveType.code === 'CO')).toMatchObject({ adjusted: 1.5, available: 1.5 });

    fails(
      await post('/hr/me/leave', { leaveTypeId: CO, from: d1, to: d2, reason: 'Family visit' }, me),
      422,
      'LEAVE_BALANCE',
    );
    const first = ok<Leave>(
      await post('/hr/me/leave', { leaveTypeId: CO, from: d1, to: d1, reason: 'Family visit' }, me),
      201,
    );
    expect(first).toMatchObject({ status: 'PENDING', days: 1 });
    const half = ok<Leave>(
      await post(
        '/hr/me/leave',
        { leaveTypeId: CO, from: d2, to: d2, halfDay: true, reason: 'Bank work' },
        me,
      ),
      201,
    );
    expect(half.days).toBe(0.5);
    // pending counts: nothing left
    fails(
      await post(
        '/hr/me/leave',
        { leaveTypeId: CO, from: addDays(d2, 1), to: addDays(d2, 1), halfDay: true, reason: 'More' },
        me,
      ),
      422,
      'LEAVE_BALANCE',
    );
    fails(
      await post('/hr/me/leave', { leaveTypeId: LOP, from: d1, to: d1, reason: 'Clash' }, me),
      409,
      'LEAVE_OVERLAP',
    );

    // the employee cannot approve; the HOD can
    fails(await post(`/hr/leave/${first.id}/decide`, { approve: true }, me), 403, 'PERMISSION_DENIED');
    expect(ok<Leave>(await post(`/hr/leave/${first.id}/decide`, { approve: true }, hod)).status).toBe(
      'APPROVED',
    );
    // the leave may fall in next year: read that year's balances (/hr/me shows the current year)
    const coOf = async () =>
      ok<Balance[]>(await get(`/hr/employees/${e.id}/leave-balances?year=${year}`, hrx)).find(
        (b) => b.leaveType.code === 'CO',
      );
    expect(await coOf()).toMatchObject({
      used: 1,
      pending: 0.5,
      available: 0,
    });

    expect(ok<Leave>(await post(`/hr/leave/${half.id}/cancel`, { reason: 'Not needed' }, me)).status).toBe(
      'CANCELLED',
    );
    const mine = ok<{ leaveRequests: Leave[] }>(await get('/hr/me', me));
    expect(await coOf()).toMatchObject({
      used: 1,
      pending: 0,
      available: 0.5,
    });
    expect(mine.leaveRequests.map((l) => l.status).sort()).toEqual(['APPROVED', 'CANCELLED']);

    // LOP needs no balance
    ok(
      await post(
        '/hr/me/leave',
        { leaveTypeId: LOP, from: addDays(d2, 2), to: addDays(d2, 6), reason: 'Long travel' },
        me,
      ),
      201,
    );
    // a debit cannot go below zero
    fails(
      await post(
        `/hr/employees/${e.id}/leave-adjustments`,
        { leaveTypeId: CO, year, days: -1, reason: 'Correction' },
        hrx,
      ),
      422,
      'LEAVE_BALANCE',
    );
  }, 180_000);

  it('someone without an HR record gets NOT_AN_EMPLOYEE; HR screens need hr.view', async () => {
    fails(await get('/hr/me', nurse), 404, 'NOT_AN_EMPLOYEE');
    fails(await get('/hr/employees', nurse), 403, 'PERMISSION_DENIED');
    fails(await post('/hr/employees', { name: 'X' }, nurse), 403, 'PERMISSION_DENIED');
  });
});

describe('exit (TC-19)', () => {
  it('completing an exit disables the sign-in, revokes privileges and removes later shifts', async () => {
    const user = await createTestUser({ roles: ['DOCTOR'] });
    const e = await joined({ category: 'DOCTOR', designation: 'Registrar' }, user.id);
    const session = await loginAs(app, user);
    const emp = ok<Employee>(
      await post(`/hr/employees/${e.id}/privileges`, { code: 'PRESCRIBE', level: 'INDEPENDENT' }, hrx),
      201,
    );
    await post(
      `/hr/privileges/${emp.privileges[0]!.id}/decide`,
      { approve: true, reviewDue: addDays(today, 365) },
      mgmt,
    );
    ok(
      await put(
        '/hr/roster',
        { departmentId: deptId, entries: [{ employeeId: e.id, date: addDays(today, 3), shiftCode: 'M' }] },
        hrx,
      ),
    );

    let x = ok<Employee>(
      await post(
        `/hr/employees/${e.id}/exit`,
        {
          type: 'RESIGNATION',
          noticeDate: today,
          lastWorkingDay: addDays(today, 5),
          reason: 'Higher studies',
        },
        hrx,
      ),
      201,
    );
    expect(x).toMatchObject({ status: 'NOTICE', exit: { status: 'INITIATED', clearancePending: 5 } });
    fails(await post(`/hr/exits/${x.exit!.id}/complete`, {}, hrx), 409, 'EXIT_NOT_DUE');
    x = ok<Employee>(await post(`/hr/exits/${x.exit!.id}/clearance/it`, { cleared: true }, hrx));
    expect(x.exit!.clearancePending).toBe(4);

    // the last working day moves to today (the person leaves early)
    await prisma.hrExit.update({
      where: { id: x.exit!.id },
      data: { lastWorkingDay: stringToDbDate(today) },
    });
    x = ok<Employee>(await post(`/hr/exits/${x.exit!.id}/complete`, {}, hrx));
    expect(x).toMatchObject({ status: 'EXITED', user: { isActive: false }, exit: { status: 'COMPLETED' } });
    expect(x.privileges.every((p) => p.status === 'REVOKED')).toBe(true);
    expect(await prisma.hrRosterEntry.count({ where: { employeeId: e.id } })).toBe(0);
    // signed out everywhere: refresh fails, a new sign-in is refused
    const refresh = await request(app)
      .post('/auth/refresh')
      .set('X-Forwarded-For', session.ip)
      .set('Cookie', `hms_rt=${encodeURIComponent(session.refreshToken)}`);
    expect(refresh.status).toBe(401);
    const login = await request(app)
      .post('/auth/login')
      .send({ username: user.username, password: TEST_PASSWORD });
    expect(login.status).toBe(403);
    expect((login.body as { code: string }).code).toBe('ACCOUNT_INACTIVE');
  }, 180_000);
});
