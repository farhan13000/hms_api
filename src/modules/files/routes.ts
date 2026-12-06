import { Router } from 'express';
import { z } from 'zod';
import { forbidden, notFound } from '../../lib/errors.js';
import { assertKey, storage, verifySignature } from '../../lib/storage.js';
import { validate } from '../../middleware/validate.js';

export const filesRouter = Router();

const Query = z.object({ expires: z.coerce.number().int(), sig: z.string().min(1) });

/** Serves a stored file when the signed URL (lib/storage.ts signedUrl) is valid and not expired.
 *  Not in openapi.json on purpose: clients only follow URLs the API hands out. */
filesRouter.get('/files/*key', validate({ query: Query }), async (req, res) => {
  // Express 5 gives a named wildcard (*key) as an array of path segments.
  const segments = (req.params as unknown as { key: string[] }).key;
  const key = assertKey(segments.join('/'));
  const { expires, sig } = req.query;
  if (!verifySignature(key, expires, sig))
    throw forbidden('FILE_LINK_INVALID', 'This file link is invalid or has expired.');
  const file = await storage.get(key);
  if (!file) throw notFound('FILE_NOT_FOUND', 'File not found.');
  res.setHeader('Cache-Control', 'private, max-age=60');
  res.type(file.contentType).send(file.data);
});
