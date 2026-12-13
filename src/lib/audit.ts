import type { Request } from 'express';
import { Prisma } from '../generated/prisma/client.js';
import { toJsonValue } from './json.js';
import type { Tx } from './prisma.js';

export type AuditEntry = {
  /** who did it (null for system jobs and failed logins) */
  actorId?: string | null;
  /** what happened: "create", "update", "cancel", "login.success", "login.failure" ... */
  action: string;
  /** which table / thing, e.g. "patient", "billing_invoice" */
  entity: string;
  entityId: string;
  /** state before and after the change (null / omitted for creates and reads) */
  before?: unknown;
  after?: unknown;
  ip?: string | null;
  requestId?: string | null;
};

const json = (v: unknown) =>
  v === undefined ? undefined : v === null ? Prisma.JsonNull : (toJsonValue(v) as Prisma.InputJsonValue);

/**
 * Writes one audit row inside the caller's transaction, so the change and its audit record are saved
 * together or not at all:
 *
 *   await prisma.$transaction(async (tx) => {
 *     const after = await tx.patient.update({ ... });
 *     await audit(tx, { ...auditMeta(req), action: 'update', entity: 'patient', entityId: after.id, before, after });
 *   });
 *
 * core_audit_logs is append-only: a database trigger rejects UPDATE and DELETE.
 */
export async function audit(tx: Tx, entry: AuditEntry): Promise<void> {
  await tx.auditLog.create({
    data: {
      actorId: entry.actorId ?? null,
      action: entry.action,
      entity: entry.entity,
      entityId: entry.entityId,
      before: json(entry.before),
      after: json(entry.after),
      ip: entry.ip ?? null,
      requestId: entry.requestId ?? null,
    },
  });
}

/** actorId, ip and requestId taken from the request: spread into audit(). */
/** Takes only the fields it reads, so it accepts any validated request type. */
export type AuditRequest = Pick<Request, 'user' | 'ip' | 'requestId'>;
export const auditMeta = (req: AuditRequest) => ({
  actorId: req.user?.id ?? null,
  ip: req.ip ?? null,
  requestId: req.requestId,
});

/**
 * The audit rows of some records, oldest first, for a history panel (e.g. a bill with its payments and refunds).
 * Read-only; `before` / `after` stay in the table (only a reason or note is passed on).
 */
export async function auditTrail(db: Tx, refs: readonly { entity: string; ids: readonly string[] }[]) {
  const or = refs
    .filter((r) => r.ids.length)
    .map((r) => ({ entity: r.entity, entityId: { in: [...r.ids] } }));
  if (!or.length) return [];
  const rows = await db.auditLog.findMany({ where: { OR: or }, orderBy: { at: 'asc' }, take: 500 });
  return rows.map((r) => ({
    id: r.id,
    at: r.at,
    action: r.action,
    entity: r.entity,
    entityId: r.entityId,
    actorId: r.actorId,
    note: noteOf(r.after),
  }));
}

/** A reason or note written with the change, if the "after" state has one. */
function noteOf(after: unknown): string | null {
  if (!after || typeof after !== 'object') return null;
  const a = after as Record<string, unknown>;
  for (const k of ['cancelReason', 'decisionNote', 'differenceReason', 'reason', 'note']) {
    if (typeof a[k] === 'string' && a[k]) return a[k];
  }
  return null;
}
