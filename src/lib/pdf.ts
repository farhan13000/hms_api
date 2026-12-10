import pdfmake from 'pdfmake';
import type { TDocumentDefinitions } from 'pdfmake/interfaces.js';

// PDFs (patient card now; bills, prescriptions and reports later) are built with pdfmake from a plain object
// describing the content. The standard PDF font Helvetica is used: it is built into every PDF reader, so no font
// file is shipped or loaded. Helvetica has no "₹" and no Devanagari: money in PDFs uses "Rs." (formatRupees with
// { symbol: "Rs." } in lib/money.ts); a Unicode font comes when a document needs Hindi.
const HELVETICA = {
  normal: 'Helvetica',
  bold: 'Helvetica-Bold',
  italics: 'Helvetica-Oblique',
  bolditalics: 'Helvetica-BoldOblique',
};
pdfmake.setFonts({ Helvetica: HELVETICA });
// Never fetch images or fonts from a URL or the disk while rendering: documents only use data we pass in.
// pdfmake asks the local-file policy about font names too, so the four standard font names are let through.
const standardFonts = new Set<string>(Object.values(HELVETICA));
pdfmake.setUrlAccessPolicy(() => false);
pdfmake.setLocalAccessPolicy((path) => standardFonts.has(path));

/** Renders a document definition to PDF bytes. Times and dates in the content must already be IST text. */
export function renderPdf(doc: TDocumentDefinitions): Promise<Buffer> {
  return pdfmake
    .createPdf({ ...doc, defaultStyle: { font: 'Helvetica', fontSize: 9, ...doc.defaultStyle } })
    .getBuffer();
}
