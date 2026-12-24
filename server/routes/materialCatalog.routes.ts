import type { Express, RequestHandler } from 'express';
import { StaffOperationError, staffActorFromRequest, staffOperationsFor } from '../operations';
import { materialDetail, materialFamilyDetail, materialFamilyList, materialList } from '../operations/materialCatalog';
import { materialLookup } from '../services/inventory/materialLookup';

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
