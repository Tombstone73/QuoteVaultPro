
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useParams, useNavigate, useSearchParams } from "react-router-dom";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useNavigationGuard } from "@/contexts/NavigationGuardContext";
import { useWorkspaceTitle } from "@/features/workspaces/WorkspaceTitle";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { insertProductSchema, type Product, type InsertProduct, type UpdateProduct } from "@shared/schema";
import type { ProductIntakeDraftLink } from "@shared/productIntakeWizardSchemas";
import { useProductBuilderDraft } from "@/hooks/useProductBuilderDraft";
import { useMaterials } from "@/hooks/useMaterials";
import { usePricingFormulas } from "@/hooks/usePricingFormulas";
import SplitWorkspace from "@/components/SplitWorkspace";
import { Form, FormControl, FormField, FormItem } from "@/components/ui/form";
import { ProductForm } from "@/components/ProductForm";
import { useProductTypes, type ProductType } from '../hooks/useProductTypes';
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/useAuth";
import { getDefaultFormula, getProfile, type FlatGoodsConfig } from "@shared/pricingProfiles";
import type { Pbv2TierBasis } from "@shared/optionTreeV2";
import { hasEnabledRuntimeOptionNodesV2 } from "@shared/optionTreeV2";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { ChevronRight, Copy, RotateCcw, Save } from "lucide-react";
import PBV2ProductBuilderSectionV2 from "@/components/PBV2ProductBuilderSectionV2";
import { ensureRootNodeIds, normalizeTreeJson } from "@/lib/pbv2/pbv2ViewModel";
import { PricingValidationPanel, type RollPricingPreview } from "@/components/pbv2/builder-v2/PricingValidationPanel";
import { ProductIntakeDraftBanner } from "@/components/ProductIntakeDraftBanner";
import { sanitizePbv2PricingMatrix } from "@shared/pbv2/pricingMatrixSanitizer";
import { resolveRequestedDraftEditorContext } from "@/lib/pbv2/requestedDraftEditorHydration";
import {
  buildProductAiParsingDescriptionContext,
  hasExistingAiParsingDescription,
  normalizeGeneratedAiParsingDescriptionResponse,
  type ProductAiParsingDescriptionMode,
} from "@/lib/productAiParsingDescription";
import { ProductActiveStatusHeaderControl } from "@/components/products/ProductActiveStatusHeaderControl";
import { completeDeferredProductLifecycle, isolateProductEditorLifecycleChange } from "@/lib/productEditorLifecycleSave";
import { parseHourlyRate, submitLiveProductSave } from "@/lib/productEditorLiveSave";
import { readConfiguredHourlyRate } from "@shared/hourlyServicePricing";

interface ProductFormData extends Omit<InsertProduct, 'optionsJson'> {
  pricingProfileKey: string;
  pricingProfileConfig: FlatGoodsConfig | null;
  pricingFormulaId: string | null;
  hourlyRateInput?: string;
}

const productEditorFormSchema = insertProductSchema.extend({ hourlyRateInput: z.string().optional() })
  .superRefine(({ pricingProfileKey, hourlyRateInput }, context) => {
    if (pricingProfileKey === "hourly" && hourlyRateInput !== undefined && parseHourlyRate(hourlyRateInput) === null) {
      context.addIssue({
        code: "custom", path: ["hourlyRateInput"],
        message: "Enter an hourly rate of zero or more with up to two decimal places.",
      });
    }
  });

function productEditorRevision(product: Product) {
  return { id: product.id, isActive: product.isActive, updatedAt: new Date(product.updatedAt).toISOString(), activeTreeId: product.pbv2ActiveTreeVersionId };
}

type ProductEditorSaveResult = {
  product: Product;
  deferredLifecycle: { desiredIsActive: boolean } | null;
  atomicLive?: "versioned" | "unversioned";
  savedDraftId?: string;
};

const PRODUCT_TYPE_LEGACY_ALIASES: Record<string, string> = {
  board: "pt_sheet",
  boards: "pt_sheet",
  foam_board: "pt_sheet",
  foamboard: "pt_sheet",
  sheet: "pt_sheet",
  sheets: "pt_sheet",
  roll: "pt_roll",
  rolls: "pt_roll",
  wide_roll: "pt_roll",
  digital: "pt_digital",
  digital_print: "pt_digital",
  finishing: "pt_finishing",
  finish: "pt_finishing",
  offset: "pt_offset",
  offset_print: "pt_offset",
  signage: "pt_signage",
  signs: "pt_signage",
  wide_format: "pt_wide_format",
};

function normalizeProductTypeLookupKey(value: string): string {
  return value.trim().toLowerCase().replace(/[\s-]+/g, "_");
}

function mapProductTypeIdForInitialHydration(
  rawProductTypeId: string | null | undefined,
  productTypes: ProductType[] | undefined,
): string | undefined {
  if (!rawProductTypeId) return undefined;

  const rawValue = String(rawProductTypeId).trim();
  if (!rawValue) return undefined;
  if (!Array.isArray(productTypes) || productTypes.length === 0) return rawValue;
  if (productTypes.some((type) => type.id === rawValue)) return rawValue;

  const normalizedRaw = normalizeProductTypeLookupKey(rawValue);
  const caseInsensitiveIdMatch = productTypes.find((type) => normalizeProductTypeLookupKey(type.id) === normalizedRaw);
  if (caseInsensitiveIdMatch) return caseInsensitiveIdMatch.id;

  const nameMatch = productTypes.find((type) => normalizeProductTypeLookupKey(type.name) === normalizedRaw);
  if (nameMatch) return nameMatch.id;

  const aliasTargetId = PRODUCT_TYPE_LEGACY_ALIASES[normalizedRaw];
  if (aliasTargetId && productTypes.some((type) => type.id === aliasTargetId)) {
    return aliasTargetId;
  }

  return rawValue;
}

function getNumericFormulaVariables(config: unknown): Record<string, number> {
  if (!config || typeof config !== "object" || Array.isArray(config)) return {};
  const rawVariables = (config as Record<string, any>).formulaVariables;
  if (!rawVariables || typeof rawVariables !== "object" || Array.isArray(rawVariables)) return {};

  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(rawVariables)) {
    const numeric = Number(value);
    if (key && Number.isFinite(numeric)) out[key] = numeric;
  }
  return out;
}

function getTreeNumericFormulaVariables(treeJson: unknown): Record<string, number> {
  if (!treeJson || typeof treeJson !== "object" || Array.isArray(treeJson)) return {};
  const meta = (treeJson as Record<string, any>).meta;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return {};
  return {
    ...getNumericFormulaVariables({ formulaVariables: meta.pricingFormulaVariables }),
    ...getNumericFormulaVariables({ formulaVariables: meta.formulaVariables }),
  };
}

function mergeProductPricingMetaIntoPbv2Tree(treeJson: unknown, productValues: ProductFormData): unknown {
  if (!treeJson || typeof treeJson !== "object" || Array.isArray(treeJson)) return treeJson;

  const pricingProfileKey = productValues.pricingProfileKey || "default";
  const profile = getProfile(pricingProfileKey);
  const pricingFormula = String(productValues.pricingFormula || profile.defaultFormula || getDefaultFormula(pricingProfileKey) || "").trim();
  // Product configuration overrides legacy tree metadata, but an editor save
  // must never erase deterministic compiler variables before they are hydrated.
  const formulaVariables = {
    ...getTreeNumericFormulaVariables(treeJson),
    ...getNumericFormulaVariables(productValues.pricingProfileConfig),
  };

  return {
    ...(treeJson as Record<string, any>),
    meta: {
      ...((treeJson as any).meta || {}),
      pricingProfileKey,
      pricingFormula,
      ...(pricingProfileKey === "hourly" ? {
        billingUnit: { kind: "hour", selectionKey: "hours", step: 0.25 },
      } : {}),
      formulaVariables,
      pricingFormulaVariables: formulaVariables,
    },
  };
}

const ProductEditorPage = () => {
  const DEBUG_NAV_GUARD = true; // Temporary debug flag
  
  const { productId } = useParams<{ productId: string }>();
  const [searchParams] = useSearchParams();
  const requestedDraftTreeVersionId = searchParams.get("draftTreeVersionId");
  const navigate = useNavigate();
  const { toast } = useToast();
  const auth = useAuth();
  const isNewProduct = !productId;
  const [lastSavedAt, setLastSavedAt] = useState<Date | null>(null);
  const lastLoadedRef = useRef<ProductFormData | null>(null);
  const [duplicateOpen, setDuplicateOpen] = useState(false);
  const [aiParsingDescriptionConfirmOpen, setAiParsingDescriptionConfirmOpen] = useState(false);
  
  // Single-flight guard: Prevent duplicate product creation from rapid clicks
  const saveInFlightRef = useRef<boolean>(false);
  // Idempotency: Once product is created, store ID to prevent duplicate creates
  const createdProductIdRef = useRef<string | null>(null);
  const savedRepairDraftRef = useRef<{ productId: string; draftId: string } | null>(null);
  // One-shot bypass: Allow save-driven navigation without guard prompt
  const allowNextNavRef = useRef<boolean>(false);
  
  // Track PBV2 state for persistence
  const [pbv2State, setPbv2State] = useState<{ treeJson: unknown; hasChanges: boolean; draftId: string | null; isSaving?: boolean } | null>(null);
  const [pbv2ResetKey, setPbv2ResetKey] = useState(0);
  const pbv2TreeProviderRef = useRef<{ getCurrentTree: () => unknown | null; getSourceVersion: () => {id: string; updatedAt: string} | null; getPendingRepairs: () => Array<{ path: string }>; hasAppliedRepairs: () => boolean; updateTreeMeta: (metaUpdates: Record<string, unknown>) => void } | null>(null);
  const pbv2ClearDirtyRef = useRef<(() => void) | null>(null);
  
  // Track pricing engine dirty state
  const [engineDirty, setEngineDirty] = useState(false);
  const [pricingEngine, setPricingEngine] = useState<"formulaLibrary" | "pricingProfile" | "pricingFormula">("pricingProfile");
  const [pbv2PricingMode, setPbv2PricingMode] = useState<"basic" | "advanced">("basic");
  const [rollPricingPreview, setRollPricingPreview] = useState<RollPricingPreview | null>(null);
  const handleRollPricingPreviewChange = React.useCallback((next: RollPricingPreview | null) => {
    setRollPricingPreview((current) => JSON.stringify(current) === JSON.stringify(next) ? current : next);
  }, []);

  // Track PBV2 tree meta (shippingConfig, productImages, pricingV2) for ProductForm
  const [treeMeta, setTreeMeta] = useState<{
    shippingConfig?: any;
    productImages?: any[];
    pricingV2?: any;
    geometry?: { trimAllowance?: number; trimAllowanceX?: number; trimAllowanceY?: number };
    formulaVariables?: Record<string, number>;
    pricingFormulaVariables?: Record<string, number>;
    pricingProfileKey?: string;
    pricingFormula?: string;
    productIntake?: any;
  }>({});

  // Track PBV2 pricing/validation data for page-level pricing panel
  const [pbv2PricingData, setPbv2PricingData] = useState<{
    pricingPreview: { addOnCents: number; breakdown: Array<{ label: string; cents: number }> } | null;
    weightPreview: { totalOz: number; breakdown: Array<{ label: string; oz: number }> } | null;
    findings: any[];
  }>({
    pricingPreview: null,
    weightPreview: null,
    findings: []
  });

  const { data: product, isLoading, refetch: refetchProduct } = useQuery<Product>({
    queryKey: ["/api/products", productId],
    enabled: !isNewProduct,
  });

  useWorkspaceTitle(isNewProduct ? "New Product" : product?.name || (isLoading ? "Loading Product" : "Product unavailable"));
  const { data: productIntakeDraftLink } = useQuery<ProductIntakeDraftLink | null>({
    queryKey: ["/api/admin/product-intake-wizard/products", productId, "draft-link"],
    enabled: !isNewProduct && Boolean(productId),
    queryFn: async () => {
      const response = await apiRequest("GET", `/api/admin/product-intake-wizard/products/${productId}/draft-link`);
      const json = await response.json();
      return json.data as ProductIntakeDraftLink | null;
    },
  });

  const form = useForm<ProductFormData>({
    resolver: zodResolver(productEditorFormSchema),
    defaultValues: {
      name: "",
      shopName: null,
      description: "",
      aiParsingDescription: null,
      aiParsingDescriptionLinkedToDescription: false,
      category: "",
      pricingFormula: "",
      pricingMode: "area",
      measurementMode: "dimensions_required",
      workflowIntent: "standard_production",
      allowZeroPrice: false,
      pricingProfileKey: "default",
      pricingProfileConfig: null,
      pricingFormulaId: null,
      isService: false,
      artworkPolicy: "not_required",
      primaryMaterialId: null,
      optionTreeJson: null,
      storeUrl: "",
      showStoreLink: true,
      storefrontVisible: true,
      portalOrderable: false,
      thumbnailUrls: [],
      priceBreaks: { enabled: false, type: "quantity", tiers: [] },
      useNestingCalculator: false,
      sheetWidth: null,
      sheetHeight: null,
      materialType: "sheet",
      minPricePerItem: null,
      nestingVolumePricing: { enabled: false, tiers: [] },
      isActive: true,
      requiresProductionJob: true,
      requiresProofApproval: false,
      isTaxable: true,
    },
  });

  const materialsQuery = useMaterials();
  const materials = materialsQuery.data;
  const materialNamesById = useMemo(
    () => Object.fromEntries((materials ?? []).map((material) => [material.id, material.name])),
    [materials],
  );
  const { data: pricingFormulas } = usePricingFormulas();
  const { data: productTypes, isError: productTypesError } = useProductTypes();
  const draft = useProductBuilderDraft({ form, materials, pricingFormulas });
  const initializedProductFormRef = useRef<ReturnType<typeof productEditorRevision> | null>(null);
  const requestedDraftEditorContext = useMemo(() => resolveRequestedDraftEditorContext({
    requestedDraftTreeVersionId,
    productIntake: treeMeta.productIntake,
    pricingProfileConfig: form.getValues("pricingProfileConfig"),
  }), [requestedDraftTreeVersionId, treeMeta.productIntake, form]);

  useEffect(() => {
    if (!requestedDraftEditorContext) return;
    const currentConfig = form.getValues("pricingProfileConfig");
    if (JSON.stringify(currentConfig ?? null) !== JSON.stringify(requestedDraftEditorContext.pricingProfileConfig)) {
      form.setValue("pricingProfileConfig", requestedDraftEditorContext.pricingProfileConfig as FlatGoodsConfig, { shouldDirty: false });
    }
    if (form.getValues("pricingProfileKey") !== requestedDraftEditorContext.pricingProfileKey) {
      form.setValue("pricingProfileKey", requestedDraftEditorContext.pricingProfileKey, { shouldDirty: false });
    }
  }, [form, requestedDraftEditorContext]);

  const buildAiParsingDescriptionContext = (mode: ProductAiParsingDescriptionMode) => {
    const values = form.getValues();
    return buildProductAiParsingDescriptionContext({
      mode,
      productId,
      values,
      productTypes,
      currentTree: pbv2TreeProviderRef.current?.getCurrentTree() ?? null,
      fallbackTree: pbv2State?.treeJson ?? null,
    });
  };

  const aiParsingDescriptionMutation = useMutation({
    mutationFn: async (mode: ProductAiParsingDescriptionMode) => {
      const response = await apiRequest("POST", "/api/products/ai-parsing-description/generate", buildAiParsingDescriptionContext(mode));
      const json = await response.json();
      return normalizeGeneratedAiParsingDescriptionResponse(json);
    },
    onSuccess: (data) => {
      form.setValue("aiParsingDescriptionLinkedToDescription", false, { shouldDirty: true });
      form.setValue("aiParsingDescription", data.generatedDescription, { shouldDirty: true, shouldTouch: true });
      toast({
        title: "AI parsing description generated",
        description: "Review and edit the generated guidance before saving the product.",
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Generation failed",
        description: error.message || "Try again after adding more product context.",
        variant: "destructive",
      });
    },
  });

  const requestAiParsingDescription = () => {
    if (aiParsingDescriptionMutation.isPending) return;
    if (hasExistingAiParsingDescription(form.getValues("aiParsingDescription"))) {
      setAiParsingDescriptionConfirmOpen(true);
      return;
    }
    aiParsingDescriptionMutation.mutate("new");
  };

  useEffect(() => {
    initializedProductFormRef.current = null;
  }, [productId]);

  // Load product data when editing
  useEffect(() => {
    const productTypeLookupReady = Array.isArray(productTypes) || productTypesError;
    if (product && !isNewProduct && productTypeLookupReady) {
      const revision = productEditorRevision(product);
      const initialized = initializedProductFormRef.current;
      if (initialized?.id === revision.id && initialized.updatedAt === revision.updatedAt &&
          initialized.activeTreeId === revision.activeTreeId) return;

      if (form.formState.isDirty || pbv2State?.hasChanges || engineDirty) {
        if (import.meta.env.DEV) {
          console.warn("[ProductEditorPage] Skipping product hydration because the form is already dirty", {
            productId: product.id,
          });
        }
        return;
      }

      // DEV-ONLY: Log what we received from API
      if (import.meta.env.DEV && (product as any).optionTreeJson) {
        const loadedTree = (product as any).optionTreeJson;
        const nodeCount = typeof loadedTree === 'object' && !Array.isArray(loadedTree)
          ? Object.keys(loadedTree.nodes || {}).length
          : 0;
        console.log("[ProductEditorPage] Loading product with optionTreeJson:", {
          type: typeof loadedTree,
          nodeCount,
          isString: typeof loadedTree === 'string',
          preview: typeof loadedTree === 'string' ? loadedTree.slice(0, 100) : null,
          schemaVersion: loadedTree?.schemaVersion,
        });
      }
      
      const nextValues: ProductFormData = {
        name: product.name,
        shopName: product.shopName || null,
        description: product.description || "",
        aiParsingDescription: product.aiParsingDescription || null,
        aiParsingDescriptionLinkedToDescription: product.aiParsingDescriptionLinkedToDescription ?? false,
        category: product.category || "",
        pricingFormula: product.pricingFormula || "",
        pricingMode: product.pricingMode || "area",
        measurementMode: product.measurementMode || "dimensions_required",
        workflowIntent: product.workflowIntent || "standard_production",
        allowZeroPrice: product.allowZeroPrice ?? false,
        pricingProfileKey: product.pricingProfileKey || "default",
        pricingProfileConfig: product.pricingProfileConfig as FlatGoodsConfig | null,
        pricingFormulaId: product.pricingFormulaId || null,
        isService: product.isService || false,
        artworkPolicy: (product as any).artworkPolicy || "not_required",
        primaryMaterialId: product.primaryMaterialId || null,
        optionTreeJson: (product as any).optionTreeJson ?? null,
        storeUrl: product.storeUrl || "",
        showStoreLink: product.showStoreLink ?? true,
        storefrontVisible: product.storefrontVisible ?? false,
        portalOrderable: product.portalOrderable ?? false,
        isActive: product.isActive ?? true,
        productTypeId: mapProductTypeIdForInitialHydration(product.productTypeId, productTypes),
        requiresProductionJob: product.requiresProductionJob ?? true,
        requiresProofApproval: product.requiresProofApproval ?? false,
        isTaxable: product.isTaxable ?? true,
      };
      lastLoadedRef.current = nextValues;
      form.reset(nextValues);
      initializedProductFormRef.current = revision;
      
      // Hydrate pricing engine selection from product
      const loadedEngine = (product as any).pricingEngine || "pricingProfile";
      setPricingEngine(loadedEngine);
      setEngineDirty(false); // Clear engine dirty on load

      const loadedProfileKey = product.pricingProfileKey || "default";
      const loadedFormula = String(product.pricingFormula || "").trim();
      const profile = getProfile(loadedProfileKey);
      const defaultFormula = String(profile.defaultFormula || getDefaultFormula(loadedProfileKey)).trim();
      const hasCustomFormula = loadedFormula.length > 0 && loadedFormula !== defaultFormula;
      const hasFormulaLibrarySelection = Boolean(product.pricingFormulaId);
      setPbv2PricingMode(hasCustomFormula || hasFormulaLibrarySelection ? "advanced" : "basic");
      
      if (import.meta.env.DEV) {
        console.log('[ProductEditor] Loaded pricingEngine:', loadedEngine);
      }
      
      // DEV: Verify form is not dirty after reset
      if (import.meta.env.DEV) {
        // Check dirty state on next tick (after reset completes)
        setTimeout(() => {
          console.log('[ProductEditorPage] After load reset: isDirty=', form.formState.isDirty);
        }, 0);
      }
    }
  }, [product, isNewProduct, form, form.formState.isDirty, productTypes, productTypesError]);

  useEffect(() => {
    // For new products, keep a discard baseline so "Discard" works.
    if (isNewProduct) {
      lastLoadedRef.current = form.getValues();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isNewProduct]);

  // Derived dirty state: combine RHF form dirty + PBV2 dirty + engine dirty
  // CRITICAL: hasUnsavedChanges is SINGLE SOURCE OF TRUTH for all dirty state
  // Exclude PBV2 changes when isSaving=true to prevent guard during save
  const hasUnsavedChanges = form.formState.isDirty || ((pbv2State?.hasChanges ?? false) && !(pbv2State?.isSaving ?? false)) || engineDirty;
  
  // DEV: Log dirty state changes
  useEffect(() => {
    if (import.meta.env.DEV) {
      console.log('[ProductEditor] Dirty state update:', {
        hasUnsavedChanges,
        rhfDirty: form.formState.isDirty,
        pbv2Dirty: pbv2State?.hasChanges ?? false,
        engineDirty,
        pbv2Saving: pbv2State?.isSaving ?? false,
        location: location.pathname
      });
    }
  }, [hasUnsavedChanges, form.formState.isDirty, pbv2State?.hasChanges, engineDirty, pbv2State?.isSaving, location.pathname]);
  
  // Use ref to prevent stale closure in guard function
  const hasUnsavedChangesRef = useRef(hasUnsavedChanges);
  useEffect(() => {
    hasUnsavedChangesRef.current = hasUnsavedChanges;
  }, [hasUnsavedChanges]);

  // Browser-level protection: warn on tab close/refresh if unsaved changes
  // CRITICAL: Do NOT block when isSaving=true (PBV2 save in progress)
  // TODO: When migrating to Data Router (RouterProvider + createBrowserRouter),
  // replace this with official useBlocker hook and errorElement boundaries.
  // See: https://reactrouter.com/en/main/hooks/use-blocker
  useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      // Check isSaving flag from pbv2State - do NOT block during save
      const isSaving = pbv2State?.isSaving ?? false;
      if (hasUnsavedChanges && !isSaving) {
        e.preventDefault();
        e.returnValue = ''; // Chrome requires returnValue to be set
      }
    };

    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [hasUnsavedChanges, pbv2State?.isSaving]);

  // In-app navigation guard: register with NavigationGuardContext
  const { registerGuard, guardedNavigate, notifyGuardChanged } = useNavigationGuard();
  useEffect(() => { notifyGuardChanged?.(); }, [hasUnsavedChanges, notifyGuardChanged]);
  useEffect(() => {
    const unregister = registerGuard(
      (targetPath) => {
        // CRITICAL: Check bypass FIRST before checking dirty state
        // Save sets allowNextNavRef.current = true to skip guard
        if (allowNextNavRef.current) {
          allowNextNavRef.current = false; // One-shot: clear immediately
          if (import.meta.env.DEV) {
            console.log('[NAV_GUARD] ProductEditor guard: bypass (save navigation)', { targetPath });
          }
          return false; // Allow navigation without prompt
        }
        
        // Read from ref to avoid stale closure
        const dirty = hasUnsavedChangesRef.current;
        
        if (import.meta.env.DEV) {
          const decision = dirty ? 'confirm' : 'allow';
          console.log('[NAV_GUARD] ProductEditor guard called', { 
            targetPath, 
            dirty, 
            decision,
            rhfDirty: form.formState.isDirty,
            pbv2Dirty: pbv2State?.hasChanges ?? false,
            pbv2Saving: pbv2State?.isSaving ?? false
          });
        }
        
        if (!dirty) {
          if (import.meta.env.DEV) {
            console.log('[GUARD] ProductEditor guard: allow (no changes)');
          }
          return false; // Allow navigation
        }
        if (import.meta.env.DEV) {
          console.log('[GUARD] ProductEditor guard: prompt (has changes)');
        }
        return 'You have unsaved changes. Are you sure you want to leave without saving?';
      },
      () => {
        // shouldBlock function - bypass if allowNextNavRef is true
        const bypass = allowNextNavRef.current;
        const dirty = hasUnsavedChangesRef.current;
        if (DEBUG_NAV_GUARD) {
          console.log('[GUARD_shouldBlock]', { bypass, dirty, willBlock: !bypass && dirty });
        }
        if (bypass) return false;
        return dirty;
      },
      "product-editor",
    );
    
    if (import.meta.env.DEV) {
      console.log('[GUARD] ProductEditor guard registered', { 
        hasUnsavedChanges,
        willBlock: hasUnsavedChanges
      });
    }
    
    return () => {
      if (import.meta.env.DEV) {
        console.log('[GUARD] ProductEditor guard unregistered');
      }
      unregister();
    };
  }, [registerGuard]); // Remove hasUnsavedChanges from deps since we use ref

  const saveMutation = useMutation({
    mutationFn: async ({data, asDraft}: {data: ProductFormData; asDraft: boolean}) => {
      // SINGLE-FLIGHT GUARD: Prevent duplicate requests
      if (saveInFlightRef.current) {
        if (import.meta.env.DEV) {
          console.log('[SAVE_PIPELINE] BLOCKED: save already in flight');
        }
        throw new Error('Save already in progress');
      }
      
      saveInFlightRef.current = true;
      
      try {
        // IDEMPOTENCY: If we already created a product, this should be an UPDATE
        const effectiveIsNewProduct = isNewProduct && !createdProductIdRef.current;
        const effectiveProductId = createdProductIdRef.current || productId;
        
        if (import.meta.env.DEV) {
          console.log('[SAVE_PIPELINE] phase=start', {
            mode: effectiveIsNewProduct ? 'create' : 'update',
            productId: effectiveProductId,
            hasCreatedId: !!createdProductIdRef.current,
          });
        }
        
        // NO SHADOW COPY: PBV2ProductBuilderSectionV2 uses pbv2_tree_versions as ONLY source of truth
        // Images have their own endpoint. Never replay a form snapshot over a
        // newer image-only save when saving pricing or product details.
        const { optionTreeJson: _unused, optionsJson: _discardedOptionsJson, priceBreaks: _discardedPriceBreaks, thumbnailUrls: _imageOnly,
          hourlyRateInput: _hourlyRateText, ...cleanData } = data as any;
        const payload = {
          ...cleanData,
          optionsJson: null,
          priceBreaks: { enabled: false, type: "quantity", tiers: [] },
          primaryMaterialId: data.primaryMaterialId || null,
          pricingEngine: pricingEngine, // Include pricing engine selection
        };
        const baseline = initializedProductFormRef.current;
        if (!isNewProduct && (!effectiveProductId || !product || !baseline)) {
          throw new Error("The Product details have not loaded. Wait for them before saving.");
        }
        if (!isNewProduct && baseline && product && baseline.isActive !== product.isActive) {
          throw new Error("The live Product changed. Reload to review the latest values and reapply your edits.");
        }
        if (!effectiveIsNewProduct && effectiveProductId && baseline && product?.isActive) {
          // null is a real legacy Product state; an omitted field is an incomplete read.
          const current = product.pbv2ActiveTreeVersionId === undefined
            ? (await refetchProduct()).data
            : product;
          if (!current || current.pbv2ActiveTreeVersionId === undefined) {
            throw new Error("PH could not load the Product configuration. Try Save again. Your edits are still here.");
          }
          const revision = productEditorRevision(current);
          if (!current.isActive || baseline.id !== revision.id || baseline.updatedAt !== revision.updatedAt ||
              (baseline.activeTreeId !== undefined && baseline.activeTreeId !== revision.activeTreeId)) {
            throw new Error("The live Product changed. Reload to review the latest values and reapply your edits.");
          }
          const dirtyFields = form.formState.dirtyFields as Record<string, unknown>;
          const changedProduct = Object.fromEntries(Object.entries({ ...cleanData, primaryMaterialId: payload.primaryMaterialId, pricingEngine })
            .filter(([key]) => key !== "isActive" && (Boolean(dirtyFields[key]) || (key === "pricingEngine" && engineDirty))));

          if (revision.activeTreeId === null) {
            if (asDraft || requestedDraftTreeVersionId || pbv2State?.hasChanges) {
              throw new Error("This Product has no published PBV2 configuration. Save product details separately from Options Builder changes.");
            }
            const response = await apiRequest("PATCH", `/api/products/${effectiveProductId}`, {
              ...changedProduct,
              expectedUnversionedUpdatedAt: baseline.updatedAt,
            });
            return { product: await response.json(), deferredLifecycle: null, atomicLive: "unversioned" } satisfies ProductEditorSaveResult;
          }

          const freshTree = pbv2TreeProviderRef.current?.getCurrentTree();
          if (!freshTree) throw new Error("PBV2 options have not loaded. Wait for them before saving.");
          const source = pbv2TreeProviderRef.current?.getSourceVersion();
          if (!source || source.id !== (requestedDraftTreeVersionId ?? revision.activeTreeId)) {
            throw new Error("The product configuration changed. Reload before saving.");
          }
          const savingRepairs = pbv2TreeProviderRef.current?.hasAppliedRepairs() === true;
          if (savingRepairs && requestedDraftTreeVersionId && !asDraft) {
            throw new Error("Save the repaired draft before publishing.");
          }
          if (asDraft || savingRepairs) {
            if (!requestedDraftTreeVersionId && pbv2State?.draftId) {
              throw new Error("This product already has an unpublished draft. Open that draft to edit it, or use Save Changes to publish these live edits.");
            }
            const formFields = form.formState.dirtyFields;
            const stageFormula = pricingEngine === "pricingFormula" && !!formFields.pricingFormula;
            if (engineDirty || Object.keys(formFields).some(field => field !== "pricingFormula" || !stageFormula)) {
              throw new Error("A configuration draft can save options and a manual formula. Apply changes to product details separately with Save Changes.");
            }
            const treeJson = stageFormula ? {
              ...(freshTree as Record<string, unknown>),
              meta: {...(freshTree as {meta?: Record<string, unknown>}).meta,
                pricingFormula: String(data.pricingFormula ?? "").trim(), applyManualFormulaOnPublish: true},
            } : freshTree;
            const response = await apiRequest("PUT", `/api/products/${effectiveProductId}/pbv2/draft`, {
              treeJson, skipAutoActivation: true,
              ...(requestedDraftTreeVersionId
                ? {draftId: source.id, expectedDraftUpdatedAt: source.updatedAt}
                : {createDraft: true}),
            });
            const draft = await response.json();
            if (typeof draft.data?.id !== "string" || draft.data.status !== "DRAFT") {
              throw new Error("PH could not verify the saved configuration draft. Reload before retrying.");
            }
            return {product, deferredLifecycle: null, savedDraftId: draft.data.id} satisfies ProductEditorSaveResult;
          }
          const pricingFieldsChanged = Boolean(
            form.formState.dirtyFields.pricingProfileKey ||
            form.formState.dirtyFields.pricingFormula ||
            form.formState.dirtyFields.pricingProfileConfig,
          );
          const liveTree = pricingFieldsChanged
            ? mergeProductPricingMetaIntoPbv2Tree(freshTree, form.getValues())
            : freshTree;
          const liveRequest = {
            expectedProductUpdatedAt: baseline.updatedAt,
            expectedActiveTreeVersionId: revision.activeTreeId,
            ...(requestedDraftTreeVersionId && {expectedDraft: source}),
            product: changedProduct,
            treeJson: liveTree,
          };
          const savedProduct = await submitLiveProductSave(effectiveProductId, liveRequest);
          return { product: savedProduct, deferredLifecycle: null, atomicLive: "versioned" } satisfies ProductEditorSaveResult;
        }
        // Availability is a separate lifecycle command.  Keep it out of the
        // ordinary save payload—even when unchanged—so an Active Product can
        // create or repair its PBV2 DRAFT without revalidating the published
        // version first.
        const { productPayload, deferredLifecycle } = isolateProductEditorLifecycleChange({
          isNewProduct: effectiveIsNewProduct,
          currentIsActive: product?.isActive,
          payload: payload as Record<string, unknown>,
        });
        
        let response;
        if (effectiveIsNewProduct) {
          if (import.meta.env.DEV) {
            console.log('[SAVE_PRODUCT]', { productId: 'new', mode: 'create' });
          }
          response = await apiRequest("POST", "/api/products", productPayload);
          if (import.meta.env.DEV) {
            console.log('[SAVE_PIPELINE] phase=create-ok');
          }
        } else {
          if (import.meta.env.DEV) {
            console.log('[SAVE_PRODUCT]', { productId: effectiveProductId, mode: 'update' });
          }
          response = await apiRequest("PATCH", `/api/products/${effectiveProductId}`, productPayload);
          if (import.meta.env.DEV) {
            console.log('[SAVE_PIPELINE] phase=update-ok');
          }
        }
        
        // Extract product data from response
        const productData = await response.json();
        if (productIntakeDraftLink) {
          void queryClient.invalidateQueries({ queryKey: ["/api/admin/product-intake-wizard/products", effectiveProductId, "draft-link"] });
          void queryClient.invalidateQueries({ queryKey: ["/api/admin/product-intake-wizard/sessions", productIntakeDraftLink.sessionId, "draft-review"] });
        }
        return { product: productData, deferredLifecycle } satisfies ProductEditorSaveResult;
      } catch (error) {
        // Release guard on error so retry is possible
        saveInFlightRef.current = false;
        throw error;
      }
    },
    onSuccess: async (saveResult) => {
      try {
        const { product: updatedProduct, deferredLifecycle } = saveResult as ProductEditorSaveResult;
        if (saveResult.savedDraftId) {
          setLastSavedAt(new Date());
          form.reset(form.getValues(), {keepValues: true});
          pbv2ClearDirtyRef.current?.();
          setEngineDirty(false);
          toast({title: "Draft saved", description: "The active product is unchanged."});
          allowNextNavRef.current = true;
          guardedNavigate(`/products/${updatedProduct.id}/edit?draftTreeVersionId=${encodeURIComponent(saveResult.savedDraftId)}`, { replace: true, state: { titanWorkspaceSaved: true } });
          void queryClient.invalidateQueries({queryKey: ["/api/products", updatedProduct.id, "pbv2", "tree"]});
          return;
        }
        if (saveResult.atomicLive) {
          // Confirm the new authoritative Product and ACTIVE tree before
          // reporting success or leaving the editor.
          const targetId = updatedProduct.id;
          try {
            const [productResponse, treeResponse] = await Promise.all([
              apiRequest("GET", `/api/products/${targetId}`),
              saveResult.atomicLive === "versioned" ? apiRequest("GET", `/api/products/${targetId}/pbv2/tree`) : null,
            ]);
            const authoritativeProduct = await productResponse.json() as Product;
            const authoritativeTree = await treeResponse?.json();
            if (authoritativeProduct.pbv2ActiveTreeVersionId !== updatedProduct.pbv2ActiveTreeVersionId ||
                productEditorRevision(authoritativeProduct).updatedAt !== productEditorRevision(updatedProduct).updatedAt ||
                (treeResponse && authoritativeTree?.data?.active?.id !== updatedProduct.pbv2ActiveTreeVersionId)) {
              throw new Error("Product readback did not match the saved version.");
            }
            initializedProductFormRef.current = productEditorRevision(authoritativeProduct);
            queryClient.setQueryData(["/api/products", targetId], authoritativeProduct);
            if (treeResponse) queryClient.setQueryData(["/api/products", targetId, "pbv2", "tree", null], authoritativeTree);
          } catch {
            toast({
              title: "Saved; reload needed",
              description: "The Product Save committed, but the new live version could not be read back. Reload before editing again.",
              variant: "destructive",
            });
            allowNextNavRef.current = true;
            guardedNavigate("/products", { replace: true, state: { titanWorkspaceSaved: true } });
            return;
          }
          setLastSavedAt(new Date());
          form.reset(form.getValues(), { keepValues: true });
          pbv2ClearDirtyRef.current?.();
          setEngineDirty(false);
          lastLoadedRef.current = form.getValues();
          toast({ title: saveResult.atomicLive === "versioned" ? "Published" : "Product saved",
            description: "The live Product configuration was saved." });
          if (requestedDraftTreeVersionId) {
            allowNextNavRef.current = true;
            guardedNavigate(`/products/${targetId}/edit`, { replace: true, state: { titanWorkspaceSaved: true } });
          }
          void queryClient.invalidateQueries({ queryKey: ["/api/products"] });
          return;
        }
        
        // IDEMPOTENCY: Store created product ID to prevent duplicate creates
        const targetProductId = isNewProduct ? updatedProduct.id : productId;
        if (isNewProduct && updatedProduct.id) {
          createdProductIdRef.current = updatedProduct.id;
        }
        
        if (!targetProductId) {
          if (import.meta.env.DEV) {
            console.log('[SAVE_PIPELINE] phase=pbv2-skip reason=no-productId');
          }
          // No productId means we can't persist PBV2, but product saved
          toast({
            title: isNewProduct ? "Product Created" : "Product Updated",
            description: "Product saved successfully.",
          });
          queryClient.invalidateQueries({ queryKey: ["/api/products"] });
          guardedNavigate("/products", { replace: true, state: { titanWorkspaceSaved: true } });
          return;
        }
        
        // Get FRESH tree snapshot at save time
        const freshTreeJson = pbv2TreeProviderRef.current?.getCurrentTree();
        
        if (import.meta.env.DEV) {
          console.log('[PBV2_DRAFT_CHECK]', {
            hasProvider: !!pbv2TreeProviderRef.current,
            hasGetCurrentTree: !!pbv2TreeProviderRef.current?.getCurrentTree,
            hasFreshTree: !!freshTreeJson,
            freshTreeType: typeof freshTreeJson,
          });
        }
        
        if (!freshTreeJson) {
          if (import.meta.env.DEV) {
            console.error('[SAVE_PIPELINE] phase=pbv2-error reason=no-tree', {
              hasProvider: !!pbv2TreeProviderRef.current,
              providerHasMethod: !!pbv2TreeProviderRef.current?.getCurrentTree,
            });
          }
          // ERROR: PBV2 options not ready - this should not happen after stale closure fix
          toast({
            title: "PBV2 Options Not Saved",
            description: "Product saved but PBV2 options could not be persisted. Please try saving again.",
            variant: "destructive",
          });
          // Do NOT navigate - let user retry
          return;
        }
        
        // Tree is already normalized by getCurrentTree; merge product-level
        // formula metadata so fee variables are durable in the PBV2 draft too.
        const normalizedTree = sanitizePbv2PricingMatrix(
          mergeProductPricingMetaIntoPbv2Tree(freshTreeJson, form.getValues()),
          { allowIncompleteMatrix: true },
        ).tree;
        const nodes = (normalizedTree as any)?.nodes || {};
        const edges = (normalizedTree as any)?.edges || [];
        const nodeCount = Object.keys(nodes).length;
        const groupCount = Object.values(nodes).filter((n: any) => (n.type || '').toUpperCase() === 'GROUP').length;
        const optionCount = Object.values(nodes).filter((n: any) => {
          const type = (n.type || '').toUpperCase();
          return type === 'INPUT' || type === 'OPTION';
        }).length;
        const rootCount = Array.isArray((normalizedTree as any)?.rootNodeIds) ? (normalizedTree as any).rootNodeIds.length : 0;
        
        // Validate tree structure
        if (hasEnabledRuntimeOptionNodesV2(normalizedTree) && rootCount === 0) {
          toast({
            title: "PBV2 Save Failed",
            description: "Invalid tree: missing root nodes. Product saved but options not persisted.",
            variant: "destructive"
          });
          if (import.meta.env.DEV) {
            console.error('[SAVE_PIPELINE] phase=pbv2-invalid reason=no-roots');
          }
          // Don't navigate - let user fix tree
          return;
        }
        
        let savedDraftId: string | null = null;
        let draftAlreadyPublished = false;

        // Persist the canonical empty PBV2 tree too. It is the durable
        // no-options contract used by preview, publish, and order entry.
        {
          if (import.meta.env.DEV) {
            console.log('[PBV2_DRAFT_PUT] start', {
              productId: targetProductId,
              counts: { nodeCount, groupCount, optionCount, edgeCount: edges.length },
            });
          }
          
          const savingRepairs = pbv2TreeProviderRef.current?.hasAppliedRepairs() === true;
          const repairDraftId = requestedDraftTreeVersionId ??
            (savedRepairDraftRef.current?.productId === targetProductId ? savedRepairDraftRef.current.draftId : null);
          const draftRes = await fetch(`/api/products/${targetProductId}/pbv2/draft`, {
            method: 'PUT',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              treeJson: normalizedTree,
              skipAutoActivation: savingRepairs,
              ...(savingRepairs && repairDraftId ? { draftId: repairDraftId } : {}),
              ...(savingRepairs && product?.isActive && !repairDraftId
                ? { createDraft: true }
                : {}),
            }),
          });
          
          if (!draftRes.ok) {
            const errData = await draftRes.json().catch(() => ({ message: 'Unknown error' }));
            toast({ 
              title: "PBV2 draft save failed", 
              description: `Product saved but options not persisted: ${errData.message || 'Unknown error'}`,
              variant: "destructive" 
            });
            if (import.meta.env.DEV) {
              console.error('[PBV2_DRAFT_PUT] fail', { message: errData.message || 'Unknown error' });
            }
            // Don't navigate - let user retry
            return;
          }
          
          const draftData = await draftRes.json().catch(() => ({}));
          savedDraftId = typeof draftData?.data?.id === "string" ? draftData.data.id : null;
          if (savingRepairs && savedDraftId) {
            savedRepairDraftRef.current = { productId: targetProductId, draftId: savedDraftId };
          }
          draftAlreadyPublished = draftData?.activationResult?.activated === true;
          if (import.meta.env.DEV) {
            console.log('[PBV2_DRAFT_PUT] ok', { draftId: draftData.data?.id });
          }
        }

        await completeDeferredProductLifecycle({
          shouldApplyLifecycle: Boolean(deferredLifecycle),
          desiredIsActive: deferredLifecycle?.desiredIsActive ?? Boolean(updatedProduct.isActive),
          draftId: savedDraftId ?? pbv2State?.draftId ?? null,
          draftAlreadyPublished,
          publishDraft: async ({ treeVersionId, activateProduct }) => {
            const publishRes = await fetch(`/api/pbv2/tree-versions/${treeVersionId}/publish`, {
              method: "POST",
              credentials: "include",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ activateProduct }),
            });
            const publishData = await publishRes.json().catch(() => ({}));
            if (!publishRes.ok) {
              throw new Error(publishData.message || "PBV2 publish failed; Product remains inactive.");
            }
            if (publishData.requiresWarningsConfirm) {
              throw new Error("PBV2 publish has warnings that require confirmation. Review and publish the configuration before activating the Product.");
            }
            return { productIsActive: publishData.product?.isActive === true };
          },
          updateLifecycle: async (isActive) => {
            const lifecycleRes = await apiRequest("PATCH", `/api/products/${targetProductId}`, { isActive });
            await lifecycleRes.json();
          },
        });

        setLastSavedAt(new Date());
        
        // SUCCESS: Both product and its PBV2 configuration saved.
        toast({
          title: pbv2TreeProviderRef.current?.hasAppliedRepairs() && !deferredLifecycle?.desiredIsActive
            ? "Product and PBV2 draft saved"
            : isNewProduct ? "Product Created" : "Product Updated",
          description: isNewProduct
            ? "The product has been created successfully."
            : "The product has been updated successfully."
        });
        
        // CRITICAL: Reset form dirty state to unblock navigation
        const currentValues = form.getValues();
        form.reset(currentValues, { keepValues: true });
        
        // Clear PBV2 dirty state
        if (pbv2ClearDirtyRef.current) {
          pbv2ClearDirtyRef.current();
          if (import.meta.env.DEV) {
            console.log('[PBV2_CLEAR_DIRTY] after save success');
          }
        }
        
        // Clear engine dirty state
        setEngineDirty(false);
        
        if (import.meta.env.DEV) {
          console.log('[SAVE_PIPELINE] phase=cleanup isDirty=', form.formState.isDirty, 'engineDirty=false');
        }
        
        // CRITICAL: Set bypass flag AFTER clearing dirty states
        // This allows save-driven navigation to bypass guard without prompt
        if (DEBUG_NAV_GUARD) {
          console.log('[SAVE_NAV_GUARD] BEFORE setting bypass:', {
            isDirty: form.formState.isDirty,
            pbv2HasChanges: pbv2State?.hasChanges,
            hasUnsavedChangesRef: hasUnsavedChangesRef.current,
            allowNextNavRef: allowNextNavRef.current,
            stack: new Error().stack?.split('\n').slice(0, 5).join('\n')
          });
        }
        
        allowNextNavRef.current = true;
        
        if (DEBUG_NAV_GUARD) {
          console.log('[SAVE_NAV_GUARD] AFTER setting bypass, BEFORE guardedNavigate:', {
            allowNextNavRef: allowNextNavRef.current
          });
        }
        
        if (import.meta.env.DEV) {
          console.log('[SAVE_PIPELINE] phase=nav bypass=true');
        }
        
        // Navigate away on full success
        guardedNavigate("/products", { replace: true, state: { titanWorkspaceSaved: true } });
        
        if (DEBUG_NAV_GUARD) {
          console.log('[SAVE_NAV_GUARD] AFTER guardedNavigate returned');
        }
        
        // CRITICAL: Invalidate caches AFTER navigation succeeds
        // Doing this before navigation causes refetch → hydration → state wipe
        queryClient.invalidateQueries({ queryKey: ["/api/products"] });
        if (productId) {
          queryClient.invalidateQueries({ queryKey: ["/api/products", productId, "pbv2", "tree"] });
        }
        
      } catch (error: any) {
        // Catch any unexpected errors in onSuccess
        toast({ 
          title: "Save Error", 
          description: error.message || 'An unexpected error occurred',
          variant: "destructive" 
        });
        if (import.meta.env.DEV) {
          console.error('[SAVE_PIPELINE] phase=error', error);
        }
      } finally {
        // ALWAYS release single-flight guard so retry is possible
        saveInFlightRef.current = false;
        if (import.meta.env.DEV) {
          console.log('[SAVE_PIPELINE] phase=complete guard-released');
        }
      }
    },
    onError: (error: Error) => {
      // Release single-flight guard on mutation error
      saveInFlightRef.current = false;
      if (import.meta.env.DEV) {
        console.error('[SAVE_PIPELINE] phase=mutation-error guard-released', error.message);
      }
      if (!error.message.startsWith("Save canceled.")) {
        toast({ title: "Save failed", description: error.message, variant: "destructive" });
      }
    },
  });

  const canDuplicate = !isNewProduct && (auth.isAdmin || auth.user?.role === "owner" || auth.user?.role === "admin");

  const duplicateMutation = useMutation({
    mutationFn: async () => {
      if (!productId) throw new Error("Missing productId");
      const res = await apiRequest("POST", `/api/products/${productId}/duplicate`);
      return (await res.json()) as Product;
    },
    onSuccess: (newProduct) => {
      setDuplicateOpen(false);
      toast({
        title: "Product Duplicated",
        description: "A draft copy was created successfully.",
      });
      queryClient.invalidateQueries({ queryKey: ["/api/products"] });
      navigate(`/products/${newProduct.id}/edit`);
    },
    onError: (error: Error) => {
      toast({ title: "Error", description: error.message, variant: "destructive" });
    },
  });

  const hourlyProfileConfig = form.watch("pricingProfileConfig");
  const hourlyInput = form.watch("hourlyRateInput");
  const pricingProfile = form.watch("pricingProfileKey");
  // A detached draft can supply options for its preview, but it cannot supply
  // the live hourly rate on an older Product with no published PBV2 version.
  const hourlyRateMeta = product?.isActive && !requestedDraftTreeVersionId && !product.pbv2ActiveTreeVersionId
    ? product.optionTreeJson?.meta
    : treeMeta;
  const configuredHourlyRate = readConfiguredHourlyRate(hourlyProfileConfig, hourlyRateMeta);
  const hourlyInputError = pricingProfile === "hourly" &&
    (hourlyInput === undefined ? configuredHourlyRate === null : parseHourlyRate(hourlyInput) === null)
    ? "Enter a valid Hourly Rate to calculate this service."
    : null;

  const handleSave = (data: ProductFormData, asDraft = Boolean(product?.isActive && requestedDraftTreeVersionId)) => {
    if (!asDraft && hourlyInputError) {
      form.setError("hourlyRateInput", { type: "validate", message: hourlyInputError }, { shouldFocus: true });
      return;
    }
    const pendingRepairs = pbv2TreeProviderRef.current?.getPendingRepairs() ?? [];
    if (pendingRepairs.length) {
      toast({
        title: "Review automatic repairs before saving",
        description: `${pendingRepairs.length} proposed change(s) are listed in the Options Builder. Apply them explicitly before saving.`,
        variant: "destructive",
      });
      return;
    }
    if (import.meta.env.DEV) {
      console.log('[SAVE_PIPELINE] handleSave called', {
        productId: productId || 'new',
        hasProvider: !!pbv2TreeProviderRef.current,
        dataKeys: Object.keys(data),
      });
    }
    
    // Additional guard at handler level
    if (saveInFlightRef.current) {
      if (import.meta.env.DEV) {
        console.log('[SAVE_PIPELINE] handleSave blocked: already in flight');
      }
      return;
    }
    saveMutation.mutate({data, asDraft});
  };

  const handleDiscard = () => {
    if (DEBUG_NAV_GUARD) {
      console.log('[DISCARD] Before reset:', {
        formDirty: form.formState.isDirty,
        pbv2HasChanges: pbv2State?.hasChanges,
        pbv2Saving: pbv2State?.isSaving,
        engineDirty,
        hasUnsavedChanges: form.formState.isDirty || ((pbv2State?.hasChanges ?? false) && !(pbv2State?.isSaving ?? false)) || engineDirty
      });
    }

    // Reset RHF form to last loaded snapshot
    const baseline = lastLoadedRef.current;
    if (baseline) {
      form.reset(baseline);
    } else {
      form.reset();
    }
    // Remount the PBV2 editor from its authoritative server source. Clearing
    // only its dirty flag leaves modified options visible after Discard.
    savedRepairDraftRef.current = null;
    pbv2TreeProviderRef.current = null;
    pbv2ClearDirtyRef.current = null;
    setPbv2State(null);
    setPbv2ResetKey((key) => key + 1);
    setPricingEngine((product as any)?.pricingEngine || "pricingProfile");

    // Clear pricing engine dirty flag
    setEngineDirty(false);

    if (DEBUG_NAV_GUARD) {
      console.log('[DISCARD] After reset:', {
        formDirty: form.formState.isDirty,
        engineDirty: false,
        note: 'PBV2 editor remounted from authoritative tree'
      });
    }

    toast({ title: "Discarded Changes", description: "Reverted to last loaded values." });
  };

  const saveLabel = useMemo(() => {
    if (saveMutation.isPending || saveInFlightRef.current) return "Saving…";
    if (product?.isActive && requestedDraftTreeVersionId) return "Save Draft";
    return "Save Changes";
  }, [product?.isActive, requestedDraftTreeVersionId, saveMutation.isPending]);

  const previewPricingFormulaId = form.watch("pricingFormulaId");
  const previewPricingFormula = form.watch("pricingFormula");
  const formulaSourceMode = useMemo<"library" | "manual" | "profile">(() => {
    if (pricingEngine === "formulaLibrary") return "library";
    if (pricingEngine === "pricingFormula") return "manual";
    return "profile";
  }, [pricingEngine]);
  const draftMeta = (pbv2State?.treeJson as {meta?:{applyManualFormulaOnPublish?:boolean;pricingFormula?:string}} | null)?.meta;
  const stagedPreviewFormula = requestedDraftTreeVersionId && pbv2State?.draftId === requestedDraftTreeVersionId &&
    draftMeta?.applyManualFormulaOnPublish && !form.formState.dirtyFields.pricingFormula ? draftMeta.pricingFormula : null;
  const effectivePreviewFormula = useMemo(() => {
    if (formulaSourceMode !== "manual") return null;
    if (stagedPreviewFormula) return stagedPreviewFormula;
    return typeof previewPricingFormula === "string" && previewPricingFormula.trim()
      ? previewPricingFormula
      : null;
  }, [formulaSourceMode, previewPricingFormula, stagedPreviewFormula]);

  const hasInvalidOptionTreeJson = Boolean((form.formState.errors as any)?.optionTreeJson);

  if (isLoading) {
    return <div>Loading...</div>;
  }

  const header = (
    <div className="py-3">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0">
          <div className="flex items-center gap-1 text-xs text-muted-foreground">
            <button
              type="button"
              className="hover:text-foreground transition-colors"
              onClick={() => guardedNavigate("/products")}
            >
              Products
            </button>
            <ChevronRight className="h-3.5 w-3.5" />
            <span>{isNewProduct ? "New Product" : "Edit Product"}</span>
          </div>

          <div className="mt-1 flex flex-wrap items-center gap-3 min-w-0">
            <div className="min-w-[220px] max-w-[520px] flex-1">
              <FormField
                control={form.control}
                name="name"
                render={({ field }) => (
                  <FormItem>
                    <FormControl>
                      <Input
                        {...field}
                        value={field.value || ""}
                        placeholder="Product name"
                        className="h-9 text-base font-semibold"
                      />
                    </FormControl>
                  </FormItem>
                )}
              />
            </div>

            <Badge variant={hasUnsavedChanges ? "secondary" : "outline"} className="text-[11px]">
              {hasUnsavedChanges ? "Unsaved changes" : "Saved"}
            </Badge>

            <ProductActiveStatusHeaderControl
              control={form.control}
              disabled={Boolean(productIntakeDraftLink && !productIntakeDraftLink.productIsActive)}
            />

            {lastSavedAt ? (
              <span className="text-xs text-muted-foreground">Last saved {lastSavedAt.toLocaleTimeString()}</span>
            ) : null}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              handleDiscard();
              hasUnsavedChangesRef.current = false;
              allowNextNavRef.current = true;
              guardedNavigate("/products", { replace: true });
            }}
            disabled={saveMutation.isPending}
          >
            Cancel
          </Button>
          {canDuplicate ? (
            <AlertDialog open={duplicateOpen} onOpenChange={setDuplicateOpen}>
              <Button
                type="button"
                variant="outline"
                onClick={() => setDuplicateOpen(true)}
                disabled={saveMutation.isPending || duplicateMutation.isPending}
              >
                <Copy className="h-4 w-4 mr-2" />
                Duplicate
              </Button>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Duplicate Product</AlertDialogTitle>
                  <AlertDialogDescription>
                    This will create a new draft copy of this product (including options/config). Continue?
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel disabled={duplicateMutation.isPending}>Cancel</AlertDialogCancel>
                  <AlertDialogAction
                    onClick={() => duplicateMutation.mutate()}
                    disabled={duplicateMutation.isPending}
                  >
                    {duplicateMutation.isPending ? "Duplicating…" : "Duplicate"}
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          ) : null}
          <Button
            type="button"
            variant="outline"
            onClick={handleDiscard}
            disabled={!hasUnsavedChanges || saveMutation.isPending}
          >
            <RotateCcw className="h-4 w-4 mr-2" />
            Discard
          </Button>
          {product?.isActive ? (
            <Button type="button" variant="outline" disabled={saveMutation.isPending || hasInvalidOptionTreeJson}
              onClick={form.handleSubmit(data => handleSave(data, !requestedDraftTreeVersionId))}>
              {requestedDraftTreeVersionId ? "Publish draft" : "Save as draft"}
            </Button>
          ) : null}
          <Button
            type="button"
            onClick={() => {
              if (import.meta.env.DEV) {
                console.log('[SAVE_CLICK]', {
                  route: isNewProduct ? 'new' : 'edit',
                  productId: productId || 'new',
                  ts: Date.now(),
                  hasProvider: !!pbv2TreeProviderRef.current,
                  isDirty: form.formState.isDirty,
                });
              }
              form.handleSubmit(data => handleSave(data))();
            }}
            disabled={saveMutation.isPending || hasInvalidOptionTreeJson}
          >
            <Save className="h-4 w-4 mr-2" />
            {saveLabel}
          </Button>
        </div>
      </div>
      {hasInvalidOptionTreeJson ? (
        <div className="mt-2 text-xs text-destructive">Fix Option Tree v2 JSON errors before saving.</div>
      ) : null}
    </div>
  );

  // DEV: Minimal error boundary logging
  if (import.meta.env.DEV) {
    try {
      // Validate critical state before render
      if (!form) throw new Error('[ProductEditorPage] form is undefined');
    } catch (err) {
      console.error('[ProductEditorPage] Render error:', err);
      return (
        <div className="p-8 text-center">
          <div className="text-destructive font-semibold">Error rendering product editor</div>
          <div className="text-sm text-muted-foreground mt-2">{String(err)}</div>
        </div>
      );
    }
  }

  return (
    <Form {...form}>
      <div className="w-full bg-background">
        <SplitWorkspace
          header={header}
          rightTitle="Pricing Preview"
          storageKey="product-editor-pricing-preview-collapsed"
          left={
          <div className="space-y-0">
            {productIntakeDraftLink && !productIntakeDraftLink.productIsActive ? (
              <ProductIntakeDraftBanner link={productIntakeDraftLink} />
            ) : null}
            {product?.isActive && !requestedDraftTreeVersionId && pbv2State?.draftId ? (
              <div className="rounded-md border border-amber-500/50 bg-amber-500/10 p-3 text-sm">
                This product has one unpublished draft. Save Changes publishes your live edits and preserves the draft. To save changes in that draft, open it first.
                {" "}<a className="underline" href={`/products/${productId}/edit?draftTreeVersionId=${encodeURIComponent(pbv2State.draftId)}`}>Open the existing draft</a>
              </div>
            ) : null}
            {product?.isActive && requestedDraftTreeVersionId ? (
              <div className="rounded-md border border-amber-500/50 bg-amber-500/10 p-3 text-sm">
                Reviewing an unpublished PBV2 draft. Save Draft keeps the live product unchanged. Publish draft applies the configuration shown here.
              </div>
            ) : null}
            {/* Product sections: Basic Info, Pricing, Materials, Advanced, Images */}
            <ProductForm
              form={form}
              materials={materials}
              materialsLoading={materialsQuery.isLoading}
              materialsError={materialsQuery.isError}
              onRetryMaterials={() => { void materialsQuery.refetch(); }}
              pricingFormulas={pricingFormulas}
              productTypes={productTypes}
              onSave={(data: ProductFormData) => handleSave(data)}
              formId="product-editor-form"
              treeMeta={treeMeta}
              configuredHourlyRate={configuredHourlyRate}
              onUpdateTreeMeta={(updates: Record<string, unknown>) => pbv2TreeProviderRef.current?.updateTreeMeta(updates)}
              pricingV2={treeMeta.pricingV2}
              onUpdatePricingV2Base={(base) => pbv2TreeProviderRef.current?.updateTreeMeta({ pricingV2: { ...(treeMeta.pricingV2 || {}), base } })}
              onUpdatePricingV2UnitSystem={(unitSystem) => pbv2TreeProviderRef.current?.updateTreeMeta({ pricingV2: { ...(treeMeta.pricingV2 || {}), unitSystem } })}
              onUpdatePricingV2TierBasis={(tierBasis: Pbv2TierBasis) => pbv2TreeProviderRef.current?.updateTreeMeta({ pricingV2: { ...(treeMeta.pricingV2 || {}), tierBasis } })}
              pricingEngine={pricingEngine}
              onPricingEngineChange={(engine: "formulaLibrary" | "pricingProfile" | "pricingFormula") => {
                setPricingEngine(engine);
                setEngineDirty(true);
                if (import.meta.env.DEV) {
                  console.log('[PRICING_ENGINE] Changed to:', engine, 'engineDirty=true');
                }
              }}
              pbv2PricingMode={pbv2PricingMode}
              onPbv2PricingModeChange={setPbv2PricingMode}
              onGenerateAiParsingDescription={requestAiParsingDescription}
              isGeneratingAiParsingDescription={aiParsingDescriptionMutation.isPending}
              rollPricingPreview={rollPricingPreview}
              onAddPricingV2Tier={(kind) => {
                const current = treeMeta.pricingV2 || {};
                const tiers = kind === 'qty' ? (current.qtyTiers || []) : (current.sqftTiers || []);
                const newTier = kind === 'qty' ? { minQty: 1 } : { minSqft: 0 };
                pbv2TreeProviderRef.current?.updateTreeMeta({
                  pricingV2: {
                    ...current,
                    [kind === 'qty' ? 'qtyTiers' : 'sqftTiers']: [...tiers, newTier]
                  }
                });
              }}
              onUpdatePricingV2Tier={(kind, index, tier) => {
                const current = treeMeta.pricingV2 || {};
                const tiers = kind === 'qty' ? (current.qtyTiers || []) : (current.sqftTiers || []);
                const updated = [...tiers];
                updated[index] = tier;
                pbv2TreeProviderRef.current?.updateTreeMeta({
                  pricingV2: {
                    ...current,
                    [kind === 'qty' ? 'qtyTiers' : 'sqftTiers']: updated
                  }
                });
              }}
              onDeletePricingV2Tier={(kind, index) => {
                const current = treeMeta.pricingV2 || {};
                const tiers = kind === 'qty' ? (current.qtyTiers || []) : (current.sqftTiers || []);
                const updated = tiers.filter((_: any, i: number) => i !== index);
                pbv2TreeProviderRef.current?.updateTreeMeta({
                  pricingV2: {
                    ...current,
                    [kind === 'qty' ? 'qtyTiers' : 'sqftTiers']: updated
                  }
                });
              }}
            />
            <AlertDialog open={aiParsingDescriptionConfirmOpen} onOpenChange={setAiParsingDescriptionConfirmOpen}>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Generate AI parsing description?</AlertDialogTitle>
                  <AlertDialogDescription>
                    This field already has internal parsing guidance. Choose whether AI should improve the existing text, replace it with a fresh proposal, or cancel without changing anything.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel disabled={aiParsingDescriptionMutation.isPending}>Cancel</AlertDialogCancel>
                  <AlertDialogAction
                    disabled={aiParsingDescriptionMutation.isPending}
                    onClick={() => {
                      setAiParsingDescriptionConfirmOpen(false);
                      aiParsingDescriptionMutation.mutate("improve");
                    }}
                  >
                    Improve existing
                  </AlertDialogAction>
                  <AlertDialogAction
                    disabled={aiParsingDescriptionMutation.isPending}
                    onClick={() => {
                      setAiParsingDescriptionConfirmOpen(false);
                      aiParsingDescriptionMutation.mutate("replace");
                    }}
                  >
                    Replace
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
            {/* Options Builder section with 2-column layout (pricing panel moved to page level) */}
            <PBV2ProductBuilderSectionV2
              key={`${productId ?? "new"}:${requestedDraftTreeVersionId ?? "active"}:${pbv2ResetKey}`}
              productId={productId || null}
              requestedDraftTreeVersionId={requestedDraftTreeVersionId}
              preferExistingDraft={product?.isActive === false}
              onPbv2StateChange={setPbv2State}
              onPbv2PricingDataChange={setPbv2PricingData}
              onTreeProviderReady={(provider) => {
                pbv2TreeProviderRef.current = provider;
              }}
              onClearDirtyReady={(clearDirty) => {
                pbv2ClearDirtyRef.current = clearDirty;
              }}
              onTreeMetaChange={setTreeMeta}
            />
          </div>
        }
        right={
          <PricingValidationPanel
            treeJson={pbv2State?.treeJson ?? form.getValues('optionTreeJson') ?? null}
            pricingV2Override={treeMeta.pricingV2}
            pricingFormulaOverride={effectivePreviewFormula}
            manualFormulaText={effectivePreviewFormula ?? (typeof previewPricingFormula === "string" ? previewPricingFormula : null)}
            pricingFormulaId={previewPricingFormulaId || null}
            formulaSourceMode={formulaSourceMode}
            pricingProfileKey={form.watch("pricingProfileKey") || null}
            pricingProfileConfig={hourlyProfileConfig || null}
            pricingInputError={hourlyInputError}
            pricingMode={pbv2PricingMode}
            measurementMode={form.watch("measurementMode") || "dimensions_required"}
            allowZeroPrice={form.watch("allowZeroPrice") === true}
            productPrimaryMaterialId={form.watch("primaryMaterialId") || null}
            materialNamesById={materialNamesById}
            onRollPricingPreviewChange={handleRollPricingPreviewChange}
            findings={pbv2PricingData.findings}
          />
        }
      />
      </div>
    </Form>
  );
};

export default ProductEditorPage;
