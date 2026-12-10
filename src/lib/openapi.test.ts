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

  it('lists the A04 masters, settings and numbering endpoints', async () => {
    const doc = bodyOf<Doc>(await request(app).get('/api/v1/openapi.json'));
    const expected: [string, string][] = [
      ['/masters/departments', 'get'],
      ['/masters/departments', 'post'],
      ['/masters/departments/options', 'get'],
      ['/masters/departments/{id}', 'patch'],
      ['/masters/departments/{id}/deactivate', 'post'],
      ['/masters/departments/{id}/activate', 'post'],
      ['/masters/doctors', 'get'],
      ['/masters/doctors/options', 'get'],
      ['/masters/services', 'post'],
      ['/masters/services/options', 'get'],
      ['/masters/service-categories', 'get'],
      ['/masters/payer-types/{id}', 'patch'],
      ['/hospital', 'get'],
      ['/hospital', 'put'],
      ['/hospital/public', 'get'],
      ['/settings', 'get'],
      ['/settings/{key}', 'put'],
      ['/numbering-formats', 'get'],
      ['/numbering-formats/{docType}', 'put'],
    ];
    const missing = expected.filter(([path, method]) => !doc.paths[path]?.[method]?.operationId);
    expect(missing).toEqual([]);
    // Plural operation names become hook names in hms-web (useListServiceCategories).
    expect(doc.paths['/masters/service-categories']?.get?.operationId).toBe('listServiceCategories');
    expect(doc.paths['/masters/departments']?.get?.operationId).toBe('listDepartments');
  });

  it('lists the A05 patient endpoints', async () => {
    const doc = bodyOf<Doc>(await request(app).get('/api/v1/openapi.json'));
    const expected: [string, string, string][] = [
      ['/patients/search', 'get', 'searchPatients'],
      ['/patients', 'post', 'createPatient'],
      ['/patients/duplicate-check', 'post', 'checkPatientDuplicates'],
      ['/patients/{id}', 'get', 'getPatient'],
      ['/patients/{id}', 'patch', 'updatePatient'],
      ['/patients/{id}/merge', 'post', 'mergePatients'],
      ['/patients/{id}/card', 'get', 'getPatientCard'],
      ['/patients/{id}/alerts', 'post', 'addPatientAlert'],
      ['/patients/{id}/alerts/{alertId}/deactivate', 'post', 'deactivatePatientAlert'],
    ];
    const wrong = expected.filter(([path, method, id]) => doc.paths[path]?.[method]?.operationId !== id);
    expect(wrong).toEqual([]);
  });

  it('serves Swagger UI at /api/v1/docs outside production', async () => {
    const res = await request(app).get('/api/v1/docs/');
    expect(res.status).toBe(200);
    expect(res.text).toContain('swagger-ui');
  });
});
