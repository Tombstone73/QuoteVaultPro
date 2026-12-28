import { createHash } from "node:crypto";
import { z } from "zod";
import { Client } from "@neondatabase/serverless";
import { isPooledNeonDatabaseUrl } from "../lib/migrationRuntimeConfig";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "../db";
import {
  aiAuditEvents,
  aiContextSnapshots,
  aiConversations,
  aiExecutionPlans,
  aiMessages,
  aiMessageAttachments,
  aiToolExecutions,
  aiTurns,
} from "@shared/schema";
import type { AssistantContextEnvelope, AssistantStructuredCard } from "@shared/assistantContracts";
import { bindNativeReviewCards } from '../services/assistant/execution/nativeOperationReview';
import { summarizeSavedNativeProposal } from '@shared/nativeReviewPresentation';
import type {
  AssistantConversationDetailRecord,
  AssistantConversationRecord,
  AssistantMessageRecord,
  AssistantRepository,
  AssistantScope,
  AssistantTurnResult,
} from "../services/assistant/assistantService";
import { assistantImageDto } from "../services/assistantImageAttachments";

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function toConversation(row: typeof aiConversations.$inferSelect): AssistantConversationRecord {
  return {
    id: row.id,
    organizationId: row.orgId,
    userId: row.userId,
    title: row.title,
    status: row.status,
    ...(row.operatorMode != null ? { operatorMode: row.operatorMode } : {}),
    lastMessagePreview: row.lastMessagePreview,
    lastActivityAt: row.lastActivityAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toMessage(row: typeof aiMessages.$inferSelect, attachments: AssistantMessageRecord["attachments"] = []): AssistantMessageRecord {
  return {
    id: row.id,
    conversationId: row.conversationId,
    turnId: row.turnId,
    role: row.role,
    content: row.content,
    attachments,
    structuredCards: row.structuredCards,
    cleanEvidence: row.operatorEvidence ?? undefined,
    provider: row.provider,
    model: row.model,
    correlationId: row.correlationId,
    createdAt: row.createdAt,
  };
}

function conversationPredicate(scope: AssistantScope, conversationId: string) {
  return and(
    eq(aiConversations.id, conversationId),
    eq(aiConversations.orgId, scope.organizationId),
    eq(aiConversations.userId, scope.userId),
  );
}

const documentDraftPlan = z.object({
  action: z.literal('native.reviewed_operation'),
  operation: z.enum(['purchase_orders.apply_vendor_document', 'purchase_orders.separate_vendor_draft']),
  proposalId: z.string().uuid(),
  supersedesProposalId: z.string().uuid().optional(),
  snapshot: z.object({
    revision: z.string().regex(/^[a-f0-9]{64}$/),
    input: z.object({vendorId: z.string(), target: z.object({kind: z.literal('draft')})}),
    preview: z.object({details: z.object({identity: z.object({status: z.literal('new')})})}),
  }),
});

// Called under the same conversation lock as GO, before fingerprinting the new review.
async function linkRevisedDocumentDrafts(tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  cards: AssistantStructuredCard[], scope: AssistantScope & {conversationId: string}) {
  for (const card of cards) {
    if (card.kind !== 'action_proposal' || !card.plan) continue;
    if (card.plan.operation === 'orders.createConfigured' && !card.plan.supersedesProposalId) {
      const identity = z.object({snapshot:z.object({input:z.object({header:z.object({
        customerId:z.string().min(1), poNumber:z.string().trim().min(1),
      })})})}).safeParse(card.plan);
      if (identity.success) {
        const header = identity.data.snapshot.input.header;
        const selector = {kind:'action_proposal',plan:{action:'native.reviewed_operation',operation:'orders.createConfigured',snapshot:{input:{header}}}};
        const [prior] = await tx.select({cards:aiMessages.structuredCards}).from(aiMessages).where(and(
          eq(aiMessages.orgId,scope.organizationId),eq(aiMessages.actorUserId,scope.userId),eq(aiMessages.conversationId,scope.conversationId),
          eq(aiMessages.role,'assistant'),sql`${aiMessages.structuredCards} @> ${JSON.stringify([selector])}::jsonb`,
        )).orderBy(desc(aiMessages.sequence)).limit(1);
        const parent=prior?.cards.find(c=>c.kind==='action_proposal' && c.plan?.operation==='orders.createConfigured');
        if(parent?.kind==='action_proposal' && typeof parent.plan?.proposalId==='string') {
          const [existing]=await tx.select({status:aiExecutionPlans.status}).from(aiExecutionPlans).where(and(
            eq(aiExecutionPlans.orgId,scope.organizationId),eq(aiExecutionPlans.userId,scope.userId),
            eq(aiExecutionPlans.conversationId,scope.conversationId),eq(aiExecutionPlans.id,parent.plan.proposalId)));
          if(!existing || ['preview_ready','awaiting_confirmation'].includes(existing.status))
            card.plan={...card.plan,supersedesProposalId:parent.plan.proposalId};
        }
      }
      continue;
    }
    const parsed = documentDraftPlan.safeParse(card.plan);
    if (!parsed.success || parsed.data.supersedesProposalId) continue;
    const {snapshot} = parsed.data;
    const selector = {revision: snapshot.revision, input: snapshot.input, preview: snapshot.preview};
    const [prior] = await tx.select({cards: aiMessages.structuredCards}).from(aiMessages).where(and(
      eq(aiMessages.orgId, scope.organizationId), eq(aiMessages.conversationId, scope.conversationId),
      eq(aiMessages.actorUserId, scope.userId), eq(aiMessages.role, 'assistant'),
      sql`${aiMessages.structuredCards} @> ${JSON.stringify([{kind:'action_proposal', plan:{action:parsed.data.action, snapshot:selector}}])}::jsonb`,
    )).orderBy(desc(aiMessages.sequence)).limit(1);
    for (const previous of prior?.cards ?? []) {
      if (previous.kind !== 'action_proposal') continue;
      const parent = documentDraftPlan.safeParse(previous.plan);
      if (!parent.success || parent.data.snapshot.revision !== snapshot.revision ||
        parent.data.snapshot.input.vendorId !== snapshot.input.vendorId) continue;
      const [existing] = await tx.select({status: aiExecutionPlans.status}).from(aiExecutionPlans).where(and(
        eq(aiExecutionPlans.id, parent.data.proposalId), eq(aiExecutionPlans.orgId, scope.organizationId),
        eq(aiExecutionPlans.userId, scope.userId), eq(aiExecutionPlans.conversationId, scope.conversationId),
      ));
      if (!existing || ['preview_ready','awaiting_confirmation'].includes(existing.status)) {
        card.plan = {...card.plan, supersedesProposalId: parent.data.proposalId};
      }
      break;
    }
  }
}

// Dedicated sessions never borrow from the application pool. Cap even the
// connecting sessions; a burst must not queue behind long provider calls.
let activeReservationSessions = 0;
export class DrizzleAssistantRepository implements AssistantRepository {
  async getNativeReviewExecution(key: AssistantScope & {conversationId:string; turnId:string; proposalId:string}) {
    const p = aiExecutionPlans;
    const [plan] = await db.select({action:p.action, commandVersion:p.commandVersion, status:p.status, expiresAt:p.expiresAt, sanitizedArguments:p.sanitizedArguments}).from(p)
      .where(and(eq(p.orgId,key.organizationId), eq(p.userId,key.userId), eq(p.conversationId,key.conversationId), eq(p.turnId,key.turnId), eq(p.id,key.proposalId))).limit(1);
    return plan ?? null;
  }

  async withTurnReservation<T>(input: AssistantScope & { conversationId: string }, run: (signal: AbortSignal) => Promise<T>): Promise<T | null> {
    if (activeReservationSessions >= 4) return null;
    const direct = process.env.DIRECT_DATABASE_URL;
    const connectionString = direct || process.env.DATABASE_URL;
    // For arbitrary proxies the hostname does not establish session affinity.
    // Accept a non-Neon endpoint only when explicitly configured as direct.
    if (!connectionString || isPooledNeonDatabaseUrl(connectionString) || (!direct && !new URL(connectionString).hostname.endsWith(".neon.tech"))) {
      throw new Error("A direct database session is required for turn reservations.");
    }
    const client = new Client({ connectionString, connectionTimeoutMillis: 5000 });
    const lost = new AbortController();
    client.on("error", () => lost.abort());
    client.on("end", () => lost.abort());
    activeReservationSessions++;
    try {
      await client.connect();
      // Two-int key space is distinct from the bigint transaction sequence lock.
      const lock = await client.query("select pg_try_advisory_lock(1364476754, hashtext($1)) as acquired", [input.conversationId]);
      if (lock.rows[0]?.acquired !== true) return null;
      const result = await run(lost.signal);
      lost.signal.throwIfAborted();
      return result;
    } finally {
      // Closing (never pooling) the session releases its lock, even on failure.
      try { await client.end(); } finally { activeReservationSessions--; }
    }
  }

  async getTurnByClientRequestId(input: AssistantScope & { conversationId: string; clientRequestId: string }): Promise<AssistantTurnResult | null> {
    const [row] = await db.select({ turn: aiTurns }).from(aiTurns)
      .innerJoin(aiConversations, eq(aiTurns.conversationId, aiConversations.id))
      .where(and(conversationPredicate(input, input.conversationId), eq(aiTurns.orgId, input.organizationId),
        eq(aiTurns.userId, input.userId), eq(aiTurns.clientRequestId, input.clientRequestId)))
      .limit(1);
    if (!row) return null;
    const messages = await db.select().from(aiMessages).where(and(eq(aiMessages.orgId, input.organizationId),
      eq(aiMessages.conversationId, input.conversationId), eq(aiMessages.turnId, row.turn.id)));
    const userMessage = messages.find(message => message.role === "user" || message.role === "system");
    const assistantMessage = messages.find(message => message.role === "assistant");
    const conversation = await this.getConversation(input);
    if (!userMessage || !assistantMessage || !conversation) return null;
    return { turnId: row.turn.id, correlationId: row.turn.correlationId,
      status: row.turn.status === "failed" ? "failed" : "responded", conversation,
      userMessage: conversation.messages.find(message => message.id === userMessage.id) ?? toMessage(userMessage), assistantMessage: toMessage(assistantMessage) };
  }

  async getContinuationContext(input: AssistantScope & { conversationId: string; turnId: string }) {
    const [snapshot] = await db.select({ context: aiContextSnapshots.sanitizedContext }).from(aiContextSnapshots)
      .where(and(eq(aiContextSnapshots.orgId, input.organizationId), eq(aiContextSnapshots.userId, input.userId),
        eq(aiContextSnapshots.conversationId, input.conversationId), eq(aiContextSnapshots.turnId, input.turnId))).limit(1);
    return snapshot?.context;
  }

  async recordTurnPersistenceFailure(input: AssistantScope & { conversationId: string; correlationId: string;
    stage: string; databaseCode: string | null; constraint: string | null; table: string | null }): Promise<void> {
    await db.insert(aiAuditEvents).values({ orgId: input.organizationId, actorUserId: input.userId,
      eventType: "assistant_turn_persistence_failed", status: "failed", correlationId: input.correlationId,
      metadata: { stage: input.stage, databaseCode: input.databaseCode, constraint: input.constraint, table: input.table,
        conversationId: input.conversationId },
    });
  }

  async listConversations(scope: AssistantScope, status: "active" | "archived" = "active"): Promise<AssistantConversationRecord[]> {
    const rows = await db
      .select()
      .from(aiConversations)
      .where(and(
        eq(aiConversations.orgId, scope.organizationId),
        eq(aiConversations.userId, scope.userId),
        eq(aiConversations.status, status),
      ))
      .orderBy(desc(aiConversations.lastActivityAt))
      .limit(100);
    return rows.map(toConversation);
  }

  async createConversation(input: AssistantScope & { title?: string | null; operatorMode?: "model_driven_v1" }): Promise<AssistantConversationRecord> {
    const [row] = await db
      .insert(aiConversations)
      .values({
        orgId: input.organizationId,
        userId: input.userId,
        ...(input.title ? { title: input.title } : {}),
        operatorMode: "model_driven_v1",
      })
      .returning();
    if (!row) throw new Error("Failed to create assistant conversation.");
    return toConversation(row);
  }

  async getConversation(scope: AssistantScope & { conversationId: string }): Promise<AssistantConversationDetailRecord | null> {
    const [conversation] = await db
      .select()
      .from(aiConversations)
      .where(conversationPredicate(scope, scope.conversationId))
      .limit(1);
    if (!conversation) return null;

    const messages = await db
      .select()
      .from(aiMessages)
      .where(and(eq(aiMessages.orgId, scope.organizationId), eq(aiMessages.conversationId, conversation.id)))
      .orderBy(desc(aiMessages.sequence))
      .limit(500);

    const attachments = messages.length ? await db.select().from(aiMessageAttachments).where(and(
      eq(aiMessageAttachments.orgId, scope.organizationId), eq(aiMessageAttachments.conversationId, conversation.id),
      isNull(aiMessageAttachments.removedAt), inArray(aiMessageAttachments.messageId, messages.map(message => message.id)),
    )) : [];
    const byMessage = new Map<string, AssistantMessageRecord["attachments"]>();
    for (const row of attachments) {
      if (!row.messageId) continue;
      byMessage.set(row.messageId, [...(byMessage.get(row.messageId) ?? []), assistantImageDto(row)]);
    }
    return { ...toConversation(conversation), messages: messages.reverse().map(row => toMessage(row, byMessage.get(row.id) ?? [])) };
  }

  async getLatestAssistantMessage(scope: AssistantScope & { conversationId: string }): Promise<AssistantMessageRecord | null> {
    const [row] = await db.select({ message: aiMessages }).from(aiMessages)
      .innerJoin(aiConversations, eq(aiMessages.conversationId, aiConversations.id))
      .where(and(conversationPredicate(scope, scope.conversationId), eq(aiMessages.orgId, scope.organizationId), eq(aiMessages.role, "assistant")))
      .orderBy(desc(aiMessages.sequence)).limit(1);
    return row ? toMessage(row.message) : null;
  }

  async isHistoricalToolFreeTurn(input: AssistantScope & {conversationId: string; turnId: string}): Promise<boolean> {
    // Tool execution audits are inserted atomically with the original model-driven turn.
    const [row] = await db.select({tool: aiToolExecutions.id}).from(aiTurns)
      .leftJoin(aiToolExecutions, eq(aiToolExecutions.turnId, aiTurns.id)).where(and(eq(aiTurns.id, input.turnId),
        eq(aiTurns.orgId, input.organizationId), eq(aiTurns.userId, input.userId), eq(aiTurns.conversationId, input.conversationId),
        eq(aiTurns.mode, 'model_driven_v1'), eq(aiTurns.promptVersion, 'model-driven-v1'))).limit(1);
    return row?.tool === null;
  }

  async updateConversation(input: AssistantScope & { conversationId: string; patch: { title?: string; status?: "active" | "archived" } }): Promise<AssistantConversationRecord | null> {
    const [row] = await db
      .update(aiConversations)
      .set({
        ...(input.patch.title !== undefined ? { title: input.patch.title } : {}),
        ...(input.patch.status !== undefined ? {
          status: input.patch.status,
          archivedAt: input.patch.status === "archived" ? new Date() : null,
        } : {}),
        updatedAt: new Date(),
      })
      .where(conversationPredicate(input, input.conversationId))
      .returning();
    return row ? toConversation(row) : null;
  }

  async archiveConversations(input: AssistantScope & { conversationIds: string[] }): Promise<AssistantConversationRecord[]> {
    if (!input.conversationIds.length) return [];
    const rows = await db
      .update(aiConversations)
      .set({ status: "archived", archivedAt: new Date(), updatedAt: new Date() })
      .where(and(
        eq(aiConversations.orgId, input.organizationId),
        eq(aiConversations.userId, input.userId),
        eq(aiConversations.status, "active"),
        inArray(aiConversations.id, input.conversationIds),
      ))
      .returning();
    return rows.map(toConversation);
  }

  async createFoundationTurn(input: AssistantScope & {
    conversationId: string;
    actor: { userId: string; email: string | null; ipAddress: string | null; userAgent: string | null };
    message: string;
    continuation?: boolean;
    attachmentIds?: string[];
    context: AssistantContextEnvelope;
    clientRequestId?: string;
    response: string;
    correlationId: string;
    status?: "responded" | "failed";
    structuredCards?: AssistantStructuredCard[];
    cleanEvidence?: AssistantMessageRecord["cleanEvidence"];
    beforeCreateLocked?: () => Promise<boolean>;
    initialTitle?: string;
    provider?: string | null;
    model?: string | null;
    mode?: string;
    promptVersion?: string;
    errorCode?: string | null;
    errorMessage?: string | null;
    toolExecutions?: Array<{
      toolName: string;
      toolVersion: string;
      status: "succeeded" | "failed" | "disabled";
      errorCode?: string;
      auditStatus: string;
      durationMs: number;
      failureCategory?: string;
      failingStep?: string;
      coreResultSucceeded?: boolean;
      operationalMetadata?: { resourceTypes: readonly string[]; resultCount: number; depth?: number; truncated?: boolean };
    }>;
  }): Promise<AssistantTurnResult | null> {
    let persistenceStage = "load_conversation";
    const created = await db.transaction(async (tx) => {
      const [conversation] = await tx
        .select()
        .from(aiConversations)
        .where(and(conversationPredicate(input, input.conversationId), eq(aiConversations.status, "active")))
        .limit(1);
      if (!conversation) return null;

      // Sequences are conversation-local and protected by a transaction-scoped
      // advisory lock, preventing two concurrent turns from claiming the same
      // (conversation_id, sequence) unique key.
      persistenceStage = "lock_conversation_sequence";
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${conversation.id}))`);
      if (input.beforeCreateLocked && !await input.beforeCreateLocked()) return null;
      if (input.clientRequestId) {
        const [existing] = await tx.select({ id: aiTurns.id }).from(aiTurns).where(and(
          eq(aiTurns.orgId, input.organizationId), eq(aiTurns.conversationId, conversation.id),
          eq(aiTurns.userId, input.userId), eq(aiTurns.clientRequestId, input.clientRequestId),
        )).limit(1);
        if (existing) return { existingTurnId: existing.id };
      }
      const now = new Date();
      persistenceStage = "insert_turn";
      const [turn] = await tx
        .insert(aiTurns)
        .values({
          orgId: input.organizationId,
          conversationId: conversation.id,
          userId: input.userId,
          status: input.status ?? "responded",
          clientRequestId: input.clientRequestId,
          correlationId: input.correlationId,
          provider: input.provider ?? null,
          model: input.model ?? null,
          mode: input.mode ?? "model_driven_v1",
          promptVersion: input.promptVersion ?? "model-driven-v1",
          errorCode: input.errorCode ?? null,
          errorMessage: input.errorMessage ?? null,
          startedAt: now,
          completedAt: now,
        })
        .returning();
      if (!turn) throw new Error("Failed to create assistant turn.");

      persistenceStage = "read_message_sequence";
      const [sequenceRow] = await tx
        .select({ sequence: sql<number>`coalesce(max(${aiMessages.sequence}), 0)` })
        .from(aiMessages)
        .where(and(eq(aiMessages.orgId, input.organizationId), eq(aiMessages.conversationId, conversation.id)));
      const nextSequence = Number(sequenceRow?.sequence ?? 0) + 1;
      persistenceStage = "insert_user_message";
      const [userMessage] = await tx
        .insert(aiMessages)
        .values({
          orgId: input.organizationId,
          conversationId: conversation.id,
          turnId: turn.id,
          actorUserId: input.actor.userId,
          role: input.continuation ? "system" : "user",
          sequence: nextSequence,
          content: input.message,
          correlationId: input.correlationId,
        })
        .returning();
      persistenceStage = "insert_assistant_message";
      const proposals = (input.structuredCards ?? []).map(card => ({...card}));
      await linkRevisedDocumentDrafts(tx, proposals, input);
      const cards = bindNativeReviewCards(proposals, { ...input, turnId: turn.id });
      const review = cards.find(card => card.kind === 'action_proposal' && card.plan?.action === 'native.reviewed_operation');
      const [assistantMessage] = await tx
        .insert(aiMessages)
        .values({
          orgId: input.organizationId,
          conversationId: conversation.id,
          turnId: turn.id,
          actorUserId: input.actor.userId,
          role: "assistant",
          sequence: nextSequence + 1,
          content: (review?.kind === 'action_proposal' && summarizeSavedNativeProposal(review.plan)) || input.response,
          structuredCards: cards,
          operatorEvidence: input.cleanEvidence,
          provider: input.provider ?? null,
          model: input.model ?? null,
          correlationId: input.correlationId,
        })
        .returning();
      if (!userMessage || !assistantMessage) throw new Error("Failed to create assistant messages.");
      if (input.attachmentIds?.length) {
        persistenceStage = "bind_image_attachments";
        const bound = await tx.update(aiMessageAttachments).set({ messageId: userMessage.id }).where(and(
          eq(aiMessageAttachments.orgId, input.organizationId), eq(aiMessageAttachments.conversationId, conversation.id),
          eq(aiMessageAttachments.uploadedByUserId, input.userId), isNull(aiMessageAttachments.messageId),
          isNull(aiMessageAttachments.removedAt), inArray(aiMessageAttachments.id, input.attachmentIds),
        )).returning({ id: aiMessageAttachments.id });
        if (bound.length !== input.attachmentIds.length) throw new Error("An image changed before the turn was saved.");
      }

      const contextJson = JSON.stringify(input.context);
      persistenceStage = "insert_context_snapshot";
      await tx.insert(aiContextSnapshots).values({
        orgId: input.organizationId,
        conversationId: conversation.id,
        turnId: turn.id,
        userId: input.userId,
        contextVersion: input.context.contextVersion,
        sanitizedContext: input.context,
        contextHash: hash(contextJson),
        capturedAt: new Date(input.context.capturedAt),
      });

      persistenceStage = "update_conversation";
      await tx
        .update(aiConversations)
        .set({
          // The first meaningful turn gives an untouched fallback conversation
          // a useful deterministic title. Once a user has named or used a
          // conversation, this path cannot overwrite it.
          ...(nextSequence === 1 && conversation.title === "New conversation" && input.initialTitle
            ? { title: input.initialTitle }
            : {}),
          lastMessagePreview: null,
          lastActivityAt: now,
          updatedAt: now,
        })
        .where(conversationPredicate(input, conversation.id));

      for (const execution of input.toolExecutions ?? []) {
        persistenceStage = "insert_tool_execution";
        const [toolExecution] = await tx.insert(aiToolExecutions).values({
          orgId: input.organizationId,
          conversationId: conversation.id,
          turnId: turn.id,
          toolName: execution.toolName,
          toolVersion: execution.toolVersion,
          status: execution.status,
          redactedArguments: {},
          redactedResult: {},
          sourceIds: [],
          correlationId: input.correlationId,
          errorCode: execution.errorCode ?? null,
          completedAt: now,
        }).returning();
        persistenceStage = "insert_tool_audit";
        await tx.insert(aiAuditEvents).values({
          orgId: input.organizationId,
          conversationId: conversation.id,
          turnId: turn.id,
          toolExecutionId: toolExecution?.id ?? null,
          actorUserId: input.actor.userId,
          eventType: "assistant_tool_executed",
          status: execution.auditStatus,
          correlationId: input.correlationId,
          metadata: {
            toolName: execution.toolName,
            toolVersion: execution.toolVersion,
            durationMs: execution.durationMs,
            errorCode: execution.errorCode ?? null,
            failureCategory: execution.failureCategory ?? null,
            failingStep: execution.failingStep ?? null,
            coreResultSucceeded: execution.coreResultSucceeded ?? false,
            operationalMetadata: execution.operationalMetadata ?? null,
          },
        });
      }

      // The audit row is part of the same transaction as the turn and snapshot,
      // so no successful turn can exist without correlation metadata.
      persistenceStage = "insert_turn_audit";
      await tx.insert(aiAuditEvents).values({
        orgId: input.organizationId,
        conversationId: conversation.id,
        turnId: turn.id,
        actorUserId: input.actor.userId,
        eventType: "assistant_turn_created",
        status: input.status ?? "responded",
        inputHash: hash(`${input.message}\n${contextJson}`),
        correlationId: input.correlationId,
        metadata: {
          contextVersion: input.context.contextVersion,
          toolsEnabled: true,
          writeActionsEnabled: false,
        },
      });

      return { turnId: turn.id, correlationId: turn.correlationId, status: turn.status === "failed" ? "failed" as const : "responded" as const, userMessage, assistantMessage };
    }).catch((error: unknown) => {
      if (error && typeof error === "object") {
        try { Object.defineProperty(error, "assistantPersistenceStage", { value: persistenceStage }); } catch { /* Preserve the original database error. */ }
      }
      throw error;
    });
    if (!created) return null;
    if ("existingTurnId" in created) {
      const existing = await this.getTurnByClientRequestId({ ...input, clientRequestId: input.clientRequestId! });
      if (!existing) throw new Error("Previously saved assistant turn could not be reloaded.");
      if (existing.userMessage.content !== input.message) throw new Error("Assistant request ID was reused for another message.");
      return existing;
    }

    const conversation = await this.getConversation(input);
    if (!conversation) throw new Error("Assistant conversation disappeared after turn creation.");
    return {
      turnId: created.turnId,
      correlationId: created.correlationId,
      status: created.status,
      conversation,
      userMessage: conversation.messages.find(message => message.id === created.userMessage.id) ?? toMessage(created.userMessage),
      assistantMessage: toMessage(created.assistantMessage),
    };
  }


}
