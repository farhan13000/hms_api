// Inpatient EMR (A12): request / response schemas and OpenAPI paths for doctor orders, IP notes, the discharge
// summary and the death record.
import { z } from 'zod';
import { problemResponses, registry } from '../../lib/openapi.js';
import { parseOrderFrequency } from '../nursing/rules.js';
import { DocStatus, Route, Timing } from './schemas.js';

const DateTime = z.string().openapi({ format: 'date-time' });
const IsoDate = z.iso.date().openapi({ description: 'YYYY-MM-DD', example: '2027-01-04' });
const Uuid = z.uuid();
const Text = (max: number) => z.string().trim().max(max);
const Person = z.object({ id: Uuid, name: z.string() });
const Reason = z.string().trim().min(3, 'Give a reason (at least 3 characters)').max(500);
const Icd10 = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z][0-9]{2}(\.[0-9A-Z]{1,4})?$/, 'An ICD-10 code such as J18.9')
  .openapi({ example: 'J18.9' });

export const AdmissionParams = z.object({ admissionId: Uuid });
export const IdParams = z.object({ id: Uuid });

// ---- orders -----------------------------------------------------------------------------------------------------
export const OrderCategory = z.enum(['MEDICATION', 'LAB', 'RADIOLOGY', 'PROCEDURE', 'DIET', 'NURSING']);
export const OrderPriority = z.enum(['ROUTINE', 'URGENT', 'STAT']);
export const OrderStatus = z.enum(['ACTIVE', 'COMPLETED', 'CANCELLED', 'DISCONTINUED']);

const Frequency = z
  .string()
  .trim()
  .min(1)
  .max(20)
  .refine((v) => parseOrderFrequency(v) !== null, {
    message: 'Write the frequency like 1-0-1, BD, TDS, Q6H, STAT or SOS',
  })
  .openapi({ example: '1-0-1' });

const MedicationFields = z.object({
  stockItemId: Uuid.nullable()
    .optional()
    .transform((v) => v ?? null)
    .openapi({ description: 'The formulary item; null for a drug typed as free text' }),
  drugName: Text(200).min(1),
  genericName: Text(200).min(1),
  dose: z.number().positive().max(100_000).openapi({ description: 'Per administration (per slot unit)' }),
  doseUnit: Text(20).min(1).openapi({ example: 'mg' }),
  route: Route,
  frequency: Frequency,
  prn: z.boolean().default(false),
  timing: Timing.default('ANY_TIME'),
  durationDays: z
    .number()
    .int()
    .min(1)
    .max(365)
    .nullable()
    .optional()
    .transform((v) => v ?? null),
  instructions: Text(500).default(''),
});

const orderBase = {
  priority: OrderPriority.default('ROUTINE'),
  startAt: DateTime.optional().openapi({ description: 'Default now' }),
  stopAt: DateTime.nullable().optional(),
  note: Text(1000).default(''),
};

export const CreateOrder = registry.register(
  'EmrCreateOrder',
  z.discriminatedUnion('category', [
    z.object({ category: z.literal('MEDICATION'), ...orderBase, medication: MedicationFields }),
    z.object({
      category: z.enum(['LAB', 'RADIOLOGY', 'PROCEDURE', 'DIET']),
      ...orderBase,
      title: Text(300).min(1),
      code: Text(40).nullable().optional(),
      details: z.record(z.string(), z.unknown()).nullable().optional(),
    }),
    z.object({
      category: z.literal('NURSING'),
      ...orderBase,
      title: Text(300).min(1),
      code: Text(40)
        .nullable()
        .optional()
        .openapi({
          description: 'VITALS: a vitals-frequency order (with everyHours) sets when the next vitals are due',
        }),
      everyHours: z.number().int().min(1).max(24).nullable().optional(),
      details: z.record(z.string(), z.unknown()).nullable().optional(),
    }),
  ]),
);

export const StopOrder = registry.register('EmrStopOrder', z.object({ reason: Reason }));
export const OrderListQuery = z.object({
  status: z.enum(['ACTIVE', 'ALL']).default('ALL'),
  category: OrderCategory.optional(),
});

const Warning = z.object({
  type: z.enum(['ALLERGY', 'DUPLICATE_DRUG']),
  message: z.string(),
  alertText: z.string().optional(),
});

export const Order = registry.register(
  'EmrOrder',
  z.object({
    id: Uuid,
    orderNo: z.string(),
    admissionId: Uuid,
    patientId: Uuid,
    category: OrderCategory,
    priority: OrderPriority,
    status: OrderStatus,
    title: z.string(),
    code: z.string().nullable(),
    everyHours: z.number().int().nullable(),
    details: z.record(z.string(), z.unknown()).nullable(),
    note: z.string(),
    startAt: DateTime,
    stopAt: DateTime.nullable(),
    medication: z
      .object({
        stockItemId: Uuid.nullable(),
        drugName: z.string(),
        genericName: z.string(),
        dose: z.number(),
        doseUnit: z.string(),
        route: Route,
        frequency: z.string(),
        prn: z.boolean(),
        timing: Timing,
        durationDays: z.number().int().nullable(),
        instructions: z.string(),
        highRisk: z.boolean(),
      })
      .nullable(),
    warnings: z.array(Warning).openapi({ description: 'Shown when ordered; they never block' }),
    orderedBy: Person,
    orderedAt: DateTime,
    stoppedBy: Person.nullable(),
    stoppedAt: DateTime.nullable(),
    stopReason: z.string().nullable(),
    dosesScheduled: z.number().int().openapi({ description: 'MAR doses created when the order was placed' }),
  }),
);
export const OrderList = registry.register('EmrOrderList', z.object({ items: z.array(Order) }));

// ---- IP notes ---------------------------------------------------------------------------------------------------
export const IpNoteType = z.enum(['PROGRESS', 'CONSULTANT_VISIT', 'REFERRAL']);
const noteBody = {
  subjective: Text(5000).default(''),
  objective: Text(5000).default(''),
  assessment: Text(5000).default(''),
  plan: Text(5000).default(''),
  referToDepartmentId: Uuid.nullable().optional(),
  referToDoctorId: Uuid.nullable().optional(),
  eventAt: DateTime.optional().openapi({
    description: 'When it happened (default now); over an hour ago = late entry',
  }),
};
export const CreateIpNote = registry.register(
  'EmrCreateIpNote',
  z
    .object({
      type: IpNoteType,
      ...noteBody,
      doctorId: Uuid.nullable()
        .optional()
        .openapi({
          description: 'Consultant visit: the visiting doctor (default: the doctor linked to the writer)',
        }),
    })
    .refine((v) => v.type !== 'REFERRAL' || !!v.referToDepartmentId || !!v.referToDoctorId, {
      message: 'Choose the department or doctor the patient is referred to',
      path: ['referToDepartmentId'],
    }),
);
export const UpdateIpNote = registry.register('EmrUpdateIpNote', z.object(noteBody).partial());
export const AddAddendum = registry.register(
  'EmrIpAddendum',
  z.object({ text: Text(5000).min(1), reason: Reason }),
);
const Addendum = z.object({ id: Uuid, text: z.string(), reason: z.string(), author: Person, at: DateTime });

export const IpNote = registry.register(
  'EmrIpNote',
  z.object({
    id: Uuid,
    admissionId: Uuid,
    patientId: Uuid,
    type: IpNoteType,
    subjective: z.string(),
    objective: z.string(),
    assessment: z.string(),
    plan: z.string(),
    referToDepartment: z.object({ id: Uuid, name: z.string() }).nullable(),
    referToDoctor: z.object({ id: Uuid, name: z.string() }).nullable(),
    doctor: z.object({ id: Uuid, name: z.string() }).nullable(),
    eventAt: DateTime,
    lateEntry: z.boolean(),
    status: DocStatus,
    author: Person,
    signedAt: DateTime.nullable(),
    createdAt: DateTime,
    updatedAt: DateTime,
    addenda: z.array(Addendum),
  }),
);
export const IpNoteListQuery = z.object({ type: IpNoteType.optional() });
export const IpNoteList = registry.register('EmrIpNoteList', z.object({ items: z.array(IpNote) }));

// ---- discharge summary ------------------------------------------------------------------------------------------
const DischargeMed = z.object({
  drugName: Text(200).min(1),
  genericName: Text(200).default(''),
  dose: Text(60).default(''),
  frequency: Text(20).default(''),
  timing: Timing.default('ANY_TIME'),
  durationDays: z.number().int().min(1).max(365).nullable().default(null),
  instructionsEn: Text(300).default(''),
  instructionsHi: Text(300).default(''),
});
const summaryFields = {
  finalDiagnosis: Text(1000),
  icd10Code: Icd10.nullable(),
  otherDiagnoses: Text(2000),
  presentingComplaints: Text(5000),
  procedures: Text(5000),
  investigations: Text(10000),
  hospitalCourse: Text(10000),
  conditionAtDischarge: Text(2000),
  medications: z.array(DischargeMed).max(40),
  adviceEn: Text(5000),
  adviceHi: Text(5000),
  followUpDate: IsoDate.nullable(),
  followUpNote: Text(1000),
};
export const SaveDischargeSummary = registry.register(
  'EmrSaveDischargeSummary',
  z.object(summaryFields).partial(),
);
export const DischargeSummary = registry.register(
  'EmrDischargeSummary',
  z.object({
    id: Uuid,
    admissionId: Uuid,
    patientId: Uuid,
    ipNo: z.string(),
    status: DocStatus,
    finalDiagnosis: z.string(),
    icd10Code: z.string().nullable(),
    otherDiagnoses: z.string(),
    presentingComplaints: z.string(),
    procedures: z.string(),
    investigations: z.string(),
    hospitalCourse: z.string(),
    conditionAtDischarge: z.string(),
    medications: z.array(DischargeMed),
    adviceEn: z.string(),
    adviceHi: z.string(),
    followUpDate: IsoDate.nullable(),
    followUpNote: z.string(),
    updatedBy: Person,
    updatedAt: DateTime,
    signedBy: Person.nullable(),
    signedAt: DateTime.nullable(),
    addenda: z.array(Addendum),
  }),
);
export const PdfQuery = z.object({ size: z.enum(['A4']).default('A4') });

// ---- death record -----------------------------------------------------------------------------------------------
export const DeathStatus = z.enum(['DRAFT', 'SUBMITTED', 'APPROVED']);
export const DeathManner = z.enum(['NATURAL', 'ACCIDENT', 'SUICIDE', 'HOMICIDE', 'PENDING_INVESTIGATION']);
const deathFields = {
  deathAt: DateTime.nullable(),
  causeA: Text(300),
  intervalA: Text(60),
  causeB: Text(300),
  intervalB: Text(60),
  causeC: Text(300),
  intervalC: Text(60),
  otherConditions: Text(1000),
  manner: DeathManner,
  pregnancyRelated: z.boolean().nullable(),
  autopsy: z.boolean(),
  summary: Text(10000),
};
export const SaveDeathRecord = registry.register('EmrSaveDeathRecord', z.object(deathFields).partial());
export const ReturnDeathRecord = registry.register('EmrReturnDeathRecord', z.object({ reason: Reason }));
export const DeathRecord = registry.register(
  'EmrDeathRecord',
  z.object({
    id: Uuid,
    admissionId: Uuid,
    patientId: Uuid,
    ipNo: z.string(),
    status: DeathStatus,
    ...deathFields,
    deathAt: DateTime.nullable(),
    updatedBy: Person,
    updatedAt: DateTime,
    submittedBy: Person.nullable(),
    submittedAt: DateTime.nullable(),
    approvedBy: Person.nullable(),
    approvedAt: DateTime.nullable(),
    returnReason: z.string().nullable(),
  }),
);

// ---- OpenAPI paths ----------------------------------------------------------------------------------------------
const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });
const pdf = {
  content: { 'application/pdf': { schema: z.string().openapi({ type: 'string', format: 'binary' }) } },
};
const auth = [{ bearerAuth: [] }];
const tags = ['emr-inpatient'];
function path(
  method: 'get' | 'post' | 'put' | 'patch',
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
    tags,
    security: auth,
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
const adm = { params: AdmissionParams };
const one = { params: IdParams };

path('post', '/emr/admissions/{admissionId}/orders', 'createEmrOrder', 'Place a doctor order', {
  description:
    'emr.write; a medication order needs emr.prescribe (403). The order gets an ORD number; a medication order ' +
    'creates its MAR doses (slot times / every N hours; a set course up to 30 days, an open one 48 h ahead and topped ' +
    'up as it runs; STAT one dose; SOS none). Allergy / duplicate warnings are returned, never blocking. ' +
    '409 INVALID_STATE when the patient is not admitted.',
  request: { ...adm, ...body(CreateOrder) },
  ok: [201, 'Placed', Order],
  errors: [401, 403, 404, 409, 422],
});
path(
  'get',
  '/emr/admissions/{admissionId}/orders',
  'listEmrOrders',
  'Doctor orders of an admission (emr.view or nursing.view)',
  {
    request: { ...adm, query: OrderListQuery },
    ok: [200, 'Orders, newest first', OrderList],
    errors: [401, 403, 404],
  },
);
path('post', '/emr/orders/{id}/stop', 'stopEmrOrder', 'Stop (cancel / discontinue) an order with a reason', {
  description:
    'emr.write (medication: emr.prescribe). CANCELLED when nothing was given yet, else DISCONTINUED; the MAR doses ' +
    'due from now on are cancelled. 409 ORDER_NOT_ACTIVE.',
  request: { ...one, ...body(StopOrder) },
  ok: [200, 'Stopped', Order],
  errors: [401, 403, 404, 409, 422],
});
path('post', '/emr/orders/{id}/complete', 'completeEmrOrder', 'Mark an order completed (emr.write)', {
  description: 'Future MAR doses of a medication order are cancelled. 409 ORDER_NOT_ACTIVE.',
  request: one,
  ok: [200, 'Completed', Order],
  errors: [401, 403, 404, 409],
});

path(
  'post',
  '/emr/admissions/{admissionId}/notes',
  'createEmrIpNote',
  'Write an IP note (draft) (emr.write)',
  {
    description:
      'Progress (SOAP), consultant visit or referral. 409 INVALID_STATE when the patient is not admitted; ' +
      '422 NOT_A_DOCTOR for a consultant visit without a doctor.',
    request: { ...adm, ...body(CreateIpNote) },
    ok: [201, 'Draft saved', IpNote],
    errors: [401, 403, 404, 409, 422],
  },
);
path('get', '/emr/admissions/{admissionId}/notes', 'listEmrIpNotes', 'IP notes of an admission (emr.view)', {
  request: { ...adm, query: IpNoteListQuery },
  ok: [200, 'Notes, newest first', IpNoteList],
  errors: [401, 403, 404],
});
path('patch', '/emr/ip-notes/{id}', 'updateEmrIpNote', 'Change a draft IP note (its author, emr.write)', {
  description: '403 NOT_AUTHOR; 409 NOTE_LOCKED once signed.',
  request: { ...one, ...body(UpdateIpNote) },
  ok: [200, 'Saved', IpNote],
  errors: [401, 403, 404, 409, 422],
});
path('post', '/emr/ip-notes/{id}/sign', 'signEmrIpNote', 'Sign an IP note (its author, emr.sign)', {
  description:
    "Locked after signing (addenda only). A consultant visit note adds one visit charge at the doctor's consultation " +
    'fee (billing, open until the IPD bill). 422 NOTE_INCOMPLETE when empty; 409 NOTE_LOCKED.',
  request: one,
  ok: [200, 'Signed', IpNote],
  errors: [401, 403, 404, 409, 422],
});
path(
  'post',
  '/emr/ip-notes/{id}/addenda',
  'addEmrIpNoteAddendum',
  'Add an addendum to a signed IP note (emr.sign)',
  {
    description: '409 NOTE_NOT_SIGNED for a draft.',
    request: { ...one, ...body(AddAddendum) },
    ok: [201, 'Added', IpNote],
    errors: [401, 403, 404, 409, 422],
  },
);

const ds = '/emr/admissions/{admissionId}/discharge-summary';
path('get', ds, 'getEmrDischargeSummary', 'The discharge summary (emr.view)', {
  description: '404 SUMMARY_NOT_FOUND before it is started.',
  request: adm,
  ok: [200, 'Summary', DischargeSummary],
  errors: [401, 403, 404],
});
path('post', ds, 'startEmrDischargeSummary', 'Start the discharge summary, auto-filled (emr.write)', {
  description:
    'Filled from the admission: provisional diagnosis, presenting complaints, procedures, lab / radiology orders, ' +
    'bed course and the running medicines as discharge medicines. Returns the existing one if already started.',
  request: adm,
  ok: [200, 'Summary', DischargeSummary],
  errors: [401, 403, 404],
});
path('put', ds, 'saveEmrDischargeSummary', 'Save the draft discharge summary (emr.write)', {
  description: '409 SUMMARY_LOCKED once signed.',
  request: { ...adm, ...body(SaveDischargeSummary) },
  ok: [200, 'Saved', DischargeSummary],
  errors: [401, 403, 404, 409, 422],
});
path('post', `${ds}/sign`, 'signEmrDischargeSummary', 'Sign the discharge summary (emr.sign)', {
  description:
    "The admission's doctor or emr.sign.any (403 NOT_ADMITTING_DOCTOR). Needs discharge advised (409 INVALID_STATE), " +
    'a final diagnosis and its ICD-10 code (422 SUMMARY_INCOMPLETE). Clears the SUMMARY item of the discharge ' +
    'checklist. Immutable afterwards (409 SUMMARY_LOCKED); addenda only.',
  request: adm,
  ok: [200, 'Signed', DischargeSummary],
  errors: [401, 403, 404, 409, 422],
});
path(
  'post',
  `${ds}/addenda`,
  'addEmrDischargeSummaryAddendum',
  'Add an addendum to the signed summary (emr.sign)',
  {
    request: { ...adm, ...body(AddAddendum) },
    ok: [201, 'Added', DischargeSummary],
    errors: [401, 403, 404, 409, 422],
  },
);
path('get', `${ds}/pdf`, 'emrDischargeSummaryPdf', 'The discharge summary as an A4 PDF (emr.view)', {
  request: { ...adm, query: PdfQuery },
  ok: [200, 'PDF', 'pdf'],
  errors: [401, 403, 404],
});

const dr = '/emr/admissions/{admissionId}/death-record';
path('get', dr, 'getEmrDeathRecord', 'The death record (MCCD) (emr.view)', {
  description: '404 DEATH_RECORD_NOT_FOUND before one is written.',
  request: adm,
  ok: [200, 'Death record', DeathRecord],
  errors: [401, 403, 404],
});
path('put', dr, 'saveEmrDeathRecord', 'Write / change the draft death record (emr.write)', {
  description: '409 DEATH_RECORD_LOCKED once submitted.',
  request: { ...adm, ...body(SaveDeathRecord) },
  ok: [200, 'Saved', DeathRecord],
  errors: [401, 403, 404, 409, 422],
});
path('post', `${dr}/submit`, 'submitEmrDeathRecord', 'Submit the death record for approval (emr.sign)', {
  description: '422 DEATH_RECORD_INCOMPLETE without the time of death and cause (a).',
  request: adm,
  ok: [200, 'Submitted', DeathRecord],
  errors: [401, 403, 404, 409, 422],
});
path('post', `${dr}/approve`, 'approveEmrDeathRecord', 'Approve the death record (emr.death.approve)', {
  description: 'By someone other than the person who submitted it (403 SAME_PERSON). Final afterwards.',
  request: adm,
  ok: [200, 'Approved', DeathRecord],
  errors: [401, 403, 404, 409],
});
path(
  'post',
  `${dr}/return`,
  'returnEmrDeathRecord',
  'Send the death record back to draft with a reason (emr.death.approve)',
  {
    request: { ...adm, ...body(ReturnDeathRecord) },
    ok: [200, 'Returned', DeathRecord],
    errors: [401, 403, 404, 409, 422],
  },
);
path(
  'get',
  `${dr}/pdf`,
  'emrDeathRecordPdf',
  'The approved death certificate and summary as an A4 PDF (emr.view)',
  {
    description: '409 DEATH_RECORD_NOT_APPROVED before approval.',
    request: adm,
    ok: [200, 'PDF', 'pdf'],
    errors: [401, 403, 404, 409],
  },
);
