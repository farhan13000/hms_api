import express, { type Router } from 'express';
import { pinoHttp } from 'pino-http';
import { logger } from '../src/lib/logger.js';
import { errorHandler, notFoundHandler } from '../src/middleware/errorHandler.js';
import type { Problem } from '../src/lib/errors.js';
import { requestId } from '../src/middleware/requestId.js';

/** supertest bodies are untyped: read them through these instead of `any`. */
export const problemOf = (res: { body: unknown }) => res.body as Problem & { stack?: string };
export const bodyOf = <T>(res: { body: unknown }) => res.body as T;

/** A small app with the same middleware order as src/app.ts, for testing one router or middleware. */
export function makeApp(router: Router) {
  const app = express();
  app.use(requestId);
  app.use(pinoHttp({ logger, genReqId: (req) => (req as express.Request).requestId }));
  app.use(express.json({ limit: '1mb' }));
  app.use(router);
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
