import {registerLegacyProductOperations, stageProductCsv, OverrideError} from '../services/products/legacyProductOperations';
/**
 * products.routes.ts
 *
 * Products, PBV2, and Product Options/Variants routes extracted from server/routes.ts.
 * Includes the PBV2 pricing-preview routes that were accidentally removed during a
 * prior extraction pass.
 *
 * Placement: server/routes/products.routes.ts
 */

import type { Express } from "express";
import Papa from "papaparse";
import { storage } from "../storage";
import { db } from "../db";
import {
  products,
  productOptions,
  productVariants,
  productIntakeSessions,
  productDesignConfigs,
  pbv2TreeVersions,
  pricingFormulas,
  productTypes,
  materials,
  materialProductLinks,
  organizations,
  auditLogs,
  insertProductDesignConfigSchema,
} from "@shared/schema";
import { eq, desc, and, asc, inArray, isNull, sql } from "drizzle-orm";
import { getRequestOrganizationId } from "../tenantContext";
import { enableAllActiveStorefrontProducts, previewStorefrontEnablement } from "../services/products/storefrontEnablement";
import { applyProductWorkflowIntentDefaults, prepareNewProduct, registerProductCreateOperation } from '../services/products/productCreateOperation';
import {
  updateProductSchema,
  insertProductOptionSchema,
  updateProductOptionSchema,
  insertProductVariantSchema,
  updateProductVariantSchema,
  type InsertProduct,
  type UpdateProduct,
} from "@shared/schema";
import { z } from "zod";
import { fromZodError } from "zod-validation-error";
import { ProductImageAssignmentError, saveProductImages } from "../services/products/productImages";
import { DEFAULT_VALIDATE_OPTS, validateTreeForPublish } from "@shared/pbv2/validator";
import { hasEnabledRuntimeOptionNodesV2 } from "@shared/optionTreeV2";
import type { Finding } from "@shared/pbv2/findings";
import { readPbv2OverrideConfig, writePbv2OverrideConfig } from "../lib/pbv2OverrideConfig";
import { productDesignConfigRepository } from "../storage/productDesignConfig.repo";
import { pbv2ToRuntimeSelectionContext } from "@shared/pbv2/pricingAdapter";
import { collectPbv2WeightMaterialIds } from "../services/pbv2WeightResolver";
import { collectPbv2MaterialValidationIds, validatePbv2MaterialReferences } from "../services/pbv2MaterialValidation";
import { sanitizeLegacyPriceBreaksForPbv2 } from "@shared/pbv2/legacyPriceBreaks";
import { sanitizePbv2PricingMatrix } from "@shared/pbv2/pricingMatrixSanitizer";
import { normalizePbv2ChoiceConsumptionMaterialAuthority } from "@shared/pbv2/materialAuthority";
import {
  validatePricingPreviewRequest,
  buildPreviewErrorEnvelope,
  zodIssuesToPreviewDetails,
} from "../services/pricing/pricingPreviewValidation";
import { applyProductTypeIdUpdateGuard } from "../lib/productUpdateGuards";
import { filterProductsForCatalog } from "@shared/productCatalogVisibility";
import { normalizeProductRotationForWrite } from "../lib/productPricingRotationWrite";
import {
  ProductParsingDescriptionGeneratorError,
  productParsingDescriptionGeneratorService,
} from "../services/products/ProductParsingDescriptionGeneratorService";
import { CanonicalProductConfigurationError, canonicalProductConfigurationOperations, takeCanonicalProductConfigurationChanges } from "../services/products/canonicalProductConfigurationOperations";
import { CanonicalPbv2OptionConfigurationError, canonicalPbv2OptionConfigurationOperations } from "../services/products/canonicalPbv2OptionConfigurationOperations";
import { CanonicalProductPricingError, canonicalProductPricingOperations, takeCanonicalProductPricingMetadataChanges } from "../services/products/canonicalProductPricingOperations";
import { CanonicalProductMaterialError, canonicalProductMaterialOperations, canonicalProductMaterialProposalFromTrustedId, takeCanonicalProductMaterialChange } from "../services/products/canonicalProductMaterialOperations";
import { CanonicalProductLifecycleError, canonicalProductLifecycleOperations, takeCanonicalProductLifecycleChange } from "../services/products/canonicalProductLifecycleOperations";
import { CanonicalProductPublishError, canonicalProductPublishOperations } from "../services/products/canonicalProductPublishOperations";
import { CanonicalProductPricingEngineConfigurationError, canonicalProductPricingEngineConfigurationOperations, takeCanonicalProductPricingEngineConfigurationChange } from "../services/products/canonicalProductPricingEngineConfigurationOperations";
import { CanonicalProductEditorSaveError, saveActiveProductEditorConfiguration } from "../services/products/canonicalProductEditorSaveOperations";

// ---------------------------------------------------------------------------
// Local JSON typing helpers (do NOT touch shared/schema.ts)
// ---------------------------------------------------------------------------

type BannerOptionKind =
  | "grommets"
  | "sides"
  | "generic"
  | "hems"
  | "pole_pockets"
  | "thickness";

type PriceMode =
  | "flat"
  | "per_qty"
  | "per_sqft"
  | "flat_per_item"
  | "percent_of_base";

type PercentBase = "media" | "line";

interface BaseOptionConfig {
  locations?: Array<"custom" | "all_corners" | "top_corners" | "top_even">;
  defaultLocation?: "custom" | "all_corners" | "top_corners" | "top_even";
  defaultSpacingCount?: number;
  customNotes?: string;
  singleLabel?: string;
  doubleLabel?: string;
  doublePriceMultiplier?: number;
}

type NoKindConfig = BaseOptionConfig & { kind?: undefined };

interface GrommetsConfig extends BaseOptionConfig {
  kind: "grommets";
}

interface GenericConfig extends BaseOptionConfig {
  kind: "generic";
}

interface HemsConfig extends BaseOptionConfig {
  kind: "hems";
  defaultHems?: string;
}

function mergeValidationFindings<T extends { findings: Finding[]; errors: Finding[]; warnings: Finding[]; info: Finding[]; ok: boolean }>(
  validation: T,
  extraFindings: Finding[],
): T {
  const findings = [...validation.findings, ...extraFindings];
  const errors = findings.filter((finding) => finding.severity === "ERROR");
  const warnings = findings.filter((finding) => finding.severity === "WARNING");
  const info = findings.filter((finding) => finding.severity === "INFO");
  return {
    ...validation,
    ok: errors.length === 0,
    findings,
    errors,
    warnings,
    info,
  };
}

async function buildPbv2MaterialValidationFindings(organizationId: string, productId: string, treeJson: unknown): Promise<Finding[]> {
  const [product] = await db
    .select({ primaryMaterialId: products.primaryMaterialId })
    .from(products)
    .where(and(eq(products.id, productId), eq(products.organizationId, organizationId)))
    .limit(1);

  const materialIds = collectPbv2MaterialValidationIds({
    treeJson,
    productPrimaryMaterialId: product?.primaryMaterialId ?? null,
  });
  const materialRecords = materialIds.length > 0
    ? await db
        .select({
          id: materials.id,
          name: materials.name,
          sku: materials.sku,
          weightOzPerBasis: materials.weightOzPerBasis,
        })
        .from(materials)
        .where(and(eq(materials.organizationId, organizationId), inArray(materials.id, materialIds)))
    : [];

  return validatePbv2MaterialReferences({
    treeJson,
    productPrimaryMaterialId: product?.primaryMaterialId ?? null,
    materials: materialRecords,
  });
}


interface PolePocketsConfig extends BaseOptionConfig {
  kind: "pole_pockets";
  defaultPolePocket?: string;
}

interface ThicknessConfig extends BaseOptionConfig {
  kind: "thickness";
  pricingMode?: "multiplier" | "volume";
  thicknessVariants?: Array<{
    key: string;
    label?: string;
    materialId?: string;
    pricingMode?: "multiplier" | "volume";
    priceMultiplier?: number;
    volumeTiers?: Array<{
      minSheets: number;
      maxSheets?: number | null;
      pricePerSheet: string | number;
    }>;
  }>;
}

interface SidesConfig extends BaseOptionConfig {
  kind: "sides";
  pricingMode?: "multiplier" | "volume";
  volumeTiers?: Array<{
    minSheets: number;
    maxSheets?: number | null;
    singlePricePerSheet: string | number;
    doublePricePerSheet: string | number;
  }>;
}

type OptionConfig =
  | NoKindConfig
  | GenericConfig
  | GrommetsConfig
  | HemsConfig
  | PolePocketsConfig
  | ThicknessConfig
  | SidesConfig;

interface MaterialAddonConfig {
  materialId: string;
  unitType: "sheet" | "sqft" | "linear_ft";
  usageBasis: "same_area" | "same_sheets";
  wasteFactor?: number;
  percentBase?: PercentBase;
}

interface PricingOptionJson {
  id: string;
  label: string;
  type: "select" | "quantity" | "checkbox" | "toggle";
  priceMode: PriceMode;
  amount?: number;
  defaultSelected?: boolean;
  config?: OptionConfig;
  materialAddonConfig?: MaterialAddonConfig;
  percentBase?: PercentBase;
}

// ---------------------------------------------------------------------------
// Local helpers
// ---------------------------------------------------------------------------

// Helper function to get userId from request user object
// Handles both Replit auth (claims.sub) and local auth (id) formats
function getUserId(user: any): string | undefined {
  return user?.claims?.sub || user?.id;
}

// ---------------------------------------------------------------------------
// Route registration
// ---------------------------------------------------------------------------

import { nativeTreeResponse, registerProductEditorStaffOperations } from '../services/products/productEditorStaffOperations';
import { registerProductCloneOperations } from '../services/products/productCloneStaffOperations';
import { nativeCatalogExport, nativeImageInput, registerCatalogMaintenanceOperations } from '../services/products/catalogMaintenanceOperations';
import { staffActorFromRequest, staffOperationsFor, StaffOperationError } from '../operations';

export function registerProductRoutes(
  app: Express,
  {
    isAuthenticated,
    isAdmin,
    isAdminOrOwner,
    requireOrgOwnerAdmin,
    tenantContext,
  }: {
    isAuthenticated: any;
    isAdmin: any;
    isAdminOrOwner: any;
    requireOrgOwnerAdmin: any;
    tenantContext: any;
  }
): void {
  registerProductEditorStaffOperations(app);
  registerProductCloneOperations(app);
  registerCatalogMaintenanceOperations(app);
  registerLegacyProductOperations(app);
  app.post('/api/products/import/stage',isAuthenticated,tenantContext,isAdmin,async(req,res)=>{try{return res.status(201).json(await db.transaction(tx=>stageProductCsv(staffActorFromRequest(req),req.body?.csvData,tx)));}catch(e){return res.status(e instanceof StaffOperationError?e.status:400).json({message:e instanceof Error?e.message:'Invalid CSV'});}});
  const nativeProducts = staffOperationsFor(app);
  const writeProduct = (req: Parameters<typeof staffActorFromRequest>[0], operation:string, input:unknown) => db.transaction(tx => nativeProducts.execute(operation,staffActorFromRequest(req),input,tx),{isolationLevel:'serializable'});
  registerProductCreateOperation(app);

  app.get("/api/products", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
      const activeOnly = String(req.query.activeOnly ?? "").trim().toLowerCase();
      const products = await storage.getAllProducts(organizationId);
      const productIds = products.map((product) => product.id);
      const productTypeIds = Array.from(
        new Set(products.map((product) => product.productTypeId).filter((id): id is string => typeof id === "string" && id.length > 0)),
      );

      const [org] = await db
        .select({ prepressDefaultEnabled: organizations.prepressDefaultEnabled })
        .from(organizations)
        .where(eq(organizations.id, organizationId))
        .limit(1);

      const designConfigs = productIds.length
        ? await db
            .select({
              productId: productDesignConfigs.productId,
              requiresDesign: productDesignConfigs.requiresDesign,
              designBriefRequired: productDesignConfigs.designBriefRequired,
            })
            .from(productDesignConfigs)
            .where(and(eq(productDesignConfigs.organizationId, organizationId), inArray(productDesignConfigs.productId, productIds)))
        : [];

      const typeRows = productTypeIds.length
        ? await db
            .select({
              id: productTypes.id,
              requiresPrepressOverride: productTypes.requiresPrepressOverride,
              sendToProductionDefault: productTypes.sendToProductionDefault,
            })
            .from(productTypes)
            .where(and(eq(productTypes.organizationId, organizationId), inArray(productTypes.id, productTypeIds)))
        : [];

      const materialLinkRows = productIds.length
        ? await db
            .select({
              productId: materialProductLinks.productId,
              materialId: materialProductLinks.materialId,
            })
            .from(materialProductLinks)
            .where(and(
              eq(materialProductLinks.organizationId, organizationId),
              inArray(materialProductLinks.productId, productIds),
              isNull(materialProductLinks.removedAt)
            ))
        : [];

      // A DRAFT is intentionally not sent as order-entry tree data.  The
      // marker lets clients fail visibly rather than mistaking a PBV2 product
      // with no active tree for a legacy $0 product.
      const draftTreeRows = productIds.length
        ? await db
            .select({ productId: pbv2TreeVersions.productId, id: pbv2TreeVersions.id, updatedAt: pbv2TreeVersions.updatedAt })
            .from(pbv2TreeVersions)
            .where(and(
              eq(pbv2TreeVersions.organizationId, organizationId),
              inArray(pbv2TreeVersions.productId, productIds),
              eq(pbv2TreeVersions.status, "DRAFT"),
            ))
            .orderBy(desc(pbv2TreeVersions.updatedAt))
        : [];

      const designByProductId = new Map(designConfigs.map((config) => [config.productId, config] as const));
      const typeById = new Map(typeRows.map((type) => [type.id, type] as const));
      const linkedMaterialIdsByProductId = new Map<string, string[]>();
      for (const row of materialLinkRows) {
        const current = linkedMaterialIdsByProductId.get(row.productId) || [];
        current.push(row.materialId);
        linkedMaterialIdsByProductId.set(row.productId, current);
      }
      const draftTreeIdByProductId = new Map<string, string>();
      for (const row of draftTreeRows) {
        if (!draftTreeIdByProductId.has(row.productId)) draftTreeIdByProductId.set(row.productId, row.id);
      }
      const enrichedProducts = products.map((product) => {
        const designConfig = designByProductId.get(product.id);
        const typeConfig = product.productTypeId ? typeById.get(product.productTypeId) : null;
        const requiresPrepress = typeConfig?.requiresPrepressOverride ?? org?.prepressDefaultEnabled ?? true;
        return {
          ...product,
          requiresDesign: designConfig?.requiresDesign ?? false,
          requiresPrepress,
          productDesignRequiresDesign: designConfig?.requiresDesign ?? false,
          productDesignBriefRequired: designConfig?.designBriefRequired ?? false,
          productTypeRequiresPrepressOverride: typeConfig?.requiresPrepressOverride ?? null,
          productTypeSendToProductionDefault: typeConfig?.sendToProductionDefault ?? false,
          linkedMaterialIds: linkedMaterialIdsByProductId.get(product.id) || [],
          pbv2DraftTreeVersionId: draftTreeIdByProductId.get(product.id) ?? null,
        };
      });
      res.json(
        filterProductsForCatalog(enrichedProducts, {
          activeOnly: activeOnly === "true" || activeOnly === "1",
        }),
      );
    } catch (error) {
      console.error("Error fetching products:", error);
      res.status(500).json({ message: "Failed to fetch products" });
    }
  });

  app.get("/api/products/csv-template", isAuthenticated, tenantContext, isAdmin, async (req, res) => {
    try {
      const csv=await nativeProducts.read('products.csv_template',staffActorFromRequest(req),{});
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', 'attachment; filename="product-import-template.csv"');
      res.send(csv);
    } catch (error) {
      console.error("Error generating CSV template:", error);
      res.status(500).json({ message: "Failed to generate CSV template" });
    }
  });

  app.post("/api/products/import", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try {
      const actor=staffActorFromRequest(req);
      const result=await db.transaction(async tx=>{const staged=req.body?.sourceId?null:await stageProductCsv(actor,req.body?.csvData,tx);if(staged&&!staged.sourceId)return {approvalRequired:true,batches:staged.batches};const sourceId=req.body?.sourceId??staged?.sourceId;return nativeProducts.execute('products.import_csv',actor,{sourceId},tx);},{isolationLevel:'serializable'});
      res.json(result);
    } catch (error) {
      if(error instanceof StaffOperationError) return res.status(error.status).json({success:false,message:error.message,...(error instanceof OverrideError?{findings:error.findings}:{})});
      console.error("Error importing products:", error);
      if(error instanceof z.ZodError)return res.status(400).json({message:'Invalid product CSV fields',errors:error.issues});
      res.status(500).json({ message: "Failed to import products" });
    }
  });

  // ============================================================================
  // PBV2-Aware Product Import/Export (v2)
  // ============================================================================

  app.get("/api/admin/products/storefront-enable-preview", isAuthenticated, tenantContext, requireOrgOwnerAdmin, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
      return res.json(await previewStorefrontEnablement(organizationId));
    } catch (error) {
      console.error("[Storefront enablement preview] Failed:", error);
      return res.status(500).json({ message: "Unable to preview storefront enablement" });
    }
  });

  app.post("/api/admin/products/storefront-enable-all", isAuthenticated, tenantContext, requireOrgOwnerAdmin, async (req: any, res) => {
    if (req.body?.confirm !== true) return res.status(400).json({ message: "Explicit confirmation is required" });
    try {
      const organizationId = getRequestOrganizationId(req);
      const userId = getUserId(req.user);
      if (!organizationId || !userId) return res.status(403).json({ message: "Organization and user context required" });
      return res.json(await writeProduct(req,'products.enable_storefront',{confirm:req.body.confirm}));
    } catch (error) {
      console.error("[Storefront enablement] Failed:", error);
      return res.status(500).json({ message: "Unable to enable storefront products" });
    }
  });

  /**
   * GET /api/admin/products/export
   * Export all products with full PBV2 tree definitions
   * Org-scoped, admin-only
   */
  app.get("/api/admin/products/export", isAuthenticated, tenantContext, requireOrgOwnerAdmin, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      const userId = getUserId(req.user);
      if (!organizationId) return res.status(500).json({ error: "Missing organization context" });

      const { exportProducts } = await import("../services/pbv2ExportMapper");

      const requestedProductIds = String(req.query.productIds ?? "")
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean);

      if (req.query.productIds !== undefined && requestedProductIds.length === 0) {
        return res.status(400).json({ error: "At least one product must be selected for export" });
      }

      const receipt=await writeProduct(req,'products.export_catalog',{productIds:requestedProductIds.length?requestedProductIds:undefined});
      res.json(nativeCatalogExport(receipt));
    } catch (error: any) {
      console.error("[Product Export] Error:", error);
      if(error instanceof StaffOperationError)return res.status(error.status).json({error:error.message});
      res.status(500).json({
        error: error.message || "Failed to export products",
        ...(error.code ? { code: error.code } : {}),
        ...(error.metadata ? { metadata: error.metadata } : {}),
      });
    }
  });

  /**
   * POST /api/admin/products/import?dryRun=1|0
   * Import products with PBV2 trees
   * Org-scoped, admin-only
   */
  app.post("/api/admin/products/import", isAuthenticated, tenantContext, requireOrgOwnerAdmin, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      const userId = getUserId(req.user);
      if (!organizationId) return res.status(500).json({ error: "Missing organization context" });

      const dryRun = req.query.dryRun === "1" || req.query.dryRun === "true";
      const defaultMode = "upsertBySlug" as const;

      const { productImportV2ApiRequestSchema } = await import("@shared/importExportSchemas");
      const { buildImportPlan, applyImport } = await import("../services/pbv2ImportMapper");

      // Validate request body
      const validation = productImportV2ApiRequestSchema.safeParse(req.body);
      if (!validation.success) {
        return res.status(400).json({
          error: "Invalid import request",
          details: validation.error.issues.map((issue) => ({
            field: issue.path.join(".") || "request",
            message: issue.message,
          })),
        });
      }

      if (!userId) {
        return res.status(403).json({ error: "User ID required" });
      }

      const {orgId:sourceOrganization,...document}=validation.data;
      return res.json(await writeProduct(req,'products.import_catalog',{document,sourceOrganization,dryRun}));
    } catch (error: any) {
      console.error("[Product Import] Error:", error);
      res.status(500).json({ error: error.message || "Failed to import products" });
    }
  });


  // ============================================================================
  // PBV2 (Product Builder v2) - Versioned Tree Lifecycle
  // ============================================================================

  app.get("/api/products/:productId/pbv2/tree", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ success: false, message: "Missing organization context" });

      const { productId } = req.params;
      const requestedDraftTreeVersionId = typeof req.query?.draftTreeVersionId === "string" && req.query.draftTreeVersionId.trim()
        ? req.query.draftTreeVersionId.trim()
        : null;

      const result=await nativeProducts.read('products.live_configuration',staffActorFromRequest(req),{productId,draftTreeVersionId:requestedDraftTreeVersionId ?? undefined});
      return res.json({success:true,data:nativeTreeResponse(result)});
    } catch (error: any) {
      console.error("Error fetching PBV2 tree:", error);
      if(error instanceof StaffOperationError) return res.status(error.status).json({success:false,message:error.message,...(error.message.startsWith('Requested PBV2')?{errorCode:'PBV2_DRAFT_TREE_NOT_FOUND'}:{})});
      return res.status(500).json({ success: false, message: "Failed to fetch PBV2 tree" });
    }
  });

  app.put("/api/products/:productId/pbv2/draft", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try {
      const result=await writeProduct(req,'products.edit_draft_configuration',{productId:req.params.productId,treeJson:req.body?.treeJson,draftId:req.body?.draftId,createDraft:req.body?.createDraft,skipAutoActivation:req.body?.skipAutoActivation===true});
      return res.json(result);
    } catch (error: any) {
      if (error instanceof CanonicalPbv2OptionConfigurationError) {
        const status = error.code === "PRODUCT_NOT_FOUND" ? 404 : error.code === "PBV2_DRAFT_STALE" ? 409 : error.code === "ACTOR_REQUIRED" ? 401 : 400;
        return res.status(status).json({ success: false, code: error.code, message: error.message, findings: error.findings });
      }
      if(error instanceof StaffOperationError)return res.status(error.status).json({success:false,message:error.message});
      console.error('[PBV2_DRAFT_PUT] FATAL ERROR:', error);
      console.error('[PBV2_DRAFT_PUT] error stack:', error.stack);
      return res.status(500).json({ success: false, message: "Failed to upsert PBV2 draft", error: error.message });
    }
  });


  app.post("/api/pbv2/tree-versions/:id/publish", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ success: false, message: "Missing organization context" });

      const { id } = req.params;
      const confirmWarnings = String((req.query as any)?.confirmWarnings ?? "").toLowerCase() === "true";
      const activateProduct = (req.body as any)?.activateProduct === true;
      const userId = getUserId(req.user);

      if (!userId) return res.status(401).json({ success: false, code: "ACTOR_REQUIRED", message: "An authenticated actor is required." });
      return res.json(await writeProduct(req,'products.publish_configuration',{treeVersionId:id,confirmWarnings,activateProduct}));
    } catch (error: any) {
      if (error instanceof CanonicalProductPublishError) { const status = error.code === "PRODUCT_PUBLISH_TARGET_NOT_FOUND" ? 404 : error.code === "PBV2_PUBLISH_STALE" || error.code === "PBV2_DRAFT_REQUIRED" ? 409 : 400; return res.status(status).json({ success: false, code: error.code, message: error.message, findings: error.findings }); }
      console.error("Error publishing PBV2 tree version:", error);
      return res.status(500).json({ success: false, message: "Failed to publish PBV2 tree version" });
    }
  });

  // ============================================================================
  // PBV2 Advanced Override (Admin-only, temporary)
  // - Stores pointer in products.pricingProfileConfig.pbv2Override
  // - Stores override tree JSON in pbv2_tree_versions (status=ARCHIVED)
  // - Evaluation uses override when enabled (see orders.routes.ts)
  // ============================================================================

  app.get("/api/products/:productId/pbv2/override", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try {return res.json(await nativeProducts.read('products.override',staffActorFromRequest(req),{productId:req.params.productId}));
    } catch (error: any) {
      if(error instanceof StaffOperationError) return res.status(error.status).json({success:false,message:error.message,...(error instanceof OverrideError?{findings:error.findings}:{})});
      console.error("Error fetching PBV2 override:", error);
      return res.status(500).json({ success: false, message: "Failed to fetch PBV2 override" });
    }
  });

  app.post("/api/products/:productId/pbv2/override/validate", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try {return res.json(await nativeProducts.read('products.validate_override',staffActorFromRequest(req),{productId:req.params.productId,treeJsonText:req.body?.treeJsonText ?? ''}));
    } catch (error: any) {
      if(error instanceof StaffOperationError) return res.status(error.status).json({success:false,message:error.message,...(error instanceof OverrideError?{findings:error.findings}:{})});
      console.error("Error validating PBV2 override:", error);
      return res.status(500).json({ success: false, message: "Failed to validate PBV2 override" });
    }
  });

  app.post("/api/products/:productId/pbv2/override/save", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try {return res.json(await writeProduct(req,'products.edit_override',{productId:req.params.productId,change:{kind:'save',treeJsonText:req.body?.treeJsonText ?? '',enable:Boolean(req.body?.enable)}}));
    } catch (error: any) {
      if(error instanceof StaffOperationError) return res.status(error.status).json({success:false,message:error.message,...(error instanceof OverrideError?{findings:error.findings}:{})});
      console.error("Error saving PBV2 override:", error);
      return res.status(500).json({ success: false, message: "Failed to save PBV2 override" });
    }
  });

  app.post("/api/products/:productId/pbv2/override/toggle", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try {return res.json(await writeProduct(req,'products.edit_override',{productId:req.params.productId,change:{kind:'toggle',enabled:Boolean(req.body?.enabled)}}));
    } catch (error: any) {
      if(error instanceof StaffOperationError) return res.status(error.status).json({success:false,message:error.message,...(error instanceof OverrideError?{findings:error.findings}:{})});
      console.error("Error toggling PBV2 override:", error);
      return res.status(500).json({ success: false, message: "Failed to toggle PBV2 override" });
    }
  });

  app.post("/api/products/:productId/pbv2/override/disable", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try {return res.json(await writeProduct(req,'products.edit_override',{productId:req.params.productId,change:{kind:'disable'}}));
    } catch (error: any) {
      if(error instanceof StaffOperationError) return res.status(error.status).json({success:false,message:error.message,...(error instanceof OverrideError?{findings:error.findings}:{})});
      console.error("Error disabling PBV2 override:", error);
      return res.status(500).json({ success: false, message: "Failed to disable PBV2 override" });
    }
  });

  // ============================================================================
  // PBV2 Pricing Preview
  // ============================================================================

  app.get("/api/pbv2/pricing-preview/variables", isAuthenticated, tenantContext, async (_req: any, res) => {
    try {
      const { getPbv2PricingVariableDefinitions } = await import("../services/pricing/PricingService");
      return res.json({
        success: true,
        data: getPbv2PricingVariableDefinitions(),
      });
    } catch {
      return res.status(500).json({ message: "Failed to load pricing variables" });
    }
  });

  app.get("/api/pbv2/pricing-preview/reference", isAuthenticated, tenantContext, async (_req: any, res) => {
    try {
      const { getPbv2PricingVariableDefinitions } = await import("../services/pricing/PricingService");
      const { PBV2_PRICING_FUNCTIONS } = await import("../../shared/pbv2/pricingFunctionCatalog");
      return res.json({
        success: true,
        data: {
          supportedVariables: getPbv2PricingVariableDefinitions(),
          supportedFunctions: PBV2_PRICING_FUNCTIONS,
        },
      });
    } catch {
      return res.status(500).json({ message: "Failed to load formula reference" });
    }
  });

  app.get("/api/pbv2/pricing-preview", isAuthenticated, tenantContext, async (_req: any, res) => {
    return res.status(405).json({
      message: "Method Not Allowed",
      allowedMethods: ["POST"],
    });
  });

  app.post("/api/pbv2/pricing-preview", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });

      const {
        pricingFormulaOverride,
        manualFormulaText,
        pricingFormulaId,
        formulaSourceMode,
        pricingProfileKey,
        pricingProfileConfig,
        formulaVariables,
        productPrimaryMaterialId,
        debug,
      } = req.body ?? {};

      // Validate + normalize the (TEMP, editor-only) preview payload. On rejection
      // we return a structured envelope so the sandbox can show actionable detail.
      const validation = validatePricingPreviewRequest(req.body ?? {});
      if (!validation.ok) {
        return res.status(validation.status).json(validation.envelope);
      }
      const { treeJson, widthNum, heightNum, quantityNum, pbv2ExplicitSelections, measurementMode } = validation.normalized;
      const normalizedFormulaSourceMode = typeof formulaSourceMode === "string" && formulaSourceMode.trim()
        ? formulaSourceMode.trim()
        : undefined;
      const sourceModeIsLibrary = normalizedFormulaSourceMode === "library" || normalizedFormulaSourceMode === "formulaLibrary";
      const overrideFormula = !sourceModeIsLibrary && typeof pricingFormulaOverride === "string" && pricingFormulaOverride.trim()
        ? pricingFormulaOverride
        : undefined;
      let pricingFormulaLibrary: { id: string; name?: string | null; code?: string | null; expression: string; config?: Record<string, any> | null } | undefined;
      const normalizedPricingFormulaId = typeof pricingFormulaId === "string" && pricingFormulaId.trim()
        ? pricingFormulaId.trim()
        : "";
      if (normalizedPricingFormulaId) {
        const [formula] = await db
          .select({
            id: pricingFormulas.id,
            name: pricingFormulas.name,
            code: pricingFormulas.code,
            expression: pricingFormulas.expression,
            config: pricingFormulas.config,
          })
          .from(pricingFormulas)
          .where(and(eq(pricingFormulas.id, normalizedPricingFormulaId), eq(pricingFormulas.organizationId, organizationId)))
          .limit(1);
        if (typeof formula?.expression === "string" && formula.expression.trim()) {
          pricingFormulaLibrary = { id: formula.id, name: formula.name, code: formula.code, expression: formula.expression, config: formula.config as any };
        } else {
          return res.json({
            success: false,
            message: "Formula Library selection could not be resolved",
            errors: [{
              code: "PBV2_E_FORMULA_LIBRARY_NOT_FOUND",
              message: `Selected Formula Library item '${normalizedPricingFormulaId}' could not be resolved.`,
            }],
            debug: {
              pricingSystem: "pbv2",
              formulaRaw: "",
              variables: {},
              formulaSourceMode: "library",
              resolvedFormulaSource: "none",
              resolvedFormulaId: normalizedPricingFormulaId,
              resolvedFormulaName: null,
              resolvedFormulaExpression: "",
              manualFormulaPresent: (
                (typeof pricingFormulaOverride === "string" && pricingFormulaOverride.trim().length > 0) ||
                (typeof manualFormulaText === "string" && manualFormulaText.trim().length > 0)
              ),
              manualFormulaIgnored: (
                (typeof pricingFormulaOverride === "string" && pricingFormulaOverride.trim().length > 0) ||
                (typeof manualFormulaText === "string" && manualFormulaText.trim().length > 0)
              ),
              errors: [{
                code: "PBV2_E_FORMULA_LIBRARY_NOT_FOUND",
                message: `Selected Formula Library item '${normalizedPricingFormulaId}' could not be resolved.`,
              }],
            },
          });
        }
      } else if (sourceModeIsLibrary) {
        return res.json({
          success: false,
          message: "Formula Library mode is selected, but no Formula Library item is selected",
          errors: [{
            code: "PBV2_E_FORMULA_LIBRARY_NOT_FOUND",
            message: "Formula Library mode is selected, but no Formula Library item is selected.",
          }],
          debug: {
            pricingSystem: "pbv2",
            formulaRaw: "",
            variables: {},
            formulaSourceMode: "library",
            resolvedFormulaSource: "none",
            resolvedFormulaId: null,
            resolvedFormulaName: null,
            resolvedFormulaExpression: "",
            manualFormulaPresent: (
              (typeof pricingFormulaOverride === "string" && pricingFormulaOverride.trim().length > 0) ||
              (typeof manualFormulaText === "string" && manualFormulaText.trim().length > 0)
            ),
            manualFormulaIgnored: (
              (typeof pricingFormulaOverride === "string" && pricingFormulaOverride.trim().length > 0) ||
              (typeof manualFormulaText === "string" && manualFormulaText.trim().length > 0)
            ),
            errors: [{
              code: "PBV2_E_FORMULA_LIBRARY_NOT_FOUND",
              message: "Formula Library mode is selected, but no Formula Library item is selected.",
            }],
          },
        });
      }

      const { evaluatePricingPreviewFromTree } = await import("../services/pricing/PricingService");
      const normalizedPrimaryMaterialId = typeof productPrimaryMaterialId === "string" && productPrimaryMaterialId.trim()
        ? productPrimaryMaterialId.trim()
        : null;
      let materialRecords: any[] = [];
      if (debug) {
        const runtimeSelectionContext = pbv2ToRuntimeSelectionContext(treeJson, pbv2ExplicitSelections, {
          widthIn: widthNum,
          heightIn: heightNum,
          quantity: quantityNum,
          sqft: (widthNum * heightNum) / 144,
        });
        const materialIds = collectPbv2WeightMaterialIds({
          runtimeSelectionContext,
          productPrimaryMaterialId: normalizedPrimaryMaterialId,
        });
        if (materialIds.length > 0) {
          materialRecords = await db
            .select()
            .from(materials)
            .where(and(eq(materials.organizationId, organizationId), inArray(materials.id, materialIds)));
        }
      }

      const result = evaluatePricingPreviewFromTree({
        treeJson,
        widthIn: widthNum,
        heightIn: heightNum,
        quantity: quantityNum,
        pbv2ExplicitSelections,
        pricingFormulaOverride: overrideFormula,
        manualFormulaText: typeof manualFormulaText === "string" ? manualFormulaText : undefined,
        formulaSourceMode: normalizedFormulaSourceMode as any,
        pricingFormulaLibrary,
        pricingProfileKey: typeof pricingProfileKey === "string" ? pricingProfileKey : undefined,
        pricingProfileConfig: pricingProfileConfig ?? undefined,
        measurementMode,
        formulaVariables: formulaVariables && typeof formulaVariables === "object" && !Array.isArray(formulaVariables)
          ? formulaVariables as Record<string, number>
          : undefined,
        productPrimaryMaterialId: normalizedPrimaryMaterialId,
        materialRecords,
        debug: Boolean(debug),
      });

      return res.json({
        success: true,
        data: result,
      });
    } catch (error: any) {
      if (error?.name === "ZodError") {
        return res.status(400).json(
          buildPreviewErrorEnvelope(
            "Invalid preview payload",
            zodIssuesToPreviewDetails((error as any)?.issues),
          ),
        );
      }
      if (error?.code === "PBV2_FORMULA_ERROR" && Array.isArray(error?.details)) {
        return res.json({
          success: false,
          message: "Formula evaluation failed",
          errors: error.details,
          debug: error?.debug,
        });
      }
      const message = typeof error?.message === "string" ? error.message : "Failed to evaluate pricing preview";
      return res.status(400).json({ message });
    }
  });

  // ============================================================================
  // Products Core CRUD + export
  // ============================================================================

  app.get("/api/products/export", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });

      const csv=await nativeProducts.read('products.export_csv',staffActorFromRequest(req),{});
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, -5);
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="products-export-${timestamp}.csv"`);
      res.send(csv);
    } catch (error) {
      console.error("Error exporting products:", error);
      res.status(500).json({ message: "Failed to export products" });
    }
  });

  app.post("/api/products/ai-parsing-description/generate", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) {
        return res.status(500).json({ success: false, message: "Missing organization context" });
      }

      const result = await productParsingDescriptionGeneratorService.generate({
        organizationId,
        actorUserId: getUserId(req.user) ?? null,
        input: req.body,
      });

      return res.json({
        success: true,
        data: result,
      });
    } catch (error) {
      if (error instanceof ProductParsingDescriptionGeneratorError) {
        return res.status(error.statusCode).json({
          success: false,
          code: error.code,
          message: error.message,
        });
      }
      if (error instanceof z.ZodError) {
        return res.status(400).json({
          success: false,
          code: "invalid_request",
          message: fromZodError(error).message,
          errors: error.errors,
        });
      }
      console.error("[POST /api/products/ai-parsing-description/generate] Failed:", error);
      return res.status(500).json({
        success: false,
        code: "generation_failed",
        message: "Failed to generate AI parsing description.",
      });
    }
  });

  app.get("/api/products/:id", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
      const product = await storage.getProductById(organizationId, req.params.id);
      if (!product) {
        return res.status(404).json({ message: "Product not found" });
      }

      // DEV-ONLY: Log what's being returned
      if (process.env.NODE_ENV !== 'production' && product.optionTreeJson) {
        const nodeCount = typeof product.optionTreeJson === 'object'
          ? Object.keys((product.optionTreeJson as any).nodes || {}).length
          : 0;
        console.log('[GET /api/products/:id] RETURNING optionTreeJson:', {
          type: typeof product.optionTreeJson,
          nodeCount,
          isString: typeof product.optionTreeJson === 'string',
          preview: typeof product.optionTreeJson === 'string' ? (product.optionTreeJson as string).slice(0, 100) : null,
        });
      }

      res.json(product);
    } catch (error) {
      console.error("Error fetching product:", error);
      res.status(500).json({ message: "Failed to fetch product" });
    }
  });

  app.get("/api/products/:id/design-config", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) {
        return res.status(500).json({ success: false, data: null, message: "Missing organization context" });
      }

      const productId = String(req.params.id);
      const product = await storage.getProductById(organizationId, productId);
      if (!product) {
        return res.status(404).json({ success: false, data: null, message: "Product not found" });
      }

      const config = await productDesignConfigRepository.getByProductId(organizationId, productId);

      return res.json({
        success: true,
        data: config,
        message: config ? "Product design config loaded" : "Product design config not configured",
      });
    } catch (error) {
      console.error("[GET /api/products/:id/design-config] Failed to fetch product design config:", error);
      return res.status(500).json({ success: false, data: null, message: "Failed to fetch product design config" });
    }
  });

  app.put("/api/products/:id/design-config", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) {
        return res.status(500).json({ success: false, data: null, message: "Missing organization context" });
      }

      const productId = String(req.params.id);
      const product = await storage.getProductById(organizationId, productId);
      if (!product) {
        return res.status(404).json({ success: false, data: null, message: "Product not found" });
      }

      const parsedData = insertProductDesignConfigSchema.parse(req.body);
      const configInput = Object.fromEntries(
        Object.entries(parsedData).map(([key, value]) => [key, typeof value === "string" && value.length === 0 ? null : value]),
      );

      const config = await productDesignConfigRepository.upsertForProduct(
        organizationId,
        productId,
        configInput as any,
      );

      return res.json({ success: true, data: config, message: "Product design config saved" });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({
          success: false,
          data: null,
          message: fromZodError(error).message,
          errors: error.errors,
        });
      }

      console.error("[PUT /api/products/:id/design-config] Failed to save product design config:", error);
      return res.status(500).json({ success: false, data: null, message: "Failed to save product design config" });
    }
  });

  app.post("/api/products", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });

      const product = await writeProduct(req,'products.create',{form:req.body});
      res.json(product);
    } catch (error) {
      if (error instanceof CanonicalProductMaterialError) {
        const status = error.code === "MATERIAL_NOT_FOUND" ? 404 : 400;
        return res.status(status).json({ success: false, code: error.code, message: error.message });
      }
      if(error instanceof StaffOperationError) return res.status(error.status).json({message:error.message});
      if (error instanceof z.ZodError) {
        console.error("[POST /api/products] Zod validation error:", error.errors);
        return res.status(400).json({
          message: fromZodError(error).message,
          errors: error.errors
        });
      }
      console.error("[POST /api/products] Error creating product:", error);
      console.error("Stack trace:", (error as Error).stack);
      res.status(500).json({
        message: "Failed to create product",
        error: (error as Error).message
      });
    }
  });

  // Normal Save for a live Product: metadata and an immutable ACTIVE PBV2
  // replacement commit together. Existing unpublished DRAFTs are untouched.
  app.post("/api/products/:id/save-live-configuration", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      const actorUserId = getUserId(req.user);
      if (!organizationId) return res.status(500).json({ success: false, message: "Missing organization context" });
      if (!actorUserId) return res.status(401).json({ success: false, message: "An authenticated actor is required." });
      const result = await writeProduct(req,'products.edit_live_configuration',{productId:String(req.params.id),request:req.body});
      return res.json({ success: true, data: result });
    } catch (error) {
      if (error instanceof CanonicalProductEditorSaveError) {
        const status = error.code === "PRODUCT_NOT_FOUND" ? 404 : error.code === "PRODUCT_SAVE_STALE" || error.code === "PRODUCT_SAVE_WARNINGS_CONFIRM_REQUIRED" ? 409 : 400;
        return res.status(status).json({ success: false, code: error.code, message: error.message, findings: error.findings });
      }
      if (error instanceof z.ZodError) {
        return res.status(400).json({ success: false, code: "PRODUCT_SAVE_INVALID", message: fromZodError(error).message, errors: error.errors });
      }
      if (error instanceof CanonicalProductPricingError) {
        return res.status(400).json({ success: false, code: error.code, message: error.message, findings: error.findings });
      }
      console.error("[PRODUCT_EDITOR_SAVE] Transaction failed", error);
      return res.status(500).json({ success: false, message: "Product Save failed; no changes were committed. Retry or contact support." });
    }
  });

  app.patch("/api/products/:id", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try {
      return res.json(await writeProduct(req,'products.patch',{productId:req.params.id,form:req.body}));
    } catch (error) {
      if(error instanceof StaffOperationError)return res.status(error.status).json({success:false,message:error.message});
      if (error instanceof z.ZodError) {
        return res.status(400).json({ success: false, message: fromZodError(error).message, errors: error.errors });
      }
      if (error instanceof CanonicalProductConfigurationError) {
        const status = error.code === "PRODUCT_NOT_FOUND" ? 404 : error.code === "PRODUCT_CONFIGURATION_STALE" ? 409 : 400;
        return res.status(status).json({ success: false, code: error.code, message: error.message });
      }
      if (error instanceof CanonicalProductPricingError) {
        const status = error.code === "PRODUCT_NOT_FOUND" ? 404 : error.code === "PRODUCT_PRICING_STALE" ? 409 : 400;
        return res.status(status).json({ success: false, code: error.code, message: error.message, findings: error.findings });
      }
      if (error instanceof CanonicalProductPricingEngineConfigurationError) {
        const status = error.code === "PRODUCT_NOT_FOUND" ? 404 : error.code === "PRODUCT_PRICING_ENGINE_STALE" ? 409 : 400;
        return res.status(status).json({ success: false, code: error.code, message: error.message });
      }
      if (error instanceof CanonicalProductMaterialError) {
        const status = error.code === "PRODUCT_NOT_FOUND" || error.code === "MATERIAL_NOT_FOUND" ? 404 : error.code === "PRODUCT_MATERIAL_STALE" ? 409 : 400;
        return res.status(status).json({ success: false, code: error.code, message: error.message });
      }
      if (error instanceof CanonicalProductLifecycleError) {
        const status = error.code === "PRODUCT_NOT_FOUND" ? 404 : error.code === "PRODUCT_LIFECYCLE_STALE" || error.code === "PBV2_DRAFT_MUST_BE_PUBLISHED" ? 409 : 400;
        return res.status(status).json({ success: false, code: error.code, message: error.message });
      }

      const errorId = (() => {
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const anyCrypto: any = globalThis.crypto;
          if (anyCrypto?.randomUUID) return anyCrypto.randomUUID();
        } catch {
          // ignore
        }
        return `err_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
      })();

      const productId = String(req.params.id);
      const bodyKeys = req?.body && typeof req.body === "object" ? Object.keys(req.body) : [];

      let optionsPreview: { length: number; preview: string } | null = null;
      try {
        if (req?.body && typeof req.body === "object" && "optionsJson" in req.body) {
          const text = JSON.stringify((req.body as any).optionsJson);
          optionsPreview = { length: text?.length ?? 0, preview: String(text || "").slice(0, 500) };
        }
      } catch {
        optionsPreview = { length: -1, preview: "<unstringifiable>" };
      }

      const anyErr: any = error as any;
      console.error("[PATCH /api/products/:id] Failed to update product", {
        errorId,
        productId,
        organizationId: getRequestOrganizationId(req) ?? undefined,
        bodyKeys,
        optionsPreview,
        errorMessage: anyErr?.message,
        errorCode: anyErr?.code,
        errorDetail: anyErr?.detail,
        errorConstraint: anyErr?.constraint,
      });

      res.status(500).json({ success: false, message: "Failed to update product", errorId });
    }
  });

  app.put("/api/products/:id/thumbnails", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
      const actor=staffActorFromRequest(req);
      const product=await db.transaction(async tx=>nativeProducts.execute('products.assign_images',actor,await nativeImageInput(actor,String(req.params.id),req.body?.thumbnailUrls,tx),tx),{isolationLevel:'serializable'});
      res.json(product);
    } catch (error) {
      if (error instanceof ProductImageAssignmentError) return res.status(error.statusCode).json({ message: error.message });
      if (error instanceof StaffOperationError) return res.status(error.status).json({message:error.message});
      console.error("Error updating product thumbnails:", error);
      res.status(500).json({ message: "Failed to update product thumbnails" });
    }
  });

  app.delete("/api/products/:id", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
      await storage.deleteProduct(organizationId, req.params.id);
      res.json({ message: "Product deleted successfully" });
    } catch (error) {
      console.error("Error deleting product:", error);
      res.status(500).json({ message: "Failed to delete product" });
    }
  });

  app.post('/api/products/clone-candidates', isAuthenticated, tenantContext, isAdminOrOwner, async (req, res) => {
    try { res.json(await nativeProducts.read('products.clone_candidates',staffActorFromRequest(req),req.body)); }
    catch(error){res.status(error instanceof StaffOperationError?error.status:500).json({message:error instanceof StaffOperationError?error.message:'Failed to find clone sources'});}
  });

  app.post("/api/products/:id/clone", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
      const clonedProduct = await writeProduct(req,'products.duplicate',{...req.body,productId:req.params.id});
      res.json(clonedProduct);
    } catch (error) {
      if(error instanceof StaffOperationError)return res.status(error.status).json({message:error.message});
      console.error("Error cloning product:", error);
      const message = error instanceof Error ? error.message : "Failed to clone product";
      if (message.startsWith("Cannot duplicate product") || message.includes("PBV2 active tree version not found")) {
        return res.status(409).json({ message });
      }
      res.status(500).json({ message: "Failed to clone product" });
    }
  });

  app.post("/api/products/:productId/duplicate", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });

      const duplicated = await writeProduct(req,'products.duplicate',{...req.body,productId:req.params.productId});
      return res.json(duplicated);
    } catch (error) {
      if(error instanceof StaffOperationError)return res.status(error.status).json({message:error.message});
      console.error("Error duplicating product:", error);
      const message = error instanceof Error ? error.message : "Failed to duplicate product";
      if (message.startsWith("Cannot duplicate product") || message.includes("PBV2 active tree version not found")) {
        return res.status(409).json({ message });
      }
      return res.status(500).json({ message: "Failed to duplicate product" });
    }
  });

  // ============================================================================
  // Product Options
  // ============================================================================

  app.get("/api/products/:id/options", isAuthenticated, tenantContext, async (req, res) => {
    try {return res.json(await nativeProducts.read('products.options',staffActorFromRequest(req),{productId:req.params.id}));
    } catch (error) {
      if(error instanceof StaffOperationError) return res.status(error.status).json({success:false,message:error.message,...(error instanceof OverrideError?{findings:error.findings}:{})});
      console.error("Error fetching product options:", error);
      res.status(500).json({ message: "Failed to fetch product options" });
    }
  });

  app.post("/api/products/:id/options", isAuthenticated, tenantContext, isAdmin, async (req, res) => {
    try {return res.json(await writeProduct(req,'products.edit_option',{productId:req.params.id,change:{kind:'create',form:req.body}}));
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: fromZodError(error).message });
      }
      if(error instanceof StaffOperationError) return res.status(error.status).json({success:false,message:error.message,...(error instanceof OverrideError?{findings:error.findings}:{})});
      console.error("Error creating product option:", error);
      res.status(500).json({ message: "Failed to create product option" });
    }
  });

  app.patch("/api/products/:productId/options/:id", isAuthenticated, tenantContext, isAdmin, async (req, res) => {
    try {return res.json(await writeProduct(req,'products.edit_option',{productId:req.params.productId,change:{kind:'update',id:req.params.id,form:req.body}}));
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: fromZodError(error).message });
      }
      if(error instanceof StaffOperationError) return res.status(error.status).json({success:false,message:error.message,...(error instanceof OverrideError?{findings:error.findings}:{})});
      console.error("Error updating product option:", error);
      res.status(500).json({ message: "Failed to update product option" });
    }
  });

  app.delete("/api/products/:productId/options/:id", isAuthenticated, tenantContext, isAdmin, async (req, res) => {
    try {return res.json(await writeProduct(req,'products.edit_option',{productId:req.params.productId,change:{kind:'delete',id:req.params.id}}));
    } catch (error) {
      if(error instanceof StaffOperationError) return res.status(error.status).json({success:false,message:error.message,...(error instanceof OverrideError?{findings:error.findings}:{})});
      console.error("Error deleting product option:", error);
      res.status(500).json({ message: "Failed to delete product option" });
    }
  });

  // ============================================================================
  // Product Variants
  // ============================================================================

  app.get("/api/products/:id/variants", isAuthenticated, tenantContext, async (req, res) => {
    try {
      const variants = await nativeProducts.read('products.variants',staffActorFromRequest(req),{productId:req.params.id});
      res.json(variants);
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({message:error.message});
      console.error("Error fetching product variants:", error);
      res.status(500).json({ message: "Failed to fetch product variants" });
    }
  });

  app.post("/api/products/:id/variants", isAuthenticated, tenantContext, isAdmin, async (req, res) => {
    try {
      const {productId:_ignored,id:_id,...fields}=req.body ?? {};
      const variant = await writeProduct(req,'products.edit_variant',{productId:req.params.id,change:{kind:'create',fields}});
      res.json(variant);
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({message:error.message});
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: fromZodError(error).message });
      }
      console.error("Error creating product variant:", error);
      res.status(500).json({ message: "Failed to create product variant" });
    }
  });

  app.patch("/api/products/:productId/variants/:id", isAuthenticated, tenantContext, isAdmin, async (req, res) => {
    try {
      const {productId:_ignored,id:_id,...fields}=req.body ?? {};
      const variant = await writeProduct(req,'products.edit_variant',{productId:req.params.productId,change:{kind:'update',variantId:req.params.id,fields}});
      res.json(variant);
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({message:error.message});
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: fromZodError(error).message });
      }
      console.error("Error updating product variant:", error);
      res.status(500).json({ message: "Failed to update product variant" });
    }
  });

  app.delete("/api/products/:productId/variants/:id", isAuthenticated, tenantContext, isAdmin, async (req, res) => {
    try {
      await writeProduct(req,'products.edit_variant',{productId:req.params.productId,change:{kind:'delete',variantId:req.params.id}});
      res.json({ message: "Product variant deleted successfully" });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({message:error.message});
      console.error("Error deleting product variant:", error);
      res.status(500).json({ message: "Failed to delete product variant" });
    }
  });

}
