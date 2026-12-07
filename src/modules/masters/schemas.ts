import { z } from 'zod';
import { problemResponses, registry } from '../../lib/openapi.js';
import { Code, IdParams, ListQuery, Name, OptionsQuery, Paise, pageOf } from './common.js';

const DateTime = z.string().openapi({ format: 'date-time' });
const Ref = z.object({ id: z.uuid(), code: z.string(), name: z.string() });
const optionalText = (max: number) => z.string().trim().max(max).optional();
const nullableText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .optional()
    .transform((v) => (v === '' ? null : v));

// ---- departments ------------------------------------------------------------------------------------------------
export const DepartmentType = z.enum(['CLINICAL', 'SERVICE', 'ADMIN']);
export const Department = registry.register(
  'Department',
  z.object({
    id: z.uuid(),
    code: z.string(),
    name: z.string(),
    type: DepartmentType,
    isActive: z.boolean(),
    updatedAt: DateTime,
  }),
);
export const CreateDepartment = registry.register(
  'CreateDepartmentRequest',
  z.object({ code: Code, name: Name, type: DepartmentType }),
);
export const UpdateDepartment = registry.register(
  'UpdateDepartmentRequest',
  CreateDepartment.partial().refine((v) => Object.keys(v).length > 0, 'Change at least one field'),
);
export const DepartmentListQuery = ListQuery.extend({ type: DepartmentType.optional() });
export const DepartmentOptionsQuery = OptionsQuery.extend({ type: DepartmentType.optional() });
const DepartmentOption = registry.register(
  'DepartmentOption',
  z.object({ id: z.uuid(), code: z.string(), name: z.string(), type: DepartmentType }),
);

// ---- service categories and payer types (code + name) -------------------------------------------------------------
const simple = (name: string) => ({
  item: registry.register(
    name,
    z.object({
      id: z.uuid(),
      code: z.string(),
      name: z.string(),
      isActive: z.boolean(),
      updatedAt: DateTime,
    }),
  ),
  create: registry.register(`Create${name}Request`, z.object({ code: Code, name: Name })),
  update: registry.register(
    `Update${name}Request`,
    z
      .object({ code: Code, name: Name })
      .partial()
      .refine((v) => Object.keys(v).length > 0, 'Change at least one field'),
  ),
  option: registry.register(`${name}Option`, z.object({ id: z.uuid(), code: z.string(), name: z.string() })),
});
export const ServiceCategory = simple('ServiceCategory');
export const PayerType = simple('PayerType');

// ---- doctors ------------------------------------------------------------------------------------------------------
export const Doctor = registry.register(
  'Doctor',
  z.object({
    id: z.uuid(),
    code: z.string(),
    userId: z.uuid().nullable(),
    name: z.string(),
    qualification: z.string(),
    registrationNo: z.string().nullable(),
    registrationCouncil: z.string().nullable(),
    department: Ref,
    consultationFee: Paise,
    followUpFee: Paise,
    followUpDays: z.number().int(),
    isActive: z.boolean(),
    updatedAt: DateTime,
  }),
);
const doctorFields = {
  code: Code,
  name: Name,
  qualification: optionalText(200),
  registrationNo: nullableText(60),
  registrationCouncil: nullableText(120),
  departmentId: z.uuid(),
  consultationFee: Paise,
  followUpFee: Paise,
  followUpDays: z.number().int().min(0).max(365),
  userId: z.uuid().nullable().optional(),
};
export const CreateDoctor = registry.register(
  'CreateDoctorRequest',
  z.object({ ...doctorFields, followUpDays: doctorFields.followUpDays.default(7) }),
);
export const UpdateDoctor = registry.register(
  'UpdateDoctorRequest',
  z
    .object(doctorFields)
    .partial()
    .refine((v) => Object.keys(v).length > 0, 'Change at least one field'),
);
export const DoctorListQuery = ListQuery.extend({ departmentId: z.uuid().optional() });
export const DoctorOptionsQuery = OptionsQuery.extend({ departmentId: z.uuid().optional() });
const DoctorOption = registry.register(
  'DoctorOption',
  z.object({
    id: z.uuid(),
    code: z.string(),
    name: z.string(),
    qualification: z.string(),
    department: Ref,
    consultationFee: Paise,
    followUpFee: Paise,
    followUpDays: z.number().int(),
  }),
);

// ---- services (rate list) ---------------------------------------------------------------------------------------
const GstRateBp = z
  .number()
  .int()
  .min(0)
  .max(10000)
  .openapi({ description: 'GST in basis points: 0 = exempt, 500 = 5 %, 1800 = 18 %', example: 0 });
const HsnSac = z
  .string()
  .trim()
  .regex(/^\d{4,8}$/, '4-8 digits')
  .nullable()
  .optional();
export const Service = registry.register(
  'Service',
  z.object({
    id: z.uuid(),
    code: z.string(),
    name: z.string(),
    category: Ref,
    department: Ref.nullable(),
    rate: Paise,
    gstRateBp: z.number().int(),
    hsnSac: z.string().nullable(),
    isActive: z.boolean(),
    updatedAt: DateTime,
  }),
);
const serviceFields = {
  code: Code,
  name: Name,
  categoryId: z.uuid(),
  departmentId: z.uuid().nullable().optional(),
  rate: Paise,
  gstRateBp: GstRateBp,
  hsnSac: HsnSac,
};
export const CreateService = registry.register(
  'CreateServiceRequest',
  z.object({ ...serviceFields, gstRateBp: GstRateBp.default(0) }),
);
export const UpdateService = registry.register(
  'UpdateServiceRequest',
  z
    .object(serviceFields)
    .partial()
    .refine((v) => Object.keys(v).length > 0, 'Change at least one field'),
);
export const ServiceListQuery = ListQuery.extend({
  categoryId: z.uuid().optional(),
  departmentId: z.uuid().optional(),
});
export const ServiceOptionsQuery = OptionsQuery.extend({ categoryId: z.uuid().optional() });
const ServiceOption = registry.register(
  'ServiceOption',
  z.object({
    id: z.uuid(),
    code: z.string(),
    name: z.string(),
    categoryId: z.uuid(),
    rate: Paise,
    gstRateBp: z.number().int(),
  }),
);

// ---- hospital profile -------------------------------------------------------------------------------------------
const Gstin = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/, 'A 15-character GSTIN, e.g. 10AABCU9603R1ZM');
export const HospitalProfile = registry.register(
  'HospitalProfile',
  z.object({
    name: z.string(),
    address: z.string(),
    gstin: z.string().nullable(),
    phone: z.string().nullable(),
    email: z.string().nullable(),
    registrationNo: z.string().nullable(),
    logoFileKey: z.string().nullable(),
    updatedAt: DateTime,
  }),
);
export const UpdateHospitalProfile = registry.register(
  'UpdateHospitalProfileRequest',
  z.object({
    name: Name,
    address: z.string().trim().max(500).default(''),
    gstin: Gstin.nullable().optional(),
    phone: z
      .string()
      .trim()
      .regex(/^[0-9+\- ]{6,20}$/, 'Digits, spaces, + or -')
      .nullable()
      .optional(),
    email: z.email().nullable().optional(),
    registrationNo: nullableText(60),
  }),
);
const PublicHospital = registry.register('PublicHospital', z.object({ name: z.string().nullable() }));

// ---- OpenAPI paths ------------------------------------------------------------------------------------------------
const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });
const body = (schema: z.ZodType) => ({ body: json(schema) });
const security = [{ bearerAuth: [] }];

/** Registers list / options / create / update / deactivate / activate for one master. */
function registerMaster(o: {
  path: string;
  tag: string;
  noun: string;
  item: z.ZodType;
  option: z.ZodType;
  create: z.ZodType;
  update: z.ZodType;
  listQuery: z.ZodObject;
  optionsQuery: z.ZodObject;
  id: string;
  /** Plural forms where adding "s" is wrong (category → categories). */
  plural?: { id: string; noun: string };
}) {
  const tags = [o.tag];
  const many = o.plural ?? { id: `${o.id}s`, noun: `${o.noun}s` };
  const writeErrors = problemResponses(401, 403, 404, 409, 422);
  registry.registerPath({
    method: 'get',
    path: o.path,
    operationId: `list${many.id}`,
    tags,
    security,
    summary: `List ${many.noun}, active and inactive (admin.masters.view)`,
    request: { query: o.listQuery },
    responses: { 200: { description: 'One page', ...json(pageOf(o.item)) }, ...problemResponses(401, 403) },
  });
  registry.registerPath({
    method: 'get',
    path: `${o.path}/options`,
    operationId: `list${o.id}Options`,
    tags,
    security,
    summary: `Active ${many.noun} for pickers (any signed-in user)`,
    request: { query: o.optionsQuery },
    responses: { 200: { description: 'Active items', ...json(z.array(o.option)) }, ...problemResponses(401) },
  });
  registry.registerPath({
    method: 'post',
    path: o.path,
    operationId: `create${o.id}`,
    tags,
    security,
    summary: `Create a ${o.noun} (admin.masters.manage)`,
    request: body(o.create),
    responses: { 201: { description: 'Created', ...json(o.item) }, ...writeErrors },
  });
  registry.registerPath({
    method: 'patch',
    path: `${o.path}/{id}`,
    operationId: `update${o.id}`,
    tags,
    security,
    summary: `Edit a ${o.noun} (admin.masters.manage)`,
    request: { params: IdParams, ...body(o.update) },
    responses: { 200: { description: 'Updated', ...json(o.item) }, ...writeErrors },
  });
  for (const action of ['deactivate', 'activate'] as const) {
    registry.registerPath({
      method: 'post',
      path: `${o.path}/{id}/${action}`,
      operationId: `${action}${o.id}`,
      tags,
      security,
      summary: `${action === 'deactivate' ? 'Deactivate (hide from pickers)' : 'Activate'} a ${o.noun} (admin.masters.manage)`,
      request: { params: IdParams },
      responses: { 200: { description: 'Done', ...json(o.item) }, ...problemResponses(401, 403, 404) },
    });
  }
}

registerMaster({
  path: '/masters/departments',
  tag: 'masters: departments',
  noun: 'department',
  id: 'Department',
  item: Department,
  option: DepartmentOption,
  create: CreateDepartment,
  update: UpdateDepartment,
  listQuery: DepartmentListQuery,
  optionsQuery: DepartmentOptionsQuery,
});
registerMaster({
  path: '/masters/doctors',
  tag: 'masters: doctors',
  noun: 'doctor',
  id: 'Doctor',
  item: Doctor,
  option: DoctorOption,
  create: CreateDoctor,
  update: UpdateDoctor,
  listQuery: DoctorListQuery,
  optionsQuery: DoctorOptionsQuery,
});
registerMaster({
  path: '/masters/service-categories',
  tag: 'masters: services',
  noun: 'service category',
  id: 'ServiceCategory',
  plural: { id: 'ServiceCategories', noun: 'service categories' },
  item: ServiceCategory.item,
  option: ServiceCategory.option,
  create: ServiceCategory.create,
  update: ServiceCategory.update,
  listQuery: ListQuery,
  optionsQuery: OptionsQuery,
});
registerMaster({
  path: '/masters/services',
  tag: 'masters: services',
  noun: 'service',
  id: 'Service',
  item: Service,
  option: ServiceOption,
  create: CreateService,
  update: UpdateService,
  listQuery: ServiceListQuery,
  optionsQuery: ServiceOptionsQuery,
});
registerMaster({
  path: '/masters/payer-types',
  tag: 'masters: payer types',
  noun: 'payer type',
  id: 'PayerType',
  item: PayerType.item,
  option: PayerType.option,
  create: PayerType.create,
  update: PayerType.update,
  listQuery: ListQuery,
  optionsQuery: OptionsQuery,
});

registry.registerPath({
  method: 'get',
  path: '/hospital',
  operationId: 'getHospitalProfile',
  tags: ['masters: hospital'],
  security,
  summary: 'The hospital profile (any signed-in user)',
  responses: { 200: { description: 'Profile', ...json(HospitalProfile) }, ...problemResponses(401, 404) },
});
registry.registerPath({
  method: 'put',
  path: '/hospital',
  operationId: 'updateHospitalProfile',
  tags: ['masters: hospital'],
  security,
  summary: 'Set the hospital profile (admin.settings.manage)',
  request: body(UpdateHospitalProfile),
  responses: { 200: { description: 'Saved', ...json(HospitalProfile) }, ...problemResponses(401, 403, 422) },
});
registry.registerPath({
  method: 'get',
  path: '/hospital/public',
  operationId: 'getPublicHospital',
  tags: ['masters: hospital'],
  summary: 'Hospital name for the login page (no sign-in needed)',
  responses: { 200: { description: 'Name, or null before the profile is set', ...json(PublicHospital) } },
});
