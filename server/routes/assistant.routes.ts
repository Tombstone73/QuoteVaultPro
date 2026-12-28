import type { Express, Request, RequestHandler, Response } from "express";
import { z } from "zod";
import {
  ASSISTANT_MESSAGE_TOO_LONG_MESSAGE,
  assistantCreateConversationRequestSchema,
  assistantBulkArchiveConversationsRequestSchema,
  assistantUpdateConversationRequestSchema,
  assistantTurnRequestSchema,
} from "@shared/assistantContracts";
import { getRequestOrganizationId } from "../tenantContext";
import {
  AssistantService,
  AssistantServiceError,
  responsePresentationForCards,
  responseStateForCards,
  type AssistantActor,
  type AssistantRepository,
} from "../services/assistant/assistantService";
import { OrganizationAssistantCapabilityResolver } from "../services/assistant/assistantCapabilities";
import { requireAssistantEnabled } from "./assistantEnablement";
import { measureOperatorTurn } from "../services/assistant/operatorTurnMetrics";
import { DrizzleAssistantRepository } from "../storage/assistant.repo";
import { and, asc, eq, or, sql } from "drizzle-orm";
import { db } from "../db";
import { aiAuditEvents, assistantQuoteIntakeSessions, quotes } from "@shared/schema";
import { aiDiagnosticEnvelopeSchema } from "@shared/aiDiagnostics";
import { legacyChatPermissionsForOrganizationRole } from "../services/assistant/actorAuthorityShadowAdapters";
import { compareAssistantAuthority, emitAssistantAuthorityShadowDiagnostic, resolveAssistantActorAuthority } from "../services/assistant/actorAuthorityResolver";
import { AssistantImageError, readAssistantImage, removeAssistantImage, uploadAssistantImage } from "../services/assistantImageAttachments";
import { parseAssistantImageUpload } from "../services/assistantImageMultipart";
import { attachSavedQuoteLinks } from "../services/assistant/savedQuoteConversationLinks";
import { bindPreviewReads } from '../services/staffPreviewReadAuthority';
import { bindPlatformSession } from '../services/platformSessionAuthority';
import {bindPreviewLifecycle} from '../services/previewLifecycleAuthority';
import {bindDiagnosticCart} from '../services/diagnosticCartAuthority';

function getUserId(user: unknown): string | null {
  const candidate = user as { id?: unknown; claims?: { sub?: unknown } } | null;
  const id = candidate?.claims?.sub ?? candidate?.id;
  return typeof id === "string" && id.length > 0 ? id : null;
}

function buildActor(req: Request, userId: string): AssistantActor {
  const user = req.user as { email?: unknown; claims?: { email?: unknown } } | undefined;
  const email = user?.claims?.email ?? user?.email;
  const organizationId = typeof req.organizationId === "string" ? req.organizationId : "";
  const authority = resolveAssistantActorAuthority({ actorUserId: userId, organizationId, organizationRole: req.orgRole, authenticationSource: "authenticated_request", tenantSource: "tenant_context" });
  const actor = {
    previewReads: bindPreviewReads(req),
    platformSession: bindPlatformSession(req),
    previewLifecycle: bindPreviewLifecycle(req),
    diagnosticCart: bindDiagnosticCart(req),
    userId,
    email: typeof email === "string" ? email : null,
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    // tenantContext has already excluded customer-portal identities. Do not
    // consume any permission claim or request body field here.
    permissions: authority.grants,
    organizationRole: authority.organizationRole,
  };
  emitAssistantAuthorityShadowDiagnostic(compareAssistantAuthority("chat", legacyChatPermissionsForOrganizationRole(req.orgRole), authority));
  return actor;
}

function conversationSummary(row: any) {
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    // A generated answer may use grants the actor no longer holds. Summary
    // endpoints do not load/re-authorize the evidence behind that answer.
    lastMessagePreview: null,
    lastActivityAt: row.lastActivityAt instanceof Date ? row.lastActivityAt.toISOString() : row.lastActivityAt,
    createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt,
    updatedAt: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : row.updatedAt,
  };
}

function conversationDetail(row: any) {
  return {
    ...conversationSummary(row),
    messages: row.messages.filter((message: any) => message.role !== "system").map((message: any) => messageDto(message)),
  };
}

function messageDto(message: any, turnId = message.turnId) {
  const rawCards = Array.isArray(message.structuredCards) ? message.structuredCards : [];
  const responseState = responseStateForCards(rawCards);
  return {
    id: message.id,
    role: message.role,
    content: message.content,
    // Older persisted turns may contain the legacy metadata marker. It is
    // intentionally read only to derive the server-owned presentation then
    // stripped before the browser receives its visible card collection.
    presentation: responsePresentationForCards(rawCards),
    responseState: message.cleanEvidence?.continuation && responseState ? { ...responseState, retryable: false } : responseState,
    structuredCards: withTurnBoundProposals(rawCards.filter((card: any) => card?.kind !== "response_presentation"), turnId),
    attachments: Array.isArray(message.attachments) ? message.attachments : [],
    provider: message.provider ?? null,
    model: message.model ?? null,
    correlationId: message.correlationId ?? null,
    createdAt: message.createdAt instanceof Date ? message.createdAt.toISOString() : message.createdAt,
  };
}

/** The turn ID is persisted separately from its safe display card. Supplying it
 * only in this authenticated response lets the browser ask for a plan without
 * ever choosing the command or embedding a token in conversation history. */
function withTurnBoundProposals(cards: unknown, turnId: string | null) {
  if (!Array.isArray(cards)) return [];
  return cards.map((card: any) => card?.kind === "action_proposal" && card?.plan && turnId
    ? { ...card, proposal: { ...card.plan, turnId } }
    : card);
}

function sendError(res: Response, error: unknown) {
  if (error instanceof StaffOperationError) return res.status(error.status).json({error:{code:'attachment_inspection_failed',message:error.message,retryable:false}});
  if (error instanceof AssistantImageError) return res.status(error.statusCode).json({ error: { code: "assistant_image_error", message: error.message, retryable: error.statusCode >= 500 } });
  if (error instanceof AssistantServiceError) {
    const turnErrors: Record<string, { code: string; retryable: boolean }> = {
      ASSISTANT_NEW_CHAT_REQUIRED: { code: "new_chat_required", retryable: false },
      ASSISTANT_TURN_BUSY: { code: "turn_busy", retryable: true },
      ASSISTANT_TURN_STALE: { code: "turn_stale", retryable: false },
      ASSISTANT_READ_HISTORY_FORBIDDEN: { code: "history_forbidden", retryable: false },
      ASSISTANT_REPLAY_UNAVAILABLE: { code: "replay_unavailable", retryable: true },
      ASSISTANT_RESERVATION_UNAVAILABLE: { code: "reservation_unavailable", retryable: true },
    };
    const failure = turnErrors[error.code];
    if (failure) return res.status(error.statusCode).json({ error: { ...failure, message: error.message } });
    const code = error.code === "ASSISTANT_CONVERSATION_NOT_FOUND"
      ? "conversation_not_found"
        : error.code === "ASSISTANT_REQUEST_ID_CONFLICT"
          ? "request_id_conflict"
      : error.code === "ASSISTANT_DISABLED"
        ? "assistant_disabled"
        : error.code === "ASSISTANT_MESSAGE_PERSISTENCE_FAILED"
          ? "message_persistence_failed"
        : error.code === "ASSISTANT_TASK_PERSISTENCE_FAILED"
          ? "task_persistence_failed"
        : error.code === "ASSISTANT_AUTH_REQUIRED"
          ? "assistant_unavailable"
          : "turn_failed";
    return res.status(error.statusCode).json({
      error: { code, message: error.message, retryable: error.statusCode >= 500 },
    });
  }
  if (error instanceof z.ZodError) {
    if (error.issues.some(issue => issue.path[0] === "message" && issue.code === "too_big")) {
      return res.status(400).json({ error: { code: "message_too_long", message: ASSISTANT_MESSAGE_TOO_LONG_MESSAGE, retryable: false } });
    }
    return res.status(400).json({
      error: {
        code: "context_invalid",
        message: error.errors.map((issue) => issue.message).join("; "),
        retryable: false,
      },
    });
  }
  console.error("[Assistant] Route failed:", error);
  return res.status(500).json({
    error: { code: "turn_failed", message: "Assistant request failed.", retryable: true },
  });
}

/** Identity is derived exclusively from the authenticated request.  Ignore
 * identity-shaped values a client (or future model payload) might attach while
 * still letting Zod reject every other unknown field. */
function withoutUntrustedIdentity(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const { organizationId: _organizationId, orgId: _orgId, userId: _userId, ...body } = raw as Record<string, unknown>;
  const context = body.context;
  if (context && typeof context === "object" && !Array.isArray(context)) {
    const { organizationId: _contextOrganizationId, orgId: _contextOrgId, userId: _contextUserId, ...safeContext } = context as Record<string, unknown>;
    return { ...body, context: safeContext };
  }
  return body;
}

export interface AssistantRouteDependencies {
  enablement?: Parameters<typeof requireAssistantEnabled>[0];
  service?: AssistantService;
  repository?: AssistantRepository;
  capabilities?: ConstructorParameters<typeof AssistantService>[1];
  decisionProvider?: ConstructorParameters<typeof AssistantService>[2];
  providerResolver?: ConstructorParameters<typeof AssistantService>[3];
}

import { staffActorFromRequest, staffOperationsFor, StaffOperationError } from '../operations';
import { attachmentEvidence } from '../services/documents/attachmentEvidence';

export function registerAssistantRoutes(
  app: Express,
  middleware: { isAuthenticated: RequestHandler; tenantContext: RequestHandler; isAdmin?: RequestHandler },
  dependencies: AssistantRouteDependencies = {},
): void {
  const repository = dependencies.repository ?? new DrizzleAssistantRepository();
  const operations = staffOperationsFor(app);
  const [inspectAttachment, compareAttachment] = attachmentEvidence();
  operations.register(inspectAttachment);
  operations.register(compareAttachment);
  const service = dependencies.service ?? new AssistantService(
    repository,
    dependencies.capabilities ?? new OrganizationAssistantCapabilityResolver(),
    dependencies.decisionProvider, dependencies.providerResolver, operations,
  );
  const { isAuthenticated, tenantContext } = middleware;
  const scoped = [isAuthenticated, tenantContext];
  const guarded = [...scoped, requireAssistantEnabled(dependencies.enablement)];

  if (middleware.isAdmin) app.get("/api/assistant/diagnostics/:reference", ...guarded, middleware.isAdmin, async (req, res) => {
    const scope = resolveScope(req);
    const reference = String(req.params.reference ?? "");
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{7,159}$/.test(reference)) return res.status(404).json({ success: false, error: { code: "DIAGNOSTIC_NOT_FOUND", message: "Diagnostic not found." } });
    const rows = await db.select().from(aiAuditEvents).where(and(eq(aiAuditEvents.orgId, scope.organizationId), or(eq(aiAuditEvents.correlationId, reference), eq(sql<string>`${aiAuditEvents.metadata}->>'referenceId'`, reference)))).orderBy(asc(aiAuditEvents.createdAt)).limit(20);
    const diagnostics = rows.flatMap<unknown>((row) => {
      if (row.eventType === "assistant_turn_persistence_failed") {
        const metadata = row.metadata as Record<string, unknown>;
        return [{ reference: row.correlationId, eventType: row.eventType, occurredAt: row.createdAt,
          stage: typeof metadata.stage === "string" ? metadata.stage : "unknown",
          databaseCode: typeof metadata.databaseCode === "string" ? metadata.databaseCode : null,
          constraint: typeof metadata.constraint === "string" ? metadata.constraint : null,
          table: typeof metadata.table === "string" ? metadata.table : null }];
      }
      const parsed = aiDiagnosticEnvelopeSchema.safeParse(row.metadata);
      return parsed.success ? [parsed.data] : [];
    });
    await db.insert(aiAuditEvents).values({ orgId: scope.organizationId, actorUserId: scope.userId, eventType: "ai_diagnostic_lookup", status: diagnostics.length ? "found" : "not_found", correlationId: reference, metadata: { identifierType: reference.startsWith("aip-") || reference.startsWith("pic-") ? "reference" : "correlation", reference, matchingEvents: diagnostics.length } }).catch(() => undefined);
    if (!diagnostics.length) return res.status(404).json({ success: false, error: { code: "DIAGNOSTIC_NOT_FOUND", message: "Diagnostic not found." } });
    return res.json({ success: true, data: diagnostics });
  });

  const resolveScope = (req: Request) => {
    const userId = getUserId(req.user);
    if (!userId) throw new AssistantServiceError("ASSISTANT_AUTH_REQUIRED", "Unauthorized", 401);
    return { organizationId: getRequestOrganizationId(req), userId };
  };

  app.get("/api/assistant/capabilities", ...scoped, async (req, res) => {
    try {
      const resolvedScope = resolveScope(req);
      const actor = buildActor(req, resolvedScope.userId);
      const data = await service.getCapabilities(resolvedScope, actor);
      return res.json({ success: true, data });
    } catch (error) {
      return sendError(res, error);
    }
  });

  app.get("/api/assistant/conversations", ...guarded, async (req, res) => {
    try {
      const status = req.query.status === "archived" ? "archived" : "active";
      const rows = await service.listConversations(resolveScope(req), status);
      return res.json({ success: true, data: rows.map(conversationSummary) });
    } catch (error) {
      return sendError(res, error);
    }
  });

  app.post("/api/assistant/conversations", ...guarded, async (req, res) => {
    try {
      const data = assistantCreateConversationRequestSchema.parse(withoutUntrustedIdentity(req.body ?? {}));
      const scope = resolveScope(req);
      const conversation = await service.createConversation(scope, data);
      return res.status(201).json({ success: true, data: conversationDetail({ ...conversation, messages: [] }) });
    } catch (error) {
      return sendError(res, error);
    }
  });

  app.post("/api/assistant/conversations/archive", ...guarded, async (req, res) => {
    try {
      const data = assistantBulkArchiveConversationsRequestSchema.parse(withoutUntrustedIdentity(req.body ?? {}));
      const result = await service.archiveConversations(resolveScope(req), data);
      return res.json({ success: true, data: result });
    } catch (error) {
      return sendError(res, error);
    }
  });

  app.get("/api/assistant/conversations/:conversationId", ...guarded, async (req, res) => {
    res.set('Cache-Control','private, no-store');
    try {
      const scope = resolveScope(req);
      const conversation = await service.getConversation(scope, req.params.conversationId, buildActor(req, scope.userId));
      const detail = conversationDetail(conversation);
      // A confirmed plan's in-memory result disappears on refresh. Resolve saved
      // Quotes from server-owned intake sessions under the same user and tenant.
      const savedRows = await db.select({ sessionId: assistantQuoteIntakeSessions.id, quoteId: quotes.id, displayNumber: quotes.displayNumber, quoteNumber: quotes.quoteNumber })
        .from(assistantQuoteIntakeSessions)
        .innerJoin(quotes, and(eq(quotes.id, assistantQuoteIntakeSessions.quoteId), eq(quotes.organizationId, scope.organizationId)))
        .where(and(eq(assistantQuoteIntakeSessions.organizationId, scope.organizationId), eq(assistantQuoteIntakeSessions.userId, scope.userId), eq(assistantQuoteIntakeSessions.conversationId, req.params.conversationId), eq(assistantQuoteIntakeSessions.status, "created")));
      return res.json({ success: true, data: attachSavedQuoteLinks(detail, savedRows) });
    } catch (error) {
      return sendError(res, error);
    }
  });

  app.patch("/api/assistant/conversations/:conversationId", ...guarded, async (req, res) => {
    try {
      const patch = assistantUpdateConversationRequestSchema.parse(withoutUntrustedIdentity(req.body ?? {}));
      const conversation = await service.updateConversation(resolveScope(req), req.params.conversationId, patch);
      return res.json({ success: true, data: conversationSummary(conversation) });
    } catch (error) {
      return sendError(res, error);
    }
  });

  app.post(["/api/assistant/conversations/:conversationId/attachments", "/api/assistant/conversations/:conversationId/images"], ...guarded, async (req, res) => {
    try {
      const scope = { ...resolveScope(req), conversationId: req.params.conversationId };
      if (!String(req.headers["content-type"] ?? "").startsWith("multipart/form-data")) throw new AssistantImageError(400, "Select a file to upload.");
      const image = await parseAssistantImageUpload(req);
      const attachment = await uploadAssistantImage(scope, image);
      return res.status(201).json({ success: true, data: attachment });
    } catch (error) { return sendError(res, error); }
  });

  app.get(["/api/assistant/conversations/:conversationId/attachments/:imageId", "/api/assistant/conversations/:conversationId/images/:imageId"], ...guarded, async (req, res) => {
    try {
      const scope = { ...resolveScope(req), conversationId: req.params.conversationId };
      if (req.query.view === 'text' || req.query.view === 'inspect' || req.query.view === 'compare') {
        const { view, ...query } = req.query;
        const args: Record<string, unknown> = { ...query, attachmentId: req.params.imageId };
        for (const key of ['rowLimit','startRow','startCharacter','charLimit']) if (typeof args[key] === 'string') args[key] = Number(args[key]);
        if (args.pages !== undefined) args.pages = (Array.isArray(args.pages) ? args.pages : [args.pages]).map(Number);
        if (typeof args.sumColumns === 'string') args.sumColumns = [args.sumColumns];
        const actor = {...staffActorFromRequest(req), sourceContext:{conversationId:scope.conversationId, activeAttachmentIds:[req.params.imageId]}};
        const data = await operations.read(view === 'compare' ? compareAttachment.id : inspectAttachment.id, actor, args);
        return res.set('Cache-Control','private, no-store').json({success:true,data});
      }
      const image = await readAssistantImage(scope, req.params.imageId);
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Disposition", `${image.mimeType.startsWith("image/") ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(image.fileName)}`);
      res.type(image.mimeType);
      return res.send(image.buffer);
    } catch (error) { return sendError(res, error); }
  });

  app.delete(["/api/assistant/conversations/:conversationId/attachments/:imageId", "/api/assistant/conversations/:conversationId/images/:imageId"], ...guarded, async (req, res) => {
    try {
      await removeAssistantImage({ ...resolveScope(req), conversationId: req.params.conversationId }, req.params.imageId);
      return res.json({ success: true });
    } catch (error) { return sendError(res, error); }
  });
  app.post("/api/assistant/conversations/:conversationId/turns", ...guarded, async (req, res) => {
    const controller = new AbortController();
    const onClose = () => { if (!res.writableEnded) controller.abort(); };
    res.on("close", onClose);
    const correlationId = crypto.randomUUID();
    res.setHeader("x-assistant-correlation-id", correlationId);
    const rawBody = (req as Request & { rawBody?: unknown }).rawBody;
    console.info("[ASSISTANT_INPUT]", { correlationId, stage: "request_validation", messageCharacters: typeof req.body?.message === "string" ? req.body.message.length : null,
      bodyBytes: Buffer.isBuffer(rawBody) ? rawBody.length : Buffer.byteLength(JSON.stringify(req.body ?? {}), "utf8"), byteMeasurement: Buffer.isBuffer(rawBody) ? "raw_body" : "json_reserialization",
      attachmentCount: Array.isArray(req.body?.attachmentIds) ? req.body.attachmentIds.length : null });
    try {
      const data = assistantTurnRequestSchema.parse(withoutUntrustedIdentity(req.body ?? {}));
      const scope = resolveScope(req);
      const result = await measureOperatorTurn(correlationId, () => service.createTurn(
        scope,
        req.params.conversationId,
        buildActor(req, scope.userId),
        data,
        { signal: controller.signal, correlationId },
      ));
      return res.set('Cache-Control','private, no-store').status(201).json({
        success: true,
        data: {
          turnId: result.turnId,
          correlationId: result.correlationId,
          message: { ...messageDto(result.assistantMessage, result.turnId), correlationId: result.correlationId },
          status: result.status,
          usage: {
            correlationId: result.correlationId,
            conversationId: result.conversation.id,
            turnId: result.turnId,
            provider: result.assistantMessage.provider ?? null,
            model: result.assistantMessage.model ?? null,
          },
        },
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      return sendError(res, error);
    } finally {
      res.off("close", onClose);
    }
  });
}
