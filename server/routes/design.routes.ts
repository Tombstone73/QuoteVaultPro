import type { Express } from "express";
import { and, asc, desc, eq, inArray, notInArray, sql } from "drizzle-orm";
import { z } from "zod";
import { createHash } from "node:crypto";
import {
  defineStaffRead,
  defineStaffProtected,
  staffOperationsFor,
  staffActorFromRequest,
  StaffOperationError,
  type StaffOperationActor,
  type StaffOperationTransaction,
} from "../operations";
import { lockWorkflowLines } from "../services/workflowMutationLock";

import {
  auditLogs,
  customers,
  lineItemFiles,
  materials,
  orderAttachments,
  orderAuditLog,
  orderLineItems,
  orders,
} from "@shared/schema";
import { db } from "../db";
import { withOperationalEventScope } from "../services/operationalDependencyEvents";

import { completeLineItemDesign, transitionLineItemWorkflowState } from "../services/lineItemWorkflowService";
import {
  autoSyncCanonicalProofForLineItem,
  loadLatestArtworkProofSource,
  resolveLineItemProofingTruth,
} from "../services/proofingService";
import { getLatestProofFeedbackByLineItemId } from "../services/proofFeedbackProjectionService";
import { buildDesignCostSummary, syncDesignCostSummary } from "../services/designCostSummaryService";
import { buildDesignWorkspaceState, designNoteKindSchema } from "../services/designWorkspaceState";
import { isDesignOwnershipJob, resolveActiveProductionOwners } from "../services/productionOwnership";
import { assertParentOrderInProduction } from "../services/orderProductionGate";
type Executor = typeof db | StaffOperationTransaction;
const getDesignLineItemContext = async (organizationId: string, lineItemId: string, executor: Executor = db) => {
  const [lineItem] = await executor
    .select({
      id: orderLineItems.id,
      orderId: orderLineItems.orderId,
      description: orderLineItems.description,
      updatedAt: orderLineItems.updatedAt,
      parentStatus: orders.status,
      status: orderLineItems.status,
      workflowState: orderLineItems.workflowState,
      designStatus: orderLineItems.designStatus,
    })
    .from(orderLineItems)
    .innerJoin(orders, eq(orderLineItems.orderId, orders.id))
    .where(and(eq(orderLineItems.id, lineItemId), eq(orders.organizationId, organizationId)))
    .limit(1);

  return lineItem ?? null;
};

const listDesignAuditRows = async (organizationId: string, lineItemId: string, executor: Executor = db) => {
  return executor
    .select({
      id: auditLogs.id,
      createdAt: auditLogs.createdAt,
      actionType: auditLogs.actionType,
      entityType: auditLogs.entityType,
      description: auditLogs.description,
      userName: auditLogs.userName,
      newValues: auditLogs.newValues,
    })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.organizationId, organizationId),
        eq(auditLogs.entityType, "order_line_item"),
        eq(auditLogs.entityId, lineItemId),
      ),
    )
    .orderBy(asc(auditLogs.createdAt), asc(auditLogs.id));
};

const insertDesignAuditLog = async (args: {
  organizationId: string;
  userId: string;
  userName: string | null;
  actor: StaffOperationActor;
  tx: StaffOperationTransaction;
  lineItemId: string;
  actionType: string;
  description: string;
  newValues?: any;
  oldValues?: any;
}) => {
  await args.tx.insert(auditLogs).values({
    organizationId: args.organizationId,
    userId: args.userId,
    userName: args.userName,
    actionType: args.actionType,
    entityType: "order_line_item",
    entityId: args.lineItemId,
    entityName: `Line item ${args.lineItemId}`,
    description: args.description,
    oldValues: args.oldValues ?? null,
    newValues: args.newValues ?? null,
    ipAddress: args.actor.ipAddress || null,
    userAgent: args.actor.userAgent || null,
  } as any);
};

const insertDesignTimelineLog = async (args: {
  tx: StaffOperationTransaction;
  orderId: string;
  orderLineItemId: string;
  actorUserId: string;
  actionType: string;
  previousDesignStatus?: string | null;
  newDesignStatus?: string | null;
  sessionId?: string | null;
  note?: string | null;
  reason?: string | null;
  metadata?: Record<string, unknown>;
}) => {
  await args.tx.insert(orderAuditLog).values({
    orderId: args.orderId,
    orderLineItemId: args.orderLineItemId,
    userId: args.actorUserId,
    actionType: args.actionType,
    fromStatus: args.previousDesignStatus ?? null,
    toStatus: args.newDesignStatus ?? null,
    note: args.note ?? args.reason ?? null,
    metadata: {
      orderId: args.orderId,
      orderLineItemId: args.orderLineItemId,
      previousDesignStatus: args.previousDesignStatus ?? null,
      newDesignStatus: args.newDesignStatus ?? null,
      actorUserId: args.actorUserId,
      sessionId: args.sessionId ?? null,
      note: args.note ?? null,
      reason: args.reason ?? null,
      ...(args.metadata ?? {}),
    },
  } as any);
};

const buildDesignWorkspacePayload = async (args: {
  organizationId: string;
  lineItem: NonNullable<Awaited<ReturnType<typeof getDesignLineItemContext>>>;
}) => {
  const auditRows = await listDesignAuditRows(args.organizationId, args.lineItem.id);
  const workspace = buildDesignWorkspaceState({ lineItem: args.lineItem, auditRows });
  const latestProofFeedback = await getLatestProofFeedbackByLineItemId({
    organizationId: args.organizationId,
    lineItemId: args.lineItem.id,
  });
  const designCostSummary = await buildDesignCostSummary({
    organizationId: args.organizationId,
    lineItemId: args.lineItem.id,
    auditRows,
  });

  return {
    effectiveState: workspace.effectiveState,
    session: workspace.session,
    totalTrackedMs: workspace.totalTrackedMs,
    rawTrackedMs: workspace.rawTrackedMs,
    totalAdjustmentMs: workspace.totalAdjustmentMs,
    notes: workspace.notes,
    adjustments: workspace.adjustments,
    activity: workspace.activity,
    latestProofFeedback,
    designCostSummary,
  };
};

const targetInput = z.object({ lineItemId: z.string().min(1).max(255) }).strict();
const pathFor = (action: string) => "/api/design/line-item/:lineItemId/" + action;
const anyStaff = () => true; // Registry requires an authenticated organization staff actor.
const admin = (actor: StaffOperationActor) => ["owner", "admin"].includes(actor.organizationRole ?? "");
async function target(actor: StaffOperationActor, lineItemId: string, tx?: StaffOperationTransaction) {
  if (tx) await lockWorkflowLines(tx, actor.organizationId, [lineItemId]);
  const line = await getDesignLineItemContext(actor.organizationId, lineItemId, tx);
  if (!line) throw new StaffOperationError(404, "Line item not found");
  return line;
}
const queue = defineStaffRead({
  id: "design.queue",
  description: "List the internal design queue with its active owners and artwork counts.",
  input: z.object({}).strict(),
  available: anyStaff,
  authorize: () => {},
  transports: [{ method: "GET", path: "/api/design/queue" }],
  async read({ organizationId }) {
    const items = await db
      .select({
        lineItemId: orderLineItems.id,
        orderId: orders.id,
        status: orderLineItems.status,
        workflowState: orderLineItems.workflowState,
        designStatus: orderLineItems.designStatus,
        requiresDesign: orderLineItems.requiresDesign,
        requiresProofApproval: orderLineItems.requiresProofApproval,
        requiresPrepress: orderLineItems.requiresPrepress,
        description: orderLineItems.description,
        productType: orderLineItems.productType,
        quantity: orderLineItems.quantity,
        width: orderLineItems.width,
        height: orderLineItems.height,
        sqft: orderLineItems.sqft,
        orderNumber: orders.orderNumber,
        dueDate: orders.dueDate,
        priority: orders.priority,
        customerName: customers.companyName,
        materialName: materials.name,
      })
      .from(orderLineItems)
      .innerJoin(orders, eq(orderLineItems.orderId, orders.id))
      .innerJoin(customers, and(eq(orders.customerId, customers.id), eq(customers.organizationId, organizationId)))
      .leftJoin(
        materials,
        and(eq(orderLineItems.materialId, materials.id), eq(materials.organizationId, organizationId)),
      )
      .where(
        and(
          eq(orders.organizationId, organizationId),
          inArray(orderLineItems.workflowState, ["needs_design", "in_design"] as any),
          notInArray(orders.state, ["closed", "canceled", "production_complete"]),
        ),
      )
      .orderBy(asc(orders.dueDate), desc(orders.priority));

    const lineItemIds = items.map((item) => item.lineItemId);
    const activeOwnerByLineItem =
      lineItemIds.length > 0
        ? await resolveActiveProductionOwners(db, {
            organizationId,
            lineItemIds,
            debugLabel: "GET /api/design/queue",
          })
        : new Map<string, any>();

    const fileCounts =
      lineItemIds.length > 0
        ? await db
            .select({
              lineItemId: lineItemFiles.lineItemId,
              role: lineItemFiles.role,
              count: sql<number>`count(*)::int`,
            })
            .from(lineItemFiles)
            .where(
              and(
                eq(lineItemFiles.organizationId, organizationId),
                inArray(lineItemFiles.lineItemId, lineItemIds),
                eq(lineItemFiles.status, "active"),
              ),
            )
            .groupBy(lineItemFiles.lineItemId, lineItemFiles.role)
        : [];

    const bridgedArtworkCounts =
      lineItemIds.length > 0
        ? await db
            .select({
              lineItemId: orderAttachments.orderLineItemId,
              role: orderAttachments.role,
              count: sql<number>`count(*)::int`,
            })
            .from(orderAttachments)
            .innerJoin(orders, eq(orderAttachments.orderId, orders.id))
            .where(
              and(
                eq(orders.organizationId, organizationId),
                inArray(orderAttachments.orderLineItemId as any, lineItemIds),
                inArray(orderAttachments.role, ["artwork", "proof"] as any),
              ),
            )
            .groupBy(orderAttachments.orderLineItemId, orderAttachments.role)
        : [];

    const queue = items
      .filter((item) => {
        const activeOwner = activeOwnerByLineItem.get(item.lineItemId);
        return (
          isDesignOwnershipJob(activeOwner) || ["needs_design", "in_design"].includes(String(item.workflowState || ""))
        );
      })
      .map((item) => {
        const activeOwner = activeOwnerByLineItem.get(item.lineItemId) ?? null;
        const originals =
          (fileCounts.find((row) => row.lineItemId === item.lineItemId && row.role === "original")?.count || 0) +
          (bridgedArtworkCounts.find((row) => row.lineItemId === item.lineItemId && row.role === "artwork")?.count ||
            0);
        const proofs =
          bridgedArtworkCounts.find((row) => row.lineItemId === item.lineItemId && row.role === "proof")?.count || 0;

        return {
          lineItemId: item.lineItemId,
          orderId: item.orderId,
          jobNumber: item.orderNumber,
          customerName: item.customerName ?? "—",
          productName: item.description,
          printType: item.productType ?? null,
          media: item.materialName ?? null,
          dueDate: item.dueDate ?? null,
          status: item.status,
          workflowState: item.workflowState,
          designStatus: item.designStatus ?? item.workflowState,
          designStage: item.designStatus ?? item.workflowState,
          rush: item.priority === "rush",
          quantity: Number(item.quantity) || 0,
          width: item.width != null ? Number(item.width) : null,
          height: item.height != null ? Number(item.height) : null,
          sqFootage: item.sqft != null ? Number(item.sqft) : null,
          requiresDesign: item.requiresDesign,
          requiresProofApproval: item.requiresProofApproval,
          requiresPrepress: item.requiresPrepress,
          activeOwnerJobId: activeOwner?.id ?? null,
          activeOwnerStationKey: activeOwner?.stationKey ?? null,
          activeOwnerStepKey: activeOwner?.stepKey ?? null,
          fileCounts: {
            originals,
            proofs,
          },
        };
      });
    return queue;
  },
});
const workspace = defineStaffRead({
  id: "design.workspace",
  description: "Inspect design session, time, feedback, notes and design cost summary.",
  input: targetInput,
  available: anyStaff,
  authorize: () => {},
  transports: [{ method: "GET", path: pathFor("workspace") }],
  async read(actor, { lineItemId }) {
    return buildDesignWorkspacePayload({
      organizationId: actor.organizationId,
      lineItem: await target(actor, lineItemId),
    });
  },
});

function designAction<S extends z.ZodRawShape>(
  action: string,
  schema: z.ZodObject<S, "strict">,
  description: string,
  effects: string[],
  perform: (
    actor: StaffOperationActor,
    input: z.output<typeof schema>,
    tx: StaffOperationTransaction,
    line: NonNullable<Awaited<ReturnType<typeof getDesignLineItemContext>>>,
  ) => Promise<unknown>,
  available = anyStaff as (actor: StaffOperationActor) => boolean,
) {
  return defineStaffProtected({
    id: "design." + action,
    description,
    input: schema,
    version: "1",
    effects,
    available,
    transports: [{ method: "POST", path: pathFor(action) }],
    authorize: () => {},
    authorizeReceipt: async (actor, input, tx) => {
      await target(actor, String(input.lineItemId), tx);
    },
    async preview(actor, input, tx) {
      const inspect = async (tx: StaffOperationTransaction) => {
        const line = await target(actor, String(input.lineItemId), tx);
        const events = await listDesignAuditRows(actor.organizationId, line.id, tx);
        const state = buildDesignWorkspaceState({ lineItem: line, auditRows: events });
        if (
          action === "session" &&
          ((input.action === "pause" && state.session.status !== "active") ||
            (input.action === "resume" && state.session.status !== "paused"))
        )
          throw new StaffOperationError(400, "Invalid session transition");
        const args = { organizationId: actor.organizationId, lineItemId: line.id };
        let projection = null,
          proof = null;
        if (["send", "start", "complete", "return-to-needs-design"].includes(action)) {
          if (action !== "return-to-needs-design")
            await assertParentOrderInProduction(tx, { ...args, action: description, previewOnly: true });
          projection =
            action === "complete"
              ? await completeLineItemDesign(tx, { ...args, preview: true })
              : await transitionLineItemWorkflowState(tx, {
                  ...args,
                  toState: action === "start" ? "in_design" : "needs_design",
                  previewWorkflow: true,
                });
          if (action === "complete" && projection.toState === "awaiting_proof_approval") {
            const source = await loadLatestArtworkProofSource(tx, args),
              truth = await resolveLineItemProofingTruth(tx, args);
            proof = {
              artwork: source?.fileName ?? null,
              sourceId: source?.sourceId ?? null,
              revision: createHash("sha256")
                .update(
                  JSON.stringify([
                    source,
                    truth.approvedProofVersionId,
                    truth.currentActionableProofVersionId,
                    truth.proofVersionHistory.map((v) => [v.id, v.status, v.proofFileId]),
                  ]),
                )
                .digest("hex"),
            };
          }
        }
        const details = {
          orderId: line.orderId,
          description: line.description,
          workflowState: line.workflowState,
          session: state.session.status,
          parentStatus: line.parentStatus,
          projection,
          proof,
          ...input,
        };
        const revision = createHash("sha256")
          .update(JSON.stringify([line, events, details]))
          .digest("hex");
        return { summary: description, details, revision };
      };
      return tx ? inspect(tx) : db.transaction(inspect);
    },
    async execute(actor, input, tx) {
      return perform(actor, input, tx, await target(actor, String(input.lineItemId), tx));
    },
  });
}
const session = designAction(
  "session",
  targetInput.extend({ action: z.enum(["start", "pause", "resume"]) }),
  "Change the design timer",
  ["Update the design session audit and order timeline"],
  async (actor, input, tx, lineItem) => {
    const { organizationId, userId } = actor,
      { lineItemId } = input;
    const auditRows = await listDesignAuditRows(organizationId, lineItemId, tx);
    const workspace = buildDesignWorkspaceState({ lineItem, auditRows });
    const userName = actor.email ?? null;

    if (input.action === "start") {
      if (workspace.session.status === "active") {
        return workspace;
      }

      await insertDesignAuditLog({
        organizationId,
        userId,
        userName,
        actor,
        tx,
        lineItemId,
        actionType: workspace.session.status === "paused" ? "design_session_resumed" : "design_session_started",
        description: workspace.session.status === "paused" ? "Resumed design session" : "Started design session",
        newValues: {
          sessionState: "active",
        },
      });

      await insertDesignTimelineLog({
        tx,
        orderId: lineItem.orderId,
        orderLineItemId: lineItemId,
        actorUserId: userId,
        actionType: workspace.session.status === "paused" ? "design_resumed" : "design_started",
        previousDesignStatus: lineItem.designStatus ?? lineItem.workflowState,
        newDesignStatus: lineItem.designStatus ?? lineItem.workflowState,
        sessionId: (workspace.session as any)?.sessionId ?? null,
      });
    }

    if (input.action === "pause") {
      if (workspace.session.status !== "active") {
        throw new StaffOperationError(400, "No active design session to pause");
      }

      await insertDesignAuditLog({
        organizationId,
        userId,
        userName,
        actor,
        tx,
        lineItemId,
        actionType: "design_session_paused",
        description: "Paused design session",
        newValues: {
          sessionState: "paused",
        },
      });

      await insertDesignTimelineLog({
        tx,
        orderId: lineItem.orderId,
        orderLineItemId: lineItemId,
        actorUserId: userId,
        actionType: "design_paused",
        previousDesignStatus: lineItem.designStatus ?? lineItem.workflowState,
        newDesignStatus: lineItem.designStatus ?? lineItem.workflowState,
        sessionId: (workspace.session as any)?.sessionId ?? null,
      });
    }

    if (input.action === "resume") {
      if (workspace.session.status !== "paused") {
        throw new StaffOperationError(400, "No paused design session to resume");
      }

      await insertDesignAuditLog({
        organizationId,
        userId,
        userName,
        actor,
        tx,
        lineItemId,
        actionType: "design_session_resumed",
        description: "Resumed design session",
        newValues: {
          sessionState: "active",
        },
      });

      await insertDesignTimelineLog({
        tx,
        orderId: lineItem.orderId,
        orderLineItemId: lineItemId,
        actorUserId: userId,
        actionType: "design_resumed",
        previousDesignStatus: lineItem.designStatus ?? lineItem.workflowState,
        newDesignStatus: lineItem.designStatus ?? lineItem.workflowState,
        sessionId: (workspace.session as any)?.sessionId ?? null,
      });
    }

    const updatedAudits = await listDesignAuditRows(organizationId, lineItemId, tx);
    const updatedWorkspace = buildDesignWorkspaceState({ lineItem, auditRows: updatedAudits });

    return updatedWorkspace;
  },
);
const notes = designAction(
  "notes",
  targetInput.extend({
    noteText: z.string().trim().min(1).max(4000),
    noteKind: designNoteKindSchema.default("internal_note"),
  }),
  "Add an internal design note",
  ["Append the reviewed note to design activity"],
  async (actor, input, tx, lineItem) => {
    const { organizationId, userId } = actor,
      { lineItemId } = input;
    const userName = actor.email ?? null;

    await insertDesignAuditLog({
      organizationId,
      userId,
      userName,
      actor,
      tx,
      lineItemId,
      actionType: "design_note_added",
      description:
        input.noteKind === "progress_update"
          ? "Added design progress update"
          : input.noteKind === "blocker_update"
            ? "Added design blocker update"
            : "Added internal design note",
      newValues: {
        noteKind: input.noteKind,
        noteText: input.noteText,
      },
    });

    const updatedAudits = await listDesignAuditRows(organizationId, lineItemId, tx);
    const updatedWorkspace = buildDesignWorkspaceState({ lineItem, auditRows: updatedAudits });

    return updatedWorkspace.notes;
  },
);
const adjustment = designAction(
  "time-adjustments",
  targetInput.extend({
    adjustedTotalMinutes: z.number().finite().min(0).max(5256000),
    reason: z.string().trim().min(3).max(1000),
  }),
  "Correct tracked design time",
  ["Set the tracked total at execution time and record the reason and delta"],
  async (actor, input, tx, lineItem) => {
    const { organizationId, userId } = actor,
      { lineItemId } = input;
    const auditRows = await listDesignAuditRows(organizationId, lineItemId, tx);
    const workspace = buildDesignWorkspaceState({ lineItem, auditRows });
    const beforeMs = workspace.totalTrackedMs;
    const afterMs = Math.round(input.adjustedTotalMinutes * 60_000);
    const deltaMs = afterMs - beforeMs;

    if (deltaMs === 0) {
      return workspace;
    }

    await insertDesignAuditLog({
      organizationId,
      userId,
      userName: actor.email ?? null,
      actor,
      tx,
      lineItemId,
      actionType: "design_time_adjusted",
      description: "Adjusted tracked design time",
      oldValues: {
        totalTrackedMs: beforeMs,
      },
      newValues: {
        reason: input.reason,
        beforeMs,
        afterMs,
        deltaMs,
      },
    });

    const updatedAudits = await listDesignAuditRows(organizationId, lineItemId, tx);
    const updatedWorkspace = buildDesignWorkspaceState({ lineItem, auditRows: updatedAudits });

    return updatedWorkspace;
  },
  admin,
);

const executeExplicitLineItemWorkflowAction = async (args: {
  actor: StaffOperationActor;
  tx: StaffOperationTransaction;
  lineItemId: string;
  toState: "needs_design" | "in_design";
  source: string;
  description: string;
  note?: string | null;
  timelineActionType?: string | null;
}) => {
  const { organizationId, userId } = args.actor,
    { tx } = args;
  const [currentLineItem] = await tx
    .select({
      id: orderLineItems.id,
      orderId: orderLineItems.orderId,
      status: orderLineItems.status,
      workflowState: orderLineItems.workflowState,
      designStatus: orderLineItems.designStatus,
    })
    .from(orderLineItems)
    .innerJoin(orders, eq(orderLineItems.orderId, orders.id))
    .where(and(eq(orderLineItems.id, args.lineItemId), eq(orders.organizationId, organizationId)))
    .limit(1);

  if (!currentLineItem) {
    throw new StaffOperationError(404, "Line item not found");
  }

  const result = await transitionLineItemWorkflowState(tx, {
    organizationId,
    lineItemId: args.lineItemId,
    toState: args.toState,
    actorUserId: userId,
    note: args.note ?? null,
    metadata: { source: args.source },
  });

  await tx.insert(auditLogs).values({
    organizationId,
    userId,
    userName: args.actor.email ?? null,
    actionType: "UPDATE",
    entityType: "order_line_item",
    entityId: args.lineItemId,
    entityName: `Line item ${args.lineItemId}`,
    description: args.description,
    oldValues: { workflowState: currentLineItem.workflowState, status: currentLineItem.status },
    newValues: {
      workflowState: result.toState,
      designStatus:
        result.toState === "needs_design" || result.toState === "in_design"
          ? result.toState
          : currentLineItem.designStatus,
      status: result.lifecycleStatus,
      ownerJobId: result.activeOwnerJobId,
      ownerStationKey: result.activeOwnerStationKey,
      ownerStepKey: result.activeOwnerStepKey,
    },
    ipAddress: args.actor.ipAddress || null,
    userAgent: args.actor.userAgent || null,
  } as any);

  if (args.timelineActionType) {
    await insertDesignTimelineLog({
      tx,
      orderId: currentLineItem.orderId,
      orderLineItemId: args.lineItemId,
      actorUserId: userId,
      actionType: args.timelineActionType,
      previousDesignStatus: currentLineItem.designStatus ?? currentLineItem.workflowState,
      newDesignStatus: result.toState === "in_design" ? "in_design" : (currentLineItem.designStatus ?? result.toState),
      note: args.note ?? null,
      metadata: {
        source: args.source,
        ownerJobId: result.activeOwnerJobId,
      },
    });
  }

  return result;
};
const workflowInput = targetInput.extend({ note: z.string().max(4000).nullable().optional() });
const transitions = (
  [
    ["send", "needs_design", "api_design_send", "Sent line item to Design"],
    ["start", "in_design", "api_design_start", "Started Design work on line item"],
    [
      "return-to-needs-design",
      "needs_design",
      "api_design_return_to_needs_design",
      "Returned line item to Needs Design",
    ],
  ] as const
).map(([action, toState, source, description]) =>
  designAction(
    action,
    workflowInput,
    description,
    ["Transition the line and its production owner; record design activity"],
    async (actor, input, tx) => {
      if (action !== "return-to-needs-design")
        await assertParentOrderInProduction(tx, {
          organizationId: actor.organizationId,
          lineItemId: input.lineItemId,
          action: description,
        });
      return executeExplicitLineItemWorkflowAction({
        actor,
        tx,
        ...input,
        toState,
        source,
        description,
        timelineActionType: action === "start" ? "design_started" : null,
      });
    },
  ),
);
const complete = designAction(
  "complete",
  workflowInput,
  "Complete design work",
  ["Route the line to its next owner, synchronize proof when required, record timeline and close any design timer"],
  async (actor, input, tx) => {
    const { organizationId, userId } = actor,
      { lineItemId } = input;
    const note = input.note ?? null;
    await assertParentOrderInProduction(tx, {
      organizationId,
      lineItemId,
      action: "complete design",
    });

    const [currentLineItem] = await tx
      .select({
        id: orderLineItems.id,
        orderId: orderLineItems.orderId,
        status: orderLineItems.status,
        workflowState: orderLineItems.workflowState,
        designStatus: orderLineItems.designStatus,
        requiresProofApproval: orderLineItems.requiresProofApproval,
        requiresPrepress: orderLineItems.requiresPrepress,
      })
      .from(orderLineItems)
      .innerJoin(orders, eq(orderLineItems.orderId, orders.id))
      .where(and(eq(orderLineItems.id, lineItemId), eq(orders.organizationId, organizationId)))
      .limit(1);

    if (!currentLineItem) {
      throw new StaffOperationError(404, "Line item not found");
    }

    const result = await (async () => {
      const completed = await completeLineItemDesign(tx, {
        organizationId,
        lineItemId,
        actorUserId: userId,
        note,
        metadata: { source: "api_design_complete" },
      });

      if (completed.toState === "awaiting_proof_approval" && currentLineItem.requiresProofApproval) {
        await autoSyncCanonicalProofForLineItem(tx, {
          organizationId,
          lineItemId,
          actorUserId: userId,
          reason: "design_completed",
        });
      }

      return completed;
    })();

    await tx.insert(auditLogs).values({
      organizationId,
      userId,
      userName: actor.email ?? null,
      actionType: "UPDATE",
      entityType: "order_line_item",
      entityId: lineItemId,
      entityName: `Line item ${lineItemId}`,
      description: "Completed Design work on line item",
      oldValues: {
        workflowState: currentLineItem.workflowState,
        designStatus: currentLineItem.designStatus,
        status: currentLineItem.status,
      },
      newValues: {
        workflowState: result.toState,
        designStatus: "design_complete",
        status: result.lifecycleStatus,
        requiresProofApproval: currentLineItem.requiresProofApproval,
        requiresPrepress: currentLineItem.requiresPrepress,
        ownerJobId: result.activeOwnerJobId,
        ownerStationKey: result.activeOwnerStationKey,
        ownerStepKey: result.activeOwnerStepKey,
      },
      ipAddress: actor.ipAddress || null,
      userAgent: actor.userAgent || null,
    } as any);

    await insertDesignTimelineLog({
      tx,
      orderId: currentLineItem.orderId,
      orderLineItemId: lineItemId,
      actorUserId: userId,
      actionType: "design_completed",
      previousDesignStatus: currentLineItem.designStatus ?? currentLineItem.workflowState,
      newDesignStatus: "design_complete",
      note,
      metadata: {
        ownerJobId: result.activeOwnerJobId,
        ownerStationKey: result.activeOwnerStationKey,
        ownerStepKey: result.activeOwnerStepKey,
      },
    });

    if (result.toState === "awaiting_proof_approval") {
      await insertDesignTimelineLog({
        tx,
        orderId: currentLineItem.orderId,
        orderLineItemId: lineItemId,
        actorUserId: userId,
        actionType: "design_sent_to_proofing",
        previousDesignStatus: currentLineItem.designStatus ?? currentLineItem.workflowState,
        newDesignStatus: "design_complete",
        note,
        metadata: {
          workflowState: result.toState,
          ownerJobId: result.activeOwnerJobId,
        },
      });
    }

    const designAudits = await listDesignAuditRows(organizationId, lineItemId, tx);
    const designWorkspace = buildDesignWorkspaceState({ lineItem: currentLineItem, auditRows: designAudits });

    if (designWorkspace.session.status === "active" || designWorkspace.session.status === "paused") {
      await insertDesignAuditLog({
        organizationId,
        userId,
        userName: actor.email ?? null,
        actor,
        tx,
        lineItemId,
        actionType: "design_session_completed",
        description: "Completed design session",
        newValues: {
          sessionState: "completed",
        },
      });
    }

    return result;
  },
);
export function registerDesignRoutes(
  app: Express,
  middleware: {
    isAuthenticated: any;
    tenantContext: any;
    isAdminOrOwner: any;
    assertInternalUser: (req: any, res: any) => boolean;
  },
): void {
  const { isAuthenticated, tenantContext, isAdminOrOwner, assertInternalUser } = middleware;
  const registry = staffOperationsFor(app);
  for (const op of [queue, workspace, session, notes, adjustment, ...transitions, complete]) {
    registry.register(op);
    const { path } = op.transports[0];
    const handler = async (req: any, res: any) => {
      try {
        if (!assertInternalUser(req, res)) return;
        const actor = staffActorFromRequest(req),
          input = { ...(op.kind === "read" ? req.query : req.body), ...req.params };
        const data =
          op.kind === "read"
            ? await registry.read(op.id, actor, input)
            : await withOperationalEventScope(() => db.transaction((tx) => registry.execute(op.id, actor, input, tx)));
        if (op === workspace) {
          const designCostSummary = await syncDesignCostSummary({
            organizationId: actor.organizationId,
            lineItemId: req.params.lineItemId,
          });
          return res.json({ success: true, data: { ...(data as object), designCostSummary } });
        }
        return res.json({ success: true, data });
      } catch (error: any) {
        return res.status(error.status ?? error.statusCode ?? 500).json({ error: error.message });
      }
    };
    if (op.kind === "read") app.get(path, isAuthenticated, tenantContext, handler);
    else app.post(path, isAuthenticated, tenantContext, ...(op === adjustment ? [isAdminOrOwner] : []), handler);
  }
}
