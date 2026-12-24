// Shared set-up for the inpatient EMR and nursing tests (A12): users, a doctor linked to a user, and an admitted
// patient on a fresh ward bed, created through the IPD API (admission itself is tested in ipd.test.ts).
import { randomInt } from 'node:crypto';
import type { Express } from 'express';
import request from 'supertest';
import { expect } from 'vitest';
import { newId } from '../src/lib/ids.js';
import { prisma } from '../src/lib/prisma.js';
import { stringToDbDate } from '../src/lib/time.js';
import { ensureDefaultSeries } from '../src/modules/numbering/service.js';
import { createTestUser, ensureAuthSeed, loginAs, type LoggedIn } from './auth-helpers.js';
import { bodyOf, problemOf } from './make-app.js';

export type Admission = { id: string; ipNo: string; status: string };
export type Cast = {
  admin: LoggedIn;
  desk: LoggedIn;
  sister: LoggedIn;
  doctor: LoggedIn; // linked to the admitting doctor
  otherDoctor: LoggedIn;
  nurse: LoggedIn;
  nurse2: LoggedIn;
  hod: LoggedIn;
  doctorId: string;
  /** usernames and passwords, for the MAR witness */
  creds: Record<'nurse' | 'nurse2' | 'desk', { username: string; password: string }>;
};

export const as = (s: { accessToken: string }) => ({ Authorization: `Bearer ${s.accessToken}` });

export function client(app: Express) {
  return {
    get: (path: string, who: LoggedIn) => request(app).get(path).set(as(who)),
    post: (path: string, body: object, who: LoggedIn) => request(app).post(path).set(as(who)).send(body),
    put: (path: string, body: object, who: LoggedIn) => request(app).put(path).set(as(who)).send(body),
    patch: (path: string, body: object, who: LoggedIn) => request(app).patch(path).set(as(who)).send(body),
  };
}

export function ok<T>(res: request.Response, status = 200): T {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return bodyOf<T>(res);
}
export function fails(res: request.Response, status: number, code: string) {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  expect(problemOf(res).code).toBe(code);
  return problemOf(res);
}

export async function setUpCast(app: Express): Promise<Cast> {
  await ensureAuthSeed();
  // A fresh test branch creates every number series here (~40 doc types); allow heavy-work time.
  await prisma.$transaction((tx) => ensureDefaultSeries(tx), { maxWait: 10_000, timeout: 30_000 });
  await prisma.setting.deleteMany({
    where: {
      OR: [
        { key: { startsWith: 'ipd.' } },
        { key: { startsWith: 'nursing.' } },
        { key: { startsWith: 'emr.' } },
      ],
    },
  });
  const dep = await prisma.mastersDepartment.create({
    data: { code: `IP${randomInt(1e9)}`, name: 'Inpatient test medicine', type: 'CLINICAL' },
  });
  const users = {
    admin: await createTestUser({ roles: ['ADMIN'] }),
    desk: await createTestUser({ roles: ['RECEPTIONIST'] }),
    sister: await createTestUser({ roles: ['WARD_SISTER'] }),
    doctor: await createTestUser({ roles: ['DOCTOR'] }),
    otherDoctor: await createTestUser({ roles: ['DOCTOR'] }),
    nurse: await createTestUser({ roles: ['NURSE'] }),
    nurse2: await createTestUser({ roles: ['NURSE'] }),
    hod: await createTestUser({ roles: ['HOD'] }),
  };
  const d = await prisma.mastersDoctor.create({
    data: {
      code: `IP${randomInt(1e9)}`,
      name: 'Dr Inpatient Rao',
      departmentId: dep.id,
      consultationFee: 80_000n,
      followUpFee: 30_000n,
      userId: users.doctor.id,
    },
  });
  const login = (u: { username: string; password: string }) => loginAs(app, u);
  return {
    admin: await login(users.admin),
    desk: await login(users.desk),
    sister: await login(users.sister),
    doctor: await login(users.doctor),
    otherDoctor: await login(users.otherDoctor),
    nurse: await login(users.nurse),
    nurse2: await login(users.nurse2),
    hod: await login(users.hod),
    doctorId: d.id,
    creds: { nurse: users.nurse, nurse2: users.nurse2, desk: users.desk },
  };
}

let seq = 0;
const tag = randomInt(1e6).toString(36).toUpperCase();
export const unique = (p: string) => `${p}${tag}-${++seq}`;

/** A new patient admitted to a new bed of a new ward. */
export async function admitPatient(app: Express, cast: Cast) {
  const { post } = client(app);
  const lastName = `Inp${randomInt(1e9)}`;
  const patient = await prisma.patientPatient.create({
    data: {
      uhid: `TEST/INP/${newId()}`,
      firstName: 'Inp',
      lastName,
      searchName: `inp ${lastName.toLowerCase()}`,
      gender: 'F',
      dateOfBirth: stringToDbDate('1968-03-03'),
      mobile: `9${String(randomInt(1e9)).padStart(9, '0')}`,
    },
  });
  const ward = ok<{ id: string }>(
    await post(
      '/ipd/wards',
      { code: unique('W'), name: 'Inpatient test ward', type: 'GENERAL', genderRule: 'MIXED' },
      cast.admin,
    ),
    201,
  );
  const bed = ok<{ id: string }>(
    await post(
      '/ipd/beds',
      { code: unique('B'), wardId: ward.id, category: 'GENERAL', tariffClass: 'GENERAL' },
      cast.admin,
    ),
    201,
  );
  const req = ok<{ id: string }>(
    await post(
      '/ipd/admission-requests',
      {
        patientId: patient.id,
        source: 'OPD',
        doctorId: cast.doctorId,
        bedCategory: 'GENERAL',
        priority: 'URGENT',
        clinicalNote: 'Community-acquired pneumonia',
      },
      cast.desk,
    ),
    201,
  );
  const a = ok<Admission>(
    await post('/ipd/admissions', { requestId: req.id, bedId: bed.id, payer: 'CASH' }, cast.desk),
    201,
  );
  await prisma.ipdAdmission.update({
    where: { id: a.id },
    data: { provisionalDiagnosis: 'Community-acquired pneumonia' },
  });
  return { a, patient, wardId: ward.id };
}

/** A formulary item with a barcode. */
export function newDrug(name: string, generic: string) {
  return prisma.stockItem.create({
    data: { code: unique('D'), name, genericName: generic, strength: '500 mg', barcode: unique('890') },
  });
}
