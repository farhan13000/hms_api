import { afterAll, describe, expect, it } from 'vitest';
import { newId } from './ids.js';
import { configureSeries, formatNumber, next } from './numbering.js';
import { prisma } from './prisma.js';

afterAll(async () => {
  await prisma.$disconnect();
});

const uniqueDocType = () => `T${newId().slice(-12).toUpperCase()}`;
const DEC_2026 = new Date('2026-12-06T10:00:00Z'); // FY 2026-27

describe('numbering: format', () => {
  it('pads the number', () => {
    expect(formatNumber('INV', '2026-27', 123, 6)).toBe('INV/2026-27/000123');
    expect(formatNumber('UHID', '2026-27', 1234567, 6)).toBe('UHID/2026-27/1234567');
    // bills (spec M08): short year, at most 16 characters for GST
    expect(formatNumber('OP', '2026-27', 91843, 7, true)).toBe('OP/26-27/0091843');
  });
});

describe('numbering (Neon test branch)', () => {
  it('gives consecutive numbers per series', async () => {
    const docType = uniqueDocType();
    await prisma.$transaction((tx) =>
      configureSeries(tx, { docType, prefix: 'INV', padding: 6, at: DEC_2026 }),
    );

    const a = await prisma.$transaction((tx) => next(tx, docType, DEC_2026));
    const b = await prisma.$transaction((tx) => next(tx, docType, DEC_2026));
    expect([a, b]).toEqual(['INV/2026-27/000001', 'INV/2026-27/000002']);
  });

  it('is gapless: a rolled-back transaction gives its number back', async () => {
    const docType = uniqueDocType();
    await prisma.$transaction((tx) =>
      configureSeries(tx, { docType, prefix: 'RCP', padding: 4, at: DEC_2026 }),
    );

    await expect(
      prisma.$transaction(async (tx) => {
        await next(tx, docType, DEC_2026);
        throw new Error('payment failed');
      }),
    ).rejects.toThrow('payment failed');

    expect(await prisma.$transaction((tx) => next(tx, docType, DEC_2026))).toBe('RCP/2026-27/0001');
  });

  it('starts a new series on 1 April (IST) with the same prefix and padding', async () => {
    const docType = uniqueDocType();
    await prisma.$transaction((tx) =>
      configureSeries(tx, { docType, prefix: 'UHID', padding: 5, at: DEC_2026 }),
    );
    await prisma.$transaction((tx) => next(tx, docType, DEC_2026));

    const lastDay = new Date('2027-03-31T18:29:00Z'); // 31-03-2027 23:59 IST
    const firstDay = new Date('2027-03-31T18:30:00Z'); // 01-04-2027 00:00 IST
    expect(await prisma.$transaction((tx) => next(tx, docType, lastDay))).toBe('UHID/2026-27/00002');
    expect(await prisma.$transaction((tx) => next(tx, docType, firstDay))).toBe('UHID/2027-28/00001');
    expect(await prisma.$transaction((tx) => next(tx, docType, firstDay))).toBe('UHID/2027-28/00002');
  });

  it('refuses a document type that has no series', async () => {
    await expect(prisma.$transaction((tx) => next(tx, uniqueDocType(), DEC_2026))).rejects.toMatchObject({
      status: 409,
      code: 'NUMBER_SERIES_NOT_CONFIGURED',
    });
  });

  it('200 concurrent calls give 200 unique, consecutive numbers', async () => {
    const docType = uniqueDocType();
    await prisma.$transaction((tx) =>
      configureSeries(tx, { docType, prefix: 'INV', padding: 6, at: DEC_2026 }),
    );

    // Each call is its own transaction; they queue on the row lock (SELECT ... FOR UPDATE).
    const numbers = await Promise.all(
      Array.from({ length: 200 }, () =>
        prisma.$transaction((tx) => next(tx, docType, DEC_2026), { maxWait: 290_000, timeout: 290_000 }),
      ),
    );

    const values = numbers.map((n) => Number(n.split('/')[2])).sort((x, y) => x - y);
    expect(new Set(numbers).size).toBe(200);
    expect(values).toEqual(Array.from({ length: 200 }, (_, i) => i + 1));
    const row = await prisma.numberSequence.findFirstOrThrow({ where: { docType } });
    expect(row.nextValue).toBe(201);
  }, 300_000); // ~2.5 min over the network to Neon; 5 min limit leaves headroom (decision 2026-12-06)
});
