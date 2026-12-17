import { z } from 'zod';
import { problemResponses, registry } from '../../lib/openapi.js';

const DateTime = z.string().openapi({ format: 'date-time' });
const IsoDate = z.iso.date().openapi({ description: 'YYYY-MM-DD', example: '2027-01-04' });
const Uuid = z.uuid();
const Paise = z
  .number()
  .int()
  .min(0)
  .max(Number.MAX_SAFE_INTEGER)
  .openapi({ description: 'Paise (₹1 = 100)' });
const Units = z.number().int().min(1).max(10_000);
const Reason = z.string().trim().min(3, 'At least 3 characters').max(500);
const Opt = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((v) => (v ? v : undefined));

export const SaleStatus = z.enum(['COMPLETED', 'CANCELLED']);
export const IdParams = z.object({ id: Uuid });

// ---- FEFO -------------------------------------------------------------------------------------------------------
export const FefoQuery = z.object({ itemId: Uuid, qty: z.coerce.number().int().min(1).max(10_000) });
export const Fefo = registry.register(
  'PharmacyFefo',
  z.object({
    item: z.object({
      id: Uuid,
      code: z.string(),
      name: z.string(),
      schedule: z.enum(['NONE', 'H', 'H1', 'X', 'NDPS']),
    }),
    qty: z.number().int(),
    available: z
      .number()
      .int()
      .openapi({ description: 'Sellable units in all (expired / near-expiry left out)' }),
    short: z.boolean().openapi({ description: 'true: not enough sellable stock for qty' }),
    picks: z.array(
      z.object({
        batchId: Uuid,
        batchNo: z.string(),
        expiry: IsoDate,
        qty: z.number().int(),
        mrp: Paise.openapi({ description: 'Per unit, GST included' }),
      }),
    ),
  }),
);

// ---- sales ------------------------------------------------------------------------------------------------------
const SaleLineInput = z.object({
  itemId: Uuid,
  qty: Units,
  batchId: Uuid.optional().openapi({ description: 'Left out: FEFO picks (may split over batches)' }),
  scannedBatchNo: z
    .string()
    .trim()
    .toUpperCase()
    .min(1)
    .max(30)
    .optional()
    .openapi({ description: 'Batch no. read from the pack; must match the batch (422 BATCH_MISMATCH)' }),
  rate: Paise.optional().openapi({
    description: 'Selling price per unit, GST included. Left out: MRP. Above MRP: 422 PRICE_ABOVE_MRP',
  }),
  dosage: z
    .string()
    .trim()
    .max(200)
    .optional()
    .transform((v) => (v ? v : undefined))
    .openapi({ description: 'How to take it, printed on the bill (any language), e.g. "1-0-1 खाने के बाद"' }),
});
export const QuoteSale = registry.register(
  'QuotePharmacySaleRequest',
  z.object({ lines: z.array(SaleLineInput).min(1, 'At least one medicine').max(50) }),
);
export const SaleQuote = registry.register(
  'PharmacySaleQuote',
  z.object({
    lines: z.array(
      z.object({
        lineIndex: z.number().int().openapi({ description: 'Which request line this comes from (0-based)' }),
        itemId: Uuid,
        itemName: z.string(),
        schedule: z.enum(['NONE', 'H', 'H1', 'X', 'NDPS']),
        batchId: Uuid,
        batchNo: z.string(),
        expiry: IsoDate,
        qty: z.number().int(),
        rate: Paise,
        mrp: Paise,
        gstRateBp: z.number().int(),
        taxable: Paise,
        gst: Paise,
        amount: Paise,
      }),
    ),
    totals: z.object({
      gross: Paise.openapi({ description: 'Sum of the line amounts (GST included)' }),
      taxable: Paise,
      gst: Paise,
      roundOff: z.number().int(),
      net: Paise.openapi({ description: 'What the bill will be, rounded to the rupee' }),
    }),
    needsRx: z
      .boolean()
      .openapi({ description: 'A Schedule H / H1 line is in the cart: the prescriber details are required' }),
  }),
);
export const CreateSale = registry.register(
  'CreatePharmacySaleRequest',
  z
    .object({
      patientId: Uuid.optional(),
      customerName: Opt(120).openapi({ description: 'Walk-in without a patient record' }),
      customerMobile: z
        .string()
        .trim()
        .regex(/^[6-9]\d{9}$/, '10-digit mobile number')
        .optional(),
      prescriberName: Opt(120).openapi({ description: 'Needed for Schedule H / H1' }),
      prescriberRegNo: Opt(40).openapi({
        description: "Doctor's registration no.; needed for Schedule H / H1",
      }),
      rxRef: Opt(60).openapi({ description: 'Prescription reference; needed for Schedule H / H1' }),
      rxDate: IsoDate.optional(),
      lines: z.array(SaleLineInput).min(1, 'At least one medicine').max(50),
    })
    .refine((v) => !!v.patientId !== !!v.customerName, {
      message: 'Choose a patient, or type the walk-in customer name (not both)',
      path: ['customerName'],
    }),
);
export const CancelSale = registry.register('CancelPharmacySaleRequest', z.object({ reason: Reason }));
export const ReturnSale = registry.register(
  'ReturnPharmacySaleRequest',
  z.object({
    reason: Reason,
    lines: z
      .array(
        z.object({
          saleLineId: Uuid,
          qty: Units,
          restock: z.boolean().default(true).openapi({
            description: 'false: damaged / not fit to sell again; credited but not put back on the shelf',
          }),
        }),
      )
      .min(1)
      .max(50),
  }),
);

const SaleLine = z.object({
  id: Uuid,
  itemId: Uuid,
  itemName: z.string(),
  schedule: z.enum(['NONE', 'H', 'H1', 'X', 'NDPS']),
  batchId: Uuid,
  batchNo: z.string(),
  expiry: IsoDate,
  qty: z.number().int(),
  rate: Paise,
  mrp: Paise,
  gstRateBp: z.number().int(),
  amount: Paise,
  returnedQty: z.number().int(),
  dosage: z.string().nullable(),
  invoiceLineId: Uuid,
});
const SaleReturn = z.object({
  id: Uuid,
  reason: z.string(),
  amount: Paise,
  creditNoteNo: z.string(),
  lines: z.array(z.object({ saleLineId: Uuid, qty: z.number().int(), amount: Paise })),
  createdById: Uuid,
  createdAt: DateTime,
});
const SaleBase = {
  id: Uuid,
  invoiceId: Uuid,
  invoiceNo: z.string().openapi({ example: 'PH/26-27/0000001' }),
  status: SaleStatus,
  patient: z.object({ id: Uuid, uhid: z.string(), fullName: z.string() }).nullable(),
  customer: z.object({ name: z.string(), mobile: z.string().nullable() }).nullable(),
  total: Paise.openapi({ description: 'The bill total (rounded to the rupee)' }),
  soldById: Uuid,
  createdAt: DateTime,
};
export const SaleSummary = registry.register('PharmacySaleSummary', z.object(SaleBase));
export const Sale = registry.register(
  'PharmacySale',
  z.object({
    ...SaleBase,
    prescriber: z
      .object({
        name: z.string(),
        regNo: z.string().nullable(),
        rxRef: z.string().nullable(),
        rxDate: IsoDate.nullable(),
      })
      .nullable(),
    cancelReason: z.string().nullable(),
    cancelledAt: DateTime.nullable(),
    lines: z.array(SaleLine),
    returns: z.array(SaleReturn),
    returnableUntil: IsoDate.openapi({
      description: 'Last IST day a return is taken (pharmacy.returnWindowDays)',
    }),
  }),
);
export const SaleListQuery = z
  .object({
    patientId: Uuid.optional(),
    invoiceNo: z
      .string()
      .trim()
      .toUpperCase()
      .max(30)
      .optional()
      .openapi({ description: 'The bill number, e.g. PH/26-27/0000001 (scanned from the bill)' }),
    status: SaleStatus.optional(),
    from: IsoDate.optional(),
    to: IsoDate.optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  })
  .refine((q) => !q.from || !q.to || q.from <= q.to, { message: 'from is after to', path: ['from'] });
export const ReturnResult = registry.register(
  'PharmacyReturnResult',
  z.object({
    sale: Sale,
    creditNoteNo: z.string().openapi({ example: 'CN/26-27/0000001' }),
    amount: Paise,
    refundIds: z
      .array(Uuid)
      .openapi({ description: 'Refund requests made in billing; approve and pay them there' }),
  }),
);

// ---- reports ----------------------------------------------------------------------------------------------------
export const H1Query = z
  .object({
    from: IsoDate.optional(),
    to: IsoDate.optional(),
    itemId: Uuid.optional(),
    limit: z.coerce.number().int().min(1).max(1000).default(200),
  })
  .refine((q) => !q.from || !q.to || q.from <= q.to, { message: 'from is after to', path: ['from'] });
export const H1Entry = registry.register(
  'PharmacyH1Entry',
  z.object({
    id: Uuid,
    at: DateTime,
    item: z.object({ id: Uuid, name: z.string() }),
    batchNo: z.string(),
    patientId: Uuid.nullable(),
    patientName: z.string(),
    prescriberName: z.string(),
    prescriberRegNo: z.string(),
    rxRef: z.string(),
    qtyOut: z.number().int(),
    qtyIn: z.number().int(),
    balance: z.number().int().openapi({ description: "The store's units of the drug after this entry" }),
    saleId: Uuid,
    invoiceNo: z.string().nullable(),
    byId: Uuid,
  }),
);
export const DailyQuery = z.object({
  date: IsoDate.optional().openapi({ description: 'IST date; left out: today' }),
});
export const DailySales = registry.register(
  'PharmacyDailySales',
  z.object({
    date: IsoDate,
    sales: z.number().int().openapi({ description: 'Sales made that day (cancelled ones not counted)' }),
    cancelled: z.number().int(),
    salesTotal: Paise,
    returns: z.number().int(),
    returnsTotal: Paise,
    netTotal: z.number().int().openapi({ description: 'salesTotal - returnsTotal, paise' }),
    items: z.array(
      z.object({
        itemId: Uuid,
        name: z.string(),
        qty: z.number().int(),
        amount: Paise,
      }),
    ),
  }),
);

// ---- OpenAPI paths ----------------------------------------------------------------------------------------------
const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });
const auth = [{ bearerAuth: [] }];
const tags = ['pharmacy'];
const idem = z.object({ 'Idempotency-Key': z.string().min(8).max(255) });
function path(
  method: 'get' | 'post',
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
    tags,
    security: auth,
    summary,
    ...(opts.description ? { description: opts.description } : {}),
    request: opts.request ?? {},
    responses: { [status]: { description, ...json(schema) }, ...problemResponses(...opts.errors) },
  });
}

path('get', '/pharmacy/fefo', 'getPharmacyFefo', 'Batches to sell from, earliest expiry first', {
  request: { query: FefoQuery },
  ok: [200, 'Suggested batches', Fefo],
  errors: [401, 403, 404, 422],
});
path('post', '/pharmacy/sales/quote', 'quotePharmacySale', 'Price a cart without selling it', {
  description:
    'Same checks as a sale (batch, MRP, discount limit, stock) but writes nothing: the batches FEFO would take, ' +
    'GST worked back out of each line and the rounded bill total. The prescriber is checked only at the sale ' +
    '(needsRx says it will be asked for).',
  request: { body: json(QuoteSale) },
  ok: [200, 'Quote', SaleQuote],
  errors: [400, 401, 403, 404, 409, 422],
});
path('post', '/pharmacy/sales', 'createPharmacySale', 'Sell medicines (one step: stock out + final bill)', {
  description:
    'Needs an Idempotency-Key header. Takes the stock (FEFO unless a batch is given), writes the ledger and the H1 ' +
    'register, and makes a FINAL pharmacy bill (PH/…); take payment with POST /billing/payments. ' +
    '422 BATCH_MISMATCH / BATCH_EXPIRED / PRICE_ABOVE_MRP / DISCOUNT_ABOVE_LIMIT / SCHEDULE_RX_REQUIRED / ' +
    'SCHEDULE_X_NOT_SUPPORTED / ITEM_INACTIVE; 409 INSUFFICIENT_STOCK; 403 DISCOUNT_NOT_ALLOWED.',
  request: { headers: idem, body: json(CreateSale) },
  ok: [201, 'Sale', Sale],
  errors: [400, 401, 403, 404, 409, 422],
});
path('get', '/pharmacy/sales', 'listPharmacySales', 'Sales, newest first', {
  request: { query: SaleListQuery },
  ok: [200, 'Sales', z.object({ items: z.array(SaleSummary) })],
  errors: [401, 403, 422],
});
path('get', '/pharmacy/sales/{id}', 'getPharmacySale', 'One sale with its lines and returns', {
  request: { params: IdParams },
  ok: [200, 'Sale', Sale],
  errors: [401, 403, 404],
});
path('post', '/pharmacy/sales/{id}/cancel', 'cancelPharmacySale', 'Cancel an unpaid sale', {
  description:
    'Stock goes back; the bill is cancelled with a credit note. A paid sale: 409 SALE_PAID (return it).',
  request: { params: IdParams, body: json(CancelSale) },
  ok: [200, 'Cancelled sale', Sale],
  errors: [400, 401, 403, 404, 409, 422],
});
path('post', '/pharmacy/sales/{id}/returns', 'returnPharmacySale', 'Take medicines back from a paid sale', {
  description:
    'Needs an Idempotency-Key header. Within pharmacy.returnWindowDays (422 RETURN_NOT_ALLOWED). Stock goes back ' +
    '(unless restock is false), a credit note covers the units and refund requests go to billing for approval.',
  request: { headers: idem, params: IdParams, body: json(ReturnSale) },
  ok: [201, 'Return made', ReturnResult],
  errors: [400, 401, 403, 404, 409, 422],
});
path('get', '/pharmacy/h1-register', 'listPharmacyH1Register', 'Schedule H1 register, newest first', {
  request: { query: H1Query },
  ok: [200, 'Register entries', z.object({ items: z.array(H1Entry) })],
  errors: [401, 403, 422],
});
path('get', '/pharmacy/reports/daily-sales', 'getPharmacyDailySales', 'Sales and returns of one day', {
  request: { query: DailyQuery },
  ok: [200, 'Day summary', DailySales],
  errors: [401, 403, 422],
});
