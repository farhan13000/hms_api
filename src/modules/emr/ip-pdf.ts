// Printed inpatient documents (A12), A4 portrait: the discharge summary (signed, with addenda) and the death
// certificate (MCCD Part I / II) with the death summary. Hindi runs through mixed() for the Devanagari font.
import type { Content, TableCell } from 'pdfmake/interfaces.js';
import { mixed, mixedText, renderPdf } from '../../lib/pdf.js';
import { formatDateIST, formatDateTimeIST } from '../../lib/time.js';
import { hospitalForPrint } from '../masters/service.js';
import { patientBriefs } from '../patient/service.js';
import { deathRecordForPrint, dischargeSummaryForPrint } from './ip-service.js';

type Hospital = Awaited<ReturnType<typeof hospitalForPrint>>;
type Patient = { fullName: string; uhid: string; gender: string; ageYears: number | null };
type SummaryData = Awaited<ReturnType<typeof dischargeSummaryForPrint>>;
type DeathData = Awaited<ReturnType<typeof deathRecordForPrint>>;

const WIDTH = 595 - 60;
const GENDER: Record<string, string> = { M: 'M', F: 'F', OTHER: 'Other', UNKNOWN: '-' };
const TIMING: Record<string, string> = {
  BEFORE_FOOD: 'Before food',
  AFTER_FOOD: 'After food',
  WITH_FOOD: 'With food',
  EMPTY_STOMACH: 'Empty stomach',
  BEDTIME: 'At bedtime',
  ANY_TIME: '',
};
const ddmmyyyy = (d: string) => d.split('-').reverse().join('-');
const DISCHARGE_TYPE: Record<string, string> = {
  NORMAL: 'Discharged',
  LAMA: 'Left against medical advice',
  DAMA: 'Discharged against medical advice',
  REFERRED: 'Referred',
  ABSCONDED: 'Absconded',
  EXPIRED: 'Expired',
};
const MANNER: Record<string, string> = {
  NATURAL: 'Natural',
  ACCIDENT: 'Accident',
  SUICIDE: 'Suicide',
  HOMICIDE: 'Homicide',
  PENDING_INVESTIGATION: 'Pending investigation',
};

async function patientOf(id: string): Promise<Patient> {
  const p = (await patientBriefs([id])).get(id);
  return p ?? { fullName: '', uhid: '', gender: 'UNKNOWN', ageYears: null };
}

function header(h: Hospital, title: string): Content[] {
  return [
    mixedText(h.name, { bold: true, fontSize: 14, alignment: 'center' }),
    ...(h.address ? [mixedText(h.address, { alignment: 'center', fontSize: 8 })] : []),
    ...(h.phone ? [{ text: `Ph: ${h.phone}`, alignment: 'center', fontSize: 8 } as Content] : []),
    { canvas: [{ type: 'line', x1: 0, y1: 4, x2: WIDTH, y2: 4, lineWidth: 0.8 }], margin: [0, 0, 0, 6] },
    { text: title, bold: true, fontSize: 13, alignment: 'center', margin: [0, 0, 0, 6] },
  ];
}

function patientBlock(p: Patient, rows: [string, string][]): Content {
  const cells: [string, string][] = [
    ['Patient', p.fullName],
    ['UHID', p.uhid],
    ['Age / sex', `${p.ageYears ?? '-'} y / ${GENDER[p.gender] ?? p.gender}`],
    ...rows,
  ];
  const body: TableCell[][] = [];
  for (let i = 0; i < cells.length; i += 2) {
    const pair = cells.slice(i, i + 2);
    body.push(
      pair
        .flatMap(([k, v]) => [{ text: k, bold: true }, mixedText(v)])
        .concat(pair.length === 1 ? [{ text: '' }, { text: '' }] : []),
    );
  }
  return {
    table: { widths: [70, '*', 80, '*'], body },
    layout: 'lightHorizontalLines',
    margin: [0, 0, 0, 8],
  };
}

/** A titled paragraph, left out when empty. */
const section = (title: string, text: string): Content[] =>
  text.trim()
    ? [
        { text: title, bold: true, fontSize: 10, margin: [0, 6, 0, 2] },
        mixedText(text, { preserveLeadingSpaces: true }),
      ]
    : [];

function signature(
  name: string,
  regNo: string | null | undefined,
  signedAt: string | null,
  label: string,
): Content {
  return {
    margin: [0, 24, 0, 0],
    alignment: 'right',
    stack: [
      mixedText(name, { bold: true }),
      ...(regNo ? [{ text: `Reg. No. ${regNo}`, fontSize: 8 }] : []),
      { text: `${label}${signedAt ? ` on ${formatDateTimeIST(new Date(signedAt))}` : ''}`, fontSize: 8 },
    ],
  };
}

// ---- discharge summary ------------------------------------------------------------------------------------------
export async function dischargeSummaryPdf(admissionId: string) {
  const data = await dischargeSummaryForPrint(admissionId);
  const [hospital, patient] = await Promise.all([hospitalForPrint(), patientOf(data.admission.patientId)]);
  return {
    name: `discharge-summary-${data.admission.ipNo}`,
    pdf: await renderDischargeSummary(data, hospital, patient),
  };
}

export function renderDischargeSummary(d: SummaryData, h: Hospital, p: Patient): Promise<Buffer> {
  const { admission: a, summary: s, doctor } = d;
  const meds: TableCell[][] = [
    ['Medicine', 'Dose', 'Frequency', 'When', 'Days'].map((t) => ({
      text: t,
      bold: true,
      fillColor: '#EEEEEE',
    })),
    ...s.medications.map((m): TableCell[] => [
      {
        stack: [
          { text: mixed(m.drugName), bold: true },
          ...(m.genericName && m.genericName !== m.drugName
            ? [{ text: mixed(m.genericName), fontSize: 8 }]
            : []),
          ...(m.instructionsEn ? [{ text: mixed(m.instructionsEn), fontSize: 8 }] : []),
          ...(m.instructionsHi ? [{ text: mixed(m.instructionsHi), fontSize: 8 }] : []),
        ],
      },
      m.dose,
      m.frequency,
      TIMING[m.timing] ?? '',
      m.durationDays ? String(m.durationDays) : '',
    ]),
  ];
  const content: Content[] = [
    ...header(h, 'DISCHARGE SUMMARY'),
    patientBlock(p, [
      ['IP No.', a.ipNo],
      ['Consultant', doctor?.name ?? ''],
      ['Admitted', formatDateTimeIST(a.admittedAt)],
      ['Discharged', a.dischargedAt ? formatDateTimeIST(a.dischargedAt) : '-'],
      ...(a.dischargeType
        ? ([['Outcome', DISCHARGE_TYPE[a.dischargeType] ?? a.dischargeType]] as [string, string][])
        : []),
      ...(a.mlc ? ([['MLC', 'Yes']] as [string, string][]) : []),
    ]),
    {
      text: [
        { text: 'Final diagnosis: ', bold: true },
        { text: mixed(s.finalDiagnosis) },
        ...(s.icd10Code ? [{ text: `  (ICD-10 ${s.icd10Code})` }] : []),
      ],
      fontSize: 10,
    },
    ...section('Other diagnoses', s.otherDiagnoses),
    ...section('Presenting complaints', s.presentingComplaints),
    ...section('Procedures', s.procedures),
    ...section('Investigations', s.investigations),
    ...section('Course in hospital', s.hospitalCourse),
    ...section('Condition at discharge', s.conditionAtDischarge),
    ...(s.medications.length
      ? [
          { text: 'Medicines on discharge', bold: true, fontSize: 10, margin: [0, 6, 0, 2] } as Content,
          {
            table: { headerRows: 1, widths: ['*', 70, 60, 70, 30], body: meds },
            layout: 'lightHorizontalLines',
          } as Content,
        ]
      : []),
    ...section('Advice', s.adviceEn),
    ...section('सलाह', s.adviceHi),
    ...(s.followUpDate || s.followUpNote
      ? [
          {
            margin: [0, 6, 0, 0],
            text: [
              { text: mixed('Follow-up / दोबारा दिखाएँ: '), bold: true },
              {
                text: mixed(
                  [s.followUpDate ? ddmmyyyy(s.followUpDate) : '', s.followUpNote]
                    .filter(Boolean)
                    .join(' · '),
                ),
              },
            ],
          } as Content,
        ]
      : []),
    ...(s.addenda.length
      ? [
          { text: 'Addenda', bold: true, fontSize: 10, margin: [0, 8, 0, 2] } as Content,
          ...s.addenda.map((x): Content => ({
            margin: [0, 0, 0, 3],
            stack: [
              mixedText(x.text),
              {
                text: `${x.author.name}, ${formatDateTimeIST(new Date(x.at))}. Reason: ${x.reason}`,
                fontSize: 7.5,
                italics: true,
              },
            ],
          })),
        ]
      : []),
    s.status === 'SIGNED'
      ? signature(
          s.signedBy?.name ?? doctor?.name ?? '',
          doctor?.registrationNo,
          s.signedAt,
          'Signed electronically',
        )
      : { text: 'DRAFT: not signed', bold: true, color: '#B4442E', margin: [0, 16, 0, 0] },
  ];
  return renderPdf({
    pageSize: 'A4',
    pageMargins: [30, 24, 30, 30],
    defaultStyle: { fontSize: 9.5 },
    info: { title: `Discharge summary ${a.ipNo}` },
    footer: (page, pages) => ({
      text: `${a.ipNo} · ${p.uhid} · page ${page} of ${pages}`,
      alignment: 'center',
      fontSize: 7,
    }),
    content,
  });
}

// ---- death certificate ------------------------------------------------------------------------------------------
export async function deathRecordPdf(admissionId: string) {
  const data = await deathRecordForPrint(admissionId);
  const [hospital, patient] = await Promise.all([hospitalForPrint(), patientOf(data.admission.patientId)]);
  return {
    name: `death-record-${data.admission.ipNo}`,
    pdf: await renderDeathRecord(data, hospital, patient),
  };
}

export function renderDeathRecord(d: DeathData, h: Hospital, p: Patient): Promise<Buffer> {
  const { admission: a, record: r } = d;
  const cause: TableCell[][] = [
    ['', 'Cause', 'Interval between onset and death'].map((t) => ({
      text: t,
      bold: true,
      fillColor: '#EEEEEE',
    })),
    ['I (a) Immediate cause', mixedText(r.causeA), r.intervalA],
    ['(b) due to', mixedText(r.causeB), r.intervalB],
    ['(c) due to', mixedText(r.causeC), r.intervalC],
    ['II Other significant conditions', mixedText(r.otherConditions), ''],
  ];
  const content: Content[] = [
    ...header(h, 'MEDICAL CERTIFICATE OF CAUSE OF DEATH'),
    patientBlock(p, [
      ['IP No.', a.ipNo],
      ['Admitted', formatDateTimeIST(a.admittedAt)],
      ['Date of death', r.deathAt ? formatDateIST(new Date(r.deathAt)) : '-'],
      ['Time of death', r.deathAt ? formatDateTimeIST(new Date(r.deathAt)).slice(11) : '-'],
    ]),
    {
      table: { headerRows: 1, widths: [120, '*', 120], body: cause },
      layout: 'lightHorizontalLines',
      margin: [0, 0, 0, 8],
    },
    {
      columns: [
        { text: [{ text: 'Manner of death: ', bold: true }, MANNER[r.manner] ?? r.manner] },
        { text: [{ text: 'Autopsy: ', bold: true }, r.autopsy ? 'Yes' : 'No'] },
        {
          text: [
            { text: 'Pregnancy related: ', bold: true },
            r.pregnancyRelated === null ? 'Not applicable' : r.pregnancyRelated ? 'Yes' : 'No',
          ],
        },
      ],
    },
    ...section('Death summary', r.summary),
    {
      margin: [0, 24, 0, 0],
      columns: [
        {
          stack: [
            mixedText(r.submittedBy?.name ?? '', { bold: true }),
            {
              text: `Certified${r.submittedAt ? ` on ${formatDateTimeIST(new Date(r.submittedAt))}` : ''}`,
              fontSize: 8,
            },
          ],
        },
        {
          alignment: 'right',
          stack: [
            mixedText(r.approvedBy?.name ?? '', { bold: true }),
            {
              text: `Approved${r.approvedAt ? ` on ${formatDateTimeIST(new Date(r.approvedAt))}` : ''}`,
              fontSize: 8,
            },
          ],
        },
      ],
    },
  ];
  return renderPdf({
    pageSize: 'A4',
    pageMargins: [30, 24, 30, 30],
    defaultStyle: { fontSize: 9.5 },
    info: { title: `Death certificate ${a.ipNo}` },
    content,
  });
}
