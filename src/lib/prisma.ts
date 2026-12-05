import { PrismaNeon } from '@prisma/adapter-neon';
import { env } from '../config/env.js';
import { PrismaClient } from '../generated/prisma/client.js';

// One PrismaClient per process. It talks to Neon through the Neon driver adapter on the POOLED url,
// which is what a serverless host (Vercel, from D01) needs. Migrations use DIRECT_URL via prisma.config.ts.
const adapter = new PrismaNeon({ connectionString: env.DATABASE_URL });

export const prisma = new PrismaClient({ adapter });
