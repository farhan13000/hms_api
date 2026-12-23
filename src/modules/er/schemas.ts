// Emergency (A19, spec M09 ER part: W1–W3, F1–F6): request / response schemas and OpenAPI paths for bays, visits,
// triage, treatment, notes, disposition, the track board, pre-alerts, the MLC register and emergency codes.
import { z } from 'zod';
import { problemResponses, registry } from '../../lib/openapi.js';
import { MILESTONES, RED_FLAGS } from './rules.js';

const DateTime = z.string().openapi({ format: 'date-time' });
const InDateTime = z.iso.datetime({ offset: true }).pipe(z.coerce.date()).openapi({ format: 'date-time' });
const IsoDate = z.iso.date().openapi({ description: 'YYYY-MM-DD', example: '2026-12-24' });
const Uuid = z.uuid();
const Reason = z.string().trim().min(3, 'At least 3 characters').max(500);
const Text = (max: number) => z.string().trim().max(max);
const Optional = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => (v ? v : null));
const Mobile = z.string().regex(/^[6-9]\d{9}$/, 'A 10-digit mobile starting 6-9');
const Person = z.object({ id: Uuid, name: z.string() });
export const IdParams = z.object({ id: Uuid });

export const ArrivalMode = z.enum(['WALK_IN', 'AMBULANCE_108', 'PRIVATE_AMB', 'POLICE', 'REFERRED']);
export const VisitStatus = z.enum(['ARRIVED', 'TRIAGED', 'IN_TREATMENT', 'BOARDING', 'CLOSED']);
export const DispositionType = z.enum([
  'ADMIT',
  'DISCHARGE',
  'REFER',
  'LAMA',
  'DAMA',
  'ABSCONDED',
  'LWBS',
  'DIED',
  'BROUGHT_DEAD',
]);
export const Zone = z.enum(['RESUS', 'ACUTE', 'FAST_TRACK', 'OBS']);
export const TreatmentKind = z.enum(['DRUG', 'FLUID', 'PROCEDURE', 'OTHER']);
export const MlcType = z.enum(['RTA', 'ASSAULT', 'POISONING', 'BURNS', 'FALL', 'SEXUAL_ASSAULT', 'OTHER']);
export const InjuryNature = z.enum(['SIMPLE', 'GRIEVOUS', 'OPINION_RESERVED']);
export const CodeType = z.enum(['BLUE', 'STROKE', 'STEMI', 'TRAUMA', 'MCI', 'PEDIATRIC']);
export const CodeOutcome = z.enum(['ROSC', 'DIED', 'TRANSFERRED', 'STOOD_DOWN']);
export const CodeEventKind = z.enum([
  'TEAM_ARRIVED',
  'CPR',
  'RHYTHM',
  'SHOCK',
  'DRUG',
  'AIRWAY',
  'MILESTONE',
  'NOTE',
]);
export const Milestone = z.enum(MILESTONES);
const Gender = z.enum(['M', 'F', 'OTHER']);
const RedFlag = z.enum(Object.keys(RED_FLAGS) as [keyof typeof RED_FLAGS, ...(keyof typeof RED_FLAGS)[]]);

const PatientBrief = registry.register(
  'ErPatient',
  z.object({
    id: Uuid,
    uhid: z.string(),
    fullName: z.string(),
    gender: z.string(),
    ageYears: z.number().int().nullable(),
    isUnknown: z.boolean(),
    mergedFrom: z.object({ id: Uuid, uhid: z.string() }).nullable().openapi({
      description: 'Set when the visit was on a record since merged into this one (the unknown UHID)',
    }),
  }),
);
const BayRef = z.object({ id: Uuid, code: z.string(), zone: Zone });

// ---- bays ----------------------------------------------------------------------------------------------------------
const BayCode = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9][A-Z0-9-]{0,9}$/, 'Letters, digits and - (up to 10)');
export const Bay = registry.register(
  'ErBay',
  z.object({
    id: Uuid,
    code: z.string(),
    name: z.string(),
    zone: Zone,
    sortOrder: z.number().int(),
    isActive: z.boolean(),
    occupiedBy: z
      .object({ visitId: Uuid, visitNo: z.string() })
      .nullable()
      .openapi({ description: 'The open visit in this bay' }),
  }),
);
export const BayListQuery = z.object({
  includeInactive: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
});
export const CreateBay = registry.register(
  'ErCreateBay',
  z.object({
    code: BayCode,
    name: Text(60).min(1),
    zone: Zone,
    sortOrder: z.number().int().min(0).max(999).default(0),
  }),
);
export const UpdateBay = registry.register(
  'ErUpdateBay',
  z
    .object({
      name: Text(60).min(1).optional(),
      zone: Zone.optional(),
      sortOrder: z.number().int().min(0).max(999).optional(),
      isActive: z.boolean().optional(),
    })
    .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to change' }),
);

// ---- registration (W1 step 1) -------------------------------------------------------------------------------------
const NewPatient = z.object({
  kind: z.literal('NEW'),
  firstName: Text(60).min(1),
  lastName: Optional(60),
  gender: Gender,
  ageYears: z.number().int().min(0).max(120),
  mobile: Mobile,
});
const UnknownPatient = z.object({
  kind: z.literal('UNKNOWN').openapi({ description: 'The system names the patient, e.g. "Unknown Male 4"' }),
  gender: Gender,
  approxAgeYears: z.number().int().min(0).max(120),
});
const ExistingPatient = z.object({ kind: z.literal('EXISTING'), patientId: Uuid });
export const CreateVisit = registry.register(
  'ErCreateVisit',
  z.object({
    patient: z.discriminatedUnion('kind', [ExistingPatient, NewPatient, UnknownPatient]).openapi({
      description:
        'Registered (scan / search), new (name, sex, age, mobile) or unknown (sex + approximate age)',
    }),
    arrivalMode: ArrivalMode,
    broughtBy: Optional(120).openapi({ description: 'Optional; never forced (Good Samaritan, BR-05)' }),
    preAlertId: Uuid.optional().openapi({ description: 'The ambulance pre-alert this patient arrived on' }),
    complaint: Text(300).default(''),
    mlc: z.boolean().default(false),
    arrivedAt: InDateTime.optional().openapi({ description: 'Defaults to now; may be up to 6 hours back' }),
  }),
);

// ---- triage (W1 steps 2–5) ----------------------------------------------------------------------------------------
export const Vitals = registry.register(
  'ErVitals',
  z.object({
    sbp: z.number().int().min(30).max(300).optional(),
    dbp: z.number().int().min(10).max(200).optional(),
    hr: z.number().int().min(10).max(300).optional(),
    rr: z.number().int().min(0).max(80).optional(),
    spo2: z.number().int().min(30).max(100).optional(),
    tempC: z.number().min(25).max(45).optional(),
    gcsE: z.number().int().min(1).max(4).optional(),
    gcsV: z.number().int().min(1).max(5).optional(),
    gcsM: z.number().int().min(1).max(6).optional(),
    pain: z.number().int().min(0).max(10).optional(),
    onOxygen: z.boolean().optional(),
    noPulse: z.boolean().optional(),
    apnoea: z.boolean().optional(),
    unresponsive: z.boolean().optional(),
  }),
);
const Esi = z.number().int().min(1).max(5);
export const TriageInput = registry.register(
  'ErTriageInput',
  z.object({
    complaint: Text(300).min(1),
    vitals: Vitals.default({}),
    noVitalsReason: Optional(200).openapi({ description: 'Required when no vital sign is recorded' }),
    highRisk: z
      .boolean()
      .default(false)
      .openapi({ description: 'High risk, confused or severe distress (ESI 2)' }),
    resources: z.number().int().min(0).max(2).optional().openapi({
      description: 'Resources expected: 0, 1, or 2 = two or more (picks ESI 5 / 4 / 3 for a stable patient)',
    }),
    esiFinal: Esi,
    overrideReason: Optional(300).openapi({
      description: 'Required when esiFinal differs from the suggestion',
    }),
    bayId: Uuid.nullish().openapi({ description: 'Put the patient in this bay (ESI 1–2: resus / acute)' }),
  }),
);
export const EsiPreview = registry.register(
  'ErEsiPreview',
  z.object({
    vitals: Vitals.default({}),
    highRisk: z.boolean().default(false),
    resources: z.number().int().min(0).max(2).optional(),
  }),
);
export const EsiSuggestion = registry.register(
  'ErEsiSuggestion',
  z.object({ esi: Esi, gcs: z.number().int().nullable(), redFlags: z.array(RedFlag) }),
);
export const Triage = registry.register(
  'ErTriage',
  z.object({
    id: Uuid,
    seq: z.number().int(),
    complaint: z.string(),
    vitals: Vitals,
    gcs: z.number().int().nullable(),
    noVitalsReason: z.string().nullable(),
    redFlags: z.array(z.string()),
    esiSuggested: Esi,
    esiFinal: Esi,
    overrideReason: z.string().nullable(),
    by: Person,
    at: DateTime,
  }),
);

// ---- treatment, notes, visit changes ------------------------------------------------------------------------------
export const UpdateVisit = registry.register(
  'ErUpdateVisit',
  z
    .object({
      bayId: Uuid.nullable()
        .optional()
        .openapi({ description: 'Move to another bay, or null to leave the bay' }),
      complaint: Text(300).optional(),
      mlc: z
        .literal(true)
        .optional()
        .openapi({ description: 'Mark the visit medico-legal (cannot be undone)' }),
    })
    .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to change' }),
);
export const CreateTreatment = registry.register(
  'ErCreateTreatment',
  z.object({
    kind: TreatmentKind,
    description: Text(200).min(1),
    dose: Optional(60),
    route: Optional(30),
    serviceCode: Optional(30).openapi({
      description: 'A rate-list service: makes an open charge (source ER). Payment never holds up treatment.',
    }),
    qty: z.number().int().min(1).max(100).default(1),
    givenAt: InDateTime.optional(),
  }),
);
export const Treatment = registry.register(
  'ErTreatment',
  z.object({
    id: Uuid,
    kind: TreatmentKind,
    description: z.string(),
    dose: z.string().nullable(),
    route: z.string().nullable(),
    service: z.object({ id: Uuid, code: z.string(), name: z.string() }).nullable(),
    qty: z.number().int(),
    givenAt: DateTime,
    by: Person,
  }),
);
export const CreateNote = registry.register(
  'ErCreateNote',
  z.object({
    text: Text(4000).min(1),
    parentId: Uuid.optional().openapi({
      description: 'An addendum to this note (notes are signed when saved)',
    }),
  }),
);
export const Note = registry.register(
  'ErNote',
  z.object({ id: Uuid, parentId: Uuid.nullable(), text: z.string(), by: Person, at: DateTime }),
);

// ---- disposition (F4) ---------------------------------------------------------------------------------------------
const Admit = z.object({
  type: z.literal('ADMIT'),
  doctorId: Uuid.openapi({ description: 'Admitting consultant (masters doctor)' }),
  bedCategory: z.enum(['GENERAL', 'SEMI_PRIVATE', 'PRIVATE', 'DELUXE', 'SUITE', 'ICU', 'HDU', 'NICU']),
  needs: z
    .array(z.enum(['ISOLATION', 'O2', 'MONITOR', 'SUCTION', 'VENT_POINT', 'NEAR_ICU', 'PAEDS']))
    .max(7)
    .default([]),
  clinicalNote: Text(300).default(''),
  bedId: Uuid.optional().openapi({
    description: 'A free bed: admitted at once. Without one the patient boards.',
  }),
  payer: z.enum(['CASH', 'TPA', 'SCHEME', 'CORPORATE']).default('CASH'),
  provisionalDiagnosis: Optional(300),
});
const Discharge = z.object({
  type: z.literal('DISCHARGE'),
  summary: Text(4000).min(3),
  advice: Optional(2000),
});
const Refer = z.object({
  type: z.literal('REFER'),
  referredTo: Text(200).min(2),
  reason: Reason,
  transport: Optional(120),
});
const AgainstAdvice = {
  riskExplained: z.literal(true).openapi({ description: 'The risks were explained (risk form)' }),
  signedBy: Text(120).min(2).openapi({ description: 'Who signed the form: the patient or an attendant' }),
  relationship: Text(40).min(2).openapi({ description: "SELF, or the attendant's relation" }),
  witnessName: Text(120).min(2),
  note: Optional(1000),
};
const Lama = z.object({ type: z.literal('LAMA'), ...AgainstAdvice });
const Dama = z.object({ type: z.literal('DAMA'), ...AgainstAdvice });
const Absconded = z.object({
  type: z.literal('ABSCONDED'),
  note: Reason,
  policeInformed: z.boolean().default(false),
});
const Lwbs = z.object({ type: z.literal('LWBS'), note: Optional(500) });
const Died = z.object({ type: z.literal('DIED'), diedAt: InDateTime.optional(), cause: Optional(500) });
const BroughtDead = z.object({ type: z.literal('BROUGHT_DEAD'), note: Optional(500) });
export const DispositionInput = registry.register(
  'ErDispositionInput',
  z.discriminatedUnion('type', [Admit, Discharge, Refer, Lama, Dama, Absconded, Lwbs, Died, BroughtDead]),
);

// ---- visit views --------------------------------------------------------------------------------------------------
const CodeBrief = z.object({
  id: Uuid,
  codeNo: z.string(),
  type: CodeType,
  status: z.enum(['ACTIVE', 'CLOSED']),
});
export const Visit = registry.register(
  'ErVisit',
  z.object({
    id: Uuid,
    visitNo: z.string(),
    patient: PatientBrief,
    arrivalMode: ArrivalMode,
    broughtBy: z.string().nullable(),
    preAlertId: Uuid.nullable(),
    complaint: z.string(),
    status: VisitStatus,
    arrivedAt: DateTime,
    triagedAt: DateTime.nullable(),
    seenAt: DateTime.nullable(),
    doctor: Person.nullable(),
    esi: Esi.nullable(),
    nextTriageAt: DateTime.nullable(),
    bay: BayRef.nullable(),
    mlc: z.boolean(),
    mlcRecord: z
      .object({ id: Uuid, mlcNo: z.string(), signed: z.boolean() })
      .nullable()
      .openapi({ description: 'The MLC number; the record itself needs er.mlc' }),
    disposition: DispositionType.nullable(),
    dispositionDetails: z.record(z.string(), z.unknown()).nullable(),
    dispositionAt: DateTime.nullable(),
    dispositionBy: Person.nullable(),
    admitDecisionAt: DateTime.nullable(),
    admissionRequestId: Uuid.nullable(),
    admissionId: Uuid.nullable(),
    leftErAt: DateTime.nullable(),
    minutesInEr: z.number().int(),
    triages: z.array(Triage),
    treatments: z.array(Treatment),
    notes: z.array(Note),
    codes: z.array(CodeBrief),
    version: z.number().int(),
  }),
);
export const DispositionResult = registry.register(
  'ErDispositionResult',
  z.object({
    visit: Visit,
    warnings: z.array(z.string()).openapi({
      description: 'e.g. MLC_RECORD_MISSING on a death or absconding of an MLC patient (inform the police)',
    }),
  }),
);
export const VisitSummary = registry.register(
  'ErVisitSummary',
  z.object({
    id: Uuid,
    visitNo: z.string(),
    patient: PatientBrief,
    arrivalMode: ArrivalMode,
    complaint: z.string(),
    status: VisitStatus,
    esi: Esi.nullable(),
    bay: BayRef.nullable(),
    mlc: z.boolean(),
    disposition: DispositionType.nullable(),
    arrivedAt: DateTime,
    leftErAt: DateTime.nullable(),
  }),
);
export const VisitListQuery = z.object({
  patientId: Uuid.optional().openapi({ description: 'Includes visits on records merged into this patient' }),
  status: z.enum(['OPEN', 'CLOSED', 'ALL']).default('ALL'),
  date: IsoDate.optional().openapi({ description: 'Arrivals on this IST day' }),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

// ---- track board (W2) ---------------------------------------------------------------------------------------------
export const BoardRow = registry.register(
  'ErBoardRow',
  z.object({
    visitId: Uuid,
    visitNo: z.string(),
    patient: PatientBrief,
    complaint: z.string(),
    status: VisitStatus,
    esi: Esi.nullable(),
    bay: BayRef.nullable(),
    doctor: Person.nullable(),
    mlc: z.boolean(),
    arrivedAt: DateTime,
    minutesInEr: z.number().int(),
    overTarget: z.boolean().openapi({ description: 'Not seen yet past the ESI door-to-doctor target (red)' }),
    retriageDue: z.boolean(),
    nextTriageAt: DateTime.nullable(),
    lab: z.object({
      pending: z.number().int(),
      critical: z.boolean(),
      tests: z.array(
        z.object({ code: z.string(), name: z.string(), status: z.string(), critical: z.boolean() }),
      ),
    }),
    disposition: DispositionType.nullable(),
    boardingMinutes: z.number().int().nullable(),
    activeCode: CodeBrief.nullable(),
  }),
);
export const PreAlert = registry.register(
  'ErPreAlert',
  z.object({
    id: Uuid,
    source: ArrivalMode,
    unitNo: z.string().nullable(),
    eta: DateTime,
    etaMinutes: z.number().int().openapi({ description: 'Minutes from now (negative = overdue)' }),
    complaint: z.string(),
    vitals: z.record(z.string(), z.unknown()),
    gender: z.string().nullable(),
    ageYears: z.number().int().nullable(),
    status: z.enum(['EXPECTED', 'ARRIVED', 'CANCELLED']),
    visitId: Uuid.nullable(),
    createdAt: DateTime,
  }),
);
export const Board = registry.register(
  'ErBoard',
  z.object({
    counts: z.object({
      inEr: z.number().int(),
      waitingTriage: z.number().int(),
      boarding: z.number().int(),
      boardingOverLimit: z
        .number()
        .int()
        .openapi({ description: 'Boarding longer than er.boardingAlertMinutes' }),
      lwbsToday: z.number().int(),
    }),
    rows: z.array(BoardRow).openapi({ description: 'Open visits, ESI 1 first, then by arrival' }),
    preAlerts: z.array(PreAlert),
    activeCodes: z.array(CodeBrief.extend({ location: z.string(), activatedAt: DateTime })),
  }),
);

// ---- pre-alerts ---------------------------------------------------------------------------------------------------
export const CreatePreAlert = registry.register(
  'ErCreatePreAlert',
  z.object({
    source: ArrivalMode.exclude(['WALK_IN']).default('AMBULANCE_108'),
    unitNo: Optional(30),
    etaMinutes: z.number().int().min(0).max(240),
    complaint: Text(300).min(2),
    vitals: Vitals.default({}),
    gender: Gender.optional(),
    ageYears: z.number().int().min(0).max(120).optional(),
  }),
);
export const CancelBody = registry.register('ErCancel', z.object({ reason: Reason }));

// ---- MLC (W3, F3) -------------------------------------------------------------------------------------------------
const Injury = z.object({
  site: Text(100).min(1).openapi({ description: 'e.g. "left parietal"' }),
  kind: Text(100).min(1).openapi({ description: 'e.g. "lacerated wound", "abrasion"' }),
  sizeCm: Optional(30).openapi({ description: 'e.g. "4×1"' }),
  x: z.number().min(0).max(1).optional().openapi({ description: 'Body-map point, 0–1 across' }),
  y: z.number().min(0).max(1).optional().openapi({ description: 'Body-map point, 0–1 down' }),
  view: z.enum(['FRONT', 'BACK']).optional(),
  note: Optional(300),
});
const BroughtBy = z.object({
  name: Optional(120),
  mobile: Mobile.nullish(),
  relation: Optional(60),
  goodSamaritan: z.boolean().default(false),
});
const PoliceIn = z.object({
  station: Optional(120),
  officer: Optional(120),
  intimatedAt: InDateTime.optional(),
  mode: z.enum(['PHONE', 'WRITTEN', 'PHONE_AND_WRITTEN', 'IN_PERSON']).optional(),
});
const MlcFields = {
  type: MlcType,
  broughtBy: BroughtBy.nullish().openapi({ description: 'Optional; never forced (Good Samaritan, BR-05)' }),
  incidentAt: InDateTime.nullish(),
  incidentPlace: Optional(200),
  identificationMarks: Optional(300),
  injuries: z.array(Injury).max(50).default([]),
  nature: InjuryNature.nullish(),
  police: PoliceIn.nullish().openapi({
    description: 'Police station and intimation time are required (422 MLC_INTIMATION_MISSING)',
  }),
};
export const CreateMlc = registry.register('ErCreateMlc', z.object(MlcFields));
export const UpdateMlc = registry.register(
  'ErUpdateMlc',
  z
    .object({
      version: z.number().int().min(1),
      type: MlcType.optional(),
      broughtBy: MlcFields.broughtBy,
      incidentAt: MlcFields.incidentAt,
      incidentPlace: MlcFields.incidentPlace.optional(),
      identificationMarks: MlcFields.identificationMarks.optional(),
      injuries: z.array(Injury).max(50).optional(),
      nature: MlcFields.nature,
      police: PoliceIn.optional(),
    })
    .openapi({ description: 'Only before signing (409 RECORD_SIGNED after)' }),
);
export const MlcAddendumInput = registry.register(
  'ErMlcAddendumInput',
  z.object({ text: Text(4000).min(3) }),
);
export const EvidenceInput = registry.register(
  'ErEvidenceInput',
  z.object({
    item: Text(200).min(2).openapi({ description: 'e.g. "clothes (shirt, jeans), sealed bag 1"' }),
    sealedBy: Text(120).min(2),
    handedTo: Text(160).min(2).openapi({ description: 'e.g. "Constable R. Yadav, PS Kotwali"' }),
    at: InDateTime.optional(),
  }),
);
export const Mlc = registry.register(
  'ErMlc',
  z.object({
    id: Uuid,
    mlcNo: z.string(),
    visitId: Uuid,
    visitNo: z.string(),
    patient: PatientBrief,
    type: MlcType,
    broughtBy: z.record(z.string(), z.unknown()).nullable(),
    incidentAt: DateTime.nullable(),
    incidentPlace: z.string().nullable(),
    identificationMarks: z.string().nullable(),
    injuries: z.array(z.record(z.string(), z.unknown())),
    nature: InjuryNature.nullable(),
    police: z.object({
      station: z.string(),
      officer: z.string().nullable(),
      intimatedAt: DateTime,
      mode: z.string().nullable(),
    }),
    evidence: z.array(
      z.object({ item: z.string(), sealedBy: z.string(), handedTo: z.string(), at: DateTime, by: Person }),
    ),
    signedBy: Person.nullable(),
    signedAt: DateTime.nullable(),
    addenda: z.array(z.object({ id: Uuid, text: z.string(), by: Person, at: DateTime })),
    createdBy: Person,
    createdAt: DateTime,
    version: z.number().int(),
  }),
);
export const MlcRow = registry.register(
  'ErMlcRow',
  z.object({
    id: Uuid,
    mlcNo: z.string(),
    visitNo: z.string(),
    patient: PatientBrief,
    type: MlcType,
    policeStation: z.string(),
    intimatedAt: DateTime,
    signed: z.boolean(),
    createdAt: DateTime,
  }),
);
export const MlcListQuery = z.object({
  from: IsoDate.optional(),
  to: IsoDate.optional(),
  patientId: Uuid.optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});

// ---- codes (F5, F6) -----------------------------------------------------------------------------------------------
export const ActivateCode = registry.register(
  'ErActivateCode',
  z.object({
    type: CodeType,
    location: Text(120).min(2).openapi({ description: 'e.g. "ER Resus-2", "Ward 7A bed 704"' }),
    visitId: Uuid.optional().openapi({ description: 'An ER visit (the patient comes from it)' }),
    patientId: Uuid.optional().openapi({ description: 'A patient outside the ER (ward, OPD)' }),
    doorAt: InDateTime.optional().openapi({
      description: 'Door time for STEMI / stroke (defaults to ER arrival)',
    }),
  }),
);
export const CodeEventInput = registry.register(
  'ErCodeEventInput',
  z
    .object({
      kind: CodeEventKind,
      milestone: Milestone.optional().openapi({ description: 'Required for kind MILESTONE' }),
      detail: Text(300).default(''),
      at: InDateTime.optional(),
    })
    .refine((v) => v.kind !== 'MILESTONE' || !!v.milestone, {
      path: ['milestone'],
      message: 'Required for a milestone',
    }),
);
export const CloseCode = registry.register(
  'ErCloseCode',
  z.object({ outcome: CodeOutcome, note: Optional(500) }),
);
export const CodeListQuery = z.object({
  status: z.enum(['ACTIVE', 'CLOSED', 'ALL']).default('ACTIVE'),
  type: CodeType.optional(),
  patientId: Uuid.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
const CodeEvent = z.object({
  id: Uuid,
  kind: CodeEventKind,
  milestone: z.string().nullable(),
  detail: z.string(),
  at: DateTime,
  by: Person,
});
export const Code = registry.register(
  'ErCode',
  z.object({
    id: Uuid,
    codeNo: z.string(),
    type: CodeType,
    location: z.string(),
    patient: PatientBrief.nullable(),
    visitId: Uuid.nullable(),
    status: z.enum(['ACTIVE', 'CLOSED']),
    activatedAt: DateTime,
    activatedBy: Person,
    teamArrivedAt: DateTime.nullable(),
    milestones: z.record(z.string(), z.string()),
    intervals: z.object({
      teamResponseSeconds: z.number().int().nullable(),
      doorToEcg: z.number().int().nullable(),
      doorToCt: z.number().int().nullable(),
      doorToNeedle: z.number().int().nullable(),
      doorToBalloon: z.number().int().nullable(),
    }),
    outcome: CodeOutcome.nullable(),
    closedAt: DateTime.nullable(),
    closedBy: Person.nullable(),
    events: z.array(CodeEvent),
  }),
);

// ---- OpenAPI paths -----------------------------------------------------------------------------------------------
const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });
type Method = 'get' | 'post' | 'patch';
function path(
  method: Method,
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
    tags: ['er'],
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

path('get', '/er/bays', 'listErBays', 'ER bays with the visit in each', {
  request: { query: BayListQuery },
  ok: [200, 'Bays', z.array(Bay)],
  errors: R,
});
path('post', '/er/bays', 'createErBay', 'Add an ER bay', {
  request: body(CreateBay),
  ok: [201, 'Created', Bay],
  errors: W,
});
path('patch', '/er/bays/{id}', 'updateErBay', 'Change or retire an ER bay', {
  request: { ...id, ...body(UpdateBay) },
  ok: [200, 'Changed', Bay],
  errors: W,
});
path('post', '/er/visits', 'createErVisit', 'Quick ER registration: known, new or unknown patient', {
  request: body(CreateVisit),
  ok: [201, 'The visit', Visit],
  errors: [...W, 423],
});
path('get', '/er/visits', 'listErVisits', "ER visits (a patient's ER history follows merges)", {
  request: { query: VisitListQuery },
  ok: [200, 'Visits, newest first', z.array(VisitSummary)],
  errors: R,
});
path('get', '/er/visits/{id}', 'getErVisit', 'An ER visit with triage, treatment, notes and codes', {
  request: id,
  ok: [200, 'The visit', Visit],
  errors: [401, 403, 404],
});
path('patch', '/er/visits/{id}', 'updateErVisit', 'Move bay, change the complaint or mark MLC', {
  request: { ...id, ...body(UpdateVisit) },
  ok: [200, 'The visit', Visit],
  errors: W,
});
path('post', '/er/triage/preview', 'previewErEsi', 'Red flags and the suggested ESI for these vitals', {
  request: body(EsiPreview),
  ok: [200, 'Suggestion', EsiSuggestion],
  errors: [400, 401, 403, 422],
});
path('post', '/er/visits/{id}/triage', 'triageErVisit', 'Triage or re-triage (ESI, vitals, red flags)', {
  request: { ...id, ...body(TriageInput) },
  ok: [201, 'The visit', Visit],
  errors: W,
});
path('post', '/er/visits/{id}/take', 'takeErVisit', 'The doctor takes the patient (door-to-doctor time)', {
  request: id,
  ok: [200, 'The visit', Visit],
  errors: W,
});
path(
  'post',
  '/er/visits/{id}/treatments',
  'addErTreatment',
  'Record treatment given (a service makes a charge)',
  {
    request: { ...id, ...body(CreateTreatment) },
    ok: [201, 'The visit', Visit],
    errors: W,
  },
);
path('post', '/er/visits/{id}/notes', 'addErNote', 'Add an ER note or an addendum', {
  request: { ...id, ...body(CreateNote) },
  ok: [201, 'The visit', Visit],
  errors: W,
});
path('post', '/er/visits/{id}/disposition', 'disposeErVisit', 'Admit, discharge, refer, LAMA / DAMA, death', {
  request: { ...id, ...body(DispositionInput) },
  ok: [200, 'The visit and any warnings', DispositionResult],
  errors: [...W, 423],
});
path('get', '/er/board', 'erBoard', 'The ER track board', { ok: [200, 'Board', Board], errors: R });
path('get', '/er/pre-alerts', 'listErPreAlerts', 'Ambulances expected', {
  ok: [200, 'Expected pre-alerts, soonest first', z.array(PreAlert)],
  errors: R,
});
path('post', '/er/pre-alerts', 'createErPreAlert', 'Record an ambulance pre-alert', {
  request: body(CreatePreAlert),
  ok: [201, 'Created', PreAlert],
  errors: W,
});
path('post', '/er/pre-alerts/{id}/cancel', 'cancelErPreAlert', 'Cancel a pre-alert', {
  request: { ...id, ...body(CancelBody) },
  ok: [200, 'Cancelled', PreAlert],
  errors: W,
});
path('post', '/er/visits/{id}/mlc', 'createErMlc', 'Register the MLC of a visit (police details required)', {
  request: { ...id, ...body(CreateMlc) },
  ok: [201, 'The MLC record', Mlc],
  errors: W,
});
path('get', '/er/mlc', 'listErMlc', 'The MLC register', {
  request: { query: MlcListQuery },
  ok: [200, 'MLC records, newest first', z.array(MlcRow)],
  errors: R,
});
path('get', '/er/mlc/{id}', 'getErMlc', 'An MLC record (privacy tier 3)', {
  request: id,
  ok: [200, 'The MLC record', Mlc],
  errors: [401, 403, 404],
});
path('patch', '/er/mlc/{id}', 'updateErMlc', 'Change an MLC record before it is signed', {
  request: { ...id, ...body(UpdateMlc) },
  ok: [200, 'The MLC record', Mlc],
  errors: W,
});
path('post', '/er/mlc/{id}/sign', 'signErMlc', 'Sign the MLC record (then addenda only)', {
  request: id,
  ok: [200, 'The MLC record', Mlc],
  errors: W,
});
path('post', '/er/mlc/{id}/addenda', 'addErMlcAddendum', 'Add an addendum to a signed MLC record', {
  request: { ...id, ...body(MlcAddendumInput) },
  ok: [201, 'The MLC record', Mlc],
  errors: W,
});
path('post', '/er/mlc/{id}/evidence', 'addErMlcEvidence', 'Record an evidence handover (chain of custody)', {
  request: { ...id, ...body(EvidenceInput) },
  ok: [201, 'The MLC record', Mlc],
  errors: W,
});
path('post', '/codes', 'activateCode', 'Activate an emergency code (the team is paged)', {
  request: body(ActivateCode),
  ok: [201, 'The code', Code],
  errors: W,
});
path('get', '/codes', 'listCodes', 'Emergency codes', {
  request: { query: CodeListQuery },
  ok: [200, 'Codes, newest first', z.array(Code)],
  errors: R,
});
path('get', '/codes/{id}', 'getCode', 'A code with its timeline', {
  request: id,
  ok: [200, 'The code', Code],
  errors: [401, 403, 404],
});
path('post', '/codes/{id}/events', 'addCodeEvent', 'Add a timeline entry (drug, shock, rhythm, milestone…)', {
  request: { ...id, ...body(CodeEventInput) },
  ok: [201, 'The code', Code],
  errors: W,
});
path('post', '/codes/{id}/close', 'closeCode', 'Close a code with its outcome', {
  request: { ...id, ...body(CloseCode) },
  ok: [200, 'The code', Code],
  errors: W,
});
