/**
 * PBV2 Product Export Mapper
 * 
 * Serializes database product records (including PBV2 tree versions) into 
 * portable JSON format suitable for cross-org import/export.
 * 
 * Key principles:
 * - Use stable keys (SKU, slug, name) instead of raw database IDs
 * - Export complete PBV2 tree structures (ACTIVE + DRAFT)
 * - Preserve all pricing configuration and calculator settings
 * - Include reference mappings for resolution on import
 */

import { summarizeProductExportItem, type ProductExportV2, type ProductExportV2Item } from "@shared/importExportSchemas";
import { normalizePbv2ExportOptions } from "@shared/pbv2ExportOptionNormalizer";
import type { db as DbType } from "../db";
import { isPbv2ProductPayloadLike } from "@shared/pbv2/legacyPriceBreaks";

type Product = any; // From Drizzle select
type Pbv2TreeVersion = any;
type ProductType = any;
type Material = any;
type PricingFormula = any;

const NO_CUSTOMER_OPTIONS_WARNING = "NO_CUSTOMER_OPTIONS";

export interface ExportMapperContext {
  db: Pick<typeof DbType,'select'>;
  organizationId: string;
  orgName?: string;
}

/**
 * Export all products for an organization with full PBV2 trees
 */
export async function exportProducts(
  ctx: ExportMapperContext,
  products: Product[],
  pbv2Trees: Map<string, { active?: Pbv2TreeVersion; draft?: Pbv2TreeVersion }>,
  productTypes: ProductType[],
  materials: Material[],
  pricingFormulas: PricingFormula[] = [],
): Promise<ProductExportV2> {
  
  // Build lookup maps for reference resolution
  const productTypeById = new Map(productTypes.map(pt => [pt.id, pt]));
  const materialById = new Map(materials.map(m => [m.id, m]));
  const pricingFormulaById = new Map(pricingFormulas.map(formula => [formula.id, formula]));
  
  const exportedProducts: ProductExportV2Item[] = [];
  
  for (const product of products) {
    const pbv2Data = pbv2Trees.get(product.id);
    const activeTreeJson = pbv2Data?.active?.treeJson ?? product.optionTreeJson ?? undefined;
    const draftTreeJson = pbv2Data?.draft?.treeJson ?? undefined;
    const isPbv2Product = Boolean(activeTreeJson || draftTreeJson || isPbv2ProductPayloadLike({ ...product, pbv2: pbv2Data }));
    
    // Resolve product type reference
    const productTypeName = product.productTypeId 
      ? productTypeById.get(product.productTypeId)?.name 
      : undefined;
    
    // Resolve primary material reference
    const primaryMaterialSku = product.primaryMaterialId
      ? materialById.get(product.primaryMaterialId)?.sku
      : undefined;
    
    // Generate slug from name if not explicitly stored
    const slug = generateSlugFromName(product.name);
    
    const exportItem: ProductExportV2Item = {
      name: product.name,
      slug,
      description: product.description || "",
      category: product.category || undefined,
      productTypeName,
      
      // Pricing configuration
      pricingMode: product.pricingMode || "area",
      pricingFormula: product.pricingFormula || undefined,
      pricingEngine: product.pricingEngine || "pricingProfile",
      pricingFormulaRef: product.pricingFormulaId && pricingFormulaById.get(product.pricingFormulaId)?.code
        ? { code: pricingFormulaById.get(product.pricingFormulaId)!.code, name: pricingFormulaById.get(product.pricingFormulaId)!.name }
        : undefined,
      pricingProfileKey: product.pricingProfileKey || undefined,
      pricingProfileConfig: product.pricingProfileConfig || undefined,
      
      primaryMaterialSku,
      
      // Nesting calculator
      useNestingCalculator: product.useNestingCalculator || false,
      sheetWidth: product.sheetWidth ? Number(product.sheetWidth) : undefined,
      sheetHeight: product.sheetHeight ? Number(product.sheetHeight) : undefined,
      materialType: product.materialType || undefined,
      minPricePerItem: product.minPricePerItem ? Number(product.minPricePerItem) : undefined,
      nestingVolumePricing: product.nestingVolumePricing || undefined,
      
      // Legacy price breaks are non-PBV2 only; PBV2 tiers live in meta.pricingV2.
      priceBreaks: isPbv2Product ? undefined : product.priceBreaks || undefined,
      
      // Flags
      isService: product.isService || false,
      requiresProductionJob: product.requiresProductionJob ?? true,
      isTaxable: product.isTaxable ?? true,
      isActive: product.isActive ?? true,
      artworkPolicy: product.artworkPolicy || "not_required",
      
      // Display
      variantLabel: product.variantLabel || "Variant",
      storeUrl: product.storeUrl || undefined,
      showStoreLink: product.showStoreLink ?? true,
      thumbnailUrls: product.thumbnailUrls || [],
      
      // Legacy options
      optionsJson: product.optionsJson || undefined,
      optionTreeJson: activeTreeJson || undefined,
      
      // PBV2 tree export
      pbv2: activeTreeJson || draftTreeJson ? {
        hasActiveTree: !!activeTreeJson,
        activeTree: activeTreeJson ? {
          schemaVersion: pbv2Data?.active?.schemaVersion || 1,
          treeJson: activeTreeJson,
          publishedAt: pbv2Data?.active?.publishedAt?.toISOString() || null,
        } : undefined,
        hasDraft: !!draftTreeJson,
        draftTree: draftTreeJson ? {
          schemaVersion: pbv2Data?.draft?.schemaVersion || 1,
          treeJson: draftTreeJson,
        } : undefined,
      } : undefined,
    };

    const summary = summarizeProductExportItem(exportItem);
    Object.assign(exportItem, summary);

    if (isPbv2Product && activeTreeJson && summary.optionCount === 0) {
      const normalization = normalizePbv2ExportOptions(activeTreeJson);
      const hasSimplePricing = summary.pricingConfigPresent;
      if (hasSimplePricing) {
        exportItem.exportWarnings = Array.from(new Set([
          ...(exportItem.exportWarnings ?? []),
          NO_CUSTOMER_OPTIONS_WARNING,
        ]));
        exportItem.productKind = product.isService ? "service" : "simple";
        exportedProducts.push(exportItem);
        continue;
      }

      const metadata = {
        productId: product.id,
        productName: product.name,
        rootKeys: normalization.diagnostics.rootKeys,
        totalTraversedNodes: normalization.diagnostics.totalTraversedNodes,
        detectedOptionLikeNodes: normalization.diagnostics.detectedOptionLikeNodes,
        skippedReasons: normalization.diagnostics.skippedReasons,
      };
      console.error("[PBV2 Export] Zero-option runtime tree", metadata);
      const error = new Error(
        normalization.diagnostics.totalTraversedNodes > 0
          ? `PBV2 export for "${product.name}" produced zero options from a populated runtime tree. Export aborted to avoid creating a shell product.`
          : `PBV2 export for "${product.name}" has no exportable PBV2 options. Export aborted to avoid creating a shell product.`,
      );
      (error as any).code = "PBV2_EXPORT_ZERO_OPTIONS";
      (error as any).metadata = metadata;
      throw error;
    }
    
    exportedProducts.push(exportItem);
  }
  
  // Build mapping tables
  const mappings = {
    productTypes: productTypes.map(pt => ({
      name: pt.name,
      id: pt.id,
    })),
    materials: materials.map(m => ({
      sku: m.sku,
      name: m.name,
      id: m.id,
    })),
    pricingFormulas: pricingFormulas.flatMap(formula => formula.code ? [{ code: formula.code, name: formula.name }] : []),
  };
  
  return {
    schemaVersion: "products-export/v2",
    exportedAt: new Date().toISOString(),
    orgId: ctx.organizationId,
    orgName: ctx.orgName,
    products: exportedProducts,
    mappings,
  };
}

/**
 * Generate a stable slug from product name
 */
function generateSlugFromName(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, '') // Remove special chars
    .replace(/\s+/g, '-') // Spaces to hyphens
    .replace(/-+/g, '-') // Collapse multiple hyphens
    .replace(/^-|-$/g, ''); // Trim hyphens
}
