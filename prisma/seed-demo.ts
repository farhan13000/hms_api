// pnpm db:seed:demo: demo masters for the DEV branch (departments, doctors, rate list, payer types, a hospital
// profile). Never for production. Safe to run more than once: rows are matched by code and updated.
// Run `pnpm db:seed` first (roles, admin, number series).
import { env } from '../src/config/env.js';
import { prisma } from '../src/lib/prisma.js';
import {
  DEPARTMENTS,
  DOCTORS,
  HOSPITAL,
  LAB_ANALYZERS,
  LAB_PANELS,
  LAB_TESTS,
  PAYER_TYPES,
  SERVICE_CATEGORIES,
  SERVICES,
} from './demo-data.js';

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

// Laboratory (A16): tests (ranges only added when a test has none), panels and analyzers. DEMO VALUES ONLY.
const serviceId = async (code?: string) =>
  code
    ? ((await prisma.mastersService.findUnique({ where: { code }, select: { id: true } }))?.id ?? null)
    : null;
const labTestId = new Map<string, string>();
for (const [i, t] of LAB_TESTS.entries()) {
  const data = {
    name: t.name,
    department: t.department,
    sampleType: t.sampleType,
    container: t.container,
    unit: t.unit ?? null,
    decimals: t.decimals ?? 1,
    resultType: t.resultType ?? 'NUMERIC',
    options: t.options ?? [],
    formula: t.formula ?? null,
    amrLow: t.amr?.[0] ?? null,
    amrHigh: t.amr?.[1] ?? null,
    method: t.method ?? null,
    serviceId: await serviceId(t.service),
    sortOrder: i,
  };
  const row = await prisma.labTest.upsert({
    where: { code: t.code },
    create: { code: t.code, ...data },
    update: data,
  });
  labTestId.set(t.code, row.id);
  if (!(await prisma.labReferenceRange.count({ where: { testId: row.id } }))) {
    await prisma.labReferenceRange.createMany({
      data: t.ranges.map((r) => ({
        testId: row.id,
        sex: r.sex ?? 'ANY',
        ageFromDays: r.ageFromDays ?? null,
        ageToDays: r.ageToDays ?? null,
        low: r.low ?? null,
        high: r.high ?? null,
        criticalLow: r.criticalLow ?? null,
        criticalHigh: r.criticalHigh ?? null,
        text: r.text ?? null,
      })),
    });
  }
}
for (const p of LAB_PANELS) {
  const data = { name: p.name, serviceId: await serviceId(p.service) };
  const row = await prisma.labPanel.upsert({
    where: { code: p.code },
    create: { code: p.code, ...data },
    update: data,
  });
  await prisma.labPanelTest.deleteMany({ where: { panelId: row.id } });
  await prisma.labPanelTest.createMany({
    data: p.tests.map((c, i) => {
      const testId = labTestId.get(c);
      if (!testId) throw new Error(`demo data: unknown lab test ${c}`);
      return { panelId: row.id, testId, sortOrder: i };
    }),
  });
}
for (const a of LAB_ANALYZERS) {
  await prisma.labAnalyzer.upsert({
    where: { code: a.code },
    create: a,
    update: { name: a.name, department: a.department },
  });
}

// The profile is only created, never overwritten (the hospital may have entered its real details).
const profile = await prisma.mastersHospitalProfile.findUnique({ where: { id: 1 } });
if (!profile) await prisma.mastersHospitalProfile.create({ data: { id: 1, ...HOSPITAL } });

console.log(
  `seed-demo: ${DEPARTMENTS.length} departments, ${DOCTORS.length} doctors, ${SERVICE_CATEGORIES.length} categories, ` +
    `${SERVICES.length} services, ${PAYER_TYPES.length} payer types, ${LAB_TESTS.length} lab tests, ` +
    `${LAB_PANELS.length} lab panels${profile ? '' : ', hospital profile'}`,
);
await prisma.$disconnect();
