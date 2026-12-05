import { createHash } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { orders, productionJobs } from '@shared/schema';
import { isCanceledOrder, isTerminalProductionStatus } from '@shared/operationalState';
import { db } from '../db';
import { StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from '../operations';
import { lockWorkflowLines } from './workflowMutationLock';

/** Take workflow locks in the same line-before-job order as the native writers. */
export async function productionBoardReview(actor: StaffOperationActor, ids: string[], summary: string,
  tx?: StaffOperationTransaction, activeTicket = false) {
  const store = tx ?? db;
  const selected = Array.from(new Set(ids)).sort();
  const scope = and(eq(productionJobs.organizationId, actor.organizationId), inArray(productionJobs.id, selected));
  if (tx) {
    const lines = await tx.select({ id: productionJobs.lineItemId }).from(productionJobs).where(scope);
    await lockWorkflowLines(tx, actor.organizationId, lines.flatMap(r => r.id ? [r.id] : []));
  }
  const query = store.select({ id: productionJobs.id, station: productionJobs.stationKey, step: productionJobs.stepKey,
    status: productionJobs.status, orderId: productionJobs.orderId, lineItemId: productionJobs.lineItemId,
    printerId: productionJobs.assignedPrinterId, printer: productionJobs.assignedPrinterName, updatedAt: productionJobs.updatedAt,
  }).from(productionJobs).where(scope).orderBy(productionJobs.id);
  const jobs = await (tx ? query.for('update') : query);
  if (!selected.length || jobs.length !== selected.length) throw new StaffOperationError(404, 'Production job not found');
  if (activeTicket) {
    const [job] = jobs;
    const query = store.select({ state: orders.state, status: orders.status, canceledAt: orders.canceledAt }).from(orders)
      .where(and(eq(orders.organizationId, actor.organizationId), eq(orders.id, job.orderId)));
    const [order] = await (tx ? query.for('update') : query);
    if (!order || isCanceledOrder(order) || isTerminalProductionStatus(job.status)) throw new StaffOperationError(409, 'An active ticket requires a nonterminal job and a noncancelled order');
  }
  return { summary, details: { jobs }, revision: createHash('sha256').update(JSON.stringify(jobs)).digest('hex') };
}
