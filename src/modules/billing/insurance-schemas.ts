// Insurance, TPA and government schemes (A15, spec M08 W2 / W4 / W6, F5 / F6 / F10 / F11): request / response
// schemas and OpenAPI paths for payers, the policy of an inpatient stay, pre-authorisation, documents, claims,
// remittances, AR ageing and the admission estimate.
import { z } from 'zod';
import { problemResponses, registry } from '../../lib/openapi.js';
import { AGE_BUCKETS } from './insurance-rules.js';
import { Exclusion } from './ip-schemas.js';

const DateTime = z.string().openapi({ format: 'date-time' });
const IsoDate = z.iso.date().openapi({ description: 'YYYY-MM-DD', example: '2027-01-04' });
const Uuid = z.uuid();
const Paise = z
  .number()
  .int()
  .min(0)
  .max(Number.MAX_SAFE_INTEGER)
  .openapi({ description: 'Paise (₹1 = 100)' });
const PositivePaise = Paise.min(1, 'More than zero');
const Bp = z.number().int().min(0).max(10_000).openapi({ description: 'Basis points (10 000 = 100 %)' });
const Reason = z.string().trim().min(3, 'At least 3 characters').max(500);
const Code = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9][A-Z0-9_-]{0,29}$/, 'Letters, digits, _ and - (up to 30)');
const Optional = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => (v ? v : null));
const Person = z.object({ id: Uuid, name: z.string() });
export const IdParams = z.object({ id: Uuid });

// ---- payers -------------------------------------------------------------------------------------------------------
export const PayerType = z.enum(['INSURER', 'TPA', 'PMJAY', 'CGHS', 'ECHS', 'STATE_SCHEME']).openapi({
  description: 'PMJAY and STATE_SCHEME pay a package and never the patient (spec BR-14)',
});
export const Channel = z.enum(['NHCX', 'TMS', 'PORTAL', 'EMAIL']).openapi({
  description: 'How claims go out: NHCX (insurers), TMS (PM-JAY), the payer’s portal, or email',
});
const DocKinds = z
  .array(Code)
  .max(30)
  .transform((v) => [...new Set(v)])
  .openapi({ description: 'Document kinds the payer asks for, e.g. ID_PROOF, POLICY_CARD, INVESTIGATIONS' });
export const Payer = registry.register(
  'InsurancePayer',
  z.object({
    id: Uuid,
    code: z.string(),
    name: z.string(),
    type: PayerType,
    channel: Channel,
    gstin: z.string().nullable(),
    claimDays: z.number().int().openapi({ description: 'Days after the final bill to send the claim' }),
    tdsBp: z.number().int().openapi({ description: 'TDS the payer usually deducts (basis points)' }),
    preauthDocs: z.array(z.string()),
    claimDocs: z.array(z.string()),
    isActive: z.boolean(),
  }),
);
export const PayerListQuery = z.object({
  type: PayerType.optional(),
  includeInactive: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});
export const CreatePayer = registry.register(
  'InsuranceCreatePayer',
  z.object({
    code: Code,
    name: z.string().trim().min(2).max(120),
    type: PayerType,
    channel: Channel.default('PORTAL'),
    gstin: Optional(15),
    claimDays: z.number().int().min(1).max(365).default(30),
    tdsBp: Bp.default(1000),
    preauthDocs: DocKinds.default([]),
    claimDocs: DocKinds.default([]),
  }),
);
export const UpdatePayer = registry.register(
  'InsuranceUpdatePayer',
  CreatePayer.omit({ code: true, type: true })
    .partial()
    .extend({ isActive: z.boolean().optional() })
    .refine((v) => Object.keys(v).length > 0, 'Nothing to change'),
);

// ---- the policy of a stay ---------------------------------------------------------------------------------------
export const SetPolicy = registry.register(
  'InsuranceSetPolicy',
  z
    .object({
      payerId: Uuid,
      tpaId: Uuid.nullish().transform((v) => v ?? null),
      policyNo: z.string().trim().min(2).max(60),
      memberId: Optional(60),
      holderName: Optional(120),
      validFrom: IsoDate.nullish().transform((v) => v ?? null),
      validTo: IsoDate.nullish().transform((v) => v ?? null),
      sumInsured: PositivePaise.nullish().transform((v) => v ?? null),
      roomRentCap: PositivePaise.nullish()
        .transform((v) => v ?? null)
        .openapi({ description: 'Room rent the policy pays per day (GST included); null = no cap' }),
      proportionate: z
        .boolean()
        .default(true)
        .openapi({ description: 'Room above the cap: associated charges paid only in proportion' }),
      copayBp: Bp.default(0),
      cashless: z
        .boolean()
        .default(true)
        .openapi({ description: 'false = reimbursement: the patient pays and claims from the insurer' }),
      exclusions: z
        .array(Exclusion)
        .max(100)
        .default([])
        .openapi({ description: 'What the policy does not pay (a service, a service category or a source)' }),
      eligibilityNotes: Optional(1000),
    })
    .refine((v) => !v.validFrom || !v.validTo || v.validFrom <= v.validTo, {
      path: ['validTo'],
      message: 'Before the start date',
    }),
);
const PayerBrief = z.object({ id: Uuid, code: z.string(), name: z.string(), type: PayerType });
export const PreauthStatus = z.enum([
  'DRAFT',
  'SENT',
  'QUERY',
  'APPROVED',
  'ENHANCEMENT_SENT',
  'FINAL_SENT',
  'FINAL_APPROVED',
  'REJECTED',
  'CANCELLED',
]);
const Event = z.object({
  action: z.string(),
  fromStatus: z.string().nullable(),
  toStatus: z.string(),
  amount: Paise.nullable(),
  note: z.string().nullable(),
  actor: Person,
  at: DateTime,
});
export const Preauth = registry.register(
  'InsurancePreauth',
  z.object({
    id: Uuid,
    accountId: Uuid,
    status: PreauthStatus,
    payerRef: z.string().nullable(),
    icd10: z.string().nullable(),
    procedure: z.string().nullable(),
    estimate: Paise,
    approved: Paise.openapi({ description: 'The total approved so far (enhancements included)' }),
    queryFrom: PreauthStatus.nullable(),
    missingDocs: z
      .array(z.string())
      .openapi({ description: 'Document kinds the payer asks for, not uploaded yet' }),
    events: z.array(Event),
    createdAt: DateTime,
  }),
);
export const Document = registry.register(
  'InsuranceDocument',
  z.object({
    id: Uuid,
    kind: z.string(),
    preauthId: Uuid.nullable(),
    claimId: Uuid.nullable(),
    contentType: z.string(),
    size: z.number().int(),
    uploadedBy: Person,
    uploadedAt: DateTime,
    url: z.string().openapi({ description: 'Signed download link (5 minutes)' }),
  }),
);
export const ClaimStatus = z.enum([
  'DRAFT',
  'SUBMITTED',
  'QUERY',
  'SETTLED',
  'SHORT_PAID',
  'REJECTED',
  'APPEALED',
  'WRITTEN_OFF',
  'RECOVERED',
  'CANCELLED',
]);
export const ClaimSummary = registry.register(
  'InsuranceClaimSummary',
  z.object({
    id: Uuid,
    claimNo: z.string(),
    accountId: Uuid,
    invoiceId: Uuid,
    invoiceNo: z.string().nullable(),
    patient: z.object({ id: Uuid, uhid: z.string(), fullName: z.string() }).nullable(),
    payer: PayerBrief,
    status: ClaimStatus,
    expected: Paise.openapi({ description: 'What the payer should pay' }),
    absorbed: Paise.openapi({
      description: 'Package scheme: the part above the package the hospital carries',
    }),
    settled: Paise.openapi({ description: 'Paid by the payer so far (gross, before TDS)' }),
    tds: Paise,
    writtenOff: Paise,
    recovered: Paise.openapi({ description: 'Moved back to the patient' }),
    outstanding: Paise,
    payerRef: z.string().nullable(),
    dueBy: IsoDate.openapi({ description: 'Send the claim by this day (final bill + payer claim days)' }),
    overdue: z.boolean().openapi({ description: 'A draft past its due day' }),
    submittedAt: DateTime.nullable(),
    createdAt: DateTime,
  }),
);
export const Settlement = z.object({
  id: Uuid,
  utr: z.string(),
  paidOn: IsoDate,
  gross: Paise,
  tds: Paise,
  net: Paise,
  deductions: z.array(z.object({ reason: z.string(), amount: Paise })),
  createdBy: Person,
  createdAt: DateTime,
});
export const Claim = registry.register(
  'InsuranceClaim',
  ClaimSummary.extend({
    queryFrom: ClaimStatus.nullable(),
    missingDocs: z.array(z.string()),
    events: z.array(Event),
    settlements: z.array(Settlement),
  }),
);
export const PolicyView = registry.register(
  'InsuranceAccountInsurance',
  z.object({
    accountId: Uuid,
    policy: z
      .object({
        id: Uuid,
        payer: PayerBrief,
        tpa: PayerBrief.nullable(),
        policyNo: z.string(),
        memberId: z.string().nullable(),
        holderName: z.string().nullable(),
        validFrom: IsoDate.nullable(),
        validTo: IsoDate.nullable(),
        sumInsured: Paise.nullable(),
        roomRentCap: Paise.nullable(),
        proportionate: z.boolean(),
        copayBp: z.number().int(),
        cashless: z.boolean(),
        exclusions: z.array(Exclusion),
        eligibilityNotes: z.string().nullable(),
      })
      .nullable(),
    preauths: z.array(Preauth).openapi({ description: 'Newest first' }),
    documents: z.array(Document),
    claims: z.array(ClaimSummary),
  }),
);

// ---- the split of the running bill ------------------------------------------------------------------------------
const SplitSchema = z.object({
  total: Paise.openapi({ description: 'The bill lines with their GST (before the rupee round-off)' }),
  excluded: Paise,
  roomDifference: Paise.openapi({ description: 'Room rent above the cap, every capped day' }),
  ratioBp: z.number().int().openapi({ description: 'cap / room rate: the share of associated charges paid' }),
  proportionateDeduction: Paise,
  copay: Paise,
  admissible: Paise,
  overLimit: Paise.openapi({ description: 'Cut by the sum insured or the approved amount' }),
  payer: Paise,
  patient: Paise,
});
export const Split = registry.register('InsuranceSplit', SplitSchema);
export const AccountSplit = registry.register(
  'InsuranceAccountSplit',
  z.object({
    accountId: Uuid,
    payer: PayerBrief,
    cashless: z.boolean(),
    packageScheme: z.boolean(),
    billable: Paise.openapi({ description: 'The running bill, rounded to the rupee' }),
    split: SplitSchema.nullable().openapi({ description: 'The policy split; null for a package scheme' }),
    packageAmount: Paise.openapi({ description: 'Package scheme: what the package pays' }),
    insuranceShare: Paise,
    hospitalAbsorbs: Paise,
    patientShare: Paise,
    approved: Paise.nullable(),
    enhancementDue: z
      .boolean()
      .openapi({ description: 'BR-13: the bill is at 85 % (setting) of the approval' }),
  }),
);
export const Estimate = registry.register(
  'InsuranceEstimate',
  z.object({
    roomRentCap: PositivePaise.nullish().transform((v) => v ?? null),
    proportionate: z.boolean().default(true),
    copayBp: Bp.default(0),
    sumInsured: PositivePaise.nullish().transform((v) => v ?? null),
    category: z.string().trim().min(2).max(30).openapi({ example: 'PRIVATE' }),
    roomRatePerDay: PositivePaise.openapi({ description: 'Room rent per day, GST included' }),
    days: z.number().int().min(1).max(365),
    associated: Paise.default(0).openapi({ description: 'Expected nursing, doctor visits and procedures' }),
    other: Paise.default(0).openapi({ description: 'Expected medicines, diagnostics and the rest' }),
  }),
);

// ---- pre-authorisation and claims ---------------------------------------------------------------------------------
export const CreatePreauth = registry.register(
  'InsuranceCreatePreauth',
  z.object({
    estimate: PositivePaise,
    icd10: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z][0-9]{2}(\.[0-9A-Z]{1,4})?$/, 'An ICD-10 code like K35.8')
      .nullish()
      .transform((v) => v ?? null),
    procedure: Optional(200),
    note: Optional(500),
  }),
);
export const PreauthAction = registry.register(
  'InsurancePreauthAction',
  z
    .object({
      action: z.enum(['submit', 'query', 'reply', 'approve', 'enhance', 'final', 'reject', 'cancel']),
      amount: PositivePaise.optional().openapi({
        description: 'approve: the TOTAL approved so far; enhance / final: the new amount asked for',
      }),
      payerRef: Optional(60),
      note: Optional(500),
    })
    .refine((v) => v.action !== 'approve' || v.amount !== undefined, {
      path: ['amount'],
      message: 'Give the approved amount',
    })
    .refine((v) => !['query', 'reject', 'cancel'].includes(v.action) || (v.note && v.note.length >= 3), {
      path: ['note'],
      message: 'Give the reason (at least 3 characters)',
    }),
);
export const PreauthListQuery = z.object({
  status: PreauthStatus.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export const ClaimAction = registry.register(
  'InsuranceClaimAction',
  z
    .object({
      action: z.enum(['submit', 'query', 'reply', 'reject', 'appeal']),
      payerRef: Optional(60),
      note: Optional(500),
    })
    .refine((v) => v.action === 'submit' || (v.note && v.note.length >= 3), {
      path: ['note'],
      message: 'Give a note (at least 3 characters)',
    }),
);
export const ClaimListQuery = z.object({
  status: ClaimStatus.optional(),
  payerId: Uuid.optional(),
  open: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true')
    .openapi({ description: 'true = only claims still waiting for money' }),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export const RecordSettlement = registry.register(
  'InsuranceRecordSettlement',
  z.object({
    utr: z.string().trim().min(4).max(40).openapi({ description: 'Bank reference of the payment' }),
    paidOn: IsoDate,
    gross: PositivePaise.openapi({ description: 'What the payer settled, before TDS' }),
    tds: Paise.default(0),
    net: PositivePaise.openapi({ description: 'What reached the bank: gross - tds' }),
    deductions: z
      .array(z.object({ reason: z.string().trim().min(2).max(200), amount: PositivePaise }))
      .max(50)
      .default([])
      .openapi({ description: 'What the payer cut and why (non-medical items, room difference …)' }),
    final: z
      .boolean()
      .default(false)
      .openapi({ description: 'The payer will pay nothing more: anything left makes the claim SHORT_PAID' }),
  }),
);
export const CloseShortfall = registry.register('InsuranceCloseShortfall', z.object({ reason: Reason }));
export const DocumentQuery = z.object({
  kind: Code,
  preauthId: Uuid.optional(),
  claimId: Uuid.optional(),
});
export const ClaimPack = registry.register(
  'InsuranceClaimPack',
  z.object({
    claimId: Uuid,
    claimNo: z.string(),
    items: z.array(
      z.object({
        kind: z.string(),
        title: z.string(),
        url: z
          .string()
          .nullable()
          .openapi({ description: 'Signed link, or the API path of a generated PDF' }),
        present: z.boolean(),
      }),
    ),
    missingDocs: z.array(z.string()),
  }),
);
export const Ageing = registry.register(
  'InsuranceAgeing',
  z.object({
    asOf: IsoDate,
    rows: z.array(
      z.object({
        kind: z.enum(['CLAIM', 'CORPORATE']),
        payer: z.object({ id: Uuid, code: z.string(), name: z.string() }),
        buckets: z.record(z.enum(AGE_BUCKETS), Paise),
        total: Paise,
        count: z.number().int(),
      }),
    ),
    totals: z.record(z.enum(AGE_BUCKETS), Paise),
  }),
);

// ---- OpenAPI paths -----------------------------------------------------------------------------------------------
const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });
const idem = z.object({ 'Idempotency-Key': z.string().min(8).max(255) });
type Method = 'get' | 'post' | 'patch' | 'put' | 'delete';
function path(
  method: Method,
  p: string,
  operationId: string,
  summary: string,
  opts: {
    request?: Record<string, unknown>;
    ok: [number, string, z.ZodType];
    errors: number[];
    description?: string;
  },
) {
  const [status, description, schema] = opts.ok;
  registry.registerPath({
    method,
    path: p,
    operationId,
    tags: ['insurance'],
    security: [{ bearerAuth: [] }],
    summary,
    ...(opts.description ? { description: opts.description } : {}),
    request: opts.request ?? {},
    responses: { [status]: { description, ...json(schema) }, ...problemResponses(...opts.errors) },
  });
}
const id = { params: IdParams };
const body = (schema: z.ZodType) => ({ body: json(schema) });
const binary = z.string().openapi({ type: 'string', format: 'binary' });

path('get', '/insurance/payers', 'listInsurancePayers', 'Insurers, TPAs and schemes', {
  request: { query: PayerListQuery },
  ok: [200, 'Payers', z.array(Payer)],
  errors: [401, 403],
});
path('post', '/insurance/payers', 'createInsurancePayer', 'Add an insurer, TPA or scheme', {
  request: body(CreatePayer),
  ok: [201, 'Added', Payer],
  errors: [400, 401, 403, 409],
});
path('patch', '/insurance/payers/{id}', 'updateInsurancePayer', 'Change a payer', {
  request: { ...id, ...body(UpdatePayer) },
  ok: [200, 'Changed', Payer],
  errors: [400, 401, 403, 404],
});
path(
  'get',
  '/billing/ip-accounts/{id}/insurance',
  'getAccountInsurance',
  'The policy, pre-auths, documents and claims of a stay',
  {
    request: id,
    ok: [200, 'Insurance of the stay', PolicyView],
    errors: [401, 403, 404],
  },
);
path(
  'put',
  '/billing/ip-accounts/{id}/insurance',
  'setAccountPolicy',
  'Record or change the policy of a stay',
  {
    request: { ...id, ...body(SetPolicy) },
    ok: [200, 'Recorded', PolicyView],
    errors: [400, 401, 403, 404, 409, 422],
    description:
      '409 PAYER_CONFLICT (the stay is billed to a company), 409 ACCOUNT_NOT_OPEN, 422 PAYER_NOT_FOUND / TPA_NOT_FOUND.',
  },
);
path(
  'delete',
  '/billing/ip-accounts/{id}/insurance',
  'removeAccountPolicy',
  'Remove the policy (no live pre-auth)',
  {
    request: id,
    ok: [200, 'Removed', PolicyView],
    errors: [401, 403, 404, 409],
  },
);
path(
  'get',
  '/billing/ip-accounts/{id}/insurance/split',
  'getAccountSplit',
  'Who pays what on the running bill',
  {
    request: id,
    ok: [200, 'The split', AccountSplit],
    errors: [401, 403, 404, 409],
    description: 'Room rent cap, proportionate deduction, co-pay, sum insured / approval; 409 NO_POLICY.',
  },
);
path('post', '/insurance/estimate', 'estimateInsurance', 'Patient share of a planned stay (admission desk)', {
  request: body(Estimate),
  ok: [200, 'Estimate', Split],
  errors: [400, 401, 403, 422],
});
path('post', '/billing/ip-accounts/{id}/preauths', 'createPreauth', 'Start a pre-authorisation', {
  request: { ...id, ...body(CreatePreauth) },
  ok: [201, 'Draft pre-auth', Preauth],
  errors: [400, 401, 403, 404, 409],
  description: '409 NO_POLICY, 409 PREAUTH_EXISTS (one live request per stay), 409 ACCOUNT_NOT_OPEN.',
});
path('get', '/insurance/preauths', 'listPreauths', 'Pre-auth worklist of the insurance desk', {
  request: { query: PreauthListQuery },
  ok: [200, 'Pre-auths', z.array(Preauth.extend({ patient: ClaimSummary.shape.patient, payer: PayerBrief }))],
  errors: [401, 403],
});
path('post', '/insurance/preauths/{id}/actions', 'preauthAction', 'Move a pre-auth on', {
  request: { ...id, ...body(PreauthAction) },
  ok: [200, 'Moved', Preauth],
  errors: [400, 401, 403, 404, 409, 422],
  description:
    'submit (422 PREAUTH_DOCS_MISSING), query, reply, approve (amount = total approved), enhance, final, reject, cancel; 409 PREAUTH_STEP_NOT_ALLOWED.',
});
registry.registerPath({
  method: 'post',
  path: '/billing/ip-accounts/{id}/insurance/documents',
  operationId: 'uploadInsuranceDocument',
  tags: ['insurance'],
  security: [{ bearerAuth: [] }],
  summary: 'Upload a document for the payer (PDF, JPEG, PNG; 5 MB)',
  request: {
    params: IdParams,
    query: DocumentQuery,
    body: {
      content: {
        'application/pdf': { schema: binary },
        'image/jpeg': { schema: binary },
        'image/png': { schema: binary },
      },
    },
  },
  responses: {
    201: { description: 'Stored', ...json(Document) },
    ...problemResponses(400, 401, 403, 404, 413, 415, 422),
  },
});
path('get', '/insurance/claims', 'listClaims', 'Claims', {
  request: { query: ClaimListQuery },
  ok: [200, 'Claims, newest first', z.array(ClaimSummary)],
  errors: [401, 403],
});
path('get', '/insurance/claims/{id}', 'getClaim', 'A claim with its history and remittances', {
  request: id,
  ok: [200, 'Claim', Claim],
  errors: [401, 403, 404],
});
path('post', '/insurance/claims/{id}/actions', 'claimAction', 'Move a claim on', {
  request: { ...id, ...body(ClaimAction) },
  ok: [200, 'Moved', Claim],
  errors: [400, 401, 403, 404, 409, 422],
  description: 'submit (422 CLAIM_DOCS_MISSING), query, reply, reject, appeal; 409 CLAIM_STEP_NOT_ALLOWED.',
});
path('post', '/insurance/claims/{id}/settlements', 'recordSettlement', 'Record a remittance from the payer', {
  request: { ...id, headers: idem, ...body(RecordSettlement) },
  ok: [201, 'Recorded', Claim],
  errors: [400, 401, 403, 404, 409, 422],
  description:
    '422 SETTLEMENT_MISMATCH (net ≠ gross - TDS), 422 SETTLEMENT_EXCEEDS_CLAIM, 409 DUPLICATE_UTR.',
});
path('post', '/insurance/claims/{id}/write-off', 'writeOffClaim', 'Write off what the payer did not pay', {
  request: { ...id, ...body(CloseShortfall) },
  ok: [200, 'Written off', Claim],
  errors: [400, 401, 403, 404, 409],
});
path(
  'post',
  '/insurance/claims/{id}/recover',
  'recoverClaim',
  'Move what the payer did not pay to the patient',
  {
    request: { ...id, ...body(CloseShortfall) },
    ok: [200, 'Moved to the patient bill', Claim],
    errors: [400, 401, 403, 404, 409],
    description: 'The patient bill’s payer share drops by the shortfall, so the patient owes it (spec F10).',
  },
);
path(
  'get',
  '/insurance/claims/{id}/pack',
  'claimPack',
  'The claim pack: bill, discharge summary, documents',
  {
    request: id,
    ok: [200, 'Claim pack', ClaimPack],
    errors: [401, 403, 404],
  },
);
path('get', '/insurance/ageing', 'insuranceAgeing', 'Money owed by payers and companies, by age', {
  ok: [200, 'AR ageing (0-30 / 31-60 / 61-90 / 90+ days)', Ageing],
  errors: [401, 403],
});
