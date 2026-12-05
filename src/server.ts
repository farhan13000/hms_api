import { app } from './app.js';
import { env } from './config/env.js';
import { logger } from './lib/logger.js';
import { prisma } from './lib/prisma.js';

// Local dev and the future VPS. On Vercel (from D01) api/index.ts is used instead.
const server = app.listen(env.PORT, () => {
  logger.info(`hms-api listening on http://localhost:${env.PORT} (db branch: ${env.DB_BRANCH})`);
});

const shutdown = (signal: string) => {
  logger.info(`${signal} received, shutting down`);
  server.close(() => {
    void prisma.$disconnect().finally(() => process.exit(0));
  });
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
