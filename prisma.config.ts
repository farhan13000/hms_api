import { existsSync } from 'node:fs';
import { defineConfig, env } from 'prisma/config';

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
  datasource: {
    url: env('DIRECT_URL'),
  },
});
