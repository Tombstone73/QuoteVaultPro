import { withOperationalEventScope } from './operationalDependencyEvents';
import { markOrderReadyForFulfillmentIfProductionComplete } from "../routes/productionJobs.routes";
import { assertPhysicalProductionProofGate } from "./proofGateService";
import { lockWorkflowLines } from "./workflowMutationLock";
import { assertProductionCredit } from "./orderCreditHoldService";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "../db";
import { StaffOperationError, type StaffOperationTransaction } from '../operations';

function runMutation<T>(existing: StaffOperationTransaction | undefined, work: (tx: StaffOperationTransaction) => Promise<T>) {
  return existing ? work(existing) : withOperationalEventScope(() => db.transaction(work), { origin: 'staff' });
}
import { auditLogs, customers, lineItemFiles, localFileCopyJobs, orderLineItems, orders, prepressSessions, productionEvents, productionJobs, productionRunMembers, productionRuns, productionStationSteps, reprintRequests, users } from "@shared/schema";
import { returnLineItemToPrepressForProductionRecovery, transitionLineItemWorkflowState } from "./lineItemWorkflowService";
import { findActiveJobForLineItem, isPrepressOwnershipJob, resolveActiveProductionOwners } from "./productionOwnership";
import { routeLineItemToProduction } from "./productionRoutingService";
import { getProductionConfigForOrganization } from "../routes/production.shared";
import { resolveProductionCompletionRoute } from "./productionCompletionRouting";
import { resolveProductionCompletionLineItemState } from "./productionCompletionLineItemState";
import { resolveDerivativeFileAccess } from "../lib/supabaseObjectHelpers";
import { downloadLineItemFile, enqueueFinalProductionFileCopy, queueLineItemFilePreviewRepair, uploadLineItemFile } from "../prepressFileService";
import {
  buildCombinedRunSheetPlanRecommendation,
  snapshotCombinedRunSheetPlan,
  type CombinedRunSheetPlanSubmission,
} from "@shared/combinedRunSheetPlan";
import { resolveProductionSides } from "@shared/productionHydration";
import { buildArtworkAllocationStatus, summarizeArtworkAllocationIssue } from "@shared/artworkAllocation";
import { ACTIVE_PRODUCTION_RUN_STATUSES, isUnfinishedProductionRunMember, resolveCanonicalReopenedRunState } from "@shared/productionRunLifecycle";
import {
  buildInitialProductionRunSheetProgressSnapshot,
  distributeProducedPiecesAcrossMembers,
  normalizeProductionRunSheetProgressSnapshot,
  summarizeProductionRunSheetProgress,
  type ProductionRunSheetProgressSnapshot,
} from "@shared/productionRunSheetProgress";
import type { Response } from "express";
import { recordOperationalDependency } from './operationalDependencyEvents';
import { stageProductionJobOperationalDependencies, stageProductionRunReservation } from './productionOperationalDependencies';

type MemberInput = { productionJobId: string; allocatedQuantity?: number };
type PrepressMemberInput = { lineItemId: string; allocatedQuantity?: number };
type RunStatus = "draft" | "ready_for_production" | "in_production" | "partially_completed" | "completed" | "completed_with_exceptions" | "canceled";
type MemberOutcomeStatus = "pending" | "completed" | "partially_completed" | "failed" | "requires_reprint" | "return_to_prepress" | "cancelled" | "hold_for_review";
type RecoveryDisposition = "none" | "return_to_prepress" | "return_to_production_queue" | "requires_reprint" | "hold_for_review" | "cancel_remaining";
type SheetPlanPersistence = {
  plannedSheetCount: number | null;
  nominalPiecesPerSheet: number | null;
  sheetWidth: number | null;
  sheetHeight: number | null;
  sheetPlanInputSnapshot: Record<string, unknown> | null;
  calculatedSheetPlanSnapshot: Record<string, unknown> | null;
  effectiveSheetPlanSnapshot: Record<string, unknown> | null;
  sheetPlanOverrideReason: string | null;
  sheetPlanOverrideByUserId: string | null;
  sheetPlanOverrideAt: Date | null;
  sheetPlanCalculatorVersion: string | null;
};
type MemberOutcomeInput = {
  memberId: string;
  successfulQuantity: number;
  damagedQuantity?: number;
  remainingQuantity?: number;
  outcomeStatus?: MemberOutcomeStatus;
  recoveryDisposition?: RecoveryDisposition | null;
  operatorNote?: string | null;
  segments?: Array<Record<string, unknown>>;
};

export class ProductionRunError extends StaffOperationError {
  constructor(readonly code: string, message: string, readonly statusCode = 400, readonly details?: Record<string, unknown>) { super(statusCode, message); }
}

export function buildPlannedProductionRunOutcomeMembers(
  members: Array<{ id: string; allocatedQuantity?: number | null; damagedQuantity?: number | null; operatorNote?: string | null }>,
  note?: string | null,
): MemberOutcomeInput[] {
  const completionNote = note?.trim() || "Completed as planned from Combined Run";
  return members.map((member) => {
    const allocatedQuantity = Math.max(0, Number(member.allocatedQuantity) || 0);
    return {
      memberId: member.id,
      successfulQuantity: allocatedQuantity,
      damagedQuantity: Math.max(0, Number(member.damagedQuantity) || 0),
      remainingQuantity: 0,
      outcomeStatus: "completed",
      recoveryDisposition: "none",
      operatorNote: member.operatorNote?.trim() || completionNote,
    };
  });
}

const activeStatuses: RunStatus[] = [...ACTIVE_PRODUCTION_RUN_STATUSES];
const terminalJobStatuses = new Set(["done", "void", "canceled", "cancelled"]);
const FULFILLMENT_STATION_KEY = "fulfillment";
const COMPLETION_RECOVERY_HOURS = 24;

const finitePositiveInteger = (value: unknown): number | null => {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
};

const finitePositiveNumber = (value: unknown): number | null => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
};

function hasMatchingCanonicalPlanInputs(
  submitted: CombinedRunSheetPlanSubmission["calculated"] | undefined,
  canonical: ReturnType<typeof buildCombinedRunSheetPlanRecommendation>,
) {
  return submitted?.calculatorVersion === canonical.calculatorVersion
    && submitted.inputKey === canonical.inputKey;
}

function describeStaleSheetPlan(
  submitted: CombinedRunSheetPlanSubmission["calculated"] | undefined,
  canonical: ReturnType<typeof buildCombinedRunSheetPlanRecommendation>,
) {
  const submittedQuantities = new Map((submitted?.memberQuantities ?? []).map((member) => [member.lineItemId, Number(member.quantity)]));
  const currentQuantities = new Map(canonical.memberQuantities.map((member) => [member.lineItemId, Number(member.quantity)]));
  const affectedMemberIds = Array.from(new Set([...Array.from(submittedQuantities.keys()), ...Array.from(currentQuantities.keys())]))
    .filter((id) => submittedQuantities.get(id) !== currentQuantities.get(id))
    .sort();
  const calculatorVersionChanged = submitted?.calculatorVersion !== canonical.calculatorVersion;
  const reasonCode = calculatorVersionChanged
    ? "calculator_version_changed"
    : affectedMemberIds.length > 0
      ? "member_quantity_changed"
      : "layout_inputs_changed";
  return {
    reasonCode,
    affectedMemberIds,
    submittedInputHash: submitted?.inputKey ?? null,
    authoritativeInputHash: canonical.inputKey,
    currentInputs: canonical.inputs,
    currentPlan: snapshotCombinedRunSheetPlan(canonical),
  };
}

function buildSheetPlanPersistence(input: {
  stationKey: string;
  organizationId: string;
  actorUserId: string;
  sheetPlan?: CombinedRunSheetPlanSubmission | null;
  rows: Array<{ line: typeof orderLineItems.$inferSelect }>;
  requestedMembers: PrepressMemberInput[];
}): SheetPlanPersistence | null {
  if (input.stationKey !== "flatbed" && !input.sheetPlan) return null;
  if (!input.sheetPlan) {
    throw new ProductionRunError("PRODUCTION_RUN_SHEET_PLAN_REQUIRED", "Create the combined run with a current server-validated sheet plan.", 409);
  }

  const items = input.rows.map(({ line }) => {
    const requested = input.requestedMembers.find((member) => member.lineItemId === line.id)?.allocatedQuantity ?? Number(line.quantity);
    return {
      lineItemId: line.id,
      quantity: requested,
      width: line.width == null ? null : Number(line.width),
      height: line.height == null ? null : Number(line.height),
      productionLayout: {
        sheetWidthIn: input.sheetPlan?.inputs?.sheetWidth ?? null,
        sheetHeightIn: input.sheetPlan?.inputs?.sheetHeight ?? null,
        allowRotation: input.sheetPlan?.inputs?.allowRotation ?? false,
        sideCount: resolveProductionSides(line) === "Double-sided" ? 2 : 1,
      },
    };
  });
  const canonical = buildCombinedRunSheetPlanRecommendation(items, input.sheetPlan.inputs);
  const calculated = snapshotCombinedRunSheetPlan(canonical);
  const manualOverride = input.sheetPlan.manualOverride?.enabled === true ? input.sheetPlan.manualOverride : null;
  if (!hasMatchingCanonicalPlanInputs(input.sheetPlan.calculated, canonical)) {
    const details = describeStaleSheetPlan(input.sheetPlan.calculated, canonical);
    console.warn("[production-run] sheet plan stale", {
      organizationId: input.organizationId,
      actorUserId: input.actorUserId,
      calculatorVersion: canonical.calculatorVersion,
      submittedCanonicalInputHash: details.submittedInputHash,
      authoritativeCanonicalInputHash: details.authoritativeInputHash,
      materialDifferingFields: details.reasonCode,
      affectedMemberIds: details.affectedMemberIds,
      manuallyOverridden: Boolean(manualOverride),
    });
    throw new ProductionRunError(
      manualOverride ? "PRODUCTION_RUN_SHEET_PLAN_OVERRIDE_STALE" : "PRODUCTION_RUN_SHEET_PLAN_STALE",
      manualOverride
        ? "Sheet inputs changed after the manual override. Reconfirm the authorized plan before creating the run."
        : "The submitted sheet plan is stale. Recalculate the run plan before creating the combined run.",
      409,
      details,
    );
  }
  if (canonical.reasonCode === "item_too_large") {
    throw new ProductionRunError("PRODUCTION_RUN_SHEET_PLAN_IMPOSSIBLE", canonical.reason || "The selected item does not fit the sheet plan.", 409);
  }

  if (!canonical.canAutoPlan && !manualOverride) {
    throw new ProductionRunError("PRODUCTION_RUN_SHEET_PLAN_REQUIRED", canonical.reason || "Automatic layout is unavailable; provide an authorized manual plan.", 409);
  }
  if (manualOverride && manualOverride.inputKey !== canonical.inputKey) {
    throw new ProductionRunError("PRODUCTION_RUN_SHEET_PLAN_OVERRIDE_STALE", "Sheet inputs changed after the manual override. Reconfirm the authorized plan before creating the run.", 409, {
      reasonCode: "manual_override_input_changed",
      affectedMemberIds: [],
      authoritativeInputHash: canonical.inputKey,
      currentPlan: calculated,
    });
  }

  const overrideSheets = finitePositiveInteger(manualOverride?.plannedSheetCount);
  const overridePieces = finitePositiveInteger(manualOverride?.nominalPiecesPerSheet);
  const overrideReason = String(manualOverride?.reason || "").trim();
  if (manualOverride && (!overrideSheets || !overridePieces || !overrideReason)) {
    throw new ProductionRunError("PRODUCTION_RUN_SHEET_PLAN_OVERRIDE_REASON_REQUIRED", "Authorized manual sheet-plan overrides require sheets, pieces per sheet, and a reason.", 409);
  }

  const plannedSheetCount = manualOverride ? overrideSheets : canonical.plannedSheetCount;
  const nominalPiecesPerSheet = manualOverride ? overridePieces : canonical.nominalPiecesPerSheet;
  const sheetWidth = finitePositiveNumber(canonical.sheetWidth);
  const sheetHeight = finitePositiveNumber(canonical.sheetHeight);
  const effective = {
    ...calculated,
    manuallyOverridden: Boolean(manualOverride),
    plannedSheetCount,
    nominalPiecesPerSheet,
    sheetWidth,
    sheetHeight,
    overrideReason: manualOverride ? overrideReason : null,
  };

  return {
    plannedSheetCount: plannedSheetCount ?? null,
    nominalPiecesPerSheet: nominalPiecesPerSheet ?? null,
    sheetWidth,
    sheetHeight,
    sheetPlanInputSnapshot: canonical.inputs as unknown as Record<string, unknown>,
    calculatedSheetPlanSnapshot: calculated as unknown as Record<string, unknown>,
    effectiveSheetPlanSnapshot: effective as unknown as Record<string, unknown>,
    sheetPlanOverrideReason: manualOverride ? overrideReason : null,
    sheetPlanOverrideByUserId: manualOverride ? input.actorUserId : null,
    sheetPlanOverrideAt: manualOverride ? new Date() : null,
    sheetPlanCalculatorVersion: canonical.calculatorVersion,
  };
}

export type ProductionRunListItem = {
  kind: "production_run";
  id: string;
  runId: string;
  runNumber: number;
  displayNumber: string;
  orderId: string | null;
  orderNumber: string;
  customerId: string | null;
  customerName: string;
  stationKey: string;
  status: "queued" | "in_progress" | "done";
  runStatus: RunStatus;
  plannedSheetCount: number | null;
  nominalPiecesPerSheet: number | null;
  sheetWidth: string | null;
  sheetHeight: string | null;
  sheetPlanInputSnapshot: Record<string, unknown> | null;
  calculatedSheetPlanSnapshot: Record<string, unknown> | null;
  effectiveSheetPlanSnapshot: Record<string, unknown> | null;
  sheetProgressSnapshot: ProductionRunSheetProgressSnapshot | null;
  sheetProgressSummary: ReturnType<typeof summarizeProductionRunSheetProgress>;
  sheetPlanOverrideReason: string | null;
  sheetPlanOverrideByUserId: string | null;
  sheetPlanOverrideAt: Date | null;
  sheetPlanCalculatorVersion: string | null;
  notes: string | null;
  memberCount: number;
  totalAllocatedQuantity: number;
  fileCount: number;
  replacementRequired: boolean;
  startedAt: Date | null;
  lifecycleState: "ready" | "in_progress" | "paused" | "results_complete";
  nextAction: string;
  files: ProductionRunFileSummary[];
  members: Array<{
    id: string;
    productionJobId: string;
    orderLineItemId: string;
    orderId: string;
    orderNumber: string;
    customerId: string | null;
    customerName: string;
    lineNumber: number | null;
    description: string;
    orderedQuantity: number;
    allocatedQuantity: number;
    completedQuantity: number;
    successfulQuantity: number;
    damagedQuantity: number;
    remainingQuantity: number;
    outcomeStatus: MemberOutcomeStatus;
    recoveryDisposition: RecoveryDisposition | null;
    operatorNote: string | null;
    outcomeSegments: Array<Record<string, unknown>>;
    previouslyCompletedQuantity: number;
    remainingAfterRun: number;
    currentWorkflowOwner: string | null;
    currentWorkflowStation: string | null;
    jobStatus: string;
    jobStartedAt: Date | null;
  }>;
  createdAt: Date;
  updatedAt: Date;
};

export type ProductionRunFileSummary = {
  id: string;
  productionRunId: string;
  lineItemId: string;
  fileRecordId: string | null;
  fileName: string;
  originalFilename: string;
  role: "final";
  status: "active" | "superseded" | "retired";
  tag: string | null;
  productionQuantity: number | null;
  productionGroupId: string | null;
  mimeType: string | null;
  sizeBytes: number | null;
  thumbnailUrl: string | null;
  previewUrl: string | null;
  previewAvailabilityStatus: "available" | "pending" | "missing" | "failed" | null;
  downloadUrl: string;
  openUrl: string;
  uploadedByUserId: string | null;
  uploadedByName: string | null;
  createdAt: Date;
  localBridge: {
    status: "none" | "pending" | "claimed" | "succeeded" | "failed" | "canceled";
    unsafeToRetire: boolean;
    jobCount: number;
    lastError: string | null;
    updatedAt: Date | null;
  };
  supersedesFileId: string | null;
};

function toBoardStatus(status: RunStatus): "queued" | "in_progress" | "done" {
  if (status === "completed" || status === "completed_with_exceptions" || status === "canceled") return "done";
  if (status === "in_production" || status === "partially_completed") return "in_progress";
  return "queued";
}

function actorDisplayName(user: { firstName?: string | null; lastName?: string | null; email?: string | null } | null | undefined) {
  const name = `${user?.firstName || ""} ${user?.lastName || ""}`.trim();
  return name || user?.email || null;
}

function localBridgeStatusForJobs(jobs: Array<{ status: string; lastError: string | null; updatedAt: Date }>): ProductionRunFileSummary["localBridge"] {
  if (!jobs.length) return { status: "none", unsafeToRetire: false, jobCount: 0, lastError: null, updatedAt: null };
  const priority = ["claimed", "pending", "failed", "succeeded", "canceled"];
  const status = priority.find((candidate) => jobs.some((job) => job.status === candidate)) as ProductionRunFileSummary["localBridge"]["status"] | undefined;
  const newest = jobs.reduce((latest, job) => (!latest || job.updatedAt > latest.updatedAt ? job : latest), jobs[0]);
  const failure = jobs.find((job) => job.lastError);
  return {
    status: status ?? "none",
    unsafeToRetire: jobs.some((job) => job.status === "claimed"),
    jobCount: jobs.length,
    lastError: failure?.lastError ?? null,
    updatedAt: newest?.updatedAt ?? null,
  };
}

async function buildProductionRunFileSummaries(
  files: Array<typeof lineItemFiles.$inferSelect & { uploaderFirstName?: string | null; uploaderLastName?: string | null; uploaderEmail?: string | null }>,
  metadataOnly = false,
): Promise<ProductionRunFileSummary[]> {
  if (!files.length) return [];
  const fileIds = files.map((file) => file.id);
  const bridgeRows = await db
    .select({
      sourceFileId: localFileCopyJobs.sourceFileId,
      status: localFileCopyJobs.status,
      lastError: localFileCopyJobs.lastError,
      updatedAt: localFileCopyJobs.updatedAt,
    })
    .from(localFileCopyJobs)
    .where(inArray(localFileCopyJobs.sourceFileId, fileIds));
  const bridgeByFileId = new Map<string, Array<{ status: string; lastError: string | null; updatedAt: Date }>>();
  for (const job of bridgeRows) {
    const key = job.sourceFileId;
    const list = bridgeByFileId.get(key) ?? [];
    list.push({ status: String(job.status), lastError: job.lastError ?? null, updatedAt: job.updatedAt });
    bridgeByFileId.set(key, list);
  }

  return Promise.all(files.map(async (file) => {
    const [thumbnail, preview] = file.fileRecordId && !metadataOnly
      ? await Promise.all([
          resolveDerivativeFileAccess({ id: file.id, fileRecordId: file.fileRecordId }, "thumbnail"),
          resolveDerivativeFileAccess({ id: file.id, fileRecordId: file.fileRecordId }, "preview"),
        ])
      : [{ url: null, availabilityStatus: "missing" as const }, { url: null, availabilityStatus: "missing" as const }];
    return {
      id: file.id,
      productionRunId: file.productionRunId!,
      lineItemId: file.lineItemId,
      fileRecordId: file.fileRecordId ?? null,
      fileName: file.originalFilename,
      originalFilename: file.originalFilename,
      role: "final",
      status: file.status as ProductionRunFileSummary["status"],
      tag: file.tag ?? null,
      productionQuantity: file.productionQuantity ?? null,
      productionGroupId: file.productionGroupId ?? null,
      mimeType: file.mimeType ?? null,
      sizeBytes: file.sizeBytes ?? null,
      thumbnailUrl: metadataOnly && file.fileRecordId ? `/api/artwork/file-records/${encodeURIComponent(file.fileRecordId)}/content?variant=thumbnail` : thumbnail.url ?? null,
      previewUrl: metadataOnly && file.fileRecordId ? `/api/artwork/file-records/${encodeURIComponent(file.fileRecordId)}/content?variant=preview` : preview.url ?? null,
      previewAvailabilityStatus: preview.availabilityStatus ?? "missing",
      downloadUrl: `/api/production/runs/${file.productionRunId}/files/${file.id}/download`,
      openUrl: `/api/production/runs/${file.productionRunId}/files/${file.id}/download?inline=1`,
      uploadedByUserId: file.createdByUserId ?? null,
      uploadedByName: actorDisplayName({ firstName: file.uploaderFirstName, lastName: file.uploaderLastName, email: file.uploaderEmail }),
      createdAt: file.createdAt,
      localBridge: localBridgeStatusForJobs(bridgeByFileId.get(file.id) ?? []),
      supersedesFileId: file.supersedesFileId ?? null,
    };
  }));
}

async function getScopedProductionRun(input: { organizationId: string; runId: string }, tx: any = db) {
  const [run] = await tx
    .select()
    .from(productionRuns)
    .where(and(eq(productionRuns.id, input.runId), eq(productionRuns.organizationId, input.organizationId)))
    .limit(1);
  if (!run) throw new ProductionRunError("PRODUCTION_RUN_NOT_FOUND", "Production run was not found.", 404);
  return run;
}

async function getRepresentativeRunMember(input: { organizationId: string; runId: string }, tx: any = db) {
  const [member] = await tx
    .select()
    .from(productionRunMembers)
    .where(and(eq(productionRunMembers.organizationId, input.organizationId), eq(productionRunMembers.productionRunId, input.runId)))
    .orderBy(asc(productionRunMembers.createdAt))
    .limit(1);
  if (!member) throw new ProductionRunError("PRODUCTION_RUN_MEMBERS_REQUIRED", "A production run must have members before files can be attached.", 409);
  return member;
}

async function countActiveProductionRunFiles(tx: any, input: { organizationId: string; runId: string }): Promise<number> {
  const [activeFiles] = await tx.select({ count: sql<number>`count(*)::int` }).from(lineItemFiles).where(and(
    eq(lineItemFiles.organizationId, input.organizationId),
    eq(lineItemFiles.productionRunId, input.runId),
    eq(lineItemFiles.role, "final"),
    eq(lineItemFiles.status, "active"),
  ));
  return Number(activeFiles?.count ?? 0);
}

async function insertRunAudit(input: {
  organizationId: string;
  actorUserId: string | null;
  runId: string;
  runNumber: number;
  description: string;
  actionType?: string;
  oldValues?: unknown;
  newValues?: unknown;
}, store: Pick<typeof db, 'insert'> = db) {
  await store.insert(auditLogs).values({
    organizationId: input.organizationId,
    userId: input.actorUserId,
    actionType: input.actionType ?? "UPDATE",
    entityType: "production_run",
    entityId: input.runId,
    entityName: `PR-${String(input.runNumber).padStart(4, "0")}`,
    description: input.description,
    oldValues: input.oldValues ?? undefined,
    newValues: input.newValues ?? undefined,
  } as any);
}

/**
 * Serializes allocation checks per job. A run never takes ownership of a line
 * item; it only reserves an explicit quantity against its existing job.
 */
export async function createProductionRun(input: {
  organizationId: string; actorUserId: string; orderId?: string | null; stationKey: string;
  members: MemberInput[]; plannedSheetCount?: number | null; nominalPiecesPerSheet?: number | null;
  sheetWidth?: number | null; sheetHeight?: number | null; notes?: string | null;
  compatibilityOverrideReason?: string | null;
  productionFileStrategy?: "rip_managed" | "staff_prepared";
}) {
  return withOperationalEventScope(() => db.transaction(async (tx) => createProductionRunInTransaction(tx, input)), { origin: 'staff' });
}

export async function createProductionRunInTransaction(tx: any, input: {
  organizationId: string; actorUserId: string; orderId?: string | null; stationKey: string;
  members: MemberInput[]; plannedSheetCount?: number | null; nominalPiecesPerSheet?: number | null;
  sheetWidth?: number | null; sheetHeight?: number | null; notes?: string | null;
  compatibilityOverrideReason?: string | null;
  productionFileStrategy?: "rip_managed" | "staff_prepared";
  sheetPlanPersistence?: SheetPlanPersistence | null;
}) {
  if (!input.members.length) throw new ProductionRunError("PRODUCTION_RUN_MEMBERS_REQUIRED", "Select at least one eligible production job.");
  const uniqueIds = Array.from(new Set(input.members.map((member) => member.productionJobId).filter(Boolean)));
  if (uniqueIds.length !== input.members.length) throw new ProductionRunError("PRODUCTION_RUN_DUPLICATE_MEMBER", "A production job may only appear once in a run.");

  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`production-run:${input.organizationId}:${uniqueIds.slice().sort().join(",")}`}))`);
  const jobs = await tx.select({ job: productionJobs, line: orderLineItems }).from(productionJobs)
    .innerJoin(orderLineItems, eq(orderLineItems.id, productionJobs.lineItemId))
    .innerJoin(orders, and(eq(orderLineItems.orderId, orders.id), eq(orders.organizationId, input.organizationId)))
    .where(and(eq(productionJobs.organizationId, input.organizationId), inArray(productionJobs.id, uniqueIds))).orderBy(orderLineItems.id).for("update");
  if (jobs.length !== uniqueIds.length) throw new ProductionRunError("PRODUCTION_RUN_MEMBER_NOT_FOUND", "One or more selected production jobs are unavailable.", 404);
  if (input.orderId && jobs.some(({ job }: any) => job.orderId !== input.orderId)) {
    throw new ProductionRunError("PRODUCTION_RUN_MEMBER_NOT_FOUND", "One or more selected production jobs are unavailable for this order.", 404);
  }
  if (jobs.some(({ job, line }: any) => !job.lineItemId || terminalJobStatuses.has(String(job.status || "").toLowerCase()) || line.productionBypassed || line.lineItemRole === "parent")) {
    throw new ProductionRunError("PRODUCTION_RUN_MEMBER_INELIGIBLE", "Selected jobs must be active physical production line items.");
  }
  const stationKeys = new Set(jobs.map(({ job }: any) => String(job.stationKey || "").trim()).filter(Boolean));
  if (stationKeys.size > 0 && !stationKeys.has(input.stationKey)) {
    throw new ProductionRunError("PRODUCTION_RUN_INCOMPATIBLE", "Production run station must match the selected jobs.");
  }
  const hasStationConflict = stationKeys.size > 1;
  const materialKeys = new Set(jobs.map(({ line }: any) => String(line.materialId || "").trim()).filter(Boolean));
  const hasMaterialConflict = materialKeys.size > 1;
  if ((hasStationConflict || hasMaterialConflict) && !input.compatibilityOverrideReason?.trim()) {
    throw new ProductionRunError("PRODUCTION_RUN_INCOMPATIBLE", "Selected jobs use different production routing or material. Supply an authorized compatibility override reason.");
  }
  const allocations = [] as Array<{ productionJobId: string; orderLineItemId: string; allocatedQuantity: number; remainingQuantity: number }>;
  const orderIds = Array.from(new Set(jobs.map(({ job }: any) => String(job.orderId || "")).filter(Boolean)));
  const runOrderId = orderIds.length === 1 ? orderIds[0] : null;
  for (const { job, line } of jobs) {
    const [totals] = await tx.select({
      reserved: sql<number>`coalesce(sum(case when ${productionRuns.status} in ('draft','ready_for_production','in_production','partially_completed') then ${productionRunMembers.allocatedQuantity} else 0 end), 0)`,
      completed: sql<number>`coalesce(sum(case when ${productionRuns.status} in ('completed','completed_with_exceptions') then ${productionRunMembers.completedQuantity} else 0 end), 0)`,
    }).from(productionRunMembers).innerJoin(productionRuns, eq(productionRuns.id, productionRunMembers.productionRunId))
      .where(and(eq(productionRunMembers.organizationId, input.organizationId), eq(productionRunMembers.productionJobId, job.id)));
    const remaining = Math.max(0, Number(line.quantity) - Number(line.standaloneProductionCompletedQuantity ?? 0)
      - Number(totals?.reserved ?? 0) - Number(totals?.completed ?? 0));
    const requested = input.members.find((member) => member.productionJobId === job.id)?.allocatedQuantity ?? remaining;
    if (!Number.isInteger(requested) || requested <= 0 || requested > remaining) throw new ProductionRunError("PRODUCTION_RUN_ALLOCATION_INVALID", `Allocation for ${line.description} must be between 1 and ${remaining}.`);
    allocations.push({ productionJobId: job.id, orderLineItemId: line.id, allocatedQuantity: requested, remainingQuantity: requested });
  }
  const [numberRow] = await tx.select({ next: sql<number>`coalesce(max(${productionRuns.runNumber}), 0) + 1` }).from(productionRuns).where(eq(productionRuns.organizationId, input.organizationId));
  const sheetPlan = input.sheetPlanPersistence ?? null;
  const [run] = await tx.insert(productionRuns).values({
    organizationId: input.organizationId,
    orderId: runOrderId,
    runNumber: Number(numberRow?.next ?? 1),
    stationKey: input.stationKey,
    productionFileStrategy: input.productionFileStrategy ?? "staff_prepared",
    plannedSheetCount: sheetPlan?.plannedSheetCount ?? input.plannedSheetCount ?? null,
    nominalPiecesPerSheet: sheetPlan?.nominalPiecesPerSheet ?? input.nominalPiecesPerSheet ?? null,
    sheetWidth: (sheetPlan?.sheetWidth ?? input.sheetWidth)?.toString() ?? null,
    sheetHeight: (sheetPlan?.sheetHeight ?? input.sheetHeight)?.toString() ?? null,
    sheetPlanInputSnapshot: sheetPlan?.sheetPlanInputSnapshot ?? null,
    calculatedSheetPlanSnapshot: sheetPlan?.calculatedSheetPlanSnapshot ?? null,
    effectiveSheetPlanSnapshot: sheetPlan?.effectiveSheetPlanSnapshot ?? null,
    sheetPlanOverrideReason: sheetPlan?.sheetPlanOverrideReason ?? null,
    sheetPlanOverrideByUserId: sheetPlan?.sheetPlanOverrideByUserId ?? null,
    sheetPlanOverrideAt: sheetPlan?.sheetPlanOverrideAt ?? null,
    sheetPlanCalculatorVersion: sheetPlan?.sheetPlanCalculatorVersion ?? null,
    notes: input.notes ?? null,
    compatibilityOverrideReason: input.compatibilityOverrideReason ?? null,
    createdByUserId: input.actorUserId,
  }).returning();
  const members = await tx.insert(productionRunMembers).values(allocations.map((member) => ({ ...member, organizationId: input.organizationId, productionRunId: run.id }))).returning();
  await tx.insert(auditLogs).values({
    organizationId: input.organizationId,
    userId: input.actorUserId,
    actionType: "CREATE",
    entityType: "production_run",
    entityId: run.id,
    entityName: `PR-${String(run.runNumber).padStart(4, "0")}`,
    description: "Combined production run created",
    newValues: { orderId: runOrderId, orderIds, stationKey: input.stationKey, productionFileStrategy: input.productionFileStrategy ?? "staff_prepared", members: allocations },
  } as any);
  stageProductionRunReservation({ organizationId: input.organizationId, runId: run.id,
    stationKey: run.stationKey, changed: true, origin: 'staff' });
  return { run, members };
}

export async function createPrepressProductionRun(input: {
  organizationId: string; actorUserId: string; orderId?: string | null; stationKey: string;
  members: PrepressMemberInput[]; plannedSheetCount?: number | null; nominalPiecesPerSheet?: number | null;
  sheetWidth?: number | null; sheetHeight?: number | null; notes?: string | null;
  compatibilityOverrideReason?: string | null;
  productionFileStrategy?: "rip_managed" | "staff_prepared";
  sheetPlan?: CombinedRunSheetPlanSubmission | null;
}, transaction?: StaffOperationTransaction) {
  if (!input.members.length) throw new ProductionRunError("PRODUCTION_RUN_MEMBERS_REQUIRED", "Select at least one eligible prepress item.");
  const uniqueLineItemIds = Array.from(new Set(input.members.map((member) => member.lineItemId).filter(Boolean)));
  if (uniqueLineItemIds.length !== input.members.length) throw new ProductionRunError("PRODUCTION_RUN_DUPLICATE_MEMBER", "A line item may only appear once in a run.");

  return runMutation(transaction, async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`production-run:${input.organizationId}:${uniqueLineItemIds.slice().sort().join(",")}`}))`);

    await lockWorkflowLines(tx, input.organizationId, uniqueLineItemIds);

    const selectedRows = await tx
      .select({ line: orderLineItems })
      .from(orderLineItems)
      .innerJoin(orders, and(eq(orderLineItems.orderId, orders.id), eq(orders.organizationId, input.organizationId)))
      .where(and(
        inArray(orderLineItems.id, uniqueLineItemIds),
        input.orderId ? eq(orderLineItems.orderId, input.orderId) : undefined,
      ));

    if (selectedRows.length !== uniqueLineItemIds.length) {
      throw new ProductionRunError("PRODUCTION_RUN_MEMBER_NOT_FOUND", "One or more selected prepress items are unavailable for this order.", 404);
    }

    const terminalLineStatuses = new Set(["done", "complete", "completed", "void", "canceled", "cancelled"]);
    if (selectedRows.some(({ line }) => terminalLineStatuses.has(String(line.status || "").toLowerCase()) || terminalLineStatuses.has(String(line.workflowState || "").toLowerCase()) || line.productionBypassed || line.lineItemRole === "parent")) {
      throw new ProductionRunError("PRODUCTION_RUN_MEMBER_INELIGIBLE", "Selected items must be active physical production line items.");
    }

    const finalRows = await tx
      .select({
        id: lineItemFiles.id,
        lineItemId: lineItemFiles.lineItemId,
        side: lineItemFiles.sourceArtworkSide,
        productionQuantity: lineItemFiles.productionQuantity,
        productionGroupId: lineItemFiles.productionGroupId,
      })
      .from(lineItemFiles)
      .where(and(
        eq(lineItemFiles.organizationId, input.organizationId),
        inArray(lineItemFiles.lineItemId, uniqueLineItemIds),
        eq(lineItemFiles.role, "final"),
        eq(lineItemFiles.status, "active"),
      ));
    const finalLineItemIds = new Set(finalRows.map((row) => row.lineItemId));
    const missingFinal = selectedRows.find(({ line }) => !finalLineItemIds.has(line.id));
    if (missingFinal) {
      throw new ProductionRunError("PRODUCTION_RUN_FINAL_FILE_REQUIRED", `Assign production artwork before creating a run for ${missingFinal.line.description || "the selected line item"}.`, 409);
    }
    const finalRowsByLineItemId = new Map<string, typeof finalRows>();
    for (const row of finalRows) {
      const list = finalRowsByLineItemId.get(row.lineItemId) ?? [];
      list.push(row);
      finalRowsByLineItemId.set(row.lineItemId, list);
    }
    for (const { line } of selectedRows) {
      const allocation = buildArtworkAllocationStatus({
        lineQuantity: line.quantity,
        members: (finalRowsByLineItemId.get(line.id) ?? []).map((file) => ({
          id: file.id,
          role: "final",
          side: file.side,
          productionQuantity: file.productionQuantity,
          productionGroupId: file.productionGroupId,
          active: true,
        })),
      });
      if (!allocation.valid) {
        throw new ProductionRunError(
          "PRODUCTION_RUN_ARTWORK_ALLOCATION_INVALID",
          `Resolve production artwork allocation for ${line.description || "the selected line item"}: ${summarizeArtworkAllocationIssue(allocation)}`,
          409,
        );
      }
    }
    const sheetPlanPersistence = buildSheetPlanPersistence({
      stationKey: input.stationKey,
      organizationId: input.organizationId,
      actorUserId: input.actorUserId,
      sheetPlan: input.sheetPlan ?? null,
      rows: selectedRows,
      requestedMembers: input.members,
    });

    const downstreamMembers: MemberInput[] = [];
    for (const { line } of selectedRows) {
      const activeJob = await findActiveJobForLineItem(tx, { organizationId: input.organizationId, lineItemId: line.id });
      if (!activeJob || !isPrepressOwnershipJob(activeJob) || terminalJobStatuses.has(String(activeJob.status || "").toLowerCase())) {
        throw new ProductionRunError("PRODUCTION_RUN_MEMBER_INELIGIBLE", "Selected items must be actively owned by Prepress before creating a combined run.");
      }

      const transition = await transitionLineItemWorkflowState(tx, {
        organizationId: input.organizationId,
        lineItemId: line.id,
        toState: "ready_for_production",
        actorUserId: input.actorUserId,
        metadata: { source: "prepress_combined_production_run", requestedRunStationKey: input.stationKey },
      });

      if (!transition.activeOwnerJobId) {
        throw new ProductionRunError("PRODUCTION_RUN_MEMBER_INELIGIBLE", "Prepress handoff did not create downstream production ownership.");
      }

      await tx
        .update(prepressSessions)
        .set({ status: "complete", completedAt: new Date(), completedByUserId: input.actorUserId })
        .where(and(
          eq(prepressSessions.organizationId, input.organizationId),
          eq(prepressSessions.lineItemId, line.id),
          eq(prepressSessions.status, "active"),
        ));

      const requested = input.members.find((member) => member.lineItemId === line.id)?.allocatedQuantity;
      downstreamMembers.push({ productionJobId: transition.activeOwnerJobId, allocatedQuantity: requested });
    }

    return createProductionRunInTransaction(tx, { ...input, members: downstreamMembers, sheetPlanPersistence });
  });
}

export async function listProductionRuns(input: {
  organizationId: string;
  runIds?: string[];
  orderId?: string | null;
  stationKey?: string | null;
  status?: "queued" | "in_progress" | "done" | null;
  metadataOnly?: boolean;
}): Promise<ProductionRunListItem[]> {
  const runRows = await db
    .select({
      run: productionRuns,
      orderNumber: orders.orderNumber,
      orderDisplayNumber: orders.displayNumber,
      orderNumberCore: orders.numberCore,
      customerId: customers.id,
      customerName: customers.companyName,
    })
    .from(productionRuns)
    .leftJoin(orders, and(eq(productionRuns.orderId, orders.id), eq(orders.organizationId, input.organizationId)))
    .leftJoin(customers, and(eq(orders.customerId, customers.id), eq(customers.organizationId, input.organizationId)))
    .where(and(
      eq(productionRuns.organizationId, input.organizationId),
      input.runIds ? inArray(productionRuns.id, input.runIds) : undefined,
      input.orderId ? sql`(${productionRuns.orderId} = ${input.orderId} or exists (
        select 1 from ${productionRunMembers} prm
        join ${orderLineItems} oli on oli.id = prm.order_line_item_id
        where prm.production_run_id = ${productionRuns.id}
          and prm.organization_id = ${input.organizationId}
          and oli.order_id = ${input.orderId}
      ))` : undefined,
      input.stationKey ? eq(productionRuns.stationKey, input.stationKey) : undefined,
    ))
    .orderBy(desc(productionRuns.createdAt), desc(productionRuns.runNumber));

  if (runRows.length === 0) return [];

  const runIds = runRows.map(({ run }) => run.id);
  const memberRows = await db
    .select({
      member: productionRunMembers,
      jobStatus: productionJobs.status,
      standaloneCompletedQuantity: orderLineItems.standaloneProductionCompletedQuantity,
      jobStartedAt: productionJobs.startedAt,
      lineDescription: orderLineItems.description,
      lineQuantity: orderLineItems.quantity,
      lineSortOrder: orderLineItems.sortOrder,
      lineCreatedAt: orderLineItems.createdAt,
      memberOrderId: orderLineItems.orderId,
      memberOrderNumber: orders.orderNumber,
      memberOrderDisplayNumber: orders.displayNumber,
      memberOrderNumberCore: orders.numberCore,
      memberCustomerId: customers.id,
      memberCustomerName: customers.companyName,
    })
    .from(productionRunMembers)
    .innerJoin(orderLineItems, eq(orderLineItems.id, productionRunMembers.orderLineItemId))
    .innerJoin(productionJobs, and(eq(productionJobs.id, productionRunMembers.productionJobId), eq(productionJobs.organizationId, input.organizationId)))
    .innerJoin(orders, and(eq(orderLineItems.orderId, orders.id), eq(orders.organizationId, input.organizationId)))
    .leftJoin(customers, and(eq(orders.customerId, customers.id), eq(customers.organizationId, input.organizationId)))
    .where(and(eq(productionRunMembers.organizationId, input.organizationId), inArray(productionRunMembers.productionRunId, runIds)))
    .orderBy(asc(orders.orderNumber), asc(orderLineItems.sortOrder), asc(orderLineItems.createdAt), asc(productionRunMembers.id));

  const completedByJob = new Map<string, number>();
  const memberJobIds = Array.from(new Set(memberRows.map(({ member }) => member.productionJobId)));
  const memberLineItemIds = Array.from(new Set(memberRows.map(({ member }) => member.orderLineItemId)));
  const activeOwnerByLineItem = await resolveActiveProductionOwners(db, {
    organizationId: input.organizationId,
    lineItemIds: memberLineItemIds,
    debugLabel: "listProductionRuns",
  });
  if (memberJobIds.length > 0) {
    const completedRows = await db
      .select({
        productionJobId: productionRunMembers.productionJobId,
        quantity: sql<number>`coalesce(sum(${productionRunMembers.completedQuantity}), 0)::int`,
      })
      .from(productionRunMembers)
      .innerJoin(productionRuns, and(eq(productionRuns.id, productionRunMembers.productionRunId), eq(productionRuns.organizationId, input.organizationId)))
      .where(and(
        eq(productionRunMembers.organizationId, input.organizationId),
        inArray(productionRunMembers.productionJobId, memberJobIds),
        sql`${productionRuns.status} in ('completed','completed_with_exceptions')`,
      ))
      .groupBy(productionRunMembers.productionJobId);
    for (const row of completedRows) completedByJob.set(row.productionJobId, Number(row.quantity) || 0);
  }

  const fileRows = await db
    .select({
      id: lineItemFiles.id,
      organizationId: lineItemFiles.organizationId,
      orderId: lineItemFiles.orderId,
      lineItemId: lineItemFiles.lineItemId,
      productionRunId: lineItemFiles.productionRunId,
      prepressSessionId: lineItemFiles.prepressSessionId,
      fileRecordId: lineItemFiles.fileRecordId,
      role: lineItemFiles.role,
      status: lineItemFiles.status,
      tag: lineItemFiles.tag,
      productionQuantity: lineItemFiles.productionQuantity,
      productionGroupId: lineItemFiles.productionGroupId,
      storageBucket: lineItemFiles.storageBucket,
      storagePath: lineItemFiles.storagePath,
      storageKey: lineItemFiles.storageKey,
      originalFilename: lineItemFiles.originalFilename,
      mimeType: lineItemFiles.mimeType,
      sizeBytes: lineItemFiles.sizeBytes,
      supersedesFileId: lineItemFiles.supersedesFileId,
      createdByUserId: lineItemFiles.createdByUserId,
      createdAt: lineItemFiles.createdAt,
      uploaderFirstName: users.firstName,
      uploaderLastName: users.lastName,
      uploaderEmail: users.email,
    })
    .from(lineItemFiles)
    .leftJoin(users, eq(users.id, lineItemFiles.createdByUserId))
    .where(and(
      eq(lineItemFiles.organizationId, input.organizationId),
      inArray(lineItemFiles.productionRunId, runIds),
      eq(lineItemFiles.role, "final"),
    ))
    .orderBy(desc(lineItemFiles.createdAt));
  const runFileSummaries = await buildProductionRunFileSummaries(fileRows as any, input.metadataOnly);
  const filesByRunId = new Map<string, ProductionRunFileSummary[]>();
  for (const file of runFileSummaries) {
    const list = filesByRunId.get(file.productionRunId) ?? [];
    list.push(file);
    filesByRunId.set(file.productionRunId, list);
  }

  const lineNumbersByOrder = new Map<string, Map<string, number>>();
  for (const row of memberRows) {
    let orderMap = lineNumbersByOrder.get(row.memberOrderId);
    if (!orderMap) {
      orderMap = new Map();
      lineNumbersByOrder.set(row.memberOrderId, orderMap);
    }
    if (!orderMap.has(row.member.orderLineItemId)) orderMap.set(row.member.orderLineItemId, orderMap.size + 1);
  }

  const membersByRunId = new Map<string, ProductionRunListItem["members"]>();
  for (const row of memberRows) {
    const activeOwner = activeOwnerByLineItem.get(row.member.orderLineItemId);
    const previouslyCompletedQuantity = Number(row.standaloneCompletedQuantity ?? 0)
      + Math.max(0, (completedByJob.get(row.member.productionJobId) ?? 0) - Number(row.member.completedQuantity || 0));
    const remainingAfterRun = Math.max(0, Number(row.lineQuantity || 0) - previouslyCompletedQuantity - Number(row.member.allocatedQuantity || 0));
    const list = membersByRunId.get(row.member.productionRunId) ?? [];
    const memberOrderNumber = String(row.memberOrderDisplayNumber ?? row.memberOrderNumberCore ?? row.memberOrderNumber ?? "");
    list.push({
      id: row.member.id,
      productionJobId: row.member.productionJobId,
      orderLineItemId: row.member.orderLineItemId,
      orderId: row.memberOrderId,
      orderNumber: memberOrderNumber,
      customerId: row.memberCustomerId ?? null,
      customerName: row.memberCustomerName ?? "Unassigned customer",
      lineNumber: lineNumbersByOrder.get(row.memberOrderId)?.get(row.member.orderLineItemId) ?? null,
      description: String(row.lineDescription || `Line item ${row.member.orderLineItemId.slice(-6)}`),
      orderedQuantity: Number(row.lineQuantity) || 0,
      allocatedQuantity: Number(row.member.allocatedQuantity) || 0,
      completedQuantity: Number(row.member.completedQuantity) || 0,
      successfulQuantity: Number(row.member.successfulQuantity ?? row.member.completedQuantity) || 0,
      damagedQuantity: Number(row.member.damagedQuantity) || 0,
      remainingQuantity: Number(row.member.remainingQuantity) || 0,
      outcomeStatus: (row.member.outcomeStatus || "pending") as MemberOutcomeStatus,
      recoveryDisposition: (row.member.recoveryDisposition || null) as RecoveryDisposition | null,
      operatorNote: row.member.operatorNote ?? null,
      outcomeSegments: Array.isArray(row.member.outcomeSegments) ? row.member.outcomeSegments as Array<Record<string, unknown>> : [],
      previouslyCompletedQuantity,
      remainingAfterRun,
      currentWorkflowOwner: activeOwner ? (isPrepressOwnershipJob(activeOwner) ? "prepress" : activeOwner.stepKey || activeOwner.stationKey) : null,
      currentWorkflowStation: activeOwner?.stationKey ?? null,
      jobStatus: String(row.jobStatus || ""),
      jobStartedAt: row.jobStartedAt ?? null,
    });
    membersByRunId.set(row.member.productionRunId, list);
  }

  const normalizedRunsById = new Map<string, typeof productionRuns.$inferSelect>();
  for (const { run } of runRows) {
    const canonical = resolveCanonicalReopenedRunState({
      status: run.status,
      startedAt: run.startedAt,
      members: membersByRunId.get(run.id) ?? [],
    });
    if (canonical.normalized) {
      if (input.metadataOnly) {
        normalizedRunsById.set(run.id, { ...run, status: canonical.status, startedAt: canonical.startedAt as Date | null });
        continue;
      }
      const [normalizedRun] = await db.update(productionRuns).set({
        status: canonical.status,
        startedAt: canonical.startedAt as Date | null,
        updatedAt: new Date(),
      }).where(and(eq(productionRuns.organizationId, input.organizationId), eq(productionRuns.id, run.id))).returning();
      normalizedRunsById.set(run.id, normalizedRun ?? run);
      await db.insert(auditLogs).values({
        organizationId: input.organizationId,
        userId: null,
        actionType: "UPDATE",
        entityType: "production_run",
        entityId: run.id,
        entityName: `PR-${String(run.runNumber).padStart(4, "0")}`,
        description: "Invalid production-run lifecycle state normalized from persisted member session state",
        oldValues: { status: run.status, startedAt: run.startedAt },
        newValues: { status: canonical.status, startedAt: canonical.startedAt },
      } as any);
    }
  }

  return runRows
    .map(({ run, orderNumber, orderDisplayNumber, orderNumberCore, customerId, customerName }) => {
      const canonicalRun = normalizedRunsById.get(run.id) ?? run;
      const boardStatus = toBoardStatus(canonicalRun.status as RunStatus);
      const members = membersByRunId.get(canonicalRun.id) ?? [];
      const files = filesByRunId.get(run.id) ?? [];
      const activeFileCount = files.filter((file) => file.status === "active").length;
      const resultsReconciled = members.length > 0 && members.every((member) => member.remainingQuantity === 0 && member.successfulQuantity + member.damagedQuantity === member.allocatedQuantity);
      const lifecycleState: ProductionRunListItem["lifecycleState"] = canonicalRun.status === "in_production"
        ? (resultsReconciled ? "results_complete" : "in_progress")
        : canonicalRun.status === "ready_for_production" && canonicalRun.startedAt
          ? "paused"
          : "ready";
      const memberOrderNumbers = Array.from(new Set(members.map((member) => member.orderNumber).filter(Boolean)));
      const memberCustomers = Array.from(new Set(members.map((member) => member.customerName).filter(Boolean)));
      const representativeOrderNumber = String(orderDisplayNumber ?? orderNumberCore ?? orderNumber ?? "");
      return {
        kind: "production_run" as const,
        id: run.id,
        runId: run.id,
        runNumber: Number(run.runNumber),
        displayNumber: `PR-${String(run.runNumber).padStart(4, "0")}`,
        orderId: run.orderId ?? null,
        orderNumber: representativeOrderNumber || (memberOrderNumbers.length === 1 ? memberOrderNumbers[0] : memberOrderNumbers.length > 1 ? "Multiple orders" : ""),
        customerId: customerId ?? null,
        customerName: customerName ?? (memberCustomers.length === 1 ? memberCustomers[0] : memberCustomers.length > 1 ? "Multiple customers" : "Unassigned customer"),
        stationKey: canonicalRun.stationKey,
        productionFileStrategy: canonicalRun.productionFileStrategy ?? "staff_prepared",
        status: boardStatus,
        runStatus: canonicalRun.status as RunStatus,
        startedAt: canonicalRun.startedAt ?? null,
        lifecycleState,
        nextAction: lifecycleState === "results_complete" ? "Complete run" : lifecycleState === "in_progress" ? "Record production results" : lifecycleState === "paused" ? "Resume run" : "Assign machine and start run",
        plannedSheetCount: canonicalRun.plannedSheetCount ?? null,
        nominalPiecesPerSheet: canonicalRun.nominalPiecesPerSheet ?? null,
        sheetWidth: canonicalRun.sheetWidth ? String(canonicalRun.sheetWidth) : null,
        sheetHeight: canonicalRun.sheetHeight ? String(canonicalRun.sheetHeight) : null,
        sheetPlanInputSnapshot: canonicalRun.sheetPlanInputSnapshot ?? null,
        calculatedSheetPlanSnapshot: canonicalRun.calculatedSheetPlanSnapshot ?? null,
        effectiveSheetPlanSnapshot: canonicalRun.effectiveSheetPlanSnapshot ?? null,
        sheetProgressSnapshot: buildInitialProductionRunSheetProgressSnapshot({
          existing: canonicalRun.sheetProgressSnapshot,
          files,
          plannedSheetCount: canonicalRun.plannedSheetCount ?? null,
          defaultRequiredImpressions: null,
        }),
        sheetProgressSummary: summarizeProductionRunSheetProgress(buildInitialProductionRunSheetProgressSnapshot({
          existing: canonicalRun.sheetProgressSnapshot,
          files,
          plannedSheetCount: canonicalRun.plannedSheetCount ?? null,
          defaultRequiredImpressions: null,
        })),
        sheetPlanOverrideReason: canonicalRun.sheetPlanOverrideReason ?? null,
        sheetPlanOverrideByUserId: canonicalRun.sheetPlanOverrideByUserId ?? null,
        sheetPlanOverrideAt: canonicalRun.sheetPlanOverrideAt ?? null,
        sheetPlanCalculatorVersion: canonicalRun.sheetPlanCalculatorVersion ?? null,
        notes: canonicalRun.notes ?? null,
        memberCount: members.length,
        totalAllocatedQuantity: members.reduce((sum, member) => sum + member.allocatedQuantity, 0),
        fileCount: activeFileCount,
        replacementRequired: (canonicalRun.productionFileStrategy ?? "staff_prepared") === "staff_prepared" && activeFileCount === 0,
        files,
        members,
        createdAt: canonicalRun.createdAt,
        updatedAt: canonicalRun.updatedAt,
      };
    })
    .filter((run) => !input.status || run.status === input.status);
}

export async function listProductionRunFiles(input: {
  organizationId: string;
  runId: string;
  includeHistory?: boolean;
  metadataOnly?: boolean;
}) {
  const run = await getScopedProductionRun(input);
  const rows = await db
    .select({
      id: lineItemFiles.id,
      organizationId: lineItemFiles.organizationId,
      orderId: lineItemFiles.orderId,
      lineItemId: lineItemFiles.lineItemId,
      productionRunId: lineItemFiles.productionRunId,
      prepressSessionId: lineItemFiles.prepressSessionId,
      fileRecordId: lineItemFiles.fileRecordId,
      role: lineItemFiles.role,
      status: lineItemFiles.status,
      tag: lineItemFiles.tag,
      productionQuantity: lineItemFiles.productionQuantity,
      productionGroupId: lineItemFiles.productionGroupId,
      storageBucket: lineItemFiles.storageBucket,
      storagePath: lineItemFiles.storagePath,
      storageKey: lineItemFiles.storageKey,
      originalFilename: lineItemFiles.originalFilename,
      mimeType: lineItemFiles.mimeType,
      sizeBytes: lineItemFiles.sizeBytes,
      supersedesFileId: lineItemFiles.supersedesFileId,
      createdByUserId: lineItemFiles.createdByUserId,
      createdAt: lineItemFiles.createdAt,
      uploaderFirstName: users.firstName,
      uploaderLastName: users.lastName,
      uploaderEmail: users.email,
    })
    .from(lineItemFiles)
    .leftJoin(users, eq(users.id, lineItemFiles.createdByUserId))
    .where(and(
      eq(lineItemFiles.organizationId, input.organizationId),
      eq(lineItemFiles.productionRunId, input.runId),
      eq(lineItemFiles.role, "final"),
      input.includeHistory ? undefined : eq(lineItemFiles.status, "active"),
    ))
    .orderBy(desc(lineItemFiles.createdAt));
  const files = await buildProductionRunFileSummaries(rows as any, input.metadataOnly);
  const activeCount = files.filter((file) => file.status === "active").length;
  return { files, activeCount, replacementRequired: (run.productionFileStrategy ?? "staff_prepared") === "staff_prepared" && activeCount === 0 };
}

export async function uploadProductionRunFile(input: {
  organizationId: string;
  actorUserId: string;
  runId: string;
  buffer: Buffer;
  originalFilename: string;
  mimeType: string;
}) {
  const run = await getScopedProductionRun(input);
  if (run.status === "completed" || run.status === "completed_with_exceptions" || run.status === "canceled") {
    throw new ProductionRunError("PRODUCTION_RUN_TERMINAL", "Completed or canceled production runs cannot receive new shared files.", 409);
  }
  const representative = await getRepresentativeRunMember(input);
  const [representativeLine] = await db
    .select({ orderId: orderLineItems.orderId })
    .from(orderLineItems)
    .innerJoin(orders, and(eq(orderLineItems.orderId, orders.id), eq(orders.organizationId, input.organizationId)))
    .where(eq(orderLineItems.id, representative.orderLineItemId))
    .limit(1);
  if (!representativeLine) throw new ProductionRunError("PRODUCTION_RUN_MEMBER_NOT_FOUND", "Representative production run member was not found.", 404);
  const uploaded = await uploadLineItemFile({
    organizationId: input.organizationId,
    orderId: representativeLine.orderId,
    lineItemId: representative.orderLineItemId,
    productionRunId: run.id,
    role: "final",
    tag: "nested_run",
    buffer: input.buffer,
    originalFilename: input.originalFilename,
    mimeType: input.mimeType,
    createdByUserId: input.actorUserId,
  });
  queueLineItemFilePreviewRepair({ fileId: uploaded.id, organizationId: input.organizationId, actorUserId: input.actorUserId });
  const bridge = await enqueueFinalProductionFileCopy({ organizationId: input.organizationId, file: uploaded });
  await insertRunAudit({
    organizationId: input.organizationId,
    actorUserId: input.actorUserId,
    runId: run.id,
    runNumber: Number(run.runNumber),
    description: "Shared production run file uploaded",
    newValues: { fileId: uploaded.id, filename: uploaded.originalFilename, sizeBytes: uploaded.sizeBytes, localBridgeCopyJobId: bridge.copyJobId, localBridgeEnqueued: bridge.enqueued },
  });
  if (bridge.copyJobId) {
    await insertRunAudit({
      organizationId: input.organizationId,
      actorUserId: input.actorUserId,
      runId: run.id,
      runNumber: Number(run.runNumber),
      description: bridge.enqueued ? "Local Bridge copy enqueued for shared run file" : "Local Bridge copy already existed for shared run file",
      newValues: { fileId: uploaded.id, copyJobId: bridge.copyJobId, enqueued: bridge.enqueued },
    });
  }
  return { file: uploaded, localBridge: bridge };
}

export async function ensureRunFileSafety(input: {
  organizationId: string;
  runId: string;
  fileId: string;
  actorUserId: string;
  actorRole: string;
  isAdmin: boolean;
  reason?: string | null;
  action: "replace" | "retire";
}, transaction?: StaffOperationTransaction) {
  return runMutation(transaction, async tx => {
    const run = await getScopedProductionRun(input, tx);
    const [file] = await tx.select().from(lineItemFiles).where(and(
      eq(lineItemFiles.id, input.fileId),
      eq(lineItemFiles.organizationId, input.organizationId),
      eq(lineItemFiles.productionRunId, input.runId),
      eq(lineItemFiles.role, "final"),
    )).limit(1);
    if (!file) throw new ProductionRunError("PRODUCTION_RUN_FILE_NOT_FOUND", "Shared production run file was not found.", 404);
    if (file.status !== "active") throw new ProductionRunError("PRODUCTION_RUN_FILE_NOT_ACTIVE", "Shared production run file is no longer active.", 409);
    if (run.status === "in_production") throw new ProductionRunError("PRODUCTION_RUN_FILE_IN_ACTIVE_USE", "This shared production file is in active use by production.", 409);
    if ((run.status === "completed" || run.status === "completed_with_exceptions") && !input.isAdmin) throw new ProductionRunError("COMPLETED_FILE_DELETE_PERMISSION_REQUIRED", "Administrator permission is required to change files on a completed production run.", 403);
    if ((run.status === "completed" || run.status === "completed_with_exceptions") && input.action === "retire" && !input.reason?.trim()) throw new ProductionRunError("DELETION_REASON_REQUIRED", "A reason is required when retiring a completed production run file.", 400);
    const canRemoveBeforeCompletion = input.isAdmin || input.actorRole === "owner" || input.actorRole === "admin" || input.actorRole === "manager";
    if (run.status !== "completed" && !canRemoveBeforeCompletion) throw new ProductionRunError("PRODUCTION_FILE_DELETE_FORBIDDEN", "You do not have permission to change production files.", 403);
    const bridgeJobs = await tx.select({ id: localFileCopyJobs.id, status: localFileCopyJobs.status }).from(localFileCopyJobs).where(and(eq(localFileCopyJobs.organizationId, input.organizationId), eq(localFileCopyJobs.sourceFileId, file.id))).for('update');
    if (bridgeJobs.some((job) => job.status === "claimed")) throw new ProductionRunError("LOCAL_BRIDGE_COPY_IN_PROGRESS", "A Local Bridge copy is in progress for this production file.", 409);
    const pendingIds = bridgeJobs.filter((job) => job.status === "pending").map((job) => job.id);
    if (pendingIds.length) {
      await tx.update(localFileCopyJobs).set({
        status: "canceled",
        lastError: input.action === "replace" ? "Canceled because the shared production run file was replaced." : "Canceled because the shared production run file was retired.",
        updatedAt: new Date(),
      }).where(and(eq(localFileCopyJobs.organizationId, input.organizationId), eq(localFileCopyJobs.sourceFileId, file.id), eq(localFileCopyJobs.status, "pending")));
    }
    return { run, file, pendingIds };
  });
}

export async function replaceProductionRunFile(input: {
  organizationId: string;
  actorUserId: string;
  actorRole: string;
  isAdmin: boolean;
  runId: string;
  fileId: string;
  buffer: Buffer;
  originalFilename: string;
  mimeType: string;
}) {
  const { run, file, pendingIds } = await ensureRunFileSafety({ ...input, action: "replace" });
  const replacement = await uploadLineItemFile({
    organizationId: input.organizationId,
    orderId: file.orderId,
    lineItemId: file.lineItemId,
    productionRunId: run.id,
    prepressSessionId: file.prepressSessionId ?? undefined,
    role: "final",
    tag: file.tag ?? "nested_run",
    productionQuantity: file.productionQuantity,
    productionGroupId: file.productionGroupId,
    buffer: input.buffer,
    originalFilename: input.originalFilename,
    mimeType: input.mimeType,
    createdByUserId: input.actorUserId,
  });
  await db.update(lineItemFiles).set({ status: "superseded" }).where(and(eq(lineItemFiles.id, file.id), eq(lineItemFiles.organizationId, input.organizationId)));
  await db.update(lineItemFiles).set({ supersedesFileId: file.id }).where(and(eq(lineItemFiles.id, replacement.id), eq(lineItemFiles.organizationId, input.organizationId)));
  queueLineItemFilePreviewRepair({ fileId: replacement.id, organizationId: input.organizationId, actorUserId: input.actorUserId });
  const bridge = await enqueueFinalProductionFileCopy({ organizationId: input.organizationId, file: replacement });
  await insertRunAudit({
    organizationId: input.organizationId,
    actorUserId: input.actorUserId,
    runId: run.id,
    runNumber: Number(run.runNumber),
    description: "Shared production run file replaced",
    oldValues: { fileId: file.id, filename: file.originalFilename, status: "active" },
    newValues: { fileId: replacement.id, filename: replacement.originalFilename, supersedesFileId: file.id, pendingBridgeJobsCanceled: pendingIds.length, localBridgeCopyJobId: bridge.copyJobId },
  });
  return { file: replacement, supersededFileId: file.id, pendingBridgeJobsCanceled: pendingIds.length, localBridge: bridge };
}

export async function retireProductionRunFile(input: {
  organizationId: string;
  actorUserId: string;
  actorRole: string;
  isAdmin: boolean;
  runId: string;
  fileId: string;
  reason?: string | null;
}, transaction?: StaffOperationTransaction) {
  return runMutation(transaction, async tx => {
  const { run, file, pendingIds } = await ensureRunFileSafety({ ...input, action: "retire" }, tx);
  const changed = await tx.update(lineItemFiles).set({ status: "retired" }).where(and(eq(lineItemFiles.id, file.id), eq(lineItemFiles.organizationId, input.organizationId), eq(lineItemFiles.status, "active"))).returning({ id: lineItemFiles.id });
  if (!changed.length) throw new ProductionRunError('PRODUCTION_RUN_FILE_NOT_ACTIVE', 'Shared production run file changed.', 409);
  const [remaining] = await tx.select({ count: sql<number>`count(*)::int` }).from(lineItemFiles).where(and(
    eq(lineItemFiles.organizationId, input.organizationId),
    eq(lineItemFiles.productionRunId, run.id),
    eq(lineItemFiles.role, "final"),
    eq(lineItemFiles.status, "active"),
  ));
  const replacementRequired = Number(remaining?.count ?? 0) === 0;
  await insertRunAudit({
    organizationId: input.organizationId,
    actorUserId: input.actorUserId,
    runId: run.id,
    runNumber: Number(run.runNumber),
    description: replacementRequired ? "Shared production run file retired; replacement required" : "Shared production run file retired",
    oldValues: { fileId: file.id, filename: file.originalFilename, status: "active" },
    newValues: { fileId: file.id, status: "retired", reason: input.reason ?? null, pendingBridgeJobsCanceled: pendingIds.length, replacementRequired },
  }, tx);
  return { fileId: file.id, replacementRequired, pendingBridgeJobsCanceled: pendingIds.length };
  });
}

export async function downloadProductionRunFile(input: {
  organizationId: string;
  actorUserId: string | null;
  runId: string;
  fileId: string;
  inline?: boolean;
  res: Response;
}) {
  const [row] = await db
    .select({ run: productionRuns, file: lineItemFiles })
    .from(productionRuns)
    .innerJoin(lineItemFiles, and(eq(lineItemFiles.productionRunId, productionRuns.id), eq(lineItemFiles.organizationId, productionRuns.organizationId)))
    .where(and(
      eq(productionRuns.id, input.runId),
      eq(productionRuns.organizationId, input.organizationId),
      eq(lineItemFiles.id, input.fileId),
      eq(lineItemFiles.role, "final"),
      eq(lineItemFiles.status, "active"),
    ))
    .limit(1);
  if (!row) {
    await db.insert(auditLogs).values({
      organizationId: input.organizationId,
      userId: input.actorUserId,
      actionType: "READ",
      entityType: "production_run",
      entityId: input.runId,
      description: "Shared production run file download authorization failed",
      newValues: { fileId: input.fileId, reason: "not_found_or_not_active" },
    } as any).catch(() => undefined);
    throw new ProductionRunError("PRODUCTION_RUN_FILE_NOT_FOUND", "Shared production run file was not found.", 404);
  }
  await downloadLineItemFile(input.fileId, input.organizationId, input.res, { inline: input.inline });
}

function deriveMemberOutcomeStatus(input: {
  allocatedQuantity: number;
  successfulQuantity: number;
  damagedQuantity: number;
  remainingQuantity: number;
  outcomeStatus?: MemberOutcomeStatus;
  recoveryDisposition?: RecoveryDisposition | null;
}): MemberOutcomeStatus {
  if (input.outcomeStatus) return input.outcomeStatus;
  if (input.remainingQuantity <= 0 && input.successfulQuantity >= input.allocatedQuantity && input.damagedQuantity <= 0) return "completed";
  if (input.remainingQuantity <= 0 && input.recoveryDisposition === "cancel_remaining") return input.successfulQuantity > 0 ? "partially_completed" : "cancelled";
  if (input.recoveryDisposition === "return_to_prepress") return "return_to_prepress";
  if (input.recoveryDisposition === "requires_reprint" || input.recoveryDisposition === "return_to_production_queue") return "requires_reprint";
  if (input.recoveryDisposition === "hold_for_review") return "hold_for_review";
  if (input.successfulQuantity > 0 || input.damagedQuantity > 0) return "partially_completed";
  return "failed";
}

function deriveRunStatusFromMembers(members: Array<{
  allocatedQuantity: number;
  successfulQuantity: number;
  damagedQuantity: number;
  remainingQuantity: number;
  outcomeStatus: string | null;
  recoveryDisposition: string | null;
}>): RunStatus {
  if (!members.length) return "in_production";
  const allCompleted = members.every((member) => Number(member.remainingQuantity) <= 0 && String(member.outcomeStatus) === "completed");
  if (allCompleted) return "completed";
  const resolvedStatuses = new Set(["completed", "failed", "requires_reprint", "return_to_prepress", "cancelled", "hold_for_review"]);
  const resolvedDispositions = new Set(["return_to_prepress", "return_to_production_queue", "requires_reprint", "hold_for_review", "cancel_remaining"]);
  const allResolved = members.every((member) => (
    Number(member.remainingQuantity) <= 0
    || resolvedStatuses.has(String(member.outcomeStatus || ""))
    || resolvedDispositions.has(String(member.recoveryDisposition || ""))
  ));
  if (allResolved) return "completed_with_exceptions";
  const anyReported = members.some((member) => (
    Number(member.successfulQuantity) > 0
    || Number(member.damagedQuantity) > 0
    || String(member.outcomeStatus || "pending") !== "pending"
  ));
  return anyReported ? "partially_completed" : "in_production";
}

/**
 * Combined runs own their member quantities, but they must use the same
 * configured completion route as a standalone production job.  Keeping that
 * route here prevents a completed run from stranding a line at a finished
 * print job with no fulfillment handoff.
 */
async function routeCompletedRunMember(tx: any, input: {
  organizationId: string;
  actorUserId: string;
  runId: string;
  productionJobId: string;
  orderId: string;
  orderLineItemId: string;
}) {
  const [job] = await tx.select().from(productionJobs).where(and(
    eq(productionJobs.organizationId, input.organizationId),
    eq(productionJobs.id, input.productionJobId),
  )).limit(1);
  if (!job) throw new ProductionRunError("PRODUCTION_RUN_MEMBER_NOT_FOUND", "A production run member job was not found.", 404);

  const [step] = await tx.select({ triggers: productionStationSteps.triggers }).from(productionStationSteps).where(and(
    eq(productionStationSteps.organizationId, input.organizationId),
    eq(productionStationSteps.stationKey, String(job.stationKey ?? "")),
    eq(productionStationSteps.key, String(job.stepKey ?? "queued")),
    eq(productionStationSteps.active, true),
  )).limit(1);
  const config = await getProductionConfigForOrganization(input.organizationId, tx);
  const completionRoute = resolveProductionCompletionRoute({
    stationKey: job.stationKey,
    stepKey: job.stepKey,
    finishingMode: config.finishingMode,
    triggers: step?.triggers ?? [],
  });
  if (completionRoute.kind === "missing_mapping") {
    throw new ProductionRunError(
      "PRODUCTION_RUN_COMPLETION_ROUTE_MISSING",
      `Cannot complete this run member: configure an on-complete route for ${completionRoute.stationKey}/${completionRoute.stepKey}.`,
      409,
    );
  }
  if (completionRoute.kind !== "route") return;

  const target = completionRoute.route;
  await routeLineItemToProduction({
    tx,
    organizationId: input.organizationId,
    orderId: input.orderId,
    lineItemId: input.orderLineItemId,
    stationKey: target.stationKey,
    stepKey: target.stepKey,
    trigger: "line_item_status",
    actorUserId: input.actorUserId,
    extraEventPayload: {
      routingReason: "production_run_member_complete",
      productionRunId: input.runId,
      completionRouteSource: target.source,
      previousJobId: input.productionJobId,
    },
  });

  const completionLineItemState = resolveProductionCompletionLineItemState(target.stationKey);
  if (completionLineItemState) {
    await tx.update(orderLineItems).set({ ...completionLineItemState, updatedAt: new Date() }).where(and(
      eq(orderLineItems.id, input.orderLineItemId),
      eq(orderLineItems.orderId, input.orderId),
    ));
  }
}

async function markCompletedRunOrdersReadyForFulfillment(tx: any, input: {
  organizationId: string;
  actorUserId: string;
  members: Array<{ orderId: string; productionJobId: string }>;
  productionRunId: string;
}) {
  for (const orderId of Array.from(new Set(input.members.map(member => member.orderId)))) {
    const member = input.members.find(candidate => candidate.orderId === orderId)!;
    // The same obligation/ownership gates as standalone Production completion,
    // including physical sibling lines that have not acquired an owner yet.
    await markOrderReadyForFulfillmentIfProductionComplete(tx, {
      organizationId: input.organizationId,
      actorUserId: input.actorUserId,
      orderId,
      productionJobId: member.productionJobId,
    });
  }
}

export async function recordProductionRunOutcomeInTransaction(tx: any, input: {
  organizationId: string;
  runId: string;
  actorUserId: string;
  idempotencyKey?: string | null;
  members: MemberOutcomeInput[];
}) {
  if (!input.members.length) throw new ProductionRunError("PRODUCTION_RUN_MEMBERS_REQUIRED", "Select at least one run member outcome.");
  // Lock before reading the mutable outcome ledger; waiting submissions must
  // validate against the quantities committed by the previous lock holder.
  const [run] = await tx.select().from(productionRuns).where(and(eq(productionRuns.id, input.runId), eq(productionRuns.organizationId, input.organizationId))).for("update").limit(1);
  if (!run) throw new ProductionRunError("PRODUCTION_RUN_NOT_FOUND", "Production run was not found.", 404);
  if (run.status === "canceled" || run.status === "completed" || run.status === "completed_with_exceptions") {
    const idempotencyKey = input.idempotencyKey?.trim();
    if (!idempotencyKey) throw new ProductionRunError("PRODUCTION_RUN_TERMINAL", "Completed or canceled production runs cannot receive new outcomes.", 409);
    const existing = await tx.select().from(productionRunMembers).where(and(
      eq(productionRunMembers.productionRunId, run.id),
      eq(productionRunMembers.organizationId, input.organizationId),
      inArray(productionRunMembers.id, input.members.map((member) => member.memberId)),
    ));
    if (existing.length === input.members.length && existing.every((member: any) => member.lastOutcomeIdempotencyKey === idempotencyKey)) return run;
    throw new ProductionRunError("PRODUCTION_RUN_TERMINAL", "Completed or canceled production runs cannot receive new outcomes.", 409);
  }
  const memberIds = Array.from(new Set(input.members.map((member) => member.memberId).filter(Boolean)));
  if (memberIds.length !== input.members.length) throw new ProductionRunError("PRODUCTION_RUN_DUPLICATE_MEMBER", "A run member may only appear once in an outcome submission.");
  const idempotencyKey = input.idempotencyKey?.trim() || null;
  const memberRows = await tx
    .select({ member: productionRunMembers, line: orderLineItems })
    .from(productionRunMembers)
    .innerJoin(orderLineItems, eq(orderLineItems.id, productionRunMembers.orderLineItemId))
    .where(and(eq(productionRunMembers.organizationId, input.organizationId), eq(productionRunMembers.productionRunId, run.id), inArray(productionRunMembers.id, memberIds)))
    .orderBy(asc(orderLineItems.id), asc(productionRunMembers.id))
    .for("update", { of: [productionRunMembers, orderLineItems] });
  if (memberRows.length !== memberIds.length) throw new ProductionRunError("PRODUCTION_RUN_MEMBER_NOT_FOUND", "One or more production run members were not found.", 404);
  if (idempotencyKey && memberRows.every(({ member }: any) => member.lastOutcomeIdempotencyKey === idempotencyKey)) return run;

  if (!run.startedAt) {
    await lockWorkflowLines(tx, input.organizationId, memberRows.map(({ line }: any) => line.id));
    for (const { line } of memberRows) {
      await assertPhysicalProductionProofGate(tx, { organizationId: input.organizationId, lineItemId: line.id, stationKey: run.stationKey });
      await assertProductionCredit(tx, { organizationId: input.organizationId, orderId: line.orderId, stationKey: run.stationKey });
    }
  }
  const now = new Date();
  for (const { member, line } of memberRows) {
    const outcome = input.members.find((candidate) => candidate.memberId === member.id)!;
    const allocatedQuantity = Number(member.allocatedQuantity) || 0;
    const successfulQuantity = Number(outcome.successfulQuantity);
    const damagedQuantity = Number(outcome.damagedQuantity ?? 0);
    const remainingQuantity = outcome.remainingQuantity == null
      ? Math.max(0, allocatedQuantity - successfulQuantity - damagedQuantity)
      : Number(outcome.remainingQuantity);
    if (![successfulQuantity, damagedQuantity, remainingQuantity].every((value) => Number.isInteger(value) && value >= 0)) {
      throw new ProductionRunError("PRODUCTION_RUN_OUTCOME_INVALID", "Outcome quantities must be whole numbers at or above zero.", 400);
    }
    if (successfulQuantity + remainingQuantity > allocatedQuantity) {
      throw new ProductionRunError("PRODUCTION_RUN_OUTCOME_INVALID", "Successful and remaining quantities cannot exceed the allocated quantity.", 400);
    }
    if (successfulQuantity < Math.max(Number(member.successfulQuantity ?? 0), Number(member.completedQuantity ?? 0)) || damagedQuantity < Number(member.damagedQuantity ?? 0)) {
      throw new ProductionRunError("PRODUCTION_RUN_OUTCOME_CONFIRMED", "Confirmed successful or damaged quantities cannot be reduced by a later outcome.", 409);
    }
    const recoveryDisposition = outcome.recoveryDisposition ?? null;
    const outcomeStatus = deriveMemberOutcomeStatus({ allocatedQuantity, successfulQuantity, damagedQuantity, remainingQuantity, outcomeStatus: outcome.outcomeStatus, recoveryDisposition });
    if (successfulQuantity !== Number(member.successfulQuantity ?? 0) || remainingQuantity !== Number(member.remainingQuantity ?? 0)) {
      recordOperationalDependency({ organizationId: input.organizationId,
        dependencies: ['fulfillment.queue'], entityId: line.orderId, origin: 'staff' });
      stageProductionRunReservation({ organizationId: input.organizationId, runId: run.id,
        stationKey: run.stationKey, changed: true, origin: 'staff' });
    }
    const outcomeSegments = Array.isArray(outcome.segments) ? outcome.segments : [];
    await tx.update(productionRunMembers).set({
      successfulQuantity,
      damagedQuantity,
      remainingQuantity,
      completedQuantity: successfulQuantity,
      outcomeStatus,
      recoveryDisposition,
      operatorNote: outcome.operatorNote?.trim() || null,
      outcomeSegments,
      lastOutcomeIdempotencyKey: idempotencyKey,
      lastOutcomeAt: now,
      updatedAt: now,
    }).where(and(eq(productionRunMembers.id, member.id), eq(productionRunMembers.organizationId, input.organizationId)));

    const [previouslyCompleted] = await tx.select({ quantity: sql<number>`coalesce(sum(${productionRunMembers.completedQuantity}), 0)::int` })
      .from(productionRunMembers)
      .innerJoin(productionRuns, and(eq(productionRuns.id, productionRunMembers.productionRunId), eq(productionRuns.organizationId, input.organizationId)))
      .where(and(
        eq(productionRunMembers.organizationId, input.organizationId),
        eq(productionRunMembers.productionJobId, member.productionJobId),
        sql`${productionRuns.status} in ('completed','completed_with_exceptions')`,
        sql`${productionRuns.id} <> ${run.id}`,
      ));
    const totalSuccessfulQuantity = Number(line.standaloneProductionCompletedQuantity ?? 0) + Number(previouslyCompleted?.quantity ?? 0) + successfulQuantity;
    if (remainingQuantity <= 0 && outcomeStatus === "completed" && totalSuccessfulQuantity >= Number(line.quantity ?? 0)) {
      const [memberJob] = await tx.select({ status: productionJobs.status, stationKey: productionJobs.stationKey }).from(productionJobs).where(and(
        eq(productionJobs.id, member.productionJobId),
        eq(productionJobs.organizationId, input.organizationId),
      )).limit(1);
      if (!memberJob) throw new ProductionRunError("PRODUCTION_RUN_MEMBER_NOT_FOUND", "A production run member job was not found.", 404);
      await tx.update(productionJobs).set({
        status: "done",
        completedAt: now,
        completedByUserId: input.actorUserId,
        previousStatus: memberJob.status,
        previousStation: memberJob.stationKey,
        restoreUntil: new Date(now.getTime() + COMPLETION_RECOVERY_HOURS * 60 * 60 * 1000),
        restoredAt: null,
        restoredByUserId: null,
        restoreReason: null,
        updatedAt: now,
      }).where(and(eq(productionJobs.id, member.productionJobId), eq(productionJobs.organizationId, input.organizationId)));
      stageProductionJobOperationalDependencies({ organizationId: input.organizationId, jobId: member.productionJobId,
        previous: memberJob, next: { stationKey: memberJob.stationKey, status: 'done' }, origin: 'staff' });
      await routeCompletedRunMember(tx, {
        organizationId: input.organizationId,
        actorUserId: input.actorUserId,
        runId: run.id,
        productionJobId: member.productionJobId,
        orderId: line.orderId,
        orderLineItemId: member.orderLineItemId,
      });
    } else if (successfulQuantity > 0 || damagedQuantity > 0 || remainingQuantity > 0) {
      await tx.update(productionJobs).set({ status: "in_progress", updatedAt: now }).where(and(eq(productionJobs.id, member.productionJobId), eq(productionJobs.organizationId, input.organizationId)));
    }

    await tx.insert(productionEvents).values({
      organizationId: input.organizationId,
      productionJobId: member.productionJobId,
      orderLineItemId: member.orderLineItemId,
      orderId: line.orderId,
      actorUserId: input.actorUserId,
      type: "note",
      payload: {
        eventType: "production_run_member_outcome_recorded",
        productionRunId: run.id,
        runNumber: run.runNumber,
        productionRunMemberId: member.id,
        allocatedQuantity,
        successfulQuantity,
        damagedQuantity,
        remainingQuantity,
        outcomeStatus,
        recoveryDisposition,
        operatorNote: outcome.operatorNote ?? null,
        segments: outcomeSegments,
        idempotencyKey,
      },
    });
  }

  const updatedMembers = await tx.select().from(productionRunMembers).where(and(eq(productionRunMembers.productionRunId, run.id), eq(productionRunMembers.organizationId, input.organizationId)));
  const nextStatus = deriveRunStatusFromMembers(updatedMembers as any);
  if (nextStatus === "completed") {
    await markCompletedRunOrdersReadyForFulfillment(tx, {
      organizationId: input.organizationId,
      actorUserId: input.actorUserId,
      members: memberRows.map(({ member, line }: any) => ({ orderId: line.orderId, productionJobId: member.productionJobId })),
      productionRunId: run.id,
    });
  }
  const [updatedRun] = await tx.update(productionRuns).set({
    status: nextStatus,
    completedAt: nextStatus === "completed" || nextStatus === "completed_with_exceptions" ? now : run.completedAt,
    updatedAt: now,
  }).where(and(eq(productionRuns.id, run.id), eq(productionRuns.organizationId, input.organizationId))).returning();
  stageProductionRunReservation({ organizationId: input.organizationId, runId: run.id,
    stationKey: run.stationKey, changed: run.status !== nextStatus, origin: 'staff' });
  await tx.insert(auditLogs).values({
    organizationId: input.organizationId,
    userId: input.actorUserId,
    actionType: "UPDATE",
    entityType: "production_run",
    entityId: run.id,
    entityName: `PR-${String(run.runNumber).padStart(4, "0")}`,
    description: "Production run member outcomes recorded",
    oldValues: { status: run.status },
    newValues: { status: nextStatus, memberCount: input.members.length, idempotencyKey },
  } as any);
  return updatedRun;
}

export async function recordProductionRunOutcome(input: {
  organizationId: string;
  runId: string;
  actorUserId: string;
  idempotencyKey?: string | null;
  members: MemberOutcomeInput[];
}) {
  return withOperationalEventScope(() => db.transaction(async (tx) => recordProductionRunOutcomeInTransaction(tx, input)), { origin: 'staff' });
}

export async function recordProductionRunSheetProgress(input: {
  organizationId: string;
  runId: string;
  actorUserId: string;
  idempotencyKey?: string | null;
  sheetProgressSnapshot: ProductionRunSheetProgressSnapshot;
}, transaction?: StaffOperationTransaction) {
  return runMutation(transaction, async tx => {
    const [run] = await tx.select().from(productionRuns).where(and(eq(productionRuns.id, input.runId), eq(productionRuns.organizationId, input.organizationId))).for("update").limit(1);
    if (!run) throw new ProductionRunError("PRODUCTION_RUN_NOT_FOUND", "Production run was not found.", 404);
    if (run.status === "draft") throw new ProductionRunError("PRODUCTION_RUN_NOT_STARTED", "Release and start the production run before recording sheet progress.", 409);
    if (run.status === "canceled" || run.status === "completed" || run.status === "completed_with_exceptions") {
      throw new ProductionRunError("PRODUCTION_RUN_TERMINAL", "Completed or canceled production runs cannot receive new sheet progress.", 409);
    }
    const snapshot = normalizeProductionRunSheetProgressSnapshot({
      ...input.sheetProgressSnapshot,
      source: "operator",
      updatedAt: new Date().toISOString(),
    });
    if (!snapshot) throw new ProductionRunError("PRODUCTION_RUN_SHEET_PROGRESS_INVALID", "Record at least one valid nested sheet before saving progress.", 400);
    const summary = summarizeProductionRunSheetProgress(snapshot);
    if (summary.requiredImpressions <= 0) throw new ProductionRunError("PRODUCTION_RUN_SHEET_PROGRESS_INVALID", "Nested sheet progress requires a positive impression target.", 400);

    const memberRows = await tx.select().from(productionRunMembers).where(and(
      eq(productionRunMembers.organizationId, input.organizationId),
      eq(productionRunMembers.productionRunId, run.id),
    )).orderBy(asc(productionRunMembers.createdAt), asc(productionRunMembers.id));
    if (!memberRows.length) throw new ProductionRunError("PRODUCTION_RUN_MEMBERS_REQUIRED", "A production run must have members before sheet progress can roll up.", 409);

    await tx.update(productionRuns).set({ sheetProgressSnapshot: snapshot as unknown as Record<string, unknown>, updatedAt: new Date() }).where(and(
      eq(productionRuns.organizationId, input.organizationId),
      eq(productionRuns.id, run.id),
    ));

    return recordProductionRunOutcomeInTransaction(tx, { organizationId: input.organizationId, actorUserId: input.actorUserId, runId: run.id,
      idempotencyKey: input.idempotencyKey ?? `sheet-progress:${run.id}:${snapshot.updatedAt ?? Date.now()}`, members: plannedSheetMemberOutcomes(memberRows, snapshot) });
  });
}

export function plannedSheetMemberOutcomes(memberRows: (typeof productionRunMembers.$inferSelect)[], snapshot: ProductionRunSheetProgressSnapshot) {
    const summary = summarizeProductionRunSheetProgress(snapshot);
    const totalAllocatedQuantity = memberRows.reduce((sum, member) => sum + member.allocatedQuantity, 0);
    const usablePieces = summary.complete
      ? totalAllocatedQuantity
      : Math.floor((totalAllocatedQuantity * summary.goodImpressions) / summary.requiredImpressions);
    const damagedPieces = Math.floor((totalAllocatedQuantity * summary.damagedImpressions) / summary.requiredImpressions);
    const successfulByMember = distributeProducedPiecesAcrossMembers({
      memberAllocatedQuantities: memberRows.map((member: any) => ({ memberId: member.id, allocatedQuantity: Number(member.allocatedQuantity) || 0 })),
      usablePieces,
    });
    const damagedByMember = distributeProducedPiecesAcrossMembers({
      memberAllocatedQuantities: memberRows.map((member: any) => ({ memberId: member.id, allocatedQuantity: Number(member.allocatedQuantity) || 0 })),
      usablePieces: damagedPieces,
    });
    const damagedByMemberId = new Map(damagedByMember.map((member) => [member.memberId, member.successfulQuantity]));

    return successfulByMember.map((rollup) => {
        const member = memberRows.find((candidate: any) => candidate.id === rollup.memberId) as any;
        const successfulQuantity = Math.max(Number(member.successfulQuantity ?? member.completedQuantity) || 0, rollup.successfulQuantity);
        const damagedQuantity = Math.max(Number(member.damagedQuantity) || 0, damagedByMemberId.get(rollup.memberId) ?? 0);
        const remainingQuantity = Math.max(0, Number(member.allocatedQuantity || 0) - successfulQuantity);
        return {
          memberId: rollup.memberId,
          successfulQuantity,
          damagedQuantity,
          remainingQuantity,
          outcomeStatus: remainingQuantity <= 0 && successfulQuantity >= Number(member.allocatedQuantity || 0) ? "completed" as const : "partially_completed" as const,
          recoveryDisposition: remainingQuantity > 0 && damagedQuantity > 0 ? "requires_reprint" as const : "none" as const,
          operatorNote: "Sheet/impression progress rollup",
          segments: snapshot.sheets.map((sheet) => ({
            type: "nested_sheet_progress",
            sheetId: sheet.id,
            label: sheet.label,
            fileId: sheet.fileId ?? null,
            requiredImpressions: sheet.requiredImpressions,
            goodImpressions: sheet.goodImpressions,
            damagedImpressions: sheet.damagedImpressions,
          })),
        };
    });
}

/**
 * Administrative recovery for a mistakenly completed run.  This deliberately
 * refuses to unwind a fulfillment job once fulfillment has started or
 * completed; at that point an operator must use the separate reprint flow.
 */
export async function reopenCompletedProductionRun(input: {
  organizationId: string;
  actorUserId: string;
  runId: string;
  reason: string;
}, transaction?: StaffOperationTransaction) {
  const reason = input.reason.trim();
  if (!reason) throw new ProductionRunError("PRODUCTION_RUN_REOPEN_REASON_REQUIRED", "A recovery reason is required to reopen a completed production run.", 400);
  return runMutation(transaction, async tx => {
    const [run] = await tx.select().from(productionRuns).where(and(
      eq(productionRuns.id, input.runId),
      eq(productionRuns.organizationId, input.organizationId),
    )).limit(1);
    if (!run) throw new ProductionRunError("PRODUCTION_RUN_NOT_FOUND", "Production run was not found.", 404);
    if (run.status !== "completed") throw new ProductionRunError("PRODUCTION_RUN_NOT_REOPENABLE", "Only fully completed production runs can be reopened.", 409);

    const members = await tx.select().from(productionRunMembers).where(and(
      eq(productionRunMembers.productionRunId, run.id),
      eq(productionRunMembers.organizationId, input.organizationId),
    ));
    if (!members.length || members.some((member: any) => member.outcomeStatus !== "completed" || Number(member.remainingQuantity) !== 0)) {
      throw new ProductionRunError("PRODUCTION_RUN_NOT_REOPENABLE", "Only a run whose members were fully completed can be reopened.", 409);
    }

    const memberJobIds = members.map((member: any) => member.productionJobId);
    const memberJobs = await tx.select().from(productionJobs).where(and(
      eq(productionJobs.organizationId, input.organizationId),
      inArray(productionJobs.id, memberJobIds),
    ));
    if (memberJobs.length !== memberJobIds.length || memberJobs.some((job: any) => job.status !== "done")) {
      throw new ProductionRunError("PRODUCTION_RUN_REOPEN_RECOVERY_UNAVAILABLE", "Every member must still be a completed production job before this run can be reopened.", 409);
    }

    const legacyRecovery = memberJobs.some((job: any) => !job.previousStatus);
    const activeReprint = await tx.select({ id: reprintRequests.id, lineItemId: reprintRequests.lineItemId }).from(reprintRequests).where(and(
      eq(reprintRequests.organizationId, input.organizationId),
      inArray(reprintRequests.lineItemId, Array.from(new Set(members.map((member: any) => member.orderLineItemId)))),
      inArray(reprintRequests.status, ["open", "acknowledged"]),
    )).limit(1);
    if (activeReprint[0]) {
      throw new ProductionRunError("PRODUCTION_RUN_REOPEN_ACTIVE_REPRINT", "This completed run cannot be reopened while an active reprint request exists for one of its members.", 409, { reprintRequestId: activeReprint[0].id, lineItemId: activeReprint[0].lineItemId });
    }

    const activeRunConflict = await tx.select({ runId: productionRunMembers.productionRunId }).from(productionRunMembers)
      .innerJoin(productionRuns, eq(productionRuns.id, productionRunMembers.productionRunId))
      .where(and(
        eq(productionRunMembers.organizationId, input.organizationId),
        inArray(productionRunMembers.orderLineItemId, Array.from(new Set(members.map((member: any) => member.orderLineItemId)))),
        inArray(productionRuns.status, [...ACTIVE_PRODUCTION_RUN_STATUSES]),
        sql`${productionRuns.id} <> ${run.id}`,
      )).limit(1);
    if (activeRunConflict[0]) {
      throw new ProductionRunError("PRODUCTION_RUN_REOPEN_ACTIVE_RUN_CONFLICT", "This completed run cannot be reopened because a member is owned by another active combined run.", 409, { conflictingRunId: activeRunConflict[0].runId });
    }

    const lineItemIds = Array.from(new Set(members.map((member: any) => member.orderLineItemId)));
    const [irreversibleOrder] = await tx.select({ id: orders.id, fulfillmentStatus: orders.fulfillmentStatus }).from(orders).where(and(
      eq(orders.organizationId, input.organizationId),
      inArray(orders.id, Array.from(new Set(memberJobs.map((job: any) => job.orderId).filter(Boolean)))),
      inArray(orders.fulfillmentStatus as any, ["shipped", "delivered"]),
    )).limit(1);
    if (irreversibleOrder) {
      throw new ProductionRunError("PRODUCTION_RUN_REOPEN_FULFILLMENT_IRREVERSIBLE", "This run cannot be reopened because an affected order has already been shipped or delivered.", 409, { orderId: irreversibleOrder.id, fulfillmentStatus: irreversibleOrder.fulfillmentStatus });
    }
    const fulfillmentJobs = await tx.select({ id: productionJobs.id, status: productionJobs.status, lineItemId: productionJobs.lineItemId }).from(productionJobs).where(and(
      eq(productionJobs.organizationId, input.organizationId),
      inArray(productionJobs.lineItemId, lineItemIds),
      eq(productionJobs.stationKey, FULFILLMENT_STATION_KEY),
    ));
    const candidateFulfillmentIds = fulfillmentJobs.map((job) => job.id);
    const createdByRunRows = candidateFulfillmentIds.length ? await tx.select({ productionJobId: productionEvents.productionJobId }).from(productionEvents).where(and(
      eq(productionEvents.organizationId, input.organizationId),
      inArray(productionEvents.productionJobId, candidateFulfillmentIds),
      eq(productionEvents.type, "intake"),
      sql`${productionEvents.payload}->>'productionRunId' = ${run.id}`,
    )) : [];
    const fulfillmentIdsToCancel = new Set(createdByRunRows.map((row) => row.productionJobId));
    const unsafeFulfillment = fulfillmentJobs.filter((job) => !["queued", "paused", "canceled", "cancelled"].includes(String(job.status)));
    if (unsafeFulfillment.length) {
      throw new ProductionRunError("PRODUCTION_RUN_REOPEN_FULFILLMENT_STARTED", "This run cannot be reopened because a fulfillment successor has already started or completed.", 409, { fulfillmentJobIds: unsafeFulfillment.map((job) => job.id) });
    }

    const now = new Date();
    if (fulfillmentIdsToCancel.size) {
      await tx.update(productionJobs).set({ status: "canceled", updatedAt: now }).where(and(
        eq(productionJobs.organizationId, input.organizationId),
        inArray(productionJobs.id, Array.from(fulfillmentIdsToCancel)),
      ));
    }
    const canonicalReopenState = resolveCanonicalReopenedRunState({
      status: "in_production",
      startedAt: run.startedAt,
      members: memberJobs.map((job: any) => ({ jobStartedAt: job.startedAt, jobStatus: job.previousStatus || job.status })),
    });
    for (const job of memberJobs) {
      await tx.update(productionJobs).set({
        status: canonicalReopenState.status === "in_production" ? String(job.previousStatus || "in_progress") : "queued",
        stationKey: String(job.previousStation || job.stationKey || run.stationKey),
        startedAt: canonicalReopenState.status === "in_production" ? (job.startedAt ?? run.startedAt ?? now) : null,
        completedAt: null,
        completedByUserId: null,
        restoreUntil: null,
        restoredAt: now,
        restoredByUserId: input.actorUserId,
        restoreReason: reason,
        updatedAt: now,
      }).where(and(eq(productionJobs.organizationId, input.organizationId), eq(productionJobs.id, job.id)));
    }
    await tx.update(productionRunMembers).set({
      successfulQuantity: 0,
      damagedQuantity: 0,
      remainingQuantity: sql`allocated_quantity`,
      completedQuantity: 0,
      outcomeStatus: "pending",
      recoveryDisposition: "none",
      operatorNote: `Completion reopened: ${reason}`,
      lastOutcomeAt: now,
      updatedAt: now,
    }).where(and(eq(productionRunMembers.organizationId, input.organizationId), eq(productionRunMembers.productionRunId, run.id)));
    const [updatedRun] = await tx.update(productionRuns).set({
      status: canonicalReopenState.status,
      startedAt: canonicalReopenState.startedAt as Date | null,
      completedAt: null,
      updatedAt: now,
    }).where(and(eq(productionRuns.organizationId, input.organizationId), eq(productionRuns.id, run.id))).returning();

    const orderIds = Array.from(new Set(memberJobs.map((job) => job.orderId).filter(Boolean))) as string[];
    for (const orderId of orderIds) {
      await tx.update(orders).set({ state: "open", status: "in_production", routingTarget: null, productionCompletedAt: null, updatedAt: now } as any).where(and(
        eq(orders.organizationId, input.organizationId), eq(orders.id, orderId), eq(orders.state as any, "production_complete"),
      ));
    }
    await tx.insert(auditLogs).values({
      organizationId: input.organizationId,
      userId: input.actorUserId,
      actionType: "UPDATE",
      entityType: "production_run",
      entityId: run.id,
      entityName: `PR-${String(run.runNumber).padStart(4, "0")}`,
      description: "Completed production run reopened by administrator",
      oldValues: { status: run.status, completedAt: run.completedAt },
      newValues: { status: canonicalReopenState.status, startedAt: canonicalReopenState.startedAt, reason, legacyRecovery, canceledFulfillmentJobIds: Array.from(fulfillmentIdsToCancel), restoredMemberJobIds: memberJobIds },
    } as any);
    stageProductionRunReservation({ organizationId: input.organizationId, runId: run.id,
      stationKey: run.stationKey, changed: true, origin: 'staff' });
    recordOperationalDependency({ organizationId: input.organizationId,
      dependencies: ['fulfillment.queue'], entityId: run.id, origin: 'staff' });
    return { ...updatedRun, legacyRecovery, restoredMemberJobIds: memberJobIds, canceledFulfillmentJobIds: Array.from(fulfillmentIdsToCancel), duplicateSessionCheck: "no_active_member_owner_before_restore" };
  });
}

/** Repair only the selected completed run.  This is deliberately not a tenant
 * sweep: it replays the normal idempotent routing service for members that
 * have production evidence but lack a fulfillment successor. */
export async function repairCompletedProductionRunFulfillmentHandoff(input: {
  organizationId: string;
  actorUserId: string;
  runId: string;
}, transaction?: StaffOperationTransaction) {
  return runMutation(transaction, async tx => {
    const [run] = await tx.select().from(productionRuns).where(and(
      eq(productionRuns.organizationId, input.organizationId),
      eq(productionRuns.id, input.runId),
    )).limit(1);
    if (!run) throw new ProductionRunError("PRODUCTION_RUN_NOT_FOUND", "Production run was not found.", 404);
    if (run.status !== "completed") throw new ProductionRunError("PRODUCTION_RUN_NOT_COMPLETED", "Only a fully completed production run can have its fulfillment handoff repaired.", 409);
    const rows = await tx.select({ member: productionRunMembers, line: orderLineItems }).from(productionRunMembers)
      .innerJoin(orderLineItems, eq(orderLineItems.id, productionRunMembers.orderLineItemId))
      .where(and(eq(productionRunMembers.organizationId, input.organizationId), eq(productionRunMembers.productionRunId, run.id)));
    const repairedLineIds: string[] = [];
    const skippedLineIds: string[] = [];
    for (const { member, line } of rows) {
      if (member.outcomeStatus !== "completed" || Number(member.remainingQuantity) !== 0) {
        skippedLineIds.push(member.orderLineItemId);
        continue;
      }
      await routeCompletedRunMember(tx, {
        organizationId: input.organizationId,
        actorUserId: input.actorUserId,
        runId: run.id,
        productionJobId: member.productionJobId,
        orderId: line.orderId,
        orderLineItemId: member.orderLineItemId,
      });
      repairedLineIds.push(member.orderLineItemId);
    }
    await markCompletedRunOrdersReadyForFulfillment(tx, {
      organizationId: input.organizationId,
      actorUserId: input.actorUserId,
      members: rows.map(({ member, line }) => ({ orderId: line.orderId, productionJobId: member.productionJobId })),
      productionRunId: run.id,
    });
    await tx.insert(auditLogs).values({
      organizationId: input.organizationId,
      userId: input.actorUserId,
      actionType: "UPDATE",
      entityType: "production_run",
      entityId: run.id,
      entityName: `PR-${String(run.runNumber).padStart(4, "0")}`,
      description: "Completed production run fulfillment handoff repaired",
      newValues: { repairedLineIds, skippedLineIds },
    } as any);
    if (repairedLineIds.length) recordOperationalDependency({ organizationId: input.organizationId,
      dependencies: ['fulfillment.queue'], entityId: run.id, origin: 'staff' });
    return { runId: run.id, repairedLineIds, skippedLineIds };
  });
}

type CanceledRunReconciliation = {
  restoredMemberCount: number;
  restoredMemberJobIds: string[];
  alreadyRestoredMemberCount: number;
  alreadyRestoredMemberJobIds: string[];
  returnedToExistingQueueMemberCount: number;
  returnedToExistingQueueMemberJobIds: string[];
  unresolvedMemberJobIds: string[];
  reconciliationRequired: boolean;
  memberResults: Array<{
    productionRunMemberId: string;
    productionJobId: string;
    orderLineItemId: string;
    action: "restored" | "already_restored" | "skipped";
    reason: string;
    finalWorkflowOwner: string | null;
    productionDestination: string;
    activePrepressSessionCount: number;
    duplicateActivePrepressSession: boolean;
  }>;
};

function isPrepressCombinedRunCreationEvent(payload: unknown): boolean {
  const data = (payload && typeof payload === "object" ? payload : {}) as Record<string, any>;
  return data?.metadata?.source === "prepress_combined_production_run";
}

async function restoreCanceledPrepressRunMembersInTransaction(tx: any, input: {
  organizationId: string;
  run: typeof productionRuns.$inferSelect;
  actorUserId: string;
}): Promise<CanceledRunReconciliation> {
  if (input.run.status !== "canceled") {
    throw new ProductionRunError("PRODUCTION_RUN_NOT_CANCELED", "Only canceled production runs can be reconciled.", 409);
  }

  const memberRows = await tx
    .select({ member: productionRunMembers, line: orderLineItems })
    .from(productionRunMembers)
    .innerJoin(orderLineItems, eq(orderLineItems.id, productionRunMembers.orderLineItemId))
    .where(and(
      eq(productionRunMembers.organizationId, input.organizationId),
      eq(productionRunMembers.productionRunId, input.run.id),
    ));
  const unfinishedRows = memberRows.filter(({ member }: any) => isUnfinishedProductionRunMember(member));
  if (unfinishedRows.length === 0) {
    return { restoredMemberCount: 0, restoredMemberJobIds: [], alreadyRestoredMemberCount: 0, alreadyRestoredMemberJobIds: [], returnedToExistingQueueMemberCount: 0, returnedToExistingQueueMemberJobIds: [], unresolvedMemberJobIds: [], reconciliationRequired: false, memberResults: [] };
  }

  const memberJobIds: string[] = Array.from(new Set(
    unfinishedRows
      .map(({ member }: any) => String(member.productionJobId || "").trim())
      .filter(Boolean),
  ));
  const originEventRows = memberJobIds.length > 0
    ? await tx
        .select({ productionJobId: productionEvents.productionJobId, payload: productionEvents.payload })
        .from(productionEvents)
        .where(and(
          eq(productionEvents.organizationId, input.organizationId),
          inArray(productionEvents.productionJobId, memberJobIds),
        ))
    : [];
  const prepressOriginJobIds = new Set(
    originEventRows
      .filter((event: any) => isPrepressCombinedRunCreationEvent(event.payload))
      .map((event: any) => event.productionJobId),
  );
  const predecessorIds: string[] = Array.from(new Set(
    originEventRows
      .map((event: any) => String((event.payload as any)?.previousJobId || "").trim())
      .filter(Boolean),
  ));
  if (predecessorIds.length > 0) {
    const predecessorRows = await tx
      .select({ id: productionJobs.id, stationKey: productionJobs.stationKey, stepKey: productionJobs.stepKey })
      .from(productionJobs)
      .where(and(eq(productionJobs.organizationId, input.organizationId), inArray(productionJobs.id, predecessorIds)));
    const prepressPredecessorIds = new Set(
      predecessorRows
        .filter((job: any) => isPrepressOwnershipJob(job))
        .map((job: any) => job.id),
    );
    for (const event of originEventRows as Array<any>) {
      if (prepressPredecessorIds.has(String(event.payload?.previousJobId || ""))) {
        prepressOriginJobIds.add(event.productionJobId);
      }
    }
  }

  const result: CanceledRunReconciliation = {
    restoredMemberCount: 0,
    restoredMemberJobIds: [],
    alreadyRestoredMemberCount: 0,
    alreadyRestoredMemberJobIds: [],
    returnedToExistingQueueMemberCount: 0,
    returnedToExistingQueueMemberJobIds: [],
    unresolvedMemberJobIds: [],
    reconciliationRequired: false,
    memberResults: [],
  };

  for (const { member, line } of unfinishedRows as Array<any>) {
    const activeOwner = await findActiveJobForLineItem(tx, {
      organizationId: input.organizationId,
      lineItemId: member.orderLineItemId,
    });

    if (!prepressOriginJobIds.has(member.productionJobId)) {
      // General production-run creation does not change ownership. Removing the
      // canceled run's active claim is enough to expose this existing owner.
      if (activeOwner) {
        result.returnedToExistingQueueMemberCount += 1;
        result.returnedToExistingQueueMemberJobIds.push(member.productionJobId);
        result.memberResults.push({
          productionRunMemberId: member.id,
          productionJobId: member.productionJobId,
          orderLineItemId: member.orderLineItemId,
          action: "skipped",
          reason: "No Prepress-origin transition was found; the current workflow owner was left unchanged.",
          finalWorkflowOwner: activeOwner.stationKey ?? activeOwner.stepKey ?? null,
          productionDestination: input.run.stationKey,
          activePrepressSessionCount: 0,
          duplicateActivePrepressSession: false,
        });
      }
      else {
        result.unresolvedMemberJobIds.push(member.productionJobId);
        result.memberResults.push({
          productionRunMemberId: member.id,
          productionJobId: member.productionJobId,
          orderLineItemId: member.orderLineItemId,
          action: "skipped",
          reason: "No safe active workflow owner was found for this member.",
          finalWorkflowOwner: null,
          productionDestination: input.run.stationKey,
          activePrepressSessionCount: 0,
          duplicateActivePrepressSession: false,
        });
      }
      continue;
    }

    if (activeOwner && isPrepressOwnershipJob(activeOwner)) {
      // This makes the repair endpoint retry-safe and prevents duplicate jobs.
      result.alreadyRestoredMemberCount += 1;
      result.alreadyRestoredMemberJobIds.push(member.productionJobId);
      result.memberResults.push({
        productionRunMemberId: member.id,
        productionJobId: member.productionJobId,
        orderLineItemId: member.orderLineItemId,
        action: "already_restored",
        reason: "Already owned by Prepress; no duplicate workflow transition was created.",
        finalWorkflowOwner: "prepress",
        productionDestination: input.run.stationKey,
        activePrepressSessionCount: 0,
        duplicateActivePrepressSession: false,
      });
      continue;
    }

    if (!activeOwner || activeOwner.id !== member.productionJobId) {
      result.unresolvedMemberJobIds.push(member.productionJobId);
      result.memberResults.push({
        productionRunMemberId: member.id,
        productionJobId: member.productionJobId,
        orderLineItemId: member.orderLineItemId,
        action: "skipped",
        reason: "The member is no longer owned by the canceled run's job and requires manual review.",
        finalWorkflowOwner: activeOwner?.stationKey ?? activeOwner?.stepKey ?? null,
        productionDestination: input.run.stationKey,
        activePrepressSessionCount: 0,
        duplicateActivePrepressSession: false,
      });
      continue;
    }

    const workflowTransition = await transitionLineItemWorkflowState(tx, {
      organizationId: input.organizationId,
      lineItemId: member.orderLineItemId,
      toState: "in_prepress",
      actorUserId: input.actorUserId,
      note: `Combined production run PR-${String(input.run.runNumber).padStart(4, "0")} canceled before production started.`,
      metadata: {
        source: "combined_run_cancellation_recovery",
        productionRunId: input.run.id,
        productionRunMemberId: member.id,
      },
    });
    if (!workflowTransition.activeOwnerJobId || !isPrepressOwnershipJob({
      stationKey: workflowTransition.activeOwnerStationKey,
      stepKey: workflowTransition.activeOwnerStepKey,
    })) {
      throw new ProductionRunError("PRODUCTION_RUN_RESTORE_FAILED", "Canceled run member could not be restored to Prepress safely.", 409);
    }

    const recoveryNote = `[COMBINED RUN CANCELED]\nPR-${String(input.run.runNumber).padStart(4, "0")} was canceled before production started.`;
    const [activeSession] = await tx
      .select({ id: prepressSessions.id, notesText: prepressSessions.notesText })
      .from(prepressSessions)
      .where(and(
        eq(prepressSessions.organizationId, input.organizationId),
        eq(prepressSessions.lineItemId, member.orderLineItemId),
        eq(prepressSessions.status, "active"),
      ))
      .orderBy(desc(prepressSessions.updatedAt), desc(prepressSessions.startedAt))
      .limit(1);
    if (activeSession) {
      const previousNotes = String(activeSession.notesText || "").trim();
      await tx.update(prepressSessions).set({
        lockOwnerUserId: input.actorUserId,
        issueFlag: true,
        issueType: "combined_run_canceled",
        notesText: previousNotes.includes(recoveryNote) ? previousNotes : [previousNotes, recoveryNote].filter(Boolean).join("\n\n"),
        updatedAt: new Date(),
      }).where(eq(prepressSessions.id, activeSession.id));
    } else {
      await tx.insert(prepressSessions).values({
        organizationId: input.organizationId,
        orderId: line.orderId,
        lineItemId: member.orderLineItemId,
        status: "active",
        startedByUserId: input.actorUserId,
        lockOwnerUserId: input.actorUserId,
        issueFlag: true,
        issueType: "combined_run_canceled",
        notesText: recoveryNote,
      });
    }
    result.restoredMemberCount += 1;
    result.restoredMemberJobIds.push(member.productionJobId);
    result.memberResults.push({
      productionRunMemberId: member.id,
      productionJobId: member.productionJobId,
      orderLineItemId: member.orderLineItemId,
      action: "restored",
      reason: "Eligible unfinished Prepress-origin member restored from the canceled run.",
      finalWorkflowOwner: "prepress",
      productionDestination: input.run.stationKey,
      activePrepressSessionCount: 0,
      duplicateActivePrepressSession: false,
    });
  }

  const unfinishedLineItemIds: string[] = Array.from(new Set<string>(
    unfinishedRows.map(({ member }: any) => String(member.orderLineItemId)),
  ));
  const activePrepressSessions = unfinishedLineItemIds.length > 0
    ? await tx.select({ lineItemId: prepressSessions.lineItemId })
      .from(prepressSessions)
      .where(and(
        eq(prepressSessions.organizationId, input.organizationId),
        inArray(prepressSessions.lineItemId, unfinishedLineItemIds),
        eq(prepressSessions.status, "active"),
      ))
    : [];
  const prepressSessionCounts = new Map<string, number>();
  for (const session of activePrepressSessions as Array<any>) {
    prepressSessionCounts.set(session.lineItemId, (prepressSessionCounts.get(session.lineItemId) ?? 0) + 1);
  }
  for (const memberResult of result.memberResults) {
    const sessionCount = prepressSessionCounts.get(memberResult.orderLineItemId) ?? 0;
    memberResult.activePrepressSessionCount = sessionCount;
    memberResult.duplicateActivePrepressSession = sessionCount > 1;
  }
  result.reconciliationRequired = result.unresolvedMemberJobIds.length > 0;
  return result;
}

/** Narrow, idempotent repair path for legacy runs canceled before cancellation recovery existed. */
export async function reconcileCanceledProductionRun(input: { organizationId: string; runId: string; actorUserId: string }, transaction?: StaffOperationTransaction) {
  return runMutation(transaction, async tx => {
    const [run] = await tx.select().from(productionRuns).where(and(
      eq(productionRuns.id, input.runId),
      eq(productionRuns.organizationId, input.organizationId),
    )).limit(1);
    if (!run) throw new ProductionRunError("PRODUCTION_RUN_NOT_FOUND", "Production run was not found.", 404);
    const reconciliation = await restoreCanceledPrepressRunMembersInTransaction(tx, { ...input, run });
    return { ...run, ...reconciliation };
  });
}

async function returnProductionRunMembersToPrepressInTransaction(tx: any, input: {
  organizationId: string;
  actorUserId: string;
  run: any;
  memberIds: string[];
  reason: string;
}) {
  const memberIds = Array.from(new Set(input.memberIds.filter(Boolean)));
  if (!memberIds.length) throw new ProductionRunError("PRODUCTION_RUN_MEMBER_SELECTION_REQUIRED", "Select at least one run member.", 400);

  const rows = await tx.select({ member: productionRunMembers, line: orderLineItems, job: productionJobs })
    .from(productionRunMembers)
    .innerJoin(orderLineItems, eq(orderLineItems.id, productionRunMembers.orderLineItemId))
    .innerJoin(productionJobs, eq(productionJobs.id, productionRunMembers.productionJobId))
    .where(and(
      eq(productionRunMembers.organizationId, input.organizationId),
      eq(productionRunMembers.productionRunId, input.run.id),
      inArray(productionRunMembers.id, memberIds),
    ))
    .for("update");
  if (rows.length !== memberIds.length) throw new ProductionRunError("PRODUCTION_RUN_MEMBER_NOT_FOUND", "One or more selected members do not belong to this run.", 404);

  const orderIds = Array.from(new Set<string>(rows.map(({ line }: { line: typeof orderLineItems.$inferSelect }) => line.orderId)));
  const [irreversibleOrder] = await tx.select({ id: orders.id }).from(orders).where(and(
    eq(orders.organizationId, input.organizationId),
    inArray(orders.id, orderIds),
    inArray(orders.fulfillmentStatus as any, ["shipped", "delivered"]),
  )).limit(1);
  if (irreversibleOrder) throw new ProductionRunError("PRODUCTION_RUN_RETURN_FULFILLMENT_CONFLICT", "A shipped or delivered order cannot be returned to Prepress.", 409, { orderId: irreversibleOrder.id });

  const lineItemIds = rows.map(({ member }: any) => member.orderLineItemId);
  const activeSessions = await tx.select({ lineItemId: prepressSessions.lineItemId }).from(prepressSessions).where(and(
    eq(prepressSessions.organizationId, input.organizationId),
    inArray(prepressSessions.lineItemId, lineItemIds),
    eq(prepressSessions.status, "active"),
  ));
  const sessionCounts = new Map<string, number>();
  for (const session of activeSessions) sessionCounts.set(session.lineItemId, (sessionCounts.get(session.lineItemId) ?? 0) + 1);
  const duplicateSessions = Array.from(sessionCounts.entries()).filter(([, count]) => count > 1).map(([lineItemId]) => lineItemId);
  if (duplicateSessions.length) throw new ProductionRunError("PRODUCTION_RUN_RETURN_DUPLICATE_PREPRESS_SESSION", "Resolve duplicate active Prepress sessions before returning members.", 409, { lineItemIds: duplicateSessions });

  for (const { member, job } of rows as Array<any>) {
    const owner = await findActiveJobForLineItem(tx, { organizationId: input.organizationId, lineItemId: member.orderLineItemId });
    if (owner && !isPrepressOwnershipJob(owner) && String(owner.status || "").toLowerCase() === "in_progress") {
      throw new ProductionRunError("PRODUCTION_RUN_MEMBER_PRINTING", "Stop active production before returning a member to Prepress.", 409, { memberId: member.id, productionJobId: job.id });
    }
  }

  const now = new Date();
  const restoredMemberJobIds: string[] = [];
  const finalOwners: Array<{ productionRunMemberId: string; productionJobId: string; lineItemId: string; owner: "prepress" }> = [];
  for (const { member, line, job } of rows as Array<any>) {
    const transition = await returnLineItemToPrepressForProductionRecovery(tx, {
      organizationId: input.organizationId,
      lineItemId: member.orderLineItemId,
      actorUserId: input.actorUserId,
      note: `Combined run PR-${String(input.run.runNumber).padStart(4, "0")} corrective return: ${input.reason}`,
      metadata: { source: "combined_run_member_return_to_prepress", productionRunId: input.run.id, productionRunMemberId: member.id, previousProductionJobId: job.id, reason: input.reason },
    });
    if (!transition.activeOwnerJobId || !isPrepressOwnershipJob({ stationKey: transition.activeOwnerStationKey, stepKey: transition.activeOwnerStepKey })) {
      throw new ProductionRunError("PRODUCTION_RUN_RETURN_FAILED", "Could not restore the member to canonical Prepress ownership.", 409, { memberId: member.id });
    }
    const note = `[COMBINED RUN MEMBER RETURNED TO PREPRESS]\nPR-${String(input.run.runNumber).padStart(4, "0")} · ${input.reason}`;
    const [session] = await tx.select({ id: prepressSessions.id, notesText: prepressSessions.notesText }).from(prepressSessions).where(and(
      eq(prepressSessions.organizationId, input.organizationId), eq(prepressSessions.lineItemId, member.orderLineItemId), eq(prepressSessions.status, "active"),
    )).orderBy(desc(prepressSessions.updatedAt)).limit(1);
    if (session) {
      const existing = String(session.notesText || "").trim();
      await tx.update(prepressSessions).set({ lockOwnerUserId: input.actorUserId, issueFlag: true, issueType: "production_edit_request", notesText: existing.includes(note) ? existing : [existing, note].filter(Boolean).join("\n\n"), updatedAt: now }).where(eq(prepressSessions.id, session.id));
    } else {
      await tx.insert(prepressSessions).values({ organizationId: input.organizationId, orderId: line.orderId, lineItemId: member.orderLineItemId, status: "active", startedByUserId: input.actorUserId, lockOwnerUserId: input.actorUserId, issueFlag: true, issueType: "production_edit_request", notesText: note });
    }
    await tx.update(productionRunMembers).set({
      outcomeStatus: "return_to_prepress",
      recoveryDisposition: "return_to_prepress",
      operatorNote: `Returned to Prepress: ${input.reason}`,
      updatedAt: now,
    }).where(and(eq(productionRunMembers.organizationId, input.organizationId), eq(productionRunMembers.id, member.id)));
    restoredMemberJobIds.push(job.id);
    finalOwners.push({ productionRunMemberId: member.id, productionJobId: job.id, lineItemId: member.orderLineItemId, owner: "prepress" });
  }
  await tx.insert(auditLogs).values({ organizationId: input.organizationId, userId: input.actorUserId, actionType: "UPDATE", entityType: "production_run", entityId: input.run.id, entityName: `PR-${String(input.run.runNumber).padStart(4, "0")}`, description: "Combined run members returned to Prepress", oldValues: { status: input.run.status }, newValues: { selectedMemberIds: memberIds, restoredMemberJobIds, reason: input.reason, preservedHistoricalRun: true } } as any);
  return { runId: input.run.id, selectedMemberIds: memberIds, restoredMemberJobIds, finalOwners, preservedProductionDestination: input.run.stationKey, preservedHistoricalRun: true };
}

export async function returnProductionRunMembersToPrepress(input: { organizationId: string; runId: string; actorUserId: string; memberIds: string[]; reason: string }, transaction?: StaffOperationTransaction) {
  const reason = input.reason.trim();
  if (!reason) throw new ProductionRunError("PRODUCTION_RUN_RETURN_REASON_REQUIRED", "Choose or enter a reason before returning members to Prepress.", 400);
  return runMutation(transaction, async tx => {
    const [run] = await tx.select().from(productionRuns).where(and(eq(productionRuns.organizationId, input.organizationId), eq(productionRuns.id, input.runId))).limit(1);
    if (!run) throw new ProductionRunError("PRODUCTION_RUN_NOT_FOUND", "Production run was not found.", 404);
    return returnProductionRunMembersToPrepressInTransaction(tx, { ...input, run, reason });
  });
}

/** Return an entirely unproduced combined run to Prepress without deleting its
 * file, sheet-plan, member, or audit history. This is intentionally separate
 * from cancellation: a partially produced run must use recovery instead. */
export async function returnProductionRunToPrepress(input: {
  organizationId: string;
  runId: string;
  actorUserId: string;
  reason: string;
  allowCanceledRepair?: boolean;
}, transaction?: StaffOperationTransaction) {
  const reason = input.reason.trim();
  if (!reason) throw new ProductionRunError("PRODUCTION_RUN_RETURN_REASON_REQUIRED", "Choose or enter a reason before returning the run to Prepress.", 400);
  return runMutation(transaction, async tx => {
    const [run] = await tx.select().from(productionRuns).where(and(
      eq(productionRuns.organizationId, input.organizationId), eq(productionRuns.id, input.runId),
    )).limit(1);
    if (!run) throw new ProductionRunError("PRODUCTION_RUN_NOT_FOUND", "Production run was not found.", 404);
    const repairingCanceledRun = run.status === "canceled";
    if (input.allowCanceledRepair && !repairingCanceledRun) throw new ProductionRunError('PRODUCTION_RUN_NOT_CANCELED', 'Only a canceled run can have its return repaired.', 409);
    const historicalCompletedRun = run.status === "completed" || run.status === "completed_with_exceptions";
    if (!activeStatuses.includes(run.status as RunStatus) && !historicalCompletedRun && !(repairingCanceledRun && input.allowCanceledRepair)) {
      throw new ProductionRunError("PRODUCTION_RUN_NOT_RETURNABLE", "Only an unfinished production run can be returned to Prepress.", 409);
    }
    const rows = await tx.select({ member: productionRunMembers, line: orderLineItems }).from(productionRunMembers)
      .innerJoin(orderLineItems, eq(orderLineItems.id, productionRunMembers.orderLineItemId))
      .where(and(eq(productionRunMembers.organizationId, input.organizationId), eq(productionRunMembers.productionRunId, run.id)));
    if (!rows.length) throw new ProductionRunError("PRODUCTION_RUN_MEMBERS_REQUIRED", "A production run must have members.", 409);
    const progressed = rows.filter(({ member }: any) => {
      const allocated = Number(member.allocatedQuantity) || 0;
      return Number(member.successfulQuantity ?? member.completedQuantity) > 0
        || Number(member.damagedQuantity) > 0
        || Number(member.completedQuantity) > 0
        || Number(member.remainingQuantity) !== allocated
        || member.outcomeStatus !== "pending";
    });
    if (historicalCompletedRun || progressed.length) {
      return returnProductionRunMembersToPrepressInTransaction(tx, {
        organizationId: input.organizationId,
        actorUserId: input.actorUserId,
        run,
        memberIds: rows.map(({ member }: any) => member.id),
        reason,
      });
    }
    const orderIds = Array.from(new Set(rows.map(({ line }) => line.orderId)));
    const [irreversibleOrder] = await tx.select({ id: orders.id, fulfillmentStatus: orders.fulfillmentStatus }).from(orders).where(and(
      eq(orders.organizationId, input.organizationId), inArray(orders.id, orderIds), inArray(orders.fulfillmentStatus as any, ["shipped", "delivered"]),
    )).limit(1);
    if (irreversibleOrder) throw new ProductionRunError("PRODUCTION_RUN_RETURN_FULFILLMENT_CONFLICT", "A shipped or delivered order cannot be returned to Prepress.", 409, { orderId: irreversibleOrder.id });

    // Complete the full preflight before changing a member, session, or run.
    // A canceled repair may find a member already safely owned by Prepress; an
    // active run may not, because that would be conflicting ownership.
    const preflight = await Promise.all((rows as Array<any>).map(async ({ member }) => ({
      member,
      owner: await findActiveJobForLineItem(tx, { organizationId: input.organizationId, lineItemId: member.orderLineItemId }),
    })));
    const unsafeMembers = preflight.filter(({ member, owner }) => !owner
      || (!isPrepressOwnershipJob(owner) && owner.id !== member.productionJobId)
      || (!repairingCanceledRun && isPrepressOwnershipJob(owner)));
    if (unsafeMembers.length) {
      throw new ProductionRunError(
        "PRODUCTION_RUN_RETURN_OWNER_CONFLICT",
        "Every member must still be owned by this run before it can return to Prepress.",
        409,
        { members: unsafeMembers.map(({ member, owner }) => ({ memberId: member.id, productionJobId: member.productionJobId, lineItemId: member.orderLineItemId, activeOwnerJobId: owner?.id ?? null, activeOwnerStation: owner?.stationKey ?? null })) },
      );
    }
    const lineItemIds = rows.map(({ member }) => member.orderLineItemId);
    const activeSessions = await tx.select({ id: prepressSessions.id, lineItemId: prepressSessions.lineItemId })
      .from(prepressSessions)
      .where(and(eq(prepressSessions.organizationId, input.organizationId), inArray(prepressSessions.lineItemId, lineItemIds), eq(prepressSessions.status, "active")));
    const sessionCounts = new Map<string, number>();
    for (const session of activeSessions as Array<any>) sessionCounts.set(session.lineItemId, (sessionCounts.get(session.lineItemId) ?? 0) + 1);
    const duplicateSessionLineItemIds = Array.from(sessionCounts.entries()).filter(([, count]) => count > 1).map(([lineItemId]) => lineItemId);
    if (duplicateSessionLineItemIds.length) {
      throw new ProductionRunError("PRODUCTION_RUN_RETURN_DUPLICATE_PREPRESS_SESSION", "Resolve duplicate active Prepress sessions before returning this run.", 409, { lineItemIds: duplicateSessionLineItemIds });
    }

    const now = new Date();
    const restoredMemberJobIds: string[] = [];
    const finalOwners: Array<{ productionJobId: string; lineItemId: string; owner: "prepress" }> = [];
    for (const { member, line } of rows as Array<any>) {
      const owner = await findActiveJobForLineItem(tx, { organizationId: input.organizationId, lineItemId: member.orderLineItemId });
      let transition: { activeOwnerJobId: string | null; activeOwnerStationKey: string | null; activeOwnerStepKey: string | null };
      if (owner && isPrepressOwnershipJob(owner)) {
        transition = { activeOwnerJobId: owner.id, activeOwnerStationKey: owner.stationKey, activeOwnerStepKey: owner.stepKey };
      } else {
        try {
          transition = await transitionLineItemWorkflowState(tx, {
            organizationId: input.organizationId,
            lineItemId: member.orderLineItemId,
            toState: "in_prepress",
            actorUserId: input.actorUserId,
            note: `Combined run PR-${String(run.runNumber).padStart(4, "0")} returned to Prepress: ${reason}`,
            metadata: { source: "combined_run_return_to_prepress", productionRunId: run.id, productionRunMemberId: member.id, productionDestination: run.stationKey },
          });
        } catch (error: any) {
          throw new ProductionRunError("PRODUCTION_RUN_RETURN_MEMBER_BLOCKED", error?.message || "Member cannot transition to Prepress.", error?.statusCode || 409, { memberId: member.id, productionJobId: member.productionJobId, lineItemId: member.orderLineItemId });
        }
      }
      if (!transition.activeOwnerJobId || !isPrepressOwnershipJob({ stationKey: transition.activeOwnerStationKey, stepKey: transition.activeOwnerStepKey })) {
        throw new ProductionRunError("PRODUCTION_RUN_RETURN_FAILED", "Could not restore the member to canonical Prepress ownership.", 409, { lineItemId: member.orderLineItemId });
      }
      const note = `[COMBINED RUN RETURNED TO PREPRESS]\nPR-${String(run.runNumber).padStart(4, "0")} · ${reason}`;
      const [session] = await tx.select({ id: prepressSessions.id, notesText: prepressSessions.notesText }).from(prepressSessions).where(and(
        eq(prepressSessions.organizationId, input.organizationId), eq(prepressSessions.lineItemId, member.orderLineItemId), eq(prepressSessions.status, "active"),
      )).orderBy(desc(prepressSessions.updatedAt)).limit(1);
      if (session) {
        const existing = String(session.notesText || "").trim();
        await tx.update(prepressSessions).set({ lockOwnerUserId: input.actorUserId, issueFlag: true, issueType: "combined_run_returned", notesText: existing.includes(note) ? existing : [existing, note].filter(Boolean).join("\n\n"), updatedAt: now }).where(eq(prepressSessions.id, session.id));
      } else {
        await tx.insert(prepressSessions).values({ organizationId: input.organizationId, orderId: line.orderId, lineItemId: member.orderLineItemId, status: "active", startedByUserId: input.actorUserId, lockOwnerUserId: input.actorUserId, issueFlag: true, issueType: "combined_run_returned", notesText: note });
      }
      restoredMemberJobIds.push(member.productionJobId);
      finalOwners.push({ productionJobId: member.productionJobId, lineItemId: member.orderLineItemId, owner: "prepress" });
      await tx.update(productionJobs).set({
        restoredAt: now,
        restoredByUserId: input.actorUserId,
        restoreReason: `Completion reversed: returned to Prepress. ${reason}`,
        updatedAt: now,
      }).where(and(eq(productionJobs.organizationId, input.organizationId), eq(productionJobs.id, member.productionJobId)));
    }
    const [updated] = await tx.update(productionRuns).set(repairingCanceledRun
      ? { updatedAt: now }
      : { status: "canceled", canceledAt: now, canceledByUserId: input.actorUserId, cancelReason: `Returned to Prepress: ${reason}`, updatedAt: now }).where(and(
      eq(productionRuns.organizationId, input.organizationId), eq(productionRuns.id, run.id),
    )).returning();
    await tx.insert(auditLogs).values({ organizationId: input.organizationId, userId: input.actorUserId, actionType: "UPDATE", entityType: "production_run", entityId: run.id, entityName: `PR-${String(run.runNumber).padStart(4, "0")}`, description: repairingCanceledRun ? "Canceled production run return to Prepress completed" : "Entire unproduced production run returned to Prepress", oldValues: { status: run.status, startedAt: run.startedAt }, newValues: { status: updated.status, reason, restoredMemberJobIds, finalOwners, preservedProductionDestination: run.stationKey } } as any);
    stageProductionRunReservation({ organizationId: input.organizationId, runId: run.id,
      stationKey: run.stationKey, changed: restoredMemberJobIds.length > 0, origin: 'staff' });
    return { runId: run.id, alreadyReturned: repairingCanceledRun && restoredMemberJobIds.length === 0, restoredMemberJobIds, skippedMemberJobIds: [], finalOwners, preservedProductionDestination: run.stationKey, duplicateActivePrepressSessions: false, finalRunState: updated.status, canceledAt: updated.canceledAt };
  });
}

export async function completeCanceledProductionRunReturnToPrepress(input: { organizationId: string; runId: string; actorUserId: string; reason: string }, tx?: StaffOperationTransaction) {
  return returnProductionRunToPrepress({ ...input, allowCanceledRepair: true }, tx);
}

type RunTransition = { organizationId: string; runId: string; actorUserId: string; action: "release" | "start" | "pause" | "complete" | "cancel"; reason?: string | null };
export async function transitionProductionRun(input: RunTransition) {
  return withOperationalEventScope(() => db.transaction(tx => transitionProductionRunInTransaction(tx, input)), { origin: 'staff' });
}

export async function transitionProductionRunInTransaction(tx: import('../operations').StaffOperationTransaction, input: RunTransition) {
    const [run] = await tx.select().from(productionRuns).where(and(eq(productionRuns.id, input.runId), eq(productionRuns.organizationId, input.organizationId))).for("update").limit(1);
    if (!run) throw new ProductionRunError("PRODUCTION_RUN_NOT_FOUND", "Production run was not found.", 404);
    if (input.action === "cancel" && run.status === "canceled") {
      return { ...run, restoredMemberCount: 0, restoredMemberJobIds: [], alreadyRestoredMemberCount: 0, alreadyRestoredMemberJobIds: [], returnedToExistingQueueMemberCount: 0, returnedToExistingQueueMemberJobIds: [], unresolvedMemberJobIds: [], reconciliationRequired: false, memberResults: [] };
    }
    if (input.action === "complete" && (run.status === "completed" || run.status === "completed_with_exceptions")) return run;
    if (run.status === "completed" || run.status === "completed_with_exceptions" || run.status === "canceled") throw new ProductionRunError("PRODUCTION_RUN_TERMINAL", "Completed or canceled production runs cannot be changed.", 409);
    if (input.action === "cancel" && (run.status === "in_production" || run.status === "partially_completed" || run.startedAt)) {
      throw new ProductionRunError("PRODUCTION_RUN_CANCEL_RECOVERY_REQUIRED", "Started production runs must use the partial-recovery workflow; cancellation cannot reset completed or remaining quantities.", 409);
    }
    if (input.action === "release" || input.action === "start") {
      const members = await tx.select({ orderId: productionJobs.orderId, lineItemId: productionRunMembers.orderLineItemId }).from(productionRunMembers)
        .innerJoin(productionJobs, and(eq(productionJobs.id, productionRunMembers.productionJobId), eq(productionJobs.organizationId, input.organizationId)))
        .where(and(eq(productionRunMembers.organizationId, input.organizationId), eq(productionRunMembers.productionRunId, run.id)));
      await lockWorkflowLines(tx, input.organizationId, members.map(member => member.lineItemId));
      for (const member of members) await assertPhysicalProductionProofGate(tx, { organizationId: input.organizationId, lineItemId: member.lineItemId, stationKey: run.stationKey });
      for (const orderId of Array.from(new Set(members.map(member => member.orderId)))) {
        if (orderId) await assertProductionCredit(tx, { organizationId: input.organizationId, orderId, stationKey: run.stationKey });
      }
    }
    if (input.action === "start" && run.status === "in_production" && run.startedAt) return run;
    const now = new Date();
    const next: Partial<typeof productionRuns.$inferInsert> = input.action === "release"
      ? { status: "ready_for_production", releasedAt: now }
      : input.action === "start"
        ? { status: "in_production", startedAt: run.startedAt ?? now }
        : input.action === "pause"
          ? { status: "ready_for_production" }
          : input.action === "cancel"
            ? { status: "canceled", canceledAt: now, canceledByUserId: input.actorUserId, cancelReason: input.reason?.trim() || null }
            : { status: "completed", completedAt: now };
    if (input.action === "release") {
      if (run.status !== "draft") throw new ProductionRunError("PRODUCTION_RUN_NOT_RELEASABLE", "Only draft production runs can be released.", 409);
      const activeFileCount = await countActiveProductionRunFiles(tx, { organizationId: input.organizationId, runId: run.id });
      if (run.productionFileStrategy !== "rip_managed" && activeFileCount <= 0) {
        throw new ProductionRunError("PRODUCTION_RUN_FILE_REQUIRED", "Nested production file required before release.", 409);
      }
    }
    if (input.action === "complete") {
      if (run.status !== "in_production") throw new ProductionRunError("PRODUCTION_RUN_NOT_STARTED", "Start the production run from the production board before completing it.", 409);
      const activeFileCount = await countActiveProductionRunFiles(tx, { organizationId: input.organizationId, runId: run.id });
      if (run.productionFileStrategy !== "rip_managed" && activeFileCount <= 0) {
        throw new ProductionRunError("PRODUCTION_RUN_FILE_REQUIRED", "Upload or replace the nested final production file before completing this run.", 409);
      }
      const members = await tx.select().from(productionRunMembers).where(and(eq(productionRunMembers.productionRunId, run.id), eq(productionRunMembers.organizationId, input.organizationId)));
      if (!members.length) throw new ProductionRunError("PRODUCTION_RUN_MEMBERS_REQUIRED", "A production run must have members.");
      return recordProductionRunOutcomeInTransaction(tx, {
        organizationId: input.organizationId,
        runId: run.id,
        actorUserId: input.actorUserId,
        idempotencyKey: `complete-as-planned:${run.id}`,
        members: buildPlannedProductionRunOutcomeMembers(members, input.reason),
      });
    }
    const [updated] = await tx.update(productionRuns).set({ ...next, updatedAt: now }).where(and(eq(productionRuns.id, run.id), eq(productionRuns.organizationId, input.organizationId))).returning();
    const reconciliation = input.action === "cancel"
      ? await restoreCanceledPrepressRunMembersInTransaction(tx, { organizationId: input.organizationId, run: updated, actorUserId: input.actorUserId })
      : null;
    if (reconciliation?.unresolvedMemberJobIds.length) {
      throw new ProductionRunError(
        "PRODUCTION_RUN_RESTORE_REQUIRED",
        `Cancellation could not safely restore member jobs: ${reconciliation.unresolvedMemberJobIds.join(", ")}. No changes were applied.`,
        409,
      );
    }
    if (input.action === "start") {
      if (run.status !== "ready_for_production") throw new ProductionRunError("PRODUCTION_RUN_NOT_STARTABLE", "Only a ready or paused production run can be started.", 409);
      const members = await tx.select({ productionJobId: productionRunMembers.productionJobId }).from(productionRunMembers).where(and(
        eq(productionRunMembers.organizationId, input.organizationId),
        eq(productionRunMembers.productionRunId, run.id),
      ));
      if (!members.length) throw new ProductionRunError("PRODUCTION_RUN_MEMBERS_REQUIRED", "A production run must have members.", 409);
      const jobIds = members.map((member) => member.productionJobId);
      const jobs = await tx.select({ id: productionJobs.id, assignedPrinterId: productionJobs.assignedPrinterId, assignedPrinterName: productionJobs.assignedPrinterName }).from(productionJobs).where(and(
        eq(productionJobs.organizationId, input.organizationId), inArray(productionJobs.id, jobIds),
      ));
      if ((run.stationKey === "flatbed" || run.stationKey === "roll") && !jobs.some((job) => job.assignedPrinterId || job.assignedPrinterName)) {
        throw new ProductionRunError("PRODUCTION_RUN_MACHINE_REQUIRED", "Assign a compatible machine before starting this production run.", 409);
      }
      await tx.update(productionJobs).set({ status: "in_progress", startedAt: run.startedAt ?? now, updatedAt: now }).where(and(
        eq(productionJobs.organizationId, input.organizationId), inArray(productionJobs.id, jobIds),
      ));
    }
    if (input.action === "pause") {
      if (run.status !== "in_production" || !run.startedAt) throw new ProductionRunError("PRODUCTION_RUN_NOT_PAUSABLE", "Only a valid started production run can be paused.", 409);
      const members = await tx.select({ productionJobId: productionRunMembers.productionJobId }).from(productionRunMembers).where(and(
        eq(productionRunMembers.organizationId, input.organizationId), eq(productionRunMembers.productionRunId, run.id),
      ));
      if (members.length) await tx.update(productionJobs).set({ status: "paused", updatedAt: now }).where(and(
        eq(productionJobs.organizationId, input.organizationId), inArray(productionJobs.id, members.map((member) => member.productionJobId)),
      ));
    }
    await tx.insert(auditLogs).values({
      organizationId: input.organizationId,
      userId: input.actorUserId,
      actionType: "UPDATE",
      entityType: "production_run",
      entityId: run.id,
      entityName: `PR-${String(run.runNumber).padStart(4, "0")}`,
      description: `Production run ${input.action}`,
      oldValues: { status: run.status },
      newValues: { status: updated.status, reason: input.reason ?? null, ...(reconciliation ?? {}) },
    } as any);
    stageProductionRunReservation({ organizationId: input.organizationId, runId: run.id,
      stationKey: run.stationKey,
      changed: ACTIVE_PRODUCTION_RUN_STATUSES.includes(run.status as any) !== ACTIVE_PRODUCTION_RUN_STATUSES.includes(updated.status as any),
      origin: 'staff' });
    return reconciliation ? { ...updated, ...reconciliation } : updated;
}
