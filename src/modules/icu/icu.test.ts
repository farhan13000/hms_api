// ICU (A21) through the API: starting a stay only in an ICU bed, flowsheet values with auto MAP and alarms (texted,
// escalated after the delay, acknowledged), device values read-only (423), artefacts close their alarm, devices and
// infusions with the dose, SOFA from the flowsheet + pressors + ventilator, bundles and goals on rounds, the bundle
// compliance report, transfer out gated by the criteria (BR-17) with the step-down asked of IPD, and permissions.
import { randomInt } from 'node:crypto';
import { Router } from 'express';
import { beforeAll, describe, expect, it } from 'vitest';
import { createTestUser, loginAs, type LoggedIn } from '../../../test/auth-helpers.js';
import { admitPatient, client, fails, ok, setUpCast, unique, type Cast } from '../../../test/inpatient-fixtures.js';
import { makeApp } from '../../../test/make-app.js';
import { newId } from '../../lib/ids.js';
import { prisma } from '../../lib/prisma.js';
import { dateIST, stringToDbDate } from '../../lib/time.js';
import { authRouter } from '../auth/routes.js';
import { ipdRouter } from '../ipd/routes.js';
import { patientRouter } from '../patient/routes.js';
import { icuRouter } from './routes.js';

const router = Router();
router.use(authRouter);
router.use(patientRouter);
router.use(ipdRouter);
router.use(icuRouter);
const app = makeApp(router);
const { get, post, put, patch } = client(app);

type Alarm = { id: string; param: string; priority: string; level: number; ackedAt: string | null };
type Stay = {
  id: string;
  version: number;
  phase: string;
  codeStatus: string;
  weightKg: number | null;
  closedAt: string | null;
  outcome: string | null;
  support: { ventilated: boolean; pressors: boolean; devices: string[] };
  devices: { id: string; kind: string; removedAt: string | null }[];
  infusions: { id: string; doseMcgKgMin: number | null; stoppedAt: string | null }[];
  today: { bundles: { bundle: string; due: boolean; done: boolean; compliant: boolean | null }[]; goals: unknown };
  transferOut: Record<string, unknown> | null;
  scores: { total: number }[];
  bundlesDue: number;
};
type FlowResult = { entries: { id: string; param: string; value: number | string }[]; alarms: Alarm[] };

let cast: Cast;
let viewer: LoggedIn; // ANAESTHETIST: icu.view only
let icuWard: { id: string };
const nurseMobile = `9${String(randomInt(1e9)).padStart(9, '0')}`;
const inChargeMobile = `9${String(randomInt(1e9)).padStart(9, '0')}`;
const residentMobile = `9${String(randomInt(1e9)).padStart(9, '0')}`;
const crisisMobile = `9${String(randomInt(1e9)).padStart(9, '0')}`;

async function setting(key: string, value: unknown) {
  await prisma.setting.upsert({
    where: { key },
    create: { key, value: value as object },
    update: { value: value as object },
  });
}

/** A new patient admitted straight into a bed of the test ICU. */
async function admitToIcu() {
  const lastName = `Icu${randomInt(1e9)}`;
  const patient = await prisma.patientPatient.create({
    data: {
      uhid: `TEST/ICU/${newId()}`,
      firstName: 'Icu',
      lastName,
      searchName: `icu ${lastName.toLowerCase()}`,
      gender: 'M',
      dateOfBirth: stringToDbDate('1960-05-05'),
      mobile: `9${String(randomInt(1e9)).padStart(9, '0')}`,
    },
  });
  const bed = ok<{ id: string }>(
    await post('/ipd/beds', { code: unique('IB'), wardId: icuWard.id, category: 'ICU', tariffClass: 'ICU' }, cast.admin),
    201,
  );
  const req = ok<{ id: string }>(
    await post(
      '/ipd/admission-requests',
      {
        patientId: patient.id,
        source: 'ER',
        doctorId: cast.doctorId,
        bedCategory: 'ICU',
        priority: 'EMERGENCY',
        clinicalNote: 'Septic shock',
      },
      cast.desk,
    ),
    201,
  );
  const a = ok<{ id: string }>(
    await post('/ipd/admissions', { requestId: req.id, bedId: bed.id, payer: 'CASH' }, cast.desk),
    201,
  );
  return { a, patient, bedId: bed.id };
}

async function startStay(body: object = {}) {
  const { a, patient } = await admitToIcu();
  const stay = ok<Stay>(
    await post('/icu/stays', { admissionId: a.id, weightKg: 80, diagnosis: 'Septic shock', ...body }, cast.doctor),
    201,
  );
  // the stay began "an hour ago" so values can be charted in the past
  await prisma.icuStay.update({ where: { id: stay.id }, data: { admittedAt: new Date(Date.now() - 3_600_000) } });
  return { stay, a, patient };
}

beforeAll(async () => {
  cast = await setUpCast(app);
  await prisma.setting.deleteMany({ where: { key: { startsWith: 'icu.' } } });
  await setting('icu.nurseMobiles', [nurseMobile]);
  await setting('icu.inChargeMobiles', [inChargeMobile]);
  await setting('icu.residentMobiles', [residentMobile]);
  await setting('icu.crisisMobiles', [crisisMobile]);
  viewer = await loginAs(app, await createTestUser({ roles: ['ANAESTHETIST'] }));
  icuWard = ok<{ id: string }>(
    await post('/ipd/wards', { code: unique('ICU'), name: 'Medical ICU', type: 'ICU', genderRule: 'MIXED' }, cast.admin),
    201,
  );
});

describe('starting a stay', () => {
  it('needs an ICU bed and only one open stay per admission', async () => {
    const { a: general } = await admitPatient(app, cast);
    fails(await post('/icu/stays', { admissionId: general.id }, cast.doctor), 409, 'NOT_IN_ICU_BED');
    fails(await post('/icu/stays', { admissionId: newId() }, cast.doctor), 404, 'ADMISSION_NOT_FOUND');

    const { stay, a } = await startStay();
    expect(stay.codeStatus).toBe('FULL');
    expect(stay.weightKg).toBe(80);
    fails(await post('/icu/stays', { admissionId: a.id }, cast.doctor), 409, 'STAY_EXISTS');

    // the board shows it under the ICU ward
    const board = ok<{ wards: { ward: { id: string }; beds: { stay: { id: string } | null }[] }[] }>(
      await get(`/icu/board?wardId=${icuWard.id}`, viewer),
    );
    expect(board.wards[0]!.beds.some((b) => b.stay?.id === stay.id)).toBe(true);
  });

  it('updates with the version and refuses a stale one', async () => {
    const { stay } = await startStay();
    const v2 = ok<Stay>(await patch(`/icu/stays/${stay.id}`, { version: stay.version, codeStatus: 'DNR' }, cast.doctor));
    expect(v2.codeStatus).toBe('DNR');
    fails(await patch(`/icu/stays/${stay.id}`, { version: stay.version, phase: 'WEANING' }, cast.doctor), 409, 'VERSION_CONFLICT');
  });

  it('keeps writers out without the permission', async () => {
    const { stay } = await startStay();
    expect((await post(`/icu/stays/${stay.id}/flowsheet`, { values: [{ param: 'HR', value: 80 }] }, viewer)).status).toBe(403);
    expect((await post(`/icu/stays/${stay.id}/transfer-out`, { outcome: 'DIED', reason: 'Asystole' }, cast.nurse)).status).toBe(403);
  });
});

describe('flowsheet and alarms', () => {
  it('works out MAP, rejects bad values and raises one alarm per parameter', async () => {
    const { stay } = await startStay();
    const bad = fails(
      await post(`/icu/stays/${stay.id}/flowsheet`, { values: [{ param: 'FIO2', value: 10 }] }, cast.nurse),
      422,
      'VALIDATION_FAILED',
    );
    expect(bad.errors?.[0]?.path).toBe('body.values.0.value');

    const r = ok<FlowResult>(
      await post(
        `/icu/stays/${stay.id}/flowsheet`,
        { values: [{ param: 'SBP', value: 120 }, { param: 'DBP', value: 80 }, { param: 'SPO2', value: 75 }] },
        cast.nurse,
      ),
      201,
    );
    expect(r.entries.find((e) => e.param === 'MAP')?.value).toBe(93);
    expect(r.alarms).toHaveLength(1);
    expect(r.alarms[0]).toMatchObject({ param: 'SPO2', priority: 'CRISIS', level: 0 });
    expect(await prisma.notifyMessage.count({ where: { to: nurseMobile, template: 'icu.alarm' } })).toBeGreaterThan(0);
    expect(await prisma.notifyMessage.count({ where: { to: crisisMobile, template: 'icu.alarm' } })).toBeGreaterThan(0);

    // the same reading again while unacknowledged does not ring again
    const again = ok<FlowResult>(
      await post(`/icu/stays/${stay.id}/flowsheet`, { values: [{ param: 'SPO2', value: 74 }] }, cast.nurse),
      201,
    );
    expect(again.alarms).toHaveLength(0);

    // 4 minutes unacknowledged: the in-charge and the resident are texted
    const alarmId = r.alarms[0]!.id;
    await prisma.icuAlarm.update({ where: { id: alarmId }, data: { raisedAt: new Date(Date.now() - 240_000) } });
    ok(await post('/icu/alarms/escalate', {}, cast.nurse));
    expect((await prisma.icuAlarm.findUniqueOrThrow({ where: { id: alarmId } })).level).toBe(2);
    expect(await prisma.notifyMessage.count({ where: { to: inChargeMobile, template: 'icu.alarm.escalated' } })).toBe(1);
    expect(await prisma.notifyMessage.count({ where: { to: residentMobile, template: 'icu.alarm.escalated' } })).toBe(1);
    ok(await post('/icu/alarms/escalate', {}, cast.nurse)); // nothing more to do
    expect(await prisma.notifyMessage.count({ where: { to: residentMobile, template: 'icu.alarm.escalated' } })).toBe(1);

    const acked = ok<Alarm>(await post(`/icu/alarms/${alarmId}/ack`, { note: 'Suctioned, probe re-sited' }, cast.nurse));
    expect(acked.ackedAt).not.toBeNull();
    fails(await post(`/icu/alarms/${alarmId}/ack`, {}, cast.nurse), 409, 'ALARM_ACKED');
  });

  it('never edits a device value; an artefact closes its alarm', async () => {
    const { stay } = await startStay();
    const r = ok<FlowResult>(
      await post(`/icu/stays/${stay.id}/flowsheet`, { values: [{ param: 'HR', value: 190 }] }, cast.nurse),
      201,
    );
    const entryId = r.entries[0]!.id;
    await prisma.icuFlowEntry.update({ where: { id: entryId }, data: { source: 'DEVICE' } });
    fails(await patch(`/icu/flowsheet/${entryId}`, { value: 95 }, cast.nurse), 423, 'DEVICE_VALUE_READONLY');
    ok(await post(`/icu/flowsheet/${entryId}/artefact`, { reason: 'Lead off, patient moving' }, cast.nurse));
    expect((await prisma.icuAlarm.findUniqueOrThrow({ where: { id: r.alarms[0]!.id } })).ackedAt).not.toBeNull();

    // a typed value can be corrected
    const typed = ok<FlowResult>(
      await post(`/icu/stays/${stay.id}/flowsheet`, { values: [{ param: 'RR', value: 22 }] }, cast.nurse),
      201,
    );
    const fixed = ok<FlowResult>(await patch(`/icu/flowsheet/${typed.entries[0]!.id}`, { value: 24 }, cast.nurse));
    expect(fixed.entries[0]!.value).toBe(24);

    const sheet = ok<{ grid: Record<string, Record<string, number>> }>(await get(`/icu/stays/${stay.id}/flowsheet`, viewer));
    expect(Object.values(sheet.grid.RR ?? {})).toContain(24);
    expect(sheet.grid.HR).toBeUndefined(); // the artefact is left out of the grid
  });
});

describe('support, SOFA and rounds', () => {
  it('scores SOFA from the flowsheet, the ventilator and the pressor dose', async () => {
    const { stay } = await startStay();
    ok(await post(`/icu/stays/${stay.id}/devices`, { kind: 'VENTILATOR', site: 'ETT 8.0' }, cast.nurse), 201);
    fails(await post(`/icu/stays/${stay.id}/devices`, { kind: 'VENTILATOR' }, cast.nurse), 409, 'DEVICE_IN');
    // 8 mg / 50 ml = 160 mcg/ml at 6 ml/h for 80 kg = 0.2 mcg/kg/min
    const withDrip = ok<Stay>(
      await post(
        `/icu/stays/${stay.id}/infusions`,
        { drug: 'Noradrenaline', concentrationMcgPerMl: 160, rateMlH: 6 },
        cast.nurse,
      ),
      201,
    );
    expect(withDrip.infusions[0]!.doseMcgKgMin).toBe(0.2);
    expect(withDrip.support).toMatchObject({ ventilated: true, pressors: true });
    ok(
      await post(
        `/icu/stays/${stay.id}/flowsheet`,
        {
          values: [
            { param: 'MAP', value: 64 },
            { param: 'GCS_E', value: 2 },
            { param: 'GCS_V', value: 3 },
            { param: 'GCS_M', value: 4 },
          ],
        },
        cast.nurse,
      ),
      201,
    );
    const s = ok<{ total: number; parts: Record<string, number | null>; missing: string[] }>(
      await get(`/icu/stays/${stay.id}/sofa`, viewer),
    );
    expect(s.parts.cardiovascular).toBe(4);
    expect(s.parts.cns).toBe(3); // GCS 9
    expect(s.missing).toEqual(expect.arrayContaining(['respiration', 'coagulation', 'liver', 'renal']));
    expect(s.total).toBe(7);
    const saved = ok<Stay>(await post(`/icu/stays/${stay.id}/sofa`, {}, cast.doctor), 201);
    expect(saved.scores[0]!.total).toBe(7);

    // the drip stops: no longer on pressors
    const stopped = ok<Stay>(await post(`/icu/infusions/${withDrip.infusions[0]!.id}/stop`, {}, cast.nurse));
    expect(stopped.support.pressors).toBe(false);
    fails(await post(`/icu/infusions/${withDrip.infusions[0]!.id}/rate`, { rateMlH: 4 }, cast.nurse), 409, 'INFUSION_STOPPED');
  });

  it('records bundles and goals, and reports compliance per device day', async () => {
    const { stay } = await startStay();
    const s = ok<Stay>(await post(`/icu/stays/${stay.id}/devices`, { kind: 'FOLEY' }, cast.nurse), 201);
    expect(s.bundlesDue).toBe(1);
    fails(
      await post(`/icu/stays/${stay.id}/bundles`, { bundle: 'CAUTI', items: { catheterNeeded: true } }, cast.nurse),
      422,
      'VALIDATION_FAILED',
    );
    const done = ok<Stay>(
      await post(
        `/icu/stays/${stay.id}/bundles`,
        {
          bundle: 'CAUTI',
          items: { catheterNeeded: true, closedDrainage: true, bagBelowBladder: true, perinealCare: true },
        },
        cast.nurse,
      ),
    );
    expect(done.today.bundles.find((b) => b.bundle === 'CAUTI')).toMatchObject({ done: true, compliant: true });
    expect(done.bundlesDue).toBe(0);

    fails(await put(`/icu/stays/${stay.id}/goals`, { goals: { flying: true } }, cast.doctor), 422, 'VALIDATION_FAILED');
    const g = ok<Stay>(await put(`/icu/stays/${stay.id}/goals`, { goals: { nutrition: true }, targets: 'MAP > 65' }, cast.doctor));
    expect(g.today.goals).not.toBeNull();

    const today = dateIST();
    const report = ok<{ bundles: { bundle: string; deviceDays: number; compliant: number }[] }>(
      await get(`/icu/reports/bundles?from=${today}&to=${today}&wardId=${icuWard.id}`, viewer),
    );
    const cauti = report.bundles.find((b) => b.bundle === 'CAUTI')!;
    expect(cauti.deviceDays).toBeGreaterThanOrEqual(1);
    expect(cauti.compliant).toBeGreaterThanOrEqual(1);
  });
});

describe('transfer out', () => {
  it('needs every criterion and a handover; the step-down asks IPD and closes devices', async () => {
    const { stay, a } = await startStay();
    ok(await post(`/icu/stays/${stay.id}/devices`, { kind: 'CVC', site: 'Right IJ' }, cast.nurse), 201);
    const ward = ok<{ id: string }>(
      await post('/ipd/wards', { code: unique('W'), name: 'Step-down ward', type: 'GENERAL', genderRule: 'MIXED' }, cast.admin),
      201,
    );
    const handover = { situation: 'Off pressors 24 h, on room air' };
    const unmet = fails(
      await post(
        `/icu/stays/${stay.id}/transfer-out`,
        { outcome: 'STEP_DOWN', toWardId: ward.id, handover, criteria: { haemodynamicallyStable: true } },
        cast.doctor,
      ),
      422,
      'TRANSFER_CRITERIA',
    );
    expect(unmet.errors?.length).toBe(4);

    const criteria = {
      haemodynamicallyStable: true,
      respiratoryStable: true,
      noIcuMonitoring: true,
      neuroStable: true,
      receivingAccepted: true,
    };
    const closed = ok<Stay>(
      await post(`/icu/stays/${stay.id}/transfer-out`, { outcome: 'STEP_DOWN', toWardId: ward.id, handover, criteria }, cast.doctor),
    );
    expect(closed.outcome).toBe('STEP_DOWN');
    expect(closed.closedAt).not.toBeNull();
    expect(closed.devices.every((d) => d.removedAt)).toBe(true);
    const t = await prisma.ipdTransfer.findFirst({ where: { admissionId: a.id, toWardId: ward.id } });
    expect(t?.type).toBe('STEP_DOWN');
    expect(closed.transferOut?.transferId).toBe(t?.id);

    fails(await post(`/icu/stays/${stay.id}/flowsheet`, { values: [{ param: 'HR', value: 80 }] }, cast.nurse), 409, 'STAY_CLOSED');
  });

  it('closes a stay on death without the criteria', async () => {
    const { stay } = await startStay();
    const closed = ok<Stay>(
      await post(`/icu/stays/${stay.id}/transfer-out`, { outcome: 'DIED', reason: 'Refractory shock' }, cast.doctor),
    );
    expect(closed.outcome).toBe('DIED');
  });
});
