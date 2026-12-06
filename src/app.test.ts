import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { app } from './app.js';
import { prisma } from './lib/prisma.js';
import { problemOf } from '../test/make-app.js';

afterAll(async () => {
  await prisma.$disconnect();
});

describe('GET /api/v1/health', () => {
  it('returns ok with a working database (Neon test branch)', async () => {
    expect(process.env.DB_BRANCH).toBe('test');

    const res = await request(app).get('/api/v1/health');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok', db: 'ok' });
    const body = res.body as { time: string };
    expect(new Date(body.time).toString()).not.toBe('Invalid Date');
  });

  it('sets security headers, hides the framework and returns a request id', async () => {
    const res = await request(app).get('/api/v1/health');

    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-request-id']).toBeTruthy();
  });

  it('answers unknown API routes with an RFC 7807 404', async () => {
    const res = await request(app).get('/api/v1/nope');
    expect(res.status).toBe(404);
    expect(problemOf(res).code).toBe('ROUTE_NOT_FOUND');
  });
});
