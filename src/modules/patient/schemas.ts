import { z } from 'zod';
import { problemResponses, registry } from '../../lib/openapi.js';
import { MAX_AGE_YEARS, NAME_PATTERN, normaliseMobile, titleCase } from './rules.js';

const DateTime = z.string().openapi({ format: 'date-time' });
const IsoDate = z.iso.date().openapi({ description: 'YYYY-MM-DD', example: '1974-03-14' });

// ---- field rules (spec: validation rules) -----------------------------------------------------------------------
const NAME_MESSAGE = 'Letters, spaces, dots and apostrophes only';
const PersonName = z
  .string()
  .trim()
  .min(1, 'Required')
  .max(50, 'At most 50 characters')
  .regex(NAME_PATTERN, NAME_MESSAGE)
  .transform(titleCase);
/** An optional name: "" or null clears it. */
const OptionalName = z
  .union([z.literal(''), PersonName])
  .nullable()
  .optional()
  .transform((v) => (v === '' ? null : v));
const Mobile = z
  .string()
  .transform((v, ctx) => {
    const m = normaliseMobile(v);
    if (!m) ctx.addIssue({ code: 'custom', message: '10 digits starting with 6, 7, 8 or 9' });
    return m ?? '';
  })
  .openapi({
    example: '9876543212',
    description: '10 digits starting 6-9; +91, spaces and dashes are removed',
  });
const OptionalMobile = z
  .union([z.literal(''), Mobile])
  .nullable()
  .optional()
  .transform((v) => (v === '' ? null : v));
const OptionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .optional()
    .transform((v) => (v === '' ? null : v));
const Pincode = z
  .union([
    z.literal(''),
    z
      .string()
      .trim()
      .regex(/^\d{6}$/, '6 digits'),
  ])
  .nullable()
  .optional()
  .transform((v) => (v === '' ? null : v));
const Email = z
  .union([z.literal(''), z.email('Not a valid email address')])
  .nullable()
  .optional()
  .transform((v) => (v === '' ? null : v));
const AgeYears = z
  .number()
  .int()
  .min(0)
  .max(MAX_AGE_YEARS, `At most ${MAX_AGE_YEARS}`)
  .openapi({ description: 'Only when the date of birth is not known: DOB becomes 1 July, estimated' });
const Reason = z.string().trim().min(5, 'At least 5 characters').max(500);

export const Title = z.enum(['MR', 'MRS', 'MS', 'MASTER', 'BABY', 'DR']);
export const Gender = z.enum(['M', 'F', 'OTHER', 'UNKNOWN']);
/** UNKNOWN is for emergency registration only (later); the counter chooses M, F or OTHER. */
const CounterGender = z.enum(['M', 'F', 'OTHER']);
export const RelativeType = z.enum(['FATHER', 'HUSBAND', 'MOTHER', 'GUARDIAN']);
export const Category = z.enum(['GENERAL', 'SENIOR', 'STAFF', 'BPL', 'VIP', 'CORPORATE']);
export const Payer = z.enum(['CASH', 'INSURANCE', 'SCHEME', 'CORPORATE']);
export const BloodGroup = z.enum(['A_POS', 'A_NEG', 'B_POS', 'B_NEG', 'AB_POS', 'AB_NEG', 'O_POS', 'O_NEG']);
export const MaritalStatus = z.enum(['SINGLE', 'MARRIED', 'WIDOWED', 'DIVORCED', 'SEPARATED']);
export const Status = z.enum(['PRE_REGISTERED', 'ACTIVE', 'MERGED', 'INACTIVE', 'DECEASED']);
export const AlertSeverity = z.enum(['LOW', 'MEDIUM', 'HIGH']);
export const RegistrationSource = z.enum([
  'COUNTER',
  'APP',
  'KIOSK',
  'ER',
  'CALL_CENTRE',
  'NEWBORN',
  'MIGRATION',
]);

/** Fields a registration and an edit share (every one optional here; create makes some required). */
const detailFields = {
  title: Title.nullable().optional(),
  middleName: OptionalName,
  lastName: OptionalName,
  relativeName: OptionalName,
  relativeType: RelativeType.nullable().optional(),
  altMobile: OptionalMobile,
  email: Email,
  addressLine: OptionalText(200),
  city: OptionalText(60),
  district: OptionalText(60),
  state: OptionalText(60),
  pincode: Pincode,
  bloodGroup: BloodGroup.nullable().optional(),
  maritalStatus: MaritalStatus.nullable().optional(),
  guardianName: OptionalName,
  guardianRelation: OptionalText(40),
  guardianMobile: OptionalMobile,
  emergencyContactName: OptionalName,
  emergencyContactRelation: OptionalText(40),
  emergencyContactMobile: OptionalMobile,
  isMlc: z.boolean().optional(),
};

// ---- responses --------------------------------------------------------------------------------------------------
const PatientRef = z.object({ id: z.uuid(), uhid: z.string() });

export const PatientAlert = registry.register(
  'PatientAlert',
  z.object({
    id: z.uuid(),
    text: z.string(),
    severity: AlertSeverity,
    isActive: z.boolean(),
    createdAt: DateTime,
  }),
);

export const Patient = registry.register(
  'Patient',
  z.object({
    id: z.uuid(),
    uhid: z.string().openapi({ example: 'UHID/2026-27/000123-6' }),
    status: Status,
    mergedInto: PatientRef.nullable().openapi({
      description: 'Set when status is MERGED: the surviving record',
    }),
    title: Title.nullable(),
    firstName: z.string(),
    middleName: z.string().nullable(),
    lastName: z.string().nullable(),
    fullName: z.string(),
    gender: Gender,
    dateOfBirth: IsoDate,
    dobEstimated: z.boolean(),
    ageYears: z.number().int(),
    relativeName: z.string().nullable(),
    relativeType: RelativeType.nullable(),
    mobile: z.string(),
    altMobile: z.string().nullable(),
    email: z.string().nullable(),
    addressLine: z.string().nullable(),
    city: z.string().nullable(),
    district: z.string().nullable(),
    state: z.string().nullable(),
    pincode: z.string().nullable(),
    bloodGroup: BloodGroup.nullable(),
    maritalStatus: MaritalStatus.nullable(),
    category: Category,
    defaultPayer: Payer,
    guardianName: z.string().nullable(),
    guardianRelation: z.string().nullable(),
    guardianMobile: z.string().nullable(),
    emergencyContactName: z.string().nullable(),
    emergencyContactRelation: z.string().nullable(),
    emergencyContactMobile: z.string().nullable(),
    abhaNumber: z.string().nullable(),
    isMlc: z.boolean(),
    isUnknown: z.boolean().openapi({ description: 'An unidentified ER patient, to be merged once known' }),
    photoFileKey: z.string().nullable(),
    profileComplete: z.boolean(),
    registrationSource: RegistrationSource,
    alerts: z.array(PatientAlert).openapi({ description: 'Active alerts only' }),
    version: z.number().int().openapi({ description: 'Send it back on PATCH (optimistic locking)' }),
    createdAt: DateTime,
    updatedAt: DateTime,
  }),
);

/** A search result / duplicate candidate: enough to tell same-name patients apart; mobile masked. */
export const PatientSummary = registry.register(
  'PatientSummary',
  z.object({
    id: z.uuid(),
    uhid: z.string(),
    status: Status,
    mergedInto: PatientRef.nullable(),
    fullName: z.string(),
    relativeName: z.string().nullable(),
    relativeType: RelativeType.nullable(),
    gender: Gender,
    ageYears: z.number().int(),
    dobEstimated: z.boolean(),
    mobileMasked: z.string().openapi({ example: '98xxxxxx12' }),
    profileComplete: z.boolean(),
  }),
);

const MatchedField = z.enum(['name', 'dob', 'dobYear', 'relativeName', 'mobile', 'gender', 'pincode']);
export const DuplicateCandidate = registry.register(
  'DuplicateCandidate',
  z.object({
    patient: PatientSummary,
    score: z
      .number()
      .int()
      .openapi({ description: '0-100; 85+ strong (blocks a new registration), 60-84 possible' }),
    matched: z.array(MatchedField),
  }),
);

// ---- requests ---------------------------------------------------------------------------------------------------
export const CreatePatient = registry.register(
  'CreatePatientRequest',
  z
    .object({
      mode: z
        .enum(['QUICK', 'FULL'])
        .default('QUICK')
        .openapi({ description: 'QUICK saves an incomplete profile; FULL also needs the address' }),
      firstName: PersonName,
      gender: CounterGender,
      dateOfBirth: IsoDate.optional(),
      ageYears: AgeYears.optional(),
      mobile: Mobile,
      category: Category.default('GENERAL'),
      defaultPayer: Payer.default('CASH'),
      ...detailFields,
      duplicateOverride: z.object({ reason: Reason }).optional().openapi({
        description: 'Send after a 409 DUPLICATE_SUSPECTED when this really is a different person',
      }),
    })
    .refine((v) => (v.dateOfBirth === undefined) !== (v.ageYears === undefined), {
      path: ['dateOfBirth'],
      message: 'Give the date of birth or the age (not both)',
    }),
);

export const UpdatePatient = registry.register(
  'UpdatePatientRequest',
  z
    .object({
      version: z.number().int().min(1).openapi({ description: 'The version from GET; a stale one gets 409' }),
      reason: Reason.optional().openapi({
        description: 'Required when name, gender or date of birth changes',
      }),
      firstName: PersonName.optional(),
      gender: CounterGender.optional(),
      dateOfBirth: IsoDate.optional(),
      ageYears: AgeYears.optional(),
      mobile: Mobile.optional(),
      category: Category.optional(),
      defaultPayer: Payer.optional(),
      ...detailFields,
    })
    .refine((v) => v.dateOfBirth === undefined || v.ageYears === undefined, {
      path: ['dateOfBirth'],
      message: 'Give the date of birth or the age (not both)',
    }),
);

export const DuplicateCheck = registry.register(
  'DuplicateCheckRequest',
  z
    .object({
      firstName: PersonName,
      middleName: OptionalName,
      lastName: OptionalName,
      gender: CounterGender,
      dateOfBirth: IsoDate.optional(),
      ageYears: AgeYears.optional(),
      relativeName: OptionalName,
      mobile: Mobile,
      pincode: Pincode,
      excludePatientId: z.uuid().optional().openapi({ description: 'The patient being edited, if any' }),
    })
    .refine((v) => (v.dateOfBirth === undefined) !== (v.ageYears === undefined), {
      path: ['dateOfBirth'],
      message: 'Give the date of birth or the age (not both)',
    }),
);

export const MergePatients = registry.register(
  'MergePatientsRequest',
  z.object({
    otherPatientId: z.uuid(),
    reason: Reason,
    survivorId: z
      .uuid()
      .optional()
      .openapi({ description: 'The record to keep: this one or otherPatientId; default the older UHID' }),
  }),
);

export const CreateAlert = registry.register(
  'CreatePatientAlertRequest',
  z.object({ text: z.string().trim().min(2).max(200), severity: AlertSeverity.default('MEDIUM') }),
);

export const SearchQuery = z.object({
  q: z
    .string()
    .trim()
    .min(2, 'At least 2 characters')
    .max(100)
    .openapi({ description: 'Mobile (10 digits), UHID, 14-digit ABHA number, or part of a name' }),
});
export const IdParams = z.object({ id: z.uuid() });
export const AlertParams = z.object({ id: z.uuid(), alertId: z.uuid() });

// ---- OpenAPI paths ----------------------------------------------------------------------------------------------
const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });
const auth = [{ bearerAuth: [] }];
const tags = ['patients'];
const errs = problemResponses(401, 403, 422);

registry.registerPath({
  method: 'get',
  path: '/patients/search',
  operationId: 'searchPatients',
  tags,
  security: auth,
  summary: 'Find patients by mobile (whole family), UHID, ABHA number or name (fuzzy); top 20',
  request: { query: SearchQuery },
  responses: {
    200: { description: 'Matches', ...json(z.object({ items: z.array(PatientSummary) })) },
    ...errs,
  },
});
registry.registerPath({
  method: 'post',
  path: '/patients',
  operationId: 'createPatient',
  tags,
  security: auth,
  summary: 'Register a patient (UHID from numbering). Needs an Idempotency-Key header.',
  description:
    '409 DUPLICATE_SUSPECTED (with candidates[]) when a strong match exists; send again with duplicateOverride.reason ' +
    'if this is a different person.',
  request: {
    headers: z.object({ 'Idempotency-Key': z.string().min(8).max(255) }),
    body: json(CreatePatient),
  },
  responses: {
    201: { description: 'Registered', ...json(Patient) },
    ...problemResponses(400, 401, 403, 409, 422),
  },
});
registry.registerPath({
  method: 'post',
  path: '/patients/duplicate-check',
  operationId: 'checkPatientDuplicates',
  tags,
  security: auth,
  summary: 'Scored possible duplicates (60+) while the registration form is filled',
  request: { body: json(DuplicateCheck) },
  responses: {
    200: {
      description: 'Candidates, best first',
      ...json(z.object({ candidates: z.array(DuplicateCandidate) })),
    },
    ...errs,
  },
});
registry.registerPath({
  method: 'get',
  path: '/patients/{id}',
  operationId: 'getPatient',
  tags,
  security: auth,
  summary: 'One patient with active alerts',
  description: '409 PATIENT_MERGED (with survivor) when the record was merged into another.',
  request: { params: IdParams },
  responses: { 200: { description: 'Patient', ...json(Patient) }, ...problemResponses(401, 403, 404, 409) },
});
registry.registerPath({
  method: 'patch',
  path: '/patients/{id}',
  operationId: 'updatePatient',
  tags,
  security: auth,
  summary: 'Edit details. Name, gender and date of birth need patient.edit_sensitive and a reason.',
  description:
    '409 VERSION_CONFLICT when someone saved first; 422 SENSITIVE_FIELD without patient.edit_sensitive. ' +
    'An estimated date of birth may be replaced by the real one without it.',
  request: { params: IdParams, body: json(UpdatePatient) },
  responses: {
    200: { description: 'Saved', ...json(Patient) },
    ...problemResponses(401, 403, 404, 409, 422),
  },
});
registry.registerPath({
  method: 'post',
  path: '/patients/{id}/merge',
  operationId: 'mergePatients',
  tags,
  security: auth,
  summary: 'Merge two records of one person: the survivor keeps its UHID, the other becomes MERGED',
  request: { params: IdParams, body: json(MergePatients) },
  responses: {
    200: { description: 'Merged', ...json(z.object({ survivor: Patient, merged: PatientRef })) },
    ...problemResponses(401, 403, 404, 409, 422),
  },
});
registry.registerPath({
  method: 'get',
  path: '/patients/{id}/card',
  operationId: 'getPatientCard',
  tags,
  security: auth,
  summary: 'Patient card (PDF, ID-card size) with a QR code holding only the UHID',
  request: { params: IdParams },
  responses: {
    200: {
      description: 'PDF',
      content: { 'application/pdf': { schema: z.string().openapi({ type: 'string', format: 'binary' }) } },
    },
    ...problemResponses(401, 403, 404, 409),
  },
});
registry.registerPath({
  method: 'post',
  path: '/patients/{id}/alerts',
  operationId: 'addPatientAlert',
  tags,
  security: auth,
  summary: 'Add an alert shown on the patient banner',
  request: { params: IdParams, body: json(CreateAlert) },
  responses: {
    201: { description: 'Added', ...json(PatientAlert) },
    ...problemResponses(401, 403, 404, 409, 422),
  },
});
registry.registerPath({
  method: 'post',
  path: '/patients/{id}/alerts/{alertId}/deactivate',
  operationId: 'deactivatePatientAlert',
  tags,
  security: auth,
  summary: 'Deactivate an alert (kept in history, hidden from the banner)',
  request: { params: AlertParams },
  responses: {
    200: { description: 'Deactivated', ...json(PatientAlert) },
    ...problemResponses(401, 403, 404),
  },
});
