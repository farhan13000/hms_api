import { afterAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { newId } from './ids.js';
import { prisma } from './prisma.js';
import { getSetting, setSetting } from './settings.js';

afterAll(async () => {
  await prisma.$disconnect();
});

describe('settings (Neon test branch)', () => {
  it('stores a value, reads it back through a schema and audits each change', async () => {
    const key = `test.discountLimit.${newId()}`;
    const actorId = newId();
    await prisma.$transaction((tx) => setSetting(tx, key, 10, { actorId }));
    await prisma.$transaction((tx) => setSetting(tx, key, 15, { actorId }));

    expect(await getSetting(key, z.number().int())).toBe(15);
    const audits = await prisma.auditLog.findMany({
      where: { entity: 'setting', entityId: key },
      orderBy: { at: 'asc' },
    });
    expect(audits.map((a) => [a.action, a.before, a.after])).toEqual([
      ['create', null, 10],
      ['update', 10, 15],
    ]);
  });

  it('uses the fallback when missing, and fails loudly on a missing or invalid value', async () => {
    const missing = `test.missing.${newId()}`;
    expect(await getSetting(missing, z.number(), 7)).toBe(7);
    await expect(getSetting(missing, z.number())).rejects.toMatchObject({ code: 'SETTING_MISSING' });

    const bad = `test.bad.${newId()}`;
    await prisma.$transaction((tx) => setSetting(tx, bad, 'eighteen'));
    await expect(getSetting(bad, z.number())).rejects.toMatchObject({ code: 'SETTING_INVALID' });
  });
});
