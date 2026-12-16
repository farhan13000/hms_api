import { Router } from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { keepFresh } from '../../../test/auth-helpers.js';
import {
  admitPatient,
  client,
  fails,
  newDrug,
  ok,
  setUpCast,
  type Cast,
} from '../../../test/inpatient-fixtures.js';
import { makeApp } from '../../../test/make-app.js';
import { prisma } from '../../lib/prisma.js';
import { authRouter } from '../auth/routes.js';
import { emrInpatientRouter } from '../emr/ip-routes.js';
import { ipdRouter } from '../ipd/routes.js';
import { nursingRouter } from './routes.js';

const router = Router();
router.use(authRouter);
router.use(ipdRouter);
router.use(emrInpatientRouter);
router.use(nursingRouter);
const app = makeApp(router);
const { get, post, put } = client(app);

type Dose = {
  id: string;
  status: string;
  late: boolean;
  reason: string | null;
  witness: { id: string } | null;
  timing: string | null;
};
type Mar = {
  orders: {
    orderId: string;
    highRisk: boolean;
    barcode: string | null;
    itemCode: string | null;
    doses: Dose[];
  }[];
};

let cast: Cast;
const HOUR = 3_600_000;

beforeAll(async () => {
  cast = await setUpCast(app);
});
beforeEach(async () => {
  await keepFresh(
    app,
    cast.admin,
    cast.desk,
    cast.sister,
    cast.doctor,
    cast.otherDoctor,
    cast.nurse,
    cast.nurse2,
    cast.hod,
  );
});
afterAll(async () => {
  await prisma.setting.deleteMany({
    where: {
      OR: [
        { key: { startsWith: 'ipd.' } },
        { key: { startsWith: 'nursing.' } },
        { key: { startsWith: 'emr.' } },
      ],
    },
  });
  await prisma.$disconnect();
});

/** An admitted patient with a STAT order of a formulary drug: one dose due now. */
async function withStatDose(drug: { name: string; generic: string; dose?: number; unit?: string }) {
  const { a, patient } = await admitPatient(app, cast);
  const item = await newDrug(drug.name, drug.generic);
  const order = ok<{ id: string }>(
    await post(
      `/emr/admissions/${a.id}/orders`,
      {
        category: 'MEDICATION',
        priority: 'STAT',
        medication: {
          stockItemId: item.id,
          drugName: drug.name,
          genericName: drug.generic,
          dose: drug.dose ?? 1,
          doseUnit: drug.unit ?? 'g',
          route: 'IV',
          frequency: 'STAT',
        },
      },
      cast.doctor,
    ),
    201,
  );
  const dose = await prisma.nursingMarDose.findFirstOrThrow({ where: { orderId: order.id } });
  return { a, patient, item, orderId: order.id, doseId: dose.id };
}

describe('MAR administration', () => {
  it('blocks a wrong-patient scan (422 PATIENT_MISMATCH) and saves nothing; the right wristband gives the dose', async () => {
    const { a, item, doseId } = await withStatDose({ name: 'Monocef 1 g', generic: 'Ceftriaxone' });
    const other = await admitPatient(app, cast);
    fails(
      await post(
        `/nursing/mar/${doseId}/administer`,
        { wristbandCode: other.a.ipNo, drugCode: item.barcode!, doseGiven: 1 },
        cast.nurse,
      ),
      422,
      'PATIENT_MISMATCH',
    );
    expect((await prisma.nursingMarDose.findUniqueOrThrow({ where: { id: doseId } })).status).toBe('DUE');
    fails(
      await post(
        `/nursing/mar/${doseId}/administer`,
        { wristbandCode: a.ipNo, drugCode: item.barcode!, doseGiven: 2 },
        cast.nurse,
      ),
      422,
      'DOSE_MISMATCH',
    );
    fails(
      await post(
        `/nursing/mar/${doseId}/administer`,
        { wristbandCode: a.ipNo, drugCode: item.barcode!, doseGiven: 1 },
        cast.desk,
      ),
      403,
      'PERMISSION_DENIED',
    );
    const given = ok<Dose>(
      await post(
        `/nursing/mar/${doseId}/administer`,
        { wristbandCode: a.ipNo.toLowerCase(), drugCode: item.code, doseGiven: 1 },
        cast.nurse,
      ),
    );
    expect(given).toMatchObject({ status: 'GIVEN', late: false });
    fails(
      await post(
        `/nursing/mar/${doseId}/administer`,
        { wristbandCode: a.ipNo, drugCode: item.barcode!, doseGiven: 1 },
        cast.nurse,
      ),
      409,
      'DOSE_NOT_DUE',
    );
    // a recorded dose is final in the database too
    await expect(
      prisma.nursingMarDose.update({ where: { id: doseId }, data: { reason: 'x' } }),
    ).rejects.toThrow(/recorded/);
  });

  it('accepts the UHID wristband; outside the time window needs a reason and is marked late', async () => {
    const { a, patient } = await admitPatient(app, cast);
    const item = await newDrug('Pan 40 inj', 'Pantoprazole');
    const startAt = new Date(Date.now() + 5 * HOUR).toISOString();
    const order = ok<{ id: string }>(
      await post(
        `/emr/admissions/${a.id}/orders`,
        {
          category: 'MEDICATION',
          startAt,
          medication: {
            stockItemId: item.id,
            drugName: 'Pan 40 inj',
            genericName: 'Pantoprazole',
            dose: 40,
            doseUnit: 'mg',
            route: 'IV',
            frequency: 'Q24H',
          },
        },
        cast.doctor,
      ),
      201,
    );
    const dose = await prisma.nursingMarDose.findFirstOrThrow({
      where: { orderId: order.id },
      orderBy: { scheduledAt: 'asc' },
    });
    const body = { wristbandCode: patient.uhid, drugCode: item.barcode!, doseGiven: 40 };
    fails(await post(`/nursing/mar/${dose.id}/administer`, body, cast.nurse), 422, 'LATE_REASON_REQUIRED');
    const given = ok<Dose>(
      await post(`/nursing/mar/${dose.id}/administer`, { ...body, reason: 'Going to OT' }, cast.nurse),
    );
    expect(given).toMatchObject({ status: 'GIVEN', late: true, reason: 'Going to OT' });
  });

  it('a high-risk drug needs a second nurse who signs in; nothing is saved without one', async () => {
    const { a, item, doseId } = await withStatDose({
      name: 'Human Actrapid',
      generic: 'Insulin regular',
      dose: 6,
      unit: 'unit',
    });
    const body = { wristbandCode: a.ipNo, drugCode: item.barcode!, doseGiven: 6 };
    fails(await post(`/nursing/mar/${doseId}/administer`, body, cast.nurse), 422, 'WITNESS_REQUIRED');
    expect((await prisma.nursingMarDose.findUniqueOrThrow({ where: { id: doseId } })).status).toBe('DUE');
    fails(
      await post(`/nursing/mar/${doseId}/administer`, { ...body, witness: cast.creds.nurse }, cast.nurse),
      422,
      'WITNESS_INVALID',
    );
    fails(
      await post(
        `/nursing/mar/${doseId}/administer`,
        { ...body, witness: { ...cast.creds.nurse2, password: 'wrong-one' } },
        cast.nurse,
      ),
      422,
      'WITNESS_INVALID',
    );
    fails(
      await post(`/nursing/mar/${doseId}/administer`, { ...body, witness: cast.creds.desk }, cast.nurse),
      422,
      'WITNESS_INVALID',
    );
    const given = ok<Dose>(
      await post(`/nursing/mar/${doseId}/administer`, { ...body, witness: cast.creds.nurse2 }, cast.nurse),
    );
    expect(given.status).toBe('GIVEN');
    expect(given.witness).not.toBeNull();
  });

  it('a dose is held or refused with a reason; an SOS dose is given when needed', async () => {
    const { a, item, doseId } = await withStatDose({
      name: 'Lasix inj',
      generic: 'Furosemide',
      dose: 20,
      unit: 'mg',
    });
    fails(
      await post(`/nursing/mar/${doseId}/not-given`, { status: 'HELD', reason: '' }, cast.nurse),
      422,
      'VALIDATION_FAILED',
    );
    const held = ok<Dose>(
      await post(
        `/nursing/mar/${doseId}/not-given`,
        { status: 'HELD', reason: 'BP 88/50, doctor informed' },
        cast.nurse,
      ),
    );
    expect(held).toMatchObject({ status: 'HELD', reason: 'BP 88/50, doctor informed' });

    const prnItem = await newDrug('Dolo 650', 'Paracetamol');
    const prn = ok<{ id: string }>(
      await post(
        `/emr/admissions/${a.id}/orders`,
        {
          category: 'MEDICATION',
          medication: {
            stockItemId: prnItem.id,
            drugName: 'Dolo 650',
            genericName: 'Paracetamol',
            dose: 650,
            doseUnit: 'mg',
            route: 'ORAL',
            frequency: 'SOS',
          },
        },
        cast.doctor,
      ),
      201,
    );
    fails(
      await post(
        `/nursing/admissions/${a.id}/mar/prn`,
        {
          orderId: prn.id,
          wristbandCode: a.ipNo,
          drugCode: item.barcode!,
          doseGiven: 650,
          reason: 'Fever 101',
        },
        cast.nurse,
      ),
      422,
      'DRUG_MISMATCH',
    );
    const given = ok<Dose>(
      await post(
        `/nursing/admissions/${a.id}/mar/prn`,
        {
          orderId: prn.id,
          wristbandCode: a.ipNo,
          drugCode: prnItem.barcode!,
          doseGiven: 650,
          reason: 'Fever 101',
        },
        cast.nurse,
      ),
      201,
    );
    expect(given.status).toBe('GIVEN');
    const marView = ok<Mar>(await get(`/nursing/admissions/${a.id}/mar`, cast.nurse));
    const prnRow = marView.orders.find((o) => o.orderId === prn.id);
    expect(prnRow?.doses).toHaveLength(1);
    // the MAR carries the ordered item's barcode, so a scan finds the order on the screen
    expect(prnRow).toMatchObject({ barcode: prnItem.barcode, itemCode: prnItem.code });
  });
});

describe('ward charts', () => {
  it('vitals get NEWS2, the next set is due per the doctor order, and the ward list shows it', async () => {
    const { a, wardId } = await admitPatient(app, cast);
    ok(
      await post(
        `/emr/admissions/${a.id}/orders`,
        { category: 'NURSING', title: 'Vitals 2-hourly', code: 'VITALS', everyHours: 2 },
        cast.doctor,
      ),
      201,
    );
    const v = ok<{ news2: number; news2Risk: string }>(
      await post(
        `/nursing/admissions/${a.id}/vitals`,
        {
          temperatureF: 102.2,
          pulse: 115,
          bpSystolic: 95,
          bpDiastolic: 60,
          respRate: 26,
          spo2: 93,
          onOxygen: true,
          consciousness: 'A',
        },
        cast.nurse,
      ),
      201,
    );
    expect(v).toMatchObject({ news2: 12, news2Risk: 'HIGH' });
    const chart = ok<{ everyHours: number; nextDueAt: string; overdue: boolean }>(
      await get(`/nursing/admissions/${a.id}/vitals`, cast.doctor),
    );
    expect(chart.everyHours).toBe(2);
    expect(chart.overdue).toBe(false);
    const ward = ok<{ items: { admissionId: string; news2: number; vitalsOverdue: boolean }[] }>(
      await get(`/nursing/ward?wardId=${wardId}`, cast.nurse),
    );
    expect(ward.items).toEqual([
      expect.objectContaining({
        admissionId: a.id,
        news2: 12,
        vitalsOverdue: false,
        doctor: { id: cast.doctorId, name: 'Dr Inpatient Rao' },
      }),
    ]);
    // "my patients": the admitting doctor's filter, on the ward list and the admissions list
    const mine = ok<{ items: { admissionId: string }[] }>(
      await get(`/nursing/ward?wardId=${wardId}&doctorId=${cast.doctorId}`, cast.doctor),
    );
    expect(mine.items.map((i) => i.admissionId)).toEqual([a.id]);
    const otherDoctor = '0193f5d0-0000-7000-8000-000000000000';
    const none = ok<{ items: unknown[] }>(
      await get(`/nursing/ward?wardId=${wardId}&doctorId=${otherDoctor}`, cast.doctor),
    );
    expect(none.items).toEqual([]);
    const listed = ok<{ items: { id: string }[] }>(
      await get(`/ipd/admissions?doctorId=${cast.doctorId}&wardId=${wardId}`, cast.doctor),
    );
    expect(listed.items.map((i) => i.id)).toEqual([a.id]);
    const notListed = ok<{ items: unknown[] }>(
      await get(`/ipd/admissions?doctorId=${otherDoctor}&wardId=${wardId}`, cast.doctor),
    );
    expect(notListed.items).toEqual([]);
  });

  it('intake / output, notes, risk scores, assessment and tasks', async () => {
    const { a } = await admitPatient(app, cast);
    await prisma.ipdAdmission.update({
      where: { id: a.id },
      data: { admittedAt: new Date(Date.now() - 10 * HOUR) },
    });
    ok(
      await post(
        `/nursing/admissions/${a.id}/io`,
        { direction: 'INTAKE', kind: 'IV', volumeMl: 1000 },
        cast.nurse,
      ),
      201,
    );
    ok(
      await post(
        `/nursing/admissions/${a.id}/io`,
        { direction: 'OUTPUT', kind: 'URINE', volumeMl: 400 },
        cast.nurse,
      ),
      201,
    );
    fails(
      await post(
        `/nursing/admissions/${a.id}/io`,
        { direction: 'OUTPUT', kind: 'IV', volumeMl: 10 },
        cast.nurse,
      ),
      422,
      'VALIDATION_FAILED',
    );
    const io = ok<{ days: { intakeMl: number; outputMl: number; balanceMl: number }[] }>(
      await get(`/nursing/admissions/${a.id}/io`, cast.nurse),
    );
    expect(io.days.reduce((s, d) => s + d.balanceMl, 0)).toBe(600);

    const note = ok<{ lateEntry: boolean; shift: string }>(
      await post(
        `/nursing/admissions/${a.id}/notes`,
        { text: 'Patient restless at night', eventAt: new Date(Date.now() - 3 * HOUR).toISOString() },
        cast.nurse,
      ),
      201,
    );
    expect(note.lateEntry).toBe(true);
    const morse = ok<{ score: number; level: string }>(
      await post(
        `/nursing/admissions/${a.id}/risk-scores`,
        {
          kind: 'MORSE',
          items: {
            historyOfFalling: true,
            secondaryDiagnosis: true,
            ambulatoryAid: 'NONE',
            ivOrHeparinLock: true,
            gait: 'WEAK',
            mentalStatus: 'ORIENTED',
          },
        },
        cast.nurse,
      ),
      201,
    );
    expect(morse).toMatchObject({ score: 70, level: 'HIGH' });
    ok(
      await put(
        `/nursing/admissions/${a.id}/assessment`,
        { data: { skin: 'Intact', mobility: 'Bed-bound' } },
        cast.nurse,
      ),
    );
    const task = ok<{ id: string; status: string }>(
      await post(
        `/nursing/admissions/${a.id}/tasks`,
        { title: 'Turn every 2 hours', dueAt: new Date(Date.now() + HOUR).toISOString() },
        cast.nurse,
      ),
      201,
    );
    ok(await post(`/nursing/tasks/${task.id}/done`, {}, cast.nurse));
    fails(
      await post(`/nursing/tasks/${task.id}/cancel`, { reason: 'Not needed' }, cast.nurse),
      409,
      'TASK_NOT_OPEN',
    );
    ok(
      await post(
        `/nursing/admissions/${a.id}/handovers`,
        { situation: 'Febrile, on IV antibiotics', recommendation: 'Repeat vitals 2 h' },
        cast.nurse,
      ),
      201,
    );
    fails(
      await post(`/nursing/admissions/${a.id}/notes`, { text: 'x' }, cast.doctor),
      403,
      'PERMISSION_DENIED',
    );
  });
});
