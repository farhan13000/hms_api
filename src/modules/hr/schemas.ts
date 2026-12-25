// HR core (A23, spec M10): request / response schemas and OpenAPI paths for employees and joining, credentials and
// privileges, shifts and the roster, punches and regularisation, leave, exit and the staff self-service (/hr/me).
// Leave quantities travel as days (0.5 steps); the database keeps whole half-days.
import { z } from 'zod';
import { problemResponses, registry } from '../../lib/openapi.js';

const DateTime = z.string().openapi({ format: 'date-time' });
const IsoDate = z.iso.date().openapi({ description: 'YYYY-MM-DD', example: '2027-01-04' });
const Uuid = z.uuid();
const Reason = z.string().trim().min(3, 'At least 3 characters').max(500);
const Note = z.string().trim().max(500);
const Text = (max: number) => z.string().trim().min(1).max(max);
const Mobile = z.string().regex(/^[6-9]\d{9}$/, 'A 10-digit Indian mobile number');
const Person = z.object({ id: Uuid, name: z.string() }).nullable();
const RoleCodes = z.array(z.string().regex(/^[A-Z_]{2,40}$/)).max(10);
const Code = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z][A-Z0-9_]{0,39}$/, 'Capitals, digits or underscore, e.g. PROC_LAP_CHOLE');
const Days = z.number().openapi({ description: 'Days, in steps of 0.5' });
export const IdParams = z.object({ id: Uuid });
export const KeyParams = z.object({ id: Uuid, key: z.string().regex(/^[a-zA-Z][a-zA-Z0-9]{0,39}$/) });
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

export const Category = z.enum([
  'DOCTOR',
  'NURSE',
  'PARAMEDICAL',
  'ADMIN',
  'SUPPORT',
  'CONTRACT',
  'CONSULTANT',
]);
export const EmployeeStatus = z.enum([
  'OFFERED',
  'PROBATION',
  'CONFIRMED',
  'NOTICE',
  'EXITED',
  'SUSPENDED',
  'ABSCONDED',
]);
export const CredentialType = z.enum(['COUNCIL_REG', 'DEGREE', 'BLS', 'ACLS', 'PALS', 'INDEMNITY', 'OTHER']);
export const CredentialState = z.enum(['PENDING', 'ACTIVE', 'EXPIRING', 'EXPIRED', 'REVOKED']);
export const VerifyMethod = z.enum(['PORTAL', 'LETTER', 'ORIGINAL']);
export const PrivilegeLevel = z.enum(['INDEPENDENT', 'SUPERVISED']);
export const PrivilegeStatus = z.enum(['REQUESTED', 'ACTIVE', 'SUSPENDED', 'REVOKED', 'REJECTED']);
export const RequestStatus = z.enum(['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED']);
export const ExitType = z.enum([
  'RESIGNATION',
  'TERMINATION',
  'RETIREMENT',
  'ABSCONDING',
  'DEATH',
  'CONTRACT_END',
]);
export const ExitStatus = z.enum(['INITIATED', 'COMPLETED', 'WITHDRAWN']);
export const DayStatus = z.enum(['PRESENT', 'HALF_DAY', 'ABSENT', 'LEAVE', 'OFF', 'MISSED_PUNCH']);
export const ViolationRule = z.enum([
  'REST',
  'WEEKLY_HOURS',
  'CONSECUTIVE_NIGHTS',
  'WEEKLY_OFF',
  'ON_LEAVE',
  'COVERAGE',
]);
export const EventType = z.enum(['CONFIRM', 'TRANSFER', 'PROMOTION', 'ROLES']);

// ---- employees ---------------------------------------------------------------------------------------------------
const Personal = {
  name: Text(100),
  dob: IsoDate.nullable().optional(),
  gender: z.enum(['M', 'F', 'O']).nullable().optional(),
  mobile: Mobile,
  email: z.email().max(120).nullable().optional(),
  address: z.string().trim().max(300).nullable().optional(),
  pan: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{5}\d{4}[A-Z]$/, 'PAN like ABCDE1234F')
    .nullable()
    .optional(),
  aadhaarLast4: z
    .string()
    .regex(/^\d{4}$/, 'Only the last 4 digits (Aadhaar is never stored)')
    .nullable()
    .optional(),
  uan: z
    .string()
    .regex(/^\d{12}$/, '12 digits')
    .nullable()
    .optional(),
  esicNo: z
    .string()
    .regex(/^\d{10,17}$/, '10-17 digits')
    .nullable()
    .optional(),
  bankName: z.string().trim().max(100).nullable().optional(),
  bankAccount: z
    .string()
    .regex(/^\d{6,18}$/, '6-18 digits')
    .nullable()
    .optional(),
  bankIfsc: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{4}0[A-Z0-9]{6}$/, 'IFSC like SBIN0001234')
    .nullable()
    .optional(),
};
export const CreateEmployee = registry.register(
  'HrCreateEmployee',
  z.object({
    ...Personal,
    category: Category,
    departmentId: Uuid.nullable().optional(),
    designation: Text(100),
    grade: z.string().trim().max(20).nullable().optional(),
    roles: RoleCodes.default([]).openapi({ description: 'Sign-in roles given at joining' }),
    joinDate: IsoDate,
    doctorId: Uuid.nullable()
      .optional()
      .openapi({ description: 'The doctor master row (doctors / consultants)' }),
  }),
);
export const UpdateEmployee = registry.register(
  'HrUpdateEmployee',
  z
    .object(Personal)
    .partial()
    .extend({
      joinDate: IsoDate.optional().openapi({ description: 'Only before joining' }),
      doctorId: Uuid.nullable().optional(),
      bankVerified: z.boolean().optional().openapi({ description: 'A bank change clears it (spec BR-14)' }),
    })
    .refine((v) => Object.values(v).some((x) => x !== undefined), 'Change at least one field'),
);
export const EmployeeListQuery = z.object({
  search: z.string().trim().max(100).optional(),
  status: EmployeeStatus.optional(),
  category: Category.optional(),
  departmentId: Uuid.optional(),
  ...Paging,
});
export const OnboardingDone = registry.register(
  'HrOnboardingDone',
  z.object({ done: z.boolean(), note: Note.optional() }),
);
export const Join = registry.register(
  'HrJoin',
  z.object({
    joinDate: IsoDate.optional().openapi({ description: 'Defaults to the planned joining date' }),
    username: z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[a-z0-9._-]{3,32}$/, '3-32 characters: letters, digits, dot, dash or underscore')
      .optional()
      .openapi({ description: 'New sign-in username; leave out to use linkUserId' }),
    linkUserId: Uuid.optional().openapi({ description: 'Link an existing sign-in account instead' }),
  }),
);
export const AddEvent = registry.register(
  'HrAddEvent',
  z.object({
    event: EventType,
    effectiveOn: IsoDate,
    departmentId: Uuid.nullable().optional(),
    designation: Text(100).optional(),
    grade: z.string().trim().max(20).nullable().optional(),
    roles: RoleCodes.optional(),
    note: Note.optional(),
  }),
);
export const ReasonBody = registry.register('HrReason', z.object({ reason: Reason }));
export const NoteBody = registry.register('HrNote', z.object({ note: Note.optional() }));
export const Decide = registry.register(
  'HrDecide',
  z.object({ approve: z.boolean(), note: Note.optional() }),
);

const Masked = z.string().nullable().openapi({ description: 'Masked: only the last 4 characters show' });
export const Standing = registry.register(
  'HrStanding',
  z.object({
    ok: z
      .boolean()
      .openapi({ description: 'May work clinically (registration current, nothing hard-stop lapsed)' }),
    reason: z.enum(['NO_COUNCIL_REG', 'CREDENTIAL_EXPIRED', 'EMPLOYEE_INACTIVE']).nullable(),
    detail: z.string().nullable(),
  }),
);
export const EmployeeSummary = registry.register(
  'HrEmployeeSummary',
  z.object({
    id: Uuid,
    empNo: z.string(),
    name: z.string(),
    mobile: z.string(),
    category: Category,
    status: EmployeeStatus,
    department: Person,
    designation: z.string(),
    grade: z.string().nullable(),
    joinDate: IsoDate,
    hasLogin: z.boolean(),
    standing: Standing,
  }),
);
export const Credential = registry.register(
  'HrCredential',
  z.object({
    id: Uuid,
    type: CredentialType,
    number: z.string(),
    issuingBody: z.string(),
    validFrom: IsoDate.nullable(),
    validTill: IsoDate.nullable(),
    hardStop: z.boolean(),
    state: CredentialState,
    daysLeft: z.number().int().nullable(),
    verifyMethod: VerifyMethod.nullable(),
    verifiedBy: Person,
    verifiedAt: DateTime.nullable(),
    revokeReason: z.string().nullable(),
    fileUrl: z.string().nullable(),
    createdAt: DateTime,
  }),
);
export const Privilege = registry.register(
  'HrPrivilege',
  z.object({
    id: Uuid,
    code: z.string(),
    level: PrivilegeLevel,
    status: PrivilegeStatus.openapi({
      description:
        'ACTIVE shows as SUSPENDED while the hard-stop credential is lapsed, even before the daily job',
    }),
    reviewDue: IsoDate.nullable(),
    reviewOverdue: z.boolean(),
    note: z.string().nullable(),
    requestedBy: Person,
    decidedBy: Person,
    decidedAt: DateTime.nullable(),
    decisionNote: z.string().nullable(),
    suspendReason: z.string().nullable(),
  }),
);
export const PrivilegeRow = registry.register(
  'HrPrivilegeRow',
  Privilege.extend({ employee: z.object({ id: Uuid, empNo: z.string(), name: z.string() }) }),
);
const ExitView = z.object({
  id: Uuid,
  type: ExitType,
  noticeDate: IsoDate,
  lastWorkingDay: IsoDate,
  reason: z.string(),
  status: ExitStatus,
  clearance: z.array(
    z.object({
      key: z.string(),
      label: z.string(),
      cleared: z.boolean(),
      clearedBy: Person,
      clearedAt: DateTime.nullable(),
      note: z.string().nullable(),
    }),
  ),
  clearancePending: z.number().int(),
  completedBy: Person,
  completedAt: DateTime.nullable(),
});
export const Exit = registry.register('HrExit', ExitView);
export const ExitRow = registry.register(
  'HrExitRow',
  ExitView.extend({ employee: z.object({ id: Uuid, empNo: z.string(), name: z.string() }) }),
);
export const EmployeeDetail = registry.register(
  'HrEmployee',
  EmployeeSummary.extend({
    dob: IsoDate.nullable(),
    gender: z.string().nullable(),
    email: z.string().nullable(),
    address: z.string().nullable(),
    roles: z.array(z.string()),
    confirmedOn: IsoDate.nullable(),
    exitedOn: IsoDate.nullable(),
    suspendReason: z.string().nullable(),
    pan: Masked,
    aadhaarLast4: z.string().nullable(),
    uan: z.string().nullable(),
    esicNo: z.string().nullable(),
    bankName: z.string().nullable(),
    bankAccount: Masked,
    bankIfsc: z.string().nullable(),
    bankVerified: z.boolean(),
    user: z.object({ id: Uuid, username: z.string(), isActive: z.boolean() }).nullable(),
    doctor: Person,
    onboarding: z.array(
      z.object({
        key: z.string(),
        label: z.string(),
        mandatory: z.boolean(),
        done: z.boolean(),
        doneBy: Person,
        doneAt: DateTime.nullable(),
        note: z.string().nullable(),
      }),
    ),
    documents: z.array(
      z.object({ id: Uuid, kind: z.string(), label: z.string(), url: z.string(), createdAt: DateTime }),
    ),
    credentials: z.array(Credential),
    privileges: z.array(Privilege),
    events: z.array(
      z.object({
        id: Uuid,
        event: z.string(),
        effectiveOn: IsoDate,
        before: z.unknown(),
        after: z.unknown(),
        note: z.string().nullable(),
        by: Person,
        at: DateTime,
      }),
    ),
    exit: Exit.nullable(),
  }),
);
export const JoinResult = registry.register(
  'HrJoinResult',
  z.object({
    employee: EmployeeDetail,
    temporaryPassword: z
      .string()
      .nullable()
      .openapi({ description: 'Only when a new sign-in was made; shown once' }),
  }),
);
export const DocumentQuery = z.object({
  kind: Code.openapi({ description: 'e.g. OFFER_LETTER, ID_PROOF' }),
  label: Text(120),
});

// ---- credentials and privileges ----------------------------------------------------------------------------------
export const AddCredential = registry.register(
  'HrAddCredential',
  z
    .object({
      type: CredentialType,
      number: Text(60),
      issuingBody: Text(120),
      validFrom: IsoDate.nullable().optional(),
      validTill: IsoDate.nullable().optional(),
      hardStop: z
        .boolean()
        .optional()
        .openapi({ description: 'Lapse suspends clinical privileges; defaults to true for COUNCIL_REG' }),
    })
    .refine((v) => !v.validFrom || !v.validTill || v.validTill >= v.validFrom, {
      message: 'Valid till is before valid from',
      path: ['validTill'],
    })
    .refine((v) => v.type !== 'COUNCIL_REG' || !!v.validTill, {
      message: 'A council registration needs its renewal date',
      path: ['validTill'],
    }),
);
export const VerifyCredential = registry.register('HrVerifyCredential', z.object({ method: VerifyMethod }));
export const ExpiringQuery = z.object({ days: z.coerce.number().int().min(0).max(365).default(90) });
export const ExpiringRow = registry.register(
  'HrExpiringCredential',
  Credential.extend({
    employee: z.object({ id: Uuid, empNo: z.string(), name: z.string(), category: Category }),
  }),
);
export const RequestPrivilege = registry.register(
  'HrRequestPrivilege',
  z.object({ code: Code, level: PrivilegeLevel, note: Note.optional() }),
);
export const DecidePrivilege = registry.register(
  'HrDecidePrivilege',
  z
    .object({ approve: z.boolean(), reviewDue: IsoDate.optional(), note: Note.optional() })
    .refine((v) => !v.approve || !!v.reviewDue, {
      message: 'A granted privilege needs a review date (spec BR-04)',
      path: ['reviewDue'],
    }),
);
export const PrivilegeListQuery = z.object({
  status: PrivilegeStatus.optional(),
  code: Code.optional(),
  ...Paging,
});
export const PrivilegeCheckQuery = z
  .object({ employeeId: Uuid.optional(), doctorId: Uuid.optional(), code: Code })
  .refine((v) => !!v.employeeId !== !!v.doctorId, 'Give employeeId or doctorId');
export const PrivilegeCheck = registry.register(
  'HrPrivilegeCheck',
  z.object({
    allowed: z.boolean(),
    level: PrivilegeLevel.nullable(),
    reason: z
      .enum([
        'NOT_AN_EMPLOYEE',
        'EMPLOYEE_INACTIVE',
        'NO_COUNCIL_REG',
        'CREDENTIAL_EXPIRED',
        'NOT_GRANTED',
        'SUSPENDED',
      ])
      .nullable(),
    detail: z.string().nullable(),
  }),
);

// ---- shifts and roster -------------------------------------------------------------------------------------------
const HHMM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'A time like 08:00 (24-hour)');
export const Shift = registry.register(
  'HrShift',
  z.object({
    id: Uuid,
    code: z.string(),
    name: z.string(),
    start: z.string(),
    end: z.string(),
    hours: z.number(),
    isNight: z.boolean(),
    isOff: z.boolean(),
    isActive: z.boolean(),
  }),
);
export const CreateShift = registry.register(
  'HrCreateShift',
  z.object({
    code: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z][A-Z0-9]{0,9}$/, 'Up to 10 capitals / digits'),
    name: Text(60),
    start: HHMM,
    end: HHMM.openapi({ description: 'Before the start = ends the next day' }),
    isNight: z.boolean().default(false),
  }),
);
export const UpdateShift = registry.register(
  'HrUpdateShift',
  z.object({
    name: Text(60).optional(),
    start: HHMM.optional(),
    end: HHMM.optional(),
    isNight: z.boolean().optional(),
    isActive: z.boolean().optional(),
  }),
);
export const RequirementsQuery = z.object({ departmentId: Uuid });
const RequirementItem = z.object({
  shiftCode: z.string().trim().toUpperCase().min(1).max(10),
  category: Category.nullable().default(null),
  minStaff: z.number().int().min(0).max(100),
});
export const Requirements = registry.register(
  'HrRosterRequirements',
  z.object({ departmentId: Uuid, items: z.array(RequirementItem).max(40) }),
);
export const RosterQuery = z
  .object({ departmentId: Uuid, from: IsoDate, to: IsoDate })
  .refine((v) => v.to >= v.from, { message: 'To is before from', path: ['to'] })
  .refine((v) => Date.parse(v.to) - Date.parse(v.from) <= 41 * 86_400_000, {
    message: 'At most 6 weeks at a time',
    path: ['to'],
  });
export const Violation = registry.register(
  'HrRosterViolation',
  z.object({
    rule: ViolationRule,
    employeeId: Uuid.nullable(),
    date: IsoDate,
    shiftCode: z.string().nullable(),
    detail: z.string(),
  }),
);
export const Roster = registry.register(
  'HrRoster',
  z.object({
    departmentId: Uuid,
    from: IsoDate,
    to: IsoDate,
    people: z.array(
      z.object({
        id: Uuid,
        empNo: z.string(),
        name: z.string(),
        category: Category,
        grade: z.string().nullable(),
        days: z.array(
          z.object({
            date: IsoDate,
            entryId: Uuid.nullable(),
            shiftCode: z.string().nullable(),
            published: z.boolean(),
            changeReason: z.string().nullable(),
            leave: z.string().nullable().openapi({ description: 'Approved leave type code that day' }),
          }),
        ),
      }),
    ),
    drafts: z.number().int().openapi({ description: 'Saved changes not published yet' }),
    violations: z.array(Violation),
    lastPublish: z
      .object({
        at: DateTime,
        by: Person,
        overrideReason: z.string().nullable(),
        violations: z.number().int(),
      })
      .nullable(),
  }),
);
export const SaveRoster = registry.register(
  'HrSaveRoster',
  z.object({
    departmentId: Uuid,
    entries: z
      .array(
        z.object({
          employeeId: Uuid,
          date: IsoDate,
          shiftCode: z.string().trim().toUpperCase().min(1).max(10),
        }),
      )
      .min(1)
      .max(1000),
    reason: Reason.optional().openapi({ description: 'Needed when a published day changes' }),
  }),
);
export const PublishRoster = registry.register(
  'HrPublishRoster',
  z
    .object({ departmentId: Uuid, from: IsoDate, to: IsoDate, overrideReason: Reason.optional() })
    .refine((v) => v.to >= v.from, { message: 'To is before from', path: ['to'] }),
);
export const RequestSwap = registry.register(
  'HrRequestSwap',
  z
    .object({ entryAId: Uuid, entryBId: Uuid, reason: Reason })
    .refine((v) => v.entryAId !== v.entryBId, { message: 'Choose two different shifts', path: ['entryBId'] }),
);
const SwapSide = z.object({
  entryId: Uuid,
  employee: z.object({ id: Uuid, empNo: z.string(), name: z.string() }),
  date: IsoDate,
  shiftCode: z.string(),
});
export const Swap = registry.register(
  'HrSwap',
  z.object({
    id: Uuid,
    a: SwapSide,
    b: SwapSide,
    reason: z.string(),
    status: RequestStatus,
    requestedBy: Person,
    decidedBy: Person,
    decidedAt: DateTime.nullable(),
    decisionNote: z.string().nullable(),
    createdAt: DateTime,
  }),
);
export const StatusQuery = z.object({ status: RequestStatus.optional(), ...Paging });

// ---- attendance ----------------------------------------------------------------------------------------------------
export const Punches = registry.register(
  'HrPunches',
  z.object({
    punches: z
      .array(
        z
          .object({
            employeeId: Uuid.optional(),
            empNo: z.string().trim().max(30).optional(),
            at: DateTime,
            deviceId: z.string().trim().max(60).optional(),
          })
          .refine((p) => !!p.employeeId || !!p.empNo, 'Give employeeId or empNo'),
      )
      .min(1)
      .max(5000),
  }),
);
export const PunchResult = registry.register(
  'HrPunchResult',
  z.object({
    added: z.number().int(),
    duplicates: z.number().int().openapi({ description: 'Already there (re-sending a batch is safe)' }),
    unknown: z.array(z.string()).openapi({ description: 'Employee numbers / ids not found' }),
    errors: z.array(z.string()),
  }),
);
export const AttendanceQuery = z
  .object({ departmentId: Uuid.optional(), employeeId: Uuid.optional(), from: IsoDate, to: IsoDate })
  .refine((v) => !!v.departmentId || !!v.employeeId, 'Give departmentId or employeeId')
  .refine((v) => v.to >= v.from && Date.parse(v.to) - Date.parse(v.from) <= 30 * 86_400_000, {
    message: 'From .. to, at most 31 days',
    path: ['to'],
  });
const AttendanceDay = z.object({
  date: IsoDate,
  shiftCode: z.string().nullable(),
  status: DayStatus,
  firstIn: DateTime.nullable(),
  lastOut: DateTime.nullable(),
  workedMinutes: z.number().int(),
  lateMinutes: z.number().int(),
  earlyMinutes: z.number().int(),
  overtimeMinutes: z.number().int(),
  punches: z.array(z.object({ at: DateTime, source: z.string() })),
  regularisation: RequestStatus.nullable(),
});
export const Attendance = registry.register(
  'HrAttendance',
  z.object({
    from: IsoDate,
    to: IsoDate,
    people: z.array(
      z.object({
        id: Uuid,
        empNo: z.string(),
        name: z.string(),
        days: z.array(AttendanceDay),
        totals: z.object({
          present: Days,
          absent: z.number().int(),
          leave: Days,
          lateDays: z.number().int(),
          overtimeMinutes: z.number().int(),
        }),
      }),
    ),
  }),
);
export const RequestRegularisation = registry.register(
  'HrRequestRegularisation',
  z
    .object({ date: IsoDate, inAt: DateTime.optional(), outAt: DateTime.optional(), reason: Reason })
    .refine((v) => !!v.inAt || !!v.outAt, 'Give the in time, the out time or both')
    .refine((v) => !v.inAt || !v.outAt || v.outAt > v.inAt, { message: 'Out is before in', path: ['outAt'] }),
);
export const Regularisation = registry.register(
  'HrRegularisation',
  z.object({
    id: Uuid,
    employee: z.object({ id: Uuid, empNo: z.string(), name: z.string() }),
    date: IsoDate,
    inAt: DateTime.nullable(),
    outAt: DateTime.nullable(),
    reason: z.string(),
    status: RequestStatus,
    requestedBy: Person,
    decidedBy: Person,
    decidedAt: DateTime.nullable(),
    decisionNote: z.string().nullable(),
    createdAt: DateTime,
  }),
);

// ---- leave -------------------------------------------------------------------------------------------------------
export const Accrual = z.enum(['MONTHLY', 'YEARLY', 'NONE']);
const HalfStep = z
  .number()
  .min(0)
  .max(365)
  .refine((v) => Number.isInteger(v * 2), 'In steps of 0.5');
export const LeaveType = registry.register(
  'HrLeaveType',
  z.object({
    id: Uuid,
    code: z.string(),
    name: z.string(),
    paid: z.boolean(),
    accrual: Accrual,
    annualDays: Days,
    carryMaxDays: Days,
    unlimited: z.boolean(),
    noticeDays: z.number().int(),
    isActive: z.boolean(),
  }),
);
export const CreateLeaveType = registry.register(
  'HrCreateLeaveType',
  z.object({
    code: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z]{2,6}$/, '2-6 capitals'),
    name: Text(60),
    paid: z.boolean().default(true),
    accrual: Accrual,
    annualDays: HalfStep,
    carryMaxDays: HalfStep.default(0),
    unlimited: z.boolean().default(false),
    noticeDays: z.number().int().min(0).max(90).default(0),
  }),
);
export const UpdateLeaveType = registry.register(
  'HrUpdateLeaveType',
  z.object({
    name: Text(60).optional(),
    annualDays: HalfStep.optional(),
    carryMaxDays: HalfStep.optional(),
    noticeDays: z.number().int().min(0).max(90).optional(),
    isActive: z.boolean().optional(),
  }),
);
export const YearQuery = z.object({ year: z.coerce.number().int().min(2000).max(2100).optional() });
export const LeaveBalance = registry.register(
  'HrLeaveBalance',
  z.object({
    leaveType: z.object({ id: Uuid, code: z.string(), name: z.string(), unlimited: z.boolean() }),
    year: z.number().int(),
    opening: Days,
    adjusted: Days,
    accrued: Days,
    used: Days,
    pending: Days,
    available: Days,
  }),
);
export const AdjustLeave = registry.register(
  'HrAdjustLeave',
  z.object({
    leaveTypeId: Uuid,
    year: z.number().int().min(2000).max(2100),
    days: z
      .number()
      .min(-365)
      .max(365)
      .refine((v) => v !== 0 && Number.isInteger(v * 2), 'Non-zero, in steps of 0.5'),
    reason: Reason,
  }),
);
export const CarryForward = registry.register(
  'HrCarryForward',
  z.object({ year: z.number().int().min(2000).max(2100).openapi({ description: 'The year that ended' }) }),
);
export const ApplyLeave = registry.register(
  'HrApplyLeave',
  z
    .object({
      leaveTypeId: Uuid,
      from: IsoDate,
      to: IsoDate,
      halfDay: z.boolean().default(false),
      reason: Reason,
    })
    .refine((v) => v.to >= v.from, { message: 'To is before from', path: ['to'] })
    .refine((v) => !v.halfDay || v.from === v.to, { message: 'A half day is one day', path: ['halfDay'] })
    .refine((v) => v.from.slice(0, 4) === v.to.slice(0, 4), {
      message: 'Split leave across the new year into two requests',
      path: ['to'],
    }),
);
export const LeaveRequest = registry.register(
  'HrLeaveRequest',
  z.object({
    id: Uuid,
    employee: z.object({ id: Uuid, empNo: z.string(), name: z.string() }),
    leaveType: z.object({ id: Uuid, code: z.string(), name: z.string() }),
    from: IsoDate,
    to: IsoDate,
    halfDay: z.boolean(),
    days: Days,
    reason: z.string(),
    status: RequestStatus,
    appliedBy: Person,
    decidedBy: Person,
    decidedAt: DateTime.nullable(),
    decisionNote: z.string().nullable(),
    createdAt: DateTime,
  }),
);
export const LeaveListQuery = z.object({
  status: RequestStatus.optional(),
  employeeId: Uuid.optional(),
  departmentId: Uuid.optional(),
  ...Paging,
});

// ---- exit ----------------------------------------------------------------------------------------------------------
export const StartExit = registry.register(
  'HrStartExit',
  z
    .object({ type: ExitType, noticeDate: IsoDate, lastWorkingDay: IsoDate, reason: Reason })
    .refine((v) => v.lastWorkingDay >= v.noticeDate, {
      message: 'Last working day is before the notice date',
      path: ['lastWorkingDay'],
    }),
);
export const Clear = registry.register('HrClear', z.object({ cleared: z.boolean(), note: Note.optional() }));
export const ExitListQuery = z.object({ status: ExitStatus.optional(), ...Paging });

// ---- self-service and jobs -----------------------------------------------------------------------------------------
export const Me = registry.register(
  'HrMe',
  z.object({
    employee: EmployeeSummary.extend({ roles: z.array(z.string()) }),
    credentials: z.array(Credential),
    privileges: z.array(Privilege),
    balances: z.array(LeaveBalance),
    roster: z.array(
      z.object({
        date: IsoDate,
        shiftCode: z.string(),
        start: z.string().nullable(),
        end: z.string().nullable(),
      }),
    ),
    leaveRequests: z.array(LeaveRequest),
    regularisations: z.array(Regularisation),
  }),
);
export const MeAttendanceQuery = z
  .object({ from: IsoDate, to: IsoDate })
  .refine((v) => v.to >= v.from && Date.parse(v.to) - Date.parse(v.from) <= 30 * 86_400_000, {
    message: 'From .. to, at most 31 days',
    path: ['to'],
  });
export const DailyResult = registry.register(
  'HrDailyResult',
  z.object({
    privilegesSuspended: z.number().int(),
    remindersSent: z.number().int(),
    exitsCompleted: z.number().int(),
    reviewsOverdue: z.number().int(),
  }),
);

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
    tags: ['hr'],
    security: [{ bearerAuth: [] }],
    summary,
    request: opts.request ?? {},
    responses: { [status]: { description, ...json(schema) }, ...problemResponses(...opts.errors) },
  });
}
const id = { params: IdParams };
const keyP = { params: KeyParams };
const body = (schema: z.ZodType) => ({ body: json(schema) });
const R = [401, 403];
const W = [400, 401, 403, 404, 409, 422];
const binary = (types: string[]) => ({
  body: {
    content: Object.fromEntries(types.map((t) => [t, { schema: z.string().openapi({ format: 'binary' }) }])),
  },
});
export const UPLOAD_TYPES = ['application/pdf', 'image/jpeg', 'image/png'];

// employees
path('get', '/hr/employees', 'listHrEmployees', 'Staff list (hr.view)', {
  request: { query: EmployeeListQuery },
  ok: [200, 'Employees', page(EmployeeSummary)],
  errors: R,
});
path('post', '/hr/employees', 'createHrEmployee', 'New employee (OFFERED) with the joining checklist', {
  request: body(CreateEmployee),
  ok: [201, 'The employee', EmployeeDetail],
  errors: W,
});
path(
  'get',
  '/hr/employees/{id}',
  'getHrEmployee',
  'Employee record: checklist, documents, credentials, privileges',
  {
    request: id,
    ok: [200, 'The employee', EmployeeDetail],
    errors: [...R, 404],
  },
);
path('patch', '/hr/employees/{id}', 'updateHrEmployee', 'Change personal, statutory or bank details', {
  request: { ...id, ...body(UpdateEmployee) },
  ok: [200, 'The employee', EmployeeDetail],
  errors: W,
});
path(
  'post',
  '/hr/employees/{id}/onboarding/{key}',
  'setHrOnboardingItem',
  'Tick / untick a joining checklist line',
  {
    request: { ...keyP, ...body(OnboardingDone) },
    ok: [200, 'The employee', EmployeeDetail],
    errors: W,
  },
);
path(
  'post',
  '/hr/employees/{id}/join',
  'joinHrEmployee',
  'Joining: makes or links the sign-in (ONBOARDING_INCOMPLETE)',
  {
    request: { ...id, ...body(Join) },
    ok: [200, 'The employee and the temporary password', JoinResult],
    errors: W,
  },
);
path(
  'post',
  '/hr/employees/{id}/events',
  'addHrEmployeeEvent',
  'Confirm, transfer, promote or change sign-in roles',
  {
    request: { ...id, ...body(AddEvent) },
    ok: [200, 'The employee', EmployeeDetail],
    errors: W,
  },
);
path(
  'post',
  '/hr/employees/{id}/suspend',
  'suspendHrEmployee',
  'Suspend: sign-in disabled, privileges suspended',
  {
    request: { ...id, ...body(ReasonBody) },
    ok: [200, 'The employee', EmployeeDetail],
    errors: W,
  },
);
path(
  'post',
  '/hr/employees/{id}/reinstate',
  'reinstateHrEmployee',
  'End a suspension: sign-in enabled again',
  {
    request: { ...id, ...body(NoteBody) },
    ok: [200, 'The employee', EmployeeDetail],
    errors: W,
  },
);
registry.registerPath({
  method: 'post',
  path: '/hr/employees/{id}/documents',
  operationId: 'uploadHrDocument',
  tags: ['hr'],
  security: [{ bearerAuth: [] }],
  summary: 'Upload a staff document (the raw PDF / JPEG / PNG as the body)',
  request: { params: IdParams, query: DocumentQuery, ...binary(UPLOAD_TYPES) },
  responses: {
    201: { description: 'The employee', ...json(EmployeeDetail) },
    ...problemResponses(...W, 413, 415),
  },
});
// credentials
path(
  'post',
  '/hr/employees/{id}/credentials',
  'addHrCredential',
  'Record a registration / certificate (SUBMITTED)',
  {
    request: { ...id, ...body(AddCredential) },
    ok: [201, 'The employee', EmployeeDetail],
    errors: W,
  },
);
path(
  'post',
  '/hr/credentials/{id}/verify',
  'verifyHrCredential',
  'Verified against the portal / letter / original',
  {
    request: { ...id, ...body(VerifyCredential) },
    ok: [200, 'The employee', EmployeeDetail],
    errors: W,
  },
);
path(
  'post',
  '/hr/credentials/{id}/revoke',
  'revokeHrCredential',
  'Revoke (wrong / withdrawn) with a reason',
  {
    request: { ...id, ...body(ReasonBody) },
    ok: [200, 'The employee', EmployeeDetail],
    errors: W,
  },
);
registry.registerPath({
  method: 'post',
  path: '/hr/credentials/{id}/file',
  operationId: 'uploadHrCredentialFile',
  tags: ['hr'],
  security: [{ bearerAuth: [] }],
  summary: 'Attach the certificate copy (the raw PDF / JPEG / PNG as the body)',
  request: { params: IdParams, ...binary(UPLOAD_TYPES) },
  responses: {
    201: { description: 'The employee', ...json(EmployeeDetail) },
    ...problemResponses(...W, 413, 415),
  },
});
path(
  'get',
  '/hr/credentials/expiring',
  'listHrExpiringCredentials',
  'Expired and expiring credentials (hr.view)',
  {
    request: { query: ExpiringQuery },
    ok: [200, 'Credentials, soonest first', z.array(ExpiringRow)],
    errors: R,
  },
);
// privileges
path(
  'post',
  '/hr/employees/{id}/privileges',
  'requestHrPrivilege',
  'Ask the committee for a clinical privilege',
  {
    request: { ...id, ...body(RequestPrivilege) },
    ok: [201, 'The employee', EmployeeDetail],
    errors: W,
  },
);
path('get', '/hr/privileges', 'listHrPrivileges', 'Privileges by status (committee queue: REQUESTED)', {
  request: { query: PrivilegeListQuery },
  ok: [200, 'Privileges', page(PrivilegeRow)],
  errors: R,
});
path(
  'get',
  '/hr/privileges/check',
  'checkHrPrivilege',
  'May this person do this today? (any signed-in user)',
  {
    request: { query: PrivilegeCheckQuery },
    ok: [200, 'The answer', PrivilegeCheck],
    errors: [400, 401],
  },
);
path(
  'post',
  '/hr/privileges/{id}/decide',
  'decideHrPrivilege',
  'Grant (review date required) or reject (CREDENTIAL_EXPIRED)',
  {
    request: { ...id, ...body(DecidePrivilege) },
    ok: [200, 'The employee', EmployeeDetail],
    errors: W,
  },
);
path('post', '/hr/privileges/{id}/suspend', 'suspendHrPrivilege', 'Suspend a privilege with a reason', {
  request: { ...id, ...body(ReasonBody) },
  ok: [200, 'The employee', EmployeeDetail],
  errors: W,
});
path(
  'post',
  '/hr/privileges/{id}/reinstate',
  'reinstateHrPrivilege',
  'Reinstate (credentials must be current)',
  {
    request: { ...id, ...body(NoteBody) },
    ok: [200, 'The employee', EmployeeDetail],
    errors: W,
  },
);
path('post', '/hr/privileges/{id}/revoke', 'revokeHrPrivilege', 'Revoke a privilege for good', {
  request: { ...id, ...body(ReasonBody) },
  ok: [200, 'The employee', EmployeeDetail],
  errors: W,
});
// shifts and roster
path('get', '/hr/shifts', 'listHrShifts', 'Shift master', { ok: [200, 'Shifts', z.array(Shift)], errors: R });
path('post', '/hr/shifts', 'createHrShift', 'Add a shift', {
  request: body(CreateShift),
  ok: [201, 'The shift', Shift],
  errors: W,
});
path('patch', '/hr/shifts/{id}', 'updateHrShift', 'Change a shift', {
  request: { ...id, ...body(UpdateShift) },
  ok: [200, 'The shift', Shift],
  errors: W,
});
path('get', '/hr/roster/requirements', 'getHrRosterRequirements', 'Minimum staff per shift of a department', {
  request: { query: RequirementsQuery },
  ok: [200, 'Requirements', Requirements],
  errors: R,
});
path('put', '/hr/roster/requirements', 'setHrRosterRequirements', 'Replace the minimum staff per shift', {
  request: body(Requirements),
  ok: [200, 'Requirements', Requirements],
  errors: W,
});
path('get', '/hr/roster', 'getHrRoster', 'Roster grid of a department with rule violations', {
  request: { query: RosterQuery },
  ok: [200, 'The roster', Roster],
  errors: [...R, 400],
});
path('put', '/hr/roster', 'saveHrRoster', 'Save shifts as a draft (a published day needs a reason)', {
  request: body(SaveRoster),
  ok: [200, 'The roster of the saved dates', Roster],
  errors: W,
});
path(
  'post',
  '/hr/roster/publish',
  'publishHrRoster',
  'Publish; a broken rule needs an override reason (ROSTER_RULE)',
  {
    request: body(PublishRoster),
    ok: [200, 'The roster', Roster],
    errors: W,
  },
);
path('get', '/hr/roster/swaps', 'listHrSwaps', 'Shift swap requests', {
  request: { query: StatusQuery },
  ok: [200, 'Swaps', page(Swap)],
  errors: R,
});
path('post', '/hr/roster/swaps', 'requestHrSwap', 'Ask to swap two shifts (same category and grade)', {
  request: body(RequestSwap),
  ok: [201, 'The swap', Swap],
  errors: W,
});
path(
  'post',
  '/hr/roster/swaps/{id}/decide',
  'decideHrSwap',
  'Approve (shifts exchange, rules re-checked) or reject',
  {
    request: { ...id, ...body(Decide) },
    ok: [200, 'The swap', Swap],
    errors: W,
  },
);
// attendance
path('post', '/hr/attendance/punches', 'addHrPunches', 'Punches from a device / API (re-sending is safe)', {
  request: body(Punches),
  ok: [200, 'Counts', PunchResult],
  errors: W,
});
registry.registerPath({
  method: 'post',
  path: '/hr/attendance/import',
  operationId: 'importHrPunches',
  tags: ['hr'],
  security: [{ bearerAuth: [] }],
  summary: 'Biometric CSV export: "employee no., time" lines (time in IST); re-importing is safe',
  request: { body: { content: { 'text/csv': { schema: z.string() } } } },
  responses: { 200: { description: 'Counts', ...json(PunchResult) }, ...problemResponses(...W, 413, 415) },
});
path('get', '/hr/attendance', 'getHrAttendance', 'Day-by-day attendance from roster + punches + leave', {
  request: { query: AttendanceQuery },
  ok: [200, 'Attendance', Attendance],
  errors: [...R, 400],
});
path(
  'post',
  '/hr/employees/{id}/regularisations',
  'addHrRegularisation',
  'Missed punch request for someone (HR)',
  {
    request: { ...id, ...body(RequestRegularisation) },
    ok: [201, 'The request', Regularisation],
    errors: W,
  },
);
path('get', '/hr/regularisations', 'listHrRegularisations', 'Regularisation requests', {
  request: { query: StatusQuery },
  ok: [200, 'Requests', page(Regularisation)],
  errors: R,
});
path(
  'post',
  '/hr/regularisations/{id}/decide',
  'decideHrRegularisation',
  'Approve (adds the punches) or reject',
  {
    request: { ...id, ...body(Decide) },
    ok: [200, 'The request', Regularisation],
    errors: W,
  },
);
// leave
path('get', '/hr/leave-types', 'listHrLeaveTypes', 'Leave types', {
  ok: [200, 'Types', z.array(LeaveType)],
  errors: R,
});
path('post', '/hr/leave-types', 'createHrLeaveType', 'Add a leave type', {
  request: body(CreateLeaveType),
  ok: [201, 'The type', LeaveType],
  errors: W,
});
path('patch', '/hr/leave-types/{id}', 'updateHrLeaveType', 'Change a leave type', {
  request: { ...id, ...body(UpdateLeaveType) },
  ok: [200, 'The type', LeaveType],
  errors: W,
});
path('get', '/hr/employees/{id}/leave-balances', 'getHrLeaveBalances', 'Leave balances of a year', {
  request: { ...id, query: YearQuery },
  ok: [200, 'Balances', z.array(LeaveBalance)],
  errors: [...R, 404],
});
path(
  'post',
  '/hr/employees/{id}/leave-adjustments',
  'adjustHrLeave',
  'Credit / debit leave (comp-off, correction)',
  {
    request: { ...id, ...body(AdjustLeave) },
    ok: [200, 'Balances of that year', z.array(LeaveBalance)],
    errors: W,
  },
);
path(
  'post',
  '/hr/leave/carry-forward',
  'carryForwardHrLeave',
  'Year end: next year opening = left over, capped',
  {
    request: body(CarryForward),
    ok: [200, 'Employees updated', z.object({ employees: z.number().int() })],
    errors: W,
  },
);
path('post', '/hr/employees/{id}/leave', 'applyHrLeaveFor', 'Apply leave for someone (HR)', {
  request: { ...id, ...body(ApplyLeave) },
  ok: [201, 'The request', LeaveRequest],
  errors: W,
});
path('get', '/hr/leave', 'listHrLeave', 'Leave requests (approver queue: PENDING)', {
  request: { query: LeaveListQuery },
  ok: [200, 'Requests', page(LeaveRequest)],
  errors: R,
});
path(
  'post',
  '/hr/leave/{id}/decide',
  'decideHrLeave',
  'Approve (balance re-checked) or reject; not your own',
  {
    request: { ...id, ...body(Decide) },
    ok: [200, 'The request', LeaveRequest],
    errors: W,
  },
);
path('post', '/hr/leave/{id}/cancel', 'cancelHrLeave', 'Cancel (the applicant before it starts, or HR)', {
  request: { ...id, ...body(ReasonBody) },
  ok: [200, 'The request', LeaveRequest],
  errors: W,
});
// exit
path('post', '/hr/employees/{id}/exit', 'startHrExit', 'Start an exit: NOTICE, clearance checklist', {
  request: { ...id, ...body(StartExit) },
  ok: [201, 'The employee', EmployeeDetail],
  errors: W,
});
path('get', '/hr/exits', 'listHrExits', 'Exits', {
  request: { query: ExitListQuery },
  ok: [200, 'Exits', page(ExitRow)],
  errors: R,
});
path('post', '/hr/exits/{id}/clearance/{key}', 'clearHrExitItem', 'Tick / untick a clearance line', {
  request: { ...keyP, ...body(Clear) },
  ok: [200, 'The employee', EmployeeDetail],
  errors: W,
});
path(
  'post',
  '/hr/exits/{id}/complete',
  'completeHrExit',
  'On / after the last day: EXITED, sign-in disabled',
  {
    request: id,
    ok: [200, 'The employee', EmployeeDetail],
    errors: W,
  },
);
path('post', '/hr/exits/{id}/withdraw', 'withdrawHrExit', 'Withdraw a resignation before the last day', {
  request: { ...id, ...body(ReasonBody) },
  ok: [200, 'The employee', EmployeeDetail],
  errors: W,
});
// self-service and jobs
path(
  'get',
  '/hr/me',
  'getHrMe',
  'My HR record: balances, next 14 days of roster, requests (any signed-in staff)',
  {
    ok: [200, 'Me', Me],
    errors: [401, 404],
  },
);
path('get', '/hr/me/attendance', 'getHrMyAttendance', 'My attendance', {
  request: { query: MeAttendanceQuery },
  ok: [200, 'Attendance', Attendance],
  errors: [400, 401, 404],
});
path('post', '/hr/me/leave', 'applyHrLeave', 'Apply for leave (LEAVE_BALANCE when short)', {
  request: body(ApplyLeave),
  ok: [201, 'The request', LeaveRequest],
  errors: [400, 401, 404, 409, 422],
});
path('post', '/hr/me/regularisations', 'requestHrRegularisation', 'Missed punch request', {
  request: body(RequestRegularisation),
  ok: [201, 'The request', Regularisation],
  errors: [400, 401, 404, 409, 422],
});
path('post', '/hr/jobs/daily', 'runHrDaily', 'Daily: suspend on lapsed credentials, reminders, due exits', {
  ok: [200, 'Counts', DailyResult],
  errors: R,
});
