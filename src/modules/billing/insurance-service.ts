// Insurance, TPA and government schemes (A15, spec M08 W2 / W4 / W6, F5 / F6 / F10 / F11).
//
// How an insured stay moves:
//   admission ─ policy recorded (payer, TPA, sum insured, room rent cap, co-pay, cashless or reimbursement)
//      └─ pre-auth DRAFT ─ submit (payer documents) ─> SENT ─> APPROVED(amount) ─ enhance ─> … ─ final ─> FINAL_APPROVED
//         (QUERY and back, REJECTED, CANCELLED on the side)
//   final bill (ip-service.finalise): the patient bill carries the payer's share (payerShare), a DRAFT claim is made
//      └─ claim submit (claim pack) ─> SUBMITTED ─ remittances (UTR, TDS, deductions) ─> SETTLED, or SHORT_PAID
//         ─> appeal / write off (management) / recover from the patient (the patient bill's share drops)
//
// The arithmetic lives in insurance-rules.ts (unit-tested). This file never imports ip-service: ip-service calls
// draftClaimLocked / cancelDraftClaims inside its own transactions.
import type { z } from 'zod';
import type { Prisma } from '../../generated/prisma/client.js';
import { audit } from '../../lib/audit.js';
import { AppError, conflict, notFound, unprocessable } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { toPaise } from '../../lib/money.js';
import { next } from '../../lib/numbering.js';
import { prisma, type Tx } from '../../lib/prisma.js';
import { storage } from '../../lib/storage.js';
import { addDays, dateIST, dbDateToString, stringToDbDate } from '../../lib/time.js';
import { servicesForBilling } from '../masters/service.js';
import { patientBriefs } from '../patient/service.js';
import { getAppSetting } from '../settings/service.js';
import { userNames } from '../users/service.js';
import {
  AGE_BUCKETS,
  afterRemittance,
  ageBucket,
  claimAllows,
  estimateSplit,
  missingDocs,
  OPEN_CLAIM,
  outstandingOf,
  PACKAGE_SCHEMES,
  preauthNext,
  remittanceError,
  type AgeBucket,
  type ClaimStatus,
} from './insurance-rules.js';
import type * as S from './insurance-schemas.js';
import { lockInvoice, type Meta } from './service.js';

type In<T extends z.ZodType> = z.output<T>;
const n = (v: bigint) => toPaise(v);
const iso = (d: Date) => d.toISOString();
const TX = { maxWait: 10_000, timeout: 30_000 } as const;

/** Documents the hospital makes itself: never asked for as an upload. */
const GENERATED_DOCS = ['FINAL_BILL'];
export const DOCUMENT_TYPES: Record<string, string> = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpg',
  'image/png': 'png',
};
export const DOCUMENT_MAX_BYTES = 5 * 1024 * 1024;

const payerNotFound = () => notFound('PAYER_NOT_FOUND', 'Insurer / TPA / scheme not found.');
const accountNotFound = () => notFound('ACCOUNT_NOT_FOUND', 'Inpatient account not found.');
const preauthNotFound = () => notFound('PREAUTH_NOT_FOUND', 'Pre-authorisation not found.');
const claimNotFound = () => notFound('CLAIM_NOT_FOUND', 'Claim not found.');

// ================================================================================================================
// Payers
// ================================================================================================================
type PayerRow = Prisma.BillingInsurancePayerGetPayload<object>;
const toPayer = (p: PayerRow) => ({
  id: p.id,
  code: p.code,
  name: p.name,
  type: p.type,
  channel: p.channel,
  gstin: p.gstin,
  claimDays: p.claimDays,
  tdsBp: p.tdsBp,
  preauthDocs: p.preauthDocs,
  claimDocs: p.claimDocs,
  isActive: p.isActive,
});
const payerBrief = (p: PayerRow) => ({ id: p.id, code: p.code, name: p.name, type: p.type });

export async function listPayers(q: In<typeof S.PayerListQuery>) {
  const rows = await prisma.billingInsurancePayer.findMany({
    where: { ...(q.includeInactive ? {} : { isActive: true }), ...(q.type ? { type: q.type } : {}) },
    orderBy: { name: 'asc' },
  });
  return rows.map(toPayer);
}

export async function createPayer(input: In<typeof S.CreatePayer>, meta: Meta) {
  return prisma.$transaction(async (tx) => {
    if (await tx.billingInsurancePayer.findUnique({ where: { code: input.code } })) {
      throw conflict('CODE_TAKEN', `The code ${input.code} is already used.`);
    }
    const row = await tx.billingInsurancePayer.create({ data: input });
    await audit(tx, {
      ...meta,
      action: 'create',
      entity: 'billing_insurance_payer',
      entityId: row.id,
      after: row,
    });
    return toPayer(row);
  });
}

export async function updatePayer(id: string, input: In<typeof S.UpdatePayer>, meta: Meta) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.billingInsurancePayer.findUnique({ where: { id } });
    if (!before) throw payerNotFound();
    const row = await tx.billingInsurancePayer.update({ where: { id }, data: input });
    await audit(tx, {
      ...meta,
      action: 'update',
      entity: 'billing_insurance_payer',
      entityId: id,
      before,
      after: row,
    });
    return toPayer(row);
  });
}

// ================================================================================================================
// The policy of a stay
// ================================================================================================================
async function lockAccount(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT id FROM billing_ip_accounts WHERE id = ${id}::uuid FOR UPDATE`;
  const row = await tx.billingIpAccount.findUnique({ where: { id } });
  if (!row) throw accountNotFound();
  return row;
}
const notOpen = (status: string) =>
  conflict('ACCOUNT_NOT_OPEN', `The account is ${status.toLowerCase()}: reopen it first.`);

type DocumentRow = Prisma.BillingInsuranceDocumentGetPayload<object>;
type EventRow = {
  action: string;
  fromStatus: string | null;
  toStatus: string;
  amount: bigint | null;
  note: string | null;
  actorId: string;
  at: Date;
};
const toEvent = (names: Map<string, string>) => (e: EventRow) => ({
  action: e.action,
  fromStatus: e.fromStatus,
  toStatus: e.toStatus,
  amount: e.amount === null ? null : n(e.amount),
  note: e.note,
  actor: { id: e.actorId, name: names.get(e.actorId) ?? 'Unknown' },
  at: iso(e.at),
});
const toDocument = (names: Map<string, string>) => (d: DocumentRow) => ({
  id: d.id,
  kind: d.kind,
  preauthId: d.preauthId,
  claimId: d.claimId,
  contentType: d.contentType,
  size: d.size,
  uploadedBy: { id: d.uploadedById, name: names.get(d.uploadedById) ?? 'Unknown' },
  uploadedAt: iso(d.uploadedAt),
  url: storage.signedUrl(d.fileKey),
});

const preauthInclude = { events: { orderBy: { at: 'asc' } } } as const satisfies Prisma.BillingPreauthInclude;
type PreauthRow = Prisma.BillingPreauthGetPayload<{ include: typeof preauthInclude }>;
function toPreauth(
  p: PreauthRow,
  names: Map<string, string>,
  required: readonly string[],
  have: readonly string[],
) {
  return {
    id: p.id,
    accountId: p.accountId,
    status: p.status,
    payerRef: p.payerRef,
    icd10: p.icd10,
    procedure: p.procedure,
    estimate: n(p.estimate),
    approved: n(p.approved),
    queryFrom: p.queryFrom,
    missingDocs: p.status === 'DRAFT' || p.status === 'QUERY' ? missingDocs(required, have) : [],
    events: p.events.map(toEvent(names)),
    createdAt: iso(p.createdAt),
  };
}

/** The policy, pre-auths, documents and claims of a stay. */
export async function accountInsurance(accountId: string) {
  const account = await prisma.billingIpAccount.findUnique({ where: { id: accountId } });
  if (!account) throw accountNotFound();
  const [policy, preauths, documents, claims] = await Promise.all([
    prisma.billingInsurancePolicy.findUnique({ where: { accountId }, include: { payer: true, tpa: true } }),
    prisma.billingPreauth.findMany({
      where: { accountId },
      include: preauthInclude,
      orderBy: { createdAt: 'desc' },
    }),
    prisma.billingInsuranceDocument.findMany({ where: { accountId }, orderBy: { uploadedAt: 'asc' } }),
    prisma.billingClaim.findMany({
      where: { accountId },
      include: claimInclude,
      orderBy: { createdAt: 'desc' },
    }),
  ]);
  const names = await userNames([
    ...preauths.flatMap((p) => p.events.map((e) => e.actorId)),
    ...documents.map((d) => d.uploadedById),
  ]);
  const have = documents.map((d) => d.kind);
  const patients = await patientBriefs([account.patientId]);
  return {
    accountId,
    policy: policy
      ? {
          id: policy.id,
          payer: payerBrief(policy.payer),
          tpa: policy.tpa ? payerBrief(policy.tpa) : null,
          policyNo: policy.policyNo,
          memberId: policy.memberId,
          holderName: policy.holderName,
          validFrom: policy.validFrom ? dbDateToString(policy.validFrom) : null,
          validTo: policy.validTo ? dbDateToString(policy.validTo) : null,
          sumInsured: policy.sumInsured === null ? null : n(policy.sumInsured),
          roomRentCap: policy.roomRentCap === null ? null : n(policy.roomRentCap),
          proportionate: policy.proportionate,
          copayBp: policy.copayBp,
          cashless: policy.cashless,
          exclusions: Array.isArray(policy.exclusions)
            ? (policy.exclusions as { kind: 'SERVICE' | 'CATEGORY' | 'SOURCE'; ref: string }[])
            : [],
          eligibilityNotes: policy.eligibilityNotes,
        }
      : null,
    preauths: preauths.map((p) => toPreauth(p, names, policy?.payer.preauthDocs ?? [], have)),
    documents: documents.map(toDocument(names)),
    claims: claims.map((c) => toClaimSummary(c, patients)),
  };
}

async function activePayer(tx: Tx, id: string, field: string, tpa = false) {
  const p = await tx.billingInsurancePayer.findUnique({ where: { id } });
  if (!p || !p.isActive || (tpa && p.type !== 'TPA') || (!tpa && p.type === 'TPA')) {
    throw unprocessable(
      tpa ? 'TPA_NOT_FOUND' : 'PAYER_NOT_FOUND',
      tpa ? 'Pick an active TPA.' : 'Pick an active insurer or scheme.',
      [{ path: `body.${field}`, message: 'Not found' }],
    );
  }
  return p;
}

/**
 * Records or changes the policy of an open stay (spec W2 "eligibility"). A stay is billed to one payer: a company
 * on the account gives 409 PAYER_CONFLICT. The split of the bill follows the policy at once; the final bill fixes it.
 */
export async function setPolicy(accountId: string, input: In<typeof S.SetPolicy>, meta: Meta) {
  const ids = input.exclusions.filter((r) => r.kind === 'SERVICE').map((r) => r.ref);
  const found = await servicesForBilling(ids.filter((v) => /^[0-9a-f-]{36}$/i.test(v)));
  input.exclusions.forEach((r, i) => {
    if (r.kind === 'SERVICE' && !found.has(r.ref)) {
      throw unprocessable('SERVICE_NOT_FOUND', 'A service in the list was not found.', [
        { path: `body.exclusions.${i}.ref`, message: 'Not found' },
      ]);
    }
  });
  await prisma.$transaction(async (tx) => {
    const account = await lockAccount(tx, accountId);
    if (account.status !== 'OPEN') throw notOpen(account.status);
    if (account.corporateId) {
      throw conflict(
        'PAYER_CONFLICT',
        'This stay is billed to a company: remove the company before adding insurance.',
      );
    }
    await activePayer(tx, input.payerId, 'payerId');
    if (input.tpaId) await activePayer(tx, input.tpaId, 'tpaId', true);
    const data = {
      payerId: input.payerId,
      tpaId: input.tpaId,
      policyNo: input.policyNo,
      memberId: input.memberId,
      holderName: input.holderName,
      validFrom: input.validFrom ? stringToDbDate(input.validFrom) : null,
      validTo: input.validTo ? stringToDbDate(input.validTo) : null,
      sumInsured: input.sumInsured === null ? null : BigInt(input.sumInsured),
      roomRentCap: input.roomRentCap === null ? null : BigInt(input.roomRentCap),
      proportionate: input.proportionate,
      copayBp: input.copayBp,
      cashless: input.cashless,
      exclusions: input.exclusions,
      eligibilityNotes: input.eligibilityNotes,
    };
    const before = await tx.billingInsurancePolicy.findUnique({ where: { accountId } });
    const after = before
      ? await tx.billingInsurancePolicy.update({ where: { accountId }, data })
      : await tx.billingInsurancePolicy.create({ data: { ...data, accountId, createdById: meta.actorId } });
    await audit(tx, {
      ...meta,
      action: before ? 'update' : 'create',
      entity: 'billing_insurance_policy',
      entityId: after.id,
      before,
      after,
    });
  }, TX);
  return accountInsurance(accountId);
}

/** Removes the policy of an open stay (the patient pays, or a company is added); never with a live pre-auth. */
export async function removePolicy(accountId: string, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const account = await lockAccount(tx, accountId);
    if (account.status !== 'OPEN') throw notOpen(account.status);
    const policy = await tx.billingInsurancePolicy.findUnique({ where: { accountId } });
    if (!policy) throw conflict('NO_POLICY', 'This stay has no policy.');
    const live = await tx.billingPreauth.count({
      where: { accountId, status: { notIn: ['REJECTED', 'CANCELLED'] } },
    });
    if (live) throw conflict('PREAUTH_LIVE', 'Cancel the pre-authorisation first.');
    await tx.billingInsurancePolicy.delete({ where: { accountId } });
    await audit(tx, {
      ...meta,
      action: 'delete',
      entity: 'billing_insurance_policy',
      entityId: policy.id,
      before: policy,
    });
  });
  return accountInsurance(accountId);
}

// ================================================================================================================
// Pre-authorisation
// ================================================================================================================
async function lockPreauth(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT id FROM billing_preauths WHERE id = ${id}::uuid FOR UPDATE`;
  const row = await tx.billingPreauth.findUnique({ where: { id } });
  if (!row) throw preauthNotFound();
  return row;
}

async function preauthView(id: string) {
  const p = await prisma.billingPreauth.findUniqueOrThrow({ where: { id }, include: preauthInclude });
  const [policy, docs, names] = await Promise.all([
    prisma.billingInsurancePolicy.findUnique({ where: { accountId: p.accountId }, include: { payer: true } }),
    prisma.billingInsuranceDocument.findMany({ where: { accountId: p.accountId }, select: { kind: true } }),
    userNames(p.events.map((e) => e.actorId)),
  ]);
  return toPreauth(
    p,
    names,
    policy?.payer.preauthDocs ?? [],
    docs.map((d) => d.kind),
  );
}

/** Starts a pre-authorisation for an insured open stay (one live request per stay: 409 PREAUTH_EXISTS). */
export async function createPreauth(accountId: string, input: In<typeof S.CreatePreauth>, meta: Meta) {
  const id = await prisma.$transaction(async (tx) => {
    const account = await lockAccount(tx, accountId);
    if (account.status !== 'OPEN') throw notOpen(account.status);
    if (!(await tx.billingInsurancePolicy.findUnique({ where: { accountId } }))) {
      throw conflict('NO_POLICY', 'Record the policy first.');
    }
    const live = await tx.billingPreauth.findFirst({
      where: { accountId, status: { notIn: ['REJECTED', 'CANCELLED'] } },
    });
    if (live)
      throw conflict('PREAUTH_EXISTS', 'This stay already has a pre-authorisation: enhance it instead.');
    const row = await tx.billingPreauth.create({
      data: {
        accountId,
        estimate: BigInt(input.estimate),
        icd10: input.icd10,
        procedure: input.procedure,
        createdById: meta.actorId,
        events: {
          create: {
            action: 'create',
            toStatus: 'DRAFT',
            amount: BigInt(input.estimate),
            note: input.note,
            actorId: meta.actorId,
          },
        },
      },
    });
    await audit(tx, { ...meta, action: 'create', entity: 'billing_preauth', entityId: row.id, after: row });
    return row.id;
  });
  return preauthView(id);
}

/**
 * Moves a pre-auth on (insurance-rules.preauthNext). submit and reply check the payer's document list
 * (422 PREAUTH_DOCS_MISSING); approve records the TOTAL approved so far; enhance / final record the amount asked.
 */
export async function preauthAction(id: string, input: In<typeof S.PreauthAction>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const p = await lockPreauth(tx, id);
    const from = p.status;
    const to = preauthNext(from, input.action, p.queryFrom);
    if (!to) {
      throw conflict(
        'PREAUTH_STEP_NOT_ALLOWED',
        `A pre-authorisation that is ${from.toLowerCase().replace('_', ' ')} cannot take "${input.action}".`,
      );
    }
    if (input.action === 'submit' || input.action === 'reply') {
      const policy = await tx.billingInsurancePolicy.findUnique({
        where: { accountId: p.accountId },
        include: { payer: true },
      });
      const docs = await tx.billingInsuranceDocument.findMany({
        where: { accountId: p.accountId },
        select: { kind: true },
      });
      const missing = missingDocs(
        policy?.payer.preauthDocs ?? [],
        docs.map((d) => d.kind),
      );
      if (missing.length) {
        throw unprocessable(
          'PREAUTH_DOCS_MISSING',
          `Upload these documents first: ${missing.join(', ')}.`,
          missing.map((k) => ({ path: k, message: 'Missing' })),
        );
      }
    }
    const data: Prisma.BillingPreauthUpdateInput = {
      status: to,
      queryFrom: input.action === 'query' ? from : input.action === 'reply' ? null : p.queryFrom,
      ...(input.payerRef ? { payerRef: input.payerRef } : {}),
      ...(input.action === 'approve' ? { approved: BigInt(input.amount!) } : {}),
    };
    const after = await tx.billingPreauth.update({ where: { id }, data });
    await tx.billingPreauthEvent.create({
      data: {
        preauthId: id,
        action: input.action,
        fromStatus: from,
        toStatus: to,
        amount: input.amount === undefined ? null : BigInt(input.amount),
        note: input.note,
        actorId: meta.actorId,
      },
    });
    await audit(tx, {
      ...meta,
      action: `preauth_${input.action}`,
      entity: 'billing_preauth',
      entityId: id,
      before: { status: from, approved: n(p.approved) },
      after: { status: to, approved: n(after.approved) },
    });
  });
  return preauthView(id);
}

/** The desk's worklist: pre-auths by status (default: everything waiting on someone), newest first. */
export async function listPreauths(q: In<typeof S.PreauthListQuery>) {
  const rows = await prisma.billingPreauth.findMany({
    where: q.status
      ? { status: q.status }
      : { status: { in: ['DRAFT', 'SENT', 'QUERY', 'ENHANCEMENT_SENT', 'FINAL_SENT'] } },
    include: { ...preauthInclude, account: { include: { policy: { include: { payer: true } } } } },
    orderBy: { createdAt: 'desc' },
    take: q.limit,
  });
  const accountIds = [...new Set(rows.map((r) => r.accountId))];
  const [patients, docs, names] = await Promise.all([
    patientBriefs([...new Set(rows.map((r) => r.account.patientId))]),
    prisma.billingInsuranceDocument.findMany({
      where: { accountId: { in: accountIds } },
      select: { accountId: true, kind: true },
    }),
    userNames(rows.flatMap((r) => r.events.map((e) => e.actorId))),
  ]);
  return rows.flatMap((r) => {
    const policy = r.account.policy;
    if (!policy) return [];
    const p = patients.get(r.account.patientId);
    const have = docs.filter((d) => d.accountId === r.accountId).map((d) => d.kind);
    return [
      {
        ...toPreauth(r, names, policy.payer.preauthDocs, have),
        patient: p ? { id: p.id, uhid: p.uhid, fullName: p.fullName } : null,
        payer: payerBrief(policy.payer),
      },
    ];
  });
}

// ================================================================================================================
// Documents
// ================================================================================================================
/** Stores a document for the payer (lib/storage first; the row points at it). */
export async function uploadDocument(
  accountId: string,
  q: In<typeof S.DocumentQuery>,
  file: { data: Buffer; contentType: string },
  meta: Meta,
) {
  const ext = DOCUMENT_TYPES[file.contentType];
  if (!ext) throw new AppError(415, 'FILE_TYPE_NOT_ALLOWED', 'Upload a PDF, JPEG or PNG file.');
  if (!file.data.length) throw unprocessable('FILE_EMPTY', 'The file is empty.');
  const account = await prisma.billingIpAccount.findUnique({ where: { id: accountId } });
  if (!account) throw accountNotFound();
  if (q.preauthId && !(await prisma.billingPreauth.count({ where: { id: q.preauthId, accountId } }))) {
    throw unprocessable('PREAUTH_NOT_FOUND', 'That pre-authorisation is not on this stay.', [
      { path: 'query.preauthId', message: 'Not found' },
    ]);
  }
  if (q.claimId && !(await prisma.billingClaim.count({ where: { id: q.claimId, accountId } }))) {
    throw unprocessable('CLAIM_NOT_FOUND', 'That claim is not on this stay.', [
      { path: 'query.claimId', message: 'Not found' },
    ]);
  }
  const docId = newId();
  const fileKey = `insurance/${accountId}/${docId}.${ext}`;
  await storage.put(fileKey, file.data, file.contentType);
  const row = await prisma.$transaction(async (tx) => {
    const created = await tx.billingInsuranceDocument.create({
      data: {
        id: docId,
        accountId,
        preauthId: q.preauthId ?? null,
        claimId: q.claimId ?? null,
        kind: q.kind,
        fileKey,
        contentType: file.contentType,
        size: file.data.length,
        uploadedById: meta.actorId,
      },
    });
    await audit(tx, {
      ...meta,
      action: 'upload',
      entity: 'billing_insurance_document',
      entityId: docId,
      after: created,
    });
    return created;
  });
  return toDocument(await userNames([meta.actorId]))(row);
}

// ================================================================================================================
// Claims
// ================================================================================================================
const claimInclude = {
  payer: true,
  invoice: { select: { invoiceNo: true } },
  account: { select: { patientId: true } },
} as const satisfies Prisma.BillingClaimInclude;
type ClaimRow = Prisma.BillingClaimGetPayload<{ include: typeof claimInclude }>;
const moneyOf = (c: Pick<ClaimRow, 'expected' | 'settled' | 'writtenOff' | 'recovered'>) => ({
  expected: n(c.expected),
  settled: n(c.settled),
  writtenOff: n(c.writtenOff),
  recovered: n(c.recovered),
});

function toClaimSummary(c: ClaimRow, patients: Awaited<ReturnType<typeof patientBriefs>>) {
  const p = patients.get(c.account.patientId);
  const dueBy = dbDateToString(c.dueBy);
  return {
    id: c.id,
    claimNo: c.claimNo,
    accountId: c.accountId,
    invoiceId: c.invoiceId,
    invoiceNo: c.invoice.invoiceNo,
    patient: p ? { id: p.id, uhid: p.uhid, fullName: p.fullName } : null,
    payer: payerBrief(c.payer),
    status: c.status,
    expected: n(c.expected),
    absorbed: n(c.absorbed),
    settled: n(c.settled),
    tds: n(c.tds),
    writtenOff: n(c.writtenOff),
    recovered: n(c.recovered),
    outstanding: outstandingOf(moneyOf(c)),
    payerRef: c.payerRef,
    dueBy,
    overdue: c.status === 'DRAFT' && dueBy < dateIST(),
    submittedAt: c.submittedAt ? iso(c.submittedAt) : null,
    createdAt: iso(c.createdAt),
  };
}

/**
 * Makes the DRAFT claim of a final insured bill, inside ip-service.finalise's transaction. It must be sent within
 * the payer's claim days (spec F6). Numbered from the CLAIM series (CLM).
 */
export async function draftClaimLocked(
  tx: Tx,
  c: {
    accountId: string;
    invoiceId: string;
    payerId: string;
    expected: number;
    absorbed: number;
    payerRef: string | null;
  },
  meta: Meta,
) {
  const payer = await tx.billingInsurancePayer.findUniqueOrThrow({ where: { id: c.payerId } });
  const preauth = await tx.billingPreauth.findFirst({
    where: { accountId: c.accountId, status: { notIn: ['REJECTED', 'CANCELLED'] } },
    orderBy: { createdAt: 'desc' },
  });
  const now = new Date();
  const row = await tx.billingClaim.create({
    data: {
      claimNo: await next(tx, 'CLAIM', now),
      accountId: c.accountId,
      invoiceId: c.invoiceId,
      payerId: c.payerId,
      expected: BigInt(c.expected),
      absorbed: BigInt(c.absorbed),
      payerRef: preauth?.payerRef ?? null,
      dueBy: stringToDbDate(addDays(dateIST(now), payer.claimDays)),
      createdById: meta.actorId,
      events: {
        create: { action: 'create', toStatus: 'DRAFT', amount: BigInt(c.expected), actorId: meta.actorId },
      },
    },
  });
  await audit(tx, { ...meta, action: 'create', entity: 'billing_claim', entityId: row.id, after: row });
  return row;
}

/** Cancels the account's DRAFT claims (the account is being reopened; the bill they claim is cancelled). */
export async function cancelDraftClaims(tx: Tx, accountId: string, reason: string, meta: Meta) {
  const drafts = await tx.billingClaim.findMany({ where: { accountId, status: 'DRAFT' } });
  for (const d of drafts) {
    await tx.billingClaim.update({ where: { id: d.id }, data: { status: 'CANCELLED' } });
    await tx.billingClaimEvent.create({
      data: {
        claimId: d.id,
        action: 'cancel',
        fromStatus: 'DRAFT',
        toStatus: 'CANCELLED',
        note: reason,
        actorId: meta.actorId,
      },
    });
    await audit(tx, {
      ...meta,
      action: 'cancel',
      entity: 'billing_claim',
      entityId: d.id,
      before: { status: 'DRAFT' },
      after: { status: 'CANCELLED', reason },
    });
  }
}

async function lockClaim(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT id FROM billing_claims WHERE id = ${id}::uuid FOR UPDATE`;
  const row = await tx.billingClaim.findUnique({ where: { id } });
  if (!row) throw claimNotFound();
  return row;
}

async function claimMissingDocs(db: Tx | typeof prisma, claim: { accountId: string; payerId: string }) {
  const [payer, docs] = await Promise.all([
    db.billingInsurancePayer.findUniqueOrThrow({ where: { id: claim.payerId } }),
    db.billingInsuranceDocument.findMany({ where: { accountId: claim.accountId }, select: { kind: true } }),
  ]);
  return missingDocs(
    payer.claimDocs.filter((k) => !GENERATED_DOCS.includes(k)),
    docs.map((d) => d.kind),
  );
}

export async function listClaims(q: In<typeof S.ClaimListQuery>) {
  const rows = await prisma.billingClaim.findMany({
    where: {
      ...(q.status ? { status: q.status } : q.open ? { status: { in: [...OPEN_CLAIM] } } : {}),
      ...(q.payerId ? { payerId: q.payerId } : {}),
    },
    include: claimInclude,
    orderBy: { createdAt: 'desc' },
    take: q.limit,
  });
  const patients = await patientBriefs([...new Set(rows.map((r) => r.account.patientId))]);
  return rows.map((r) => toClaimSummary(r, patients));
}

export async function getClaim(id: string) {
  const c = await prisma.billingClaim.findUnique({
    where: { id },
    include: {
      ...claimInclude,
      events: { orderBy: { at: 'asc' } },
      settlements: { orderBy: { createdAt: 'asc' } },
    },
  });
  if (!c) throw claimNotFound();
  const [patients, names, missing] = await Promise.all([
    patientBriefs([c.account.patientId]),
    userNames([...c.events.map((e) => e.actorId), ...c.settlements.map((s) => s.createdById)]),
    claimMissingDocs(prisma, c),
  ]);
  return {
    ...toClaimSummary(c, patients),
    queryFrom: c.queryFrom,
    missingDocs: c.status === 'DRAFT' || c.status === 'QUERY' ? missing : [],
    events: c.events.map(toEvent(names)),
    settlements: c.settlements.map((s) => ({
      id: s.id,
      utr: s.utr,
      paidOn: dbDateToString(s.paidOn),
      gross: n(s.gross),
      tds: n(s.tds),
      net: n(s.net),
      deductions: Array.isArray(s.deductions) ? (s.deductions as { reason: string; amount: number }[]) : [],
      createdBy: { id: s.createdById, name: names.get(s.createdById) ?? 'Unknown' },
      createdAt: iso(s.createdAt),
    })),
  };
}

async function claimEvent(
  tx: Tx,
  claimId: string,
  e: { action: string; from: ClaimStatus; to: ClaimStatus; amount?: number; note?: string | null },
  meta: Meta,
) {
  await tx.billingClaimEvent.create({
    data: {
      claimId,
      action: e.action,
      fromStatus: e.from,
      toStatus: e.to,
      amount: e.amount === undefined ? null : BigInt(e.amount),
      note: e.note ?? null,
      actorId: meta.actorId,
    },
  });
  await audit(tx, {
    ...meta,
    action: `claim_${e.action}`,
    entity: 'billing_claim',
    entityId: claimId,
    before: { status: e.from },
    after: { status: e.to, ...(e.amount === undefined ? {} : { amount: e.amount }), note: e.note ?? null },
  });
}

const stepNotAllowed = (status: string, action: string) =>
  conflict(
    'CLAIM_STEP_NOT_ALLOWED',
    `A claim that is ${status.toLowerCase().replace('_', ' ')} cannot take "${action}".`,
  );

/** submit (claim pack complete: 422 CLAIM_DOCS_MISSING), query, reply, reject, appeal (spec F6 / F11). */
export async function claimAction(id: string, input: In<typeof S.ClaimAction>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const c = await lockClaim(tx, id);
    const from = c.status;
    if (!claimAllows(from, input.action)) throw stepNotAllowed(from, input.action);
    if (input.action === 'submit' || input.action === 'reply') {
      const missing = await claimMissingDocs(tx, c);
      if (missing.length) {
        throw unprocessable(
          'CLAIM_DOCS_MISSING',
          `Upload these documents first: ${missing.join(', ')}.`,
          missing.map((k) => ({ path: k, message: 'Missing' })),
        );
      }
    }
    const to: ClaimStatus =
      input.action === 'submit'
        ? 'SUBMITTED'
        : input.action === 'query'
          ? 'QUERY'
          : input.action === 'reply'
            ? (c.queryFrom ?? 'SUBMITTED')
            : input.action === 'reject'
              ? 'REJECTED'
              : 'APPEALED';
    await tx.billingClaim.update({
      where: { id },
      data: {
        status: to,
        queryFrom: input.action === 'query' ? from : input.action === 'reply' ? null : c.queryFrom,
        ...(input.action === 'submit' ? { submittedAt: new Date() } : {}),
        ...(input.payerRef ? { payerRef: input.payerRef } : {}),
      },
    });
    await claimEvent(tx, id, { action: input.action, from, to, note: input.note }, meta);
  });
  return getClaim(id);
}

/**
 * Records a remittance (spec F10): net = gross - TDS (422 SETTLEMENT_MISMATCH), never more than still owed
 * (422 SETTLEMENT_EXCEEDS_CLAIM), one row per UTR (409 DUPLICATE_UTR). Nothing left → SETTLED; the payer's final
 * word with something left → SHORT_PAID (then appeal, write off or recover from the patient).
 */
export async function recordSettlement(id: string, input: In<typeof S.RecordSettlement>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const c = await lockClaim(tx, id);
    const from = c.status;
    if (!claimAllows(from, 'settle')) throw stepNotAllowed(from, 'settle');
    const money = moneyOf(c);
    const err = remittanceError(money, input);
    if (err === 'SETTLEMENT_EXCEEDS_CLAIM') {
      throw unprocessable(err, `Only ${outstandingOf(money)} paise is still owed on this claim.`, [
        { path: 'body.gross', message: 'More than owed' },
      ]);
    }
    if (err) {
      throw unprocessable(err, 'Net must be gross minus TDS, and deductions at most what is left unpaid.', [
        { path: 'body.net', message: 'Does not add up' },
      ]);
    }
    if (
      await tx.billingClaimSettlement.findUnique({ where: { claimId_utr: { claimId: id, utr: input.utr } } })
    ) {
      throw conflict('DUPLICATE_UTR', `UTR ${input.utr} is already recorded on this claim.`);
    }
    await tx.billingClaimSettlement.create({
      data: {
        claimId: id,
        utr: input.utr,
        paidOn: stringToDbDate(input.paidOn),
        gross: BigInt(input.gross),
        tds: BigInt(input.tds),
        net: BigInt(input.net),
        deductions: input.deductions,
        createdById: meta.actorId,
      },
    });
    const settled = money.settled + input.gross;
    const to = afterRemittance({ ...money, settled }, from, input.final);
    await tx.billingClaim.update({
      where: { id },
      data: { settled: BigInt(settled), tds: { increment: BigInt(input.tds) }, status: to },
    });
    await claimEvent(
      tx,
      id,
      {
        action: 'settle',
        from,
        to,
        amount: input.gross,
        note: `UTR ${input.utr}${input.final ? ' (final)' : ''}`,
      },
      meta,
    );
  }, TX);
  return getClaim(id);
}

/** Management writes off what the payer did not pay (short payment or rejection): the claim closes. */
export async function writeOff(id: string, input: In<typeof S.CloseShortfall>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const c = await lockClaim(tx, id);
    const from = c.status;
    if (!claimAllows(from, 'resolve')) throw stepNotAllowed(from, 'write-off');
    const left = outstandingOf(moneyOf(c));
    await tx.billingClaim.update({
      where: { id },
      data: { writtenOff: { increment: BigInt(left) }, status: 'WRITTEN_OFF' },
    });
    await claimEvent(
      tx,
      id,
      { action: 'write_off', from, to: 'WRITTEN_OFF', amount: left, note: input.reason },
      meta,
    );
  });
  return getClaim(id);
}

/**
 * Moves what the payer did not pay to the patient (spec F10 "patient liability"): the patient bill's payer share
 * drops by it, so the bill shows it due. Never on a package scheme (the patient is never charged, BR-14).
 */
export async function recover(id: string, input: In<typeof S.CloseShortfall>, meta: Meta) {
  await prisma.$transaction(async (tx) => {
    const c = await lockClaim(tx, id);
    const from = c.status;
    if (!claimAllows(from, 'resolve')) throw stepNotAllowed(from, 'recover');
    const payer = await tx.billingInsurancePayer.findUniqueOrThrow({ where: { id: c.payerId } });
    if (PACKAGE_SCHEMES.includes(payer.type)) {
      throw conflict(
        'SCHEME_NO_PATIENT_CHARGE',
        `${payer.name} patients are never charged: write the shortfall off.`,
      );
    }
    const left = outstandingOf(moneyOf(c));
    const inv = await lockInvoice(tx, c.invoiceId);
    if (inv.status !== 'FINAL') throw conflict('INVOICE_NOT_FINAL', 'The bill of this claim is not final.');
    await tx.billingInvoice.update({
      where: { id: inv.id },
      data: { payerShare: { decrement: BigInt(left) } },
    });
    await tx.billingClaim.update({
      where: { id },
      data: { recovered: { increment: BigInt(left) }, status: 'RECOVERED' },
    });
    await claimEvent(
      tx,
      id,
      { action: 'recover', from, to: 'RECOVERED', amount: left, note: input.reason },
      meta,
    );
  });
  return getClaim(id);
}

/**
 * The claim pack (spec F6): the final bill PDF, the discharge summary and every uploaded document, with what the
 * payer asks for and is still missing.
 */
export async function claimPack(id: string) {
  const c = await prisma.billingClaim.findUnique({ where: { id }, include: { payer: true } });
  if (!c) throw claimNotFound();
  const docs = await prisma.billingInsuranceDocument.findMany({
    where: { accountId: c.accountId },
    orderBy: { uploadedAt: 'asc' },
  });
  const kinds = docs.map((d) => d.kind);
  const items = [
    {
      kind: 'FINAL_BILL',
      title: 'Final bill',
      url: `/api/v1/billing/invoices/${c.invoiceId}/pdf`,
      present: true,
    },
    ...c.payer.claimDocs
      .filter((k) => !GENERATED_DOCS.includes(k) && !kinds.includes(k))
      .map((k) => ({ kind: k, title: k.replaceAll('_', ' ').toLowerCase(), url: null, present: false })),
    ...docs.map((d) => ({
      kind: d.kind,
      title: d.kind.replaceAll('_', ' ').toLowerCase(),
      url: storage.signedUrl(d.fileKey),
      present: true,
    })),
  ];
  return {
    claimId: c.id,
    claimNo: c.claimNo,
    items,
    missingDocs: await claimMissingDocs(prisma, c),
  };
}

// ================================================================================================================
// AR ageing and the estimate
// ================================================================================================================
const emptyBuckets = () => Object.fromEntries(AGE_BUCKETS.map((b) => [b, 0])) as Record<AgeBucket, number>;

/**
 * What payers owe, by age (spec F11): open claims by the day they were sent, company bills by the day they were
 * finalised. 0-30 / 31-60 / 61-90 / 90+ days.
 */
export async function ageing() {
  const today = dateIST();
  const [claims, corporate] = await Promise.all([
    prisma.billingClaim.findMany({ where: { status: { in: [...OPEN_CLAIM] } }, include: { payer: true } }),
    prisma.billingInvoice.findMany({
      where: { kind: 'CORPORATE', status: 'FINAL', corporateId: { not: null } },
      include: { corporate: { select: { id: true, code: true, name: true } } },
    }),
  ]);
  const rows = new Map<
    string,
    {
      kind: 'CLAIM' | 'CORPORATE';
      payer: { id: string; code: string; name: string };
      buckets: Record<AgeBucket, number>;
      total: number;
      count: number;
    }
  >();
  const totals = emptyBuckets();
  const add = (
    kind: 'CLAIM' | 'CORPORATE',
    payer: { id: string; code: string; name: string },
    since: Date,
    amount: number,
  ) => {
    if (amount <= 0) return;
    const key = `${kind}:${payer.id}`;
    const row = rows.get(key) ?? { kind, payer, buckets: emptyBuckets(), total: 0, count: 0 };
    const b = ageBucket(dateIST(since), today);
    row.buckets[b] += amount;
    row.total += amount;
    row.count += 1;
    totals[b] += amount;
    rows.set(key, row);
  };
  for (const c of claims) {
    add(
      'CLAIM',
      { id: c.payer.id, code: c.payer.code, name: c.payer.name },
      c.submittedAt ?? c.createdAt,
      outstandingOf(moneyOf(c)),
    );
  }
  for (const i of corporate) {
    if (!i.corporate) continue;
    add('CORPORATE', i.corporate, i.finalizedAt ?? i.createdAt, n(i.net) - n(i.paid) - n(i.credited));
  }
  return {
    asOf: today,
    rows: [...rows.values()].sort((a, b) => b.total - a.total),
    totals,
  };
}

/** The admission desk's estimate of a planned stay (spec W2 / BR-12): the patient's share with a room above the cap. */
export async function estimate(input: In<typeof S.Estimate>) {
  const [associatedSources, capExemptCategories] = await Promise.all([
    getAppSetting('insurance.associatedSources'),
    getAppSetting('insurance.capExemptCategories'),
  ]);
  return estimateSplit(
    input,
    {
      roomRentCap: input.roomRentCap,
      proportionate: input.proportionate,
      copayBp: input.copayBp,
      sumInsured: input.sumInsured,
    },
    { associatedSources, capExemptCategories },
  );
}
