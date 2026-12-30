import { and, eq, inArray, sql } from "drizzle-orm";
import { auditLogs, orderLineItems, orders, productionJobs, productionRunMembers, productionRuns } from "@shared/schema";
import { isCanceledOrder, isTerminalProductionStatus } from "@shared/operationalState";
import { ACTIVE_PRODUCTION_RUN_STATUSES } from "@shared/productionRunLifecycle";
import { appendEvent, stopRunningProductionTimerInTransaction } from "../routes/production.shared";
import { FulfillmentDashboardRepo } from "./fulfillment/repository";
import { assertProductionCredit } from "./orderCreditHoldService";
import { assertParentOrderInProductionForJob } from "./orderProductionGate";
import { syncParentOrderForOperationalChildren } from "./orderWorkflowSyncService";
import { assertStandaloneProductionJob } from "./productionJobGuards";
import { stageProductionJobOperationalDependencies } from "./productionOperationalDependencies";
import { findAllActiveJobsForLineItem } from "./productionOwnership";
import { routeLineItemToProduction } from "./productionRoutingService";
import { assertPhysicalProductionProofGate } from "./proofGateService";
import { lockWorkflowLines } from "./workflowMutationLock";

/** Apply one job status transition in the transaction opened by its authorized caller. */
export async function updateProductionJobStatusWorkflow(
  tx: any,
  args: {
    organizationId: string;
    userId?: string | null;
    jobId: string;
    status: string;
    reason?: string | null;
    stepKey?: string | null;
    auditUserName?: string | null;
    ipAddress?: string | null;
    userAgent?: string | null;
    /** The owner/admin is retiring the whole Order, so no successor is needed. */
    administrativeClose?: true;
  },
) {
  if (args.status === 'canceled') await tx.execute(sql`select set_config('lock_timeout', '3s', true), set_config('statement_timeout', '15s', true)`);
  const [reference] = await tx.select({ lineItemId: productionJobs.lineItemId }).from(productionJobs).where(and(eq(productionJobs.organizationId, args.organizationId), eq(productionJobs.id, args.jobId))).limit(1);
  if (reference?.lineItemId) await lockWorkflowLines(tx, args.organizationId, [reference.lineItemId]);
  const now = new Date();
  const jobRows = await tx
    .select()
    .from(productionJobs)
    .where(and(eq(productionJobs.organizationId, args.organizationId), eq(productionJobs.id, args.jobId)))
    .for("update")
    .limit(1);
  const job = jobRows[0];
  if (!job) throw Object.assign(new Error("Production job not found"), { statusCode: 404 });
  if (isTerminalProductionStatus(job.status) && args.status !== job.status) {
    throw Object.assign(new Error("Cannot advance a terminal production job."), { statusCode: 409 });
  }

  if (args.status === "paused" && job.status !== "paused") {
    if (job.status !== "in_progress") throw Object.assign(new Error("Start the production job before pausing it."), { statusCode: 409 });
    await assertStandaloneProductionJob(tx, args.organizationId, job.id);
  }
  if (args.status === "in_progress" && job.lineItemId) await assertPhysicalProductionProofGate(tx, {
    organizationId: args.organizationId, lineItemId: job.lineItemId, stationKey: job.stationKey, stepKey: args.stepKey ?? job.stepKey,
  });
  const stepKeyUnchanged = args.stepKey === undefined || job.stepKey === args.stepKey;
  if (job.status === args.status && stepKeyUnchanged) return job;

  let retainProductionOwner = false;
  if (args.status === "canceled" && job.lineItemId) {
    const [run] = await tx.select({ id: productionRuns.id }).from(productionRunMembers)
      .innerJoin(productionRuns, eq(productionRuns.id, productionRunMembers.productionRunId))
      .where(and(eq(productionRunMembers.organizationId, args.organizationId), eq(productionRuns.organizationId, args.organizationId),
        eq(productionRunMembers.orderLineItemId, job.lineItemId), inArray(productionRuns.status, [...ACTIVE_PRODUCTION_RUN_STATUSES])))
      .limit(1);
    if (run) throw Object.assign(new Error("This line belongs to an active Combined Run. Resolve or return its member through the Combined Run workflow before canceling this job."), {
      statusCode: 409, code: "PRODUCTION_CANCELLATION_RUN_OWNED",
    });
    const [line] = await new FulfillmentDashboardRepo(tx).listLineEligibility(args.organizationId, { lineItemIds: [job.lineItemId] }, tx);
    if (!line || line.orderId !== job.orderId) throw Object.assign(new Error("The Order line ownership could not be verified. Refresh the Order before canceling work."), { statusCode: 409, code: "PRODUCTION_CANCELLATION_LINK_CONFLICT" });
    retainProductionOwner = !args.administrativeClose && line.projection.productionRequired && line.projection.productionCompleteQuantity < line.projection.orderedQuantity;
    if (retainProductionOwner) {
      const [parent] = await tx.select({ state: orders.state, status: orders.status, canceledAt: orders.canceledAt }).from(orders)
        .where(and(eq(orders.organizationId, args.organizationId), eq(orders.id, job.orderId))).for('update').limit(1);
      if (!parent || parent.state !== 'open' || isCanceledOrder(parent)) throw Object.assign(new Error("The parent Order requires workflow review before its production ownership can be changed."), { statusCode: 409, code: "PRODUCTION_CANCELLATION_PARENT_REVIEW" });
    }
  }

  if (args.status !== "canceled") {
    if (args.status === "in_progress" && job.lineItemId) {
      const [line] = await tx.select({ productionBypassed: orderLineItems.productionBypassed }).from(orderLineItems)
        .where(and(eq(orderLineItems.id, job.lineItemId), eq(orderLineItems.orderId, job.orderId))).limit(1);
      if (line?.productionBypassed) throw Object.assign(new Error("Production was bypassed for this line. Restore or reconcile the bypass before resuming work."), {
        statusCode: 409, code: "PRODUCTION_BYPASSED",
      });
    }
    await assertParentOrderInProductionForJob(tx, {
      organizationId: args.organizationId,
      job,
      action: "update production job status",
    });
  }

  if (args.status === "in_progress" || (args.status === "done" && !job.startedAt)) {
    await assertProductionCredit(tx, { organizationId: args.organizationId, orderId: job.orderId, stationKey: job.stationKey, stepKey: args.stepKey ?? job.stepKey });
  }
  if (args.status === "canceled" || args.status === "paused") {
    await stopRunningProductionTimerInTransaction(tx, { organizationId: args.organizationId, job, actorUserId: args.userId ?? null, now });
  }
  const updateData: any = { status: args.status, updatedAt: now };
  if (args.status === 'canceled') Object.assign(updateData, {
    previousStatus: job.status,
    completedAt: args.administrativeClose ? job.completedAt ?? now : now,
    completedByUserId: args.administrativeClose ? job.completedByUserId ?? args.userId ?? null : args.userId ?? null,
  });
  if (args.stepKey !== undefined) updateData.stepKey = args.stepKey;
  if (args.status === "in_progress" && !job.startedAt) updateData.startedAt = now;

  await tx
    .update(productionJobs)
    .set(updateData)
    .where(and(eq(productionJobs.organizationId, args.organizationId), eq(productionJobs.id, args.jobId)));
  stageProductionJobOperationalDependencies({ organizationId: args.organizationId, jobId: job.id,
    previous: job, next: { stationKey: job.stationKey, status: args.status }, origin: 'staff' });

  let replacementOwnerId: string | null = null;
  if (retainProductionOwner && job.lineItemId) {
    const owners = await findAllActiveJobsForLineItem(tx, { organizationId: args.organizationId, lineItemId: job.lineItemId });
    if (!owners.length) {
      // Reuse the same authoritative route. Never recycle canceled history or
      // choose a different station simply to make a cancellation succeed.
      await routeLineItemToProduction({ tx, organizationId: args.organizationId, orderId: job.orderId,
        lineItemId: job.lineItemId, stationKey: job.stationKey, stepKey: job.stepKey,
        trigger: 'line_item_status', actorUserId: args.userId ?? null,
        extraEventPayload: { source: 'production_cancellation_replacement', canceledJobId: job.id, reason: args.reason ?? null },
      });
    }
    const remainingOwners = await findAllActiveJobsForLineItem(tx, { organizationId: args.organizationId, lineItemId: job.lineItemId });
    if (remainingOwners.length !== 1 || remainingOwners[0].stationKey === "fulfillment") {
      throw Object.assign(new Error("Cancellation would leave this active Order line without one valid production owner. No changes were applied. Use Return for Correction to keep the line, or Cancel Work & Remove Line on the Order for a genuine duplicate."), {
        statusCode: 409, code: 'PRODUCTION_CANCELLATION_OWNER_REQUIRED',
      });
    }
    replacementOwnerId = remainingOwners[0].id;
    await syncParentOrderForOperationalChildren(tx, { organizationId: args.organizationId, orderId: job.orderId, actorUserId: args.userId, source: 'production_cancellation_replacement' });
  }

  await appendEvent({
    tx,
    organizationId: args.organizationId,
    productionJobId: args.jobId,
    type: "status_changed",
    payload: {
      previousStatus: job.status,
      newStatus: args.status,
      replacementOwnerId,
      orderLineRetained: retainProductionOwner,
      previousStepKey: job.stepKey,
      newStepKey: args.stepKey === undefined ? job.stepKey : args.stepKey,
      actorUserId: args.userId ?? null,
      reason: args.reason ?? null,
    },
  });

  await tx.insert(auditLogs).values({
    organizationId: args.organizationId,
    userId: args.userId ?? null,
    userName: args.auditUserName || null,
    actionType: "UPDATE",
    entityType: "production_job",
    entityId: args.jobId,
    entityName: args.jobId,
    description: `Production job status changed to ${args.status}`,
    oldValues: { status: job.status },
    newValues: { status: args.status, reason: args.reason ?? null, replacementOwnerId, orderLineRetained: retainProductionOwner },
    ipAddress: args.ipAddress || null,
    userAgent: args.userAgent || null,
  } as any);

  const updatedRows = await tx
    .select()
    .from(productionJobs)
    .where(and(eq(productionJobs.organizationId, args.organizationId), eq(productionJobs.id, args.jobId)))
    .limit(1);
  return updatedRows[0];
}
