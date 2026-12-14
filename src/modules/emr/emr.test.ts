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
import { dateIST, stringToDbDate } from '../../lib/time.js';
import { authRouter } from '../auth/routes.js';
import { ensureDefaultSeries } from '../numbering/service.js';
import { emrRouter } from './routes.js';

const router = Router();
router.use(authRouter);
router.use(emrRouter);
const app = makeApp(router);

type Person = { id: string; name: string };
type Note = {
  id: string;
  status: string;
  complaints: string;
  diagnosis: string;
  icd10Code: string | null;
  followUpDate: string | null;
  signedBy: Person | null;
  addenda: { text: string; reason: string; author: Person }[];
};
type Warning = { type: string; lineNos: number[]; message: string; alertText?: string };
type Rx = {
  id: string;
  rxNo: string | null;
  status: string;
  items: {
    lineNo: number;
    drugName: string;
    genericName: string | null;
    schedule: string | null;
    frequency: string;
    perDay: number | null;
    courseUnits: number | null;
  }[];
  warnings: Warning[];
};
type Vitals = {
  id: string;
  bmi: number | null;
  outOfRange: boolean;
  temperatureF: number | null;
  recordedBy: Person;
};

let admin: LoggedIn;
let doctor: LoggedIn;
let otherDoctor: LoggedIn;
let nurse: LoggedIn;
let doctorUserId: string;
let departmentId: string;
let doctorId: string;
let tokenNo = 0;
const items: Record<'augmentin' | 'pan' | 'inactive', string> = { augmentin: '', pan: '', inactive: '' };

const as = (s: { accessToken: string }) => ({ Authorization: `Bearer ${s.accessToken}` });
const get = (path: string, who: LoggedIn = doctor) => request(app).get(path).set(as(who));
const post = (path: string, body: object = {}, who: LoggedIn = doctor) =>
  request(app).post(path).set(as(who)).send(body);
const put = (path: string, body: object, who: LoggedIn = doctor) =>
  request(app).put(path).set(as(who)).send(body);
const patch = (path: string, body: object, who: LoggedIn = doctor) =>
  request(app).patch(path).set(as(who)).send(body);
function ok<T>(res: request.Response, status = 200): T {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return bodyOf<T>(res);
}
function fails(res: request.Response, status: number, code: string) {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  expect(problemOf(res).code).toBe(code);
  return problemOf(res);
}

/** A patient written straight to the table, with an allergy alert on the banner. */
async function newPatient(alert: string | null = 'Allergy: Penicillin (anaphylaxis)') {
  const lastName = `Emr${randomInt(1e9)}`;
  return prisma.patientPatient.create({
    data: {
      uhid: `TEST/EMR/${newId()}`,
      firstName: 'Emr',
      lastName,
      searchName: `emr ${lastName.toLowerCase()}`,
      gender: 'M',
      dateOfBirth: stringToDbDate('1974-03-03'),
      mobile: `9${String(randomInt(1e9)).padStart(9, '0')}`,
      ...(alert ? { alerts: { create: { text: alert, severity: 'HIGH' } } } : {}),
    },
  });
}
/** An OPD visit in consultation with the test doctor (OPD's own flow is tested in opd.test.ts). */
async function newVisit(o: { status?: 'IN_CONSULT' | 'COMPLETED' | 'NO_SHOW'; patientId?: string } = {}) {
  const patientId = o.patientId ?? (await newPatient()).id;
  tokenNo += 1;
  const v = await prisma.opdVisit.create({
    data: {
      patientId,
      doctorId,
      departmentId,
      visitDate: stringToDbDate(dateIST()),
      tokenNo,
      tokenLabel: `T-${String(tokenNo).padStart(3, '0')}`,
      status: o.status ?? 'IN_CONSULT',
      queueBaseAt: new Date(),
      feePaise: 50_000n,
      feeKind: 'FULL',
      feeReason: 'Consultation fee',
    },
  });
  return { visitId: v.id, patientId };
}
const goodNote = {
  complaints: 'Fever 3 days, cough',
  history: 'No breathlessness',
  examination: 'Crepts right base',
  diagnosis: 'Community-acquired pneumonia',
  icd10Code: 'j18.9',
  advice: 'खूब पानी पिएँ',
  followUpDate: '2027-01-04',
};
const rxLines = () => [
  {
    stockItemId: items.augmentin,
    dose: '1 tab',
    frequency: '1-0-1',
    durationDays: 5,
    instructionsHi: 'खाने के बाद',
  },
  { stockItemId: items.pan, dose: '1 tab', frequency: 'od', timing: 'BEFORE_FOOD', durationDays: 5 },
  { genericName: 'Pantoprazole', dose: '40 mg', frequency: 'SOS' },
];

beforeAll(async () => {
  await ensureAuthSeed();
  await prisma.$transaction((tx) => ensureDefaultSeries(tx));
  await prisma.setting.deleteMany({ where: { key: { startsWith: 'emr.' } } });
  const doctorUser = await createTestUser({ roles: ['DOCTOR'] });
  doctorUserId = doctorUser.id;
  const dep = await prisma.mastersDepartment.create({
    data: { code: `EMR${randomInt(1e9)}`, name: 'EMR test department', type: 'CLINICAL' },
  });
  departmentId = dep.id;
  const d = await prisma.mastersDoctor.create({
    data: {
      code: `EMR${randomInt(1e9)}`,
      userId: doctorUser.id,
      name: 'Dr Emr Rao',
      qualification: 'MBBS, MD',
      registrationNo: 'UPMC-12345',
      registrationCouncil: 'UP Medical Council',
      departmentId,
      consultationFee: 50_000n,
      followUpFee: 20_000n,
    },
  });
  doctorId = d.id;
  const item = (name: string, genericName: string, isActive = true) =>
    prisma.stockItem.create({
      data: { code: `EMR${randomInt(1e9)}`, name, genericName, schedule: 'H', isActive },
    });
  items.augmentin = (await item('Augmentin 625', 'Amoxicillin + Clavulanic acid')).id;
  items.pan = (await item('Pan 40', 'Pantoprazole')).id;
  items.inactive = (await item('Old drug', 'Oldicillin', false)).id;
  admin = await loginAs(app, await createTestUser({ roles: ['ADMIN'] }));
  doctor = await loginAs(app, doctorUser);
  otherDoctor = await loginAs(app, await createTestUser({ roles: ['DOCTOR'] }));
  nurse = await loginAs(app, await createTestUser({ roles: ['NURSE'] }));
});
beforeEach(async () => {
  await keepFresh(app, admin, doctor, otherDoctor, nurse);
});
afterAll(async () => {
  await prisma.$disconnect();
});

describe('vitals', () => {
  it('the nurse or the doctor records vitals; BMI is worked out; unusual values need a confirmation', async () => {
    const { visitId } = await newVisit();
    const v = ok<Vitals>(
      await post(
        `/emr/visits/${visitId}/vitals`,
        {
          temperatureF: 101.2,
          pulse: 92,
          bpSystolic: 138,
          bpDiastolic: 88,
          spo2: 97,
          weightKg: 70,
          heightCm: 170,
        },
        nurse,
      ),
      201,
    );
    expect(v).toMatchObject({ temperatureF: 101.2, bmi: 24.2, outOfRange: false });

    const odd = fails(
      await post(`/emr/visits/${visitId}/vitals`, { temperatureF: 112 }, nurse),
      422,
      'VITALS_OUT_OF_RANGE',
    );
    expect(odd.errors?.map((e) => e.path)).toEqual(['body.temperatureF']);
    const confirmed = ok<Vitals>(
      await post(`/emr/visits/${visitId}/vitals`, { temperatureF: 112, confirmOutOfRange: true }, doctor),
      201,
    );
    expect(confirmed.outOfRange).toBe(true);

    fails(
      await post(`/emr/visits/${visitId}/vitals`, { bpSystolic: 80, bpDiastolic: 90 }, nurse),
      422,
      'VALIDATION_FAILED',
    );
    fails(await post(`/emr/visits/${visitId}/vitals`, {}, nurse), 422, 'VALIDATION_FAILED');
  });

  it('nothing is recorded on a no-show visit or an unknown visit', async () => {
    const { visitId } = await newVisit({ status: 'NO_SHOW' });
    fails(await post(`/emr/visits/${visitId}/vitals`, { pulse: 80 }, nurse), 409, 'VISIT_NOT_OPEN');
    fails(await post(`/emr/visits/${newId()}/vitals`, { pulse: 80 }, nurse), 404, 'VISIT_NOT_FOUND');
  });
});

describe('consult note', () => {
  it('saves drafts, signs only when complete, and is locked after signing', async () => {
    const { visitId } = await newVisit();
    const path = `/emr/visits/${visitId}/note`;
    fails(await put(path, goodNote, nurse), 403, 'PERMISSION_DENIED');
    fails(await post(`${path}/sign`), 404, 'NOTE_NOT_FOUND');

    const first = ok<Note>(await put(path, { complaints: 'Fever' }));
    expect(first).toMatchObject({ status: 'DRAFT', complaints: 'Fever', diagnosis: '', icd10Code: null });
    const incomplete = fails(await post(`${path}/sign`), 422, 'NOTE_INCOMPLETE');
    expect(incomplete.errors?.map((e) => e.path)).toEqual(['diagnosis']);

    const draft = ok<Note>(await put(path, goodNote));
    expect(draft).toMatchObject({ id: first.id, icd10Code: 'J18.9', followUpDate: '2027-01-04' });
    fails(await put(path, { ...goodNote, icd10Code: 'pneumonia' }), 422, 'VALIDATION_FAILED');

    const signed = ok<Note>(await post(`${path}/sign`));
    expect(signed).toMatchObject({ status: 'SIGNED', signedBy: { id: doctorUserId } });

    fails(await put(path, { ...goodNote, diagnosis: 'Changed' }), 409, 'NOTE_LOCKED');
    fails(await post(`${path}/sign`), 409, 'NOTE_LOCKED');
    // the database refuses too, whatever code path tries
    await expect(
      prisma.emrConsultNote.update({ where: { id: signed.id }, data: { diagnosis: 'Changed' } }),
    ).rejects.toThrow();
    await expect(prisma.emrConsultNote.delete({ where: { id: signed.id } })).rejects.toThrow();
    const audits = await prisma.auditLog.findMany({
      where: { entity: 'emr_consult_note', entityId: signed.id },
    });
    expect(audits.map((a) => a.action)).toEqual(expect.arrayContaining(['create', 'update', 'sign']));
  });

  it("only the visit's doctor (or emr.sign.any) signs", async () => {
    const { visitId } = await newVisit();
    const path = `/emr/visits/${visitId}/note`;
    ok(await put(path, goodNote, otherDoctor)); // another doctor may write a draft
    fails(await post(`${path}/sign`, {}, otherDoctor), 403, 'NOT_VISITS_DOCTOR');
    fails(await post(`${path}/sign`, {}, nurse), 403, 'PERMISSION_DENIED');
    const signed = ok<Note>(await post(`${path}/sign`, {}, admin));
    expect(signed.status).toBe('SIGNED');
  });

  it('corrections after signing are addenda; the original stays', async () => {
    const { visitId } = await newVisit();
    const path = `/emr/visits/${visitId}/note`;
    ok(await put(path, goodNote));
    const addendum = { text: 'SpO2 recheck 95%', reason: 'Late finding' };
    fails(await post(`${path}/addenda`, addendum), 409, 'NOTE_NOT_SIGNED');
    ok(await post(`${path}/sign`));

    fails(await post(`${path}/addenda`, { text: 'x', reason: 'no' }), 422, 'VALIDATION_FAILED');
    fails(await post(`${path}/addenda`, addendum, otherDoctor), 403, 'NOT_VISITS_DOCTOR');
    const one = ok<Note>(await post(`${path}/addenda`, addendum), 201);
    expect(one.addenda).toHaveLength(1);
    expect(one.addenda[0]).toMatchObject({ ...addendum, author: { id: doctorUserId } });
    const two = ok<Note>(
      await post(`${path}/addenda`, { text: 'Diagnosis confirmed by X-ray', reason: 'Report came' }, admin),
      201,
    );
    expect(two.addenda).toHaveLength(2);
    expect(two.diagnosis).toBe(goodNote.diagnosis);

    const row = await prisma.emrNoteAddendum.findFirstOrThrow({ where: { noteId: one.id } });
    await expect(
      prisma.emrNoteAddendum.update({ where: { id: row.id }, data: { text: 'edited' } }),
    ).rejects.toThrow();
  });
});

describe('prescription', () => {
  it('saves a draft with 1-0-1 lines and warns on allergy and duplicates without blocking', async () => {
    const { visitId } = await newVisit();
    const path = `/emr/visits/${visitId}/prescription`;
    fails(await put(path, { items: rxLines() }, nurse), 403, 'PERMISSION_DENIED');
    const rx = ok<Rx>(await put(path, { items: rxLines() }));
    expect(rx).toMatchObject({ status: 'DRAFT', rxNo: null });
    expect(
      rx.items.map((i) => [i.drugName, i.genericName, i.frequency, i.perDay, i.courseUnits, i.schedule]),
    ).toEqual([
      ['Augmentin 625', 'Amoxicillin + Clavulanic acid', '1-0-1', 2, 10, 'H'],
      ['Pan 40', 'Pantoprazole', '1-0-0', 1, 5, 'H'],
      ['Pantoprazole', 'Pantoprazole', 'SOS', null, null, null],
    ]);
    expect(rx.warnings).toEqual([
      {
        type: 'ALLERGY',
        lineNos: [1],
        message: 'Augmentin 625 (penicillin group): patient alert "Allergy: Penicillin (anaphylaxis)"',
        alertText: 'Allergy: Penicillin (anaphylaxis)',
      },
      { type: 'DUPLICATE_DRUG', lineNos: [2, 3], message: 'Pantoprazole is on 2 lines (2, 3)' },
    ]);

    // the lines are replaced as a whole
    const shorter = ok<Rx>(await put(path, { items: rxLines().slice(1, 2) }));
    expect(shorter.items.map((i) => i.lineNo)).toEqual([1]);
    expect(shorter.warnings).toEqual([]);
  });

  it('refuses frequencies it cannot read and drugs not in the item master', async () => {
    const { visitId } = await newVisit();
    const path = `/emr/visits/${visitId}/prescription`;
    const bad = fails(
      await put(path, { items: [{ genericName: 'Paracetamol', dose: '1 tab', frequency: 'twice' }] }),
      422,
      'VALIDATION_FAILED',
    );
    expect(bad.errors?.map((e) => e.path)).toEqual(['body.items.0.frequency']);
    fails(await put(path, { items: [{ dose: '1 tab', frequency: '1-0-1' }] }), 422, 'VALIDATION_FAILED');
    const unknown = fails(
      await put(path, {
        items: [
          { genericName: 'Paracetamol', dose: '1 tab', frequency: '1-1-1' },
          { stockItemId: items.inactive, dose: '1 tab', frequency: '1-0-1' },
        ],
      }),
      422,
      'STOCK_ITEM_NOT_FOUND',
    );
    expect(unknown.errors?.map((e) => e.path)).toEqual(['body.items.1.stockItemId']);
  });

  it('signs with an Rx number (warnings stay warnings), then is locked; only the visit doctor signs', async () => {
    const { visitId } = await newVisit();
    const path = `/emr/visits/${visitId}/prescription`;
    fails(await post(`${path}/sign`), 404, 'RX_NOT_FOUND');
    ok(await put(path, { items: [] }));
    fails(await post(`${path}/sign`), 422, 'RX_EMPTY');
    ok(await put(path, { items: rxLines() }));
    fails(await post(`${path}/sign`, {}, otherDoctor), 403, 'NOT_VISITS_DOCTOR');

    const signed = ok<Rx>(await post(`${path}/sign`));
    expect(signed.status).toBe('SIGNED');
    expect(signed.rxNo).toMatch(/^RX\/\d{4}-\d{2}\/\d{6}$/);
    expect(signed.warnings.map((w) => w.type)).toEqual(['ALLERGY', 'DUPLICATE_DRUG']);
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { entity: 'emr_prescription', entityId: signed.id, action: 'sign' },
    });
    expect((audit.after as { warnings: Warning[] }).warnings).toHaveLength(2);

    fails(await put(path, { items: rxLines() }), 409, 'RX_LOCKED');
    fails(await post(`${path}/sign`), 409, 'RX_LOCKED');
    await expect(
      prisma.emrPrescriptionItem.updateMany({
        where: { prescriptionId: signed.id },
        data: { dose: '2 tab' },
      }),
    ).rejects.toThrow();
  });

  it('prints only a signed prescription, as a PDF', async () => {
    const { visitId } = await newVisit();
    const path = `/emr/visits/${visitId}/prescription`;
    ok(await put(`/emr/visits/${visitId}/note`, goodNote));
    const draft = ok<Rx>(await put(path, { items: rxLines() }));
    fails(await get(`/emr/prescriptions/${draft.id}/pdf`), 409, 'RX_NOT_SIGNED');
    ok(await post(`${path}/sign`));
    const pdfOf = async (query: string) => {
      const res = await get(`/emr/prescriptions/${draft.id}/pdf${query}`, nurse)
        .buffer(true)
        .parse((r, cb) => {
          const chunks: Buffer[] = [];
          r.on('data', (c: Buffer) => chunks.push(c));
          r.on('end', () => cb(null, Buffer.concat(chunks)));
        });
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('application/pdf');
      const text = (res.body as Buffer).toString('latin1');
      expect(text.slice(0, 5)).toBe('%PDF-');
      return text;
    };
    // the page box of A5 is 419.53 x 595.28 points, of A4 595.28 x 841.89
    expect(await pdfOf('')).toContain('/MediaBox [0 0 419.53 595.28]');
    expect(await pdfOf('?size=A4')).toContain('/MediaBox [0 0 595.28 841.89]');
    fails(await get(`/emr/prescriptions/${draft.id}/pdf?size=LETTER`), 422, 'VALIDATION_FAILED');
    fails(await get(`/emr/prescriptions/${newId()}/pdf`), 404, 'RX_NOT_FOUND');
  });
});

describe('drug search', () => {
  it('finds active drugs by name or generic for whoever prescribes, without stock or prices', async () => {
    type Drugs = { items: Record<string, unknown>[] };
    const byName = ok<Drugs>(await get('/emr/drugs?search=augmentin'));
    expect(byName.items.map((d) => d.id)).toContain(items.augmentin);
    const found = byName.items.find((d) => d.id === items.augmentin)!;
    expect(Object.keys(found).sort()).toEqual([
      'code',
      'form',
      'genericName',
      'id',
      'name',
      'schedule',
      'strength',
    ]);
    expect(ok<Drugs>(await get('/emr/drugs?search=pantoprazole')).items.map((d) => d.id)).toContain(
      items.pan,
    );
    expect(ok<Drugs>(await get('/emr/drugs?search=oldicillin')).items).toEqual([]);
    fails(await get('/emr/drugs?search=pan', nurse), 403, 'PERMISSION_DENIED');
    fails(await get('/emr/drugs?search='), 422, 'VALIDATION_FAILED');
  });
});

describe('summary and history', () => {
  it("shows the visit's record and the patient's past visits", async () => {
    const patient = await newPatient();
    const earlier = await newVisit({ patientId: patient.id, status: 'COMPLETED' });
    ok(await put(`/emr/visits/${earlier.visitId}/note`, goodNote));
    ok(await post(`/emr/visits/${earlier.visitId}/note/sign`));
    ok(await put(`/emr/visits/${earlier.visitId}/prescription`, { items: rxLines().slice(0, 1) }));
    ok(await post(`/emr/visits/${earlier.visitId}/prescription/sign`));
    const now = await newVisit({ patientId: patient.id });
    ok(await post(`/emr/visits/${now.visitId}/vitals`, { pulse: 80 }, nurse), 201);

    type Summary = {
      alerts: { text: string }[];
      vitals: Vitals[];
      note: Note | null;
      prescription: Rx | null;
      canSign: boolean;
    };
    const mine = ok<Summary>(await get(`/emr/visits/${now.visitId}/summary`));
    expect(mine).toMatchObject({ note: null, prescription: null, canSign: true });
    expect(mine.alerts.map((a) => a.text)).toEqual(['Allergy: Penicillin (anaphylaxis)']);
    expect(mine.vitals).toHaveLength(1);
    expect(ok<Summary>(await get(`/emr/visits/${now.visitId}/summary`, otherDoctor)).canSign).toBe(false);
    expect(ok<Summary>(await get(`/emr/visits/${now.visitId}/summary`, nurse)).canSign).toBe(false);
    const past = ok<Summary>(await get(`/emr/visits/${earlier.visitId}/summary`, nurse));
    expect(past.note?.status).toBe('SIGNED');
    expect(past.prescription?.items).toHaveLength(1);

    type History = {
      items: {
        visit: { id: string };
        note: { diagnosis: string; icd10Code: string | null } | null;
        prescription: { rxNo: string | null; items: { drugName: string; frequency: string }[] } | null;
      }[];
    };
    const h = ok<History>(await get(`/emr/patients/${patient.id}/history`, nurse));
    expect(h.items.map((i) => i.visit.id).sort()).toEqual([earlier.visitId, now.visitId].sort());
    const old = h.items.find((i) => i.visit.id === earlier.visitId)!;
    expect(old.note).toMatchObject({ diagnosis: goodNote.diagnosis, icd10Code: 'J18.9' });
    expect(old.prescription?.rxNo).toMatch(/^RX\//);
    expect(old.prescription?.items).toEqual([
      expect.objectContaining({ drugName: 'Augmentin 625', frequency: '1-0-1' }),
    ]);
  });
});

describe('templates', () => {
  it('each doctor keeps their own note templates and prescription sets', async () => {
    const name = `Fever ${randomInt(1e6)}`;
    const note = ok<{ id: string; type: string; content: object }>(
      await post('/emr/templates', { type: 'NOTE', name, content: { complaints: 'Fever', advice: 'Rest' } }),
      201,
    );
    const set = ok<{ id: string; content: { items: { frequency: string }[] } }>(
      await post('/emr/templates', {
        type: 'RX_SET',
        name,
        content: {
          items: [{ genericName: 'Paracetamol 650', dose: '1 tab', frequency: 'tds', durationDays: 3 }],
        },
      }),
      201,
    );
    expect(set.content.items[0]!.frequency).toBe('1-1-1');
    fails(await post('/emr/templates', { type: 'NOTE', name, content: {} }), 409, 'TEMPLATE_NAME_TAKEN');
    fails(
      await post('/emr/templates', {
        type: 'RX_SET',
        name: `${name} 2`,
        content: { items: [{ stockItemId: items.inactive, dose: '1', frequency: '1-0-1' }] },
      }),
      422,
      'STOCK_ITEM_NOT_FOUND',
    );

    type List = { items: { id: string; type: string }[] };
    const mine = ok<List>(await get('/emr/templates'));
    expect(mine.items.map((t) => t.id)).toEqual(expect.arrayContaining([note.id, set.id]));
    expect(ok<List>(await get('/emr/templates?type=RX_SET')).items.every((t) => t.type === 'RX_SET')).toBe(
      true,
    );
    expect(ok<List>(await get('/emr/templates', otherDoctor)).items.map((t) => t.id)).not.toContain(note.id);
    fails(
      await patch(`/emr/templates/${note.id}`, { name: 'Mine now' }, otherDoctor),
      404,
      'TEMPLATE_NOT_FOUND',
    );
    fails(await get('/emr/templates', nurse), 403, 'PERMISSION_DENIED');

    const bad = fails(
      await patch(`/emr/templates/${set.id}`, { content: { items: [{ dose: '1', frequency: '9-9' }] } }),
      422,
      'VALIDATION_FAILED',
    );
    expect(bad.errors?.map((e) => e.path)).toEqual(
      expect.arrayContaining(['body.content.items.0.frequency']),
    );
    ok(await patch(`/emr/templates/${note.id}`, { isActive: false }));
    expect(ok<List>(await get('/emr/templates')).items.map((t) => t.id)).not.toContain(note.id);
    // a removed template frees its name
    ok(await post('/emr/templates', { type: 'NOTE', name, content: { complaints: 'Fever again' } }), 201);
  });
});
