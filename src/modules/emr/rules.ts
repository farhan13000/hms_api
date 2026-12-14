// Pure EMR rules (no database): dose frequency, BMI, vital-sign ranges and the prescription warnings.
// Kept apart from service.ts so they are unit-tested without Neon (rules.test.ts).

// ---- frequency ("1-0-1") ----------------------------------------------------------------------------------------

/**
 * A dose frequency read from what the doctor typed.
 * - slots: units per time of day, morning-noon-night ("1-0-1" → [1, 0, 1]); a fourth slot is allowed
 *   ("1-1-1-1": morning, noon, evening, night). null for SOS / STAT.
 * - perDay: units a day (the sum of the slots); null for SOS / STAT.
 */
export type Frequency = {
  /** the form stored and printed: "1-0-1", "½-0-½", "SOS", "STAT" */
  text: string;
  slots: number[] | null;
  perDay: number | null;
  /** SOS / PRN: only when needed */
  prn: boolean;
};

/** Common Latin abbreviations, turned into the Indian notation the patient reads. */
const ABBREVIATIONS: Record<string, string> = {
  OD: '1-0-0',
  QD: '1-0-0',
  BD: '1-0-1',
  BID: '1-0-1',
  TDS: '1-1-1',
  TID: '1-1-1',
  QID: '1-1-1-1',
  QDS: '1-1-1-1',
  HS: '0-0-1',
};
const PRN = new Set(['SOS', 'PRN']);

/** "1", "0", "2", "½", "1/2", "0.5", "1½" → a number of units; null when it is not a dose count. */
function slotValue(raw: string): number | null {
  const s = raw.trim();
  const half = /^(\d?)(½|1\/2)$/.exec(s);
  if (half) return (half[1] ? Number(half[1]) : 0) + 0.5;
  if (/^\d{1,2}(\.\d{1,2})?$/.test(s)) return Number(s);
  return null;
}
const slotText = (n: number) =>
  Number.isInteger(n) ? String(n) : Number.isInteger(n - 0.5) ? `${n === 0.5 ? '' : n - 0.5}½` : String(n);

/**
 * Reads a frequency: "1-0-1", "1 - 0 - 1", "1-1-1-1", "½-0-½", "OD" / "BD" / "TDS" / "QID" / "HS", "SOS" / "PRN",
 * "STAT". Returns null when it cannot be read (the API answers 422 with the field) or when every slot is 0.
 */
export function parseFrequency(input: string): Frequency | null {
  const raw = input.trim().toUpperCase().replace(/\s+/g, '');
  if (!raw) return null;
  if (PRN.has(raw)) return { text: 'SOS', slots: null, perDay: null, prn: true };
  if (raw === 'STAT') return { text: 'STAT', slots: null, perDay: null, prn: false };
  const pattern = ABBREVIATIONS[raw] ?? raw;
  const parts = pattern.split('-');
  if (parts.length < 3 || parts.length > 4) return null;
  const slots = parts.map(slotValue);
  if (slots.some((v) => v === null || v > 20)) return null;
  const values = slots as number[];
  const perDay = values.reduce((a, b) => a + b, 0);
  if (perDay === 0) return null;
  return { text: values.map(slotText).join('-'), slots: values, perDay, prn: false };
}

/** Units for the whole course (perDay × days), rounded up; null for SOS / STAT or when days is not given. */
export function courseUnits(f: Frequency, durationDays: number | null | undefined): number | null {
  if (f.perDay === null || !durationDays) return null;
  return Math.ceil(f.perDay * durationDays);
}

const SLOT_HI_3 = ['सुबह', 'दोपहर', 'रात'];
const SLOT_HI_4 = ['सुबह', 'दोपहर', 'शाम', 'रात'];
const SLOT_EN_3 = ['morning', 'noon', 'night'];
const SLOT_EN_4 = ['morning', 'noon', 'evening', 'night'];

/** "1-0-1" → "1 morning, 1 night" / "सुबह 1, रात 1" for the printed prescription. */
export function frequencyWords(f: Frequency, lang: 'en' | 'hi'): string {
  if (f.prn) return lang === 'hi' ? 'ज़रूरत पड़ने पर' : 'when needed';
  if (!f.slots) return lang === 'hi' ? 'तुरंत एक बार' : 'once, at once';
  const four = f.slots.length === 4;
  const names = lang === 'hi' ? (four ? SLOT_HI_4 : SLOT_HI_3) : four ? SLOT_EN_4 : SLOT_EN_3;
  return f.slots
    .map((n, i) => (n ? (lang === 'hi' ? `${names[i]} ${slotText(n)}` : `${slotText(n)} ${names[i]}`) : null))
    .filter(Boolean)
    .join(', ');
}

// ---- vitals -----------------------------------------------------------------------------------------------------

/** BMI = kg / m², one decimal; null without both weight and height. */
export function bmi(weightKg: number | null | undefined, heightCm: number | null | undefined): number | null {
  if (!weightKg || !heightCm) return null;
  const m = heightCm / 100;
  return Math.round((weightKg / (m * m)) * 10) / 10;
}

export type VitalsInput = {
  temperatureF?: number | null;
  pulse?: number | null;
  bpSystolic?: number | null;
  bpDiastolic?: number | null;
  respRate?: number | null;
  spo2?: number | null;
  weightKg?: number | null;
  heightCm?: number | null;
};

/**
 * The usual range of each vital (spec validation rule "Vitals": a value outside it needs a confirmation, so a typo
 * such as 1010 °F is caught). The schema already refuses values that are impossible.
 */
export const USUAL_RANGE: Record<keyof VitalsInput, [number, number]> = {
  temperatureF: [90, 110],
  pulse: [30, 220],
  bpSystolic: [60, 250],
  bpDiastolic: [30, 150],
  respRate: [6, 60],
  spo2: [50, 100],
  weightKg: [0.5, 300],
  heightCm: [30, 230],
};

/** The fields outside their usual range (path + message), for 422 VITALS_OUT_OF_RANGE. */
export function outOfRange(v: VitalsInput): { path: string; message: string }[] {
  const out: { path: string; message: string }[] = [];
  for (const [key, [lo, hi]] of Object.entries(USUAL_RANGE) as [keyof VitalsInput, [number, number]][]) {
    const value = v[key];
    if (value === null || value === undefined) continue;
    if (value < lo || value > hi)
      out.push({ path: key, message: `Usual range is ${lo}–${hi}; confirm the value` });
  }
  return out;
}

// ---- prescription warnings --------------------------------------------------------------------------------------

export type RxLineForCheck = {
  lineNo: number;
  stockItemId: string | null;
  drugName: string;
  genericName: string | null;
};

export type RxWarning = {
  type: 'ALLERGY' | 'DUPLICATE_DRUG';
  /** the Rx lines it is about */
  lineNos: number[];
  message: string;
  /** ALLERGY: the patient alert that matched */
  alertText?: string;
};

/** Words in an allergy alert that do not name an allergen. */
const NOT_ALLERGENS = new Set([
  'allergy',
  'allergic',
  'allergies',
  'known',
  'drug',
  'drugs',
  'severe',
  'mild',
  'moderate',
  'reaction',
  'anaphylaxis',
  'rash',
  'history',
  'patient',
  'with',
  'from',
  'group',
  'class',
  'tablet',
  'tablets',
  'injection',
  'syrup',
  'verified',
]);

const words = (text: string) =>
  text
    .toLowerCase()
    .split(/[^\p{L}\p{M}]+/u)
    .filter((w) => w.length >= 4 && !NOT_ALLERGENS.has(w));

/** Alerts that are about an allergy ("Allergy: penicillin", "Allergic to sulfa drugs"). */
export const isAllergyAlert = (text: string) => /allerg/i.test(text);

/**
 * Allergy warning (spec F6 / CDS "drug–allergy"; A09 warns, it does not block): an active allergy alert of the
 * patient names a word that is part of the drug's name or generic (e.g. "amoxicillin"), or names a group from the
 * setting emr.allergyClasses (e.g. "penicillin") one of whose members is part of the drug's name or generic.
 */
export function allergyWarnings(
  lines: readonly RxLineForCheck[],
  alertTexts: readonly string[],
  classes: Readonly<Record<string, readonly string[]>>,
): RxWarning[] {
  const allergies = alertTexts.filter(isAllergyAlert).map((text) => ({ text, words: words(text) }));
  const out: RxWarning[] = [];
  for (const line of lines) {
    const drug = `${line.drugName} ${line.genericName ?? ''}`.toLowerCase();
    for (const a of allergies) {
      const hit = a.words.find(
        (w) => drug.includes(w) || (classes[w] ?? []).some((member) => drug.includes(member)),
      );
      if (!hit) continue;
      const group = drug.includes(hit) ? '' : ` (${hit} group)`;
      out.push({
        type: 'ALLERGY',
        lineNos: [line.lineNo],
        message: `${line.drugName}${group}: patient alert "${a.text}"`,
        alertText: a.text,
      });
    }
  }
  return out;
}

const norm = (s: string | null) => (s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();

/** Duplicate drug warning: the same item, or the same generic, on more than one line of the prescription. */
export function duplicateWarnings(lines: readonly RxLineForCheck[]): RxWarning[] {
  const groups = new Map<string, RxLineForCheck[]>();
  for (const line of lines) {
    const generic = norm(line.genericName);
    const key = generic
      ? `g:${generic}`
      : line.stockItemId
        ? `i:${line.stockItemId}`
        : `n:${norm(line.drugName)}`;
    groups.set(key, [...(groups.get(key) ?? []), line]);
  }
  return [...groups.values()]
    .filter((g) => g.length > 1)
    .map((g) => ({
      type: 'DUPLICATE_DRUG' as const,
      lineNos: g.map((l) => l.lineNo),
      message: `${g[0]!.genericName ?? g[0]!.drugName} is on ${g.length} lines (${g.map((l) => l.lineNo).join(', ')})`,
    }));
}
