import { compareCustomerPrices, reconcileCustomerPrices } from "../operations/orderEntry";
import { shippingCarrierSchema } from '@shared/shippingCarrier';
import { previousProofGenerationRequest,runProofGenerationRequest } from "../services/proofGenerationRequest";
import { lockOrderProductionOverrideLines, productionOverrideRetryError, productionOverrideTiming } from "../services/orderProductionOverrideBoundary";
import { FulfillmentService } from "../services/fulfillment/service";
import { projectOrderShipmentTracking } from "../services/shipmentTrackingService";
import { OrderDeadlineValidationError } from "../services/orderDeadlineService";
import { dateOnlyDeadline, deadlineCalendarDate, orderDeadlineSchema, orderDeadlineStateSchema } from "@shared/orderDeadline";
import { canonicalPrepressOperations } from "../services/canonicalPrepressOperations";
import { orderWorkflowVersions, orderWorkflowStatuses, orderWorkflowTransitions } from '@shared/schema';
import { workflowStatusPillMappings } from '@shared/schema';
import { statusNotificationRulesSchema } from '@shared/statusNotifications';
import { workflowStatusPillAssignmentSourceSchema, workflowStatusPillTriggerSchema } from '@shared/orderStatusWorkflowAutomation';
import { lockOrderWorkflow } from '../services/orderWorkflowService';
import { recordOperationalDependency, withOperationalEventScope } from "../services/operationalDependencyEvents";
import { orderLifecycleDependencies } from "../services/orderOperationalDependencies";
import { lineWorkflowOperationalDependencies } from "../services/lineWorkflowOperationalDependencies";
import { getOrderCreditHold, projectOrderCreditHolds, overrideOrderProductionCredit } from "../services/orderCreditHoldService";
import { materialFamilyAssignmentService, MaterialFamilyAssignmentError } from "../services/materialFamilyAssignment.service";
import { materialFamilyLifecycleService, MaterialFamilyLifecycleError } from "../services/materialFamilyLifecycle.service";
import { materialMutationService, MaterialMutationError } from "../services/materialMutation.service";
import { materialFamilyCreationService } from "../services/materialFamilyCreation.service";
import { materialLookup } from '../services/inventory/materialLookup';
import { materialCreateDocument, familyFields, dimensionFields, familyForm, familyBatchOperation } from '../services/inventory/materialFamilyBatch';
import { normalizeMaterialPurchaseUnits } from '../services/inventory/materialPurchaseUnits';
import { prepareLineCreateRequest, readLineCreateResult, runLineCreateRequest } from "../services/lineCreateRequests";
import { registerBillingOwnershipRoutes } from './billingOwnership.routes';
import { registerOrderStatusPillCatalogRoutes } from "./orderStatusPillCatalog.routes";
import type { Express, Response } from "express";
import { db } from "../db";
import { canonicalOpenOrderBucketPredicate } from "../services/orderListBuckets";
import { parseOrderStatusPillIdsQuery } from "./helpers/orderStatusPillFilter";
import { DEFAULT_PRODUCTION_ROUTING_RULES } from "../services/productionMapService";
import {
    auditLogs,
    orders,
    orderAttachments,
    orderAuditLog,
    orderLineItems,
    lineItemFiles,
    assetLinks,
    assets,
    assetVariants,
    quoteAttachments,
    organizations,
    customers,
    products,
    pbv2TreeVersions,
    orderLineItemComponents,
    customerContacts,
    jobs,
    orderStatusPills,
    invoices,
    users,
    materials,
    materialFamilies,
    vendors,
    materialFamilyVariantDimensions,
    materialVariantValues,
    materialProductLinks,
    orderMaterialUsage,
    inventoryReservations,
    productionJobs,
    productionEvents,
    productionRunMembers,
    productionRuns,
    shipmentItems,
    pickupHandoffItems,
    fulfillmentChecklistItems,
    fulfillmentReadyQuantities,
    productTypes,
    insertOrderSchema,
    updateOrderSchema,
    insertOrderLineItemSchema,
    updateOrderLineItemSchema,
    insertMaterialSchema,
    updateMaterialSchema,
    insertMaterialReorderRequestSchema,
    type InsertOrder
} from "@shared/schema";
import { isPortalFileCategory, normalizePortalFileCategory } from "@shared/portalFileVisibility";
import { buildArtworkAllocationStatus, defaultNewProductionArtworkAllocation, reconcileStagedArtworkAllocations } from "@shared/artworkAllocation";
import { synchronizeFinalArtworkForLineQuantityChange } from "../services/canonicalArtworkAllocationService";
import { resolveProductMeasurement } from "@shared/productMeasurementMode";
import { eq, desc, asc, and, isNull, isNotNull, inArray, or, sql } from "drizzle-orm";
import { storage } from "../storage";
import { OrderDeletionProtectedError, OrderIdentityError, OrdersRepository } from "../storage/orders.repo";
import { resolveOrderCustomerContactIds } from "../services/orderCustomerResolutionService";
import { z } from "zod";
import { fromZodError } from "zod-validation-error";
import Papa from "papaparse";
import { calculateQuoteOrderTotals, getOrganizationTaxSettings, type LineItemInput } from "../quoteOrderPricing";
import { SupabaseStorageService, isSupabaseConfigured } from "../supabaseStorage";
import { ensureCustomerForUser } from "../db/syncUsersToCustomers";
import { registerManualFulfillmentStatus } from '../services/fulfillment/orderStaffActions';
import { existingTenantContext, portalContext, tenantContext, getPortalCustomer } from "../tenantContext";
import { recomputeOrderBillingStatus } from "../services/orderBillingService";
import { staffOperationsFor, staffActorFromRequest, StaffInputValidationError, StaffOperationError } from '../operations';
import { projectOrderLineConfiguration, projectOrderLinePage } from '../operations/orderConfiguredLineProjection';
import { buildOrderLineItemDuplicatePayload } from '@shared/orderLineItemDuplicatePayload';
import { resolveSavedLineItemOptionSelections } from '@shared/lineItemOptionSelections';
import { mergeArtworkSideIntentIntoSpecs } from '@shared/artworkSideAssignment';
import { quoteConversion, quoteConversionPreview, legacyQuoteConversion } from '../operations/quoteConversion';
import { fingerprint as artifactFingerprint, pureReadEvidence, scopedReadEvidence } from '../operations/readEvidence';
import { updateOrderArtifact, updateOrderVisibility } from '../operations/orderArtifactMetadata';
import { attachOriginal, attachOrderLink, linkOrderOriginal, scopedOrderKey } from '../operations/orderAttachmentOriginal';
import { removeOrderArtifact } from '../operations/orderArtifactRemoval';
import { unlinkOrderAsset, unlinkOrderLineAsset } from '../operations/orderAssetUnlink';
import { artworkSummary, orderArchive, attachJobFile, detachJobFile, jobFileList } from '../operations/orderArtifactJobs';
import { canAssignOrderLinePrinter, reviewOrderLinePrinter, saveOrderLinePrinterPlan } from '../services/orderLinePrinterService';
import { registerCurrentOrderStatus, orderDetail, orderDeadline, orderCancellationEligibility, orderDesignBilling, orderListNote, setOrderListNote, projectStaffOrder, orderListInput, orderListContract, orderDiagnostic, reorderOrderLines, orderUpsPayer, voidOrderComponent, editOrderMetadata } from '../operations/orders';
import { getInitialWorkflowState, transitionLineItemWorkflowState } from "../services/lineItemWorkflowService";
import { hasSavedLineProductChange, hasSavedLineRoutingChange, savedLineRequirementConflict } from "@shared/savedLineRouting";
import { lockWorkflowLines } from "../services/workflowMutationLock";
import { FulfillmentDashboardRepo } from "../services/fulfillment/repository";
import { completeProductionJobWorkflow, markOrderReadyForFulfillmentIfProductionComplete, updateProductionJobStatusWorkflow } from "./productionJobs.routes";
import {
    isOrderShortcutCompletableProductionStation,
    listOrderProductionPrerequisitesToBypass,
    missingOwnerRepairState,
    requiresCanonicalProductionCompletion,
} from "../services/orderProductionCompletionPolicy";
import { ACTIVE_PRODUCTION_RUN_STATUSES } from "@shared/productionRunLifecycle";
import { appendEvent } from "../productionHelpers";
import { routeLineItemToProduction } from "../services/productionRoutingService";
import { resolvePostPrepressProductionRoute } from "../services/productionRoutingResolver";
import { routeEligibleOrderLineItems } from "../services/orderSaveRoutingService";
import { isOrderDueFilter } from "../services/orderDueDateService";
import { readOrderPage } from "../services/orders/readOrderPage";
import * as orderNotes from '../operations/orderNotes';
import { findActiveJobForLineItem } from "../services/productionOwnership";
import { stageProductionJobOperationalDependencies } from '../services/productionOperationalDependencies';
import { listProductionExecutionConflicts } from "../services/productionBypassConflictService";
import { inspectProductionBypassConflict, reconcileProductionBypassConflict } from "../services/productionBypassReconciliationService";
import { autoSyncCanonicalProofForLineItem, reconcileLineItemProofGateRelease } from "../services/proofingService";
import { materializeLineItemDesignSnapshot } from "../services/designLineItemSnapshot";
import { productDesignConfigRepository } from "../storage/productDesignConfig.repo";
import { pbv2ToChildItemProposals, pbv2ToMaterialEffects, pbv2ToPricingAddons, pbv2ToRuntimeSelectionContext } from "@shared/pbv2/pricingAdapter";
import { enrichRollLinearFootMaterialEffects } from "@shared/pbv2/rollMaterialEffects";
import { extractFormulaVariables, parseFormulaBoolean } from "@shared/pbv2/formulaHelpers";
import { computePbv2InputSignature } from "@shared/pbv2/pbv2InputSignature";
import { pickPbv2EnvExtras } from "@shared/pbv2/pbv2InputSignature";
import type { OptionRuntimeSelectionContext } from "@shared/optionTreeV2";
import { selectPbv2TreeVersionIdForEvaluation } from "../lib/pbv2OverrideConfig";
import { assignEffectIndexFallback, buildOrderLineItemComponentUpsertValues } from "../lib/pbv2ComponentUpsert";
import { assertPbv2TreeVersionNotDraft } from "../lib/pbv2TreeVersionGuards";
import { normalizePbv2DiffComponent, pbv2DiffComponents } from "@shared/pbv2/pbv2ComponentDiff";
import { buildOrderPbv2Rollup } from "@shared/pbv2/pbv2OrderRollup";
import { buildPbv2OrderRollupResponse } from "../lib/pbv2OrderRollupResponse";
import {
    buildInventoryReservationsFromRollup,
    buildInventoryRollup,
    diffReservationsForInsert,
} from "../lib/pbv2InventoryReservations";
import {
    getInventoryReservationsGate,
    resolveInventoryPolicyFromOrgPreferences,
} from "@shared/inventoryPolicy";
import {
    buildProofApprovalManualOverrideAuditEvent,
    resolveLineItemProofApprovalRequirement,
    resolveProofApprovalLockEnabledFromOrgPreferences,
    resolveProofingPolicyFromOrgPreferences,
} from "@shared/proofApprovalLock";
import {
    buildOrderCreationFingerprint,
    extractOrderCreationIdempotencyKey,
    orderCreationIdempotencyStore,
} from "./helpers/orderCreationIdempotency.helpers";
import { getClientBooleanOverride } from "../lib/clientBooleanOverride";
import { getOrderTravelerSource } from "../services/orderTravelerSourceService";
import { registerOrderDocumentReads } from '../operations/orderDocuments';
import {
    mergePricingIntoSpecsJson,
    resolvePersistedLineItemPricing,
    enrichLineItemWithEffectivePricing,
    projectOrderLineEditSnapshot,
    getPersistedBaseCalculatedTotalCents,
    haveLineItemPricingDriversChanged,
} from "../lib/lineItemPricingPersistence";
import { convertReservationInputToBaseQty } from "@shared/uomConversions";
import {
    createRequestLogOnce,
    enrichAttachmentWithUrls,
    normalizeObjectKeyForDb,
    resolveOriginalFileAccess,
    scheduleSupabaseObjectSelfCheck,
    tryExtractSupabaseObjectKeyFromUrl
} from "../lib/supabaseObjectHelpers";
import type { FileRole, FileSide } from "../lib/supabaseObjectHelpers";
import {
    createManualReservation,
    deleteManualReservation,
    getManualReservationById,
    listManualReservationsForOrder,
} from "../lib/manualInventoryReservationsRepo";
import { createLineItemFileRecord } from "../services/lineItemFileRecordService";
import { canonicalArtworkWriteService } from "../services/artwork/CanonicalArtworkWriteService";
import { lineItemArtworkReadResolver } from "../services/artwork/LineItemArtworkReadResolver";
import {
    assertStage18PDevFixtureAccess,
    isStage18PDevFixtureCustomer,
} from "../lib/stage18pDevFixtureAccess";
import {
    getOrderWorkflow,
    publishOrderWorkflowDraft,
    upsertOrderWorkflowDraft,
    updateOrderWorkflowStatus,
} from "../services/orderWorkflowService";
import { cancelOrder, OrderCancellationError } from "../services/orderCancellationService";
import { createRedoOrderSchema, redoOrderValidationMessages, redoOrderPreviewSchema } from "@shared/orderRedo";
import { OrderDuplicationError } from "../services/orderDuplicationService";
import { createReplacement, deleteCommercialOrder, duplicateCommercialOrder, nativeCopyActor, previewReplacement } from '../operations/orderCopyDeletion';
import { orderQuoteCopy } from '../operations/orderQuoteCopy';
import { canDuplicateOrderAsQuote } from '../services/orderQuoteCopyService';
import { reconcileOrderAutoClose, reconcileOrderAutoCloseFailSoft } from "../services/orderAutoCloseService";
import { assessOrderOperationalCompletion } from "../services/orderCompletionPolicy";
import { cancelOrderRequestSchema } from "@shared/orderCancellation";
import { isCanceledOrder } from "@shared/operationalState";
import { isLineItemCommerciallyEditable, isOrderCommerciallyEditable } from "@shared/orderCommercialEditability";
import { hasAdminOrOwnerOperationalRole, hasOwnerOnlyAdminToolsRole } from "@shared/roleAccess";
import { assertValidParentLink } from "../services/lineItemParentLinking";
import { isCommerciallyRemovedLine, parentBundlePricingUpdate } from "../services/lineItemBundles";
import { storageApplicationService } from "../services/storage/StorageApplicationService";
import { canonicalFileReadResolver } from "../services/storage/CanonicalFileReadResolver";
import { deleteStoredObjectKeysIfUnreferenced } from "../services/storage/storageReferenceGuard";
import { fileDerivativeRepository } from "../storage/fileDerivative.repo";
import { materialReorderReceiveSchema, registerInventoryOperations, toPublicMaterial } from '../operations/inventory';
import { boundedStaffDocument } from '../operations/boundedStaffDocument';
import { InventoryRepository } from '../storage/inventory.repo';
import { materialSourceInput, readMaterialCsv, stageMaterialCsv } from '../services/materialCsvSource';
import { addQty6dp, normalizeQty6dp } from '../lib/manualInventoryReservationsRepo';
import { defineStaffProtected as inventoryWrite, defineStaffRead, staffOperationsFor as inventoryOperationsFor, staffActorFromRequest as inventoryActor, StaffOperationError as InventoryOperationError } from '../operations';
import {
    collectLineItemProductionMaterialIds,
    resolveLineItemMaterialDisplayLabel,
} from "./flatStockNesting.shared";
import { generatePackingSlipHtmlForOrder } from "../services/packingSlipService";
import { getFileUploadNamingPolicy } from "../prepressFileService";
import { uniqueOrderViewerFilesByFileRecordId, withOrderOriginalArtworkDisplayFilename } from "../services/originalArtworkFiles";
import { generateOrderPdfBytes } from "../lib/orderPdf";
import { shouldAutoScheduleCreatedOrderLineItem } from "../services/orderLineItemCreationPolicy";
import { assignPromotedCustomerUpload, CustomerUploadReviewError, designateCustomerUploadArtworkSide, promoteCustomerUpload, reviewCustomerUpload, selectAssignedCustomerUploadForArtwork, selectCustomerUploadPrimaryArtworkCandidate } from "../services/customerUploadReview.service";
import { duplicateMaterial, prepareDuplicateMaterial, DuplicateMaterialError } from "../services/materialDuplicationService";
import { createHash, randomUUID } from 'node:crypto';
import { orderEntryChoices, orderEntryInput, pricedOrderEntry, investigateOrderEntry,previousOrderEntry } from '../operations/orderEntry';
import { reopenStaffOrder, cancelStaffOrder, closeStaffOrder } from '../operations/orders';
import { orderPayerHandoff } from '../operations/orders';
import { commercialFields,orderCommercialHeaderOperation } from '../operations/orderCommercialHeader';
import { defineStaffProtected, type StaffOperationActor, type StaffOperationTransaction } from '../operations';
import { afterOperationalCommit } from '../services/operationalDependencyEvents';
import { normalizeOrderSaveRoutingMode } from '@shared/orderSaveRouting';
import { wakeStaffRecovery } from '../services/staffRecoveryWorkers';
import { enqueueOrderCreateEffects, planOrderCreateEffects, drainOrderCreateEffects, recoverPendingOrderEffects, ORDER_EFFECT_RETRY_MS, type CreateScope } from '../services/orders/orderCreateEffects';
import { readChatOrderArtwork, type ReviewedChatArtwork } from '../services/orders/chatOrderArtwork';
import { canonicalOrderOperations } from "../services/orders/canonicalOrderOperations";
import { loadOrderIdentifierPolicy, OrderIdentifierRequiredError, requireOrderIdentifiers } from '../services/orders/orderIntakePolicy';
import { orderIdentifierPolicyFromSettings } from '@shared/orderIntakePolicy';
import { runDirectOrderCreateFollowUp, type OrderWithFollowUp } from "../services/orders/directOrderCreateFollowUp";
import {
    markStaffOrderCreateFollowUpVerified,
    prepareStaffOrderCreateRequest,
    readStaffOrderCreateReceipt,
    recoverStaffOrderCreateResult,
    runStaffOrderCreateRequest,
} from "../services/orders/staffOrderCreateRequests";
import { validateDirectOrderDiscount } from "../services/orders/directOrderDiscount";
import { mergeOrderHeaderWithCustomerSnapshot, normalizeOrderPatchFulfillmentMethod, normalizeOrderPatchShipping } from "../services/orders/orderHeaderUpdatePolicy";
import { classifyTerminalOrderPatch } from "@shared/terminalOrderEditPolicy";
import { canOverrideCustomerCredit, CustomerCreditPolicyError } from "../services/customerCreditPolicyService";
import { canonicalFulfillmentOperations } from "../services/fulfillment/canonicalFulfillmentOperations";
import { parseUpsPayerInput } from "../services/ups/upsPayers";
import { FulfillmentHttpError } from "../services/fulfillment/types";
import { recalculateEditableOrderFinancials, recalculateEditableOrderFinancialsInTransaction } from "../services/orders/orderTaxCalculationService";
import { reconcileParentOrderForHistoricalProductionOverride } from "../services/orderHistoricalProductionOverrideService";

// Helper function to get userId from request user object
function getUserId(user: any): string | undefined {
  return user?.claims?.sub || user?.id;
}

function normalizeLinkedProductIds(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return Array.from(new Set(value.map((id) => String(id || "").trim()).filter(Boolean)));
}

function buildMaterialLinkWarning(ignoredProductIds: string[]) {
    if (ignoredProductIds.length === 0) return null;
    return {
        code: "MATERIAL_PRODUCT_LINKS_IGNORED",
        message: "Some linked products were inactive, invalid, or unavailable in this organization.",
        productIds: ignoredProductIds,
    };
}

// Retired material sell-price fields remain stored only as compatibility debt.
// Material APIs deliberately do not expose or update them; PBV2 owns sell pricing.
function toOperationalMaterialConfig(material: any) {
    return toPublicMaterial(material);
}

// Helper to get organizationId from request (matches server/routes.ts behavior)
function getRequestOrganizationId(req: any): string | undefined {
    return req.organizationId || req.headers['x-organization-id'] as string;
}

const portalAttachmentVisibilitySchema = z.object({
    customerVisible: z.boolean(),
    portalFileCategory: z.string().trim().optional().nullable(),
    portalDisplayName: z.string().trim().max(500).optional().nullable(),
    portalDescription: z.string().trim().max(2000).optional().nullable(),
});

const customerUploadReviewSchema = z.object({
    status: z.enum(["accepted", "rejected"]),
    reviewNote: z.string().trim().max(2000).optional().nullable(),
});

const customerUploadPromotionSchema = z.object({
    promotion: z.enum(["reference", "artwork"]),
    confirmPromotion: z.literal(true),
});

const customerUploadAssignmentSchema = z.object({
    targetOrderId: z.string().trim().min(1),
    targetLineItemId: z.string().trim().min(1),
    assignmentType: z.literal("reference_for_line_item"),
    assignmentNote: z.string().trim().max(2000).optional().nullable(),
    confirmAssignment: z.literal(true),
});

const customerUploadArtworkSelectionSchema = z.object({
    targetOrderId: z.string().trim().min(1),
    targetLineItemId: z.string().trim().min(1),
    artworkSelectionType: z.literal("artwork_side_intake"),
    artworkSelectionNote: z.string().trim().max(2000).optional().nullable(),
    confirmArtworkSelection: z.literal(true),
});

const customerUploadArtworkSideDesignationSchema = z.object({
    targetOrderId: z.string().trim().min(1),
    targetLineItemId: z.string().trim().min(1),
    side: z.enum(["front", "back", "both"]),
    designationNote: z.string().trim().max(2000).optional().nullable(),
    confirmArtworkSideDesignation: z.literal(true),
});

const customerUploadPrimaryArtworkCandidateSchema = z.object({
    targetOrderId: z.string().trim().min(1),
    targetLineItemId: z.string().trim().min(1),
    side: z.enum(["front", "back", "both"]),
    candidateNote: z.string().trim().max(2000).optional().nullable(),
    confirmPrimaryArtworkCandidate: z.literal(true),
});

const completeProductionRequestSchema = z.object({
    expectedPreviewToken: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    confirmBypass: z.literal(true).optional(),
    confirmProductionBootstrap: z.literal(true).optional(),
    closeJobOverride: z.literal(true).optional(),
    sourceInvoiceId: z.string().uuid().optional(),
    reconciliationReason: z.enum(['historical_backlog_cleanup', 'completed_outside_printershero', 'other']).optional(),
    reconciliationNote: z.string().trim().max(500).optional(),
}).strict();

const historicalFulfillmentReconciliationSchema = z.object({
    expectedPreviewToken: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    reason: z.enum(['historical_backlog_cleanup', 'completed_outside_printershero', 'other']),
    note: z.string().trim().max(500).optional(),
    sourceInvoiceId: z.string().uuid().optional(),
}).strict().superRefine((value, context) => {
    if (value.reason === 'other' && !value.note) {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ['note'], message: 'A short note is required when selecting Other.' });
    }
});

const stage18PDevUploadFixturesSchema = z.object({
    confirmDevFixtureCreation: z.literal(true),
});

const stage18PDevFixtureUploadDefinitions = [
    { key: "front_candidate_a", fileName: "DEV TEST ONLY - Stage 18P - Front Candidate A.png", stage: "pending" },
    { key: "front_candidate_b", fileName: "DEV TEST ONLY - Stage 18P - Front Candidate B.png", stage: "pending" },
    { key: "back_candidate", fileName: "DEV TEST ONLY - Stage 18P - Back Candidate.png", stage: "pending" },
    { key: "both_candidate", fileName: "DEV TEST ONLY - Stage 18P - Both Candidate.png", stage: "pending" },
    { key: "negative_pending", fileName: "DEV TEST ONLY - Stage 18P - Negative Pending.png", stage: "pending" },
    { key: "rejected", fileName: "DEV TEST ONLY - Stage 18P - Rejected Upload.png", stage: "rejected" },
    { key: "accepted_only", fileName: "DEV TEST ONLY - Stage 18P - Accepted Only.png", stage: "accepted" },
    { key: "promoted_unassigned", fileName: "DEV TEST ONLY - Stage 18P - Promoted Unassigned.png", stage: "promoted" },
    { key: "assigned_not_intake", fileName: "DEV TEST ONLY - Stage 18P - Assigned Not Intake.png", stage: "assigned" },
    { key: "intake_side_na", fileName: "DEV TEST ONLY - Stage 18P - Intake Side NA.png", stage: "intake" },
    { key: "operational_primary", fileName: "DEV TEST ONLY - Stage 18P - Operational Primary Denial.png", stage: "operational_primary" },
] as const;

// A harmless 1×1 PNG. It is intentionally embedded so DEV fixture setup does
// not need browser file-selection or any customer-supplied artwork.
const stage18PDevFixturePng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL7QgAAAABJRU5ErkJggg==",
    "base64",
);

function assertInternalStaffUser(req: any, res: any): boolean {
    if (req.user?.role === "customer" || !req.orgRole) {
        res.status(403).json({ error: "Access denied" });
        return false;
    }
    return true;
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

function normalizePortalVisibilityPatch(input: z.infer<typeof portalAttachmentVisibilitySchema>) {
    const category = input.customerVisible
        ? normalizePortalFileCategory(input.portalFileCategory)
        : input.portalFileCategory && isPortalFileCategory(input.portalFileCategory)
            ? input.portalFileCategory
            : null;

    return {
        customerVisible: input.customerVisible,
        portalFileCategory: category,
        portalDisplayName: input.portalDisplayName || null,
        portalDescription: input.portalDescription || null,
    };
}

const manualInventoryAdjustmentSchema = z.object({
    adjustmentMode: z.enum(["set_quantity", "add_quantity", "subtract_quantity"]),
    quantity: z.coerce.number(),
    reason: z.enum(["damage", "miscount", "scrap", "correction", "received_outside_reorder", "other"]),
    otherReason: z.string().trim().optional(),
    notes: z.string().trim().optional(),
}).superRefine((value, ctx) => {
    if (!Number.isFinite(value.quantity)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["quantity"], message: "Quantity must be numeric" });
    }
    if ((value.adjustmentMode === "add_quantity" || value.adjustmentMode === "subtract_quantity") && value.quantity <= 0) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["quantity"], message: "Quantity must be greater than zero" });
    }
    if (value.adjustmentMode === "set_quantity" && value.quantity < 0) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["quantity"], message: "Quantity cannot be negative" });
    }
    if (value.reason === "other" && !value.otherReason?.trim()) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["otherReason"], message: "Other reason is required" });
    }
});

async function recomputeOrderTotalsFromPersistedLineItems(orderId: string, organizationId: string, actorUserId?: string | null) {
    return recalculateEditableOrderFinancials({ organizationId, orderId, actorUserId: actorUserId ?? null });
}

async function recalculateOrderBundleParent(parentLineItemId: string, executor: any = db) {
    const [parent] = await executor.select().from(orderLineItems).where(eq(orderLineItems.id, parentLineItemId)).limit(1);
    if (!parent || parent.lineItemRole !== "parent") return null;
    const children = await executor.select().from(orderLineItems).where(eq(orderLineItems.parentLineItemId, parent.id));
    const pricing = parentBundlePricingUpdate(parent as any, children as any);
    const [updated] = await executor.update(orderLineItems).set({
        childCalculatedTotalCents: pricing.childCalculatedTotalCents,
        unitPrice: pricing.unitPrice.toFixed(2), totalPrice: pricing.totalPrice.toFixed(2), updatedAt: new Date(),
    }).where(eq(orderLineItems.id, parent.id)).returning();
    return updated ?? null;
}

const productionLineItemStatusRuleSchema = z
    .object({
        id: z.string().optional().nullable(),
        // Back-compat (older drafts)
        key: z.string().optional().nullable(),
        label: z.string().min(1),
        color: z.string().optional().nullable(),
        sendToProduction: z.boolean().optional().default(false),
        stationKey: z.string().optional().nullable(),
        stepKey: z.string().optional().nullable(),
        // Back-compat (older drafts)
        defaultStepKey: z.string().optional().nullable(),
        sortOrder: z.number().int().optional().nullable(),
    })
    .strict();

async function resolveEffectiveLineItemRouting(args: {
    organizationId: string;
    productId: string;
    requestedRequiresDesign?: boolean | null;
    requestedRequiresPrepress?: boolean | null;
    requestedRequiresProofApproval?: boolean | null;
    designDefaultRequiresDesign?: boolean | null;
    explicitStaffProofRequest?: boolean;
}) {
    const [org] = await db
        .select({
            prepressDefaultEnabled: organizations.prepressDefaultEnabled,
            settings: organizations.settings,
        })
        .from(organizations)
        .where(eq(organizations.id, args.organizationId))
        .limit(1);

    const [productRow] = await db
        .select({
            requiresPrepressOverride: productTypes.requiresPrepressOverride,
            requiresProofApproval: products.requiresProofApproval,
            workflowIntent: products.workflowIntent,
        })
        .from(products)
        .leftJoin(productTypes, eq(products.productTypeId, productTypes.id))
        .where(eq(products.id, args.productId))
        .limit(1);

    const fulfillmentOrService = productRow?.workflowIntent === "fulfillment_only" || productRow?.workflowIntent === "service_fee";
    const requiresDesign = typeof args.requestedRequiresDesign === "boolean"
        ? args.requestedRequiresDesign
        : fulfillmentOrService ? false : args.designDefaultRequiresDesign === true;
    const requiresPrepress = typeof args.requestedRequiresPrepress === "boolean"
        ? args.requestedRequiresPrepress
        : fulfillmentOrService ? false : productRow?.requiresPrepressOverride ?? org?.prepressDefaultEnabled ?? true;
    const proofApproval = resolveLineItemProofApprovalRequirement({
        productRequiresProofApproval: Boolean(productRow?.requiresProofApproval),
        requestedRequiresProofApproval: args.requestedRequiresProofApproval,
        explicitStaffProofRequest: args.explicitStaffProofRequest,
        proofApprovalLockEnabled: resolveProofApprovalLockEnabledFromOrgPreferences((org?.settings as any)?.preferences),
        proofingPolicy: resolveProofingPolicyFromOrgPreferences((org?.settings as any)?.preferences),
    });
    const requiresProofApproval = fulfillmentOrService && typeof args.requestedRequiresProofApproval !== "boolean"
        ? false
        : proofApproval.requiresProofApproval;

    return {
        requiresDesign,
        requiresPrepress,
        requiresProofApproval,
        proofApprovalManualOverride: proofApproval.manualOverride,
        isServiceFee: productRow?.workflowIntent === "service_fee",
        workflowState: getInitialWorkflowState({ requiresDesign, requiresPrepress, requiresProofApproval }),
    };
}

export const ROUTING_EDIT_INTAKE_SAFE_STATES = [
    "new",
    "needs_design",
    "ready_for_prepress",
    "ready_for_production",
    "in_design",
    "awaiting_proof_approval",
    "in_prepress",
    "in_production",
    "on_hold",
] as const;

const LINE_ITEM_EDIT_LOCKED_STATES = new Set(["canceled", "cancelled", "void", "voided"]);
const LINE_ITEM_ROUTING_LOCKED_STATES = new Set(["completed", "complete", "canceled", "cancelled", "void", "voided"]);
const ACTIVE_LINE_ITEM_EDIT_WARNING_STATES = new Set([
    "ready_for_prepress",
    "in_prepress",
    "ready_for_production",
    "in_production",
    "awaiting_proof_approval",
    "in_design",
    "on_hold",
]);

export function canEditLineItemRouting(args: {
    workflowState?: string | null;
    hasActiveJob: boolean;
    hasHistoricalDependencies?: boolean;
}): boolean {
    const currentWorkflowState = String(args.workflowState || "new").trim().toLowerCase();
    // Product/routing changes can create a new physical obligation. Completed
    // work must be replaced, not silently treated as never produced.
    if (["completed", "complete"].includes(currentWorkflowState)) {
        return !args.hasHistoricalDependencies;
    }
    return !LINE_ITEM_ROUTING_LOCKED_STATES.has(currentWorkflowState);
}

async function getLineItemHistoricalDependencyTypes(tx: any, input: { organizationId: string; lineItemId: string }) {
    const { organizationId, lineItemId } = input;
    const probes = await Promise.all([
        tx.select({ id: productionJobs.id }).from(productionJobs).where(and(eq(productionJobs.organizationId, organizationId), eq(productionJobs.lineItemId, lineItemId))).limit(1),
        tx.select({ id: productionEvents.id }).from(productionEvents).where(and(eq(productionEvents.organizationId, organizationId), eq(productionEvents.orderLineItemId, lineItemId))).limit(1),
        tx.select({ id: productionRunMembers.id }).from(productionRunMembers).where(and(eq(productionRunMembers.organizationId, organizationId), eq(productionRunMembers.orderLineItemId, lineItemId))).limit(1),
        tx.select({ id: orderMaterialUsage.id }).from(orderMaterialUsage).where(eq(orderMaterialUsage.orderLineItemId, lineItemId)).limit(1),
        tx.select({ id: shipmentItems.id }).from(shipmentItems).where(and(eq(shipmentItems.organizationId, organizationId), eq(shipmentItems.orderLineItemId, lineItemId))).limit(1),
        tx.select({ id: pickupHandoffItems.id }).from(pickupHandoffItems).where(and(eq(pickupHandoffItems.organizationId, organizationId), eq(pickupHandoffItems.orderLineItemId, lineItemId))).limit(1),
        tx.select({ id: fulfillmentChecklistItems.id }).from(fulfillmentChecklistItems).where(and(eq(fulfillmentChecklistItems.organizationId, organizationId), eq(fulfillmentChecklistItems.lineItemId, lineItemId))).limit(1),
        tx.select({ id: fulfillmentReadyQuantities.id }).from(fulfillmentReadyQuantities).where(and(eq(fulfillmentReadyQuantities.organizationId, organizationId), eq(fulfillmentReadyQuantities.orderLineItemId, lineItemId))).limit(1),
        tx.select({ id: lineItemFiles.id }).from(lineItemFiles).where(and(eq(lineItemFiles.organizationId, organizationId), eq(lineItemFiles.lineItemId, lineItemId))).limit(1),
        tx.select({ id: assetLinks.id }).from(assetLinks).where(and(eq(assetLinks.organizationId, organizationId), eq(assetLinks.parentType, "order_line_item"), eq(assetLinks.parentId, lineItemId))).limit(1),
    ]);
    return ["production_job", "production_event", "production_run", "material_usage", "shipment", "pickup_handoff", "fulfillment_checklist", "fulfillment_ready_quantity", "line_item_file", "artwork_asset"]
        .filter((type, index) => probes[index].length > 0);
}

function completedLineItemReplacementRequiredError(input: {
    lineItemId: string;
    historicalDependencyTypes: string[];
    activeJob?: { id: string; stationKey: string; stepKey: string; status: string } | null;
}) {
    return Object.assign(
        new Error("This completed line has production or fulfillment history. Choose Record Correction only when TitanOS is wrong, or create additional/replacement work when the physical requirement changed."),
        {
            statusCode: 409,
            code: "COMPLETED_LINE_ITEM_REPLACEMENT_REQUIRED",
            details: {
                lineItemId: input.lineItemId,
                historicalDependencyTypes: input.historicalDependencyTypes,
                correctionAllowed: true,
                activeJob: input.activeJob ?? null,
            },
        },
    );
}

function activeWorkflowRemoveBlockedError(input: {
    lineItemId: string;
    activeJob: { id: string; stationKey: string; stepKey: string; status: string };
}) {
    return Object.assign(
        new Error("This line item is in active production. Confirm corrective removal to cancel its unnecessary workflow and remove it from commercial totals."),
        {
            statusCode: 409,
            code: "LINE_ITEM_ACTIVE_WORKFLOW_REMOVE_BLOCKED",
            details: {
                lineItemId: input.lineItemId,
                activeJob: input.activeJob,
                correctiveRemovalAllowed: true,
            },
        },
    );
}

const productionLineItemStatusRulesSchema = z.array(productionLineItemStatusRuleSchema);

const workflowStatusInputSchema = z
    .object({
        key: z.string().min(1),
        label: z.string().min(1),
        category: z.enum(["new", "active", "ready", "completed", "canceled", "on_hold"]),
        color: z.string().optional().nullable(),
        sortOrder: z.number().int().optional(),
        isDefaultForNew: z.boolean().optional(),
        isActive: z.boolean().optional(),
    })
    .strict();

const workflowDraftPayloadSchema = z
    .object({
        name: z.string().min(1).max(120).optional(),
        statuses: z.array(workflowStatusInputSchema).min(1).optional(),
    })
    .strict();

const SYSTEM_DEFAULT_LINE_ITEM_STATUS_RULES = () => DEFAULT_PRODUCTION_ROUTING_RULES.map((rule) => ({ ...rule }));

async function loadProductionLineItemStatusRulesForOrganization(organizationId: string) {
    const [org] = await db
        .select({ settings: organizations.settings })
        .from(organizations)
        .where(eq(organizations.id, organizationId))
        .limit(1);

    const settings = (org?.settings as any) ?? {};
    const raw = settings?.preferences?.production?.lineItemStatuses;

    if (raw == null) {
        return { source: 'missing' as const, rules: SYSTEM_DEFAULT_LINE_ITEM_STATUS_RULES() };
    }

    const parsed = productionLineItemStatusRulesSchema.safeParse(raw);
    if (!parsed.success) {
        return { source: 'invalid' as const, rules: SYSTEM_DEFAULT_LINE_ITEM_STATUS_RULES() };
    }

    if (parsed.data.length === 0) {
        return { source: 'empty' as const, rules: SYSTEM_DEFAULT_LINE_ITEM_STATUS_RULES() };
    }

    const rules = parsed.data
        .map((r) => ({
            ...r,
            id: String((r as any).id ?? (r as any).key ?? '').trim(),
            stepKey: (r as any).stepKey ?? (r as any).defaultStepKey ?? null,
        }))
        .filter((r) => !!r.id);

    return { source: 'org' as const, rules };
}

async function loadInventoryPolicyForOrg(organizationId: string, executor: typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0] = db) {
    const [org] = await executor
        .select({ settings: organizations.settings })
        .from(organizations)
        .where(eq(organizations.id, organizationId))
        .limit(1);

    const prefs = (org?.settings as any)?.preferences;
    return resolveInventoryPolicyFromOrgPreferences(prefs);
}

async function requireInventoryReservationsNotOff(req: any, res: any) {
    const organizationId = getRequestOrganizationId(req);
    if (!organizationId) {
        res.status(500).json({ message: "Missing organization context" });
        return null;
    }

    const policy = await loadInventoryPolicyForOrg(organizationId);
    const gate = getInventoryReservationsGate(policy);
    if (!gate.allowed) {
        res.status(gate.status).json(gate.body);
        return null;
    }

    return policy;
}

type Pbv2OrderLineItemSnapshot = {
    treeVersionId: string;
    evaluatedAt: string;
    pbv2InputSignature: string;
    explicitSelections: Record<string, unknown>;
    env: Record<string, unknown>;
    runtimeSelectionContext: OptionRuntimeSelectionContext;
    pricing: { addOnCents: number; breakdown: any[] };
    materials: any[];
    materialWarnings?: any[];
    childItems: any[];
};

type Pbv2ChildItemProposalWithIndex = {
    kind: 'inlineSku' | 'productRef';
    title: string;
    skuRef?: string;
    childProductId?: string;
    qty: number;
    unitPriceCents?: number;
    amountCents?: number;
    invoiceVisibility: 'hidden' | 'rollup' | 'separateLine';
    sourceNodeId: string;
    effectIndex: number;
};

function asRecordOrEmpty(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return value as Record<string, unknown>;
}

function numOrUndef(value: unknown): number | undefined {
    if (value == null) return undefined;
    const n = typeof value === 'number' ? value : Number(String(value));
    return Number.isFinite(n) ? n : undefined;
}

async function evaluatePbv2SnapshotForProduct(args: {
    organizationId: string;
    productId: string;
    explicitSelections: Record<string, unknown>;
    env: Record<string, unknown>;
    pricingContext?: { customerTier?: 'default' | 'wholesale' | 'retail' };
    context?: 'persist' | 'recompute';
}): Promise<{ treeVersionId: string; snapshotJson: Pbv2OrderLineItemSnapshot } | null> {
    const { organizationId, productId, explicitSelections, env } = args;
    const context = args.context ?? 'persist';

    const [product] = await db
        .select({ id: products.id, pbv2ActiveTreeVersionId: products.pbv2ActiveTreeVersionId, pricingProfileConfig: products.pricingProfileConfig })
        .from(products)
        .where(and(eq(products.organizationId, organizationId), eq(products.id, productId)))
        .limit(1);

    if (!product?.pbv2ActiveTreeVersionId) return null;

    const treeVersionIdToUse = selectPbv2TreeVersionIdForEvaluation({
        activeTreeVersionId: product.pbv2ActiveTreeVersionId,
        pricingProfileConfig: (product as any).pricingProfileConfig,
    });
    if (!treeVersionIdToUse) return null;

    const [treeVersion] = await db
        .select({ id: pbv2TreeVersions.id, status: pbv2TreeVersions.status, treeJson: pbv2TreeVersions.treeJson })
        .from(pbv2TreeVersions)
        .where(and(eq(pbv2TreeVersions.organizationId, organizationId), eq(pbv2TreeVersions.id, treeVersionIdToUse)))
        .limit(1);

    if (!treeVersion) throw new Error("PBV2 tree version not found");
    assertPbv2TreeVersionNotDraft(treeVersion.status, context);

    const evaluatedAt = new Date().toISOString();

    let pricing;
    let materialEffects;
    let childItems;
    try {
        const pricingRes = pbv2ToPricingAddons(treeVersion.treeJson as any, explicitSelections, env as any, {
            pricingContext: args.pricingContext,
        });
        const runtimeSelectionContext = pbv2ToRuntimeSelectionContext(treeVersion.treeJson as any, explicitSelections, env as any);
        const materialsRes = pbv2ToMaterialEffects(treeVersion.treeJson as any, explicitSelections, env as any);
        const materialIds = Array.from(new Set(
            (materialsRes.materials ?? [])
                .map((material: any) => String(material?.skuRef || "").trim())
                .filter(Boolean),
        ));
        const materialRows = materialIds.length > 0
            ? await db
                .select({
                    id: materials.id,
                    name: materials.name,
                    materialForm: materials.materialForm,
                    inventoryUnit: materials.inventoryUnit,
                    consumptionUnit: materials.consumptionUnit,
                    width: materials.width,
                    edgeWasteInPerSide: materials.edgeWasteInPerSide,
                })
                .from(materials)
                .where(and(eq(materials.organizationId, organizationId), inArray(materials.id, materialIds)))
            : [];
        const treeMeta = (treeVersion.treeJson as any)?.meta && typeof (treeVersion.treeJson as any).meta === "object"
            ? (treeVersion.treeJson as any).meta
            : {};
        const pricingProfileConfig = product.pricingProfileConfig && typeof product.pricingProfileConfig === "object"
            ? product.pricingProfileConfig as Record<string, unknown>
            : {};
        const formulaVariables = {
            ...extractFormulaVariables({ variables: (pricingProfileConfig as any).variables }),
            ...extractFormulaVariables({ variables: (pricingProfileConfig as any).formulaVariables }),
            ...extractFormulaVariables({ variables: (treeMeta as any).variables }),
            ...extractFormulaVariables({ variables: (treeMeta as any).formulaVariables }),
            ...extractFormulaVariables({ variables: (treeMeta as any).pricingFormulaVariables }),
        };
        const allowRotation = Object.prototype.hasOwnProperty.call(formulaVariables, "allow_rotation")
            ? parseFormulaBoolean((formulaVariables as any).allow_rotation)
            : false;
        const enrichedMaterials = enrichRollLinearFootMaterialEffects({
            effects: materialsRes.materials,
            materials: materialRows,
            env,
            formulaVariables,
            allowRotation,
        });
        const childItemsRes = pbv2ToChildItemProposals(treeVersion.treeJson as any, explicitSelections, env as any);
        materialEffects = enrichedMaterials.effects;
        childItems = childItemsRes.childItems;
        pricing = { addOnCents: pricingRes.addOnCents, breakdown: pricingRes.breakdown };
        const snapshotJson: Pbv2OrderLineItemSnapshot = {
            treeVersionId: String(treeVersion.id),
            evaluatedAt,
            pbv2InputSignature: await computePbv2InputSignature({
                treeVersionId: String(treeVersion.id),
                explicitSelections,
                env,
            }),
            explicitSelections,
            env,
            runtimeSelectionContext,
            pricing,
            materials: materialEffects,
            materialWarnings: enrichedMaterials.warnings,
            childItems,
        };

        return { treeVersionId: String(treeVersion.id), snapshotJson };
    } catch (e: any) {
        const err: any = new Error(e?.message || 'PBV2 evaluation failed');
        err.statusCode = 400;
        throw err;
    }
}

function toChildItemProposalsWithIndexFromSnapshot(snapshot: any): Pbv2ChildItemProposalWithIndex[] {
    const raw = (snapshot as any)?.childItems;
    if (!Array.isArray(raw)) return [];

    const out: Pbv2ChildItemProposalWithIndex[] = [];
    for (let i = 0; i < raw.length; i++) {
        const ci = raw[i];
        if (!ci || typeof ci !== 'object') continue;
        const sourceNodeId = typeof (ci as any).sourceNodeId === 'string' ? String((ci as any).sourceNodeId) : '';
        if (!sourceNodeId) continue;
        const effectIndex = Number.isFinite(Number((ci as any).effectIndex)) ? Number((ci as any).effectIndex) : NaN;
        if (!Number.isFinite(effectIndex)) continue;

        const kind = (ci as any).kind === 'inlineSku' || (ci as any).kind === 'productRef' ? (ci as any).kind : null;
        const title = typeof (ci as any).title === 'string' ? String((ci as any).title) : '';
        const qty = Number((ci as any).qty);
        const invoiceVisibility =
            (ci as any).invoiceVisibility === 'hidden' || (ci as any).invoiceVisibility === 'rollup' || (ci as any).invoiceVisibility === 'separateLine'
                ? (ci as any).invoiceVisibility
                : 'rollup';

        if (!kind || !title || !Number.isFinite(qty)) continue;

        out.push({
            kind,
            title,
            skuRef: typeof (ci as any).skuRef === 'string' ? String((ci as any).skuRef) : undefined,
            childProductId: typeof (ci as any).childProductId === 'string' ? String((ci as any).childProductId) : undefined,
            qty,
            unitPriceCents: Number.isFinite(Number((ci as any).unitPriceCents)) ? Number((ci as any).unitPriceCents) : undefined,
            amountCents: Number.isFinite(Number((ci as any).amountCents)) ? Number((ci as any).amountCents) : undefined,
            invoiceVisibility,
            sourceNodeId,
            effectIndex: Math.trunc(effectIndex),
        });
    }

    return out;
}

function toChildItemProposalsFromSnapshot(snapshot: any): (Omit<Pbv2ChildItemProposalWithIndex, 'effectIndex'> & { effectIndex?: number })[] {
    const raw = (snapshot as any)?.childItems;
    if (!Array.isArray(raw)) return [];

    const out: (Omit<Pbv2ChildItemProposalWithIndex, 'effectIndex'> & { effectIndex?: number })[] = [];
    for (let i = 0; i < raw.length; i++) {
        const ci = raw[i];
        if (!ci || typeof ci !== 'object') continue;

        const sourceNodeId = typeof (ci as any).sourceNodeId === 'string' ? String((ci as any).sourceNodeId) : '';
        if (!sourceNodeId) continue;

        const kind = (ci as any).kind === 'inlineSku' || (ci as any).kind === 'productRef' ? (ci as any).kind : null;
        const title = typeof (ci as any).title === 'string' ? String((ci as any).title) : '';
        const qty = Number((ci as any).qty);
        const invoiceVisibility =
            (ci as any).invoiceVisibility === 'hidden' || (ci as any).invoiceVisibility === 'rollup' || (ci as any).invoiceVisibility === 'separateLine'
                ? (ci as any).invoiceVisibility
                : 'rollup';

        if (!kind || !title || !Number.isFinite(qty)) continue;

        const effectIndex = Number.isFinite(Number((ci as any).effectIndex)) ? Math.trunc(Number((ci as any).effectIndex)) : undefined;

        out.push({
            kind,
            title,
            skuRef: typeof (ci as any).skuRef === 'string' ? String((ci as any).skuRef) : undefined,
            childProductId: typeof (ci as any).childProductId === 'string' ? String((ci as any).childProductId) : undefined,
            qty,
            unitPriceCents: Number.isFinite(Number((ci as any).unitPriceCents)) ? Number((ci as any).unitPriceCents) : undefined,
            amountCents: Number.isFinite(Number((ci as any).amountCents)) ? Number((ci as any).amountCents) : undefined,
            invoiceVisibility,
            sourceNodeId,
            effectIndex,
        });
    }

    return out;
}

/**
 * Snapshot customer data for quotes and orders
 */
async function snapshotCustomerData(
    organizationId: string,
    customerId: string | null | undefined,
    contactId?: string | null,
    shippingMethod?: string | null,
    shippingMode?: string | null,
    tx?: StaffOperationTransaction
): Promise<Record<string, any>> {
    const executor = tx ?? db;
    const [customer] = customerId ? await executor.select().from(customers).where(and(
        eq(customers.id, customerId), eq(customers.organizationId, organizationId)
    )).limit(1) : [];

    let contact = null;
    if (contactId) {
        const [foundContact] = await executor
            .select()
            .from(customerContacts as any)
            .where(and(eq((customerContacts as any).id, contactId), eq((customerContacts as any).organizationId, organizationId)))
            .limit(1);
        contact = foundContact;
    }

    if (!customer && !contact) throw new Error("Order identity requires a customer or contact.");
    const billToName = contact
        ? `${contact.firstName} ${contact.lastName}`.trim()
        : customer!.companyName;

    const billToSnapshot = {
        billToName,
        billToCompany: customer?.companyName ?? null,
        billToAddress1: customer ? (customer.billingStreet1 || customer.billingAddress || null) : (contact?.street1 || null),
        billToAddress2: customer ? (customer.billingStreet2 || null) : (contact?.street2 || null),
        billToCity: customer ? (customer.billingCity || null) : (contact?.city || null),
        billToState: customer ? (customer.billingState || null) : (contact?.state || null),
        billToPostalCode: customer ? (customer.billingPostalCode || null) : (contact?.postalCode || null),
        billToCountry: customer ? (customer.billingCountry || 'US') : (contact?.country || 'US'),
        billToPhone: customer?.phone || contact?.phone || contact?.mobile || null,
        billToEmail: customer?.email || contact?.email || null,
    };

    const finalShippingMethod = shippingMethod || 'ship';
    const finalShippingMode = shippingMode || 'single_shipment';

    let shipToSnapshot: Record<string, any>;

    if (finalShippingMethod === 'pickup') {
        shipToSnapshot = {
            shipToName: billToName,
            shipToCompany: customer?.companyName ?? null,
            shipToAddress1: billToSnapshot.billToAddress1,
            shipToAddress2: billToSnapshot.billToAddress2,
            shipToCity: billToSnapshot.billToCity,
            shipToState: billToSnapshot.billToState,
            shipToPostalCode: billToSnapshot.billToPostalCode,
            shipToCountry: billToSnapshot.billToCountry,
            shipToPhone: billToSnapshot.billToPhone,
            shipToEmail: billToSnapshot.billToEmail,
        };
    } else {
        const hasShippingAddress = !!customer && (!!customer.shippingStreet1 || !!customer.shippingAddress);

        shipToSnapshot = {
            shipToName: billToName,
            shipToCompany: customer?.companyName ?? null,
            shipToAddress1: hasShippingAddress
                ? (customer!.shippingStreet1 || customer!.shippingAddress || null)
                : billToSnapshot.billToAddress1,
            shipToAddress2: hasShippingAddress
                ? (customer!.shippingStreet2 || null)
                : billToSnapshot.billToAddress2,
            shipToCity: hasShippingAddress
                ? (customer!.shippingCity || null)
                : billToSnapshot.billToCity,
            shipToState: hasShippingAddress
                ? (customer!.shippingState || null)
                : billToSnapshot.billToState,
            shipToPostalCode: hasShippingAddress
                ? (customer!.shippingPostalCode || null)
                : billToSnapshot.billToPostalCode,
            shipToCountry: hasShippingAddress
                ? (customer!.shippingCountry || 'US')
                : billToSnapshot.billToCountry,
            shipToPhone: billToSnapshot.billToPhone,
            shipToEmail: billToSnapshot.billToEmail,
        };
    }

    return {
        ...billToSnapshot,
        ...shipToSnapshot,
        shippingMethod: finalShippingMethod,
        shippingMode: finalShippingMode,
    };
}



// Helper: Get organization preferences
async function getOrgPreferences(organizationId: string): Promise<any> {
    try {
        const [org] = await db
            .select({ settings: organizations.settings })
            .from(organizations)
            .where(eq(organizations.id, organizationId))
            .limit(1);

        if (!org) return {};
        return (org.settings as any)?.preferences || {};
    } catch (error) {
        console.error('[getOrgPreferences] Error:', error);
        return {};
    }
}

async function createProofApprovalManualOverrideAuditLog(args: {
    organizationId: string;
    userId: string | null | undefined;
    userName: string | null | undefined;
    entityType: "quote_line_item" | "order_line_item";
    entityId: string;
    entityName?: string | null;
    executor?: any;
}) {
    const auditEvent = buildProofApprovalManualOverrideAuditEvent({
        entityType: args.entityType,
        entityId: args.entityId,
        entityName: args.entityName,
    });
    await (args.executor ?? db).insert(auditLogs).values({
        organizationId: args.organizationId,
        userId: args.userId ?? null,
        userName: args.userName ?? null,
        ...auditEvent,
    });
}

const unverifiedOrderFollowUp = "The Order was saved. Some post-save work failed or could not be verified. Review the saved Order before taking further action.";

function sendDirectOrderCreateResult(res: Response, order: OrderWithFollowUp, followUpWarning?: string, recovered = false) {
    const publicOrder = projectStaffOrder(order);
    const attachmentPromotionWarnings = order.attachmentPromotionWarnings ?? [];
    return res.json({
        success: true,
        data: {
            order: publicOrder,
            ...(attachmentPromotionWarnings.length > 0 ? { attachmentPromotionWarnings } : {}),
            ...(order.routingResult ? { routingResult: order.routingResult } : {}),
            ...(recovered ? { recovered: true } : {}),
            ...(followUpWarning ? { followUpWarning } : {}),
        },
        message: followUpWarning || (attachmentPromotionWarnings.length > 0
            ? "Order created successfully with artwork promotion warnings"
            : "Order created successfully"),
        ...(attachmentPromotionWarnings.length > 0 ? { warnings: attachmentPromotionWarnings } : {}),
        ...publicOrder,
    });
}

export async function registerOrderRoutes(
    app: Express,
    deps: {
        isAuthenticated: any;
        tenantContext: any;
        isAdmin: any;
        isAdminOrOwner: any;
    }
) {
    const { isAuthenticated, tenantContext, isAdmin, isAdminOrOwner } = deps;
    const staffOps = staffOperationsFor(app);
    staffOps.register(updateOrderArtifact);
    staffOps.register(updateOrderVisibility);
    staffOps.register(artworkSummary);
    staffOps.register(orderArchive);
    const removeAttachment = removeOrderArtifact(true), removeFile = removeOrderArtifact(false);
    staffOps.register(removeAttachment);
    staffOps.register(removeFile);
    staffOps.register(unlinkOrderAsset);
    staffOps.register(unlinkOrderLineAsset);
    staffOps.register(jobFileList);
    staffOps.register(attachJobFile);
    staffOps.register(detachJobFile);
    staffOps.register(reopenStaffOrder);
    staffOps.register(orderPayerHandoff);
    const commercialHeader=orderCommercialHeaderOperation(snapshotCustomerData);staffOps.register(commercialHeader);
    app.get('/api/orders/:id/payer-editor',isAuthenticated,tenantContext,async(req:any,res)=>{try{res.json(await staffOps.read(orderPayerHandoff.id,staffActorFromRequest(req),{orderId:req.params.id}));}catch(e){res.status(e instanceof StaffOperationError?e.status:500).json({message:'Order editor unavailable.'});}});
    staffOps.register(cancelStaffOrder);
    staffOps.register(closeStaffOrder);
    staffOps.register(quoteConversion);
    staffOps.register(legacyQuoteConversion);
    for (const op of [orderDetail, orderDeadline, orderCancellationEligibility, orderDesignBilling, orderListNote, setOrderListNote, orderDiagnostic, reorderOrderLines, orderUpsPayer, voidOrderComponent, editOrderMetadata]) staffOps.register(op);
    registerCurrentOrderStatus(staffOps);
    registerBillingOwnershipRoutes(app, { isAuthenticated, tenantContext });

    // This route family always runs after tenantContext. Keep saved-order line
    // mutations bound to the authoritative membership role rather than the
    // global users.role/users.isAdmin identity fields.
    const requireOrderLineItemAdminOrOwner = (req: any, res: any, next: any) => {
        if (hasAdminOrOwnerOperationalRole(String(req.actorOrgRole ?? req.orgRole ?? ""))) {
            return next();
        }
        return res.status(403).json({ message: "Access denied. Organization Admin or Owner role required." });
    };

    const persistOrderAttachment = async (args: {
        orderId: string;
        orderLineItemId?: string | null;
        quoteId?: string | null;
        organizationId: string;
        userId: string | null;
        userName: string;
        description?: string | null;
        requestedTarget?: string | null;
        orderNumber?: string | null;
        role?: FileRole;
        replacesArtworkId?: string | null;
        proofingEdit?: boolean;
        side?: FileSide;
        isPrimary?: boolean;
        productionQuantity?: number | null;
        productionGroupId?: string | null;
        checkpointLink?: (tx: StaffOperationTransaction, id: string) => Promise<void>;
        fileUpload?: boolean;
        assetLink?: boolean;
        mirrorProof?: boolean;
        proofRequest?: Parameters<typeof runProofGenerationRequest>[1];
        source:
            | {
                kind: "buffer";
                buffer: Buffer;
                originalFilename: string;
                mimeType: string;
            }
            | {
                kind: "upload-session";
                uploadId: string;
                expectedPurpose: "order-attachment";
                expectedParentId: string;
            }
            | {kind:'existing-file-record';fileRecordId:string;originalFilename:string}
            | {
                kind: "existing-key";
                fileUrl: string;
                originalFilename: string;
                mimeType?: string | null;
                fileSize?: number | null;
                checksum?: string | null;
                storedFilename?: string | null;
                extension?: string | null;
            };
    }) => {
        const sourceMimeType = (
            args.source.kind === 'buffer'
                ? args.source.mimeType
                : 'mimeType' in args.source
                    ? args.source.mimeType ?? null
                    : null
        )?.toLowerCase() ?? '';
        const sourceFilename = (
            args.source.kind === 'upload-session'
                ? ''
                : args.source.originalFilename
        ).toLowerCase();
        const isPdfSource = sourceMimeType.includes('pdf') || sourceFilename.endsWith('.pdf');

        const finalized = await storageApplicationService.finalizeUpload({
            organizationId: args.organizationId,
            createdByUserId: args.userId,
            requestedTarget: args.requestedTarget,
            resource: {
                organizationId: args.organizationId,
                resourceType: "order",
                resourceId: args.orderId,
                orderNumber: args.orderNumber ?? undefined,
                lineItemId: args.orderLineItemId ?? undefined,
            },
            source: args.source,
            persistLink: async (tx, stored) => {
                if (!args.orderLineItemId || args.fileUpload) {
                    const write=()=>linkOrderOriginal(tx, args, { ...stored.storedObject, fileRecordId: stored.fileRecord.id, fileName: stored.storedObject.originalFilename });
                    const row = args.proofRequest?await runProofGenerationRequest(tx,args.proofRequest,write):await write();
                    // A competing finalize already committed this request. Roll back its unused new canonical record.
                    if(row.fileRecordId!==stored.fileRecord.id)throw new StaffOperationError(409,'Upload already completed; retry for its receipt');
                    if (args.checkpointLink) await args.checkpointLink(tx,row.id);
                    return row;
                }
                if (args.orderLineItemId && args.role === "artwork") {
                    await canonicalArtworkWriteService.attachSourceArtwork({
                        tx,
                        organizationId: args.organizationId,
                        orderId: args.orderId,
                        lineItemId: args.orderLineItemId,
                        fileRecordId: stored.fileRecord.id,
                        side: args.side,
                        allocationQuantity: args.productionQuantity ?? null,
                        allocationGroupId: args.productionGroupId ?? null,
                        actorUserId: args.userId,
                        replacesArtworkId: args.replacesArtworkId,
                        proofingEdit: args.proofingEdit,
                    });
                }
                let created: typeof orderAttachments.$inferSelect | undefined;
                try {
                    [created] = await tx.insert(orderAttachments).values({
                        orderId: args.orderId,
                        orderLineItemId: args.orderLineItemId ?? null,
                        quoteId: args.quoteId || null,
                        fileRecordId: stored.fileRecord.id,
                        uploadedByUserId: args.userId,
                        uploadedByName: args.userName,
                        description: args.description || null,
                        fileName: stored.storedObject.originalFilename,
                        fileUrl: null,
                        fileSize: stored.storedObject.sizeBytes,
                        mimeType: stored.storedObject.mimeType,
                        originalFilename: stored.storedObject.originalFilename,
                        storedFilename: stored.storedObject.storedFilename,
                        relativePath: null,
                        storageProvider: null,
                        extension: stored.storedObject.extension,
                        checksum: stored.storedObject.checksum,
                        sizeBytes: stored.storedObject.sizeBytes,
                        thumbStatus: isPdfSource ? 'thumb_pending' : 'uploaded',
                        role: args.role ?? 'other',
                        side: args.side ?? 'na',
                        isPrimary: args.isPrimary ?? false,
                        productionQuantity: args.orderLineItemId && (args.role === "artwork" || args.role === "output")
                            ? args.productionQuantity ?? defaultNewProductionArtworkAllocation(args.role)
                            : null,
                        productionGroupId: args.orderLineItemId && (args.role === "artwork" || args.role === "output")
                            ? args.productionGroupId ?? null
                            : null,
                    }).returning();
                } catch (error: any) {
                    console.error("[OrderAttachments:COMPATIBILITY_PROJECTION] Failed", {
                        stage: "compatibility_projection",
                        organizationId: args.organizationId,
                        orderId: args.orderId,
                        lineItemId: args.orderLineItemId ?? null,
                        fileRecordId: stored.fileRecord.id,
                        actorUserId: args.userId,
                        replacesArtworkId: args.replacesArtworkId,
                        proofingEdit: args.proofingEdit,
                        role: args.role ?? "other",
                        side: args.side ?? "na",
                        error: error?.message ?? String(error),
                        code: error?.code ?? null,
                        stack: error?.stack ?? null,
                    });
                    throw error;
                }

                if (!created) {
                    throw new Error("Failed to create order attachment link");
                }

                if (args.checkpointLink) await args.checkpointLink(tx, created.id);
                return created;
            },
        });

        void import('../services/thumbnailGenerator')
            .then(async ({ generateImageDerivatives, isSupportedImageType, isThumbnailGenerationEnabled }) => {
                const attachment = finalized.linkedRecord;
                const fileName = attachment.originalFilename ?? attachment.fileName;
                if (!isSupportedImageType(attachment.mimeType, fileName) || !isThumbnailGenerationEnabled()) {
                    const { triggerThumbnailGenerationForAttachment } = await import('../workers/thumbnailWorker');
                    triggerThumbnailGenerationForAttachment({
                        attachmentType: 'order',
                        attachmentId: String(attachment.id),
                        reason: 'order-attachment-upload',
                    });
                    return;
                }

                if (!attachment.fileRecordId) return;
                const original = await canonicalFileReadResolver.resolveOriginal(String(attachment.fileRecordId));
                const storageKey = original.objectKey ?? original.localPathRef;
                if (original.status !== 'available' || !storageKey || !original.providerType) return;
                await generateImageDerivatives(
                    String(attachment.id), 'order', storageKey, attachment.mimeType,
                    original.providerType === 'local_filesystem' ? 'local' : original.providerType,
                    args.organizationId, fileName,
                );
            })
            .catch((error) => {
                console.error('[OrderAttachments:POST] Failed to trigger thumbnail generation:', error);
            });

        return finalized.linkedRecord;
    };

    const kickoffOrderPdfThumbnailProcessing = async (args: {
        organizationId: string;
        attachment: any;
        logLabel: string;
    }) => {
        const attachmentFileName = String(args.attachment?.originalFilename ?? args.attachment?.fileName ?? '').toLowerCase();
        const attachmentMimeType = String(args.attachment?.mimeType ?? '').toLowerCase();
        const isPdf = attachmentMimeType.includes('pdf') || attachmentFileName.endsWith('.pdf');

        if (!isPdf) {
            return;
        }

        const resolvedOriginal = args.attachment.fileRecordId
            ? await canonicalFileReadResolver.resolveOriginal(String(args.attachment.fileRecordId))
            : null;
        const canonicalStorageKey = resolvedOriginal?.objectKey ?? resolvedOriginal?.localPathRef ?? args.attachment.fileUrl ?? null;
        const canonicalStorageProvider = resolvedOriginal?.providerType === 'local_filesystem'
            ? 'local'
            : resolvedOriginal?.providerType === 's3'
                ? 's3'
                : resolvedOriginal?.objectKey
                    ? 'supabase'
                    : ((args.attachment.storageProvider as 'local' | 's3' | 'gcs' | 'supabase' | null | undefined) ?? null);
        const isNotHttpUrl = typeof canonicalStorageKey === 'string' && canonicalStorageKey.length > 0 && !/^https?:\/\//i.test(canonicalStorageKey);

        if (!canonicalStorageProvider || !canonicalStorageKey || !isNotHttpUrl) {
            return;
        }

        setImmediate(() => {
            void (async () => {
                try {
                    const { processPdfAttachmentDerivedData } = await import('../services/pdfProcessing');
                    await processPdfAttachmentDerivedData({
                        orgId: args.organizationId,
                        attachmentId: String(args.attachment.id),
                        storageKey: canonicalStorageKey,
                        storageProvider: canonicalStorageProvider,
                        mimeType: args.attachment.mimeType || null,
                        attachmentType: 'order',
                    });
                } catch (error: any) {
                    console.error(`[${args.logLabel}] PDF kickoff failed for ${args.attachment.id}:`, error);
                }
            })();
        });
    };

    const createOriginalLineItemFileFromOrderAttachment = async (args: {
        organizationId: string;
        orderId: string;
        lineItemId: string;
        attachment: any;
        userId: string;
    }) => {
        const resolvedOriginal = args.attachment.fileRecordId
            ? await canonicalFileReadResolver.resolveOriginal(String(args.attachment.fileRecordId))
            : null;
        const storagePath =
            resolvedOriginal?.objectKey ||
            resolvedOriginal?.localPathRef ||
            (args.attachment.fileUrl as string | null) ||
            null;

        if (!storagePath) return null;

        return createLineItemFileRecord({
            organizationId: args.organizationId,
            orderId: args.orderId,
            lineItemId: args.lineItemId,
            role: 'original',
            storagePath,
            storageKey: storagePath,
            storageBucket: null,
            originalFilename: (args.attachment.originalFilename as string | null) || (args.attachment.fileName as string),
            mimeType: args.attachment.mimeType,
            sizeBytes: args.attachment.sizeBytes ?? args.attachment.fileSize,
            fileRecordId: args.attachment.fileRecordId ?? null,
            sourceOrderAttachmentId: args.attachment.id ?? null,
            uploadedByUserId: args.userId,
        });
    };

    const getPendingOrderArtworkUploads = (lineItem: {
        pendingOrderAttachmentUploadIds?: unknown;
        pendingOrderAttachments?: unknown;
        pendingOrderArtworkAllocations?: unknown;
        quantity?: unknown;
    }): Array<{
        uploadId: string;
        role: "artwork" | "reference";
        productionQuantity: number | null;
        productionGroupId: string | null;
        allocationSource: "automatic" | "manual";
    }> => {
        const raw: unknown[] = Array.isArray(lineItem.pendingOrderAttachmentUploadIds)
            ? lineItem.pendingOrderAttachmentUploadIds
            : Array.isArray(lineItem.pendingOrderAttachments)
                ? lineItem.pendingOrderAttachments.map((attachment) => asRecordOrEmpty(attachment).uploadId)
                : [];
        const allocationByUploadId = new Map<string, {
            productionQuantity: number | null;
            productionGroupId: string | null;
            allocationSource: "automatic" | "manual";
            role: "artwork" | "reference";
        }>();
        if (Array.isArray(lineItem.pendingOrderArtworkAllocations)) {
            for (const value of lineItem.pendingOrderArtworkAllocations) {
                const allocation = asRecordOrEmpty(value);
                if (typeof allocation.uploadId !== "string" || !allocation.uploadId.trim()) continue;
                allocationByUploadId.set(allocation.uploadId.trim(), {
                    role: allocation.role === "reference" ? "reference" : "artwork",
                    productionQuantity: allocation.productionQuantity == null || allocation.productionQuantity === ""
                        ? null
                        : Number(allocation.productionQuantity),
                    productionGroupId: typeof allocation.productionGroupId === "string" && allocation.productionGroupId.trim()
                        ? allocation.productionGroupId.trim()
                        : null,
                    allocationSource: allocation.allocationSource === "manual" ? "manual" : "automatic",
                });
            }
        }

        const uploads = Array.from(new Set(
            raw
                .map((uploadId: unknown) => typeof uploadId === "string" ? uploadId.trim() : "")
                .filter((uploadId: string) => uploadId.length > 0)
        )).map((uploadId) => ({
            uploadId,
            role: allocationByUploadId.get(uploadId)?.role ?? "artwork" as const,
            productionQuantity: allocationByUploadId.get(uploadId)?.productionQuantity ?? null,
            productionGroupId: allocationByUploadId.get(uploadId)?.productionGroupId ?? null,
            allocationSource: allocationByUploadId.get(uploadId)?.allocationSource ?? "automatic" as const,
        }));

        // The browser supplies an immediate draft default, but promotion is the
        // authority boundary. Reapply only safe automatic defaults here so a
        // stale client cannot leave a single artwork allocation blank.
        return reconcileStagedArtworkAllocations({
            lineQuantity: lineItem.quantity,
            attachments: uploads,
        }).map((upload) => ({
            ...upload,
            productionQuantity: upload.productionQuantity ?? null,
            productionGroupId: upload.productionGroupId ?? null,
            allocationSource: upload.allocationSource === "manual" ? "manual" : "automatic",
        }));
    };

    const promoteDirectOrderPendingArtwork = async (args: {
        organizationId: string;
        order: any;
        sourceLineItems: any[];
        createdLineItems: any[];
        userId: string;
        userName: string;
        requestedTarget?: string | null;
    }) => {
        const warnings: Array<{ lineItemIndex: number; uploadId: string; message: string }> = [];
        let proofSyncFailed = false;

        for (let index = 0; index < args.sourceLineItems.length; index += 1) {
            const uploads = getPendingOrderArtworkUploads(args.sourceLineItems[index]);
            if (uploads.length === 0) continue;

            const createdLineItem = args.createdLineItems[index];
            const orderLineItemId = createdLineItem?.id ? String(createdLineItem.id) : null;
            if (!orderLineItemId) {
                for (const upload of uploads) {
                    warnings.push({ lineItemIndex: index, uploadId: upload.uploadId, message: "Created order line item was not returned for TEMP artwork promotion." });
                }
                continue;
            }

            for (const upload of uploads) {
                try {
                    const attachment = await persistOrderAttachment({
                        orderId: String(args.order.id),
                        orderLineItemId,
                        quoteId: null,
                        organizationId: args.organizationId,
                        userId: args.userId,
                        userName: args.userName,
                        requestedTarget: args.requestedTarget,
                        orderNumber: args.order.orderNumber ? String(args.order.orderNumber) : undefined,
                        role: upload.role,
                        side: "na",
                        isPrimary: false,
                        productionQuantity: upload.productionQuantity,
                        productionGroupId: upload.productionGroupId,
                        source: {
                            kind: "upload-session",
                            uploadId: upload.uploadId,
                            expectedPurpose: "order-attachment",
                            expectedParentId: String(args.order.id),
                        },
                    });

                    await kickoffOrderPdfThumbnailProcessing({
                        organizationId: args.organizationId,
                        attachment,
                        logLabel: "DirectOrderPendingArtwork",
                    });

                    await createOriginalLineItemFileFromOrderAttachment({
                        organizationId: args.organizationId,
                        orderId: String(args.order.id),
                        lineItemId: orderLineItemId,
                        attachment,
                        userId: args.userId,
                    });

                    try {
                        await withOperationalEventScope(() => db.transaction((tx) => autoSyncCanonicalProofForLineItem(tx, {
                            organizationId: args.organizationId,
                            lineItemId: orderLineItemId,
                            actorUserId: args.userId,
                            reason: "artwork_saved",
                        })));
                    } catch (proofSyncError) {
                        proofSyncFailed = true;
                        console.error("[AutoProofSync:DIRECT_ORDER_TEMP_ARTWORK] Failed after TEMP artwork promotion (non-fatal):", proofSyncError);
                    }
                } catch (error: any) {
                    console.error("[DirectOrderPendingArtwork] Failed to promote TEMP upload", {
                        orderId: args.order.id,
                        orderLineItemId,
                        uploadId: upload.uploadId,
                        error: error?.message || String(error),
                    });
                    warnings.push({ lineItemIndex: index, uploadId: upload.uploadId, message: error?.message || "Failed to promote TEMP artwork upload." });
                }
            }
        }

        return { warnings, proofSyncFailed };
    };

    const inspectOrderWorkflow = defineStaffRead({
        id: 'orders.inspectWorkflow', description: 'Inspect the active order workflow, statuses and transitions for the staff organization.',
        input: z.object({}).strict(), pureReadFields: {}, transports: [{ method: 'GET', path: '/api/workflow/order' }],
        available: () => true, authorize: () => {}, async read({ organizationId }) {
            const [version] = await db.select().from(orderWorkflowVersions).where(and(eq(orderWorkflowVersions.organizationId, organizationId), eq(orderWorkflowVersions.isActive, true))).orderBy(desc(orderWorkflowVersions.createdAt)).limit(1);
            if (!version) return null;
            const statuses = await db.select().from(orderWorkflowStatuses).where(eq(orderWorkflowStatuses.workflowVersionId, version.id)).orderBy(asc(orderWorkflowStatuses.sortOrder), asc(orderWorkflowStatuses.createdAt));
            const transitions = await db.select().from(orderWorkflowTransitions).where(eq(orderWorkflowTransitions.workflowVersionId, version.id));
            return { version, statuses, transitions };
        },
    });
    staffOps.register(inspectOrderWorkflow);
    app.get("/api/workflow/order", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(500).json({ success: false, message: "Missing organization context" });

            const actor = staffActorFromRequest(req);
            const data = await staffOps.read(inspectOrderWorkflow.id, actor, {}) ?? await getOrderWorkflow(organizationId, actor.userId);
            return res.json({ success: true, data });
        } catch (error: any) {
            console.error("[GET /api/workflow/order]", error);
            if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, message: error.message });
            return res.status(500).json({ success: false, message: "Failed to load order workflow", error: error?.message });
        }
    });

    const workflowAdmin = (a: StaffOperationActor) => hasAdminOrOwnerOperationalRole(a.organizationRole);
    const workflowRevision = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
    async function workflowFacts(org: string, tx?: StaffOperationTransaction) {
        if (tx) await lockOrderWorkflow(tx, org);
        const reader = tx ?? db;
        const versions = await reader.select().from(orderWorkflowVersions).where(and(eq(orderWorkflowVersions.organizationId, org), or(eq(orderWorkflowVersions.isActive, true), isNull(orderWorkflowVersions.publishedAt)))).orderBy(orderWorkflowVersions.id);
        const ids = versions.map(v => v.id);
        const statuses = ids.length ? await reader.select().from(orderWorkflowStatuses).where(inArray(orderWorkflowStatuses.workflowVersionId, ids)).orderBy(orderWorkflowStatuses.id) : [];
        const transitions = ids.length ? await reader.select().from(orderWorkflowTransitions).where(inArray(orderWorkflowTransitions.workflowVersionId, ids)).orderBy(orderWorkflowTransitions.id) : [];
        const bootstrap = versions.some(v => v.isActive) ? [] : await reader.select({ id: orders.id, status: orders.status, workflowStatusId: orders.workflowStatusId }).from(orders).where(eq(orders.organizationId, org)).orderBy(orders.id);
        return { versions, statuses, transitions, bootstrap };
    }
    const saveWorkflowDraft = defineStaffProtected({ id: 'orders.saveWorkflowDraft', description: 'Save the organization order workflow draft.', version: '1', input: workflowDraftPayloadSchema,
        available: workflowAdmin, authorize: () => {}, transports: [{ method: 'POST', path: '/api/workflow/order/draft' }],
        effects: ['Create or update the organization draft. Replacing statuses removes its previous transitions. First use initializes active statuses and links existing orders.'],
        async preview(a,input,tx) { const facts = await workflowFacts(a.organizationId,tx); return { summary: 'Save order workflow draft', details: { organizationId:a.organizationId, draft: input, bootstrapOrderCount:facts.bootstrap.length }, revision: workflowRevision(facts) }; },
        execute: (a,input,tx) => upsertOrderWorkflowDraft(a.organizationId,a.userId,input,tx),
    });
    const publishWorkflow = defineStaffProtected({ id:'orders.publishWorkflow', description:'Make the organization workflow draft active.', version:'1', input:z.object({}).strict(),
        available:workflowAdmin, authorize:()=>{}, transports:[{method:'POST',path:'/api/workflow/order/publish'}], effects:['Deactivate the current version and publish the reviewed draft with its statuses and transitions.'],
        async preview(a,_input,tx) { const facts = await workflowFacts(a.organizationId,tx); const draft = facts.versions.find(v => !v.isActive && !v.publishedAt); if (!draft) throw new StaffOperationError(400,'No draft workflow found to publish'); return {summary:`Publish ${draft.name}`,details:{organizationId:a.organizationId,draftId:draft.id,statuses:facts.statuses.filter(s=>s.workflowVersionId===draft.id),transitions:facts.transitions.filter(t=>t.workflowVersionId===draft.id)},revision:workflowRevision(facts)}; },
        execute:(a,_i,tx)=>publishOrderWorkflowDraft(a.organizationId,tx),
    });
    staffOps.register(saveWorkflowDraft);
    staffOps.register(publishWorkflow);
    app.post("/api/workflow/order/draft", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(500).json({ success: false, message: "Missing organization context" });

            const parsed = workflowDraftPayloadSchema.safeParse(req.body ?? {});
            if (!parsed.success) {
                return res.status(400).json({ success: false, message: fromZodError(parsed.error).message });
            }

            const actor = staffActorFromRequest(req);
            const data = await db.transaction(tx => staffOps.execute(saveWorkflowDraft.id, actor, parsed.data, tx));
            return res.json({ success: true, data, message: "Draft workflow saved" });
        } catch (error: any) {
            console.error("[POST /api/workflow/order/draft]", error);
            if (error instanceof StaffOperationError) return res.status(error.status).json({ success:false, message:error.message });
            return res.status(500).json({ success: false, message: "Failed to save draft workflow", error: error?.message });
        }
    });

    app.post("/api/workflow/order/publish", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(500).json({ success: false, message: "Missing organization context" });

            const actor = staffActorFromRequest(req);
            const data = await db.transaction(tx => staffOps.execute(publishWorkflow.id, actor, req.body ?? {}, tx));
            return res.json({ success: true, data, message: "Workflow published" });
        } catch (error: any) {
            const message = String(error?.message || "Failed to publish workflow");
            if (error instanceof StaffOperationError) return res.status(error.status).json({ success:false, message });
            if (message.includes("No draft workflow")) {
                return res.status(400).json({ success: false, message });
            }
            console.error("[POST /api/workflow/order/publish]", error);
            return res.status(500).json({ success: false, message: "Failed to publish workflow", error: error?.message });
        }
    });

    const workflowTarget = z.object({orderId:z.string().uuid()}).strict();
    const statusInput = workflowTarget.extend({workflowStatusId:z.string().trim().min(1).optional(),toStatus:z.string().trim().min(1).optional(),reason:z.string().max(2000).nullish()});
    async function scopedOrder(org:string,orderId:string,tx?:StaffOperationTransaction) {
        const q=(tx??db).select().from(orders).where(and(eq(orders.organizationId,org),eq(orders.id,orderId))).limit(1);
        const [order]=await (tx?q.for('update'):q); if(!order)throw new StaffOperationError(404,'Order not found'); return order;
    }
    const setWorkflowStatus = defineStaffProtected({id:'orders.setWorkflowStatus',version:'1',description:'Change an order status within its active workflow.',input:statusInput,available:()=>true,
        authorize:async(a,i,tx)=>{if(tx)await lockOrderWorkflow(tx,a.organizationId);await scopedOrder(a.organizationId,i.orderId,tx);}, transports:[{method:'POST',path:'/api/orders/:orderId/status'}],effects:['Apply the active workflow transition and append its status event and both audit records. First use can initialize the workflow.'],
        async preview(a,i,tx){const facts=await workflowFacts(a.organizationId,tx); const order=await scopedOrder(a.organizationId,i.orderId,tx);const active=facts.versions.find(v=>v.isActive);const target=facts.statuses.find(s=>s.workflowVersionId===active?.id && s.isActive && (i.workflowStatusId?s.id===i.workflowStatusId:s.key===i.toStatus?.toLowerCase()));if(!target)throw new StaffOperationError(400,'Initialize the workflow and select a valid active status');return {summary:`Change order ${order.orderNumber} to ${target.label}`,details:{orderId:i.orderId,from:order.status,targetId:target.id,to:target.label,reason:i.reason??null},revision:workflowRevision([order.updatedAt,order.workflowStatusId,order.status,facts])};},
        async execute({organizationId,userId,email},{orderId,workflowStatusId,toStatus,reason},tx){

            let resolvedWorkflowStatusId: string | undefined = typeof workflowStatusId === "string" && workflowStatusId.trim().length > 0
                ? workflowStatusId.trim()
                : undefined;

            if (!resolvedWorkflowStatusId && typeof toStatus === "string" && toStatus.trim().length > 0) {
                const workflow = await getOrderWorkflow(organizationId, userId, tx);
                const matched = workflow.statuses.find((s: any) => s.key === toStatus.trim().toLowerCase());
                resolvedWorkflowStatusId = matched?.id;
            }

            if (!resolvedWorkflowStatusId) {
                throw new StaffOperationError(400, 'workflowStatusId or valid toStatus is required');
            }
            if (['canceled', 'cancelled'].includes(String(toStatus || '').trim().toLowerCase())) throw new StaffOperationError(409,'USE_CANONICAL_CANCELLATION');

            const transition = await updateOrderWorkflowStatus({
                organizationId,
                orderId,
                workflowStatusId: resolvedWorkflowStatusId,
                changedByUserId: userId,
                note: typeof reason === "string" ? reason : null,
            }, tx);

            const userName = email ?? undefined;
            await tx.insert(auditLogs).values({ organizationId,
                userId,
                userName,
                actionType: 'UPDATE',
                entityType: 'order',
                entityId: transition.order.id,
                entityName: transition.order.orderNumber,
                description: `Changed order status to ${transition.toStatusLabel}${reason ? `: ${reason}` : ''}`,
                oldValues: { workflowStatusId: transition.fromStatusId, status: transition.fromStatusLabel },
                newValues: { workflowStatusId: transition.toStatusId, status: transition.toStatusLabel, canonicalState: transition.canonicalState },
            });

            await new OrdersRepository(tx).createOrderAuditLog({
                orderId: transition.order.id,
                userId,
                userName,
                actionType: 'status_transition',
                fromStatus: transition.fromStatusLabel,
                toStatus: transition.toStatusLabel,
                note: typeof reason === "string" ? reason : null,
                metadata: { workflowStatusId: transition.toStatusId, canonicalState: transition.canonicalState },
            });

            return {
                success: true,
                data: projectStaffOrder(transition.order),
                message: `Order status changed to ${transition.toStatusLabel}`,
            };
        },
    });
    staffOps.register(setWorkflowStatus);
    app.post("/api/orders/:orderId/status", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const actor=staffActorFromRequest(req);
            return res.json(await db.transaction(tx=>staffOps.execute(setWorkflowStatus.id,actor,{...req.body,orderId:req.params.orderId},tx)));
        } catch (error: any) {
            const message = String(error?.message || "Failed to change order status");
            if(message==='USE_CANONICAL_CANCELLATION')return res.status(409).json({success:false,code:message,message:'Use the canonical order cancellation operation.'});
            if(error instanceof StaffOperationError)return res.status(error.status).json({success:false,message});
            if (
                message.includes("Transition not allowed") ||
                message.includes("Invalid workflowStatusId") ||
                message.includes("Order not found")
            ) {
                const status = message.includes("Order not found") ? 404 : 400;
                return res.status(status).json({ success: false, message });
            }
            console.error('[POST /api/orders/:orderId/status] Error:', error);
            return res.status(500).json({ success: false, message: "Failed to change order status", error: error?.message });
        }
    });

    // Orders routes
    async function readOrderList(organizationId: string, input: z.infer<typeof orderListInput>, includeThumbnails = false, onlyIds?:string[]) {
            const { due: dueFilter, invoice: invoiceFilter, sortBy, sortDir = 'desc', statusPillIds } = input;
            if (input.page !== undefined || input.pageSize !== undefined) {
                const { page = 1, pageSize = 25 } = input;
                const result = await readOrderPage(storage, organizationId, {
                    ...(onlyIds && {onlyIds}),
                    search: input.search,
                    status: input.status,
                    state: input.state,
                    statusPillId: input.statusPillId,
                    ...(statusPillIds !== undefined ? { statusPillIds } : {}),
                    priority: input.priority,
                    customerId: input.customerId,
                    startDate: input.startDate,
                    endDate: input.endDate,
                    dueFilter,
                    invoice: invoiceFilter,
                    sortBy,
                    sortDir,
                    page,
                    pageSize,
                    includeThumbnails,
                });

                // If thumbnails are requested, return:
                // - attachmentsSummary: totalCount + up to 3 preview thumbs per order
                // - previewThumbnailUrl: back-compat single preview (first preview thumb)
                // - previewThumbnailUrls: up to 3 preview thumbs per order (prefer attachments, else line-item assets)
                // Server generates usable URLs (no client-side URL construction).
                if (includeThumbnails && result?.items?.length) {
                    try {
                        const orderIds = result.items.map((o: any) => o.id).filter(Boolean);
                        if (orderIds.length) {
                            const attachmentsSummaryByOrderId: Record<
                                string,
                                { totalCount: number; previews: Array<{ id: string; filename: string; mimeType?: string | null; thumbnailUrl?: string | null }> }
                            > = {};

                            const previewUrlByOrderId: Record<string, string | null> = {};
                            const previewUrlsByOrderId: Record<string, string[]> = {};
                            const previewCountByOrderId: Record<string, number> = {};

                            for (const orderId of orderIds) {
                                const item = result.items.find((entry: any) => entry.id === orderId);
                                const attachmentsSummary = item?.attachmentsSummary ?? { totalCount: 0, previews: [] };
                                const previews = attachmentsSummary.previews ?? [];
                                const totalCount = attachmentsSummary.totalCount ?? 0;

                                attachmentsSummaryByOrderId[orderId] = {
                                    totalCount,
                                    previews,
                                };

                                previewCountByOrderId[orderId] = totalCount;

                                const urls = Array.from(
                                    new Set(
                                        previews
                                            .map((p) => p.thumbnailUrl)
                                            .filter((u): u is string => typeof u === 'string' && u.length > 0)
                                    )
                                ).slice(0, 3);

                                previewUrlsByOrderId[orderId] = urls;
                                previewUrlByOrderId[orderId] = urls[0] ?? null;
                            }

                            // Fallback: if an order has no order-level attachment previews,
                            // use the first available order_line_item asset thumbnail (batched; no N+1).
                            const needsFallbackOrderIds = orderIds.filter((id) => (previewUrlsByOrderId[id]?.length ?? 0) === 0);
                            if (needsFallbackOrderIds.length) {
                                try {
                                    const lineItemRows = await db
                                        .select({
                                            orderId: orderLineItems.orderId,
                                            lineItemId: orderLineItems.id,
                                        })
                                        .from(orderLineItems)
                                        .innerJoin(orders, eq(orders.id, orderLineItems.orderId))
                                        .where(
                                            and(
                                                inArray(orderLineItems.orderId, needsFallbackOrderIds),
                                                eq(orders.organizationId, organizationId),
                                                sql`lower(trim(coalesce(${orderLineItems.status}, ''))) not in ('canceled', 'cancelled', 'void', 'voided')`,
                                            )
                                        );

                                    const lineItemIds = lineItemRows.map((r) => r.lineItemId).filter(Boolean) as string[];
                                    if (lineItemIds.length) {
                                        const linkRows = await db
                                            .select({
                                                orderId: orderLineItems.orderId,
                                                assetId: assetLinks.assetId,
                                                role: assetLinks.role,
                                                createdAt: assetLinks.createdAt,
                                            })
                                            .from(assetLinks)
                                            .innerJoin(orderLineItems, eq(orderLineItems.id, assetLinks.parentId))
                                            .innerJoin(orders, eq(orders.id, orderLineItems.orderId))
                                            .where(
                                                and(
                                                    eq(assetLinks.organizationId, organizationId),
                                                    eq(assetLinks.parentType, 'order_line_item'),
                                                    inArray(assetLinks.parentId, lineItemIds),
                                                    inArray(orderLineItems.orderId, needsFallbackOrderIds),
                                                    eq(orders.organizationId, organizationId),
                                                    sql`lower(trim(coalesce(${orderLineItems.status}, ''))) not in ('canceled', 'cancelled', 'void', 'voided')`,
                                                )
                                            )
                                            .orderBy(desc(assetLinks.createdAt));

                                        const assetIds = Array.from(
                                            new Set(linkRows.map((r) => r.assetId).filter(Boolean) as string[])
                                        );

                                        if (assetIds.length) {
                                            const [assetRows, variantRows] = await Promise.all([
                                                db
                                                    .select()
                                                    .from(assets)
                                                    .where(and(eq(assets.organizationId, organizationId), inArray(assets.id, assetIds))),
                                                db
                                                    .select()
                                                    .from(assetVariants)
                                                    .where(
                                                        and(
                                                            eq(assetVariants.organizationId, organizationId),
                                                            inArray(assetVariants.assetId, assetIds)
                                                        )
                                                    ),
                                            ]);

                                            const variantsByAssetId = new Map<string, any[]>();
                                            for (const v of variantRows as any[]) {
                                                const key = String(v.assetId);
                                                const list = variantsByAssetId.get(key) ?? [];
                                                list.push(v);
                                                variantsByAssetId.set(key, list);
                                            }

                                            const assetsById = new Map<string, any>();
                                            for (const a of assetRows as any[]) {
                                                assetsById.set(String(a.id), {
                                                    ...a,
                                                    variants: variantsByAssetId.get(String(a.id)) ?? [],
                                                });
                                            }

                                            const { enrichAssetPreviewUrls } = await import('../services/assets/enrichAssetWithUrls');

                                            const thumbByAssetId = new Map<string, string | null>();
                                            await Promise.all(assetIds.map(async (assetId) => {
                                                const asset = assetsById.get(assetId);
                                                if (!asset) return;
                                                const enriched = await enrichAssetPreviewUrls(asset);
                                                const thumb =
                                                    (enriched as any).previewThumbnailUrl ??
                                                    (enriched as any).thumbnailUrl ??
                                                    (enriched as any).thumbUrl ??
                                                    null;
                                                thumbByAssetId.set(assetId, typeof thumb === 'string' && thumb.length ? thumb : null);
                                            }));

                                            const linksByOrderId: Record<string, Array<{ assetId: string; role: string }>> = {};
                                            for (const row of linkRows as any[]) {
                                                const orderId = String(row.orderId);
                                                const assetId = String(row.assetId);
                                                const role = String(row.role ?? 'other');
                                                if (!linksByOrderId[orderId]) linksByOrderId[orderId] = [];
                                                linksByOrderId[orderId].push({ assetId, role });
                                            }

                                            // For overflow indicator: count distinct assets per order (even if thumb not ready).
                                            for (const orderId of needsFallbackOrderIds) {
                                                if ((previewCountByOrderId[orderId] ?? 0) > 0) continue;
                                                const links = linksByOrderId[orderId] ?? [];
                                                const uniqueAssetCount = new Set(links.map((l) => l.assetId).filter(Boolean)).size;
                                                if (uniqueAssetCount > 0) previewCountByOrderId[orderId] = uniqueAssetCount;
                                            }

                                            const logOnce = createRequestLogOnce();
                                            let appliedFallbackCount = 0;

                                            for (const orderId of needsFallbackOrderIds) {
                                                if ((previewUrlsByOrderId[orderId]?.length ?? 0) > 0) continue;

                                                const links = linksByOrderId[orderId] ?? [];
                                                if (!links.length) continue;

                                                const primaryLinks = links.filter((l) => l.role === 'primary');
                                                const otherLinks = links.filter((l) => l.role !== 'primary');
                                                const candidates = [...primaryLinks, ...otherLinks];

                                                const picked: string[] = [];
                                                const seen = new Set<string>();
                                                for (const c of candidates) {
                                                    const url = thumbByAssetId.get(c.assetId) ?? null;
                                                    if (!url) continue;
                                                    if (seen.has(url)) continue;
                                                    seen.add(url);
                                                    picked.push(url);
                                                    if (picked.length >= 3) break;
                                                }

                                                if (picked.length) {
                                                    previewUrlsByOrderId[orderId] = picked;
                                                    previewUrlByOrderId[orderId] = picked[0] ?? null;
                                                    appliedFallbackCount += 1;
                                                }
                                            }

                                            if (appliedFallbackCount > 0) {
                                                logOnce(
                                                    'orders-list-line-item-thumb-fallback',
                                                    '[OrdersList] Using line-item asset thumbnails as fallback for',
                                                    appliedFallbackCount,
                                                    'orders'
                                                );
                                            }
                                        }
                                    }
                                } catch (fallbackError: any) {
                                    // Fail-soft: thumbnails are optional.
                                    console.warn(
                                        '[OrdersList] Line-item asset thumbnail fallback failed (fail-soft):',
                                        fallbackError?.message || String(fallbackError)
                                    );
                                }
                            }

                            result.items = result.items.map((o: any) => ({
                                ...o,
                                attachmentsSummary: attachmentsSummaryByOrderId[o.id] ?? { totalCount: 0, previews: [] },
                                previewThumbnailUrl: previewUrlByOrderId[o.id] ?? null,
                                previewThumbnailUrls: previewUrlsByOrderId[o.id] ?? [],
                                previewThumbnailCount: previewCountByOrderId[o.id] ?? 0,
                                // Back-compat: keep existing field aligned.
                                previewImageUrl: previewUrlByOrderId[o.id] ?? null,
                            }));
                        }
                    } catch (error: any) {
                        // Fail-soft: list should still render even if signing fails.
                        console.warn('[OrdersList] Failed to enrich previewThumbnailUrl (fail-soft):', error?.message || String(error));
                        result.items = result.items.map((o: any) => ({
                            ...o,
                            attachmentsSummary: { totalCount: 0, previews: [] },
                            previewThumbnailUrl: null,
                            previewThumbnailUrls: [],
                            previewThumbnailCount: 0,
                            previewImageUrl: null,
                        }));
                    }
                }

                // Contract: always include previewThumbnailUrl; null when not available/requested.
                if (!includeThumbnails && result?.items?.length) {
                    result.items = result.items.map((o: any) => ({
                        ...o,
                        previewThumbnailUrl: null,
                        previewThumbnailUrls: [],
                        previewThumbnailCount: 0,
                        previewImageUrl: null,
                    }));
                }

                result.items = await projectOrderShipmentTracking(organizationId, await projectOrderCreditHolds(organizationId, result.items, undefined, 'list'));
                return { ...result, items: result.items.map(projectStaffOrder) };
            }

            // Legacy non-paginated response (for backward compatibility)
            const filters = {
                ...(onlyIds && {onlyIds}),
                search: input.search, status: input.status, priority: input.priority, customerId: input.customerId,
                startDate: input.startDate ? new Date(input.startDate) : undefined,
                endDate: input.endDate ? new Date(input.endDate) : undefined,
                invoice: invoiceFilter,
            };
            const ordersList = await storage.getAllOrders(organizationId, filters);
            return (await projectOrderShipmentTracking(organizationId, await projectOrderCreditHolds(organizationId, ordersList, undefined, 'list'))).map(projectStaffOrder);
    }

    const listOrders = orderListContract(readOrderList);
    staffOps.register(listOrders);
    app.get("/api/orders", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const actor = staffActorFromRequest(req);
            const q = req.query;
            if (q.invoice !== undefined && q.invoice !== 'no_invoice' && q.invoice !== 'has_invoice') return res.status(400).json({ message: 'invoice must be one of: no_invoice, has_invoice' });
            if (q.due !== undefined && !isOrderDueFilter(q.due)) return res.status(400).json({ message: 'due must be one of: today, tomorrow, overdue' });
            const input = orderListInput.parse({ search: q.search, status: q.status, state: q.state, statusPillId: q.statusPillId, statusPillIds: parseOrderStatusPillIdsQuery(req.query.statusPillIds),
                ...(q.view==='summary' && {view:'summary'}),
                priority: q.priority, customerId: q.customerId, startDate: q.startDate, endDate: q.endDate, invoice: q.invoice, due: q.due, sortBy: q.sortBy, sortDir: q.sortDir === 'asc' ? 'asc' : 'desc',
                page: q.page === undefined ? undefined : Math.max(1, parseInt(q.page, 10) || 1), pageSize: q.pageSize === undefined ? undefined : Math.min(200, Math.max(1, parseInt(q.pageSize, 10) || 25)) });
            res.json(!input.view && (q.includeThumbnails === 'true' || q.includeThumbnails === '1') ? await readOrderList(actor.organizationId, input, true) : await staffOps.read(listOrders.id, actor, input));
        } catch (error) {
            if (error instanceof StaffOperationError) return res.status(error.status).json({ message: error.message });
            if (error instanceof z.ZodError) return res.status(400).json({ message: 'Invalid order filters' });
            console.error("Error fetching orders:", error);
            res.status(500).json({ message: "Failed to fetch orders" });
        }
    });

    // The Orders tab needs only this count, not every operational badge.
    const openOrderCount = defineStaffRead({
        id: 'orders.openCount', description: 'Count orders in the open order bucket of the authenticated organization.',
        input: z.object({}).strict(), pureReadFields: {}, transports: [{ method: 'GET', path: '/api/orders/open-count' }],
        available: () => true, authorize: () => {}, async read({ organizationId }) {
            const [result] = await db.select({ count: sql<number>`count(*)::int` }).from(orders)
                .where(canonicalOpenOrderBucketPredicate(organizationId));
            return { count: result?.count ?? 0 };
        },
    });
    staffOps.register(openOrderCount);
    app.get('/api/orders/open-count', isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            return res.json(await staffOps.read(openOrderCount.id, staffActorFromRequest(req), {}));
        } catch (error) {
            if (error instanceof StaffOperationError) return res.status(error.status).json({ message: error.message });
            console.error("Error fetching Open order count:", error);
            return res.status(500).json({ message: "Failed to fetch Open order count" });
        }
    });

    app.get('/api/orders/deadline-context', isAuthenticated, tenantContext, async(req:any,res)=>{
        try {
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(400).json({message:'Missing organization context'});
            return res.json(await staffOps.read(orderDeadline.id, staffActorFromRequest(req), {}));
        } catch (error) {
            if (error instanceof StaffOperationError) return res.status(error.status).json({message:error.message});
            return res.status(503).json({message:'Organization timezone is unavailable. Retry before accepting a timed deadline.'});
        }
    });

    app.get('/api/orders/intake-policy', isAuthenticated, tenantContext, async (req, res) => {
        try {
            const actor = staffActorFromRequest(req);
            res.set('Cache-Control', 'private, no-store').json({ identifierPolicy: await loadOrderIdentifierPolicy(actor.organizationId) });
        } catch (error) {
            res.status(error instanceof StaffOperationError ? error.status : 500).json({ message: 'Could not load order intake policy.' });
        }
    });

    app.get("/api/orders/:id", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
            const detail = await staffOps.read(orderDetail.id, staffActorFromRequest(req), { orderId: req.params.id, ...(['readiness','summary'].includes(req.query.view) && {view:req.query.view}) });
            if (req.query.view === 'line-editor' && detail && typeof detail === 'object' && 'lineItems' in detail && Array.isArray(detail.lineItems)) {
                return res.json({ ...detail, lineItems: detail.lineItems.map(line => ({
                    ...line, pbv2SnapshotJson: projectOrderLineEditSnapshot(line.pbv2SnapshotJson),
                })) });
            }
            res.json(detail);
        } catch (error) {
            if (error instanceof StaffOperationError) return res.status(error.status).json({message:error.message});
            console.error("Error fetching order:", error);
            res.status(500).json({ message: "Failed to fetch order" });
        }
    });

    const printerTarget = z.object({
        orderId: z.string().min(1).max(128),
        lineItemId: z.string().min(1).max(128),
        stationKey: z.enum(["roll", "flatbed"]),
        printerName: z.string().trim().min(1).max(120),
    }).strict();
    const linePrinter = defineStaffProtected({
        id: "orders.lines.assign_printer",
        version: "1",
        description: "Set a production printer for one saved order line.",
        input: printerTarget,
        transports: [{ method: "PATCH", path: "/api/orders/:orderId/line-items/:lineItemId/printer-assignment" }],
        available: canAssignOrderLinePrinter,
        async authorize(actor, input, tx) {
            const [line] = await (tx ?? db).select({ id: orderLineItems.id }).from(orderLineItems)
                .innerJoin(orders, and(eq(orders.id, orderLineItems.orderId), eq(orders.organizationId, actor.organizationId)))
                .where(and(eq(orderLineItems.orderId, input.orderId), eq(orderLineItems.id, input.lineItemId)));
            if (!line) throw new StaffOperationError(404, "Order line not found.");
        },
        effects: ["Save the planned printer or reassign its single independent active production job. Job status and routing stay unchanged."],
        async preview(actor, input, tx) {
            const { line, activeJob, view } = await reviewOrderLinePrinter(tx, actor, input);
            const details = { ...input, currentPrinter: view?.printerName, updatedAt: line.updatedAt, activeJob };
            return { summary: "Assign " + input.printerName + " to this order line", details, revision: workflowRevision(details) };
        },
        async execute(actor, input, tx) {
            const { line, activeJob } = await reviewOrderLinePrinter(tx, actor, input);
            if (activeJob) {
                await staffOps.execute("production.jobs.assign_printer", actor, {
                    jobId: activeJob.id, assignedPrinterName: input.printerName, assignedPrinterId: null,
                }, tx);
            } else {
                await saveOrderLinePrinterPlan(tx, actor, line, {
                    stationKey: input.stationKey, printerName: input.printerName, printerId: null,
                });
            }
            return { jobId: activeJob?.id ?? null };
        },
    });
    staffOps.register(linePrinter);
    app.patch("/api/orders/:orderId/line-items/:lineItemId/printer-assignment", isAuthenticated, tenantContext, async (req, res) => {
        try {
            const actor = staffActorFromRequest(req);
            if (!canAssignOrderLinePrinter(actor)) return res.status(403).json({ message: "You do not have permission to assign printers." });
            const parsed = printerTarget.safeParse({ ...req.body, ...req.params });
            if (!parsed.success) return res.status(400).json({ message: "Choose a printer for this order line's production station." });
            const result = await withOperationalEventScope(
                () => db.transaction(tx => staffOps.execute(linePrinter.id, actor, parsed.data, tx)), { origin: "staff" },
            );
            return res.json(result);
        } catch (error: any) {
            if (error instanceof StaffOperationError || error?.statusCode === 404) {
                return res.status(error instanceof StaffOperationError ? error.status : 404).json({ message: error.message });
            }
            console.error("[OrderLinePrinter] Could not save printer", error);
            return res.status(500).json({ message: "Could not save the printer assignment." });
        }
    });

    const orderTarget = z.object({ orderId: z.string().min(1).max(128) }).strict();
    const reviewedCredit = new WeakMap<StaffOperationTransaction, string>();
    const creditOverride = defineStaffProtected({
        id: 'orders.overrideProductionCredit', version: '1', description: 'Override a production credit hold at the reviewed customer financial position.',
        transports: [{ method: 'POST', path: '/api/orders/:id/credit-override' }],
        input: orderTarget.extend({ reason: z.string().trim().min(1).max(2000), confirmed: z.literal(true) }),
        available: a => canOverrideCustomerCredit(a.organizationRole), authorize: async (a,i,tx) => { await scopedOrder(a.organizationId,i.orderId,tx); },
        effects: ['If held, record an audited exception for this credit position and allow physical production release. No payment is recorded or job routed.'],
        async preview(a,i,tx) {
            const position = await getOrderCreditHold(tx ?? db, { organizationId: a.organizationId, orderId: i.orderId });
            if (tx) reviewedCredit.set(tx, JSON.stringify(position));
            const details = { position, reason: i.reason, actorUserId: a.userId, audit: position.creditHold.held, resultingHold: position.creditHold.held ? { ...position.creditHold, held: false, overrideApplied: true } : position.creditHold };
            return { summary: `Override production credit for order ${i.orderId}`, details, revision: workflowRevision(details) };
        },
        execute: (a,i,tx) => overrideOrderProductionCredit({ ...i, organizationId:a.organizationId, actorUserId:a.userId, actorOrgRole:a.organizationRole }, tx, reviewedCredit.get(tx)),
    });
    staffOps.register(creditOverride);
    app.post("/api/orders/:id/credit-override", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req);
            const actorUserId = getUserId(req.user);
            if (!organizationId || !actorUserId) return res.status(401).json({ message: "Staff authorization required." });
            const actor = staffActorFromRequest(req);
            if (!canOverrideCustomerCredit(actor.organizationRole)) throw new StaffOperationError(403,'Owner or Admin required');
            const creditHold = await db.transaction(tx => staffOps.execute(creditOverride.id, actor, { ...req.body, orderId: req.params.id }, tx));
            return res.json({ creditHold });
        } catch (error: any) {
            if (error instanceof StaffOperationError) return res.status(error.status).json({message:error.message});
            return res.status(error.statusCode || 500).json({ message: error.statusCode ? error.message : "Unable to override credit hold." });
        }
    });

    registerOrderDocumentReads(app, isAuthenticated, tenantContext, {
        order: (org, id) => storage.getOrderById(org, id),
        traveler: getOrderTravelerSource,
        packingSlip: generatePackingSlipHtmlForOrder,
        deliverPdf: async (organizationId, order, req: any) => {
            const [organization] = await db
                .select()
                .from(organizations)
                .where(eq(organizations.id, organizationId))
                .limit(1);

            const artworkRows = await db.select({ orderLineItemId: orderAttachments.orderLineItemId, originalFilename: orderAttachments.originalFilename, fileName: orderAttachments.fileName, role: orderAttachments.role })
                .from(orderAttachments)
                .where(eq(orderAttachments.orderId, order.id));
            const artworkRefs = artworkRows.map((row) => ({ orderLineItemId: row.orderLineItemId, filename: row.originalFilename || row.fileName, role: row.role }));
            const pdfBytes = await generateOrderPdfBytes({ order: order as any, organization, artworkRefs, audience: "staff" });
            await db.insert(auditLogs).values({
                organizationId,
                userId: getUserId(req.user) ?? null,
                userName: req.user?.email || req.user?.username || req.user?.name || null,
                actionType: req.query?.disposition === "download" ? "order_pdf_downloaded" : "order_pdf_previewed",
                entityType: "order",
                entityId: order.id,
                entityName: (order as any).displayNumber || order.orderNumber,
                description: req.query?.disposition === "download"
                    ? `Downloaded order PDF for ${(order as any).displayNumber || order.orderNumber}.`
                    : `Previewed order PDF for ${(order as any).displayNumber || order.orderNumber}.`,
            });

            return pdfBytes;
        },
    });

    const proofPolicyInput = orderTarget.extend({ policy:z.enum(['inherit_default','force_required','bypass']), reason:z.string().max(1000).nullable().optional() });
    async function proofPolicyState(organizationId:string, orderId:string, tx?:StaffOperationTransaction) {
            const query = (tx ?? db)
                .select({
                    id: orders.id,
                    orderNumber: orders.orderNumber,
                    proofApprovalPolicyOverride: orders.proofApprovalPolicyOverride,
                    proofApprovalOverrideReason: orders.proofApprovalOverrideReason,
                    proofApprovalOverrideAt: orders.proofApprovalOverrideAt,
                    proofApprovalOverrideByUserId: orders.proofApprovalOverrideByUserId,
                })
                .from(orders)
                .where(and(eq(orders.id, orderId), eq(orders.organizationId, organizationId)))
                .limit(1);
            const [row] = await (tx ? query.for('update') : query);
            if (!row) throw new StaffOperationError(404,'Order not found');
            return row;
    }
    const proofPolicy = defineStaffProtected({
        id:'orders.setProofPolicy', version:'1', description:'Set or clear the order proof approval policy.', input:proofPolicyInput,
        transports:[{ method:'PATCH',path:'/api/orders/:orderId/proof-policy' }], available:workflowAdmin,
        authorize:async(a,i,tx)=>{await proofPolicyState(a.organizationId,i.orderId,tx);},
        effects:['Update the policy, override reason, actor and time; append the before/after order audit; invalidate the proofing queue when policy changes.'],
        async preview(a,i,tx){const previous=await proofPolicyState(a.organizationId,i.orderId,tx);const inherit=i.policy==='inherit_default';
            const details={previous,policy:i.policy,reason:inherit?null:i.reason?.trim()||null,overrideBy:inherit?null:a.userId,overrideAt:inherit?null:'execution time',invalidateProofQueue:previous.proofApprovalPolicyOverride!==i.policy};
            return {summary:`Set proof policy for order ${previous.orderNumber} to ${i.policy}`,details,revision:workflowRevision(details)};},
        async execute(actor,input,tx){
            const {organizationId,userId:actorUserId}=actor;
            const existingOrder=await proofPolicyState(organizationId,input.orderId,tx);
            const reason=input.reason?.trim()||null;
            const overrideAt=input.policy==='inherit_default'?null:new Date();
            const overrideBy=overrideAt?actorUserId:null;
            const [updatedOrder] = await tx
                .update(orders)
                .set({
                    proofApprovalPolicyOverride: input.policy,
                    proofApprovalOverrideReason: input.policy === "inherit_default" ? null : reason,
                    proofApprovalOverrideAt: overrideAt,
                    proofApprovalOverrideByUserId: overrideBy,
                    updatedAt: new Date().toISOString(),
                } as any)
                .where(and(eq(orders.id, input.orderId), eq(orders.organizationId, organizationId)))
                .returning();
                if (existingOrder.proofApprovalPolicyOverride !== input.policy) {
                    recordOperationalDependency({ organizationId, dependencies: ['proofing.queue'],
                        entityId: updatedOrder.id, origin: 'staff' });
                }
            await tx.insert(auditLogs).values({
                organizationId,
                userId: actorUserId,
                userName: actor.email || null,
                actionType: "UPDATE",
                entityType: "order",
                entityId: existingOrder.id,
                entityName: existingOrder.orderNumber,
                description: input.policy === "bypass"
                    ? "Proof approval bypass enabled for order"
                    : input.policy === "force_required"
                        ? "Proof approval forced for order"
                        : "Proof approval policy reset to product defaults",
                oldValues: {
                    proofApprovalPolicyOverride: existingOrder.proofApprovalPolicyOverride,
                    proofApprovalOverrideReason: existingOrder.proofApprovalOverrideReason,
                    proofApprovalOverrideAt: existingOrder.proofApprovalOverrideAt,
                    proofApprovalOverrideByUserId: existingOrder.proofApprovalOverrideByUserId,
                },
                newValues: {
                    proofApprovalPolicyOverride: input.policy,
                    proofApprovalOverrideReason: input.policy === "inherit_default" ? null : reason,
                    proofApprovalOverrideAt: overrideAt,
                    proofApprovalOverrideByUserId: overrideBy,
                },
                ipAddress: actor.ipAddress || null,
                userAgent: actor.userAgent || null,
            } as any);
            return projectStaffOrder(updatedOrder);
        }
    });
    staffOps.register(proofPolicy);
    app.patch("/api/orders/:orderId/proof-policy", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {
            const actor=staffActorFromRequest(req);
            const updatedOrder=await withOperationalEventScope(()=>db.transaction(tx=>staffOps.execute(proofPolicy.id,actor,{...req.body,orderId:req.params.orderId},tx)),{origin:'staff'});
            return res.json({ success: true, data: updatedOrder, message: "Proof policy updated" });
        } catch (error: any) {
            if(error instanceof StaffOperationError)return res.status(error.status).json({success:false,message:error.message});
            console.error("[PATCH /api/orders/:orderId/proof-policy] Error:", error);
            return res.status(error?.statusCode || 500).json({ success: false, message: error?.message || "Failed to update proof policy" });
        }
    });

    const proofRecipients = defineStaffRead({
        id: 'orders.proofRecipients', description: 'List contact options and the default recipient for order proof delivery. Does not send a proof.',
        input: z.object({ orderId: z.string().min(1).max(128) }).strict(),
        transports: [{ method: 'GET', path: '/api/orders/:orderId/proof-recipients' }],
        pureReadFields: { orderId: 'uuid' }, available: () => true, authorize: () => {},
        async read({ organizationId }, { orderId }) {

            const [orderRow] = await db
                .select({
                    orderId: orders.id,
                    contactId: orders.contactId,
                    billToEmail: orders.billToEmail,
                    billToName: orders.billToName,
                    customerId: orders.customerId,
                    customerName: customers.companyName,
                    customerEmail: customers.email,
                })
                .from(orders)
                .leftJoin(customers, and(eq(orders.customerId, customers.id), eq(customers.organizationId, organizationId)))
                .where(and(eq(orders.id, orderId), eq(orders.organizationId, organizationId)))
                .limit(1);

            if (!orderRow) throw new StaffOperationError(404, 'Order not found');

            const contacts = orderRow.customerId ? await db
                .select({
                    id: customerContacts.id,
                    firstName: customerContacts.firstName,
                    lastName: customerContacts.lastName,
                    email: customerContacts.email,
                    isPrimary: customerContacts.isPrimary,
                    flags: customerContacts.flags,
                })
                .from(customerContacts)
                .where(and(eq(customerContacts.customerId, orderRow.customerId), eq(customerContacts.organizationId, organizationId)))
                .orderBy(desc(customerContacts.isPrimary), asc(customerContacts.lastName), asc(customerContacts.firstName), asc(customerContacts.id)) : [];

            const normalizedContacts = contacts
                .filter((contact) => String(contact.email || "").trim())
                .map((contact) => ({
                    id: contact.id,
                    name: `${contact.firstName || ""} ${contact.lastName || ""}`.trim(),
                    email: String(contact.email || "").trim(),
                    isPrimary: Boolean(contact.isPrimary),
                    isOrderContact: contact.id === orderRow.contactId,
                    isBillingContact: Array.isArray(contact.flags) && contact.flags.includes("billing_contact"),
                }));

            const selected =
                normalizedContacts.find((contact) => contact.isOrderContact) ??
                normalizedContacts.find((contact) => contact.isPrimary) ??
                normalizedContacts.find((contact) => contact.isBillingContact) ??
                (orderRow.billToEmail
                    ? {
                        id: "billing_snapshot",
                        name: orderRow.billToName || orderRow.customerName || "",
                        email: String(orderRow.billToEmail).trim(),
                        isPrimary: false,
                        isOrderContact: false,
                        isBillingContact: true,
                    }
                    : null) ??
                (orderRow.customerEmail
                    ? {
                        id: "customer",
                        name: orderRow.customerName || "",
                        email: String(orderRow.customerEmail).trim(),
                        isPrimary: true,
                        isOrderContact: false,
                        isBillingContact: false,
                    }
                    : null);

            return { defaultRecipient: selected, contacts: normalizedContacts };
        },
    });
    staffOps.register(proofRecipients);
    app.get("/api/orders/:orderId/proof-recipients", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const data = await staffOps.read(proofRecipients.id, staffActorFromRequest(req), { orderId: req.params.orderId });
            return res.json({ success: true, data });
        } catch (error: any) {
            console.error("[GET /api/orders/:orderId/proof-recipients] Error:", error);
            return res.status(error instanceof StaffOperationError ? error.status : 500).json({ success: false, message: error instanceof StaffOperationError ? error.message : 'Failed to load proof recipients' });
        }
    });

    // Print-history logging for an order traveler. Order travelers are not tied
    // to a production job, so we use the existing generic `audit_logs` table
    // (no migration needed) rather than `production_events`.
    app.post("/api/orders/:orderId/traveler-print", isAuthenticated, existingTenantContext, async (req: any, res) => {
        try {
            const { organizationId } = staffActorFromRequest(req);
            const orderId = String(req.params.orderId || "");
            if (!orderId.trim()) return res.status(400).json({ message: "orderId required" });

            const orderRows = await db
                .select({ id: orders.id, orderNumber: orders.orderNumber })
                .from(orders)
                .where(and(eq(orders.organizationId, organizationId), eq(orders.id, orderId)))
                .limit(1);
            const order = orderRows[0];
            if (!order) return res.status(404).json({ message: "Order not found" });

            const userId = getUserId(req.user);
            const userName = [req.user?.firstName, req.user?.lastName].filter(Boolean).join(" ") || req.user?.email || null;

            await db.insert(auditLogs).values({
                organizationId,
                userId: userId ?? null,
                userName,
                actionType: "PRINT",
                entityType: "order",
                entityId: orderId,
                entityName: order.orderNumber,
                description: `Browser reported opening the print dialog for order traveler ${order.orderNumber}`,
            });

            return res.json({ success: true, data: { success: true } });
        } catch (error) {
            if (error instanceof StaffOperationError) return res.status(error.status).json({ message: error.message });
            console.error("Error logging order traveler print:", error);
            return res.status(500).json({ message: "Failed to log order traveler print" });
        }
    });

    app.get("/api/orders/:id/design-billing-visibility", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(500).json({ message: "Missing organization context" });

            const items = await staffOps.read(orderDesignBilling.id, staffActorFromRequest(req), { orderId: req.params.id });

            if (items === null) {
                return res.status(404).json({ message: "Order not found" });
            }

            return res.json({ success: true, data: items, message: "Order design billing visibility loaded" });
        } catch (error) {
            if (error instanceof StaffOperationError) return res.status(error.status).json({message:error.message});
            console.error("[GET /api/orders/:id/design-billing-visibility] Failed", error);
            return res.status(500).json({ message: "Failed to load order design billing visibility" });
        }
    });

    app.get("/api/orders/:id/ups-payer", isAuthenticated, tenantContext, async (req: any, res) => {
        const organizationId = getRequestOrganizationId(req);
        if (!organizationId || !getUserId(req.user)) return res.status(401).json({ message: "User not authenticated" });
        res.set("Cache-Control", "private, no-store");
        try {
            return res.json({ data: await staffOps.read(orderUpsPayer.id, staffActorFromRequest(req), { orderId: req.params.id }) });
        } catch (error) {
            if (error instanceof StaffOperationError) return res.status(error.status).json({message:error.message});
            if (error instanceof FulfillmentHttpError) return res.status(error.status).json({ code: error.code, message: error.message });
            return res.status(500).json({ message: "Could not load the Order UPS payer." });
        }
    });

    async function prepareDirectOrderEntry(organizationId: string, userId: string, organizationRole: string, body: Record<string, any>) {
            const { upsPayer: rawUpsPayer, ...fields } = body;
            const upsPayer = rawUpsPayer === undefined ? undefined : parseUpsPayerInput(rawUpsPayer);
            // Validate the order data (excluding line items for now)
            const { lineItems, idempotencyKey: _bodyIdempotencyKey, creditOverride, creditOverrideReason, jobNumber: _callerJobNumber, ...orderFields } = fields;

            if (!lineItems || !Array.isArray(lineItems) || lineItems.length === 0) {
                return { invalid: { success: false, message: "At least one line item is required", code: "ORDER_LINE_ITEMS_REQUIRED" } } as const;
            }

            const quoteLinkageFields = ["quoteId", "sourceQuoteId", "sourceQuoteNumber"].filter((field) => {
                const value = orderFields[field];
                return value !== undefined && value !== null && String(value).trim() !== "";
            });
            const linkedLineItemIndex = lineItems.findIndex((item: any) => {
                const value = item?.quoteLineItemId;
                return value !== undefined && value !== null && String(value).trim() !== "";
            });
            if (quoteLinkageFields.length > 0 || linkedLineItemIndex >= 0) {
                return { invalid: {
                    success: false,
                    message: "Direct order creation cannot include quote linkage. Use the quote conversion endpoint for quote-derived orders.",
                    code: "DIRECT_ORDER_QUOTE_LINKAGE_NOT_ALLOWED",
                } } as const;
            }

            for (let index = 0; index < lineItems.length; index += 1) {
                const lineItem = lineItems[index];
                if (!Array.isArray(lineItem?.pendingOrderArtworkAllocations)) continue;
                const uploads = getPendingOrderArtworkUploads(lineItem);
                if (uploads.length === 0) continue;
                const allocation = buildArtworkAllocationStatus({
                    lineQuantity: lineItem.quantity,
                    members: uploads.map((upload) => ({
                        id: upload.uploadId,
                        role: upload.role,
                        productionQuantity: upload.productionQuantity,
                        productionGroupId: upload.productionGroupId,
                    })),
                });
                if (!allocation.valid) {
                    return { invalid: {
                        success: false,
                        message: `Artwork allocation for line ${index + 1} is unresolved: ${allocation.issue}`,
                        code: "ARTWORK_ALLOCATION_UNRESOLVED",
                        allocation,
                    } } as const;
                }
            }

            const resolvedIdentity = await resolveOrderCustomerContactIds({
                organizationId,
                customerId: orderFields.customerId,
                contactId: orderFields.contactId,
                preserveExplicitCustomerClear: orderFields.customerId === null,
            });
            orderFields.customerId = resolvedIdentity.customerId;
            orderFields.contactId = resolvedIdentity.contactId;

            // Load organization for tax settings
            const [org] = await db
                .select()
                .from(organizations)
                .where(eq(organizations.id, organizationId))
                .limit(1);

            if (!org) {
                throw Object.assign(new Error("Organization not found"), { statusCode: 500 });
            }

            const identifiers = requireOrderIdentifiers(orderIdentifierPolicyFromSettings(org.settings), orderFields);
            if(orderFields.taxOverrideMode === 'exempt' && !hasAdminOrOwnerOperationalRole(organizationRole))
                throw new StaffOperationError(403,'Order tax treatment requires an owner or administrator.');
            const orgTaxSettings = getOrganizationTaxSettings(org);
            const proofApprovalLockEnabled = resolveProofApprovalLockEnabledFromOrgPreferences((org.settings as any)?.preferences);
            const proofingPolicy = resolveProofingPolicyFromOrgPreferences((org.settings as any)?.preferences);

            // Load customer for tax calculation (if applicable)
            let customer = null;
            if (orderFields.customerId || orderFields.contactId) {
                [customer] = await db
                    .select()
                    .from(customers)
                    .where(and(
                        eq(customers.id, orderFields.customerId),
                        eq(customers.organizationId, organizationId)
                    ))
                    .limit(1);
            }

            // Load products for each line item to get isTaxable flag
            const productIds = Array.from(new Set(lineItems.map((item: any) => item.productId)));
            const productMap = new Map<string, typeof products.$inferSelect>();
            for (const productId of productIds) {
                const [product] = await db
                    .select()
                    .from(products)
                    .where(and(eq(products.id, productId), eq(products.organizationId, organizationId)))
                    .limit(1);
                if (product) {
                    productMap.set(productId, product);
                }
            }

            // Prepare line items with tax info (including tax category for SaaS tax)
            const lineItemsForTaxCalc: LineItemInput[] = lineItems.map((item: any) => {
                const product = productMap.get(item.productId);
                const fallbackTotal = Number(item.totalPrice ?? item.linePrice ?? 0);
                const baseCalculatedTotalCents = Number.isFinite(Number(item?.pbv2SnapshotJson?.pricing?.totalCents))
                    ? Math.round(Number(item.pbv2SnapshotJson.pricing.totalCents))
                    : Math.round((Number.isFinite(fallbackTotal) ? fallbackTotal : 0) * 100);
                const effectivePricing = resolvePersistedLineItemPricing({
                    baseCalculatedTotalCents,
                    quantity: item.quantity,
                    body: item,
                    specsJson: item.specsJson,
                    legacyOverridePriceCents: item.overridePriceCents,
                });
                return {
                    productId: item.productId,
                    variantId: item.variantId || null,
                    linePrice: effectivePricing.effectiveTotalCents / 100,
                    isTaxable: product?.isTaxable ?? true,
                    taxCategoryId: (item as any).taxCategoryId || null,
                };
            });

            // Get ship-to address from customer if available (for SaaS tax zones)
            const shipTo = customer
                ? {
                    country: (customer as any).country || "US",
                    state: (customer as any).state || org.settings?.timezone?.split("/")[0] || "CA",
                    city: (customer as any).city,
                    postalCode: (customer as any).postalCode,
                }
                : null;

            orderFields.discount = validateDirectOrderDiscount(
                orderFields.discount,
                lineItemsForTaxCalc.reduce((sum, item) => sum + item.linePrice, 0),
            );
            // Calculate totals with tax (async for SaaS tax zone lookup)
            const totalsResult = await calculateQuoteOrderTotals(
                lineItemsForTaxCalc,
                orgTaxSettings,
                customer,
                null, // shipFrom - use org address if needed later
                shipTo,
                orderFields.taxOverrideMode === "exempt" ? {mode:"exempt"} : undefined,
                orderFields.discount,
            );

            // Merge tax data into line items
            const proofApprovalManualOverrideIndexes: number[] = [];
            const lineItemsWithTax = lineItems.map((item: any, index: number) => {
                const taxData = totalsResult.lineItemsWithTax[index];
                const product = productMap.get(item.productId);
                const proofApproval = resolveLineItemProofApprovalRequirement({
                    productRequiresProofApproval: Boolean(product?.requiresProofApproval),
                    requestedRequiresProofApproval: typeof item.requiresProofApproval === "boolean" ? item.requiresProofApproval : undefined,
                    proofApprovalLockEnabled,
                    proofingPolicy,
                    customerRequiresProofApproval: customer?.alwaysRequireProof === true,
                });
                if (proofApproval.manualOverride) {
                    proofApprovalManualOverrideIndexes.push(index);
                }
                return {
                    ...item,
                    requiresProofApproval: proofApproval.requiresProofApproval,
                    taxAmount: taxData.taxAmount,
                    isTaxableSnapshot: taxData.isTaxableSnapshot,
                };
            });

            // Sanitize timestamp fields to avoid Drizzle toISOString errors
            const sanitizeDateField = (value: any): string | null => {
                if (!value) return null;
                if (value instanceof Date) return value.toISOString();
                if (typeof value === 'string') return value;
                return null;
            };

            // Generate customer/shipping snapshot if customerId is provided
            let snapshotData: Record<string, any> = {};
            if (orderFields.customerId) {
                try {
                    snapshotData = await snapshotCustomerData(
                        organizationId,
                        orderFields.customerId,
                        orderFields.contactId || null,
                        orderFields.shippingMethod || null,
                        orderFields.shippingMode || null
                    );
                } catch (error) {
                    console.error('[OrderCreation] Snapshot failed:', error);
                    // Continue without snapshot - fields will be null
                }
            }

            // Create order with line items and tax totals
            const creation = { organizationId, actorUserId: userId, actorOrgRole: organizationRole, creditOverride: creditOverride === true, creditOverrideReason: creditOverrideReason ?? null, upsPayer, payload: {
                ...orderFields,
                ...identifiers,
                dueDate: sanitizeDateField(orderFields.dueDate),
                promisedDate: sanitizeDateField(orderFields.promisedDate),
                requestedDueDate: sanitizeDateField(orderFields.requestedDueDate),
                productionDueDate: sanitizeDateField(orderFields.productionDueDate),
                shippedAt: sanitizeDateField(orderFields.shippedAt),
                createdByUserId: userId,
                lineItems: lineItemsWithTax,
                // Tax totals
                taxRate: totalsResult.taxRate,
                taxAmount: totalsResult.taxAmount,
                taxableSubtotal: totalsResult.taxableSubtotal,
                // Snapshot fields
                status: orderFields.status || 'new',
                ...snapshotData,
                trackingNumber: orderFields.trackingNumber || undefined,
                carrier: orderFields.carrier === undefined ? undefined : shippingCarrierSchema.parse(orderFields.carrier),
                carrierAccountNumber: orderFields.carrierAccountNumber || undefined,
                shippingInstructions: orderFields.shippingInstructions || undefined,
            } };
            return {creation, org, lineItems, lineItemsWithTax, proofApprovalManualOverrideIndexes, totalsResult} as const;
    }

    async function dispatchOrderEffects(scope:CreateScope) {
        const [saved]=await db.select({id:orders.id,orderNumber:orders.orderNumber}).from(orders).where(and(eq(orders.organizationId,scope.organizationId),eq(orders.id,scope.orderId))).limit(1);
        if(!saved) return;
        const [user]=await db.select({first:users.firstName,last:users.lastName,email:users.email}).from(users).where(eq(users.id,scope.actorUserId)).limit(1);
        const actorName=[user?.first,user?.last].filter(Boolean).join(' ')||user?.email||scope.actorUserId;
        return drainOrderCreateEffects(scope,actorName,{
            async promote(_scope, step, checkpointLink) {
                const { upload } = step;
                let source: Parameters<typeof persistOrderAttachment>[0]['source'] = {
                    kind: 'upload-session', uploadId: upload.uploadId, expectedPurpose: 'order-attachment', expectedParentId: saved.id,
                };
                if (upload.chatSource) {
                    const original = await readChatOrderArtwork({
                        organizationId: scope.organizationId, userId: scope.actorUserId, conversationId: upload.chatSource.conversationId,
                    }, upload.uploadId, step.lineIndex + 1, upload.role, upload.chatSource);
                    source = { kind: 'buffer', buffer: original.buffer, originalFilename: original.filename, mimeType: original.mimeType };
                }
                await persistOrderAttachment({
                    organizationId: scope.organizationId, orderId: saved.id, orderNumber: saved.orderNumber, orderLineItemId: step.lineId,
                    userId: scope.actorUserId, userName: actorName, requestedTarget: step.storageTarget, role: upload.role,
                    productionQuantity: upload.productionQuantity, productionGroupId: upload.productionGroupId, side: 'na', isPrimary: false,
                    checkpointLink, source,
                });
            },
            async finish(_scope,step,id){const [attachment]=await db.select().from(orderAttachments).where(and(eq(orderAttachments.orderId,saved.id),eq(orderAttachments.orderLineItemId,step.lineId),eq(orderAttachments.id,id))).limit(1);
                if(!attachment) throw new Error('Attachment not found');await kickoffOrderPdfThumbnailProcessing({organizationId:scope.organizationId,attachment,logLabel:'DirectOrderPendingArtwork'});await createOriginalLineItemFileFromOrderAttachment({organizationId:scope.organizationId,orderId:saved.id,lineItemId:step.lineId,attachment,userId:scope.actorUserId});}
        });
    }
    async function dispatchCommittedOrderEffects(scope: CreateScope) {
        try {
            const result = await dispatchOrderEffects(scope);
            if (result?.retryAt) wakeStaffRecovery('ORDER_CREATE_EFFECTS', result.retryAt.getTime());
            return result;
        } catch (error) {
            wakeStaffRecovery('ORDER_CREATE_EFFECTS', Date.now() + ORDER_EFFECT_RETRY_MS);
            throw error;
        }
    }
    app.locals.recoverPendingOrderCreateEffects = () => recoverPendingOrderEffects(async scope => (await dispatchOrderEffects(scope))?.retryAt);
    const prepareConfiguredEntry = async (actor:StaffOperationActor,input:z.infer<typeof orderEntryInput>) => {
        const priced = await pricedOrderEntry(actor.organizationId,actor.userId,input,actor.sourceContext);
        await reconcileCustomerPrices(actor,input,priced);
        const prepared = await prepareDirectOrderEntry(actor.organizationId,actor.userId,actor.organizationRole??'',{...input.header,lineItems:priced.lines.map(l=>l.native)});
        if(prepared.invalid) throw new StaffOperationError(400,prepared.invalid.message);
        const route = (input.routeAfterSave ?? normalizeOrderSaveRoutingMode((prepared.org.settings as any)?.preferences?.orders?.saveRoutingMode)) === 'route_eligible';
        const details = { customer:priced.customer??null,contact:priced.contact??null,header:{...input.header,label:prepared.creation.payload.label,...(input.header.poNumber !== undefined && {poNumber:prepared.creation.payload.poNumber})},...(input.printedTotalCents!=null && {printedTotalCents:input.printedTotalCents,acceptedHeaderDifference:input.acceptHeaderDifference===true}),route,lines:priced.lines.map((l,i)=>({...l.detail,requiresProofApproval:prepared.lineItemsWithTax[i].requiresProofApproval})),tax:prepared.totalsResult.taxAmount,total:prepared.totalsResult.total };
        const chatArtwork = new Map(priced.lines.flatMap(line => line.chatArtwork.map(file => [file.id, file.source] as const)));
        return {prepared,details,route,chatArtwork};
    };
    const pricedEntries = new WeakMap<StaffOperationTransaction,{key:string;value:Awaited<ReturnType<typeof prepareConfiguredEntry>>}>();
    async function persistDirectEntry(tx:StaffOperationTransaction,prepared:Awaited<ReturnType<typeof prepareConfiguredEntry>>['prepared'],route:boolean,target:string|null,userName?:string|null,
        chatArtwork?: ReadonlyMap<string, ReviewedChatArtwork>) {
        const {creation,lineItems,proofApprovalManualOverrideIndexes}=prepared;
        const {organizationId,actorUserId:userId}=creation;
        const order=await canonicalOrderOperations.createCommercialOrder(creation,tx);
        if(order.lineItems?.length!==lineItems.length) throw new StaffOperationError(409,'Could not match every saved line to the order submission.');
        await canonicalOrderOperations.auditCreatedOrder(creation,order,tx);
        await tx.insert(auditLogs).values({organizationId,userId,userName,actionType:'CREATE',entityType:'order',entityId:order.id,entityName:order.orderNumber,description:`Created order ${order.orderNumber}`,newValues:projectStaffOrder(order)});
        for(const index of proofApprovalManualOverrideIndexes){const line=order.lineItems[index];await createProofApprovalManualOverrideAuditLog({organizationId,userId,userName,entityType:'order_line_item',entityId:line.id,entityName:line.description,executor:tx});}
        const effectLines = order.lineItems.map((line, i) => ({
            id: line.id,
            uploads: getPendingOrderArtworkUploads(lineItems[i]).map(upload => ({ ...upload, chatSource: chatArtwork?.get(upload.uploadId) })),
        }));
        await enqueueOrderCreateEffects(tx,{organizationId,actorUserId:userId,orderId:order.id},planOrderCreateEffects(effectLines,route,target));
        return order;
    }
    const entryKey=(actor:StaffOperationActor,input:z.infer<typeof orderEntryInput>)=>JSON.stringify([actor.organizationId,actor.userId,input]);
    const configuredCreate = defineStaffProtected({id:'orders.createConfigured',description:'Direct sales order from a chat-uploaded customer PO or staff instructions. No inbound record required. Use orders.checkEntryFields for tenant-specific Job Label (header.label) and customer PO (header.poNumber) requirements. Use supplied identifiers only. Supply poLine when entering lines from a customer PO document or reviewing customer-stated prices. Compare discrepancies with orders.compareCustomerPrices before GO. Assign active New Chat artwork by attachment ID on each intended line.',version:'1',input:orderEntryInput,
        inputGuidance: { 'lines[].uploads': 'Use attachmentId for an active file in this conversation. Assign each file to its intended line explicitly. Use uploadId only for a finalized staff order upload. Omit uploads when proceeding without artwork.' },
        choices:actor=>({choiceReads:[compareCustomerPrices.id,investigateOrderEntry.id,orderEntryChoices.id,...(actor.permissions.includes('assistant.orders.create')?[previousOrderEntry.id]:[])]}),
        transports:[{method:'POST',path:'/api/orders'}],available:()=>true,authorize:()=>{},effects:['Create one numbered commercial order with its priced lines and audits','Queue initial proof reconciliation, staged artwork promotion, and the reviewed routing choice'],
        authorizeReceipt:async(actor,input,tx)=>{
            const req=prepareStaffOrderCreateRequest(actor.organizationId,actor.userId,input.requestId,buildOrderCreationFingerprint({route:'POST /api/orders',body:input}));
            const receipt=await readStaffOrderCreateReceipt(req,tx);
            if(!receipt) throw new StaffOperationError(404,'Order creation receipt not found.');
            const [order]=await (tx??db).select({id:orders.id}).from(orders).where(and(eq(orders.organizationId,actor.organizationId),eq(orders.id,receipt.orderId))).limit(1);
            if(!order) throw new StaffOperationError(404,'Order no longer available.');
        },
        async preview(actor,input,tx){const value=await prepareConfiguredEntry(actor,input);if(tx) pricedEntries.set(tx,{key:entryKey(actor,input),value});
            const decisions = input.lines.flatMap((line,index)=>line.resolution && line.poLine ? [
                'PO line '+line.poLine.number+': '+(line.resolution.basis==='customer'?'negotiated':'catalog')+' $'+(value.details.lines[index].totalCents/100).toFixed(2),
            ]:[]);
            const summary = 'Create an order with '+value.details.lines.length+' priced lines, total '+value.details.total+'.';
            return {summary:decisions.length ? summary+' Reviewed selling prices: '+decisions.join(', ').slice(0,1700)+'.' : summary,details:value.details,revision:createHash('sha256').update(JSON.stringify(value.details)).digest('hex')};},
        async execute(actor,input,tx){
            const staffRequest=prepareStaffOrderCreateRequest(actor.organizationId,actor.userId,input.requestId,buildOrderCreationFingerprint({route:'POST /api/orders',body:input}));
            const {runStaffOrderCreateInTransaction}=await import('../services/orders/staffOrderCreateRequests');
            const result=await runStaffOrderCreateInTransaction(tx,staffRequest,async executor=>{
                const pin=pricedEntries.get(tx);pricedEntries.delete(tx);
                if(pin && pin.key!==entryKey(actor,input)) throw new StaffOperationError(409,'Order input changed.');
                const {prepared,details,route,chatArtwork}=pin?.value??await prepareConfiguredEntry(actor,input);
                const saved=await persistDirectEntry(executor,prepared,route,null,actor.email,chatArtwork);
                if(Math.round(Number(saved.total)*100)!==Math.round(Number(details.total)*100)||saved.lineItems?.length!==input.lines.length||saved.lineItems.some((l,i)=>Math.round(Number(l.totalPrice)*100)!==details.lines[i].totalCents)) throw new StaffOperationError(409,'Saved order differs from the reviewed lines or total.');
                const scope={organizationId:actor.organizationId,actorUserId:actor.userId,orderId:saved.id};
                afterOperationalCommit(async()=>{try{await dispatchCommittedOrderEffects(scope);}catch{console.warn('[DirectOrderCreate] Committed follow-up remains pending.');}});
                return saved;
            });
            return {success:true,orderId:result.replayed?result.receipt.orderId:result.order.id,followUp:'See the saved order for artwork and routing status.'};
        }
    });
    staffOps.register(compareCustomerPrices);
    app.post('/api/orders/compare-customer-prices',isAuthenticated,tenantContext,async(req,res)=>{
        try { res.json(await staffOps.read(compareCustomerPrices.id,staffActorFromRequest(req),req.body)); }
        catch(e){res.status(e instanceof StaffOperationError?e.status:500).json({message:e instanceof StaffOperationError?e.message:'Could not compare customer prices.'});}
    });
    staffOps.register(configuredCreate);staffOps.register(orderEntryChoices);staffOps.register(investigateOrderEntry);staffOps.register(previousOrderEntry);
    app.post('/api/orders/check-entry-fields',isAuthenticated,tenantContext,async(req:any,res)=>{try{res.json(await staffOps.read(investigateOrderEntry.id,staffActorFromRequest(req),req.body));}catch(e){res.status(e instanceof StaffOperationError?e.status:500).json({message:'Could not check order fields.'});}});
    app.get('/api/assistant/conversations/:conversationId/order-entry',isAuthenticated,tenantContext,async(req:any,res)=>{try{const actor=staffActorFromRequest(req);res.json(await staffOps.read(previousOrderEntry.id,{...actor,sourceContext:{conversationId:req.params.conversationId,activeAttachmentIds:[]}},{}));}catch(e){res.status(e instanceof StaffOperationError?e.status:500).json({message:'Order preparation unavailable.'});}});
    app.get('/api/orders/entry-choices/:productId',isAuthenticated,tenantContext,async(req:any,res)=>{try{const selections=req.query.selections?JSON.parse(req.query.selections):undefined;res.json(await staffOps.read(orderEntryChoices.id,staffActorFromRequest(req),{productId:req.params.productId,selections}));}catch(e){res.status(e instanceof StaffOperationError?e.status:400).json({message:'Order entry choices unavailable.'});}});
    app.post("/api/orders", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
            const userId = getUserId(req.user);
            if (!userId) return res.status(401).json({ success: false, message: "User not authenticated", code: "UNAUTHENTICATED" });
            if(req.body?.requestId && Array.isArray(req.body.lines)) {
                const actor=staffActorFromRequest(req);
                return res.json(await withOperationalEventScope(()=>db.transaction(tx=>staffOps.execute(configuredCreate.id,actor,req.body,tx)),{origin:'staff'}));
            }
            // Old unkeyed clients retain fresh-submit semantics, but every write gets a durable receipt.
            const key = extractOrderCreationIdempotencyKey(req) ?? randomUUID();
            const staffRequest = prepareStaffOrderCreateRequest(organizationId, userId, key,
                buildOrderCreationFingerprint({ route: "POST /api/orders", body: req.body }));
            {
                const receipt = await readStaffOrderCreateReceipt(staffRequest);
                if (receipt) {
                    const recovered = await recoverStaffOrderCreateResult(organizationId, receipt);
                    return sendDirectOrderCreateResult(res, recovered, receipt.followUpVerified ? undefined : unverifiedOrderFollowUp, true);
                }
            }
            const prepared = await prepareDirectOrderEntry(organizationId,userId,String(req.actorOrgRole ?? req.orgRole ?? ''),req.body);
            if (prepared.invalid) return res.status(400).json(prepared.invalid);
            const mode=req.body.routeAfterSave==='save_only'||req.body.routeAfterSave==='route_eligible'?req.body.routeAfterSave:normalizeOrderSaveRoutingMode((prepared.org.settings as any)?.preferences?.orders?.saveRoutingMode);
            const target=typeof req.body.requestedStorageTarget==='string'?req.body.requestedStorageTarget:typeof req.body.storageTarget==='string'?req.body.storageTarget:null;
            const actorName=[req.user.firstName,req.user.lastName].filter(Boolean).join(' ')||req.user.email;
            const result = await runStaffOrderCreateRequest(staffRequest, tx =>
                    persistDirectEntry(tx,prepared,mode==='route_eligible',target,actorName),
                ).catch(async error => {
                    // A failed COMMIT acknowledgment may still leave a durable receipt.
                    // If there is no confirmed receipt, preserve the original failure.
                    if (error?.statusCode === 409) throw error;
                    const receipt = await readStaffOrderCreateReceipt(staffRequest).catch(() => null);
                    if (receipt) return { receipt, replayed: true } as const;
                    throw error;
                });
                if (result.replayed) {
                    const recovered = await recoverStaffOrderCreateResult(organizationId, result.receipt);
                    return sendDirectOrderCreateResult(res, recovered, result.receipt.followUpVerified ? undefined : unverifiedOrderFollowUp, true);
                }
            const order: OrderWithFollowUp=result.order;
            try {
                const followUp=await dispatchCommittedOrderEffects({organizationId,actorUserId:userId,orderId:order.id});
                if(followUp?.warnings.length) order.attachmentPromotionWarnings=followUp.warnings;
                if(followUp?.routingResult) order.routingResult=followUp.routingResult;
                return sendDirectOrderCreateResult(res,order,followUp?.verified?undefined:unverifiedOrderFollowUp);
            } catch {
                console.warn('[DirectOrderCreate] Committed follow-up remains pending.',{orderId:order.id});
                return sendDirectOrderCreateResult(res, order, unverifiedOrderFollowUp);
            }
        } catch (error) {
            if (error instanceof OrderIdentifierRequiredError) return res.status(error.status).json({success:false,code:error.code,message:error.message});
            if (error instanceof StaffOperationError) return res.status(error.status).json({success:false,message:error.message});
            if (error instanceof FulfillmentHttpError) return res.status(error.status).json({ success: false, code: error.code, message: error.message });
            if (error instanceof CustomerCreditPolicyError) {
                return res.status(409).json({
                    success: false,
                    message: error.message,
                    code: error.code,
                    details: error.details,
                });
            }
            if (error instanceof OrderDeadlineValidationError) return res.status(400).json({code:error.code,message:error.message});
            if (error instanceof z.ZodError) {
                console.error("Zod validation error:", error.errors);
                return res.status(400).json({ success: false, message: fromZodError(error).message, code: "ORDER_VALIDATION_ERROR" });
            }
            if ((error as any)?.code === "IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD") {
                return res.status(409).json({ success: false, message: (error as Error).message, code: (error as any).code });
            }
            if (error instanceof OrderIdentityError) {
                const statusCode = error.code === "ORDER_CONTACT_CUSTOMER_CONFLICT"
                    ? 409
                    : error.code === "ORDER_CUSTOMER_NOT_FOUND" || error.code === "ORDER_CONTACT_NOT_FOUND"
                        ? 404
                        : 400;
                return res.status(statusCode).json({ success: false, message: error.message, code: error.code });
            }
            if ((error as any)?.statusCode) {
                return res.status((error as any).statusCode).json({
                    success: false,
                    message: (error as Error).message,
                    code: (error as any)?.code || "ORDER_CREATE_ERROR",
                });
            }
            console.error("Error creating order:", error);
            res.status(500).json({
                success: false,
                message: "Failed to create order",
                error: (error as Error).message,
                code: "ORDER_CREATE_FAILED",
            });
        }
    });

    const reviewedRouting = new WeakMap<StaffOperationTransaction,string>();
    const routeEligible = defineStaffProtected({
        id:'orders.routeEligibleLineItems', version:'1', description:'Route eligible order lines to Design, Proofing or Prepress after saving.', input:orderTarget,
        transports:[{method:'POST',path:'/api/orders/:orderId/route-eligible-line-items'}], available:()=>true,
        authorize:async(a,i,tx)=>{await scopedOrder(a.organizationId,i.orderId,tx);},
        effects:['Apply each reviewed workflow and owner change; synchronize parent order status, reconcile sessions and jobs, record route audits and emit queue updates. Blocked or skipped lines stay unchanged.'],
        async preview(a,i,tx){
            const inspect=async(t:StaffOperationTransaction)=>{
                const state:Record<string,unknown>[]=[];
                const order=await scopedOrder(a.organizationId,i.orderId,t);
                const results=await routeEligibleOrderLineItems(t,{...i,organizationId:a.organizationId,actorUserId:a.userId,actorName:a.email??a.userId,mode:'route_eligible',review:f=>state.push(f)});
                if(tx)reviewedRouting.set(tx,workflowRevision(results));
                const details={orderId:i.orderId,orderNumber:order.orderNumber,orderState:order.state,orderStatus:order.status,canceledAt:order.canceledAt,startedProductionAt:order.startedProductionAt,state,results};
                return {summary:`Route eligible lines for order ${order.orderNumber}`,details,revision:workflowRevision(details)};
            };return tx?inspect(tx):db.transaction(inspect);
        },
        async execute(a,i,tx){
            const [user]=await tx.select({first:users.firstName,last:users.lastName,email:users.email}).from(users).where(eq(users.id,a.userId)).limit(1);
            const results=await routeEligibleOrderLineItems(tx,{...i,organizationId:a.organizationId,actorUserId:a.userId,actorName:[user?.first,user?.last].filter(Boolean).join(' ')||user?.email||a.userId,mode:'route_eligible'});
            const expected=reviewedRouting.get(tx);
            if(expected && expected!==workflowRevision(results))throw new StaffOperationError(409,'Routing results changed. Review the order again.');
            return results;
        },
    });
    staffOps.register(routeEligible);
    app.post("/api/orders/:orderId/route-eligible-line-items", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req);
            const userId = getUserId(req.user);
            if (!organizationId || !userId) return res.status(401).json({ success: false, message: "Authentication and organization context are required." });
            const orderId = String(req.params.orderId);
            const actor=staffActorFromRequest(req);
            const routingResult=await withOperationalEventScope(()=>db.transaction(tx=>staffOps.execute(routeEligible.id,actor,{...req.body,orderId},tx)),{origin:'staff'});
            return res.json({ success: true, data: { orderId, routingResult } });
        } catch (error: any) {
            console.error("[OrderSaveRouting] Failed", error);
            if(error instanceof StaffOperationError)return res.status(error.status).json({success:false,message:error.message});
            return res.status(500).json({ success: false, message: "Order was saved, but routing could not be completed.", error: error?.message });
        }
    });

    app.patch("/api/orders/:id", isAuthenticated, tenantContext, async (req: any, res) => {
        let updateStage = "request_start";
        try {
            updateStage = "resolve_request_context";
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
            const userId = getUserId(req.user);
            if (!userId) return res.status(401).json({ message: "User not authenticated" });
            const userRole = String(req.actorOrgRole ?? req.orgRole ?? '').toLowerCase();
            const acceptedDeadline = Object.hasOwn(req.body, "acceptedDeadline")
                ? orderDeadlineSchema.nullable().parse(req.body.acceptedDeadline)
                : undefined;
            if (acceptedDeadline !== undefined) {
                if (Object.keys(req.body).length !== 1) {
                    return res.status(400).json({ message: "Save the production due date separately from other order fields." });
                }
                if (!staffActorFromRequest(req).permissions.includes('assistant.orders.update_editable')) {
                    return res.status(403).json({ message: "You do not have permission to edit order dates." });
                }
                delete req.body.acceptedDeadline;
            }

            const rawUpsPayer = req.body.upsPayer;
            delete req.body.upsPayer;
            const upsPayer = rawUpsPayer === undefined ? undefined : parseUpsPayerInput(rawUpsPayer);

            // Safe per-order billing readiness policy updates
            if(!upsPayer&&commercialFields.safeParse(req.body).success&&Object.keys(req.body).some(k=>['customerId','contactId','discount','taxOverrideMode','taxRateOverride','taxOverrideReason','billingReadyPolicy'].includes(k))){const actor=staffActorFromRequest(req);return res.json(await withOperationalEventScope(()=>db.transaction(tx=>staffOps.execute(commercialHeader.id,actor,{orderId:req.params.id,changes:req.body},tx)),{origin:'staff'}));}
            if (req.body.billingReadyPolicy !== undefined) {
                const isAdminOrOwnerResult = ['owner', 'admin'].includes(String(userRole).toLowerCase());
                if (!isAdminOrOwnerResult) {
                    return res.status(403).json({ message: 'Not authorized to update billing readiness policy' });
                }

                const value = req.body.billingReadyPolicy;
                const allowed = ['all_line_items_done', 'manual', 'none'];
                if (value !== null && value !== undefined && (typeof value !== 'string' || !allowed.includes(value))) {
                    return res.status(400).json({ message: `Invalid billingReadyPolicy. Must be one of: ${allowed.join(', ')} or null` });
                }
            }

            // BLOCK status changes - must use /transition endpoint
            if (req.body.status !== undefined) {
                return res.status(400).json({
                    message: "Status changes must use the /api/orders/:id/transition endpoint for proper validation and side effects.",
                    code: "USE_TRANSITION_ENDPOINT"
                });
            }

            // BLOCK state changes - TitanOS state transitions should also use /transition endpoint
            // (Production scheduling and other side effects depend on proper state transitions)
            if (req.body.state !== undefined) {
                return res.status(400).json({
                    message: "State changes must use the /api/orders/:id/transition endpoint for proper validation and side effects.",
                    code: "USE_TRANSITION_ENDPOINT"
                });
            }

            // Get order to check current status
            updateStage = "load_existing_order";
            const existingOrder = await storage.getOrderById(organizationId, req.params.id);
            if (!existingOrder) {
                return res.status(404).json({ message: "Order not found" });
            }

            // An Order header save is not a fulfillment mutation.  Normalize
            // legacy aliases (Shipping -> ship) and omit an equivalent method
            // before enforcing the terminal reversal guard.  Real Ship /
            // Pickup / Delivery transitions still go through that guard.
            const fulfillmentMethodPatch = normalizeOrderPatchFulfillmentMethod(req.body, existingOrder.shippingMethod);
            if (fulfillmentMethodPatch.error) {
                return res.status(400).json({ message: fulfillmentMethodPatch.error });
            }
            if (fulfillmentMethodPatch.unchanged) {
                delete req.body.shippingMethod;
            } else if (fulfillmentMethodPatch.shippingMethod !== undefined) {
                req.body.shippingMethod = fulfillmentMethodPatch.shippingMethod;
            }

            if (!fulfillmentMethodPatch.unchanged) {
                updateStage = "validate_fulfillment_method";
                await canonicalFulfillmentOperations.assertFulfillmentMethodChangeAllowed(organizationId, req.params.id, req.body.shippingMethod);
            }

            // Normalize an explicitly submitted shipping change only. Header-only
            // PATCHes on pickup orders must not gain a synthetic financial field.
            if (req.body.carrier !== undefined) req.body.carrier = shippingCarrierSchema.parse(req.body.carrier);
            const normalizedShipping = normalizeOrderPatchShipping(req.body, existingOrder.shippingMethod);
            if (normalizedShipping.error) {
                return res.status(400).json({ message: normalizedShipping.error });
            }
            if (normalizedShipping.shippingCents !== undefined) {
                req.body.shippingCents = normalizedShipping.shippingCents;
            }

            // Completion is operational history, not a blanket commercial lock.
            // State transitions remain on their dedicated route and every field
            // change below is auditable; Admin/Owner authorize consequential
            // post-completion corrections.
            const isCanceled = isCanceledOrder(existingOrder);
            const isCompleted = !isCanceled && (
                existingOrder.status === 'completed' ||
                existingOrder.state === 'closed' ||
                existingOrder.state === 'production_complete'
            );
            const terminalPatchClassification = classifyTerminalOrderPatch(upsPayer === undefined ? req.body : { ...req.body, upsPayer });

            if (isCanceled && terminalPatchClassification === "high_risk") {
                return res.status(403).json({
                    message: "Cancelled orders allow metadata corrections, but commercial or customer-identity changes require the dedicated recovery workflow.",
                    code: "ORDER_CANCELLED_EDIT_RESTRICTED",
                });
            }

            if (isCompleted && terminalPatchClassification === "high_risk") {
                const isAdminOrOwnerResult = ['owner', 'admin'].includes(userRole);

                if (!isAdminOrOwnerResult) {
                    return res.status(403).json({
                        message: "This completed-order change can affect commercial or customer identity history and requires an Admin or Owner.",
                        code: "ORDER_LOCKED"
                    });
                }

            }

            // Validate customerId if provided
            if (req.body.customerId) {
                const customer = await storage.getCustomerById(organizationId, req.body.customerId);
                if (!customer) {
                    return res.status(400).json({ message: "Invalid customer ID" });
                }

                // Auto-set contactId to primary contact when customer changes
                if (req.body.customerId !== existingOrder.customerId && req.body.contactId === undefined) {
                    // Find primary contact for new customer, or fallback to newest
                    const contacts = await db
                        .select()
                        .from(customerContacts)
                        .where(eq(customerContacts.customerId, req.body.customerId))
                        .orderBy(
                            sql`CASE WHEN ${customerContacts.isPrimary} = true THEN 0 ELSE 1 END`,
                            sql`${customerContacts.createdAt} DESC`
                        );

                    // Set contactId to primary contact or null if none exist
                    req.body.contactId = contacts[0]?.id || null;
                }
            }

            if (req.body.customerId !== undefined || req.body.contactId !== undefined) {
                updateStage = "resolve_customer_contact";
                const resolvedIdentity = await resolveOrderCustomerContactIds({
                    organizationId,
                    customerId: req.body.customerId !== undefined ? req.body.customerId : existingOrder.customerId,
                    contactId: req.body.contactId !== undefined ? req.body.contactId : existingOrder.contactId,
                    preserveExplicitCustomerClear: req.body.customerId === null || (existingOrder.customerId === null && req.body.customerId === undefined),
                });
                req.body.customerId = resolvedIdentity.customerId;
                req.body.contactId = resolvedIdentity.contactId;
            }

            updateStage = "validate_patch";
            const orderData = updateOrderSchema.parse({
                ...req.body,
                id: req.params.id,
            });
            const { id, ...updateData } = orderData;

            // A mixed commercial/ownership request must keep the full editor workflow.
            if (!upsPayer && Object.keys(req.body).length && Object.keys(req.body).every(key => ['poNumber','label','priority','shippingInstructions','trackingNumber'].includes(key))) {
                const actor = staffActorFromRequest(req);
                return res.json(await withOperationalEventScope(() => db.transaction(tx => staffOps.execute(editOrderMetadata.id, actor, { orderId: id, changes: updateData }, tx)), { origin: 'staff' }));
            }

            // NOTE: updateOrderSchema may strip fields we still support updating via PATCH.
            // Customer/contact changes are validated above and also used for snapshot refresh.
            const updateDataWithCustomer = {
                ...updateData,
                ...(req.body.customerId !== undefined ? { customerId: req.body.customerId } : {}),
                ...(req.body.contactId !== undefined ? { contactId: req.body.contactId } : {}),
            };

            // Get old values for audit
            updateStage = "load_audit_baseline";
            let oldOrder = await storage.getOrderById(organizationId, req.params.id);

            // Determine if we need to refresh snapshots
            const customerChanged = req.body.customerId !== undefined && req.body.customerId !== oldOrder?.customerId;
            const contactChanged = req.body.contactId !== undefined && req.body.contactId !== oldOrder?.contactId;
            const shouldRefreshSnapshot = customerChanged || contactChanged;

            let snapshotData: Record<string, any> = {};
            if (shouldRefreshSnapshot && oldOrder) {
                const finalCustomerId = req.body.customerId !== undefined ? req.body.customerId : oldOrder.customerId;
                const finalContactId = req.body.contactId !== undefined ? req.body.contactId : oldOrder.contactId;
                const finalShippingMethod = req.body.shippingMethod || oldOrder.shippingMethod;
                const finalShippingMode = req.body.shippingMode || oldOrder.shippingMode;

                if (finalCustomerId || finalContactId) {
                    try {
                        updateStage = "refresh_customer_snapshot";
                        snapshotData = await snapshotCustomerData(
                            organizationId,
                            finalCustomerId,
                            finalContactId,
                            finalShippingMethod,
                            finalShippingMode
                        );
                        console.log(`[PATCH /api/orders/${req.params.id}] Refreshed snapshot due to changes`);
                    } catch (error) {
                        console.error('[OrderUpdate] Snapshot refresh failed:', error);
                        // Continue without snapshot refresh
                    }
                }
            }

            // Update order - now returns full OrderWithRelations
            const creditOverride = req.body.creditOverride === true;
            const creditOverrideReason = req.body.creditOverrideReason ?? null;
            delete req.body.creditOverride;
            delete req.body.creditOverrideReason;
            updateStage = "update_editable_header";
            const header = {
                organizationId,
                actorUserId: userId,
                actorOrgRole: userRole,
                creditOverride,
                creditOverrideReason,
                orderId: req.params.id,
                upsPayer,
                allowNonNew: true, // route already enforces its terminal-edit policy
                changes: mergeOrderHeaderWithCustomerSnapshot(updateDataWithCustomer, snapshotData),
            };
            const order = acceptedDeadline === undefined
                ? await canonicalOrderOperations.updateEditableHeader(header)
                : await withOperationalEventScope(() => db.transaction(async tx => {
                    // Preserve the currently saved request, including legacy dates, under the same lock as the write.
                    const [saved] = await tx.select({
                        deadlineJson: orders.deadlineJson, requestedDueDate: orders.requestedDueDate, dueDate: orders.dueDate,
                    }).from(orders).where(and(eq(orders.id, header.orderId), eq(orders.organizationId, organizationId))).for('update');
                    if (!saved) throw new StaffOperationError(404, 'Order not found');
                    const legacyRequested = deadlineCalendarDate(saved.requestedDueDate);
                    const requested = saved.deadlineJson?.requested ?? (legacyRequested ? dateOnlyDeadline(legacyRequested) : null);
                    if (oldOrder) oldOrder = { ...oldOrder, dueDate: saved.dueDate };
                    return canonicalOrderOperations.updateEditableHeader({
                        ...header, changes: { deadlineJson: { requested, accepted: acceptedDeadline } },
                    }, tx);
                }), { origin: 'staff' });

            // If per-order billing policy changed, recompute readiness and return refreshed order.
            if (req.body.billingReadyPolicy !== undefined) {
                try {
                    updateStage = "recompute_billing_readiness";
                    await recomputeOrderBillingStatus({ organizationId, orderId: req.params.id });
                } catch (e) {
                    console.warn('[BillingReady] Recompute after policy change failed:', e);
                }
                const refreshed = await storage.getOrderById(organizationId, req.params.id);
                if (refreshed) {
                    return res.json(projectStaffOrder(refreshed));
                }
            }

            // Create audit log entries
            const userName = `${req.user.firstName || ''} ${req.user.lastName || ''}`.trim() || req.user.email;

            // Structured timeline events (v1): only whitelisted fields, only when values actually changed.
            // Stored in order_audit_log.metadata. Old rows remain supported in the UI.
            if (userId && oldOrder) {
                updateStage = "write_order_field_audit";
                const toNullableString = (v: any): string | null => {
                    if (v == null) return null;
                    const s = String(v);
                    const t = s.trim();
                    return t.length > 0 ? t : null;
                };

                const toDateOnlyIso = (v: any): string | null => {
                    if (!v) return null;
                    try {
                        const d = new Date(String(v));
                        if (!Number.isFinite(d.getTime())) return null;
                        return d.toISOString().split('T')[0];
                    } catch {
                        return null;
                    }
                };

                const mapFulfillmentType = (shippingMethod: any): string | null => {
                    const v = toNullableString(shippingMethod);
                    if (!v) return null;
                    if (v === 'pickup') return 'pickup';
                    if (v === 'deliver') return 'delivery';
                    if (v === 'ship') return 'shipping';
                    return v;
                };

                const displayLabel = `Order ${order.orderNumber}`;
                const nowIso = new Date().toISOString();

                const diffs: Array<{ fieldKey: string; fromValue: any; toValue: any }> = [];

                // Order-level whitelist
                {
                    const from = toNullableString((oldOrder as any).poNumber);
                    const to = toNullableString((order as any).poNumber);
                    if (from !== to) diffs.push({ fieldKey: 'poNumber', fromValue: from ?? '', toValue: to ?? '' });
                }
                {
                    const from = toNullableString((oldOrder as any).label);
                    const to = toNullableString((order as any).label);
                    if (from !== to) diffs.push({ fieldKey: 'jobLabel', fromValue: from ?? '', toValue: to ?? '' });
                }
                {
                    const from = toNullableString((oldOrder as any).contactId);
                    const to = toNullableString((order as any).contactId);
                    if (from !== to) diffs.push({ fieldKey: 'contact', fromValue: from ?? '', toValue: to ?? '' });
                }
                {
                    const from = toNullableString((oldOrder as any).priority);
                    const to = toNullableString((order as any).priority);
                    if (from !== to) diffs.push({ fieldKey: 'priority', fromValue: from, toValue: to });
                }
                {
                    const from = mapFulfillmentType((oldOrder as any).shippingMethod);
                    const to = mapFulfillmentType((order as any).shippingMethod);
                    if (from !== to) diffs.push({ fieldKey: 'fulfillmentType', fromValue: from, toValue: to });
                }
                {
                    const from = toDateOnlyIso((oldOrder as any).promisedDate);
                    const to = toDateOnlyIso((order as any).promisedDate);
                    if (from !== to) diffs.push({ fieldKey: 'promisedDate', fromValue: from, toValue: to });
                }
                {
                    const from = toDateOnlyIso((oldOrder as any).dueDate);
                    const to = toDateOnlyIso((order as any).dueDate);
                    if (from !== to) diffs.push({ fieldKey: 'dueDate', fromValue: from, toValue: to });
                }
                {
                    const from = Boolean((oldOrder as any).billingReadyOverride);
                    const to = Boolean((order as any).billingReadyOverride);
                    if (from !== to) diffs.push({ fieldKey: 'billingReadyOverride', fromValue: from, toValue: to });
                }
                {
                    // In UI this is currently labeled as pickup notes / shipping instructions.
                    // v1 maps it to customerNotes as the closest whitelisted field.
                    const from = toNullableString((oldOrder as any).shippingInstructions);
                    const to = toNullableString((order as any).shippingInstructions);
                    if (from !== to) diffs.push({ fieldKey: 'customerNotes', fromValue: from ?? '', toValue: to ?? '' });
                }

                for (const d of diffs) {
                    await storage.createOrderAuditLog({
                        orderId: order.id,
                        userId,
                        userName,
                        actionType: 'order.field_changed',
                        fromStatus: null,
                        toStatus: null,
                        note: null,
                        metadata: {
                            structuredEvent: {
                                eventType: 'order.field_changed',
                                entityType: 'order',
                                entityId: order.id,
                                displayLabel,
                                fieldKey: d.fieldKey,
                                fromValue: d.fromValue,
                                toValue: d.toValue,
                                actorUserId: userId,
                                createdAt: nowIso,
                            },
                        },
                    });
                }
            }

            updateStage = "respond_success";
            res.json(projectStaffOrder(order));
        } catch (error) {
            if (error instanceof StaffOperationError) return res.status(error.status).json({ message: error.message });
            if (error instanceof FulfillmentHttpError) {
                return res.status(error.status).json({ message: error.message, code: error.code });
            }
            if (error instanceof CustomerCreditPolicyError) {
                return res.status(409).json({ message: error.message, code: error.code, details: error.details });
            }
            if (error instanceof OrderDeadlineValidationError) return res.status(400).json({code:error.code,message:error.message});
            if (error instanceof z.ZodError) {
                return res.status(400).json({ message: fromZodError(error).message });
            }
            if ((error as any)?.code?.startsWith("ORDER_")) {
                return res.status((error as any).statusCode ?? 400).json({ message: (error as Error).message, code: (error as any).code, details: (error as any).details });
            }
            const submittedFields = Object.keys(req.body ?? {})
                .filter((field) => [
                    "poNumber", "dueDate", "promisedDate", "label", "priority",
                    "customerId", "contactId", "shippingMethod", "shippingMode", "shippingCents",
                    "subtotal", "tax", "taxAmount", "total", "discount", "billingReadyPolicy",
                ].includes(field))
                .sort();
            console.error("[OrderUpdate] Failed", {
                orderId: req.params.id,
                stage: updateStage,
                submittedFields,
                errorName: error instanceof Error ? error.name : typeof error,
                errorCode: typeof (error as any)?.code === "string" ? (error as any).code : null,
                errorMessage: error instanceof Error ? error.message : String(error),
            });
            res.status(500).json({ message: "Failed to update order", code: "ORDER_UPDATE_FAILED" });
        }
    });

    // Bulk Line Item Status Update Endpoint
    const bulkLineInput=z.object({orderId:z.string().min(1),status:z.enum(['complete','canceled']),lineItemIds:z.array(z.string().min(1)).optional()}).strict();
    async function scopedBulkOrder(tx:StaffOperationTransaction|typeof db,organizationId:string,orderId:string,lock:boolean){
        const q=tx.select({id:orders.id,number:orders.orderNumber,state:orders.state,status:orders.status}).from(orders).where(and(eq(orders.organizationId,organizationId),eq(orders.id,orderId))).limit(1);
        const [order]=await(lock?q.for('update'):q);if(!order)throw new StaffOperationError(404,'Order not found');return order;
    }
    async function bulkTargets(tx:StaffOperationTransaction,organizationId:string,input:z.infer<typeof bulkLineInput>){
        const order=await scopedBulkOrder(tx,organizationId,input.orderId,true);
        const all=await tx.select({id:orderLineItems.id,description:orderLineItems.description,status:orderLineItems.status,workflowState:orderLineItems.workflowState,updatedAt:orderLineItems.updatedAt}).from(orderLineItems).where(eq(orderLineItems.orderId,order.id)).orderBy(orderLineItems.id).for('update');
        const ids=new Set(input.lineItemIds??[]);const items=all.filter(l=>ids.size?ids.has(l.id):l.status!=='complete'&&l.status!=='canceled');
        if(ids.size&&items.length!==ids.size)throw new StaffOperationError(404,'One or more selected lines do not belong to this order');
        if(items.length&&(order.state==='closed'||order.state==='canceled'))throw new StaffOperationError(409,'Cannot change line status on a closed or canceled order');
        return {order,items};
    }
    const bulkStatus=defineStaffProtected({id:'orders.bulkLineStatus',description:'Complete or cancel selected order lines, or all unfinished lines when no IDs are supplied.',version:'1',input:bulkLineInput,transports:[{method:'PATCH',path:'/api/orders/:orderId/line-items/status'}],available:()=>true,authorize:()=>{},authorizeReceipt:async(actor,input,tx)=>{await scopedBulkOrder(tx??db,actor.organizationId,input.orderId,false);},effects:['Apply each reviewed native workflow transition and reconcile production ownership','Record one bulk timeline event and recompute billing readiness'],
        async preview(actor,input,tx){const inspect=async(executor:StaffOperationTransaction)=>{
            const {order,items}=await bulkTargets(executor,actor.organizationId,input);const changes=[];
            const jobs=items.length?await executor.select({lineItemId:productionJobs.lineItemId,id:productionJobs.id,status:productionJobs.status,station:productionJobs.stationKey,step:productionJobs.stepKey}).from(productionJobs).where(and(eq(productionJobs.organizationId,actor.organizationId),inArray(productionJobs.lineItemId,items.map(l=>l.id)))).orderBy(productionJobs.id).for('update'):[];
            for(const line of items){const next=await transitionLineItemWorkflowState(executor,{organizationId:actor.organizationId,lineItemId:line.id,toState:input.status==='complete'?'completed':'canceled',previewTerminal:true});changes.push({...line,updatedAt:line.updatedAt.toISOString(),next});}
            const details={order,changes,jobs,status:input.status};return {summary:`Mark ${items.length} lines ${input.status} on order ${order.number}`,details,revision:createHash('sha256').update(JSON.stringify(details)).digest('hex')};
        };return tx?inspect(tx):db.transaction(inspect);},
        async execute({organizationId,userId,email},input,tx){const {orderId,status}=input;const {order,items:itemsToUpdate}=await bulkTargets(tx,organizationId,input);

            if (itemsToUpdate.length === 0) {
                return { success: true, message: "No line items to update", updatedCount: 0 };
            }

            const targetState = status === 'complete' ? 'completed' : 'canceled';
                for (const lineItem of itemsToUpdate) {
                    await transitionLineItemWorkflowState(tx, {
                        organizationId,
                        lineItemId: lineItem.id,
                        toState: targetState,
                        actorUserId: userId,
                        metadata: {
                            source: 'bulk_line_item_status_patch',
                            requestedStatus: status,
                        },
                    });
                }
            const [profile]=await tx.select({first:users.firstName,last:users.lastName}).from(users).where(eq(users.id,userId)).limit(1);
            const userName=[profile?.first,profile?.last].filter(Boolean).join(' ')||email;
            await tx.insert(orderAuditLog).values({
                orderId: order.id,
                userId,
                userName,
                actionType: 'bulk_line_item_status_update',
                fromStatus: null,
                toStatus: null,
                note: `Bulk updated ${itemsToUpdate.length} line item(s) to status: ${status}`,
                metadata: {
                    status,
                    count: itemsToUpdate.length,
                    lineItemIds: itemsToUpdate.map(li => li.id),
                },
            });
            
            // Billing readiness recompute (fail-soft)
            try {
                await tx.transaction(async billingTx=>{const recompute = await recomputeOrderBillingStatus({ organizationId, orderId,executor:billingTx });
                if ((recompute as any).updated) {
                        await billingTx.insert(orderAuditLog).values({
                            orderId,
                            userId,
                            userName,
                            actionType: 'order_billing_ready_auto',
                            fromStatus: null,
                            toStatus: null,
                            note: `Billing status auto-updated: ${(recompute as any).from} → ${(recompute as any).to}`,
                            metadata: recompute as any,
                        });
                }
                });
            } catch (e) {
                console.warn('[BillingReady] Recompute failed:', e);
            }

            return {
                success: true,
                message: `Updated ${itemsToUpdate.length} line item(s) to ${status}`,
                updatedCount: itemsToUpdate.length,
            };
        }});
    staffOps.register(bulkStatus);
    app.patch("/api/orders/:orderId/line-items/status",isAuthenticated,tenantContext,async(req:any,res)=>{
        try{const actor=staffActorFromRequest(req);const result=await withOperationalEventScope(()=>db.transaction(tx=>staffOps.execute(bulkStatus.id,actor,{...req.body,orderId:req.params.orderId},tx)));res.json(result);
        } catch (error) {
            if(error instanceof StaffOperationError)return res.status(error.status).json({message:error.message});
            if(error instanceof Error && (error as any).statusCode===409)return res.status(409).json({message:error.message});
            console.error("Error bulk updating line item status:", error);
            res.status(500).json({ message: "Failed to update line item statuses" });
        }
    });

    // Order Status Transition Endpoint
    const transitionInput = z.object({ orderId: z.string().uuid(), toStatus: z.string().trim().min(1).max(100), reason: z.string().trim().max(2000).nullish() }).strict();
    async function transitionPlan(organizationId: string, { orderId, toStatus }: z.infer<typeof transitionInput>, tx?: StaffOperationTransaction) {
            if (['canceled', 'cancelled'].includes(toStatus.toLowerCase())) throw Object.assign(new StaffOperationError(409, 'Use the canonical order cancellation operation.'), { code: 'USE_CANONICAL_CANCELLATION' });
            const executor = tx ?? db;
            if (tx) await lockOrderProductionOverrideLines(tx, organizationId, orderId);
            const query = executor.select().from(orders).where(and(eq(orders.organizationId, organizationId), eq(orders.id, orderId))).limit(1);
            const [order] = await (tx ? query.for('update') : query);
            if (!order) throw new StaffOperationError(404, 'Order not found');
            const lineItems = await executor
                .select()
                .from(orderLineItems)
                .where(eq(orderLineItems.orderId, orderId));

            const attachments = await executor
                .select()
                .from(orderAttachments)
                .where(eq(orderAttachments.orderId, orderId));

                const jobRecords = await executor
                    .select({ id: jobs.id })
                    .from(jobs)
                    .where(eq(jobs.orderId, orderId));
            const jobsCount = jobRecords.length;

            const orgPreferences = await getOrgPreferences(organizationId);

            if (toStatus === 'completed') {
                const requireLineItemsDone = orgPreferences?.orders?.requireLineItemsDoneToComplete ?? true;
                if (requireLineItemsDone) {
                    const incompleteLi = lineItems.filter(li => li.status !== 'complete' && li.status !== 'canceled');
                    if (incompleteLi.length > 0) {
                        throw Object.assign(new StaffOperationError(400, `Cannot complete order: ${incompleteLi.length} line item(s) are not finished.`), {
                            code: 'LINE_ITEMS_NOT_COMPLETE',
                            incompleteCount: incompleteLi.length,
                        });
                    }
                }
            }

            const { validateOrderTransition } = await import('../services/orderTransition');
            const validation = validateOrderTransition(order.status, toStatus, {
                order,
                lineItemsCount: lineItems.length,
                attachmentsCount: attachments.length,
                fulfillmentStatus: order.fulfillmentStatus,
                jobsCount,
                hasShippedAt: !!order.shippedAt,
                orgPreferences,
            });

            if (!validation.ok) {
                throw Object.assign(new StaffOperationError(400, validation.message ?? 'Invalid transition'), { code: validation.code });
            }
            return { order, validation, details: { orderId, number: order.orderNumber, from: order.status, toStatus, jobsCount, attachmentsCount: attachments.length, lines: lineItems.map(l => ({ id: l.id, status: l.status, quantity: l.quantity })).sort((a,b) => a.id.localeCompare(b.id)) } };
    }
    async function scheduleTransitionProduction(tx: StaffOperationTransaction, organizationId: string, orderId: string, userId: string) {
        const { scheduleOrderLineItemsForProduction } = await import('../services/productionScheduling');
        const { syncParentOrderForOperationalChildren } = await import('../services/orderWorkflowSyncService');
        const result = await scheduleOrderLineItemsForProduction({ organizationId, orderId, actorUserId: userId, proofGateExecutor: tx, transactionRunner: { transaction: run => run(tx) }, syncParentOrderForOperationalChildrenFn: syncParentOrderForOperationalChildren });
        if (!result.success || result.data.failed.length) throw new StaffOperationError(409, 'Production scheduling failed; transition rolled back');
        return result;
    }
    const transitionStaffOrder = defineStaffProtected({
        id: 'orders.transitionStatus', version: '1', description: 'Change the legacy order status using the native transition rules.',
        input: transitionInput, available: () => true, authorize: async (actor, input, tx) => { await productionTarget(actor, input, tx); },
        transports: [{ method: 'POST', path: '/api/orders/:orderId/transition' }],
        effects: ['Update status and both audit ledgers. Entering production schedules eligible work and deducts configured inventory on a new order.'],
        async preview(actor, input, tx) { const { order, details } = await transitionPlan(actor.organizationId, input, tx); return { summary: `Change order ${order.orderNumber} to ${input.toStatus}`, details: { ...details, reason: input.reason ?? null, scheduleProduction: input.toStatus === 'in_production', deductInventory: order.status === 'new' && input.toStatus === 'in_production' }, revision: createHash('sha256').update(JSON.stringify([order.updatedAt, details])).digest('hex') }; },
        async execute({ organizationId, userId, email }, input, tx) {
            const { orderId, toStatus, reason } = input;
            const { order, validation } = await transitionPlan(organizationId, input, tx);
            const updateData: Partial<InsertOrder> = {
                status: toStatus as any,
            };

            const now = new Date().toISOString();
            
            // Trigger: Auto-schedule production when order moves into in_production
            const isMovingIntoProduction = order.status !== 'in_production' && toStatus === 'in_production';
            
            if (order.status === 'new' && toStatus === 'in_production') {
                    const inventoryDeduction = await new InventoryRepository(tx).autoDeductInventoryWhenOrderMovesToProduction(organizationId, orderId, userId);
                    if (inventoryDeduction.skippedStockDeductionCount > 0) {
                        validation.warnings = validation.warnings || [];
                        validation.warnings.push(
                            `${inventoryDeduction.skippedStockDeductionCount} material stock deduction(s) skipped: manual inventory review required.`
                        );
                    }
                updateData.startedProductionAt = now;
            }

            const updatedOrder = await new OrdersRepository(tx).updateOrder(organizationId, orderId, updateData);
            
            if (isMovingIntoProduction) {
                    const scheduleResult = await scheduleTransitionProduction(tx, organizationId, orderId, userId);
                    if (scheduleResult.success && scheduleResult.data.createdJobCount > 0) {
                        validation.warnings = validation.warnings || [];
                        validation.warnings.push(`✓ Scheduled ${scheduleResult.data.createdJobCount} line item(s) for production.`);
                    }
            }
            const userName = email ?? undefined;

            await tx.insert(auditLogs).values({ organizationId,
                userId,
                userName,
                actionType: 'UPDATE',
                entityType: 'order',
                entityId: updatedOrder.id,
                entityName: updatedOrder.orderNumber,
                description: `Changed order status from ${order.status} to ${toStatus}${reason ? `: ${reason}` : ''}`,
                oldValues: { status: order.status },
                newValues: { status: toStatus, reason },
            });

            await new OrdersRepository(tx).createOrderAuditLog({
                orderId: updatedOrder.id,
                userId,
                userName,
                actionType: 'status_transition',
                fromStatus: order.status,
                toStatus: toStatus,
                note: reason || null,
                metadata: null,
            });

            return {
                success: true,
                data: projectStaffOrder(updatedOrder),
                message: `Order status changed to ${toStatus}`,
                warnings: validation.warnings,
            };
        },
    });
    staffOps.register(transitionStaffOrder);
    app.post("/api/orders/:orderId/transition", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const actor = staffActorFromRequest(req);
            return res.json(await withOperationalEventScope(() => db.transaction(tx => staffOps.execute(transitionStaffOrder.id, actor, { ...req.body, orderId: req.params.orderId }, tx)), { origin: 'staff' }));
        } catch (error: any) {
            if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, message: error.message, code: 'code' in error ? error.code : undefined, incompleteCount: 'incompleteCount' in error ? error.incompleteCount : undefined });
            console.error('[OrderTransition] Error:', error);
            return res.status(500).json({ success: false, message: "Failed to transition order status", error: error?.message });
        }
    });

    // TitanOS State Transitions
    async function finishOrderProduction(tx: StaffOperationTransaction, actor: StaffOperationActor, orderId: string, data: z.infer<typeof completeProductionRequestSchema>) {
        const timing = productionOverrideTiming();
        const { organizationId, userId } = actor;
        const userName = actor.email ?? undefined;
        const request = { data };
        const confirmBypass = data.confirmBypass === true;
        const confirmProductionBootstrap = data.confirmProductionBootstrap === true;
        const closeJobOverride = data.closeJobOverride === true;

            // The Close Job Override preview is the canonical source for
            // historical production quantity.  Old Orders can have line-item
            // workflow labels that look complete while production events still
            // show remaining work; do not use those labels as the recovery
            // authority.
            const result = await timing.run('transaction', async () => {
                const [order] = await timing.run('workflow_locks', async () => {
                  await lockOrderProductionOverrideLines(tx, organizationId, orderId);
                  return tx
                    .select()
                    .from(orders)
                    .where(and(eq(orders.id, orderId), eq(orders.organizationId, organizationId)))
                    .for("update")
                    .limit(1);
                });
                if (!order) throw Object.assign(new Error("Order not found"), { statusCode: 404, code: "ORDER_NOT_FOUND" });

                const historicalOverridePreview = closeJobOverride
                    ? await timing.run('preview', () => new FulfillmentService({ dbInstance: tx as unknown as typeof db })
                        .getHistoricalFulfillmentReconciliationPreview(organizationId, orderId))
                    : null;

                // The action is idempotent once canonical Production has already
                // handed every physical line to Fulfillment. A historical parent
                // label alone must never short-circuit unfinished obligations.
                if (order.state === "production_complete" && (!historicalOverridePreview || (
                    historicalOverridePreview.productionComplete && historicalOverridePreview.activeProductionJobCount === 0
                    && !historicalOverridePreview.requiresProductionBootstrap
                ))) {
                    return { order, completedJobIds: [] as string[], alreadyCompleted: true, nextPreviewToken: historicalOverridePreview?.previewToken };
                }
                if (request.data.expectedPreviewToken && request.data.expectedPreviewToken !== historicalOverridePreview?.previewToken) {
                    throw Object.assign(new Error("Production ownership or quantities changed after review. Refresh the live preview and confirm the current lines before retrying."), {
                        statusCode: 409, code: "PRODUCTION_OVERRIDE_PREVIEW_STALE",
                    });
                }
                if (order.state !== "open" && !(closeJobOverride && order.state === "production_complete")) {
                    if (closeJobOverride && ["closed", "canceled"].includes(String(order.state || "").toLowerCase())) {
                        throw Object.assign(new Error(`Close Job Override cannot recover an order in ${order.state} state.`), {
                            statusCode: 409,
                            code: "CLOSE_JOB_OVERRIDE_TERMINAL_ORDER",
                            details: { orderId, orderNumber: order.orderNumber, orderState: order.state, orderStatus: order.status },
                        });
                    }
                    throw Object.assign(new Error(`Cannot complete production from ${order.state} state.`), {
                        statusCode: 400,
                        code: "INVALID_STATE",
                    });
                }
                if (order.status !== "in_production" && !confirmBypass) {
                    throw Object.assign(new Error(`Cannot complete production while order status is ${order.status}. Move the order into production first.`), {
                        statusCode: 409,
                        code: "PARENT_ORDER_NOT_IN_PRODUCTION",
                    });
                }

                const lines = await tx
                    .select({
                        id: orderLineItems.id,
                        workflowState: orderLineItems.workflowState,
                        status: orderLineItems.status,
                        description: orderLineItems.description,
                        lineItemRole: orderLineItems.lineItemRole,
                        productionBypassed: orderLineItems.productionBypassed,
                        designStatus: orderLineItems.designStatus,
                        requiresDesign: orderLineItems.requiresDesign,
                        requiresProofApproval: orderLineItems.requiresProofApproval,
                        requiresPrepress: orderLineItems.requiresPrepress,
                        approvedProofVersionId: orderLineItems.approvedProofVersionId,
                        productType: orderLineItems.productType,
                        productTypeId: products.productTypeId,
                        requiresProductionJob: products.requiresProductionJob,
                        workflowIntent: products.workflowIntent,
                    })
                    .from(orderLineItems)
                    .innerJoin(products, eq(orderLineItems.productId, products.id))
                    .where(eq(orderLineItems.orderId, orderId))
                    .for("update");

                const productionLines = lines.filter(requiresCanonicalProductionCompletion);
                const productionIncompleteByLineState = productionLines.some((line) => ![
                    "completed", "canceled",
                ].includes(String(line.workflowState || "").toLowerCase()) && ![
                    "complete", "completed", "canceled", "cancelled",
                ].includes(String(line.status || "").toLowerCase()));
                const productionIncomplete = (historicalOverridePreview?.remainingProductionQuantity ?? 0) > 0 || productionIncompleteByLineState;
                const activeProductionOwners = productionIncomplete
                    ? await tx.select({ id: productionJobs.id, lineItemId: productionJobs.lineItemId, stationKey: productionJobs.stationKey, status: productionJobs.status, stepKey: productionJobs.stepKey, totalSeconds: productionJobs.totalSeconds }).from(productionJobs).where(and(
                        eq(productionJobs.organizationId, organizationId),
                        eq(productionJobs.orderId, orderId),
                        sql`lower(coalesce(${productionJobs.stationKey}, '')) <> 'fulfillment'`,
                        sql`lower(coalesce(${productionJobs.status}, '')) not in ('done', 'void', 'canceled', 'cancelled')`,
                    )).for("update")
                    : [];
                const requiresProductionBootstrap = historicalOverridePreview?.requiresProductionBootstrap
                    ?? (productionIncomplete && activeProductionOwners.length === 0);
                const parentRecovery = await reconcileParentOrderForHistoricalProductionOverride(tx, {
                    organizationId,
                    order,
                    productionIncomplete,
                    requiresProductionBootstrap,
                    closeJobOverride,
                    confirmBypass,
                    confirmProductionBootstrap,
                    actorUserId: userId,
                    actorUserName: userName || null,
                    sourceInvoiceId: request.data.sourceInvoiceId ?? null,
                    reconciliationReason: request.data.reconciliationReason ?? null,
                    reconciliationNote: request.data.reconciliationNote ?? null,
                    remainingProductionQuantity: historicalOverridePreview?.remainingProductionQuantity ?? null,
                });
                if (closeJobOverride && confirmBypass && productionIncomplete
                    && order.status !== "in_production" && order.status !== "new" && !parentRecovery.recovered) {
                    throw Object.assign(new Error(`Close Job Override cannot safely recover parent order status ${order.status}.`), {
                        statusCode: 409,
                        code: "CLOSE_JOB_OVERRIDE_PARENT_RECOVERY_BLOCKED",
                        details: { orderId, orderNumber: order.orderNumber, orderState: order.state, orderStatus: order.status, activeProductionJobCount: activeProductionOwners.length },
                    });
                }
                const completedJobIds: string[] = [];
                const maxTransitionsPerLine = 16;

                const activeJobsForLine = async (lineItemId: string) => tx
                    .select({
                        id: productionJobs.id,
                        stationKey: productionJobs.stationKey,
                        status: productionJobs.status,
                        stepKey: productionJobs.stepKey,
                        totalSeconds: productionJobs.totalSeconds,
                    })
                    .from(productionJobs)
                    .where(and(
                        eq(productionJobs.organizationId, organizationId),
                        eq(productionJobs.lineItemId, lineItemId),
                        sql`lower(coalesce(${productionJobs.status}, '')) not in ('done', 'void', 'canceled', 'cancelled')`,
                    ))
                    .for("update");

                const assertNoActiveRunOwnsJobs = async (jobIds: string[]) => {
                    if (jobIds.length === 0) return;
                    const [runMember] = await tx
                        .select({ runId: productionRuns.id, runNumber: productionRuns.runNumber })
                        .from(productionRunMembers)
                        .innerJoin(productionRuns, eq(productionRuns.id, productionRunMembers.productionRunId))
                        .where(and(
                            eq(productionRunMembers.organizationId, organizationId),
                            inArray(productionRunMembers.productionJobId, jobIds),
                            inArray(productionRuns.status, [...ACTIVE_PRODUCTION_RUN_STATUSES]),
                            sql`coalesce(${productionRunMembers.remainingQuantity}, 0) > 0`,
                        ))
                        .limit(1);
                    if (runMember) {
                        throw Object.assign(new Error("This production work is owned by an active Combined Run. Record its outcome from Production instead."), {
                            statusCode: 409,
                            code: "PRODUCTION_RUN_OUTCOME_REQUIRED",
                            details: { runId: runMember.runId, runNumber: runMember.runNumber },
                        });
                    }
                };

                const bypassesByLineId = new Map<string, string[]>();
                const bypasses: Array<{ lineItemId: string; lineLabel: string; stages: string[] }> = [];
                // All workflow lines and these owners are already locked. Batch
                // the preflight instead of rereading each unchanged line owner.
                await assertNoActiveRunOwnsJobs(activeProductionOwners.map(job => job.id));
                for (const line of productionLines) {
                    const lineIsComplete = ["completed", "canceled"].includes(String(line.workflowState || "").toLowerCase())
                        || ["complete", "completed", "canceled", "cancelled"].includes(String(line.status || "").toLowerCase());
                    if (lineIsComplete) continue;

                    const activeProductionJobs = activeProductionOwners.filter(job => job.lineItemId === line.id);
                    if (activeProductionJobs.length > 1) {
                        throw Object.assign(new Error("This line has multiple active production owners and must be repaired before it can be completed."), {
                            statusCode: 409,
                            code: "PRODUCTION_OWNERSHIP_CONFLICT",
                            details: { lineItemId: line.id, productionJobIds: activeProductionJobs.map((job) => job.id) },
                        });
                    }

                    const activeJob = activeProductionJobs[0] ?? null;
                    const stages = listOrderProductionPrerequisitesToBypass({
                        workflowState: line.workflowState,
                        designStatus: line.designStatus,
                        requiresDesign: line.requiresDesign,
                        requiresProofApproval: line.requiresProofApproval,
                        requiresPrepress: line.requiresPrepress,
                        approvedProofVersionId: line.approvedProofVersionId,
                        activeStationKey: activeJob?.stationKey,
                        activeStepKey: activeJob?.stepKey,
                    });
                    if (stages.length > 0) {
                        bypassesByLineId.set(line.id, stages);
                        bypasses.push({
                            lineItemId: line.id,
                            lineLabel: line.description || `Line ${line.id}`,
                            stages,
                        });
                    }
                }

                if (bypasses.length > 0 && !confirmBypass) {
                    return {
                        requiresConfirmation: true,
                        bypasses,
                        order,
                        completedJobIds: [] as string[],
                        alreadyCompleted: false,
                    };
                }

                const manuallyCompletedLineIds = new Set<string>();

                for (const line of productionLines) {
                    const lineIsComplete = ["completed", "canceled"].includes(String(line.workflowState || "").toLowerCase())
                        || ["complete", "completed", "canceled", "cancelled"].includes(String(line.status || "").toLowerCase());
                    if (lineIsComplete) continue;

                    let settledJobs: Awaited<ReturnType<typeof activeJobsForLine>> | null = null;
                    for (let transitionCount = 0; transitionCount < maxTransitionsPerLine; transitionCount++) {
                        let activeJobs = await activeJobsForLine(line.id);
                        const activeProductionJobs = activeJobs.filter((job) => String(job.stationKey || "").toLowerCase() !== "fulfillment");

                        if (activeProductionJobs.length === 0) {
                            if (activeJobs.length > 0) { settledJobs = activeJobs; break; } // Fulfillment owns the physical handoff; never complete it here.

                            const bypassedStages = bypassesByLineId.get(line.id);
                            if (confirmBypass) {
                                if (closeJobOverride && !confirmProductionBootstrap) {
                                    throw Object.assign(new Error("Production has not been started for this line. Confirm the production bootstrap before continuing."), {
                                        statusCode: 409,
                                        code: "PRODUCTION_BOOTSTRAP_CONFIRMATION_REQUIRED",
                                        details: { lineItemId: line.id },
                                    });
                                }
                                await timing.run('bootstrap', () => bypassOrderProductionPrerequisites(tx, {
                                    organizationId,
                                    orderId,
                                    line,
                                    activePrerequisiteJob: null,
                                    bypassedStages: bypassedStages ?? [],
                                    actorUserId: userId,
                                    actorUserName: userName || null,
                                    closeJobOverride,
                                    sourceInvoiceId: request.data.sourceInvoiceId ?? null,
                                    productionBootstrap: true,
                                }));
                                manuallyCompletedLineIds.add(line.id);
                                continue;
                            }

                            const repairState = missingOwnerRepairState(line.workflowState);
                            if (!repairState) {
                                throw Object.assign(new Error("This line has not completed its required Design, Proofing, or Prepress prerequisite."), {
                                    statusCode: 409,
                                    code: "PRODUCTION_PREREQUISITE_NOT_READY",
                                    details: { lineItemId: line.id, workflowState: line.workflowState, status: line.status },
                                });
                            }

                            // Reapplying the existing production-ready state uses the
                            // line-item workflow owner repair to create exactly one
                            // routed job, instead of fabricating a record here.
                            await transitionLineItemWorkflowState(tx, {
                                organizationId,
                                lineItemId: line.id,
                                toState: repairState,
                                actorUserId: userId,
                                metadata: { source: "order_complete_production_owner_repair", orderId },
                            });
                            activeJobs = await activeJobsForLine(line.id);
                            const repairedProductionJobs = activeJobs.filter((job) => String(job.stationKey || "").toLowerCase() !== "fulfillment");
                            if (repairedProductionJobs.length === 0) {
                                throw Object.assign(new Error("Production ownership could not be established for this line."), {
                                    statusCode: 409,
                                    code: "PRODUCTION_OWNER_REPAIR_FAILED",
                                    details: { lineItemId: line.id },
                                });
                            }
                            activeProductionJobs.splice(0, activeProductionJobs.length, ...repairedProductionJobs);
                        }

                        if (activeProductionJobs.length !== 1) {
                            throw Object.assign(new Error("This line has multiple active production owners and must be repaired before it can be completed."), {
                                statusCode: 409,
                                code: "PRODUCTION_OWNERSHIP_CONFLICT",
                                details: { lineItemId: line.id, productionJobIds: activeProductionJobs.map((job) => job.id) },
                            });
                        }

                        const activeJob = activeProductionJobs[0];
                        if (!isOrderShortcutCompletableProductionStation(activeJob.stationKey)) {
                            const bypassedStages = bypassesByLineId.get(line.id);
                            if (bypassedStages && confirmBypass) {
                                await timing.run('bootstrap', () => bypassOrderProductionPrerequisites(tx, {
                                    organizationId,
                                    orderId,
                                    line,
                                    activePrerequisiteJob: activeJob,
                                    bypassedStages,
                                    actorUserId: userId,
                                    actorUserName: userName || null,
                                    closeJobOverride,
                                    sourceInvoiceId: request.data.sourceInvoiceId ?? null,
                                }));
                                manuallyCompletedLineIds.add(line.id);
                                continue;
                            }
                            throw Object.assign(new Error(`Production prerequisite at ${activeJob.stationKey} must be completed from its own workspace.`), {
                                statusCode: 409,
                                code: "PRODUCTION_PREREQUISITE_NOT_READY",
                                details: { lineItemId: line.id, productionJobId: activeJob.id, stationKey: activeJob.stationKey },
                            });
                        }

                        await assertNoActiveRunOwnsJobs([activeJob.id]);
                        await timing.run('job_completion', async () => await completeProductionJobWorkflow(tx, {
                            organizationId,
                            userId,
                            jobId: activeJob.id,
                            deferParentHandoff: { orderId },
                            // A queued job has not been manually started. The
                            // canonical completion operation records this as its
                            // supported skip-production completion, while started
                            // jobs retain their normal timer/audit handling.
                            skipProduction: "auto",
                            manualOverride: manuallyCompletedLineIds.has(line.id)
                                ? {
                                    source: closeJobOverride
                                        ? "close_job_override_production_bootstrap" as const
                                        : "order_complete_production_override" as const,
                                    bypassedPrerequisites: bypassesByLineId.get(line.id) ?? [],
                                }
                                : null,
                            auditUserName: userName ?? null,
                            ipAddress: actor.ipAddress ?? null,
                            userAgent: actor.userAgent ?? null,
                        }));
                        completedJobIds.push(activeJob.id);
                    }

                    const remainingJobs = settledJobs ?? await activeJobsForLine(line.id);
                    if (remainingJobs.some((job) => String(job.stationKey || "").toLowerCase() !== "fulfillment")) {
                        throw Object.assign(new Error("Production completion did not reach the fulfillment handoff for this line."), {
                            statusCode: 409,
                            code: "PRODUCTION_COMPLETION_INCOMPLETE",
                            details: { lineItemId: line.id },
                        });
                    }
                }

                // A prior canonical job completion may already have created a
                // queued Fulfillment handoff while leaving an older Order
                // projection stale. Reconcile only that projection here; this
                // never completes the Fulfillment job or changes shipment state.
                const activeOrderJobs = await tx
                    .select({ id: productionJobs.id, stationKey: productionJobs.stationKey })
                    .from(productionJobs)
                    .where(and(
                        eq(productionJobs.organizationId, organizationId),
                        eq(productionJobs.orderId, orderId),
                        sql`lower(coalesce(${productionJobs.status}, '')) not in ('done', 'void', 'canceled', 'cancelled')`,
                    ))
                    .for("update");
                const activeNonFulfillmentJob = activeOrderJobs.find((job) => String(job.stationKey || "").toLowerCase() !== "fulfillment");
                const fulfillmentHandoffJob = activeOrderJobs.find((job) => String(job.stationKey || "").toLowerCase() === "fulfillment");
                if (activeNonFulfillmentJob) {
                    throw Object.assign(new Error("A production owner remains active despite terminal-looking line state. Review production ownership before retrying; this attempt was rolled back."), {
                        statusCode: 409, code: "PRODUCTION_OWNERSHIP_REVIEW_REQUIRED",
                    });
                }
                const [projectionBeforeRepair] = await tx
                    .select({ state: orders.state })
                    .from(orders)
                    .where(and(eq(orders.id, orderId), eq(orders.organizationId, organizationId)))
                    .limit(1);
                if (projectionBeforeRepair?.state !== "production_complete" && !activeNonFulfillmentJob && fulfillmentHandoffJob) {
                    await timing.run('handoff', () => markOrderReadyForFulfillmentIfProductionComplete(tx, {
                        organizationId,
                        orderId,
                        actorUserId: userId,
                        productionJobId: fulfillmentHandoffJob.id,
                    }));
                }

                const [updatedOrder] = await tx
                    .select()
                    .from(orders)
                    .where(and(eq(orders.id, orderId), eq(orders.organizationId, organizationId)))
                    .limit(1);
                if (!updatedOrder || updatedOrder.state !== "production_complete") {
                    throw Object.assign(new Error("Production work completed but the order did not reach the fulfillment handoff."), {
                        statusCode: 409,
                        code: "ORDER_PRODUCTION_HANDOFF_INCOMPLETE",
                    });
                }

                const nextPreviewToken = request.data.expectedPreviewToken ? (await new FulfillmentService({ dbInstance: tx as unknown as typeof db })
                    .getHistoricalFulfillmentReconciliationPreview(organizationId, orderId)).previewToken : undefined;
                return { order: updatedOrder, completedJobIds, alreadyCompleted: false, nextPreviewToken };
            });
            if ('requiresConfirmation' in result && result.requiresConfirmation) {
                throw Object.assign(new Error('Production steps are incomplete. Confirm the bypass to complete production.'), { statusCode: 409, code: 'PRODUCTION_BYPASS_CONFIRMATION_REQUIRED', details: { bypasses: result.bypasses } });
            }
            const recompute = await timing.run('billing_projection', () => recomputeOrderBillingStatus({ organizationId, orderId, executor: tx }));
            if (recompute.updated) {
                        await tx.insert(orderAuditLog).values({
                            orderId,
                            userId,
                            userName,
                            actionType: 'order_billing_ready_auto',
                            fromStatus: null,
                            toStatus: null,
                            note: `Billing status auto-updated: ${(recompute as any).from} → ${(recompute as any).to}`,
                            metadata: recompute as any,
                        });
            }

            return {
                success: true,
                data: projectStaffOrder(result.order),
                completedJobCount: result.completedJobIds.length,
                alreadyCompleted: result.alreadyCompleted,
                nextPreviewToken: result.nextPreviewToken,
                message: result.alreadyCompleted ? "Order production was already completed" : "Order production completed",
            };
    }

    const ordinaryProductionInput = z.object({ orderId: z.string().uuid() }).strict();
    const overrideProductionInput = ordinaryProductionInput.extend({ options: completeProductionRequestSchema });
    const productionTarget = async (actor: StaffOperationActor, { orderId }: { orderId: string }, tx?: StaffOperationTransaction) => {
        const [row] = await (tx ?? db).select({ id: orders.id }).from(orders).where(and(eq(orders.organizationId, actor.organizationId), eq(orders.id, orderId))).limit(1);
        if (!row) throw new StaffOperationError(404, 'Order not found');
    };
    const productionReview = async (actor: StaffOperationActor, { orderId }: { orderId: string }, tx?: StaffOperationTransaction) => {
        if (tx) await lockOrderProductionOverrideLines(tx, actor.organizationId, orderId);
        const evidence = await inspectRecovery(actor.organizationId, orderId, tx);
        return { summary: 'Complete order production', details: { orderId, ...evidence }, revision: evidence.previewToken };
    };
    const completeOrderProduction = defineStaffProtected({
        id: 'orders.completeProduction', version: '1', input: ordinaryProductionInput, description: 'Complete eligible production jobs and hand the order to fulfillment.',
        available: () => true, authorize: productionTarget, transports: [{ method: 'POST', path: '/api/orders/:orderId/complete-production' }],
        effects: ['Complete jobs and record production events, create the fulfillment handoff, update order state and billing readiness. No prerequisite bypass.'],
        preview: productionReview, execute: (actor, { orderId }, tx) => finishOrderProduction(tx, actor, orderId, {}),
    });
    const overrideOrderProduction = defineStaffProtected({
        id: 'orders.overrideProduction', version: '1', input: overrideProductionInput, description: 'Administratively complete order production using explicitly selected override options.',
        available: actor => hasAdminOrOwnerOperationalRole(actor.organizationRole), authorize: async (actor, input, tx) => {
            await productionTarget(actor, input, tx);
            if (input.options.sourceInvoiceId) {
                const [invoice] = await (tx ?? db).select({ id: invoices.id }).from(invoices).where(and(eq(invoices.organizationId, actor.organizationId), eq(invoices.orderId, input.orderId), eq(invoices.id, input.options.sourceInvoiceId))).limit(1);
                if (!invoice) throw new StaffOperationError(404, 'Invoice not found on this order');
            }
        }, transports: [{ method: 'POST', path: '/api/orders/:orderId/complete-production' }],
        effects: ['Apply the confirmed prerequisite bypass, production bootstrap or historical parent repair; complete jobs, record audit history, hand off to fulfillment and update billing readiness.'],
        async preview(actor, input, tx) { const plan = await productionReview(actor, input, tx); return { ...plan, summary: 'Override order production', details: { ...plan.details, options: input.options } }; },
        execute: (actor, { orderId, options }, tx) => finishOrderProduction(tx, actor, orderId, options),
    });
    staffOps.register(completeOrderProduction);
    staffOps.register(overrideOrderProduction);
    app.post("/api/orders/:orderId/complete-production", isAuthenticated, tenantContext, async (req: any, res) => {
        const timing = productionOverrideTiming();
        const timingOrganizationId = getRequestOrganizationId(req) ?? undefined;
        try {
            if (!assertInternalStaffUser(req, res)) return;
            const request = completeProductionRequestSchema.safeParse(req.body ?? {});
            if (!request.success) return res.status(400).json({ success: false, message: request.error.issues[0]?.message || 'Invalid Complete Production request' });
            const actor = staffActorFromRequest(req);
            const orderId = req.params.orderId;
            if (Object.keys(request.data).length) {
                if (!hasAdminOrOwnerOperationalRole(actor.organizationRole)) return res.status(403).json({ success: false, code: 'PRODUCTION_BYPASS_OVERRIDE_FORBIDDEN', message: 'Only an owner or administrator may override production prerequisites.' });
                return res.json(await withOperationalEventScope(() => db.transaction(tx => staffOps.execute(overrideOrderProduction.id, actor, { orderId, options: request.data }, tx)), { origin: 'staff' }));
            }
            return res.json(await withOperationalEventScope(() => db.transaction(tx => staffOps.execute(completeOrderProduction.id, actor, { orderId }, tx)), { origin: 'staff' }));
        } catch (error: any) {
            if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, message: error.message });
            const retry = productionOverrideRetryError(error);
            if (retry) return res.status(retry.status).json({ success: false, ...retry });
            if (error instanceof FulfillmentHttpError) return res.status(error.status).json({ success: false, code: error.code, message: error.message, committed: false });
            console.error('[CompleteProduction] Failed', { orderId: req.params.orderId, organizationId: timingOrganizationId, code: error?.code ?? 'unknown' });
            const safeClientError = error?.statusCode >= 400 && error.statusCode < 500;
            return res.status(error?.statusCode || 500).json({
                success: false,
                code: safeClientError ? error?.code || "COMPLETE_PRODUCTION_FAILED" : "COMPLETE_PRODUCTION_FAILED",
                message: safeClientError ? error?.message : "Production completion was rolled back. Refresh the live preview before retrying, or contact support if the problem persists.",
                details: safeClientError ? error?.details : undefined,
                committed: false,
            });
        } finally {
            timing.finish({ organizationId: timingOrganizationId, orderId: req.params.orderId, status: res.statusCode });
        }
    });

    const completionInput = ordinaryProductionInput.extend({ notes: z.string().trim().max(2000).optional() });
    async function assessCompletion(organizationId: string, orderId: string, tx?: StaffOperationTransaction) {
            const executor = tx ?? db;
            if (tx) await lockOrderProductionOverrideLines(tx, organizationId, orderId);
            const scope = executor.select().from(orders).where(and(eq(orders.organizationId, organizationId), eq(orders.id, orderId))).limit(1);
            const [order] = await (tx ? scope.for('update') : scope);
            if (!order) throw new StaffOperationError(404, 'Order not found');
            const lineRows = await executor.select({ productId: orderLineItems.productId, status: orderLineItems.status })
                .from(orderLineItems)
                .where(eq(orderLineItems.orderId, orderId));
            const productIds = Array.from(new Set(lineRows.map((line) => line.productId)));
            const productRows = productIds.length > 0
                ? await executor.select({ id: products.id, workflowIntent: products.workflowIntent }).from(products)
                    .where(and(eq(products.organizationId, organizationId), inArray(products.id, productIds)))
                : [];
            const workflowIntentByProductId = new Map(productRows.map((product) => [product.id, product.workflowIntent]));
            const invoiceRows = await executor.select({ status: invoices.status, balanceDue: invoices.balanceDue })
                .from(invoices)
                .where(and(eq(invoices.organizationId, organizationId), eq(invoices.orderId, orderId)));
            const assessment = assessOrderOperationalCompletion({
                state: order.state,
                fulfillmentStatus: order.fulfillmentStatus,
                lineItems: lineRows.map((line) => ({ status: line.status, workflowIntent: workflowIntentByProductId.get(line.productId) })),
                invoices: invoiceRows,
            });
            if (!assessment.ok) {
                throw Object.assign(new StaffOperationError(409, assessment.message), { code: assessment.code });
            }
            return { order, assessment };
    }
    const completeOperationalOrder = defineStaffProtected({
        id: 'orders.completeOperationally', version: '1', description: 'Mark an eligible order operationally complete without creating an invoice.',
        input: completionInput, available: () => true, authorize: productionTarget,
        transports: [{ method: 'POST', path: '/api/orders/:orderId/complete' }],
        effects: ['Complete the order and audit the change; recompute billing readiness, apply the configured completion pill and queue eligible notifications. Evaluate auto-close against existing invoices.'],
        async preview({ organizationId }, { orderId, notes }, tx) {
            const { order, assessment } = await assessCompletion(organizationId, orderId, tx);
            const details = { orderId, number: order.orderNumber, from: order.state, notes: notes ?? null, ...assessment };
            return { summary: `Mark order ${order.orderNumber} operationally complete`, details, revision: createHash('sha256').update(JSON.stringify([order.updatedAt, details])).digest('hex') };
        },
        async execute({ organizationId, userId, email }, { orderId, notes }, tx) {
            const { order, assessment } = await assessCompletion(organizationId, orderId, tx);
            const now = new Date().toISOString();
                const [completedOrder] = await tx.update(orders).set({
                    state: "production_complete",
                    status: "operationally_complete",
                    canonicalState: "completed",
                    ...(!assessment.serviceFeeOnly && !order.productionCompletedAt ? { productionCompletedAt: now } : {}),
                    routingTarget: assessment.needsInvoicing ? "invoicing" : null,
                    updatedAt: sql`now()` as any,
                }).where(and(eq(orders.id, orderId), eq(orders.organizationId, organizationId)))
                    .returning({ id: orders.id });
                if (completedOrder && order.state !== 'production_complete') {
                    recordOperationalDependency({ organizationId, entityId: orderId, origin: 'staff',
                        dependencies: orderLifecycleDependencies(order.state, 'production_complete') });
                }
            const userName = email ?? undefined;
            await new OrdersRepository(tx).createOrderAuditLog({
                orderId,
                userId,
                userName,
                actionType: "order_completed_operationally",
                fromStatus: order.state,
                toStatus: "production_complete",
                note: notes || "Order marked operationally complete",
                metadata: {
                    serviceFeeOnly: assessment.serviceFeeOnly,
                    invoiceCount: assessment.activeInvoiceCount,
                    needsInvoicing: assessment.needsInvoicing,
                    allInvoicesPaid: assessment.allInvoicesPaid,
                },
            });

            await recomputeOrderBillingStatus({ organizationId, orderId, executor: tx });
            const { applyWorkflowStatusPill } = await import("../services/workflowStatusPillService");
            await applyWorkflowStatusPill({
                organizationId,
                orderId,
                triggerKey: "order_completed",
                actorUserId: userId,
                actorUserName: userName,
                source: "system",
                reason: "Order marked operationally complete",
                metadata: { invoiceCount: assessment.activeInvoiceCount, needsInvoicing: assessment.needsInvoicing },
            }, tx);
            await reconcileOrderAutoClose({ organizationId, orderId, actorUserId: userId, actorUserName: userName, source: "manual_operational_completion" }, tx);
            const updatedOrder = await new OrdersRepository(tx).getOrderById(organizationId, orderId);
            return {
                success: true,
                data: updatedOrder ? projectStaffOrder(updatedOrder) : null,
                invoiceAction: assessment.needsInvoicing ? "ready_to_invoice" : "existing_invoice_preserved",
                invoiceCount: assessment.activeInvoiceCount,
                message: assessment.needsInvoicing
                    ? "Order completed and is ready to invoice."
                    : "Order completed. Existing invoice preserved.",
            };
        },
    });
    staffOps.register(completeOperationalOrder);
    app.post("/api/orders/:orderId/complete", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            if (!assertInternalStaffUser(req, res)) return;
            const actor = staffActorFromRequest(req);
            return res.json(await withOperationalEventScope(() => db.transaction(tx => staffOps.execute(completeOperationalOrder.id, actor, { ...req.body, orderId: req.params.orderId }, tx)), { origin: 'staff' }));
        } catch (error: any) {
            if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, code: 'code' in error ? error.code : undefined, message: error.message });
            if (error instanceof z.ZodError) {
                return res.status(400).json({ success: false, code: "VALIDATION_ERROR", message: fromZodError(error).message });
            }
            console.error("[POST /api/orders/:orderId/complete] Error:", error);
            return res.status(500).json({ success: false, message: "Failed to complete order" });
        }
    });

    /**
     * Historical cleanup only. Production remains owned by the existing
     * complete-production operation; this endpoint reconciles the remaining
     * fulfillment quantities without fabricating a shipment or pickup event.
     */
    // Owner-only read-only snapshot. No repair or apply action is registered.
    app.get("/api/orders/:orderId/reconciliation-diagnostic", isAuthenticated, tenantContext, async (req: any, res) => {
        res.setHeader('Cache-Control', 'no-store');
        if (!assertInternalStaffUser(req, res)) return;
        if (!hasOwnerOnlyAdminToolsRole({ orgRole: req.orgRole })) {
            return res.status(403).json({ success: false, code: 'RECONCILIATION_DIAGNOSTIC_FORBIDDEN', message: 'Only an organization Owner may inspect historical reconciliation diagnostics.' });
        }
        const organizationId = getRequestOrganizationId(req);
        if (!organizationId) return res.status(401).json({ success: false, message: 'Missing organization context' });
        const scope = orderDiagnostic.input
            .safeParse({ orderId: req.params.orderId, expectedOrderNumber: req.query.expectedOrderNumber, expectedPoNumber: req.query.expectedPoNumber });
        if (!scope.success) return res.status(400).json({ success: false, code: 'RECONCILIATION_SCOPE_INVALID', message: 'Provide a valid Order UUID and optional expected Order/PO numbers.' });
        try {
            const data = await staffOps.read(orderDiagnostic.id, staffActorFromRequest(req), scope.data);
            return res.json({ success: true, data });
        } catch (error) {
            if (error instanceof FulfillmentHttpError) return res.status(error.status).json({ success: false, code: error.code, message: error.message });
            if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, message: error.message });
            // Do not log business evidence, connection strings, or stack traces.
            console.error('[OrderReconciliationDiagnostic] snapshot failed', { organizationId, orderId: scope.data.orderId });
            return res.status(503).json({ success: false, code: 'RECONCILIATION_DIAGNOSTIC_UNAVAILABLE', message: 'Read-only diagnostic could not complete. No repair was attempted. Retry the diagnostic or use the read-only SQL procedure.' });
        }
    });

    const recoveryTarget = z.object({ orderId: z.string().uuid() }).strict();
    const recoveryAdmin = (actor: StaffOperationActor) => hasAdminOrOwnerOperationalRole(actor.organizationRole);
    const inspectRecovery = async (organizationId: string, orderId: string, tx?: StaffOperationTransaction) => {
        if (tx) return canonicalFulfillmentOperations.inTransaction(tx).getHistoricalFulfillmentReconciliationPreview(organizationId, orderId);
        return db.transaction(async snapshot => {
            await snapshot.execute(sql`set transaction isolation level repeatable read read only`);
            await snapshot.execute(sql`select set_config('statement_timeout', '15s', true), set_config('lock_timeout', '3s', true)`);
            return canonicalFulfillmentOperations.inTransaction(snapshot).getHistoricalFulfillmentReconciliationPreview(organizationId, orderId);
        });
    };
    const historicalRecoveryPreview = defineStaffRead({
        id: 'orders.historicalRecoveryPreview', description: 'Inspect outstanding production and fulfillment obligations on an organization order.',
        input: recoveryTarget, pureReadFields: { orderId: 'uuid' }, available: recoveryAdmin, authorize: () => {},
        transports: [{ method: 'GET', path: '/api/orders/:orderId/historical-fulfillment-reconciliation' }],
        read: (actor, { orderId }) => inspectRecovery(actor.organizationId, orderId),
    });
    staffOps.register(historicalRecoveryPreview);
    app.get("/api/orders/:orderId/historical-fulfillment-reconciliation", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            if (!assertInternalStaffUser(req, res)) return;
            if (!hasAdminOrOwnerOperationalRole(req)) {
                return res.status(403).json({ success: false, code: 'HISTORICAL_RECONCILIATION_FORBIDDEN', message: 'Only an owner or administrator may review historical fulfillment reconciliation.' });
            }
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(401).json({ success: false, message: 'Missing organization context' });
            const result = await staffOps.read(historicalRecoveryPreview.id, staffActorFromRequest(req), { orderId: req.params.orderId });
            return res.json({ success: true, data: result });
        } catch (error: any) {
            if (error instanceof FulfillmentHttpError) {
                return res.status(error.status).json({ success: false, code: error.code, message: error.message });
            }
            console.error('[HistoricalFulfillmentReconciliationPreview] Error:', error);
            if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, message: error.message });
            return res.status(500).json({ success: false, code: 'HISTORICAL_RECONCILIATION_PREVIEW_FAILED', message: 'Failed to prepare historical fulfillment reconciliation.' });
        }
    });

    const historicalRecovery = defineStaffProtected({
        id: 'orders.reconcileHistoricalFulfillment', version: '1', description: 'Reconcile completed historical fulfillment on an organization order.',
        input: recoveryTarget.extend({ reconciliation: historicalFulfillmentReconciliationSchema }), available: recoveryAdmin,
        transports: [{ method: 'POST', path: '/api/orders/:orderId/reconcile-historical-fulfillment' }],
        effects: ['Allocate outstanding physical quantities administratively and finish eligible fulfillment jobs.', 'Update the parent status, synchronize its production pill, record the reconciliation and evaluate auto-close. No shipment, invoice or payment is created.'],
        authorize: async ({ organizationId }, { orderId, reconciliation }, tx) => {
            const [order] = await (tx ?? db).select({ id: orders.id }).from(orders).where(and(eq(orders.organizationId, organizationId), eq(orders.id, orderId))).limit(1);
            if (!order) throw new StaffOperationError(404, 'Order not found');
            if (reconciliation.sourceInvoiceId) {
                const [invoice] = await (tx ?? db).select({ id: invoices.id }).from(invoices).where(and(eq(invoices.organizationId, organizationId), eq(invoices.orderId, orderId), eq(invoices.id, reconciliation.sourceInvoiceId))).limit(1);
                if (!invoice) throw new StaffOperationError(404, 'Invoice not found on this order');
            }
        },
        async preview({ organizationId }, { orderId, reconciliation }, tx) {
            const current = await inspectRecovery(organizationId, orderId, tx);
            if (current.canceled || !current.productionComplete) throw new StaffOperationError(409, 'Order is canceled or production is incomplete.');
            if (reconciliation.expectedPreviewToken && reconciliation.expectedPreviewToken !== current.previewToken) throw new StaffOperationError(409, 'Refresh the live recovery preview.');
            return { summary: 'Reconcile historical order fulfillment', details: { orderId, ...reconciliation, remainingFulfillmentQuantity: current.remainingFulfillmentQuantity, orderState: current.orderState }, revision: current.previewToken };
        },
        async execute(actor, { orderId, reconciliation }, tx) {
            const service = new FulfillmentService({ dbInstance: tx as unknown as typeof db, autoCloseReconciler: input => reconcileOrderAutoClose(input, tx) });
            const current = await inspectRecovery(actor.organizationId, orderId, tx);
            return service.reconcileHistoricalFulfillment(actor.organizationId, { ...reconciliation, orderId, actorUserId: actor.userId, actorUserName: actor.email, expectedPreviewToken: reconciliation.expectedPreviewToken ?? current.previewToken });
        },
    });
    staffOps.register(historicalRecovery);
    app.post("/api/orders/:orderId/reconcile-historical-fulfillment", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            if (!assertInternalStaffUser(req, res)) return;
            if (!hasAdminOrOwnerOperationalRole(req)) {
                return res.status(403).json({ success: false, code: 'HISTORICAL_RECONCILIATION_FORBIDDEN', message: 'Only an owner or administrator may reconcile historical fulfillment.' });
            }
            const organizationId = getRequestOrganizationId(req);
            const userId = getUserId(req.user);
            if (!organizationId || !userId) return res.status(401).json({ success: false, message: 'Missing organization or user context' });
            const parsed = historicalFulfillmentReconciliationSchema.parse(req.body ?? {});
            const actor = staffActorFromRequest(req);
            const result = await withOperationalEventScope(() => db.transaction(tx => staffOps.execute(historicalRecovery.id, actor, { orderId: req.params.orderId, reconciliation: parsed }, tx)), { origin: 'staff' }) as Awaited<ReturnType<typeof canonicalFulfillmentOperations.reconcileHistoricalFulfillment>>;
            return res.json({
                success: true,
                data: result,
                message: result.alreadyCompleted
                    ? 'Order fulfillment was already operationally complete.'
                    : 'Historical fulfillment reconciled. Invoice and payment state were not changed.',
            });
        } catch (error: any) {
            if (error instanceof z.ZodError) {
                return res.status(400).json({ success: false, code: 'VALIDATION_ERROR', message: fromZodError(error).message });
            }
            if (error instanceof FulfillmentHttpError) {
                return res.status(error.status).json({ success: false, code: error.code, message: error.message });
            }
            const retry = productionOverrideRetryError(error);
            if (retry) return res.status(retry.status).json({ success: false, ...retry, message: 'Fulfillment reconciliation was rolled back because the job was busy or exceeded its processing limit. Refresh the live preview before retrying. Production may already be complete from the preceding operation.' });
            console.error('[HistoricalFulfillmentReconciliation] Error:', error);
            if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, message: error.message });
            return res.status(500).json({ success: false, code: 'HISTORICAL_RECONCILIATION_FAILED', message: 'Failed to reconcile historical fulfillment.' });
        }
    });

    app.post("/api/orders/:orderId/close", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            if (!assertInternalStaffUser(req, res)) return;

            const organizationId = getRequestOrganizationId(req);
            const userId = getUserId(req.user);
            if (!organizationId) return res.status(500).json({ success: false, message: "Missing organization context" });
            if (!userId) return res.status(401).json({ success: false, message: "Authentication required" });

            const parsed = z.object({
                notes: z.string().trim().max(2000).optional(),
            }).parse(req.body ?? {});
            const orderId = String(req.params.orderId);
            const order = await storage.getOrderById(organizationId, orderId);
            if (!order) return res.status(404).json({ success: false, message: "Order not found" });
            if (order.state === "closed" || order.state === "canceled") {
                return res.status(409).json({ success: false, code: "TERMINAL_STATE", message: `Cannot close an order in ${order.state} state.` });
            }

            const actor=staffActorFromRequest(req);
            const result=await withOperationalEventScope(()=>db.transaction(tx=>staffOps.execute(closeStaffOrder.id,actor,{orderId,...parsed},tx)),{origin:'staff'}) as Awaited<ReturnType<typeof reconcileOrderAutoClose>>;
            if (result.action !== "closed") {
                return res.status(409).json({
                    success: false, code: result.reason,
                    message: result.reason === "UNPAID_INVOICES"
                        ? "All applicable invoices must be settled before closing this order."
                        : "Order closure requires completed operational work and at least one settled invoice.",
                });
            }
            const refreshedOrder = await storage.getOrderById(organizationId, orderId);
            return res.json({ success: true, data: refreshedOrder?projectStaffOrder(refreshedOrder):null, message: "Order closed." });
        } catch (error: any) {
            if (error instanceof z.ZodError) {
                return res.status(400).json({ success: false, code: "VALIDATION_ERROR", message: fromZodError(error).message });
            }
            if (error instanceof FulfillmentHttpError) {
                return res.status(error.status).json({ success: false, code: error.code, message: error.message });
            }
            console.error("[POST /api/orders/:orderId/close] Error:", error);
            return res.status(500).json({ success: false, message: "Failed to close order" });
        }
    });

    app.post("/api/orders/:orderId/reopen", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            if (!assertInternalStaffUser(req, res)) return;
            const organizationId = getRequestOrganizationId(req);
            const userId = getUserId(req.user);
            if (!organizationId) return res.status(500).json({ success: false, message: "Missing organization context" });
            if (!userId) return res.status(401).json({ success: false, message: "Authentication required" });
            const parsed = z.object({
                reason: z.string().trim().min(1).max(2000),
                targetState: z.enum(["open", "production_complete"]).optional(),
            }).parse(req.body ?? {});
            const actor=staffActorFromRequest(req);
            return res.json(await withOperationalEventScope(()=>db.transaction(tx=>staffOps.execute(reopenStaffOrder.id,actor,{...parsed,orderId:req.params.orderId},tx)),{origin:'staff'}));
        } catch (error: any) {
            if (error instanceof z.ZodError) {
                return res.status(400).json({ success: false, code: "VALIDATION_ERROR", message: fromZodError(error).message });
            }
            return res.status(400).json({ success: false, message: error?.message || "Failed to reopen order" });
        }
    });

    const stateInput = workflowTarget.extend({nextState:z.literal('production_complete'),notes:z.string().max(2000).optional()});
    const setOrderState = defineStaffProtected({id:'orders.setState',description:'Transition the order lifecycle state to production complete.',version:'1',input:stateInput,available:()=>true,
        transports:[{method:'PATCH',path:'/api/orders/:orderId/state'}],effects:['Update the order state, production timestamp, legacy status and fulfillment routing; append a state transition audit event. Does not complete production jobs or cancel/close the order.'],
        async authorize(a,i,tx){
            const order=await scopedOrder(a.organizationId,i.orderId,tx);
            const {isTerminalState,validateOrderStateTransition}=await import('../services/orderStateService');
            const state=z.enum(['open','production_complete','closed','canceled']).parse(order.state);
            if(isTerminalState(state))throw Object.assign(new StaffOperationError(400,`Cannot transition from ${state} state.`),{code:'TERMINAL_STATE'});
            const lines=await (tx??db).select({id:orderLineItems.id}).from(orderLineItems).where(eq(orderLineItems.orderId,i.orderId));
            const v=validateOrderStateTransition(state,i.nextState,{order,lineItemsCount:lines.length});
            if(!v.ok)throw Object.assign(new StaffOperationError(409,v.message??'Invalid transition'),{code:v.code});
        },
        authorizeReceipt:async(a,i,tx)=>{await scopedOrder(a.organizationId,i.orderId,tx);},
        async preview(a,i,tx){const order=await scopedOrder(a.organizationId,i.orderId,tx);const details={orderId:i.orderId,number:order.orderNumber,from:order.state,to:i.nextState,notes:i.notes??null};return {summary:`Transition order ${order.orderNumber}`,details,revision:workflowRevision([order.updatedAt,order.status,details])};},
        async execute(a,i,tx){const {transitionOrderState}=await import('../services/orderStateService');const result=await transitionOrderState({...i,organizationId:a.organizationId,actorUserId:a.userId,actorUserName:a.email??undefined},tx);return projectStaffOrder(result);},
    });
    staffOps.register(setOrderState);
    app.patch("/api/orders/:orderId/state", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const actor=staffActorFromRequest(req);
            const nextState=String(req.body?.nextState??'').trim().toLowerCase();
            if(nextState==='closed')return res.status(409).json({success:false,code:'USE_CANONICAL_CLOSURE',message:'Use the guarded Close Order operation.'});
            if(['canceled','cancelled'].includes(nextState))return res.status(409).json({success:false,code:'USE_CANONICAL_CANCELLATION',message:'Use the canonical order cancellation operation.'});
            const data=await withOperationalEventScope(()=>db.transaction(tx=>staffOps.execute(setOrderState.id,actor,{...req.body,orderId:req.params.orderId},tx)),{origin:'staff'});
            return res.json({success:true,data,message:`Order transitioned to ${nextState}`});
        } catch (error: any) {
            if(error instanceof StaffOperationError)return res.status(error.status).json({success:false,code:'code' in error?error.code:undefined,message:error.message});
            console.error('[OrderStateTransition] Error:', error);
            return res.status(500).json({ success: false, message: "Failed to transition order state", error: error?.message });
        }
    });

    registerOrderStatusPillCatalogRoutes(app, { isAuthenticated, tenantContext, isAdminOrOwner });

    const pillRulesInput=z.object({pillId:z.string().min(1),rules:statusNotificationRulesSchema}).strict();
    async function notificationPill(org:string,id:string,tx?:StaffOperationTransaction){const q=(tx??db).select().from(orderStatusPills).where(and(eq(orderStatusPills.organizationId,org),eq(orderStatusPills.id,id))).limit(1);const [pill]=await(tx?q.for('update'):q);if(!pill)throw new StaffOperationError(404,'Status pill not found');return pill;}
    const configureNotifications=defineStaffProtected({id:'orders.configureStatusNotifications',description:'Configure the notification channels, recipients, delay and templates for a status pill.',version:'1',input:pillRulesInput,available:workflowAdmin,
        transports:[{method:'PUT',path:'/api/settings/order-status-pills/:pillId/notifications'}],effects:['Replace the notification rules on this organization pill for subsequent eligible delivery. Does not send a notification.'],
        authorize:async(a,i,tx)=>{await notificationPill(a.organizationId,i.pillId,tx);},async preview(a,i,tx){const p=await notificationPill(a.organizationId,i.pillId,tx);return {summary:`Configure notifications for ${p.name}`,details:{pillId:p.id,previous:p.notificationRules,next:i.rules},revision:workflowRevision(p)};},async execute(a,i,tx){const {updateOrderStatusNotificationRules}=await import('../services/orderStatusNotifications');return updateOrderStatusNotificationRules(a.organizationId,i.pillId,i.rules,tx);},
    });
    staffOps.register(configureNotifications);
    app.put("/api/settings/order-status-pills/:pillId/notifications", isAuthenticated, tenantContext, isAdminOrOwner, async (req, res) => {
        const parsed = statusNotificationRulesSchema.safeParse(req.body);
        if (!parsed.success) return res.status(400).json({ message: "Invalid notification rules. Enter a delay from 0 to 604800 seconds." });
        const pillId = req.params.pillId;
        if (!pillId) return res.status(400).json({ message: "Status pill ID is required." });
        try {
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(403).json({ message: "Missing organization context." });
            const actor=staffActorFromRequest(req);
            const data=await db.transaction(tx=>staffOps.execute(configureNotifications.id,actor,{pillId,rules:parsed.data},tx));
            return res.json({ success: true, data });
        } catch (error: any) {
            if (error.statusCode) return res.status(error.statusCode).json({ message: error.message });
            console.error("[StatusPills] Could not save notifications", error);
            if(error instanceof StaffOperationError)return res.status(error.status).json({message:error.message});
            return res.status(500).json({ message: "Could not save status notifications." });
        }
    });

    const workflowPillMappings = defineStaffRead({
        id: 'orders.workflowPillMappings', description: 'Inspect organization workflow status mappings.',
        input: z.object({}).strict(), pureReadFields: {}, transports: [{ method: 'GET', path: '/api/settings/workflow-status-pill-mappings' }],
        available: actor => hasAdminOrOwnerOperationalRole(actor.organizationRole), authorize: () => {},
        async read({ organizationId }) {
            const { listWorkflowStatusPillMappings } = await import('../services/workflowStatusPillService');
            return listWorkflowStatusPillMappings(organizationId);
        },
    });
    staffOps.register(workflowPillMappings);
    app.get("/api/settings/workflow-status-pill-mappings", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(500).json({ success: false, message: "Missing organization context" });
            const actor = staffActorFromRequest(req);
            if (!recoveryAdmin(actor)) throw new StaffOperationError(403, 'Organization administrator or owner required');
            const { seedDefaultPillsForOrg } = await import('../services/orderStatusPillService');
            await seedDefaultPillsForOrg(organizationId);
            const mappings = await staffOps.read(workflowPillMappings.id, actor, {});
            return res.json({ success: true, data: mappings, mappings });
        } catch (error: any) {
            console.error('[WorkflowStatusPillMappings:GET] Error:', error);
            if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, message: error.message });
            return res.status(500).json({ success: false, message: "Failed to fetch workflow status mappings" });
        }
    });

    const mappingInput=z.object({triggerKey:workflowStatusPillTriggerSchema,targetStatusKey:z.string().regex(/^[a-z0-9]+(?:_[a-z0-9]+)*$/).max(100),source:workflowStatusPillAssignmentSourceSchema.optional(),isActive:z.boolean().optional(),overwriteExceptionStatus:z.boolean().optional()}).strict();
    async function mappingFacts(org:string,i:z.infer<typeof mappingInput>,tx?:StaffOperationTransaction){
        if(tx)await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`workflow-pill:${org}:${i.triggerKey}`},0))`);
        const reader=tx??db;
        const q=reader.select().from(orderStatusPills).where(and(eq(orderStatusPills.organizationId,org),eq(orderStatusPills.key,i.targetStatusKey))).limit(1);
        const [pill]=await(tx?q.for('share'):q);if(!pill)throw new StaffOperationError(400,'Target status pill key does not exist in this organization');
        const [mapping]=await reader.select().from(workflowStatusPillMappings).where(and(eq(workflowStatusPillMappings.organizationId,org),eq(workflowStatusPillMappings.triggerKey,i.triggerKey))).limit(1);return {pill,mapping:mapping??null};
    }
    const configureMapping=defineStaffProtected({id:'orders.updateWorkflowPillMapping',description:'Change which organization pill is assigned by a workflow trigger.',version:'1',input:mappingInput,available:workflowAdmin,
        transports:[{method:'PATCH',path:'/api/settings/workflow-status-pill-mappings/:triggerKey'}],effects:['Insert or replace the trigger mapping, including enablement and exception-overwrite policy. No existing order is changed.'],authorize:async(a,i,tx)=>{await mappingFacts(a.organizationId,i,tx);},
        async preview(a,i,tx){const facts=await mappingFacts(a.organizationId,i,tx);return {summary:`Configure ${i.triggerKey} mapping`,details:{organizationId:a.organizationId,previous:facts.mapping,next:i,targetPillId:facts.pill.id},revision:workflowRevision(facts)};},async execute(a,i,tx){const {upsertWorkflowStatusPillMapping}=await import('../services/workflowStatusPillService');return upsertWorkflowStatusPillMapping({...i,organizationId:a.organizationId},tx);},
    });
    staffOps.register(configureMapping);
    app.patch("/api/settings/workflow-status-pill-mappings/:triggerKey", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(500).json({ success: false, message: "Missing organization context" });
            const actor=staffActorFromRequest(req);
            const mapping=await db.transaction(tx=>staffOps.execute(configureMapping.id,actor,{...req.body,triggerKey:req.params.triggerKey},tx));
            return res.json({ success: true, data: mapping });
        } catch (error: any) {
            const message = error instanceof z.ZodError ? fromZodError(error).message : error?.message || "Failed to update workflow status mapping";
            if(error instanceof StaffOperationError)return res.status(error.status).json({success:false,message});
            return res.status(400).json({ success: false, message });
        }
    });

    // Assign Status Pill
    const pillAssignmentInput = ordinaryProductionInput.extend({ statusPillId: z.string().min(1).nullish(), value: z.string().min(1).max(200).nullish(), reason: z.string().trim().max(2000).nullish() });
    async function pillAssignmentPlan(organizationId: string, input: z.infer<typeof pillAssignmentInput>, tx?: StaffOperationTransaction) {
        const executor = tx ?? db;
        if (tx) await lockOrderProductionOverrideLines(tx, organizationId, input.orderId);
        const query = executor.select({ id: orders.id, number: orders.orderNumber, state: orders.state, pillId: orders.statusPillId, label: orders.statusPillValue, updatedAt: orders.updatedAt }).from(orders).where(and(eq(orders.organizationId, organizationId), eq(orders.id, input.orderId))).limit(1);
        const [order] = await (tx ? query.for('update') : query);
        if (!order) throw new StaffOperationError(404, 'Order not found');
        const pillScope = eq(orderStatusPills.organizationId, organizationId);
        const targetQuery = executor.select().from(orderStatusPills).where(and(pillScope, eq(orderStatusPills.isActive, true), input.statusPillId ? eq(orderStatusPills.id, input.statusPillId) : or(eq(orderStatusPills.key, input.value ?? ''), eq(orderStatusPills.name, input.value ?? '')))).limit(1);
        const [target] = input.statusPillId || input.value ? await (tx ? targetQuery.for('share') : targetQuery) : [];
        if ((input.statusPillId || input.value) && !target) throw new StaffOperationError(400, 'Active status pill not found');
        const [previous] = order.pillId || order.label ? await executor.select({ key: orderStatusPills.key }).from(orderStatusPills).where(and(pillScope, order.pillId ? eq(orderStatusPills.id, order.pillId) : eq(orderStatusPills.name, order.label!))).limit(1) : [];
        const schedule = order.state === 'open' && target?.key === 'in_production' && previous?.key !== 'in_production' && order.label?.trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ') !== 'in production';
        return { order, target, schedule };
    }
    const assignStaffPill = defineStaffProtected({
        id: 'orders.assignStatusPill', version: '1', description: 'Set or clear the operational status pill on an organization order.',
        input: pillAssignmentInput, available: () => true, authorize: productionTarget, transports: [{ method: 'PATCH', path: '/api/orders/:orderId/status-pill' }],
        effects: ['Update the order pill, audit and status event, enqueue configured customer/staff notifications, and update count dependencies.', 'Entering the in-production pill on an open order schedules eligible lines using their native routing rules.'],
        async preview({ organizationId }, input, tx) {
            const { order, target, schedule } = await pillAssignmentPlan(organizationId, input, tx);
            const production = schedule ? await inspectRecovery(organizationId, order.id, tx) : null;
            const details = { orderId: order.id, number: order.number, previous: order.label, next: target?.name ?? null, productionScheduling: schedule, reason: input.reason ?? null, notificationRules: target?.notificationRules ?? null };
            return { summary: `Change status pill on order ${order.number}`, details, revision: createHash('sha256').update(JSON.stringify([order, target, production?.previewToken])).digest('hex') };
        },
        async execute({ organizationId, userId, email }, input, tx) {
            const { orderId } = input;
            const { target, schedule } = await pillAssignmentPlan(organizationId, input, tx);
            const { assignOrderStatusPill } = await import('../services/orderStatusPillService');
            const assignment = await assignOrderStatusPill({
                organizationId,
                orderId,
                statusPillId: target?.id ?? null,
                actorUserId: userId,
                actorUserName: email ?? undefined,
                source: 'user',
                reason: input.reason || null,
                scheduleProductionJobs: false,
            }, tx);
            if (assignment.eventId && schedule) {
                await scheduleTransitionProduction(tx, organizationId, orderId, userId);
            }
            const updatedOrder = await new OrdersRepository(tx).getOrderById(organizationId, orderId);
            const label = assignment.statusPill?.name ?? null;
            return {
                success: true,
                data: updatedOrder ? projectStaffOrder(updatedOrder) : null,
                statusPill: assignment.statusPill,
                eventId: assignment.eventId,
                openCountChanged: assignment.openCountChanged,
                message: label ? `Status pill set to "${label}"` : 'Status pill cleared',
            };
        },
    });
    staffOps.register(assignStaffPill);
    app.patch("/api/orders/:orderId/status-pill", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const actor = staffActorFromRequest(req);
            const input = { orderId: req.params.orderId, statusPillId: req.body?.statusPillId, value: req.body?.value ?? req.body?.statusPillValue, reason: req.body?.reason };
            return res.json(await withOperationalEventScope(() => db.transaction(tx => staffOps.execute(assignStaffPill.id, actor, input, tx)), { origin: 'staff' }));
        } catch (error: any) {
            if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, message: error.message });
            console.error('[StatusPill:PATCH] Error:', error);
            return res.status(500).json({ success: false, message: error?.message || "Failed to update status pill" });
        }
    });

    // Order List Notes
    app.get("/api/orders/:id/list-note", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
            res.json(await staffOps.read(orderListNote.id, staffActorFromRequest(req), { orderId: req.params.id }));
        } catch (error) {
            if (error instanceof StaffOperationError) return res.status(error.status).json({message:error.message});
            console.error("Error fetching order list note:", error);
            res.status(500).json({ message: "Failed to fetch list note" });
        }
    });

    app.put("/api/orders/:id/list-note", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
            const userId = getUserId(req.user);
            if (!userId) return res.status(401).json({ message: "User not authenticated" });
            const { id: orderId } = req.params;
            const actor = staffActorFromRequest(req);
            res.json(await db.transaction(tx => staffOps.execute(setOrderListNote.id, actor, { orderId, listLabel: req.body.listLabel || null }, tx)));
        } catch (error) {
            if (error instanceof StaffOperationError) return res.status(error.status).json({message:error.message});
            console.error("Error updating order list note:", error);
            res.status(500).json({ message: "Failed to update list note" });
        }
    });

    // Order Attachments
    const orderAttachmentsView = defineStaffRead({ id: 'documents.orderAttachmentsView', description: 'List order attachments, optionally including line-item files and their scoped identifiers.',
        input: z.object({ orderId: z.string().uuid(), view: z.enum(['order','all']).default('order') }).strict(),
        transports: [{ method: 'GET', path: '/api/orders/:orderId/attachments' }],
        available: actor => actor.permissions.includes('assistant.internal_staff'), authorize: () => {}, pureReadFields: { orderId: 'uuid', view: ['order','all'] },
        projectForDispatch(_actor, result) {
            const data = result as { data: any[]; assets?: any[] };
            const file = (f: any) => ({ id: f.id, fileRecordId: f.fileRecordId, lineItemId: f.orderLineItemId, name: f.displayFilename || f.fileName, role: f.role, side: f.side, status: f.customerUploadReviewStatus, promotion: f.customerUploadPromotionType, source: f.source });
            return { files: data.data.map(file), assets: data.assets?.map(file) ?? [] };
        },
        async read({ organizationId }, { orderId, view }) {
            const order = await storage.getOrderById(organizationId, orderId);
            if (!order) throw new StaffOperationError(404, 'Order not found');
            const whereConditions: any[] = [eq(orderAttachments.orderId, orderId)];
            if (view !== 'all') {
                whereConditions.push(or(isNull(orderAttachments.orderLineItemId), eq(orderAttachments.portalFileCategory, "customer_upload")));
            }
            const files = await db.select().from(orderAttachments).where(and(...whereConditions)).orderBy(desc(orderAttachments.createdAt));
            const namingPolicy = await getFileUploadNamingPolicy(organizationId);
            const orderNumber = (order as any).orderNumber ?? null;

            if (files.length > 0 && process.env.DEBUG_THUMBNAILS) {
                console.log('[OrderAttachments:GET] 📊 Raw DB record (before enrichment):');
                console.log('  - attachmentId:', files[0].id);
                console.log('  - fileUrl:', files[0].fileUrl);
                console.log('  - fileRecordId:', files[0].fileRecordId ?? null);
                console.log('  - thumbnailUrl:', files[0].thumbnailUrl);
                console.log('  - thumbKey:', files[0].thumbKey);
                console.log('  - previewKey:', files[0].previewKey);
            }

            const logOnce = createRequestLogOnce();
            const attachmentItems = await Promise.all(files.map((file) =>
                enrichAttachmentWithUrls(withOrderOriginalArtworkDisplayFilename(file, { orderNumber, namingPolicy }), { logOnce })
            ));
            let lineItemAssetItems: any[] = [];

            if (view === 'all') {
                const lineItemRows = await db
                    .select({ id: orderLineItems.id })
                    .from(orderLineItems)
                    .where(eq(orderLineItems.orderId, orderId));

                const lineItemIds = lineItemRows.map((row) => row.id).filter(Boolean) as string[];

                if (lineItemIds.length) {
                    const linkRows = await db
                        .select({
                            lineItemId: assetLinks.parentId,
                            assetId: assetLinks.assetId,
                            role: assetLinks.role,
                            createdAt: assetLinks.createdAt,
                        })
                        .from(assetLinks)
                        .where(
                            and(
                                eq(assetLinks.organizationId, organizationId),
                                eq(assetLinks.parentType, 'order_line_item'),
                                inArray(assetLinks.parentId, lineItemIds)
                            )
                        )
                        .orderBy(desc(assetLinks.createdAt));

                    const assetIds = Array.from(new Set(linkRows.map((r) => r.assetId).filter(Boolean) as string[]));

                    if (assetIds.length) {
                        const [assetRows, variantRows] = await Promise.all([
                            db
                                .select()
                                .from(assets)
                                .where(and(eq(assets.organizationId, organizationId), inArray(assets.id, assetIds))),
                            db
                                .select()
                                .from(assetVariants)
                                .where(and(eq(assetVariants.organizationId, organizationId), inArray(assetVariants.assetId, assetIds))),
                        ]);

                        const variantsByAssetId = new Map<string, any[]>();
                        for (const v of variantRows as any[]) {
                            const key = String(v.assetId);
                            const list = variantsByAssetId.get(key) ?? [];
                            list.push(v);
                            variantsByAssetId.set(key, list);
                        }

                        const assetsById = new Map<string, any>();
                        for (const a of assetRows as any[]) {
                            assetsById.set(String(a.id), {
                                ...a,
                                variants: variantsByAssetId.get(String(a.id)) ?? [],
                            });
                        }

                        const { enrichAssetPreviewUrls } = await import('../services/assets/enrichAssetWithUrls');
                        const logOnce = createRequestLogOnce();

                        lineItemAssetItems = (await Promise.all((linkRows as any[])
                            .map(async (link) => {
                                const asset = assetsById.get(String(link.assetId));
                                if (!asset) return null;
                                const enriched = await enrichAssetPreviewUrls(asset);
                                const originalAccess = await resolveOriginalFileAccess(asset, { logOnce });
                                const displayAsset = withOrderOriginalArtworkDisplayFilename(enriched as any, { orderNumber, namingPolicy });
                                const filename = String((displayAsset as any).displayFilename ?? (enriched as any).fileName ?? 'Artwork');
                                const previewThumbnailUrl =
                                    (enriched as any).previewThumbnailUrl ??
                                    (enriched as any).thumbnailUrl ??
                                    (enriched as any).thumbUrl ??
                                    null;

                                return {
                                    id: String(link.assetId),
                                    fileRecordId: (enriched as any).fileRecordId ?? (asset as any).fileRecordId ?? null,
                                    filename,
                                    fileName: filename,
                                    displayFilename: filename,
                                    computedDisplayFilename: filename,
                                    mimeType: (enriched as any).mimeType ?? (asset as any)?.mimeType ?? null,
                                    fileSize: (enriched as any).fileSize ?? (asset as any)?.fileSize ?? null,
                                    objectPath: originalAccess.objectPath,
                                    originalUrl: originalAccess.originalUrl,
                                    downloadUrl: originalAccess.downloadUrl,
                                    availabilityStatus: originalAccess.availabilityStatus,
                                    previewThumbnailUrl,
                                    createdAt: link.createdAt ?? (enriched as any).createdAt ?? null,
                                    source: 'line_item' as const,
                                    orderLineItemId: String(link.lineItemId),
                                    parentLineItemId: String(link.lineItemId),
                                    role: String(link.role ?? 'other'),
                                };
                            }))).filter(Boolean);
                    }
                }
            }

            const allItems = uniqueOrderViewerFilesByFileRecordId([...attachmentItems, ...lineItemAssetItems])
                .sort((a, b) => {
                    const at = a?.createdAt ? new Date(a.createdAt).getTime() : 0;
                    const bt = b?.createdAt ? new Date(b.createdAt).getTime() : 0;
                    return bt - at;
                });

            return { success: true, data: allItems };
        },
    });
    staffOps.register(orderAttachmentsView);
    app.get("/api/orders/:orderId/attachments", isAuthenticated, tenantContext, async (req: any, res) => {
        try { return res.json(await staffOps.read(orderAttachmentsView.id, staffActorFromRequest(req), { orderId: req.params.orderId, view: req.query.includeLineItems === 'true' ? 'all' : 'order' })); }
        catch (error) { return res.status(error instanceof StaffOperationError ? error.status : 500).json({ error: 'Failed to fetch order files' }); }
    });

    app.post("/api/orders/:orderId/dev-stage18p-upload-fixtures", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        const parsed = stage18PDevUploadFixturesSchema.safeParse(req.body);
        if (!parsed.success) {
            return res.status(400).json({
                success: false,
                code: "DEV_STAGE_18P_FIXTURE_CONFIRMATION_REQUIRED",
                message: "confirmDevFixtureCreation: true is required.",
            });
        }

        try {
            assertStage18PDevFixtureAccess({
                requestHost: req.get("host"),
                requestOrigin: req.get("origin"),
            });

            const organizationId = getRequestOrganizationId(req);
            const actorUserId = getUserId(req.user);
            if (!organizationId) return res.status(500).json({ error: "Missing organization context" });
            if (!actorUserId) return res.status(401).json({ error: "Authentication required" });

            const [fixtureOrder] = await db
                .select({
                    id: orders.id,
                    customerId: orders.customerId,
                    orderNumber: orders.orderNumber,
                    status: orders.status,
                    state: orders.state,
                    customerName: customers.companyName,
                })
                .from(orders)
                .innerJoin(customers, eq(customers.id, orders.customerId))
                .where(and(
                    eq(orders.id, req.params.orderId),
                    eq(orders.organizationId, organizationId),
                    eq(customers.organizationId, organizationId),
                ))
                .limit(1);

            if (!fixtureOrder || !isStage18PDevFixtureCustomer(fixtureOrder.customerName)) {
                return res.status(404).json({
                    success: false,
                    code: "DEV_STAGE_18P_FIXTURE_NOT_FOUND",
                    message: "A labelled DEV Stage 18P fixture order is required.",
                });
            }
            if (fixtureOrder.status !== "new" || fixtureOrder.state !== "open") {
                return res.status(409).json({
                    success: false,
                    code: "DEV_STAGE_18P_FIXTURE_ORDER_NOT_SAFE",
                    message: "DEV fixture uploads can only be created on a new, open order.",
                });
            }

            const existingInvoice = await db
                .select({ id: invoices.id })
                .from(invoices)
                .where(and(eq(invoices.organizationId, organizationId), eq(invoices.orderId, fixtureOrder.id)))
                .limit(1);
            if (existingInvoice[0]) {
                return res.status(409).json({
                    success: false,
                    code: "DEV_STAGE_18P_FIXTURE_ORDER_BILLED",
                    message: "DEV fixture uploads cannot be created on an invoiced order.",
                });
            }

            const lineItems = await db
                .select({ id: orderLineItems.id, sortOrder: orderLineItems.sortOrder })
                .from(orderLineItems)
                .where(eq(orderLineItems.orderId, fixtureOrder.id))
                .orderBy(asc(orderLineItems.sortOrder), asc(orderLineItems.id));
            if (lineItems.length < 4) {
                return res.status(409).json({
                    success: false,
                    code: "DEV_STAGE_18P_FIXTURE_LINE_ITEMS_REQUIRED",
                    message: "The labelled DEV fixture order must have at least four line items.",
                });
            }

            const actorUserName = `${req.user?.firstName || ""} ${req.user?.lastName || ""}`.trim() || req.user?.email || "DEV fixture staff";
            const existingFixtures = await db
                .select()
                .from(orderAttachments)
                .where(and(
                    eq(orderAttachments.orderId, fixtureOrder.id),
                    eq(orderAttachments.portalFileCategory, "customer_upload"),
                    inArray(orderAttachments.portalDisplayName, stage18PDevFixtureUploadDefinitions.map((fixture) => fixture.fileName)),
                ));
            const existingByName = new Map(existingFixtures.map((fixture) => [fixture.portalDisplayName, fixture]));
            const fixtureResults: Array<{ key: string; attachmentId: string; created: boolean }> = [];

            for (const definition of stage18PDevFixtureUploadDefinitions) {
                let attachment: any = existingByName.get(definition.fileName) ?? null;
                let created = false;
                if (!attachment) {
                    attachment = await persistOrderAttachment({
                        orderId: fixtureOrder.id,
                        organizationId,
                        userId: actorUserId,
                        userName: "DEV TEST ONLY - Stage 18P customer fixture",
                        description: `DEV TEST ONLY - Stage 18P. Harmless generated upload fixture: ${definition.key}.`,
                        orderNumber: fixtureOrder.orderNumber,
                        role: "reference",
                        side: "na",
                        isPrimary: false,
                        source: {
                            kind: "buffer",
                            buffer: stage18PDevFixturePng,
                            originalFilename: definition.fileName,
                            mimeType: "image/png",
                        },
                    });
                    const [updated] = await db
                        .update(orderAttachments)
                        .set({
                            customerVisible: true,
                            portalFileCategory: "customer_upload",
                            portalDisplayName: definition.fileName,
                            portalDescription: `DEV TEST ONLY - Stage 18P. Harmless generated upload fixture: ${definition.key}.`,
                            customerUploadReviewStatus: "pending_review",
                            updatedAt: new Date(),
                        })
                        .where(and(eq(orderAttachments.id, attachment.id), eq(orderAttachments.orderId, fixtureOrder.id)))
                        .returning();
                    attachment = updated ?? attachment;
                    created = true;
                }

                if (!attachment) {
                    throw new Error(`DEV fixture attachment could not be resolved: ${definition.key}`);
                }

                if (created && definition.stage !== "pending") {
                    if (definition.stage === "rejected") {
                        attachment = await reviewCustomerUpload({
                            organizationId,
                            entityType: "order",
                            entityId: fixtureOrder.id,
                            attachmentId: attachment.id,
                            status: "rejected",
                            reviewNote: "DEV TEST ONLY - Stage 18P rejection fixture.",
                            actorUserId,
                            actorUserName,
                            ipAddress: req.ip,
                            userAgent: req.get?.("user-agent") || null,
                        });
                    } else {
                        attachment = await reviewCustomerUpload({
                            organizationId,
                            entityType: "order",
                            entityId: fixtureOrder.id,
                            attachmentId: attachment.id,
                            status: "accepted",
                            reviewNote: "DEV TEST ONLY - Stage 18P accepted fixture.",
                            actorUserId,
                            actorUserName,
                            ipAddress: req.ip,
                            userAgent: req.get?.("user-agent") || null,
                        });
                    }
                }

                if (created && ["promoted", "assigned", "intake", "operational_primary"].includes(definition.stage)) {
                    attachment = await promoteCustomerUpload({
                        organizationId,
                        entityType: "order",
                        entityId: fixtureOrder.id,
                        attachmentId: attachment.id,
                        promotion: "artwork",
                        actorUserId,
                        actorUserName,
                        ipAddress: req.ip,
                        userAgent: req.get?.("user-agent") || null,
                    });
                }

                const targetLineItemId = definition.stage === "assigned" || definition.stage === "intake"
                    ? lineItems[1]!.id
                    : definition.stage === "operational_primary"
                        ? lineItems[2]!.id
                        : null;
                if (created && targetLineItemId) {
                    attachment = await assignPromotedCustomerUpload({
                        organizationId,
                        sourceOrderId: fixtureOrder.id,
                        targetOrderId: fixtureOrder.id,
                        targetLineItemId,
                        attachmentId: attachment.id,
                        assignmentType: "reference_for_line_item",
                        assignmentNote: "DEV TEST ONLY - Stage 18P fixture assignment.",
                        actorUserId,
                        actorUserName,
                        ipAddress: req.ip,
                        userAgent: req.get?.("user-agent") || null,
                    });
                }

                if (created && ["intake", "operational_primary"].includes(definition.stage) && targetLineItemId) {
                    attachment = await selectAssignedCustomerUploadForArtwork({
                        organizationId,
                        sourceOrderId: fixtureOrder.id,
                        targetOrderId: fixtureOrder.id,
                        targetLineItemId,
                        attachmentId: attachment.id,
                        artworkSelectionType: "artwork_side_intake",
                        artworkSelectionNote: "DEV TEST ONLY - Stage 18P fixture intake.",
                        actorUserId,
                        actorUserName,
                        ipAddress: req.ip,
                        userAgent: req.get?.("user-agent") || null,
                    });
                }

                if (created && definition.stage === "operational_primary" && targetLineItemId) {
                    attachment = await designateCustomerUploadArtworkSide({
                        organizationId,
                        sourceOrderId: fixtureOrder.id,
                        targetOrderId: fixtureOrder.id,
                        targetLineItemId,
                        attachmentId: attachment.id,
                        side: "front",
                        designationNote: "DEV TEST ONLY - Stage 18P operational-primary denial fixture.",
                        actorUserId,
                        actorUserName,
                        ipAddress: req.ip,
                        userAgent: req.get?.("user-agent") || null,
                    });
                    const [primaryFixture] = await db
                        .update(orderAttachments)
                        .set({ isPrimary: true, updatedAt: new Date() })
                        .where(and(eq(orderAttachments.id, attachment.id), eq(orderAttachments.orderId, fixtureOrder.id)))
                        .returning();
                    attachment = primaryFixture ?? attachment;
                }

                fixtureResults.push({ key: definition.key, attachmentId: attachment.id, created });
            }

            await db.insert(auditLogs).values({
                organizationId,
                userId: actorUserId,
                userName: actorUserName,
                actionType: "dev_stage18p_upload_fixtures_created",
                entityType: "order",
                entityId: fixtureOrder.id,
                entityName: `DEV TEST ONLY - Stage 18P order ${fixtureOrder.orderNumber}`,
                description: "Created or reused DEV-only Stage 18P customer-upload fixtures.",
                oldValues: null,
                newValues: {
                    fixtureIds: fixtureResults,
                    createdFixtureIds: fixtureResults.filter((fixture) => fixture.created).map((fixture) => fixture.attachmentId),
                    reusedFixtureIds: fixtureResults.filter((fixture) => !fixture.created).map((fixture) => fixture.attachmentId),
                    finalArtwork: false,
                    proofChanged: false,
                    prepressChanged: false,
                    productionChanged: false,
                    billingChanged: false,
                    paymentChanged: false,
                    epsChanged: false,
                },
                ipAddress: req.ip || null,
                userAgent: req.get?.("user-agent") || null,
            });

            return res.status(201).json({
                success: true,
                data: {
                    orderId: fixtureOrder.id,
                    fixtureIds: fixtureResults,
                },
            });
        } catch (error: any) {
            if (error?.status) return res.status(error.status).json({ success: false, code: error.code, message: error.message });
            if (error instanceof CustomerUploadReviewError) return res.status(error.statusCode).json({ success: false, message: error.message });
            console.error("[OrderAttachments:Stage18PDevFixtures] Error:", error);
            return res.status(500).json({ success: false, message: "Failed to create DEV Stage 18P upload fixtures." });
        }
    });

    async function authorizeUpload(actor: StaffOperationActor, i: {orderId:string;attachmentId:string}, tx?:StaffOperationTransaction) {
        const q=(tx??db).select({id:orderAttachments.id}).from(orderAttachments).innerJoin(orders,and(eq(orders.id,orderAttachments.orderId),eq(orders.organizationId,actor.organizationId))).where(and(eq(orderAttachments.orderId,i.orderId),eq(orderAttachments.id,i.attachmentId),eq(orderAttachments.portalFileCategory,'customer_upload'))).limit(1);
        if(!(await (tx?q.for('update'):q)).length) throw new StaffOperationError(404,'Customer upload not found');
    }
    async function previewUploadChange(actor:StaffOperationActor,input:{orderId:string;attachmentId:string;targetLineItemId?:string},fileName:string,tx?:StaffOperationTransaction) {
        const store=tx??db;
        const related=store.select().from(orderAttachments).where(and(eq(orderAttachments.orderId,input.orderId),input.targetLineItemId?or(eq(orderAttachments.orderLineItemId,input.targetLineItemId),eq(orderAttachments.id,input.attachmentId)):eq(orderAttachments.id,input.attachmentId))).orderBy(orderAttachments.id);
        const rows=await(tx?related.for('update'):related);
        const lineQuery=input.targetLineItemId && store.select({specs:orderLineItems.specsJson}).from(orderLineItems).where(and(eq(orderLineItems.orderId,input.orderId),eq(orderLineItems.id,input.targetLineItemId)));
        const line=lineQuery?await(tx?lineQuery.for('update'):lineQuery):[];
        const details={...input,fileName,related:rows.map(r=>({id:r.id,role:r.role,side:r.side,candidate:r.customerUploadPrimaryCandidateSide}))};
        return {summary:'Update customer upload '+fileName,details,revision:artifactFingerprint([actor.organizationId,rows,line])};
    }
    const orderUploadReview = defineStaffProtected({ id: 'documents.orderUploadReview', version: '1', description: 'Apply the native order customer upload review workflow.',
        transports: [{method:'POST',path:'/api/orders/:orderId/attachments/:attachmentId/customer-upload-review'}],
        input: customerUploadReviewSchema.extend({orderId:z.string().uuid(),attachmentId:z.string().uuid()}).strict(), available: actor => actor.permissions.includes('assistant.internal_staff'),
        authorize: authorizeUpload, effects: ['Record review on the scoped customer upload and its native audit trail'],
        async preview(actor,input,tx) {
            const inspectOnly = true;
            const row = await reviewCustomerUpload({
                organizationId: actor.organizationId,
                entityType: "order",
                entityId: input.orderId,
                attachmentId: input.attachmentId,
                status: input.status,
                reviewNote: input.reviewNote,
                actorUserId: actor.userId,
                actorUserName: actor.email ?? null,
                ipAddress: actor.ipAddress,
                userAgent: actor.userAgent,
            }, tx, inspectOnly);
            return previewUploadChange(actor,input,row.fileName,tx);
        },
        async execute(actor,input,tx) {
            const inspectOnly = false;
            const row = await reviewCustomerUpload({
                organizationId: actor.organizationId,
                entityType: "order",
                entityId: input.orderId,
                attachmentId: input.attachmentId,
                status: input.status,
                reviewNote: input.reviewNote,
                actorUserId: actor.userId,
                actorUserName: actor.email ?? null,
                ipAddress: actor.ipAddress,
                userAgent: actor.userAgent,
            }, tx, inspectOnly);
            return {attachmentId:row.id, fileName:row.fileName};
        },
    });
    staffOps.register(orderUploadReview);
    app.post("/api/orders/:orderId/attachments/:attachmentId/customer-upload-review", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            if (!assertInternalStaffUser(req, res)) return;
            const organizationId = getRequestOrganizationId(req);
            const userId = getUserId(req.user);
            if (!organizationId) return res.status(500).json({ error: "Missing organization context" });
            if (!userId) return res.status(401).json({ error: "Authentication required" });

            const parsed = customerUploadReviewSchema.safeParse(req.body);
            if (!parsed.success) return res.status(400).json({ error: fromZodError(parsed.error).message });

            const updated = await db.transaction(async tx => { const actor = staffActorFromRequest(req); await staffOps.execute(orderUploadReview.id, actor, { ...parsed.data, orderId: req.params.orderId, attachmentId: req.params.attachmentId }, tx);
                const [row] = await tx.select().from(orderAttachments).where(and(eq(orderAttachments.id, req.params.attachmentId), eq(orderAttachments.orderId, req.params.orderId))).limit(1); return row; });
            return res.json({ success: true, data: await enrichAttachmentWithUrls(updated) });
        } catch (error: any) {
            if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
            if (error instanceof CustomerUploadReviewError) return res.status(error.statusCode).json({ error: error.message });
            console.error("[OrderAttachments:CustomerUploadReview] Error:", error);
            return res.status(500).json({ error: "Failed to review customer upload" });
        }
    });

    const orderUploadPromotion = defineStaffProtected({ id: 'documents.orderUploadPromotion', version: '1', description: 'Apply the native order customer upload promotion workflow.',
        transports: [{method:'POST',path:'/api/orders/:orderId/attachments/:attachmentId/customer-upload-promotion'}],
        input: customerUploadPromotionSchema.extend({orderId:z.string().uuid(),attachmentId:z.string().uuid()}).strict(), available: actor => actor.permissions.includes('assistant.internal_staff'),
        authorize: authorizeUpload, effects: ['Record promotion on the scoped customer upload and its native audit trail'],
        async preview(actor,input,tx) {
            const inspectOnly = true;
            const row = await promoteCustomerUpload({
                organizationId: actor.organizationId,
                entityType: "order",
                entityId: input.orderId,
                attachmentId: input.attachmentId,
                promotion: input.promotion,
                actorUserId: actor.userId,
                actorUserName: actor.email ?? null,
                ipAddress: actor.ipAddress,
                userAgent: actor.userAgent,
            }, tx, inspectOnly);
            return previewUploadChange(actor,input,row.fileName,tx);
        },
        async execute(actor,input,tx) {
            const inspectOnly = false;
            const row = await promoteCustomerUpload({
                organizationId: actor.organizationId,
                entityType: "order",
                entityId: input.orderId,
                attachmentId: input.attachmentId,
                promotion: input.promotion,
                actorUserId: actor.userId,
                actorUserName: actor.email ?? null,
                ipAddress: actor.ipAddress,
                userAgent: actor.userAgent,
            }, tx, inspectOnly);
            return {attachmentId:row.id, fileName:row.fileName};
        },
    });
    staffOps.register(orderUploadPromotion);
    app.post("/api/orders/:orderId/attachments/:attachmentId/customer-upload-promotion", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            if (!assertInternalStaffUser(req, res)) return;
            const organizationId = getRequestOrganizationId(req);
            const userId = getUserId(req.user);
            if (!organizationId) return res.status(500).json({ error: "Missing organization context" });
            if (!userId) return res.status(401).json({ error: "Authentication required" });

            const parsed = customerUploadPromotionSchema.safeParse(req.body);
            if (!parsed.success) return res.status(400).json({ error: fromZodError(parsed.error).message });

            const updated = await db.transaction(async tx => { const actor = staffActorFromRequest(req); await staffOps.execute(orderUploadPromotion.id, actor, { ...parsed.data, orderId: req.params.orderId, attachmentId: req.params.attachmentId }, tx);
                const [row] = await tx.select().from(orderAttachments).where(and(eq(orderAttachments.id, req.params.attachmentId), eq(orderAttachments.orderId, req.params.orderId))).limit(1); return row; });
            return res.json({ success: true, data: await enrichAttachmentWithUrls(updated) });
        } catch (error: any) {
            if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
            if (error instanceof CustomerUploadReviewError) return res.status(error.statusCode).json({ error: error.message });
            console.error("[OrderAttachments:CustomerUploadPromotion] Error:", error);
            return res.status(500).json({ error: "Failed to promote customer upload" });
        }
    });

    const orderUploadAssignment = defineStaffProtected({ id: 'documents.orderUploadAssignment', version: '1', description: 'Apply the native order customer upload assignment workflow.',
        transports: [{method:'POST',path:'/api/orders/:orderId/attachments/:attachmentId/customer-upload-assignment'}],
        input: customerUploadAssignmentSchema.extend({orderId:z.string().uuid(),attachmentId:z.string().uuid()}).strict(), available: actor => actor.permissions.includes('assistant.internal_staff'),
        authorize: authorizeUpload, effects: ['Record assignment on the scoped customer upload and its native audit trail'],
        async preview(actor,input,tx) {
            const inspectOnly = true;
            const row = await assignPromotedCustomerUpload({
                organizationId: actor.organizationId,
                sourceOrderId: input.orderId,
                targetOrderId: input.targetOrderId,
                targetLineItemId: input.targetLineItemId,
                attachmentId: input.attachmentId,
                assignmentType: input.assignmentType,
                assignmentNote: input.assignmentNote,
                actorUserId: actor.userId,
                actorUserName: actor.email ?? null,
                ipAddress: actor.ipAddress,
                userAgent: actor.userAgent,
            }, tx, inspectOnly);
            return previewUploadChange(actor,input,row.fileName,tx);
        },
        async execute(actor,input,tx) {
            const inspectOnly = false;
            const row = await assignPromotedCustomerUpload({
                organizationId: actor.organizationId,
                sourceOrderId: input.orderId,
                targetOrderId: input.targetOrderId,
                targetLineItemId: input.targetLineItemId,
                attachmentId: input.attachmentId,
                assignmentType: input.assignmentType,
                assignmentNote: input.assignmentNote,
                actorUserId: actor.userId,
                actorUserName: actor.email ?? null,
                ipAddress: actor.ipAddress,
                userAgent: actor.userAgent,
            }, tx, inspectOnly);
            return {attachmentId:row.id, fileName:row.fileName};
        },
    });
    staffOps.register(orderUploadAssignment);
    app.post("/api/orders/:orderId/attachments/:attachmentId/customer-upload-assignment", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            if (!assertInternalStaffUser(req, res)) return;
            const organizationId = getRequestOrganizationId(req);
            const userId = getUserId(req.user);
            if (!organizationId) return res.status(500).json({ error: "Missing organization context" });
            if (!userId) return res.status(401).json({ error: "Authentication required" });

            const parsed = customerUploadAssignmentSchema.safeParse(req.body);
            if (!parsed.success) return res.status(400).json({ error: fromZodError(parsed.error).message });

            const updated = await db.transaction(async tx => { const actor = staffActorFromRequest(req); await staffOps.execute(orderUploadAssignment.id, actor, { ...parsed.data, orderId: req.params.orderId, attachmentId: req.params.attachmentId }, tx);
                const [row] = await tx.select().from(orderAttachments).where(and(eq(orderAttachments.id, req.params.attachmentId), eq(orderAttachments.orderId, req.params.orderId))).limit(1); return row; });
            return res.json({ success: true, data: await enrichAttachmentWithUrls(updated) });
        } catch (error: any) {
            if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
            if (error instanceof CustomerUploadReviewError) return res.status(error.statusCode).json({ error: error.message });
            console.error("[OrderAttachments:CustomerUploadAssignment] Error:", error);
            return res.status(500).json({ error: "Failed to assign customer upload" });
        }
    });

    const orderUploadArtworkSelection = defineStaffProtected({ id: 'documents.orderUploadArtworkSelection', version: '1', description: 'Apply the native order customer upload artwork-selection workflow.',
        transports: [{method:'POST',path:'/api/orders/:orderId/attachments/:attachmentId/customer-upload-artwork-selection'}],
        input: customerUploadArtworkSelectionSchema.extend({orderId:z.string().uuid(),attachmentId:z.string().uuid()}).strict(), available: actor => actor.permissions.includes('assistant.internal_staff'),
        authorize: authorizeUpload, effects: ['Record artwork-selection on the scoped customer upload and its native audit trail'],
        async preview(actor,input,tx) {
            const inspectOnly = true;
            const row = await selectAssignedCustomerUploadForArtwork({
                organizationId: actor.organizationId,
                sourceOrderId: input.orderId,
                targetOrderId: input.targetOrderId,
                targetLineItemId: input.targetLineItemId,
                attachmentId: input.attachmentId,
                artworkSelectionType: input.artworkSelectionType,
                artworkSelectionNote: input.artworkSelectionNote,
                actorUserId: actor.userId,
                actorUserName: actor.email ?? null,
                ipAddress: actor.ipAddress,
                userAgent: actor.userAgent,
            }, tx, inspectOnly);
            return previewUploadChange(actor,input,row.fileName,tx);
        },
        async execute(actor,input,tx) {
            const inspectOnly = false;
            const row = await selectAssignedCustomerUploadForArtwork({
                organizationId: actor.organizationId,
                sourceOrderId: input.orderId,
                targetOrderId: input.targetOrderId,
                targetLineItemId: input.targetLineItemId,
                attachmentId: input.attachmentId,
                artworkSelectionType: input.artworkSelectionType,
                artworkSelectionNote: input.artworkSelectionNote,
                actorUserId: actor.userId,
                actorUserName: actor.email ?? null,
                ipAddress: actor.ipAddress,
                userAgent: actor.userAgent,
            }, tx, inspectOnly);
            return {attachmentId:row.id, fileName:row.fileName};
        },
    });
    staffOps.register(orderUploadArtworkSelection);
    app.post("/api/orders/:orderId/attachments/:attachmentId/customer-upload-artwork-selection", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            if (!assertInternalStaffUser(req, res)) return;
            const organizationId = getRequestOrganizationId(req);
            const userId = getUserId(req.user);
            if (!organizationId) return res.status(500).json({ error: "Missing organization context" });
            if (!userId) return res.status(401).json({ error: "Authentication required" });

            const parsed = customerUploadArtworkSelectionSchema.safeParse(req.body);
            if (!parsed.success) return res.status(400).json({ error: fromZodError(parsed.error).message });

            const updated = await db.transaction(async tx => { const actor = staffActorFromRequest(req); await staffOps.execute(orderUploadArtworkSelection.id, actor, { ...parsed.data, orderId: req.params.orderId, attachmentId: req.params.attachmentId }, tx);
                const [row] = await tx.select().from(orderAttachments).where(and(eq(orderAttachments.id, req.params.attachmentId), eq(orderAttachments.orderId, req.params.orderId))).limit(1); return row; });
            return res.json({ success: true, data: await enrichAttachmentWithUrls(updated) });
        } catch (error: any) {
            if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
            if (error instanceof CustomerUploadReviewError) return res.status(error.statusCode).json({ error: error.message });
            console.error("[OrderAttachments:CustomerUploadArtworkSelection] Error:", error);
            return res.status(500).json({ error: "Failed to select customer upload for artwork-side handling" });
        }
    });

    const orderUploadArtworkSideDesignation = defineStaffProtected({ id: 'documents.orderUploadArtworkSideDesignation', version: '1', description: 'Apply the native order customer upload artwork-side-designation workflow.',
        transports: [{method:'POST',path:'/api/orders/:orderId/attachments/:attachmentId/customer-upload-artwork-side-designation'}],
        input: customerUploadArtworkSideDesignationSchema.extend({orderId:z.string().uuid(),attachmentId:z.string().uuid()}).strict(), available: actor => actor.permissions.includes('assistant.internal_staff'),
        authorize: authorizeUpload, effects: ['Record artwork-side-designation on the scoped customer upload and its native audit trail'],
        async preview(actor,input,tx) {
            const inspectOnly = true;
            const row = await designateCustomerUploadArtworkSide({
                organizationId: actor.organizationId,
                sourceOrderId: input.orderId,
                targetOrderId: input.targetOrderId,
                targetLineItemId: input.targetLineItemId,
                attachmentId: input.attachmentId,
                side: input.side,
                designationNote: input.designationNote,
                actorUserId: actor.userId,
                actorUserName: actor.email ?? null,
                ipAddress: actor.ipAddress,
                userAgent: actor.userAgent,
            }, tx, inspectOnly);
            return previewUploadChange(actor,input,row.fileName,tx);
        },
        async execute(actor,input,tx) {
            const inspectOnly = false;
            const row = await designateCustomerUploadArtworkSide({
                organizationId: actor.organizationId,
                sourceOrderId: input.orderId,
                targetOrderId: input.targetOrderId,
                targetLineItemId: input.targetLineItemId,
                attachmentId: input.attachmentId,
                side: input.side,
                designationNote: input.designationNote,
                actorUserId: actor.userId,
                actorUserName: actor.email ?? null,
                ipAddress: actor.ipAddress,
                userAgent: actor.userAgent,
            }, tx, inspectOnly);
            return {attachmentId:row.id, fileName:row.fileName};
        },
    });
    staffOps.register(orderUploadArtworkSideDesignation);
    app.post("/api/orders/:orderId/attachments/:attachmentId/customer-upload-artwork-side-designation", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            if (!assertInternalStaffUser(req, res)) return;
            const organizationId = getRequestOrganizationId(req);
            const userId = getUserId(req.user);
            if (!organizationId) return res.status(500).json({ error: "Missing organization context" });
            if (!userId) return res.status(401).json({ error: "Authentication required" });

            const parsed = customerUploadArtworkSideDesignationSchema.safeParse(req.body);
            if (!parsed.success) return res.status(400).json({ error: fromZodError(parsed.error).message });

            const updated = await db.transaction(async tx => { const actor = staffActorFromRequest(req); await staffOps.execute(orderUploadArtworkSideDesignation.id, actor, { ...parsed.data, orderId: req.params.orderId, attachmentId: req.params.attachmentId }, tx);
                const [row] = await tx.select().from(orderAttachments).where(and(eq(orderAttachments.id, req.params.attachmentId), eq(orderAttachments.orderId, req.params.orderId))).limit(1); return row; });
            return res.json({ success: true, data: await enrichAttachmentWithUrls(updated) });
        } catch (error: any) {
            if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
            if (error instanceof CustomerUploadReviewError) return res.status(error.statusCode).json({ error: error.message });
            console.error("[OrderAttachments:CustomerUploadArtworkSideDesignation] Error:", error);
            return res.status(500).json({ error: "Failed to designate customer upload artwork side" });
        }
    });

    const orderUploadPrimaryArtworkCandidate = defineStaffProtected({ id: 'documents.orderUploadPrimaryArtworkCandidate', version: '1', description: 'Apply the native order customer upload primary-artwork-candidate workflow.',
        transports: [{method:'POST',path:'/api/orders/:orderId/attachments/:attachmentId/customer-upload-primary-artwork-candidate'}],
        input: customerUploadPrimaryArtworkCandidateSchema.extend({orderId:z.string().uuid(),attachmentId:z.string().uuid()}).strict(), available: actor => actor.permissions.includes('assistant.internal_staff'),
        authorize: authorizeUpload, effects: ['Record primary-artwork-candidate on the scoped customer upload and its native audit trail'],
        async preview(actor,input,tx) {
            const inspectOnly = true;
            const row = await selectCustomerUploadPrimaryArtworkCandidate({
                organizationId: actor.organizationId,
                sourceOrderId: input.orderId,
                targetOrderId: input.targetOrderId,
                targetLineItemId: input.targetLineItemId,
                attachmentId: input.attachmentId,
                side: input.side,
                candidateNote: input.candidateNote,
                actorUserId: actor.userId,
                actorUserName: actor.email ?? null,
                ipAddress: actor.ipAddress,
                userAgent: actor.userAgent,
            }, tx, inspectOnly);
            return previewUploadChange(actor,input,row.fileName,tx);
        },
        async execute(actor,input,tx) {
            const inspectOnly = false;
            const row = await selectCustomerUploadPrimaryArtworkCandidate({
                organizationId: actor.organizationId,
                sourceOrderId: input.orderId,
                targetOrderId: input.targetOrderId,
                targetLineItemId: input.targetLineItemId,
                attachmentId: input.attachmentId,
                side: input.side,
                candidateNote: input.candidateNote,
                actorUserId: actor.userId,
                actorUserName: actor.email ?? null,
                ipAddress: actor.ipAddress,
                userAgent: actor.userAgent,
            }, tx, inspectOnly);
            return {attachmentId:row.id, fileName:row.fileName};
        },
    });
    staffOps.register(orderUploadPrimaryArtworkCandidate);
    app.post("/api/orders/:orderId/attachments/:attachmentId/customer-upload-primary-artwork-candidate", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            if (!assertInternalStaffUser(req, res)) return;
            const organizationId = getRequestOrganizationId(req);
            const userId = getUserId(req.user);
            if (!organizationId) return res.status(500).json({ error: "Missing organization context" });
            if (!userId) return res.status(401).json({ error: "Authentication required" });

            const parsed = customerUploadPrimaryArtworkCandidateSchema.safeParse(req.body);
            if (!parsed.success) return res.status(400).json({ error: fromZodError(parsed.error).message });

            const updated = await db.transaction(async tx => { const actor = staffActorFromRequest(req); await staffOps.execute(orderUploadPrimaryArtworkCandidate.id, actor, { ...parsed.data, orderId: req.params.orderId, attachmentId: req.params.attachmentId }, tx);
                const [row] = await tx.select().from(orderAttachments).where(and(eq(orderAttachments.id, req.params.attachmentId), eq(orderAttachments.orderId, req.params.orderId))).limit(1); return row; });
            return res.json({ success: true, data: await enrichAttachmentWithUrls(updated) });
        } catch (error: any) {
            if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
            if (error instanceof CustomerUploadReviewError) return res.status(error.statusCode).json({ error: error.message });
            console.error("[OrderAttachments:CustomerUploadPrimaryArtworkCandidate] Error:", error);
            return res.status(500).json({ error: "Failed to select customer upload primary artwork candidate" });
        }
    });

    app.get("/api/orders/:id/cancellation-eligibility", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            if (!assertInternalStaffUser(req, res)) return;

            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) {
                return res.status(500).json({ success: false, message: "Missing organization context" });
            }

            const eligibility = await staffOps.read(orderCancellationEligibility.id, staffActorFromRequest(req), { orderId: req.params.id });

            return res.json({ success: true, data: eligibility });
        } catch (error: any) {
            if (error instanceof StaffOperationError) return res.status(error.status).json({success:false, message:error.message});
            console.error("[GET /api/orders/:id/cancellation-eligibility] Error:", error);
            return res.status(500).json({ success: false, message: "Failed to check cancellation eligibility" });
        }
    });

    app.post("/api/orders/:id/cancel", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {
            if (!assertInternalStaffUser(req, res)) return;

            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) {
                return res.status(500).json({ success: false, message: "Missing organization context" });
            }

            const userId = getUserId(req.user);
            if (!userId) {
                return res.status(401).json({ success: false, message: "Authentication required" });
            }

            const parsed = cancelOrderRequestSchema.parse(req.body ?? {});
            const actor=staffActorFromRequest(req);
            const result=await withOperationalEventScope(()=>db.transaction(tx=>staffOps.execute(cancelStaffOrder.id,actor,{...parsed,orderId:req.params.id},tx)),{origin:'staff'}) as Awaited<ReturnType<typeof cancelOrder>>;
            const [fresh]=await db.select().from(orders).where(and(eq(orders.organizationId,organizationId),eq(orders.id,req.params.id))).limit(1);

            return res.json({
                success: true,
                data: {...result,order:projectStaffOrder(fresh??result.order)},
                warnings: result.warnings,
                message: result.warnings.length > 0
                    ? `Order cancelled with ${result.warnings.length} warning(s).`
                    : "Order cancelled.",
            });
        } catch (error: any) {
            if (error instanceof z.ZodError) {
                return res.status(400).json({
                    success: false,
                    code: "VALIDATION_ERROR",
                    message: fromZodError(error).message,
                    details: error.flatten(),
                });
            }
            if (error instanceof OrderCancellationError) {
                return res.status(error.statusCode).json({
                    success: false,
                    code: error.code,
                    message: error.message,
                    details: error.details ?? null,
                });
            }
            console.error("[POST /api/orders/:id/cancel] Error:", error);
            return res.status(500).json({ success: false, message: "Failed to cancel order" });
        }
    });

    // A duplicate is a new commercial order, never a resurrection or mutation
    // of the historical source.  Owner/Admin is resolved by tenantContext.
    staffOps.register(createReplacement);
    staffOps.register(deleteCommercialOrder);
    staffOps.register(duplicateCommercialOrder);
    staffOps.register(orderQuoteCopy);
    staffOps.register(previewReplacement);
    const executeOrderCopyOrDeletion = (id:string, req:any, input:Record<string,unknown>) => {
        const actor = nativeCopyActor(staffActorFromRequest(req), [req.user.firstName,req.user.lastName].filter(Boolean).join(' ') || req.user.email || null);
        return withOperationalEventScope(()=>db.transaction(tx=>staffOps.execute(id,actor,input,tx)));
    };
    app.post("/api/orders/:id/redo/preview", isAuthenticated, tenantContext, isAdminOrOwner, requireOrderLineItemAdminOrOwner, async (req: any,res) => {
        try {
            const organizationId = getRequestOrganizationId(req), actorUserId = getUserId(req.user);
            if (!organizationId || !actorUserId) return res.status(401).json({message:"Staff authorization required."});
            const parsed = redoOrderPreviewSchema.safeParse(req.body);
            if (!parsed.success) return res.status(400).json({message:redoOrderValidationMessages(parsed.error).join(" ")});
            const preview = await staffOps.read(previewReplacement.id,staffActorFromRequest(req),{orderId:req.params.id,details:parsed.data});
            return res.json({preview});
        } catch (error: any) {
            if (error instanceof StaffOperationError && error.status === 404) return res.status(404).json({message:'Order not found.',code:'ORDER_NOT_FOUND'});
            if (error instanceof OrderDuplicationError) return res.status(error.code === "ORDER_NOT_FOUND" ? 404 : error.code === "STALE_SOURCE" ? 409 : 400).json({message:error.message,code:error.code});
            console.error("[Preview Redo Order]",error);
            return res.status(error.statusCode || 500).json({message:error.statusCode ? error.message : "Unable to review replacement pricing. Try again before confirming."});
        }
    });

    app.post("/api/orders/:id/redo", isAuthenticated, tenantContext, isAdminOrOwner, requireOrderLineItemAdminOrOwner, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req);
            const actorUserId = getUserId(req.user);
            if (!organizationId || !actorUserId) return res.status(401).json({ message: "Staff authorization required." });
            const parsed = createRedoOrderSchema.safeParse(req.body);
            if (!parsed.success) return res.status(400).json({ message: redoOrderValidationMessages(parsed.error).join(" ") });
            const order = await executeOrderCopyOrDeletion(createReplacement.id,req,{orderId:req.params.id,redo:parsed.data});
            return res.status(201).json({ order });
        } catch (error: any) {
            if (error instanceof StaffOperationError && error.status === 404) return res.status(404).json({message:'Order not found.',code:'ORDER_NOT_FOUND'});
            if (error instanceof OrderDuplicationError) return res.status(error.code === "ORDER_NOT_FOUND" ? 404 : ["STALE_SOURCE", "REDO_KEY_CONFLICT", "REDO_REVIEW_STALE"].includes(error.code) ? 409 : 400).json({ message: error.message, code: error.code });
            console.error("[Create Redo Order]", error);
            return res.status(error.statusCode || 500).json({ message: error.statusCode ? error.message : "Unable to create replacement order." });
        }
    });

    app.post("/api/orders/:id/duplicate-as-quote", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const actor = staffActorFromRequest(req);
            if (!canDuplicateOrderAsQuote(actor)) return res.status(403).json({ message: "You do not have permission to create quotes." });
            const input = { orderId: req.params.id, idempotencyKey: req.get("Idempotency-Key") };
            if (!orderQuoteCopy.input.safeParse(input).success) return res.status(400).json({ message: "A quote copy request key is required." });
            const result = await withOperationalEventScope(
                () => db.transaction(tx => staffOps.execute(orderQuoteCopy.id, actor, input, tx)), { origin: "staff" },
            ) as { id: string; quoteNumber: string | null; replayed: boolean };
            return res.status(result.replayed ? 200 : 201).json({ success: true, data: result });
        } catch (error) {
            if (error instanceof StaffOperationError) return res.status(error.status).json({ message: error.message });
            if (error instanceof OrderDuplicationError && error.code === "ORDER_NOT_FOUND") return res.status(404).json({ message: "Order not found." });
            console.error("[Duplicate Order as Quote]", error);
            return res.status(500).json({ message: "Could not create a quote from this order." });
        }
    });

    app.post("/api/orders/:id/duplicate", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(500).json({ success: false, message: "Missing organization context" });
            const userId = getUserId(req.user);
            if (!userId) return res.status(401).json({ success: false, message: "User not authenticated" });

            const createDuplicate = () => executeOrderCopyOrDeletion(duplicateCommercialOrder.id,req,{orderId:req.params.id});
            const result = await orderCreationIdempotencyStore.run(
                {
                    scope: `${organizationId}:${userId}:orders:${req.params.id}:duplicate`,
                    key: extractOrderCreationIdempotencyKey(req),
                    fingerprint: buildOrderCreationFingerprint({ route: "POST /api/orders/:id/duplicate", orderId: req.params.id, body: req.body }),
                },
                createDuplicate,
            );
            return res.status(result.replayed ? 200 : 201).json({ success: true, data: { order: result.value } });
        } catch (error: any) {
            if (error instanceof StaffOperationError && error.status === 404) return res.status(404).json({success:false,message:'Order not found.',code:'ORDER_NOT_FOUND'});
            if (error instanceof OrderDuplicationError) {
                return res.status(error.code === "ORDER_NOT_FOUND" ? 404 : 400).json({ success: false, message: error.message, code: error.code });
            }
            if (error?.code === "IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD") {
                return res.status(409).json({ success: false, message: error.message, code: error.code });
            }
            console.error("[POST /api/orders/:id/duplicate] Error:", error);
            return res.status(500).json({ success: false, message: "Failed to duplicate order" });
        }
    });

    app.patch("/api/orders/:orderId/attachments/:attachmentId/portal-visibility", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const actor = staffActorFromRequest(req);
            const input = { ...req.body, orderId: req.params.orderId, attachmentId: req.params.attachmentId };
            const updated = await withOperationalEventScope(() => db.transaction(async tx => {
                await staffOps.execute(updateOrderVisibility.id, actor, input, tx);
                const [row] = await tx.select().from(orderAttachments).where(and(eq(orderAttachments.id,input.attachmentId),eq(orderAttachments.orderId,input.orderId))).limit(1);
                return row;
            }), { origin: 'staff' });
            return res.json({ success: true, data: await enrichAttachmentWithUrls(updated) });
        } catch (error) {
            return res.status(error instanceof StaffOperationError ? error.status : 500).json({ error: 'Unable to update order attachment' });
        }
    });

    // Batched per-line-item preview thumbnails for Order Detail line-item headers
    // Contract: { success: true, data: { [lineItemId]: { thumbUrls: string[] (<=3), thumbCount: number } } }
    const orderLineReadScope={available:()=>true,authorize:()=>{}};
    const orderLinePreviews=defineStaffRead({...orderLineReadScope,id:'orders.lineItemPreviews',description:'Count current artwork by order line and show up to three authenticated thumbnail references per line.',transports:[{method:'GET',path:'/api/orders/:orderId/line-item-previews'}],input:z.object({orderId:z.string().min(1)}).strict(),async read({organizationId},{orderId}){

            const [orderRow] = await db
                .select({ id: orders.id })
                .from(orders)
                .where(and(eq(orders.id, orderId), eq(orders.organizationId, organizationId)))
                .limit(1);

            if (!orderRow) throw new StaffOperationError(404,'Order not found');

            // 1) Fetch line item ids (batched)
            const lineItemRows = await db
                .select({ id: orderLineItems.id })
                .from(orderLineItems)
                .innerJoin(orders, eq(orders.id, orderLineItems.orderId))
                .where(and(eq(orderLineItems.orderId, orderId), eq(orders.organizationId, organizationId)));

            const lineItemIds = lineItemRows.map((r) => r.id).filter(Boolean) as string[];

            if (!lineItemIds.length) {
                return { success: true, data: {} };
            }

            // Seed output map so callers can safely access missing line items
            const out: Record<string, {
                thumbUrls: string[];
                thumbCount: number;
                previews: Array<{ artworkId: string; fileRecordId: string; thumbnailUrl: string }>;
            }> = {};
            for (const id of lineItemIds) out[String(id)] = { thumbUrls: [], thumbCount: 0, previews: [] };

            const resolutions = await lineItemArtworkReadResolver.resolveForLineItems({
                organizationId,
                lineItemIds,
                purpose: "order",
            });
            for (const lineItemId of lineItemIds) {
                const resolution = resolutions.get(lineItemId);
                const previews = resolution?.artwork
                    .filter((artwork) => !!artwork.fileRecordId)
                    .slice(0, 3)
                    .map((artwork) => ({
                        artworkId: artwork.id,
                        fileRecordId: artwork.fileRecordId,
                        thumbnailUrl: `/api/artwork/file-records/${encodeURIComponent(artwork.fileRecordId)}/content?variant=thumbnail`,
                    })) ?? [];
                out[lineItemId] = {
                    thumbUrls: previews.map((preview) => preview.thumbnailUrl),
                    thumbCount: resolution?.artwork.length ?? 0,
                    previews,
                };
            }

            return { success: true, data: out };
    }});
    staffOps.register(orderLinePreviews);
    app.get('/api/orders/:orderId/line-item-previews', isAuthenticated, tenantContext, async (req:any,res)=>{
        try {return res.json(await staffOps.read(orderLinePreviews.id,staffActorFromRequest(req),{orderId:req.params.orderId}));
        } catch (error) {
            if(error instanceof StaffOperationError)return res.status(error.status).json({error:error.message});
            console.error('[OrderLineItemPreviews:GET] Error:', error);
            return res.status(500).json({ error: 'Failed to fetch line item previews' });
        }
    });

    const finishOrderOriginal = async (organizationId:string, attachment:typeof orderAttachments.$inferSelect) => {
        const { triggerThumbnailGenerationForAttachment } = await import('../workers/thumbnailWorker');
        triggerThumbnailGenerationForAttachment({ attachmentType:'order',attachmentId:attachment.id,reason:'order-attachment-upload' });
        await kickoffOrderPdfThumbnailProcessing({organizationId,attachment,logLabel:'OrderAttachments:POST'});
    };
    const attachCurrentOrderFile=attachOriginal(true,finishOrderOriginal), attachCurrentOrderAttachment=attachOriginal(false,finishOrderOriginal);
    staffOps.register(attachCurrentOrderFile);
    staffOps.register(attachCurrentOrderAttachment);
    const fileLink=attachOrderLink(true),attachmentLink=attachOrderLink(false);
    staffOps.register(fileLink);staffOps.register(attachmentLink);
    function postOrderDocument(meta:boolean){return async(req:any,res:any)=>{
      try{
        const actor=staffActorFromRequest(req),orderId=String(meta?req.params.id:req.params.orderId),b=req.body??{};
        const [order]=await db.select({id:orders.id,quoteId:orders.quoteId,number:orders.orderNumber}).from(orders).where(and(eq(orders.organizationId,actor.organizationId),eq(orders.id,orderId))).limit(1);
        if(!order)return res.status(404).json({error:'Order not found'});
        if(b.quoteId && b.quoteId!==order.quoteId)throw new StaffOperationError(400,'Quote does not belong to this order');
        const lineId=b.orderLineItemId||null;
        if(lineId){if(!meta)throw new StaffOperationError(400,'Use the order files route for a line target');const [line]=await db.select({id:orderLineItems.id}).from(orderLineItems).where(and(eq(orderLineItems.id,lineId),eq(orderLineItems.orderId,orderId))).limit(1);if(!line)throw new StaffOperationError(404,'Order line not found');}
        const proofingEdit=b.proofingEdit===true,replacesArtworkId=b.replacesArtworkId??null;
        if((proofingEdit||replacesArtworkId)&&(!meta||!lineId||b.role!=='artwork'||(!b.uploadId&&!b.sourceId)))throw new StaffOperationError(400,'Replacement requires canonical line artwork');
        const role=z.enum(['artwork','proof','reference','customer_po','setup','output','other']).parse(b.role??'other'),side=z.enum(['front','back','both','na']).parse(b.side??'na');
        const options=meta?{orderLineItemId:lineId,role,side,isPrimary:z.boolean().parse(b.isPrimary??false)}:{};
        const quantity=z.number().int().positive().nullish().parse(b.productionQuantity);
        const name=`${req.user.firstName||''} ${req.user.lastName||''}`.trim()||actor.email||actor.userId;
        const external=typeof b.fileUrl==='string' && /^https?:\/\//i.test(b.fileUrl);
        const files=meta?(b.fileBuffer?[{fileName:b.originalFilename,fileBufferBase64:b.fileBuffer,mimeType:b.mimeType}]:undefined):b.files;
        if([!!b.sourceId,!!b.uploadId,!!files,!!b.fileUrl].filter(Boolean).length!==1)throw new StaffOperationError(400,'Select exactly one file source');
        if(external||b.sourceId){const op=external?(meta?fileLink:attachmentLink):(meta?attachCurrentOrderFile:attachCurrentOrderAttachment);
          const input={...options,orderId,description:b.description,...(external?{fileName:b.fileName||b.originalFilename,fileUrl:b.fileUrl,fileSize:b.fileSize,mimeType:b.mimeType,...(meta&&b.thumbnailUrl?{thumbnailUrl:b.thumbnailUrl}:{})}:{sourceId:b.sourceId,source:b.source??'order_attachment',...(meta?{productionQuantity:quantity,replacesArtworkId,proofingEdit}:{})})};
          const row=await withOperationalEventScope(()=>db.transaction(async tx=>{await staffOps.preview(op.id,actor,input,tx);const result=await staffOps.execute(op.id,actor,input,tx) as {attachmentId:string};const [created]=await tx.select().from(orderAttachments).where(and(eq(orderAttachments.id,result.attachmentId),eq(orderAttachments.orderId,orderId)));return created;}));
          // External references are data; never invoke URL enrichment or thumbnail processing on them.
          return res.json({success:true,data:external?row:await enrichAttachmentWithUrls(row)});
        }
        const args={...options,orderId,quoteId:order.quoteId,organizationId:actor.organizationId,userId:actor.userId,userName:name,description:b.description,requestedTarget:b.requestedStorageTarget??b.storageTarget??null,orderNumber:order.number,fileUpload:meta,productionQuantity:quantity,replacesArtworkId,proofingEdit,mirrorProof:!b.uploadId};
        type Source=Parameters<typeof persistOrderAttachment>[0]['source'];
        const sources:Source[]=b.uploadId?[{kind:'upload-session',uploadId:z.string().uuid().parse(b.uploadId),expectedPurpose:'order-attachment',expectedParentId:orderId}]:files?z.array(z.object({fileName:z.string().regex(/^[^:/\\?#\x00-\x1f]{1,255}$/),fileBufferBase64:z.string().min(1).regex(/^[\w+/]+={0,2}$/),mimeType:z.string().nullish()})).min(1).max(50).parse(files).map(f=>({kind:'buffer',originalFilename:f.fileName,mimeType:f.mimeType||'application/octet-stream',buffer:Buffer.from(f.fileBufferBase64,'base64')})):[{kind:'existing-file-record',fileRecordId:await scopedOrderKey(actor.organizationId,normalizeObjectKeyForDb(b.fileUrl)),originalFilename:z.string().regex(/^[^:/\\?#\x00-\x1f]{1,255}$/).parse(b.fileName||b.originalFilename)}];
        const rows=[];for(const source of sources){const proofRequest=b.uploadId&&meta&&(role==='artwork'||role==='proof')?{organizationId:actor.organizationId,actorUserId:actor.userId,requestId:`proofing-upload:${b.uploadId}`,fingerprint:JSON.stringify({orderId,orderLineItemId:lineId,role,side,replacesArtworkId,proofingEdit,productionQuantity:quantity??null})}:undefined;
          const previous=proofRequest?await previousProofGenerationRequest<typeof orderAttachments.$inferSelect>(db,proofRequest):null;
          if(previous){rows.push(await enrichAttachmentWithUrls(previous.result));continue;}
          const row=await withOperationalEventScope(()=>persistOrderAttachment({...args,assetLink:!meta&&source.kind==='existing-file-record',source,proofRequest}));
          await kickoffOrderPdfThumbnailProcessing({organizationId:actor.organizationId,attachment:row,logLabel:'OrderAttachments:POST'});rows.push(await enrichAttachmentWithUrls(row));}
        return res.json({success:true,data:!meta&&(files||b.uploadId)?rows:rows[0]});
      }catch(error){return res.status(error instanceof StaffOperationError?error.status:error instanceof z.ZodError?400:(error as any)?.statusCode??500).json({error:'Unable to attach the requested file'});}
    };}
    app.post('/api/orders/:orderId/attachments',isAuthenticated,tenantContext,postOrderDocument(false));

    app.delete("/api/orders/:orderId/attachments/:attachmentId", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const actor = staffActorFromRequest(req);
            await withOperationalEventScope(() => db.transaction(tx => staffOps.execute(removeAttachment.id, actor, { orderId: req.params.orderId, attachmentId: req.params.attachmentId }, tx)), { origin: 'staff' });
            return res.json({ success: true });
        } catch (error) {
            return res.status(error instanceof StaffOperationError ? error.status : 500).json({ error: 'Failed to remove order file' });
        }
    });

    // Inventory Management Routes
    const inventoryOps = inventoryOperationsFor(app);
    const familyAdmin = (actor: { organizationRole: string | null }) => actor.organizationRole === 'owner' || actor.organizationRole === 'admin';
    const materialRevision = (value: unknown) => createHash('sha256').update(JSON.stringify(value, (_k, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)).digest('hex');
    registerInventoryOperations(inventoryOps);
    inventoryOps.register(materialLookup);
    inventoryOps.register(defineStaffRead({ id: 'materials.list', description: 'Search this organization’s material catalog by product name, internal SKU or vendor SKU. Returns stored catalog fields, including width (inches) and rollLengthFt (feet) when populated. Include inactive records when checking for an existing material.', transports: [{ method: 'GET', path: '/api/materials' }],
        input: z.object({ search: z.string().trim().optional(), includeInactive: z.boolean().optional(), limit: z.number().int().min(1).max(200).optional() }).strict(),
        available: () => true, authorize: () => {}, read: async ({ organizationId }, { search, includeInactive, limit }) => {

            let list = await storage.getAllMaterials(organizationId);
            const familyIds = Array.from(new Set(list.map((material: any) => String(material.materialFamilyId || '')).filter(Boolean)));
            const familyNames = familyIds.length
                ? new Map((await db.select({ id: materialFamilies.id, name: materialFamilies.name }).from(materialFamilies).where(and(eq(materialFamilies.organizationId, organizationId), inArray(materialFamilies.id, familyIds)))).map((family) => [family.id, family.name]))
                : new Map<string, string>();
            const variantMaterialIds = list.filter((material) => material.materialFamilyId).map((material) => material.id);
            const variantValuesByMaterial = new Map<string, Array<{ dimensionId: string; value: string }>>();
            if (variantMaterialIds.length) {
                const variantRows = await db.select({ materialId: materialVariantValues.materialId, dimensionId: materialVariantValues.dimensionId, value: materialVariantValues.value })
                    .from(materialVariantValues)
                    .innerJoin(materialFamilyVariantDimensions, and(eq(materialFamilyVariantDimensions.id, materialVariantValues.dimensionId), eq(materialFamilyVariantDimensions.organizationId, organizationId)))
                    .where(and(eq(materialVariantValues.organizationId, organizationId), inArray(materialVariantValues.materialId, variantMaterialIds)))
                    .orderBy(materialFamilyVariantDimensions.sortOrder, materialFamilyVariantDimensions.id);
                for (const { materialId, ...variantValue } of variantRows) {
                    const previous = variantValuesByMaterial.get(materialId) ?? [];
                    previous.push(variantValue);
                    variantValuesByMaterial.set(materialId, previous);
                }
            }
            const materialIds = list.map((material: any) => String(material.id)).filter(Boolean);
            const linkRows = materialIds.length > 0
                ? await db
                    .select({
                        materialId: materialProductLinks.materialId,
                        productId: materialProductLinks.productId,
                    })
                    .from(materialProductLinks)
                    .where(and(
                        eq(materialProductLinks.organizationId, organizationId),
                        inArray(materialProductLinks.materialId, materialIds),
                        isNull(materialProductLinks.removedAt)
                    ))
                : [];
            const linkedProductIdsByMaterialId = new Map<string, string[]>();
            for (const row of linkRows) {
                const materialId = String(row.materialId);
                const current = linkedProductIdsByMaterialId.get(materialId) || [];
                current.push(String(row.productId));
                linkedProductIdsByMaterialId.set(materialId, current);
            }
            list = list.map((material: any) => ({
                ...toPublicMaterial(material),
                familyName: material.materialFamilyId ? familyNames.get(material.materialFamilyId) ?? null : null,
                displayLabel: material.materialFamilyId && familyNames.get(material.materialFamilyId) ? `${familyNames.get(material.materialFamilyId)} / ${material.name}` : material.name,
                variantValues: variantValuesByMaterial.get(material.id) ?? [],
                linkedProductIds: linkedProductIdsByMaterialId.get(String(material.id)) || [],
            }));

            if (!includeInactive) {
                list = list.filter((m: any) => m?.isActive !== false);
            }

            if (search) {
                const s = search.toLowerCase();
                list = list.filter((m: any) => {
                    const name = String(m?.name || '').toLowerCase();
                    const sku = String(m?.sku || '').toLowerCase();
                    return name.includes(s) || sku.includes(s) || String(m.vendorSku ?? '').toLowerCase().includes(s);
                });
            }

            // Search mode: compact payload for dropdowns/search selectors
            if (search || limit !== undefined) {
                const materialsList = list
                    .slice(0, limit ?? 20)
                    .map((m: any) => ({
                        id: m.id,
                        name: m.name,
                        displayLabel: m.displayLabel || m.name,
                        sku: m.sku, vendorSku: m.vendorSku,
                        materialForm: m.materialForm,
                        inventoryUnit: m.inventoryUnit,
                        consumptionUnit: m.consumptionUnit,
                        vendorCostUnit: m.vendorCostUnit,
                        isActive: m.isActive,
                        linkedProductIds: m.linkedProductIds || [],
                    }));
                return { materials: materialsList };
            }

            return list;
        } }));
    app.get('/api/materials', isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            if (req.query.materialName !== undefined || req.query.familyName !== undefined) {
                return res.json({success:true,data:await inventoryOps.read(materialLookup.id,inventoryActor(req),req.query)});
            }
            const limit = Number(req.query.limit);
            const data = await inventoryOps.read('materials.list', inventoryActor(req), { search: typeof req.query.search === 'string' ? req.query.search : undefined,
                includeInactive: String(req.query.includeInactive).toLowerCase() === 'true', limit: req.query.limit === undefined ? undefined : Number.isFinite(limit) ? Math.max(1, Math.min(200, Math.floor(limit))) : 20 });
            res.json({ success: true, data });
        } catch (err) {
            if (err instanceof InventoryOperationError) return res.status(err.status).json({ error: err.message });
            console.error('Error listing materials', err);
            res.status(500).json({ error: 'Failed to list materials' });
        }
    });

    inventoryOps.register(defineStaffRead({ id: 'materials.csvTemplate', description: 'Download the native material import template', transports: [{ method: 'GET', path: '/api/materials/csv-template' }], input: z.object({}).strict(), available: familyAdmin, authorize: () => {}, async read() {
            const templateData = [
                {
                    'Material ID': '',
                    Name: '13oz Vinyl',
                    SKU: 'VINYL-13OZ',
                    'Material Form': 'roll',
                    Category: 'Vinyl',
                    'Inventory Unit': 'square_foot',
                    'Vendor Cost Unit': 'square_foot',
                    'Consumption Unit': 'square_foot',
                    Width: '54',
                    Height: '',
                    Thickness: '',
                    'Thickness Unit': 'mil',
                    Color: 'White',
                    'Cost Per Unit': '0.2500',
                    'Stock Quantity': '0',
                    'Min Stock Alert': '0',
                    'Is Active': 'true',
                    'Preferred Vendor ID': '',
                    'Vendor SKU': '',
                    'Vendor Cost Per Unit': '',
                    'Roll Length Ft': '150',
                    'Cost Per Roll': '225.00',
                    'Edge Waste In Per Side': '0',
                    'Lead Waste Ft': '0',
                    'Tail Waste Ft': '0',
                },
            ];
            return Papa.unparse(templateData);
        } }));
    app.get('/api/materials/csv-template', isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
        try { const csv = await inventoryOps.read('materials.csvTemplate', inventoryActor(req), {});
            res.setHeader('Content-Type', 'text/csv');
            res.setHeader('Content-Disposition', 'attachment; filename="material-import-template.csv"');
            res.send(csv);
        } catch (error) {
            console.error('Error generating material CSV template:', error);
            res.status(500).json({ error: 'Failed to generate CSV template' });
        }
    });

    inventoryOps.register(defineStaffRead({ id: 'materials.exportLegacy', description: 'Export materials in the staff material editor CSV format', transports: [{ method: 'GET', path: '/api/materials/export' }], input: z.object({}).strict(), available: familyAdmin, authorize: () => {}, async read({ organizationId }) {
            const list = await storage.getAllMaterials(organizationId);

            const exportData = (list || []).map((m: any) => ({
                'Material ID': m.id,
                Name: m.name || '',
                SKU: m.sku || '',
                'Material Form': m.materialForm || '',
                Category: m.category || '',
                'Inventory Unit': m.inventoryUnit || '',
                'Vendor Cost Unit': m.vendorCostUnit || '',
                'Consumption Unit': m.consumptionUnit || '',
                Width: m.width ?? '',
                Height: m.height ?? '',
                Thickness: m.thickness ?? '',
                'Thickness Unit': m.thicknessUnit ?? '',
                Color: m.color ?? '',
                'Cost Per Unit': m.costPerUnit ?? '',
                'Stock Quantity': m.stockQuantity ?? '',
                'Min Stock Alert': m.minStockAlert ?? '',
                'Is Active': m.isActive === false ? 'false' : 'true',
                'Preferred Vendor ID': m.preferredVendorId ?? '',
                'Vendor SKU': m.vendorSku ?? '',
                'Vendor Cost Per Unit': m.vendorCostPerUnit ?? '',
                'Roll Length Ft': m.rollLengthFt ?? '',
                'Cost Per Roll': m.costPerRoll ?? '',
                'Edge Waste In Per Side': m.edgeWasteInPerSide ?? '',
                'Lead Waste Ft': m.leadWasteFt ?? '',
                'Tail Waste Ft': m.tailWasteFt ?? '',
            }));

            return Papa.unparse(exportData);
        } }));
    app.get('/api/materials/export', isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
        try { const csv = await inventoryOps.read('materials.exportLegacy', inventoryActor(req), {});
            res.setHeader('Content-Type', 'text/csv');
            res.setHeader('Content-Disposition', 'attachment; filename="materials.csv"');
            res.send(csv);
        } catch (error) {
            console.error('Error exporting materials:', error);
            res.status(500).json({ error: 'Failed to export materials' });
        }
    });

    async function directImportPlan(actor: ReturnType<typeof inventoryActor>, sourceId: string, tx?: Parameters<Parameters<typeof db.transaction>[0]>[0]) {
            const { organizationId } = actor;
            const source = await readMaterialCsv(actor, sourceId, tx);
            const inventory = new InventoryRepository(tx ?? db);
            const parseResult = Papa.parse(source.csvText, {
                header: true,
                skipEmptyLines: true,
                transformHeader: (header: string) => header.trim(),
            });

            if (parseResult.errors.length > 0) {
                throw Object.assign(new InventoryOperationError(400, 'CSV parsing failed'), { errors: parseResult.errors.map(e => e.message) });
            }

            const rows = parseResult.data as Record<string, string>[];
            if (rows.length === 0) {
                throw new InventoryOperationError(400, 'CSV must contain at least one data row');
            }

            const parseBool = (v: unknown) => {
                if (v == null) return undefined;
                const s = String(v).trim().toLowerCase();
                if (s === '') return undefined;
                if (['true', '1', 'yes', 'y'].includes(s)) return true;
                if (['false', '0', 'no', 'n'].includes(s)) return false;
                return undefined;
            };

            const parseNum = (v: unknown) => {
                if (v == null) return undefined;
                const s = String(v).trim();
                if (s === '') return undefined;
                const n = Number(s);
                return Number.isFinite(n) ? n : undefined;
            };

            let created = 0;
            let updated = 0;
            let skipped = 0;
            const rowErrors: Array<{ row: number; message: string }> = [];
            const changes: Array<{ row: number; materialId: string | null; before: unknown; after: Record<string, unknown>; input: z.infer<typeof updateMaterialSchema> }> = [];
            const previous = new Map<string, typeof materials.$inferSelect>();

            for (let i = 0; i < rows.length; i++) {
                const row = rows[i];
                const materialId = (row['Material ID'] || row['ID'] || '').trim();
                const name = (row['Name'] || '').trim();
                const sku = (row['SKU'] || '').trim();
                const materialForm = (row['Material Form'] || '').trim();
                const inventoryUnit = (row['Inventory Unit'] || '').trim();
                const consumptionUnit = (row['Consumption Unit'] || '').trim();

                if (!name || !sku || !materialForm || !inventoryUnit || !consumptionUnit) {
                    skipped++;
                    rowErrors.push({ row: i + 2, message: 'Name, SKU, Material Form, Inventory Unit, and Consumption Unit are required.' });
                    continue;
                }

                const payload: any = {
                    name,
                    sku,
                    materialForm,
                    category: (row['Category'] || '').trim() || undefined,
                    inventoryUnit,
                    vendorCostUnit: (row['Vendor Cost Unit'] || '').trim() || undefined,
                    consumptionUnit,
                    width: parseNum(row['Width']),
                    height: parseNum(row['Height']),
                    thickness: parseNum(row['Thickness']),
                    thicknessUnit: (row['Thickness Unit'] || '').trim() || undefined,
                    color: (row['Color'] || '').trim() || undefined,
                    costPerUnit: parseNum(row['Cost Per Unit']),
                    stockQuantity: parseNum(row['Stock Quantity']),
                    minStockAlert: parseNum(row['Min Stock Alert']),
                    isActive: parseBool(row['Is Active']),
                    preferredVendorId: (row['Preferred Vendor ID'] || '').trim() || undefined,
                    vendorSku: (row['Vendor SKU'] || '').trim() || undefined,
                    vendorCostPerUnit: parseNum(row['Vendor Cost Per Unit']),
                    rollLengthFt: parseNum(row['Roll Length Ft']),
                    costPerRoll: parseNum(row['Cost Per Roll']),
                    edgeWasteInPerSide: parseNum(row['Edge Waste In Per Side']),
                    leadWasteFt: parseNum(row['Lead Waste Ft']),
                    tailWasteFt: parseNum(row['Tail Waste Ft']),
                };

                try {
                    if (payload.preferredVendorId) { const [vendor] = await (tx ?? db).select({ id: vendors.id }).from(vendors).where(and(eq(vendors.organizationId, organizationId), eq(vendors.id, payload.preferredVendorId))); if (!vendor) throw new Error('Preferred vendor not found'); }
                    if (materialId) {
                        const existing = previous.get(materialId) ?? await inventory.getMaterialById(organizationId, materialId);
                        if (!existing) throw new Error('Material not found');
                        const parsedUpdate = updateMaterialSchema.parse(payload);
                        insertMaterialSchema.parse({ ...toOperationalMaterialConfig(existing), ...parsedUpdate, type: parsedUpdate.materialForm ?? existing.type });
                        const after = inventory.prepareUpdate(existing, parsedUpdate);
                        changes.push({ row: i + 2, materialId, before: { stockQuantity: existing.stockQuantity, costPerUnit: existing.costPerUnit, version: existing.updatedAt }, after, input: parsedUpdate });
                        previous.set(materialId, { ...existing, ...after });
                        updated++;
                    } else {
                        const parsedCreate = insertMaterialSchema.parse(payload);
                        const { organizationId: _orgId, ...materialData } =
                            parsedCreate as typeof parsedCreate & { organizationId?: string };
                        changes.push({ row: i + 2, materialId: null, before: null, after: inventory.prepareCreate(materialData), input: materialData });
                        created++;
                    }
                } catch (err: any) {
                    const message = err instanceof z.ZodError ? fromZodError(err).message : (err?.message || 'Unknown error');
                    rowErrors.push({ row: i + 2, message });
                }
            }

            return { source: { sourceId, filename: source.filename, sha256: source.sha256 }, changes, imported: { created, updated, skipped }, errors: rowErrors };
    }
    const directInput = materialSourceInput.extend({ dryRun: z.boolean().default(false) });
    inventoryOps.register(inventoryWrite({ id: 'materials.importCsv', description: 'Validate or apply staff material-editor CSV rows from a staged original', transports: [{ method: 'POST', path: '/api/materials/import' }], input: directInput, available: familyAdmin, authorize: () => {}, version: '1', effects: ['Apply valid reviewed rows, including stock and costs; dry run does not write to materials'],
        async preview(a, i, tx) { const plan = await directImportPlan(a, i.sourceId, tx); const details = { ...plan, changes: plan.changes.map(({ input, ...change }) => change), dryRun: i.dryRun }; return { revision: materialRevision(details), summary: `${i.dryRun ? 'Validate' : 'Apply'} ${plan.changes.length} material CSV rows`, details }; },
        async execute(a, i, tx) { const { imported, errors, changes } = await directImportPlan(a, i.sourceId, tx);
            if (!i.dryRun) for (const change of changes) { try { await tx.transaction(async sp => { const repo = new InventoryRepository(sp); if (change.materialId) await repo.updateMaterial(a.organizationId, change.materialId, change.input); else await repo.createMaterial(a.organizationId, insertMaterialSchema.parse(change.input)); }); } catch (e) { imported[change.materialId ? 'updated' : 'created']--; errors.push({ row: change.row, message: e instanceof Error ? e.message : 'Unknown error' }); } }
            return { message: i.dryRun ? 'Material import validated' : 'Materials imported successfully', imported, errors };
        } }));
    app.post('/api/materials/import', isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
        try { const actor = inventoryActor(req);
            const result = await db.transaction(async tx => { const args = req.body?.sourceId ? directInput.parse(req.body) : { sourceId: (await stageMaterialCsv(actor, req.body?.csvData, undefined, tx)).sourceId, dryRun: Boolean(req.body?.dryRun) }; return inventoryOps.execute('materials.importCsv', actor, args, tx); }); res.json(result);
        } catch (error) {
            if (error instanceof InventoryOperationError) return res.status(error.status).json({ error: error.message, ...('errors' in error ? { errors: error.errors } : {}) });
            console.error('Error importing materials:', error);
            res.status(500).json({ error: 'Failed to import materials' });
        }
    });

    app.get('/api/materials/low-stock', isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(500).json({ error: 'Missing organization context' });
            const alerts = await inventoryOps.read('inventory.lowStock', inventoryActor(req), {});
            res.json({ success: true, data: alerts });
        } catch (err) {
            console.error('Error getting low stock alerts', err);
            if (err instanceof InventoryOperationError) return res.status(err.status).json({ error: err.message });
            res.status(500).json({ error: 'Failed to get low stock alerts' });
        }
    });

    app.get('/api/material-reorder-requests', isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(500).json({ error: 'Missing organization context' });
            const requests = await inventoryOps.read('inventory.reorders', inventoryActor(req), {});
            res.json({ success: true, data: requests });
        } catch (err) {
            console.error('Error fetching material reorder requests', err);
            if (err instanceof InventoryOperationError) return res.status(err.status).json({ error: err.message });
            res.status(500).json({ error: 'Failed to fetch material reorder requests' });
        }
    });

    inventoryOps.register(defineStaffRead({ id: 'materials.get', description: 'Read a material and linked product IDs. Stored width is in inches and rollLengthFt is in feet when populated.', transports: [{ method: 'GET', path: '/api/materials/:id' }],
        input: z.object({ materialId: z.string().min(1) }).strict(), available: () => true, authorize: () => {}, async read({ organizationId }, { materialId }) {
            const material = await storage.getMaterialById(organizationId, materialId);
            if (!material) throw new InventoryOperationError(404, 'Material not found');
            const linkedProducts = await storage.listProductsForMaterial(organizationId, materialId, { activeOnly: true });
            return { ...toPublicMaterial(material), linkedProductIds: linkedProducts.map(product => product.id) };
        } }));
    app.get('/api/materials/:id', isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            res.json({ success: true, data: await inventoryOps.read('materials.get', inventoryActor(req), { materialId: req.params.id }) });
        } catch (err) {
            if (err instanceof InventoryOperationError) return res.status(err.status).json({ error: err.message });
            console.error('Error fetching material', err);
            res.status(500).json({ error: 'Failed to fetch material' });
        }
    });

    inventoryOps.register(inventoryWrite({ id: 'materials.duplicate', description: 'Duplicate material configuration and active product links with zero starting stock', transports: [{ method: 'POST', path: '/api/materials/:id/duplicate' }],
        input: z.object({ materialId: z.string().min(1) }).strict(), available: familyAdmin, authorize: () => {}, version: '1', effects: ['Create active independent material with unique name and SKU and zero stock', 'Copy eligible active product links'],
        async preview({ organizationId }, i, tx) { const plan = await prepareDuplicateMaterial({ organizationId, ...i }, tx); return { revision: materialRevision(plan), summary: `Create ${plan.materialFields.name} (${plan.materialFields.sku})`, details: { sourceMaterialId: i.materialId, material: plan.materialFields, linkedProductIds: plan.linkedProductIds } }; },
        execute: ({ organizationId }, i, tx) => duplicateMaterial({ organizationId, ...i }, tx) }));
    app.post('/api/materials/:id/duplicate', isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(500).json({ error: 'Missing organization context' });

            const result = await db.transaction(tx => inventoryOps.execute('materials.duplicate', inventoryActor(req), { materialId: String(req.params.id) }, tx)) as Awaited<ReturnType<typeof duplicateMaterial>>;

            return res.json({
                success: true,
                data: result.material,
                created: true,
                sourceMaterialId: String(req.params.id),
                copiedProductLinkIds: result.copiedProductLinkIds,
            });
        } catch (err) {
            if (err instanceof InventoryOperationError) return res.status(err.status).json({ success: false, error: err.message });
            if (err instanceof DuplicateMaterialError) {
                return res.status(err.statusCode).json({
                    success: false,
                    code: err.code,
                    error: err.message,
                });
            }
            if (err instanceof z.ZodError) return res.status(400).json({ success: false, error: fromZodError(err).message });
            if (typeof (err as any)?.code === 'string' && String((err as any).code).startsWith('MATERIAL_WEIGHT_')) {
                return res.status(400).json({ success: false, error: (err as any).message, code: (err as any).code });
            }
            console.error('[POST /api/materials/:id/duplicate] Error:', err);
            return res.status(500).json({ success: false, error: 'Failed to duplicate material' });
        }
    });

    const materialDocument = materialCreateDocument;
    const createMaterialInput = z.object({ material: materialDocument }).strict();
    async function materialCreationPreview(organizationId: string, document: z.infer<typeof materialDocument>, tx?: Parameters<Parameters<typeof db.transaction>[0]>[0], variant = false) {
            const material = insertMaterialSchema.parse(document);
            const executor = tx ?? db;
            const existing = !variant && await materialMutationService.findByExactName(organizationId, material.name, executor);
            if (existing) return { action: 'return_existing', materialId: existing.id, name: existing.name, version: existing.updatedAt, costPerUnit: existing.costPerUnit, stockQuantity: existing.stockQuantity };
            if (material.materialFamilyId && !variant) throw new MaterialMutationError('MATERIAL_FAMILY_ASSIGNMENT_REQUIRED', 'Use the Material Family controls to change family membership and dimension values.', 400);
            await materialMutationService.assertAvailableSku(executor, organizationId, material.sku);
            if (material.preferredVendorId) {
                const [vendor] = await executor.select({ id: vendors.id }).from(vendors).where(and(eq(vendors.organizationId, organizationId), eq(vendors.id, material.preferredVendorId)));
                if (!vendor) throw new MaterialMutationError('MATERIAL_VENDOR_NOT_FOUND', 'Select a preferred vendor from this organization.', 400);
            }
            const inventory = new InventoryRepository(executor);
            return { action: 'create', fields: inventory.prepareCreate(material), links: await inventory.planProductLinks(organizationId, null, material.linkedProductIds ?? []) };
    }
    inventoryOps.register(inventoryWrite({ id: 'materials.create', description: 'Create a material with opening inventory, costs and optional product links', transports: [{ method: 'POST', path: '/api/materials' }],
        input: createMaterialInput, available: familyAdmin, authorize: () => {}, version: '1', effects: ['Create material with reviewed opening quantity and configuration unless the same name exists', 'Link eligible products to a newly created material'],
        async preview({ organizationId }, i, tx) { const details = await materialCreationPreview(organizationId, i.material, tx); return { revision: materialRevision(details), summary: `${details.action === 'create' ? 'Create' : 'Return existing'} material ${i.material.name}`, details }; },
        async execute({ organizationId }, i, tx) {
            const parsed = insertMaterialSchema.parse(i.material);
            const { organizationId: _orgId, linkedProductIds: rawLinkedProductIds = [], ...materialData } =
                parsed as typeof parsed & { organizationId?: string; linkedProductIds?: string[] };
            const linkedProductIds = normalizeLinkedProductIds(rawLinkedProductIds);
            const creation = await materialMutationService.create({ organizationId, material: materialData, executor: tx });
            if (!creation.created) return { success: true, data: toPublicMaterial(creation.material), created: false, duplicate: true };
            const created = creation.material;
            const warnings: any[] = [];
            let finalLinkedProductIds: string[] = [];
            if (linkedProductIds.length > 0) {
                try {
                    const linkResult = await tx.transaction(sp => new InventoryRepository(sp).replaceProductsForMaterial(organizationId, created.id, linkedProductIds));
                    finalLinkedProductIds = linkResult.linkedProductIds;
                    const warning = buildMaterialLinkWarning(linkResult.ignoredProductIds);
                    if (warning) warnings.push(warning);
                } catch (linkError) {
                    console.error('[Materials] Failed to link products after material create', {
                        materialId: created.id,
                        linkedProductIds,
                        error: linkError,
                    });
                    warnings.push({
                        code: "MATERIAL_PRODUCT_LINKS_FAILED",
                        message: "Material was saved, but linked products could not be updated. You can retry from the material editor.",
                    });
                }
            }
            return {
                success: true,
                data: { ...toPublicMaterial(created), linkedProductIds: finalLinkedProductIds },
                created: true,
                duplicate: false,
                warnings,
            };
        } }));
    app.post('/api/materials', isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {
            const material = insertMaterialSchema.parse(normalizeMaterialPurchaseUnits(req.body));
            res.json(await db.transaction(tx => inventoryOps.execute('materials.create', inventoryActor(req), { material: JSON.parse(JSON.stringify(material)) }, tx)));
        } catch (err) {
            if (err instanceof InventoryOperationError) return res.status(err.status).json({ error: err.message });
            if (err instanceof MaterialMutationError) return res.status(err.statusCode).json({ error: err.message, ...(err.code === "MATERIAL_DUPLICATE" ? { duplicate: true, data: err.data } : {}), code: err.code });
            if ((err as any)?.code === '23505') {
                try {
                    const organizationId = getRequestOrganizationId(req);
                    if (!organizationId) return res.status(500).json({ error: 'Missing organization context' });
                    const parsed = insertMaterialSchema.parse(req.body);
                    const normalizedName = String(parsed.name || '').trim().toLowerCase();
                    if (normalizedName) {
                        const [existing] = await db
                            .select()
                            .from(materials)
                            .where(
                                and(
                                    eq(materials.organizationId, organizationId),
                                    sql`lower(trim(${materials.name})) = ${normalizedName}`
                                )
                            )
                            .limit(1);

                        if (existing) {
                            return res.json({
                                success: true,
                                data: toPublicMaterial(existing),
                                created: false,
                                duplicate: true,
                            });
                        }
                    }
                } catch {
                    // fallthrough to generic handling
                }
            }
            if (err instanceof z.ZodError) return res.status(400).json({ error: fromZodError(err).message });
            if (typeof (err as any)?.code === 'string' && String((err as any).code).startsWith('MATERIAL_WEIGHT_')) {
                return res.status(400).json({ error: (err as any).message, code: (err as any).code });
            }
            res.status(500).json({ error: 'Failed to create material' });
        }
    });

    const fields = updateMaterialSchema.shape;
    const editMaterialSchema = updateMaterialSchema.extend({
                expectedUpdatedAt: z.string().datetime({ offset: true }).optional(),
                width: fields.width.nullable(),
                height: fields.height.nullable(),
                thickness: fields.thickness.nullable(),
                weightValue: fields.weightValue.nullable(),
                weightUnit: fields.weightUnit.nullable(),
                weightBasis: fields.weightBasis.nullable(),
                preferredVendorName: fields.preferredVendorName.nullable(),
                vendorSku: fields.vendorSku.nullable(),
                vendorNotes: fields.vendorNotes.nullable(),
                vendorCostPerUnit: fields.vendorCostPerUnit.nullable(),
                inventoryUnitsPerPurchaseUnit: fields.inventoryUnitsPerPurchaseUnit.nullable(),
                minimumPurchaseQuantity: fields.minimumPurchaseQuantity.nullable(),
                rollLengthFt: fields.rollLengthFt.nullable(),
                costPerRoll: fields.costPerRoll.nullable(),
                edgeWasteInPerSide: fields.edgeWasteInPerSide.nullable(),
                leadWasteFt: fields.leadWasteFt.nullable(),
                tailWasteFt: fields.tailWasteFt.nullable(),
            });
    inventoryOps.register(inventoryWrite({ id: 'materials.update', description: 'Edit material configuration, costs, and product links without changing stock', transports: [{ method: 'PATCH', path: '/api/materials/:id' }],
        input: z.object({ materialId: z.string().min(1), changes: boundedStaffDocument(editMaterialSchema.strict()) }).strict(), available: familyAdmin, authorize: () => {}, version: '1', effects: ['Update material configuration and normalized costs', 'Replace linked products only when supplied; no stock adjustment'],
        async preview({ organizationId }, { materialId, changes }, tx) { const { expectedUpdatedAt, ...material } = changes;
            const { current, patch, linkedProductIds } = await materialMutationService.prepareUpdate({ organizationId, materialId, material, expectedUpdatedAt }, tx);
            const inventory = new InventoryRepository(tx ?? db), after = inventory.prepareUpdate(current, patch);
            const before = Object.fromEntries(Object.keys(after).map(key => [key, current[key as keyof typeof current]]));
            const links = linkedProductIds === undefined ? null : await inventory.planProductLinks(organizationId, materialId, linkedProductIds);
            const details = { materialId, name: current.name, openingStockUnchanged: current.stockQuantity, currentCost: current.costPerUnit, before, after, links };
            return { revision: materialRevision([current.updatedAt, details]), summary: `Update material ${current.name}`, details };
        }, execute({ organizationId }, { materialId, changes }, tx) { const { expectedUpdatedAt, ...material } = changes; return materialMutationService.update({ organizationId, materialId, material, expectedUpdatedAt }, tx); } }));
    app.patch('/api/materials/:id', isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {
            const changes = editMaterialSchema.parse(req.body);
            const updated = await db.transaction(tx => inventoryOps.execute('materials.update', inventoryActor(req), { materialId: req.params.id, changes: JSON.parse(JSON.stringify(changes)) }, tx)) as Awaited<ReturnType<typeof materialMutationService.update>>;
            const warning = buildMaterialLinkWarning(updated.ignoredProductIds);
            res.json({ success: true, data: { ...toPublicMaterial(updated.material), linkedProductIds: updated.linkedProductIds }, warnings: warning ? [warning] : [] });
        } catch (err) {
            if (err instanceof InventoryOperationError) return res.status(err.status).json({ error: err.message });
            if (err instanceof MaterialMutationError) {
                const field = err.code === "MATERIAL_DUPLICATE_SKU" ? "sku" : err.code === "MATERIAL_VENDOR_NOT_FOUND" ? "preferredVendorId" : err.code === "MATERIAL_DUPLICATE" ? "name" : undefined;
                return res.status(err.statusCode).json({ error: err.message, code: err.code, field, ...(err.code === "MATERIAL_DUPLICATE" ? { duplicate: true, data: err.data } : {}) });
            }
            if (err instanceof z.ZodError) return res.status(400).json({ error: err.issues[0]?.message || 'Check the Material fields.', field: err.issues[0]?.path[0] });
            if (err instanceof Error && "code" in err && String(err.code).startsWith("MATERIAL_WEIGHT_")) {
                const code = String(err.code);
                const field = code.endsWith("_UNIT") ? "weightUnit" : code.endsWith("_BASIS") ? "weightBasis" : "weightValue";
                return res.status(400).json({ error: err.message, code, field });
            }
            console.error('[Materials] Material update transaction failed', { materialId: req.params.id, error: err });
            res.status(500).json({ error: 'Failed to update material. Try again.' });
        }
    });

    app.delete('/api/materials/:id', isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(500).json({ error: 'Missing organization context' });
            res.json(await db.transaction(tx => inventoryOps.execute('materials.delete', inventoryActor(req), { materialId: req.params.id }, tx)));
        } catch (err) {
            if (err instanceof InventoryOperationError) return res.status(err.status).json({ error: err.message });
            res.status(500).json({ error: 'Failed to delete material' });
        }
    });

    app.post('/api/materials/:id/adjust', isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(500).json({ error: 'Missing organization context' });
            const parsed = manualInventoryAdjustmentSchema.parse(req.body);
            const adjustment = await db.transaction(tx => inventoryOps.execute('inventory.adjust', inventoryActor(req), { materialId: req.params.id, ...parsed }, tx));

            res.json({ success: true, data: adjustment, message: 'Inventory adjusted' });
        } catch (err) {
            if (err instanceof InventoryOperationError) return res.status(err.status).json({ error: err.message });
            if (err instanceof z.ZodError) return res.status(400).json({ error: fromZodError(err).message });
            if ((err as any)?.message === 'Adjustment would make stock negative') {
                return res.status(400).json({ error: 'Adjustment would make stock negative' });
            }
            res.status(500).json({ error: 'Failed to adjust inventory' });
        }
    });

    app.post('/api/materials/:id/reorder-requests', isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(500).json({ error: 'Missing organization context' });
            const parsed = insertMaterialReorderRequestSchema.parse({ ...req.body, materialId: req.params.id });
            const created = await db.transaction(tx => inventoryOps.execute('inventory.requestReorder', inventoryActor(req), parsed, tx));
            res.json({ success: true, data: created, message: 'Reorder request created' });
        } catch (err) {
            if (err instanceof InventoryOperationError) return res.status(err.status).json({ error: err.message });
            if (err instanceof z.ZodError) return res.status(400).json({ error: fromZodError(err).message });
            if ((err as any)?.message === 'Open reorder request already exists for this material') {
                return res.status(409).json({ error: 'Open reorder request already exists for this material' });
            }
            console.error('Error creating material reorder request', err);
            res.status(500).json({ error: 'Failed to create reorder request' });
        }
    });

    app.post('/api/material-reorder-requests/:id/mark-ordered', isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(500).json({ error: 'Missing organization context' });
            const userId = getUserId(req.user);
            if (!userId) return res.status(401).json({ error: 'Not authenticated' });
            const updated = await db.transaction(tx => inventoryOps.execute('inventory.markOrdered', inventoryActor(req), { requestId: req.params.id }, tx));
            res.json({ success: true, data: updated, message: 'Reorder request marked ordered' });
        } catch (err) {
            const message = String((err as any)?.message || 'Failed to mark reorder request ordered');
            if (err instanceof InventoryOperationError) return res.status(err.status).json({ error: err.message });
            if (message.includes('not found')) return res.status(404).json({ error: message });
            if (message.includes('Only requested')) return res.status(400).json({ error: message });
            console.error('Error marking material reorder request ordered', err);
            res.status(500).json({ error: 'Failed to mark reorder request ordered' });
        }
    });

    app.post('/api/material-reorder-requests/:id/cancel', isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(500).json({ error: 'Missing organization context' });
            const userId = getUserId(req.user);
            if (!userId) return res.status(401).json({ error: 'Not authenticated' });
            const updated = await db.transaction(tx => inventoryOps.execute('inventory.cancelReorder', inventoryActor(req), { requestId: req.params.id }, tx));
            res.json({ success: true, data: updated, message: 'Reorder request cancelled' });
        } catch (err) {
            const message = String((err as any)?.message || 'Failed to cancel reorder request');
            if (err instanceof InventoryOperationError) return res.status(err.status).json({ error: err.message });
            if (message.includes('not found')) return res.status(404).json({ error: message });
            if (message.includes('Only requested or ordered')) return res.status(400).json({ error: message });
            console.error('Error cancelling material reorder request', err);
            res.status(500).json({ error: 'Failed to cancel reorder request' });
        }
    });

    app.post('/api/material-reorder-requests/:id/receive', isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(500).json({ error: 'Missing organization context' });
            const userId = getUserId(req.user);
            if (!userId) return res.status(401).json({ error: 'Not authenticated' });
            const parsed = materialReorderReceiveSchema.parse(req.body);
            const result = await db.transaction(tx => inventoryOps.execute('inventory.receiveReorder', inventoryActor(req), { ...parsed, requestId: req.params.id }, tx));
            res.json({ success: true, data: result, message: 'Reorder request received' });
        } catch (err) {
            if (err instanceof InventoryOperationError) return res.status(err.status).json({ error: err.message });
            if (err instanceof z.ZodError) return res.status(400).json({ error: fromZodError(err).message });
            const message = String((err as any)?.message || 'Failed to receive reorder request');
            if (message.includes('not found')) return res.status(404).json({ error: message });
            if (message.includes('Only requested or ordered')) return res.status(400).json({ error: message });
            console.error('Error receiving material reorder request', err);
            res.status(500).json({ error: 'Failed to receive reorder request' });
        }
    });

    app.get('/api/materials/:id/adjustments', isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(500).json({ error: 'Missing organization context' });
            const adjustments = await inventoryOps.read('inventory.adjustments', inventoryActor(req), { materialId: req.params.id });
            res.json({ success: true, data: adjustments });
        } catch (err) {
            if (err instanceof InventoryOperationError) return res.status(err.status).json({ error: err.message });
            res.status(500).json({ error: 'Failed to fetch adjustments' });
        }
    });

    app.get('/api/materials/:id/usage', isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const usage = await inventoryOps.read('inventory.materialUsage', inventoryActor(req), { materialId: req.params.id });
            res.json({ success: true, data: usage });
        } catch (err) {
            if (err instanceof InventoryOperationError) return res.status(err.status).json({ error: err.message });
            res.status(500).json({ error: 'Failed to fetch material usage' });
        }
    });

    // Material usage subroutes for orders
    app.get('/api/orders/:id/material-usage', isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(500).json({ error: 'Missing organization context' });
            const usage = await inventoryOps.read('inventory.orderUsage', inventoryActor(req), { orderId: req.params.id });
            res.json({ success: true, data: usage });
        } catch (err) {
            if (err instanceof InventoryOperationError) return res.status(err.status).json({ error: err.message });
            console.error('Error fetching material usage', err);
            res.status(500).json({ error: 'Failed to fetch material usage' });
        }
    });

    inventoryOps.register(inventoryWrite({ id: 'inventory.deductOrder', description: 'Record production usage and deduct compatible stock for order items not already accounted for', transports: [{ method: 'POST', path: '/api/orders/:id/deduct-inventory' }],
        input: z.object({ orderId: z.string().min(1) }).strict(), available: familyAdmin, authorize: requireReservationOrder, version: '1', effects: ['Record reviewed material usage on eligible order items', 'Reduce stock and append ledger movements only when unit conversion is supported'],
        async preview({ organizationId }, { orderId }, tx) { const details = await new InventoryRepository(tx ?? db).planOrderDeduction(organizationId, orderId); return { revision: materialRevision(details), summary: `Record ${details.steps.length} usage rows; skip ${details.warnings.length} stock deductions`, details }; },
        async execute({ organizationId, userId }, { orderId }, tx) { const repo = new InventoryRepository(tx); const deductionResult = await repo.autoDeductInventoryWhenOrderMovesToProduction(organizationId, orderId, userId); return { deductionResult, usage: await repo.getMaterialUsageByOrder(orderId) }; } }));
    app.post('/api/orders/:id/deduct-inventory', isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(500).json({ error: 'Missing organization context' });
            const userId = getUserId(req.user);
            if (!userId) return res.status(401).json({ error: 'Not authenticated' });
            const { deductionResult, usage } = await db.transaction(tx => inventoryOps.execute('inventory.deductOrder', inventoryActor(req), { orderId: req.params.id }, tx)) as { deductionResult: Awaited<ReturnType<InventoryRepository['autoDeductInventoryWhenOrderMovesToProduction']>>; usage: unknown };
            res.json({
                success: true,
                data: usage,
                message: deductionResult.skippedStockDeductionCount > 0
                    ? "Inventory deduction completed with skipped stock mutation(s); manual inventory review required."
                    : "Inventory deducted",
                deductionResult,
            });
        } catch (err) {
            console.error('Error deducting inventory manually', err);
            if (err instanceof InventoryOperationError) return res.status(err.status).json({ error: err.message });
            res.status(500).json({ error: 'Failed to deduct inventory' });
        }
    });

    app.delete("/api/orders/:id", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
            res.json(await executeOrderCopyOrDeletion(deleteCommercialOrder.id,req,{orderId:req.params.id}));
        } catch (error) {
            if (error instanceof StaffOperationError) return res.status(error.status).json({message:error.message});
            if (error instanceof OrderDeletionProtectedError) {
                return res.status(error.statusCode).json({
                    success: false,
                    message: error.message,
                    code: error.code,
                    details: error.details,
                });
            }
            console.error("Error deleting order:", error);
            res.status(500).json({ message: "Failed to delete order" });
        }
    });

    app.get("/api/quotes/:id/conversion-preview", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const actor = staffActorFromRequest(req);
            const { selection } = await quoteConversionPreview(actor.organizationId, req.params.id);
            return res.json(selection.preview);
        } catch (error) {
            return res.status(error instanceof StaffOperationError ? error.status : 500)
                .json({ message: error instanceof StaffOperationError ? error.message : "Quote conversion preview is unavailable." });
        }
    });

    app.post("/api/quotes/:id/convert-to-order", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(500).json({ success: false, message: "Missing organization context" });
            const userId = getUserId(req.user);
            if (!userId) return res.status(401).json({ success: false, message: "User not authenticated" });
            const { poNumber, dueDate, promisedDate, priority, notesInternal, deadlineJson, selectedLineIds, expectedSourceFingerprint } = req.body || {};
            const convertQuoteForRequest = async () => {
                const input = {
                    quoteId: req.params.id,
                    selectedLineIds,
                    expectedSourceFingerprint,
                    deadlineJson: deadlineJson === undefined ? undefined : orderDeadlineStateSchema.nullable().parse(deadlineJson),
                    poNumber: poNumber ? String(poNumber) : undefined,
                    dueDate: dueDate ? new Date(dueDate).toISOString() : undefined,
                    promisedDate: promisedDate ? new Date(promisedDate).toISOString() : undefined,
                    priority: priority || "normal",
                    notesInternal: notesInternal ?? undefined,
                };
                const actor = staffActorFromRequest(req);
                return withOperationalEventScope(() => db.transaction(tx => staffOps.execute(quoteConversion.id, actor, input, tx)));
            };
            const key = extractOrderCreationIdempotencyKey(req);
            const fingerprint = buildOrderCreationFingerprint({
                route: "POST /api/quotes/:id/convert-to-order",
                quoteId: req.params.id,
                body: req.body,
            });
            const result = await orderCreationIdempotencyStore.run(
                {
                    scope: `${organizationId}:${userId}:quotes:${req.params.id}:convert-to-order`,
                    key,
                    fingerprint,
                },
                convertQuoteForRequest,
            );
            res.status(result.replayed ? 200 : 201).json({ success: true, data: { order: result.value } });
        } catch (error: any) {
            console.error("[QUOTE TO ORDER CONVERSION] failed", error);
            if (error instanceof StaffOperationError) return res.status(error.status).json({success:false,message:error.message});
            if (error?.code === "IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD") {
                return res.status(409).json({
                    success: false,
                    message: error.message,
                    code: error.code,
                });
            }
            if (error instanceof OrderIdentityError) {
                const statusCode = error.code === "ORDER_CONTACT_CUSTOMER_CONFLICT"
                    ? 409
                    : error.code === "ORDER_CUSTOMER_NOT_FOUND" || error.code === "ORDER_CONTACT_NOT_FOUND"
                        ? 404
                        : 400;
                return res.status(statusCode).json({
                    success: false,
                    message: error.message,
                    code: error.code,
                });
            }
            const status = error?.statusCode || (error?.message?.includes('already converted') ? 409 : 500);
            res.status(status).json({
                success: false,
                message: error?.message || "Failed to convert quote to order",
                code: error?.code,
                errors: error?.errors,
            });
        }
    });

    // Convert quote to order (LEGACY ENDPOINT - kept for backward compatibility)
    app.post("/api/orders/from-quote/:quoteId", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
            const userId = getUserId(req.user);
            if (!userId) {
                return res.status(401).json({ message: "User not authenticated" });
            }

            const { quoteId } = req.params;
            const { poNumber, dueDate, promisedDate, priority, notesInternal, customerId, contactId } = req.body;
            const userRole = String(req.actorOrgRole ?? req.orgRole ?? '').toLowerCase();

            console.log('[CONVERT QUOTE TO ORDER] Starting conversion:', {
                quoteId,
                userId,
                userRole,
                providedCustomerId: customerId,
                providedContactId: contactId,
                dueDate,
                promisedDate,
                priority,
            });

            // Get the quote to check its source and customerId
            const quote = await storage.getQuoteById(organizationId, quoteId);
            if (!quote) {
                console.error('[CONVERT QUOTE TO ORDER] Quote not found:', quoteId);
                return res.status(404).json({ message: "Quote not found" });
            }

            console.log('[CONVERT QUOTE TO ORDER] Quote details:', {
                quoteId: quote.id,
                quoteNumber: quote.quoteNumber,
                quoteCustomerId: quote.customerId,
                quoteContactId: quote.contactId,
                quoteSource: quote.source,
                lineItemsCount: quote.lineItems?.length || 0,
            });

            let finalCustomerId: string | null;
            let finalContactId: string | null;

            // Handle customer quick quote differently
            if (quote.source === 'customer_quick_quote') {
                if (quote.customerId) {
                    finalCustomerId = quote.customerId;
                    finalContactId = null;
                } else if (userRole === 'customer' || !['owner', 'admin', 'manager', 'employee'].includes(userRole)) {
                    try {
                        finalCustomerId = await ensureCustomerForUser(userId);
                        finalContactId = null;
                    } catch (error) {
                        return res.status(400).json({
                            message: "Cannot convert quote to order: No customer account found. Please contact support to set up your customer account."
                        });
                    }
                } else {
                    finalCustomerId = customerId;
                    finalContactId = contactId || null;
                    if (!finalCustomerId) {
                        return res.status(400).json({ message: "Customer ID is required to convert this quote to an order" });
                    }
                }
            } else {
                finalCustomerId = customerId !== undefined ? customerId || null : quote.customerId || null;
                finalContactId = contactId !== undefined ? contactId || null : quote.contactId || null;

                if (!finalCustomerId && !finalContactId) {
                    return res.status(400).json({
                        message: "This quote is missing a customer or contact. Please edit the quote and select a buyer before converting to an order.",
                        code: "ORDER_IDENTITY_REQUIRED",
                    });
                }
            }

            const convertQuoteForRequest = async () => {
                const input = {quoteId,
                    poNumber: poNumber ? String(poNumber) : undefined,
                    dueDate: dueDate || undefined,
                    promisedDate: promisedDate || undefined,
                    priority,
                    notesInternal,
                    customerId: finalCustomerId,
                    contactId: finalContactId,
                };
                const portal = req.user?.accountType === 'PORTAL_CUSTOMER' || req.user?.role === 'customer';
                const actor = portal ? {organizationId,userId,organizationRole:null,permissions:[],email:req.user?.email} : staffActorFromRequest(req);
                return withOperationalEventScope(()=>db.transaction(async tx=>{
                    if(!portal)return staffOps.execute(legacyQuoteConversion.id,actor,input,tx);
                    await legacyQuoteConversion.authorize(actor,input,tx);
                    return legacyQuoteConversion.execute(actor,input,tx);
                }));
            };

            const key = extractOrderCreationIdempotencyKey(req);
            const fingerprint = buildOrderCreationFingerprint({
                route: "POST /api/orders/from-quote/:quoteId",
                quoteId,
                body: req.body,
            });
            const result = await orderCreationIdempotencyStore.run(
                {
                    scope: `${organizationId}:${userId}:orders:from-quote:${quoteId}`,
                    key,
                    fingerprint,
                },
                convertQuoteForRequest,
            );

            res.json(result.value);
        } catch (error: any) {
            console.error("[CONVERT QUOTE TO ORDER] Error:", error);
            if (error?.code === "IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD") {
                return res.status(409).json({
                    message: error.message,
                    error: error.message,
                    code: error.code,
                });
            }
            if (error?.message?.includes('already converted')) {
                return res.status(409).json({
                    message: error.message,
                    error: error.message
                });
            }
            const status = error?.statusCode || 500;
            res.status(status).json({
                success: false,
                message: error?.message || "Failed to convert quote to order",
                error: error?.message,
                code: error?.code,
                errors: error?.errors,
            });
        }
    });

    registerManualFulfillmentStatus(app,isAuthenticated,tenantContext);

    // Customer portal: My Quotes (customer_quick_quote only)
    app.get('/api/portal/my-quotes', isAuthenticated, portalContext, async (req: any, res) => {
        try {
            const portalCustomer = getPortalCustomer(req);
            if (!portalCustomer) {
                return res.status(403).json({ error: 'No customer account linked to this user' });
            }
            const { organizationId, id: customerId } = portalCustomer;
            const quotes = await storage.getQuotesForCustomer(organizationId, customerId, { source: 'customer_quick_quote' });
            res.json({ success: true, data: quotes });
        } catch (error) {
            console.error('Error fetching portal quotes:', error);
            res.status(500).json({ error: 'Failed to fetch quotes' });
        }
    });

    // Customer portal: My Orders
    app.get('/api/portal/my-orders', isAuthenticated, portalContext, async (req: any, res) => {
        try {
            const portalCustomer = getPortalCustomer(req);
            if (!portalCustomer) {
                return res.status(403).json({ error: 'No customer account linked to this user' });
            }
            const { organizationId, id: customerId } = portalCustomer;
            const orders = await storage.getAllOrders(organizationId, { customerId });
            res.json({ success: true, data: orders });
        } catch (error) {
            console.error('Error fetching portal orders:', error);
            res.status(500).json({ error: 'Failed to fetch orders' });
        }
    });

    // Customer portal: Convert quote
    app.post('/api/portal/convert-quote/:id', isAuthenticated, portalContext, async (req: any, res) => {
        try {
            const portalCustomer = getPortalCustomer(req);
            if (!portalCustomer) {
                return res.status(403).json({ error: 'No customer account linked to this user' });
            }
            const { organizationId, id: customerId } = portalCustomer;
            const quoteId = req.params.id;
            const userId = getUserId(req.user);
            if (!userId) return res.status(401).json({ error: 'Unauthorized' });

            const quote = await storage.getQuoteById(organizationId, quoteId, userId);
            if (!quote) return res.status(404).json({ error: 'Quote not found' });
            if (quote.customerId !== customerId) {
                return res.status(403).json({ error: 'Quote does not belong to this customer' });
            }

            const existingState = await storage.getQuoteWorkflowState(quoteId);
            if (!existingState || existingState.status !== 'customer_approved') {
                await storage.updateQuoteWorkflowState(quoteId, { status: 'customer_approved', approvedByCustomerUserId: userId, customerNotes: req.body?.customerNotes || null });
            }
            const order = await canonicalOrderOperations.convertQuoteToOrder({ organizationId, actorUserId: userId, quoteId, options: {
                priority: req.body?.priority,
                dueDate: req.body?.dueDate || undefined,
                promisedDate: req.body?.promisedDate || undefined,
                notesInternal: req.body?.internalNotes,
            } });
            await storage.createOrderAuditLog({
                orderId: order.id,
                userId,
                userName: `${req.user.firstName || ''} ${req.user.lastName || ''}`.trim() || req.user.email,
                actionType: 'converted_by_customer',
                fromStatus: 'pending_customer_approval',
                toStatus: 'new',
                note: req.body?.note || null,
                metadata: null,
            });
            res.json({ success: true, data: order });
        } catch (error: any) {
            console.error('Error converting quote (portal):', error);
            if (error?.message?.includes('already converted')) {
                return res.status(409).json({ error: error.message });
            }
            const status = error?.statusCode || 500;
            res.status(status).json({
                success: false,
                error: error?.message || 'Failed to convert quote',
                code: error?.code,
                errors: error?.errors,
            });
        }
    });

    // Order-specific Audit & Files
    for (const operation of Object.values(orderNotes)) staffOps.register(operation);
    function orderNoteHandler(operation: typeof orderNotes[keyof typeof orderNotes], status = 200, message?: string): import('express').RequestHandler {
        return async (req, res) => {
            try {
                const actor = staffActorFromRequest(req);
                const { id, ...params } = req.params;
                const input = { ...((req.method === 'POST' || req.method === 'PUT') ? req.body : {}), ...params, ...(id && {orderId:id}),
                    ...(operation === orderNotes.lineNotesRead && typeof req.query.category === 'string' && req.query.category && {category:req.query.category}) };
                const data = operation.kind === 'read' ? await staffOps.read(operation.id, actor, input) :
                    await withOperationalEventScope(() => db.transaction(tx => staffOps.execute(operation.id, actor, input, tx)), {origin:'staff'});
                res.status(status).json({success:true, data, ...(message && {message})});
            } catch (e) {
                res.status(e instanceof StaffOperationError ? e.status : 500).json({message:e instanceof StaffOperationError ? e.message : 'Order operation failed'});
            }
        };
    }
    app.get('/api/orders/:id/audit', isAuthenticated, tenantContext, orderNoteHandler(orderNotes.orderAuditRead));

    app.get('/api/orders/:orderId/internal-notes', isAuthenticated, tenantContext, orderNoteHandler(orderNotes.internalNotesRead, 200, 'Order internal notes loaded'));

    app.post('/api/orders/:orderId/internal-notes', isAuthenticated, tenantContext, orderNoteHandler(orderNotes.internalNoteCreate, 201, 'Order internal note added'));

    // Families are organizational only; selectors continue to use /api/materials
    // and therefore receive concrete inventory-bearing Material IDs.
    inventoryOps.register(defineStaffRead({ id: 'materialFamilies.list', description: 'List material families, dimensions and concrete variants', transports: [{ method: 'GET', path: '/api/material-families' }],
        input: z.object({}).strict(), available: () => true, authorize: () => {}, async read({ organizationId }) {
            const families = await db.select().from(materialFamilies).where(eq(materialFamilies.organizationId, organizationId)).orderBy(materialFamilies.name);
            const familyIds = families.map((family) => family.id);
            if (!familyIds.length) return [];
            const [variants, dimensions, values] = await Promise.all([
                db.select().from(materials).where(and(eq(materials.organizationId, organizationId), inArray(materials.materialFamilyId, familyIds))).orderBy(materials.name),
                db.select().from(materialFamilyVariantDimensions).where(and(eq(materialFamilyVariantDimensions.organizationId, organizationId), inArray(materialFamilyVariantDimensions.materialFamilyId, familyIds))).orderBy(materialFamilyVariantDimensions.sortOrder),
                db.select().from(materialVariantValues).where(eq(materialVariantValues.organizationId, organizationId)),
            ]);
            const valuesByMaterial = new Map<string, typeof values>();
            for (const value of values) valuesByMaterial.set(value.materialId, [...(valuesByMaterial.get(value.materialId) ?? []), value]);
            return families.map((family) => ({ ...family,
                dimensions: dimensions.filter((dimension) => dimension.materialFamilyId === family.id),
                variants: variants.filter((material) => material.materialFamilyId === family.id).map((material) => ({ ...toPublicMaterial(material), variantValues: valuesByMaterial.get(material.id) ?? [] })),
            }));
        } }));
    app.get('/api/material-families', isAuthenticated, tenantContext, async (req: any, res) => {
        try { return res.json({ success: true, data: await inventoryOps.read('materialFamilies.list', inventoryActor(req), {}) }); }
        catch (error) { if (error instanceof InventoryOperationError) return res.status(error.status).json({ error: error.message }); console.error('Error listing material families', error); return res.status(500).json({ error: 'Failed to list material families' }); }
    });

    inventoryOps.register(defineStaffRead({ id: 'materialFamilies.get', description: 'Read a material family, dimensions and concrete variants', transports: [{ method: 'GET', path: '/api/material-families/:id' }],
        input: z.object({ familyId: z.string().min(1) }).strict(), available: () => true, authorize: () => {}, async read({ organizationId }, { familyId }) {
            const context = await materialFamilyCreationService.getFamilyContext(organizationId, familyId);
            if (!context) throw new InventoryOperationError(404, 'Material family not found');
            const variantIds = context.variants.map(({ id }) => id);
            const values = variantIds.length ? await db.select().from(materialVariantValues).where(and(
                eq(materialVariantValues.organizationId, organizationId),
                inArray(materialVariantValues.materialId, variantIds),
            )) : [];
            const valuesByMaterial = new Map<string, typeof values>();
            for (const value of values) {
                const materialValues = valuesByMaterial.get(value.materialId) ?? [];
                materialValues.push(value);
                valuesByMaterial.set(value.materialId, materialValues);
            }
            return { ...context.family, dimensions: context.dimensions,
                variants: context.variants.map((material) => ({ ...toPublicMaterial(material), variantValues: valuesByMaterial.get(material.id) ?? [] })),
            };
        } }));
    app.get('/api/material-families/:id', isAuthenticated, tenantContext, async (req: any, res) => {
        try { return res.json({ success: true, data: await inventoryOps.read('materialFamilies.get', inventoryActor(req), { familyId: req.params.id }) });
        } catch (error) {
            if (error instanceof InventoryOperationError) return res.status(error.status).json({ error: error.message });
            console.error('Error loading material family', error);
            return res.status(500).json({ error: 'Failed to load material family' });
        }
    });

    inventoryOps.register(inventoryWrite({ id: 'materialFamilies.create', description: 'Create an organizational family with initial variant dimensions', transports: [{ method: 'POST', path: '/api/material-families' }],
        input: familyForm.refine(i => new Set(i.dimensions.map(d => d.key)).size === i.dimensions.length, 'Dimension keys must be unique'),
        available: familyAdmin, version: '1', effects: ['Create organizational material family', 'Create the listed dimensions in order; no stock changes'],
        async authorize({ organizationId }, i, tx) {
            const [existing] = await (tx ?? db).select({ id: materialFamilies.id }).from(materialFamilies).where(and(eq(materialFamilies.organizationId, organizationId), eq(materialFamilies.name, i.name))).limit(1);
            if (existing) throw new InventoryOperationError(409, 'Material family name already exists in this organization');
        }, preview: (a, i) => ({ revision: JSON.stringify([a.organizationId, i.name, 'absent']), summary: `Create material family ${i.name}`, details: i }),
        execute: (a, i, tx) => materialFamilyCreationService.createFamily({ organizationId: a.organizationId, ...i }, tx) }));
    const familyBatch=familyBatchOperation(inventoryOps,materialCreationPreview);
    inventoryOps.register(familyBatch);
    app.post('/api/material-families', isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(500).json({ error: 'Missing organization context' });
            if (req.body?.variants !== undefined) {
                const result=await db.transaction(tx=>inventoryOps.execute(familyBatch.id, inventoryActor(req),req.body,tx)) as {status:string};
                return res.status(result.status==='partially_failed'?207:201).json({success:result.status==='succeeded',data:result});
            }
            const created = await db.transaction(tx => inventoryOps.execute('materialFamilies.create', inventoryActor(req), req.body, tx));
            return res.status(201).json({ success: true, data: created });
        } catch (error) { if (error instanceof InventoryOperationError) return res.status(error.status).json({ error: error.message }); if ((error as any)?.code === '23505' || (error as any)?.cause?.code === '23505') return res.status(409).json({ error: 'Material family name already exists in this organization' }); console.error('Error creating material family', error); return res.status(500).json({ error: 'Failed to create material family' }); }
    });

    inventoryOps.register(inventoryWrite({ id: 'materialFamilies.update', description: 'Update material family metadata and active status', transports: [{ method: 'PATCH', path: '/api/material-families/:id' }],
        input: z.object({ familyId: z.string().min(1), changes: z.object({ ...familyFields, name: familyFields.name.optional(), isActive: z.boolean().optional() }).strict().refine(i => Object.keys(i).length > 0) }).strict(),
        available: familyAdmin, version: '1', effects: ['Update family metadata or lifecycle without altering child stock'], authorize: () => {},
        async preview({ organizationId }, { familyId, changes }, tx) {
            const query = (tx ?? db).select().from(materialFamilies).where(and(eq(materialFamilies.organizationId, organizationId), eq(materialFamilies.id, familyId)));
            const [family] = await (tx ? query.for('update') : query);
            if (!family) throw new InventoryOperationError(404, 'Material family not found');
            return { revision: materialRevision(family), summary: `Update material family ${family.name}`, details: { familyId, before: { name: family.name, description: family.description, isActive: family.isActive }, changes } };
        }, async execute({ organizationId }, { familyId, changes }, tx) {
            if (changes.isActive !== undefined && Object.keys(changes).length === 1) return materialFamilyLifecycleService.updateLifecycle({ organizationId, familyId, isActive: changes.isActive }, tx);
            const [updated] = await tx.update(materialFamilies).set({ ...changes, updatedAt: new Date() }).where(and(eq(materialFamilies.id, familyId), eq(materialFamilies.organizationId, organizationId))).returning();
            if (!updated) throw new InventoryOperationError(404, 'Material family not found');
            return updated;
        } }));
    app.patch('/api/material-families/:id', isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req); if (!organizationId) return res.status(500).json({ error: 'Missing organization context' });
            const updated = await db.transaction(tx => inventoryOps.execute('materialFamilies.update', inventoryActor(req), { familyId: req.params.id, changes: req.body }, tx));
            if (!updated) return res.status(404).json({ error: 'Material family not found' });
            return res.json({ success: true, data: updated });
        } catch (error) { if (error instanceof InventoryOperationError) return res.status(error.status).json({ error: error.message }); if (error instanceof MaterialFamilyLifecycleError) return res.status(error.statusCode).json({ error: error.message, code: error.code }); if ((error as any)?.code === '23505' || (error as any)?.cause?.code === '23505') return res.status(409).json({ error: 'Material family name already exists in this organization' }); return res.status(500).json({ error: 'Failed to update material family' }); }
    });

    const dimensionTarget = z.object({ familyId: z.string().min(1), dimensionId: z.string().min(1) }).strict();
    const sortOrder = z.number().int().min(0).max(1000).optional();
    async function familyDimensions(organizationId: string, familyId: string, tx?: Parameters<Parameters<typeof db.transaction>[0]>[0]) {
        const executor = tx ?? db;
        const q = executor.select().from(materialFamilies).where(and(eq(materialFamilies.organizationId, organizationId), eq(materialFamilies.id, familyId)));
        const [family] = await (tx ? q.for('update') : q);
        if (!family) throw new MaterialFamilyLifecycleError('FAMILY_NOT_FOUND', 'Material family not found', 404);
        const dims = await executor.select().from(materialFamilyVariantDimensions).where(and(eq(materialFamilyVariantDimensions.organizationId, organizationId), eq(materialFamilyVariantDimensions.materialFamilyId, familyId))).orderBy(materialFamilyVariantDimensions.id);
        return { family, dims };
    }
    inventoryOps.register(inventoryWrite({ id: 'materialFamilies.addDimension', description: 'Add a variant dimension to a material family', transports: [{ method: 'POST', path: '/api/material-families/:id/dimensions' }],
        input: z.object({ familyId: z.string().min(1), ...dimensionFields, sortOrder }).strict(), available: familyAdmin, version: '1', effects: ['Create one variant dimension on the selected family'],
        async authorize({ organizationId }, i, tx) { const { dims } = await familyDimensions(organizationId, i.familyId, tx); if (dims.some(d => d.key === i.key)) throw new InventoryOperationError(409, 'That variant dimension already exists for this family'); },
        async preview({ organizationId }, i, tx) { const { family, dims } = await familyDimensions(organizationId, i.familyId, tx); return { revision: materialRevision([family.updatedAt, dims]), summary: `Add ${i.displayName} to ${family.name}`, details: { ...i, familyName: family.name } }; },
        execute: ({ organizationId }, i, tx) => materialFamilyLifecycleService.createDimension({ organizationId, ...i, executor: tx }) }));
    app.post('/api/material-families/:id/dimensions', isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req); if (!organizationId) return res.status(500).json({ error: 'Missing organization context' });
            const dimension = await db.transaction(tx => inventoryOps.execute('materialFamilies.addDimension', inventoryActor(req), { ...req.body, familyId: req.params.id }, tx));
            return res.status(201).json({ success: true, data: dimension });
        } catch (error) { if (error instanceof InventoryOperationError) return res.status(error.status).json({ error: error.message }); if (error instanceof MaterialFamilyLifecycleError) return res.status(error.statusCode).json({ error: error.message, code: error.code }); if ((error as any)?.code === '23505') return res.status(409).json({ error: 'That variant dimension already exists for this family' }); return res.status(500).json({ error: 'Failed to create variant dimension' }); }
    });

    const dimensionState = async (organizationId: string, i: z.infer<typeof dimensionTarget>, tx?: Parameters<Parameters<typeof db.transaction>[0]>[0]) => {
        const { family, dims } = await familyDimensions(organizationId, i.familyId, tx);
        const dimension = dims.find(d => d.id === i.dimensionId);
        if (!dimension) throw new MaterialFamilyLifecycleError('DIMENSION_NOT_FOUND', 'Variant dimension not found', 404);
        return { familyName: family.name, dimension };
    };
    inventoryOps.register(inventoryWrite({ id: 'materialFamilies.updateDimension', description: 'Rename or reorder a variant dimension', transports: [{ method: 'PATCH', path: '/api/material-families/:familyId/dimensions/:dimensionId' }],
        input: dimensionTarget.extend({ displayName: dimensionFields.displayName.optional(), sortOrder }).refine(i => i.displayName !== undefined || i.sortOrder !== undefined), available: familyAdmin, version: '1', effects: ['Update selected dimension display name or sort order'],
        async authorize({ organizationId }, i, tx) { await dimensionState(organizationId, i, tx); }, async preview({ organizationId }, i, tx) { const before = await dimensionState(organizationId, i, tx); return { revision: JSON.stringify(before), summary: `Update ${before.dimension.displayName} on ${before.familyName}`, details: { before, changes: i } }; },
        execute: ({ organizationId }, i, tx) => materialFamilyLifecycleService.updateDimension({ organizationId, ...i }, tx) }));
    app.patch('/api/material-families/:familyId/dimensions/:dimensionId', isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req); if (!organizationId) return res.status(500).json({ error: 'Missing organization context' });
            const dimension = await db.transaction(tx => inventoryOps.execute('materialFamilies.updateDimension', inventoryActor(req), { ...req.body, familyId: req.params.familyId, dimensionId: req.params.dimensionId }, tx));
            return res.json({ success: true, data: dimension });
        } catch (error) { if (error instanceof InventoryOperationError) return res.status(error.status).json({ error: error.message }); if (error instanceof MaterialFamilyLifecycleError) return res.status(error.statusCode).json({ error: error.message, code: error.code }); return res.status(500).json({ error: 'Failed to update variant dimension' }); }
    });

    inventoryOps.register(inventoryWrite({ id: 'materialFamilies.removeDimension', description: 'Remove an unused variant dimension', transports: [{ method: 'DELETE', path: '/api/material-families/:familyId/dimensions/:dimensionId' }],
        input: dimensionTarget, available: familyAdmin, version: '1', effects: ['Delete selected unused dimension; existing variant values cannot be removed'],
        async authorize({ organizationId }, i, tx) { await dimensionState(organizationId, i, tx); const [used] = await (tx ?? db).select({ id: materialVariantValues.id }).from(materialVariantValues).where(and(eq(materialVariantValues.organizationId, organizationId), eq(materialVariantValues.dimensionId, i.dimensionId))).limit(1); if (used) throw new MaterialFamilyLifecycleError('DIMENSION_IN_USE', 'A dimension with persisted variant values cannot be removed', 409); },
        async preview({ organizationId }, i, tx) { const before = await dimensionState(organizationId, i, tx); return { revision: JSON.stringify(before), summary: `Remove ${before.dimension.displayName} from ${before.familyName}`, details: before }; },
        async execute({ organizationId }, i, tx) { await materialFamilyLifecycleService.removeDimension({ organizationId, ...i }, tx); return { dimensionId: i.dimensionId }; } }));
    app.delete('/api/material-families/:familyId/dimensions/:dimensionId', isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req); if (!organizationId) return res.status(500).json({ error: 'Missing organization context' });
            await db.transaction(tx => inventoryOps.execute('materialFamilies.removeDimension', inventoryActor(req), { familyId: req.params.familyId, dimensionId: req.params.dimensionId }, tx));
            return res.json({ success: true });
        } catch (error) { if (error instanceof InventoryOperationError) return res.status(error.status).json({ error: error.message }); if (error instanceof MaterialFamilyLifecycleError) return res.status(error.statusCode).json({ error: error.message, code: error.code }); return res.status(500).json({ error: 'Failed to remove variant dimension' }); }
    });

    inventoryOps.register(inventoryWrite({ id: 'materialFamilies.assign', description: 'Assign or detach a concrete material and replace its dimension values', transports: [{ method: 'PUT', path: '/api/materials/:id/family' }],
        input: z.object({ materialId: z.string().min(1), familyId: z.string().min(1).nullable(), values: z.array(z.object({ dimensionId: z.string().min(1), value: z.string().trim().min(1).max(255) }).strict()).max(8).default([]) }).strict(),
        available: familyAdmin, authorize: () => {}, version: '1', effects: ['Change material family membership', 'Replace material dimension values; stock is unchanged'],
        async preview({ organizationId }, i, tx) { const { material, before, family, dimensions, values } = await materialFamilyAssignmentService.prepare({ organizationId, ...i, executor: tx });
            return { revision: materialRevision([material.id, material.updatedAt, material.materialFamilyId, before, family, dimensions]), summary: family ? `Assign ${material.name} to ${family.name}` : `Detach ${material.name} from its family`,
                details: { materialId: material.id, previousFamilyId: material.materialFamilyId, previousValues: before, family, dimensions, values } }; },
        execute: ({ organizationId }, i, tx) => materialFamilyAssignmentService.assign({ organizationId, ...i, executor: tx }) }));
    app.put('/api/materials/:id/family', isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req); if (!organizationId) return res.status(500).json({ error: 'Missing organization context' });
            const result = await db.transaction(tx => inventoryOps.execute('materialFamilies.assign', inventoryActor(req), { ...req.body, materialId: req.params.id }, tx)) as Awaited<ReturnType<typeof materialFamilyAssignmentService.assign>>;
            return res.json({ success: true, data: { material: toPublicMaterial(result.material), variantValues: result.variantValues } });
        } catch (error) { if (error instanceof InventoryOperationError) return res.status(error.status).json({ error: error.message }); if (error instanceof MaterialFamilyAssignmentError) return res.status(error.statusCode).json({ error: error.message, code: error.code }); return res.status(500).json({ error: 'Failed to update material family assignment' }); }
    });

    const variantValuesInput = z.array(z.object({ dimensionId: z.string().min(1), value: z.string().trim().min(1).max(255) }).strict()).max(8).default([]);
    inventoryOps.register(inventoryWrite({ id: 'materialFamilies.createVariant', description: 'Create a concrete inventory-bearing family variant', transports: [{ method: 'POST', path: '/api/material-families/:id/variants' }],
        input: createMaterialInput.extend({ familyId: z.string().min(1), values: variantValuesInput }), available: familyAdmin, authorize: () => {}, version: '1', effects: ['Create material with reviewed costs and opening stock', 'Assign family, dimension values and eligible product links'],
        async preview({ organizationId }, i, tx) { const creation = await materialCreationPreview(organizationId, { ...i.material, materialFamilyId: null }, tx, true);
            const assignment = await materialFamilyAssignmentService.prepareValues({ organizationId, familyId: i.familyId, values: i.values, executor: tx }); const details = { creation, assignment };
            return { revision: materialRevision(details), summary: `Create ${i.material.name} in ${assignment.family.name}`, details }; },
        execute: ({ organizationId }, i, tx) => materialFamilyCreationService.createVariant({ organizationId, ...i }, tx) }));
    app.post('/api/material-families/:id/variants', isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req); if (!organizationId) return res.status(500).json({ error: 'Missing organization context' });
            const material = insertMaterialSchema.parse({ ...normalizeMaterialPurchaseUnits(req.body?.material), materialFamilyId: null });
            const result = await db.transaction(tx => inventoryOps.execute('materialFamilies.createVariant', inventoryActor(req), { familyId: req.params.id, material: JSON.parse(JSON.stringify(material)), values: req.body?.values }, tx)) as Awaited<ReturnType<typeof materialFamilyCreationService.createVariant>>;
            const warning = buildMaterialLinkWarning(result.ignoredProductIds);
            return res.status(201).json({ success: true, data: { material: { ...toPublicMaterial(result.material), linkedProductIds: result.linkedProductIds }, variantValues: result.variantValues }, warnings: warning ? [warning] : [] });
        } catch (error) {
            if (error instanceof z.ZodError) return res.status(400).json({ error: fromZodError(error).message });
            if (error instanceof InventoryOperationError) return res.status(error.status).json({ error: error.message });
            if (error instanceof MaterialMutationError || error instanceof MaterialFamilyAssignmentError) return res.status(error.statusCode).json({ error: error.message, code: error.code });
            if (error instanceof Error && "code" in error && String(error.code).startsWith("MATERIAL_WEIGHT_")) return res.status(400).json({ error: error.message, code: error.code });
            return res.status(500).json({ error: 'Failed to create material variant' });
        }
    });

    app.delete('/api/orders/:orderId/internal-notes/:noteId', isAuthenticated, tenantContext, orderNoteHandler(orderNotes.internalNoteDelete, 200, 'Order internal note deleted'));

    app.get('/api/orders/:orderId/line-items/:lineItemId/notes', isAuthenticated, tenantContext, orderNoteHandler(orderNotes.lineNotesRead, 200, 'Line item notes loaded'));

    app.post('/api/orders/:orderId/line-items/:lineItemId/notes', isAuthenticated, tenantContext, orderNoteHandler(orderNotes.lineNoteCreate, 201, 'Line item note added'));

    app.post('/api/orders/:id/audit', isAuthenticated, tenantContext, orderNoteHandler(orderNotes.orderAuditAppend));

    const orderFilesView = defineStaffRead({ id: 'documents.orderFilesView', description: 'List order files and linked order assets and their scoped identifiers.',
        input: z.object({ orderId: z.string().uuid() }).strict(),
        transports: [{ method: 'GET', path: '/api/orders/:id/files' }],
        available: actor => actor.permissions.includes('assistant.internal_staff'), authorize: () => {}, pureReadFields: { orderId: 'uuid' },
        projectForDispatch(_actor, result) {
            const data = result as { data: any[]; assets?: any[] };
            const file = (f: any) => ({ id: f.id, fileRecordId: f.fileRecordId, lineItemId: f.orderLineItemId, name: f.displayFilename || f.fileName, role: f.role, side: f.side, status: f.customerUploadReviewStatus, promotion: f.customerUploadPromotionType, source: f.source });
            return { files: data.data.map(file), assets: data.assets?.map(file) ?? [] };
        },
        async read({ organizationId }, { orderId }) {
            if (!await storage.getOrderById(organizationId, orderId)) throw new StaffOperationError(404, 'Order not found');
            const files = await storage.listOrderFiles(orderId);
            const logOnce = createRequestLogOnce();
            const [orderRow] = organizationId
                ? await db
                    .select({ orderNumber: orders.orderNumber })
                    .from(orders)
                    .where(and(eq(orders.id, orderId), eq(orders.organizationId, organizationId)))
                    .limit(1)
                : [];
            const namingPolicy = organizationId ? await getFileUploadNamingPolicy(organizationId) : null;
            const enrichedFiles = await Promise.all(files.map((f) =>
                enrichAttachmentWithUrls(
                    namingPolicy
                        ? withOrderOriginalArtworkDisplayFilename(f, { orderNumber: orderRow?.orderNumber ?? null, namingPolicy })
                        : f,
                    { logOnce }
                )
            ));

            // PHASE 2: Include linked assets for order-level attachments
            let enrichedAssets: any[] = [];
            if (organizationId) {
                try {
                    const { assetRepository } = await import('../services/assets/AssetRepository');
                    const { enrichAssetsWithRoles } = await import('../services/assets/enrichAssetWithUrls');
                    const linkedAssets = await assetRepository.listAssetsForParent(organizationId, 'order', orderId);
                    const assetsWithUrls = await enrichAssetsWithRoles(linkedAssets);
                    enrichedAssets = namingPolicy
                        ? assetsWithUrls.map((asset: any) => withOrderOriginalArtworkDisplayFilename(asset, {
                            orderNumber: orderRow?.orderNumber ?? null,
                            namingPolicy,
                        }))
                        : assetsWithUrls;
                } catch (assetError) {
                    console.error('[OrderFiles:GET] Asset enrichment failed:', assetError);
                }
            }

            return { success: true, data: enrichedFiles, assets: enrichedAssets };
        },
    });
    staffOps.register(orderFilesView);
    app.get('/api/orders/:id/files', isAuthenticated, tenantContext, async (req: any, res) => {
        try { return res.json(await staffOps.read(orderFilesView.id, staffActorFromRequest(req), { orderId: req.params.id })); }
        catch (error) { return res.status(error instanceof StaffOperationError ? error.status : 500).json({ error: 'Failed to fetch order files' }); }
    });

    // Unlink an asset from an order (removes the asset_link row; does NOT delete the asset)
    app.delete('/api/orders/:orderId/assets/:assetId', isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(500).json({ message: 'Missing organization context' });

            const { orderId, assetId } = req.params;
            const actor = staffActorFromRequest(req);
            return res.json(await db.transaction(tx => staffOps.execute(unlinkOrderAsset.id, actor, { orderId, assetId }, tx)));
        } catch (error) {
            if (error instanceof StaffOperationError) return res.status(error.status).json({error:error.message});
            console.error('[OrderAssets:DELETE] Error:', error);
            return res.status(500).json({ error: 'Failed to unlink asset' });
        }
    });

    // Unlink an asset from an order line item (removes the asset_link row; does NOT delete the asset)
    app.delete('/api/orders/:orderId/line-items/:lineItemId/assets/:assetId', isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(500).json({ message: 'Missing organization context' });

            const { orderId, lineItemId, assetId } = req.params;
            const actor = staffActorFromRequest(req);
            return res.json(await db.transaction(tx => staffOps.execute(unlinkOrderLineAsset.id, actor, { orderId, lineItemId, assetId }, tx)));
        } catch (error) {
            if (error instanceof StaffOperationError) return res.status(error.status).json({error:error.message});
            console.error('[OrderLineItemAssets:DELETE] Error:', error);
            return res.status(500).json({ error: 'Failed to unlink asset' });
        }
    });

    app.post('/api/orders/:id/files',isAuthenticated,tenantContext,postOrderDocument(true));

    app.patch('/api/orders/:orderId/files/:fileId', isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const actor = staffActorFromRequest(req);
            const input = { ...req.body, orderId: req.params.orderId, attachmentId: req.params.fileId };
            const updated = await withOperationalEventScope(() => db.transaction(async tx => {
                await staffOps.execute(updateOrderArtifact.id, actor, input, tx);
                const [row] = await tx.select().from(orderAttachments).where(and(eq(orderAttachments.id,input.attachmentId),eq(orderAttachments.orderId,input.orderId))).limit(1);
                return row;
            }), { origin: 'staff' });
            return res.json({ success: true, data: updated });
        } catch (error) {
            return res.status(error instanceof StaffOperationError ? error.status : 500).json({ error: 'Unable to update order attachment' });
        }
    });

    app.delete('/api/orders/:orderId/files/:fileId', isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const actor = staffActorFromRequest(req);
            await withOperationalEventScope(() => db.transaction(tx => staffOps.execute(removeFile.id, actor, { orderId: req.params.orderId, attachmentId: req.params.fileId }, tx)), { origin: 'staff' });
            return res.json({ success: true });
        } catch (error) {
            return res.status(error instanceof StaffOperationError ? error.status : 500).json({ error: 'Failed to remove order file' });
        }
    });

    app.get('/api/orders/:id/artwork-summary', isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const summary = await staffOps.read(artworkSummary.id, staffActorFromRequest(req), { orderId: req.params.id });
            res.json({ success: true, data: summary });
        } catch (error) {
            res.status(error instanceof StaffOperationError ? error.status : 500).json({ error: 'Failed to fetch artwork summary' });
        }
    });

    // Order Line Items routes
    app.patch("/api/orders/:orderId/line-items/reorder", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(500).json({ message: "Missing organization context" });

            const orderId = String(req.params.orderId);
            const payload = z.object({
                items: z.array(z.object({
                    id: z.string().min(1),
                    sortOrder: z.number().int().min(0),
                })).min(1),
            }).parse(req.body ?? {});
            const actor = staffActorFromRequest(req);
            return res.json(await withOperationalEventScope(() => db.transaction(tx => staffOps.execute(reorderOrderLines.id, actor, { orderId, items: payload.items }, tx))));
        } catch (error) {
            if (error instanceof StaffOperationError) return res.status(error.status).json({ message: error.message });
            if (error instanceof z.ZodError) {
                return res.status(400).json({ message: fromZodError(error).message });
            }
            console.error("[ORDER_LINE_ITEM_REORDER] Error:", error);
            return res.status(500).json({ message: "Failed to reorder order line items." });
        }
    });

    async function readStaffOrderLines({organizationId}:StaffOperationActor,{orderId}:{orderId:string}){
            const [order] = await db
                .select({ id: orders.id })
                .from(orders)
                .where(and(eq(orders.id, orderId), eq(orders.organizationId, organizationId)))
                .limit(1);
            if (!order) throw new StaffOperationError(404,'Order not found');
            const lineItems = (await db.select({line:orderLineItems}).from(orderLineItems).innerJoin(orders,eq(orders.id,orderLineItems.orderId)).where(and(eq(orderLineItems.orderId,orderId),eq(orders.organizationId,organizationId))).orderBy(orderLineItems.sortOrder,orderLineItems.createdAt,orderLineItems.id)).map(row=>row.line);

            // Enrich with product PBV2 active tree version id for staleness detection.
            const productIds = Array.from(new Set(lineItems.map((li: any) => String((li as any).productId || '')).filter(Boolean)));
            const productTreeById = new Map<string, string | null>();
            if (productIds.length > 0) {
                const rows = await db
                    .select({ id: products.id, pbv2ActiveTreeVersionId: products.pbv2ActiveTreeVersionId })
                    .from(products)
                    .where(and(eq(products.organizationId, organizationId), inArray(products.id, productIds as any)));
                for (const r of rows) productTreeById.set(String(r.id), (r as any).pbv2ActiveTreeVersionId ? String((r as any).pbv2ActiveTreeVersionId) : null);
            }

            const components = await db
                .select()
                .from(orderLineItemComponents)
                .where(and(
                    eq(orderLineItemComponents.organizationId, organizationId),
                    eq(orderLineItemComponents.orderId, orderId),
                    eq(orderLineItemComponents.status, 'ACCEPTED')
                )).orderBy(orderLineItemComponents.id);

            const byLineItemId = new Map<string, any[]>();
            for (const c of components) {
                const key = String((c as any).orderLineItemId);
                const arr = byLineItemId.get(key);
                if (arr) arr.push(c as any);
                else byLineItemId.set(key, [c as any]);
            }

            return lineItems.map((li: any) => ({
                ...enrichLineItemWithEffectivePricing(li),
                pbv2ActiveTreeVersionId: productTreeById.get(String((li as any).productId || '')) ?? null,
                components: byLineItemId.get(String(li.id)) ?? [],
            }));
    }
    const orderLineList=defineStaffRead({...orderLineReadScope,id:'orders.lineItems',description:'List saved order lines in their displayed order, including identical copies as separate IDs. Continue at nextOffset; inspect a line with orders.lineItem.',input:z.object({orderId:z.string().uuid(),offset:z.number().int().nonnegative().optional(),limit:z.number().int().min(1).max(12).optional()}).strict(),transports:[{method:'GET',path:'/api/orders/:orderId/line-items'}],requiresHistory:true,
        projectForDispatch:(_actor, data, {orderId,offset=0,limit=12})=>projectOrderLinePage(data as (typeof orderLineItems.$inferSelect)[],orderId,offset,limit),
        evidence:scopedReadEvidence(pureReadEvidence({orderId:'uuid'},(a,i)=>readStaffOrderLines(a,{orderId:String(i.orderId)})),
            (result,input)=>[z.object({orderId:z.string().uuid()}).parse(input).orderId,...z.object({items:z.array(z.object({id:z.string().uuid()}))}).parse(result).items.map(row=>row.id)],
            async (a,ids)=>{
                const [orderId,...lineIds]=ids;
                const [parent]=await db.select({id:orders.id}).from(orders).where(and(eq(orders.organizationId,a.organizationId),eq(orders.id,orderId)));
                if(!parent)return [];
                const lines=lineIds.length ? await db.select({id:orderLineItems.id}).from(orderLineItems).where(and(eq(orderLineItems.orderId,orderId),inArray(orderLineItems.id,lineIds))) : [];
                return [parent.id,...lines.map(row=>row.id)];
            }),
        sourceLinks: (_data,{orderId})=>[{entityType:'order',entityId:orderId,label:'Order line items',href:`/orders/${encodeURIComponent(orderId)}`}],read:readStaffOrderLines});
    staffOps.register(orderLineList);
    app.get("/api/orders/:orderId/line-items", isAuthenticated, tenantContext, async(req:any,res)=>{
        try {res.json(await staffOps.read(orderLineList.id,staffActorFromRequest(req),{orderId:req.params.orderId}));
        } catch (error) {
            if(error instanceof StaffOperationError)return res.status(error.status).json({message:error.message});
            res.status(500).json({ message: "Failed to fetch order line items" });
        }
    });

    const orderLineDetail=defineStaffRead({...orderLineReadScope,id:'orders.lineItem',description:'Inspect a saved order line: dimensions, quantity, saved option values and price override. Continue at nextOptionOffset. To copy this configuration, call orders.createLine with copy.sourceLineItemId.',input:z.object({lineItemId:z.string().min(1),optionOffset:z.number().int().nonnegative().optional()}).strict(),transports:[{method:'GET',path:'/api/order-line-items/:id'}],
        projectForDispatch:(_actor,data,{optionOffset=0})=>projectOrderLineConfiguration(data as typeof orderLineItems.$inferSelect,optionOffset),
        sourceLinks:(data)=>{const {orderId}=data as {orderId:string};return [{entityId:orderId,label:'Order line configuration',href:'/orders/'+encodeURIComponent(orderId)}];},
        async read({organizationId},{lineItemId}){
            const [li] = await db
                .select({ line:orderLineItems })
                .from(orderLineItems)
                .innerJoin(orders, eq(orders.id, orderLineItems.orderId))
                .where(and(eq(orderLineItems.id, lineItemId), eq(orders.organizationId, organizationId)))
                .limit(1);

            if(!li)throw new StaffOperationError(404,'Order line item not found');
            const lineItem=li.line;

            const [productRow] = await db
                .select({ pbv2ActiveTreeVersionId: products.pbv2ActiveTreeVersionId })
                .from(products)
                .where(and(eq(products.organizationId, organizationId), eq(products.id, String((lineItem as any).productId))))
                .limit(1);

            const components = await db
                .select()
                .from(orderLineItemComponents)
                .where(and(
                    eq(orderLineItemComponents.organizationId, organizationId),
                    eq(orderLineItemComponents.orderLineItemId, lineItemId),
                    eq(orderLineItemComponents.orderId,lineItem.orderId),
                    eq(orderLineItemComponents.status, 'ACCEPTED')
                ));

            return { ...enrichLineItemWithEffectivePricing(lineItem as any), pbv2ActiveTreeVersionId: productRow?.pbv2ActiveTreeVersionId ? String(productRow.pbv2ActiveTreeVersionId) : null, components };
    }});
    staffOps.register(orderLineDetail);
    app.get("/api/order-line-items/:id",isAuthenticated,tenantContext,async(req:any,res)=>{
        try{res.json(await staffOps.read(orderLineDetail.id,staffActorFromRequest(req),{lineItemId:req.params.id}));
        } catch (error) {
            if(error instanceof StaffOperationError)return res.status(error.status).json({message:error.message});
            res.status(500).json({ message: "Failed to fetch order line item" });
        }
    });

    app.get('/api/orders/:orderId/line-items/:lineItemId/design-brief', isAuthenticated, tenantContext, orderNoteHandler(orderNotes.designBriefRead));

    app.put('/api/orders/:orderId/line-items/:lineItemId/design-brief', isAuthenticated, tenantContext, orderNoteHandler(orderNotes.designBriefReplace, 200, 'Design brief saved'));

    const createLineInput=z.object({
        line:boundedStaffDocument(z.record(z.unknown())).optional(),
        copy:z.object({orderId:z.string().uuid(),sourceLineItemId:z.string().uuid(),
            description:z.string().trim().min(1).max(500).optional(),quantity:z.number().int().positive().optional(),
            width:z.number().positive().optional(),height:z.number().positive().optional(),
        }).strict().optional(),
    }).strict().superRefine((input,ctx)=>{
        if (Boolean(input.line) === Boolean(input.copy)) ctx.addIssue({code:'custom',message:'Supply one line or copy.',
            params:{staffInputGuidance:'Use line for a new configuration or copy to reuse a saved line on this order.'}});
    });
    type CreateLineInput=z.infer<typeof createLineInput>;
    const createLinePayloadSchema=insertOrderLineItemSchema.extend({unitPrice:z.unknown().optional(),totalPrice:z.unknown().optional()});

    async function prepareReviewedCreateLine(actor:StaffOperationActor,input:CreateLineInput,tx?:StaffOperationTransaction){
        try { return await prepareCreateLine(actor,input,tx); }
        catch(error){
            const code=typeof error==='object' && error && 'code' in error ? error.code : null;
            if (code==='PBV2_OPTION_RULE_VALIDATION_FAILED' || code==='PBV2_PRICING_MATRIX_ERROR') {
                throw new StaffOperationError(422,'Pricing could not use this combination of options. Inspect orders.entryChoices for the current required selections and valid values.');
            }
            if (code==='PRODUCT_PRICE_NOT_CONFIGURED' || code==='PBV2_DEFINITION_VALIDATION_FAILED' || code==='PBV2_E_SCHEMA_VERSION_MISMATCH') {
                throw new StaffOperationError(422,'This product needs an active, valid pricing configuration before a line can be prepared.');
            }
            throw error;
        }
    }

    async function prepareCreateLine(actor:StaffOperationActor,input:CreateLineInput,tx?:StaffOperationTransaction){
        if (!input.copy) return prepareOrderLine(actor,input.line!,tx);
        const {orderId,sourceLineItemId,...overrides}=input.copy;
        const sourceQuery=(tx??db).select({line:orderLineItems}).from(orderLineItems)
            .innerJoin(orders,eq(orders.id,orderLineItems.orderId))
            .where(and(eq(orders.organizationId,actor.organizationId),eq(orders.id,orderId),eq(orderLineItems.id,sourceLineItemId)))
            .limit(1);
        const [row]=await (tx ? sourceQuery.for('update',{of:orderLineItems}) : sourceQuery);
        if (!row) throw new StaffOperationError(404,'The source line could not be found on this order.');
        if (isCommerciallyRemovedLine(row.line) || row.line.lineItemRole === 'parent') {
            throw new StaffOperationError(422,'Choose an active configured line. A cancelled line or bundle wrapper cannot be copied as a single line.');
        }
        const body={...buildOrderLineItemDuplicatePayload(enrichLineItemWithEffectivePricing(row.line)),...overrides};
        return prepareOrderLine(actor,body,tx,{line:row.line,input:input.copy});
    }
    // jsonb may reorder keys between proposal and GO. Bind business values, not insertion order.
    const linePlanRevision=(value:unknown)=>createHash('sha256').update(JSON.stringify(value,(_key,v)=>v && typeof v==='object' && !Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v)).digest('hex');
    async function prepareOrderLine(actor:StaffOperationActor,body:Record<string,unknown>,transaction?:StaffOperationTransaction,
        copy?:{line:typeof orderLineItems.$inferSelect;input:NonNullable<CreateLineInput['copy']>}){
            const {organizationId,userId}=actor,runner=transaction??db;
            const validation=createLinePayloadSchema.safeParse(body);
            if (!validation.success) throw new StaffInputValidationError(new z.ZodError(validation.error.issues.map(issue=>({
                ...issue,path:['line',...issue.path],
            }))));
            const parsed=validation.data;
            
            // Server-authoritative: ignore any client-supplied pbv2 or price fields
            const {
                pbv2ExplicitSelections,
                pbv2Env,
                duplicateSourceLineItemId,
                pbv2TreeVersionId: _ignoredTreeVersionId,
                pbv2SnapshotJson: _ignoredSnapshot,
                pricedAt: _ignoredPricedAt,
                unitPrice: _ignoredUnitPrice,
                totalPrice: _ignoredTotalPrice,
                workflowState: _ignoredWorkflowState,
                status: _ignoredStatus,
                ...lineItemData
            } = parsed as any;

            // Log warning if client tried to send forbidden fields
            if (_ignoredTreeVersionId || _ignoredSnapshot || _ignoredPricedAt || _ignoredUnitPrice || _ignoredTotalPrice) {
                console.warn('[ORDER_LINE_ITEM_CREATE] Client attempted to send forbidden pricing fields (ignored):', {
                    hadTreeVersionId: !!_ignoredTreeVersionId,
                    hadSnapshot: !!_ignoredSnapshot,
                    hadPricedAt: !!_ignoredPricedAt,
                    hadUnitPrice: !!_ignoredUnitPrice,
                    hadTotalPrice: !!_ignoredTotalPrice,
                });
            }

            const orderQuery = runner
                .select({
                    id: orders.id,
                    customerId: orders.customerId,
                    state: orders.state,
                    status: orders.status,
                    canceledAt: orders.canceledAt,
                })
                .from(orders)
                .where(and(eq(orders.id, String(lineItemData.orderId)), eq(orders.organizationId, organizationId)))
                .limit(1);
            const [order]=await(transaction?orderQuery.for('update'):orderQuery);
            if (!order) throw new StaffOperationError(404,'Order not found');
            if (isCanceledOrder(order)) {
                throw Object.assign(new StaffOperationError(409,'Cannot add line items to a cancelled order.'),{code:'ORDER_CANCELLED'});
            }
            if (lineItemData.parentLineItemId) {
                const [parent] = await runner.select({ id: orderLineItems.id, lineItemRole: orderLineItems.lineItemRole })
                    .from(orderLineItems)
                    .where(and(eq(orderLineItems.id, String(lineItemData.parentLineItemId)), eq(orderLineItems.orderId, String(order.id))))
                    .limit(1);
                if (!parent || parent.lineItemRole === "child") {
                    throw new StaffOperationError(400,'Child items must belong to a parent line item on this order.');
                }
                lineItemData.lineItemRole = "child";
            }

            if (duplicateSourceLineItemId) {
                const [sourceLineItem] = await runner
                    .select({ id: orderLineItems.id })
                    .from(orderLineItems)
                    .where(and(
                        eq(orderLineItems.id, String(duplicateSourceLineItemId)),
                        eq(orderLineItems.orderId, String(lineItemData.orderId)),
                    ))
                    .limit(1);
                if (!sourceLineItem) {
                    throw Object.assign(new StaffOperationError(404,'The source line item could not be found on this order.'),{code:'DUPLICATE_SOURCE_NOT_FOUND'});
                }
            }

            // Server-authoritative pricing using PricingService
            const { priceLineItem, loadPricingTreeForProduct } = await import("../services/pricing/PricingService");
            const productForMeasurement = await storage.getProductById(organizationId, String(lineItemData.productId));
            if (!productForMeasurement) throw new StaffOperationError(404,'Product not found');
            if (copy && !productForMeasurement.pbv2ActiveTreeVersionId && !productForMeasurement.pricingProfileConfig) {
                throw new StaffOperationError(422,'The source product has no active pricing configuration. Choose a product with active PBV2 pricing.');
            }
            const productTree = await loadPricingTreeForProduct(organizationId, productForMeasurement);
            const savedSelections=copy && resolveSavedLineItemOptionSelections(copy.line,productTree.treeJson,{includeDefaults:false}).selected;
            if (savedSelections && Object.keys(savedSelections).length < Object.keys(pbv2ExplicitSelections ?? {}).length) {
                throw new StaffOperationError(422,'The source line has saved options that are unavailable in the current product configuration. Inspect the line and current product choices before adding it.');
            }
            const { pricingDimensions, physicalDimensions } = resolveProductMeasurement(
                productForMeasurement, productTree.treeJson, lineItemData.width, lineItemData.height,
            );
            if (!Number.isFinite(pricingDimensions.widthIn) || pricingDimensions.widthIn <= 0 || !Number.isFinite(pricingDimensions.heightIn) || pricingDimensions.heightIn <= 0) {
                throw new StaffOperationError(400,'width and height must be positive for this product');
            }

            lineItemData.width = physicalDimensions.widthIn;
            lineItemData.height = physicalDimensions.heightIn;
            
            const pricingResult = await priceLineItem({
                organizationId,
                productId: lineItemData.productId,
                quantity: Number(lineItemData.quantity),
                widthIn: pricingDimensions.widthIn,
                heightIn: pricingDimensions.heightIn,
                pbv2ExplicitSelections: savedSelections || pbv2ExplicitSelections || lineItemData.optionSelectionsJson?.selected || {},
                pbv2TreeVersionIdOverride: productTree.id,
            });
            if (savedSelections) {
                const applied=pricingResult.pbv2SnapshotJson.selections ?? {};
                const changed=Object.entries(savedSelections).filter(([key,entry])=>
                    linePlanRevision(entry.value ?? null)!==linePlanRevision(applied[key]?.value ?? null));
                if (changed.length) throw new StaffOperationError(422,'Current pricing could not apply these saved options: '+changed.map(([key])=>key.slice(0,80)).slice(0,5).join(', ')+'. Inspect the current product choices before adding the line.');
            }

            // Structured logging for PBV2 pricing persistence
            console.log(`[PBV2_PRICE_PERSIST] orderId=${lineItemData.orderId} treeVersionId=${pricingResult.pbv2TreeVersionId} totalCents=${pricingResult.lineTotalCents} pricedAt=${new Date().toISOString()}`);

            const effectivePricing = resolvePersistedLineItemPricing({
                baseCalculatedTotalCents: pricingResult.lineTotalCents,
                quantity: Number(lineItemData.quantity),
                body,
                specsJson: lineItemData.specsJson,
                legacyOverridePriceCents: body.overridePriceCents,
            });
            const specsJsonWithPricing = mergePricingIntoSpecsJson({
                specsJson: lineItemData.specsJson,
                pricing: effectivePricing,
            });

            // If the client didn't explicitly send requiresDesign, pass null so
            // materializeLineItemDesignSnapshot falls back to the product's design config
            // rather than treating Zod's default(false) as an intentional override.
            const requestedRequiresDesignOverride = getClientBooleanOverride(body, "requiresDesign");
            const requestedRequiresPrepressOverride = getClientBooleanOverride(body, "requiresPrepress");
            const requestedRequiresProofApprovalOverride = getClientBooleanOverride(body, "requiresProofApproval");

            const designSnapshot = materializeLineItemDesignSnapshot({
                config: await productDesignConfigRepository.getByProductId(organizationId, String(lineItemData.productId)),
                requestedNeedsDesignOverride: Object.prototype.hasOwnProperty.call(lineItemData, 'needsDesignOverride')
                    ? ((lineItemData as any).needsDesignOverride ?? null)
                    : undefined,
                requestedEffectiveRequiresDesign: requestedRequiresDesignOverride,
            });

            const routing = await resolveEffectiveLineItemRouting({
                organizationId,
                productId: String(lineItemData.productId),
                requestedRequiresDesign: requestedRequiresDesignOverride,
                designDefaultRequiresDesign: designSnapshot.effectiveRequiresDesign,
                requestedRequiresPrepress: requestedRequiresPrepressOverride,
                requestedRequiresProofApproval: requestedRequiresProofApprovalOverride,
            });
            // A service fee is not design work by default. Preserve an explicit
            // line-level design override, but do not carry a product's unrelated
            // design configuration into a normal billing-only line snapshot.
            const persistedDesignSnapshot = routing.isServiceFee && !routing.requiresDesign
                ? {
                    ...designSnapshot,
                    requiresDesignSnapshot: false,
                    designBriefRequiredSnapshot: false,
                    designPricingModeSnapshot: "none" as const,
                    flatFeeAmountSnapshot: null,
                    hourlyRateSnapshot: null,
                    overageRateSnapshot: null,
                    internalLaborRateSnapshot: null,
                    needsDesignOverride: null,
                    effectiveRequiresDesign: false,
                }
                : designSnapshot;

            // Persist the line item, its financial rollup, invoice snapshot, and
            // billing state as one unit. A failed response must never leave a
            // successful add/delete visible only after reopening the Order.
            const [ptRow]=await runner.select({sendToProductionDefault:productTypes.sendToProductionDefault}).from(products).innerJoin(productTypes,eq(products.productTypeId,productTypes.id)).where(and(eq(products.organizationId,organizationId),eq(products.id,lineItemData.productId))).limit(1);
            const schedule=shouldAutoScheduleCreatedOrderLineItem({duplicateSourceLineItemId,isServiceFee:routing.isServiceFee,sendToProductionDefault:ptRow?.sendToProductionDefault===true,workflowState:routing.workflowState});
            const details={orderId:order.id,productId:productForMeasurement.id,productName:productForMeasurement.name,description:lineItemData.description,quantity:lineItemData.quantity,physicalDimensions,treeVersion:productTree.id,price:effectivePricing,routing,design:persistedDesignSnapshot,autoSchedule:schedule,request:copy?.input ?? body,...(copy && {sourceLineItemId:copy.line.id,
                sourceRevision:linePlanRevision([copy.line.updatedAt,body,savedSelections]), selectedOptions:savedSelections})};
            return {details,async apply(tx:StaffOperationTransaction){
              if (duplicateSourceLineItemId) {
                const siblings = await tx.select({ id: orderLineItems.id, sortOrder: orderLineItems.sortOrder })
                  .from(orderLineItems).where(eq(orderLineItems.orderId, String(lineItemData.orderId)))
                  .orderBy(asc(orderLineItems.sortOrder), asc(orderLineItems.createdAt), asc(orderLineItems.id)).for("update");
                const sourceIndex = siblings.findIndex(line => line.id === duplicateSourceLineItemId);
                if (sourceIndex < 0) throw new Error("Duplicate source is no longer available.");
                lineItemData.sortOrder = sourceIndex + 1;
                for (let index = 0; index < siblings.length; index++) {
                  const line = siblings[index];
                  const sortOrder = index <= sourceIndex ? index : index + 1;
                  if (line.sortOrder !== sortOrder) await tx.update(orderLineItems).set({ sortOrder }).where(eq(orderLineItems.id, line.id));
                }
              }
              const createdLineItem = await new OrdersRepository(tx).createOrderLineItem({
                ...lineItemData,
                ...(pricingResult.pbv2TreeVersionId
                    ? {
                        optionSelectionsJson: {
                            schemaVersion: 2,
                            selected: pricingResult.pbv2SnapshotJson.selections || {},
                            resolved: {
                                visibleNodeIds: pricingResult.pbv2SnapshotJson.visibleNodeIds || [],
                            },
                        },
                    }
                    : {}),
                selectedOptions: pricingResult.pbv2SnapshotJson.selectedOptions || [],
                status: "new",
                workflowState: routing.workflowState,
                requiresDesignSnapshot: persistedDesignSnapshot.requiresDesignSnapshot,
                designBriefRequiredSnapshot: persistedDesignSnapshot.designBriefRequiredSnapshot,
                estimatedDesignMinutesSnapshot: persistedDesignSnapshot.estimatedDesignMinutesSnapshot,
                includedDesignMinutesSnapshot: persistedDesignSnapshot.includedDesignMinutesSnapshot,
                designPricingModeSnapshot: persistedDesignSnapshot.designPricingModeSnapshot,
                flatFeeAmountSnapshot: persistedDesignSnapshot.flatFeeAmountSnapshot,
                hourlyRateSnapshot: persistedDesignSnapshot.hourlyRateSnapshot,
                overageRateSnapshot: persistedDesignSnapshot.overageRateSnapshot,
                internalLaborRateSnapshot: persistedDesignSnapshot.internalLaborRateSnapshot,
                needsDesignOverride: persistedDesignSnapshot.needsDesignOverride,
                requiresDesign: routing.requiresDesign,
                requiresProofApproval: routing.requiresProofApproval,
                requiresPrepress: routing.requiresPrepress,
                pbv2TreeVersionId: pricingResult.pbv2TreeVersionId,
                pbv2SnapshotJson: pricingResult.pbv2SnapshotJson as any,
                pricedAt: new Date(),
                specsJson: specsJsonWithPricing,
                overridePriceCents: effectivePricing.hasPriceOverride ? effectivePricing.effectiveTotalCents : null,
                overrideAt: effectivePricing.hasPriceOverride ? new Date() : null,
                overrideByUserId: effectivePricing.hasPriceOverride ? (userId ?? null) : null,
                unitPrice: effectivePricing.effectiveUnitPriceCents / 100,
                totalPrice: effectivePricing.effectiveTotalCents / 100,
              });

              if (lineItemData.parentLineItemId) {
                const [parent] = await tx.select().from(orderLineItems).where(eq(orderLineItems.id, String(lineItemData.parentLineItemId))).limit(1);
                if (parent?.lineItemRole === "parent") {
                    await recalculateOrderBundleParent(parent.id, tx);
                }
              }
              await recalculateEditableOrderFinancialsInTransaction(tx, {
                organizationId,
                orderId: String(createdLineItem.orderId),
                actorUserId: userId ?? null,
              });
              await recomputeOrderBillingStatus({ organizationId, orderId: String(createdLineItem.orderId), executor: tx });
              if (routing.proofApprovalManualOverride) {
                await createProofApprovalManualOverrideAuditLog({
                  organizationId,
                  userId,
                  userName: actor.email??undefined,
                  entityType: "order_line_item",
                  entityId: String(createdLineItem.id),
                  entityName: (createdLineItem as any).description ?? null,
                  executor: tx,
                });
              }
            const created = createdLineItem;
            afterOperationalCommit(async()=>{

            // Auto-schedule production job if the product type has sendToProductionDefault=true.
            // Fail-soft: scheduling failure does not block the line item create response.
            try {
                if (schedule) {
                    const { scheduleOrderLineItemsForProduction } = await import('../services/productionScheduling');
                    const { loadProductionLineItemStatusRulesForOrganization, appendEvent } = await import('../productionHelpers');
                    const scheduleResult = await scheduleOrderLineItemsForProduction({
                        organizationId,
                        orderId: String(created.orderId),
                        lineItemIds: [created.id],
                        loadRoutingRules: loadProductionLineItemStatusRulesForOrganization,
                        appendEvent,
                    });
                    if (process.env.NODE_ENV === 'development') {
                        console.log(`[AutoProductionSchedule:CREATE] lineItemId=${created.id} productId=${created.productId} sendToProductionDefault=true → auto-scheduled:`, scheduleResult.data);
                    }
                }
            } catch (autoScheduleErr: any) {
                console.error('[AutoProductionSchedule:CREATE] Failed (non-fatal):', autoScheduleErr?.message ?? autoScheduleErr);
            }

            if (userId) {
                try {
                    await withOperationalEventScope(() => db.transaction((tx) => autoSyncCanonicalProofForLineItem(tx, {
                        organizationId,
                        lineItemId: String(created.id),
                        actorUserId: userId,
                        reason: 'line_item_saved',
                    })));
                } catch (proofSyncError) {
                    console.error('[AutoProofSync:LINE_ITEM_CREATE] Failed (non-fatal):', proofSyncError);
                }
            }

            });
            return created;
        }};
    }
    const preparedLines=new WeakMap<StaffOperationTransaction,{key:string;plan:Awaited<ReturnType<typeof prepareOrderLine>>}>();
    const createLine=defineStaffProtected({id:'orders.createLine',version:'1',description:'Prepare one additional configured line for GO. Use copy with a saved source line ID to reuse its options and override; PH prices the new line.',input:createLineInput,available:workflowAdmin,
        inputGuidance:{line:'For a new configuration, provide orderId, productId, description, quantity, dimensions for measured products, and pbv2ExplicitSelections as returned by product configuration. PH calculates unitPrice and totalPrice.',copy:'Supply orderId and sourceLineItemId from orders.lineItems. Omit other fields to make another copy. Optional quantity, width, height or description change only that field.'},
        authorize:async(a,i,tx)=>{
            const target=z.object({orderId:z.string().min(1)}).safeParse(i.copy ?? i.line);
            if(!target.success) throw new StaffInputValidationError(new z.ZodError(target.error.issues.map(issue=>({...issue,path:['line',...issue.path]}))));
            await scopedOrder(a.organizationId,target.data.orderId,tx);
        },transports:[{method:'POST',path:'/api/order-line-items'}],effects:['Add the reviewed line with its pricing and design snapshots, update its parent bundle, recompute order and editable invoice totals and billing readiness, and audit a proof override. After commit, schedule eligible production and synchronize proof.'],
        async preview(a,i,tx){const p=await prepareReviewedCreateLine(a,i,tx);if(tx)preparedLines.set(tx,{key:workflowRevision([a.organizationId,a.userId,i]),plan:p});const existing=await financialChangeFacts(a.organizationId,p.details.orderId,tx,lines=>lines);const details={...p.details,currentFinancials:existing};return {summary:`Add ${p.details.quantity} x ${p.details.productName}`,details,revision:linePlanRevision(details)};},
        async execute(a,i,tx){const cache=preparedLines.get(tx);preparedLines.delete(tx);const plan=cache?.key===workflowRevision([a.organizationId,a.userId,i])?cache.plan:await prepareCreateLine(a,i,tx);return enrichLineItemWithEffectivePricing(await plan.apply(tx));},
    });
    staffOps.register(createLine);
    app.post("/api/order-line-items", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {const a=staffActorFromRequest(req);if(!workflowAdmin(a))throw new StaffOperationError(403,'Administrator or owner required');await scopedOrder(a.organizationId,String(req.body?.orderId));const scope=prepareLineCreateRequest({organizationId:a.organizationId,actorUserId:a.userId,documentType:'order',documentId:req.body.orderId},req.header('Idempotency-Key'),req.body);
            const result=await withOperationalEventScope(()=>runLineCreateRequest(scope,async tx=>await staffOps.execute(createLine.id,a,{line:req.body},tx) as {id:string}));res.json(enrichLineItemWithEffectivePricing(result.line as any));
        } catch (error) {
            if(error instanceof StaffInputValidationError) return res.status(400).json({message:error.issues.map(issue=>
                issue.path.replace(/^line\./,'')+': '+(issue.reason ?? 'Enter a valid value.')).join(' '),issues:error.issues});
            if(error instanceof StaffOperationError)return res.status(error.status).json({message:error.message,code:'code' in error?error.code:undefined});
            if (error instanceof z.ZodError) return res.status(400).json({ message: fromZodError(error).message });
            if ((error as any)?.code === 'PBV2_FORMULA_ERROR') {
                return res.status(422).json({
                    message: (error as any).message,
                    code: 'PBV2_FORMULA_ERROR',
                    details: (error as any).details ?? [],
                    debug: (error as any).debug,
                });
            }
            if ((error as any)?.code === 'PRODUCT_PRICE_NOT_CONFIGURED') {
                return res.status(422).json({ message: (error as any).message, code: 'PRODUCT_PRICE_NOT_CONFIGURED' });
            }
            if ((error as any)?.statusCode) return res.status((error as any).statusCode).json({ message: (error as any).message, code: (error as any).code });
            console.error('[ORDER_LINE_ITEM_CREATE] Error:', error);
            res.status(500).json({
                message: (req.body as any)?.duplicateSourceLineItemId
                    ? "Unable to duplicate this line item. Its saved product or option configuration could not be recreated."
                    : "Failed to create order line item",
            });
        }
    });

    const lineReasonInput=z.object({lineItemId:z.string().min(1),reason:z.string().trim().min(3).max(2000)}).strict();
    type LineReason=z.infer<typeof lineReasonInput>;
    async function bypassFacts(organizationId:string,{lineItemId,reason}:LineReason,tx:StaffOperationTransaction){
            const [lineItem] = await tx.select({
                id: orderLineItems.id,
                orderId: orderLineItems.orderId,
                productName: orderLineItems.description,
                productionBypassed: orderLineItems.productionBypassed,
                lineItemRole: orderLineItems.lineItemRole,
            }).from(orderLineItems)
                .innerJoin(orders, eq(orders.id, orderLineItems.orderId))
                .where(and(eq(orderLineItems.id, lineItemId), eq(orders.organizationId, organizationId)))
                .limit(1).for('update');
            if (!lineItem) throw new StaffOperationError(404,'Order line item not found');
                const groupCondition = lineItem.lineItemRole === "parent"
                    ? or(eq(orderLineItems.id, lineItem.id), eq(orderLineItems.parentLineItemId, lineItem.id))
                    : eq(orderLineItems.id, lineItem.id);
                // Serialize with job start and conflict reconciliation on the same line.
                const affected = await tx.select({ id: orderLineItems.id, workflowState: orderLineItems.workflowState,
                    status: orderLineItems.status, requiresProofApproval: orderLineItems.requiresProofApproval,
                    requiresPrepress: orderLineItems.requiresPrepress, productionBypassed: orderLineItems.productionBypassed })
                    .from(orderLineItems)
                    .where(and(eq(orderLineItems.orderId, lineItem.orderId), groupCondition)).orderBy(orderLineItems.id).for("update");
                const conflicts = await listProductionExecutionConflicts(tx, organizationId, lineItem.orderId, affected.map((row) => row.id));
                if (conflicts.length) {
                    const conflict = conflicts[0];
                    throw Object.assign(new Error(`Production cannot be bypassed while ${conflict.stationKey} production is active. Complete or cancel the active work first.`), {
                        statusCode: 409, code: "ACTIVE_PRODUCTION_BYPASS_CONFLICT", conflicts,
                    });
                }
            return {lineItem,affected,reason};
    }
    const lineReceipt=async(a:StaffOperationActor,{lineItemId}:{lineItemId:string},tx?:StaffOperationTransaction)=>{await savedLineRevision(a.organizationId,lineItemId,tx);};
    const productionBypass=defineStaffProtected({id:'orders.bypassLineProduction',version:'1',description:'Bypass production on a saved line or parent group after checking for conflicting active work.',input:lineReasonInput,available:workflowAdmin,authorize:lineReceipt,transports:[{method:'POST',path:'/api/order-line-items/:id/production-bypass'}],effects:['Bypass the listed lines, clear design, proof and prepress requirements, mark production not required, audit the reason and recompute billing readiness.'],
        async preview(a,i,tx){const facts=tx?await bypassFacts(a.organizationId,i,tx):await db.transaction(t=>bypassFacts(a.organizationId,i,t));return {summary:`Bypass production on ${facts.lineItem.productName}`,details:facts,revision:workflowRevision(facts)};},
        async execute({organizationId,userId},input,tx){const {lineItem,affected,reason}=await bypassFacts(organizationId,input,tx);const now=new Date();
                const updated = await tx.update(orderLineItems).set({
                    productionBypassed: true,
                    productionBypassReason: reason,
                    productionBypassedByUserId: userId,
                    productionBypassedAt: now,
                    requiresDesign: false,
                    requiresPrepress: false,
                    requiresProofApproval: false,
                    workflowState: "no_production_required" as any,
                    updatedAt: now,
                }).where(and(eq(orderLineItems.orderId, lineItem.orderId), inArray(orderLineItems.id,affected.map(l=>l.id)))).returning();
                for (const next of updated) {
                    const previous = affected.find((row) => row.id === next.id);
                    if (!previous) continue;
                    recordOperationalDependency({ organizationId, entityId: next.id, origin: 'staff',
                        dependencies: lineWorkflowOperationalDependencies({ ...previous, lifecycleStatus: previous.status },
                            { ...next, lifecycleStatus: next.status }) });
                }
            await tx.insert(auditLogs).values({
                organizationId,
                userId,
                actionType: "ORDER_LINE_ITEM_PRODUCTION_BYPASSED",
                entityType: "order_line_item",
                entityId: lineItem.id,
                entityName: lineItem.productName ?? null,
                description: `Production bypassed for ${lineItem.lineItemRole === "parent" ? "order line item group" : "order line item"}: ${reason}`,
                newValues: {
                    reason,
                    previousBypassed: lineItem.productionBypassed === true,
                    groupedChildCount: Math.max(0, updated.length - 1),
                },
            } as any);
            await recomputeOrderBillingStatus({ organizationId, orderId: lineItem.orderId, executor:tx });
            const updatedParent = updated.find((item) => item.id === lineItem.id) ?? updated[0];
            return { success:true,data:enrichLineItemWithEffectivePricing(updatedParent),groupedChildCount:Math.max(0,updated.length-1) };
        }});
    staffOps.register(productionBypass);
    app.post("/api/order-line-items/:id/production-bypass", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {const actor=staffActorFromRequest(req);return res.json(await withOperationalEventScope(()=>db.transaction(tx=>staffOps.execute(productionBypass.id,actor,{...req.body,lineItemId:req.params.id},tx))));
        } catch (error: any) {
            if(error instanceof StaffOperationError)return res.status(error.status).json({success:false,message:error.message});
            return res.status(error?.statusCode ?? 500).json({ success: false, code: error?.code, message: error?.message ?? "Failed to bypass production" });
        }
    });

    async function restoreFacts(organizationId:string,lineItemId:string,tx:StaffOperationTransaction){
                await lockWorkflowLines(tx, organizationId, [lineItemId]);
                const [row] = await tx.select({ line: orderLineItems, product: products })
                    .from(orderLineItems)
                    .innerJoin(orders, and(eq(orders.id, orderLineItems.orderId), eq(orders.organizationId, organizationId)))
                    .innerJoin(products, and(eq(products.id, orderLineItems.productId), eq(products.organizationId, organizationId)))
                    .where(eq(orderLineItems.id, lineItemId)).limit(1);
                if (!row) throw Object.assign(new Error("Order line item not found"), { statusCode: 404 });
                const { line, product } = row;
                if (!line.productionBypassed) throw Object.assign(new Error("Production is already required for this line. Refresh the Order."), { statusCode: 409, code: "PRODUCTION_ALREADY_REQUIRED" });
                if (line.lineItemRole === "parent" || product.workflowIntent !== "standard_production" || !product.requiresProductionJob) {
                    throw Object.assign(new Error("This line's Product does not have a physical production obligation. Adjust the Product workflow before restoring production."), { statusCode: 409, code: "NO_PRODUCTION_OBLIGATION" });
                }
                const existingOwner = await findActiveJobForLineItem(tx, { organizationId, lineItemId });
                const priorJob = await tx.select({ id: productionJobs.id }).from(productionJobs)
                    .where(and(eq(productionJobs.organizationId, organizationId), eq(productionJobs.lineItemId, lineItemId))).limit(1);
                if (existingOwner || priorJob.length) {
                    throw Object.assign(new Error("This bypassed line has production history. Use the production conflict/rework workflow before creating another obligation."), { statusCode: 409, code: "PRODUCTION_RESTORE_HISTORY" });
                }
                const executor = tx as unknown as typeof db;
                const [eligibility] = await new FulfillmentDashboardRepo(executor).listLineEligibility(organizationId, { lineItemIds: [lineItemId] }, executor);
                if (!eligibility || eligibility.projection.fulfilledQuantity > 0 || eligibility.projection.administrativelyReconciledQuantity > 0) {
                    throw Object.assign(new Error("This line has fulfilled quantities. Use the authorized reversal or replacement workflow first."), { statusCode: 409, code: "PRODUCTION_RESTORE_FULFILLED" });
                }
                const routing = await resolveEffectiveLineItemRouting({
                    organizationId, productId: product.id,
                    designDefaultRequiresDesign: line.requiresDesignSnapshot,
                });
                return {line,routing,eligibility:eligibility.projection};
    }
    const restoreProduction=defineStaffProtected({id:'orders.restoreLineProduction',description:'Restore a bypassed physical line to the routing determined by its product.',version:'1',input:lineReasonInput,available:workflowAdmin,authorize:lineReceipt,transports:[{method:'POST',path:'/api/order-line-items/:id/restore-production'}],effects:['Restore line workflow requirements, transition to the selected production owner or queue, and audit the reason. Fulfilled lines and lines with prior production history are blocked.'],
        async preview(a,i,tx){const f=tx?await restoreFacts(a.organizationId,i.lineItemId,tx):await db.transaction(t=>restoreFacts(a.organizationId,i.lineItemId,t));const details={orderId:f.line.orderId,lineItemId:f.line.id,description:f.line.description,previousBypass:f.line.productionBypassReason,routing:f.routing,eligibility:f.eligibility,reason:i.reason};return {summary:`Restore production for ${f.line.description}`,details,revision:workflowRevision([details,f.line.updatedAt])};},
        async execute({organizationId,userId:actorUserId},{lineItemId,reason},tx){const {line,routing}=await restoreFacts(organizationId,lineItemId,tx);
                await tx.update(orderLineItems).set({
                    productionBypassed: false,
                    productionBypassReason: null,
                    productionBypassedByUserId: null,
                    productionBypassedAt: null,
                    requiresDesign: routing.requiresDesign,
                    needsDesignOverride: routing.requiresDesign === Boolean(line.requiresDesignSnapshot) ? null : routing.requiresDesign,
                    requiresPrepress: routing.requiresPrepress,
                    requiresProofApproval: routing.requiresProofApproval,
                    workflowState: "new",
                    status: "new",
                    updatedAt: new Date(),
                }).where(eq(orderLineItems.id, lineItemId));
                const transition = await transitionLineItemWorkflowState(tx, {
                    organizationId, lineItemId, toState: routing.workflowState,
                    actorUserId, note: reason,
                    metadata: { source: "restore_production_requirement" },
                });
                await tx.insert(auditLogs).values({
                    organizationId, userId: actorUserId, actionType: "ORDER_LINE_ITEM_PRODUCTION_RESTORED",
                    entityType: "order_line_item", entityId: lineItemId, entityName: line.description ?? lineItemId,
                    description: `Production requirement restored: ${reason}`,
                    oldValues: { productionBypassed: true, productionBypassReason: line.productionBypassReason, workflowState: line.workflowState },
                    newValues: { productionBypassed: false, workflowState: transition.toState, ownerJobId: transition.activeOwnerJobId, reason },
                } as any);
                const [updated] = await tx.select().from(orderLineItems).where(eq(orderLineItems.id, lineItemId)).limit(1);
                 return { success:true,data:enrichLineItemWithEffectivePricing(updated) };
        }});
    staffOps.register(restoreProduction);
    app.post("/api/order-line-items/:id/restore-production", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {const actor=staffActorFromRequest(req);return res.json(await withOperationalEventScope(()=>db.transaction(tx=>staffOps.execute(restoreProduction.id,actor,{...req.body,lineItemId:req.params.id},tx))));
        } catch (error: any) {
            if(error instanceof StaffOperationError)return res.status(error.status).json({message:error.message});
            if (error instanceof z.ZodError) return res.status(400).json({ message: fromZodError(error).message });
            return res.status(error?.statusCode ?? 500).json({
                message: error?.statusCode ? error.message : "Failed to restore production requirement",
                code: error?.code,
            });
        }
    });

    const conflictInput = z.object({orderId:z.string().uuid(),
                lineItemId: z.string().uuid(), jobId: z.string().uuid(),
                resolution: z.enum(["production_completed", "production_not_required"]),
                reason: z.string().trim().min(3).max(2000), note: z.string().trim().max(2000).optional(),
            }).strict();
    const repairProductionConflict=defineStaffProtected({id:'orders.reconcileLineProductionConflict',version:'1',description:'Reconcile a bypassed line with a single conflicting production owner.',input:conflictInput,available:workflowAdmin,authorize:async(a,i,tx)=>{const li=await savedLineRevision(a.organizationId,i.lineItemId,tx);if(li.orderId!==i.orderId)throw new StaffOperationError(404,'Order line not found');},transports:[{method:'POST',path:'/api/orders/:orderId/production-bypass-conflict/reconcile'}],effects:['For completed work restore the production obligation and complete the started job through its native workflow. For unneeded production cancel the job and close any open timer. Audit the resolution.'],
        async preview(a,i,tx){const input={...i,organizationId:a.organizationId,actorUserId:a.userId};const inspect=(t:StaffOperationTransaction)=>inspectProductionBypassConflict(input,t);const {previousState,line,job}=tx?await inspect(tx):await db.transaction(inspect);const details={...previousState,resolution:i.resolution,reason:i.reason,note:i.note??null};return {summary:`Reconcile ${job.stationKey} production on ${line.description}`,details,revision:workflowRevision([details,line.updatedAt,job.updatedAt])};},
        execute:(a,i,tx)=>reconcileProductionBypassConflict({...i,organizationId:a.organizationId,actorUserId:a.userId,actorName:a.email,ipAddress:a.ipAddress,userAgent:a.userAgent},tx),
    });
    staffOps.register(repairProductionConflict);
    app.post("/api/orders/:orderId/production-bypass-conflict/reconcile", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {const a=staffActorFromRequest(req);const result=await withOperationalEventScope(()=>db.transaction(tx=>staffOps.execute(repairProductionConflict.id,a,{...req.body,orderId:req.params.orderId},tx)));
            return res.json({ success: true, data: result });
        } catch (error: any) {
            if(error instanceof StaffOperationError)return res.status(error.status).json({success:false,message:error.message});
            return res.status(error?.statusCode ?? 500).json({ success: false, code: error?.code, message: error?.message ?? "Failed to reconcile production conflict" });
        }
    });

    const relinkInput=z.object({lineItemId:z.string().min(1),parentLineItemId:z.string().min(1).nullable()}).strict();
    async function planRelink(organizationId:string,{lineItemId:childId,parentLineItemId}:z.infer<typeof relinkInput>,tx?:StaffOperationTransaction){
            const runner=tx??db;
            const query=runner.select({ orderId: orderLineItems.orderId,orderNumber:orders.orderNumber,state: orders.state, status: orders.status, canceledAt: orders.canceledAt })
                .from(orderLineItems).innerJoin(orders, eq(orders.id, orderLineItems.orderId))
                .where(and(eq(orderLineItems.id, childId), eq(orders.organizationId, organizationId))).limit(1);
            const [ownership]=await(tx?query.for('update',{of:orders}):query);
            if (!ownership) throw new StaffOperationError(404,'Order line item not found');
            if (isCanceledOrder({ state: ownership.state, status: ownership.status, canceledAt: ownership.canceledAt })) {
                throw new StaffOperationError(409,'Cannot edit line items on a cancelled order.');
            }
                const lineQuery=runner.select().from(orderLineItems).where(eq(orderLineItems.orderId, ownership.orderId)).orderBy(orderLineItems.id);
                const lines=await(tx?lineQuery.for('update'):lineQuery);
                assertValidParentLink(lines as any, childId, parentLineItemId);
                const child = lines.find((line) => line.id === childId)!;
                const priorParentId = child.parentLineItemId ? String(child.parentLineItemId) : null;
                return {lines,child,priorParentId,ownership};
    }
    const relinkLine=defineStaffProtected({id:'orders.relinkLine',version:'1',description:'Move an order line into or out of a same-order bundle.',input:relinkInput,available:actor=>hasAdminOrOwnerOperationalRole(actor.organizationRole),authorize:()=>{},authorizeReceipt:async(actor,input,tx)=>{await savedLineRevision(actor.organizationId,input.lineItemId,tx);},transports:[{method:'PATCH',path:'/api/order-line-items/:id/parent'}],effects:['Change the child role and parent, recalculate affected bundle prices and order totals, synchronize eligible invoice and billing state, and audit a changed link'],
        async preview(actor,input,tx){const {lines,child,priorParentId,ownership}=await planRelink(actor.organizationId,input,tx);const next=input.parentLineItemId;
            const projected=lines.map(l=>l.id===child.id?{...l,parentLineItemId:next,lineItemRole:next?'child' as const:'standalone' as const}:{...l});
            const parents=projected.filter(p=>p.lineItemRole==='parent'&&(p.id===priorParentId||p.id===next)).map(p=>{const old=p.totalPrice;const pricing=parentBundlePricingUpdate(p,projected.filter(l=>l.parentLineItemId===p.id));p.totalPrice=pricing.totalPrice.toFixed(2);p.unitPrice=pricing.unitPrice.toFixed(2);return {id:p.id,description:p.description,old,next:p.totalPrice};});
            const {calculateEditableOrderFinancialSnapshot}=await import('../services/orders/orderTaxCalculationService');const rollup=await calculateEditableOrderFinancialSnapshot(tx??db,{organizationId:actor.organizationId,orderId:ownership.orderId,projectedLines:priorParentId===next?lines:projected});
            const details={orderId:ownership.orderId,orderNumber:ownership.orderNumber,lineItemId:child.id,description:child.description,previousParent:priorParentId,nextParent:next,parents,orderTotal:rollup?.total,tax:rollup?.totals.taxAmount};return {summary:`Change bundle link for ${child.description}`,details,revision:createHash('sha256').update(JSON.stringify([details,lines.map(l=>[l.id,l.updatedAt])])).digest('hex')};},
        async execute({organizationId,userId:actorUserId},input,tx){const {lineItemId:childId,parentLineItemId}=input;const {ownership,child,priorParentId}=await planRelink(organizationId,input,tx);
                if(priorParentId===parentLineItemId)return {success:true,data:enrichLineItemWithEffectivePricing(child as any)};
                const [updated] = await tx.update(orderLineItems).set({
                    parentLineItemId,
                    lineItemRole: parentLineItemId ? "child" : "standalone",
                    updatedAt: new Date(),
                }).where(eq(orderLineItems.id, childId)).returning();
                for (const parentId of [priorParentId, parentLineItemId].filter((id): id is string => Boolean(id))) {
                    await recalculateOrderBundleParent(parentId, tx);
                }
                await recalculateEditableOrderFinancialsInTransaction(tx, { organizationId, orderId: String(ownership.orderId), actorUserId });
                await recomputeOrderBillingStatus({ organizationId, orderId: String(ownership.orderId), executor: tx });
                await tx.insert(auditLogs).values({
                    organizationId, userId: actorUserId,
                    actionType: parentLineItemId ? "ORDER_LINE_ITEM_PARENT_LINKED" : "ORDER_LINE_ITEM_PARENT_UNLINKED",
                    entityType: "order_line_item", entityId: childId, entityName: child.description ?? null,
                    description: parentLineItemId ? "Order line item linked to a parent line item." : "Order line item unlinked from its parent.",
                    newValues: { parentLineItemId }, oldValues: { parentLineItemId: priorParentId },
                } as any);
                return {success:true,data:enrichLineItemWithEffectivePricing(updated as any)};
        }});
    staffOps.register(relinkLine);
    app.patch("/api/order-line-items/:id/parent",isAuthenticated,tenantContext,isAdminOrOwner,async(req:any,res)=>{
        try{const actor=staffActorFromRequest(req);res.json(await withOperationalEventScope(()=>db.transaction(tx=>staffOps.execute(relinkLine.id,actor,{lineItemId:req.params.id,parentLineItemId:req.body?.parentLineItemId},tx))));
        } catch (error: any) {
            if(error instanceof StaffOperationError)return res.status(error.status).json({success:false,message:error.message});
            return res.status(error?.statusCode ?? 400).json({ success: false, message: error?.message ?? "Failed to update line item parent" });
        }
    });

    // Commercial corrections deliberately use a narrow endpoint. The normal
    // line-item editor submits a broad product/routing payload, so reusing it
    // after production completion would risk rewriting operational history.
    function projectLineEditorSave(saved: ReturnType<typeof enrichLineItemWithEffectivePricing>) {
            const { id, orderId, updatedAt, pricedAt, productId, productVariantId, quantity, width, height, totalPrice, unitPrice,
                overridePriceCents, priceOverrideMode, priceOverrideValueCents, priceOverrideValuePercent, baseCalculatedTotalCents,
                pbv2TreeVersionId, optionSelectionsJson, workflowState, requiresDesign, requiresPrepress, requiresProofApproval,
                prepressReturnWorkflow, withdrawalWorkflow, finalArtworkSynchronization } = saved;
            return { id, orderId, updatedAt, pricedAt, productId, productVariantId, quantity, width, height, totalPrice, unitPrice,
                overridePriceCents, priceOverrideMode, priceOverrideValueCents, priceOverrideValuePercent, baseCalculatedTotalCents,
                pbv2TreeVersionId, optionSelectionsJson, workflowState, requiresDesign, requiresPrepress, requiresProofApproval,
                prepressReturnWorkflow, withdrawalWorkflow, finalArtworkSynchronization,
                mediaFit: saved.pbv2SnapshotJson?.pbv2PricingSnapshot?.mediaFit ?? null };
    }

    const commercialLineFields = z.object({
                expectedUpdatedAt: z.string().datetime({ offset: true }).optional(),
                priceOverrideMode: z.enum([
                    "override_total_after_margin",
                    "override_unit_after_margin",
                    "override_total_before_margin",
                    "override_unit_before_margin",
                    "apply_discount",
                    "append_value",
                ]).nullable(),
                priceOverrideValueCents: z.number().int().min(0).nullable().optional(),
                priceOverrideValuePercent: z.number().min(0).max(100).nullable().optional(),
            }).strict();
    async function commercialCorrection(organizationId:string,lineItemId:string,payload:z.infer<typeof commercialLineFields>,tx?:StaffOperationTransaction){
            const runner=tx??db;
            const query=runner
                .select({
                    line:orderLineItems,
                    orderNumber:orders.orderNumber,
                    orderId: orderLineItems.orderId,
                    orderState: orders.state,
                    orderStatus: orders.status,
                    orderCanceledAt: orders.canceledAt,
                })
                .from(orderLineItems)
                .innerJoin(orders, eq(orders.id, orderLineItems.orderId))
                .where(and(eq(orderLineItems.id, lineItemId), eq(orders.organizationId, organizationId)))
                .limit(1);
            const [ownership]=await(tx?query.for('update'):query);
            if (!ownership) throw new StaffOperationError(404,'Order line item not found');
            if (!isOrderCommerciallyEditable({ state: ownership.orderState, status: ownership.orderStatus, canceledAt: ownership.orderCanceledAt })) {
                throw Object.assign(new StaffOperationError(409,'Cannot correct pricing on a cancelled or voided order.'),{code:'ORDER_COMMERCIAL_EDIT_LOCKED'});
            }

            const oldLineItem = ownership.line;
            if (payload.expectedUpdatedAt && oldLineItem.updatedAt.getTime() !== new Date(payload.expectedUpdatedAt).getTime()) {
                throw Object.assign(new StaffOperationError(409, 'Line changed. Refresh before saving.'), { code: 'ROUTING_STALE_STATE' });
            }
            if (!isLineItemCommerciallyEditable(oldLineItem)) {
                throw Object.assign(new StaffOperationError(409,'Cannot correct pricing on a cancelled or voided line item.'),{code:'LINE_ITEM_COMMERCIAL_EDIT_LOCKED'});
            }

            const baseCalculatedTotalCents = getPersistedBaseCalculatedTotalCents(oldLineItem as any);
            const pricing = resolvePersistedLineItemPricing({
                baseCalculatedTotalCents,
                quantity: (oldLineItem as any).quantity,
                body: {
                    ...payload,
                    // The resolver recognizes an explicit null as a clear. For
                    // a new override the mode/value are authoritative; this
                    // compatibility value is only a fallback for old records.
                    overridePriceCents: payload.priceOverrideMode === null
                        ? null
                        : (oldLineItem as any).overridePriceCents,
                },
                specsJson: (oldLineItem as any).specsJson,
                legacyOverridePriceCents: (oldLineItem as any).overridePriceCents,
            });

            return {oldLineItem,pricing,orderNumber:ownership.orderNumber};
    }
    const commercialCorrectionInput=commercialLineFields.extend({lineItemId:z.string().min(1)});
    const correctCommercialLine=defineStaffProtected({id:'orders.correctLinePricing',version:'1',description:'Correct the commercial price without changing line routing or production history.',available:actor=>hasAdminOrOwnerOperationalRole(actor.organizationRole),authorize:()=>{},
        authorizeReceipt:async(actor,{lineItemId},tx)=>{await savedLineRevision(actor.organizationId,lineItemId,tx);},input:commercialCorrectionInput,transports:[{method:'PATCH',path:'/api/order-line-items/:id/commercial-pricing'}],
        effects:['Set the reviewed line price override, recalculate order totals and synchronize its editable invoice','Recompute billing eligibility and append the commercial correction timeline event'],
        async preview(actor,{lineItemId,...payload},tx){const {oldLineItem,pricing,orderNumber}=await commercialCorrection(actor.organizationId,lineItemId,payload,tx);
            const runner=tx??db;
            const invoiceRows=await runner.select({id:invoices.id,number:invoices.invoiceNumber,status:invoices.status,total:invoices.total,version:invoices.invoiceVersion}).from(invoices).where(and(eq(invoices.organizationId,actor.organizationId),eq(invoices.orderId,oldLineItem.orderId))).orderBy(invoices.id);
            const siblingFacts=await runner.select({id:orderLineItems.id,price:orderLineItems.totalPrice,taxable:orderLineItems.isTaxableSnapshot,updatedAt:orderLineItems.updatedAt}).from(orderLineItems).where(eq(orderLineItems.orderId,oldLineItem.orderId)).orderBy(orderLineItems.id);
            const {calculateEditableOrderFinancialSnapshot}=await import('../services/orders/orderTaxCalculationService');
            const financials=await calculateEditableOrderFinancialSnapshot(runner,{organizationId:actor.organizationId,orderId:oldLineItem.orderId,proposedLineTotal:{lineItemId,totalPrice:(pricing.effectiveTotalCents/100).toFixed(2)}});
            if(!financials)throw new StaffOperationError(404,'Order not found');
            const details={orderId:oldLineItem.orderId,orderNumber,lineItemId,description:oldLineItem.description,quantity:oldLineItem.quantity,previousUnit:oldLineItem.unitPrice,previousTotal:oldLineItem.totalPrice,nextUnitCents:pricing.effectiveUnitPriceCents,nextTotalCents:pricing.effectiveTotalCents,orderTotalBefore:financials.order.total,orderTotalAfter:financials.total,orderTaxAfter:financials.totals.taxAmount,override:payload,invoices:invoiceRows};
            return {summary:`Correct pricing of ${oldLineItem.description} on order ${orderNumber}`,details,revision:createHash('sha256').update(JSON.stringify([details,siblingFacts,oldLineItem.specsJson])).digest('hex')};},
        async execute(actor,{lineItemId,...payload},tx){const {organizationId,userId}=actor;const {oldLineItem,pricing}=await commercialCorrection(organizationId,lineItemId,payload,tx);
                const [updated] = await tx
                    .update(orderLineItems)
                    .set({
                        specsJson: mergePricingIntoSpecsJson({ specsJson: (oldLineItem as any).specsJson, pricing }),
                        overridePriceCents: pricing.hasPriceOverride ? pricing.effectiveTotalCents : null,
                        overrideAt: pricing.hasPriceOverride ? new Date() : null,
                        overrideByUserId: pricing.hasPriceOverride ? userId : null,
                        unitPrice: (pricing.effectiveUnitPriceCents / 100).toFixed(2),
                        totalPrice: (pricing.effectiveTotalCents / 100).toFixed(2),
                        updatedAt: new Date(),
                    })
                    .where(eq(orderLineItems.id, lineItemId))
                    .returning();
                if (!updated) throw Object.assign(new Error("Order line item not found"), { statusCode: 404 });
                await recalculateEditableOrderFinancialsInTransaction(tx, {
                    organizationId,
                    orderId: String(updated.orderId),
                    actorUserId: userId,
                });
                await recomputeOrderBillingStatus({ organizationId, orderId: String(updated.orderId), executor: tx });
            const lineItem=updated;

            const oldTotalCents = Math.round(Number((oldLineItem as any).totalPrice ?? 0) * 100);
            const [profile]=await tx.select({first:users.firstName,last:users.lastName}).from(users).where(eq(users.id,userId)).limit(1);
            await tx.insert(orderAuditLog).values({
                orderId: lineItem.orderId,
                orderLineItemId: lineItem.id,
                userId,
                userName: [profile?.first,profile?.last].filter(Boolean).join(' ')||actor.email,
                actionType: "line_item.commercial_pricing_corrected",
                fromStatus: null,
                toStatus: null,
                note: "Commercial pricing correction applied without changing production routing.",
                metadata: {
                    structuredEvent: {
                        eventType: "line_item.commercial_pricing_corrected",
                        entityType: "order_line_item",
                        entityId: lineItem.id,
                        fieldKey: "totalPriceCents",
                        fromValue: oldTotalCents,
                        toValue: pricing.effectiveTotalCents,
                        actorUserId: userId,
                        createdAt: new Date().toISOString(),
                        metadata: { orderId: lineItem.orderId, priceOverrideMode: pricing.priceOverrideMode },
                    },
                },
            });

            if (payload.expectedUpdatedAt) {
                const [current] = await tx.update(orderLineItems).set({
                    updatedAt: new Date(Math.max(Date.now(), oldLineItem.updatedAt.getTime() + 1)),
                }).where(eq(orderLineItems.id, lineItemId)).returning();
                return enrichLineItemWithEffectivePricing(current);
            }
            return enrichLineItemWithEffectivePricing(lineItem as any);
        }});
    staffOps.register(correctCommercialLine);
    app.patch('/api/order-line-items/:id/commercial-pricing',isAuthenticated,tenantContext,requireOrderLineItemAdminOrOwner,async(req:any,res)=>{
        try {
            const actor = staffActorFromRequest(req);
            const fields = commercialLineFields.parse(req.body ?? {});
            const saved = await withOperationalEventScope(() => db.transaction(tx =>
                staffOps.execute(correctCommercialLine.id, actor, { ...fields, lineItemId: req.params.id }, tx)));
            return res.json(req.query.view === 'line-editor' ? projectLineEditorSave(saved as ReturnType<typeof enrichLineItemWithEffectivePricing>) : saved);
        } catch (error) {
            if(error instanceof StaffOperationError)return res.status(error.status).json({message:error.message,code:(error as any).code});
            if (error instanceof z.ZodError) return res.status(400).json({ message: fromZodError(error).message });
            if ((error as any)?.statusCode) return res.status((error as any).statusCode).json({ message: (error as any).message, code: (error as any).code });
            console.error("[OrderCommercialPricing] Failed", error);
            return res.status(500).json({ message: "Failed to correct line item pricing" });
        }
    });

    async function financialChangeFacts(org:string,orderId:string,tx:StaffOperationTransaction|undefined,project:(lines:(typeof orderLineItems.$inferSelect)[])=> (typeof orderLineItems.$inferSelect)[], header?:Partial<Pick<typeof orders.$inferSelect,'taxOverrideMode'|'taxRateOverride'>>) {
        const runner=tx??db, order=await scopedOrder(org,orderId,tx);
        const q=runner.select().from(orderLineItems).where(eq(orderLineItems.orderId,orderId)).orderBy(orderLineItems.id);
        const lines=await(tx?q.for('update'):q);
        const invoicesQuery=runner.select({id:invoices.id,number:invoices.invoiceNumber,status:invoices.status,total:invoices.total,version:invoices.invoiceVersion}).from(invoices).where(and(eq(invoices.organizationId,org),eq(invoices.orderId,orderId))).orderBy(invoices.id);
        const bills=await(tx?invoicesQuery.for('update'):invoicesQuery);
        const {calculateEditableOrderFinancialSnapshot}=await import('../services/orders/orderTaxCalculationService');
        const next=await calculateEditableOrderFinancialSnapshot(runner,{organizationId:org,orderId,projectedLines:project(lines),proposedHeader:header});
        if(!next)throw new StaffOperationError(404,'Order not found');
        return {orderId,number:order.orderNumber,state:order.state,status:order.status,oldTotal:order.total,oldTax:order.taxAmount,previousTaxMode:order.taxOverrideMode,previousRate:order.taxRateOverride,projectedTotal:next.total,projectedTax:next.totals.taxAmount,subtotal:next.totals.subtotal,invoices:bills,revision:workflowRevision([order.updatedAt,lines,bills,next.totals])};
    }
    const taxabilityInput=z.object({lineItemId:z.string().min(1),taxabilityOverride:z.boolean().nullable()}).strict();
    const lineTax=defineStaffProtected({id:'orders.setLineTaxability',version:'1',description:'Set or clear a saved order line taxability override.',input:taxabilityInput,available:workflowAdmin,
        authorize:async(a,i,tx)=>{await savedLineRevision(a.organizationId,i.lineItemId,tx);},transports:[{method:'PATCH',path:'/api/order-line-items/:id/taxability'}],effects:['Recalculate order tax and totals, synchronize the editable invoice and billing readiness, and audit the override on the order timeline.'],
        async preview(a,i,tx){const line=await savedLineRevision(a.organizationId,i.lineItemId,tx);let previous:boolean|null=null;const {revision,...financial}=await financialChangeFacts(a.organizationId,line.orderId,tx,lines=>lines.map(l=>{if(l.id!==line.id)return l;previous=l.taxabilityOverride;return {...l,taxabilityOverride:i.taxabilityOverride};}));return {summary:`Change taxability of ${line.description}`,details:{...financial,lineItemId:line.id,previous,next:i.taxabilityOverride},revision};},
        async execute({organizationId,userId,email},{lineItemId,taxabilityOverride},tx){
                const [line] = await tx.select().from(orderLineItems).where(eq(orderLineItems.id, lineItemId)).limit(1);
                if (!line) throw Object.assign(new Error("Order line item not found"), { statusCode: 404 });
                const [order] = await tx.select().from(orders).where(and(eq(orders.id, line.orderId), eq(orders.organizationId, organizationId))).limit(1);
                if (!order) throw Object.assign(new Error("Order line item not found"), { statusCode: 404 });
                if (isCanceledOrder(order)) throw Object.assign(new Error("Cancelled order line items cannot receive commercial tax overrides."), { statusCode: 409, code: "ORDER_CANCELLED_EDIT_RESTRICTED" });
                const previousOverride = (line as any).taxabilityOverride ?? null;
                await tx.update(orderLineItems).set({ taxabilityOverride, updatedAt: new Date() } as any).where(eq(orderLineItems.id, lineItemId));
                await recalculateEditableOrderFinancialsInTransaction(tx, { organizationId, orderId: String(line.orderId), actorUserId: userId });
                await recomputeOrderBillingStatus({ organizationId, orderId: String(line.orderId), executor: tx });
                const [updatedLine] = await tx.select().from(orderLineItems).where(eq(orderLineItems.id, lineItemId)).limit(1);
                await new OrdersRepository(tx).createOrderAuditLog({
                    orderId: String(line.orderId),
                    orderLineItemId: lineItemId,
                    userId,
                    userName: email ?? null,
                    actionType: "line_item.taxability_overridden",
                    fromStatus: null,
                    toStatus: null,
                    note: taxabilityOverride === null ? "Line taxability reset to Product default." : `Line taxability explicitly set to ${taxabilityOverride ? "taxable" : "non-taxable"}.`,
                    metadata: {
                        oldOverride: previousOverride,
                        newOverride: taxabilityOverride,
                        effectiveTaxable: Boolean((updatedLine as any)?.isTaxableSnapshot),
                    },
                });
                return updatedLine;
        },
    });
    staffOps.register(lineTax);
    app.patch("/api/order-line-items/:id/taxability", isAuthenticated, tenantContext, requireOrderLineItemAdminOrOwner, async (req: any, res) => {
        try {
            const actor=staffActorFromRequest(req);
            return res.json(await withOperationalEventScope(()=>db.transaction(tx=>staffOps.execute(lineTax.id,actor,{...req.body,lineItemId:req.params.id},tx))));
        } catch (error) {
            if(error instanceof StaffOperationError)return res.status(error.status).json({message:error.message});
            if (error instanceof z.ZodError) return res.status(400).json({ message: fromZodError(error).message });
            if ((error as any)?.statusCode) return res.status((error as any).statusCode).json({ message: (error as any).message, code: (error as any).code });
            console.error("[OrderLineItemTaxability] Failed", error);
            return res.status(500).json({ message: "Failed to update line taxability" });
        }
    });

    const orderTaxInput = z.object({
                orderId:z.string().min(1),
                mode: z.enum(["auto", "exempt", "rate"]),
                rate: z.coerce.number().min(0).max(1).optional().nullable(),
                reason: z.string().trim().max(2000).optional().nullable(),
            }).strict().superRefine((value, context) => {
                if (value.mode === "rate" && value.rate == null) context.addIssue({ code: z.ZodIssueCode.custom, path: ["rate"], message: "A tax rate is required." });
                if (value.mode !== "auto" && (!value.reason || value.reason.length < 3)) context.addIssue({ code: z.ZodIssueCode.custom, path: ["reason"], message: "A reason is required for an Order tax override." });
            });
    const orderTax=defineStaffProtected({id:'orders.setTaxTreatment',version:'1',description:'Apply an order tax exemption or rate, or restore automatic tax calculation.',input:orderTaxInput,available:workflowAdmin,authorize:async(a,i,tx)=>{await scopedOrder(a.organizationId,i.orderId,tx);},transports:[{method:'PATCH',path:'/api/orders/:id/tax-treatment'}],effects:['Update the order tax policy, recalculate totals, synchronize the editable invoice and billing readiness, and record the reason.'],
        async preview(a,i,tx){const {revision,...details}=await financialChangeFacts(a.organizationId,i.orderId,tx,lines=>lines,{taxOverrideMode:i.mode,taxRateOverride:i.mode==='rate'?String(i.rate):null});return {summary:`Change tax treatment on order ${details.number}`,details:{...details,newMode:i.mode,newRate:i.rate??null,reason:i.reason??null},revision};},
        async execute({organizationId,userId,email},payload,tx){
                const [order] = await tx.select().from(orders).where(and(eq(orders.id, payload.orderId), eq(orders.organizationId, organizationId))).limit(1);
                if (!order) throw Object.assign(new Error("Order not found"), { statusCode: 404 });
                if (isCanceledOrder(order)) throw Object.assign(new Error("Cancelled orders cannot receive commercial tax overrides."), { statusCode: 409, code: "ORDER_CANCELLED_EDIT_RESTRICTED" });
                const oldTaxCents = Math.round(Number((order as any).taxAmount ?? order.tax ?? 0) * 100);
                const oldMode = String((order as any).taxOverrideMode ?? "auto");
                const oldRate = (order as any).taxRate;
                const now = new Date();
                await tx.update(orders).set({
                    taxOverrideMode: payload.mode,
                    taxRateOverride: payload.mode === "rate" ? String(payload.rate) : null,
                    taxOverrideReason: payload.mode === "auto" ? null : payload.reason ?? null,
                    taxOverrideAt: payload.mode === "auto" ? null : now,
                    taxOverrideByUserId: payload.mode === "auto" ? null : userId,
                    updatedAt: now,
                } as any).where(eq(orders.id, order.id));
                const updated = await recalculateEditableOrderFinancialsInTransaction(tx, { organizationId, orderId: order.id, actorUserId: userId });
                await recomputeOrderBillingStatus({ organizationId, orderId: order.id, executor: tx });
                await new OrdersRepository(tx).createOrderAuditLog({
                    orderId: order.id,
                    userId,
                    userName: email ?? null,
                    actionType: "order.tax_treatment_changed",
                    fromStatus: null,
                    toStatus: null,
                    note: payload.mode === "auto" ? "Order tax treatment reset to automatic." : payload.reason ?? null,
                    metadata: {
                        oldMode,
                        newMode: payload.mode,
                        oldEffectiveRate: oldRate,
                        newEffectiveRate: (updated as any)?.taxRate ?? null,
                        oldTaxCents,
                        newTaxCents: Math.round(Number((updated as any)?.taxAmount ?? (updated as any)?.tax ?? 0) * 100),
                    },
                });
                return updated?projectStaffOrder(updated):updated;
        },
    });
    staffOps.register(orderTax);
    app.patch("/api/orders/:id/tax-treatment", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {
            const actor=staffActorFromRequest(req);return res.json(await withOperationalEventScope(()=>db.transaction(tx=>staffOps.execute(orderTax.id,actor,{...req.body,orderId:req.params.id},tx))));
        } catch (error) {
            if(error instanceof StaffOperationError)return res.status(error.status).json({message:error.message});
            if (error instanceof z.ZodError) return res.status(400).json({ message: fromZodError(error).message });
            if ((error as any)?.statusCode) return res.status((error as any).statusCode).json({ message: (error as any).message, code: (error as any).code });
            console.error("[OrderTaxTreatment] Failed", error);
            return res.status(500).json({ message: "Failed to update Order tax treatment" });
        }
    });

    // A completed line with production/fulfillment evidence normally requires a
    // replacement so the historical physical obligation cannot be rewritten.
    // This explicit operation is the narrow exception for correcting a TitanOS
    // record that was wrong while the physical work itself was right.
    const recordCorrectionFields = z.object({
                reason: z.string().trim().min(3).max(2000),
                matchesActualCompletedWork: z.literal(true),
                expectedUpdatedAt: z.string().datetime().optional(),
                data: z.record(z.any()),
            }).strict();
    async function recordCompletedLine(tx:StaffOperationTransaction,actor:StaffOperationActor,lineItemId:string,correction:z.infer<typeof recordCorrectionFields>,preview?: (facts:Record<string,unknown>)=>void){
            const {organizationId,userId}=actor;
            const parsed = lineEditorInput.parse({ ...correction.data, id: lineItemId });
            const {
                productionNotes,
                useSameArtworkBothSides,
                id: _ignoredId,
                expectedUpdatedAt: _ignoredExpectedUpdatedAt,
                status: _ignoredStatus,
                workflowState: _ignoredWorkflowState,
                requiresDesign: _ignoredRequiresDesign,
                requiresPrepress: _ignoredRequiresPrepress,
                requiresProofApproval: _ignoredRequiresProofApproval,
                needsDesignOverride: _ignoredNeedsDesignOverride,
                pbv2ExplicitSelections,
                pbv2Env: _ignoredPbv2Env,
                ...updateData
            } = parsed as any;

                await savedLineRevision(organizationId,lineItemId,tx);
                const [line] = await tx.select().from(orderLineItems).where(eq(orderLineItems.id, lineItemId)).limit(1);
                if (!line) throw Object.assign(new Error("Order line item not found"), { statusCode: 404 });
                mergeLineEditorNotes(updateData, line.specsJson, productionNotes, useSameArtworkBothSides);
                const [order] = await tx.select().from(orders).where(and(
                    eq(orders.id, line.orderId),
                    eq(orders.organizationId, organizationId),
                )).limit(1);
                if (!order) throw Object.assign(new Error("Order line item not found"), { statusCode: 404 });
                if (isCanceledOrder({ state: order?.state, status: order?.status, canceledAt: order?.canceledAt })) {
                    throw Object.assign(new Error("Cannot correct line items on a cancelled order."), { statusCode: 409, code: "ORDER_CANCELLED" });
                }
                const lineStatus = String(line.status || "").trim().toLowerCase();
                const workflowState = String(line.workflowState || "new").trim().toLowerCase();
                if (!(["complete", "completed"].includes(lineStatus) || ["complete", "completed"].includes(workflowState))) {
                    throw Object.assign(new Error("Record correction is available only for completed line items with historical evidence."), { statusCode: 409, code: "RECORD_CORRECTION_NOT_REQUIRED" });
                }
                if (correction.expectedUpdatedAt && new Date(line.updatedAt).toISOString() !== new Date(correction.expectedUpdatedAt).toISOString()) {
                    throw Object.assign(new Error("This line changed after it was opened. Refresh it before recording a correction."), { statusCode: 409, code: "LINE_ITEM_STALE" });
                }

                const historicalDependencyTypes = await getLineItemHistoricalDependencyTypes(tx, { organizationId, lineItemId });
                if (historicalDependencyTypes.length === 0) {
                    throw Object.assign(new Error("This line has no historical operational evidence; use the normal Save action."), { statusCode: 409, code: "RECORD_CORRECTION_NOT_REQUIRED" });
                }
                const pricingFieldsChanged = haveLineItemPricingDriversChanged({
                    existingLineItem: line,
                    incomingUpdate: updateData,
                    pbv2ExplicitSelections,
                });
                if (!pricingFieldsChanged) {
                    throw Object.assign(new Error("A record correction must change a commercial or physical pricing driver."), { statusCode: 400, code: "RECORD_CORRECTION_NO_CHANGE" });
                }

                const { priceLineItem, loadPricingTreeForProduct } = await import("../services/pricing/PricingService");
                const productChanged = updateData.productId !== undefined && String(updateData.productId) !== String(line.productId);
                const pricingProductId = String(updateData.productId ?? line.productId);
                const product = await storage.getProductById(organizationId, pricingProductId);
                if (!product) throw Object.assign(new Error("Product not found"), { statusCode: 404 });
                const productTree = await loadPricingTreeForProduct(organizationId, product);
                const { pricingDimensions: dimensions, physicalDimensions } = resolveProductMeasurement(
                    product, productTree.treeJson,
                    updateData.width !== undefined ? updateData.width : productChanged ? undefined : line.width,
                    updateData.height !== undefined ? updateData.height : productChanged ? undefined : line.height,
                );
                if (!Number.isFinite(dimensions.widthIn) || dimensions.widthIn <= 0 || !Number.isFinite(dimensions.heightIn) || dimensions.heightIn <= 0) {
                    throw Object.assign(new Error("width and height must be positive for this product"), { statusCode: 400 });
                }
                updateData.width = physicalDimensions.widthIn;
                updateData.height = physicalDimensions.heightIn;
                const effectiveSelections = pbv2ExplicitSelections
                    ?? updateData.optionSelectionsJson?.selected
                    ?? (productChanged ? {} : line.optionSelectionsJson?.selected
                        ?? resolveSavedLineItemOptionSelections(line, productTree.treeJson, { includeDefaults: false }).selected);
                const pricingResult = await priceLineItem({
                    organizationId,
                    productId: pricingProductId,
                    quantity: updateData.quantity !== undefined ? Number(updateData.quantity) : Number(line.quantity),
                    widthIn: dimensions.widthIn,
                    heightIn: dimensions.heightIn,
                    pbv2ExplicitSelections: effectiveSelections,
                    pbv2TreeVersionIdOverride: productTree.id,
                });
                updateData.pbv2TreeVersionId = pricingResult.pbv2TreeVersionId;
                updateData.pbv2SnapshotJson = pricingResult.pbv2SnapshotJson as any;
                if (pricingResult.pbv2TreeVersionId) {
                    updateData.optionSelectionsJson = {
                        schemaVersion: 2,
                        selected: pricingResult.pbv2SnapshotJson.selections || {},
                        resolved: { visibleNodeIds: pricingResult.pbv2SnapshotJson.visibleNodeIds || [] },
                    };
                }
                updateData.selectedOptions = pricingResult.pbv2SnapshotJson.selectedOptions || [];
                updateData.pricedAt = new Date();
                const effectivePricing = resolvePersistedLineItemPricing({
                    baseCalculatedTotalCents: pricingResult.lineTotalCents,
                    quantity: Number(updateData.quantity ?? line.quantity),
                    specsJson: updateData.specsJson ?? line.specsJson,
                    legacyOverridePriceCents: line.overridePriceCents,
                });
                updateData.specsJson = mergePricingIntoSpecsJson({
                    specsJson: updateData.specsJson ?? line.specsJson,
                    pricing: effectivePricing,
                });
                updateData.overridePriceCents = effectivePricing.hasPriceOverride ? effectivePricing.effectiveTotalCents : null;
                updateData.overrideAt = effectivePricing.hasPriceOverride ? line.overrideAt ?? new Date() : null;
                updateData.overrideByUserId = effectivePricing.hasPriceOverride ? line.overrideByUserId ?? userId : null;
                updateData.unitPrice = (effectivePricing.effectiveUnitPriceCents / 100).toFixed(2);
                updateData.totalPrice = (effectivePricing.effectiveTotalCents / 100).toFixed(2);

                if(preview){
                    const {calculateEditableOrderFinancialSnapshot}=await import('../services/orders/orderTaxCalculationService');
                    const rollup=await calculateEditableOrderFinancialSnapshot(tx,{organizationId,orderId:order.id,proposedLineTotal:{lineItemId,totalPrice:updateData.totalPrice}});
                    preview({orderId:order.id,orderNumber:order.orderNumber,lineItemId,description:line.description,productId:line.productId,reason:correction.reason,historicalDependencyTypes:[...historicalDependencyTypes].sort(),
                        previous:{width:line.width,height:line.height,quantity:line.quantity,total:line.totalPrice,tree:line.pbv2TreeVersionId,updatedAt:line.updatedAt.toISOString()},next:{width:updateData.width,height:updateData.height,quantity:updateData.quantity??line.quantity,total:updateData.totalPrice,tree:updateData.pbv2TreeVersionId},orderTotal:rollup?.total,orderTax:rollup?.totals.taxAmount});
                    return line;
                }
                const [correctedLine] = await tx.update(orderLineItems).set({ ...updateData, updatedAt: new Date() }).where(and(
                    eq(orderLineItems.id, lineItemId),
                    eq(orderLineItems.orderId, line.orderId),
                )).returning();
                if (!correctedLine) throw Object.assign(new Error("Order line item not found"), { statusCode: 404 });
                await recalculateEditableOrderFinancialsInTransaction(tx, {
                    organizationId,
                    orderId: String(line.orderId),
                    actorUserId: userId,
                });
                await recomputeOrderBillingStatus({ organizationId, orderId: String(line.orderId), executor: tx });
                const [recordActor]=await tx.select({first:users.firstName,last:users.lastName,email:users.email}).from(users).where(eq(users.id,userId)).limit(1);
                await new OrdersRepository(tx).createOrderAuditLog({
                    orderId: String(line.orderId),
                    orderLineItemId: lineItemId,
                    userId,
                    userName: [recordActor?.first,recordActor?.last].filter(Boolean).join(' ')||actor.email||recordActor?.email||null,
                    actionType: "line_item.record_corrected_after_completion",
                    fromStatus: workflowState,
                    toStatus: String((correctedLine as any).workflowState || workflowState),
                    note: correction.reason,
                    metadata: {
                        eventType: "line_item.record_corrected_after_completion",
                        correctionIntent: "matches_actual_completed_work",
                        productionReopened: false,
                        historicalDependencyTypes,
                        oldValues: {
                            productId: line.productId,
                            width: line.width,
                            height: line.height,
                            quantity: line.quantity,
                            optionSelections: line.optionSelectionsJson?.selected ?? null,
                            effectivePriceCents: Math.round(Number(line.totalPrice || 0) * 100),
                        },
                        newValues: {
                            productId: correctedLine.productId,
                            width: correctedLine.width,
                            height: correctedLine.height,
                            quantity: correctedLine.quantity,
                            optionSelections: (correctedLine as any).optionSelectionsJson?.selected ?? null,
                            effectivePriceCents: Math.round(Number(correctedLine.totalPrice || 0) * 100),
                        },
                    },
                });
                return correctedLine;
    }
    const physicalCorrectionInput=z.object({lineItemId:z.string().min(1),reason:z.string().trim().min(3).max(2000),matchesActualCompletedWork:z.literal(true),expectedUpdatedAt:z.string().datetime().optional(),data:z.object({quantity:z.number().int().positive().max(1000000).optional(),width:z.number().positive().max(100000).optional(),height:z.number().positive().max(100000).optional()}).strict()}).strict();
    const physicalRecordCorrection=defineStaffProtected({id:'orders.correctCompletedLineMeasurements',version:'1',description:'Correct recorded completed dimensions or quantity only when they match actual completed work.',available:actor=>hasAdminOrOwnerOperationalRole(actor.organizationRole),authorize:()=>{},authorizeReceipt:async(actor,{lineItemId},tx)=>{await savedLineRevision(actor.organizationId,lineItemId,tx);},input:physicalCorrectionInput,
        transports:[{method:'POST',path:'/api/order-line-items/:id/record-correction'}],effects:['Correct the saved commercial measurement record and reprice with the native product evaluator','Recalculate billable totals, synchronize eligible invoice and audit why the correction matches completed work; do not reopen production'],
        async preview(actor,{lineItemId,...fields},tx){let details:Record<string,unknown>={};const inspect=(executor:StaffOperationTransaction)=>recordCompletedLine(executor,actor,lineItemId,fields,facts=>{details=facts;});if(tx)await inspect(tx);else await db.transaction(inspect);return {summary:`Correct recorded measurements on order ${details.orderNumber}`,details,revision:createHash('sha256').update(JSON.stringify(details)).digest('hex')};},
        async execute(actor,{lineItemId,...fields},tx){return enrichLineItemWithEffectivePricing(await recordCompletedLine(tx,actor,lineItemId,fields) as any);}});
    staffOps.register(physicalRecordCorrection);
    app.post("/api/order-line-items/:id/record-correction",isAuthenticated,tenantContext,requireOrderLineItemAdminOrOwner,async(req:any,res)=>{
        try{const actor=staffActorFromRequest(req);const correction=recordCorrectionFields.parse(req.body??{});const input={...correction,lineItemId:req.params.id};
            if(physicalCorrectionInput.safeParse(input).success)return res.json(await withOperationalEventScope(()=>db.transaction(tx=>staffOps.execute(physicalRecordCorrection.id,actor,input,tx))));
            const result=await withOperationalEventScope(()=>db.transaction(tx=>recordCompletedLine(tx,actor,input.lineItemId,correction)));
            return res.json(enrichLineItemWithEffectivePricing(result as any));
        } catch (error) {
            if(error instanceof StaffOperationError)return res.status(error.status).json({message:error.message});
            if (error instanceof z.ZodError) return res.status(400).json({ message: fromZodError(error).message });
            if ((error as any)?.statusCode) return res.status((error as any).statusCode).json({ message: (error as any).message, code: (error as any).code, details: (error as any).details });
            console.error("[OrderLineItemRecordCorrection] Failed", error);
            return res.status(500).json({ message: "Failed to record completed line item correction" });
        }
    });

    const lineEditorInput = updateOrderLineItemSchema.extend({
        productionNotes: z.string().optional(),
        useSameArtworkBothSides: z.boolean().optional(),
    });
    const linePricingPreviewInput = lineEditorInput.pick({
        expectedUpdatedAt: true, productId: true, productVariantId: true,
        width: true, height: true, quantity: true, optionSelectionsJson: true, selectedOptions: true,
    }).strict();

    function mergeLineEditorNotes(
        update: Record<string, any>,
        savedSpecs: Record<string, unknown> | null,
        productionNotes: string | undefined,
        useSameArtworkBothSides: boolean | undefined,
    ) {
        if (update.description === undefined && productionNotes === undefined && useSameArtworkBothSides === undefined) return;
        const specs = { ...(update.specsJson === undefined ? savedSpecs : update.specsJson) };
        if (update.description !== undefined) specs.notes = update.description;
        if (productionNotes !== undefined) specs.lineItemNotes = { ...specs.lineItemNotes, descLong: productionNotes };
        update.specsJson = useSameArtworkBothSides === undefined ? specs : mergeArtworkSideIntentIntoSpecs(specs, useSameArtworkBothSides);
    }

    async function prepareLineEdit(organizationId:string,userId:string,lineItemId:string,body:Record<string,any>,executor?:StaffOperationTransaction){
            const runner=executor??db;
            const parsed = lineEditorInput.parse({ ...body,id:lineItemId });
            const { pbv2ExplicitSelections, pbv2Env, expectedUpdatedAt, customTitle, productionNotes, useSameArtworkBothSides, ...lineItemData } = parsed as any;
            const {
                id,
                workflowState: _ignoredWorkflowState,
                ...updateData
            } = lineItemData;

            void pbv2Env;
            // A browser preview is never an authoritative snapshot or a change of pricing inputs.
            delete updateData.pbv2SnapshotJson;
            delete updateData.pbv2TreeVersionId;
            delete updateData.pricedAt;

            const query = runner
                .select({
                    id: orderLineItems.id,
                    line:orderLineItems,orderNumber:orders.orderNumber,
                    orderState: orders.state,
                    orderStatus: orders.status,
                    orderCanceledAt: orders.canceledAt,
                })
                .from(orderLineItems)
                .innerJoin(orders, eq(orders.id, orderLineItems.orderId))
                .where(and(eq(orderLineItems.id, lineItemId), eq(orders.organizationId, organizationId)))
                .limit(1);
            const [ownership]=await(executor?query.for('update'):query);
            if (!ownership) throw new StaffOperationError(404,'Order line item not found');
            if (isCanceledOrder({ state: ownership.orderState, status: ownership.orderStatus, canceledAt: ownership.orderCanceledAt })) {
                throw Object.assign(new StaffOperationError(409,'Cannot edit line items on a cancelled order.'),{code:'ORDER_CANCELLED'});
            }

            const oldLineItem = ownership.line;
            if(expectedUpdatedAt && oldLineItem.updatedAt.getTime()!==new Date(expectedUpdatedAt).getTime())throw Object.assign(new StaffOperationError(409,'Line changed. Refresh before saving.'),{code:'ROUTING_STALE_STATE'});

            const oldLineItemStatus = String((oldLineItem as any).status || "").trim().toLowerCase();
            const productIdChanged = hasSavedLineProductChange(
                String(oldLineItem.productId),
                updateData.productId === undefined ? undefined : String(updateData.productId),
            );
            if (productIdChanged && updateData.productVariantId === undefined) updateData.productVariantId = null;
            const configurationReplaced = productIdChanged
                || (updateData.productVariantId !== undefined && (updateData.productVariantId ?? null) !== oldLineItem.productVariantId);
            mergeLineEditorNotes(updateData, oldLineItem.specsJson, productionNotes, useSameArtworkBothSides);
            const oldLineItemWorkflowState = String((oldLineItem as any).workflowState || "new").trim().toLowerCase();
            if (LINE_ITEM_EDIT_LOCKED_STATES.has(oldLineItemStatus) || LINE_ITEM_EDIT_LOCKED_STATES.has(oldLineItemWorkflowState)) {
                throw Object.assign(new StaffOperationError(409,'Cancelled or voided line items are locked for editing.'),{code:'LINE_ITEM_EDIT_LOCKED'});
            }

            const activeJob = await findActiveJobForLineItem(runner, {
                organizationId,
                lineItemId,
            });
            const isActiveOperationalEdit =
                Boolean(activeJob) ||
                ACTIVE_LINE_ITEM_EDIT_WARNING_STATES.has(oldLineItemStatus) ||
                ACTIVE_LINE_ITEM_EDIT_WARNING_STATES.has(oldLineItemWorkflowState);
            const isCompletedLineItem = ["completed", "complete"].includes(oldLineItemStatus)
                || ["completed", "complete"].includes(oldLineItemWorkflowState);
            // Completed lines without operational evidence can safely be
            // corrected through the normal editor. Once production/fulfillment
            // evidence exists, a physical change must be made as a replacement
            // line so the historical obligation remains true.
            const historicalDependencyTypes = isCompletedLineItem
                ? await getLineItemHistoricalDependencyTypes(runner, { organizationId, lineItemId })
                : [];
            const submittedFields = Object.keys(updateData).filter((field) => updateData[field] !== undefined);
            const requestedRequiresDesign = updateData.requiresDesign;
            const requestedRequiresPrepress = updateData.requiresPrepress;
            const requestedRequiresProofApproval = updateData.requiresProofApproval;
            const shouldReconcileProofGateRemoval =
                requestedRequiresProofApproval === false &&
                oldLineItemWorkflowState === "awaiting_proof_approval";
            const hasRoutingChange = hasSavedLineRoutingChange({
                previousProductId: String(oldLineItem.productId),
                submittedProductId: updateData.productId === undefined ? undefined : String(updateData.productId),
                previous: {
                    design: Boolean((oldLineItem as any).requiresDesign),
                    prepress: Boolean((oldLineItem as any).requiresPrepress),
                    proof: Boolean((oldLineItem as any).requiresProofApproval),
                },
                submitted: {
                    design: requestedRequiresDesign,
                    prepress: requestedRequiresPrepress,
                    proof: requestedRequiresProofApproval,
                },
            });
            let requestUnstartedPrepress = false;
            let retireUnstartedPrepress = false;
            let proofApprovalManualOverride = false;
            let routingTargetState: ReturnType<typeof getInitialWorkflowState> | null = null;

            if (hasRoutingChange) {
                if (!canEditLineItemRouting({
                    workflowState: (oldLineItem as any).workflowState,
                    hasActiveJob: Boolean(activeJob),
                    hasHistoricalDependencies: historicalDependencyTypes.length > 0,
                })) {
                    throw completedLineItemReplacementRequiredError({
                        lineItemId,
                        historicalDependencyTypes,
                        activeJob,
                    });
                }

                const routing = await resolveEffectiveLineItemRouting({
                    organizationId,
                    productId: String(updateData.productId ?? oldLineItem.productId),
                    requestedRequiresDesign: typeof requestedRequiresDesign === "boolean" ? requestedRequiresDesign : Boolean((oldLineItem as any).requiresDesign),
                    requestedRequiresPrepress: typeof requestedRequiresPrepress === "boolean" ? requestedRequiresPrepress : Boolean((oldLineItem as any).requiresPrepress),
                    requestedRequiresProofApproval: typeof requestedRequiresProofApproval === "boolean" ? requestedRequiresProofApproval : Boolean((oldLineItem as any).requiresProofApproval),
                    explicitStaffProofRequest: requestedRequiresProofApproval === true || (requestedRequiresProofApproval === undefined && Boolean(oldLineItem.requiresProofApproval)),
                });
                if (typeof requestedRequiresProofApproval === "boolean" && routing.requiresProofApproval !== requestedRequiresProofApproval) {
                    throw Object.assign(new Error("Proof approval cannot be changed because this organization requires it for the selected product."), { statusCode: 409, code: "ROUTING_PROOF_POLICY_CONFLICT" });
                }
                proofApprovalManualOverride =
                    routing.proofApprovalManualOverride &&
                    (Boolean((oldLineItem as any).requiresProofApproval) || productIdChanged);

                const snapshotRequiresDesign = Boolean((oldLineItem as any).requiresDesignSnapshot);
                updateData.needsDesignOverride = routing.requiresDesign === snapshotRequiresDesign
                    ? null
                    : routing.requiresDesign;

                updateData.requiresDesign = routing.requiresDesign;
                updateData.requiresProofApproval = routing.requiresProofApproval;
                updateData.requiresPrepress = routing.requiresPrepress;
                routingTargetState = routing.workflowState;
                if ((oldLineItem as any).productionBypassed) {
                    throw Object.assign(new Error("Production is marked No Production Required for this line. Restore that decision before changing routing requirements."), {
                        statusCode: 409, code: "PRODUCTION_BYPASS_ROUTING_CONFLICT",
                    });
                }
                retireUnstartedPrepress = requestedRequiresPrepress === false && Boolean(oldLineItem.requiresPrepress)
                    && activeJob?.stationKey === "prepress"
                    && routing.requiresDesign === Boolean(oldLineItem.requiresDesign)
                    && routing.requiresProofApproval === Boolean(oldLineItem.requiresProofApproval)
                    && !productIdChanged && !routing.requiresPrepress;
                if (requestedRequiresPrepress === false && oldLineItem.requiresPrepress && activeJob && !retireUnstartedPrepress) {
                    throw Object.assign(new Error("Resolve the existing stage before removing Prepress or changing other routing requirements together."), { statusCode: 409, code: "PREPRESS_WITHDRAWAL_BLOCKED" });
                }
                const conflict = savedLineRequirementConflict({
                    previous: {
                        design: Boolean((oldLineItem as any).requiresDesign),
                        prepress: Boolean((oldLineItem as any).requiresPrepress),
                        proof: Boolean((oldLineItem as any).requiresProofApproval),
                    },
                    next: {
                        design: routing.requiresDesign,
                        prepress: routing.requiresPrepress,
                        proof: routing.requiresProofApproval,
                    },
                    activeStation: activeJob?.stationKey ?? null,
                });
                requestUnstartedPrepress = Boolean(activeJob && ["roll", "wide_roll", "flatbed"].includes(activeJob.stationKey)
                    && !["prepress", "design", "proof", "proofing"].includes(activeJob.stepKey)
                    && requestedRequiresPrepress === true && !oldLineItem.requiresPrepress && !productIdChanged
                    && routing.requiresDesign === Boolean(oldLineItem.requiresDesign)
                    && routing.requiresProofApproval === Boolean(oldLineItem.requiresProofApproval));
                if (conflict && !retireUnstartedPrepress && !requestUnstartedPrepress) throw Object.assign(new Error(conflict), { statusCode: 409, code: "ROUTING_RETURN_REQUIRED" });
            }

            if (isActiveOperationalEdit && submittedFields.length > 0) {
                const currentSpecs = updateData.specsJson && typeof updateData.specsJson === "object" && !Array.isArray(updateData.specsJson)
                    ? updateData.specsJson
                    : ((oldLineItem as any).specsJson && typeof (oldLineItem as any).specsJson === "object" && !Array.isArray((oldLineItem as any).specsJson)
                        ? (oldLineItem as any).specsJson
                        : {});
                updateData.specsJson = {
                    ...currentSpecs,
                    flags: {
                        ...((currentSpecs as any).flags || {}),
                        production_change_warning: {
                            at: new Date().toISOString(),
                            actorUserId: userId,
                            changedFields: submittedFields,
                            workflowState: oldLineItemWorkflowState,
                            productionJobId: activeJob?.id ?? null,
                        },
                    },
                };
            }

            // Server-authoritative: detect actual pricing-driver changes, not merely
            // full edit-form payloads that repeat persisted product/dimension/options.
            const pricingFieldsChanged = haveLineItemPricingDriversChanged({
                existingLineItem: oldLineItem as any,
                incomingUpdate: updateData as any,
                pbv2ExplicitSelections,
            });
            const overrideFieldsChanged =
                ['overridePriceCents','priceOverride','priceOverrideMode','priceOverrideValueCents','priceOverrideValuePercent'].some(key=>Object.hasOwn(body,key));

            if (isCompletedLineItem && pricingFieldsChanged && historicalDependencyTypes.length > 0) {
                throw completedLineItemReplacementRequiredError({
                    lineItemId,
                    historicalDependencyTypes,
                    activeJob,
                });
            }

            if (!pricingFieldsChanged && !overrideFieldsChanged) {
                delete (updateData as any).unitPrice;
                delete (updateData as any).totalPrice;
                delete (updateData as any).overridePriceCents;
            }

            let latestBaseCalculatedTotalCents: number | null = null;
            if (pricingFieldsChanged) {
                // Reprice using PricingService
                const { priceLineItem, loadPricingTreeForProduct } = await import("../services/pricing/PricingService");
                const pricingProductId = String(updateData.productId ?? oldLineItem.productId);
                const productForMeasurement = await storage.getProductById(organizationId, pricingProductId);
                if (!productForMeasurement) throw new StaffOperationError(404,'Product not found');
                const productTree = await loadPricingTreeForProduct(organizationId, productForMeasurement);
                const explicitOptions = pbv2ExplicitSelections !== undefined || updateData.selectedOptions !== undefined || updateData.optionSelectionsJson !== undefined;
                const effectivePbv2Selections = pbv2ExplicitSelections ?? updateData.optionSelectionsJson?.selected
                    ?? (updateData.selectedOptions !== undefined || updateData.optionSelectionsJson != null
                        ? resolveSavedLineItemOptionSelections({ optionSelectionsJson: updateData.optionSelectionsJson, selectedOptions: updateData.selectedOptions },
                            productTree.treeJson, { includeDefaults: false }).selected
                        : configurationReplaced || updateData.optionSelectionsJson === null
                            ? {}
                            : oldLineItem.optionSelectionsJson?.selected
                                ?? resolveSavedLineItemOptionSelections(oldLineItem, productTree.treeJson, { includeDefaults: false }).selected);
                const { pricingDimensions, physicalDimensions } = resolveProductMeasurement(
                    productForMeasurement, productTree.treeJson,
                    updateData.width !== undefined ? updateData.width : productIdChanged ? undefined : oldLineItem.width,
                    updateData.height !== undefined ? updateData.height : productIdChanged ? undefined : oldLineItem.height,
                );
                if (!Number.isFinite(pricingDimensions.widthIn) || pricingDimensions.widthIn <= 0 || !Number.isFinite(pricingDimensions.heightIn) || pricingDimensions.heightIn <= 0) {
                    throw new StaffOperationError(400,'width and height must be positive for this product');
                }
                updateData.width = physicalDimensions.widthIn;
                updateData.height = physicalDimensions.heightIn;
                
                const pricingResult = await priceLineItem({
                    organizationId,
                    productId: pricingProductId,
                    quantity: updateData.quantity !== undefined ? Number(updateData.quantity) : oldLineItem.quantity,
                    widthIn: pricingDimensions.widthIn,
                    heightIn: pricingDimensions.heightIn,
                    pbv2ExplicitSelections: effectivePbv2Selections,
                    pbv2TreeVersionIdOverride: productTree.id,
                });

                // Structured logging for PBV2 repricing
                console.log(`[PBV2_PRICE_PERSIST] orderId=${oldLineItem.orderId} lineItemId=${lineItemId} treeVersionId=${pricingResult.pbv2TreeVersionId} totalCents=${pricingResult.lineTotalCents} pricedAt=${new Date().toISOString()}`);

                // Set server-authoritative PBV2 fields
                updateData.pbv2TreeVersionId = pricingResult.pbv2TreeVersionId;
                updateData.pbv2SnapshotJson = pricingResult.pbv2SnapshotJson as any;
                if (pricingResult.pbv2TreeVersionId) {
                    updateData.optionSelectionsJson = {
                        schemaVersion: 2,
                        selected: pricingResult.pbv2SnapshotJson.selections || {},
                        resolved: {
                            visibleNodeIds: pricingResult.pbv2SnapshotJson.visibleNodeIds || [],
                        },
                    };
                }
                updateData.selectedOptions = pricingResult.pbv2SnapshotJson.selectedOptions || [];
                if (configurationReplaced || explicitOptions) {
                    // Historical specs are fallback evidence for old lines. Once
                    // selections are submitted, old fallbacks cannot restore a clear.
                    const specs = { ...(updateData.specsJson ?? oldLineItem.specsJson ?? {}) };
                    if ('selectedOptions' in specs) specs.selectedOptions = updateData.selectedOptions;
                    if (specs.initialDraft && typeof specs.initialDraft === 'object') {
                        const { optionSelectionsJson: _oldSelections, ...rest } = specs.initialDraft;
                        specs.initialDraft = rest;
                    }
                    updateData.specsJson = specs;
                }
                updateData.pricedAt = new Date();
                latestBaseCalculatedTotalCents = pricingResult.lineTotalCents;
            }

            if (pricingFieldsChanged || overrideFieldsChanged) {
                const previousSpecs = (oldLineItem as any).specsJson && typeof (oldLineItem as any).specsJson === "object"
                    ? (oldLineItem as any).specsJson
                    : {};
                const baseCalculatedTotalCents = latestBaseCalculatedTotalCents
                    ?? getPersistedBaseCalculatedTotalCents(oldLineItem as any);
                const quantityForPricing = Number(updateData.quantity ?? oldLineItem.quantity);
                const effectivePricing = resolvePersistedLineItemPricing({
                    baseCalculatedTotalCents,
                    quantity: quantityForPricing,
                    body: overrideFieldsChanged ? body : undefined,
                    specsJson: overrideFieldsChanged ? updateData.specsJson : previousSpecs,
                    legacyOverridePriceCents: overrideFieldsChanged
                        ? body.overridePriceCents
                        : (oldLineItem as any).overridePriceCents,
                });

                updateData.specsJson = mergePricingIntoSpecsJson({
                    specsJson: updateData.specsJson ?? previousSpecs,
                    pricing: effectivePricing,
                });
                updateData.overridePriceCents = effectivePricing.hasPriceOverride ? effectivePricing.effectiveTotalCents : null;
                updateData.overrideAt = effectivePricing.hasPriceOverride
                    ? ((oldLineItem as any).overrideAt ?? new Date())
                    : null;
                updateData.overrideByUserId = effectivePricing.hasPriceOverride
                    ? ((oldLineItem as any).overrideByUserId ?? userId ?? null)
                    : null;
                updateData.unitPrice = (effectivePricing.effectiveUnitPriceCents / 100).toFixed(2);
                updateData.totalPrice = (effectivePricing.effectiveTotalCents / 100).toFixed(2);
            }

            // The line write and financial fan-out are one commercial
            // boundary.  Do not let the browser, a refresh, or a later PDF/QB
            // action repair an Invoice after an Order edit has committed.
            return {organizationId,userId,lineItemId,updateData,customTitle,expectedUpdatedAt,ownership,oldLineItem,activeJob,isActiveOperationalEdit,isCompletedLineItem,historicalDependencyTypes,submittedFields,hasRoutingChange,shouldReconcileProofGateRemoval,retireUnstartedPrepress,routingTargetState,requestUnstartedPrepress,proofApprovalManualOverride,oldLineItemWorkflowState,productIdChanged};
    }
    type PreparedLineEdit=Awaited<ReturnType<typeof prepareLineEdit>>;
    async function writeLineEdit(tx:StaffOperationTransaction,plan:PreparedLineEdit,userName:string|null){
        const {organizationId,userId,lineItemId,updateData,customTitle,expectedUpdatedAt,oldLineItem,activeJob,hasRoutingChange,shouldReconcileProofGateRemoval,retireUnstartedPrepress,routingTargetState,requestUnstartedPrepress,proofApprovalManualOverride,oldLineItemWorkflowState}=plan;
                let prepressReturnWorkflow: Awaited<ReturnType<typeof canonicalPrepressOperations.requestUnstartedLineInTransaction>> | undefined;
                let withdrawalWorkflow: Awaited<ReturnType<typeof transitionLineItemWorkflowState>> | undefined;
                if (hasRoutingChange || expectedUpdatedAt) {
                    await lockWorkflowLines(tx, organizationId, [lineItemId]);
                    const [current] = await tx.select({ updatedAt: orderLineItems.updatedAt }).from(orderLineItems)
                        .where(eq(orderLineItems.id, lineItemId)).limit(1).for("update");
                    const currentOwner = await findActiveJobForLineItem(tx, { organizationId, lineItemId });
                    if (!current || current.updatedAt.getTime() !== new Date((oldLineItem as any).updatedAt).getTime()
                        || (expectedUpdatedAt && current.updatedAt.getTime() !== new Date(expectedUpdatedAt).getTime())
                        || currentOwner?.id !== activeJob?.id) {
                        throw Object.assign(new Error("This line or its production owner changed. Refresh the Order and review the current routing before saving."), {
                            statusCode: 409, code: "ROUTING_STALE_STATE",
                        });
                    }
                }
                // Merge a title-only patch against the stored JSON in the line write.
                // Other editor metadata and price snapshots can change independently.
                if (customTitle !== undefined) {
                    const specs = updateData.specsJson === undefined
                        ? sql`coalesce(${orderLineItems.specsJson}, '{}'::jsonb)`
                        : sql`${JSON.stringify(updateData.specsJson ?? {})}::jsonb`;
                    updateData.specsJson = customTitle
                        ? sql`jsonb_set(${specs}, '{customTitle}', to_jsonb(${customTitle}::text))`
                        : sql`(${specs} - 'customTitle')`;
                }
                // Keep the optimistic version distinct even when two saves occur in one millisecond.
                const returnCurrentLine = async () => {
                    if (hasRoutingChange || expectedUpdatedAt) {
                        await tx.update(orderLineItems).set({
                            updatedAt: new Date(Math.max(Date.now(), new Date(oldLineItem.updatedAt).getTime() + 1)),
                        }).where(eq(orderLineItems.id, lineItemId));
                    }
                    const [current] = await tx.select().from(orderLineItems).where(eq(orderLineItems.id, lineItemId)).limit(1);
                    if (!current) throw new Error("Order line item not found after save");
                    recordOperationalDependency({ organizationId, entityId: lineItemId, origin: 'staff',
                        dependencies: lineWorkflowOperationalDependencies({ ...oldLineItem, lifecycleStatus: oldLineItem.status },
                            { ...current, lifecycleStatus: current.status }) });
                    return { ...current, ...(withdrawalWorkflow ? { withdrawalWorkflow } : {}), ...(prepressReturnWorkflow ? { prepressReturnWorkflow } : {}) };
                };
                if (shouldReconcileProofGateRemoval) {
                    await tx
                        .update(orderLineItems)
                        .set({ ...updateData, updatedAt: new Date() })
                        .where(eq(orderLineItems.id, lineItemId));
                    await reconcileLineItemProofGateRelease(tx, {
                        organizationId,
                        lineItemId,
                        actorUserId: userId ?? null,
                        source: "order_line_item_edit:proof_requirement_removed",
                    });
                    const [reconciled] = await tx
                        .select()
                    .from(orderLineItems)
                    .where(eq(orderLineItems.id, lineItemId))
                    .limit(1);
                    if (!reconciled) throw new Error("Order line item not found after proof-gate reconciliation");
                    await recalculateEditableOrderFinancialsInTransaction(tx, {
                        organizationId,
                        orderId: String(reconciled.orderId),
                        actorUserId: userId ?? null,
                    });
                    await recomputeOrderBillingStatus({ organizationId, orderId: String(reconciled.orderId), executor: tx });
                    return returnCurrentLine();
                }
                if (retireUnstartedPrepress && routingTargetState) {
                    withdrawalWorkflow = await transitionLineItemWorkflowState(tx, {
                        organizationId, lineItemId, toState: routingTargetState, actorUserId: userId,
                        retireUnstartedPrepress: true,
                        note: "Unstarted Prepress requirement removed.",
                        metadata: { source: "saved_order_line_requirements", outcome: "withdrawn" },
                    });
                }
                await new OrdersRepository(tx).updateOrderLineItem(lineItemId, updateData);
                if (requestUnstartedPrepress) {
                    if (!userId || !activeJob) throw Object.assign(new Error("An authorized employee and current production owner are required."), { statusCode: 403 });
                    prepressReturnWorkflow = await canonicalPrepressOperations.requestUnstartedLineInTransaction(tx, {
                        organizationId, actorUserId: userId, lineItemId, expectedOwnerJobId: activeJob.id,
                    });
                }
                if (hasRoutingChange && !activeJob && routingTargetState) {
                    const executor = tx as unknown as typeof db;
                    const [eligibility] = await new FulfillmentDashboardRepo(executor).listLineEligibility(organizationId, { lineItemIds: [lineItemId] }, executor);
                    if (!eligibility || eligibility.projection.fulfilledQuantity > 0 || eligibility.projection.administrativelyReconciledQuantity > 0) {
                        throw Object.assign(new Error("Fulfilled or administratively resolved quantities require the existing reversal or replacement workflow before changing routing."), {
                            statusCode: 409, code: "ROUTING_FULFILLMENT_BOUNDARY",
                        });
                    }
                    const existingJobs = await tx.select({ id: productionJobs.id }).from(productionJobs)
                        .where(and(eq(productionJobs.organizationId, organizationId), eq(productionJobs.lineItemId, lineItemId))).limit(1);
                    if (existingJobs.length) {
                        throw Object.assign(new Error("This line has production history. Use the existing return or replacement workflow to change its active stage."), {
                            statusCode: 409, code: "ROUTING_HISTORY_REQUIRES_RECOVERY",
                        });
                    }
                    if (oldLineItemWorkflowState !== "new" && oldLineItemWorkflowState !== routingTargetState) {
                        // An ownerless, never-routed saved line still carries its initial
                        // planned state. Rebase only that plan before the canonical transition
                        // creates the required owner; no completed work is rewritten.
                        await tx.update(orderLineItems).set({ workflowState: "new", status: "new", updatedAt: new Date() })
                            .where(eq(orderLineItems.id, lineItemId));
                    }
                    await transitionLineItemWorkflowState(tx, {
                        organizationId, lineItemId, toState: routingTargetState,
                        actorUserId: userId,
                        note: "Saved Order line routing requirements updated.",
                        metadata: { source: "saved_order_line_requirements" },
                    });
                }
                const [authoritativeLine] = await tx.select().from(orderLineItems)
                    .where(eq(orderLineItems.id, lineItemId)).limit(1);
                if (!authoritativeLine) throw new Error("Order line item not found after routing reconciliation");
                if (proofApprovalManualOverride) {
                    await createProofApprovalManualOverrideAuditLog({
                        organizationId,
                        userId,
                        userName,
                        entityType: "order_line_item",
                        entityId: String(authoritativeLine.id),
                        entityName: authoritativeLine.description ?? null,
                        executor: tx,
                    });
                }
                if (hasRoutingChange && userId) {
                    await autoSyncCanonicalProofForLineItem(tx, {
                        organizationId, lineItemId, actorUserId: userId,
                        reason: "line_item_saved",
                    });
                }
                await recalculateEditableOrderFinancialsInTransaction(tx, {
                    organizationId,
                    orderId: String(authoritativeLine.orderId),
                    actorUserId: userId ?? null,
                });
                await recomputeOrderBillingStatus({ organizationId, orderId: String(authoritativeLine.orderId), executor: tx });
                return returnCurrentLine();
    }
    async function finishLineEdit(plan:PreparedLineEdit,lineItem:Awaited<ReturnType<typeof writeLineEdit>>,userName:string|null){
            const {organizationId,userId,lineItemId,updateData,oldLineItem,hasRoutingChange,isActiveOperationalEdit,isCompletedLineItem,historicalDependencyTypes,submittedFields,oldLineItemWorkflowState,activeJob,productIdChanged}=plan;
            const quantityChanged =
                updateData.quantity !== undefined &&
                Number((oldLineItem as any).quantity) !== Number((lineItem as any).quantity);
            const finalArtworkSynchronization = quantityChanged
                ? await synchronizeFinalArtworkForLineQuantityChange({
                    organizationId,
                    lineItemId,
                    previousLineQuantity: (oldLineItem as any).quantity,
                    actorUserId: userId ?? null,
                    actorName:userName,
                })
                : null;

            const proofInputsChanged = (["description", "width", "height", "quantity", "specsJson", "optionSelectionsJson", "selectedOptions"] as const)
                .some(field => updateData[field] !== undefined && workflowRevision([updateData[field]]) !== workflowRevision([(oldLineItem as any)[field]]));
            if (userId && !hasRoutingChange && proofInputsChanged) {
                try {
                    await withOperationalEventScope(() => db.transaction((tx) => autoSyncCanonicalProofForLineItem(tx, {
                        organizationId,
                        lineItemId,
                        actorUserId: userId,
                        reason: 'line_item_saved',
                    })));
                } catch (proofSyncError) {
                    console.error('[AutoProofSync:LINE_ITEM_UPDATE] Failed (non-fatal):', proofSyncError);
                }
            }

            // NOTE: PBV2 is recomputed explicitly via /pbv2/recompute.
            // Do not silently overwrite persisted snapshots/components during general edits.
            const finalLineItem = lineItem as any;

            if (oldLineItem && updateData.status !== undefined && oldLineItem.status !== updateData.status && userId) {
                await storage.createOrderAuditLog({
                    orderId: (finalLineItem ?? lineItem).orderId,
                    userId,
                    userName,
                    actionType: 'line_item_status_change',
                    fromStatus: null,
                    toStatus: null,
                    note: null,
                    metadata: { lineItemId: lineItem.id, oldStatus: oldLineItem.status, newStatus: updateData.status },
                });
            }

            if (oldLineItem && userId && isActiveOperationalEdit && submittedFields.length > 0) {
                const stableValue = (value: any): any => {
                    if (value instanceof Date) return value.toISOString();
                    if (value === undefined) return null;
                    return value;
                };
                const valuesEqual = (a: any, b: any): boolean => {
                    try {
                        return JSON.stringify(stableValue(a)) === JSON.stringify(stableValue(b));
                    } catch {
                        return String(a ?? "") === String(b ?? "");
                    }
                };

                const savedLineItem = (finalLineItem ?? lineItem) as any;
                const changedFields = submittedFields.filter((field) =>
                    !valuesEqual((oldLineItem as any)[field], savedLineItem[field])
                );

                if (changedFields.length > 0) {
                    const previousValues = Object.fromEntries(changedFields.map((field) => [field, stableValue((oldLineItem as any)[field])]));
                    const newValues = Object.fromEntries(changedFields.map((field) => [field, stableValue(savedLineItem[field])]));

                    await storage.createOrderAuditLog({
                        orderId: lineItem.orderId,
                        orderLineItemId: lineItem.id,
                        userId,
                        userName,
                        actionType: 'line_item.active_work_changed',
                        fromStatus: oldLineItemWorkflowState,
                        toStatus: String(savedLineItem.workflowState || oldLineItemWorkflowState),
                        note: 'Active production/prepress line item edited; operator review may be required.',
                        metadata: {
                            eventType: 'line_item.active_work_changed',
                            orderId: lineItem.orderId,
                            lineItemId: lineItem.id,
                            actorUserId: userId,
                            changedFields,
                            previousValues,
                            newValues,
                            workflowState: oldLineItemWorkflowState,
                            productionJobId: activeJob?.id ?? null,
                            productionJobStatus: activeJob?.status ?? null,
                            warning: 'This line item is already in production/prepress. Changes may require rework, updated files, or operator review.',
                            createdAt: new Date().toISOString(),
                        },
                    });
                }
            }

            // Structured timeline events (v1)
            if (oldLineItem && userId) {
                const nowIso = new Date().toISOString();

                const toNullableString = (v: any): string | null => {
                    if (v == null) return null;
                    const s = String(v);
                    const t = s.trim();
                    return t.length > 0 ? t : null;
                };

                const toMoneyCents = (v: any): number | null => {
                    const n = typeof v === 'number' ? v : Number(String(v ?? '').trim());
                    if (!Number.isFinite(n)) return null;
                    return Math.round(n * 100);
                };

                const specsOverrideEnabled = (li: any): boolean => {
                    const s = li?.specsJson;
                    if (!s || typeof s !== 'object') return false;
                    const po = (s as any).priceOverride;
                    if (!po || typeof po !== 'object') return false;
                    if (typeof (po as any).mode === 'string') return (po as any).mode === 'total' || (po as any).mode === 'unit';
                    return true;
                };

                const shortValue = (v: any): string | null => {
                    if (v == null) return null;
                    if (typeof v === 'boolean') return v ? 'true' : 'false';
                    if (typeof v === 'number') return Number.isFinite(v) ? String(v) : null;
                    if (typeof v === 'string') {
                        const t = v.replace(/\s+/g, ' ').trim();
                        if (!t) return null;
                        return t.length > 60 ? `${t.slice(0, 59)}…` : t;
                    }
                    try {
                        const t = JSON.stringify(v);
                        return t.length > 60 ? `${t.slice(0, 59)}…` : t;
                    } catch {
                        return null;
                    }
                };

                const displayLabel = toNullableString(((finalLineItem ?? lineItem) as any).description) || 'Line item';
                const diffs: Array<{ fieldKey: string; fromValue: any; toValue: any; metadata?: any }> = [];

                // Line item field whitelist
                {
                    const from = toNullableString((oldLineItem as any).description) ?? '';
                    const to = toNullableString(((finalLineItem ?? lineItem) as any).description) ?? '';
                    if (from !== to) diffs.push({ fieldKey: 'description', fromValue: from, toValue: to });
                }
                {
                    const from = Number((oldLineItem as any).quantity);
                    const to = Number((lineItem as any).quantity);
                    if (Number.isFinite(from) && Number.isFinite(to) && from !== to) diffs.push({ fieldKey: 'quantity', fromValue: from, toValue: to });
                }
                {
                    const from = toMoneyCents((oldLineItem as any).unitPrice);
                    const to = toMoneyCents((lineItem as any).unitPrice);
                    if (from != null && to != null && from !== to) diffs.push({ fieldKey: 'unitPriceCents', fromValue: from, toValue: to });
                }
                {
                    const from = toMoneyCents((oldLineItem as any).totalPrice);
                    const to = toMoneyCents((lineItem as any).totalPrice);
                    if (from != null && to != null && from !== to) diffs.push({ fieldKey: 'totalPriceCents', fromValue: from, toValue: to });
                }
                {
                    const from = toNullableString((oldLineItem as any).status);
                    const to = toNullableString((lineItem as any).status);
                    if (from !== to) diffs.push({ fieldKey: 'status', fromValue: from, toValue: to });
                }
                {
                    const from = specsOverrideEnabled(oldLineItem as any);
                    const to = specsOverrideEnabled(lineItem as any);
                    if (from !== to) diffs.push({ fieldKey: 'overrideEnabled', fromValue: from, toValue: to });
                }

                for (const d of diffs) {
                    await storage.createOrderAuditLog({
                        orderId: lineItem.orderId,
                        userId,
                        userName,
                        actionType: 'line_item.field_changed',
                        fromStatus: null,
                        toStatus: null,
                        note: null,
                        metadata: {
                            structuredEvent: {
                                eventType: 'line_item.field_changed',
                                entityType: 'line_item',
                                entityId: lineItem.id,
                                displayLabel,
                                fieldKey: d.fieldKey,
                                fromValue: d.fromValue,
                                toValue: d.toValue,
                                actorUserId: userId,
                                createdAt: nowIso,
                                metadata: {
                                    orderId: lineItem.orderId,
                                    lineItemId: lineItem.id,
                                    ...(d.metadata || {}),
                                },
                            },
                        },
                    });
                }

                if (isCompletedLineItem && diffs.length > 0) {
                    await storage.createOrderAuditLog({
                        orderId: lineItem.orderId,
                        orderLineItemId: lineItem.id,
                        userId,
                        userName,
                        actionType: 'line_item.corrected_after_completion',
                        fromStatus: oldLineItemWorkflowState,
                        toStatus: String((lineItem as any).workflowState || oldLineItemWorkflowState),
                        note: 'A completed line item received an audited commercial correction.',
                        metadata: {
                            eventType: 'line_item.corrected_after_completion',
                            lineItemId: lineItem.id,
                            changedFields: diffs.map((d) => d.fieldKey),
                            historicalDependencyTypes,
                            createdAt: nowIso,
                        },
                    });
                }
            }

            // Auto-schedule production job when productId changes and new product type has sendToProductionDefault=true.
            // Guard: only fires when productId is explicitly changed by this edit.
            // Fail-soft: scheduling failure does not block the line item update response.
            if (productIdChanged && !isActiveOperationalEdit) {
                try {
                    const newProductId = String(updateData.productId);
                    const [ptRow] = await db
                        .select({
                            sendToProductionDefault: productTypes.sendToProductionDefault,
                            workflowIntent: products.workflowIntent,
                        })
                        .from(products)
                        .innerJoin(productTypes, eq(products.productTypeId, productTypes.id))
                        .where(eq(products.id, newProductId))
                        .limit(1);

                    if (ptRow?.workflowIntent !== "service_fee" && ptRow?.sendToProductionDefault === true && String((finalLineItem ?? lineItem).workflowState || "") === "ready_for_production") {
                        const { scheduleOrderLineItemsForProduction } = await import('../services/productionScheduling');
                        const { loadProductionLineItemStatusRulesForOrganization, appendEvent } = await import('../productionHelpers');
                        const scheduleResult = await scheduleOrderLineItemsForProduction({
                            organizationId,
                            orderId: String(lineItem.orderId),
                            lineItemIds: [lineItem.id],
                            loadRoutingRules: loadProductionLineItemStatusRulesForOrganization,
                            appendEvent,
                        });
                        if (process.env.NODE_ENV === 'development') {
                            console.log(`[AutoProductionSchedule:PATCH] lineItemId=${lineItem.id} newProductId=${newProductId} sendToProductionDefault=true → auto-scheduled:`, scheduleResult.data);
                        }
                    }
                } catch (autoScheduleErr: any) {
                    console.error('[AutoProductionSchedule:PATCH] Failed (non-fatal):', autoScheduleErr?.message ?? autoScheduleErr);
                }
            }

            return {
                ...enrichLineItemWithEffectivePricing((finalLineItem ?? lineItem) as any),
                finalArtworkSynchronization,
            };
    }
    const ordinaryEditable=z.object({description:z.string().max(2000).optional(),quantity:z.number().int().positive().max(1000000).optional(),width:z.number().positive().optional(),height:z.number().positive().optional(),expectedUpdatedAt:z.string().datetime().optional(),productId:z.string().min(1).max(128).optional(),requiresDesign:z.boolean().optional(),requiresPrepress:z.boolean().optional(),requiresProofApproval:z.boolean().optional()}).strict();
    const editInput=z.object({lineItemId:z.string().min(1),changes:ordinaryEditable}).strict();
    const cachedEdit=new WeakMap<StaffOperationTransaction,{key:string;plan:PreparedLineEdit}>();
    const editSavedLine=defineStaffProtected({id:'orders.editSavedLine',version:'1',description:'Edit ordinary saved line description, dimensions or quantity. Preserve completed-work boundaries.',input:editInput,available:actor=>hasAdminOrOwnerOperationalRole(actor.organizationRole),authorize:()=>{},authorizeReceipt:async(actor,input,tx)=>{await savedLineRevision(actor.organizationId,input.lineItemId,tx);},transports:[{method:'PATCH',path:'/api/order-line-items/:id'}],effects:['Save the reviewed line and financial changes, including eligible linked invoice','After commit, reconcile proof, synchronize final artwork for quantity changes, and append applicable timeline and active-work warnings'],
        async preview(actor,input,tx){if(!Object.keys(input.changes).some(k=>k!=='expectedUpdatedAt'))throw new StaffOperationError(400,'Specify a line edit');const plan=await prepareLineEdit(actor.organizationId,actor.userId,input.lineItemId,input.changes,tx);const {oldLineItem:line,updateData:u}=plan;
            const runner=tx??db;const {calculateEditableOrderFinancialSnapshot}=await import('../services/orders/orderTaxCalculationService');const rollup=await calculateEditableOrderFinancialSnapshot(runner,{organizationId:actor.organizationId,orderId:line.orderId,proposedLineTotal:{lineItemId:line.id,totalPrice:u.totalPrice??line.totalPrice,productId:u.productId??line.productId}});
            const attachments=await runner.select({id:orderAttachments.id,quantity:orderAttachments.productionQuantity}).from(orderAttachments).where(and(eq(orderAttachments.orderId,line.orderId),eq(orderAttachments.orderLineItemId,line.id))).orderBy(orderAttachments.id);
            const previous={description:line.description,quantity:line.quantity,width:line.width,height:line.height,total:line.totalPrice,productId:line.productId,requiresDesign:line.requiresDesign,requiresPrepress:line.requiresPrepress,requiresProofApproval:line.requiresProofApproval};
            const next={...previous,...Object.fromEntries(Object.keys(previous).filter(key=>u[key]!==undefined).map(key=>[key,u[key]])),total:u.totalPrice??line.totalPrice};
            const [product]=await runner.select({id:products.id,name:products.name,workflowIntent:products.workflowIntent,autoSchedule:productTypes.sendToProductionDefault}).from(products).leftJoin(productTypes,eq(productTypes.id,products.productTypeId)).where(and(eq(products.organizationId,actor.organizationId),eq(products.id,next.productId))).limit(1);
            const details={orderNumber:plan.ownership.orderNumber,orderId:line.orderId,lineItemId:line.id,previous,next,product:product?.name,tree:u.pbv2TreeVersionId??line.pbv2TreeVersionId,orderTotal:rollup?.total,orderTax:rollup?.totals.taxAmount,activeJob:plan.activeJob?.id??null,quantityArtwork:next.quantity!==previous.quantity?attachments:[],routing:{from:line.workflowState,target:plan.routingTargetState,requestPrepress:plan.requestUnstartedPrepress,retirePrepress:plan.retireUnstartedPrepress,removeProofGate:plan.shouldReconcileProofGateRemoval,manualProofOverrideAudit:plan.proofApprovalManualOverride,autoScheduleIfReady:!!(plan.productIdChanged&&!plan.isActiveOperationalEdit&&product?.workflowIntent!=='service_fee'&&product?.autoSchedule)}};
            if(tx)cachedEdit.set(tx,{key:JSON.stringify(input),plan});return {summary:`Edit ${line.description} on order ${details.orderNumber}`,details,revision:createHash('sha256').update(JSON.stringify([details,line.updatedAt])).digest('hex')};},
        async execute(actor,input,tx){const pin=cachedEdit.get(tx);cachedEdit.delete(tx);const plan=pin?.key===JSON.stringify(input)?pin.plan:await prepareLineEdit(actor.organizationId,actor.userId,input.lineItemId,input.changes,tx);const line=await writeLineEdit(tx,plan,actor.email??null);afterOperationalCommit(async()=>{await finishLineEdit(plan,line,actor.email??null);});return {orderId:line.orderId,lineItemId:line.id,quantity:line.quantity,width:line.width,height:line.height,total:line.totalPrice};}});
    staffOps.register(editSavedLine);

    app.post("/api/order-line-items/:id/pricing-preview", isAuthenticated, tenantContext, requireOrderLineItemAdminOrOwner, async (req: any, res) => {
        try {
            const actor = staffActorFromRequest(req);
            const input = linePricingPreviewInput.parse(req.body);
            const { oldLineItem, updateData } = await prepareLineEdit(actor.organizationId, actor.userId, req.params.id, input);
            const snapshot = projectOrderLineEditSnapshot(updateData.pbv2SnapshotJson ?? oldLineItem.pbv2SnapshotJson);
            const details = snapshot?.pbv2PricingSnapshot;
            return res.json({
                linePrice: Number(updateData.totalPrice ?? oldLineItem.totalPrice),
                pbv2SnapshotJson: snapshot && {
                    pricing: snapshot.pricing,
                    pbv2PricingSnapshot: details && { baseRateUsed: details.baseRateUsed, mediaFit: details.mediaFit, formulaDebug: details.formulaDebug },
                },
            });
        } catch (error) {
            if (error instanceof z.ZodError) return res.status(400).json({ message: fromZodError(error).message });
            if (error instanceof StaffOperationError) return res.status(error.status).json({ message: error.message, code: (error as any).code });
            const problem = error as { statusCode?: number; code?: string; message?: string; details?: unknown[] };
            if (problem.statusCode || problem.code?.startsWith('PBV2_')) {
                return res.status(problem.statusCode ?? 422).json({ message: problem.message, code: problem.code, details: problem.details });
            }
            return res.status(500).json({ message: "Failed to calculate line pricing." });
        }
    });

    app.patch("/api/order-line-items/:id",isAuthenticated,tenantContext,requireOrderLineItemAdminOrOwner,async(req:any,res)=>{
        try{const actor=staffActorFromRequest(req),name=[req.user.firstName,req.user.lastName].filter(Boolean).join(' ')||actor.email||null;
            const {plan,line}=await withOperationalEventScope(()=>db.transaction(async tx=>{const plan=await prepareLineEdit(actor.organizationId,actor.userId,req.params.id,req.body,tx);return {plan,line:await writeLineEdit(tx,plan,name)};}));
            const saved = await finishLineEdit(plan, line, name);
            if (req.query.view !== 'line-editor') return res.json(saved);
            return res.json(projectLineEditorSave(saved));
        } catch (error) {
            if(error instanceof StaffOperationError)return res.status(error.status).json({message:error.message,code:(error as any).code});
            if (error instanceof z.ZodError) return res.status(400).json({ message: fromZodError(error).message });
            if ((error as any)?.code === 'PBV2_FORMULA_ERROR') {
                return res.status(422).json({
                    message: (error as any).message,
                    code: 'PBV2_FORMULA_ERROR',
                    details: (error as any).details ?? [],
                    debug: (error as any).debug,
                });
            }
            if ((error as any)?.statusCode) return res.status((error as any).statusCode).json({ message: (error as any).message, code: (error as any).code, details: (error as any).details });
            res.status(500).json({ message: "Failed to update order line item" });
        }
    });

    // PBV2: Explicit recompute for an order line item. The financial snapshot
    // must use the same PricingService evaluator as quote and order creation;
    // accepted components remain unchanged.
    const nativeRecomputeFields=z.object({
                pbv2ExplicitSelections: (insertOrderLineItemSchema as any).shape.pbv2ExplicitSelections.optional(),
                pbv2Env: (insertOrderLineItemSchema as any).shape.pbv2Env.optional(),
            });
    const scalarChoice=z.union([z.string().max(4000),z.number().finite(),z.boolean(),z.array(z.string().max(256)).max(256)]);
    const recomputeInput=z.object({lineItemId:z.string().min(1),selections:boundedStaffDocument(z.record(z.union([scalarChoice,z.object({value:scalarChoice}).strict()]))).optional()}).strict();
    async function planRecompute(organizationId:string,lineItemId:string,explicitSelections:Record<string,unknown>,tx?:StaffOperationTransaction){
            // Environment extras were previously passed to a simplified adapter
            // which cannot evaluate matrices, Formula Library pricing, or the
            // Product pricing profile. Canonical pricing owns its inputs from
            // the persisted line instead of accepting an untrusted parallel env.

            const runner=tx??db;
            const query = runner
                .select({
                    id: orderLineItems.id,
                    orderId: orderLineItems.orderId,
                    orderNumber:orders.orderNumber,updatedAt:orderLineItems.updatedAt,
                    productId: orderLineItems.productId,
                    width: orderLineItems.width,
                    height: orderLineItems.height,
                    quantity: orderLineItems.quantity,
                    optionSelectionsJson: orderLineItems.optionSelectionsJson,
                    specsJson: orderLineItems.specsJson,
                    overridePriceCents: orderLineItems.overridePriceCents,
                    unitPrice: orderLineItems.unitPrice,
                    totalPrice: orderLineItems.totalPrice,
                    customerId: orders.customerId,
                })
                .from(orderLineItems)
                .innerJoin(orders, eq(orders.id, orderLineItems.orderId))
                .where(and(eq(orderLineItems.id, lineItemId), eq(orders.organizationId, organizationId)))
                .limit(1);

            const [li]=await(tx?query.for('update'):query);
            if(!li)throw new StaffOperationError(404,'Order line item not found');

            const { priceLineItem } = await import("../services/pricing/PricingService");
            const persistedSelections = (li as any).optionSelectionsJson?.selected;
            const effectiveSelections = Object.keys(explicitSelections).length > 0
                ? explicitSelections
                : (persistedSelections && typeof persistedSelections === "object" ? persistedSelections : {});
            const pricingResult = await priceLineItem({
                organizationId,
                productId: String((li as any).productId),
                quantity: Number((li as any).quantity),
                widthIn: numOrUndef((li as any).width),
                heightIn: numOrUndef((li as any).height),
                pbv2ExplicitSelections: effectiveSelections,
                // Explicit recompute is an intentional current-Product pricing
                // operation. Normal saved-order updates continue to reprice only
                // on established pricing-driver changes.
                pbv2TreeVersionIdOverride: undefined,
            }).catch((error: any) => {
                throw Object.assign(new Error(error?.message || "PBV2 recompute failed"), { statusCode: 400 });
            });
            const effectivePricing = resolvePersistedLineItemPricing({
                baseCalculatedTotalCents: pricingResult.lineTotalCents,
                quantity: Number((li as any).quantity),
                specsJson: (li as any).specsJson,
                legacyOverridePriceCents: (li as any).overridePriceCents,
            });
            const specsJson = mergePricingIntoSpecsJson({
                specsJson: (li as any).specsJson,
                pricing: effectivePricing,
            });

            // A PBV2 recompute changes customer economics.  Its persisted
            // line, Order rollup, live Invoice snapshot, and billing state
            // must either commit together or not at all.
            return {li,pricingResult,effectivePricing,specsJson};
    }
    const plannedRecompute=new WeakMap<StaffOperationTransaction,{key:string;plan:Awaited<ReturnType<typeof planRecompute>>}>();
    const recomputeLine=defineStaffProtected({id:'orders.recomputeLinePricing',version:'1',description:'Re-evaluate the saved line against its current product pricing tree.',input:recomputeInput,available:actor=>hasAdminOrOwnerOperationalRole(actor.organizationRole),authorize:()=>{},authorizeReceipt:async(actor,{lineItemId},tx)=>{await savedLineRevision(actor.organizationId,lineItemId,tx);},transports:[{method:'POST',path:'/api/order-line-items/:id/pbv2/recompute'}],effects:['Replace saved pricing snapshot, option selections and effective line price','Recalculate order totals and billing eligibility; synchronize its eligible invoice without changing accepted components'],
        async preview(actor,input,tx){const plan=await planRecompute(actor.organizationId,input.lineItemId,input.selections??{},tx);const {li,pricingResult,effectivePricing}=plan;
            const runner=tx??db;const {calculateEditableOrderFinancialSnapshot}=await import('../services/orders/orderTaxCalculationService');
            const rollup=await calculateEditableOrderFinancialSnapshot(runner,{organizationId:actor.organizationId,orderId:li.orderId,proposedLineTotal:{lineItemId:li.id,totalPrice:(effectivePricing.effectiveTotalCents/100).toFixed(2)}});
            const bills=await runner.select({id:invoices.id,status:invoices.status,total:invoices.total,version:invoices.invoiceVersion}).from(invoices).where(and(eq(invoices.organizationId,actor.organizationId),eq(invoices.orderId,li.orderId))).orderBy(invoices.id);
            const details={orderId:li.orderId,orderNumber:li.orderNumber,lineItemId:li.id,product:li.productId,tree:pricingResult.pbv2TreeVersionId,quantity:li.quantity,width:li.width,height:li.height,selections:pricingResult.pbv2SnapshotJson.selections??{},previous:li.totalPrice,nextCents:effectivePricing.effectiveTotalCents,orderTotal:rollup?.total,orderTax:rollup?.totals.taxAmount,invoices:bills};
            if(tx)plannedRecompute.set(tx,{key:JSON.stringify([actor.organizationId,input]),plan});return {summary:`Recompute line pricing on order ${li.orderNumber}`,details,revision:createHash('sha256').update(JSON.stringify([li.updatedAt,details])).digest('hex')};},
        async execute(actor,input,tx){const {organizationId}=actor,{lineItemId}=input;const pinned=plannedRecompute.get(tx);plannedRecompute.delete(tx);const {li,pricingResult,effectivePricing,specsJson}=pinned?.key===JSON.stringify([organizationId,input])?pinned.plan:await planRecompute(organizationId,lineItemId,input.selections??{},tx);
                const [line] = await tx
                    .update(orderLineItems)
                    .set({
                        pbv2TreeVersionId: pricingResult.pbv2TreeVersionId,
                        pbv2SnapshotJson: pricingResult.pbv2SnapshotJson as any,
                        optionSelectionsJson: { schemaVersion: 2, selected: pricingResult.pbv2SnapshotJson.selections || {} } as any,
                        selectedOptions: pricingResult.pbv2SnapshotJson.selectedOptions || [],
                        specsJson: specsJson as any,
                        overridePriceCents: effectivePricing.hasPriceOverride ? effectivePricing.effectiveTotalCents : null,
                        unitPrice: (effectivePricing.effectiveUnitPriceCents / 100).toFixed(2),
                        totalPrice: (effectivePricing.effectiveTotalCents / 100).toFixed(2),
                        updatedAt: new Date(),
                    })
                    .where(eq(orderLineItems.id, lineItemId))
                    .returning();
                if (!line) throw Object.assign(new Error("Order line item not found"), { statusCode: 404 });
                await recalculateEditableOrderFinancialsInTransaction(tx, {
                    organizationId,
                    orderId: String((li as any).orderId),
                     actorUserId: actor.userId,
                });
                await recomputeOrderBillingStatus({ organizationId, orderId: String((li as any).orderId), executor: tx });
            const components = await tx
                .select()
                .from(orderLineItemComponents)
                .where(and(
                    eq(orderLineItemComponents.organizationId, organizationId),
                    eq(orderLineItemComponents.orderLineItemId, lineItemId),
                    eq(orderLineItemComponents.status, 'ACCEPTED')
                ));

            return {...line,components};
        }});
    staffOps.register(recomputeLine);
    app.post("/api/order-line-items/:id/pbv2/recompute",isAuthenticated,tenantContext,isAdminOrOwner,async(req:any,res)=>{
        try{const actor=staffActorFromRequest(req),parsed=nativeRecomputeFields.parse(req.body);res.json(await withOperationalEventScope(()=>db.transaction(tx=>staffOps.execute(recomputeLine.id,actor,{lineItemId:req.params.id,selections:parsed.pbv2ExplicitSelections??{}},tx))));
        } catch (error) {
            if(error instanceof StaffOperationError)return res.status(error.status).json({message:error.message});
            if (error instanceof z.ZodError) return res.status(400).json({ message: fromZodError(error).message });
            if ((error as any)?.statusCode) return res.status((error as any).statusCode).json({ message: (error as any).message });
            res.status(500).json({ message: (error as any)?.message ?? "Failed to recompute PBV2" });
        }
    });

    // PBV2: Acknowledge staleness / keep existing snapshot (audit only)
    async function savedLineRevision(organizationId:string,lineItemId:string,tx?:StaffOperationTransaction){
            const query = (tx??db)
                .select({
                    id: orderLineItems.id,
                    orderId: orderLineItems.orderId,
                    number:orders.orderNumber,description:orderLineItems.description,version:orderLineItems.pbv2TreeVersionId,quantity:orderLineItems.quantity,width:orderLineItems.width,height:orderLineItems.height,total:orderLineItems.totalPrice,snapshot:orderLineItems.pbv2SnapshotJson,updatedAt:orderLineItems.updatedAt,
                })
                .from(orderLineItems)
                .innerJoin(orders, eq(orders.id, orderLineItems.orderId))
                .where(and(eq(orderLineItems.id, lineItemId), eq(orders.organizationId, organizationId)))
                .limit(1);

            const [li]=await(tx?query.for('update'):query);
            if(!li)throw new StaffOperationError(404,'Order line item not found');return li;
    }
    const componentInput=z.object({lineItemId:z.string().min(1)}).strict();
    const componentAccess={available:(actor:StaffOperationActor)=>hasAdminOrOwnerOperationalRole(actor.organizationRole),authorize:()=>{},
        authorizeReceipt:async(actor:StaffOperationActor,{lineItemId}:z.infer<typeof componentInput>,tx?:StaffOperationTransaction)=>{await savedLineRevision(actor.organizationId,lineItemId,tx);}};
    const keepLineSnapshot=defineStaffProtected({...componentAccess,id:'orders.keepLineSnapshot',version:'1',description:'Keep the existing line pricing snapshot and record the acknowledgement.',input:componentInput,transports:[{method:'POST',path:'/api/order-line-items/:id/pbv2/keep-existing'}],effects:['Add one order timeline acknowledgement; do not change the line, prices or component rows'],
        async preview(actor,{lineItemId},tx){const {snapshot,updatedAt,...details}=await savedLineRevision(actor.organizationId,lineItemId,tx);return {summary:`Keep saved pricing on ${details.description} (order ${details.number})`,details,revision:createHash('sha256').update(JSON.stringify([snapshot,updatedAt,details])).digest('hex')};},
        async execute(actor,{lineItemId},tx){const li=await savedLineRevision(actor.organizationId,lineItemId,tx);
            const [user]=await tx.select({first:users.firstName,last:users.lastName}).from(users).where(eq(users.id,actor.userId)).limit(1);
            await tx.insert(orderAuditLog).values({orderId:li.orderId,userId:actor.userId,userName:[user?.first,user?.last].filter(Boolean).join(' ')||actor.email,actionType:'line_item.pbv2.keep_existing',note:'PBV2 snapshot kept despite inputs change',metadata:{lineItemId}});return {success:true};}});
    staffOps.register(keepLineSnapshot);
    app.post('/api/order-line-items/:id/pbv2/keep-existing',isAuthenticated,tenantContext,isAdminOrOwner,async(req:any,res)=>{
        try {const actor=staffActorFromRequest(req);res.json(await db.transaction(tx=>staffOps.execute(keepLineSnapshot.id,actor,{lineItemId:req.params.id},tx)));
        } catch (error) {
            if(error instanceof StaffOperationError)return res.status(error.status).json({message:error.message});
            res.status(500).json({ message: (error as any)?.message ?? "Failed to keep PBV2 snapshot" });
        }
    });

    // PBV2: Apply updates (void outdated accepted components + accept new/revised proposals)
    async function componentReconciliation(organizationId:string,lineItemId:string,tx?:StaffOperationTransaction){
            const runner=tx??db;
            const query=runner
                .select({
                    lineItemId: orderLineItems.id,
                    orderId: orderLineItems.orderId,
                    orderNumber:orders.orderNumber,
                    productId: orderLineItems.productId,
                    width: orderLineItems.width,
                    height: orderLineItems.height,
                    quantity: orderLineItems.quantity,
                    pbv2SnapshotJson: orderLineItems.pbv2SnapshotJson,
                    pbv2TreeVersionId: orderLineItems.pbv2TreeVersionId,
                })
                .from(orderLineItems)
                .innerJoin(orders, eq(orders.id, orderLineItems.orderId))
                .where(and(eq(orderLineItems.id, lineItemId), eq(orders.organizationId, organizationId)))
                .limit(1);

            const [li]=await(tx?query.for('update'):query);
            if (!li) throw new StaffOperationError(404,'Order line item not found');

            const snapshot = li.pbv2SnapshotJson as any;
            if (!snapshot || typeof snapshot !== "object") {
                throw new StaffOperationError(400,'Order line item has no PBV2 snapshot; cannot apply updates.');
            }

            const snapshotTreeVersionId = String((snapshot as any).treeVersionId || li.pbv2TreeVersionId || "");
            if (!snapshotTreeVersionId) {
                throw new StaffOperationError(400,'Snapshot missing treeVersionId; cannot apply updates.');
            }

            // Ensure snapshot tree version exists and is not DRAFT.
            const [treeVersion] = await runner
                .select({ id: pbv2TreeVersions.id, status: pbv2TreeVersions.status })
                .from(pbv2TreeVersions)
                .where(and(eq(pbv2TreeVersions.organizationId, organizationId), eq(pbv2TreeVersions.id, snapshotTreeVersionId)))
                .limit(1);

            if (!treeVersion) throw new StaffOperationError(400,'PBV2 tree version not found');
            try {
                assertPbv2TreeVersionNotDraft(treeVersion.status, "accept");
            } catch (e: any) {
                throw new StaffOperationError(e?.statusCode??409,e?.message??'PBV2 DRAFT tree versions cannot be applied on orders');
            }

            // Hard block: snapshot must not be stale relative to current inputs (and current active tree version).
            const explicitSelections =
                (snapshot as any).explicitSelections && typeof (snapshot as any).explicitSelections === "object"
                    ? (snapshot as any).explicitSelections
                    : null;
            const envSnapshot =
                (snapshot as any).env && typeof (snapshot as any).env === "object" ? (snapshot as any).env : null;

            if (!explicitSelections || !envSnapshot) {
                const missing: string[] = [];
                if (!explicitSelections) missing.push("explicitSelections");
                if (!envSnapshot) missing.push("env");
                throw new StaffOperationError(400,`Snapshot missing inputs (${missing.join(', ')}); cannot apply updates.`);
            }

            const [productRow] = await runner
                .select({ pbv2ActiveTreeVersionId: products.pbv2ActiveTreeVersionId })
                .from(products)
                .where(and(eq(products.organizationId, organizationId), eq(products.id, String((li as any).productId))))
                .limit(1);

            const activeTreeVersionId = productRow?.pbv2ActiveTreeVersionId ? String(productRow.pbv2ActiveTreeVersionId) : "";

            const snapshotSig =
                typeof (snapshot as any).pbv2InputSignature === "string" && (snapshot as any).pbv2InputSignature.length
                    ? String((snapshot as any).pbv2InputSignature)
                    : await computePbv2InputSignature({
                        treeVersionId: snapshotTreeVersionId,
                        explicitSelections,
                        env: envSnapshot,
                    });

            const widthIn = numOrUndef((li as any).width);
            const heightIn = numOrUndef((li as any).height);
            const quantity = numOrUndef((li as any).quantity) ?? undefined;
            const computedEnv: Record<string, unknown> = {
                widthIn,
                heightIn,
                quantity,
                sqft: widthIn != null && heightIn != null ? (widthIn * heightIn) / 144 : undefined,
                perimeterIn: widthIn != null && heightIn != null ? 2 * (widthIn + heightIn) : undefined,
            };
            const envExtras = pickPbv2EnvExtras(envSnapshot as any);
            const envCurrent = Object.fromEntries(Object.entries({ ...computedEnv, ...envExtras }).filter(([,value])=>value!==undefined));

            const currentSig = await computePbv2InputSignature({
                treeVersionId: activeTreeVersionId || snapshotTreeVersionId,
                explicitSelections,
                env: envCurrent,
            });

            if (currentSig !== snapshotSig) {
                throw new StaffOperationError(409,'PBV2 snapshot is out of date; recompute PBV2 before applying updates.');
            }

            // Snapshot must contain proposals for deterministic reconciliation.
            if (!Array.isArray((snapshot as any).childItems)) {
                throw new StaffOperationError(400,'Snapshot missing PBV2 proposals; recompute PBV2 before applying updates.');
            }

            const snapshotProposals = toChildItemProposalsFromSnapshot(snapshot);
            const proposalsWithIndex = assignEffectIndexFallback(snapshotProposals as any)
                .filter((ci: any) => ci && typeof ci === "object" && typeof ci.sourceNodeId === "string" && Number.isFinite(Number(ci.effectIndex)))
                .map((ci: any) => ({
                    kind: ci.kind,
                    title: ci.title,
                    skuRef: ci.skuRef,
                    childProductId: ci.childProductId,
                    qty: Number(ci.qty),
                    unitPriceCents: ci.unitPriceCents,
                    amountCents: ci.amountCents,
                    invoiceVisibility: ci.invoiceVisibility,
                    sourceNodeId: String(ci.sourceNodeId),
                    effectIndex: Math.trunc(Number(ci.effectIndex)),
                }))
                // Treat non-positive qty as absent.
                .filter((p: any) => Number.isFinite(Number(p.qty)) && Number(p.qty) > 0);

            const acceptedQuery = runner
                .select()
                .from(orderLineItemComponents)
                .where(and(
                    eq(orderLineItemComponents.organizationId, organizationId),
                    eq(orderLineItemComponents.orderLineItemId, lineItemId),
                    eq(orderLineItemComponents.status, "ACCEPTED"),
                )).orderBy(orderLineItemComponents.id);
            const acceptedRows=await(tx?acceptedQuery.for('update'):acceptedQuery);
            const acceptedKeyed = acceptedRows
                .map((r: any) => {
                    const normalized = normalizePbv2DiffComponent({
                        pbv2SourceNodeId: r.pbv2SourceNodeId,
                        pbv2EffectIndex: r.pbv2EffectIndex,
                        kind: r.kind,
                        title: r.title,
                        skuRef: r.skuRef,
                        childProductId: r.childProductId,
                        qty: r.qty,
                        unitPriceCents: r.unitPriceCents,
                        amountCents: r.amountCents,
                        invoiceVisibility: r.invoiceVisibility,
                    });
                    return normalized ? { normalized, row: r } : null;
                })
                .filter(Boolean) as Array<{ normalized: any; row: any }>;

            const proposedKeyed = proposalsWithIndex
                .map((p: any) =>
                    normalizePbv2DiffComponent({
                        pbv2SourceNodeId: p.sourceNodeId,
                        pbv2EffectIndex: p.effectIndex,
                        kind: p.kind,
                        title: p.title,
                        skuRef: p.skuRef,
                        childProductId: p.childProductId,
                        qty: p.qty,
                        unitPriceCents: p.unitPriceCents,
                        amountCents: p.amountCents,
                        invoiceVisibility: p.invoiceVisibility,
                    }),
                )
                .filter(Boolean) as any[];

            const diff = pbv2DiffComponents(
                acceptedKeyed.map((x) => x.normalized),
                proposedKeyed,
            );

            const hasChanges = diff.added.length > 0 || diff.removed.length > 0 || diff.modified.length > 0;

            const acceptedRowByKey = new Map<string, any>();
            for (const { normalized, row } of acceptedKeyed) {
                acceptedRowByKey.set(`${normalized.key.pbv2SourceNodeId}::${normalized.key.pbv2EffectIndex}`, row);
            }

            const voidIds: string[] = [];
            for (const r of diff.removed) {
                const row = acceptedRowByKey.get(`${r.key.pbv2SourceNodeId}::${r.key.pbv2EffectIndex}`);
                if (row?.id) voidIds.push(String(row.id));
            }
            for (const m of diff.modified) {
                const row = acceptedRowByKey.get(`${m.key.pbv2SourceNodeId}::${m.key.pbv2EffectIndex}`);
                if (row?.id) voidIds.push(String(row.id));
            }

            const upsertTargets = [...diff.added.map((x) => x.key), ...diff.modified.map((m) => m.key)];
            const proposalByKey = new Map<string, any>();
            for (const p of proposalsWithIndex) {
                proposalByKey.set(`${p.sourceNodeId}::${p.effectIndex}`, p);
            }

            return {li,currentSig,snapshotTreeVersionId,hasChanges,diff,acceptedRows,voidIds,upsertTargets,proposalByKey};
    }
    const applyComponents=defineStaffProtected({...componentAccess,id:'orders.applyLineComponents',version:'1',description:'Reconcile accepted components against the current saved line proposal.',input:componentInput,transports:[{method:'POST',path:'/api/order-line-items/:id/pbv2/apply'}],effects:['Void removed or replaced component records and accept the exact additions and replacements; do not reprice the order'],
        async preview(actor,{lineItemId},tx){const p=await componentReconciliation(actor.organizationId,lineItemId,tx);const details={orderId:p.li.orderId,orderNumber:p.li.orderNumber,lineItemId,version:p.snapshotTreeVersionId,voidIds:p.voidIds,diff:JSON.parse(JSON.stringify(p.diff))};return {summary:`Apply component changes on order ${p.li.orderNumber}`,details,revision:createHash('sha256').update(JSON.stringify([p.currentSig,details])).digest('hex')};},
        async execute({organizationId,userId},{lineItemId},tx){const {li,snapshotTreeVersionId,hasChanges,diff,acceptedRows,voidIds,upsertTargets,proposalByKey}=await componentReconciliation(organizationId,lineItemId,tx);
            if(!hasChanges)return {message:'No PBV2 changes to apply',appliedDiff:{added:0,removed:0,modified:0,voided:0,accepted:0},diff,components:acceptedRows};
            const now=new Date();
                if (voidIds.length > 0) {
                    await tx
                        .update(orderLineItemComponents)
                        .set({ status: "VOIDED", updatedAt: now })
                        .where(and(
                            eq(orderLineItemComponents.organizationId, organizationId),
                            inArray(orderLineItemComponents.id, voidIds as any),
                        ));
                }

                for (const key of upsertTargets) {
                    const proposal = proposalByKey.get(`${key.pbv2SourceNodeId}::${key.pbv2EffectIndex}`);
                    if (!proposal) continue;

                    const qty = Number(proposal.qty);
                    if (!Number.isFinite(qty) || qty <= 0) continue;

                    const values = buildOrderLineItemComponentUpsertValues({
                        organizationId,
                        orderId: String(li.orderId),
                        orderLineItemId: String(li.lineItemId),
                        treeVersionId: snapshotTreeVersionId,
                        proposal: {
                            kind: proposal.kind,
                            title: proposal.title,
                            skuRef: proposal.skuRef,
                            childProductId: proposal.childProductId,
                            qty,
                            unitPriceCents: proposal.unitPriceCents,
                            amountCents: proposal.amountCents,
                            invoiceVisibility: proposal.invoiceVisibility,
                            sourceNodeId: proposal.sourceNodeId,
                            effectIndex: proposal.effectIndex,
                        },
                        createdByUserId: userId ?? null,
                        now,
                    });

                    const updateSet: Partial<typeof orderLineItemComponents.$inferInsert> = {
                        status: "ACCEPTED",
                        kind: values.kind,
                        title: values.title,
                        skuRef: values.skuRef,
                        childProductId: values.childProductId,
                        qty: values.qty,
                        unitPriceCents: values.unitPriceCents,
                        amountCents: values.amountCents,
                        invoiceVisibility: values.invoiceVisibility,
                        pbv2TreeVersionId: values.pbv2TreeVersionId,
                        updatedAt: now,
                    };

                    await tx
                        .insert(orderLineItemComponents)
                        .values(values)
                        .onConflictDoUpdate({
                            target: [
                                orderLineItemComponents.organizationId,
                                orderLineItemComponents.orderLineItemId,
                                orderLineItemComponents.pbv2SourceNodeId,
                                orderLineItemComponents.pbv2EffectIndex,
                            ],
                            targetWhere: sql`${orderLineItemComponents.status} = 'ACCEPTED' and ${orderLineItemComponents.pbv2SourceNodeId} is not null and ${orderLineItemComponents.pbv2EffectIndex} is not null`,
                            set: updateSet as any,
                        });
                }
            const components = await tx
                .select()
                .from(orderLineItemComponents)
                .where(and(
                    eq(orderLineItemComponents.organizationId, organizationId),
                    eq(orderLineItemComponents.orderLineItemId, lineItemId),
                    eq(orderLineItemComponents.status, "ACCEPTED"),
                ));

            return {
                message: "PBV2 updates applied",
                appliedDiff: {
                    added: diff.added.length,
                    removed: diff.removed.length,
                    modified: diff.modified.length,
                    voided: voidIds.length,
                    accepted: upsertTargets.length,
                },
                diff,
                components,
            };
        }});
    staffOps.register(applyComponents);
    app.post("/api/order-line-items/:id/pbv2/apply",isAuthenticated,tenantContext,isAdminOrOwner,async(req:any,res)=>{
        try{const actor=staffActorFromRequest(req);res.json(await withOperationalEventScope(()=>db.transaction(tx=>staffOps.execute(applyComponents.id,actor,{lineItemId:req.params.id},tx))));
        } catch (error) {
            if(error instanceof StaffOperationError)return res.status(error.status).json({message:error.message});
            if ((error as any)?.statusCode) return res.status((error as any).statusCode).json({ message: (error as any).message });
            const err: any = error;
            res.status(500).json({ message: err?.message ?? "Failed to apply PBV2 updates" });
        }
    });

    // PBV2: Accept child item proposals as persisted components
    async function componentAcceptance(organizationId:string,lineItemId:string,tx?:StaffOperationTransaction) {
            const runner=tx??db;
            const query = runner
                .select({
                    lineItemId: orderLineItems.id,
                    orderId: orderLineItems.orderId,
                    orderNumber: orders.orderNumber,
                    description: orderLineItems.description,
                    pbv2SnapshotJson: orderLineItems.pbv2SnapshotJson,
                    pbv2TreeVersionId: orderLineItems.pbv2TreeVersionId,
                })
                .from(orderLineItems)
                .innerJoin(orders, eq(orders.id, orderLineItems.orderId))
                .where(and(eq(orderLineItems.id, lineItemId), eq(orders.organizationId, organizationId)))
                .limit(1);

            const [li]=await(tx?query.for('update'):query);
            if (!li) throw new StaffOperationError(404,'Order line item not found');

            const snapshot = li.pbv2SnapshotJson as any;
            if (!snapshot || typeof snapshot !== 'object') {
                throw new StaffOperationError(400,'Order line item has no PBV2 snapshot; cannot accept components.');
            }

            const treeVersionId = String((snapshot as any).treeVersionId || li.pbv2TreeVersionId || "");
            if (!treeVersionId) {
                throw new StaffOperationError(400,'Snapshot missing treeVersionId; cannot accept components.');
            }

            const [treeVersion] = await runner
                .select({ id: pbv2TreeVersions.id, status: pbv2TreeVersions.status, treeJson: pbv2TreeVersions.treeJson })
                .from(pbv2TreeVersions)
                .where(and(eq(pbv2TreeVersions.organizationId, organizationId), eq(pbv2TreeVersions.id, treeVersionId)))
                .limit(1);

            if (!treeVersion) throw new StaffOperationError(400,'PBV2 tree version not found');
            try {
                assertPbv2TreeVersionNotDraft(treeVersion.status, 'accept');
            } catch (e: any) {
                throw new StaffOperationError(e?.statusCode ?? 409,e?.message ?? 'PBV2 DRAFT tree versions cannot be accepted on orders');
            }

            // Prefer snapshot childItems always. If effectIndex is missing (older snapshots), assign it deterministically.
            // Never recompute using product active trees.
            const hasChildItemsArray = Array.isArray((snapshot as any).childItems);
            let proposalsWithIndex: Pbv2ChildItemProposalWithIndex[] = [];

            if (hasChildItemsArray) {
                const snapshotProposals = toChildItemProposalsFromSnapshot(snapshot);
                const withIndex = assignEffectIndexFallback(snapshotProposals as any);
                proposalsWithIndex = withIndex
                    .filter((ci: any) => ci && typeof ci === 'object' && typeof ci.sourceNodeId === 'string' && Number.isFinite(Number(ci.effectIndex)))
                    .map((ci: any) => ({
                        kind: ci.kind,
                        title: ci.title,
                        skuRef: ci.skuRef,
                        childProductId: ci.childProductId,
                        qty: Number(ci.qty),
                        unitPriceCents: ci.unitPriceCents,
                        amountCents: ci.amountCents,
                        invoiceVisibility: ci.invoiceVisibility,
                        sourceNodeId: String(ci.sourceNodeId),
                        effectIndex: Math.trunc(Number(ci.effectIndex)),
                    }));
            } else {
                // Fallback: recompute proposals only if snapshot has enough inputs AND we can resolve the exact treeVersionId.
                const selections = (snapshot as any).explicitSelections && typeof (snapshot as any).explicitSelections === 'object' ? (snapshot as any).explicitSelections : null;
                const env = (snapshot as any).env && typeof (snapshot as any).env === 'object' ? (snapshot as any).env : null;
                if (!selections || !env) {
                    const missing: string[] = [];
                    if (!selections) missing.push('explicitSelections');
                    if (!env) missing.push('env');
                    throw new StaffOperationError(400,`Snapshot missing inputs (${missing.join(', ')}); cannot accept components.`);
                }

                const recomputed = pbv2ToChildItemProposals(treeVersion.treeJson as any, selections as any, env as any);
                const recomputedItems = (Array.isArray((recomputed as any)?.childItems) ? (recomputed as any).childItems : [])
                    .filter((ci: any) => ci && typeof ci === 'object' && typeof ci.sourceNodeId === 'string')
                    .map((ci: any) => ({
                        kind: ci.kind,
                        title: ci.title,
                        skuRef: ci.skuRef,
                        childProductId: ci.childProductId,
                        qty: Number(ci.qty),
                        unitPriceCents: ci.unitPriceCents,
                        amountCents: ci.amountCents,
                        invoiceVisibility: ci.invoiceVisibility,
                        sourceNodeId: String(ci.sourceNodeId),
                        effectIndex: Number.isFinite(Number(ci.effectIndex)) ? Math.trunc(Number(ci.effectIndex)) : undefined,
                    }));

                const withIndex = assignEffectIndexFallback(recomputedItems as any);
                proposalsWithIndex = withIndex
                    .filter((ci: any) => Number.isFinite(Number(ci.effectIndex)))
                    .map((ci: any) => ({
                        kind: ci.kind,
                        title: ci.title,
                        skuRef: ci.skuRef,
                        childProductId: ci.childProductId,
                        qty: Number(ci.qty),
                        unitPriceCents: ci.unitPriceCents,
                        amountCents: ci.amountCents,
                        invoiceVisibility: ci.invoiceVisibility,
                        sourceNodeId: String(ci.sourceNodeId),
                        effectIndex: Math.trunc(Number(ci.effectIndex)),
                    }));
            }

            const accepted=await runner.select().from(orderLineItemComponents).where(and(eq(orderLineItemComponents.organizationId,organizationId),eq(orderLineItemComponents.orderLineItemId,lineItemId),eq(orderLineItemComponents.status,'ACCEPTED'))).orderBy(orderLineItemComponents.id);
            return {li,treeVersionId,accepted,proposalsWithIndex:proposalsWithIndex.filter(p=>p.sourceNodeId&&Number.isFinite(p.effectIndex)&&Number.isFinite(p.qty)&&p.qty>0)};
    }
    const acceptComponents=defineStaffProtected({...componentAccess,id:'orders.acceptLineComponents',version:'1',description:'Accept component proposals from the saved line snapshot, not the current product.',input:componentInput,
        transports:[{method:'POST',path:'/api/order-line-items/:id/pbv2/components/accept'}],effects:['Insert or update the reviewed accepted components by source node and effect index; retain unrelated accepted components'],
        async preview(actor,{lineItemId},tx){const {li,treeVersionId,accepted,proposalsWithIndex}=await componentAcceptance(actor.organizationId,lineItemId,tx);
            const details={orderNumber:li.orderNumber,orderId:li.orderId,lineItemId,description:li.description,treeVersionId,existing:accepted.map(({id,title,pbv2SourceNodeId,pbv2EffectIndex,qty,amountCents,updatedAt})=>({id,title,pbv2SourceNodeId,pbv2EffectIndex,qty,amountCents,updatedAt:updatedAt?.toISOString()})),next:JSON.parse(JSON.stringify(proposalsWithIndex))};
            return {summary:`Accept ${proposalsWithIndex.length} component proposals on order ${li.orderNumber}`,details,revision:createHash('sha256').update(JSON.stringify(details)).digest('hex')};},
        async execute({organizationId,userId},{lineItemId},tx){const {li,treeVersionId,proposalsWithIndex}=await componentAcceptance(organizationId,lineItemId,tx);
            if(!proposalsWithIndex.length)return {success:true,data:[]};

            // Upsert each component idempotently using the stable PBV2 key.
                for (const p of proposalsWithIndex) {
                    if (!p.sourceNodeId || !Number.isFinite(p.effectIndex)) continue;
                    const qty = Number(p.qty);
                    if (!Number.isFinite(qty) || qty <= 0) continue;

                    const values = buildOrderLineItemComponentUpsertValues({
                        organizationId,
                        orderId: String(li.orderId),
                        orderLineItemId: String(li.lineItemId),
                        treeVersionId,
                        proposal: {
                            kind: p.kind,
                            title: p.title,
                            skuRef: p.skuRef,
                            childProductId: p.childProductId,
                            qty,
                            unitPriceCents: p.unitPriceCents,
                            amountCents: p.amountCents,
                            invoiceVisibility: p.invoiceVisibility,
                            sourceNodeId: p.sourceNodeId,
                            effectIndex: p.effectIndex,
                        },
                        createdByUserId: userId ?? null,
                        now: new Date(),
                    });

                    const updateSet: Partial<typeof orderLineItemComponents.$inferInsert> = {
                        status: 'ACCEPTED',
                        kind: values.kind,
                        title: values.title,
                        skuRef: values.skuRef,
                        childProductId: values.childProductId,
                        qty: values.qty,
                        unitPriceCents: values.unitPriceCents,
                        amountCents: values.amountCents,
                        invoiceVisibility: values.invoiceVisibility,
                        pbv2TreeVersionId: values.pbv2TreeVersionId,
                        updatedAt: new Date(),
                    };

                    await tx
                        .insert(orderLineItemComponents)
                        .values(values)
                        .onConflictDoUpdate({
                            target: [
                                orderLineItemComponents.organizationId,
                                orderLineItemComponents.orderLineItemId,
                                orderLineItemComponents.pbv2SourceNodeId,
                                orderLineItemComponents.pbv2EffectIndex,
                            ],
                            // Matches the partial unique index in migration 0024.
                            targetWhere: sql`${orderLineItemComponents.status} = 'ACCEPTED' and ${orderLineItemComponents.pbv2SourceNodeId} is not null and ${orderLineItemComponents.pbv2EffectIndex} is not null`,
                            set: updateSet as any,
                        });
                }
            const components = await tx
                .select()
                .from(orderLineItemComponents)
                .where(and(
                    eq(orderLineItemComponents.organizationId, organizationId),
                    eq(orderLineItemComponents.orderLineItemId, lineItemId),
                    eq(orderLineItemComponents.status, 'ACCEPTED')
                ));

            return {success:true,data:components};
        }});
    staffOps.register(acceptComponents);
    app.post('/api/order-line-items/:id/pbv2/components/accept',isAuthenticated,tenantContext,isAdminOrOwner,async(req:any,res)=>{
        try {const actor=staffActorFromRequest(req);res.json(await withOperationalEventScope(()=>db.transaction(tx=>staffOps.execute(acceptComponents.id,actor,{lineItemId:req.params.id},tx))));
        } catch (error) {
            if(error instanceof StaffOperationError)return res.status(error.status).json({message:error.message});
            const err: any = error;
            res.status(500).json({ message: err?.message ?? "Failed to accept PBV2 components" });
        }
    });

    // PBV2: Void a persisted component
    app.patch("/api/order-line-item-components/:componentId/void", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(500).json({ message: "Missing organization context" });

            const componentId = String(req.params.componentId);

            const actor = staffActorFromRequest(req);
            res.json(await db.transaction(tx => staffOps.execute(voidOrderComponent.id, actor, { componentId }, tx)));
        } catch (error) {
            if (error instanceof StaffOperationError) return res.status(error.status).json({ message: error.message });
            res.status(500).json({ message: 'Failed to void component' });
        }
    });

    const terminalLineInput=z.object({orderId:z.string().min(1),lineItemId:z.string().min(1),status:z.enum(['complete','canceled'])}).strict();
    const terminalLine=defineStaffProtected({id:'orders.setTerminalLineStatus',version:'1',description:'Complete or cancel one line using its canonical workflow and ownership checks.',input:terminalLineInput,available:()=>true,authorize:()=>{},
        authorizeReceipt:async(actor,input,tx)=>{const li=await savedLineRevision(actor.organizationId,input.lineItemId,tx);if(li.orderId!==input.orderId)throw new StaffOperationError(404,'Line item not found');},transports:[{method:'PATCH',path:'/api/orders/:orderId/line-items/:lineItemId/status'}],
        effects:['Apply the reviewed terminal workflow state and retire any active line owner without a successor','Reconcile the parent order, log the workflow transition, and refresh billing eligibility'],
        async preview(actor,input,tx){const inspect=async(executor:StaffOperationTransaction)=>{const li=await savedLineRevision(actor.organizationId,input.lineItemId,executor);if(li.orderId!==input.orderId)throw new StaffOperationError(404,'Line item not found');
            const jobs=await executor.select({id:productionJobs.id,status:productionJobs.status,station:productionJobs.stationKey}).from(productionJobs).where(and(eq(productionJobs.organizationId,actor.organizationId),eq(productionJobs.lineItemId,li.id))).orderBy(productionJobs.id);
            const siblings=await executor.select({id:orderLineItems.id,status:orderLineItems.status,workflowState:orderLineItems.workflowState}).from(orderLineItems).where(eq(orderLineItems.orderId,input.orderId)).orderBy(orderLineItems.id);
            const next=await transitionLineItemWorkflowState(executor,{organizationId:actor.organizationId,lineItemId:li.id,toState:input.status==='complete'?'completed':'canceled',previewTerminal:true});
            const details={orderId:li.orderId,orderNumber:li.number,lineItemId:li.id,description:li.description,jobs,next};return {summary:`Mark ${li.description} ${input.status} on order ${li.number}`,details,revision:createHash('sha256').update(JSON.stringify([details,li.updatedAt,siblings])).digest('hex')};};return tx?inspect(tx):db.transaction(inspect);},
        async execute(actor,input,tx){const li=await savedLineRevision(actor.organizationId,input.lineItemId,tx);if(li.orderId!==input.orderId)throw new StaffOperationError(404,'Line item not found');
            const [previous]=await tx.select({status:orderLineItems.status}).from(orderLineItems).where(eq(orderLineItems.id,li.id)).limit(1);
            const workflow=await transitionLineItemWorkflowState(tx,{organizationId:actor.organizationId,lineItemId:li.id,toState:input.status==='complete'?'completed':'canceled',actorUserId:actor.userId,metadata:{source:'legacy_line_item_status_patch',requestedStatus:input.status}});
            if(previous.status!==input.status){const [u]=await tx.select({first:users.firstName,last:users.lastName}).from(users).where(eq(users.id,actor.userId)).limit(1);await tx.insert(orderAuditLog).values({orderId:li.orderId,userId:actor.userId,userName:[u?.first,u?.last].filter(Boolean).join(' ')||actor.email,actionType:'line_item_status_change',metadata:{lineItemId:li.id,oldStatus:previous.status,newStatus:input.status}});}
            await recomputeOrderBillingStatus({organizationId:actor.organizationId,orderId:li.orderId,executor:tx});const [data]=await tx.select().from(orderLineItems).where(eq(orderLineItems.id,li.id)).limit(1);return {success:true,data,workflow};}});
    staffOps.register(terminalLine);
    app.patch("/api/orders/:orderId/line-items/:lineItemId/status", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
            const userId = getUserId(req.user);
            if (!userId) return res.status(401).json({ error: "Unauthorized" });
            const { orderId, lineItemId } = req.params;
            const { status } = req.body;

            const fallbackValidStatuses = ['complete', 'canceled'];

            if (!status) return res.status(400).json({ message: "Invalid status" });
            if (!fallbackValidStatuses.includes(status)) {
                return res.status(400).json({ message: "Direct line item status edits only support complete or canceled. Use workflow transitions for operational moves." });
            }

            const actor=staffActorFromRequest(req);res.json(await withOperationalEventScope(()=>db.transaction(tx=>staffOps.execute(terminalLine.id,actor,{orderId,lineItemId,status},tx))));
        } catch (error) {
            if(error instanceof StaffOperationError)return res.status(error.status).json({message:error.message});
            const err: any = error;
            console.error({
                route: 'PATCH /api/orders/:orderId/line-items/:lineItemId/status',
                orderId: req?.params?.orderId,
                lineItemId: req?.params?.lineItemId,
                body: req?.body,
                errorMessage: String(err?.message || err),
                errorStack: err?.stack,
                pgCode: err?.code,
                pgDetail: err?.detail,
            });
            res.status(500).json({ message: err?.message ?? "Internal server error" });
        }
    });

    async function correctiveRemovalFacts(organizationId:string,lineItemId:string,tx:StaffOperationTransaction){
                const [reference] = await tx.select({ orderId: orderLineItems.orderId }).from(orderLineItems)
                    .innerJoin(orders, eq(orders.id, orderLineItems.orderId))
                    .where(and(eq(orderLineItems.id, lineItemId), eq(orders.organizationId, organizationId))).limit(1);
                if (!reference) throw Object.assign(new Error('Order line item not found'), { statusCode: 404 });
                await lockOrderProductionOverrideLines(tx, organizationId, reference.orderId);
                const [ownedLineItem] = await tx
                    .select({
                        id: orderLineItems.id,
                        orderId: orderLineItems.orderId,
                        status: orderLineItems.status,
                        workflowState: orderLineItems.workflowState,
                        description: orderLineItems.description,
                    })
                    .from(orderLineItems)
                    .innerJoin(orders, eq(orders.id, orderLineItems.orderId))
                    .where(and(eq(orderLineItems.id, lineItemId), eq(orders.organizationId, organizationId)))
                    .limit(1);
                if (!ownedLineItem) throw Object.assign(new Error("Order line item not found"), { statusCode: 404 });

                const activeJob = await findActiveJobForLineItem(tx, { organizationId, lineItemId });
                if (!activeJob) {
                    if (ownedLineItem.status === 'canceled' && ownedLineItem.workflowState === 'canceled') {
                        return {ownedLineItem,activeJob:null};
                    }
                    throw Object.assign(new Error("This line no longer has active production ownership. Use the normal Remove Item action."), {
                        statusCode: 409,
                        code: "CORRECTIVE_REMOVAL_NOT_REQUIRED",
                    });
                }
                const [blockingCombinedRun] = await tx
                    .select({ id: productionRuns.id, runNumber: productionRuns.runNumber, status: productionRuns.status })
                    .from(productionRunMembers)
                    .innerJoin(productionRuns, eq(productionRuns.id, productionRunMembers.productionRunId))
                    .where(and(
                        eq(productionRunMembers.organizationId, organizationId),
                        eq(productionRunMembers.productionJobId, activeJob.id),
                        inArray(productionRuns.status, [...ACTIVE_PRODUCTION_RUN_STATUSES]),
                    ))
                    .limit(1);
                if (blockingCombinedRun) {
                    throw Object.assign(
                        new Error(`This line is currently part of Combined Run #${blockingCombinedRun.runNumber}. Remove it from or resolve that run before corrective removal.`),
                        {
                            statusCode: 409,
                            code: "CORRECTIVE_REMOVAL_COMBINED_RUN_BLOCKED",
                            details: { lineItemId, blockingCombinedRun },
                        },
                    );
                }

                return {ownedLineItem,activeJob};
    }
    const correctiveRemove=defineStaffProtected({id:'orders.correctivelyRemoveLine',version:'1',description:'Retire active production and cancel the commercial line while retaining its operational history.',input:lineReasonInput,available:workflowAdmin,authorize:lineReceipt,transports:[{method:'POST',path:'/api/order-line-items/:id/corrective-remove'}],effects:['Cancel the identified active production job and its timer, record a production event, remove the line from commercial totals, synchronize the editable invoice and billing readiness, and append a timeline record.'],
        async preview(a,i,tx){const inspect=async(t:StaffOperationTransaction)=>{const {activeJob,ownedLineItem}=await correctiveRemovalFacts(a.organizationId,i.lineItemId,t);const {revision,...financial}=await financialChangeFacts(a.organizationId,ownedLineItem.orderId,t,lines=>lines.filter(l=>l.id!==i.lineItemId));const details={line:ownedLineItem,owner:activeJob,reason:i.reason,removalMode:'historical_cancellation',...financial};return {summary:`Cancel active work and remove ${ownedLineItem.description}`,details,revision:workflowRevision([revision,details])};};return tx?inspect(tx):db.transaction(inspect);},
        async execute({organizationId,userId,email},{lineItemId,reason},tx){const {activeJob,ownedLineItem}=await correctiveRemovalFacts(organizationId,lineItemId,tx);
                if(!activeJob)return { activeJobId: null, historicalDependencyTypes: [], alreadyRemoved: true };
                const now = new Date();
                // Commercial cancellation and owner retirement are one operation.
                // The canonical job cancellation sees the canceled line, so it
                // does not invent replacement production for a removed duplicate.
                await tx.update(orderLineItems).set({ status: 'canceled', workflowState: 'canceled', updatedAt: now })
                    .where(eq(orderLineItems.id, lineItemId));
                await updateProductionJobStatusWorkflow(tx, {
                    organizationId, userId, jobId: activeJob.id, status: 'canceled', reason,
                    auditUserName: email || null,
                });
                await appendEvent({
                    tx,
                    organizationId,
                    productionJobId: activeJob.id,
                    type: "status_changed",
                    orderId: String(ownedLineItem.orderId),
                    orderLineItemId: lineItemId,
                    actorUserId: userId,
                    payload: {
                        action: "corrective_line_removal",
                        reason,
                        fromStatus: activeJob.status,
                        toStatus: "canceled",
                        stationKey: activeJob.stationKey,
                        stepKey: activeJob.stepKey,
                    },
                });

                const historicalDependencyTypes = await getLineItemHistoricalDependencyTypes(tx, { organizationId, lineItemId });
                // The active job itself is durable historical evidence, so this
                // always cancels the commercial line rather than deleting records.
                const [residualOwner] = await tx.select({ id: productionJobs.id }).from(productionJobs).where(and(
                    eq(productionJobs.organizationId, organizationId), eq(productionJobs.lineItemId, lineItemId),
                    sql`lower(coalesce(${productionJobs.status}, '')) not in ('done','void','canceled','cancelled')`,
                )).limit(1);
                if (residualOwner) throw Object.assign(new Error('This line has conflicting active ownership. Resolve the current owners before removing it.'), { statusCode: 409, code: 'CORRECTIVE_REMOVAL_OWNERSHIP_CONFLICT' });
                await recalculateEditableOrderFinancialsInTransaction(tx, {
                    organizationId,
                    orderId: String(ownedLineItem.orderId),
                    actorUserId: userId,
                });
                await recomputeOrderBillingStatus({ organizationId, orderId: String(ownedLineItem.orderId), executor: tx });
                await new OrdersRepository(tx).createOrderAuditLog({
                    orderId: String(ownedLineItem.orderId),
                    orderLineItemId: lineItemId,
                    userId,
                    userName: email ?? null,
                    actionType: "line_item.correctively_removed_with_active_workflow",
                    fromStatus: String(ownedLineItem.workflowState || ownedLineItem.status || "new"),
                    toStatus: "canceled",
                    note: reason,
                    metadata: {
                        eventType: "line_item.correctively_removed_with_active_workflow",
                        lineItemId,
                        activeJob: { id: activeJob.id, stationKey: activeJob.stationKey, stepKey: activeJob.stepKey, status: activeJob.status },
                        historicalDependencyTypes,
                        removalMode: "historical_cancellation",
                        productionCompletionFaked: false,
                    },
                });
                return { activeJobId: activeJob.id, historicalDependencyTypes };
        }});
    staffOps.register(correctiveRemove);
    app.post("/api/order-line-items/:id/corrective-remove", isAuthenticated, tenantContext, requireOrderLineItemAdminOrOwner, async (req: any, res) => {
        try {const a=staffActorFromRequest(req);const result=await withOperationalEventScope(()=>db.transaction(tx=>staffOps.execute(correctiveRemove.id,a,{...req.body,lineItemId:req.params.id},tx))) as {activeJobId:string|null,historicalDependencyTypes:string[],alreadyRemoved?:boolean};
            return res.json({ message: "Production work canceled and line removed from commercial totals", removalMode: "historical_cancellation", ...result });
        } catch (error) {
            if(error instanceof StaffOperationError)return res.status(error.status).json({message:error.message});
            if (error instanceof z.ZodError) return res.status(400).json({ message: fromZodError(error).message });
            if ((error as any)?.statusCode) return res.status((error as any).statusCode).json({ message: (error as any).message, code: (error as any).code, details: (error as any).details });
            console.error("[OrderLineItemCorrectiveRemoval] Failed", error);
            return res.status(500).json({ message: "Failed to cancel production work and remove line item" });
        }
    });

    async function removalFacts(organizationId:string,lineItemId:string,tx:StaffOperationTransaction){
                const [ownedLineItem] = await tx
                    .select({
                        id: orderLineItems.id,
                        orderId: orderLineItems.orderId,
                        status: orderLineItems.status,
                        workflowState: orderLineItems.workflowState,
                        description: orderLineItems.description,
                    })
                    .from(orderLineItems)
                    .innerJoin(orders, eq(orders.id, orderLineItems.orderId))
                    .where(and(eq(orderLineItems.id, lineItemId), eq(orders.organizationId, organizationId)))
                .limit(1).for('update');
                if (!ownedLineItem) throw new StaffOperationError(404,'Order line item not found');

                const activeJob = await findActiveJobForLineItem(tx, { organizationId, lineItemId });
                if (activeJob) {
                    throw activeWorkflowRemoveBlockedError({ lineItemId, activeJob });
                }

                const historicalDependencyTypes = await getLineItemHistoricalDependencyTypes(tx, { organizationId, lineItemId });
                return {ownedLineItem,historicalDependencyTypes};
    }
    const removeLine=defineStaffProtected({id:'orders.removeLine',version:'1',description:'Remove a saved order line. Retain historical lines as canceled instead of deleting them.',input:z.object({lineItemId:z.string().min(1)}).strict(),available:workflowAdmin,authorize:lineReceipt,transports:[{method:'DELETE',path:'/api/order-line-items/:id'}],effects:['Remove the line from commercial totals, synchronize the editable invoice and billing readiness, and audit the deletion or historical cancellation. Active work blocks this action.'],
        async authorizeReceipt(a,i,tx,details){if(details.lineItemId!==i.lineItemId||typeof details.orderId!=='string')throw new StaffOperationError(404,'Receipt unavailable');await scopedOrder(a.organizationId,details.orderId,tx);},
        async preview(a,i,tx){const inspect=async(t:StaffOperationTransaction)=>{const {ownedLineItem,historicalDependencyTypes}=await removalFacts(a.organizationId,i.lineItemId,t);const {revision,...financial}=await financialChangeFacts(a.organizationId,ownedLineItem.orderId,t,lines=>lines.filter(l=>l.id!==i.lineItemId));const details={...financial,lineItemId:i.lineItemId,description:ownedLineItem.description,historicalDependencyTypes,removalMode:historicalDependencyTypes.length?'historical_cancellation':'hard_delete'};return {summary:`Remove ${ownedLineItem.description} from order ${details.number}`,details,revision:workflowRevision([revision,details])};};return tx?inspect(tx):db.transaction(inspect);},
        async execute({organizationId,userId,email},{lineItemId},tx){const {ownedLineItem,historicalDependencyTypes}=await removalFacts(organizationId,lineItemId,tx);
                const repository = new OrdersRepository(tx);
                const userName = email ?? null;
                const removedHistorically = historicalDependencyTypes.length > 0;

                if (removedHistorically) {
                    // Keep physical production, material, shipment, and pickup
                    // facts intact. The central billable-line helper excludes
                    // this cancelled line from Order and live Invoice totals.
                    await tx.update(orderLineItems).set({
                        status: "canceled",
                        workflowState: "canceled",
                        updatedAt: new Date(),
                    }).where(eq(orderLineItems.id, lineItemId));
                    await repository.createOrderAuditLog({
                        orderId: String(ownedLineItem.orderId),
                        orderLineItemId: lineItemId,
                        userId,
                        userName,
                        actionType: "line_item.removed_after_completion",
                        fromStatus: String(ownedLineItem.workflowState || ownedLineItem.status || "completed"),
                        toStatus: "canceled",
                        note: "Line item was commercially removed while its downstream operational history was retained.",
                        metadata: { lineItemId, historicalDependencyTypes, removalMode: "historical_cancellation" },
                    });
                } else {
                    await repository.deleteOrderLineItem(lineItemId);
                    await repository.createOrderAuditLog({
                        orderId: String(ownedLineItem.orderId),
                        userId,
                        userName,
                        actionType: "line_item.deleted",
                        fromStatus: String(ownedLineItem.workflowState || ownedLineItem.status || "new"),
                        toStatus: null,
                        note: "Line item was removed before it acquired downstream operational history.",
                        metadata: { lineItemId, removalMode: "hard_delete" },
                    });
                }
                await recalculateEditableOrderFinancialsInTransaction(tx, {
                    organizationId,
                    orderId: String(ownedLineItem.orderId),
                    actorUserId: userId,
                });
                await recomputeOrderBillingStatus({ organizationId, orderId: String(ownedLineItem.orderId), executor: tx });
                return { ...ownedLineItem, removalMode: removedHistorically ? "historical_cancellation" : "hard_delete" };
        }});
    staffOps.register(removeLine);
    app.delete("/api/order-line-items/:id", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {const a=staffActorFromRequest(req);const ownership=await withOperationalEventScope(()=>db.transaction(tx=>staffOps.execute(removeLine.id,a,{lineItemId:req.params.id},tx))) as {removalMode:string};
            res.json({
                message: ownership.removalMode === "historical_cancellation"
                    ? "Order line item removed from commercial totals; operational history was retained"
                    : "Order line item deleted successfully",
                removalMode: ownership.removalMode,
            });
        } catch (error) {
            if(error instanceof StaffOperationError)return res.status(error.status).json({message:error.message});
            if ((error as any)?.statusCode) return res.status((error as any).statusCode).json({ message: (error as any).message, code: (error as any).code, details: (error as any).details });
            res.status(500).json({ message: "Failed to delete order line item" });
        }
    });

    // PBV2: Orders-only production rollup (materials from current-valid snapshots + accepted components)
    const pbv2OrderRollup = defineStaffRead({ id:'orders.pbv2Rollup', description:'Read the order material rollup from valid saved pricing snapshots and accepted components.', input:workflowTarget, pureReadFields:{orderId:'uuid'}, available:()=>true, authorize:()=>{}, transports:[{method:'GET',path:'/api/orders/:orderId/pbv2/rollup'}],
        async read({organizationId},{orderId}) {

            // Ensure order exists in this org.
            const [order] = await db
                .select({ id: orders.id })
                .from(orders)
                .where(and(eq(orders.organizationId, organizationId), eq(orders.id, orderId)))
                .limit(1);

            if (!order) throw new StaffOperationError(404,'Order not found');

            const lineItems = await db
                .select({
                    id: orderLineItems.id,
                    pbv2SnapshotJson: orderLineItems.pbv2SnapshotJson,
                })
                .from(orderLineItems)
                .where(eq(orderLineItems.orderId, orderId));

            const acceptedComponents = await db
                .select({
                    orderLineItemId: orderLineItemComponents.orderLineItemId,
                    kind: orderLineItemComponents.kind,
                    title: orderLineItemComponents.title,
                    skuRef: orderLineItemComponents.skuRef,
                    childProductId: orderLineItemComponents.childProductId,
                    qty: orderLineItemComponents.qty,
                    unitPriceCents: orderLineItemComponents.unitPriceCents,
                    amountCents: orderLineItemComponents.amountCents,
                    invoiceVisibility: orderLineItemComponents.invoiceVisibility,
                })
                .from(orderLineItemComponents)
                .where(and(
                    eq(orderLineItemComponents.organizationId, organizationId),
                    eq(orderLineItemComponents.orderId, orderId),
                    eq(orderLineItemComponents.status, "ACCEPTED"),
                ));

            const rollup = await buildOrderPbv2Rollup({
                orderId,
                lineItems: lineItems.map((li: any) => ({ id: String(li.id), pbv2SnapshotJson: (li as any).pbv2SnapshotJson ?? null })),
                acceptedComponents: acceptedComponents as any,
            });

            return buildPbv2OrderRollupResponse(rollup);
        },
    });
    staffOps.register(pbv2OrderRollup);
    app.get("/api/orders/:orderId/pbv2/rollup", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            res.json(await staffOps.read(pbv2OrderRollup.id,staffActorFromRequest(req),{orderId:req.params.orderId}));
        } catch (error) {
            if(error instanceof StaffOperationError)return res.status(error.status).json({message:error.message});
            const err: any = error;
            res.status(500).json({ message: err?.message ?? "Failed to build PBV2 rollup" });
        }
    });

    // Inventory reservations (derived from PBV2 rollups)
    const reservationOrderInput = z.object({ orderId: z.string().min(1) }).strict();
    const reservationEnabled = async (a: { organizationId: string }, tx?: Parameters<Parameters<typeof db.transaction>[0]>[0]) => getInventoryReservationsGate(await loadInventoryPolicyForOrg(a.organizationId, tx)).allowed;
    async function requireReservationOrder({ organizationId }: { organizationId: string }, { orderId }: { orderId: string }, tx?: Parameters<Parameters<typeof db.transaction>[0]>[0]) {
            const query = (tx ?? db)
                .select({ id: orders.id })
                .from(orders)
                .where(and(eq(orders.organizationId, organizationId), eq(orders.id, orderId)))
                .limit(1);
            const [order] = await (tx ? query.for('update') : query);
            if (!order) throw new InventoryOperationError(404, 'Order not found');
    }
    inventoryOps.register(defineStaffRead({ id: 'inventory.orderReservations', description: 'Read reserved and released inventory rollups for an order', transports: [{ method: 'GET', path: '/api/orders/:orderId/inventory' }, { method: 'GET', path: '/api/orders/:orderId/inventory/reservations' }],
        input: reservationOrderInput, available: reservationEnabled, authorize: requireReservationOrder, async read({ organizationId }, { orderId }) {
            const rows = await db
                .select({
                    sourceType: inventoryReservations.sourceType,
                    sourceKey: inventoryReservations.sourceKey,
                    uom: inventoryReservations.uom,
                    qty: inventoryReservations.qty,
                    status: inventoryReservations.status,
                })
                .from(inventoryReservations)
                .where(and(eq(inventoryReservations.organizationId, organizationId), eq(inventoryReservations.orderId, orderId)));

            const reserved = buildInventoryRollup({ reservations: rows as any, status: "RESERVED" });
            const released = buildInventoryRollup({ reservations: rows as any, status: "RELEASED" });

            return {
                orderId,
                reserved,
                released,
                hasActiveReservations: reserved.items.length > 0,
            };
        } }));
    const handleGetOrderInventory = async (req: any, res: any) => {
        try {
            if (!await requireInventoryReservationsNotOff(req, res)) return;
            res.json(await inventoryOps.read('inventory.orderReservations', inventoryActor(req), { orderId: req.params.orderId }));
        } catch (error) {
            if (error instanceof InventoryOperationError) return res.status(error.status).json({ message: error.message });
            const err: any = error;
            res.status(500).json({ message: err?.message ?? "Failed to load inventory reservations" });
        }
    };

    app.get("/api/orders/:orderId/inventory", isAuthenticated, tenantContext, handleGetOrderInventory);
    app.get("/api/orders/:orderId/inventory/reservations", isAuthenticated, tenantContext, handleGetOrderInventory);

    async function reservationPlan(organizationId: string, orderId: string, createdByUserId: string, tx?: Parameters<Parameters<typeof db.transaction>[0]>[0]) {
            const executor = tx ?? db;
            const policy = await loadInventoryPolicyForOrg(organizationId, executor);
            // Ensure order exists in this org.
            const orderQuery = executor
                .select({ id: orders.id, state: orders.state, status: orders.status, canceledAt: orders.canceledAt })
                .from(orders)
                .where(and(eq(orders.organizationId, organizationId), eq(orders.id, orderId)))
                .limit(1);

            const [order] = await (tx ? orderQuery.for('update') : orderQuery);
            if (!order) throw new InventoryOperationError(404, 'Order not found');

            const isCanceled = String((order as any).state || "") === "canceled" || String((order as any).status || "") === "canceled" || Boolean((order as any).canceledAt);
            if (isCanceled) {
                throw new InventoryOperationError(409, 'Cannot reserve inventory for a canceled order.');
            }

            const lineItems = await executor
                .select({
                    id: orderLineItems.id,
                    pbv2SnapshotJson: orderLineItems.pbv2SnapshotJson,
                })
                .from(orderLineItems)
                .where(eq(orderLineItems.orderId, orderId)).orderBy(orderLineItems.id);

            const acceptedComponents = await executor
                .select({
                    orderLineItemId: orderLineItemComponents.orderLineItemId,
                    kind: orderLineItemComponents.kind,
                    title: orderLineItemComponents.title,
                    skuRef: orderLineItemComponents.skuRef,
                    childProductId: orderLineItemComponents.childProductId,
                    qty: orderLineItemComponents.qty,
                    invoiceVisibility: orderLineItemComponents.invoiceVisibility,
                })
                .from(orderLineItemComponents)
                .where(and(
                    eq(orderLineItemComponents.organizationId, organizationId),
                    eq(orderLineItemComponents.orderId, orderId),
                    eq(orderLineItemComponents.status, "ACCEPTED"),
                )).orderBy(orderLineItemComponents.id);

            const rollup = await buildOrderPbv2Rollup({
                orderId,
                lineItems: lineItems.map((li: any) => ({ id: String(li.id), pbv2SnapshotJson: (li as any).pbv2SnapshotJson ?? null })),
                acceptedComponents: acceptedComponents as any,
            });

            const staleWarnings = (rollup.warnings ?? []).filter((w: any) => String(w.code || "").startsWith("PBV2_SNAPSHOT_"));
            if (staleWarnings.length > 0) {
                throw Object.assign(new InventoryOperationError(409, 'PBV2 snapshot is stale for one or more line items; cannot reserve inventory.'), { warnings: staleWarnings });
            }

            const desired = buildInventoryReservationsFromRollup({ organizationId, orderId, rollup, createdByUserId });

            // If there are existing RESERVED rows, only allow re-reserve if it matches exactly.
            const existingReservedRows = await executor
                .select({
                    sourceType: inventoryReservations.sourceType,
                    sourceKey: inventoryReservations.sourceKey,
                    uom: inventoryReservations.uom,
                    qty: inventoryReservations.qty,
                    status: inventoryReservations.status,
                })
                .from(inventoryReservations)
                .where(and(
                    eq(inventoryReservations.organizationId, organizationId),
                    eq(inventoryReservations.orderId, orderId),
                    eq(inventoryReservations.status, "RESERVED"),
                )).orderBy(inventoryReservations.id);

            const normalizeQty = (v: any) => {
                const n = Number(String(v));
                if (!Number.isFinite(n)) return "0.00";
                return (Math.round(n * 100) / 100).toFixed(2);
            };
            const toKey = (r: any) => `${r.sourceType}::${r.sourceKey}::${r.uom}`;
            const desiredMap = new Map(desired.map((r) => [toKey(r), normalizeQty(r.qty)]));
            const existingMap = new Map<string, string>();
            for (const r of existingReservedRows as any[]) {
                const k = toKey(r);
                const prev = existingMap.get(k) ?? "0.00";
                const sum = Number(prev) + Number(normalizeQty(r.qty));
                existingMap.set(k, sum.toFixed(2));
            }

            if (existingMap.size > 0) {
                if (existingMap.size !== desiredMap.size) {
                    throw new InventoryOperationError(409, 'Active reservations exist for this order but PBV2 intent has drifted. Release inventory before reserving again.');
                }
                for (const [k, v] of Array.from(existingMap.entries())) {
                    if (!desiredMap.has(k) || desiredMap.get(k) !== v) {
                        throw new InventoryOperationError(409, 'Active reservations exist for this order but PBV2 intent has drifted. Release inventory before reserving again.');
                    }
                }
            }

            const toInsert = diffReservationsForInsert({ desired, existingReserved: existingReservedRows as any });

            return { toInsert, desired, existingReservedRows, policy };
    }
    inventoryOps.register(inventoryWrite({ id: 'inventory.reserveOrder', description: 'Reserve inventory derived from accepted order PBV2 requirements', transports: [{ method: 'POST', path: '/api/orders/:orderId/inventory/reserve' }],
        input: reservationOrderInput, available: (a, tx) => familyAdmin(a) && reservationEnabled(a, tx), authorize: requireReservationOrder, version: '1', effects: ['Add missing PBV2 reservations with reviewed units and quantities; no on-hand stock change'],
        async preview(a, { orderId }, tx) { const details = await reservationPlan(a.organizationId, orderId, a.userId, tx); return { revision: materialRevision(details), summary: `Add ${details.toInsert.length} reservations for this order`, details }; },
        async execute(a, { orderId }, tx) { const { policy, toInsert } = await reservationPlan(a.organizationId, orderId, a.userId, tx); if (toInsert.length) await tx.insert(inventoryReservations).values(toInsert);
            // TODO(inventory-availability): When mode=enforced, block on insufficient on-hand once availability checks are implemented.
            const meta = policy.mode === "enforced"
                ? {
                    inventoryPolicy: {
                        mode: policy.mode,
                        warning: "Enforced mode is not fully implemented yet (availability checks are pending). No additional blocking is applied.",
                    },
                }
                : undefined;

            return { orderId, insertedCount: toInsert.length, ...(meta ? { meta } : {}) };
        } }));
    app.post("/api/orders/:orderId/inventory/reserve", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {
            if (!await requireInventoryReservationsNotOff(req, res)) return;
            res.json(await db.transaction(tx => inventoryOps.execute('inventory.reserveOrder', inventoryActor(req), { orderId: req.params.orderId }, tx)));
        } catch (error) {
            if (error instanceof InventoryOperationError) return res.status(error.status).json({ message: error.message, ...('warnings' in error ? { warnings: error.warnings } : {}) });
            const err: any = error;
            res.status(500).json({ message: err?.message ?? "Failed to reserve inventory" });
        }
    });

    inventoryOps.register(inventoryWrite({ id: 'inventory.releaseOrder', description: 'Release active PBV2 reservations for the order', transports: [{ method: 'POST', path: '/api/orders/:orderId/inventory/release' }],
        input: reservationOrderInput, available: (a, tx) => familyAdmin(a) && reservationEnabled(a, tx), authorize: requireReservationOrder, version: '1', effects: ['Mark the reviewed active order reservations released; on-hand stock does not change'],
        async preview({ organizationId }, { orderId }, tx) {
            const rows = await (tx ?? db).select().from(inventoryReservations).where(and(eq(inventoryReservations.organizationId, organizationId), eq(inventoryReservations.orderId, orderId), eq(inventoryReservations.status, 'RESERVED'))).orderBy(inventoryReservations.id);
            const policy = await loadInventoryPolicyForOrg(organizationId, tx);
            return { revision: materialRevision([rows, policy]), summary: `Release ${rows.length} active order reservations`, details: { orderId, policyMode: policy.mode, reservations: rows.map(({ id, sourceKey, qty, uom }) => ({ id, sourceKey, qty, uom })) } };
        }, async execute({ organizationId }, { orderId }, tx) {
            const policy = await loadInventoryPolicyForOrg(organizationId, tx);
            const now = new Date();

            const updated = await tx
                .update(inventoryReservations)
                .set({
                    status: "RELEASED",
                    updatedAt: now,
                })
                .where(and(
                    eq(inventoryReservations.organizationId, organizationId),
                    eq(inventoryReservations.orderId, orderId),
                    eq(inventoryReservations.status, "RESERVED"),
                ))
                .returning({ id: inventoryReservations.id });

            // TODO(inventory-availability): When mode=enforced, block on insufficient on-hand once availability checks are implemented.
            const meta = policy.mode === "enforced"
                ? {
                    inventoryPolicy: {
                        mode: policy.mode,
                        warning: "Enforced mode is not fully implemented yet (availability checks are pending). No additional blocking is applied.",
                    },
                }
                : undefined;

            return { orderId, releasedCount: updated.length, ...(meta ? { meta } : {}) };
        } }));
    app.post("/api/orders/:orderId/inventory/release", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {
            if (!await requireInventoryReservationsNotOff(req, res)) return;
            res.json(await db.transaction(tx => inventoryOps.execute('inventory.releaseOrder', inventoryActor(req), { orderId: req.params.orderId }, tx)));
        } catch (error) {
            if (error instanceof InventoryOperationError) return res.status(error.status).json({ message: error.message });
            const err: any = error;
            res.status(500).json({ message: err?.message ?? "Failed to release inventory" });
        }
    });

    // Manual inventory reservations (no PBV2 dependency)
    inventoryOps.register(defineStaffRead({ id: 'inventory.manualReservations', description: 'List manual reservations for an order', transports: [{ method: 'GET', path: '/api/orders/:orderId/manual-reservations' }], input: reservationOrderInput, available: reservationEnabled, authorize: requireReservationOrder,
        read: (a, i) => listManualReservationsForOrder(db as any, { organizationId: a.organizationId, ...i }) }));
    app.get("/api/orders/:orderId/manual-reservations", isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const policy = await requireInventoryReservationsNotOff(req, res);
            if (!policy) return;

            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(500).json({ message: "Missing organization context" });

            const orderId = String(req.params.orderId);

            const [order] = await db
                .select({ id: orders.id })
                .from(orders)
                .where(and(eq(orders.organizationId, organizationId), eq(orders.id, orderId)))
                .limit(1);

            if (!order) return res.status(404).json({ message: "Order not found" });

            const rows = await inventoryOps.read('inventory.manualReservations', inventoryActor(req), { orderId });
            res.json({ success: true, data: rows });
        } catch (error) {
            const err: any = error;
            res.status(500).json({ message: err?.message ?? "Failed to load manual reservations" });
        }
    });

    const manualInput = reservationOrderInput.extend({ materialId: z.string().min(1), quantity: z.coerce.number().finite().positive(), inputUom: z.string().trim().min(1).optional() });
    async function prepareManual(organizationId: string, input: z.infer<typeof manualInput>, tx?: Parameters<Parameters<typeof db.transaction>[0]>[0]) {
            const executor = tx ?? db, { orderId } = input;
            const [order] = await executor
                .select({ id: orders.id, state: orders.state, status: orders.status, canceledAt: orders.canceledAt })
                .from(orders)
                .where(and(eq(orders.organizationId, organizationId), eq(orders.id, orderId)))
                .limit(1);

            if (!order) throw new InventoryOperationError(404, 'Order not found');

            const isCanceled = String((order as any).state || "") === "canceled" || String((order as any).status || "") === "canceled" || Boolean((order as any).canceledAt);
            if (isCanceled) {
                throw new InventoryOperationError(409, 'Cannot reserve inventory for a canceled order.');
            }

            const [material] = await executor
                .select({
                    id: materials.id,
                    sku: materials.sku,
                    materialForm: materials.materialForm,
                    inventoryUnit: materials.inventoryUnit,
                    consumptionUnit: materials.consumptionUnit,
                    width: materials.width,
                    rollLengthFt: materials.rollLengthFt,
                    edgeWasteInPerSide: materials.edgeWasteInPerSide,
                    leadWasteFt: materials.leadWasteFt,
                    tailWasteFt: materials.tailWasteFt,
                })
                .from(materials)
                .where(and(eq(materials.organizationId, organizationId), eq(materials.id, input.materialId)))
                .limit(1);

            if (!material) throw new InventoryOperationError(404, 'Material not found');

            const conversion = convertReservationInputToBaseQty({
                material: {
                    materialForm: (material as any).materialForm,
                    inventoryUnit: (material as any).inventoryUnit,
                    consumptionUnit: (material as any).consumptionUnit,
                    width: (material as any).width,
                    rollLengthFt: (material as any).rollLengthFt,
                    edgeWasteInPerSide: (material as any).edgeWasteInPerSide,
                    leadWasteFt: (material as any).leadWasteFt,
                    tailWasteFt: (material as any).tailWasteFt,
                },
                inputUom: input.inputUom ?? String(material.consumptionUnit),
                inputQuantity: input.quantity,
            });

            if (!conversion.ok) {
                throw new InventoryOperationError(400, conversion.message);
            }

            const rows = await listManualReservationsForOrder(executor as any, { organizationId, orderId });
            const matching = rows.filter(r => r.status === 'RESERVED' && r.sourceKey === material.sku && r.uom === conversion.baseUom);
            if (matching.length > 1) throw new InventoryOperationError(409, 'Ambiguous active manual reservation; reconcile existing rows first');
            return { material, conversion, before: matching[0]?.qty ?? '0.000000', reservationId: matching[0]?.id ?? null, after: addQty6dp(matching[0]?.qty ?? 0, normalizeQty6dp(conversion.convertedQty)), policy: await loadInventoryPolicyForOrg(organizationId, executor) };
    }
    inventoryOps.register(inventoryWrite({ id: 'inventory.reserveManual', description: 'Add or extend a manual material reservation in base units', transports: [{ method: 'POST', path: '/api/orders/:orderId/manual-reservations' }], input: manualInput,
        available: (a, tx) => familyAdmin(a) && reservationEnabled(a, tx), authorize: requireReservationOrder, version: '1', effects: ['Insert or increment the reviewed manual reservation; no on-hand stock change'],
        async preview(a, i, tx) { const details = await prepareManual(a.organizationId, i, tx); return { revision: materialRevision(details), summary: `Reserve ${details.after} ${details.conversion.baseUom} total for ${details.material.sku}`, details }; },
        async execute({ organizationId, userId: createdByUserId }, i, tx) { const { material, conversion } = await prepareManual(organizationId, i, tx), { orderId } = i;
            const created = await createManualReservation(tx as any, {
                organizationId,
                orderId,
                sourceKey: String((material as any).sku),
                uom: String(conversion.baseUom),
                qty: conversion.convertedQty,
                createdByUserId,
            });

            const hydrated = await getManualReservationById(tx as any, {
                organizationId,
                orderId,
                reservationId: String((created as any).id),
            });

            return hydrated ?? created;
        } }));
    app.post("/api/orders/:orderId/manual-reservations", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {
            if (!await requireInventoryReservationsNotOff(req, res)) return;
            res.json({ success: true, data: await db.transaction(tx => inventoryOps.execute('inventory.reserveManual', inventoryActor(req), { ...req.body, orderId: req.params.orderId }, tx)) });
        } catch (error) {
            if (error instanceof InventoryOperationError) return res.status(error.status).json({ message: error.message });
            const err: any = error;
            res.status(500).json({ message: err?.message ?? "Failed to create manual reservation" });
        }
    });

    inventoryOps.register(inventoryWrite({ id: 'inventory.deleteManual', description: 'Delete one manual reservation', transports: [{ method: 'DELETE', path: '/api/orders/:orderId/manual-reservations/:reservationId' }], input: reservationOrderInput.extend({ reservationId: z.string().min(1) }),
        available: (a, tx) => familyAdmin(a) && reservationEnabled(a, tx), authorize: requireReservationOrder, version: '1', effects: ['Delete only this manual reservation; no stock adjustment'],
        async preview({ organizationId }, i, tx) { const row = await getManualReservationById((tx ?? db) as any, { organizationId, ...i }); if (!row) throw new InventoryOperationError(404, 'Manual reservation not found');
            const details = { id: row.id, orderId: row.orderId, sourceKey: row.sourceKey, status: row.status, uom: row.uom, qty: row.qty }; return { revision: materialRevision([row.updatedAt, details]), summary: `Delete manual reservation of ${row.qty} ${row.uom} for ${row.sourceKey}`, details }; },
        async execute({ organizationId }, i, tx) { const count = await deleteManualReservation(tx as any, { organizationId, ...i }); if (!count) throw new InventoryOperationError(404, 'Manual reservation not found'); return count; } }));
    app.delete("/api/orders/:orderId/manual-reservations/:reservationId", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
        try {
            const policy = await requireInventoryReservationsNotOff(req, res);
            if (!policy) return;

            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) return res.status(500).json({ message: "Missing organization context" });

            const orderId = String(req.params.orderId);
            const reservationId = String(req.params.reservationId);

            const [order] = await db
                .select({ id: orders.id })
                .from(orders)
                .where(and(eq(orders.organizationId, organizationId), eq(orders.id, orderId)))
                .limit(1);

            if (!order) return res.status(404).json({ message: "Order not found" });

            const deletedCount = await db.transaction(tx => inventoryOps.execute('inventory.deleteManual', inventoryActor(req), { orderId, reservationId }, tx));
            if (deletedCount === 0) return res.status(404).json({ message: "Manual reservation not found" });

            res.json({ success: true, deletedCount });
        } catch (error) {
            if (error instanceof InventoryOperationError) return res.status(error.status).json({ message: error.message });
            const err: any = error;
            res.status(500).json({ message: err?.message ?? "Failed to delete manual reservation" });
        }
    });

    // Job file routes
    app.get('/api/jobs/:id/files', isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const files = await staffOps.read(jobFileList.id, staffActorFromRequest(req), { jobId: req.params.id });
            res.json({ success: true, data: files });
        } catch (error) {
            console.error('Error fetching job files:', error);
            res.status(error instanceof StaffOperationError ? error.status : 500).json({ error: 'Failed to fetch job files' });
        }
    });

    app.post('/api/jobs/:id/files', isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const userId = getUserId(req.user);
            if (!userId) {
                return res.status(401).json({ error: 'User not authenticated' });
            }
            const organizationId = getRequestOrganizationId(req);
            if (!organizationId) {
                return res.status(400).json({ error: 'Organization context required' });
            }
            const { fileId, role } = req.body;

            if (!fileId) {
                return res.status(400).json({ error: 'fileId is required' });
            }

            const validRoles = ['artwork', 'proof', 'reference', 'customer_po', 'setup', 'output', 'other'];
            if (role && !validRoles.includes(role)) {
                return res.status(400).json({ error: `Invalid role. Must be one of: ${validRoles.join(', ')}` });
            }

            const actor = staffActorFromRequest(req);
            const jobFile = await db.transaction(tx => staffOps.execute(attachJobFile.id, actor, { jobId: req.params.id, attachmentId: fileId, role: role || 'artwork' }, tx));

            res.json({ success: true, data: jobFile });
        } catch (error) {
            console.error('Error attaching file to job:', error);
            res.status(error instanceof StaffOperationError ? error.status : 500).json({ error: 'Failed to attach file to job' });
        }
    });

    app.delete('/api/jobs/:jobId/files/:fileId', isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const actor = staffActorFromRequest(req);
            await db.transaction(tx => staffOps.execute(detachJobFile.id, actor, { jobId: req.params.jobId, linkId: req.params.fileId }, tx));
            res.json({ success: true });
        } catch (error) {
            console.error('Error detaching file from job:', error);
            res.status(error instanceof StaffOperationError ? error.status : 500).json({ error: 'Failed to detach file from job' });
        }
    });

    // PACK C: Bulk download order + line item attachments as zip
    app.get('/api/orders/:orderId/attachments.zip', isAuthenticated, tenantContext, async (req: any, res) => {
        try {
            const { orderId } = req.params;
            const actor = staffActorFromRequest(req);
            const manifest = await staffOps.read(orderArchive.id, actor, { orderId }) as Awaited<ReturnType<typeof orderArchive.read>>;
            const { sendScopedFileArchive } = await import('../services/storage/scopedFileArchive');
            await sendScopedFileArchive({ organizationId: actor.organizationId, files: manifest.files, downloadName: manifest.downloadName, res });
        } catch (error) {
            console.error('[OrderAttachmentsZip:GET] Error:', error);
            if (!res.headersSent) {
                return res.status(error instanceof StaffOperationError ? error.status : 500).json({ error: 'Failed to generate zip archive' });
            }
        }
    });
}
