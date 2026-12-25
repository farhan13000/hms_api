// QR asset labels (spec M11 BR-16 "every asset gets a tag"): an A4 sheet of labels, 3 across, each with the hospital
// name, a QR code holding only the asset tag (scanned by `GET /assets/lookup?tag=`), the tag in large print, the
// device name, serial no. and criticality. Cut out and stick on the device.
import type { Content } from 'pdfmake/interfaces.js';
import { notFound } from '../../lib/errors.js';
import { mixed, renderPdf } from '../../lib/pdf.js';
import { prisma } from '../../lib/prisma.js';
import { getPublicHospital } from '../masters/service.js';

export type LabelAsset = { tag: string; name: string; serialNo: string | null; criticality: string };

const PER_ROW = 3;

function label(a: LabelAsset, hospital: string): Content {
  return {
    table: {
      widths: ['*'],
      body: [
        [
          {
            stack: [
              { text: mixed(hospital), bold: true, fontSize: 7, alignment: 'center' },
              { qr: a.tag, fit: 90, alignment: 'center', margin: [0, 4, 0, 4] },
              { text: a.tag, bold: true, fontSize: 11, alignment: 'center' },
              { text: mixed(a.name), fontSize: 8, alignment: 'center' },
              {
                text: [a.serialNo ? `S/N ${a.serialNo}` : null, a.criticality].filter(Boolean).join(' · '),
                fontSize: 7,
                alignment: 'center',
                color: '#555555',
              },
            ],
            margin: [4, 6, 4, 6],
          },
        ],
      ],
    },
    layout: { hLineColor: () => '#999999', vLineColor: () => '#999999' },
  };
}

/** Lays the labels out 3 per row; the last row is padded with empty cells. */
export function labelRows(assets: readonly LabelAsset[], hospital: string): Content[][] {
  const rows: Content[][] = [];
  for (let k = 0; k < assets.length; k += PER_ROW) {
    const row: Content[] = assets.slice(k, k + PER_ROW).map((a) => label(a, hospital));
    while (row.length < PER_ROW) row.push({ text: '' });
    rows.push(row);
  }
  return rows;
}

export function renderLabels(assets: readonly LabelAsset[], hospital: string): Promise<Buffer> {
  return renderPdf({
    pageSize: 'A4',
    pageMargins: [24, 24, 24, 24],
    info: { title: 'Asset labels' },
    content: [
      {
        table: { widths: ['*', '*', '*'], body: labelRows(assets, hospital), dontBreakRows: true },
        layout: { defaultBorder: false, paddingLeft: () => 4, paddingRight: () => 4, paddingBottom: () => 8 },
      },
    ],
  });
}

/** Labels for the given assets, in the order asked (404 ASSET_NOT_FOUND when any is missing). */
export async function labelsPdf(ids: readonly string[]): Promise<Buffer> {
  const [rows, hospital] = await Promise.all([
    prisma.assetsAsset.findMany({
      where: { id: { in: [...ids] } },
      select: { id: true, tag: true, name: true, serialNo: true, criticality: true },
    }),
    getPublicHospital(),
  ]);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const assets = ids.map((id) => {
    const a = byId.get(id);
    if (!a) throw notFound('ASSET_NOT_FOUND', 'Asset not found.');
    return a;
  });
  return renderLabels(assets, hospital.name ?? 'Hospital');
}
