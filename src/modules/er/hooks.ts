// Calls into the ER module from other modules, kept apart from service.ts so that IPD can call it without an import
// cycle (service.ts itself calls IPD to create the bed request and to admit).
import { Prisma } from '../../generated/prisma/client.js';
import { audit } from '../../lib/audit.js';
import type { Tx } from '../../lib/prisma.js';
import { moveOpenChargesToAdmission } from '../billing/service.js';

export const CHARGE_SOURCE = 'ER';
type Meta = { actorId: string; ip?: string | null; requestId?: string | null };

/** The charge refs an ER visit may have made: the registration fee (the visit id) and each treatment. */
export async function chargeRefsOf(tx: Tx, visitId: string): Promise<string[]> {
  const treatments = await tx.erTreatment.findMany({ where: { visitId }, select: { id: true } });
  return [visitId, ...treatments.map((t) => t.id)];
}

/**
 * IPD admitted a patient whose bed request came from the ER (source ER, sourceRef = the ER visit id), inside IPD's
 * admit transaction (spec M09 F4). The boarding ER visit closes (left the ER now) and its open charges move to the
 * inpatient account. Nothing happens when the visit is gone or already closed.
 */
export async function onAdmittedFromEr(
  tx: Tx,
  visitId: string,
  admission: { id: string; admittedAt: Date },
  meta: Meta,
): Promise<void> {
  await tx.$queryRaw`SELECT id FROM er_visits WHERE id = ${visitId}::uuid FOR UPDATE`;
  const visit = await tx.erVisit.findUnique({ where: { id: visitId } });
  if (!visit || visit.status === 'CLOSED') return;
  await tx.erVisit.update({
    where: { id: visitId },
    data: {
      status: 'CLOSED',
      disposition: 'ADMIT',
      dispositionAt: visit.dispositionAt ?? admission.admittedAt,
      admitDecisionAt: visit.admitDecisionAt ?? admission.admittedAt,
      admissionId: admission.id,
      leftErAt: admission.admittedAt,
      bayId: null,
      version: { increment: 1 },
    },
  });
  const moved = await moveOpenChargesToAdmission(
    tx,
    { sourceModule: CHARGE_SOURCE, sourceRefs: await chargeRefsOf(tx, visitId), admissionId: admission.id },
    meta,
  );
  await audit(tx, {
    ...meta,
    action: 'admitted',
    entity: 'er_visit',
    entityId: visitId,
    before: { status: visit.status },
    after: { status: 'CLOSED', admissionId: admission.id, chargesMoved: moved },
  });
}

/**
 * IPD cancelled a bed request that came from the ER, inside IPD's transaction: the boarding visit goes back to
 * treatment (the admit decision is undone; the ER decides again). Nothing happens for other requests.
 */
export async function onErRequestCancelled(
  tx: Tx,
  visitId: string,
  requestId: string,
  reason: string,
  meta: Meta,
): Promise<void> {
  await tx.$queryRaw`SELECT id FROM er_visits WHERE id = ${visitId}::uuid FOR UPDATE`;
  const visit = await tx.erVisit.findUnique({ where: { id: visitId } });
  if (!visit || visit.status !== 'BOARDING' || visit.admissionRequestId !== requestId) return;
  await tx.erVisit.update({
    where: { id: visitId },
    data: {
      status: 'IN_TREATMENT',
      disposition: null,
      dispositionDetails: Prisma.DbNull,
      dispositionAt: null,
      dispositionById: null,
      admitDecisionAt: null,
      admissionRequestId: null,
      version: { increment: 1 },
    },
  });
  await audit(tx, {
    ...meta,
    action: 'admit_request_cancelled',
    entity: 'er_visit',
    entityId: visitId,
    before: { status: 'BOARDING', admissionRequestId: requestId },
    after: { status: 'IN_TREATMENT', reason },
  });
}
