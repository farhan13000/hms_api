// Laboratory (A16, spec M06 W1–W7, F1–F6 / F9 / F11): request / response schemas and OpenAPI paths for the test
// master, orders, samples, results, critical calls, reports and quality control.
import { z } from 'zod';
import { problemResponses, registry } from '../../lib/openapi.js';

const DateTime = z.string().openapi({ format: 'date-time' });
const IsoDate = z.iso.date().openapi({ description: 'YYYY-MM-DD', example: '2027-01-04' });
const Uuid = z.uuid();
const Reason = z.string().trim().min(3, 'At least 3 characters').max(500);
const Code = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9][A-Z0-9_]{0,29}$/, 'Letters, digits and _ (up to 30)');
const Optional = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => (v ? v : null));
const Num = z.number().finite();
const Person = z.object({ id: Uuid, name: z.string() });
export const IdParams = z.object({ id: Uuid });
export const OrderLineParams = z.object({ id: Uuid, lineId: Uuid });
const Bool = z
  .enum(['true', 'false'])
  .optional()
  .transform((v) => v === 'true');

export const Department = z.enum([
  'BIOCHEM',
  'HAEM',
  'COAG',
  'IMMUNO',
  'MICRO',
  'HISTO',
  'CYTO',
  'CLIN_PATH',
  'MOLECULAR',
]);
export const SampleType = z.enum([
  'WHOLE_BLOOD',
  'SERUM',
  'PLASMA',
  'URINE',
  'STOOL',
  'CSF',
  'FLUID',
  'SWAB',
  'OTHER',
]);
export const Container = z
  .enum([
    'CITRATE',
    'SST',
    'PLAIN',
    'HEPARIN',
    'EDTA',
    'FLUORIDE',
    'URINE_CUP',
    'STOOL_CUP',
    'STERILE',
    'OTHER',
  ])
  .openapi({ description: 'Tube / container; tubes are drawn in this order (citrate first)' });
export const ResultType = z.enum(['NUMERIC', 'TEXT', 'OPTION', 'FORMULA']);
export const Priority = z.enum(['ROUTINE', 'URGENT', 'STAT']);
export const Flag = z
  .enum(['N', 'L', 'H', 'LL', 'HH', 'A'])
  .openapi({ description: 'N normal · L / H outside the interval · LL / HH critical · A abnormal text' });
export const ItemStatus = z.enum([
  'ORDERED',
  'COLLECTED',
  'RECEIVED',
  'RESULTED',
  'VERIFIED',
  'AUTHORISED',
  'REJECTED',
  'CANCELLED',
]);
export const SampleStatus = z.enum([
  'LABELLED',
  'COLLECTED',
  'NOT_COLLECTED',
  'RECEIVED',
  'REJECTED',
  'CANCELLED',
]);
export const RejectReason = z.enum([
  'HAEMOLYSED',
  'CLOTTED',
  'INSUFFICIENT',
  'WRONG_TUBE',
  'MISLABELLED',
  'DELAYED',
  'OTHER',
]);
export const QcOutcome = z.enum([
  'PASS',
  'WARN_1_2S',
  'REJECT_1_3S',
  'REJECT_2_2S',
  'REJECT_R_4S',
  'REJECT_4_1S',
  'REJECT_10X',
]);
const PatientBrief = z.object({
  id: Uuid,
  uhid: z.string(),
  fullName: z.string(),
  gender: z.string(),
  ageYears: z.number().int().nullable(),
});

// ---- test master -----------------------------------------------------------------------------------------------
export const Range = registry.register(
  'LabReferenceRange',
  z.object({
    id: Uuid,
    sex: z.enum(['M', 'F', 'ANY']),
    ageFromDays: z.number().int().nullable(),
    ageToDays: z.number().int().nullable(),
    condition: z.string().nullable(),
    low: Num.nullable(),
    high: Num.nullable(),
    criticalLow: Num.nullable(),
    criticalHigh: Num.nullable(),
    text: z.string().nullable(),
    effectiveFrom: IsoDate,
    isActive: z.boolean(),
  }),
);
const RangeFields = {
  sex: z.enum(['M', 'F', 'ANY']).default('ANY'),
  ageFromDays: z.number().int().min(0).max(54_750).nullish(),
  ageToDays: z.number().int().min(1).max(54_750).nullish(),
  condition: Optional(30),
  low: Num.nullish(),
  high: Num.nullish(),
  criticalLow: Num.nullish(),
  criticalHigh: Num.nullish(),
  text: Optional(100),
  effectiveFrom: IsoDate.optional(),
};
const rangeOk = (v: {
  ageFromDays?: number | null;
  ageToDays?: number | null;
  low?: number | null;
  high?: number | null;
}) =>
  (v.ageFromDays == null || v.ageToDays == null || v.ageFromDays < v.ageToDays) &&
  (v.low == null || v.high == null || v.low <= v.high);
export const CreateRange = z
  .object(RangeFields)
  .refine(rangeOk, { message: 'From must be below to (age and interval)', path: ['ageToDays'] });
export const UpdateRange = z.object({ isActive: z.boolean() });

const Delta = z.object({
  kind: z.enum(['ABS', 'PCT']),
  value: Num.positive(),
  hours: z
    .number()
    .int()
    .min(1)
    .max(24 * 30),
});
const ServiceRef = z.object({ id: Uuid, code: z.string(), name: z.string(), rate: z.number().int() });
export const Test = registry.register(
  'LabTest',
  z.object({
    id: Uuid,
    code: z.string(),
    name: z.string(),
    loinc: z.string().nullable(),
    department: Department,
    sampleType: SampleType,
    container: Container,
    minVolumeMl: Num.nullable(),
    method: z.string().nullable(),
    unit: z.string().nullable(),
    resultType: ResultType,
    options: z.array(z.string()),
    formula: z.string().nullable(),
    decimals: z.number().int(),
    amrLow: Num.nullable(),
    amrHigh: Num.nullable(),
    tatStatMin: z.number().int(),
    tatRoutineMin: z.number().int(),
    delta: Delta.nullable(),
    autoVerify: z.boolean(),
    nablScope: z.boolean(),
    privacyTier: z.number().int(),
    service: ServiceRef.nullable(),
    sortOrder: z.number().int(),
    isActive: z.boolean(),
    ranges: z.array(Range),
  }),
);
const TestFields = {
  name: z.string().trim().min(2).max(120),
  loinc: Optional(20),
  department: Department,
  sampleType: SampleType,
  container: Container,
  minVolumeMl: Num.positive().max(100).nullish(),
  method: Optional(60),
  unit: Optional(30),
  resultType: ResultType.default('NUMERIC'),
  options: z.array(z.string().trim().min(1).max(60)).max(20).default([]),
  formula: Optional(200),
  decimals: z.number().int().min(0).max(4).default(1),
  amrLow: Num.nullish(),
  amrHigh: Num.nullish(),
  tatStatMin: z.number().int().min(5).max(10_080).default(60),
  tatRoutineMin: z.number().int().min(5).max(43_200).default(180),
  delta: Delta.nullish(),
  autoVerify: z.boolean().default(false),
  nablScope: z.boolean().default(false),
  privacyTier: z.number().int().min(1).max(3).default(1),
  serviceId: Uuid.nullish(),
  sortOrder: z.number().int().min(0).max(9999).default(0),
};
export const CreateTest = z
  .object({ code: Code, ...TestFields, ranges: z.array(CreateRange).max(20).default([]) })
  .refine((v) => v.resultType !== 'OPTION' || v.options.length >= 2, {
    message: 'An option test needs at least 2 choices',
    path: ['options'],
  })
  .refine((v) => v.resultType !== 'FORMULA' || !!v.formula, {
    message: 'Write the formula',
    path: ['formula'],
  });
export const UpdateTest = z.object({
  name: TestFields.name.optional(),
  loinc: TestFields.loinc,
  department: Department.optional(),
  sampleType: SampleType.optional(),
  container: Container.optional(),
  minVolumeMl: TestFields.minVolumeMl,
  method: TestFields.method,
  unit: TestFields.unit,
  resultType: ResultType.optional(),
  options: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
  formula: TestFields.formula,
  decimals: z.number().int().min(0).max(4).optional(),
  amrLow: Num.nullish(),
  amrHigh: Num.nullish(),
  tatStatMin: z.number().int().min(5).max(10_080).optional(),
  tatRoutineMin: z.number().int().min(5).max(43_200).optional(),
  delta: Delta.nullish(),
  autoVerify: z.boolean().optional(),
  nablScope: z.boolean().optional(),
  privacyTier: z.number().int().min(1).max(3).optional(),
  serviceId: Uuid.nullish(),
  sortOrder: z.number().int().min(0).max(9999).optional(),
  isActive: z.boolean().optional(),
});
export const TestListQuery = z.object({
  search: z.string().trim().max(60).optional(),
  department: Department.optional(),
  includeInactive: Bool,
});

export const Panel = registry.register(
  'LabPanel',
  z.object({
    id: Uuid,
    code: z.string(),
    name: z.string(),
    type: z.enum(['PANEL', 'PROFILE']),
    service: ServiceRef.nullable(),
    isActive: z.boolean(),
    tests: z.array(z.object({ id: Uuid, code: z.string(), name: z.string() })),
  }),
);
export const CreatePanel = z.object({
  code: Code,
  name: z.string().trim().min(2).max(120),
  type: z.enum(['PANEL', 'PROFILE']).default('PANEL'),
  serviceId: Uuid.nullish(),
  testIds: z.array(Uuid).min(1).max(60),
});
export const UpdatePanel = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  serviceId: Uuid.nullish(),
  testIds: z.array(Uuid).min(1).max(60).optional(),
  isActive: z.boolean().optional(),
});

export const Analyzer = registry.register(
  'LabAnalyzer',
  z.object({
    id: Uuid,
    code: z.string(),
    name: z.string(),
    department: Department,
    status: z.enum(['ONLINE', 'OFFLINE', 'SERVICE']),
    isActive: z.boolean(),
    qcLocks: z.array(z.object({ id: Uuid, testId: Uuid, testCode: z.string(), lockedAt: DateTime })),
  }),
);
export const CreateAnalyzer = z.object({
  code: Code,
  name: z.string().trim().min(2).max(80),
  department: Department,
});
export const UpdateAnalyzer = z.object({
  name: z.string().trim().min(2).max(80).optional(),
  status: z.enum(['ONLINE', 'OFFLINE', 'SERVICE']).optional(),
  isActive: z.boolean().optional(),
});

export const CatalogItem = registry.register(
  'LabCatalogItem',
  z.object({
    kind: z.enum(['TEST', 'PANEL']),
    id: Uuid,
    code: z.string(),
    name: z.string(),
    department: Department.nullable(),
    rate: z
      .number()
      .int()
      .nullable()
      .openapi({ description: 'Paise; null when no rate-list service is linked' }),
    tests: z.number().int(),
  }),
);
export const CatalogQuery = z.object({ search: z.string().trim().max(60).optional() });

// ---- orders, samples, results ----------------------------------------------------------------------------------
export const Result = registry.register(
  'LabResult',
  z.object({
    id: Uuid,
    version: z.number().int(),
    value: Num.nullable(),
    qualifier: z.enum(['<', '>']).nullable(),
    text: z.string().nullable(),
    display: z.string().openapi({ description: 'The value as printed, e.g. "> 1000" or "6.9"' }),
    unit: z.string().nullable(),
    flag: Flag,
    critical: z.boolean(),
    refLow: Num.nullable(),
    refHigh: Num.nullable(),
    refText: z.string().nullable(),
    deltaPrev: Num.nullable(),
    deltaFail: z.boolean(),
    dilution: z.number().int().nullable(),
    analyzerId: Uuid.nullable(),
    comment: z.string().nullable(),
    status: z.enum(['ENTERED', 'VERIFIED', 'AUTHORISED', 'SUPERSEDED']),
    enteredBy: Person,
    enteredAt: DateTime,
    verifiedBy: Person.nullable(),
    verifiedAt: DateTime.nullable(),
    authorisedBy: Person.nullable(),
    authorisedAt: DateTime.nullable(),
    amendReason: z.string().nullable(),
    criticalCalled: z.boolean().openapi({ description: 'A critical result has its call logged' }),
    hidden: z
      .boolean()
      .openapi({ description: 'Privacy tier 3 (HIV / genetic): the value is hidden from this user' }),
  }),
);
const Tat = z.object({
  orderToReportMin: z.number().int().nullable(),
  receiptToReportMin: z.number().int().nullable(),
  targetMin: z.number().int(),
  breached: z.boolean(),
});
export const Item = registry.register(
  'LabOrderItem',
  z.object({
    id: Uuid,
    lineId: Uuid,
    test: z.object({
      id: Uuid,
      code: z.string(),
      name: z.string(),
      department: Department,
      unit: z.string().nullable(),
      resultType: ResultType,
      options: z.array(z.string()),
      decimals: z.number().int(),
    }),
    status: ItemStatus,
    sampleId: Uuid.nullable(),
    sampleNo: z.string().nullable(),
    recollectOfId: Uuid.nullable(),
    cancelReason: z.string().nullable(),
    collectedAt: DateTime.nullable(),
    receivedAt: DateTime.nullable(),
    resultedAt: DateTime.nullable(),
    verifiedAt: DateTime.nullable(),
    authorisedAt: DateTime.nullable(),
    tat: Tat,
    result: Result.nullable(),
  }),
);
export const Sample = registry.register(
  'LabSample',
  z.object({
    id: Uuid,
    sampleNo: z.string(),
    parentId: Uuid.nullable(),
    orderId: Uuid,
    sampleType: SampleType,
    container: Container,
    department: Department,
    status: SampleStatus,
    tests: z.array(z.string()).openapi({ description: 'Test codes in this tube' }),
    collectedAt: DateTime.nullable(),
    collectedBy: Person.nullable(),
    site: z.string().nullable(),
    notCollectedReason: z.string().nullable(),
    receivedAt: DateTime.nullable(),
    receivedBy: Person.nullable(),
    rejectReason: RejectReason.nullable(),
    rejectNote: z.string().nullable(),
  }),
);
export const ReportBrief = registry.register(
  'LabReportBrief',
  z.object({
    id: Uuid,
    reportNo: z.string(),
    version: z.number().int(),
    amended: z.boolean(),
    amendReason: z.string().nullable(),
    signedBy: Person,
    signedAt: DateTime,
    results: z.number().int(),
  }),
);
const ChargeView = z.object({
  status: z.enum(['OPEN', 'BILLED', 'CANCELLED']),
  settled: z.boolean(),
  invoiceNo: z.string().nullable(),
});
export const Order = registry.register(
  'LabOrder',
  z.object({
    id: Uuid,
    orderNo: z.string(),
    source: z.enum(['OPD', 'WALK_IN', 'IPD']),
    patient: PatientBrief,
    visitId: Uuid.nullable(),
    admissionId: Uuid.nullable(),
    emrOrderId: Uuid.nullable(),
    bed: z.object({ code: z.string(), wardName: z.string() }).nullable(),
    priority: Priority,
    doctor: Person.nullable(),
    referredBy: z.string().nullable(),
    clinicalInfo: z.string(),
    condition: z.string().nullable(),
    orderedBy: Person,
    createdAt: DateTime,
    paymentPending: z
      .boolean()
      .openapi({ description: 'OPD / walk-in: a charge is not on a paid bill yet (collection waits)' }),
    lines: z.array(
      z.object({
        id: Uuid,
        code: z.string(),
        name: z.string(),
        status: z.enum(['ACTIVE', 'CANCELLED']),
        cancelReason: z.string().nullable(),
        charge: ChargeView.nullable(),
      }),
    ),
    items: z.array(Item),
    samples: z.array(Sample),
    reports: z.array(ReportBrief),
  }),
);
export const OrderSummary = registry.register(
  'LabOrderSummary',
  z.object({
    id: Uuid,
    orderNo: z.string(),
    source: z.enum(['OPD', 'WALK_IN', 'IPD']),
    patient: PatientBrief,
    bed: z.object({ code: z.string(), wardName: z.string() }).nullable(),
    priority: Priority,
    createdAt: DateTime,
    tests: z.array(z.object({ code: z.string(), status: ItemStatus })),
    pending: z.number().int().openapi({ description: 'Tests not yet authorised or closed' }),
  }),
);
export const CreateOrder = z.object({
  patientId: Uuid,
  visitId: Uuid.nullish(),
  priority: Priority.default('ROUTINE'),
  doctorId: Uuid.nullish(),
  referredBy: Optional(120),
  clinicalInfo: z.string().trim().max(1000).default(''),
  condition: z.enum(['PREGNANT']).nullish(),
  codes: z
    .array(Code)
    .min(1, 'Choose at least one test')
    .max(40)
    .transform((v) => [...new Set(v)]),
});
export const OrderListQuery = z.object({
  patientId: Uuid.optional(),
  admissionId: Uuid.optional(),
  visitId: Uuid.optional(),
  source: z.enum(['OPD', 'WALK_IN', 'IPD']).optional(),
  priority: Priority.optional(),
  pending: Bool.openapi({ description: 'Only orders with tests not yet authorised' }),
  wardId: Uuid.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});
export const CancelLine = z.object({ reason: Reason });

export const Collect = z.object({
  patientScan: z
    .string()
    .trim()
    .min(3)
    .max(40)
    .openapi({
      description: 'Scanned wristband (IP no.) or UHID card: must be this patient (PATIENT_MISMATCH)',
    }),
  collectedAt: DateTime.optional(),
  site: Optional(60),
});
export const NotCollected = z.object({ reason: Reason });
export const Receive = z.object({
  sampleNos: z.array(z.string().trim().min(3).max(40)).min(1).max(200),
  expectedSampleNos: z
    .array(z.string().trim().min(3).max(40))
    .max(200)
    .default([])
    .openapi({ description: 'The transport box list: tubes on it but not scanned are reported missing' }),
  transportBox: Optional(40),
  temperatureC: z.number().min(-30).max(50).nullish(),
});
export const ReceiveResult = registry.register(
  'LabReceiveResult',
  z.object({
    received: z.array(z.string()),
    alreadyReceived: z.array(z.string()),
    notCollected: z.array(z.string()),
    unknown: z.array(z.string()),
    missing: z.array(z.string()),
  }),
);
export const Reject = z.object({ reason: RejectReason, note: Optional(300) });
export const Aliquot = z.object({ department: Department });

export const WorklistQuery = z.object({
  department: Department.optional(),
  status: z.enum(['TO_ENTER', 'TO_VERIFY']).default('TO_ENTER'),
  priority: Priority.optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});
export const WorklistRow = registry.register(
  'LabWorklistRow',
  z.object({
    orderId: Uuid,
    orderNo: z.string(),
    priority: Priority,
    patient: PatientBrief,
    sampleNo: z.string().nullable(),
    item: Item,
    previous: z
      .object({ display: z.string(), flag: Flag, at: DateTime })
      .nullable()
      .openapi({ description: 'The patient’s last authorised result of this test' }),
    qcLocked: z.boolean().openapi({ description: 'The result’s analyzer + test is locked by a QC failure' }),
  }),
);
export const EnterResults = z.object({
  entries: z
    .array(
      z.object({
        itemId: Uuid,
        value: Num.nullish(),
        qualifier: z.enum(['<', '>']).nullish(),
        text: Optional(500),
        analyzerId: Uuid.nullish(),
        dilution: z.number().int().min(2).max(1000).nullish(),
        comment: Optional(500),
      }),
    )
    .min(1)
    .max(100),
});
export const EnterResultsResponse = registry.register(
  'LabEnterResults',
  z.object({
    results: z.array(Result),
    critical: z.array(Uuid).openapi({ description: 'Results that are critical: call before authorising' }),
  }),
);
export const ResultIds = z.object({ resultIds: z.array(Uuid).min(1).max(200) });
export const SendBack = z.object({ reason: Reason });
export const Authorise = z.object({
  resultIds: z.array(Uuid).min(1).max(200),
  password: z.string().min(1).max(200).openapi({ description: 'Your own password: the e-sign' }),
});
export const AuthoriseResponse = registry.register(
  'LabAuthorised',
  z.object({
    reports: z.array(
      z.object({ orderId: Uuid, reportId: Uuid, reportNo: z.string(), version: z.number().int() }),
    ),
  }),
);
export const Amend = z.object({
  value: Num.nullish(),
  qualifier: z.enum(['<', '>']).nullish(),
  text: Optional(500),
  comment: Optional(500),
  reason: Reason,
  password: z.string().min(1).max(200),
});
export const AuthoriseQueueRow = registry.register(
  'LabAuthoriseRow',
  z.object({
    orderId: Uuid,
    orderNo: z.string(),
    priority: Priority,
    patient: PatientBrief,
    critical: z.boolean(),
    abnormal: z.boolean(),
    items: z.array(Item),
  }),
);
export const CumulativeQuery = z.object({
  testCodes: z
    .string()
    .trim()
    .max(400)
    .optional()
    .transform((v) =>
      v
        ? v
            .split(',')
            .map((s) => s.trim().toUpperCase())
            .filter(Boolean)
        : [],
    ),
});
export const Cumulative = registry.register(
  'LabCumulative',
  z.object({
    tests: z.array(
      z.object({
        code: z.string(),
        name: z.string(),
        unit: z.string().nullable(),
        points: z.array(
          z.object({
            at: DateTime,
            value: Num.nullable(),
            display: z.string(),
            flag: Flag,
            orderNo: z.string(),
          }),
        ),
      }),
    ),
  }),
);

// ---- critical calls ------------------------------------------------------------------------------------------------
export const CreateCriticalCall = z.object({
  resultId: Uuid,
  informedTo: z.string().trim().min(2).max(120),
  role: z.string().trim().min(2).max(40).openapi({ example: 'Doctor' }),
  phone: Optional(20),
  informedAt: DateTime.optional(),
  readBack: z.literal(true, { message: 'Ask them to read the value back first' }),
  note: Optional(300),
});
export const CriticalCall = registry.register(
  'LabCriticalCall',
  z.object({
    id: Uuid,
    resultId: Uuid,
    detectedAt: DateTime,
    informedTo: z.string(),
    role: z.string(),
    phone: z.string().nullable(),
    informedAt: DateTime,
    minutes: z.number().int().openapi({ description: 'From the result to the call' }),
    readBack: z.boolean(),
    note: z.string().nullable(),
    informedBy: Person,
  }),
);
export const CriticalRow = registry.register(
  'LabCriticalPending',
  z.object({
    resultId: Uuid,
    orderId: Uuid,
    orderNo: z.string(),
    patient: PatientBrief,
    bed: z.object({ code: z.string(), wardName: z.string() }).nullable(),
    doctor: Person.nullable(),
    test: z.object({ code: z.string(), name: z.string() }),
    display: z.string(),
    unit: z.string().nullable(),
    flag: Flag,
    detectedAt: DateTime,
    minutes: z.number().int(),
    escalate: z.boolean().openapi({ description: 'Past lab.criticalEscalationMinutes without a call' }),
  }),
);

// ---- quality control ---------------------------------------------------------------------------------------------
export const QcMaterial = registry.register(
  'LabQcMaterial',
  z.object({
    id: Uuid,
    analyzer: z.object({ id: Uuid, code: z.string(), name: z.string() }),
    test: z.object({ id: Uuid, code: z.string(), name: z.string(), unit: z.string().nullable() }),
    lot: z.string(),
    level: z.number().int(),
    expiry: IsoDate.nullable(),
    mean: Num,
    sd: Num,
    isActive: z.boolean(),
  }),
);
export const CreateQcMaterial = z.object({
  analyzerId: Uuid,
  testId: Uuid,
  lot: z.string().trim().min(1).max(40),
  level: z.number().int().min(1).max(3),
  expiry: IsoDate.nullish(),
  mean: Num,
  sd: Num.positive(),
});
export const UpdateQcMaterial = z.object({
  mean: Num.optional(),
  sd: Num.positive().optional(),
  isActive: z.boolean().optional(),
});
export const QcMaterialQuery = z.object({
  analyzerId: Uuid.optional(),
  testId: Uuid.optional(),
  includeInactive: Bool,
});
export const QcRun = registry.register(
  'LabQcRun',
  z.object({
    id: Uuid,
    materialId: Uuid,
    value: Num,
    z: Num,
    outcome: QcOutcome,
    runAt: DateTime,
    by: Person,
  }),
);
export const CreateQcRun = z.object({ materialId: Uuid, value: Num });
export const QcRunResult = registry.register(
  'LabQcRunResult',
  z.object({
    run: QcRun,
    locked: z.boolean().openapi({ description: 'This analyzer + test is locked now' }),
    unlocked: z.boolean().openapi({ description: 'This passing run released an earlier lock' }),
  }),
);
export const QcRunQuery = z.object({
  materialId: Uuid,
  from: IsoDate.optional(),
  to: IsoDate.optional(),
});
export const QcChart = registry.register(
  'LabQcChart',
  z.object({ material: QcMaterial, runs: z.array(QcRun) }),
);
export const QcLock = registry.register(
  'LabQcLock',
  z.object({
    id: Uuid,
    analyzer: z.object({ id: Uuid, code: z.string(), name: z.string() }),
    test: z.object({ id: Uuid, code: z.string(), name: z.string() }),
    outcome: QcOutcome,
    lockedAt: DateTime,
    action: z.string().nullable(),
    actionBy: Person.nullable(),
    unlockedAt: DateTime.nullable(),
  }),
);
export const QcLockQuery = z.object({ open: Bool });
export const QcAction = z.object({
  action: z.string().trim().min(3).max(500).openapi({ example: 'Recalibrated; new control vial' }),
});

// ---- OpenAPI paths -----------------------------------------------------------------------------------------------
const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });
const pdf = {
  content: { 'application/pdf': { schema: z.string().openapi({ type: 'string', format: 'binary' }) } },
};
type Method = 'get' | 'post' | 'patch';
function path(
  method: Method,
  p: string,
  operationId: string,
  summary: string,
  opts: { request?: Record<string, unknown>; ok: [number, string, z.ZodType | 'pdf']; errors: number[] },
) {
  const [status, description, schema] = opts.ok;
  registry.registerPath({
    method,
    path: p,
    operationId,
    tags: ['lab'],
    security: [{ bearerAuth: [] }],
    summary,
    request: opts.request ?? {},
    responses: {
      [status]: { description, ...(schema === 'pdf' ? pdf : json(schema)) },
      ...problemResponses(...opts.errors),
    },
  });
}
const id = { params: IdParams };
const body = (schema: z.ZodType) => ({ body: json(schema) });
const R = [401, 403];
const W = [400, 401, 403, 404, 409, 422];

path('get', '/lab/tests', 'listLabTests', 'Lab tests with their reference ranges', {
  request: { query: TestListQuery },
  ok: [200, 'Tests', z.array(Test)],
  errors: R,
});
path('post', '/lab/tests', 'createLabTest', 'Add a lab test', {
  request: body(CreateTest),
  ok: [201, 'Created', Test],
  errors: W,
});
path('patch', '/lab/tests/{id}', 'updateLabTest', 'Change a lab test', {
  request: { ...id, ...body(UpdateTest) },
  ok: [200, 'Changed', Test],
  errors: W,
});
path('post', '/lab/tests/{id}/ranges', 'addLabRange', 'Add a reference range to a test', {
  request: { ...id, ...body(CreateRange) },
  ok: [201, 'The test with the new range', Test],
  errors: W,
});
path('patch', '/lab/ranges/{id}', 'updateLabRange', 'Retire or bring back a reference range', {
  request: { ...id, ...body(UpdateRange) },
  ok: [200, 'The test', Test],
  errors: W,
});
path('get', '/lab/panels', 'listLabPanels', 'Lab panels and profiles', {
  request: { query: z.object({ includeInactive: Bool }) },
  ok: [200, 'Panels', z.array(Panel)],
  errors: R,
});
path('post', '/lab/panels', 'createLabPanel', 'Add a panel', {
  request: body(CreatePanel),
  ok: [201, 'Created', Panel],
  errors: W,
});
path('patch', '/lab/panels/{id}', 'updateLabPanel', 'Change a panel', {
  request: { ...id, ...body(UpdatePanel) },
  ok: [200, 'Changed', Panel],
  errors: W,
});
path('get', '/lab/analyzers', 'listLabAnalyzers', 'Lab analyzers with open QC locks', {
  ok: [200, 'Analyzers', z.array(Analyzer)],
  errors: R,
});
path('post', '/lab/analyzers', 'createLabAnalyzer', 'Add an analyzer', {
  request: body(CreateAnalyzer),
  ok: [201, 'Created', Analyzer],
  errors: W,
});
path('patch', '/lab/analyzers/{id}', 'updateLabAnalyzer', 'Change an analyzer', {
  request: { ...id, ...body(UpdateAnalyzer) },
  ok: [200, 'Changed', Analyzer],
  errors: W,
});
path('get', '/lab/catalog', 'labCatalog', 'Tests and panels that can be ordered, with rates', {
  request: { query: CatalogQuery },
  ok: [200, 'Orderable items', z.array(CatalogItem)],
  errors: R,
});

path('get', '/lab/orders', 'listLabOrders', 'Lab orders (collection lists, a patient’s orders)', {
  request: { query: OrderListQuery },
  ok: [200, 'Orders', z.array(OrderSummary)],
  errors: R,
});
path(
  'post',
  '/lab/orders',
  'createLabOrder',
  'Order lab tests (OPD visit or walk-in); OPD charges are added',
  {
    request: body(CreateOrder),
    ok: [201, 'Created', Order],
    errors: W,
  },
);
path('get', '/lab/orders/{id}', 'getLabOrder', 'A lab order with its tests, tubes, results and reports', {
  request: id,
  ok: [200, 'Order', Order],
  errors: [401, 403, 404],
});
path(
  'post',
  '/lab/orders/{id}/lines/{lineId}/cancel',
  'cancelLabOrderLine',
  'Cancel a test / panel not collected yet',
  {
    request: { params: OrderLineParams, ...body(CancelLine) },
    ok: [200, 'Order', Order],
    errors: W,
  },
);
path('post', '/lab/orders/{id}/labels', 'makeLabLabels', 'Group the tests into tubes and number them', {
  request: id,
  ok: [200, 'Order with its tubes', Order],
  errors: W,
});
path(
  'get',
  '/lab/orders/{id}/labels.pdf',
  'labLabelsPdf',
  'Tube labels (barcode) of the tubes not collected yet',
  {
    request: id,
    ok: [200, 'PDF', 'pdf'],
    errors: [401, 403, 404, 409],
  },
);
path('post', '/lab/samples/{id}/collect', 'collectLabSample', 'Collected (patient scan must match)', {
  request: { ...id, ...body(Collect) },
  ok: [200, 'Order', Order],
  errors: W,
});
path('post', '/lab/samples/{id}/not-collected', 'labSampleNotCollected', 'Could not be collected (reason)', {
  request: { ...id, ...body(NotCollected) },
  ok: [200, 'Order', Order],
  errors: W,
});
path('post', '/lab/samples/receive', 'receiveLabSamples', 'Receive scanned tubes in the lab', {
  request: body(Receive),
  ok: [200, 'What happened to each tube', ReceiveResult],
  errors: [400, 401, 403],
});
path('post', '/lab/samples/{id}/reject', 'rejectLabSample', 'Reject a tube; its tests are ordered again', {
  request: { ...id, ...body(Reject) },
  ok: [200, 'Order', Order],
  errors: W,
});
path(
  'post',
  '/lab/samples/{id}/aliquots',
  'aliquotLabSample',
  'Move one department’s tests to an aliquot tube',
  {
    request: { ...id, ...body(Aliquot) },
    ok: [200, 'Order', Order],
    errors: W,
  },
);

path('get', '/lab/worklist', 'labWorklist', 'Bench worklist: tests to enter or to verify', {
  request: { query: WorklistQuery },
  ok: [200, 'Rows', z.array(WorklistRow)],
  errors: R,
});
path('post', '/lab/results', 'enterLabResults', 'Enter results (a repeat entry is a rerun: new version)', {
  request: body(EnterResults),
  ok: [200, 'Entered', EnterResultsResponse],
  errors: W,
});
path('post', '/lab/results/verify', 'verifyLabResults', 'Technical verification', {
  request: body(ResultIds),
  ok: [200, 'Verified', z.array(Result)],
  errors: [...W, 423],
});
path('post', '/lab/results/{id}/send-back', 'sendBackLabResult', 'Send a verified result back to the bench', {
  request: { ...id, ...body(SendBack) },
  ok: [200, 'Back to entered', Result],
  errors: W,
});
path('get', '/lab/authorise-queue', 'labAuthoriseQueue', 'Verified results waiting for the pathologist', {
  request: { query: z.object({ department: Department.optional() }) },
  ok: [200, 'Orders, critical first', z.array(AuthoriseQueueRow)],
  errors: R,
});
path('post', '/lab/results/authorise', 'authoriseLabResults', 'Authorise and sign; the report is issued', {
  request: body(Authorise),
  ok: [200, 'Reports issued', AuthoriseResponse],
  errors: [...W, 423],
});
path(
  'post',
  '/lab/results/{id}/amend',
  'amendLabResult',
  'Amend an authorised result (new version and report)',
  {
    request: { ...id, ...body(Amend) },
    ok: [200, 'Reports issued', AuthoriseResponse],
    errors: [...W, 423],
  },
);
path('get', '/lab/patients/{id}/cumulative', 'labCumulative', 'A patient’s authorised results over time', {
  request: { ...id, query: CumulativeQuery },
  ok: [200, 'Series by test', Cumulative],
  errors: [401, 403, 404],
});
path('post', '/lab/critical-calls', 'logLabCriticalCall', 'Record the call about a critical result', {
  request: body(CreateCriticalCall),
  ok: [201, 'Logged', CriticalCall],
  errors: W,
});
path('get', '/lab/critical', 'labCriticalPending', 'Critical results not called yet', {
  ok: [200, 'Pending, oldest first', z.array(CriticalRow)],
  errors: R,
});
path('get', '/lab/results/{id}/critical-calls', 'labResultCriticalCalls', 'Calls logged for a result', {
  request: id,
  ok: [200, 'Calls', z.array(CriticalCall)],
  errors: [401, 403, 404],
});
path('get', '/lab/reports/{id}/pdf', 'labReportPdf', 'The signed report PDF (that version)', {
  request: id,
  ok: [200, 'PDF', 'pdf'],
  errors: [401, 403, 404],
});

path('get', '/lab/qc/materials', 'listLabQcMaterials', 'Control materials', {
  request: { query: QcMaterialQuery },
  ok: [200, 'Materials', z.array(QcMaterial)],
  errors: R,
});
path('post', '/lab/qc/materials', 'createLabQcMaterial', 'Add a control material (lot, level, mean, SD)', {
  request: body(CreateQcMaterial),
  ok: [201, 'Created', QcMaterial],
  errors: W,
});
path('patch', '/lab/qc/materials/{id}', 'updateLabQcMaterial', 'Change a control material', {
  request: { ...id, ...body(UpdateQcMaterial) },
  ok: [200, 'Changed', QcMaterial],
  errors: W,
});
path('post', '/lab/qc/runs', 'recordLabQcRun', 'Record a control value (Westgard checked; a reject locks)', {
  request: body(CreateQcRun),
  ok: [201, 'Run', QcRunResult],
  errors: W,
});
path('get', '/lab/qc/runs', 'labQcChart', 'Levey-Jennings data of a control', {
  request: { query: QcRunQuery },
  ok: [200, 'Material and runs', QcChart],
  errors: [401, 403, 404],
});
path('get', '/lab/qc/locks', 'listLabQcLocks', 'QC locks', {
  request: { query: QcLockQuery },
  ok: [200, 'Locks', z.array(QcLock)],
  errors: R,
});
path(
  'post',
  '/lab/qc/locks/{id}/action',
  'labQcCorrectiveAction',
  'Record the corrective action of a QC lock',
  {
    request: { ...id, ...body(QcAction) },
    ok: [200, 'Lock', QcLock],
    errors: W,
  },
);
