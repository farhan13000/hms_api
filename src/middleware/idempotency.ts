import { createHash } from 'node:crypto';
import type { RequestHandler } from 'express';
import { Prisma } from '../generated/prisma/client.js';
import { badRequest, conflict } from '../lib/errors.js';
import { stableStringify, toJsonValue } from '../lib/json.js';
import { prisma } from '../lib/prisma.js';

export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
export const ANONYMOUS_USER = 'anonymous';
const KEY_FORMAT = /^[A-Za-z0-9._:-]{8,255}$/;

const hashRequest = (method: string, path: string, body: unknown) =>
  createHash('sha256')
    .update(`${method} ${path}\n${stableStringify(body ?? null)}`)
    .digest('hex');

const isUniqueViolation = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';

/**
 * Makes a POST safe to retry (double clicks, flaky counter networks). Routes opt in:
 *   router.post('/payments', idempotency(), validate(...), handler)
 *
 * The client sends an `Idempotency-Key` header (a uuid made when the form opens).
 * - first request: runs normally; the status and JSON body are stored for 24 h
 * - same key + same body again: the stored response is returned (header Idempotent-Replayed: true),
 *   the handler does NOT run again, so nothing is charged twice
 * - same key + different body: 409 IDEMPOTENCY_KEY_REUSED
 * - same key while the first request is still running: 409 IDEMPOTENCY_KEY_IN_PROGRESS
 * - only successful (2xx) responses are stored. A 4xx (a validation error, 409 DUPLICATE_SUSPECTED) or 5xx
 *   releases the key, so the counter can fix the form, or confirm a warning, and send again with the same key
 *   (the body then differs, which a stored error would refuse as IDEMPOTENCY_KEY_REUSED)
 * Keys are per user (A03); before auth exists every caller is "anonymous".
 */
export function idempotency(options: { required?: boolean } = { required: true }): RequestHandler {
  return async (req, res, next) => {
    const key = req.get('idempotency-key');
    if (!key) {
      if (options.required)
        return next(badRequest('IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header.'));
      return next();
    }
    if (!KEY_FORMAT.test(key)) {
      return next(
        badRequest('IDEMPOTENCY_KEY_INVALID', 'Idempotency-Key must be 8-255 letters, digits or ._:-'),
      );
    }

    const userId = req.user?.id ?? ANONYMOUS_USER;
    const path = req.originalUrl.split('?')[0] ?? req.originalUrl;
    const requestHash = hashRequest(req.method, path, req.body);

    // An entry older than 24 h no longer counts: remove it so the key can be used afresh.
    await prisma.idempotencyKey.deleteMany({
      where: { key, userId, createdAt: { lt: new Date(Date.now() - IDEMPOTENCY_TTL_MS) } },
    });

    let entryId: string;
    try {
      const created = await prisma.idempotencyKey.create({
        data: { key, userId, method: req.method, path, requestHash },
        select: { id: true },
      });
      entryId = created.id;
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      const existing = await prisma.idempotencyKey.findUnique({ where: { key_userId: { key, userId } } });
      if (!existing)
        return next(conflict('IDEMPOTENCY_KEY_IN_PROGRESS', 'This request is still being processed.'));
      if (existing.requestHash !== requestHash) {
        return next(
          conflict(
            'IDEMPOTENCY_KEY_REUSED',
            'This Idempotency-Key was already used for a different request.',
          ),
        );
      }
      if (existing.status === null) {
        return next(conflict('IDEMPOTENCY_KEY_IN_PROGRESS', 'This request is still being processed.'));
      }
      res.setHeader('Idempotent-Replayed', 'true');
      res.status(existing.status);
      return existing.responseBody === null ? res.end() : res.json(existing.responseBody);
    }

    // Remember the JSON body the handler sends, then store it once the response is finished.
    let captured: unknown;
    const originalJson = res.json.bind(res);
    res.json = (body: unknown) => {
      captured = body;
      return originalJson(body);
    };
    res.on('finish', () => {
      const done =
        res.statusCode < 200 || res.statusCode >= 300
          ? prisma.idempotencyKey.delete({ where: { id: entryId } })
          : prisma.idempotencyKey.update({
              where: { id: entryId },
              data: {
                status: res.statusCode,
                responseBody:
                  captured === undefined ? Prisma.JsonNull : (toJsonValue(captured) as Prisma.InputJsonValue),
              },
            });
      done.catch((err: unknown) => req.log?.error({ err }, 'idempotency: could not store the response'));
    });
    next();
  };
}

/** Deletes entries older than 24 h (run from a scheduled job; the middleware also ignores them). */
export async function purgeExpiredIdempotencyKeys(now: Date = new Date()): Promise<number> {
  const { count } = await prisma.idempotencyKey.deleteMany({
    where: { createdAt: { lt: new Date(now.getTime() - IDEMPOTENCY_TTL_MS) } },
  });
  return count;
}
