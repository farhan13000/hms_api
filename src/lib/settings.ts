import type { z } from 'zod';
import type { Prisma } from '../generated/prisma/client.js';
import { audit } from './audit.js';
import { AppError } from './errors.js';
import { toJsonValue } from './json.js';
import { prisma, type Tx } from './prisma.js';

/**
 * Settings over constants: values that a hospital may change (GST rates, discount limits, token reset time)
 * live in core_settings, never in code. Every read is checked against a Zod schema, so a bad value fails
 * loudly instead of flowing into a bill.
 *
 *   const limit = await getSetting('billing.maxDiscountPercent', z.number().min(0).max(100), 10);
 */
export async function getSetting<S extends z.ZodType>(
  key: string,
  schema: S,
  fallback?: z.output<S>,
  db: Tx = prisma,
): Promise<z.output<S>> {
  const row = await db.setting.findUnique({ where: { key } });
  if (!row) {
    if (fallback !== undefined) return fallback;
    throw new AppError(500, 'SETTING_MISSING', `Setting "${key}" is not configured.`);
  }
  const parsed = schema.safeParse(row.value);
  if (!parsed.success) throw new AppError(500, 'SETTING_INVALID', `Setting "${key}" has an invalid value.`);
  return parsed.data;
}

/** Creates or changes a setting inside the caller's transaction, with an audit row (before / after). */
export async function setSetting(
  tx: Tx,
  key: string,
  value: unknown,
  meta: { actorId?: string | null; ip?: string | null; requestId?: string | null } = {},
): Promise<void> {
  const before = await tx.setting.findUnique({ where: { key } });
  const jsonValue = toJsonValue(value) as Prisma.InputJsonValue;
  await tx.setting.upsert({
    where: { key },
    create: { key, value: jsonValue, updatedBy: meta.actorId ?? null },
    update: { value: jsonValue, updatedBy: meta.actorId ?? null },
  });
  await audit(tx, {
    ...meta,
    action: before ? 'update' : 'create',
    entity: 'setting',
    entityId: key,
    before: before ? before.value : undefined,
    after: value,
  });
}
