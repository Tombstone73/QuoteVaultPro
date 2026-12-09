/**
 * adminStorage.routes.ts
 *
 * Admin Storage Settings routes extracted from server/routes.ts.
 *
 * Routes:
 *   GET  /api/settings/storage
 *   POST /api/settings/storage/validate
 *   PUT  /api/settings/storage
 *   POST /api/settings/storage/activate
 *   GET  /api/admin/storage-settings
 *   POST /api/admin/storage-settings/validate
 *   PUT  /api/admin/storage-settings
 *   POST /api/admin/storage-settings/activate
 *
 * Placement: server/routes/adminStorage.routes.ts
 * Registered by: server/routes.ts via registerAdminStorageRoutes
 */

import type { Express } from "express";
import { fromZodError } from "zod-validation-error";
import { getRequestOrganizationId } from "../tenantContext";
import { db } from '../db';
import { staffActorFromRequest, staffOperationsFor } from '../operations';
import { nativeBrowserData, registerStorageOperations, storageDrafts } from '../operations/storageMedia';

export function registerAdminStorageRoutes(
  app: Express,
  middleware: {
    isAuthenticated: any;
    tenantContext: any;
    isAdmin: any;
    requireOrgOwnerAdmin: any;
  },
): void {
  const { isAuthenticated, tenantContext, isAdmin, requireOrgOwnerAdmin } = middleware;
  const ops = staffOperationsFor(app);
  registerStorageOperations(ops);

  const getSettings = async (req: any, res: any) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) {
        return res.status(403).json({ success: false, error: 'No organization context' });
      }

      const settings = nativeBrowserData(await ops.read('storage.settings',staffActorFromRequest(req),{}));
      return res.json({ success: true, data: settings });
    } catch (error: any) {
      console.error('[StorageSettings:GET] Error:', error);
      return res.status(500).json({ success: false, error: error?.message || 'Failed to fetch storage settings' });
    }
  };

  const validateSettings = async (req: any, res: any) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) {
        return res.status(403).json({ success: false, error: 'No organization context' });
      }

      const actor = staffActorFromRequest(req);
      const capture = storageDrafts.capture(actor,req.body);
      if (req.get('X-Native-Input-Mode') === 'capture') return res.set('Cache-Control','no-store').json({success:true,data:capture});
      let validation;
      try { validation = nativeBrowserData(await ops.read('storage.validate',actor,capture)); }
      finally { storageDrafts.discard(capture.handle); }
      return res.json({ success: true, data: validation });
    } catch (error: any) {
      console.error('[StorageSettings:VALIDATE] Error:', error);
      if (error?.name === 'ZodError') {
        return res.status(400).json({ success: false, error: fromZodError(error).message });
      }
      return res.status(500).json({ success: false, error: error?.message || 'Failed to validate storage settings' });
    }
  };

  const saveSettings = async (req: any, res: any) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) {
        return res.status(403).json({ success: false, error: 'No organization context' });
      }

      const actor = staffActorFromRequest(req);
      const capture = storageDrafts.capture(actor,req.body);
      if (req.get('X-Native-Input-Mode') === 'capture') return res.set('Cache-Control','no-store').json({success:true,data:capture});
      const settings = nativeBrowserData(await db.transaction(tx => ops.execute('storage.save',actor,capture,tx)));
      return res.json({ success: true, data: settings });
    } catch (error: any) {
      console.error('[StorageSettings:PUT] Error:', error);
      if (error?.name === 'ZodError') {
        return res.status(400).json({ success: false, error: fromZodError(error).message });
      }
      return res.status(500).json({ success: false, error: error?.message || 'Failed to save storage settings' });
    }
  };

  const activateProvider = async (req: any, res: any) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) {
        return res.status(403).json({ success: false, error: 'No organization context' });
      }

      const providerConfigId = typeof req.body?.providerConfigId === 'string' ? req.body.providerConfigId : '';
      if (!providerConfigId) {
        return res.status(400).json({ success: false, error: 'providerConfigId is required' });
      }

      const actor = staffActorFromRequest(req);
      const settings = nativeBrowserData(await db.transaction(tx => ops.execute('storage.activate',actor,{providerConfigId},tx)));
      return res.json({ success: true, data: settings });
    } catch (error: any) {
      console.error('[StorageSettings:ACTIVATE] Error:', error);
      if (error?.name === 'ZodError') {
        return res.status(400).json({ success: false, error: fromZodError(error).message });
      }
      return res.status(500).json({ success: false, error: error?.message || 'Failed to activate storage provider' });
    }
  };

  app.get('/api/settings/storage', isAuthenticated, tenantContext, requireOrgOwnerAdmin, getSettings);
  app.post('/api/settings/storage/validate', isAuthenticated, tenantContext, requireOrgOwnerAdmin, validateSettings);
  app.put('/api/settings/storage', isAuthenticated, tenantContext, requireOrgOwnerAdmin, saveSettings);
  app.post('/api/settings/storage/activate', isAuthenticated, tenantContext, requireOrgOwnerAdmin, activateProvider);

  app.get('/api/admin/storage-settings', isAuthenticated, tenantContext, isAdmin, getSettings);
  app.post('/api/admin/storage-settings/validate', isAuthenticated, tenantContext, isAdmin, validateSettings);
  app.put('/api/admin/storage-settings', isAuthenticated, tenantContext, isAdmin, saveSettings);
  app.post('/api/admin/storage-settings/activate', isAuthenticated, tenantContext, isAdmin, activateProvider);
}
