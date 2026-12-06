import type { z } from 'zod';
import { notFound, unprocessable } from '../../lib/errors.js';
import { prisma } from '../../lib/prisma.js';
import { getSetting, setSetting } from '../../lib/settings.js';
import { isSettingKey, SETTINGS, SETTING_KEYS, type SettingKey, type SettingValue } from './catalog.js';

type Meta = { actorId: string; ip?: string | null; requestId?: string | null };

/** Read one setting, typed, falling back to its default. Other modules use this (never core_settings directly). */
export function getAppSetting<K extends SettingKey>(key: K): Promise<SettingValue<K>> {
  // The catalog pairs each key with its schema; TypeScript cannot follow that pairing through the lookup.
  const def = SETTINGS[key] as unknown as { schema: z.ZodType<SettingValue<K>>; default: SettingValue<K> };
  return getSetting(key, def.schema, def.default);
}

const item = (key: SettingKey, stored: unknown, hasRow: boolean) => {
  const def = SETTINGS[key];
  return {
    key,
    value: hasRow ? stored : def.default,
    default: def.default,
    isDefault: !hasRow,
    description: def.description,
  };
};

export async function listSettings() {
  const rows = await prisma.setting.findMany({ where: { key: { in: SETTING_KEYS } } });
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  return SETTING_KEYS.map((key) => item(key, byKey.get(key), byKey.has(key)));
}

function definitionOf(key: string) {
  if (!isSettingKey(key)) throw notFound('SETTING_NOT_FOUND', `There is no setting "${key}".`);
  return key;
}

/** Checks the value with the key's schema (422 VALIDATION_FAILED with errors[] at body.value...), saves, audits. */
export async function updateSetting(rawKey: string, value: unknown, meta: Meta) {
  const key = definitionOf(rawKey);
  const result = SETTINGS[key].schema.safeParse(value);
  if (!result.success) {
    throw unprocessable(
      'VALIDATION_FAILED',
      `The value for "${key}" is not valid.`,
      result.error.issues.map((i) => ({
        path: ['body', 'value', ...i.path.map(String)].join('.'),
        message: i.message,
      })),
    );
  }
  const parsed: unknown = result.data;
  await prisma.$transaction((tx) => setSetting(tx, key, parsed, meta));
  return item(key, parsed, true);
}
