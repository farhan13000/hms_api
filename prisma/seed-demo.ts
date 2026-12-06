// pnpm db:seed:demo: demo masters for the DEV branch (departments, doctors, rate list, payer types, a hospital
// profile). Never for production. Safe to run more than once: rows are matched by code and updated.
// Run `pnpm db:seed` first (roles, admin, number series).
import { env } from '../src/config/env.js';
import { prisma } from '../src/lib/prisma.js';
import { DEPARTMENTS, DOCTORS, HOSPITAL, PAYER_TYPES, SERVICE_CATEGORIES, SERVICES } from './demo-data.js';

if (env.DB_BRANCH !== 'dev' || env.NODE_ENV === 'production') {
  console.error(`seed-demo: refusing to load demo data into DB_BRANCH=${env.DB_BRANCH} (dev only).`);
  process.exit(1);
}

const rupees = (r: number) => BigInt(Math.round(r * 100));

for (const [code, name] of PAYER_TYPES) {
  await prisma.mastersPayerType.upsert({ where: { code }, create: { code, name }, update: { name } });
}

const departmentId = new Map<string, string>();
for (const [code, name, type] of DEPARTMENTS) {
  const d = await prisma.mastersDepartment.upsert({
    where: { code },
    create: { code, name, type },
    update: { name, type },
  });
  departmentId.set(code, d.id);
}
const dep = (code: string) => {
  const id = departmentId.get(code);
  if (!id) throw new Error(`demo data: unknown department ${code}`);
  return id;
};

for (const [code, name, qualification, deptCode, fee, followUp, days] of DOCTORS) {
  const data = {
    name,
    qualification,
    departmentId: dep(deptCode),
    consultationFee: rupees(fee),
    followUpFee: rupees(followUp),
    followUpDays: days,
    registrationNo: `BMC-${code.slice(3)}${String(code.charCodeAt(4) * 37).padStart(3, '0')}`,
    registrationCouncil: 'Bihar Council of Medical Registration',
  };
  await prisma.mastersDoctor.upsert({ where: { code }, create: { code, ...data }, update: data });
}

const categoryId = new Map<string, string>();
for (const [code, name] of SERVICE_CATEGORIES) {
  const c = await prisma.mastersServiceCategory.upsert({
    where: { code },
    create: { code, name },
    update: { name },
  });
  categoryId.set(code, c.id);
}

for (const [code, name, catCode, deptCode, rate, gst = 0] of SERVICES) {
  const cat = categoryId.get(catCode);
  if (!cat) throw new Error(`demo data: unknown category ${catCode}`);
  const data = {
    name,
    categoryId: cat,
    departmentId: deptCode ? dep(deptCode) : null,
    rate: rupees(rate),
    gstRateBp: gst * 100,
  };
  await prisma.mastersService.upsert({ where: { code }, create: { code, ...data }, update: data });
}

// The profile is only created, never overwritten (the hospital may have entered its real details).
const profile = await prisma.mastersHospitalProfile.findUnique({ where: { id: 1 } });
if (!profile) await prisma.mastersHospitalProfile.create({ data: { id: 1, ...HOSPITAL } });

console.log(
  `seed-demo: ${DEPARTMENTS.length} departments, ${DOCTORS.length} doctors, ${SERVICE_CATEGORIES.length} categories, ` +
    `${SERVICES.length} services, ${PAYER_TYPES.length} payer types${profile ? '' : ', hospital profile'}`,
);
await prisma.$disconnect();
