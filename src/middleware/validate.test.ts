import { Router } from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { bodyOf, makeApp, problemOf } from '../../test/make-app.js';
import { validate, type ValidatedRequest } from './validate.js';
import type { Response } from 'express';

const schemas = {
  params: z.object({ id: z.uuid() }),
  query: z.object({ page: z.coerce.number().int().min(1).default(1) }),
  body: z.object({ mobile: z.string().regex(/^\d{10}$/, 'Must be 10 digits'), qty: z.number().int().min(1) }),
};

const router = Router();
router.post('/items/:id', validate(schemas), (req, res) => {
  // typed by validate(): req.query.page and req.body.qty are numbers
  res.json({ id: req.params.id, page: req.query.page + 0, qty: req.body.qty + 0, mobile: req.body.mobile });
});

// a handler defined elsewhere, typed with ValidatedRequest
const separate = (req: ValidatedRequest<typeof schemas>, res: Response) => {
  res.json({ page: req.query.page });
};
router.get('/separate/:id', validate(schemas), separate);
const app = makeApp(router);
const id = '0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';

describe('validate', () => {
  it('passes parsed values (with defaults and coercion) to the handler', async () => {
    const res = await request(app).post(`/items/${id}`).send({ mobile: '9876543210', qty: 2 });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id, page: 1, qty: 2, mobile: '9876543210' });

    const paged = await request(app).post(`/items/${id}?page=3`).send({ mobile: '9876543210', qty: 2 });
    expect(bodyOf<{ page: number }>(paged).page).toBe(3);
  });

  it('collects every problem from params, query and body into one 422', async () => {
    const res = await request(app).post('/items/not-a-uuid?page=0').send({ mobile: '123', qty: 0 });

    expect(res.status).toBe(422);
    expect(problemOf(res).code).toBe('VALIDATION_FAILED');
    const paths = (problemOf(res).errors as { path: string }[]).map((e) => e.path).sort();
    expect(paths).toEqual(['body.mobile', 'body.qty', 'params.id', 'query.page']);
    expect(problemOf(res).errors).toContainEqual({ path: 'body.mobile', message: 'Must be 10 digits' });
  });
});
