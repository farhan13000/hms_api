import { z } from 'zod';
import { problemResponses, registry } from '../../lib/openapi.js';

const DateTime = z.string().openapi({ format: 'date-time' });
const IsoDate = z.iso.date().openapi({ description: 'YYYY-MM-DD', example: '2027-01-04' });
const Uuid = z.uuid();
const Text = (max: number) => z.string().trim().max(max);
const Reason = z.string().trim().min(3).max(500);
const Person = z.object({ id: Uuid, name: z.string() });
const Paise = z.number().int().min(0).max(1_000_000_000_00).openapi({ description: 'paise' });
const Code = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9][A-Z0-9-]{0,19}$/, 'Letters, digits and "-" (up to 20)');

export const IdParams = z.object({ id: Uuid });
export const ClearanceParams = z.object({
  id: Uuid,
  item: z.enum(['SUMMARY', 'NURSING', 'PHARMACY', 'REPORTS', 'BILLING', 'TPA']),
});

export const WardType = z.enum(['GENERAL', 'SEMI_PRIVATE', 'PRIVATE', 'ICU', 'NICU', 'HDU', 'ER', 'DAYCARE']);
export const GenderRule = z.enum(['MALE', 'FEMALE', 'MIXED', 'PAEDIATRIC']);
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
export const BedStatus = z.enum(['AVAILABLE', 'RESERVED', 'OCCUPIED', 'CLEANING', 'BLOCKED', 'TEMP_ABSENT']);
export const Equipment = z.enum(['O2', 'SUCTION', 'MONITOR', 'VENT_POINT']);
export const Need = z.enum(['ISOLATION', 'O2', 'SUCTION', 'MONITOR', 'VENT_POINT', 'NEAR_ICU', 'PAEDS']);
export const RequestSource = z.enum(['OPD', 'ER', 'OT', 'DIRECT', 'TRANSFER_IN', 'DAYCARE']);
export const Priority = z.enum(['EMERGENCY', 'URGENT', 'ELECTIVE']);
export const RequestStatus = z.enum(['WAITING', 'RESERVED', 'ADMITTED', 'CANCELLED']);
export const Payer = z.enum(['CASH', 'TPA', 'SCHEME', 'CORPORATE']);
export const AdmissionStatus = z.enum(['ADMITTED', 'DISCHARGE_ADVISED', 'DISCHARGED', 'CANCELLED']);
export const DischargeType = z.enum(['NORMAL', 'LAMA', 'DAMA', 'REFERRED', 'ABSCONDED', 'EXPIRED']);
export const TransferType = z.enum(['BED', 'WARD', 'STEP_UP', 'STEP_DOWN', 'UPGRADE', 'DOWNGRADE']);
export const TransferUrgency = z.enum(['IMMEDIATE', 'TODAY']);
export const TransferStatus = z.enum(['REQUESTED', 'ACCEPTED', 'COMPLETED', 'CANCELLED']);
export const PassType = z.enum(['ATTENDANT', 'VISITOR']);
export const PassStatus = z.enum(['ACTIVE', 'REVOKED', 'EXPIRED']);
export const ChecklistItem = ClearanceParams.shape.item;
export const ChecklistStatus = z.enum(['PENDING', 'DONE', 'NA']);
export const DocumentKind = z.enum([
  'GENERAL_CONSENT',
  'FINANCIAL_CONSENT',
  'PHOTO_ID',
  'UPGRADE_CONSENT',
  'LAMA_FORM',
  'DAMA_FORM',
  'REFERRAL_LETTER',
  'OTHER',
]);

// ---- wards, rooms, beds -----------------------------------------------------------------------------------------
export const CreateWard = registry.register(
  'IpdCreateWard',
  z.object({
    code: Code,
    name: Text(80).min(2),
    block: Text(40).optional(),
    floor: Text(20).optional(),
    departmentId: Uuid.optional().openapi({ description: 'The specialty that mostly uses the ward' }),
    type: WardType,
    genderRule: GenderRule.default('MIXED'),
    acceptanceRequired: z
      .boolean()
      .default(false)
      .openapi({ description: "true: a transfer in waits for the ward's acceptance (ICU)" }),
  }),
);
export const UpdateWard = registry.register(
  'IpdUpdateWard',
  CreateWard.partial()
    .extend({
      block: Text(40).nullable().optional(),
      floor: Text(20).nullable().optional(),
      departmentId: Uuid.nullable().optional(),
      isActive: z.boolean().optional(),
    })
    .refine((v) => Object.values(v).some((x) => x !== undefined), 'Nothing to change'),
);
export const Ward = registry.register(
  'IpdWard',
  z.object({
    id: Uuid,
    code: z.string(),
    name: z.string(),
    block: z.string().nullable(),
    floor: z.string().nullable(),
    departmentId: Uuid.nullable(),
    type: WardType,
    genderRule: GenderRule,
    acceptanceRequired: z.boolean(),
    isActive: z.boolean(),
    bedCount: z.number().int().openapi({ description: 'Active beds' }),
  }),
);

export const CreateRoom = registry.register(
  'IpdCreateRoom',
  z.object({ wardId: Uuid, code: Code, name: Text(80).optional() }),
);
export const UpdateRoom = registry.register(
  'IpdUpdateRoom',
  z
    .object({ code: Code.optional(), name: Text(80).nullable().optional(), isActive: z.boolean().optional() })
    .refine((v) => Object.values(v).some((x) => x !== undefined), 'Nothing to change'),
);
export const Room = registry.register(
  'IpdRoom',
  z.object({ id: Uuid, wardId: Uuid, code: z.string(), name: z.string().nullable(), isActive: z.boolean() }),
);

export const CreateBed = registry.register(
  'IpdCreateBed',
  z.object({
    code: Code.openapi({ example: '4B-12' }),
    wardId: Uuid,
    roomId: Uuid.optional(),
    category: BedCategory,
    tariffClass: Text(40).min(1).openapi({ description: 'Billing charges bed rent by this class (A14)' }),
    equipment: z.array(Equipment).max(4).default([]),
    isolationCapable: z.boolean().default(false),
    isVirtual: z.boolean().default(false).openapi({ description: 'An extra / corridor bed for a surge' }),
  }),
);
export const UpdateBed = registry.register(
  'IpdUpdateBed',
  CreateBed.omit({ wardId: true })
    .partial()
    .extend({ roomId: Uuid.nullable().optional(), isActive: z.boolean().optional() })
    .refine((v) => Object.values(v).some((x) => x !== undefined), 'Nothing to change'),
);
export const Bed = registry.register(
  'IpdBed',
  z.object({
    id: Uuid,
    code: z.string(),
    wardId: Uuid,
    roomId: Uuid.nullable(),
    category: BedCategory,
    tariffClass: z.string(),
    equipment: z.array(z.string()),
    isolationCapable: z.boolean(),
    isVirtual: z.boolean(),
    status: BedStatus,
    statusSince: DateTime,
    currentAdmissionId: Uuid.nullable(),
    blockReason: z.string().nullable(),
    cleaningType: z.enum(['NORMAL', 'TERMINAL']).nullable(),
    cleaningStartedAt: DateTime.nullable(),
    isActive: z.boolean(),
  }),
);
export const MasterListQuery = z.object({
  wardId: Uuid.optional(),
  includeInactive: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});

export const BedStatusAction = registry.register(
  'IpdBedStatusAction',
  z
    .object({
      action: z.enum(['BLOCK', 'UNBLOCK', 'START_CLEANING', 'READY']).openapi({
        description:
          'BLOCK (Available / Cleaning → Blocked, needs a reason) and UNBLOCK (→ Available) need ipd.bed.manage; ' +
          'START_CLEANING (housekeeping started) and READY (Cleaning → Available) need ipd.bed.status',
      }),
      reason: Reason.optional(),
    })
    .refine((v) => v.action !== 'BLOCK' || !!v.reason, { message: 'A reason is required', path: ['reason'] }),
);

// ---- bed board --------------------------------------------------------------------------------------------------
export const BoardQuery = z.object({
  block: Text(40).optional(),
  wardId: Uuid.optional(),
  category: BedCategory.optional(),
  status: BedStatus.optional(),
});
const PatientBrief = z.object({
  id: Uuid,
  uhid: z.string(),
  fullName: z.string(),
  gender: z.string(),
  ageYears: z.number().int().nullable(),
});
const WardRef = z.object({ id: Uuid, code: z.string(), name: z.string() });
export const BoardBed = registry.register(
  'IpdBoardBed',
  Bed.extend({
    ward: WardRef.extend({ block: z.string().nullable(), floor: z.string().nullable(), type: WardType }),
    roomCode: z.string().nullable(),
    occupant: z
      .object({
        admissionId: Uuid,
        ipNo: z.string(),
        patient: PatientBrief,
        admittedAt: DateTime,
        status: AdmissionStatus,
        expectedDischargeDate: IsoDate.nullable(),
        mlc: z.boolean(),
      })
      .nullable(),
    reservation: z
      .object({
        id: Uuid,
        holdUntil: DateTime,
        requestId: Uuid.nullable(),
        transferId: Uuid.nullable(),
        patient: PatientBrief.nullable(),
      })
      .nullable(),
    flags: z.object({
      cleaningOverdue: z.boolean().openapi({ description: 'Cleaning longer than ipd.cleaningTargetMinutes' }),
      absenceOverdue: z
        .boolean()
        .openapi({ description: 'Temporary absence longer than ipd.tempAbsenceMaxHours' }),
    }),
  }),
);
const StatusCounts = z.object({
  total: z.number().int(),
  AVAILABLE: z.number().int(),
  RESERVED: z.number().int(),
  OCCUPIED: z.number().int(),
  CLEANING: z.number().int(),
  BLOCKED: z.number().int(),
  TEMP_ABSENT: z.number().int(),
});
export const Board = registry.register(
  'IpdBedBoard',
  z.object({
    beds: z.array(BoardBed),
    summary: z.array(StatusCounts.extend({ category: BedCategory })),
    totals: StatusCounts.extend({ virtual: z.number().int().openapi({ description: 'Extra beds in use' }) }),
    waitlist: z.object({ EMERGENCY: z.number().int(), URGENT: z.number().int(), ELECTIVE: z.number().int() }),
    generatedAt: DateTime,
  }),
);

// ---- admission requests -----------------------------------------------------------------------------------------
export const CreateRequest = registry.register(
  'IpdCreateAdmissionRequest',
  z.object({
    patientId: Uuid,
    source: RequestSource,
    sourceRef: Uuid.optional().openapi({ description: 'OPD: the visit id' }),
    doctorId: Uuid.openapi({ description: 'Admitting consultant; the department comes from the doctor' }),
    bedCategory: BedCategory,
    needs: z.array(Need).max(7).default([]),
    priority: Priority,
    plannedAt: DateTime.pipe(z.coerce.date()).optional().openapi({ description: 'Planned admission time' }),
    expectedStayDays: z.number().int().min(1).max(365).optional(),
    estimate: Paise.optional(),
    deposit: Paise.optional().openapi({ description: 'Deposit to ask for (collected in billing from A14)' }),
    clinicalNote: Text(300).default(''),
  }),
);
export const RequestListQuery = z.object({
  status: z.enum(['OPEN', 'WAITING', 'RESERVED', 'ADMITTED', 'CANCELLED']).default('OPEN'),
  priority: Priority.optional(),
  patientId: Uuid.optional(),
});
export const ReserveBed = registry.register('IpdReserveBed', z.object({ bedId: Uuid }));
export const CancelBody = registry.register('IpdCancel', z.object({ reason: Reason }));
const ReservationRef = z.object({ id: Uuid, bedId: Uuid, bedCode: z.string(), holdUntil: DateTime });
export const AdmissionRequest = registry.register(
  'IpdAdmissionRequest',
  z.object({
    id: Uuid,
    patient: PatientBrief,
    source: RequestSource,
    sourceRef: Uuid.nullable(),
    doctor: Person,
    department: Person,
    bedCategory: BedCategory,
    needs: z.array(z.string()),
    priority: Priority,
    plannedAt: DateTime.nullable(),
    expectedStayDays: z.number().int().nullable(),
    estimate: z.number().int().nullable(),
    deposit: z.number().int().nullable(),
    clinicalNote: z.string(),
    status: RequestStatus,
    cancelReason: z.string().nullable(),
    waitingMinutes: z.number().int(),
    score: z.number().int().openapi({ description: 'Waitlist order: higher = sooner' }),
    reservation: ReservationRef.nullable(),
    requestedBy: Person,
    createdAt: DateTime,
  }),
);
export const BedSuggestions = registry.register(
  'IpdBedSuggestions',
  z.object({
    items: z.array(
      z.object({
        bed: z.object({ id: Uuid, code: z.string(), category: BedCategory, isVirtual: z.boolean() }),
        ward: WardRef,
        score: z.number().int(),
        reasons: z.array(z.string()),
      }),
    ),
  }),
);

// ---- admissions -------------------------------------------------------------------------------------------------
export const Admit = registry.register(
  'IpdAdmit',
  z.object({
    requestId: Uuid,
    bedId: Uuid,
    payer: Payer,
    preauthRef: Text(60).optional(),
    provisionalDiagnosis: Text(300).optional(),
    expectedDischargeDate: IsoDate.optional(),
    deposit: Paise.optional().openapi({ description: 'Overrides the request deposit (collected from A14)' }),
    genderOverrideReason: Reason.optional().openapi({
      description: "Admit against the ward's gender rule (ipd.gender.override)",
    }),
  }),
);
export const AdmissionListQuery = z.object({
  status: z.enum(['ACTIVE', 'ADMITTED', 'DISCHARGE_ADVISED', 'DISCHARGED', 'CANCELLED']).default('ACTIVE'),
  wardId: Uuid.optional(),
  patientId: Uuid.optional(),
  ipNo: Text(30).optional(),
  doctorId: Uuid.optional().openapi({
    description: 'The admitting doctor\'s patients (a doctor\'s "my patients")',
  }),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
});
export const UpdateAdmission = registry.register(
  'IpdUpdateAdmission',
  z
    .object({
      expectedDischargeDate: IsoDate.nullable().optional(),
      provisionalDiagnosis: Text(300).optional(),
      preauthRef: Text(60).nullable().optional(),
    })
    .refine((v) => Object.values(v).some((x) => x !== undefined), 'Nothing to change'),
);
const BedRef = z.object({ id: Uuid, code: z.string(), ward: WardRef });
export const AdmissionSummary = registry.register(
  'IpdAdmissionSummary',
  z.object({
    id: Uuid,
    ipNo: z.string(),
    patient: PatientBrief,
    status: AdmissionStatus,
    bed: BedRef.nullable(),
    bedStatus: BedStatus.nullable().openapi({
      description: 'TEMP_ABSENT while the patient is away (OT, cath lab)',
    }),
    doctor: Person,
    department: Person,
    priority: Priority,
    payer: Payer,
    mlc: z.boolean(),
    admittedAt: DateTime,
    expectedDischargeDate: IsoDate.nullable(),
    dischargeAdvisedAt: DateTime.nullable(),
    dischargeType: DischargeType.nullable(),
    dischargedAt: DateTime.nullable(),
  }),
);
export const AdmissionList = registry.register(
  'IpdAdmissionList',
  z.object({
    items: z.array(AdmissionSummary),
    total: z.number().int(),
    page: z.number().int(),
    pageSize: z.number().int(),
  }),
);
export const Transfer = registry.register(
  'IpdTransfer',
  z.object({
    id: Uuid,
    transferNo: z.string(),
    admissionId: Uuid,
    type: TransferType,
    urgency: TransferUrgency,
    reason: z.string(),
    fromBed: z.object({ id: Uuid, code: z.string() }),
    toWard: WardRef,
    toBed: z.object({ id: Uuid, code: z.string() }).nullable(),
    status: TransferStatus,
    requestedBy: Person,
    requestedAt: DateTime,
    acceptedBy: Person.nullable(),
    acceptedAt: DateTime.nullable(),
    acceptOverrideReason: z.string().nullable(),
    handover: z.record(z.string(), z.unknown()).nullable(),
    completedAt: DateTime.nullable(),
    cancelReason: z.string().nullable(),
  }),
);
export const Pass = registry.register(
  'IpdPass',
  z.object({
    id: Uuid,
    passNo: z.string(),
    admissionId: Uuid,
    type: PassType,
    name: z.string(),
    relation: z.string(),
    mobile: z.string(),
    status: PassStatus,
    validFrom: DateTime,
    validTo: DateTime.nullable(),
    qr: z.string().openapi({ description: 'Print as a QR code; the gate scans it' }),
    revokedReason: z.string().nullable(),
  }),
);
export const ChecklistRow = registry.register(
  'IpdChecklistItem',
  z.object({
    item: ChecklistItem,
    mandatory: z.boolean(),
    status: ChecklistStatus,
    note: z.string().nullable(),
    doneBy: Person.nullable(),
    doneAt: DateTime.nullable(),
  }),
);
export const Document = registry.register(
  'IpdDocument',
  z.object({
    id: Uuid,
    kind: DocumentKind,
    contentType: z.string(),
    size: z.number().int(),
    uploadedBy: Person,
    createdAt: DateTime,
    url: z.string().openapi({ description: 'Signed download link (5 minutes)' }),
  }),
);
export const AdmissionDetail = registry.register(
  'IpdAdmissionDetail',
  AdmissionSummary.extend({
    source: RequestSource,
    sourceRef: Uuid.nullable(),
    requestId: Uuid.nullable(),
    preauthRef: z.string().nullable(),
    needs: z.array(z.string()),
    provisionalDiagnosis: z.string(),
    estimate: z.number().int().nullable(),
    deposit: z.number().int().nullable(),
    genderOverrideReason: z.string().nullable(),
    dischargePlannedAt: DateTime.nullable(),
    dischargeDetails: z.record(z.string(), z.unknown()).nullable(),
    cancelReason: z.string().nullable(),
    admittedBy: Person,
    bedTimeline: z.array(
      z.object({
        bedId: Uuid,
        bedCode: z.string(),
        ward: WardRef,
        category: BedCategory,
        tariffClass: z.string(),
        reason: z.enum(['ADMIT', 'TRANSFER', 'UPGRADE', 'DOWNGRADE']),
        fromAt: DateTime,
        toAt: DateTime.nullable(),
      }),
    ),
    transfers: z.array(Transfer),
    passes: z.array(Pass),
    checklist: z.array(ChecklistRow),
    documents: z.array(Document),
  }),
);
export const DocumentQuery = z.object({ kind: DocumentKind });

// ---- transfers --------------------------------------------------------------------------------------------------
export const CreateTransfer = registry.register(
  'IpdCreateTransfer',
  z.object({
    type: TransferType,
    urgency: TransferUrgency.default('TODAY'),
    reason: Reason,
    toWardId: Uuid,
    toBedId: Uuid.optional().openapi({ description: 'Reserves this bed now (it must be Available)' }),
  }),
);
export const TransferListQuery = z.object({ toWardId: Uuid.optional() });
export const AcceptTransfer = registry.register(
  'IpdAcceptTransfer',
  z.object({
    toBedId: Uuid.optional().openapi({ description: 'The receiving ward picks (or changes) the bed' }),
  }),
);
export const Handover = z.object({
  sbar: z
    .string()
    .trim()
    .max(2000)
    .openapi({ description: 'Situation, background, assessment, recommendation' }),
  pendingMeds: z.boolean(),
  linesDrains: z.boolean(),
  belongings: z.boolean(),
  reports: z.boolean(),
});
export const CompleteTransfer = registry.register(
  'IpdCompleteTransfer',
  z.object({
    toBedId: Uuid.optional(),
    handover: Handover,
    overrideReason: Reason.optional().openapi({
      description: 'Complete without the receiving ward accepting (ipd.transfer.override)',
    }),
  }),
);

export const ChangeDoctor = registry.register(
  'IpdChangeDoctor',
  z.object({ doctorId: Uuid, reason: Reason }),
);

// ---- temporary absence ------------------------------------------------------------------------------------------
export const TempAbsence = registry.register(
  'IpdTemporaryAbsence',
  z.object({ reason: Reason.openapi({ example: 'Cath lab: angiography' }) }),
);

// ---- passes -----------------------------------------------------------------------------------------------------
export const CreatePass = registry.register(
  'IpdCreatePass',
  z.object({
    type: PassType.default('ATTENDANT'),
    name: Text(80).min(2),
    relation: Text(40).min(2),
    mobile: z
      .string()
      .trim()
      .regex(/^[6-9]\d{9}$/, 'A 10-digit Indian mobile number'),
  }),
);
export const ScanPass = registry.register(
  'IpdScanPass',
  z.object({ qr: z.string().trim().min(10).max(200), direction: z.enum(['IN', 'OUT']) }),
);
export const ScanResult = registry.register(
  'IpdScanResult',
  z.object({
    allowed: z.literal(true),
    direction: z.enum(['IN', 'OUT']),
    pass: z.object({ passNo: z.string(), type: PassType, name: z.string(), relation: z.string() }),
    patient: z.object({ uhid: z.string(), fullName: z.string() }),
    bed: z.object({ code: z.string(), ward: WardRef }).nullable(),
  }),
);
export const GateLogQuery = z.object({
  admissionId: Uuid.optional(),
  date: IsoDate.optional().openapi({ description: 'IST day; default today' }),
});
export const GateLog = registry.register(
  'IpdGateLog',
  z.object({
    items: z.array(
      z.object({
        id: Uuid,
        at: DateTime,
        direction: z.enum(['IN', 'OUT']),
        allowed: z.boolean(),
        refusal: z.string().nullable(),
        passNo: z.string().nullable(),
        name: z.string().nullable(),
        admissionId: Uuid.nullable(),
        by: Person,
      }),
    ),
  }),
);

// ---- discharge --------------------------------------------------------------------------------------------------
export const DischargeAdvice = registry.register(
  'IpdDischargeAdvice',
  z.object({ plannedAt: DateTime.pipe(z.coerce.date()).optional() }),
);
export const Clearance = registry.register(
  'IpdClearance',
  z.object({ status: z.enum(['DONE', 'NA']), note: Text(300).optional() }),
);
export const Discharge = registry.register(
  'IpdDischarge',
  z.object({
    type: DischargeType,
    note: Text(500).optional(),
    witnessName: Text(80).min(2).optional().openapi({ description: 'LAMA / DAMA: required' }),
    witnessRelation: Text(40).optional(),
    referredTo: Text(120).min(2).optional().openapi({ description: 'REFERRED: required' }),
    causeOfDeath: Text(300).min(3).optional().openapi({ description: 'EXPIRED: required' }),
    deathAt: DateTime.pipe(z.coerce.date()).optional().openapi({ description: 'EXPIRED: required' }),
  }),
);
export const DischargeListQuery = z.object({ wardId: Uuid.optional() });
export const DischargeCockpit = registry.register(
  'IpdDischargeCockpit',
  z.object({
    items: z.array(
      AdmissionSummary.extend({
        checklist: z.array(ChecklistRow),
        pendingMandatory: z.number().int(),
        advisedMinutesAgo: z.number().int(),
      }),
    ),
  }),
);

// ---- OpenAPI paths ----------------------------------------------------------------------------------------------
const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });
const auth = [{ bearerAuth: [] }];
const tags = ['ipd'];
function path(
  method: 'get' | 'post' | 'patch',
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
const body = (schema: z.ZodType) => ({ body: json(schema) });
const id = { params: IdParams };

// wards / rooms / beds
path('get', '/ipd/wards', 'listIpdWards', 'Wards (ipd.view)', {
  request: { query: MasterListQuery.omit({ wardId: true }) },
  ok: [200, 'Wards', z.object({ items: z.array(Ward) })],
  errors: [401, 403, 422],
});
path('post', '/ipd/wards', 'createIpdWard', 'Add a ward (ipd.master.manage)', {
  description: '409 WARD_CODE_TAKEN; 422 DEPARTMENT_NOT_FOUND.',
  request: body(CreateWard),
  ok: [201, 'Created', Ward],
  errors: [401, 403, 409, 422],
});
path('patch', '/ipd/wards/{id}', 'updateIpdWard', 'Change or retire a ward (ipd.master.manage)', {
  description: '409 WARD_CODE_TAKEN; 409 WARD_IN_USE when retiring a ward with an occupied or reserved bed.',
  request: { ...id, ...body(UpdateWard) },
  ok: [200, 'Updated', Ward],
  errors: [401, 403, 404, 409, 422],
});
path('get', '/ipd/rooms', 'listIpdRooms', 'Rooms (ipd.view)', {
  request: { query: MasterListQuery },
  ok: [200, 'Rooms', z.object({ items: z.array(Room) })],
  errors: [401, 403, 422],
});
path('post', '/ipd/rooms', 'createIpdRoom', 'Add a room to a ward (ipd.master.manage)', {
  description: '409 ROOM_CODE_TAKEN within the ward; 422 WARD_NOT_FOUND.',
  request: body(CreateRoom),
  ok: [201, 'Created', Room],
  errors: [401, 403, 409, 422],
});
path('patch', '/ipd/rooms/{id}', 'updateIpdRoom', 'Change or retire a room (ipd.master.manage)', {
  request: { ...id, ...body(UpdateRoom) },
  ok: [200, 'Updated', Room],
  errors: [401, 403, 404, 409, 422],
});
path('get', '/ipd/beds', 'listIpdBeds', 'Beds (ipd.view)', {
  request: { query: MasterListQuery },
  ok: [200, 'Beds', z.object({ items: z.array(Bed) })],
  errors: [401, 403, 422],
});
path('post', '/ipd/beds', 'createIpdBed', 'Add a bed (ipd.master.manage)', {
  description: '409 BED_CODE_TAKEN; 422 WARD_NOT_FOUND / ROOM_NOT_FOUND (the room must be in the ward).',
  request: body(CreateBed),
  ok: [201, 'Created', Bed],
  errors: [401, 403, 409, 422],
});
path('patch', '/ipd/beds/{id}', 'updateIpdBed', 'Change or retire a bed (ipd.master.manage)', {
  description: '409 BED_IN_USE when retiring an occupied or reserved bed.',
  request: { ...id, ...body(UpdateBed) },
  ok: [200, 'Updated', Bed],
  errors: [401, 403, 404, 409, 422],
});
path(
  'patch',
  '/ipd/beds/{id}/status',
  'setIpdBedStatus',
  'Block, unblock, start cleaning or mark a bed ready',
  {
    description:
      'Every change is logged. 409 INVALID_STATE for a change the bed state machine does not allow (e.g. blocking an ' +
      'occupied bed). Permission depends on the action (see the body).',
    request: { ...id, ...body(BedStatusAction) },
    ok: [200, 'The bed', Bed],
    errors: [401, 403, 404, 409, 422],
  },
);
path(
  'get',
  '/ipd/beds/board',
  'getIpdBedBoard',
  'Live bed board with summary and waitlist counts (ipd.view)',
  {
    description: 'Expired reservations are released first. W10 polls this every 15 s.',
    request: { query: BoardQuery },
    ok: [200, 'Board', Board],
    errors: [401, 403, 422],
  },
);

// requests
path('post', '/ipd/admission-requests', 'createIpdAdmissionRequest', 'Raise an admission request', {
  description:
    'ipd.request.create. 409 ACTIVE_REQUEST_EXISTS (one open request per patient); 409 ACTIVE_ADMISSION_EXISTS; ' +
    '404 PATIENT_NOT_FOUND / 409 PATIENT_MERGED / 423 PATIENT_BLOCKED; 422 DOCTOR_NOT_FOUND.',
  request: body(CreateRequest),
  ok: [201, 'Created', AdmissionRequest],
  errors: [401, 403, 404, 409, 422, 423],
});
path('get', '/ipd/admission-requests', 'listIpdAdmissionRequests', 'Admission waitlist (ipd.view)', {
  description: 'OPEN (default) = waiting + reserved, in waitlist order (priority, then longest waiting).',
  request: { query: RequestListQuery },
  ok: [200, 'Requests', z.object({ items: z.array(AdmissionRequest) })],
  errors: [401, 403, 422],
});
path('get', '/ipd/admission-requests/{id}', 'getIpdAdmissionRequest', 'One admission request (ipd.view)', {
  request: id,
  ok: [200, 'Request', AdmissionRequest],
  errors: [401, 403, 404],
});
path(
  'get',
  '/ipd/admission-requests/{id}/bed-suggestions',
  'suggestIpdBeds',
  'Top 5 free beds for a request',
  {
    description:
      'ipd.view. Same category; equipment, isolation, specialty ward and gender rule raise the score.',
    request: id,
    ok: [200, 'Suggestions', BedSuggestions],
    errors: [401, 403, 404],
  },
);
path('post', '/ipd/admission-requests/{id}/reserve', 'reserveIpdBed', 'Hold a bed for the request', {
  description:
    'ipd.request.create. The hold ends ipd.reservationHoldHours after the planned time (or now). A new reservation ' +
    'replaces the old one. 409 BED_NOT_AVAILABLE (with suggestions); 423 BED_BLOCKED; 409 INVALID_STATE.',
  request: { ...id, ...body(ReserveBed) },
  ok: [200, 'Request', AdmissionRequest],
  errors: [401, 403, 404, 409, 422, 423],
});
path('post', '/ipd/admission-requests/{id}/cancel', 'cancelIpdAdmissionRequest', 'Cancel a request', {
  description: 'ipd.request.create. Frees a reserved bed. 409 INVALID_STATE once admitted or cancelled.',
  request: { ...id, ...body(CancelBody) },
  ok: [200, 'Request', AdmissionRequest],
  errors: [401, 403, 404, 409, 422],
});

// admissions
path(
  'post',
  '/ipd/admissions',
  'admitIpdPatient',
  'Admit: allocate the bed and open the IP episode (ipd.admit)',
  {
    description:
      'Gives an IP number. The bed must be Available or reserved for this request: 409 BED_NOT_AVAILABLE (with ' +
      'suggestions) if someone else got it first, 423 BED_BLOCKED. 409 ACTIVE_ADMISSION_EXISTS. 422 GENDER_RULE ' +
      'unless genderOverrideReason and ipd.gender.override. An emergency is never held for a deposit (BR-03).',
    request: body(Admit),
    ok: [201, 'Admission', AdmissionDetail],
    errors: [401, 403, 404, 409, 422, 423],
  },
);
path('get', '/ipd/admissions', 'listIpdAdmissions', 'Admissions (ipd.view)', {
  description: 'ACTIVE (default) = admitted + discharge advised.',
  request: { query: AdmissionListQuery },
  ok: [200, 'Admissions', AdmissionList],
  errors: [401, 403, 422],
});
path(
  'get',
  '/ipd/admissions/{id}',
  'getIpdAdmission',
  'An admission with bed timeline, transfers, passes, checklist',
  {
    request: id,
    ok: [200, 'Admission', AdmissionDetail],
    errors: [401, 403, 404],
  },
);
path(
  'patch',
  '/ipd/admissions/{id}',
  'updateIpdAdmission',
  'Change EDD, provisional diagnosis or pre-auth ref',
  {
    description: 'ipd.edd.update. 409 INVALID_STATE after discharge.',
    request: { ...id, ...body(UpdateAdmission) },
    ok: [200, 'Admission', AdmissionDetail],
    errors: [401, 403, 404, 409, 422],
  },
);
path(
  'post',
  '/ipd/admissions/{id}/cancel',
  'cancelIpdAdmission',
  'Cancel an admission made in error (ipd.admit)',
  {
    description: 'Only before any transfer: the bed goes to cleaning. 409 INVALID_STATE otherwise.',
    request: { ...id, ...body(CancelBody) },
    ok: [200, 'Admission', AdmissionDetail],
    errors: [401, 403, 404, 409, 422],
  },
);
registry.registerPath({
  method: 'post',
  path: '/ipd/admissions/{id}/documents',
  operationId: 'uploadIpdDocument',
  tags,
  security: auth,
  summary: 'Upload a signed consent or form (PDF / JPEG / PNG, up to 5 MB)',
  description:
    'ipd.admit, ipd.discharge or ipd.transfer. Send the file as the raw body with its Content-Type. ' +
    '415 FILE_TYPE_NOT_ALLOWED; 413 PAYLOAD_TOO_LARGE.',
  request: {
    params: IdParams,
    query: DocumentQuery,
    body: {
      content: {
        'application/pdf': { schema: z.string().openapi({ type: 'string', format: 'binary' }) },
        'image/jpeg': { schema: z.string().openapi({ type: 'string', format: 'binary' }) },
        'image/png': { schema: z.string().openapi({ type: 'string', format: 'binary' }) },
      },
    },
  },
  responses: {
    201: { description: 'Stored', ...json(Document) },
    ...problemResponses(401, 403, 404, 413, 415, 422),
  },
});

// transfers
path(
  'post',
  '/ipd/admissions/{id}/transfers',
  'requestIpdTransfer',
  'Request a bed / ward transfer (ipd.transfer)',
  {
    description:
      '409 TRANSFER_OPEN (one open transfer per admission); 409 PATIENT_AWAY while temporarily absent; ' +
      '409 BED_NOT_AVAILABLE for a chosen bed that is not free; 409 INVALID_STATE after discharge.',
    request: { ...id, ...body(CreateTransfer) },
    ok: [201, 'Transfer', Transfer],
    errors: [401, 403, 404, 409, 422, 423],
  },
);
path('get', '/ipd/transfers', 'listIpdTransfers', 'Open transfers, e.g. into a ward (ipd.view)', {
  request: { query: TransferListQuery },
  ok: [200, 'Transfers', z.object({ items: z.array(Transfer) })],
  errors: [401, 403, 422],
});
path(
  'post',
  '/ipd/transfers/{id}/accept',
  'acceptIpdTransfer',
  'Receiving ward accepts (ipd.transfer.accept)',
  {
    request: { ...id, ...body(AcceptTransfer) },
    ok: [200, 'Transfer', Transfer],
    errors: [401, 403, 404, 409, 422, 423],
  },
);
path('post', '/ipd/transfers/{id}/complete', 'completeIpdTransfer', 'Move the patient (ipd.transfer)', {
  description:
    'Old bed → cleaning, new bed → occupied, the bed timeline gets a new row. 422 TRANSFER_NOT_ACCEPTED for a ward ' +
    'that needs acceptance (unless overrideReason with ipd.transfer.override); 422 HANDOVER_INCOMPLETE unless every ' +
    'handover box is ticked and the SBAR note written; 422 FORM_REQUIRED for an upgrade without UPGRADE_CONSENT; ' +
    '422 BED_REQUIRED without a target bed.',
  request: { ...id, ...body(CompleteTransfer) },
  ok: [200, 'Transfer', Transfer],
  errors: [401, 403, 404, 409, 422, 423],
});
path('post', '/ipd/transfers/{id}/cancel', 'cancelIpdTransfer', 'Cancel an open transfer (ipd.transfer)', {
  request: { ...id, ...body(CancelBody) },
  ok: [200, 'Transfer', Transfer],
  errors: [401, 403, 404, 409, 422],
});

path(
  'post',
  '/ipd/admissions/{id}/change-doctor',
  'changeIpdDoctor',
  'Hand the patient to another consultant',
  {
    description:
      'ipd.transfer. The department follows the new doctor; the reason and the previous doctor are kept in the audit ' +
      'trail. 422 DOCTOR_NOT_FOUND; 422 SAME_DOCTOR; 409 INVALID_STATE after discharge.',
    request: { ...id, ...body(ChangeDoctor) },
    ok: [200, 'Admission', AdmissionDetail],
    errors: [401, 403, 404, 409, 422],
  },
);

// temporary absence
path(
  'post',
  '/ipd/admissions/{id}/temporary-absence',
  'startIpdTempAbsence',
  'Patient leaves for OT / cath lab',
  {
    description:
      'ipd.transfer. The bed is held (TEMP_ABSENT, BR-11). 409 INVALID_STATE unless the bed is occupied.',
    request: { ...id, ...body(TempAbsence) },
    ok: [200, 'The bed', Bed],
    errors: [401, 403, 404, 409, 422],
  },
);
path(
  'post',
  '/ipd/admissions/{id}/return',
  'endIpdTempAbsence',
  'Patient is back in the bed (ipd.transfer)',
  {
    request: id,
    ok: [200, 'The bed', Bed],
    errors: [401, 403, 404, 409],
  },
);

// passes
path(
  'post',
  '/ipd/admissions/{id}/passes',
  'issueIpdPass',
  'Issue an attendant / visitor pass (ipd.pass.manage)',
  {
    description:
      '422 PASS_LIMIT when the ward type already has ipd.attendantLimits active attendant passes. A visitor pass ' +
      'ends at midnight IST. 409 INVALID_STATE after discharge.',
    request: { ...id, ...body(CreatePass) },
    ok: [201, 'Pass', Pass],
    errors: [401, 403, 404, 409, 422],
  },
);
path('post', '/ipd/passes/{id}/revoke', 'revokeIpdPass', 'Revoke a pass (ipd.pass.manage)', {
  request: { ...id, ...body(CancelBody) },
  ok: [200, 'Pass', Pass],
  errors: [401, 403, 404, 409, 422],
});
path('post', '/ipd/passes/scan', 'scanIpdPass', 'Gate scan of a pass QR (ipd.pass.manage)', {
  description:
    'Every scan is logged, refused ones too. 422 PASS_INVALID (unknown, revoked, expired or not yet valid); ' +
    '422 OUTSIDE_VISITING_HOURS for a visitor going in to an ICU-type ward outside ipd.icuVisitingHours.',
  request: body(ScanPass),
  ok: [200, 'Allowed', ScanResult],
  errors: [401, 403, 422],
});
path('get', '/ipd/gate-log', 'listIpdGateLog', 'Gate scans of a day or an admission (ipd.view)', {
  request: { query: GateLogQuery },
  ok: [200, 'Scans, newest first', GateLog],
  errors: [401, 403, 422],
});

// discharge
path(
  'post',
  '/ipd/admissions/{id}/discharge-advice',
  'adviseIpdDischarge',
  'Advise discharge (ipd.discharge.advise)',
  {
    description:
      'Status DISCHARGE_ADVISED; the clearance checklist is created from ipd.dischargeChecklist (TPA only for a ' +
      'non-cash payer). 409 INVALID_STATE unless admitted.',
    request: { ...id, ...body(DischargeAdvice) },
    ok: [200, 'Admission', AdmissionDetail],
    errors: [401, 403, 404, 409, 422],
  },
);
path('post', '/ipd/admissions/{id}/discharge-advice/cancel', 'cancelIpdDischargeAdvice', 'Patient worsened', {
  description: 'ipd.discharge.advise. Back to ADMITTED; the checklist is cleared.',
  request: { ...id, ...body(CancelBody) },
  ok: [200, 'Admission', AdmissionDetail],
  errors: [401, 403, 404, 409, 422],
});
path('post', '/ipd/admissions/{id}/clearances/{item}', 'clearIpdDischargeItem', 'Clear a checklist item', {
  description:
    'ipd.discharge.clear. NA only for an item that is not mandatory (422 ITEM_MANDATORY). 404 ITEM_NOT_FOUND when the ' +
    'item is not on this checklist.',
  request: { params: ClearanceParams, ...body(Clearance) },
  ok: [200, 'Item', ChecklistRow],
  errors: [401, 403, 404, 409, 422],
});
path(
  'get',
  '/ipd/discharges',
  'listIpdDischarges',
  'Discharge cockpit: advised patients and their clearances',
  {
    request: { query: DischargeListQuery },
    ok: [200, 'Oldest advice first', DischargeCockpit],
    errors: [401, 403, 422],
  },
);
path('post', '/ipd/admissions/{id}/discharge', 'dischargeIpdPatient', 'Discharge (ipd.discharge)', {
  description:
    'NORMAL / REFERRED: discharge must be advised and every mandatory item Done (422 CLEARANCE_PENDING, errors[] ' +
    'lists them); REFERRED needs referredTo. LAMA / DAMA: the signed form uploaded and a witness (422 FORM_REQUIRED). ' +
    'EXPIRED: cause and time of death; the patient record becomes deceased and the bed gets terminal cleaning. The ' +
    'bed goes to cleaning, passes expire, open transfers and reservations are released.',
  request: { ...id, ...body(Discharge) },
  ok: [200, 'Admission', AdmissionDetail],
  errors: [401, 403, 404, 409, 422],
});
