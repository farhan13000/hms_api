// The MAR schedule's writes (A12): planned doses are created when a medication order is placed, topped up while an
// open-ended order runs, and the future ones are cancelled when the order is stopped. Called by the EMR order
// service inside its transaction; it takes plain order data so it never imports the EMR module.
import { Prisma } from '../../generated/prisma/client.js';
import { prisma, type Tx } from '../../lib/prisma.js';
import { getAppSetting } from '../settings/service.js';
import { marSchedule, parseOrderFrequency, scheduleWindow, type SlotTimes } from './rules.js';

/** What the MAR needs to know about a medication order. */
export type MarOrder = {
  id: string;
  admissionId: string;
  patientId: string;
  frequency: string;
  prn: boolean;
  dose: number;
  startAt: Date;
  stopAt: Date | null;
  durationDays: number | null;
};

/**
 * Creates the planned doses of the order that are not there yet, up to its schedule window as of `now`
 * (unique (order, time) makes a repeat harmless). Returns how many were added. The caller reads the slot times
 * (setting nursing.marSlotTimes) before its transaction, so the transaction stays short.
 */
export async function scheduleDoses(
  tx: Tx,
  order: MarOrder,
  slotTimes: SlotTimes,
  now: Date = new Date(),
): Promise<number> {
  const freq = parseOrderFrequency(order.prn ? 'SOS' : order.frequency);
  if (!freq || freq.kind === 'PRN') return 0;
  const window = scheduleWindow(order, now);
  const planned = marSchedule(freq, order.dose, window, slotTimes, order.startAt);
  if (!planned.length) return 0;
  const { count } = await tx.nursingMarDose.createMany({
    data: planned.map((p) => ({
      orderId: order.id,
      admissionId: order.admissionId,
      patientId: order.patientId,
      scheduledAt: p.at,
      dose: new Prisma.Decimal(p.dose),
    })),
    skipDuplicates: true,
  });
  return count;
}

/** Tops up the schedule of running orders (the MAR is read); outside any caller's transaction. */
export async function topUpDoses(orders: readonly MarOrder[], now: Date = new Date()): Promise<number> {
  const slotTimes = await getAppSetting('nursing.marSlotTimes');
  let added = 0;
  for (const o of orders) {
    added += await prisma.$transaction((tx) => scheduleDoses(tx, o, slotTimes, now));
  }
  return added;
}

/** The order was stopped: its doses still due at or after `from` are cancelled. Returns how many. */
export async function cancelDosesFrom(tx: Tx, orderId: string, from: Date): Promise<number> {
  const { count } = await tx.nursingMarDose.updateMany({
    where: { orderId, status: 'DUE', scheduledAt: { gte: from } },
    data: { status: 'CANCELLED' },
  });
  return count;
}

/** Has any dose of the order been given? (A stopped order with none is CANCELLED, else DISCONTINUED.) */
export async function anyDoseGiven(tx: Tx, orderId: string): Promise<boolean> {
  return (await tx.nursingMarDose.count({ where: { orderId, status: 'GIVEN' } })) > 0;
}

/** Doses given per order (inpatient pharmacy, A13: what is left on the ward = supplied - given - returned). */
export async function givenDoseCounts(orderIds: readonly string[]): Promise<Map<string, number>> {
  if (!orderIds.length) return new Map();
  const rows = await prisma.nursingMarDose.groupBy({
    by: ['orderId'],
    where: { orderId: { in: [...orderIds] }, status: 'GIVEN' },
    _count: { _all: true },
  });
  return new Map(rows.map((r) => [r.orderId, r._count._all]));
}
