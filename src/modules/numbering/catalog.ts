/** Document types numbered with lib/numbering.ts (gapless, per financial year), with the default prefix. */
export const DOC_TYPES = {
  UHID: { prefix: 'UHID', label: 'Patient UHID' },
  INVOICE: { prefix: 'INV', label: 'Bill / invoice' },
  RECEIPT: { prefix: 'RCP', label: 'Payment receipt' },
  REFUND: { prefix: 'RFD', label: 'Refund' },
  PHARMACY_SALE: { prefix: 'PHS', label: 'Pharmacy sale' },
  GRN: { prefix: 'GRN', label: 'Goods received note' },
} as const;
export type DocType = keyof typeof DOC_TYPES;
export const DOC_TYPE_KEYS = Object.keys(DOC_TYPES) as [DocType, ...DocType[]];
export const DEFAULT_PADDING = 6;
