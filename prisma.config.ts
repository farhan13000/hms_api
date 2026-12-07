import { existsSync } from 'node:fs';
import { defineConfig } from 'prisma/config';

// The Prisma CLI (migrate, studio, seed) reads its connection from here, not from schema.prisma.
// It loads .env by default; the test setup sets ENV_FILE=.env.test. Variables already in the environment win.
const envFile = process.env.ENV_FILE ?? '.env';
if (existsSync(envFile)) process.loadEnvFile(envFile);

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
    seed: 'tsx prisma/seed.ts',
  },
  // DIRECT_URL (no -pooler): migrations need a direct connection, not the pooler.
  // Read without env(): env() throws when the variable is missing, and that broke `pnpm install` (its postinstall
  // runs prisma generate, which needs no database) on a fresh clone before .env exists. Commands that do need the
  // database (migrate, seed, studio) still stop with Prisma's own "no datasource URL" error.
  datasource: {
    url: process.env.DIRECT_URL,
  },
});
