import type { z } from 'zod';
import { audit } from '../../lib/audit.js';
import { configureSeries, formatNumber, peek } from '../../lib/numbering.js';
import { prisma, type Tx } from '../../lib/prisma.js';
import { financialYear } from '../../lib/time.js';
import { DEFAULT_PADDING, DOC_TYPES, DOC_TYPE_KEYS, type DocType } from './catalog.js';
import type { UpdateNumberingFormat } from './schemas.js';

type Meta = { actorId: string; ip?: string | null; requestId?: string | null };

async function formatOf(db: Tx, docType: DocType, at = new Date()) {
  const p = await peek(db, docType, at);
  const fy = financialYear(at).label;
  // Never configured: show the default it would get (the seed configures every type).
  const shown = p ?? {
    fy,
    prefix: DOC_TYPES[docType].prefix,
    padding: DEFAULT_PADDING,
    nextValue: 1,
    preview: formatNumber(DOC_TYPES[docType].prefix, fy, 1, DEFAULT_PADDING),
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
    await configureSeries(tx, { docType, prefix: DOC_TYPES[docType].prefix, padding: DEFAULT_PADDING });
    created++;
  }
  return created;
}
