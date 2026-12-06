import { z } from 'zod';
import type { Prisma } from '../generated/prisma/client.js';
import { toJsonValue } from './json.js';
import { prisma, type Tx } from './prisma.js';

export const NotifyInput = z.object({
  channel: z.enum(['sms', 'email', 'whatsapp']),
  /** mobile number or email address */
  to: z.string().min(3).max(254),
  /** template name, e.g. "opd.token" (DLT-registered SMS templates come in Phase 7) */
  template: z.string().min(1).max(100),
  data: z.record(z.string(), z.unknown()).default({}),
});
export type NotifyInput = z.input<typeof NotifyInput>;

/**
 * Sends a message to a patient or staff member. For now it only records the message in core_notify_messages
 * with status "queued"; a real SMS / email / WhatsApp sender is plugged in later without changing callers.
 * Pass the caller's `tx` so the message is saved only if the business change is saved.
 * Returns the message id. The recipient is not logged (privacy).
 */
export async function send(input: NotifyInput, db: Tx = prisma): Promise<string> {
  const msg = NotifyInput.parse(input);
  const row = await db.notifyMessage.create({
    data: {
      channel: msg.channel,
      to: msg.to,
      template: msg.template,
      data: toJsonValue(msg.data) as Prisma.InputJsonValue,
    },
    select: { id: true },
  });
  return row.id;
}
