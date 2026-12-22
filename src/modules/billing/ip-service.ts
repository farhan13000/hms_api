// Inpatient billing (A14, spec M08 W3 running bill / W5 discharge billing / F2-F4 / F7 / F9).
//
// How an inpatient account moves:
//   admission ──> account OPEN (made on first use) ── deposits (receipts), package, desk services
//      │            charges flow in: daily bed / nursing (caught up on every read), doctor visits, medicines …
//      └─ discharge advised ──> checklist ──> draft bill(s) ─ discounts ─> FINALISED (IPB/… numbers, deposits set
//         against the patient bill) ──> nothing due: SETTLED, billing item of the discharge checklist cleared
//         FINALISED / SETTLED ─ reopen ─> bills cancelled with credit notes, deposits freed, OPEN again
//
// The arithmetic lives in ip-rules.ts (unit-tested); this file reads, locks and writes. Every money write locks the
// account row first (SELECT ... FOR UPDATE), so two desks working on the same patient take turns.
import type { z } from 'zod';
import type { Prisma } from '../../generated/prisma/client.js';
import { audit } from '../../lib/audit.js';
import { AppError, conflict, notFound, unprocessable } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { percentageBp, toPaise } from '../../lib/money.js';
import { next } from '../../lib/numbering.js';
import { prisma, type Tx } from '../../lib/prisma.js';
import { addDays, dateIST, dbDateToString, formatDateIST, stringToDbDate } from '../../lib/time.js';
import {
  activeAdmissionsForEmr,
  admissionForEmr,
  bedTimeline,
  markChecklistItemDone,
  markChecklistItemPending,
} from '../ipd/service.js';
import {
  payerTypeForBilling,
  servicesByCode,
  servicesForBilling,
  type BillingService,
} from '../masters/service.js';
import { patientBriefs } from '../patient/service.js';
import { pharmacyPendingForAdmission } from '../pharmacy/ip-service.js';
import { getAppSetting } from '../settings/service.js';
import {
  allocateDeposits,
  chargeDays,
  DAILY_SOURCE,
  depositsLeft,
  PACKAGE_SOURCE,
  packageCoverage,
  patientPays,
  refundFromDeposits,
  roomRentGstBp,
  tariffRate,
  withinCredit,
  type ChargeFacts,
  type DepositLeft,
  type PackageTerms,
  type Rule,
  type TariffRow,
  serviceDateOf,
  stayEnd,
} from './ip-rules.js';
import { insuranceSplit, needsEnhancement, schemeSplit, type SplitLine } from './insurance-rules.js';
import { cancelDraftClaims, draftClaimLocked } from './insurance-service.js';
import { insuranceTerms, liveClaims, type InsuranceTerms } from './insurance-terms.js';
import type * as S from './ip-schemas.js';
import { billTotals } from './rules.js';
import {
  addCharge,
  cancelLocked,
  cashTaken,
  claimCharges,
  finalizeLocked,
  getInvoice,
  LIVE_REFUND,
  lockInvoice,
  openShiftOf,
  recompute,
  snapshotNow,
  toPayment,
  toRefund,
  type ChargeRow,
  type Meta,
} from './service.js';

type In<T extends z.ZodType> = z.output<T>;
const n = (v: bigint) => toPaise(v);
const iso = (d: Date) => d.toISOString();
const isoOrNull = (d: Date | null) => (d ? iso(d) : null);
/** Inpatient bills touch many rows (a long stay); a slow network hour must not hit the 5 s default. */
const IP_TX = { maxWait: 10_000, timeout: 30_000 } as const;
const MANUAL_SOURCE = 'IP_MANUAL';
/** Charges the desk may reverse; medicines go back through the pharmacy return (stock moves with them). */
const REVERSIBLE = new Set([MANUAL_SOURCE, DAILY_SOURCE, 'IPD_VISIT']);

/** A bill without its lines, payments and refunds (account and outstanding lists). */
const summaryOf = ({
  lines: _l,
  payments: _p,
  refunds: _r,
  ...summary
}: Awaited<ReturnType<typeof getInvoice>>) => summary;

const accountNotFound = () => notFound('IP_ACCOUNT_NOT_FOUND', 'Inpatient account not found.');
const notOpen = (status: string) =>
  conflict(
    'ACCOUNT_NOT_OPEN',
    status === 'OPEN' ? 'The account is open.' : 'The final bill is made: reopen the account to change it.',
  );

// ================================================================================================================
// Masters: companies, tariffs, packages
// ================================================================================================================

type CorporateRow = Prisma.BillingCorporateGetPayload<object>;
const rulesOf = (v: Prisma.JsonValue) => (Array.isArray(v) ? (v as unknown as Rule[]) : []);
const toCorporate = (c: CorporateRow) => ({
  id: c.id,
  code: c.code,
  name: c.name,
  gstin: c.gstin,
  address: c.address,
  creditLimit: n(c.creditLimit),
  creditDays: c.creditDays,
  exclusions: rulesOf(c.exclusions).map(({ kind, ref }) => ({ kind, ref })),
  isActive: c.isActive,
});

/** SERVICE rules must name a rate-list service (a typo would silently cover nothing). */
async function checkRules(rules: readonly Rule[], field: string) {
  const ids = rules.filter((r) => r.kind === 'SERVICE').map((r) => r.ref);
  const found = await servicesForBilling(ids.filter((id) => /^[0-9a-f-]{36}$/i.test(id)));
  rules.forEach((r, i) => {
    if (r.kind === 'SERVICE' && !found.has(r.ref)) {
      throw unprocessable('SERVICE_NOT_FOUND', 'A service in the list was not found.', [
        { path: `body.${field}.${i}.ref`, message: 'Not found' },
      ]);
    }
  });
}

function uniqueCode(exists: boolean, code: string) {
  if (exists) throw conflict('CODE_TAKEN', `The code ${code} is already used.`);
}

export async function listCorporates(q: In<typeof S.MasterListQuery>) {
  const rows = await prisma.billingCorporate.findMany({
    where: q.includeInactive ? {} : { isActive: true },
    orderBy: { name: 'asc' },
  });
  return { items: rows.map(toCorporate) };
}

export async function createCorporate(input: In<typeof S.CreateCorporate>, meta: Meta) {
  await checkRules(input.exclusions, 'exclusions');
  return prisma.$transaction(async (tx) => {
    uniqueCode(!!(await tx.billingCorporate.findUnique({ where: { code: input.code } })), input.code);
    const row = await tx.billingCorporate.create({
      data: {
        ...input,
        creditLimit: BigInt(input.creditLimit),
        exclusions: input.exclusions,
      },
    });
    const after = toCorporate(row);
    await audit(tx, { ...meta, action: 'create', entity: 'billing_corporate', entityId: row.id, after });
    return after;
  });
}

export async function updateCorporate(id: string, input: In<typeof S.UpdateCorporate>, meta: Meta) {
  if (input.exclusions) await checkRules(input.exclusions, 'exclusions');
  return prisma.$transaction(async (tx) => {
    const before = await tx.billingCorporate.findUnique({ where: { id } });
    if (!before) throw notFound('CORPORATE_NOT_FOUND', 'Company not found.');
    const row = await tx.billingCorporate.update({
      where: { id },
      data: {
        ...input,
        creditLimit: input.creditLimit === undefined ? undefined : BigInt(input.creditLimit),
        exclusions: input.exclusions,
      },
    });
    const after = toCorporate(row);
    await audit(tx, {
      ...meta,
      action: 'update',
      entity: 'billing_corporate',
      entityId: id,
      before: toCorporate(before),
      after,
    });
    return after;
  });
}

const tariffInclude = { corporate: true, insurancePayer: true } as const;
type TariffRowDb = Prisma.BillingTariffGetPayload<{ include: typeof tariffInclude }>;
const briefOf = (r: { id: string; code: string; name: string } | null) =>
  r ? { id: r.id, code: r.code, name: r.name } : null;
async function toTariffs(rows: readonly TariffRowDb[]) {
  const services = await servicesForBilling(rows.map((r) => r.serviceId));
  return rows.map((r) => {
    const s = services.get(r.serviceId);
    return {
      id: r.id,
      service: { id: r.serviceId, code: s?.code ?? '-', name: s?.name ?? '-' },
      bedCategory: r.bedCategory,
      corporate: briefOf(r.corporate),
      insurancePayer: briefOf(r.insurancePayer),
      rate: n(r.rate),
      effectiveFrom: dbDateToString(r.effectiveFrom),
      effectiveTo: r.effectiveTo ? dbDateToString(r.effectiveTo) : null,
      isActive: r.isActive,
    };
  });
}

export async function listTariffs(q: In<typeof S.TariffListQuery>) {
  const rows = await prisma.billingTariff.findMany({
    where: {
      serviceId: q.serviceId,
      corporateId: q.corporateId,
      insurancePayerId: q.insurancePayerId,
      ...(q.includeInactive ? {} : { isActive: true }),
    },
    include: tariffInclude,
    orderBy: [{ serviceId: 'asc' }, { effectiveFrom: 'desc' }],
    take: 1000,
  });
  return { items: await toTariffs(rows) };
}

/** An active insurer / scheme for a tariff or package (A15); TPAs only administer, they have no rates. */
async function requireInsurancePayer(id: string | null, path: string) {
  if (!id) return null;
  const p = await prisma.billingInsurancePayer.findUnique({ where: { id } });
  if (!p || !p.isActive || p.type === 'TPA') {
    throw unprocessable('PAYER_NOT_FOUND', 'Insurer or scheme not found or inactive.', [
      { path, message: 'Not found' },
    ]);
  }
  return p;
}

async function requireCorporate(id: string | null, path: string) {
  if (!id) return null;
  const c = await prisma.billingCorporate.findUnique({ where: { id } });
  if (!c || !c.isActive) {
    throw unprocessable('CORPORATE_NOT_FOUND', 'Company not found or inactive.', [
      { path, message: 'Not found' },
    ]);
  }
  return c;
}

export async function createTariff(input: In<typeof S.CreateTariff>, meta: Meta) {
  const service = (await servicesForBilling([input.serviceId])).get(input.serviceId);
  if (!service) {
    throw unprocessable('SERVICE_NOT_FOUND', 'Service not found.', [
      { path: 'body.serviceId', message: 'Not found' },
    ]);
  }
  await requireCorporate(input.corporateId, 'body.corporateId');
  await requireInsurancePayer(input.insurancePayerId, 'body.insurancePayerId');
  return prisma.$transaction(async (tx) => {
    const row = await tx.billingTariff.create({
      data: {
        serviceId: input.serviceId,
        bedCategory: input.bedCategory,
        corporateId: input.corporateId,
        insurancePayerId: input.insurancePayerId,
        rate: BigInt(input.rate),
        effectiveFrom: stringToDbDate(input.effectiveFrom),
        effectiveTo: input.effectiveTo ? stringToDbDate(input.effectiveTo) : null,
      },
      include: tariffInclude,
    });
    const [after] = await toTariffs([row]);
    await audit(tx, { ...meta, action: 'create', entity: 'billing_tariff', entityId: row.id, after });
    return after!;
  });
}

export async function updateTariff(id: string, input: In<typeof S.UpdateTariff>, meta: Meta) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.billingTariff.findUnique({ where: { id }, include: tariffInclude });
    if (!before) throw notFound('TARIFF_NOT_FOUND', 'Tariff not found.');
    const effectiveTo =
      input.effectiveTo === undefined
        ? undefined
        : input.effectiveTo
          ? stringToDbDate(input.effectiveTo)
          : null;
    if (effectiveTo && effectiveTo < before.effectiveFrom) {
      throw unprocessable('INVALID_DATES', 'The tariff would end before it starts.', [
        { path: 'body.effectiveTo', message: 'Before the start' },
      ]);
    }
    const row = await tx.billingTariff.update({
      where: { id },
      data: {
        rate: input.rate === undefined ? undefined : BigInt(input.rate),
        effectiveTo,
        isActive: input.isActive,
      },
      include: tariffInclude,
    });
    const [b, after] = await toTariffs([before, row]);
    await audit(tx, { ...meta, action: 'update', entity: 'billing_tariff', entityId: id, before: b, after });
    return after!;
  });
}

type PackageRow = Prisma.BillingPackageGetPayload<object>;
type PackageWithPayer = Prisma.BillingPackageGetPayload<{ include: { insurancePayer: true } }>;
const toPackage = (p: PackageWithPayer) => ({
  id: p.id,
  code: p.code,
  name: p.name,
  amount: n(p.amount),
  stayDays: p.stayDays,
  bedCategory: p.bedCategory,
  insurancePayer: briefOf(p.insurancePayer),
  inclusions: rulesOf(p.inclusions),
  exclusions: rulesOf(p.exclusions).map(({ kind, ref }) => ({ kind, ref })),
  isActive: p.isActive,
});
const termsOf = (p: PackageRow): PackageTerms => ({
  stayDays: p.stayDays,
  inclusions: rulesOf(p.inclusions),
  exclusions: rulesOf(p.exclusions),
});

export async function listPackages(q: In<typeof S.PackageListQuery>) {
  const rows = await prisma.billingPackage.findMany({
    where: {
      ...(q.includeInactive ? {} : { isActive: true }),
      ...(q.insurancePayerId ? { insurancePayerId: q.insurancePayerId } : {}),
    },
    include: { insurancePayer: true },
    orderBy: { name: 'asc' },
  });
  return { items: rows.map(toPackage) };
}

export async function createPackage(input: In<typeof S.CreatePackage>, meta: Meta) {
  await checkRules(input.inclusions, 'inclusions');
  await checkRules(input.exclusions, 'exclusions');
  await requireInsurancePayer(input.insurancePayerId, 'body.insurancePayerId');
  return prisma.$transaction(async (tx) => {
    uniqueCode(!!(await tx.billingPackage.findUnique({ where: { code: input.code } })), input.code);
    const row = await tx.billingPackage.create({
      data: {
        ...input,
        amount: BigInt(input.amount),
        inclusions: input.inclusions,
        exclusions: input.exclusions,
      },
      include: { insurancePayer: true },
    });
    const after = toPackage(row);
    await audit(tx, { ...meta, action: 'create', entity: 'billing_package', entityId: row.id, after });
    return after;
  });
}

export async function updatePackage(id: string, input: In<typeof S.UpdatePackage>, meta: Meta) {
  if (input.inclusions) await checkRules(input.inclusions, 'inclusions');
  if (input.exclusions) await checkRules(input.exclusions, 'exclusions');
  return prisma.$transaction(async (tx) => {
    const before = await tx.billingPackage.findUnique({ where: { id }, include: { insurancePayer: true } });
    if (!before) throw notFound('PACKAGE_NOT_FOUND', 'Package not found.');
    const row = await tx.billingPackage.update({
      where: { id },
      data: {
        ...input,
        amount: input.amount === undefined ? undefined : BigInt(input.amount),
        inclusions: input.inclusions,
        exclusions: input.exclusions,
      },
      include: { insurancePayer: true },
    });
    const after = toPackage(row);
    await audit(tx, {
      ...meta,
      action: 'update',
      entity: 'billing_package',
      entityId: id,
      before: toPackage(before),
      after,
    });
    return after;
  });
}

// ================================================================================================================
// The account: made on first use, one per admission
// ================================================================================================================

type AccountRow = Prisma.BillingIpAccountGetPayload<object>;

/** The admission's account, made now when it has none (an account per admission, never two). */
export async function ensureAccount(admissionId: string): Promise<AccountRow> {
  const found = await prisma.billingIpAccount.findUnique({ where: { admissionId } });
  if (found) return found;
  const a = await admissionForEmr(admissionId);
  if (a.status === 'CANCELLED') throw conflict('ADMISSION_CANCELLED', 'This admission was cancelled.');
  await prisma.billingIpAccount.createMany({
    data: [{ admissionId, patientId: a.patientId, ipNo: a.ipNo }],
    skipDuplicates: true,
  });
  return prisma.billingIpAccount.findUniqueOrThrow({ where: { admissionId } });
}

async function loadAccount(id: string) {
  const row = await prisma.billingIpAccount.findUnique({ where: { id } });
  if (!row) throw accountNotFound();
  return row;
}

async function lockAccount(tx: Tx, id: string): Promise<AccountRow> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id::text AS id FROM billing_ip_accounts WHERE id = ${id}::uuid FOR UPDATE`;
  if (!rows[0]) throw accountNotFound();
  return tx.billingIpAccount.findUniqueOrThrow({ where: { id } });
}

// ================================================================================================================
// Daily bed and nursing charges (spec F3): caught up on every read, each day charged once
// ================================================================================================================

type DailyServices = { bed: BillingService | null; nursing: BillingService | null };
async function dailyServices(): Promise<DailyServices> {
  const [bedCode, nursingCode] = await Promise.all([
    getAppSetting('billing.ip.bedServiceCode'),
    getAppSetting('billing.ip.nursingServiceCode'),
  ]);
  const found = await servicesByCode([bedCode, ...(nursingCode ? [nursingCode] : [])]);
  const active = (s: BillingService | undefined) => (s?.isActive ? s : null);
  return { bed: active(found.get(bedCode)), nursing: nursingCode ? active(found.get(nursingCode)) : null };
}

async function tariffRows(serviceIds: readonly string[]): Promise<TariffRow[]> {
  if (!serviceIds.length) return [];
  const rows = await prisma.billingTariff.findMany({
    where: { serviceId: { in: [...new Set(serviceIds)] }, isActive: true },
  });
  return rows.map((r) => ({
    serviceId: r.serviceId,
    bedCategory: r.bedCategory,
    corporateId: r.corporateId,
    insurancePayerId: r.insurancePayerId,
    rate: n(r.rate),
    effectiveFrom: dbDateToString(r.effectiveFrom),
    effectiveTo: r.effectiveTo ? dbDateToString(r.effectiveTo) : null,
    isActive: r.isActive,
  }));
}

const dailyRef = (admissionId: string, date: string, service: BillingService) =>
  `${admissionId}:${date}:${service.code}`;

/**
 * Adds the bed (and nursing) charge of every finished day not charged yet (ip-rules.chargeDays). The days already
 * charged are read first, so a repeat adds nothing and writes nothing; two runs at the same moment are kept apart
 * by the unique source of the charge (addCharge ignores the duplicate). Only open accounts get new days.
 * Returns how many charges were added.
 */
export async function catchUpDailyCharges(
  account: AccountRow,
  meta: Meta,
  now = new Date(),
): Promise<number> {
  if (account.status !== 'OPEN') return 0;
  const services = await dailyServices();
  if (!services.bed) return 0;
  const stay = await bedTimeline(account.admissionId);
  if (stay.status === 'CANCELLED') return 0;
  const days = chargeDays(
    { admittedAt: stay.admittedAt, dischargedAt: stayEnd(stay, now), segments: stay.segments },
    now,
    await getAppSetting('billing.ip.chargeDischargeDay'),
  );
  if (!days.length) return 0;
  const list = [services.bed, services.nursing].filter((s): s is BillingService => !!s);
  const done = new Set(
    (
      await prisma.billingCharge.findMany({
        where: { admissionId: account.admissionId, sourceModule: DAILY_SOURCE },
        select: { sourceRef: true },
      })
    ).map((c) => c.sourceRef),
  );
  const missing = days.flatMap((d) =>
    list.filter((s) => !done.has(dailyRef(account.admissionId, d.date, s))).map((s) => ({ day: d, s })),
  );
  if (!missing.length) return 0;
  const [tariffs, threshold, gstBp, policy] = await Promise.all([
    tariffRows(list.map((s) => s.id)),
    getAppSetting('billing.ip.roomRentGstThresholdPaise'),
    getAppSetting('billing.ip.roomRentGstBp'),
    prisma.billingInsurancePolicy.findUnique({ where: { accountId: account.id }, select: { payerId: true } }),
  ]);
  let added = 0;
  await prisma.$transaction(async (tx) => {
    for (const { day, s } of missing) {
      const rate =
        tariffRate(tariffs, {
          serviceId: s.id,
          category: day.category,
          corporateId: account.corporateId,
          insurancePayerId: policy?.payerId ?? null,
          date: day.date,
        }) ?? s.rate;
      const isBed = s.id === services.bed!.id;
      const { created } = await addCharge(
        tx,
        {
          patientId: account.patientId,
          admissionId: account.admissionId,
          serviceId: s.id,
          description: `${s.name}: ${day.category.replace('_', ' ')} (${formatDateIST(stringToDbDate(day.date))})`,
          qty: 1,
          rate,
          gstRateBp: isBed ? roomRentGstBp(day.category, rate, threshold, gstBp) : s.gstRateBp,
          hsnSac: s.hsnSac,
          sourceModule: DAILY_SOURCE,
          sourceRef: dailyRef(account.admissionId, day.date, s),
        },
        meta,
      );
      if (created) added++;
    }
  }, IP_TX);
  return added;
}

/** The daily run for every running admission (a scheduler calls this from D01; the desk can run it any time). */
export async function runDailyCharges(meta: Meta) {
  const running = await activeAdmissionsForEmr();
  let charges = 0;
  for (const a of running) charges += await catchUpDailyCharges(await ensureAccount(a.id), meta);
  return { admissions: running.length, charges };
}

// ================================================================================================================
// The running bill
// ================================================================================================================

/** The stay's live charges (open or on an inpatient bill that is not cancelled), oldest first. */
async function stayCharges(db: Tx, admissionId: string) {
  const rows = await db.billingCharge.findMany({
    where: { admissionId, status: { in: ['OPEN', 'BILLED'] } },
    orderBy: [{ createdAt: 'asc' }, { sourceRef: 'asc' }],
  });
  return rows;
}

/**
 * Medicines given to an inpatient are part of the treatment (a composite supply of healthcare, spec "GST & money
 * rules"): the inpatient bill carries them GST-exempt at their GST-inclusive unit price (rate + GST of one unit,
 * half up), so the patient pays what the pharmacy charged and the bill shows no GST on them.
 */
const COMPOSITE = new Set(['PHARMACY_IP']);
const billedRate = (r: ChargeRow) => {
  const rate = n(r.rate);
  return COMPOSITE.has(r.sourceModule)
    ? { rate: rate + percentageBp(rate, r.gstRateBp), gstRateBp: 0 }
    : { rate, gstRateBp: r.gstRateBp };
};

async function factsOf(rows: readonly ChargeRow[]): Promise<ChargeFacts[]> {
  const services = await servicesForBilling(rows.flatMap((r) => (r.serviceId ? [r.serviceId] : [])));
  return rows.map((r) => ({
    id: r.id,
    serviceId: r.serviceId,
    categoryId: r.serviceId ? (services.get(r.serviceId)?.categoryId ?? null) : null,
    sourceModule: r.sourceModule,
    qty: r.qty - r.creditedQty,
    rate: billedRate(r).rate,
  }));
}

type Terms = { pkg: PackageRow | null; corporate: CorporateRow | null };
async function termsFor(account: AccountRow): Promise<Terms> {
  const [pkg, corporate] = await Promise.all([
    account.packageId ? prisma.billingPackage.findUnique({ where: { id: account.packageId } }) : null,
    account.corporateId ? prisma.billingCorporate.findUnique({ where: { id: account.corporateId } }) : null,
  ]);
  return { pkg, corporate };
}

/** Each charge with what the package covers and who pays (the same split the final bill makes). */
async function chargeLines(rows: readonly ChargeRow[], terms: Terms) {
  const facts = await factsOf(rows);
  const coverage = packageCoverage(facts, terms.pkg ? termsOf(terms.pkg) : null);
  const patientSet = terms.corporate ? patientPays(facts, rulesOf(terms.corporate.exclusions)) : null;
  return rows.map((r, i) => {
    const f = facts[i]!;
    const cov = coverage.get(r.id) ?? { included: 0, extra: f.qty };
    return {
      row: r,
      chargeId: r.id,
      group: r.sourceModule,
      sourceModule: r.sourceModule,
      serviceDate: serviceDateOf(r),
      description: r.description,
      serviceId: r.serviceId,
      qty: f.qty,
      rate: f.rate,
      gstRateBp: billedRate(r).gstRateBp,
      amount: f.qty * f.rate,
      includedQty: cov.included,
      extraQty: cov.extra,
      payer: patientSet && !patientSet.has(r.id) ? ('COMPANY' as const) : ('PATIENT' as const),
      status: r.status as 'OPEN' | 'BILLED',
      createdAt: iso(r.createdAt),
    };
  });
}
type ChargeLine = Awaited<ReturnType<typeof chargeLines>>[number];

/** charges - package + GST rounded to the rupee, exactly as a bill of these lines would total. */
const netOf = (lines: readonly ChargeLine[]) =>
  billTotals(
    lines
      .filter((l) => l.extraQty > 0)
      .map((l) => ({ qty: l.extraQty, rate: l.rate, gstRateBp: l.gstRateBp })),
  );

/** The bed category of every charged day of the stay (YYYY-MM-DD → category), for the room rent cap. */
async function dayCategories(account: AccountRow, now = new Date()) {
  const stay = await bedTimeline(account.admissionId);
  const days = chargeDays(
    { admittedAt: stay.admittedAt, dischargedAt: stayEnd(stay, now), segments: stay.segments },
    now,
    await getAppSetting('billing.ip.chargeDischargeDay'),
  );
  return new Map(days.map((d) => [d.date, String(d.category)]));
}

type InsuranceShare = {
  terms: InsuranceTerms;
  /** the policy split of the bill (null for a package scheme) */
  split: ReturnType<typeof insuranceSplit> | null;
  /** package scheme: what the package pays (PACKAGE charges); 0 when no package is set */
  packageAmount: number;
  /** what the insurer / scheme pays (0 for reimbursement: the patient claims it later) */
  payer: number;
  /** scheme: what the hospital carries above the package (the patient is never charged, spec BR-14) */
  absorbed: number;
  /** BR-13: the bill has reached the alert share of the approved amount */
  enhancementDue: boolean;
};

/**
 * The insurer's / scheme's share of these lines (A15, insurance-rules.ts). Line amounts include their GST; the
 * bill's round-off stays with the patient. Cashless: capped by the approved amount once there is one.
 */
async function insuranceShareOf(
  account: AccountRow,
  lines: readonly ChargeLine[],
  terms: InsuranceTerms | null,
): Promise<InsuranceShare | null> {
  if (!terms) return null;
  const billed = lines.filter((l) => l.extraQty > 0);
  const totals = billTotals(billed.map((l) => ({ qty: l.extraQty, rate: l.rate, gstRateBp: l.gstRateBp })));
  const [days, services, facts] = await Promise.all([
    dayCategories(account),
    dailyServices(),
    factsOf(billed.map((l) => l.row)),
  ]);
  const excluded = patientPays(facts, terms.exclusions);
  const split: SplitLine[] = billed.map((l, i) => ({
    amount: totals.lines[i]!.amount,
    sourceModule: l.sourceModule,
    kind: l.sourceModule === DAILY_SOURCE && l.serviceId === services.bed?.id ? 'ROOM' : 'OTHER',
    category: days.get(l.serviceDate) ?? null,
    excluded: excluded.has(l.chargeId),
  }));
  const enhancementDue =
    terms.approved !== null && needsEnhancement(totals.net, terms.approved, terms.alertBp);
  if (terms.packageScheme) {
    const packageAmount = split
      .filter((l) => l.sourceModule === PACKAGE_SOURCE)
      .reduce((a, l) => a + l.amount, 0);
    const pays = terms.approved === null ? packageAmount : Math.min(packageAmount, terms.approved);
    const s = schemeSplit(totals.net, pays);
    return { terms, split: null, packageAmount, payer: s.payer, absorbed: s.absorbed, enhancementDue };
  }
  const s = insuranceSplit(split, terms.policy, terms.rules, terms.approved);
  return {
    terms,
    split: s,
    packageAmount: 0,
    payer: terms.cashless ? Math.min(s.payer, totals.net) : 0,
    absorbed: 0,
    enhancementDue,
  };
}

/** What still stops an insured bill from being finalised, or null (the checklist and finalise both use it). */
function insuranceBlock(share: InsuranceShare | null): { code: string; detail: string } | null {
  if (!share) return null;
  const { terms } = share;
  if (terms.packageScheme && share.packageAmount === 0) {
    return {
      code: 'SCHEME_PACKAGE_REQUIRED',
      detail: `${terms.payer.name} pays by package: set the package first.`,
    };
  }
  if ((terms.cashless || terms.packageScheme) && terms.approved === null) {
    return {
      code: 'PREAUTH_NOT_APPROVED',
      detail: `${terms.payer.name} has not approved the stay yet (pre-authorisation).`,
    };
  }
  return null;
}

/** The account's deposits with what is left of each (adjusted to bills, refunds asked or paid), oldest first. */
async function depositsOf(db: Tx, accountId: string) {
  const rows = await db.billingPayment.findMany({
    where: { accountId, kind: 'DEPOSIT', status: 'CONFIRMED' },
    orderBy: { receivedAt: 'asc' },
    include: {
      refunds: { select: { amount: true, status: true } },
      adjustments: { where: { reversedAt: null }, select: { amount: true } },
    },
  });
  const left: DepositLeft[] = rows.map((p) => ({
    paymentId: p.id,
    amount: n(p.amount),
    adjusted: p.adjustments.reduce((a, x) => a + n(x.amount), 0),
    refunded: p.refunds
      .filter((r) => (LIVE_REFUND as readonly string[]).includes(r.status))
      .reduce((a, r) => a + n(r.amount), 0),
  }));
  return { rows, left };
}

async function accountView(account: AccountRow) {
  const [adm, rows, terms, deposits, refunds, invoices, patients, insurance] = await Promise.all([
    admissionForEmr(account.admissionId),
    stayCharges(prisma, account.admissionId),
    termsFor(account),
    depositsOf(prisma, account.id),
    prisma.billingRefund.findMany({ where: { accountId: account.id }, orderBy: { createdAt: 'asc' } }),
    prisma.billingInvoice.findMany({
      where: { admissionId: account.admissionId, status: { not: 'CANCELLED' } },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    }),
    patientBriefs([account.patientId]),
    insuranceTerms(account.id),
  ]);
  const lines = await chargeLines(rows, terms);
  const total = netOf(lines);
  const company = netOf(lines.filter((l) => l.payer === 'COMPANY')).net;
  const ins = await insuranceShareOf(account, lines, insurance);
  const insuranceShare = ins ? Math.min(ins.payer + ins.absorbed, total.net - company) : 0;
  const patientShare = total.net - company - insuranceShare;
  const left = depositsLeft(deposits.left);
  const bills = await Promise.all(invoices.map((i) => getInvoice(i.id)));
  // after the final bill: what is still due on the patient bill, less deposits not yet used
  const patientDue = bills
    .filter((b) => b.kind === 'IP' && b.status === 'FINAL')
    .reduce((a, b) => a + b.totals.due, 0);
  const balance = account.status === 'OPEN' ? patientShare - left : patientDue - left;
  const groups = new Map<string, { group: string; amount: number; included: number; count: number }>();
  for (const l of lines) {
    const g = groups.get(l.group) ?? { group: l.group, amount: 0, included: 0, count: 0 };
    g.amount += l.amount;
    g.included += l.includedQty * l.rate;
    g.count += 1;
    groups.set(l.group, g);
  }
  const p = patients.get(account.patientId);
  const { pkg, corporate } = terms;
  return {
    account: {
      id: account.id,
      status: account.status,
      admission: {
        id: adm.id,
        ipNo: adm.ipNo,
        status: adm.status,
        admittedAt: iso(adm.admittedAt),
        dischargedAt: isoOrNull(adm.dischargedAt),
        bed: adm.bed ? { code: adm.bed.code, wardName: adm.bed.wardName } : null,
      },
      patient: p ? { id: p.id, uhid: p.uhid, fullName: p.fullName } : null,
      corporate: corporate ? { id: corporate.id, code: corporate.code, name: corporate.name } : null,
      insurance: ins
        ? {
            payer: ins.terms.payer,
            policyNo: ins.terms.policyNo,
            cashless: ins.terms.cashless,
            preauth: ins.terms.preauth,
            approved: ins.terms.approved,
            enhancementDue: ins.enhancementDue,
          }
        : null,
      package: pkg
        ? { id: pkg.id, code: pkg.code, name: pkg.name, amount: n(pkg.amount), stayDays: pkg.stayDays }
        : null,
      summary: {
        charges: lines.reduce((a, l) => a + l.amount, 0),
        packageIncluded: lines.reduce((a, l) => a + l.includedQty * l.rate, 0),
        gst: total.gst,
        billable: total.net,
        companyShare: company,
        insuranceShare,
        hospitalAbsorbs: ins ? Math.min(ins.absorbed, insuranceShare) : 0,
        patientShare,
        deposits: deposits.left.reduce((a, d) => a + d.amount, 0),
        depositsLeft: left,
        balance,
      },
      groups: [...groups.values()],
      deposits: deposits.rows.map((d) => toPayment(d, null)),
      refunds: refunds.map(toRefund),
      invoices: bills.map(summaryOf),
      finalisedAt: isoOrNull(account.finalisedAt),
      settledAt: isoOrNull(account.settledAt),
      creditOverrideReason: account.creditOverrideReason,
    },
    lines,
  };
}

const publicLine = ({ row: _row, extraQty: _extra, ...rest }: ChargeLine) => rest;

/** The account with its running bill, after catching up the daily charges. */
export async function getAccount(id: string, meta: Meta) {
  const account = await loadAccount(id);
  await catchUpDailyCharges(account, meta);
  return (await accountView(account)).account;
}

export async function accountByAdmission(admissionId: string, meta: Meta) {
  const account = await ensureAccount(admissionId);
  await catchUpDailyCharges(account, meta);
  return (await accountView(account)).account;
}

export async function accountCharges(id: string, meta: Meta) {
  const account = await loadAccount(id);
  await catchUpDailyCharges(account, meta);
  const terms = await termsFor(account);
  const lines = await chargeLines(await stayCharges(prisma, account.admissionId), terms);
  return { items: lines.map(publicLine) };
}

export async function interimBill(id: string, meta: Meta) {
  const account = await loadAccount(id);
  await catchUpDailyCharges(account, meta);
  const { account: view, lines } = await accountView(account);
  return { account: view, lines: lines.map(publicLine), printedAt: iso(new Date()) };
}

/** The billing desk list: every running admission has an account (made here), plus the finalised ones. */
export async function listAccounts(q: In<typeof S.IpAccountListQuery>) {
  const running = await activeAdmissionsForEmr();
  const known = new Set(
    (
      await prisma.billingIpAccount.findMany({
        where: { admissionId: { in: running.map((a) => a.id) } },
        select: { admissionId: true },
      })
    ).map((a) => a.admissionId),
  );
  const missing = running.filter((a) => !known.has(a.id));
  if (missing.length) {
    await prisma.billingIpAccount.createMany({
      data: missing.map((a) => ({ admissionId: a.id, patientId: a.patientId, ipNo: a.ipNo })),
      skipDuplicates: true,
    });
  }
  const rows = await prisma.billingIpAccount.findMany({
    where: { status: q.status ?? { in: ['OPEN', 'FINALISED'] } },
    include: { corporate: { select: { id: true, code: true, name: true } } },
    orderBy: { createdAt: 'desc' },
    take: q.limit,
  });
  const admissionIds = rows.map((r) => r.admissionId);
  const [lines, deposits, patients, admissions] = await Promise.all([
    prisma.billingCharge.findMany({
      where: { admissionId: { in: admissionIds }, status: { in: ['OPEN', 'BILLED'] } },
      select: { admissionId: true, qty: true, creditedQty: true, rate: true },
    }),
    prisma.billingPayment.groupBy({
      by: ['accountId'],
      where: { accountId: { in: rows.map((r) => r.id) }, status: 'CONFIRMED' },
      _sum: { amount: true },
    }),
    patientBriefs(rows.map((r) => r.patientId)),
    Promise.all(rows.map((r) => admissionForEmr(r.admissionId))),
  ]);
  const amounts = new Map<string, number>();
  for (const l of lines) {
    const k = l.admissionId!;
    amounts.set(k, (amounts.get(k) ?? 0) + (l.qty - l.creditedQty) * n(l.rate));
  }
  const paid = new Map(deposits.map((d) => [d.accountId!, n(d._sum.amount ?? 0n)]));
  return {
    items: rows.map((r, i) => {
      const a = admissions[i]!;
      const p = patients.get(r.patientId);
      return {
        id: r.id,
        status: r.status,
        admission: {
          id: a.id,
          ipNo: a.ipNo,
          status: a.status,
          admittedAt: iso(a.admittedAt),
          dischargedAt: isoOrNull(a.dischargedAt),
          bed: a.bed ? { code: a.bed.code, wardName: a.bed.wardName } : null,
        },
        patient: p ? { id: p.id, uhid: p.uhid, fullName: p.fullName } : null,
        corporate: r.corporate,
        charges: amounts.get(r.admissionId) ?? 0,
        deposits: paid.get(r.id) ?? 0,
      };
    }),
  };
}

/**
 * Cancels the stay's draft bills (their charges come back open), inside the caller's transaction. A change that
 * alters what the bill covers or who pays (package, company) makes the drafts wrong, so the bill is made again
 * (the checklist's BILL_MADE item shows it). A pending discount on a draft blocks this (409 DISCOUNT_PENDING).
 */
async function dropDrafts(tx: Tx, account: AccountRow, reason: string, meta: Meta) {
  const drafts = await tx.billingInvoice.findMany({
    where: { admissionId: account.admissionId, status: 'DRAFT' },
    select: { id: true },
  });
  for (const d of drafts) await cancelLocked(tx, await lockInvoice(tx, d.id), reason, meta);
}

// ================================================================================================================
// Deposits, package, payer, desk services
// ================================================================================================================

/**
 * Takes a deposit on an open account (spec F2 / F4 top-up): a receipt RC/… from the cashier's open shift. Cash
 * counts toward the patient's cash of the day (sec. 269ST, 422 CASH_LIMIT_269ST), the same rule as bill payments.
 */
export async function collectDeposit(id: string, input: In<typeof S.CollectDeposit>, meta: Meta) {
  const cashLimit = input.mode === 'CASH' ? await getAppSetting('billing.cashPaymentLimitPaise') : 0;
  return prisma.$transaction(async (tx) => {
    const shiftId = await openShiftOf(tx, meta.actorId);
    const account = await lockAccount(tx, id);
    if (account.status !== 'OPEN') throw notOpen(account.status);
    const now = new Date();
    if (input.mode === 'CASH') {
      await tx.$queryRaw`SELECT 1 AS ok FROM (SELECT pg_advisory_xact_lock(hashtextextended(${account.patientId}, 0))) AS l`;
      const taken = await cashTaken(tx, null, account.patientId, now);
      if (taken.today + input.amount > cashLimit) {
        throw unprocessable(
          'CASH_LIMIT_269ST',
          'Cash of ₹2 lakh or more in one day is not allowed (Income Tax sec. 269ST). Take the rest by UPI, card or cheque.',
          [{ path: 'body.amount', message: 'Over the cash limit' }],
        );
      }
    }
    const receiptNo = await next(tx, 'RECEIPT', now);
    const payment = await tx.billingPayment.create({
      data: {
        receiptNo,
        kind: 'DEPOSIT',
        accountId: account.id,
        patientId: account.patientId,
        mode: input.mode,
        amount: BigInt(input.amount),
        reference: input.reference,
        shiftId,
        receivedById: meta.actorId,
        receivedAt: now,
      },
      include: { refunds: { select: { amount: true, status: true } } },
    });
    const after = toPayment(payment, null);
    await audit(tx, { ...meta, action: 'deposit', entity: 'billing_payment', entityId: payment.id, after });
    return after;
  }, IP_TX);
}

/**
 * Applies a package (its price becomes one charge, source PACKAGE) or removes it (that charge is cancelled). Only
 * while the account is open; the package price cannot change once on the account (a new charge each time).
 */
export async function setPackage(id: string, input: In<typeof S.SetPackage>, meta: Meta) {
  const pkg = input.packageId
    ? await prisma.billingPackage.findUnique({ where: { id: input.packageId } })
    : null;
  if (input.packageId && (!pkg || !pkg.isActive)) {
    throw unprocessable('PACKAGE_NOT_FOUND', 'Package not found or inactive.', [
      { path: 'body.packageId', message: 'Not found' },
    ]);
  }
  await prisma.$transaction(async (tx) => {
    const account = await lockAccount(tx, id);
    if (account.status !== 'OPEN') throw notOpen(account.status);
    if (account.packageId === (pkg?.id ?? null)) return;
    if (pkg?.insurancePayerId) {
      const policy = await tx.billingInsurancePolicy.findUnique({ where: { accountId: id } });
      if (policy?.payerId !== pkg.insurancePayerId) {
        throw unprocessable('PACKAGE_PAYER_MISMATCH', 'This package is for another insurer or scheme.', [
          { path: 'body.packageId', message: 'Another payer' },
        ]);
      }
    }
    await dropDrafts(tx, account, 'Package changed: make the bill again', meta);
    if (account.packageChargeRef) {
      const { count } = await tx.billingCharge.updateMany({
        where: { sourceModule: PACKAGE_SOURCE, sourceRef: account.packageChargeRef, status: 'OPEN' },
        data: { status: 'CANCELLED', cancelReason: 'Package removed or changed' },
      });
      if (!count) throw conflict('CHARGE_NOT_OPEN', 'The package charge is already on a bill.');
    }
    let ref: string | null = null;
    if (pkg) {
      ref = `${account.id}:${newId()}`;
      await addCharge(
        tx,
        {
          patientId: account.patientId,
          admissionId: account.admissionId,
          description: `Package: ${pkg.name}`,
          qty: 1,
          rate: n(pkg.amount),
          sourceModule: PACKAGE_SOURCE,
          sourceRef: ref,
        },
        meta,
      );
    }
    await tx.billingIpAccount.update({
      where: { id },
      data: { packageId: pkg?.id ?? null, packageChargeRef: ref },
    });
    await audit(tx, {
      ...meta,
      action: 'set_package',
      entity: 'billing_ip_account',
      entityId: id,
      before: { packageId: account.packageId },
      after: { packageId: pkg?.id ?? null, package: pkg?.code ?? null },
    });
  }, IP_TX);
  return getAccount(id, meta);
}

/** Sets the company for a corporate patient (null: the patient pays). Only while the account is open. */
export async function setPayer(id: string, input: In<typeof S.SetPayer>, meta: Meta) {
  await requireCorporate(input.corporateId, 'body.corporateId');
  await prisma.$transaction(async (tx) => {
    const account = await lockAccount(tx, id);
    if (account.status !== 'OPEN') throw notOpen(account.status);
    if (account.corporateId === input.corporateId) return;
    if (await tx.billingInsurancePolicy.findUnique({ where: { accountId: id }, select: { id: true } })) {
      throw conflict(
        'PAYER_CONFLICT',
        'This stay is billed to insurance: remove the policy before adding a company.',
      );
    }
    await dropDrafts(tx, account, 'Payer changed: make the bill again', meta);
    await tx.billingIpAccount.update({ where: { id }, data: { corporateId: input.corporateId } });
    await audit(tx, {
      ...meta,
      action: 'set_payer',
      entity: 'billing_ip_account',
      entityId: id,
      before: { corporateId: account.corporateId },
      after: { corporateId: input.corporateId },
    });
  });
  return getAccount(id, meta);
}

/**
 * A rate-list service added at the desk (spec W3 "manual charge"), at the tariff for the patient's current bed
 * category and company, else the rate-list price.
 */
/**
 * The rate of a rate-list service for an inpatient today (lab tests charged at collection, A16): the tariff for the
 * current bed category, corporate and insurer, else the service rate. Paise.
 */
export async function ipServiceRate(admissionId: string, service: BillingService): Promise<number> {
  const account = await ensureAccount(admissionId);
  const stay = await bedTimeline(admissionId);
  const policy = await prisma.billingInsurancePolicy.findUnique({
    where: { accountId: account.id },
    select: { payerId: true },
  });
  return (
    tariffRate(await tariffRows([service.id]), {
      serviceId: service.id,
      category: stay.segments[stay.segments.length - 1]?.category ?? null,
      corporateId: account.corporateId,
      insurancePayerId: policy?.payerId ?? null,
      date: dateIST(),
    }) ?? service.rate
  );
}

export async function addDeskCharge(id: string, input: In<typeof S.AddIpCharge>, meta: Meta) {
  const service = (await servicesForBilling([input.serviceId])).get(input.serviceId);
  if (!service || !service.isActive) {
    throw unprocessable('SERVICE_NOT_FOUND', 'Service not found or no longer offered.', [
      { path: 'body.serviceId', message: 'Not found' },
    ]);
  }
  const account = await loadAccount(id);
  const stay = await bedTimeline(account.admissionId);
  const current = stay.segments[stay.segments.length - 1]?.category ?? null;
  const policy = await prisma.billingInsurancePolicy.findUnique({
    where: { accountId: account.id },
    select: { payerId: true },
  });
  const rate =
    tariffRate(await tariffRows([service.id]), {
      serviceId: service.id,
      category: current,
      corporateId: account.corporateId,
      insurancePayerId: policy?.payerId ?? null,
      date: dateIST(),
    }) ?? service.rate;
  await prisma.$transaction(async (tx) => {
    const locked = await lockAccount(tx, id);
    if (locked.status !== 'OPEN') throw notOpen(locked.status);
    await addCharge(
      tx,
      {
        patientId: locked.patientId,
        admissionId: locked.admissionId,
        serviceId: service.id,
        description: input.note ? `${service.name} (${input.note})` : service.name,
        qty: input.qty,
        rate,
        gstRateBp: service.gstRateBp,
        hsnSac: service.hsnSac,
        sourceModule: MANUAL_SOURCE,
        sourceRef: newId(),
      },
      meta,
    );
  });
  return getAccount(id, meta);
}

/**
 * Reverses a charge not yet on a bill (spec W3 "reverse with reason"): desk services, bed / nursing days (a waived
 * day stays waived: the daily run finds its source and adds nothing) and doctor visits. Medicines are returned
 * through the pharmacy (409 CHARGE_NOT_REVERSIBLE), so the stock comes back with the money.
 */
export async function cancelDeskCharge(
  id: string,
  chargeId: string,
  input: In<typeof S.CancelIpCharge>,
  meta: Meta,
) {
  await prisma.$transaction(async (tx) => {
    const account = await lockAccount(tx, id);
    if (account.status !== 'OPEN') throw notOpen(account.status);
    const c = await tx.billingCharge.findUnique({ where: { id: chargeId } });
    if (!c || c.admissionId !== account.admissionId) {
      throw notFound('CHARGE_NOT_FOUND', 'This charge is not on the account.');
    }
    if (!REVERSIBLE.has(c.sourceModule)) {
      throw conflict(
        'CHARGE_NOT_REVERSIBLE',
        c.sourceModule === PACKAGE_SOURCE
          ? 'Remove the package from the account instead.'
          : 'Medicines are returned through the pharmacy (ward return), so the stock comes back too.',
      );
    }
    const { count } = await tx.billingCharge.updateMany({
      where: { id: chargeId, status: 'OPEN' },
      data: { status: 'CANCELLED', cancelReason: input.reason },
    });
    if (!count) {
      throw conflict('CHARGE_NOT_OPEN', 'This charge is on a draft bill: remake the bill after reversing.');
    }
    await audit(tx, {
      ...meta,
      action: 'cancel',
      entity: 'billing_charge',
      entityId: chargeId,
      before: { status: c.status },
      after: { status: 'CANCELLED', reason: input.reason },
    });
  });
  return getAccount(id, meta);
}

// ================================================================================================================
// Discharge billing: checklist, draft bill(s), finalise, clearance, refund of deposit excess, reopen
// ================================================================================================================

type CheckItem = { code: In<typeof S.ChecklistItem>['code']; ok: boolean; detail: string };

async function checklistOf(account: AccountRow) {
  const [adm, pharmacy, services, open, drafts, insurance, rows, terms] = await Promise.all([
    admissionForEmr(account.admissionId),
    pharmacyPendingForAdmission(account.admissionId),
    dailyServices(),
    prisma.billingCharge.count({ where: { admissionId: account.admissionId, status: 'OPEN' } }),
    prisma.billingInvoice.findMany({
      where: { admissionId: account.admissionId, status: 'DRAFT' },
      include: { discountRequests: { where: { status: 'PENDING' } } },
    }),
    insuranceTerms(account.id),
    stayCharges(prisma, account.admissionId),
    termsFor(account),
  ]);
  const ins = insurance ? await insuranceShareOf(account, await chargeLines(rows, terms), insurance) : null;
  const insBlock = insuranceBlock(ins);
  const advised = adm.status === 'DISCHARGE_ADVISED' || adm.status === 'DISCHARGED';
  const items: CheckItem[] = [
    {
      code: 'DISCHARGE_ADVISED',
      ok: advised,
      detail: advised ? 'Discharge advised.' : 'The doctor has not advised discharge yet.',
    },
    {
      code: 'PHARMACY',
      ok: !pharmacy,
      detail: pharmacy?.detail ?? 'No medicines waiting to come back or still on the way.',
    },
    {
      code: 'DAILY_CHARGES',
      ok: !!services.bed,
      detail: services.bed
        ? 'Bed and nursing days are charged.'
        : 'The bed service (setting billing.ip.bedServiceCode) is missing or inactive: no bed charges.',
    },
    {
      code: 'BILL_MADE',
      ok: drafts.length > 0 && open === 0,
      detail: !drafts.length
        ? 'Make the bill.'
        : open
          ? `${open} new charge(s) since the bill was made: make the bill again.`
          : 'The bill has every charge.',
    },
    {
      code: 'DISCOUNT_DECIDED',
      ok: drafts.every((d) => !d.discountRequests.length),
      detail: drafts.some((d) => d.discountRequests.length)
        ? 'A discount is waiting for approval.'
        : 'No discount waiting.',
    },
    {
      code: 'INSURANCE_APPROVAL',
      ok: !insBlock,
      detail:
        insBlock?.detail ??
        (!ins
          ? 'No insurance on this stay.'
          : !ins.terms.cashless && !ins.terms.packageScheme
            ? 'Reimbursement policy: the patient pays and claims from the insurer.'
            : `${ins.terms.payer.name} approved the stay.`),
    },
  ];
  return { ready: items.every((i) => i.ok), items };
}

/**
 * Who pays what on the running bill of an insured stay (A15, spec "room rent cap" / BR-13): the policy split, the
 * scheme package, and whether to ask the payer for more. 409 NO_POLICY without a policy.
 */
export async function insuranceSplitView(id: string, meta: Meta) {
  const account = await loadAccount(id);
  await catchUpDailyCharges(account, meta);
  const [insurance, rows, terms] = await Promise.all([
    insuranceTerms(account.id),
    stayCharges(prisma, account.admissionId),
    termsFor(account),
  ]);
  if (!insurance) throw conflict('NO_POLICY', 'This stay has no insurance policy.');
  const lines = await chargeLines(rows, terms);
  const total = netOf(lines);
  const ins = (await insuranceShareOf(account, lines, insurance))!;
  const insuranceShare = Math.min(ins.payer + ins.absorbed, total.net);
  return {
    accountId: account.id,
    payer: insurance.payer,
    cashless: insurance.cashless,
    packageScheme: insurance.packageScheme,
    billable: total.net,
    split: ins.split,
    packageAmount: ins.packageAmount,
    insuranceShare,
    hospitalAbsorbs: Math.min(ins.absorbed, insuranceShare),
    patientShare: total.net - insuranceShare,
    approved: insurance.approved,
    enhancementDue: ins.enhancementDue,
  };
}

export async function dischargeChecklist(id: string, meta: Meta) {
  const account = await loadAccount(id);
  await catchUpDailyCharges(account, meta);
  return checklistOf(account);
}

/**
 * Makes the draft bill(s) from every open charge of the stay (spec W5): drafts made earlier are cancelled first
 * (their charges come back), so the bill can be remade after late charges. Package-covered units become ₹0 lines;
 * a corporate patient gets a company bill and a patient bill for what the company excludes. GST and totals come
 * from recompute, as for every bill.
 */
export async function makeBill(id: string, meta: Meta) {
  const first = await loadAccount(id);
  if (first.status !== 'OPEN') throw notOpen(first.status);
  await catchUpDailyCharges(first, meta);
  const [cash, corporateType] = await Promise.all([
    payerTypeForBilling({ code: 'CASH' }),
    payerTypeForBilling({ code: 'CORPORATE' }),
  ]);
  if (!cash) throw unprocessable('PAYER_TYPE_NOT_FOUND', 'The CASH payer type is missing: run the seed.');
  await prisma.$transaction(async (tx) => {
    const account = await lockAccount(tx, id);
    if (account.status !== 'OPEN') throw notOpen(account.status);
    const terms = await termsFor(account);
    if (terms.corporate && !corporateType) {
      throw unprocessable('PAYER_TYPE_NOT_FOUND', 'The CORPORATE payer type is missing: run the seed.');
    }
    await dropDrafts(tx, account, 'Bill remade', meta);
    const open = await tx.billingCharge.findMany({
      where: { admissionId: account.admissionId, status: 'OPEN' },
      orderBy: [{ createdAt: 'asc' }, { sourceRef: 'asc' }],
    });
    if (!open.length) throw unprocessable('EMPTY_BILL', 'The stay has no charges to bill.');
    const lines = await chargeLines(open, terms);
    const parts: { kind: 'IP' | 'CORPORATE'; lines: ChargeLine[] }[] = [
      { kind: 'IP' as const, lines: lines.filter((l) => l.payer === 'PATIENT') },
      { kind: 'CORPORATE' as const, lines: lines.filter((l) => l.payer === 'COMPANY') },
    ].filter((p) => p.lines.length);
    for (const part of parts) {
      const inv = await tx.billingInvoice.create({
        data: {
          kind: part.kind,
          patientId: account.patientId,
          admissionId: account.admissionId,
          corporateId: part.kind === 'CORPORATE' ? account.corporateId : null,
          payerTypeId: part.kind === 'CORPORATE' ? corporateType!.id : cash.id,
          createdById: meta.actorId,
        },
      });
      await claimCharges(
        tx,
        inv.id,
        account.patientId,
        part.lines.map((l) => l.chargeId),
        account.admissionId,
      );
      let order = 1;
      for (const l of part.lines) {
        const base = {
          invoiceId: inv.id,
          chargeId: l.chargeId,
          serviceId: l.serviceId,
          hsnSac: l.row.hsnSac,
          gstRateBp: l.gstRateBp,
          discount: 0n,
          gst: 0n,
        };
        if (l.includedQty) {
          await tx.billingInvoiceLine.create({
            data: {
              ...base,
              description: `${l.description} (in package)`,
              qty: l.includedQty,
              rate: 0n,
              gross: 0n,
              taxable: 0n,
              amount: 0n,
              packageIncluded: true,
              listAmount: BigInt(l.includedQty * l.rate),
              sortOrder: order++,
            },
          });
        }
        if (l.extraQty) {
          const gross = BigInt(l.extraQty * l.rate);
          await tx.billingInvoiceLine.create({
            data: {
              ...base,
              description: l.description,
              qty: l.extraQty,
              rate: BigInt(l.rate),
              gross,
              taxable: gross,
              amount: gross,
              sortOrder: order++,
            },
          });
        }
      }
      await recompute(tx, inv.id, { bill: 0 });
      const after = await snapshotNow(tx, inv.id);
      await audit(tx, { ...meta, action: 'create', entity: 'billing_invoice', entityId: inv.id, after });
    }
  }, IP_TX);
  return getAccount(id, meta);
}

/** What the company owes on its final bills (net - paid - credited). */
async function companyOutstanding(db: Tx, corporateId: string) {
  const rows = await db.billingInvoice.findMany({
    where: { corporateId, kind: 'CORPORATE', status: 'FINAL' },
    select: { net: true, paid: true, credited: true },
  });
  return rows.reduce((a, r) => a + n(r.net) - n(r.paid) - n(r.credited), 0);
}

/** Marks the account settled and clears the billing item of the discharge checklist (inside the transaction). */
async function settle(tx: Tx, account: AccountRow, meta: Meta) {
  const now = new Date();
  await tx.billingIpAccount.update({
    where: { id: account.id },
    data: { status: 'SETTLED', settledAt: now },
  });
  const cleared = await markChecklistItemDone(
    tx,
    account.admissionId,
    'BILLING',
    'Inpatient bill settled',
    meta,
  );
  await audit(tx, {
    ...meta,
    action: 'settle',
    entity: 'billing_ip_account',
    entityId: account.id,
    before: { status: account.status },
    after: { status: 'SETTLED', checklistCleared: cleared },
  });
}

/** Due on the account's final patient bill(s), inside the transaction. */
async function patientDue(tx: Tx, admissionId: string) {
  const rows = await tx.billingInvoice.findMany({
    where: { admissionId, kind: 'IP', status: 'FINAL' },
    select: { net: true, paid: true, payerShare: true },
  });
  return rows.reduce((a, r) => a + n(r.net) - n(r.paid) - n(r.payerShare), 0);
}

/**
 * Finalises the inpatient bill (spec F7): the checklist must be done (409 DISCHARGE_CHECKLIST_PENDING, errors[]
 * name the open items). A company bill past the company's credit limit needs billing.credit.approve and a reason
 * (422 CREDIT_LIMIT). The drafts get IPB/… numbers; deposits are set against the patient bill (oldest first,
 * never more than due); nothing left to pay settles the account at once.
 */
export async function finalise(
  id: string,
  input: In<typeof S.Finalise>,
  actor: { canApproveCredit: boolean },
  meta: Meta,
) {
  const first = await loadAccount(id);
  if (first.status !== 'OPEN') throw notOpen(first.status);
  await catchUpDailyCharges(first, meta);
  const [insurance, stay, firstTerms] = await Promise.all([
    insuranceTerms(first.id),
    stayCharges(prisma, first.admissionId),
    termsFor(first),
  ]);
  const ins = insurance
    ? await insuranceShareOf(first, await chargeLines(stay, firstTerms), insurance)
    : null;
  const block = insuranceBlock(ins);
  if (block?.code === 'PREAUTH_NOT_APPROVED') throw conflict(block.code, block.detail);
  if (block) throw unprocessable(block.code, block.detail);
  const check = await checklistOf(first);
  if (!check.ready) {
    const open = check.items.filter((i) => !i.ok);
    throw new AppError(
      409,
      'DISCHARGE_CHECKLIST_PENDING',
      `Not ready for the final bill: ${open.map((i) => i.detail).join(' ')}`,
      open.map((i) => ({ path: i.code, message: i.detail })),
    );
  }
  await prisma.$transaction(async (tx) => {
    const account = await lockAccount(tx, id);
    if (account.status !== 'OPEN') throw notOpen(account.status);
    if (await tx.billingCharge.count({ where: { admissionId: account.admissionId, status: 'OPEN' } })) {
      throw conflict('BILL_OUT_OF_DATE', 'New charges came in: make the bill again.');
    }
    const drafts = await tx.billingInvoice.findMany({
      where: { admissionId: account.admissionId, status: 'DRAFT' },
      select: { id: true },
    });
    const locked = [];
    for (const d of drafts) locked.push(await lockInvoice(tx, d.id));
    const company = locked.find((i) => i.kind === 'CORPORATE');
    let overrideReason: string | null = null;
    if (company && account.corporateId) {
      const corp = await tx.billingCorporate.findUniqueOrThrow({ where: { id: account.corporateId } });
      const owed = await companyOutstanding(tx, corp.id);
      if (!withinCredit(n(corp.creditLimit), owed, n(company.net))) {
        if (!input.creditOverrideReason || !actor.canApproveCredit) {
          throw unprocessable(
            'CREDIT_LIMIT',
            `${corp.name} would owe more than its credit limit. ${actor.canApproveCredit ? 'Give a reason to go past it.' : 'Someone with credit approval must finalise it.'}`,
            [{ path: 'body.creditOverrideReason', message: 'Over the credit limit' }],
          );
        }
        overrideReason = input.creditOverrideReason;
      }
    }
    for (const inv of locked) await finalizeLocked(tx, inv, meta);
    const patientBill = locked.find((i) => i.kind === 'IP');
    let adjusted = 0;
    if (patientBill && ins && ins.payer + ins.absorbed > 0) {
      // the insurer / scheme share of the patient bill (never more than the bill after any discount)
      const share = Math.min(n(patientBill.net), ins.payer + ins.absorbed);
      const expected = Math.min(ins.payer, share);
      await tx.billingInvoice.update({ where: { id: patientBill.id }, data: { payerShare: BigInt(share) } });
      patientBill.payerShare = BigInt(share);
      await draftClaimLocked(
        tx,
        {
          accountId: account.id,
          invoiceId: patientBill.id,
          payerId: ins.terms.payer.id,
          expected,
          absorbed: share - expected,
          payerRef: ins.terms.preauth?.id ?? null,
        },
        meta,
      );
    }
    if (patientBill) {
      const due = n(patientBill.net) - n(patientBill.paid) - n(patientBill.payerShare);
      const { left } = await depositsOf(tx, account.id);
      for (const a of allocateDeposits(left, due)) {
        await tx.billingDepositAdjustment.create({
          data: {
            accountId: account.id,
            paymentId: a.paymentId,
            invoiceId: patientBill.id,
            amount: BigInt(a.amount),
            createdById: meta.actorId,
          },
        });
        adjusted += a.amount;
      }
      if (adjusted) {
        await tx.billingInvoice.update({
          where: { id: patientBill.id },
          data: { paid: { increment: BigInt(adjusted) } },
        });
      }
    }
    const now = new Date();
    const after = await tx.billingIpAccount.update({
      where: { id },
      data: {
        status: 'FINALISED',
        finalisedAt: now,
        finalisedById: meta.actorId,
        creditOverrideReason: overrideReason,
      },
    });
    await audit(tx, {
      ...meta,
      action: 'finalise',
      entity: 'billing_ip_account',
      entityId: id,
      before: { status: 'OPEN' },
      after: { status: 'FINALISED', depositsAdjusted: adjusted, creditOverrideReason: overrideReason },
    });
    if ((await patientDue(tx, account.admissionId)) === 0) await settle(tx, after, meta);
  }, IP_TX);
  return getAccount(id, meta);
}

/** Clears billing for discharge once the patient bill is paid in full (409 BALANCE_DUE otherwise). */
export async function clear(id: string, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const account = await lockAccount(tx, id);
    if (account.status === 'OPEN') throw notOpen('OPEN');
    if (account.status === 'SETTLED') return;
    const due = await patientDue(tx, account.admissionId);
    if (due > 0) throw conflict('BALANCE_DUE', `${due} paise is still due on the patient bill.`);
    await settle(tx, account, meta);
  });
  return getAccount(id, meta);
}

/**
 * Asks to refund deposit excess after the final bill (spec F9: refund ≤ paid - billed). The amount is split over
 * the deposits (newest first) as refund requests that another user approves and a cashier pays out, the same two
 * person rule as every refund.
 */
export async function requestDepositRefund(id: string, input: In<typeof S.DepositRefund>, meta: Meta) {
  return prisma.$transaction(async (tx) => {
    const account = await lockAccount(tx, id);
    if (account.status === 'OPEN') {
      throw conflict('ACCOUNT_OPEN', 'Finalise the bill first: the excess is known then.');
    }
    const { rows, left } = await depositsOf(tx, account.id);
    const split = refundFromDeposits(left, input.amount);
    if (!split) {
      throw unprocessable(
        'REFUND_EXCEEDS_PAID',
        `At most ${depositsLeft(left)} paise of the deposits is left to refund.`,
        [{ path: 'body.amount', message: 'More than the deposits left' }],
      );
    }
    const mode = new Map(rows.map((r) => [r.id, r.mode]));
    const items = [];
    for (const s of split) {
      const row = await tx.billingRefund.create({
        data: {
          accountId: account.id,
          paymentId: s.paymentId,
          mode: mode.get(s.paymentId)!,
          amount: BigInt(s.amount),
          reason: input.reason,
          requestedById: meta.actorId,
        },
      });
      const after = toRefund(row);
      await audit(tx, { ...meta, action: 'create', entity: 'billing_refund', entityId: row.id, after });
      items.push(after);
    }
    return { items };
  });
}

/**
 * Reopens a finalised account (spec F7 reopen): deposit adjustments are reversed, the final bills cancelled with
 * credit notes (payments on them must be refunded first: 409 UNREFUNDED_PAYMENTS) and their charges come back
 * open; the billing item of the discharge checklist goes back to pending.
 */
export async function reopen(id: string, input: In<typeof S.Reopen>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const account = await lockAccount(tx, id);
    if (account.status === 'OPEN') throw conflict('ACCOUNT_OPEN', 'The account is already open.');
    const sent = await liveClaims(tx, account.id);
    if (sent.length) {
      throw conflict(
        'CLAIM_SUBMITTED',
        `Claim ${sent.map((c) => c.claimNo).join(', ')} is already with the payer: settle, reject or write it off first.`,
      );
    }
    await cancelDraftClaims(tx, account.id, `Inpatient account reopened: ${input.reason}`, meta);
    const finals = await tx.billingInvoice.findMany({
      where: { admissionId: account.admissionId, status: 'FINAL' },
      select: { id: true },
    });
    const now = new Date();
    for (const f of finals) {
      await lockInvoice(tx, f.id);
      const adj = await tx.billingDepositAdjustment.findMany({
        where: { invoiceId: f.id, reversedAt: null },
      });
      const total = adj.reduce((a, x) => a + x.amount, 0n);
      if (adj.length) {
        await tx.billingDepositAdjustment.updateMany({
          where: { id: { in: adj.map((a) => a.id) } },
          data: { reversedAt: now },
        });
        await tx.billingInvoice.update({ where: { id: f.id }, data: { paid: { decrement: total } } });
      }
      await cancelLocked(
        tx,
        await lockInvoice(tx, f.id),
        `Inpatient account reopened: ${input.reason}`,
        meta,
      );
    }
    await tx.billingIpAccount.update({
      where: { id },
      data: {
        status: 'OPEN',
        finalisedAt: null,
        finalisedById: null,
        settledAt: null,
        creditOverrideReason: null,
      },
    });
    await markChecklistItemPending(
      tx,
      account.admissionId,
      'BILLING',
      `Bill reopened: ${input.reason}`,
      meta,
    );
    await audit(tx, {
      ...meta,
      action: 'reopen',
      entity: 'billing_ip_account',
      entityId: id,
      before: { status: account.status },
      after: { status: 'OPEN', reason: input.reason, billsCancelled: finals.length },
    });
  }, IP_TX);
  return getAccount(id, meta);
}

/** A company's unpaid final bills (due date = finalised + credit days) and the total it owes. */
export async function corporateOutstanding(id: string) {
  const corp = await prisma.billingCorporate.findUnique({ where: { id } });
  if (!corp) throw notFound('CORPORATE_NOT_FOUND', 'Company not found.');
  const rows = await prisma.billingInvoice.findMany({
    where: { corporateId: id, kind: 'CORPORATE', status: 'FINAL' },
    orderBy: { finalizedAt: 'asc' },
    select: { id: true, net: true, paid: true, credited: true, finalizedAt: true },
  });
  const today = dateIST();
  const open = rows.filter((r) => r.net - r.paid - r.credited > 0n);
  const bills = await Promise.all(open.map((r) => getInvoice(r.id)));
  const items = open.map((r, i) => {
    const dueDate = addDays(dateIST(r.finalizedAt!), corp.creditDays);
    return {
      invoice: summaryOf(bills[i]!),
      due: n(r.net - r.paid - r.credited),
      dueDate,
      overdue: dueDate < today,
    };
  });
  return { corporate: toCorporate(corp), total: items.reduce((a, x) => a + x.due, 0), items };
}
