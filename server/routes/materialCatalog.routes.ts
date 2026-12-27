import type { Express, Request, RequestHandler } from 'express';
import { insertMaterialSchema } from '@shared/schema';
import { z } from 'zod';
import { fromZodError } from 'zod-validation-error';
import { db } from '../db';
import { StaffOperationError, staffActorFromRequest, staffOperationsFor } from '../operations';
import { materialDetail, materialFamilyDetail, materialFamilyList, materialList } from '../operations/materialCatalog';
import { materialLookup } from '../services/inventory/materialLookup';
import { familyBatchOperation } from '../services/inventory/materialFamilyBatch';
import { normalizeMaterialPurchaseUnits } from '../services/inventory/materialPurchaseUnits';
import { MaterialFamilyAssignmentError, type materialFamilyAssignmentService } from '../services/materialFamilyAssignment.service';
import type { materialFamilyCreationService } from '../services/materialFamilyCreation.service';
import { MaterialFamilyLifecycleError } from '../services/materialFamilyLifecycle.service';
import { MaterialMutationError } from '../services/materialMutation.service';
import { buildMaterialLinkWarning, toPublicMaterial } from '../operations/inventory';
import {
  addMaterialFamilyDimension, assignMaterialFamily, createMaterialFamily, createMaterialFamilyVariant,
  removeMaterialFamilyDimension, updateMaterialFamily, updateMaterialFamilyDimension,
} from '../operations/materialFamilyMutations';

type CatalogMiddleware = {
  isAuthenticated: RequestHandler;
  tenantContext: RequestHandler;
};

export function registerMaterialCatalogRoutes(app: Express, { isAuthenticated, tenantContext }: CatalogMiddleware) {
  const operations = staffOperationsFor(app);
  operations.register(materialLookup);
  operations.register(materialList);

  app.get('/api/materials', isAuthenticated, tenantContext, async (req, res) => {
    try {
      if (req.query.materialName !== undefined || req.query.familyName !== undefined) {
        const data = await operations.read(materialLookup.id, staffActorFromRequest(req), req.query);
        return res.json({ success: true, data });
      }

      const limit = Number(req.query.limit);
      const data = await operations.read(materialList.id, staffActorFromRequest(req), {
        search: typeof req.query.search === 'string' ? req.query.search : undefined,
        includeInactive: String(req.query.includeInactive).toLowerCase() === 'true',
        limit: req.query.limit === undefined ? undefined : Number.isFinite(limit) ? Math.max(1, Math.min(200, Math.floor(limit))) : 20,
      });
      return res.json({ success: true, data });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
      console.error('Error listing materials', error);
      return res.status(500).json({ error: 'Failed to list materials' });
    }
  });
}

export function registerMaterialDetailRoute(app: Express, { isAuthenticated, tenantContext }: CatalogMiddleware) {
  const operations = staffOperationsFor(app);
  operations.register(materialDetail);
  app.get('/api/materials/:id', isAuthenticated, tenantContext, async (req, res) => {
    try {
      const data = await operations.read(materialDetail.id, staffActorFromRequest(req), { materialId: req.params.id });
      return res.json({ success: true, data });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
      console.error('Error fetching material', error);
      return res.status(500).json({ error: 'Failed to fetch material' });
    }
  });
}

export function registerMaterialFamilyReadRoutes(app: Express, { isAuthenticated, tenantContext }: CatalogMiddleware) {
  const operations = staffOperationsFor(app);
  operations.register(materialFamilyList);
  app.get('/api/material-families', isAuthenticated, tenantContext, async (req, res) => {
    try {
      const data = await operations.read(materialFamilyList.id, staffActorFromRequest(req), {});
      return res.json({ success: true, data });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
      console.error('Error listing material families', error);
      return res.status(500).json({ error: 'Failed to list material families' });
    }
  });

  operations.register(materialFamilyDetail);
  app.get('/api/material-families/:id', isAuthenticated, tenantContext, async (req, res) => {
    try {
      const data = await operations.read(materialFamilyDetail.id, staffActorFromRequest(req), { familyId: req.params.id });
      return res.json({ success: true, data });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
      console.error('Error loading material family', error);
      return res.status(500).json({ error: 'Failed to load material family' });
    }
  });
}

function hasMaterialOrganization(req: Request): boolean {
  return Boolean(req.organizationId || req.headers['x-organization-id']);
}

export function registerMaterialFamilyMutationRoutes(
  app: Express,
  { isAuthenticated, tenantContext, isAdminOrOwner }: CatalogMiddleware & { isAdminOrOwner: RequestHandler },
) {
  const operations = staffOperationsFor(app);

  operations.register(createMaterialFamily);
  const familyBatch = familyBatchOperation(operations);
  operations.register(familyBatch);
  app.post('/api/material-families', isAuthenticated, tenantContext, isAdminOrOwner, async (req, res) => {
    try {
      if (!hasMaterialOrganization(req)) return res.status(500).json({ error: 'Missing organization context' });
      if (req.body?.variants !== undefined) {
        const result = await db.transaction(tx => operations.execute(familyBatch.id, staffActorFromRequest(req), req.body, tx)) as { status: string };
        return res.status(result.status === 'partially_failed' ? 207 : 201).json({ success: result.status === 'succeeded', data: result });
      }
      const created = await db.transaction(tx => operations.execute(createMaterialFamily.id, staffActorFromRequest(req), req.body, tx));
      return res.status(201).json({ success: true, data: created });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
      if ((error as any)?.code === '23505' || (error as any)?.cause?.code === '23505') return res.status(409).json({ error: 'Material family name already exists in this organization' });
      console.error('Error creating material family', error);
      return res.status(500).json({ error: 'Failed to create material family' });
    }
  });

  operations.register(updateMaterialFamily);
  app.patch('/api/material-families/:id', isAuthenticated, tenantContext, isAdminOrOwner, async (req, res) => {
    try {
      if (!hasMaterialOrganization(req)) return res.status(500).json({ error: 'Missing organization context' });
      const updated = await db.transaction(tx => operations.execute(updateMaterialFamily.id, staffActorFromRequest(req), { familyId: req.params.id, changes: req.body }, tx));
      if (!updated) return res.status(404).json({ error: 'Material family not found' });
      return res.json({ success: true, data: updated });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
      if (error instanceof MaterialFamilyLifecycleError) return res.status(error.statusCode).json({ error: error.message, code: error.code });
      if ((error as any)?.code === '23505' || (error as any)?.cause?.code === '23505') return res.status(409).json({ error: 'Material family name already exists in this organization' });
      return res.status(500).json({ error: 'Failed to update material family' });
    }
  });

  operations.register(addMaterialFamilyDimension);
  app.post('/api/material-families/:id/dimensions', isAuthenticated, tenantContext, isAdminOrOwner, async (req, res) => {
    try {
      if (!hasMaterialOrganization(req)) return res.status(500).json({ error: 'Missing organization context' });
      const dimension = await db.transaction(tx => operations.execute(addMaterialFamilyDimension.id, staffActorFromRequest(req), { ...req.body, familyId: req.params.id }, tx));
      return res.status(201).json({ success: true, data: dimension });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
      if (error instanceof MaterialFamilyLifecycleError) return res.status(error.statusCode).json({ error: error.message, code: error.code });
      if ((error as any)?.code === '23505') return res.status(409).json({ error: 'That variant dimension already exists for this family' });
      return res.status(500).json({ error: 'Failed to create variant dimension' });
    }
  });

  operations.register(updateMaterialFamilyDimension);
  app.patch('/api/material-families/:familyId/dimensions/:dimensionId', isAuthenticated, tenantContext, isAdminOrOwner, async (req, res) => {
    try {
      if (!hasMaterialOrganization(req)) return res.status(500).json({ error: 'Missing organization context' });
      const dimension = await db.transaction(tx => operations.execute(updateMaterialFamilyDimension.id, staffActorFromRequest(req), { ...req.body, familyId: req.params.familyId, dimensionId: req.params.dimensionId }, tx));
      return res.json({ success: true, data: dimension });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
      if (error instanceof MaterialFamilyLifecycleError) return res.status(error.statusCode).json({ error: error.message, code: error.code });
      return res.status(500).json({ error: 'Failed to update variant dimension' });
    }
  });

  operations.register(removeMaterialFamilyDimension);
  app.delete('/api/material-families/:familyId/dimensions/:dimensionId', isAuthenticated, tenantContext, isAdminOrOwner, async (req, res) => {
    try {
      if (!hasMaterialOrganization(req)) return res.status(500).json({ error: 'Missing organization context' });
      await db.transaction(tx => operations.execute(removeMaterialFamilyDimension.id, staffActorFromRequest(req), { familyId: req.params.familyId, dimensionId: req.params.dimensionId }, tx));
      return res.json({ success: true });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
      if (error instanceof MaterialFamilyLifecycleError) return res.status(error.statusCode).json({ error: error.message, code: error.code });
      return res.status(500).json({ error: 'Failed to remove variant dimension' });
    }
  });

  operations.register(assignMaterialFamily);
  app.put('/api/materials/:id/family', isAuthenticated, tenantContext, isAdminOrOwner, async (req, res) => {
    try {
      if (!hasMaterialOrganization(req)) return res.status(500).json({ error: 'Missing organization context' });
      const result = await db.transaction(tx => operations.execute(assignMaterialFamily.id, staffActorFromRequest(req), { ...req.body, materialId: req.params.id }, tx)) as Awaited<ReturnType<typeof materialFamilyAssignmentService.assign>>;
      return res.json({ success: true, data: { material: toPublicMaterial(result.material), variantValues: result.variantValues } });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
      if (error instanceof MaterialFamilyAssignmentError) return res.status(error.statusCode).json({ error: error.message, code: error.code });
      return res.status(500).json({ error: 'Failed to update material family assignment' });
    }
  });

  operations.register(createMaterialFamilyVariant);
  app.post('/api/material-families/:id/variants', isAuthenticated, tenantContext, isAdminOrOwner, async (req, res) => {
    try {
      if (!hasMaterialOrganization(req)) return res.status(500).json({ error: 'Missing organization context' });
      const material = insertMaterialSchema.parse({ ...normalizeMaterialPurchaseUnits(req.body?.material), materialFamilyId: null });
      const result = await db.transaction(tx => operations.execute(createMaterialFamilyVariant.id, staffActorFromRequest(req), { familyId: req.params.id, material: JSON.parse(JSON.stringify(material)), values: req.body?.values }, tx)) as Awaited<ReturnType<typeof materialFamilyCreationService.createVariant>>;
      const warning = buildMaterialLinkWarning(result.ignoredProductIds);
      return res.status(201).json({ success: true, data: { material: { ...toPublicMaterial(result.material), linkedProductIds: result.linkedProductIds }, variantValues: result.variantValues }, warnings: warning ? [warning] : [] });
    } catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ error: fromZodError(error).message });
      if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
      if (error instanceof MaterialMutationError || error instanceof MaterialFamilyAssignmentError) return res.status(error.statusCode).json({ error: error.message, code: error.code });
      if (error instanceof Error && "code" in error && String(error.code).startsWith("MATERIAL_WEIGHT_")) return res.status(400).json({ error: error.message, code: error.code });
      return res.status(500).json({ error: 'Failed to create material variant' });
    }
  });
}
