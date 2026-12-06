import { z } from 'zod';
import { problemResponses, registry } from '../../lib/openapi.js';

export const SettingKeyParams = z.object({ key: z.string().min(1).max(100) });

export const SettingItem = registry.register(
  'SettingItem',
  z.object({
    key: z.string().openapi({ example: 'pharmacy.nearExpiryDays' }),
    value: z
      .unknown()
      .openapi({ description: "The value; its shape depends on the key (see the key's description)" }),
    default: z.unknown(),
    isDefault: z.boolean().openapi({ description: 'true until someone saves a value' }),
    description: z.string(),
  }),
);
export const UpdateSettingBody = registry.register(
  'UpdateSettingRequest',
  z.object({ value: z.unknown() }).openapi({ example: { value: 60 } }),
);

const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });
const security = [{ bearerAuth: [] }];
const tags = ['settings'];

registry.registerPath({
  method: 'get',
  path: '/settings',
  operationId: 'listSettings',
  tags,
  security,
  summary: 'All settings with value, default and description (admin.settings.manage)',
  responses: {
    200: { description: 'Settings', ...json(z.array(SettingItem)) },
    ...problemResponses(401, 403),
  },
});
registry.registerPath({
  method: 'put',
  path: '/settings/{key}',
  operationId: 'updateSetting',
  tags,
  security,
  summary: "Change one setting; the value is checked against that key's rules (admin.settings.manage)",
  request: { params: SettingKeyParams, body: json(UpdateSettingBody) },
  responses: { 200: { description: 'Saved', ...json(SettingItem) }, ...problemResponses(401, 403, 404, 422) },
});
