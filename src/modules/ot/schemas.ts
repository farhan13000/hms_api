// Operation theatre (A20, spec M09 OT part: W4–W6, F7–F10): request / response schemas and OpenAPI paths for theatres,
// procedures, surgeon privileges, surgery cases, PAC, pre-op, the WHO checklist, case times, the anaesthesia record,
// counts, specimens, notes, implants, OT consumables, recovery (PACU) and the OT board.
import { z } from 'zod';
import { problemResponses, registry } from '../../lib/openapi.js';
import { PREOP_ITEMS, TIME_EVENTS } from './rules.js';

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
const Person = z.object({ id: Uuid, name: z.string() });
const Ref = z.object({ id: Uuid, code: z.string(), name: z.string() });
const Code = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9][A-Z0-9_-]{0,19}$/, 'Letters, digits, - and _ (up to 20)');
export const IdParams = z.object({ id: Uuid });
const Bool = z
  .enum(['true', 'false'])
  .optional()
  .transform((v) => (v === undefined ? undefined : v === 'true'));

export const Side = z.enum(['L', 'R', 'BILATERAL', 'NA']);
export const AnaesthesiaType = z.enum(['GA', 'SA', 'EPIDURAL', 'BLOCK', 'LA', 'MAC']);
export const Priority = z.enum(['ELECTIVE', 'URGENT', 'EMERGENCY']);
export const CaseStatus = z.enum([
  'REQUESTED',
  'SCHEDULED',
  'PRE_OP_READY',
  'IN_OT',
  'PACU',
  'DONE',
  'POSTPONED',
  'CANCELLED',
]);
export const Stage = z.enum(['SIGN_IN', 'TIME_OUT', 'SIGN_OUT']);
export const StageParam = z
  .enum(['sign-in', 'time-out', 'sign-out'])
  .openapi({ description: 'WHO checklist stage' });
export const Fitness = z.enum(['FIT', 'FIT_WITH_RISK', 'UNFIT']);
export const AnaesthesiaKind = z.enum(['DRUG', 'VITALS', 'AIRWAY', 'FLUID', 'BLOOD', 'LOSS', 'EVENT']);
export const CountKind = z.enum(['SWAB', 'NEEDLE', 'INSTRUMENT', 'SET', 'OTHER']);
export const PacuDestination = z.enum(['WARD', 'ICU']);
export const TimeEvent = z.enum(TIME_EVENTS);
const Answer = z
  .union([z.literal(true), z.literal('NA')])
  .openapi({ description: 'true = done, "NA" = not applicable' });

// ---- masters -------------------------------------------------------------------------------------------------------
export const Theatre = registry.register(
  'OtTheatre',
  z.object({
    id: Uuid,
    code: z.string(),
    name: z.string(),
    complex: z.string(),
    emergencyReserved: z.boolean(),
    store: Ref.nullable().openapi({ description: 'The OT store implants and consumables come from' }),
    sortOrder: z.number().int(),
    isActive: z.boolean(),
  }),
);
export const TheatreListQuery = z.object({ includeInactive: Bool, complex: Text(30).optional() });
export const CreateTheatre = registry.register(
  'OtCreateTheatre',
  z.object({
    code: Code,
    name: Text(60).min(2),
    complex: Code.default('MAIN'),
    emergencyReserved: z.boolean().default(false),
    storeId: Uuid.nullish().openapi({ description: 'An OT-type stock store' }),
    sortOrder: z.number().int().min(0).max(999).default(0),
  }),
);
export const UpdateTheatre = registry.register(
  'OtUpdateTheatre',
  z
    .object({
      name: Text(60).min(2).optional(),
      complex: Code.optional(),
      emergencyReserved: z.boolean().optional(),
      storeId: Uuid.nullable().optional(),
      sortOrder: z.number().int().min(0).max(999).optional(),
      isActive: z.boolean().optional(),
    })
    .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to change' }),
);

export const Procedure = registry.register(
  'OtProcedure',
  z.object({
    id: Uuid,
    code: z.string(),
    name: z.string(),
    sideRequired: z.boolean(),
    defaultMinutes: z.number().int(),
    implantExpected: z.boolean(),
    surgeonService: Ref.nullable(),
    anaesthetistService: Ref.nullable(),
    isActive: z.boolean(),
  }),
);
export const ProcedureListQuery = z.object({ includeInactive: Bool, search: Text(60).optional() });
export const CreateProcedure = registry.register(
  'OtCreateProcedure',
  z.object({
    code: Code,
    name: Text(120).min(2),
    sideRequired: z.boolean().default(true),
    defaultMinutes: z.number().int().min(5).max(1440).default(60),
    implantExpected: z.boolean().default(false),
    surgeonServiceId: Uuid.nullish().openapi({ description: 'Rate-list service for the surgeon fee' }),
    anaesthetistServiceId: Uuid.nullish().openapi({
      description: 'Rate-list service for the anaesthetist fee',
    }),
  }),
);
export const UpdateProcedure = registry.register(
  'OtUpdateProcedure',
  z
    .object({
      name: Text(120).min(2).optional(),
      sideRequired: z.boolean().optional(),
      defaultMinutes: z.number().int().min(5).max(1440).optional(),
      implantExpected: z.boolean().optional(),
      surgeonServiceId: Uuid.nullable().optional(),
      anaesthetistServiceId: Uuid.nullable().optional(),
      isActive: z.boolean().optional(),
    })
    .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to change' }),
);

export const Privilege = registry.register(
  'OtPrivilege',
  z.object({
    id: Uuid,
    doctor: Person,
    procedure: Ref,
    isActive: z.boolean(),
  }),
);
export const PrivilegeListQuery = z.object({ doctorId: Uuid.optional(), procedureId: Uuid.optional() });
export const GrantPrivilege = registry.register(
  'OtGrantPrivilege',
  z.object({ doctorId: Uuid, procedureId: Uuid }),
);
export const UpdatePrivilege = registry.register('OtUpdatePrivilege', z.object({ isActive: z.boolean() }));

// ---- cases ---------------------------------------------------------------------------------------------------------
const PatientBrief = z.object({
  id: Uuid,
  uhid: z.string(),
  fullName: z.string(),
  gender: z.string(),
  ageYears: z.number().int().nullable(),
});
const Readiness = z.object({ ready: z.boolean(), missing: z.array(z.string()) });

export const CaseSummary = registry.register(
  'OtCaseSummary',
  z.object({
    id: Uuid,
    caseNo: z.string(),
    status: CaseStatus,
    priority: Priority,
    patient: PatientBrief,
    admissionId: Uuid,
    ipNo: z.string(),
    procedure: Ref,
    procedureDetail: z.string(),
    side: Side,
    surgeon: Person,
    anaesthetist: Person.nullable(),
    anaesthesiaType: AnaesthesiaType,
    theatre: Ref.nullable(),
    schedStart: DateTime.nullable(),
    schedEnd: DateTime.nullable(),
    expectedMinutes: z.number().int(),
    stage: z
      .enum(['NONE', 'SIGN_IN', 'TIME_OUT', 'INCISION', 'CLOSURE', 'SIGN_OUT', 'OUT', 'PACU_OUT'])
      .openapi({ description: 'The last step done (board colour, family tracker)' }),
    readiness: Readiness,
    delayedMinutes: z
      .number()
      .int()
      .openapi({ description: 'Minutes past the slot start without the patient in the OT (0 = on time)' }),
  }),
);

const ItemDef = z.object({ key: z.string(), label: z.string(), allowNa: z.boolean() });
const ItemProblem = z.object({ key: z.string(), message: z.string() });
const Pac = z.object({
  id: Uuid,
  asa: z.number().int(),
  asaEmergency: z.boolean(),
  airway: z.object({
    mallampati: z.number().int(),
    mouthOpening: z.string().nullable(),
    neckMovement: z.string().nullable(),
    difficultAirway: z.boolean(),
  }),
  comorbidities: z.array(z.string()),
  investigations: z.string(),
  plan: z.string(),
  fitness: Fitness,
  validTill: z.string(),
  by: Person,
  at: DateTime,
});
const Preop = z.object({
  items: z.record(z.string(), z.unknown()),
  npoSince: DateTime.nullable(),
  complete: z.boolean(),
  problems: z.array(ItemProblem),
  by: Person,
  updatedAt: DateTime,
});
const Checklist = z.object({
  stage: Stage,
  items: z.record(z.string(), z.unknown()),
  team: z.array(z.object({ name: z.string(), role: z.string() })),
  completedBy: Person,
  completedAt: DateTime,
});
const AnaesthesiaEntry = z.object({
  id: Uuid,
  kind: AnaesthesiaKind,
  at: DateTime,
  data: z.record(z.string(), z.unknown()),
  by: Person,
});
const CountLine = z.object({
  id: Uuid,
  kind: CountKind,
  item: z.string(),
  startQty: z.number().int(),
  addedQty: z.number().int(),
  finalQty: z.number().int().nullable(),
  match: z.boolean(),
});
const Specimen = z.object({
  id: Uuid,
  description: z.string(),
  site: z.string().nullable(),
  histopathology: z.boolean(),
  labelled: z.boolean(),
  by: Person,
  at: DateTime,
});
const Note = z.object({ id: Uuid, text: z.string(), by: Person, at: DateTime });
const Implant = z.object({
  id: Uuid,
  item: Ref,
  lot: z.string(),
  serial: z.string().nullable(),
  udi: z.string().nullable(),
  gtin: z.string().nullable(),
  manual: z.boolean(),
  verifiedBy: Person.nullable(),
  stickerUrl: z.string().nullable(),
  consignment: z.boolean(),
  by: Person,
  at: DateTime,
});
const Consumption = z.object({
  id: Uuid,
  item: Ref,
  qty: z.number().int(),
  picks: z.array(z.object({ batchId: Uuid, batchNo: z.string(), qty: z.number().int() })),
  note: z.string().nullable(),
  by: Person,
  at: DateTime,
});
const AldreteScore = z.object({
  activity: z.number().int().min(0).max(2),
  respiration: z.number().int().min(0).max(2),
  circulation: z.number().int().min(0).max(2),
  consciousness: z.number().int().min(0).max(2),
  saturation: z.number().int().min(0).max(2),
});
const PacuEntry = z.object({
  id: Uuid,
  aldrete: AldreteScore,
  aldreteTotal: z.number().int(),
  pain: z.number().int(),
  vitals: z.record(z.string(), z.unknown()).nullable(),
  note: z.string().nullable(),
  by: Person,
  at: DateTime,
});
const Handover = z.object({
  situation: Text(1000).min(2),
  background: Text(1000).default(''),
  assessment: Text(1000).default(''),
  recommendation: Text(1000).default(''),
});
const Addendum = z.object({
  id: Uuid,
  record: z.enum(['CHECKLIST', 'ANAESTHESIA']),
  stage: Stage.nullable(),
  text: z.string(),
  by: Person,
  at: DateTime,
});

export const Case = registry.register(
  'OtCase',
  CaseSummary.extend({
    diagnosis: z.string(),
    assistant: z.string().nullable(),
    requirements: z.string(),
    emrOrderId: Uuid.nullable(),
    emergencyOverride: z.object({ reason: z.string(), by: Person, at: DateTime }).nullable(),
    reason: z.string().nullable().openapi({ description: 'Last postpone / cancel reason' }),
    times: z.object({
      inOt: DateTime.nullable(),
      induction: DateTime.nullable(),
      incision: DateTime.nullable(),
      closure: DateTime.nullable(),
      out: DateTime.nullable(),
      pacuOut: DateTime.nullable(),
    }),
    pac: Pac.nullable().openapi({ description: 'The latest PAC' }),
    preop: Preop.nullable(),
    preopItems: z.array(ItemDef),
    checklistItems: z.object({
      SIGN_IN: z.array(ItemDef),
      TIME_OUT: z.array(ItemDef),
      SIGN_OUT: z.array(ItemDef),
    }),
    checklists: z.array(Checklist),
    incisionAllowed: z.boolean().openapi({ description: 'The time-out is complete (spec BR-10)' }),
    signOutBlockers: z
      .array(z.string())
      .openapi({ description: 'What stops the sign-out now: closure, counts, specimens, implants' }),
    anaesthesia: z.object({
      entries: z.array(AnaesthesiaEntry),
      signedBy: Person.nullable(),
      signedAt: DateTime.nullable(),
    }),
    notes: z.array(Note),
    counts: z.array(CountLine),
    countMismatches: z.array(
      z.object({
        kind: CountKind,
        item: z.string(),
        expected: z.number().int(),
        final: z.number().int().nullable(),
      }),
    ),
    specimens: z.array(Specimen),
    implants: z.array(Implant),
    consumption: z.array(Consumption),
    pacu: z.object({
      entries: z.array(PacuEntry),
      destination: PacuDestination.nullable(),
      handover: Handover.nullable(),
      dischargedBy: Person.nullable(),
    }),
    addenda: z.array(Addendum),
    version: z.number().int(),
  }),
);
export const CaseResult = registry.register(
  'OtCaseResult',
  z.object({
    case: Case,
    warnings: z.array(z.string()).openapi({
      description: 'Done, but something next to it was not (a charge without a rate, an IPD step)',
    }),
  }),
);

export const CaseListQuery = z.object({
  status: CaseStatus.optional(),
  patientId: Uuid.optional(),
  admissionId: Uuid.optional(),
  surgeonId: Uuid.optional(),
  theatreId: Uuid.optional(),
  from: IsoDate.optional(),
  to: IsoDate.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export const BoardQuery = z.object({
  date: IsoDate.optional().openapi({ description: 'Default today (IST)' }),
  complex: Text(30).optional(),
});
export const Board = registry.register(
  'OtBoard',
  z.object({
    date: z.string(),
    theatres: z.array(z.object({ theatre: Theatre, cases: z.array(CaseSummary) })),
    waiting: z
      .array(CaseSummary)
      .openapi({ description: 'Requested or postponed cases without a slot (emergencies first)' }),
  }),
);

export const CreateCase = registry.register(
  'OtCreateCase',
  z.object({
    admissionId: Uuid,
    procedureId: Uuid,
    procedureDetail: Text(200).default(''),
    diagnosis: Text(300).default(''),
    side: Side,
    surgeonId: Uuid.openapi({ description: 'A doctor with the privilege for the procedure (spec BR-08)' }),
    assistant: Optional(120),
    anaesthetistId: Uuid.nullish(),
    anaesthesiaType: AnaesthesiaType,
    priority: Priority.default('ELECTIVE'),
    expectedMinutes: z
      .number()
      .int()
      .min(5)
      .max(1440)
      .optional()
      .openapi({ description: "Default: the procedure's" }),
    requirements: Text(1000).default('').openapi({ description: 'Equipment, implant, blood, position' }),
    emrOrderId: Uuid.nullish().openapi({ description: 'The EMR procedure order this books' }),
  }),
);
export const ScheduleCase = registry.register(
  'OtScheduleCase',
  z.object({
    theatreId: Uuid,
    start: InDateTime,
    expectedMinutes: z.number().int().min(5).max(1440).optional(),
    anaesthetistId: Uuid.nullish().openapi({ description: 'Set or change the anaesthetist with the slot' }),
  }),
);
export const ReasonBody = registry.register('OtReason', z.object({ reason: Reason }));

export const PacInput = registry.register(
  'OtPacInput',
  z.object({
    asa: z.number().int().min(1).max(6),
    asaEmergency: z.boolean().default(false),
    airway: z.object({
      mallampati: z.number().int().min(1).max(4),
      mouthOpening: Optional(60),
      neckMovement: Optional(60),
      difficultAirway: z.boolean().default(false),
    }),
    comorbidities: z.array(Text(80).min(1)).max(30).default([]),
    investigations: Text(2000).default(''),
    plan: Text(2000).default(''),
    fitness: Fitness,
    validTill: IsoDate.optional().openapi({ description: 'Default: today + ot.pacValidDays' }),
  }),
);
const preopKeys = PREOP_ITEMS.map((i) => i.key) as [string, ...string[]];
export const PreopInput = registry.register(
  'OtPreopInput',
  z.object({
    items: z.partialRecord(z.enum(preopKeys), Answer).openapi({
      description: `Pre-op items (${preopKeys.join(', ')}); partial saves are fine, the case turns PRE_OP_READY when all are done`,
    }),
    npoSince: InDateTime.nullish(),
  }),
);

const TeamMember = z.object({ name: Text(120).min(2), role: Text(40).min(2) });
export const ChecklistInput = registry.register(
  'OtChecklistInput',
  z.object({
    items: z
      .record(z.string().max(40), Answer)
      .openapi({ description: 'Every item of the stage (see checklistItems)' }),
    team: z.array(TeamMember).min(1).max(20),
    scan: Text(64)
      .optional()
      .openapi({ description: 'Sign-in: the wristband / card scan (UHID or IP number)' }),
    antibioticGivenAt: InDateTime.optional().openapi({
      description:
        'Time-out: when the prophylactic antibiotic was given (needed when antibioticGiven is true)',
    }),
    emergencyReason: Reason.optional().openapi({
      description:
        'Sign-in of an urgent / emergency case that is not PRE_OP_READY: why it cannot wait (logged)',
    }),
  }),
);
export const TimeInput = registry.register(
  'OtTimeInput',
  z.object({
    event: TimeEvent,
    at: InDateTime.optional().openapi({ description: 'Default now' }),
    emergencyReason: Reason.optional().openapi({
      description: 'IN_OT of an urgent / emergency case not ready',
    }),
  }),
);

const Num = (min: number, max: number) => z.number().min(min).max(max);
const DrugData = z.object({
  drug: Text(80).min(1),
  dose: Num(0, 100_000),
  unit: Text(20).min(1),
  route: Text(20).min(1),
});
const VitalsData = z
  .object({
    hr: Num(0, 300).optional(),
    sbp: Num(0, 300).optional(),
    dbp: Num(0, 250).optional(),
    spo2: Num(0, 100).optional(),
    etco2: Num(0, 150).optional(),
    temp: Num(25, 45).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'At least one value' });
const AirwayData = z.object({ device: Text(60).min(1), size: Optional(20), grade: Optional(20) });
const VolumeData = z.object({ name: Text(80).min(1), volumeMl: Num(0, 20_000) });
const LossData = z.object({ kind: Text(40).min(1), volumeMl: Num(0, 20_000) });
const EventData = z.object({ event: Text(300).min(1), action: Text(300).default('') });
const When = { at: InDateTime.optional() };
export const AnaesthesiaEntryInput = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('DRUG'), ...When, data: DrugData }),
  z.object({ kind: z.literal('VITALS'), ...When, data: VitalsData }),
  z.object({ kind: z.literal('AIRWAY'), ...When, data: AirwayData }),
  z.object({ kind: z.literal('FLUID'), ...When, data: VolumeData }),
  z.object({ kind: z.literal('BLOOD'), ...When, data: VolumeData }),
  z.object({ kind: z.literal('LOSS'), ...When, data: LossData }),
  z.object({ kind: z.literal('EVENT'), ...When, data: EventData }),
]);
export const AnaesthesiaInput = registry.register(
  'OtAnaesthesiaInput',
  z.object({ entries: z.array(AnaesthesiaEntryInput).min(1).max(100) }),
);
export const AddendumInput = registry.register('OtAddendumInput', z.object({ text: Text(2000).min(3) }));

export const CountsInput = registry.register(
  'OtCountsInput',
  z.object({
    lines: z
      .array(
        z.object({
          kind: CountKind,
          item: Text(120).min(1),
          startQty: z.number().int().min(0).max(10_000),
          addedQty: z.number().int().min(0).max(10_000).default(0),
          finalQty: z.number().int().min(0).max(10_000).nullish(),
        }),
      )
      .min(1)
      .max(100)
      .openapi({ description: 'Lines are added or updated by kind + item; lines not sent are kept' }),
  }),
);
export const SpecimenInput = registry.register(
  'OtSpecimenInput',
  z.object({
    description: Text(300).min(2),
    site: Optional(120),
    histopathology: z.boolean().default(true),
    labelled: z.boolean().default(true),
  }),
);
export const NoteInput = registry.register('OtNoteInput', z.object({ text: Text(4000).min(2) }));
const Witness = z.object({ username: Text(60).min(1), password: z.string().min(1).max(200) });
export const ImplantInput = registry.register(
  'OtImplantInput',
  z
    .object({
      scan: Text(120).optional().openapi({ description: 'The item barcode (or item code) as scanned' }),
      itemId: Uuid.optional(),
      lot: Text(40)
        .min(1)
        .openapi({ description: 'Lot / batch number (a batch of the item in the OT store)' }),
      serial: Optional(60),
      udi: Optional(120),
      gtin: Optional(20),
      manual: z.boolean().default(false).openapi({ description: 'Typed in: the barcode would not scan' }),
      witness: Witness.optional().openapi({ description: 'Required when manual: a second person verifies' }),
    })
    .refine((v) => !!v.scan || !!v.itemId, { message: 'Scan the barcode or choose the item', path: ['scan'] })
    .refine((v) => !v.manual || !!v.witness, {
      message: 'A second person verifies a typed-in implant',
      path: ['witness'],
    }),
);
export const ConsumptionInput = registry.register(
  'OtConsumptionInput',
  z.object({ itemId: Uuid, qty: z.number().int().min(1).max(1000), note: Optional(300) }),
);
export const PacuInput = registry.register(
  'OtPacuInput',
  z.object({
    aldrete: AldreteScore,
    pain: z.number().int().min(0).max(10),
    vitals: VitalsData.optional(),
    note: Optional(500),
  }),
);
export const PacuDischargeInput = registry.register(
  'OtPacuDischargeInput',
  z
    .object({
      destination: PacuDestination,
      icuWardId: Uuid.optional().openapi({
        description: 'Required for ICU: the ICU ward the transfer is asked to',
      }),
      handover: Handover,
    })
    .refine((v) => v.destination !== 'ICU' || !!v.icuWardId, {
      message: 'Choose the ICU',
      path: ['icuWardId'],
    }),
);
export const ImplantParams = z.object({ id: Uuid, implantId: Uuid });
export const StickerQuery = z.object({});

// ---- OpenAPI paths -----------------------------------------------------------------------------------------------
const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });
function path(
  method: 'get' | 'post' | 'patch' | 'put',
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
    tags: ['ot'],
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

path('get', '/ot/theatres', 'listOtTheatres', 'Operating theatres', {
  request: { query: TheatreListQuery },
  ok: [200, 'Theatres', z.array(Theatre)],
  errors: R,
});
path('post', '/ot/theatres', 'createOtTheatre', 'Add a theatre', {
  request: body(CreateTheatre),
  ok: [201, 'Created', Theatre],
  errors: W,
});
path('patch', '/ot/theatres/{id}', 'updateOtTheatre', 'Change or retire a theatre', {
  request: { ...id, ...body(UpdateTheatre) },
  ok: [200, 'Changed', Theatre],
  errors: W,
});
path('get', '/ot/procedures', 'listOtProcedures', 'Surgical procedures', {
  request: { query: ProcedureListQuery },
  ok: [200, 'Procedures', z.array(Procedure)],
  errors: R,
});
path('post', '/ot/procedures', 'createOtProcedure', 'Add a procedure', {
  request: body(CreateProcedure),
  ok: [201, 'Created', Procedure],
  errors: W,
});
path('patch', '/ot/procedures/{id}', 'updateOtProcedure', 'Change or retire a procedure', {
  request: { ...id, ...body(UpdateProcedure) },
  ok: [200, 'Changed', Procedure],
  errors: W,
});
path('get', '/ot/privileges', 'listOtPrivileges', 'Surgeon privileges', {
  request: { query: PrivilegeListQuery },
  ok: [200, 'Privileges', z.array(Privilege)],
  errors: R,
});
path('post', '/ot/privileges', 'grantOtPrivilege', 'Let a surgeon perform a procedure', {
  request: body(GrantPrivilege),
  ok: [201, 'Granted (or re-activated)', Privilege],
  errors: W,
});
path('patch', '/ot/privileges/{id}', 'updateOtPrivilege', 'Withdraw or restore a privilege', {
  request: { ...id, ...body(UpdatePrivilege) },
  ok: [200, 'Changed', Privilege],
  errors: W,
});

path('post', '/ot/cases', 'createOtCase', 'Request a surgery (book a case)', {
  request: body(CreateCase),
  ok: [201, 'The case', Case],
  errors: W,
});
path('get', '/ot/cases', 'listOtCases', 'Surgery cases', {
  request: { query: CaseListQuery },
  ok: [200, 'Cases, newest slot first', z.array(CaseSummary)],
  errors: R,
});
path('get', '/ot/board', 'getOtBoard', 'OT schedule board for a day', {
  request: { query: BoardQuery },
  ok: [200, 'Board', Board],
  errors: R,
});
path('get', '/ot/cases/{id}', 'getOtCase', 'A case with every record', {
  request: id,
  ok: [200, 'The case', Case],
  errors: [401, 403, 404],
});
path(
  'patch',
  '/ot/cases/{id}/schedule',
  'scheduleOtCase',
  'Give the case a theatre slot (409 OT_SLOT_CONFLICT)',
  {
    request: { ...id, ...body(ScheduleCase) },
    ok: [200, 'The case', Case],
    errors: W,
  },
);
path('post', '/ot/cases/{id}/postpone', 'postponeOtCase', 'Postpone (the slot is freed)', {
  request: { ...id, ...body(ReasonBody) },
  ok: [200, 'The case', Case],
  errors: W,
});
path('post', '/ot/cases/{id}/cancel', 'cancelOtCase', 'Cancel the case', {
  request: { ...id, ...body(ReasonBody) },
  ok: [200, 'The case', Case],
  errors: W,
});
path('post', '/ot/cases/{id}/pac', 'recordOtPac', 'Pre-anaesthesia check', {
  request: { ...id, ...body(PacInput) },
  ok: [201, 'The case', Case],
  errors: W,
});
path('post', '/ot/cases/{id}/preop', 'saveOtPreop', 'Pre-op checklist (partial saves allowed)', {
  request: { ...id, ...body(PreopInput) },
  ok: [200, 'The case', Case],
  errors: W,
});
path('post', '/ot/cases/{id}/checklist/{stage}', 'completeOtChecklist', 'Complete a WHO checklist stage', {
  request: { params: z.object({ id: Uuid, stage: StageParam }), ...body(ChecklistInput) },
  ok: [201, 'The case', CaseResult],
  errors: W,
});
path(
  'post',
  '/ot/cases/{id}/checklist/{stage}/addenda',
  'addOtChecklistAddendum',
  'Correct a completed stage',
  {
    request: { params: z.object({ id: Uuid, stage: StageParam }), ...body(AddendumInput) },
    ok: [201, 'The case', Case],
    errors: W,
  },
);
path('post', '/ot/cases/{id}/times', 'recordOtTime', 'Record in OT / induction / incision / closure / out', {
  request: { ...id, ...body(TimeInput) },
  ok: [200, 'The case', CaseResult],
  errors: W,
});
path('post', '/ot/cases/{id}/anaesthesia', 'addOtAnaesthesiaEntries', 'Anaesthesia record entries', {
  request: { ...id, ...body(AnaesthesiaInput) },
  ok: [201, 'The case', Case],
  errors: W,
});
path('post', '/ot/cases/{id}/anaesthesia/sign', 'signOtAnaesthesia', 'Sign (close) the anaesthesia record', {
  request: id,
  ok: [200, 'The case', Case],
  errors: W,
});
path(
  'post',
  '/ot/cases/{id}/anaesthesia/addenda',
  'addOtAnaesthesiaAddendum',
  'Addendum to a signed record',
  {
    request: { ...id, ...body(AddendumInput) },
    ok: [201, 'The case', Case],
    errors: W,
  },
);
path('put', '/ot/cases/{id}/counts', 'saveOtCounts', 'Swab / needle / instrument counts', {
  request: { ...id, ...body(CountsInput) },
  ok: [200, 'The case', Case],
  errors: W,
});
path('post', '/ot/cases/{id}/specimens', 'addOtSpecimen', 'Record a specimen', {
  request: { ...id, ...body(SpecimenInput) },
  ok: [201, 'The case', Case],
  errors: W,
});
path('post', '/ot/cases/{id}/notes', 'addOtNote', 'Intra-op note', {
  request: { ...id, ...body(NoteInput) },
  ok: [201, 'The case', Case],
  errors: W,
});
// implants and consumables move stock and money: the route needs an Idempotency-Key (idempotency middleware)
const idem = z.object({ 'Idempotency-Key': z.string().min(8).max(255) });
path(
  'post',
  '/ot/cases/{id}/implants',
  'addOtImplant',
  'Implant scan: stock out of the OT store, charged once',
  {
    request: { ...id, headers: idem, ...body(ImplantInput) },
    ok: [201, 'The case', Case],
    errors: W,
  },
);
registry.registerPath({
  method: 'post',
  path: '/ot/cases/{id}/implants/{implantId}/sticker',
  operationId: 'uploadOtImplantSticker',
  tags: ['ot'],
  security: [{ bearerAuth: [] }],
  summary: 'Photo of the implant sticker (the raw JPEG / PNG / PDF as the body)',
  request: {
    params: ImplantParams,
    body: {
      content: {
        'image/jpeg': { schema: z.string().openapi({ format: 'binary' }) },
        'image/png': { schema: z.string().openapi({ format: 'binary' }) },
        'application/pdf': { schema: z.string().openapi({ format: 'binary' }) },
      },
    },
  },
  responses: {
    201: { description: 'The case', ...json(Case) },
    ...problemResponses(401, 403, 404, 413, 415, 422),
  },
});
path(
  'post',
  '/ot/cases/{id}/consumption',
  'addOtConsumption',
  'Drug / consumable used (FEFO from the OT store)',
  {
    request: { ...id, headers: idem, ...body(ConsumptionInput) },
    ok: [201, 'The case', Case],
    errors: W,
  },
);
path('post', '/ot/cases/{id}/pacu', 'addOtPacuEntry', 'Recovery score (Aldrete, pain)', {
  request: { ...id, ...body(PacuInput) },
  ok: [201, 'The case', Case],
  errors: W,
});
path(
  'post',
  '/ot/cases/{id}/pacu/discharge',
  'dischargeOtPacu',
  'Discharge from recovery to the ward / ICU',
  {
    request: { ...id, ...body(PacuDischargeInput) },
    ok: [200, 'The case', CaseResult],
    errors: W,
  },
);
