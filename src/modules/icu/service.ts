// ICU (A21, spec M09 ICU part: W7, W8, F11, F12).
//
// How a stay moves:
//   a patient lies in a bed of an ICU-type ward (ICU / NICU / HDU, from IPD) ─> the ICU starts the stay (weight, code
//     status, diagnosis, APACHE II typed in) ─> hourly flowsheet values (typed in now; monitors / ventilators later
//     through hms-gateway as source DEVICE, which are never edited, only marked as artefact), devices in / out
//     (device days), infusions with the dose in mcg/kg/min, SOFA from labs + flowsheet + pressors + urine, daily
//     goals and VAP / CLABSI / CAUTI bundles on rounds (BR-16), family updates written by the doctor (BR-18)
//   ─> transfer out: step-down / transfer only with every criterion met and an SBAR handover (BR-17, 422
//     TRANSFER_CRITERIA); the step-down asks IPD for the ward transfer. Devices and drips still in are closed then.
//
// Alarms: a typed-in value outside the limits (setting icu.alarmLimits) raises an alarm and texts the ICU nurses
// (CRISIS: the code team too). Not acknowledged after 60 s it goes to the in-charge, after 3 min to the resident
// (BR-15). There is no timer in memory (serverless-safe): overdue alarms move up whenever the board or the alarm list
// is read, or when a scheduler calls POST /icu/alarms/escalate.
import type { z } from 'zod';
import { Prisma, type IcuAlarm, type IcuBundle } from '../../generated/prisma/client.js';
import { audit } from '../../lib/audit.js';
import { AppError, conflict, notFound, unprocessable, type FieldError } from '../../lib/errors.js';
import { send as notify } from '../../lib/notify.js';
import { prisma, type Tx } from '../../lib/prisma.js';
import { dateIST, dbDateToString, stringToDbDate } from '../../lib/time.js';
import { admissionBriefs, bedBoard, currentLocation, requestTransfer } from '../ipd/service.js';
import { cumulative } from '../lab/result-service.js';
import { ioChart } from '../nursing/service.js';
import { currentPatientBriefs, patientsForLab } from '../patient/service.js';
import { getAppSetting } from '../settings/service.js';
import { userNames } from '../users/service.js';
import {
  BUNDLE_DEVICE,
  bundleResult,
  checkLimits,
  deviceDays,
  doseMcgKgMin,
  escalationLevel,
  gcsTotal,
  icuDay,
  istDay,
  mapFrom,
  PARAMS,
  paramOf,
  pressorOf,
  sofa,
  unmetCriteria,
  valueProblem,
  type Pressor,
} from './rules.js';
import type * as S from './schemas.js';

export type Meta = { actorId: string; ip?: string | null; requestId?: string | null };
type In<T extends z.ZodType> = z.output<T>;

const ICU_WARD_TYPES = new Set(['ICU', 'NICU', 'HDU']);
const BUNDLES: IcuBundle[] = ['VAP', 'CLABSI', 'CAUTI'];
const HOUR = 3_600_000;
const IST_OFFSET = 330 * 60_000;
const TX = { maxWait: 10_000, timeout: 30_000 } as const;

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const dec = (d: Prisma.Decimal | null | undefined) => (d === null || d === undefined ? null : Number(d));
const isUnique = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
const person = (names: Map<string, string>, id: string | null | undefined) =>
  id ? { id, name: names.get(id) ?? 'Unknown' } : null;
/** Start of the IST hour an instant falls in (IST hours start at :30 UTC). */
const hourStart = (ms: number) => ms - ((ms + IST_OFFSET) % HOUR);

const stayNotFound = () => notFound('ICU_STAY_NOT_FOUND', 'ICU stay not found.');
const stayClosed = () => conflict('STAY_CLOSED', 'This ICU stay is closed.');
const invalid = (detail: string, errors?: FieldError[]) => unprocessable('VALIDATION_FAILED', detail, errors);

type StayRow = Prisma.IcuStayGetPayload<object>;

async function lockStay(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT id FROM icu_stays WHERE id = ${id}::uuid FOR UPDATE`;
  const s = await tx.icuStay.findUnique({ where: { id } });
  if (!s) throw stayNotFound();
  return s;
}
async function openStay(tx: Tx, id: string) {
  const s = await lockStay(tx, id);
  if (s.closedAt) throw stayClosed();
  return s;
}

/** An event time: default now, never in the future (5 min grace for clocks), never before the stay began. */
function eventTime(at: Date | undefined, stay: StayRow, path: string, now = new Date()) {
  const t = at ?? now;
  if (t.getTime() > now.getTime() + 5 * 60_000) throw invalid('That time is in the future.', [{ path, message: 'Future time' }]);
  if (t < stay.admittedAt) {
    throw invalid('That time is before the ICU stay began.', [{ path, message: 'Before the ICU admission' }]);
  }
  return t;
}

// ================================================================================================================
// Summaries (board, list) and the full stay
// ================================================================================================================
type DeviceRow = Prisma.IcuDeviceGetPayload<object>;
type InfusionRow = Prisma.IcuInfusionGetPayload<{ include: { rates: true } }>;

async function patientsOf(stays: readonly StayRow[]) {
  const [patients, admissions] = await Promise.all([
    currentPatientBriefs(stays.map((s) => s.patientId)),
    admissionBriefs(stays.map((s) => s.admissionId)),
  ]);
  return { patients, admissions };
}

function infusionView(r: InfusionRow, weightKg: number | null) {
  const rates = [...r.rates].sort((a, b) => a.at.getTime() - b.at.getTime());
  const conc = Number(r.concentrationMcgPerMl);
  const last = rates.at(-1);
  const rate = last ? Number(last.rateMlH) : 0;
  return {
    id: r.id,
    drug: r.drug,
    pressor: pressorOf(r.drug),
    concentrationMcgPerMl: conc,
    startedAt: r.startedAt.toISOString(),
    stoppedAt: iso(r.stoppedAt),
    rateMlH: rate,
    doseMcgKgMin: doseMcgKgMin(rate, conc, weightKg),
    rates: rates.map((x) => ({
      at: x.at.toISOString(),
      rateMlH: Number(x.rateMlH),
      doseMcgKgMin: doseMcgKgMin(Number(x.rateMlH), conc, weightKg),
    })),
  };
}

const deviceView = (d: DeviceRow, now = new Date()) => ({
  id: d.id,
  kind: d.kind,
  site: d.site,
  insertedAt: d.insertedAt.toISOString(),
  removedAt: iso(d.removedAt),
  days: deviceDays(d.insertedAt, d.removedAt, '0000-01-01', '9999-12-31', now).length,
});

async function summaries(stays: readonly StayRow[], now = new Date()) {
  if (!stays.length) return [];
  const ids = stays.map((s) => s.id);
  const today = dateIST(now);
  const [{ patients, admissions }, devices, infusions, scores, alarms, bundles, goals] = await Promise.all([
    patientsOf(stays),
    prisma.icuDevice.findMany({ where: { stayId: { in: ids }, removedAt: null } }),
    prisma.icuInfusion.findMany({
      where: { stayId: { in: ids }, stoppedAt: null },
      include: { rates: { orderBy: { at: 'desc' }, take: 1 } },
    }),
    prisma.icuScore.findMany({
      where: { stayId: { in: ids }, kind: 'SOFA', at: { gte: new Date(now.getTime() - 7 * 24 * HOUR) } },
      orderBy: { at: 'asc' },
    }),
    prisma.icuAlarm.findMany({ where: { stayId: { in: ids }, ackedAt: null } }),
    prisma.icuBundleCheck.findMany({ where: { stayId: { in: ids }, date: stringToDbDate(today) } }),
    prisma.icuDailyGoals.findMany({ where: { stayId: { in: ids }, date: stringToDbDate(today) } }),
  ]);
  return stays.map((s) => {
    const a = admissions.get(s.admissionId);
    const p = patients.get(s.patientId);
    const kinds = [...new Set(devices.filter((d) => d.stayId === s.id).map((d) => d.kind))];
    const pressors = infusions.some(
      (i) => i.stayId === s.id && pressorOf(i.drug) && Number(i.rates[0]?.rateMlH ?? 0) > 0,
    );
    const trend = scores.filter((x) => x.stayId === s.id).map((x) => ({ at: x.at.toISOString(), total: x.total }));
    const open = alarms.filter((x) => x.stayId === s.id);
    const due = s.closedAt
      ? 0
      : BUNDLES.filter(
          (b) => kinds.includes(BUNDLE_DEVICE[b]) && !bundles.some((x) => x.stayId === s.id && x.bundle === b),
        ).length;
    return {
      id: s.id,
      admissionId: s.admissionId,
      ipNo: a?.ipNo ?? '',
      patient: p ? { id: p.id, uhid: p.uhid, fullName: p.fullName, gender: p.gender, ageYears: p.ageYears } : null,
      ward: a?.ward ?? null,
      bed: s.bedId ? { id: s.bedId, code: a?.bedCode ?? '' } : null,
      admittedAt: s.admittedAt.toISOString(),
      day: icuDay(s.admittedAt, s.closedAt ?? now),
      codeStatus: s.codeStatus,
      phase: s.phase,
      diagnosis: s.diagnosis,
      closedAt: iso(s.closedAt),
      outcome: s.outcome,
      support: { ventilated: kinds.includes('VENTILATOR'), pressors, devices: kinds },
      sofa: trend.length ? trend.at(-1)! : null,
      sofaTrend: trend,
      openAlarms: open.length,
      topAlarm: open.some((x) => x.priority === 'CRISIS') ? ('CRISIS' as const) : open.length ? ('WARNING' as const) : null,
      bundlesDue: due,
      goalsDone: goals.some((g) => g.stayId === s.id),
    };
  });
}

async function alarmViews(rows: readonly IcuAlarm[]) {
  if (!rows.length) return [];
  const stays = await prisma.icuStay.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.stayId))] } } });
  const [{ patients, admissions }, names] = await Promise.all([
    patientsOf(stays),
    userNames(rows.flatMap((r) => (r.ackedById ? [r.ackedById] : []))),
  ]);
  const stayById = new Map(stays.map((s) => [s.id, s]));
  return rows.map((r) => {
    const s = stayById.get(r.stayId);
    const p = s ? patients.get(s.patientId) : undefined;
    return {
      id: r.id,
      stayId: r.stayId,
      patient: p ? { id: p.id, fullName: p.fullName } : null,
      bedCode: s ? (admissions.get(s.admissionId)?.bedCode ?? null) : null,
      param: r.param,
      value: Number(r.value),
      limit: Number(r.limitValue),
      direction: r.direction as 'LOW' | 'HIGH',
      priority: r.priority,
      raisedAt: r.raisedAt.toISOString(),
      level: r.level,
      ackedAt: iso(r.ackedAt),
      ackedBy: person(names, r.ackedById),
      ackNote: r.ackNote,
    };
  });
}

export async function getStay(id: string) {
  const s = await prisma.icuStay.findUnique({ where: { id } });
  if (!s) throw stayNotFound();
  const now = new Date();
  const today = dateIST(now);
  const [[summary], devices, infusions, scores, alarms, goals, bundles, family, bundleItems, goalItems, criteria] =
    await Promise.all([
      summaries([s], now),
      prisma.icuDevice.findMany({ where: { stayId: id }, orderBy: { insertedAt: 'asc' } }),
      prisma.icuInfusion.findMany({ where: { stayId: id }, include: { rates: true }, orderBy: { startedAt: 'asc' } }),
      prisma.icuScore.findMany({ where: { stayId: id }, orderBy: { at: 'desc' }, take: 30 }),
      prisma.icuAlarm.findMany({ where: { stayId: id }, orderBy: { raisedAt: 'desc' }, take: 50 }),
      prisma.icuDailyGoals.findUnique({ where: { stayId_date: { stayId: id, date: stringToDbDate(today) } } }),
      prisma.icuBundleCheck.findMany({ where: { stayId: id, date: stringToDbDate(today) } }),
      prisma.icuFamilyUpdate.findMany({ where: { stayId: id }, orderBy: { at: 'desc' }, take: 50 }),
      getAppSetting('icu.bundleItems'),
      getAppSetting('icu.goalItems'),
      getAppSetting('icu.transferCriteria'),
    ]);
  const names = await userNames([
    s.admittedById,
    ...(s.closedById ? [s.closedById] : []),
    ...scores.map((x) => x.byId),
    ...(goals ? [goals.byId] : []),
    ...family.map((f) => f.byId),
  ]);
  const weight = dec(s.weightKg);
  const openKinds = devices.filter((d) => !d.removedAt).map((d) => d.kind);
  return {
    ...summary!,
    admittedBy: person(names, s.admittedById)!,
    weightKg: weight,
    apache2: s.apache2,
    closedBy: person(names, s.closedById),
    transferOut: (s.transferOut as Record<string, unknown> | null) ?? null,
    devices: devices.map((d) => deviceView(d, now)),
    infusions: infusions.map((i) => infusionView(i, weight)),
    scores: scores.map((x) => ({
      id: x.id,
      kind: x.kind,
      at: x.at.toISOString(),
      total: x.total,
      parts: x.parts as Record<string, number | null>,
      missing: x.missing,
      by: person(names, x.byId)!,
    })),
    alarms: await alarmViews(alarms),
    today: {
      date: today,
      goals: goals
        ? {
            id: goals.id,
            date: dbDateToString(goals.date),
            goals: goals.goals as Record<string, boolean>,
            targets: goals.targets,
            by: person(names, goals.byId)!,
            at: goals.at.toISOString(),
          }
        : null,
      bundles: BUNDLES.map((b) => {
        const done = bundles.find((x) => x.bundle === b);
        return {
          bundle: b,
          due: !s.closedAt && openKinds.includes(BUNDLE_DEVICE[b]),
          done: !!done,
          compliant: done ? done.compliant : null,
        };
      }),
    },
    bundleItems,
    goalItems,
    transferCriteria: criteria,
    familyUpdates: family.map((f) => ({
      id: f.id,
      text: f.text,
      sentTo: f.sentTo,
      by: person(names, f.byId)!,
      at: f.at.toISOString(),
    })),
    version: s.version,
  };
}

// ================================================================================================================
// Board, list, start, update
// ================================================================================================================
export async function board(q: In<typeof S.BoardQuery>) {
  await escalateDue();
  const ipd = await bedBoard({ ...(q.wardId ? { wardId: q.wardId } : {}) });
  const beds = ipd.beds.filter((b) => ICU_WARD_TYPES.has(b.ward.type));
  const admissionIds = beds.flatMap((b) => (b.occupant ? [b.occupant.admissionId] : []));
  const stays = admissionIds.length
    ? await prisma.icuStay.findMany({ where: { admissionId: { in: admissionIds }, closedAt: null } })
    : [];
  const views = new Map((await summaries(stays)).map((v) => [v.admissionId, v]));
  const wards = new Map<string, { ward: { id: string; code: string; name: string; type: string }; beds: unknown[] }>();
  type Tile = {
    bed: { id: string; code: string; status: string };
    stay: Awaited<ReturnType<typeof summaries>>[number] | null;
    notStarted: { admissionId: string; ipNo: string; patient: { id: string; fullName: string } } | null;
  };
  const tiles = new Map<string, Tile[]>();
  for (const b of beds) {
    const w = { id: b.ward.id, code: b.ward.code, name: b.ward.name, type: b.ward.type };
    if (!wards.has(w.id)) wards.set(w.id, { ward: w, beds: [] });
    const stay = b.occupant ? (views.get(b.occupant.admissionId) ?? null) : null;
    const tile: Tile = {
      bed: { id: b.id, code: b.code, status: b.status },
      stay: stay ? { ...stay, bed: { id: b.id, code: b.code } } : null,
      notStarted:
        b.occupant && !stay
          ? {
              admissionId: b.occupant.admissionId,
              ipNo: b.occupant.ipNo,
              patient: { id: b.occupant.patient.id, fullName: b.occupant.patient.fullName },
            }
          : null,
    };
    tiles.set(w.id, [...(tiles.get(w.id) ?? []), tile]);
  }
  // a tile with an alarm goes to the top (CRISIS first), then the bed order
  const rank = (t: Tile) => (t.stay?.topAlarm === 'CRISIS' ? 0 : t.stay?.topAlarm === 'WARNING' ? 1 : 2);
  const out = [...wards.values()].map((w) => ({
    ward: w.ward,
    beds: (tiles.get(w.ward.id) ?? []).map((t, i) => ({ t, i })).sort((x, y) => rank(x.t) - rank(y.t) || x.i - y.i).map((x) => x.t),
  }));
  const stayViews = [...views.values()];
  const openAlarms = stays.length
    ? await prisma.icuAlarm.findMany({
        where: { stayId: { in: stays.map((s) => s.id) }, ackedAt: null },
        orderBy: { raisedAt: 'asc' },
      })
    : [];
  openAlarms.sort((a, b) => (a.priority === b.priority ? 0 : a.priority === 'CRISIS' ? -1 : 1));
  return {
    summary: {
      beds: beds.length,
      occupied: beds.filter((b) => !!b.occupant).length,
      ventilated: stayViews.filter((v) => v.support.ventilated).length,
      onPressors: stayViews.filter((v) => v.support.pressors).length,
      openAlarms: openAlarms.length,
      bundlesDue: stayViews.reduce((sum, v) => sum + v.bundlesDue, 0),
    },
    wards: out,
    alarms: await alarmViews(openAlarms),
  };
}

export async function listStays(q: In<typeof S.StayListQuery>) {
  const rows = await prisma.icuStay.findMany({
    where: {
      ...(q.status === 'OPEN' ? { closedAt: null } : q.status === 'CLOSED' ? { closedAt: { not: null } } : {}),
      ...(q.wardId ? { wardId: q.wardId } : {}),
      ...(q.patientId ? { patientId: q.patientId } : {}),
    },
    orderBy: { admittedAt: 'desc' },
    take: q.limit,
  });
  return summaries(rows);
}

export async function startStay(input: In<typeof S.StartStay>, meta: Meta) {
  const brief = (await admissionBriefs([input.admissionId])).get(input.admissionId);
  if (!brief) throw notFound('ADMISSION_NOT_FOUND', 'Admission not found.');
  const where = await currentLocation(brief.patientId);
  if (!where || where.admissionId !== input.admissionId) {
    throw conflict('ADMISSION_NOT_ACTIVE', 'The admission is not active.');
  }
  if (!where.ward || !where.bed || !ICU_WARD_TYPES.has(where.ward.type)) {
    throw conflict('NOT_IN_ICU_BED', 'The patient is not in an ICU bed: transfer them to the ICU first.');
  }
  let id: string;
  try {
    id = await prisma.$transaction(async (tx) => {
      const s = await tx.icuStay.create({
        data: {
          admissionId: input.admissionId,
          patientId: brief.patientId,
          wardId: where.ward!.id,
          bedId: where.bed!.id,
          admittedById: meta.actorId,
          weightKg: input.weightKg ?? null,
          codeStatus: input.codeStatus,
          diagnosis: input.diagnosis,
          apache2: input.apache2 ?? null,
        },
      });
      await audit(tx, { ...meta, action: 'create', entity: 'icu_stay', entityId: s.id, after: s });
      return s.id;
    }, TX);
  } catch (err) {
    if (isUnique(err)) throw conflict('STAY_EXISTS', 'This admission already has an open ICU stay.');
    throw err;
  }
  return getStay(id);
}

export async function updateStay(id: string, input: In<typeof S.UpdateStay>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const s = await openStay(tx, id);
    if (s.version !== input.version) {
      throw conflict('VERSION_CONFLICT', 'Someone changed this stay meanwhile: reload and try again.');
    }
    const after = await tx.icuStay.update({
      where: { id },
      data: { ...input, version: { increment: 1 } },
    });
    await audit(tx, { ...meta, action: 'update', entity: 'icu_stay', entityId: id, before: s, after });
  }, TX);
  return getStay(id);
}

// ================================================================================================================
// Flowsheet
// ================================================================================================================
type EntryRow = Prisma.IcuFlowEntryGetPayload<object>;
const entryValue = (e: EntryRow): number | string => (e.valueNum !== null ? Number(e.valueNum) : (e.valueText ?? ''));

async function entryViews(rows: readonly EntryRow[]) {
  const names = await userNames(
    rows.flatMap((r) => [r.enteredById, r.verifiedById].filter((x): x is string => !!x)),
  );
  return rows.map((e) => ({
    id: e.id,
    at: e.at.toISOString(),
    param: e.param,
    value: entryValue(e),
    source: e.source,
    enteredBy: person(names, e.enteredById),
    verifiedBy: person(names, e.verifiedById),
    verifiedAt: iso(e.verifiedAt),
    artefact: e.artefact,
    artefactReason: e.artefactReason,
  }));
}

export async function flowsheet(id: string, q: In<typeof S.FlowsheetQuery>) {
  const s = await prisma.icuStay.findUnique({ where: { id } });
  if (!s) throw stayNotFound();
  const to = q.to ?? s.closedAt ?? new Date();
  const from = q.from ?? new Date(to.getTime() - 24 * HOUR);
  if (from >= to) throw invalid('`from` must be before `to`.', [{ path: 'query.from', message: 'After `to`' }]);
  if (to.getTime() - from.getTime() > 7 * 24 * HOUR) {
    throw invalid('Show at most 7 days at a time.', [{ path: 'query.from', message: 'More than 7 days' }]);
  }
  const [rows, infusions, io] = await Promise.all([
    prisma.icuFlowEntry.findMany({ where: { stayId: id, at: { gte: from, lte: to } }, orderBy: { at: 'asc' } }),
    prisma.icuInfusion.findMany({
      where: { stayId: id, startedAt: { lte: to }, OR: [{ stoppedAt: null }, { stoppedAt: { gte: from } }] },
      include: { rates: true },
      orderBy: { startedAt: 'asc' },
    }),
    ioChart(s.admissionId).catch(() => ({ items: [] as { direction: string; kind: string; volumeMl: number; at: string | null }[] })),
  ]);
  const hours: string[] = [];
  for (let h = hourStart(from.getTime()); h <= to.getTime(); h += HOUR) hours.push(new Date(h).toISOString());
  const grid: Record<string, Record<string, number | string>> = {};
  for (const e of rows) {
    if (e.artefact) continue;
    const h = new Date(hourStart(e.at.getTime())).toISOString();
    (grid[e.param] ??= {})[h] = entryValue(e); // rows are oldest first: the last value of the hour wins
  }
  const gcs: Record<string, string> = {};
  for (const h of hours) {
    const e = grid.GCS_E?.[h];
    const v = grid.GCS_V?.[h];
    const m = grid.GCS_M?.[h];
    if (typeof e !== 'number' || typeof m !== 'number' || v === undefined) continue;
    const verbal = v === 'T' ? 'T' : Number(v);
    const total = gcsTotal(e, verbal, m);
    gcs[h] = total === null ? `${e + m}T` : String(total);
  }
  const ioRows = io.items.filter((r) => r.at && new Date(r.at) >= from && new Date(r.at) <= to);
  const byHour: Record<string, { in: number; out: number }> = {};
  let intakeMl = 0;
  let outputMl = 0;
  let urineMl = 0;
  for (const r of ioRows) {
    const h = new Date(hourStart(new Date(r.at!).getTime())).toISOString();
    const slot = (byHour[h] ??= { in: 0, out: 0 });
    if (r.direction === 'INTAKE') {
      intakeMl += r.volumeMl;
      slot.in += r.volumeMl;
    } else {
      outputMl += r.volumeMl;
      slot.out += r.volumeMl;
      if (r.kind === 'URINE') urineMl += r.volumeMl;
    }
  }
  return {
    stayId: id,
    from: from.toISOString(),
    to: to.toISOString(),
    hours,
    params: PARAMS.map((p) => ({ ...p })),
    grid,
    gcs,
    entries: await entryViews(rows),
    io: { intakeMl, outputMl, balanceMl: intakeMl - outputMl, urineMl, byHour },
    infusions: infusions.map((i) => infusionView(i, dec(s.weightKg))),
  };
}

/** Saves the values and raises alarms for the ones outside the limits (inside the caller's transaction). */
async function raiseAlarms(tx: Tx, stay: StayRow, entries: readonly EntryRow[], now: Date) {
  const limits = await getAppSetting('icu.alarmLimits');
  const raised: IcuAlarm[] = [];
  for (const e of entries) {
    if (e.valueNum === null || e.artefact) continue;
    const hit = checkLimits(e.param, Number(e.valueNum), limits);
    if (!hit) continue;
    // one open alarm per parameter and priority: a repeat while unacknowledged does not ring again
    const open = await tx.icuAlarm.findFirst({
      where: { stayId: stay.id, param: e.param, priority: hit.priority, ackedAt: null },
    });
    if (open) continue;
    raised.push(
      await tx.icuAlarm.create({
        data: {
          stayId: stay.id,
          entryId: e.id,
          param: e.param,
          value: e.valueNum,
          limitValue: hit.limit,
          direction: hit.direction,
          priority: hit.priority,
          raisedAt: now,
        },
      }),
    );
  }
  if (!raised.length) return raised;
  const [nurses, crisis] = await Promise.all([getAppSetting('icu.nurseMobiles'), getAppSetting('icu.crisisMobiles')]);
  const bedCode = (await admissionBriefs([stay.admissionId])).get(stay.admissionId)?.bedCode ?? '';
  for (const a of raised) {
    const to = new Set([...nurses, ...(a.priority === 'CRISIS' ? crisis : [])]);
    for (const mobile of to) {
      await notify(
        {
          channel: 'sms',
          to: mobile,
          template: 'icu.alarm',
          data: { bed: bedCode, param: a.param, value: Number(a.value), priority: a.priority },
        },
        tx,
      );
    }
  }
  return raised;
}

export async function recordValues(id: string, input: In<typeof S.RecordValues>, meta: Meta) {
  const now = new Date();
  const { entries, alarms } = await prisma.$transaction(async (tx) => {
    const s = await openStay(tx, id);
    const at = eventTime(input.at, s, 'body.at', now);
    const problems: FieldError[] = [];
    input.values.forEach((v, i) => {
      const p = valueProblem(v.param, v.value);
      if (p) problems.push({ path: `body.values.${i}.value`, message: p });
    });
    const params = input.values.map((v) => v.param);
    if (new Set(params).size !== params.length) {
      problems.push({ path: 'body.values', message: 'A parameter appears twice' });
    }
    if (problems.length) throw invalid('Some values are not valid.', problems);
    const values = [...input.values];
    const sbp = values.find((v) => v.param === 'SBP')?.value;
    const dbp = values.find((v) => v.param === 'DBP')?.value;
    if (typeof sbp === 'number' && typeof dbp === 'number' && !params.includes('MAP')) {
      values.push({ param: 'MAP', value: mapFrom(sbp, dbp) });
    }
    const created: EntryRow[] = [];
    for (const v of values) {
      const def = paramOf(v.param)!;
      const isNum = def.kind === 'number' && typeof v.value === 'number';
      created.push(
        await tx.icuFlowEntry.create({
          data: {
            stayId: id,
            at,
            param: v.param,
            valueNum: isNum ? v.value : null,
            valueText: isNum ? null : String(v.value),
            source: 'MANUAL',
            enteredById: meta.actorId,
          },
        }),
      );
    }
    const raised = await raiseAlarms(tx, s, created, now);
    await audit(tx, {
      ...meta,
      action: 'flowsheet_values',
      entity: 'icu_stay',
      entityId: id,
      after: { at, values, alarms: raised.map((a) => a.id) },
    });
    return { entries: created, alarms: raised };
  }, TX);
  return { entries: await entryViews(entries), alarms: await alarmViews(alarms) };
}

async function entryForChange(tx: Tx, entryId: string) {
  const e = await tx.icuFlowEntry.findUnique({ where: { id: entryId } });
  if (!e) throw notFound('ICU_VALUE_NOT_FOUND', 'Flowsheet value not found.');
  await openStay(tx, e.stayId);
  return e;
}

export async function editValue(entryId: string, input: In<typeof S.EditValue>, meta: Meta) {
  const row = await prisma.$transaction(async (tx) => {
    const e = await entryForChange(tx, entryId);
    if (e.source === 'DEVICE') {
      throw new AppError(423, 'DEVICE_VALUE_READONLY', 'Device values are not edited: mark it as an artefact.');
    }
    if (e.artefact) throw conflict('VALUE_ARTEFACT', 'This value is marked as an artefact.');
    const p = valueProblem(e.param, input.value);
    if (p) throw invalid(p, [{ path: 'body.value', message: p }]);
    const isNum = paramOf(e.param)!.kind === 'number' && typeof input.value === 'number';
    const after = await tx.icuFlowEntry.update({
      where: { id: entryId },
      data: {
        valueNum: isNum ? input.value : null,
        valueText: isNum ? null : String(input.value),
        verifiedById: null,
        verifiedAt: null,
      },
    });
    await audit(tx, { ...meta, action: 'update', entity: 'icu_flow_entry', entityId: entryId, before: e, after });
    return after;
  }, TX);
  return { entries: await entryViews([row]), alarms: [] };
}

export async function verifyValue(entryId: string, meta: Meta) {
  const row = await prisma.$transaction(async (tx) => {
    const e = await entryForChange(tx, entryId);
    if (e.verifiedAt) return e;
    const after = await tx.icuFlowEntry.update({
      where: { id: entryId },
      data: { verifiedById: meta.actorId, verifiedAt: new Date() },
    });
    await audit(tx, { ...meta, action: 'verify', entity: 'icu_flow_entry', entityId: entryId, after });
    return after;
  }, TX);
  return { entries: await entryViews([row]), alarms: [] };
}

export async function markArtefact(entryId: string, input: In<typeof S.ArtefactInput>, meta: Meta) {
  const row = await prisma.$transaction(async (tx) => {
    const e = await entryForChange(tx, entryId);
    const after = await tx.icuFlowEntry.update({
      where: { id: entryId },
      data: { artefact: true, artefactReason: input.reason, artefactById: meta.actorId },
    });
    // an alarm raised by a false reading is closed with it
    await tx.icuAlarm.updateMany({
      where: { entryId, ackedAt: null },
      data: { ackedAt: new Date(), ackedById: meta.actorId, ackNote: `Artefact: ${input.reason}` },
    });
    await audit(tx, { ...meta, action: 'artefact', entity: 'icu_flow_entry', entityId: entryId, before: e, after });
    return after;
  }, TX);
  return { entries: await entryViews([row]), alarms: [] };
}

// ================================================================================================================
// Devices and infusions
// ================================================================================================================
const ONE_AT_A_TIME = new Set(['VENTILATOR', 'FOLEY']);

export async function addDevice(id: string, input: In<typeof S.AddDevice>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const s = await openStay(tx, id);
    const at = eventTime(input.insertedAt, s, 'body.insertedAt');
    if (ONE_AT_A_TIME.has(input.kind)) {
      const open = await tx.icuDevice.findFirst({ where: { stayId: id, kind: input.kind, removedAt: null } });
      if (open) throw conflict('DEVICE_IN', `A ${input.kind.toLowerCase()} is already in: remove it first.`);
    }
    const d = await tx.icuDevice.create({
      data: { stayId: id, kind: input.kind, site: input.site, insertedAt: at, insertedById: meta.actorId },
    });
    await audit(tx, { ...meta, action: 'device_in', entity: 'icu_stay', entityId: id, after: d });
  }, TX);
  return getStay(id);
}

export async function removeDevice(deviceId: string, input: In<typeof S.RemoveDevice>, meta: Meta) {
  const stayId = await prisma.$transaction(async (tx) => {
    const d = await tx.icuDevice.findUnique({ where: { id: deviceId } });
    if (!d) throw notFound('ICU_DEVICE_NOT_FOUND', 'Device not found.');
    const s = await openStay(tx, d.stayId);
    if (d.removedAt) throw conflict('DEVICE_REMOVED', 'This device is already out.');
    const at = eventTime(input.removedAt, s, 'body.removedAt');
    if (at < d.insertedAt) {
      throw invalid('Removed before it was put in.', [{ path: 'body.removedAt', message: 'Before the insertion' }]);
    }
    const after = await tx.icuDevice.update({ where: { id: deviceId }, data: { removedAt: at, removedById: meta.actorId } });
    await audit(tx, { ...meta, action: 'device_out', entity: 'icu_stay', entityId: s.id, after });
    return s.id;
  }, TX);
  return getStay(stayId);
}

export async function startInfusion(id: string, input: In<typeof S.StartInfusion>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const s = await openStay(tx, id);
    const at = eventTime(input.startedAt, s, 'body.startedAt');
    const inf = await tx.icuInfusion.create({
      data: {
        stayId: id,
        drug: input.drug,
        concentrationMcgPerMl: input.concentrationMcgPerMl,
        startedAt: at,
        byId: meta.actorId,
        rates: { create: { at, rateMlH: input.rateMlH, byId: meta.actorId } },
      },
    });
    await audit(tx, { ...meta, action: 'infusion_start', entity: 'icu_stay', entityId: id, after: { ...inf, rateMlH: input.rateMlH } });
  }, TX);
  return getStay(id);
}

async function runningInfusion(tx: Tx, infusionId: string) {
  const inf = await tx.icuInfusion.findUnique({ where: { id: infusionId } });
  if (!inf) throw notFound('ICU_INFUSION_NOT_FOUND', 'Infusion not found.');
  const s = await openStay(tx, inf.stayId);
  if (inf.stoppedAt) throw conflict('INFUSION_STOPPED', 'This infusion is stopped.');
  return { inf, s };
}

export async function changeRate(infusionId: string, input: In<typeof S.InfusionRate>, meta: Meta) {
  const stayId = await prisma.$transaction(async (tx) => {
    const { inf, s } = await runningInfusion(tx, infusionId);
    const at = eventTime(input.at, s, 'body.at');
    if (at < inf.startedAt) throw invalid('Before the infusion started.', [{ path: 'body.at', message: 'Too early' }]);
    const r = await tx.icuInfusionRate.create({ data: { infusionId, at, rateMlH: input.rateMlH, byId: meta.actorId } });
    await audit(tx, { ...meta, action: 'infusion_rate', entity: 'icu_stay', entityId: s.id, after: r });
    return s.id;
  }, TX);
  return getStay(stayId);
}

export async function stopInfusion(infusionId: string, input: In<typeof S.StopInfusion>, meta: Meta) {
  const stayId = await prisma.$transaction(async (tx) => {
    const { inf, s } = await runningInfusion(tx, infusionId);
    const at = eventTime(input.at, s, 'body.at');
    if (at < inf.startedAt) throw invalid('Before the infusion started.', [{ path: 'body.at', message: 'Too early' }]);
    const after = await tx.icuInfusion.update({ where: { id: infusionId }, data: { stoppedAt: at, stoppedById: meta.actorId } });
    await audit(tx, { ...meta, action: 'infusion_stop', entity: 'icu_stay', entityId: s.id, after });
    return s.id;
  }, TX);
  return getStay(stayId);
}

// ================================================================================================================
// SOFA
// ================================================================================================================
type Point = { at: string; value: number | null };
function worst(points: readonly Point[] | undefined, from: Date, to: Date, pick: 'min' | 'max') {
  const vals = (points ?? [])
    .filter((p) => p.value !== null && new Date(p.at) >= from && new Date(p.at) <= to)
    .map((p) => p.value!);
  if (!vals.length) return null;
  return pick === 'min' ? Math.min(...vals) : Math.max(...vals);
}

/** SOFA from the worst values of the 24 h ending at `at` (labs, flowsheet, pressors, urine). */
export async function computeSofa(id: string, at?: Date) {
  const s = await prisma.icuStay.findUnique({ where: { id } });
  if (!s) throw stayNotFound();
  const to = at ?? s.closedAt ?? new Date();
  const from = new Date(to.getTime() - 24 * HOUR);
  const codes = await getAppSetting('icu.sofaLabCodes');
  const [labs, entries, devices, infusions, io] = await Promise.all([
    cumulative(s.patientId, [codes.pao2, codes.platelets, codes.bilirubin, codes.creatinine]),
    prisma.icuFlowEntry.findMany({
      where: { stayId: id, at: { gte: from, lte: to }, artefact: false, param: { in: ['FIO2', 'MAP', 'GCS_E', 'GCS_V', 'GCS_M'] } },
      orderBy: { at: 'asc' },
    }),
    prisma.icuDevice.findMany({
      where: { stayId: id, kind: 'VENTILATOR', insertedAt: { lte: to }, OR: [{ removedAt: null }, { removedAt: { gte: from } }] },
    }),
    prisma.icuInfusion.findMany({
      where: { stayId: id, startedAt: { lte: to }, OR: [{ stoppedAt: null }, { stoppedAt: { gte: from } }] },
      include: { rates: { orderBy: { at: 'asc' } } },
    }),
    ioChart(s.admissionId).catch(() => ({ items: [] as { direction: string; kind: string; volumeMl: number; at: string | null }[] })),
  ]);
  const series = (code: string) => labs.tests.find((l) => l.code === code)?.points as Point[] | undefined;
  const values = (param: string) => entries.filter((e) => e.param === param && e.valueNum !== null).map((e) => Number(e.valueNum));

  // GCS: the lowest full score of an hour (an intubated "T" hour does not count)
  const byHour = new Map<number, { e?: number; v?: number | 'T'; m?: number }>();
  for (const e of entries.filter((x) => x.param.startsWith('GCS_'))) {
    const h = hourStart(e.at.getTime());
    const slot = byHour.get(h) ?? {};
    if (e.param === 'GCS_E') slot.e = Number(e.valueNum);
    if (e.param === 'GCS_M') slot.m = Number(e.valueNum);
    if (e.param === 'GCS_V') slot.v = e.valueText === 'T' ? 'T' : Number(e.valueText ?? e.valueNum);
    byHour.set(h, slot);
  }
  const gcsAll = [...byHour.values()].map((g) => gcsTotal(g.e, g.v, g.m)).filter((x): x is number => x !== null);

  // pressors: the highest dose in the window (the rate running when it opened counts too)
  const weight = dec(s.weightKg);
  const pressors: Partial<Record<Pressor, number>> = {};
  let pressorWithoutWeight = false;
  for (const inf of infusions) {
    const kind = pressorOf(inf.drug);
    if (!kind) continue;
    const inWindow = inf.rates.filter((r) => r.at >= from && r.at <= to);
    const before = inf.rates.filter((r) => r.at < from).at(-1);
    const rates = [...(before ? [before] : []), ...inWindow].map((r) => Number(r.rateMlH)).filter((r) => r > 0);
    if (!rates.length) continue;
    if (!weight) {
      pressorWithoutWeight = true;
      continue;
    }
    const top = Math.max(...rates.map((r) => doseMcgKgMin(r, Number(inf.concentrationMcgPerMl), weight)!));
    pressors[kind] = Math.max(pressors[kind] ?? 0, top);
  }

  const old = to.getTime() - s.admittedAt.getTime() >= 24 * HOUR;
  const urine = old
    ? io.items
        .filter((r) => r.direction === 'OUTPUT' && r.kind === 'URINE' && r.at && new Date(r.at) >= from && new Date(r.at) <= to)
        .reduce((sum, r) => sum + r.volumeMl, 0)
    : null;

  const fio2s = values('FIO2');
  const maps = values('MAP');
  const inputs = {
    pao2: worst(series(codes.pao2), from, to, 'min'),
    fio2: fio2s.length ? Math.max(...fio2s) : null,
    ventilated: devices.length > 0,
    platelets: worst(series(codes.platelets), from, to, 'min'),
    bilirubin: worst(series(codes.bilirubin), from, to, 'max'),
    map: maps.length ? Math.min(...maps) : null,
    pressors,
    gcs: gcsAll.length ? Math.min(...gcsAll) : null,
    creatinine: worst(series(codes.creatinine), from, to, 'max'),
    urineMl24h: urine,
  };
  const result = sofa(inputs);
  if (pressorWithoutWeight) {
    // a pressor is running but its dose cannot be worked out: the cardiovascular part is not scored
    result.total -= result.parts.cardiovascular ?? 0;
    result.parts.cardiovascular = null;
    if (!result.missing.includes('cardiovascular')) result.missing.push('cardiovascular');
    result.complete = false;
  }
  return {
    ...result,
    inputs: { ...inputs, ...(pressorWithoutWeight ? { note: 'Pressor running but no weight: set the weight' } : {}) },
    from: from.toISOString(),
    to: to.toISOString(),
  };
}

export async function saveSofa(id: string, meta: Meta) {
  const result = await computeSofa(id);
  await prisma.$transaction(async (tx) => {
    await openStay(tx, id);
    const row = await tx.icuScore.create({
      data: {
        stayId: id,
        kind: 'SOFA',
        total: result.total,
        parts: result.parts,
        missing: result.missing,
        byId: meta.actorId,
      },
    });
    await audit(tx, { ...meta, action: 'sofa', entity: 'icu_stay', entityId: id, after: row });
  }, TX);
  return getStay(id);
}

// ================================================================================================================
// Rounds: bundles and daily goals
// ================================================================================================================
function roundsDate(date: string | undefined, stay: StayRow, path: string) {
  const d = date ?? dateIST();
  if (d > dateIST()) throw invalid('That date is in the future.', [{ path, message: 'Future date' }]);
  if (d < istDay(stay.admittedAt)) throw invalid('Before the ICU stay began.', [{ path, message: 'Too early' }]);
  return d;
}

export async function saveBundle(id: string, input: In<typeof S.SaveBundle>, meta: Meta) {
  const defs = (await getAppSetting('icu.bundleItems'))[input.bundle];
  await prisma.$transaction(async (tx) => {
    const s = await openStay(tx, id);
    const date = roundsDate(input.date, s, 'body.date');
    const { problems, compliant } = bundleResult(defs, input.items);
    if (problems.length) {
      throw invalid(
        'Answer every bundle item.',
        problems.map((p) => ({ path: `body.items.${p.key}`, message: p.message })),
      );
    }
    const row = await tx.icuBundleCheck.upsert({
      where: { stayId_date_bundle: { stayId: id, date: stringToDbDate(date), bundle: input.bundle } },
      create: {
        stayId: id,
        date: stringToDbDate(date),
        bundle: input.bundle,
        items: input.items,
        compliant,
        byId: meta.actorId,
      },
      update: { items: input.items, compliant, byId: meta.actorId, at: new Date() },
    });
    await audit(tx, { ...meta, action: 'bundle', entity: 'icu_stay', entityId: id, after: row });
  }, TX);
  return getStay(id);
}

export async function saveGoals(id: string, input: In<typeof S.SaveGoals>, meta: Meta) {
  const defs = await getAppSetting('icu.goalItems');
  await prisma.$transaction(async (tx) => {
    const s = await openStay(tx, id);
    const date = roundsDate(input.date, s, 'body.date');
    const unknown = Object.keys(input.goals).filter((k) => !defs.some((d) => d.key === k));
    if (unknown.length) {
      throw invalid('Unknown goal.', unknown.map((k) => ({ path: `body.goals.${k}`, message: 'Unknown goal' })));
    }
    const row = await tx.icuDailyGoals.upsert({
      where: { stayId_date: { stayId: id, date: stringToDbDate(date) } },
      create: { stayId: id, date: stringToDbDate(date), goals: input.goals, targets: input.targets, byId: meta.actorId },
      update: { goals: input.goals, targets: input.targets, byId: meta.actorId, at: new Date() },
    });
    await audit(tx, { ...meta, action: 'goals', entity: 'icu_stay', entityId: id, after: row });
  }, TX);
  return getStay(id);
}

// ================================================================================================================
// Alarms
// ================================================================================================================
/** Moves overdue unacknowledged alarms up (in-charge, then resident) and texts them; safe to call often. */
export async function escalateDue(now = new Date()) {
  const open = await prisma.icuAlarm.findMany({ where: { ackedAt: null, level: { lt: 2 } } });
  if (!open.length) return { escalated: 0, messages: 0 };
  const [timing, inCharge, resident] = await Promise.all([
    getAppSetting('icu.alarmEscalateSeconds'),
    getAppSetting('icu.inChargeMobiles'),
    getAppSetting('icu.residentMobiles'),
  ]);
  let escalated = 0;
  let messages = 0;
  for (const a of open) {
    const level = escalationLevel((now.getTime() - a.raisedAt.getTime()) / 1000, {
      inChargeSeconds: timing.inCharge,
      residentSeconds: timing.resident,
    });
    if (level <= a.level) continue;
    await prisma.$transaction(async (tx) => {
      // only one caller wins the move (several screens may poll at once)
      const moved = await tx.icuAlarm.updateMany({
        where: { id: a.id, ackedAt: null, level: { lt: level } },
        data: { level, escalatedAt: now },
      });
      if (!moved.count) return;
      escalated += 1;
      const to = new Set([...(level >= 1 && a.level < 1 ? inCharge : []), ...(level >= 2 ? resident : [])]);
      for (const mobile of to) {
        await notify(
          {
            channel: 'sms',
            to: mobile,
            template: 'icu.alarm.escalated',
            data: { param: a.param, value: Number(a.value), priority: a.priority, level },
          },
          tx,
        );
        messages += 1;
      }
      await audit(tx, {
        actorId: null,
        action: 'alarm_escalated',
        entity: 'icu_alarm',
        entityId: a.id,
        after: { level, at: now.toISOString() },
      });
    }, TX);
  }
  return { escalated, messages };
}

export async function listAlarms(q: In<typeof S.AlarmQuery>) {
  await escalateDue();
  const stayIds = q.stayId
    ? [q.stayId]
    : q.wardId
      ? (await prisma.icuStay.findMany({ where: { wardId: q.wardId }, select: { id: true } })).map((s) => s.id)
      : undefined;
  const rows = await prisma.icuAlarm.findMany({
    where: {
      ...(q.status === 'OPEN' ? { ackedAt: null } : {}),
      ...(stayIds ? { stayId: { in: stayIds } } : {}),
    },
    orderBy: { raisedAt: 'desc' },
    take: 200,
  });
  rows.sort((a, b) => (a.priority === b.priority ? 0 : a.priority === 'CRISIS' ? -1 : 1));
  return alarmViews(rows);
}

export async function ackAlarm(alarmId: string, input: In<typeof S.AckAlarm>, meta: Meta) {
  const row = await prisma.$transaction(async (tx) => {
    const a = await tx.icuAlarm.findUnique({ where: { id: alarmId } });
    if (!a) throw notFound('ICU_ALARM_NOT_FOUND', 'Alarm not found.');
    if (a.ackedAt) throw conflict('ALARM_ACKED', 'This alarm is already acknowledged.');
    const after = await tx.icuAlarm.update({
      where: { id: alarmId },
      data: { ackedAt: new Date(), ackedById: meta.actorId, ackNote: input.note ?? null },
    });
    await audit(tx, { ...meta, action: 'alarm_ack', entity: 'icu_alarm', entityId: alarmId, before: a, after });
    return after;
  }, TX);
  return (await alarmViews([row]))[0]!;
}

// ================================================================================================================
// Family updates, transfer out
// ================================================================================================================
const masked = (mobile: string) => `${'*'.repeat(Math.max(mobile.length - 4, 0))}${mobile.slice(-4)}`;

export async function addFamilyUpdate(id: string, input: In<typeof S.FamilyInput>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const s = await openStay(tx, id);
    const mobile = input.send ? ((await patientsForLab([s.patientId])).get(s.patientId)?.mobile ?? null) : null;
    const row = await tx.icuFamilyUpdate.create({
      data: { stayId: id, text: input.text, sentTo: mobile ? masked(mobile) : null, byId: meta.actorId },
    });
    if (mobile) {
      await notify({ channel: 'sms', to: mobile, template: 'icu.family', data: { text: input.text } }, tx);
    }
    await audit(tx, { ...meta, action: 'family_update', entity: 'icu_stay', entityId: id, after: { id: row.id, sent: !!mobile } });
  }, TX);
  return getStay(id);
}

export async function transferOut(id: string, input: In<typeof S.TransferOut>, meta: Meta) {
  const criteriaDefs = await getAppSetting('icu.transferCriteria');
  const now = new Date();
  const s = await prisma.$transaction(async (tx) => {
    const stay = await openStay(tx, id);
    const needsCriteria = input.outcome === 'STEP_DOWN' || input.outcome === 'TRANSFER';
    if (needsCriteria) {
      const unmet = unmetCriteria(criteriaDefs, input.criteria);
      if (unmet.length) {
        throw unprocessable(
          'TRANSFER_CRITERIA',
          'The ICU transfer checklist is not complete.',
          unmet.map((k) => ({ path: `body.criteria.${k}`, message: 'Not met' })),
        );
      }
    }
    if ((input.outcome === 'DIED' || input.outcome === 'LAMA') && !input.reason && !input.handover) {
      throw invalid('Write what happened.', [{ path: 'body.reason', message: 'Required' }]);
    }
    // devices and drips still in end with the stay (device days stop counting)
    await tx.icuDevice.updateMany({ where: { stayId: id, removedAt: null }, data: { removedAt: now, removedById: meta.actorId } });
    await tx.icuInfusion.updateMany({ where: { stayId: id, stoppedAt: null }, data: { stoppedAt: now, stoppedById: meta.actorId } });
    await tx.icuAlarm.updateMany({
      where: { stayId: id, ackedAt: null },
      data: { ackedAt: now, ackedById: meta.actorId, ackNote: 'ICU stay closed' },
    });
    const after = await tx.icuStay.update({
      where: { id },
      data: {
        closedAt: now,
        closedById: meta.actorId,
        outcome: input.outcome,
        transferOut: {
          criteria: input.criteria,
          ...(input.handover ? { handover: input.handover } : {}),
          ...(input.toWardId ? { toWardId: input.toWardId } : {}),
          ...(input.reason ? { reason: input.reason } : {}),
        },
        version: { increment: 1 },
      },
    });
    await audit(tx, { ...meta, action: 'transfer_out', entity: 'icu_stay', entityId: id, before: stay, after });
    return after;
  }, TX);
  if (input.outcome === 'STEP_DOWN' && input.toWardId) {
    // the IPD transfer is asked after the ICU record is saved; a refusal there is noted, not undone
    let note: Record<string, unknown>;
    try {
      const t = (await requestTransfer(
        s.admissionId,
        { type: 'STEP_DOWN', urgency: 'TODAY', reason: 'ICU step-down', toWardId: input.toWardId },
        meta,
      )) as { id?: string };
      note = { transferId: t.id ?? null };
    } catch (err) {
      note = { warning: `Ward transfer not requested: ${err instanceof AppError ? err.detail : 'IPD could not do it'}` };
    }
    await prisma.icuStay.update({
      where: { id },
      data: { transferOut: { ...(s.transferOut as Record<string, unknown>), ...note } as Prisma.InputJsonValue },
    });
  }
  return getStay(id);
}

// ================================================================================================================
// Bundle compliance report
// ================================================================================================================
export async function bundleReport(q: In<typeof S.ReportQuery>) {
  if (q.from > q.to) throw invalid('`from` is after `to`.', [{ path: 'query.from', message: 'After `to`' }]);
  const days = (Date.parse(q.to) - Date.parse(q.from)) / 86_400_000;
  if (days > 366) throw invalid('At most one year at a time.', [{ path: 'query.from', message: 'More than a year' }]);
  const start = new Date(Date.parse(`${q.from}T00:00:00+05:30`));
  const end = new Date(Date.parse(`${q.to}T00:00:00+05:30`) + 86_400_000);
  const stays = await prisma.icuStay.findMany({
    where: {
      admittedAt: { lt: end },
      OR: [{ closedAt: null }, { closedAt: { gte: start } }],
      ...(q.wardId ? { wardId: q.wardId } : {}),
    },
  });
  const ids = stays.map((s) => s.id);
  const [devices, checks] = await Promise.all([
    prisma.icuDevice.findMany({ where: { stayId: { in: ids } } }),
    prisma.icuBundleCheck.findMany({
      where: { stayId: { in: ids }, date: { gte: stringToDbDate(q.from), lte: stringToDbDate(q.to) } },
    }),
  ]);
  const now = new Date();
  const stayById = new Map(stays.map((s) => [s.id, s]));
  const eligible = (kind: string) => {
    const set = new Set<string>();
    for (const d of devices.filter((x) => x.kind === kind)) {
      const s = stayById.get(d.stayId)!;
      const removed = d.removedAt ?? s.closedAt;
      for (const day of deviceDays(d.insertedAt, removed, q.from, q.to, now)) set.add(`${d.stayId}|${day}`);
    }
    return set;
  };
  const bundles = BUNDLES.map((b) => {
    const days = eligible(BUNDLE_DEVICE[b]);
    const mine = checks.filter((c) => c.bundle === b && days.has(`${c.stayId}|${dbDateToString(c.date)}`));
    const compliant = mine.filter((c) => c.compliant).length;
    return {
      bundle: b,
      device: BUNDLE_DEVICE[b],
      deviceDays: days.size,
      checks: mine.length,
      compliant,
      compliancePct: days.size ? Math.round((compliant / days.size) * 1000) / 10 : null,
    };
  });
  const patientDays = stays.reduce(
    (sum, s) => sum + deviceDays(s.admittedAt, s.closedAt, q.from, q.to, now).length,
    0,
  );
  return {
    from: q.from,
    to: q.to,
    bundles,
    ventilatorDays: bundles.find((b) => b.bundle === 'VAP')!.deviceDays,
    patientDays,
  };
}

export const listParams = () => PARAMS.map((p) => ({ ...p }));
