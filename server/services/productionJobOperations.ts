import { createHash } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { orderLineItems, orders, orderStatusPills, productionEvents, productionJobs, productionStationSteps, workflowStatusPillMappings } from '@shared/schema';
import { isTerminalProductionStatus } from '@shared/operationalState';
import { db } from '../db';
import { defineStaffProtected, defineStaffRead, StaffOperationError, type StaffOperationActor,
  StaffOperationRegistry, type StaffOperationTransaction } from '../operations';
import { canonicalProductionOperations as canonical } from './canonicalProductionOperations';
import { getProductionConfigForOrganization, getTimerStateForJob, previewProductionMaterialConsumption } from '../routes/production.shared';
import { isDesignOwnershipJob, isPrepressOwnershipJob } from './productionOwnership';
import { resolveProductionCompletionRoute } from './productionCompletionRouting';
import { completeOrdinaryProductionInTransaction } from './reviewedProductionCompletion';
import { previewStatusNotificationRecipients } from './orderStatusNotifications';
import { sealedReadEvidence, scopedReadEvidence } from '../operations/readEvidence';

const text = z.string().optional();
export const productionQueueQuery = z.object({ status: text, view: text, station: text, search: text,
  format:z.literal('summary').optional(),
  sortBy: z.enum(['newest', 'oldest', 'due_date', 'customer', 'priority', 'status']).optional(),
  sortDirection: z.enum(['asc', 'desc']).optional(), orderId: text, customerId: text, orderState: text,
  completion: z.enum(['all', 'unfinished', 'terminal']).optional(), productionOnly: z.boolean().optional() }).strict();
const target = z.object({ jobId: z.string().min(1) }).strict();
const complete = target.extend({ skipProduction: z.boolean().optional() });
const undo = target.extend({ reason: z.string().max(500).nullable().optional() });
const base = '/api/production/jobs';
const post = (suffix: string) => ({ method: 'POST' as const, path: `${base}/:jobId/${suffix}` });
const policy = { available: (actor: StaffOperationActor) => Boolean(actor.organizationRole && actor.organizationId && actor.userId),
  // The mounted registry requires a trusted internal tenant actor. Each native workflow
  // resolves and checks the target again under its own transaction/lock order.
  authorize: () => {}, version: '1' };

type Action = 'start' | 'pause' | 'complete' | 'undo';
export async function recoverableFulfillmentSuccessors(store: Pick<typeof db, 'select'>, organizationId: string, job: typeof productionJobs.$inferSelect) {
  if (!job.lineItemId) return [];
  return store.select({ id: productionJobs.id, status: productionJobs.status }).from(productionJobs).where(and(
    eq(productionJobs.organizationId, organizationId), eq(productionJobs.lineItemId, job.lineItemId), eq(productionJobs.stationKey, 'fulfillment'),
    inArray(productionJobs.status, ['queued','in_progress','paused']), inArray(productionJobs.id,
      store.select({ id: productionEvents.productionJobId }).from(productionEvents).where(and(eq(productionEvents.organizationId, organizationId),
        eq(productionEvents.type, 'intake'), sql`${productionEvents.payload}->>'previousJobId' = ${job.id}`))))).orderBy(productionJobs.id);
}
export async function describe(action: Action, actor: StaffOperationActor, input: { jobId: string; skipProduction?: boolean }, tx?: StaffOperationTransaction) {
  const store = tx ?? db;
  const { organizationId } = actor;
  const [job] = await store.select().from(productionJobs).where(and(eq(productionJobs.organizationId, organizationId), eq(productionJobs.id, input.jobId))).limit(1);
  if (!job) throw new StaffOperationError(404, 'Production job not found');
  const details: Record<string, unknown> = { jobId: job.id, status: job.status, station: job.stationKey, step: job.stepKey,
    orderId: job.orderId, lineItemId: job.lineItemId };
  let deliveryRevision = '';
  const block = (message: string): never => { throw new StaffOperationError(409, message); };
  if ((action === 'complete' || action === 'undo') && job.orderId) {
    const [order] = await store.select({ state: orders.state, status: orders.status, statusPillId: orders.statusPillId, customerId: orders.customerId,
      contactId: orders.contactId, routingTarget: orders.routingTarget }).from(orders).where(and(eq(orders.organizationId, organizationId), eq(orders.id, job.orderId)));
    if (!order) block('Parent Order not found');
    details.parentOrder = order;
    details.orderJobs = await store.select({ id: productionJobs.id, station: productionJobs.stationKey, status: productionJobs.status, step: productionJobs.stepKey }).from(productionJobs)
      .where(and(eq(productionJobs.organizationId, organizationId), eq(productionJobs.orderId, job.orderId))).orderBy(productionJobs.id);
    details.lines = await store.select({ id: orderLineItems.id, quantity: orderLineItems.quantity, status: orderLineItems.status, workflowState: orderLineItems.workflowState,
      productionBypassed: orderLineItems.productionBypassed }).from(orderLineItems).where(eq(orderLineItems.orderId, job.orderId)).orderBy(orderLineItems.id);
  }
  if (action === 'undo') {
    if (job.status !== 'done' || !job.completedAt || !job.previousStatus || !job.restoreUntil || job.restoreUntil.getTime() <= Date.now()) block('An unexpired recoverable completion is required');
    Object.assign(details, { restoredStatus: job.previousStatus, restoredStation: job.previousStation || job.stationKey, restoreUntil: job.restoreUntil?.toISOString() });
    details.fulfillmentSuccessorsToCancel = await recoverableFulfillmentSuccessors(store, organizationId, job);
  } else if (action === 'pause' || action === 'start') {
    if (action === 'start' && (isTerminalProductionStatus(job.status) || !job.lineItemId || !job.orderId)) block('A nonterminal job belonging to an Order line is required');
    const pause = action === 'pause' && ['flatbed', 'roll', 'wide_roll'].includes(job.stationKey.trim().toLowerCase()) && job.status === 'in_progress';
    if (action === 'start' || pause || job.status === 'paused') await canonical.assertStandaloneJob(store, organizationId, job.id);
    const timer = await getTimerStateForJob(organizationId, job.id, store);
    Object.assign(details, { timerRunning: timer.isRunning, runningSince: timer.runningSince ? new Date(timer.runningSince).toISOString() : null, nextStatus: pause ? 'paused' :
      action === 'start' && ['queued', 'paused'].includes(job.status) ? 'in_progress' : job.status });
  } else {
    if (isTerminalProductionStatus(job.status) || isDesignOwnershipJob(job) || isPrepressOwnershipJob(job) || job.stationKey.trim().toLowerCase() === 'proofing') block('This job cannot be completed from Production');
    if (job.status === 'queued' && !input.skipProduction) block('Queued work requires skipProduction');
    await canonical.assertStandaloneJob(store, organizationId, job.id);
    const [step] = await store.select({ triggers: productionStationSteps.triggers }).from(productionStationSteps).where(and(eq(productionStationSteps.organizationId, organizationId),
      eq(productionStationSteps.stationKey, job.stationKey), eq(productionStationSteps.key, job.stepKey), eq(productionStationSteps.active, true))).limit(1);
    const config = await getProductionConfigForOrganization(organizationId, store);
    const route = resolveProductionCompletionRoute({ stationKey: job.stationKey, stepKey: job.stepKey, finishingMode: config.finishingMode, triggers: step?.triggers ?? [] });
    if (route.kind === 'missing_mapping') block('Configure an on-complete route before completing this job');
    Object.assign(details, { route, skipProduction: input.skipProduction === true });
    details.materials = job.orderId && job.lineItemId ? await previewProductionMaterialConsumption(store, { organizationId, orderId: job.orderId, lineItemId: job.lineItemId, productionJobId: job.id }) : [];
    const trigger = route.kind === 'route' && route.route.stationKey === 'fulfillment' ? 'sent_to_fulfillment' : job.stationKey === 'fulfillment' ? 'production_completed' : null;
    if (trigger) {
      const [automation] = await store.select({ pillId: orderStatusPills.id, label: orderStatusPills.name, target: workflowStatusPillMappings.targetStatusKey, enabled: workflowStatusPillMappings.isActive,
        overwriteException: workflowStatusPillMappings.overwriteExceptionStatus, targetActive: orderStatusPills.isActive, customerVisible: orderStatusPills.customerVisible,
        notificationEligible: orderStatusPills.notificationTriggerEligible, notificationRules: orderStatusPills.notificationRules }).from(workflowStatusPillMappings)
        .leftJoin(orderStatusPills, and(eq(orderStatusPills.organizationId, organizationId), eq(orderStatusPills.key, workflowStatusPillMappings.targetStatusKey)))
        .where(and(eq(workflowStatusPillMappings.organizationId, organizationId), eq(workflowStatusPillMappings.triggerKey, trigger)));
      details.automation = { trigger, mapping: automation ?? null };
      if (automation?.enabled && automation.pillId && job.orderId) {
        const targets = await previewStatusNotificationRecipients(store, organizationId, job.orderId, automation.pillId);
        deliveryRevision = createHash('sha256').update(JSON.stringify(targets)).digest('hex');
        // Recipient addresses do not belong in a conversation or reusable receipt.
        details.eligibleNotifications = targets.map(({kind,id}) => ({kind,recipientId:id}));
      }
    }
  }
  return { summary: `${action[0].toUpperCase()}${action.slice(1)} production job ${job.id} at ${job.stationKey}`, details,
    revision: createHash('sha256').update(JSON.stringify([action, job.updatedAt, details, deliveryRevision])).digest('hex') };
}

const boardDisplayJob=z.object({id:z.string(),orderId:z.string(),orderNumber:z.string(),displayNumber:z.string().nullish(),customerName:z.string(),stationKey:z.string(),stepKey:z.string(),status:z.string(),qty:z.number().nullish(),standaloneProductionCompletedQuantity:z.number().int().nonnegative(),jobDescription:z.string().nullish(),dueDate:z.union([z.string(),z.date()]).nullish()});

function projectBoardDisplay(native:unknown) {
  // Select display scalars, never nested line snapshots, artwork or storage URLs.
  const {data:rows}=z.object({data:z.array(boardDisplayJob)}).parse(native);
  const byStation:Record<string,number>=Object.create(null),byStatus:Record<string,number>=Object.create(null);
  for(const row of rows){byStation[row.stationKey]=(byStation[row.stationKey]??0)+1;byStatus[row.status]=(byStatus[row.status]??0)+1;}
  return {matchingWithinBoard:rows.length,byStation,byStatus,truncated:rows.length>20,jobs:rows.slice(0,20).map(r=>({...r,sourceLink:{entityId:r.id,label:`Job for order ${r.displayNumber??r.orderNumber}`,href:`/production/jobs/${encodeURIComponent(r.id)}`}}))};
}

export function registerProductionJobOperations(registry: StaffOperationRegistry,
  read: (actor: StaffOperationActor, query: z.infer<typeof productionQueueQuery>) => Promise<unknown>,
  restore: (actor: StaffOperationActor, input: z.infer<typeof undo>, tx: StaffOperationTransaction) => Promise<unknown>) {
  registry.register(defineStaffRead({ ...policy, id: 'production.jobs.queue', description: 'Production board with native priority and due-date sorting. Summary rows include ordered quantity and standalone finished quantity. Run-member outcomes and order-wide remaining quantities belong to production runs and order reconciliation, not this board.',
    transports: [{ method: 'GET', path: base }], input: productionQueueQuery, read,
    requiresHistory: true,
    evidence: scopedReadEvidence(sealedReadEvidence('production.jobs.queue', productionQueueQuery, async (actor, query) => projectBoardDisplay(await read(actor, query))),
      result => (result as ReturnType<typeof projectBoardDisplay>).jobs.flatMap(job => [job.id, job.orderId]),
      async (actor, ids) => {
        if (!ids.length) return [];
        const [jobs, orderRows] = await Promise.all([
          db.select({id:productionJobs.id}).from(productionJobs).where(and(eq(productionJobs.organizationId,actor.organizationId),inArray(productionJobs.id,ids))),
          db.select({id:orders.id}).from(orders).where(and(eq(orders.organizationId,actor.organizationId),inArray(orders.id,ids))),
        ]);
        return [...jobs,...orderRows].map(row=>row.id);
      }),
    projectForDispatch:(_actor,native)=>projectBoardDisplay(native),
    sourceLinks:data=>(data as ReturnType<typeof projectBoardDisplay>).jobs.map(r=>r.sourceLink) }));
  registry.register(defineStaffProtected({ ...policy, id: 'production.jobs.start', input: target, transports: [post('start')],
    description: 'Start or resume individual work after ownership, parent, proof and credit checks.', effects: ['Start the timer; move queued or paused work into progress.'],
    preview: (a, i, tx) => describe('start', a, i, tx), execute: (a, i, tx) => canonical.startJobInTransaction(tx, { ...i, organizationId: a.organizationId, actorUserId: a.userId }) }));
  registry.register(defineStaffProtected({ ...policy, id: 'production.jobs.pause', input: target, transports: [post('stop')],
    description: 'Stop the current timer; pause an in-progress individual print job only.', effects: ['Record elapsed time; pause in-progress roll and flatbed work without routing a successor.'],
    preview: (a, i, tx) => describe('pause', a, i, tx), execute: (a, i, tx) => canonical.stopJobTimerInTransaction(tx, { ...i, organizationId: a.organizationId, actorUserId: a.userId }) }));
  registry.register(defineStaffProtected({ ...policy, id: 'production.jobs.complete', input: complete, transports: [post('complete')],
    description: 'Complete an individual production job through the configured station handoff.',
    effects: ['Stop timing and record completion and recovery metadata.', 'Apply material consumption and downstream routing, line and Order updates where applicable.', 'Apply configured status automation and enqueue eligible notifications for delivery after commit.'],
    preview: (a, i, tx) => describe('complete', a, i, tx), execute: async (a, i, tx) => (await completeOrdinaryProductionInTransaction(tx, { jobId: i.jobId,
      skipProduction: i.skipProduction === true, organizationId: a.organizationId, userId: a.userId, auditUserName: a.email, ipAddress: a.ipAddress, userAgent: a.userAgent })).completedJob }));
  registry.register(defineStaffProtected({ ...policy, id: 'production.jobs.undo', input: undo,
    transports: [post('undo-complete'), { method: 'POST', path: '/api/production-jobs/:jobId/undo-complete' }],
    description: 'Restore a completed job before its recovery window expires.', effects: ['Restore the saved station/status; cancel qualifying fulfillment successors created by this completion.', 'Reconcile Order readiness and append restoration audit history.'],
    preview: (a, i, tx) => describe('undo', a, i, tx), execute: restore }));
}
