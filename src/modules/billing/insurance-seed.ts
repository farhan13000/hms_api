// Seed data of the insurance module (A15): the government schemes. Imports nothing but the database types, so the
// seed can load it without the API's schemas.
import type { Tx } from '../../lib/prisma.js';

/** The government schemes every hospital meets (seed; claim days and documents to be set by the insurance desk). */
const SCHEMES = [
  { code: 'PMJAY', name: 'Ayushman Bharat PM-JAY', type: 'PMJAY', channel: 'TMS' },
  { code: 'CGHS', name: 'Central Government Health Scheme', type: 'CGHS', channel: 'PORTAL' },
  { code: 'ECHS', name: 'Ex-Servicemen Contributory Health Scheme', type: 'ECHS', channel: 'PORTAL' },
] as const;

/** Adds the government schemes if missing; returns the codes created. Never changes an existing payer. */
export async function ensureSchemes(tx: Tx): Promise<string[]> {
  const created: string[] = [];
  for (const s of SCHEMES) {
    if (await tx.billingInsurancePayer.findUnique({ where: { code: s.code } })) continue;
    await tx.billingInsurancePayer.create({ data: { ...s, tdsBp: 0 } });
    created.push(s.code);
  }
  return created;
}
