import {
  assistantToolNameValues,
  type AssistantContextEnvelope,
  type AssistantCreateConversationRequest,
  type AssistantResponsePresentation,
  type AssistantResponseState,
  type AssistantStructuredCard,
  type AssistantBulkArchiveConversationsRequest,
  type AssistantUpdateConversationRequest,
  type AssistantTurnRequest,
  type AssistantReportResolutionSelectionRequest,
  type AssistantReportResolutionCancelRequest,
} from "@shared/assistantContracts";
import { formatAssistantDisplayValue } from "@shared/assistantDisplay";
import { assistantReportResolutionCancelRequestSchema, assistantReportResolutionSelectionRequestSchema, assistantTurnRequestSchema } from "@shared/assistantContracts";
import { AssistantOrchestrationService, type AssistantToolExecutionAudit } from "./orchestration";
import { ConfiguredAssistantPlanner, type AssistantPlanner } from "./providerPlanning";
import { createStage2AssistantToolAdapters } from "./assistantToolAdapters";
import { AssistantOperatorRuntime, parseAssistantOperatorDecisionText, type AssistantOperatorBusinessContext, type AssistantOperatorDecisionProvider, type AssistantOperatorObservation, type AssistantOperatorTrustedObservation } from "./operatorRuntime";
import { ConfiguredAssistantOperatorDecisionProvider } from "./operatorDecisionProvider";
import { containsOrderReadEvidence, displayedOrderGroup, mayReadOrderEvidence } from "./displayedOrderGroup";
import { mayReplayRegisteredReads } from "./historicalReadAuthority";
import { runOperatorAnalysis } from "./operatorAnalysisWorkspace";
import { createAssistantAttachmentAnalysisTools } from "./attachmentAnalysisTools";
import { activeDocumentContext } from "./activeDocumentContext";
import { createPurchaseOrderAttachmentTool } from "./purchaseOrderAttachmentTool";
import { createVendorPurchasingBinding, runPurchasingReview } from "./vendorPurchasingBinding";
import { createAssistantOperatorToolExecutor, type AssistantOperatorSemanticTool } from "./operatorToolExecutor";
import { createProductCloneApplicationTool } from "./productCloneApplicationTool";
import { createApplicationOperationTools } from "./applicationOperationTools";
import type { AssistantOperatorToolExecutor } from "./operatorRuntime";
import { AssistantOperatorTaskPersistenceError, DrizzleAssistantOperatorTaskStore, type AssistantOperatorTaskStore, type MaterialTaskTransition } from "./operatorTaskContext";
import { createQuoteInternalNoteCompositeSemanticTool } from "./execution/quoteInternalNoteCompositeTool";
import { resolveExplicitCreationEntity } from "./materialEntityIntent";
import { assistantMaterialActionService, AssistantMaterialActionError } from "./materialActionService";
import { MATERIAL_REVIEW_KEY, handleMaterialReply, isAffirmativeMaterialReply, materialConfirmationQuestion, materialSkuQuestion, readMaterialPendingReview, startMaterialPendingReview } from "./materialPendingReview";
import { availablePublicWebResearchTools } from "./publicWebResearch";
import { OpenAiCompatibleBugReviewProvider } from "../ai/providers/configuredProvider";
import type { AiConversationMessage } from "../ai/providers/AiProviderAdapter";
import { getAssistantImageRows, loadAssistantProviderAttachmentContext } from "../assistantImageAttachments";
import type { AssistantImageAttachment } from "@shared/assistantContracts";
import { aiProviderResolver } from "../ai/aiProviderResolver";
import { resolveAiProviderCapabilities } from "../ai/providers/providerCapabilities";
import { productManagementSkillService, type ActiveSemanticProductDraftContext } from "./productManagementSkill";
import { ExistingProductEditError, existingProductEditOperationsSchema, existingProductEditService, type TrustedExistingProductEditContext } from "./existingProductEditService";
import { existingProductEditProviderInputSchema, existingProductEditValidationDetails } from "./existingProductEditContract";
import { currentTurnProductResolution, existingProductIdForMutation, isProductResolutionObservation } from "./trustedProductState";
import {
  derivePendingOperatorActionContext,
  mergeOperatorConversationResourceContext,
  pendingActionForCurrentResources,
  pendingActionWithClarification,
  type OperatorConversationResourceContext,
  type PendingOperatorActionContext,
} from "./operatorConversationContext";
import { quoteDraftIntakeService } from "./quoteDraftIntakeService";
import { createQuoteApplicationTools, createQuoteEditorApplicationTools } from "./quoteApplicationTools";
import { describeCurrentReadiness } from "./currentOrderReadinessTool";
import { getOperatorTransportAttempts, recordOperatorCompletion } from "./operatorTurnMetrics";
import { createPhysicalReadinessTool } from "./physicalReadinessTool";
import { createProductionCompletionTool } from "./productionCompletionTool";
import { orderIntakeService } from "./orderIntakeService";
import { createOrderPreparationTools } from "./orderPreparationTools";
import { crmManagementService } from "./crmManagementService";
import { productionOperationsService } from "./productionOperationsService";
import { productionIntakeBinding } from "./productionIntakeBinding";
import { fulfillmentOperationsService } from "./fulfillmentOperationsService";
import { billingInvoiceOperationsService } from "./billingInvoiceOperationsService";
import { paymentOperationsService } from "./paymentOperationsService";
import { persistAiDiagnostic } from "../aiDiagnosticsService";
import {
  getAssistantCapabilityProjection,
} from "./assistantCapabilities";
import { AnalyticalCustomerResolutionService, type PersistedAnalyticalResolution } from "./analyticalCustomerResolution";
import { resolveSystemGuideAnswer } from "./systemGuide";
import {
  getAssistantCapability,
  type AssistantIntentPlan,
} from "./assistantIntentPlanner";
import {
  ConfiguredAssistantIntentPlannerProvider,
  type AssistantIntentPlannerProvider,
} from "./intentPlannerProvider";

type AssistantResultCard = Extract<AssistantStructuredCard, { summary: string }>;

export const ASSISTANT_UNAVAILABLE_REPLY = "I can't answer that until a compatible AI provider is configured.";

export class AssistantServiceError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
  }
}

export interface AssistantActor {
  organizationRole?: string | null;
  userId: string;
  email: string | null;
  ipAddress: string | null;
  userAgent: string | null;
  permissions?: readonly string[];
}

export interface AssistantScope {
  organizationId: string;
  userId: string;
}

export interface AssistantConversationRecord {
  id: string;
  organizationId: string;
  userId: string;
  title: string;
  status: "active" | "archived";
  lastMessagePreview?: string | null;
  lastActivityAt: Date | string;
  createdAt: Date | string;
  updatedAt: Date | string;
}

export interface AssistantMessageRecord {
  id: string;
  conversationId: string;
  turnId: string | null;
  role: "user" | "assistant" | "system";
  content: string;
  attachments?: AssistantImageAttachment[];
  presentation?: AssistantResponsePresentation;
  structuredCards?: unknown[];
  provider?: string | null;
  model?: string | null;
  correlationId?: string | null;
  createdAt: Date | string;
}

export interface AssistantConversationDetailRecord extends AssistantConversationRecord {
  messages: AssistantMessageRecord[];
}

export interface AssistantTurnResult {
  turnId: string;
  correlationId: string;
  status: "responded" | "failed";
  conversation: AssistantConversationDetailRecord;
  userMessage: AssistantMessageRecord;
  assistantMessage: AssistantMessageRecord;
}

export interface AssistantRepository {
  listConversations(scope: AssistantScope, status?: "active" | "archived"): Promise<AssistantConversationRecord[]>;
  createConversation(input: AssistantScope & { title?: string | null }): Promise<AssistantConversationRecord>;
  getConversation(scope: AssistantScope & { conversationId: string }): Promise<AssistantConversationDetailRecord | null>;
  getLatestAssistantMessage(scope: AssistantScope & { conversationId: string }): Promise<AssistantMessageRecord | null>;
  getTurnByClientRequestId?(input: AssistantScope & { conversationId: string; clientRequestId: string }): Promise<AssistantTurnResult | null>;
  recordTurnPersistenceFailure?(input: AssistantScope & { conversationId: string; correlationId: string; stage: string; databaseCode: string | null; constraint: string | null; table: string | null }): Promise<void>;
  updateConversation(input: AssistantScope & { conversationId: string; patch: AssistantUpdateConversationRequest }): Promise<AssistantConversationRecord | null>;
  archiveConversations(input: AssistantScope & { conversationIds: string[] }): Promise<AssistantConversationRecord[]>;
  /** Replaces the canonical Product Intent cards on the assistant turn that
   * already owns this proposal. This keeps interaction revisions bound to a
   * persisted turn instead of trusting a browser-created action envelope. */
  replaceCanonicalProductIntentCards?(input: AssistantScope & {
    conversationId: string;
    proposalId: string;
    cards: AssistantStructuredCard[];
  }): Promise<AssistantMessageRecord | null>;
  createFoundationTurn(input: AssistantScope & {
    conversationId: string;
    actor: AssistantActor;
    message: string;
    attachmentIds?: string[];
    context: AssistantContextEnvelope;
    clientRequestId?: string;
    response: string;
    correlationId: string;
    status?: "responded" | "failed";
    structuredCards?: AssistantStructuredCard[];
    presentation?: AssistantResponsePresentation;
    /** A deterministic title applied only by the repository to an untouched
     * fallback conversation. User-provided titles always remain authoritative. */
    initialTitle?: string;
    provider?: string | null;
    model?: string | null;
    mode?: string;
    promptVersion?: string;
    errorCode?: string | null;
    errorMessage?: string | null;
    toolExecutions?: Array<{
      toolName: string; toolVersion: string; status: "succeeded" | "failed" | "disabled";
      errorCode?: string; auditStatus: string; durationMs: number;
      failureCategory?: string; failingStep?: string; coreResultSucceeded?: boolean;
      operationalMetadata?: { resourceTypes: readonly string[]; resultCount: number; depth?: number; truncated?: boolean };
    }>;
    materialTaskTransition?: MaterialTaskTransition;
  }): Promise<AssistantTurnResult | null>;
  /** A continuation writes only the resumed assistant output. It must not add
   * another user message, and its implementation owns the atomic resolution
   * transition/result reference with that assistant message. */
  createReportResolutionContinuation?(input: AssistantScope & {
    resolutionId: string;
    actor: AssistantActor;
    plan: unknown;
    context: AssistantContextEnvelope;
    response: string;
    structuredCards: AssistantStructuredCard[];
    correlationId: string;
    provider: string | null;
    model: string | null;
    toolExecutions: Array<{
      toolName: string; toolVersion: string; status: "succeeded" | "failed" | "disabled";
      errorCode?: string; auditStatus: string; durationMs: number;
      failureCategory?: string; failingStep?: string; coreResultSucceeded?: boolean;
      operationalMetadata?: { resourceTypes: readonly string[]; resultCount: number; depth?: number; truncated?: boolean };
    }>;
  }): Promise<AssistantTurnResult | null>;
}

export interface AssistantCapabilityResolver {
  getCapabilities(organizationId: string): Promise<{ enabled: boolean; toolsEnabled?: boolean; providerConfigured?: boolean; externalResearchEnabled?: boolean; unavailableReason?: string | null }>;
}

type AssistantCapabilitySummary = Awaited<ReturnType<AssistantService["getCapabilities"]>>;

function hasPermission(actor: AssistantActor | undefined, permission: string): boolean {
  return Boolean(actor?.permissions?.includes(permission));
}

/** A named request that also states one or more concrete Product Builder
 * facts must enter the canonical flow with those facts.  This is a narrow
 * creation guard, not a prose-to-patch parser: the provider still supplies
 * the schema-validated business operations. */
function newProductRequestRequiresInitialOperations(message: string): boolean {
  const hasExplicitName = /\b(?:named|called)\s+(?:["“][^"”]{1,160}["”]|[^.!?]{1,160})/i.test(message);
  const hasProductDetail = /\b(?:requires?\s+dimensions|per[-\s]?square[-\s]?foot|per[-\s]?piece|option|default|pricing|price|category)\b/i.test(message);
  return hasExplicitName && hasProductDetail;
}

function operatorConversationHistory(messages: AssistantMessageRecord[]): AiConversationMessage[] {
  const history: AiConversationMessage[] = [];
  let characters = 0;
  // Keep a recent chronological suffix without rewriting persisted messages.
  // No age cutoff: reopening or pausing a conversation does not change its topic.
  for (let index = messages.length - 1; index >= 0 && history.length < 40; index--) {
    const { role, content, attachments } = messages[index]!;
    if (role !== "user" && role !== "assistant") continue;
    if (characters + content.length > 64_000) break;
    history.push({ role, content, ...(role === "user" && attachments?.length ? { attachmentIds: attachments.map(item => item.id) } : {}) });
    characters += content.length;
  }
  return history.reverse();
}

function isStaffRoleDiscussion(message: string, messages: readonly AiConversationMessage[]): boolean {
  const roleRequest = (text: string) => /\b(?:promot\w*|demot\w*|role|permissions?)\b/i.test(text)
    && /\b(?:user|staff|owner|admin|employee|manager)\b/i.test(text);
  if (roleRequest(message)) return true;
  const priorUser = [...messages].reverse().find((item) => item.role === "user");
  const priorAssistant = [...messages].reverse().find((item) => item.role === "assistant");
  // Bind explanatory pronouns to the immediate exchange, not a retained task.
  return Boolean((priorUser && roleRequest(priorUser.content) || priorAssistant && roleRequest(priorAssistant.content))
    && (/\b(?:him|her|them|this|that|it|promoting)\b/i.test(message) || /^(?:why\??|(?:please\s+)?explain(?:\s+why)?[?.]?)$/i.test(message.trim()))
    && /\b(?:why|because|rule|ability|can(?:not|'t)?|policy|restriction|explain)\b/i.test(message)
    && !/\b(?:product|coroplast|order|invoice|quote|material)\b/i.test(message));
}

export function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function titleFromMessage(message: string): string {
  const normalized = message
    .normalize("NFKC")
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/[`*_#<>\[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.!?]+$/, "");
  if (!normalized) return "New chat";

  if (/^(?:summari[sz]e|give me (?:a )?(?:summary|overview)|tell me about|what is) (?:this|the current) order\b/i.test(normalized)) {
    return "Current Order Summary";
  }
  const orderLookup = /^(?:find|show|look up|lookup|get)\s+(?:order\s+)?(?:ord[\s-]*)?(\d{1,12})\b/i.exec(normalized);
  if (orderLookup) return `Find Order ORD-${orderLookup[1]}`;
  if (/\b(?:create|start|set up|setup)\b.*\bproduct\b/i.test(normalized)) return "Product Draft Setup";
  const namedLookup = /^(?:find|show|look up|lookup|get)\s+(?:customer|product)\s+(.+)$/i.exec(normalized);
  if (namedLookup?.[1]) return `${namedLookup[1].replace(/[.!?]+$/, "").slice(0, 72)} Lookup`;
  return normalized.slice(0, 96);
}

/** Conversation cards are presentation-only, but their server-created intake
 * session reference lets a later plain-language reply continue the canonical
 * Product Intake state rather than reconstructing a product from chat text. */
function activeProductIntakeSession(messages: AssistantMessageRecord[]): string | null {
  for (const message of [...messages].reverse()) {
    if (message.role !== "assistant") continue;
    for (const card of [...(message.structuredCards ?? [])].reverse()) {
      const candidate = card as { kind?: unknown; details?: { sessionId?: unknown; proposalId?: unknown }; plan?: { action?: unknown; intakeSessionId?: unknown } };
      if (candidate.kind === "canonical_product_intent_proposal" && typeof candidate.details?.proposalId === "string") return candidate.details.proposalId;
      if (candidate.kind === "action_proposal" && candidate.plan?.action === "products.create_inactive_draft" && typeof candidate.plan.intakeSessionId === "string") return candidate.plan.intakeSessionId;
      if (candidate.kind === "action_proposal" && candidate.plan?.action === "products.update_inactive_draft" && typeof candidate.plan.intakeSessionId === "string") return candidate.plan.intakeSessionId;
      if (candidate.kind === "product_intake_summary" && typeof candidate.details?.sessionId === "string") return candidate.details.sessionId;
    }
  }
  return null;
}

/** Persist only reduced, server-validated entity references. These are a
 * continuity aid for a later conversational turn, never a source of tenant
 * scope or authorization. */
function mergeOperatorEntityReferences(
  existing: Array<{ type: string; id: string; label?: string }>,
  observations: readonly AssistantOperatorObservation[],
): Array<{ type: string; id: string; label?: string }> {
  const references = new Map<string, { type: string; id: string; label?: string }>();
  const add = (type: unknown, id: unknown, label?: unknown) => {
    if (typeof type !== "string" || !/^(?:quote|customer|contact|order|order_line|production_job|fulfillment|pickup_activity|shipment|product|invoice)$/.test(type)) return;
    if (typeof id !== "string" || !/^[A-Za-z0-9:_-]{1,128}$/.test(id)) return;
    references.set(`${type}:${id}`, { type, id, ...(typeof label === "string" && label.trim() ? { label: label.trim().slice(0, 240) } : {}) });
  };
  const currentProduct = currentTurnProductResolution(observations);
  for (const reference of existing) if (!(currentProduct.attempted && reference.type === "product")) add(reference.type, reference.id, reference.label);
  for (const observation of observations) {
    for (const link of observation.result?.provenance?.sourceLinks ?? []) {
      add(link.entityType, link.entityId, link.label);
    }
    // quotes.search has a strict shared result schema. Reading its reduced
    // rows here retains every returned reference even when provenance is
    // intentionally capped at ten source links.
    if (observation.toolName !== "quotes.search" || !observation.result?.data || typeof observation.result.data !== "object") continue;
    const rows = (observation.result.data as { quotes?: unknown }).quotes;
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const quote = row as { quoteId?: unknown; quoteNumber?: unknown; customer?: { id?: unknown; name?: unknown }; relatedOrderId?: unknown };
      add("quote", quote.quoteId, typeof quote.quoteNumber === "string" ? `Quote ${quote.quoteNumber}` : undefined);
      add("customer", quote.customer?.id, quote.customer?.name);
      add("order", quote.relatedOrderId);
    }
  }
  if (currentProduct.productId && !references.has(`product:${currentProduct.productId}`)) add("product", currentProduct.productId);
  return Array.from(references.values()).slice(-25);
}

const registeredReadToolNames = new Set<string>([...assistantToolNameValues, "analysis.run", "web.search", "web.open"]);
const trustedObservationStorageKey = "trustedReadObservations";
const MAX_TRUSTED_OPERATOR_OBSERVATIONS = 5;
const MAX_TRUSTED_OPERATOR_OBSERVATION_BYTES = 16_000;
const recentOperationStorageKey = "recentOperatorOperations";
const MAX_RECENT_OPERATOR_OPERATIONS = 12;
const completedTurnStorageKey = "recentCompletedOperatorTurn";
const MAX_RETAINED_COMPLETED_TURN_CHARS = 6_000;
const activeResourceContextStorageKey = "activeResourceContext";
const pendingActionContextStorageKey = "pendingActionContext";

function persistedActiveResourceContext(semanticChanges: Record<string, unknown>): OperatorConversationResourceContext | null {
  const candidate = semanticChanges[activeResourceContextStorageKey];
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
  const value = candidate as Record<string, unknown>;
  if (typeof value.capturedAt !== "string" || !Array.isArray(value.resources)) return null;
  const resources = value.resources.flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const resource = item as Record<string, unknown>;
    return typeof resource.type === "string" && /^(?:customer|contact|order|order_line|production_job|fulfillment|pickup_activity|shipment|quote|product|invoice)$/.test(resource.type)
      && typeof resource.id === "string" && /^[A-Za-z0-9:_-]{1,128}$/.test(resource.id)
      ? [{ type: resource.type as OperatorConversationResourceContext["resources"][number]["type"], id: resource.id, ...(typeof resource.label === "string" && resource.label.trim() ? { label: resource.label.trim().slice(0, 240) } : {}) }]
      : [];
  }).slice(-20);
  return { resources, capturedAt: value.capturedAt };
}

function persistedPendingActionContext(semanticChanges: Record<string, unknown>): PendingOperatorActionContext | null {
  const candidate = semanticChanges[pendingActionContextStorageKey];
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
  const value = candidate as Record<string, unknown>;
  if (value.action !== "fulfillment_pickup" || !["none", "awaiting_binary_confirmation", "confirmed"].includes(String(value.confirmation))) return null;
  const reference = (raw: unknown) => raw && typeof raw === "object" && !Array.isArray(raw)
    && typeof (raw as Record<string, unknown>).type === "string" && typeof (raw as Record<string, unknown>).id === "string"
    ? raw as PendingOperatorActionContext["order"]
    : null;
  return {
    action: "fulfillment_pickup", order: reference(value.order), orderLine: reference(value.orderLine), fulfillment: reference(value.fulfillment),
    quantity: typeof value.quantity === "number" && Number.isSafeInteger(value.quantity) && value.quantity > 0 ? value.quantity : null,
    timing: value.timing === "today" ? "today" : null,
    confirmation: value.confirmation as PendingOperatorActionContext["confirmation"],
  };
}

/** The only Product planning structure exposed to an Operator function call.
 * It deliberately contains business labels and values, never patch paths,
 * IDs, revisions, fingerprints, serverOwnedFields, or PBV2 state. The
 * Canonical Capability Registry and shared operation schemas remain capability
 * and business-validity authority. */
const semanticProductOperationsToolInputSchema: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["operations"],
  properties: {
    operations: {
      type: "array",
      minItems: 1,
      maxItems: 24,
      items: {
        oneOf: [
          { type: "object", additionalProperties: false, required: ["op", "optionGroup", "value"], properties: { op: { const: "set_option_default" }, optionGroup: { type: "string" }, value: { type: "string" } } },
          { type: "object", additionalProperties: false, required: ["op", "category"], properties: { op: { const: "set_category" }, category: { type: "string" } } },
          { type: "object", additionalProperties: false, required: ["op", "material"], properties: { op: { const: "set_material" }, material: { type: "string" } } },
          { type: "object", additionalProperties: false, required: ["op"], properties: { op: { const: "clear_material" } } },
          { type: "object", additionalProperties: false, required: ["op", "mode"], properties: { op: { const: "set_measurement_mode" }, mode: { enum: ["dimensions_required", "quantity_only"] } } },
          { type: "object", additionalProperties: false, required: ["op", "basis"], properties: { op: { const: "set_pricing_basis" }, basis: { enum: ["per_piece", "per_square_foot"] } } },
          { type: "object", additionalProperties: false, required: ["op", "optionGroup", "required", "selectionMode"], properties: { op: { const: "add_option_group" }, optionGroup: { type: "string" }, required: { type: "boolean" }, selectionMode: { enum: ["single", "multiple"] } } },
          { type: "object", additionalProperties: false, required: ["op", "optionGroup", "name"], properties: { op: { const: "rename_option_group" }, optionGroup: { type: "string" }, name: { type: "string" } } },
          { type: "object", additionalProperties: false, required: ["op", "optionGroup", "value"], properties: { op: { const: "add_option_value" }, optionGroup: { type: "string" }, value: { type: "string" } } },
          { type: "object", additionalProperties: false, required: ["op", "optionGroup", "label", "multiline", "required"], properties: { op: { const: "add_text_input" }, optionGroup: { type: "string" }, label: { type: "string" }, multiline: { type: "boolean" }, required: { type: "boolean" }, whenOptionGroup: { type: "string" }, whenValue: { type: "string" } } },
          { type: "object", additionalProperties: false, required: ["op", "optionGroup", "value", "priceCents"], properties: { op: { const: "set_option_rate" }, optionGroup: { type: "string" }, value: { type: "string" }, priceCents: { type: "integer", minimum: 0 }, basis: { enum: ["per_piece", "per_square_foot"] } } },
          { type: "object", additionalProperties: false, required: ["op", "optionGroup", "basis", "rows"], properties: { op: { const: "set_option_quantity_tiers" }, optionGroup: { type: "string" }, basis: { enum: ["per_piece", "per_square_foot"] }, rows: { type: "array", minItems: 1, items: { type: "object", additionalProperties: false, required: ["value", "tiers"], properties: { value: { type: "string" }, tiers: { type: "array", minItems: 1, items: { type: "object", additionalProperties: false, required: ["minimumQuantity", "priceCents"], properties: { minimumQuantity: { type: "integer", minimum: 1 }, priceCents: { type: "integer", minimum: 0 } } } } } } } } },
          { type: "object", additionalProperties: false, required: ["op", "optionGroup", "value", "percent"], properties: { op: { const: "set_option_price_impact" }, optionGroup: { type: "string" }, value: { type: "string" }, percent: { type: "number", minimum: -100, maximum: 100 }, replacesPercentageWhen: { type: "object", additionalProperties: false, required: ["optionGroup", "value"], properties: { optionGroup: { type: "string" }, value: { type: "string" } } } } },
          { type: "object", additionalProperties: false, required: ["op", "optionGroup", "whenOptionGroup", "whenValue"], properties: { op: { const: "set_option_group_availability" }, optionGroup: { type: "string" }, whenOptionGroup: { type: "string" }, whenValue: { type: "string" } } },
          { type: "object", additionalProperties: false, required: ["op", "optionGroup", "value"], properties: { op: { const: "remove_option_value" }, optionGroup: { type: "string" }, value: { type: "string" } } },
          { type: "object", additionalProperties: false, required: ["op", "optionGroup"], properties: { op: { const: "remove_option_group" }, optionGroup: { type: "string" } } },
          { type: "object", additionalProperties: false, required: ["op", "name"], properties: { op: { const: "set_product_name" }, name: { type: "string" } } },
          { type: "object", additionalProperties: false, required: ["op", "description"], properties: { op: { const: "set_product_description" }, description: { type: "string" } } },
          { type: "object", additionalProperties: false, required: ["op", "priceCents", "basis"], properties: { op: { const: "set_scalar_price" }, priceCents: { type: "integer", minimum: 0 }, basis: { enum: ["per_piece", "per_square_foot"] } } },
          { type: "object", additionalProperties: false, required: ["op", "detail"], properties: { op: { const: "record_unsupported_detail" }, detail: { enum: ["customer_specific_availability", "grommet_quantity"] } } },
          { type: "object", additionalProperties: false, required: ["op", "requiresProofApproval"], properties: { op: { const: "set_proof_requirement" }, requiresProofApproval: { type: "boolean" } } },
        ],
      },
    },
  },
};
/** The initial-create capability deliberately reuses the exact operation-array
 * schema published by products.apply_operations. */
const beginProductDraftToolInputSchema: Record<string, unknown> = {
  type: "object", additionalProperties: false,
  properties: { target: { enum: ["new_product"] }, initialOperations: (semanticProductOperationsToolInputSchema.properties as Record<string, unknown>).operations },
};

/** Read-only draft pricing accepts business labels only. A single bounded
 * batch keeps ordinary multi-scenario questions inside one Operator call. */
const draftPricingPreviewToolInputSchema: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["scenarios"],
  properties: {
    scenarios: {
      type: "array", minItems: 1, maxItems: 12,
      items: {
        type: "object", additionalProperties: false, required: ["squareFeet"],
        properties: {
          squareFeet: { type: "number", exclusiveMinimum: 0 },
          quantity: { type: "integer", minimum: 1 },
          selections: {
            type: "array", maxItems: 12,
            items: {
              type: "object", additionalProperties: false, required: ["optionGroup", "value"],
              properties: { optionGroup: { type: "string", minLength: 1, maxLength: 160 }, value: { type: "string", minLength: 1, maxLength: 160 } },
            },
          },
        },
      },
    },
  },
};

type DraftPricingScenario = { squareFeet: number; quantity?: number; selections?: Array<{ optionGroup: string; value: string }> };

function parseDraftPricingScenarios(value: unknown): DraftPricingScenario[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > 12) return null;
  const scenarios: DraftPricingScenario[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const scenario = item as Record<string, unknown>;
    if (typeof scenario.squareFeet !== "number" || !Number.isFinite(scenario.squareFeet) || scenario.squareFeet <= 0) return null;
    if (scenario.quantity !== undefined && (typeof scenario.quantity !== "number" || !Number.isInteger(scenario.quantity) || scenario.quantity <= 0)) return null;
    if (scenario.selections !== undefined && (!Array.isArray(scenario.selections) || scenario.selections.length > 12 || !scenario.selections.every((selection) => selection && typeof selection === "object" && !Array.isArray(selection) && typeof (selection as Record<string, unknown>).optionGroup === "string" && typeof (selection as Record<string, unknown>).value === "string"))) return null;
    scenarios.push({ squareFeet: scenario.squareFeet, ...(typeof scenario.quantity === "number" ? { quantity: scenario.quantity } : {}), ...(Array.isArray(scenario.selections) ? { selections: scenario.selections as Array<{ optionGroup: string; value: string }> } : {}) });
  }
  return scenarios;
}

/** Financial reads require authorization at every retrieval. Never retain an
 * analytics observation for a later direct-answer turn, because a user's role
 * may have changed since the original read. */
function mayPersistTrustedObservation(toolName: string): boolean {
  return !toolName.startsWith("analytics.");
}

function persistedTrustedObservations(semanticChanges: Record<string, unknown>): AssistantOperatorTrustedObservation[] {
  const candidate = semanticChanges[trustedObservationStorageKey];
  if (!Array.isArray(candidate)) return [];
  return candidate.flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const value = item as Record<string, unknown>;
    return typeof value.toolName === "string" && mayPersistTrustedObservation(value.toolName) && typeof value.capturedAt === "string" && "data" in value
      ? [{ toolName: value.toolName, data: value.data, capturedAt: value.capturedAt, ...(typeof value.warning === "string" ? { warning: value.warning.slice(0, 300) } : {}) }]
      : [];
  }).slice(-MAX_TRUSTED_OPERATOR_OBSERVATIONS);
}

function persistedRecentOperatorOperations(semanticChanges: Record<string, unknown>): string[] {
  const candidate = semanticChanges[recentOperationStorageKey];
  return Array.isArray(candidate)
    ? candidate.filter((item): item is string => typeof item === "string" && item.length > 0 && item.length <= 160).slice(-MAX_RECENT_OPERATOR_OPERATIONS)
    : [];
}

type RetainedCompletedOperatorTurn = {
  goal: string;
  response: string;
  workingSummary: string | null;
  capturedAt: string;
};

function retainedCompletedOperatorTurn(semanticChanges: Record<string, unknown>): RetainedCompletedOperatorTurn | null {
  const candidate = semanticChanges[completedTurnStorageKey];
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
  const value = candidate as Record<string, unknown>;
  if (typeof value.goal !== "string" || typeof value.response !== "string" || typeof value.capturedAt !== "string") return null;
  if (!value.goal.trim() || !value.response.trim() || value.goal.length > MAX_RETAINED_COMPLETED_TURN_CHARS || value.response.length > MAX_RETAINED_COMPLETED_TURN_CHARS) return null;
  return {
    goal: value.goal,
    response: value.response,
    workingSummary: typeof value.workingSummary === "string" && value.workingSummary.trim() ? value.workingSummary : null,
    capturedAt: value.capturedAt,
  };
}

function completedOperatorTurn(input: { goal: string; response: string; workingSummary: string | null }): RetainedCompletedOperatorTurn | null {
  const goal = input.goal.trim().slice(0, MAX_RETAINED_COMPLETED_TURN_CHARS);
  const response = input.response.trim().slice(0, MAX_RETAINED_COMPLETED_TURN_CHARS);
  if (!goal || !response) return null;
  return {
    goal,
    response,
    workingSummary: input.workingSummary?.trim().slice(0, 2_000) || null,
    capturedAt: new Date().toISOString(),
  };
}

function operatorBusinessContext(input: {
  domain: string | null;
  workingSummary: string | null;
  missingInformation: string[];
  semanticChanges: Record<string, unknown>;
  activeSemanticProductDraft: ActiveSemanticProductDraftContext | null;
  canBeginProductDraft: boolean;
  canApplyProductOperations: boolean;
  existingProduct: TrustedExistingProductEditContext | null;
  canEditExistingProduct: boolean;
  canCloneProduct: boolean;
}): AssistantOperatorBusinessContext {
  const product = input.activeSemanticProductDraft;
  const unresolvedDecisions = product
    ? product.outstandingDecisions.map((decision) => ({ item: decision.path, question: decision.question, choices: decision.choices }))
    : input.missingInformation.map((item) => ({ item }));
  return {
    taskType: input.existingProduct ? "existing_product" : product ? "product_draft" : input.domain ?? "general_assistance",
    businessStateSummary: product
      ? `Product draft \"${product.name}\" is ${product.readyForReview ? "ready for review" : "still collecting business decisions"}.`
      : input.existingProduct ? `Existing persisted product \"${input.existingProduct.name}\" is ${input.existingProduct.lifecycle}; its current pricing configuration is PBV2 ${input.existingProduct.pricingLifecycle}.`
        : input.workingSummary,
    // A fresh tenant-scoped Product read is authoritative. Older prose may
    // describe a proposal that never reached GO, so it must not compete with
    // persisted lifecycle/configuration facts on existing-Product turns.
    recentCompletedTurn: input.existingProduct ? null : retainedCompletedOperatorTurn(input.semanticChanges),
    unresolvedDecisions,
    recentOperations: product?.recentBusinessOperations ?? persistedRecentOperatorOperations(input.semanticChanges).filter((operation) => operation !== "products.apply_existing_operations"),
    trustedSelections: product?.trustedSelections ?? [],
    readiness: product ? (product.readyForReview ? "ready" : product.outstandingDecisions.length ? "needs_input" : "in_progress") : unresolvedDecisions.length ? "needs_input" : "unknown",
    constraints: input.existingProduct
      ? ["This is an existing persisted product, not a new Product Builder draft.", "Discover its supported change operation with application.operations, then use application.prepare_change for a concrete review that requires GO.", "Use products.begin_draft only when the user intends to create a new product, excluding a clone/copy or a Product based on this one: discover products.clone_to_inactive_draft for those requests."]
      : product
      ? ["Use only products.apply_operations for a draft edit.", "Do not regenerate the product or expose canonical persistence data.", "Product creation remains review/GO-gated."]
      : ["Use registered, permission-aware tools only.", "Trusted observations are not authorization or freshness authority."],
    capabilities: [
      ...(input.canBeginProductDraft ? ["products.begin_draft"] : []),
      ...(input.canApplyProductOperations ? ["products.apply_operations"] : []),
      ...(input.canApplyProductOperations ? ["products.preview_draft_pricing"] : []),
      ...((input.canEditExistingProduct && input.existingProduct) || input.canCloneProduct ? ["application.operations", "application.prepare_change"] : []),
    ],
    existingProduct: input.existingProduct,
  };
}

/** Persist only validated static read results. Semantic planning output and
 * presentation/action cards are intentionally excluded. */
function mergeTrustedOperatorObservations(
  semanticChanges: Record<string, unknown>,
  observations: readonly AssistantOperatorObservation[],
  recentCompletedTurn: RetainedCompletedOperatorTurn | null,
  clearCompletedTurn = false,
): Record<string, unknown> {
  const hasCurrentProductEvidence = observations.some(isProductResolutionObservation);
  const retained = persistedTrustedObservations(semanticChanges).filter((item) => !hasCurrentProductEvidence || (item.toolName !== "products.get_summary" && item.toolName !== "products.get_pricing" && item.toolName !== "search.global"));
  const additions = observations.flatMap((observation) => {
    if (!registeredReadToolNames.has(observation.toolName) || !mayPersistTrustedObservation(observation.toolName) || observation.status !== "succeeded" || !observation.result?.provenance) return [];
    try {
      const data = JSON.parse(JSON.stringify(observation.result.data));
      if (JSON.stringify(data).length > MAX_TRUSTED_OPERATOR_OBSERVATION_BYTES) return [];
      const warning = observation.result.warning ?? observation.warning;
      return [{ toolName: observation.toolName, data, capturedAt: observation.result.provenance.freshness.capturedAt, ...(warning ? { warning: warning.slice(0, 300) } : {}) }];
    } catch {
      return [];
    }
  });
  const recent = [...persistedRecentOperatorOperations(semanticChanges), ...observations
    .filter((observation) => observation.status === "succeeded" || observation.status === "partial")
    .filter((observation) => observation.toolName !== "products.apply_existing_operations")
    .map((observation) => observation.toolName)]
    .slice(-MAX_RECENT_OPERATOR_OPERATIONS);
  return {
    ...semanticChanges,
    [trustedObservationStorageKey]: [...retained, ...additions].slice(-MAX_TRUSTED_OPERATOR_OBSERVATIONS),
    [recentOperationStorageKey]: recent,
    ...(recentCompletedTurn ? { [completedTurnStorageKey]: recentCompletedTurn } : clearCompletedTurn ? { [completedTurnStorageKey]: null } : {}),
  };
}

export class AssistantService {
  constructor(
    private readonly repo: AssistantRepository,
    private readonly capabilities: AssistantCapabilityResolver,
    private readonly planner: AssistantPlanner = new ConfiguredAssistantPlanner(new OpenAiCompatibleBugReviewProvider()),
    private readonly createOrchestrator: (audit: (event: AssistantToolExecutionAudit) => void) => AssistantOrchestrationService =
      (audit) => new AssistantOrchestrationService(createStage2AssistantToolAdapters(), audit),
    /** Installed by the Stage 8.2 composition root once the durable resolution
     * repository is available. Optional during migration rollout so normal
     * assistant turns do not depend on an unfinished table. */
    private readonly reportResolutionService?: AnalyticalCustomerResolutionService,
    /** This planner owns free-text interpretation. Structured UI routes do not
     * enter createTurn and therefore remain server-bound direct actions. */
    private readonly intentPlanner: AssistantIntentPlannerProvider = new ConfiguredAssistantIntentPlannerProvider(new OpenAiCompatibleBugReviewProvider()),
    /** Injectable only for composition and isolated routing tests; production
     * always uses the canonical compiler-backed singleton. */
    private readonly productIntentDispatcher: Pick<typeof productManagementSkillService, "respondPlannedCanonicalProductIntent" | "applyCanonicalProductOperations" | "beginCanonicalProductDraft"> & Partial<Pick<typeof productManagementSkillService, "getActiveSemanticProductDraftContext" | "previewActiveSemanticProductDraftPricing">> = productManagementSkillService,
    /** Ordinary free text always enters this provider/runtime path. Tests can
     * supply deterministic decisions without initializing a real provider. */
    private readonly operatorDecisionProvider: (organizationId: string) => AssistantOperatorDecisionProvider =
      (organizationId) => new ConfiguredAssistantOperatorDecisionProvider(organizationId, new OpenAiCompatibleBugReviewProvider()),
    private readonly operatorTasks: AssistantOperatorTaskStore = new DrizzleAssistantOperatorTaskStore(),
    /** Composite semantic tools are separately injectable so the free-text
     * integration path can be tested without a database. */
    private readonly operatorCompositeTool: () => AssistantOperatorSemanticTool = () => createQuoteInternalNoteCompositeSemanticTool(),
    /** Injectable only for end-to-end operator-path tests. Production always
     * uses the static read registry plus reviewed semantic tools. */
    private readonly createOperatorToolExecutor: (audit: (event: AssistantToolExecutionAudit) => void, semanticTools: readonly AssistantOperatorSemanticTool[]) => AssistantOperatorToolExecutor =
      (audit, semanticTools) => createAssistantOperatorToolExecutor(audit, semanticTools),
    /** Injectable for isolated runtime tests; production resolves the same
     * organization-scoped configuration at the Operator boundary. */
    private readonly operatorProviderResolver: Pick<typeof aiProviderResolver, "resolveProvider"> = aiProviderResolver,
  ) {}

  async getCapabilities(scope: AssistantScope, actor?: AssistantActor) {
    const resolved = await this.capabilities.getCapabilities(scope.organizationId);
    const providerConfigured = Boolean(resolved.enabled && (resolved.providerConfigured ?? resolved.toolsEnabled));
    const readToolsEnabled = Boolean(resolved.enabled && resolved.toolsEnabled);
    const writeFrameworkEnabled = readToolsEnabled;
    const projection = writeFrameworkEnabled ? await getAssistantCapabilityProjection() : null;
    const productionCommandsEnabled = projection ? [...projection.productionCommands] : [];
    const productionCommandsPermittedForUser = productionCommandsEnabled.filter((command) =>
      hasPermission(actor, projection!.commandPermissions[command]),
    );
    const writeActionsEnabled = productionCommandsPermittedForUser.length > 0;
    return {
      enabled: resolved.enabled,
      conversationsEnabled: resolved.enabled,
      toolsEnabled: readToolsEnabled,
      providerConfigured,
      readToolsEnabled,
      registeredReadTools: projection ? [...projection.readTools] : [],
      writeFrameworkEnabled,
      writeActionsEnabled,
      productionCommandsEnabled,
      productionCommandsPermittedForUser,
      externalResearchEnabled: Boolean(resolved.enabled && resolved.externalResearchEnabled),
      mcpEnabled: false,
      productActivationEnabled: Boolean(writeFrameworkEnabled && hasPermission(actor, "assistant.products.update_existing_product")),
      activeProductEditingEnabled: hasPermission(actor, "assistant.products.update_existing_product"),
      diagnosticsEnabled: hasPermission(actor, "assistant.diagnostics.view"),
      composerHelperText: !readToolsEnabled
        ? "System Guide help is available. " + (resolved.unavailableReason ?? "Business record questions are unavailable until AI configuration is complete.")
        : writeActionsEnabled
          ? `Business lookups and confirmed actions are enabled. Changes require a preview and the dedicated GO button. External research is ${resolved.externalResearchEnabled ? "enabled" : "disabled"}.`
          : resolved.externalResearchEnabled
            ? "Business lookups and external research are enabled. Write actions require additional permission."
            : "Business lookups are enabled. Write actions and external research are disabled.",
      assistantVersion: "stage-9-system-guide",
      unavailableReason: resolved.unavailableReason ?? (resolved.enabled ? null : "The assistant is disabled for this organization."),
      actorScope: scope,
    };
  }

  /** Server-bound continuation for the typed PBV2 option card. The browser
   * supplies canonical identifiers only; this service reloads the scoped
   * intake session and persists the resulting assistant turn. */
  async submitOrderOptionSelections(
    scope: AssistantScope,
    conversationId: string,
    actor: AssistantActor,
    input: { orderIntakeSessionId: string; expectedIntakeVersion: string; lineIndex?: number; productId: string; pbv2TreeVersionId: string; selections: Array<{ nodeId: string; valueId: string }>; useRemainingDefaults: boolean; context: AssistantContextEnvelope },
  ) {
    const conversation = await this.repo.getConversation({ ...scope, conversationId });
    if (!conversation) throw this.notFound();
    const rendered = await orderIntakeService.submitOptionSelections({
      organizationId: scope.organizationId,
      userId: actor.userId,
      conversationId: conversation.id,
      orderIntakeSessionId: input.orderIntakeSessionId,
      expectedIntakeVersion: input.expectedIntakeVersion,
      lineIndex: input.lineIndex,
      productId: input.productId,
      pbv2TreeVersionId: input.pbv2TreeVersionId,
      selections: input.selections,
      useRemainingDefaults: input.useRemainingDefaults,
    });
    const correlationId = crypto.randomUUID();
    const result = await this.persistFoundationTurn({
      ...scope,
      conversationId: conversation.id,
      actor,
      message: "Selected order options.",
      context: input.context,
      response: rendered.response,
      correlationId,
      status: "responded",
      structuredCards: rendered.cards as AssistantStructuredCard[],
      provider: "local_order_intake",
      model: "conversational-order-intake-v1",
      mode: "assistant_order_option_continuation",
      promptVersion: "assistant-order-option-continuation-v1",
    });
    if (!result) throw this.notFound();
    return result;
  }

  async listConversations(scope: AssistantScope, status?: "active" | "archived") {
    return this.repo.listConversations(scope, status);
  }

  async createConversation(scope: AssistantScope, data: AssistantCreateConversationRequest) {
    return this.repo.createConversation({ ...scope, title: data.title ?? null });
  }

  async getConversation(scope: AssistantScope, conversationId: string) {
    const conversation = await this.repo.getConversation({ ...scope, conversationId });
    if (!conversation) throw this.notFound();
    return conversation;
  }

  async updateConversation(scope: AssistantScope, conversationId: string, patch: AssistantUpdateConversationRequest) {
    const conversation = await this.repo.updateConversation({ ...scope, conversationId, patch });
    if (!conversation) throw this.notFound();
    return conversation;
  }

  async archiveConversations(scope: AssistantScope, data: AssistantBulkArchiveConversationsRequest) {
    const conversationIds = Array.from(new Set(data.conversationIds));
    const archived = await this.repo.archiveConversations({ ...scope, conversationIds });
    const archivedIds = archived.map((conversation) => conversation.id);
    return {
      archivedIds,
      unavailableIds: conversationIds.filter((conversationId) => !archivedIds.includes(conversationId)),
    };
  }

  /** Server-only selection continuation. The route supplies only opaque
   * candidateId/version; all company IDs, stored context, and immutable report
   * properties are recovered from the durable resolution state. */
  async selectReportResolution(
    scope: AssistantScope,
    resolutionId: string,
    actor: AssistantActor,
    data: AssistantReportResolutionSelectionRequest,
  ) {
    const selection = assistantReportResolutionSelectionRequestSchema.parse(data);
    if (!this.reportResolutionService || !this.repo.createReportResolutionContinuation) {
      throw new AssistantServiceError("REPORT_RESOLUTION_UNAVAILABLE", "Report selection is temporarily unavailable.", 503);
    }
    const capability = await this.getCapabilities(scope, actor);
    if (!capability.toolsEnabled) {
      throw new AssistantServiceError("ASSISTANT_DISABLED", capability.unavailableReason ?? "The assistant is unavailable.", 503);
    }
    const persisted = await this.reportResolutionService.findSelection({ ...scope, resolutionId });
    if (!persisted) {
      // Do not distinguish another user's/tenant's resolution from an
      // unknown id. The persisted scope provides the conversation internally.
      throw new AssistantServiceError("REPORT_RESOLUTION_NOT_FOUND", "That report selection is no longer available.", 404);
    }
    const continuation = await this.reportResolutionService.continuePersistedPlan({
      ...scope, conversationId: persisted.conversationId,
      resolutionId,
      candidateId: selection.candidateId,
      expectedVersion: selection.expectedVersion,
      execute: async (plan, resolution) => this.executePersistedAnalyticalPlan(scope, resolutionId, actor, plan, resolution),
    });
    if (continuation.kind === "rejected") {
      const status = continuation.code === "not_found" ? 404 : continuation.code === "invalid_candidate" ? 400 : 409;
      throw new AssistantServiceError(`REPORT_RESOLUTION_${continuation.code.toUpperCase()}`, "That report selection is no longer available.", status);
    }
    if (continuation.kind === "failed") {
      throw new AssistantServiceError("REPORT_RESOLUTION_CONTINUATION_FAILED", continuation.message, 409);
    }
    return { result: continuation.result as AssistantTurnResult, replayed: continuation.replayed };
  }

  async cancelReportResolution(
    scope: AssistantScope,
    resolutionId: string,
    _actor: AssistantActor,
    data: AssistantReportResolutionCancelRequest,
  ) {
    const request = assistantReportResolutionCancelRequestSchema.parse(data);
    if (!this.reportResolutionService) throw new AssistantServiceError("REPORT_RESOLUTION_UNAVAILABLE", "Report selection is temporarily unavailable.", 503);
    const cancelled = await this.reportResolutionService.cancelPersistedResolution({ ...scope, resolutionId, expectedVersion: request.expectedVersion });
    if (!cancelled) throw new AssistantServiceError("REPORT_RESOLUTION_NOT_FOUND", "That report selection is no longer available.", 404);
    return { resolutionId, cancelled: true };
  }

  private async executePersistedAnalyticalPlan(
    scope: AssistantScope,
    resolutionId: string,
    actor: AssistantActor,
    plan: unknown,
    resolution: PersistedAnalyticalResolution,
  ): Promise<AssistantTurnResult> {
    const correlationId = crypto.randomUUID();
    const audits: AssistantToolExecutionAudit[] = [];
    const orchestration = this.createOrchestrator((event) => { audits.push(event); });
    const executed = await orchestration.executePlan(plan, {
      scope,
      actor: { userId: actor.userId, email: actor.email, organizationRole: actor.organizationRole },
      permissions: actor.permissions ?? [],
      context: resolution.context,
      correlationId,
    });
    const rendered = renderToolResults(executed.executions);
    const result = await this.repo.createReportResolutionContinuation!({
      ...scope,
      resolutionId,
      actor,
      plan: executed.plan,
      context: resolution.context,
      response: rendered.response,
      structuredCards: rendered.cards,
      correlationId,
      provider: "persisted_analytical_plan",
      model: "stage-8.2-continuation-v1",
      toolExecutions: audits.map((audit) => ({
        toolName: audit.toolName,
        toolVersion: audit.toolVersion,
        status: audit.status === "succeeded" || audit.status === "not_found" || audit.status === "partial" ? "succeeded" : audit.status === "rejected" ? "disabled" : "failed",
        errorCode: audit.failureCode,
        auditStatus: audit.status,
        durationMs: audit.durationMs,
        failureCategory: audit.failureCategory,
        failingStep: audit.failingStep,
        coreResultSucceeded: audit.coreResultSucceeded,
        operationalMetadata: audit.operationalMetadata,
      })),
    });
    if (!result) throw this.notFound();
    return result;
  }

  async createTurn(
    scope: AssistantScope,
    conversationId: string,
    actor: AssistantActor,
    data: AssistantTurnRequest,
    options?: { signal?: AbortSignal; correlationId?: string },
  ) {
    options?.signal?.throwIfAborted();
    // Routes validate this too; retain a service boundary so future callers
    // cannot persist arbitrary context, form data, or identity fields.
    const request = assistantTurnRequestSchema.parse(data);
    const capability = await this.getCapabilities(scope, actor);
    if (!capability.conversationsEnabled) {
      throw new AssistantServiceError(
        "ASSISTANT_DISABLED",
        capability.unavailableReason ?? "The assistant is unavailable.",
        503,
      );
    }
    if (request.attachmentIds.length) await getAssistantImageRows({ ...scope, conversationId }, request.attachmentIds);
    if (request.clientRequestId && this.repo.getTurnByClientRequestId) {
      const existing = await this.repo.getTurnByClientRequestId({ ...scope, conversationId, clientRequestId: request.clientRequestId });
      if (existing) {
        if (existing.userMessage.content !== request.message ||
          JSON.stringify((existing.userMessage.attachments ?? []).map(item => item.id).sort()) !== JSON.stringify([...request.attachmentIds].sort())) {
          throw new AssistantServiceError("ASSISTANT_REQUEST_ID_CONFLICT", "This request ID belongs to a different message. Refresh the conversation.", 409);
        }
        return existing;
      }
    }

    const correlationId = options?.correlationId ?? crypto.randomUUID();
    if (request.attachmentIds.length) {
      const {selectPurchasingSource} = await import('./vendorPurchasingStore');
      await selectPurchasingSource({...scope, conversationId}, request.attachmentIds);
    }
    return this.createOperatorTurn({ scope, conversationId, actor, request, correlationId, signal: options?.signal });
  }

  /** Primary ordinary free-text path. Exact structured routes never call
   * createTurn and remain deterministic server actions. The former planner /
   * specialist path remains below solely as an isolated compatibility path. */
  private async createOperatorTurn(input: {
    scope: AssistantScope; conversationId: string; actor: AssistantActor; request: AssistantTurnRequest; correlationId: string; signal?: AbortSignal;
  }): Promise<AssistantTurnResult> {
    const { scope, conversationId, actor, request, correlationId } = input;
    input.signal?.throwIfAborted();
    const capability = await this.getCapabilities(scope, actor);
    if (!capability.toolsEnabled) {
      return this.persistOperatorResponse(input, { response: capability.unavailableReason ?? ASSISTANT_UNAVAILABLE_REPLY, status: "failed", cards: [{ kind: "provider_unavailable", title: "AI Operator unavailable", summary: capability.unavailableReason ?? ASSISTANT_UNAVAILABLE_REPLY, sourceLinks: [], toolStatus: "failed" }], errorCode: "operator_unavailable", audits: [] });
    }
    const conversation = await this.repo.getConversation({ ...scope, conversationId });
    if (!conversation) throw this.notFound();
    // Later free text and task summaries can echo an earlier protected read.
    // Removing only its card or structured identity group is not sufficient.
    if (!mayReadOrderEvidence(actor.permissions ?? []) && containsOrderReadEvidence(conversation)) {
      throw new AssistantServiceError("ASSISTANT_ORDER_HISTORY_FORBIDDEN", "Your current permissions do not allow continuing this order conversation.", 403);
    }
    if (!hasPermission(actor, "assistant.internal_staff") && conversation.messages.some(message => message.role === "assistant" && message.structuredCards?.some(card =>
      (card as { details?: { sourceTool?: unknown } } | null)?.details?.sourceTool === "attachments.inspect"))) {
      throw new AssistantServiceError("ASSISTANT_DOCUMENT_HISTORY_FORBIDDEN", "Your current permissions do not allow continuing this attachment conversation.", 403);
    }
    const scopeForImages = { ...scope, conversationId };
    const reviewCard = conversation.messages.some(message => message.role === 'assistant' && message.structuredCards?.some(card => (card as {details?: {reviewKind?: string}} | null)?.details?.reviewKind === 'vendor_purchasing'));
    const mayReview = hasPermission(actor, 'assistant.internal_staff') && hasPermission(actor, 'assistant.purchasing.attach_vendor_document');
    if (reviewCard && !mayReview) throw new AssistantServiceError('ASSISTANT_DOCUMENT_HISTORY_FORBIDDEN', 'Your current permissions do not allow continuing this purchasing conversation.', 403);
    const unavailable = () => new AssistantServiceError('ASSISTANT_DOCUMENT_SOURCE_UNAVAILABLE', 'The reviewed original can no longer be verified. Attach the current source before continuing.', 409);
    // getConversation itself returns at most 500 messages. Beyond that bound
    // absence of an old review card is not proof the conversation is unprotected.
    const recoverSource = async (owner: typeof scopeForImages) => (await import('./vendorPurchasingStore')).recoverPurchasingSource(owner);
    const recovered = (!request.attachmentIds.length && mayReview || !mayReview && conversation.messages.length >= 500) ? await recoverSource(scopeForImages).catch(() => { throw unavailable(); }) : null;
    if (recovered && !mayReview) throw new AssistantServiceError('ASSISTANT_DOCUMENT_HISTORY_FORBIDDEN', 'Your current permissions do not allow continuing this purchasing conversation.', 403);
    const attachmentContext = activeDocumentContext(operatorConversationHistory(conversation.messages), request.attachmentIds, recovered?.original.attachmentId);
    const reviewSource = recovered && attachmentContext.activeAttachmentIds.length === 1 && attachmentContext.activeAttachmentIds[0] === recovered.original.attachmentId ? recovered : null;
    if (reviewSource?.requiresDraftPermission && !hasPermission(actor, 'assistant.purchasing.create_draft_from_vendor_document')) throw new AssistantServiceError('ASSISTANT_DOCUMENT_HISTORY_FORBIDDEN', 'Your current permissions do not allow continuing this PO review.', 403);
    if (reviewSource && !reviewSource.hasSourceChecks) throw unavailable();
    const reviewDeps = reviewSource ? {
      readIdentity: async (lookup: typeof scopeForImages, id: string) => {
        const fresh = await recoverSource(lookup);
        if (!fresh || fresh.version !== reviewSource.version || fresh.original.attachmentId !== id || id !== reviewSource.original.attachmentId) throw unavailable();
        return { original: fresh.original };
      },
    } : undefined;
    const conversationMessages = attachmentContext.history;
    const attachmentVision = attachmentContext.activeAttachmentIds.length > 0 && await this.operatorProviderResolver.resolveProvider({ orgId: scope.organizationId, feature: "assistant" })
      .then(config => config.enabled && resolveAiProviderCapabilities(config).vision).catch(() => false);
    const currentAttachments = request.attachmentIds.length
      ? await loadAssistantProviderAttachmentContext(scopeForImages, request.attachmentIds, attachmentVision)
      : { images: [], documents: [] };
    const currentImages = currentAttachments.images;
    if (currentImages.length > 4) throw new AssistantServiceError("ASSISTANT_VISUAL_PAGE_LIMIT", "Attach at most four images or scanned PDF pages in one message.", 413);
    let remainingHistoryImages = 4 - currentImages.length;
    const activePriorMessage = [...conversationMessages].reverse().find(item => item.role === "user" && item.attachmentIds?.length);
    if (activePriorMessage && attachmentContext.priorAttachmentIds.length && !reviewSource) {
      const previous = await loadAssistantProviderAttachmentContext(scopeForImages, attachmentContext.priorAttachmentIds, attachmentVision);
      if (previous.documents.length) activePriorMessage.content += `\n\n${previous.documents.join("\n\n")}`;
      activePriorMessage.images = previous.images.slice(0, remainingHistoryImages);
      if (previous.images.length > remainingHistoryImages) activePriorMessage.content += "\nSome older visual pages were omitted from this model request. Reinspect the attachment before claiming visual coverage.";
      remainingHistoryImages -= activePriorMessage.images.length;
    }
    const staffRoleDiscussion = isStaffRoleDiscussion(request.message, conversationMessages);
    let task = await this.operatorTasks.getActive({ organizationId: scope.organizationId, userId: actor.userId, conversationId: conversation.id });
    if (!mayReplayRegisteredReads(conversation, task, actor.permissions ?? [], displayToolTitle)) {
      throw new AssistantServiceError("ASSISTANT_READ_HISTORY_FORBIDDEN", "This conversation contains evidence that cannot be verified with your current permissions. Start a new conversation.", 403);
    }
    if (!task) {
      try { task = await this.operatorTasks.create({ organizationId: scope.organizationId, userId: actor.userId, conversationId: conversation.id, goal: request.message }); }
      catch (error) {
        if (!(error instanceof AssistantOperatorTaskPersistenceError)) throw error;
        console.warn("[ASSISTANT_INPUT_REJECTED]", { correlationId, conversationId: conversation.id, stage: "operator_task_persistence", category: error.category, messageCharacters: request.message.length, providerCalled: false });
        throw new AssistantServiceError("ASSISTANT_TASK_PERSISTENCE_FAILED", error.message, 503);
      }
    }
    const activeDocumentSource = [...attachmentContext.activeAttachmentIds].sort().join(",");
    const storedDocumentSource = typeof task.semanticChanges.activeDocumentSource === "string" ? task.semanticChanges.activeDocumentSource : null;
    if (storedDocumentSource && !request.attachmentIds.length && storedDocumentSource !== activeDocumentSource) {
      throw new AssistantServiceError("ASSISTANT_DOCUMENT_SOURCE_UNAVAILABLE", "The previous attachment can no longer be verified. Attach the current source before continuing.", 409);
    }
    const sourceReplaced = attachmentContext.replacesPrior
      || Boolean(activeDocumentSource && storedDocumentSource && storedDocumentSource !== activeDocumentSource)
      || (attachmentContext.priorSourceChanged && storedDocumentSource !== activeDocumentSource);
    if (sourceReplaced) {
      // The bounded message history may no longer contain the older upload,
      // but its conclusions can still be present in recent text turns.
      if (request.attachmentIds.length) conversationMessages.length = 0;
      task = { ...task, domain: null, goal: request.message, workingSummary: null, entityReferences: [], missingInformation: [], semanticChanges: {}, canonicalProductIntentProposalId: null, lastObservationSummary: null };
    }
    // A request for the PO is not an answer to an outstanding financial or
    // material question. Render the current revision; never infer an answer or GO.
    if (!sourceReplaced && reviewSource?.awaitingInput && /^(?:please\s+)?(?:create|prepare|resume|continue)\s+(?:the\s+)?(?:draft\s+)?(?:po|purchase order)[.!]?$/i.test(request.message.trim())) {
      if (!hasPermission(actor, 'assistant.purchasing.create_draft_from_vendor_document')) throw new AssistantServiceError('ASSISTANT_DOCUMENT_HISTORY_FORBIDDEN', 'Your current permissions do not allow preparing this PO.', 403);
      const result = await runPurchasingReview({attachmentIds: attachmentContext.activeAttachmentIds}, reviewDeps!, {mode: 'inspect'}, { scope, conversationId, permissions: actor.permissions ?? [], goal: request.message });
      if (result.status !== 'succeeded') throw unavailable();
      const data = result.result?.data as {blockers: string[]; response: string};
      const cards = result.presentation?.cards ?? [];
      const response = result.pendingQuestion?.question ?? data.blockers[0] ?? data.response;
      return this.persistOperatorResponse(input, {response, cards, status: 'responded', errorCode: null, audits: []}, {
        taskId: task.id, expectedQuestion: null, patch: {status: 'active', workingSummary: response, missingInformation: result.pendingQuestion ? [result.pendingQuestion.subject] : [], semanticChanges: {...task.semanticChanges, activeDocumentSource}},
      });
    }
    if (!reviewSource && !sourceReplaced && task.domain === "purchase_orders" && hasPermission(actor, "assistant.orders.create") && hasPermission(actor, "assistant.internal_staff")) {
      const continued = await orderIntakeService.continuePurchaseOrder({ organizationId: scope.organizationId, userId: actor.userId, conversationId: conversation.id, message: request.message });
      if (continued.handled) {
        await this.operatorTasks.update({ organizationId: scope.organizationId, userId: actor.userId, taskId: task.id, patch: { domain: "purchase_orders", status: "active", workingSummary: continued.response } });
        return this.persistOperatorResponse(input, { response: continued.response, status: "responded", errorCode: null, cards: continued.cards as AssistantStructuredCard[], audits: [] });
      }
    }
    const explicitCreationEntity = resolveExplicitCreationEntity(request.message);
    const resumesProductDraft = Boolean(task.canonicalProductIntentProposalId)
      && /^(?:please\s+)?(?:continue|resume|update|edit)\s+(?:(?:the|this|my|our|current|existing)\s+){0,2}(?:product\s+draft|draft\s+product)\b/i.test(request.message.trim());
    const explicitProductIntent = explicitCreationEntity === "product" || resumesProductDraft;
    const activeResourceContext = persistedActiveResourceContext(task.semanticChanges);
    const pendingAction = staffRoleDiscussion || explicitCreationEntity || resumesProductDraft ? null : derivePendingOperatorActionContext({
      message: request.message,
      resources: activeResourceContext,
      prior: pendingActionForCurrentResources(persistedPendingActionContext(task.semanticChanges), activeResourceContext),
    });
    const verifiedMaterialReview = readMaterialPendingReview(task.semanticChanges, conversation.id, task.id);
    // A follow-up may only contain the requested Material details. Retain the
    // initial explicit entity unless the user explicitly switches to Product.
    const materialCreationRequest = staffRoleDiscussion || explicitProductIntent ? false
      : explicitCreationEntity === "material" || (!pendingAction && (
        task.domain === "materials"
        || (task.domain === null && !task.canonicalProductIntentProposalId
          && resolveExplicitCreationEntity(task.goal) === "material")));
    const pendingMaterialReview = materialCreationRequest ? verifiedMaterialReview : null;
    if (materialCreationRequest && !pendingMaterialReview && !pendingAction
      && (!task.domain || task.domain === "materials") && isAffirmativeMaterialReply(request.message)) {
      return this.persistOperatorResponse(input, { response: "There is no verified Material question to confirm. Please provide the Material details before review.", status: "responded", errorCode: null, cards: [], audits: [] }, {
        taskId: task.id, expectedQuestion: null, patch: { domain: "materials" },
      });
    }
    const audits: AssistantToolExecutionAudit[] = [];
    // Public queries pass the server egress boundary even for native-search providers.
    const fallbackWebTools = availablePublicWebResearchTools();
    const mayBeginProductDraft = !staffRoleDiscussion && !materialCreationRequest && hasPermission(actor, "assistant.products.create_inactive_draft");
    const mayApplyProductOperations = !staffRoleDiscussion && !materialCreationRequest && (mayBeginProductDraft
      || hasPermission(actor, "assistant.products.update_inactive_draft")
      || hasPermission(actor, "assistant.products.update_inactive_draft_batch"));
    const existingProductId = staffRoleDiscussion ? null : existingProductIdForMutation({ context: request.context, task });
    const mayEditExistingProduct = !staffRoleDiscussion && !materialCreationRequest && hasPermission(actor, "assistant.products.update_existing_product");
    const existingProduct = existingProductId && mayEditExistingProduct
      ? await existingProductEditService.trustedContext({ organizationId: scope.organizationId, productId: existingProductId }).catch(() => null)
      : null;
    const activeProductProposalIdForContext = staffRoleDiscussion ? null : task.canonicalProductIntentProposalId;
    const activeSemanticProductDraft = activeProductProposalIdForContext
      ? await (async () => {
        try {
          if (!this.productIntentDispatcher.getActiveSemanticProductDraftContext) return null;
          return await this.productIntentDispatcher.getActiveSemanticProductDraftContext({
            organizationId: scope.organizationId, userId: actor.userId, conversationId: conversation.id, proposalId: activeProductProposalIdForContext,
          });
        } catch { return null; }
      })()
      : null;
    console.info("[ASSISTANT_OPERATOR_PRODUCT_CONTINUITY]", {
      correlationId, conversationId: conversation.id, taskId: task.id,
      activeSemanticDraft: Boolean(activeSemanticProductDraft),
      outstandingDecisionCount: activeSemanticProductDraft?.outstandingDecisions.length ?? 0,
      trustedExistingProduct: Boolean(existingProduct),
      compatibilityFallback: "bypassed",
    });
    // Ordinary Operator product creation uses these direct business doors.
    // The legacy compiler router remains callable only by legacy callers; it
    // is intentionally absent from the Operator catalog.
    let activeProductProposalId = task.canonicalProductIntentProposalId;
    const beginProductIntentTools: AssistantOperatorSemanticTool[] = mayBeginProductDraft ? [{
      name: "products.begin_draft",
      description: "Establish one NEW authoritative unfinished product draft. Use only when the user intends to create a new product. Never use this to modify an existing persisted product; discover and prepare its supported Product change operation instead. For duplicate/clone/copy or a new Product based on an existing one, discover products.clone_to_inactive_draft instead. target new_product applies only to a fresh configuration. When the user already supplied product details, include every understood supported business change as initialOperations so the new draft is populated in this call. Preserve enumerated unsupported details with record_unsupported_detail instead of dropping supported work. Do not use if an unfinished new-product draft is already active.",
      inputSchema: beginProductDraftToolInputSchema,
      execute: async ({ arguments: args, context }) => {
        const resolvedExistingProductId = existingProductIdForMutation(context);
        if (resolvedExistingProductId && args.target !== "new_product") return { status: "rejected" as const, warning: "This request resolved to an existing product. Use the existing-product edit capability unless the user explicitly creates a distinct new product." };
        const initialOperations = Array.isArray(args.initialOperations) ? args.initialOperations : undefined;
        if (activeProductProposalId) {
          const draftContext = this.productIntentDispatcher.getActiveSemanticProductDraftContext
            ? await this.productIntentDispatcher.getActiveSemanticProductDraftContext({ organizationId: context.scope.organizationId, userId: context.actor.userId, conversationId: conversation.id, proposalId: activeProductProposalId }).catch(() => null)
            : null;
          return {
            status: "partial" as const,
            failureCode: "draft_already_active",
            warning: "An unfinished product draft is already active. Continue that draft with products.apply_operations; do not begin another draft.",
            result: { status: "partial", data: { proposalId: activeProductProposalId, taskDomain: "products", draftContext, continuation: { draftAlreadyActive: true, draftEstablished: false, mayApplyBusinessOperations: true } } } as any,
          };
        }
        if (!initialOperations?.length && newProductRequestRequiresInitialOperations(context.goal)) {
          return {
            status: "rejected" as const,
            failureCode: "initial_operations_required",
            warning: "This named new-product request already includes business details. Include every understood detail as ordered initialOperations when beginning its draft; do not create an empty draft.",
          };
        }
        const product = await this.productIntentDispatcher.beginCanonicalProductDraft({ organizationId: context.scope.organizationId, userId: context.actor.userId, conversationId: conversation.id, message: context.goal, ...(initialOperations?.length ? { initialOperations } : {}) });
        const proposalId = product.cards.flatMap((card) => [((card as any).details?.proposalId), ((card as any).plan?.proposalId)]).find((id): id is string => typeof id === "string") ?? null;
        if (proposalId) activeProductProposalId = proposalId;
        const draftContext = proposalId && this.productIntentDispatcher.getActiveSemanticProductDraftContext
          ? await this.productIntentDispatcher.getActiveSemanticProductDraftContext({ organizationId: context.scope.organizationId, userId: context.actor.userId, conversationId: conversation.id, proposalId }).catch(() => null)
          : null;
        const resumed = product.draftState === "resumed";
        const failedInitialOperations = product.cards.some((card) => card.kind === "product_validation_errors");
        return {
          status: resumed || failedInitialOperations ? "partial" as const : "succeeded" as const,
          ...(resumed ? { failureCode: "draft_already_active", warning: "An unfinished product draft is already active. Continue that draft with products.apply_operations; do not begin another draft." } : failedInitialOperations ? { failureCode: "initial_operations_partially_applied", warning: product.response } : {}),
          result: { status: resumed || failedInitialOperations ? "partial" : "succeeded", data: { response: product.response, proposalId, taskDomain: "products", draftContext, continuation: { draftAlreadyActive: resumed, draftEstablished: Boolean(proposalId) && !resumed, mayApplyBusinessOperations: Boolean(proposalId) } } } as any,
          presentation: { cards: product.cards as AssistantStructuredCard[] },
        };
      },
      }] : [];
    const applyProductIntentTools: AssistantOperatorSemanticTool[] = mayApplyProductOperations ? [{
      name: "products.apply_operations",
      description: "Apply one atomic batch of one or more business changes to the current unfinished product draft. Use the original request and current draft context to include every supported change; do not make the user repeat supplied facts. Preserve an enumerated unsupported detail with record_unsupported_detail while retaining independent supported changes. Shared Product/PBV2/pricing/material proposal schemas validate migrated configuration; contained compatibility handles safe removals. Begin a draft first when none is active. Draft edits do not require GO; final product creation remains review/GO-gated. Pass only displayed business labels and values; never pass IDs, patch paths, persistence data, or PBV2 structures.",
      inputSchema: semanticProductOperationsToolInputSchema,
      execute: async ({ arguments: args, context }) => {
        const operations = Array.isArray(args.operations) ? args.operations : null;
        if (!operations) return { status: "rejected" as const, warning: "The product change must contain one or more business operations." };
        if (!activeProductProposalId) return { status: "rejected" as const, warning: "Begin an unfinished product draft before applying product changes." };
        const product = await this.productIntentDispatcher.applyCanonicalProductOperations({
          organizationId: context.scope.organizationId,
          userId: context.actor.userId,
          conversationId: conversation.id,
          message: context.goal,
          operations,
        });
        const proposalId = product.cards.flatMap((card) => [((card as any).details?.proposalId), ((card as any).plan?.proposalId)]).find((id): id is string => typeof id === "string") ?? activeProductProposalId;
        activeProductProposalId = proposalId;
        const draftContext = this.productIntentDispatcher.getActiveSemanticProductDraftContext
          ? await this.productIntentDispatcher.getActiveSemanticProductDraftContext({ organizationId: context.scope.organizationId, userId: context.actor.userId, conversationId: conversation.id, proposalId }).catch(() => null)
          : null;
        const rejected = product.cards.some((card) => card.kind === "product_validation_errors");
        const recovery = product.recovery;
        const failedOperation = recovery?.validation.semanticBatch?.failingOperation;
        return {
          status: rejected ? "rejected" as const : "succeeded" as const,
          ...(rejected ? {
            failureCategory: recovery?.retryable ? "recoverable_validation" : "product_validation",
            failureCode: "product_operations_rejected",
            warning: product.response,
            ...(recovery ? {
              failingStep: recovery.stage,
              validationSchema: "SemanticProductOperations",
              validationIssuePaths: recovery.validation.issuePaths,
              validationIssueCodes: recovery.validation.issueCodes,
              ...(failedOperation ? { operationType: failedOperation.type } : {}),
            } : {}),
          } : {}),
          result: {
            status: rejected ? "failed" : "succeeded",
            data: {
              response: product.response,
              proposalId,
              taskDomain: "products",
              draftContext,
              ...(recovery ? { validation: recovery } : {}),
              continuation: { mayApplyBusinessOperations: true, ...(recovery?.retryable ? { revisePlan: true } : {}) },
            },
          } as any,
          presentation: { cards: product.cards as AssistantStructuredCard[] },
        };
      },
      }] : [];
    const previewProductIntentTools: AssistantOperatorSemanticTool[] = mayApplyProductOperations ? [{
      name: "products.preview_draft_pricing",
      description: "Calculate read-only PBV2 prices for one or more scenarios on the current unfinished product draft before GO. Make one call with scenarios; each scenario has squareFeet, optional quantity, and selected business option labels. Use labels only, never IDs or PBV2 data. Use this when the user asks how the active draft will price; do not ask them to restate pricing rules already shown in the draft context.",
      inputSchema: draftPricingPreviewToolInputSchema,
      execute: async ({ arguments: args, context }) => {
        if (!activeProductProposalId || !this.productIntentDispatcher.previewActiveSemanticProductDraftPricing) return { status: "rejected" as const, warning: "An active product draft is required for draft pricing." };
        const scenarios = parseDraftPricingScenarios(args.scenarios);
        if (!scenarios) {
          console.warn("[AI_OPERATOR_TRACE]", { stage: "argument_validation", correlationId: context.correlationId, toolName: "products.preview_draft_pricing", succeeded: false });
          return { status: "rejected" as const, warning: "Draft pricing requires one to twelve positive square-foot scenarios with business-label selections." };
        }
        console.info("[AI_OPERATOR_TRACE]", { stage: "argument_validation", correlationId: context.correlationId, toolName: "products.preview_draft_pricing", succeeded: true, scenarioCount: scenarios.length });
        try {
          const data = await this.productIntentDispatcher.previewActiveSemanticProductDraftPricing({ organizationId: context.scope.organizationId, userId: context.actor.userId, conversationId: conversation.id, proposalId: activeProductProposalId, scenarios, correlationId: context.correlationId });
          return { status: "succeeded" as const, result: { status: "succeeded", data, provenance: { sourceLinks: [], freshness: { capturedAt: new Date().toISOString() } } } as any };
        } catch (error) { return { status: "rejected" as const, warning: error instanceof Error ? error.message : "The active product draft could not be priced." }; }
      },
    }] : [];
    const existingProductEditTools: AssistantOperatorSemanticTool[] = mayEditExistingProduct ? [{
      name: "products.apply_existing_operations",
      description: "Prepare a protected edit to one trusted existing persisted Product. To add a choice with a requested selling rate to an existing single-select option whose choices all use per-square-foot set-base-rate pricing, use update_pbv2_option_configuration with one add_priced_choice mutation: input is the actual option label or selection key, label is the new choice, priceCents is the total selling rate in cents, and basis is per_square_foot. The canonical Product operation derives the PBV2 representation from the current tree; it rejects duplicate choices and incompatible pricing models. Do not use an additive surcharge for a requested selling rate. For unprinted substrate option rates, use configure_product_option_rates with context unprinted_substrate, owner selling prices in integer cents, and an explicit minimum (zero means none). Discover the Product's actual option selectionKey and choices, then include every choice and its own rateCents; never represent option choices as quantityTiers or silently omit a requested price. Quantity tiers vary only by quantity within one rate or choice. The current unprinted substrate adapter supports Coroplast Product configuration. Only the user's GO on the concrete preview executes a draft edit; publication is separate and the server revalidates at GO.",
      inputSchema: existingProductEditProviderInputSchema,
      execute: async ({ arguments: args, context }) => {
        if (isStaffRoleDiscussion(context.goal, conversationMessages)) return { status: "rejected" as const, warning: "A staff-role discussion cannot prepare a Product edit.", failureCategory: "intent_mismatch", failureCode: "unrelated_product_preview", failingStep: "existing_product_intent" };
        const parsed = existingProductEditOperationsSchema.safeParse({ operations: args.operations });
        if (!parsed.success) {
          const validation = existingProductEditValidationDetails(parsed.error);
          const operation = Array.isArray(args.operations) && args.operations[0] && typeof args.operations[0] === "object" && !Array.isArray(args.operations[0])
            ? (args.operations[0] as { op?: unknown }).op
            : null;
          return {
            status: "rejected" as const,
            warning: "Existing-product edits require one or more supported business operations.",
            failureCategory: "argument_validation",
            failureCode: "invalid_arguments",
            failingStep: "ExistingProductEditOperations",
            validationSchema: "ExistingProductEditOperations",
            validationIssuePaths: validation.paths,
            validationIssueCodes: validation.codes,
            ...(typeof operation === "string" && /^[a-z][a-z0-9_]{0,79}$/.test(operation) ? { operationType: operation } : {}),
          };
        }
        try {
          const resolvedExistingProductId = existingProductIdForMutation(context);
          const operationType = parsed.data.operations[0]?.op;
          if (!resolvedExistingProductId) return { status: "rejected" as const, warning: "Resolve exactly one existing product before preparing an edit.", failureCategory: "entity_resolution", failureCode: "existing_product_target_unresolved", failingStep: "existing_product_resolution", ...(operationType ? { operationType } : {}) };
          const resolvedExistingProduct = await existingProductEditService.trustedContext({ organizationId: context.scope.organizationId, productId: resolvedExistingProductId });
          if (!resolvedExistingProduct) return { status: "rejected" as const, warning: "The resolved existing product is no longer available for editing.", failureCategory: "entity_resolution", failureCode: "existing_product_not_found", failingStep: "existing_product_resolution", ...(operationType ? { operationType } : {}) };
          const proposal = await existingProductEditService.buildProposal({ organizationId: context.scope.organizationId, productId: resolvedExistingProductId, operations: parsed.data });
          const summary = proposal.changes.map((change) => `${change.field}: ${change.before} → ${change.after}`).join("; ");
          return { status: "succeeded" as const, result: { status: "succeeded", data: { response: `Prepared protected existing-product edit: ${summary}. GO is required before any change.`, taskDomain: "products", targetType: "existing_product" }, provenance: { sourceLinks: [{ label: proposal.productName, href: `/products/${encodeURIComponent(proposal.productId)}/edit`, entityType: "product", entityId: proposal.productId }], freshness: { capturedAt: new Date().toISOString() } } } as any, presentation: { cards: [{ kind: "action_proposal", title: `Review existing product edit: ${proposal.productName}`, summary: `${summary}. No change has been made; GO is required.`, sourceLinks: [{ label: `Open ${proposal.productName}`, href: `/products/${encodeURIComponent(proposal.productId)}/edit`, entityType: "product", entityId: proposal.productId }], plan: { action: "products.update_existing_product", productId: proposal.productId, operations: parsed.data.operations, proposalFingerprint: proposal.fingerprint } } as any] } };
        } catch (error) {
          const operationType = parsed.data.operations[0]?.op;
          return { status: "rejected" as const, warning: error instanceof ExistingProductEditError ? error.message : "The existing product could not be prepared for editing.", failureCategory: error instanceof ExistingProductEditError ? "business_validation" : "operation_preparation", failureCode: error instanceof ExistingProductEditError ? error.code : "existing_product_preparation_failed", failingStep: "existing_product_proposal", ...(operationType ? { operationType } : {}) };
        }
      },
    }] : [];
    const productCloneTools = !staffRoleDiscussion && hasPermission(actor, "assistant.products.clone_to_inactive_draft") ? [createProductCloneApplicationTool()] : [];
    const productIntentTools: AssistantOperatorSemanticTool[] = [...beginProductIntentTools, ...applyProductIntentTools, ...previewProductIntentTools, ...existingProductEditTools];
    const prepareFulfillmentPickupTools: AssistantOperatorSemanticTool[] = hasPermission(actor, "assistant.fulfillment.record_pickup") ? [{
      name: "fulfillment.prepare_pickup",
      description: "Turn the current complete pending fulfillment pickup intent into one protected canonical pickup preview. Use only when activeTask.pendingAction has one resolved order-keyed fulfillment workspace, order line, and positive quantity. The workspace key resolves to its canonical Order target; it is not a persisted fulfillment-record id. It never records a pickup: it returns the existing action-plan card for GO confirmation. Do not ask for known targets or quantities again.",
      inputSchema: { type: "object", additionalProperties: false, properties: {} },
      execute: async ({ context }) => {
        const pending = context.task?.pendingAction;
        if (!pending || pending.action !== "fulfillment_pickup") {
          return { status: "rejected" as const, failureCategory: "entity_resolution", failureCode: "pickup_intent_missing", warning: "Resolve one pickup order, line, fulfillment workspace, and quantity before preparing a pickup." };
        }
        try {
          const proposal = await fulfillmentOperationsService.prepareRecordPickup({
            organizationId: context.scope.organizationId,
            userId: context.actor.userId,
            conversationId: context.conversationId,
            pending: {
              orderId: pending.order?.id ?? null,
              orderLineItemId: pending.orderLine?.id ?? null,
              fulfillmentOrderId: pending.fulfillment?.id ?? null,
              quantity: pending.quantity,
              timing: pending.timing,
            },
          });
          return {
            status: "succeeded" as const,
            result: { status: "succeeded", data: { response: "I prepared the protected pickup preview. Review the exact quantities, then use GO to record it.", taskDomain: "fulfillment" }, provenance: { sourceLinks: proposal.sourceLinks, freshness: { capturedAt: new Date().toISOString() } } } as any,
            presentation: { cards: [
              { kind: "fulfillment_operation_proposal", title: "Fulfillment pickup preview", summary: proposal.summary, sourceLinks: proposal.sourceLinks, details: { commandName: proposal.commandName, summary: proposal.summary, riskLevel: "high", parameters: proposal.pickupPreview ? [
                { label: "Ordered", value: proposal.pickupPreview.orderedQuantity },
                { label: "Currently picked up", value: proposal.pickupPreview.currentPickedUpQuantity },
                { label: "New pickup", value: proposal.pickupPreview.requestedQuantity },
                { label: "After pickup", value: proposal.pickupPreview.projectedPickedUpQuantity },
                { label: "Remaining", value: proposal.pickupPreview.projectedRemainingQuantity },
                ...(pending.timing ? [{ label: "Date", value: pending.timing }] : []),
              ] : [] } } as any,
              { kind: "action_proposal", title: "Confirm fulfillment pickup", summary: proposal.summary, sourceLinks: proposal.sourceLinks, plan: { action: proposal.commandName, fulfillmentIntakeSessionId: proposal.fulfillmentIntakeSessionId, proposalFingerprint: proposal.proposalFingerprint } } as any,
            ] },
          };
        } catch (error) {
          const failureCode = error instanceof Error && "code" in error ? String((error as { code: unknown }).code) : "pickup_preview_failed";
          const warning = failureCode === "FULFILLMENT_TARGET_NOT_RESOLVABLE" || failureCode === "PICKUP_TARGET_MISMATCH"
            ? "The pickup action could not safely bind its canonical target. Nothing was changed; this does not indicate a fulfillment-data problem."
            : error instanceof Error ? error.message : "The pickup preview could not be prepared.";
          return { status: "rejected" as const, failureCategory: "business_validation", failureCode, warning };
        }
      },
    }] : [];
    const materialProposalTools: AssistantOperatorSemanticTool[] = hasPermission(actor, "assistant.materials.create") ? [{
      name: "materials.lookup",
      description: "Resolve an exact current-tenant Material and/or Material Family before preparing a Material action. Use this for an existing Family variant or assignment. It is read-only and returns only canonical identifiers, active state, dimensions, and concrete variant labels.",
      inputSchema: { type: "object", additionalProperties: false, properties: { materialName: { type: "string" }, familyName: { type: "string" } } },
      execute: async ({ arguments: args, context }) => ({ status: "succeeded" as const, result: { status: "succeeded", data: await assistantMaterialActionService.lookup(context.scope.organizationId, { materialName: typeof args.materialName === "string" ? args.materialName : undefined, familyName: typeof args.familyName === "string" ? args.familyName : undefined }) } as any }),
    }, {
      name: "materials.prepare_action",
      description: "Prepare one review-only Material action. Use only for an explicit Material, Material Family, variant, or Family-assignment request. Supply a complete canonical Material payload, never product fields, database IDs except existing Material/Family/dimension IDs returned by trusted Material reads, SQL, or routes. This prepares a protected GO plan and never writes a Material.",
      inputSchema: { type: "object", additionalProperties: false, required: ["action"], properties: {
        action: { enum: ["materials.create", "materials.create_family", "materials.create_variant", "materials.assign_family"] },
        material: {
          type: "object",
          description: "Canonical Material fields. Include name and all fields the normal Material form requires. For liquid purchase language such as '$130 per liter', use materialForm 'liquid', purchaseUnit 'liter', and costPerPurchaseUnit 130; this is normalized to the existing milliliter model before review.",
          properties: { name: { type: "string" }, sku: { type: "string" }, materialForm: { enum: ["sheet", "roll", "liquid", "each", "bulk_weight"] }, inventoryUnit: { type: "string" }, consumptionUnit: { type: "string" }, vendorCostPerUnit: { type: "number" }, purchaseUnit: { type: "string" }, costPerPurchaseUnit: { type: "number" }, preferredVendorName: { type: "string" } },
        },
        family: { type: "object", properties: { name: { type: "string" }, description: { type: "string" }, dimensions: { type: "array", description: "Dynamic Family dimensions as { key, displayName }; do not hard-code a fixed set." } } }, familyId: { type: "string" }, materialId: { type: "string" }, values: { type: "array" }, variants: { type: "array", description: "For family creation, each item has canonical material fields plus values keyed by the submitted Family dimension key." },
      } },
      execute: async ({ arguments: args, context }) => {
        if (isStaffRoleDiscussion(context.goal, conversationMessages)) return { status: "rejected" as const, warning: "A staff-role discussion cannot prepare an unrelated Material change.", failureCategory: "intent_mismatch", failureCode: "unrelated_material_preview" };
        try {
          const prepared = await assistantMaterialActionService.prepare(context.scope.organizationId, args);
          const fingerprint = assistantMaterialActionService.fingerprint(prepared);
          const name = prepared.action === "materials.create" ? String((prepared.material as any).name) : prepared.action === "materials.create_family" ? prepared.family.name : prepared.action === "materials.create_variant" ? String((prepared.material as any).name) : "existing Material";
          const title = ({ "materials.create": `Create Material: ${name}`, "materials.create_family": `Create Material Family: ${name}`, "materials.create_variant": `Create Material variant: ${name}`, "materials.assign_family": "Assign Material to Family" } as const)[prepared.action];
          const summary = prepared.action === "materials.create_family"
            ? `Review creating ${prepared.family.name} with ${prepared.variants.length} concrete Material variant${prepared.variants.length === 1 ? "" : "s"}. The Family has no inventory.`
            : `Review ${title.toLocaleLowerCase()}. No Product Builder draft will be created.`;
          return { status: "succeeded" as const, result: { status: "succeeded", data: { response: `${summary} GO is required before any Material mutation.`, taskDomain: "materials" } } as any, presentation: { cards: [{ kind: "action_proposal", title, summary, sourceLinks: [{ label: "Open Material Inventory", href: "/settings/inventory", entityType: "material" }], plan: { action: prepared.action, arguments: prepared, proposalFingerprint: fingerprint } } as any] } };
        } catch (error) {
          const message = error instanceof Error ? error.message : "The Material action could not be prepared.";
          return { status: "rejected" as const, failureCategory: "business_validation", failureCode: error instanceof AssistantMaterialActionError ? error.code : "material_action_invalid", warning: `${message} No Product Builder draft was created.` };
        }
      },
    }] : [];
    const purchaseOrderTools = hasPermission(actor, "assistant.orders.create") && hasPermission(actor, "assistant.internal_staff")
      ? [createPurchaseOrderAttachmentTool(request.message)] : [];
    const orderPreparationTools = !staffRoleDiscussion && hasPermission(actor, "assistant.orders.create") && hasPermission(actor, "assistant.internal_staff")
      ? createOrderPreparationTools() : [];
    const mayCreateQuote = hasPermission(actor, "assistant.quotes.create_draft");
    const mayEditQuote = hasPermission(actor, "assistant.quotes.update_draft");
    const quoteApplicationTools = !staffRoleDiscussion && hasPermission(actor, "assistant.internal_staff") && (mayCreateQuote || mayEditQuote)
      ? createQuoteApplicationTools().filter((tool) => mayCreateQuote || tool.name === "quotes.inspect_configuration") : [];
    const quoteEditorTools = !staffRoleDiscussion && mayEditQuote && hasPermission(actor, "assistant.internal_staff")
      ? createQuoteEditorApplicationTools() : [];
    const physicalReadinessTools = !staffRoleDiscussion && request.context.entityType === "order" && hasPermission(actor, "assistant.fulfillment.add_note") && hasPermission(actor, "assistant.internal_staff") ? [createPhysicalReadinessTool()] : [];
    const productionCompletionTools = !staffRoleDiscussion && hasPermission(actor, "assistant.production.update_job_status") && hasPermission(actor, "assistant.internal_staff") ? [createProductionCompletionTool()] : [];
    const forEntity = (entityType: string, tools: AssistantOperatorSemanticTool[]) => tools.map(tool => ({ ...tool, entityType }));
    const purchasingTools: AssistantOperatorSemanticTool[] = [];
    if (!staffRoleDiscussion && mayReview) {
      const binding = createVendorPurchasingBinding({attachmentIds: attachmentContext.activeAttachmentIds}, reviewDeps);
      let sourceReviewed = !!reviewSource;
      purchasingTools.push({...binding, execute: async input => {
        if (!sourceReviewed && input.arguments.mode !== 'extract') return {status:'rejected', warning:'Select and review the current original first.'};
        const result = await binding.execute(input);
        if (input.arguments.mode === 'extract' && result.status === 'succeeded' && Number.isInteger((result.result?.data as {version?:number})?.version)) sourceReviewed = true;
        // A model may inspect for the version before applying a staff-supplied
        // correction. Repeating the same field prompt here would end that turn.
        if (input.arguments.mode === 'inspect' && result.pendingQuestion &&
          result.presentation?.cards.some(card => card.kind === 'missing_information' && card.details?.fieldDecision) &&
          (result.result?.data as {version?: number})?.version === reviewSource?.version) return {status: result.status, result: result.result};
        return result;
      }});
    }
    const applicationOperations = createApplicationOperationTools([
      ...purchasingTools,
      ...(!staffRoleDiscussion && hasPermission(actor, "assistant.production.intake_line_items") && hasPermission(actor, "assistant.internal_staff") ? [productionIntakeBinding()] : []),
      ...productionCompletionTools,
      ...physicalReadinessTools,
      ...forEntity("product", [...existingProductEditTools, ...productCloneTools]), ...forEntity("order", prepareFulfillmentPickupTools),
      ...forEntity("purchase_order", purchaseOrderTools), ...forEntity("order", orderPreparationTools.filter(tool => tool.name === "orders.prepare_create")),
      ...forEntity("quote", [...quoteApplicationTools.filter(tool => tool.name === "quotes.prepare_create"), ...quoteEditorTools.filter(tool => tool.name === "quotes.editor_save")]),
      ...forEntity("material", materialProposalTools.filter(tool => tool.name === "materials.prepare_action")),
    ]);
    const semanticTools: AssistantOperatorSemanticTool[] = [...createAssistantAttachmentAnalysisTools({ vision: attachmentVision }), ...purchaseOrderTools, ...orderPreparationTools, ...quoteApplicationTools, ...quoteEditorTools, ...applicationOperations, ...materialProposalTools, ...productIntentTools, ...prepareFulfillmentPickupTools, {
      name: "analysis.run",
      description: "Safely calculate over an already-authorized observation only. Arguments: purpose, dataset {source current_turn|trusted_task, toolName, optional array path}, and a declarative program. Available operations are filter, classify_range (AI-selected inclusive start/exclusive end labels), project, group, pivot, calculate (add/subtract/multiply/divide/average/percent_change), sort, limit, and summarize. Use classify_range + group + pivot + calculate for comparable-period analysis. It cannot run code, SQL, network, filesystem, or application-service access.",
      execute: async ({ arguments: args, context }) => {
        try {
          const data = runOperatorAnalysis(args, context);
          return { status: "succeeded", result: { status: "succeeded", data, provenance: { sourceLinks: [], freshness: { capturedAt: new Date().toISOString() } } } as any };
        } catch (error) {
          return { status: "rejected", warning: error instanceof Error ? error.message : "The requested analysis could not be run safely." };
        }
      },
    }, ...fallbackWebTools, this.operatorCompositeTool()];
    const latestAssistantQuestion = pendingMaterialReview
      ? await this.repo.getLatestAssistantMessage({ ...scope, conversationId: conversation.id }) : null;
    const currentMaterialQuestion = Boolean(pendingMaterialReview && latestAssistantQuestion?.content === pendingMaterialReview.question
      && latestAssistantQuestion.correlationId === pendingMaterialReview.correlationId);
    const materialReply = pendingMaterialReview && currentMaterialQuestion
      ? handleMaterialReply(pendingMaterialReview, request.message)
      : pendingMaterialReview ? { kind: "invalid" as const, response: "The prior Material question is no longer current. No Material proposal was prepared." } : null;
    if (materialReply && materialReply.kind !== "ready") {
      if (!pendingMaterialReview || !currentMaterialQuestion) {
        throw new AssistantServiceError("MATERIAL_TASK_TRANSITION_STALE", "The Material question changed. Reload the conversation before replying again.", 409);
      }
      if (materialReply.kind === "invalid" && pendingMaterialReview.version >= 128) {
        throw new AssistantServiceError("MATERIAL_REVIEW_LIMIT", "This Material review reached its safe size limit. Start a new review.", 409);
      }
      const canonicalQuestion = pendingMaterialReview.status === "awaiting_confirmation"
        ? materialConfirmationQuestion(pendingMaterialReview) : materialSkuQuestion(pendingMaterialReview);
      const explanation = materialReply.kind === "invalid"
        ? materialReply.response.replace(pendingMaterialReview.question, "").trim() : "";
      const explainedQuestion = explanation ? `${explanation} ${canonicalQuestion}` : canonicalQuestion;
      const materialResponse = materialReply.kind === "invalid"
        ? explainedQuestion.length <= 1_000 ? explainedQuestion : canonicalQuestion
        : materialReply.response;
      const nextReview = materialReply.kind === "awaiting" ? { ...materialReply.review, correlationId }
        : materialReply.kind === "invalid" && pendingMaterialReview.version < 128
          ? { ...pendingMaterialReview, version: pendingMaterialReview.version + 1, questionId: crypto.randomUUID(), correlationId, question: materialResponse }
          : pendingMaterialReview;
      const patch: MaterialTaskTransition["patch"] = {
        domain: "materials", status: materialReply.kind === "cancelled" ? "completed" : "active",
        semanticChanges: { ...task.semanticChanges, [MATERIAL_REVIEW_KEY]: materialReply.kind === "cancelled" ? null : nextReview },
        missingInformation: materialReply.kind === "cancelled" ? [] : materialReply.kind === "awaiting" ? materialReply.missingInformation : task.missingInformation,
      };
      return this.persistOperatorResponse(input, { response: materialResponse, status: "responded", errorCode: null, cards: [], audits }, {
        taskId: task.id, expectedQuestion: { questionId: pendingMaterialReview.questionId, version: pendingMaterialReview.version, content: pendingMaterialReview.question, correlationId: pendingMaterialReview.correlationId }, patch,
      });
    }
    const decisionProvider = materialReply?.kind === "ready"
      ? { decide: async ({ observations }: Parameters<AssistantOperatorDecisionProvider["decide"]>[0]) => observations.length
        ? observations.some((observation) => observation.toolName === "materials.prepare_action" && observation.status === "succeeded" && observation.presentation?.cards.some((card) => card.kind === "action_proposal"))
          ? { kind: "complete", response: "The Material Family review is ready. GO is required before any Material is created." }
          : { kind: "fail", response: "The Material review could not be prepared. No Material was created. Please start a new review before attempting it again." }
        : { kind: "call_tools", calls: [{ toolName: "materials.prepare_action", arguments: materialReply.action }] } }
      : this.operatorDecisionProvider(scope.organizationId);
    // The operator can still discover and inspect registered application
    // capabilities for a staff-role request; absent adapters cannot execute.
    const turnSemanticTools = semanticTools;
    const runtime = new AssistantOperatorRuntime(decisionProvider, this.createOperatorToolExecutor((audit) => { audits.push(audit); }, turnSemanticTools));
    const trustedContext = { scope, conversationId: conversation.id, actor: { userId: actor.userId, email: actor.email, organizationRole: actor.organizationRole }, permissions: actor.permissions ?? [], context: request.context, correlationId, goal: request.message, task: {
        id: task.id, domain: staffRoleDiscussion ? "staff_roles" : materialCreationRequest ? "materials" : task.domain,
        canonicalProductIntentProposalId: staffRoleDiscussion ? null : task.canonicalProductIntentProposalId,
        activeSemanticProductDraft: staffRoleDiscussion ? null : activeSemanticProductDraft,
        businessContext: operatorBusinessContext({ domain: staffRoleDiscussion ? "staff_roles" : materialCreationRequest ? "materials" : task.domain, workingSummary: staffRoleDiscussion ? null : task.workingSummary, missingInformation: staffRoleDiscussion ? [] : task.missingInformation, semanticChanges: staffRoleDiscussion ? {} : task.semanticChanges, activeSemanticProductDraft: staffRoleDiscussion ? null : activeSemanticProductDraft, canBeginProductDraft: mayBeginProductDraft, canApplyProductOperations: mayApplyProductOperations, existingProduct, canEditExistingProduct: mayEditExistingProduct, canCloneProduct: productCloneTools.length > 0 }),
        entityReferences: staffRoleDiscussion ? [] : task.entityReferences,
        activeResourceContext: staffRoleDiscussion ? null : activeResourceContext,
        displayedOrderGroup: staffRoleDiscussion || sourceReplaced ? undefined : displayedOrderGroup(conversation, scope, actor.permissions ?? []),
        pendingAction, trustedObservations: staffRoleDiscussion ? [] : persistedTrustedObservations(task.semanticChanges),
        missingInformation: staffRoleDiscussion ? [] : task.missingInformation,
      } };
    // Names are continuity hints, not grants. Describe only through this turn's
    // discovery adapter; never invoke preparation or replay a stored schema.
    const retained = task.semanticChanges.inspectedOperationNames;
    const recoveredOperationContracts = [];
    const describe = applicationOperations.find(tool => tool.name === "application.operations");
    if (!staffRoleDiscussion && describe && Array.isArray(retained)) {
      for (const operation of retained.slice(-2)) {
        if (typeof operation !== "string" || !/^[a-z][a-z0-9_.]{0,119}$/.test(operation)) continue;
        const result = await describe.execute({ arguments: { operation }, context: trustedContext });
        const data = result.result?.data as Record<string, unknown> | undefined;
        if (result.status === "succeeded" && data?.name === operation && data.inputSchema) {
          const contract = { name: operation, inputSchema: data.inputSchema, availability: data.availability, missingInput: data.missingInput, confirmation: data.confirmation };
          if (Buffer.byteLength(JSON.stringify([...recoveredOperationContracts, contract])) <= 16_000) recoveredOperationContracts.push(contract);
        }
      }
    }
    const previousUser = conversation.messages.at(-2), previousAnswer = conversation.messages.at(-1);
    const failedCorrelation = task.semanticChanges.recoveryCorrelationId;
    const recoveredStaffInstruction = /^(?:please\s+)?(?:continue|resume|retry|try again)[.!]?$/i.test(request.message.trim())
      && hasPermission(actor, "assistant.internal_staff") && attachmentContext.activeAttachmentIds.length === 1 && activeDocumentSource === storedDocumentSource && !sourceReplaced
      && Array.isArray(retained) && retained.length === 1 && recoveredOperationContracts.length === 1 && recoveredOperationContracts[0]!.availability === "ready"
      && previousUser?.role === "user" && previousAnswer?.role === "assistant" && previousAnswer.provider === "operator_runtime"
      && previousUser.conversationId === conversation.id && previousAnswer.conversationId === conversation.id
      && previousUser.turnId && previousUser.turnId === previousAnswer.turnId && typeof failedCorrelation === "string" && failedCorrelation.length > 0
      && previousUser.correlationId === failedCorrelation && previousAnswer.correlationId === failedCorrelation
      && previousUser.content.trim() && Buffer.byteLength(previousUser.content) <= 4_000
      ? { operation: recoveredOperationContracts[0]!.name, attachmentId: attachmentContext.activeAttachmentIds[0]!, message: previousUser.content } : undefined;
    const run = await runtime.run({
      signal: input.signal,
      goal: [request.message || "Please describe or analyze the attached file.", ...currentAttachments.documents].join("\n\n"),
      conversationMessages, currentImages, taskId: task.id,
      initialWorkingSummary: staffRoleDiscussion || existingProduct ? null : task.workingSummary,
      trustedContext: { ...trustedContext, ...(recoveredStaffInstruction && { recoveredStaffInstruction }), task: { ...trustedContext.task, businessContext: { ...trustedContext.task.businessContext, ...(!staffRoleDiscussion && reviewSource && {vendorPurchasingReview: {operation: 'purchasing.prepare_vendor_document', sourceAttachmentId: reviewSource.original.attachmentId, expectedVersion: reviewSource.version}}), ...(recoveredOperationContracts.length ? { recoveredOperationContracts } : {}) } } },
    });
    recordOperatorCompletion(run.status === "completed");
    input.signal?.throwIfAborted();
    const productObservation = [...run.observations].reverse().find((item) => (item.toolName === "products.begin_draft" || item.toolName === "products.apply_operations" || item.toolName === "products.apply_existing_operations" || item.toolName === "application.prepare_change" && (item.result?.data as { taskDomain?: unknown } | undefined)?.taskDomain === "products") && item.result?.data && typeof item.result.data === "object") as AssistantOperatorObservation | undefined;
    const productData = productObservation?.result?.data as { response?: unknown; proposalId?: unknown; taskDomain?: unknown } | undefined;
    const compositeCards = run.observations.flatMap((observation) => observation.presentation?.cards ?? []);
    const cards = Array.isArray(productObservation?.presentation?.cards)
      ? productObservation.presentation.cards
      : [...renderToolResults(run.observations.filter(item => !item.recoveredInputError && !(item.toolName === "application.prepare_change" && (item.result?.data as {reviewKind?: unknown} | undefined)?.reviewKind === "vendor_purchasing"))).cards, ...compositeCards,
        ...(run.observations.some(item => item.recoveredInputError) ? [{ kind: "notice" as const, tone: "info" as const, title: "Corrected preparation", body: "An earlier request had invalid inputs. The corrected preparation succeeded; the rejected attempt submitted nothing." }] : [])];
    const compositeResponse = [...run.observations].reverse().map((observation) => observation.result?.data).find((data): data is { response?: unknown } => Boolean(data && typeof data === "object" && typeof (data as any).response === "string"));
    const newMaterialReview = run.materialCandidate && !pendingMaterialReview
      ? startMaterialPendingReview({ candidate: run.materialCandidate, sourceMessage: request.message, question: run.response, conversationId: conversation.id, taskId: task.id, correlationId }) : null;
    const readinessReview = run.observations.flatMap(observation => observation.presentation?.cards ?? []).find(card => card.kind === "action_proposal" && ["fulfillment.adjust_physical_readiness", "production.complete_job", "production.intake_line_items", "purchasing.attach_vendor_document", "purchasing.create_draft_from_vendor_document"].includes(String(card.plan?.action)));
    const response = newMaterialReview ? materialConfirmationQuestion(newMaterialReview) : run.status === "awaiting_input" ? run.response : readinessReview?.kind === "action_proposal" ? readinessReview.summary : (typeof productData?.response === "string" ? productData.response : typeof compositeResponse?.response === "string" ? compositeResponse.response : run.response);
    const status = run.status === "failed" ? "failed" : "responded" as const;
    const proposalId = typeof productData?.proposalId === "string" ? productData.proposalId : null;
    // A completed read-only detour must not close an unfinished authoritative
    // product task. The task record merely remembers that active intent; it
    // never duplicates its canonical Product Intent state.
    const entityReferences = mergeOperatorEntityReferences(task.entityReferences, run.observations);
    const updatedResourceContext = mergeOperatorConversationResourceContext(activeResourceContext, run.observations, new Date().toISOString());
    const updatedPendingAction = pendingActionForCurrentResources(
      pendingActionWithClarification(pendingAction, run.status === "awaiting_input" ? run.clarification : null),
      updatedResourceContext,
    );
    const quoteInvestigation = run.observations.some((observation) => observation.toolName === "quotes.search" && observation.status === "succeeded");
    const poReview = run.observations.some((observation) => observation.status === "succeeded"
      && (observation.toolName === "orders.prepare_from_attachment" || observation.toolName === "application.prepare_change" && Boolean((observation.result?.data as { sourceAttachmentId?: unknown } | undefined)?.sourceAttachmentId))
      && observation.presentation?.cards.some((card) => card.kind === "missing_information" || card.kind === "order_option_selection" || card.kind === "action_proposal"));
    const productInvestigation = task.domain === "products" || run.observations.some((observation) => observation.toolName.startsWith("products.") || observation.result?.provenance?.sourceLinks.some((link) => link.entityType === "product"));
    const continuesQuoteInvestigation = task.domain === "quotes" || quoteInvestigation;
    const continuesTrustedEntityInvestigation = entityReferences.length > 0 && (task.entityReferences.length > 0 || run.observations.some((observation) => observation.status === "succeeded"));
    const hasPendingProtectedProductProposal = run.observations.some((observation) => observation.presentation?.cards.some((card) => card.kind === "action_proposal" && (card as { plan?: { action?: string } }).plan?.action && ["products.update_existing_product", "products.clone_to_inactive_draft"].includes((card as { plan?: { action?: string } }).plan?.action ?? "")));
    const preparedTaskDomain = [...run.observations].reverse().map((observation) => (observation.result?.data as { taskDomain?: unknown } | undefined)?.taskDomain)
      .find((domain): domain is string => domain === "products" || domain === "materials" || domain === "fulfillment" || domain === "purchase_orders" || domain === "orders") ?? null;
    const recentCompletedTurn = run.status === "completed" && !hasPendingProtectedProductProposal ? completedOperatorTurn({ goal: request.message, response, workingSummary: run.safeWorkingSummary }) : null;
    const inspectedOperationNames = run.status === "failed" && run.diagnostics.terminalFailure ? Array.from(new Set([
      ...recoveredOperationContracts.map(contract => contract.name),
      ...run.observations.flatMap(observation => {
        const data = observation.result?.data as Record<string, unknown> | undefined;
        if (observation.toolName !== "application.operations" || observation.status !== "succeeded" || !data) return [];
        const match = Array.isArray(data.operations) && data.operations.length === 1 ? data.operations[0] : null;
        const name = data.inputSchema ? data.name : match?.preparation?.operation === match?.name && match?.preparation?.inputSchema ? match.name : null;
        return typeof name === "string" && /^[a-z][a-z0-9_.]{0,119}$/.test(name) ? [name] : [];
      }),
    ])).slice(-2) : [];
    const recoverableDocument = activeDocumentSource && run.status === "failed" && run.diagnostics.terminalFailure
      && run.observations.some(observation => observation.toolName === "attachments.inspect" && observation.status === "succeeded");
    const activeStatus = inspectedOperationNames.length || recoverableDocument || newMaterialReview || run.status === "awaiting_input" || proposalId || task.canonicalProductIntentProposalId || poReview || Boolean(recentCompletedTurn) || (continuesQuoteInvestigation && entityReferences.length > 0) || continuesTrustedEntityInvestigation
      ? "active"
      : run.status === "completed" ? "completed" : "blocked";
    const taskPatch: MaterialTaskTransition["patch"] = {
      ...(sourceReplaced ? { domain: null } : {}),
      ...(explicitProductIntent ? { domain: "products" }
        : materialCreationRequest ? { domain: "materials" }
        : poReview ? { domain: "purchase_orders" }
        : preparedTaskDomain ? { domain: preparedTaskDomain }
        : productInvestigation ? { domain: "products" } : quoteInvestigation ? { domain: "quotes" } : {}),
      workingSummary: hasPendingProtectedProductProposal ? null : run.safeWorkingSummary,
      entityReferences,
      semanticChanges: {
        ...mergeTrustedOperatorObservations(task.semanticChanges, run.observations, recentCompletedTurn, hasPendingProtectedProductProposal),
        activeDocumentSource,
        inspectedOperationNames,
        recoveryCorrelationId: inspectedOperationNames.length ? correlationId : null,
        [activeResourceContextStorageKey]: updatedResourceContext,
        [pendingActionContextStorageKey]: newMaterialReview ? null : updatedPendingAction,
        [MATERIAL_REVIEW_KEY]: newMaterialReview ? { ...newMaterialReview, question: response } : materialReply?.kind === "ready" ? null : pendingMaterialReview,
      },
      missingInformation: run.missingInformation,
      ...(sourceReplaced ? { canonicalProductIntentProposalId: null } : {}),
      ...(proposalId ? { canonicalProductIntentProposalId: proposalId } : {}),
      lastObservationSummary: run.observations.at(-1)?.warning ?? null,
      status: activeStatus,
    };
    const hasFailedTool = run.observations.some((observation) => observation.status === "rejected" || observation.status === "failed" || observation.status === "timed_out");
    const boundary = run.diagnostics.terminalFailure;
    const decisionFailure = run.diagnostics.decisionFailure;
    const failureKind = decisionFailure?.kind ?? boundary ?? (hasFailedTool ? "operator_tool_failure" : run.status === "step_limit" ? "operator_step_limit" : "operator_failed");
    const needsDiagnostic = run.status === "failed" || hasFailedTool || Boolean(decisionFailure);
    // Optional display metadata must not prevent recording the original failure.
    const providerConfig = needsDiagnostic && decisionFailure?.kind !== "provider_config_resolution_failed"
      ? await this.operatorProviderResolver.resolveProvider({ orgId: scope.organizationId, feature: "assistant" }).catch(() => null) : null;
    const diagnostic = needsDiagnostic
      ? await persistAiDiagnostic({
        version: 1, referenceId: correlationId, correlationId, diagnosticType: "operator_runtime",
        tenantId: scope.organizationId, actorId: actor.userId, conversationId: conversation.id,
        provider: providerConfig?.provider ?? null, model: providerConfig?.model ?? null, providerRequestId: null,
        stage: "operator_runtime_failure", errorCode: failureKind,
        providerResponseState: decisionFailure?.responseState ?? (run.diagnostics.decisionValidation ? "contract_failed" : "received"),
        parseMethod: "none", repairAttempted: false, repairResult: "not_attempted",
        ...(() => {
          const validationFailure = !boundary ? run.observations.find((observation) => observation.failureCategory === "argument_validation") : undefined;
          return {
            validationSchema: validationFailure?.validationSchema ?? (run.diagnostics.decisionValidation ? "operator_decision" : null),
            validationIssuePaths: validationFailure?.validationIssuePaths ?? run.diagnostics.decisionValidation?.paths ?? [],
            validationIssueCodes: validationFailure?.validationIssueCodes ?? run.diagnostics.decisionValidation?.codes ?? [],
          };
        })(), returnedTopLevelKeys: [], missingRequiredKeys: [], unknownKeys: [],
        plannerOperation: null, selectedCapability: null, specialistName: "operator_runtime", optionNormalizationStage: null, resolverStage: null,
        persistenceAttempted: true, persistenceResult: "succeeded", createdAt: new Date().toISOString(),
        operatorRuntime: {
          ...(() => {
            const diagnosticObservation = (observation: (typeof run.observations)[number]) => ({ toolName: observation.diagnosticToolName ?? "unknown_tool", status: observation.status, failureCode: observation.failureCode ?? null, failureCategory: observation.failureCategory ?? null, failingStep: observation.failingStep ?? null, validationSchema: observation.validationSchema ?? null, validationIssuePaths: observation.validationIssuePaths ?? [], validationIssueCodes: observation.validationIssueCodes ?? [], operationType: observation.operationType ?? null });
            const toolObservations = run.observations.slice(-12).map(diagnosticObservation);
            const firstFailed = run.observations.find((observation) => observation.status === "rejected" || observation.status === "failed" || observation.status === "timed_out");
            return {
              toolObservations,
              firstFailedTool: firstFailed ? diagnosticObservation(firstFailed) : null,
            };
          })(),
          step: Math.max(1, Math.min(25, run.diagnostics.stepsConsumed)),
          decisionType: boundary ? boundary === "operator_fail_decision" ? "fail" : null : run.status === "completed" ? "complete" : "fail",
          toolName: boundary ? run.diagnostics.decisionValidation?.toolName ?? null : run.observations.at(-1)?.diagnosticToolName ?? null,
          argumentValidationSucceeded: !boundary && run.observations.length > 0 && !run.observations.some((observation) => observation.failureCategory === "argument_validation"),
          handlerEntered: !boundary && run.observations.length > 0, observationReturned: !boundary && run.observations.length > 0,
          continuationStarted: run.diagnostics.providerDecisionCount > 1,
          finalResultAccepted: run.status === "completed", failureKind,
          providerDecisionShape: run.diagnostics.providerDecisionShape ?? null,
          transportAttempts: getOperatorTransportAttempts(),
        },
      }).catch(() => null)
      : null;
    console.info("[ASSISTANT_OPERATOR_RUNTIME] Ordinary free-text turn handled.", { correlationId, conversationId: conversation.id, taskId: task.id, outcome: run.status, toolCount: run.observations.length, ...run.diagnostics, legacyFallback: false });
    const materialTaskTransition: MaterialTaskTransition | undefined = materialCreationRequest || task.semanticChanges[MATERIAL_REVIEW_KEY] != null
      ? { taskId: task.id, expectedQuestion: verifiedMaterialReview
        ? { questionId: verifiedMaterialReview.questionId, version: verifiedMaterialReview.version, content: verifiedMaterialReview.question, correlationId: verifiedMaterialReview.correlationId } : null, patch: taskPatch }
      : undefined;
    input.signal?.throwIfAborted();
    if (!materialTaskTransition) await this.operatorTasks.update({ organizationId: scope.organizationId, userId: actor.userId, taskId: task.id, patch: taskPatch });
    input.signal?.throwIfAborted();
    const diagnosticCards: AssistantStructuredCard[] = diagnostic ? [...cards, { kind: "tool_warning", title: "Technical diagnostic available", summary: "A sanitized technical diagnostic was saved for this turn.", sourceLinks: [], details: { diagnosticReference: diagnostic.referenceId } }] : cards;
    const responseWithDiagnostic = run.status === "failed"
      ? `${response}${boundary && response !== run.response ? ` ${run.response}` : ""} ${diagnostic ? `Support reference: ${diagnostic.referenceId}.` : "Diagnostic persistence failed; no lookup record is available."} Check completed operation results before retrying.`
      : diagnostic ? `${response}\n\nA server diagnostic was saved for this tool result. Support reference: ${diagnostic.referenceId}.` : response;
    return this.persistOperatorResponse(input, { response: responseWithDiagnostic,
      status, cards: diagnosticCards, errorCode: run.status === "failed" ? diagnostic ? "operator_failed" : "operator_failed_diagnostic_unavailable" : null, audits }, materialTaskTransition);
  }

  /**
   * The only free-text AI-first dispatch boundary.  It receives one strict
   * provider-neutral plan, verifies server-owned constraints, and then gives
   * the selected specialist the original message without rewriting it.  A
   * planning failure is persisted as a safe failure; it never falls through
   * to a keyword router.
   */
  private async createAiFirstTurn(input: {
    scope: AssistantScope;
    conversationId: string;
    actor: AssistantActor;
    request: AssistantTurnRequest;
    correlationId: string;
  }): Promise<AssistantTurnResult> {
    const { scope, conversationId, actor, request, correlationId } = input;
    const capability = await this.getCapabilities(scope, actor);
    if (!capability.toolsEnabled) {
      return this.persistAiFirstResponse(input, {
        response: capability.unavailableReason ?? ASSISTANT_UNAVAILABLE_REPLY,
        status: "failed",
        errorCode: "provider_unavailable",
        cards: [{ kind: "provider_unavailable", title: "AI planning unavailable", summary: capability.unavailableReason ?? ASSISTANT_UNAVAILABLE_REPLY, sourceLinks: [], toolStatus: "failed" }],
      });
    }
    const conversation = await this.repo.getConversation({ ...scope, conversationId });
    if (!conversation) throw this.notFound();
    const activeSessionId = activeProductIntakeSession(conversation.messages);
    const plannerResult = await this.intentPlanner.plan({
      organizationId: scope.organizationId,
      promptVersion: "ai-first-intent-planner-v1",
      timeoutUseCase: "ai_first_intent_planner",
      currentEntityId: request.context.entityId ?? null,
      activeSessionId,
      system: "You are the PrintersHero typed intent planner. Return exactly one schema-valid JSON object and no markdown or prose. Select only from the server-provided capability ID enum; a capability selection is an untrusted proposal, never authority or execution. Skills and workspace context explain workflow but cannot grant capability, tenant access, or permissions. The server resolves actor authority, tenant scope, entity identity, lifecycle, GO, idempotency, and canonical execution. A capability question is read-only: select assistant_capabilities with operation explain, domain system, mode read, and target none. Treat the current message as primary and workspace as supporting only. When trusted context says an active canonical product session exists and the message changes that intent, use canonical_product_intent_compiler with continue_session and target active_session; unrelated new product requests use create and target new_entity. Always include entityId and activeSessionId, using null when unknown. Never return product fields, executable arguments, tenant identity, permissions, or prose.",
      user: JSON.stringify({
        originalMessage: request.message,
        trustedContext: {
          route: request.context.route,
          pageTitle: request.context.pageTitle,
          entityType: request.context.entityType ?? null,
          entityId: request.context.entityId ?? null,
          hasActiveCanonicalSession: Boolean(activeSessionId),
        },
        contract: "Return only semantic planner fields: operation, capabilityId when a registered capability is selected, confidence when useful, target.kind, requiresClarification, and clarificationQuestion. The server derives version, domain, mode, reasonCode, target entity ID, trusted context, authorization, and execution metadata. For general help use general_conversation with target kind none. For a capability question select assistant_capabilities with operation explain and target kind none. If hasActiveCanonicalSession is true and the message changes the current product intent, select canonical_product_intent_compiler with continue_session and target active_session. For a detailed unrelated new product select canonical_product_intent_compiler with create and target new_entity.",
      }),
    });
    if (!plannerResult.ok) {
      return this.persistAiFirstResponse(input, {
        response: plannerResult.error.message,
        status: "failed",
        errorCode: plannerResult.error.code,
        cards: [{ kind: "provider_unavailable", title: "AI planning unavailable", summary: plannerResult.error.message, sourceLinks: [], toolStatus: "failed" }],
        provider: plannerResult.diagnostics.provider,
        model: plannerResult.diagnostics.model,
      });
    }

    const plan = plannerResult.plan;
    const validation = this.validateAiFirstPlan(plan, activeSessionId, actor);
    if (validation) {
      return this.persistAiFirstResponse(input, {
        response: validation,
        status: "failed",
        errorCode: "invalid_intent_plan",
        cards: [{ kind: "tool_warning", title: "AI plan rejected", summary: validation, sourceLinks: [], toolStatus: "permission_denied" }],
        provider: plannerResult.diagnostics.provider,
        model: plannerResult.diagnostics.model,
      });
    }

    if (plan.requiresClarification) {
      return this.persistAiFirstResponse(input, {
        response: plan.clarificationQuestion ?? "Please clarify what you need.", status: "responded", errorCode: null,
        cards: [{ kind: "tool_warning", title: "Clarification needed", summary: plan.clarificationQuestion ?? "Please clarify what you need.", sourceLinks: [] }],
        provider: plannerResult.diagnostics.provider, model: plannerResult.diagnostics.model,
      });
    }
    if (!plan.capabilityId) {
      const response = plan.operation === "unsupported"
        ? "I can’t safely complete that request here."
        : "How can I help with your products, quotes, orders, or operations?";
      return this.persistAiFirstResponse(input, { response, status: "responded", errorCode: null, cards: [], provider: plannerResult.diagnostics.provider, model: plannerResult.diagnostics.model });
    }

    let response = "I couldn't complete that request.";
    let cards: AssistantStructuredCard[] = [];
    const plannedCapability = plan.capabilityId;
    if (plannedCapability === "assistant_capabilities") {
      response = "Yes. I can help create inactive Product Builder drafts from a natural-language description. I’ll ask for genuinely missing information, show the configuration for review, and require confirmation and GO before creating anything. Activation is a separate admin workflow.";
      cards = [{ kind: "notice", title: "Assistant capabilities", body: response, tone: "info" }];
    } else if (plannedCapability === "system_guide") {
      const guide = resolveSystemGuideAnswer(request.message, request.context);
      response = guide?.response ?? "I can help explain the supported PrintersHero workflows.";
      cards = (guide?.cards ?? [{ kind: "notice", title: "System Guide", body: response, tone: "info" }]) as AssistantStructuredCard[];
    } else if (plannedCapability === "canonical_product_intent_compiler") {
      const product = await this.productIntentDispatcher.respondPlannedCanonicalProductIntent({
        organizationId: scope.organizationId, userId: actor.userId, conversationId: conversation.id,
        message: request.message,
        operation: plan.operation as "create" | "continue_session" | "correct" | "select_candidate" | "accept_recommendation" | "request_confirmation" | "execute_go",
      });
      response = product.response;
      cards = product.cards as AssistantStructuredCard[];
    } else {
      let specialist: { handled: boolean; response: string; cards: unknown[] } | null = null;
      try {
        specialist = await this.dispatchAiFirstSpecialist(plannedCapability, { organizationId: scope.organizationId, userId: actor.userId, conversationId: conversation.id, message: request.message });
      } catch {
        const diagnostic = await persistAiDiagnostic({ version: 1, referenceId: correlationId, correlationId, diagnosticType: "specialist_dispatch", tenantId: scope.organizationId, actorId: actor.userId, conversationId: conversation.id, provider: plannerResult.diagnostics.provider, model: plannerResult.diagnostics.model, providerRequestId: null, stage: "specialist_exception", errorCode: "specialist_dispatch_failed", providerResponseState: "accepted", parseMethod: "none", repairAttempted: false, repairResult: "not_attempted", validationSchema: null, validationIssuePaths: [], validationIssueCodes: [], returnedTopLevelKeys: [], missingRequiredKeys: [], unknownKeys: [], plannerOperation: plan.operation, selectedCapability: plannedCapability, specialistName: plannedCapability, optionNormalizationStage: null, resolverStage: null, persistenceAttempted: false, persistenceResult: "not_attempted", createdAt: new Date().toISOString() }).catch(() => null);
        specialist = { handled: true, response: diagnostic ? `That planned workflow could not be completed. Nothing was changed. Support reference: ${diagnostic.referenceId}.` : "That planned workflow could not be completed. Nothing was changed. Diagnostic persistence failed; no lookup record is available.", cards: [{ kind: "tool_warning", title: "Workflow unavailable", summary: "That planned workflow could not be completed. Nothing was changed.", sourceLinks: [], toolStatus: "failed", ...(diagnostic ? { details: { diagnosticReference: diagnostic.referenceId } } : {}) }] };
      }
      if (specialist) {
        response = specialist.response;
        cards = specialist.cards as AssistantStructuredCard[];
      } else if (plan.mode === "read") {
        // The typed planner selected a read capability first. The existing
        // read planner is now a post-selection tool-argument compiler only;
        // it cannot decide a mutation route or act as a fallback router.
        const readPlan = await this.planner.plan({ organizationId: scope.organizationId, message: request.message, context: request.context });
        if (readPlan.plan.clarificationRequired) {
          response = readPlan.plan.clarificationQuestion ?? "Please clarify what you want to look up.";
          cards = [{ kind: "tool_warning", title: "Clarification needed", summary: response, sourceLinks: [] }];
        } else {
          const audits: AssistantToolExecutionAudit[] = [];
          const orchestration = this.createOrchestrator((event) => audits.push(event));
          const executed = await orchestration.executePlan(readPlan.plan, { scope, actor: { userId: actor.userId, email: actor.email, organizationRole: actor.organizationRole }, permissions: actor.permissions ?? [], context: request.context, correlationId });
          const rendered = renderToolResults(executed.executions);
          response = rendered.response;
          cards = rendered.cards;
        }
      } else {
        response = "That planned workflow is not available in this deployment. Nothing was changed.";
        cards = [{ kind: "tool_warning", title: "Workflow unavailable", summary: response, sourceLinks: [], toolStatus: "permission_denied" }];
      }
    }
    console.info("[ASSISTANT_INTENT_PLANNER] Dispatched validated plan.", {
      correlationId, capabilityId: plannedCapability, operation: plan.operation,
      provider: plannerResult.diagnostics.provider, model: plannerResult.diagnostics.model,
      activeSession: Boolean(activeSessionId),
    });
    return this.persistAiFirstResponse(input, { response, status: "responded", errorCode: null, cards, provider: plannerResult.diagnostics.provider, model: plannerResult.diagnostics.model });
  }

  private validateAiFirstPlan(plan: AssistantIntentPlan, activeSessionId: string | null, actor: AssistantActor): string | null {
    if (plan.contextUsage.activeSessionId !== null && plan.contextUsage.activeSessionId !== activeSessionId) return "The requested session could not be verified. Nothing was changed.";
    if (!plan.capabilityId) return null;
    const capability = getAssistantCapability(plan.capabilityId);
    if (capability.domain !== plan.domain || capability.mode !== plan.mode || !capability.operations.includes(plan.operation)) return "The AI plan selected an incompatible capability. Nothing was changed.";
    if (capability.requiredContext === "active_session" && !activeSessionId) return "This request needs an active assistant session.";
    if (capability.requiredContext === "current_entity" && plan.contextUsage.workspaceRelevance !== "entity_reference") return "This request needs a server-verified current record.";
    if (capability.requiredPermissions.some((permission) => !hasPermission(actor, permission))) return "You don't have permission for that assistant workflow.";
    return null;
  }

  private async dispatchAiFirstSpecialist(capabilityId: Exclude<NonNullable<AssistantIntentPlan["capabilityId"]>, "canonical_product_intent_compiler" | "system_guide">, input: { organizationId: string; userId: string; conversationId: string; message: string }): Promise<{ handled: boolean; response: string; cards: unknown[] } | null> {
    switch (capabilityId) {
      case "create_quote": case "update_quote": return quoteDraftIntakeService.respond(input);
      case "create_order": case "update_order": case "orders_workflow": return orderIntakeService.respond({ ...input, pendingRequest: undefined });
      case "crm_management": return crmManagementService.respond(input);
      case "production_operations": return productionOperationsService.respond(input);
      case "fulfillment_operations": return fulfillmentOperationsService.respond(input);
      case "billing_operations": return billingInvoiceOperationsService.respond(input);
      case "payment_operations": return paymentOperationsService.respond(input);
      default: return null;
    }
  }

  private async persistOperatorResponse(
    input: { scope: AssistantScope; conversationId: string; actor: AssistantActor; request: AssistantTurnRequest; correlationId: string; signal?: AbortSignal },
    result: { response: string; status: "responded" | "failed"; errorCode: string | null; cards: AssistantStructuredCard[]; audits: AssistantToolExecutionAudit[] },
    materialTaskTransition?: MaterialTaskTransition,
  ): Promise<AssistantTurnResult> {
    input.signal?.throwIfAborted();
    // Defense in depth: a known raw control decision is never a presentable
    // assistant message. Do not broadly suppress JSON, because users may
    // legitimately ask for JSON; this catches only exact schema-valid
    // Operator protocol text.
    if (parseAssistantOperatorDecisionText(result.response)) {
      console.warn("[ASSISTANT_OPERATOR] Prevented raw control protocol from persistence.", {
        correlationId: input.correlationId,
      });
      result = {
        response: "I couldn't safely present an internal investigation result. Please try again.",
        status: "failed",
        errorCode: "operator_protocol_leak_prevented",
        cards: [],
        audits: result.audits,
      };
    }
    const persisted = await this.persistFoundationTurn({
      ...input.scope, conversationId: input.conversationId, actor: input.actor, message: input.request.message, context: input.request.context,
      clientRequestId: input.request.clientRequestId, attachmentIds: input.request.attachmentIds, response: result.response, correlationId: input.correlationId, status: result.status,
      structuredCards: result.cards, initialTitle: titleFromMessage(input.request.message), provider: "operator_runtime", model: null,
      mode: "ai_operator_runtime", promptVersion: "ai-operator-runtime-v1", errorCode: result.errorCode,
      errorMessage: result.status === "failed" ? result.response : null,
      toolExecutions: result.audits.map((audit) => ({
        toolName: audit.failureCode === "unknown_tool" ? "unknown_tool" : audit.toolName, toolVersion: audit.toolVersion,
        status: audit.status === "succeeded" || audit.status === "not_found" || audit.status === "partial" ? "succeeded" : audit.status === "rejected" ? "disabled" : "failed",
        errorCode: audit.failureCode, auditStatus: audit.status, durationMs: audit.durationMs,
        failureCategory: audit.failureCategory, failingStep: audit.failingStep, coreResultSucceeded: audit.coreResultSucceeded,
        operationalMetadata: audit.operationalMetadata,
      })),
      ...(materialTaskTransition ? { materialTaskTransition } : {}),
    });
    if (!persisted) throw this.notFound();
    return persisted;
  }

  private async persistAiFirstResponse(input: { scope: AssistantScope; conversationId: string; actor: AssistantActor; request: AssistantTurnRequest; correlationId: string }, result: { response: string; status: "responded" | "failed"; errorCode: string | null; cards: AssistantStructuredCard[]; provider?: string | null; model?: string | null }): Promise<AssistantTurnResult> {
    const persisted = await this.persistFoundationTurn({
      ...input.scope, conversationId: input.conversationId, actor: input.actor, message: input.request.message, context: input.request.context,
      clientRequestId: input.request.clientRequestId, attachmentIds: input.request.attachmentIds, response: result.response, correlationId: input.correlationId, status: result.status,
      structuredCards: result.cards, initialTitle: titleFromMessage(input.request.message), provider: result.provider ?? null, model: result.model ?? null,
      mode: "ai_first_typed_intent_planner", promptVersion: "ai-first-intent-planner-v1", errorCode: result.errorCode,
      errorMessage: result.status === "failed" ? result.response : null,
    });
    if (!persisted) throw this.notFound();
    return persisted;
  }

  private async readPausedResolutionTurn(
    scope: AssistantScope,
    conversationId: string,
    resolution: PersistedAnalyticalResolution,
  ): Promise<AssistantTurnResult> {
    if (!resolution.sourceTurnId || !resolution.sourceCorrelationId) {
      // This is a server integration error, not a reason to execute tools or
      // synthesize a second pause card outside the durable transaction.
      throw new AssistantServiceError("REPORT_RESOLUTION_PERSISTENCE_INVALID", "The report selection could not be saved safely.", 503);
    }
    const conversation = await this.repo.getConversation({ ...scope, conversationId });
    if (!conversation) throw this.notFound();
    const messages = conversation.messages.filter((message) => message.turnId === resolution.sourceTurnId);
    const userMessage = messages.find((message) => message.role === "user");
    const assistantMessage = messages.find((message) => message.role === "assistant");
    if (!userMessage || !assistantMessage) {
      throw new AssistantServiceError("REPORT_RESOLUTION_PERSISTENCE_INVALID", "The report selection could not be saved safely.", 503);
    }
    return {
      turnId: resolution.sourceTurnId,
      correlationId: resolution.sourceCorrelationId,
      status: "responded",
      conversation,
      userMessage,
      assistantMessage,
    };
  }

  private notFound(): AssistantServiceError {
    // The same response covers cross-user, cross-org, and unknown IDs.
    return new AssistantServiceError("ASSISTANT_CONVERSATION_NOT_FOUND", "Conversation not found.", 404);
  }

  /**
   * A read result and the durable conversation response are separate concerns.
   * We cannot claim a lookup failed when only response persistence failed.
   */
  private async persistFoundationTurn(input: Parameters<AssistantRepository["createFoundationTurn"]>[0]) {
    try {
      return await this.repo.createFoundationTurn(input);
    } catch (error) {
      if (input.materialTaskTransition && error instanceof Error && "code" in error && error.code === "MATERIAL_TASK_TRANSITION_STALE") {
        throw new AssistantServiceError("MATERIAL_TASK_TRANSITION_STALE", "The Material question changed. Reload the conversation before replying again.", 409);
      }
      // Keep database detail out of the client response and business content
      // out of logs, while preserving enough to diagnose a failed write.
      const failure = error && typeof error === "object" ? error as { code?: unknown; constraint?: unknown; table?: unknown; assistantPersistenceStage?: unknown } : null;
      console.error("[Assistant] Turn persistence failed", {
        correlationId: input.correlationId,
        stage: typeof failure?.assistantPersistenceStage === "string" ? failure.assistantPersistenceStage : "reload_conversation_or_unknown",
        databaseCode: typeof failure?.code === "string" ? failure.code : null,
        constraint: typeof failure?.constraint === "string" ? failure.constraint : null,
        table: typeof failure?.table === "string" ? failure.table : null,
      });
      await this.repo.recordTurnPersistenceFailure?.({ organizationId: input.organizationId, userId: input.userId,
        conversationId: input.conversationId, correlationId: input.correlationId,
        stage: typeof failure?.assistantPersistenceStage === "string" ? failure.assistantPersistenceStage : "reload_conversation_or_unknown",
        databaseCode: typeof failure?.code === "string" ? failure.code : null,
        constraint: typeof failure?.constraint === "string" ? failure.constraint : null,
        table: typeof failure?.table === "string" ? failure.table : null,
      }).catch(() => undefined);
      throw new AssistantServiceError(
        "ASSISTANT_MESSAGE_PERSISTENCE_FAILED",
        "The lookup completed, but the assistant response could not be saved. Please retry.",
        503,
      );
    }
  }
}

function renderToolResults(executions: Array<{ toolName: string; status: string; result?: any; warning?: string; failureCategory?: string; failureCode?: string; failingStep?: string; coreResultSucceeded?: boolean }>) {
  const cards: AssistantResultCard[] = [];
  for (const execution of executions) {
    // Capability metadata and raw document excerpts are model inputs, not
    // historical business-record cards. Reload current source on a new turn.
    if (execution.status === "succeeded" && execution.toolName === "attachments.inspect") {
      const data = execution.result?.data;
      const summary = data?.coverage === "unavailable" ? "No readable text was available for the requested portion. Visual verification is not established." : data?.visualInspectionPerformed === false ? "Extracted text only; images and layout were not visually verified." : Array.isArray(data?.pages) ? "Requested pages were rendered. Rendering alone does not verify their contents." : "Attachment lookup returned evidence for the requested portion.";
      cards.push({ kind: "partial_result", title: "Private attachment evidence", summary, sourceLinks: [], details: { sourceTool: "attachments.inspect" } });
      continue;
    }
    if (execution.status === "succeeded" && ["application.operations", "application.capabilities"].includes(execution.toolName)) continue;
    if (!execution.result || (execution.toolName === "orders.current_readiness" && ["failed", "permission_denied"].includes(execution.status))) {
      const permissionDenied = execution.status === "permission_denied";
      cards.push({ kind: permissionDenied ? "permission_denied" : "tool_warning", title: displayToolTitle(execution.toolName), summary: permissionDenied ? "You don't have permission to view that record." : execution.warning ?? "The lookup could not be completed.", sourceLinks: [], toolStatus: execution.status === "rejected" ? "failed" : execution.status as any });
      continue;
    }
    const result = execution.result;
    if (result.status === "not_found") {
      cards.push({ kind: "not_found", title: displayToolTitle(execution.toolName), summary: result.warning ?? `No match in the ${displayToolTitle(execution.toolName)} lookup.`, sourceLinks: [], toolStatus: "not_found" });
      continue;
    }
    const names: Record<string, AssistantResultCard["kind"]> = { "search.global": "search_results", "customers.get_summary": "customer_summary", "orders.get_summary": "order_summary", "products.get_summary": "product_summary", "reports.operational_summary": "operational_metrics", "navigation.get_current_context": "current_context", "production.get_queue_summary": "production_queue_summary", "operations.get_attention_summary": "attention_summary", "orders.get_due_summary": "order_due_summary", "production.get_completed_jobs": "completed_job_summary", "analytics.resolve_customer": "customer_resolution", "analytics.customer_product_sales": "customer_product_sales", "analytics.customer_uninvoiced_orders": "uninvoiced_order_summary" };
    const kind = ["orders.current_status", "orders.current_readiness"].includes(execution.toolName) ? "order_summary" : names[execution.toolName] ?? "partial_result";
    cards.push({ kind, title: displayToolTitle(execution.toolName), summary: summaryForTool(execution.toolName, result.data), freshness: result.provenance?.freshness.capturedAt, sourceLinks: result.provenance?.sourceLinks ?? [], toolStatus: result.status, details: withSuggestedPrompts(execution.toolName, result.data) });
  }
  return { response: cards.length ? cards.map((card) => card.summary).join(" ") : "I need a little more detail to find the right information.", cards };
}

/** Suggestions remain ordinary, visible text prompts. They do not contain
 * identifiers, tool parameters, plan tokens, or an action path. */
function withSuggestedPrompts(toolName: string, data: any): any {
  if (!data || typeof data !== "object" || Array.isArray(data)) return data;
  if (Array.isArray(data.suggestedPrompts)) return data;
  if (toolName === "orders.get_due_summary") {
    const state = data.orders?.[0]?.dueState === "due_today" ? "today's" : data.orders?.[0]?.dueState === "due_tomorrow" ? "tomorrow's" : "overdue";
    return {
      ...data,
      suggestedPrompts: [
        { id: "show-incomplete-lines", label: "Show incomplete line items", prompt: `Show incomplete line items for ${state} orders.`, intent: "production_reporting", presentationPriority: 1 },
        { id: "summarize-due-orders", label: `Summarize ${state} orders`, prompt: `Summarize ${state} orders.`, intent: "operational_summary", presentationPriority: 2 },
        { id: "remaining-work-station", label: "Show remaining work by station", prompt: "Show remaining work by station.", intent: "production_reporting", presentationPriority: 3 },
      ],
    };
  }
  if (toolName === "analytics.customer_uninvoiced_orders") {
    const customer = typeof data.customer?.displayName === "string" ? data.customer.displayName : "this customer";
    return {
      ...data,
      suggestedPrompts: [
        { id: "show-uninvoiced-orders", label: "Show uninvoiced orders", prompt: `Show uninvoiced orders for ${customer}.`, intent: "analytical_reporting", presentationPriority: 1 },
        { id: "analyze-order-value", label: "Analyze order value instead", prompt: `Analyze ${customer} order value instead.`, intent: "analytical_reporting", presentationPriority: 2 },
        { id: "explain-billing-blockers", label: "Explain what is blocking invoicing", prompt: `Explain what is blocking invoicing for ${customer}.`, intent: "operational_summary", presentationPriority: 3 },
      ],
    };
  }
  return data;
}

function displayToolTitle(toolName: string): string {
  const titles: Record<string, string> = {
    "production.get_queue_summary": "Production queue",
    "operations.get_attention_summary": "Production attention",
    "reports.operational_summary": "Operational summary",
    "orders.get_summary": "Order summary",
    "orders.search": "Orders",
    "orders.current_status": "Current order status",
    "orders.current_readiness": "Current order readiness",
    "orders.get_due_summary": "Order due summary",
    "production.get_completed_jobs": "Completed production jobs",
    "products.get_summary": "Product summary",
    "customers.get_summary": "Customer summary",
    "search.global": "Record search",
    "navigation.get_current_context": "Current workspace",
    "analytics.resolve_customer": "Customer resolution",
    "analytics.customer_product_sales": "Customer product sales",
    "analytics.customer_uninvoiced_orders": "Uninvoiced orders",
    "analytics.customer_balance": "Current invoice outstanding",
    "analytics.invoice_activity": "Invoice activity",
    "analytics.invoice_filter_total": "Invoice filter total",
  };
  return titles[toolName] ?? "Assistant result";
}

function summaryForTool(toolName: string, data: any): string {
  if (toolName === "analytics.invoice_filter_total") {
    const totals = Array.isArray(data.totalsByCurrency) ? data.totalsByCurrency as Array<{ currency: string; totalCents: number }> : [];
    const formatted = totals.length ? totals.map(({ currency, totalCents }) => {
      try { return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(totalCents / 100); }
      catch { return `${currency} ${(totalCents / 100).toFixed(2)}`; }
    }).join(" and ") : null;
    const subject = data.scope === "named_filter" ? `${data.filterLabel} filter` : data.filterLabel;
    return formatted
      ? `Your ${subject} contains ${data.count} ${data.count === 1 ? "invoice" : "invoices"} totaling ${formatted} in invoice total.`
      : `Your ${subject} contains no invoices. The invoice total is zero; no currency applies.`;
  }
  if (toolName === "analytics.customer_balance") {
    const amount = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(data.invoiceOutstandingCents / 100);
    return `${data.customer.displayName}'s current invoice outstanding is ${amount} as of ${data.asOf}, across ${data.openInvoiceCount} open invoices, from canonical Accounts Receivable. This includes qualifying reconciled historical A/R, excludes uninvoiced work, and does not deduct unapplied account credits.`;
  }
  if (toolName === "search.global") {
    const count = data.matches?.length ?? 0;
    return count ? `I found ${count} matching ${count === 1 ? "record" : "records"}.` : "I couldn't find a matching record.";
  }
  if (toolName === "customers.get_summary") return `You're looking at ${data.customer?.label ?? "this customer"}${data.customer?.status ? `, currently ${formatAssistantDisplayValue(data.customer.status)}` : ""}.`;
  if (toolName === "orders.current_readiness") return describeCurrentReadiness(data);
  if (toolName === "orders.current_status") return `Order ${data.orderNumber}: ${formatAssistantDisplayValue(data.state)}${data.statusPillValue ? ` (${data.statusPillValue})` : ""}.`;
  if (toolName === "orders.search") {
    const orders = Array.isArray(data.orders) ? data.orders : [];
    return orders.length ? `I found ${orders.length} matching order${orders.length === 1 ? "" : "s"}: ${orders.map((order: any) => `${order.orderNumber} — ${order.customer?.name}, ${formatAssistantDisplayValue(order.status)}, $${Number(order.total).toFixed(2)}, ${formatAssistantDate(order.createdAt)}`).join("; ")}.` : "There are no matching orders.";
  }
  if (toolName === "orders.get_summary") {
    const order = data.order;
    const operationalSummary = summarizeOperationalOrder(data);
    if (operationalSummary) return operationalSummary;
    return `${order?.label ?? "This order"} is currently ${formatAssistantDisplayValue(order?.status)}${data.dueDate ? ` and due ${formatAssistantDate(data.dueDate)}` : ""}.`;
  }
  if (toolName === "orders.get_due_summary") {
    const orders = Array.isArray(data.orders) ? data.orders as Array<{ orderNumber?: string }> : [];
    const total = Number(data.totalMatchingOrders ?? orders.length ?? 0);
    if (!total) return "There are no matching orders in that due-date window.";
    const labels = orders.map((order) => order.orderNumber).filter((value): value is string => Boolean(value));
    const listed = labels.length <= 3 ? labels.join(labels.length === 2 ? " and " : ", ") : `${labels.slice(0, 3).join(", ")}${total > 3 ? ", and more" : ""}`;
    const state = orders[0] && (data.orders[0] as { dueState?: string }).dueState;
    const phrase = state === "overdue" ? "overdue" : state === "due_today" ? "due today" : state === "due_tomorrow" ? "due tomorrow" : "matching";
    return `${total} ${total === 1 ? "order is" : "orders are"} ${phrase}: ${listed}.`;
  }
  if (toolName === "production.get_completed_jobs") {
    const jobs = Array.isArray(data.jobs) ? data.jobs as Array<{ orderNumber?: string; customerName?: string }> : [];
    const total = Number(data.totalMatchingJobs ?? jobs.length ?? 0);
    const customer = jobs[0]?.customerName ?? "This customer";
    if (!total) return `${customer} has no completed production jobs in the requested date range.`;
    const labels = jobs.map((job) => job.orderNumber).filter((value): value is string => Boolean(value));
    const listed = labels.length <= 3 ? labels.join(labels.length === 2 ? " and " : ", ") : `${labels.slice(0, 3).join(", ")}${total > 3 ? ", and more" : ""}`;
    return `${customer} has ${total} completed production ${total === 1 ? "job" : "jobs"}: ${listed}.`;
  }
  if (toolName === "products.get_summary") return `${data.product?.label ?? "This product"} is ${data.active === false ? "inactive" : data.product?.status ?? "available"}${data.category ? ` in ${data.category}` : ""}.`;
  if (toolName === "reports.operational_summary") return "Here's the current operational picture.";
  if (toolName === "analytics.resolve_customer") {
    if (data.confidence === "ambiguous") return "I found multiple matching customers. Please choose the correct customer before I run a financial report.";
    if (!data.customer?.displayName) return "I couldn't find a matching customer.";
    return data.customer.resolutionType === "contact" && data.customer.contactName
      ? `I found ${data.customer.contactName} at ${data.customer.displayName}. I'll analyze ${data.customer.displayName}'s purchasing history.`
      : `I found ${data.customer.displayName}.`;
  }
  if (toolName === "analytics.customer_product_sales") {
    const customer = data.customer?.displayName ?? "This customer";
    const rows = Array.isArray(data.rows) ? data.rows : [];
    if (!rows.length) return `${customer} has no posted native invoice-line sales in the requested date range.`;
    const first = rows[0];
    const dollars = typeof first?.revenueCents === "number" ? new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(first.revenueCents / 100) : null;
    return `${customer}'s leading product is ${first?.label ?? "the first listed product"}${dollars ? ` at ${dollars} in posted invoice-line revenue` : ""}.`;
  }
  if (toolName === "analytics.customer_uninvoiced_orders") {
    const customer = data.customer?.displayName ?? "This customer";
    const orders = Array.isArray(data.orders) ? data.orders : [];
    if (!orders.length) return `${customer} has no qualifying uninvoiced orders in the requested date range.`;
    const total = typeof data.totalOrderValueCents === "number"
      ? new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(data.totalOrderValueCents / 100)
      : null;
    const first = orders[0] as { orderNumber?: string; fulfillmentState?: string } | undefined;
    return `${customer} has ${orders.length} returned uninvoiced ${orders.length === 1 ? "order" : "orders"}${total ? ` worth ${total}` : ""}${first?.fulfillmentState ? `; the first is ${first.orderNumber ?? "an order"} and is ${formatAssistantDisplayValue(first.fulfillmentState)}` : ""}. This bounded operational order value is not a complete customer total, invoice balance, or posted revenue.`;
  }
  if (toolName === "production.get_queue_summary") {
    const stations = Array.isArray(data.stations) ? data.stations : [];
    if (!stations.length) return "I couldn't find an active production queue for that station.";
    if (stations.length > 1) {
      const candidates = stations.filter((station: any) => station?.active !== false);
      const ranked = [...(candidates.length ? candidates : stations)].sort((left: any, right: any) => (
        Number(right.activeJobs ?? 0) - Number(left.activeJobs ?? 0)
        || Number(right.overdueJobs ?? 0) - Number(left.overdueJobs ?? 0)
        || String(left.earliestDueJob?.dueDate ?? "9999-12-31").localeCompare(String(right.earliestDueJob?.dueDate ?? "9999-12-31"))
        || String(left.stationLabel ?? "").localeCompare(String(right.stationLabel ?? ""))
      ));
      const leading = ranked[0] as { stationLabel?: string; activeJobs?: number; overdueJobs?: number } | undefined;
      const overview = ranked.map((station: any) => `${station.stationLabel ?? "Station"}: ${station.activeJobs ?? 0}`).join(", ");
      return leading
        ? `${leading.stationLabel ?? "That station"} has the largest backlog with ${leading.activeJobs ?? 0} active jobs. Largest backlog means the highest active non-terminal job count; ties use overdue jobs, earliest due work, then station order. ${overview}.`
        : "There aren't any active production stations to compare right now.";
    }
    const station = stations[0] as { stationLabel?: string; activeJobs?: number; uniqueLineItems?: number; uniqueOrders?: number; remainingQuantity?: number | null; progressAvailableJobs?: number; earliestDueJob?: { orderNumber?: string; dueDate?: string; lineItemSequence?: number }; overdueJobs?: number; dueTodayJobs?: number; queuedJobs?: number; inProductionJobs?: number };
    const label = station.stationLabel ?? "that station";
    if (!station.activeJobs) return `There aren't any active jobs in ${label} right now.`;
    const scope = typeof station.uniqueLineItems === "number" && typeof station.uniqueOrders === "number"
      ? `, covering ${station.uniqueLineItems} unique production ${station.uniqueLineItems === 1 ? "line" : "lines"} across ${station.uniqueOrders} ${station.uniqueOrders === 1 ? "order" : "orders"}`
      : "";
    const earliest = station.earliestDueJob?.orderNumber ? ` The earliest is${station.earliestDueJob.lineItemSequence ? ` Line ${station.earliestDueJob.lineItemSequence} of` : ""} Order ${station.earliestDueJob.orderNumber}${station.earliestDueJob.dueDate ? `, due ${formatAssistantDate(station.earliestDueJob.dueDate)}` : ""}.` : " I can't reliably determine the earliest due job from the available data.";
    const progress = station.remainingQuantity !== null && station.remainingQuantity !== undefined
      ? ` ${station.remainingQuantity} confirmed production units remain.`
      : " Print progress is unavailable because production records do not store authoritative completed quantities.";
    return `There are ${station.activeJobs} active ${station.activeJobs === 1 ? "production job" : "production jobs"} in ${label}${scope}, with ${station.queuedJobs ?? 0} queued and ${station.inProductionJobs ?? 0} in production.${earliest}${station.overdueJobs ? ` ${station.overdueJobs} ${station.overdueJobs === 1 ? "job is" : "jobs are"} overdue.` : ""}${station.dueTodayJobs ? ` ${station.dueTodayJobs} ${station.dueTodayJobs === 1 ? "is" : "are"} due today.` : ""}${progress}`;
  }
  if (toolName === "operations.get_attention_summary") {
    const category = Array.isArray(data.categories) ? data.categories[0] as { label?: string; count?: number | null; available?: boolean } | undefined : undefined;
    if (!category) return "I couldn't find a production attention summary right now.";
    if (!category.available) return `${category.label ?? "That metric"} isn't reliably available from the current production data.`;
    const count = Number(category.count ?? 0);
    const items = Array.isArray(data.attentionItems) ? data.attentionItems : [];
    const first = items[0] as { orderNumber?: string; lineItemSequence?: number; dueDate?: string } | undefined;
    const activeOrders = typeof data.totalActiveOrders === "number" ? ` across ${data.totalActiveOrders} ${data.totalActiveOrders === 1 ? "order" : "orders"}` : "";
    const progress = data.remainingQuantity !== null && data.remainingQuantity !== undefined
      ? ` Together they have ${data.remainingQuantity} confirmed production units remaining.`
      : typeof data.progressAvailableJobs === "number" ? " Print progress is unavailable because production records do not store authoritative completed quantities." : "";
    const lead = count === 0 ? `There are no ${String(category.label ?? "matching items").toLowerCase()} right now.` : `There are ${count} ${String(category.label ?? "matching items").toLowerCase()}${activeOrders}.`;
    const firstDue = first?.orderNumber ? ` The first listed is${first.lineItemSequence ? ` Line ${first.lineItemSequence} of` : ""} Order ${first.orderNumber}${first.dueDate ? `, due ${formatAssistantDate(first.dueDate)}` : ""}.` : "";
    const urgency = String(category.label ?? "").toLowerCase().includes("urgent") ? " Urgent work is ordered by overdue due date, then due today, tomorrow, and other active work." : "";
    return `${lead}${firstDue}${progress}${urgency}`;
  }
  if (toolName === "navigation.get_current_context") {
    const record = data.currentRecord as {
      entityType?: string; orderNumber?: string; entityId?: string; customer?: string; customerName?: string;
      quoteNumber?: string; productName?: string; active?: boolean; status?: string; dueDate?: string;
    } | undefined;
    if (!record) return `You're on the ${data.pageTitle ?? "current workspace"} page.`;
    if (record.entityType === "order") {
      const dueDate = record.dueDate ? ` and due ${formatAssistantDate(record.dueDate)}` : "";
      return `You're viewing Order ${record.orderNumber ?? record.entityId ?? ""}${record.customer ? ` for ${record.customer}` : ""}. It is currently ${formatAssistantDisplayValue(record.status)}${dueDate}.`;
    }
    if (record.entityType === "customer") return `You're viewing customer ${record.customerName ?? record.entityId ?? ""}${record.status ? `, currently ${formatAssistantDisplayValue(record.status)}` : ""}.`;
    if (record.entityType === "quote") return `You're viewing Quote ${record.quoteNumber ?? record.entityId ?? ""}${record.customer ? ` for ${record.customer}` : ""}${record.status ? `, currently ${formatAssistantDisplayValue(record.status)}` : ""}.`;
    if (record.entityType === "product") return `You're viewing ${record.productName ?? "this product"}. It is currently ${record.active ? "active" : "inactive"}.`;
    return `You're viewing the ${data.pageTitle ?? "current"} page.`;
  }
  return "Here’s what I found.";
}

function summarizeOperationalOrder(data: any): string | null {
  const order = data?.order;
  const operational = data?.operational;
  if (!order || !operational || !Array.isArray(operational.lineItems)) return null;
  const label = order.label ?? "This order";
  const status = formatAssistantDisplayValue(order.status ?? "unavailable");
  const due = data.dueDate ? ` and due ${formatAssistantDate(data.dueDate)}` : "";
  const lines = operational.lineItems as Array<any>;
  const productGroups = Array.from(new Set(lines.map((line) => line?.productName ?? line?.materialName).filter((value): value is string => typeof value === "string" && Boolean(value.trim()))));
  const pieces = lines.reduce((total, line) => total + (Number.isInteger(line?.orderedPieces) && line.orderedPieces >= 0 ? line.orderedPieces : 0), 0);
  const area = lines.reduce((total, line) => total + (typeof line?.finishedSquareFeet === "number" && Number.isFinite(line.finishedSquareFeet) ? line.finishedSquareFeet : 0), 0);
  const classified = lines.filter((line) => line?.sidedness === "single_sided" || line?.sidedness === "double_sided");
  const singleSided = classified.filter((line) => line.sidedness === "single_sided").length;
  const doubleSided = classified.filter((line) => line.sidedness === "double_sided").length;
  const unknownSidedness = lines.length - classified.length;
  const production = operational.production;
  const productionText = Number.isInteger(production?.totalJobs)
    ? `${production.totalJobs} returned production ${production.totalJobs === 1 ? "job" : "jobs"}. Line-item readiness is separate from job counts.`
    : null;
  const sidednessText = lines.length
    ? unknownSidedness === 0
      ? `${singleSided} confirmed single-sided and ${doubleSided} confirmed double-sided.`
      : `${singleSided} confirmed single-sided; sidedness is unavailable for ${unknownSidedness} ${unknownSidedness === 1 ? "line" : "lines"}.`
    : null;
  const billing = typeof operational.billingStatus === "string" ? ` Billing is ${formatAssistantDisplayValue(operational.billingStatus)}.` : "";
  const areaText = area > 0 ? ` totaling ${new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(area)} finished square feet` : "";
  const productText = productGroups.length ? ` (${productGroups.slice(0, 3).join(", ")}${productGroups.length > 3 ? ", and more" : ""})` : "";
  const progressWarning = production?.printProgressAvailable === false && typeof production.printProgressWarning === "string" ? ` ${production.printProgressWarning}` : "";
  const piecesText = lines.length && lines.every(line => Number.isInteger(line?.orderedPieces)) ? `, ${pieces} ordered pieces` : "";
  return `${label} is ${status}${due}. Returned ${lines.length} line ${lines.length === 1 ? "item" : "items"}${productText}${piecesText}${areaText}. ${[sidednessText, productionText].filter(Boolean).join(" ")}${billing}${progressWarning}`;
}

function formatAssistantDate(value: string): string {
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  const date = dateOnly
    ? new Date(Date.UTC(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3])))
    : new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleDateString("en-US", {
      ...(dateOnly ? { timeZone: "UTC" } : {}),
      month: "long",
      day: "numeric",
    });
}

export function responsePresentationForCards(cards: readonly unknown[]): AssistantResponsePresentation {
  const legacyPresentation = cards.find((card): card is { kind: string; presentation?: AssistantResponsePresentation } => Boolean(card && typeof card === "object" && (card as { kind?: unknown }).kind === "response_presentation"));
  if (legacyPresentation?.presentation) return legacyPresentation.presentation;
  const visibleCards = cards.filter((card): card is { kind: string } => Boolean(card && typeof card === "object" && typeof (card as { kind?: unknown }).kind === "string" && (card as { kind: string }).kind !== "response_presentation"));
  const kinds = new Set(visibleCards.map((card) => card.kind));
  return kinds.has("action_plan") || kinds.has("action_proposal") ? "proposed_action"
      : kinds.has("execution_result") ? "execution_result"
        : kinds.has("operational_metrics") || kinds.has("production_queue_summary") || kinds.has("station_comparison") || kinds.has("attention_summary") || kinds.has("completed_job_summary") || kinds.has("customer_product_sales") || kinds.has("uninvoiced_order_summary") ? "analytical"
          : kinds.has("search_results") ? "collection"
            : kinds.has("order_summary") || kinds.has("customer_summary") || kinds.has("product_summary") ? "record_summary"
              : kinds.has("provider_unavailable") || kinds.has("tool_warning") || kinds.has("permission_denied") ? "diagnostic"
                : "conversational";
}

/** Classify each persisted response independently. Presentation cards can
 * carry provenance or warnings, but may never make a successful response
 * retryable merely because an earlier turn failed. */
export function responseStateForCards(cards: readonly unknown[]): AssistantResponseState {
  const values = cards.filter((card): card is { kind: string; toolStatus?: string } => Boolean(card && typeof card === "object" && typeof (card as { kind?: unknown }).kind === "string"));
  const kinds = new Set(values.map((card) => card.kind));
  const canonicalContinuationDiagnostic = values.some((card) => {
    if (card.kind !== "product_validation_errors") return false;
    const details = card && typeof card === "object" && "details" in card ? (card as { details?: unknown }).details : null;
    const errors = details && typeof details === "object" && !Array.isArray(details) ? (details as { errors?: unknown }).errors : null;
    return Array.isArray(errors) && errors.some((value) => typeof value === "string" && /\bpic-[0-9a-f-]{36}\b/i.test(value));
  });
  if (kinds.has("provider_unavailable")) return { kind: "retryable_failure", retryable: true, diagnosticsAvailable: true };
  if (values.some(card => card.toolStatus === "succeeded") && values.some(card => card.kind === "not_found" || card.kind === "tool_warning" || card.kind === "permission_denied")) {
    return { kind: "partial", retryable: false, diagnosticsAvailable: true };
  }
  if (values.some((card) => card.kind === "tool_warning" && card.toolStatus === "failed")) {
    return { kind: "retryable_failure", retryable: true, diagnosticsAvailable: true };
  }
  if (kinds.has("permission_denied") || values.some((card) => card.kind === "tool_warning" && card.toolStatus === "permission_denied")) {
    return { kind: "permission_denied", retryable: false, diagnosticsAvailable: false };
  }
  if (kinds.has("not_found")) return { kind: "not_found", retryable: false, diagnosticsAvailable: false };
  if (kinds.has("partial_result")) return { kind: "partial", retryable: false, diagnosticsAvailable: true };
  if (kinds.has("tool_warning")) return { kind: "validation_error", retryable: false, diagnosticsAvailable: false };
  if (canonicalContinuationDiagnostic) return { kind: "validation_error", retryable: false, diagnosticsAvailable: true };
  return { kind: "success", retryable: false, diagnosticsAvailable: false };
}

export { titleFromMessage };
