// Inpatient pharmacy (A13): request / response schemas and OpenAPI paths for stores and par levels, order
// verification, the worklist, issues / indents / transfers, the cart fill, ward floor-stock use, returns, the
// pharmacy discharge clearance and the controlled drug registers.
import { z } from 'zod';
import { problemResponses, registry } from '../../lib/openapi.js';

const DateTime = z.string().openapi({ format: 'date-time' });
const IsoDate = z.iso.date().openapi({ description: 'YYYY-MM-DD', example: '2027-01-04' });
const Uuid = z.uuid();
const Person = z.object({ id: Uuid, name: z.string() });
const Reason = z.string().trim().min(3, 'Give a reason (at least 3 characters)').max(500);
const Units = z.number().int().min(1).max(10_000);
const Code = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9][A-Z0-9-]{0,19}$/, 'Letters, digits and - (up to 20)');
const Witness = z
  .object({ username: z.string().trim().min(1).max(60), password: z.string().min(1).max(200) })
  .openapi({ description: 'A second pharmacist (or nurse for ward wastage) signs with their own login' });
const Schedule = z.enum(['NONE', 'H', 'H1', 'X', 'NDPS']);
const ItemBrief = z.object({
  id: Uuid,
  code: z.string(),
  name: z.string(),
  unit: z.string(),
  schedule: Schedule,
  barcode: z.string().nullable(),
});
const StoreBrief = z.object({ id: Uuid, code: z.string(), name: z.string() });
const WardBrief = z.object({ id: Uuid, code: z.string(), name: z.string() });
const PatientBrief = z.object({ id: Uuid, uhid: z.string(), name: z.string() });

export const IdParams = z.object({ id: Uuid });
export const OrderParams = z.object({ orderId: Uuid });
export const AdmissionParams = z.object({ admissionId: Uuid });

// ---- stores and par levels --------------------------------------------------------------------------------------
export const StoreType = z.enum(['MAIN', 'IP', 'WARD', 'OT', 'ICU', 'ER', 'DEPARTMENT']);
export const Store = registry.register(
  'PharmacyStore',
  z.object({
    id: Uuid,
    code: z.string(),
    name: z.string(),
    type: StoreType,
    isMain: z.boolean(),
    ward: WardBrief.nullable(),
    hasControlled: z.boolean(),
    isConsignment: z
      .boolean()
      .openapi({ description: 'OT store holding vendor-owned (consignment) implants' }),
    isActive: z.boolean(),
    createdAt: DateTime,
  }),
);
export const StoreListQuery = z.object({
  type: StoreType.optional(),
  wardId: Uuid.optional(),
  active: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),
});
export const CreateStore = registry.register(
  'CreatePharmacyStoreRequest',
  z.object({
    code: Code,
    name: z.string().trim().min(2).max(100),
    type: z.enum(['IP', 'WARD', 'OT', 'ICU', 'ER']),
    wardId: Uuid.optional().openapi({ description: 'Required for a WARD store (one per ward)' }),
    hasControlled: z.boolean().default(false),
    isConsignment: z.boolean().default(false).openapi({ description: 'OT stores only: vendor-owned stock' }),
  }),
);
export const UpdateStore = registry.register(
  'UpdatePharmacyStoreRequest',
  z
    .object({
      name: z.string().trim().min(2).max(100).optional(),
      hasControlled: z.boolean().optional(),
      isConsignment: z.boolean().optional(),
      isActive: z.boolean().optional(),
    })
    .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to change' }),
);
export const ParLevels = registry.register(
  'PharmacyParLevels',
  z.object({
    storeId: Uuid,
    items: z.array(
      z.object({
        item: ItemBrief,
        parQty: z.number().int(),
        onHand: z.number().int(),
        shortfall: z.number().int().openapi({ description: 'parQty - onHand, never below 0' }),
      }),
    ),
  }),
);
export const SetParLevels = registry.register(
  'SetPharmacyParLevelsRequest',
  z.object({
    items: z
      .array(z.object({ itemId: Uuid, parQty: z.number().int().min(0).max(10_000) }))
      .min(1)
      .max(300)
      .openapi({ description: 'Listed items are set; parQty 0 removes the item from the list' }),
  }),
);

// ---- order verification -----------------------------------------------------------------------------------------
export const ReviewStatus = z.enum(['VERIFIED', 'QUERY']);
export const Review = registry.register(
  'PharmacyOrderReview',
  z.object({
    orderId: Uuid,
    status: ReviewStatus,
    item: ItemBrief.nullable(),
    unitsPerDose: z.number().int(),
    note: z.string(),
    queryText: z.string().nullable(),
    answerText: z.string().nullable(),
    answeredBy: Person.nullable(),
    answeredAt: DateTime.nullable(),
    reviewedBy: Person,
    reviewedAt: DateTime,
  }),
);
export const VerifyOrder = registry.register(
  'VerifyPharmacyOrderRequest',
  z.object({
    itemId: Uuid.optional().openapi({
      description: 'The stock item to dispense; required when the order names only a generic',
    }),
    unitsPerDose: z.number().int().min(1).max(100).optional().openapi({
      description: 'Stock units per dose; left out: the dose for tablets / capsules / vials …, else 1',
    }),
    note: z.string().trim().max(500).default(''),
  }),
);
export const QueryOrder = registry.register(
  'QueryPharmacyOrderRequest',
  z.object({ text: z.string().trim().min(3).max(1000) }),
);

const OrderInfo = z.object({
  id: Uuid,
  orderNo: z.string(),
  title: z.string(),
  drugName: z.string(),
  genericName: z.string(),
  dose: z.number(),
  doseUnit: z.string(),
  route: z.string(),
  frequency: z.string(),
  prn: z.boolean(),
  highRisk: z.boolean(),
  priority: z.enum(['ROUTINE', 'URGENT', 'STAT']),
  status: z.enum(['ACTIVE', 'COMPLETED', 'CANCELLED', 'DISCONTINUED']),
  durationDays: z.number().int().nullable(),
  instructions: z.string(),
  warnings: z.array(z.object({ type: z.string(), message: z.string() })),
  orderedBy: Person,
  orderedAt: DateTime,
});
export const PharmacyOrder = registry.register(
  'PharmacyIpOrder',
  z.object({
    order: OrderInfo,
    admission: z.object({
      id: Uuid,
      ipNo: z.string(),
      ward: WardBrief.nullable(),
      bedCode: z.string().nullable(),
    }),
    patient: PatientBrief,
    item: ItemBrief.nullable().openapi({ description: 'The reviewed item, else the item the doctor chose' }),
    review: Review.nullable(),
    issuedUnits: z.number().int().openapi({ description: 'Units already sent on issues (not cancelled)' }),
    waitingMinutes: z.number().int(),
    escalate: z.boolean().openapi({ description: 'STAT waiting past pharmacy.statTargetMinutes.escalate' }),
    overTarget: z.boolean(),
    afterCutoff: z.boolean().openapi({ description: 'Written after the last cart fill cut-off' }),
  }),
);

// ---- issues, indents, transfers ---------------------------------------------------------------------------------
export const IndentType = z.enum(['PATIENT', 'CART_FILL', 'FLOOR_STOCK', 'CRASH_CART', 'TRANSFER']);
export const IndentStatus = z.enum([
  'RAISED',
  'PICKED',
  'CHECKED',
  'DISPATCHED',
  'RECEIVED',
  'PARTIAL',
  'CANCELLED',
]);
export const Priority = z.enum(['STAT', 'URGENT', 'ROUTINE']);
const Pick = z.object({
  id: Uuid,
  batchId: Uuid,
  batchNo: z.string(),
  expiry: IsoDate,
  qty: z.number().int(),
  receivedQty: z.number().int().nullable(),
  resolution: z.enum(['RESTOCKED', 'LOST']).nullable(),
  resolveReason: z.string().nullable(),
  returnedQty: z.number().int(),
});
export const Indent = registry.register(
  'PharmacyIndent',
  z.object({
    id: Uuid,
    indentNo: z
      .string()
      .openapi({ description: 'Printed / barcoded on the bag; the ward scans it to receive' }),
    type: IndentType,
    status: IndentStatus,
    priority: Priority,
    fromStore: StoreBrief,
    toStore: StoreBrief.nullable(),
    ward: WardBrief.nullable(),
    admission: z.object({ id: Uuid, ipNo: z.string() }).nullable(),
    patient: PatientBrief.nullable(),
    cartFillDate: IsoDate.nullable(),
    note: z.string(),
    raisedBy: Person,
    raisedAt: DateTime,
    pickedBy: Person.nullable(),
    pickedAt: DateTime.nullable(),
    checkedBy: Person.nullable(),
    checkedAt: DateTime.nullable(),
    dispatchedBy: Person.nullable(),
    dispatchedAt: DateTime.nullable(),
    witness: Person.nullable(),
    receivedBy: Person.nullable(),
    receivedAt: DateTime.nullable(),
    cancelReason: z.string().nullable(),
    discrepancy: z.boolean().openapi({ description: 'Some units did not arrive and are not resolved yet' }),
    lines: z.array(
      z.object({
        id: Uuid,
        item: ItemBrief,
        orderId: Uuid.nullable(),
        qty: z.number().int(),
        picks: z.array(Pick),
      }),
    ),
  }),
);
export const IndentList = registry.register(
  'PharmacyIndentList',
  z.object({ items: z.array(Indent), total: z.number().int() }),
);
export const IndentListQuery = z.object({
  type: IndentType.optional(),
  status: IndentStatus.optional(),
  open: z
    .enum(['true', 'false'])
    .optional()
    .openapi({ description: 'true: not received / cancelled yet (or with an open discrepancy)' }),
  wardId: Uuid.optional(),
  admissionId: Uuid.optional(),
  storeId: Uuid.optional().openapi({ description: 'Sent from or to this store' }),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
});
export const CreateIssue = registry.register(
  'CreatePharmacyIssueRequest',
  z.object({
    admissionId: Uuid,
    fromStoreId: Uuid.optional().openapi({ description: 'Left out: the main store' }),
    priority: Priority.optional().openapi({
      description: 'Left out: STAT when any order is STAT, else ROUTINE',
    }),
    note: z.string().trim().max(500).default(''),
    lines: z
      .array(
        z.object({
          orderId: Uuid,
          qty: Units,
          batchId: Uuid.optional().openapi({ description: 'Left out: FEFO picks (may split over batches)' }),
        }),
      )
      .min(1)
      .max(50),
  }),
);
const StoreLines = z
  .array(z.object({ itemId: Uuid, qty: Units }))
  .min(1)
  .max(100);
export const CreateIndent = registry.register(
  'CreatePharmacyIndentRequest',
  z.object({
    type: z.enum(['FLOOR_STOCK', 'CRASH_CART']),
    toStoreId: Uuid.openapi({ description: "The ward's floor-stock store" }),
    fromStoreId: Uuid.optional().openapi({ description: 'Left out: the main store' }),
    priority: Priority.default('ROUTINE'),
    note: z.string().trim().max(500).default(''),
    lines: StoreLines,
  }),
);
export const IndentFromPar = registry.register(
  'PharmacyIndentFromParRequest',
  z.object({
    toStoreId: Uuid,
    fromStoreId: Uuid.optional(),
    note: z.string().trim().max(500).default(''),
  }),
);
export const CreateTransfer = registry.register(
  'CreatePharmacyTransferRequest',
  z.object({
    fromStoreId: Uuid,
    toStoreId: Uuid,
    note: z.string().trim().max(500).default(''),
    lines: StoreLines,
  }),
);
export const PickIndent = registry.register(
  'PickPharmacyIndentRequest',
  z.object({
    lines: z
      .array(
        z.object({
          lineId: Uuid,
          picks: z
            .array(z.object({ batchId: Uuid, qty: Units }))
            .min(1)
            .max(10),
        }),
      )
      .max(100)
      .optional()
      .openapi({ description: 'Left out (or a line left out): FEFO picks the batches' }),
  }),
);
export const DispatchIndent = registry.register(
  'DispatchPharmacyIndentRequest',
  z.object({
    witness: Witness.optional().openapi({ description: 'Required when a line is Schedule X / NDPS' }),
  }),
);
export const ReceiveIndent = registry.register(
  'ReceivePharmacyIndentRequest',
  z.object({
    scannedCode: z
      .string()
      .trim()
      .toUpperCase()
      .min(1)
      .max(40)
      .openapi({ description: 'The bag label scanned (the indent no.); must match (422 BAG_MISMATCH)' }),
    picks: z
      .array(z.object({ pickId: Uuid, receivedQty: z.number().int().min(0).max(10_000) }))
      .max(200)
      .optional()
      .openapi({ description: 'Only the picks that did not arrive in full; left out: everything arrived' }),
    note: z.string().trim().max(500).optional(),
  }),
);
export const ResolvePick = registry.register(
  'ResolvePharmacyPickRequest',
  z.object({ pickId: Uuid, resolution: z.enum(['RESTOCKED', 'LOST']), reason: Reason }),
);
export const CancelIndent = registry.register('CancelPharmacyIndentRequest', z.object({ reason: Reason }));

// ---- worklist ---------------------------------------------------------------------------------------------------
export const WorklistQuery = z.object({
  wardId: Uuid.optional(),
  lane: z.enum(['stat', 'new', 'cartFill', 'floorStock', 'issues']).optional(),
});
export const Worklist = registry.register(
  'PharmacyWorklist',
  z.object({
    now: DateTime,
    cutoffAt: DateTime.openapi({ description: 'The last cart fill cut-off' }),
    nextCutoffAt: DateTime,
    stat: z
      .array(PharmacyOrder)
      .openapi({ description: 'STAT orders not issued yet, longest waiting first' }),
    new: z
      .array(PharmacyOrder)
      .openapi({ description: 'Other running orders never issued yet, oldest first' }),
    cartFill: z.array(Indent),
    floorStock: z.array(Indent).openapi({ description: 'Floor stock, crash cart and transfers in progress' }),
    issues: z
      .array(Indent)
      .openapi({ description: 'Patient issues in progress (picked → checked → dispatched)' }),
  }),
);
export const AdmissionOrders = registry.register(
  'PharmacyAdmissionOrders',
  z.object({ items: z.array(PharmacyOrder) }),
);

// ---- cart fill ---------------------------------------------------------------------------------------------------
export const RunCartFill = registry.register(
  'RunPharmacyCartFillRequest',
  z.object({
    date: IsoDate.optional().openapi({
      description: 'The day whose cut-off starts the 24 hours; left out: today',
    }),
    wardId: Uuid.optional(),
    fromStoreId: Uuid.optional(),
  }),
);
export const CartFillResult = registry.register(
  'PharmacyCartFillResult',
  z.object({
    date: IsoDate,
    from: DateTime,
    to: DateTime,
    created: z.array(Indent),
    already: z.number().int().openapi({ description: 'Admissions that already had this day’s cart fill' }),
    skipped: z.array(
      z.object({
        orderId: Uuid,
        orderNo: z.string(),
        admissionId: Uuid,
        reason: z.enum(['NOT_VERIFIED', 'NO_ITEM', 'ENOUGH_ON_WARD', 'NO_DOSES', 'NO_STOCK']),
      }),
    ),
  }),
);

// ---- ward floor-stock use ---------------------------------------------------------------------------------------
export const WardUse = registry.register(
  'RecordPharmacyWardUseRequest',
  z.object({
    storeId: Uuid,
    itemId: Uuid,
    qty: Units,
    admissionId: Uuid.optional().openapi({ description: 'Given to this patient: charged to them' }),
    note: z.string().trim().max(500).optional(),
  }),
);
export const WardUseResult = registry.register(
  'PharmacyWardUseResult',
  z.object({
    id: Uuid,
    storeId: Uuid,
    item: ItemBrief,
    picks: z.array(z.object({ batchId: Uuid, batchNo: z.string(), qty: z.number().int() })),
    charged: z.boolean(),
  }),
);

// ---- returns ------------------------------------------------------------------------------------------------------
export const ReturnKind = z.enum(['WARD', 'DISCHARGE']);
export const ReturnStatus = z.enum(['REQUESTED', 'ACCEPTED', 'REJECTED']);
export const Condition = z.enum(['RESALEABLE', 'QUARANTINE', 'DAMAGED']);
export const IpReturn = registry.register(
  'PharmacyIpReturn',
  z.object({
    id: Uuid,
    returnNo: z.string(),
    kind: ReturnKind,
    status: ReturnStatus,
    admission: z.object({ id: Uuid, ipNo: z.string() }),
    patient: PatientBrief,
    reason: z.string(),
    requestedBy: Person,
    requestedAt: DateTime,
    decidedBy: Person.nullable(),
    decidedAt: DateTime.nullable(),
    rejectReason: z.string().nullable(),
    credit: z.number().int().openapi({ description: 'Paise before GST given back on the patient’s charges' }),
    lines: z.array(
      z.object({
        id: Uuid,
        pickId: Uuid,
        item: ItemBrief,
        batchId: Uuid,
        batchNo: z.string(),
        qty: z.number().int(),
        acceptedQty: z.number().int().nullable(),
        condition: Condition.nullable(),
      }),
    ),
  }),
);
export const ReturnList = registry.register('PharmacyIpReturnList', z.object({ items: z.array(IpReturn) }));
export const ReturnListQuery = z.object({
  status: ReturnStatus.optional(),
  kind: ReturnKind.optional(),
  admissionId: Uuid.optional(),
});
export const CreateReturn = registry.register(
  'CreatePharmacyIpReturnRequest',
  z.object({
    admissionId: Uuid,
    kind: ReturnKind,
    reason: z.string().trim().min(3).max(500),
    lines: z
      .array(z.object({ pickId: Uuid, qty: Units }))
      .min(1)
      .max(100),
  }),
);
export const AcceptReturn = registry.register(
  'AcceptPharmacyIpReturnRequest',
  z.object({
    lines: z
      .array(
        z.object({ lineId: Uuid, acceptedQty: z.number().int().min(0).max(10_000), condition: Condition }),
      )
      .min(1)
      .max(100)
      .openapi({ description: 'Every line of the return, once' }),
    witness: Witness.optional().openapi({ description: 'Required when a line is Schedule X / NDPS' }),
  }),
);
export const RejectReturn = registry.register('RejectPharmacyIpReturnRequest', z.object({ reason: Reason }));
export const PharmacyClear = registry.register(
  'PharmacyClearanceRequest',
  z.object({ note: z.string().trim().max(500).optional() }),
);
export const Clearance = registry.register(
  'PharmacyClearance',
  z.object({
    admissionId: Uuid,
    cleared: z.boolean().openapi({ description: 'false: it was already done' }),
  }),
);
export const IssuedForAdmission = registry.register(
  'PharmacyIssuedForAdmission',
  z.object({
    items: z.array(
      z.object({
        pickId: Uuid,
        indentNo: z.string(),
        item: ItemBrief,
        batchId: Uuid,
        batchNo: z.string(),
        expiry: IsoDate,
        received: z.number().int(),
        returned: z.number().int(),
        pendingReturn: z.number().int().openapi({ description: 'On returns still waiting for the pharmacy' }),
        returnable: z.number().int(),
        receivedAt: DateTime,
      }),
    ),
  }),
);

// ---- controlled drugs -------------------------------------------------------------------------------------------
export const RegisterParams = z.object({ type: z.enum(['H1', 'X', 'NDPS']) });
export const RegisterQuery = z.object({
  storeId: Uuid.optional(),
  itemId: Uuid.optional(),
  from: IsoDate,
  to: IsoDate,
});
export const Register = registry.register(
  'PharmacyControlledRegister',
  z.object({
    type: z.enum(['H1', 'X', 'NDPS']),
    from: IsoDate,
    to: IsoDate,
    entries: z.array(
      z.object({
        id: Uuid,
        at: DateTime,
        store: StoreBrief,
        item: ItemBrief,
        batchNo: z.string(),
        movement: z
          .string()
          .openapi({ description: 'Ledger type: PURCHASE, SALE, ISSUE, RETURN, WASTAGE …' }),
        qtyIn: z.number().int(),
        qtyOut: z.number().int(),
        balance: z
          .number()
          .int()
          .openapi({ description: "The store's stock of the drug (all batches) after this entry" }),
        refType: z.string(),
        refId: z.string(),
        patientName: z.string().nullable(),
        ward: z.string().nullable(),
        prescriberName: z.string().nullable(),
        prescriberRegNo: z.string().nullable(),
        signBy: Person,
        witness: Person.nullable(),
        remarks: z.string().nullable(),
      }),
    ),
  }),
);
export const Wastage = registry.register(
  'RecordPharmacyWastageRequest',
  z.object({
    storeId: Uuid,
    batchId: Uuid,
    qty: Units,
    reason: Reason,
    witness: Witness,
  }),
);
export const WastageResult = registry.register(
  'PharmacyWastageResult',
  z.object({ id: Uuid, storeId: Uuid, batchId: Uuid, qty: z.number().int(), balanceAfter: z.number().int() }),
);

// ---- OpenAPI paths ----------------------------------------------------------------------------------------------
const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });
const body = (schema: z.ZodType) => ({ body: json(schema) });
const auth = [{ bearerAuth: [] }];
const tags = ['pharmacy-inpatient'];
function path(
  method: 'get' | 'post' | 'put' | 'patch',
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
const ord = { params: OrderParams };
const adm = { params: AdmissionParams };
const idem = {
  headers: z.object({ 'Idempotency-Key': z.string().min(8).max(255) }),
};

path('get', '/pharmacy/stores', 'listPharmacyStores', 'Stores (pharmacy.ip.view)', {
  request: { query: StoreListQuery },
  ok: [200, 'Stores', z.object({ items: z.array(Store) })],
  errors: [401, 403],
});
path(
  'post',
  '/pharmacy/stores',
  'createPharmacyStore',
  'Add a ward floor-stock or satellite store (pharmacy.store.manage)',
  {
    description: '409 CODE_EXISTS, 409 WARD_STORE_EXISTS (one active store per ward), 422 WARD_NOT_FOUND.',
    request: body(CreateStore),
    ok: [201, 'Created', Store],
    errors: [401, 403, 409, 422],
  },
);
path(
  'patch',
  '/pharmacy/stores/{id}',
  'updatePharmacyStore',
  'Rename, flag controlled or deactivate a store (pharmacy.store.manage)',
  {
    description: '409 MAIN_STORE: the main store cannot be deactivated.',
    request: { ...id, ...body(UpdateStore) },
    ok: [200, 'Updated', Store],
    errors: [401, 403, 404, 409],
  },
);
path(
  'get',
  '/pharmacy/stores/{id}/par-levels',
  'pharmacyParLevels',
  'Par levels with stock on hand and shortfall (pharmacy.ip.view)',
  {
    request: id,
    ok: [200, 'Par levels', ParLevels],
    errors: [401, 403, 404],
  },
);
path(
  'put',
  '/pharmacy/stores/{id}/par-levels',
  'setPharmacyParLevels',
  'Set par levels (pharmacy.indent.create)',
  {
    request: { ...id, ...body(SetParLevels) },
    ok: [200, 'Par levels', ParLevels],
    errors: [401, 403, 404, 422],
  },
);

path('get', '/pharmacy/ip/worklist', 'pharmacyIpWorklist', 'Inpatient pharmacy lanes (pharmacy.ip.view)', {
  description:
    'STAT and new orders not issued yet (oldest first) with their review, plus cart fill, floor stock and patient issues in progress.',
  request: { query: WorklistQuery },
  ok: [200, 'Worklist', Worklist],
  errors: [401, 403],
});
path(
  'get',
  '/pharmacy/ip/admissions/{admissionId}/orders',
  'pharmacyAdmissionOrders',
  "A patient's medication orders with the pharmacy review (pharmacy.ip.view or emr.view)",
  {
    request: adm,
    ok: [200, 'Orders', AdmissionOrders],
    errors: [401, 403, 404],
  },
);
path(
  'post',
  '/pharmacy/ip/orders/{orderId}/verify',
  'verifyPharmacyOrder',
  'Verify a medication order (pharmacy.ip.verify)',
  {
    description:
      '422 ITEM_REQUIRED when the order names only a generic and no itemId is given; 409 ORDER_NOT_ACTIVE.',
    request: { ...ord, ...body(VerifyOrder) },
    ok: [200, 'Verified', Review],
    errors: [401, 403, 404, 409, 422],
  },
);
path(
  'post',
  '/pharmacy/ip/orders/{orderId}/query',
  'queryPharmacyOrder',
  'Ask the doctor about an order (pharmacy.ip.verify)',
  {
    description: 'The order cannot be issued until it is verified again.',
    request: { ...ord, ...body(QueryOrder) },
    ok: [200, 'Query raised', Review],
    errors: [401, 403, 404, 409],
  },
);
path(
  'post',
  '/pharmacy/ip/orders/{orderId}/answer',
  'answerPharmacyOrderQuery',
  "Answer the pharmacist's query (emr.write)",
  {
    description: '409 NO_OPEN_QUERY. The pharmacist then verifies (or the doctor changes the order).',
    request: { ...ord, ...body(QueryOrder) },
    ok: [200, 'Answered', Review],
    errors: [401, 403, 404, 409],
  },
);

path('get', '/pharmacy/indents', 'listPharmacyIndents', 'Issues, indents and transfers (pharmacy.ip.view)', {
  request: { query: IndentListQuery },
  ok: [200, 'Indents', IndentList],
  errors: [401, 403],
});
path(
  'get',
  '/pharmacy/indents/{id}',
  'getPharmacyIndent',
  'One issue / indent / transfer (pharmacy.ip.view)',
  {
    request: id,
    ok: [200, 'Indent', Indent],
    errors: [401, 403, 404],
  },
);
path(
  'post',
  '/pharmacy/ip/issues',
  'createPharmacyIssue',
  'Issue verified orders to a patient (pharmacy.ip.dispense, Idempotency-Key)',
  {
    description:
      'Picks batches FEFO (status PICKED). 409 RX_NOT_VERIFIED, 409 ORDER_NOT_ACTIVE, 409 INSUFFICIENT_STOCK, 422 EXPIRY_BEFORE_COURSE_END, 422 BATCH_MISMATCH, 409 ADMISSION_NOT_ACTIVE.',
    request: { ...idem, ...body(CreateIssue) },
    ok: [201, 'Issue', Indent],
    errors: [401, 403, 404, 409, 422],
  },
);
path(
  'post',
  '/pharmacy/indents',
  'createPharmacyIndent',
  'Raise a ward indent (pharmacy.indent.create, Idempotency-Key)',
  {
    request: { ...idem, ...body(CreateIndent) },
    ok: [201, 'Indent', Indent],
    errors: [401, 403, 404, 409, 422],
  },
);
path(
  'post',
  '/pharmacy/indents/from-par',
  'createPharmacyIndentFromPar',
  "Indent the shortfall up to the ward's par levels (pharmacy.indent.create, Idempotency-Key)",
  {
    description: '409 NOTHING_TO_INDENT when every item is at its par level.',
    request: { ...idem, ...body(IndentFromPar) },
    ok: [201, 'Indent', Indent],
    errors: [401, 403, 404, 409],
  },
);
path(
  'post',
  '/pharmacy/transfers',
  'createPharmacyTransfer',
  'Move stock between stores (stock.transfer, Idempotency-Key)',
  {
    request: { ...idem, ...body(CreateTransfer) },
    ok: [201, 'Transfer', Indent],
    errors: [401, 403, 404, 409, 422],
  },
);
path('post', '/pharmacy/indents/{id}/pick', 'pickPharmacyIndent', 'Pick the batches (pharmacy.ip.dispense)', {
  description:
    'RAISED → PICKED. Chosen batches must be the item’s and in date (422 BATCH_MISMATCH / EXPIRY_BEFORE_COURSE_END).',
  request: { ...id, ...body(PickIndent) },
  ok: [200, 'Picked', Indent],
  errors: [401, 403, 404, 409, 422],
});
path(
  'post',
  '/pharmacy/indents/{id}/check',
  'checkPharmacyIndent',
  'Pharmacist check (pharmacy.ip.dispense)',
  {
    description:
      'PICKED → CHECKED. A high-alert drug must be checked by someone other than the picker (403 SAME_PERSON).',
    request: id,
    ok: [200, 'Checked', Indent],
    errors: [401, 403, 404, 409],
  },
);
path(
  'post',
  '/pharmacy/indents/{id}/dispatch',
  'dispatchPharmacyIndent',
  'Send it to the ward / store (pharmacy.ip.dispense)',
  {
    description:
      'CHECKED → DISPATCHED: the stock leaves the sending store (ISSUE for a patient, TRANSFER_OUT for a store). Schedule X / NDPS needs a witness (422 WITNESS_REQUIRED / WITNESS_INVALID); 409 INSUFFICIENT_STOCK.',
    request: { ...id, ...body(DispatchIndent) },
    ok: [200, 'Dispatched', Indent],
    errors: [401, 403, 404, 409, 422],
  },
);
path(
  'post',
  '/pharmacy/indents/{id}/receive',
  'receivePharmacyIndent',
  'Ward / store receives by scanning the bag (pharmacy.indent.receive)',
  {
    description:
      'DISPATCHED → RECEIVED (or PARTIAL when something is missing). A patient issue is charged for what arrived; a store delivery is posted into the receiving store (TRANSFER_IN).',
    request: { ...id, ...body(ReceiveIndent) },
    ok: [200, 'Received', Indent],
    errors: [401, 403, 404, 409, 422],
  },
);
path(
  'post',
  '/pharmacy/indents/{id}/resolve',
  'resolvePharmacyIndentPick',
  'Resolve units that did not arrive (pharmacy.ip.dispense)',
  {
    description:
      'RESTOCKED puts them back into the sending store; LOST records them with the reason. PARTIAL → RECEIVED when nothing is left open.',
    request: { ...id, ...body(ResolvePick) },
    ok: [200, 'Resolved', Indent],
    errors: [401, 403, 404, 409],
  },
);
path(
  'post',
  '/pharmacy/indents/{id}/cancel',
  'cancelPharmacyIndent',
  'Cancel before dispatch (pharmacy.ip.dispense or the person who raised it)',
  {
    request: { ...id, ...body(CancelIndent) },
    ok: [200, 'Cancelled', Indent],
    errors: [401, 403, 404, 409],
  },
);
path(
  'post',
  '/pharmacy/cart-fill/run',
  'runPharmacyCartFill',
  'Make the daily 24-hour cart fill (pharmacy.ip.dispense)',
  {
    description:
      'One CART_FILL issue per admission per day (a repeat run adds nothing), picked FEFO. Unverified orders are listed as skipped.',
    request: body(RunCartFill),
    ok: [200, 'Cart fill', CartFillResult],
    errors: [401, 403, 422],
  },
);
path(
  'post',
  '/pharmacy/ward-stock/use',
  'recordPharmacyWardUse',
  'A medicine given from ward floor stock (pharmacy.ward.use, Idempotency-Key)',
  {
    description:
      'Taken FEFO out of the ward store (WARD_USE); charged to the patient when admissionId is given. 409 INSUFFICIENT_STOCK.',
    request: { ...idem, ...body(WardUse) },
    ok: [201, 'Recorded', WardUseResult],
    errors: [401, 403, 404, 409, 422],
  },
);
path(
  'get',
  '/pharmacy/ip/admissions/{admissionId}/issued',
  'pharmacyIssuedForAdmission',
  "What reached the patient's ward and can still be returned (pharmacy.ip.view)",
  {
    request: adm,
    ok: [200, 'Issued', IssuedForAdmission],
    errors: [401, 403, 404],
  },
);
path(
  'get',
  '/pharmacy/ip/returns',
  'listPharmacyIpReturns',
  'Ward and discharge returns (pharmacy.ip.view)',
  {
    request: { query: ReturnListQuery },
    ok: [200, 'Returns', ReturnList],
    errors: [401, 403],
  },
);
path(
  'post',
  '/pharmacy/ip/returns',
  'createPharmacyIpReturn',
  'Send unused medicines back (pharmacy.return.request, Idempotency-Key)',
  {
    description: '422 RETURN_EXCEEDS_ISSUED.',
    request: { ...idem, ...body(CreateReturn) },
    ok: [201, 'Requested', IpReturn],
    errors: [401, 403, 404, 409, 422],
  },
);
path(
  'post',
  '/pharmacy/ip/returns/{id}/accept',
  'acceptPharmacyIpReturn',
  'Accept a return (pharmacy.return)',
  {
    description:
      'Resaleable units go back into the sending store; every accepted unit is credited once on the patient’s charges (409 CHARGE_BILLED when already billed). The last discharge return clears the pharmacy checklist item.',
    request: { ...id, ...body(AcceptReturn) },
    ok: [200, 'Accepted', IpReturn],
    errors: [401, 403, 404, 409, 422],
  },
);
path(
  'post',
  '/pharmacy/ip/returns/{id}/reject',
  'rejectPharmacyIpReturn',
  'Reject a return (pharmacy.return)',
  {
    request: { ...id, ...body(RejectReturn) },
    ok: [200, 'Rejected', IpReturn],
    errors: [401, 403, 404, 409],
  },
);
path(
  'post',
  '/pharmacy/ip/admissions/{admissionId}/clear',
  'pharmacyDischargeClear',
  'Pharmacy discharge clearance (pharmacy.return)',
  {
    description:
      '409 INVALID_STATE before discharge advice; 409 RETURNS_PENDING while a return waits; 409 DELIVERIES_PENDING while an issue is not received or resolved.',
    request: { ...adm, ...body(PharmacyClear) },
    ok: [200, 'Cleared', Clearance],
    errors: [401, 403, 404, 409],
  },
);
path(
  'get',
  '/pharmacy/registers/{type}',
  'pharmacyControlledRegister',
  'Controlled drug register from the stock ledger (pharmacy.register.view)',
  {
    description:
      'Every movement of H1 / X / NDPS drugs with the running balance per store and drug (it always equals the stock).',
    request: { params: RegisterParams, query: RegisterQuery },
    ok: [200, 'Register', Register],
    errors: [401, 403, 422],
  },
);
path(
  'post',
  '/pharmacy/controlled/wastage',
  'recordPharmacyWastage',
  'Broken / spoilt controlled drug, with a witness (pharmacy.ip.dispense)',
  {
    description: '422 NOT_CONTROLLED for a drug that is not Schedule X / NDPS; 409 INSUFFICIENT_STOCK.',
    request: body(Wastage),
    ok: [201, 'Recorded', WastageResult],
    errors: [401, 403, 404, 409, 422],
  },
);
