// pnpm db:seed: roles, permissions and the first admin (A03). Masters and demo data arrive in A04.
// Safe to run more than once.
import { env } from '../src/config/env.js';
import { prisma } from '../src/lib/prisma.js';
import { seedAuth } from '../src/modules/auth/seed.js';

const { adminCreated } = await seedAuth(prisma, {
  username: env.ADMIN_USERNAME,
  password: env.ADMIN_PASSWORD,
});
console.log(
  adminCreated
    ? `seed: roles and permissions loaded; admin user "${env.ADMIN_USERNAME}" created (password from ADMIN_PASSWORD)`
    : 'seed: roles and permissions loaded; admin user already exists or ADMIN_USERNAME / ADMIN_PASSWORD not set',
);
await prisma.$disconnect();
