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
import { authRouter } from '../auth/routes.js';
import { ensureDefaultSeries } from '../numbering/service.js';
import { estimatedDob, hasValidCheckDigit } from './rules.js';
import { patientRouter } from './routes.js';

const router = Router();
router.use(authRouter);
router.use(patientRouter);
const app = makeApp(router);

type Alert = { id: string; text: string; severity: string; isActive: boolean };
type Patient = {
  id: string;
  uhid: string;
  status: string;
  mergedInto: { id: string; uhid: string } | null;
  firstName: string;
  lastName: string | null;
  fullName: string;
  gender: string;
  dateOfBirth: string;
  dobEstimated: boolean;
  ageYears: number;
  mobile: string;
  city: string | null;
  profileComplete: boolean;
  alerts: Alert[];
  version: number;
};
type Summary = {
  id: string;
  uhid: string;
  status: string;
  mergedInto: unknown;
  fullName: string;
  mobileMasked: string;
};
type Candidate = { patient: Summary; score: number; matched: string[] };

let admin: LoggedIn;
let reception: LoggedIn;
let cashier: LoggedIn;
const as = (s: { accessToken: string }) => ({ Authorization: `Bearer ${s.accessToken}` });

/** A random 10-digit mobile starting with 9, so tests never share a family by accident. */
const mobile = () => `9${String(randomInt(1e9)).padStart(9, '0')}`;
/** A random surname of letters only (names allow no digits). */
const surname = () =>
  'Test' + Array.from({ length: 6 }, () => String.fromCharCode(97 + randomInt(26))).join('');
const person = (o: Record<string, unknown> = {}) => ({
  firstName: 'Ramesh',
  lastName: surname(),
  gender: 'M',
  dateOfBirth: '1974-03-14',
  relativeName: 'Shyam Lal',
  relativeType: 'FATHER',
  mobile: mobile(),
  ...o,
});
const register = (body: object, who: LoggedIn = reception, key: string = newId()) =>
  request(app).post('/patients').set(as(who)).set('Idempotency-Key', key).send(body);
const get = (path: string, who: LoggedIn = reception) => request(app).get(path).set(as(who));
const patch = (id: string, body: object, who: LoggedIn = reception) =>
  request(app).patch(`/patients/${id}`).set(as(who)).send(body);
async function created(body: object = person()) {
  const res = await register(body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return bodyOf<Patient>(res);
}
/** "UHID/2026-27/000123-4" → 123 */
const seq = (uhid: string) => Number(/\/(\d+)-\d$/.exec(uhid)![1]);
const search = async (q: string, who: LoggedIn = reception) => {
  const res = await get(`/patients/search?q=${encodeURIComponent(q)}`, who);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return bodyOf<{ items: Summary[] }>(res).items;
};

beforeAll(async () => {
  await ensureAuthSeed();
  await prisma.$transaction((tx) => ensureDefaultSeries(tx));
  admin = await loginAs(app, await createTestUser({ roles: ['ADMIN'] }));
  reception = await loginAs(app, await createTestUser({ roles: ['RECEPTIONIST'] }));
  cashier = await loginAs(app, await createTestUser({ roles: ['CASHIER'] }));
});
// Slow Neon runs can outlast the 15-minute access token (see keepFresh).
beforeEach(() => keepFresh(app, admin, reception, cashier));
afterAll(async () => {
  await prisma.$disconnect();
});

describe('POST /patients', () => {
  it('registers a quick patient: UHID with a check digit, names title-cased, mobile cleaned, audited', async () => {
    const body = person({ firstName: '  ramesh ', lastName: 'kumar  verma', mobile: '+91 98765-43212' });
    body.mobile = `+91 ${mobile()}`;
    const p = await created(body);
    expect(p.uhid).toMatch(/^UHID\/\d{4}-\d{2}\/\d{6}-\d$/);
    expect(hasValidCheckDigit(p.uhid)).toBe(true);
    expect(p.fullName).toBe('Ramesh Kumar Verma');
    expect(p.mobile).toBe(body.mobile.replace('+91 ', ''));
    expect(p).toMatchObject({ status: 'ACTIVE', dobEstimated: false, profileComplete: false, version: 1 });
    const row = await prisma.auditLog.findFirst({ where: { entity: 'patient_patient', entityId: p.id } });
    expect(row?.action).toBe('create');
    expect(row?.actorId).not.toBeNull();
  });

  it('estimates 1 July when only the age is given (spec TC-05)', async () => {
    const p = await created(person({ dateOfBirth: undefined, ageYears: 52 }));
    expect(p.dateOfBirth).toBe(estimatedDob(52));
    expect(p.dateOfBirth.endsWith('-07-01')).toBe(true);
    expect(p).toMatchObject({ dobEstimated: true });
  });

  it('a full registration needs the address and is then complete', async () => {
    const missing = await register(person({ mode: 'FULL' }));
    expect(missing.status).toBe(422);
    expect(
      problemOf(missing)
        .errors?.map((e) => e.path)
        .sort(),
    ).toEqual(['body.addressLine', 'body.city', 'body.pincode', 'body.state']);
    const full = await created(
      person({
        mode: 'FULL',
        addressLine: '12 Civil Lines',
        city: 'Jhansi',
        state: 'Uttar Pradesh',
        pincode: '284001',
      }),
    );
    expect(full.profileComplete).toBe(true);
  });

  it('needs a guardian under 18 (spec TC-06)', async () => {
    const child = person({ firstName: 'Riya', gender: 'F', dateOfBirth: undefined, ageYears: 15 });
    const refused = await register(child);
    expect(refused.status).toBe(422);
    expect(problemOf(refused).errors?.map((e) => e.path)).toEqual([
      'body.guardianName',
      'body.guardianRelation',
      'body.guardianMobile',
    ]);
    const ok = await register({
      ...child,
      guardianName: 'Sunita Devi',
      guardianRelation: 'Mother',
      guardianMobile: mobile(),
    });
    expect(ok.status).toBe(201);
  });

  it('refuses invalid fields before saving anything', async () => {
    const cases: [object, string][] = [
      [person({ mobile: '5876543212' }), 'body.mobile'],
      [person({ dateOfBirth: '2999-01-01' }), 'body.dateOfBirth'],
      [person({ ageYears: 40 }), 'body.dateOfBirth'], // both a DOB and an age
      [person({ dateOfBirth: undefined }), 'body.dateOfBirth'], // neither
      [person({ ageYears: 121, dateOfBirth: undefined }), 'body.ageYears'],
      [person({ firstName: 'Ramesh2' }), 'body.firstName'],
      [person({ gender: 'UNKNOWN' }), 'body.gender'],
      [person({ pincode: '28400' }), 'body.pincode'],
    ];
    for (const [body, path] of cases) {
      const res = await register(body);
      expect(res.status, path).toBe(422);
      expect(
        problemOf(res).errors?.map((e) => e.path),
        path,
      ).toContain(path);
    }
  });

  it('gives gapless UHIDs: a refused registration uses no number', async () => {
    const first = await created();
    const refused = await register(person({ mobile: '1234' }));
    expect(refused.status).toBe(422);
    const dupBody = person();
    const original = await created(dupBody);
    const duplicate = await register({ ...dupBody, lastName: original.lastName });
    expect(duplicate.status).toBe(409);
    const last = await created();
    expect(seq(original.uhid)).toBe(seq(first.uhid) + 1);
    expect(seq(last.uhid)).toBe(seq(original.uhid) + 1);
  });

  it('a double click with the same Idempotency-Key creates one patient (spec TC-07)', async () => {
    const body = person();
    const key = newId();
    const [a, b] = [await register(body, reception, key), await register(body, reception, key)];
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(bodyOf<Patient>(b).uhid).toBe(bodyOf<Patient>(a).uhid);
    expect(await prisma.patientPatient.count({ where: { mobile: body.mobile } })).toBe(1);
  });

  it('needs patient.create (cashier: 403) and a signed-in user (401)', async () => {
    expect((await register(person(), cashier)).status).toBe(403);
    expect((await request(app).post('/patients').set('Idempotency-Key', newId()).send(person())).status).toBe(
      401,
    );
  });
});

describe('duplicates', () => {
  it('a strong match (same name, father, mobile, DOB) is refused until a reason is given (spec TC-03)', async () => {
    const body = person();
    const existing = await created(body);
    const key = newId();
    const refused = await register(body, reception, key);
    expect(refused.status).toBe(409);
    const problem = problemOf(refused) as ReturnType<typeof problemOf> & {
      candidates: { uhid: string; score: number; matched: string[] }[];
    };
    expect(problem.code).toBe('DUPLICATE_SUSPECTED');
    expect(problem.candidates[0]).toMatchObject({ uhid: existing.uhid });
    expect(problem.candidates[0]!.score).toBeGreaterThanOrEqual(85);
    expect(problem.candidates[0]!.matched).toEqual(expect.arrayContaining(['name', 'dob', 'mobile']));
    expect(await prisma.patientPatient.count({ where: { mobile: body.mobile } })).toBe(1);

    // the same form, confirmed with a reason, under the same key (the refused attempt did not keep the key)
    const reason = 'Different person: same name and family mobile';
    const ok = await register({ ...body, duplicateOverride: { reason } }, reception, key);
    expect(ok.status).toBe(201);
    const row = await prisma.auditLog.findFirst({
      where: { entity: 'patient_patient', entityId: bodyOf<Patient>(ok).id, action: 'create' },
    });
    expect(row?.after).toMatchObject({ duplicateOverride: { reason } });
  });

  it('family members on one mobile get no warning; the mobile finds them all (spec TC-04)', async () => {
    const shared = mobile();
    const father = await created(person({ mobile: shared }));
    const mother = await created(
      person({
        firstName: 'Sunita',
        lastName: 'Devi',
        gender: 'F',
        dateOfBirth: '1979-05-02',
        mobile: shared,
      }),
    );
    const found = await search(shared);
    expect(found.map((p) => p.uhid).sort()).toEqual([father.uhid, mother.uhid].sort());
    expect(found[0]!.mobileMasked).toBe(`${shared.slice(0, 2)}xxxxxx${shared.slice(-2)}`);
  });

  it('duplicate-check scores possible matches while typing, and can leave out the patient being edited', async () => {
    const body = person();
    const p = await created(body);
    const check = (extra: object = {}) =>
      request(app)
        .post('/patients/duplicate-check')
        .set(as(reception))
        .send({ ...body, ...extra });
    const res = await check();
    expect(res.status).toBe(200);
    const { candidates } = bodyOf<{ candidates: Candidate[] }>(res);
    expect(candidates[0]?.patient.uhid).toBe(p.uhid);
    expect(candidates[0]?.score).toBeGreaterThanOrEqual(85);
    const without = bodyOf<{ candidates: Candidate[] }>(await check({ excludePatientId: p.id }));
    expect(without.candidates.map((c) => c.patient.id)).not.toContain(p.id);
  });
});

describe('GET /patients/search', () => {
  it('finds by UHID with or without the check digit; a wrong check digit finds nothing', async () => {
    const p = await created();
    expect((await search(p.uhid)).map((x) => x.id)).toEqual([p.id]);
    expect((await search(p.uhid.replace(/-\d$/, ''))).map((x) => x.id)).toEqual([p.id]);
    const wrong = p.uhid.replace(/-(\d)$/, (_m, d: string) => `-${(Number(d) + 1) % 10}`);
    expect(await search(wrong)).toEqual([]);
  });

  it('finds by part of a name and by a misspelled name, best match first', async () => {
    const last = surname();
    const p = await created(person({ firstName: 'Suneeta', lastName: last, gender: 'F' }));
    expect((await search(`sunee ${last.slice(0, 6)}`)).map((x) => x.id)).toContain(p.id);
    expect((await search(`Sunita ${last}`))[0]?.id).toBe(p.id);
  });

  it('needs at least 2 characters; viewing is enough to search (cashier)', async () => {
    expect((await get('/patients/search?q=a')).status).toBe(422);
    const p = await created();
    expect((await search(p.uhid, cashier)).map((x) => x.id)).toEqual([p.id]);
  });
});

describe('PATCH /patients/:id', () => {
  it('edits details with the version read; the version moves on and the audit keeps before / after', async () => {
    const p = await created();
    const res = await patch(p.id, { version: p.version, city: 'Patna', addressLine: 'Bailey Road' });
    expect(res.status).toBe(200);
    expect(bodyOf<Patient>(res)).toMatchObject({ city: 'Patna', version: 2 });
    const row = await prisma.auditLog.findFirst({
      where: { entity: 'patient_patient', entityId: p.id, action: 'update' },
    });
    expect(row?.before).toMatchObject({ city: null, version: 1 });
    expect(row?.after).toMatchObject({ city: 'Patna', version: 2 });
  });

  it('a stale version gets 409 VERSION_CONFLICT and changes nothing (spec TC-08)', async () => {
    const p = await created();
    expect((await patch(p.id, { version: 1, city: 'Patna' })).status).toBe(200);
    const stale = await patch(p.id, { version: 1, city: 'Gaya' });
    expect(stale.status).toBe(409);
    expect(problemOf(stale).code).toBe('VERSION_CONFLICT');
    expect(bodyOf<Patient>(await get(`/patients/${p.id}`)).city).toBe('Patna');
  });

  it('name, gender and DOB need patient.edit_sensitive and a reason (spec TC-09)', async () => {
    const p = await created();
    const byReception = await patch(p.id, { version: 1, dateOfBirth: '1975-03-14', firstName: 'Rajesh' });
    expect(byReception.status).toBe(422);
    expect(problemOf(byReception).code).toBe('SENSITIVE_FIELD');
    expect(
      problemOf(byReception)
        .errors?.map((e) => e.path)
        .sort(),
    ).toEqual(['body.dateOfBirth', 'body.firstName']);
    const noReason = await patch(p.id, { version: 1, firstName: 'Rajesh' }, admin);
    expect(problemOf(noReason).errors?.[0]?.path).toBe('body.reason');
    const reason = 'Spelling corrected from the Aadhaar card';
    const ok = await patch(p.id, { version: 1, firstName: 'Rajesh', reason }, admin);
    expect(ok.status).toBe(200);
    expect(bodyOf<Patient>(ok).fullName).toBe(`Rajesh ${p.lastName}`);
    const row = await prisma.auditLog.findFirst({
      where: { entity: 'patient_patient', entityId: p.id, action: 'update' },
    });
    expect(row?.after).toMatchObject({ reason, sensitiveFields: ['firstName'] });
    // sending a sensitive field unchanged is not a change
    expect((await patch(p.id, { version: 2, firstName: 'Rajesh', city: 'Patna' })).status).toBe(200);
  });

  it('an estimated DOB may be replaced by the real one without the sensitive permission', async () => {
    const p = await created(person({ dateOfBirth: undefined, ageYears: 52 }));
    const res = await patch(p.id, { version: 1, dateOfBirth: '1974-03-14' });
    expect(res.status).toBe(200);
    expect(bodyOf<Patient>(res)).toMatchObject({ dateOfBirth: '1974-03-14', dobEstimated: false });
  });

  it('a new mobile gets a message on the old and the new number (spec BR-17)', async () => {
    const p = await created();
    const next = mobile();
    expect((await patch(p.id, { version: 1, mobile: next })).status).toBe(200);
    const sent = await prisma.notifyMessage.findMany({
      where: { template: 'patient.mobile_changed', to: { in: [p.mobile, next] } },
    });
    expect(sent.map((m) => m.to).sort()).toEqual([p.mobile, next].sort());
  });

  it('needs patient.edit (cashier: 403)', async () => {
    const p = await created();
    expect((await patch(p.id, { version: 1, city: 'Patna' }, cashier)).status).toBe(403);
  });
});

describe('POST /patients/:id/merge', () => {
  it('keeps the older UHID, retires the other, moves alerts, and redirects to the survivor (spec TC-10)', async () => {
    const older = await created();
    const newer = await created(person({ duplicateOverride: { reason: 'Registered again by mistake' } }));
    await request(app)
      .post(`/patients/${newer.id}/alerts`)
      .set(as(reception))
      .send({ text: 'Allergy: penicillin', severity: 'HIGH' });

    const res = await request(app)
      .post(`/patients/${newer.id}/merge`)
      .set(as(admin))
      .send({ otherPatientId: older.id, reason: 'Same person, two cards' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const { survivor, merged } = bodyOf<{ survivor: Patient; merged: { id: string; uhid: string } }>(res);
    expect(survivor.uhid).toBe(older.uhid);
    expect(merged.uhid).toBe(newer.uhid);
    expect(survivor.alerts.map((a) => a.text)).toEqual(['Allergy: penicillin']);

    const gone = await get(`/patients/${newer.id}`);
    expect(gone.status).toBe(409);
    expect(problemOf(gone)).toMatchObject({
      code: 'PATIENT_MERGED',
      survivor: { id: older.id, uhid: older.uhid },
    });
    expect((await patch(newer.id, { version: 2, city: 'Patna' })).status).toBe(409);
    const byUhid = await search(newer.uhid);
    expect(byUhid[0]).toMatchObject({ status: 'MERGED', mergedInto: { id: older.id, uhid: older.uhid } });
    expect(await search(newer.mobile)).toEqual([]); // a merged record drops out of mobile search

    const history = await prisma.patientMerge.findFirst({ where: { mergedId: newer.id } });
    expect(history).toMatchObject({ survivorId: older.id, reason: 'Same person, two cards' });
    expect(history?.snapshotBefore).toMatchObject({ uhid: newer.uhid, status: 'ACTIVE' });
    const row = await prisma.auditLog.findFirst({ where: { entityId: newer.id, action: 'merge' } });
    expect(row?.after).toMatchObject({ status: 'MERGED', mergedInto: { id: older.id } });
  });

  it('can keep the newer record when chosen; refuses the same patient, a merged one, and users without patient.merge', async () => {
    const a = await created();
    const b = await created(person({ duplicateOverride: { reason: 'Registered again by mistake' } }));
    const merge = (id: string, body: object, who: LoggedIn = admin) =>
      request(app).post(`/patients/${id}/merge`).set(as(who)).send(body);

    expect((await merge(a.id, { otherPatientId: b.id, reason: 'Same person' }, reception)).status).toBe(403);
    const same = await merge(a.id, { otherPatientId: a.id, reason: 'Same person' });
    expect(problemOf(same).code).toBe('MERGE_SAME_PATIENT');
    const kept = await merge(a.id, { otherPatientId: b.id, reason: 'Same person', survivorId: b.id });
    expect(bodyOf<{ survivor: Patient }>(kept).survivor.id).toBe(b.id);
    const again = await merge(b.id, { otherPatientId: a.id, reason: 'Same person' });
    expect(again.status).toBe(409);
    expect(problemOf(again).code).toBe('PATIENT_MERGED');
  });
});

describe('alerts and card', () => {
  it('shows active alerts with the patient; a deactivated alert is hidden but kept', async () => {
    const p = await created();
    const added = await request(app)
      .post(`/patients/${p.id}/alerts`)
      .set(as(reception))
      .send({ text: 'Hearing impaired' });
    expect(added.status).toBe(201);
    const alert = bodyOf<Alert>(added);
    expect(alert.severity).toBe('MEDIUM');
    expect(bodyOf<Patient>(await get(`/patients/${p.id}`)).alerts.map((a) => a.id)).toEqual([alert.id]);
    const off = await request(app).post(`/patients/${p.id}/alerts/${alert.id}/deactivate`).set(as(reception));
    expect(bodyOf<Alert>(off).isActive).toBe(false);
    expect(bodyOf<Patient>(await get(`/patients/${p.id}`)).alerts).toEqual([]);
    expect(await prisma.patientAlert.count({ where: { id: alert.id } })).toBe(1);
  });

  it('prints the patient card as a PDF', async () => {
    const p = await created();
    const res = await get(`/patients/${p.id}/card`)
      .buffer(true)
      .parse((r, done) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => done(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/pdf');
    expect((res.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('an unknown patient is 404 PATIENT_NOT_FOUND', async () => {
    const res = await get(`/patients/${newId()}`);
    expect(res.status).toBe(404);
    expect(problemOf(res).code).toBe('PATIENT_NOT_FOUND');
  });
});
