// Emergency rules that need no database (A19, spec M09 "ESI triage logic", W1, D6 clinical rules). Pure functions,
// tested in rules.test.ts.
//
// The thresholds are the spec's illustration ("unit heads finalise them"): they live here, in one place, so the
// ER head can review them; the nurse always decides the final ESI and gives a reason when it differs.
import { formatInTimeZone } from 'date-fns-tz';

export type Vitals = {
  sbp?: number;
  dbp?: number;
  hr?: number;
  rr?: number;
  spo2?: number;
  tempC?: number;
  /** Glasgow coma scale parts: eyes 1–4, verbal 1–5, motor 1–6 */
  gcsE?: number;
  gcsV?: number;
  gcsM?: number;
  /** pain score 0–10 */
  pain?: number;
  onOxygen?: boolean;
  noPulse?: boolean;
  apnoea?: boolean;
  unresponsive?: boolean;
};

/** GCS total (3–15) when all three parts are there, else null. */
export function gcsTotal(v: Pick<Vitals, 'gcsE' | 'gcsV' | 'gcsM'>): number | null {
  if (v.gcsE == null || v.gcsV == null || v.gcsM == null) return null;
  return v.gcsE + v.gcsV + v.gcsM;
}

export const RED_FLAGS = {
  NO_PULSE: 'No pulse',
  APNOEA: 'Not breathing',
  UNRESPONSIVE: 'Unresponsive',
  GCS_LT_13: 'GCS below 13',
  HR_GT_120: 'Heart rate above 120',
  HR_LT_50: 'Heart rate below 50',
  SPO2_LT_92: 'SpO₂ below 92 %',
  RR_GT_30: 'Breathing rate above 30',
  RR_LT_10: 'Breathing rate below 10',
  SBP_LT_90: 'Systolic BP below 90',
  SBP_GT_200: 'Systolic BP above 200',
  TEMP_GT_39_5: 'Temperature above 39.5 °C',
  TEMP_LT_35: 'Temperature below 35 °C',
  SEVERE_PAIN: 'Severe pain (7 or more)',
} as const;
export type RedFlag = keyof typeof RED_FLAGS;

/** The red flags these vitals raise (spec W1 annotation 4: "GCS < 13, HR > 120, SpO₂ < 92"). */
export function redFlags(v: Vitals): RedFlag[] {
  const out: RedFlag[] = [];
  const gcs = gcsTotal(v);
  if (v.noPulse) out.push('NO_PULSE');
  if (v.apnoea) out.push('APNOEA');
  if (v.unresponsive) out.push('UNRESPONSIVE');
  if (gcs != null && gcs < 13) out.push('GCS_LT_13');
  if (v.hr != null && v.hr > 120) out.push('HR_GT_120');
  if (v.hr != null && v.hr < 50) out.push('HR_LT_50');
  if (v.spo2 != null && v.spo2 < 92) out.push('SPO2_LT_92');
  if (v.rr != null && v.rr > 30) out.push('RR_GT_30');
  if (v.rr != null && v.rr < 10) out.push('RR_LT_10');
  if (v.sbp != null && v.sbp < 90) out.push('SBP_LT_90');
  if (v.sbp != null && v.sbp > 200) out.push('SBP_GT_200');
  if (v.tempC != null && v.tempC > 39.5) out.push('TEMP_GT_39_5');
  if (v.tempC != null && v.tempC < 35) out.push('TEMP_LT_35');
  if (v.pain != null && v.pain >= 7) out.push('SEVERE_PAIN');
  return out;
}

export type EsiInput = {
  vitals: Vitals;
  /** the nurse's judgement: high-risk situation, confused / lethargic, or severe distress */
  highRisk?: boolean;
  /** how many different resources the patient will need (lab, imaging, IV fluids, specialist…); 2 = "two or more" */
  resources?: number;
};

/**
 * The ESI level the system suggests (spec "ESI triage logic"):
 *  1 — needs an immediate life-saving intervention: no pulse, apnoea, unresponsive, GCS 8 or less, SpO₂ below 90;
 *  2 — high risk, confused, severe pain or danger vitals (HR > 100, RR > 20, SpO₂ < 92) or any red flag;
 *  3 / 4 / 5 — stable, by the resources expected: two or more → 3, one → 4, none → 5 (unknown counts as two).
 */
export function suggestEsi(input: EsiInput): number {
  const v = input.vitals;
  const gcs = gcsTotal(v);
  if (v.noPulse || v.apnoea || v.unresponsive) return 1;
  if (gcs != null && gcs <= 8) return 1;
  if (v.spo2 != null && v.spo2 < 90) return 1;
  if (input.highRisk || redFlags(v).length) return 2;
  if ((v.hr != null && v.hr > 100) || (v.rr != null && v.rr > 20) || (v.spo2 != null && v.spo2 < 92))
    return 2;
  const resources = input.resources ?? 2;
  if (resources >= 2) return 3;
  return resources === 1 ? 4 : 5;
}

/** True when at least one vital sign was recorded (spec validation: vitals, or a reason why not). */
export function hasVitals(v: Vitals): boolean {
  return (['sbp', 'hr', 'rr', 'spo2', 'tempC', 'gcsE', 'gcsV', 'gcsM', 'pain'] as const).some(
    (k) => v[k] != null,
  );
}

/** When the next re-triage is due: ESI 3–5 by the setting; ESI 1–2 are with the doctor (no timer). */
export function nextTriageAt(esi: number, at: Date, minutes: Record<'3' | '4' | '5', number>): Date | null {
  if (esi <= 2) return null;
  const m = minutes[String(esi) as '3' | '4' | '5'];
  return new Date(at.getTime() + m * 60_000);
}

/** Whole minutes from `from` to `to` (never negative). */
export const minutesBetween = (from: Date, to: Date) =>
  Math.max(0, Math.floor((to.getTime() - from.getTime()) / 60_000));

/** YYMMDD of `at` in India: the day the ER counters belong to. */
export const dayKeyIST = (at: Date) => formatInTimeZone(at, 'Asia/Kolkata', 'yyMMdd');

/** "ER-261116-0231" (spec numbering). */
export const visitNo = (dayKey: string, n: number) => `ER-${dayKey}-${String(n).padStart(4, '0')}`;

/** The counter kind and the name of an unknown patient: "Unknown Male 4" (spec W1, F2). */
export const unknownKind = (gender: 'M' | 'F' | 'OTHER') => `UNKNOWN_${gender}`;
export function unknownName(gender: 'M' | 'F' | 'OTHER', n: number): { firstName: string; lastName: string } {
  const word = gender === 'M' ? 'Male' : gender === 'F' ? 'Female' : 'Person';
  return { firstName: 'Unknown', lastName: `${word} ${n}` };
}

/**
 * Is a patient not yet seen past the door-to-doctor target of their ESI (spec W2: "wait beyond the ESI target is
 * red")? Untriaged patients use the triage target.
 */
export function overTarget(
  v: { esi: number | null; arrivedAt: Date; seenAt: Date | null },
  now: Date,
  targets: { doctor: Record<'1' | '2' | '3' | '4' | '5', number>; triage: number },
): boolean {
  if (v.seenAt) return false;
  const waited = minutesBetween(v.arrivedAt, now);
  if (v.esi == null) return waited > targets.triage;
  return waited > targets.doctor[String(v.esi) as '1'];
}

export const MILESTONES = ['DOOR', 'ECG', 'CT', 'CATH_LAB', 'NEEDLE', 'BALLOON', 'OT', 'ROSC'] as const;
export type Milestone = (typeof MILESTONES)[number];

/**
 * Code timeline intervals in minutes (spec F6 reports): door-to-ECG, door-to-CT, door-to-needle (stroke
 * thrombolysis, D2N), door-to-balloon (STEMI, D2B), and activation-to-team-arrival in seconds.
 */
export function codeIntervals(c: {
  activatedAt: Date;
  teamArrivedAt: Date | null;
  milestones: Partial<Record<string, string>>;
}) {
  const at = (k: Milestone) => (c.milestones[k] ? new Date(c.milestones[k]) : null);
  const door = at('DOOR');
  const span = (to: Date | null) => (door && to ? minutesBetween(door, to) : null);
  return {
    teamResponseSeconds: c.teamArrivedAt
      ? Math.max(0, Math.round((c.teamArrivedAt.getTime() - c.activatedAt.getTime()) / 1000))
      : null,
    doorToEcg: span(at('ECG')),
    doorToCt: span(at('CT')),
    doorToNeedle: span(at('NEEDLE')),
    doorToBalloon: span(at('BALLOON')),
  };
}
