import type { OrderDeadlineState } from "@shared/orderDeadline";
import { createElement } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { ToastAction, type ToastActionElement } from "@/components/ui/toast";
import { useToast } from "@/hooks/use-toast";
import { buildProofingLineItemPath, PROOF_APPROVAL_REQUIRED_ROUTING_REASON } from "@/lib/proofingNavigation";
import type { ProductionRunSheetProgressSnapshot, ProductionRunSheetProgressSummary } from "@shared/productionRunSheetProgress";

export type ProductionConfig = {
  enabledViews: string[];
  defaultView: string;
  finishingMode?: "integrated_with_print" | "dedicated_finishing_queue";
  printerOptionsByStation?: Record<string, string[]>;
};

export type ProductionAlertType =
  | "color_match"
  | "pms_match"
  | "customer_specific"
  | "machine_setting"
  | "finishing_instruction"
  | "registration_instruction"
  | "general_warning";

export type ProductionAlertSeverity = "info" | "warning" | "critical";
export type ProductionAlertStation = "prepress" | "roll" | "flatbed" | "fulfillment" | "all";
export type ProductionAlertStatus = "active" | "acknowledged" | "resolved" | "cancelled" | "archived";

export type ProductionAlertSummary = {
  id: string;
  orderId: string;
  orderLineItemId: string | null;
  productionJobId: string | null;
  title: string;
  message: string | null;
  alertType: ProductionAlertType;
  severity: ProductionAlertSeverity;
  visibleStations: ProductionAlertStation[];
  status: ProductionAlertStatus;
  createdByUserId: string | null;
  createdAt: string | null;
  acknowledgedByUserId: string | null;
  acknowledgedAt: string | null;
  resolvedByUserId: string | null;
  resolvedAt: string | null;
  metadata?: Record<string, unknown> | null;
  updatedAt?: string | null;
};

export type ProductionAlertPreset = {
  id: string;
  name: string;
  title: string;
  message: string | null;
  alertType: ProductionAlertType;
  severity: ProductionAlertSeverity;
  visibleStations: ProductionAlertStation[];
  isActive: boolean;
  sortOrder: number;
  createdByUserId: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  metadata?: Record<string, unknown> | null;
};

export type ProductionDisplayOptionRow = {
  groupLabel?: string | null;
  optionLabel: string;
  selectedLabel: string;
  isDefault?: boolean;
};

export type ProductionTimerSummary = {
  isRunning: boolean;
  runningSince: string | null;
  currentSeconds: number;
};

export type ProductionOrderLineItemSummary = {
  id: string;
  lineNumber?: number | null;
  description: string;
  quantity: number;
  width: string | null;
  height: string | null;
  materialId: string | null;
  materialName: string | null;
  productType: string;
  status: string;
  productionNotes?: string | null; // Line-item production/finish notes
  optionSelectionsJson?: any; // PBV2 options (lamination, etc.)
  pbv2SnapshotJson?: any;
  specsJson?: any;
  optionRows?: ProductionDisplayOptionRow[];
  selectedOptions?: Array<{ // Legacy options format
    optionId: string;
    optionName: string;
    value: string | number | boolean;
    note?: string;
    setupCost: number;
    calculatedCost: number;
  }>;
};

export type ProductionOrderArtworkSummary = {
  id: string;
  orderLineItemId: string | null;
  fileName: string;
  fileUrl: string;
  thumbKey: string | null;
  previewKey: string | null;
  thumbUrl?: string | null;
  previewUrl?: string | null;
  thumbnailUrl: string | null;
  side: string;
  isPrimary: boolean;
  thumbStatus: string | null;
  thumbError?: string | null;
  mimeType: string | null;
  sizeBytes: number | null;
  fileRecordId?: string | null;
  productionQuantity?: number | null;
  productionGroupId?: string | null;
  allocatedQuantity?: number | null;
  sameAsFront?: boolean;
};

export type ProductionFileSummary = {
  id: string;
  status?: "active" | "superseded" | "retired";
  lineItemId: string;
  fileRecordId: string | null;
  fileName: string;
  role: "final";
  tag: string | null;
  productionQuantity?: number | null;
  productionGroupId?: string | null;
  allocatedQuantity?: number | null;
  mimeType: string | null;
  sizeBytes: number | null;
  thumbnailUrl: string | null;
  previewUrl: string | null;
  downloadUrl: string;
  openUrl: string;
  previewAvailabilityStatus?: "available" | "pending" | "missing" | "failed" | null;
  createdAt: string;
};

export type ProductionJobListItem = {
  kind?: "production_job" | "production_run";
  id: string;
  lineNumber?: number | null;
  // Effective production due date. A future/tenant line-level due date takes
  // precedence over the order date in overview planning views.
  lineItemDueDate?: string | null;
  dueDate?: string | null;
  deadlineJson?:OrderDeadlineState|null;
  view: string;
  stationKey?: string | null;
  stepKey?: string | null;
  routingReason?: string | null;
  routingSource?: string | null;
  idempotencyNote?: string | null;
  lineItemId?: string | null;
  status: "queued" | "in_progress" | "paused" | "done";
  returnToPrepressEligible?: boolean;
  returnToPrepressBlockedReason?: string | null;
  startedAt: string | null;
  completedAt: string | null;
  completedByUserId?: string | null;
  previousStatus?: string | null;
  previousStation?: string | null;
  previousStationLabel?: string | null;
  restoreUntil?: string | null;
  restoredAt?: string | null;
  restoredByUserId?: string | null;
  restoreReason?: string | null;
  undoAllowed?: boolean;
  totalSeconds: number;
  timer: ProductionTimerSummary;
  reprintCount: number;
  // LIVE LINE ITEM FIELDS (top-level, synced from current line item state)
  qty?: number; // Current quantity from line item
  standaloneProductionCompletedQuantity?: number;
  jobDescription?: string; // Line item description or fallback
  size?: string; // Formatted "W × H" or "—"
  sides?: string; // "Single", "Double", or "—" (parsed from selectedOptions)
  productionSpecs?: {
    orderedQuantity: number;
    widthIn: number | null;
    heightIn: number | null;
    printSides: "Single-sided" | "Double-sided" | "Unknown";
    material: string;
    optionRows: ProductionDisplayOptionRow[];
    finishingRequirements: string[];
  };
  productionLayout?: {
    sheetWidthIn: number;
    sheetHeightIn: number;
    piecesPerSheet: number;
    sheetsToPrint: number;
    printPasses: number;
    orientation: "normal" | "rotated" | "mixed";
  } | null;
  media?: string; // Material name or "—"
  mediaLabel?: string; // Alias for media (legacy)
  optionRows?: ProductionDisplayOptionRow[];
  finishingRequirements?: string[];
  productionAlerts?: ProductionAlertSummary[];
  lamination?: {
    label: string;
    source: "option" | "none";
  };
  finishingMode?: "integrated_with_print" | "dedicated_finishing_queue";
  printerOptions?: string[];
  assignedPrinterId?: string | null;
  assignedPrinterName?: string | null;
  assignedPrinterByUserId?: string | null;
  assignedPrinterAt?: string | null;
  // Explicit preview URLs for fast Overview thumbnails
  frontPreviewUrl?: string;
  backPreviewUrl?: string;
  frontFileUrl?: string;
  backFileUrl?: string;
  // Artwork at job level (for Production Overview)
  artwork?: ProductionOrderArtworkSummary[];
  // Canonical final prepress output for the selected production line item.
  productionFiles?: ProductionFileSummary[];
  notes?: Array<{ id: string; text: string; createdAt: string; actorUserId?: string | null; edited?: boolean }>;
  // Production ticket fields (top-level, populated by job detail endpoint)
  contactName?: string | null;
  assignedTo?: string | null;
  internalNotes?: string | null;
  productionNotes?: string | null;
  poNumber?: string | null;
  fulfillment?: string | null;
  orderNumber?: string;
  displayNumber?: string | null;
  numberCore?: number | null;
  order: {
    id: string;    customerId: string;    orderNumber: string;
    displayNumber?: string | null;
    numberCore?: number | null;
    customerName: string;
    contactName?: string | null;
    internalNotes?: string | null;
    poNumber?: string | null;
    fulfillment?: string | null;
    dueDate: string | null;
  deadlineJson?:OrderDeadlineState|null;
    priority: string;
    fulfillmentStatus?: string | null;
    routingTarget?: string | null;
    lineItems?: {
      count: number;
      totalQuantity: number;
      primary: ProductionOrderLineItemSummary | null;
      items: ProductionOrderLineItemSummary[];
    };
    artwork?: ProductionOrderArtworkSummary[];
    productionFiles?: ProductionFileSummary[];
    sides?: number | null; // Legacy: artwork-based count
  };
  createdAt: string;
  updatedAt: string;
};

export type ProductionRunMemberSummary = {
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
  outcomeStatus: "pending" | "completed" | "partially_completed" | "failed" | "requires_reprint" | "return_to_prepress" | "cancelled" | "hold_for_review";
  recoveryDisposition: "none" | "return_to_prepress" | "return_to_production_queue" | "requires_reprint" | "hold_for_review" | "cancel_remaining" | null;
  operatorNote: string | null;
  outcomeSegments: Array<Record<string, unknown>>;
  previouslyCompletedQuantity: number;
  remainingAfterRun: number;
  currentWorkflowOwner?: string | null;
  currentWorkflowStation?: string | null;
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
  previewAvailabilityStatus?: "available" | "pending" | "missing" | "failed" | null;
  downloadUrl: string;
  openUrl: string;
  uploadedByUserId: string | null;
  uploadedByName: string | null;
  createdAt: string;
  localBridge: {
    status: "none" | "pending" | "claimed" | "succeeded" | "failed" | "canceled";
    unsafeToRetire: boolean;
    jobCount: number;
    lastError: string | null;
    updatedAt: string | null;
  };
  supersedesFileId: string | null;
};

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
  productionFileStrategy: "rip_managed" | "staff_prepared";
  status: "queued" | "in_progress" | "done";
  runStatus: "draft" | "ready_for_production" | "in_production" | "partially_completed" | "completed" | "completed_with_exceptions" | "canceled";
  startedAt: string | null;
  lifecycleState: "ready" | "in_progress" | "paused" | "results_complete";
  nextAction: string;
  plannedSheetCount: number | null;
  nominalPiecesPerSheet: number | null;
  sheetWidth: string | null;
  sheetHeight: string | null;
  sheetPlanInputSnapshot?: Record<string, unknown> | null;
  calculatedSheetPlanSnapshot?: Record<string, unknown> | null;
  effectiveSheetPlanSnapshot?: Record<string, unknown> | null;
  sheetProgressSnapshot?: ProductionRunSheetProgressSnapshot | null;
  sheetProgressSummary?: ProductionRunSheetProgressSummary | null;
  sheetPlanOverrideReason?: string | null;
  sheetPlanOverrideByUserId?: string | null;
  sheetPlanOverrideAt?: string | null;
  sheetPlanCalculatorVersion?: string | null;
  notes: string | null;
  memberCount: number;
  totalAllocatedQuantity: number;
  fileCount: number;
  replacementRequired: boolean;
  files: ProductionRunFileSummary[];
  members: ProductionRunMemberSummary[];
  createdAt: string;
  updatedAt: string;
};

export type CanceledProductionRunReconciliationMemberResult = {
  productionRunMemberId: string;
  productionJobId: string;
  orderLineItemId: string;
  action: "restored" | "already_restored" | "skipped";
  reason: string;
  finalWorkflowOwner: string | null;
  productionDestination: string;
  activePrepressSessionCount: number;
  duplicateActivePrepressSession: boolean;
};

export type CanceledProductionRunReconciliationResult = {
  restoredMemberCount: number;
  restoredMemberJobIds: string[];
  alreadyRestoredMemberCount: number;
  alreadyRestoredMemberJobIds: string[];
  returnedToExistingQueueMemberCount: number;
  returnedToExistingQueueMemberJobIds: string[];
  unresolvedMemberJobIds: string[];
  reconciliationRequired: boolean;
  memberResults: CanceledProductionRunReconciliationMemberResult[];
};

export type ProductionRunFilesResponse = {
  files: ProductionRunFileSummary[];
  activeCount: number;
  replacementRequired: boolean;
};

export type RecentlyCompletedProductionJob = {
  id: string;
  orderId: string;
  lineItemId: string | null;
  orderNumber: string;
  customerName: string;
  itemName: string;
  productName: string | null;
  lineItemSequence: number | null;
  dimensions: string | null;
  mediaName: string | null;
  totalQuantity: number | null;
  artworkCount: number;
  artworkQuantityMode: "one_each_per_file" | "same_quantity_each" | "unspecified";
  artworkSummary: string;
  allocationIssue: string | null;
  artwork: Array<{
    id: string;
    fileRecordId: string | null;
    fileName: string;
    mimeType: string | null;
    thumbnailUrl: string | null;
    previewUrl: string | null;
    previewStatus: "available" | "pending" | "missing" | "failed";
    previewReason: string | null;
    side: string;
    isPrimary: boolean;
    sourceKind: "line_item_artwork" | "line_item_asset" | "line_item_file";
    allocatedQuantity: number | null;
  }>;
  stationKey: string;
  stationLabel: string;
  previousStatus: string | null;
  previousStation: string | null;
  previousStationLabel: string;
  restoreStatusLabel: string;
  completedAt: string | null;
  completedByUserId: string | null;
  completedBy: string | null;
  restoreUntil: string | null;
  restoredAt: string | null;
  restoreReason: string | null;
  productionRunId?: string | null;
  productionRunDisplayNumber?: string | null;
  productionRunStatus?: string | null;
  legacyRecoveryAction?: "reopen_combined_run" | "reopen_production" | "unavailable" | null;
  undoAllowed: boolean;
  undoUnavailableReason: string | null;
};

export type ProductionEvent = {
  id: string;
  type:
    | "timer_started"
    | "timer_stopped"
    | "note"
    | "reprint_incremented"
    | "media_used_set"
    | "intake"
    | "routing_override"
    | "ticket_printed"
    | "printer_assigned"
    | "production_alert_acknowledged";
  payload: any;
  actorUserId?: string | null;
  createdAt: string;
};

export type ProductionOtherJobInOrder = {
  id: string;
  jobId: string;
  lineItemId: string | null;
  stationKey: string | null;
  stepKey: string | null;
  status: "queued" | "in_progress" | "done" | (string & {});
  qty: number;
  size: string;
  sides: string;
  media: string;
  jobDescription: string;
  dueDate: string | null;
  deadlineJson?:OrderDeadlineState|null;
  createdAt: string;
};

export type ProductionJobDetail = Omit<ProductionJobListItem, "view"> & {
  events: ProductionEvent[];
  otherJobsInOrder?: ProductionOtherJobInOrder[];
};

export function useProductionConfig() {
  return useQuery<ProductionConfig>({
    queryKey: ["/api/production/config"],
    queryFn: async () => {
      const res = await fetch("/api/production/config", { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch production config");
      const json = await res.json();
      return json.data;
    },
  });
}

export function useProductionJobs(
  filters?: {
    status?: string;
    view?: string;
    station?: string;
    orderId?: string;
    search?: string;
    sortBy?: string;
    sortDirection?: string;
    productionOnly?: boolean;
  },
  options?: { enabled?: boolean }
) {
  const query = useQuery<{ jobs: ProductionJobListItem[]; stationIssues: { jobId: string; reason: string }[] }>({
    queryKey: ["/api/production/jobs", filters, "station-population-v1"],
    queryFn: async () => {
      const params = new URLSearchParams();
      if (filters?.status) params.set("status", filters.status);
      if (filters?.station) params.set("station", filters.station);
      else if (filters?.view) params.set("view", filters.view);
      if (filters?.orderId) params.set("orderId", filters.orderId);
      if (filters?.search?.trim()) params.set("search", filters.search.trim());
      if (filters?.sortBy) params.set("sortBy", filters.sortBy);
      if (filters?.sortDirection) params.set("sortDirection", filters.sortDirection);
      if (filters?.productionOnly) params.set("productionOnly", "true");
      const url = `/api/production/jobs${params.toString() ? `?${params.toString()}` : ""}`;
      const res = await fetch(url, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch production jobs");
      const json = await res.json();
      return { jobs: json.data || [], stationIssues: json.stationIssues ?? [] };
    },
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    enabled: options?.enabled !== false,
  });
  return { ...query, data: query.data?.jobs, stationIssues: query.data?.stationIssues ?? [] };
}

export function useProductionJob(jobId: string | undefined) {
  return useQuery<ProductionJobDetail>({
    queryKey: ["/api/production/jobs", jobId],
    queryFn: async () => {
      if (!jobId) throw new Error("jobId required");
      const res = await fetch(`/api/production/jobs/${jobId}`, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch production job");
      const json = await res.json();
      return json.data;
    },
    enabled: !!jobId,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
}

export function useProductionRuns(
  filters?: { status?: string; view?: string; station?: string; orderId?: string },
  options?: { enabled?: boolean },
) {
  return useQuery<ProductionRunListItem[]>({
    queryKey: ["/api/production/runs", filters],
    queryFn: async () => {
      const params = new URLSearchParams();
      if (filters?.status) params.set("status", filters.status);
      if (filters?.station) params.set("station", filters.station);
      else if (filters?.view) params.set("view", filters.view);
      if (filters?.orderId) params.set("orderId", filters.orderId);
      const res = await fetch(`/api/production/runs${params.toString() ? `?${params.toString()}` : ""}`, { credentials: "include" });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) throw new Error(json?.message || "Failed to fetch production runs");
      return json.data || [];
    },
    enabled: options?.enabled !== false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
}

export function useCreateProductionRun() {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (args: {
      orderId?: string | null;
      stationKey: string;
      members: Array<{ productionJobId: string; allocatedQuantity?: number }>;
      plannedSheetCount?: number | null;
      nominalPiecesPerSheet?: number | null;
      sheetWidth?: number | null;
      sheetHeight?: number | null;
      productionFileStrategy?: "rip_managed" | "staff_prepared";
      notes?: string | null;
      compatibilityOverrideReason?: string | null;
      sheetPlan?: import("@shared/combinedRunSheetPlan").CombinedRunSheetPlanSubmission | null;
    }) => {
      const res = await fetch("/api/production/runs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(args),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) {
        const error = Object.assign(new Error(json?.message || json?.error || "Failed to create production run"), {
          code: json?.code,
          details: json?.details ?? null,
        });
        throw error;
      }
      return json.data;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["/api/production/jobs"] });
      qc.invalidateQueries({ queryKey: ["/api/production/runs"] });
      qc.invalidateQueries({ queryKey: ["/api/operational-summary"] });
      toast({ title: "Production run created" });
    },
    onError: (e: Error) => {
      toast({ title: "Run creation failed", description: e.message, variant: "destructive" });
    },
  });
}

export function useCreatePrepressProductionRun() {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (args: {
      orderId?: string | null;
      stationKey: string;
      members: Array<{ lineItemId: string; allocatedQuantity?: number }>;
      plannedSheetCount?: number | null;
      nominalPiecesPerSheet?: number | null;
      sheetWidth?: number | null;
      sheetHeight?: number | null;
      productionFileStrategy?: "rip_managed" | "staff_prepared";
      notes?: string | null;
      compatibilityOverrideReason?: string | null;
      sheetPlan?: import("@shared/combinedRunSheetPlan").CombinedRunSheetPlanSubmission | null;
    }) => {
      const res = await fetch("/api/production/runs/prepress", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(args),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) {
        const error = Object.assign(new Error(json?.message || json?.error || "Failed to create production run"), {
          code: json?.code,
          details: json?.details ?? null,
        });
        throw error;
      }
      return json.data;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["/api/prepress/queue"] });
      qc.invalidateQueries({ queryKey: ["/api/production/jobs"] });
      qc.invalidateQueries({ queryKey: ["/api/production/runs"] });
      qc.invalidateQueries({ queryKey: ["/api/operational-summary"] });
      toast({ title: "Combined production run created" });
    },
    onError: (e: Error) => {
      toast({ title: "Run creation failed", description: e.message, variant: "destructive" });
    },
  });
}

export function useRecordProductionRunOutcome() {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (args: {
      runId: string;
      idempotencyKey?: string | null;
      members: Array<{
        memberId: string;
        successfulQuantity: number;
        damagedQuantity?: number;
        remainingQuantity?: number;
        outcomeStatus?: ProductionRunMemberSummary["outcomeStatus"];
        recoveryDisposition?: ProductionRunMemberSummary["recoveryDisposition"];
        operatorNote?: string | null;
        segments?: Array<Record<string, unknown>>;
      }>;
    }) => {
      const res = await fetch(`/api/production/runs/${args.runId}/outcomes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ idempotencyKey: args.idempotencyKey, members: args.members }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) throw new Error(json?.message || json?.error || "Failed to record production run outcome");
      return json.data;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["/api/production/jobs"] });
      qc.invalidateQueries({ queryKey: ["/api/production/runs"] });
      qc.invalidateQueries({ queryKey: ["/api/operational-summary"] });
      toast({ title: "Run results recorded" });
    },
    onError: (e: Error) => {
      toast({ title: "Run results failed", description: e.message, variant: "destructive" });
    },
  });
}

export function useRecordProductionRunSheetProgress() {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (args: {
      runId: string;
      idempotencyKey?: string | null;
      sheetProgressSnapshot: ProductionRunSheetProgressSnapshot;
    }) => {
      const res = await fetch(`/api/production/runs/${args.runId}/sheet-progress`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ idempotencyKey: args.idempotencyKey, sheetProgressSnapshot: args.sheetProgressSnapshot }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) throw new Error(json?.message || json?.error || "Failed to record sheet progress");
      return json.data;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["/api/production/jobs"] });
      qc.invalidateQueries({ queryKey: ["/api/production/runs"] });
      qc.invalidateQueries({ queryKey: ["/api/operational-summary"] });
      toast({ title: "Sheet progress recorded" });
    },
    onError: (e: Error) => {
      toast({ title: "Sheet progress failed", description: e.message, variant: "destructive" });
    },
  });
}

export function useProductionRunFiles(runId: string | undefined, includeHistory = true) {
  return useQuery<ProductionRunFilesResponse>({
    queryKey: ["/api/production/runs", runId, "files", { includeHistory }],
    queryFn: async () => {
      if (!runId) throw new Error("runId required");
      const params = new URLSearchParams();
      if (includeHistory) params.set("includeHistory", "true");
      const res = await fetch(`/api/production/runs/${runId}/files${params.toString() ? `?${params.toString()}` : ""}`, { credentials: "include" });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) throw new Error(json?.message || json?.error || "Failed to load production run files");
      return json.data;
    },
    enabled: !!runId,
    staleTime: 15_000,
    refetchOnWindowFocus: false,
  });
}

function productionRunFileMutationOptions(qc: ReturnType<typeof useQueryClient>, toast: ReturnType<typeof useToast>["toast"], title: string) {
  return {
    onSuccess: (_data: unknown, args: { runId: string }) => {
      qc.invalidateQueries({ queryKey: ["/api/production/runs"] });
      qc.invalidateQueries({ queryKey: ["/api/production/jobs"] });
      qc.invalidateQueries({ queryKey: ["/api/production/runs", args.runId, "files"] });
      toast({ title });
    },
    onError: (e: Error) => {
      toast({ title: "Production run file update failed", description: e.message, variant: "destructive" });
    },
  };
}

export function useUploadProductionRunFile() {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (args: { runId: string; file: File }) => {
      const form = new FormData();
      form.append("file", args.file);
      const res = await fetch(`/api/production/runs/${args.runId}/files/upload`, { method: "POST", credentials: "include", body: form });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) throw new Error(json?.message || json?.error || "Failed to upload production run file");
      return json.data;
    },
    ...productionRunFileMutationOptions(qc, toast, "Shared production file uploaded"),
  });
}

export function useReplaceProductionRunFile() {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (args: { runId: string; fileId: string; file: File }) => {
      const form = new FormData();
      form.append("file", args.file);
      const res = await fetch(`/api/production/runs/${args.runId}/files/${args.fileId}/replace`, { method: "POST", credentials: "include", body: form });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) throw new Error(json?.message || json?.error || "Failed to replace production run file");
      return json.data;
    },
    ...productionRunFileMutationOptions(qc, toast, "Shared production file replaced"),
  });
}

export function useRetireProductionRunFile() {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (args: { runId: string; fileId: string; reason?: string | null }) => {
      const res = await fetch(`/api/production/runs/${args.runId}/files/${args.fileId}/retire`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ reason: args.reason ?? null }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) throw new Error(json?.message || json?.error || "Failed to retire production run file");
      return json.data;
    },
    ...productionRunFileMutationOptions(qc, toast, "Shared production file retired"),
  });
}

export function useTransitionProductionRun() {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (args: { runId: string; action: "release" | "start" | "pause" | "complete" | "cancel"; reason?: string | null }) => {
      const res = await fetch(`/api/production/runs/${args.runId}/transition`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ action: args.action, reason: args.reason ?? null }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) throw new Error(json?.message || json?.error || "Failed to update production run");
      return json.data;
    },
    onSuccess: (data, args) => {
      qc.invalidateQueries({ queryKey: ["/api/production/jobs"] });
      qc.invalidateQueries({ queryKey: ["/api/production/runs"] });
      qc.invalidateQueries({ queryKey: ["/api/prepress/queue"] });
      qc.invalidateQueries({ queryKey: ["/api/operational-summary"] });
      const restoredMemberCount = Number((data as any)?.restoredMemberCount) || 0;
      const unresolvedMemberJobIds = Array.isArray((data as any)?.unresolvedMemberJobIds) ? (data as any).unresolvedMemberJobIds : [];
      toast({
        title: args.action === "cancel" ? "Combined Run canceled" : args.action === "pause" ? "Production run paused" : args.action === "complete" ? "Production run completed" : "Production run updated",
        description: args.action === "cancel"
          ? unresolvedMemberJobIds.length > 0
            ? `${restoredMemberCount} unfinished ${restoredMemberCount === 1 ? "job was" : "jobs were"} returned to Prepress. Recovery required for: ${unresolvedMemberJobIds.join(", ")}.`
            : `${restoredMemberCount} unfinished ${restoredMemberCount === 1 ? "job was" : "jobs were"} returned to Prepress.`
          : undefined,
      });
    },
    onError: (e: Error) => {
      toast({ title: "Run update failed", description: e.message, variant: "destructive" });
    },
  });
}

export function useReturnProductionRunToPrepress() {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (args: { runId: string; reason: string }) => {
      const res = await fetch(`/api/production/runs/${args.runId}/return-to-prepress`, {
        method: "POST", headers: { "Content-Type": "application/json" }, credentials: "include", body: JSON.stringify(args),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) {
        const error = Object.assign(new Error(json?.message || json?.error || "Unable to return the run to Prepress"), { code: json?.code ?? null, details: json?.details ?? null });
        throw error;
      }
      return json.data as { restoredMemberJobIds: string[]; preservedProductionDestination: string; alreadyReturned: boolean; finalOwners?: Array<{ productionJobId: string; lineItemId: string; owner: string }> };
    },
    onSuccess: (data) => {
      invalidateProduction(qc);
      qc.invalidateQueries({ queryKey: ["/api/production/runs"] });
      qc.invalidateQueries({ queryKey: ["/api/prepress/queue"] });
      qc.invalidateQueries({ queryKey: ["/api/fulfillment"] });
      qc.invalidateQueries({ queryKey: ["/api/orders"] });
      qc.invalidateQueries({ queryKey: ["/api/operational-summary"] });
      toast({ title: "Run returned to Prepress", description: data.alreadyReturned ? "The run was already returned safely." : `${data.restoredMemberJobIds.length} member jobs were returned to Prepress.` });
    },
    onError: (error: Error) => toast({ title: "Return to Prepress failed", description: error.message, variant: "destructive" }),
  });
}

export function useReturnProductionRunMembersToPrepress() {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (args: { runId: string; memberIds: string[]; reason: string }) => {
      const res = await fetch(`/api/production/runs/${args.runId}/return-selected-to-prepress`, {
        method: "POST", headers: { "Content-Type": "application/json" }, credentials: "include", body: JSON.stringify(args),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) throw Object.assign(new Error(json?.message || json?.error || "Unable to return selected members to Prepress"), { code: json?.code ?? null, details: json?.details ?? null });
      return json.data as { restoredMemberJobIds: string[]; selectedMemberIds: string[]; preservedHistoricalRun: boolean };
    },
    onSuccess: (data) => {
      invalidateProduction(qc);
      qc.invalidateQueries({ queryKey: ["/api/production/runs"] });
      qc.invalidateQueries({ queryKey: ["/api/prepress/queue"] });
      qc.invalidateQueries({ queryKey: ["/api/orders"] });
      qc.invalidateQueries({ queryKey: ["/api/fulfillment"] });
      toast({ title: "Selected members returned to Prepress", description: `${data.restoredMemberJobIds.length} ${data.restoredMemberJobIds.length === 1 ? "member was" : "members were"} reopened.` });
    },
    onError: (error: Error) => toast({ title: "Return to Prepress failed", description: error.message, variant: "destructive" }),
  });
}

export function useCompleteProductionRunReturnToPrepress() {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (args: { runId: string; reason?: string }) => {
      const res = await fetch(`/api/production/runs/${args.runId}/complete-return-to-prepress`, {
        method: "POST", headers: { "Content-Type": "application/json" }, credentials: "include", body: JSON.stringify({ reason: args.reason || "Complete previously failed return to Prepress" }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) throw Object.assign(new Error(json?.message || json?.error || "Unable to complete the return to Prepress"), { code: json?.code ?? null, details: json?.details ?? null });
      return json.data as { restoredMemberJobIds: string[]; finalOwners: Array<{ productionJobId: string; lineItemId: string; owner: string }>; alreadyReturned: boolean };
    },
    onSuccess: (data) => {
      invalidateProduction(qc);
      qc.invalidateQueries({ queryKey: ["/api/production/runs"] });
      qc.invalidateQueries({ queryKey: ["/api/prepress/queue"] });
      qc.invalidateQueries({ queryKey: ["/api/fulfillment"] });
      toast({ title: "Return to Prepress completed", description: data.alreadyReturned ? "All members were already restored safely." : `${data.restoredMemberJobIds.length} member jobs were restored to Prepress.` });
    },
    onError: (error: Error) => toast({ title: "Complete return failed", description: error.message, variant: "destructive" }),
  });
}

export function useReopenCompletedProductionRun() {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (args: { runId: string; reason: string }) => {
      const res = await fetch(`/api/production/runs/${args.runId}/reopen-completed`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(args),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) throw new Error(json?.message || json?.error || "Failed to reopen completed production run");
      return json.data;
    },
    onSuccess: () => {
      invalidateProduction(qc);
      qc.invalidateQueries({ queryKey: ["/api/production/runs"] });
      qc.invalidateQueries({ queryKey: ["/api/orders"] });
      qc.invalidateQueries({ queryKey: ["/api/fulfillment"] });
      toast({ title: "Completed run reopened", description: "Member jobs were restored to their pre-completion production state." });
    },
    onError: (error: Error) => toast({ title: "Run recovery failed", description: error.message, variant: "destructive" }),
  });
}

export function useRecoverLegacyProductionCompletion() {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (args: { jobId: string; reason: string }) => {
      const res = await fetch(`/api/production/jobs/${args.jobId}/recover-legacy-completion`, {
        method: "POST", headers: { "Content-Type": "application/json" }, credentials: "include", body: JSON.stringify({ reason: args.reason }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) throw new Error(json?.message || json?.error || "Unable to recover legacy production completion");
      return json.data;
    },
    onSuccess: () => {
      invalidateProduction(qc);
      qc.invalidateQueries({ queryKey: ["/api/orders"] });
      qc.invalidateQueries({ queryKey: ["/api/fulfillment"] });
      toast({ title: "Legacy production completion reopened" });
    },
    onError: (error: Error) => toast({ title: "Legacy recovery failed", description: error.message, variant: "destructive" }),
  });
}

export function useRepairCompletedProductionRunFulfillmentHandoff() {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async ({ runId }: { runId: string }) => {
      const res = await fetch(`/api/production/runs/${runId}/repair-fulfillment-handoff`, { method: "POST", credentials: "include" });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) throw new Error(json?.message || json?.error || "Failed to repair fulfillment handoff");
      return json.data as { repairedLineIds: string[]; skippedLineIds: string[] };
    },
    onSuccess: (data) => {
      invalidateProduction(qc);
      qc.invalidateQueries({ queryKey: ["/api/production/runs"] });
      qc.invalidateQueries({ queryKey: ["/api/orders"] });
      qc.invalidateQueries({ queryKey: ["/api/fulfillment"] });
      toast({ title: "Fulfillment handoff repaired", description: `${data.repairedLineIds.length} completed ${data.repairedLineIds.length === 1 ? "line was" : "lines were"} checked through the canonical handoff.` });
    },
    onError: (error: Error) => toast({ title: "Fulfillment repair failed", description: error.message, variant: "destructive" }),
  });
}

export function useCreateProductionJobFromOrder() {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (orderId: string) => {
      const res = await fetch(`/api/production/jobs/from-order/${orderId}`, {
        method: "POST",
        credentials: "include",
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Failed to create production job");
      return json.data as { id: string; orderId: string; status: string };
    },
    onSuccess: (_data, orderId) => {
      qc.invalidateQueries({ queryKey: ["/api/production/jobs"] });
      toast({ title: "Production job ready" });
      qc.invalidateQueries({ queryKey: ["/api/orders", orderId] as any });
    },
    onError: (e: Error) => {
      toast({ title: "Create job failed", description: e.message, variant: "destructive" });
    },
  });
}

export type ScheduleProductionResult = {
  success: boolean;
  data: {
    createdJobCount: number;
    existingJobCount: number;
    skippedNonProductionCount: number;
    affectedLineItemIds: string[];
    lineItemDiagnostics?: Record<string, {
      stationKey: string;
      stepKey: string;
      routingReason: string;
      routingSource?: string;
      idempotencyNote?: string;
    }>;
  };
  message: string;
};

export function useScheduleOrderLineItemsForProduction(orderId: string) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const navigate = useNavigate();
  return useMutation({
    mutationFn: async (lineItemIds?: string[]) => {
      const res = await fetch(`/api/orders/${orderId}/production/schedule`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ lineItemIds }),
        credentials: "include",
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Failed to schedule line items for production");
      return json as ScheduleProductionResult;
    },
    onSuccess: (data) => {
      qc.invalidateQueries({ queryKey: ["/api/production/jobs"] });
      qc.invalidateQueries({ queryKey: ["orders", "detail", orderId] });
      qc.invalidateQueries({ queryKey: ["/api/orders"] });
      qc.invalidateQueries({ queryKey: ["/api/prepress/queue"] });
      qc.invalidateQueries({ queryKey: ["/api/proofing/queue"] });
      for (const lineItemId of data?.data?.affectedLineItemIds ?? []) {
        qc.invalidateQueries({ queryKey: ["/api/proofing/line-item", lineItemId] });
      }
      qc.invalidateQueries({ queryKey: ["/api/operational-summary"] });
      const diagnosticEntries = data?.data?.lineItemDiagnostics
        ? Object.entries(data.data.lineItemDiagnostics)
        : [];
      const diagnostics = diagnosticEntries.map(([, diagnostic]) => diagnostic);
      const proofBlocked = diagnosticEntries.filter(
        ([, diagnostic]) => diagnostic.routingReason === PROOF_APPROVAL_REQUIRED_ROUTING_REASON,
      );
      const firstDiagnostic = diagnostics[0] ?? null;
      const firstBlockedLineItemId = proofBlocked[0]?.[0] ?? null;
      const hasScheduledJobs = (data?.data?.createdJobCount ?? 0) + (data?.data?.existingJobCount ?? 0) > 0;

      if (!hasScheduledJobs && proofBlocked.length > 0) {
        toast({
          title: "Approved proof required",
          description: data.message,
          variant: "destructive",
          action: firstBlockedLineItemId
            ? (createElement(
                ToastAction,
                {
                  altText: "Open proofing",
                  onClick: () => navigate(buildProofingLineItemPath(firstBlockedLineItemId)),
                },
                "Open Proofing",
              ) as unknown as ToastActionElement)
            : undefined,
        });
        return;
      }

      const details = firstDiagnostic
        ? `${data.message}${firstDiagnostic.idempotencyNote ? ` • ${firstDiagnostic.idempotencyNote}` : ""}`
        : data.message;
      toast({
        title: "Production workflow started",
        description: details,
      });
    },
    onError: (e: Error) => {
      toast({ 
        title: "Scheduling failed", 
        description: e.message, 
        variant: "destructive" 
      });
    },
  });
}

export function useProductionAlerts(
  filters?: {
    orderId?: string;
    lineItemId?: string;
    productionJobId?: string;
    station?: ProductionAlertStation;
    status?: ProductionAlertStatus;
  },
  options?: { enabled?: boolean },
) {
  return useQuery<ProductionAlertSummary[]>({
    queryKey: ["/api/production-alerts", filters],
    queryFn: async () => {
      const params = new URLSearchParams();
      if (filters?.orderId) params.set("orderId", filters.orderId);
      if (filters?.lineItemId) params.set("lineItemId", filters.lineItemId);
      if (filters?.productionJobId) params.set("productionJobId", filters.productionJobId);
      if (filters?.station) params.set("station", filters.station);
      if (filters?.status) params.set("status", filters.status);
      const res = await fetch(`/api/production-alerts${params.toString() ? `?${params.toString()}` : ""}`, {
        credentials: "include",
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) throw new Error(json?.error || "Failed to fetch production alerts");
      return json.data || [];
    },
    enabled: options?.enabled !== false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
}

export function useProductionAlertPresets(options?: { includeInactive?: boolean; enabled?: boolean }) {
  return useQuery<ProductionAlertPreset[]>({
    queryKey: ["/api/production-alert-presets", { includeInactive: options?.includeInactive === true }],
    queryFn: async () => {
      const params = new URLSearchParams();
      if (options?.includeInactive) params.set("includeInactive", "true");
      const res = await fetch(`/api/production-alert-presets${params.toString() ? `?${params.toString()}` : ""}`, {
        credentials: "include",
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) throw new Error(json?.error || "Failed to fetch production alert presets");
      return json.data || [];
    },
    enabled: options?.enabled !== false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
}

function invalidateProduction(qc: ReturnType<typeof useQueryClient>, jobId?: string) {
  qc.invalidateQueries({ queryKey: ["/api/production/jobs"] });
  qc.invalidateQueries({ queryKey: ["/api/production/jobs/recently-completed"] });
  if (jobId) qc.invalidateQueries({ queryKey: ["/api/production/jobs", jobId] });
  qc.invalidateQueries({ queryKey: ["/api/production-alerts"] });
  qc.invalidateQueries({ queryKey: ["dashboardSummary"] });
  qc.invalidateQueries({ queryKey: ["/api/operational-summary"] });
  qc.invalidateQueries({ queryKey: ["fulfillment"] });
  qc.invalidateQueries({ queryKey: ["/api/fulfillment/queue"] });
  qc.invalidateQueries({ queryKey: ["/api/orders"] });
}

export function useRecentlyCompletedProductionJobs(
  filters?: { station?: string; view?: string; range?: "24h" | "7d" | "30d"; search?: string },
  options?: { enabled?: boolean },
) {
  return useQuery<RecentlyCompletedProductionJob[]>({
    queryKey: ["/api/production/jobs/recently-completed", filters],
    queryFn: async () => {
      const params = new URLSearchParams();
      if (filters?.station) params.set("station", filters.station);
      else if (filters?.view) params.set("view", filters.view);
      if (filters?.range) params.set("range", filters.range);
      if (filters?.search?.trim()) params.set("search", filters.search.trim());
      const res = await fetch(`/api/production/jobs/recently-completed${params.toString() ? `?${params.toString()}` : ""}`, {
        credentials: "include",
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) throw new Error(json?.message || json?.error || "Failed to fetch recently completed jobs");
      return json.data || [];
    },
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    enabled: options?.enabled !== false,
  });
}

export function useCreateProductionAlert() {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (data: {
      orderId?: string;
      orderLineItemId?: string;
      lineItemId?: string;
      productionJobId?: string;
      title: string;
      message?: string | null;
      alertType: ProductionAlertType;
      severity: ProductionAlertSeverity;
      visibleStations: ProductionAlertStation[];
      presetId?: string | null;
      metadata?: Record<string, unknown> | null;
    }) => {
      const res = await fetch("/api/production-alerts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
        credentials: "include",
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) throw new Error(json?.error || "Failed to create production alert");
      return json.data as ProductionAlertSummary;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["/api/production-alerts"] });
      qc.invalidateQueries({ queryKey: ["/api/production/jobs"] });
      qc.invalidateQueries({ queryKey: ["/api/prepress/queue"] });
      toast({ title: "Production alert added" });
    },
    onError: (e: Error) => {
      toast({ title: "Alert failed", description: e.message, variant: "destructive" });
    },
  });
}

export function useCreateProductionAlertPreset() {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (data: {
      name: string;
      title: string;
      message?: string | null;
      alertType: ProductionAlertType;
      severity: ProductionAlertSeverity;
      visibleStations: ProductionAlertStation[];
      isActive?: boolean;
      sortOrder?: number;
      metadata?: Record<string, unknown> | null;
    }) => {
      const res = await fetch("/api/production-alert-presets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
        credentials: "include",
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) throw new Error(json?.error || "Failed to create production alert preset");
      return json.data as ProductionAlertPreset;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["/api/production-alert-presets"] });
      toast({ title: "Production alert preset created" });
    },
    onError: (e: Error) => {
      toast({ title: "Preset failed", description: e.message, variant: "destructive" });
    },
  });
}

export function useUpdateProductionAlertPreset() {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async ({ id, ...data }: Partial<ProductionAlertPreset> & { id: string }) => {
      const res = await fetch(`/api/production-alert-presets/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
        credentials: "include",
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) throw new Error(json?.error || "Failed to update production alert preset");
      return json.data as ProductionAlertPreset;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["/api/production-alert-presets"] });
      toast({ title: "Production alert preset updated" });
    },
    onError: (e: Error) => {
      toast({ title: "Preset update failed", description: e.message, variant: "destructive" });
    },
  });
}

export function useArchiveProductionAlertPreset() {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (id: string) => {
      const res = await fetch(`/api/production-alert-presets/${id}/archive`, {
        method: "PATCH",
        credentials: "include",
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) throw new Error(json?.error || "Failed to archive production alert preset");
      return json.data as ProductionAlertPreset;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["/api/production-alert-presets"] });
      toast({ title: "Production alert preset archived" });
    },
    onError: (e: Error) => {
      toast({ title: "Archive failed", description: e.message, variant: "destructive" });
    },
  });
}

export function useAcknowledgeProductionAlert(productionJobId?: string) {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (alertId: string) => {
      const res = await fetch(`/api/production-alerts/${alertId}/acknowledge`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ productionJobId }),
        credentials: "include",
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) throw new Error(json?.error || "Failed to acknowledge alert");
      return json.data as ProductionAlertSummary;
    },
    onSuccess: () => {
      invalidateProduction(qc, productionJobId);
      toast({ title: "Alert acknowledged" });
    },
    onError: (e: Error) => {
      toast({ title: "Acknowledge failed", description: e.message, variant: "destructive" });
    },
  });
}

export function useResolveProductionAlert(productionJobId?: string) {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (alertId: string) => {
      const res = await fetch(`/api/production-alerts/${alertId}/resolve`, {
        method: "PATCH",
        credentials: "include",
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) throw new Error(json?.error || "Failed to resolve alert");
      return json.data as ProductionAlertSummary;
    },
    onSuccess: () => {
      invalidateProduction(qc, productionJobId);
      toast({ title: "Alert resolved" });
    },
    onError: (e: Error) => {
      toast({ title: "Resolve failed", description: e.message, variant: "destructive" });
    },
  });
}

export function useStartProductionTimer(jobId: string) {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationKey: ["production-job-action", jobId],
    mutationFn: async () => {
      const res = await fetch(`/api/production/jobs/${jobId}/start`, {
        method: "POST",
        credentials: "include",
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Failed to start timer");
      return json.data;
    },
    onSuccess: () => {
      invalidateProduction(qc, jobId);
      toast({ title: "Timer started" });
    },
    onError: (e: Error) => {
      toast({ title: "Start failed", description: e.message, variant: "destructive" });
    },
  });
}

export type BulkProductionStation = "flatbed" | "roll";
export type BulkProductionStatus = "queued" | "in_progress" | "done";

type BulkProductionResult = {
  requestedItemCount: number;
  uniqueItemCount: number;
  updatedItemCount: number;
  updatedJobIds: string[];
  status: BulkProductionStatus;
  runId: string | null;
};

export function useBulkStartProductionJobs() {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (args: { station: BulkProductionStation; jobIds: string[] }) => {
      const res = await fetch("/api/production/jobs/bulk-start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(args),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Failed to start selected jobs");
      return json.data as BulkProductionResult;
    },
    onSuccess: (data) => {
      invalidateProduction(qc);
      qc.invalidateQueries({ queryKey: ["/api/orders"] });
      qc.invalidateQueries({ queryKey: ["/api/fulfillment"] });
      toast({ title: `${data.updatedItemCount} jobs put into production` });
    },
    onError: (error: Error) => toast({ title: "Bulk start failed", description: error.message, variant: "destructive" }),
  });
}

export function useBulkUpdateProductionJobStatus() {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (args: { station: BulkProductionStation; jobIds: string[]; status: BulkProductionStatus }) => {
      const res = await fetch("/api/production/jobs/bulk-status", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(args),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Failed to update selected jobs");
      return json.data as BulkProductionResult;
    },
    onSuccess: (data) => {
      invalidateProduction(qc);
      qc.invalidateQueries({ queryKey: ["/api/orders"] });
      qc.invalidateQueries({ queryKey: ["/api/fulfillment"] });
      qc.invalidateQueries({ queryKey: ["/api/proofing/queue"] });
      toast({ title: `${data.updatedItemCount} jobs updated to ${data.status.replace("_", " ")}` });
    },
    onError: (error: Error) => toast({ title: "Bulk update failed", description: error.message, variant: "destructive" }),
  });
}

export function useBulkAssignProductionPrinter() {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (args: {
      station: BulkProductionStation;
      jobIds: string[];
      assignedPrinterId?: string | null;
      assignedPrinterName: string;
    }) => {
      const res = await fetch("/api/production/jobs/bulk-printer-assignment", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(args),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Failed to assign selected jobs");
      return json.data as BulkProductionResult & { assignedPrinterName: string };
    },
    onSuccess: (data) => {
      invalidateProduction(qc);
      qc.invalidateQueries({ queryKey: ["/api/orders"] });
      qc.invalidateQueries({ queryKey: ["/api/operational-summary"] });
      toast({ title: "Printer / Machine assigned", description: `${data.updatedItemCount} ${data.updatedItemCount === 1 ? "job" : "jobs"} assigned to ${data.assignedPrinterName}.` });
    },
    onError: (error: Error) => toast({ title: "Bulk assignment failed", description: error.message, variant: "destructive" }),
  });
}

export function useReconcileCanceledProductionRun() {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async ({ runId }: { runId: string }) => {
      const res = await fetch(`/api/production/runs/${runId}/reconcile-canceled-members`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({}),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) throw new Error(json?.message || json?.error || "Failed to reconcile canceled production run");
      return json.data as CanceledProductionRunReconciliationResult;
    },
    onSuccess: (data) => {
      invalidateProduction(qc);
      qc.invalidateQueries({ queryKey: ["/api/production/runs"] });
      qc.invalidateQueries({ queryKey: ["/api/prepress/queue"] });
      qc.invalidateQueries({ queryKey: ["/api/orders"] });
      const restoredCount = Number(data?.restoredMemberCount) || 0;
      const skippedCount = Array.isArray(data?.memberResults)
        ? data.memberResults.filter((result) => result.action === "skipped").length
        : 0;
      toast({
        title: restoredCount > 0 ? "Canceled run reconciled" : "Canceled run checked",
        description: skippedCount > 0
          ? `${restoredCount} ${restoredCount === 1 ? "job was" : "jobs were"} restored. ${skippedCount} require ${skippedCount === 1 ? "manual review" : "manual review"}.`
          : restoredCount > 0
            ? `${restoredCount} ${restoredCount === 1 ? "job was" : "jobs were"} restored to Prepress.`
            : "No stranded members require reconciliation.",
      });
    },
    onError: (error: Error) => {
      toast({ title: "Canceled run reconciliation failed", description: error.message, variant: "destructive" });
    },
  });
}

export function useReturnProductionJobsToPrepress() {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (args: { station: BulkProductionStation; jobIds: string[]; reason?: string }) => {
      const res = await fetch("/api/production/jobs/return-to-prepress", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(args),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Failed to return selected jobs to Prepress");
      return json.data as { restoredItemCount: number; restoredJobIds: string[]; previousJobIds: string[] };
    },
    onSuccess: (data) => {
      invalidateProduction(qc);
      qc.invalidateQueries({ queryKey: ["/api/prepress/queue"] });
      qc.invalidateQueries({ queryKey: ["/api/production/runs"] });
      qc.invalidateQueries({ queryKey: ["/api/operational-summary"] });
      qc.invalidateQueries({ queryKey: ["/api/orders"] });
      toast({ title: "Returned to Prepress", description: `${data.restoredItemCount} ${data.restoredItemCount === 1 ? "job was" : "jobs were"} returned to the Prepress queue.` });
    },
    onError: (error: Error) => toast({ title: "Return to Prepress failed", description: error.message, variant: "destructive" }),
  });
}

export function useStopProductionTimer(jobId: string) {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationKey: ["production-job-action", jobId],
    mutationFn: async () => {
      const res = await fetch(`/api/production/jobs/${jobId}/stop`, {
        method: "POST",
        credentials: "include",
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Failed to stop timer");
      return json.data;
    },
    onSuccess: () => {
      invalidateProduction(qc, jobId);
      toast({ title: "Timer stopped" });
    },
    onError: (e: Error) => {
      toast({ title: "Stop failed", description: e.message, variant: "destructive" });
    },
  });
}

export function useCompleteProductionJob(jobId: string) {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationKey: ["production-job-action", jobId],
    mutationFn: async (opts?: { skipProduction?: boolean }) => {
      const res = await fetch(`/api/production/jobs/${jobId}/complete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ skipProduction: opts?.skipProduction === true }),
        credentials: "include",
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Failed to complete job");
      return json.data;
    },
    onSuccess: (data) => {
      invalidateProduction(qc, jobId);
      // Completing a job may route the line item to proofing — update proofing queue immediately.
      qc.invalidateQueries({ queryKey: ["/api/proofing/queue"] });
      const isFulfillment = (data as any)?.stationKey === "fulfillment";
      toast({ title: isFulfillment ? "Fulfillment complete — item marked done" : "Job completed" });
    },
    onError: (e: Error) => {
      toast({ title: "Complete failed", description: e.message, variant: "destructive" });
    },
  });
}

export function useReopenProductionJob(jobId: string) {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async () => {
      // Legacy callers retain this hook name, but reopening must run the
      // guarded completion-recovery operation rather than mutating the job alone.
      const res = await fetch(`/api/production/jobs/${jobId}/undo-complete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
        credentials: "include",
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) throw new Error(json.message || json.error || "Failed to reopen job");
      return json.data;
    },
    onSuccess: () => {
      invalidateProduction(qc, jobId);
      // Reopening pulls the job back from done/proofing into production boards.
      qc.invalidateQueries({ queryKey: ["/api/proofing/queue"] });
      toast({ title: "Job restored" });
    },
    onError: (e: Error) => {
      toast({ title: "Reopen failed", description: e.message, variant: "destructive" });
    },
  });
}

export function useUndoCompleteProductionJob(jobId: string) {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (payload?: { reason?: string | null }) => {
      const res = await fetch(`/api/production/jobs/${jobId}/undo-complete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: payload?.reason ?? null }),
        credentials: "include",
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) throw new Error(json?.message || json?.error || "Failed to undo completion");
      return json.data;
    },
    onSuccess: () => {
      invalidateProduction(qc, jobId);
      qc.invalidateQueries({ queryKey: ["/api/proofing/queue"] });
      toast({ title: "Job restored" });
    },
    onError: (e: Error) => {
      toast({ title: "Undo failed", description: e.message, variant: "destructive" });
    },
  });
}

export function useReprintProductionJob(jobId: string) {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/production/jobs/${jobId}/reprint`, {
        method: "POST",
        credentials: "include",
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Failed to record reprint");
      return json.data;
    },
    onSuccess: () => {
      invalidateProduction(qc, jobId);
      toast({ title: "Reprint recorded" });
    },
    onError: (e: Error) => {
      toast({ title: "Reprint failed", description: e.message, variant: "destructive" });
    },
  });
}

/**
 * Best-effort print-history logging for production tickets. Records a
 * `ticket_printed` production event with optional print-snapshot metadata
 * (from the Print Options modal). Failures are intentionally swallowed —
 * logging must never block an operator from printing.
 */
export type TicketPrintReason =
  | "print"
  | "standard"
  | "reprint"
  | "completion"
  | "partial"
  | "test";

export interface TicketPrintLogMeta {
  reason: TicketPrintReason;
  /** Printer destination label chosen in the Print Options modal. */
  destination?: string | null;
  /** Quantity string actually printed (e.g. "150 of 200"). */
  quantityDisplay?: string | null;
  /** Fulfillment override applied for this print. */
  fulfillment?: string | null;
  /** Station/route override applied for this print. */
  route?: string | null;
  /** Ad-hoc ticket note printed. */
  note?: string | null;
}

export async function logTicketPrint(
  jobId: string,
  meta: TicketPrintReason | TicketPrintLogMeta,
): Promise<void> {
  if (!jobId) return;
  const body: TicketPrintLogMeta = typeof meta === "string" ? { reason: meta } : meta;
  try {
    await fetch(`/api/production/jobs/${jobId}/ticket-print`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    // Non-fatal: ticket already printed; history logging is opportunistic.
  }
}

/**
 * Best-effort print-history logging for an order traveler. Order travelers are
 * not tied to a production job, so the server records this in the generic
 * `audit_logs` table. Failures are swallowed — logging never blocks printing.
 */
export async function logTravelerPrint(orderId: string): Promise<void> {
  if (!orderId) return;
  try {
    await fetch(`/api/orders/${orderId}/traveler-print`, {
      method: "POST",
      credentials: "include",
    });
  } catch {
    // Non-fatal: traveler already printed; history logging is opportunistic.
  }
}

export function useSetProductionMediaUsed(jobId: string) {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (data: { text: string; qty?: number; unit?: string; comment: string }) => {
      const res = await fetch(`/api/production/jobs/${jobId}/media-used`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
        credentials: "include",
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Failed to set media used");
      return json.data;
    },
    onSuccess: () => {
      invalidateProduction(qc, jobId);
      toast({ title: "Waste logged" });
    },
    onError: (e: Error) => {
      toast({ title: "Save failed", description: e.message, variant: "destructive" });
    },
  });
}

export function useAddProductionNote(jobId: string) {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (text: string) => {
      const res = await fetch(`/api/production/jobs/${jobId}/note`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
        credentials: "include",
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Failed to add note");
      return json.data;
    },
    onSuccess: () => {
      invalidateProduction(qc, jobId);
      toast({ title: "Note added" });
    },
    onError: (e: Error) => {
      toast({ title: "Note failed", description: e.message, variant: "destructive" });
    },
  });
}

export function useEditProductionNote(jobId: string) {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async ({ noteId, text }: { noteId: string; text: string }) => {
      const res = await fetch(`/api/production/notes/${noteId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
        credentials: "include",
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Failed to edit note");
      return json.data;
    },
    onSuccess: () => {
      invalidateProduction(qc, jobId);
      toast({ title: "Note updated" });
    },
    onError: (e: Error) => {
      toast({ title: "Edit failed", description: e.message, variant: "destructive" });
    },
  });
}

export function useDeleteProductionNote(jobId: string) {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (noteId: string) => {
      const res = await fetch(`/api/production/notes/${noteId}`, {
        method: "DELETE",
        credentials: "include",
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Failed to delete note");
      return json.data;
    },
    onSuccess: () => {
      invalidateProduction(qc, jobId);
      toast({ title: "Note deleted" });
    },
    onError: (e: Error) => {
      toast({ title: "Delete failed", description: e.message, variant: "destructive" });
    },
  });
}

export function useUpdateProductionJobStatus(jobId: string) {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (status: "queued" | "in_progress" | "done") => {
      const res = await fetch(`/api/production/jobs/${jobId}/status`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status }),
        credentials: "include",
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Failed to update status");
      return json.data;
    },
    onSuccess: () => {
      invalidateProduction(qc, jobId);
      // Don't show toast for drag/drop updates - too noisy
    },
    onError: (e: Error) => {
      toast({ title: "Status update failed", description: e.message, variant: "destructive" });
    },
  });
}

export function useAssignProductionPrinter(jobId: string) {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (data: { assignedPrinterId?: string | null; assignedPrinterName: string }) => {
      const res = await fetch(`/api/production/jobs/${jobId}/printer-assignment`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
        credentials: "include",
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Failed to save printer assignment");
      return json.data;
    },
    onSuccess: (updatedJob) => {
      invalidateProduction(qc, jobId);
      if (updatedJob?.orderId) qc.invalidateQueries({ queryKey: ["orders", "detail", updatedJob.orderId] });
      toast({ title: "Printer / Machine saved" });
    },
    onError: (e: Error) => {
      toast({ title: "Save failed", description: e.message, variant: "destructive" });
    },
  });
}

export function useSendLineItemToPrepress() {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (args: { lineItemId: string; jobId?: string; note: string; noPrintsCompletedYet?: boolean }) => {
      const res = await fetch(`/api/production/line-item/${args.lineItemId}/send-to-prepress`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ note: args.note, noPrintsCompletedYet: args.noPrintsCompletedYet ?? false }),
        credentials: "include",
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Failed to send to prepress");
      return json;
    },
    onSuccess: (_data, args) => {
      // Invalidate production boards so the job disappears
      qc.invalidateQueries({ queryKey: ["/api/production/jobs"] });
      if (args.jobId) {
        qc.invalidateQueries({ queryKey: ["/api/production/jobs", args.jobId] });
      }
      // Invalidate prepress queue so the item appears
      qc.invalidateQueries({ queryKey: ["/api/prepress/queue"] });
      toast({ title: "Sent to prepress", description: "Job moved to prepress queue for editing" });
    },
    onError: (e: Error) => {
      toast({ title: "Send to prepress failed", description: e.message, variant: "destructive" });
    },
  });
}

export function useSubmitReprintRequest(jobId: string) {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (args: {
      lineItemId: string;
      filename: string;
      quantity: number;
      units: string;
      reason: string;
      noPrintsCompletedYet?: boolean;
      fileId?: string;
    }) => {
      const res = await fetch(`/api/production/line-item/${args.lineItemId}/reprint`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fileId: args.fileId,
          filename: args.filename,
          quantity: args.quantity,
          units: args.units,
          reason: args.reason,
          noPrintsCompletedYet: args.noPrintsCompletedYet ?? false,
        }),
        credentials: "include",
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Failed to create reprint request");
      return json;
    },
    onSuccess: () => {
      invalidateProduction(qc, jobId);
      toast({ title: "Reprint request created" });
    },
    onError: (e: Error) => {
      toast({ title: "Reprint request failed", description: e.message, variant: "destructive" });
    },
  });
}

export function useOverrideProductionJobRouting() {
  const qc = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (args: { jobId: string; stationKey: string; stepKey: string; reason?: string }) => {
      const res = await fetch(`/api/production/jobs/${args.jobId}/routing`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ stationKey: args.stationKey, stepKey: args.stepKey, reason: args.reason }),
        credentials: "include",
      });
      if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        throw new Error(json.error || "Failed to override routing");
      }
      return res.json();
    },
    onSuccess: (_, variables) => {
      qc.invalidateQueries({ queryKey: ["/api/production/jobs"] });
      qc.invalidateQueries({ queryKey: ["/api/production/jobs", variables.jobId] });
    },
  });
}
