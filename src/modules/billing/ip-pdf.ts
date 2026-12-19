// The interim bill (spec F4 / W3 "print interim bill"): A4, the running bill grouped by where the charges came
// from, the package and the deposits. Not a tax invoice: it has no number, and the final bill replaces it.
import type { TableCell } from 'pdfmake/interfaces.js';
import { formatRupees } from '../../lib/money.js';
import { mixed, renderPdf } from '../../lib/pdf.js';
import { formatDateTimeIST } from '../../lib/time.js';
import { hospitalForPrint } from '../masters/service.js';
import { getAppSetting } from '../settings/service.js';
import { interimBill } from './ip-service.js';
import { header, kv } from './pdf.js';
import type { Meta } from './service.js';

const rs = (paise: number) => formatRupees(paise);
const right = (text: string): TableCell => ({ text, alignment: 'right' });
/** Group names on paper (the API sends the source code; the web app translates it itself). */
const GROUP: Record<string, string> = {
  IPD_DAILY: 'Room and nursing',
  IPD_VISIT: 'Doctor visits',
  PHARMACY_IP: 'Medicines',
  PACKAGE: 'Package',
  IP_MANUAL: 'Services',
};

export async function interimBillPdf(id: string, meta: Meta): Promise<{ name: string; pdf: Buffer }> {
  const [bill, hospital, footer] = await Promise.all([
    interimBill(id, meta),
    hospitalForPrint(),
    getAppSetting('billing.billFooterText'),
  ]);
  const a = bill.account;
  const s = a.summary;
  const rows: TableCell[][] = [
    ['Description', 'Qty', 'Rate', 'In package', 'Amount'].map((h) => ({
      text: h,
      bold: true,
      fillColor: '#EEEEEE',
    })),
  ];
  for (const g of a.groups) {
    rows.push([
      { text: GROUP[g.group] ?? g.group, bold: true, colSpan: 4 },
      '',
      '',
      '',
      right(rs(g.amount - g.included)),
    ]);
    for (const l of bill.lines.filter((x) => x.group === g.group)) {
      rows.push([
        { text: mixed(l.description) },
        right(String(l.qty)),
        right(rs(l.rate)),
        right(l.includedQty ? String(l.includedQty) : ''),
        right(rs((l.qty - l.includedQty) * l.rate)),
      ]);
    }
  }
  const totals: [string, number][] = [
    ['Charges', s.charges],
    ...(s.packageIncluded ? ([['Covered by the package', -s.packageIncluded]] as [string, number][]) : []),
    ...(s.gst ? ([['GST', s.gst]] as [string, number][]) : []),
    ['Bill so far', s.billable],
    ...(a.corporate ? ([[`Company share (${a.corporate.name})`, s.companyShare]] as [string, number][]) : []),
    ['Deposits left', -s.depositsLeft],
    [s.balance >= 0 ? 'Balance to pay' : 'Deposit excess', Math.abs(s.balance)],
  ];
  const pdf = await renderPdf({
    pageSize: 'A4',
    pageMargins: [36, 36, 36, 40],
    info: { title: `Interim bill ${a.admission.ipNo}` },
    defaultStyle: { fontSize: 9 },
    footer: (page: number, pages: number) => ({
      text: `Interim bill, not a tax invoice · Page ${page} of ${pages}`,
      alignment: 'center',
      fontSize: 7,
      margin: [0, 10, 0, 0],
    }),
    content: [
      ...header(hospital),
      { text: 'INTERIM BILL', bold: true, alignment: 'center', fontSize: 12, margin: [0, 8, 0, 6] },
      kv([
        ['Patient', a.patient ? `${a.patient.fullName} (${a.patient.uhid})` : '-'],
        ['IP No', a.admission.ipNo],
        ['Admitted', formatDateTimeIST(new Date(a.admission.admittedAt))],
        ['Bed', a.admission.bed ? `${a.admission.bed.code}, ${a.admission.bed.wardName}` : '-'],
        ...(a.package
          ? ([['Package', `${a.package.name} (${a.package.stayDays} days)`]] as [string, string][])
          : []),
        ...(a.corporate ? ([['Company', a.corporate.name]] as [string, string][]) : []),
        ['Printed', formatDateTimeIST(new Date(bill.printedAt))],
      ]),
      {
        table: { headerRows: 1, widths: ['*', 30, 60, 50, 70], body: rows },
        layout: 'lightHorizontalLines',
        margin: [0, 8, 0, 8],
      },
      {
        table: {
          widths: ['*', 90],
          body: totals.map(([k, v], i) => [
            { text: k, bold: i === totals.length - 1 },
            { text: v < 0 ? `- ${rs(-v)}` : rs(v), alignment: 'right', bold: i === totals.length - 1 },
          ]),
        },
        layout: 'noBorders',
        margin: [250, 0, 0, 0],
      },
      { text: footer, alignment: 'center', margin: [0, 16, 0, 0], fontSize: 8 },
    ],
  });
  return { name: `interim-${a.admission.ipNo}`, pdf };
}
