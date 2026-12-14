// The printed OPD prescription (spec W4 / "Numbers & formats"), A5 (default) or A4 portrait: hospital header, the doctor's name,
// qualification and registration no., the patient, Rx lines with the dose in 1-0-1 form and in words (English and
// Hindi), Hindi instructions, advice and the follow-up date. Hindi runs through mixed() so it gets the Devanagari font.
import type { Content, TableCell } from 'pdfmake/interfaces.js';
import { mixed, mixedText, renderPdf } from '../../lib/pdf.js';
import { formatDateIST, formatDateTimeIST } from '../../lib/time.js';
import { hospitalForPrint } from '../masters/service.js';
import { frequencyWords, parseFrequency } from './rules.js';
import { prescriptionForPrint } from './service.js';

type PrintData = Awaited<ReturnType<typeof prescriptionForPrint>>;
type Hospital = Awaited<ReturnType<typeof hospitalForPrint>>;

const TIMING: Record<string, [string, string]> = {
  BEFORE_FOOD: ['Before food', 'खाने से पहले'],
  AFTER_FOOD: ['After food', 'खाने के बाद'],
  WITH_FOOD: ['With food', 'खाने के साथ'],
  EMPTY_STOMACH: ['Empty stomach', 'खाली पेट'],
  BEDTIME: ['At bedtime', 'सोते समय'],
  ANY_TIME: ['', ''],
};
const ROUTE: Record<string, string> = {
  ORAL: '',
  SUBLINGUAL: 'Under the tongue',
  TOPICAL: 'Apply on skin',
  INHALED: 'Inhale',
  NASAL: 'In the nose',
  EYE: 'In the eye',
  EAR: 'In the ear',
  RECTAL: 'Rectal',
  VAGINAL: 'Vaginal',
  IV: 'IV',
  IM: 'IM',
  SC: 'SC',
  OTHER: '',
};
const GENDER: Record<string, string> = { M: 'M', F: 'F', OTHER: 'Other', UNKNOWN: '-' };
/** "2027-01-04" → "04-01-2027" */
const ddmmyyyy = (d: string) => d.split('-').reverse().join('-');

export type PaperSize = 'A5' | 'A4';
/** Printable width in points (page width minus the 20 pt side margins). */
const WIDTH: Record<PaperSize, number> = { A5: 420 - 40, A4: 595 - 40 };

export async function prescriptionPdf(
  id: string,
  size: PaperSize = 'A5',
): Promise<{ name: string; pdf: Buffer }> {
  const [data, hospital] = await Promise.all([prescriptionForPrint(id), hospitalForPrint()]);
  return { name: `rx-${data.rx.rxNo ?? id}`, pdf: await renderPrescription(data, hospital, size) };
}

/** The layout from plain data (no database). */
export function renderPrescription(d: PrintData, h: Hospital, size: PaperSize = 'A5'): Promise<Buffer> {
  const { rx, visit, doctor } = d;
  const p = visit.patient;
  const doctorLines = [
    doctor?.qualification,
    doctor?.registrationNo &&
      `Reg. No. ${doctor.registrationNo}${doctor.registrationCouncil ? ` (${doctor.registrationCouncil})` : ''}`,
    visit.doctor.department.name,
  ].filter(Boolean) as string[];

  const header: Content[] = [
    mixedText(h.name, { bold: true, fontSize: 13, alignment: 'center' }),
    ...(h.address ? [mixedText(h.address, { alignment: 'center', fontSize: 7 })] : []),
    ...(h.phone ? [{ text: `Ph: ${h.phone}`, alignment: 'center', fontSize: 7 } as Content] : []),
    {
      canvas: [{ type: 'line', x1: 0, y1: 4, x2: WIDTH[size], y2: 4, lineWidth: 0.8 }],
      margin: [0, 0, 0, 4],
    },
    {
      columns: [
        {
          width: '*',
          stack: [
            mixedText(doctor?.name ?? visit.doctor.name, { bold: true, fontSize: 10 }),
            ...doctorLines.map((t) => mixedText(t, { fontSize: 7.5 })),
          ],
        },
        {
          width: 'auto',
          alignment: 'right',
          stack: [
            { text: rx.rxNo ?? '', bold: true },
            { text: rx.signedAt ? formatDateTimeIST(new Date(rx.signedAt)) : '', fontSize: 7.5 },
          ],
        },
      ],
    },
  ];

  const patientLine = [
    `${p.ageYears ?? '-'} y / ${GENDER[p.gender] ?? p.gender}`,
    `UHID ${p.uhid}`,
    ...(d.weightKg ? [`Wt ${d.weightKg} kg`] : []),
    `Token ${visit.token}`,
  ].join('  ·  ');

  const rows: TableCell[][] = [
    ['#', 'Medicine', 'Dose', 'When', 'Days'].map((t) => ({ text: t, bold: true, fillColor: '#EEEEEE' })),
    ...rx.items.map((i): TableCell[] => {
      const f = parseFrequency(i.frequency);
      const [timingEn, timingHi] = TIMING[i.timing] ?? ['', ''];
      const how = [ROUTE[i.route], i.instructionsEn].filter(Boolean).join('. ');
      return [
        String(i.lineNo),
        {
          stack: [
            { text: mixed(i.drugName), bold: true },
            ...(i.genericName && i.genericName !== i.drugName
              ? [{ text: mixed(i.genericName), fontSize: 7 }]
              : []),
            ...(how ? [{ text: mixed(how), fontSize: 7 }] : []),
            ...(i.instructionsHi ? [{ text: mixed(i.instructionsHi), fontSize: 8 }] : []),
          ],
        },
        {
          stack: [
            { text: `${i.dose}  ${i.frequency}`, bold: true },
            ...(f ? [{ text: mixed(frequencyWords(f, 'en')), fontSize: 7 }] : []),
            ...(f ? [{ text: mixed(frequencyWords(f, 'hi')), fontSize: 8 }] : []),
          ],
        },
        {
          stack: [
            { text: timingEn, fontSize: 8 },
            { text: mixed(timingHi), fontSize: 8 },
          ],
        },
        i.durationDays ? String(i.durationDays) : '',
      ];
    }),
  ];

  const content: Content[] = [
    ...header,
    {
      margin: [0, 6, 0, 4],
      stack: [mixedText(p.fullName, { bold: true, fontSize: 10 }), { text: patientLine, fontSize: 8 }],
    },
    ...(d.diagnosis
      ? [{ text: [{ text: 'Diagnosis: ', bold: true }, { text: mixed(d.diagnosis) }] } as Content]
      : []),
    { text: 'Rx', bold: true, fontSize: 14, margin: [0, 6, 0, 2] },
    {
      table: {
        headerRows: 1,
        widths: size === 'A4' ? [16, '*', 150, 95, 30] : [12, '*', 90, 58, 24],
        body: rows,
      },
      layout: 'lightHorizontalLines',
    },
    ...(d.advice
      ? [
          {
            margin: [0, 8, 0, 0],
            stack: [mixedText('Advice / सलाह', { bold: true }), mixedText(d.advice)],
          } as Content,
        ]
      : []),
    ...(d.followUpDate
      ? [
          {
            margin: [0, 6, 0, 0],
            text: [{ text: mixed('Follow-up / दोबारा दिखाएँ: '), bold: true }, ddmmyyyy(d.followUpDate)],
          } as Content,
        ]
      : []),
    {
      margin: [0, 24, 0, 0],
      alignment: 'right',
      stack: [
        mixedText(doctor?.name ?? visit.doctor.name, { bold: true }),
        ...(doctor?.registrationNo ? [{ text: `Reg. No. ${doctor.registrationNo}`, fontSize: 7.5 }] : []),
        {
          text: `Signed electronically${rx.signedAt ? ` on ${formatDateIST(new Date(rx.signedAt))}` : ''}`,
          fontSize: 7,
        },
      ],
    },
  ];

  return renderPdf({
    pageSize: size,
    pageMargins: [20, 20, 20, 24],
    // A4 is for doctors who print on a full sheet: the same layout, slightly larger text
    ...(size === 'A4' ? { defaultStyle: { fontSize: 10.5 } } : {}),
    info: { title: `Prescription ${rx.rxNo ?? ''}` },
    content,
  });
}
