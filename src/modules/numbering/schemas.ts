import { z } from 'zod';
import { problemResponses, registry } from '../../lib/openapi.js';
import { DOC_TYPE_KEYS } from './catalog.js';

export const DocTypeParams = z.object({ docType: z.enum(DOC_TYPE_KEYS) });

export const NumberingFormat = registry.register(
  'NumberingFormat',
  z.object({
    docType: z.enum(DOC_TYPE_KEYS),
    label: z.string(),
    fy: z.string().openapi({ example: '2026-27' }),
    prefix: z.string(),
    padding: z.number().int(),
    shortFy: z.boolean().openapi({ description: 'The year prints as "26-27" (bills) instead of "2026-27"' }),
    nextValue: z.number().int(),
    preview: z
      .string()
      .openapi({ example: 'INV/2026-27/000001', description: 'The next number, not yet used' }),
  }),
);
export const UpdateNumberingFormat = registry.register(
  'UpdateNumberingFormatRequest',
  z.object({
    prefix: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z][A-Z0-9-]{0,9}$/, '1-10 characters: letters, digits or dash, starting with a letter'),
    padding: z.number().int().min(3).max(10),
  }),
);

const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });
const security = [{ bearerAuth: [] }];
const tags = ['settings'];

registry.registerPath({
  method: 'get',
  path: '/numbering-formats',
  operationId: 'listNumberingFormats',
  tags,
  security,
  summary: 'Number formats with a preview of the next number (admin.settings.manage)',
  responses: {
    200: { description: 'Formats', ...json(z.array(NumberingFormat)) },
    ...problemResponses(401, 403),
  },
});
registry.registerPath({
  method: 'put',
  path: '/numbering-formats/{docType}',
  operationId: 'updateNumberingFormat',
  tags,
  security,
  summary: 'Change prefix / digits for this financial year; the count continues (admin.settings.manage)',
  request: { params: DocTypeParams, body: json(UpdateNumberingFormat) },
  responses: { 200: { description: 'Saved', ...json(NumberingFormat) }, ...problemResponses(401, 403, 422) },
});
