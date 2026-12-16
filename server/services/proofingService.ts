import { readProofFile } from "./proofFileAccess";
import { buildDefaultProofEmailSubject } from "./proofNotificationTemplate";
import { assertParentOrderInProduction } from "./orderProductionGate";
import { FulfillmentDashboardRepo } from "./fulfillment/repository";
import { findActiveJobForLineItem } from "./productionOwnership";
import { lockWorkflowLines, lockProofWorkflowLines } from "./workflowMutationLock";
import { getOrderCreditHold } from "./orderCreditHoldService";
import { hasOperationalEventScope, recordOperationalDependency } from './operationalDependencyEvents';
import { and, desc, eq, inArray, isNotNull, isNull, ne, notInArray, or, sql } from "drizzle-orm";
import { PDFDocument } from "pdf-lib";

import type {
  ManualApprovalOverrideHistoryEntry,
  ProofApprovalSource,
  ProofArtifactSummary,
  ProofArtifactPreviewStatus,
  ProofDecisionHistoryEntry,
  ProofInputSnapshot,
  ProofQueueSlice,
  ProofQueueStatus,
  ProofVersionHistoryEntry,
  ProofingQueueCounts,
  ProofingQueueResponse,
  ProofingQueueRow,
  ProofingReadModel,
} from "@shared/proofing";
import { GENERATED_PROOF_DESCRIPTION_MARKER } from "@shared/prepressFileClassification";

import {
  assetLinks,
  assets,
  auditLogs,
  customerContacts,
  customers,
  lineItemProofApprovals,
  lineItemProofManualApprovalOverrides,
  lineItemProofVersions,
  proofVersionLineItems,
  lineItemFiles,
  orderAttachments,
  orderAuditLog,
  orderLineItems,
  orders,
  productionJobs,
  proofAccessTokens,
  quoteAttachmentPages,
  lineItemProofEarlyReleases, prepressSessions, userOrganizations, productionRunMembers,
} from "@shared/schema";
import { appendProofNotesPages, generateBasicProofPdfBytes, generateCombinedProofPdfBytes } from "../lib/proofPdf";
import { assetRepository } from "./assets/AssetRepository";
import { assetPreviewGenerator } from "./assets/AssetPreviewGenerator";
import { fileDerivativeRepository } from "../storage/fileDerivative.repo";
import { processPdfAttachmentDerivedData } from "./pdfProcessing";
import { resolveArtworkPreviewLifecycle, type ArtworkPreviewState } from "./proofArtworkPreviewLifecycle";
import { resolveProofPreviewSource, type ProofPreviewCandidate } from "./proofPreviewResolver";
import { ensureSharp, generateImageDerivatives, isSupportedImageType } from "./thumbnailGenerator";
import { storageApplicationService } from "./storage/StorageApplicationService";
import { transitionLineItemWorkflowState } from "./lineItemWorkflowService";
import { resolveActiveProductionOwners } from "./productionOwnership";
import { resolveLineItemProofReleaseGate } from "./proofGateService";
import { isCanceledOrder } from "@shared/operationalState";
import {
  getCanonicalOriginalFileIdentity,
  withOrderOriginalArtworkDisplayFilename,
} from "./originalArtworkFiles";
import { getFileUploadNamingPolicy } from "../prepressFileService";
import { buildPrepressOptionRows } from "../routes/flatStockNesting.shared";
import {
  resolveProductionArtworkSideReadiness,
  resolveArtworkSideIntent,
  resolveProductionSides,
  type ProductionSides,
} from "@shared/productionHydration";
import { getProofArtworkAllocationIssue, resolveProofArtworkLayout } from "@shared/proofArtwork";
import { buildArtworkAllocationStatus } from "@shared/artworkAllocation";
import { lineItemArtworkReadResolver } from "./artwork/LineItemArtworkReadResolver";

function stageProofQueueMutation(organizationId: string,
  lines: readonly { lineItemId: string; requiresPrepress?: boolean | null }[]) {
  if (!hasOperationalEventScope()) return;
  for (const line of lines) recordOperationalDependency({ organizationId, entityId: line.lineItemId,
    dependencies: line.requiresPrepress ? ['proofing.queue', 'prepress.queue'] : ['proofing.queue'], origin: 'staff' });
}

type ProofDecision = "approved" | "rejected" | "revision_requested";
type ProofVersionStatus = "draft" | "awaiting_response" | "approved" | "rejected" | "revision_requested" | "cancelled" | "superseded";
type ProofSyncReason = "order_saved" | "line_item_saved" | "artwork_saved" | "artwork_deleted" | "design_completed" | "upstream_return";
type ProofSendMode = "generated" | "uploaded";

const GENERATED_PROOF_PREVIEW_READY_MARKER = "[proof-preview:ready]";
const GENERATED_PROOF_MISSING_PREVIEW_MARKER = "[proof-preview:missing-preview]";
const GENERATED_PROOF_GENERATION_FAILED_MARKER = "[proof-preview:generation-failed]";
const GENERATED_PROOF_METADATA_ONLY_MARKER = "[proof-preview:metadata-only]";
const GENERATED_PROOF_PREVIEW_ERROR_PREFIX = "[proof-preview-error:";
export const INCOMPLETE_PROOF_MESSAGE = "This proof does not include an artwork preview and cannot be sent to the customer.";

type ArtworkProofSource = {
  sourceType: "attachment" | "asset" | "line_item_file";
  sourceId: string;
  orderId: string;
  orderLineItemId: string;
  orderNumber?: string | null;
  fileRecordId: string | null;
  fileName: string;
  fileUrl: string | null;
  fileSize: number | null;
  sizeBytes: number | null;
  mimeType: string | null;
  description: string | null;
  originalFilename: string | null;
  storedFilename: string | null;
  relativePath: string | null;
  storageProvider: string | null;
  extension: string | null;
  checksum: string | null;
  thumbKey: string | null;
  previewKey: string | null;
  thumbStatus?: string | null;
  thumbError?: string | null;
  thumbnailRelativePath: string | null;
  thumbnailGeneratedAt: Date | null;
  thumbnailUrl: string | null;
  pagePreviewFileRecordId?: string | null;
  pageThumbFileRecordId?: string | null;
  uploadedByUserId: string | null;
  uploadedByName: string | null;
  updatedAt: Date | null;
  assetPreviewStatus?: "pending" | "ready" | "failed" | null;
  assetPreviewError?: string | null;
  canonicalPreviewState?: "pending" | "ready" | "failed" | null;
  canonicalPreviewError?: string | null;
  canonicalPreviewUpdatedAt?: Date | null;
  side?: "front" | "back" | "both" | "na";
  productionQuantity?: number | null;
  productionGroupId?: string | null;
};

export type EligibleProofArtworkSource = {
  id: string;
  canonicalArtworkId?: string | null;
  revisionRole?: string | null;
  sourceType: "line_item_artwork" | "line_item_asset" | "line_item_file";
  sourceId: string;
  attachmentId: string | null;
  fileRecordId: string | null;
  fileName: string;
  originalFilename: string | null;
  mimeType: string | null;
  fileUrl: string | null;
  thumbnailUrl: string | null;
  previewUrl: string | null;
  displayFilename?: string | null;
  computedDisplayFilename?: string | null;
  role: string | null;
  side: "front" | "back" | "both" | "na";
  productionQuantity?: number | null;
  productionGroupId?: string | null;
  previewStatus: "ready" | "missing_preview" | "generation_failed";
  previewState: ArtworkPreviewState;
  previewLastStateChangeAt: string | null;
  previewRetryAllowed: boolean;
  previewFailureReason: string | null;
  previewMessage: string;
  previewRetryAfterMs: number | null;
  recoveryAction: "generate_preview" | null;
  eligible: boolean;
  eligibilityReason: string | null;
};

export type ProofArtworkPreparation = {
  totalQuantity: number | null;
  artworkCount: number;
  allocationMode: "one_each_per_file" | "same_quantity_each" | "unspecified";
  allocationIssue: string | null;
  sources: Array<EligibleProofArtworkSource & { allocatedQuantity: number | null }>;
};

type LoadedProofSnapshotLineItem = {
  lineItemId: string;
  orderId: string;
  orderNumber: string | null;
  lineItemLabel: string;
  width: string | null;
  height: string | null;
  quantity: number;
  specsJson: Record<string, any> | null;
  optionSelectionsJson: Record<string, any> | null;
  pbv2SnapshotJson: Record<string, any> | null;
  selectedOptions: Array<{
    optionId: string;
    optionName: string;
    value: string | number | boolean;
    note?: string;
    setupCost: number;
    calculatedCost: number;
  }>;
  materialUsages: Array<{
    materialId?: string;
    materialName?: string;
    quantityUsed?: number;
    unitOfMeasure?: string;
  }>;
  updatedAt: Date;
};

type ProofArtifactAttachmentRow = {
  relativePath?: string | null;
  storageProvider?: string | null;
  id: string;
  fileName: string;
  mimeType: string | null;
  description: string | null;
  fileRecordId: string | null;
  fileUrl?: string | null;
  thumbKey: string | null;
  previewKey: string | null;
  thumbnailUrl: string | null;
  pagePreviewCount: number;
  pageThumbCount: number;
};

type ResolvedProofPreview = {
  kind: "image" | "pdf" | "unavailable";
  preview: { bytes: Buffer; mimeType: string | null; fileName: string } | null;
  previewStatus: ProofArtifactPreviewStatus;
  previewError: string | null;
  reason: string | null;
};

function proofArtifactIsCustomerSendable(artifact: ProofArtifactSummary | null | undefined) {
  return artifact?.previewStatus === "ready";
}

function parseGeneratedPreviewStatusFromDescription(description: string | null | undefined): ProofArtifactPreviewStatus | null {
  const normalized = String(description || "");
  if (normalized.includes(GENERATED_PROOF_PREVIEW_READY_MARKER)) return "ready";
  if (normalized.includes(GENERATED_PROOF_MISSING_PREVIEW_MARKER)) return "missing_preview";
  if (normalized.includes(GENERATED_PROOF_GENERATION_FAILED_MARKER)) return "generation_failed";
  if (normalized.includes(GENERATED_PROOF_METADATA_ONLY_MARKER)) return "metadata_only";
  return null;
}

function parseGeneratedPreviewErrorFromDescription(description: string | null | undefined): string | null {
  const normalized = String(description || "");
  const startIndex = normalized.indexOf(GENERATED_PROOF_PREVIEW_ERROR_PREFIX);
  if (startIndex < 0) return null;

  const remainder = normalized.slice(startIndex + GENERATED_PROOF_PREVIEW_ERROR_PREFIX.length);
  const endIndex = remainder.indexOf("]");
  if (endIndex < 0) return null;

  const parsed = remainder.slice(0, endIndex).trim();
  return parsed.length > 0 ? parsed : null;
}

function derivePreviewStatusFromSource(source: ArtworkProofSource | null): { status: ProofArtifactPreviewStatus; error: string | null } {
  if (!source) {
    return { status: "missing_preview", error: "No artwork attachment is available for preview generation." };
  }
  const lifecycle = deriveArtworkPreviewLifecycle(source);
  if (lifecycle.state === "available") return { status: "ready", error: null };
  if (lifecycle.state === "failed" || lifecycle.state === "timed_out") {
    return { status: "generation_failed", error: lifecycle.staffMessage };
  }
  return { status: "missing_preview", error: lifecycle.staffMessage };
}

function deriveArtworkPreviewLifecycle(source: ArtworkProofSource) {
  const mime = String(source.mimeType || "").toLowerCase();
  const supported = mime.startsWith("image/png") || mime.startsWith("image/jpeg") || mime.startsWith("image/jpg") || mime === "application/pdf";
  const hasPreview = sourceHasUsablePreviewDerivative(source);
  const sourceAvailable = Boolean(source.fileRecordId || source.fileUrl || source.relativePath);
  const pending = source.canonicalPreviewState === "pending" ||
    source.assetPreviewStatus === "pending" ||
    source.thumbStatus === "thumb_pending";
  const failed = source.canonicalPreviewState === "failed" ||
    source.assetPreviewStatus === "failed" ||
    source.thumbStatus === "thumb_failed";
  const error = source.canonicalPreviewError || source.assetPreviewError || source.thumbError || null;
  const updatedAt = source.canonicalPreviewUpdatedAt || source.thumbnailGeneratedAt || source.updatedAt;
  return resolveArtworkPreviewLifecycle({ hasPreview, isSupported: supported, sourceAvailable, pending, failed, error, updatedAt });
}

type AutoSyncProofResult =
  | { status: "not_required" | "awaiting_creation" }
  | { status: "invalidated"; toState: string };

type PreviewDerivativeGenerationResult = {
  sourceType: ArtworkProofSource["sourceType"];
  sourceId: string;
  derivativeStatus: "ready" | "pending" | "failed";
  previewStatus: ProofArtifactPreviewStatus;
  sourceFileName: string;
  message: string;
};

function throwProofingConflict(message: string): never {
  throw Object.assign(new Error(message), { statusCode: 409 });
}

function throwProofingBadRequest(message: string): never {
  throw Object.assign(new Error(message), { statusCode: 400 });
}

function isPdfCompatibleArtworkMime(mimeType: string | null | undefined) {
  const normalized = String(mimeType || "").toLowerCase();
  return normalized.includes("pdf") || /(illustrator|postscript)/i.test(normalized);
}

function sourceHasUsablePreviewDerivative(source: ArtworkProofSource | null) {
  if (!source) return false;
  return Boolean(
    source.previewKey ||
    source.thumbKey ||
    source.thumbnailUrl ||
    source.pagePreviewFileRecordId ||
    source.pageThumbFileRecordId,
  );
}

const previewGenerationRuns = new Map<string, Promise<PreviewDerivativeGenerationResult>>();

function isSupportedProofArtworkSource(source: {
  fileName?: string | null;
  mimeType?: string | null;
  fileRecordId?: string | null;
  fileUrl?: string | null;
  relativePath?: string | null;
  previewKey?: string | null;
  thumbKey?: string | null;
  thumbnailUrl?: string | null;
  pagePreviewFileRecordId?: string | null;
  pageThumbFileRecordId?: string | null;
}) {
  const mime = String(source.mimeType || "").toLowerCase();
  const fileName = String(source.fileName || "").toLowerCase();
  const hasReadableReference = Boolean(
    source.fileRecordId ||
    source.fileUrl ||
    source.relativePath ||
    source.previewKey ||
    source.thumbKey ||
    source.thumbnailUrl ||
    source.pagePreviewFileRecordId ||
    source.pageThumbFileRecordId,
  );

  if (!hasReadableReference) {
    return { eligible: false, reason: "missing file reference" };
  }

  const supported =
    mime.startsWith("image/") ||
    mime.includes("pdf") ||
    /(illustrator|postscript)/i.test(mime) ||
    /\.(png|jpe?g|webp|tiff?|pdf|ai|eps)$/i.test(fileName);

  if (!supported) {
    return { eligible: false, reason: "unsupported file type" };
  }

  return { eligible: true, reason: null };
}

function buildPreviewGenerationUnavailableMessage(source: ArtworkProofSource) {
  if (isPdfCompatibleArtworkMime(source.mimeType)) {
    return "Preview generation for PDF artwork is not available in this runtime.";
  }

  return "Preview generation failed. Upload a manual proof or retry once image preview generation is available.";
}

function buildAttachmentPreviewGenerationFailureMessage(source: ArtworkProofSource) {
  const rawError = String(source.thumbError || "").trim();
  if (/dependencies unavailable|pdfjs unavailable|canvas unavailable|sharp unavailable/i.test(rawError)) {
    return buildPreviewGenerationUnavailableMessage(source);
  }
  if (rawError.length > 0) {
    return `Preview generation failed. ${rawError}`;
  }
  return "Preview generation failed. Upload a manual proof or check the artwork attachment.";
}

function buildAssetPreviewGenerationFailureMessage(source: ArtworkProofSource) {
  const rawError = String(source.assetPreviewError || "").trim();
  if (/unsupported|unavailable|missing/i.test(rawError)) {
    return buildPreviewGenerationUnavailableMessage(source);
  }
  if (rawError.length > 0) {
    return `Preview generation failed. ${rawError}`;
  }
  return "Preview generation failed. Upload a manual proof or check the linked artwork asset.";
}

function normalizeProofingWriteError(error: any): never {
  if (error?.statusCode) {
    throw error;
  }

  if (error?.code === "23505") {
    if (error?.constraint === "line_item_proof_versions_active_review_uidx") {
      throwProofingConflict("Another proof version is already awaiting response");
    }

    if (error?.constraint === "line_item_proof_versions_line_item_version_uidx") {
      throwProofingConflict("Proof version numbering conflicted with another write; retry the action");
    }

    if (error?.constraint === "line_item_proof_approvals_version_uidx") {
      throwProofingConflict("A response has already been recorded for this proof version");
    }

    if (error?.constraint === "line_item_proof_manual_approval_overrides_version_uidx") {
      throwProofingConflict("A manual approval override has already been recorded for this proof version");
    }
  }

  throw error;
}

async function supersedeProofVersions(tx: any, args: {
  organizationId: string;
  orderId: string;
  lineItemId: string;
  statuses: ProofVersionStatus[];
  proofVersionIds?: string[];
  actorUserId?: string | null;
  reason?: string | null;
}) {
  const existing = await tx
    .select({
      id: lineItemProofVersions.id,
      versionNumber: lineItemProofVersions.versionNumber,
      status: lineItemProofVersions.status,
    })
    .from(lineItemProofVersions)
    .where(
      and(
        eq(lineItemProofVersions.organizationId, args.organizationId),
        eq(lineItemProofVersions.lineItemId, args.lineItemId),
        inArray(lineItemProofVersions.status, args.statuses),
        args.proofVersionIds ? inArray(lineItemProofVersions.id, args.proofVersionIds) : undefined,
      ),
    );

  if (existing.length === 0) {
    return [];
  }

  await tx
    .update(lineItemProofVersions)
    .set({
      status: "superseded",
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(lineItemProofVersions.organizationId, args.organizationId),
        eq(lineItemProofVersions.lineItemId, args.lineItemId),
        inArray(lineItemProofVersions.status, args.statuses),
        args.proofVersionIds ? inArray(lineItemProofVersions.id, args.proofVersionIds) : undefined,
      ),
    );

  for (const version of existing) {
    await appendProofingEvent(tx, {
      organizationId: args.organizationId,
      orderId: args.orderId,
      lineItemId: args.lineItemId,
      eventType: "proof_superseded",
      actorUserId: args.actorUserId ?? null,
      payload: {
        proofVersionId: version.id,
        versionNumber: version.versionNumber,
        previousProofStatus: version.status,
        newProofStatus: "superseded",
        reason: args.reason ?? null,
      },
    });
  }

  return existing;
}

async function supersedeObsoleteDraftVersions(tx: any, args: {
  organizationId: string;
  orderId: string;
  lineItemId: string;
  actorUserId?: string | null;
  reason?: string | null;
}) {
  return supersedeProofVersions(tx, {
    ...args,
    statuses: ["draft"],
  });
}

async function supersedeActionableProofVersions(tx: any, args: {
  organizationId: string;
  orderId: string;
  lineItemId: string;
  actorUserId?: string | null;
  reason?: string | null;
}) {
  return supersedeProofVersions(tx, {
    ...args,
    statuses: ["draft", "awaiting_response"],
  });
}

async function cancelActionableProofVersions(tx: any, args: {
  organizationId: string;
  orderId: string;
  lineItemId: string;
  actorUserId?: string | null;
  reason?: string | null;
}) {
  const existing = await tx
    .select({
      id: lineItemProofVersions.id,
      versionNumber: lineItemProofVersions.versionNumber,
      status: lineItemProofVersions.status,
    })
    .from(lineItemProofVersions)
    .where(
      and(
        eq(lineItemProofVersions.organizationId, args.organizationId),
        eq(lineItemProofVersions.lineItemId, args.lineItemId),
        inArray(lineItemProofVersions.status, ["draft", "awaiting_response"]),
      ),
    );

  if (existing.length === 0) {
    return [];
  }

  await tx
    .update(lineItemProofVersions)
    .set({
      status: "cancelled",
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(lineItemProofVersions.organizationId, args.organizationId),
        eq(lineItemProofVersions.lineItemId, args.lineItemId),
        inArray(lineItemProofVersions.status, ["draft", "awaiting_response"]),
      ),
    );

  for (const version of existing) {
    await appendProofingEvent(tx, {
      organizationId: args.organizationId,
      orderId: args.orderId,
      lineItemId: args.lineItemId,
      eventType: version.status === "draft" ? "proof_draft_cancelled" : "proof_version_cancelled",
      actorUserId: args.actorUserId ?? null,
      payload: {
        proofVersionId: version.id,
        versionNumber: version.versionNumber,
        previousProofStatus: version.status,
        newProofStatus: "cancelled",
        reason: args.reason ?? null,
      },
    });
  }

  return existing;
}

function isActionableProofStatus(status: string | null | undefined): status is "draft" | "awaiting_response" {
  return status === "draft" || status === "awaiting_response";
}

function isBlockedPendingProofApproval(args: {
  workflowState: string;
  requiresProofApproval: boolean;
  approvedProofVersionId: string | null;
  currentActionableProofVersion: ProofVersionHistoryEntry | null;
}) {
  return (
    args.requiresProofApproval &&
    !args.approvedProofVersionId &&
    (args.workflowState === "awaiting_proof_approval" || args.currentActionableProofVersion?.status === "awaiting_response")
  );
}

function normalizeProofingWorkflowState(value: string): ProofingReadModel["workflowState"] {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (
    normalized === "new" ||
    normalized === "needs_design" ||
    normalized === "in_design" ||
    normalized === "awaiting_proof_approval" ||
    normalized === "ready_for_prepress" ||
    normalized === "in_prepress" ||
    normalized === "ready_for_production" ||
    normalized === "in_production" ||
    normalized === "completed" ||
    normalized === "on_hold" ||
    normalized === "canceled"
  ) {
    return normalized;
  }

  throw Object.assign(new Error(`Invalid line item workflow state for proofing: ${value}`), { statusCode: 409 });
}

export function deriveProofResponseWorkflowState(args: { decision: ProofDecision; requiresPrepress: boolean }) {
  if (args.decision === "approved") {
    return args.requiresPrepress ? "ready_for_prepress" : "ready_for_production";
  }

  return "needs_design";
}

export function deriveProofRecoveryWorkflowTransition(args: {
  lineItemId: string;
  workflowState: string;
  requiresPrepress: boolean;
  proofGateAllowed: boolean;
  lifecycleStatus?: string | null;
  activeOwnerJobId?: string | null;
  activeOwnerStationKey?: string | null;
  activeOwnerStepKey?: string | null;
}) {
  const currentState = normalizeProofingWorkflowState(args.workflowState);
  const toState = currentState === "awaiting_proof_approval" && args.proofGateAllowed
    ? deriveProofResponseWorkflowState({ decision: "approved", requiresPrepress: args.requiresPrepress })
    : currentState;
  return {
    lineItemId: args.lineItemId,
    fromState: currentState,
    toState,
    lifecycleStatus: args.lifecycleStatus ?? null,
    activeOwnerJobId: args.activeOwnerJobId ?? null,
    activeOwnerStationKey: args.activeOwnerStationKey ?? null,
    activeOwnerStepKey: args.activeOwnerStepKey ?? null,
    ownershipAction: "none" as const,
  };
}

export async function reconcileLineItemProofGateRelease(tx: any, args: {
  organizationId: string;
  lineItemId: string;
  actorUserId?: string | null;
  source: string;
}) {
  const lineItem = await loadProofLineItem(tx, {
    organizationId: args.organizationId,
    lineItemId: args.lineItemId,
  });
  const proofGate = await resolveLineItemProofReleaseGate(tx, {
    organizationId: args.organizationId,
    lineItemId: lineItem.lineItemId,
  });

  if (!proofGate.allowed) {
    throwProofingConflict(proofGate.blockedReason || "Proof gate remains unresolved");
  }

  const recovery = deriveProofRecoveryWorkflowTransition({
    lineItemId: lineItem.lineItemId,
    workflowState: lineItem.workflowState,
    requiresPrepress: lineItem.requiresPrepress,
    proofGateAllowed: proofGate.allowed,
    lifecycleStatus: lineItem.lifecycleStatus,
  });

  const physicalTarget = ["ready_for_production", "in_production"].includes(recovery.toState);
  const financiallyHeld = physicalTarget && (await getOrderCreditHold(tx, { organizationId: args.organizationId, orderId: lineItem.orderId })).creditHold.held;
  // Approving/reconciling an already queued item must not undo the proof or
  // restart production. Start/handoff still rechecks the financial gate.
  if (financiallyHeld) return { ...recovery, toState: recovery.fromState };
  return transitionLineItemWorkflowState(tx, {
    organizationId: args.organizationId,
    lineItemId: lineItem.lineItemId,
    toState: financiallyHeld ? "ready_for_prepress" : recovery.toState,
    actorUserId: args.actorUserId ?? null,
    metadata: { source: args.source, proofGateAllowed: proofGate.allowed },
  });
}

type LoadedProofLineItem = {
  lineItemId: string;
  orderId: string;
  organizationId: string;
  orderState: string | null;
  orderStatus: string | null;
  orderCanceledAt: string | Date | null;
  workflowState: string;
  lifecycleStatus: string | null;
  requiresPrepress: boolean;
  requiresProofApproval: boolean;
  approvedProofVersionId: string | null;
  sortOrder: number;
  updatedAt: Date;
};

type LoadedProofQueueLineItem = LoadedProofLineItem & {
  orderNumber: string | null;
  customerDisplayName: string | null;
  lineItemLabel: string;
  packageLabel: string;
  jobLabel: string | null;
  poNumber: string | null;
  dueDate: string | Date | null;
  activeOwnerJobId?: string | null;
  activeOwnerStationKey?: string | null;
  activeOwnerStepKey?: string | null;
  productionJobId?: string | null;
};

async function loadProofLineItem(tx: any, args: { organizationId: string; lineItemId: string }): Promise<LoadedProofLineItem> {
  const [row] = await tx
    .select({
      lineItemId: orderLineItems.id,
      orderId: orderLineItems.orderId,
      organizationId: orders.organizationId,
      orderState: orders.state,
      orderStatus: orders.status,
      orderCanceledAt: orders.canceledAt,
      workflowState: orderLineItems.workflowState,
      lifecycleStatus: orderLineItems.status,
      requiresPrepress: orderLineItems.requiresPrepress,
      requiresProofApproval: orderLineItems.requiresProofApproval,
      approvedProofVersionId: orderLineItems.approvedProofVersionId,
      sortOrder: orderLineItems.sortOrder,
      updatedAt: orderLineItems.updatedAt,
    })
    .from(orderLineItems)
    .innerJoin(orders, eq(orderLineItems.orderId, orders.id))
    .where(and(eq(orderLineItems.id, args.lineItemId), eq(orders.organizationId, args.organizationId)))
    .limit(1);

  if (!row) {
    throw Object.assign(new Error("Line item not found"), { statusCode: 404 });
  }

  return {
    ...row,
    requiresPrepress: Boolean(row.requiresPrepress),
    requiresProofApproval: Boolean(row.requiresProofApproval),
  };
}

function trimNullable(value: string | null | undefined): string | null {
  const trimmed = String(value ?? "").trim();
  return trimmed.length > 0 ? trimmed : null;
}

function toIsoString(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  return new Date(value).toISOString();
}

function maxIsoTimestamp(values: Array<string | null | undefined>): string {
  let maxTimestamp = Number.NEGATIVE_INFINITY;

  for (const value of values) {
    if (!value) continue;
    const timestamp = new Date(value).getTime();
    if (Number.isFinite(timestamp) && timestamp > maxTimestamp) {
      maxTimestamp = timestamp;
    }
  }

  return Number.isFinite(maxTimestamp) ? new Date(maxTimestamp).toISOString() : new Date(0).toISOString();
}

function formatProofVersionLabel(versionNumber: number): string {
  return `Proof v${versionNumber}`;
}

function parseNullableNumber(value: unknown): number | null {
  if (value == null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function buildDisplaySizeLabel(width: number | null, height: number | null): string | null {
  if (width != null && height != null) {
    return `${width}" x ${height}"`;
  }
  if (width != null) return `${width}" wide`;
  if (height != null) return `${height}" high`;
  return null;
}

function pickSpecValue(specsJson: Record<string, any> | null | undefined, candidates: string[]): string | null {
  if (!specsJson || typeof specsJson !== "object") return null;
  const lowered = new Map(Object.entries(specsJson).map(([key, value]) => [key.toLowerCase(), value]));
  for (const candidate of candidates) {
    const value = lowered.get(candidate.toLowerCase());
    if (value == null) continue;
    const normalized = String(value).trim();
    if (normalized) return normalized;
  }
  return null;
}

export function buildProofFinishingSummary(lineItem: LoadedProofSnapshotLineItem): string[] {
  const facts: string[] = [];
  const pushFact = (label: string, value: unknown) => {
    const normalized = String(value ?? "").trim();
    if (!normalized) return;
    const fact = `${label}: ${normalized}`;
    if (!facts.includes(fact)) facts.push(fact);
  };

  for (const option of buildPrepressOptionRows(lineItem)) {
    if (/^(print\s*)?sides?$/i.test(option.optionLabel.trim())) continue;
    pushFact(option.optionLabel, option.selectedLabel);
  }

  for (const usage of Array.isArray(lineItem.materialUsages) ? lineItem.materialUsages : []) {
    const materialName = String(usage?.materialName ?? "").trim();
    if (!materialName) continue;
    const qty = usage?.quantityUsed != null ? Number(usage.quantityUsed) : null;
    const uom = String(usage?.unitOfMeasure ?? "").trim();
    pushFact("Material", qty != null && Number.isFinite(qty) ? `${materialName} (${qty}${uom ? ` ${uom}` : ""})` : materialName);
  }

  pushFact("Laminate", pickSpecValue(lineItem.specsJson, ["laminate", "lamination", "laminateType"]));
  pushFact("Cut", pickSpecValue(lineItem.specsJson, ["cut", "cutType", "trim", "trimType"]));
  pushFact("Hem", pickSpecValue(lineItem.specsJson, ["hem", "hemming"]));
  pushFact("Grommets", pickSpecValue(lineItem.specsJson, ["grommets", "grommetSpacing"]));
  return facts.slice(0, 8);
}

async function loadProofSnapshotLineItem(tx: any, args: { organizationId: string; lineItemId: string }): Promise<LoadedProofSnapshotLineItem> {
  const [row] = await tx
    .select({
      lineItemId: orderLineItems.id,
      orderId: orderLineItems.orderId,
      orderNumber: orders.orderNumber,
      lineItemLabel: orderLineItems.description,
      width: orderLineItems.width,
      height: orderLineItems.height,
      quantity: orderLineItems.quantity,
      specsJson: orderLineItems.specsJson,
      optionSelectionsJson: orderLineItems.optionSelectionsJson,
      pbv2SnapshotJson: orderLineItems.pbv2SnapshotJson,
      selectedOptions: orderLineItems.selectedOptions,
      materialUsages: orderLineItems.materialUsages,
      updatedAt: orderLineItems.updatedAt,
    })
    .from(orderLineItems)
    .innerJoin(orders, eq(orderLineItems.orderId, orders.id))
    .where(and(eq(orderLineItems.id, args.lineItemId), eq(orders.organizationId, args.organizationId)))
    .limit(1);

  if (!row) {
    throw Object.assign(new Error("Line item not found"), { statusCode: 404 });
  }

  return {
    ...row,
    specsJson: (row.specsJson as Record<string, any> | null) ?? null,
    optionSelectionsJson: (row.optionSelectionsJson as Record<string, any> | null) ?? null,
    pbv2SnapshotJson: (row.pbv2SnapshotJson as Record<string, any> | null) ?? null,
    selectedOptions: Array.isArray(row.selectedOptions) ? row.selectedOptions as LoadedProofSnapshotLineItem["selectedOptions"] : [],
    materialUsages: Array.isArray(row.materialUsages) ? row.materialUsages as LoadedProofSnapshotLineItem["materialUsages"] : [],
  };
}

function buildSelectedOptionMap(lineItem: LoadedProofSnapshotLineItem): Record<string, string> {
  const map: Record<string, string> = {};
  for (const option of buildPrepressOptionRows(lineItem)) {
    map[option.optionLabel] = option.selectedLabel;
  }
  // Include material usages as "Material" entries when not already set by selectedOptions
  for (const usage of Array.isArray(lineItem.materialUsages) ? lineItem.materialUsages : []) {
    const materialName = String(usage?.materialName ?? "").trim();
    if (!materialName) continue;
    const key = "Material";
    if (!map[key]) map[key] = materialName;
  }
  return map;
}

export async function buildProofInputSnapshot(tx: any, args: {
  organizationId: string;
  lineItemId: string;
  selectedArtworkSourceIds?: string[] | null;
}): Promise<ProofInputSnapshot> {
  const lineItem = await loadProofSnapshotLineItem(tx, args);
  const source = await loadLatestArtworkProofSource(tx, {
    organizationId: args.organizationId,
    lineItemId: args.lineItemId,
    selectedSourceIds: args.selectedArtworkSourceIds ?? null,
  });
  const finishedWidth = parseNullableNumber(lineItem.width);
  const finishedHeight = parseNullableNumber(lineItem.height);
  const printSides = resolveProductionSides(lineItem);
  const artworkIntent = resolveArtworkSideIntent(lineItem);
  const snapshotBasisAt = maxIsoTimestamp([
    toIsoString(lineItem.updatedAt),
    toIsoString(source?.updatedAt ?? null),
  ]);

  return {
    lineItemId: lineItem.lineItemId,
    orderId: lineItem.orderId,
    orderNumber: lineItem.orderNumber,
    lineItemLabel: lineItem.lineItemLabel,
    sourceArtwork: source
      ? {
          sourceType: source.sourceType,
          sourceId: source.sourceId,
          fileRecordId: source.fileRecordId ?? null,
          fileName: source.originalFilename || source.fileName,
          mimeType: source.mimeType ?? null,
          fileUrl: source.fileUrl ?? null,
        }
      : null,
    finishedWidth,
    finishedHeight,
    displaySizeLabel: buildDisplaySizeLabel(finishedWidth, finishedHeight),
    quantity: Number.isFinite(lineItem.quantity) ? lineItem.quantity : null,
    printSides,
    printSidesApplicable: buildPrepressOptionRows(lineItem).some((row) => /\b(sides?|double sided)\b/i.test(row.optionLabel)),
    useSameArtworkBothSides: artworkIntent.useSameArtworkBothSides,
    sameArtworkFileId: artworkIntent.sameArtworkFileId,
    finishingSummary: buildProofFinishingSummary(lineItem),
    selectedOptionMap: buildSelectedOptionMap(lineItem),
    snapshotBasisAt,
    lineItemUpdatedAt: toIsoString(lineItem.updatedAt),
    sourceUpdatedAt: toIsoString(source?.updatedAt ?? null),
    preflightStatus: "not_run",
  };
}

async function loadProofAttachment(tx: any, args: { organizationId: string; attachmentId: string }): Promise<ProofArtifactAttachmentRow> {
  const [attachment] = await tx
    .select({
      id: orderAttachments.id,
      fileName: orderAttachments.fileName,
      mimeType: orderAttachments.mimeType,
      description: orderAttachments.description,
      fileRecordId: orderAttachments.fileRecordId,
      fileUrl: orderAttachments.fileUrl,
      relativePath: orderAttachments.relativePath,
      storageProvider: orderAttachments.storageProvider,
      thumbKey: orderAttachments.thumbKey,
      previewKey: orderAttachments.previewKey,
      thumbnailUrl: orderAttachments.thumbnailUrl,
      pagePreviewCount: sql<number>`(
        select count(*)::int from ${quoteAttachmentPages}
        where ${quoteAttachmentPages.attachmentId} = ${orderAttachments.id}
          and ${quoteAttachmentPages.previewFileRecordId} is not null
      )`,
      pageThumbCount: sql<number>`(
        select count(*)::int from ${quoteAttachmentPages}
        where ${quoteAttachmentPages.attachmentId} = ${orderAttachments.id}
          and ${quoteAttachmentPages.thumbFileRecordId} is not null
      )`,
    })
    .from(orderAttachments)
    .innerJoin(orders, eq(orderAttachments.orderId, orders.id))
    .where(and(eq(orderAttachments.id, args.attachmentId), eq(orders.organizationId, args.organizationId)))
    .limit(1);

  if (!attachment) {
    throw Object.assign(new Error("Proof attachment not found"), { statusCode: 404 });
  }

  return attachment;
}

export function buildProofArtifactSummary(args: {
  attachment: ProofArtifactAttachmentRow;
  snapshot: ProofInputSnapshot | null;
}): ProofArtifactSummary {
  const normalizedDescription = String(args.attachment.description || "");
  let artifactKind: ProofArtifactSummary["artifactKind"] = normalizedDescription.includes(GENERATED_PROOF_DESCRIPTION_MARKER)
    ? "generated"
    : "uploaded";

  if (
    artifactKind === "uploaded" &&
    args.snapshot?.sourceArtwork?.fileRecordId &&
    args.attachment.fileRecordId &&
    args.snapshot.sourceArtwork.fileRecordId === args.attachment.fileRecordId
  ) {
    artifactKind = "promoted_artwork";
  }

  const explicitGeneratedPreviewStatus = parseGeneratedPreviewStatusFromDescription(args.attachment.description);
  const explicitGeneratedPreviewError = parseGeneratedPreviewErrorFromDescription(args.attachment.description);
  const mime = String(args.attachment.mimeType || "").toLowerCase();
  const isImage = mime.startsWith("image/");
  const isPdf = mime === "application/pdf";
  const hasDirectFileUrl = Boolean(args.attachment.fileUrl);
  const hasDerivedPreview = Boolean(
    args.attachment.previewKey ||
    args.attachment.thumbKey ||
    args.attachment.thumbnailUrl ||
    args.attachment.pagePreviewCount > 0 ||
    args.attachment.pageThumbCount > 0
  );

  let previewStatus: ProofArtifactPreviewStatus;
  let previewError: string | null = null;

  if (artifactKind === "generated") {
    previewStatus = explicitGeneratedPreviewStatus ?? "metadata_only";
    if (previewStatus !== "ready") {
      previewError = explicitGeneratedPreviewError || "Generated proof does not contain an artwork preview.";
    }
  } else if (hasDerivedPreview || isImage || ((isImage || isPdf) && hasDirectFileUrl)) {
    previewStatus = "ready";
  } else if (isPdf && args.attachment.fileRecordId) {
    previewStatus = "ready";
  } else {
    previewStatus = "missing_preview";
    previewError = "No previewable proof content is available for this attachment.";
  }

  return {
    attachmentId: args.attachment.id,
    artifactKind,
    fileName: args.attachment.fileName,
    mimeType: args.attachment.mimeType ?? null,
    generatedFromSnapshot: artifactKind === "generated",
    previewStatus,
    previewError,
  };
}

async function loadProofPreviewForArtwork(tx: any, args: {
  organizationId: string;
  lineItemId: string;
  fileRecordId: string;
}): Promise<ProofPreviewCandidate | null> {
  const [proofAttachment] = await tx
    .select({
      id: orderAttachments.id,
      fileName: orderAttachments.originalFilename,
      fallbackFileName: orderAttachments.fileName,
      mimeType: orderAttachments.mimeType,
      fileRecordId: orderAttachments.fileRecordId,
      previewKey: orderAttachments.previewKey,
      thumbKey: orderAttachments.thumbKey,
      storageProvider: orderAttachments.storageProvider,
      pagePreviewFileRecordId: sql<string | null>`(
        select ${quoteAttachmentPages.previewFileRecordId}
        from ${quoteAttachmentPages}
        where ${quoteAttachmentPages.attachmentId} = ${orderAttachments.id}
          and ${quoteAttachmentPages.previewFileRecordId} is not null
        order by ${quoteAttachmentPages.pageIndex} asc
        limit 1
      )`,
      pageThumbFileRecordId: sql<string | null>`(
        select ${quoteAttachmentPages.thumbFileRecordId}
        from ${quoteAttachmentPages}
        where ${quoteAttachmentPages.attachmentId} = ${orderAttachments.id}
          and ${quoteAttachmentPages.thumbFileRecordId} is not null
        order by ${quoteAttachmentPages.pageIndex} asc
        limit 1
      )`,
    })
    .from(orderAttachments)
    .innerJoin(orders, eq(orderAttachments.orderId, orders.id))
    .where(
      and(
        eq(orders.organizationId, args.organizationId),
        eq(orderAttachments.orderLineItemId, args.lineItemId),
        eq(orderAttachments.fileRecordId, args.fileRecordId),
        eq(orderAttachments.role, "proof"),
        sql`coalesce(${orderAttachments.description}, '') not like ${`%${GENERATED_PROOF_DESCRIPTION_MARKER}%`}`,
      ),
    )
    .orderBy(desc(orderAttachments.isPrimary), desc(orderAttachments.updatedAt), desc(orderAttachments.createdAt))
    .limit(1);

  if (!proofAttachment) {
    return null;
  }

  return {
    candidateId: `proof:${proofAttachment.id}`,
    fileName: proofAttachment.fileName || proofAttachment.fallbackFileName,
    mimeType: proofAttachment.mimeType ?? null,
    fileRecordId: proofAttachment.fileRecordId ?? null,
    previewStorageKey: proofAttachment.previewKey ?? null,
    thumbStorageKey: proofAttachment.thumbKey ?? null,
    storageProviderHint: proofAttachment.storageProvider ?? null,
    pagePreviewFileRecordId: proofAttachment.pagePreviewFileRecordId ?? null,
    pageThumbFileRecordId: proofAttachment.pageThumbFileRecordId ?? null,
    allowOriginalPdf: true,
  };
}

async function resolveGeneratedProofPreview(tx: any, args: {
  organizationId: string;
  lineItemId: string;
  orderId: string;
  source: ArtworkProofSource | null;
}): Promise<ResolvedProofPreview> {
  const sourceAssessment = derivePreviewStatusFromSource(args.source);
  if (!args.source) {
    return {
      kind: "unavailable",
      preview: null,
      previewStatus: sourceAssessment.status,
      previewError: sourceAssessment.error,
      reason: "no_preview_source",
    };
  }

  const candidates: ProofPreviewCandidate[] = [];
  // A prior proof can supply a preview only for the same original.
  const preferredProofCandidate = args.source.fileRecordId ? await loadProofPreviewForArtwork(tx, {
    organizationId: args.organizationId,
    lineItemId: args.lineItemId,
    fileRecordId: args.source.fileRecordId,
  }) : null;
  if (preferredProofCandidate) {
    candidates.push(preferredProofCandidate);
  }

  candidates.push({
    candidateId: `${args.source.sourceType}:${args.source.sourceId}`,
    fileName: args.source.originalFilename || args.source.fileName,
    mimeType: args.source.mimeType ?? null,
    fileRecordId: args.source.fileRecordId ?? null,
    previewStorageKey: args.source.previewKey ?? null,
    thumbStorageKey: args.source.thumbKey ?? null,
    storageProviderHint: args.source.storageProvider ?? null,
    pagePreviewFileRecordId: args.source.pagePreviewFileRecordId ?? null,
    pageThumbFileRecordId: args.source.pageThumbFileRecordId ?? null,
    allowOriginalPdf: false,
  });

  const resolved = await resolveProofPreviewSource({
    context: {
      organizationId: args.organizationId,
      orderId: args.orderId,
      lineItemId: args.lineItemId,
    },
    candidates,
  });

  if (resolved.kind === "unavailable") {
    return {
      kind: "unavailable",
      preview: null,
      previewStatus: resolved.previewStatus,
      previewError: resolved.previewError || sourceAssessment.error,
      reason: resolved.reason,
    };
  }

  return {
    kind: resolved.kind,
    preview: {
      bytes: resolved.sourceBuffer,
      mimeType: resolved.mimeType,
      fileName: resolved.filename,
    },
    previewStatus: "ready",
    previewError: null,
    reason: null,
  };
}

function resolveGeneratedProofArtworkLayout(snapshot: ProofInputSnapshot, sources: ArtworkProofSource[]) {
  const printSides: ProductionSides = snapshot.printSides ?? "Unknown";
  const canonicalSources = sources.map((source) => ({ ...source, id: source.sourceId }));
  const layout = resolveProofArtworkLayout({
    printSides,
    sources: canonicalSources,
    useSameArtworkBothSides: snapshot.useSameArtworkBothSides === true,
    sameArtworkFileId: snapshot.sameArtworkFileId ?? null,
  });
  if (!layout.complete) {
    throw Object.assign(new Error(layout.warning || "Artwork side assignment is incomplete for this proof."), {
      statusCode: 409,
      code: "proof_artwork_side_assignment_incomplete",
      lineItemId: snapshot.lineItemId,
    });
  }
  return { printSides, ...layout };
}

async function buildGeneratedProofRenderInput(tx: any, args: {
  organizationId: string;
  snapshot: ProofInputSnapshot;
  sources: ArtworkProofSource[];
  generatedAt: Date;
}) {
  const layout = resolveGeneratedProofArtworkLayout(args.snapshot, args.sources);
  const preparation = await getProofArtworkPreparation(tx, {
    organizationId: args.organizationId,
    lineItemId: args.snapshot.lineItemId,
  });
  const allocationBySourceId = new Map(preparation.sources.map((source) => [source.sourceId, source.allocatedQuantity]));
  const selectedAllocations = args.sources.map((source) => ({
    sourceId: source.sourceId,
    allocatedQuantity: allocationBySourceId.get(source.sourceId) ?? null,
  }));
  const allocationIssue = getProofArtworkAllocationIssue(selectedAllocations, preparation.allocationMode, args.snapshot.quantity);
  if (allocationIssue) throw Object.assign(new Error(allocationIssue.message), { statusCode: 409, code: allocationIssue.code });
  console.info("[ProofComposition] sources_resolved", {
    organizationId: args.organizationId,
    lineItemId: args.snapshot.lineItemId,
    selectedSourceCount: args.sources.length,
    sourceIds: selectedAllocations.map((source) => source.sourceId),
    allocationQuantities: selectedAllocations.map((source) => source.allocatedQuantity),
  });
  const artworkPreviews = [];
  let allPreviewsReady = true;
  for (const panel of layout.panels) {
    const resolvedPreview = await resolveGeneratedProofPreview(tx, {
      organizationId: args.organizationId,
      lineItemId: args.snapshot.lineItemId,
      orderId: args.snapshot.orderId,
      source: panel.source,
    });
    allPreviewsReady = allPreviewsReady && resolvedPreview.previewStatus === "ready";
    artworkPreviews.push({
      label: panel.label,
      sourceFileName: panel.source?.originalFilename || panel.source?.fileName || null,
      allocatedQuantity: panel.source ? allocationBySourceId.get(panel.source.sourceId) ?? null : null,
      preview: resolvedPreview.preview,
      previewError: resolvedPreview.previewError,
    });
  }

  return {
    renderInput: {
      orderNumber: args.snapshot.orderNumber,
      lineItemLabel: args.snapshot.lineItemLabel,
      displaySizeLabel: args.snapshot.displaySizeLabel,
      finishedWidth: args.snapshot.finishedWidth,
      finishedHeight: args.snapshot.finishedHeight,
      quantity: args.snapshot.quantity,
      finishingSummary: args.snapshot.finishingSummary,
      printSides: layout.printSides,
      printSidesApplicable: args.snapshot.printSidesApplicable,
      useSameArtworkBothSides: layout.sameArtworkBothSides,
      preflightStatus: args.snapshot.preflightStatus,
      generatedAt: args.generatedAt,
      artworkPreviews,
    },
    allPreviewsReady,
  };
}

async function createGeneratedProofAttachment(tx: any, args: {
  organizationId: string;
  actorUserId: string;
  snapshot: ProofInputSnapshot;
  sources: ArtworkProofSource[];
  pdfNotes?: string | null;
}): Promise<ProofArtifactSummary> {
  const generatedAt = new Date();
  const renderedInput = await buildGeneratedProofRenderInput(tx, {
    organizationId: args.organizationId,
    snapshot: args.snapshot,
    sources: args.sources,
    generatedAt,
  });
  const timestampToken = new Date().toISOString().replace(/[:.]/g, "-");
  const safeLineItem = args.snapshot.lineItemLabel.replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "").toLowerCase() || "line-item";
  const fileName = `${safeLineItem}-proof-${timestampToken}.pdf`;
  const pdfResult = await generateBasicProofPdfBytes({ ...renderedInput.renderInput, pdfNotes: args.pdfNotes });
  const finalizedPdf = await PDFDocument.load(pdfResult.bytes);
  const pageCount = finalizedPdf.getPageCount();
  if (!Number.isInteger(pageCount) || pageCount < 1) {
    throw Object.assign(new Error("Generated proof did not contain any pages."), { statusCode: 500, code: "proof_pdf_page_count_invalid" });
  }
  console.info("[ProofComposition] proof_generated", {
    organizationId: args.organizationId,
    orderId: args.snapshot.orderId,
    lineItemId: args.snapshot.lineItemId,
    selectedSourceCount: args.sources.length,
    sourceIds: args.sources.map((source) => source.sourceId),
    proofPageCount: pageCount,
  });
  const finalPreviewStatus: ProofArtifactPreviewStatus = renderedInput.allPreviewsReady && pdfResult.renderStatus === "ready"
    ? "ready"
    : renderedInput.allPreviewsReady
      ? "generation_failed"
      : "missing_preview";
  const descriptionPreviewMarker = finalPreviewStatus === "ready"
    ? GENERATED_PROOF_PREVIEW_READY_MARKER
    : finalPreviewStatus === "generation_failed"
      ? GENERATED_PROOF_GENERATION_FAILED_MARKER
      : finalPreviewStatus === "missing_preview"
        ? GENERATED_PROOF_MISSING_PREVIEW_MARKER
        : GENERATED_PROOF_METADATA_ONLY_MARKER;
  const descriptionPreviewError = finalPreviewStatus === "ready"
    ? ""
    : ` ${GENERATED_PROOF_PREVIEW_ERROR_PREFIX}One or more assigned artwork previews could not be embedded.]`;

  return persistProofPdfArtifact({ ...args, fileName, bytes: pdfResult.bytes,
    description: `${GENERATED_PROOF_DESCRIPTION_MARKER} ${descriptionPreviewMarker}${descriptionPreviewError} Generated basic proof from persisted line-item truth.` });
}

async function persistProofPdfArtifact(args: {
  organizationId: string; actorUserId: string; snapshot: ProofInputSnapshot;
  fileName: string; bytes: Uint8Array; description: string;
}): Promise<ProofArtifactSummary> {
  const fileName = args.fileName;
  const stored = await storageApplicationService.finalizeUpload({
    organizationId: args.organizationId,
    createdByUserId: args.actorUserId,
    resource: {
      organizationId: args.organizationId,
      resourceType: "order",
      resourceId: args.snapshot.orderId,
      lineItemId: args.snapshot.lineItemId,
    },
    source: {
      kind: "buffer",
      buffer: Buffer.from(args.bytes),
      originalFilename: fileName,
      mimeType: "application/pdf",
    },
    persistLink: async (persistTx, storedResult) => {
      const [created] = await persistTx
        .insert(orderAttachments)
        .values({
          orderId: args.snapshot.orderId,
          orderLineItemId: args.snapshot.lineItemId,
          fileRecordId: storedResult.fileRecord.id,
          uploadedByUserId: args.actorUserId,
          fileName: storedResult.storedObject.originalFilename,
          fileUrl: storedResult.legacyFileUrl,
          fileSize: storedResult.storedObject.sizeBytes,
          mimeType: "application/pdf",
          description: args.description,
          originalFilename: storedResult.storedObject.originalFilename,
          storedFilename: storedResult.storedObject.storedFilename,
          relativePath: storedResult.legacyRelativePath,
          storageProvider: storedResult.legacyStorageProvider as any,
          extension: "pdf",
          sizeBytes: storedResult.storedObject.sizeBytes,
          checksum: storedResult.storedObject.checksum,
          role: "proof",
          side: "na",
          isPrimary: true,
          updatedAt: new Date(),
        })
        .returning({
          id: orderAttachments.id,
          fileName: orderAttachments.fileName,
          mimeType: orderAttachments.mimeType,
          description: orderAttachments.description,
          fileRecordId: orderAttachments.fileRecordId,
        });

      return created;
    },
  });

  const persistedFile = await readProofFile(args.organizationId, {
    fileRecordId: stored.fileRecord.id, fileName, mimeType: "application/pdf",
  });
  if (!persistedFile.buffer.equals(Buffer.from(args.bytes))) {
    throw Object.assign(new Error("Stored proof readback did not match the generated PDF. Retry generation; no proof version was published."), { statusCode: 502, code: "PROOF_FILE_READBACK_MISMATCH" });
  }

  await ensureGeneratedProofCanonicalDerivatives({
    organizationId: args.organizationId,
    fileRecordId: stored.fileRecord.id,
    fileName,
  });

  return buildProofArtifactSummary({
    attachment: stored.linkedRecord,
    snapshot: args.snapshot,
  });
}

async function createGeneratedCombinedProofAttachment(tx: any, args: {
  organizationId: string;
  actorUserId: string;
  items: Array<{ snapshot: ProofInputSnapshot; sources: ArtworkProofSource[] }>;
}): Promise<ProofArtifactSummary> {
  const generatedAt = new Date();
  const renderInputs = [];
  let allPreviewsReady = true;

  for (const item of args.items) {
    const resolved = await buildGeneratedProofRenderInput(tx, {
      organizationId: args.organizationId,
      snapshot: item.snapshot,
      sources: item.sources,
      generatedAt,
    });
    allPreviewsReady = allPreviewsReady && resolved.allPreviewsReady;
    renderInputs.push(resolved.renderInput);
  }

  const pdfResult = await generateCombinedProofPdfBytes(renderInputs);
  const previewReady = allPreviewsReady && pdfResult.renderStatus === "ready";
  const primary = args.items[0].snapshot;
  const timestampToken = generatedAt.toISOString().replace(/[:.]/g, "-");
  const fileName = `${primary.orderNumber || "order"}-combined-proof-${timestampToken}.pdf`;
  const marker = previewReady ? GENERATED_PROOF_PREVIEW_READY_MARKER : GENERATED_PROOF_METADATA_ONLY_MARKER;

  const stored = await storageApplicationService.finalizeUpload({
    organizationId: args.organizationId,
    createdByUserId: args.actorUserId,
    resource: {
      organizationId: args.organizationId,
      resourceType: "order",
      resourceId: primary.orderId,
      lineItemId: primary.lineItemId,
    },
    source: {
      kind: "buffer",
      buffer: Buffer.from(pdfResult.bytes),
      originalFilename: fileName,
      mimeType: "application/pdf",
    },
    persistLink: async (persistTx, storedResult) => {
      const [created] = await persistTx
        .insert(orderAttachments)
        .values({
          orderId: primary.orderId,
          orderLineItemId: primary.lineItemId,
          fileRecordId: storedResult.fileRecord.id,
          uploadedByUserId: args.actorUserId,
          fileName: storedResult.storedObject.originalFilename,
          fileUrl: storedResult.legacyFileUrl,
          fileSize: storedResult.storedObject.sizeBytes,
          mimeType: "application/pdf",
          description: `${GENERATED_PROOF_DESCRIPTION_MARKER} ${marker} Generated combined proof package for ${args.items.length} line items.`,
          originalFilename: storedResult.storedObject.originalFilename,
          storedFilename: storedResult.storedObject.storedFilename,
          relativePath: storedResult.legacyRelativePath,
          storageProvider: storedResult.legacyStorageProvider as any,
          extension: "pdf",
          sizeBytes: storedResult.storedObject.sizeBytes,
          checksum: storedResult.storedObject.checksum,
          role: "proof",
          side: "na",
          isPrimary: true,
          updatedAt: new Date(),
        })
        .returning({
          id: orderAttachments.id,
          fileName: orderAttachments.fileName,
          mimeType: orderAttachments.mimeType,
          description: orderAttachments.description,
          fileRecordId: orderAttachments.fileRecordId,
        });
      return created;
    },
  });

  const persistedFile = await readProofFile(args.organizationId, {
    fileRecordId: stored.fileRecord.id, fileName, mimeType: "application/pdf",
  });
  if (!persistedFile.buffer.equals(Buffer.from(pdfResult.bytes))) {
    throw Object.assign(new Error("Stored proof readback did not match the generated PDF. Retry generation; no proof version was published."), { statusCode: 502, code: "PROOF_FILE_READBACK_MISMATCH" });
  }

  await ensureGeneratedProofCanonicalDerivatives({
    organizationId: args.organizationId,
    fileRecordId: stored.fileRecord.id,
    fileName,
  });

  return buildProofArtifactSummary({ attachment: stored.linkedRecord, snapshot: primary });
}

export async function ensureGeneratedProofCanonicalDerivatives(args: {
  organizationId: string;
  fileRecordId: string;
  fileName: string;
}, dependencies: {
  generateCanonicalFilePreviews?: typeof assetPreviewGenerator.generateCanonicalFilePreviews;
} = {}): Promise<void> {
  try {
    const generateCanonicalFilePreviews = dependencies.generateCanonicalFilePreviews ?? assetPreviewGenerator.generateCanonicalFilePreviews.bind(assetPreviewGenerator);
    await generateCanonicalFilePreviews({
      organizationId: args.organizationId,
      fileRecordId: args.fileRecordId,
      fileName: args.fileName,
      mimeType: "application/pdf",
    });
  } catch (error) {
    // A proof remains valid even when its presentation derivative cannot be made.
    console.warn("[ProofComposition] canonical_proof_derivative_generation_failed", {
      organizationId: args.organizationId,
      fileRecordId: args.fileRecordId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function combinedProofMembers(tx: any, args: {
  organizationId: string;
  lineItemIds: string[];
  actorUserId: string;
  internalNotes?: string | null;
}) {
  const lineItemIds = Array.from(new Set(args.lineItemIds.map((id) => String(id).trim()).filter(Boolean)));
  if (lineItemIds.length < 2) {
    throwProofingBadRequest("Select at least two line items for a combined proof");
  }

  const members: Array<{ snapshot: ProofInputSnapshot; sources: ArtworkProofSource[]; sortOrder: number }> = [];
  const missingArtworkLineItemIds: string[] = [];
  for (const lineItemId of lineItemIds) {
    const lineItem = await loadProofLineItem(tx, { organizationId: args.organizationId, lineItemId });
    assertProofOrderNotCancelled(lineItem);
    if (!lineItem.requiresProofApproval) {
      throw Object.assign(new Error("Every selected line item must require proof approval"), {
        statusCode: 409,
        code: "combined_proof_line_not_required",
        lineItemIds: [lineItemId],
      });
    }
    const snapshot = await buildProofInputSnapshot(tx, { organizationId: args.organizationId, lineItemId });
    const sourceRows = await resolveEligibleProofArtworkSourceRows(tx, { organizationId: args.organizationId, lineItemId });
    const sources = sourceRows
      .filter((row) => row.eligible && row.artworkSource)
      .map((row) => row.artworkSource as ArtworkProofSource);
    if (sources.length === 0) {
      missingArtworkLineItemIds.push(lineItemId);
      continue;
    }
    members.push({ snapshot, sources, sortOrder: lineItem.sortOrder });
  }

  if (missingArtworkLineItemIds.length > 0) {
    throw Object.assign(new Error(`Artwork is required for ${missingArtworkLineItemIds.length} selected line item(s)`), {
      statusCode: 409,
      code: "combined_proof_missing_artwork",
      lineItemIds: missingArtworkLineItemIds,
    });
  }
  members.sort((left, right) => left.sortOrder - right.sortOrder || left.snapshot.lineItemId.localeCompare(right.snapshot.lineItemId));
  const orderIds = new Set(members.map((item) => item.snapshot.orderId));
  if (orderIds.size !== 1) {
    throwProofingConflict("Combined proof line items must belong to the same order");
  }

  return members;
}

type CombinedInput = Parameters<typeof combinedProofMembers>[1];
type CombinedMembers = Awaited<ReturnType<typeof combinedProofMembers>>;
export async function renderCombinedProof(tx:any,args:CombinedInput) {
  const members = await combinedProofMembers(tx,args);
  const artifact = await createGeneratedCombinedProofAttachment(tx, {
    organizationId: args.organizationId,
    actorUserId: args.actorUserId,
    items: members.map((member) => ({ snapshot: member.snapshot, sources: member.sources })),
  });
  return {members,artifact};
}

export async function createGeneratedCombinedProofVersion(tx:any,args:CombinedInput) {
  const {members,artifact}=await renderCombinedProof(tx,args);
  return publishCombinedProof(tx,args,members,artifact);
}

export async function currentCombinedProofMembers(tx:any,args:CombinedInput) { return combinedProofMembers(tx,args); }
export async function publishCombinedProof(tx:any,args:CombinedInput,members:CombinedMembers,artifact:ProofArtifactSummary) {
  await lockWorkflowLines(tx, args.organizationId, members.map(m=>m.snapshot.lineItemId));
  for (const member of members) await assertGeneratedProofInputCurrent(tx, args.organizationId, member.snapshot);
  const primary = members[0].snapshot;
  const proofVersion = await createLineItemProofVersion(tx, {
    organizationId: args.organizationId,
    lineItemId: primary.lineItemId,
    proofFileId: artifact.attachmentId,
    createdByUserId: args.actorUserId,
    internalNotes: args.internalNotes ?? null,
    sourceAction: "proof_file_generated",
  });

  await tx.insert(proofVersionLineItems).values(members.map((item, index) => ({
    organizationId: args.organizationId,
    orderId: primary.orderId,
    proofVersionId: proofVersion.id,
    lineItemId: item.snapshot.lineItemId,
    sortOrder: index,
    lineItemLabelSnapshot: item.snapshot.lineItemLabel,
    displaySizeSnapshot: item.snapshot.displaySizeLabel,
    quantitySnapshot: item.snapshot.quantity == null ? null : String(item.snapshot.quantity),
  }))).onConflictDoNothing();

  if (hasOperationalEventScope()) for (const member of members) {
    recordOperationalDependency({ organizationId: args.organizationId, entityId: member.snapshot.lineItemId,
      dependencies: ['proofing.queue'], origin: 'staff' });
  }

  return {
    proofVersion,
    artifact,
    lineItems: members.map((item) => ({
      lineItemId: item.snapshot.lineItemId,
      lineItemLabel: item.snapshot.lineItemLabel,
      displaySizeLabel: item.snapshot.displaySizeLabel,
      quantity: item.snapshot.quantity,
      artworkFileCount: item.sources.length,
    })),
    proofing: await resolveLineItemProofingTruth(tx, {
      organizationId: args.organizationId,
      lineItemId: primary.lineItemId,
    }),
  };
}

export async function createAndSendProofVersion(tx: any, args: {
  organizationId: string;
  lineItemId: string;
  actorUserId: string;
  mode: ProofSendMode;
  proofFileId?: string | null;
  artworkSourceIds?: string[] | null;
  internalNotes?: string | null;
  sentToName?: string | null;
  sentToEmail?: string | null;
  customerMessage?: string | null;
  customerVisibleDisclaimer?: string | null;
}, preparedGeneratedAttachmentId?:string) {
  const snapshot = await buildProofInputSnapshot(tx, {
    organizationId: args.organizationId,
    lineItemId: args.lineItemId,
    selectedArtworkSourceIds: args.artworkSourceIds ?? null,
  });

  let proofFileId = preparedGeneratedAttachmentId ?? trimNullable(args.proofFileId);
  let artifact: ProofArtifactSummary;

  if (args.mode === "generated" && !preparedGeneratedAttachmentId) {
    const sources = await loadProofArtworkSources(tx, {
      organizationId: args.organizationId,
      lineItemId: args.lineItemId,
      selectedSourceIds: args.artworkSourceIds ?? null,
    });

    if (sources.length === 0) {
      throw Object.assign(new Error("No eligible artwork files found for this line item"), {
        statusCode: 409,
        code: "no_eligible_artwork_found",
      });
    }

    artifact = await createGeneratedProofAttachment(tx, {
      organizationId: args.organizationId,
      actorUserId: args.actorUserId,
      snapshot,
      sources,
    });
    proofFileId = artifact.attachmentId;
  } else {
    if (!proofFileId) {
      throwProofingBadRequest("Select or upload a proof file before sending");
    }

    const resolvedProofFileId = String(proofFileId);

    const attachment = await loadProofAttachment(tx, {
      organizationId: args.organizationId,
      attachmentId: resolvedProofFileId,
    });
    artifact = buildProofArtifactSummary({ attachment, snapshot });
  }

  if (!proofArtifactIsCustomerSendable(artifact)) {
    throw Object.assign(new Error(INCOMPLETE_PROOF_MESSAGE), { statusCode: 400 });
  }

  if (!proofFileId) {
    throw Object.assign(new Error("Proof artifact resolution failed"), { statusCode: 500 });
  }

  const createdVersion = await createLineItemProofVersion(tx, {
    organizationId: args.organizationId,
    lineItemId: args.lineItemId,
    proofFileId,
    createdByUserId: args.actorUserId,
    internalNotes: args.internalNotes ?? null,
    sourceAction: args.mode === "generated" ? "proof_file_generated" : "proof_file_uploaded",
  });

  const sendResult = await markProofVersionSent(tx, {
    organizationId: args.organizationId,
    proofVersionId: createdVersion.id,
    actorUserId: args.actorUserId,
    sentToName: args.sentToName ?? null,
    sentToEmail: args.sentToEmail ?? null,
    customerMessage: args.customerMessage ?? null,
    customerVisibleDisclaimer: args.customerVisibleDisclaimer ?? null,
  });

  return {
    proofVersion: sendResult.proofVersion,
    workflowTransition: sendResult.workflowTransition,
    snapshot,
    artifact,
  };
}

/**
 * Create a generated proof version as a draft only — does NOT send or transition workflow state.
 * Produces the same artifact as createAndSendProofVersion (mode=generated) but stops before
 * markProofVersionSent, so staff must explicitly send via the /send endpoint.
 */
async function assertGeneratedProofInputCurrent(tx: any, organizationId: string, snapshot: ProofInputSnapshot, selectedArtworkSourceIds?: string[] | null) {
  const current = await buildProofInputSnapshot(tx, { organizationId, lineItemId: snapshot.lineItemId, selectedArtworkSourceIds });
  if (JSON.stringify(current) !== JSON.stringify(snapshot)) {
    throw Object.assign(new Error("Order or source artwork changed during proof generation. Review the current artwork and retry; no proof version was published."), { statusCode: 409, code: "PROOF_SOURCE_CHANGED" });
  }
}

export async function generatedDraftInputs(tx: any, args: {
  organizationId: string;
  lineItemId: string;
  actorUserId: string;
  artworkSourceIds?: string[] | null;
  internalNotes?: string | null;
  customerMessage?: string | null;
  pdfNotes?: string | null;
  manualSourceAttachmentId?: string | null;
  revisesProofVersionId?: string | null;
  expectedUpdatedAt?: string | null;
}) {
  if (args.revisesProofVersionId) {
    const members = await loadProofPackageLineItems(tx, { organizationId: args.organizationId, proofVersionId: args.revisesProofVersionId, fallbackLineItemId: args.lineItemId });
    if (members.length > 1) throwProofingConflict("A combined proof must retain all its line items. Edit its existing PDF or use the Combined Proof selection workflow to generate a new package.");
  }
  const snapshot = await buildProofInputSnapshot(tx, {
    organizationId: args.organizationId,
    lineItemId: args.lineItemId,
    selectedArtworkSourceIds: args.artworkSourceIds ?? null,
  });

  const sources = await loadProofArtworkSources(tx, {
    organizationId: args.organizationId,
    lineItemId: args.lineItemId,
    selectedSourceIds: args.artworkSourceIds ?? null,
  });

  if (sources.length === 0) {
    throw Object.assign(
      new Error("No eligible artwork files found for this line item"),
      { statusCode: 409, code: "no_eligible_artwork_found" },
    );
  }

  return {snapshot,sources};
}
type GeneratedDraftArgs=Parameters<typeof generatedDraftInputs>[1];
export async function renderSingleDraft(tx:any,args:GeneratedDraftArgs){
  const {snapshot,sources}=await generatedDraftInputs(tx,args);
  const artifact=await createGeneratedProofAttachment(tx,{organizationId:args.organizationId,actorUserId:args.actorUserId,snapshot,sources,pdfNotes:args.pdfNotes});
  return {snapshot,sources,artifact};
}
export async function createGeneratedDraftProofVersion(tx:any,args:GeneratedDraftArgs){
  const {snapshot,artifact}=await renderSingleDraft(tx,args);
  return publishGeneratedDraft(tx,args,snapshot,artifact.attachmentId);
}
export async function publishGeneratedDraft(tx:any,args:GeneratedDraftArgs,snapshot:ProofInputSnapshot,attachmentId:string){
  await lockWorkflowLines(tx, args.organizationId, [args.lineItemId]);
  await assertGeneratedProofInputCurrent(tx, args.organizationId, snapshot, args.artworkSourceIds);
  const createdVersion = await createLineItemProofVersion(tx, {
    organizationId: args.organizationId,
    lineItemId: args.lineItemId,
    proofFileId: attachmentId,
    createdByUserId: args.actorUserId,
    internalNotes: args.internalNotes ?? null,
    customerMessage: args.customerMessage,
    pdfNotes: args.pdfNotes,
    revisesProofVersionId: args.revisesProofVersionId,
    expectedUpdatedAt: args.expectedUpdatedAt,
    sourceAction: "proof_file_generated",
  });

  const proofing = await resolveLineItemProofingTruth(tx, {
    organizationId: args.organizationId,
    lineItemId: args.lineItemId,
  });

  return { proofVersion: createdVersion, proofing };
}

/**
 * Resend an already-sent proof notification for an awaiting_response version.
 * Keeps the release version unchanged; a recipient change revokes the prior links,
 * and returns the updated version so the route layer can create a fresh access token
 * and fire the email.
 */
export async function resendProofVersion(tx: any, args: {
  organizationId: string;
  proofVersionId: string;
  actorUserId: string;
  sentToName?: string | null;
  sentToEmail?: string | null;
  customerMessage?: string | null;
  customerVisibleDisclaimer?: string | null;
}) {
  await lockProofWorkflowLines(tx, args.organizationId, args.proofVersionId);
  const proofVersion = await loadProofVersion(tx, {
    organizationId: args.organizationId,
    proofVersionId: args.proofVersionId,
  });

  if (proofVersion.status !== "awaiting_response") {
    throw Object.assign(
      new Error("Only awaiting_response proof versions can be resent"),
      { statusCode: 409 },
    );
  }

  if (args.customerMessage != null && args.customerMessage.trim() !== (proofVersion.customerMessage ?? "").trim()) {
    throwProofingConflict("Customer approval-page notes are fixed for a sent proof. Cancel the outstanding review and create a new version to change them.");
  }
  const artifact = buildProofArtifactSummary({
    attachment: await loadProofAttachment(tx, {
      organizationId: args.organizationId,
      attachmentId: proofVersion.proofFileId,
    }),
    snapshot: await buildProofInputSnapshot(tx, {
      organizationId: args.organizationId,
      lineItemId: proofVersion.lineItemId,
    }),
  });

  await readProofVersionFile(tx, { organizationId: args.organizationId, proofVersionId: proofVersion.id });

  if (!proofArtifactIsCustomerSendable(artifact)) {
    throw Object.assign(new Error(INCOMPLETE_PROOF_MESSAGE), { statusCode: 400 });
  }

  // A resend to the same recipient preserves issued links. A recipient
  // change still revokes the prior links for this version.
  if (args.sentToEmail != null && args.sentToEmail !== proofVersion.sentToEmail) {
    await tx.update(proofAccessTokens).set({ revokedAt: new Date() }).where(and(
      eq(proofAccessTokens.proofVersionId, proofVersion.id),
      eq(proofAccessTokens.organizationId, args.organizationId),
      isNull(proofAccessTokens.revokedAt),
    ));
  }

  // A notification retry does not revise the sent proof, its customer notes, or its original send metadata.
  await appendProofingEvent(tx, {
    organizationId: args.organizationId,
    orderId: proofVersion.orderId,
    lineItemId: proofVersion.lineItemId,
    eventType: "proof_resent",
    actorUserId: args.actorUserId,
    payload: {
      proofVersionId: proofVersion.id,
      versionNumber: proofVersion.versionNumber,
      previousProofStatus: proofVersion.status,
      newProofStatus: proofVersion.status,
      sentToEmail: args.sentToEmail ?? null,
      customerMessage: proofVersion.customerMessage ?? null,
    },
  });

  return { proofVersion };
}

type ResolvedEligibleArtworkSource = EligibleProofArtworkSource & {
  artworkSource: ArtworkProofSource | null;
};

function buildEligibleArtworkSource(source: ArtworkProofSource, args: {
  publicSourceType: EligibleProofArtworkSource["sourceType"];
  role: string | null;
  namingPolicy: Awaited<ReturnType<typeof getFileUploadNamingPolicy>>;
}): ResolvedEligibleArtworkSource {
  const displayName = source.originalFilename || source.fileName;
  const displayFile = withOrderOriginalArtworkDisplayFilename(source, {
    orderNumber: source.orderNumber ?? null,
    namingPolicy: args.namingPolicy,
  });
  const eligibility = isSupportedProofArtworkSource(source);
  const preview = derivePreviewStatusFromSource(source);
  const lifecycle = deriveArtworkPreviewLifecycle(source);

  return {
    id: source.sourceId,
    sourceType: args.publicSourceType,
    sourceId: source.sourceId,
    attachmentId: source.sourceType === "attachment" ? source.sourceId : null,
    fileRecordId: source.fileRecordId ?? null,
    fileName: displayName,
    originalFilename: source.originalFilename ?? null,
    mimeType: source.mimeType ?? null,
    // Artwork is rendered through the authenticated order-files contract. Do not
    // expose storage keys or derivative keys in this proofing DTO.
    fileUrl: null,
    thumbnailUrl: null,
    previewUrl: null,
    displayFilename: displayFile.displayFilename,
    computedDisplayFilename: displayFile.computedDisplayFilename,
    role: args.role,
    side: source.side === "front" || source.side === "back" || source.side === "both" ? source.side : "na",
    productionQuantity: source.productionQuantity ?? null,
    productionGroupId: source.productionGroupId ?? null,
    previewStatus: preview.status === "ready" ? "ready" : preview.status === "generation_failed" ? "generation_failed" : "missing_preview",
    previewState: lifecycle.state,
    previewLastStateChangeAt: lifecycle.lastStateChangeAt?.toISOString() ?? null,
    previewRetryAllowed: lifecycle.retryAllowed,
    previewFailureReason: lifecycle.failureReason,
    previewMessage: lifecycle.staffMessage,
    previewRetryAfterMs: lifecycle.retryAfterMs,
    recoveryAction: lifecycle.retryAllowed ? "generate_preview" : null,
    eligible: eligibility.eligible,
    eligibilityReason: eligibility.reason,
    artworkSource: eligibility.eligible ? source : null,
  };
}

async function resolveEligibleProofArtworkSourceRows(tx: any, args: {
  organizationId: string;
  lineItemId: string;
}): Promise<ResolvedEligibleArtworkSource[]> {
  // The shared resolver owns canonical-first precedence. The legacy queries
  // below only enrich its selected file identities with proof-specific preview
  // lifecycle metadata while historical fallback remains necessary.
  const sharedResolution = await lineItemArtworkReadResolver.resolveForLineItem({
    organizationId: args.organizationId,
    lineItemId: args.lineItemId,
    purpose: "proofing",
  }, tx);
  if (sharedResolution.unavailable) return [];
  const namingPolicy = await getFileUploadNamingPolicy(args.organizationId);
  const attachmentSources = await tx
    .select({
      sourceId: orderAttachments.id,
      orderId: orderAttachments.orderId,
      orderNumber: orders.orderNumber,
      orderLineItemId: orderAttachments.orderLineItemId,
      role: orderAttachments.role,
      side: orderAttachments.side,
      productionQuantity: orderAttachments.productionQuantity,
      productionGroupId: orderAttachments.productionGroupId,
      fileRecordId: orderAttachments.fileRecordId,
      fileName: orderAttachments.fileName,
      fileUrl: orderAttachments.fileUrl,
      fileSize: orderAttachments.fileSize,
      sizeBytes: orderAttachments.sizeBytes,
      mimeType: orderAttachments.mimeType,
      description: orderAttachments.description,
      originalFilename: orderAttachments.originalFilename,
      storedFilename: orderAttachments.storedFilename,
      relativePath: orderAttachments.relativePath,
      storageProvider: orderAttachments.storageProvider,
      extension: orderAttachments.extension,
      checksum: orderAttachments.checksum,
      thumbKey: orderAttachments.thumbKey,
      previewKey: orderAttachments.previewKey,
      thumbStatus: orderAttachments.thumbStatus,
      thumbError: orderAttachments.thumbError,
      thumbnailRelativePath: orderAttachments.thumbnailRelativePath,
      thumbnailGeneratedAt: orderAttachments.thumbnailGeneratedAt,
      thumbnailUrl: orderAttachments.thumbnailUrl,
      pagePreviewFileRecordId: sql<string | null>`(
        select ${quoteAttachmentPages.previewFileRecordId}
        from ${quoteAttachmentPages}
        where ${quoteAttachmentPages.attachmentId} = ${orderAttachments.id}
          and ${quoteAttachmentPages.previewFileRecordId} is not null
        order by ${quoteAttachmentPages.pageIndex} asc
        limit 1
      )`,
      pageThumbFileRecordId: sql<string | null>`(
        select ${quoteAttachmentPages.thumbFileRecordId}
        from ${quoteAttachmentPages}
        where ${quoteAttachmentPages.attachmentId} = ${orderAttachments.id}
          and ${quoteAttachmentPages.thumbFileRecordId} is not null
        order by ${quoteAttachmentPages.pageIndex} asc
        limit 1
      )`,
      uploadedByUserId: orderAttachments.uploadedByUserId,
      uploadedByName: orderAttachments.uploadedByName,
      updatedAt: orderAttachments.updatedAt,
    })
    .from(orderLineItems)
    .innerJoin(orders, eq(orderLineItems.orderId, orders.id))
    .innerJoin(orderAttachments, eq(orderAttachments.orderId, orders.id))
    .where(
      and(
        eq(orders.organizationId, args.organizationId),
        eq(orderLineItems.id, args.lineItemId),
        or(
          // Normal order-entry uploads attach directly to the line item, but may
          // still carry the generic role "other". Proof eligibility should then
          // be decided by file type/readability, not by narrow artwork metadata.
          // Proof artifacts are excluded here; they belong to the manual proof
          // flow, not to generated-proof artwork source selection.
          and(
            eq(orderAttachments.orderLineItemId, args.lineItemId),
            ne(orderAttachments.role, "proof"),
            sql`coalesce(${orderAttachments.description}, '') not like ${`%${GENERATED_PROOF_DESCRIPTION_MARKER}%`}`,
          ),
          and(
            isNull(orderAttachments.orderLineItemId),
            inArray(orderAttachments.role, ["artwork", "reference"]),
          ),
        ),
      ),
    )
    .orderBy(desc(orderAttachments.isPrimary), desc(orderAttachments.updatedAt), desc(orderAttachments.createdAt));

  const resolved: ResolvedEligibleArtworkSource[] = [];
  const seen = new Set<string>();
  const seenCanonicalOriginals = new Set<string>();
  const hasSeenCanonicalOriginal = (source: ArtworkProofSource): boolean => {
    const identity = getCanonicalOriginalFileIdentity({
      ...source,
      storageKey: source.fileUrl ?? null,
      storagePath: source.relativePath ?? null,
    });
    if (!identity) return false;
    if (seenCanonicalOriginals.has(identity)) return true;
    seenCanonicalOriginals.add(identity);
    return false;
  };

  for (const attachmentSource of attachmentSources) {
    const source: ArtworkProofSource = {
      sourceType: "attachment",
      sourceId: attachmentSource.sourceId,
      orderId: attachmentSource.orderId,
      orderNumber: attachmentSource.orderNumber ?? null,
      orderLineItemId: String(attachmentSource.orderLineItemId || args.lineItemId),
      fileRecordId: attachmentSource.fileRecordId ?? null,
      fileName: attachmentSource.fileName,
      fileUrl: attachmentSource.fileUrl ?? null,
      fileSize: attachmentSource.fileSize ?? null,
      sizeBytes: attachmentSource.sizeBytes ?? null,
      mimeType: attachmentSource.mimeType ?? null,
      description: attachmentSource.description ?? null,
      originalFilename: attachmentSource.originalFilename ?? null,
      storedFilename: attachmentSource.storedFilename ?? null,
      relativePath: attachmentSource.relativePath ?? null,
      storageProvider: attachmentSource.storageProvider ?? null,
      extension: attachmentSource.extension ?? null,
      checksum: attachmentSource.checksum ?? null,
      thumbKey: attachmentSource.thumbKey ?? null,
      previewKey: attachmentSource.previewKey ?? null,
      thumbStatus: attachmentSource.thumbStatus ?? null,
      thumbError: attachmentSource.thumbError ?? null,
      thumbnailRelativePath: attachmentSource.thumbnailRelativePath ?? null,
      thumbnailGeneratedAt: attachmentSource.thumbnailGeneratedAt ?? null,
      thumbnailUrl: attachmentSource.thumbnailUrl ?? null,
      pagePreviewFileRecordId: attachmentSource.pagePreviewFileRecordId ?? null,
      pageThumbFileRecordId: attachmentSource.pageThumbFileRecordId ?? null,
      uploadedByUserId: attachmentSource.uploadedByUserId ?? null,
      uploadedByName: attachmentSource.uploadedByName ?? null,
      updatedAt: attachmentSource.updatedAt ?? null,
      side: attachmentSource.side === "front" || attachmentSource.side === "back" || attachmentSource.side === "both"
        ? attachmentSource.side
        : "na",
      productionQuantity: attachmentSource.productionQuantity ?? null,
      productionGroupId: attachmentSource.productionGroupId ?? null,
    };
    if (!seen.has(`attachment:${source.sourceId}`) && !hasSeenCanonicalOriginal(source)) {
      resolved.push(buildEligibleArtworkSource(source, {
        publicSourceType: "line_item_artwork",
        role: attachmentSource.role ?? null,
        namingPolicy,
      }));
      seen.add(`attachment:${source.sourceId}`);
    }
  }

  const assetSources = await tx
    .select({
      sourceId: assets.id,
      orderId: orderLineItems.orderId,
      orderNumber: orders.orderNumber,
      orderLineItemId: orderLineItems.id,
      fileRecordId: assets.fileRecordId,
      fileName: assets.fileName,
      fileUrl: assets.fileKey,
      fileSize: sql<number | null>`null`,
      sizeBytes: assets.sizeBytes,
      mimeType: assets.mimeType,
      description: sql<string | null>`null`,
      originalFilename: sql<string | null>`null`,
      storedFilename: sql<string | null>`null`,
      relativePath: sql<string | null>`null`,
      storageProvider: sql<string | null>`null`,
      extension: sql<string | null>`null`,
      checksum: sql<string | null>`null`,
      thumbKey: assets.thumbKey,
      previewKey: assets.previewKey,
      thumbnailRelativePath: sql<string | null>`null`,
      thumbnailGeneratedAt: sql<Date | null>`null`,
      thumbnailUrl: sql<string | null>`null`,
      uploadedByUserId: sql<string | null>`null`,
      uploadedByName: sql<string | null>`null`,
      updatedAt: assets.updatedAt,
      assetPreviewStatus: assets.previewStatus,
      assetPreviewError: assets.previewError,
      role: assetLinks.role,
    })
    .from(assetLinks)
    .innerJoin(assets, eq(assetLinks.assetId, assets.id))
    .innerJoin(orderLineItems, eq(orderLineItems.id, assetLinks.parentId))
    .innerJoin(orders, eq(orderLineItems.orderId, orders.id))
    .where(
      and(
        eq(assetLinks.organizationId, args.organizationId),
        eq(assetLinks.parentType, "order_line_item"),
        eq(assetLinks.parentId, args.lineItemId),
        ne(assetLinks.role, "proof"),
      ),
    )
    .orderBy(sql`case when ${assetLinks.role} = 'primary' then 0 else 1 end`, desc(assetLinks.createdAt), desc(assets.updatedAt), desc(assets.createdAt));

  for (const assetSource of assetSources) {
    const source: ArtworkProofSource = {
      sourceType: "asset",
      sourceId: assetSource.sourceId,
      orderId: assetSource.orderId,
      orderNumber: assetSource.orderNumber ?? null,
      orderLineItemId: assetSource.orderLineItemId,
      fileRecordId: assetSource.fileRecordId ?? null,
      fileName: assetSource.fileName,
      fileUrl: assetSource.fileUrl ?? null,
      fileSize: assetSource.fileSize ?? null,
      sizeBytes: assetSource.sizeBytes ?? null,
      mimeType: assetSource.mimeType ?? null,
      description: assetSource.description ?? null,
      originalFilename: assetSource.originalFilename ?? null,
      storedFilename: assetSource.storedFilename ?? null,
      relativePath: assetSource.relativePath ?? null,
      storageProvider: assetSource.storageProvider ?? null,
      extension: assetSource.extension ?? null,
      checksum: assetSource.checksum ?? null,
      thumbKey: assetSource.thumbKey ?? null,
      previewKey: assetSource.previewKey ?? null,
      thumbStatus: null,
      thumbError: null,
      thumbnailRelativePath: assetSource.thumbnailRelativePath ?? null,
      thumbnailGeneratedAt: assetSource.thumbnailGeneratedAt ?? null,
      thumbnailUrl: assetSource.thumbnailUrl ?? null,
      uploadedByUserId: assetSource.uploadedByUserId ?? null,
      uploadedByName: assetSource.uploadedByName ?? null,
      updatedAt: assetSource.updatedAt ?? null,
      assetPreviewStatus: assetSource.assetPreviewStatus ?? null,
      assetPreviewError: assetSource.assetPreviewError ?? null,
      side: "na",
    };
    if (!seen.has(`asset:${source.sourceId}`) && !hasSeenCanonicalOriginal(source)) {
      resolved.push(buildEligibleArtworkSource(source, {
        publicSourceType: "line_item_asset",
        role: assetSource.role ?? null,
        namingPolicy,
      }));
      seen.add(`asset:${source.sourceId}`);
    }
  }

  const lineItemFileSources = await tx
    .select({
      sourceId: lineItemFiles.id,
      orderId: lineItemFiles.orderId,
      orderNumber: orders.orderNumber,
      orderLineItemId: lineItemFiles.lineItemId,
      fileRecordId: lineItemFiles.fileRecordId,
      fileName: lineItemFiles.originalFilename,
      fileUrl: lineItemFiles.storageKey,
      mimeType: lineItemFiles.mimeType,
      sizeBytes: lineItemFiles.sizeBytes,
      relativePath: lineItemFiles.storagePath,
      storageProvider: lineItemFiles.storageBucket,
      role: lineItemFiles.role,
      updatedAt: lineItemFiles.createdAt,
    })
    .from(lineItemFiles)
    .innerJoin(orders, eq(lineItemFiles.orderId, orders.id))
    .where(
      and(
        eq(lineItemFiles.organizationId, args.organizationId),
        eq(orders.organizationId, args.organizationId),
        eq(lineItemFiles.lineItemId, args.lineItemId),
        eq(lineItemFiles.status, "active"),
      ),
    )
    .orderBy(sql`case when ${lineItemFiles.role} = 'original' then 0 else 1 end`, desc(lineItemFiles.createdAt));

  for (const lineItemFile of lineItemFileSources) {
    const source: ArtworkProofSource = {
      sourceType: "line_item_file",
      sourceId: lineItemFile.sourceId,
      orderId: lineItemFile.orderId,
      orderNumber: lineItemFile.orderNumber ?? null,
      orderLineItemId: lineItemFile.orderLineItemId,
      fileRecordId: lineItemFile.fileRecordId ?? null,
      fileName: lineItemFile.fileName,
      fileUrl: lineItemFile.fileUrl ?? lineItemFile.relativePath ?? null,
      fileSize: lineItemFile.sizeBytes ?? null,
      sizeBytes: lineItemFile.sizeBytes ?? null,
      mimeType: lineItemFile.mimeType ?? null,
      description: null,
      originalFilename: lineItemFile.fileName,
      storedFilename: null,
      relativePath: lineItemFile.relativePath ?? null,
      storageProvider: lineItemFile.storageProvider ?? null,
      extension: null,
      checksum: null,
      thumbKey: null,
      // A source file path is not an image derivative (and may be a PDF). Keep
      // it separate so preview availability is never inferred from raw storage.
      previewKey: null,
      thumbStatus: null,
      thumbError: null,
      thumbnailRelativePath: null,
      thumbnailGeneratedAt: null,
      thumbnailUrl: null,
      uploadedByUserId: null,
      uploadedByName: null,
      updatedAt: lineItemFile.updatedAt ?? null,
      side: "na",
    };
    if (source.fileRecordId) {
      const [thumbnail, preview] = await Promise.all([
        fileDerivativeRepository.getPreferredByFileRecordIdAndType(source.fileRecordId, "thumbnail", tx),
        fileDerivativeRepository.getPreferredByFileRecordIdAndType(source.fileRecordId, "preview", tx),
      ]);
      const preferred = preview?.state === "ready" ? preview : thumbnail?.state === "ready" ? thumbnail : preview ?? thumbnail ?? null;
      source.canonicalPreviewState = preferred?.state === "ready" || preferred?.state === "pending" || preferred?.state === "failed"
        ? preferred.state
        : null;
      source.canonicalPreviewError = preferred?.errorText ?? null;
      source.canonicalPreviewUpdatedAt = preferred?.updatedAt ?? null;
      if (preferred?.state === "ready" && preferred.objectKey) {
        source.previewKey = preferred.objectKey;
      }
    }
    if (!seen.has(`line-item-file:${source.sourceId}`) && !hasSeenCanonicalOriginal(source)) {
      resolved.push(buildEligibleArtworkSource(source, {
        publicSourceType: "line_item_file",
        role: lineItemFile.role ?? null,
        namingPolicy,
      }));
      seen.add(`line-item-file:${source.sourceId}`);
    }
  }

  const selectedFileRecordIds = sharedResolution.artwork
    .map((artwork) => artwork.fileRecordId)
    .filter((id): id is string => !!id);
  if (!selectedFileRecordIds.length) return [];

  const rank = new Map(selectedFileRecordIds.map((id, index) => [id, index]));
  return resolved
    .filter((source) => !!source.fileRecordId && rank.has(source.fileRecordId))
    .map((source) => {
      const canonical = sharedResolution.artwork.find((artwork) => artwork.fileRecordId === source.fileRecordId);
      return { ...source, canonicalArtworkId: canonical?.id ?? null, revisionRole: canonical?.role ?? null };
    })
    .sort((left, right) => (rank.get(left.fileRecordId!) ?? Number.MAX_SAFE_INTEGER) - (rank.get(right.fileRecordId!) ?? Number.MAX_SAFE_INTEGER));
}

export async function listEligibleProofArtworkSources(tx: any, args: {
  organizationId: string;
  lineItemId: string;
}): Promise<EligibleProofArtworkSource[]> {
  const rows = await resolveEligibleProofArtworkSourceRows(tx, args);
  return rows.map(({ artworkSource: _artworkSource, ...publicSource }) => publicSource);
}

/**
 * Resolves one canonical artwork source for the staff Proofing viewer. The
 * order-line-item files API intentionally excludes prepress mirrors because
 * they are not editable attachment relationships, so the viewer must use the
 * same resolver as generated proof creation instead of trying to reconstruct
 * the source from that API.
 */
export async function getEligibleProofArtworkSourceForDisplay(tx: any, args: {
  organizationId: string;
  lineItemId: string;
  sourceType: EligibleProofArtworkSource["sourceType"];
  sourceId: string;
}): Promise<ArtworkProofSource> {
  const rows = await resolveEligibleProofArtworkSourceRows(tx, args);
  const matched = rows.find((row) =>
    row.sourceType === args.sourceType &&
    row.sourceId === args.sourceId &&
    row.eligible &&
    row.artworkSource,
  );

  if (!matched?.artworkSource) {
    throw Object.assign(new Error("Artwork source is not available for this line item."), { statusCode: 404 });
  }

  return matched.artworkSource;
}

export async function resolveEligibleProofArtworkPreviewForDisplay(tx: any, args: {
  organizationId: string;
  lineItemId: string;
  sourceType: EligibleProofArtworkSource["sourceType"];
  sourceId: string;
  variant?: "preview" | "thumbnail";
}) {
  const source = await getEligibleProofArtworkSourceForDisplay(tx, args);
  const thumbnailOnly = args.variant === "thumbnail";
  const preview = await resolveProofPreviewSource({
    context: {
      organizationId: args.organizationId,
      orderId: source.orderId,
      lineItemId: args.lineItemId,
    },
    candidates: [{
      candidateId: `${args.sourceType}:${args.sourceId}`,
      fileName: source.originalFilename || source.fileName,
      mimeType: source.mimeType,
      fileRecordId: source.fileRecordId,
      // Legacy rows can be canonical source artwork without a file record.
      // Pass their existing reference only to the authenticated resolver.
      previewStorageKey: thumbnailOnly
        ? source.thumbKey || source.thumbnailRelativePath || source.previewKey || source.thumbnailUrl
        : source.previewKey || source.thumbnailUrl || source.fileUrl || source.relativePath,
      thumbStorageKey: source.thumbKey || source.thumbnailRelativePath,
      storageProviderHint: source.storageProvider,
      pagePreviewFileRecordId: source.pagePreviewFileRecordId,
      pageThumbFileRecordId: source.pageThumbFileRecordId,
      allowOriginalPdf: !thumbnailOnly,
      preferOriginalPdf: !thumbnailOnly,
    }],
  });

  return { source, preview };
}

export async function getProofArtworkPreparation(tx: any, args: {
  organizationId: string;
  lineItemId: string;
}): Promise<ProofArtworkPreparation> {
  const [lineItem, sources] = await Promise.all([
    loadProofSnapshotLineItem(tx, args),
    listEligibleProofArtworkSources(tx, args),
  ]);
  const totalQuantity = Number.isFinite(lineItem.quantity) ? lineItem.quantity : null;
  const artworkCount = sources.length;
  const allocationMembers = sources.map((source) => ({
    id: source.sourceId,
    role: source.role,
    side: source.side,
    productionQuantity: source.productionQuantity ?? null,
    productionGroupId: source.productionGroupId ?? null,
  }));
  const allocation = buildArtworkAllocationStatus({ lineQuantity: totalQuantity, members: allocationMembers });
  return {
    totalQuantity,
    artworkCount,
    allocationMode: "unspecified",
    allocationIssue: artworkCount > 1 ? allocation.issue : null,
    sources: sources.map((source) => ({ ...source, allocatedQuantity: source.productionQuantity ?? null })),
  };
}

export async function buildEligibleProofArtworkDebugSummary(tx: any, args: {
  organizationId: string;
  lineItemId: string;
  sources: EligibleProofArtworkSource[];
}) {
  const rejectedReasonCounts = args.sources.reduce<Record<string, number>>((acc, source) => {
    if (source.eligible) return acc;
    const reason = source.eligibilityReason || "unknown";
    acc[reason] = (acc[reason] ?? 0) + 1;
    return acc;
  }, {});

  const [counts] = await tx
    .select({
      orderAttachmentLineItemCount: sql<number>`count(distinct ${orderAttachments.id}) filter (where ${orderAttachments.orderLineItemId} = ${args.lineItemId})`,
      orderAttachmentOrderLevelCandidateCount: sql<number>`count(distinct ${orderAttachments.id}) filter (where ${orderAttachments.orderLineItemId} is null and ${orderAttachments.role} in ('artwork', 'reference'))`,
      lineItemFileActiveCount: sql<number>`count(distinct ${lineItemFiles.id}) filter (where ${lineItemFiles.status} = 'active')`,
      assetLinkLineItemCount: sql<number>`count(distinct ${assetLinks.id})`,
      orderId: sql<string | null>`max(${orders.id})`,
    })
    .from(orderLineItems)
    .innerJoin(orders, eq(orderLineItems.orderId, orders.id))
    .leftJoin(orderAttachments, eq(orderAttachments.orderId, orders.id))
    .leftJoin(lineItemFiles, eq(lineItemFiles.lineItemId, orderLineItems.id))
    .leftJoin(
      assetLinks,
      and(
        eq(assetLinks.organizationId, args.organizationId),
        eq(assetLinks.parentType, "order_line_item"),
        eq(assetLinks.parentId, orderLineItems.id),
      ),
    )
    .where(and(eq(orders.organizationId, args.organizationId), eq(orderLineItems.id, args.lineItemId)));

  return {
    lineItemId: args.lineItemId,
    orderId: counts?.orderId ?? null,
    foundBySourceTable: {
      orderAttachments: Number(counts?.orderAttachmentLineItemCount ?? 0),
      orderLevelCandidateAttachments: Number(counts?.orderAttachmentOrderLevelCandidateCount ?? 0),
      lineItemFiles: Number(counts?.lineItemFileActiveCount ?? 0),
      assetLinks: Number(counts?.assetLinkLineItemCount ?? 0),
    },
    returnedSources: args.sources.length,
    rejectedReasonCounts,
  };
}

export async function loadLatestArtworkProofSource(tx: any, args: {
  organizationId: string;
  lineItemId: string;
  selectedSourceIds?: string[] | null;
}): Promise<ArtworkProofSource | null> {
  const sources = await loadProofArtworkSources(tx, args);
  return sources[0] ?? null;
}

async function loadProofArtworkSources(tx: any, args: {
  organizationId: string;
  lineItemId: string;
  selectedSourceIds?: string[] | null;
}): Promise<ArtworkProofSource[]> {
  const sources = await resolveEligibleProofArtworkSourceRows(tx, args);
  const selectedIds = new Set((args.selectedSourceIds ?? []).map((id) => String(id || "").trim()).filter(Boolean));
  if (args.selectedSourceIds != null) {
    if (!selectedIds.size) throwProofingConflict("Select at least one current artwork file for this proof.");
    if ([...selectedIds].some(id => !sources.some(source => source.id === id && source.eligible && source.artworkSource))) {
      throwProofingConflict("Selected artwork changed or is not eligible. Refresh and review the source selection before generating a proof.");
    }
    return sources
      .filter((source) => source.eligible && source.artworkSource && selectedIds.has(source.id))
      .map((source) => source.artworkSource as ArtworkProofSource);
  }
  return sources
    .filter((source) => source.eligible && source.artworkSource)
    .map((source) => source.artworkSource as ArtworkProofSource);
}

async function generateLineItemArtworkPreviewDerivativeImpl(tx: any, args: {
  organizationId: string;
  lineItemId: string;
  sourceId?: string | null;
}): Promise<PreviewDerivativeGenerationResult> {
  const source = await loadLatestArtworkProofSource(tx, { ...args, selectedSourceIds: args.sourceId ? [args.sourceId] : null });

  if (!source) {
    throwProofingBadRequest("No artwork file is attached to this line item.");
  }

  const attemptId = `${source.sourceType}:${source.sourceId}:${Date.now()}`;
  const startedAt = Date.now();
  console.info("[ProofArtworkPreview] generation_requested", {
    organizationId: args.organizationId,
    sourceId: source.sourceId,
    sourceType: source.sourceType,
    derivativeType: "thumbnail_and_preview",
    attemptId,
  });

  if (sourceHasUsablePreviewDerivative(source)) {
    console.info("[ProofArtworkPreview] generation_skipped_available", { organizationId: args.organizationId, sourceId: source.sourceId, attemptId, durationMs: Date.now() - startedAt });
    return {
      sourceType: source.sourceType,
      sourceId: source.sourceId,
      derivativeStatus: "ready",
      previewStatus: "ready",
      sourceFileName: source.fileName,
      message: "Preview already exists.",
    };
  }

  if (source.sourceType === "asset") {
    const asset = await assetRepository.getAssetById(args.organizationId, source.sourceId);
    if (!asset) {
      throwProofingBadRequest("No artwork file is attached to this line item.");
    }

    await assetPreviewGenerator.generatePreviews(asset);

    const refreshedSource = await loadLatestArtworkProofSource(tx, {
      ...args,
      selectedSourceIds: args.sourceId ? [args.sourceId] : null,
    });
    if (sourceHasUsablePreviewDerivative(refreshedSource)) {
      return {
        sourceType: source.sourceType,
        sourceId: source.sourceId,
        derivativeStatus: "ready",
        previewStatus: "ready",
        sourceFileName: refreshedSource?.fileName || source.fileName,
        message: "Preview generated successfully.",
      };
    }

    if (refreshedSource?.assetPreviewStatus === "pending") {
      return {
        sourceType: source.sourceType,
        sourceId: source.sourceId,
        derivativeStatus: "pending",
        previewStatus: "missing_preview",
        sourceFileName: refreshedSource.fileName,
        message: "Preview generation started. Refresh proofing in a moment to continue.",
      };
    }

    throwProofingConflict(buildAssetPreviewGenerationFailureMessage(refreshedSource || source));
  }

  if (source.sourceType === "line_item_file") {
    if (!source.fileRecordId) {
      throwProofingConflict("Preview generation failed because this artwork file has no canonical file record.");
    }
    const result = await assetPreviewGenerator.generateCanonicalFilePreviews({
      organizationId: args.organizationId,
      fileRecordId: source.fileRecordId,
      fileName: source.originalFilename || source.fileName,
      mimeType: source.mimeType,
    });
    const refreshedSource = await loadLatestArtworkProofSource(tx, {
      ...args,
      selectedSourceIds: args.sourceId ? [args.sourceId] : null,
    });
    if (result === "ready" && sourceHasUsablePreviewDerivative(refreshedSource)) {
      return {
        sourceType: source.sourceType,
        sourceId: source.sourceId,
        derivativeStatus: "ready",
        previewStatus: "ready",
        sourceFileName: refreshedSource?.fileName || source.fileName,
        message: "Preview generated successfully.",
      };
    }
    if (result === "unsupported") {
      throwProofingConflict(`Preview generation failed. Unsupported artwork type: ${source.fileName}.`);
    }
    throwProofingConflict("Preview generation failed for the selected artwork file. Retry preview after confirming the source is available.");
  }

  const storageKey = source.relativePath || source.fileUrl || "";
  const storageProvider = source.storageProvider || "local";
  const fileName = source.originalFilename || source.fileName || null;

  if (isPdfCompatibleArtworkMime(source.mimeType)) {
    await processPdfAttachmentDerivedData({
      orgId: args.organizationId,
      attachmentId: source.sourceId,
      storageKey,
      storageProvider,
      mimeType: source.mimeType,
      attachmentType: "order",
    });
  } else if (isSupportedImageType(source.mimeType, fileName)) {
    const sharpReady = await ensureSharp();
    if (!sharpReady) {
      throwProofingConflict(buildPreviewGenerationUnavailableMessage(source));
    }

    await generateImageDerivatives(
      source.sourceId,
      "order",
      storageKey,
      source.mimeType,
      storageProvider,
      args.organizationId,
      fileName,
    );
  } else {
    throwProofingConflict(`Preview generation failed. Unsupported artwork type: ${source.fileName}.`);
  }

  const refreshedSource = await loadLatestArtworkProofSource(tx, {
    ...args,
    selectedSourceIds: args.sourceId ? [args.sourceId] : null,
  });
  if (sourceHasUsablePreviewDerivative(refreshedSource)) {
    return {
      sourceType: source.sourceType,
      sourceId: source.sourceId,
      derivativeStatus: "ready",
      previewStatus: "ready",
      sourceFileName: refreshedSource?.fileName || source.fileName,
      message: "Preview generated successfully.",
    };
  }

  if (refreshedSource?.thumbStatus === "thumb_pending") {
    return {
      sourceType: source.sourceType,
      sourceId: source.sourceId,
      derivativeStatus: "pending",
      previewStatus: "missing_preview",
      sourceFileName: refreshedSource.fileName,
      message: "Preview generation started. Refresh proofing in a moment to continue.",
    };
  }

  throwProofingConflict(buildAttachmentPreviewGenerationFailureMessage(refreshedSource || source));
}

/**
 * Coalesce concurrent UI opens, polls, and retry clicks for the same source. The
 * promise is process-local because the canonical generators persist their own
 * durable status; a second process sees that status and returns without work.
 */
export async function generateLineItemArtworkPreviewDerivative(tx: any, args: {
  organizationId: string;
  lineItemId: string;
  sourceId?: string | null;
}): Promise<PreviewDerivativeGenerationResult> {
  const key = `${args.organizationId}:${args.lineItemId}:${args.sourceId || "default"}`;
  const existing = previewGenerationRuns.get(key);
  if (existing) return existing;

  const run = generateLineItemArtworkPreviewDerivativeImpl(tx, args).finally(() => {
    previewGenerationRuns.delete(key);
  });
  previewGenerationRuns.set(key, run);
  return run;
}

async function ensureProofAttachmentForSource(tx: any, args: {
  organizationId: string;
  lineItemId: string;
  source: ArtworkProofSource;
}): Promise<string> {
  // Artwork and proof are separate attachment roles even when they reference
  // the same canonical file. The caller holds the line workflow lock so the
  // lookup/create pair cannot produce duplicate bridges on repeated syncs.
  // Match the canonical-original identity precedence; never treat an empty URL
  // as file identity. Legacy attachments can have only a checksum/storage path.
  const fileIdentity = args.source.fileRecordId
    ? eq(orderAttachments.fileRecordId, args.source.fileRecordId)
    : args.source.checksum
      ? eq(orderAttachments.checksum, args.source.checksum)
      : args.source.relativePath
        ? eq(orderAttachments.relativePath, args.source.relativePath)
        : args.source.fileUrl
          ? eq(orderAttachments.fileUrl, args.source.fileUrl)
          : null;
  if (!fileIdentity) {
    throwProofingConflict("Selected file has no canonical file or storage identity for a proof draft.");
  }

  const [existing] = await tx
    .select({ id: orderAttachments.id })
    .from(orderAttachments)
    .innerJoin(orders, eq(orderAttachments.orderId, orders.id))
    .where(and(
      eq(orders.organizationId, args.organizationId),
      eq(orderAttachments.orderId, args.source.orderId),
      eq(orderAttachments.orderLineItemId, args.lineItemId),
      eq(orderAttachments.role, "proof"),
      fileIdentity,
    ))
    .orderBy(desc(orderAttachments.updatedAt), desc(orderAttachments.createdAt))
    .limit(1);

  if (existing) {
    return existing.id;
  }

  const [created] = await tx
    .insert(orderAttachments)
    .values({
      orderId: args.source.orderId,
      orderLineItemId: args.lineItemId,
      fileRecordId: args.source.fileRecordId,
      uploadedByUserId: args.source.uploadedByUserId,
      uploadedByName: args.source.uploadedByName,
      fileName: args.source.fileName,
      fileUrl: args.source.fileUrl,
      fileSize: args.source.fileSize,
      mimeType: args.source.mimeType,
      description: args.source.description,
      originalFilename: args.source.originalFilename,
      storedFilename: args.source.storedFilename,
      relativePath: args.source.relativePath,
      storageProvider: args.source.storageProvider as any,
      extension: args.source.extension,
      sizeBytes: args.source.sizeBytes,
      checksum: args.source.checksum,
      thumbnailRelativePath: args.source.thumbnailRelativePath,
      thumbnailGeneratedAt: args.source.thumbnailGeneratedAt,
      thumbKey: args.source.thumbKey,
      previewKey: args.source.previewKey,
      thumbnailUrl: args.source.thumbnailUrl,
      role: "proof",
      side: "na",
      isPrimary: true,
      updatedAt: new Date(),
    })
    .returning({ id: orderAttachments.id });

  return created.id;
}

async function ensureProofAttachmentForExistingAttachment(tx: any, args: {
  organizationId: string;
  lineItemId: string;
  attachmentId: string;
}): Promise<string> {
  const lineItem = await loadProofLineItem(tx, {
    organizationId: args.organizationId,
    lineItemId: args.lineItemId,
  });

  const [attachment] = await tx
    .select({
      sourceId: orderAttachments.id,
      orderId: orderAttachments.orderId,
      orderLineItemId: orderAttachments.orderLineItemId,
      role: orderAttachments.role,
      fileRecordId: orderAttachments.fileRecordId,
      fileName: orderAttachments.fileName,
      fileUrl: orderAttachments.fileUrl,
      fileSize: orderAttachments.fileSize,
      sizeBytes: orderAttachments.sizeBytes,
      mimeType: orderAttachments.mimeType,
      description: orderAttachments.description,
      originalFilename: orderAttachments.originalFilename,
      storedFilename: orderAttachments.storedFilename,
      relativePath: orderAttachments.relativePath,
      storageProvider: orderAttachments.storageProvider,
      extension: orderAttachments.extension,
      checksum: orderAttachments.checksum,
      thumbKey: orderAttachments.thumbKey,
      previewKey: orderAttachments.previewKey,
      thumbStatus: orderAttachments.thumbStatus,
      thumbError: orderAttachments.thumbError,
      thumbnailRelativePath: orderAttachments.thumbnailRelativePath,
      thumbnailGeneratedAt: orderAttachments.thumbnailGeneratedAt,
      thumbnailUrl: orderAttachments.thumbnailUrl,
      uploadedByUserId: orderAttachments.uploadedByUserId,
      uploadedByName: orderAttachments.uploadedByName,
      updatedAt: orderAttachments.updatedAt,
    })
    .from(orderAttachments)
    .innerJoin(orders, eq(orderAttachments.orderId, orders.id))
    .where(and(eq(orderAttachments.id, args.attachmentId), eq(orders.organizationId, args.organizationId)))
    .limit(1);

  if (!attachment) {
    throw Object.assign(new Error("Proof source file not found"), { statusCode: 404 });
  }

  if (attachment.orderId !== lineItem.orderId) {
    throwProofingConflict("Proof source file does not belong to the target order");
  }

  if (attachment.orderLineItemId && attachment.orderLineItemId !== lineItem.lineItemId) {
    throwProofingConflict("Proof source file belongs to a different line item");
  }

  if (String(attachment.role || "") === "proof" && attachment.orderLineItemId === lineItem.lineItemId) {
    return attachment.sourceId;
  }

  if (!["artwork", "attachment", "reference", "proof"].includes(String(attachment.role || ""))) {
    throwProofingConflict("Selected file is not eligible for proof draft creation");
  }

  return ensureProofAttachmentForSource(tx, {
    organizationId: args.organizationId,
    lineItemId: args.lineItemId,
    source: { ...attachment, sourceType: "attachment", orderLineItemId: lineItem.lineItemId },
  });
}

/** Reuses the verified proof storage boundary; a manual source PDF is never overwritten. */
export async function prepareManualProofFile(tx: any, args: {
  organizationId: string; lineItemId: string; attachmentId: string; actorUserId: string; pdfNotes?: string | null;
}): Promise<string> {
  const line = await loadProofLineItem(tx, args);
  const attachment = await loadProofAttachment(tx, { organizationId: args.organizationId, attachmentId: args.attachmentId });
  const [link] = await tx.select().from(orderAttachments).where(eq(orderAttachments.id, args.attachmentId)).limit(1);
  if (link.orderId !== line.orderId || (link.orderLineItemId && link.orderLineItemId !== args.lineItemId)) throwProofingConflict("Selected proof file belongs to another line item.");
  const original = await readProofFile(args.organizationId, attachment);
  if (!args.pdfNotes?.trim()) return args.attachmentId;
  if (original.mimeType !== "application/pdf") throwProofingConflict("Printed proof notes require a PDF. Select a PDF proof file or generate a proof from artwork.");
  const document = await PDFDocument.load(original.buffer);
  await appendProofNotesPages(document, args.pdfNotes);
  const snapshot = await buildProofInputSnapshot(tx, args);
  const artifact = await persistProofPdfArtifact({ organizationId: args.organizationId, actorUserId: args.actorUserId, snapshot,
    fileName: `review-${attachment.fileName}`, bytes: await document.save(), description: "Manual proof revision with customer PDF notes. Original file preserved." });
  return artifact.attachmentId;
}

export async function createLineItemProofVersionFromExistingAttachment(tx: any, args: {
  organizationId: string;
  lineItemId: string;
  attachmentId: string;
  createdByUserId: string;
  internalNotes?: string | null;
  customerMessage?: string | null;
  pdfNotes?: string | null;
  manualSourceAttachmentId?: string | null;
  revisesProofVersionId?: string | null;
  expectedUpdatedAt?: string | null;
}) {
  await lockWorkflowLines(tx, args.organizationId, [args.lineItemId]);
  const proofFileId = await ensureProofAttachmentForExistingAttachment(tx, {
    organizationId: args.organizationId,
    lineItemId: args.lineItemId,
    attachmentId: args.attachmentId,
  });

  return createLineItemProofVersion(tx, {
    organizationId: args.organizationId,
    lineItemId: args.lineItemId,
    proofFileId,
    createdByUserId: args.createdByUserId,
    internalNotes: args.internalNotes ?? null,
    customerMessage: args.customerMessage, pdfNotes: args.pdfNotes, manualSourceAttachmentId: args.manualSourceAttachmentId, revisesProofVersionId: args.revisesProofVersionId, expectedUpdatedAt: args.expectedUpdatedAt,
    sourceAction: proofFileId === args.attachmentId ? null : "proof_file_uploaded",
  });
}

/** Caller holds the workflow lock. Historical approved versions and approvals are never edited. */
export async function retireProofAuthorityForUpstream(tx: any, args: {
  organizationId: string;
  orderId: string;
  lineItemId: string;
  actorUserId: string;
  reason: string;
  destination: "design" | "proofing";
  previewOnly?: boolean;
}) {
  const line = await loadProofLineItem(tx, args);
  if (line.orderId !== args.orderId) throw Object.assign(new Error("Proof order context changed"), { statusCode: 409 });
  const versions = await tx.select({ version: lineItemProofVersions }).from(lineItemProofVersions)
    .where(and(eq(lineItemProofVersions.organizationId, args.organizationId), eq(lineItemProofVersions.orderId, args.orderId)));
  const memberships = await tx.select().from(proofVersionLineItems)
    .where(and(eq(proofVersionLineItems.organizationId, args.organizationId), eq(proofVersionLineItems.orderId, args.orderId)));
  const related = versions.map((row: any) => row.version).filter((version: any) =>
    version.lineItemId === args.lineItemId || memberships.some((member: any) => member.proofVersionId === version.id && member.lineItemId === args.lineItemId));
  const actionable = related.filter((version: any) => ["draft", "awaiting_response"].includes(version.status));
  if (actionable.length > 1) {
    throw Object.assign(new Error("Resolve conflicting active proof versions before returning upstream."), { statusCode: 409, code: "UPSTREAM_PROOF_CONFLICT" });
  }
  // A single-line return must not invalidate a different line's pending customer decision.
  if (actionable.some((version: any) => version.lineItemId !== args.lineItemId || memberships.some((member: any) => member.proofVersionId === version.id && member.lineItemId !== args.lineItemId))) {
    throw Object.assign(new Error("This line belongs to an active combined proof. Resolve the combined proof before returning an individual line upstream."), { statusCode: 409, code: "UPSTREAM_SHARED_PROOF" });
  }
  if (args.previewOnly) return {
    priorApprovedProofVersionId:line.approvedProofVersionId,
    priorProofs:related.map((v:any)=>({id:v.id,status:v.status,versionNumber:v.versionNumber})).sort((a:any,b:any)=>a.id.localeCompare(b.id)),
    supersededProofVersionIds:args.destination==='design'?actionable.map((v:any)=>v.id).sort():[],
    resumedProofVersionId:args.destination==='proofing'?actionable[0]?.id??null:null,
  };
  const superseded = args.destination === "design"
    ? await supersedeActionableProofVersions(tx, args)
    : [];
  await tx.update(orderLineItems).set({ approvedProofVersionId: null, updatedAt: new Date() })
    .where(and(eq(orderLineItems.id, args.lineItemId), eq(orderLineItems.orderId, args.orderId)));
  if (line.approvedProofVersionId || superseded.length) stageProofQueueMutation(args.organizationId, [line]);
  return {
    priorApprovedProofVersionId: line.approvedProofVersionId,
    priorProofs: related.map((version: any) => ({ id: version.id, status: version.status, versionNumber: version.versionNumber })),
    supersededProofVersionIds: superseded.map((version: any) => version.id),
    resumedProofVersionId: args.destination === "proofing" ? actionable[0]?.id ?? null : null,
  };
}

async function invalidateApprovedProofContext(tx: any, args: {
  organizationId: string;
  orderId: string;
  lineItemId: string;
  actorUserId?: string | null;
  reason: ProofSyncReason;
}) {
  await supersedeActionableProofVersions(tx, {
    organizationId: args.organizationId,
    orderId: args.orderId,
    lineItemId: args.lineItemId,
    actorUserId: args.actorUserId ?? null,
    reason: args.reason,
  });

  await tx
    .update(orderLineItems)
    .set({
      approvedProofVersionId: null,
      updatedAt: new Date(),
    })
    .where(eq(orderLineItems.id, args.lineItemId));

}

export function hasCurrentProofForFile(truth: Pick<ProofingReadModel, "currentActionableProofVersionId" | "approvedProofVersionId" | "proofVersionHistory">, proofFileId: string): boolean {
  const currentId = truth.currentActionableProofVersionId || truth.approvedProofVersionId;
  return Boolean(currentId && truth.proofVersionHistory.find((version) => version.id === currentId)?.proofFileId === proofFileId);
}

// Source changes can invalidate an approval, but only explicit commands in
// Proofing prepare new draft files.
export async function autoSyncCanonicalProofForLineItem(tx: any, args: {
  organizationId: string;
  lineItemId: string;
  actorUserId: string;
  reason: ProofSyncReason;
}): Promise<AutoSyncProofResult> {
  await lockWorkflowLines(tx, args.organizationId, [args.lineItemId]);
  const lineItem = await loadProofLineItem(tx, args);
  assertProofOrderNotCancelled(lineItem);
  if (!lineItem.requiresProofApproval) return { status: "not_required" };
  if (args.reason === "order_saved" || args.reason === "upstream_return") return { status: "awaiting_creation" };

  const truth = (await resolveProofingTruthMap(tx, { organizationId: args.organizationId, lineItems: [lineItem] })).get(args.lineItemId);
  if (!truth?.approvedProofVersionId && !truth?.proofVersionHistory.some(version => isActionableProofStatus(version.status))) {
    stageProofQueueMutation(args.organizationId, [lineItem]);
    return { status: "awaiting_creation" };
  }

  await invalidateApprovedProofContext(tx, { ...args, orderId: lineItem.orderId });
  const current = String(lineItem.workflowState || "").trim().toLowerCase();
  const preserveCurrent = ["in_production", "completed", "on_hold"].includes(current)
    || (lineItem.requiresPrepress && ["ready_for_prepress", "in_prepress"].includes(current));
  if (!preserveCurrent && current !== "awaiting_proof_approval") {
    await transitionLineItemWorkflowState(tx, {
      ...args,
      toState: "awaiting_proof_approval",
      metadata: { source: "proofing_source_changed", reason: args.reason },
    });
  }
  stageProofQueueMutation(args.organizationId, [lineItem]);
  return { status: "invalidated", toState: preserveCurrent ? current : "awaiting_proof_approval" };
}

function normalizeProofingQueueSlice(value: unknown): ProofQueueSlice {
  const normalized = String(value ?? "all").trim().toLowerCase();
  if (
    normalized === "awaiting_send" ||
    normalized === "awaiting_approval" ||
    normalized === "revision_requested" ||
    normalized === "approved"
  ) {
    return normalized;
  }

  return "all";
}

function deriveProofingQueueStatus(truth: ProofingReadModel): ProofQueueStatus {
  if (truth.currentActionableProofVersion?.status === "draft") return "awaiting_send";
  if (truth.approvedByOverride) return "approved_by_override";
  if (truth.approvedProofVersionId) return "approved";

  if (truth.currentActionableProofVersion?.status === "awaiting_response") {
    return "awaiting_approval";
  }

  const latestDecision = truth.proofDecisionHistory[0]?.decision ?? null;
  if (latestDecision === "revision_requested") {
    return "revision_requested";
  }

  if (latestDecision === "rejected") {
    return "rejected";
  }

  return "no_active_proof";
}

function deriveProofingQueueBadge(status: ProofQueueStatus): string {
  switch (status) {
    case "awaiting_send":
      return "Awaiting Send";
    case "awaiting_approval":
      return "Awaiting Approval";
    case "revision_requested":
      return "Revision Requested";
    case "approved":
      return "Approved";
    case "approved_by_override":
      return "Approved by Override";
    case "rejected":
      return "Rejected";
    default:
      return "Awaiting proof creation";
  }
}

export async function cancelProofVersion(tx: any, args: {
  organizationId: string;
  proofVersionId: string;
  actorUserId: string;
  reason?: string | null;
}) {
  await lockProofWorkflowLines(tx, args.organizationId, args.proofVersionId);
  try {
    const proofVersion = await loadProofVersion(tx, {
      organizationId: args.organizationId,
      proofVersionId: args.proofVersionId,
    });
    const packageLineItems = await loadProofPackageLineItems(tx, {
      organizationId: args.organizationId,
      proofVersionId: proofVersion.id,
      fallbackLineItemId: proofVersion.lineItemId,
    });

    if (proofVersion.status === "approved" || proofVersion.status === "rejected" || proofVersion.status === "revision_requested") {
      throwProofingBadRequest("Resolved proof versions cannot be cancelled from this workflow.");
    }

    if (proofVersion.status === "draft") {
      const [updatedDraft] = await tx
        .update(lineItemProofVersions)
        .set({
          status: "cancelled",
          updatedAt: new Date(),
        })
        .where(eq(lineItemProofVersions.id, proofVersion.id))
        .returning();

      for (const member of packageLineItems) {
        await appendProofingEvent(tx, {
          organizationId: args.organizationId,
          orderId: proofVersion.orderId,
          lineItemId: member.lineItemId,
          eventType: "proof_draft_cancelled",
          actorUserId: args.actorUserId,
          payload: {
            proofVersionId: proofVersion.id,
            versionNumber: proofVersion.versionNumber,
            previousProofStatus: proofVersion.status,
            newProofStatus: updatedDraft.status,
            reason: trimNullable(args.reason),
            packageLineItemCount: packageLineItems.length,
          },
        });
      }

      stageProofQueueMutation(args.organizationId, packageLineItems);
      return {
        proofVersion: updatedDraft,
        lineItem: packageLineItems[0],
        workflowTransition: null,
      };
    }

    if (proofVersion.status !== "awaiting_response") {
      const statusLabel = proofVersion.status === "superseded" ? "superseded" : proofVersion.status;
      throwProofingBadRequest(`Only active sent proof versions can be cancelled. Current status: ${statusLabel}.`);
    }

    const lineItem = packageLineItems[0];

    const [updatedVersion] = await tx
      .update(lineItemProofVersions)
      .set({
        status: "cancelled",
        updatedAt: new Date(),
      })
      .where(eq(lineItemProofVersions.id, proofVersion.id))
      .returning();

    await tx
      .update(orderLineItems)
      .set({
        approvedProofVersionId: null,
        requiresProofApproval: true,
        updatedAt: new Date(),
      })
      .where(inArray(orderLineItems.id, packageLineItems.map((item) => item.lineItemId)));

    const workflowTransitions: Array<Awaited<ReturnType<typeof transitionLineItemWorkflowState>> | null> = [];
    for (const member of packageLineItems) {
      let transition: Awaited<ReturnType<typeof transitionLineItemWorkflowState>> | null = null;
      const currentWorkflowState = String(member.workflowState || "").trim().toLowerCase();
      const proofPendingTarget =
        member.requiresPrepress && (currentWorkflowState === "ready_for_prepress" || currentWorkflowState === "in_prepress")
          ? (currentWorkflowState as any)
          : "awaiting_proof_approval";
      if (member.workflowState !== proofPendingTarget) {
        transition = await transitionLineItemWorkflowState(tx, {
          organizationId: args.organizationId,
          lineItemId: member.lineItemId,
          toState: proofPendingTarget,
          actorUserId: args.actorUserId,
          metadata: { source: "proofing_cancel_version", proofVersionId: proofVersion.id, versionNumber: proofVersion.versionNumber },
        });
      }
      workflowTransitions.push(transition);
      await appendProofingEvent(tx, {
        organizationId: args.organizationId,
        orderId: proofVersion.orderId,
        lineItemId: member.lineItemId,
        eventType: "proof_version_cancelled",
        actorUserId: args.actorUserId,
        payload: {
          proofVersionId: proofVersion.id,
          versionNumber: proofVersion.versionNumber,
          previousProofStatus: proofVersion.status,
          newProofStatus: updatedVersion.status,
          workflowToState: transition?.toState ?? member.workflowState,
          reason: trimNullable(args.reason),
          packageLineItemCount: packageLineItems.length,
        },
      });
    }

    stageProofQueueMutation(args.organizationId, packageLineItems);
    return {
      proofVersion: updatedVersion,
      lineItem,
      workflowTransition: workflowTransitions[0],
      workflowTransitions,
    };
  } catch (error: any) {
    normalizeProofingWriteError(error);
  }
}

function matchesProofingQueueSlice(status: ProofQueueStatus, slice: ProofQueueSlice): boolean {
  if (slice === "all") return true;
  if (slice === "approved") return status === "approved" || status === "approved_by_override";
  return status === slice;
}

function isProofRelevantTruth(truth: ProofingReadModel): boolean {
  return (
    truth.requiresProofApproval ||
    truth.approvedProofVersionId !== null ||
    truth.proofVersionHistory.length > 0 ||
    truth.proofDecisionHistory.length > 0 ||
    truth.manualApprovalOverrideHistory.length > 0 ||
    truth.workflowState === "awaiting_proof_approval"
  );
}

async function appendProofingEvent(tx: any, args: {
  organizationId: string;
  orderId: string;
  lineItemId: string;
  eventType: string;
  actorUserId?: string | null;
  payload?: Record<string, unknown>;
}) {
  const payload = args.payload ?? {};
  const note = trimNullable(
    typeof payload.note === "string"
      ? payload.note
      : typeof payload.reason === "string"
        ? payload.reason
        : typeof payload.responseNotes === "string"
          ? payload.responseNotes
          : typeof payload.internalNotes === "string"
            ? payload.internalNotes
            : typeof payload.internalNote === "string"
              ? payload.internalNote
              : null,
  );

  await tx.insert(orderAuditLog).values({
    orderId: args.orderId,
    orderLineItemId: args.lineItemId,
    userId: args.actorUserId ?? null,
    actionType: args.eventType,
    fromStatus: typeof payload.previousProofStatus === "string" ? payload.previousProofStatus : null,
    toStatus: typeof payload.newProofStatus === "string" ? payload.newProofStatus : null,
    note,
    metadata: {
      orderId: args.orderId,
      orderLineItemId: args.lineItemId,
      actorUserId: args.actorUserId ?? null,
      ...payload,
    },
  } as any);
}

// Legacy drafts need explicit creation evidence. The generic draft-created
// event alone was also written by the old artwork sync.
const staffCreatedProofDraft = sql<boolean>`exists (
  select 1 from ${orderAuditLog}
  where ${orderAuditLog.orderId} = ${lineItemProofVersions.orderId}
    and ${orderAuditLog.orderLineItemId} = ${lineItemProofVersions.lineItemId}
    and ${orderAuditLog.metadata}->>'proofVersionId' = ${lineItemProofVersions.id}
    and (${orderAuditLog.actionType} in ('proof_file_generated', 'proof_file_uploaded')
      or (${orderAuditLog.actionType} = 'proof_draft_created' and ${orderAuditLog.metadata}->>'staffCreated' = 'true'))
) or exists (
  select 1 from ${auditLogs}
  where ${auditLogs.organizationId} = ${lineItemProofVersions.organizationId}
    and ${auditLogs.entityType} = 'line_item_proof_version'
    and ${auditLogs.entityId} = ${lineItemProofVersions.id}
    and ${auditLogs.actionType} = 'CREATE'
    and ${auditLogs.newValues}->>'mode' in ('generated', 'uploaded', 'existing_attachment')
)`;

async function loadProofVersion(tx: any, args: { organizationId: string; proofVersionId: string }) {
  const [row] = await tx
    .select({
      id: lineItemProofVersions.id,
      organizationId: lineItemProofVersions.organizationId,
      orderId: lineItemProofVersions.orderId,
      lineItemId: lineItemProofVersions.lineItemId,
      proofFileId: lineItemProofVersions.proofFileId,
      versionNumber: lineItemProofVersions.versionNumber,
      customerVersionNumber: lineItemProofVersions.customerVersionNumber,
      // Keep the outer table qualifiers in this single-table selection.
      staffCreatedDraft: sql<boolean>`(${staffCreatedProofDraft})`,
      status: lineItemProofVersions.status,
      customerMessage: lineItemProofVersions.customerMessage,
      sentToName: lineItemProofVersions.sentToName,
      sentToEmail: lineItemProofVersions.sentToEmail,
      sentAt: lineItemProofVersions.sentAt,
      internalNotes: lineItemProofVersions.internalNotes,
      updatedAt: lineItemProofVersions.updatedAt,
      createdAt: lineItemProofVersions.createdAt,
    })
    .from(lineItemProofVersions)
    .where(and(eq(lineItemProofVersions.organizationId, args.organizationId), eq(lineItemProofVersions.id, args.proofVersionId)))
    .limit(1);

  if (!row) {
    throw Object.assign(new Error("Proof version not found"), { statusCode: 404 });
  }

  return row;
}

async function nextCustomerProofVersionNumber(tx: any, organizationId: string, primaryLineItemId: string): Promise<number> {
  const [release] = await tx
    .select({ nextVersionNumber: sql<number>`coalesce(max(coalesce(${lineItemProofVersions.customerVersionNumber}, ${lineItemProofVersions.versionNumber})), 0)::int + 1` })
    .from(lineItemProofVersions)
    .where(and(eq(lineItemProofVersions.organizationId, organizationId),
      eq(lineItemProofVersions.lineItemId, primaryLineItemId), isNotNull(lineItemProofVersions.sentAt)));
  return release?.nextVersionNumber ?? 1;
}

export async function getProofVersionFile(tx: any, args: { organizationId: string; proofVersionId: string }) {
  const version = await loadProofVersion(tx, args);
  const attachment = await loadProofAttachment(tx, { organizationId: args.organizationId, attachmentId: version.proofFileId });
  let error: string | null = null;
  try { await readProofFile(args.organizationId, attachment); }
  catch (failure) { error = failure instanceof Error ? failure.message : "Proof file unavailable."; }
  return {
    id: attachment.id, fileRecordId: attachment.fileRecordId, fileName: attachment.fileName,
    mimeType: attachment.mimeType, available: !error, error,
    authenticatedUrl: `/api/proofing/versions/${version.id}/file/content`,
    defaultEmailSubject: buildDefaultProofEmailSubject(version.sentAt
      ? version.customerVersionNumber ?? version.versionNumber
      : await nextCustomerProofVersionNumber(tx, args.organizationId, version.lineItemId)),
  };
}

export async function readProofVersionFile(tx: any, args: { organizationId: string; proofVersionId: string }) {
  const version = await loadProofVersion(tx, args);
  const attachment = await loadProofAttachment(tx, { organizationId: args.organizationId, attachmentId: version.proofFileId });
  return readProofFile(args.organizationId, attachment);
}

async function resolveProofingTruthMap(tx: any, args: {
  organizationId: string;
  lineItems: LoadedProofLineItem[];
}): Promise<Map<string, ProofingReadModel>> {
  const truthMap = new Map<string, ProofingReadModel>();
  const lineItemIds = args.lineItems.map((lineItem) => lineItem.lineItemId);

  if (lineItemIds.length === 0) {
    return truthMap;
  }

  const rawVersions = await tx
    .select({
      id: lineItemProofVersions.id,
      primaryLineItemId: lineItemProofVersions.lineItemId,
      lineItemId: proofVersionLineItems.lineItemId,
      proofFileId: lineItemProofVersions.proofFileId,
      versionNumber: lineItemProofVersions.versionNumber,
      customerVersionNumber: lineItemProofVersions.customerVersionNumber,
      staffCreatedDraft: staffCreatedProofDraft,
      status: lineItemProofVersions.status,
      sentAt: lineItemProofVersions.sentAt,
      createdAt: lineItemProofVersions.createdAt,
      updatedAt: lineItemProofVersions.updatedAt,
      internalNotes: lineItemProofVersions.internalNotes,
      customerMessage: lineItemProofVersions.customerMessage,
      sentToName: lineItemProofVersions.sentToName,
      sentToEmail: lineItemProofVersions.sentToEmail,
    })
    .from(lineItemProofVersions)
    .innerJoin(proofVersionLineItems, eq(proofVersionLineItems.proofVersionId, lineItemProofVersions.id))
    .where(and(eq(lineItemProofVersions.organizationId, args.organizationId), inArray(proofVersionLineItems.lineItemId, lineItemIds)))
    .orderBy(desc(lineItemProofVersions.versionNumber), desc(lineItemProofVersions.createdAt));

  const versionIds: string[] = Array.from(new Set(rawVersions.map((version: any) => String(version.id))));
  const rawPackageLineItems = versionIds.length === 0 ? [] : await tx
    .select({
      proofVersionId: proofVersionLineItems.proofVersionId,
      lineItemId: proofVersionLineItems.lineItemId,
      sortOrder: proofVersionLineItems.sortOrder,
      labelSnapshot: proofVersionLineItems.lineItemLabelSnapshot,
      sizeSnapshot: proofVersionLineItems.displaySizeSnapshot,
      quantitySnapshot: proofVersionLineItems.quantitySnapshot,
      description: orderLineItems.description,
      width: orderLineItems.width,
      height: orderLineItems.height,
      quantity: orderLineItems.quantity,
    })
    .from(proofVersionLineItems)
    .innerJoin(orderLineItems, eq(orderLineItems.id, proofVersionLineItems.lineItemId))
    .where(and(
      eq(proofVersionLineItems.organizationId, args.organizationId),
      inArray(proofVersionLineItems.proofVersionId, versionIds),
    ))
    .orderBy(proofVersionLineItems.sortOrder);

  const packageLineItemsByVersion = new Map<string, NonNullable<ProofVersionHistoryEntry["packageLineItems"]>>();
  for (const member of rawPackageLineItems) {
    const bucket = packageLineItemsByVersion.get(member.proofVersionId) ?? [];
    bucket.push({
      lineItemId: member.lineItemId,
      lineItemLabel: member.labelSnapshot || member.description || "Line item",
      displaySizeLabel: member.sizeSnapshot || (member.width && member.height ? `${member.width} x ${member.height}` : null),
      quantity: member.quantitySnapshot == null
        ? (member.quantity == null ? null : Number(member.quantity))
        : Number(member.quantitySnapshot),
    });
    packageLineItemsByVersion.set(member.proofVersionId, bucket);
  }

  const rawApprovals = await tx
    .select({
      id: lineItemProofApprovals.id,
      lineItemId: proofVersionLineItems.lineItemId,
      proofVersionId: lineItemProofApprovals.proofVersionId,
      decision: lineItemProofApprovals.decision,
      responseNotes: lineItemProofApprovals.responseNotes,
      responderName: lineItemProofApprovals.responderName,
      responderEmail: lineItemProofApprovals.responderEmail,
      responderSource: lineItemProofApprovals.responderSource,
      respondedAt: lineItemProofApprovals.respondedAt,
      createdAt: lineItemProofApprovals.createdAt,
    })
    .from(lineItemProofApprovals)
    .innerJoin(proofVersionLineItems, eq(proofVersionLineItems.proofVersionId, lineItemProofApprovals.proofVersionId))
    .where(and(eq(lineItemProofApprovals.organizationId, args.organizationId), inArray(proofVersionLineItems.lineItemId, lineItemIds)))
    .orderBy(desc(lineItemProofApprovals.respondedAt), desc(lineItemProofApprovals.createdAt));

  const rawManualOverrides = await tx
    .select({
      id: lineItemProofManualApprovalOverrides.id,
      orderId: lineItemProofManualApprovalOverrides.orderId,
      lineItemId: lineItemProofManualApprovalOverrides.lineItemId,
      proofVersionId: lineItemProofManualApprovalOverrides.proofVersionId,
      source: lineItemProofManualApprovalOverrides.source,
      overrideReason: lineItemProofManualApprovalOverrides.overrideReason,
      internalNote: lineItemProofManualApprovalOverrides.internalNote,
      actorUserId: lineItemProofManualApprovalOverrides.actorUserId,
      actorName: lineItemProofManualApprovalOverrides.actorName,
      actorEmail: lineItemProofManualApprovalOverrides.actorEmail,
      overriddenAt: lineItemProofManualApprovalOverrides.overriddenAt,
      createdAt: lineItemProofManualApprovalOverrides.createdAt,
    })
    .from(lineItemProofManualApprovalOverrides)
    .where(
      and(
        eq(lineItemProofManualApprovalOverrides.organizationId, args.organizationId),
        inArray(lineItemProofManualApprovalOverrides.lineItemId, lineItemIds),
      ),
    )
    .orderBy(desc(lineItemProofManualApprovalOverrides.overriddenAt), desc(lineItemProofManualApprovalOverrides.createdAt));

  const draftEvents = versionIds.length ? await tx.select({ metadata: orderAuditLog.metadata }).from(orderAuditLog).innerJoin(orders, eq(orders.id, orderAuditLog.orderId)).where(and(
    eq(orders.organizationId, args.organizationId), inArray(orderAuditLog.orderLineItemId, lineItemIds), eq(orderAuditLog.actionType, "proof_draft_created"),
  )) : [];
  const draftMetadata = new Map(draftEvents.map((event: any) => [event.metadata?.proofVersionId, event.metadata]));
  const deliveryAttempts = versionIds.length ? await tx.select().from(auditLogs).where(and(eq(auditLogs.organizationId, args.organizationId), eq(auditLogs.entityType, "proof_email_delivery"), inArray(auditLogs.entityId, versionIds))).orderBy(desc(auditLogs.createdAt)) : [];
  const deliveries = new Map<string, any>();
  for (const attempt of deliveryAttempts) if (!deliveries.has(attempt.entityId)) deliveries.set(attempt.entityId, attempt.newValues);

  const versionsByLineItem = new Map<string, ProofVersionHistoryEntry[]>();
  for (const version of rawVersions) {
    const bucket = versionsByLineItem.get(version.lineItemId) ?? [];
    bucket.push({
      id: version.id,
      proofFileId: version.proofFileId,
      primaryLineItemId: version.primaryLineItemId,
      versionNumber: version.versionNumber,
      customerVersionNumber: version.customerVersionNumber ?? (version.sentAt ? version.versionNumber : null),
      staffCreatedDraft: version.staffCreatedDraft,
      status: version.status,
      sentAt: toIsoString(version.sentAt),
      createdAt: toIsoString(version.createdAt)!,
      updatedAt: toIsoString(version.updatedAt)!,
      internalNotes: version.internalNotes ?? null,
      customerMessage: version.customerMessage ?? null,
      pdfNotes: (draftMetadata.get(version.id) as any)?.pdfNotes ?? null,
      manualSourceAttachmentId: (draftMetadata.get(version.id) as any)?.manualSourceAttachmentId ?? null,
      delivery: deliveries.get(version.id) ?? null,
      sentToName: version.sentToName ?? null,
      sentToEmail: version.sentToEmail ?? null,
      packageLineItems: packageLineItemsByVersion.get(version.id) ?? [],
    });
    versionsByLineItem.set(version.lineItemId, bucket);
  }

  const approvalsByLineItem = new Map<string, ProofDecisionHistoryEntry[]>();
  for (const approval of rawApprovals) {
    const bucket = approvalsByLineItem.get(approval.lineItemId) ?? [];
    bucket.push({
      id: approval.id,
      proofVersionId: approval.proofVersionId,
      decision: approval.decision,
      responseNotes: approval.responseNotes ?? null,
      responderName: approval.responderName ?? null,
      responderEmail: approval.responderEmail ?? null,
      responderSource: approval.responderSource ?? null,
      respondedAt: toIsoString(approval.respondedAt)!,
    });
    approvalsByLineItem.set(approval.lineItemId, bucket);
  }

  const manualOverridesByLineItem = new Map<string, ManualApprovalOverrideHistoryEntry[]>();
  for (const override of rawManualOverrides) {
    const bucket = manualOverridesByLineItem.get(override.lineItemId) ?? [];
    bucket.push({
      id: override.id,
      orderId: override.orderId,
      lineItemId: override.lineItemId,
      proofVersionId: override.proofVersionId,
      source: "manual_override",
      overrideReason: override.overrideReason,
      internalNote: override.internalNote ?? null,
      actorUserId: override.actorUserId ?? null,
      actorName: override.actorName ?? null,
      actorEmail: override.actorEmail ?? null,
      overriddenAt: toIsoString(override.overriddenAt)!,
    });
    manualOverridesByLineItem.set(override.lineItemId, bucket);
  }

  for (const lineItem of args.lineItems) {
    const versions = versionsByLineItem.get(lineItem.lineItemId) ?? [];
    const approvals = approvalsByLineItem.get(lineItem.lineItemId) ?? [];
    const manualOverrides = manualOverridesByLineItem.get(lineItem.lineItemId) ?? [];
    const currentActionableProofVersion = versions.find((version) => version.status === "awaiting_response" || (version.status === "draft" && version.staffCreatedDraft)) ?? null;
    const approvedProofVersion = lineItem.approvedProofVersionId
      ? versions.find((version) => version.id === lineItem.approvedProofVersionId) ?? null
      : null;
    const approvedNormalDecision = lineItem.approvedProofVersionId
      ? approvals.find(
          (approval) => approval.proofVersionId === lineItem.approvedProofVersionId && approval.decision === "approved",
        ) ?? null
      : null;
    const approvedManualOverride = lineItem.approvedProofVersionId
      ? manualOverrides.find((override) => override.proofVersionId === lineItem.approvedProofVersionId) ?? null
      : null;
    const approvedProofSource: ProofApprovalSource | null = approvedManualOverride
      ? "manual_override"
      : approvedNormalDecision
        ? "normal"
        : null;
    const approvalIdsByVersionId = new Map(approvals.map((approval) => [approval.proofVersionId, approval.id]));
    const currentActionableProofVersionId = currentActionableProofVersion?.id ?? null;
    const currentActionableProofDecisionId = currentActionableProofVersionId
      ? approvalIdsByVersionId.get(currentActionableProofVersionId) ?? null
      : null;

    truthMap.set(lineItem.lineItemId, {
      lineItemId: lineItem.lineItemId,
      orderId: lineItem.orderId,
      workflowState: normalizeProofingWorkflowState(lineItem.workflowState),
      requiresProofApproval: lineItem.requiresProofApproval,
      approvedProofVersionId: lineItem.approvedProofVersionId,
      approvedProofDecisionId: approvedNormalDecision?.id ?? null,
      approvedProofSource,
      approvedNormally: approvedProofSource === "normal",
      approvedByOverride: approvedProofSource === "manual_override",
      currentActionableProofVersionId,
      currentActionableProofDecisionId,
      currentActionableProofVersion,
      approvedProofVersion,
      currentProofInputSnapshot: null,
      currentDisplayedProofArtifact: null,
      proofVersionHistory: versions,
      proofDecisionHistory: approvals,
      manualApprovalOverrideHistory: manualOverrides,
      blockedPendingProofApproval: isBlockedPendingProofApproval({
        workflowState: lineItem.workflowState,
        requiresProofApproval: lineItem.requiresProofApproval,
        approvedProofVersionId: lineItem.approvedProofVersionId,
        currentActionableProofVersion,
      }),
    });
  }

  return truthMap;
}

function buildProofingQueueRow(base: LoadedProofQueueLineItem, truth: ProofingReadModel): ProofingQueueRow {
  const currentQueueStatus = deriveProofingQueueStatus(truth);
  // History is intentionally not an active display fallback. A cancelled or
  // resolved version may be previewed only after an explicit client selection.
  const currentDisplayedProofVersion = truth.currentActionableProofVersion ?? truth.approvedProofVersion ?? null;

  return {
    lineItemId: base.lineItemId,
    orderId: base.orderId,
    orderNumber: base.orderNumber,
    lineItemSortOrder: base.sortOrder,
    customerDisplayName: base.customerDisplayName,
    lineItemLabel: base.lineItemLabel,
    packageLabel: base.packageLabel,
    jobLabel: base.jobLabel,
    poNumber: base.poNumber,
    dueDate: toIsoString(base.dueDate),
    workflowState: truth.workflowState,
    currentQueueStatus,
    currentQueueBadge: deriveProofingQueueBadge(currentQueueStatus),
    currentDisplayedProofVersionId: currentDisplayedProofVersion?.id ?? null,
    currentDisplayedProofVersionLabel: currentDisplayedProofVersion?.customerVersionNumber != null
      ? formatProofVersionLabel(currentDisplayedProofVersion.customerVersionNumber)
      : currentDisplayedProofVersion?.status === "draft" ? "Draft · Not sent" : null,
    currentDisplayedProofVersionStatus: currentDisplayedProofVersion?.status ?? null,
    approvedProofVersionId: truth.approvedProofVersionId,
    approvedProofSource: truth.approvedProofSource,
    approvedNormally: truth.approvedNormally,
    approvedByOverride: truth.approvedByOverride,
    lastDecision: truth.proofDecisionHistory[0]?.decision ?? null,
    lastActivityAt: maxIsoTimestamp([
      toIsoString(base.updatedAt),
      truth.proofVersionHistory[0]?.updatedAt ?? null,
      truth.proofDecisionHistory[0]?.respondedAt ?? null,
      truth.manualApprovalOverrideHistory[0]?.overriddenAt ?? null,
    ]),
    blockedPendingProofApproval: truth.blockedPendingProofApproval,
    hasApprovedProof: truth.approvedProofVersionId !== null,
    requiresProofApproval: truth.requiresProofApproval,
    requiresPrepress: base.requiresPrepress,
    activeOwnerJobId: base.activeOwnerJobId ?? null,
    activeOwnerStationKey: base.activeOwnerStationKey ?? null,
    activeOwnerStepKey: base.activeOwnerStepKey ?? null,
    productionJobId: base.productionJobId ?? null,
    proofCount: truth.proofVersionHistory.length,
  };
}

function assertProofOrderNotCancelled(lineItem: LoadedProofLineItem): void {
  if (isCanceledOrder({
    state: lineItem.orderState,
    status: lineItem.orderStatus,
    canceledAt: lineItem.orderCanceledAt,
  })) {
    throwProofingConflict("Cancelled orders cannot advance proof approval workflow");
  }
}

export async function listProofingQueue(tx: any, args: {
  organizationId: string;
  slice?: ProofQueueSlice | null;
}): Promise<ProofingQueueResponse> {
  const slice = normalizeProofingQueueSlice(args.slice);

  const queueBaseRows: LoadedProofQueueLineItem[] = await tx
    .select({
      lineItemId: orderLineItems.id,
      orderId: orderLineItems.orderId,
      organizationId: orders.organizationId,
      orderNumber: orders.orderNumber,
      sortOrder: orderLineItems.sortOrder,
      customerDisplayName: sql<string | null>`coalesce(nullif(${customers.companyName}, ''), nullif(concat_ws(' ', ${customerContacts.firstName}, ${customerContacts.lastName}), ''))`,
      lineItemLabel: orderLineItems.description,
      packageLabel: orderLineItems.description,
      jobLabel: orders.label,
      poNumber: orders.poNumber,
      dueDate: orders.dueDate,
      workflowState: orderLineItems.workflowState,
      requiresPrepress: orderLineItems.requiresPrepress,
      requiresProofApproval: orderLineItems.requiresProofApproval,
      approvedProofVersionId: orderLineItems.approvedProofVersionId,
      updatedAt: orderLineItems.updatedAt,
    })
    .from(orderLineItems)
    .innerJoin(orders, eq(orderLineItems.orderId, orders.id))
    .leftJoin(customers, eq(orders.customerId, customers.id))
    .leftJoin(customerContacts, and(eq(orders.contactId, customerContacts.id), eq(customerContacts.organizationId, args.organizationId)))
    .where(
      and(
        eq(orders.organizationId, args.organizationId),
        notInArray(orders.state, ["closed", "canceled", "production_complete"]),
        // A production bypass clears proof approval, but prior proof history can
        // still satisfy the predicates below. It is not active proofing work.
        ne(orderLineItems.workflowState, "no_production_required" as any),
        eq(orderLineItems.requiresProofApproval, true),
      ),
    )
    .orderBy(desc(orderLineItems.updatedAt), desc(orders.updatedAt));

  const truthMap = await resolveProofingTruthMap(tx, {
    organizationId: args.organizationId,
    lineItems: queueBaseRows,
  });
  const activeOwnersByLineItem = await resolveActiveProductionOwners(tx, {
    organizationId: args.organizationId,
    lineItemIds: queueBaseRows.map((row) => row.lineItemId),
    debugLabel: "GET /api/proofing/queue",
  });
  const latestProductionJobRows = queueBaseRows.length > 0
    ? await tx
      .select({
        id: productionJobs.id,
        lineItemId: productionJobs.lineItemId,
      })
      .from(productionJobs)
      .where(and(
        eq(productionJobs.organizationId, args.organizationId),
        inArray(productionJobs.lineItemId, queueBaseRows.map((row) => row.lineItemId)),
        notInArray(productionJobs.status, ["void", "canceled", "cancelled"]),
      ))
      .orderBy(desc(productionJobs.updatedAt), desc(productionJobs.createdAt))
    : [];
  const latestProductionJobByLineItem = new Map<string, string>();
  for (const job of latestProductionJobRows) {
    if (!job.lineItemId || latestProductionJobByLineItem.has(job.lineItemId)) continue;
    latestProductionJobByLineItem.set(job.lineItemId, job.id);
  }

  const allRows = queueBaseRows
    .map((base) => {
      const truth = truthMap.get(base.lineItemId);
      if (!truth || !truth.requiresProofApproval) {
        return null;
      }

      const activeOwner = activeOwnersByLineItem.get(base.lineItemId);
      return buildProofingQueueRow({
        ...base,
        activeOwnerJobId: activeOwner?.id ?? null,
        activeOwnerStationKey: activeOwner?.stationKey ?? null,
        activeOwnerStepKey: activeOwner?.stepKey ?? null,
        productionJobId: latestProductionJobByLineItem.get(base.lineItemId) ?? null,
      }, truth);
    })
    .filter((row): row is ProofingQueueRow => row !== null)
    .sort((left, right) => {
      const delta = new Date(right.lastActivityAt).getTime() - new Date(left.lastActivityAt).getTime();
      if (delta !== 0) return delta;
      return String(left.orderNumber ?? left.lineItemId).localeCompare(String(right.orderNumber ?? right.lineItemId), undefined, {
        numeric: true,
        sensitivity: "base",
      });
    });

  const counts: ProofingQueueCounts = {
    all: allRows.length,
    awaitingSend: allRows.filter((row) => row.currentQueueStatus === "awaiting_send").length,
    awaitingApproval: allRows.filter((row) => row.currentQueueStatus === "awaiting_approval").length,
    revisionRequested: allRows.filter((row) => row.currentQueueStatus === "revision_requested").length,
    approved: allRows.filter((row) => row.currentQueueStatus === "approved" || row.currentQueueStatus === "approved_by_override").length,
  };

  return {
    slice,
    counts,
    rows: allRows.filter((row) => matchesProofingQueueSlice(row.currentQueueStatus, slice)),
  };
}

export async function createLineItemProofVersion(tx: any, args: {
  organizationId: string;
  lineItemId: string;
  proofFileId: string;
  createdByUserId: string;
  internalNotes?: string | null;
  customerMessage?: string | null;
  pdfNotes?: string | null;
  manualSourceAttachmentId?: string | null;
  revisesProofVersionId?: string | null;
  expectedUpdatedAt?: string | null;
  sourceAction?: "proof_file_uploaded" | "proof_file_generated" | null;
}) {
  try {
    const revisionMembers = args.revisesProofVersionId ? await loadProofPackageLineItems(tx, { organizationId: args.organizationId, proofVersionId: args.revisesProofVersionId, fallbackLineItemId: args.lineItemId }) : [];
    const targetLineIds = revisionMembers.length ? revisionMembers.map((member: any) => member.lineItemId) : [args.lineItemId];
    await lockWorkflowLines(tx, args.organizationId, targetLineIds);
    const lineItem = await loadProofLineItem(tx, {
      organizationId: args.organizationId,
      lineItemId: args.lineItemId,
    });
    assertProofOrderNotCancelled(lineItem);

    const [attachment] = await tx
      .select({
        id: orderAttachments.id,
        orderId: orderAttachments.orderId,
        orderLineItemId: orderAttachments.orderLineItemId,
        role: orderAttachments.role,
      })
      .from(orderAttachments)
      .innerJoin(orders, eq(orderAttachments.orderId, orders.id))
      .where(and(eq(orderAttachments.id, args.proofFileId), eq(orders.organizationId, args.organizationId)))
      .limit(1);

    if (!attachment) {
      throw Object.assign(new Error("Proof file not found"), { statusCode: 404 });
    }

    if (attachment.orderId !== lineItem.orderId || attachment.orderLineItemId !== lineItem.lineItemId) {
      throwProofingConflict("Proof file does not belong to the target line item");
    }

    if (String(attachment.role || "") !== "proof") {
      throwProofingConflict("Order attachment must have role=proof before creating a proof version");
    }

    if (args.revisesProofVersionId) {
      const original = await loadProofVersion(tx, { organizationId: args.organizationId, proofVersionId: args.revisesProofVersionId });
      if (original.lineItemId !== args.lineItemId || !args.expectedUpdatedAt || new Date(original.updatedAt).toISOString() !== new Date(args.expectedUpdatedAt).toISOString()) {
        throwProofingConflict("The proof changed since editing started. Refresh and review the exact version before creating its revision.");
      }
      const [newer] = await tx.select({ id: lineItemProofVersions.id }).from(lineItemProofVersions).where(and(
        eq(lineItemProofVersions.organizationId, args.organizationId), eq(lineItemProofVersions.lineItemId, args.lineItemId),
        sql`${lineItemProofVersions.versionNumber} > ${original.versionNumber}`,
      )).limit(1);
      if (newer) throwProofingConflict("A newer proof version exists. Review it before creating another revision.");
    }
    await supersedeObsoleteDraftVersions(tx, {
      organizationId: args.organizationId,
      orderId: lineItem.orderId,
      lineItemId: lineItem.lineItemId,
      actorUserId: args.createdByUserId,
      reason: "replaced_by_new_draft",
    });

    const [versionNumberRow] = await tx
      .select({ nextVersionNumber: sql<number>`coalesce(max(${lineItemProofVersions.versionNumber}), 0)::int + 1` })
      .from(lineItemProofVersions)
      .where(and(eq(lineItemProofVersions.organizationId, args.organizationId), eq(lineItemProofVersions.lineItemId, lineItem.lineItemId)));

    const [created] = await tx
      .insert(lineItemProofVersions)
      .values({
        organizationId: args.organizationId,
        orderId: lineItem.orderId,
        lineItemId: lineItem.lineItemId,
        proofFileId: args.proofFileId,
        versionNumber: versionNumberRow?.nextVersionNumber ?? 1,
        status: "draft",
        internalNotes: args.internalNotes ?? null,
        customerMessage: args.customerMessage ?? null,
        createdByUserId: args.createdByUserId,
        updatedAt: new Date(),
      })
      .returning();

    await tx.insert(proofVersionLineItems).values({
      organizationId: args.organizationId,
      orderId: lineItem.orderId,
      proofVersionId: created.id,
      lineItemId: lineItem.lineItemId,
      sortOrder: 0,
      lineItemLabelSnapshot: null,
      displaySizeSnapshot: null,
      quantitySnapshot: null,
    }).onConflictDoNothing();

    for (const [index, member] of revisionMembers.entries()) {
      if (member.lineItemId === lineItem.lineItemId) continue;
      assertProofOrderNotCancelled(member);
      if (member.orderId !== lineItem.orderId) throwProofingConflict("Proof package contains a different Order.");
      await tx.insert(proofVersionLineItems).values({ organizationId: args.organizationId, orderId: lineItem.orderId,
        proofVersionId: created.id, lineItemId: member.lineItemId, sortOrder: index + 1 }).onConflictDoNothing();
    }

    await appendProofingEvent(tx, {
      organizationId: args.organizationId,
      orderId: lineItem.orderId,
      lineItemId: lineItem.lineItemId,
      eventType: "proof_draft_created",
      actorUserId: args.createdByUserId,
      payload: {
        proofVersionId: created.id,
        proofFileId: created.proofFileId,
        versionNumber: created.versionNumber,
        newProofStatus: created.status,
        internalNotes: args.internalNotes ?? null,
        pdfNotes: args.pdfNotes ?? null,
        manualSourceAttachmentId: args.manualSourceAttachmentId ?? null,
        customerMessage: args.customerMessage ?? null,
        revisesProofVersionId: args.revisesProofVersionId ?? null,
        staffCreated: true,
      },
    });

    if (args.sourceAction) {
      await appendProofingEvent(tx, {
        organizationId: args.organizationId,
        orderId: lineItem.orderId,
        lineItemId: lineItem.lineItemId,
        eventType: args.sourceAction,
        actorUserId: args.createdByUserId,
        payload: {
          proofVersionId: created.id,
          proofFileId: created.proofFileId,
          versionNumber: created.versionNumber,
          newProofStatus: created.status,
        },
      });
    }

    stageProofQueueMutation(args.organizationId, revisionMembers.length ? revisionMembers : [lineItem]);
    return created;
  } catch (error: any) {
    normalizeProofingWriteError(error);
  }
}

async function loadProofPackageLineItems(tx: any, args: {
  organizationId: string;
  proofVersionId: string;
  fallbackLineItemId: string;
}) {
  const memberships = await tx
    .select({ lineItemId: proofVersionLineItems.lineItemId, sortOrder: proofVersionLineItems.sortOrder })
    .from(proofVersionLineItems)
    .where(and(
      eq(proofVersionLineItems.organizationId, args.organizationId),
      eq(proofVersionLineItems.proofVersionId, args.proofVersionId),
    ))
    .orderBy(proofVersionLineItems.sortOrder);
  const ids = memberships.length > 0 ? memberships.map((row: any) => row.lineItemId) : [args.fallbackLineItemId];
  return Promise.all(ids.map((lineItemId: string) => loadProofLineItem(tx, {
    organizationId: args.organizationId,
    lineItemId,
  })));
}

export async function markProofVersionSent(tx: any, args: {
  organizationId: string;
  proofVersionId: string;
  actorUserId: string;
  sentToName?: string | null;
  sentToEmail?: string | null;
  customerMessage?: string | null;
  customerVisibleDisclaimer?: string | null;
}) {
  await lockProofWorkflowLines(tx, args.organizationId, args.proofVersionId);
  try {
    const proofVersion = await loadProofVersion(tx, {
      organizationId: args.organizationId,
      proofVersionId: args.proofVersionId,
    });
    const packageLineItems = await loadProofPackageLineItems(tx, {
      organizationId: args.organizationId,
      proofVersionId: proofVersion.id,
      fallbackLineItemId: proofVersion.lineItemId,
    });
    packageLineItems.forEach(assertProofOrderNotCancelled);
    const lineItem = packageLineItems[0];

    if (proofVersion.status !== "draft") {
      throwProofingConflict("Only draft proof versions can be sent for review");
    }

    if (!proofVersion.staffCreatedDraft) {
      throwProofingConflict("Generate a proof draft from the intended artwork before sending. The older draft will remain in history.");
    }
    const targetIds = new Set<string>(packageLineItems.map((item) => item.lineItemId));
    const outstanding = await tx.select({
      id: lineItemProofVersions.id,
      primaryLineItemId: lineItemProofVersions.lineItemId,
    }).from(lineItemProofVersions)
      .innerJoin(proofVersionLineItems, eq(proofVersionLineItems.proofVersionId, lineItemProofVersions.id))
      .where(and(
        eq(lineItemProofVersions.organizationId, args.organizationId),
        inArray(proofVersionLineItems.lineItemId, Array.from(targetIds)),
        eq(lineItemProofVersions.status, "awaiting_response"),
      ));
    const previousReviews = new Map<string, string>(outstanding.map((row: { id: string; primaryLineItemId: string }) => [row.id, row.primaryLineItemId]));
    for (const [id, primaryLineItemId] of Array.from(previousReviews)) {
      const members = await loadProofPackageLineItems(tx, {
        organizationId: args.organizationId, proofVersionId: id, fallbackLineItemId: primaryLineItemId,
      });
      if (members.length !== targetIds.size || members.some(member => !targetIds.has(member.lineItemId))) {
        throwProofingConflict("An outstanding combined proof has different line items. Resolve that review before sending this proof.");
      }
    }

    const artifact = buildProofArtifactSummary({
      attachment: await loadProofAttachment(tx, {
        organizationId: args.organizationId,
        attachmentId: proofVersion.proofFileId,
      }),
      snapshot: await buildProofInputSnapshot(tx, {
        organizationId: args.organizationId,
        lineItemId: proofVersion.lineItemId,
      }),
    });

    await readProofVersionFile(tx, { organizationId: args.organizationId, proofVersionId: proofVersion.id });

    if (!proofArtifactIsCustomerSendable(artifact)) {
      throw Object.assign(new Error(INCOMPLETE_PROOF_MESSAGE), { statusCode: 400 });
    }

    await tx
      .update(orderLineItems)
      .set({
        requiresProofApproval: true,
        approvedProofVersionId: null,
        updatedAt: new Date(),
      })
      .where(inArray(orderLineItems.id, packageLineItems.map((item) => item.lineItemId)));

    // An earlier link remains bound to its file and resolves read-only once
    // the matching package has been replaced by a newly released review.
    for (const [priorVersionId, primaryLineItemId] of Array.from(previousReviews)) {
      await supersedeProofVersions(tx, {
        organizationId: args.organizationId, orderId: proofVersion.orderId, lineItemId: primaryLineItemId,
        actorUserId: args.actorUserId, statuses: ["awaiting_response"],
        proofVersionIds: [priorVersionId], reason: "revised_proof_released",
      });
    }
    const nextVersionNumber = await nextCustomerProofVersionNumber(tx, args.organizationId, proofVersion.lineItemId);

    const [updatedVersion] = await tx
      .update(lineItemProofVersions)
      .set({
        status: "awaiting_response",
        customerVersionNumber: nextVersionNumber,
        sentToName: args.sentToName ?? null,
        sentToEmail: args.sentToEmail ?? null,
        customerMessage: args.customerMessage ?? null,
        customerVisibleDisclaimer: args.customerVisibleDisclaimer ?? null,
        sentByUserId: args.actorUserId,
        sentAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(lineItemProofVersions.id, proofVersion.id))
      .returning();

    const workflowTransitions = [];
    for (const member of packageLineItems) {
      const currentWorkflowState = String(member.workflowState || "").trim().toLowerCase();
      const proofAwaitingTarget =
        member.requiresPrepress && (currentWorkflowState === "ready_for_prepress" || currentWorkflowState === "in_prepress")
          ? (currentWorkflowState as any)
          : "awaiting_proof_approval";
      const preservePhysical = ["ready_for_production", "in_production", "completed", "on_hold"].includes(currentWorkflowState);
      const transition = preservePhysical ? { lineItemId: member.lineItemId, fromState: currentWorkflowState, toState: currentWorkflowState, ownershipAction: "none" }
        : await transitionLineItemWorkflowState(tx, {
        organizationId: args.organizationId,
        lineItemId: member.lineItemId,
        toState: proofAwaitingTarget,
        actorUserId: args.actorUserId,
        metadata: { source: "proofing_send_for_review", proofVersionId: proofVersion.id, versionNumber: updatedVersion.customerVersionNumber },
      });
      workflowTransitions.push(transition);
      await appendProofingEvent(tx, {
        organizationId: args.organizationId,
        orderId: proofVersion.orderId,
        lineItemId: member.lineItemId,
        eventType: "proof_sent",
        actorUserId: args.actorUserId,
        payload: {
          proofVersionId: proofVersion.id,
          versionNumber: updatedVersion.customerVersionNumber,
          previousProofStatus: proofVersion.status,
          newProofStatus: updatedVersion.status,
          workflowToState: transition.toState,
          sentToEmail: args.sentToEmail ?? null,
          customerMessage: args.customerMessage ?? null,
          packageLineItemCount: packageLineItems.length,
        },
      });
    }

    stageProofQueueMutation(args.organizationId, packageLineItems);
    return { proofVersion: updatedVersion, workflowTransition: workflowTransitions[0], workflowTransitions };
  } catch (error: any) {
    normalizeProofingWriteError(error);
  }
}

export async function recordProofResponse(tx: any, args: {
  organizationId: string;
  proofVersionId: string;
  actorUserId?: string | null;
  responderName?: string | null;
  responderEmail?: string | null;
  responderSource?: string | null;
  decision: ProofDecision;
  responseNotes?: string | null;
}) {
  await lockProofWorkflowLines(tx, args.organizationId, args.proofVersionId);
  try {
    const proofVersion = await loadProofVersion(tx, {
      organizationId: args.organizationId,
      proofVersionId: args.proofVersionId,
    });

    if (proofVersion.status === "cancelled") {
      throwProofingConflict("This proof version has been cancelled and is no longer available for approval.");
    }

    if (proofVersion.status === "superseded") {
      throwProofingConflict("This proof version has been replaced by a newer proof and is no longer available for approval.");
    }

    if (proofVersion.status === "approved" || proofVersion.status === "rejected" || proofVersion.status === "revision_requested") {
      throwProofingConflict("This proof has already been reviewed.");
    }

    if (proofVersion.status !== "awaiting_response") {
      throwProofingConflict("Only active sent proof versions awaiting response can be decided");
    }

    const packageLineItems = await loadProofPackageLineItems(tx, {
      organizationId: args.organizationId,
      proofVersionId: proofVersion.id,
      fallbackLineItemId: proofVersion.lineItemId,
    });
    packageLineItems.forEach(assertProofOrderNotCancelled);
    const lineItem = packageLineItems[0];

    const [existingResponse] = await tx
      .select({ id: lineItemProofApprovals.id })
      .from(lineItemProofApprovals)
      .where(eq(lineItemProofApprovals.proofVersionId, proofVersion.id))
      .limit(1);

    if (existingResponse) {
      throwProofingConflict("This proof has already been reviewed.");
    }

    const [approval] = await tx
      .insert(lineItemProofApprovals)
      .values({
        organizationId: args.organizationId,
        orderId: lineItem.orderId,
        lineItemId: lineItem.lineItemId,
        proofVersionId: proofVersion.id,
        decision: args.decision,
        responseNotes: args.responseNotes ?? null,
        responderUserId: args.actorUserId ?? null,
        responderName: args.responderName ?? null,
        responderEmail: args.responderEmail ?? null,
        responderSource: args.responderSource ?? (args.actorUserId ? "internal" : "external"),
      })
      .returning();

    const nextProofStatus: ProofVersionStatus = args.decision;
    await tx
      .update(lineItemProofVersions)
      .set({
        status: nextProofStatus,
        updatedAt: new Date(),
      })
      .where(eq(lineItemProofVersions.id, proofVersion.id));

    await tx
      .update(orderLineItems)
      .set({
        approvedProofVersionId: args.decision === "approved" ? proofVersion.id : null,
        updatedAt: new Date(),
      })
      .where(inArray(orderLineItems.id, packageLineItems.map((item) => item.lineItemId)));

    const workflowTransitions = [];
    for (const member of packageLineItems) {
      const physicalOrHistorical = ["ready_for_production", "in_production", "completed", "canceled", "on_hold"].includes(member.workflowState);
      const prepared = await tx.select({ id: prepressSessions.id }).from(prepressSessions).where(and(
        eq(prepressSessions.organizationId, args.organizationId), eq(prepressSessions.lineItemId, member.lineItemId),
        eq(prepressSessions.status, "complete"), sql`${prepressSessions.completedAt} >= ${proofVersion.createdAt}`,
      )).limit(1);
      const nextWorkflowState = physicalOrHistorical || (args.decision === "approved" && ["needs_design", "in_design", "in_prepress", "ready_for_prepress"].includes(member.workflowState))
        ? normalizeProofingWorkflowState(member.workflowState)
        : deriveProofResponseWorkflowState({ decision: args.decision, requiresPrepress: member.requiresPrepress && !prepared.length });
      const owner = physicalOrHistorical ? await findActiveJobForLineItem(tx, { organizationId: args.organizationId, lineItemId: member.lineItemId }) : null;
      const transition = physicalOrHistorical ? { lineItemId: member.lineItemId, fromState: member.workflowState, toState: member.workflowState,
        activeOwnerJobId: owner?.id ?? null, activeOwnerStationKey: owner?.stationKey ?? null, ownershipAction: "none" }
        : await transitionLineItemWorkflowState(tx, {
        organizationId: args.organizationId,
        lineItemId: member.lineItemId,
        toState: nextWorkflowState === "ready_for_production" && (await getOrderCreditHold(tx, { organizationId: args.organizationId, orderId: member.orderId })).creditHold.held
          ? normalizeProofingWorkflowState(member.workflowState) : nextWorkflowState,
        actorUserId: args.actorUserId ?? null,
        metadata: {
          source: "proofing_record_response",
          proofVersionId: proofVersion.id,
          approvalId: approval.id,
          decision: args.decision,
        },
      });
      workflowTransitions.push(transition);
      await appendProofingEvent(tx, {
        organizationId: args.organizationId,
        orderId: member.orderId,
        lineItemId: member.lineItemId,
        eventType:
          args.decision === "approved"
            ? "proof_approved"
            : args.decision === "rejected"
              ? "proof_rejected"
              : "proof_revision_requested",
        actorUserId: args.actorUserId ?? null,
        payload: {
          proofVersionId: proofVersion.id,
          approvalId: approval.id,
          previousProofStatus: proofVersion.status,
          newProofStatus: nextProofStatus,
          workflowToState: transition.toState,
          customerAction: !args.actorUserId || args.responderSource === "customer",
          responseNotes: args.responseNotes ?? null,
          packageLineItemCount: packageLineItems.length,
          correctionRequired: physicalOrHistorical && args.decision !== "approved",
          physicalWorkPreserved: physicalOrHistorical,
        },
      });
    }

    stageProofQueueMutation(args.organizationId, packageLineItems);
    return {
      approval,
      workflowTransition: workflowTransitions[0],
      workflowTransitions,
    };
  } catch (error: any) {
    normalizeProofingWriteError(error);
  }
}

export async function recordManualProofApprovalOverride(tx: any, args: {
  organizationId: string;
  lineItemId: string;
  proofVersionId?: string | null;
  actorUserId: string;
  actorName?: string | null;
  actorEmail?: string | null;
  overrideReason: string;
  internalNote?: string | null;
}) {
  try {
    await lockWorkflowLines(tx, args.organizationId, [args.lineItemId]);
    const overrideReason = trimNullable(args.overrideReason);
    if (!overrideReason) {
      throwProofingBadRequest("Manual approval override reason is required");
    }

    const lineItem = await loadProofLineItem(tx, {
      organizationId: args.organizationId,
      lineItemId: args.lineItemId,
    });
    assertProofOrderNotCancelled(lineItem);

    if (lineItem.approvedProofVersionId) {
      throwProofingConflict("This line item already has an approved proof");
    }

    const candidateVersions = await tx
      .select({
        id: lineItemProofVersions.id,
        status: lineItemProofVersions.status,
        versionNumber: lineItemProofVersions.versionNumber,
        createdAt: lineItemProofVersions.createdAt,
      })
      .from(lineItemProofVersions)
      .where(
        and(
          eq(lineItemProofVersions.organizationId, args.organizationId),
          eq(lineItemProofVersions.lineItemId, lineItem.lineItemId),
        ),
      )
      .orderBy(
        sql`case ${lineItemProofVersions.status}
          when 'awaiting_response' then 0
          when 'draft' then 1
          when 'revision_requested' then 2
          when 'rejected' then 3
          when 'cancelled' then 4
          when 'superseded' then 5
          else 6
        end`,
        desc(lineItemProofVersions.versionNumber),
        desc(lineItemProofVersions.createdAt),
      );

    const proofGate = await resolveLineItemProofReleaseGate(tx, {
      organizationId: args.organizationId,
      lineItemId: lineItem.lineItemId,
    });

    const overrideEligible =
      lineItem.requiresProofApproval ||
      lineItem.workflowState === "awaiting_proof_approval" ||
      candidateVersions.length > 0 ||
      !proofGate.allowed;

    if (!overrideEligible) {
      throwProofingConflict("Line item is not eligible for manual approval override");
    }

    const requestedProofVersionId = trimNullable(args.proofVersionId);
    let proofVersion = null as Awaited<ReturnType<typeof loadProofVersion>> | null;

    if (requestedProofVersionId) {
      proofVersion = await loadProofVersion(tx, {
        organizationId: args.organizationId,
        proofVersionId: requestedProofVersionId,
      });

      if (proofVersion.lineItemId !== lineItem.lineItemId || proofVersion.orderId !== lineItem.orderId) {
        throwProofingConflict("Proof version does not belong to the target line item");
      }
    } else if (candidateVersions.length > 0) {
      proofVersion = await loadProofVersion(tx, {
        organizationId: args.organizationId,
        proofVersionId: candidateVersions[0].id,
      });
    }

    if (!proofVersion) {
      throwProofingConflict("Proof context is unavailable for manual approval override. Use Mark Proof Not Required to bypass the proof gate without a proof version.");
    }

    if (proofVersion.status === "approved") {
      throwProofingConflict("This proof version is already approved");
    }

    // A deliberate upstream return retires these versions, including old drafts. An override
    // must approve a successor, not restore obsolete authority through a historical version.
    const [retiredByReturn] = await tx.select({ id: auditLogs.id }).from(auditLogs).where(and(
      eq(auditLogs.organizationId, args.organizationId), eq(auditLogs.entityType, "order_line_item"),
      eq(auditLogs.entityId, lineItem.lineItemId),
      sql`${auditLogs.newValues}->>'source' = 'return_upstream'`,
      sql`${auditLogs.newValues}->>'resumedProofVersionId' is distinct from ${proofVersion.id}`,
      sql`${auditLogs.oldValues}->'priorProofs' @> ${JSON.stringify([{ id: proofVersion.id }])}::jsonb`,
    )).limit(1);
    if (retiredByReturn) throwProofingConflict("This proof was retired by Return Upstream. Approve a current successor proof instead.");

    const [existingResponse] = await tx
      .select({ id: lineItemProofApprovals.id })
      .from(lineItemProofApprovals)
      .where(eq(lineItemProofApprovals.proofVersionId, proofVersion.id))
      .limit(1);

    const [existingOverride] = await tx
      .select({ id: lineItemProofManualApprovalOverrides.id })
      .from(lineItemProofManualApprovalOverrides)
      .where(eq(lineItemProofManualApprovalOverrides.proofVersionId, proofVersion.id))
      .limit(1);

    if (existingOverride) {
      throwProofingConflict("A manual approval override already exists for this proof version");
    }

    const [manualApprovalOverride] = await tx
      .insert(lineItemProofManualApprovalOverrides)
      .values({
        organizationId: args.organizationId,
        orderId: lineItem.orderId,
        lineItemId: lineItem.lineItemId,
        proofVersionId: proofVersion.id,
        source: "manual_override",
        overrideReason,
        internalNote: trimNullable(args.internalNote),
        actorUserId: args.actorUserId,
        actorName: trimNullable(args.actorName),
        actorEmail: trimNullable(args.actorEmail),
      })
      .returning();

    const preservesTerminalProofStatus = proofVersion.status === "cancelled" || proofVersion.status === "superseded";
    const manualOverrideProofStatus = preservesTerminalProofStatus ? proofVersion.status : "approved";

    if (!preservesTerminalProofStatus) {
      await tx
        .update(lineItemProofVersions)
        .set({
          status: "approved",
          updatedAt: new Date(),
        })
        .where(eq(lineItemProofVersions.id, proofVersion.id));
    }

    await tx
      .update(orderLineItems)
      .set({
        approvedProofVersionId: proofVersion.id,
        updatedAt: new Date(),
      })
      .where(eq(orderLineItems.id, lineItem.lineItemId));

    const workflowTransition = await reconcileLineItemProofGateRelease(tx, {
      organizationId: args.organizationId,
      lineItemId: lineItem.lineItemId,
      actorUserId: args.actorUserId,
      source: "proofing_manual_approval_override",
    });

    await appendProofingEvent(tx, {
      organizationId: args.organizationId,
      orderId: lineItem.orderId,
      lineItemId: lineItem.lineItemId,
      eventType: "proof_approved",
      actorUserId: args.actorUserId,
      payload: {
        manualApprovalOverrideId: manualApprovalOverride.id,
        proofVersionId: proofVersion.id,
        previousProofStatus: proofVersion.status,
        newProofStatus: manualOverrideProofStatus,
        approvalSource: "manual_override",
        reason: overrideReason,
        internalNote: trimNullable(args.internalNote),
        customerAction: false,
        workflowToState: workflowTransition.toState,
        previousNormalResponseId: existingResponse?.id ?? null,
      },
    });

    stageProofQueueMutation(args.organizationId, [lineItem]);
    return {
      manualApprovalOverride,
      workflowTransition,
      proofVersionId: proofVersion.id,
    };
  } catch (error: any) {
    normalizeProofingWriteError(error);
  }
}

export async function recordManualProofApprovalOverrides(tx: any, args: {
  organizationId: string;
  lineItemIds: string[];
  actorUserId: string;
  actorName?: string | null;
  actorEmail?: string | null;
  overrideReason: string;
  internalNote?: string | null;
}) {
  if (!Array.isArray(args.lineItemIds) || args.lineItemIds.length === 0) {
    throwProofingBadRequest("Select at least one proof item to override");
  }

  const lineItemIds = args.lineItemIds.map((lineItemId) => trimNullable(lineItemId));
  if (lineItemIds.some((lineItemId) => !lineItemId)) {
    throwProofingBadRequest("Each selected proof item must have a valid id");
  }
  if (new Set(lineItemIds).size !== lineItemIds.length) {
    throwProofingBadRequest("Selected proof items must not contain duplicates");
  }

  const results = [];
  for (const lineItemId of lineItemIds) {
    results.push(await recordManualProofApprovalOverride(tx, {
      organizationId: args.organizationId,
      lineItemId: lineItemId!,
      actorUserId: args.actorUserId,
      actorName: args.actorName ?? null,
      actorEmail: args.actorEmail ?? null,
      overrideReason: args.overrideReason,
      internalNote: args.internalNote ?? null,
    }));
  }
  return results;
}

export async function markLineItemProofNotRequired(tx: any, args: {
  organizationId: string;
  lineItemId: string;
  actorUserId: string;
  reason: string;
  internalNote?: string | null;
}) {
  await lockWorkflowLines(tx, args.organizationId, [args.lineItemId]);
  const reason = trimNullable(args.reason);
  if (!reason) {
    throwProofingBadRequest("Reason is required to mark proof not required");
  }

  const lineItem = await loadProofLineItem(tx, {
    organizationId: args.organizationId,
    lineItemId: args.lineItemId,
  });
  assertProofOrderNotCancelled(lineItem);

  const proofGate = await resolveLineItemProofReleaseGate(tx, {
    organizationId: args.organizationId,
    lineItemId: lineItem.lineItemId,
  });

  if (!lineItem.requiresProofApproval && lineItem.workflowState !== "awaiting_proof_approval" && proofGate.allowed) {
    throwProofingConflict("Proof approval is not blocking this line item");
  }

  await cancelActionableProofVersions(tx, {
    organizationId: args.organizationId,
    orderId: lineItem.orderId,
    lineItemId: lineItem.lineItemId,
    actorUserId: args.actorUserId,
    reason: "proof_not_required",
  });

  await tx
    .update(orderLineItems)
    .set({
      requiresProofApproval: false,
      approvedProofVersionId: null,
      updatedAt: new Date(),
    })
    .where(eq(orderLineItems.id, lineItem.lineItemId));

  const workflowTransition = await reconcileLineItemProofGateRelease(tx, {
    organizationId: args.organizationId,
    lineItemId: lineItem.lineItemId,
    actorUserId: args.actorUserId,
    source: "proofing_mark_not_required",
  });

  await appendProofingEvent(tx, {
    organizationId: args.organizationId,
    orderId: lineItem.orderId,
    lineItemId: lineItem.lineItemId,
    eventType: "proof_not_required",
    actorUserId: args.actorUserId,
    payload: {
      previousRequiresProofApproval: lineItem.requiresProofApproval,
      newRequiresProofApproval: false,
      reason,
      internalNote: trimNullable(args.internalNote),
      workflowToState: workflowTransition.toState,
    },
  });

  stageProofQueueMutation(args.organizationId, [lineItem]);
  return {
    lineItemId: lineItem.lineItemId,
    workflowTransition,
  };
}

export async function resolveLineItemProofingTruth(tx: any, args: {
  organizationId: string;
  lineItemId: string;
}): Promise<ProofingReadModel> {
  const lineItem = await loadProofLineItem(tx, {
    organizationId: args.organizationId,
    lineItemId: args.lineItemId,
  });

  const truthMap = await resolveProofingTruthMap(tx, {
    organizationId: args.organizationId,
    lineItems: [lineItem],
  });

  const truth = truthMap.get(args.lineItemId);
  if (!truth) {
    throw Object.assign(new Error("Failed to resolve proofing truth"), { statusCode: 500 });
  }

  const currentProofInputSnapshot = await buildProofInputSnapshot(tx, {
    organizationId: args.organizationId,
    lineItemId: args.lineItemId,
  });

  // Do not promote the newest history entry to the active workspace. This is
  // especially important immediately after a draft is cancelled.
  const currentDisplayedVersion = truth.currentActionableProofVersion ?? truth.approvedProofVersion ?? null;
  const currentDisplayedProofArtifact = currentDisplayedVersion
    ? buildProofArtifactSummary({
        attachment: await loadProofAttachment(tx, {
          organizationId: args.organizationId,
          attachmentId: currentDisplayedVersion.proofFileId,
        }),
        snapshot: currentProofInputSnapshot,
      })
    : null;

  const proofGate = await resolveLineItemProofReleaseGate(tx, args);
  const earlyReleaseHistory = await tx.select().from(lineItemProofEarlyReleases).where(and(
    eq(lineItemProofEarlyReleases.organizationId, args.organizationId), eq(lineItemProofEarlyReleases.lineItemId, args.lineItemId),
  )).orderBy(desc(lineItemProofEarlyReleases.authorizedAt));
  const owner = await findActiveJobForLineItem(tx, args);
  return {
    ...truth,
    proofGate,
    earlyReleaseHistory: earlyReleaseHistory.map((row: any) => ({ ...row, authorizedAt: new Date(row.authorizedAt).toISOString() })),
    earlyReleaseReview: { expectedUpdatedAt: new Date(lineItem.updatedAt!).toISOString(), expectedOwnerJobId: owner?.id ?? null, revision: proofGate.currentRevision },
    currentProofInputSnapshot,
    currentDisplayedProofArtifact,
  };
}

/** Explicit exception to the canonical gate; caller owns the transaction. */
export async function releaseProofToProductionEarly(tx: any, input: {
  organizationId: string; lineItemId: string; actorUserId: string; reason: string; confirmed: boolean;
  operationId: string; proofVersionId: string; artworkFingerprint: string;
  expectedUpdatedAt: string; expectedOwnerJobId: string;
}) {
  const fail = (message: string, code = "EARLY_RELEASE_BLOCKED", statusCode = 409) => Object.assign(new Error(message), { statusCode, code });
  const reason = input.reason.trim();
  if (!input.confirmed || !reason || reason.length > 2000) throw fail("Confirm early release and provide a reason (up to 2000 characters).", "EARLY_RELEASE_CONFIRMATION_REQUIRED", 400);
  const [membership] = await tx.select({ role: userOrganizations.role }).from(userOrganizations)
    .where(and(eq(userOrganizations.organizationId, input.organizationId), eq(userOrganizations.userId, input.actorUserId)));
  if (!membership || !["admin", "owner"].includes(membership.role)) throw fail("Organization Admin or Owner required.", "EARLY_RELEASE_FORBIDDEN", 403);
  await lockWorkflowLines(tx, input.organizationId, [input.lineItemId]);
  const line = await loadProofLineItem(tx, input);
  assertProofOrderNotCancelled(line);
  await assertParentOrderInProduction(tx, { organizationId: input.organizationId, orderId: line.orderId, lineItemId: input.lineItemId, action: "authorize early production release" });
  const gate = await resolveLineItemProofReleaseGate(tx, input);
  const revision = gate.currentRevision;
  if (!line.requiresProofApproval || !revision || revision.status !== "awaiting_response" || gate.approved || gate.bypassed) {
    throw fail("The current proof must still require customer approval and be awaiting response.");
  }
  if (revision.proofVersionId !== input.proofVersionId || revision.artworkFingerprint !== input.artworkFingerprint) throw fail("Proof or artwork changed. Review the current revision before releasing.", "EARLY_RELEASE_STALE_REVISION");
  const [replay] = await tx.select().from(lineItemProofEarlyReleases).where(and(
    eq(lineItemProofEarlyReleases.organizationId, input.organizationId), eq(lineItemProofEarlyReleases.operationId, input.operationId),
  )).limit(1);
  if (replay && (replay.lineItemId !== input.lineItemId || replay.proofVersionId !== input.proofVersionId || replay.artworkFingerprint !== input.artworkFingerprint)) throw fail("Operation identity is already used for a different release.");
  if (gate.earlyRelease) return { authorization: gate.earlyRelease, alreadyReleased: true };
  const owner = await findActiveJobForLineItem(tx, input);
  if (!owner || owner.id !== input.expectedOwnerJobId || new Date(line.updatedAt!).getTime() !== new Date(input.expectedUpdatedAt).getTime()) throw fail("Work or ownership changed. Refresh before authorizing release.", "EARLY_RELEASE_STALE_STATE");
  if (!["awaiting_proof_approval", "ready_for_prepress", "ready_for_production", "in_production"].includes(line.workflowState)
    || ["closed", "canceled", "production_complete"].includes(String(line.orderState))) throw fail("Resolve the current stage or hold before release.");
  const [saved] = await tx.select().from(orderLineItems).where(eq(orderLineItems.id, input.lineItemId));
  if (saved.productionBypassed || ["needs_design", "in_design"].includes(String(saved.designStatus)) || (saved.requiresDesign && !["design_complete", "bypassed"].includes(String(saved.designStatus)))) throw fail("Required Design work must be completed before release.");
  const sessions = await tx.select().from(prepressSessions).where(and(eq(prepressSessions.organizationId, input.organizationId), eq(prepressSessions.lineItemId, input.lineItemId)));
  if (sessions.some((session: any) => session.status === "active") || (line.requiresPrepress && !sessions.some((session: any) => session.status === "complete" && session.completedAt && new Date(session.completedAt).getTime() >= new Date(revision.createdAt).getTime()))) throw fail("Required Prepress preparation is unfinished for this proof revision.", "EARLY_RELEASE_PREPRESS_REQUIRED");
  const runMembers = await tx.select({ id: productionRunMembers.id }).from(productionRunMembers).where(and(eq(productionRunMembers.organizationId, input.organizationId), eq(productionRunMembers.orderLineItemId, input.lineItemId)));
  if (runMembers.length) throw fail("Resolve the combined production run before changing this line's release.", "EARLY_RELEASE_COMBINED_RUN");
  const [eligibility] = await new FulfillmentDashboardRepo(tx).listLineEligibility(input.organizationId, { lineItemIds: [input.lineItemId] }, tx);
  if (!eligibility || eligibility.projection.fulfilledQuantity > 0 || eligibility.projection.administrativelyReconciledQuantity > 0) throw fail("Fulfilled work requires Return for Correction or replacement/rework.");
  const artwork = await lineItemArtworkReadResolver.resolveForLineItem({ ...input, purpose: "production" }, tx);
  const productionArt = artwork.artwork.filter(file => file.role !== "customer_source");
  if (artwork.unavailable || !productionArt.length) throw fail("Assign eligible production artwork before release.", "EARLY_RELEASE_ARTWORK_REQUIRED");
  const intent = resolveArtworkSideIntent(saved);
  const sides = resolveProductionArtworkSideReadiness({ sides: resolveProductionSides(saved), artwork: productionArt, useSameArtworkBothSides: intent.useSameArtworkBothSides, sameArtworkFileId: intent.sameArtworkFileId });
  const allocation = buildArtworkAllocationStatus({ lineQuantity: Number(saved.quantity), members: productionArt.map(file => ({ id: file.id, role: "final", side: file.side, productionQuantity: file.allocationQuantity, productionGroupId: file.allocationGroupId })) });
  if (!sides.complete || !allocation.valid) throw fail(sides.warning || allocation.issue || "Resolve production artwork allocation before release.", "EARLY_RELEASE_ARTWORK_REQUIRED");
  const [authorization] = await tx.insert(lineItemProofEarlyReleases).values({ organizationId: input.organizationId, orderId: line.orderId,
    lineItemId: input.lineItemId, proofVersionId: revision.proofVersionId, proofFileId: revision.proofFileId,
    artworkFingerprint: revision.artworkFingerprint, operationId: input.operationId, reason, actorUserId: input.actorUserId,
    context: { approvalStatus: revision.status, previousWorkflowState: line.workflowState, previousOwner: owner, policyOverride: gate.policyOverride, artwork: productionArt.map(file => ({ id: file.id, fileRecordId: file.fileRecordId })) },
  }).returning();
  const transition = await transitionLineItemWorkflowState(tx, { organizationId: input.organizationId, lineItemId: input.lineItemId,
    toState: line.workflowState === "in_production" ? "in_production" : "ready_for_production", actorUserId: input.actorUserId,
    metadata: { source: "proof_early_release", authorizationId: authorization.id, proofVersionId: revision.proofVersionId },
  });
  await appendProofingEvent(tx, { organizationId: input.organizationId, orderId: line.orderId, lineItemId: input.lineItemId,
    eventType: "proof_released_without_approval", actorUserId: input.actorUserId,
    payload: { authorizationId: authorization.id, proofVersionId: revision.proofVersionId, proofFileId: revision.proofFileId, artworkFingerprint: revision.artworkFingerprint,
      previousProofStatus: revision.status, newProofStatus: revision.status, previousWorkflowState: line.workflowState,
      previousOwner: owner, resultingOwner: transition, policyOverride: gate.policyOverride, reason,
      note: "Production released before customer approval. " + reason },
  });
  return { authorization, transition, alreadyReleased: false };
}
