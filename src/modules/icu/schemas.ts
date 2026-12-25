// ICU (A21, spec M09 ICU part: W7, W8, F11, F12): request / response schemas and OpenAPI paths for the ICU board,
// stays, the flowsheet (values, verify, artefact), devices, infusions, SOFA, care bundles, daily goals, alarms,
// family updates, the transfer out and the bundle compliance report.
import { z } from 'zod';
import { problemResponses, registry } from '../../lib/openapi.js';
import { PARAM_CODES } from './rules.js';

const DateTime = z.string().openapi({ format: 'date-time' });
const InDateTime = z.iso.datetime({ offset: true }).pipe(z.coerce.date()).openapi({ format: 'date-time' });
const IsoDate = z.iso.date().openapi({ description: 'YYYY-MM-DD', example: '2026-12-25' });
const Uuid = z.uuid();
const Reason = z.string().trim().min(3, 'At least 3 characters').max(500);
const Text = (max: number) => z.string().trim().max(max);
const Person = z.object({ id: Uuid, name: z.string() });
const Ref = z.object({ id: Uuid, code: z.string(), name: z.string() });
export const IdParams = z.object({ id: Uuid });

export const CodeStatus = z.enum(['FULL', 'DNR', 'LIMITED']);
export const Phase = z.enum(['ADMITTED', 'ON_SUPPORT', 'WEANING', 'STEP_DOWN_READY']);
export const Outcome = z.enum(['STEP_DOWN', 'DIED', 'TRANSFER', 'LAMA']);
export const DeviceKind = z.enum(['VENTILATOR', 'CVC', 'FOLEY', 'ART_LINE']);
export const Bundle = z.enum(['VAP', 'CLABSI', 'CAUTI']);
export const AlarmPriority = z.enum(['WARNING', 'CRISIS']);
export const Param = z.enum(PARAM_CODES).openapi({ description: 'Flowsheet parameter code (see GET /icu/params)' });
const Answer = z
  .union([z.boolean(), z.literal('NA')])
  .openapi({ description: 'true = done, false = not done, "NA" = not applicable (where allowed)' });

const Patient = z.object({
  id: Uuid,
  uhid: z.string(),
  fullName: z.string(),
  gender: z.string(),
  ageYears: z.number().int().nullable(),
});

// ---- responses -----------------------------------------------------------------------------------------------------
export const ParamDef = registry.register(
  'IcuParam',
  z.object({
    code: z.string(),
    label: z.string(),
    unit: z.string(),
    group: z.enum(['VITALS', 'VENT', 'NEURO', 'OTHER']),
    kind: z.enum(['number', 'text']),
    min: z.number().optional(),
    max: z.number().optional(),
  }),
);
export const Alarm = registry.register(
  'IcuAlarm',
  z.object({
    id: Uuid,
    stayId: Uuid,
    patient: z.object({ id: Uuid, fullName: z.string() }).nullable(),
    bedCode: z.string().nullable(),
    param: z.string(),
    value: z.number(),
    limit: z.number(),
    direction: z.enum(['LOW', 'HIGH']),
    priority: AlarmPriority,
    raisedAt: DateTime,
    level: z.number().int().openapi({ description: '0 ICU nurse, 1 + in-charge, 2 + resident (escalation reached)' }),
    ackedAt: DateTime.nullable(),
    ackedBy: Person.nullable(),
    ackNote: z.string().nullable(),
  }),
);
const Device = z.object({
  id: Uuid,
  kind: DeviceKind,
  site: z.string(),
  insertedAt: DateTime,
  removedAt: DateTime.nullable(),
  days: z.number().int().openapi({ description: 'Device days so far (IST calendar days)' }),
});
const Infusion = z.object({
  id: Uuid,
  drug: z.string(),
  pressor: z.enum(['DOPAMINE', 'DOBUTAMINE', 'NOREPINEPHRINE', 'EPINEPHRINE']).nullable(),
  concentrationMcgPerMl: z.number(),
  startedAt: DateTime,
  stoppedAt: DateTime.nullable(),
  rateMlH: z.number().openapi({ description: 'Current (or last) rate' }),
  doseMcgKgMin: z.number().nullable().openapi({ description: 'null without a stay weight' }),
  rates: z.array(z.object({ at: DateTime, rateMlH: z.number(), doseMcgKgMin: z.number().nullable() })),
});
const SofaParts = z.object({
  respiration: z.number().int().nullable(),
  coagulation: z.number().int().nullable(),
  liver: z.number().int().nullable(),
  cardiovascular: z.number().int().nullable(),
  cns: z.number().int().nullable(),
  renal: z.number().int().nullable(),
});
export const Sofa = registry.register(
  'IcuSofa',
  z.object({
    total: z.number().int(),
    parts: SofaParts,
    missing: z.array(z.string()).openapi({ description: 'Parts that could not be scored (input missing)' }),
    complete: z.boolean(),
    inputs: z.record(z.string(), z.unknown()).openapi({ description: 'The values used (worst of the last 24 h)' }),
    from: DateTime,
    to: DateTime,
  }),
);
const SavedScore = z.object({
  id: Uuid,
  kind: z.string(),
  at: DateTime,
  total: z.number().int(),
  parts: SofaParts,
  missing: z.array(z.string()),
  by: Person,
});
const BundleStatus = z.object({
  bundle: Bundle,
  due: z.boolean().openapi({ description: 'Its device is in today (ventilator, central line, urinary catheter)' }),
  done: z.boolean(),
  compliant: z.boolean().nullable(),
});
const Goals = z.object({
  id: Uuid,
  date: IsoDate,
  goals: z.record(z.string(), z.boolean()),
  targets: z.string(),
  by: Person,
  at: DateTime,
});
const FamilyUpdate = z.object({ id: Uuid, text: z.string(), sentTo: z.string().nullable(), by: Person, at: DateTime });
const Handover = z.object({
  situation: Text(1000).min(3),
  background: Text(1000).optional(),
  assessment: Text(1000).optional(),
  recommendation: Text(1000).optional(),
});
const ItemDef = z.object({ key: z.string(), label: z.string(), allowNa: z.boolean().optional() });

export const StaySummary = registry.register(
  'IcuStaySummary',
  z.object({
    id: Uuid,
    admissionId: Uuid,
    ipNo: z.string(),
    patient: Patient.nullable(),
    ward: Ref.nullable(),
    bed: z.object({ id: Uuid, code: z.string() }).nullable(),
    admittedAt: DateTime,
    day: z.number().int().openapi({ description: 'ICU day (day 1 = the admission day, IST)' }),
    codeStatus: CodeStatus,
    phase: Phase,
    diagnosis: z.string(),
    closedAt: DateTime.nullable(),
    outcome: Outcome.nullable(),
    support: z.object({ ventilated: z.boolean(), pressors: z.boolean(), devices: z.array(DeviceKind) }),
    sofa: z.object({ total: z.number().int(), at: DateTime }).nullable(),
    sofaTrend: z.array(z.object({ at: DateTime, total: z.number().int() })),
    openAlarms: z.number().int(),
    topAlarm: AlarmPriority.nullable(),
    bundlesDue: z.number().int().openapi({ description: "Today's bundles not yet done" }),
    goalsDone: z.boolean().openapi({ description: "Today's goals saved" }),
  }),
);
export const Stay = registry.register(
  'IcuStay',
  StaySummary.extend({
    admittedBy: Person,
    weightKg: z.number().nullable(),
    apache2: z.number().int().nullable(),
    closedBy: Person.nullable(),
    transferOut: z.record(z.string(), z.unknown()).nullable(),
    devices: z.array(Device),
    infusions: z.array(Infusion),
    scores: z.array(SavedScore),
    alarms: z.array(Alarm).openapi({ description: 'The last 50, newest first' }),
    today: z.object({ date: IsoDate, goals: Goals.nullable(), bundles: z.array(BundleStatus) }),
    bundleItems: z.record(Bundle, z.array(ItemDef)),
    goalItems: z.array(ItemDef),
    transferCriteria: z.array(ItemDef),
    familyUpdates: z.array(FamilyUpdate),
    version: z.number().int(),
  }),
);
export const Board = registry.register(
  'IcuBoard',
  z.object({
    summary: z.object({
      beds: z.number().int(),
      occupied: z.number().int(),
      ventilated: z.number().int(),
      onPressors: z.number().int(),
      openAlarms: z.number().int(),
      bundlesDue: z.number().int(),
    }),
    wards: z.array(
      z.object({
        ward: Ref.extend({ type: z.string() }),
        beds: z.array(
          z.object({
            bed: z.object({ id: Uuid, code: z.string(), status: z.string() }),
            stay: StaySummary.nullable(),
            notStarted: z
              .object({ admissionId: Uuid, ipNo: z.string(), patient: z.object({ id: Uuid, fullName: z.string() }) })
              .nullable()
              .openapi({ description: 'A patient in this ICU bed with no ICU stay started yet' }),
          }),
        ),
      }),
    ),
    alarms: z.array(Alarm).openapi({ description: 'Unacknowledged alarms, CRISIS first' }),
  }),
);
const FlowValue = z.object({
  id: Uuid,
  at: DateTime,
  param: z.string(),
  value: z.union([z.number(), z.string()]),
  source: z.enum(['MANUAL', 'DEVICE']),
  enteredBy: Person.nullable(),
  verifiedBy: Person.nullable(),
  verifiedAt: DateTime.nullable(),
  artefact: z.boolean(),
  artefactReason: z.string().nullable(),
});
export const Flowsheet = registry.register(
  'IcuFlowsheet',
  z.object({
    stayId: Uuid,
    from: DateTime,
    to: DateTime,
    hours: z.array(DateTime).openapi({ description: 'Start of each hour shown (oldest first)' }),
    params: z.array(ParamDef),
    grid: z
      .record(z.string(), z.record(z.string(), z.union([z.number(), z.string()])))
      .openapi({ description: 'param → hour start → the last valid value of that hour (artefacts left out)' }),
    gcs: z
      .record(z.string(), z.string())
      .openapi({ description: 'hour start → GCS total (e.g. "11", or "8T" when intubated)' }),
    entries: z.array(FlowValue),
    io: z.object({
      intakeMl: z.number().int(),
      outputMl: z.number().int(),
      balanceMl: z.number().int(),
      urineMl: z.number().int(),
      byHour: z.record(z.string(), z.object({ in: z.number().int(), out: z.number().int() })),
    }),
    infusions: z.array(Infusion),
  }),
);
export const FlowResult = registry.register(
  'IcuFlowResult',
  z.object({ entries: z.array(FlowValue), alarms: z.array(Alarm) }),
);
export const BundleReport = registry.register(
  'IcuBundleReport',
  z.object({
    from: IsoDate,
    to: IsoDate,
    bundles: z.array(
      z.object({
        bundle: Bundle,
        device: DeviceKind,
        deviceDays: z.number().int().openapi({ description: 'Patient-days with the device in (eligible days)' }),
        checks: z.number().int(),
        compliant: z.number().int(),
        compliancePct: z
          .number()
          .nullable()
          .openapi({ description: 'compliant / device days × 100, 1 decimal; null with no device days' }),
      }),
    ),
    ventilatorDays: z.number().int(),
    patientDays: z.number().int(),
  }),
);

// ---- requests ------------------------------------------------------------------------------------------------------
export const BoardQuery = z.object({ wardId: Uuid.optional() });
export const StayListQuery = z.object({
  status: z.enum(['OPEN', 'CLOSED']).optional(),
  wardId: Uuid.optional(),
  patientId: Uuid.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export const StartStay = registry.register(
  'IcuStartStay',
  z.object({
    admissionId: Uuid,
    weightKg: z.number().min(0.3).max(400).optional(),
    codeStatus: CodeStatus.default('FULL'),
    diagnosis: Text(300).default(''),
    apache2: z.number().int().min(0).max(71).optional(),
  }),
);
export const UpdateStay = registry.register(
  'IcuUpdateStay',
  z.object({
    version: z.number().int().openapi({ description: 'The version you saw (409 VERSION_CONFLICT if changed)' }),
    weightKg: z.number().min(0.3).max(400).nullable().optional(),
    codeStatus: CodeStatus.optional(),
    phase: Phase.optional(),
    diagnosis: Text(300).optional(),
    apache2: z.number().int().min(0).max(71).nullable().optional(),
  }),
);
export const FlowsheetQuery = z.object({
  from: InDateTime.optional().openapi({ description: 'Default: 24 h before `to`' }),
  to: InDateTime.optional().openapi({ description: 'Default: now' }),
});
export const RecordValues = registry.register(
  'IcuRecordValues',
  z.object({
    at: InDateTime.optional().openapi({ description: 'When the values were taken (default now)' }),
    values: z
      .array(z.object({ param: Param, value: z.union([z.number(), Text(60)]) }))
      .min(1)
      .max(40),
  }),
);
export const EditValue = registry.register(
  'IcuEditValue',
  z.object({ value: z.union([z.number(), Text(60)]) }),
);
export const ArtefactInput = registry.register('IcuArtefact', z.object({ reason: Reason }));
export const AddDevice = registry.register(
  'IcuAddDevice',
  z.object({ kind: DeviceKind, site: Text(60).default(''), insertedAt: InDateTime.optional() }),
);
export const RemoveDevice = registry.register(
  'IcuRemoveDevice',
  z.object({ removedAt: InDateTime.optional() }),
);
export const StartInfusion = registry.register(
  'IcuStartInfusion',
  z.object({
    drug: Text(80).min(2),
    concentrationMcgPerMl: z.number().positive().max(100_000),
    rateMlH: z.number().min(0).max(1000),
    startedAt: InDateTime.optional(),
  }),
);
export const InfusionRate = registry.register(
  'IcuInfusionRate',
  z.object({ rateMlH: z.number().min(0).max(1000), at: InDateTime.optional() }),
);
export const StopInfusion = registry.register('IcuStopInfusion', z.object({ at: InDateTime.optional() }));
export const SofaQuery = z.object({ at: InDateTime.optional().openapi({ description: 'End of the 24 h window' }) });
export const SaveBundle = registry.register(
  'IcuSaveBundle',
  z.object({
    date: IsoDate.optional().openapi({ description: 'Default today (IST)' }),
    bundle: Bundle,
    items: z.record(z.string(), Answer),
  }),
);
export const SaveGoals = registry.register(
  'IcuSaveGoals',
  z.object({
    date: IsoDate.optional(),
    goals: z.record(z.string(), z.boolean()),
    targets: Text(1000).default(''),
  }),
);
export const AlarmQuery = z.object({
  status: z.enum(['OPEN', 'ALL']).default('OPEN'),
  wardId: Uuid.optional(),
  stayId: Uuid.optional(),
});
export const AckAlarm = registry.register('IcuAckAlarm', z.object({ note: Text(300).optional() }));
export const EscalateResult = registry.register(
  'IcuEscalateResult',
  z.object({ escalated: z.number().int(), messages: z.number().int() }),
);
export const FamilyInput = registry.register(
  'IcuFamilyUpdateInput',
  z.object({
    text: Text(1000).min(5),
    send: z.boolean().default(true).openapi({ description: "Text it to the patient's registered mobile" }),
  }),
);
export const TransferOut = registry.register(
  'IcuTransferOut',
  z
    .object({
      outcome: Outcome,
      criteria: z.record(z.string(), z.boolean()).default({}),
      handover: Handover.optional(),
      toWardId: Uuid.optional().openapi({ description: 'STEP_DOWN: the ward asked to take the patient' }),
      reason: Reason.optional(),
    })
    .refine((v) => v.outcome !== 'STEP_DOWN' || !!v.toWardId, {
      message: 'Choose the ward for the step-down',
      path: ['toWardId'],
    })
    .refine((v) => !['STEP_DOWN', 'TRANSFER'].includes(v.outcome) || !!v.handover, {
      message: 'The handover (SBAR) is needed',
      path: ['handover'],
    }),
);
export const ReportQuery = z.object({ from: IsoDate, to: IsoDate, wardId: Uuid.optional() });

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
    tags: ['icu'],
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

path('get', '/icu/params', 'listIcuParams', 'Flowsheet parameters (code, unit, sane range)', {
  ok: [200, 'Parameters', z.array(ParamDef)],
  errors: R,
});
path('get', '/icu/board', 'getIcuBoard', 'ICU board: beds, stays, alarms (escalates overdue alarms first)', {
  request: { query: BoardQuery },
  ok: [200, 'Board', Board],
  errors: R,
});
path('post', '/icu/stays', 'startIcuStay', 'Start an ICU stay for a patient in an ICU-type bed', {
  request: body(StartStay),
  ok: [201, 'The stay', Stay],
  errors: W,
});
path('get', '/icu/stays', 'listIcuStays', 'ICU stays', {
  request: { query: StayListQuery },
  ok: [200, 'Stays', z.array(StaySummary)],
  errors: R,
});
path('get', '/icu/stays/{id}', 'getIcuStay', 'One ICU stay with devices, infusions, scores, alarms, today', {
  request: id,
  ok: [200, 'The stay', Stay],
  errors: [401, 403, 404],
});
path('patch', '/icu/stays/{id}', 'updateIcuStay', 'Weight, code status, phase, diagnosis, APACHE II', {
  request: { ...id, ...body(UpdateStay) },
  ok: [200, 'The stay', Stay],
  errors: W,
});
path('get', '/icu/stays/{id}/flowsheet', 'getIcuFlowsheet', 'Hourly flowsheet with I/O and infusions', {
  request: { ...id, query: FlowsheetQuery },
  ok: [200, 'Flowsheet', Flowsheet],
  errors: [401, 403, 404],
});
path('post', '/icu/stays/{id}/flowsheet', 'recordIcuValues', 'Record typed-in values (raises alarms)', {
  request: { ...id, ...body(RecordValues) },
  ok: [201, 'Saved values and raised alarms', FlowResult],
  errors: W,
});
path('patch', '/icu/flowsheet/{id}', 'editIcuValue', 'Correct a typed-in value (423 DEVICE_VALUE_READONLY)', {
  request: { ...id, ...body(EditValue) },
  ok: [200, 'Saved value', FlowResult],
  errors: [...W, 423],
});
path('post', '/icu/flowsheet/{id}/verify', 'verifyIcuValue', 'Verify a value', {
  request: id,
  ok: [200, 'Verified', FlowResult],
  errors: W,
});
path('post', '/icu/flowsheet/{id}/artefact', 'markIcuArtefact', 'Mark a value as artefact (with a reason)', {
  request: { ...id, ...body(ArtefactInput) },
  ok: [200, 'Marked', FlowResult],
  errors: W,
});
path('post', '/icu/stays/{id}/devices', 'addIcuDevice', 'Ventilator / central line / catheter / arterial line in', {
  request: { ...id, ...body(AddDevice) },
  ok: [201, 'The stay', Stay],
  errors: W,
});
path('post', '/icu/devices/{id}/remove', 'removeIcuDevice', 'Device out', {
  request: { ...id, ...body(RemoveDevice) },
  ok: [200, 'The stay', Stay],
  errors: W,
});
path('post', '/icu/stays/{id}/infusions', 'startIcuInfusion', 'Start an infusion', {
  request: { ...id, ...body(StartInfusion) },
  ok: [201, 'The stay', Stay],
  errors: W,
});
path('post', '/icu/infusions/{id}/rate', 'changeIcuInfusionRate', 'Change the rate', {
  request: { ...id, ...body(InfusionRate) },
  ok: [200, 'The stay', Stay],
  errors: W,
});
path('post', '/icu/infusions/{id}/stop', 'stopIcuInfusion', 'Stop an infusion', {
  request: { ...id, ...body(StopInfusion) },
  ok: [200, 'The stay', Stay],
  errors: W,
});
path('get', '/icu/stays/{id}/sofa', 'getIcuSofa', 'SOFA worked out now from labs, flowsheet, infusions, urine', {
  request: { ...id, query: SofaQuery },
  ok: [200, 'SOFA', Sofa],
  errors: [401, 403, 404],
});
path('post', '/icu/stays/{id}/sofa', 'saveIcuSofa', "Save today's SOFA", {
  request: id,
  ok: [201, 'The stay', Stay],
  errors: W,
});
path('post', '/icu/stays/{id}/bundles', 'saveIcuBundle', 'Care bundle of the day (saved again = replaced)', {
  request: { ...id, ...body(SaveBundle) },
  ok: [200, 'The stay', Stay],
  errors: W,
});
path('put', '/icu/stays/{id}/goals', 'saveIcuGoals', 'Daily goals of the day', {
  request: { ...id, ...body(SaveGoals) },
  ok: [200, 'The stay', Stay],
  errors: W,
});
path('get', '/icu/alarms', 'listIcuAlarms', 'Alarms (escalates overdue ones first)', {
  request: { query: AlarmQuery },
  ok: [200, 'Alarms', z.array(Alarm)],
  errors: R,
});
path('post', '/icu/alarms/{id}/ack', 'ackIcuAlarm', 'Acknowledge an alarm', {
  request: { ...id, ...body(AckAlarm) },
  ok: [200, 'The alarm', Alarm],
  errors: W,
});
path('post', '/icu/alarms/escalate', 'escalateIcuAlarms', 'Escalate overdue alarms now (for a scheduler)', {
  ok: [200, 'How many moved up', EscalateResult],
  errors: R,
});
path('post', '/icu/stays/{id}/family-updates', 'addIcuFamilyUpdate', 'Doctor-approved family update', {
  request: { ...id, ...body(FamilyInput) },
  ok: [201, 'The stay', Stay],
  errors: W,
});
path('post', '/icu/stays/{id}/transfer-out', 'transferOutOfIcu', 'Close the stay (422 TRANSFER_CRITERIA)', {
  request: { ...id, ...body(TransferOut) },
  ok: [200, 'The stay', Stay],
  errors: W,
});
path('get', '/icu/reports/bundles', 'icuBundleReport', 'Bundle compliance and device days', {
  request: { query: ReportQuery },
  ok: [200, 'Report', BundleReport],
  errors: R,
});
