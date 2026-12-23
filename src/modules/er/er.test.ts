// Emergency (A19) through the API: quick registration (unknown patients), triage and re-triage, bays, treatment and
// charges, the MLC register (police required, signed records, gapless numbers), dispositions (admit with and without
// a bed, LAMA, death, LWBS), merge of an unknown patient, emergency codes and pre-alerts, and the track board.
import { randomInt } from 'node:crypto';
import { Router } from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestUser, keepFresh, loginAs, type LoggedIn } from '../../../test/auth-helpers.js';
import { client, fails, ok, setUpCast, unique, type Cast } from '../../../test/inpatient-fixtures.js';
import { makeApp } from '../../../test/make-app.js';
import { newId } from '../../lib/ids.js';
import { prisma } from '../../lib/prisma.js';
import { stringToDbDate } from '../../lib/time.js';
import { authRouter } from '../auth/routes.js';
import { ipdRouter } from '../ipd/routes.js';
import { patientRouter } from '../patient/routes.js';
import { erRouter } from './routes.js';

const router = Router();
router.use(authRouter);
router.use(patientRouter);
router.use(ipdRouter);
router.use(erRouter);
const app = makeApp(router);
const { get, post, patch } = client(app);

type Patient = {
  id: string;
  uhid: string;
  fullName: string;
  isUnknown: boolean;
  mergedFrom: { uhid: string } | null;
};
type Visit = {
  id: string;
  visitNo: string;
  patient: Patient;
  status: string;
  esi: number | null;
  triagedAt: string | null;
  seenAt: string | null;
  nextTriageAt: string | null;
  bay: { id: string; code: string } | null;
  mlc: boolean;
  mlcRecord: { mlcNo: string; signed: boolean } | null;
  disposition: string | null;
  admissionRequestId: string | null;
  admissionId: string | null;
  leftErAt: string | null;
  triages: {
    seq: number;
    esiSuggested: number;
    esiFinal: number;
    redFlags: string[];
    overrideReason: string | null;
  }[];
  treatments: { id: string; service: { code: string } | null }[];
  notes: { id: string; parentId: string | null }[];
  codes: { codeNo: string }[];
};
type Mlc = {
  id: string;
  mlcNo: string;
  version: number;
  signedAt: string | null;
  evidence: unknown[];
  addenda: unknown[];
};
type BoardRow = {
  visitId: string;
  esi: number | null;
  retriageDue: boolean;
  overTarget: boolean;
  boardingMinutes: number | null;
  activeCode: { codeNo: string } | null;
};
type Board = {
  counts: { inEr: number; waitingTriage: number; boarding: number };
  rows: BoardRow[];
  preAlerts: { id: string }[];
};
type Code = {
  id: string;
  codeNo: string;
  status: string;
  milestones: Record<string, string>;
  teamArrivedAt: string | null;
  intervals: { teamResponseSeconds: number | null; doorToEcg: number | null; doorToBalloon: number | null };
  outcome: string | null;
  events: { kind: string; detail: string }[];
};

let cast: Cast;
let erDoc: LoggedIn;
let feeCode: string;
let procCode: string;
const codeTeamMobile = `9${String(randomInt(1e9)).padStart(9, '0')}`;
const MIN = 60_000;

beforeAll(async () => {
  cast = await setUpCast(app);
  await prisma.setting.deleteMany({ where: { key: { startsWith: 'er.' } } });
  const docUser = await createTestUser({ roles: ['ER_DOCTOR'] });
  erDoc = await loginAs(app, docUser);
  const cat = await prisma.mastersServiceCategory.create({
    data: { code: `ER${randomInt(1e9)}`, name: 'Emergency' },
  });
  feeCode = `ERF${randomInt(1e9)}`;
  procCode = `ERP${randomInt(1e9)}`;
  await prisma.mastersService.createMany({
    data: [
      { code: feeCode, name: 'Emergency registration', categoryId: cat.id, rate: 30_000n },
      { code: procCode, name: 'Suturing', categoryId: cat.id, rate: 50_000n },
    ],
  });
  const settings: [string, unknown][] = [
    ['er.feeServiceCode', feeCode],
    ['er.codeTeams', { STEMI: [codeTeamMobile] }],
  ];
  for (const [key, value] of settings) {
    await prisma.setting.upsert({
      where: { key },
      create: { key, value: value as object },
      update: { value: value as object },
    });
  }
});
beforeEach(async () => {
  await keepFresh(app, cast.admin, cast.desk, cast.nurse, cast.doctor, erDoc);
});
afterAll(async () => {
  await prisma.setting.deleteMany({ where: { key: { startsWith: 'er.' } } });
  await prisma.$disconnect();
});

// ---- helpers -------------------------------------------------------------------------------------------------------
async function knownPatient(lastName = `Er${randomInt(1e9)}`) {
  return prisma.patientPatient.create({
    data: {
      uhid: `TEST/ER/${newId()}`,
      firstName: 'Ramesh',
      lastName,
      searchName: `ramesh ${lastName.toLowerCase()}`,
      gender: 'M',
      dateOfBirth: stringToDbDate('1974-05-05'),
      mobile: `9${String(randomInt(1e9)).padStart(9, '0')}`,
    },
  });
}
const register = async (body: Record<string, unknown>, who: LoggedIn = cast.nurse) =>
  ok<Visit>(await post('/er/visits', { arrivalMode: 'WALK_IN', ...body }, who), 201);
const unknownVisit = () =>
  register({ patient: { kind: 'UNKNOWN', gender: 'M', approxAgeYears: 45 }, arrivalMode: 'AMBULANCE_108' });
const existingVisit = async () =>
  register({ patient: { kind: 'EXISTING', patientId: (await knownPatient()).id } });
const W1_VITALS = { sbp: 92, dbp: 60, hr: 124, spo2: 91, rr: 26, gcsE: 2, gcsV: 3, gcsM: 5 };
const triage = (id: string, body: Record<string, unknown>) =>
  post(`/er/visits/${id}/triage`, { complaint: 'RTA, head injury', ...body }, cast.nurse);
const bay = async (zone = 'RESUS') =>
  ok<{ id: string; code: string }>(
    await post(
      '/er/bays',
      {
        code: unique('R')
          .slice(0, 10)
          .replace(/[^A-Z0-9-]/g, ''),
        name: 'Bay',
        zone,
      },
      erDoc,
    ),
    201,
  );
async function freeBed() {
  const ward = ok<{ id: string }>(
    await post(
      '/ipd/wards',
      { code: unique('EW'), name: 'ER test ward', type: 'GENERAL', genderRule: 'MIXED' },
      cast.admin,
    ),
    201,
  );
  return ok<{ id: string }>(
    await post(
      '/ipd/beds',
      { code: unique('EB'), wardId: ward.id, category: 'GENERAL', tariffClass: 'GENERAL' },
      cast.admin,
    ),
    201,
  );
}
const POLICE = {
  station: 'PS Kotwali',
  officer: 'Constable R. Yadav',
  intimatedAt: new Date().toISOString(),
  mode: 'PHONE',
};

// ---- registration --------------------------------------------------------------------------------------------------
describe('quick registration (W1, F2, BR-01)', () => {
  it('TC-01: an unknown patient gets a temporary UHID, the ER number and the fee as an open charge', async () => {
    const v = await unknownVisit();
    expect(v.visitNo).toMatch(/^ER-\d{6}-\d{4}$/);
    expect(v.patient.fullName).toMatch(/^Unknown Male \d+$/);
    expect(v.patient.isUnknown).toBe(true);
    expect(v.status).toBe('ARRIVED');
    const p = await prisma.patientPatient.findUniqueOrThrow({ where: { id: v.patient.id } });
    expect(p.registrationSource).toBe('ER');
    expect(p.mobile).toBe('9000000000');
    const charge = await prisma.billingCharge.findUniqueOrThrow({
      where: { sourceModule_sourceRef: { sourceModule: 'ER', sourceRef: v.id } },
    });
    expect(charge.status).toBe('OPEN');
    expect(Number(charge.rate)).toBe(30_000);

    const board = ok<Board>(await get('/er/board', cast.nurse));
    expect(board.rows.find((r) => r.visitId === v.id)?.esi).toBeNull();
  });

  it('two unknown men the same day get different numbers', async () => {
    const [a, b] = [await unknownVisit(), await unknownVisit()];
    expect(a.patient.fullName).not.toBe(b.patient.fullName);
  });

  it('new patient with a mobile; an existing patient cannot have two open visits', async () => {
    const v = await register({
      patient: { kind: 'NEW', firstName: 'Kamla', gender: 'F', ageYears: 70, mobile: '9811122233' },
      complaint: 'fever, vomiting',
    });
    expect(v.patient.fullName).toBe('Kamla');
    expect(v.patient.isUnknown).toBe(false);
    fails(
      await post(
        '/er/visits',
        { arrivalMode: 'WALK_IN', patient: { kind: 'EXISTING', patientId: v.patient.id } },
        cast.nurse,
      ),
      409,
      'ER_VISIT_OPEN',
    );
  });

  it('the front desk registers but cannot triage', async () => {
    const v = await register({ patient: { kind: 'UNKNOWN', gender: 'F', approxAgeYears: 30 } }, cast.desk);
    fails(
      await post(
        `/er/visits/${v.id}/triage`,
        { complaint: 'x', esiFinal: 3, noVitalsReason: 'n/a' },
        cast.desk,
      ),
      403,
      'PERMISSION_DENIED',
    );
  });
});

// ---- triage --------------------------------------------------------------------------------------------------------
describe('triage (W1, BR-02)', () => {
  it('TC-02: GCS 10 and HR 124 raise red flags and suggest ESI 2; an override needs a reason', async () => {
    const v = await unknownVisit();
    const preview = ok<{ esi: number; gcs: number; redFlags: string[] }>(
      await post('/er/triage/preview', { vitals: W1_VITALS }, cast.nurse),
    );
    expect(preview).toEqual({ esi: 2, gcs: 10, redFlags: ['GCS_LT_13', 'HR_GT_120', 'SPO2_LT_92'] });

    const bad = fails(await triage(v.id, { vitals: W1_VITALS, esiFinal: 1 }), 422, 'VALIDATION_FAILED');
    expect(JSON.stringify(bad.errors)).toContain('overrideReason');

    const t = ok<Visit>(
      await triage(v.id, { vitals: W1_VITALS, esiFinal: 1, overrideReason: 'Expanding scalp haematoma' }),
      201,
    );
    expect(t.status).toBe('TRIAGED');
    expect(t.esi).toBe(1);
    expect(t.triagedAt).not.toBeNull();
    expect(t.nextTriageAt).toBeNull();
    expect(t.triages[0]).toMatchObject({
      seq: 1,
      esiSuggested: 2,
      esiFinal: 1,
      overrideReason: 'Expanding scalp haematoma',
    });
  });

  it('vitals or a reason why not', async () => {
    const v = await unknownVisit();
    const bad = fails(await triage(v.id, { esiFinal: 3 }), 422, 'VALIDATION_FAILED');
    expect(JSON.stringify(bad.errors)).toContain('noVitalsReason');
    ok(await triage(v.id, { esiFinal: 3, noVitalsReason: 'Patient combative' }), 201);
  });

  it('TC-03: an ESI 3 patient gets a re-triage due time; past it the board says so; re-triage adds a row', async () => {
    const v = await existingVisit();
    const t = ok<Visit>(
      await triage(v.id, { vitals: { hr: 88, sbp: 130, rr: 16, spo2: 98 }, esiFinal: 3 }),
      201,
    );
    const dueIn = new Date(t.nextTriageAt!).getTime() - Date.now();
    expect(dueIn).toBeGreaterThan(25 * MIN);
    expect(dueIn).toBeLessThanOrEqual(30 * MIN);
    await prisma.erVisit.update({ where: { id: v.id }, data: { nextTriageAt: new Date(Date.now() - MIN) } });
    const row = ok<Board>(await get('/er/board', cast.nurse)).rows.find((r) => r.visitId === v.id)!;
    expect(row.retriageDue).toBe(true);

    const again = ok<Visit>(await triage(v.id, { vitals: { hr: 128, sbp: 85 }, esiFinal: 2 }), 201);
    expect(again.triages.map((x) => x.seq)).toEqual([1, 2]);
    expect(again.esi).toBe(2);
    expect(again.nextTriageAt).toBeNull();
  });

  it('a bay holds one patient at a time', async () => {
    const b = await bay();
    const a = await unknownVisit();
    const c = await unknownVisit();
    const placed = ok<Visit>(await triage(a.id, { vitals: W1_VITALS, esiFinal: 2, bayId: b.id }), 201);
    expect(placed.bay?.id).toBe(b.id);
    fails(await triage(c.id, { vitals: W1_VITALS, esiFinal: 2, bayId: b.id }), 409, 'BAY_OCCUPIED');
    fails(await patch(`/er/visits/${c.id}`, { bayId: b.id }, cast.nurse), 409, 'BAY_OCCUPIED');
  });
});

// ---- treatment -----------------------------------------------------------------------------------------------------
describe('treatment and notes', () => {
  it('the doctor takes the patient; a procedure charges; notes take addenda', async () => {
    const v = await existingVisit();
    fails(await post(`/er/visits/${v.id}/take`, {}, cast.nurse), 403, 'PERMISSION_DENIED');
    const taken = ok<Visit>(await post(`/er/visits/${v.id}/take`, {}, erDoc));
    expect(taken.status).toBe('IN_TREATMENT');
    expect(taken.seenAt).not.toBeNull();

    const t = ok<Visit>(
      await post(
        `/er/visits/${v.id}/treatments`,
        { kind: 'PROCEDURE', description: 'Suturing 4 cm', serviceCode: procCode },
        cast.nurse,
      ),
      201,
    );
    const treatment = t.treatments[0]!;
    expect(treatment.service?.code).toBe(procCode);
    const charge = await prisma.billingCharge.findUniqueOrThrow({
      where: { sourceModule_sourceRef: { sourceModule: 'ER', sourceRef: treatment.id } },
    });
    expect(Number(charge.rate)).toBe(50_000);
    fails(
      await post(
        `/er/visits/${v.id}/treatments`,
        { kind: 'PROCEDURE', description: 'x', serviceCode: 'NOPE_X' },
        cast.nurse,
      ),
      422,
      'SERVICE_NOT_FOUND',
    );

    const n = ok<Visit>(await post(`/er/visits/${v.id}/notes`, { text: 'Alert, oriented' }, erDoc), 201);
    const withAdd = ok<Visit>(
      await post(`/er/visits/${v.id}/notes`, { text: 'Correction: GCS 14', parentId: n.notes[0]!.id }, erDoc),
      201,
    );
    expect(withAdd.notes[1]!.parentId).toBe(n.notes[0]!.id);
  });
});

// ---- MLC -----------------------------------------------------------------------------------------------------------
describe('MLC register (W3, F3, BR-04, BR-19)', () => {
  it('TC-04: no police details → MLC_INTIMATION_MISSING; then number, flags, sign, addenda only', async () => {
    const v = await unknownVisit();
    fails(await post(`/er/visits/${v.id}/mlc`, { type: 'RTA' }, erDoc), 422, 'MLC_INTIMATION_MISSING');
    fails(
      await post(`/er/visits/${v.id}/mlc`, { type: 'RTA', police: { officer: 'x' } }, erDoc),
      422,
      'MLC_INTIMATION_MISSING',
    );

    const m = ok<Mlc>(
      await post(
        `/er/visits/${v.id}/mlc`,
        { type: 'RTA', police: POLICE, broughtBy: { goodSamaritan: true }, incidentPlace: 'NH-27' },
        erDoc,
      ),
      201,
    );
    expect(m.mlcNo).toMatch(/^MLC\/\d{2}-\d{2}\/\d{5}$/);
    const visit = ok<Visit>(await get(`/er/visits/${v.id}`, cast.nurse));
    expect(visit.mlc).toBe(true);
    expect(visit.mlcRecord).toEqual({ id: m.id, mlcNo: m.mlcNo, signed: false });
    expect((await prisma.patientPatient.findUniqueOrThrow({ where: { id: v.patient.id } })).isMlc).toBe(true);
    fails(await post(`/er/visits/${v.id}/mlc`, { type: 'RTA', police: POLICE }, erDoc), 409, 'MLC_EXISTS');

    // privacy tier 3: a nurse sees the flag, not the record
    fails(await get(`/er/mlc/${m.id}`, cast.nurse), 403, 'PERMISSION_DENIED');

    fails(await post(`/er/mlc/${m.id}/sign`, {}, erDoc), 422, 'MLC_INJURIES_MISSING');
    const upd = ok<Mlc>(
      await patch(
        `/er/mlc/${m.id}`,
        {
          version: m.version,
          injuries: [{ site: 'left parietal', kind: 'lacerated wound', sizeCm: '4×1' }],
          nature: 'OPINION_RESERVED',
        },
        erDoc,
      ),
    );
    fails(
      await patch(`/er/mlc/${m.id}`, { version: m.version, nature: 'SIMPLE' }, erDoc),
      409,
      'VERSION_CONFLICT',
    );
    const signed = ok<Mlc>(await post(`/er/mlc/${m.id}/sign`, {}, erDoc));
    expect(signed.signedAt).not.toBeNull();
    fails(
      await patch(`/er/mlc/${m.id}`, { version: upd.version + 1, nature: 'SIMPLE' }, erDoc),
      409,
      'RECORD_SIGNED',
    );
    fails(await post(`/er/mlc/${m.id}/sign`, {}, erDoc), 409, 'RECORD_SIGNED');

    const add = ok<Mlc>(
      await post(`/er/mlc/${m.id}/addenda`, { text: 'CT: no fracture; injury simple' }, erDoc),
      201,
    );
    expect(add.addenda).toHaveLength(1);
    const ev = ok<Mlc>(
      await post(
        `/er/mlc/${m.id}/evidence`,
        { item: 'Clothes, sealed bag 1', sealedBy: 'Sr. Meera', handedTo: 'Constable R. Yadav' },
        erDoc,
      ),
      201,
    );
    expect(ev.evidence).toHaveLength(1);
    const reg = ok<{ id: string }[]>(await get(`/er/mlc?patientId=${v.patient.id}`, erDoc));
    expect(reg.map((r) => r.id)).toEqual([m.id]);
  });

  it('MLC numbers are gapless under concurrent registration', async () => {
    const [a, b, c] = await Promise.all([unknownVisit(), unknownVisit(), unknownVisit()]);
    const made = await Promise.all(
      [a, b, c].map((v) => post(`/er/visits/${v.id}/mlc`, { type: 'ASSAULT', police: POLICE }, erDoc)),
    );
    const nos = made
      .map((r) => ok<Mlc>(r, 201).mlcNo)
      .map((n) => Number(n.split('/')[2]))
      .sort((x, y) => x - y);
    expect(nos[1]! - nos[0]!).toBe(1);
    expect(nos[2]! - nos[1]!).toBe(1);
  });
});

// ---- disposition ---------------------------------------------------------------------------------------------------
describe('disposition (F4)', () => {
  it('admit with a free bed: IPD admission at once, the visit closes, ER charges move to the stay', async () => {
    const v = await existingVisit();
    const t = ok<Visit>(
      await post(
        `/er/visits/${v.id}/treatments`,
        { kind: 'PROCEDURE', description: 'Suturing', serviceCode: procCode },
        cast.nurse,
      ),
      201,
    );
    const bed = await freeBed();
    const res = ok<{ visit: Visit; warnings: string[] }>(
      await post(
        `/er/visits/${v.id}/disposition`,
        {
          type: 'ADMIT',
          doctorId: cast.doctorId,
          bedCategory: 'GENERAL',
          clinicalNote: 'Head injury observation',
          bedId: bed.id,
        },
        erDoc,
      ),
    );
    expect(res.warnings).toEqual([]);
    expect(res.visit.status).toBe('CLOSED');
    expect(res.visit.disposition).toBe('ADMIT');
    expect(res.visit.admissionId).not.toBeNull();
    const adm = await prisma.ipdAdmission.findUniqueOrThrow({ where: { id: res.visit.admissionId! } });
    expect(adm.source).toBe('ER');
    const charges = await prisma.billingCharge.findMany({
      where: { sourceModule: 'ER', sourceRef: { in: [v.id, t.treatments[0]!.id] } },
    });
    expect(charges).toHaveLength(2);
    expect(charges.every((c) => c.admissionId === adm.id)).toBe(true);
  });

  it('TC-05: admit without a bed → boarding; IPD cancels → back in treatment; IPD admits → closed', async () => {
    const v = await existingVisit();
    const admit = {
      type: 'ADMIT',
      doctorId: cast.doctorId,
      bedCategory: 'GENERAL',
      clinicalNote: 'Pneumonia',
    };
    const boarding = ok<{ visit: Visit }>(await post(`/er/visits/${v.id}/disposition`, admit, erDoc)).visit;
    expect(boarding.status).toBe('BOARDING');
    expect(boarding.admissionRequestId).not.toBeNull();
    const row = ok<Board>(await get('/er/board', cast.nurse)).rows.find((r) => r.visitId === v.id)!;
    expect(row.boardingMinutes).toBe(0);
    fails(await post(`/er/visits/${v.id}/disposition`, admit, erDoc), 409, 'VISIT_BOARDING');

    ok(
      await post(
        `/ipd/admission-requests/${boarding.admissionRequestId}/cancel`,
        { reason: 'Family wants transfer' },
        cast.desk,
      ),
    );
    const back = ok<Visit>(await get(`/er/visits/${v.id}`, cast.nurse));
    expect(back.status).toBe('IN_TREATMENT');
    expect(back.admissionRequestId).toBeNull();

    const again = ok<{ visit: Visit }>(await post(`/er/visits/${v.id}/disposition`, admit, erDoc)).visit;
    const bed = await freeBed();
    const a = ok<{ id: string }>(
      await post(
        '/ipd/admissions',
        { requestId: again.admissionRequestId, bedId: bed.id, payer: 'CASH' },
        cast.desk,
      ),
      201,
    );
    const closed = ok<Visit>(await get(`/er/visits/${v.id}`, cast.nurse));
    expect(closed).toMatchObject({ status: 'CLOSED', disposition: 'ADMIT', admissionId: a.id });
    expect(closed.leftErAt).not.toBeNull();
  });

  it('LAMA needs the risk form, signer and witness', async () => {
    const v = await existingVisit();
    fails(
      await post(
        `/er/visits/${v.id}/disposition`,
        { type: 'LAMA', signedBy: 'Self', relationship: 'SELF' },
        erDoc,
      ),
      422,
      'VALIDATION_FAILED',
    );
    const res = ok<{ visit: Visit }>(
      await post(
        `/er/visits/${v.id}/disposition`,
        {
          type: 'LAMA',
          riskExplained: true,
          signedBy: 'Ramesh',
          relationship: 'SELF',
          witnessName: 'Sr. Priya',
        },
        erDoc,
      ),
    );
    expect(res.visit).toMatchObject({ status: 'CLOSED', disposition: 'LAMA' });
    fails(
      await post(`/er/visits/${v.id}/disposition`, { type: 'DISCHARGE', summary: 'ok then' }, erDoc),
      409,
      'VISIT_CLOSED',
    );
  });

  it('brought dead: the patient is marked deceased, the visit is MLC and the missing record is flagged', async () => {
    const v = await unknownVisit();
    const res = ok<{ visit: Visit; warnings: string[] }>(
      await post(`/er/visits/${v.id}/disposition`, { type: 'BROUGHT_DEAD' }, erDoc),
    );
    expect(res.visit).toMatchObject({ status: 'CLOSED', mlc: true });
    expect(res.warnings).toContain('MLC_RECORD_MISSING');
    expect((await prisma.patientPatient.findUniqueOrThrow({ where: { id: v.patient.id } })).status).toBe(
      'DECEASED',
    );
  });

  it('LWBS only before the doctor saw the patient', async () => {
    const v = await existingVisit();
    ok(await post(`/er/visits/${v.id}/take`, {}, erDoc));
    fails(await post(`/er/visits/${v.id}/disposition`, { type: 'LWBS' }, erDoc), 422, 'LWBS_AFTER_SEEN');
    const w = await existingVisit();
    expect(
      ok<{ visit: Visit }>(await post(`/er/visits/${w.id}/disposition`, { type: 'LWBS' }, erDoc)).visit
        .disposition,
    ).toBe('LWBS');
  });
});

// ---- merge ---------------------------------------------------------------------------------------------------------
describe('unknown patient merged into the real record (BR-03)', () => {
  it('visits and the MLC show under the real UHID; the MLC number stays', async () => {
    const v = await unknownVisit();
    const m = ok<Mlc>(await post(`/er/visits/${v.id}/mlc`, { type: 'RTA', police: POLICE }, erDoc), 201);
    const real = await knownPatient();
    // the real record is older, so it survives by default; say so anyway
    ok(
      await post(
        `/patients/${real.id}/merge`,
        { otherPatientId: v.patient.id, survivorId: real.id, reason: 'Identified by family' },
        cast.admin,
      ),
    );

    const history = ok<{ id: string; patient: Patient }[]>(
      await get(`/er/visits?patientId=${real.id}`, cast.nurse),
    );
    expect(history.map((h) => h.id)).toEqual([v.id]);
    expect(history[0]!.patient.id).toBe(real.id);
    expect(history[0]!.patient.mergedFrom?.uhid).toBe(v.patient.uhid);
    const detail = ok<Visit>(await get(`/er/visits/${v.id}`, cast.nurse));
    expect(detail.patient.id).toBe(real.id);
    expect(detail.mlcRecord?.mlcNo).toBe(m.mlcNo);
    const reg = ok<{ id: string; mlcNo: string }[]>(await get(`/er/mlc?patientId=${real.id}`, erDoc));
    expect(reg).toEqual([expect.objectContaining({ id: m.id, mlcNo: m.mlcNo })]);
  });
});

// ---- codes and pre-alerts ------------------------------------------------------------------------------------------
describe('codes (F5, F6, BR-07)', () => {
  it('TC-06 / TC-07: a STEMI code pages the team, starts at the door, records milestones and closes', async () => {
    const v = await existingVisit();
    const before = await prisma.notifyMessage.count({ where: { to: codeTeamMobile } });
    const c = ok<Code>(
      await post('/codes', { type: 'STEMI', location: 'ER A-5', visitId: v.id }, cast.nurse),
      201,
    );
    expect(c.codeNo).toMatch(/^CB\/\d{2}-\d{2}\/\d{4}$/);
    expect(c.milestones.DOOR).toBeDefined();
    expect(c.events[0]!.detail).toBe('Team paged (1)');
    expect(await prisma.notifyMessage.count({ where: { to: codeTeamMobile } })).toBe(before + 1);
    expect(
      ok<Board>(await get('/er/board', cast.nurse)).rows.find((r) => r.visitId === v.id)?.activeCode?.codeNo,
    ).toBe(c.codeNo);

    fails(await post(`/codes/${c.id}/events`, { kind: 'MILESTONE' }, cast.nurse), 422, 'VALIDATION_FAILED');
    ok(await post(`/codes/${c.id}/events`, { kind: 'TEAM_ARRIVED' }, cast.nurse), 201);
    ok(
      await post(
        `/codes/${c.id}/events`,
        { kind: 'MILESTONE', milestone: 'ECG', detail: 'Inferior STEMI' },
        erDoc,
      ),
      201,
    );
    const withBalloon = ok<Code>(
      await post(`/codes/${c.id}/events`, { kind: 'MILESTONE', milestone: 'BALLOON' }, erDoc),
      201,
    );
    expect(withBalloon.teamArrivedAt).not.toBeNull();
    expect(withBalloon.intervals.doorToBalloon).not.toBeNull();
    expect(withBalloon.intervals.doorToEcg).not.toBeNull();

    const closed = ok<Code>(
      await post(`/codes/${c.id}/close`, { outcome: 'TRANSFERRED', note: 'To cath lab' }, erDoc),
    );
    expect(closed).toMatchObject({ status: 'CLOSED', outcome: 'TRANSFERRED' });
    fails(await post(`/codes/${c.id}/events`, { kind: 'NOTE', detail: 'late' }, erDoc), 409, 'CODE_CLOSED');
    expect(ok<Visit>(await get(`/er/visits/${v.id}`, cast.nurse)).codes.map((x) => x.codeNo)).toEqual([
      c.codeNo,
    ]);
  });

  it('a code blue on a ward with no team set up says so on the timeline', async () => {
    const c = ok<Code>(await post('/codes', { type: 'BLUE', location: 'Ward 7A bed 704' }, cast.doctor), 201);
    expect(c.events[0]!.detail).toMatch(/No code team/);
    expect(c.milestones).toEqual({});
  });
});

describe('ambulance pre-alerts', () => {
  it('shows on the board until the patient is registered on it', async () => {
    const pa = ok<{ id: string; status: string }>(
      await post(
        '/er/pre-alerts',
        { etaMinutes: 6, complaint: 'RTA head injury, GCS 10', vitals: { gcsE: 2, gcsV: 3, gcsM: 5 } },
        cast.nurse,
      ),
      201,
    );
    expect(ok<Board>(await get('/er/board', cast.nurse)).preAlerts.map((p) => p.id)).toContain(pa.id);
    const v = await register({
      patient: { kind: 'UNKNOWN', gender: 'M', approxAgeYears: 40 },
      arrivalMode: 'AMBULANCE_108',
      preAlertId: pa.id,
    });
    expect(v.status).toBe('ARRIVED');
    expect(ok<Board>(await get('/er/board', cast.nurse)).preAlerts.map((p) => p.id)).not.toContain(pa.id);
    fails(
      await post(
        '/er/visits',
        {
          arrivalMode: 'AMBULANCE_108',
          preAlertId: pa.id,
          patient: { kind: 'UNKNOWN', gender: 'M', approxAgeYears: 40 },
        },
        cast.nurse,
      ),
      409,
      'PRE_ALERT_CLOSED',
    );
    fails(
      await post(`/er/pre-alerts/${pa.id}/cancel`, { reason: 'Diverted' }, cast.nurse),
      409,
      'PRE_ALERT_CLOSED',
    );
  });
});
