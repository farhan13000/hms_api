// Assets (A22, spec M11 biomedical: W8, F12): request / response schemas and OpenAPI paths for the asset register,
// PPM / calibration plans and schedule, maintenance tickets, condemnation and the uptime report.
import { z } from 'zod';
import { problemResponses, registry } from '../../lib/openapi.js';

const DateTime = z.string().openapi({ format: 'date-time' });
const IsoDate = z.iso.date().openapi({ description: 'YYYY-MM-DD', example: '2026-12-25' });
const Uuid = z.uuid();
const Reason = z.string().trim().min(3, 'At least 3 characters').max(500);
const Text = (max: number) => z.string().trim().min(1).max(max);
const Person = z.object({ id: Uuid, name: z.string() }).nullable();
export const IdParams = z.object({ id: Uuid });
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

export const Criticality = z.enum(['CRITICAL', 'HIGH', 'NORMAL']);
export const AmcType = z.enum(['NONE', 'AMC', 'CMC']);
export const AssetStatus = z.enum(['IN_SERVICE', 'DOWN', 'UNDER_REPAIR', 'ON_LOAN', 'CONDEMNED', 'DISPOSED']);
export const PlanKind = z.enum(['PPM', 'CALIBRATION']);
export const TicketType = z.enum(['BREAKDOWN', 'PPM', 'CALIBRATION']);
export const Priority = z.enum(['P1', 'P2', 'P3']);
export const TicketStatus = z.enum(['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CANCELLED']);
const AssetType = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z][A-Z0-9_]{1,39}$/, 'Capitals, digits or underscore, e.g. VENTILATOR');

export const Plan = registry.register(
  'AssetPlan',
  z.object({
    id: Uuid,
    kind: PlanKind,
    months: z.number().int(),
    checklist: z.array(z.string()),
    nextDue: IsoDate,
    lastDoneOn: IsoDate.nullable(),
    isActive: z.boolean(),
    overdue: z.boolean(),
  }),
);
export const AssetSummary = registry.register(
  'AssetSummary',
  z.object({
    id: Uuid,
    tag: z.string(),
    name: z.string(),
    assetType: z.string(),
    make: z.string().nullable(),
    model: z.string().nullable(),
    serialNo: z.string().nullable(),
    location: z.string().nullable(),
    departmentId: z.string().nullable(),
    criticality: Criticality,
    status: AssetStatus,
    nextDue: IsoDate.nullable().openapi({ description: 'Earliest PPM / calibration due date' }),
    overdue: z.boolean().openapi({ description: 'A PPM / calibration is past due (spec BR-17)' }),
  }),
);
export const Ticket = registry.register(
  'AssetTicket',
  z.object({
    id: Uuid,
    ticketNo: z.string(),
    asset: z.object({
      id: Uuid,
      tag: z.string(),
      name: z.string(),
      location: z.string().nullable(),
      criticality: Criticality,
    }),
    type: TicketType,
    priority: Priority,
    status: TicketStatus,
    symptom: z.string().nullable(),
    planId: z.string().nullable(),
    dueOn: IsoDate.nullable(),
    reportedBy: Person,
    reportedAt: DateTime,
    respondBy: DateTime.nullable().openapi({ description: 'Breakdowns: the response target (P1 30 min)' }),
    assignedTo: Person,
    respondedAt: DateTime.nullable(),
    resolvedAt: DateTime.nullable(),
    resolution: z.string().nullable(),
    standbyAssetId: z.string().nullable(),
    vendorCall: z.string().nullable(),
    parts: z.string().nullable(),
    checklist: z.array(z.object({ line: z.string(), ok: z.boolean() })).nullable(),
    certificateNo: z.string().nullable(),
    tookDown: z.boolean(),
  }),
);
export const Asset = registry.register(
  'Asset',
  AssetSummary.extend({
    itemId: z.string().nullable(),
    grnId: z.string().nullable(),
    cost: z.number().int().nullable(),
    installedOn: IsoDate.nullable(),
    warrantyTo: IsoDate.nullable(),
    amcType: AmcType,
    amcVendorId: z.string().nullable(),
    amcTo: IsoDate.nullable(),
    cover: z.enum(['WARRANTY', 'AMC', 'CMC', 'NONE']).openapi({ description: 'What covers a repair today' }),
    loanVendorId: z.string().nullable(),
    loanReturnBy: IsoDate.nullable(),
    condemnReason: z.string().nullable(),
    condemnProposedBy: Person,
    condemnProposedAt: DateTime.nullable(),
    condemnApprovedBy: Person,
    condemnedAt: DateTime.nullable(),
    disposedAt: DateTime.nullable(),
    disposalRef: z.string().nullable(),
    createdAt: DateTime,
    plans: z.array(Plan),
    openTickets: z.array(Ticket),
    uptime12m: z.object({ uptimePct: z.number(), downMinutes: z.number().int() }),
  }),
);

const PlanIn = z.object({
  kind: PlanKind,
  months: z.number().int().min(1).max(60),
  nextDue: IsoDate,
  checklist: z.array(Text(200)).max(50).default([]),
});
export const CreateAsset = registry.register(
  'CreateAssetRequest',
  z.object({
    name: Text(200),
    assetType: AssetType,
    make: Text(100).optional(),
    model: Text(100).optional(),
    serialNo: Text(80).optional(),
    location: Text(120).optional(),
    departmentId: Uuid.optional(),
    criticality: Criticality.default('NORMAL'),
    cost: z.number().int().min(0).optional().openapi({ description: 'Paise' }),
    installedOn: IsoDate.optional(),
    warrantyTo: IsoDate.optional(),
    amcType: AmcType.default('NONE'),
    amcVendorId: Uuid.optional(),
    amcTo: IsoDate.optional(),
    itemId: Uuid.optional(),
    grnId: Uuid.optional(),
    onLoan: z.object({ vendorId: Uuid, returnBy: IsoDate }).optional().openapi({
      description: 'Vendor-owned demo / trial equipment (ON_LOAN, not capitalised)',
    }),
    plans: z.array(PlanIn).max(10).default([]).openapi({
      description:
        'PPM / calibration plans; a CRITICAL or HIGH asset needs at least one PPM plan (spec BR-16)',
    }),
  }),
);
export const UpdateAsset = registry.register(
  'UpdateAssetRequest',
  z
    .object({
      name: Text(200),
      make: Text(100).nullable(),
      model: Text(100).nullable(),
      location: Text(120).nullable(),
      departmentId: Uuid.nullable(),
      criticality: Criticality,
      warrantyTo: IsoDate.nullable(),
      amcType: AmcType,
      amcVendorId: Uuid.nullable(),
      amcTo: IsoDate.nullable(),
      loanReturnBy: IsoDate.nullable(),
    })
    .partial(),
);
export const AddPlan = registry.register('AddAssetPlanRequest', PlanIn);
export const UpdatePlan = registry.register(
  'UpdateAssetPlanRequest',
  z
    .object({
      months: z.number().int().min(1).max(60),
      nextDue: IsoDate,
      checklist: z.array(Text(200)).max(50),
      isActive: z.boolean(),
    })
    .partial(),
);
export const AssetListQuery = z.object({
  status: AssetStatus.optional(),
  criticality: Criticality.optional(),
  departmentId: Uuid.optional(),
  overdue: z
    .enum(['true'])
    .optional()
    .openapi({ description: 'Only assets with a PPM / calibration past due' }),
  search: z.string().trim().max(100).optional().openapi({ description: 'Tag, name, serial no. or location' }),
  ...Paging,
});
export const LookupQuery = z.object({ tag: Text(40).openapi({ description: 'The scanned QR tag' }) });
export const LabelsQuery = z.object({
  ids: z
    .string()
    .transform((v) => [
      ...new Set(
        v
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean),
      ),
    ])
    .pipe(z.array(Uuid).min(1).max(60))
    .openapi({
      type: 'string',
      description: 'Asset ids, comma-separated (at most 60: one A4 sheet holds 15)',
    }),
});

export const RaiseTicket = registry.register(
  'RaiseAssetTicketRequest',
  z.object({
    symptom: Text(1000),
    deviceDown: z
      .boolean()
      .default(true)
      .openapi({ description: 'The device cannot be used (taken out of service)' }),
  }),
);
export const TicketListQuery = z.object({
  status: TicketStatus.optional(),
  type: TicketType.optional(),
  priority: Priority.optional(),
  assetId: Uuid.optional(),
  open: z.enum(['true']).optional().openapi({ description: 'OPEN and IN_PROGRESS only' }),
  ...Paging,
});
export const Respond = registry.register(
  'RespondAssetTicketRequest',
  z.object({ standbyAssetId: Uuid.optional(), vendorCall: Text(500).optional() }),
);
export const Resolve = registry.register(
  'ResolveAssetTicketRequest',
  z.object({
    resolution: Text(1000),
    doneOn: IsoDate.optional().openapi({
      description: 'PPM / calibration: the day it was done (default today)',
    }),
    parts: Text(500).optional(),
    vendorCall: Text(500).optional(),
    checklist: z
      .array(z.object({ line: Text(200), ok: z.boolean() }))
      .max(50)
      .optional(),
    certificateNo: Text(80).optional().openapi({ description: 'Required for a calibration' }),
  }),
);
export const CancelTicket = registry.register('CancelAssetTicketRequest', z.object({ reason: Reason }));
export const GeneratePpm = registry.register(
  'GeneratePpmRequest',
  z.object({ to: IsoDate.openapi({ description: 'Make jobs for every plan due on or before this day' }) }),
);
export const GenerateResult = registry.register(
  'GeneratePpmResult',
  z.object({ created: z.number().int(), tickets: z.array(Ticket) }),
);
export const DueQuery = z.object({ from: IsoDate, to: IsoDate });
export const DueRow = registry.register(
  'PpmDueRow',
  z.object({
    asset: z.object({
      id: Uuid,
      tag: z.string(),
      name: z.string(),
      criticality: Criticality,
      location: z.string().nullable(),
    }),
    planId: Uuid,
    kind: PlanKind,
    dueOn: IsoDate,
    overdue: z.boolean(),
    openTicketId: z.string().nullable(),
  }),
);
export const Condemn = registry.register('ProposeCondemnRequest', z.object({ reason: Reason }));
export const Dispose = registry.register('DisposeAssetRequest', z.object({ disposalRef: Text(120) }));
export const UptimeQuery = z.object({ from: IsoDate, to: IsoDate, criticality: Criticality.optional() });
export const Uptime = registry.register(
  'AssetUptimeReport',
  z.object({
    from: IsoDate,
    to: IsoDate,
    summary: z.object({
      assets: z.number().int(),
      uptimePct: z.number(),
      breakdowns: z.number().int(),
      mttrMinutes: z.number().int().nullable(),
      ppmCompliancePct: z
        .number()
        .nullable()
        .openapi({ description: 'PPM / calibration jobs due in the period done on time' }),
    }),
    rows: z.array(
      z.object({
        asset: z.object({ id: Uuid, tag: z.string(), name: z.string(), criticality: Criticality }),
        downMinutes: z.number().int(),
        uptimePct: z.number(),
        breakdowns: z.number().int(),
        mttrMinutes: z.number().int().nullable(),
      }),
    ),
  }),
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
    tags: ['assets'],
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

path('get', '/assets', 'listAssets', 'Asset register', {
  request: { query: AssetListQuery },
  ok: [200, 'Assets', page(AssetSummary)],
  errors: R,
});
path('post', '/assets', 'createAsset', 'Register (tag) an asset with its PPM / calibration plans', {
  request: body(CreateAsset),
  ok: [201, 'The asset', Asset],
  errors: W,
});
path(
  'get',
  '/assets/lookup',
  'lookupAsset',
  'Find an asset by its QR tag (any staff, to report a breakdown)',
  {
    request: { query: LookupQuery },
    ok: [200, 'The asset', AssetSummary],
    errors: [...R, 404],
  },
);
registry.registerPath({
  method: 'get',
  path: '/assets/labels.pdf',
  operationId: 'assetLabelsPdf',
  tags: ['assets'],
  security: [{ bearerAuth: [] }],
  summary: 'QR labels for assets (A4, 3 across): the QR holds only the tag',
  request: { query: LabelsQuery },
  responses: {
    200: {
      description: 'PDF',
      content: { 'application/pdf': { schema: z.string().openapi({ type: 'string', format: 'binary' }) } },
    },
    ...problemResponses(400, 401, 403, 404),
  },
});
path('get', '/assets/{id}', 'getAsset', 'Asset card: plans, open tickets, 12-month uptime', {
  request: id,
  ok: [200, 'The asset', Asset],
  errors: [...R, 404],
});
path('patch', '/assets/{id}', 'updateAsset', 'Change asset details (location, criticality, cover)', {
  request: { ...id, ...body(UpdateAsset) },
  ok: [200, 'The asset', Asset],
  errors: W,
});
path('post', '/assets/{id}/plans', 'addAssetPlan', 'Add a PPM / calibration plan', {
  request: { ...id, ...body(AddPlan) },
  ok: [201, 'The asset', Asset],
  errors: W,
});
path('patch', '/assets/plans/{id}', 'updateAssetPlan', 'Change a plan', {
  request: { ...id, ...body(UpdatePlan) },
  ok: [200, 'The asset', Asset],
  errors: W,
});
path(
  'post',
  '/assets/{id}/tickets',
  'raiseAssetTicket',
  'Report a breakdown (priority from criticality; P1 pages biomed)',
  {
    request: { ...id, ...body(RaiseTicket) },
    ok: [201, 'The ticket', Ticket],
    errors: W,
  },
);
path('get', '/assets/tickets', 'listAssetTickets', 'Maintenance tickets', {
  request: { query: TicketListQuery },
  ok: [200, 'Tickets', page(Ticket)],
  errors: R,
});
path(
  'post',
  '/assets/tickets/{id}/respond',
  'respondAssetTicket',
  'Biomed attends (response time; device under repair)',
  {
    request: { ...id, ...body(Respond) },
    ok: [200, 'The ticket', Ticket],
    errors: W,
  },
);
path(
  'post',
  '/assets/tickets/{id}/resolve',
  'resolveAssetTicket',
  'Resolve: device back in service / PPM done (next due moves)',
  {
    request: { ...id, ...body(Resolve) },
    ok: [200, 'The ticket', Ticket],
    errors: W,
  },
);
path('post', '/assets/tickets/{id}/cancel', 'cancelAssetTicket', 'Cancel a ticket raised in error', {
  request: { ...id, ...body(CancelTicket) },
  ok: [200, 'The ticket', Ticket],
  errors: W,
});
path(
  'post',
  '/assets/ppm/generate',
  'generatePpmTickets',
  'Make PPM / calibration jobs for plans due by a day',
  {
    request: body(GeneratePpm),
    ok: [201, 'Jobs made', GenerateResult],
    errors: W,
  },
);
path('get', '/assets/ppm/due', 'listPpmDue', 'PPM / calibration due in a period (overdue first)', {
  request: { query: DueQuery },
  ok: [200, 'Due', z.array(DueRow)],
  errors: R,
});
path('post', '/assets/{id}/condemn', 'proposeCondemnAsset', 'Biomed proposes condemnation', {
  request: { ...id, ...body(Condemn) },
  ok: [200, 'The asset', Asset],
  errors: W,
});
path(
  'post',
  '/assets/{id}/condemn/approve',
  'approveCondemnAsset',
  'Approve condemnation (not the proposer)',
  {
    request: id,
    ok: [200, 'The asset', Asset],
    errors: W,
  },
);
path('post', '/assets/{id}/dispose', 'disposeAsset', 'Record disposal (e-waste certificate)', {
  request: { ...id, ...body(Dispose) },
  ok: [200, 'The asset', Asset],
  errors: W,
});
path('get', '/assets/reports/uptime', 'getAssetUptime', 'Uptime, breakdowns, MTTR and PPM compliance', {
  request: { query: UptimeQuery },
  ok: [200, 'Report', Uptime],
  errors: R,
});
