// The lab report (spec M06 W7, BR-12 / BR-13), A4: hospital header, patient and order details, the collection,
// receipt and report times, results by department (value, flag, unit, reference interval, method), the NABL mark
// only on tests in the accredited scope, the amendment notice, and the signing pathologist. Plain data in, PDF out.
import type { Content, TableCell } from 'pdfmake/interfaces.js';
import { mixedText, renderPdf } from '../../lib/pdf.js';
import { formatDateTimeIST } from '../../lib/time.js';

export type ReportRow = {
  department: string;
  name: string;
  method: string | null;
  display: string;
  flag: 'N' | 'L' | 'H' | 'LL' | 'HH' | 'A';
  unit: string | null;
  reference: string;
  nabl: boolean;
  comment: string | null;
  amended: boolean;
};
export type ReportData = {
  hospital: { name: string; address: string | null; phone: string | null; registrationNo: string | null };
  reportNo: string;
  version: number;
  amended: boolean;
  amendReason: string | null;
  orderNo: string;
  patient: { fullName: string; uhid: string; ageYears: number | null; gender: string };
  location: string;
  doctor: string | null;
  collectedAt: Date | null;
  receivedAt: Date | null;
  reportedAt: Date;
  signedBy: string;
  rows: ReportRow[];
};

const DEPT: Record<string, string> = {
  BIOCHEM: 'Biochemistry',
  HAEM: 'Haematology',
  COAG: 'Coagulation',
  IMMUNO: 'Immunology / Serology',
  MICRO: 'Microbiology',
  HISTO: 'Histopathology',
  CYTO: 'Cytology',
  CLIN_PATH: 'Clinical Pathology',
  MOLECULAR: 'Molecular Biology',
};
const GENDER: Record<string, string> = { M: 'Male', F: 'Female', OTHER: 'Other', UNKNOWN: '-' };
const FLAG: Record<string, string> = {
  N: '',
  L: 'L',
  H: 'H',
  LL: 'LL (critical)',
  HH: 'HH (critical)',
  A: 'Abnormal',
};
const WIDTH = 595 - 60;

/** "3.5 – 5.0", "< 200", "> 40", "Negative" or "" from a result's range snapshot. */
export function referenceText(low: number | null, high: number | null, text: string | null): string {
  if (text) return text;
  if (low != null && high != null) return `${low} – ${high}`;
  if (high != null) return `< ${high}`;
  if (low != null) return `> ${low}`;
  return '';
}

export function renderReport(d: ReportData): Promise<Buffer> {
  const h = d.hospital;
  const time = (t: Date | null) => (t ? formatDateTimeIST(t) : '-');
  const kv = (k: string, v: string): Content => ({
    text: [
      { text: `${k}: `, color: '#555' },
      { text: v, bold: true },
    ],
    fontSize: 8.5,
    margin: [0, 1, 0, 1],
  });

  const header: Content[] = [
    mixedText(h.name, { bold: true, fontSize: 14, alignment: 'center' }),
    ...(h.address ? [mixedText(h.address, { alignment: 'center', fontSize: 8 })] : []),
    ...(h.phone ? [{ text: `Ph: ${h.phone}`, alignment: 'center', fontSize: 8 } as Content] : []),
    { text: 'LABORATORY REPORT', bold: true, fontSize: 11, alignment: 'center', margin: [0, 6, 0, 2] },
    { canvas: [{ type: 'line', x1: 0, y1: 2, x2: WIDTH, y2: 2, lineWidth: 0.8 }], margin: [0, 0, 0, 4] },
    {
      columns: [
        {
          width: '*',
          stack: [
            kv('Patient', d.patient.fullName),
            kv(
              'Age / Sex',
              `${d.patient.ageYears != null ? `${d.patient.ageYears} y` : '-'} / ${GENDER[d.patient.gender] ?? '-'}`,
            ),
            kv('UHID', d.patient.uhid),
            kv('Location', d.location),
            kv('Referred by', d.doctor ?? '-'),
          ],
        },
        {
          width: '*',
          stack: [
            kv('Report no.', d.version > 1 ? `${d.reportNo} (version ${d.version})` : d.reportNo),
            kv('Order no.', d.orderNo),
            kv('Collected', time(d.collectedAt)),
            kv('Received', time(d.receivedAt)),
            kv('Reported', time(d.reportedAt)),
          ],
        },
      ],
    },
    { canvas: [{ type: 'line', x1: 0, y1: 4, x2: WIDTH, y2: 4, lineWidth: 0.5 }], margin: [0, 0, 0, 6] },
  ];

  const amendedNote: Content[] = d.amended
    ? [
        {
          text: `AMENDED REPORT: this version replaces the earlier one. Reason: ${d.amendReason ?? '-'}`,
          bold: true,
          color: '#B4442E',
          fontSize: 9,
          margin: [0, 0, 0, 6],
        },
      ]
    : [];

  const body: Content[] = [];
  const departments = [...new Set(d.rows.map((r) => r.department))];
  for (const dept of departments) {
    const rows = d.rows.filter((r) => r.department === dept);
    const table: TableCell[][] = [
      ['Test', 'Result', 'Unit', 'Reference interval', 'Method'].map((t) => ({
        text: t,
        bold: true,
        fontSize: 8.5,
        fillColor: '#EEF1F4',
      })),
    ];
    for (const r of rows) {
      const abnormal = r.flag !== 'N';
      table.push([
        {
          stack: [
            { text: `${r.name}${r.nabl ? ' (N)' : ''}${r.amended ? ' *' : ''}`, fontSize: 9 },
            ...(r.comment ? [{ text: r.comment, fontSize: 7.5, italics: true, color: '#555' }] : []),
          ],
        },
        {
          text: `${r.display}${FLAG[r.flag] ? `  ${FLAG[r.flag]}` : ''}`,
          bold: abnormal,
          color: r.flag === 'LL' || r.flag === 'HH' ? '#B4442E' : undefined,
          fontSize: 9,
        },
        { text: r.unit ?? '', fontSize: 8.5 },
        { text: r.reference, fontSize: 8.5 },
        { text: r.method ?? '', fontSize: 7.5, color: '#555' },
      ]);
    }
    body.push(
      { text: DEPT[dept] ?? dept, bold: true, fontSize: 10, margin: [0, 6, 0, 3] },
      {
        table: { headerRows: 1, widths: ['30%', '18%', '12%', '22%', '18%'], body: table },
        layout: 'lightHorizontalLines',
      },
    );
  }

  const footer: Content[] = [
    {
      text: [
        ...(d.rows.some((r) => r.nabl) ? ['(N) Test in the NABL accredited scope.  '] : []),
        ...(d.rows.some((r) => r.amended) ? ['* Amended result.  '] : []),
        'L / H: outside the reference interval. LL / HH: critical value (informed to the clinician).',
      ].join(''),
      fontSize: 7.5,
      color: '#555',
      margin: [0, 10, 0, 0],
    },
    {
      margin: [0, 24, 0, 0],
      columns: [
        { width: '*', text: '' },
        {
          width: 'auto',
          stack: [
            { text: 'Electronically signed by', fontSize: 7.5, color: '#555' },
            { text: d.signedBy, bold: true, fontSize: 9.5 },
            { text: 'Pathologist', fontSize: 8 },
            { text: time(d.reportedAt), fontSize: 7.5, color: '#555' },
          ],
        },
      ],
    },
    { text: '— End of report —', alignment: 'center', fontSize: 8, color: '#555', margin: [0, 16, 0, 0] },
  ];

  return renderPdf({
    pageSize: 'A4',
    pageMargins: [30, 30, 30, 40],
    footer: (page, pages) => ({
      text: `${d.reportNo}${d.version > 1 ? ` v${d.version}` : ''} · Page ${page} of ${pages}`,
      alignment: 'center',
      fontSize: 7,
      color: '#777',
    }),
    content: [...header, ...amendedNote, ...body, ...footer],
  });
}
