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
import { addDays, dateIST, istInstant, isoWeekday, stringToDbDate } from '../../lib/time.js';
import { authRouter } from '../auth/routes.js';
import { opdRouter } from './routes.js';

const router = Router();
router.use(authRouter);
router.use(opdRouter);
const app = makeApp(router);

type Slot = { time: string; status: string; appointmentId: string | null };
type Grid = {
  onLeave: boolean;
  sessions: {
    id: string;
    kind: string;
    startTime: string;
    booked: number;
    room: string | null;
    slots: Slot[];
  }[];
};
type Appointment = {
  id: string;
  status: string;
  date: string;
  slotTime: string;
  room: string | null;
  visitId: string | null;
  token: string | null;
  patient: { id: string; fullName: string };
};
type Visit = {
  id: string;
  tokenNo: number;
  token: string;
  status: string;
  priorityFlags: string[];
  position: number | null;
  patient: { id: string; fullName: string };
  fee: { paise: number; kind: string; reason: string; followUpOfVisitId: string | null };
};
type Queue = { nowServing: Visit[]; waiting: Visit[]; counts: Record<string, number> };

let admin: LoggedIn;
let reception: LoggedIn;
let doctorUser: LoggedIn;
let nurse: LoggedIn;
let cashier: LoggedIn;
let departmentId: string;
const as = (s: { accessToken: string }) => ({ Authorization: `Bearer ${s.accessToken}` });

// Fixed at the start of each test, so a test running across midnight IST does not mix two dates.
let todayDate = dateIST();
const today = () => todayDate;
const tomorrow = () => addDays(todayDate, 1);

const get = (path: string, who: LoggedIn = reception) => request(app).get(path).set(as(who));
const post = (path: string, body: object = {}, who: LoggedIn = reception) =>
  request(app).post(path).set(as(who)).set('Idempotency-Key', newId()).send(body);
const patch = (path: string, body: object, who: LoggedIn = reception) =>
  request(app).patch(path).set(as(who)).send(body);
function ok<T>(res: request.Response, status = 200): T {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return bodyOf<T>(res);
}

const mobile = () => `9${String(randomInt(1e9)).padStart(9, '0')}`;
const letters = (n: number) =>
  Array.from({ length: n }, () => String.fromCharCode(97 + randomInt(26))).join('');
/**
 * A patient written straight to the table (adults by default). Registration itself is tested in patient.test.ts;
 * here it would only add a slow transaction (duplicate search, UHID lock) to every test on a slow Neon hour.
 */
async function newPatient(dateOfBirth = '1990-05-01') {
  const lastName = `Test${letters(8)}`;
  const row = await prisma.patientPatient.create({
    data: {
      uhid: `TEST/OPD/${newId()}`,
      firstName: 'Opd',
      lastName,
      searchName: `opd ${lastName.toLowerCase()}`,
      gender: 'F',
      dateOfBirth: stringToDbDate(dateOfBirth),
      mobile: mobile(),
    },
  });
  return { id: row.id, uhid: row.uhid, fullName: `Opd ${lastName}` };
}
const newPatients = (n: number) => Promise.all(Array.from({ length: n }, () => newPatient()));
/** A doctor of its own, so slots, tokens and queues of different tests never mix. */
async function newDoctor(o: { followUpDays?: number } = {}) {
  return prisma.mastersDoctor.create({
    data: {
      code: `OPD${randomInt(1e9)}`,
      name: `Dr ${letters(6)}`,
      departmentId,
      consultationFee: 50_000n,
      followUpFee: 20_000n,
      followUpDays: o.followUpDays ?? 7,
    },
  });
}
async function weekly(doctorId: string, date: string, o: Record<string, unknown> = {}) {
  return ok<{ id: string }>(
    await post(
      '/opd/schedules',
      {
        doctorId,
        weekday: isoWeekday(date),
        startTime: '10:00',
        endTime: '11:00',
        slotMinutes: 15,
        maxPatients: 4,
        room: null,
        ...o,
      },
      admin,
    ),
    201,
  );
}
const slots = async (doctorId: string, date: string) =>
  ok<Grid>(await get(`/opd/doctors/${doctorId}/slots?date=${date}`));
const book = (patientId: string, doctorId: string, slotTime: string, date = tomorrow(), who = reception) =>
  post('/opd/appointments', { patientId, doctorId, date, slotTime }, who);
/** An appointment for today written straight to the table (booking today depends on the clock). */
const todayAppointment = (patientId: string, doctorId: string, minute = 600) =>
  prisma.opdAppointment.create({
    data: {
      patientId,
      doctorId,
      date: stringToDbDate(today()),
      slotMinute: minute,
      slotMinutes: 15,
      startsAt: istInstant(today(), minute),
      room: 'R9',
    },
  });
const walkIn = (patientId: string, doctorId: string, priorityFlags: string[] = []) =>
  post('/opd/visits/walk-in', { patientId, doctorId, priorityFlags });

beforeAll(async () => {
  await ensureAuthSeed();
  const dep = await prisma.mastersDepartment.create({
    data: { code: `OPD${randomInt(1e9)}`, name: 'OPD test department', type: 'CLINICAL' },
  });
  departmentId = dep.id;
  admin = await loginAs(app, await createTestUser({ roles: ['ADMIN'] }));
  reception = await loginAs(app, await createTestUser({ roles: ['RECEPTIONIST'] }));
  doctorUser = await loginAs(app, await createTestUser({ roles: ['DOCTOR'] }));
  nurse = await loginAs(app, await createTestUser({ roles: ['NURSE'] }));
  cashier = await loginAs(app, await createTestUser({ roles: ['CASHIER'] }));
});
beforeEach(async () => {
  todayDate = dateIST();
  await keepFresh(app, admin, reception, doctorUser, nurse, cashier);
});
afterAll(async () => {
  await prisma.$disconnect();
});

describe('schedules', () => {
  it('adds a weekly session and refuses overlaps for the doctor and for the room', async () => {
    const d1 = await newDoctor();
    const d2 = await newDoctor();
    const room = `R${randomInt(1e6)}`;
    await weekly(d1.id, tomorrow(), { room });
    const same = await post(
      '/opd/schedules',
      {
        doctorId: d1.id,
        weekday: isoWeekday(tomorrow()),
        startTime: '10:30',
        endTime: '12:00',
        slotMinutes: 10,
        maxPatients: 5,
      },
      admin,
    );
    expect(same.status).toBe(409);
    expect(problemOf(same).code).toBe('SCHEDULE_OVERLAP');
    const roomClash = await post(
      '/opd/schedules',
      {
        doctorId: d2.id,
        weekday: isoWeekday(tomorrow()),
        startTime: '10:45',
        endTime: '11:30',
        slotMinutes: 15,
        maxPatients: 3,
        room,
      },
      admin,
    );
    expect(problemOf(roomClash).code).toBe('SCHEDULE_OVERLAP');
    // back to back is fine
    await weekly(d1.id, tomorrow(), { startTime: '11:00', endTime: '12:00' });
    const row = await prisma.auditLog.findFirst({ where: { entity: 'opd_schedule', action: 'create' } });
    expect(row).not.toBeNull();
  });

  it('checks slot length and max patients, and only the schedule manager may change it', async () => {
    const d = await newDoctor();
    const tooMany = await post(
      '/opd/schedules',
      { doctorId: d.id, weekday: 1, startTime: '10:00', endTime: '11:00', slotMinutes: 15, maxPatients: 5 },
      admin,
    );
    expect(tooMany.status).toBe(422);
    expect(problemOf(tooMany).errors?.[0]?.path).toBe('body.maxPatients');
    const short = await post(
      '/opd/schedules',
      { doctorId: d.id, weekday: 1, startTime: '10:00', endTime: '11:00', slotMinutes: 3, maxPatients: 1 },
      admin,
    );
    expect(problemOf(short).errors?.[0]?.path).toBe('body.slotMinutes');
    const byReception = await post('/opd/schedules', {
      doctorId: d.id,
      weekday: 1,
      startTime: '10:00',
      endTime: '11:00',
      slotMinutes: 15,
      maxPatients: 4,
    });
    expect(byReception.status).toBe(403);
  });
});

describe('slots', () => {
  it('builds slots from the weekly session, blocks leave hours and adds an extra session', async () => {
    const d = await newDoctor();
    await weekly(d.id, tomorrow(), { room: 'R4' });
    let grid = await slots(d.id, tomorrow());
    expect(grid.sessions[0]!.slots.map((s) => `${s.time} ${s.status}`)).toEqual([
      '10:00 FREE',
      '10:15 FREE',
      '10:30 FREE',
      '10:45 FREE',
    ]);
    ok(
      await post(
        '/opd/schedule-exceptions',
        {
          doctorId: d.id,
          date: tomorrow(),
          type: 'LEAVE',
          startTime: '10:20',
          endTime: '10:40',
          reason: 'Meeting',
        },
        admin,
      ),
      201,
    );
    ok(
      await post(
        '/opd/schedule-exceptions',
        {
          doctorId: d.id,
          date: tomorrow(),
          type: 'EXTRA_SESSION',
          startTime: '16:00',
          endTime: '16:30',
          slotMinutes: 10,
          maxPatients: 3,
          room: 'R7',
          reason: 'Camp',
        },
        admin,
      ),
      201,
    );
    grid = await slots(d.id, tomorrow());
    expect(grid.sessions.map((s) => `${s.kind} ${s.startTime} ${s.room}`)).toEqual([
      'WEEKLY 10:00 R4',
      'EXTRA 16:00 R7',
    ]);
    expect(grid.sessions[0]!.slots.map((s) => s.status)).toEqual(['FREE', 'BLOCKED', 'BLOCKED', 'FREE']);
    expect(grid.sessions[1]!.slots.map((s) => s.time)).toEqual(['16:00', '16:10', '16:20']);
    // the blocked slot cannot be booked
    const p = await newPatient();
    const blocked = await book(p.id, d.id, '10:15');
    expect(problemOf(blocked).code).toBe('SLOT_BLOCKED');
  });

  it('a whole-day leave blocks the day; leave over a booking is refused', async () => {
    const d = await newDoctor();
    await weekly(d.id, tomorrow());
    const p = await newPatient();
    ok(await book(p.id, d.id, '10:30'), 201);
    const overBooking = await post(
      '/opd/schedule-exceptions',
      { doctorId: d.id, date: tomorrow(), type: 'LEAVE', reason: 'Sick leave' },
      admin,
    );
    expect(overBooking.status).toBe(409);
    expect(problemOf(overBooking).code).toBe('APPOINTMENTS_BOOKED');

    const d2 = await newDoctor();
    await weekly(d2.id, tomorrow());
    ok(
      await post(
        '/opd/schedule-exceptions',
        { doctorId: d2.id, date: tomorrow(), type: 'LEAVE', reason: 'Conference' },
        admin,
      ),
      201,
    );
    const grid = await slots(d2.id, tomorrow());
    expect(grid.onLeave).toBe(true);
    expect(grid.sessions[0]!.slots.every((s) => s.status === 'BLOCKED')).toBe(true);
  });
});

describe('booking', () => {
  it('books a slot: SMS queued, audit row, the slot shows booked', async () => {
    const d = await newDoctor();
    await weekly(d.id, tomorrow(), { room: 'R2' });
    const p = await newPatient();
    const a = ok<Appointment>(await book(p.id, d.id, '10:15'), 201);
    expect(a).toMatchObject({
      status: 'BOOKED',
      date: tomorrow(),
      slotTime: '10:15',
      room: 'R2',
      visitId: null,
    });
    expect(a.patient.fullName).toBe(p.fullName);
    const grid = await slots(d.id, tomorrow());
    expect(grid.sessions[0]!.slots[1]).toEqual({ time: '10:15', status: 'BOOKED', appointmentId: a.id });
    const sms = await prisma.notifyMessage.findFirst({
      where: { template: 'opd.appointment_booked', data: { path: ['uhid'], equals: p.uhid } },
    });
    expect(sms).not.toBeNull();
    const row = await prisma.auditLog.findFirst({ where: { entity: 'opd_appointment', entityId: a.id } });
    expect(row?.action).toBe('create');
  });

  it('refuses a taken slot with the next free ones, and a second booking of the same patient that day', async () => {
    const d = await newDoctor();
    await weekly(d.id, tomorrow());
    const [p1, p2] = [await newPatient(), await newPatient()];
    ok(await book(p1.id, d.id, '10:00'), 201);
    const taken = await book(p2.id, d.id, '10:00');
    expect(taken.status).toBe(409);
    expect(problemOf(taken)).toMatchObject({ code: 'SLOT_TAKEN', nextFree: ['10:15', '10:30', '10:45'] });
    const twice = await book(p1.id, d.id, '10:30');
    expect(problemOf(twice).code).toBe('DUPLICATE_APPOINTMENT');
  });

  it('lets only one of several counters booking the same slot at once win (no double booking)', async () => {
    const d = await newDoctor();
    await weekly(d.id, tomorrow());
    const patients = await newPatients(5);
    const results = await Promise.all(patients.map((p) => book(p.id, d.id, '10:45')));
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409, 409, 409]);
    expect(await prisma.opdAppointment.count({ where: { doctorId: d.id, status: 'BOOKED' } })).toBe(1);
  });

  it('the database itself refuses a second live booking of a slot (partial unique index)', async () => {
    const d = await newDoctor();
    const [p1, p2] = [await newPatient(), await newPatient()];
    const row = (patientId: string) => ({
      patientId,
      doctorId: d.id,
      date: stringToDbDate(tomorrow()),
      slotMinute: 600,
      slotMinutes: 15,
      startsAt: istInstant(tomorrow(), 600),
    });
    const first = await prisma.opdAppointment.create({ data: row(p1.id) });
    await expect(prisma.opdAppointment.create({ data: row(p2.id) })).rejects.toMatchObject({ code: 'P2002' });
    // a cancelled booking frees the slot
    await prisma.opdAppointment.update({
      where: { id: first.id },
      data: { status: 'CANCELLED', cancelReason: 'test', cancelledAt: new Date() },
    });
    await expect(prisma.opdAppointment.create({ data: row(p2.id) })).resolves.toBeTruthy();
  });

  it('cancel frees the slot; window, session size, idempotency and permission rules', async () => {
    const d = await newDoctor();
    await weekly(d.id, tomorrow(), { maxPatients: 2 });
    const [p1, p2, p3] = [await newPatient(), await newPatient(), await newPatient()];
    const a = ok<Appointment>(await book(p1.id, d.id, '10:00'), 201);
    ok(await book(p2.id, d.id, '10:15'), 201);
    const full = await book(p3.id, d.id, '10:30');
    expect(problemOf(full).code).toBe('SESSION_FULL');

    const cancelled = ok<Appointment & { cancelReason: string }>(
      await post(`/opd/appointments/${a.id}/cancel`, { reason: 'Patient asked' }),
    );
    expect(cancelled).toMatchObject({ status: 'CANCELLED', cancelReason: 'Patient asked' });
    ok(await book(p3.id, d.id, '10:00'), 201);
    const again = await post(`/opd/appointments/${a.id}/cancel`, { reason: 'Twice' });
    expect(problemOf(again).code).toBe('INVALID_STATUS');

    const far = await book(p1.id, d.id, '10:00', addDays(today(), 31));
    expect(problemOf(far).code).toBe('OUTSIDE_BOOKING_WINDOW');
    const noKey = await request(app)
      .post('/opd/appointments')
      .set(as(reception))
      .send({ patientId: p1.id, doctorId: d.id, date: tomorrow(), slotTime: '10:45' });
    expect(problemOf(noKey).code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect((await book(p1.id, d.id, '10:45', tomorrow(), cashier)).status).toBe(403);
  });

  it('a follow-up booking needs an earlier visit with the doctor', async () => {
    const d = await newDoctor();
    await weekly(d.id, tomorrow());
    const p = await newPatient();
    const res = await post('/opd/appointments', {
      patientId: p.id,
      doctorId: d.id,
      date: tomorrow(),
      slotTime: '10:00',
      type: 'FOLLOW_UP',
    });
    expect(problemOf(res).code).toBe('FOLLOW_UP_NOT_ALLOWED');
  });

  it('reschedules a booked appointment; the audit row keeps the old slot', async () => {
    const d = await newDoctor();
    await weekly(d.id, tomorrow());
    const p = await newPatient();
    const a = ok<Appointment>(await book(p.id, d.id, '10:00'), 201);
    const moved = ok<Appointment>(
      await patch(`/opd/appointments/${a.id}`, { date: tomorrow(), slotTime: '10:30' }),
    );
    expect(moved.slotTime).toBe('10:30');
    const row = await prisma.auditLog.findFirst({ where: { entityId: a.id, action: 'reschedule' } });
    expect((row?.before as { slotTime: string }).slotTime).toBe('10:00');
    expect((await slots(d.id, tomorrow())).sessions[0]!.slots.map((s) => s.status)).toEqual([
      'FREE',
      'FREE',
      'BOOKED',
      'FREE',
    ]);
  });
});

describe('check-in and tokens', () => {
  it("checks in today's appointment: a token, the fee, the appointment checked in", async () => {
    const d = await newDoctor();
    const p = await newPatient();
    const a = await todayAppointment(p.id, d.id);
    const v = ok<Visit>(
      await post(`/opd/appointments/${a.id}/check-in`, { priorityFlags: ['PREGNANT'] }),
      201,
    );
    expect(v).toMatchObject({
      tokenNo: 1,
      token: 'T-001',
      status: 'WAITING',
      position: 1,
      priorityFlags: ['PREGNANT'],
    });
    expect(v.fee).toEqual({
      paise: 50_000,
      kind: 'FULL',
      reason: 'Consultation fee',
      followUpOfVisitId: null,
    });
    const appt = ok<Appointment>(await get(`/opd/appointments/${a.id}`));
    expect(appt).toMatchObject({ status: 'CHECKED_IN', visitId: v.id, token: 'T-001' });
    const twice = await post(`/opd/appointments/${a.id}/check-in`);
    expect(twice.status).toBe(409);
    expect(problemOf(twice).code).toBe('INVALID_STATUS');
  });

  it("refuses to check in another day's appointment", async () => {
    const d = await newDoctor();
    await weekly(d.id, tomorrow());
    const p = await newPatient();
    const a = ok<Appointment>(await book(p.id, d.id, '10:00'), 201);
    expect(problemOf(await post(`/opd/appointments/${a.id}/check-in`)).code).toBe('NOT_TODAY');
  });

  it('gives unique, sequential tokens when many check in at the same moment', async () => {
    const d = await newDoctor();
    const patients = await newPatients(8);
    const results = await Promise.all(patients.map((p) => walkIn(p.id, d.id)));
    const tokens = results.map((r) => ok<Visit>(r, 201).tokenNo).sort((a, b) => a - b);
    expect(tokens).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    const counter = await prisma.opdTokenCounter.findFirst({ where: { doctorId: d.id } });
    expect(counter?.lastNo).toBe(8);
  });

  it('a walk-in with a booking today is sent to check-in; a patient already waiting is refused', async () => {
    const d = await newDoctor();
    const p = await newPatient();
    const a = await todayAppointment(p.id, d.id);
    const exists = await walkIn(p.id, d.id);
    expect(problemOf(exists)).toMatchObject({ code: 'APPOINTMENT_EXISTS', appointmentId: a.id });
    const q = await newPatient();
    ok(await walkIn(q.id, d.id), 201);
    expect(problemOf(await walkIn(q.id, d.id)).code).toBe('DUPLICATE_VISIT');
  });

  it('refuses a walk-in while the doctor is on leave', async () => {
    const d = await newDoctor();
    ok(
      await post(
        '/opd/schedule-exceptions',
        { doctorId: d.id, date: today(), type: 'LEAVE', reason: 'On leave' },
        admin,
      ),
      201,
    );
    const p = await newPatient();
    expect(problemOf(await walkIn(p.id, d.id)).code).toBe('DOCTOR_ON_LEAVE');
  });
});

describe('follow-up fee', () => {
  /** An earlier completed full-fee visit, `daysAgo` days back. */
  const earlierVisit = (patientId: string, doctorId: string, daysAgo: number) =>
    prisma.opdVisit.create({
      data: {
        patientId,
        doctorId,
        departmentId,
        visitDate: stringToDbDate(addDays(today(), -daysAgo)),
        tokenNo: 1,
        tokenLabel: 'T-001',
        status: 'COMPLETED',
        queueBaseAt: new Date(),
        feePaise: 50_000n,
        feeKind: 'FULL',
        feeReason: 'Consultation fee',
      },
    });

  it('charges the follow-up fee within the follow-up days, once, and says why', async () => {
    const d = await newDoctor({ followUpDays: 7 });
    const p = await newPatient();
    const first = await earlierVisit(p.id, d.id, 3);
    const v = ok<Visit>(await walkIn(p.id, d.id), 201);
    const [y, m, dd] = addDays(today(), -3).split('-');
    expect(v.fee).toEqual({
      paise: 20_000,
      kind: 'FOLLOW_UP',
      followUpOfVisitId: first.id,
      reason: `Follow-up of the visit on ${dd}-${m}-${y} (within 7 days)`,
    });
    // finish it and come back the same day: the follow-up was used, so the full fee
    await prisma.opdVisit.update({ where: { id: v.id }, data: { status: 'COMPLETED' } });
    const again = ok<Visit>(await walkIn(p.id, d.id), 201);
    expect(again.fee).toMatchObject({ kind: 'FULL', paise: 50_000 });
    expect(again.fee.reason).toMatch(/already used/);
  });

  it('charges the full fee after the follow-up days', async () => {
    const d = await newDoctor({ followUpDays: 7 });
    const p = await newPatient();
    await earlierVisit(p.id, d.id, 8);
    const v = ok<Visit>(await walkIn(p.id, d.id), 201);
    expect(v.fee).toMatchObject({ kind: 'FULL', paise: 50_000, followUpOfVisitId: null });
    expect(v.fee.reason).toMatch(/more than 7 days/);
  });

  it('the database allows one follow-up per full-fee visit', async () => {
    const d = await newDoctor();
    const p = await newPatient();
    const first = await earlierVisit(p.id, d.id, 2);
    const followUp = (tokenNo: number) =>
      prisma.opdVisit.create({
        data: {
          patientId: p.id,
          doctorId: d.id,
          departmentId,
          visitDate: stringToDbDate(today()),
          tokenNo,
          tokenLabel: `T-00${tokenNo}`,
          status: 'COMPLETED',
          queueBaseAt: new Date(),
          feePaise: 20_000n,
          feeKind: 'FOLLOW_UP',
          feeReason: 'test',
          followUpOfVisitId: first.id,
        },
      });
    await followUp(1);
    await expect(followUp(2)).rejects.toMatchObject({ code: 'P2002' });
  });
});

describe('queue', () => {
  it('orders the line with priority, then call next, start and complete', async () => {
    const d = await newDoctor();
    const [a, b] = [await newPatient(), await newPatient()];
    const senior = await newPatient('1950-01-01');
    const va = ok<Visit>(await walkIn(a.id, d.id), 201);
    const vb = ok<Visit>(await walkIn(b.id, d.id), 201);
    const vs = ok<Visit>(await walkIn(senior.id, d.id), 201);
    expect(vs.priorityFlags).toEqual(['SENIOR']); // from the age
    expect(vs.position).toBe(1); // 15 minutes of credit puts the senior first

    let q = ok<Queue>(await get(`/opd/queues/${d.id}`));
    expect(q.waiting.map((v) => v.token)).toEqual([vs.token, va.token, vb.token]);

    const called = ok<Visit>(await post(`/opd/queues/${d.id}/call-next`, {}, doctorUser));
    expect(called).toMatchObject({ id: vs.id, status: 'CALLED' });
    const started = ok<Visit>(await post(`/opd/visits/${vs.id}/start`, {}, doctorUser));
    expect(started.status).toBe('IN_CONSULT');
    const done = ok<Visit>(await post(`/opd/visits/${vs.id}/complete`, {}, doctorUser));
    expect(done.status).toBe('COMPLETED');

    q = ok<Queue>(await get(`/opd/queues/${d.id}`, doctorUser));
    expect(q.counts).toMatchObject({ waiting: 2, completed: 1 });
    expect(q.waiting.map((v) => v.position)).toEqual([1, 2]);
    const audit = await prisma.auditLog.findMany({ where: { entityId: vs.id }, orderBy: { at: 'asc' } });
    expect(audit.map((r) => r.action)).toEqual(['create', 'call', 'start', 'complete']);
  });

  it('answers 409 INVALID_STATUS to a step out of order', async () => {
    const d = await newDoctor();
    const p = await newPatient();
    const v = ok<Visit>(await walkIn(p.id, d.id), 201);
    const early = await post(`/opd/visits/${v.id}/complete`, {}, doctorUser);
    expect(early.status).toBe(409);
    expect(problemOf(early).code).toBe('INVALID_STATUS');
    expect(problemOf(await post(`/opd/visits/${v.id}/start`, {}, doctorUser)).code).toBe('INVALID_STATUS');
    ok(await post(`/opd/queues/${d.id}/call-next`, {}, nurse)); // nurses may call
    ok(await post(`/opd/visits/${v.id}/start`, {}, doctorUser));
    ok(await post(`/opd/visits/${v.id}/complete`, {}, doctorUser));
    expect(problemOf(await post(`/opd/visits/${v.id}/complete`, {}, doctorUser)).code).toBe('INVALID_STATUS');
    expect(problemOf(await post(`/opd/queues/${d.id}/call-next`, {}, doctorUser)).code).toBe('QUEUE_EMPTY');
  });

  it('keeps calling and consulting away from the front desk', async () => {
    const d = await newDoctor();
    const p = await newPatient();
    const v = ok<Visit>(await walkIn(p.id, d.id), 201);
    expect((await post(`/opd/queues/${d.id}/call-next`)).status).toBe(403);
    expect((await post(`/opd/visits/${v.id}/start`, {}, nurse)).status).toBe(403);
    expect((await get(`/opd/queues/${d.id}`, cashier)).status).toBe(403);
  });
});

describe('day end', () => {
  it("marks yesterday's left-over bookings and waiting visits as no-shows; never today", async () => {
    const d = await newDoctor();
    const [p1, p2] = [await newPatient(), await newPatient()];
    const yesterday = addDays(today(), -1);
    const booked = await prisma.opdAppointment.create({
      data: {
        patientId: p1.id,
        doctorId: d.id,
        date: stringToDbDate(yesterday),
        slotMinute: 600,
        slotMinutes: 15,
        startsAt: istInstant(yesterday, 600),
      },
    });
    const waiting = await prisma.opdVisit.create({
      data: {
        patientId: p2.id,
        doctorId: d.id,
        departmentId,
        visitDate: stringToDbDate(yesterday),
        tokenNo: 1,
        tokenLabel: 'T-001',
        queueBaseAt: new Date(),
        feePaise: 50_000n,
        feeKind: 'FULL',
        feeReason: 'Consultation fee',
      },
    });
    const result = ok<{ appointmentsNoShow: number; visitsNoShow: number }>(await post('/opd/day-end', {}));
    expect(result.appointmentsNoShow).toBeGreaterThanOrEqual(1);
    expect(result.visitsNoShow).toBeGreaterThanOrEqual(1);
    expect((await prisma.opdAppointment.findUniqueOrThrow({ where: { id: booked.id } })).status).toBe(
      'NO_SHOW',
    );
    expect((await prisma.opdVisit.findUniqueOrThrow({ where: { id: waiting.id } })).status).toBe('NO_SHOW');

    expect(problemOf(await post('/opd/day-end', { date: today() })).code).toBe('DAY_NOT_OVER');
    expect((await post('/opd/day-end', {}, doctorUser)).status).toBe(403);
  });
});

describe('display', () => {
  it('needs a display token and shows tokens and rooms only', async () => {
    const d = await newDoctor();
    const [a, b] = [await newPatient(), await newPatient()];
    const va = ok<Visit>(await walkIn(a.id, d.id), 201);
    const vb = ok<Visit>(await walkIn(b.id, d.id), 201);
    ok(await post(`/opd/queues/${d.id}/call-next`, {}, doctorUser));

    const none = await request(app).get(`/opd/display?doctorIds=${d.id}`);
    expect(none.status).toBe(401);
    expect(problemOf(none).code).toBe('DISPLAY_TOKEN_INVALID');
    expect((await post('/opd/display-devices', { name: 'TV 1' })).status).toBe(403);

    const device = ok<{ id: string; token: string }>(
      await post('/opd/display-devices', { name: 'Waiting hall TV' }, admin),
      201,
    );
    const res = await request(app)
      .get(`/opd/display?doctorIds=${d.id},${newId()}`)
      .set('X-Display-Token', device.token);
    const board = ok<{ doctors: { doctorId: string; nowServing: string | null; next: string[] }[] }>(res);
    expect(board.doctors).toHaveLength(1); // the unknown doctor is left out
    expect(board.doctors[0]).toMatchObject({ doctorId: d.id, nowServing: va.token, next: [vb.token] });
    expect(JSON.stringify(res.body)).not.toContain(a.fullName.split(' ')[1]!);

    ok(await post(`/opd/display-devices/${device.id}/deactivate`, {}, admin));
    const off = await request(app).get(`/opd/display?doctorIds=${d.id}`).set('X-Display-Token', device.token);
    expect(off.status).toBe(401);
  });
});

describe('asked for by W05', () => {
  it('marks a waiting or called visit as no-show, with its appointment; not from the front desk', async () => {
    const d = await newDoctor();
    const p = await newPatient();
    const a = await todayAppointment(p.id, d.id);
    const v = ok<Visit>(await post(`/opd/appointments/${a.id}/check-in`), 201);
    expect((await post(`/opd/visits/${v.id}/no-show`)).status).toBe(403);
    const gone = ok<Visit>(await post(`/opd/visits/${v.id}/no-show`, {}, doctorUser));
    expect(gone.status).toBe('NO_SHOW');
    expect((await prisma.opdAppointment.findUniqueOrThrow({ where: { id: a.id } })).status).toBe('NO_SHOW');
    expect(problemOf(await post(`/opd/visits/${v.id}/no-show`, {}, doctorUser)).code).toBe('INVALID_STATUS');
    const row = await prisma.auditLog.findFirst({ where: { entityId: v.id, action: 'no_show' } });
    expect(row).not.toBeNull();
  });

  it("lists a patient's visits, newest first", async () => {
    const [d1, d2] = [await newDoctor(), await newDoctor()];
    const p = await newPatient();
    const first = ok<Visit>(await walkIn(p.id, d1.id), 201);
    const second = ok<Visit>(await walkIn(p.id, d2.id), 201);
    const list = ok<{ items: Visit[] }>(await get(`/opd/visits?patientId=${p.id}`));
    expect(list.items.map((v) => v.id)).toEqual([second.id, first.id]);
    expect((await get(`/opd/visits?patientId=${p.id}`, cashier)).status).toBe(200); // opd.view
    expect((await get('/opd/visits')).status).toBe(422);
  });

  it('tells a signed-in doctor which doctor record is theirs', async () => {
    const user = await createTestUser({ roles: ['DOCTOR'] });
    const d = await newDoctor();
    await prisma.mastersDoctor.update({ where: { id: d.id }, data: { userId: user.id } });
    const session = await loginAs(app, user);
    const mine = ok<{ id: string; name: string; isActive: boolean }>(await get('/opd/my-doctor', session));
    expect(mine).toMatchObject({ id: d.id, name: d.name, isActive: true });
    const notDoctor = await get('/opd/my-doctor', reception);
    expect(notDoctor.status).toBe(404);
    expect(problemOf(notDoctor).code).toBe('NOT_A_DOCTOR');
  });
});
