import { PrismaNeon } from '@prisma/adapter-neon';
import { env } from '../config/env.js';
import { type Prisma, PrismaClient } from '../generated/prisma/client.js';

// One PrismaClient per process. It talks to Neon through the Neon driver adapter on the POOLED url,
// which is what a serverless host (Vercel, from D01) needs. Migrations use DIRECT_URL via prisma.config.ts.
//
// In development `tsx watch` re-imports modules on every change; keeping the client on globalThis stops
// each reload from opening a new connection pool.
//
// Transactions may wait up to 10 s to start (Prisma's default is 2 s): a fresh Neon connection, or a compute
// waking up after idling, can take longer than that, and the counter user would see a failed save.
const createClient = () =>
  new PrismaClient({
    adapter: new PrismaNeon({ connectionString: env.DATABASE_URL }),
    transactionOptions: { maxWait: 10_000, timeout: 10_000 },
  });

const globalForPrisma = globalThis as unknown as { hmsPrisma?: PrismaClient };

export const prisma: PrismaClient = globalForPrisma.hmsPrisma ?? createClient();
if (env.NODE_ENV !== 'production') globalForPrisma.hmsPrisma = prisma;

/** The `tx` handed to prisma.$transaction(async (tx) => ...). Library functions that must run inside the
 *  caller's transaction (audit, numbering, settings writes) take this instead of the global client. */
export type Tx = Prisma.TransactionClient;
