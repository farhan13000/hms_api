import { Router } from 'express';
import { type AuditRequest, auditMeta } from '../../lib/audit.js';
import { requireAuth, requirePermission } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { IdParams, ListQuery, OptionsQuery } from './common.js';
import * as S from './schemas.js';
import * as masters from './service.js';

export const mastersRouter = Router();

const meta = (req: AuditRequest) => ({ ...auditMeta(req), actorId: req.user!.id });
const view = [requireAuth(), requirePermission('admin.masters.view')];
const manage = [requireAuth(), requirePermission('admin.masters.manage')];
const signedIn = [requireAuth()];

// ---- departments --------------------------------------------------------------------------------------------------
mastersRouter.get(
  '/masters/departments',
  ...view,
  validate({ query: S.DepartmentListQuery }),
  async (req, res) => {
    res.json(await masters.listDepartments(req.query));
  },
);
mastersRouter.get(
  '/masters/departments/options',
  ...signedIn,
  validate({ query: S.DepartmentOptionsQuery }),
  async (req, res) => {
    res.json(await masters.departmentOptions(req.query));
  },
);
mastersRouter.post(
  '/masters/departments',
  ...manage,
  validate({ body: S.CreateDepartment }),
  async (req, res) => {
    res.status(201).json(await masters.createDepartment(req.body, meta(req)));
  },
);
mastersRouter.patch(
  '/masters/departments/:id',
  ...manage,
  validate({ params: IdParams, body: S.UpdateDepartment }),
  async (req, res) => {
    res.json(await masters.updateDepartment(req.params.id, req.body, meta(req)));
  },
);
mastersRouter.post(
  '/masters/departments/:id/deactivate',
  ...manage,
  validate({ params: IdParams }),
  async (req, res) => {
    res.json(await masters.setDepartmentActive(req.params.id, false, meta(req)));
  },
);
mastersRouter.post(
  '/masters/departments/:id/activate',
  ...manage,
  validate({ params: IdParams }),
  async (req, res) => {
    res.json(await masters.setDepartmentActive(req.params.id, true, meta(req)));
  },
);

// ---- doctors ------------------------------------------------------------------------------------------------------
mastersRouter.get('/masters/doctors', ...view, validate({ query: S.DoctorListQuery }), async (req, res) => {
  res.json(await masters.listDoctors(req.query));
});
mastersRouter.get(
  '/masters/doctors/options',
  ...signedIn,
  validate({ query: S.DoctorOptionsQuery }),
  async (req, res) => {
    res.json(await masters.doctorOptions(req.query));
  },
);
mastersRouter.post('/masters/doctors', ...manage, validate({ body: S.CreateDoctor }), async (req, res) => {
  res.status(201).json(await masters.createDoctor(req.body, meta(req)));
});
mastersRouter.patch(
  '/masters/doctors/:id',
  ...manage,
  validate({ params: IdParams, body: S.UpdateDoctor }),
  async (req, res) => {
    res.json(await masters.updateDoctor(req.params.id, req.body, meta(req)));
  },
);
mastersRouter.post(
  '/masters/doctors/:id/deactivate',
  ...manage,
  validate({ params: IdParams }),
  async (req, res) => {
    res.json(await masters.setDoctorActive(req.params.id, false, meta(req)));
  },
);
mastersRouter.post(
  '/masters/doctors/:id/activate',
  ...manage,
  validate({ params: IdParams }),
  async (req, res) => {
    res.json(await masters.setDoctorActive(req.params.id, true, meta(req)));
  },
);

// ---- services -----------------------------------------------------------------------------------------------------
mastersRouter.get('/masters/services', ...view, validate({ query: S.ServiceListQuery }), async (req, res) => {
  res.json(await masters.listServices(req.query));
});
mastersRouter.get(
  '/masters/services/options',
  ...signedIn,
  validate({ query: S.ServiceOptionsQuery }),
  async (req, res) => {
    res.json(await masters.serviceOptions(req.query));
  },
);
mastersRouter.post('/masters/services', ...manage, validate({ body: S.CreateService }), async (req, res) => {
  res.status(201).json(await masters.createService(req.body, meta(req)));
});
mastersRouter.patch(
  '/masters/services/:id',
  ...manage,
  validate({ params: IdParams, body: S.UpdateService }),
  async (req, res) => {
    res.json(await masters.updateService(req.params.id, req.body, meta(req)));
  },
);
mastersRouter.post(
  '/masters/services/:id/deactivate',
  ...manage,
  validate({ params: IdParams }),
  async (req, res) => {
    res.json(await masters.setServiceActive(req.params.id, false, meta(req)));
  },
);
mastersRouter.post(
  '/masters/services/:id/activate',
  ...manage,
  validate({ params: IdParams }),
  async (req, res) => {
    res.json(await masters.setServiceActive(req.params.id, true, meta(req)));
  },
);

// ---- service categories and payer types (same shape) ------------------------------------------------------------
const simpleRoutes = (
  path: string,
  m: typeof masters.serviceCategories,
  schemas: { create: typeof S.ServiceCategory.create; update: typeof S.ServiceCategory.update },
) => {
  mastersRouter.get(path, ...view, validate({ query: ListQuery }), async (req, res) => {
    res.json(await m.list(req.query));
  });
  mastersRouter.get(`${path}/options`, ...signedIn, validate({ query: OptionsQuery }), async (req, res) => {
    res.json(await m.options(req.query));
  });
  mastersRouter.post(path, ...manage, validate({ body: schemas.create }), async (req, res) => {
    res.status(201).json(await m.create(req.body, meta(req)));
  });
  mastersRouter.patch(
    `${path}/:id`,
    ...manage,
    validate({ params: IdParams, body: schemas.update }),
    async (req, res) => {
      res.json(await m.update(req.params.id, req.body, meta(req)));
    },
  );
  mastersRouter.post(
    `${path}/:id/deactivate`,
    ...manage,
    validate({ params: IdParams }),
    async (req, res) => {
      res.json(await m.setActive(req.params.id, false, meta(req)));
    },
  );
  mastersRouter.post(`${path}/:id/activate`, ...manage, validate({ params: IdParams }), async (req, res) => {
    res.json(await m.setActive(req.params.id, true, meta(req)));
  });
};
simpleRoutes('/masters/service-categories', masters.serviceCategories, S.ServiceCategory);
simpleRoutes('/masters/payer-types', masters.payerTypes, S.PayerType);

// ---- hospital profile -------------------------------------------------------------------------------------------
mastersRouter.get('/hospital/public', async (_req, res) => {
  res.json(await masters.getPublicHospital());
});
mastersRouter.get('/hospital', ...signedIn, async (_req, res) => {
  res.json(await masters.getHospitalProfile());
});
mastersRouter.put(
  '/hospital',
  requireAuth(),
  requirePermission('admin.settings.manage'),
  validate({ body: S.UpdateHospitalProfile }),
  async (req, res) => {
    res.json(await masters.updateHospitalProfile(req.body, meta(req)));
  },
);
