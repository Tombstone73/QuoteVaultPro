import { withOperationalEventScope } from '../services/operationalDependencyEvents';
import { getPrintAgentRecoveryIntervalSeconds, printAgentPresenceEnabled, registerPrintAgentPresence, reportPrintAgentPresence, usesVolatilePrintPresence } from '../services/printAgentPresence';
import { readProductionTicketPrintContext } from "../services/productionTicketDirectPrint";
import { verifiedPrintQueue, savedUpsLabel, printPayload } from '../services/reviewedDirectPrint';
import crypto from "crypto";
import { bridgeConnectionSchema } from "@shared/printBridgeConnection";
import { FulfillmentHttpError } from "../services/fulfillment/types";
import { renderUpsLabelImage } from "../services/ups/upsLabelRendering";
import path from "path";
import fs from "fs";
import archiver from "archiver";
import * as bridge from '../operations/localBridgeAdmin';
import { existingTenantContext } from '../tenantContext';
import { staffOperationsFor, staffActorFromRequest, StaffOperationError } from '../operations';
import type { Express, Request, RequestHandler } from "express";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db";
import { ObjectStorageService } from "../objectStorage";
import { auditLogs, directPrintJobs, localBridgeAgents, localFileCopyJobs, localFileDestinations, lineItemFiles, orders, printerProfiles, productionRuns } from "@shared/schema";
import { getOrderTravelerSource } from "../services/orderTravelerSourceService";
import { buildClaimedTravelerWebUrl, getCanonicalTravelerWebOrigin } from "../lib/directTravelerPrintUrl";
import { getPublicWebOrigin } from "../lib/appRuntimeConfig";
import { getPrintAgentRealtimeConfiguration } from "../services/printAgentWake";
import { observePrintAgentWake } from "../services/printAgentWakeDelivery";
import { isNumericAgentVersion, supportedAgentDocumentTypes, supportsMultiQueueAgent, supportsProfileTestAgent, supportsQuickNoteAgent, supportsShippingDocumentAgent, supportsUpsLabelAgent } from "../lib/directPrintAgentCapabilities";
import { canAgentServeQueue } from "../services/printAgentQueueMapping";
import { productionLabelPrintContextSchema } from "@shared/productionItemLabels";
import { validateClaimedProductionLabelDestination } from "../services/productionItemLabelService";
import { getUpsLabelHistory, readUpsPackageLabel } from "../services/ups/upsLabels";
import { isShippingDocumentType, shippingPrintContextSchema } from "@shared/directPrintDocuments";
import { pickupTravelerContext } from "@shared/pickupTravelerProgress";
import { itemTagPrintContextSchema } from "@shared/itemTagDirectPrint";
import { itemTagDestinationStillValid } from "../services/itemTagDirectPrint";
import { readArtworkFileForOrganization } from "../services/artwork/ArtworkFileAccessService";

// Item tags use the existing Traveler transport on every supported agent.
// Persist a distinct type so older APIs cannot claim them as whole Travelers.
const supportedBridgeJobTypes = (version: string | null | undefined) => [...supportedAgentDocumentTypes(version), "item_tag"];

const tokenHash = (token: string) => crypto.createHash("sha256").update(token).digest("hex");
const travelerPrintAgentPackageName = "PrintersHero-Traveler-Print-Agent-win-x64.zip";
const bridgeAuth = async (req: any, res: any, next: any) => { const raw = String(req.headers.authorization || "").replace(/^Bearer\s+/i, ""); if (!raw) return res.status(401).json({ error: "Bridge token required" }); const [agent] = await db.select().from(localBridgeAgents).where(and(eq(localBridgeAgents.tokenHash, tokenHash(raw)), eq(localBridgeAgents.status, "active"))).limit(1); if (!agent) return res.status(401).json({ error: "Invalid or revoked bridge token" }); req.bridgeAgent = agent; next(); };
const recordBridgeActivity = (agentId: string) => db.update(localBridgeAgents).set({ lastSeenAt: new Date(), updatedAt: new Date() }).where(eq(localBridgeAgents.id, agentId));
const frozenQuickNote = z.object({ version: z.literal(1), queueName: z.string().min(1), headline: z.string().max(240), body: z.string().max(4000), receiptWidthMm: z.number().positive() }).strict();

async function verifyClaimedQuickNote(job: typeof directPrintJobs.$inferSelect) {
  const frozen = frozenQuickNote.safeParse(job.printContext);
  // Historical unversioned notes saved content but no trustworthy queue identity.
  // Leave historical receipts intact; an undelivered legacy note needs a fresh submission.
  if (frozen.success) {
    const [destination] = await db.select({ queue: printerProfiles.windowsQueueName, documents: printerProfiles.supportedDocuments,
      agentVersion: localBridgeAgents.agentVersion, configuredTravelerPrinterName: localBridgeAgents.configuredTravelerPrinterName, knownWindowsQueues: localBridgeAgents.knownWindowsQueues })
      .from(printerProfiles).innerJoin(localBridgeAgents, and(eq(localBridgeAgents.id, printerProfiles.printAgentId), eq(localBridgeAgents.organizationId, job.organizationId), eq(localBridgeAgents.status, 'active')))
      .where(and(eq(printerProfiles.organizationId, job.organizationId), eq(printerProfiles.id, job.destinationId), eq(printerProfiles.printAgentId, job.agentId), eq(printerProfiles.isActive, true))).limit(1);
    if (destination && destination.queue === frozen.data.queueName && destination.documents.some(d => d === 'quick_note' || d === 'traveler') && supportsQuickNoteAgent(destination.agentVersion) && canAgentServeQueue(destination, frozen.data.queueName)) return frozen.data;
  }
  await db.update(directPrintJobs).set({ status: 'failed', failedAt: new Date(), updatedAt: new Date(), lastError: 'Cannot verify the original Quick Note destination. Review and submit a new print request.' })
    .where(and(eq(directPrintJobs.id, job.id), eq(directPrintJobs.organizationId, job.organizationId), eq(directPrintJobs.agentId, job.agentId), eq(directPrintJobs.status, 'claimed')));
  return null;
}
export function registerLocalBridgeRoutes(app: Express, deps: { isAuthenticated: any; tenantContext: any; requireOrgOwnerAdmin: any }) {
  const admin = [deps.isAuthenticated, deps.tenantContext, deps.requireOrgOwnerAdmin];
  const ops = staffOperationsFor(app);
  for (const op of [bridge.listAgents, bridge.previewReplacement, bridge.reassign, bridge.revoke, bridge.readDestination,
    bridge.saveDestination, bridge.disableDestination, bridge.copyJobs, bridge.registerAgent, bridge.activateAgent, bridge.pairing, bridge.legacyPackage, bridge.travelerPackage]) ops.register(op);
  const read = (req: Request, op: {id:string}, input:unknown = {}) => ops.read(op.id,staffActorFromRequest(req),input);
  const execute = (req: Request, op: {id:string}, input:unknown) => db.transaction(tx => ops.execute(op.id,staffActorFromRequest(req),input,tx));
  const json = (fn:(req:Request)=>Promise<unknown>):RequestHandler => async(req,res,next)=>{
    try { res.json({success:true,data:await fn(req)}); } catch(e){ if(e instanceof StaffOperationError || e instanceof z.ZodError) res.status(e instanceof StaffOperationError?e.status:400).json({success:false,error:e instanceof StaffOperationError?e.message:'Invalid bridge input'}); else next(e); }
  };
  app.get('/api/local-bridge/admin/pairing-handoff', ...admin, json(req=>read(req,bridge.pairing)));
  app.post('/api/local-bridge/admin/agents', ...admin, (_req,res,next)=>{res.set('Cache-Control','no-store');next();},json(async req=>{
    const actor=staffActorFromRequest(req);
    return db.transaction(async tx=>{const pending=await ops.execute(bridge.registerAgent.id,actor,{name:'Local Bridge',...req.body},tx) as {id:string};return ops.execute(bridge.activateAgent.id,actor,{agentId:pending.id},tx);});
  }));
  app.post('/api/local-bridge/admin/agents/:id/issue-credential', ...admin, (_req,res,next)=>{res.set('Cache-Control','no-store');next();},json(async req=>{
    const actor=staffActorFromRequest(req);return db.transaction(tx=>ops.execute(bridge.activateAgent.id,actor,{agentId:req.params.id},tx));
  }));
  app.post('/api/local-bridge/admin/receive-credential', deps.isAuthenticated, existingTenantContext, deps.requireOrgOwnerAdmin, (_req,res,next)=>{res.set('Cache-Control','no-store');next();},json(async req=>{
    z.object({}).strict().parse(req.body??{});
    return db.transaction(tx=>bridge.receiveBrowserCredential(staffActorFromRequest(req),tx,req));
  }));
  app.get('/api/local-bridge/admin/agents', ...admin,json(req=>read(req,bridge.listAgents)));
  app.get('/api/local-bridge/admin/agents/:id/replacement-preview', ...admin,json(req=>read(req,bridge.previewReplacement,{sourceId:req.params.id,targetAgentId:req.query.targetAgentId})));
  app.post('/api/local-bridge/admin/agents/:id/reassign-profiles', ...admin,json(req=>execute(req,bridge.reassign,{...req.body,sourceId:req.params.id})));
  app.post('/api/local-bridge/admin/agents/:id/revoke', ...admin,json(req=>withOperationalEventScope(()=>execute(req,bridge.revoke,{agentId:req.params.id}))));
  app.get('/api/local-bridge/admin/jobs', ...admin,json(req=>read(req,bridge.copyJobs)));
  app.get('/api/local-bridge/admin/destinations', ...admin,json(req=>read(req,bridge.readDestination,req.query)));
  const capture = (req:Request)=>bridge.folderCapture.capture(staffActorFromRequest(req),bridge.folderInput.parse(req.body));
  app.post('/api/local-bridge/admin/destinations/capture', deps.isAuthenticated, existingTenantContext, deps.requireOrgOwnerAdmin,json(async req=>capture(req)));
  app.post('/api/local-bridge/admin/destinations', ...admin,json(async req=>{
    const captured=capture(req);
    try {return await execute(req,bridge.saveDestination,captured);} finally {bridge.folderCapture.discard(captured.handle);}
  }));
  app.delete('/api/local-bridge/admin/destinations', ...admin,json(req=>execute(req,bridge.disableDestination,req.body)));
  const download = (op:typeof bridge.legacyPackage):RequestHandler=>async(req,res,next)=>{
    try {
      const handoff = await read(req,op) as {package:string};
      if(handoff.package==='agent-package') {
        const dir = [path.resolve(process.cwd(), 'dist/local-bridge-agent'), path.resolve(process.cwd(), 'local-bridge-agent')].find(fs.existsSync);
        if(!dir) {res.status(404).json({error:'Agent package unavailable'});return;}
        res.attachment('printershero-local-bridge-agent-v1.zip'); const zip=archiver('zip'); zip.pipe(res); zip.directory(dir,'printershero-local-bridge-agent'); await zip.finalize();return;
      }
      const packagePath = [path.resolve(process.cwd(), "dist", "print-agent", travelerPrintAgentPackageName), path.resolve(process.cwd(), "server", "assets", "print-agent", travelerPrintAgentPackageName)].find(fs.existsSync);
      if (!packagePath) {res.status(404).json({ error: 'PrintersHero Print Agent package unavailable' });return;}
      res.download(packagePath, "PrintersHero-Print-Agent-win-x64.zip");
    }catch(e){if(e instanceof StaffOperationError)res.status(e.status).json({error:e.message});else next(e);}
  };
  app.get("/api/local-bridge/admin/agent-package", ...admin, download(bridge.legacyPackage));
  app.get("/api/local-bridge/admin/traveler-print-agent-package", ...admin, download(bridge.travelerPackage));
  // This route has no access to business data or to print/claim authority.
  app.post('/api/local-bridge/presence', (req, res) => {
    if (!printAgentPresenceEnabled()) return res.sendStatus(404);
    res.set('Cache-Control', 'no-store');
    const token = req.get('Authorization')?.match(/^Bearer ([^\s]+)$/i)?.[1];
    if (!token) return res.sendStatus(401);
    const health = bridgeConnectionSchema.safeParse(req.body);
    if (!health.success) return res.status(400).json({ error: 'Invalid bridge connection status.' });
    const result = reportPrintAgentPresence(tokenHash(token), health.data);
    if (result === 'revoked') return res.sendStatus(401);
    if (result === 'renew') return res.sendStatus(409);
    res.json({ success: true });
  });
  app.post("/api/local-bridge/heartbeat", bridgeAuth, async (req: any, res) => {
    const agent = req.bridgeAgent;
    const reportedVersion = typeof req.body?.agentVersion === "string" ? req.body.agentVersion.trim() : undefined;
    // Diagnostics may prove that a paired machine is reachable, but only the
    // executable may replace its known version. Invalid/missing values retain
    // the version already tied to this token's single agent identity.
    const agentVersion = isNumericAgentVersion(reportedVersion) ? reportedVersion : agent.agentVersion;
    const health = req.body?.connection === undefined ? null : bridgeConnectionSchema.safeParse(req.body.connection);
    if (health && !health.success) return res.status(400).json({ error: "Invalid bridge connection status." });
    const reportedQueues = req.body?.windowsQueues;
    if (reportedQueues !== undefined && (!Array.isArray(reportedQueues) || reportedQueues.length > 128 ||
      reportedQueues.some((queue: unknown) => typeof queue !== "string" || !queue.trim() || queue.length > 255))) {
      return res.status(400).json({ error: "Invalid Windows printer inventory." });
    }
    const inventory = supportsMultiQueueAgent(agentVersion) && Array.isArray(reportedQueues)
      ? Array.from(new Set(reportedQueues.map((queue: string) => queue.trim()))) : null;
    const presenceProtocol = req.body?.presenceProtocol === 1 && health?.success &&
      printAgentPresenceEnabled() && getPrintAgentRealtimeConfiguration() && process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
    if (presenceProtocol && health?.success) {
      const machineLabel = String(req.body?.name || agent.name);
      const inventoryChanged = inventory && (inventory.length !== agent.knownWindowsQueues.length ||
        inventory.some(queue => !agent.knownWindowsQueues.includes(queue)));
      const negotiatingPresence = agent.connectionHealth?.presenceProtocol !== 1;
      if (negotiatingPresence || machineLabel !== agent.machineLabel || agentVersion !== agent.agentVersion || inventoryChanged || (inventory && !agent.inventoryReportedAt)) {
        const [updated] = await db.update(localBridgeAgents).set({
          machineLabel, agentVersion, ...(inventoryChanged || (inventory && !agent.inventoryReportedAt)
            ? { knownWindowsQueues: inventory!, inventoryReportedAt: new Date() } : {}),
          ...(negotiatingPresence ? { connectionHealth: { ...health.data, reportedAt: new Date().toISOString(), presenceProtocol: 1 } } : {}),
          updatedAt: new Date(),
        }).where(and(eq(localBridgeAgents.id, agent.id), eq(localBridgeAgents.tokenHash, agent.tokenHash),
          eq(localBridgeAgents.status, 'active'))).returning({ id: localBridgeAgents.id });
        if (!updated) return res.sendStatus(401);
      }
      if (!registerPrintAgentPresence(agent.tokenHash, health.data)) return res.sendStatus(401);
    } else await db.update(localBridgeAgents).set({ lastSeenAt: new Date(), machineLabel: String(req.body?.name || agent.name),
      agentVersion, ...(inventory ? { knownWindowsQueues: inventory, inventoryReportedAt: new Date() } : {}),
      ...(health?.success ? { connectionHealth: { ...health.data, reportedAt: new Date().toISOString() } } : {}),
      updatedAt: new Date() }).where(eq(localBridgeAgents.id, agent.id));
    const [pending] = await db.select({ id: directPrintJobs.id }).from(directPrintJobs).where(and(
      eq(directPrintJobs.organizationId, agent.organizationId), eq(directPrintJobs.agentId, agent.id),
      eq(directPrintJobs.status, 'queued'), inArray(directPrintJobs.documentType, supportedBridgeJobTypes(agentVersion)))).limit(1);
    res.json({ success: true, data: { status: "active", agentVersion, hasPendingDirectPrintJobs: !!pending, ...(presenceProtocol ? { presenceProtocol: 1, recoveryIntervalSeconds: getPrintAgentRecoveryIntervalSeconds() } : {}) } });
  });
  // Setup selects the original/default queue only. The running executable
  // separately reports its authenticated Windows queue inventory.
  app.post("/api/local-bridge/direct-print/configuration", bridgeAuth, async (req: any, res) => {
    const agent = req.bridgeAgent;
    const realtime = getPrintAgentRealtimeConfiguration();
    if (!realtime) return res.status(503).json({ error: "Print Agent realtime configuration is unavailable. Configure SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY." });
    const queueName = String(req.body?.travelerPrinterName || "").trim();
    if (!queueName || queueName.length > 255) return res.status(400).json({ error: "A valid Traveler printer name is required." });

    await db.update(localBridgeAgents)
      .set({ configuredTravelerPrinterName: queueName, updatedAt: new Date() })
      .where(eq(localBridgeAgents.id, agent.id));

    // Prefer an existing unpaired profile using this exact Windows queue. This
    // preserves the operator's destination label/location while connecting it
    // to the agent that selected the queue. Profiles paired to another agent
    // are never changed by this endpoint.
    let existing = (await db.select({ id: printerProfiles.id })
      .from(printerProfiles)
      .where(and(
        eq(printerProfiles.organizationId, agent.organizationId),
        isNull(printerProfiles.printAgentId),
        eq(printerProfiles.windowsQueueName, queueName),
        sql`${printerProfiles.supportedDocuments} ? 'traveler'`,
      ))
      .limit(1))[0];

    if (!existing) {
      existing = (await db.select({ id: printerProfiles.id })
        .from(printerProfiles)
        .where(and(
          eq(printerProfiles.organizationId, agent.organizationId),
          eq(printerProfiles.printAgentId, agent.id),
          eq(printerProfiles.windowsQueueName, queueName),
          sql`${printerProfiles.supportedDocuments} ? 'traveler'`,
        ))
        .limit(1))[0];
    }

    const [destination] = existing
      ? await db.update(printerProfiles)
        .set({ windowsQueueName: queueName, printAgentId: agent.id, isActive: true, updatedAt: new Date() })
        .where(eq(printerProfiles.id, existing.id))
        .returning()
      : await db.insert(printerProfiles).values({
        organizationId: agent.organizationId,
        displayName: "Traveler",
        printerType: "production_ticket",
        intendedUse: "production_ticket",
        windowsQueueName: queueName,
        printAgentId: agent.id,
        supportedDocuments: ["traveler"],
        defaultCopies: 1,
        trailingFeedMm: "0",
        scope: "organization",
        isActive: true,
        isDefault: false,
      }).returning();

    await recordBridgeActivity(agent.id);
    res.json({ success: true, data: { travelerPrinterName: queueName, destinationId: destination.id, realtime } });
  });
  // A print host only sees jobs assigned to its paired identity. Claiming is a
  // single conditional update so two agents cannot submit the same Traveler.
  app.get('/api/local-bridge/direct-print/jobs', bridgeAuth, async (req:any,res)=>{
    const agent=req.bridgeAgent;
    if (!usesVolatilePrintPresence(agent.connectionHealth)) await recordBridgeActivity(agent.id);
    const confirmEmpty = observePrintAgentWake(agent.tokenHash);
    const rows=await db.select({id:directPrintJobs.id,orderId:directPrintJobs.orderId,documentType:directPrintJobs.documentType,copies:directPrintJobs.copies,queueName:sql`null`,printContext:sql`null`}).from(directPrintJobs).where(and(eq(directPrintJobs.organizationId,agent.organizationId),eq(directPrintJobs.agentId,agent.id),eq(directPrintJobs.status,'queued'),inArray(directPrintJobs.documentType,supportedBridgeJobTypes(agent.agentVersion)))).limit(10);
    if (!rows.length) confirmEmpty();
    res.json({success:true,data:rows});
  });
  app.post("/api/local-bridge/direct-print/jobs/:id/claim", bridgeAuth, async (req: any, res) => {
    let canonicalWebOrigin: string; try { canonicalWebOrigin = getCanonicalTravelerWebOrigin(getPublicWebOrigin()); } catch (error: any) { return res.status(503).json({ error: error?.message || "Print web application origin is unavailable." }); }

    const agent = req.bridgeAgent;
    const [job] = await db.update(directPrintJobs).set({ status: "claimed", claimedAt: new Date(), attempts: sql`${directPrintJobs.attempts} + 1`, updatedAt: new Date() }).where(and(eq(directPrintJobs.id, req.params.id), eq(directPrintJobs.organizationId, agent.organizationId), eq(directPrintJobs.agentId, agent.id), eq(directPrintJobs.status, "queued"), inArray(directPrintJobs.documentType, supportedBridgeJobTypes(agent.agentVersion)))).returning();
    if (!job) return res.status(409).json({ error: "Print job is no longer available" });
    await recordBridgeActivity(agent.id);

    if (!['quick_note','production_item_label'].includes(job.documentType) && !(job.documentType === 'production_ticket' && !job.printContext?.reviewedPrint)) {
      const queueName = await verifiedPrintQueue(job);
      if (!queueName) {
        await db.update(directPrintJobs).set({ status:'failed', failedAt:new Date(), lastError:'Original document or printer mapping cannot be verified. Review a new submission.', updatedAt:new Date() }).where(and(eq(directPrintJobs.id,job.id),eq(directPrintJobs.agentId,agent.id),eq(directPrintJobs.status,'claimed')));
        return res.status(409).json({error:'Original print destination or source is no longer verifiable.'});
      }
      const traveler = ['item_tag','traveler','pickup_traveler'].includes(job.documentType);
      return res.json({ success:true,data:{...job, printContext:null, queueName, documentType:job.documentType==='item_tag'?'traveler':job.documentType,
        travelerUrl:traveler ? buildClaimedTravelerWebUrl(canonicalWebOrigin,job.orderId!,job.id)+(job.documentType==='item_tag'?'&itemTag=1':'') : `${canonicalWebOrigin}/print-agent/documents/${encodeURIComponent(job.id)}` }});
    }

    if (job.documentType === "item_tag") {
      const context = itemTagPrintContextSchema.safeParse(job.printContext);
      if (!context.success || !job.orderId || !await itemTagDestinationStillValid(job, context.data.queueName)) {
        const error = "The item tag printer or queue changed. Select a currently available printer and try again.";
        await db.update(directPrintJobs).set({ status: "failed", failedAt: new Date(), lastError: error, updatedAt: new Date() })
          .where(and(eq(directPrintJobs.id, job.id), eq(directPrintJobs.organizationId, agent.organizationId),
            eq(directPrintJobs.agentId, agent.id), eq(directPrintJobs.status, "claimed")));
        return res.status(409).json({ error });
      }
      const url = buildClaimedTravelerWebUrl(canonicalWebOrigin, job.orderId, job.id);
      return res.json({ success: true, data: { ...job, documentType: "traveler", queueName: context.data.queueName, travelerUrl: url + "&itemTag=1" } });
    }
    if (job.documentType === "production_ticket") {
      const context = await readProductionTicketPrintContext(job);
      if (!context) {
        const error = "The production ticket destination changed. Check the printer configuration and try again.";
        await db.update(directPrintJobs).set({ status: "failed", failedAt: new Date(), lastError: error, updatedAt: new Date() })
          .where(and(eq(directPrintJobs.id, job.id), eq(directPrintJobs.organizationId, agent.organizationId),
            eq(directPrintJobs.agentId, agent.id), eq(directPrintJobs.status, "claimed")));
        return res.status(409).json({ error });
      }
      return res.json({ success: true, data: { ...job, printContext: null, queueName: context.queueName,
        travelerUrl: `${canonicalWebOrigin}/print-agent/documents/${encodeURIComponent(job.id)}` } });
    }
    if (job.documentType === "production_item_label") {
      const context = productionLabelPrintContextSchema.safeParse(job.printContext);
      if (!context.success || !await validateClaimedProductionLabelDestination(job)) {
        const error = "The production label printer, media, or agent changed. Preview again and select an available printer.";
        await db.update(directPrintJobs).set({ status: "failed", failedAt: new Date(), lastError: error, updatedAt: new Date() })
          .where(and(eq(directPrintJobs.id, job.id), eq(directPrintJobs.organizationId, agent.organizationId),
            eq(directPrintJobs.agentId, agent.id), eq(directPrintJobs.status, "claimed")));
        return res.status(409).json({ error });
      }
      return res.json({ success: true, data: { ...job, queueName: context.data.queueName,
        travelerUrl: `${canonicalWebOrigin}/print-agent/documents/${encodeURIComponent(job.id)}` } });
    }
    if (job.documentType === 'quick_note') {
      const context = await verifyClaimedQuickNote(job);
      if (!context) return res.status(409).json({ error: 'Original Quick Note printer is no longer verifiable.' });
      return res.json({ success: true, data: { ...job, printContext: null, queueName: context.queueName,
        travelerUrl: `${canonicalWebOrigin}/print/quick-note?${new URLSearchParams({ directPrintJobId: job.id })}` } });
    }
    return res.status(409).json({error:'Unsupported print document type'});
  });
  // This endpoint is deliberately job-scoped: it returns the exact source
  // consumed by the existing React Traveler page, never an arbitrary URL or
  // file. A claimed job is the only way an agent credential can read it.
  app.get('/api/local-bridge/direct-print/jobs/:id/traveler', bridgeAuth, async (req:any,res)=>{
    const agent=req.bridgeAgent;
    const [job]=await db.select().from(directPrintJobs).where(and(eq(directPrintJobs.id,req.params.id),eq(directPrintJobs.agentId,agent.id),eq(directPrintJobs.organizationId,agent.organizationId),eq(directPrintJobs.status,'claimed'),inArray(directPrintJobs.documentType,['traveler','pickup_traveler'])));
    if(!job) return res.status(404).json({error:'Print job not claimed'});
    if(!await verifiedPrintQueue(job)) return res.status(409).json({error:'Reviewed printer or document changed'});
    res.setHeader('Cache-Control','private, no-store');return res.json({success:true,data:printPayload(job).source});
  });

  async function readClaimedItemTag(agent: { id: string; organizationId: string }, id: string) {
    const [job] = await db.select().from(directPrintJobs).where(and(
      eq(directPrintJobs.id, id), eq(directPrintJobs.agentId, agent.id),
      eq(directPrintJobs.organizationId, agent.organizationId), eq(directPrintJobs.status, "claimed"),
      eq(directPrintJobs.documentType, "item_tag"),
    )).limit(1);
    if (!job?.orderId || !await verifiedPrintQueue(job)) return null;
    const { source, ...tag } = printPayload(job);
    const context = itemTagPrintContextSchema.safeParse(tag);
    return source && context.success ? { orderId:job.orderId,source:source as NonNullable<Awaited<ReturnType<typeof getOrderTravelerSource>>>,context:context.data } : null;
  }

  app.get("/api/local-bridge/direct-print/jobs/:id/item-tag", bridgeAuth, async (req: any, res) => {
    try {
      const { organizationId } = req.bridgeAgent;
      const job = await readClaimedItemTag(req.bridgeAgent, req.params.id);
      if (!job) return res.status(404).json({ error: "Item tag job is not claimed by this agent." });
      const source = job.source;
      const { selection, orderedQuantity } = job.context;
      if (!source || (selection.scope !== "order" && !source.lineItems.some(
        line => line.orderLineItemId === selection.lineItemId && line.quantity === orderedQuantity,
      ))) return res.status(409).json({ error: "The saved Order line or quantity changed. Refresh the Order before printing again." });
      res.setHeader("Cache-Control", "private, no-store");
      return res.json({ success: true, data: { jobId: req.params.id, source, itemTag: job.context } });
    } catch (error) {
      console.error("[ITEM TAG PRINT] Claimed source unavailable", error);
      return res.status(503).json({ error: "Could not load the claimed item tag." });
    }
  });

  app.get("/api/local-bridge/direct-print/jobs/:id/item-tag/thumbnails/:artworkId", bridgeAuth, async (req: any, res) => {
    try {
      const job = await readClaimedItemTag(req.bridgeAgent, req.params.id);
      const selection = job?.context.selection;
      const item = selection && selection.scope !== "order" && selection.includeThumbnails
        ? job?.context.artwork.find(record => record.id === req.params.artworkId) : undefined;
      if (!item) return res.status(404).json({ error: "Artwork thumbnail is unavailable for this claimed item tag." });
      const thumbnail = await readArtworkFileForOrganization({ organizationId: req.bridgeAgent.organizationId,
        fileRecordId: item.fileRecordId, variant: "thumbnail" });
      if (!thumbnail || !/^image\/(png|jpeg|webp|gif)$/i.test(thumbnail.mimeType))
        return res.status(404).json({ error: "Artwork thumbnail is unavailable. Print again without thumbnails." });
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      return res.type(thumbnail.mimeType).send(thumbnail.buffer);
    } catch (error) {
      console.error("[ITEM TAG PRINT] Claimed thumbnail unavailable", error);
      return res.status(503).json({ error: "Artwork thumbnail could not be loaded. Retry or print without thumbnails." });
    }
  });
  app.get("/api/local-bridge/direct-print/jobs/:jobId/document", bridgeAuth, async (req: any, res) => {
    const agentForLabels = req.bridgeAgent;
    const [ticketJob] = await db.select().from(directPrintJobs).where(and(eq(directPrintJobs.id, req.params.jobId),
      eq(directPrintJobs.agentId, agentForLabels.id), eq(directPrintJobs.organizationId, agentForLabels.organizationId),
      eq(directPrintJobs.status, "claimed"), eq(directPrintJobs.documentType, "production_ticket"))).limit(1);
    if (ticketJob) {
      if (ticketJob.printContext?.reviewedPrint && !await verifiedPrintQueue(ticketJob)) return res.status(409).json({error:'Reviewed printer changed'});
      const context = await readProductionTicketPrintContext(ticketJob);
      if (!context) return res.status(409).json({ error: "The production ticket or its printer configuration is unavailable." });
      res.setHeader("Cache-Control", "private, no-store");
      return res.json({ success: true, data: { jobId: ticketJob.id, documentType: ticketJob.documentType,
        productionJobId: context.productionJobId, createdAt: ticketJob.createdAt.toISOString(), ticket: context.ticket } });
    }
    const [labelJob] = await db.select().from(directPrintJobs).where(and(eq(directPrintJobs.id, req.params.jobId),
      eq(directPrintJobs.agentId, agentForLabels.id), eq(directPrintJobs.organizationId, agentForLabels.organizationId),
      eq(directPrintJobs.status, "claimed"), eq(directPrintJobs.documentType, "production_item_label"))).limit(1);
    if (labelJob) {
      const context = productionLabelPrintContextSchema.safeParse(labelJob.printContext);
      if (!context.success || !await validateClaimedProductionLabelDestination(labelJob))
        return res.status(409).json({ error: "Production label source or printer configuration is unavailable. Preview again." });
      res.setHeader("Cache-Control", "private, no-store");
      return res.json({ success: true, data: { jobId: labelJob.id, documentType: labelJob.documentType, document: context.data.document } });
    }
    const agent = req.bridgeAgent;
    const [testJob] = await db.select().from(directPrintJobs).where(and(eq(directPrintJobs.id, req.params.jobId),
      eq(directPrintJobs.agentId, agent.id), eq(directPrintJobs.organizationId, agent.organizationId),
      eq(directPrintJobs.status, 'claimed'), eq(directPrintJobs.documentType, 'profile_test'))).limit(1);
    if (testJob) {
      if (!await verifiedPrintQueue(testJob)) return res.status(409).json({error:'Reviewed printer changed'});
      const frozen = printPayload(testJob);
      if (!supportsProfileTestAgent(agent.agentVersion)) return res.status(409).json({ error: 'Print Agent 1.0.27 or newer required.' });
      const [profile] = await db.select({ displayName: printerProfiles.displayName, printerType: printerProfiles.printerType,
        windowsQueueName: printerProfiles.windowsQueueName, receiptWidthMm: printerProfiles.receiptWidthMm })
        .from(printerProfiles).where(and(eq(printerProfiles.id, testJob.destinationId), eq(printerProfiles.organizationId, agent.organizationId))).limit(1);
      if (!profile || !canAgentServeQueue(agent, profile.windowsQueueName)) return res.status(409).json({ error: 'Test print queue is not in the paired agent inventory. Update the agent or choose a reported queue.' });
      const mediaKind = profile.printerType === 'shipping_label' ? 'label' : profile.printerType === 'production_ticket' ? 'receipt' : 'document';
      res.setHeader('Cache-Control', 'private, no-store');
      return res.json({ success:true,data:{jobId:testJob.id,documentType:'profile_test',createdAt:testJob.createdAt,...frozen} });
    }
    const [upsJob] = await db.select().from(directPrintJobs).where(and(eq(directPrintJobs.id, req.params.jobId),
      eq(directPrintJobs.agentId, agent.id), eq(directPrintJobs.organizationId, agent.organizationId),
      eq(directPrintJobs.status, 'claimed'), eq(directPrintJobs.documentType, 'ups_label'))).limit(1);
    if (upsJob) {
      if (!await verifiedPrintQueue(upsJob)) return res.status(409).json({error:'Reviewed printer changed'});
      if (!supportsUpsLabelAgent(agent.agentVersion)) return res.status(409).json({ error: 'Print Agent 1.0.26 or newer required.' });
      const context = upsJob.printContext as { shipmentId?: unknown; purchaseId?: unknown; packageId?: unknown } | null;
      if (typeof context?.shipmentId !== 'string' || typeof context.purchaseId !== 'string' || typeof context.packageId !== 'string')
        return res.status(404).json({ error: 'UPS label print context is unavailable.' });
      const history = await getUpsLabelHistory(agent.organizationId, context.shipmentId);
      const purchase = history.find(row => row.id === context.purchaseId);
      if (purchase?.status !== 'PURCHASED' || purchase.environment !== 'live' ||
        !purchase.labels.some(label => label.packageId === context.packageId && label.trackingNumber.toUpperCase() !== '1ZXXXXXXXXXXXXXXXX'))
        return res.status(409).json({ error: 'Only verified live UPS labels can be printed.' });
      const label = await savedUpsLabel(db,agent.organizationId,{shipmentId:context.shipmentId,purchaseId:context.purchaseId,packageId:context.packageId});
      if (label.hash !== upsJob.printContext?.artifactHash) return res.status(409).json({error:'Saved label artifact changed'});
      res.setHeader('Cache-Control', 'private, no-store');
      try {
      const rendered = await renderUpsLabelImage(label.bytes);
      return res.json({ success: true, data: { jobId: upsJob.id, documentType: 'ups_label',
         purchaseId: context.purchaseId, packageId: context.packageId, trackingNumber: label.tracking,
        labelFormat: 'PNG', labelBase64: rendered.bytes.toString('base64'), copies: upsJob.copies } });
      } catch (error) {
        return res.status(error instanceof FulfillmentHttpError ? error.status : 500).json({ error: error instanceof FulfillmentHttpError ? error.message : 'UPS label rendering failed. Download original evidence for review.' });
      }
    }
    if (!supportsShippingDocumentAgent(agent.agentVersion)) return res.status(409).json({ error: "Print Agent update required" });
    const [job] = await db.select().from(directPrintJobs).where(and(eq(directPrintJobs.id, req.params.jobId),
      eq(directPrintJobs.agentId, agent.id), eq(directPrintJobs.organizationId, agent.organizationId), eq(directPrintJobs.status, "claimed"),
      inArray(directPrintJobs.documentType, ["packing_slip", "shipment_manifest", "package_ticket"]))).limit(1);
    if (!job) return res.status(404).json({error:'Document not claimed'});
    if (!await verifiedPrintQueue(job)) return res.status(409).json({error:'Reviewed document unavailable'});
    const { queueName: _queue, ...document } = printPayload(job);
    const parsedContext = shippingPrintContextSchema.safeParse(document);
    const context = parsedContext.success ? parsedContext.data : null;
    if (!job || !isShippingDocumentType(job.documentType) || !context?.source || context.source.version !== 1
      || context.source.organizationId !== agent.organizationId || context.source.shipmentId !== context.shipmentId
      || (context.packageId !== null && (job.documentType !== "package_ticket" || !context.source.packages.some((item) => item.id === context.packageId)))) {
      return res.status(404).json({ error: "Shipping document print job not claimed or source unavailable" });
    }
    res.setHeader("Cache-Control", "no-store");
    return res.json({ success: true, data: { source: context.source, documentType: job.documentType, packageId: context.packageId, jobId: job.id, copies: job.copies } });
  });
  app.get("/api/local-bridge/direct-print/jobs/:id/quick-note", bridgeAuth, async (req: any, res) => {
    const agent = req.bridgeAgent;
    const [job] = await db.select().from(directPrintJobs).where(and(eq(directPrintJobs.id, req.params.id), eq(directPrintJobs.agentId, agent.id), eq(directPrintJobs.organizationId, agent.organizationId), eq(directPrintJobs.status, 'claimed'))).limit(1);
    if (!job || job.documentType !== "quick_note") return res.status(404).json({ error: 'Quick Note print job not claimed' });
    const context = await verifyClaimedQuickNote(job);
    if (!context) return res.status(409).json({ error: 'Original Quick Note printer is no longer verifiable.' });
    res.setHeader('Cache-Control', 'private, no-store');
    return res.json({ success: true, data: { headline: context.headline, body: context.body, receiptWidthMm: context.receiptWidthMm } });
  });
  app.post("/api/local-bridge/direct-print/jobs/:id/:outcome", bridgeAuth, async (req: any, res) => { const outcome = req.params.outcome; if (outcome !== "submitted" && outcome !== "failed") return res.status(400).json({ error: "Invalid print outcome" }); const agent = req.bridgeAgent; const [job] = await db.update(directPrintJobs).set({ status: outcome, submittedAt: outcome === "submitted" ? new Date() : null, failedAt: outcome === "failed" ? new Date() : null, lastError: outcome === "failed" ? String(req.body?.error || "Windows print host failed") : null, updatedAt: new Date() }).where(and(eq(directPrintJobs.id, req.params.id), eq(directPrintJobs.organizationId, agent.organizationId), eq(directPrintJobs.agentId, agent.id), eq(directPrintJobs.status, "claimed"))).returning(); if (!job) return res.status(409).json({ error: "Print job is not claimed by this agent" }); await recordBridgeActivity(agent.id); res.json({ success: true, data: job }); });
  app.get("/api/local-bridge/jobs", bridgeAuth, async (req: any, res) => { const agent = req.bridgeAgent; const jobs = await db.select({ id: localFileCopyJobs.id, outputFilename: localFileCopyJobs.outputFilename, destinationPath: localFileDestinations.localPath }).from(localFileCopyJobs).innerJoin(localFileDestinations, eq(localFileCopyJobs.destinationId, localFileDestinations.id)).where(and(eq(localFileCopyJobs.organizationId, agent.organizationId), eq(localFileCopyJobs.status, "pending"), eq(localFileDestinations.destinationType, "customer_art_folder"))).limit(20); res.json({ success: true, data: jobs }); });
  app.post("/api/local-bridge/jobs/:id/claim", bridgeAuth, async (req: any, res) => { const agent = req.bridgeAgent; const [job] = await db.update(localFileCopyJobs).set({ status: "claimed", claimedByAgentId: agent.id, claimedAt: new Date(), attempts: sql`${localFileCopyJobs.attempts} + 1`, updatedAt: new Date() }).where(and(eq(localFileCopyJobs.id, req.params.id), eq(localFileCopyJobs.organizationId, agent.organizationId), eq(localFileCopyJobs.status, "pending"))).returning(); if (!job) return res.status(409).json({ error: "Job is no longer available" }); res.json({ success: true, data: { ...job, downloadUrl: `/api/local-bridge/jobs/${job.id}/download`, destinationPath: (await db.select({ localPath: localFileDestinations.localPath }).from(localFileDestinations).where(eq(localFileDestinations.id, job.destinationId)).limit(1))[0]?.localPath } }); });
  app.get("/api/local-bridge/jobs/:id/download", bridgeAuth, async (req: any, res) => { const agent = req.bridgeAgent; const [row] = await db.select({ key: lineItemFiles.storageKey, path: lineItemFiles.storagePath, outputFilename: localFileCopyJobs.outputFilename }).from(localFileCopyJobs).innerJoin(lineItemFiles, eq(localFileCopyJobs.sourceFileId, lineItemFiles.id)).where(and(eq(localFileCopyJobs.id, req.params.id), eq(localFileCopyJobs.organizationId, agent.organizationId), eq(localFileCopyJobs.claimedByAgentId, agent.id), eq(localFileCopyJobs.status, "claimed"))).limit(1); if (!row) return res.status(403).json({ error: "Job download is not authorized" }); const storage = new ObjectStorageService(); res.attachment(row.outputFilename); return storage.downloadObject(await storage.getObjectEntityFile(row.key || row.path), res, 0); });
  for (const outcome of ["succeeded", "failed"] as const) app.post(`/api/local-bridge/jobs/:id/${outcome}`, bridgeAuth, async (req: any, res) => { const agent = req.bridgeAgent; const [job] = await db.update(localFileCopyJobs).set({ status: outcome, completedAt: outcome === "succeeded" ? new Date() : null, lastError: outcome === "failed" ? String(req.body?.error || "Bridge copy failed") : null, updatedAt: new Date() }).where(and(eq(localFileCopyJobs.id, req.params.id), eq(localFileCopyJobs.organizationId, agent.organizationId), eq(localFileCopyJobs.claimedByAgentId, agent.id), eq(localFileCopyJobs.status, "claimed"))).returning(); if (!job) return res.status(409).json({ error: "Job is not claimed by this bridge" }); const [runFile] = await db.select({ productionRunId: lineItemFiles.productionRunId, runNumber: productionRuns.runNumber, fileName: lineItemFiles.originalFilename }).from(lineItemFiles).leftJoin(productionRuns, eq(productionRuns.id, lineItemFiles.productionRunId)).where(and(eq(lineItemFiles.id, job.sourceFileId), eq(lineItemFiles.organizationId, agent.organizationId))).limit(1); if (runFile?.productionRunId) await db.insert(auditLogs).values({ organizationId: agent.organizationId, userId: null, actionType: "UPDATE", entityType: "production_run", entityId: runFile.productionRunId, entityName: runFile.runNumber ? `PR-${String(runFile.runNumber).padStart(4, "0")}` : null, description: outcome === "succeeded" ? "Local Bridge copy completed for shared run file" : "Local Bridge copy failed for shared run file", newValues: { fileId: job.sourceFileId, filename: runFile.fileName, copyJobId: job.id, status: outcome, error: outcome === "failed" ? job.lastError : null } } as any); res.json({ success: true, data: job }); });
}
