import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { bodyOf } from '../../test/make-app.js';
import { app } from '../app.js';

type Doc = {
  openapi: string;
  servers: { url: string }[];
  paths: Record<string, Record<string, { operationId?: string }>>;
  components: { schemas: Record<string, unknown> };
};

describe('OpenAPI', () => {
  it('serves openapi.json listing /health and the Problem schema', async () => {
    const res = await request(app).get('/api/v1/openapi.json');

    expect(res.status).toBe(200);
    const doc = bodyOf<Doc>(res);
    expect(doc.openapi).toBe('3.0.3');
    expect(doc.servers).toEqual([{ url: '/api/v1' }]);
    expect(doc.paths['/health']?.get?.operationId).toBe('getHealth');
    expect(Object.keys(doc.components.schemas)).toEqual(expect.arrayContaining(['Problem', 'Health']));
  });

  it('serves Swagger UI at /api/v1/docs outside production', async () => {
    const res = await request(app).get('/api/v1/docs/');
    expect(res.status).toBe(200);
    expect(res.text).toContain('swagger-ui');
  });
});
