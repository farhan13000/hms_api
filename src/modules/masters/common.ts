import { z } from 'zod';
import { Prisma } from '../../generated/prisma/client.js';
import { conflict } from '../../lib/errors.js';

/** Who made a change, for the audit row. */
export type Meta = { actorId: string; ip?: string | null; requestId?: string | null };

/** Master codes: short, upper case, e.g. "GEN-MED", "CONS_OPD". Stored upper-cased. */
export const Code = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9][A-Z0-9_-]{1,19}$/, '2-20 characters: letters, digits, dash or underscore');
export const Name = z.string().trim().min(2, 'At least 2 characters').max(120);
/** Paise as a JSON number: whole, not negative, within the safe integer range. */
export const Paise = z
  .number()
  .int('Paise must be a whole number')
  .min(0)
  .max(Number.MAX_SAFE_INTEGER)
  .openapi({ description: 'Amount in paise (₹1 = 100)', example: 50000 });

export const IdParams = z.object({ id: z.uuid() });

/** List endpoints: search over code and name, active filter, paging. */
export const ListQuery = z.object({
  search: z.string().trim().max(100).optional(),
  active: z.enum(['true', 'false']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type ListParams = z.output<typeof ListQuery>;

/** Picker endpoints: active items only, optional search, at most 50. */
export const OptionsQuery = z.object({
  search: z.string().trim().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(50),
});

/** Prisma `where` pieces shared by every master list. */
export function listWhere(q: { search?: string; active?: 'true' | 'false' }) {
  return {
    ...(q.active ? { isActive: q.active === 'true' } : {}),
    ...(q.search
      ? {
          OR: [
            { code: { contains: q.search, mode: 'insensitive' as const } },
            { name: { contains: q.search, mode: 'insensitive' as const } },
          ],
        }
      : {}),
  };
}

export const pageArgs = (q: { page: number; pageSize: number }) => ({
  skip: (q.page - 1) * q.pageSize,
  take: q.pageSize,
});

export const codeExists = (code: string) => conflict('CODE_EXISTS', `The code "${code}" is already used.`);

/**
 * A unique-code race: two admins save the same new code at once; the first check passes for both and the
 * database's unique index stops the second. Turn that into the same 409 as the check.
 */
export async function guardCode<T>(code: string | undefined, write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (err) {
    if (code && err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')
      throw codeExists(code);
    throw err;
  }
}

/** A list response: items of one page plus paging info. */
export const pageOf = <T extends z.ZodType>(item: T) =>
  z.object({
    items: z.array(item),
    total: z.number().int(),
    page: z.number().int(),
    pageSize: z.number().int(),
  });
