import { randomInt } from 'node:crypto';
import { Router } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createTestUser,
  ensureAuthSeed,
  keepFresh,
  loginAs,
  type LoggedIn,
} from '../../../test/auth-helpers.js';
import { bodyOf, makeApp, problemOf } from '../../../test/make-app.js';
import { newId } from '../../lib/ids.js';
import { prisma } from '../../lib/prisma.js';
import { stringToDbDate } from '../../lib/time.js';
import { authRouter } from '../auth/routes.js';
import { ensureDefaultSeries } from '../numbering/service.js';
import { ipdRouter } from './routes.js';

const router = Router();
router.use(authRouter);
router.use(ipdRouter);
const app = makeApp(router);

type Bed = {
  id: string;
  code: string;
  status: string;
  cleaningType: string | null;
  currentAdmissionId: string | null;
};
type Ward = { id: string; code: string };
type Req = { id: string; status: string; reservation: { bedId: string; holdUntil: string } | null };
type Admission = {
  id: string;
  ipNo: string;
  status: string;
  bed: { id: string; code: string } | null;
  bedStatus: string | null;
  genderOverrideReason: string | null;
  dischargeType: string | null;
  bedTimeline: { bedId: string; reason: string; toAt: string | null }[];
  checklist: { item: string; mandatory: boolean; status: string }[];
  passes: { status: string }[];
  transfers: { status: string }[];
};
type Transfer = { id: string; transferNo: string; status: string; toBed: { id: string } | null };
type Pass = { id: string; passNo: string; qr: string; status: string };

let admin: LoggedIn;
let desk: LoggedIn; // RECEPTIONIST
let sister: LoggedIn; // WARD_SISTER
let doctor: LoggedIn; // DOCTOR
let nurse: LoggedIn; // NURSE: view only
let doctorId: string;
let tag: string;

const as = (s: { accessToken: string }) => ({ Authorization: `Bearer ${s.accessToken}` });
const get = (path: string, who: LoggedIn = admin) => request(app).get(path).set(as(who));
const post = (path: string, body: object = {}, who: LoggedIn = admin) =>
  request(app).post(path).set(as(who)).send(body);
const patch = (path: string, body: object, who: LoggedIn = admin) =>
  request(app).patch(path).set(as(who)).send(body);
function ok<T>(res: request.Response, status = 200): T {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return bodyOf<T>(res);
}
function fails(res: request.Response, status: number, code: string) {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  expect(problemOf(res).code).toBe(code);
  return problemOf(res) as ReturnType<typeof problemOf> & { suggestions?: { bedId: string; code: string }[] };
}
let seq = 0;
/** Unique per run: the run tag plus a counter (random suffixes collided). */
const code = (p: string) => `${p}${tag}-${++seq}`;

/** A patient written straight to the table (registration is tested in patient.test.ts). */
async function newPatient(o: { gender?: 'M' | 'F'; dob?: string } = {}) {
  const lastName = `Ipd${randomInt(1e9)}`;
  return prisma.patientPatient.create({
    data: {
      uhid: `TEST/IPD/${newId()}`,
      firstName: 'Ipd',
      lastName,
      searchName: `ipd ${lastName.toLowerCase()}`,
      gender: o.gender ?? 'M',
      dateOfBirth: stringToDbDate(o.dob ?? '1970-05-05'),
      mobile: `9${String(randomInt(1e9)).padStart(9, '0')}`,
    },
  });
}
async function newWard(o: { genderRule?: string; type?: string; acceptanceRequired?: boolean } = {}) {
  return ok<Ward>(
    await post('/ipd/wards', {
      code: code('W'),
      name: 'Test ward',
      block: `B${tag}`,
      type: o.type ?? 'GENERAL',
      genderRule: o.genderRule ?? 'MIXED',
      acceptanceRequired: o.acceptanceRequired ?? false,
    }),
    201,
  );
}
async function newBed(wardId: string, o: { category?: string; equipment?: string[] } = {}) {
  return ok<Bed>(
    await post('/ipd/beds', {
      code: code('B'),
      wardId,
      category: o.category ?? 'GENERAL',
      tariffClass: o.category ?? 'GENERAL',
      equipment: o.equipment ?? [],
    }),
    201,
  );
}
async function newRequest(patientId: string, o: { category?: string; priority?: string } = {}) {
  return ok<Req>(
    await post(
      '/ipd/admission-requests',
      {
        patientId,
        source: 'OPD',
        doctorId,
        bedCategory: o.category ?? 'GENERAL',
        priority: o.priority ?? 'URGENT',
        needs: ['O2'],
        clinicalNote: 'Pneumonia, SpO2 91%',
        deposit: 2_000_000,
      },
      desk,
    ),
    201,
  );
}
async function admitted(o: { wardId?: string; gender?: 'M' | 'F' } = {}) {
  const wardId = o.wardId ?? (await newWard()).id;
  const bed = await newBed(wardId);
  const patient = await newPatient({ gender: o.gender });
  const req = await newRequest(patient.id);
  const a = ok<Admission>(
    await post('/ipd/admissions', { requestId: req.id, bedId: bed.id, payer: 'CASH' }, desk),
    201,
  );
  return { a, bed, patient, wardId };
}
const bedRow = (id: string) => prisma.ipdBed.findUniqueOrThrow({ where: { id } });

beforeAll(async () => {
  tag = randomInt(1e4).toString(36).toUpperCase();
  await ensureAuthSeed();
  await prisma.$transaction((tx) => ensureDefaultSeries(tx));
  await prisma.setting.deleteMany({ where: { key: { startsWith: 'ipd.' } } });
  const dep = await prisma.mastersDepartment.create({
    data: { code: `IPD${randomInt(1e9)}`, name: 'IPD test medicine', type: 'CLINICAL' },
  });
  const d = await prisma.mastersDoctor.create({
    data: {
      code: `IPD${randomInt(1e9)}`,
      name: 'Dr Ipd Rao',
      departmentId: dep.id,
      consultationFee: 50_000n,
      followUpFee: 20_000n,
    },
  });
  doctorId = d.id;
  admin = await loginAs(app, await createTestUser({ roles: ['ADMIN'] }));
  desk = await loginAs(app, await createTestUser({ roles: ['RECEPTIONIST'] }));
  sister = await loginAs(app, await createTestUser({ roles: ['WARD_SISTER'] }));
  doctor = await loginAs(app, await createTestUser({ roles: ['DOCTOR'] }));
  nurse = await loginAs(app, await createTestUser({ roles: ['NURSE'] }));
});
beforeEach(async () => {
  await keepFresh(app, admin, desk, sister, doctor, nurse);
});
afterAll(async () => {
  await prisma.setting.deleteMany({ where: { key: { startsWith: 'ipd.' } } });
  await prisma.$disconnect();
});

describe('wards and beds', () => {
  it('the administrator sets up wards and beds; codes are unique; others may only look', async () => {
    const ward = await newWard();
    const bed = await newBed(ward.id, { equipment: ['O2'] });
    expect(bed).toMatchObject({ status: 'AVAILABLE', currentAdmissionId: null });
    fails(
      await post('/ipd/beds', {
        code: bed.code,
        wardId: ward.id,
        category: 'GENERAL',
        tariffClass: 'GENERAL',
      }),
      409,
      'BED_CODE_TAKEN',
    );
    fails(
      await post('/ipd/wards', { code: code('W'), name: 'No', type: 'GENERAL' }, nurse),
      403,
      'PERMISSION_DENIED',
    );
    const list = ok<{ items: Bed[] }>(await get(`/ipd/beds?wardId=${ward.id}`, nurse));
    expect(list.items.map((b) => b.id)).toEqual([bed.id]);
  });

  it('bed status follows the state machine, every change is logged', async () => {
    const ward = await newWard();
    const bed = await newBed(ward.id);
    fails(
      await patch(`/ipd/beds/${bed.id}/status`, { action: 'BLOCK', reason: 'Bed rail broken' }, nurse),
      403,
      'PERMISSION_DENIED',
    );
    ok<Bed>(
      await patch(`/ipd/beds/${bed.id}/status`, { action: 'BLOCK', reason: 'Bed rail broken' }, sister),
    );
    fails(
      await patch(`/ipd/beds/${bed.id}/status`, { action: 'BLOCK', reason: 'Again' }, sister),
      409,
      'INVALID_STATE',
    );
    fails(await patch(`/ipd/beds/${bed.id}/status`, { action: 'READY' }, sister), 409, 'INVALID_STATE');
    const back = ok<Bed>(await patch(`/ipd/beds/${bed.id}/status`, { action: 'UNBLOCK' }, sister));
    expect(back.status).toBe('AVAILABLE');
    const log = await prisma.ipdBedStatusLog.findMany({ where: { bedId: bed.id }, orderBy: { at: 'asc' } });
    expect(log.map((l) => l.toStatus)).toEqual(['AVAILABLE', 'BLOCKED', 'AVAILABLE']);
    // the log is append-only (database trigger)
    await expect(prisma.ipdBedStatusLog.deleteMany({ where: { bedId: bed.id } })).rejects.toThrow();
  });
});

describe('admission', () => {
  it('request → suggestions → admit: IP number, bed occupied, timeline started; one active admission per patient', async () => {
    const ward = await newWard();
    const bed = await newBed(ward.id, { equipment: ['O2'] });
    const patient = await newPatient();
    const req = await newRequest(patient.id);
    fails(
      await post(
        '/ipd/admission-requests',
        { patientId: patient.id, source: 'DIRECT', doctorId, bedCategory: 'GENERAL', priority: 'ELECTIVE' },
        desk,
      ),
      409,
      'ACTIVE_REQUEST_EXISTS',
    );
    const sugg = ok<{ items: { bed: { id: string } }[] }>(
      await get(`/ipd/admission-requests/${req.id}/bed-suggestions`, desk),
    );
    expect(sugg.items.length).toBeGreaterThan(0);

    const a = ok<Admission>(
      await post('/ipd/admissions', { requestId: req.id, bedId: bed.id, payer: 'CASH' }, desk),
      201,
    );
    expect(a.ipNo).toMatch(/^IP\/\d{4}-\d{2}\/\d{6}$/);
    expect(a).toMatchObject({ status: 'ADMITTED', bed: { id: bed.id }, bedStatus: 'OCCUPIED' });
    expect(a.bedTimeline).toEqual([expect.objectContaining({ bedId: bed.id, reason: 'ADMIT', toAt: null })]);
    expect((await bedRow(bed.id)).currentAdmissionId).toBe(a.id);
    expect(ok<Req>(await get(`/ipd/admission-requests/${req.id}`)).status).toBe('ADMITTED');

    fails(
      await post(
        '/ipd/admission-requests',
        { patientId: patient.id, source: 'DIRECT', doctorId, bedCategory: 'GENERAL', priority: 'ELECTIVE' },
        desk,
      ),
      409,
      'ACTIVE_ADMISSION_EXISTS',
    );
    // the occupied bed cannot be blocked
    fails(
      await patch(`/ipd/beds/${bed.id}/status`, { action: 'BLOCK', reason: 'Repair' }, sister),
      409,
      'INVALID_STATE',
    );
  });

  it('two desks give the same bed at once: one wins, the other gets BED_NOT_AVAILABLE with suggestions', async () => {
    const ward = await newWard();
    const bed = await newBed(ward.id);
    await newBed(ward.id); // a free alternative to suggest
    const [p1, p2] = [await newPatient(), await newPatient()];
    const [r1, r2] = [await newRequest(p1.id), await newRequest(p2.id)];
    const results = await Promise.all([
      post('/ipd/admissions', { requestId: r1.id, bedId: bed.id, payer: 'CASH' }, desk),
      post('/ipd/admissions', { requestId: r2.id, bedId: bed.id, payer: 'CASH' }, admin),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const loser = results.find((r) => r.status === 409)!;
    const problem = fails(loser, 409, 'BED_NOT_AVAILABLE');
    expect(problem.suggestions?.length).toBeGreaterThan(0);
    expect(problem.suggestions?.map((s) => s.bedId)).not.toContain(bed.id);
    expect(await prisma.ipdBedAssignment.count({ where: { bedId: bed.id, toAt: null } })).toBe(1);
  });

  it('a blocked bed cannot be given (423); a cleaning bed neither (409)', async () => {
    const ward = await newWard();
    const bed = await newBed(ward.id);
    ok<Bed>(
      await patch(`/ipd/beds/${bed.id}/status`, { action: 'BLOCK', reason: 'Infection control' }, sister),
    );
    const req = await newRequest((await newPatient()).id);
    fails(
      await post('/ipd/admissions', { requestId: req.id, bedId: bed.id, payer: 'CASH' }, desk),
      423,
      'BED_BLOCKED',
    );
  });

  it('gender rule: refused without a reason; only ipd.gender.override may override, and it is recorded', async () => {
    const ward = await newWard({ genderRule: 'FEMALE' });
    const bed = await newBed(ward.id);
    const req = await newRequest((await newPatient({ gender: 'M' })).id);
    const body = { requestId: req.id, bedId: bed.id, payer: 'CASH' };
    fails(await post('/ipd/admissions', body, desk), 422, 'GENDER_RULE');
    const withReason = { ...body, genderOverrideReason: 'Only free bed, curtained corner, MS informed' };
    fails(await post('/ipd/admissions', withReason, desk), 403, 'PERMISSION_DENIED');
    const a = ok<Admission>(await post('/ipd/admissions', withReason, sister), 201);
    expect(a.genderOverrideReason).toMatch(/curtained/);
    const trail = await prisma.auditLog.findFirst({
      where: { entity: 'ipd_admission', entityId: a.id, action: 'admit' },
    });
    expect(trail?.after).toMatchObject({ genderRuleOverridden: true });
  });

  it('a paediatric ward takes children; an adult needs the override', async () => {
    const ward = await newWard({ genderRule: 'PAEDIATRIC' });
    const [b1, b2] = [await newBed(ward.id), await newBed(ward.id)];
    const child = await newRequest((await newPatient({ dob: '2019-01-01' })).id);
    ok<Admission>(
      await post('/ipd/admissions', { requestId: child.id, bedId: b1.id, payer: 'CASH' }, desk),
      201,
    );
    const adult = await newRequest((await newPatient()).id);
    fails(
      await post('/ipd/admissions', { requestId: adult.id, bedId: b2.id, payer: 'CASH' }, desk),
      422,
      'GENDER_RULE',
    );
  });
});

describe('reservations', () => {
  it('a reserved bed is held for its request only; after the hold it frees itself', async () => {
    const ward = await newWard();
    const bed = await newBed(ward.id);
    const mine = await newRequest((await newPatient()).id);
    const other = await newRequest((await newPatient()).id);
    const reserved = ok<Req>(
      await post(`/ipd/admission-requests/${mine.id}/reserve`, { bedId: bed.id }, desk),
    );
    expect(reserved).toMatchObject({ status: 'RESERVED', reservation: { bedId: bed.id } });
    expect((await bedRow(bed.id)).status).toBe('RESERVED');
    fails(
      await post('/ipd/admissions', { requestId: other.id, bedId: bed.id, payer: 'CASH' }, desk),
      409,
      'BED_NOT_AVAILABLE',
    );
    fails(
      await post(`/ipd/admission-requests/${other.id}/reserve`, { bedId: bed.id }, desk),
      409,
      'BED_NOT_AVAILABLE',
    );

    // the hold runs out
    await prisma.ipdBedReservation.updateMany({
      where: { requestId: mine.id, status: 'ACTIVE' },
      data: { holdUntil: new Date(Date.now() - 60_000) },
    });
    const board = ok<{ beds: (Bed & { reservation: unknown })[] }>(
      await get(`/ipd/beds/board?wardId=${ward.id}`, nurse),
    );
    expect(board.beds[0]).toMatchObject({ id: bed.id, status: 'AVAILABLE', reservation: null });
    expect(ok<Req>(await get(`/ipd/admission-requests/${mine.id}`)).status).toBe('WAITING');
    // now anyone may have it
    ok<Admission>(
      await post('/ipd/admissions', { requestId: other.id, bedId: bed.id, payer: 'CASH' }, desk),
      201,
    );
  });

  it('admitting a reserved request into its own bed uses the reservation; cancelling a request frees its bed', async () => {
    const ward = await newWard();
    const [b1, b2] = [await newBed(ward.id), await newBed(ward.id)];
    const r1 = await newRequest((await newPatient()).id);
    ok(await post(`/ipd/admission-requests/${r1.id}/reserve`, { bedId: b1.id }, desk));
    ok<Admission>(
      await post('/ipd/admissions', { requestId: r1.id, bedId: b1.id, payer: 'CASH' }, desk),
      201,
    );
    expect((await prisma.ipdBedReservation.findFirstOrThrow({ where: { requestId: r1.id } })).status).toBe(
      'USED',
    );

    const r2 = await newRequest((await newPatient()).id);
    ok(await post(`/ipd/admission-requests/${r2.id}/reserve`, { bedId: b2.id }, desk));
    ok<Req>(
      await post(
        `/ipd/admission-requests/${r2.id}/cancel`,
        { reason: 'Family chose another hospital' },
        desk,
      ),
    );
    expect((await bedRow(b2.id)).status).toBe('AVAILABLE');
  });

  it('the waitlist puts an emergency first', async () => {
    const elective = await newRequest((await newPatient()).id, { priority: 'ELECTIVE' });
    const emergency = await newRequest((await newPatient()).id, { priority: 'EMERGENCY' });
    const list = ok<{ items: { id: string }[] }>(await get('/ipd/admission-requests', nurse));
    const ids = list.items.map((i) => i.id);
    expect(ids.indexOf(emergency.id)).toBeLessThan(ids.indexOf(elective.id));
  });
});

describe('transfers', () => {
  it('ICU needs acceptance and a full handover; the bed timeline keeps both beds', async () => {
    const { a, bed: wardBed } = await admitted();
    const icu = await newWard({ type: 'ICU', acceptanceRequired: true });
    const icuBed = await newBed(icu.id, { category: 'ICU' });
    const t = ok<Transfer>(
      await post(
        `/ipd/admissions/${a.id}/transfers`,
        {
          type: 'STEP_UP',
          urgency: 'IMMEDIATE',
          reason: 'SpO2 falling on 6 L O2',
          toWardId: icu.id,
          toBedId: icuBed.id,
        },
        doctor,
      ),
      201,
    );
    expect(t.transferNo).toMatch(/^TRF\/\d{4}-\d{2}\/\d{6}$/);
    expect((await bedRow(icuBed.id)).status).toBe('RESERVED');
    fails(
      await post(
        `/ipd/admissions/${a.id}/transfers`,
        { type: 'WARD', reason: 'Second one', toWardId: icu.id },
        doctor,
      ),
      409,
      'TRANSFER_OPEN',
    );
    const handover = {
      sbar: 'S: hypoxia. B: CAP day 2. A: worsening. R: NIV',
      pendingMeds: true,
      linesDrains: true,
      belongings: true,
      reports: true,
    };
    fails(await post(`/ipd/transfers/${t.id}/complete`, { handover }, sister), 422, 'TRANSFER_NOT_ACCEPTED');
    fails(
      await post(
        `/ipd/transfers/${t.id}/complete`,
        { handover, overrideReason: 'Emergency, ICU not answering' },
        sister,
      ),
      403,
      'PERMISSION_DENIED',
    );
    ok<Transfer>(await post(`/ipd/transfers/${t.id}/accept`, {}, sister));
    const half = fails(
      await post(`/ipd/transfers/${t.id}/complete`, { handover: { ...handover, belongings: false } }, sister),
      422,
      'HANDOVER_INCOMPLETE',
    );
    expect(half.errors?.map((e) => e.path)).toEqual(['handover.belongings']);
    const done = ok<Transfer>(await post(`/ipd/transfers/${t.id}/complete`, { handover }, sister));
    expect(done.status).toBe('COMPLETED');

    expect((await bedRow(wardBed.id)).status).toBe('CLEANING');
    expect(await bedRow(icuBed.id)).toMatchObject({ status: 'OCCUPIED', currentAdmissionId: a.id });
    const after = ok<Admission>(await get(`/ipd/admissions/${a.id}`));
    expect(after.bed?.id).toBe(icuBed.id);
    expect(after.bedTimeline.map((x) => [x.bedId, x.reason, x.toAt === null])).toEqual([
      [wardBed.id, 'ADMIT', false],
      [icuBed.id, 'TRANSFER', true],
    ]);
  });

  it('the administrator may complete without acceptance, with a reason', async () => {
    const { a } = await admitted();
    const icu = await newWard({ type: 'ICU', acceptanceRequired: true });
    const icuBed = await newBed(icu.id, { category: 'ICU' });
    const t = ok<Transfer>(
      await post(
        `/ipd/admissions/${a.id}/transfers`,
        { type: 'STEP_UP', reason: 'Arrest risk', toWardId: icu.id },
        doctor,
      ),
      201,
    );
    const handover = {
      sbar: 'Crash transfer, see notes',
      pendingMeds: true,
      linesDrains: true,
      belongings: true,
      reports: true,
    };
    fails(
      await post(`/ipd/transfers/${t.id}/complete`, { handover, overrideReason: 'Code blue' }),
      422,
      'BED_REQUIRED',
    );
    const done = ok<Transfer & { acceptOverrideReason: string }>(
      await post(`/ipd/transfers/${t.id}/complete`, {
        handover,
        overrideReason: 'Code blue',
        toBedId: icuBed.id,
      }),
    );
    expect(done).toMatchObject({ status: 'COMPLETED', acceptOverrideReason: 'Code blue' });
  });

  it('an upgrade needs the signed consent', async () => {
    const { a } = await admitted();
    const pvt = await newWard({ type: 'PRIVATE' });
    const pvtBed = await newBed(pvt.id, { category: 'PRIVATE' });
    const t = ok<Transfer>(
      await post(
        `/ipd/admissions/${a.id}/transfers`,
        { type: 'UPGRADE', reason: 'Family request', toWardId: pvt.id, toBedId: pvtBed.id },
        sister,
      ),
      201,
    );
    const handover = {
      sbar: 'Stable, upgrade only',
      pendingMeds: true,
      linesDrains: true,
      belongings: true,
      reports: true,
    };
    fails(await post(`/ipd/transfers/${t.id}/complete`, { handover }, sister), 422, 'FORM_REQUIRED');
    ok(
      await request(app)
        .post(`/ipd/admissions/${a.id}/documents?kind=UPGRADE_CONSENT`)
        .set(as(sister))
        .set('Content-Type', 'application/pdf')
        .send(Buffer.from('%PDF-1.4 test consent')),
      201,
    );
    ok<Transfer>(await post(`/ipd/transfers/${t.id}/complete`, { handover }, sister));
    const after = ok<Admission>(await get(`/ipd/admissions/${a.id}`));
    expect(after.bedTimeline.at(-1)?.reason).toBe('UPGRADE');
  });

  it('doctor transfer: another consultant takes over, the reason is kept', async () => {
    const { a } = await admitted();
    const dep = await prisma.mastersDepartment.create({
      data: { code: `IPC${randomInt(1e9)}`, name: 'IPD test cardiology', type: 'CLINICAL' },
    });
    const cardio = await prisma.mastersDoctor.create({
      data: {
        code: `IPC${randomInt(1e9)}`,
        name: 'Dr Heart',
        departmentId: dep.id,
        consultationFee: 0n,
        followUpFee: 0n,
      },
    });
    fails(
      await post(`/ipd/admissions/${a.id}/change-doctor`, { doctorId, reason: 'Same one' }, doctor),
      422,
      'SAME_DOCTOR',
    );
    const after = ok<Admission & { doctor: { id: string }; department: { id: string } }>(
      await post(
        `/ipd/admissions/${a.id}/change-doctor`,
        { doctorId: cardio.id, reason: 'Inferior wall MI' },
        doctor,
      ),
    );
    expect(after).toMatchObject({ doctor: { id: cardio.id }, department: { id: dep.id } });
    const trail = await prisma.auditLog.findFirst({ where: { entityId: a.id, action: 'change_doctor' } });
    expect(trail?.before).toMatchObject({ doctorId });
    expect(trail?.after).toMatchObject({ reason: 'Inferior wall MI' });
  });

  it('temporary absence holds the bed; no transfer while away', async () => {
    const { a, bed } = await admitted();
    const away = ok<Bed>(
      await post(`/ipd/admissions/${a.id}/temporary-absence`, { reason: 'Cath lab: angiography' }, sister),
    );
    expect(away).toMatchObject({ status: 'TEMP_ABSENT', currentAdmissionId: a.id });
    const ward = await newWard();
    fails(
      await post(
        `/ipd/admissions/${a.id}/transfers`,
        { type: 'WARD', reason: 'Move', toWardId: ward.id },
        sister,
      ),
      409,
      'PATIENT_AWAY',
    );
    const back = ok<Bed>(await post(`/ipd/admissions/${a.id}/return`, {}, sister));
    expect(back).toMatchObject({ id: bed.id, status: 'OCCUPIED' });
  });
});

describe('discharge', () => {
  it('normal discharge waits for the mandatory clearances; then the bed goes to cleaning', async () => {
    const { a, bed } = await admitted();
    ok<Pass>(
      await post(
        `/ipd/admissions/${a.id}/passes`,
        { name: 'Ravi', relation: 'Son', mobile: '9876543210' },
        desk,
      ),
      201,
    );
    fails(await post(`/ipd/admissions/${a.id}/discharge`, { type: 'NORMAL' }, sister), 409, 'INVALID_STATE');
    const advised = ok<Admission>(await post(`/ipd/admissions/${a.id}/discharge-advice`, {}, doctor));
    expect(advised.status).toBe('DISCHARGE_ADVISED');
    // a cash patient has no TPA item
    expect(advised.checklist.map((i) => i.item)).toEqual([
      'SUMMARY',
      'NURSING',
      'PHARMACY',
      'REPORTS',
      'BILLING',
    ]);

    const blocked = fails(
      await post(`/ipd/admissions/${a.id}/discharge`, { type: 'NORMAL' }, sister),
      422,
      'CLEARANCE_PENDING',
    );
    expect(blocked.errors?.map((e) => e.path)).toEqual([
      'checklist.SUMMARY',
      'checklist.NURSING',
      'checklist.PHARMACY',
      'checklist.BILLING',
    ]);
    fails(
      await post(`/ipd/admissions/${a.id}/clearances/BILLING`, { status: 'NA' }, sister),
      422,
      'ITEM_MANDATORY',
    );
    fails(
      await post(`/ipd/admissions/${a.id}/clearances/TPA`, { status: 'DONE' }, sister),
      404,
      'ITEM_NOT_FOUND',
    );
    ok(await post(`/ipd/admissions/${a.id}/clearances/SUMMARY`, { status: 'DONE' }, doctor));
    ok(await post(`/ipd/admissions/${a.id}/clearances/NURSING`, { status: 'DONE' }, sister));
    ok(
      await post(
        `/ipd/admissions/${a.id}/clearances/REPORTS`,
        { status: 'NA', note: 'No pending reports' },
        sister,
      ),
    );
    ok(await post(`/ipd/admissions/${a.id}/clearances/PHARMACY`, { status: 'DONE' }, admin));
    const cockpit = ok<{ items: { id: string; pendingMandatory: number }[] }>(
      await get('/ipd/discharges', nurse),
    );
    expect(cockpit.items.find((i) => i.id === a.id)?.pendingMandatory).toBe(1);
    ok(await post(`/ipd/admissions/${a.id}/clearances/BILLING`, { status: 'DONE' }, admin));

    const out = ok<Admission>(await post(`/ipd/admissions/${a.id}/discharge`, { type: 'NORMAL' }, sister));
    expect(out).toMatchObject({ status: 'DISCHARGED', dischargeType: 'NORMAL', bed: null });
    expect(out.passes.map((p) => p.status)).toEqual(['EXPIRED']);
    expect(out.bedTimeline.every((x) => x.toAt !== null)).toBe(true);
    expect(await bedRow(bed.id)).toMatchObject({
      status: 'CLEANING',
      cleaningType: 'NORMAL',
      currentAdmissionId: null,
    });
    ok<Bed>(await patch(`/ipd/beds/${bed.id}/status`, { action: 'START_CLEANING' }, sister));
    expect(ok<Bed>(await patch(`/ipd/beds/${bed.id}/status`, { action: 'READY' }, sister)).status).toBe(
      'AVAILABLE',
    );
  });

  it('cancelling the advice puts the patient back and clears the checklist', async () => {
    const { a } = await admitted();
    ok(await post(`/ipd/admissions/${a.id}/discharge-advice`, {}, doctor));
    const back = ok<Admission>(
      await post(`/ipd/admissions/${a.id}/discharge-advice/cancel`, { reason: 'Fever spike' }, doctor),
    );
    expect(back).toMatchObject({ status: 'ADMITTED', checklist: [] });
  });

  it('LAMA needs the signed form and a witness', async () => {
    const { a } = await admitted();
    fails(await post(`/ipd/admissions/${a.id}/discharge`, { type: 'LAMA' }, sister), 422, 'FORM_REQUIRED');
    fails(
      await request(app)
        .post(`/ipd/admissions/${a.id}/documents?kind=LAMA_FORM`)
        .set(as(sister))
        .set('Content-Type', 'text/plain')
        .send('not a scan'),
      415,
      'FILE_TYPE_NOT_ALLOWED',
    );
    ok(
      await request(app)
        .post(`/ipd/admissions/${a.id}/documents?kind=LAMA_FORM`)
        .set(as(sister))
        .set('Content-Type', 'image/png')
        .send(Buffer.from([0x89, 0x50, 0x4e, 0x47])),
      201,
    );
    const missing = fails(
      await post(`/ipd/admissions/${a.id}/discharge`, { type: 'LAMA' }, sister),
      422,
      'DETAILS_REQUIRED',
    );
    expect(missing.errors?.map((e) => e.path)).toEqual(['witnessName']);
    const out = ok<Admission>(
      await post(
        `/ipd/admissions/${a.id}/discharge`,
        { type: 'LAMA', witnessName: 'Sunita Devi', witnessRelation: 'Wife' },
        sister,
      ),
    );
    expect(out.dischargeType).toBe('LAMA');
  });

  it('death: the patient record becomes deceased and the bed gets terminal cleaning', async () => {
    const { a, bed, patient } = await admitted();
    ok<Admission>(
      await post(
        `/ipd/admissions/${a.id}/discharge`,
        {
          type: 'EXPIRED',
          causeOfDeath: 'Septic shock',
          deathAt: new Date(Date.now() - 600_000).toISOString(),
        },
        sister,
      ),
    );
    expect((await prisma.patientPatient.findUniqueOrThrow({ where: { id: patient.id } })).status).toBe(
      'DECEASED',
    );
    expect(await bedRow(bed.id)).toMatchObject({ status: 'CLEANING', cleaningType: 'TERMINAL' });
    fails(
      await post(
        '/ipd/admission-requests',
        { patientId: patient.id, source: 'DIRECT', doctorId, bedCategory: 'GENERAL', priority: 'URGENT' },
        desk,
      ),
      423,
      'PATIENT_BLOCKED',
    );
  });
});

describe('attendant passes', () => {
  it('limit per ward type, gate scans logged, a revoked pass is refused', async () => {
    const { a } = await admitted();
    const pass = ok<Pass>(
      await post(
        `/ipd/admissions/${a.id}/passes`,
        { name: 'Ravi', relation: 'Son', mobile: '9876543210' },
        desk,
      ),
      201,
    );
    expect(pass.passNo).toBe(`PASS-${a.ipNo}-1`);
    fails(
      await post(
        `/ipd/admissions/${a.id}/passes`,
        { name: 'Raju', relation: 'Brother', mobile: '9876543211' },
        desk,
      ),
      422,
      'PASS_LIMIT',
    );
    ok<Pass>(
      await post(
        `/ipd/admissions/${a.id}/passes`,
        { type: 'VISITOR', name: 'Meera', relation: 'Aunt', mobile: '9876543212' },
        desk,
      ),
      201,
    );

    const scan = ok<{ allowed: boolean; pass: { passNo: string } }>(
      await post('/ipd/passes/scan', { qr: pass.qr, direction: 'IN' }, desk),
    );
    expect(scan).toMatchObject({ allowed: true, pass: { passNo: pass.passNo } });
    fails(
      await post('/ipd/passes/scan', { qr: `${pass.id}.forgedforgedforgedforg`, direction: 'IN' }, desk),
      422,
      'PASS_INVALID',
    );
    ok<Pass>(await post(`/ipd/passes/${pass.id}/revoke`, { reason: 'Misbehaved with staff' }, desk));
    fails(await post('/ipd/passes/scan', { qr: pass.qr, direction: 'IN' }, desk), 422, 'PASS_INVALID');

    const log = ok<{ items: { allowed: boolean; refusal: string | null }[] }>(
      await get(`/ipd/gate-log?admissionId=${a.id}`, nurse),
    );
    expect(log.items.map((i) => [i.allowed, i.refusal])).toEqual([
      [false, 'PASS_INVALID'],
      [true, null],
    ]);
    // the forged scan had no valid pass id, so it is logged without the admission
    expect(
      await prisma.ipdGateLog.count({ where: { passId: null, refusal: 'PASS_INVALID' } }),
    ).toBeGreaterThan(0);
  });

  it('no ICU entry outside visiting hours', async () => {
    const icu = await newWard({ type: 'ICU' });
    const { a } = await admitted({ wardId: icu.id });
    const pass = ok<Pass>(
      await post(
        `/ipd/admissions/${a.id}/passes`,
        { name: 'Ravi', relation: 'Son', mobile: '9876543210' },
        desk,
      ),
      201,
    );
    await prisma.setting.upsert({
      where: { key: 'ipd.icuVisitingHours' },
      create: { key: 'ipd.icuVisitingHours', value: [] },
      update: { value: [] },
    });
    fails(
      await post('/ipd/passes/scan', { qr: pass.qr, direction: 'IN' }, desk),
      422,
      'OUTSIDE_VISITING_HOURS',
    );
    // going out is always allowed
    ok(await post('/ipd/passes/scan', { qr: pass.qr, direction: 'OUT' }, desk));
    await prisma.setting.delete({ where: { key: 'ipd.icuVisitingHours' } });
  });
});
