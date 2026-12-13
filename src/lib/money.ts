// Money is always an integer number of paise (₹1 = 100 paise). Never floats, never rupees with decimals in
// calculations. The DB stores paise as BigInt; the API sends paise as a JSON number. These helpers keep every
// calculation in whole paise and round in exactly one documented way.

/** Throws unless `value` is a whole number of paise that JavaScript can represent exactly. */
export function assertPaise(value: number, label = 'amount'): number {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`${label} must be a whole number of paise, got ${value}`);
  }
  return value;
}

/** Converts a DB BigInt (or a number) to paise, refusing values beyond Number.MAX_SAFE_INTEGER. */
export function toPaise(value: bigint | number): number {
  const n = typeof value === 'bigint' ? Number(value) : value;
  if (typeof value === 'bigint' && BigInt(n) !== value) throw new RangeError(`${value} paise is too large`);
  return assertPaise(n);
}

/** Sum of amounts in paise. */
export function sum(amounts: readonly number[]): number {
  let total = 0;
  for (const a of amounts) total += assertPaise(a);
  return assertPaise(total, 'sum');
}

/**
 * The ONE rounding rule: round half away from zero ("round half up" for positive amounts), applied once,
 * to whole paise. 12.5 → 13, -12.5 → -13, 12.49 → 12. Works on BigInt so large amounts stay exact.
 */
function divideRoundHalfUp(numerator: bigint, denominator: bigint): bigint {
  const negative = numerator < 0n !== denominator < 0n;
  const n = numerator < 0n ? -numerator : numerator;
  const d = denominator < 0n ? -denominator : denominator;
  const q = (n * 2n + d) / (2n * d); // floor((n/d) + 0.5)
  return negative ? -q : q;
}

/** A percentage rate as basis points (18 → 1800, 2.5 → 250). At most 2 decimals, e.g. 12.25%. */
export function rateToBasisPoints(ratePercent: number): number {
  const bp = Math.round(ratePercent * 100);
  if (!Number.isFinite(ratePercent) || Math.abs(bp - ratePercent * 100) > 1e-6) {
    throw new RangeError(`rate must have at most 2 decimals, got ${ratePercent}`);
  }
  return bp;
}

/**
 * `ratePercent`% of `amount` paise, rounded half up to whole paise.
 *   percentage(10_000, 18)  → 1800   (18% of ₹100 = ₹18.00)
 *   percentage(1_005, 5)    → 50     (50.25 paise → 50)
 *   percentage(1_010, 5)    → 51     (50.5 paise → 51)
 * GST per line: percentage(lineAmount, gstRate), then split CGST/SGST from that result.
 */
export function percentage(amount: number, ratePercent: number): number {
  assertPaise(amount);
  const bp = BigInt(rateToBasisPoints(ratePercent));
  return Number(divideRoundHalfUp(BigInt(amount) * bp, 10_000n));
}

/**
 * `bp` basis points of `amount` paise, rounded half up: percentageBp(10_000, 1800) → 1800 (18 % of ₹100).
 * GST of a line (billing, GRN lines) uses this; rates are stored as basis points, so no float ever appears.
 */
export function percentageBp(amount: number, bp: number): number {
  assertPaise(amount);
  if (!Number.isInteger(bp)) throw new RangeError(`basis points must be whole, got ${bp}`);
  return Number(divideRoundHalfUp(BigInt(amount) * BigInt(bp), 10_000n));
}

/** Splits `amount` into n parts that differ by at most 1 paisa and add up exactly (earlier parts get extra). */
export function splitEvenly(amount: number, parts: number): number[] {
  assertPaise(amount);
  if (!Number.isInteger(parts) || parts < 1) throw new RangeError('parts must be a positive integer');
  const sign = amount < 0 ? -1 : 1;
  const abs = Math.abs(amount);
  const base = Math.floor(abs / parts);
  const extra = abs % parts;
  return Array.from({ length: parts }, (_, i) => sign * (base + (i < extra ? 1 : 0)));
}

/** Groups digits the Indian way: 1234567 → "12,34,567". */
function groupIndian(digits: string): string {
  if (digits.length <= 3) return digits;
  const last3 = digits.slice(-3);
  const rest = digits.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',');
  return `${rest},${last3}`;
}

/**
 * Display / PDF string: formatRupees(12345650) → "₹1,23,456.50"; negative → "-₹1,234.00".
 * Pass { symbol: 'Rs.' } for PDF fonts that have no ₹ glyph ("Rs. 1,23,456.50").
 */
export function formatRupees(amount: number, opts: { symbol?: '₹' | 'Rs.' | '' } = {}): string {
  assertPaise(amount);
  const symbol = opts.symbol ?? '₹';
  const abs = Math.abs(amount);
  const rupees = groupIndian(String(Math.floor(abs / 100)));
  const paise = String(abs % 100).padStart(2, '0');
  const sep = symbol === 'Rs.' ? ' ' : '';
  return `${amount < 0 ? '-' : ''}${symbol}${sep}${rupees}.${paise}`;
}

/** Parses a typed rupee amount ("1,234.5", "₹ 99", "0.75") into paise. Rejects more than 2 decimals. */
export function parseRupees(input: string): number {
  const cleaned = input.replace(/[₹,\s]/g, '').replace(/^Rs\.?/i, '');
  const m = /^(-)?(\d+)(?:\.(\d{1,2}))?$/.exec(cleaned);
  if (!m) throw new RangeError(`"${input}" is not a rupee amount`);
  const [, minus, whole = '0', frac = ''] = m;
  const paise = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  return assertPaise(minus ? -paise : paise);
}

const ONES = [
  '',
  'One',
  'Two',
  'Three',
  'Four',
  'Five',
  'Six',
  'Seven',
  'Eight',
  'Nine',
  'Ten',
  'Eleven',
  'Twelve',
  'Thirteen',
  'Fourteen',
  'Fifteen',
  'Sixteen',
  'Seventeen',
  'Eighteen',
  'Nineteen',
];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

function below100(n: number): string {
  if (n < 20) return ONES[n] ?? '';
  const t = TENS[Math.floor(n / 10)] ?? '';
  const o = ONES[n % 10] ?? '';
  return o ? `${t} ${o}` : t;
}

function below1000(n: number): string {
  const h = Math.floor(n / 100);
  const r = n % 100;
  return [h ? `${ONES[h]} Hundred` : '', r ? below100(r) : ''].filter(Boolean).join(' ');
}

/** Whole number in Indian words: 12345678 → "One Crore Twenty Three Lakh Forty Five Thousand Six Hundred Seventy Eight". */
export function numberToIndianWords(n: number): string {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError(`cannot spell ${n}`);
  if (n === 0) return 'Zero';
  const crore = Math.floor(n / 10_000_000);
  const lakh = Math.floor((n % 10_000_000) / 100_000);
  const thousand = Math.floor((n % 100_000) / 1000);
  const rest = n % 1000;
  return [
    crore ? `${numberToIndianWords(crore)} Crore` : '',
    lakh ? `${below100(lakh)} Lakh` : '',
    thousand ? `${below100(thousand)} Thousand` : '',
    rest ? below1000(rest) : '',
  ]
    .filter(Boolean)
    .join(' ');
}

/**
 * Amount in words for bills and receipts:
 *   amountInWords(12345650) → "One Lakh Twenty Three Thousand Four Hundred Fifty Six Rupees and Fifty Paise Only"
 *   amountInWords(100)      → "One Rupee Only"
 *   amountInWords(75)       → "Seventy Five Paise Only"
 */
export function amountInWords(amount: number): string {
  assertPaise(amount);
  const abs = Math.abs(amount);
  const rupees = Math.floor(abs / 100);
  const paise = abs % 100;
  const parts: string[] = [];
  if (rupees > 0 || paise === 0)
    parts.push(`${numberToIndianWords(rupees)} ${rupees === 1 ? 'Rupee' : 'Rupees'}`);
  if (paise > 0) parts.push(`${numberToIndianWords(paise)} ${paise === 1 ? 'Paisa' : 'Paise'}`);
  return `${amount < 0 ? 'Minus ' : ''}${parts.join(' and ')} Only`;
}
