import { Router } from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { bodyOf, makeApp } from '../../test/make-app.js';
import { isUuid } from '../lib/ids.js';

const router = Router();
router.get('/id', (req, res) => {
  res.json({ id: req.requestId });
});
const app = makeApp(router);

describe('requestId', () => {
  it('keeps a safe incoming X-Request-Id and sends it back', async () => {
    const res = await request(app).get('/id').set('X-Request-Id', 'counter-7:abc');
    expect(res.headers['x-request-id']).toBe('counter-7:abc');
    expect(bodyOf<{ id: string }>(res).id).toBe('counter-7:abc');
  });

  it('makes a UUIDv7 when none (or an unsafe one) is sent', async () => {
    const plain = await request(app).get('/id');
    const unsafe = await request(app).get('/id').set('X-Request-Id', '<script>alert(1)</script>');

    for (const res of [plain, unsafe]) {
      expect(isUuid(res.headers['x-request-id'] as string)).toBe(true);
      expect(bodyOf<{ id: string }>(res).id).toBe(res.headers['x-request-id']);
    }
  });
});
