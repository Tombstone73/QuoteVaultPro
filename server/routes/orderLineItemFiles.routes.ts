/**
 * orderLineItemFiles.routes.ts
 *
 * Order Line Item File routes extracted from server/routes.ts.
 *
 * Routes:
 *   GET    /api/orders/:orderId/line-items/:lineItemId/files
 *   POST   /api/orders/:orderId/line-items/:lineItemId/files
 *   DELETE /api/orders/:orderId/line-items/:lineItemId/files/:fileId
 *
 * Placement: server/routes/orderLineItemFiles.routes.ts
 * Registered by: server/routes.ts via registerOrderLineItemFileRoutes
 */

import type { Express } from "express";
import { z } from 'zod';
import { defineStaffRead, defineStaffProtected, staffActorFromRequest, staffOperationsFor, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from '../operations';
import { fingerprint } from '../operations/readEvidence';
import { reviewRemovalCleanup } from '../services/artwork/orderArtworkRemovalCleanup';
import { randomUUID } from "node:crypto";
import { eq, and, inArray, ne } from "drizzle-orm";
import { db } from "../db";
import { afterOperationalCommit, withOperationalEventScope } from "../services/operationalDependencyEvents";
import {
  orders,
  orderLineItems,
  orderAttachments,
  assets,
  assetLinks,
  fileRecords,
  inboundOrderFiles,
  storagePlacements,
  orderAuditLog,
  lineItemProofVersions,
  lineItemArtwork,
  lineItemFiles,
  productionJobs,
} from "@shared/schema";
import { getRequestOrganizationId } from "../tenantContext";
import { autoSyncCanonicalProofForLineItem } from "../services/proofingService";
import {
  assignOrderLineItemArtworkSide,
  OrderLineItemArtworkAssignmentError,
} from "../services/orderLineItemArtworkAssignmentService";
import {
  applyArtworkSideAssignmentToSpecs,
  removeArtworkFileReferencesFromSpecs,
  type SavedOrderArtworkLine,
} from "@shared/artworkSideAssignment";
import { buildArtworkAllocationStatus, defaultNewProductionArtworkAllocation } from "@shared/artworkAllocation";
import { repairArtworkRelationshipsForLineItem } from "../services/artworkRelationshipRepairService";
import { lineItemArtworkReadResolver } from "../services/artwork/LineItemArtworkReadResolver";
import { canonicalArtworkWriteService } from "../services/artwork/CanonicalArtworkWriteService";
import { lockWorkflowLines } from "../services/workflowMutationLock";
import { sendScopedFileArchive } from "../services/storage/scopedFileArchive";
import { buildOrderLineItemArtworkDisplayFilename } from "../services/originalArtworkFiles";
import { getFileUploadNamingPolicy } from "../prepressFileService";
import { isFilePrefixToolsEnabled } from "../services/filePrefixTools";
import {
  ArtworkSetOperationError,
  createArtworkSet,
  resolveArtworkSetMembers,
  updateArtworkSetQuantity,
} from "../services/artwork/artworkSetOperations";

const editableAttachmentRoles: NonNullable<typeof orderAttachments.$inferSelect.role>[] = ["artwork", "reference"];

type SourceSides = {
  side: string | null;
  role: string;
  origin: string;
  quantity: number | null;
  group: string | null;
};

// Inbound used to write two edges for one source explicitly selected for both
// sides. Only treat that exact, consistent pair as one editable file.
function inboundSharedSource<T extends SourceSides>(rows: T[]) {
  if (rows.length !== 2 || rows.some(row => row.role !== "customer_source" || row.origin !== "customer_upload")) return null;
  const front = rows.find(row => row.side === "front");
  const back = rows.find(row => row.side === "back");
  return front && back && front.quantity === back.quantity && front.group === back.group ? { front, back } : null;
}

function matchingFrontBackAttachments<T extends {
  side: string | null; role: string | null; productionQuantity: number | null; productionGroupId: string | null;
}>(rows: T[]) {
  if (rows.length !== 2) return null;
  const front = rows.find(row => row.side === "front");
  const back = rows.find(row => row.side === "back");
  return front && back && (front.role === "artwork" || front.role === "reference")
    && front.role === back.role && front.productionQuantity === back.productionQuantity
    && front.productionGroupId === back.productionGroupId ? { front, back } : null;
}

function getUserId(user: any): string | undefined {
  return user?.claims?.sub || user?.id;
}

/**
 * A download can be rejected by authentication before the route handler runs.
 * Record safe lifecycle telemetry at the route boundary so a production 401 is
 * distinguishable from a canonical-file or provider read failure. Never log
 * cookie values, signed URLs, or file bytes here.
 */
function attachOrderArtworkDownloadDiagnostics(req: any, res: any, next: any): void {
  const requestId = typeof req.headers["x-request-id"] === "string" && req.headers["x-request-id"].trim()
    ? req.headers["x-request-id"].trim()
    : randomUUID();
  const diagnostics = {
    requestId,
    stage: "authenticate",
    canonicalFileResolved: false,
    storageFetchAttempted: false,
  };
  req.orderArtworkDownloadDiagnostics = diagnostics;
  res.setHeader("X-Request-Id", requestId);
  res.once("finish", () => {
    console.info("[OrderLineItemFiles:DOWNLOAD:REQUEST]", {
      requestId: diagnostics.requestId,
      method: req.method,
      status: res.statusCode,
      authCookiePresent: Boolean(req.headers.cookie),
      authenticated: Boolean(req.isAuthenticated?.()),
      organizationContextPresent: Boolean(getRequestOrganizationId(req)),
      stage: diagnostics.stage,
      canonicalFileResolved: diagnostics.canonicalFileResolved,
      storageFetchAttempted: diagnostics.storageFetchAttempted,
    });
  });
  next();
}

async function clearRemovedArtworkSideIntent(args: {
  orderId: string;
  lineItemId: string;
  fileIds: Array<string | null | undefined>;
  removedSide?: "front" | "back" | "both" | "na" | null;
}, executor: StaffOperationTransaction): Promise<Date | null> {
  const [lineItem] = await executor
    .select({ specsJson: orderLineItems.specsJson, updatedAt: orderLineItems.updatedAt })
    .from(orderLineItems)
    .where(and(eq(orderLineItems.id, args.lineItemId), eq(orderLineItems.orderId, args.orderId)))
    .limit(1);
  if (!lineItem) return null;

  const nextSpecsJson = removeArtworkFileReferencesFromSpecs({
    specsJson: lineItem.specsJson,
    fileIds: args.fileIds,
    removedSide: args.removedSide,
  });
  if (JSON.stringify(nextSpecsJson) === JSON.stringify(lineItem.specsJson ?? {})) return lineItem.updatedAt;

  await executor
    .update(orderLineItems)
    .set({ specsJson: nextSpecsJson, updatedAt: new Date() })
    .where(and(eq(orderLineItems.id, args.lineItemId), eq(orderLineItems.orderId, args.orderId)));
  return lineItem.updatedAt;
}

async function savedArtworkLine(
  tx: StaffOperationTransaction,
  {orderId, lineItemId}: {orderId: string; lineItemId: string},
  previousUpdatedAt: Date | null,
): Promise<SavedOrderArtworkLine | undefined> {
  const [line] = await tx.select({specsJson: orderLineItems.specsJson, updatedAt: orderLineItems.updatedAt})
    .from(orderLineItems).where(and(eq(orderLineItems.id, lineItemId), eq(orderLineItems.orderId, orderId))).limit(1);
  if (!line) return;
  const assignment = (line.specsJson as {artworkSideAssignment?: Record<string, unknown>} | null)?.artworkSideAssignment;
  return {
    lineItemId, previousUpdatedAt: previousUpdatedAt?.toISOString() ?? null, updatedAt: line.updatedAt?.toISOString() ?? null,
    artworkSideAssignment: assignment ?? null,
  };
}

/** Retire only a deleted customer-source edge; independent production art stays historical/current. */
async function retireCurrentCustomerSourceArtworkForFileRecord(args: {
  tx: any;
  organizationId: string;
  orderId: string;
  lineItemId: string;
  fileRecordId: string | null | undefined;
  actorUserId: string | null | undefined;
}): Promise<void> {
  if (!args.fileRecordId) return;
  await args.tx.update(lineItemArtwork).set({
    status: "superseded",
    supersededAt: new Date(),
    supersededByUserId: args.actorUserId ?? null,
  }).where(and(
    eq(lineItemArtwork.organizationId, args.organizationId),
    eq(lineItemArtwork.orderId, args.orderId),
    eq(lineItemArtwork.lineItemId, args.lineItemId),
    eq(lineItemArtwork.fileRecordId, args.fileRecordId),
    eq(lineItemArtwork.role, "customer_source"),
    eq(lineItemArtwork.status, "current"),
  ));
}

export function registerOrderLineItemFileRoutes(
  app: Express,
  middleware: {
    isAuthenticated: any;
    tenantContext: any;
    assertInternalUser: (req: any, res: any) => boolean;
  },
): void {
  const { isAuthenticated, tenantContext } = middleware;
  const registry = staffOperationsFor(app);
  const id = z.string().regex(/^[\w-]{1,200}$/);
  const target = z.object({ orderId: id, lineItemId: id }).strict();
  const base = '/api/orders/:orderId/line-items/:lineItemId/files';
  const policy = { available: (actor: StaffOperationActor) => actor.permissions.includes('assistant.internal_staff'), authorize: () => {} };
  const authorizeReceipt = async(actor:StaffOperationActor,i:z.infer<typeof target>,tx?:StaffOperationTransaction)=>{
    const [line]=await (tx??db).select({id:orderLineItems.id}).from(orderLineItems).innerJoin(orders,and(eq(orderLineItems.orderId,orders.id),eq(orders.organizationId,actor.organizationId))).where(and(eq(orderLineItems.id,i.lineItemId),eq(orders.id,i.orderId))).limit(1);
    if(!line)throw new StaffOperationError(404,'Order line unavailable');
  };
  const reads = ['list', 'archive'] as const;
  for (const view of reads) registry.register(defineStaffRead({ ...policy, id: `orderArtwork.${view}`, input: target,
    description: view === 'list' ? 'List canonical artwork and scoped reference files for an order line.' : 'Inspect the authenticated order line archive manifest without fetching files.',
    transports: [{ method: 'GET', path: view === 'list' ? base : `${base}/download-all` }],
    read: (actor,input)=>readFiles(view,actor,input),
    evidence:{version:1,requireReceipt:true,capture(result,raw){const i=target.parse(raw);return {view:0,rows:[{ref:i.orderId,fingerprint:fingerprint(result)},{ref:i.lineItemId,fingerprint:fingerprint(i)}]};},async reauthorize(actor,p){const [o,l]=p.rows;if(p.view!==0||p.rows.length!==2)return false;const i={orderId:o.ref,lineItemId:l.ref};return l.fingerprint===fingerprint(i)&&o.fingerprint===fingerprint(await readFiles(view,actor,i));}},
  }));
  async function readFiles(view:typeof reads[number],actor:StaffOperationActor,input:z.infer<typeof target>) {
    const list=await loadFiles(actor.organizationId,input);
    if(view==='list')return list;
    return {downloadName:list.downloadName,files:[...list.data,...list.assets].map(file=>({fileRecordId:file.fileRecordId,filename:file.displayFilename||file.fileName,id:file.id,source:file.source})),authenticatedUrl:`/api/orders/${input.orderId}/line-items/${input.lineItemId}/files/download-all`};
  }

  // ===== ORDER LINE ITEM FILE ROUTES =====

  app.get("/api/orders/:orderId/line-items/:lineItemId/files/download-all", isAuthenticated, tenantContext, async (req: any, res) => {
    if (!middleware.assertInternalUser(req, res)) return;
    const organizationId = getRequestOrganizationId(req);
    if (!organizationId) return res.status(500).json({ error: "Missing organization context" });
    const { orderId, lineItemId } = req.params;
    try {
      const manifest = await registry.read('orderArtwork.archive', staffActorFromRequest(req), {orderId,lineItemId}) as {downloadName:string; files:{fileRecordId:string;filename:string}[]};
      await sendScopedFileArchive({ organizationId, files: manifest.files, downloadName: manifest.downloadName, res });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({error:error.message});
      console.error("[OrderLineItemFiles] Archive failed", error);
      if (!res.headersSent) res.status(500).json({ error: "Unable to download line item files" });
    }
  });

  const repairInput = (actor: StaffOperationActor, i: z.infer<typeof target>) => ({ ...i, organizationId: actor.organizationId, actorUserId: actor.userId, actorName: actor.email || actor.userId });
  const repair = defineStaffProtected({ id:'orderArtwork.repairRelationships', version:'1', input:target,
    description:'Repair unambiguous duplicate original artwork relationships without deleting storage.',
    transports:[{method:'POST',path:'/api/orders/:orderId/line-items/:lineItemId/repair-artwork-relationships'}],
    available:a=>policy.available(a) && (a.organizationRole==='admin'||a.organizationRole==='owner'), authorize:authorizeReceipt,
    effects:['Retire reviewed duplicate source mirrors and write an order audit entry; leave final art and bytes untouched'],
    async preview(a,i,tx){ const result=await repairArtworkRelationshipsForLineItem(repairInput(a,i),tx,true); return {summary:`Repair ${result.retiredRelationshipIds.length} duplicate artwork relationships`,details:{...i,...result},revision:fingerprint(result)}; },
    execute:(a,i,tx)=>repairArtworkRelationshipsForLineItem(repairInput(a,i),tx),
  });
  registry.register(repair);
  app.post("/api/orders/:orderId/line-items/:lineItemId/repair-artwork-relationships", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const actor = staffActorFromRequest(req);
      if (!repair.available(actor)) return res.status(403).json({error:'Only owners and admins can repair artwork relationships.'});
      const result = await db.transaction(tx => registry.execute(repair.id,actor,req.params,tx));
      return res.json({ success: true, data: result });
    } catch (error: any) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({error:error.message});
      if (error?.statusCode === 404) return res.status(404).json({ error: error.message });
      console.error("[OrderLineItemFiles:REPAIR_ARTWORK_RELATIONSHIPS] Failed", error);
      return res.status(500).json({ error: "Failed to repair artwork relationships." });
    }
  });

  // Get files for an order line item (mirroring quote line item pattern)
  app.get("/api/orders/:orderId/line-items/:lineItemId/files", isAuthenticated, tenantContext, async (req: any, res) => {
    if (!middleware.assertInternalUser(req, res)) return;
    try {
      return res.json(await registry.read('orderArtwork.list', staffActorFromRequest(req), req.params));
    } catch (error) {
      return res.status(error instanceof StaffOperationError ? error.status : 500).json({error:'Unable to list order line files'});
    }
  });

  async function loadFiles(organizationId: string, {orderId,lineItemId}:z.infer<typeof target>) {
      // These labels are filenames, not storage paths or URL fragments.
      const leaf = (s:string|null) => s && /^[^:/\\?\x00-\x1f]{1,255}$/.test(s) ? s : 'Artwork';

      console.log(`[OrderLineItemFiles:GET] orderId=${orderId}, lineItemId=${lineItemId}, orgId=${organizationId}`);

      // Validate the order belongs to the organization
      const [order] = await db.select({ id: orders.id, orderNumber: orders.orderNumber }).from(orders)
        .where(and(eq(orders.id, orderId), eq(orders.organizationId, organizationId)))
        .limit(1);

      if (!order) {
        console.log(`[OrderLineItemFiles:GET] Order not found or doesn't belong to organization`);
        throw new StaffOperationError(404, 'Order not found');
      }
      const prefixEnabled = await isFilePrefixToolsEnabled(organizationId);
      const namingPolicy = prefixEnabled ? await getFileUploadNamingPolicy(organizationId) : null;

      // Validate the line item exists and belongs to this order
      const [lineItem] = await db.select().from(orderLineItems)
        .where(and(
          eq(orderLineItems.id, lineItemId),
          eq(orderLineItems.orderId, orderId)
        ))
        .limit(1);

      if (!lineItem) {
        console.log(`[OrderLineItemFiles:GET] Line item not found or doesn't belong to order`);
        throw new StaffOperationError(404, 'Line item not found');
      }

      // Ordinary artwork is canonical-only. Assets remain here only for
      // non-artwork reference material; neither legacy attachment nor asset
      // rows can repopulate an empty canonical artwork relationship.
      const resolution = await lineItemArtworkReadResolver.resolveForLineItem({
        organizationId,
        lineItemId,
        purpose: "order",
      });
      // Compatibility attachment IDs remain action handles for the existing
      // panel, but only when they correspond to a selected canonical record.
      // They never participate in artwork discovery.
      const compatibilityRows = await db
        .select({
          id: orderAttachments.id, fileRecordId: orderAttachments.fileRecordId, role: orderAttachments.role,
          side: orderAttachments.side, productionQuantity: orderAttachments.productionQuantity, productionGroupId: orderAttachments.productionGroupId,
        })
        .from(orderAttachments)
        .where(and(
          eq(orderAttachments.orderId, orderId),
          eq(orderAttachments.orderLineItemId, lineItemId),
          inArray(orderAttachments.role, editableAttachmentRoles),
        ));
      const compatibilityByFileRecordId = new Map(
        compatibilityRows
          .filter((row) => !!row.fileRecordId)
          .map((row) => [row.fileRecordId!, row]),
      );
      const scopedArtwork = resolution.artwork.filter(a => a.orderId === orderId && a.lineItemId === lineItemId);
      const canonicalArtwork = scopedArtwork.flatMap(artwork => {
        const sameFile = scopedArtwork.filter(row => row.fileRecordId === artwork.fileRecordId);
        const sharedAttachments = matchingFrontBackAttachments(compatibilityRows.filter(row => row.fileRecordId === artwork.fileRecordId));
        const pair = sharedAttachments && inboundSharedSource(sameFile.map(row => ({
          ...row, quantity: row.allocationQuantity, group: row.allocationGroupId,
        })));
        if (pair?.back.relationshipId === artwork.relationshipId) return [];
        const compatibility = sameFile.length === 1
          ? compatibilityByFileRecordId.get(artwork.fileRecordId)
          : compatibilityRows.find(row => row.fileRecordId === artwork.fileRecordId && row.side === artwork.side);
        return [{
          relationshipId: artwork.relationshipId,
          origin: artwork.origin,
          artworkRole: artwork.role,
          id: compatibility?.id ?? artwork.relationshipId,
          fileRecordId: artwork.fileRecordId,
          fileName: leaf(artwork.file.originalFilename),
          originalFilename: leaf(artwork.file.originalFilename),
          ...(namingPolicy ? { displayFilename: buildOrderLineItemArtworkDisplayFilename({
            originalFilename: leaf(artwork.file.originalFilename),
            orderNumber: order.orderNumber,
            namingPolicy,
          }) } : {}),
          fileUrl: artwork.file.contentPath,
          originalUrl: artwork.file.contentPath,
          downloadUrl: `${artwork.file.contentPath}?download=1`,
          previewUrl: `${artwork.file.contentPath}?variant=preview`,
          thumbUrl: `${artwork.file.contentPath}?variant=thumbnail`,
          thumbnailUrl: `${artwork.file.contentPath}?variant=thumbnail`,
          fileSize: artwork.file.sizeBytes,
          sizeBytes: artwork.file.sizeBytes,
          mimeType: artwork.file.mimeType,
          createdAt: artwork.createdAt.toISOString(),
          side: pair ? "both" as const : artwork.side === "unknown" ? "na" as const : artwork.side,
          role: compatibility?.role === "reference" ? "reference" as const : "artwork" as const,
          productionQuantity: artwork.allocationQuantity,
          productionGroupId: artwork.allocationGroupId,
          source: "canonical" as const,
        }];
      });
      const references = await db.select({id:assets.id,linkId:assetLinks.id,fileRecordId:fileRecords.id,name:fileRecords.originalFilename,mimeType:fileRecords.mimeType,sizeBytes:fileRecords.sizeBytes})
        .from(assetLinks).innerJoin(assets,and(eq(assets.id,assetLinks.assetId),eq(assets.organizationId,organizationId)))
        .leftJoin(fileRecords,and(eq(fileRecords.id,assets.fileRecordId),eq(fileRecords.organizationId,organizationId)))
        .where(and(eq(assetLinks.organizationId,organizationId),eq(assetLinks.parentType,'order_line_item'),eq(assetLinks.parentId,lineItemId),eq(assetLinks.role,'reference'))).orderBy(assetLinks.id);
      const refs = references.flatMap(r => {
        if (!r.fileRecordId) throw new StaffOperationError(409,'Reference has no scoped canonical record');
        if (canonicalArtwork.some(a=>a.fileRecordId===r.fileRecordId)) return [];
        const fileUrl = `/api/artwork/file-records/${encodeURIComponent(r.fileRecordId)}/content`;
        return [{id:r.id,linkId:r.linkId,fileRecordId:r.fileRecordId,mimeType:r.mimeType,sizeBytes:r.sizeBytes,fileName:leaf(r.name),displayFilename:leaf(r.name),role:'reference',source:'asset_link',fileUrl,downloadUrl:`${fileUrl}?download=1`}];
      });
      return {success:true,orderId,lineItemId,data:canonicalArtwork,assets:refs,downloadName:`${leaf(String(order.orderNumber))}-line-${lineItem.sortOrder+1}-artwork.zip`};
  }

  const fileTarget = target.extend({fileId:id});
  async function sourceMetadata(actor:StaffOperationActor,i:z.infer<typeof fileTarget>){
    const list=await loadFiles(actor.organizationId,i);
    const files=[...list.data,...list.assets].filter(f=>f.id===i.fileId || ('relationshipId' in f && f.relationshipId===i.fileId));
    if(files.length!==1)throw new StaffOperationError(404,'Artwork file not found');
    const f=files[0];return {orderId:i.orderId,lineItemId:i.lineItemId,fileId:i.fileId,fileRecordId:f.fileRecordId,fileName:f.fileName,source:f.source,relationshipId:'relationshipId' in f?f.relationshipId:f.linkId,authenticatedUrl:`/api/artwork/file-records/${encodeURIComponent(f.fileRecordId)}/content?download=1`};
  }
  registry.register(defineStaffRead({...policy,id:'orderArtwork.source',input:fileTarget,description:'Inspect source metadata and its authenticated content link without reading bytes.',transports:[{method:'GET',path:`${base}/:fileId/download/proxy`}],read:sourceMetadata,
    evidence:{version:1,requireReceipt:true,capture(result,raw){const i=fileTarget.parse(raw);return {view:0,rows:[i.orderId,i.lineItemId,i.fileId].map(ref=>({ref,fingerprint:fingerprint(result)}))};},async reauthorize(a,p){if(p.view!==0||p.rows.length!==3)return false;const [o,l,f]=p.rows;const digest=fingerprint(await sourceMetadata(a,{orderId:o.ref,lineItemId:l.ref,fileId:f.ref}));return p.rows.every(r=>r.fingerprint===digest);}}}));
  app.get('/api/orders/:orderId/line-items/:lineItemId/files/:fileId/download/proxy',attachOrderArtworkDownloadDiagnostics,isAuthenticated,tenantContext,async(req:any,res)=>{
    if(!middleware.assertInternalUser(req,res))return;
    try{const source=await registry.read('orderArtwork.source',staffActorFromRequest(req),req.params) as Awaited<ReturnType<typeof sourceMetadata>>;
      Object.assign(req.orderArtworkDownloadDiagnostics,{stage:'redirect_canonical_content',canonicalFileResolved:true});return res.redirect(source.authenticatedUrl);
    }catch(error){return res.status(error instanceof StaffOperationError?error.status:500).json({error:'Artwork file is unavailable'});}
  });
  const sideInput = fileTarget.extend({side:z.enum(['front','back','both'])});
  const allocationInput = fileTarget.extend({role:z.enum(['reference','artwork']),productionQuantity:z.number().int().positive().nullable().default(null),productionGroupId:z.string().regex(/^[\w:-]{1,128}$/).nullable().default(null)}).refine(i => i.role !== 'reference' || (!i.productionQuantity && !i.productionGroupId));
  async function reviewFile(actor:StaffOperationActor,i:z.infer<typeof target>&{fileId?:string},tx?:StaffOperationTransaction) {
    const r=tx??db, org=actor.organizationId;
    if(tx) await lockWorkflowLines(tx,org,[i.lineItemId]);
    const [line]=await r.select({quantity:orderLineItems.quantity,specs:orderLineItems.specsJson,updated:orderLineItems.updatedAt,state:orderLineItems.workflowState,status:orders.status,closedAt:orders.closedAt}).from(orderLineItems).innerJoin(orders,and(eq(orders.id,orderLineItems.orderId),eq(orders.organizationId,org))).where(and(eq(orderLineItems.id,i.lineItemId),eq(orders.id,i.orderId))).limit(1);
    if(!line) throw new StaffOperationError(404,'Order line unavailable');
    if(line.closedAt||['closed','canceled','cancelled'].includes(line.status)) throw new StaffOperationError(409,'Order closed');
    const artwork=await r.select({id:lineItemArtwork.id,file:fileRecords.id,role:lineItemArtwork.role,origin:lineItemArtwork.origin,side:lineItemArtwork.side,quantity:lineItemArtwork.allocationQuantity,group:lineItemArtwork.allocationGroupId}).from(lineItemArtwork).innerJoin(fileRecords,and(eq(fileRecords.organizationId,org),eq(fileRecords.id,lineItemArtwork.fileRecordId))).where(and(eq(lineItemArtwork.organizationId,org),eq(lineItemArtwork.orderId,i.orderId),eq(lineItemArtwork.lineItemId,i.lineItemId),eq(lineItemArtwork.status,'current'))).orderBy(lineItemArtwork.id);
    const attachments=await r.select().from(orderAttachments).where(and(eq(orderAttachments.orderId,i.orderId),eq(orderAttachments.orderLineItemId,i.lineItemId))).orderBy(orderAttachments.id);
    const links=await r.select({id:assets.id,file:fileRecords.id,linkId:assetLinks.id,role:assetLinks.role}).from(assetLinks).innerJoin(assets,and(eq(assetLinks.assetId,assets.id),eq(assets.organizationId,org))).innerJoin(fileRecords,and(eq(fileRecords.id,assets.fileRecordId),eq(fileRecords.organizationId,org))).where(and(eq(assetLinks.organizationId,org),eq(assetLinks.parentType,'order_line_item'),eq(assetLinks.parentId,i.lineItemId))).orderBy(assetLinks.id);
    const workflow=await r.select().from(lineItemFiles).where(and(eq(lineItemFiles.organizationId,org),eq(lineItemFiles.orderId,i.orderId),eq(lineItemFiles.lineItemId,i.lineItemId),eq(lineItemFiles.status,'active'))).orderBy(lineItemFiles.id);
    const jobs=await r.select({id:productionJobs.id,status:productionJobs.status}).from(productionJobs).where(and(eq(productionJobs.organizationId,org),eq(productionJobs.orderId,i.orderId),eq(productionJobs.lineItemId,i.lineItemId))).orderBy(productionJobs.id);
    // A proof can deliberately share the original's FileRecord. Only the
    // source attachment and its compatibility links are editable here.
    const sourceAttachments = attachments.filter(row => row.role !== null && editableAttachmentRoles.includes(row.role));
    const sourceLinks = links.filter(link => link.role !== "proof");
    if (i.fileId && (attachments.some(row => row.id === i.fileId && !sourceAttachments.includes(row))
      || links.some(link => link.id === i.fileId && link.role === "proof"))) {
      throw new StaffOperationError(409, "Proof and production output must be managed in their own workflow.");
    }
    const candidates=i.fileId?[...artwork.filter(a=>a.id===i.fileId).map(a=>a.file),...sourceAttachments.filter(a=>a.id===i.fileId).map(a=>a.fileRecordId),...sourceLinks.filter(l=>l.id===i.fileId).map(l=>l.file)]:[];
    if(candidates.length>1)throw new StaffOperationError(409,'Ambiguous artwork handle');
    const match=candidates[0];
    if(i.fileId && (!match || !(artwork.some(a=>a.file===match)||sourceLinks.some(l=>l.file===match)))) throw new StaffOperationError(404,'Scoped canonical artwork unavailable');
    const matchingAttachments = sourceAttachments.filter(row => row.fileRecordId === match);
    const matchingArtwork = artwork.filter(row => row.file === match);
    const pair = inboundSharedSource(matchingArtwork);
    const sharedAttachments = matchingFrontBackAttachments(matchingAttachments);
    const sharedInbound = pair && sharedAttachments
      ? { backArtworkId: pair.back.id, frontAttachmentId: sharedAttachments.front.id, backAttachmentId: sharedAttachments.back.id }
      : null;
    if (match && !sharedInbound && (matchingAttachments.length > 1 || matchingArtwork.length > 1)) {
      throw new StaffOperationError(409, "This file has conflicting artwork links. Reopen the order and review its artwork relationships before editing.");
    }
    const proofs=await r.select({id:lineItemProofVersions.id,file:lineItemProofVersions.proofFileId,status:lineItemProofVersions.status,updated:lineItemProofVersions.updatedAt}).from(lineItemProofVersions).where(and(eq(lineItemProofVersions.organizationId,org),eq(lineItemProofVersions.orderId,i.orderId),eq(lineItemProofVersions.lineItemId,i.lineItemId))).orderBy(lineItemProofVersions.id);
    const a = sharedInbound ? sharedAttachments!.front : matchingAttachments[0];
    const rel = pair && sharedInbound ? pair.front : matchingArtwork[0];
    const attachmentIds = matchingAttachments.map(row => row.id);
    const relationshipIds = matchingArtwork.map(row => row.id);
    const source=match?await r.select({id:fileRecords.id,state:fileRecords.lifecycleState,checksum:fileRecords.checksum,size:fileRecords.sizeBytes,updated:fileRecords.updatedAt}).from(fileRecords).where(and(eq(fileRecords.organizationId,org),eq(fileRecords.id,match))).limit(1):[];
    if(match && (!source.length || !['stored_hot','stored_warm','stored_cold'].includes(source[0].state)))throw new StaffOperationError(409,'Original unavailable');
    if(jobs.some(j=>['in_progress','paused'].includes(j.status))) throw new StaffOperationError(409,'Return active production work before editing artwork');
    const selectedLinks=sourceLinks.filter(l=>l.file===match);
    return {
      summary: "Update reviewed order line artwork",
      details: {
        ...i, fileRecordId: match, attachmentId: a?.id ?? null, relationshipId: rel?.id ?? null,
        artworkRole: rel?.role ?? null, attachmentIds, relationshipIds, sharedInbound,
        assetIds: Array.from(new Set(selectedLinks.map(link => link.id))),
        linkIds: selectedLinks.map(link => link.linkId),
        mirrorIds: workflow.filter(file => file.fileRecordId === match && file.sourceOrderAttachmentId
          && attachmentIds.includes(file.sourceOrderAttachmentId) && ["original", "reference"].includes(file.role)).map(file => file.id),
        proofSelected: proofs.some(proof => proof.file && attachmentIds.includes(proof.file)),
        finalSelected: workflow.some(file => file.role === "final" && (file.fileRecordId === match
          || (file.sourceOrderAttachmentId && attachmentIds.includes(file.sourceOrderAttachmentId)))),
      },
      revision: fingerprint([line,artwork,attachments,links,workflow,jobs,proofs,source]),
    };
  }
  const authorizeFile = async (a:StaffOperationActor,i:z.infer<typeof fileTarget>,tx?:StaffOperationTransaction)=>{await reviewFile(a,i,tx);};
  const editRoute = (operation:string) => async(req:any,res:any) => {
    if(!middleware.assertInternalUser(req,res)) return;
    try {const a=staffActorFromRequest(req);return res.json(await withOperationalEventScope(()=>db.transaction(tx=>registry.execute(operation,a,{...req.body,...req.params},tx))));}
    catch (error: any) {
      if (error instanceof OrderLineItemArtworkAssignmentError) return res.status(error.statusCode).json({ error: error.message, code: error.code });
      if (error instanceof StaffOperationError && error.status < 500) {
        const code = error.status === 409 ? "ORDER_ARTWORK_CONFLICT" : error.status === 404 ? "ORDER_ARTWORK_NOT_FOUND" : "ORDER_ARTWORK_EDIT_REJECTED";
        return res.status(error.status).json({ error: error.message, code });
      }
      return res.status(error.statusCode ?? 500).json({ error: "Artwork edit unavailable. Reopen the order before trying again.", code: "ORDER_ARTWORK_EDIT_FAILED" });
    }
  };
  registry.register(defineStaffProtected({...policy,id:'orderArtwork.side',version:'1',input:sideInput,transports:[{method:'PATCH',path:`${base}/:fileId/artwork-side`}],description:'Assign a side to a scoped artwork file.',effects:['Update artwork sides, line specifications and proof state'],authorize:authorizeFile,preview:reviewFile,execute:assignSide}));
  app.patch('/api/orders/:orderId/line-items/:lineItemId/files/:fileId/artwork-side',isAuthenticated,tenantContext,editRoute('orderArtwork.side'));
  const attachInput=target.extend({sourceId:id,source:z.enum(['order_attachment','current_document']),role:z.enum(['artwork','reference']).default('artwork')});
  async function attachmentSource(actor:StaffOperationActor,i:z.infer<typeof attachInput>,tx?:StaffOperationTransaction){
    const state=await reviewFile(actor,{orderId:i.orderId,lineItemId:i.lineItemId},tx),r=tx??db,org=actor.organizationId;
    let fileId:string|null;
    if(i.source==='current_document') {
      const {currentDocumentMetadata}=await import('../services/purchasing/currentDocumentOriginal');
      fileId=(await currentDocumentMetadata(actor,i.sourceId,tx)).file.id;
    } else {
      if(actor.sourceContext?.activeAttachmentIds.length)throw new StaffOperationError(409,'Select the current document');
      const q=r.select({file:orderAttachments.fileRecordId}).from(orderAttachments).where(and(eq(orderAttachments.orderId,i.orderId),eq(orderAttachments.id,i.sourceId))).limit(1);
      const [source]=await(tx?q.for('share'):q);fileId=source?.file??null;
    }
    if(!fileId)throw new StaffOperationError(404,'Canonical source unavailable');
    const q=r.select({file:fileRecords,placement:storagePlacements}).from(fileRecords).innerJoin(storagePlacements,and(eq(storagePlacements.fileRecordId,fileRecords.id),eq(storagePlacements.placementRole,'canonical'),eq(storagePlacements.placementState,'active'))).where(and(eq(fileRecords.id,fileId),eq(fileRecords.organizationId,org),inArray(fileRecords.lifecycleState,['stored_hot','stored_warm','stored_cold']))).limit(2);
    const rows=await(tx?q.for('share'):q);
    if(rows.length!==1||!(rows[0].placement.objectKey||rows[0].placement.localPathRef))throw new StaffOperationError(409,'Canonical source placement unavailable');
    const {file,placement}=rows[0];
    if(!/^[^:/\\?#\x00-\x1f]{1,255}$/.test(file.originalFilename))throw new StaffOperationError(409,'Invalid canonical filename');
    const [existing]=await r.select({id:orderAttachments.id}).from(orderAttachments).where(and(eq(orderAttachments.orderId,i.orderId),eq(orderAttachments.orderLineItemId,i.lineItemId),eq(orderAttachments.fileRecordId,file.id))).limit(1);
    if(existing)throw new StaffOperationError(409,'File already attached');
    const details={...i,fileRecordId:file.id,filename:file.originalFilename,sizeBytes:file.sizeBytes,mimeType:file.mimeType};
    return {file,placement,review:{summary:`Attach ${file.originalFilename} as ${i.role}`,details,revision:fingerprint([state.revision,file,placement,i])}};
  }
  registry.register(defineStaffProtected({...policy,id:'orderArtwork.attach',version:'1',input:attachInput,transports:[{method:'POST',path:base}],description:'Attach a scoped order original or current document to this order line.',effects:['Link the canonical source, create attachment and workflow provenance, sync proof state and schedule preview after commit'],preview:async(a,i,tx)=>(await attachmentSource(a,i,tx)).review,
    async execute(actor,i,tx){const {file,placement}=await attachmentSource(actor,i,tx),org=actor.organizationId;
      const [attachment]=await tx.insert(orderAttachments).values({orderId:i.orderId,orderLineItemId:i.lineItemId,fileRecordId:file.id,fileName:file.originalFilename,fileUrl:null,mimeType:file.mimeType,sizeBytes:file.sizeBytes,fileSize:file.sizeBytes,role:i.role,side:'na',uploadedByUserId:actor.userId,productionQuantity:defaultNewProductionArtworkAllocation(i.role)}).returning({id:orderAttachments.id});
      if(i.role==='artwork')await canonicalArtworkWriteService.attachSourceArtwork({tx,organizationId:org,orderId:i.orderId,lineItemId:i.lineItemId,fileRecordId:file.id,actorUserId:actor.userId,origin:'staff_upload'});
      const [asset]=await tx.insert(assets).values({organizationId:org,fileRecordId:file.id,fileName:file.originalFilename,mimeType:file.mimeType,sizeBytes:file.sizeBytes}).returning();
      await tx.insert(assetLinks).values({organizationId:org,parentType:'order_line_item',parentId:i.lineItemId,assetId:asset.id,role:i.role==='reference'?'reference':'primary'});
      await tx.insert(lineItemFiles).values({organizationId:org,orderId:i.orderId,lineItemId:i.lineItemId,role:i.role==='reference'?'reference':'original',status:'active',fileRecordId:file.id,sourceOrderAttachmentId:attachment.id,createdByUserId:actor.userId,storagePath:placement.objectKey||placement.localPathRef!,storageKey:placement.objectKey,storageBucket:placement.bucket,originalFilename:file.originalFilename,mimeType:file.mimeType,sizeBytes:file.sizeBytes});
      await tx.insert(orderAuditLog).values({orderId:i.orderId,orderLineItemId:i.lineItemId,userId:actor.userId,actionType:'file_attached',metadata:{source:i.source,sourceId:i.sourceId,fileRecordId:file.id,attachmentId:attachment.id}});
      await autoSyncCanonicalProofForLineItem(tx,{organizationId:org,lineItemId:i.lineItemId,actorUserId:actor.userId,reason:'artwork_saved'});
      afterOperationalCommit(async()=>{const {triggerAssetPreviewGeneration}=await import('../workers/assetPreviewWorker');triggerAssetPreviewGeneration(asset,'order-line-item-file');});
      return {success:true,attachmentId:attachment.id,fileRecordId:file.id};}
  }));
  app.post('/api/orders/:orderId/line-items/:lineItemId/files',isAuthenticated,tenantContext,editRoute('orderArtwork.attach'));

  async function removal(a:StaffOperationActor,i:z.infer<typeof fileTarget>,tx?:StaffOperationTransaction){const review=await reviewFile(a,i,tx);const d=review.details;
    if(!d.fileRecordId||d.finalSelected||d.proofSelected||(d.artworkRole&&d.artworkRole!=='customer_source'))throw new StaffOperationError(409,'Selected workflow artwork cannot be removed');
    const cleanup=await reviewRemovalCleanup(a.organizationId,d.fileRecordId,d.linkIds,tx);
    return {cleanup,review:{summary:'Remove the order line artwork and synchronize its proof. After commit, delete the original and previews only if no live references remain.',details:{...d,cleanupAssetIds:cleanup.assetIds,derivativeIds:cleanup.derivativeIds,variantIds:cleanup.variantIds},revision:fingerprint([review.revision,cleanup.revision])}};}
  registry.register(defineStaffProtected({...policy,authorizeReceipt,id:'orderArtwork.remove',version:'2',input:fileTarget,transports:[{method:'DELETE',path:`${base}/:fileId`}],description:'Remove the reviewed artwork relationship and conditionally clean up its stored files.',effects:['Unlink the attachment and asset links, retire the customer source and exact workflow mirrors, clear side intent and synchronize proof state','After commit, recheck storage references. Preserve shared files; retire derivative and orphan asset metadata only after confirmed deletion.'],preview:async(a,i,tx)=>(await removal(a,i,tx)).review,
    async execute(actor,i,tx){const {review:{details:d},cleanup}=await removal(actor,i,tx),org=actor.organizationId;
      if(d.mirrorIds.length) await tx.update(lineItemFiles).set({status:'retired'}).where(and(eq(lineItemFiles.organizationId,org),inArray(lineItemFiles.id,d.mirrorIds)));
      if(d.attachmentIds.length) await tx.delete(orderAttachments).where(and(inArray(orderAttachments.id,d.attachmentIds),eq(orderAttachments.orderId,i.orderId),eq(orderAttachments.orderLineItemId,i.lineItemId)));
      if(d.linkIds.length)await tx.delete(assetLinks).where(and(eq(assetLinks.organizationId,org),eq(assetLinks.parentType,'order_line_item'),eq(assetLinks.parentId,i.lineItemId),inArray(assetLinks.id,d.linkIds)));
      await retireCurrentCustomerSourceArtworkForFileRecord({tx,organizationId:org,orderId:i.orderId,lineItemId:i.lineItemId,fileRecordId:d.fileRecordId,actorUserId:actor.userId});
      const previousUpdatedAt = await clearRemovedArtworkSideIntent({...i,fileIds:[i.fileId,d.fileRecordId,...d.relationshipIds,...d.attachmentIds]},tx);
      await autoSyncCanonicalProofForLineItem(tx,{organizationId:org,lineItemId:i.lineItemId,actorUserId:actor.userId,reason:'artwork_deleted'});
      await tx.insert(orderAuditLog).values({orderId:i.orderId,orderLineItemId:i.lineItemId,userId:actor.userId,actionType:'file_removed',metadata:d});
      afterOperationalCommit(cleanup.afterCommit);
      return {success:true,fileRecordId:d.fileRecordId,savedLine:await savedArtworkLine(tx,i,previousUpdatedAt)};}
  }));
  app.delete('/api/orders/:orderId/line-items/:lineItemId/files/:fileId',isAuthenticated,tenantContext,editRoute('orderArtwork.remove'));
  async function assignSide(actor:StaffOperationActor,{orderId,lineItemId,fileId,side}:z.infer<typeof sideInput>,tx:StaffOperationTransaction) {
      const organizationId=actor.organizationId;
      const { details } = await reviewFile(actor, { orderId, lineItemId, fileId }, tx);
      const shared = details.sharedInbound;
      if (details.proofSelected || details.finalSelected || (details.artworkRole && details.artworkRole !== "customer_source")) {
        throw new StaffOperationError(409, "Selected workflow artwork cannot be reassigned.");
      }
      if (shared) {
        if (details.mirrorIds.length) {
          throw new StaffOperationError(409, "This shared artwork is in use by a proof or production workflow. Return that work before changing its sides.");
        }
        // A new explicit side selection replaces the legacy split selection.
        // Preserve the source and its inbound provenance under the surviving link.
        await tx.update(inboundOrderFiles).set({ createdOrderAttachmentId: shared.frontAttachmentId }).where(and(
          eq(inboundOrderFiles.organizationId, organizationId), eq(inboundOrderFiles.fileRecordId, details.fileRecordId!),
          eq(inboundOrderFiles.createdOrderAttachmentId, shared.backAttachmentId),
        ));
        await tx.delete(orderAttachments).where(and(eq(orderAttachments.orderId, orderId),
          eq(orderAttachments.orderLineItemId, lineItemId), eq(orderAttachments.id, shared.backAttachmentId)));
        await tx.update(lineItemArtwork).set({ status: "superseded", supersededAt: new Date(), supersededByUserId: actor.userId })
          .where(and(eq(lineItemArtwork.organizationId, organizationId), eq(lineItemArtwork.id, shared.backArtworkId)));
      }
        const assigned = await assignOrderLineItemArtworkSide({
        organizationId,
        orderId,
        lineItemId,
        fileId: details.attachmentId ?? fileId,
        side,
        store: {
          findOrder: async (scopedOrganizationId, scopedOrderId) => {
            const [row] = await tx
              .select({ id: orders.id })
              .from(orders)
              .where(and(eq(orders.id, scopedOrderId), eq(orders.organizationId, scopedOrganizationId)))
              .limit(1);
            return row ?? null;
          },
          findLineItem: async (scopedOrderId, scopedLineItemId) => {
            const [row] = await tx
              .select({ id: orderLineItems.id })
              .from(orderLineItems)
              .where(and(eq(orderLineItems.id, scopedLineItemId), eq(orderLineItems.orderId, scopedOrderId)))
              .limit(1);
            return row ?? null;
          },
          findAttachment: async (scopedOrderId, scopedLineItemId, scopedFileId) => {
            const [row] = await tx
              .select()
              .from(orderAttachments)
              .where(and(
                eq(orderAttachments.id, scopedFileId),
                eq(orderAttachments.orderId, scopedOrderId),
                eq(orderAttachments.orderLineItemId, scopedLineItemId),
              ))
              .limit(1);
            if (row) return row;

            const [canonicalArtwork] = await tx
              .select({ fileRecordId: lineItemArtwork.fileRecordId })
              .from(lineItemArtwork)
              .where(and(
                eq(lineItemArtwork.id, scopedFileId),
                eq(lineItemArtwork.organizationId, organizationId),
                eq(lineItemArtwork.orderId, scopedOrderId),
                eq(lineItemArtwork.lineItemId, scopedLineItemId),
                eq(lineItemArtwork.status, "current"),
              ))
              .limit(1);
            if (canonicalArtwork) {
              const [materialized] = await tx.insert(orderAttachments).values({
                orderId: scopedOrderId,
                orderLineItemId: scopedLineItemId,
                fileRecordId: canonicalArtwork.fileRecordId,
                uploadedByUserId: actor.userId,
                uploadedByName: actor.email,
                fileName: "Artwork",
                fileUrl: null,
                fileSize: null,
                sizeBytes: null,
                mimeType: null,
                role: "artwork",
                side: "na",
                isPrimary: false,
                storageProvider: null,
                productionQuantity: defaultNewProductionArtworkAllocation("artwork"),
                productionGroupId: null,
              }).returning();
              return materialized ?? null;
            }

            // Newer line-item uploads are canonical assets. Materialize the
            // order_attachment link on first side assignment because that is
            // where Front/Back/Both metadata is persisted and consumed.
            const [assetRow] = await tx
              .select({
                id: assets.id,
                fileRecordId: assets.fileRecordId,
                fileKey: assets.fileKey,
                fileName: assets.fileName,
                mimeType: assets.mimeType,
                sizeBytes: assets.sizeBytes,
              })
              .from(assets)
              .innerJoin(assetLinks, and(
                eq(assetLinks.assetId, assets.id),
                eq(assetLinks.organizationId, organizationId),
                eq(assetLinks.parentType, "order_line_item"),
                eq(assetLinks.parentId, scopedLineItemId),
              ))
              .where(and(eq(assets.id, scopedFileId), eq(assets.organizationId, organizationId)))
              .limit(1);
            if (!assetRow) {
              // Prepress originals use line_item_files rather than assets. The
              // same endpoint accepts that stable file ID and materializes the
              // canonical order_attachment side metadata on first assignment.
              const [prepressFile] = await tx
                .select()
                .from(lineItemFiles)
                .where(and(
                  eq(lineItemFiles.id, scopedFileId),
                  eq(lineItemFiles.organizationId, organizationId),
                  eq(lineItemFiles.orderId, scopedOrderId),
                  eq(lineItemFiles.lineItemId, scopedLineItemId),
                  eq(lineItemFiles.role, "original"),
                  eq(lineItemFiles.status, "active"),
                ))
                .limit(1);
              if (!prepressFile) return null;

              if (prepressFile.fileRecordId) {
                const [existingLink] = await tx
                  .select()
                  .from(orderAttachments)
                  .where(and(
                    eq(orderAttachments.orderId, scopedOrderId),
                    eq(orderAttachments.orderLineItemId, scopedLineItemId),
                    eq(orderAttachments.fileRecordId, prepressFile.fileRecordId),
                  ))
                  .limit(1);
                if (existingLink) return existingLink;
              }

              const [materialized] = await tx
                .insert(orderAttachments)
                .values({
                  orderId: scopedOrderId,
                  orderLineItemId: scopedLineItemId,
                  fileRecordId: prepressFile.fileRecordId,
                  uploadedByUserId: prepressFile.createdByUserId,
                  fileName: prepressFile.originalFilename,
                  fileUrl: prepressFile.storageKey || prepressFile.storagePath,
                  fileSize: prepressFile.sizeBytes,
                  sizeBytes: prepressFile.sizeBytes,
                  mimeType: prepressFile.mimeType,
                  role: "artwork",
                  side: "na",
                  isPrimary: false,
                  storageProvider: null,
                  productionQuantity: defaultNewProductionArtworkAllocation("artwork"),
                  productionGroupId: null,
                })
                .returning();
              return materialized ?? null;
            }

            if (assetRow.fileRecordId) {
              const [existingLink] = await tx
                .select()
                .from(orderAttachments)
                .where(and(
                  eq(orderAttachments.orderId, scopedOrderId),
                  eq(orderAttachments.orderLineItemId, scopedLineItemId),
                  eq(orderAttachments.fileRecordId, assetRow.fileRecordId),
                ))
                .limit(1);
              if (existingLink) return existingLink;
            }

            const [materialized] = await tx
              .insert(orderAttachments)
              .values({
                orderId: scopedOrderId,
                orderLineItemId: scopedLineItemId,
                fileRecordId: assetRow.fileRecordId,
                uploadedByUserId: actor.userId,
                uploadedByName: actor.email,
                fileName: assetRow.fileName,
                fileUrl: assetRow.fileKey,
                fileSize: assetRow.sizeBytes,
                sizeBytes: assetRow.sizeBytes,
                mimeType: assetRow.mimeType,
                role: "artwork",
                side: "na",
                isPrimary: false,
                storageProvider: null,
                productionQuantity: defaultNewProductionArtworkAllocation("artwork"),
                productionGroupId: null,
              })
              .returning();
            return materialized ?? null;
          },
          clearConflictingSides: async ({ orderId: scopedOrderId, lineItemId: scopedLineItemId, exceptFileId, sides }) => {
            await tx
              .update(orderAttachments)
              .set({ side: "na", updatedAt: new Date() })
              .where(and(
                eq(orderAttachments.orderId, scopedOrderId),
                eq(orderAttachments.orderLineItemId, scopedLineItemId),
                ne(orderAttachments.id, exceptFileId),
                inArray(orderAttachments.role, editableAttachmentRoles),
                inArray(orderAttachments.side, sides),
              ));
          },
          updateAttachmentMetadata: async (scopedFileId, patch) => {
            const [row] = await tx
              .update(orderAttachments)
              .set({ ...patch, updatedAt: new Date() })
              .where(and(
                eq(orderAttachments.id, scopedFileId),
                eq(orderAttachments.orderId, orderId),
                eq(orderAttachments.orderLineItemId, lineItemId),
              ))
              .returning();
            return row ?? null;
          },
          },
        });

        const [lineItem] = await tx
          .select({ specsJson: orderLineItems.specsJson, updatedAt: orderLineItems.updatedAt })
          .from(orderLineItems)
          .where(and(eq(orderLineItems.id, lineItemId), eq(orderLineItems.orderId, orderId)))
          .limit(1);
        if (lineItem && assigned.fileRecordId) {
          const [canonicalArtwork] = await tx
            .select({ id: lineItemArtwork.id })
            .from(lineItemArtwork)
            .where(and(
              eq(lineItemArtwork.organizationId, organizationId),
              eq(lineItemArtwork.orderId, orderId),
              eq(lineItemArtwork.lineItemId, lineItemId),
              eq(lineItemArtwork.fileRecordId, assigned.fileRecordId),
              eq(lineItemArtwork.status, "current"),
            ))
            .limit(1);
          if (canonicalArtwork) {
            const conflictingSides: Array<"front" | "back" | "both"> = side === "both"
              ? ["front", "back", "both"]
              : [side, "both"];
            await tx.update(lineItemArtwork)
              .set({ side: "unknown" })
              .where(and(
                eq(lineItemArtwork.organizationId, organizationId),
                eq(lineItemArtwork.orderId, orderId),
                eq(lineItemArtwork.lineItemId, lineItemId),
                eq(lineItemArtwork.status, "current"),
                ne(lineItemArtwork.id, canonicalArtwork.id),
                eq(lineItemArtwork.role, "customer_source"),
                inArray(lineItemArtwork.side, conflictingSides),
              ));
            await tx.update(lineItemArtwork)
              .set({ side })
              .where(and(eq(lineItemArtwork.id, canonicalArtwork.id), eq(lineItemArtwork.organizationId, organizationId)));
          }
        }
        if (lineItem) {
          await tx
            .update(orderLineItems)
            .set({
              specsJson: applyArtworkSideAssignmentToSpecs({
                specsJson: lineItem.specsJson,
                fileId: assigned.id,
                fileRecordId: assigned.fileRecordId,
                side,
              }),
              updatedAt: new Date(),
            })
            .where(and(eq(orderLineItems.id, lineItemId), eq(orderLineItems.orderId, orderId)));
        }
        const userId=actor.userId;
        await tx.insert(orderAuditLog).values({
          orderId,
          orderLineItemId: lineItemId,
          userId,
          userName: actor.email,
          actionType: "file_updated",
          fromStatus: null,
          toStatus: null,
          note: `Artwork assigned to ${side}`,
          metadata: { fileId, lineItemId, side },
        });
          await autoSyncCanonicalProofForLineItem(tx, {
            organizationId,
            lineItemId,
            actorUserId: userId,
            reason: "artwork_saved",
          });
        return {success:true,data:{id:assigned.id,fileRecordId:assigned.fileRecordId,side},
          savedLine:await savedArtworkLine(tx,{orderId,lineItemId},lineItem?.updatedAt ?? null)};
  }

  // An Artwork Set is one finished output. Its quantity is deliberately
  // repeated on each member file for legacy projections, while the shared
  // allocation validator counts the set once.
  const setTarget = target.extend({productionQuantity:z.number().int().positive()});
  const groupTarget = setTarget.extend({productionGroupId:z.string().trim().min(1).max(200)});
  const membersTarget = setTarget.extend({artworkIds:z.array(id).min(2).max(200)});
  async function setPreview(a:StaffOperationActor,i:z.infer<typeof setTarget> & {artworkIds?:string[];productionGroupId?:string},tx?:StaffOperationTransaction){
    const store=tx??db;
    const lineQuery=store.select({id:orderLineItems.id}).from(orderLineItems).innerJoin(orders,and(eq(orders.id,orderLineItems.orderId),eq(orders.organizationId,a.organizationId))).where(and(eq(orderLineItems.orderId,i.orderId),eq(orderLineItems.id,i.lineItemId))).limit(1);
    if(!(await(tx?lineQuery.for('update'):lineQuery)).length)throw new StaffOperationError(404,'Order line not found');
    const q=store.select().from(lineItemArtwork).where(and(eq(lineItemArtwork.organizationId,a.organizationId),eq(lineItemArtwork.orderId,i.orderId),eq(lineItemArtwork.lineItemId,i.lineItemId),eq(lineItemArtwork.status,'current'))).orderBy(lineItemArtwork.id);
    const rows=await(tx?q.for('update'):q);
    const artworkIds=i.artworkIds??rows.filter(r=>r.allocationGroupId===i.productionGroupId).map(r=>r.id);
    if(!artworkIds.length || (i.artworkIds && new Set(artworkIds).size!==artworkIds.length))throw new StaffOperationError(409,'Missing or duplicate artwork set members');
    const members=await resolveArtworkSetMembers(store,{...i,organizationId:a.organizationId,artworkIds});
    const canonicalIds=members.canonicalMembers.map(r=>r.id).sort();
    const recordIds=members.canonicalMembers.map(r=>r.fileRecordId);
    const mirrorsQuery=store.select({id:orderAttachments.id,quantity:orderAttachments.productionQuantity,group:orderAttachments.productionGroupId}).from(orderAttachments).where(and(eq(orderAttachments.orderId,i.orderId),eq(orderAttachments.orderLineItemId,i.lineItemId),inArray(orderAttachments.fileRecordId,recordIds))).orderBy(orderAttachments.id);
    const mirrors=await(tx?mirrorsQuery.for('update'):mirrorsQuery);
    const finalQuery=store.select({id:lineItemFiles.id,source:lineItemFiles.sourceOrderAttachmentId,quantity:lineItemFiles.productionQuantity,group:lineItemFiles.productionGroupId}).from(lineItemFiles).where(and(eq(lineItemFiles.organizationId,a.organizationId),eq(lineItemFiles.orderId,i.orderId),eq(lineItemFiles.lineItemId,i.lineItemId),eq(lineItemFiles.role,'final'),eq(lineItemFiles.status,'active'))).orderBy(lineItemFiles.id);
    const finals=await(tx?finalQuery.for('update'):finalQuery);
    const compatibilityIds=new Set(members.compatibilityRows.map((r:{id:string})=>r.id));
    const details={...i,artworkIds,canonicalIds,mirrorIds:mirrors.map(r=>r.id),finalIds:finals.filter(r=>r.source&&compatibilityIds.has(r.source)).map(r=>r.id),previous:rows.filter(r=>canonicalIds.includes(r.id)).map(r=>({id:r.id,quantity:r.allocationQuantity,group:r.allocationGroupId}))};
    return {summary:`Set ${artworkIds.length} artwork members to ${i.productionQuantity} finished pieces`,details,revision:fingerprint([details,rows,members.lineItem,mirrors,finals])};
  }
  const createSet=defineStaffProtected({...policy,id:'orderArtwork.createSet',version:'1',input:membersTarget,authorize:authorizeReceipt,description:'Group selected production artwork as one finished output.',transports:[{method:'POST',path:'/api/orders/:orderId/line-items/:lineItemId/artwork-sets'}],effects:['Assign reviewed production artwork, its attachment mirrors and mapped finals to one set'],preview:setPreview,execute:(a,i,tx)=>createArtworkSet({...i,organizationId:a.organizationId,userId:a.userId,userName:a.email},tx)});
  const updateSet=defineStaffProtected({...policy,id:'orderArtwork.updateSetQuantity',version:'1',input:groupTarget,authorize:authorizeReceipt,description:'Change the finished-piece quantity of a selected artwork set.',transports:[{method:'PATCH',path:'/api/orders/:orderId/line-items/:lineItemId/artwork-sets/:productionGroupId'}],effects:['Update allocation of all reviewed members and mapped final artwork'],preview:setPreview,execute:(a,i,tx)=>updateArtworkSetQuantity({...i,organizationId:a.organizationId,userId:a.userId,userName:a.email},tx)});
  registry.register(createSet);
  registry.register(updateSet);
  app.post("/api/orders/:orderId/line-items/:lineItemId/artwork-sets", isAuthenticated, tenantContext, async (req: any, res) => {
    const organizationId = getRequestOrganizationId(req);
    if (!organizationId) return res.status(500).json({ error: "Missing organization context" });
    const artworkIds = Array.isArray(req.body?.artworkIds) ? req.body.artworkIds.map(String) : [];
    try {
      const actor=staffActorFromRequest(req);
      const result=await db.transaction(tx=>registry.execute(createSet.id,actor,{...req.params,artworkIds,productionQuantity:Number(req.body?.productionQuantity)},tx)) as Awaited<ReturnType<typeof createArtworkSet>>;
      return res.status(201).json({ success: true, data: result, allocation: result.allocation });
    } catch (error: any) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({error:error.message});
      if (error instanceof ArtworkSetOperationError) {
        return res.status(error.statusCode).json({ error: error.message, code: error.code });
      }
      console.error("[OrderLineItemFiles:ARTWORK_SET_CREATE] Failed", { orderId: req.params.orderId, lineItemId: req.params.lineItemId, message: error?.message });
      return res.status(500).json({ error: "Failed to create Artwork Set", code: "ARTWORK_SET_CREATE_FAILED" });
    }
  });

  app.patch("/api/orders/:orderId/line-items/:lineItemId/artwork-sets/:productionGroupId", isAuthenticated, tenantContext, async (req: any, res) => {
    const organizationId = getRequestOrganizationId(req);
    if (!organizationId) return res.status(500).json({ error: "Missing organization context" });
    try {
      const actor=staffActorFromRequest(req);
      const result=await db.transaction(tx=>registry.execute(updateSet.id,actor,{...req.params,productionQuantity:Number(req.body?.productionQuantity)},tx)) as Awaited<ReturnType<typeof updateArtworkSetQuantity>>;
      return res.json({ success: true, data: result, allocation: result.allocation });
    } catch (error: any) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({error:error.message});
      if (error instanceof ArtworkSetOperationError) {
        return res.status(error.statusCode).json({ error: error.message, code: error.code });
      }
      console.error("[OrderLineItemFiles:ARTWORK_SET_UPDATE] Failed", { orderId: req.params.orderId, lineItemId: req.params.lineItemId, message: error?.message });
      return res.status(500).json({ error: "Failed to update Artwork Set", code: "ARTWORK_SET_UPDATE_FAILED" });
    }
  });

  // Customer artwork remains a separate relationship, but a promoted final
  // file records its source attachment. Keep that canonical production row in
  // sync whenever the mapping is unambiguous.
  registry.register(defineStaffProtected({...policy,id:'orderArtwork.allocation',version:'1',input:allocationInput,transports:[{method:'PATCH',path:`${base}/:fileId/artwork-allocation`}],description:'Change the role and production allocation for reviewed order line artwork.',effects:['Update role, quantity, group and mapped production files'],authorize:authorizeFile,preview:reviewFile,execute:allocate}));
  app.patch('/api/orders/:orderId/line-items/:lineItemId/files/:fileId/artwork-allocation',isAuthenticated,tenantContext,editRoute('orderArtwork.allocation'));
  async function allocate(actor:StaffOperationActor,{orderId,lineItemId,fileId,role,productionQuantity,productionGroupId}:z.infer<typeof allocationInput>,tx:StaffOperationTransaction) {
        const organizationId=actor.organizationId;
        const [lineItem] = await tx.select({ id: orderLineItems.id, quantity: orderLineItems.quantity })
          .from(orderLineItems)
          .innerJoin(orders, eq(orders.id, orderLineItems.orderId))
          .where(and(eq(orderLineItems.id, lineItemId), eq(orderLineItems.orderId, orderId), eq(orders.organizationId, organizationId)))
          .limit(1);
        if (!lineItem) throw Object.assign(new Error("Line item not found"), { statusCode: 404 });
        const { details } = await reviewFile(actor, { orderId, lineItemId, fileId }, tx);

        let [attachment] = await tx.select().from(orderAttachments).where(and(
          eq(orderAttachments.id, details.attachmentId ?? fileId), eq(orderAttachments.orderId, orderId), eq(orderAttachments.orderLineItemId, lineItemId),
        )).limit(1);
        if (!attachment) {
          const [canonicalArtwork] = await tx.select({ fileRecordId: lineItemArtwork.fileRecordId })
            .from(lineItemArtwork)
            .where(and(
              eq(lineItemArtwork.id, fileId),
              eq(lineItemArtwork.organizationId, organizationId),
              eq(lineItemArtwork.orderId, orderId),
              eq(lineItemArtwork.lineItemId, lineItemId),
              eq(lineItemArtwork.status, "current"),
            ))
            .limit(1);
          if (canonicalArtwork) {
            [attachment] = await tx.insert(orderAttachments).values({
              orderId, orderLineItemId: lineItemId, fileRecordId: canonicalArtwork.fileRecordId,
              uploadedByUserId: actor.userId, uploadedByName: actor.email,
              fileName: "Artwork", fileUrl: null, fileSize: null, sizeBytes: null,
              mimeType: null, role: "artwork", side: "na", isPrimary: false,
              productionQuantity: defaultNewProductionArtworkAllocation("artwork"), productionGroupId: null,
            }).returning();
          }
        }
        if (!attachment) {
          const [asset] = await tx.select({ fileRecordId: assets.fileRecordId, fileName: assets.fileName, fileKey: assets.fileKey, mimeType: assets.mimeType, sizeBytes: assets.sizeBytes })
            .from(assets).innerJoin(assetLinks, and(eq(assetLinks.assetId, assets.id), eq(assetLinks.organizationId, organizationId), eq(assetLinks.parentType, "order_line_item"), eq(assetLinks.parentId, lineItemId)))
            .where(and(eq(assets.id, fileId), eq(assets.organizationId, organizationId))).limit(1);
          if (!asset) throw Object.assign(new Error("Artwork file is not attached to this line item"), { statusCode: 404 });
          if (asset.fileRecordId) {
            [attachment] = await tx.select().from(orderAttachments).where(and(
              eq(orderAttachments.orderId, orderId), eq(orderAttachments.orderLineItemId, lineItemId),
              eq(orderAttachments.fileRecordId, asset.fileRecordId),
            )).limit(1);
          }
          if (!attachment) [attachment] = await tx.insert(orderAttachments).values({
            orderId, orderLineItemId: lineItemId, fileRecordId: asset.fileRecordId ?? null,
            uploadedByUserId: actor.userId, uploadedByName: actor.email,
            fileName: asset.fileName, fileUrl: asset.fileKey ?? null, fileSize: asset.sizeBytes ?? null, sizeBytes: asset.sizeBytes ?? null,
            mimeType: asset.mimeType ?? null, role: "reference", side: "na", isPrimary: false,
            productionQuantity: null, productionGroupId: null,
          }).returning();
        }
        if (role === "reference" && attachment.role !== "reference") {
          const [selectedFinal] = await tx.select({ id: lineItemFiles.id }).from(lineItemFiles).where(and(
            eq(lineItemFiles.organizationId, organizationId), eq(lineItemFiles.orderId, orderId),
            eq(lineItemFiles.lineItemId, lineItemId), eq(lineItemFiles.role, "final"),
            eq(lineItemFiles.status, "active"), inArray(lineItemFiles.sourceOrderAttachmentId, details.attachmentIds.length ? details.attachmentIds : [attachment.id]),
          )).limit(1);
          const [activeJob] = await tx.select({ id: productionJobs.id }).from(productionJobs).where(and(
            eq(productionJobs.organizationId, organizationId), eq(productionJobs.orderId, orderId),
            eq(productionJobs.lineItemId, lineItemId),
            inArray(productionJobs.status, ["in_progress", "paused"]),
          )).limit(1);
          if (selectedFinal || activeJob) throw Object.assign(new Error("This artwork is selected for active production. Reassign or return the production work before marking it Reference."), { statusCode: 409 });
        }
        if (role === "artwork" && attachment.fileRecordId) {
          const [currentArtwork] = await tx.select({ id: lineItemArtwork.id }).from(lineItemArtwork).where(and(
            eq(lineItemArtwork.organizationId, organizationId), eq(lineItemArtwork.orderId, orderId),
            eq(lineItemArtwork.lineItemId, lineItemId), eq(lineItemArtwork.fileRecordId, attachment.fileRecordId),
            eq(lineItemArtwork.status, "current"),
          )).limit(1);
          if (!currentArtwork) await canonicalArtworkWriteService.attachSourceArtwork({
            tx, organizationId, orderId, lineItemId, fileRecordId: attachment.fileRecordId,
            side: attachment.side, actorUserId: actor.userId, origin: "staff_upload",
          });
        }
        const allocationAttachmentIds = details.sharedInbound ? details.attachmentIds : [attachment.id];
        const updatedAttachments = await tx.update(orderAttachments).set({
          role,
          productionQuantity: role === "artwork" ? productionQuantity : null,
          productionGroupId: role === "artwork" ? productionGroupId : null,
          updatedAt: new Date(),
        }).where(inArray(orderAttachments.id, allocationAttachmentIds)).returning();
        const updated = updatedAttachments.find(row => row.id === attachment.id)!;
        if (updated.fileRecordId) {
          const linkedAssetIds = await tx.select({ id: assets.id }).from(assets)
            .innerJoin(assetLinks, and(eq(assetLinks.assetId, assets.id), eq(assetLinks.organizationId, organizationId),
              eq(assetLinks.parentType, "order_line_item"), eq(assetLinks.parentId, lineItemId)))
            .where(and(eq(assets.organizationId, organizationId), eq(assets.fileRecordId, updated.fileRecordId)));
          if (linkedAssetIds.length) await tx.update(assetLinks).set({ role: role === "reference" ? "reference" : "other" }).where(and(
            eq(assetLinks.organizationId, organizationId), eq(assetLinks.parentType, "order_line_item"),
            eq(assetLinks.parentId, lineItemId), inArray(assetLinks.assetId, linkedAssetIds.map((asset) => asset.id)),
          ));
        }
        if (updated?.fileRecordId) {
          await tx.update(lineItemArtwork).set({
            allocationQuantity: role === "artwork" ? productionQuantity : null,
            allocationGroupId: role === "artwork" ? productionGroupId : null,
          }).where(and(
            eq(lineItemArtwork.organizationId, organizationId),
            eq(lineItemArtwork.orderId, orderId),
            eq(lineItemArtwork.lineItemId, lineItemId),
            eq(lineItemArtwork.fileRecordId, updated.fileRecordId),
            eq(lineItemArtwork.status, "current"),
          ));
        }
        const members = await tx.select({ id: orderAttachments.id, role: orderAttachments.role, side: orderAttachments.side, productionQuantity: orderAttachments.productionQuantity, productionGroupId: orderAttachments.productionGroupId })
          .from(orderAttachments).where(and(eq(orderAttachments.orderId, orderId), eq(orderAttachments.orderLineItemId, lineItemId)));
        const mappedFinalCandidates = role === "artwork"
          ? await tx.select({ id: lineItemFiles.id, productionGroupId: lineItemFiles.productionGroupId }).from(lineItemFiles).where(and(
              eq(lineItemFiles.organizationId, organizationId),
              eq(lineItemFiles.orderId, orderId),
              eq(lineItemFiles.lineItemId, lineItemId),
              eq(lineItemFiles.role, "final"),
              eq(lineItemFiles.status, "active"),
              inArray(lineItemFiles.sourceOrderAttachmentId, allocationAttachmentIds),
            ))
          : [];
        const mappedFinalGroupIds = new Set(mappedFinalCandidates.map((file) => file.productionGroupId?.trim() || ""));
        const mappedFinals = mappedFinalCandidates.length <= 1 || (mappedFinalGroupIds.size === 1 && !mappedFinalGroupIds.has(""))
          ? mappedFinalCandidates
          : [];
        if (mappedFinals.length > 0) {
          await tx.update(lineItemFiles).set({
            productionQuantity,
            productionGroupId,
          }).where(and(
            eq(lineItemFiles.organizationId, organizationId),
            inArray(lineItemFiles.id, mappedFinals.map((file) => file.id)),
          ));
        }
        const canonicalMembers = mappedFinals.length > 0
          ? await tx.select({ id: lineItemFiles.id, role: lineItemFiles.role, side: lineItemFiles.sourceArtworkSide, productionQuantity: lineItemFiles.productionQuantity, productionGroupId: lineItemFiles.productionGroupId })
              .from(lineItemFiles).where(and(
                eq(lineItemFiles.organizationId, organizationId),
                eq(lineItemFiles.lineItemId, lineItemId),
                eq(lineItemFiles.role, "final"),
                eq(lineItemFiles.status, "active"),
              ))
          : [];
        const result = {
          updated: {id:updated.id,fileRecordId:updated.fileRecordId,productionQuantity:updated.productionQuantity,productionGroupId:updated.productionGroupId,role},
          status: buildArtworkAllocationStatus({
            lineQuantity: lineItem.quantity,
            members: canonicalMembers.length > 0 ? canonicalMembers : details.sharedInbound
              ? members.filter(member => member.id !== details.sharedInbound!.backAttachmentId).map(member =>
                member.id === details.sharedInbound!.frontAttachmentId ? { ...member, side: "both" as const } : member)
              : members,
          }),
          canonicalFinalArtwork: {
            updated: mappedFinals.length > 0,
            finalFileIds: mappedFinals.map((file) => file.id),
          },
        };
      await tx.insert(orderAuditLog).values({
        orderId, orderLineItemId: lineItemId, userId: actor.userId, userName: actor.email,
        actionType: "artwork_allocation_updated", fromStatus: null, toStatus: null,
        note: role === "reference" ? "Artwork marked reference-only" : `Production allocation set to ${productionQuantity ?? "unallocated"}`,
        metadata: { attachmentId: result.updated.id, productionQuantity: result.updated.productionQuantity, productionGroupId: result.updated.productionGroupId, role, canonicalFinalFileIds: result.canonicalFinalArtwork.finalFileIds },
      });
      return { success: true, data: result.updated, allocation: result.status, canonicalFinalArtwork: result.canonicalFinalArtwork };
  }
}
