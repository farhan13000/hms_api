// Printed bill (A4) and payment receipt (paper from the setting billing.receiptPaperSize), spec W1.
// Money with "₹" (Noto Sans has it); names through mixed() so Hindi and English names both print.
import type { Content, ContentTable, PageSize, TableCell } from 'pdfmake/interfaces.js';
import { conflict } from '../../lib/errors.js';
import { amountInWords, formatRupees, splitEvenly } from '../../lib/money.js';
import { mixed, mixedText, renderPdf } from '../../lib/pdf.js';
import { formatDateTimeIST } from '../../lib/time.js';
import { hospitalForPrint } from '../masters/service.js';
import { patientBriefs } from '../patient/service.js';
import { getAppSetting } from '../settings/service.js';
import { getInvoice, receiptData } from './service.js';

const rs = (paise: number) => formatRupees(paise);
const right = (text: string): TableCell => ({ text, alignment: 'right' });
const pct = (bp: number) => `${(bp / 100).toFixed(2).replace(/\.?0+$/, '')}%`;
const GENDER: Record<string, string> = { M: 'M', F: 'F', OTHER: 'Other', UNKNOWN: '-' };

type Hospital = Awaited<ReturnType<typeof hospitalForPrint>>;
export function header(h: Hospital, compact = false): Content[] {
  const contact = [h.phone && `Ph: ${h.phone}`, h.email].filter(Boolean).join(' · ');
  const ids = [h.gstin && `GSTIN: ${h.gstin}`, h.registrationNo && `Reg. No: ${h.registrationNo}`]
    .filter(Boolean)
    .join(' · ');
  return [
    mixedText(h.name, { bold: true, fontSize: compact ? 11 : 15, alignment: 'center' }),
    ...(h.address ? [mixedText(h.address, { alignment: 'center', fontSize: compact ? 7 : 8 })] : []),
    ...(contact ? [{ text: contact, alignment: 'center', fontSize: compact ? 7 : 8 } as Content] : []),
    ...(ids ? [{ text: ids, alignment: 'center', fontSize: compact ? 7 : 8, bold: true } as Content] : []),
  ];
}

export const kv = (rows: [string, string | Content][]): ContentTable => ({
  table: {
    widths: ['auto', '*'],
    body: rows.map(([k, v]) => [
      { text: k, color: '#555555' },
      typeof v === 'string' ? { text: mixed(v) } : v,
    ]),
  },
  layout: 'noBorders',
});

/** GST per rate, split equally into CGST and SGST (intra-state); the odd paisa goes to CGST. */
function taxSummary(lines: { gstRateBp: number; taxable: number; gst: number }[]) {
  const byRate = new Map<number, { taxable: number; gst: number }>();
  for (const l of lines) {
    if (!l.gstRateBp) continue;
    const r = byRate.get(l.gstRateBp) ?? { taxable: 0, gst: 0 };
    r.taxable += l.taxable;
    r.gst += l.gst;
    byRate.set(l.gstRateBp, r);
  }
  return [...byRate.entries()]
    .sort(([a], [b]) => a - b)
    .map(([bp, r]) => {
      const [cgst, sgst] = splitEvenly(r.gst, 2) as [number, number];
      return { bp, ...r, cgst, sgst };
    });
}

/** The bill as an A4 PDF. Only final (or cancelled) bills: a draft is not a document yet. */
export async function invoicePdf(id: string): Promise<{ name: string; pdf: Buffer }> {
  const inv = await getInvoice(id);
  if (!inv.invoiceNo) throw conflict('INVOICE_NOT_FINAL', 'Finalize the bill before printing it.');
  const [hospital, footer, patients] = await Promise.all([
    hospitalForPrint(),
    getAppSetting('billing.billFooterText'),
    patientBriefs(inv.patient ? [inv.patient.id] : []),
  ]);
  const p = inv.patient ? patients.get(inv.patient.id) : undefined;
  const pdf = await renderInvoice({ inv, patient: p, hospital, footer });
  return { name: `bill-${inv.invoiceNo}`, pdf };
}

type InvoiceForPrint = Awaited<ReturnType<typeof getInvoice>>;
type PatientForPrint = { fullName: string; ageYears: number; gender: string } | undefined;

/** The bill layout from plain data (no database), so it can also be rendered from sample data. */
export async function renderInvoice(d: {
  inv: InvoiceForPrint;
  patient: PatientForPrint;
  hospital: Hospital;
  footer: string;
}): Promise<Buffer> {
  const { inv, hospital, footer } = d;
  const p = d.patient;
  const t = inv.totals;
  const taxes = taxSummary(inv.lines);
  const title = taxes.length ? 'TAX INVOICE' : 'BILL OF SUPPLY';
  // a pharmacy bill's rates include GST; taxable and GST are worked back out of each amount
  const inclusive = inv.kind === 'PHARMACY';

  const lineRows: TableCell[][] = [
    [
      '#',
      'Description',
      'HSN/SAC',
      'Qty',
      inclusive ? 'Rate (incl. GST)' : 'Rate',
      'Discount',
      'Taxable',
      'GST',
      'Amount',
    ].map((h) => ({
      text: h,
      bold: true,
      fillColor: '#EEEEEE',
    })),
    ...inv.lines.map((l, k): TableCell[] => [
      String(k + 1),
      { text: mixed(l.description) },
      l.hsnSac ?? '',
      right(String(l.qty)),
      right(rs(l.rate)),
      right(l.discount ? rs(l.discount) : ''),
      right(rs(l.taxable)),
      right(l.gstRateBp ? `${rs(l.gst)} (${pct(l.gstRateBp)})` : 'Exempt'),
      right(rs(l.amount)),
    ]),
  ];
  const totalRows: [string, number, boolean?][] = [
    [inclusive ? 'Total (GST included)' : 'Gross', t.gross],
    ...(t.discount ? ([['Discount', -t.discount]] as [string, number][]) : []),
    ['Taxable value', t.taxable],
    ...(t.gst ? ([['GST', t.gst]] as [string, number][]) : []),
    ...(t.roundOff ? ([['Round off', t.roundOff]] as [string, number][]) : []),
    ['Net payable', t.net, true],
    ['Paid', t.paid],
    ...(t.refunded ? ([['Refunded', -t.refunded]] as [string, number][]) : []),
    ...(t.credited ? ([['Returns credited', -t.credited]] as [string, number][]) : []),
    ...(t.payerShare ? ([['Insurance / scheme pays', -t.payerShare]] as [string, number][]) : []),
    ['Balance due', t.due, true],
  ];

  const content: Content[] = [
    ...header(hospital),
    { text: title, bold: true, fontSize: 12, alignment: 'center', margin: [0, 8, 0, 6] },
    {
      columns: [
        kv([
          ['Patient', p ? p.fullName : (inv.patient?.fullName ?? inv.customer?.name ?? '-')],
          ['UHID', inv.patient?.uhid ?? '-'],
          ['Age / Sex', p ? `${p.ageYears} Y / ${GENDER[p.gender] ?? p.gender}` : '-'],
        ]),
        kv([
          ['Bill No', inv.invoiceNo ?? '-'],
          ['Date', inv.finalizedAt ? formatDateTimeIST(new Date(inv.finalizedAt)) : '-'],
          ['Payer', inv.payerType?.name ?? '-'],
        ]),
      ],
      columnGap: 20,
      margin: [0, 0, 0, 8],
    },
    {
      table: { headerRows: 1, widths: [14, '*', 42, 22, 50, 45, 52, 62, 56], body: lineRows },
      layout: 'lightHorizontalLines',
      fontSize: 8,
    },
    {
      columns: [
        {
          width: '*',
          stack: [
            ...(taxes.length
              ? [
                  { text: 'Tax summary', bold: true, margin: [0, 10, 0, 2] } as Content,
                  {
                    table: {
                      widths: ['auto', 'auto', 'auto', 'auto', 'auto'],
                      body: [
                        ['GST rate', 'Taxable', 'CGST', 'SGST', 'Total GST'].map((h) => ({
                          text: h,
                          bold: true,
                        })),
                        ...taxes.map((x) => [
                          pct(x.bp),
                          rs(x.taxable),
                          `${rs(x.cgst)} (${pct(x.bp / 2)})`,
                          `${rs(x.sgst)} (${pct(x.bp / 2)})`,
                          rs(x.gst),
                        ]),
                      ],
                    },
                    layout: 'lightHorizontalLines',
                    fontSize: 8,
                  } as Content,
                ]
              : []),
            { text: `Amount in words: ${amountInWords(t.net)}`, italics: true, margin: [0, 10, 0, 0] },
            ...(inv.payments.length
              ? [
                  {
                    text: `Receipts: ${inv.payments
                      .map((x) => `${x.receiptNo} (${x.mode} ${rs(x.amount)})`)
                      .join(', ')}`,
                    fontSize: 8,
                    margin: [0, 6, 0, 0],
                  } as Content,
                ]
              : []),
          ],
        },
        {
          width: 190,
          table: {
            widths: ['*', 'auto'],
            body: totalRows.map(([k, v, strong]) => [
              { text: k, bold: !!strong },
              { text: rs(v), bold: !!strong, alignment: 'right' },
            ]),
          },
          layout: 'noBorders',
          margin: [0, 8, 0, 0],
        },
      ],
      columnGap: 16,
    },
    ...(inv.discount
      ? [
          {
            text: `Discount reason: ${inv.discount.reason}${inv.discount.note ? ` (${inv.discount.note})` : ''}`,
            fontSize: 8,
            margin: [0, 6, 0, 0],
          } as Content,
        ]
      : []),
    ...(inv.status === 'CANCELLED'
      ? [
          {
            text: `CANCELLED${inv.creditNote ? ` · Credit note ${inv.creditNote.creditNoteNo}` : ''}: ${inv.cancelReason ?? ''}`,
            bold: true,
            color: '#B4442E',
            margin: [0, 8, 0, 0],
          } as Content,
        ]
      : []),
    { text: footer, alignment: 'center', margin: [0, 18, 0, 0] },
    {
      text: 'This is a computer-generated bill.',
      alignment: 'center',
      fontSize: 7,
      color: '#777777',
      margin: [0, 4, 0, 0],
    },
  ];

  return renderPdf({
    pageSize: 'A4',
    pageMargins: [28, 28, 28, 36],
    info: { title: `Bill ${inv.invoiceNo ?? ''}` },
    ...(inv.status === 'CANCELLED'
      ? { watermark: { text: 'CANCELLED', color: '#B4442E', opacity: 0.15, bold: true } }
      : {}),
    content,
  });
}

// 80 mm thermal roll: 80 mm = 226.77 pt wide; the height grows with the content.
const PAPER: Record<
  'A4' | 'A5' | 'THERMAL_80MM',
  { size: PageSize; margins: [number, number, number, number] }
> = {
  A4: { size: 'A4', margins: [40, 40, 40, 40] },
  A5: { size: 'A5', margins: [28, 28, 28, 28] },
  THERMAL_80MM: { size: { width: 226.77, height: 'auto' }, margins: [8, 8, 8, 8] },
};

/** The receipt for one payment. */
export async function receiptPdf(paymentId: string): Promise<{ name: string; pdf: Buffer }> {
  const { payment, invoice, deposit } = await receiptData(paymentId);
  const [hospital, footer, paper] = await Promise.all([
    hospitalForPrint(),
    getAppSetting('billing.billFooterText'),
    getAppSetting('billing.receiptPaperSize'),
  ]);
  const compact = paper === 'THERMAL_80MM';
  const { size, margins } = PAPER[paper];
  const pdf = await renderPdf({
    pageSize: size,
    pageMargins: margins,
    info: { title: `Receipt ${payment.receiptNo}` },
    defaultStyle: { fontSize: compact ? 8 : 10 },
    content: [
      ...header(hospital, compact),
      {
        text: deposit ? 'DEPOSIT RECEIPT' : 'PAYMENT RECEIPT',
        bold: true,
        alignment: 'center',
        margin: [0, 6, 0, 4],
      },
      kv([
        ['Receipt No', payment.receiptNo],
        ['Date', formatDateTimeIST(new Date(payment.receivedAt))],
        [
          'Patient',
          deposit?.patient?.fullName ?? invoice?.patient?.fullName ?? invoice?.customer?.name ?? '-',
        ],
        ['UHID', deposit?.patient?.uhid ?? invoice?.patient?.uhid ?? '-'],
        deposit ? ['IP No', deposit.ipNo] : ['Bill No', invoice?.invoiceNo ?? '-'],
        ['Mode', payment.reference ? `${payment.mode} (${payment.reference})` : payment.mode],
      ]),
      {
        text: `Amount received: ${rs(payment.amount)}`,
        bold: true,
        fontSize: compact ? 10 : 13,
        margin: [0, 6, 0, 2],
      },
      { text: amountInWords(payment.amount), italics: true },
      invoice
        ? {
            text: `Bill ${rs(invoice.totals.net)} · Paid ${rs(invoice.totals.paid)} · Due ${rs(invoice.totals.due)}`,
            margin: [0, 6, 0, 0],
            fontSize: compact ? 7 : 9,
          }
        : {
            text: 'Advance deposit, adjusted against the final inpatient bill.',
            margin: [0, 6, 0, 0],
            fontSize: compact ? 7 : 9,
          },
      { text: footer, alignment: 'center', margin: [0, 10, 0, 0], fontSize: compact ? 7 : 9 },
    ],
  });
  return { name: `receipt-${payment.receiptNo}`, pdf };
}
