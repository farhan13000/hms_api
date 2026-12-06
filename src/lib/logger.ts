import { type DestinationStream, type Logger, pino } from 'pino';
import { env } from '../config/env.js';

// Privacy: patient and secret fields never reach the logs. pino's redact paths have no "any depth" wildcard,
// so each key is listed at the top level and up to four levels deep (req.body.patient.mobile, err.data.x.y ...).
const SENSITIVE_KEYS = [
  'name',
  'firstName',
  'middleName',
  'lastName',
  'fullName',
  'patientName',
  'mobile',
  'phone',
  'alternateMobile',
  'aadhaar',
  'aadhaarNumber',
  'password',
  'newPassword',
  'currentPassword',
  'token',
  'accessToken',
  'refreshToken',
  'authorization',
  'cookie',
];

const DEPTHS = ['', '*.', '*.*.', '*.*.*.', '*.*.*.*.'];

export const REDACT_PATHS = [
  ...SENSITIVE_KEYS.flatMap((key) => DEPTHS.map((prefix) => `${prefix}${key}`)),
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'res.headers["set-cookie"]',
];

/** Creates a logger; tests pass their own destination to read what would be written. */
export function createLogger(destination?: DestinationStream): Logger {
  return pino(
    {
      level: env.LOG_LEVEL,
      redact: { paths: REDACT_PATHS, censor: '[redacted]' },
    },
    destination,
  );
}

export const logger = createLogger();
