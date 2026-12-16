// Nursing (A12): request / response schemas and OpenAPI paths for ward vitals with NEWS2, the admission assessment,
// risk scores, intake / output, shift notes, handovers, care tasks and the MAR.
import { z } from 'zod';
import { problemResponses, registry } from '../../lib/openapi.js';

const DateTime = z.string().openapi({ format: 'date-time' });
const Uuid = z.uuid();
const Text = (max: number) => z.string().trim().max(max);
const Person = z.object({ id: Uuid, name: z.string() });
const Reason = z.string().trim().min(3, 'Give a reason (at least 3 characters)').max(500);
const At = DateTime.optional().openapi({ description: 'When it happened (default now)' });

export const AdmissionParams = z.object({ admissionId: Uuid });
export const IdParams = z.object({ id: Uuid });
export const Shift = z.enum(['MORNING', 'EVENING', 'NIGHT']);

// ---- ward overview ----------------------------------------------------------------------------------------------
export const WardQuery = z.object({
  wardId: Uuid.optional(),
  doctorId: Uuid.optional().openapi({
    description: 'Only this admitting doctor\'s patients ("my patients")',
  }),
});
export const WardPatient = registry.register(
  'NursingWardPatient',
  z.object({
    admissionId: Uuid,
    ipNo: z.string(),
    patient: z.object({
      id: Uuid,
      uhid: z.string(),
      fullName: z.string(),
      gender: z.string(),
      ageYears: z.number().nullable(),
    }),
    bed: z.object({ code: z.string(), wardName: z.string() }).nullable(),
    doctor: z.object({ id: Uuid, name: z.string() }),
    status: z.string(),
    news2: z.number().int().nullable(),
    news2Risk: z.enum(['LOW', 'LOW_MEDIUM', 'MEDIUM', 'HIGH']).nullable(),
    vitalsDueAt: DateTime.nullable(),
    vitalsOverdue: z.boolean(),
    dosesDueNow: z.number().int(),
    dosesOverdue: z.number().int(),
    openTasks: z.number().int(),
    fallRisk: z.string().nullable(),
    pressureRisk: z.string().nullable(),
  }),
);
export const WardOverview = registry.register(
  'NursingWardOverview',
  z.object({ items: z.array(WardPatient), asOf: DateTime }),
);

// ---- vitals -----------------------------------------------------------------------------------------------------
const num = (min: number, max: number, int = false) =>
  (int ? z.number().int() : z.number()).min(min).max(max).nullable().optional();
export const RecordWardVitals = registry.register(
  'NursingRecordVitals',
  z
    .object({
      temperatureF: num(80, 115),
      pulse: num(0, 300, true),
      bpSystolic: num(0, 300, true),
      bpDiastolic: num(0, 200, true),
      respRate: num(0, 100, true),
      spo2: num(0, 100, true),
      weightKg: num(0.2, 400),
      onOxygen: z.boolean().nullable().optional(),
      consciousness: z.enum(['A', 'C', 'V', 'P', 'U']).nullable().optional().openapi({
        description: 'ACVPU: alert, new confusion, voice, pain, unresponsive',
      }),
      at: At,
      confirmOutOfRange: z.boolean().default(false),
    })
    .refine(
      (v) => [v.temperatureF, v.pulse, v.bpSystolic, v.respRate, v.spo2, v.weightKg].some((x) => x != null),
      {
        message: 'Enter at least one vital sign',
        path: ['pulse'],
      },
    )
    .refine((v) => (v.bpSystolic == null) === (v.bpDiastolic == null), {
      message: 'Enter both systolic and diastolic BP',
      path: ['bpDiastolic'],
    }),
);
export const WardVitals = registry.register(
  'NursingVitals',
  z.object({
    id: Uuid,
    admissionId: Uuid,
    temperatureF: z.number().nullable(),
    pulse: z.number().int().nullable(),
    bpSystolic: z.number().int().nullable(),
    bpDiastolic: z.number().int().nullable(),
    respRate: z.number().int().nullable(),
    spo2: z.number().int().nullable(),
    weightKg: z.number().nullable(),
    onOxygen: z.boolean().nullable(),
    consciousness: z.string().nullable(),
    news2: z.number().int().nullable().openapi({ description: 'Null when a NEWS2 parameter is missing' }),
    news2Risk: z.enum(['LOW', 'LOW_MEDIUM', 'MEDIUM', 'HIGH']).nullable(),
    outOfRange: z.boolean(),
    recordedBy: Person,
    at: DateTime,
  }),
);
export const VitalsChart = registry.register(
  'NursingVitalsChart',
  z.object({
    items: z.array(WardVitals),
    everyHours: z
      .number()
      .int()
      .openapi({ description: "From the doctor's VITALS order, else the ward default" }),
    nextDueAt: DateTime,
    overdue: z.boolean(),
  }),
);

// ---- assessment / risk scores -------------------------------------------------------------------------------------
export const SaveAssessment = registry.register(
  'NursingSaveAssessment',
  z.object({
    data: z
      .record(z.string().max(60), z.unknown())
      .refine((v) => JSON.stringify(v).length <= 50_000, 'Too long')
      .openapi({
        description: 'Sections of the admission assessment (vitals on arrival, skin, mobility, diet …)',
      }),
  }),
);
export const Assessment = registry.register(
  'NursingAssessment',
  z.object({
    id: Uuid,
    admissionId: Uuid,
    data: z.record(z.string(), z.unknown()),
    createdBy: Person,
    updatedBy: Person,
    createdAt: DateTime,
    updatedAt: DateTime,
  }),
);

const Morse = z.object({
  historyOfFalling: z.boolean(),
  secondaryDiagnosis: z.boolean(),
  ambulatoryAid: z.enum(['NONE', 'CRUTCHES_CANE_WALKER', 'FURNITURE']),
  ivOrHeparinLock: z.boolean(),
  gait: z.enum(['NORMAL', 'WEAK', 'IMPAIRED']),
  mentalStatus: z.enum(['ORIENTED', 'FORGETS_LIMITATIONS']),
});
const Point = (max: number) => z.number().int().min(1).max(max);
const Braden = z.object({
  sensoryPerception: Point(4),
  moisture: Point(4),
  activity: Point(4),
  mobility: Point(4),
  nutrition: Point(4),
  frictionShear: Point(3),
});
export const RecordRiskScore = registry.register(
  'NursingRecordRiskScore',
  z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('MORSE'), items: Morse }),
    z.object({ kind: z.literal('BRADEN'), items: Braden }),
  ]),
);
export const RiskScore = registry.register(
  'NursingRiskScore',
  z.object({
    id: Uuid,
    admissionId: Uuid,
    kind: z.enum(['MORSE', 'BRADEN']),
    items: z.record(z.string(), z.unknown()),
    score: z.number().int(),
    level: z.string(),
    recordedBy: Person,
    at: DateTime,
  }),
);
export const RiskScoreList = registry.register(
  'NursingRiskScoreList',
  z.object({ items: z.array(RiskScore) }),
);

// ---- intake / output ----------------------------------------------------------------------------------------------
export const IoKind = {
  INTAKE: ['ORAL', 'IV', 'RT_FEED', 'BLOOD', 'OTHER'],
  OUTPUT: ['URINE', 'DRAIN', 'VOMIT', 'STOOL', 'ASPIRATE', 'OTHER'],
} as const;
export const RecordIo = registry.register(
  'NursingRecordIo',
  z
    .object({
      direction: z.enum(['INTAKE', 'OUTPUT']),
      kind: z.enum([
        'ORAL',
        'IV',
        'RT_FEED',
        'BLOOD',
        'URINE',
        'DRAIN',
        'VOMIT',
        'STOOL',
        'ASPIRATE',
        'OTHER',
      ]),
      volumeMl: z.number().int().min(1).max(20_000),
      note: Text(300).default(''),
      at: At,
    })
    .refine((v) => (IoKind[v.direction] as readonly string[]).includes(v.kind), {
      message: 'This kind does not belong to the direction',
      path: ['kind'],
    }),
);
const IoEntry = z.object({
  id: Uuid,
  direction: z.enum(['INTAKE', 'OUTPUT']),
  kind: z.string(),
  volumeMl: z.number().int(),
  note: z.string(),
  at: DateTime,
  recordedBy: Person,
});
export const IoEntryOut = registry.register('NursingIoEntry', IoEntry);
export const IoChart = registry.register(
  'NursingIoChart',
  z.object({
    items: z.array(IoEntry),
    days: z.array(
      z.object({
        day: z.string().openapi({ description: 'IST date the I/O day starts on (YYYY-MM-DD)' }),
        intakeMl: z.number().int(),
        outputMl: z.number().int(),
        balanceMl: z.number().int(),
        byKind: z.record(z.string(), z.number().int()),
      }),
    ),
    dayStart: z.string().openapi({ description: 'HH:mm (IST) the I/O day starts' }),
  }),
);

// ---- notes / handovers ------------------------------------------------------------------------------------------
export const CreateNote = registry.register(
  'NursingCreateNote',
  z.object({
    text: Text(5000).min(1),
    eventAt: At,
    shift: Shift.optional().openapi({ description: 'Default: the shift of eventAt' }),
  }),
);
export const NursingNote = registry.register(
  'NursingNote',
  z.object({
    id: Uuid,
    admissionId: Uuid,
    shift: Shift,
    text: z.string(),
    eventAt: DateTime,
    lateEntry: z.boolean(),
    author: Person,
    createdAt: DateTime,
  }),
);
export const NoteList = registry.register('NursingNoteList', z.object({ items: z.array(NursingNote) }));

export const CreateHandover = registry.register(
  'NursingCreateHandover',
  z.object({
    shift: Shift.optional(),
    situation: Text(2000).min(1),
    background: Text(2000).default(''),
    assessment: Text(2000).default(''),
    recommendation: Text(2000).default(''),
  }),
);
export const Handover = registry.register(
  'NursingHandover',
  z.object({
    id: Uuid,
    admissionId: Uuid,
    shift: Shift,
    situation: z.string(),
    background: z.string(),
    assessment: z.string(),
    recommendation: z.string(),
    givenBy: Person,
    createdAt: DateTime,
  }),
);
export const HandoverList = registry.register('NursingHandoverList', z.object({ items: z.array(Handover) }));

// ---- care tasks -------------------------------------------------------------------------------------------------
export const CreateTask = registry.register(
  'NursingCreateTask',
  z.object({
    title: Text(300).min(1),
    dueAt: DateTime.nullable().optional(),
    orderId: Uuid.nullable()
      .optional()
      .openapi({ description: "The doctor's nursing / diet order it carries out" }),
    note: Text(1000).default(''),
  }),
);
export const CompleteTask = registry.register(
  'NursingCompleteTask',
  z.object({ note: Text(1000).optional() }),
);
export const CancelTask = registry.register('NursingCancelTask', z.object({ reason: Reason }));
export const TaskListQuery = z.object({ status: z.enum(['OPEN', 'ALL']).default('OPEN') });
export const Task = registry.register(
  'NursingTask',
  z.object({
    id: Uuid,
    admissionId: Uuid,
    orderId: Uuid.nullable(),
    title: z.string(),
    dueAt: DateTime.nullable(),
    overdue: z.boolean(),
    status: z.enum(['OPEN', 'DONE', 'CANCELLED']),
    note: z.string(),
    doneBy: Person.nullable(),
    doneAt: DateTime.nullable(),
    cancelReason: z.string().nullable(),
    createdBy: Person,
    createdAt: DateTime,
  }),
);
export const TaskList = registry.register('NursingTaskList', z.object({ items: z.array(Task) }));

// ---- MAR --------------------------------------------------------------------------------------------------------
export const MarQuery = z.object({
  from: DateTime.optional().openapi({ description: 'Default: 24 h ago' }),
  to: DateTime.optional().openapi({ description: 'Default: 24 h ahead' }),
});
const Witness = z.object({
  username: z.string().trim().min(1).max(60),
  password: z.string().min(1).max(200),
});
export const Administer = registry.register(
  'NursingAdminister',
  z.object({
    wristbandCode: z
      .string()
      .trim()
      .min(1)
      .max(60)
      .openapi({ description: 'Scanned from the wristband: the IP number (or the UHID)' }),
    drugCode: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .openapi({ description: 'Scanned from the medicine: its barcode or item code' }),
    doseGiven: z.number().positive().max(100_000).openapi({ description: "In the order's dose unit" }),
    givenAt: At,
    reason: Text(500)
      .optional()
      .openapi({ description: 'Needed when given outside the time window (marked late)' }),
    witness: Witness.optional().openapi({
      description: 'High-risk drugs: a second nurse confirms with their sign-in',
    }),
  }),
);
export const GivePrn = registry.register(
  'NursingGivePrn',
  z.object({
    orderId: Uuid,
    wristbandCode: z.string().trim().min(1).max(60),
    drugCode: z.string().trim().min(1).max(80),
    doseGiven: z.number().positive().max(100_000),
    givenAt: At,
    reason: Reason.openapi({ description: 'Why the as-needed dose was given' }),
    witness: Witness.optional(),
  }),
);
export const NotGiven = registry.register(
  'NursingNotGiven',
  z.object({ status: z.enum(['HELD', 'REFUSED']), reason: Reason }),
);

export const DoseStatus = z.enum(['DUE', 'GIVEN', 'HELD', 'REFUSED', 'CANCELLED']);
export const MarDose = registry.register(
  'NursingMarDose',
  z.object({
    id: Uuid,
    orderId: Uuid,
    scheduledAt: DateTime,
    dose: z.number(),
    prn: z.boolean(),
    status: DoseStatus,
    timing: z
      .enum(['UPCOMING', 'DUE_NOW', 'OVERDUE', 'MISSED'])
      .nullable()
      .openapi({ description: 'For DUE doses, as of now' }),
    givenAt: DateTime.nullable(),
    doseGiven: z.number().nullable(),
    late: z.boolean(),
    reason: z.string().nullable(),
    recordedBy: Person.nullable(),
    witness: Person.nullable(),
    recordedAt: DateTime.nullable(),
  }),
);
export const MarOrderRow = z.object({
  orderId: Uuid,
  orderNo: z.string(),
  status: z.enum(['ACTIVE', 'COMPLETED', 'CANCELLED', 'DISCONTINUED']),
  title: z.string(),
  drugName: z.string(),
  genericName: z.string(),
  dose: z.number(),
  doseUnit: z.string(),
  route: z.string(),
  frequency: z.string(),
  prn: z.boolean(),
  highRisk: z.boolean(),
  stockItemId: Uuid.nullable().openapi({
    description: 'The ordered formulary item (null for a free-text drug)',
  }),
  itemCode: z.string().nullable(),
  barcode: z
    .string()
    .nullable()
    .openapi({ description: "The item's barcode: a scan finds this order on the MAR" }),
  startAt: DateTime,
  stopAt: DateTime.nullable(),
  doses: z.array(MarDose),
});
export const Mar = registry.register(
  'NursingMar',
  z.object({
    admissionId: Uuid,
    from: DateTime,
    to: DateTime,
    windowMinutes: z.number().int(),
    orders: z.array(MarOrderRow),
  }),
);

// ---- OpenAPI paths ----------------------------------------------------------------------------------------------
const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });
const auth = [{ bearerAuth: [] }];
const tags = ['nursing'];
function path(
  method: 'get' | 'post' | 'put',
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
const adm = { params: AdmissionParams };
const one = { params: IdParams };
const base = '/nursing/admissions/{admissionId}';

path(
  'get',
  '/nursing/ward',
  'nursingWardOverview',
  'Admitted patients of a ward with what is due (nursing.view)',
  {
    description:
      'Latest NEWS2, vitals due / overdue, MAR doses due now / overdue, open tasks, fall and pressure-sore risk.',
    request: { query: WardQuery },
    ok: [200, 'Overview', WardOverview],
    errors: [401, 403],
  },
);

path('post', `${base}/vitals`, 'recordNursingVitals', 'Record ward vitals (nursing.vitals.record)', {
  description:
    'NEWS2 is worked out when every parameter is there (RR, SpO2, oxygen, BP, pulse, ACVPU, temperature). ' +
    '422 VITALS_OUT_OF_RANGE unless confirmOutOfRange; 409 INVALID_STATE when the patient is not admitted.',
  request: { ...adm, ...body(RecordWardVitals) },
  ok: [201, 'Recorded', WardVitals],
  errors: [401, 403, 404, 409, 422],
});
path('get', `${base}/vitals`, 'nursingVitalsChart', 'Vitals chart with the next due time (nursing.view)', {
  request: adm,
  ok: [200, 'Chart, newest first', VitalsChart],
  errors: [401, 403, 404],
});

path('get', `${base}/assessment`, 'getNursingAssessment', 'The admission assessment (nursing.view)', {
  description: '404 ASSESSMENT_NOT_FOUND before it is written.',
  request: adm,
  ok: [200, 'Assessment', Assessment],
  errors: [401, 403, 404],
});
path(
  'put',
  `${base}/assessment`,
  'saveNursingAssessment',
  'Write / update the admission assessment (nursing.notes.write)',
  {
    request: { ...adm, ...body(SaveAssessment) },
    ok: [200, 'Saved', Assessment],
    errors: [401, 403, 404, 409, 422],
  },
);

path(
  'post',
  `${base}/risk-scores`,
  'recordNursingRiskScore',
  'Score fall (Morse) or pressure-sore (Braden) risk (nursing.notes.write)',
  {
    request: { ...adm, ...body(RecordRiskScore) },
    ok: [201, 'Recorded with score and level', RiskScore],
    errors: [401, 403, 404, 409, 422],
  },
);
path('get', `${base}/risk-scores`, 'listNursingRiskScores', 'Risk scores, newest first (nursing.view)', {
  request: adm,
  ok: [200, 'Scores', RiskScoreList],
  errors: [401, 403, 404],
});

path('post', `${base}/io`, 'recordNursingIo', 'Record intake or output (nursing.notes.write)', {
  request: { ...adm, ...body(RecordIo) },
  ok: [201, 'Recorded', IoEntryOut],
  errors: [401, 403, 404, 409, 422],
});
path('get', `${base}/io`, 'nursingIoChart', 'Intake / output entries and the daily balance (nursing.view)', {
  request: adm,
  ok: [200, 'Chart', IoChart],
  errors: [401, 403, 404],
});

path('post', `${base}/notes`, 'createNursingNote', 'Write a nursing note (nursing.notes.write)', {
  description: 'Never changed afterwards. Written over an hour after eventAt = late entry.',
  request: { ...adm, ...body(CreateNote) },
  ok: [201, 'Written', NursingNote],
  errors: [401, 403, 404, 409, 422],
});
path('get', `${base}/notes`, 'listNursingNotes', 'Nursing notes, newest first (nursing.view)', {
  request: adm,
  ok: [200, 'Notes', NoteList],
  errors: [401, 403, 404],
});

path(
  'post',
  `${base}/handovers`,
  'createNursingHandover',
  'Give a shift handover (SBAR) (nursing.notes.write)',
  {
    request: { ...adm, ...body(CreateHandover) },
    ok: [201, 'Given', Handover],
    errors: [401, 403, 404, 409, 422],
  },
);
path('get', `${base}/handovers`, 'listNursingHandovers', 'Handovers, newest first (nursing.view)', {
  request: adm,
  ok: [200, 'Handovers', HandoverList],
  errors: [401, 403, 404],
});

path('post', `${base}/tasks`, 'createNursingTask', 'Add a care-plan task (nursing.notes.write)', {
  description: '422 UNKNOWN_ORDER when orderId is not an order of this admission.',
  request: { ...adm, ...body(CreateTask) },
  ok: [201, 'Added', Task],
  errors: [401, 403, 404, 409, 422],
});
path('get', `${base}/tasks`, 'listNursingTasks', 'Care-plan tasks (nursing.view)', {
  request: { ...adm, query: TaskListQuery },
  ok: [200, 'Tasks', TaskList],
  errors: [401, 403, 404],
});
path('post', '/nursing/tasks/{id}/done', 'completeNursingTask', 'Mark a task done (nursing.notes.write)', {
  description: '409 TASK_NOT_OPEN.',
  request: { ...one, ...body(CompleteTask) },
  ok: [200, 'Done', Task],
  errors: [401, 403, 404, 409],
});
path(
  'post',
  '/nursing/tasks/{id}/cancel',
  'cancelNursingTask',
  'Cancel a task with a reason (nursing.notes.write)',
  {
    request: { ...one, ...body(CancelTask) },
    ok: [200, 'Cancelled', Task],
    errors: [401, 403, 404, 409, 422],
  },
);

path('get', `${base}/mar`, 'nursingMar', 'The MAR: medication orders with their doses (nursing.view)', {
  description:
    'Tops up the schedule of running open-ended orders first. Overdue / missed are worked out as of now.',
  request: { ...adm, query: MarQuery },
  ok: [200, 'MAR', Mar],
  errors: [401, 403, 404],
});
path(
  'post',
  '/nursing/mar/{id}/administer',
  'administerNursingDose',
  'Give a planned dose (nursing.mar.administer)',
  {
    description:
      'Five rights: 422 PATIENT_MISMATCH when the wristband is not this patient; 422 DRUG_MISMATCH when the scanned ' +
      'medicine is not the ordered drug; 422 DOSE_MISMATCH when the dose differs; 422 LATE_REASON_REQUIRED outside ' +
      '± nursing.marWindowMinutes without a reason (then marked late); 422 WITNESS_REQUIRED / WITNESS_INVALID for a ' +
      'high-risk drug. 409 DOSE_NOT_DUE when already recorded or cancelled. Nothing is saved when a check fails.',
    request: { ...one, ...body(Administer) },
    ok: [200, 'Given', MarDose],
    errors: [401, 403, 404, 409, 422],
  },
);
path(
  'post',
  '/nursing/mar/{id}/not-given',
  'notGivenNursingDose',
  'Hold or record a refused dose with a reason (nursing.mar.administer)',
  {
    description: '409 DOSE_NOT_DUE when already recorded or cancelled.',
    request: { ...one, ...body(NotGiven) },
    ok: [200, 'Recorded', MarDose],
    errors: [401, 403, 404, 409, 422],
  },
);
path(
  'post',
  `${base}/mar/prn`,
  'giveNursingPrnDose',
  'Give an as-needed (SOS) dose (nursing.mar.administer)',
  {
    description:
      'The same scans and checks as a planned dose; 409 ORDER_NOT_ACTIVE; 422 NOT_PRN for a scheduled order.',
    request: { ...adm, ...body(GivePrn) },
    ok: [201, 'Given', MarDose],
    errors: [401, 403, 404, 409, 422],
  },
);
