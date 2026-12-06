import { afterAll, describe, expect, it } from 'vitest';
import { send } from './notify.js';
import { prisma } from './prisma.js';

afterAll(async () => {
  await prisma.$disconnect();
});

describe('notify (Neon test branch)', () => {
  it('records the message as queued (no real SMS yet)', async () => {
    const id = await send({ channel: 'sms', to: '9876543210', template: 'opd.token', data: { token: 12 } });
    const row = await prisma.notifyMessage.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({
      channel: 'sms',
      template: 'opd.token',
      status: 'queued',
      data: { token: 12 },
    });
  });

  it('is saved only if the caller transaction commits', async () => {
    let id = '';
    await expect(
      prisma.$transaction(async (tx) => {
        id = await send({ channel: 'email', to: 'a@b.in', template: 'bill.ready' }, tx);
        throw new Error('bill failed');
      }),
    ).rejects.toThrow('bill failed');
    expect(await prisma.notifyMessage.findUnique({ where: { id } })).toBeNull();
  });

  it('rejects unknown channels', async () => {
    await expect(send({ channel: 'fax' as 'sms', to: '123', template: 't' })).rejects.toThrow();
  });
});
