import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { materialFamilies, materialFamilyVariantDimensions, materialVariantValues } from '@shared/schema';
import { db } from '../db';
import { dimensionFields, familyFields, familyForm, materialCreateDocument } from '../services/inventory/materialFamilyBatch';
import { materialFamilyAssignmentService } from '../services/materialFamilyAssignment.service';
import { materialFamilyCreationService } from '../services/materialFamilyCreation.service';
import { MaterialFamilyLifecycleError, materialFamilyLifecycleService } from '../services/materialFamilyLifecycle.service';
import { materialMutationService } from '../services/materialMutation.service';
import { defineStaffProtected, StaffOperationError, type StaffOperationTransaction } from './index';
import { canAdministerInventory, inventoryReviewRevision } from './inventory';

export const createMaterialFamily = defineStaffProtected({
  id: 'materialFamilies.create',
  description: 'Create an organizational family with initial variant dimensions',
  transports: [{ method: 'POST', path: '/api/material-families' }],
  input: familyForm.refine(i => new Set(i.dimensions.map(d => d.key)).size === i.dimensions.length, 'Dimension keys must be unique'),
  available: canAdministerInventory,
  version: '1',
  effects: ['Create organizational material family', 'Create the listed dimensions in order; no stock changes'],
  async authorize({ organizationId }, i, tx) {
    const [existing] = await (tx ?? db).select({ id: materialFamilies.id }).from(materialFamilies)
      .where(and(eq(materialFamilies.organizationId, organizationId), eq(materialFamilies.name, i.name))).limit(1);
    if (existing) throw new StaffOperationError(409, 'Material family name already exists in this organization');
  },
  preview: (a, i) => ({ revision: JSON.stringify([a.organizationId, i.name, 'absent']), summary: `Create material family ${i.name}`, details: i }),
  execute: (a, i, tx) => materialFamilyCreationService.createFamily({ organizationId: a.organizationId, ...i }, tx),
});

export const updateMaterialFamily = defineStaffProtected({
  id: 'materialFamilies.update',
  description: 'Update material family metadata and active status',
  transports: [{ method: 'PATCH', path: '/api/material-families/:id' }],
  input: z.object({
    familyId: z.string().min(1),
    changes: z.object({ ...familyFields, name: familyFields.name.optional(), isActive: z.boolean().optional() })
      .strict().refine(i => Object.keys(i).length > 0),
  }).strict(),
  available: canAdministerInventory,
  version: '1',
  effects: ['Update family metadata or lifecycle without altering child stock'],
  authorize: () => {},
  async preview({ organizationId }, { familyId, changes }, tx) {
    const query = (tx ?? db).select().from(materialFamilies).where(and(eq(materialFamilies.organizationId, organizationId), eq(materialFamilies.id, familyId)));
    const [family] = await (tx ? query.for('update') : query);
    if (!family) throw new StaffOperationError(404, 'Material family not found');
    return { revision: inventoryReviewRevision(family), summary: `Update material family ${family.name}`, details: { familyId, before: { name: family.name, description: family.description, isActive: family.isActive }, changes } };
  },
  async execute({ organizationId }, { familyId, changes }, tx) {
    if (changes.isActive !== undefined && Object.keys(changes).length === 1) return materialFamilyLifecycleService.updateLifecycle({ organizationId, familyId, isActive: changes.isActive }, tx);
    const [updated] = await tx.update(materialFamilies).set({ ...changes, updatedAt: new Date() }).where(and(eq(materialFamilies.id, familyId), eq(materialFamilies.organizationId, organizationId))).returning();
    if (!updated) throw new StaffOperationError(404, 'Material family not found');
    return updated;
  },
});

const dimensionTarget = z.object({ familyId: z.string().min(1), dimensionId: z.string().min(1) }).strict();
const sortOrder = z.number().int().min(0).max(1000).optional();

async function familyDimensions(organizationId: string, familyId: string, tx?: StaffOperationTransaction) {
  const executor = tx ?? db;
  const query = executor.select().from(materialFamilies).where(and(eq(materialFamilies.organizationId, organizationId), eq(materialFamilies.id, familyId)));
  const [family] = await (tx ? query.for('update') : query);
  if (!family) throw new MaterialFamilyLifecycleError('FAMILY_NOT_FOUND', 'Material family not found', 404);
  const dims = await executor.select().from(materialFamilyVariantDimensions)
    .where(and(eq(materialFamilyVariantDimensions.organizationId, organizationId), eq(materialFamilyVariantDimensions.materialFamilyId, familyId)))
    .orderBy(materialFamilyVariantDimensions.id);
  return { family, dims };
}

export const addMaterialFamilyDimension = defineStaffProtected({
  id: 'materialFamilies.addDimension',
  description: 'Add a variant dimension to a material family',
  transports: [{ method: 'POST', path: '/api/material-families/:id/dimensions' }],
  input: z.object({ familyId: z.string().min(1), ...dimensionFields, sortOrder }).strict(),
  available: canAdministerInventory,
  version: '1',
  effects: ['Create one variant dimension on the selected family'],
  async authorize({ organizationId }, i, tx) {
    const { dims } = await familyDimensions(organizationId, i.familyId, tx);
    if (dims.some(d => d.key === i.key)) throw new StaffOperationError(409, 'That variant dimension already exists for this family');
  },
  async preview({ organizationId }, i, tx) {
    const { family, dims } = await familyDimensions(organizationId, i.familyId, tx);
    return { revision: inventoryReviewRevision([family.updatedAt, dims]), summary: `Add ${i.displayName} to ${family.name}`, details: { ...i, familyName: family.name } };
  },
  execute: ({ organizationId }, i, tx) => materialFamilyLifecycleService.createDimension({ organizationId, ...i, executor: tx }),
});

const dimensionState = async (organizationId: string, i: z.infer<typeof dimensionTarget>, tx?: StaffOperationTransaction) => {
  const { family, dims } = await familyDimensions(organizationId, i.familyId, tx);
  const dimension = dims.find(d => d.id === i.dimensionId);
  if (!dimension) throw new MaterialFamilyLifecycleError('DIMENSION_NOT_FOUND', 'Variant dimension not found', 404);
  return { familyName: family.name, dimension };
};

export const updateMaterialFamilyDimension = defineStaffProtected({
  id: 'materialFamilies.updateDimension',
  description: 'Rename or reorder a variant dimension',
  transports: [{ method: 'PATCH', path: '/api/material-families/:familyId/dimensions/:dimensionId' }],
  input: dimensionTarget.extend({ displayName: dimensionFields.displayName.optional(), sortOrder }).refine(i => i.displayName !== undefined || i.sortOrder !== undefined),
  available: canAdministerInventory,
  version: '1',
  effects: ['Update selected dimension display name or sort order'],
  async authorize({ organizationId }, i, tx) {
    await dimensionState(organizationId, i, tx);
  },
  async preview({ organizationId }, i, tx) {
    const before = await dimensionState(organizationId, i, tx);
    return { revision: JSON.stringify(before), summary: `Update ${before.dimension.displayName} on ${before.familyName}`, details: { before, changes: i } };
  },
  execute: ({ organizationId }, i, tx) => materialFamilyLifecycleService.updateDimension({ organizationId, ...i }, tx),
});

export const removeMaterialFamilyDimension = defineStaffProtected({
  id: 'materialFamilies.removeDimension',
  description: 'Remove an unused variant dimension',
  transports: [{ method: 'DELETE', path: '/api/material-families/:familyId/dimensions/:dimensionId' }],
  input: dimensionTarget,
  available: canAdministerInventory,
  version: '1',
  effects: ['Delete selected unused dimension; existing variant values cannot be removed'],
  async authorize({ organizationId }, i, tx) {
    await dimensionState(organizationId, i, tx);
    const [used] = await (tx ?? db).select({ id: materialVariantValues.id }).from(materialVariantValues)
      .where(and(eq(materialVariantValues.organizationId, organizationId), eq(materialVariantValues.dimensionId, i.dimensionId))).limit(1);
    if (used) throw new MaterialFamilyLifecycleError('DIMENSION_IN_USE', 'A dimension with persisted variant values cannot be removed', 409);
  },
  async preview({ organizationId }, i, tx) {
    const before = await dimensionState(organizationId, i, tx);
    return { revision: JSON.stringify(before), summary: `Remove ${before.dimension.displayName} from ${before.familyName}`, details: before };
  },
  async execute({ organizationId }, i, tx) {
    await materialFamilyLifecycleService.removeDimension({ organizationId, ...i }, tx);
    return { dimensionId: i.dimensionId };
  },
});

const variantValuesInput = z.array(z.object({
  dimensionId: z.string().min(1),
  value: z.string().trim().min(1).max(255),
}).strict()).max(8).default([]);

export const assignMaterialFamily = defineStaffProtected({
  id: 'materialFamilies.assign',
  description: 'Assign or detach a concrete material and replace its dimension values',
  transports: [{ method: 'PUT', path: '/api/materials/:id/family' }],
  input: z.object({ materialId: z.string().min(1), familyId: z.string().min(1).nullable(), values: variantValuesInput }).strict(),
  available: canAdministerInventory,
  version: '1',
  effects: ['Change material family membership', 'Replace material dimension values; stock is unchanged'],
  authorize: () => {},
  async preview({ organizationId }, i, tx) {
    const { material, before, family, dimensions, values } = await materialFamilyAssignmentService.prepare({ organizationId, ...i, executor: tx });
    return {
      revision: inventoryReviewRevision([material.id, material.updatedAt, material.materialFamilyId, before, family, dimensions]),
      summary: family ? `Assign ${material.name} to ${family.name}` : `Detach ${material.name} from its family`,
      details: { materialId: material.id, previousFamilyId: material.materialFamilyId, previousValues: before, family, dimensions, values },
    };
  },
  execute: ({ organizationId }, i, tx) => materialFamilyAssignmentService.assign({ organizationId, ...i, executor: tx }),
});

export const createMaterialFamilyVariant = defineStaffProtected({
  id: 'materialFamilies.createVariant',
  description: 'Create a concrete inventory-bearing family variant',
  transports: [{ method: 'POST', path: '/api/material-families/:id/variants' }],
  input: z.object({ material: materialCreateDocument }).strict().extend({ familyId: z.string().min(1), values: variantValuesInput }),
  available: canAdministerInventory,
  version: '1',
  effects: ['Create material with reviewed costs and opening stock', 'Assign family, dimension values and eligible product links'],
  authorize: () => {},
  async preview({ organizationId }, i, tx) {
    const creation = await materialMutationService.previewCreate(organizationId, { ...i.material, materialFamilyId: null }, tx, true);
    const assignment = await materialFamilyAssignmentService.prepareValues({ organizationId, familyId: i.familyId, values: i.values, executor: tx });
    const details = { creation, assignment };
    return { revision: inventoryReviewRevision(details), summary: `Create ${i.material.name} in ${assignment.family.name}`, details };
  },
  execute: ({ organizationId }, i, tx) => materialFamilyCreationService.createVariant({ organizationId, ...i }, tx),
});
