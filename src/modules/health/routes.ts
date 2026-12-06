import { Router } from 'express';
import { prisma } from '../../lib/prisma.js';
import './schemas.js';

export const healthRouter = Router();

// Liveness + database check: runs SELECT 1 on Neon. 503 if the database cannot be reached.
healthRouter.get('/health', async (req, res) => {
  const time = new Date().toISOString();
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ status: 'ok', time, db: 'ok' });
  } catch (err) {
    req.log.error({ err }, 'health: database check failed');
    res.status(503).json({ status: 'error', time, db: 'down' });
  }
});
