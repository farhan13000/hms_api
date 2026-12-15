import { Router } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { keepFresh } from '../../../test/auth-helpers.js';
import {
  admitPatient,
  as,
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
import { ipdRouter } from '../ipd/routes.js';
import { nursingRouter } from '../nursing/routes.js';
import { emrInpatientRouter } from './ip-routes.js';

const router = Router();
router.use(authRouter);
router.use(ipdRouter);
router.use(emrInpatientRouter);
router.use(nursingRouter);
const app = makeApp(router);
const { get, post, put, patch } = client(app);

type Order = {
  id: string;
  orderNo: string;
  status: string;
  title: string;
  medication: { highRisk: boolean; frequency: string; prn: boolean } | null;
  warnings: { type: string }[];
  dosesScheduled: number;
};
type IpNote = { id: string; status: string; lateEntry: boolean; addenda: unknown[] };
type Summary = {
  status: string;
  finalDiagnosis: string;
  investigations: string;
  medications: { drugName: string }[];
  addenda: unknown[];
};
type Death = { status: string };

let cast: Cast;
const HOUR = 3_600_000;

beforeAll(async () => {
  cast = await setUpCast(app);
});
beforeEach(async () => {
  await keepFresh(
    app,
    ...Object.values(cast).filter((v): v is Cast['admin'] => typeof v === 'object' && 'accessToken' in v),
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

const medOrder = (overrides: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  category: 'MEDICATION',
  ...extra,
  medication: {
    drugName: 'Ceftriaxone 1 g inj',
    genericName: 'Ceftriaxone',
    dose: 1,
    doseUnit: 'g',
    route: 'IV',
    frequency: 'BD',
    ...overrides,
  },
});
const doses = (orderId: string) =>
  prisma.nursingMarDose.findMany({ where: { orderId }, orderBy: { scheduledAt: 'asc' } });

describe('orders', () => {
  it('a medication order gets an ORD number and its MAR doses at the slot times for the course', async () => {
    const { a } = await admitPatient(app, cast);
    const startAt = new Date(Date.now() + HOUR).toISOString();
    const o = ok<Order>(
      await post(`/emr/admissions/${a.id}/orders`, medOrder({ durationDays: 3 }, { startAt }), cast.doctor),
      201,
    );
    expect(o.orderNo).toMatch(/^ORD\/\d{4}-\d{2}\/\d{6}$/);
    expect(o.status).toBe('ACTIVE');
    // BD = 1-0-1 at 08:00 and 20:00 IST: 6 doses in 3 days
    const rows = await doses(o.id);
    expect(rows).toHaveLength(6);
    expect(o.dosesScheduled).toBe(6);
    for (const d of rows) {
      const ist = new Date(d.scheduledAt.getTime() + 5.5 * HOUR).toISOString().slice(11, 16);
      expect(['08:00', '20:00']).toContain(ist);
      expect(d.status).toBe('DUE');
      expect(d.dose.toNumber()).toBe(1);
    }
  });

  it('STAT gives one dose now, SOS none; insulin is high-risk; duplicates warn but do not block', async () => {
    const { a } = await admitPatient(app, cast);
    const stat = ok<Order>(
      await post(
        `/emr/admissions/${a.id}/orders`,
        medOrder({ frequency: 'STAT' }, { priority: 'STAT' }),
        cast.doctor,
      ),
      201,
    );
    expect((await doses(stat.id)).length).toBe(1);
    const sos = ok<Order>(
      await post(
        `/emr/admissions/${a.id}/orders`,
        medOrder({
          drugName: 'Paracetamol 650',
          genericName: 'Paracetamol',
          dose: 650,
          doseUnit: 'mg',
          route: 'ORAL',
          frequency: 'SOS',
        }),
        cast.doctor,
      ),
      201,
    );
    expect(sos.medication).toMatchObject({ prn: true, frequency: 'SOS' });
    expect(await doses(sos.id)).toHaveLength(0);
    const again = ok<Order>(await post(`/emr/admissions/${a.id}/orders`, medOrder(), cast.doctor), 201);
    expect(again.warnings.map((w) => w.type)).toContain('DUPLICATE_DRUG');
    const insulin = ok<Order>(
      await post(
        `/emr/admissions/${a.id}/orders`,
        medOrder({
          drugName: 'Human Actrapid',
          genericName: 'Insulin regular',
          dose: 6,
          doseUnit: 'unit',
          route: 'SC',
          frequency: 'TDS',
        }),
        cast.doctor,
      ),
      201,
    );
    expect(insulin.medication?.highRisk).toBe(true);
  });

  it('only a prescriber orders medicines; a nurse cannot order at all; other orders need emr.write', async () => {
    const { a } = await admitPatient(app, cast);
    fails(await post(`/emr/admissions/${a.id}/orders`, medOrder(), cast.nurse), 403, 'PERMISSION_DENIED');
    const lab = ok<Order>(
      await post(
        `/emr/admissions/${a.id}/orders`,
        { category: 'LAB', title: 'CBC, CRP', code: 'CBC', priority: 'URGENT' },
        cast.doctor,
      ),
      201,
    );
    expect(lab.title).toBe('CBC, CRP');
    fails(
      await post(`/emr/admissions/${a.id}/orders`, medOrder({ frequency: 'thrice' }), cast.doctor),
      422,
      'VALIDATION_FAILED',
    );
    const list = ok<{ items: Order[] }>(await get(`/emr/admissions/${a.id}/orders`, cast.nurse));
    expect(list.items.map((o) => o.id)).toEqual([lab.id]);
  });

  it('stopping an order cancels only its future MAR doses; CANCELLED before any dose, DISCONTINUED after', async () => {
    const { a } = await admitPatient(app, cast);
    const startAt = new Date(Date.now() - 12.5 * HOUR).toISOString();
    const o = ok<Order>(
      await post(`/emr/admissions/${a.id}/orders`, medOrder({ frequency: 'Q6H' }, { startAt }), cast.doctor),
      201,
    );
    const before = await doses(o.id);
    const past = before.filter((d) => d.scheduledAt.getTime() < Date.now());
    const future = before.filter((d) => d.scheduledAt.getTime() > Date.now());
    expect(past).toHaveLength(3); // -12.5 h, -6.5 h, -30 min
    expect(future.length).toBeGreaterThan(5); // 48 h ahead
    // give the dose due 30 minutes ago (inside the ±60 min window); the order is free text, so the scanned item
    // must have the ordered generic
    const recent = past[2]!;
    const wrong = await newDrug('Azee 500', 'Azithromycin');
    fails(
      await post(
        `/nursing/mar/${recent.id}/administer`,
        { wristbandCode: a.ipNo, drugCode: wrong.barcode!, doseGiven: 1 },
        cast.nurse,
      ),
      422,
      'DRUG_MISMATCH',
    );
    const drug = await newDrug('Monocef 1 g', 'Ceftriaxone');
    ok(
      await post(
        `/nursing/mar/${recent.id}/administer`,
        { wristbandCode: a.ipNo, drugCode: drug.barcode!, doseGiven: 1 },
        cast.nurse,
      ),
    );
    fails(
      await post(`/emr/orders/${o.id}/stop`, { reason: 'Culture sensitive' }, cast.nurse),
      403,
      'PERMISSION_DENIED',
    );
    const stopped = ok<Order>(
      await post(`/emr/orders/${o.id}/stop`, { reason: 'Switch to oral' }, cast.doctor),
    );
    expect(stopped.status).toBe('DISCONTINUED');
    const after = await doses(o.id);
    expect(
      after.filter((d) => d.scheduledAt.getTime() > Date.now()).every((d) => d.status === 'CANCELLED'),
    ).toBe(true);
    expect(after.find((d) => d.id === recent.id)?.status).toBe('GIVEN');
    expect(
      after.filter((d) => d.id !== recent.id && d.scheduledAt.getTime() < Date.now()).map((d) => d.status),
    ).toEqual(['DUE', 'DUE']);
    fails(await post(`/emr/orders/${o.id}/stop`, { reason: 'Again' }, cast.doctor), 409, 'ORDER_NOT_ACTIVE');

    const unused = ok<Order>(
      await post(`/emr/admissions/${a.id}/orders`, medOrder({ frequency: 'OD' }), cast.doctor),
      201,
    );
    const cancelled = ok<Order>(
      await post(`/emr/orders/${unused.id}/stop`, { reason: 'Ordered by mistake' }, cast.doctor),
    );
    expect(cancelled.status).toBe('CANCELLED');
    expect((await doses(unused.id)).every((d) => d.status === 'CANCELLED')).toBe(true);
  });

  it('no orders after discharge is advised and the patient has gone', async () => {
    const { a } = await admitPatient(app, cast);
    await prisma.ipdAdmission.update({
      where: { id: a.id },
      data: { status: 'DISCHARGED', dischargedAt: new Date() },
    });
    fails(await post(`/emr/admissions/${a.id}/orders`, medOrder(), cast.doctor), 409, 'INVALID_STATE');
  });
});

describe('IP notes', () => {
  it('the writer signs; signed is locked (service and database); a consultant visit charges once', async () => {
    const { a, patient } = await admitPatient(app, cast);
    const n = ok<IpNote>(
      await post(
        `/emr/admissions/${a.id}/notes`,
        { type: 'CONSULTANT_VISIT', subjective: 'Feels better', assessment: 'Improving', plan: 'Continue' },
        cast.doctor,
      ),
      201,
    );
    expect(n.status).toBe('DRAFT');
    fails(await post(`/emr/ip-notes/${n.id}/sign`, {}, cast.otherDoctor), 403, 'NOT_AUTHOR');
    ok<IpNote>(await post(`/emr/ip-notes/${n.id}/sign`, {}, cast.doctor));
    fails(await post(`/emr/ip-notes/${n.id}/sign`, {}, cast.doctor), 409, 'NOTE_LOCKED');
    fails(await patch(`/emr/ip-notes/${n.id}`, { plan: 'Changed' }, cast.doctor), 409, 'NOTE_LOCKED');
    await expect(prisma.emrIpNote.update({ where: { id: n.id }, data: { plan: 'x' } })).rejects.toThrow(
      /signed/,
    );

    const charges = await prisma.billingCharge.findMany({
      where: { sourceModule: 'IPD_VISIT', sourceRef: n.id },
    });
    expect(charges).toHaveLength(1);
    expect(charges[0]).toMatchObject({ patientId: patient.id, rate: 80_000n, qty: 1, status: 'OPEN' });

    const withAddendum = ok<IpNote>(
      await post(`/emr/ip-notes/${n.id}/addenda`, { text: 'BP 130/80 later', reason: 'Missed' }, cast.doctor),
      201,
    );
    expect(withAddendum.addenda).toHaveLength(1);
  });

  it('a progress note written over an hour later is a late entry; a referral needs a destination', async () => {
    const { a } = await admitPatient(app, cast);
    fails(
      await post(`/emr/admissions/${a.id}/notes`, { type: 'REFERRAL', plan: 'Cardiology' }, cast.doctor),
      422,
      'VALIDATION_FAILED',
    );
    await prisma.ipdAdmission.update({
      where: { id: a.id },
      data: { admittedAt: new Date(Date.now() - 5 * HOUR) },
    });
    const n = ok<IpNote>(
      await post(
        `/emr/admissions/${a.id}/notes`,
        {
          type: 'PROGRESS',
          subjective: 'Fever settled',
          eventAt: new Date(Date.now() - 3 * HOUR).toISOString(),
        },
        cast.doctor,
      ),
      201,
    );
    expect(n.lateEntry).toBe(true);
  });
});

describe('discharge summary', () => {
  it('auto-fills, is signed by the admitting doctor after advice, clears the checklist, then never changes', async () => {
    const { a } = await admitPatient(app, cast);
    ok(
      await post(
        `/emr/admissions/${a.id}/orders`,
        medOrder({
          drugName: 'Augmentin 625',
          genericName: 'Amoxicillin + clavulanate',
          dose: 625,
          doseUnit: 'mg',
          route: 'ORAL',
        }),
        cast.doctor,
      ),
      201,
    );
    ok(
      await post(
        `/emr/admissions/${a.id}/orders`,
        { category: 'RADIOLOGY', title: 'Chest X-ray PA' },
        cast.doctor,
      ),
      201,
    );
    fails(await get(`/emr/admissions/${a.id}/discharge-summary`, cast.doctor), 404, 'SUMMARY_NOT_FOUND');
    const draft = ok<Summary>(await post(`/emr/admissions/${a.id}/discharge-summary`, {}, cast.doctor));
    expect(draft.finalDiagnosis).toBe('Community-acquired pneumonia');
    expect(draft.investigations).toContain('Chest X-ray PA');
    expect(draft.medications.map((m) => m.drugName)).toEqual(['Augmentin 625']);

    fails(
      await post(`/emr/admissions/${a.id}/discharge-summary/sign`, {}, cast.doctor),
      409,
      'INVALID_STATE',
    );
    ok(await post(`/ipd/admissions/${a.id}/discharge-advice`, {}, cast.doctor));
    fails(
      await post(`/emr/admissions/${a.id}/discharge-summary/sign`, {}, cast.otherDoctor),
      403,
      'NOT_ADMITTING_DOCTOR',
    );
    fails(
      await post(`/emr/admissions/${a.id}/discharge-summary/sign`, {}, cast.doctor),
      422,
      'SUMMARY_INCOMPLETE',
    );
    ok(
      await put(
        `/emr/admissions/${a.id}/discharge-summary`,
        {
          icd10Code: 'j18.9',
          conditionAtDischarge: 'Stable, afebrile',
          adviceHi: 'दवा समय पर लें',
          followUpDate: '2027-01-04',
        },
        cast.doctor,
      ),
    );
    const signed = ok<Summary>(await post(`/emr/admissions/${a.id}/discharge-summary/sign`, {}, cast.doctor));
    expect(signed.status).toBe('SIGNED');

    const item = await prisma.ipdDischargeItem.findUniqueOrThrow({
      where: { admissionId_item: { admissionId: a.id, item: 'SUMMARY' } },
    });
    expect(item.status).toBe('DONE');

    fails(
      await put(`/emr/admissions/${a.id}/discharge-summary`, { hospitalCourse: 'x' }, cast.doctor),
      409,
      'SUMMARY_LOCKED',
    );
    await expect(
      prisma.emrDischargeSummary.update({ where: { admissionId: a.id }, data: { hospitalCourse: 'x' } }),
    ).rejects.toThrow(/signed/);
    await expect(prisma.emrDischargeSummary.delete({ where: { admissionId: a.id } })).rejects.toThrow();

    const withAddendum = ok<Summary>(
      await post(
        `/emr/admissions/${a.id}/discharge-summary/addenda`,
        { text: 'Culture: S. pneumoniae', reason: 'Report came late' },
        cast.doctor,
      ),
      201,
    );
    expect(withAddendum.addenda).toHaveLength(1);

    const pdf = await request(app).get(`/emr/admissions/${a.id}/discharge-summary/pdf`).set(as(cast.nurse));
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toContain('application/pdf');
  });
});

describe('death record', () => {
  it('is submitted by one person and approved by another; final afterwards; prints only when approved', async () => {
    const { a } = await admitPatient(app, cast);
    await prisma.ipdAdmission.update({
      where: { id: a.id },
      data: { admittedAt: new Date(Date.now() - 48 * HOUR) },
    });
    const deathAt = new Date(Date.now() - 10 * 60_000).toISOString();
    ok<Death>(
      await put(
        `/emr/admissions/${a.id}/death-record`,
        { causeA: 'Septic shock', intervalA: '2 days' },
        cast.doctor,
      ),
    );
    fails(
      await post(`/emr/admissions/${a.id}/death-record/submit`, {}, cast.doctor),
      422,
      'DEATH_RECORD_INCOMPLETE',
    );
    ok(
      await put(
        `/emr/admissions/${a.id}/death-record`,
        {
          deathAt,
          causeB: 'Pneumonia',
          intervalB: '6 days',
          summary: 'Admitted with pneumonia; died despite treatment.',
        },
        cast.doctor,
      ),
    );
    fails(
      await get(`/emr/admissions/${a.id}/death-record/pdf`, cast.doctor),
      409,
      'DEATH_RECORD_NOT_APPROVED',
    );
    ok(await post(`/emr/admissions/${a.id}/death-record/submit`, {}, cast.admin));
    fails(
      await put(`/emr/admissions/${a.id}/death-record`, { summary: 'x' }, cast.doctor),
      409,
      'DEATH_RECORD_LOCKED',
    );
    fails(
      await post(`/emr/admissions/${a.id}/death-record/approve`, {}, cast.doctor),
      403,
      'PERMISSION_DENIED',
    );
    fails(await post(`/emr/admissions/${a.id}/death-record/approve`, {}, cast.admin), 403, 'SAME_PERSON');
    const approved = ok<Death>(await post(`/emr/admissions/${a.id}/death-record/approve`, {}, cast.hod));
    expect(approved.status).toBe('APPROVED');
    await expect(
      prisma.emrDeathRecord.update({ where: { admissionId: a.id }, data: { summary: 'x' } }),
    ).rejects.toThrow(/approved/);
    const pdf = await request(app).get(`/emr/admissions/${a.id}/death-record/pdf`).set(as(cast.hod));
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toContain('application/pdf');
  });
});
