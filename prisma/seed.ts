// pnpm db:seed: what every database needs (dev, test, production). Safe to run more than once.
// - roles, permissions and the first admin (A03)
// - a number series for every document type with the default prefix (A04)
// - the CASH payer type that bills default to (A07)
// - the main medical store (A08)
// - the CORPORATE payer type and the daily bed / nursing services of inpatient billing (A14)
// - the default HR shifts and leave types (A23)
// Demo masters (departments, doctors, rate list) are separate: pnpm db:seed:demo (dev only).
import { env } from '../src/config/env.js';
import { prisma } from '../src/lib/prisma.js';
import { seedAuth } from '../src/modules/auth/seed.js';
import { ensureSchemes } from '../src/modules/billing/insurance-seed.js';
import { ensureCashPayerType, ensureInpatientBillingMasters } from '../src/modules/masters/seed.js';
import { ensureDefaultSeries } from '../src/modules/numbering/service.js';
import { ensureHrDefaults } from '../src/modules/hr/seed.js';
import { ensureMainStore } from '../src/modules/stock/service.js';

const { adminCreated } = await seedAuth(prisma, {
  username: env.ADMIN_USERNAME,
  password: env.ADMIN_PASSWORD,
});
console.log(
  adminCreated
    ? `seed: roles and permissions loaded; admin user "${env.ADMIN_USERNAME}" created (password from ADMIN_PASSWORD)`
    : 'seed: roles and permissions loaded; admin user already exists or ADMIN_USERNAME / ADMIN_PASSWORD not set',
);
const series = await prisma.$transaction((tx) => ensureDefaultSeries(tx));
console.log(`seed: number series ready (${series} created)`);
const cash = await prisma.$transaction((tx) => ensureCashPayerType(tx));
console.log(`seed: payer type CASH ${cash ? 'created' : 'already there'}`);
const store = await prisma.$transaction((tx) => ensureMainStore(tx));
console.log(`seed: main store ${store ? 'created' : 'already there'}`);
const ipMasters = await prisma.$transaction((tx) => ensureInpatientBillingMasters(tx));
console.log(
  `seed: inpatient billing masters ${ipMasters.length ? `created (${ipMasters.join(', ')})` : 'already there'}`,
);
const schemes = await prisma.$transaction((tx) => ensureSchemes(tx));
console.log(
  `seed: government schemes ${schemes.length ? `created (${schemes.join(', ')})` : 'already there'}`,
);
const hr = await prisma.$transaction((tx) => ensureHrDefaults(tx));
console.log(`seed: HR shifts and leave types ${hr.length ? `created (${hr.join(', ')})` : 'already there'}`);
await prisma.$disconnect();
