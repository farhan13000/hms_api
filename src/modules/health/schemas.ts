import { z } from 'zod';
import { registry } from '../../lib/openapi.js';

export const HealthResponse = registry.register(
  'Health',
  z.object({
    status: z.enum(['ok', 'error']),
    time: z.string().openapi({ format: 'date-time' }),
    db: z.enum(['ok', 'down']),
  }),
);

registry.registerPath({
  method: 'get',
  path: '/health',
  operationId: 'getHealth',
  tags: ['health'],
  summary: 'Liveness and database check',
  responses: {
    200: {
      description: 'API and database are up',
      content: { 'application/json': { schema: HealthResponse } },
    },
    503: { description: 'Database unreachable', content: { 'application/json': { schema: HealthResponse } } },
  },
});
