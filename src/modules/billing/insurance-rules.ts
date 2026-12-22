// Pure insurance rules (A15, spec M08 "Room category pricing & room rent cap", F5 / F6 / F10 / F11): how a bill is
// split between the payer and the patient, which pre-authorisation and claim steps are allowed, how a remittance
// adds up, and AR ageing. No database: every rule is unit-tested (insurance-rules.test.ts). Money in integer paise.

// ---- the split ----------------------------------------------------------------------------------------------------

/** One line of the bill as the split sees it. `amount` includes its GST (what the line adds to the bill). */
export type SplitLine = {
  amount: number;
  sourceModule: string;
  /** ROOM = the bed charge of one day; the cap is per day */
  kind: 'ROOM' | 'OTHER';
  /** the bed category of the day (daily charges), else null */
  category: string | null;
  /** the policy does not pay it at all (policy exclusions) */
  excluded: boolean;
};

export type SplitPolicy = {
  roomRentCap: number | null;
  proportionate: boolean;
  copayBp: number;
  sumInsured: number | null;
};

export type SplitRules = {
  /** sources paid only in proportion when the room is above the cap (spec: nursing, doctor visits, procedures) */
  associatedSources: readonly string[];
  /** categories the cap does not apply to (spec: ICU) */
  capExemptCategories: readonly string[];
};

export type Split = {
  total: number;
  /** what the payer does not pay at all (policy exclusions) */
  excluded: number;
  /** room rent above the cap, every capped day */
  roomDifference: number;
  /** cap / highest room rate above the cap, basis points (10 000 = no cut) */
  ratioBp: number;
  /** the part of the associated charges the payer does not pay (proportionate deduction) */
  proportionateDeduction: number;
  copay: number;
  /** what the payer would pay before the sum insured / approval limit */
  admissible: number;
  /** cut by the sum insured or the approved amount */
  overLimit: number;
  payer: number;
  patient: number;
};

const bpOf = (amount: number, bp: number) => Math.floor((amount * bp) / 10_000);

/**
 * The insurer's share of a bill (spec "room rent cap", current IRDAI practice; every policy's terms are to be
 * confirmed by the insurance desk):
 *
 * 1. Excluded items (policy exclusions) are the patient's.
 * 2. Room rent above the cap is the patient's, day by day (ICU / HDU / NICU days are not capped).
 * 3. With `proportionate`, the associated charges (nursing, doctor visits, procedures, set in settings) are paid
 *    only in the ratio cap / room rate, using the highest capped room rate of the stay. Example: cap ₹5,000, room
 *    ₹8,000 → 62.5 %; ₹10,000 of visits → payer ₹6,250. Medicines, diagnostics and ICU days are never cut.
 * 4. Co-pay (basis points) comes off what is left (rounded down for the payer).
 * 5. The payer never pays more than the sum insured nor the approved amount (`limit`).
 * The patient pays the rest: patient = total - payer.
 */
export function insuranceSplit(
  lines: readonly SplitLine[],
  policy: SplitPolicy,
  rules: SplitRules,
  limit: number | null = null,
): Split {
  const exempt = (l: SplitLine) => l.category !== null && rules.capExemptCategories.includes(l.category);
  const total = lines.reduce((a, l) => a + l.amount, 0);
  const excluded = lines.filter((l) => l.excluded).reduce((a, l) => a + l.amount, 0);
  const payable = lines.filter((l) => !l.excluded);
  const cap = policy.roomRentCap;
  const cappedRooms = cap === null ? [] : payable.filter((l) => l.kind === 'ROOM' && !exempt(l));
  const roomDifference = cappedRooms.reduce((a, l) => a + Math.max(0, l.amount - cap!), 0);
  const highest = cappedRooms.reduce((a, l) => Math.max(a, l.amount), 0);
  const ratioBp = cap !== null && highest > cap ? Math.floor((cap * 10_000) / highest) : 10_000;
  const associated =
    policy.proportionate && ratioBp < 10_000
      ? payable
          .filter((l) => l.kind === 'OTHER' && !exempt(l) && rules.associatedSources.includes(l.sourceModule))
          .reduce((a, l) => a + l.amount, 0)
      : 0;
  const proportionateDeduction = associated - bpOf(associated, ratioBp);
  const afterCuts = total - excluded - roomDifference - proportionateDeduction;
  const copay = afterCuts - bpOf(afterCuts, 10_000 - policy.copayBp);
  const admissible = afterCuts - copay;
  const limits = [policy.sumInsured, limit].filter((x): x is number => x !== null);
  const payer = limits.length ? Math.min(admissible, ...limits) : admissible;
  return {
    total,
    excluded,
    roomDifference,
    ratioBp,
    proportionateDeduction,
    copay,
    admissible,
    overLimit: admissible - payer,
    payer,
    patient: total - payer,
  };
}

/**
 * A scheme package stay (PM-JAY and state schemes, spec BR-14): the scheme pays the package price, the patient pays
 * nothing and the hospital carries the extras. `packageAmount` is what the PACKAGE charges add to the bill.
 */
export function schemeSplit(
  total: number,
  packageAmount: number,
): { payer: number; absorbed: number; patient: 0 } {
  const payer = Math.min(packageAmount, total);
  return { payer, absorbed: total - payer, patient: 0 };
}

/** Schemes that pay a package and forbid charging the patient (spec BR-14). */
export const PACKAGE_SCHEMES: readonly string[] = ['PMJAY', 'STATE_SCHEME'];

/** The admission desk's estimate (spec W2 / BR-12): the same rule on a planned stay. */
export function estimateSplit(
  input: {
    roomRatePerDay: number;
    days: number;
    category: string;
    associated: number;
    other: number;
  },
  policy: SplitPolicy,
  rules: SplitRules,
): Split {
  const rooms: SplitLine[] = Array.from({ length: input.days }, () => ({
    amount: input.roomRatePerDay,
    sourceModule: 'IPD_DAILY',
    kind: 'ROOM' as const,
    category: input.category,
    excluded: false,
  }));
  const lines: SplitLine[] = [
    ...rooms,
    {
      amount: input.associated,
      sourceModule: rules.associatedSources[0] ?? 'IPD_DAILY',
      kind: 'OTHER',
      category: input.category,
      excluded: false,
    },
    { amount: input.other, sourceModule: 'OTHER', kind: 'OTHER', category: null, excluded: false },
  ];
  return insuranceSplit(
    lines.filter((l) => l.amount > 0),
    policy,
    rules,
  );
}

/** Spec BR-13: warn when the bill reaches the alert share (85 %) of the approved amount. */
export const needsEnhancement = (bill: number, approved: number, alertBp: number): boolean =>
  approved > 0 && bill * 10_000 >= approved * alertBp;

// ---- pre-authorisation ----------------------------------------------------------------------------------------------

export type PreauthStatus =
  | 'DRAFT'
  | 'SENT'
  | 'QUERY'
  | 'APPROVED'
  | 'ENHANCEMENT_SENT'
  | 'FINAL_SENT'
  | 'FINAL_APPROVED'
  | 'REJECTED'
  | 'CANCELLED';
export type PreauthAction =
  'submit' | 'query' | 'reply' | 'approve' | 'enhance' | 'final' | 'reject' | 'cancel';

/** Allowed steps (spec lifecycle "PREAUTH_SENT → APPROVED → ENHANCEMENT → FINAL_AUTH", side states QUERY, REJECTED). */
const PREAUTH_STEPS: Record<PreauthAction, Partial<Record<PreauthStatus, PreauthStatus>>> = {
  submit: { DRAFT: 'SENT' },
  // a query can come on any request waiting for the payer; the reply goes back to that request
  query: { SENT: 'QUERY', ENHANCEMENT_SENT: 'QUERY', FINAL_SENT: 'QUERY' },
  reply: {}, // QUERY → the status the query came in (queryFrom)
  approve: { SENT: 'APPROVED', ENHANCEMENT_SENT: 'APPROVED', FINAL_SENT: 'FINAL_APPROVED' },
  enhance: { APPROVED: 'ENHANCEMENT_SENT' },
  final: { APPROVED: 'FINAL_SENT' },
  reject: { SENT: 'REJECTED', QUERY: 'REJECTED' },
  cancel: { DRAFT: 'CANCELLED', SENT: 'CANCELLED', QUERY: 'CANCELLED', APPROVED: 'CANCELLED' },
};

/** The status after `action`, or null when the step is not allowed from `from`. */
export function preauthNext(
  from: PreauthStatus,
  action: PreauthAction,
  queryFrom: PreauthStatus | null = null,
): PreauthStatus | null {
  if (action === 'reply') return from === 'QUERY' && queryFrom ? queryFrom : null;
  return PREAUTH_STEPS[action][from] ?? null;
}

/** An approval the bill can rely on (initial, enhanced or final). */
export const isApproved = (s: PreauthStatus): boolean =>
  s === 'APPROVED' || s === 'ENHANCEMENT_SENT' || s === 'FINAL_SENT' || s === 'FINAL_APPROVED';

/** Document kinds still missing from what the payer asks for. */
export const missingDocs = (required: readonly string[], have: readonly string[]): string[] =>
  required.filter((k) => !have.includes(k));

// ---- claims and settlement ------------------------------------------------------------------------------------------

export type ClaimStatus =
  | 'DRAFT'
  | 'SUBMITTED'
  | 'QUERY'
  | 'SETTLED'
  | 'SHORT_PAID'
  | 'REJECTED'
  | 'APPEALED'
  | 'WRITTEN_OFF'
  | 'RECOVERED'
  | 'CANCELLED';
export type ClaimAction =
  'submit' | 'query' | 'reply' | 'reject' | 'appeal' | 'settle' | 'resolve' | 'cancel';

const CLAIM_FROM: Record<ClaimAction, readonly ClaimStatus[]> = {
  submit: ['DRAFT'],
  query: ['SUBMITTED', 'APPEALED'],
  reply: ['QUERY'],
  reject: ['SUBMITTED', 'QUERY', 'APPEALED'],
  appeal: ['SHORT_PAID', 'REJECTED'],
  settle: ['SUBMITTED', 'QUERY', 'APPEALED', 'SHORT_PAID'],
  resolve: ['SHORT_PAID', 'REJECTED'],
  cancel: ['DRAFT'],
};

export const claimAllows = (status: ClaimStatus, action: ClaimAction): boolean =>
  CLAIM_FROM[action].includes(status);

/** Claims still waiting for money (AR). */
export const OPEN_CLAIM: readonly ClaimStatus[] = ['SUBMITTED', 'QUERY', 'SHORT_PAID', 'APPEALED'];

export type ClaimMoney = { expected: number; settled: number; writtenOff: number; recovered: number };

/** What the payer still owes on a claim. */
export const outstandingOf = (c: ClaimMoney): number => c.expected - c.settled - c.writtenOff - c.recovered;

export type Remittance = { gross: number; tds: number; net: number; deductions: { amount: number }[] };

/**
 * Checks a remittance against the claim (spec F10): net = gross - TDS, never more than still owed, and the
 * deductions the payer listed never more than the part not paid. Returns an error code or null.
 */
export function remittanceError(claim: ClaimMoney, r: Remittance): string | null {
  if (r.gross <= 0 || r.tds < 0 || r.tds > r.gross) return 'SETTLEMENT_MISMATCH';
  if (r.net !== r.gross - r.tds) return 'SETTLEMENT_MISMATCH';
  const owed = outstandingOf(claim);
  if (r.gross > owed) return 'SETTLEMENT_EXCEEDS_CLAIM';
  const deducted = r.deductions.reduce((a, d) => a + d.amount, 0);
  if (deducted > owed - r.gross) return 'SETTLEMENT_MISMATCH';
  return null;
}

/**
 * The claim's status after a remittance (spec F10 "paid = expected? close : short-pay"): nothing left → SETTLED;
 * the payer's final word with something left → SHORT_PAID; a part payment → unchanged.
 */
export function afterRemittance(claim: ClaimMoney, status: ClaimStatus, final: boolean): ClaimStatus {
  if (outstandingOf(claim) === 0) return 'SETTLED';
  return final ? 'SHORT_PAID' : status === 'SHORT_PAID' ? 'SHORT_PAID' : status;
}

// ---- AR ageing ------------------------------------------------------------------------------------------------------

export const AGE_BUCKETS = ['0-30', '31-60', '61-90', '90+'] as const;
export type AgeBucket = (typeof AGE_BUCKETS)[number];

/** The ageing bucket of an amount owed since `since` (YYYY-MM-DD) on `today` (YYYY-MM-DD). */
export function ageBucket(since: string, today: string): AgeBucket {
  const days = Math.floor((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${since}T00:00:00Z`)) / 86_400_000);
  if (days <= 30) return '0-30';
  if (days <= 60) return '31-60';
  if (days <= 90) return '61-90';
  return '90+';
}
