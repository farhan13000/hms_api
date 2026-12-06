import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { z } from 'zod';
import { type FieldError, unprocessable } from '../lib/errors.js';
import { zodFieldErrors } from './errorHandler.js';

type Schemas = { params?: z.ZodType; query?: z.ZodType; body?: z.ZodType };
type Out<S, K extends keyof Schemas> = S extends Record<K, z.ZodType> ? z.output<S[K]> : unknown;
type Params<S> = Out<S, 'params'> & Record<string, string>;

/** The request type a handler gets after validate(schemas): params, query and body are the parsed values. */
export type ValidatedRequest<S extends Schemas> = Request<
  Params<S>,
  unknown,
  Out<S, 'body'>,
  Out<S, 'query'>
>;

/**
 * Validates and parses params, query and body with Zod before the handler runs.
 * Invalid input → 422 VALIDATION_FAILED with errors[] such as { path: "body.mobile", message }.
 * The parsed values replace the raw ones, so defaults and coercions (z.coerce.number()) apply.
 *
 *   router.post('/patients', validate({ body: CreatePatientBody }), async (req, res) => {
 *     req.body // typed as the parsed CreatePatientBody
 *   });
 *
 * Handlers defined in another place can be typed with ValidatedRequest<typeof schemas>.
 */
export function validate<S extends Schemas>(
  schemas: S,
): RequestHandler<Params<S>, unknown, Out<S, 'body'>, Out<S, 'query'>> {
  const handler = (req: Request, _res: Response, next: NextFunction) => {
    const errors: FieldError[] = [];
    for (const part of ['params', 'query', 'body'] as const) {
      const schema = schemas[part];
      if (!schema) continue;
      const result = schema.safeParse(req[part]);
      if (!result.success) {
        for (const e of zodFieldErrors(result.error)) {
          errors.push({ path: e.path ? `${part}.${e.path}` : part, message: e.message });
        }
        continue;
      }
      // Express 5 makes req.query a getter, so it is replaced with an own property instead of assigned.
      Object.defineProperty(req, part, {
        value: result.data,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    if (errors.length)
      return next(unprocessable('VALIDATION_FAILED', 'Some fields are missing or invalid.', errors));
    next();
  };
  // The runtime handler works on any Request; the declared type tells Express what the next handlers receive.
  return handler as unknown as RequestHandler<Params<S>, unknown, Out<S, 'body'>, Out<S, 'query'>>;
}
