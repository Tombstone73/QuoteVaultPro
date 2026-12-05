/**
 * prepressFiles.routes.ts
 *
 * Prepress file transport routes: multipart upload, file download/streaming,
 * thumbnail URL resolution, originals ZIP export, file listing, and file replacement.
 *
 * These routes are the file-handling counterpart to prepress.routes.ts (queue/session/
 * material/spec routes). They delegate all persistence and storage operations to
 * prepressFileService and resolveDerivativeFileAccess — nothing here manages storage
 * paths directly.
 *
 * Placement: server/routes/prepressFiles.routes.ts
 * Registered by: server/routes.ts via registerPrepressFileRoutes
 */

import busboy from "busboy";
import { z } from 'zod';
import { defineStaffProtected, defineStaffRead, staffActorFromRequest, staffOperationsFor, StaffOperationError, type StaffOperationTransaction } from '../operations';
import type { Express } from "express";
import { raw } from 'express';
import { prepressOriginalOperation, stagePrepressOriginal } from '../operations/prepressOriginals';
import { and, eq } from "drizzle-orm";
import { lineItemFiles, localFileCopyJobs, orderAuditLog, orderLineItems, orders, productionJobs, productionRuns } from "@shared/schema";
import { db } from "../db";
import { getRequestOrganizationId } from "../tenantContext";
import { hasAdminOrOwnerOperationalRole, normalizeRole } from "@shared/roleAccess";
import { getStorageAuthMode } from "../objectStorage";
import * as prepressFileService from "../prepressFileService";
import { resolveDerivativeFileAccess } from "../lib/supabaseObjectHelpers";
import { buildArtworkAllocationStatus } from "@shared/artworkAllocation";
import { normalizeFinalProductionArtworkAllocations } from "../services/canonicalArtworkAllocationService";
import { lineItemArtworkReadResolver } from "../services/artwork/LineItemArtworkReadResolver";
import { sendScopedFileArchive } from "../services/storage/scopedFileArchive";
import { resolveLineItemProductionArtwork } from "@shared/productionHydration";

// ---------------------------------------------------------------------------
// Module-private helpers
// ---------------------------------------------------------------------------

// Handles both Replit auth (claims.sub) and local auth (id) formats
const getUserId = (user: any): string | undefined => user?.claims?.sub || user?.id;

type PreviewUiStatus = "missing" | "processing" | "ready" | "failed";
export const toPreviewUiStatus = (status: string): PreviewUiStatus => {
  if (status === "available" || status === "ready") return "ready";
  if (status === "pending" || status === "processing") return "processing";
  if (status === "failed") return "failed";
  return "missing";
};

// One-time dev-mode GCS auth mode log — avoids spamming on every upload
let hasLoggedPrepressStorageAuthMode = false;

// ---------------------------------------------------------------------------
// Route registration
// ---------------------------------------------------------------------------

export function registerPrepressFileRoutes(
  app: Express,
  middleware: {
    isAuthenticated: any;
    tenantContext: any;
    assertInternalUser: (req: any, res: any) => boolean;
    downloadLineItemFile?: typeof prepressFileService.downloadLineItemFile;
    downloadProductionFileForJob?: typeof prepressFileService.downloadProductionFileForJob;
  },
): void {
  const { isAuthenticated, tenantContext, assertInternalUser } = middleware;
  const ops = staffOperationsFor(app);
  ops.register(prepressOriginalOperation(false));
  ops.register(prepressOriginalOperation(true));
  const listFiles = defineStaffRead({ id: 'prepress.listFiles', description: 'List active file links without repairing allocations, loading bytes or requesting previews.',
    transports: [{ method: 'GET', path: '/api/prepress/line-item/:lineItemId/file-handles' }], input: z.object({ lineItemId: z.string().regex(/^[\w-]{1,200}$/) }).strict(),
    available: () => true, authorize: () => {}, async read({ organizationId }, { lineItemId }) {
      const [line] = await db.select({ id: orderLineItems.id }).from(orderLineItems).innerJoin(orders, eq(orders.id, orderLineItems.orderId))
        .where(and(eq(orderLineItems.id, lineItemId), eq(orders.organizationId, organizationId))).limit(1);
      if (!line) throw new StaffOperationError(404, 'Line item not found');
      const f = lineItemFiles;
      const rows = await db.select({ fileId: f.id, role: f.role, name: f.originalFilename, quantity: f.productionQuantity, tag: f.tag }).from(f)
        .innerJoin(orderLineItems, and(eq(orderLineItems.id, f.lineItemId), eq(orderLineItems.orderId, f.orderId)))
        .innerJoin(orders, and(eq(orders.id, f.orderId), eq(orders.organizationId, organizationId)))
        .where(and(eq(f.organizationId, organizationId), eq(f.lineItemId, lineItemId), eq(f.status, 'active'))).orderBy(f.createdAt, f.id);
      return rows.map(row => ({ ...row, authenticatedUrl: `/api/prepress/files/${encodeURIComponent(row.fileId)}/download` }));
    } });
  ops.register(listFiles);
  app.get('/api/prepress/line-item/:lineItemId/file-handles', isAuthenticated, tenantContext, async (req: any, res) => {
    if (!assertInternalUser(req, res)) return;
    try { return res.json({ success: true, data: await ops.read(listFiles.id, staffActorFromRequest(req), { lineItemId: req.params.lineItemId }) }); }
    catch (error) { return res.status(error instanceof StaffOperationError ? error.status : 500).json({ error: 'Unable to list prepress files' }); }
  });
  app.post('/api/prepress/line-item/:lineItemId/staged-original', isAuthenticated, tenantContext,
    (req, res, next) => { if (assertInternalUser(req, res)) next(); }, raw({ type: 'application/octet-stream', inflate: false, limit: '250mb' }), async (req: any, res) => {
      try {
        if (!Buffer.isBuffer(req.body)) return res.status(400).json({ error: 'A binary original is required' });
        const data = await stagePrepressOriginal(staffActorFromRequest(req), req.params.lineItemId, req.body, req.get('X-File-Name') || '', req.get('X-File-Type') || 'application/octet-stream');
        return res.status(201).json({ success: true, data });
      } catch (error) { return res.status(error instanceof StaffOperationError ? error.status : 422).json({ error: 'Could not stage the prepress original' }); }
    });
  ops.register(defineStaffRead({ id: 'prepress.fileNamingPolicy', description: 'Read this organization’s prepress upload naming policy.',
    transports: [{ method: 'GET', path: '/api/prepress/file-naming-policy' }], input: z.object({}).strict(), available: () => true, authorize: () => {},
    read: actor => prepressFileService.getFileUploadNamingPolicy(actor.organizationId) }));
  const downloadLineItemFile = middleware.downloadLineItemFile ?? prepressFileService.downloadLineItemFile;
  const downloadProductionFileForJob = middleware.downloadProductionFileForJob ?? prepressFileService.downloadProductionFileForJob;

  async function jobArchive(organizationId:string, jobId:string, scope:unknown) {
      const [job] = await db.select({ orderId: productionJobs.orderId, lineItemId: productionJobs.lineItemId, orderNumber: orders.orderNumber })
        .from(productionJobs)
        .innerJoin(orders, and(eq(orders.id, productionJobs.orderId), eq(orders.organizationId, organizationId)))
        .innerJoin(orderLineItems, and(eq(orderLineItems.id, productionJobs.lineItemId), eq(orderLineItems.orderId, orders.id)))
        .where(and(eq(productionJobs.id, jobId), eq(productionJobs.organizationId, organizationId)))
        .limit(1);
      if (!job?.lineItemId) throw new StaffOperationError(404, 'Production job not found');
      if (scope !== "artwork" && scope !== "production") throw new StaffOperationError(400, 'Select artwork or production scope');
      const finals = await db.select({ fileRecordId: lineItemFiles.fileRecordId, originalFilename: lineItemFiles.originalFilename })
        .from(lineItemFiles)
        .where(and(eq(lineItemFiles.organizationId, organizationId), eq(lineItemFiles.orderId, job.orderId),
          eq(lineItemFiles.lineItemId, job.lineItemId), eq(lineItemFiles.role, "final"), eq(lineItemFiles.status, "active")))
        .orderBy(lineItemFiles.createdAt, lineItemFiles.id);
      const files = scope === "production"
        ? finals.map((file) => ({ fileRecordId: file.fileRecordId, filename: file.originalFilename }))
        : resolveLineItemProductionArtwork({
            lineItemArtwork: (await lineItemArtworkReadResolver.resolveForLineItem({ organizationId, lineItemId: job.lineItemId, purpose: "production" })).artwork
              .filter((artwork) => artwork.orderId === job.orderId),
            productionFileRecordIds: finals.map((file) => file.fileRecordId),
          }).map((artwork) => ({ fileRecordId: artwork.fileRecordId, filename: artwork.file.originalFilename || "artwork" }));
      if (files.some((file) => !file.fileRecordId)) throw new StaffOperationError(409, 'A production file has no canonical storage record; archive unavailable');
      return {organizationId,files:files as Array<{fileRecordId:string;filename:string}>,downloadName:`${job.orderNumber}-${scope === 'artwork' ? 'artwork' : 'production-files'}.zip`};
  }
  ops.register(defineStaffRead({id:'prepress.jobArchive',description:'Get a staff download handle and filenames for the job artwork or production ZIP.',transports:[{method:'GET',path:'/api/production/jobs/:jobId/files/download-all'}],
    input:z.object({jobId:z.string().min(1),scope:z.enum(['artwork','production'])}).strict(),available:()=>true,authorize:()=>{},async read(a,i){const m=await jobArchive(a.organizationId,i.jobId,i.scope);return {filenames:m.files.map(f=>f.filename),authenticatedUrl:`/api/production/jobs/${encodeURIComponent(i.jobId)}/files/download-all?scope=${i.scope}`};}}));
  app.get('/api/production/jobs/:jobId/files/download-all', isAuthenticated, tenantContext, async (req:any,res) => {
    if (!assertInternalUser(req,res)) return;
    const organizationId=getRequestOrganizationId(req); if (!organizationId) return res.status(500).json({error:'Missing organization context'});
    try {
      await sendScopedFileArchive({...await jobArchive(organizationId,req.params.jobId,req.query.scope),res});
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({error:error.message});
      console.error("[Production] Job archive failed", error);
      if (!res.headersSent) res.status(500).json({ error: "Unable to download production job files" });
    }
  });

  async function runArchive(organizationId:string,runId:string) {
      const [run] = await db.select({ id: productionRuns.id, runNumber: productionRuns.runNumber }).from(productionRuns)
        .where(and(eq(productionRuns.id, runId), eq(productionRuns.organizationId, organizationId))).limit(1);
      if (!run) throw new StaffOperationError(404, 'Production run not found');
      const files = await db.select({ fileRecordId: lineItemFiles.fileRecordId, filename: lineItemFiles.originalFilename })
        .from(lineItemFiles)
        .where(and(eq(lineItemFiles.organizationId, organizationId), eq(lineItemFiles.productionRunId, run.id),
          eq(lineItemFiles.role, "final"), eq(lineItemFiles.status, "active")))
        .orderBy(lineItemFiles.createdAt, lineItemFiles.id);
      if (files.some((file) => !file.fileRecordId)) throw new StaffOperationError(409, 'A run file has no canonical storage record; archive unavailable');
      return {organizationId,files:files as Array<{fileRecordId:string;filename:string}>,downloadName:`PR-${String(run.runNumber).padStart(4,'0')}-production-files.zip`};
  }
  ops.register(defineStaffRead({id:'prepress.runArchive',description:'Get the authenticated production run ZIP handle and its current filenames.',transports:[{method:'GET',path:'/api/production/runs/:runId/files/download-all'}],
    input:z.object({runId:z.string().min(1)}).strict(),available:()=>true,authorize:()=>{},async read(a,i){const m=await runArchive(a.organizationId,i.runId);return {filenames:m.files.map(f=>f.filename),authenticatedUrl:`/api/production/runs/${encodeURIComponent(i.runId)}/files/download-all`};}}));
  app.get('/api/production/runs/:runId/files/download-all',isAuthenticated,tenantContext,async(req:any,res)=>{
    if (!assertInternalUser(req,res)) return;
    const organizationId=getRequestOrganizationId(req); if(!organizationId) return res.status(500).json({error:'Missing organization context'});
    try { await sendScopedFileArchive({...await runArchive(organizationId,req.params.runId),res});
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({error:error.message});
      console.error("[Production] Run archive failed", error);
      if (!res.headersSent) res.status(500).json({ error: "Unable to download production run files" });
    }
  });

  async function allocate(tx: StaffOperationTransaction, organizationId: string, fileId: string, productionQuantity: number | null, userId: string | null, userName: string | null) {
        const [file] = await tx
          .select({
            id: lineItemFiles.id,
            orderId: lineItemFiles.orderId,
            lineItemId: lineItemFiles.lineItemId,
            role: lineItemFiles.role,
            status: lineItemFiles.status,
            originalFilename: lineItemFiles.originalFilename,
            productionGroupId: lineItemFiles.productionGroupId,
          })
          .from(lineItemFiles)
          .where(and(eq(lineItemFiles.id, fileId), eq(lineItemFiles.organizationId, organizationId)))
          .limit(1).for('update');
        if (!file || file.role !== "final") {
          throw Object.assign(new Error("Production file not found"), { statusCode: 404, code: "PRODUCTION_FILE_NOT_FOUND" });
        }
        if (file.status !== "active") {
          throw Object.assign(new Error("Production file is no longer active"), { statusCode: 409, code: "PRODUCTION_FILE_NOT_ACTIVE" });
        }

        const [lineItem] = await tx
          .select({ quantity: orderLineItems.quantity })
          .from(orderLineItems)
          .innerJoin(orders, and(eq(orderLineItems.orderId, orders.id), eq(orders.organizationId, organizationId)))
          .where(and(eq(orderLineItems.id, file.lineItemId), eq(orderLineItems.orderId, file.orderId)))
          .limit(1);
        if (!lineItem) {
          throw Object.assign(new Error("Line item not found"), { statusCode: 404, code: "LINE_ITEM_NOT_FOUND" });
        }

        const updatedRows = await tx
          .update(lineItemFiles)
          .set({ productionQuantity })
          .where(file.productionGroupId
            ? and(
              eq(lineItemFiles.organizationId, organizationId),
              eq(lineItemFiles.lineItemId, file.lineItemId),
              eq(lineItemFiles.role, "final"),
              eq(lineItemFiles.status, "active"),
              eq(lineItemFiles.productionGroupId, file.productionGroupId),
            )
            : and(eq(lineItemFiles.id, file.id), eq(lineItemFiles.organizationId, organizationId)))
          .returning();
        const updated = updatedRows.find((row) => row.id === file.id) ?? updatedRows[0];

        const members = await tx
          .select({
            id: lineItemFiles.id,
            role: lineItemFiles.role,
            side: lineItemFiles.sourceArtworkSide,
            productionQuantity: lineItemFiles.productionQuantity,
            productionGroupId: lineItemFiles.productionGroupId,
          })
          .from(lineItemFiles)
          .where(and(
            eq(lineItemFiles.organizationId, organizationId),
            eq(lineItemFiles.lineItemId, file.lineItemId),
            eq(lineItemFiles.role, "final"),
            eq(lineItemFiles.status, "active"),
          ));

        await tx.insert(orderAuditLog).values({
          orderId: file.orderId,
          orderLineItemId: file.lineItemId,
           userId, userName,
          actionType: "production_artwork_allocation_updated",
          fromStatus: null,
          toStatus: null,
          note: `Production quantity for ${file.originalFilename} set to ${productionQuantity ?? "unresolved"}.`,
          metadata: {
            productionFileId: file.id,
            productionQuantity,
          },
        } as any);

        return {
          updated,
          allocation: buildArtworkAllocationStatus({ lineQuantity: lineItem.quantity, members }),
        };
  }
  async function allocationTarget(organizationId: string, fileId: string, tx?: StaffOperationTransaction) {
    const f = lineItemFiles;
    const q = (tx ?? db).select({ fileId: f.id, lineItemId: f.lineItemId, orderId: f.orderId, fileName: f.originalFilename,
      fileRecordId: f.fileRecordId, group: f.productionGroupId, currentQuantity: f.productionQuantity, lineQuantity: orderLineItems.quantity, status: f.status }).from(f)
      .innerJoin(orderLineItems, and(eq(f.lineItemId, orderLineItems.id), eq(f.orderId, orderLineItems.orderId)))
      .innerJoin(orders, and(eq(orders.id, f.orderId), eq(orders.organizationId, organizationId)))
      .where(and(eq(f.id, fileId), eq(f.organizationId, organizationId), eq(f.role, 'final'))).limit(1);
    const [row] = await (tx ? q.for('update') : q);
    if (!row) throw new StaffOperationError(404, 'Production file not found');
    return row;
  }
  ops.register(defineStaffProtected({ id: 'prepress.setArtworkAllocation', version: '1', description: 'Set or clear the production quantity for an active final file and its allocation group.',
    transports: [{ method: 'PATCH', path: '/api/prepress/files/:fileId/artwork-allocation' }],
    input: z.object({ fileId: z.string().regex(/^[\w-]{1,200}$/), productionQuantity: z.number().int().positive().nullable() }).strict(),
    available: () => true, authorize: () => {}, effects: ['Update production quantity on the active final file or its group', 'Record the change in the order audit log'],
    async authorizeReceipt(actor, input, tx) { await allocationTarget(actor.organizationId, input.fileId, tx); },
    async preview(actor, input, tx) {
      const row = await allocationTarget(actor.organizationId, input.fileId, tx);
      if (row.status !== 'active') throw new StaffOperationError(409, 'Production file is no longer active');
      const f = lineItemFiles;
      const members = await (tx ?? db).select({ fileId: f.id, fileName: f.originalFilename, fileRecordId: f.fileRecordId, currentQuantity: f.productionQuantity }).from(f)
        .where(and(eq(f.organizationId, actor.organizationId), eq(f.lineItemId, row.lineItemId), eq(f.role, 'final'), eq(f.status, 'active'),
          row.group ? eq(f.productionGroupId, row.group) : eq(f.id, row.fileId))).orderBy(f.id);
      const details = { ...row, members, productionQuantity: input.productionQuantity };
      return { summary: `Update allocation for ${members.length} final file(s) on line ${row.lineItemId}`, revision: JSON.stringify(details), details };
    }, async execute(actor, input, tx) {
      await allocate(tx, actor.organizationId, input.fileId, input.productionQuantity, actor.userId, actor.email ?? null);
      return { fileId: input.fileId, productionQuantity: input.productionQuantity };
    } }));
  app.patch("/api/prepress/files/:fileId/artwork-allocation", isAuthenticated, tenantContext, async (req: any, res) => {
    if (!assertInternalUser(req, res)) return;
    const organizationId = getRequestOrganizationId(req);
    if (!organizationId) return res.status(500).json({ error: "Missing organization context" });
    const rawQuantity = req.body?.productionQuantity;
    const productionQuantity = rawQuantity == null || rawQuantity === "" ? null : Number(rawQuantity);
    if (productionQuantity !== null && (!Number.isInteger(productionQuantity) || productionQuantity <= 0)) {
      return res.status(400).json({ error: "Production artwork quantity must be a positive whole number, or blank while the draft is incomplete.", code: "INVALID_ARTWORK_ALLOCATION" });
    }
    try {
      const result = await db.transaction(tx => allocate(tx, organizationId, req.params.fileId, productionQuantity, getUserId(req.user) ?? null,
        `${req.user?.firstName || ''} ${req.user?.lastName || ''}`.trim() || req.user?.email || null));
      return res.json({ success: true, data: result.updated, allocation: result.allocation });
    } catch (error: any) {
      const status = error?.statusCode ?? 500;
      const code = error?.code ?? "ARTWORK_ALLOCATION_UPDATE_FAILED";
      if (status < 500) return res.status(status).json({ error: error.message, code });
      console.error("[Prepress] Artwork allocation update failed", { fileId: req.params.fileId, code, message: error?.message });
      return res.status(500).json({ error: "Failed to update production artwork allocation", code });
    }
  });

  // Retires only the active final-production relationship. It deliberately
  // leaves file records, object storage, customer artwork, proofs, completed
  // bridge history, and production history untouched.
  app.post("/api/prepress/files/:fileId/remove", isAuthenticated, tenantContext, async (req: any, res) => {
    if (!assertInternalUser(req, res)) return;
    const organizationId = getRequestOrganizationId(req);
    if (!organizationId) return res.status(500).json({ error: "Missing organization context" });
    // Completion recovery is tenant-scoped; global identity fields are not
    // authority inside the active organization.
    const actorRole = normalizeRole(req.actorOrgRole ?? req.orgRole);
    const isAdmin = hasAdminOrOwnerOperationalRole(actorRole);
    const canRemoveBeforeCompletion = isAdmin || actorRole === "manager";
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 1000) : "";
    try {
      const result = await db.transaction(async (tx) => {
        const [file] = await tx.select({
          id: lineItemFiles.id, organizationId: lineItemFiles.organizationId, orderId: lineItemFiles.orderId, lineItemId: lineItemFiles.lineItemId,
          originalFilename: lineItemFiles.originalFilename, status: lineItemFiles.status, role: lineItemFiles.role,
        }).from(lineItemFiles).where(and(eq(lineItemFiles.id, req.params.fileId), eq(lineItemFiles.organizationId, organizationId))).limit(1);
        if (!file || file.role !== "final") throw Object.assign(new Error("Production file not found"), { statusCode: 404, code: "PRODUCTION_FILE_NOT_FOUND" });
        if (file.status === "retired") return { alreadyRemoved: true, file, completed: false, pendingCancelled: 0, replacementRequired: false };
        if (file.status !== "active") throw Object.assign(new Error("Production file is no longer active"), { statusCode: 409, code: "PRODUCTION_FILE_ALREADY_REMOVED" });

        const [lineItem] = await tx.select({ workflowState: orderLineItems.workflowState }).from(orderLineItems).where(eq(orderLineItems.id, file.lineItemId)).limit(1);
        const jobs = await tx.select({ status: productionJobs.status }).from(productionJobs).where(and(eq(productionJobs.organizationId, organizationId), eq(productionJobs.lineItemId, file.lineItemId)));
        const completed = lineItem?.workflowState === "completed" || jobs.some((job) => String(job.status).toLowerCase() === "done");
        if (completed && !isAdmin) throw Object.assign(new Error("Administrator permission is required to remove a completed production file"), { statusCode: 403, code: "COMPLETED_FILE_DELETE_PERMISSION_REQUIRED" });
        if (!completed && !canRemoveBeforeCompletion) throw Object.assign(new Error("You do not have permission to remove production files"), { statusCode: 403, code: "PRODUCTION_FILE_DELETE_FORBIDDEN" });
        if (completed && !reason) throw Object.assign(new Error("A reason is required when removing a completed production file"), { statusCode: 400, code: "DELETION_REASON_REQUIRED" });

        const bridgeJobs = await tx.select({ id: localFileCopyJobs.id, status: localFileCopyJobs.status }).from(localFileCopyJobs).where(and(eq(localFileCopyJobs.organizationId, organizationId), eq(localFileCopyJobs.sourceFileId, file.id)));
        if (bridgeJobs.some((job) => job.status === "claimed")) throw Object.assign(new Error("A Local Bridge copy is in progress for this production file"), { statusCode: 409, code: "LOCAL_BRIDGE_COPY_IN_PROGRESS" });
        const activeJob = jobs.some((job) => ["in_progress", "printing", "finishing"].includes(String(job.status).toLowerCase()));
        if (activeJob) throw Object.assign(new Error("This production file is in active use by production"), { statusCode: 409, code: "PRODUCTION_FILE_IN_ACTIVE_USE" });
        const pendingIds = bridgeJobs.filter((job) => job.status === "pending").map((job) => job.id);
        if (pendingIds.length) await tx.update(localFileCopyJobs).set({ status: "canceled", lastError: "Canceled because the final production file was retired.", updatedAt: new Date() }).where(and(eq(localFileCopyJobs.organizationId, organizationId), eq(localFileCopyJobs.sourceFileId, file.id), eq(localFileCopyJobs.status, "pending")));
        await tx.update(lineItemFiles).set({ status: "retired" }).where(and(eq(lineItemFiles.id, file.id), eq(lineItemFiles.organizationId, organizationId), eq(lineItemFiles.status, "active")));
        const remaining = await tx.select({ id: lineItemFiles.id }).from(lineItemFiles).where(and(eq(lineItemFiles.organizationId, organizationId), eq(lineItemFiles.lineItemId, file.lineItemId), eq(lineItemFiles.role, "final"), eq(lineItemFiles.status, "active")));
        await tx.insert(orderAuditLog).values({
          orderId: file.orderId, orderLineItemId: file.lineItemId, userId: getUserId(req.user) ?? null, userName: `${req.user?.firstName || ""} ${req.user?.lastName || ""}`.trim() || req.user?.email || null,
          actionType: "production_file_retired", fromStatus: "active", toStatus: "retired",
          note: `Removed ${file.originalFilename} from Final Production Files${reason ? `: ${reason}` : ""}.`,
          metadata: { productionFileId: file.id, filename: file.originalFilename, reason: reason || null, completed, pendingBridgeJobsCanceled: pendingIds.length, replacementRequired: remaining.length === 0, storageCleanup: "not_attempted_shared_object_preserved" },
        } as any);
        return { alreadyRemoved: false, file, completed, pendingCancelled: pendingIds.length, replacementRequired: remaining.length === 0 };
      });
      return res.json({ success: true, data: { productionFileId: result.file.id, alreadyRemoved: result.alreadyRemoved, completed: result.completed, replacementRequired: result.replacementRequired, pendingBridgeJobsCanceled: result.pendingCancelled } });
    } catch (error: any) {
      const status = error?.statusCode ?? 500;
      const code = error?.code ?? "PRODUCTION_FILE_REMOVE_FAILED";
      if (status < 500) return res.status(status).json({ error: error.message, code });
      console.error("[Prepress] Final production file removal failed", { fileId: req.params.fileId, code, message: error?.message });
      return res.status(500).json({ error: "Failed to remove production file", code });
    }
  });

  app.get("/api/prepress/file-naming-policy", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      if (!assertInternalUser(req, res)) return;
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ error: "Missing organization context" });

      const policy = await prepressFileService.getFileUploadNamingPolicy(organizationId);
      res.json({ success: true, data: policy });
    } catch (error: any) {
      console.error("[Prepress] File naming policy error:", error);
      res.status(500).json({ error: error?.message || "Failed to resolve file naming policy" });
    }
  });

  // POST /api/prepress/files/upload - Upload file (multipart)
  app.post("/api/prepress/files/upload", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      if (!assertInternalUser(req, res)) return;
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ error: "Missing organization context" });
      const userId = getUserId(req.user);
      if (!userId) return res.status(401).json({ error: "User ID not found" });

      // Parse multipart upload
      const bb = busboy({ headers: req.headers });

      let fileBuffer: Buffer | null = null;
      let fileName = '';
      let fileMimeType = '';
      const fields: Record<string, string> = {};
      let fileSize = 0;
      const MAX_FILE_SIZE_BYTES = 250 * 1024 * 1024;

      bb.on('file', (name, file, info) => {
        const { filename, mimeType } = info;
        fileName = filename;
        fileMimeType = mimeType;

        const chunks: Buffer[] = [];

        file.on('data', (chunk: Buffer) => {
          fileSize += chunk.length;
          if (fileSize > MAX_FILE_SIZE_BYTES) {
            file.resume();
            return;
          }
          chunks.push(chunk);
        });

        file.on('end', () => {
          if (fileSize <= MAX_FILE_SIZE_BYTES) {
            fileBuffer = Buffer.concat(chunks);
          }
        });
      });

      bb.on('field', (name, value) => {
        fields[name] = value;
      });

      bb.on('finish', async () => {
        try {
          if (fileSize > MAX_FILE_SIZE_BYTES) {
            return res.status(400).json({ error: "File size exceeds maximum allowed size of 250MB" });
          }

          if (!fileBuffer) {
            return res.status(400).json({ error: 'No file uploaded' });
          }

          // Validate required fields
          if (!fields.lineItemId || !fields.role) {
            return res.status(400).json({ error: "Missing required fields: lineItemId, role" });
          }

          // Get line item to validate org and get order ID
          const lineItems = await db
            .select({
              lineItem: orderLineItems,
              order: orders,
            })
            .from(orderLineItems)
            .innerJoin(orders, eq(orderLineItems.orderId, orders.id))
            .where(
              and(
                eq(orderLineItems.id, fields.lineItemId),
                eq(orders.organizationId, organizationId)
              )
            )
            .limit(1);

          if (!lineItems[0]) {
            return res.status(404).json({ error: "Line item not found" });
          }

          if (!hasLoggedPrepressStorageAuthMode && process.env.NODE_ENV !== "production") {
            hasLoggedPrepressStorageAuthMode = true;
            console.log(`[Prepress] GCS auth mode: ${getStorageAuthMode()}`);
          }

          const lineItem = lineItems[0].lineItem;
          const order = lineItems[0].order;
          const namingPolicy = await prepressFileService.getFileUploadNamingPolicy(organizationId);
          const normalizedRole = fields.role as "original" | "final" | "reference";
          const normalizedTag = fields.tag === "none" ? "" : fields.tag;

          if (normalizedRole === "final" && namingPolicy.prepressFileLabelMode === "required" && !normalizedTag) {
            return res.status(400).json({ error: "File type is required for final prepress uploads" });
          }

          // Upload file
          const uploadedFile = await prepressFileService.uploadLineItemFile({
            organizationId,
            orderId: order.id,
            lineItemId: fields.lineItemId,
            prepressSessionId: fields.sessionId || undefined,
            role: normalizedRole,
            tag: normalizedTag || undefined,
            buffer: fileBuffer,
            originalFilename: fileName,
            mimeType: fileMimeType,
            createdByUserId: userId,
          });

          res.json({ success: true, data: uploadedFile });
        } catch (uploadError: any) {
          console.error("[Prepress] File upload error:", uploadError);
          const upstreamMessage = String(uploadError?.message || uploadError || "upload_failed");
          const isStorageAuthFailure =
            upstreamMessage.includes("127.0.0.1:1106") ||
            upstreamMessage.includes("ECONNREFUSED") ||
            upstreamMessage.toLowerCase().includes("credential");

          res.status(500).json({
            error: "Failed to upload file",
            code: isStorageAuthFailure ? "storage_auth_unavailable" : "prepress_upload_failed",
            message: upstreamMessage.slice(0, 280),
          });
        }
      });

      bb.on('error', (error) => {
        console.error("[Prepress] Busboy error:", error);
        res.status(500).json({ error: "Upload parsing failed" });
      });

      req.pipe(bb);
    } catch (error: any) {
      console.error("[Prepress] Upload error:", error);
      res.status(500).json({ error: error?.message || "Failed to upload file" });
    }
  });

  app.post("/api/prepress/line-item/:lineItemId/promote-customer-artwork", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      if (!assertInternalUser(req, res)) return;
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ error: "Missing organization context" });
      const userId = getUserId(req.user);
      if (!userId) return res.status(401).json({ error: "User ID not found" });

      const sourceKind = String(req.body?.sourceKind ?? "");
      const sourceId = String(req.body?.sourceId ?? "");
      const tag = String(req.body?.tag ?? "").trim();
      const artworkSide = String(req.body?.artworkSide ?? "na");
      if (!sourceId || (sourceKind !== "line_item_original" && sourceKind !== "order_attachment")) {
        return res.status(400).json({ success: false, code: "CUSTOMER_ARTWORK_SOURCE_REQUIRED", error: "Select customer artwork to copy." });
      }
      if (!tag || tag === "none") {
        return res.status(400).json({ success: false, code: "PRODUCTION_TAG_REQUIRED", error: "Production tag is required." });
      }
      if (!["front", "back", "both", "na"].includes(artworkSide)) {
        return res.status(400).json({ success: false, code: "ARTWORK_SIDE_INVALID", error: "Artwork side is invalid." });
      }

      const [lineItemRow] = await db
        .select({
          orderId: orderLineItems.orderId,
          orderNumber: orders.orderNumber,
        })
        .from(orderLineItems)
        .innerJoin(orders, eq(orderLineItems.orderId, orders.id))
        .where(and(
          eq(orderLineItems.id, req.params.lineItemId),
          eq(orders.organizationId, organizationId),
        ))
        .limit(1);
      if (!lineItemRow) {
        return res.status(404).json({ success: false, code: "LINE_ITEM_NOT_FOUND", error: "Line item not found." });
      }

      const promoted = await prepressFileService.promoteCustomerArtworkToProductionArtwork({
        organizationId,
        orderId: lineItemRow.orderId,
        lineItemId: req.params.lineItemId,
        prepressSessionId: null,
        createdByUserId: userId,
        tag,
        artworkSide: artworkSide as "front" | "back" | "both" | "na",
        source: sourceKind === "line_item_original"
          ? { kind: "line_item_original", fileId: sourceId }
          : { kind: "order_attachment", attachmentId: sourceId },
      });
      const namingPolicy = await prepressFileService.getFileUploadNamingPolicy(organizationId);
      const computedDisplayFilename = prepressFileService.buildComputedDisplayFilename({
        role: promoted.file.role,
        originalFilename: promoted.file.originalFilename,
        tag: promoted.file.tag,
        fullJobNumber: lineItemRow.orderNumber || "",
        namingPolicy,
      });
      res.json({
        success: true,
        code: promoted.created ? "PRODUCTION_ARTWORK_CREATED" : "PRODUCTION_ARTWORK_ALREADY_EXISTS",
        data: {
          file: {
            ...promoted.file,
            computedDisplayFilename,
            downloadUrl: `/api/prepress/files/${promoted.file.id}/download`,
            originalUrl: `/api/prepress/files/${promoted.file.id}/download`,
          },
          created: promoted.created,
        },
      });
    } catch (error: any) {
      const statusCode = Number(error?.statusCode || error?.status || 500);
      res.status(statusCode >= 400 && statusCode < 600 ? statusCode : 500).json({
        success: false,
        code: error?.code || "PRODUCTION_ARTWORK_PROMOTION_FAILED",
        error: error?.message || "Unable to create production artwork copy.",
      });
    }
  });

  app.post("/api/prepress/line-item/:lineItemId/assign-customer-artwork", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      if (!assertInternalUser(req, res)) return;
      const organizationId = getRequestOrganizationId(req);
      const userId = getUserId(req.user);
      if (!organizationId || !userId) return res.status(401).json({ success: false, code: "UNAUTHENTICATED", error: "User is not authenticated." });

      const sourceKind = String(req.body?.sourceKind || "").trim();
      const sourceId = String(req.body?.sourceId || "").trim();
      const tag = String(req.body?.tag || "").trim();
      const artworkSide = String(req.body?.artworkSide || "na").trim().toLowerCase();
      if (!sourceId || (sourceKind !== "line_item_original" && sourceKind !== "order_attachment")) {
        return res.status(400).json({ success: false, code: "CUSTOMER_ARTWORK_SOURCE_REQUIRED", error: "Select customer artwork to assign." });
      }
      if (!tag || tag === "none") {
        return res.status(400).json({ success: false, code: "PRODUCTION_TAG_REQUIRED", error: "Production tag is required." });
      }
      if (!["front", "back", "both", "na"].includes(artworkSide)) {
        return res.status(400).json({ success: false, code: "ARTWORK_SIDE_INVALID", error: "Artwork side is invalid." });
      }

      const [lineItemRow] = await db
        .select({
          orderId: orderLineItems.orderId,
          orderNumber: orders.orderNumber,
        })
        .from(orderLineItems)
        .innerJoin(orders, eq(orderLineItems.orderId, orders.id))
        .where(and(
          eq(orderLineItems.id, req.params.lineItemId),
          eq(orders.organizationId, organizationId),
        ))
        .limit(1);
      if (!lineItemRow) {
        return res.status(404).json({ success: false, code: "LINE_ITEM_NOT_FOUND", error: "Line item not found." });
      }

      const assigned = await prepressFileService.assignCustomerArtworkAsProductionArtwork({
        organizationId,
        orderId: lineItemRow.orderId,
        lineItemId: req.params.lineItemId,
        prepressSessionId: null,
        createdByUserId: userId,
        tag,
        artworkSide: artworkSide as "front" | "back" | "both" | "na",
        source: sourceKind === "line_item_original"
          ? { kind: "line_item_original", fileId: sourceId }
          : { kind: "order_attachment", attachmentId: sourceId },
      });
      const namingPolicy = await prepressFileService.getFileUploadNamingPolicy(organizationId);
      const computedDisplayFilename = prepressFileService.buildComputedDisplayFilename({
        role: assigned.file.role,
        originalFilename: assigned.file.originalFilename,
        tag: assigned.file.tag,
        fullJobNumber: lineItemRow.orderNumber || "",
        namingPolicy,
      });
      res.json({
        success: true,
        code: assigned.created ? "PRODUCTION_ARTWORK_ASSIGNED" : "PRODUCTION_ARTWORK_ALREADY_ASSIGNED",
        data: {
          file: {
            ...assigned.file,
            computedDisplayFilename,
            downloadUrl: `/api/prepress/files/${assigned.file.id}/download`,
            originalUrl: `/api/prepress/files/${assigned.file.id}/download`,
          },
          created: assigned.created,
        },
      });
    } catch (error: any) {
      const statusCode = Number(error?.statusCode || error?.status || 500);
      res.status(statusCode >= 400 && statusCode < 600 ? statusCode : 500).json({
        success: false,
        code: error?.code || "PRODUCTION_ARTWORK_ASSIGNMENT_FAILED",
        error: error?.message || "Unable to assign customer artwork for production.",
      });
    }
  });

  // GET /api/prepress/files/:fileId/download - Download file with job number prefix
  app.get("/api/prepress/files/:fileId/download", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      if (!assertInternalUser(req, res)) return;
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ error: "Missing organization context" });

      const inline = String(req.query.inline || "").toLowerCase() === "1" || String(req.query.inline || "").toLowerCase() === "true";
      await downloadLineItemFile(req.params.fileId, organizationId, res, { inline });
    } catch (error: any) {
      console.error("[Prepress] Download error:", error);
      if (!res.headersSent) {
        res.status(500).json({ error: error?.message || "Failed to download file" });
      }
    }
  });

  // GET /api/prepress/files/:fileId/thumbnail - Preview URL (thumbnail/inline fallback)
  app.get("/api/prepress/files/:fileId/thumbnail", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      if (!assertInternalUser(req, res)) return;
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ error: "Missing organization context" });

      const [fileRow] = await db
        .select({
          id: lineItemFiles.id,
          orderId: lineItemFiles.orderId,
          lineItemId: lineItemFiles.lineItemId,
          fileRecordId: lineItemFiles.fileRecordId,
          storageBucket: lineItemFiles.storageBucket,
          storagePath: lineItemFiles.storagePath,
          storageKey: lineItemFiles.storageKey,
          mimeType: lineItemFiles.mimeType,
          role: lineItemFiles.role,
          originalFilename: lineItemFiles.originalFilename,
        })
        .from(lineItemFiles)
        .where(
          and(
            eq(lineItemFiles.id, req.params.fileId),
            eq(lineItemFiles.organizationId, organizationId),
            eq(lineItemFiles.status, "active")
          )
        )
        .limit(1);

      if (!fileRow) {
        return res.status(404).json({ error: "File not found" });
      }

      res.set("X-Served-As", "thumbnail");
      res.set("Cache-Control", "no-store");

      const normalizedMimeType = String(fileRow.mimeType || "").toLowerCase();
      const supportsPreview = normalizedMimeType === "application/pdf"
        || fileRow.originalFilename.toLowerCase().endsWith(".pdf")
        || (normalizedMimeType.startsWith("image/") && !normalizedMimeType.includes("svg"));
      const canRepair = fileRow.role === "final" && supportsPreview;

      if (!fileRow.fileRecordId) {
        if (canRepair) {
          prepressFileService.queueLineItemFilePreviewRepair({
            fileId: fileRow.id,
            organizationId,
            actorUserId: getUserId(req.user) || "system",
          });
          const repairState = prepressFileService.getLineItemFilePreviewRepairState({
            fileId: fileRow.id,
            organizationId,
          });
          return res.json({
            success: true,
            data: {
              thumbnailUrl: null,
              thumbnailAvailabilityStatus: "pending",
              thumbnailStatus: "processing",
              processingStartedAt: repairState.startedAt?.toISOString() ?? null,
            },
            message: "Thumbnail processing",
          });
        }
        return res.json({
          success: true,
          data: {
            thumbnailUrl: null,
            thumbnailAvailabilityStatus: "missing",
            thumbnailStatus: "missing",
          },
          message: "Thumbnail derivative unavailable",
        });
      }

      const resolved = await resolveDerivativeFileAccess(
        { id: fileRow.id, fileRecordId: fileRow.fileRecordId },
        "thumbnail"
      );

      if (resolved.url) {
        return res.json({
          success: true,
          data: {
            thumbnailUrl: resolved.url,
            thumbnailAvailabilityStatus: resolved.availabilityStatus,
            thumbnailStatus: "ready",
          },
        });
      }

      const repairState = prepressFileService.getLineItemFilePreviewRepairState({
        fileId: fileRow.id,
        organizationId,
      });
      if (prepressFileService.shouldQueueLineItemFilePreviewRepair({
        canRepair,
        derivativeStatus: resolved.availabilityStatus,
        repairInFlight: repairState.inFlight,
      })) {
        prepressFileService.queueLineItemFilePreviewRepair({
          fileId: fileRow.id,
          organizationId,
          actorUserId: getUserId(req.user) || "system",
        });
        const queuedState = prepressFileService.getLineItemFilePreviewRepairState({
          fileId: fileRow.id,
          organizationId,
        });
        return res.json({
          success: true,
          data: {
            thumbnailUrl: null,
            thumbnailAvailabilityStatus: "pending",
            thumbnailStatus: "processing",
            processingStartedAt: queuedState.startedAt?.toISOString() ?? null,
          },
          message: "Thumbnail processing",
        });
      }

      return res.json({
        success: true,
        data: {
          thumbnailUrl: null,
          thumbnailAvailabilityStatus: resolved.availabilityStatus,
          thumbnailStatus: toPreviewUiStatus(resolved.availabilityStatus),
          processingStartedAt: resolved.availabilityStatus === "pending"
            ? repairState.startedAt?.toISOString() ?? null
            : null,
        },
        message: resolved.availabilityStatus === "pending"
          ? "Thumbnail processing"
          : resolved.availabilityStatus === "failed"
            ? "Preview unavailable"
            : "Thumbnail derivative unavailable",
      });
    } catch (error: any) {
      console.error("[Prepress] Thumbnail URL error:", error);
      res.status(500).json({ error: error?.message || "Failed to resolve thumbnail URL" });
    }
  });

  // Production-specific final-file access. The service validates job, line item, file, and org ownership.
  app.get("/api/production/jobs/:jobId/files/:fileId/download", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      if (!assertInternalUser(req, res)) return;
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ error: "Missing organization context" });

      const inline = ["1", "true"].includes(String(req.query.inline || "").toLowerCase());
      await downloadProductionFileForJob({
        jobId: req.params.jobId,
        fileId: req.params.fileId,
        organizationId,
        inline,
        res,
      });
    } catch (error: any) {
      if (
        error instanceof prepressFileService.ProductionFileAccessError
        || (error?.name === "ProductionFileAccessError" && Number.isInteger(error?.statusCode))
      ) {
        return res.status(error.statusCode).json({ message: error.message });
      }
      console.error("[Production] Final file download error:", error);
      if (!res.headersSent) {
        return res.status(500).json({ message: "Could not access production file" });
      }
    }
  });

  // POST /api/prepress/files/:fileId/ensure-preview - Generate/repair private preview derivatives.
  app.post("/api/prepress/files/:fileId/ensure-preview", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      if (!assertInternalUser(req, res)) return;
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ error: "Missing organization context" });

      const result = await prepressFileService.queueLineItemFilePreviewRepair({
        fileId: req.params.fileId,
        organizationId,
        actorUserId: req.user.id,
      }).completion;
      const [thumbnail, preview] = await Promise.all([
        resolveDerivativeFileAccess({ id: req.params.fileId, fileRecordId: result.fileRecordId }, "thumbnail"),
        resolveDerivativeFileAccess({ id: req.params.fileId, fileRecordId: result.fileRecordId }, "preview"),
      ]);

      return res.json({
        success: true,
        data: {
          previewStatus: result.previewStatus,
          thumbnailStatus: toPreviewUiStatus(thumbnail.availabilityStatus),
          thumbnailUrl: thumbnail.url ?? null,
          previewUrl: preview.url ?? null,
        },
      });
    } catch (error: any) {
      const message = error?.message || "Failed to prepare file preview";
      if (message === "File not found") return res.status(404).json({ error: message });
      console.error("[Prepress] Ensure preview error:", error);
      return res.status(500).json({ error: message });
    }
  });

  // GET /api/prepress/line-item/:lineItemId/download-originals-zip - Download all originals as ZIP
  app.get("/api/prepress/line-item/:lineItemId/download-originals-zip", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      if (!assertInternalUser(req, res)) return;
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ error: "Missing organization context" });

      await prepressFileService.downloadOriginalsAsZip(req.params.lineItemId, organizationId, res);
    } catch (error: any) {
      console.error("[Prepress] ZIP download error:", error);
      if (!res.headersSent) {
        res.status(500).json({ error: error?.message || "Failed to download originals" });
      }
    }
  });

  // GET /api/prepress/line-item/:lineItemId/files - Get all files for a line item
  app.get("/api/prepress/line-item/:lineItemId/files", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      if (!assertInternalUser(req, res)) return;
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ error: "Missing organization context" });

      await normalizeFinalProductionArtworkAllocations({
        organizationId,
        lineItemId: req.params.lineItemId,
        actorUserId: getUserId(req.user) ?? null,
        actorName: `${req.user?.firstName || ""} ${req.user?.lastName || ""}`.trim() || req.user?.email || null,
      });

      const files = await prepressFileService.getLineItemFiles(req.params.lineItemId, organizationId);
      const [lineItemRow] = await db
        .select({ orderNumber: orders.orderNumber })
        .from(orderLineItems)
        .innerJoin(orders, eq(orderLineItems.orderId, orders.id))
        .where(
          and(
            eq(orderLineItems.id, req.params.lineItemId),
            eq(orders.organizationId, organizationId)
          )
        )
        .limit(1);
      const fullJobNumber = lineItemRow?.orderNumber || "";
      const namingPolicy = await prepressFileService.getFileUploadNamingPolicy(organizationId);
      const enhance = async (f: any) => {
        const [thumbnailAccess, previewAccess] = f.fileRecordId
          ? await Promise.all([
              resolveDerivativeFileAccess({ id: f.id, fileRecordId: f.fileRecordId }, "thumbnail"),
              resolveDerivativeFileAccess({ id: f.id, fileRecordId: f.fileRecordId }, "preview"),
            ])
          : [{ url: null }, { url: null }];

        return {
          ...f,
          computedDisplayFilename: prepressFileService.buildComputedDisplayFilename({
            role: f.role,
            originalFilename: f.originalFilename,
            tag: f.tag,
            fullJobNumber,
            namingPolicy,
          }),
          originalUrl: `/api/prepress/files/${f.id}/download`,
          downloadUrl: `/api/prepress/files/${f.id}/download`,
          previewUrl: previewAccess.url ?? null,
          thumbnailUrl: thumbnailAccess.url ?? null,
          previewAvailabilityStatus: previewAccess.availabilityStatus ?? "missing",
          thumbnailAvailabilityStatus: thumbnailAccess.availabilityStatus ?? "missing",
          thumbnailStatus: toPreviewUiStatus(thumbnailAccess.availabilityStatus ?? "missing"),
        };
      };

      const [originals, finals, references] = await Promise.all([
        Promise.all(files.originals.map(enhance)),
        Promise.all(files.finals.map(enhance)),
        Promise.all(files.references.map(enhance)),
      ]);

      const data = {
        originals,
        finals,
        references,
        bridgedOriginals: files.bridgedOriginals,
        proofs: files.proofs,
      };

      res.json({ success: true, data, files: [...data.originals, ...data.finals, ...data.references] });
    } catch (error: any) {
      console.error("[Prepress] Error fetching files:", error);
      res.status(500).json({ error: error?.message || "Failed to fetch files" });
    }
  });

  // POST /api/prepress/files/:fileId/replace - Replace existing file
  app.post("/api/prepress/files/:fileId/replace", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      if (!assertInternalUser(req, res)) return;
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ error: "Missing organization context" });
      const userId = getUserId(req.user);
      if (!userId) return res.status(401).json({ error: "User ID not found" });

      // Parse multipart upload (same pattern as upload)
      const bb = busboy({ headers: req.headers });

      let fileBuffer: Buffer | null = null;
      let fileName = '';
      let fileMimeType = '';
      let fileSize = 0;
      const MAX_FILE_SIZE_BYTES = 250 * 1024 * 1024;

      bb.on('file', (name, file, info) => {
        const { filename, mimeType } = info;
        fileName = filename;
        fileMimeType = mimeType;

        const chunks: Buffer[] = [];

        file.on('data', (chunk: Buffer) => {
          fileSize += chunk.length;
          if (fileSize > MAX_FILE_SIZE_BYTES) {
            file.resume();
            return;
          }
          chunks.push(chunk);
        });

        file.on('end', () => {
          if (fileSize <= MAX_FILE_SIZE_BYTES) {
            fileBuffer = Buffer.concat(chunks);
          }
        });
      });

      bb.on('finish', async () => {
        try {
          if (fileSize > MAX_FILE_SIZE_BYTES) {
            return res.status(400).json({ error: "File size exceeds maximum allowed size of 250MB" });
          }

          if (!fileBuffer) {
            return res.status(400).json({ error: 'No file uploaded' });
          }

          const replacedFile = await prepressFileService.replaceLineItemFile({
            fileId: req.params.fileId,
            organizationId,
            buffer: fileBuffer,
            originalFilename: fileName,
            mimeType: fileMimeType,
            createdByUserId: userId,
          });

          res.json({ success: true, data: replacedFile });
        } catch (replaceError: any) {
          console.error("[Prepress] File replace error:", replaceError);
          res.status(500).json({ error: replaceError?.message || "Failed to replace file" });
        }
      });

      bb.on('error', (error) => {
        console.error("[Prepress] Busboy error:", error);
        res.status(500).json({ error: "Upload parsing failed" });
      });

      req.pipe(bb);
    } catch (error: any) {
      console.error("[Prepress] Replace error:", error);
      res.status(500).json({ error: error?.message || "Failed to replace file" });
    }
  });
}
