import type { z } from 'zod';
import { audit } from '../../lib/audit.js';
import { configureSeries, formatNumber, peek } from '../../lib/numbering.js';
import { prisma, type Tx } from '../../lib/prisma.js';
import { financialYear } from '../../lib/time.js';
import { unprocessable } from '../../lib/errors.js';
import { DOC_TYPES, DOC_TYPE_KEYS, GST_DOC_TYPES, GST_NUMBER_MAX, type DocType } from './catalog.js';
import type { UpdateNumberingFormat } from './schemas.js';

type Meta = { actorId: string; ip?: string | null; requestId?: string | null };

async function formatOf(db: Tx, docType: DocType, at = new Date()) {
  const p = await peek(db, docType, at);
  const fy = financialYear(at).label;
  // Never configured: show the default it would get (the seed configures every type).
  const d = DOC_TYPES[docType];
  const shown = p ?? {
    fy,
    prefix: d.prefix,
    padding: d.padding,
    shortFy: d.shortFy,
    nextValue: 1,
    preview: formatNumber(d.prefix, fy, 1, d.padding, d.shortFy),
  };
  return { docType, label: DOC_TYPES[docType].label, ...shown };
}

export async function listFormats() {
  return Promise.all(DOC_TYPE_KEYS.map((t) => formatOf(prisma, t)));
}

/** Changes prefix / padding for the current financial year. The count is never reset or moved back. */
export async function updateFormat(
  docType: DocType,
  input: z.output<typeof UpdateNumberingFormat>,
  meta: Meta,
) {
  return prisma.$transaction(async (tx) => {
    const before = await formatOf(tx, docType);
    if (GST_DOC_TYPES.includes(docType)) {
      // the longest number this format can give in the year: the full padding (a larger count only adds digits)
      const yearChars = before.shortFy ? 5 : 7;
      const length = input.prefix.length + 1 + yearChars + 1 + input.padding;
      if (length > GST_NUMBER_MAX) {
        throw unprocessable(
          'NUMBER_TOO_LONG',
          `GST allows at most ${GST_NUMBER_MAX} characters in a bill number.`,
          [{ path: 'body.padding', message: `This format gives ${length} characters` }],
        );
      }
    }
    await configureSeries(tx, { docType, prefix: input.prefix, padding: input.padding });
    const after = await formatOf(tx, docType);
    await audit(tx, { ...meta, action: 'update', entity: 'number_format', entityId: docType, before, after });
    return after;
  });
}

/** Seed: every document type gets a series with the default prefix, unless it already has one. */
export async function ensureDefaultSeries(tx: Tx): Promise<number> {
  let created = 0;
  for (const docType of DOC_TYPE_KEYS) {
    if (await tx.numberSequence.findFirst({ where: { docType } })) continue;
    const d = DOC_TYPES[docType];
    await configureSeries(tx, { docType, prefix: d.prefix, padding: d.padding, shortFy: d.shortFy });
    created++;
  }
  return created;
}
