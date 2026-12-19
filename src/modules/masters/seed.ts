// Reference data every database needs (pnpm db:seed). Kept apart from service.ts so the seed does not load the
// route schemas (they need the OpenAPI extension of Zod that the app sets up).
import type { Tx } from '../../lib/prisma.js';

/** The CASH payer type (self-pay) that bills use when no payer is chosen. Returns true when created. */
export async function ensureCashPayerType(tx: Tx): Promise<boolean> {
  if (await tx.mastersPayerType.findUnique({ where: { code: 'CASH' } })) return false;
  await tx.mastersPayerType.create({ data: { code: 'CASH', name: 'Cash / self-pay' } });
  return true;
}

/**
 * What inpatient billing needs (A14): the CORPORATE payer type (company bills) and the daily bed and nursing
 * services (settings billing.ip.bedServiceCode / nursingServiceCode) in an "Inpatient room and care" category.
 * Their rates are a starting point: the real rate per bed category goes into the tariffs. Returns what was created.
 */
export async function ensureInpatientBillingMasters(tx: Tx): Promise<string[]> {
  const created: string[] = [];
  if (!(await tx.mastersPayerType.findUnique({ where: { code: 'CORPORATE' } }))) {
    await tx.mastersPayerType.create({ data: { code: 'CORPORATE', name: 'Corporate (company credit)' } });
    created.push('payer type CORPORATE');
  }
  const category =
    (await tx.mastersServiceCategory.findUnique({ where: { code: 'IPD-ROOM' } })) ??
    (await tx.mastersServiceCategory.create({ data: { code: 'IPD-ROOM', name: 'Inpatient room and care' } }));
  const services = [
    { code: 'IP-BED', name: 'Bed charges (per day)', rate: 100_000n },
    { code: 'IP-NURSING', name: 'Nursing charges (per day)', rate: 50_000n },
  ];
  for (const s of services) {
    if (await tx.mastersService.findUnique({ where: { code: s.code } })) continue;
    await tx.mastersService.create({ data: { ...s, categoryId: category.id, hsnSac: '999311' } });
    created.push(`service ${s.code}`);
  }
  return created;
}
