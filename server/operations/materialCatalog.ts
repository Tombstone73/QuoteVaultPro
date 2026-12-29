import { and, eq, inArray, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { materialFamilies, materialFamilyVariantDimensions, materialProductLinks, materialVariantValues, materials } from '@shared/schema';
import { db } from '../db';
import { materialFamilyCreationService } from '../services/materialFamilyCreation.service';
import { InventoryRepository } from '../storage/inventory.repo';
import { defineStaffRead, StaffOperationError } from './index';
import { toPublicMaterial } from './inventory';

const inventory = new InventoryRepository();

export const materialList = defineStaffRead({
  id: 'materials.list', mcpRead: true,
  description: 'Search this organization’s material catalog by product name, internal SKU or vendor SKU. Returns stored catalog fields, including width (inches) and rollLengthFt (feet) when populated. Include inactive records when checking for an existing material.',
  transports: [{ method: 'GET', path: '/api/materials' }],
  input: z.object({
    search: z.string().trim().optional(),
    includeInactive: z.boolean().optional(),
    limit: z.number().int().min(1).max(200).optional(),
  }).strict(),
  available: () => true,
  authorize: () => {},
  async read({ organizationId }, { search, includeInactive, limit }) {
    let list = await inventory.getAllMaterials(organizationId);
    const familyIds = Array.from(new Set(list.map((material: any) => String(material.materialFamilyId || '')).filter(Boolean)));
    const familyNames = familyIds.length
      ? new Map((await db.select({ id: materialFamilies.id, name: materialFamilies.name })
        .from(materialFamilies)
        .where(and(eq(materialFamilies.organizationId, organizationId), inArray(materialFamilies.id, familyIds))))
        .map((family) => [family.id, family.name]))
      : new Map<string, string>();
    const variantMaterialIds = list.filter((material) => material.materialFamilyId).map((material) => material.id);
    const variantValuesByMaterial = new Map<string, Array<{ dimensionId: string; value: string }>>();
    if (variantMaterialIds.length) {
      const variantRows = await db.select({
        materialId: materialVariantValues.materialId,
        dimensionId: materialVariantValues.dimensionId,
        value: materialVariantValues.value,
      })
        .from(materialVariantValues)
        .innerJoin(materialFamilyVariantDimensions, and(
          eq(materialFamilyVariantDimensions.id, materialVariantValues.dimensionId),
          eq(materialFamilyVariantDimensions.organizationId, organizationId),
        ))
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
      ? await db.select({ materialId: materialProductLinks.materialId, productId: materialProductLinks.productId })
        .from(materialProductLinks)
        .where(and(
          eq(materialProductLinks.organizationId, organizationId),
          inArray(materialProductLinks.materialId, materialIds),
          isNull(materialProductLinks.removedAt),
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
      const materialsList = list.slice(0, limit ?? 20).map((m: any) => ({
        id: m.id,
        name: m.name,
        displayLabel: m.displayLabel || m.name,
        sku: m.sku,
        vendorSku: m.vendorSku,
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
  },
});

export const materialDetail = defineStaffRead({
  id: 'materials.get', mcpRead: true,
  description: 'Read a material and linked product IDs. Stored width is in inches and rollLengthFt is in feet when populated.',
  transports: [{ method: 'GET', path: '/api/materials/:id' }],
  input: z.object({ materialId: z.string().min(1) }).strict(),
  available: () => true,
  authorize: () => {},
  async read({ organizationId }, { materialId }) {
    const material = await inventory.getMaterialById(organizationId, materialId);
    if (!material) throw new StaffOperationError(404, 'Material not found');
    const linkedProducts = await inventory.listProductsForMaterial(organizationId, materialId, { activeOnly: true });
    return { ...toPublicMaterial(material), linkedProductIds: linkedProducts.map(product => product.id) };
  },
});

// Families organize concrete variants. Inventory selectors still use Material IDs.
export const materialFamilyList = defineStaffRead({
  id: 'materialFamilies.list', mcpRead: true,
  description: 'List material families, dimensions and concrete variants',
  transports: [{ method: 'GET', path: '/api/material-families' }],
  input: z.object({}).strict(),
  available: () => true,
  authorize: () => {},
  async read({ organizationId }) {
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
    return families.map((family) => ({
      ...family,
      dimensions: dimensions.filter((dimension) => dimension.materialFamilyId === family.id),
      variants: variants.filter((material) => material.materialFamilyId === family.id)
        .map((material) => ({ ...toPublicMaterial(material), variantValues: valuesByMaterial.get(material.id) ?? [] })),
    }));
  },
});

export const materialFamilyDetail = defineStaffRead({
  id: 'materialFamilies.get', mcpRead: true,
  description: 'Read a material family, dimensions and concrete variants',
  transports: [{ method: 'GET', path: '/api/material-families/:id' }],
  input: z.object({ familyId: z.string().min(1) }).strict(),
  available: () => true,
  authorize: () => {},
  async read({ organizationId }, { familyId }) {
    const context = await materialFamilyCreationService.getFamilyContext(organizationId, familyId);
    if (!context) throw new StaffOperationError(404, 'Material family not found');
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
    return {
      ...context.family,
      dimensions: context.dimensions,
      variants: context.variants.map((material) => ({ ...toPublicMaterial(material), variantValues: valuesByMaterial.get(material.id) ?? [] })),
    };
  },
});
