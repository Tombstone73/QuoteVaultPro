/**
 * system.routes.ts
 *
 * System/infrastructure route cluster extracted from server/routes.ts.
 *
 * Routes:
 *   GET /api/health           (no auth)
 *   GET /api/dashboard/summary
 *   GET /api/media
 *   POST /api/media
 *   DELETE /api/media/:id
 *   GET /api/system/status
 *
 * Placement: server/routes/system.routes.ts
 * Registered by: server/routes.ts via registerSystemRoutes
 */

import type { Express } from "express";
import { db as mediaDb } from '../db';
import { staffActorFromRequest as mediaActor, staffOperationsFor as mediaRegistry } from '../operations';
import { mediaUploads, nativeBrowserData, registerMediaOperations } from '../operations/storageMedia';
import { dashboardSummary, lowInventory, workValue } from '../operations/dashboard';
import { staffActorFromRequest, StaffOperationError, staffOperationsFor } from '../operations';
import { getAppEnv, getCookieDomain, getPublicWebOrigin } from "../lib/appRuntimeConfig";
import { readSystemEnvironment, readSystemStatus, systemEnvironment, systemStatus } from '../operations/systemRuntime';
import { getRequestOrganizationId } from "../tenantContext";

function getUserId(user: any): string | undefined {
  return user?.claims?.sub || user?.id;
}

export function registerSystemRoutes(
  app: Express,
  middleware: {
    isAuthenticated: any;
    tenantContext: any;
    isAdmin: any;
  },
): void {
  const { isAuthenticated, tenantContext, isAdmin } = middleware;
  const operations = staffOperationsFor(app);
  operations.register(dashboardSummary);
  operations.register(workValue);
  operations.register(lowInventory);
  operations.register(systemStatus);
  operations.register(systemEnvironment);

  // Health check endpoint (no auth required)
  app.get('/api/health', (req, res) => {
    res.json({
      ok: true,
      env: getAppEnv(),
      publicWebOrigin: getPublicWebOrigin(),
      cookieDomain: getCookieDomain() ?? null,
      apiHost: req.get('host') ?? null,
      time: new Date().toISOString(),
    });
  });

  // Dashboard summary (KPI cards only, org-scoped)
  app.get('/api/dashboard/summary', isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const data = await operations.read('reports.dashboard.summary', staffActorFromRequest(req), {});
      return res.json({ success: true, data, message: 'Dashboard summary fetched' });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, message: error.message });
      console.error('[DashboardSummary:GET] failed:', error);
      return res.status(500).json({ success: false, message: 'Failed to fetch dashboard summary' });
    }
  });

  app.get('/api/dashboard/work-value', isAuthenticated, tenantContext, async (req: any, res) => {
    const one = (value: unknown) => typeof value === 'string' ? value.trim() || undefined : undefined;
    try {
      const data = await operations.read('reports.dashboard.work_value', staffActorFromRequest(req), {
        status: one(req.query.status), duePreset: one(req.query.duePreset), customerId: one(req.query.customerId),
        dateFrom: one(req.query.dateFrom), dateTo: one(req.query.dateTo), search: one(req.query.search), page: Number(one(req.query.page) ?? 1),
        sortBy: one(req.query.sortBy), limit: req.query.limit === undefined ? undefined : Number(one(req.query.limit)),
      });
      return res.json({ success: true, data });
    } catch (error) {
      if (error instanceof StaffOperationError) {
        if (error.status === 404) return res.status(403).json({ success: false, message: 'Financial access required' });
        return res.status(error.status).json({ success: false, message: error.status === 400 ? 'Invalid Work Value filters' : error.message });
      }
      console.error('[WorkValue:GET] failed:', error);
      return res.status(500).json({ success: false, message: 'Failed to fetch Work Value' });
    }
  });

  app.get('/api/dashboard/low-inventory', isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const data = await operations.read('reports.dashboard.low_inventory', staffActorFromRequest(req), { limit: Number(req.query?.limit) || 25 });
      return res.json({ success: true, data, message: 'Low inventory details fetched' });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, message: error.message });
      console.error('[DashboardLowInventory:GET] failed:', error);
      return res.status(500).json({ success: false, message: 'Failed to fetch low inventory details' });
    }
  });

  const media = mediaRegistry(app);
  registerMediaOperations(media);
  app.get("/api/media", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
      const assets = nativeBrowserData(await media.read('media.list',mediaActor(req),{}));
      res.json(assets);
    } catch (error) {
      console.error("Error fetching media assets:", error);
      res.status(500).json({ message: "Failed to fetch media assets" });
    }
  });

  app.post("/api/media", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
      const { filename, url, fileSize, mimeType } = req.body;

      if (!filename || !url || fileSize === undefined || !mimeType) {
        return res.status(400).json({ message: "filename, url, fileSize, and mimeType are required" });
      }

      const actor = mediaActor(req);
      const capture = mediaUploads.capture(actor,{filename,url,fileSize,mimeType});
      if (req.get('X-Native-Input-Mode') === 'capture') return res.set('Cache-Control','no-store').json({success:true,data:capture});
      const asset = nativeBrowserData(await mediaDb.transaction(tx => media.execute('media.create',actor,capture,tx)));

      res.json(asset);
    } catch (error) {
      console.error("Error creating media asset:", error);
      res.status(500).json({ message: "Failed to create media asset" });
    }
  });

  app.delete("/api/media/:id", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
      const { id } = req.params;
      await mediaDb.transaction(tx => media.execute('media.delete',mediaActor(req),{id},tx));
      res.json({ success: true });
    } catch (error) {
      console.error("Error deleting media asset:", error);
      res.status(500).json({ message: "Failed to delete media asset" });
    }
  });

  /**
   * GET /api/system/status
   * Get system status including feature flags
   */
  app.get('/api/system/status', isAuthenticated, async (req: any, res) => {
    try {
      res.json(await readSystemStatus({ requestHost: req.get('host') ?? null, requestOrigin: req.get('origin') ?? null }));
    } catch (error: any) {
      console.error('[System Status] Error:', error);
      res.status(500).json({ error: 'Failed to get system status' });
    }
  });

  /**
   * GET /api/system/environment
   * Sanitized runtime summary for UI safety indicators.
   */
  app.get('/api/system/environment', isAuthenticated, async (req: any, res) => {
    try {
      res.json({
        success: true,
        data: readSystemEnvironment({
          requestHost: req.get("host") ?? null,
          requestOrigin: req.get("origin") ?? null,
        }),
      });
    } catch (error: any) {
      console.error('[System Environment] Error:', error);
      res.status(500).json({ success: false, message: 'Failed to get system environment' });
    }
  });
}
