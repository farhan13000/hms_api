import { z } from 'zod';

// Every environment variable the API reads, checked once at startup.
// A missing or wrong variable stops the process with a message that names it.
const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  CORS_ORIGIN: z.string().min(1, 'set the web app origin, e.g. http://localhost:5173'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DB_BRANCH: z.enum(['dev', 'test', 'main']),
  DATABASE_URL: z.url('must be the Neon pooled connection string'),
  DIRECT_URL: z.url('must be the Neon direct connection string'),
  STORAGE_DIR: z.string().min(1).default('storage'),
  FILE_URL_SECRET: z.string().min(32, 'must be at least 32 random characters (signs file download links)'),
  JWT_SECRET: z.string().min(32, 'must be at least 32 random characters (signs access tokens)'),
  // Dev / test only: shorter access tokens to try the web app's refresh logic. Production always uses 15 min.
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(30).max(3600).optional(),
  LOGIN_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(10),
  // only the seed needs these
  ADMIN_USERNAME: z.string().min(3).optional(),
  ADMIN_PASSWORD: z.string().min(8).optional(),
});

export type Env = z.infer<typeof EnvSchema>;

export function parseEnv(source: NodeJS.ProcessEnv): Env {
  const result = EnvSchema.safeParse(source);
  if (!result.success) {
    const lines = result.error.issues.map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`);
    throw new Error(
      `Invalid environment variables:\n${lines.join('\n')}\nCopy .env.example to .env and fill in the missing values.`,
    );
  }
  return result.data;
}

export const env = parseEnv(process.env);

/** Origins allowed by CORS (CORS_ORIGIN may list several, comma-separated). */
export const corsOrigins = env.CORS_ORIGIN.split(',').map((o) => o.trim());
