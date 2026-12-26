import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { auditLogs, orderLineItems, orders, productionEvents, productionJobs, productionStationSteps, products } from "@shared/schema";
import { isCanceledOrder, isTerminalProductionStatus } from "@shared/operationalState";
import { appendEvent, consumeReservedMaterialsForLineItem, getProductionConfigForOrganization, toSeconds } from "../routes/production.shared";
import { hasOperationalEventScope, recordOperationalDependency } from "./operationalDependencyEvents";
import { assertProductionCredit } from "./orderCreditHoldService";
import { hasOutstandingCanonicalProductionObligations, projectCanonicalProductionObligations } from "./orderProductionCompletionPolicy";
import { assertParentOrderInProductionForJob } from "./orderProductionGate";
import { resolveProductionCompletionLineItemState } from "./productionCompletionLineItemState";
import { resolveProductionCompletionRoute } from "./productionCompletionRouting";
import { assertStandaloneProductionJob } from "./productionJobGuards";
import { stageProductionJobOperationalDependencies } from "./productionOperationalDependencies";
import { isDesignOwnershipJob, isPrepressOwnershipJob } from "./productionOwnership";
import { routeLineItemToProduction } from "./productionRoutingService";
import { assertPhysicalProductionProofGate } from "./proofGateService";

/**
 * Canonical station key for the Fulfillment station.
 * Production jobs at non-prepress, non-design stations route here on completion.
 * Reaching fulfillment marks the line item fulfillment-ready/completed; the
 * fulfillment job still records the physical handoff separately.
 */
const FULFILLMENT_STATION_KEY = "fulfillment";
const COMPLETION_RECOVERY_HOURS = 24;

// Shared with the Order-level shortcut to repair the Order projection from
// existing canonical Production/Fulfillment handoff records without completing
// a fulfillment job.
export async function markOrderReadyForFulfillmentIfProductionComplete(
  tx: any,
  args: {
    organizationId: string;
    orderId: string;
    actorUserId: string;
    productionJobId: string | null;
  },
) {
  const remainingActiveProduction = await tx
    .select({ id: productionJobs.id })
    .from(productionJobs)
    .where(and(
      eq(productionJobs.organizationId, args.organizationId),
      eq(productionJobs.orderId, args.orderId),
      sql`lower(coalesce(${productionJobs.stationKey}, '')) <> ${FULFILLMENT_STATION_KEY}`,
      sql`lower(coalesce(${productionJobs.status}, '')) not in ('done', 'void', 'canceled', 'cancelled')`,
    ))
    .limit(1);

  if (remainingActiveProduction[0]) {
    return { changed: false, reason: "active_production_jobs_remaining" as const };
  }

  const productionLines = await tx
    .select({
      id: orderLineItems.id,
      lineItemRole: orderLineItems.lineItemRole,
      productionBypassed: orderLineItems.productionBypassed,
      requiresProductionJob: products.requiresProductionJob,
      workflowIntent: products.workflowIntent,
      workflowState: orderLineItems.workflowState,
      lifecycleStatus: orderLineItems.status,
    })
    .from(orderLineItems)
    .innerJoin(products, eq(products.id, orderLineItems.productId))
    .where(and(
      eq(orderLineItems.orderId, args.orderId),
      eq(products.organizationId, args.organizationId),
    ));
  const productionObligations = projectCanonicalProductionObligations({ lines: productionLines });
  if (hasOutstandingCanonicalProductionObligations(productionObligations)) {
    return { changed: false, reason: "production_line_obligations_remaining" as const };
  }

  const [order] = await tx
    .select({
      id: orders.id,
      state: orders.state,
      status: orders.status,
      canceledAt: orders.canceledAt,
      productionCompletedAt: orders.productionCompletedAt,
    })
    .from(orders)
    .where(and(eq(orders.organizationId, args.organizationId), eq(orders.id, args.orderId)))
    .for('update')
    .limit(1);

  if (!order || isCanceledOrder(order) || order.state === 'closed' || order.status === 'operationally_complete') {
    return { changed: false, reason: "order_missing_or_canceled" as const };
  }

  const nowIso = new Date().toISOString();
  await tx
    .update(orders)
    .set({
      state: "production_complete",
      status: "ready_for_shipment",
      routingTarget: FULFILLMENT_STATION_KEY,
      productionCompletedAt: order.productionCompletedAt ?? nowIso,
      updatedAt: sql`now()`,
    } as any)
    .where(and(eq(orders.organizationId, args.organizationId), eq(orders.id, args.orderId)));

  if (args.productionJobId) {
    await appendEvent({
      tx,
      organizationId: args.organizationId,
      productionJobId: args.productionJobId,
      type: "note",
      actorUserId: args.actorUserId,
      payload: {
        eventType: "order_ready_for_fulfillment",
        orderId: args.orderId,
        routingTarget: FULFILLMENT_STATION_KEY,
        previousOrderState: order.state ?? null,
        previousOrderStatus: order.status ?? null,
      },
    });
  }

  return { changed: true, reason: "order_marked_ready_for_fulfillment" as const };
}

export async function restoreOrderProductionStateAfterUndo(
  tx: any,
  args: {
    organizationId: string;
    orderId: string;
    actorUserId: string;
    productionJobId: string;
  },
) {
  const activeFulfillment = await tx
    .select({ id: productionJobs.id })
    .from(productionJobs)
    .where(and(
      eq(productionJobs.organizationId, args.organizationId),
      eq(productionJobs.orderId, args.orderId),
      eq(productionJobs.stationKey, FULFILLMENT_STATION_KEY),
      sql`lower(coalesce(${productionJobs.status}, '')) not in ('done', 'void', 'canceled', 'cancelled')`,
    ))
    .limit(1);

  if (activeFulfillment[0]) {
    return { changed: false, reason: "active_fulfillment_remains" as const };
  }

  await tx
    .update(orders)
    .set({
      state: "open",
      status: "in_production",
      routingTarget: null,
      productionCompletedAt: null,
      updatedAt: sql`now()`,
    } as any)
    .where(and(
      eq(orders.organizationId, args.organizationId),
      eq(orders.id, args.orderId),
      eq(orders.state as any, "production_complete"),
    ));

  await appendEvent({
    tx,
    organizationId: args.organizationId,
    productionJobId: args.productionJobId,
    type: "note",
    actorUserId: args.actorUserId,
    payload: {
      eventType: "order_fulfillment_readiness_restored_by_undo",
      orderId: args.orderId,
    },
  });

  return { changed: true, reason: "order_restored_to_production" as const };
}

// Shared by canonical completion and cancellation so a terminal job never
// retains an open timer or loses elapsed time.
export async function stopRunningProductionTimerInTransaction(tx: any, args: {
  organizationId: string; job: typeof productionJobs.$inferSelect; actorUserId: string | null; now: Date;
}) {
  const lastTimer = await tx
    .select({ createdAt: productionEvents.createdAt, type: productionEvents.type })
    .from(productionEvents)
    .where(and(
      eq(productionEvents.organizationId, args.organizationId),
      eq(productionEvents.productionJobId, args.job.id),
      inArray(productionEvents.type, ["timer_started", "timer_stopped"]),
    ))
    .orderBy(desc(productionEvents.createdAt))
    .limit(1);
  if (lastTimer[0]?.type !== "timer_started") return false;
  const deltaSeconds = toSeconds(args.now.getTime() - new Date(lastTimer[0].createdAt as any).getTime());
  await appendEvent({ tx, organizationId: args.organizationId, productionJobId: args.job.id, type: "timer_stopped", actorUserId: args.actorUserId, payload: { seconds: deltaSeconds } });
  await tx.update(productionJobs).set({ totalSeconds: (Number(args.job.totalSeconds) || 0) + deltaSeconds })
    .where(and(eq(productionJobs.organizationId, args.organizationId), eq(productionJobs.id, args.job.id)));
  return true;
}

// Callers own transaction scope and authorization. Completion owns the job,
// material consumption, audit events, and configured fulfillment handoff.
export async function completeProductionJobWorkflow(
  tx: any,
  args: {
    organizationId: string;
    userId: string;
    jobId: string;
    skipProduction: boolean | "auto";
    /** Order shortcut owns all line locks and must run the same canonical
     * parent obligation check once, after every member is complete. */
    deferParentHandoff?: { orderId: string };
    /** Order-level supervisory completion of never-started work. This records
     * explicit bypass provenance and must not consume materials that were not used. */
    manualOverride?: {
      source: "order_complete_production_override" | "close_job_override_production_bootstrap";
      bypassedPrerequisites: string[];
    } | null;
    /**
     * Used only by the UUID-targeted historical Close Job repair. That service
     * proves the terminal parent and legacy evidence before it calls this
     * canonical job workflow; ordinary callers must continue to pass through
     * the active-parent gate below.
     */
    historicalTerminalRepair?: { orderId: string };
    auditUserName?: string | null;
    ipAddress?: string | null;
    userAgent?: string | null;
    /** Physical completion reported at Fulfillment without a recorded Production start. */
    fulfillmentCompletion?: { quantity: number; clientRequestId: string; standaloneRemainingQuantity?: number };
  },
) {
  if (!args.organizationId) {
    throw Object.assign(new Error("Missing organization context"), { statusCode: 500 });
  }
  if (!args.userId) {
    throw Object.assign(new Error("User ID not found"), { statusCode: 401 });
  }

  const now = new Date();
  const restoreUntil = new Date(now.getTime() + COMPLETION_RECOVERY_HOURS * 60 * 60 * 1000);
  const jobRows = await tx
    .select()
    .from(productionJobs)
    .where(and(eq(productionJobs.organizationId, args.organizationId), eq(productionJobs.id, args.jobId)))
    .for("update")
    .limit(1);
  const job = jobRows[0];
  if (!job) throw Object.assign(new Error("Production job not found"), { statusCode: 404 });
  if (args.deferParentHandoff && args.deferParentHandoff.orderId !== job.orderId) {
    throw Object.assign(new Error("Production completion batch does not own this Order."), { statusCode: 409 });
  }
  if (args.historicalTerminalRepair && job.orderId !== args.historicalTerminalRepair.orderId) {
    throw Object.assign(new Error("Historical terminal repair may only complete a job owned by its UUID-targeted parent."), { statusCode: 409 });
  }
  if (job.status === "done") return job;
  if (isTerminalProductionStatus(job.status)) {
    throw Object.assign(new Error("Cannot complete a terminal production job."), { statusCode: 409 });
  }
  if (isDesignOwnershipJob(job) || isPrepressOwnershipJob(job) || String(job.stationKey).trim().toLowerCase() === "proofing") {
    const action = isDesignOwnershipJob(job) ? "Complete Design"
      : isPrepressOwnershipJob(job) ? "Complete Prepress, then Send to Print" : "the Proofing approval workflow";
    throw Object.assign(new Error(`Use ${action} for this job. Generic Production completion cannot perform its canonical handoff.`), {
      statusCode: 409, code: "PRODUCTION_MANAGED_COMPLETION_REQUIRED",
    });
  }
  if (job.lineItemId) {
    const [line] = await tx.select({ productionBypassed: orderLineItems.productionBypassed }).from(orderLineItems)
      .where(and(eq(orderLineItems.id, job.lineItemId), eq(orderLineItems.orderId, job.orderId))).limit(1);
    if (line?.productionBypassed) throw Object.assign(new Error("Production was bypassed for this line. Use the audited production conflict reconciliation first."), {
      statusCode: 409, code: "PRODUCTION_BYPASSED",
    });
  }

  if (!args.historicalTerminalRepair) await assertStandaloneProductionJob(tx, args.organizationId, job.id);

  if (!args.historicalTerminalRepair && !job.startedAt) {
    await assertProductionCredit(tx, { organizationId: args.organizationId, orderId: job.orderId, stationKey: job.stationKey, stepKey: job.stepKey });
  }

  const effectiveSkipProduction = args.skipProduction === "auto" ? job.status === "queued" : args.skipProduction;
  const manualOverride = args.manualOverride ?? null;

  const [stepDefinition] = await tx
    .select({ triggers: productionStationSteps.triggers })
    .from(productionStationSteps)
    .where(and(
      eq(productionStationSteps.organizationId, args.organizationId),
      eq(productionStationSteps.stationKey, String(job.stationKey ?? "")),
      eq(productionStationSteps.key, String(job.stepKey ?? "queued")),
      eq(productionStationSteps.active, true),
    ))
    .limit(1);
  const productionConfig = await getProductionConfigForOrganization(args.organizationId, tx);
  const completionRoute = resolveProductionCompletionRoute({
    stationKey: job.stationKey,
    stepKey: job.stepKey,
    finishingMode: productionConfig.finishingMode,
    triggers: stepDefinition?.triggers ?? [],
  });
  if (completionRoute.kind === "missing_mapping") {
    throw Object.assign(new Error(
      `Cannot complete ${completionRoute.stationKey}/${completionRoute.stepKey}: configure an on-complete route in Production & Operations settings.`,
    ), { statusCode: 409 });
  }

  if (!args.historicalTerminalRepair) {
    await assertParentOrderInProductionForJob(tx, {
      organizationId: args.organizationId,
      job,
      action: "complete production job",
    });
  }

  if (job.status === "queued" && !effectiveSkipProduction && !args.fulfillmentCompletion) {
    throw Object.assign(new Error("Cannot complete from queued without skipProduction"), { statusCode: 400 });
  }

  const fulfillmentCompletion = args.fulfillmentCompletion;
  if (fulfillmentCompletion?.standaloneRemainingQuantity !== undefined) {
    if (!job.lineItemId || fulfillmentCompletion.quantity <= 0 || fulfillmentCompletion.quantity > fulfillmentCompletion.standaloneRemainingQuantity) {
      throw Object.assign(new Error("The completion quantity exceeds this job's outstanding work."), { statusCode: 409 });
    }
    if (completionRoute.kind !== "route" || completionRoute.route.stationKey !== FULFILLMENT_STATION_KEY) {
      throw Object.assign(new Error("Production no longer routes directly to Fulfillment. Refresh and try again."), { statusCode: 409 });
    }
    if (!job.startedAt) {
      await assertPhysicalProductionProofGate(tx, {
        organizationId: args.organizationId, lineItemId: job.lineItemId, stationKey: job.stationKey, stepKey: job.stepKey,
      });
    }
    if (fulfillmentCompletion.quantity < fulfillmentCompletion.standaloneRemainingQuantity) {
      const [updated] = await tx.update(orderLineItems).set({
        standaloneProductionCompletedQuantity: sql`${orderLineItems.standaloneProductionCompletedQuantity} + ${fulfillmentCompletion.quantity}`,
        updatedAt: now,
      }).where(and(eq(orderLineItems.orderId, job.orderId), eq(orderLineItems.id, job.lineItemId)))
        .returning({ standaloneProductionCompletedQuantity: orderLineItems.standaloneProductionCompletedQuantity });
      await appendEvent({
        tx, organizationId: args.organizationId, productionJobId: job.id, type: "note", actorUserId: args.userId,
        payload: { eventType: "partial_production_completed", source: "fulfillment", ...fulfillmentCompletion,
          standaloneProductionCompletedQuantity: updated.standaloneProductionCompletedQuantity },
      });
      if (hasOperationalEventScope()) recordOperationalDependency({ organizationId: args.organizationId,
        dependencies: ['fulfillment.queue'], entityId: job.orderId, origin: 'staff' });
      return job;
    }
  }

  await stopRunningProductionTimerInTransaction(tx, { organizationId: args.organizationId, job, actorUserId: args.userId, now });

  await tx
    .update(productionJobs)
    .set({
      status: "done",
      completedAt: now,
      completedByUserId: args.userId,
      previousStatus: job.status,
      previousStation: job.stationKey,
      restoreUntil,
      restoredAt: null,
      restoredByUserId: null,
      restoreReason: null,
      updatedAt: now,
    })
    .where(and(eq(productionJobs.organizationId, args.organizationId), eq(productionJobs.id, args.jobId)));
  stageProductionJobOperationalDependencies({ organizationId: args.organizationId, jobId: job.id,
    previous: job, next: { stationKey: job.stationKey, status: 'done' }, origin: 'staff' });
  if (hasOperationalEventScope() && completionRoute.kind === 'route' && completionRoute.route.stationKey === FULFILLMENT_STATION_KEY) {
    recordOperationalDependency({ organizationId: args.organizationId,
      dependencies: ['fulfillment.queue'], entityId: job.orderId, origin: 'staff' });
  }

  if (job.lineItemId && job.orderId) {
    if (!manualOverride) {
      await consumeReservedMaterialsForLineItem(tx, {
        organizationId: args.organizationId,
        orderId: job.orderId,
        lineItemId: job.lineItemId,
        productionJobId: args.jobId,
        userId: args.userId,
      });
    }

    const [lineItem] = await tx
      .select({
        workflowState: orderLineItems.workflowState,
        status: orderLineItems.status,
      })
      .from(orderLineItems)
      .where(and(eq(orderLineItems.orderId, job.orderId), eq(orderLineItems.id, job.lineItemId)))
      .limit(1);

    if (lineItem && lineItem.workflowState !== "completed" && lineItem.workflowState !== "canceled") {
      const completingStationKey = String(job.stationKey ?? "").trim().toLowerCase();
      const isFulfillmentStation = completingStationKey === FULFILLMENT_STATION_KEY;

      if (isFulfillmentStation) {
        await tx
          .update(orderLineItems)
          .set({ workflowState: "completed", status: "complete", updatedAt: now })
          .where(eq(orderLineItems.id, job.lineItemId));

        await appendEvent({
          tx,
          organizationId: args.organizationId,
          productionJobId: args.jobId,
          type: "note",
          payload: {
            eventType: "workflow_transition",
            fromState: lineItem.workflowState,
            toState: "completed",
            lifecycleStatus: "complete",
            ownerAction: "completed",
            actorUserId: args.userId,
            metadata: {
              source: "fulfillment_job_complete",
              skipProduction: effectiveSkipProduction,
              previousLifecycleStatus: lineItem.status,
            },
          },
        });
      } else if (completionRoute.kind === "route") {
        const target = completionRoute.route;
        console.log(
          `[ProductionJobComplete] Station "${completingStationKey}" job ${args.jobId} complete - routing line item ${job.lineItemId} to ${target.stationKey}.`,
        );
        try {
          await routeLineItemToProduction({
            tx,
            organizationId: args.organizationId,
            orderId: job.orderId,
            lineItemId: job.lineItemId,
            stationKey: target.stationKey,
            stepKey: target.stepKey,
            trigger: "line_item_status",
            actorUserId: args.userId,
            extraEventPayload: {
              routingReason: "production_station_complete",
              completionRouteSource: target.source,
              previousStationKey: completingStationKey,
              previousJobId: args.jobId,
            },
          });

          const completionLineItemState = resolveProductionCompletionLineItemState(target.stationKey);
          if (completionLineItemState) {
            // A line that has completed its production route is fulfillment-ready.
            // Persist that terminal line state immediately so billing and order
            // summaries cannot remain stale while the fulfillment job is queued.
            await tx
              .update(orderLineItems)
              .set({ ...completionLineItemState, updatedAt: now })
              .where(eq(orderLineItems.id, job.lineItemId));

            await appendEvent({
              tx,
              organizationId: args.organizationId,
              productionJobId: args.jobId,
              type: "note",
              payload: {
                eventType: "workflow_transition",
                fromState: lineItem.workflowState,
                toState: "completed",
                lifecycleStatus: "complete",
                ownerAction: "routed_to_fulfillment",
                actorUserId: args.userId,
                metadata: {
                  source: "production_completion_routed_to_fulfillment",
                  previousLifecycleStatus: lineItem.status,
                  targetStationKey: FULFILLMENT_STATION_KEY,
                },
              },
            });

            if (!args.historicalTerminalRepair && !args.deferParentHandoff) {
              await markOrderReadyForFulfillmentIfProductionComplete(tx, {
                organizationId: args.organizationId,
                orderId: job.orderId,
                actorUserId: args.userId,
                productionJobId: args.jobId,
              });
            }
          }
        } catch (routeErr: any) {
          throw Object.assign(
            new Error(
              `[ProductionJobComplete] Cannot route line item ${job.lineItemId} to ${target.stationKey} after completing station "${completingStationKey}". ` +
              (routeErr?.message ?? String(routeErr)) +
              ` - ensure a station with key="${target.stationKey}" exists in Production Settings for this organization.`,
            ),
            { statusCode: routeErr?.statusCode ?? 409, cause: routeErr },
          );
        }
      }
    }
  }

  await tx.insert(auditLogs).values({
    organizationId: args.organizationId,
    userId: args.userId,
    userName: args.auditUserName || null,
    actionType: "UPDATE",
    entityType: "production_job",
    entityId: args.jobId,
    entityName: args.jobId,
    description: args.fulfillmentCompletion
      ? "Production physically completed from Fulfillment"
      : manualOverride
      ? "Production job completed by Order-level override"
      : effectiveSkipProduction ? "Production job completed (skip production)" : "Production job completed",
    oldValues: { status: job.status, stationKey: job.stationKey },
    newValues: {
      status: "done",
      completedAt: now.toISOString(),
      restoreUntil: restoreUntil.toISOString(),
      manualOverride,
      materialsConsumed: !manualOverride,
      fulfillmentCompletion: args.fulfillmentCompletion ?? null,
    },
    ipAddress: args.ipAddress || null,
    userAgent: args.userAgent || null,
  } as any);

  await appendEvent({
    tx,
    organizationId: args.organizationId,
    productionJobId: args.jobId,
    type: "note",
    actorUserId: args.userId,
    payload: {
      eventType: "production_job_completed",
      previousStatus: job.status,
      previousStation: job.stationKey,
      completedAt: now.toISOString(),
      restoreUntil: restoreUntil.toISOString(),
      skipProduction: effectiveSkipProduction,
      manualOverride,
      materialsConsumed: !manualOverride,
      fulfillmentCompletion: args.fulfillmentCompletion ?? null,
    },
  });

  const updatedRows = await tx
    .select()
    .from(productionJobs)
    .where(and(eq(productionJobs.organizationId, args.organizationId), eq(productionJobs.id, args.jobId)))
    .limit(1);
  return {
    ...updatedRows[0],
    nextStationKey: completionRoute.kind === "route" ? completionRoute.route.stationKey : null,
    nextStepKey: completionRoute.kind === "route" ? completionRoute.route.stepKey : null,
  };
}
