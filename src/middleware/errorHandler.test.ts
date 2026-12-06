import { Router } from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { makeApp, problemOf } from '../../test/make-app.js';
import { AppError, conflict } from '../lib/errors.js';

const router = Router();
router.get('/conflict', () => {
  throw conflict('PAYMENT_EXCEEDS_DUE', 'Payment is more than the amount due.');
});
router.get('/extended', () => {
  throw new AppError(423, 'ACCOUNT_LOCKED', 'Locked.', undefined, {
    lockedUntil: '2026-12-06T10:15:00.000Z',
    code: 'HIJACKED',
    status: 200,
  });
});
router.get('/zod', () => {
  z.object({ qty: z.number().min(1) }).parse({ qty: 0 });
});
router.get('/boom', async () => {
  await Promise.resolve();
  throw new Error('database exploded');
});
router.post('/echo', (req, res) => {
  res.json(req.body);
});
const app = makeApp(router);

describe('errorHandler: RFC 7807 responses', () => {
  it('turns an AppError into a problem with its status and stable code', async () => {
    const res = await request(app).get('/conflict').set('X-Request-Id', 'req-123');

    expect(res.status).toBe(409);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(res.body).toEqual({
      type: 'urn:hms:problem:payment-exceeds-due',
      title: 'Conflict',
      status: 409,
      code: 'PAYMENT_EXCEEDS_DUE',
      detail: 'Payment is more than the amount due.',
      requestId: 'req-123',
    });
  });

  it('adds extension members, which can never overwrite the standard ones', async () => {
    const res = await request(app).get('/extended');
    expect(res.status).toBe(423);
    expect(res.body).toMatchObject({
      code: 'ACCOUNT_LOCKED',
      status: 423,
      lockedUntil: '2026-12-06T10:15:00.000Z',
    });
  });

  it('turns a ZodError into 422 VALIDATION_FAILED with errors[]', async () => {
    const res = await request(app).get('/zod');

    expect(res.status).toBe(422);
    expect(problemOf(res).code).toBe('VALIDATION_FAILED');
    expect(problemOf(res).errors).toEqual([{ path: 'qty', message: expect.any(String) as string }]);
  });

  it('turns unknown errors (also from async handlers) into 500 INTERNAL', async () => {
    const res = await request(app).get('/boom');

    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ status: 500, code: 'INTERNAL', title: 'Internal Server Error' });
    expect(typeof problemOf(res).requestId).toBe('string');
  });

  it('answers bad JSON with 400 INVALID_JSON', async () => {
    const res = await request(app).post('/echo').set('Content-Type', 'application/json').send('{"a":');

    expect(res.status).toBe(400);
    expect(problemOf(res).code).toBe('INVALID_JSON');
  });

  it('answers a body over 1 MB with 413 PAYLOAD_TOO_LARGE', async () => {
    const res = await request(app)
      .post('/echo')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ big: 'x'.repeat(1_100_000) }));

    expect(res.status).toBe(413);
    expect(problemOf(res).code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('answers unknown routes with 404 ROUTE_NOT_FOUND', async () => {
    const res = await request(app).get('/nope');

    expect(res.status).toBe(404);
    expect(problemOf(res).code).toBe('ROUTE_NOT_FOUND');
  });
});
