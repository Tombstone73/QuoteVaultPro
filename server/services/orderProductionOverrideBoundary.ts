import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { auditLogs, orderLineItems, orders, productionEvents, productionJobs } from '@shared/schema';
import { appendEvent } from '../productionHelpers';
import { stageProductionJobOperationalDependencies } from './productionOperationalDependencies';
import { resolvePostPrepressProductionRoute } from './productionRoutingResolver';
import { routeLineItemToProduction } from './productionRoutingService';

/** Match canonical production's line-before-parent order. Never hold the
 * parent while waiting for a line whose current owner needs that parent. */
export async function lockOrderProductionOverrideLines(tx: any, organizationId: string, orderId: string) {
  await tx.execute(sql`select set_config('lock_timeout', '3s', true), set_config('statement_timeout', '15s', true)`);
  await tx.select({id:orderLineItems.id}).from(orderLineItems)
    .innerJoin(orders,eq(orders.id,orderLineItems.orderId))
    .where(and(eq(orders.organizationId,organizationId),eq(orders.id,orderId)))
    .orderBy(orderLineItems.id).for('update',{of:orderLineItems});
}

export function productionOverrideRetryError(error: unknown) {
  let cause=error;
  for(let depth=0;depth<6 && cause && typeof cause==='object';depth++) {
    const code='code' in cause ? cause.code : null;
    if(code==='55P03' || code==='40P01' || code==='57014') return {
      status:409,code:code==='57014'?'PRODUCTION_OVERRIDE_TIMED_OUT':'PRODUCTION_OVERRIDE_BUSY',retryable:true,committed:false,
      message:'Production completion was rolled back because the job was busy or exceeded its processing limit. Refresh the live preview, then retry. No production changes from this attempt were committed.',
    };
    cause='cause' in cause ? cause.cause : null;
  }
  return null;
}

type Stage='preview'|'transaction'|'workflow_locks'|'bootstrap'|'job_completion'|'handoff'|'billing_projection';
/** Fixed stage names and aggregate counters only: no SQL, notes or customer data. */
export function productionOverrideTiming() {
  const started=performance.now(), stages:Partial<Record<Stage,{calls:number;durationMs:number}>>={};
  return {
    async run<T>(stage:Stage,operation:()=>Promise<T>):Promise<T> {
      const begin=performance.now();
      try{return await operation();}finally{
        const previous=stages[stage]??{calls:0,durationMs:0};
        stages[stage]={calls:previous.calls+1,durationMs:previous.durationMs+Math.round(performance.now()-begin)};
      }
    },
    finish(context:{organizationId?:string;orderId?:string;status:number}) {
      const safeId=(value:string|undefined)=>value && /^[A-Za-z0-9_-]{1,128}$/.test(value)?value:undefined;
      console.info('[OrderProductionOverrideTiming]',{organizationId:safeId(context.organizationId),orderId:safeId(context.orderId),status:context.status,durationMs:Math.round(performance.now()-started),stages});
    },
  };
}

/**
 * Creates the final Production owner for an authorized Order-level override.
 * Prerequisite jobs are voided (never marked normally complete) and both the
 * event stream and audit log retain the exact stages that were bypassed.
 */
export async function bypassOrderProductionPrerequisites(tx: any, args: {
    organizationId: string;
    orderId: string;
    line: any;
    activePrerequisiteJob: any | null;
    bypassedStages: string[];
    actorUserId: string;
    actorUserName: string | null;
    closeJobOverride?: boolean;
    sourceInvoiceId?: string | null;
    productionBootstrap?: boolean;
    /** Present only for the narrowly-scoped historical terminal-parent repair. */
    historicalRepairEvidence?: { eventId: string; auditId: string } | null;
}) {
    const now = new Date();
    const source = args.closeJobOverride
        ? "close_job_override_production_bootstrap" as const
        : "order_complete_production_override" as const;
    const activeJob = args.activePrerequisiteJob;

    if (activeJob) {
        const [lastTimer] = await tx
            .select({ createdAt: productionEvents.createdAt, type: productionEvents.type })
            .from(productionEvents)
            .where(and(
                eq(productionEvents.organizationId, args.organizationId),
                eq(productionEvents.productionJobId, activeJob.id),
                inArray(productionEvents.type, ["timer_started", "timer_stopped"]),
            ))
            .orderBy(desc(productionEvents.createdAt))
            .limit(1);

        let totalSeconds = Number(activeJob.totalSeconds) || 0;
        if (lastTimer?.type === "timer_started") {
            const elapsedSeconds = Math.max(0, Math.floor((now.getTime() - new Date(lastTimer.createdAt as any).getTime()) / 1000));
            totalSeconds += elapsedSeconds;
            await appendEvent({
                tx,
                organizationId: args.organizationId,
                productionJobId: activeJob.id,
                type: "timer_stopped",
                actorUserId: args.actorUserId,
                payload: {
                    seconds: elapsedSeconds,
                    source,
                    reason: "production_prerequisite_bypassed",
                },
            });
        }

        await tx
            .update(productionJobs)
            .set({
                status: "void",
                completedAt: now,
                completedByUserId: args.actorUserId,
                previousStatus: activeJob.status,
                previousStation: activeJob.stationKey,
                totalSeconds,
                updatedAt: now,
            })
            .where(and(eq(productionJobs.organizationId, args.organizationId), eq(productionJobs.id, activeJob.id)));
        stageProductionJobOperationalDependencies({ organizationId: args.organizationId, jobId: activeJob.id,
            previous: activeJob, next: { stationKey: activeJob.stationKey, status: 'void' }, origin: 'staff' });

        await appendEvent({
            tx,
            organizationId: args.organizationId,
            productionJobId: activeJob.id,
            type: "note",
            actorUserId: args.actorUserId,
            payload: {
                eventType: "production_prerequisites_bypassed",
                source,
                orderId: args.orderId,
                lineItemId: args.line.id,
                bypassedStages: args.bypassedStages,
                previousStationKey: activeJob.stationKey,
                previousStepKey: activeJob.stepKey,
                previousStatus: activeJob.status,
                actorUserId: args.actorUserId,
                bypassedAt: now.toISOString(),
            },
        });
    }

    await tx
        .update(orderLineItems)
        .set({
            workflowState: "ready_for_production",
            status: "in_production",
            designStatus: args.bypassedStages.includes("Design") ? "bypassed" : args.line.designStatus,
            requiresDesign: args.bypassedStages.includes("Design") ? false : args.line.requiresDesign,
            requiresProofApproval: args.bypassedStages.includes("Proof") ? false : args.line.requiresProofApproval,
            requiresPrepress: args.bypassedStages.includes("Prepress") ? false : args.line.requiresPrepress,
            updatedAt: now,
        } as any)
        .where(eq(orderLineItems.id, args.line.id));

    // The canonical job completion workflow requires the parent to be in
    // production.  Keep this transition in the same transaction as the
    // administrative owner bootstrap, so a never-started Order never appears
    // in a live shop queue between separate requests.
    await tx
        .update(orders)
        .set({
            state: "open",
            status: "in_production",
            routingTarget: null,
            productionCompletedAt: null,
            updatedAt: now,
        } as any)
        .where(and(
            eq(orders.organizationId, args.organizationId),
            eq(orders.id, args.orderId),
            eq(orders.state, "open"),
        ));

    const route = await resolvePostPrepressProductionRoute({
        executor: tx,
        organizationId: args.organizationId,
        productTypeId: args.line.productTypeId,
        productTypeNameSnapshot: args.line.productType,
    });
    const productionOwner = await routeLineItemToProduction({
        tx,
        organizationId: args.organizationId,
        orderId: args.orderId,
        lineItemId: args.line.id,
        stationKey: route.stationKey,
        stepKey: route.stepKey,
        trigger: "line_item_status",
        actorUserId: args.actorUserId,
        extraEventPayload: {
            source,
            bypassedStages: args.bypassedStages,
            routingReason: "order_complete_production_override",
            historicalRepairEvidence: args.historicalRepairEvidence ?? null,
        },
    });

    if (productionOwner.ignoredDueToDone || ["done", "void", "canceled", "cancelled"].includes(String(productionOwner.status).toLowerCase())) {
        throw Object.assign(new Error("This line already has terminal production history at its routed station, so an administrative owner could not be established. Review its production history and ownership before retrying; this attempt was rolled back."), {
            statusCode: 409,
            code: "PRODUCTION_BOOTSTRAP_REVIEW_REQUIRED",
            details: { lineItemId: args.line.id, productionJobId: productionOwner.jobId },
        });
    }

    await appendEvent({
        tx,
        organizationId: args.organizationId,
        productionJobId: productionOwner.jobId,
        type: "note",
        actorUserId: args.actorUserId,
        payload: {
            eventType: "production_prerequisites_bypassed",
            source,
            orderId: args.orderId,
            lineItemId: args.line.id,
            bypassedStages: args.bypassedStages,
            actorUserId: args.actorUserId,
            bypassedAt: now.toISOString(),
            historicalRepairEvidence: args.historicalRepairEvidence ?? null,
        },
    });

    await tx.insert(auditLogs).values({
        organizationId: args.organizationId,
        userId: args.actorUserId,
        userName: args.actorUserName,
        actionType: "ORDER_PRODUCTION_PREREQUISITES_BYPASSED",
        entityType: "order_line_item",
        entityId: args.line.id,
        entityName: args.line.description || null,
        description: `Production prerequisites bypassed by Order-level override: ${args.bypassedStages.join(", ")}.`,
        oldValues: {
            workflowState: args.line.workflowState,
            designStatus: args.line.designStatus,
            requiresDesign: args.line.requiresDesign,
            requiresProofApproval: args.line.requiresProofApproval,
            requiresPrepress: args.line.requiresPrepress,
        },
        newValues: {
            source,
            bypassedStages: args.bypassedStages,
            productionJobId: productionOwner.jobId,
            prerequisiteJobId: activeJob?.id ?? null,
            productionBootstrap: args.productionBootstrap === true,
            sourceInvoiceId: args.sourceInvoiceId ?? null,
            historicalRepairEvidence: args.historicalRepairEvidence ?? null,
        },
    } as any);

    return productionOwner;
}
