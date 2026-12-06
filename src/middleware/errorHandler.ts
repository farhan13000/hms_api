import type { ErrorRequestHandler, RequestHandler, Response } from 'express';
import { ZodError } from 'zod';
import { env } from '../config/env.js';
import { AppError, type FieldError, problem, type Problem } from '../lib/errors.js';

function send(res: Response, body: Problem, requestId: string | undefined) {
  res
    .status(body.status)
    .type('application/problem+json')
    .json({ ...body, ...(requestId ? { requestId } : {}) });
}

/** Zod issues → [{ path: "items.0.qty", message }]. */
export const zodFieldErrors = (err: ZodError): FieldError[] =>
  err.issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message }));

/** Errors that body-parser (express.json) throws carry a `type` and a `status`. */
type BodyParserError = Error & { type?: string; status?: number };

/**
 * The last middleware: every error becomes an RFC 7807 response.
 * - AppError → its own status and code.
 * - ZodError → 422 VALIDATION_FAILED with errors[] (thrown by validate() or by a service).
 * - Bad JSON / too large body → 400 INVALID_JSON / 413 PAYLOAD_TOO_LARGE.
 * - Anything else → 500 INTERNAL, logged with the request id; the message and stack are shown only
 *   outside production.
 */
export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) return next(err);
  const requestId = req.requestId;

  if (err instanceof AppError) {
    // Extensions first, so they can never overwrite the standard members.
    return send(
      res,
      { ...err.extensions, ...problem(err.status, err.code, err.detail, err.errors) },
      requestId,
    );
  }
  if (err instanceof ZodError) {
    return send(
      res,
      problem(422, 'VALIDATION_FAILED', 'Some fields are missing or invalid.', zodFieldErrors(err)),
      requestId,
    );
  }
  const bp = err as BodyParserError;
  if (bp.type === 'entity.parse.failed') {
    return send(res, problem(400, 'INVALID_JSON', 'The request body is not valid JSON.'), requestId);
  }
  if (bp.type === 'entity.too.large') {
    return send(res, problem(413, 'PAYLOAD_TOO_LARGE', 'The request body is too large.'), requestId);
  }

  req.log?.error({ err, requestId }, 'unhandled error');
  const production = env.NODE_ENV === 'production';
  const body = problem(
    500,
    'INTERNAL',
    production
      ? 'Something went wrong. Please try again, and quote the request id if it keeps happening.'
      : err instanceof Error
        ? err.message
        : String(err),
  );
  if (production) return send(res, body, requestId);
  res
    .status(500)
    .type('application/problem+json')
    .json({ ...body, requestId, stack: err instanceof Error ? err.stack : undefined });
};

/** Unknown /api routes → 404 ROUTE_NOT_FOUND (placed after all routers). */
export const notFoundHandler: RequestHandler = (req, res) => {
  send(res, problem(404, 'ROUTE_NOT_FOUND', `No route for ${req.method} ${req.path}`), req.requestId);
};
