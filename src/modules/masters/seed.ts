// Reference data every database needs (pnpm db:seed). Kept apart from service.ts so the seed does not load the
// route schemas (they need the OpenAPI extension of Zod that the app sets up).
import type { Tx } from '../../lib/prisma.js';

/** The CASH payer type (self-pay) that bills use when no payer is chosen. Returns true when created. */
export async function ensureCashPayerType(tx: Tx): Promise<boolean> {
  if (await tx.mastersPayerType.findUnique({ where: { code: 'CASH' } })) return false;
  await tx.mastersPayerType.create({ data: { code: 'CASH', name: 'Cash / self-pay' } });
  return true;
}
