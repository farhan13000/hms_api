// Operation theatre (A20) through the API: masters and privileges (TC-09), slot conflicts and the emergency theatre
// (TC-08), readiness and the emergency exception (TC-10), the WHO checklist gates (TC-11), count mismatch (TC-12),
// implants charged exactly once with stock out of the OT store (TC-13), OT charges, the signed anaesthesia record,
// recovery and discharge to the ward / ICU, family tracker messages (TC-14), postpone / cancel and the board.
import { randomInt } from 'node:crypto';
import { Router } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestUser, keepFresh, loginAs, type LoggedIn } from '../../../test/auth-helpers.js';
import {
  admitPatient,
  as,
  client,
  fails,
  ok,
  setUpCast,
  unique,
  type Cast,
} from '../../../test/inpatient-fixtures.js';
import { makeApp } from '../../../test/make-app.js';
import { prisma } from '../../lib/prisma.js';
import { stringToDbDate } from '../../lib/time.js';
import { authRouter } from '../auth/routes.js';
import { ipdRouter } from '../ipd/routes.js';
import { patientRouter } from '../patient/routes.js';
import { otRouter } from './routes.js';

const router = Router();
router.use(authRouter);
router.use(patientRouter);
router.use(ipdRouter);
router.use(otRouter);
const app = makeApp(router);
const { get, post, put, patch } = client(app);

type ItemDef = { key: string; allowNa: boolean };
type Case = {
  id: string;
  caseNo: string;
  status: string;
  stage: string;
  readiness: { ready: boolean; missing: string[] };
  emergencyOverride: { reason: string } | null;
  checklistItems: Record<'SIGN_IN' | 'TIME_OUT' | 'SIGN_OUT', ItemDef[]>;
  incisionAllowed: boolean;
  signOutBlockers: string[];
  times: Record<string, string | null>;
  anaesthesia: { entries: unknown[]; signedAt: string | null };
  counts: { item: string; match: boolean }[];
  implants: { id: string; serial: string | null; consignment: boolean }[];
  consumption: { qty: number }[];
  pacu: { entries: unknown[]; destination: string | null };
  addenda: unknown[];
};
type Result = { case: Case; warnings: string[] };

let cast: Cast;
let ana: LoggedIn; // anaesthetist
let otNurse: LoggedIn; // OT_STAFF
let anaesthetistId: string;
let unprivilegedId: string;
let theatre: { id: string };
let theatre2: { id: string };
let emergencyTheatre: { id: string };
let storeId: string;
let implantItem: { id: string; barcode: string };
let implantBatchNo: string;
let gauze: { id: string };
let proc: { id: string }; // sided, implant expected
let minor: { id: string }; // midline, no implant
const inCharge = `9${String(randomInt(1e9)).padStart(9, '0')}`;
const LONG = 240_000;
const MIN = 60_000;
let slot = 0;
/** Slot starts far ahead, two hours apart, so cases of one surgeon never collide by accident. */
const nextSlot = () => new Date(Date.UTC(2031, 0, 1, 2, 30) + slot++ * 2 * 60 * MIN).toISOString();

async function setting(key: string, value: unknown) {
  await prisma.setting.upsert({
    where: { key },
    create: { key, value: value as object },
    update: { value: value as object },
  });
}

beforeAll(async () => {
  cast = await setUpCast(app);
  await prisma.setting.deleteMany({ where: { key: { startsWith: 'ot.' } } });
  const anaUser = await createTestUser({ roles: ['ANAESTHETIST'] });
  const nurseUser = await createTestUser({ roles: ['OT_STAFF'] });
  ana = await loginAs(app, anaUser);
  otNurse = await loginAs(app, nurseUser);
  const dep = await prisma.mastersDepartment.create({
    data: { code: `OT${randomInt(1e9)}`, name: 'Surgery and anaesthesia', type: 'CLINICAL' },
  });
  const doc = (name: string, userId?: string) =>
    prisma.mastersDoctor.create({
      data: {
        code: `OT${randomInt(1e9)}`,
        name,
        departmentId: dep.id,
        consultationFee: 50_000n,
        followUpFee: 20_000n,
        ...(userId ? { userId } : {}),
      },
    });
  anaesthetistId = (await doc('Dr Anaes Mehra', anaUser.id)).id;
  unprivilegedId = (await doc('Dr Not Privileged')).id;

  // services: surgeon fee, anaesthetist fee, OT time
  const cat = await prisma.mastersServiceCategory.create({
    data: { code: `OTC${randomInt(1e9)}`, name: 'OT' },
  });
  const svc = (code: string, name: string, rate: bigint) =>
    prisma.mastersService.create({ data: { code, name, categoryId: cat.id, rate } });
  const surgeonFee = await svc(`OTS${randomInt(1e9)}`, 'Surgeon fee: hernia repair', 2_000_000n);
  const anaesFee = await svc(`OTA${randomInt(1e9)}`, 'Anaesthetist fee', 800_000n);
  const otTime = await svc(`OTT${randomInt(1e9)}`, 'OT time (30 min)', 300_000n);
  await setting('ot.timeServiceCode', otTime.code);
  await setting('ot.inChargeMobiles', [inCharge]);

  // the OT store with a mesh implant (3 in lot L1) and gauze (2 batches)
  const store = await prisma.stockStore.create({
    data: { code: unique('OTS'), name: 'Main OT store', type: 'OT', isConsignment: true },
  });
  storeId = store.id;
  const barcode = unique('8901');
  const mesh = await prisma.stockItem.create({
    data: { code: unique('MESH'), name: 'Polypropylene mesh 15x15', barcode, gstRateBp: 1200, unit: 'piece' },
  });
  implantItem = { id: mesh.id, barcode };
  implantBatchNo = unique('L');
  const meshBatch = await prisma.stockBatch.create({
    data: {
      itemId: mesh.id,
      batchNo: implantBatchNo,
      expiry: stringToDbDate('2030-12-31'),
      mrp: 1_120_000n,
      purchaseRate: 800_000n,
    },
  });
  await prisma.stockBalance.create({ data: { storeId, batchId: meshBatch.id, itemId: mesh.id, qty: 3 } });
  const g = await prisma.stockItem.create({
    data: { code: unique('GAUZE'), name: 'Sterile gauze', gstRateBp: 500, unit: 'pack' },
  });
  gauze = { id: g.id };
  for (const [no, expiry, qty] of [
    [unique('G'), '2029-06-30', 2],
    [unique('G'), '2030-06-30', 10],
  ] as const) {
    const b = await prisma.stockBatch.create({
      data: { itemId: g.id, batchNo: no, expiry: stringToDbDate(expiry), mrp: 10_500n, purchaseRate: 8_000n },
    });
    await prisma.stockBalance.create({ data: { storeId, batchId: b.id, itemId: g.id, qty } });
  }

  theatre = ok(await post('/ot/theatres', { code: unique('OT'), name: 'OT 1', storeId }, cast.admin), 201);
  theatre2 = ok(await post('/ot/theatres', { code: unique('OT'), name: 'OT 2', storeId }, cast.admin), 201);
  emergencyTheatre = ok(
    await post(
      '/ot/theatres',
      { code: unique('EOT'), name: 'Emergency OT', complex: 'EMERGENCY', emergencyReserved: true, storeId },
      cast.admin,
    ),
    201,
  );
  proc = ok(
    await post(
      '/ot/procedures',
      {
        code: unique('HER'),
        name: 'Inguinal hernia repair (mesh)',
        defaultMinutes: 90,
        implantExpected: true,
        surgeonServiceId: surgeonFee.id,
        anaesthetistServiceId: anaesFee.id,
      },
      cast.admin,
    ),
    201,
  );
  minor = ok(
    await post(
      '/ot/procedures',
      { code: unique('EXC'), name: 'Excision of lipoma', sideRequired: false, defaultMinutes: 30 },
      cast.admin,
    ),
    201,
  );
  for (const procedureId of [proc.id, minor.id]) {
    ok(await post('/ot/privileges', { doctorId: cast.doctorId, procedureId }, cast.admin), 201);
  }
}, LONG);
beforeEach(async () => {
  await keepFresh(app, cast.admin, cast.desk, cast.doctor, cast.nurse, ana, otNurse);
});
afterAll(async () => {
  await prisma.setting.deleteMany({ where: { key: { startsWith: 'ot.' } } });
  await prisma.$disconnect();
});

// ---- helpers -------------------------------------------------------------------------------------------------------
type Opts = { procedureId?: string; side?: string; priority?: string; theatreId?: string; start?: string };
async function bookCase(o: Opts = {}) {
  const { a, patient, wardId } = await admitPatient(app, cast);
  const c = ok<Case>(
    await post(
      '/ot/cases',
      {
        admissionId: a.id,
        procedureId: o.procedureId ?? proc.id,
        side: o.side ?? (o.procedureId === minor.id ? 'NA' : 'L'),
        surgeonId: cast.doctorId,
        anaesthetistId,
        anaesthesiaType: o.procedureId === minor.id ? 'LA' : 'SA',
        priority: o.priority ?? 'ELECTIVE',
        diagnosis: 'Left inguinal hernia',
      },
      cast.doctor,
    ),
    201,
  );
  const scheduled = ok<Case>(
    await patch(
      `/ot/cases/${c.id}/schedule`,
      { theatreId: o.theatreId ?? theatre.id, start: o.start ?? nextSlot() },
      otNurse,
    ),
  );
  return { c: scheduled, a, patient, wardId };
}

const PAC = { asa: 2, airway: { mallampati: 2 }, fitness: 'FIT' };
const PREOP_ALL = {
  identityBandOn: true,
  surgeryConsent: true,
  anaesthesiaConsent: true,
  bloodConsent: 'NA',
  siteMarked: true,
  bloodArranged: 'NA',
  investigationsReviewed: true,
  jewelleryRemoved: true,
};
async function makeReady(id: string, local = false) {
  ok(await post(`/ot/cases/${id}/pac`, PAC, ana), 201);
  const items = local ? { ...PREOP_ALL, siteMarked: 'NA', anaesthesiaConsent: 'NA' } : PREOP_ALL;
  return ok<Case>(
    await post(
      `/ot/cases/${id}/preop`,
      { items, npoSince: new Date(Date.now() - 8 * 60 * MIN).toISOString() },
      otNurse,
    ),
  );
}
const ticks = (defs: ItemDef[]) => Object.fromEntries(defs.map((d) => [d.key, true]));
const TEAM = [
  { name: 'Dr Inpatient Rao', role: 'Surgeon' },
  { name: 'Dr Anaes Mehra', role: 'Anaesthetist' },
  { name: 'Sr Joseph', role: 'Scrub nurse' },
];
async function signIn(c: Case, uhid: string, extra: object = {}) {
  return post(
    `/ot/cases/${c.id}/checklist/sign-in`,
    { items: ticks(c.checklistItems.SIGN_IN), team: TEAM, scan: uhid, ...extra },
    otNurse,
  );
}
async function timeOut(c: Case, givenAt = new Date(Date.now() - 20 * MIN)) {
  return post(
    `/ot/cases/${c.id}/checklist/time-out`,
    { items: ticks(c.checklistItems.TIME_OUT), team: TEAM, antibioticGivenAt: givenAt.toISOString() },
    otNurse,
  );
}
const time = (id: string, event: string, extra: object = {}) =>
  post(`/ot/cases/${id}/times`, { event, ...extra }, otNurse);
const signOut = (c: Case) =>
  post(
    `/ot/cases/${c.id}/checklist/sign-out`,
    { items: ticks(c.checklistItems.SIGN_OUT), team: TEAM },
    otNurse,
  );

/** A ready minor case (no implant) taken through the OT to recovery. */
async function minorToPacu() {
  const booked = await bookCase({ procedureId: minor.id });
  const c = await makeReady(booked.c.id, true);
  ok(await signIn(c, booked.patient.uhid), 201);
  ok(await timeOut(c), 201);
  ok(await time(c.id, 'INCISION'));
  ok(await time(c.id, 'CLOSURE'));
  ok(
    await put(
      `/ot/cases/${c.id}/counts`,
      { lines: [{ kind: 'SWAB', item: 'Gauze swab', startQty: 5, finalQty: 5 }] },
      otNurse,
    ),
  );
  ok(await signOut(c), 201);
  ok<Result>(await time(c.id, 'OUT'));
  return booked;
}
const charges = (admissionId: string) =>
  prisma.billingCharge.findMany({
    where: { admissionId, sourceModule: 'OT' },
    orderBy: { createdAt: 'asc' },
  });
const bedOf = async (admissionId: string) => {
  const a = await prisma.ipdAdmission.findUniqueOrThrow({ where: { id: admissionId } });
  return prisma.ipdBed.findUniqueOrThrow({ where: { id: a.currentBedId! } });
};

// ---- masters and booking -------------------------------------------------------------------------------------------
describe('booking a surgery', () => {
  it(
    'TC-09: only a privileged surgeon books it, and a sided procedure needs its side',
    async () => {
      const { a } = await admitPatient(app, cast);
      const base = { admissionId: a.id, procedureId: proc.id, side: 'L', anaesthesiaType: 'SA' };
      fails(
        await post('/ot/cases', { ...base, surgeonId: unprivilegedId }, cast.doctor),
        403,
        'NOT_PRIVILEGED',
      );
      const bad = fails(
        await post('/ot/cases', { ...base, side: 'NA', surgeonId: cast.doctorId }, cast.doctor),
        422,
        'VALIDATION_FAILED',
      );
      expect(JSON.stringify(bad)).toContain('body.side');
      // a withdrawn privilege stops new bookings too
      const privs = ok<{ id: string; procedure: { id: string } }[]>(
        await get(`/ot/privileges?doctorId=${cast.doctorId}`, cast.admin),
      );
      const p = privs.find((x) => x.procedure.id === proc.id)!;
      ok(await patch(`/ot/privileges/${p.id}`, { isActive: false }, cast.admin));
      fails(
        await post('/ot/cases', { ...base, surgeonId: cast.doctorId }, cast.doctor),
        403,
        'NOT_PRIVILEGED',
      );
      ok(await patch(`/ot/privileges/${p.id}`, { isActive: true }, cast.admin));
      const c = ok<Case>(await post('/ot/cases', { ...base, surgeonId: cast.doctorId }, cast.doctor), 201);
      expect(c.caseNo).toMatch(/^SX\/\d{2}-\d{2}\/\d{5}$/);
      expect(c.status).toBe('REQUESTED');
      // a nurse cannot book, an OT coordinator cannot set masters
      fails(
        await post('/ot/cases', { ...base, surgeonId: cast.doctorId }, cast.nurse),
        403,
        'PERMISSION_DENIED',
      );
      fails(await post('/ot/theatres', { code: unique('X'), name: 'X' }, otNurse), 403, 'PERMISSION_DENIED');
    },
    LONG,
  );

  it(
    'TC-08: the same theatre, surgeon or anaesthetist cannot be double-booked; the emergency OT stays free',
    async () => {
      const start = nextSlot();
      await bookCase({ start }); // 90 min in OT 1
      const { a } = await admitPatient(app, cast);
      const second = ok<Case>(
        await post(
          '/ot/cases',
          {
            admissionId: a.id,
            procedureId: minor.id,
            side: 'NA',
            surgeonId: cast.doctorId,
            anaesthesiaType: 'LA',
          },
          cast.doctor,
        ),
        201,
      );
      const at = (min: number) => new Date(new Date(start).getTime() + min * MIN).toISOString();
      const theatreClash = fails(
        await patch(`/ot/cases/${second.id}/schedule`, { theatreId: theatre.id, start: at(30) }, otNurse),
        409,
        'OT_SLOT_CONFLICT',
      );
      expect(theatreClash.detail).toMatch(/OT 1 is booked/);
      const surgeonClash = fails(
        await patch(`/ot/cases/${second.id}/schedule`, { theatreId: theatre2.id, start: at(60) }, otNurse),
        409,
        'OT_SLOT_CONFLICT',
      );
      expect(surgeonClash.detail).toMatch(/surgeon/);
      // with surgeon overlap allowed (an assistant operates), the anaesthetist is still busy in OT 1
      await setting('ot.allowSurgeonOverlap', true);
      const anaesthetistClash = fails(
        await patch(
          `/ot/cases/${second.id}/schedule`,
          { theatreId: theatre2.id, start: at(60), anaesthetistId },
          otNurse,
        ),
        409,
        'OT_SLOT_CONFLICT',
      );
      expect(anaesthetistClash.detail).toMatch(/anaesthetist/);
      await setting('ot.allowSurgeonOverlap', false);
      const freed = ok<Case>(
        await patch(`/ot/cases/${second.id}/schedule`, { theatreId: theatre2.id, start: at(90) }, otNurse),
      );
      expect(freed.status).toBe('SCHEDULED');
      fails(
        await patch(
          `/ot/cases/${second.id}/schedule`,
          { theatreId: emergencyTheatre.id, start: at(600) },
          otNurse,
        ),
        409,
        'OT_SLOT_CONFLICT',
      );
    },
    LONG,
  );
});

// ---- readiness -----------------------------------------------------------------------------------------------------
describe('readiness for the OT', () => {
  it(
    'TC-10: an elective case without PAC / pre-op cannot go in; PAC + pre-op make it PRE_OP_READY by themselves',
    async () => {
      const { c, patient } = await bookCase();
      expect(c.readiness.missing).toEqual(['PAC not done', 'Pre-op checklist incomplete']);
      fails(await time(c.id, 'IN_OT'), 422, 'PREOP_NOT_READY');
      fails(await signIn(c, patient.uhid), 422, 'PREOP_NOT_READY');
      fails(await time(c.id, 'IN_OT', { emergencyReason: 'Surgeon wants to start' }), 422, 'PREOP_NOT_READY');
      ok(await post(`/ot/cases/${c.id}/pac`, PAC, ana), 201);
      const partial = ok<Case>(
        await post(`/ot/cases/${c.id}/preop`, { items: { surgeryConsent: true } }, otNurse),
      );
      expect(partial.status).toBe('SCHEDULED');
      const ready = await makeReady(c.id);
      expect(ready.status).toBe('PRE_OP_READY');
      // an unfit PAC takes it back
      const unfit = ok<Case>(await post(`/ot/cases/${c.id}/pac`, { ...PAC, fitness: 'UNFIT' }, ana), 201);
      expect(unfit.status).toBe('SCHEDULED');
      fails(await post(`/ot/cases/${c.id}/pac`, PAC, otNurse), 403, 'PERMISSION_DENIED');
    },
    LONG,
  );

  it(
    'BR-09: an emergency case not ready goes in only with a reason, which stays on the case',
    async () => {
      const { c, patient, a } = await bookCase({ priority: 'EMERGENCY', theatreId: emergencyTheatre.id });
      fails(await signIn(c, patient.uhid), 422, 'PREOP_NOT_READY');
      const res = ok<Result>(
        await signIn(c, patient.uhid, { emergencyReason: 'Strangulated hernia, no time for PAC' }),
        201,
      );
      expect(res.case.status).toBe('IN_OT');
      expect(res.case.emergencyOverride?.reason).toMatch(/Strangulated/);
      expect((await bedOf(a.id)).status).toBe('TEMP_ABSENT');
    },
    LONG,
  );
});

// ---- the WHO checklist, implants, counts, charges, anaesthesia and recovery -------------------------------------------
describe('in the OT', () => {
  it(
    'TC-11 / TC-12 / TC-13: the WHO gates, implants charged once, counts block the sign-out, OT charges at out',
    async () => {
      const { c: booked, patient, a } = await bookCase();
      const c = await makeReady(booked.id);
      const sms = () => prisma.notifyMessage.count({ where: { to: patient.mobile, template: 'ot.tracker' } });

      // sign-in: the wrong wristband is blocked; the right one takes the patient in and holds the ward bed
      fails(await signIn(c, 'UH-WRONG-1'), 409, 'PATIENT_MISMATCH');
      const items = ticks(c.checklistItems.SIGN_IN);
      fails(
        await post(
          `/ot/cases/${c.id}/checklist/sign-in`,
          { items: { ...items, pulseOximeterOn: 'NA' }, team: TEAM, scan: patient.uhid },
          otNurse,
        ),
        422,
        'VALIDATION_FAILED',
      );
      fails(await time(c.id, 'INDUCTION'), 409, 'INVALID_STATE');
      const inside = ok<Result>(await signIn(c, patient.uhid), 201);
      expect(inside.case.status).toBe('IN_OT');
      expect(inside.warnings).toEqual([]);
      expect((await bedOf(a.id)).status).toBe('TEMP_ABSENT');
      fails(await signIn(c, patient.uhid), 409, 'STAGE_DONE');
      ok(await time(c.id, 'INDUCTION'));

      // TC-11: no incision before the time-out; the antibiotic must be within 60 min
      fails(await time(c.id, 'INCISION'), 422, 'TIME_OUT_PENDING');
      fails(await timeOut(c, new Date(Date.now() - 2 * 60 * MIN)), 422, 'VALIDATION_FAILED');
      const to = ok<Result>(await timeOut(c), 201);
      expect(to.case.incisionAllowed).toBe(true);
      ok(await time(c.id, 'INCISION'));

      // TC-13: implant scan → one out of the OT store, one charge; the same implant twice is refused
      const serial = unique('SN');
      const implant = { scan: implantItem.barcode, lot: implantBatchNo, serial };
      const key = unique('idem');
      const first = await request(app)
        .post(`/ot/cases/${c.id}/implants`)
        .set(as(otNurse))
        .set('Idempotency-Key', key)
        .send(implant);
      expect(first.status, JSON.stringify(first.body)).toBe(201);
      const again = await request(app)
        .post(`/ot/cases/${c.id}/implants`)
        .set(as(otNurse))
        .set('Idempotency-Key', key)
        .send(implant);
      expect(again.status).toBe(201); // the stored answer of the first
      const dup = await request(app)
        .post(`/ot/cases/${c.id}/implants`)
        .set(as(otNurse))
        .set('Idempotency-Key', unique('idem'))
        .send(implant);
      fails(dup, 409, 'IMPLANT_DUPLICATE');
      const meshCharges = (await charges(a.id)).filter((ch) =>
        ch.description.startsWith('Polypropylene mesh'),
      );
      expect(meshCharges).toHaveLength(1);
      expect(meshCharges[0]!.qty).toBe(1);
      const bal = await prisma.stockBalance.aggregate({
        where: { storeId, itemId: implantItem.id },
        _sum: { qty: true },
      });
      expect(bal._sum.qty).toBe(2);
      const ledger = await prisma.stockLedger.findMany({ where: { itemId: implantItem.id, type: 'OT_USE' } });
      expect(ledger).toHaveLength(1);
      // typed in without a second person: refused
      const manual = await request(app)
        .post(`/ot/cases/${c.id}/implants`)
        .set(as(otNurse))
        .set('Idempotency-Key', unique('idem'))
        .send({ itemId: implantItem.id, lot: implantBatchNo, serial: unique('SN'), manual: true });
      fails(manual, 422, 'VALIDATION_FAILED');
      const witnessed = await request(app)
        .post(`/ot/cases/${c.id}/implants`)
        .set(as(otNurse))
        .set('Idempotency-Key', unique('idem'))
        .send({
          itemId: implantItem.id,
          lot: implantBatchNo,
          serial: unique('SN'),
          manual: true,
          witness: cast.creds.nurse,
        });
      fails(witnessed, 422, 'WITNESS_INVALID'); // a ward nurse has no ot.nursing

      // OT consumables come FEFO out of the OT store
      const used = await request(app)
        .post(`/ot/cases/${c.id}/consumption`)
        .set(as(otNurse))
        .set('Idempotency-Key', unique('idem'))
        .send({ itemId: gauze.id, qty: 3 });
      expect(used.status, JSON.stringify(used.body)).toBe(201);
      expect((used.body as Case).consumption[0]!.qty).toBe(3);
      expect((await charges(a.id)).filter((ch) => ch.description.startsWith('Sterile gauze'))).toHaveLength(
        2,
      );

      // TC-12: counts that do not match block the sign-out and alert the in-charge
      ok(await time(c.id, 'CLOSURE'));
      ok(
        await put(
          `/ot/cases/${c.id}/counts`,
          {
            lines: [
              { kind: 'SWAB', item: 'Raytec swab', startQty: 10, addedQty: 5, finalQty: 14 },
              { kind: 'NEEDLE', item: 'Suture needle', startQty: 4, finalQty: 4 },
            ],
          },
          otNurse,
        ),
      );
      fails(await time(c.id, 'OUT'), 422, 'SIGN_OUT_PENDING');
      fails(await signOut(c), 422, 'COUNT_MISMATCH');
      expect(
        await prisma.notifyMessage.count({ where: { to: inCharge, template: 'ot.count.mismatch' } }),
      ).toBeGreaterThan(0);
      const fixed = ok<Case>(
        await put(
          `/ot/cases/${c.id}/counts`,
          { lines: [{ kind: 'SWAB', item: 'Raytec swab', startQty: 10, addedQty: 5, finalQty: 15 }] },
          otNurse,
        ),
      );
      expect(fixed.counts.every((l) => l.match)).toBe(true);
      expect(fixed.signOutBlockers).toEqual([]);
      ok(await signOut(c), 201);
      fails(
        await put(
          `/ot/cases/${c.id}/counts`,
          { lines: [{ kind: 'SWAB', item: 'Raytec swab', startQty: 1 }] },
          otNurse,
        ),
        409,
        'SIGNED_OUT',
      );

      // out of the OT: surgeon, anaesthetist and OT time are charged once
      const out = ok<Result>(await time(c.id, 'OUT'));
      expect(out.case.status).toBe('PACU');
      expect(out.warnings).toEqual([]);
      const refs = (await charges(a.id)).map((ch) => ch.sourceRef);
      for (const k of ['SURGEON', 'ANAESTHETIST', 'OT_TIME']) expect(refs).toContain(`${c.id}:${k}`);
      fails(await time(c.id, 'OUT'), 409, 'TIME_RECORDED');

      // the anaesthesia record: entries, sign, then only addenda
      ok(
        await post(
          `/ot/cases/${c.id}/anaesthesia`,
          {
            entries: [
              { kind: 'DRUG', data: { drug: 'Bupivacaine 0.5% heavy', dose: 3, unit: 'ml', route: 'IT' } },
              { kind: 'VITALS', data: { hr: 78, sbp: 118, dbp: 72, spo2: 99 } },
            ],
          },
          ana,
        ),
        201,
      );
      const signed = ok<Case>(await post(`/ot/cases/${c.id}/anaesthesia/sign`, {}, ana));
      expect(signed.anaesthesia.signedAt).not.toBeNull();
      fails(
        await post(
          `/ot/cases/${c.id}/anaesthesia`,
          { entries: [{ kind: 'EVENT', data: { event: 'Late' } }] },
          ana,
        ),
        409,
        'RECORD_SIGNED',
      );
      ok(
        await post(`/ot/cases/${c.id}/anaesthesia/addenda`, { text: 'Ondansetron 4 mg IV at 09:40' }, ana),
        201,
      );
      // a written checklist stage cannot be changed in the database either
      await expect(
        prisma.$executeRaw`UPDATE ot_checklists SET items = '{}'::jsonb WHERE case_id = ${c.id}::uuid`,
      ).rejects.toThrow(/append-only/);

      // recovery: Aldrete 8 is not enough; 9 with pain controlled goes back to the ward bed
      ok(
        await post(
          `/ot/cases/${c.id}/pacu`,
          {
            aldrete: { activity: 1, respiration: 2, circulation: 2, consciousness: 2, saturation: 1 },
            pain: 3,
          },
          otNurse,
        ),
        201,
      );
      const handover = { situation: 'Post hernia repair under SA', recommendation: 'Mobilise after 6 h' };
      fails(
        await post(`/ot/cases/${c.id}/pacu/discharge`, { destination: 'WARD', handover }, otNurse),
        422,
        'PACU_NOT_READY',
      );
      ok(
        await post(
          `/ot/cases/${c.id}/pacu`,
          {
            aldrete: { activity: 2, respiration: 2, circulation: 2, consciousness: 2, saturation: 1 },
            pain: 2,
          },
          otNurse,
        ),
        201,
      );
      const done = ok<Result>(
        await post(`/ot/cases/${c.id}/pacu/discharge`, { destination: 'WARD', handover }, otNurse),
      );
      expect(done.case.status).toBe('DONE');
      expect(done.warnings).toEqual([]);
      expect((await bedOf(a.id)).status).toBe('OCCUPIED');
      // TC-14: the registered mobile heard: in the OT, in recovery, back on the ward
      expect(await sms()).toBe(3);
    },
    LONG * 2,
  );

  it(
    'leaving recovery for the ICU asks IPD for the transfer',
    async () => {
      const icu = ok<{ id: string }>(
        await post(
          '/ipd/wards',
          { code: unique('ICU'), name: 'Surgical ICU', type: 'ICU', genderRule: 'MIXED' },
          cast.admin,
        ),
        201,
      );
      const { c, a } = await minorToPacu();
      ok(
        await post(
          `/ot/cases/${c.id}/pacu`,
          {
            aldrete: { activity: 2, respiration: 2, circulation: 2, consciousness: 2, saturation: 2 },
            pain: 1,
          },
          otNurse,
        ),
        201,
      );
      const res = ok<Result>(
        await post(
          `/ot/cases/${c.id}/pacu/discharge`,
          { destination: 'ICU', icuWardId: icu.id, handover: { situation: 'Observe overnight' } },
          otNurse,
        ),
      );
      expect(res.warnings).toEqual([]);
      const t = await prisma.ipdTransfer.findFirst({ where: { admissionId: a.id, toWardId: icu.id } });
      expect(t?.status).toBe('REQUESTED');
      // the minor procedure has no fee services: OT time only (and a warning was given at out)
      const refs = (await charges(a.id)).map((ch) => ch.sourceRef);
      expect(refs).toContain(`${c.id}:OT_TIME`);
      expect(refs).not.toContain(`${c.id}:SURGEON`);
    },
    LONG * 2,
  );
});

// ---- postpone, cancel and the board ----------------------------------------------------------------------------------
describe('the board', () => {
  it(
    'shows the day per theatre and the waiting list; postponed cases free their slot, cancelled ones leave',
    async () => {
      const { c } = await bookCase({ start: '2031-06-01T03:00:00.000Z' }); // 08:30 IST
      const day = ok<{
        theatres: { theatre: { id: string }; cases: { id: string }[] }[];
        waiting: { id: string }[];
      }>(await get('/ot/board?date=2031-06-01', cast.nurse));
      expect(day.theatres.find((t) => t.theatre.id === theatre.id)?.cases.map((x) => x.id)).toContain(c.id);
      const later = ok<Case>(
        await post(`/ot/cases/${c.id}/postpone`, { reason: 'Patient febrile' }, otNurse),
      );
      expect(later.status).toBe('POSTPONED');
      const after = ok<{ theatres: { cases: { id: string }[] }[]; waiting: { id: string }[] }>(
        await get('/ot/board?date=2031-06-01', cast.nurse),
      );
      expect(after.theatres.flatMap((t) => t.cases.map((x) => x.id))).not.toContain(c.id);
      expect(after.waiting.map((x) => x.id)).toContain(c.id);
      const gone = ok<Case>(
        await post(`/ot/cases/${c.id}/cancel`, { reason: 'Surgery not needed' }, otNurse),
      );
      expect(gone.status).toBe('CANCELLED');
      fails(await post(`/ot/cases/${c.id}/pac`, PAC, ana), 409, 'INVALID_STATE');
      const list = ok<{ id: string }[]>(
        await get(`/ot/cases?status=CANCELLED&surgeonId=${cast.doctorId}`, cast.doctor),
      );
      expect(list.map((x) => x.id)).toContain(c.id);
    },
    LONG,
  );
});
