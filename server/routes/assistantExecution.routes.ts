import { purchaseOrderCompletionSchema } from '@shared/purchaseOrderCompletion';
import type { Express, Request, RequestHandler, Response } from "express";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { isPurchasingCommand, purchasingCommandNames } from "@shared/purchasingAssistantCommands";
import { createPurchasingCommandDefinition, createPurchasingExecutionCommand } from "../services/assistant/execution/purchasingCommands";
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { aiExecutionPlans, aiIdempotencyRecords, aiMessageAttachments, aiMessages, materials } from "@shared/schema";
import { db } from "../db";
import { CanonicalQuoteOperationError } from '../services/quotes/canonicalQuoteOperations';
import { staffOperationsFor, staffActorFromRequest, StaffOperationError } from '../operations';
import { bindPreviewReads } from '../services/staffPreviewReadAuthority';
import { takeStaffLinkDelivery } from '../operations/staffLinkDelivery';
import {consumeOwnerInvite} from '../operations/ownerInviteDelivery';
import { bindBrowserSession, deliverToBrowser } from '../operations/nativeBrowserDelivery';
import { makeNativeOperationCard, nativeReviewAction, normalizeNativeSnapshot, readNativeReview } from '../services/assistant/execution/nativeOperationReview';
import { normalizeMaterialPurchaseUnit } from '@shared/materialVendorCost';
import { normalizeMaterialUnit } from '@shared/materialUnits';
import { runNativeReview } from '../services/assistant/execution/nativeOperationExecution';
import {
  assistantCancelExecutionPlanRequestSchema,
  assistantConfirmationRequestSchema,
  assistantCreateExecutionPlanRequestSchema,
  assistantContextEnvelopeSchema,
  type AssistantExecutionPlan,
} from "@shared/assistantContracts";
import { getRequestOrganizationId } from "../tenantContext";
import { requireAssistantEnabled } from "./assistantEnablement";
import { OrganizationAssistantCapabilityResolver } from "../services/assistant/assistantCapabilities";
import { AssistantService, AssistantServiceError } from "../services/assistant/assistantService";
import { canContinueExecution } from "../services/assistant/executionContinuation";
import { DrizzleAssistantExecutionRepository } from "../storage/assistantExecution.repo";
import { DrizzleAssistantRepository } from "../storage/assistant.repo";
import { ExecutionPlanError, ExecutionPlanningService } from "../services/assistant/execution";
import type { ExecutionActorScope, ExecutionCommandDefinition, ExecutionPlanRecord } from "../services/assistant/execution/types";
import { createProductionAssistantCommandRegistry } from "../services/assistant/execution/commandRegistry";
import { createQuoteInternalNoteCommandDefinition } from "../services/assistant/execution/quoteInternalNoteCommand";
import { createQuoteInternalNoteExecutionCommand } from "../services/assistant/execution/quoteInternalNoteExecutionCommand";
import { quoteInternalNoteCommandName } from "../services/assistant/execution/quoteInternalNoteCommand";
import { quoteInternalNotesService } from "../services/quoteInternalNotesService";
import { createProductInactiveDraftCommandDefinition } from "../services/assistant/execution/productInactiveDraftCommand";
import { createProductInactiveDraftCanonicalService, createProductInactiveDraftExecutionCommand } from "../services/assistant/execution/productInactiveDraftExecutionCommand";
import { productInactiveDraftCommandName } from "../services/assistant/execution/productInactiveDraftCommand";
import { createProductInactiveDraftBatchCommandDefinition, productInactiveDraftBatchCommandName } from "../services/assistant/execution/productInactiveDraftBatchCommand";
import { createProductInactiveDraftBatchCanonicalService, createProductInactiveDraftBatchExecutionCommand } from "../services/assistant/execution/productInactiveDraftBatchExecutionCommand";
import { createProductInactiveDraftUpdateCommandDefinition, productInactiveDraftUpdateCommandName } from "../services/assistant/execution/productInactiveDraftUpdateCommand";
import { createProductInactiveDraftUpdateCanonicalService, createProductInactiveDraftUpdateExecutionCommand } from "../services/assistant/execution/productInactiveDraftUpdateExecutionCommand";
import { createExistingProductEditCommandDefinition, createExistingProductEditExecutionCommand, existingProductEditCommandName } from "../services/assistant/execution/existingProductEditCommand";
import { existingProductEditService } from "../services/assistant/existingProductEditService";
import { createProductInactiveDraftBulkUpdateCommandDefinition, productInactiveDraftBulkUpdateCommandName } from "../services/assistant/execution/productInactiveDraftBulkUpdateCommand";
import { createProductInactiveDraftBulkUpdateCanonicalService, createProductInactiveDraftBulkUpdateExecutionCommand } from "../services/assistant/execution/productInactiveDraftBulkUpdateExecutionCommand";
import { productInactiveDraftBulkUpdateHistoryService } from "../services/assistant/productInactiveDraftBulkUpdateHistoryService";
import { createProductPricingChangeSetCommandDefinition, createProductPricingRollbackCommandDefinition, productPricingChangeSetCommandName, productPricingRollbackCommandName } from "../services/assistant/execution/productPricingChangeSetCommand";
import { createProductPricingChangeSetExecutionCommand, createProductPricingRollbackExecutionCommand } from "../services/assistant/execution/productPricingChangeSetExecutionCommand";
import { productPricingChangeSetCommandService } from "../services/assistant/execution/productPricingChangeSetAdapter";
import { productPricingChangeSetStore } from "../services/assistant/productPricingChangeSetDb";
import { configurableProductDraftCommandName, createConfigurableProductDraftCommandDefinition } from "../services/assistant/execution/configurableProductDraftCommand";
import { createConfigurableProductDraftExecutionCommand } from "../services/assistant/execution/configurableProductDraftExecutionCommand";
import { canonicalProductIntentDraftCommandName, createCanonicalProductIntentDraftCommandDefinition } from "../services/assistant/execution/canonicalProductIntentDraftCommand";
import { createCanonicalProductIntentDraftExecutionCommand, createCanonicalProductIntentDraftService } from "../services/assistant/execution/canonicalProductIntentDraftExecutionCommand";
import { cloneInactiveProductDraftCommandName, createCloneInactiveProductDraftCommandDefinition } from "../services/assistant/execution/cloneInactiveProductDraftCommand";
import { createCloneInactiveProductDraftExecutionCommand } from "../services/assistant/execution/cloneInactiveProductDraftExecutionCommand";
import { createInactivePbv2PricingMatrixEditCommandDefinition, inactivePbv2PricingMatrixEditCommandName } from "../services/assistant/execution/inactivePbv2PricingMatrixEditCommand";
import { createInactivePbv2PricingMatrixEditExecutionCommand } from "../services/assistant/execution/inactivePbv2PricingMatrixEditExecutionCommand";
import { createInactivePbv2QuantityTierEditCommandDefinition, inactivePbv2QuantityTierEditCommandName } from "../services/assistant/execution/inactivePbv2QuantityTierEditCommand";
import { createInactivePbv2QuantityTierEditExecutionCommand } from "../services/assistant/execution/inactivePbv2QuantityTierEditExecutionCommand";
import { createQuoteDraftCreateCommandDefinition, quoteDraftCreateCommandName } from "../services/assistant/execution/quoteDraftCreateCommand";
import { createQuoteDraftCreateExecutionCommand } from "../services/assistant/execution/quoteDraftCreateExecutionCommand";
import { createQuoteDraftUpdateCommandDefinition, quoteDraftUpdateCommandName } from "../services/assistant/execution/quoteDraftUpdateCommand";
import { createQuoteDraftUpdateExecutionCommand } from "../services/assistant/execution/quoteDraftUpdateExecutionCommand";
import { quoteDraftIntakeService } from "../services/assistant/quoteDraftIntakeService";
import { orderIntakeService } from "../services/assistant/orderIntakeService";
import { assistantOrderCreateCommandName, assistantOrderUpdateEditableCommandName, assistantQuoteConvertOrderCommandName, createDeferredOrderCommandDefinition, createDeferredOrderExecutionCommand, createEditableOrderUpdateCommandDefinition, createQuoteConvertOrderCommandDefinition } from "../services/assistant/execution/deferredOrderCommands";
import { createCrmManagementCommandDefinition, createCrmManagementExecutionCommand } from "../services/assistant/execution/crmManagementCommands";
import { crmCommandNames, crmManagementService } from "../services/assistant/crmManagementService";
import { createProductionOperationCommandDefinition, createProductionOperationExecutionCommand, productionOperationInputSchema } from "../services/assistant/execution/productionOperationsCommands";
import { productionOperationCommandNames, productionOperationsService } from "../services/assistant/productionOperationsService";
import { createFulfillmentOperationCommandDefinition, createFulfillmentOperationExecutionCommand } from "../services/assistant/execution/fulfillmentOperationsCommands";
import { fulfillmentOperationCommandNames, fulfillmentOperationsService } from "../services/assistant/fulfillmentOperationsService";
import { physicalReadinessCommandName, createPhysicalReadinessCommandDefinition, createPhysicalReadinessExecutionCommand } from "../services/assistant/execution/physicalReadinessCommand";
import { productionCompletionCommandName, createProductionCompletionCommandDefinition, createProductionCompletionExecutionCommand } from "../services/assistant/execution/productionCompletionCommand";
import { billingInvoiceOperationCommandNames, billingInvoiceOperationsService } from "../services/assistant/billingInvoiceOperationsService";
import { createBillingInvoiceOperationCommandDefinition, createBillingInvoiceOperationExecutionCommand } from "../services/assistant/execution/billingInvoiceOperationsCommands";
import { paymentOperationCommandNames, paymentOperationsService } from "../services/assistant/paymentOperationsService";
import { CompositeExecutionPlanningService } from "../services/assistant/execution/compositeExecutionPlanningService";
import { createQuoteInternalNoteCompositeExecutionService } from "../services/assistant/execution/quoteInternalNoteCompositeTool";
import { createPaymentOperationCommandDefinition, createPaymentOperationExecutionCommand } from "../services/assistant/execution/paymentOperationsCommands";
import { assistantMaterialActionCommandNames, createMaterialActionCommandDefinition, createMaterialActionExecutionCommand } from "../services/assistant/execution/materialActionsCommands";
import { legacyExecutionSyntheticPermissionsForOrganizationRole } from "../services/assistant/actorAuthorityShadowAdapters";
import { compareAssistantAuthority, emitAssistantAuthorityShadowDiagnostic, emitAssistantCommandRegistryShadowDiagnostic, resolveAssistantActorAuthority } from "../services/assistant/actorAuthorityResolver";

function userId(req: Request): string | null {
  const user = req.user as { id?: unknown; claims?: { sub?: unknown } } | undefined;
  const id = user?.claims?.sub ?? user?.id;
  return typeof id === "string" && id.length > 0 ? id : null;
}

function scope(req: Request): ExecutionActorScope {
  const id = userId(req);
  if (!id) throw new ExecutionPlanError("AUTH_REQUIRED", "Unauthorized.");
  const organizationId = getRequestOrganizationId(req);
  const authority = resolveAssistantActorAuthority({ actorUserId: id, organizationId, organizationRole: req.orgRole, authenticationSource: "authenticated_request", tenantSource: "tenant_context" });
  const actorScope = {
    organizationId, userId: id, organizationRole: authority.organizationRole, authorityStatus: authority.status,
    permissions: authority.grants,
    environment: process.env.NODE_ENV || "development",
  };
  emitAssistantAuthorityShadowDiagnostic(compareAssistantAuthority("execution", legacyExecutionSyntheticPermissionsForOrganizationRole(req.orgRole), authority));
  return actorScope;
}

function planDto(plan: ExecutionPlanRecord, executionStarted = false): AssistantExecutionPlan {
  // A terminal receipt is not permission to reread reviewed rows, which may now be deleted or inaccessible.
  if (plan.commandName === nativeReviewAction && ['succeeded', 'cancelled', 'invalidated', 'failed', 'expired'].includes(plan.status)) {
    const operation = plan.preview.nativeReview?.operation;
    const legacyTitles: Record<string,string> = {
      'products.edit_live_configuration':'Published',
      'purchase_orders.create':'Draft purchase order created',
      'purchase_orders.issue':'Purchase order issued',
      'purchase_orders.receive':'Purchase order receipt recorded',
      'purchase_orders.apply_vendor_document':'Vendor document processed',
      'purchase_orders.separate_vendor_draft':'Vendor document processed',
    };
    const savedTestedDraft = operation === 'products.edit_draft_configuration' && Array.isArray(plan.preview.nativeReview?.details?.pricingChecks);
    const title = plan.status === 'succeeded' && operation
      ? (savedTestedDraft ? 'Draft saved' : legacyTitles[operation] ?? 'Completed action') : 'Native operation';
    plan = {...plan, affectedRecords: [], preview: {title, summary: `Reviewed operation: ${plan.status}.`, sideEffects: [], affectedRecords: []}};
  }
  const status = plan.status as AssistantExecutionPlan["status"];
  const cancellationAvailable = ["draft", "resolving", "awaiting_input", "preview_ready", "awaiting_confirmation", "confirmed"].includes(status);
  const quoteInternalNote = plan.preview.quoteInternalNote;
  const productInactiveDraft = plan.preview.productInactiveDraft;
  const productInactiveDraftUpdate = plan.preview.productInactiveDraftUpdate;
  const productPricingChangeSet = plan.preview.productPricingChangeSet;
  const configurableProduct = plan.preview.configurableProduct;
  const cloneInactiveDraft = plan.preview.cloneInactiveDraft;
  const inactivePbv2MatrixEdit = plan.preview.inactivePbv2MatrixEdit;
  const inactivePbv2TierEdit = plan.preview.inactivePbv2TierEdit;
  const orderCreate = plan.preview.orderCreate;
  const affectedEntities = orderCreate ? [
    ...(orderCreate.customer.id ? [{ entityType: "customer" as const, entityId: orderCreate.customer.id, label: `Customer: ${orderCreate.customer.name}` }] : [{ entityType: "customer" as const, entityId: `selected:${plan.id}`, label: `Customer/contact: ${orderCreate.customer.name}` }]),
    { entityType: "order" as const, entityId: `new:${plan.id}`, label: "One new order will be created" },
    ...orderCreate.lines.map((line) => ({ entityType: "product" as const, entityId: line.productId, label: `Product: ${line.productName}` })),
  ] : plan.affectedRecords.map((record) => ({
    entityType: record.entityType as any,
    entityId: record.entityId,
    label: quoteInternalNote?.quoteId === record.entityId ? `Quote ${quoteInternalNote.quoteNumber}` : productInactiveDraft?.intakeSessionId === record.entityId ? `Product Intake: ${productInactiveDraft.productName}` : productInactiveDraftUpdate?.productId === record.entityId ? `Inactive draft: ${productInactiveDraftUpdate.productName}` : `${record.entityType} ${record.entityId}`,
    ...(quoteInternalNote?.quoteId === record.entityId ? { sourceLink: quoteInternalNote.sourceLink } : productInactiveDraft?.intakeSessionId === record.entityId ? { sourceLink: productInactiveDraft.sourceLink } : productInactiveDraftUpdate?.productId === record.entityId ? { sourceLink: { label: "Open inactive draft", href: productInactiveDraftUpdate.editorLink, entityType: "product" as const, entityId: productInactiveDraftUpdate.productId } } : {}),
  }));
  return {
    id: plan.id, conversationId: plan.conversationId, turnId: plan.turnId ?? null, action: plan.normalizedAction,
    commandVersion: plan.commandVersion, status, riskLevel: plan.riskLevel as AssistantExecutionPlan["riskLevel"],
    planVersion: plan.version, contextVersion: "v1", preview: {
      title: plan.preview.title, summary: plan.preview.summary,
      ...(plan.preview.nativeReview ? {nativeReview: plan.preview.nativeReview} : {}),
      ...(plan.preview.purchasingReview ? { purchasingReview: plan.preview.purchasingReview } : {}),
      affectedEntities,
      sideEffects: plan.preview.sideEffects.map((description) => ({ label: "Planned side effect", description, affectedRecordCount: plan.affectedRecords.length, reversible: false })),
      undo: { available: false, label: null, expiresAt: null },
      ...(quoteInternalNote ? { quoteInternalNote: { ...quoteInternalNote, unchanged: [...quoteInternalNote.unchanged] } } : {}),
      ...(productInactiveDraft ? { productInactiveDraft: { ...productInactiveDraft, warnings: [...productInactiveDraft.warnings], unchanged: [...productInactiveDraft.unchanged] } } : {}),
      ...(productInactiveDraftUpdate ? { productInactiveDraftUpdate: { ...productInactiveDraftUpdate, changes: productInactiveDraftUpdate.changes.map((change) => ({ ...change })), warnings: [...productInactiveDraftUpdate.warnings], validationErrors: [...productInactiveDraftUpdate.validationErrors], unchanged: [...productInactiveDraftUpdate.unchanged] } } : {}),
      ...(productPricingChangeSet ? { productPricingChangeSet: { ...productPricingChangeSet, excluded: productPricingChangeSet.excluded.map((row) => ({ ...row })), rows: productPricingChangeSet.rows.map((row) => ({ ...row, before: { ...row.before }, after: { ...row.after } })), unchanged: [...productPricingChangeSet.unchanged] } } : {}),
      ...(configurableProduct ? { configurableProduct } : {}),
      ...(cloneInactiveDraft ? { cloneInactiveDraft } : {}),
      ...(inactivePbv2MatrixEdit ? { inactivePbv2MatrixEdit } : {}),
      ...(inactivePbv2TierEdit ? { inactivePbv2TierEdit } : {}),
      ...(orderCreate ? { orderCreate: { ...orderCreate, warnings: [...orderCreate.warnings], lines: orderCreate.lines.map((line) => ({ ...line, selections: line.selections.map((selection) => ({ ...selection })), warnings: [...line.warnings] })) } } : {}),
    },
    missingInformation: (plan.preview.missingInformation ?? []).map((label) => ({ field: label, label, description: label })),
    // Execution state comes only from the server-created plan and its stored
    // confirmation. The browser never selects a command or makes a proposal
    // executable by itself.
    executable: status === "awaiting_confirmation", confirmationAvailable: status === "awaiting_confirmation", cancellationAvailable,
    expiresAt: plan.expiresAt.toISOString(), staleReason: plan.status === "invalidated" ? (plan.failureSummary ?? "Plan inputs changed.") : null,
    failureSummary: plan.failureSummary ?? null, steps: [], correlationId: plan.correlationId,
    createdAt: plan.createdAt.toISOString(), updatedAt: plan.updatedAt.toISOString(),
  };
}

const productionIntakeCommandName = "production.intake_line_items";
const nativeOutcomeCommands = [physicalReadinessCommandName, productionCompletionCommandName, productionIntakeCommandName, ...purchasingCommandNames] as const;
const hasNativeOutcomeCommand = (plan: ExecutionPlanRecord) => nativeOutcomeCommands.some(name => name === plan.commandName);

// GET is read-only: acquiring an idempotency key here could create or change a lock.
async function readReadinessResults(actor: ExecutionActorScope, planIds: string[]) {
  const rows = await db.select({ id: aiIdempotencyRecords.planId, result: aiIdempotencyRecords.resultSummary })
    .from(aiIdempotencyRecords).where(and(eq(aiIdempotencyRecords.orgId, actor.organizationId),
      eq(aiIdempotencyRecords.actorUserId, actor.userId), inArray(aiIdempotencyRecords.commandName, [...nativeOutcomeCommands]),
      eq(aiIdempotencyRecords.status, "completed"), inArray(aiIdempotencyRecords.planId, planIds)));
  const displayResult = z.object({ status: z.enum(["succeeded", "failed", "partially_failed"]), summary: z.string(),
    steps: z.array(z.object({ commandName: z.enum([...nativeOutcomeCommands, "production.intake_line_items@v1"]), status: z.enum(["succeeded", "failed", "skipped"]), summary: z.string() })) });
  return new Map(rows.flatMap(({ id, result }) => {
    const parsed = displayResult.safeParse(result);
    return id && parsed.success ? [[id, parsed.data] as const] : [];
  }));
}

function safeError(res: Response, error: unknown) {
  if (error instanceof AssistantServiceError) {
    return res.status(error.statusCode).json({error:{code:error.code, message:error.message, retryable:error.statusCode === 503 || error.code === "ASSISTANT_TURN_BUSY"}});
  }
  if (error instanceof CanonicalQuoteOperationError && error.code === 'QUOTE_STALE') {
    return res.status(409).json({error: {code: 'plan_stale', message: 'The quote changed. Request a fresh review.', retryable: false}});
  }
  if (error instanceof StaffOperationError) return res.status(error.status).json({error: {code: 'native_operation_unavailable', message: 'The native operation is unavailable. Request a fresh review.', retryable: false}});
  if (error instanceof ExecutionPlanError) {
    if (error.code === 'NATIVE_REVIEW_CONFLICT') return res.status(409).json({error: {code: 'plan_conflict', message: error.message, retryable: true}});
    if (error.code === "ASSISTANT_DISABLED") return res.status(503).json({ error: { code: "assistant_disabled", message: error.message, retryable: false } });
    const notFound = error.code === "PLAN_NOT_FOUND";
    const code = notFound ? "plan_not_found" : error.code === "PLAN_EXPIRED" ? "confirmation_expired"
      : error.code === "PERMISSION_CHANGED" ? "plan_permission_changed"
        : error.code === "CONTEXT_CHANGED" || error.code === "PLAN_STALE" ? "plan_stale"
          : error.code === "PLAN_NO_CHANGES" ? "plan_no_changes"
            : error.code === "PLAN_PREPARATION_FAILED" ? "plan_preparation_failed" : "plan_transition_invalid";
    return res.status(notFound ? 404 : 409).json({ error: { code, message: notFound ? "Plan not found." : error.message, retryable: false } });
  }
  if (error instanceof z.ZodError) return res.status(400).json({ error: { code: "context_invalid", message: error.errors.map((issue) => issue.message).join("; "), retryable: false } });
  console.error("[Assistant execution] Route failed:", error);
  return res.status(500).json({ error: { code: "turn_failed", message: "Assistant execution request failed.", retryable: true } });
}

export interface AssistantExecutionRouteDependencies {
  enablement?: Parameters<typeof requireAssistantEnabled>[0];
  readReadinessResults?: typeof readReadinessResults;
  readExecutingIntakeReceipt?: typeof productionOperationsService.readExecutingIntakeReceipt;
  service?: ExecutionPlanningService;
  compositeService?: CompositeExecutionPlanningService;
  conversationRepository?: Pick<DrizzleAssistantRepository, "getConversation">;
  continuationService?: Pick<AssistantService, "continueExecution">;
  readContinuationReceipt?: DrizzleAssistantExecutionRepository["readCompletedExecution"];
}

function compositePlanDto(plan: any) {
  return {
    id: plan.id, conversationId: plan.conversationId, turnId: null, action: "composite_protected_mutation", commandVersion: "v1",
    status: plan.status === "awaiting_confirmation" ? "expired" : plan.status, riskLevel: "low", planVersion: plan.version, contextVersion: "v1",
    preview: {
      title: `${plan.operations.length} approved operations`, summary: "One confirmation covers the displayed internal-only note operations.",
      affectedEntities: plan.operations.flatMap((operation: any) => operation.affectedRecords.map((record: any) => ({ entityType: record.entityType, entityId: record.entityId, label: `${record.entityType} ${record.entityId}` }))),
      sideEffects: plan.operations.map((operation: any) => ({ label: operation.commandName, description: operation.summary, affectedRecordCount: operation.affectedRecords.length, reversible: false })),
      undo: { available: false, label: null, expiresAt: null },
    },
    missingInformation: [], executable: false, confirmationAvailable: false, cancellationAvailable: false,
    expiresAt: plan.expiresAt.toISOString(), staleReason: plan.status === "invalidated" ? "Plan inputs changed." : null, failureSummary: null, steps: [], correlationId: plan.correlationId, createdAt: null, updatedAt: null,
  };
}

function createProductionExecution() {
  const productService = createProductInactiveDraftCanonicalService();
  const productBatchService = createProductInactiveDraftBatchCanonicalService(productService);
  const productUpdateService = createProductInactiveDraftUpdateCanonicalService();
  const productBulkUpdateService = createProductInactiveDraftBulkUpdateCanonicalService(productUpdateService, productInactiveDraftBulkUpdateHistoryService);
  const canonicalProductIntentService = createCanonicalProductIntentDraftService();
  const metadataRegistry = createProductionAssistantCommandRegistry(
    ...purchasingCommandNames.map(name => createPurchasingCommandDefinition(name)),
    createQuoteInternalNoteCommandDefinition(quoteInternalNotesService),
    createProductInactiveDraftCommandDefinition(productService),
    createProductInactiveDraftBatchCommandDefinition(productBatchService),
    createProductInactiveDraftUpdateCommandDefinition(productUpdateService),
    createExistingProductEditCommandDefinition(existingProductEditService),
    createProductInactiveDraftBulkUpdateCommandDefinition(productBulkUpdateService),
    createProductPricingChangeSetCommandDefinition(productPricingChangeSetCommandService),
    createProductPricingRollbackCommandDefinition(productPricingChangeSetCommandService),
    createConfigurableProductDraftCommandDefinition(),
    createCanonicalProductIntentDraftCommandDefinition(canonicalProductIntentService),
    createCloneInactiveProductDraftCommandDefinition(),
    createInactivePbv2PricingMatrixEditCommandDefinition(),
    createInactivePbv2QuantityTierEditCommandDefinition(),
    createQuoteDraftCreateCommandDefinition(quoteDraftIntakeService),
    createQuoteDraftUpdateCommandDefinition(quoteDraftIntakeService),
    createDeferredOrderCommandDefinition(orderIntakeService),
    createEditableOrderUpdateCommandDefinition(orderIntakeService),
    createQuoteConvertOrderCommandDefinition(orderIntakeService),
    ...crmCommandNames.map((name) => createCrmManagementCommandDefinition(name, crmManagementService)),
    ...productionOperationCommandNames.map((name) => createProductionOperationCommandDefinition(name, productionOperationsService)),
    ...fulfillmentOperationCommandNames.map((name) => createFulfillmentOperationCommandDefinition(name, fulfillmentOperationsService)),
    createPhysicalReadinessCommandDefinition(),
    createProductionCompletionCommandDefinition(),
    ...billingInvoiceOperationCommandNames.map((name) => createBillingInvoiceOperationCommandDefinition(name, billingInvoiceOperationsService)),
    ...paymentOperationCommandNames.map((name) => createPaymentOperationCommandDefinition(name, paymentOperationsService)),
    ...assistantMaterialActionCommandNames.map((name) => createMaterialActionCommandDefinition(name)),
  );
  emitAssistantCommandRegistryShadowDiagnostic(metadataRegistry.list());
  const executionCommands = new Map<string, ExecutionCommandDefinition>([
    ...purchasingCommandNames.map(name => [name, createPurchasingExecutionCommand(name)] as [string, ExecutionCommandDefinition]),
    [quoteInternalNoteCommandName, createQuoteInternalNoteExecutionCommand(quoteInternalNotesService)],
    [productInactiveDraftCommandName, createProductInactiveDraftExecutionCommand(productService)],
    [productInactiveDraftBatchCommandName, createProductInactiveDraftBatchExecutionCommand(productBatchService)],
    [productInactiveDraftUpdateCommandName, createProductInactiveDraftUpdateExecutionCommand(productUpdateService)],
    [existingProductEditCommandName, createExistingProductEditExecutionCommand(existingProductEditService)],
    [productInactiveDraftBulkUpdateCommandName, createProductInactiveDraftBulkUpdateExecutionCommand(productBulkUpdateService)],
    [productPricingChangeSetCommandName, createProductPricingChangeSetExecutionCommand(productPricingChangeSetCommandService, productPricingChangeSetStore)],
    [productPricingRollbackCommandName, createProductPricingRollbackExecutionCommand(productPricingChangeSetCommandService, productPricingChangeSetStore)],
    [configurableProductDraftCommandName, createConfigurableProductDraftExecutionCommand()],
    [canonicalProductIntentDraftCommandName, createCanonicalProductIntentDraftExecutionCommand(canonicalProductIntentService)],
    [cloneInactiveProductDraftCommandName, createCloneInactiveProductDraftExecutionCommand()],
    [inactivePbv2PricingMatrixEditCommandName, createInactivePbv2PricingMatrixEditExecutionCommand()],
    [inactivePbv2QuantityTierEditCommandName, createInactivePbv2QuantityTierEditExecutionCommand()],
    [quoteDraftCreateCommandName, createQuoteDraftCreateExecutionCommand(quoteDraftIntakeService)],
    [quoteDraftUpdateCommandName, createQuoteDraftUpdateExecutionCommand(quoteDraftIntakeService)],
    [assistantOrderCreateCommandName, createDeferredOrderExecutionCommand(assistantOrderCreateCommandName, orderIntakeService)],
    [assistantOrderUpdateEditableCommandName, createDeferredOrderExecutionCommand(assistantOrderUpdateEditableCommandName, orderIntakeService)],
    [assistantQuoteConvertOrderCommandName, createDeferredOrderExecutionCommand(assistantQuoteConvertOrderCommandName, orderIntakeService)],
    ...crmCommandNames.map((name) => [name, createCrmManagementExecutionCommand(name, crmManagementService)] as [string, ExecutionCommandDefinition]),
    ...productionOperationCommandNames.map((name) => [name, createProductionOperationExecutionCommand(name, productionOperationsService)] as [string, ExecutionCommandDefinition]),
    ...fulfillmentOperationCommandNames.map((name) => [name, createFulfillmentOperationExecutionCommand(name, fulfillmentOperationsService)] as [string, ExecutionCommandDefinition]),
    [physicalReadinessCommandName, createPhysicalReadinessExecutionCommand()],
    [productionCompletionCommandName, createProductionCompletionExecutionCommand()],
    ...billingInvoiceOperationCommandNames.map((name) => [name, createBillingInvoiceOperationExecutionCommand(name, billingInvoiceOperationsService)] as [string, ExecutionCommandDefinition]),
    ...paymentOperationCommandNames.map((name) => [name, createPaymentOperationExecutionCommand(name, paymentOperationsService)] as [string, ExecutionCommandDefinition]),
    ...assistantMaterialActionCommandNames.map((name) => [name, createMaterialActionExecutionCommand(name)] as [string, ExecutionCommandDefinition]),
  ]);
  const withCommandAuthority = (name: string): ExecutionCommandDefinition | undefined => {
    const execution = executionCommands.get(name);
    const metadata = metadataRegistry.get(name);
    return execution && metadata ? { ...execution, allowedRoles: metadata.allowedRoles } : undefined;
  };
  const executionRegistry = {
    get: withCommandAuthority,
    list: () => metadataRegistry.list().flatMap((command) => {
      const execution = withCommandAuthority(command.name);
      return execution ? [execution] : [];
    }),
  };
  const service = new ExecutionPlanningService(
    new DrizzleAssistantExecutionRepository(),
    executionRegistry,
    { allowProductionExecution: true, enablement: new OrganizationAssistantCapabilityResolver() },
  );
  return { service, metadataRegistry };
}

const freshProposal = () => new ExecutionPlanError("PLAN_EXPIRED", "This proposal cannot be verified. Request a fresh proposal before using GO.");
const supersedeBy = new Map<string, string>([
  ...purchasingCommandNames.map((name): [string, string] => [name, "proposalId"]),
  [quoteDraftCreateCommandName, "quoteIntakeSessionId"], [quoteDraftUpdateCommandName, "quoteIntakeSessionId"],
  [existingProductEditCommandName, "productId"], [configurableProductDraftCommandName, "proposalId"],
  [canonicalProductIntentDraftCommandName, "proposalId"], [cloneInactiveProductDraftCommandName, "proposalId"],
  [inactivePbv2PricingMatrixEditCommandName, "proposalId"], [inactivePbv2QuantityTierEditCommandName, "proposalId"],
]);

// A turn, not conversation mode or an existing token, is the source of GO authority.
function reviewedProposal(registry: ReturnType<typeof createProductionAssistantCommandRegistry>, conversation: Awaited<ReturnType<DrizzleAssistantRepository["getConversation"]>>, conversationId: string, turnId: string) {
  const messages = conversation?.messages.filter(message => message.turnId === turnId) ?? [];
  const replies = messages.filter(message => message.role === "assistant");
  if (replies.length !== 1 || messages.length !== 2 || !messages.some(message =>
    message.role === "user" || (message.role === "system" && replies[0].cleanEvidence?.continuation))) throw freshProposal();
  const cards = Array.isArray(replies[0].structuredCards) ? replies[0].structuredCards.filter((card): card is {kind: string; plan?: unknown} =>
    typeof card === "object" && card !== null && "kind" in card && (card.kind === "action_proposal" || card.kind === "action_plan")) : [];
  if (cards.length !== 1 || cards[0].kind !== "action_proposal") throw freshProposal();
  const parsed = z.object({ action: z.string() }).catchall(z.unknown()).safeParse(cards[0].plan);
  if (!parsed.success) throw freshProposal();
  const { action, ...fields } = parsed.data;
  if (action === nativeReviewAction && conversation) {
    const review = readNativeReview(parsed.data, {organizationId: conversation.organizationId, userId: conversation.userId, conversationId, turnId});
    return {commandName: action, commandVersion: review.snapshot.version, arguments: review, native: review,
      readiness: false, materialFingerprint: undefined, supersedeAwaitingProposal: undefined, reuseAwaitingPlan: false};
  }
  const command = registry.get(action);
  if (!command || action === quoteInternalNoteCommandName) throw freshProposal(); // No supported single-note proposal producer.
  const readiness = action === physicalReadinessCommandName || action === productionCompletionCommandName;
  const material = assistantMaterialActionCommandNames.some(name => name === action);
  let raw: unknown = fields;
  if (readiness || material) {
    if (Object.keys(fields).length !== 2 || typeof fields.proposalFingerprint !== "string") throw freshProposal();
    raw = fields.arguments;
  } else if (isPurchasingCommand(action)) {
    if ("conversationId" in fields || (action === purchasingCommandNames[0]) !== (typeof fields.purchaseOrderId === "string")) throw freshProposal();
    raw = { ...fields, conversationId };
  }
  // Parse with the actual command schema; do not strip extras, insert defaults or normalize an old payload into an executable one.
  const result = command.inputSchema.safeParse(raw);
  if (!result.success || !isDeepStrictEqual(result.data, raw)) throw freshProposal();
  const args = result.data;
  if (material && args.action !== action) throw freshProposal();
  if (readiness && createHash("sha256").update(JSON.stringify(args)).digest("hex") !== fields.proposalFingerprint) throw freshProposal();
  const key = supersedeBy.get(action);
  const supersedeAwaitingProposal = key ? { proposalId: args[key], fingerprint: args.proposalFingerprint ?? args.fingerprint } : undefined;
  return { commandName: action, commandVersion: command.version, arguments: args, readiness, supersedeAwaitingProposal, materialFingerprint: material ? fields.proposalFingerprint : undefined,
    reuseAwaitingPlan: Boolean(key) || readiness || action === productionIntakeCommandName };
}

function verifyPlan(plan: ExecutionPlanRecord, proposal: ReturnType<typeof reviewedProposal>, conversationId: string, turnId: string) {
  if (plan.conversationId !== conversationId || plan.turnId !== turnId || plan.commandName !== proposal.commandName || plan.normalizedAction !== proposal.commandName || plan.commandVersion !== proposal.commandVersion || !isDeepStrictEqual(plan.sanitizedArguments, proposal.arguments)) throw freshProposal();
  // The native material planner fingerprints its canonical material shape. JSONB does not preserve the key order of free-form material fields.
  if (proposal.materialFingerprint !== undefined && (plan.affectedRecords.length !== 1 || plan.affectedRecords[0].entityType !== "material" || plan.affectedRecords[0].fingerprint !== proposal.materialFingerprint)) throw freshProposal();
}

export function registerAssistantExecutionRoutes(app: Express, middleware: { isAuthenticated: RequestHandler; tenantContext: RequestHandler }, dependencies: AssistantExecutionRouteDependencies = {}): void {
  const native = staffOperationsFor(app);
  const production = createProductionExecution();
  const service = dependencies.service ?? production.service;
  const compositeService = dependencies.compositeService ?? createQuoteInternalNoteCompositeExecutionService();
  const conversationRepository = dependencies.conversationRepository ?? new DrizzleAssistantRepository();
  const continuation = dependencies.continuationService ?? new AssistantService(new DrizzleAssistantRepository(),
    new OrganizationAssistantCapabilityResolver(), undefined, undefined, native);
  const receipts = new DrizzleAssistantExecutionRepository();
  const readReceipt = dependencies.readContinuationReceipt ?? receipts.readCompletedExecution.bind(receipts);
  const guarded = [middleware.isAuthenticated, middleware.tenantContext, requireAssistantEnabled(dependencies.enablement)];

  app.post("/api/assistant/conversations/:conversationId/plans", ...guarded, async (req, res) => {
    try {
      const input = assistantCreateExecutionPlanRequestSchema.parse(req.body ?? {});
      if (!input.turnId) throw new ExecutionPlanError("PLAN_INPUT_REQUIRED", "A proposed assistant turn is required.");
      const actor = scope(req);
      // The proposal must come from a tenant/user-owned stored turn. The
      // browser supplies context only; it cannot provide a command, note text,
      // record selector, identity, permission, or confirmation token.
      const conversation = await conversationRepository.getConversation({
        organizationId: actor.organizationId,
        userId: actor.userId,
        conversationId: req.params.conversationId,
      });
      const conversationId = req.params.conversationId;
      if (conversation?.messages.at(-1)?.turnId !== input.turnId) throw freshProposal();
      const proposal = reviewedProposal(production.metadataRegistry, conversation, conversationId, input.turnId);
      if (proposal.native) {
        const prepared = await runNativeReview(native, {...staffActorFromRequest(req),previewReads:bindPreviewReads(req)}, conversationId, input.turnId, proposal.native, input.context);
        if (prepared.kind !== 'prepared') throw freshProposal();
        return res.status(201).json({success: true, data: {plan: planDto(prepared.plan), confirmationToken: prepared.token}});
      }
      if (proposal.readiness && (input.context.entityType !== "order" || input.context.entityId !== proposal.arguments.preview.scope.orderId)) throw new ExecutionPlanError("CONTEXT_CHANGED", "Reopen the reviewed order before creating this plan.");
      const plan = await service.createPlan(actor, { conversationId, turnId: input.turnId, commandName: proposal.commandName, arguments: proposal.arguments, context: input.context,
        reuseAwaitingPlan: proposal.reuseAwaitingPlan, supersedeAwaitingProposal: proposal.supersedeAwaitingProposal });
      verifyPlan(plan, proposal, conversationId, input.turnId);
      const confirmation = await service.issueConfirmation(actor, plan.id, plan.version);
      return res.status(201).json({ success: true, data: { plan: planDto(confirmation.plan), confirmationToken: confirmation.token } });
    } catch (error) { return safeError(res, error); }
  });

  // A staff choice amends only one unlinked line and goes through the same
  // native preview, saved turn, and GO path as the original proposal.
  app.post('/api/assistant/conversations/:conversationId/purchase-review/material', ...guarded, async (req,res) => {
    try {
      const input=z.object({turnId:z.string().uuid(),lineIndex:z.number().int().min(0).max(499),materialId:z.string().uuid(),context:assistantContextEnvelopeSchema}).strict().parse(req.body??{});
      const owner=scope(req), actor={...staffActorFromRequest(req),previewReads:bindPreviewReads(req)};
      const conversation=await conversationRepository.getConversation({organizationId:owner.organizationId,userId:owner.userId,conversationId:req.params.conversationId});
      if (!conversation) throw freshProposal();
      const proposal=reviewedProposal(production.metadataRegistry,conversation,req.params.conversationId,input.turnId).native;
      if (!proposal || !['purchase_orders.create','purchase_orders.apply_vendor_document','purchase_orders.separate_vendor_draft'].includes(proposal.operation)) throw freshProposal();
      const [priorPlan]=await db.select({status:aiExecutionPlans.status}).from(aiExecutionPlans).where(and(
        eq(aiExecutionPlans.id,proposal.proposalId),eq(aiExecutionPlans.orgId,owner.organizationId),eq(aiExecutionPlans.userId,owner.userId),
        eq(aiExecutionPlans.conversationId,req.params.conversationId))).limit(1);
      if (['succeeded','partially_failed'].includes(priorPlan?.status??'')) throw freshProposal();
      const turn=conversation.messages.find(m=>m.turnId===input.turnId && m.role==='assistant');
      if (!turn) throw freshProposal();
      const [originalRow]=await db.select({sequence:aiMessages.sequence}).from(aiMessages).where(and(
        eq(aiMessages.id,turn.id),eq(aiMessages.orgId,owner.organizationId),eq(aiMessages.actorUserId,owner.userId),
        eq(aiMessages.conversationId,req.params.conversationId)));
      if (!originalRow) throw freshProposal();
      const [replacement]=await db.select({id:aiMessages.id}).from(aiMessages).where(and(
        eq(aiMessages.orgId,owner.organizationId),eq(aiMessages.actorUserId,owner.userId),eq(aiMessages.conversationId,req.params.conversationId),
        eq(aiMessages.role,'assistant'),gt(aiMessages.sequence,originalRow.sequence),
        sql`${aiMessages.structuredCards} @> ${JSON.stringify([{plan:{supersedesProposalId:proposal.proposalId}}])}::jsonb`)).limit(1);
      if (replacement) throw freshProposal();
      const originalInput=structuredClone(proposal.snapshot.input);
      const draft=proposal.operation==='purchase_orders.create' ? originalInput.body : (originalInput.target as {kind?:string;data?:Record<string,unknown>})?.data;
      const lines=(draft as {lineItems?:Array<Record<string,unknown>>}|undefined)?.lineItems;
      const line=lines?.[input.lineIndex];
      if (!line || line.materialId) throw freshProposal();
      const sourceId=proposal.operation==='purchase_orders.create' ? null : String(originalInput.sourceId??'');
      if (sourceId) {
        const [attached]=await db.select({id:aiMessageAttachments.id}).from(aiMessageAttachments).where(and(
          eq(aiMessageAttachments.id,sourceId),eq(aiMessageAttachments.orgId,owner.organizationId),
          eq(aiMessageAttachments.conversationId,req.params.conversationId),eq(aiMessageAttachments.uploadedByUserId,owner.userId)));
        if (!attached) throw freshProposal();
      }
      const sourceActor={...actor,sourceContext:{conversationId:req.params.conversationId,activeAttachmentIds:sourceId?[sourceId]:[]}};
      const current=await native.preview(proposal.operation,sourceActor,proposal.snapshot.input);
      if (!isDeepStrictEqual(normalizeNativeSnapshot(current),proposal.snapshot)) throw freshProposal();
      const [material]=await db.select({id:materials.id,name:materials.name,purchaseUnit:materials.vendorCostUnit,inventoryUnit:materials.inventoryUnit})
        .from(materials).where(and(eq(materials.organizationId,owner.organizationId),eq(materials.id,input.materialId),eq(materials.isActive,true))).limit(1);
      if (!material) throw new ExecutionPlanError('PLAN_PREPARATION_FAILED','The selected material is unavailable in this organization. Search again.');
      if (!normalizeMaterialPurchaseUnit(material.purchaseUnit))
        throw new ExecutionPlanError('PLAN_PREPARATION_FAILED',`${material.name} has no configured purchase unit. Set it in Materials before linking this PO line.`);
      if (!normalizeMaterialUnit(material.inventoryUnit))
        throw new ExecutionPlanError('PLAN_PREPARATION_FAILED',`${material.name} has no configured inventory unit. Set it in Materials before linking this PO line.`);
      line.materialId=material.id;
      const prepared=await native.preview(proposal.operation,sourceActor,originalInput);
      const card=makeNativeOperationCard(proposal.operation,prepared,proposal.proposalId);
      const saved=await new DrizzleAssistantRepository().createFoundationTurn({organizationId:owner.organizationId,userId:owner.userId,
          conversationId:req.params.conversationId,actor:{userId:owner.userId,email:actor.email??null,ipAddress:actor.ipAddress??null,userAgent:actor.userAgent??null},
          message:`Match purchase line ${input.lineIndex+1} to ${material.name}.`,response:'Revised purchase order review ready.',
          context:input.context,correlationId:randomUUID(),structuredCards:[card],
          cleanEvidence:{version:3,authority:'native.staff.review',attachmentIds:sourceId?[sourceId]:[],observations:[]},mode:'staff_review_revision',promptVersion:'native-purchase-review-v1',
          beforeCreateLocked:async()=>{
            const [latestPlan]=await db.select({status:aiExecutionPlans.status}).from(aiExecutionPlans).where(and(
              eq(aiExecutionPlans.id,proposal.proposalId),eq(aiExecutionPlans.orgId,owner.organizationId),eq(aiExecutionPlans.userId,owner.userId),
              eq(aiExecutionPlans.conversationId,req.params.conversationId))).limit(1);
            if (['succeeded','partially_failed'].includes(latestPlan?.status??'')) return false;
            const [newer]=await db.select({id:aiMessages.id}).from(aiMessages).where(and(
              eq(aiMessages.orgId,owner.organizationId),eq(aiMessages.actorUserId,owner.userId),eq(aiMessages.conversationId,req.params.conversationId),
              eq(aiMessages.role,'assistant'),gt(aiMessages.sequence,originalRow.sequence),
              sql`${aiMessages.structuredCards} @> ${JSON.stringify([{plan:{supersedesProposalId:proposal.proposalId}}])}::jsonb`)).limit(1);
            return !newer;
          }});
      if (!saved) throw freshProposal();
      const savedCard=((saved.assistantMessage.structuredCards??[]) as Array<{kind:string;plan?:unknown}>).find(c=>c.kind==='action_proposal' && (c.plan as {action?:string}|undefined)?.action===nativeReviewAction);
      if (!savedCard) throw freshProposal();
      const revised=readNativeReview(savedCard.plan,{organizationId:owner.organizationId,userId:owner.userId,conversationId:req.params.conversationId,turnId:saved.turnId});
      const ready=await runNativeReview(native,actor,req.params.conversationId,saved.turnId,revised,input.context);
      if (ready.kind!=='prepared') throw freshProposal();
      return res.status(201).json({success:true,data:{turnId:saved.turnId,plan:planDto(ready.plan),confirmationToken:ready.token}});
    } catch(error) {return safeError(res,error);}
  });

  const hasReadinessOutcome = (plan: ExecutionPlanRecord) => hasNativeOutcomeCommand(plan) && ["failed", "succeeded", "partially_failed"].includes(plan.status);
  const isNativeHistory = (plan: ExecutionPlanRecord) => plan.commandName === nativeReviewAction && ['succeeded', 'partially_failed', 'cancelled', 'failed', 'invalidated', 'expired'].includes(plan.status);
  async function authorizeNativeView(req: Request, plan: ExecutionPlanRecord) {
    if (!plan.turnId) throw freshProposal();
    const actor = {...staffActorFromRequest(req),previewReads:bindPreviewReads(req)};
    const review = readNativeReview(plan.sanitizedArguments, {...actor, conversationId: plan.conversationId, turnId: plan.turnId});
    if (!actor.permissions.includes('assistant.internal_staff')) throw freshProposal();
    if (isNativeHistory(plan)) await native.authorizeReceipt(review.operation, actor, review.snapshot);
    else {
      const current=await native.preview(review.operation,actor,review.snapshot.input);
      if (current.revision !== review.snapshot.revision) throw freshProposal();
    }
  }
  const isExecutingIntake = (plan: ExecutionPlanRecord) => plan.commandName === productionIntakeCommandName && plan.status === "executing";
  async function restoredDtos(actor: ExecutionActorScope, plans: ExecutionPlanRecord[], conversation?: Awaited<ReturnType<DrizzleAssistantRepository["getConversation"]>>) {
    const purchaseIds = plans.filter(plan => plan.commandName === nativeReviewAction && plan.status === 'succeeded'
      && plan.preview.nativeReview?.operation.startsWith('purchase_orders.')).map(plan => plan.id);
    const purchases = new Map<string, z.infer<typeof purchaseOrderCompletionSchema>>();
    if (purchaseIds.length) {
      const rows = await db.select({id:aiIdempotencyRecords.planId,result:aiIdempotencyRecords.resultSummary})
        .from(aiIdempotencyRecords).where(and(eq(aiIdempotencyRecords.orgId,actor.organizationId),
          eq(aiIdempotencyRecords.actorUserId,actor.userId),eq(aiIdempotencyRecords.commandName,nativeReviewAction),
          eq(aiIdempotencyRecords.status,'completed'),inArray(aiIdempotencyRecords.planId,purchaseIds)));
      for (const row of rows) {
        const saved = z.object({status:z.literal('succeeded'),details:z.object({purchaseOrder:purchaseOrderCompletionSchema})}).safeParse(row.result);
        if (row.id && saved.success) purchases.set(row.id,saved.data.details.purchaseOrder);
      }
    }
    const ids = plans.filter(hasReadinessOutcome).map(plan => plan.id);
    const results = ids.length ? await (dependencies.readReadinessResults ?? readReadinessResults)(actor, ids) : null;
    return Promise.all(plans.map(async plan => {
      if (plan.status === "awaiting_confirmation") {
        try {
          if (!plan.turnId) throw freshProposal();
          const owner = conversation ?? await conversationRepository.getConversation({ organizationId: actor.organizationId, userId: actor.userId, conversationId: plan.conversationId });
          if (owner?.messages.at(-1)?.turnId !== plan.turnId) throw freshProposal();
          verifyPlan(plan, reviewedProposal(production.metadataRegistry, owner, plan.conversationId, plan.turnId), plan.conversationId, plan.turnId);
        } catch (error) {
          if (!(error instanceof ExecutionPlanError) || error.code !== "PLAN_EXPIRED") throw error;
          return planDto({ ...plan, status: "expired", failureSummary: error.message });
        }
      }
      const purchaseOrder = purchases.get(plan.id);
      if (purchaseOrder) return {...planDto(plan), executionResult:{status:'succeeded' as const, summary:`${purchaseOrder.action} ${purchaseOrder.number}`,steps:[],details:{purchaseOrder}}};
      const result = results?.get(plan.id);
      if (result) return { ...planDto(plan), executionResult: result };
      if (isExecutingIntake(plan) || (plan.commandName === productionIntakeCommandName && hasReadinessOutcome(plan))) {
        const args = productionOperationInputSchema.safeParse(plan.sanitizedArguments);
        if (!args.success) return planDto(plan);
        const read = dependencies.readExecutingIntakeReceipt ?? productionOperationsService.readExecutingIntakeReceipt.bind(productionOperationsService);
        const progress = await read({ organizationId: actor.organizationId, actorUserId: actor.userId, planId: plan.id, ...args.data });
        // These are observed line receipts, not a completed planner result.
        if (progress) return { ...planDto(plan), executionResult: plan.status === "executing"
          ? { status: "executing", ...progress }
          : { status: "observed", summary: `Final execution receipt unavailable. Native line receipts: ${progress.summary}`, steps: progress.steps } };
      }
      return planDto(plan);
    }));
  }
  async function restoredPlan(req: Request) {
    const actor = scope(req);
    const plan = await service.getPlan(actor, req.params.planId);
    if (plan.commandName === nativeReviewAction) await authorizeNativeView(req, plan);
    if (!hasNativeOutcomeCommand(plan)) return (await restoredDtos(actor, [plan]))[0];
    // The individual lookup checks ownership; the conversation lookup also checks current command authority.
    const authorized = await service.listConversationPlans(actor, plan.conversationId);
    const current = authorized.find(candidate => candidate.id === plan.id);
    if (!current) throw new ExecutionPlanError("PLAN_NOT_FOUND", "Plan not found.");
    return (await restoredDtos(actor, [current]))[0];
  }
  function listAuthorizedPlans(req: Request, actor: ExecutionActorScope, conversationId: string) {
    return service.listConversationPlans(actor, conversationId, async plan => {
      if (!isNativeHistory(plan)) return false;
      try { await authorizeNativeView(req, plan); return true; } catch { return false; }
    });
  }
  app.get("/api/assistant/conversations/:conversationId/plans", ...guarded, async (req, res) => {
    try {
      const actor = scope(req);
      const conversation = await conversationRepository.getConversation({ organizationId: actor.organizationId, userId: actor.userId, conversationId: req.params.conversationId });
      if (!conversation) throw new ExecutionPlanError("PLAN_NOT_FOUND", "Conversation plans are not available.");
      const plans = await listAuthorizedPlans(req, actor, req.params.conversationId);
      const newest = conversation.messages?.at(-1);
      const pending = conversation.status === "active" && conversation.operatorMode === "model_driven_v1" && newest?.role === "assistant"
        ? plans.find(plan => plan.turnId === newest.turnId && canContinueExecution(plan)) : undefined;
      const pendingReceipt = pending && await readReceipt(pending);
      const data = await restoredDtos(actor, plans.filter(plan => canContinueExecution(plan) || isNativeHistory(plan) || hasReadinessOutcome(plan) || isExecutingIntake(plan) || plan.commandName === quoteDraftCreateCommandName || plan.commandName === quoteDraftUpdateCommandName), conversation);
      return res.set("Cache-Control", "private, no-store").json({ success: true, data, continuationPlanId: pendingReceipt ? pending!.id : null });
    } catch (error) { return safeError(res, error); }
  });
  app.post("/api/assistant/plans/:planId/continuation", ...guarded, async (req, res) => {
    const controller = new AbortController();
    const onClose = () => { if (!res.writableEnded) controller.abort(); };
    res.on("close", onClose);
    try {
      z.object({}).strict().parse(req.body ?? {});
      const actor = scope(req);
      const plan = await service.getPlan(actor, req.params.planId);
      const notAvailable = () => new ExecutionPlanError("PLAN_NOT_FOUND", "Plan not found.");
      if (!canContinueExecution(plan)) throw notAvailable();
      const authorized = await listAuthorizedPlans(req, actor, plan.conversationId);
      const current = authorized.find(candidate => candidate.id === plan.id);
      if (!current) throw notAvailable();
      const receipt = await readReceipt(current);
      if (!receipt) throw notAvailable();
      const staff = staffActorFromRequest(req);
      const turnId = await continuation.continueExecution({
        ...staff, email: staff.email ?? null, ipAddress: staff.ipAddress ?? null, userAgent: staff.userAgent ?? null,
        previewReads: bindPreviewReads(req),
      }, current, receipt, controller.signal, authorized);
      return res.set("Cache-Control", "private, no-store").json({ success: true, data: { turnId } });
    } catch (error) {
      if (!controller.signal.aborted) return safeError(res, error);
    } finally { res.off("close", onClose); }
  });
  app.get("/api/assistant/plans/:planId", ...guarded, async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try { return res.json({ success: true, data: await restoredPlan(req) }); }
    catch (error) { if (error instanceof ExecutionPlanError && error.code === "PLAN_NOT_FOUND") { try { return res.json({ success: true, data: compositePlanDto(await compositeService.getPlan(scope(req), req.params.planId)) }); } catch (compositeError) { return safeError(res, compositeError); } } return safeError(res, error); }
  });
  app.get("/api/assistant/plans/:planId/status", ...guarded, async (req, res) => {
    try { return res.json({ success: true, data: await restoredPlan(req) }); }
    catch (error) { return safeError(res, error); }
  });
  app.post("/api/assistant/plans/:planId/cancel", ...guarded, async (req, res) => {
    try {
      const input = assistantCancelExecutionPlanRequestSchema.parse(req.body ?? {});
      return res.json({ success: true, data: planDto(await service.cancelPlan(scope(req), req.params.planId, input.expectedPlanVersion)) });
    } catch (error) { return safeError(res, error); }
  });
  const confirm = async (req: Request, res: Response) => {
    try {
      const input = assistantConfirmationRequestSchema.parse(req.body ?? {});
      const actor = scope(req);
      const plan = await service.getPlan(actor, req.params.planId);
      if (!plan.turnId) throw freshProposal();
      const conversation = await conversationRepository.getConversation({ organizationId: actor.organizationId, userId: actor.userId, conversationId: plan.conversationId });
       if (!canContinueExecution(plan) && conversation?.messages.at(-1)?.turnId !== plan.turnId) throw freshProposal();
       const proposal = reviewedProposal(production.metadataRegistry, conversation, plan.conversationId, plan.turnId);
       verifyPlan(plan, proposal, plan.conversationId, plan.turnId);
       if (proposal.native) {
         const result = await runNativeReview(native, {...staffActorFromRequest(req),previewReads:bindPreviewReads(req)}, plan.conversationId, plan.turnId, proposal.native, input.context,
             {planId: plan.id, expectedVersion: input.expectedPlanVersion, token: input.confirmationToken, humanChallenge:input.humanChallenge,
               browserSession: bindBrowserSession(req)});
         if (result.kind !== 'executed') throw freshProposal();
           const staffDelivery = takeStaffLinkDelivery(result.deliveryHandle);
           const ownerInvite = consumeOwnerInvite(result.deliveryHandle);
           const browserDelivery = deliverToBrowser(result.deliveryHandle,res);
            return res.set('Cache-Control', 'private, no-store').json({success: true, data: {plan: planDto(result.plan), result: result.result, accepted: true, executionStarted: Boolean(result.result), ...(staffDelivery && { staffDelivery }), ...(ownerInvite && {ownerInvite}), ...(browserDelivery && { browserDelivery })}});
       }
      const result = await service.confirmAndExecute(actor, { planId: req.params.planId, expectedVersion: input.expectedPlanVersion, token: input.confirmationToken, context: input.context });
      return res.json({ success: true, data: { plan: planDto(result.plan, Boolean(result.result)), result: result.result ?? null, accepted: true, executionStarted: Boolean(result.result) } });
    } catch (error) {
      if (!(error instanceof ExecutionPlanError) || error.code !== "PLAN_NOT_FOUND") return safeError(res, error);
      try {
        await compositeService.getPlan(scope(req), req.params.planId);
        return safeError(res, freshProposal()); // Composite records have no originating turn contract.
      } catch (compositeError) { return safeError(res, compositeError); }
    }
  };
  app.post("/api/assistant/plans/:planId/confirmations", ...guarded, confirm);
  // Retain the Stage 3 singular endpoint as a safe compatibility alias.
  app.post("/api/assistant/plans/:planId/confirmation", ...guarded, confirm);
}
