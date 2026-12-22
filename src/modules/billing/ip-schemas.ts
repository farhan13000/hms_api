// Inpatient billing (A14): request / response schemas and OpenAPI paths for the inpatient account (running bill,
// deposits, package, interim bill, discharge checklist, final bill, deposit refund, reopen, billing clearance) and
// the masters it needs (tariffs, packages, companies billed on credit).
import { z } from 'zod';
import { problemResponses, registry } from '../../lib/openapi.js';
import { InvoiceSummary, Payment, PaymentMode, Refund } from './schemas.js';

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
const Reason = z.string().trim().min(3, 'At least 3 characters').max(500);
const Code = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9][A-Z0-9-]{0,19}$/, 'Letters, digits and - (up to 20)');
const Name = z.string().trim().min(2).max(120);
const Optional = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => (v ? v : null));

export const BedCategory = z.enum([
  'GENERAL',
  'SEMI_PRIVATE',
  'PRIVATE',
  'DELUXE',
  'SUITE',
  'ICU',
  'HDU',
  'NICU',
  'ISOLATION',
  'DAYCARE',
]);
export const AccountStatus = z.enum(['OPEN', 'FINALISED', 'SETTLED']).openapi({
  description:
    'OPEN: charges coming in. FINALISED: final bill made (balance may be due). SETTLED: nothing due, billing cleared',
});

export const IdParams = z.object({ id: Uuid });
export const AdmissionParams = z.object({ admissionId: Uuid });
export const ChargeParams = z.object({ id: Uuid, chargeId: Uuid });

// ---- rules (package inclusions / exclusions, company exclusions) -------------------------------------------------
const RuleKind = z.enum(['SERVICE', 'CATEGORY', 'SOURCE']).openapi({
  description:
    'SERVICE: a rate-list service id. CATEGORY: a rate-list category id. SOURCE: where the charge came from (IPD_DAILY bed / nursing days, IPD_VISIT doctor visits, PHARMACY_IP medicines, IP_MANUAL services)',
});
const RuleRef = z.string().trim().min(1).max(60);
export const Exclusion = registry.register(
  'BillingRuleExclusion',
  z.object({ kind: RuleKind, ref: RuleRef }),
);
export const Inclusion = registry.register(
  'BillingPackageInclusion',
  z.object({
    kind: RuleKind,
    ref: RuleRef,
    qty: z.number().int().min(1).max(10_000).optional().openapi({ description: 'Most units covered' }),
    amount: PositivePaise.optional().openapi({ description: 'Most paise covered (whole units only)' }),
  }),
);

// ---- companies ---------------------------------------------------------------------------------------------------
export const Corporate = registry.register(
  'BillingCorporate',
  z.object({
    id: Uuid,
    code: z.string(),
    name: z.string(),
    gstin: z.string().nullable(),
    address: z.string().nullable(),
    creditLimit: Paise.openapi({ description: 'Most the company may owe at one time; 0 = no limit' }),
    creditDays: z.number().int(),
    exclusions: z.array(Exclusion).openapi({ description: 'Items the patient pays, not the company' }),
    isActive: z.boolean(),
  }),
);
const Gstin = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[0-9]{2}[A-Z0-9]{13}$/, '15 characters, starting with the state code')
  .nullish()
  .transform((v) => v ?? null);
export const CreateCorporate = registry.register(
  'CreateBillingCorporateRequest',
  z.object({
    code: Code,
    name: Name,
    gstin: Gstin,
    address: Optional(300),
    creditLimit: Paise.default(0),
    creditDays: z.number().int().min(0).max(365).default(30),
    exclusions: z.array(Exclusion).max(100).default([]),
  }),
);
export const UpdateCorporate = registry.register(
  'UpdateBillingCorporateRequest',
  z
    .object({
      name: Name,
      gstin: Gstin,
      address: Optional(300),
      creditLimit: Paise,
      creditDays: z.number().int().min(0).max(365),
      exclusions: z.array(Exclusion).max(100),
      isActive: z.boolean(),
    })
    .partial(),
);
export const MasterListQuery = z.object({
  includeInactive: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});

// ---- tariffs -----------------------------------------------------------------------------------------------------
const Brief = z.object({ id: Uuid, code: z.string(), name: z.string() });
export const Tariff = registry.register(
  'BillingTariff',
  z.object({
    id: Uuid,
    service: Brief,
    bedCategory: BedCategory.nullable().openapi({ description: 'null = any bed category' }),
    corporate: Brief.nullable().openapi({ description: 'null = every payer' }),
    insurancePayer: Brief.nullable().openapi({
      description: 'An insurer / scheme rate (A15); null = every payer',
    }),
    rate: Paise,
    effectiveFrom: IsoDate,
    effectiveTo: IsoDate.nullable(),
    isActive: z.boolean(),
  }),
);
export const TariffListQuery = z.object({
  serviceId: Uuid.optional(),
  corporateId: Uuid.optional(),
  insurancePayerId: Uuid.optional(),
  includeInactive: MasterListQuery.shape.includeInactive,
});
export const CreateTariff = registry.register(
  'CreateBillingTariffRequest',
  z
    .object({
      serviceId: Uuid,
      bedCategory: BedCategory.nullish().transform((v) => v ?? null),
      corporateId: Uuid.nullish().transform((v) => v ?? null),
      insurancePayerId: Uuid.nullish().transform((v) => v ?? null),
      rate: Paise,
      effectiveFrom: IsoDate,
      effectiveTo: IsoDate.nullish().transform((v) => v ?? null),
    })
    .refine((t) => !t.effectiveTo || t.effectiveTo >= t.effectiveFrom, {
      message: 'Ends before it starts',
      path: ['effectiveTo'],
    })
    .refine((t) => !t.corporateId || !t.insurancePayerId, {
      message: 'A company rate or an insurer rate, not both',
      path: ['insurancePayerId'],
    }),
);
export const UpdateTariff = registry.register(
  'UpdateBillingTariffRequest',
  z.object({ rate: Paise, effectiveTo: IsoDate.nullable(), isActive: z.boolean() }).partial(),
);

// ---- packages ----------------------------------------------------------------------------------------------------
export const Package = registry.register(
  'BillingPackage',
  z.object({
    id: Uuid,
    code: z.string(),
    name: z.string(),
    amount: Paise,
    stayDays: z.number().int(),
    bedCategory: BedCategory.nullable(),
    insurancePayer: Brief.nullable().openapi({
      description:
        'A scheme / insurer package (PM-JAY HBP rates …): only for stays with that payer; null = any',
    }),
    inclusions: z.array(Inclusion),
    exclusions: z.array(Exclusion),
    isActive: z.boolean(),
  }),
);
export const PackageListQuery = MasterListQuery.extend({ insurancePayerId: Uuid.optional() });
export const CreatePackage = registry.register(
  'CreateBillingPackageRequest',
  z.object({
    code: Code,
    name: Name,
    amount: Paise,
    stayDays: z.number().int().min(1).max(365),
    bedCategory: BedCategory.nullish().transform((v) => v ?? null),
    insurancePayerId: Uuid.nullish().transform((v) => v ?? null),
    inclusions: z.array(Inclusion).min(1, 'Say what the package covers').max(100),
    exclusions: z.array(Exclusion).max(100).default([]),
  }),
);
export const UpdatePackage = registry.register(
  'UpdateBillingPackageRequest',
  z
    .object({
      name: Name,
      amount: Paise,
      stayDays: z.number().int().min(1).max(365),
      bedCategory: BedCategory.nullable(),
      inclusions: z.array(Inclusion).min(1).max(100),
      exclusions: z.array(Exclusion).max(100),
      isActive: z.boolean(),
    })
    .partial(),
);

// ---- the account -------------------------------------------------------------------------------------------------
const Group = z.string().openapi({
  description:
    'Where the charges came from: IPD_DAILY (bed and nursing days), IPD_VISIT (doctor visits), PHARMACY_IP (medicines), PACKAGE, IP_MANUAL (services added at the desk), …',
});
const Summary = z.object({
  charges: Paise.openapi({ description: 'All charges at their rates, before package and GST' }),
  packageIncluded: Paise.openapi({ description: 'Part of it covered by the package' }),
  gst: Paise,
  billable: Paise.openapi({
    description: 'What the stay costs: charges - package included + GST, rounded to the rupee',
  }),
  companyShare: Paise.openapi({ description: 'Corporate patient: the part the company pays' }),
  insuranceShare: Paise.openapi({
    description:
      'Insured patient (cashless / scheme): the part the insurer or scheme pays, by the policy split (A15); 0 for reimbursement',
  }),
  hospitalAbsorbs: Paise.openapi({
    description:
      'Package scheme (PM-JAY …): the part above the package the hospital carries; part of insuranceShare',
  }),
  patientShare: Paise,
  deposits: Paise.openapi({ description: 'Deposits received' }),
  depositsLeft: Paise.openapi({
    description: 'Deposits not yet set against the bill or refunded (requested refunds count)',
  }),
  balance: z.number().int().openapi({
    description:
      'Patient share still to pay after deposits (negative: deposit excess to refund). After the final bill: what is due on it minus deposits left',
  }),
});
export const IpAccount = registry.register(
  'BillingIpAccount',
  z.object({
    id: Uuid,
    status: AccountStatus,
    admission: z.object({
      id: Uuid,
      ipNo: z.string(),
      status: z.enum(['ADMITTED', 'DISCHARGE_ADVISED', 'DISCHARGED', 'CANCELLED']),
      admittedAt: DateTime,
      dischargedAt: DateTime.nullable(),
      bed: z.object({ code: z.string(), wardName: z.string() }).nullable(),
    }),
    patient: z.object({ id: Uuid, uhid: z.string(), fullName: z.string() }).nullable(),
    corporate: Brief.nullable(),
    insurance: z
      .object({
        payer: z.object({ id: Uuid, code: z.string(), name: z.string(), type: z.string() }),
        policyNo: z.string(),
        cashless: z.boolean(),
        preauth: z
          .object({ id: Uuid, status: z.string(), approved: Paise })
          .nullable()
          .openapi({ description: 'The live pre-authorisation, if any' }),
        approved: Paise.nullable().openapi({
          description: 'The amount approved so far (null: no approval yet)',
        }),
        enhancementDue: z.boolean().openapi({
          description: 'The bill has reached the alert share (85 %) of the approved amount: ask for more',
        }),
      })
      .nullable()
      .openapi({ description: 'The policy on this stay (A15); null = no insurance' }),
    package: z
      .object({ id: Uuid, code: z.string(), name: z.string(), amount: Paise, stayDays: z.number().int() })
      .nullable(),
    summary: Summary,
    groups: z.array(z.object({ group: Group, amount: Paise, included: Paise, count: z.number().int() })),
    deposits: z.array(Payment),
    refunds: z.array(Refund),
    invoices: z.array(InvoiceSummary).openapi({ description: 'Its inpatient bills (drafts and final)' }),
    finalisedAt: DateTime.nullable(),
    settledAt: DateTime.nullable(),
    creditOverrideReason: z.string().nullable(),
  }),
);
export const IpAccountListItem = registry.register(
  'BillingIpAccountListItem',
  z.object({
    id: Uuid,
    status: AccountStatus,
    admission: IpAccount.shape.admission,
    patient: IpAccount.shape.patient,
    corporate: Brief.nullable(),
    charges: Paise.openapi({ description: 'Charges so far at their rates (before package and GST)' }),
    deposits: Paise,
  }),
);
export const IpAccountListQuery = z.object({
  status: AccountStatus.optional().openapi({ description: 'Left out: OPEN and FINALISED' }),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});

export const IpChargeLine = registry.register(
  'BillingIpChargeLine',
  z.object({
    chargeId: Uuid,
    group: Group,
    sourceModule: z.string().openapi({
      description:
        'The module that posted the charge (IPD_DAILY, IPD_VISIT, PHARMACY_IP, PACKAGE, IP_MANUAL, …)',
    }),
    serviceDate: IsoDate.openapi({
      description:
        'The day the charge belongs to (IST): the census day for bed / nursing days, else the day it was posted',
    }),
    description: z.string(),
    serviceId: Uuid.nullable(),
    qty: z.number().int().openapi({ description: 'Units billed (after returns)' }),
    rate: Paise,
    gstRateBp: z.number().int(),
    amount: Paise.openapi({ description: 'qty x rate' }),
    includedQty: z.number().int().openapi({ description: 'Units covered by the package' }),
    payer: z.enum(['PATIENT', 'COMPANY']),
    status: z.enum(['OPEN', 'BILLED']),
    createdAt: DateTime,
  }),
);
export const InterimBill = registry.register(
  'BillingIpInterimBill',
  z.object({ account: IpAccount, lines: z.array(IpChargeLine), printedAt: DateTime }),
);

export const CollectDeposit = registry.register(
  'CollectBillingDepositRequest',
  z.object({
    mode: PaymentMode,
    amount: PositivePaise,
    reference: Optional(100),
  }),
);
export const SetPackage = registry.register(
  'SetBillingIpPackageRequest',
  z.object({ packageId: Uuid.nullable().openapi({ description: 'null removes the package' }) }),
);
export const SetPayer = registry.register(
  'SetBillingIpPayerRequest',
  z.object({ corporateId: Uuid.nullable().openapi({ description: 'null: the patient pays everything' }) }),
);
export const AddIpCharge = registry.register(
  'AddBillingIpChargeRequest',
  z.object({
    serviceId: Uuid,
    qty: z.number().int().min(1).max(999).default(1),
    note: Optional(200),
  }),
);
export const CancelIpCharge = registry.register('CancelBillingIpChargeRequest', z.object({ reason: Reason }));
export const ChecklistItem = registry.register(
  'BillingIpChecklistItem',
  z.object({
    code: z.enum([
      'DISCHARGE_ADVISED',
      'PHARMACY',
      'DAILY_CHARGES',
      'BILL_MADE',
      'DISCOUNT_DECIDED',
      'INSURANCE_APPROVAL',
    ]),
    ok: z.boolean(),
    detail: z.string(),
  }),
);
export const Checklist = registry.register(
  'BillingIpChecklist',
  z.object({ ready: z.boolean(), items: z.array(ChecklistItem) }),
);
export const Finalise = registry.register(
  'FinaliseBillingIpAccountRequest',
  z.object({
    creditOverrideReason: Optional(500).openapi({
      description: 'Needed (with billing.credit.approve) when the company bill goes past its credit limit',
    }),
  }),
);
export const DepositRefund = registry.register(
  'RequestBillingDepositRefundRequest',
  z.object({ amount: PositivePaise, reason: Reason }),
);
export const Reopen = registry.register('ReopenBillingIpAccountRequest', z.object({ reason: Reason }));
export const DailyRunResult = registry.register(
  'BillingIpDailyRunResult',
  z.object({
    admissions: z.number().int(),
    charges: z.number().int().openapi({ description: 'New charges' }),
  }),
);
export const Outstanding = registry.register(
  'BillingCorporateOutstanding',
  z.object({
    corporate: Corporate,
    total: Paise,
    items: z.array(
      z.object({
        invoice: InvoiceSummary,
        due: Paise,
        dueDate: IsoDate.openapi({ description: 'Finalised date + credit days' }),
        overdue: z.boolean(),
      }),
    ),
  }),
);

// ---- OpenAPI paths -----------------------------------------------------------------------------------------------
const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });
const pdf = {
  content: { 'application/pdf': { schema: z.string().openapi({ type: 'string', format: 'binary' }) } },
};
const idem = z.object({ 'Idempotency-Key': z.string().min(8).max(255) });
type Method = 'get' | 'post' | 'patch' | 'put';
function path(
  method: Method,
  p: string,
  operationId: string,
  summary: string,
  opts: {
    request?: Record<string, unknown>;
    ok: [number, string, z.ZodType | 'pdf'];
    errors: number[];
    description?: string;
  },
) {
  const [status, description, schema] = opts.ok;
  registry.registerPath({
    method,
    path: p,
    operationId,
    tags: ['billing-ip'],
    security: [{ bearerAuth: [] }],
    summary,
    ...(opts.description ? { description: opts.description } : {}),
    request: opts.request ?? {},
    responses: {
      [status]: { description, ...(schema === 'pdf' ? pdf : json(schema)) },
      ...problemResponses(...opts.errors),
    },
  });
}
const body = (schema: z.ZodType) => ({ body: json(schema) });
const accountId = { params: IdParams };

// companies, tariffs, packages
path('get', '/billing/corporates', 'listBillingCorporates', 'Companies billed on credit', {
  request: { query: MasterListQuery },
  ok: [200, 'Companies', z.object({ items: z.array(Corporate) })],
  errors: [401, 403],
});
path('post', '/billing/corporates', 'createBillingCorporate', 'Add a company', {
  request: body(CreateCorporate),
  ok: [201, 'Created', Corporate],
  errors: [401, 403, 409, 422],
});
path('patch', '/billing/corporates/{id}', 'updateBillingCorporate', 'Change a company', {
  request: { params: IdParams, ...body(UpdateCorporate) },
  ok: [200, 'Changed', Corporate],
  errors: [401, 403, 404, 422],
});
path(
  'get',
  '/billing/corporates/{id}/outstanding',
  'getBillingCorporateOutstanding',
  "A company's unpaid final bills and the total it owes",
  { request: { params: IdParams }, ok: [200, 'Outstanding', Outstanding], errors: [401, 403, 404] },
);
path('get', '/billing/tariffs', 'listBillingTariffs', 'Inpatient tariffs', {
  request: { query: TariffListQuery },
  ok: [200, 'Tariffs', z.object({ items: z.array(Tariff) })],
  errors: [401, 403],
});
path('post', '/billing/tariffs', 'createBillingTariff', 'Add a tariff row', {
  request: body(CreateTariff),
  ok: [201, 'Created', Tariff],
  errors: [401, 403, 422],
});
path('patch', '/billing/tariffs/{id}', 'updateBillingTariff', 'Change a tariff row', {
  request: { params: IdParams, ...body(UpdateTariff) },
  ok: [200, 'Changed', Tariff],
  errors: [401, 403, 404, 422],
});
path('get', '/billing/packages', 'listBillingPackages', 'Treatment packages', {
  request: { query: PackageListQuery },
  ok: [200, 'Packages', z.object({ items: z.array(Package) })],
  errors: [401, 403],
});
path('post', '/billing/packages', 'createBillingPackage', 'Add a package', {
  request: body(CreatePackage),
  ok: [201, 'Created', Package],
  errors: [401, 403, 409, 422],
});
path('patch', '/billing/packages/{id}', 'updateBillingPackage', 'Change a package', {
  request: { params: IdParams, ...body(UpdatePackage) },
  ok: [200, 'Changed', Package],
  errors: [401, 403, 404, 422],
});

// accounts
path('get', '/billing/ip-accounts', 'listBillingIpAccounts', 'Inpatient accounts (the billing desk list)', {
  request: { query: IpAccountListQuery },
  ok: [200, 'Accounts', z.object({ items: z.array(IpAccountListItem) })],
  errors: [401, 403],
  description: 'Every running admission has an account (made on first use). Daily charges are not run here.',
});
path(
  'get',
  '/billing/ip-accounts/by-admission/{admissionId}',
  'getBillingIpAccountByAdmission',
  'The account of an admission (made on first use)',
  { request: { params: AdmissionParams }, ok: [200, 'Account', IpAccount], errors: [401, 403, 404] },
);
path(
  'get',
  '/billing/ip-accounts/{id}',
  'getBillingIpAccount',
  'An inpatient account with its running bill',
  {
    request: accountId,
    ok: [200, 'Account', IpAccount],
    errors: [401, 403, 404],
    description: 'Catches up the daily bed and nursing charges first (each day is charged once).',
  },
);
path('get', '/billing/ip-accounts/{id}/charges', 'listBillingIpCharges', 'The running bill line by line', {
  request: accountId,
  ok: [200, 'Lines', z.object({ items: z.array(IpChargeLine) })],
  errors: [401, 403, 404],
});
path('get', '/billing/ip-accounts/{id}/interim-bill', 'getBillingIpInterimBill', 'The interim bill', {
  request: accountId,
  ok: [200, 'Interim bill', InterimBill],
  errors: [401, 403, 404],
});
path(
  'get',
  '/billing/ip-accounts/{id}/interim-bill/pdf',
  'getBillingIpInterimBillPdf',
  'The interim bill as an A4 PDF',
  { request: accountId, ok: [200, 'PDF', 'pdf'], errors: [401, 403, 404] },
);
path('post', '/billing/ip-accounts/{id}/deposits', 'collectBillingDeposit', 'Take a deposit', {
  request: { ...accountId, headers: idem, ...body(CollectDeposit) },
  ok: [201, 'The deposit receipt', Payment],
  errors: [401, 403, 404, 409, 422],
  description:
    'Receipt RC/…; needs an open cashier shift; cash limit sec. 269ST applies (422 CASH_LIMIT_269ST).',
});
path('put', '/billing/ip-accounts/{id}/package', 'setBillingIpPackage', 'Apply or remove a package', {
  request: { ...accountId, ...body(SetPackage) },
  ok: [200, 'Account', IpAccount],
  errors: [401, 403, 404, 409, 422],
});
path('put', '/billing/ip-accounts/{id}/payer', 'setBillingIpPayer', 'Set the company (corporate patient)', {
  request: { ...accountId, ...body(SetPayer) },
  ok: [200, 'Account', IpAccount],
  errors: [401, 403, 404, 409, 422],
});
path('post', '/billing/ip-accounts/{id}/charges', 'addBillingIpCharge', 'Add a service to the running bill', {
  request: { ...accountId, ...body(AddIpCharge) },
  ok: [201, 'Account', IpAccount],
  errors: [401, 403, 404, 409, 422],
});
path(
  'post',
  '/billing/ip-accounts/{id}/charges/{chargeId}/cancel',
  'cancelBillingIpCharge',
  'Reverse a charge not yet billed (desk services, bed / nursing days, doctor visits)',
  {
    request: { params: ChargeParams, ...body(CancelIpCharge) },
    ok: [200, 'Account', IpAccount],
    errors: [401, 403, 404, 409],
  },
);
path(
  'post',
  '/billing/ip-accounts/daily-charges/run',
  'runBillingIpDailyCharges',
  'Charge the bed and nursing days of every running admission up to yesterday',
  { ok: [200, 'What was added', DailyRunResult], errors: [401, 403] },
);
path(
  'get',
  '/billing/ip-accounts/{id}/discharge-checklist',
  'getBillingIpChecklist',
  'What must be done before the final bill',
  { request: accountId, ok: [200, 'Checklist', Checklist], errors: [401, 403, 404] },
);
path('post', '/billing/ip-accounts/{id}/bill', 'makeBillingIpBill', 'Make (or remake) the draft final bill', {
  request: { ...accountId, headers: idem },
  ok: [200, 'Account with its draft bill(s)', IpAccount],
  errors: [401, 403, 404, 409, 422],
  description:
    'All open charges go on a draft: package-covered units at ₹0, the rest at their rates; a corporate patient gets a company bill and a patient bill for what the company excludes. Discounts then go through the bill discount endpoints.',
});
path(
  'post',
  '/billing/ip-accounts/{id}/finalise',
  'finaliseBillingIpAccount',
  'Finalise the inpatient bill',
  {
    request: { ...accountId, headers: idem, ...body(Finalise) },
    ok: [200, 'Account', IpAccount],
    errors: [401, 403, 404, 409, 422],
    description:
      'Needs the checklist done (409 DISCHARGE_CHECKLIST_PENDING lists what is open). Numbers the bill(s) IPB/…, sets deposits against the patient bill, and clears billing for discharge when nothing is due. Company bill past its credit limit: 422 CREDIT_LIMIT.',
  },
);
path(
  'post',
  '/billing/ip-accounts/{id}/refunds',
  'requestBillingDepositRefund',
  'Ask to refund deposit excess',
  {
    request: { ...accountId, headers: idem, ...body(DepositRefund) },
    ok: [201, 'The refund requests (one per deposit used)', z.object({ items: z.array(Refund) })],
    errors: [401, 403, 404, 409, 422],
    description:
      'After the final bill. Never more than the deposits left (422 REFUND_EXCEEDS_PAID). Approve and pay out with the refund endpoints.',
  },
);
path('post', '/billing/ip-accounts/{id}/clear', 'clearBillingIpAccount', 'Clear billing for discharge', {
  request: accountId,
  ok: [200, 'Account', IpAccount],
  errors: [401, 403, 404, 409],
  description: 'When the patient bill is paid in full (409 BALANCE_DUE otherwise).',
});
path('post', '/billing/ip-accounts/{id}/reopen', 'reopenBillingIpAccount', 'Reopen a finalised account', {
  request: { ...accountId, ...body(Reopen) },
  ok: [200, 'Account', IpAccount],
  errors: [401, 403, 404, 409],
  description:
    'Deposit adjustments are reversed and the bills cancelled with credit notes (payments on them must be refunded first: 409 UNREFUNDED_PAYMENTS); billing clearance is undone.',
});
