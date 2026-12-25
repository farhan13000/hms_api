import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { Router } from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import swaggerUi from 'swagger-ui-express';
import { corsOrigins, env } from './config/env.js';
import { logger } from './lib/logger.js';
import { buildOpenApiDocument } from './lib/openapi.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { requestId } from './middleware/requestId.js';
import { authRouter } from './modules/auth/routes.js';
import { insuranceRouter } from './modules/billing/insurance-routes.js';
import { erRouter } from './modules/er/routes.js';
import { icuRouter } from './modules/icu/routes.js';
import { materialsRouter } from './modules/materials/routes.js';
import { assetsRouter } from './modules/assets/routes.js';
import { hrRouter } from './modules/hr/routes.js';
import { labRouter } from './modules/lab/routes.js';
import { billingInpatientRouter } from './modules/billing/ip-routes.js';
import { billingRouter } from './modules/billing/routes.js';
import { emrInpatientRouter } from './modules/emr/ip-routes.js';
import { emrRouter } from './modules/emr/routes.js';
import { filesRouter } from './modules/files/routes.js';
import { healthRouter } from './modules/health/routes.js';
import { ipdRouter } from './modules/ipd/routes.js';
import { mastersRouter } from './modules/masters/routes.js';
import { numberingRouter } from './modules/numbering/routes.js';
import { nursingRouter } from './modules/nursing/routes.js';
import { opdRouter } from './modules/opd/routes.js';
import { otRouter } from './modules/ot/routes.js';
import { patientRouter } from './modules/patient/routes.js';
import { pharmacyInpatientRouter } from './modules/pharmacy/ip-routes.js';
import { pharmacyRouter } from './modules/pharmacy/routes.js';
import { settingsRouter } from './modules/settings/routes.js';
import { stockRouter } from './modules/stock/routes.js';
import { usersRouter } from './modules/users/routes.js';

export const app = express();

app.disable('x-powered-by');
app.set('trust proxy', 'loopback'); // req.ip = the real client behind the Vite proxy (later: the host's proxy)
app.use(requestId);
app.use(pinoHttp({ logger, genReqId: (req) => (req as express.Request).requestId }));
app.use(helmet());
app.use(
  cors({ origin: corsOrigins, credentials: true, exposedHeaders: ['X-Request-Id', 'Idempotent-Replayed'] }),
);
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());

// ---- /api/v1 ----------------------------------------------------------------------------------
const api = Router();
api.use(healthRouter);
api.use(filesRouter);
api.use(authRouter);
api.use(usersRouter);
api.use(mastersRouter);
api.use(settingsRouter);
api.use(numberingRouter);
api.use(patientRouter);
api.use(opdRouter);
api.use(billingRouter);
api.use(billingInpatientRouter);
api.use(insuranceRouter);
api.use(stockRouter);
api.use(pharmacyRouter);
api.use(emrRouter);
api.use(ipdRouter);
api.use(emrInpatientRouter);
api.use(nursingRouter);
api.use(pharmacyInpatientRouter);
api.use(labRouter);
api.use(erRouter);
api.use(otRouter);
api.use(icuRouter);
api.use(materialsRouter);
api.use(assetsRouter);
api.use(hrRouter);

api.get('/openapi.json', (_req, res) => {
  res.json(buildOpenApiDocument());
});

// Swagger UI for trying the API by hand: development and tests only, never in production.
if (env.NODE_ENV !== 'production') {
  api.use(
    '/docs',
    swaggerUi.serve,
    swaggerUi.setup(undefined, { swaggerOptions: { url: '/api/v1/openapi.json' } }),
  );
}

app.use('/api/v1', api);

// ---- errors (always last) -----------------------------------------------------------------------
app.use(notFoundHandler);
app.use(errorHandler);
