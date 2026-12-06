import { STATUS_CODES } from 'node:http';

/** One field-level problem, e.g. { path: "mobile", message: "Must be 10 digits" }. */
export type FieldError = { path: string; message: string };

/** RFC 7807 "problem details" body that every error response uses. `code` is the stable UPPER_SNAKE string
 *  the frontend relies on; `detail` is for humans and may change. */
export type Problem = {
  type: string;
  title: string;
  status: number;
  code: string;
  detail: string;
  errors?: FieldError[];
  requestId?: string;
};

/**
 * An expected error that a service throws on purpose, e.g.
 *   throw conflict('PAYMENT_EXCEEDS_DUE', 'Payment is more than the amount due');
 * middleware/errorHandler.ts turns it into an RFC 7807 response with this status and code.
 */
export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    public readonly detail: string,
    public readonly errors?: FieldError[],
    /** Extra RFC 7807 members for this code, e.g. { lockedUntil } on ACCOUNT_LOCKED; listed in ProblemSchema. */
    public readonly extensions?: Record<string, unknown>,
  ) {
    super(detail);
    this.name = 'AppError';
  }
}

export const badRequest = (code: string, detail: string, errors?: FieldError[]) =>
  new AppError(400, code, detail, errors);
export const unauthorized = (code: string, detail: string) => new AppError(401, code, detail);
export const forbidden = (code: string, detail: string) => new AppError(403, code, detail);
export const notFound = (code: string, detail: string) => new AppError(404, code, detail);
export const conflict = (code: string, detail: string) => new AppError(409, code, detail);
export const unprocessable = (code: string, detail: string, errors?: FieldError[]) =>
  new AppError(422, code, detail, errors);

/** Builds the problem body. `type` is a URN made from the code, e.g. urn:hms:problem:payment-exceeds-due. */
export function problem(status: number, code: string, detail: string, errors?: FieldError[]): Problem {
  return {
    type: `urn:hms:problem:${code.toLowerCase().replace(/_/g, '-')}`,
    title: STATUS_CODES[status] ?? 'Error',
    status,
    code,
    detail,
    ...(errors && errors.length ? { errors } : {}),
  };
}
