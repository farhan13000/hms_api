// HR core (A23): thin routes over service.ts / roster.ts / leave.ts. Paths and schemas: schemas.ts.
//
// Permissions: hr.view (read staff records, roster, attendance), hr.employee.manage (employees, onboarding, join,
// events, suspension, leave types / adjustments, leave on someone's behalf), hr.credential.manage (credentials, the
// daily job), hr.privilege.approve (committee + MS), hr.roster.manage (draft roster, shifts, requirements, swaps),
// hr.roster.approve (publish over broken rules), hr.attendance.manage (punches, regularisation), hr.leave.approve,
// hr.exit.manage. /hr/me/* needs only a sign-in linked to an employee.
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { type AuditRequest, auditMeta } from '../../lib/audit.js';
import { AppError, forbidden } from '../../lib/errors.js';
import { requireAuth, requirePermission } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { hasPermission } from '../auth/permissions.js';
import * as leave from './leave.js';
import * as roster from './roster.js';
import * as S from './schemas.js';
import * as hr from './service.js';

export const hrRouter = Router();

const meta = (req: AuditRequest) => ({ ...auditMeta(req), actorId: req.user!.id });
const can = (code: string) => [requireAuth(), requirePermission(code)];
/** Any one of the permissions (an HOD drafts the roster without reading every staff record). */
const canAny = (...codes: string[]) => [
  requireAuth(),
  async (req: Pick<Request, 'user'>, _res: Response, next: NextFunction) => {
    for (const code of codes) if (await hasPermission(req.user!.roles, code)) return next();
    next(forbidden('PERMISSION_DENIED', `You need one of: ${codes.join(', ')}.`));
  },
];
const has = (req: AuditRequest, code: string) => hasPermission(req.user!.roles, code);
const r = hrRouter;
const id = { params: S.IdParams };
const keyed = { params: S.KeyParams };
const upload = express.raw({ type: S.UPLOAD_TYPES, limit: hr.UPLOAD_MAX_BYTES });
const fileOf = (req: { headers: { 'content-type'?: string }; body: unknown }) => ({
  contentType: (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase(),
  data: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
});

// ---- self-service (fixed paths first) ----
r.get('/hr/me', requireAuth(), async (req, res) => {
  res.json(await hr.getMe(req.user!.id));
});
r.get('/hr/me/attendance', requireAuth(), validate({ query: S.MeAttendanceQuery }), async (req, res) => {
  res.json(await hr.myAttendance(req.user!.id, req.query.from, req.query.to));
});
r.post('/hr/me/leave', requireAuth(), validate({ body: S.ApplyLeave }), async (req, res) => {
  const employeeId = await hr.myEmployeeId(req.user!.id);
  res
    .status(201)
    .json(await leave.applyLeave(employeeId, req.body, { id: req.user!.id, self: true }, meta(req)));
});
r.post(
  '/hr/me/regularisations',
  requireAuth(),
  validate({ body: S.RequestRegularisation }),
  async (req, res) => {
    const employeeId = await hr.myEmployeeId(req.user!.id);
    res.status(201).json(await roster.requestRegularisation(employeeId, req.body, meta(req)));
  },
);
r.post('/hr/jobs/daily', ...can('hr.credential.manage'), async (req, res) => {
  res.json(await hr.runDaily(meta(req)));
});

// ---- employees ----
r.get('/hr/employees', ...can('hr.view'), validate({ query: S.EmployeeListQuery }), async (req, res) => {
  res.json(await hr.listEmployees(req.query));
});
r.post(
  '/hr/employees',
  ...can('hr.employee.manage'),
  validate({ body: S.CreateEmployee }),
  async (req, res) => {
    res.status(201).json(await hr.createEmployee(req.body, meta(req)));
  },
);
r.get('/hr/employees/:id', ...can('hr.view'), validate(id), async (req, res) => {
  res.json(await hr.getEmployee(req.params.id));
});
r.patch(
  '/hr/employees/:id',
  ...can('hr.employee.manage'),
  validate({ ...id, body: S.UpdateEmployee }),
  async (req, res) => {
    res.json(await hr.updateEmployee(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/hr/employees/:id/onboarding/:key',
  ...can('hr.employee.manage'),
  validate({ ...keyed, body: S.OnboardingDone }),
  async (req, res) => {
    res.json(await hr.setOnboardingItem(req.params.id, req.params.key, req.body, meta(req)));
  },
);
r.post(
  '/hr/employees/:id/join',
  ...can('hr.employee.manage'),
  validate({ ...id, body: S.Join }),
  async (req, res) => {
    res.json(await hr.joinEmployee(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/hr/employees/:id/events',
  ...can('hr.employee.manage'),
  validate({ ...id, body: S.AddEvent }),
  async (req, res) => {
    res.json(await hr.addEvent(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/hr/employees/:id/suspend',
  ...can('hr.employee.manage'),
  validate({ ...id, body: S.ReasonBody }),
  async (req, res) => {
    res.json(await hr.suspendEmployee(req.params.id, req.body.reason, meta(req)));
  },
);
r.post(
  '/hr/employees/:id/reinstate',
  ...can('hr.employee.manage'),
  validate({ ...id, body: S.NoteBody }),
  async (req, res) => {
    res.json(await hr.reinstateEmployee(req.params.id, req.body.note, meta(req)));
  },
);
// the file is the raw request body (no multipart library); other content types leave req.body unparsed → 415
r.post(
  '/hr/employees/:id/documents',
  ...can('hr.employee.manage'),
  upload,
  validate({ ...id, query: S.DocumentQuery }),
  async (req, res) => {
    res.status(201).json(await hr.uploadDocument(req.params.id, req.query, fileOf(req), meta(req)));
  },
);

// ---- credentials ----
r.get(
  '/hr/credentials/expiring',
  ...can('hr.view'),
  validate({ query: S.ExpiringQuery }),
  async (req, res) => {
    res.json(await hr.expiringCredentials(req.query.days));
  },
);
r.post(
  '/hr/employees/:id/credentials',
  ...can('hr.credential.manage'),
  validate({ ...id, body: S.AddCredential }),
  async (req, res) => {
    res.status(201).json(await hr.addCredential(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/hr/credentials/:id/verify',
  ...can('hr.credential.manage'),
  validate({ ...id, body: S.VerifyCredential }),
  async (req, res) => {
    res.json(await hr.verifyCredential(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/hr/credentials/:id/revoke',
  ...can('hr.credential.manage'),
  validate({ ...id, body: S.ReasonBody }),
  async (req, res) => {
    res.json(await hr.revokeCredential(req.params.id, req.body.reason, meta(req)));
  },
);
r.post('/hr/credentials/:id/file', ...can('hr.credential.manage'), upload, validate(id), async (req, res) => {
  res.status(201).json(await hr.uploadCredentialFile(req.params.id, fileOf(req), meta(req)));
});

// ---- privileges ----
r.get('/hr/privileges/check', requireAuth(), validate({ query: S.PrivilegeCheckQuery }), async (req, res) => {
  res.json(await hr.checkPrivilege(req.query));
});
r.get(
  '/hr/privileges',
  ...canAny('hr.view', 'hr.privilege.approve'),
  validate({ query: S.PrivilegeListQuery }),
  async (req, res) => {
    res.json(await hr.listPrivileges(req.query));
  },
);
r.post(
  '/hr/employees/:id/privileges',
  ...can('hr.employee.manage'),
  validate({ ...id, body: S.RequestPrivilege }),
  async (req, res) => {
    res.status(201).json(await hr.requestPrivilege(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/hr/privileges/:id/decide',
  ...can('hr.privilege.approve'),
  validate({ ...id, body: S.DecidePrivilege }),
  async (req, res) => {
    res.json(await hr.decidePrivilege(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/hr/privileges/:id/suspend',
  ...can('hr.privilege.approve'),
  validate({ ...id, body: S.ReasonBody }),
  async (req, res) => {
    res.json(await hr.suspendPrivilege(req.params.id, req.body.reason, meta(req)));
  },
);
r.post(
  '/hr/privileges/:id/reinstate',
  ...can('hr.privilege.approve'),
  validate({ ...id, body: S.NoteBody }),
  async (req, res) => {
    res.json(await hr.reinstatePrivilege(req.params.id, req.body.note, meta(req)));
  },
);
r.post(
  '/hr/privileges/:id/revoke',
  ...can('hr.privilege.approve'),
  validate({ ...id, body: S.ReasonBody }),
  async (req, res) => {
    res.json(await hr.revokePrivilege(req.params.id, req.body.reason, meta(req)));
  },
);

// ---- shifts and roster ----
const rosterRead = canAny('hr.view', 'hr.roster.manage');
r.get('/hr/shifts', requireAuth(), async (_req, res) => {
  res.json(await roster.listShifts());
});
r.post('/hr/shifts', ...can('hr.roster.manage'), validate({ body: S.CreateShift }), async (req, res) => {
  res.status(201).json(await roster.createShift(req.body, meta(req)));
});
r.patch(
  '/hr/shifts/:id',
  ...can('hr.roster.manage'),
  validate({ ...id, body: S.UpdateShift }),
  async (req, res) => {
    res.json(await roster.updateShift(req.params.id, req.body, meta(req)));
  },
);
r.get(
  '/hr/roster/requirements',
  ...rosterRead,
  validate({ query: S.RequirementsQuery }),
  async (req, res) => {
    res.json(await roster.getRequirements(req.query.departmentId));
  },
);
r.put(
  '/hr/roster/requirements',
  ...can('hr.roster.manage'),
  validate({ body: S.Requirements }),
  async (req, res) => {
    res.json(await roster.setRequirements(req.body, meta(req)));
  },
);
r.get('/hr/roster/swaps', ...rosterRead, validate({ query: S.StatusQuery }), async (req, res) => {
  res.json(await roster.listSwaps(req.query));
});
r.post('/hr/roster/swaps', requireAuth(), validate({ body: S.RequestSwap }), async (req, res) => {
  const canManage = await has(req, 'hr.roster.manage');
  res.status(201).json(await roster.requestSwap(req.body, { id: req.user!.id, canManage }, meta(req)));
});
r.post(
  '/hr/roster/swaps/:id/decide',
  ...can('hr.roster.manage'),
  validate({ ...id, body: S.Decide }),
  async (req, res) => {
    res.json(await roster.decideSwap(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/hr/roster/publish',
  ...can('hr.roster.manage'),
  validate({ body: S.PublishRoster }),
  async (req, res) => {
    const canOverride = await has(req, 'hr.roster.approve');
    res.json(await roster.publishRoster(req.body, { canOverride }, meta(req)));
  },
);
r.get('/hr/roster', ...rosterRead, validate({ query: S.RosterQuery }), async (req, res) => {
  res.json(await roster.getRoster(req.query));
});
r.put('/hr/roster', ...can('hr.roster.manage'), validate({ body: S.SaveRoster }), async (req, res) => {
  res.json(await roster.saveRoster(req.body, meta(req)));
});

// ---- attendance ----
r.post(
  '/hr/attendance/punches',
  ...can('hr.attendance.manage'),
  validate({ body: S.Punches }),
  async (req, res) => {
    res.json(await roster.addPunches(req.body.punches, 'DEVICE', meta(req)));
  },
);
r.post(
  '/hr/attendance/import',
  ...can('hr.attendance.manage'),
  express.text({ type: ['text/csv', 'text/plain'], limit: '5mb' }),
  async (req, res) => {
    if (typeof req.body !== 'string') {
      throw new AppError(415, 'FILE_TYPE_NOT_ALLOWED', 'Send the CSV as text/csv.');
    }
    res.json(await roster.importPunchCsv(req.body, meta(req)));
  },
);
r.get(
  '/hr/attendance',
  ...canAny('hr.view', 'hr.attendance.manage'),
  validate({ query: S.AttendanceQuery }),
  async (req, res) => {
    res.json(await roster.getAttendance(req.query));
  },
);
r.get(
  '/hr/regularisations',
  ...can('hr.attendance.manage'),
  validate({ query: S.StatusQuery }),
  async (req, res) => {
    res.json(await roster.listRegularisations(req.query));
  },
);
r.post(
  '/hr/employees/:id/regularisations',
  ...can('hr.attendance.manage'),
  validate({ ...id, body: S.RequestRegularisation }),
  async (req, res) => {
    res.status(201).json(await roster.requestRegularisation(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/hr/regularisations/:id/decide',
  ...can('hr.attendance.manage'),
  validate({ ...id, body: S.Decide }),
  async (req, res) => {
    res.json(await roster.decideRegularisation(req.params.id, req.body, meta(req)));
  },
);

// ---- leave ----
r.get('/hr/leave-types', requireAuth(), async (_req, res) => {
  res.json(await leave.listLeaveTypes());
});
r.post(
  '/hr/leave-types',
  ...can('hr.employee.manage'),
  validate({ body: S.CreateLeaveType }),
  async (req, res) => {
    res.status(201).json(await leave.createLeaveType(req.body, meta(req)));
  },
);
r.patch(
  '/hr/leave-types/:id',
  ...can('hr.employee.manage'),
  validate({ ...id, body: S.UpdateLeaveType }),
  async (req, res) => {
    res.json(await leave.updateLeaveType(req.params.id, req.body, meta(req)));
  },
);
r.get(
  '/hr/employees/:id/leave-balances',
  ...canAny('hr.view', 'hr.leave.approve'),
  validate({ ...id, query: S.YearQuery }),
  async (req, res) => {
    res.json(await leave.leaveBalances(req.params.id, req.query.year));
  },
);
r.post(
  '/hr/employees/:id/leave-adjustments',
  ...can('hr.employee.manage'),
  validate({ ...id, body: S.AdjustLeave }),
  async (req, res) => {
    res.json(await leave.adjustLeave(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/hr/leave/carry-forward',
  ...can('hr.employee.manage'),
  validate({ body: S.CarryForward }),
  async (req, res) => {
    res.json(await leave.carryForwardLeave(req.body.year, meta(req)));
  },
);
r.post(
  '/hr/employees/:id/leave',
  ...can('hr.employee.manage'),
  validate({ ...id, body: S.ApplyLeave }),
  async (req, res) => {
    res
      .status(201)
      .json(await leave.applyLeave(req.params.id, req.body, { id: req.user!.id, self: false }, meta(req)));
  },
);
r.get(
  '/hr/leave',
  ...canAny('hr.leave.approve', 'hr.view'),
  validate({ query: S.LeaveListQuery }),
  async (req, res) => {
    res.json(await leave.listLeave(req.query));
  },
);
r.post(
  '/hr/leave/:id/decide',
  ...can('hr.leave.approve'),
  validate({ ...id, body: S.Decide }),
  async (req, res) => {
    res.json(await leave.decideLeave(req.params.id, req.body, meta(req)));
  },
);
r.post('/hr/leave/:id/cancel', requireAuth(), validate({ ...id, body: S.ReasonBody }), async (req, res) => {
  const canManage = await has(req, 'hr.employee.manage');
  res.json(
    await leave.cancelLeave(req.params.id, req.body.reason, { id: req.user!.id, canManage }, meta(req)),
  );
});

// ---- exit ----
r.get('/hr/exits', ...can('hr.view'), validate({ query: S.ExitListQuery }), async (req, res) => {
  res.json(await hr.listExits(req.query));
});
r.post(
  '/hr/employees/:id/exit',
  ...can('hr.exit.manage'),
  validate({ ...id, body: S.StartExit }),
  async (req, res) => {
    res.status(201).json(await hr.startExit(req.params.id, req.body, meta(req)));
  },
);
r.post(
  '/hr/exits/:id/clearance/:key',
  ...can('hr.exit.manage'),
  validate({ ...keyed, body: S.Clear }),
  async (req, res) => {
    res.json(await hr.clearExitItem(req.params.id, req.params.key, req.body, meta(req)));
  },
);
r.post('/hr/exits/:id/complete', ...can('hr.exit.manage'), validate(id), async (req, res) => {
  res.json(await hr.completeExit(req.params.id, meta(req)));
});
r.post(
  '/hr/exits/:id/withdraw',
  ...can('hr.exit.manage'),
  validate({ ...id, body: S.ReasonBody }),
  async (req, res) => {
    res.json(await hr.withdrawExit(req.params.id, req.body.reason, meta(req)));
  },
);
