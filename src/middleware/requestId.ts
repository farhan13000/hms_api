import type { RequestHandler } from 'express';
import { newId } from '../lib/ids.js';

const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Every request gets an id: the caller's X-Request-Id if it is a safe string, otherwise a new UUIDv7.
 * It is sent back in the X-Request-Id response header, added to every log line (pino-http) and to error
 * bodies, so a user can quote it and we can find the request in the logs.
 */
export const requestId: RequestHandler = (req, res, next) => {
  const incoming = req.get('x-request-id');
  req.requestId = incoming && SAFE_ID.test(incoming) ? incoming : newId();
  res.setHeader('X-Request-Id', req.requestId);
  next();
};
