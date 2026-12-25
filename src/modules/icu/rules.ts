// ICU rules (A21, spec M09 "ICU scores & alarm escalation"): pure functions, no database. The flowsheet parameters,
// GCS, SOFA (standard Vincent 1996 tables; the spec names the inputs, not the cut-offs), the infusion dose, alarm limit
// checks, escalation levels, bundle compliance and device days. Clinical thresholds are settings the ICU head signs off.

export type ParamDef = {
  code: string;
  label: string;
  unit: string;
  group: 'VITALS' | 'VENT' | 'NEURO' | 'OTHER';
  kind: 'number' | 'text';
  min?: number;
  max?: number;
};

const n = (
  code: string,
  label: string,
  unit: string,
  group: ParamDef['group'],
  min: number,
  max: number,
): ParamDef => ({ code, label, unit, group, kind: 'number', min, max });
const t = (code: string, label: string, group: ParamDef['group']): ParamDef => ({
  code,
  label,
  unit: '',
  group,
  kind: 'text',
});

/** Everything the flowsheet knows; a value outside min-max is refused as a typing mistake. */
export const PARAMS: readonly ParamDef[] = [
  n('HR', 'Heart rate', '/min', 'VITALS', 0, 300),
  n('SBP', 'Systolic BP', 'mmHg', 'VITALS', 0, 300),
  n('DBP', 'Diastolic BP', 'mmHg', 'VITALS', 0, 200),
  n('MAP', 'Mean arterial pressure', 'mmHg', 'VITALS', 0, 250),
  n('RR', 'Respiratory rate', '/min', 'VITALS', 0, 80),
  n('SPO2', 'SpO₂', '%', 'VITALS', 0, 100),
  n('TEMP', 'Temperature', '°C', 'VITALS', 25, 45),
  n('CVP', 'Central venous pressure', 'cmH₂O', 'VITALS', -10, 40),
  n('ETCO2', 'EtCO₂', 'mmHg', 'VITALS', 0, 150),
  n('GLUCOSE', 'Blood glucose', 'mg/dL', 'OTHER', 10, 1000),
  t('VENT_MODE', 'Ventilator mode', 'VENT'),
  n('FIO2', 'FiO₂', '%', 'VENT', 21, 100),
  n('PEEP', 'PEEP', 'cmH₂O', 'VENT', 0, 30),
  n('VT', 'Tidal volume', 'ml', 'VENT', 0, 2000),
  n('RR_SET', 'Set rate', '/min', 'VENT', 0, 60),
  n('PIP', 'Peak pressure', 'cmH₂O', 'VENT', 0, 80),
  n('PS', 'Pressure support', 'cmH₂O', 'VENT', 0, 40),
  n('GCS_E', 'GCS eyes', '', 'NEURO', 1, 4),
  t('GCS_V', 'GCS verbal (1-5 or T)', 'NEURO'),
  n('GCS_M', 'GCS motor', '', 'NEURO', 1, 6),
  n('RASS', 'RASS', '', 'NEURO', -5, 4),
  n('CPOT', 'CPOT', '', 'NEURO', 0, 8),
  t('PUPILS', 'Pupils', 'NEURO'),
];
export const PARAM_CODES = PARAMS.map((p) => p.code) as [string, ...string[]];
export const paramOf = (code: string) => PARAMS.find((p) => p.code === code);

/** Why a typed value is not acceptable for its parameter, or null. */
export function valueProblem(code: string, value: number | string): string | null {
  const def = paramOf(code);
  if (!def) return 'Unknown parameter';
  if (code === 'GCS_V') {
    return value === 'T' || (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 5)
      ? null
      : 'GCS verbal is 1-5, or T when intubated';
  }
  if (def.kind === 'text') {
    return typeof value === 'string' && value.trim().length > 0 && value.length <= 60 ? null : 'Enter a short text';
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'Enter a number';
  if ((def.min !== undefined && value < def.min) || (def.max !== undefined && value > def.max)) {
    return `Between ${def.min} and ${def.max}`;
  }
  return null;
}

/** MAP from SBP and DBP when the monitor did not give one: (SBP + 2 × DBP) / 3, rounded. */
export const mapFrom = (sbp: number, dbp: number) => Math.round((sbp + 2 * dbp) / 3);

/** GCS total, or null when a part is missing or the patient is intubated (V = T: shown as e.g. "8T"). */
export function gcsTotal(e?: number | null, v?: number | 'T' | null, m?: number | null): number | null {
  if (e == null || v == null || m == null || v === 'T') return null;
  return e + v + m;
}

// ---- infusions -----------------------------------------------------------------------------------------------------
export type Pressor = 'DOPAMINE' | 'DOBUTAMINE' | 'NOREPINEPHRINE' | 'EPINEPHRINE';
/** Which vasopressor a drug name is (noradrenaline = norepinephrine, adrenaline = epinephrine), if any. */
export function pressorOf(drug: string): Pressor | null {
  const d = drug.toLowerCase();
  if (d.includes('dobutamine')) return 'DOBUTAMINE';
  if (d.includes('dopamine')) return 'DOPAMINE';
  if (d.includes('noradrenaline') || d.includes('norepinephrine')) return 'NOREPINEPHRINE';
  if (d.includes('adrenaline') || d.includes('epinephrine')) return 'EPINEPHRINE';
  return null;
}

/** mcg/kg/min from ml/h, mcg/ml and kg (3 decimals); null without a weight. */
export function doseMcgKgMin(rateMlH: number, concentrationMcgPerMl: number, weightKg: number | null): number | null {
  if (!weightKg || weightKg <= 0) return null;
  return Math.round(((rateMlH * concentrationMcgPerMl) / weightKg / 60) * 1000) / 1000;
}

// ---- SOFA ----------------------------------------------------------------------------------------------------------
export type SofaInput = {
  /** PaO₂ in mmHg (worst in the window) */
  pao2?: number | null;
  /** FiO₂ in % (21-100) at that time */
  fio2?: number | null;
  /** on a ventilator (respiratory support) */
  ventilated: boolean;
  /** ×10³/µL */
  platelets?: number | null;
  /** mg/dL */
  bilirubin?: number | null;
  /** lowest MAP, mmHg */
  map?: number | null;
  /** highest dose per pressor, mcg/kg/min */
  pressors: Partial<Record<Pressor, number>>;
  /** lowest GCS total */
  gcs?: number | null;
  /** mg/dL */
  creatinine?: number | null;
  /** ml in 24 h (only when the stay is at least 24 h old) */
  urineMl24h?: number | null;
};
export type SofaPart = 'respiration' | 'coagulation' | 'liver' | 'cardiovascular' | 'cns' | 'renal';
export const SOFA_PARTS: readonly SofaPart[] = [
  'respiration',
  'coagulation',
  'liver',
  'cardiovascular',
  'cns',
  'renal',
];

const has = (v: number | null | undefined): v is number => v !== null && v !== undefined && Number.isFinite(v);

export function sofaRespiration(pao2?: number | null, fio2?: number | null, ventilated = false): number | null {
  if (!has(pao2) || !has(fio2) || fio2 <= 0) return null;
  const pf = pao2 / (fio2 / 100);
  if (pf < 100 && ventilated) return 4;
  if (pf < 200 && ventilated) return 3;
  if (pf < 300) return 2; // < 200 without support also scores 2
  if (pf < 400) return 1;
  return 0;
}
export function sofaCoagulation(platelets?: number | null): number | null {
  if (!has(platelets)) return null;
  if (platelets < 20) return 4;
  if (platelets < 50) return 3;
  if (platelets < 100) return 2;
  if (platelets < 150) return 1;
  return 0;
}
export function sofaLiver(bilirubin?: number | null): number | null {
  if (!has(bilirubin)) return null;
  if (bilirubin >= 12) return 4;
  if (bilirubin >= 6) return 3;
  if (bilirubin >= 2) return 2;
  if (bilirubin >= 1.2) return 1;
  return 0;
}
export function sofaCardiovascular(map: number | null | undefined, p: Partial<Record<Pressor, number>>): number | null {
  const dopa = p.DOPAMINE ?? 0;
  const epi = p.EPINEPHRINE ?? 0;
  const norepi = p.NOREPINEPHRINE ?? 0;
  const dobu = p.DOBUTAMINE ?? 0;
  if (dopa > 15 || epi > 0.1 || norepi > 0.1) return 4;
  if (dopa > 5 || epi > 0 || norepi > 0) return 3;
  if (dopa > 0 || dobu > 0) return 2;
  if (!has(map)) return null;
  return map < 70 ? 1 : 0;
}
export function sofaCns(gcs?: number | null): number | null {
  if (!has(gcs)) return null;
  if (gcs < 6) return 4;
  if (gcs < 10) return 3;
  if (gcs < 13) return 2;
  if (gcs < 15) return 1;
  return 0;
}
export function sofaRenal(creatinine?: number | null, urineMl24h?: number | null): number | null {
  const byCreat = !has(creatinine)
    ? null
    : creatinine >= 5
      ? 4
      : creatinine >= 3.5
        ? 3
        : creatinine >= 2
          ? 2
          : creatinine >= 1.2
            ? 1
            : 0;
  const byUrine = !has(urineMl24h) ? null : urineMl24h < 200 ? 4 : urineMl24h < 500 ? 3 : 0;
  if (byCreat === null && byUrine === null) return null;
  return Math.max(byCreat ?? 0, byUrine ?? 0);
}

/** SOFA: each part 0-4 or null (missing input); the total adds the parts that could be scored. */
export function sofa(i: SofaInput) {
  const parts: Record<SofaPart, number | null> = {
    respiration: sofaRespiration(i.pao2, i.fio2, i.ventilated),
    coagulation: sofaCoagulation(i.platelets),
    liver: sofaLiver(i.bilirubin),
    cardiovascular: sofaCardiovascular(i.map, i.pressors),
    cns: sofaCns(i.gcs),
    renal: sofaRenal(i.creatinine, i.urineMl24h),
  };
  const missing = SOFA_PARTS.filter((k) => parts[k] === null);
  const total = SOFA_PARTS.reduce((s, k) => s + (parts[k] ?? 0), 0);
  return { total, parts, missing, complete: missing.length === 0 };
}

// ---- alarms --------------------------------------------------------------------------------------------------------
export type AlarmLimit = { param: string; low?: number; high?: number; priority: 'WARNING' | 'CRISIS' };
export type AlarmHit = { priority: 'WARNING' | 'CRISIS'; direction: 'LOW' | 'HIGH'; limit: number };

/** The most serious limit a value breaks (CRISIS before WARNING, then the furthest-off limit), or null. */
export function checkLimits(param: string, value: number, limits: readonly AlarmLimit[]): AlarmHit | null {
  const hits: AlarmHit[] = [];
  for (const l of limits) {
    if (l.param !== param) continue;
    if (l.low !== undefined && value < l.low) hits.push({ priority: l.priority, direction: 'LOW', limit: l.low });
    if (l.high !== undefined && value > l.high) hits.push({ priority: l.priority, direction: 'HIGH', limit: l.high });
  }
  if (!hits.length) return null;
  const rank = (h: AlarmHit) => (h.priority === 'CRISIS' ? 1 : 0);
  hits.sort((a, b) => rank(b) - rank(a) || Math.abs(value - b.limit) - Math.abs(value - a.limit));
  return hits[0]!;
}

export type Escalation = { inChargeSeconds: number; residentSeconds: number };
/** Who should know about an unacknowledged alarm by now: 0 the ICU nurse, 1 + the in-charge, 2 + the resident. */
export function escalationLevel(ageSeconds: number, e: Escalation): 0 | 1 | 2 {
  if (ageSeconds >= e.residentSeconds) return 2;
  if (ageSeconds >= e.inChargeSeconds) return 1;
  return 0;
}

// ---- bundles, goals, transfer --------------------------------------------------------------------------------------
export type ItemDef = { key: string; label: string; allowNa?: boolean };
export type BundleAnswer = boolean | 'NA';

/** Problems with a bundle's answers (every item answered, N/A only where allowed), and whether it is compliant. */
export function bundleResult(defs: readonly ItemDef[], items: Record<string, BundleAnswer>) {
  const problems: { key: string; message: string }[] = [];
  for (const d of defs) {
    const a = items[d.key];
    if (a === undefined) problems.push({ key: d.key, message: 'Answer every item' });
    else if (a === 'NA' && !d.allowNa) problems.push({ key: d.key, message: 'Not applicable is not allowed here' });
  }
  for (const k of Object.keys(items)) {
    if (!defs.some((d) => d.key === k)) problems.push({ key: k, message: 'Unknown item' });
  }
  const compliant = problems.length === 0 && defs.every((d) => items[d.key] === true || items[d.key] === 'NA');
  return { problems, compliant };
}

/** Criteria still not met for a transfer out (BR-17). */
export const unmetCriteria = (defs: readonly ItemDef[], criteria: Record<string, boolean>) =>
  defs.filter((d) => criteria[d.key] !== true).map((d) => d.key);

export const BUNDLE_DEVICE = { VAP: 'VENTILATOR', CLABSI: 'CVC', CAUTI: 'FOLEY' } as const;

const DAY = 86_400_000;
const IST_OFFSET = 330 * 60_000;
/** IST calendar day (YYYY-MM-DD) of an instant. */
export const istDay = (d: Date) => new Date(d.getTime() + IST_OFFSET).toISOString().slice(0, 10);

/** The IST days (YYYY-MM-DD) a device was in, clipped to [from, to] (inclusive dates). */
export function deviceDays(insertedAt: Date, removedAt: Date | null, from: string, to: string, now = new Date()) {
  const first = istDay(insertedAt);
  const last = istDay(removedAt ?? now);
  const out: string[] = [];
  for (let d = first > from ? first : from; d <= last && d <= to; ) {
    out.push(d);
    d = new Date(Date.parse(`${d}T00:00:00Z`) + DAY).toISOString().slice(0, 10);
  }
  return out;
}

/** Whole ICU days since admission (day 1 = the admission day, IST). */
export const icuDay = (admittedAt: Date, now = new Date()) =>
  Math.floor((Date.parse(`${istDay(now)}T00:00:00Z`) - Date.parse(`${istDay(admittedAt)}T00:00:00Z`)) / DAY) + 1;
