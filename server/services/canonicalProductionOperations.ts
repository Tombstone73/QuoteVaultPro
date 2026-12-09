import { assertPhysicalProductionProofGate } from "./proofGateService";
import { completeActiveJob, findActiveJobForLineItem } from "./productionOwnership";
import { assertProductionCredit } from "./orderCreditHoldService";
import { and, eq, inArray, sql } from "drizzle-orm";

import { orderLineItems, productionJobs, productionRunMembers, productionRuns } from "@shared/schema";
import { db } from "../db";
import { appendEvent, getTimerStateForJob, toSeconds } from "../routes/production.shared";
import { isTerminalProductionStatus } from "@shared/operationalState";
import { ACTIVE_PRODUCTION_RUN_STATUSES } from "@shared/productionRunLifecycle";
import { assertParentOrderInProductionForJob } from "./orderProductionGate";
import { canonicalPrepressOperations } from "./canonicalPrepressOperations";
import { executeReviewedProductionIntake, previewReviewedProductionIntake, scheduleOrderLineItemsForProduction, type ReviewedProductionIntakeInput, type ExecuteReviewedProductionIntakeInput } from "./productionScheduling";
import { resolveProductionCompletionLineItemState } from "./productionCompletionLineItemState";
import { hasOperationalEventScope, recordOperationalDependency, withOperationalEventScope } from './operationalDependencyEvents';

type ProductionTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export class CanonicalProductionOperationError extends Error {
  constructor(message: string, readonly statusCode = 409, readonly code = "PRODUCTION_OPERATION_BLOCKED") {
    super(message);
  }
}

/** Shared production operation family for UI and confirmed Assistant adapters. */
export class CanonicalProductionOperations {
  /** Shared native review; authorization remains with the authenticated caller. */
  async previewIntakeLineItems(input: ReviewedProductionIntakeInput) {
    return previewReviewedProductionIntake(input);
  }

  async intakeLineItems(input: Parameters<typeof scheduleOrderLineItemsForProduction>[0]) {
    return scheduleOrderLineItemsForProduction(input);
  }

  async intakeReviewedLineItems(input: ExecuteReviewedProductionIntakeInput) {
    return executeReviewedProductionIntake(input);
  }

  async startJob(input: { organizationId: string; actorUserId?: string | null; jobId: string }) {
    return withOperationalEventScope(() => db.transaction((tx) => this.startJobInTransaction(tx, input)), { origin: 'staff' });
  }

  async assertStandaloneJob(tx: Pick<ProductionTransaction, 'select'>, organizationId: string, jobId: string) {
    const [member] = await tx.select({ id: productionRunMembers.id }).from(productionRunMembers)
      .innerJoin(productionRuns, eq(productionRuns.id, productionRunMembers.productionRunId))
      .where(and(eq(productionRunMembers.organizationId, organizationId), eq(productionRunMembers.productionJobId, jobId),
        inArray(productionRuns.status, [...ACTIVE_PRODUCTION_RUN_STATUSES]))).limit(1);
    if (member) throw new CanonicalProductionOperationError("Use the Combined Run controls for this job.", 409, "PRODUCTION_ACTIVE_RUN");
  }

  async stopJobTimer(input: { organizationId: string; actorUserId?: string | null; jobId: string }) {
    return db.transaction(tx => this.stopJobTimerInTransaction(tx, input));
  }

  async stopJobTimerInTransaction(tx: ProductionTransaction, input: { organizationId: string; actorUserId?: string | null; jobId: string }) {
    const { organizationId, jobId, actorUserId } = input;
      const scope = and(eq(productionJobs.organizationId, organizationId), eq(productionJobs.id, jobId));
      const [job] = await tx.select().from(productionJobs).where(scope).for("update").limit(1);
      if (!job) throw new CanonicalProductionOperationError("Production job not found.", 404, "PRODUCTION_JOB_NOT_FOUND");
      if (isTerminalProductionStatus(job.status)) return job;
      const station = job.stationKey.trim().toLowerCase();
      const pause = ["flatbed", "roll", "wide_roll"].includes(station) && job.status === "in_progress";
      if (pause || job.status === "paused") await this.assertStandaloneJob(tx, organizationId, jobId);
      const timer = await getTimerStateForJob(organizationId, jobId, tx);
      if (!timer.isRunning && !pause) return job;

      const now = new Date();
      const seconds = timer.isRunning ? toSeconds(now.getTime() - new Date(timer.runningSince).getTime()) : 0;
      if (timer.isRunning) {
        await appendEvent({ tx, organizationId, productionJobId: jobId, type: "timer_stopped", actorUserId: actorUserId ?? null,
          payload: { seconds } });
      }
      if (pause) {
        await appendEvent({ tx, organizationId, productionJobId: jobId, type: "status_changed", actorUserId: actorUserId ?? null,
          payload: { previousStatus: job.status, newStatus: "paused" } });
      }
      const [updated] = await tx.update(productionJobs).set({
        ...(pause ? { status: "paused" as const } : {}),
        totalSeconds: Number(job.totalSeconds || 0) + seconds,
        updatedAt: now,
      }).where(scope).returning();
      return updated;
  }

  async startJobInTransaction(tx: ProductionTransaction, input: { organizationId: string; actorUserId?: string | null; jobId: string }) {
    let [job] = await tx.select().from(productionJobs).where(and(
      eq(productionJobs.organizationId, input.organizationId),
      eq(productionJobs.id, input.jobId),
    )).limit(1);
    if (!job) throw new CanonicalProductionOperationError("Production job not found.", 404, "PRODUCTION_JOB_NOT_FOUND");
    if (!job.orderId || !job.lineItemId) throw new CanonicalProductionOperationError("Production job is missing its order line item.", 409, "PRODUCTION_JOB_LINE_ITEM_MISSING");
    if (isTerminalProductionStatus(job.status)) throw new CanonicalProductionOperationError("Job is terminal; reopen or restore first.", 409, "PRODUCTION_JOB_TERMINAL");
    const [line] = await tx.select({ productionBypassed: orderLineItems.productionBypassed }).from(orderLineItems)
      .where(and(eq(orderLineItems.id, job.lineItemId), eq(orderLineItems.orderId, job.orderId))).for("update").limit(1);
    if (!line) throw new CanonicalProductionOperationError("Production job line item was not found.", 409, "PRODUCTION_JOB_LINE_ITEM_MISSING");
    if (line.productionBypassed) throw new CanonicalProductionOperationError(
      "Production was bypassed for this line. Restore or reconcile the bypass before starting work.", 409, "PRODUCTION_BYPASSED",
    );
    [job] = await tx.select().from(productionJobs).where(and(
      eq(productionJobs.organizationId, input.organizationId), eq(productionJobs.id, input.jobId),
    )).for("update").limit(1);
    if (!job || !job.orderId || !job.lineItemId || isTerminalProductionStatus(job.status)) {
      throw new CanonicalProductionOperationError("Production ownership changed. Refresh before starting work.");
    }
    await this.assertStandaloneJob(tx, input.organizationId, job.id);
    await assertParentOrderInProductionForJob(tx, { organizationId: input.organizationId, job, action: "start production job" });
    const currentOwner = await findActiveJobForLineItem(tx, { organizationId: input.organizationId, lineItemId: job.lineItemId });
    if (currentOwner?.id !== job.id) throw new CanonicalProductionOperationError("Production ownership changed. Refresh before starting work.");
    await assertPhysicalProductionProofGate(tx, { organizationId: input.organizationId, lineItemId: job.lineItemId, stationKey: job.stationKey, stepKey: job.stepKey });
    const timerState = await getTimerStateForJob(input.organizationId, input.jobId, tx);
    if (timerState.isRunning && job.status !== "paused") return job;
    await assertProductionCredit(tx, { organizationId: input.organizationId, orderId: job.orderId, stationKey: job.stationKey, stepKey: job.stepKey });
    const now = new Date();
    if (!timerState.isRunning) {
      await appendEvent({ tx, organizationId: input.organizationId, productionJobId: job.id, type: "timer_started", actorUserId: input.actorUserId ?? null });
    }
    if (job.status === "paused") {
      await appendEvent({ tx, organizationId: input.organizationId, productionJobId: job.id, type: "status_changed", actorUserId: input.actorUserId ?? null,
        payload: { previousStatus: "paused", newStatus: "in_progress" } });
    }
    await tx.update(productionJobs).set({
      status: job.status === "queued" || job.status === "paused" ? "in_progress" : job.status,
      startedAt: job.startedAt ?? now,
      updatedAt: now,
    }).where(and(eq(productionJobs.organizationId, input.organizationId), eq(productionJobs.id, job.id)));
    const [updated] = await tx.select().from(productionJobs).where(and(eq(productionJobs.organizationId, input.organizationId), eq(productionJobs.id, job.id))).limit(1);
    return updated;
  }

  /** Records physically finished units from the locked Fulfillment override.
   * Keep partial work on its current owner. Retire a fully reconciled owner
   * without recording its station as completed or creating a replacement job. */
  async recordAdministrativeCompletionInTransaction(tx: ProductionTransaction, input: {
    organizationId: string; orderId: string; lineItemId: string; actorUserId: string;
    quantity: number; outstandingQuantity: number; ownerId: string | null; clientRequestId: string;
  }) {
    const { organizationId, orderId, lineItemId, actorUserId, quantity, outstandingQuantity, ownerId, clientRequestId } = input;
    if (!Number.isSafeInteger(quantity) || quantity <= 0 || quantity > outstandingQuantity) {
      throw new CanonicalProductionOperationError('Administrative completion exceeds the outstanding production quantity.');
    }
    const fullyCompleted = quantity === outstandingQuantity;
    if (fullyCompleted && ownerId) {
      const owner = await completeActiveJob(tx, {
        organizationId, lineItemId, actorUserId, outcome: 'void', source: 'fulfillment_production_override',
        reason: 'Finished outside the tracked production route',
      });
      if (owner?.id !== ownerId) throw new CanonicalProductionOperationError('Production ownership changed. Refresh before completing work.');
      await appendEvent({ tx, organizationId, productionJobId: ownerId, type: 'note', actorUserId,
        payload: { eventType: 'production_owner_administratively_retired', source: 'fulfillment_production_override',
          orderId, lineItemId, clientRequestId, quantity, previousStation: owner.stationKey, previousStatus: owner.status } });
    }
    const [line] = await tx.update(orderLineItems).set({
      standaloneProductionCompletedQuantity: sql`${orderLineItems.standaloneProductionCompletedQuantity} + ${quantity}`,
      ...(fullyCompleted ? resolveProductionCompletionLineItemState('fulfillment') : null),
      updatedAt: new Date(),
    }).where(and(eq(orderLineItems.orderId, orderId), eq(orderLineItems.id, lineItemId)))
      .returning({ id: orderLineItems.id });
    if (!line) throw new CanonicalProductionOperationError('Order line not found.', 404, 'LINE_ITEM_NOT_FOUND');
    if (hasOperationalEventScope()) recordOperationalDependency({ organizationId, entityId: orderId,
      dependencies: ['fulfillment.queue'], origin: 'staff' });
    return { fullyCompleted };
  }

  async addJobNote(input: { organizationId: string; actorUserId: string; jobId: string; note: string; source: "ui" | "assistant" }) {
    return db.transaction(async (tx) => {
      const [job] = await tx.select({ id: productionJobs.id }).from(productionJobs).where(and(eq(productionJobs.organizationId, input.organizationId), eq(productionJobs.id, input.jobId))).limit(1);
      if (!job) throw new CanonicalProductionOperationError("Production job not found.", 404, "PRODUCTION_JOB_NOT_FOUND");
      await appendEvent({ tx, organizationId: input.organizationId, productionJobId: job.id, type: "note", actorUserId: input.actorUserId, payload: { text: input.note, actorUserId: input.actorUserId, source: input.source } });
      await tx.update(productionJobs).set({ updatedAt: new Date() }).where(and(eq(productionJobs.organizationId, input.organizationId), eq(productionJobs.id, job.id)));
      return job;
    });
  }

  returnLineItemToPrepress(input: { organizationId: string; actorUserId: string; lineItemId: string; reason: string }) {
    return canonicalPrepressOperations.returnLineItemFromProduction(input);
  }
}

export const canonicalProductionOperations = new CanonicalProductionOperations();

export function renderCanonicalProductionOperationMigrationMarkdown() {
  return `# Shared canonical Production operations\n\n| Operation | Shared users | State owner | AI scope |\n|---|---|---|---|\n| \`production.intake_line_items.v1\` | Production UI and Assistant | Existing scheduler/routing services | GO-confirmed existing command |\n| \`production.start_job.v1\` | Production UI and Assistant | Parent-order gate, timer state, job event stream | GO-confirmed queued-job start only |\n| \`production.add_job_note.v1\` | Assistant adapter | Existing production event stream | GO-confirmed append-only note |\n| \`prepress.return_from_production.v1\` | Production board and Assistant | Combined-run-safe return service | GO-confirmed one-line edit return only |\n\nCompletion, reopen/recovery, station assignment, and combined-run management retain their existing specialized UI services and are not broadened to AI.\n`;
}
