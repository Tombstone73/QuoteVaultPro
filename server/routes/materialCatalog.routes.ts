import type { Express, RequestHandler } from 'express';
import { StaffOperationError, staffActorFromRequest, staffOperationsFor } from '../operations';
import { materialList } from '../operations/materialCatalog';
import { materialLookup } from '../services/inventory/materialLookup';

export function registerMaterialCatalogRoutes(app: Express, { isAuthenticated, tenantContext }: {
  isAuthenticated: RequestHandler;
  tenantContext: RequestHandler;
}) {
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
