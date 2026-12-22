// Laboratory rules (A16, spec M06): pure functions, no database, so they are easy to test.
// Clinical values here are plain numbers (not money): they are rounded to the test's decimals when stored.

export type Sex = 'M' | 'F' | 'OTHER' | 'UNKNOWN';
export type RangeSex = 'M' | 'F' | 'ANY';
export type Flag = 'N' | 'L' | 'H' | 'LL' | 'HH' | 'A';

export type Range = {
  id: string;
  sex: RangeSex;
  ageFromDays: number | null;
  ageToDays: number | null;
  condition: string | null;
  low: number | null;
  high: number | null;
  criticalLow: number | null;
  criticalHigh: number | null;
  text: string | null;
  effectiveFrom: Date;
};

const DAY_MS = 86_400_000;

/** Whole days from the date of birth to `at` (a newborn on day 0 is 0). */
export const ageInDays = (dob: Date, at: Date): number =>
  Math.max(
    0,
    Math.floor((Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()) - dob.getTime()) / DAY_MS),
  );

/**
 * The reference range for a patient (spec "ranges by age, sex, pregnancy"): of the ranges in force on `at` that fit
 * the age, the most specific wins: a matching condition (e.g. PREGNANT) over none, the patient's sex over ANY, the
 * narrowest age band, then the latest effective date. A range with a condition never applies without it.
 * null = no range fits (the result is entered without a flag and the technician sees "no range").
 */
export function pickRange(
  ranges: readonly Range[],
  p: { sex: Sex; ageDays: number; condition?: string | null; at?: Date },
): Range | null {
  const at = p.at ?? new Date();
  const fits = ranges.filter(
    (r) =>
      r.effectiveFrom <= at &&
      (r.sex === 'ANY' || r.sex === p.sex) &&
      (r.ageFromDays === null || p.ageDays >= r.ageFromDays) &&
      (r.ageToDays === null || p.ageDays < r.ageToDays) &&
      (r.condition === null || r.condition === (p.condition ?? null)),
  );
  const band = (r: Range) => (r.ageToDays ?? 54_750) - (r.ageFromDays ?? 0); // 150 years when open
  return (
    [...fits].sort(
      (a, b) =>
        Number(b.condition !== null) - Number(a.condition !== null) ||
        Number(b.sex !== 'ANY') - Number(a.sex !== 'ANY') ||
        band(a) - band(b) ||
        b.effectiveFrom.getTime() - a.effectiveFrom.getTime(),
    )[0] ?? null
  );
}

/**
 * The flag of a numeric value (spec "auto flags H / L / critical"): LL / HH outside the critical limits, L / H outside
 * the interval, else N. A text / option result is A (abnormal) when the range names the normal text and the value
 * differs from it (case and spaces ignored).
 */
export function flagFor(
  value: { num: number | null; text: string | null },
  range: Pick<Range, 'low' | 'high' | 'criticalLow' | 'criticalHigh' | 'text'> | null,
): Flag {
  if (!range) return 'N';
  if (value.num === null) {
    if (range.text && value.text) {
      const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
      return norm(range.text) === norm(value.text) ? 'N' : 'A';
    }
    return 'N';
  }
  const v = value.num;
  if (range.criticalLow !== null && v < range.criticalLow) return 'LL';
  if (range.criticalHigh !== null && v > range.criticalHigh) return 'HH';
  if (range.low !== null && v < range.low) return 'L';
  if (range.high !== null && v > range.high) return 'H';
  return 'N';
}
export const isCritical = (f: Flag) => f === 'LL' || f === 'HH';

/**
 * Measurable range check (spec BR-10): a plain number outside the method's range is refused (OUT_OF_AMR: dilute and
 * rerun, or report "> high" / "< low"). A qualified value must sit exactly on the edge it names.
 * Returns null when fine, else the reason.
 */
export function amrProblem(
  v: { num: number; qualifier: '<' | '>' | null; dilution: number | null },
  amr: { low: number | null; high: number | null },
): string | null {
  if (v.qualifier === '>') {
    return amr.high !== null && v.num === amr.high
      ? null
      : 'A ">" value must be the top of the measurable range';
  }
  if (v.qualifier === '<') {
    return amr.low !== null && v.num === amr.low
      ? null
      : 'A "<" value must be the bottom of the measurable range';
  }
  // a diluted value is the machine reading times the dilution: only the reading has to be inside the range
  const reading = v.dilution ? v.num / v.dilution : v.num;
  if (amr.high !== null && reading > amr.high)
    return 'Above the measurable range: dilute and rerun, or report ">"';
  if (amr.low !== null && reading < amr.low) return 'Below the measurable range: report "<"';
  return null;
}

export type DeltaRule = { kind: 'ABS' | 'PCT'; value: number; hours: number };

/**
 * Delta check against the patient's previous result of the same test (spec BR-07): fails when the change is bigger
 * than the rule allows and the previous result is within the rule's hours. No rule or no previous result = pass.
 */
export function deltaCheck(
  current: number,
  previous: { value: number; at: Date } | null,
  rule: DeltaRule | null,
  at: Date,
): { delta: number | null; fail: boolean } {
  if (!previous) return { delta: null, fail: false };
  const delta = current - previous.value;
  if (!rule || at.getTime() - previous.at.getTime() > rule.hours * 3_600_000) return { delta, fail: false };
  const change =
    rule.kind === 'ABS'
      ? Math.abs(delta)
      : previous.value === 0
        ? Infinity
        : (Math.abs(delta) / Math.abs(previous.value)) * 100;
  return { delta, fail: change > rule.value };
}

export type QcOutcome =
  'PASS' | 'WARN_1_2S' | 'REJECT_1_3S' | 'REJECT_2_2S' | 'REJECT_R_4S' | 'REJECT_4_1S' | 'REJECT_10X';

/**
 * Westgard rules on the z-scores of one control, oldest first, the newest last (spec W7):
 * 1-3s one value beyond ±3 SD · 2-2s the last two beyond 2 SD on the same side · R-4s the last two more than 4 SD
 * apart (one above +2, one below -2) · 4-1s the last four beyond 1 SD on the same side · 10x the last ten on the same
 * side of the mean · 1-2s one value beyond ±2 SD (warning only). Rejects are checked before the warning.
 */
export function westgard(z: readonly number[]): QcOutcome {
  const n = z.length;
  if (!n) return 'PASS';
  const last = z[n - 1]!;
  const tail = (k: number) => (n >= k ? z.slice(n - k) : null);
  const sameSide = (xs: readonly number[], limit: number) =>
    xs.every((x) => x > limit) || xs.every((x) => x < -limit);
  if (Math.abs(last) > 3) return 'REJECT_1_3S';
  const two = tail(2);
  if (two && sameSide(two, 2)) return 'REJECT_2_2S';
  if (two && Math.max(...two) > 2 && Math.min(...two) < -2) return 'REJECT_R_4S';
  const four = tail(4);
  if (four && sameSide(four, 1)) return 'REJECT_4_1S';
  const ten = tail(10);
  if (ten && sameSide(ten, 0)) return 'REJECT_10X';
  if (Math.abs(last) > 2) return 'WARN_1_2S';
  return 'PASS';
}
export const isQcReject = (o: QcOutcome) => o.startsWith('REJECT');

/** z = (value - mean) / sd, rounded to 3 decimals. */
export const zScore = (value: number, mean: number, sd: number) =>
  Math.round(((value - mean) / sd) * 1000) / 1000;

/** CLSI order of draw (spec W1): citrate → serum → heparin → EDTA → fluoride; non-blood containers after. */
export const DRAW_ORDER = [
  'CITRATE',
  'SST',
  'PLAIN',
  'HEPARIN',
  'EDTA',
  'FLUORIDE',
  'URINE_CUP',
  'STOOL_CUP',
  'STERILE',
  'OTHER',
] as const;
export type Container = (typeof DRAW_ORDER)[number];

export type TubeItem<T> = T & { container: Container; sampleType: string; department: string };

/**
 * Groups the tests of an order into tubes (spec W1 "as many tests per tube as fit"): one tube per container and
 * sample type, in the order of draw. The tube's department is that of its first test (routing; worklists go by the
 * department of each test).
 */
export function groupTubes<T>(items: readonly TubeItem<T>[]) {
  const tubes = new Map<
    string,
    { container: Container; sampleType: string; department: string; items: TubeItem<T>[] }
  >();
  for (const it of items) {
    const key = `${it.container}|${it.sampleType}`;
    const tube = tubes.get(key) ?? {
      container: it.container,
      sampleType: it.sampleType,
      department: it.department,
      items: [],
    };
    tube.items.push(it);
    tubes.set(key, tube);
  }
  return [...tubes.values()].sort(
    (a, b) => DRAW_ORDER.indexOf(a.container) - DRAW_ORDER.indexOf(b.container),
  );
}

/** "S" + YYMMDD + "-" + 5 digits, e.g. S261222-00412 (spec numbering; Code 128 on the label). */
export const sampleNo = (dayKey: string, n: number) => `S${dayKey}-${String(n).padStart(5, '0')}`;
export const aliquotNo = (parent: string, n: number) => `${parent}-A${n}`;

/** YYMMDD of `at` in India (the day the sample counter belongs to). */
export function dayKeyIST(at: Date): string {
  const p = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    year: '2-digit',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(at);
  const get = (t: string) => p.find((x) => x.type === t)!.value;
  return `${get('year')}${get('month')}${get('day')}`;
}

/** Whole minutes between two stage times (TAT); null while the later stage has not happened. */
export const minutesBetween = (from: Date | null, to: Date | null): number | null =>
  from && to ? Math.max(0, Math.round((to.getTime() - from.getTime()) / 60_000)) : null;

/**
 * Turnaround of an order item (spec "TAT computed"): receipt → report (the KPI), order → report, and whether the
 * receipt → report time is over the test's target for its priority (STAT / URGENT use the STAT target).
 */
export function turnaround(
  item: { createdAt: Date; receivedAt: Date | null; authorisedAt: Date | null },
  target: { priority: 'ROUTINE' | 'URGENT' | 'STAT'; tatStatMin: number; tatRoutineMin: number },
  now: Date = new Date(),
) {
  const targetMin = target.priority === 'ROUTINE' ? target.tatRoutineMin : target.tatStatMin;
  const receiptToReport = minutesBetween(item.receivedAt, item.authorisedAt);
  const running = item.receivedAt && !item.authorisedAt ? minutesBetween(item.receivedAt, now) : null;
  return {
    orderToReportMin: minutesBetween(item.createdAt, item.authorisedAt),
    receiptToReportMin: receiptToReport,
    targetMin,
    breached: (receiptToReport ?? running ?? 0) > targetMin,
  };
}

/** Rounds to the test's decimals (half away from zero). */
export function roundTo(v: number, decimals: number): number {
  const f = 10 ** decimals;
  return (Math.sign(v) * Math.round(Math.abs(v) * f + Number.EPSILON)) / f;
}

/** A malformed formula or a missing value (evalFormula returns null). */
class FormulaError extends Error {}

/**
 * Evaluates a formula test (e.g. LDL = "TC - HDL - TG / 5") over the results of the same order by test code.
 * Only numbers, test codes ([A-Z0-9_]), + - * / and brackets: no other code ever runs. Returns null when a code has
 * no value yet, the formula is malformed or it divides by zero.
 */
export function evalFormula(formula: string, values: ReadonlyMap<string, number>): number | null {
  const tokens = formula.match(/\s*([A-Za-z_][A-Za-z0-9_]*|\d+(?:\.\d+)?|[-+*/()])/g)?.map((t) => t.trim());
  if (!tokens || tokens.join('') !== formula.replace(/\s+/g, '')) return null;
  let i = 0;
  const peek = () => tokens[i];
  function primary(): number {
    const t = tokens![i++];
    if (t === undefined) throw new FormulaError();
    if (t === '(') {
      const v = expr();
      if (tokens![i++] !== ')') throw new FormulaError();
      return v;
    }
    if (t === '-') return -primary();
    if (/^\d/.test(t)) return Number(t);
    const v = values.get(t.toUpperCase());
    if (v === undefined) throw new FormulaError();
    return v;
  }
  function term(): number {
    let v = primary();
    while (peek() === '*' || peek() === '/') {
      const op = tokens![i++];
      const r = primary();
      if (op === '/' && r === 0) throw new FormulaError();
      v = op === '*' ? v * r : v / r;
    }
    return v;
  }
  function expr(): number {
    let v = term();
    while (peek() === '+' || peek() === '-') {
      const op = tokens![i++];
      const r = term();
      v = op === '+' ? v + r : v - r;
    }
    return v;
  }
  try {
    const v = expr();
    return i === tokens.length && Number.isFinite(v) ? v : null;
  } catch (e) {
    if (e instanceof FormulaError) return null;
    throw e;
  }
}

/** Test codes a formula uses. */
export const formulaCodes = (formula: string): string[] => [
  ...new Set((formula.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []).map((c) => c.toUpperCase())),
];
