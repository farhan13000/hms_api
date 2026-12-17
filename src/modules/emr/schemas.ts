import { z } from 'zod';
import { problemResponses, registry } from '../../lib/openapi.js';
import { parseFrequency } from './rules.js';

const DateTime = z.string().openapi({ format: 'date-time' });
const IsoDate = z.iso.date().openapi({ description: 'YYYY-MM-DD', example: '2027-01-04' });
const Uuid = z.uuid();
const Text = (max: number) => z.string().trim().max(max);
const Person = z.object({ id: Uuid, name: z.string() });

export const VisitParams = z.object({ visitId: Uuid });
export const PatientParams = z.object({ patientId: Uuid });
export const IdParams = z.object({ id: Uuid });

export const DocStatus = z.enum(['DRAFT', 'SIGNED']);
export const Timing = z.enum([
  'BEFORE_FOOD',
  'AFTER_FOOD',
  'WITH_FOOD',
  'EMPTY_STOMACH',
  'BEDTIME',
  'ANY_TIME',
]);
export const Route = z.enum([
  'ORAL',
  'SUBLINGUAL',
  'TOPICAL',
  'INHALED',
  'NASAL',
  'EYE',
  'EAR',
  'RECTAL',
  'VAGINAL',
  'IV',
  'IM',
  'SC',
  'OTHER',
]);
export const TemplateType = z.enum(['NOTE', 'RX_SET']);

// ---- vitals -----------------------------------------------------------------------------------------------------
// The limits here refuse impossible values; values outside the usual range (rules.ts USUAL_RANGE) need
// confirmOutOfRange (422 VITALS_OUT_OF_RANGE otherwise).
const num = (min: number, max: number, int = false) =>
  (int ? z.number().int() : z.number()).min(min).max(max).nullable().optional();
export const RecordVitals = registry.register(
  'EmrRecordVitals',
  z
    .object({
      temperatureF: num(80, 115).openapi({ description: '°F, one decimal' }),
      pulse: num(0, 300, true),
      bpSystolic: num(0, 300, true),
      bpDiastolic: num(0, 200, true),
      respRate: num(0, 100, true),
      spo2: num(0, 100, true).openapi({ description: '%' }),
      weightKg: num(0.2, 400),
      heightCm: num(20, 250),
      confirmOutOfRange: z
        .boolean()
        .default(false)
        .openapi({ description: 'true: values outside the usual range were checked and are right' }),
    })
    .refine(
      (v) =>
        [
          v.temperatureF,
          v.pulse,
          v.bpSystolic,
          v.bpDiastolic,
          v.respRate,
          v.spo2,
          v.weightKg,
          v.heightCm,
        ].some((x) => x !== null && x !== undefined),
      { message: 'Enter at least one vital sign', path: ['pulse'] },
    )
    .refine((v) => (v.bpSystolic == null) === (v.bpDiastolic == null), {
      message: 'Enter both systolic and diastolic BP',
      path: ['bpDiastolic'],
    })
    .refine((v) => v.bpSystolic == null || v.bpDiastolic == null || v.bpDiastolic < v.bpSystolic, {
      message: 'Diastolic must be lower than systolic',
      path: ['bpDiastolic'],
    }),
);
export const Vitals = registry.register(
  'EmrVitals',
  z.object({
    id: Uuid,
    visitId: Uuid,
    temperatureF: z.number().nullable(),
    pulse: z.number().int().nullable(),
    bpSystolic: z.number().int().nullable(),
    bpDiastolic: z.number().int().nullable(),
    respRate: z.number().int().nullable(),
    spo2: z.number().int().nullable(),
    weightKg: z.number().nullable(),
    heightCm: z.number().nullable(),
    bmi: z.number().nullable().openapi({ description: 'Worked out by the server from weight and height' }),
    outOfRange: z.boolean().openapi({ description: 'A value outside the usual range was confirmed' }),
    recordedBy: Person,
    at: DateTime,
  }),
);

// ---- consult note -----------------------------------------------------------------------------------------------
const Icd10 = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z][0-9]{2}(\.[0-9A-Z]{1,4})?$/, 'An ICD-10 code such as J18.9')
  .openapi({ example: 'J18.9' });
const noteFields = {
  complaints: Text(5000),
  history: Text(5000),
  examination: Text(5000),
  diagnosis: Text(1000),
  icd10Code: Icd10.nullable(),
  advice: Text(5000),
};
export const NoteContent = registry.register(
  'EmrNoteContent',
  z.object(noteFields).partial().openapi({ description: 'A note template: any of the note fields' }),
);
export const SaveNote = registry.register(
  'EmrSaveNote',
  z.object({
    complaints: noteFields.complaints.default(''),
    history: noteFields.history.default(''),
    examination: noteFields.examination.default(''),
    diagnosis: noteFields.diagnosis.default(''),
    icd10Code: noteFields.icd10Code.optional().transform((v) => v ?? null),
    advice: noteFields.advice
      .default('')
      .openapi({ description: 'Advice for the patient (Hindi or English)' }),
    followUpDate: IsoDate.nullable()
      .optional()
      .transform((v) => v ?? null),
  }),
);
export const AddAddendum = registry.register(
  'EmrAddAddendum',
  z.object({
    text: z.string().trim().min(1).max(5000),
    reason: z.string().trim().min(3, 'At least 3 characters').max(500),
  }),
);
export const Addendum = registry.register(
  'EmrAddendum',
  z.object({ id: Uuid, text: z.string(), reason: z.string(), author: Person, at: DateTime }),
);
export const ConsultNote = registry.register(
  'EmrConsultNote',
  z.object({
    id: Uuid,
    visitId: Uuid,
    patientId: Uuid,
    doctorId: Uuid,
    complaints: z.string(),
    history: z.string(),
    examination: z.string(),
    diagnosis: z.string(),
    icd10Code: z.string().nullable(),
    advice: z.string(),
    followUpDate: IsoDate.nullable(),
    status: DocStatus.openapi({ description: 'SIGNED: locked; changes only as addenda' }),
    signedAt: DateTime.nullable(),
    signedBy: Person.nullable(),
    updatedBy: Person,
    updatedAt: DateTime,
    addenda: z.array(Addendum),
  }),
);

// ---- prescription -----------------------------------------------------------------------------------------------
const Frequency = z
  .string()
  .trim()
  .min(1)
  .max(20)
  .refine(
    (v) => parseFrequency(v) !== null,
    'Write it as 1-0-1 (morning-noon-night), OD / BD / TDS / QID / HS or SOS',
  )
  .transform((v) => parseFrequency(v)!.text)
  .openapi({
    example: '1-0-1',
    description: 'Morning-noon-night ("1-0-1", "½-0-½"), OD / BD / TDS / QID / HS, SOS',
  });
export const RxItemInput = registry.register(
  'EmrRxItemInput',
  z
    .object({
      stockItemId: Uuid.nullable()
        .optional()
        .transform((v) => v ?? null)
        .openapi({ description: 'A drug from the pharmacy item master; or leave out and give genericName' }),
      genericName: z
        .string()
        .trim()
        .max(200)
        .nullable()
        .optional()
        .transform((v) => (v ? v : null)),
      dose: z.string().trim().min(1).max(50).openapi({ example: '1 tab' }),
      frequency: Frequency,
      timing: Timing.default('AFTER_FOOD'),
      durationDays: z
        .number()
        .int()
        .min(1)
        .max(365)
        .nullable()
        .optional()
        .transform((v) => v ?? null),
      route: Route.default('ORAL'),
      instructionsEn: Text(300).default(''),
      instructionsHi: Text(300).default('').openapi({ description: 'Printed for the patient in Hindi' }),
    })
    .refine((v) => v.stockItemId !== null || v.genericName !== null, {
      message: 'Choose a drug or type its generic name',
      path: ['genericName'],
    }),
);
export const SavePrescription = registry.register(
  'EmrSavePrescription',
  z.object({ items: z.array(RxItemInput).max(30) }),
);
export const RxWarning = registry.register(
  'EmrRxWarning',
  z.object({
    type: z.enum(['ALLERGY', 'DUPLICATE_DRUG']),
    lineNos: z.array(z.number().int()),
    message: z.string(),
    alertText: z.string().optional().openapi({ description: 'ALLERGY: the patient alert that matched' }),
  }),
);
export const RxItem = registry.register(
  'EmrRxItem',
  z.object({
    lineNo: z.number().int(),
    stockItemId: Uuid.nullable(),
    drugName: z.string(),
    genericName: z.string().nullable(),
    schedule: z
      .enum(['NONE', 'H', 'H1', 'X', 'NDPS'])
      .nullable()
      .openapi({ description: 'From the item master' }),
    dose: z.string(),
    frequency: z.string(),
    perDay: z.number().nullable().openapi({ description: 'Units a day; null for SOS / STAT' }),
    courseUnits: z.number().int().nullable().openapi({ description: 'perDay × durationDays, rounded up' }),
    timing: Timing,
    durationDays: z.number().int().nullable(),
    route: Route,
    instructionsEn: z.string(),
    instructionsHi: z.string(),
  }),
);
export const Prescription = registry.register(
  'EmrPrescription',
  z.object({
    id: Uuid,
    visitId: Uuid,
    patientId: Uuid,
    doctorId: Uuid,
    rxNo: z.string().nullable().openapi({ description: 'Given when signed', example: 'RX/2026-27/000001' }),
    status: DocStatus,
    signedAt: DateTime.nullable(),
    signedBy: Person.nullable(),
    updatedAt: DateTime,
    items: z.array(RxItem),
    warnings: z.array(RxWarning).openapi({ description: 'Allergy and duplicate warnings; they never block' }),
  }),
);

// ---- drug search (prescription grid) ----------------------------------------------------------------------------
export const DrugQuery = z.object({
  search: z.string().trim().min(1).max(100).openapi({ description: 'Name, generic name, code or barcode' }),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export const DrugList = registry.register(
  'EmrDrugList',
  z.object({
    items: z.array(
      z.object({
        id: Uuid,
        code: z.string(),
        name: z.string(),
        genericName: z.string().nullable(),
        form: z.string().nullable(),
        strength: z.string().nullable(),
        schedule: z.enum(['NONE', 'H', 'H1', 'X', 'NDPS']),
      }),
    ),
  }),
);
export const PdfQuery = z.object({
  size: z.enum(['A5', 'A4']).default('A5').openapi({ description: 'Paper size (default A5)' }),
});

// ---- summary and history ----------------------------------------------------------------------------------------
const VisitBrief = z.object({
  id: Uuid,
  visitDate: IsoDate,
  token: z.string(),
  status: z.string(),
  patient: z.object({
    id: Uuid,
    uhid: z.string(),
    fullName: z.string(),
    gender: z.string(),
    ageYears: z.number().int().nullable(),
  }),
  doctor: z.object({ id: Uuid, name: z.string(), department: z.object({ id: Uuid, name: z.string() }) }),
});
export const VisitSummary = registry.register(
  'EmrVisitSummary',
  z.object({
    visit: VisitBrief,
    alerts: z
      .array(z.object({ id: Uuid, text: z.string(), severity: z.string() }))
      .openapi({ description: "The patient's active banner alerts (allergies in red)" }),
    vitals: z.array(Vitals).openapi({ description: 'Newest first' }),
    note: ConsultNote.nullable(),
    prescription: Prescription.nullable(),
    canSign: z
      .boolean()
      .openapi({ description: "The signed-in user may sign this visit's note and prescription" }),
  }),
);
export const HistoryQuery = z.object({ limit: z.coerce.number().int().min(1).max(100).default(20) });
export const PatientHistory = registry.register(
  'EmrPatientHistory',
  z.object({
    items: z.array(
      z.object({
        visit: VisitBrief.omit({ patient: true }),
        note: z
          .object({
            status: DocStatus,
            complaints: z.string(),
            diagnosis: z.string(),
            icd10Code: z.string().nullable(),
            followUpDate: IsoDate.nullable(),
          })
          .nullable(),
        prescription: z
          .object({
            id: Uuid,
            rxNo: z.string().nullable(),
            status: DocStatus,
            items: z.array(RxItem.pick({ drugName: true, dose: true, frequency: true, durationDays: true })),
          })
          .nullable(),
      }),
    ),
  }),
);

// ---- templates --------------------------------------------------------------------------------------------------
export const RxSetContent = registry.register(
  'EmrRxSetContent',
  z.object({ items: z.array(RxItemInput).min(1).max(30) }),
);
const TemplateName = z.string().trim().min(1).max(100);
export const CreateTemplate = registry.register(
  'EmrCreateTemplate',
  z.discriminatedUnion('type', [
    z.object({ type: z.literal('NOTE'), name: TemplateName, content: NoteContent }),
    z.object({ type: z.literal('RX_SET'), name: TemplateName, content: RxSetContent }),
  ]),
);
export const UpdateTemplate = registry.register(
  'EmrUpdateTemplate',
  z
    .object({
      name: TemplateName.optional(),
      content: z
        .record(z.string(), z.unknown())
        .optional()
        .openapi({ description: "EmrNoteContent or EmrRxSetContent, matching the template's type" }),
      isActive: z
        .boolean()
        .optional()
        .openapi({ description: 'false removes it from the list (kept for audit)' }),
    })
    .refine((v) => v.name !== undefined || v.content !== undefined || v.isActive !== undefined, {
      message: 'Nothing to change',
      path: ['name'],
    }),
);
export const TemplateListQuery = z.object({ type: TemplateType.optional() });
export const Template = registry.register(
  'EmrTemplate',
  z.object({
    id: Uuid,
    type: TemplateType,
    name: z.string(),
    content: z.union([RxSetContent, NoteContent]),
    isActive: z.boolean(),
    createdAt: DateTime,
    updatedAt: DateTime,
  }),
);

// ---- OpenAPI paths ----------------------------------------------------------------------------------------------
const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });
const pdf = {
  content: { 'application/pdf': { schema: z.string().openapi({ type: 'string', format: 'binary' }) } },
};
const auth = [{ bearerAuth: [] }];
const tags = ['emr'];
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
const visit = { params: VisitParams };

path('post', '/emr/visits/{visitId}/vitals', 'recordEmrVitals', 'Record a set of vitals for the visit', {
  description:
    'nursing.vitals.record or emr.write. BMI is worked out from weight and height. 422 VITALS_OUT_OF_RANGE (errors[]) ' +
    'for a value outside the usual range unless confirmOutOfRange; 409 VISIT_NOT_OPEN for a no-show visit.',
  request: { ...visit, ...body(RecordVitals) },
  ok: [201, 'Recorded', Vitals],
  errors: [401, 403, 404, 409, 422],
});
path('get', '/emr/visits/{visitId}/summary', 'getEmrVisitSummary', 'Clinical summary of a visit (emr.view)', {
  description:
    'Visit, patient alerts, vitals, the consult note with addenda, the prescription with warnings.',
  request: visit,
  ok: [200, 'Summary', VisitSummary],
  errors: [401, 403, 404],
});
path('put', '/emr/visits/{visitId}/note', 'saveEmrNote', 'Save the consult note as a draft (emr.write)', {
  description:
    'Creates or replaces the draft (autosave). 409 NOTE_LOCKED once signed: add an addendum instead.',
  request: { ...visit, ...body(SaveNote) },
  ok: [200, 'Saved draft', ConsultNote],
  errors: [401, 403, 404, 409, 422],
});
path('post', '/emr/visits/{visitId}/note/sign', 'signEmrNote', 'Sign the consult note (emr.sign)', {
  description:
    "Only the visit's doctor, or emr.sign.any (403 NOT_VISITS_DOCTOR). 422 NOTE_INCOMPLETE without complaints and " +
    'diagnosis; 409 NOTE_LOCKED when already signed; 404 NOTE_NOT_FOUND before a draft is saved.',
  request: visit,
  ok: [200, 'Signed', ConsultNote],
  errors: [401, 403, 404, 409, 422],
});
path(
  'post',
  '/emr/visits/{visitId}/note/addenda',
  'addEmrNoteAddendum',
  'Add an addendum to a signed note (emr.sign)',
  {
    description:
      "The visit's doctor or emr.sign.any. 409 NOTE_NOT_SIGNED on a draft (edit the draft instead).",
    request: { ...visit, ...body(AddAddendum) },
    ok: [201, 'The note with its addenda', ConsultNote],
    errors: [401, 403, 404, 409, 422],
  },
);
path(
  'put',
  '/emr/visits/{visitId}/prescription',
  'saveEmrPrescription',
  'Save the prescription as a draft (emr.prescribe)',
  {
    description:
      'Replaces the draft lines. Returns allergy / duplicate warnings (they never block). 409 RX_LOCKED once signed; ' +
      '422 STOCK_ITEM_NOT_FOUND for an unknown or inactive item (errors[] with the line).',
    request: { ...visit, ...body(SavePrescription) },
    ok: [200, 'Saved draft', Prescription],
    errors: [401, 403, 404, 409, 422],
  },
);
path(
  'post',
  '/emr/visits/{visitId}/prescription/sign',
  'signEmrPrescription',
  'Sign the prescription (emr.sign)',
  {
    description:
      "The visit's doctor or emr.sign.any (403 NOT_VISITS_DOCTOR). Gives the Rx number. 422 RX_EMPTY without lines; " +
      '409 RX_LOCKED when already signed.',
    request: visit,
    ok: [200, 'Signed', Prescription],
    errors: [401, 403, 404, 409, 422],
  },
);
path(
  'get',
  '/emr/prescriptions/{id}/pdf',
  'getEmrPrescriptionPdf',
  'Printed prescription, A5 or A4 (emr.view)',
  {
    description: '409 RX_NOT_SIGNED for a draft.',
    request: { params: IdParams, query: PdfQuery },
    ok: [200, 'PDF', 'pdf'],
    errors: [401, 403, 404, 409],
  },
);
path(
  'get',
  '/emr/patients/{patientId}/history',
  'getEmrPatientHistory',
  'Past OPD visits with diagnosis and prescription (emr.view)',
  {
    request: { params: PatientParams, query: HistoryQuery },
    ok: [200, 'Newest first', PatientHistory],
    errors: [401, 403, 422],
  },
);
path('get', '/emr/templates', 'listEmrTemplates', "The signed-in doctor's own active templates (emr.write)", {
  request: { query: TemplateListQuery },
  ok: [200, 'Templates', z.object({ items: z.array(Template) })],
  errors: [401, 403, 422],
});
path('post', '/emr/templates', 'createEmrTemplate', 'Save a note template or prescription set (emr.write)', {
  description: '409 TEMPLATE_NAME_TAKEN when an active template of the same type has the name.',
  request: body(CreateTemplate),
  ok: [201, 'Created', Template],
  errors: [401, 403, 409, 422],
});
path(
  'patch',
  '/emr/templates/{id}',
  'updateEmrTemplate',
  'Rename, change or remove one of my templates (emr.write)',
  {
    description: "404 TEMPLATE_NOT_FOUND for another user's template.",
    request: { params: IdParams, ...body(UpdateTemplate) },
    ok: [200, 'Updated', Template],
    errors: [401, 403, 404, 409, 422],
  },
);
path(
  'get',
  '/emr/drugs',
  'searchEmrDrugs',
  'Search active drugs of the item master for a prescription (emr.prescribe)',
  {
    description:
      'Name, generic, form, strength and schedule only: no stock or prices. Best name match first.',
    request: { query: DrugQuery },
    ok: [200, 'Drugs', DrugList],
    errors: [401, 403, 422],
  },
);
