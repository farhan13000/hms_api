import type { Content } from 'pdfmake/interfaces.js';
import { mixed, renderPdf } from '../../lib/pdf.js';
import { getPublicHospital } from '../masters/service.js';
import { maskMobile } from './rules.js';
import { getCardData } from './service.js';

const GENDER: Record<string, string> = { M: 'M', F: 'F', OTHER: 'Other', UNKNOWN: '-' };
const BLOOD: Record<string, string> = {
  A_POS: 'A+',
  A_NEG: 'A-',
  B_POS: 'B+',
  B_NEG: 'B-',
  AB_POS: 'AB+',
  AB_NEG: 'AB-',
  O_POS: 'O+',
  O_NEG: 'O-',
};

// CR80 ID-card size (85.6 x 54 mm) in PDF points (1 pt = 1/72 inch): fits PVC card printers; on A4 it prints at
// true size and can be cut out.
const CARD = { width: 242.6, height: 153 };

/**
 * The patient card (spec W4): hospital name, patient name, age / sex, blood group, UHID in a large font, a QR code
 * holding only the UHID (no medical data), and the emergency contact (masked). The photo comes with the upload.
 */
export async function patientCardPdf(id: string): Promise<{ uhid: string; pdf: Buffer }> {
  const [p, hospital] = await Promise.all([getCardData(id), getPublicHospital()]);
  const ageSex = [
    `${p.ageYears} Y / ${GENDER[p.gender] ?? p.gender}`,
    p.bloodGroup ? BLOOD[p.bloodGroup] : null,
  ]
    .filter(Boolean)
    .join(' · ');
  const emergency: Content[] = p.emergencyMobile
    ? [{ text: `Emergency: ${maskMobile(p.emergencyMobile)}`, fontSize: 8, margin: [0, 6, 0, 0] }]
    : [];
  const pdf = await renderPdf({
    pageSize: CARD,
    pageMargins: [10, 10, 10, 10],
    info: { title: `Patient card ${p.uhid}` },
    content: [
      { text: mixed(hospital.name ?? 'Hospital'), bold: true, fontSize: 10, margin: [0, 0, 0, 6] },
      {
        columns: [
          {
            width: '*',
            stack: [
              // Hindi names print in Devanagari (lib/pdf mixed)
              { text: mixed(p.fullName.toUpperCase()), bold: true, fontSize: 11 },
              { text: ageSex, margin: [0, 2, 0, 0] },
              { text: p.uhid, bold: true, fontSize: 12, margin: [0, 8, 0, 0] },
              ...emergency,
            ],
          },
          { width: 70, qr: p.uhid, fit: 70, alignment: 'right' },
        ],
      },
    ],
  });
  return { uhid: p.uhid, pdf };
}
