// Assets (A22, spec M11 biomedical) through the API: the register (PPM plan required for critical devices), QR
// lookup, a breakdown paging biomed and taking the device down, respond / resolve with downtime and uptime / MTTR,
// PPM schedule generation (one open job per plan, the next due date on the calendar), calibration certificates,
// condemnation with maker-checker and disposal, and permissions.
import { randomInt } from 'node:crypto';
import { Router } from 'express';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestUser, keepFresh, loginAs, type LoggedIn } from '../../../test/auth-helpers.js';
import { client, fails, ok, setUpCast, unique, type Cast } from '../../../test/inpatient-fixtures.js';
import { makeApp } from '../../../test/make-app.js';
import { prisma } from '../../lib/prisma.js';
import { addDays, dateIST } from '../../lib/time.js';
import { authRouter } from '../auth/routes.js';
import { addMonths } from './rules.js';
import { assetsRouter } from './routes.js';

const router = Router();
router.use(authRouter);
router.use(assetsRouter);
const app = makeApp(router);
const { get, post } = client(app);

type Plan = {
  id: string;
  kind: string;
  months: number;
  nextDue: string;
  lastDoneOn: string | null;
  isActive: boolean;
  overdue: boolean;
};
type Ticket = {
  id: string;
  ticketNo: string;
  type: string;
  priority: string;
  status: string;
  planId: string | null;
  dueOn: string | null;
  respondBy: string | null;
  tookDown: boolean;
  certificateNo: string | null;
};
type Asset = {
  id: string;
  tag: string;
  status: string;
  criticality: string;
  overdue: boolean;
  nextDue: string | null;
  plans: Plan[];
  openTickets: Ticket[];
};
type Uptime = {
  summary: { breakdowns: number; mttrMinutes: number | null; ppmCompliancePct: number | null };
  rows: {
    asset: { id: string };
    downMinutes: number;
    uptimePct: number;
    breakdowns: number;
    mttrMinutes: number | null;
  }[];
};

let cast: Cast;
let biomed: LoggedIn;
let biomed2: LoggedIn;
let mgmt: LoggedIn;
const today = dateIST();
const biomedMobile = `9${String(randomInt(1e9)).padStart(9, '0')}`;

const newAsset = async (extra: Record<string, unknown> = {}) =>
  ok<Asset>(
    await post(
      '/assets',
      {
        name: unique('Ventilator '),
        assetType: 'VENTILATOR',
        serialNo: unique('SN'),
        location: 'MICU bed 4',
        criticality: 'CRITICAL',
        plans: [
          { kind: 'PPM', months: 3, nextDue: addDays(today, 30), checklist: ['Leak test', 'Alarm test'] },
        ],
        ...extra,
      },
      biomed,
    ),
    201,
  );

beforeAll(async () => {
  cast = await setUpCast(app);
  await prisma.setting.upsert({
    where: { key: 'assets.biomedMobiles' },
    create: { key: 'assets.biomedMobiles', value: [biomedMobile] },
    update: { value: [biomedMobile] },
  });
  const login = async (roles: string[]) => loginAs(app, await createTestUser({ roles }));
  [biomed, biomed2, mgmt] = await Promise.all([
    login(['BIOMEDICAL_ENGINEER']),
    login(['BIOMEDICAL_ENGINEER']),
    login(['MANAGEMENT']),
  ]);
}, 300_000);

beforeEach(async () => {
  await keepFresh(app, cast.admin, cast.nurse, biomed, biomed2, mgmt);
});

describe('asset register', () => {
  it('a critical device needs a PPM plan; tag from the series; QR lookup; serial no. unique (TC-18)', async () => {
    fails(
      await post(
        '/assets',
        { name: 'Defibrillator', assetType: 'DEFIBRILLATOR', criticality: 'HIGH' },
        biomed,
      ),
      422,
      'PPM_PLAN_REQUIRED',
    );
    // a vendor's loaned device does not
    const lender = await prisma.stockSupplier.create({ data: { name: unique('Demo vendor ') } });
    const loan = ok<Asset>(
      await post(
        '/assets',
        {
          name: 'Demo infusion pump',
          assetType: 'INFUSION_PUMP',
          criticality: 'HIGH',
          onLoan: { vendorId: lender.id, returnBy: addDays(today, 30) },
        },
        biomed,
      ),
      201,
    );
    expect(loan.status).toBe('ON_LOAN');

    const serialNo = unique('vx');
    const a = await newAsset({ serialNo });
    expect(a.tag).toMatch(/^AST\/\d{2}-\d{2}\/\d{5}$/);
    expect(a).toMatchObject({ status: 'IN_SERVICE', nextDue: addDays(today, 30), overdue: false });
    fails(
      await post(
        '/assets',
        { name: 'Twin', assetType: 'VENTILATOR', serialNo: serialNo.toUpperCase() },
        biomed,
      ),
      409,
      'SERIAL_EXISTS',
    );
    // the nurse scans the QR label
    expect(ok<Asset>(await get(`/assets/lookup?tag=${encodeURIComponent(a.tag)}`, cast.nurse)).id).toBe(a.id);
    fails(
      await post('/assets', { name: 'Nope', assetType: 'MONITOR' }, cast.nurse),
      403,
      'PERMISSION_DENIED',
    );
  });
});

describe('breakdown and uptime', () => {
  it('a nurse reports it: P1, biomed paged, DOWN; respond → UNDER_REPAIR; resolve → IN_SERVICE; uptime and MTTR (TC-19)', async () => {
    const a = await newAsset();
    const t = ok<Ticket>(
      await post(
        `/assets/${a.id}/tickets`,
        { symptom: 'High pressure alarm, will not ventilate' },
        cast.nurse,
      ),
      201,
    );
    expect(t).toMatchObject({ type: 'BREAKDOWN', priority: 'P1', status: 'OPEN', tookDown: true });
    expect(t.ticketNo).toMatch(/^TKT\/\d{2}-\d{2}\/\d{5}$/);
    expect(new Date(t.respondBy!).getTime()).toBeGreaterThan(Date.now());
    expect(
      await prisma.notifyMessage.count({ where: { to: biomedMobile, template: 'assets.breakdown' } }),
    ).toBeGreaterThanOrEqual(1);
    expect(ok<Asset>(await get(`/assets/${a.id}`, biomed)).status).toBe('DOWN');

    // the device was created yesterday and went down 2 hours ago (moved back in time so the report has minutes)
    const twoHoursAgo = new Date(Date.now() - 120 * 60_000);
    await prisma.assetsAsset.update({
      where: { id: a.id },
      data: { createdAt: new Date(Date.now() - 86_400_000) },
    });
    await prisma.assetsTicket.update({ where: { id: t.id }, data: { reportedAt: twoHoursAgo } });
    await prisma.assetsDowntime.updateMany({ where: { ticketId: t.id }, data: { from: twoHoursAgo } });

    expect(
      ok<Ticket>(await post(`/assets/tickets/${t.id}/respond`, { vendorCall: 'Vendor call #A-778' }, biomed))
        .status,
    ).toBe('IN_PROGRESS');
    expect(ok<Asset>(await get(`/assets/${a.id}`, biomed)).status).toBe('UNDER_REPAIR');
    fails(await post(`/assets/tickets/${t.id}/respond`, {}, biomed), 409, 'TICKET_NOT_OPEN');
    fails(
      await post(`/assets/tickets/${t.id}/resolve`, { resolution: 'x' }, cast.nurse),
      403,
      'PERMISSION_DENIED',
    );
    expect(
      ok<Ticket>(
        await post(
          `/assets/tickets/${t.id}/resolve`,
          { resolution: 'Replaced the flow sensor', parts: 'Flow sensor' },
          biomed,
        ),
      ).status,
    ).toBe('RESOLVED');
    expect(ok<Asset>(await get(`/assets/${a.id}`, biomed)).status).toBe('IN_SERVICE');
    fails(
      await post(`/assets/tickets/${t.id}/resolve`, { resolution: 'again' }, biomed),
      409,
      'TICKET_CLOSED',
    );

    const rep = ok<Uptime>(
      await get(`/assets/reports/uptime?from=${addDays(today, -1)}&to=${today}&criticality=CRITICAL`, mgmt),
    );
    const row = rep.rows.find((r) => r.asset.id === a.id)!;
    expect(row.breakdowns).toBe(1);
    expect(row.downMinutes).toBeGreaterThanOrEqual(119);
    expect(row.downMinutes).toBeLessThanOrEqual(121);
    expect(row.mttrMinutes).toBeGreaterThanOrEqual(119);
    expect(row.uptimePct).toBeLessThan(100);
    expect(rep.summary.breakdowns).toBeGreaterThanOrEqual(1);

    // a normal device: P3, nobody paged; reported as still usable, it stays in service
    const fan = await newAsset({
      name: unique('Suction '),
      assetType: 'SUCTION',
      criticality: 'NORMAL',
      plans: [],
    });
    const before = await prisma.notifyMessage.count({ where: { to: biomedMobile } });
    const minor = ok<Ticket>(
      await post(`/assets/${fan.id}/tickets`, { symptom: 'Noisy motor', deviceDown: false }, cast.nurse),
      201,
    );
    expect(minor).toMatchObject({ priority: 'P3', tookDown: false });
    expect(await prisma.notifyMessage.count({ where: { to: biomedMobile } })).toBe(before);
    expect(ok<Asset>(await get(`/assets/${fan.id}`, biomed)).status).toBe('IN_SERVICE');
  });
});

describe('PPM schedule generation', () => {
  it('jobs for plans due by the date, once per plan; resolving moves the next due on the calendar (TC-20)', async () => {
    const due = addDays(today, -10);
    const a = await newAsset({
      plans: [
        { kind: 'PPM', months: 3, nextDue: due },
        { kind: 'CALIBRATION', months: 12, nextDue: addDays(today, 5) },
      ],
    });
    expect(a.overdue).toBe(true);
    const [ppm, cal] = [
      a.plans.find((p) => p.kind === 'PPM')!,
      a.plans.find((p) => p.kind === 'CALIBRATION')!,
    ];

    const sched = ok<{ planId: string; dueOn: string; overdue: boolean; openTicketId: string | null }[]>(
      await get(`/assets/ppm/due?from=${addDays(today, -30)}&to=${addDays(today, 200)}`, biomed),
    );
    const mine = sched.filter((r) => r.planId === ppm.id).map((r) => r.dueOn);
    // the visit due now, then every 3 months on the calendar
    expect(mine.slice(0, 3)).toEqual([due, addMonths(due, 3), addMonths(due, 6)]);
    expect(sched.find((r) => r.planId === ppm.id)!.overdue).toBe(true);

    const first = ok<{ created: number; tickets: Ticket[] }>(
      await post('/assets/ppm/generate', { to: today }, biomed),
      201,
    );
    const job = first.tickets.find((t) => t.planId === ppm.id)!;
    expect(job).toMatchObject({ type: 'PPM', priority: 'P1', status: 'OPEN', dueOn: due, tookDown: false });
    expect(first.tickets.find((t) => t.planId === cal.id)).toBeUndefined(); // due after `to`
    const again = ok<{ tickets: Ticket[] }>(
      await post('/assets/ppm/generate', { to: addDays(today, 7) }, biomed),
      201,
    );
    expect(again.tickets.find((t) => t.planId === ppm.id)).toBeUndefined(); // already has an open job
    const calJob = again.tickets.find((t) => t.planId === cal.id)!;
    expect(calJob.type).toBe('CALIBRATION');

    // done today (late): the next visit stays on the calendar from the due date, not from today
    ok(
      await post(
        `/assets/tickets/${job.id}/resolve`,
        { resolution: 'PPM done', checklist: [{ line: 'Leak test', ok: true }] },
        biomed,
      ),
    );
    const after = ok<Asset>(await get(`/assets/${a.id}`, biomed));
    const p = after.plans.find((x) => x.id === ppm.id)!;
    expect(p.lastDoneOn).toBe(today);
    expect(p.nextDue).toBe(addMonths(due, 3));
    expect(p.overdue).toBe(false);

    // a calibration is closed only with its certificate
    fails(
      await post(`/assets/tickets/${calJob.id}/resolve`, { resolution: 'Calibrated' }, biomed),
      422,
      'VALIDATION_FAILED',
    );
    const done = ok<Ticket>(
      await post(
        `/assets/tickets/${calJob.id}/resolve`,
        { resolution: 'Calibrated', certificateNo: 'NABL-CC-2231' },
        biomed,
      ),
    );
    expect(done.certificateNo).toBe('NABL-CC-2231');

    // the late PPM counts against compliance for the period it was due in
    const rep = ok<Uptime>(
      await get(`/assets/reports/uptime?from=${addDays(today, -15)}&to=${addDays(today, 7)}`, mgmt),
    );
    expect(rep.summary.ppmCompliancePct).not.toBeNull();
    expect(rep.summary.ppmCompliancePct!).toBeLessThan(100);
  });
});

describe('condemnation', () => {
  it('one person proposes, someone else with assets.condemn approves; plans stop, open jobs cancelled; then disposal', async () => {
    const a = await newAsset({ plans: [{ kind: 'PPM', months: 6, nextDue: addDays(today, -1) }] });
    const gen = ok<{ tickets: Ticket[] }>(await post('/assets/ppm/generate', { to: today }, biomed), 201);
    const job = gen.tickets.find((t) => t.planId === a.plans[0]!.id)!;
    fails(await post(`/assets/${a.id}/dispose`, { disposalRef: 'E-waste 12' }, mgmt), 409, 'NOT_CONDEMNED');
    fails(await post(`/assets/${a.id}/condemn/approve`, {}, mgmt), 409, 'NOT_PROPOSED');
    ok(
      await post(
        `/assets/${a.id}/condemn`,
        { reason: 'Beyond economical repair; spares discontinued' },
        cast.admin,
      ),
    );
    fails(await post(`/assets/${a.id}/condemn/approve`, {}, cast.admin), 403, 'MAKER_CHECKER');
    fails(await post(`/assets/${a.id}/condemn/approve`, {}, biomed), 403, 'PERMISSION_DENIED');
    const condemned = ok<Asset>(await post(`/assets/${a.id}/condemn/approve`, {}, mgmt));
    expect(condemned.status).toBe('CONDEMNED');
    expect(condemned.plans.every((p) => !p.isActive)).toBe(true);
    expect(condemned.openTickets).toEqual([]);
    expect((await prisma.assetsTicket.findUniqueOrThrow({ where: { id: job.id } })).status).toBe('CANCELLED');
    fails(
      await post(`/assets/${a.id}/tickets`, { symptom: 'Still broken' }, cast.nurse),
      409,
      'ASSET_RETIRED',
    );
    expect(
      ok<Asset>(await post(`/assets/${a.id}/dispose`, { disposalRef: 'E-waste manifest 2026/118' }, mgmt))
        .status,
    ).toBe('DISPOSED');
  });
});
