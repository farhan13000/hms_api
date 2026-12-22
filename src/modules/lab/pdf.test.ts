import { describe, expect, it } from 'vitest';
import { referenceText, renderReport } from './pdf.js';

describe('lab report PDF', () => {
  it('writes the reference interval from the snapshot', () => {
    expect(referenceText(3.5, 5, null)).toBe('3.5 – 5');
    expect(referenceText(null, 200, null)).toBe('< 200');
    expect(referenceText(40, null, null)).toBe('> 40');
    expect(referenceText(1, 2, 'Negative')).toBe('Negative');
    expect(referenceText(null, null, null)).toBe('');
  });

  it('renders an amended report with NABL and critical rows', async () => {
    const pdf = await renderReport({
      hospital: { name: 'Test Hospital', address: 'MG Road, Pune', phone: '020-1234', registrationNo: null },
      reportNo: 'RPT/26-27/0000001',
      version: 2,
      amended: true,
      amendReason: 'Transcription error',
      orderNo: 'LAB/2026-27/000001',
      patient: { fullName: 'Test Patient', uhid: 'UH/26/000001', ageYears: 40, gender: 'F' },
      location: 'OPD',
      doctor: 'Dr Rao',
      collectedAt: new Date('2026-12-22T04:00:00Z'),
      receivedAt: new Date('2026-12-22T04:30:00Z'),
      reportedAt: new Date('2026-12-22T06:00:00Z'),
      signedBy: 'Dr Pathologist',
      rows: [
        {
          department: 'HAEM',
          name: 'Haemoglobin',
          method: 'SLS',
          display: '5.2',
          flag: 'LL',
          unit: 'g/dL',
          reference: '12 – 15',
          nabl: true,
          comment: null,
          amended: false,
        },
        {
          department: 'BIOCHEM',
          name: 'Glucose',
          method: 'GOD-POD',
          display: '108.0',
          flag: 'N',
          unit: 'mg/dL',
          reference: '70 – 100',
          nabl: false,
          comment: 'Fasting',
          amended: true,
        },
      ],
    });
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.length).toBeGreaterThan(2000);
  });
});
