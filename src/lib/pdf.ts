import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pdfmake from 'pdfmake';
import type { Content, TDocumentDefinitions } from 'pdfmake/interfaces.js';

// PDFs (patient card, bills, receipts; prescriptions and reports later) are built with pdfmake from a plain object
// describing the content.
//
// Fonts: Noto Sans (Latin, "₹") and Noto Sans Devanagari (Hindi names), shipped in assets/fonts (SIL Open Font
// License, see assets/fonts/OFL.txt). pdfmake shapes Devanagari through fontkit, so conjuncts and vowel signs join
// correctly. The Devanagari font has no Latin letters and the Latin font has no Devanagari, so text that may hold
// both (a patient name, an address) goes through `mixed()`, which gives each script its own font.
// Helvetica (built into every PDF reader) stays registered for documents that ask for it.

/** assets/fonts, found from the working directory (server, Vercel) or from this file (tests, tsx). */
function fontDir(): string {
  const candidates = [
    resolve(process.cwd(), 'assets/fonts'),
    fileURLToPath(new URL('../../assets/fonts', import.meta.url)),
  ];
  const dir = candidates.find((d) => existsSync(join(d, 'NotoSans-Regular.ttf')));
  if (!dir) throw new Error(`PDF fonts not found in ${candidates.join(' or ')}`);
  return dir;
}
const dir = fontDir();
const file = (name: string) => join(dir, name);
const NOTO = {
  normal: file('NotoSans-Regular.ttf'),
  bold: file('NotoSans-Bold.ttf'),
  italics: file('NotoSans-Regular.ttf'),
  bolditalics: file('NotoSans-Bold.ttf'),
};
const NOTO_DEVA = {
  normal: file('NotoSansDevanagari-Regular.ttf'),
  bold: file('NotoSansDevanagari-Bold.ttf'),
  italics: file('NotoSansDevanagari-Regular.ttf'),
  bolditalics: file('NotoSansDevanagari-Bold.ttf'),
};
const HELVETICA = {
  normal: 'Helvetica',
  bold: 'Helvetica-Bold',
  italics: 'Helvetica-Oblique',
  bolditalics: 'Helvetica-BoldOblique',
};
export const FONT = { latin: 'Noto', devanagari: 'NotoDeva', helvetica: 'Helvetica' } as const;
pdfmake.setFonts({ [FONT.latin]: NOTO, [FONT.devanagari]: NOTO_DEVA, [FONT.helvetica]: HELVETICA });
// Never fetch images or fonts from a URL, and read from the disk only our own font files: documents only use data
// we pass in. pdfmake asks the local-file policy about font names too, so the four standard font names pass.
const allowed = new Set<string>([
  ...Object.values(NOTO),
  ...Object.values(NOTO_DEVA),
  ...Object.values(HELVETICA),
]);
pdfmake.setUrlAccessPolicy(() => false);
pdfmake.setLocalAccessPolicy((path) => allowed.has(path));

// Characters used in Devanagari text (letters, signs, digits, danda, Vedic marks) and the joiners (ZWNJ / ZWJ)
// used inside Devanagari words.
const DEVA = /\p{Script_Extensions=Devanagari}|\u200C|\u200D/u;

/**
 * Splits text into runs by script so each run gets a font that has its letters: "रमेश Kumar" →
 * [{ text: "रमेश ", font: NotoDeva }, { text: "Kumar" }]. Spaces, digits and punctuation stay with the run before
 * them when both fonts have them (plain digits and ASCII punctuation). Text without Devanagari comes back as a
 * plain string.
 */
export function mixed(text: string): string | { text: string; font?: string }[] {
  if (!DEVA.test(text)) return text;
  const runs: { text: string; deva: boolean }[] = [];
  for (const ch of text) {
    const isDeva = DEVA.test(ch);
    // only plain spaces, digits and ASCII punctuation may stay in a Devanagari run: symbols such as "½" or "°" are
    // missing from Noto Sans Devanagari and would print as boxes, so they start a Latin run
    const neutral = !isDeva && /[\s0-9.,:;!?()[\]\-/'"+&%]/.test(ch);
    const last = runs.at(-1);
    if (last && (last.deva === isDeva || neutral)) last.text += ch;
    else runs.push({ text: ch, deva: isDeva });
  }
  return runs.map((r) => (r.deva ? { text: r.text, font: FONT.devanagari } : { text: r.text }));
}

/** A text node for `mixed` content, with extra pdfmake properties (bold, fontSize, ...). */
export const mixedText = (text: string, props: Record<string, unknown> = {}): Content => ({
  text: mixed(text),
  ...props,
});

/** Renders a document definition to PDF bytes. Times and dates in the content must already be IST text. */
export function renderPdf(doc: TDocumentDefinitions): Promise<Buffer> {
  return pdfmake
    .createPdf({ ...doc, defaultStyle: { font: FONT.latin, fontSize: 9, ...doc.defaultStyle } })
    .getBuffer();
}
