import { z } from 'zod';
import { problemResponses, registry } from '../../lib/openapi.js';

const DateTime = z.string().openapi({ format: 'date-time' });
const IsoDate = z.iso.date().openapi({ description: 'YYYY-MM-DD', example: '2027-01-04' });
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
/** A time of day in IST, 24-hour "HH:MM". */
const Time = z.string().regex(TIME, 'A time like 10:30 (24-hour)').openapi({ example: '10:30' });
/** An end time may also be "24:00" (a session ending at midnight). */
const EndTime = z
  .string()
  .regex(/^(([01]\d|2[0-3]):[0-5]\d|24:00)$/, 'A time like 13:00 (24-hour)')
  .openapi({ example: '13:00' });
const minutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
const Weekday = z.number().int().min(1).max(7).openapi({ description: '1 = Monday ... 7 = Sunday' });
const SlotMinutes = z.number().int().min(5, 'At least 5 minutes').max(60, 'At most 60 minutes');
const MaxPatients = z.number().int().min(1).max(500);
const Room = z
  .string()
  .trim()
  .max(20)
  .nullable()
  .optional()
  .transform((v) => (v === '' ? null : v));
const Reason = z.string().trim().min(3, 'At least 3 characters').max(500);

export const ExceptionType = z.enum(['LEAVE', 'EXTRA_SESSION']);
export const AppointmentType = z.enum(['NEW', 'FOLLOW_UP']);
export const AppointmentSource = z.enum(['COUNTER', 'PHONE', 'WEBSITE']);
export const AppointmentStatus = z.enum([
  'BOOKED',
  'CHECKED_IN',
  'IN_CONSULT',
  'COMPLETED',
  'CANCELLED',
  'NO_SHOW',
]);
export const VisitStatus = z.enum(['WAITING', 'CALLED', 'IN_CONSULT', 'COMPLETED', 'NO_SHOW']);
export const PriorityFlag = z
  .enum(['SENIOR', 'CHILD', 'PREGNANT', 'DIVYANG', 'EMERGENCY'])
  .openapi({ description: 'SENIOR (60+) and CHILD (under 5) are also set from the age at check-in' });
export const FeeKind = z.enum(['FULL', 'FOLLOW_UP']);
export const SlotStatus = z
  .enum(['FREE', 'BOOKED', 'BLOCKED', 'PAST', 'FULL'])
  .openapi({ description: 'BLOCKED = leave; FULL = the session reached its max patients' });

/** Session times: end after start; max patients fit (each needs one slot). Paths are relative to the body. */
function checkSession(
  s: { startTime?: string; endTime?: string; slotMinutes?: number; maxPatients?: number },
  ctx: z.RefinementCtx,
) {
  if (!s.startTime || !s.endTime) return;
  const length = minutes(s.endTime) - minutes(s.startTime);
  if (length <= 0) {
    ctx.addIssue({ code: 'custom', path: ['endTime'], message: 'Must be after the start time' });
    return;
  }
  if (s.slotMinutes && s.maxPatients && s.maxPatients * s.slotMinutes > length) {
    ctx.addIssue({
      code: 'custom',
      path: ['maxPatients'],
      message: `At most ${Math.floor(length / s.slotMinutes)} (one slot each)`,
    });
  }
}

// ---- requests ---------------------------------------------------------------------------------------------------
const scheduleFields = {
  weekday: Weekday,
  startTime: Time,
  endTime: EndTime,
  slotMinutes: SlotMinutes,
  maxPatients: MaxPatients.openapi({ description: 'Most appointments in the session; walk-ins come on top' }),
  room: Room,
};
export const CreateSchedule = registry.register(
  'CreateOpdScheduleRequest',
  z.object({ doctorId: z.uuid(), ...scheduleFields }).superRefine(checkSession),
);
export const UpdateSchedule = registry.register(
  'UpdateOpdScheduleRequest',
  z
    .object(scheduleFields)
    .partial()
    .refine((o) => Object.keys(o).length > 0, 'Change at least one field'),
);
export const ScheduleListQuery = z.object({
  doctorId: z.uuid().optional(),
  weekday: z.coerce.number().int().min(1).max(7).optional(),
});

export const CreateException = registry.register(
  'CreateOpdScheduleExceptionRequest',
  z
    .object({
      doctorId: z.uuid(),
      date: IsoDate,
      type: ExceptionType,
      startTime: Time.optional().openapi({ description: 'LEAVE: leave out for the whole day' }),
      endTime: EndTime.optional(),
      slotMinutes: SlotMinutes.optional().openapi({ description: 'EXTRA_SESSION only' }),
      maxPatients: MaxPatients.optional().openapi({ description: 'EXTRA_SESSION only' }),
      room: Room,
      reason: Reason,
    })
    .superRefine((e, ctx) => {
      const need = (k: 'startTime' | 'endTime' | 'slotMinutes' | 'maxPatients') => {
        if (e[k] === undefined)
          ctx.addIssue({ code: 'custom', path: [k], message: 'Required for an extra session' });
      };
      if (e.type === 'EXTRA_SESSION')
        (['startTime', 'endTime', 'slotMinutes', 'maxPatients'] as const).forEach(need);
      if (e.type === 'LEAVE') {
        if ((e.startTime === undefined) !== (e.endTime === undefined)) {
          ctx.addIssue({
            code: 'custom',
            path: [e.startTime === undefined ? 'startTime' : 'endTime'],
            message: 'Give both times, or neither for the whole day',
          });
        }
        for (const k of ['slotMinutes', 'maxPatients'] as const) {
          if (e[k] !== undefined)
            ctx.addIssue({ code: 'custom', path: [k], message: 'Only for an extra session' });
        }
      }
      checkSession(e, ctx);
    }),
);
export const ExceptionListQuery = z.object({
  doctorId: z.uuid().optional(),
  from: IsoDate.optional().openapi({ description: 'Default: today' }),
  to: IsoDate.optional().openapi({ description: 'Default: 60 days after from' }),
});

export const SlotsQuery = z.object({ date: IsoDate });

export const BookAppointment = registry.register(
  'BookOpdAppointmentRequest',
  z.object({
    patientId: z.uuid(),
    doctorId: z.uuid(),
    date: IsoDate,
    slotTime: Time,
    type: AppointmentType.default('NEW').openapi({
      description: 'FOLLOW_UP only after an earlier visit with the same doctor',
    }),
    source: AppointmentSource.default('COUNTER'),
  }),
);
export const RescheduleAppointment = registry.register(
  'RescheduleOpdAppointmentRequest',
  z.object({ date: IsoDate, slotTime: Time }),
);
export const CancelAppointment = registry.register(
  'CancelOpdAppointmentRequest',
  z.object({ reason: Reason }),
);
const Flags = z
  .array(PriorityFlag)
  .max(5)
  .default([])
  .transform((f) => [...new Set(f)]);
export const CheckIn = registry.register('CheckInOpdAppointmentRequest', z.object({ priorityFlags: Flags }));
export const WalkIn = registry.register(
  'OpdWalkInRequest',
  z.object({ patientId: z.uuid(), doctorId: z.uuid(), priorityFlags: Flags }),
);
export const AppointmentListQuery = z
  .object({
    date: IsoDate.optional(),
    doctorId: z.uuid().optional(),
    patientId: z.uuid().optional(),
    status: AppointmentStatus.optional(),
  })
  .refine((q) => q.date || q.patientId, { message: 'Give a date or a patientId', path: ['date'] });
export const QueueQuery = z.object({
  date: IsoDate.optional().openapi({ description: "Default: today's token day" }),
});
export const DayEnd = registry.register(
  'OpdDayEndRequest',
  z.object({ date: IsoDate.optional().openapi({ description: "Default: today's token day" }) }),
);
export const DisplayQuery = z.object({
  doctorIds: z
    .string()
    .transform((s) => [
      ...new Set(
        s
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean),
      ),
    ])
    .pipe(z.array(z.uuid()).min(1).max(12))
    .openapi({ description: 'Comma-separated doctor ids (1-12)', example: '0190...,0191...' }),
});
export const CreateDisplayDevice = registry.register(
  'CreateOpdDisplayDeviceRequest',
  z.object({ name: z.string().trim().min(2).max(60) }),
);
export const IdParams = z.object({ id: z.uuid() });
export const DoctorParams = z.object({ doctorId: z.uuid() });
export const VisitListQuery = z.object({
  patientId: z.uuid(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

// ---- responses --------------------------------------------------------------------------------------------------
const PatientBrief = registry.register(
  'OpdPatientBrief',
  z.object({
    id: z.uuid(),
    uhid: z.string(),
    fullName: z.string(),
    gender: z.string(),
    ageYears: z.number().int().nullable(),
  }),
);
const DoctorBrief = registry.register(
  'OpdDoctorBrief',
  z.object({ id: z.uuid(), name: z.string(), department: z.object({ id: z.uuid(), name: z.string() }) }),
);

export const Schedule = registry.register(
  'OpdSchedule',
  z.object({
    id: z.uuid(),
    doctorId: z.uuid(),
    weekday: Weekday,
    startTime: Time,
    endTime: EndTime,
    slotMinutes: z.number().int(),
    maxPatients: z.number().int(),
    room: z.string().nullable(),
    isActive: z.boolean(),
    updatedAt: DateTime,
  }),
);
export const ScheduleException = registry.register(
  'OpdScheduleException',
  z.object({
    id: z.uuid(),
    doctorId: z.uuid(),
    date: IsoDate,
    type: ExceptionType,
    startTime: Time.nullable(),
    endTime: EndTime.nullable(),
    slotMinutes: z.number().int().nullable(),
    maxPatients: z.number().int().nullable(),
    room: z.string().nullable(),
    reason: z.string(),
    isActive: z.boolean(),
    createdAt: DateTime,
  }),
);
export const SlotGrid = registry.register(
  'OpdSlotGrid',
  z.object({
    doctorId: z.uuid(),
    date: IsoDate,
    onLeave: z.boolean().openapi({ description: 'A whole-day leave' }),
    sessions: z.array(
      z.object({
        id: z.uuid(),
        kind: z.enum(['WEEKLY', 'EXTRA']),
        startTime: Time,
        endTime: EndTime,
        slotMinutes: z.number().int(),
        maxPatients: z.number().int(),
        booked: z.number().int(),
        room: z.string().nullable(),
        slots: z.array(z.object({ time: Time, status: SlotStatus, appointmentId: z.uuid().nullable() })),
      }),
    ),
  }),
);

export const Appointment = registry.register(
  'OpdAppointment',
  z.object({
    id: z.uuid(),
    patient: PatientBrief,
    doctor: DoctorBrief,
    date: IsoDate,
    slotTime: Time,
    slotMinutes: z.number().int(),
    startsAt: DateTime,
    room: z.string().nullable(),
    type: AppointmentType,
    source: AppointmentSource,
    status: AppointmentStatus,
    visitId: z.uuid().nullable(),
    token: z.string().nullable(),
    cancelReason: z.string().nullable(),
    cancelledAt: DateTime.nullable(),
    createdAt: DateTime,
    updatedAt: DateTime,
  }),
);

export const Visit = registry.register(
  'OpdVisit',
  z.object({
    id: z.uuid(),
    patient: PatientBrief,
    doctor: DoctorBrief,
    appointmentId: z.uuid().nullable(),
    visitDate: IsoDate,
    tokenNo: z.number().int(),
    token: z.string().openapi({ example: 'T-007' }),
    room: z.string().nullable(),
    priorityFlags: z.array(PriorityFlag),
    status: VisitStatus,
    checkedInAt: DateTime,
    calledAt: DateTime.nullable(),
    startedAt: DateTime.nullable(),
    completedAt: DateTime.nullable(),
    fee: z.object({
      paise: z.number().int(),
      kind: FeeKind,
      reason: z.string(),
      followUpOfVisitId: z.uuid().nullable(),
    }),
  }),
);
const VisitWithPosition = registry.register(
  'OpdVisitWithPosition',
  Visit.extend({
    position: z
      .number()
      .int()
      .nullable()
      .openapi({ description: 'Place in the waiting line (1 = next); null when not waiting' }),
  }),
);

export const Queue = registry.register(
  'OpdQueue',
  z.object({
    doctor: DoctorBrief,
    date: IsoDate,
    nowServing: z.array(Visit).openapi({ description: 'CALLED and IN_CONSULT, latest call first' }),
    waiting: z.array(VisitWithPosition).openapi({ description: 'In queue order (priority applied)' }),
    counts: z.object({
      waiting: z.number().int(),
      called: z.number().int(),
      inConsult: z.number().int(),
      completed: z.number().int(),
      noShow: z.number().int(),
    }),
  }),
);

const DayEndResult = registry.register(
  'OpdDayEndResult',
  z.object({
    date: IsoDate,
    appointmentsNoShow: z.number().int(),
    visitsNoShow: z.number().int(),
    stillInConsult: z.number().int().openapi({ description: 'Visits left IN_CONSULT (not changed)' }),
  }),
);

export const Display = registry.register(
  'OpdDisplay',
  z.object({
    date: IsoDate,
    doctors: z.array(
      z.object({
        doctorId: z.uuid(),
        doctorName: z.string(),
        room: z.string().nullable(),
        nowServing: z.string().nullable().openapi({ description: 'Token only, never a name (spec BR-13)' }),
        next: z.array(z.string()).openapi({ description: 'The next 5 tokens' }),
      }),
    ),
    updatedAt: DateTime,
  }),
);

export const DisplayDevice = registry.register(
  'OpdDisplayDevice',
  z.object({
    id: z.uuid(),
    name: z.string(),
    isActive: z.boolean(),
    lastSeenAt: DateTime.nullable(),
    createdAt: DateTime,
  }),
);
const DisplayDeviceCreated = registry.register(
  'OpdDisplayDeviceCreated',
  DisplayDevice.extend({
    token: z.string().openapi({ description: 'Shown once: enter it on the TV. Only a hash is stored.' }),
  }),
);

// ---- OpenAPI paths ----------------------------------------------------------------------------------------------
const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });
const auth = [{ bearerAuth: [] }];
const tags = ['opd'];
const idem = z.object({ 'Idempotency-Key': z.string().min(8).max(255) });
type Method = 'get' | 'post' | 'patch';
function path(
  method: Method,
  p: string,
  operationId: string,
  summary: string,
  opts: {
    request?: Record<string, unknown>;
    ok: [number, string, z.ZodType];
    errors: number[];
    description?: string;
    security?: { [k: string]: string[] }[];
  },
) {
  registry.registerPath({
    method,
    path: p,
    operationId,
    tags,
    security: opts.security ?? auth,
    summary,
    ...(opts.description ? { description: opts.description } : {}),
    request: opts.request ?? {},
    responses: {
      [opts.ok[0]]: { description: opts.ok[1], ...json(opts.ok[2]) },
      ...problemResponses(...opts.errors),
    },
  });
}

// schedules
path('get', '/opd/schedules', 'listOpdSchedules', 'Active weekly OPD sessions (by doctor, weekday, start)', {
  request: { query: ScheduleListQuery },
  ok: [200, 'Sessions', z.object({ items: z.array(Schedule) })],
  errors: [401, 403, 422],
});
path('post', '/opd/schedules', 'createOpdSchedule', 'Add a weekly OPD session for a doctor', {
  description:
    '409 SCHEDULE_OVERLAP when it overlaps another session of the doctor, or the same room at that time.',
  request: { body: json(CreateSchedule) },
  ok: [201, 'Added', Schedule],
  errors: [401, 403, 404, 409, 422],
});
path('patch', '/opd/schedules/{id}', 'updateOpdSchedule', 'Change a weekly OPD session', {
  description: 'Existing appointments keep their time; check them in or reschedule them.',
  request: { params: IdParams, body: json(UpdateSchedule) },
  ok: [200, 'Saved', Schedule],
  errors: [401, 403, 404, 409, 422],
});
path('post', '/opd/schedules/{id}/deactivate', 'deactivateOpdSchedule', 'Stop a weekly OPD session', {
  request: { params: IdParams },
  ok: [200, 'Deactivated', Schedule],
  errors: [401, 403, 404],
});
path(
  'get',
  '/opd/schedule-exceptions',
  'listOpdScheduleExceptions',
  'Leave and extra sessions in a date range',
  {
    request: { query: ExceptionListQuery },
    ok: [200, 'Exceptions', z.object({ items: z.array(ScheduleException) })],
    errors: [401, 403, 422],
  },
);
path(
  'post',
  '/opd/schedule-exceptions',
  'createOpdScheduleException',
  'Add leave (day or hours) or an extra session',
  {
    description:
      'Leave over booked appointments is refused with 409 APPOINTMENTS_BOOKED (reschedule or cancel them first). ' +
      '409 SCHEDULE_OVERLAP when an extra session overlaps a session that day.',
    request: { body: json(CreateException) },
    ok: [201, 'Added', ScheduleException],
    errors: [401, 403, 404, 409, 422],
  },
);
path(
  'post',
  '/opd/schedule-exceptions/{id}/deactivate',
  'deactivateOpdScheduleException',
  'Remove a leave or extra session',
  {
    description: '409 APPOINTMENTS_BOOKED when an extra session still has booked appointments.',
    request: { params: IdParams },
    ok: [200, 'Deactivated', ScheduleException],
    errors: [401, 403, 404, 409],
  },
);
path(
  'get',
  '/opd/doctors/{doctorId}/slots',
  'getOpdSlots',
  "A doctor's slots on a date: free, booked, leave, past",
  {
    request: { params: DoctorParams, query: SlotsQuery },
    ok: [200, 'Slot grid', SlotGrid],
    errors: [401, 403, 404, 422],
  },
);

// appointments
path(
  'get',
  '/opd/appointments',
  'listOpdAppointments',
  'Appointments on a date (and doctor) or of a patient',
  {
    request: { query: AppointmentListQuery },
    ok: [200, 'Appointments by time', z.object({ items: z.array(Appointment) })],
    errors: [401, 403, 422],
  },
);
path('post', '/opd/appointments', 'bookOpdAppointment', 'Book a slot. Needs an Idempotency-Key header.', {
  description:
    '409 SLOT_TAKEN (with nextFree[]) when someone booked it first; 409 DUPLICATE_APPOINTMENT when the patient ' +
    'already has a booking with this doctor that day; 409 SESSION_FULL; 404 SLOT_NOT_FOUND; 422 SLOT_IN_PAST, ' +
    'OUTSIDE_BOOKING_WINDOW, FOLLOW_UP_NOT_ALLOWED, DOCTOR_INACTIVE; 409 PATIENT_MERGED; 423 PATIENT_BLOCKED. ' +
    'Queues an SMS to the patient.',
  request: { headers: idem, body: json(BookAppointment) },
  ok: [201, 'Booked', Appointment],
  errors: [400, 401, 403, 404, 409, 422, 423],
});
path('get', '/opd/appointments/{id}', 'getOpdAppointment', 'One appointment', {
  request: { params: IdParams },
  ok: [200, 'Appointment', Appointment],
  errors: [401, 403, 404],
});
path(
  'patch',
  '/opd/appointments/{id}',
  'rescheduleOpdAppointment',
  'Move a booked appointment to another slot',
  {
    description:
      'Same checks as booking; only BOOKED (409 INVALID_STATUS). The audit row keeps the old slot.',
    request: { params: IdParams, body: json(RescheduleAppointment) },
    ok: [200, 'Rescheduled', Appointment],
    errors: [401, 403, 404, 409, 422],
  },
);
path(
  'post',
  '/opd/appointments/{id}/cancel',
  'cancelOpdAppointment',
  'Cancel a booked appointment with a reason',
  {
    request: { params: IdParams, body: json(CancelAppointment) },
    ok: [200, 'Cancelled', Appointment],
    errors: [401, 403, 404, 409, 422],
  },
);
path(
  'post',
  '/opd/appointments/{id}/check-in',
  'checkInOpdAppointment',
  'Check in: creates the visit with a token. Needs an Idempotency-Key header.',
  {
    description:
      "Only on the appointment's day (422 NOT_TODAY) and only BOOKED (409 INVALID_STATUS). " +
      'The fee is set here: the follow-up fee within the follow-up days after a full-fee visit, else the consultation fee.',
    request: { headers: idem, params: IdParams, body: json(CheckIn) },
    ok: [201, 'Checked in', VisitWithPosition],
    errors: [400, 401, 403, 404, 409, 422, 423],
  },
);

// visits and queue
path(
  'post',
  '/opd/visits/walk-in',
  'createOpdWalkIn',
  'Walk-in visit with a token. Needs an Idempotency-Key header.',
  {
    description:
      '409 APPOINTMENT_EXISTS (with appointmentId) when the patient has a booking with this doctor today: check that in ' +
      'instead; 409 DUPLICATE_VISIT when already in this queue; 422 DOCTOR_ON_LEAVE.',
    request: { headers: idem, body: json(WalkIn) },
    ok: [201, 'Registered', VisitWithPosition],
    errors: [400, 401, 403, 404, 409, 422, 423],
  },
);
path('get', '/opd/visits/{id}', 'getOpdVisit', 'One visit', {
  request: { params: IdParams },
  ok: [200, 'Visit', VisitWithPosition],
  errors: [401, 403, 404],
});
path(
  'get',
  '/opd/queues/{doctorId}',
  'getOpdQueue',
  "A doctor's queue: now serving and the waiting line in order",
  {
    request: { params: DoctorParams, query: QueueQuery },
    ok: [200, 'Queue', Queue],
    errors: [401, 403, 404, 422],
  },
);
path('post', '/opd/queues/{doctorId}/call-next', 'callNextOpdPatient', 'Call the first waiting patient', {
  description: '409 QUEUE_EMPTY when nobody is waiting.',
  request: { params: DoctorParams },
  ok: [200, 'Called', Visit],
  errors: [401, 403, 404, 409],
});
path('post', '/opd/visits/{id}/start', 'startOpdConsult', 'Start the consultation of a called patient', {
  description: '409 INVALID_STATUS unless CALLED.',
  request: { params: IdParams },
  ok: [200, 'Started', Visit],
  errors: [401, 403, 404, 409],
});
path('post', '/opd/visits/{id}/complete', 'completeOpdConsult', 'Complete the consultation', {
  description: '409 INVALID_STATUS unless IN_CONSULT.',
  request: { params: IdParams },
  ok: [200, 'Completed', Visit],
  errors: [401, 403, 404, 409],
});
path(
  'post',
  '/opd/visits/{id}/no-show',
  'markOpdNoShow',
  'The patient did not come: a waiting or called visit becomes NO_SHOW',
  {
    description: '409 INVALID_STATUS unless WAITING or CALLED. The appointment (if any) becomes NO_SHOW too.',
    request: { params: IdParams },
    ok: [200, 'Marked', Visit],
    errors: [401, 403, 404, 409],
  },
);
path('get', '/opd/visits', 'listOpdVisits', "A patient's OPD visits, newest first", {
  request: { query: VisitListQuery },
  ok: [200, 'Visits', z.object({ items: z.array(Visit) })],
  errors: [401, 403, 422],
});
path('get', '/opd/my-doctor', 'getMyOpdDoctor', 'The doctor record linked to the signed-in user', {
  description: '404 NOT_A_DOCTOR when the user is not linked to a doctor (doctor master > login).',
  ok: [200, 'Doctor', DoctorBrief.extend({ isActive: z.boolean() })],
  errors: [401, 404],
});
path(
  'post',
  '/opd/day-end',
  'runOpdDayEnd',
  'Close an OPD day: left-over bookings and waiting visits become NO_SHOW',
  {
    description: 'Run by a scheduled job after OPD hours (from D01), or by hand. Safe to run again.',
    request: { body: json(DayEnd) },
    ok: [200, 'Closed', DayEndResult],
    errors: [401, 403, 422],
  },
);

// display
path(
  'get',
  '/opd/display',
  'getOpdDisplay',
  'Waiting-area TV: now serving and the next 5 tokens per doctor',
  {
    description:
      'Authenticated with a display-device token in the X-Display-Token header (not a user sign-in). Tokens and ' +
      'rooms only, never patient names. Poll every few seconds.',
    security: [{ displayToken: [] }],
    request: { query: DisplayQuery, headers: z.object({ 'X-Display-Token': z.string().min(20) }) },
    ok: [200, 'Display', Display],
    errors: [401, 422],
  },
);
path('get', '/opd/display-devices', 'listOpdDisplayDevices', 'Waiting-area TVs', {
  ok: [200, 'Devices', z.object({ items: z.array(DisplayDevice) })],
  errors: [401, 403],
});
path('post', '/opd/display-devices', 'createOpdDisplayDevice', 'Add a TV: returns its token once', {
  request: { body: json(CreateDisplayDevice) },
  ok: [201, 'Added', DisplayDeviceCreated],
  errors: [401, 403, 422],
});
path(
  'post',
  '/opd/display-devices/{id}/deactivate',
  'deactivateOpdDisplayDevice',
  'Switch a TV off (its token stops working)',
  {
    request: { params: IdParams },
    ok: [200, 'Deactivated', DisplayDevice],
    errors: [401, 403, 404],
  },
);

registry.registerComponent('securitySchemes', 'displayToken', {
  type: 'apiKey',
  in: 'header',
  name: 'X-Display-Token',
});
