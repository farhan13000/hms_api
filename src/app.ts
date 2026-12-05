import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { corsOrigins } from './config/env.js';
import { logger } from './lib/logger.js';
import { prisma } from './lib/prisma.js';

export const app = express();

app.disable('x-powered-by');
app.use(helmet());
app.use(cors({ origin: corsOrigins, credentials: true }));
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());
app.use(pinoHttp({ logger }));

// Liveness + database check: runs SELECT 1 on Neon. 503 if the database cannot be reached.
app.get('/api/v1/health', async (req, res) => {
  const time = new Date().toISOString();
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ status: 'ok', time, db: 'ok' });
  } catch (err) {
    req.log.error({ err }, 'health: database check failed');
    res.status(503).json({ status: 'error', time, db: 'down' });
  }
});
