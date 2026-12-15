// IPD rules with no database access (A11, spec M03): bed status transitions, the ward gender rule, waitlist order,
// bed suggestions, visiting hours and the signed pass QR. service.ts applies them inside transactions.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { minuteOfDayIST } from '../../lib/time.js';

export type BedStatus = 'AVAILABLE' | 'RESERVED' | 'OCCUPIED' | 'CLEANING' | 'BLOCKED' | 'TEMP_ABSENT';
export type GenderRule = 'MALE' | 'FEMALE' | 'MIXED' | 'PAEDIATRIC';
export type Priority = 'EMERGENCY' | 'URGENT' | 'ELECTIVE';

/**
 * The bed state machine (spec M03 "Bed lifecycle"). Anything not listed is refused with 409 INVALID_STATUS:
 * e.g. a CLEANING bed cannot be given to a patient before it is marked ready.
 */
export const BED_TRANSITIONS: Record<BedStatus, readonly BedStatus[]> = {
  AVAILABLE: ['RESERVED', 'OCCUPIED', 'BLOCKED'],
  RESERVED: ['AVAILABLE', 'OCCUPIED'],
  OCCUPIED: ['CLEANING', 'TEMP_ABSENT'],
  TEMP_ABSENT: ['OCCUPIED', 'CLEANING'],
  CLEANING: ['AVAILABLE', 'BLOCKED'],
  BLOCKED: ['AVAILABLE'],
};
export const canMoveBed = (from: BedStatus, to: BedStatus) => BED_TRANSITIONS[from].includes(to);

/**
 * Does the patient fit the ward's gender rule (spec BR-03)? null = fits; otherwise the reason it does not.
 * PAEDIATRIC wards take children up to the age setting; MIXED takes anyone. A patient whose gender is OTHER
 * (or unknown) needs an override for a single-gender ward.
 */
export function genderMismatch(
  rule: GenderRule,
  patient: { gender: string | null; ageYears: number | null },
  paediatricMaxAge: number,
): string | null {
  if (rule === 'MIXED') return null;
  if (rule === 'PAEDIATRIC') {
    return patient.ageYears !== null && patient.ageYears <= paediatricMaxAge
      ? null
      : `This is a paediatric ward (up to ${paediatricMaxAge} years).`;
  }
  const wanted = rule === 'MALE' ? 'M' : 'F'; // patient genders are M / F / OTHER / UNKNOWN
  return patient.gender === wanted ? null : `This ward takes ${rule.toLowerCase()} patients only.`;
}

const PRIORITY_WEIGHT: Record<Priority, number> = { EMERGENCY: 3000, URGENT: 2000, ELECTIVE: 1000 };

/**
 * Waitlist order (spec BR-04, "Admission waitlist"): priority first; within a priority, whoever has waited longest.
 * The waiting bonus (1 point per 15 minutes) is capped below one priority step, so a long wait never lifts a
 * request above a higher priority: an emergency is never overtaken. Higher score = sooner.
 */
export function waitlistScore(priority: Priority, waitingSince: Date, now: Date = new Date()): number {
  const minutes = Math.max(0, (now.getTime() - waitingSince.getTime()) / 60_000);
  return PRIORITY_WEIGHT[priority] + Math.min(960, Math.floor(minutes / 15));
}

export type SuggestBed = {
  id: string;
  category: string;
  equipment: readonly string[];
  isolationCapable: boolean;
  isVirtual: boolean;
  ward: { departmentId: string | null; genderRule: GenderRule; type: string };
};
export type SuggestRequest = {
  bedCategory: string;
  needs: readonly string[];
  departmentId: string;
  patient: { gender: string | null; ageYears: number | null };
};
export type BedSuggestion = { bedId: string; score: number; reasons: string[] };

const EQUIPMENT_NEEDS = ['O2', 'SUCTION', 'MONITOR', 'VENT_POINT'];

/**
 * Ranks free beds for a request (spec "Bed suggestion"): the requested category is required; then a bed that has
 * every needed piece of equipment and isolation, that is in a ward of the request's specialty and whose gender rule
 * fits scores higher. Virtual (corridor) beds come last. Ties keep the input order (bed code).
 */
export function suggestBeds(
  req: SuggestRequest,
  beds: readonly SuggestBed[],
  paediatricMaxAge: number,
  limit = 5,
): BedSuggestion[] {
  const scored: BedSuggestion[] = [];
  for (const bed of beds) {
    if (bed.category !== req.bedCategory) continue;
    const reasons: string[] = [];
    let score = 100;
    const missing = req.needs.filter((n) => EQUIPMENT_NEEDS.includes(n) && !bed.equipment.includes(n));
    if (missing.length) score -= 30 * missing.length;
    else if (req.needs.some((n) => EQUIPMENT_NEEDS.includes(n))) reasons.push('Has the equipment needed');
    if (req.needs.includes('ISOLATION')) {
      if (bed.isolationCapable) reasons.push('Isolation possible');
      else score -= 50;
    }
    if (bed.ward.departmentId && bed.ward.departmentId === req.departmentId) {
      score += 20;
      reasons.push("In the specialty's ward");
    }
    if (genderMismatch(bed.ward.genderRule, req.patient, paediatricMaxAge)) score -= 60;
    else if (bed.ward.genderRule !== 'MIXED') reasons.push('Ward gender rule fits');
    if (bed.isVirtual) {
      score -= 40;
      reasons.push('Extra (corridor) bed');
    }
    scored.push({ bedId: bed.id, score, reasons });
  }
  return scored
    .map((s, i) => ({ s, i }))
    .sort((a, b) => b.s.score - a.s.score || a.i - b.i)
    .slice(0, limit)
    .map(({ s }) => s);
}

/** Wards with fixed visiting hours (spec BR-15): ICU-type wards. */
export const RESTRICTED_VISITING = ['ICU', 'NICU', 'HDU'];

const toMinute = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h! * 60 + m!;
};
/** Is the instant inside one of the IST slots (from inclusive, to exclusive)? */
export function insideSlots(at: Date, slots: readonly { from: string; to: string }[]): boolean {
  const minute = minuteOfDayIST(at);
  return slots.some((s) => minute >= toMinute(s.from) && minute < toMinute(s.to));
}

// ---- the pass QR ------------------------------------------------------------------------------------------------
// The QR on an attendant pass holds "<passId>.<signature>". The signature (HMAC-SHA256 with the server's file-URL
// secret and a fixed "ipd-pass" prefix, so it can never be mistaken for a file-URL signature) stops anyone from
// printing a pass for another patient. The scan then checks the pass row itself (status, validity, revoked).
const passSig = (passId: string, secret: string) =>
  createHmac('sha256', secret).update(`ipd-pass\n${passId}`).digest('base64url').slice(0, 22);

export const passQr = (passId: string, secret: string) => `${passId}.${passSig(passId, secret)}`;

/** The pass id inside a QR, or null when the QR is not one we signed. */
export function readPassQr(qr: string, secret: string): string | null {
  const [passId, sig, extra] = qr.trim().split('.');
  if (!passId || !sig || extra !== undefined) return null;
  const expected = Buffer.from(passSig(passId, secret));
  const given = Buffer.from(sig);
  return expected.length === given.length && timingSafeEqual(expected, given) ? passId : null;
}
