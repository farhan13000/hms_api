import { pino } from 'pino';
import { env } from '../config/env.js';

// Structured JSON logs. Secrets are redacted; patient fields are added to `redact` as modules arrive.
export const logger = pino({
  level: env.LOG_LEVEL,
  redact: {
    paths: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]', '*.password'],
    censor: '[redacted]',
  },
});
