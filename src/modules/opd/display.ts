// Waiting-area TVs: device tokens and the public "now serving / next" board (spec W4, BR-13: tokens only).
import { createHash, randomBytes } from 'node:crypto';
import type { RequestHandler } from 'express';
import type { Prisma } from '../../generated/prisma/client.js';
import { audit } from '../../lib/audit.js';
import { notFound, unauthorized } from '../../lib/errors.js';
import { prisma } from '../../lib/prisma.js';
import { minuteOfDayIST, stringToDbDate } from '../../lib/time.js';
import { doctorBriefs } from '../masters/service.js';
import { creditMinutes, queueOrder } from './rules.js';
import { currentRoom, dayPlan, type Meta } from './schedule.js';
import { today } from './service.js';
import { getAppSetting } from '../settings/service.js';

const hash = (token: string) => createHash('sha256').update(token).digest('hex');
const iso = (d: Date) => d.toISOString();

type DeviceRow = Prisma.OpdDisplayDeviceGetPayload<object>;
const toDevice = (d: DeviceRow) => ({
  id: d.id,
  name: d.name,
  isActive: d.isActive,
  lastSeenAt: d.lastSeenAt ? iso(d.lastSeenAt) : null,
  createdAt: iso(d.createdAt),
});

export async function listDevices() {
  const rows = await prisma.opdDisplayDevice.findMany({ orderBy: [{ isActive: 'desc' }, { name: 'asc' }] });
  return { items: rows.map(toDevice) };
}

/** A new TV: a random 256-bit token, shown once; only its sha256 is stored (like refresh tokens). */
export async function createDevice(input: { name: string }, meta: Meta) {
  const token = randomBytes(32).toString('base64url');
  return prisma.$transaction(async (tx) => {
    const row = await tx.opdDisplayDevice.create({
      data: { name: input.name, tokenHash: hash(token), createdById: meta.actorId },
    });
    await audit(tx, {
      ...meta,
      action: 'create',
      entity: 'opd_display_device',
      entityId: row.id,
      after: toDevice(row),
    });
    return { ...toDevice(row), token };
  });
}

export async function deactivateDevice(id: string, meta: Meta) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.opdDisplayDevice.findUnique({ where: { id } });
    if (!before) throw notFound('DISPLAY_DEVICE_NOT_FOUND', 'Display device not found.');
    const row = await tx.opdDisplayDevice.update({ where: { id }, data: { isActive: false } });
    await audit(tx, {
      ...meta,
      action: 'deactivate',
      entity: 'opd_display_device',
      entityId: id,
      before: toDevice(before),
      after: toDevice(row),
    });
    return toDevice(row);
  });
}

/**
 * Lets a request in only with the token of an active display device (header X-Display-Token): 401
 * DISPLAY_TOKEN_INVALID otherwise. Last seen is written at most once a minute, not on every poll.
 */
export function requireDisplayDevice(): RequestHandler<Record<string, string>, unknown, unknown, unknown> {
  return async (req, _res, next) => {
    const token = req.get('x-display-token');
    const device = token
      ? await prisma.opdDisplayDevice.findUnique({ where: { tokenHash: hash(token) } })
      : null;
    if (!device?.isActive)
      return next(unauthorized('DISPLAY_TOKEN_INVALID', 'This display is not registered.'));
    const now = new Date();
    await prisma.opdDisplayDevice.updateMany({
      where: {
        id: device.id,
        OR: [{ lastSeenAt: null }, { lastSeenAt: { lt: new Date(now.getTime() - 60_000) } }],
      },
      data: { lastSeenAt: now },
    });
    next();
  };
}

/** Now serving (the latest call) and the next 5 tokens per doctor, in the asked order. Unknown doctors are left out. */
export async function getDisplay(doctorIds: string[]) {
  const now = new Date();
  const day = await today(now);
  const [doctors, visits, priority, emergency] = await Promise.all([
    doctorBriefs(doctorIds),
    prisma.opdVisit.findMany({
      where: {
        doctorId: { in: doctorIds },
        visitDate: stringToDbDate(day),
        status: { in: ['WAITING', 'CALLED', 'IN_CONSULT'] },
      },
      select: {
        doctorId: true,
        tokenNo: true,
        tokenLabel: true,
        status: true,
        calledAt: true,
        queueBaseAt: true,
        priorityFlags: true,
        room: true,
      },
    }),
    getAppSetting('opd.priorityCreditMinutes'),
    getAppSetting('opd.emergencyCreditMinutes'),
  ]);
  const minute = minuteOfDayIST(now);
  const boards = [];
  for (const id of doctorIds) {
    const doctor = doctors.get(id);
    if (!doctor) continue;
    const mine = visits.filter((v) => v.doctorId === id);
    const serving = mine
      .filter((v) => v.status !== 'WAITING')
      .sort((a, b) => (b.calledAt?.getTime() ?? 0) - (a.calledAt?.getTime() ?? 0))[0];
    const next = queueOrder(
      mine
        .filter((v) => v.status === 'WAITING')
        .map((v) => ({
          ...v,
          baseAt: v.queueBaseAt,
          creditMinutes: creditMinutes(v.priorityFlags, { priority, emergency }),
        })),
    ).slice(0, 5);
    const room = serving?.room ?? currentRoom((await dayPlan(prisma, id, day)).sessions, minute);
    boards.push({
      doctorId: id,
      doctorName: doctor.name,
      room,
      nowServing: serving?.tokenLabel ?? null,
      next: next.map((v) => v.tokenLabel),
    });
  }
  return { date: day, doctors: boards, updatedAt: iso(now) };
}
