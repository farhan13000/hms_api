import { afterAll, describe, expect, it } from 'vitest';
import { audit } from './audit.js';
import { newId } from './ids.js';
import { prisma } from './prisma.js';

afterAll(async () => {
  await prisma.$disconnect();
});

describe('audit (Neon test branch)', () => {
  it('writes the row inside the caller transaction, with before / after as JSON (BigInt-safe)', async () => {
    const entityId = newId();
    await prisma.$transaction(async (tx) => {
      await audit(tx, {
        actorId: newId(),
        action: 'update',
        entity: 'billing_invoice',
        entityId,
        before: { totalPaise: 10_000n, status: 'draft' },
        after: { totalPaise: 12_000n, status: 'final', at: new Date('2026-12-06T10:00:00Z') },
        ip: '127.0.0.1',
        requestId: 'req-1',
      });
    });

    const row = await prisma.auditLog.findFirstOrThrow({ where: { entityId } });
    expect(row).toMatchObject({
      action: 'update',
      entity: 'billing_invoice',
      ip: '127.0.0.1',
      requestId: 'req-1',
    });
    expect(row.before).toEqual({ totalPaise: 10_000, status: 'draft' });
    expect(row.after).toEqual({ totalPaise: 12_000, status: 'final', at: '2026-12-06T10:00:00.000Z' });
  });

  it('is rolled back with the transaction', async () => {
    const entityId = newId();
    await expect(
      prisma.$transaction(async (tx) => {
        await audit(tx, { action: 'create', entity: 'patient', entityId });
        throw new Error('business rule failed');
      }),
    ).rejects.toThrow('business rule failed');
    expect(await prisma.auditLog.count({ where: { entityId } })).toBe(0);
  });

  it('is append-only: the database rejects UPDATE and DELETE', async () => {
    const entityId = newId();
    await prisma.$transaction((tx) => audit(tx, { action: 'create', entity: 'patient', entityId }));

    await expect(
      prisma.auditLog.updateMany({ where: { entityId }, data: { action: 'tampered' } }),
    ).rejects.toThrow(/append-only/);
    await expect(prisma.auditLog.deleteMany({ where: { entityId } })).rejects.toThrow(/append-only/);
    expect(await prisma.auditLog.count({ where: { entityId, action: 'create' } })).toBe(1);
  });
});
