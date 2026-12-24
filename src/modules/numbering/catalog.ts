/**
 * Document types numbered with lib/numbering.ts (gapless, per financial year), with the default format.
 * Billing documents follow spec M08 ("OP/26-27/0091843"): a GST invoice number may have at most 16 characters,
 * so they print the short year and 7 digits.
 */
export const DOC_TYPES = {
  UHID: { prefix: 'UHID', label: 'Patient UHID', padding: 6, shortFy: false },
  INVOICE: { prefix: 'OP', label: 'OP bill / invoice', padding: 7, shortFy: true },
  IP_INVOICE: {
    prefix: 'IPB',
    label: 'Inpatient final bill (patient or company)',
    padding: 7,
    shortFy: true,
  },
  RECEIPT: { prefix: 'RC', label: 'Payment receipt', padding: 7, shortFy: true },
  REFUND: { prefix: 'RF', label: 'Refund', padding: 7, shortFy: true },
  CREDIT_NOTE: { prefix: 'CN', label: 'Credit note', padding: 7, shortFy: true },
  PHARMACY_SALE: { prefix: 'PH', label: 'Pharmacy bill', padding: 7, shortFy: true },
  GRN: { prefix: 'GRN', label: 'Goods received note', padding: 6, shortFy: false },
  PURCHASE_RETURN: { prefix: 'PRT', label: 'Purchase return (to supplier)', padding: 6, shortFy: false },
  PRESCRIPTION: { prefix: 'RX', label: 'OPD prescription', padding: 6, shortFy: false },
  ADMISSION: { prefix: 'IP', label: 'IPD admission (IP number)', padding: 6, shortFy: false },
  TRANSFER: { prefix: 'TRF', label: 'IPD bed / ward transfer', padding: 6, shortFy: false },
  ORDER: { prefix: 'ORD', label: 'Inpatient doctor order', padding: 6, shortFy: false },
  INDENT: {
    prefix: 'IND',
    label: 'Pharmacy issue / ward indent / store transfer',
    padding: 6,
    shortFy: false,
  },
  IP_RETURN: { prefix: 'RET', label: 'Medicines returned from a ward', padding: 6, shortFy: false },
  CLAIM: { prefix: 'CLM', label: 'Insurance / scheme claim', padding: 6, shortFy: false },
  LAB_ORDER: { prefix: 'LAB', label: 'Lab order', padding: 6, shortFy: false },
  LAB_REPORT: { prefix: 'RPT', label: 'Lab report', padding: 7, shortFy: true },
  MLC: { prefix: 'MLC', label: 'Medico-legal case (MLC register)', padding: 5, shortFy: true },
  CODE_EVENT: { prefix: 'CB', label: 'Emergency code (blue, STEMI, stroke…)', padding: 4, shortFy: true },
  SURGERY_CASE: { prefix: 'SX', label: 'Surgery case (OT register)', padding: 5, shortFy: true },
} as const;
export type DocType = keyof typeof DOC_TYPES;
export const DOC_TYPE_KEYS = Object.keys(DOC_TYPES) as [DocType, ...DocType[]];
export const DEFAULT_PADDING = 6;
/** GST rule 46: an invoice / credit note number has at most 16 characters. */
export const GST_NUMBER_MAX = 16;
export const GST_DOC_TYPES: readonly DocType[] = ['INVOICE', 'IP_INVOICE', 'PHARMACY_SALE', 'CREDIT_NOTE'];
