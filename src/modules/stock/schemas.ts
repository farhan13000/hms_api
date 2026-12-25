import { z } from 'zod';
import { problemResponses, registry } from '../../lib/openapi.js';

const DateTime = z.string().openapi({ format: 'date-time' });
const IsoDate = z.iso.date().openapi({ description: 'YYYY-MM-DD', example: '2028-06-30' });
const Uuid = z.uuid();
/** Paise as a whole number (₹1 = 100). */
const Paise = z
  .number()
  .int()
  .min(0)
  .max(Number.MAX_SAFE_INTEGER)
  .openapi({ description: 'Paise (₹1 = 100)' });
const BasisPoints = z.number().int().min(0).max(10_000).openapi({ description: '1200 = 12 %' });
const Units = z.number().int().min(1).max(100_000).openapi({ description: 'Units (tablets, bottles ...)' });
const Reason = z.string().trim().min(3, 'At least 3 characters').max(500);
const Text = (max = 120) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((v) => (v ? v : undefined));
const Code = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9][A-Z0-9_-]{1,29}$/, '2-30 characters: letters, digits, dash or underscore');
const Name = z.string().trim().min(2, 'At least 2 characters').max(200);
const Gstin = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z0-9]Z[A-Z0-9]$/, 'A 15-character GSTIN');
const Mobile = z
  .string()
  .trim()
  .regex(/^[6-9]\d{9}$/, '10-digit mobile number');

export const Schedule = z.enum(['NONE', 'H', 'H1', 'X', 'NDPS']).openapi({
  description:
    'Drug schedule: H / H1 need a prescription; H1 goes to the H1 register; X / NDPS are controlled (inpatient only, register with a double sign)',
});
export const LedgerType = z.enum([
  'PURCHASE',
  'PURCHASE_RETURN',
  'SALE',
  'RETURN',
  'ADJUST',
  'EXPIRE',
  'ISSUE',
  'TRANSFER_OUT',
  'TRANSFER_IN',
  'WARD_USE',
  'WASTAGE',
  'OT_USE',
  'CONSUME',
]);
export const GrnStatus = z.enum(['DRAFT', 'FINAL', 'CANCELLED']);

export const IdParams = z.object({ id: Uuid });
const Paging = {
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
};
const page = <T extends z.ZodType>(item: T) =>
  z.object({
    items: z.array(item),
    total: z.number().int(),
    page: z.number().int(),
    pageSize: z.number().int(),
  });

// ---- items ------------------------------------------------------------------------------------------------------
const ItemFields = {
  code: Code,
  name: Name,
  genericName: Text(200),
  form: Text(40).openapi({ example: 'Tablet' }),
  strength: Text(40).openapi({ example: '500 mg' }),
  manufacturer: Text(),
  schedule: Schedule.default('NONE'),
  hsn: z
    .string()
    .trim()
    .regex(/^\d{4,8}$/, '4-8 digits')
    .optional(),
  gstRateBp: BasisPoints.default(1200),
  packSize: z.number().int().min(1).max(10_000).default(1),
  unit: z.string().trim().min(1).max(20).default('unit').openapi({ example: 'tablet' }),
  barcode: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9-]{4,40}$/, '4-40 letters or digits')
    .optional(),
  reorderLevel: z.number().int().min(0).max(1_000_000).default(0),
};
export const CreateItem = registry.register('CreateStockItemRequest', z.object(ItemFields));
export const UpdateItem = registry.register(
  'UpdateStockItemRequest',
  z
    .object({
      ...ItemFields,
      // optional fields may be cleared with null
      genericName: z.string().trim().max(200).nullable(),
      form: z.string().trim().max(40).nullable(),
      strength: z.string().trim().max(40).nullable(),
      manufacturer: z.string().trim().max(120).nullable(),
      hsn: z
        .string()
        .trim()
        .regex(/^\d{4,8}$/, '4-8 digits')
        .nullable(),
      barcode: z
        .string()
        .trim()
        .regex(/^[A-Za-z0-9-]{4,40}$/, '4-40 letters or digits')
        .nullable(),
      schedule: Schedule,
      gstRateBp: BasisPoints,
      packSize: z.number().int().min(1).max(10_000),
      unit: z.string().trim().min(1).max(20),
      reorderLevel: z.number().int().min(0).max(1_000_000),
      isActive: z.boolean(),
    })
    .partial(),
);
export const Item = registry.register(
  'StockItem',
  z.object({
    id: Uuid,
    code: z.string(),
    name: z.string(),
    genericName: z.string().nullable(),
    form: z.string().nullable(),
    strength: z.string().nullable(),
    manufacturer: z.string().nullable(),
    schedule: Schedule,
    hsn: z.string().nullable(),
    gstRateBp: z.number().int(),
    packSize: z.number().int(),
    unit: z.string(),
    barcode: z.string().nullable(),
    reorderLevel: z.number().int(),
    isActive: z.boolean(),
    createdAt: DateTime,
    updatedAt: DateTime,
  }),
);
export const ItemListQuery = z.object({
  search: z
    .string()
    .trim()
    .max(100)
    .optional()
    .openapi({ description: 'Code, name, generic name or barcode' }),
  active: z.enum(['true', 'false']).optional(),
  ...Paging,
});
export const ItemLookupQuery = z.object({
  code: z.string().trim().min(1).max(40).openapi({ description: 'A scanned barcode or the item code' }),
});
export const ItemLookup = registry.register(
  'StockItemLookup',
  z.object({
    item: Item,
    available: z
      .number()
      .int()
      .openapi({ description: 'Sellable units in the main store (not near expiry)' }),
  }),
);

// ---- suppliers --------------------------------------------------------------------------------------------------
const SupplierFields = {
  name: Name,
  gstin: Gstin.optional(),
  drugLicenceNo: Text(60),
  contactName: Text(),
  phone: Mobile.optional(),
  email: z.email().optional(),
  address: Text(500),
};
export const CreateSupplier = registry.register('CreateStockSupplierRequest', z.object(SupplierFields));
export const UpdateSupplier = registry.register(
  'UpdateStockSupplierRequest',
  z
    .object({
      name: Name,
      gstin: Gstin.nullable(),
      drugLicenceNo: z.string().trim().max(60).nullable(),
      contactName: z.string().trim().max(120).nullable(),
      phone: Mobile.nullable(),
      email: z.email().nullable(),
      address: z.string().trim().max(500).nullable(),
      isActive: z.boolean(),
    })
    .partial(),
);
export const Supplier = registry.register(
  'StockSupplier',
  z.object({
    id: Uuid,
    name: z.string(),
    gstin: z.string().nullable(),
    drugLicenceNo: z.string().nullable(),
    contactName: z.string().nullable(),
    phone: z.string().nullable(),
    email: z.string().nullable(),
    address: z.string().nullable(),
    isActive: z.boolean(),
    createdAt: DateTime,
  }),
);
export const SupplierListQuery = z.object({
  search: z.string().trim().max(100).optional(),
  active: z.enum(['true', 'false']).optional(),
  ...Paging,
});

// ---- GRN --------------------------------------------------------------------------------------------------------
const GrnLineInput = z.object({
  itemId: Uuid,
  batchNo: z.string().trim().toUpperCase().min(1).max(30),
  expiry: IsoDate,
  qty: z.number().int().min(0).max(100_000).openapi({ description: 'Units charged' }),
  freeQty: z.number().int().min(0).max(100_000).default(0).openapi({ description: 'Units free (scheme)' }),
  rate: Paise.openapi({ description: 'Purchase rate per unit before GST, paise' }),
  mrp: Paise.openapi({ description: 'MRP per unit, GST included, paise' }),
  gstRateBp: BasisPoints.optional().openapi({ description: "Left out: the item's GST rate" }),
});
export const SaveGrn = registry.register(
  'SaveStockGrnRequest',
  z.object({
    supplierId: Uuid,
    invoiceNo: z.string().trim().min(1).max(40).openapi({ description: "The supplier's invoice number" }),
    invoiceDate: IsoDate,
    note: Text(500),
    lines: z
      .array(
        GrnLineInput.refine((l) => l.qty + l.freeQty >= 1, {
          message: 'At least one unit',
          path: ['qty'],
        }),
      )
      .min(1, 'At least one line')
      .max(200),
  }),
);
const GrnLine = z.object({
  id: Uuid,
  itemId: Uuid,
  itemName: z.string(),
  batchNo: z.string(),
  expiry: IsoDate,
  qty: z.number().int(),
  freeQty: z.number().int(),
  rate: Paise,
  mrp: Paise,
  gstRateBp: z.number().int(),
  taxable: Paise,
  gst: Paise,
  amount: Paise,
  batchId: Uuid.nullable(),
});
const GrnBase = {
  id: Uuid,
  grnNo: z.string().nullable().openapi({ description: 'Given at finalize', example: 'GRN/2026-27/000001' }),
  supplier: z.object({ id: Uuid, name: z.string() }),
  invoiceNo: z.string(),
  invoiceDate: IsoDate,
  status: GrnStatus,
  taxable: Paise,
  gst: Paise,
  total: Paise,
  note: z.string().nullable(),
  createdById: Uuid,
  finalizedAt: DateTime.nullable(),
  cancelReason: z.string().nullable(),
  createdAt: DateTime,
};
export const GrnSummary = registry.register('StockGrnSummary', z.object(GrnBase));
export const Grn = registry.register('StockGrn', z.object({ ...GrnBase, lines: z.array(GrnLine) }));
export const GrnListQuery = z.object({
  status: GrnStatus.optional(),
  supplierId: Uuid.optional(),
  ...Paging,
});
export const CancelGrn = registry.register('CancelStockGrnRequest', z.object({ reason: Reason }));

// ---- purchase returns, adjustments, write-offs ----------------------------------------------------------------------
export const CreatePurchaseReturn = registry.register(
  'CreateStockPurchaseReturnRequest',
  z.object({
    supplierId: Uuid,
    reason: Reason,
    lines: z
      .array(z.object({ batchId: Uuid, qty: Units }))
      .min(1)
      .max(100),
  }),
);
export const PurchaseReturn = registry.register(
  'StockPurchaseReturn',
  z.object({
    id: Uuid,
    returnNo: z.string().openapi({ example: 'PRT/2026-27/000001' }),
    supplier: z.object({ id: Uuid, name: z.string() }),
    reason: z.string(),
    total: Paise.openapi({ description: 'At purchase rate, before GST' }),
    lines: z.array(
      z.object({
        batchId: Uuid,
        itemName: z.string(),
        batchNo: z.string(),
        qty: z.number().int(),
        rate: Paise,
        amount: Paise,
      }),
    ),
    createdById: Uuid,
    createdAt: DateTime,
  }),
);
export const PurchaseReturnListQuery = z.object({ supplierId: Uuid.optional(), ...Paging });
export const Adjust = registry.register(
  'AdjustStockRequest',
  z.object({
    batchId: Uuid,
    qty: z
      .number()
      .int()
      .min(-100_000)
      .max(100_000)
      .refine((v) => v !== 0, 'Not zero')
      .openapi({ description: '+ found, - lost / damaged (units)' }),
    reason: Reason,
  }),
);
export const WriteOff = registry.register(
  'WriteOffExpiredStockRequest',
  z.object({ batchId: Uuid, reason: Reason.optional() }),
);
export const LedgerEntry = registry.register(
  'StockLedgerEntry',
  z.object({
    id: Uuid,
    storeId: Uuid,
    batchId: Uuid,
    batchNo: z.string(),
    itemId: Uuid,
    type: LedgerType,
    qty: z.number().int().openapi({ description: '+ in, - out' }),
    balanceAfter: z.number().int().openapi({ description: 'Store x batch balance right after this entry' }),
    refType: z.string(),
    refId: z.string(),
    note: z.string().nullable(),
    byId: Uuid,
    at: DateTime,
  }),
);
export const LedgerQuery = z
  .object({
    itemId: Uuid.optional(),
    batchId: Uuid.optional(),
    storeId: Uuid.optional().openapi({ description: 'One store only (e.g. a ward floor-stock store)' }),
    limit: z.coerce.number().int().min(1).max(500).default(100),
  })
  .refine((q) => !!q.itemId || !!q.batchId || !!q.storeId, {
    message: 'Give itemId, batchId or storeId',
    path: ['itemId'],
  });

// ---- reports ----------------------------------------------------------------------------------------------------
const BatchRow = z.object({
  batchId: Uuid,
  batchNo: z.string(),
  expiry: IsoDate,
  mrp: Paise,
  purchaseRate: Paise,
  qty: z.number().int(),
});
export const StockQuery = z.object({
  storeId: Uuid.optional().openapi({ description: 'Left out: the main store' }),
  search: z.string().trim().max(100).optional(),
  includeEmpty: z
    .enum(['true', 'false'])
    .default('false')
    .openapi({ description: 'Also items with no stock' }),
  ...Paging,
});
export const ItemStock = registry.register(
  'StockItemStock',
  z.object({
    item: z.object({ id: Uuid, code: z.string(), name: z.string(), unit: z.string(), schedule: Schedule }),
    qty: z.number().int().openapi({ description: 'All batches, expired ones too' }),
    value: Paise.openapi({ description: 'qty x purchase rate (before GST)' }),
    batches: z.array(BatchRow),
  }),
);
const ExpiryRow = z.object({
  item: z.object({ id: Uuid, code: z.string(), name: z.string() }),
  ...BatchRow.shape,
  daysLeft: z.number().int().openapi({ description: 'Days until expiry (negative: expired)' }),
  value: Paise.openapi({ description: 'qty x purchase rate (before GST)' }),
});
export const ExpiryItem = registry.register('StockExpiryRow', ExpiryRow);
export const NearExpiryQuery = z.object({
  days: z.coerce
    .number()
    .int()
    .min(1)
    .max(365)
    .optional()
    .openapi({ description: 'Usually 30, 60 or 90. Left out: the setting pharmacy.nearExpiryDays' }),
});
export const ReorderRow = registry.register(
  'StockReorderRow',
  z.object({
    item: z.object({ id: Uuid, code: z.string(), name: z.string(), unit: z.string() }),
    reorderLevel: z.number().int(),
    qty: z.number().int().openapi({ description: 'Sellable units now (not expired)' }),
    shortBy: z.number().int().openapi({ description: 'reorderLevel - qty (0 when exactly at the level)' }),
  }),
);

// ---- OpenAPI paths ----------------------------------------------------------------------------------------------
const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });
const auth = [{ bearerAuth: [] }];
const tags = ['stock'];
type Method = 'get' | 'post' | 'patch' | 'put';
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
    tags,
    security: auth,
    summary,
    ...(opts.description ? { description: opts.description } : {}),
    request: opts.request ?? {},
    responses: { [status]: { description, ...json(schema) }, ...problemResponses(...opts.errors) },
  });
}
const id = { params: IdParams };

path('get', '/stock/items', 'listStockItems', 'Items (drugs and consumables)', {
  request: { query: ItemListQuery },
  ok: [200, 'Items', page(Item)],
  errors: [401, 403, 422],
});
path('post', '/stock/items', 'createStockItem', 'Add an item', {
  request: { body: json(CreateItem) },
  ok: [201, 'Item', Item],
  errors: [400, 401, 403, 409, 422],
});
path('get', '/stock/items/lookup', 'lookupStockItem', 'Find an item by scanned barcode or code', {
  request: { query: ItemLookupQuery },
  ok: [200, 'Item and sellable stock', ItemLookup],
  errors: [401, 403, 404, 422],
});
path('get', '/stock/items/{id}', 'getStockItem', 'One item', {
  request: id,
  ok: [200, 'Item', Item],
  errors: [401, 403, 404],
});
path('patch', '/stock/items/{id}', 'updateStockItem', 'Change an item (isActive false hides it from sale)', {
  request: { ...id, body: json(UpdateItem) },
  ok: [200, 'Item', Item],
  errors: [400, 401, 403, 404, 409, 422],
});
path('get', '/stock/suppliers', 'listStockSuppliers', 'Suppliers', {
  request: { query: SupplierListQuery },
  ok: [200, 'Suppliers', page(Supplier)],
  errors: [401, 403, 422],
});
path('post', '/stock/suppliers', 'createStockSupplier', 'Add a supplier', {
  request: { body: json(CreateSupplier) },
  ok: [201, 'Supplier', Supplier],
  errors: [400, 401, 403, 422],
});
path('patch', '/stock/suppliers/{id}', 'updateStockSupplier', 'Change a supplier', {
  request: { ...id, body: json(UpdateSupplier) },
  ok: [200, 'Supplier', Supplier],
  errors: [400, 401, 403, 404, 422],
});
path('get', '/stock/grns', 'listStockGrns', 'Goods received notes, newest first', {
  request: { query: GrnListQuery },
  ok: [200, 'GRNs', page(GrnSummary)],
  errors: [401, 403, 422],
});
path('post', '/stock/grns', 'createStockGrn', 'Draft GRN from a supplier invoice', {
  description:
    'Nothing reaches stock until finalize. 409 DUPLICATE_SUPPLIER_INVOICE if the invoice is entered already.',
  request: { body: json(SaveGrn) },
  ok: [201, 'Draft GRN', Grn],
  errors: [400, 401, 403, 404, 409, 422],
});
path('get', '/stock/grns/{id}', 'getStockGrn', 'One GRN with its lines', {
  request: id,
  ok: [200, 'GRN', Grn],
  errors: [401, 403, 404],
});
path('put', '/stock/grns/{id}', 'updateStockGrn', 'Replace a draft GRN (header and lines)', {
  request: { ...id, body: json(SaveGrn) },
  ok: [200, 'Draft GRN', Grn],
  errors: [400, 401, 403, 404, 409, 422],
});
path('post', '/stock/grns/{id}/finalize', 'finalizeStockGrn', 'Post a GRN to stock', {
  description:
    'Gives the GRN number, creates or reuses the batches, adds the units (qty + free) to the main store and ' +
    'writes the ledger, all in one transaction. 422 SHORT_EXPIRY / MRP_BELOW_RATE / BATCH_DETAILS_DIFFER.',
  request: id,
  ok: [200, 'Final GRN', Grn],
  errors: [401, 403, 404, 409, 422],
});
path('post', '/stock/grns/{id}/cancel', 'cancelStockGrn', 'Cancel a draft GRN', {
  request: { ...id, body: json(CancelGrn) },
  ok: [200, 'Cancelled GRN', Grn],
  errors: [400, 401, 403, 404, 409, 422],
});
path('get', '/stock/purchase-returns', 'listStockPurchaseReturns', 'Returns to suppliers, newest first', {
  request: { query: PurchaseReturnListQuery },
  ok: [200, 'Purchase returns', page(PurchaseReturn)],
  errors: [401, 403, 422],
});
path('post', '/stock/purchase-returns', 'createStockPurchaseReturn', 'Send stock back to a supplier', {
  description:
    'Takes the units out of the main store (409 INSUFFICIENT_STOCK if not there) and writes the ledger.',
  request: { body: json(CreatePurchaseReturn) },
  ok: [201, 'Purchase return', PurchaseReturn],
  errors: [400, 401, 403, 404, 409, 422],
});
path('post', '/stock/adjustments', 'adjustStock', 'Correct the stock of a batch (found / lost / damaged)', {
  request: { body: json(Adjust) },
  ok: [201, 'Ledger entry', LedgerEntry],
  errors: [400, 401, 403, 404, 409, 422],
});
path('post', '/stock/write-offs', 'writeOffExpiredStock', 'Write off what is left of an expired batch', {
  description:
    '422 NOT_EXPIRED for a batch that has not expired; 409 INSUFFICIENT_STOCK when nothing is left.',
  request: { body: json(WriteOff) },
  ok: [201, 'Ledger entry', LedgerEntry],
  errors: [400, 401, 403, 404, 409, 422],
});
path('get', '/stock/ledger', 'listStockLedger', 'Stock movements of an item or a batch, newest first', {
  request: { query: LedgerQuery },
  ok: [200, 'Ledger', z.object({ items: z.array(LedgerEntry) })],
  errors: [401, 403, 422],
});
path('get', '/stock/balances', 'listStockBalances', 'Stock by item, with its batches (main store)', {
  request: { query: StockQuery },
  ok: [200, 'Stock', page(ItemStock)],
  errors: [401, 403, 422],
});
path('get', '/stock/near-expiry', 'listStockNearExpiry', 'Batches expiring within N days (not yet expired)', {
  request: { query: NearExpiryQuery },
  ok: [200, 'Near expiry, soonest first', z.object({ days: z.number().int(), items: z.array(ExpiryItem) })],
  errors: [401, 403, 422],
});
path('get', '/stock/expired', 'listStockExpired', 'Expired batches still in stock', {
  ok: [200, 'Expired, oldest first', z.object({ items: z.array(ExpiryItem) })],
  errors: [401, 403],
});
path('get', '/stock/reorder', 'listStockReorder', 'Items at or below their reorder level', {
  ok: [200, 'Reorder list', z.object({ items: z.array(ReorderRow) })],
  errors: [401, 403],
});
