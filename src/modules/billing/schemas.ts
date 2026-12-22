import { z } from 'zod';
import { problemResponses, registry } from '../../lib/openapi.js';

const DateTime = z.string().openapi({ format: 'date-time' });
const IsoDate = z.iso.date().openapi({ description: 'YYYY-MM-DD', example: '2027-01-04' });
const Uuid = z.uuid();
/** Paise as a whole number (₹1 = 100). */
const Paise = z
  .number()
  .int()
  .min(0)
  .max(Number.MAX_SAFE_INTEGER)
  .openapi({ description: 'Paise (₹1 = 100)' });
const PositivePaise = z
  .number()
  .int()
  .min(1, 'More than zero')
  .max(Number.MAX_SAFE_INTEGER)
  .openapi({ description: 'Paise (₹1 = 100)' });
const Reason = z.string().trim().min(3, 'At least 3 characters').max(500);
const Note = z
  .string()
  .trim()
  .max(500)
  .optional()
  .transform((v) => (v ? v : undefined));
const Qty = z.number().int().min(1).max(999);

export const InvoiceStatus = z.enum(['DRAFT', 'FINAL', 'CANCELLED']);
export const InvoiceKind = z.enum(['OP', 'PHARMACY', 'IP', 'CORPORATE']).openapi({
  description:
    "OP: OPD counter bill. PHARMACY: medical store sale (MRP includes GST). IP: inpatient final bill (the patient's part). CORPORATE: the company's share of an inpatient bill",
});
export const ChargeStatus = z.enum(['OPEN', 'BILLED', 'CANCELLED']);
export const PaymentMode = z.enum(['CASH', 'UPI', 'CARD', 'CHEQUE']);
export const DiscountReason = z.enum(['HARDSHIP', 'STAFF', 'SCHEME', 'COMPLAINT', 'VIP', 'OTHER']);
export const DecisionStatus = z.enum(['PENDING', 'APPROVED', 'REJECTED']);
export const RefundStatus = z.enum(['REQUESTED', 'APPROVED', 'PAID', 'REJECTED']);
export const ShiftStatus = z.enum(['OPEN', 'PENDING_APPROVAL', 'CLOSED']);

export const IdParams = z.object({ id: Uuid });
export const LineParams = z.object({ id: Uuid, lineId: Uuid });

// ---- shared shapes ------------------------------------------------------------------------------------------------
const PatientBrief = z.object({ id: Uuid, uhid: z.string(), fullName: z.string() }).nullable();
const PerMode = registry.register(
  'BillingPerMode',
  z.object({
    CASH: z.number().int(),
    UPI: z.number().int(),
    CARD: z.number().int(),
    CHEQUE: z.number().int(),
  }),
);
const CountedPerMode = z.object({ CASH: Paise, UPI: Paise, CARD: Paise, CHEQUE: Paise });

// ---- charges -----------------------------------------------------------------------------------------------------
export const Charge = registry.register(
  'BillingCharge',
  z.object({
    id: Uuid,
    patientId: Uuid,
    visitId: Uuid.nullable(),
    serviceId: Uuid.nullable(),
    description: z.string(),
    qty: z.number().int(),
    creditedQty: z.number().int().openapi({
      description: 'Units given back before billing (inpatient returns); the bill takes qty - creditedQty',
    }),
    rate: Paise,
    amount: Paise.openapi({ description: '(qty - creditedQty) x rate, before discount and GST' }),
    gstRateBp: z.number().int(),
    sourceModule: z.string().openapi({ example: 'OPD' }),
    sourceRef: z.string(),
    admissionId: Uuid.nullable().openapi({ description: 'The inpatient stay (null: OPD / counter charge)' }),
    status: ChargeStatus,
    invoiceId: Uuid.nullable(),
    createdAt: DateTime,
  }),
);
export const ChargeListQuery = z.object({
  patientId: Uuid,
  status: ChargeStatus.default('OPEN'),
  admissionId: Uuid.optional().openapi({
    description: "Charges of this inpatient stay; left out: only the patient's OPD / counter charges",
  }),
});

// ---- invoices ----------------------------------------------------------------------------------------------------
const ServiceLineInput = z.object({ serviceId: Uuid, qty: Qty.default(1) });
export const CreateInvoice = registry.register(
  'CreateBillingInvoiceRequest',
  z
    .object({
      patientId: Uuid,
      visitId: Uuid.optional(),
      payerTypeId: Uuid.optional().openapi({ description: 'Left out: CASH (self-pay)' }),
      chargeIds: z.array(Uuid).max(100).default([]).openapi({ description: 'Open charges to bill' }),
      services: z.array(ServiceLineInput).max(100).default([]).openapi({ description: 'Rate-list services' }),
    })
    .refine((v) => v.chargeIds.length + v.services.length > 0, {
      message: 'Choose at least one charge or service',
      path: ['chargeIds'],
    }),
);
export const AddLine = registry.register(
  'AddBillingLineRequest',
  z
    .object({ chargeId: Uuid.optional(), serviceId: Uuid.optional(), qty: Qty.default(1) })
    .refine((v) => !!v.chargeId !== !!v.serviceId, {
      message: 'Send either chargeId or serviceId',
      path: ['serviceId'],
    }),
);
export const ApplyDiscount = registry.register(
  'ApplyBillingDiscountRequest',
  z.object({
    amount: Paise.openapi({
      description: 'Bill-level discount in paise, spread over the lines after their own discounts',
    }),
    lines: z
      .array(z.object({ lineId: Uuid, amount: Paise }))
      .max(100)
      .default([])
      .openapi({ description: 'Discounts on single lines; lines not listed get none' }),
    reason: DiscountReason,
    note: Note,
    requestApproval: z.boolean().default(false).openapi({
      description:
        'Above your limit: false answers 403 APPROVAL_LIMIT; true sends the discount for approval (202)',
    }),
  }),
);
export const UpdateLine = registry.register('UpdateBillingLineRequest', z.object({ qty: Qty }));
export const CancelInvoice = registry.register('CancelBillingInvoiceRequest', z.object({ reason: Reason }));
export const InvoiceListQuery = z
  .object({
    patientId: Uuid.optional(),
    kind: InvoiceKind.optional(),
    status: InvoiceStatus.optional(),
    from: IsoDate.optional().openapi({ description: 'Made on or after this IST date (YYYY-MM-DD)' }),
    to: IsoDate.optional().openapi({ description: 'Made on or before this IST date (YYYY-MM-DD)' }),
    mode: PaymentMode.optional().openapi({ description: 'Has a confirmed payment in this mode' }),
    cashierId: Uuid.optional().openapi({ description: 'Made by this user or with a payment taken by them' }),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  })
  .refine((q) => !q.from || !q.to || q.from <= q.to, { message: 'from is after to', path: ['from'] });

const InvoiceLine = z.object({
  id: Uuid,
  chargeId: Uuid.nullable(),
  serviceId: Uuid.nullable(),
  description: z.string(),
  hsnSac: z.string().nullable(),
  qty: z.number().int(),
  rate: Paise,
  taxInclusive: z.boolean().openapi({
    description: 'true (pharmacy): rate includes GST; taxable and gst are worked back out of amount',
  }),
  gross: Paise,
  lineDiscount: Paise.openapi({ description: "The line's own discount" }),
  discount: Paise.openapi({ description: 'lineDiscount + its share of the bill discount' }),
  taxable: Paise,
  gstRateBp: z.number().int(),
  gst: Paise,
  amount: Paise,
  packageIncluded: z.boolean().openapi({ description: 'Inpatient: covered by the package, billed at ₹0' }),
  listAmount: Paise.nullable().openapi({ description: 'Inpatient package line: what it would have cost' }),
});
const Totals = z.object({
  gross: Paise,
  discount: Paise,
  taxable: Paise,
  gst: Paise,
  roundOff: z.number().int().openapi({ description: 'net minus (taxable + gst): -49..+50 paise' }),
  net: Paise,
  paid: Paise,
  refunded: Paise,
  credited: Paise.openapi({ description: 'Return credit notes (pharmacy returns)' }),
  payerShare: Paise.openapi({
    description: 'Insured inpatient bill: the part the insurer / scheme pays by claim (0 otherwise)',
  }),
  due: Paise.openapi({ description: 'What the patient still owes: net minus paid minus payerShare' }),
});
export const DiscountRequest = registry.register(
  'BillingDiscountRequest',
  z.object({
    id: Uuid,
    invoiceId: Uuid,
    amount: Paise.openapi({ description: 'Total asked for: bill + lines' }),
    billAmount: Paise,
    lines: z.array(z.object({ lineId: Uuid, amount: Paise })),
    basisPoints: z.number().int().openapi({ description: 'Share of the gross, rounded up (1001 = 10.01 %)' }),
    reason: DiscountReason,
    note: z.string().nullable(),
    status: DecisionStatus,
    requestedById: Uuid,
    decidedById: Uuid.nullable(),
    decidedAt: DateTime.nullable(),
    decisionNote: z.string().nullable(),
    createdAt: DateTime,
  }),
);
export const Payment = registry.register(
  'BillingPayment',
  z.object({
    id: Uuid,
    receiptNo: z.string().openapi({ example: 'RC/26-27/0000001' }),
    kind: z
      .enum(['PAYMENT', 'DEPOSIT'])
      .openapi({ description: 'DEPOSIT: on an inpatient account, not a bill' }),
    invoiceId: Uuid.nullable().openapi({ description: 'null for an inpatient deposit' }),
    invoiceNo: z.string().nullable(),
    accountId: Uuid.nullable().openapi({ description: 'The inpatient account of a deposit' }),
    patientId: Uuid.nullable().openapi({ description: 'null for a pharmacy walk-in' }),
    mode: PaymentMode,
    amount: Paise,
    reference: z.string().nullable(),
    shiftId: Uuid,
    status: z.enum(['CONFIRMED', 'REVERSED']),
    receivedById: Uuid,
    receivedAt: DateTime,
    refundable: Paise.openapi({ description: 'amount minus refunds requested, approved or paid' }),
  }),
);
export const Refund = registry.register(
  'BillingRefund',
  z.object({
    id: Uuid,
    refundNo: z.string().nullable().openapi({ description: 'Given at pay-out', example: 'RF/26-27/0000001' }),
    invoiceId: Uuid.nullable().openapi({ description: 'null for a refund of an inpatient deposit' }),
    accountId: Uuid.nullable(),
    paymentId: Uuid,
    mode: PaymentMode,
    amount: Paise,
    reason: z.string(),
    status: RefundStatus,
    requestedById: Uuid,
    decidedById: Uuid.nullable(),
    decidedAt: DateTime.nullable(),
    decisionNote: z.string().nullable(),
    paidById: Uuid.nullable(),
    paidAt: DateTime.nullable(),
    reference: z.string().nullable(),
    createdAt: DateTime,
  }),
);
const InvoiceBase = {
  id: Uuid,
  invoiceNo: z.string().nullable().openapi({ description: 'Given at finalize', example: 'OP/26-27/0000001' }),
  kind: InvoiceKind,
  status: InvoiceStatus,
  patient: PatientBrief,
  customer: z
    .object({ name: z.string(), mobile: z.string().nullable() })
    .nullable()
    .openapi({ description: 'A pharmacy walk-in without a patient record' }),
  visitId: Uuid.nullable(),
  admissionId: Uuid.nullable().openapi({ description: 'Inpatient bills: the stay' }),
  corporate: z
    .object({ id: Uuid, code: z.string(), name: z.string() })
    .nullable()
    .openapi({ description: 'CORPORATE bills: the company that pays' }),
  payerType: z.object({ id: Uuid, code: z.string(), name: z.string() }).nullable(),
  totals: Totals,
  finalizedAt: DateTime.nullable(),
  cancelledAt: DateTime.nullable(),
  createdAt: DateTime,
};
export const InvoiceSummary = registry.register('BillingInvoiceSummary', z.object(InvoiceBase));
export const Invoice = registry.register(
  'BillingInvoice',
  z.object({
    ...InvoiceBase,
    discount: z
      .object({
        reason: DiscountReason,
        note: z.string().nullable(),
        byId: Uuid.nullable(),
        approvedById: Uuid.nullable(),
      })
      .nullable(),
    pendingDiscount: DiscountRequest.nullable(),
    finalizedById: Uuid.nullable(),
    cancelReason: z.string().nullable(),
    creditNote: z
      .object({
        creditNoteNo: z.string().openapi({ example: 'CN/26-27/0000001' }),
        amount: Paise,
        createdAt: DateTime,
      })
      .nullable()
      .openapi({ description: 'The credit note that cancelled the whole bill' }),
    returnNotes: z
      .array(
        z.object({
          creditNoteNo: z.string(),
          amount: Paise,
          reason: z.string(),
          lines: z.array(z.object({ lineId: Uuid, qty: z.number().int(), amount: Paise })),
          createdAt: DateTime,
        }),
      )
      .openapi({ description: 'Credit notes for returned units (pharmacy)' }),
    lines: z.array(InvoiceLine),
    payments: z.array(Payment),
    refunds: z.array(Refund),
  }),
);

// ---- discount requests -------------------------------------------------------------------------------------------
export const Decide = registry.register(
  'BillingDecisionRequest',
  z.object({ approve: z.boolean(), note: Note }),
);
export const DiscountRequestListQuery = z.object({ status: DecisionStatus.default('PENDING') });

// ---- payments ----------------------------------------------------------------------------------------------------
export const CollectPayment = registry.register(
  'CollectBillingPaymentRequest',
  z
    .object({
      invoiceId: Uuid,
      mode: PaymentMode,
      amount: PositivePaise,
      reference: z.string().trim().max(100).optional(),
    })
    .refine((v) => v.mode === 'CASH' || !!v.reference, {
      message: 'UPI, card and cheque payments need the reference (UTR, approval code or cheque number)',
      path: ['reference'],
    }),
);

// ---- refunds -----------------------------------------------------------------------------------------------------
export const RequestRefund = registry.register(
  'RequestBillingRefundRequest',
  z.object({ paymentId: Uuid, amount: PositivePaise, reason: Reason }),
);
export const PayRefund = registry.register(
  'PayBillingRefundRequest',
  z.object({
    reference: z
      .string()
      .trim()
      .max(100)
      .optional()
      .openapi({ description: 'UPI / card / cheque reference' }),
  }),
);
export const RefundListQuery = z.object({
  status: RefundStatus.optional(),
  invoiceId: Uuid.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

// ---- cashier shifts ----------------------------------------------------------------------------------------------
export const OpenShift = registry.register(
  'OpenBillingShiftRequest',
  z.object({ openingCash: Paise.openapi({ description: 'Float in the drawer, paise' }) }),
);
export const CloseShift = registry.register(
  'CloseBillingShiftRequest',
  z.object({
    counted: CountedPerMode.openapi({
      description: 'Counted cash and settled UPI / card / cheque totals, paise',
    }),
    reason: z.string().trim().max(500).optional().openapi({ description: 'Needed when counted differs' }),
  }),
);
export const ApproveShift = registry.register('ApproveBillingShiftRequest', z.object({ note: Note }));
export const ShiftListQuery = z.object({ status: ShiftStatus.default('PENDING_APPROVAL') });
export const Shift = registry.register(
  'BillingShift',
  z.object({
    id: Uuid,
    userId: Uuid,
    status: ShiftStatus,
    openedAt: DateTime,
    openingCash: Paise,
    closedAt: DateTime.nullable(),
    expected: PerMode.openapi({
      description: 'Live while open; frozen at close. CASH includes the opening cash',
    }),
    counted: PerMode.nullable(),
    difference: z
      .number()
      .int()
      .nullable()
      .openapi({ description: 'counted - expected, all modes (negative = short)' }),
    differenceReason: z.string().nullable(),
    approvedById: Uuid.nullable(),
    approvedAt: DateTime.nullable(),
    paymentCount: z.number().int(),
  }),
);
export const CurrentShift = registry.register('BillingCurrentShift', z.object({ shift: Shift.nullable() }));

// ---- history ---------------------------------------------------------------------------------------------------
export const AuditEntry = registry.register(
  'BillingAuditEntry',
  z.object({
    id: Uuid,
    at: DateTime,
    action: z.string().openapi({ example: 'finalize' }),
    entity: z.string().openapi({ example: 'billing_invoice' }),
    entityId: z.string(),
    actor: z.object({ id: Uuid, name: z.string() }).nullable(),
    note: z.string().nullable().openapi({ description: 'Reason or note written with the change' }),
  }),
);

// ---- OpenAPI paths ----------------------------------------------------------------------------------------------
const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });
const pdf = {
  content: { 'application/pdf': { schema: z.string().openapi({ type: 'string', format: 'binary' }) } },
};
const auth = [{ bearerAuth: [] }];
const tags = ['billing'];
const idem = z.object({ 'Idempotency-Key': z.string().min(8).max(255) });
type Method = 'get' | 'post' | 'patch' | 'delete';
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
    extra?: Record<number, { description: string; content: unknown }>;
  },
) {
  const [status, description, schema] = opts.ok;
  registry.registerPath({
    method,
    path: p,
    operationId,
    tags,
    security: auth,
    summary,
    ...(opts.description ? { description: opts.description } : {}),
    request: opts.request ?? {},
    responses: {
      [status]: { description, ...(schema === 'pdf' ? pdf : json(schema)) },
      ...(opts.extra ?? {}),
      ...problemResponses(...opts.errors),
    },
  });
}

path(
  'get',
  '/billing/charges',
  'listBillingCharges',
  "A patient's charges (default: open, waiting to be billed)",
  {
    request: { query: ChargeListQuery },
    ok: [200, 'Charges', z.object({ items: z.array(Charge) })],
    errors: [401, 403, 422],
  },
);

path(
  'post',
  '/billing/invoices',
  'createBillingInvoice',
  'Draft bill from open charges and / or rate-list services',
  {
    description: 'Needs an Idempotency-Key header. The charges become BILLED (on this draft).',
    request: { headers: idem, body: json(CreateInvoice) },
    ok: [201, 'Draft bill', Invoice],
    errors: [400, 401, 403, 404, 409, 422],
  },
);
path('get', '/billing/invoices', 'listBillingInvoices', 'Bills, newest first', {
  request: { query: InvoiceListQuery },
  ok: [200, 'Bills', z.object({ items: z.array(InvoiceSummary) })],
  errors: [401, 403, 422],
});
path('get', '/billing/invoices/{id}', 'getBillingInvoice', 'A bill with lines, payments and refunds', {
  request: { params: IdParams },
  ok: [200, 'Bill', Invoice],
  errors: [401, 403, 404],
});
path(
  'post',
  '/billing/invoices/{id}/lines',
  'addBillingInvoiceLine',
  'Add an open charge or a service (draft only)',
  {
    description: 'Any line change removes the bill discount (it was approved for the old total).',
    request: { params: IdParams, body: json(AddLine) },
    ok: [200, 'Bill', Invoice],
    errors: [401, 403, 404, 409, 422],
  },
);
path(
  'delete',
  '/billing/invoices/{id}/lines/{lineId}',
  'removeBillingInvoiceLine',
  'Remove a line (draft only)',
  {
    description: 'A charge line goes back to OPEN. Removes the bill discount.',
    request: { params: LineParams },
    ok: [200, 'Bill', Invoice],
    errors: [401, 403, 404, 409, 422],
  },
);
path(
  'patch',
  '/billing/invoices/{id}/lines/{lineId}',
  'updateBillingInvoiceLine',
  'Change the qty of a line (draft only)',
  {
    description:
      'Rate-list lines only (a charge keeps the qty its module sent: 422 LINE_QTY_FIXED). Removes the discount.',
    request: { params: LineParams, body: json(UpdateLine) },
    ok: [200, 'Bill', Invoice],
    errors: [401, 403, 404, 409, 422],
  },
);
path(
  'get',
  '/billing/invoices/{id}/audit',
  'getBillingInvoiceAudit',
  'Who did what to a bill, oldest first',
  {
    description: "The bill, its lines' charges, discount requests, payments and refunds.",
    request: { params: IdParams },
    ok: [200, 'History', z.object({ items: z.array(AuditEntry) })],
    errors: [401, 403, 404],
  },
);
path('get', '/billing/cashiers', 'listBillingCashiers', 'Users who have had a cashier shift (bill filters)', {
  ok: [200, 'Cashiers', z.object({ items: z.array(z.object({ id: Uuid, name: z.string() })) })],
  errors: [401, 403],
});
path(
  'post',
  '/billing/invoices/{id}/discount',
  'applyBillingDiscount',
  'Bill and line discounts (draft only)',
  {
    description:
      'Sets the whole discount at once: `amount` on the bill plus `lines` on single lines. Within the limit of your ' +
      'role (setting billing.discountLimitBp, on the total): applied at once (200). Above it: 403 APPROVAL_LIMIT, ' +
      'or with requestApproval: true a pending request (202) that a user with billing.discount.approve and a high ' +
      'enough limit decides. All zero removes the discount. 422 DISCOUNT_EXCEEDS_LINE / DISCOUNT_EXCEEDS_TOTAL.',
    request: { params: IdParams, body: json(ApplyDiscount) },
    ok: [200, 'Bill', Invoice],
    extra: { 202: { description: 'Sent for approval', ...json(Invoice) } },
    errors: [401, 403, 404, 409, 422],
  },
);
path(
  'post',
  '/billing/invoices/{id}/finalize',
  'finalizeBillingInvoice',
  'Finalize: bill number, totals frozen',
  {
    description: '409 DISCOUNT_PENDING while a discount waits for approval.',
    request: { params: IdParams },
    ok: [200, 'Final bill', Invoice],
    errors: [401, 403, 404, 409, 422],
  },
);
path('post', '/billing/invoices/{id}/cancel', 'cancelBillingInvoice', 'Cancel a bill', {
  description:
    'A draft is just cancelled. A final bill needs every payment refunded first (409 UNREFUNDED_PAYMENTS) and ' +
    'gets a credit note. Its charges become OPEN again.',
  request: { params: IdParams, body: json(CancelInvoice) },
  ok: [200, 'Cancelled bill', Invoice],
  errors: [401, 403, 404, 409, 422],
});
path(
  'get',
  '/billing/invoices/{id}/pdf',
  'getBillingInvoicePdf',
  'The bill as an A4 PDF (final or cancelled)',
  {
    request: { params: IdParams },
    ok: [200, 'PDF', 'pdf'],
    errors: [401, 403, 404, 409],
  },
);

path(
  'get',
  '/billing/discount-requests',
  'listBillingDiscountRequests',
  'Discount requests (default: pending)',
  {
    request: { query: DiscountRequestListQuery },
    ok: [200, 'Requests', z.object({ items: z.array(DiscountRequest) })],
    errors: [401, 403, 422],
  },
);
path(
  'post',
  '/billing/discount-requests/{id}/decide',
  'decideBillingDiscount',
  'Approve or reject a discount',
  {
    description:
      'Never by the requester (403 SAME_USER); the discount must be within your own limit (403 APPROVAL_LIMIT).',
    request: { params: IdParams, body: json(Decide) },
    ok: [200, 'Decided', DiscountRequest],
    errors: [401, 403, 404, 409, 422],
  },
);

path('post', '/billing/payments', 'collectBillingPayment', 'Collect a payment against a final bill', {
  description:
    'Needs an Idempotency-Key header and an open shift (409 SHIFT_NOT_OPEN). Partial payments are fine; more ' +
    'than due: 422 PAYMENT_EXCEEDS_DUE. Cash above the setting billing.cashPaymentLimitPaise (per bill and per ' +
    'patient per day): 422 CASH_LIMIT_269ST.',
  request: { headers: idem, body: json(CollectPayment) },
  ok: [201, 'Payment with its receipt number', Payment],
  errors: [400, 401, 403, 404, 409, 422],
});
path(
  'get',
  '/billing/payments/{id}/receipt',
  'getBillingReceiptPdf',
  'Receipt PDF (paper: billing.receiptPaperSize)',
  {
    request: { params: IdParams },
    ok: [200, 'PDF', 'pdf'],
    errors: [401, 403, 404],
  },
);

path('post', '/billing/refunds', 'requestBillingRefund', 'Request a refund of (part of) a payment', {
  description:
    'Needs an Idempotency-Key header. In the payment mode; at most what is left of the payment (422 ' +
    'REFUND_EXCEEDS_PAID). A second person approves, a cashier pays out.',
  request: { headers: idem, body: json(RequestRefund) },
  ok: [201, 'Requested', Refund],
  errors: [400, 401, 403, 404, 409, 422],
});
path('get', '/billing/refunds', 'listBillingRefunds', 'Refunds, newest first', {
  request: { query: RefundListQuery },
  ok: [200, 'Refunds', z.object({ items: z.array(Refund) })],
  errors: [401, 403, 422],
});
path(
  'post',
  '/billing/refunds/{id}/decide',
  'decideBillingRefund',
  'Approve or reject a refund (not the requester)',
  {
    request: { params: IdParams, body: json(Decide) },
    ok: [200, 'Decided', Refund],
    errors: [401, 403, 404, 409, 422],
  },
);
path(
  'post',
  '/billing/refunds/{id}/pay',
  'payBillingRefund',
  'Pay out an approved refund (refund number given)',
  {
    description: 'Needs an Idempotency-Key header and an open shift; a cash refund comes out of this shift.',
    request: { params: IdParams, headers: idem, body: json(PayRefund) },
    ok: [200, 'Paid', Refund],
    errors: [400, 401, 403, 404, 409, 422],
  },
);

path('post', '/billing/shifts', 'openBillingShift', 'Open my cashier shift', {
  request: { body: json(OpenShift) },
  ok: [201, 'Open shift', Shift],
  errors: [401, 403, 409, 422],
});
path('get', '/billing/shifts/current', 'getCurrentBillingShift', 'My open shift with live expected amounts', {
  ok: [200, 'Shift or null', CurrentShift],
  errors: [401, 403],
});
path(
  'post',
  '/billing/shifts/current/close',
  'closeBillingShift',
  'Close my shift with the counted amounts',
  {
    description:
      'No difference: CLOSED. A difference needs a reason (422 DIFFERENCE_REASON_REQUIRED) and goes to ' +
      'PENDING_APPROVAL for a user with billing.shift.approve.',
    request: { body: json(CloseShift) },
    ok: [200, 'Closed shift', Shift],
    errors: [401, 403, 404, 422],
  },
);
path('get', '/billing/shifts', 'listBillingShifts', 'Shifts (default: waiting for approval)', {
  request: { query: ShiftListQuery },
  ok: [200, 'Shifts', z.object({ items: z.array(Shift) })],
  errors: [401, 403, 422],
});
path(
  'post',
  '/billing/shifts/{id}/approve',
  'approveBillingShift',
  'Approve a shift closed with a difference',
  {
    request: { params: IdParams, body: json(ApproveShift) },
    ok: [200, 'Approved', Shift],
    errors: [401, 403, 404, 409],
  },
);
