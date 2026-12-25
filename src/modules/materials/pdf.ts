// Printed purchase order (A4, spec M11 W5 "PO print"): hospital header, vendor with GSTIN, delivery store, lines with
// HSN, rate, GST and amount, totals in words, payment terms, approver. Money with "₹" (Noto Sans has it).
import type { Content, TableCell } from 'pdfmake/interfaces.js';
import { amountInWords, formatRupees } from '../../lib/money.js';
import { mixed, renderPdf } from '../../lib/pdf.js';
import { formatDateIST, formatDateTimeIST } from '../../lib/time.js';
import { header, kv } from '../billing/pdf.js';
import { hospitalForPrint } from '../masters/service.js';
import { getVendor } from '../stock/master.js';
import { getPo } from './service.js';

const rs = (paise: number) => formatRupees(paise);
const right = (text: string): TableCell => ({ text, alignment: 'right' });
const pct = (bp: number) => `${(bp / 100).toFixed(2).replace(/\.?0+$/, '')}%`;
const dmy = (iso: string) => formatDateIST(new Date(`${iso}T00:00:00+05:30`));

type Po = Awaited<ReturnType<typeof getPo>>;
export type PoPrint = {
  hospital: Awaited<ReturnType<typeof hospitalForPrint>>;
  po: Pick<
    Po,
    | 'poNo'
    | 'version'
    | 'type'
    | 'status'
    | 'store'
    | 'paymentTermsDays'
    | 'deliveryBy'
    | 'taxable'
    | 'gst'
    | 'total'
    | 'note'
    | 'createdAt'
    | 'approvedBy'
    | 'approvedAt'
  > & {
    lines: Pick<
      Po['lines'][number],
      'lineNo' | 'item' | 'qty' | 'rate' | 'gstRateBp' | 'taxable' | 'gst' | 'amount'
    >[];
  };
  vendor: {
    name: string;
    gstin: string | null;
    address: string | null;
    phone: string | null;
    email: string | null;
  };
};

/** The title says when the paper is not a valid order (a draft or a cancelled PO). */
export function poTitle(status: string, version: number): string {
  const base = version > 1 ? `PURCHASE ORDER (Amendment ${version - 1})` : 'PURCHASE ORDER';
  if (status === 'DRAFT') return `${base} · DRAFT, NOT APPROVED`;
  if (status === 'CANCELLED') return `${base} · CANCELLED`;
  return base;
}

export function renderPo(d: PoPrint): Promise<Buffer> {
  const { po, vendor, hospital } = d;
  const rows: TableCell[][] = [
    ['#', 'Item', 'Unit', 'Qty', 'Rate', 'Taxable', 'GST', 'Amount'].map((h) => ({
      text: h,
      bold: true,
      fillColor: '#EEEEEE',
    })),
    ...po.lines.map((l): TableCell[] => [
      String(l.lineNo),
      { text: mixed(`${l.item.name} (${l.item.code})`) },
      l.item.unit,
      right(String(l.qty)),
      right(rs(l.rate)),
      right(rs(l.taxable)),
      right(`${rs(l.gst)} (${pct(l.gstRateBp)})`),
      right(rs(l.amount)),
    ]),
  ];
  const content: Content[] = [
    ...header(hospital),
    {
      text: poTitle(po.status, po.version),
      bold: true,
      fontSize: 12,
      alignment: 'center',
      margin: [0, 8, 0, 6],
    },
    {
      columns: [
        kv([
          ['To', vendor.name],
          ['GSTIN', vendor.gstin ?? '-'],
          ...(vendor.address ? ([['Address', vendor.address]] as [string, string][]) : []),
          ...([vendor.phone, vendor.email].some(Boolean)
            ? ([['Contact', [vendor.phone, vendor.email].filter(Boolean).join(' · ')]] as [string, string][])
            : []),
        ]),
        kv([
          ['PO No', po.poNo],
          ['Date', formatDateTimeIST(new Date(po.approvedAt ?? po.createdAt))],
          ['Deliver to', po.store.name],
          ['Deliver by', po.deliveryBy ? dmy(po.deliveryBy) : '-'],
          ['Payment', `${po.paymentTermsDays} days from invoice`],
        ]),
      ],
      columnGap: 20,
      margin: [0, 0, 0, 8],
    },
    {
      table: { headerRows: 1, widths: [14, '*', 34, 30, 52, 58, 70, 60], body: rows },
      layout: 'lightHorizontalLines',
      fontSize: 8,
    },
    {
      table: {
        widths: ['*', 'auto'],
        body: [
          [right('Taxable value'), right(rs(po.taxable))],
          [right('GST'), right(rs(po.gst))],
          [
            { text: 'Total', bold: true, alignment: 'right' },
            { text: rs(po.total), bold: true, alignment: 'right' },
          ],
        ],
      },
      layout: 'noBorders',
      margin: [0, 6, 0, 0],
    },
    { text: `Amount in words: ${amountInWords(po.total)}`, italics: true, margin: [0, 6, 0, 0] },
    ...(po.note ? [{ text: mixed(`Note: ${po.note}`), margin: [0, 6, 0, 0] } as Content] : []),
    {
      ul: [
        'Please quote the PO number on the invoice and the delivery challan.',
        'Goods are accepted after inspection; batch, expiry and serial numbers must be on the challan where they apply.',
        'Rates are firm; GST as shown. Invoices that do not match this order and the receipt are not paid.',
      ],
      fontSize: 7,
      margin: [0, 10, 0, 0],
    },
    {
      columns: [
        { text: '' },
        {
          stack: [
            { text: po.approvedBy ? mixed(`Approved by ${po.approvedBy.name}`) : 'Not approved', bold: true },
            { text: 'Authorised signatory', fontSize: 8, color: '#555555' },
          ],
          alignment: 'right',
        },
      ],
      margin: [0, 24, 0, 0],
    },
  ];
  return renderPdf({
    pageSize: 'A4',
    pageMargins: [30, 30, 30, 30],
    info: { title: `Purchase order ${po.poNo}` },
    content,
  });
}

/** The PO as an A4 PDF; drafts and cancelled POs say so in the title. */
export async function poPdf(id: string): Promise<{ name: string; pdf: Buffer }> {
  const po = await getPo(id);
  const [hospital, vendor] = await Promise.all([hospitalForPrint(), getVendor(po.vendor.id)]);
  const pdf = await renderPo({ hospital, po, vendor });
  return { name: po.poNo, pdf };
}
