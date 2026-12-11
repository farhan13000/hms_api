import { conflict } from './errors.js';
import { newId } from './ids.js';
import type { Tx } from './prisma.js';
import { financialYear } from './time.js';

type SeqRow = { id: string; prefix: string; padding: number; next_value: number; short_fy: boolean };

/**
 * "INV" + "2026-27" + 123 (padding 6) → "INV/2026-27/000123".
 * shortFy prints the year as "26-27": bills use it, because a GST invoice number may have at most 16 characters
 * ("OP/26-27/0091843").
 */
export const formatNumber = (
  prefix: string,
  fy: string,
  value: number,
  padding: number,
  shortFy = false,
): string => `${prefix}/${shortFy ? fy.slice(2) : fy}/${String(value).padStart(padding, '0')}`;

const lockRow = (tx: Tx, docType: string, fy: string) => tx.$queryRaw<SeqRow[]>`
  SELECT id::text AS id, prefix, padding, next_value, short_fy
  FROM core_number_sequences
  WHERE doc_type = ${docType} AND fy = ${fy}
  FOR UPDATE`;

/**
 * The next human document number (UHID, bill no., receipt no.) for `docType`, e.g. "INV/2026-27/000123".
 *
 * Gapless and safe under concurrency: it MUST run inside the caller's transaction. `SELECT ... FOR UPDATE`
 * locks the series row, so a second caller waits until the first transaction commits (number used) or rolls
 * back (number released, no gap). Each financial year (April to March, IST) has its own series starting at 1;
 * the first call in a new year copies the prefix and padding from the previous year.
 *
 *   await prisma.$transaction(async (tx) => {
 *     const invoiceNo = await next(tx, 'INVOICE');
 *     await tx.billingInvoice.create({ data: { invoiceNo, ... } });
 *   });
 */
export async function next(tx: Tx, docType: string, at: Date = new Date()): Promise<string> {
  const fy = financialYear(at).label;
  let rows = await lockRow(tx, docType, fy);

  if (rows.length === 0) {
    const previous = await tx.numberSequence.findFirst({ where: { docType }, orderBy: { fy: 'desc' } });
    if (!previous) {
      throw conflict('NUMBER_SERIES_NOT_CONFIGURED', `No number series is set up for "${docType}".`);
    }
    // Several callers may reach this at the same moment on 1 April: ON CONFLICT lets exactly one insert win.
    await tx.$executeRaw`
      INSERT INTO core_number_sequences (id, doc_type, fy, prefix, padding, next_value, short_fy)
      VALUES (${newId()}::uuid, ${docType}, ${fy}, ${previous.prefix}, ${previous.padding}, 1, ${previous.shortFy})
      ON CONFLICT (doc_type, fy) DO NOTHING`;
    rows = await lockRow(tx, docType, fy);
  }

  const row = rows[0];
  if (!row) throw conflict('NUMBER_SERIES_NOT_CONFIGURED', `No number series is set up for "${docType}".`);
  await tx.$executeRaw`UPDATE core_number_sequences SET next_value = next_value + 1 WHERE id = ${row.id}::uuid`;
  return formatNumber(row.prefix, fy, row.next_value, row.padding, row.short_fy);
}

/**
 * Sets up (or changes the prefix / padding of) the series for `docType` in the financial year of `at`.
 * Used by the numbering-format settings (A04) and the seed. Never moves nextValue backwards.
 */
export async function configureSeries(
  tx: Tx,
  input: { docType: string; prefix: string; padding?: number; shortFy?: boolean; at?: Date },
): Promise<void> {
  const fy = financialYear(input.at ?? new Date()).label;
  const padding = input.padding ?? 6;
  // shortFy left out keeps what the series already has (the format screen changes only prefix and padding)
  const shortFy = input.shortFy === undefined ? {} : { shortFy: input.shortFy };
  await tx.numberSequence.upsert({
    where: { docType_fy: { docType: input.docType, fy } },
    create: { docType: input.docType, fy, prefix: input.prefix, padding, ...shortFy },
    update: { prefix: input.prefix, padding, ...shortFy },
  });
}

/**
 * What the next number of `docType` will look like in the financial year of `at`, without taking it
 * (no lock, nothing written). For the numbering-format screen. A new year that has no row yet starts at 1
 * with the latest prefix / padding, exactly as next() would. null = never configured.
 */
export async function peek(
  db: Tx,
  docType: string,
  at: Date = new Date(),
): Promise<{
  fy: string;
  prefix: string;
  padding: number;
  shortFy: boolean;
  nextValue: number;
  preview: string;
} | null> {
  const fy = financialYear(at).label;
  const current = await db.numberSequence.findUnique({ where: { docType_fy: { docType, fy } } });
  const row = current ?? (await db.numberSequence.findFirst({ where: { docType }, orderBy: { fy: 'desc' } }));
  if (!row) return null;
  const nextValue = current ? current.nextValue : 1;
  return {
    fy,
    prefix: row.prefix,
    padding: row.padding,
    shortFy: row.shortFy,
    nextValue,
    preview: formatNumber(row.prefix, fy, nextValue, row.padding, row.shortFy),
  };
}
