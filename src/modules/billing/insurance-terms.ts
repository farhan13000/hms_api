// The insurance terms of one inpatient account (A15): its policy, the payer, the live pre-authorisation and the split
// settings. Read-only, so both the account code (ip-service) and the insurance service can use it without importing
// each other.
import { toPaise } from '../../lib/money.js';
import { prisma, type Tx } from '../../lib/prisma.js';
import { getAppSetting } from '../settings/service.js';
import {
  isApproved,
  PACKAGE_SCHEMES,
  type PreauthStatus,
  type SplitPolicy,
  type SplitRules,
} from './insurance-rules.js';
import type { Rule } from './ip-rules.js';

export type InsuranceTerms = {
  policyId: string;
  policyNo: string;
  payer: { id: string; code: string; name: string; type: string };
  cashless: boolean;
  /** PM-JAY / state scheme: the scheme pays the package, never the patient (spec BR-14) */
  packageScheme: boolean;
  policy: SplitPolicy;
  exclusions: Rule[];
  rules: SplitRules;
  /** the live pre-authorisation, if any */
  preauth: { id: string; status: PreauthStatus; approved: number } | null;
  /** the amount the bill can rely on (an approval), else null */
  approved: number | null;
  alertBp: number;
};

/** The account's insurance terms, or null when no policy is recorded (a cash or company patient). */
export async function insuranceTerms(
  accountId: string,
  db: Tx | typeof prisma = prisma,
): Promise<InsuranceTerms | null> {
  const policy = await db.billingInsurancePolicy.findUnique({
    where: { accountId },
    include: { payer: true },
  });
  if (!policy) return null;
  const [preauth, associatedSources, capExemptCategories, alertBp] = await Promise.all([
    db.billingPreauth.findFirst({
      where: { accountId, status: { notIn: ['REJECTED', 'CANCELLED'] } },
      orderBy: { createdAt: 'desc' },
    }),
    getAppSetting('insurance.associatedSources'),
    getAppSetting('insurance.capExemptCategories'),
    getAppSetting('insurance.enhancementAlertBp'),
  ]);
  const live = preauth
    ? { id: preauth.id, status: preauth.status, approved: toPaise(preauth.approved) }
    : null;
  return {
    policyId: policy.id,
    policyNo: policy.policyNo,
    payer: { id: policy.payer.id, code: policy.payer.code, name: policy.payer.name, type: policy.payer.type },
    cashless: policy.cashless,
    packageScheme: PACKAGE_SCHEMES.includes(policy.payer.type),
    policy: {
      roomRentCap: policy.roomRentCap === null ? null : toPaise(policy.roomRentCap),
      proportionate: policy.proportionate,
      copayBp: policy.copayBp,
      sumInsured: policy.sumInsured === null ? null : toPaise(policy.sumInsured),
    },
    exclusions: Array.isArray(policy.exclusions) ? (policy.exclusions as Rule[]) : [],
    rules: { associatedSources, capExemptCategories },
    preauth: live,
    approved: live && isApproved(live.status) ? live.approved : null,
    alertBp,
  };
}

/** Claims that block reopening the account: anything past DRAFT (the payer already has the bill). */
export async function liveClaims(db: Tx, accountId: string) {
  return db.billingClaim.findMany({
    where: { accountId, status: { notIn: ['DRAFT', 'CANCELLED'] } },
    select: { id: true, claimNo: true, status: true },
  });
}
