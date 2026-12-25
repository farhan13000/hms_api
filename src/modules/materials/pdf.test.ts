// the zod OpenAPI extension first: the schemas this pulls in call .openapi() at load time (app.ts does the same)
import '../../lib/openapi.js';
import { describe, expect, it } from 'vitest';
import { poTitle, renderPo } from './pdf.js';

describe('purchase order PDF', () => {
  it('says when the paper is not a valid order', () => {
    expect(poTitle('APPROVED', 1)).toBe('PURCHASE ORDER');
    expect(poTitle('SENT', 3)).toBe('PURCHASE ORDER (Amendment 2)');
    expect(poTitle('DRAFT', 1)).toBe('PURCHASE ORDER · DRAFT, NOT APPROVED');
    expect(poTitle('CANCELLED', 2)).toBe('PURCHASE ORDER (Amendment 1) · CANCELLED');
  });

  it('renders an approved PO with a Hindi item name', async () => {
    const pdf = await renderPo({
      hospital: {
        name: 'Test Hospital',
        address: 'MG Road, Pune',
        gstin: '27AAAAA0000A1Z5',
        phone: '020-1234',
        email: null,
        registrationNo: null,
      },
      vendor: {
        name: 'MedSupply',
        gstin: '27ABCDE1234F1Z5',
        address: 'Bhosari MIDC',
        phone: '9800000000',
        email: null,
      },
      po: {
        poNo: 'PO/26-27/00001',
        version: 1,
        type: 'STANDARD',
        status: 'APPROVED',
        store: { id: '00000000-0000-7000-8000-000000000001', name: 'Main store' },
        paymentTermsDays: 30,
        deliveryBy: '2026-12-31',
        taxable: 420000,
        gst: 50400,
        total: 470400,
        note: 'Deliver to gate 2',
        createdAt: '2026-12-25T05:00:00.000Z',
        approvedBy: { id: '00000000-0000-7000-8000-000000000002', name: 'Purchase Manager' },
        approvedAt: '2026-12-25T06:00:00.000Z',
        lines: [
          {
            lineNo: 1,
            item: {
              id: '00000000-0000-7000-8000-000000000003',
              code: 'ITM-SUR-00001',
              name: 'IV cannula 20G / कैनुला',
              unit: 'piece',
              tracking: 'BATCH_EXPIRY',
            },
            qty: 100,
            rate: 4200,
            gstRateBp: 1200,
            taxable: 420000,
            gst: 50400,
            amount: 470400,
          },
        ],
      },
    });
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.length).toBeGreaterThan(2000);
  });
});
