// Materials (A22, spec M11): request / response schemas and OpenAPI paths for the item master, vendors (KYC), rate
// contracts, department stores, purchase requisitions, RFQs and quotes, purchase orders, GRNs with QC, vendor
// invoices (3-way match), indents / issues / consumption and the reorder and MSME ageing reports.
import { z } from 'zod';
import { problemResponses, registry } from '../../lib/openapi.js';

const DateTime = z.string().openapi({ format: 'date-time' });
const InDateTime = z.iso.datetime({ offset: true }).pipe(z.coerce.date()).openapi({ format: 'date-time' });
const IsoDate = z.iso.date().openapi({ description: 'YYYY-MM-DD', example: '2026-12-25' });
const Uuid = z.uuid();
const Paise = z.number().int().min(0).max(1_000_000_000_000).openapi({ description: 'Paise' });
const Qty = z.number().int().min(1).max(10_000_000);
const Bp = z.number().int().min(0).max(10_000).openapi({ description: 'Basis points (1200 = 12%)' });
const Reason = z.string().trim().min(3, 'At least 3 characters').max(500);
const Text = (max: number) => z.string().trim().min(1).max(max);
const Name = z.string().trim().min(2, 'At least 2 characters').max(200);
const Code = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9][A-Z0-9_-]{1,29}$/, '2-30 characters: letters, digits, dash or underscore');
const Gstin = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z0-9]Z[A-Z0-9]$/, 'A 15-character GSTIN');
const Pan = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{5}\d{4}[A-Z]$/, 'A 10-character PAN');
const Mobile = z
  .string()
  .trim()
  .regex(/^[6-9]\d{9}$/, '10-digit mobile number');
const Person = z.object({ id: Uuid, name: z.string() }).nullable();
const Ref = z.object({ id: Uuid, name: z.string() });
export const IdParams = z.object({ id: Uuid });
export const QuoteParams = z.object({ id: Uuid, quoteId: Uuid });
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

export const Category = z.enum([
  'SURGICAL',
  'IMPLANT',
  'REAGENT',
  'LINEN',
  'HOUSEKEEPING',
  'STATIONERY',
  'ENGINEERING',
  'EQUIPMENT',
]);
const AnyCategory = z.enum(['DRUG', ...Category.options]);
export const Tracking = z.enum(['NONE', 'BATCH', 'BATCH_EXPIRY', 'SERIAL']).openapi({
  description: 'What a GRN must record: NONE (count only), BATCH, BATCH_EXPIRY, SERIAL (one serial per unit)',
});
const Ved = z.enum(['V', 'E', 'D']);
const Abc = z.enum(['A', 'B', 'C']);
const Fsn = z.enum(['F', 'S', 'N']);
export const VendorStatus = z.enum(['PENDING_KYC', 'ACTIVE', 'BLOCKED']);
export const GstStatus = z.enum(['UNVERIFIED', 'ACTIVE', 'SUSPENDED', 'CANCELLED']);
const MsmeType = z.enum(['MICRO', 'SMALL', 'MEDIUM']);
export const Urgency = z.enum(['ROUTINE', 'URGENT']);
export const PrStatus = z.enum(['SUBMITTED', 'APPROVED', 'REJECTED', 'CLOSED', 'CANCELLED']);
export const PrSource = z.enum(['MANUAL', 'AUTO_REORDER', 'PHARMACY', 'CAPITAL']);
export const Route = z.enum(['CONTRACT', 'SINGLE_QUOTE', 'RFQ', 'TENDER']);
export const RfqStatus = z.enum(['OPEN', 'OPENED', 'AWARDED', 'CANCELLED']);
export const Technical = z.enum(['PENDING', 'PASS', 'FAIL']);
export const PoType = z.enum(['STANDARD', 'CONTRACT', 'EMERGENCY', 'CAPITAL']);
export const PoStatus = z.enum([
  'DRAFT',
  'APPROVED',
  'SENT',
  'ACKNOWLEDGED',
  'PARTIAL',
  'RECEIVED',
  'CLOSED',
  'SHORT_CLOSED',
  'CANCELLED',
]);
export const RejectReason = z.enum(['SHELF_LIFE', 'DAMAGE', 'SPEC', 'TEMP', 'EXCESS']);
export const InvoiceStatus = z.enum(['MATCHED', 'EXCEPTION', 'APPROVED', 'PAID', 'CANCELLED']);
export const MatchResult = z.enum(['MATCHED', 'QTY_DIFF', 'RATE_DIFF', 'TAX_DIFF', 'NO_GRN']);
export const IndentStatus = z.enum([
  'RAISED',
  'APPROVED',
  'REJECTED',
  'PARTIAL',
  'ISSUED',
  'RECEIVED',
  'CANCELLED',
]);
export const IssueStatus = z.enum(['IN_TRANSIT', 'RECEIVED']);

// ---- items ----------------------------------------------------------------------------------------------------------
export const MaterialItem = registry.register(
  'MaterialItem',
  z.object({
    id: Uuid,
    code: z.string(),
    name: z.string(),
    category: AnyCategory,
    spec: z.string().nullable(),
    manufacturer: z.string().nullable(),
    hsn: z.string().nullable(),
    gstRateBp: z.number().int(),
    unit: z.string(),
    purchaseUnit: z.string().nullable(),
    packSize: z.number().int(),
    tracking: Tracking,
    ved: Ved.nullable(),
    abc: Abc.nullable(),
    fsn: Fsn.nullable(),
    isConsignment: z.boolean(),
    isCapital: z.boolean(),
    isBillable: z.boolean(),
    priceCap: z
      .number()
      .int()
      .nullable()
      .openapi({ description: 'NPPA ceiling per unit, before GST (paise)' }),
    minShelfLifePct: z.number().int().nullable(),
    reorderLevel: z.number().int(),
    maxLevel: z.number().int(),
    safetyStock: z.number().int(),
    leadDays: z.number().int(),
    barcode: z.string().nullable(),
    isActive: z.boolean(),
    createdAt: DateTime,
    updatedAt: DateTime,
  }),
);
const ItemFields = {
  name: Name,
  spec: z.string().trim().max(200).nullable(),
  manufacturer: z.string().trim().max(120).nullable(),
  hsn: z
    .string()
    .trim()
    .regex(/^\d{4,8}$/, '4-8 digits')
    .nullable(),
  gstRateBp: Bp,
  unit: z.string().trim().min(1).max(20),
  purchaseUnit: z.string().trim().min(1).max(20).nullable(),
  packSize: z.number().int().min(1).max(10_000),
  tracking: Tracking,
  ved: Ved,
  abc: Abc,
  fsn: Fsn,
  isConsignment: z.boolean(),
  isCapital: z.boolean(),
  isBillable: z.boolean(),
  priceCap: Paise.nullable(),
  minShelfLifePct: z.number().int().min(1).max(100).nullable(),
  reorderLevel: z.number().int().min(0).max(10_000_000),
  maxLevel: z.number().int().min(0).max(10_000_000),
  safetyStock: z.number().int().min(0).max(10_000_000),
  leadDays: z.number().int().min(0).max(365),
  barcode: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9-]{4,40}$/, '4-40 letters or digits')
    .nullable(),
};
export const CreateMaterialItem = registry.register(
  'CreateMaterialItemRequest',
  z.object({
    code: Code.optional().openapi({ description: 'Left out: ITM-<category>-<next no.>' }),
    name: Name,
    category: Category,
    spec: ItemFields.spec.optional(),
    manufacturer: ItemFields.manufacturer.optional(),
    hsn: ItemFields.hsn.optional(),
    gstRateBp: Bp.default(1200),
    unit: ItemFields.unit.default('piece'),
    purchaseUnit: ItemFields.purchaseUnit.optional(),
    packSize: ItemFields.packSize.default(1),
    tracking: Tracking.default('BATCH_EXPIRY'),
    ved: Ved.optional(),
    abc: Abc.optional(),
    fsn: Fsn.optional(),
    isConsignment: z.boolean().default(false),
    isCapital: z.boolean().default(false),
    isBillable: z.boolean().default(false),
    priceCap: ItemFields.priceCap.optional(),
    minShelfLifePct: ItemFields.minShelfLifePct.optional(),
    reorderLevel: ItemFields.reorderLevel.default(0),
    maxLevel: ItemFields.maxLevel.default(0),
    safetyStock: ItemFields.safetyStock.default(0),
    leadDays: ItemFields.leadDays.default(0),
    barcode: ItemFields.barcode.optional(),
  }),
);
export const UpdateMaterialItem = registry.register(
  'UpdateMaterialItemRequest',
  z.object({ ...ItemFields, isActive: z.boolean() }).partial(),
);
export const ItemListQuery = z.object({
  category: AnyCategory.optional().openapi({ description: 'Left out: every category but DRUG' }),
  search: z.string().trim().max(100).optional(),
  active: z.enum(['true', 'false']).optional(),
  ...Paging,
});

// ---- vendors --------------------------------------------------------------------------------------------------------
const Licence = z.object({ kind: Text(60), number: Text(60), validTo: IsoDate });
const Bank = z.object({
  accountNo: z
    .string()
    .trim()
    .regex(/^\d{6,18}$/, '6-18 digits'),
  ifsc: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{4}0[A-Z0-9]{6}$/, 'An 11-character IFSC'),
  name: Text(120),
});
export const Vendor = registry.register(
  'Vendor',
  z.object({
    id: Uuid,
    code: z.string().nullable(),
    name: z.string(),
    gstin: z.string().nullable(),
    gstStatus: GstStatus,
    gstCheckedAt: DateTime.nullable(),
    pan: z.string().nullable(),
    msmeUdyam: z.string().nullable(),
    msmeType: MsmeType.nullable(),
    msmeAgreementDays: z.number().int().nullable(),
    bank: z.object({
      accountNo: z.string().nullable().openapi({ description: 'Masked: only the last 4 digits' }),
      ifsc: z.string().nullable(),
      name: z.string().nullable(),
      verified: z.boolean(),
      verifiedAt: DateTime.nullable(),
    }),
    licences: z.array(Licence),
    drugLicenceNo: z.string().nullable(),
    paymentTermsDays: z.number().int(),
    contactName: z.string().nullable(),
    phone: z.string().nullable(),
    email: z.string().nullable(),
    address: z.string().nullable(),
    status: VendorStatus,
    blockedReason: z.string().nullable(),
    isActive: z.boolean(),
    createdAt: DateTime,
    compliance: z
      .array(z.string())
      .openapi({ description: 'What stops a PO to this vendor today (empty = none)' }),
  }),
);
const Udyam = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^UDYAM-[A-Z]{2}-\d{2}-\d{7}$/, 'UDYAM-XX-00-0000000');
export const CreateVendor = registry.register(
  'CreateVendorRequest',
  z.object({
    code: Code.optional(),
    name: Name,
    gstin: Gstin.optional(),
    pan: Pan.optional(),
    msmeUdyam: Udyam.optional(),
    msmeType: MsmeType.optional(),
    msmeAgreementDays: z.number().int().min(1).max(365).optional(),
    bank: Bank.optional(),
    licences: z.array(Licence).max(10).default([]),
    drugLicenceNo: Text(60).optional(),
    paymentTermsDays: z.number().int().min(0).max(365).default(30),
    contactName: Text(120).optional(),
    phone: Mobile.optional(),
    email: z.email().optional(),
    address: Text(500).optional(),
  }),
);
export const UpdateVendor = registry.register(
  'UpdateVendorRequest',
  z
    .object({
      name: Name,
      gstin: Gstin.nullable(),
      pan: Pan.nullable(),
      msmeUdyam: Udyam.nullable(),
      msmeType: MsmeType.nullable(),
      msmeAgreementDays: z.number().int().min(1).max(365).nullable(),
      bank: Bank,
      licences: z.array(Licence).max(10),
      drugLicenceNo: Text(60).nullable(),
      paymentTermsDays: z.number().int().min(0).max(365),
      contactName: Text(120).nullable(),
      phone: Mobile.nullable(),
      email: z.email().nullable(),
      address: Text(500).nullable(),
    })
    .partial(),
);
export const VendorListQuery = z.object({
  status: VendorStatus.optional(),
  search: z.string().trim().max(100).optional(),
  ...Paging,
});
export const GstCheck = registry.register(
  'VendorGstCheckRequest',
  z.object({ status: z.enum(['ACTIVE', 'SUSPENDED', 'CANCELLED']) }),
);
export const VendorStatusChange = registry.register(
  'VendorStatusRequest',
  z.object({ status: VendorStatus, reason: Reason.optional() }),
);

// ---- rate contracts -------------------------------------------------------------------------------------------------
const ItemRef = z.object({ id: Uuid, code: z.string(), name: z.string(), unit: z.string() });
export const RateContract = registry.register(
  'RateContract',
  z.object({
    id: Uuid,
    vendor: Ref,
    item: ItemRef,
    rate: z.number().int(),
    validFrom: IsoDate,
    validTo: IsoDate,
    moq: z.number().int(),
    leadDays: z.number().int(),
    terms: z.string().nullable(),
    status: z.enum(['ACTIVE', 'CANCELLED']),
    cancelReason: z.string().nullable(),
    validToday: z.boolean(),
    createdAt: DateTime,
  }),
);
export const CreateContract = registry.register(
  'CreateRateContractRequest',
  z
    .object({
      vendorId: Uuid,
      itemId: Uuid,
      rate: Paise.min(1),
      validFrom: IsoDate,
      validTo: IsoDate,
      moq: z.number().int().min(0).max(10_000_000).default(0),
      leadDays: z.number().int().min(0).max(365).default(0),
      terms: Text(1000).optional(),
    })
    .refine((v) => v.validTo >= v.validFrom, { message: 'Ends before it starts', path: ['validTo'] }),
);
export const ContractListQuery = z.object({
  itemId: Uuid.optional(),
  vendorId: Uuid.optional(),
  validOn: IsoDate.optional().openapi({ description: 'Only contracts valid on this day' }),
});
export const CancelBody = registry.register('MaterialsCancelRequest', z.object({ reason: Reason }));

// ---- stores ---------------------------------------------------------------------------------------------------------
export const MaterialStore = registry.register(
  'MaterialStore',
  z.object({
    id: Uuid,
    code: z.string(),
    name: z.string(),
    type: z.string(),
    isMain: z.boolean(),
    departmentId: z.string().nullable(),
    isActive: z.boolean(),
  }),
);
export const CreateDeptStore = registry.register(
  'CreateDepartmentStoreRequest',
  z.object({ code: Code, name: Name, departmentId: Uuid }),
);

// ---- purchase requisitions ----------------------------------------------------------------------------------------
const Level = z.object({ level: z.number().int(), label: z.string() });
export const Pr = registry.register(
  'PurchaseRequisition',
  z.object({
    id: Uuid,
    prNo: z.string(),
    source: PrSource,
    urgency: Urgency,
    storeId: z.string().nullable(),
    departmentId: z.string().nullable(),
    justification: z.string().nullable(),
    status: PrStatus,
    estValue: z.number().int(),
    required: Level,
    requestedBy: Person,
    decidedBy: Person,
    decidedAt: DateTime.nullable(),
    decisionReason: z.string().nullable(),
    createdAt: DateTime,
    lines: z.array(
      z.object({
        id: Uuid,
        item: ItemRef.extend({ category: AnyCategory }),
        qty: z.number().int(),
        estRate: z.number().int(),
        estValue: z.number().int(),
        route: Route,
        contractId: z.string().nullable(),
        orderedQty: z.number().int(),
        note: z.string().nullable(),
      }),
    ),
  }),
);
export const CreatePr = registry.register(
  'CreatePurchaseRequisitionRequest',
  z
    .object({
      source: z.enum(['MANUAL', 'PHARMACY', 'CAPITAL']).default('MANUAL'),
      urgency: Urgency.default('ROUTINE'),
      storeId: Uuid.optional(),
      departmentId: Uuid.optional(),
      justification: Text(1000).optional(),
      lines: z
        .array(
          z.object({
            itemId: Uuid,
            qty: Qty,
            estRate: Paise.optional().openapi({
              description: 'Used when the item has no contract or past GRN rate',
            }),
            note: Text(300).optional(),
          }),
        )
        .min(1)
        .max(100),
    })
    .refine((v) => new Set(v.lines.map((l) => l.itemId)).size === v.lines.length, {
      message: 'Each item once',
      path: ['lines'],
    })
    .refine((v) => v.source === 'PHARMACY' || (v.justification?.length ?? 0) >= 3, {
      message: 'Say why it is needed',
      path: ['justification'],
    }),
);
export const PrListQuery = z.object({ status: PrStatus.optional(), source: PrSource.optional(), ...Paging });
export const Decide = registry.register(
  'MaterialsDecisionRequest',
  z
    .object({ decision: z.enum(['APPROVE', 'REJECT']), reason: Reason.optional() })
    .refine((v) => v.decision === 'APPROVE' || !!v.reason, { message: 'Say why', path: ['reason'] }),
);

// ---- RFQ ------------------------------------------------------------------------------------------------------------
const QuoteLine = z.object({
  rfqLineId: Uuid,
  rate: Paise.min(1),
  gstRateBp: Bp,
  leadDays: z.number().int().min(0).max(365).nullable(),
  make: z.string().nullable(),
});
export const Quote = registry.register(
  'RfqQuote',
  z.object({
    id: Uuid,
    vendor: Ref,
    lines: z.array(QuoteLine),
    total: z.number().int(),
    technical: Technical,
    technicalNote: z.string().nullable(),
    submittedAt: DateTime,
  }),
);
export const Rfq = registry.register(
  'Rfq',
  z.object({
    id: Uuid,
    rfqNo: z.string(),
    title: z.string(),
    closesAt: DateTime,
    status: RfqStatus,
    sealed: z.boolean().openapi({ description: 'true until opened after the close time: quotes are hidden' }),
    vendors: z.array(Ref),
    lines: z.array(
      z.object({
        id: Uuid,
        item: ItemRef,
        qty: z.number().int(),
        spec: z.string().nullable(),
        prLineId: z.string().nullable(),
      }),
    ),
    quotesReceived: z.number().int(),
    quotes: z.array(Quote).nullable().openapi({ description: 'null while sealed' }),
    openedAt: DateTime.nullable(),
    awardedVendor: Ref.nullable(),
    deviationReason: z.string().nullable(),
    createdAt: DateTime,
  }),
);
export const CreateRfq = registry.register(
  'CreateRfqRequest',
  z.object({
    title: Text(200),
    closesAt: InDateTime,
    vendorIds: z.array(Uuid).min(1).max(30),
    lines: z
      .array(z.object({ itemId: Uuid, qty: Qty, spec: Text(300).optional(), prLineId: Uuid.optional() }))
      .min(1)
      .max(50),
  }),
);
export const RfqListQuery = z.object({ status: RfqStatus.optional(), ...Paging });
export const SubmitQuote = registry.register(
  'SubmitQuoteRequest',
  z.object({
    vendorId: Uuid,
    lines: z
      .array(
        z.object({
          rfqLineId: Uuid,
          rate: Paise.min(1),
          gstRateBp: Bp,
          leadDays: z.number().int().min(0).max(365).optional(),
          make: Text(120).optional(),
        }),
      )
      .min(1)
      .max(50),
  }),
);
export const TechnicalEval = registry.register(
  'QuoteTechnicalRequest',
  z.object({ technical: z.enum(['PASS', 'FAIL']), note: Text(500).optional() }),
);
export const Comparative = registry.register(
  'RfqComparative',
  z.object({
    rfqId: Uuid,
    minQuotes: z.number().int(),
    enoughQuotes: z.boolean(),
    l1VendorId: z.string().nullable(),
    vendors: z.array(
      z.object({
        vendor: Ref,
        total: z.number().int(),
        technical: Technical,
        rank: z.number().int().nullable().openapi({ description: '1 = L1 among technically passed quotes' }),
      }),
    ),
    lines: z.array(
      z.object({
        rfqLineId: Uuid,
        item: ItemRef,
        qty: z.number().int(),
        lastPurchaseRate: z.number().int().nullable(),
        priceCap: z.number().int().nullable(),
        quotes: z.array(
          z.object({
            vendorId: Uuid,
            rate: z.number().int(),
            gstRateBp: z.number().int(),
            overCap: z.boolean(),
          }),
        ),
      }),
    ),
  }),
);
export const Award = registry.register(
  'RfqAwardRequest',
  z.object({ vendorId: Uuid, reason: Reason.optional().openapi({ description: 'Required when not L1' }) }),
);

// ---- purchase orders ------------------------------------------------------------------------------------------------
const GrnOfPo = z.object({
  id: Uuid,
  grnNo: z.string(),
  invoiceNo: z.string(),
  invoiceDate: IsoDate,
  receivedOn: IsoDate,
  total: z.number().int(),
  lines: z.array(
    z.object({
      poLineId: z.string().nullable(),
      itemId: Uuid,
      batchNo: z.string(),
      expiry: IsoDate,
      receivedQty: z.number().int(),
      acceptedQty: z.number().int(),
      rejectedQty: z.number().int(),
      rejectReason: RejectReason.nullable(),
      serials: z.array(z.string()),
    }),
  ),
});
export const Po = registry.register(
  'PurchaseOrder',
  z.object({
    id: Uuid,
    poNo: z.string(),
    version: z.number().int(),
    vendor: Ref,
    type: PoType,
    status: PoStatus,
    store: Ref,
    prId: z.string().nullable(),
    rfqId: z.string().nullable(),
    paymentTermsDays: z.number().int(),
    deliveryBy: IsoDate.nullable(),
    taxable: z.number().int(),
    gst: z.number().int(),
    total: z.number().int(),
    required: Level,
    note: z.string().nullable(),
    createdBy: Person,
    approvedBy: Person,
    approvedAt: DateTime.nullable(),
    sentAt: DateTime.nullable(),
    acknowledgedAt: DateTime.nullable(),
    closedAt: DateTime.nullable(),
    cancelReason: z.string().nullable(),
    createdAt: DateTime,
    lines: z.array(
      z.object({
        id: Uuid,
        lineNo: z.number().int(),
        item: ItemRef.extend({ tracking: Tracking }),
        qty: z.number().int(),
        rate: z.number().int(),
        gstRateBp: z.number().int(),
        taxable: z.number().int(),
        gst: z.number().int(),
        amount: z.number().int(),
        receivedQty: z.number().int(),
        invoicedQty: z.number().int(),
        balance: z.number().int().openapi({ description: 'Still to receive' }),
        prLineId: z.string().nullable(),
        contractId: z.string().nullable(),
      }),
    ),
    revisions: z.array(z.object({ version: z.number().int(), reason: z.string(), by: Person, at: DateTime })),
    grns: z.array(GrnOfPo),
  }),
);
export const PoSummary = registry.register(
  'PurchaseOrderSummary',
  z.object({
    id: Uuid,
    poNo: z.string(),
    version: z.number().int(),
    vendor: Ref,
    type: PoType,
    status: PoStatus,
    total: z.number().int(),
    deliveryBy: IsoDate.nullable(),
    createdAt: DateTime,
  }),
);
const PoLineIn = z.object({
  itemId: Uuid,
  qty: Qty,
  rate: Paise.min(1).openapi({ description: 'Per unit, before GST' }),
  gstRateBp: Bp.optional().openapi({ description: "Left out: the item's GST rate" }),
  prLineId: Uuid.optional(),
});
export const CreatePo = registry.register(
  'CreatePurchaseOrderRequest',
  z.object({
    vendorId: Uuid,
    storeId: Uuid.optional().openapi({ description: 'Deliver to; left out: the main store' }),
    type: z.enum(['STANDARD', 'EMERGENCY', 'CAPITAL']).optional().openapi({
      description: 'Left out: CONTRACT when every line is on a rate contract, else STANDARD',
    }),
    prId: Uuid.optional(),
    rfqId: Uuid.optional(),
    paymentTermsDays: z.number().int().min(0).max(365).optional(),
    deliveryBy: IsoDate.optional(),
    note: Text(1000).optional(),
    lines: z.array(PoLineIn).min(1).max(100),
  }),
);
export const PoListQuery = z.object({ status: PoStatus.optional(), vendorId: Uuid.optional(), ...Paging });
export const AmendPo = registry.register(
  'AmendPurchaseOrderRequest',
  z.object({
    reason: Reason,
    deliveryBy: IsoDate.nullable().optional(),
    paymentTermsDays: z.number().int().min(0).max(365).optional(),
    lines: z
      .array(
        z.object({
          lineNo: z
            .number()
            .int()
            .min(1)
            .optional()
            .openapi({ description: 'An existing line; left out: a new line' }),
          itemId: Uuid,
          qty: Qty,
          rate: Paise.min(1),
          gstRateBp: Bp.optional(),
        }),
      )
      .min(1)
      .max(100),
  }),
);

// ---- GRN ------------------------------------------------------------------------------------------------------------
export const CreateGrn = registry.register(
  'CreatePoGrnRequest',
  z.object({
    poId: Uuid,
    invoiceNo: Text(40).openapi({ description: "The vendor's invoice or delivery challan no." }),
    invoiceDate: IsoDate,
    irn: Text(80).optional(),
    note: Text(500).optional(),
    lines: z
      .array(
        z
          .object({
            poLineId: Uuid,
            receivedQty: z.number().int().min(0).max(10_000_000),
            acceptedQty: z.number().int().min(0).max(10_000_000),
            rejectReason: RejectReason.optional(),
            batchNo: Text(40).optional(),
            expiry: IsoDate.optional(),
            mfgDate: IsoDate.optional(),
            mrp: Paise.optional().openapi({ description: 'Per unit incl. GST; left out: rate + GST' }),
            serials: z.array(Text(60)).max(10_000).default([]),
            qcNote: Text(500).optional(),
            acceptShortShelfLife: z.boolean().default(false).openapi({
              description:
                'Accept below the minimum shelf life (needs procurement.grn.override and a qcNote)',
            }),
          })
          .refine((l) => l.acceptedQty <= l.receivedQty, {
            message: 'Accepted more than received',
            path: ['acceptedQty'],
          })
          .refine((l) => l.acceptedQty === l.receivedQty || !!l.rejectReason, {
            message: 'Say why units were rejected',
            path: ['rejectReason'],
          }),
      )
      .min(1)
      .max(100),
  }),
);
export const GrnResult = registry.register(
  'PoGrnResult',
  z.object({
    grn: z.object({ id: Uuid, grnNo: z.string(), total: z.number().int() }),
    accepted: z.number().int(),
    rejected: z.number().int(),
    po: Po,
  }),
);

// ---- vendor invoices --------------------------------------------------------------------------------------------
export const Invoice = registry.register(
  'VendorInvoice',
  z.object({
    id: Uuid,
    vendor: Ref,
    invoiceNo: z.string(),
    invoiceDate: IsoDate,
    irn: z.string().nullable(),
    po: z.object({ id: Uuid, poNo: z.string() }),
    status: InvoiceStatus,
    matchResult: MatchResult,
    taxable: z.number().int(),
    gst: z.number().int(),
    total: z.number().int(),
    dueDate: IsoDate,
    isMsme: z.boolean(),
    overrideReason: z.string().nullable(),
    approvedBy: Person,
    approvedAt: DateTime.nullable(),
    paidOn: IsoDate.nullable(),
    utr: z.string().nullable(),
    erpVoucher: z.string().nullable(),
    cancelReason: z.string().nullable(),
    createdAt: DateTime,
    lines: z.array(
      z.object({
        id: Uuid,
        poLineId: Uuid,
        item: ItemRef,
        qty: z.number().int(),
        rate: z.number().int(),
        gstRateBp: z.number().int(),
        amount: z.number().int(),
        poRate: z.number().int(),
        poGstRateBp: z.number().int(),
        result: MatchResult,
        detail: z.string().nullable(),
      }),
    ),
  }),
);
export const CreateInvoice = registry.register(
  'CreateVendorInvoiceRequest',
  z.object({
    poId: Uuid,
    invoiceNo: Text(40),
    invoiceDate: IsoDate,
    irn: Text(80).optional(),
    lines: z
      .array(z.object({ poLineId: Uuid, qty: Qty, rate: Paise.min(1), gstRateBp: Bp }))
      .min(1)
      .max(100)
      .refine((l) => new Set(l.map((x) => x.poLineId)).size === l.length, 'Each PO line once'),
  }),
);
export const InvoiceListQuery = z.object({
  status: InvoiceStatus.optional(),
  vendorId: Uuid.optional(),
  poId: Uuid.optional(),
  ...Paging,
});
export const ApproveInvoice = registry.register(
  'ApproveVendorInvoiceRequest',
  z.object({
    overrideReason: Reason.optional().openapi({
      description: 'Pays an EXCEPTION invoice anyway (needs procurement.invoice.override)',
    }),
  }),
);
export const PayInvoice = registry.register(
  'PayVendorInvoiceRequest',
  z.object({ paidOn: IsoDate, utr: Text(40), erpVoucher: Text(40).optional() }),
);
export const MsmeAgeing = registry.register(
  'MsmeAgeingReport',
  z.object({
    asOf: IsoDate,
    totals: z.object({ overdue: z.number().int(), due7: z.number().int(), later: z.number().int() }),
    rows: z.array(
      z.object({
        invoiceId: Uuid,
        invoiceNo: z.string(),
        vendor: Ref,
        status: InvoiceStatus,
        total: z.number().int(),
        dueDate: IsoDate,
        daysToDue: z.number().int(),
        bucket: z.enum(['OVERDUE', 'DUE_7', 'LATER']),
      }),
    ),
  }),
);

// ---- indents, issues, consumption -----------------------------------------------------------------------------------
const IssueView = z.object({
  id: Uuid,
  issueNo: z.string(),
  status: IssueStatus,
  issuedBy: Person,
  issuedAt: DateTime,
  receivedBy: Person,
  receivedAt: DateTime.nullable(),
  note: z.string().nullable(),
  lines: z.array(
    z.object({
      id: Uuid,
      indentLineId: Uuid,
      item: ItemRef,
      batchNo: z.string(),
      expiry: IsoDate,
      qty: z.number().int(),
      receivedQty: z.number().int().nullable(),
    }),
  ),
});
export const Indent = registry.register(
  'MaterialsIndent',
  z.object({
    id: Uuid,
    indentNo: z.string(),
    toStore: Ref,
    fromStore: Ref,
    urgency: Urgency,
    status: IndentStatus,
    note: z.string().nullable(),
    raisedBy: Person,
    approvedBy: Person,
    approvedAt: DateTime.nullable(),
    rejectReason: z.string().nullable(),
    createdAt: DateTime,
    lines: z.array(
      z.object({
        id: Uuid,
        item: ItemRef,
        qty: z.number().int(),
        approvedQty: z.number().int().nullable(),
        issuedQty: z.number().int(),
        receivedQty: z.number().int(),
        backorder: z.number().int().openapi({ description: 'Approved but not issued yet' }),
      }),
    ),
    issues: z.array(IssueView),
  }),
);
export const CreateIndent = registry.register(
  'CreateMaterialsIndentRequest',
  z.object({
    toStoreId: Uuid,
    fromStoreId: Uuid.optional().openapi({ description: 'Left out: the main store' }),
    urgency: Urgency.default('ROUTINE'),
    note: Text(500).optional(),
    lines: z
      .array(z.object({ itemId: Uuid, qty: Qty }))
      .min(1)
      .max(100)
      .refine((l) => new Set(l.map((x) => x.itemId)).size === l.length, 'Each item once'),
  }),
);
export const IndentListQuery = z.object({
  status: IndentStatus.optional(),
  storeId: Uuid.optional(),
  ...Paging,
});
export const ApproveIndent = registry.register(
  'ApproveMaterialsIndentRequest',
  z
    .object({
      decision: z.enum(['APPROVE', 'REJECT']),
      reason: Reason.optional(),
      lines: z
        .array(z.object({ lineId: Uuid, approvedQty: z.number().int().min(0).max(10_000_000) }))
        .max(100)
        .optional()
        .openapi({ description: 'Cut quantities; lines left out are approved as asked' }),
    })
    .refine((v) => v.decision === 'APPROVE' || !!v.reason, { message: 'Say why', path: ['reason'] }),
);
export const IssueBody = registry.register(
  'IssueMaterialsIndentRequest',
  z.object({ note: Text(500).optional() }),
);
export const ReceiveIssue = registry.register(
  'ReceiveMaterialsIssueRequest',
  z.object({
    lines: z
      .array(z.object({ issueLineId: Uuid, receivedQty: z.number().int().min(0).max(10_000_000) }))
      .max(200)
      .default([])
      .openapi({ description: 'Lines left out arrived in full' }),
    note: Text(500).optional(),
  }),
);
export const Consume = registry.register(
  'MaterialsConsumeRequest',
  z.object({
    storeId: Uuid,
    note: Text(300).optional(),
    lines: z
      .array(z.object({ itemId: Uuid, qty: Qty }))
      .min(1)
      .max(100),
  }),
);
export const ConsumeResult = registry.register(
  'MaterialsConsumeResult',
  z.object({
    lines: z.array(z.object({ itemId: Uuid, batchNo: z.string(), expiry: IsoDate, qty: z.number().int() })),
  }),
);

// ---- reorder ----------------------------------------------------------------------------------------------------
export const ReorderQuery = z.object({
  storeId: Uuid.optional().openapi({ description: 'Left out: the main store' }),
});
export const ReorderRow = registry.register(
  'MaterialsReorderRow',
  z.object({
    item: ItemRef.extend({ category: AnyCategory, ved: Ved.nullable() }),
    onHand: z.number().int(),
    onOrder: z.number().int(),
    onOpenPr: z.number().int(),
    reorderLevel: z.number().int(),
    maxLevel: z.number().int(),
    safetyStock: z.number().int(),
    suggestQty: z.number().int(),
    urgent: z.boolean(),
  }),
);
export const ReorderRun = registry.register(
  'MaterialsReorderRunResult',
  z.object({ pr: Pr.nullable(), lines: z.number().int(), urgent: z.number().int() }),
);

// ---- OpenAPI paths -----------------------------------------------------------------------------------------------
const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });
function path(
  method: 'get' | 'post' | 'patch',
  p: string,
  operationId: string,
  summary: string,
  opts: { request?: Record<string, unknown>; ok: [number, string, z.ZodType]; errors: number[] },
) {
  const [status, description, schema] = opts.ok;
  registry.registerPath({
    method,
    path: p,
    operationId,
    tags: ['materials'],
    security: [{ bearerAuth: [] }],
    summary,
    request: opts.request ?? {},
    responses: { [status]: { description, ...json(schema) }, ...problemResponses(...opts.errors) },
  });
}
const id = { params: IdParams };
const body = (schema: z.ZodType) => ({ body: json(schema) });
const R = [401, 403];
const W = [400, 401, 403, 404, 409, 422];

// items
path('get', '/materials/items', 'listMaterialItems', 'Item master (materials categories)', {
  request: { query: ItemListQuery },
  ok: [200, 'Items', page(MaterialItem)],
  errors: R,
});
path(
  'post',
  '/materials/items',
  'createMaterialItem',
  'Add an item (409 DUPLICATE_ITEM for the same name + spec + pack)',
  {
    request: body(CreateMaterialItem),
    ok: [201, 'The item', MaterialItem],
    errors: W,
  },
);
path('get', '/materials/items/{id}', 'getMaterialItem', 'One item', {
  request: id,
  ok: [200, 'The item', MaterialItem],
  errors: [...R, 404],
});
path('patch', '/materials/items/{id}', 'updateMaterialItem', 'Change an item', {
  request: { ...id, ...body(UpdateMaterialItem) },
  ok: [200, 'The item', MaterialItem],
  errors: W,
});
// vendors
path('get', '/materials/vendors', 'listVendors', 'Vendors with KYC state', {
  request: { query: VendorListQuery },
  ok: [200, 'Vendors', page(Vendor)],
  errors: R,
});
path('post', '/materials/vendors', 'createVendor', 'Add a vendor (starts PENDING_KYC)', {
  request: body(CreateVendor),
  ok: [201, 'The vendor', Vendor],
  errors: W,
});
path('get', '/materials/vendors/{id}', 'getVendor', 'One vendor', {
  request: id,
  ok: [200, 'The vendor', Vendor],
  errors: [...R, 404],
});
path(
  'patch',
  '/materials/vendors/{id}',
  'updateVendor',
  'Change a vendor (new bank details: unverified, Finance told)',
  {
    request: { ...id, ...body(UpdateVendor) },
    ok: [200, 'The vendor', Vendor],
    errors: W,
  },
);
path(
  'post',
  '/materials/vendors/{id}/verify-gstin',
  'recordVendorGstCheck',
  'Record the GST portal status of the GSTIN',
  {
    request: { ...id, ...body(GstCheck) },
    ok: [200, 'The vendor', Vendor],
    errors: W,
  },
);
path('post', '/materials/vendors/{id}/verify-bank', 'verifyVendorBank', 'Finance confirms the bank account', {
  request: id,
  ok: [200, 'The vendor', Vendor],
  errors: W,
});
path(
  'post',
  '/materials/vendors/{id}/status',
  'setVendorStatus',
  'Activate (KYC complete), block or send back to KYC',
  {
    request: { ...id, ...body(VendorStatusChange) },
    ok: [200, 'The vendor', Vendor],
    errors: W,
  },
);
// contracts
path('get', '/materials/rate-contracts', 'listRateContracts', 'Rate contracts', {
  request: { query: ContractListQuery },
  ok: [200, 'Contracts', z.array(RateContract)],
  errors: R,
});
path(
  'post',
  '/materials/rate-contracts',
  'createRateContract',
  'Add a rate contract (no overlap for the same vendor + item)',
  {
    request: body(CreateContract),
    ok: [201, 'The contract', RateContract],
    errors: W,
  },
);
path('post', '/materials/rate-contracts/{id}/cancel', 'cancelRateContract', 'Cancel a rate contract', {
  request: { ...id, ...body(CancelBody) },
  ok: [200, 'The contract', RateContract],
  errors: W,
});
// stores
path('get', '/materials/stores', 'listMaterialStores', 'Main and department stores', {
  ok: [200, 'Stores', z.array(MaterialStore)],
  errors: R,
});
path('post', '/materials/stores', 'createDepartmentStore', 'Add a department sub-store', {
  request: body(CreateDeptStore),
  ok: [201, 'The store', MaterialStore],
  errors: W,
});
// PRs
path('get', '/materials/requisitions', 'listRequisitions', 'Purchase requisitions', {
  request: { query: PrListQuery },
  ok: [200, 'PRs', page(Pr)],
  errors: R,
});
path(
  'post',
  '/materials/requisitions',
  'createRequisition',
  'Raise a PR (route and approval level worked out per line)',
  {
    request: body(CreatePr),
    ok: [201, 'The PR', Pr],
    errors: W,
  },
);
path('get', '/materials/requisitions/{id}', 'getRequisition', 'One PR', {
  request: id,
  ok: [200, 'The PR', Pr],
  errors: [...R, 404],
});
path(
  'post',
  '/materials/requisitions/{id}/decide',
  'decideRequisition',
  'Approve / reject (403 APPROVAL_LIMIT, 403 MAKER_CHECKER)',
  {
    request: { ...id, ...body(Decide) },
    ok: [200, 'The PR', Pr],
    errors: W,
  },
);
// RFQs
path('get', '/materials/rfqs', 'listRfqs', 'RFQs', {
  request: { query: RfqListQuery },
  ok: [200, 'RFQs', page(Rfq)],
  errors: R,
});
path('post', '/materials/rfqs', 'createRfq', 'Create an RFQ (sealed until closesAt)', {
  request: body(CreateRfq),
  ok: [201, 'The RFQ', Rfq],
  errors: W,
});
path('get', '/materials/rfqs/{id}', 'getRfq', 'One RFQ (quotes hidden while sealed)', {
  request: id,
  ok: [200, 'The RFQ', Rfq],
  errors: [...R, 404],
});
path(
  'post',
  '/materials/rfqs/{id}/quotes',
  'submitRfqQuote',
  "Enter / replace a vendor's quote (before the close time)",
  {
    request: { ...id, ...body(SubmitQuote) },
    ok: [201, 'The RFQ', Rfq],
    errors: W,
  },
);
path('post', '/materials/rfqs/{id}/open', 'openRfq', 'Open the quotes (only after the close time)', {
  request: id,
  ok: [200, 'The RFQ', Rfq],
  errors: W,
});
path(
  'post',
  '/materials/rfqs/{id}/quotes/{quoteId}/technical',
  'evaluateRfqQuote',
  'Technical evaluation of a quote',
  {
    request: { params: QuoteParams, ...body(TechnicalEval) },
    ok: [200, 'The RFQ', Rfq],
    errors: W,
  },
);
path(
  'get',
  '/materials/rfqs/{id}/comparative',
  'getRfqComparative',
  'Comparative statement (L1 among technically passed)',
  {
    request: id,
    ok: [200, 'Comparative', Comparative],
    errors: [...R, 404, 409],
  },
);
path('post', '/materials/rfqs/{id}/award', 'awardRfq', 'Award to a vendor (not L1: written reason)', {
  request: { ...id, ...body(Award) },
  ok: [200, 'The RFQ', Rfq],
  errors: W,
});
// POs
path('get', '/materials/pos', 'listPurchaseOrders', 'Purchase orders', {
  request: { query: PoListQuery },
  ok: [200, 'POs', page(PoSummary)],
  errors: R,
});
path(
  'post',
  '/materials/pos',
  'createPurchaseOrder',
  'Create a PO (vendor, contract, quote and price-cap checks)',
  {
    request: body(CreatePo),
    ok: [201, 'The PO', Po],
    errors: W,
  },
);
path('get', '/materials/pos/{id}', 'getPurchaseOrder', 'One PO with lines, versions and GRNs', {
  request: id,
  ok: [200, 'The PO', Po],
  errors: [...R, 404],
});
registry.registerPath({
  method: 'get',
  path: '/materials/pos/{id}/pdf',
  operationId: 'purchaseOrderPdf',
  tags: ['materials'],
  security: [{ bearerAuth: [] }],
  summary: 'The PO as an A4 PDF (drafts and cancelled POs say so in the title)',
  request: id,
  responses: {
    200: {
      description: 'PDF',
      content: { 'application/pdf': { schema: z.string().openapi({ type: 'string', format: 'binary' }) } },
    },
    ...problemResponses(401, 403, 404),
  },
});
path(
  'post',
  '/materials/pos/{id}/approve',
  'approvePurchaseOrder',
  'Approve (403 APPROVAL_LIMIT, 403 MAKER_CHECKER)',
  {
    request: id,
    ok: [200, 'The PO', Po],
    errors: W,
  },
);
path('post', '/materials/pos/{id}/amend', 'amendPurchaseOrder', 'Amend: new version, approval again', {
  request: { ...id, ...body(AmendPo) },
  ok: [200, 'The PO', Po],
  errors: W,
});
path('post', '/materials/pos/{id}/send', 'sendPurchaseOrder', 'Mark sent to the vendor', {
  request: id,
  ok: [200, 'The PO', Po],
  errors: W,
});
path(
  'post',
  '/materials/pos/{id}/acknowledge',
  'acknowledgePurchaseOrder',
  'Record the vendor acknowledgement',
  {
    request: id,
    ok: [200, 'The PO', Po],
    errors: W,
  },
);
path('post', '/materials/pos/{id}/cancel', 'cancelPurchaseOrder', 'Cancel (nothing received yet)', {
  request: { ...id, ...body(CancelBody) },
  ok: [200, 'The PO', Po],
  errors: W,
});
path(
  'post',
  '/materials/pos/{id}/short-close',
  'shortClosePurchaseOrder',
  'Close with the balance not coming',
  {
    request: { ...id, ...body(CancelBody) },
    ok: [200, 'The PO', Po],
    errors: W,
  },
);
// GRN
path(
  'post',
  '/materials/grns',
  'createPoGrn',
  'GRN against a PO with QC (QTY_EXCEEDS_PO_BALANCE, SHELF_LIFE_LT_MIN)',
  {
    request: body(CreateGrn),
    ok: [201, 'GRN posted', GrnResult],
    errors: W,
  },
);
// invoices
path('get', '/materials/invoices', 'listVendorInvoices', 'Vendor invoices', {
  request: { query: InvoiceListQuery },
  ok: [200, 'Invoices', page(Invoice)],
  errors: R,
});
path(
  'post',
  '/materials/invoices',
  'createVendorInvoice',
  'Enter an invoice: 3-way matched at once (409 DUPLICATE_INVOICE)',
  {
    request: body(CreateInvoice),
    ok: [201, 'The invoice', Invoice],
    errors: W,
  },
);
path('get', '/materials/invoices/{id}', 'getVendorInvoice', 'One invoice', {
  request: id,
  ok: [200, 'The invoice', Invoice],
  errors: [...R, 404],
});
path(
  'post',
  '/materials/invoices/{id}/match',
  'rematchVendorInvoice',
  'Run the 3-way match again (after a GRN or amendment)',
  {
    request: id,
    ok: [200, 'The invoice', Invoice],
    errors: W,
  },
);
path(
  'post',
  '/materials/invoices/{id}/approve',
  'approveVendorInvoice',
  'Approve for payment (409 MATCH_EXCEPTION unless overridden)',
  {
    request: { ...id, ...body(ApproveInvoice) },
    ok: [200, 'The invoice', Invoice],
    errors: W,
  },
);
path('post', '/materials/invoices/{id}/pay', 'payVendorInvoice', 'Record the payment (UTR)', {
  request: { ...id, ...body(PayInvoice) },
  ok: [200, 'The invoice', Invoice],
  errors: W,
});
path('post', '/materials/invoices/{id}/cancel', 'cancelVendorInvoice', 'Cancel an unpaid invoice', {
  request: { ...id, ...body(CancelBody) },
  ok: [200, 'The invoice', Invoice],
  errors: W,
});
path('get', '/materials/reports/msme-ageing', 'getMsmeAgeing', 'Unpaid MSME invoices by due date', {
  ok: [200, 'Report', MsmeAgeing],
  errors: R,
});
// indents
path('get', '/materials/indents', 'listMaterialsIndents', 'Department indents', {
  request: { query: IndentListQuery },
  ok: [200, 'Indents', page(Indent)],
  errors: R,
});
path('post', '/materials/indents', 'createMaterialsIndent', 'Raise an indent from a department store', {
  request: body(CreateIndent),
  ok: [201, 'The indent', Indent],
  errors: W,
});
path('get', '/materials/indents/{id}', 'getMaterialsIndent', 'One indent with its issues', {
  request: id,
  ok: [200, 'The indent', Indent],
  errors: [...R, 404],
});
path(
  'post',
  '/materials/indents/{id}/approve',
  'approveMaterialsIndent',
  'Approve (cut quantities) or reject',
  {
    request: { ...id, ...body(ApproveIndent) },
    ok: [200, 'The indent', Indent],
    errors: W,
  },
);
path(
  'post',
  '/materials/indents/{id}/issue',
  'issueMaterialsIndent',
  'Issue what is approved and in stock (FEFO); the rest stays on backorder',
  {
    request: { ...id, ...body(IssueBody) },
    ok: [200, 'The indent', Indent],
    errors: W,
  },
);
path(
  'post',
  '/materials/issues/{id}/receive',
  'receiveMaterialsIssue',
  'The department store receives an issue',
  {
    request: { ...id, ...body(ReceiveIssue) },
    ok: [200, 'The indent', Indent],
    errors: W,
  },
);
path('post', '/materials/consume', 'consumeMaterials', 'Record consumption from a department store (FEFO)', {
  request: body(Consume),
  ok: [201, 'Consumed', ConsumeResult],
  errors: W,
});
// reorder
path('get', '/materials/reorder', 'getMaterialsReorder', 'Items below reorder (on hand + on order)', {
  request: { query: ReorderQuery },
  ok: [200, 'Rows', z.array(ReorderRow)],
  errors: R,
});
path(
  'post',
  '/materials/reorder/run',
  'runMaterialsReorder',
  'Raise one AUTO_REORDER PR for the main store',
  {
    ok: [201, 'Result', ReorderRun],
    errors: W,
  },
);
