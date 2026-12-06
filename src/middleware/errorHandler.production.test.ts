import { Router } from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { problemOf } from '../../test/make-app.js';
import type * as EnvModule from '../config/env.js';

// Runs the error handler as in production: no message, no stack trace.
vi.mock('../config/env.js', async (importOriginal) => {
  const real = await importOriginal<typeof EnvModule>();
  return { ...real, env: { ...real.env, NODE_ENV: 'production' } };
});

describe('errorHandler in production', () => {
  it('hides the error message and stack', async () => {
    const { makeApp } = await import('../../test/make-app.js');
    const router = Router();
    router.get('/boom', () => {
      throw new Error('secret table name in message');
    });

    const res = await request(makeApp(router)).get('/boom');

    expect(res.status).toBe(500);
    expect(problemOf(res).code).toBe('INTERNAL');
    expect(problemOf(res).stack).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain('secret table name');
  });
});
