/**
 * PBV2 Product Builder Section - Refactored with new 3-column UI
 * 
 * This component is the container that:
 * - Fetches draft/active tree data
 * - Manages selection state and local edits
 * - Handles save/publish/validate mutations
 * - Feeds the presentational PBV2ProductBuilderLayout
 * 
 * CRITICAL: All edits operate on draft only. Publish is the only TEMP -> PERMANENT transition.
 */

import { useEffect, useMemo, useState, useRef } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/useAuth";
import { DEFAULT_VALIDATE_OPTS, validateTreeForPublish } from "@shared/pbv2/validator";
import { stringifyPbv2TreeJson } from "@shared/pbv2/starterTree";
import { buildSymbolTable } from "@shared/pbv2/symbolTable";
import { pbv2ToPricingAddons, pbv2ToWeightTotal } from "@shared/pbv2/pricingAdapter";
import { sanitizePbv2PricingMatrix } from "@shared/pbv2/pricingMatrixSanitizer";
import { choosePbv2BuilderTreeSource, normalizePbv2ProductIdentity, normalizePbv2TreeLoadIdentity, shouldBlockPbv2TreeHydration, shouldWaitForPbv2TreeLoad } from "@shared/pbv2/draftTreeHydration";
import type { Finding } from "@shared/pbv2/findings";
import type { ValidationResult } from "@shared/pbv2/validator/types";
import type { ProductOptionRule } from "@shared/productOptionRules";
import type { ProductOptionPricingMatrix } from "@shared/productOptionPricingMatrix";
import { normalizeTreePricingImpacts } from "@/lib/pbv2/pricing/pricingImpact";
import { planPbv2Hydration, type HydrationRepair } from "@/lib/pbv2/hydrationRepairs";
import { ROUTES } from "@/config/routes";
import { hasEnabledRuntimeOptionNodesV2 } from "@shared/optionTreeV2";

/**
 * Edit-time validation - checks structure without publish-only rules.
 * Does NOT enforce:
 * - Tree status must be DRAFT (allows any status during editing)
 * - Other publish-gate checks
 */
function validateForEdit(tree: any): ValidationResult {
  if (!tree || typeof tree !== 'object') {
    return {
      ok: false,
      findings: [{ severity: 'ERROR', code: 'INVALID_TREE', message: 'Tree is not an object', path: 'tree' }] as any,
      errors: [{ severity: 'ERROR', code: 'INVALID_TREE', message: 'Tree is not an object', path: 'tree' }] as any,
      warnings: [],
      info: [],
    };
  }

  // Use publish validator but filter out publish-only errors
  const publishResult = validateTreeForPublish(tree, DEFAULT_VALIDATE_OPTS);
  
  // Filter out publish-only validation errors
  const publishOnlyCodes = [
    'PBV2_E_TREE_STATUS_INVALID', // Don't enforce DRAFT status during editing
  ];
  
  const filteredFindings = publishResult.findings.filter(
    (f: any) => !publishOnlyCodes.includes(f.code)
  );
  const filteredErrors = filteredFindings.filter((f: any) => f.severity === 'ERROR');
  const filteredWarnings = filteredFindings.filter((f: any) => f.severity === 'WARNING');
  const filteredInfo = filteredFindings.filter((f: any) => f.severity === 'INFO');
  
  return {
    ok: filteredErrors.length === 0,
    findings: filteredFindings,
    errors: filteredErrors,
    warnings: filteredWarnings,
    info: filteredInfo,
  };
}

/**
 * SINGLE POINT OF TREE UPDATE - ensures all mutations go through normalization.
 * User mutations pass through normalization. Persisted trees awaiting repair
 * remain untouched until the user explicitly applies the proposed changes.
 * 
 * @param nextTree - Raw tree after mutation
 * @param reason - Description of why update is happening (for dev logging)
 * @param setLocalTreeJson - State setter
 * @param setHasLocalChanges - State setter
 */
function applyTreeUpdate(
  nextTree: any,
  reason: string,
  setLocalTreeJson: (tree: any) => void,
  setHasLocalChanges: (val: boolean) => void,
  setIsLocalDirty: (val: boolean) => void
) {
  // Always normalize before setting state
  const matrixSanitizedTree = sanitizePbv2PricingMatrix(normalizeTreeJson(nextTree), { allowIncompleteMatrix: true }).tree;
  const normalizedTree = normalizeTreePricingImpacts(matrixSanitizedTree, {
    settleBlankFormula: false,
  }).tree;
  
  // DEV: Critical diagnostic logging including edge conditions
  if (import.meta.env.DEV) {
    const nodes = normalizedTree?.nodes || {};
    const nodeValues = Array.isArray(nodes) ? nodes : Object.values(nodes);
    const groupNodes = nodeValues.filter((n: any) => n?.type?.toUpperCase() === 'GROUP');
    const edges = Array.isArray(normalizedTree?.edges) ? normalizedTree.edges : [];
    
    // Check edge conditions for validation debugging
    const invalidEdges = edges.filter((e: any) => {
      if (!e.condition) return true;
      if (typeof e.condition !== 'object') return true;
      if (typeof e.condition.op !== 'string') return true;
      return false;
    });
    
    // RUNTIME ASSERTION: All ENABLED edges must have valid condition after normalization
    const enabledEdgesWithInvalidCondition = edges.filter((e: any) => {
      const status = (e.status || 'ENABLED').toUpperCase();
      if (status !== 'ENABLED') return false;
      if (!e.condition || typeof e.condition !== 'object') return true;
      if (typeof e.condition.op !== 'string') return true;
      return false;
    });
    
    if (enabledEdgesWithInvalidCondition.length > 0) {
      console.error('[PBV2_EDGE_CONDITION_ERROR] ENABLED edges with invalid condition after normalization:', {
        reason,
        invalidCount: enabledEdgesWithInvalidCondition.length,
        edges: enabledEdgesWithInvalidCondition,
      });
    }
    
    console.log(`[PBV2_APPLY_TREE_UPDATE] ${reason}:`, {
      nodeCount: nodeValues.length,
      groupCount: groupNodes.length,
      edgeCount: edges.length,
      invalidEdgeCount: invalidEdges.length,
      invalidEdgeIds: invalidEdges.map((e: any) => e.id),
      rootCount: Array.isArray(normalizedTree?.rootNodeIds) ? normalizedTree.rootNodeIds.length : 0,
    });
    
    if (invalidEdges.length > 0) {
      console.error('[PBV2_INVALID_EDGES_DETECTED]', invalidEdges.map((e: any) => ({
        id: e.id,
        status: e.status,
        fromNodeId: e.fromNodeId,
        toNodeId: e.toNodeId,
        conditionType: typeof e.condition,
        conditionOp: e.condition?.op,
        condition: e.condition,
      })));
    }
  }
  
  setLocalTreeJson(normalizedTree);
  setHasLocalChanges(true);
  setIsLocalDirty(true); // Lock against server overwrites
}
import { PBV2ProductBuilderLayout } from "@/components/pbv2/builder-v2/PBV2ProductBuilderLayout";
import { ProductImagesSection } from "@/components/pbv2/builder-v2/ProductImagesSection";
import { BlankCoroplastPricingEditor } from "@/components/pbv2/builder-v2/BlankCoroplastPricingEditor";
import type { OptionTreeV2 } from "@shared/optionTreeV2";
import { ConfirmationModal } from "@/components/pbv2/builder-v2/ConfirmationModal";
import { SaveOptionGroupTemplateDialog, TemplateLibraryDialog } from "@/components/pbv2/builder-v2/OptionGroupTemplateDialogs";
import {
  pbv2TreeToEditorModel,
  createAddGroupPatch,
  createUpdateGroupPatch,
  createDeleteGroupPatch,
  createReorderGroupsPatch,
  createAddOptionPatch,
  createUpdateOptionPatch,
  createDeleteOptionPatch,
  createAddChoicePatch,
  createUpdateChoicePatch,
  createDeleteChoicePatch,
  createReorderChoicePatch,
  createUpdateNodePricingPatch,
  createAddPricingRulePatch,
  createDeletePricingRulePatch,
  createUpdatePricingV2BasePatch,
  createUpdatePricingV2UnitSystemPatch,
  createAddPricingV2TierPatch,
  createUpdatePricingV2TierPatch,
  createDeletePricingV2TierPatch,
  applyPatchToTree,
  ensureRootNodeIds,
  normalizeTreeJson,
} from "@/lib/pbv2/pbv2ViewModel";
import type { EditorOptionGroup } from "@/lib/pbv2/pbv2ViewModel";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";

type Pbv2TreeVersion = {
  id: string;
  organizationId: string;
  productId: string;
  status: "DRAFT" | "ACTIVE" | "DEPRECATED" | "ARCHIVED";
  schemaVersion: number;
  treeJson: unknown;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

type TreeResponse = {
  success: boolean;
  data?: { draft: Pbv2TreeVersion | null; active: Pbv2TreeVersion | null };
  message?: string;
};

type Envelope<T> = {
  success: boolean;
  data?: T;
  message?: string;
  findings?: Finding[];
  requiresWarningsConfirm?: boolean;
  activationAttempted?: boolean;
  activationResult?: {
    success: boolean;
    activated?: boolean;
    findings?: any[];
    errorCode?: string;
    message?: string;
  };
};

function ProductIntakeDraftContextPanel({ treeJson }: { treeJson: any }) {
  const intake = treeJson?.meta?.productIntake;
  if (!intake || typeof intake !== "object") return null;
  const quality = intake.draftQuality && typeof intake.draftQuality === "object" ? intake.draftQuality : null;
  const material = intake.materialMatch && typeof intake.materialMatch === "object" ? intake.materialMatch : null;
  const missingDecisions = Array.isArray(intake.missingDecisions)
    ? intake.missingDecisions.filter((decision: any) => decision?.id !== "select-material") : [];
  const qualityWarnings = Array.isArray(quality?.warnings)
    ? quality.warnings.filter((warning: string) => !/^material (association required|match needs review)\b/i.test(warning)) : [];
  const sheet = intake.sheet && typeof intake.sheet === "object" ? intake.sheet : null;
  const route = typeof intake?.draftRouting?.stationName === "string" && intake.draftRouting.stationName.trim()
    ? intake.draftRouting.stationName.trim()
    : null;
  return (
    <div className="rounded-md border border-slate-700 bg-slate-900/70 p-4 text-sm text-slate-200">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="text-xs font-medium uppercase tracking-wide text-slate-400">Created From Intake Session</div>
          {typeof intake.sessionId === "string" && intake.sessionId ? (
            <Link className="mt-1 block font-mono text-xs text-slate-300 underline-offset-2 hover:underline" to={ROUTES.admin.productIntakeReview(intake.sessionId)}>
              {intake.sessionId}
            </Link>
          ) : (
            <div className="mt-1 font-mono text-xs text-slate-300">-</div>
          )}
        </div>
        {quality && (
          <div className="text-right">
            <div className="text-xs font-medium uppercase tracking-wide text-slate-400">Draft Quality</div>
            <div className="mt-1 font-semibold text-slate-100">{String(quality.label ?? "Needs Review")} · {Number(quality.score ?? 0)}/100</div>
          </div>
        )}
      </div>
      <div className="mt-3 grid gap-3 md:grid-cols-3">
        <div>
          <div className="text-xs font-medium uppercase tracking-wide text-slate-400">Intake Product Name</div>
          <div className="mt-1">{String(intake.productName ?? "-")}</div>
        </div>
        <div>
          <div className="text-xs font-medium uppercase tracking-wide text-slate-400">Confidence</div>
          <div className="mt-1">{Number(intake.confidence ?? 0)}%</div>
        </div>
        <div>
          <div className="text-xs font-medium uppercase tracking-wide text-slate-400">Intake Material Candidate</div>
          <div className="mt-1">{material ? `${String(material.name ?? "-")} (${Number(material.confidence ?? 0)}%)` : "None recorded"}</div>
        </div>
      </div>
      {(sheet || route) && (
        <div className="mt-3 grid gap-3 md:grid-cols-3">
          <div>
            <div className="text-xs font-medium uppercase tracking-wide text-slate-400">Draft Sheet</div>
            <div className="mt-1">{Number(sheet?.widthIn) > 0 && Number(sheet?.heightIn) > 0 ? `${sheet.widthIn} × ${sheet.heightIn} in` : "-"}</div>
          </div>
          <div>
            <div className="text-xs font-medium uppercase tracking-wide text-slate-400">Rotation</div>
            <div className="mt-1">{sheet?.allowRotation === true ? "Allowed" : "Not allowed"}</div>
          </div>
          <div>
            <div className="text-xs font-medium uppercase tracking-wide text-slate-400">Draft Route</div>
            <div className="mt-1">{route ?? "-"}</div>
          </div>
        </div>
      )}
      {missingDecisions.length > 0 && (
        <div className="mt-3 text-xs text-amber-200">
          Missing Decisions: {missingDecisions.map((decision: any) => String(decision.question ?? decision.id ?? "")).filter(Boolean).slice(0, 3).join("; ")}
        </div>
      )}
      {qualityWarnings.length > 0 && (
        <div className="mt-2 text-xs text-amber-200">
          Intake Warnings: {qualityWarnings.slice(0, 3).join("; ")}
        </div>
      )}
    </div>
  );
}

async function readJsonSafe(res: Response): Promise<any> {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

async function apiJson<T>(method: string, url: string, body?: unknown): Promise<{ status: number; ok: boolean; json: Envelope<T> }>{
  const res = await fetch(url, {
    method,
    credentials: "include",
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await readJsonSafe(res)) as Envelope<T>;
  return { status: res.status, ok: res.ok, json };
}

function envelopeMessage(status: number, json: any, fallback: string) {
  if (json?.message && typeof json.message === "string") return json.message;
  if (json?.error && typeof json.error === "string") return json.error;
  if (json?.raw && typeof json.raw === "string") return json.raw;
  return `${fallback} (${status})`;
}

export default function PBV2ProductBuilderSectionV2({
  productId,
  requestedDraftTreeVersionId,
  preferExistingDraft,
  onPbv2StateChange,
  onPbv2PricingDataChange,
  onTreeProviderReady,
  onClearDirtyReady,
  onTreeMetaChange,
}: {
  productId?: string | null;
  requestedDraftTreeVersionId?: string | null;
  preferExistingDraft?: boolean;
  onPbv2StateChange?: (state: { treeJson: unknown; hasChanges: boolean; draftId: string | null; isSaving?: boolean }) => void;
  onPbv2PricingDataChange?: (data: {
    pricingPreview: { addOnCents: number; breakdown: Array<{ label: string; cents: number }> } | null;
    weightPreview: { totalOz: number; breakdown: Array<{ label: string; oz: number }> } | null;
    findings: any[];
  }) => void;
  onTreeProviderReady?: (provider: { getCurrentTree: () => unknown | null; getSourceVersion: () => Pick<Pbv2TreeVersion, "id" | "updatedAt"> | null; getPendingRepairs: () => HydrationRepair[]; hasAppliedRepairs: () => boolean; updateTreeMeta: (metaUpdates: Record<string, unknown>) => void }) => void;
  onClearDirtyReady?: (clearDirty: () => void) => void;
  onTreeMetaChange?: (meta: {
    shippingConfig?: any;
    productImages?: any[];
    pricingV2?: any;
    geometry?: { trimAllowance?: number; trimAllowanceX?: number; trimAllowanceY?: number };
    formulaVariables?: Record<string, number>;
    pricingFormulaVariables?: Record<string, number>;
    pricingProfileKey?: string;
    pricingFormula?: string;
    productIntake?: any;
  }) => void;
}) {
  const { toast } = useToast();
  const { isAdmin: isAdminUser } = useAuth();
  const queryClient = useQueryClient();

  // Core state
  const [localTreeJson, setLocalTreeJson] = useState<unknown>(null);
  const [hasLocalChanges, setHasLocalChanges] = useState(false);
  const [pendingRepairs, setPendingRepairs] = useState<HydrationRepair[]>([]);
  const pendingRepairsRef = useRef<HydrationRepair[]>([]);
  const appliedRepairsRef = useRef(false);
  
  // Ref mirror for localTreeJson to avoid stale closure in getCurrentPBV2Tree
  const localTreeJsonRef = useRef<unknown>(null);
  
  // Dirty lock: Prevent server sync from overwriting local edits
  const [isLocalDirty, setIsLocalDirty] = useState(false);
  const lastLoadedTreeIdentityRef = useRef<string | null>(null);
  
  // Saving lock: Prevent nav guard from blocking during save
  const [isSaving, setIsSaving] = useState(false);
  const isSavingRef = useRef(false);
  
  // Hydration guard: Prevent stale async responses from overwriting newer state
  const hydrateRequestIdRef = useRef<number>(0);
  const sourceVersionRef = useRef<Pick<Pbv2TreeVersion, "id" | "updatedAt"> | null>(null);
  
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);
  const [selectedOptionId, setSelectedOptionId] = useState<string | null>(null);
  const [findings, setFindings] = useState<Finding[]>([]);

  // Modal state
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [serverPublishWarnings, setServerPublishWarnings] = useState<Finding[] | null>(null);
  const [deleteGroupConfirmOpen, setDeleteGroupConfirmOpen] = useState(false);
  const [deleteGroupTarget, setDeleteGroupTarget] = useState<{ id: string; name: string } | null>(null);
  const [jsonImportOpen, setJsonImportOpen] = useState(false);
  const [jsonImportText, setJsonImportText] = useState("");
  const [templateLibraryOpen, setTemplateLibraryOpen] = useState(false);
  const [saveTemplateGroupId, setSaveTemplateGroupId] = useState<string | null>(null);

  // Fetch draft/active tree (skip for new products without productId)
  const treeQueryKey = ["/api/products", productId, "pbv2", "tree", requestedDraftTreeVersionId ?? null] as const;
  const treeQuery = useQuery<TreeResponse>({
    queryKey: treeQueryKey,
    enabled: !!productId,
    queryFn: async () => {
      if (!productId) {
        return { success: false, message: "No productId" } as TreeResponse;
      }
      if (import.meta.env.DEV) {
        console.log('[PBV2ProductBuilderSectionV2] Fetching tree from GET /api/products/:id/pbv2/tree');
      }
      const query = requestedDraftTreeVersionId ? `?draftTreeVersionId=${encodeURIComponent(requestedDraftTreeVersionId)}` : "";
      const res = await fetch(`/api/products/${productId}/pbv2/tree${query}`, { credentials: "include" });
      const json = (await readJsonSafe(res)) as any;
      if (!res.ok) {
        return { success: false, message: envelopeMessage(res.status, json, "Failed to load PBV2") } as TreeResponse;
      }
      if (import.meta.env.DEV) {
        const draft = json?.data?.draft;
        const nodeCount = draft?.treeJson ? Object.keys((draft.treeJson as any)?.nodes || {}).length : 0;
        console.log('[PBV2ProductBuilderSectionV2] Fetched tree response:', {
          hasDraft: !!draft,
          draftId: draft?.id || null,
          nodeCount,
          schemaVersion: (draft?.treeJson as any)?.schemaVersion,
        });
      }
      return json as TreeResponse;
    },
  });

  const draft = treeQuery.data?.data?.draft ?? null;
  const active = treeQuery.data?.data?.active ?? null;
  const requestedDraftLoadError = Boolean(requestedDraftTreeVersionId && treeQuery.data && !treeQuery.data.success);
  const treeLoadIdentity = normalizePbv2TreeLoadIdentity({ productId, requestedDraftTreeVersionId });

  // Expose method to get current tree for external persistence (product creation)
  // CRITICAL: Reads from ref, not state, to avoid stale closure
  const getCurrentPBV2Tree = () => {
    if (!localTreeJsonRef.current) return null;
    if (pendingRepairsRef.current.length) return localTreeJsonRef.current;
    const matrixSanitizedTree = sanitizePbv2PricingMatrix(normalizeTreeJson(localTreeJsonRef.current), { allowIncompleteMatrix: true }).tree;
    return normalizeTreePricingImpacts(matrixSanitizedTree).tree;
  };

  // Update tree meta from external callers (e.g. ProductForm shipping config, product images)
  const updateTreeMeta = (metaUpdates: Record<string, unknown>) => {
    const current = localTreeJsonRef.current as any;
    if (!current) return;
    const updatedTree = {
      ...current,
      meta: {
        ...(current.meta || {}),
        ...metaUpdates,
      },
    };
    applyTreeUpdate(updatedTree, 'updateTreeMeta', setLocalTreeJson, setHasLocalChanges, setIsLocalDirty);
  };

  // Keep ref in sync with state
  useEffect(() => {
    localTreeJsonRef.current = localTreeJson;
  }, [localTreeJson]);

  // Register tree provider IMMEDIATELY (synchronous) to prevent race condition
  // This ensures the provider is available when parent calls getCurrentTree during save
  const providerRegistered = useRef(false);
  if (!providerRegistered.current && onTreeProviderReady) {
    onTreeProviderReady({ getCurrentTree: getCurrentPBV2Tree, getSourceVersion: () => sourceVersionRef.current, getPendingRepairs: () => pendingRepairsRef.current, hasAppliedRepairs: () => appliedRepairsRef.current, updateTreeMeta });
    providerRegistered.current = true;
    if (import.meta.env.DEV) {
      console.log('[PBV2] Tree provider registered (sync)');
    }
  }

  // Register clearDirty callback IMMEDIATELY (synchronous)
  // This ensures parent can clear dirty state after successful save
  const clearDirtyRegistered = useRef(false);
  if (!clearDirtyRegistered.current && onClearDirtyReady) {
    onClearDirtyReady(() => {
      setHasLocalChanges(false);
      setIsLocalDirty(false);
      if (import.meta.env.DEV) {
        console.log('[PBV2_CLEAR_DIRTY] hasLocalChanges=false, isLocalDirty=false');
      }
    });
    clearDirtyRegistered.current = true;
    if (import.meta.env.DEV) {
      console.log('[PBV2] clearDirty callback registered (sync)');
    }
  }

  // Diagnostic logging on key state changes
  useEffect(() => {
    if (import.meta.env.DEV) {
      console.log('[PBV2_INIT_STATE]', {
        productId,
        hasDraft: !!draft,
        hasLocal: !!localTreeJson,
        isLocalDirty,
        lastLoadedTreeIdentity: lastLoadedTreeIdentityRef.current,
      });
    }
  }, [productId, draft, localTreeJson, isLocalDirty]);

  // Initialize local tree from draft OR create empty tree for new products
  useEffect(() => {
    const effectiveProductId = normalizePbv2ProductIdentity(productId);

    // Do not seed an existing product while its server tree request is still
    // pending. ProductForm can legitimately write metadata on mount; seeding
    // first turns that metadata write into a dirty local tree which would then
    // block the exact requested DRAFT from hydrating.
    if (shouldWaitForPbv2TreeLoad({ productId, isTreeLoading: treeQuery.isLoading })) {
      return;
    }

    // DIRTY LOCK: Only block sync if localTreeJson is already populated AND productId hasn't changed
    // CRITICAL: Allow hydration when localTreeJson is null, even if isLocalDirty is true
    if (shouldBlockPbv2TreeHydration({
      isLocalDirty,
      hasLocalTree: Boolean(localTreeJson),
      lastLoadedTreeIdentity: lastLoadedTreeIdentityRef.current,
      treeIdentity: treeLoadIdentity,
    })) {
      if (import.meta.env.DEV) {
        console.log('[PBV2_SYNC_BLOCKED]', {
          reason: 'Local edits in progress, blocking server sync',
          productId: effectiveProductId,
          isLocalDirty,
          hasLocalTree: !!localTreeJson,
        });
      }
      return;
    }
    
    // Product changed - reset dirty flag and allow hydration
    if (lastLoadedTreeIdentityRef.current !== treeLoadIdentity) {
      if (import.meta.env.DEV) {
        console.log('[PBV2_PRODUCT_CHANGED]', {
          oldTreeIdentity: lastLoadedTreeIdentityRef.current,
          newTreeIdentity: treeLoadIdentity,
          productId: effectiveProductId,
        });
      }
      lastLoadedTreeIdentityRef.current = treeLoadIdentity;
      setIsLocalDirty(false);
    }
    
    // New product mode: Initialize with seed tree containing runtime entry node
    sourceVersionRef.current = null;
    if (!productId) {
      pendingRepairsRef.current = [];
      setPendingRepairs([]);
      appliedRepairsRef.current = false;
      
      // CRITICAL: Seed tree must have at least one ENABLED runtime node for rootNodeIds
      // We create a base computed node as the entry point for the evaluator
      const baseNodeId = 'node_base_entry';
      const seedTree = {
        schemaVersion: 2,
        status: 'DRAFT',
        nodes: {
          [baseNodeId]: {
            id: baseNodeId,
            kind: 'computed',
            type: 'COMPUTE',
            status: 'ENABLED',
            key: 'base',
            label: 'Base Entry',
            description: 'Base entry node',
            compute: {
              expression: { op: 'literal', value: 0 },
              outputs: { value: { type: 'number' } },
            },
          },
        },
        edges: [],
        rootNodeIds: [baseNodeId], // Runtime node as root
        productName: 'New Product',
        category: 'General',
        sku: '',
        basePrice: 0,
        fulfillment: 'pickup-only',
      };
      
      const normalizedSeed = normalizeTreePricingImpacts(normalizeTreeJson(seedTree)).tree;
      if (import.meta.env.DEV) {
        const nc = Object.keys((normalizedSeed as any)?.nodes || {}).length;
        console.log('[PBV2_SEED] New product initialized:', { mode: 'new', nodeCount: nc });
        console.log('[PBV2_STATE_RESET] setLocalTreeJson called (new product seed)', {
          stack: new Error().stack?.split('\n').slice(0, 6).join('\n')
        });
      }
      
      setLocalTreeJson(normalizedSeed);
      setHasLocalChanges(false);
      return;
    }
    if (requestedDraftLoadError) {
      pendingRepairsRef.current = [];
      setPendingRepairs([]);
      appliedRepairsRef.current = false;
      setLocalTreeJson(null);
      setHasLocalChanges(false);
      setIsLocalDirty(false);
      return;
    }

    // Existing product mode: Load from server draft or active tree
    // If draft not found (e.g., auto_on_save activated it), load from active
    if (!draft && !active) {
      pendingRepairsRef.current = [];
      setPendingRepairs([]);
      appliedRepairsRef.current = false;
      
      // No draft AND no active - create seed tree with runtime node
      const baseNodeId = 'node_base_entry';
      const seedTree = {
        schemaVersion: 2,
        status: 'DRAFT',
        nodes: {
          [baseNodeId]: {
            id: baseNodeId,
            kind: 'computed',
            type: 'COMPUTE',
            status: 'ENABLED',
            key: 'base',
            label: 'Base Entry',
            description: 'Base entry node',
            compute: {
              expression: { op: 'literal', value: 0 },
              outputs: { value: { type: 'number' } },
            },
          },
        },
        edges: [],
        rootNodeIds: [baseNodeId],
        productName: 'New Product',
        category: 'General',
        sku: '',
        basePrice: 0,
        fulfillment: 'pickup-only',
      };
      
      const normalizedSeed = normalizeTreePricingImpacts(normalizeTreeJson(seedTree)).tree;
      if (import.meta.env.DEV) {
        const nc = Object.keys((normalizedSeed as any)?.nodes || {}).length;
        console.log('[PBV2_SEED] Existing product initialized:', { mode: 'no-draft-no-active', productId, nodeCount: nc });
        console.log('[PBV2_STATE_RESET] setLocalTreeJson called (no draft/active, resetting to seed)', {
          productId,
          stack: new Error().stack?.split('\n').slice(0, 6).join('\n')
        });
      }
      
      setLocalTreeJson(normalizedSeed);
      setHasLocalChanges(false);
      return;
    }

    // Prefer a usable draft, but repair empty/skeletal draft state from ACTIVE when runtime has a published tree.
    const sourceChoice = choosePbv2BuilderTreeSource({
      draft,
      active,
      preferDraft: Boolean(requestedDraftTreeVersionId),
      preferExistingDraft,
    });
    const sourceTree = sourceChoice.source;
    if (!sourceTree) {
      console.error('[PBV2_LOAD_ERROR] No draft or active tree found, should have been handled above');
      return;
    }

    // Hydrate from source tree (draft or active)
    const hydratedVersion = sourceChoice.sourceKind === "DRAFT" ? draft : active;
    if (hydratedVersion) sourceVersionRef.current = {id: hydratedVersion.id, updatedAt: hydratedVersion.updatedAt};
    const normalizedSourceTree = normalizeTreeJson(sourceTree.treeJson);
    const matrixSanitizer = sanitizePbv2PricingMatrix(normalizedSourceTree, { allowIncompleteMatrix: true });
    const pricingImpactNormalizer = normalizeTreePricingImpacts(matrixSanitizer.tree);
    const normalizedTree = pricingImpactNormalizer.tree;
    const treeSource = sourceChoice.sourceKind ?? 'DRAFT';
    if (import.meta.env.DEV) {
      const nc = Object.keys((normalizedTree as any)?.nodes || {}).length;
      const gc = Object.values((normalizedTree as any)?.nodes || {}).filter((n: any) => (n.type || '').toUpperCase() === 'GROUP').length;
      const hasPricingV2 = !!(normalizedTree as any)?.meta?.pricingV2;
      console.log('[PBV2_HYDRATE]', { 
        source: treeSource,
        hasPricingV2,
        nodeCount: nc,
        productId, 
        treeId: sourceTree.id, 
        groups: gc,
        hasDraft: !!draft,
        hasActive: !!active,
        sourceReason: sourceChoice.reason,
        repairedFromActive: sourceChoice.repairedFromActive,
      });
      if (sourceChoice.repairedFromActive) {
        console.warn('[PBV2_HYDRATE] Empty draft ignored; hydrating builder draft state from ACTIVE tree', {
          productId,
          draftId: draft?.id,
          activeId: active?.id,
          reason: sourceChoice.reason,
        });
      }
    }
    
    const hydration = planPbv2Hydration(
      sourceTree.treeJson,
      normalizedTree,
      sourceChoice.repairedFromActive,
    );
    const repairs = hydration.repairs;
    pendingRepairsRef.current = repairs;
    setPendingRepairs(repairs);
    appliedRepairsRef.current = false;
    // Keep the persisted tree intact until a user explicitly applies the repairs.
    // A user edit may normalize it in memory, but both save paths remain blocked
    // while these unreviewed repairs are pending.
    setLocalTreeJson(hydration.tree);
    if (repairs.length) {
      toast({
        title: "Product configuration needs review",
        description: `${repairs.length} automatic compatibility change(s) proposed. Review them before saving.`,
      });
    }
      console.log('[PBV2_STATE_RESET] setLocalTreeJson called (hydration from server)', {
        source: treeSource,
        productId,
        draftId: draft?.id,
        activeId: active?.id,
        sourceReason: sourceChoice.reason,
        stack: new Error().stack?.split('\n').slice(0, 6).join('\n')
      });
    setHasLocalChanges(false);
    setIsLocalDirty(false);
    
    if (import.meta.env.DEV) {
      console.log('[PBV2_HYDRATE] Dirty flag cleared after tree load from', treeSource);
    }
  }, [productId, requestedDraftTreeVersionId, requestedDraftLoadError, draft?.id, draft?.treeJson, draft?.updatedAt, active?.id, active?.treeJson, active?.updatedAt, isLocalDirty, treeLoadIdentity, treeQuery.isLoading, toast, preferExistingDraft]);

  // Build editor model from local tree
  const editorModel = useMemo(() => {
    if (!localTreeJson) {
      return {
        productMeta: {
          name: 'Untitled Product',
          category: 'General',
          sku: '',
          status: 'draft' as const,
          fulfillment: 'pickup-only' as const,
          basePrice: 0,
        },
        groups: [],
        options: {},
        tags: {
          groupPricing: new Set<string>(),
          groupProduction: new Set<string>(),
          groupConditionals: new Set<string>(),
        },
      };
    }

    return pbv2TreeToEditorModel(localTreeJson);
  }, [localTreeJson]);

  // SELECTION INVARIANT GUARD: Clear stale selection after any tree mutation
  // This prevents crashes when hard-deleted nodes leave behind stale selectedGroupId/selectedOptionId.
  // Runs after editorModel recomputes (which depends on localTreeJson).
  useEffect(() => {
    const groupIds = new Set(editorModel.groups.map(g => g.id));
    const optionIds = new Set(Object.keys(editorModel.options));

    if (selectedGroupId && !groupIds.has(selectedGroupId)) {
      if (import.meta.env.DEV) {
        console.warn('[PBV2_SELECTION_GUARD] Clearing stale selectedGroupId:', selectedGroupId);
      }
      setSelectedGroupId(null);
      // Also clear option since its parent group is gone
      if (selectedOptionId) setSelectedOptionId(null);
      return;
    }

    if (selectedOptionId && !optionIds.has(selectedOptionId)) {
      if (import.meta.env.DEV) {
        console.warn('[PBV2_SELECTION_GUARD] Clearing stale selectedOptionId:', selectedOptionId);
      }
      setSelectedOptionId(null);
      return;
    }

    // Validate option belongs to selected group (edge integrity)
    if (selectedGroupId && selectedOptionId) {
      const group = editorModel.groups.find(g => g.id === selectedGroupId);
      if (group && !group.optionIds.includes(selectedOptionId)) {
        if (import.meta.env.DEV) {
          console.warn('[PBV2_SELECTION_GUARD] Option not in selected group, clearing:', selectedOptionId);
        }
        setSelectedOptionId(null);
      }
    }
  }, [editorModel, selectedGroupId, selectedOptionId]);

  // Validate current tree (edit-time validation, not publish-time)
  // Only run validation once tree is initialized
  const validationResult = useMemo(() => {
    if (!localTreeJson) return { ok: true, errors: [], warnings: [], findings: [] };
    
    // CRITICAL: Validate NORMALIZED tree to ensure edges have valid conditions
    const normalizedTree = normalizeTreeJson(localTreeJson);
    
    try {
      return validateForEdit(normalizedTree as any);
    } catch (err) {
      return { ok: false, errors: [{ severity: 'ERROR', message: String(err), code: 'VALIDATION_ERROR', path: 'tree' }], warnings: [], findings: [] };
    }
  }, [localTreeJson]);

  useEffect(() => {
    setFindings(validationResult.findings as any);
  }, [validationResult.findings]);

  // Notify parent of PBV2 state changes
  useEffect(() => {
    if (onPbv2StateChange) {
      // CRITICAL: Normalize + ensure rootNodeIds before sending to parent
      const normalizedTree = localTreeJson
        ? pendingRepairs.length ? localTreeJson : normalizeTreeJson(localTreeJson)
        : null;
      onPbv2StateChange({
        treeJson: normalizedTree,
        hasChanges: hasLocalChanges,
        draftId: draft?.id ?? null,
        isSaving: isSavingRef.current, // Pass saving state to parent for nav guard bypass
      });
    }
  }, [localTreeJson, hasLocalChanges, pendingRepairs, draft?.id, onPbv2StateChange, isSaving]);

  // Notify parent of tree meta changes (shippingConfig, productImages, pricingV2, geometry)
  useEffect(() => {
    if (onTreeMetaChange && localTreeJson) {
      const meta = (localTreeJson as any)?.meta;
      onTreeMetaChange({
        shippingConfig: meta?.shippingConfig ?? undefined,
        productImages: meta?.productImages ?? undefined,
        pricingV2: meta?.pricingV2 ?? undefined,
        geometry: meta?.geometry ?? undefined,
        formulaVariables: meta?.formulaVariables ?? undefined,
        pricingFormulaVariables: meta?.pricingFormulaVariables ?? undefined,
        pricingProfileKey: meta?.pricingProfileKey ?? undefined,
        pricingFormula: meta?.pricingFormula ?? undefined,
        productIntake: meta?.productIntake ?? undefined,
      });
    }
  }, [localTreeJson, onTreeMetaChange]);

  // Compute pricing preview
  const pricingPreview = useMemo(() => {
    if (!localTreeJson) return null;

    try {
      const symbolTable = buildSymbolTable(localTreeJson as any, { pathBase: "tree" });
      
      // Simplified preview environment
      const previewEnv = {
        widthIn: 24,
        heightIn: 36,
        quantity: 500,
        sqft: (24 * 36) / 144,
        perimeterIn: 2 * (24 + 36),
      };

      const selections = {}; // Empty selections for now

      const addOns = pbv2ToPricingAddons(localTreeJson as any, symbolTable.table, previewEnv, selections);
      
      return {
        addOnCents: addOns.addOnCents,
        breakdown: addOns.breakdown.map(item => ({
          label: item.kind || `Node ${item.nodeId}`,
          cents: item.amountCents,
        })),
      };
    } catch (err) {
      console.error('Pricing preview error:', err);
      return null;
    }
  }, [localTreeJson]);

  // Compute weight preview
  const weightPreview = useMemo(() => {
    if (!localTreeJson) return null;

    try {
      const result = pbv2ToWeightTotal({
        tree: localTreeJson as any,
        selections: { schemaVersion: 2, selected: {} },
        widthIn: 24,
        heightIn: 36,
        quantity: 500,
      });

      // Hide if no weight data
      if (result.totalOz === 0 && result.breakdown.length === 0) {
        return null;
      }

      return result;
    } catch (err) {
      console.error('Weight preview error:', err);
      return null;
    }
  }, [localTreeJson]);

  // Notify parent of pricing/validation data changes for page-level pricing panel
  useEffect(() => {
    if (onPbv2PricingDataChange) {
      onPbv2PricingDataChange({
        pricingPreview,
        weightPreview,
        findings
      });
    }
  }, [pricingPreview, weightPreview, findings, onPbv2PricingDataChange]);

  // Handlers
  const handleAddGroup = () => {
    if (!localTreeJson) {
      console.error('[PBV2_ADD_GROUP_ERROR] No tree available');
      toast({ title: "Add Group failed", description: "No tree available. See console.", variant: "destructive" });
      return;
    }
    
    try {
      const oldTreeRef = localTreeJson;
      
      const oldNodes = (oldTreeRef as any)?.nodes || {};
      const beforeGroups = Object.values(oldNodes).filter((n: any) => n.type?.toUpperCase() === 'GROUP').length;

      const { patch, newGroupId } = createAddGroupPatch(localTreeJson);
      const updatedTree = applyPatchToTree(localTreeJson, patch);

      const newNodes = (updatedTree as any)?.nodes || {};
      const afterGroups = Object.values(newNodes).filter((n: any) => n.type?.toUpperCase() === 'GROUP').length;

      if (afterGroups <= beforeGroups) {
        console.error('[PBV2_ADD_GROUP_ERROR] Group count did not increase', { beforeGroups, afterGroups });
        toast({ title: "Add Group failed", description: `Groups: ${beforeGroups} → ${afterGroups}. See console.`, variant: "destructive" });
        return;
      }
      
      applyTreeUpdate(updatedTree, 'handleAddGroup', setLocalTreeJson, setHasLocalChanges, setIsLocalDirty);
      setSelectedGroupId(newGroupId);
      toast({ title: "Group added" });
      
    } catch (err) {
      console.error('[PBV2_ADD_GROUP_ERROR]', err);
      toast({ title: "Add Group failed", description: "Exception thrown. See console.", variant: "destructive" });
    }
  };

  const describeTemplateErrors = (errors: unknown): string | undefined => {
    if (!Array.isArray(errors)) return undefined;
    return errors
      .slice(0, 3)
      .map((error: any) => error?.message || error?.code)
      .filter(Boolean)
      .join(" ");
  };

  const handleImportTemplate = async (templateId: string) => {
    if (!localTreeJson) {
      toast({ title: "Import failed", description: "No PBV2 draft tree is available.", variant: "destructive" });
      throw new Error("No PBV2 draft tree is available.");
    }

    const result = await apiJson<{ treeJson: any; importedGroupId?: string }>(
      "POST",
      `/api/pbv2/option-group-templates/${templateId}/clone`,
      { currentTreeJson: localTreeJson },
    );
    if (!result.ok || !result.json?.success) {
      toast({
        title: "Import failed",
        description: describeTemplateErrors((result.json as any)?.errors) || envelopeMessage(result.status, result.json, "Template import failed"),
        variant: "destructive",
      });
      throw new Error("Template import failed.");
    }

    const nextTree = result.json.data?.treeJson;
    if (!nextTree) {
      toast({ title: "Import failed", description: "Template clone did not return a draft tree.", variant: "destructive" });
      throw new Error("Template clone did not return a draft tree.");
    }

    applyTreeUpdate(nextTree, 'handleImportTemplate', setLocalTreeJson, setHasLocalChanges, setIsLocalDirty);
    if (result.json.data?.importedGroupId) setSelectedGroupId(result.json.data.importedGroupId);
    toast({ title: "Template imported", description: "Imported group is a detached draft copy." });
  };

  const handleOpenSaveGroupAsTemplate = (groupId: string) => {
    setSaveTemplateGroupId(groupId);
  };

  const handleSaveGroupAsTemplate = async (payload: Record<string, unknown>) => {
    if (!localTreeJson || !saveTemplateGroupId) {
      toast({ title: "Template save failed", description: "No PBV2 draft group is selected.", variant: "destructive" });
      throw new Error("No PBV2 draft group is selected.");
    }

    const result = await apiJson<{ template: any }>(
      "POST",
      "/api/pbv2/option-group-templates/from-group",
      { ...payload, treeJson: localTreeJson, groupId: saveTemplateGroupId },
    );
    if (!result.ok || !result.json?.success) {
      toast({
        title: "Template save failed",
        description: describeTemplateErrors((result.json as any)?.errors) || envelopeMessage(result.status, result.json, "Template save failed"),
        variant: "destructive",
      });
      throw new Error("Template save failed.");
    }

    await queryClient.invalidateQueries({ queryKey: ["pbv2-option-group-templates"] });
    toast({ title: "Template saved", description: "Organization template is now available in the library." });
    setSaveTemplateGroupId(null);
  };

  const handleUpdateGroup = (groupId: string, updates: Partial<EditorOptionGroup>) => {
    if (!localTreeJson) return;
    const { patch } = createUpdateGroupPatch(localTreeJson, groupId, updates);
    const updatedTree = applyPatchToTree(localTreeJson, patch);
    applyTreeUpdate(updatedTree, 'handleUpdateGroup', setLocalTreeJson, setHasLocalChanges, setIsLocalDirty);
  };

  const handleDeleteGroup = (groupId: string) => {
    const group = editorModel.groups.find(g => g.id === groupId);
    setDeleteGroupTarget({ id: groupId, name: group?.name || 'this group' });
    setDeleteGroupConfirmOpen(true);
  };

  const handleConfirmDeleteGroup = () => {
    if (!deleteGroupTarget || !localTreeJson) return;
    const { patch } = createDeleteGroupPatch(localTreeJson, deleteGroupTarget.id);
    const updatedTree = applyPatchToTree(localTreeJson, patch);
    applyTreeUpdate(updatedTree, 'handleConfirmDeleteGroup', setLocalTreeJson, setHasLocalChanges, setIsLocalDirty);
    
    // Clear selection if deleted group was selected
    if (selectedGroupId === deleteGroupTarget.id) {
      setSelectedGroupId(null);
    }
    // Check if selected option was in deleted group (cascade cleanup)
    if (selectedOptionId) {
      const deletedGroup = editorModel.groups.find(g => g.id === deleteGroupTarget.id);
      if (deletedGroup?.optionIds.includes(selectedOptionId)) {
        setSelectedOptionId(null);
      }
    }
    
    toast({ title: "Group deleted" });
    setDeleteGroupConfirmOpen(false);
    setDeleteGroupTarget(null);
  };

  const handleReorderGroup = (fromIndex: number, toIndex: number) => {
    if (!localTreeJson) return;
    const { patch } = createReorderGroupsPatch(localTreeJson, fromIndex, toIndex);
    const updatedTree = applyPatchToTree(localTreeJson, patch);
    applyTreeUpdate(updatedTree, 'handleReorderGroup', setLocalTreeJson, setHasLocalChanges, setIsLocalDirty);
  };

  const handleAddOption = (groupId: string) => {
    if (!localTreeJson) return;
    const { patch, newOptionId } = createAddOptionPatch(localTreeJson, groupId);
    const updatedTree = applyPatchToTree(localTreeJson, patch);
    
    // DEV: Diagnostic logging for edge condition after patch
    if (import.meta.env.DEV) {
      const edges = Array.isArray((updatedTree as any)?.edges) ? (updatedTree as any).edges : [];
      const newEdges = edges.filter((e: any) => e.toNodeId === newOptionId);
      newEdges.forEach((e: any) => {
        console.log('[PBV2_EDGE_CONDITION_AFTER_ADD_OPTION]', {
          edgeId: e.id,
          status: e.status,
          conditionType: typeof e.condition,
          conditionOp: e.condition?.op,
          condition: e.condition,
        });
      });
    }
    
    applyTreeUpdate(updatedTree, 'handleAddOption', setLocalTreeJson, setHasLocalChanges, setIsLocalDirty);
    toast({ title: "Option added" });
  };

  const handleDeleteOption = (groupId: string, optionId: string) => {
    if (!localTreeJson) return;
    const { patch } = createDeleteOptionPatch(localTreeJson, optionId);
    const updatedTree = applyPatchToTree(localTreeJson, patch);
    applyTreeUpdate(updatedTree, 'handleDeleteOption', setLocalTreeJson, setHasLocalChanges, setIsLocalDirty);
    
    // Clear selection if deleted option was selected
    if (selectedOptionId === optionId) {
      setSelectedOptionId(null);
    }
    
    toast({ title: "Option deleted" });
  };

  const handleUpdateOption = (optionId: string, updates: any) => {
    if (!localTreeJson) return;
    const { patch } = createUpdateOptionPatch(localTreeJson, optionId, updates);
    const updatedTree = applyPatchToTree(localTreeJson, patch);
    applyTreeUpdate(updatedTree, 'handleUpdateOption', setLocalTreeJson, setHasLocalChanges, setIsLocalDirty);
  };

  const handleAddChoice = (optionId: string) => {
    if (!localTreeJson) return;
    const { patch } = createAddChoicePatch(localTreeJson, optionId);
    const updatedTree = applyPatchToTree(localTreeJson, patch);
    applyTreeUpdate(updatedTree, 'handleAddChoice', setLocalTreeJson, setHasLocalChanges, setIsLocalDirty);
  };

  const handleUpdateChoice = (optionId: string, choiceValue: string, updates: any) => {
    if (!localTreeJson) return;
    const { patch } = createUpdateChoicePatch(localTreeJson, optionId, choiceValue, updates);
    const updatedTree = applyPatchToTree(localTreeJson, patch);
    applyTreeUpdate(updatedTree, 'handleUpdateChoice', setLocalTreeJson, setHasLocalChanges, setIsLocalDirty);
  };

  const handleDeleteChoice = (optionId: string, choiceValue: string) => {
    if (!localTreeJson) return;
    const { patch } = createDeleteChoicePatch(localTreeJson, optionId, choiceValue);
    const updatedTree = applyPatchToTree(localTreeJson, patch);
    applyTreeUpdate(updatedTree, 'handleDeleteChoice', setLocalTreeJson, setHasLocalChanges, setIsLocalDirty);
  };

  const handleReorderChoice = (optionId: string, fromIndex: number, toIndex: number) => {
    if (!localTreeJson) return;
    const { patch } = createReorderChoicePatch(localTreeJson, optionId, fromIndex, toIndex);
    const updatedTree = applyPatchToTree(localTreeJson, patch);
    applyTreeUpdate(updatedTree, 'handleReorderChoice', setLocalTreeJson, setHasLocalChanges, setIsLocalDirty);
  };

  const handleUpdateNodePricing = (
    optionId: string,
    pricingImpact: any[]
  ) => {
    if (!localTreeJson) return;
    const { patch } = createUpdateNodePricingPatch(localTreeJson, optionId, pricingImpact);
    const updatedTree = applyPatchToTree(localTreeJson, patch);
    applyTreeUpdate(updatedTree, 'handleUpdateNodePricing', setLocalTreeJson, setHasLocalChanges, setIsLocalDirty);
  };

  const handleAddPricingRule = (
    optionId: string,
    rule: { mode: string; cents?: number; amountCents?: number; label?: string }
  ) => {
    if (!localTreeJson) return;
    const { patch } = createAddPricingRulePatch(localTreeJson, optionId, rule);
    const updatedTree = applyPatchToTree(localTreeJson, patch);
    applyTreeUpdate(updatedTree, 'handleAddPricingRule', setLocalTreeJson, setHasLocalChanges, setIsLocalDirty);
  };

  const handleDeletePricingRule = (optionId: string, ruleIndex: number) => {
    if (!localTreeJson) return;
    const { patch } = createDeletePricingRulePatch(localTreeJson, optionId, ruleIndex);
    const updatedTree = applyPatchToTree(localTreeJson, patch);
    applyTreeUpdate(updatedTree, 'handleDeletePricingRule', setLocalTreeJson, setHasLocalChanges, setIsLocalDirty);
  };

  const handleUpdatePricingV2Base = (base: { perSqftCents?: number; perPieceCents?: number; minimumChargeCents?: number }) => {
    if (!localTreeJson) return;
    const { patch } = createUpdatePricingV2BasePatch(localTreeJson, base);
    const updatedTree = applyPatchToTree(localTreeJson, patch);
    applyTreeUpdate(updatedTree, 'handleUpdatePricingV2Base', setLocalTreeJson, setHasLocalChanges, setIsLocalDirty);
  };

  const handleUpdatePricingV2UnitSystem = (unitSystem: 'imperial' | 'metric') => {
    if (!localTreeJson) return;
    const { patch } = createUpdatePricingV2UnitSystemPatch(localTreeJson, unitSystem);
    const updatedTree = applyPatchToTree(localTreeJson, patch);
    applyTreeUpdate(updatedTree, 'handleUpdatePricingV2UnitSystem', setLocalTreeJson, setHasLocalChanges, setIsLocalDirty);
  };

  const handleAddPricingV2Tier = (kind: 'qty' | 'sqft') => {
    if (!localTreeJson) return;
    const { patch } = createAddPricingV2TierPatch(localTreeJson, kind);
    const updatedTree = applyPatchToTree(localTreeJson, patch);
    applyTreeUpdate(updatedTree, 'handleAddPricingV2Tier', setLocalTreeJson, setHasLocalChanges, setIsLocalDirty);
  };

  const handleUpdatePricingV2Tier = (kind: 'qty' | 'sqft', index: number, tier: any) => {
    if (!localTreeJson) return;
    const { patch } = createUpdatePricingV2TierPatch(localTreeJson, kind, index, tier);
    const updatedTree = applyPatchToTree(localTreeJson, patch);
    applyTreeUpdate(updatedTree, 'handleUpdatePricingV2Tier', setLocalTreeJson, setHasLocalChanges, setIsLocalDirty);
  };

  const handleDeletePricingV2Tier = (kind: 'qty' | 'sqft', index: number) => {
    if (!localTreeJson) return;
    const { patch } = createDeletePricingV2TierPatch(localTreeJson, kind, index);
    const updatedTree = applyPatchToTree(localTreeJson, patch);
    applyTreeUpdate(updatedTree, 'handleDeletePricingV2Tier', setLocalTreeJson, setHasLocalChanges, setIsLocalDirty);
  };

  const handleUpdateProduct = (updates: any) => {
    if (!localTreeJson) return;
    const tree = JSON.parse(JSON.stringify(localTreeJson));
    if (updates.name !== undefined) tree.productName = updates.name;
    if (updates.category !== undefined) tree.category = updates.category;
    if (updates.sku !== undefined) tree.sku = updates.sku;
    if (updates.fulfillment !== undefined) tree.fulfillment = updates.fulfillment;
    if (updates.basePrice !== undefined) tree.basePrice = updates.basePrice;
    applyTreeUpdate(tree, 'handleUpdateProduct', setLocalTreeJson, setHasLocalChanges, setIsLocalDirty);
  };

  const handleUpdateOptionRules = (rules: ProductOptionRule[]) => {
    if (!localTreeJson) return;
    const tree = JSON.parse(JSON.stringify(localTreeJson));
    tree.rules = rules;
    delete tree.optionRules;
    applyTreeUpdate(tree, 'handleUpdateOptionRules', setLocalTreeJson, setHasLocalChanges, setIsLocalDirty);
  };

  const handleUpdatePricingMatrix = (pricingMatrix: ProductOptionPricingMatrix) => {
    if (!localTreeJson) return;
    const tree = JSON.parse(JSON.stringify(localTreeJson));
    if (pricingMatrix.dimensions.length === 0) {
      delete tree.pricingMatrix;
      if (tree.meta && typeof tree.meta === "object") delete tree.meta.pricingMatrix;
    } else {
      tree.pricingMatrix = pricingMatrix;
      if (tree.meta && typeof tree.meta === "object") delete tree.meta.pricingMatrix;
    }
    if (import.meta.env.DEV) {
      console.log("[PBV2_MATRIX_DIMENSION_UPDATE]", {
        dimensions: pricingMatrix.dimensions,
        rowCount: pricingMatrix.rows.length,
        wrotePricingMatrix: Boolean(tree.pricingMatrix),
        treeJsonDimensionsAfterUpdate: tree.pricingMatrix?.dimensions ?? null,
      });
    }
    applyTreeUpdate(tree, 'handleUpdatePricingMatrix', setLocalTreeJson, setHasLocalChanges, setIsLocalDirty);
  };

  const handleRepairPricingMatrix = () => {
    if (!localTreeJson) return;
    const result = sanitizePbv2PricingMatrix(localTreeJson);
    if (!result.changed) {
      toast({ title: "Pricing matrix is already clean" });
      return;
    }
    applyTreeUpdate(result.tree, 'handleRepairPricingMatrix', setLocalTreeJson, setHasLocalChanges, setIsLocalDirty);
    toast({
      title: "Invalid matrix references cleaned",
      description: `${result.changes.length} stale reference(s) removed.`,
    });
  };

  const handleSave = async () => {
    if (!localTreeJson) {
      toast({ title: "No tree data to save", variant: "destructive" });
      return;
    }
    if (pendingRepairsRef.current.length) {
      toast({ title: "Review automatic repairs before saving", variant: "destructive" });
      return;
    }

    // Local-only mode: No productId yet (new product not saved)
    if (!productId) {
      toast({ 
        title: "Saved locally", 
        description: "Options will be persisted when you save the product.",
      });
      return;
    }

    // CRITICAL: Set saving flag BEFORE any async work to bypass nav guard
    setIsSaving(true);
    isSavingRef.current = true;
    if (import.meta.env.DEV) {
      console.log('[PBV2_SAVE_START] isSaving=true, capturing tree snapshot');
    }

    // CRITICAL: Capture tree snapshot IMMEDIATELY before any state changes
    const treeSnapshot = localTreeJson;

    // Normalize + ensure rootNodeIds before PUT (client has authority over this field)
    const matrixSanitizer = sanitizePbv2PricingMatrix(normalizeTreeJson(treeSnapshot), { allowIncompleteMatrix: true });
    const pricingImpactNormalizer = normalizeTreePricingImpacts(matrixSanitizer.tree);
    const normalizedTree = pricingImpactNormalizer.tree;
    if (matrixSanitizer.changed || pricingImpactNormalizer.changed) {
      setLocalTreeJson(normalizedTree);
    }
    if (matrixSanitizer.changed) {
      toast({
        title: "Removed invalid matrix references",
        description: "Deleted options were cleaned from the pricing matrix before save.",
      });
    }
    const nodes = (normalizedTree as any)?.nodes || {};
    const edges = Array.isArray((normalizedTree as any)?.edges) ? (normalizedTree as any).edges : [];
    const nodeCount = Object.keys(nodes).length;
    const edgeCount = edges.length;
    const rootNodeIds = Array.isArray((normalizedTree as any)?.rootNodeIds) ? (normalizedTree as any).rootNodeIds : [];
    const rootCount = rootNodeIds.length;

    // Retained disabled definitions and GROUP nodes form an optionless runtime
    // tree, so only enabled runtime option nodes require roots.
    const schemaVersion = (normalizedTree as any)?.schemaVersion;
    const hasRuntimeOptions = hasEnabledRuntimeOptionNodesV2(normalizedTree);
    const isStructurallyValid = 
      schemaVersion === 2 &&
      typeof nodes === 'object' &&
      (!hasRuntimeOptions || (rootCount > 0 && rootNodeIds.every((rootId: string) => nodes[rootId] !== undefined)));

    if (!isStructurallyValid) {
      setIsSaving(false);
      isSavingRef.current = false;
      const issues = [];
      if (schemaVersion !== 2) issues.push(`schemaVersion=${schemaVersion} (expected 2)`);
      if (rootCount === 0 && hasRuntimeOptions) issues.push('rootNodeIds is empty for enabled runtime options');
      if (typeof nodes !== 'object') issues.push('nodes is not an object');
      const missingRoots = rootNodeIds.filter((id: string) => !nodes[id]);
      if (missingRoots.length > 0) issues.push(`missing root nodes: ${missingRoots.join(', ')}`);
      
      toast({ 
        title: "Cannot save: PBV2 tree payload is invalid", 
        description: issues.join('; '),
        variant: "destructive" 
      });
      console.error('[PBV2_SAVE_BLOCKED] Structural validation failed:', { schemaVersion, rootCount, nodeCount, issues });
      return;
    }

    // Count nodes by type to detect missing options/pricing
    const nodesByType: Record<string, number> = {};
    const nodesByKind: Record<string, number> = {};
    for (const node of Object.values(nodes) as any[]) {
      const nodeType = (node?.type || 'UNKNOWN').toUpperCase();
      const nodeKind = node?.kind || 'unknown';
      nodesByType[nodeType] = (nodesByType[nodeType] || 0) + 1;
      nodesByKind[nodeKind] = (nodesByKind[nodeKind] || 0) + 1;
    }

    // Check if tree has pricing config in meta
    const hasPricingV2 = !!(normalizedTree as any)?.meta?.pricingV2;
    const basePricingConfig = (normalizedTree as any)?.meta?.pricingV2?.base || null;

    // CRITICAL: Comprehensive payload debug logging
    console.log('[PBV2_SAVE_PAYLOAD_DEBUG]', {
      productId,
      schemaVersion: (normalizedTree as any)?.schemaVersion,
      rootNodeIdsLength: rootCount,
      nodeCount,
      edgeCount,
      nodesByType,
      nodesByKind,
      hasPricingV2,
      basePricingConfig,
      firstFiveNodeKeys: Object.keys(nodes).slice(0, 5),
      localTreeJsonType: typeof localTreeJson,
      localTreeJsonIsNull: localTreeJson === null,
    });

    // DEV-ONLY: Log PUT details before sending
    if (import.meta.env.DEV) {
      console.log('[PBV2 PUT] nodeCount', nodeCount, 'edgeCount', edgeCount, 'rootCount', rootCount);
      console.log('[PBV2 PUT] computedRootNodeIds', (normalizedTree as any)?.rootNodeIds);
      console.log('[PBV2 PUT] sendingRootNodeIds', (normalizedTree as any)?.rootNodeIds);
      console.log('[PBV2 PUT] body', { treeJson: normalizedTree });
    }

    try {
      const result = await apiJson<Pbv2TreeVersion>("PUT", `/api/products/${productId}/pbv2/draft`, { treeJson: normalizedTree, skipAutoActivation: appliedRepairsRef.current });

      if (!result.ok || result.json.success !== true) {
        throw new Error(envelopeMessage(result.status, result.json, "Failed to save draft"));
      }

      if (import.meta.env.DEV) {
        console.log('[PBV2_DRAFT_PUT] success:', { productId, nodeCount, edgeCount, rootCount });
      }
      
      // Handle activation result (auto_on_save mode)
      const activationAttempted = result.json.activationAttempted;
      const activationResult = result.json.activationResult;
      
      if (activationAttempted && activationResult) {
        if (activationResult.activated) {
          toast({ 
            title: "Saved and activated", 
            description: "Tree is now active and ready for pricing" 
          });
          // Invalidate product queries so pbv2ActiveTreeVersionId is current
          await queryClient.invalidateQueries({ queryKey: ["/api/products"] });
          if (productId) {
            await queryClient.invalidateQueries({ queryKey: ["/api/products", productId] });
            await queryClient.invalidateQueries({ queryKey: ["/api/products", productId, "pbv2/tree"] });
            await queryClient.invalidateQueries({ queryKey: ["/api/products", productId, "pbv2", "tree"] });
          }
        } else {
          // Saved but not activated
          const errorCode = activationResult.errorCode;
          if (errorCode === 'BASE_PRICE_MISSING') {
            toast({ 
              title: "Draft saved", 
              description: "Configure base pricing to activate for pricing",
              variant: "default",
              duration: 5000,
            });
          } else if (errorCode === 'VALIDATION_ERRORS') {
            toast({ 
              title: "Draft saved with warnings", 
              description: "Fix validation issues to activate",
              variant: "default",
              duration: 5000,
            });
          } else {
            toast({ 
              title: "Draft saved", 
              description: activationResult.message || "Not yet active for pricing",
              variant: "default",
            });
          }
        }
      } else {
        // Manual publish mode or no activation attempted
        toast({ title: "Draft saved" });
      }
      
      // Update the exact query cache entry before releasing the dirty lock. Otherwise
      // hydration can observe the stale pre-normalized draft and incorrectly tell the
      // user to save the repair again after this PUT already persisted it.
      queryClient.setQueryData(
        treeQueryKey,
        (old: any) => {
          if (!old?.data?.draft) return old;
          return {
            ...old,
            data: {
              ...old.data,
              draft: {
                ...old.data.draft,
                treeJson: normalizedTree,
              }
            }
          };
        }
      );

      setHasLocalChanges(false);
      setIsLocalDirty(false); // Clear dirty flag only after cache matches the persisted tree
      appliedRepairsRef.current = false;
      setIsSaving(false); // Release saving lock
      isSavingRef.current = false;

      if (import.meta.env.DEV) {
        console.log('[PBV2_SAVE_SUCCESS] isSaving=false, tree persisted with nodeCount=', nodeCount);
      }

      const refetchedTree = await treeQuery.refetch();

      // HARD FAIL CHECK: Verify draft exists after refetch
      const refetchedData = refetchedTree.data;
      if (!refetchedData?.data?.draft) {
        if (import.meta.env.DEV) {
          console.error('[PBV2_DRAFT_PUT] failed: draft row not found after save');
        }
        toast({ 
          title: "PBV2 draft did not persist", 
          description: "No DB row after save", 
          variant: "destructive" 
        });
        setHasLocalChanges(true); // Keep unsaved state
      }
    } catch (error: any) {
      if (import.meta.env.DEV) {
        console.error('[PBV2_DRAFT_PUT] failed:', error.message);
      }
      toast({ title: "Draft save failed", description: error.message, variant: "destructive" });
    } finally {
      // ALWAYS clear saving lock, even on error
      setIsSaving(false);
      isSavingRef.current = false;
      if (import.meta.env.DEV) {
        console.log('[PBV2_SAVE_COMPLETE] isSaving=false (finally block)');
      }
    }
  };

  const handlePublish = async () => {
    if (pendingRepairsRef.current.length) {
      toast({ title: "Review automatic repairs before publishing", variant: "destructive" });
      return;
    }
    if (!draft) {
      toast({ title: "No draft to publish", variant: "destructive" });
      return;
    }

    const matrixSanitizer = sanitizePbv2PricingMatrix(normalizeTreeJson(localTreeJson));
    const pricingImpactNormalizer = normalizeTreePricingImpacts(matrixSanitizer.tree);
    if (matrixSanitizer.changed || pricingImpactNormalizer.changed) {
      applyTreeUpdate(pricingImpactNormalizer.tree, 'handlePublishDraftRepair', setLocalTreeJson, setHasLocalChanges, setIsLocalDirty);
      toast({
        title: "Draft repaired",
        description: "Save the repaired draft before publishing.",
      });
      return;
    }

    // Run STRICT publish validation (not edit validation)
    const publishValidation = validateTreeForPublish(pricingImpactNormalizer.tree as any, DEFAULT_VALIDATE_OPTS);

    // Check for errors
    if (publishValidation.errors.length > 0) {
      toast({ 
        title: "Cannot publish", 
        description: `${publishValidation.errors.length} error(s) must be fixed first.`,
        variant: "destructive" 
      });
      return;
    }

    // If warnings exist, show confirmation
    if (publishValidation.warnings.length > 0) {
      setServerPublishWarnings(null);
      setConfirmOpen(true);
      return;
    }

    // No warnings, publish directly
    await performPublish(false);
  };

  const performPublish = async (confirmWarnings: boolean) => {
    if (!draft) return;

    try {
      const qs = confirmWarnings ? "?confirmWarnings=true" : "";
      const res = await fetch(`/api/pbv2/tree-versions/${draft.id}/publish${qs}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
      });

      const json = (await readJsonSafe(res)) as any;

      if (!res.ok) {
        // Phase 6: Check for base pricing error and provide actionable guidance
        const errorCode = json?.findings?.[0]?.code;
        if (errorCode === 'PBV2_E_BASE_PRICE_MISSING') {
          toast({ 
            title: "Base pricing required", 
            description: "Please configure at least one base pricing field ($/sqft, $/piece, or minimum charge) in the Base Pricing section below before publishing.",
            variant: "destructive",
            duration: 8000,
          });
          // Auto-scroll to Base Pricing section if available
          const basePricingSection = document.querySelector('[data-section="base-pricing"]');
          if (basePricingSection) {
            basePricingSection.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }
          return;
        }
        throw new Error(envelopeMessage(res.status, json, "Publish failed"));
      }

      if (json?.requiresWarningsConfirm && Array.isArray(json?.findings)) {
        const warnings = json.findings.filter((finding: Finding) => finding?.severity === "WARNING");
        setServerPublishWarnings(warnings);
        setConfirmOpen(true);
        return;
      }

      toast({ title: "Published successfully" });
      setHasLocalChanges(false);
      setConfirmOpen(false);
      setServerPublishWarnings(null);
      
      // Refetch tree versions to get updated status
      await treeQuery.refetch();
      
      // CRITICAL: Invalidate products query so pbv2ActiveTreeVersionId is current
      // This ensures add-item flows see the active tree and don't get 400 errors
      await queryClient.invalidateQueries({ queryKey: ["/api/products"] });
      if (productId) {
        await queryClient.invalidateQueries({ queryKey: ["/api/products", productId] });
        await queryClient.invalidateQueries({ queryKey: ["/api/products", productId, "pbv2/tree"] });
        await queryClient.invalidateQueries({ queryKey: ["/api/products", productId, "pbv2", "tree"] });
      }
    } catch (error: any) {
      toast({ title: "Publish failed", description: error.message, variant: "destructive" });
    }
  };

  const handleExportJson = () => {
    if (!localTreeJson) return;
    const dataStr = "data:text/json;charset=utf-8," + encodeURIComponent(stringifyPbv2TreeJson(localTreeJson));
    const downloadAnchorNode = document.createElement('a');
    downloadAnchorNode.setAttribute("href", dataStr);
    downloadAnchorNode.setAttribute("download", `pbv2-tree-${productId}.json`);
    document.body.appendChild(downloadAnchorNode);
    downloadAnchorNode.click();
    downloadAnchorNode.remove();
    toast({ title: "JSON exported" });
  };

  const handleImportJson = () => {
    setJsonImportOpen(true);
    setJsonImportText("");
  };

  const handleConfirmImportJson = () => {
    try {
      const parsed = JSON.parse(jsonImportText);
      setLocalTreeJson(parsed);
      setHasLocalChanges(true);
      setJsonImportOpen(false);
      toast({ title: "JSON imported - remember to save" });
    } catch (err) {
      toast({ title: "Invalid JSON", description: String(err), variant: "destructive" });
    }
  };

  // Loading state for existing products only
  if (productId && treeQuery.isLoading) {
    return <div className="p-8 text-center text-slate-400">Loading PBV2 tree...</div>;
  }
  if (requestedDraftLoadError) {
    return (
      <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-4 text-sm text-amber-200">
        PBV2 draft tree {requestedDraftTreeVersionId} could not be loaded for this product. Return to Product Intake Review or reload the full draft editor.
      </div>
    );
  }

  // Render UI once localTreeJson is initialized (seed tree or draft)
  // Never get stuck in "Initializing" - the useEffect above seeds the tree

  const canPublish = validationResult.errors.length === 0 && hasLocalChanges === false && pendingRepairs.length === 0;

  return (
    <>
      {pendingRepairs.length > 0 && (
        <div className="m-4 rounded-md border border-amber-500/60 bg-amber-500/10 p-4 text-sm text-amber-100" role="status">
          <strong>Automatic compatibility repairs proposed</strong>
          <p className="mt-1">These changes have not been saved. Review each change before applying them to this draft.</p>
          <ul className="mt-2 max-h-56 list-disc overflow-auto pl-5">
            {pendingRepairs.map((repair, index) => (
              <li key={`${repair.path}-${index}`} className="break-all">
                {repair.path}: {JSON.stringify(repair.before) ?? "missing"} → {JSON.stringify(repair.after) ?? "missing"}
              </li>
            ))}
          </ul>
          <Button className="mt-3" type="button" onClick={() => {
            const repaired = normalizeTreePricingImpacts(
              sanitizePbv2PricingMatrix(normalizeTreeJson(localTreeJson), { allowIncompleteMatrix: true }).tree,
            ).tree;
            pendingRepairsRef.current = [];
            setPendingRepairs([]);
            appliedRepairsRef.current = true;
            applyTreeUpdate(repaired, 'applyHydrationRepairs', setLocalTreeJson, setHasLocalChanges, setIsLocalDirty);
          }}>Apply reviewed repairs to draft</Button>
        </div>
      )}
      <ProductIntakeDraftContextPanel treeJson={localTreeJson} />
      {localTreeJson ? <BlankCoroplastPricingEditor tree={localTreeJson as OptionTreeV2} productName={editorModel.productMeta.name}
        onUpdate={(tree) => applyTreeUpdate(tree, "blankCoroplastPricing", setLocalTreeJson, setHasLocalChanges, setIsLocalDirty)} /> : null}

      {/* Product Images — full-width section above options builder */}
      <div>
        <ProductImagesSection
          productId={productId ?? null}
          legacyImages={(localTreeJson as any)?.meta?.productImages ?? []}
        />
      </div>

      <PBV2ProductBuilderLayout
        editorModel={editorModel}
        treeJson={localTreeJson}
        selectedGroupId={selectedGroupId}
        selectedOptionId={selectedOptionId}
        onSelectGroup={setSelectedGroupId}
        onSelectOption={setSelectedOptionId}
        onAddGroup={handleAddGroup}
        onImportTemplate={() => setTemplateLibraryOpen(true)}
        onSaveGroupAsTemplate={handleOpenSaveGroupAsTemplate}
        onDeleteGroup={handleDeleteGroup}
        onReorderGroup={handleReorderGroup}
        onAddOption={handleAddOption}
        onDeleteOption={handleDeleteOption}
        onUpdateGroup={handleUpdateGroup}
        onUpdateOption={handleUpdateOption}
        onAddChoice={handleAddChoice}
        onUpdateChoice={handleUpdateChoice}
        onDeleteChoice={handleDeleteChoice}
        onReorderChoice={handleReorderChoice}
        onUpdateNodePricing={handleUpdateNodePricing}
        onAddPricingRule={handleAddPricingRule}
        onDeletePricingRule={handleDeletePricingRule}
        onUpdatePricingV2Base={handleUpdatePricingV2Base}
        onUpdatePricingV2UnitSystem={handleUpdatePricingV2UnitSystem}
        onAddPricingV2Tier={handleAddPricingV2Tier}
        onUpdatePricingV2Tier={handleUpdatePricingV2Tier}
        onDeletePricingV2Tier={handleDeletePricingV2Tier}
        onUpdateOptionRules={handleUpdateOptionRules}
        onUpdatePricingMatrix={handleUpdatePricingMatrix}
        onRepairPricingMatrix={handleRepairPricingMatrix}
        onUpdateProduct={handleUpdateProduct}
        onSave={handleSave}
        onPublish={handlePublish}
        onExportJson={handleExportJson}
        onImportJson={handleImportJson}
      />

      <TemplateLibraryDialog
        open={templateLibraryOpen}
        onOpenChange={setTemplateLibraryOpen}
        onImport={handleImportTemplate}
      />

      <SaveOptionGroupTemplateDialog
        open={!!saveTemplateGroupId}
        groupName={editorModel.groups.find((group) => group.id === saveTemplateGroupId)?.name}
        onOpenChange={(open) => {
          if (!open) setSaveTemplateGroupId(null);
        }}
        onSave={handleSaveGroupAsTemplate}
      />

      <ConfirmationModal
        open={deleteGroupConfirmOpen}
        onOpenChange={setDeleteGroupConfirmOpen}
        title="Delete Group"
        description={`Are you sure you want to delete "${deleteGroupTarget?.name}"? This will also delete all options in this group.`}
        confirmLabel="Delete"
        onConfirm={handleConfirmDeleteGroup}
        variant="danger"
      />

      <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DialogContent className="bg-[#1e293b] border-[#334155] text-slate-200">
          <DialogHeader>
            <DialogTitle className="text-slate-100">Publish with Warnings?</DialogTitle>
            <DialogDescription className="text-slate-300">
              {(serverPublishWarnings ?? validationResult.warnings).length} warning(s) found. Publishing will make this tree ACTIVE.
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-60 overflow-y-auto space-y-2">
            {(serverPublishWarnings ?? validationResult.warnings).map((w, i) => (
              <div key={i} className="text-sm text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded p-2">
                {w.message}
              </div>
            ))}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => { setConfirmOpen(false); setServerPublishWarnings(null); }}>
              Cancel
            </Button>
            <Button onClick={() => performPublish(true)} className="bg-blue-600 hover:bg-blue-700">
              Confirm Publish
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={jsonImportOpen} onOpenChange={setJsonImportOpen}>
        <DialogContent className="bg-[#1e293b] border-[#334155] text-slate-200 max-w-3xl">
          <DialogHeader>
            <DialogTitle className="text-slate-100">Import JSON</DialogTitle>
            <DialogDescription className="text-slate-300">
              Paste PBV2 tree JSON. This will replace the current draft (you can revert if not saved).
            </DialogDescription>
          </DialogHeader>
          <Textarea
            value={jsonImportText}
            onChange={(e) => setJsonImportText(e.target.value)}
            className="font-mono text-sm h-96 bg-[#0f172a] border-[#334155] text-slate-100"
            placeholder="{&#10;  &quot;status&quot;: &quot;DRAFT&quot;,&#10;  &quot;rootNodeIds&quot;: [...],&#10;  ...&#10;}"
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setJsonImportOpen(false)}>
              Cancel
            </Button>
            <Button onClick={handleConfirmImportJson} className="bg-blue-600 hover:bg-blue-700">
              Import
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
