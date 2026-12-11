import { Router } from 'express';
import { type AuditRequest, auditMeta } from '../../lib/audit.js';
import { requireAuth, requirePermission } from '../../middleware/auth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate } from '../../middleware/validate.js';
import * as display from './display.js';
import * as schedule from './schedule.js';
import * as S from './schemas.js';
import * as opd from './service.js';

export const opdRouter = Router();

const meta = (req: AuditRequest) => ({ ...auditMeta(req), actorId: req.user!.id });
const can = (code: string) => [requireAuth(), requirePermission(code)];
const view = can('opd.view');
const register = can('opd.register');
const manageSchedule = can('opd.schedule.manage');
const manageDisplays = can('opd.display.manage');

// ---- schedules --------------------------------------------------------------------------------------------------
opdRouter.get('/opd/schedules', ...view, validate({ query: S.ScheduleListQuery }), async (req, res) => {
  res.json(await schedule.listSchedules(req.query));
});
opdRouter.post(
  '/opd/schedules',
  ...manageSchedule,
  validate({ body: S.CreateSchedule }),
  async (req, res) => {
    res.status(201).json(await schedule.createSchedule(req.body, meta(req)));
  },
);
opdRouter.patch(
  '/opd/schedules/:id',
  ...manageSchedule,
  validate({ params: S.IdParams, body: S.UpdateSchedule }),
  async (req, res) => {
    res.json(await schedule.updateSchedule(req.params.id, req.body, meta(req)));
  },
);
opdRouter.post(
  '/opd/schedules/:id/deactivate',
  ...manageSchedule,
  validate({ params: S.IdParams }),
  async (req, res) => {
    res.json(await schedule.deactivateSchedule(req.params.id, meta(req)));
  },
);
opdRouter.get(
  '/opd/schedule-exceptions',
  ...view,
  validate({ query: S.ExceptionListQuery }),
  async (req, res) => {
    res.json(await schedule.listExceptions(req.query));
  },
);
opdRouter.post(
  '/opd/schedule-exceptions',
  ...manageSchedule,
  validate({ body: S.CreateException }),
  async (req, res) => {
    res.status(201).json(await schedule.createException(req.body, meta(req)));
  },
);
opdRouter.post(
  '/opd/schedule-exceptions/:id/deactivate',
  ...manageSchedule,
  validate({ params: S.IdParams }),
  async (req, res) => {
    res.json(await schedule.deactivateException(req.params.id, meta(req)));
  },
);
opdRouter.get(
  '/opd/doctors/:doctorId/slots',
  ...view,
  validate({ params: S.DoctorParams, query: S.SlotsQuery }),
  async (req, res) => {
    res.json(await schedule.getSlots(req.params.doctorId, req.query.date));
  },
);

// ---- appointments -----------------------------------------------------------------------------------------------
opdRouter.get('/opd/appointments', ...view, validate({ query: S.AppointmentListQuery }), async (req, res) => {
  res.json(await opd.listAppointments(req.query));
});
opdRouter.post(
  '/opd/appointments',
  ...register,
  idempotency(),
  validate({ body: S.BookAppointment }),
  async (req, res) => {
    res.status(201).json(await opd.bookAppointment(req.body, meta(req)));
  },
);
opdRouter.get('/opd/appointments/:id', ...view, validate({ params: S.IdParams }), async (req, res) => {
  res.json(await opd.getAppointment(req.params.id));
});
opdRouter.patch(
  '/opd/appointments/:id',
  ...register,
  validate({ params: S.IdParams, body: S.RescheduleAppointment }),
  async (req, res) => {
    res.json(await opd.rescheduleAppointment(req.params.id, req.body, meta(req)));
  },
);
opdRouter.post(
  '/opd/appointments/:id/cancel',
  ...register,
  validate({ params: S.IdParams, body: S.CancelAppointment }),
  async (req, res) => {
    res.json(await opd.cancelAppointment(req.params.id, req.body, meta(req)));
  },
);
opdRouter.post(
  '/opd/appointments/:id/check-in',
  ...register,
  idempotency(),
  validate({ params: S.IdParams, body: S.CheckIn }),
  async (req, res) => {
    res.status(201).json(await opd.checkIn(req.params.id, req.body, meta(req)));
  },
);

// ---- visits and queue -------------------------------------------------------------------------------------------
// "/opd/visits/walk-in" is a POST and "/opd/visits/:id" a GET, so the static path is never taken for an id.
opdRouter.post(
  '/opd/visits/walk-in',
  ...register,
  idempotency(),
  validate({ body: S.WalkIn }),
  async (req, res) => {
    res.status(201).json(await opd.walkIn(req.body, meta(req)));
  },
);
opdRouter.get('/opd/visits', ...view, validate({ query: S.VisitListQuery }), async (req, res) => {
  res.json(await opd.listVisits(req.query));
});
opdRouter.get('/opd/my-doctor', requireAuth(), async (req, res) => {
  res.json(await opd.myDoctor(req.user!.id));
});
opdRouter.get('/opd/visits/:id', ...view, validate({ params: S.IdParams }), async (req, res) => {
  res.json(await opd.getVisit(req.params.id));
});
opdRouter.get(
  '/opd/queues/:doctorId',
  ...can('opd.queue.view'),
  validate({ params: S.DoctorParams, query: S.QueueQuery }),
  async (req, res) => {
    res.json(await opd.getQueue(req.params.doctorId, req.query.date));
  },
);
opdRouter.post(
  '/opd/queues/:doctorId/call-next',
  ...can('opd.queue.call'),
  validate({ params: S.DoctorParams }),
  async (req, res) => {
    res.json(await opd.callNext(req.params.doctorId, meta(req)));
  },
);
opdRouter.post(
  '/opd/visits/:id/start',
  ...can('opd.consult'),
  validate({ params: S.IdParams }),
  async (req, res) => {
    res.json(await opd.startConsult(req.params.id, meta(req)));
  },
);
opdRouter.post(
  '/opd/visits/:id/complete',
  ...can('opd.consult'),
  validate({ params: S.IdParams }),
  async (req, res) => {
    res.json(await opd.completeConsult(req.params.id, meta(req)));
  },
);
opdRouter.post(
  '/opd/visits/:id/no-show',
  ...can('opd.queue.call'),
  validate({ params: S.IdParams }),
  async (req, res) => {
    res.json(await opd.markNoShow(req.params.id, meta(req)));
  },
);
opdRouter.post('/opd/day-end', ...can('opd.token.manage'), validate({ body: S.DayEnd }), async (req, res) => {
  res.json(await opd.dayEnd(req.body, meta(req)));
});

// ---- display ----------------------------------------------------------------------------------------------------
opdRouter.get(
  '/opd/display',
  display.requireDisplayDevice(),
  validate({ query: S.DisplayQuery }),
  async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(await display.getDisplay(req.query.doctorIds));
  },
);
opdRouter.get('/opd/display-devices', ...manageDisplays, async (_req, res) => {
  res.json(await display.listDevices());
});
opdRouter.post(
  '/opd/display-devices',
  ...manageDisplays,
  validate({ body: S.CreateDisplayDevice }),
  async (req, res) => {
    res.status(201).json(await display.createDevice(req.body, meta(req)));
  },
);
opdRouter.post(
  '/opd/display-devices/:id/deactivate',
  ...manageDisplays,
  validate({ params: S.IdParams }),
  async (req, res) => {
    res.json(await display.deactivateDevice(req.params.id, meta(req)));
  },
);
