import { listDirectPrintJobDiagnostics } from '../services/directPrintJobDiagnostics';
import { printDigest, registerReviewedDirectPrint } from '../services/reviewedDirectPrint';
import { buildPickupTravelerProgressSnapshot, pickupTravelerBoxSchema, pickupTravelerContext } from "@shared/pickupTravelerProgress";
import { createHash, randomUUID } from "node:crypto";
import { defineStaffProtected, defineStaffRead, staffActorFromRequest, staffOperationsFor, StaffOperationError, type StaffOperationTransaction } from '../operations';
import { loadSavedPickupTraveler } from "../services/pickupTravelerLifecycle";
import { getOrderTravelerSource } from "../services/orderTravelerSourceService";
import type { Express } from "express";
import { hasAdminOrOwnerOperationalRole } from '@shared/roleAccess';
import { PrinterProfilesRepository } from '../storage/printerProfiles.repo';
import { z } from "zod";
import { insertPrinterProfileSchema, updatePrinterProfileSchema } from "@shared/schema";
import { storage } from "../storage";
import { getRequestOrganizationId } from "../tenantContext";
import { and, eq, sql } from "drizzle-orm";
import { db } from "../db";
import { directPrintJobs, listSettings, localBridgeAgents, orders, printerProfiles } from "@shared/schema";
import { TRAVELER_PRINTER_PREFERENCE_LIST_KEY, travelerPrinterPreferenceSchema } from "@shared/travelerPrinterPreferences";
import { publishPrintAgentWake } from "../services/printAgentWake";
import { canonicalFulfillmentOperations } from "../services/fulfillment/canonicalFulfillmentOperations";
import type { PickupTravelerPrintContext } from "@shared/productionTicket";
import { supportsProfileTestAgent, supportsQuickNoteAgent, supportsShippingDocumentAgent, supportsUpsLabelAgent } from "../lib/directPrintAgentCapabilities";
import { shippingDocumentTypeSchema } from "@shared/shippingDocuments";
import { matchesShippingPrintRequest, shippingDirectPrintRequestSchema, upsLabelDirectPrintRequestSchema } from "@shared/directPrintDocuments";
import { getShippingDocumentSource } from "../services/shippingDocumentService";
import { getUpsLabelHistory } from "../services/ups/upsLabels";
import { canAgentServeQueue } from "../services/printAgentQueueMapping";
import { itemTagDirectPrintRequestSchema } from "@shared/itemTagDirectPrint";
import { ItemTagPrintError, listItemTagDestinations, queueItemTagPrint } from "../services/itemTagDirectPrint";

import { productionTicketPrintRequestSchema } from "@shared/productionTicketDirectPrint";
import { listProductionTicketPrinters, ProductionTicketPrintError, queueProductionTicket } from "../services/productionTicketDirectPrint";

const pickupTravelerPrintSchema = z.union([
  z.object({ destinationId: z.string().min(1), reprintJobId: z.string().min(1), requestKey: z.string().min(1).max(160).optional() }).strict(),
  z.object({
    destinationId: z.string().min(1), currentBox: z.unknown().optional(), totalBoxes: z.unknown().optional(), printBlankBoxFields: z.boolean().optional(),
    lineQuantities: z.array(z.object({ orderLineItemId: z.string().min(1), quantity: z.coerce.number().int().positive() })).min(1).max(100),
    requestKey: z.string().min(1).max(160).optional(),
  }).strict(),
]);
const quickNotePrintSchema = z.object({
  destinationId: z.string().min(1).max(160),
  headline: z.string().max(240).optional().default(""),
  note: z.string().max(4000).optional().default(""),
  copies: z.coerce.number().int().min(1).max(25),
  requestKey: z.string().trim().min(1).max(160),
}).strict().refine(v => Boolean(v.headline.trim() || v.note.trim()), 'Enter a headline or note');

function getUserId(user: any): string | undefined {
  return user?.claims?.sub || user?.id;
}

function printRequestKey(req: any) {
  const header=req.header('Idempotency-Key'), body=req.body?.requestKey;
  if (header && body && header!==body) throw new StaffOperationError(400,'Print request keys must match');
  return z.string().trim().min(1).max(160).parse(header ?? body);
}

type DirectPrintProfile = {
  isActive?: boolean | null;
  printAgentId?: string | null;
  supportedDocuments?: string[] | null;
  windowsQueueName?: string | null;
};

// Quick Notes were introduced after existing Traveler printer profiles. A
// mapped, active Traveler profile is therefore a compatible Quick Note
// destination unless an operator has opted into a Quick Note-specific profile.
// Keep Traveler itself explicit so Quick Note-only profiles never become
// Traveler destinations.
function supportsDirectPrintDocument(profile: DirectPrintProfile, document: "traveler" | "quick_note") {
  const supportedDocuments = profile.supportedDocuments ?? [];
  if (supportedDocuments.includes(document)) return true;
  return document === "quick_note"
    && profile.isActive === true
    && supportedDocuments.includes("traveler")
    && Boolean(profile.printAgentId)
    && Boolean(profile.windowsQueueName);
}

function sendError(res: any, error: unknown, fallback: string) {
  if (error instanceof z.ZodError) {
    return res.status(400).json({ success: false, code: "PRINTER_PROFILE_VALIDATION_ERROR", error: "Invalid printer profile data", details: error.errors });
  }
  const status = (error as any)?.statusCode ?? (error as any)?.status ?? 500;
  if (status >= 500) console.error("[PRINTER PROFILES] Error:", error);
  return res.status(status).json({
    success: false,
    code: (error as any)?.code ?? (status === 404 ? "PRINTER_PROFILE_NOT_FOUND" : "PRINTER_PROFILE_ERROR"),
    error: (error as any)?.message ?? fallback,
  });
}

async function getAvailableTravelerDestination(organizationId: string, destinationId: string) {
  const [destination] = await db.select({
    id: printerProfiles.id,
    printAgentId: printerProfiles.printAgentId,
    windowsQueueName: printerProfiles.windowsQueueName,
  }).from(printerProfiles).where(and(
    eq(printerProfiles.id, destinationId),
    eq(printerProfiles.organizationId, organizationId),
    eq(printerProfiles.isActive, true),
    sql`${printerProfiles.supportedDocuments} ? 'traveler'`,
  )).limit(1);
  if (!destination?.printAgentId || !destination.windowsQueueName) return null;

  const [agent] = await db.select({ configuredTravelerPrinterName: localBridgeAgents.configuredTravelerPrinterName,
    knownWindowsQueues: localBridgeAgents.knownWindowsQueues, agentVersion: localBridgeAgents.agentVersion })
    .from(localBridgeAgents)
    .where(and(
      eq(localBridgeAgents.id, destination.printAgentId),
      eq(localBridgeAgents.organizationId, organizationId),
      eq(localBridgeAgents.status, "active"),
    ))
    .limit(1);

  return canAgentServeQueue(agent, destination.windowsQueueName) ? destination : null;
}

async function isValidPrintAgentMapping(organizationId: string, agentId: string, queueName: string | null | undefined): Promise<boolean> {
  if (!queueName) return false;
  const [agent] = await db.select({ configuredTravelerPrinterName: localBridgeAgents.configuredTravelerPrinterName,
    knownWindowsQueues: localBridgeAgents.knownWindowsQueues, agentVersion: localBridgeAgents.agentVersion })
    .from(localBridgeAgents)
    .where(and(eq(localBridgeAgents.id, agentId), eq(localBridgeAgents.organizationId, organizationId), eq(localBridgeAgents.status, "active")))
    .limit(1);
  return canAgentServeQueue(agent, queueName);
}

export function registerPrinterProfileRoutes(
  app: Express,
  middleware: {
    isAuthenticated: any;
    tenantContext: any;
    isAdminOrOwner: any;
    assertInternalUser?: (req: any, res: any) => boolean;
  },
): void {
  const { isAuthenticated, tenantContext, isAdminOrOwner } = middleware;
  const operations = staffOperationsFor(app);
  registerReviewedDirectPrint(operations);
  const admin = (a: {organizationRole?:string|null})=>hasAdminOrOwnerOperationalRole(a.organizationRole ?? '');
  for (const [id,path,read] of [['printing.ticket.destinations','/api/direct-print/production-ticket-destinations',listProductionTicketPrinters],['printing.item_tag.destinations','/api/direct-print/item-tag-destinations',listItemTagDestinations]] as const) operations.register(defineStaffRead({id, description:'Find saved compatible printers.',transports:[{method:'GET',path}],input:z.object({}).strict(),available:()=>true,authorize:()=>{},read:a=>read(a.organizationId)}));
  for(const action of ['create','edit','delete','mark_used'] as const) {
    const profileId=z.string().min(1).max(160);
    const input=action==='create'?z.object({profile:insertPrinterProfileSchema}).strict():action==='edit'?z.object({profileId,profile:updatePrinterProfileSchema}).strict():z.object({profileId}).strict();
    async function load(org:string,i:z.infer<typeof input>,store:Pick<typeof db,'select'>) {
      const all=await store.select().from(printerProfiles).where(eq(printerProfiles.organizationId,org)).orderBy(printerProfiles.id);
      const current='profileId' in i?all.find(p=>p.id===i.profileId):null;
      if('profileId' in i && !current)throw new StaffOperationError(404,'Printer profile not found');
      const profile={...current,...('profile' in i?i.profile:{})};
      if('profile' in i && profile.printAgentId) {const [agent]=await store.select({configuredTravelerPrinterName:localBridgeAgents.configuredTravelerPrinterName,knownWindowsQueues:localBridgeAgents.knownWindowsQueues,agentVersion:localBridgeAgents.agentVersion}).from(localBridgeAgents).where(and(eq(localBridgeAgents.organizationId,org),eq(localBridgeAgents.id,profile.printAgentId),eq(localBridgeAgents.status,'active'))); if(!canAgentServeQueue(agent,profile.windowsQueueName))throw new StaffOperationError(409,'Agent does not report this queue');}
      if ('profile' in i && profile.supportedDocuments?.includes('ups_label') && profile.printerType!=='shipping_label') throw new StaffOperationError(400,'UPS labels require a shipping label printer');
      if(action==='delete' && current) {const [job]=await store.select({id:directPrintJobs.id}).from(directPrintJobs).where(and(eq(directPrintJobs.organizationId,org),eq(directPrintJobs.destinationId,current.id))).limit(1);if(job)throw new StaffOperationError(409,'Deactivate printers with print history instead');}
      return {current,profile,defaults:profile.isDefault?all.filter(p=>p.intendedUse===profile.intendedUse&&p.isDefault).map(p=>p.id):[]};
    }
    operations.register(defineStaffProtected({id:`printing.profiles.${action}`,description:`${action} saved printer profile`,version:'1',effects:[`Update tenant printer configuration (${action}); does not print.`],transports:[{method:action==='delete'?'DELETE':action==='edit'?'PATCH':'POST',path:'/api/printer-profiles'+(action==='create'?'':action==='mark_used'?'/:id/used':'/:id')}],input,available:action==='mark_used'?()=>true:admin,authorize:()=>{},preview:async(a,i,tx)=>{const data=await load(a.organizationId,i,tx??db);return {summary:`${action} ${data.profile.displayName}`,details:data,revision:printDigest(data)};},execute:async(a,i,tx)=>{await load(a.organizationId,i,tx);const repo=new PrinterProfilesRepository(tx);if(action==='create' && 'profile' in i)return repo.createPrinterProfile(a.organizationId,insertPrinterProfileSchema.parse(i.profile),a.userId);if(!('profileId' in i))throw new StaffOperationError(400,'Missing profile');if('profile' in i)return repo.updatePrinterProfile(a.organizationId,i.profileId,updatePrinterProfileSchema.parse(i.profile),a.userId);if(action==='delete')return repo.deletePrinterProfile(a.organizationId,i.profileId);await repo.markPrinterProfileUsed(a.organizationId,i.profileId);return {id:i.profileId};}}));
  }
  for (const action of ['default', 'deactivate'] as const) {
    operations.register(defineStaffProtected({ id: `printing.profiles.${action}`, description: `${action === 'default' ? 'Set the default' : 'Deactivate a'} saved printer profile.`,
      transports: [{ method: 'POST', path: `/api/printer-profiles/:id/${action}` }], input: z.object({ profileId: z.string().min(1).max(160) }).strict(),
      available: actor => hasAdminOrOwnerOperationalRole(actor.organizationRole ?? ''), authorize: () => {}, version: '1',
      effects: [action === 'default' ? 'Replaces the default printer for this intended use.' : 'Removes the profile from active destinations and clears its default flag. Undelivered Quick Notes may require resubmission.'],
      preview: async (actor, input, tx) => {
        const store = tx ?? db;
        const [profile] = await store.select().from(printerProfiles).where(and(eq(printerProfiles.organizationId, actor.organizationId), eq(printerProfiles.id, input.profileId))).limit(1);
        if (!profile) throw new StaffOperationError(404, 'Printer profile not found');
        if (action === 'default' && !profile.isActive) throw new StaffOperationError(400, 'Inactive printer profiles cannot be set as default.');
        const sameUse = action === 'default' ? await store.select({ id: printerProfiles.id, name: printerProfiles.displayName, isDefault: printerProfiles.isDefault }).from(printerProfiles).where(and(eq(printerProfiles.organizationId, actor.organizationId), eq(printerProfiles.intendedUse, profile.intendedUse))).orderBy(printerProfiles.id) : [];
        const details = { profileId: profile.id, name: profile.displayName, active: profile.isActive, intendedUse: profile.intendedUse, default: profile.isDefault, previousDefaults: sameUse.filter(p => p.isDefault) };
        return { summary: `${action === 'default' ? 'Make default' : 'Deactivate'}: ${profile.displayName}`, revision: createHash('sha256').update(JSON.stringify([profile.updatedAt, details, sameUse])).digest('hex'), details };
      }, execute: async (actor, input, tx) => {
        const repo = new PrinterProfilesRepository(tx);
        return action === 'default' ? repo.setDefaultPrinterProfile(actor.organizationId, input.profileId, actor.userId) : repo.deactivatePrinterProfile(actor.organizationId, input.profileId, actor.userId);
      },
    }));
  }
  const noteId = 'printing.quickNote.submit';
  async function noteDestination(organizationId: string, destinationId: string, tx?: StaffOperationTransaction) {
    const store = tx ?? db;
    const query = store.select().from(printerProfiles).where(and(eq(printerProfiles.organizationId, organizationId), eq(printerProfiles.id, destinationId), eq(printerProfiles.isActive, true))).limit(1);
    const [destination] = await (tx ? query.for('share') : query);
    if (!destination || !supportsDirectPrintDocument(destination, "quick_note") || !destination.printAgentId || !destination.windowsQueueName) throw new StaffOperationError(409, 'This Quick Note destination is not available for direct printing.');
    const agentQuery = store.select({ id: localBridgeAgents.id, agentVersion: localBridgeAgents.agentVersion, configuredTravelerPrinterName: localBridgeAgents.configuredTravelerPrinterName, knownWindowsQueues: localBridgeAgents.knownWindowsQueues }).from(localBridgeAgents).where(and(eq(localBridgeAgents.id, destination.printAgentId), eq(localBridgeAgents.organizationId, organizationId), eq(localBridgeAgents.status, 'active'))).limit(1);
    const [agent] = await (tx ? agentQuery.for('share') : agentQuery);
    if (!agent || !supportsQuickNoteAgent(agent.agentVersion)) throw new StaffOperationError(409, "This printer's Windows Print Agent must be updated before it can print Quick Notes.");
    if (!canAgentServeQueue(agent, destination.windowsQueueName)) throw new StaffOperationError(409, 'This Quick Note queue is not reported by the paired Print Agent.');
    return { destination, agentId: agent.id };
  }
  operations.register(defineStaffProtected({ id: noteId, description: 'Submit an explicit Quick Note to a saved physical printer.',
    transports: [{ method: 'POST', path: '/api/direct-print/quick-note' }], input: quickNotePrintSchema, version: '1',
    effects: ['Durably queues the specified number of physical printed copies for the paired agent.'], available: () => true, authorize: () => {},
    preview: async (actor, input, tx) => {
      const { destination, agentId } = await noteDestination(actor.organizationId, input.destinationId, tx);
      const revision = createHash('sha256').update(JSON.stringify([destination.id, destination.displayName, destination.location, agentId, destination.windowsQueueName, destination.receiptWidthMm, destination.trailingFeedMm])).digest('hex');
      return { revision, summary: `Print ${input.copies} Quick Note copies on ${destination.displayName}`, details: { destinationId: destination.id, printer: destination.displayName, location: destination.location, headline: input.headline.trim(), note: input.note.trim(), copies: input.copies } };
    },
    execute: async (actor, input, tx) => {
      const { destination, agentId } = await noteDestination(actor.organizationId, input.destinationId, tx);
      const printContext = { version: 1, queueName: destination.windowsQueueName, headline: input.headline.trim(), body: input.note.trim(), receiptWidthMm: Number(destination.receiptWidthMm) || 80 };
      const [created] = await tx.insert(directPrintJobs).values({ organizationId: actor.organizationId, orderId: null, destinationId: destination.id, agentId, documentType: "quick_note", copies: input.copies, printContext, trailingFeedMm: destination.trailingFeedMm, requestKey: input.requestKey, createdByUserId: actor.userId }).onConflictDoNothing({ target: [directPrintJobs.organizationId, directPrintJobs.requestKey] }).returning();
      const job = created ?? (await tx.select().from(directPrintJobs).where(and(eq(directPrintJobs.organizationId, actor.organizationId), eq(directPrintJobs.requestKey, input.requestKey))).limit(1))[0];
      const context = job?.printContext as typeof printContext | null;
      if (!job || job.documentType !== 'quick_note' || job.createdByUserId !== actor.userId || job.destinationId !== destination.id || job.agentId !== agentId || job.copies !== input.copies || context?.headline !== printContext.headline || context.body !== printContext.body) throw Object.assign(new StaffOperationError(409, 'This key belongs to another print request.'), { code: 'QUICK_NOTE_IDEMPOTENCY_CONFLICT' });
      // The agent polls its durable queue. Never wake a workstation before the review transaction commits.
      return { id: job.id, status: job.status, destination: destination.displayName, duplicate: !created, durablyQueued: true, wake: { status: 'not_published', attempts: 0 } };
    },
  }));

  const assertDirectPrintStaff = (req: any, res: any) => {
    if (middleware.assertInternalUser) return middleware.assertInternalUser(req, res);
    if (req.user?.role !== "customer" && req.user?.accountType !== "PORTAL_CUSTOMER") return true;
    res.status(403).json({ success: false, error: "Staff access required." });
    return false;
  };

  app.get("/api/direct-print/production-ticket-destinations", isAuthenticated, tenantContext, async (req, res) => {
    if (!assertDirectPrintStaff(req, res)) return;
    try {
      res.setHeader("Cache-Control", "private, no-store");
      return res.json({ success: true, data: await operations.read('printing.ticket.destinations',staffActorFromRequest(req),{}) });
    } catch (error) {
      console.error("[PRODUCTION TICKET] Printer discovery failed", error);
      return res.status(503).json({ error: "Could not load production ticket printers. Refresh printers or use Browser Print." });
    }
  });

  app.post("/api/production/jobs/:jobId/direct-print/ticket", isAuthenticated, tenantContext, async (req, res) => {
    try {
      if (!assertDirectPrintStaff(req,res)) return;
      const requestKey = printRequestKey(req);
      const job = await db.transaction(tx => operations.execute('printing.ticket.queue', staffActorFromRequest(req), { ...req.body, jobId:req.params.jobId, requestKey }, tx), { isolationLevel:'repeatable read' }) as {duplicate:boolean};
      return res.status(job.duplicate ? 200 : 202).json({success:true,data:job});
    } catch(error) { return sendError(res,error,'Could not submit print job'); }
  });

  app.get("/api/direct-print/item-tag-destinations", isAuthenticated, tenantContext, async (req, res) => {
    if (!assertDirectPrintStaff(req, res)) return;
    try {
      res.setHeader("Cache-Control", "private, no-store");
      return res.json({ success: true, data: await operations.read('printing.item_tag.destinations',staffActorFromRequest(req),{}) });
    } catch (error) {
      console.error("[ITEM TAG PRINT] Destination lookup failed", error);
      return res.status(503).json({ success: false, error: "Could not load item tag printers. Refresh printers or use Browser Print." });
    }
  });

  app.post("/api/orders/:orderId/direct-print/item-tag", isAuthenticated, tenantContext, async (req, res) => {
    try {
      if (!assertDirectPrintStaff(req,res)) return;
      const requestKey = printRequestKey(req);
      const job = await db.transaction(tx => operations.execute('printing.item_tag.queue', staffActorFromRequest(req), { ...req.body, orderId:req.params.orderId, requestKey }, tx), { isolationLevel:'repeatable read' }) as {duplicate:boolean};
      return res.status(job.duplicate ? 200 : 202).json({success:true,data:job});
    } catch(error) { return sendError(res,error,'Could not submit print job'); }
  });

  app.get('/api/direct-print/jobs/status', isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      if (req.user?.role === 'customer' || req.user?.accountType === 'PORTAL_CUSTOMER') return res.status(403).json({error:'Staff access required.'});
      const ids = z.string().max(17000).parse(req.query.ids).split(',');
      z.array(z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/)).min(1).max(100).parse(ids);
      res.setHeader('Cache-Control','private, no-store');
      return res.json({success:true,data:await listDirectPrintJobDiagnostics(getRequestOrganizationId(req),ids)});
    } catch(error) {return sendError(res,error,'Could not load print job status.');}
  });
  app.get('/api/printer-profiles/print-jobs', isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
    try {
      res.setHeader('Cache-Control','private, no-store');
      return res.json({success:true,data:await listDirectPrintJobDiagnostics(getRequestOrganizationId(req))});
    } catch(error) {return sendError(res,error,'Could not load print history.');}
  });

  app.get("/api/fulfillment/shipping-print-destinations", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(401).json({ error: "Organization required" });
      const documentType = z.union([shippingDocumentTypeSchema, z.literal('ups_label')]).parse(req.query.documentType);
      const destinations = await db.select({ id: printerProfiles.id, displayName: printerProfiles.displayName, location: printerProfiles.location,
        defaultCopies: printerProfiles.defaultCopies, isDefault: printerProfiles.isDefault, agentId: printerProfiles.printAgentId,
        printerType: printerProfiles.printerType,
        queueName: printerProfiles.windowsQueueName, configuredQueueName: localBridgeAgents.configuredTravelerPrinterName,
        knownWindowsQueues: localBridgeAgents.knownWindowsQueues, agentVersion: localBridgeAgents.agentVersion, agentStatus: localBridgeAgents.status }).from(printerProfiles)
        .leftJoin(localBridgeAgents, and(eq(printerProfiles.printAgentId, localBridgeAgents.id), eq(localBridgeAgents.organizationId, organizationId)))
        .where(and(eq(printerProfiles.organizationId, organizationId), eq(printerProfiles.isActive, true), sql`${printerProfiles.supportedDocuments} ? ${documentType}`));
      return res.json({ success: true, data: destinations.map((item) => {
        const unavailableReason = documentType === 'ups_label' && item.printerType !== 'shipping_label' ? 'UPS_LABEL_PRINTER_TYPE'
          : !item.agentId || item.agentStatus !== "active" ? "DIRECT_PRINT_UNAVAILABLE"
          : !(documentType === 'ups_label' ? supportsUpsLabelAgent(item.agentVersion) : supportsShippingDocumentAgent(item.agentVersion)) ? "PRINT_AGENT_UPDATE_REQUIRED"
          : !canAgentServeQueue({ agentVersion: item.agentVersion, configuredTravelerPrinterName: item.configuredQueueName,
            knownWindowsQueues: item.knownWindowsQueues }, item.queueName) ? "PRINT_AGENT_CONFIGURATION_MISMATCH" : null;
        return { id: item.id, displayName: item.displayName, location: item.location, defaultCopies: item.defaultCopies,
          isDefault: item.isDefault, agentVersion: item.agentVersion, available: !unavailableReason, unavailableReason };
      }) });
    } catch (error) { return sendError(res, error, "Could not load shipping print destinations"); }
  });

  app.post("/api/fulfillment/shipments/:shipmentId/direct-print", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      if (!assertDirectPrintStaff(req,res)) return;
      const requestKey = printRequestKey(req);
      const job = await db.transaction(tx => operations.execute('printing.shipping.document', staffActorFromRequest(req), { shipmentId:req.params.shipmentId, request:{...req.body, requestKey}, requestKey }, tx), { isolationLevel:'repeatable read' }) as {duplicate:boolean};
      return res.status(job.duplicate ? 200 : 202).json({success:true,data:job});
    } catch(error) { return sendError(res,error,'Could not submit print job'); }
  });

  app.post('/api/fulfillment/shipments/:shipmentId/ups-labels/:purchaseId/packages/:packageId/direct-print', isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      if (!assertDirectPrintStaff(req,res)) return;
      const requestKey = printRequestKey(req);
      const job = await db.transaction(tx => operations.execute('printing.shipping.ups_label', staffActorFromRequest(req), { ...req.body,...req.params, requestKey }, tx), { isolationLevel:'repeatable read' }) as {duplicate:boolean};
      return res.status(job.duplicate ? 200 : 202).json({success:true,data:job});
    } catch(error) { return sendError(res,error,'Could not submit print job'); }
  });

  app.get("/api/printer-profiles", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ success: false, error: "Missing organization context" });
      const profiles = await storage.listPrinterProfiles(organizationId, {
        activeOnly: req.query.active === "true",
        intendedUse: typeof req.query.intendedUse === "string" ? req.query.intendedUse : undefined,
        printerType: typeof req.query.printerType === "string" ? req.query.printerType : undefined,
      });
      res.json({ success: true, data: profiles });
    } catch (error) {
      sendError(res, error, "Failed to list printer profiles");
    }
  });

  // Direct printing exposes only destination metadata. A browser never receives
  // a raw queue name and can submit only a tenant-owned profile id.
  app.get("/api/direct-print/traveler-destinations", isAuthenticated, tenantContext, async (req: any, res) => {
    const organizationId = getRequestOrganizationId(req);
    if (!organizationId) return res.status(500).json({ success: false, error: "Missing organization context" });
    const destinations = await db.select({ id: printerProfiles.id, displayName: printerProfiles.displayName, location: printerProfiles.location, defaultCopies: printerProfiles.defaultCopies, trailingFeedMm: printerProfiles.trailingFeedMm, isDefault: printerProfiles.isDefault, agentId: printerProfiles.printAgentId, agentName: localBridgeAgents.name, agentStatus: localBridgeAgents.status, lastSeenAt: localBridgeAgents.lastSeenAt, configuredQueueName: localBridgeAgents.configuredTravelerPrinterName, knownWindowsQueues: localBridgeAgents.knownWindowsQueues, agentVersion: localBridgeAgents.agentVersion, queueMapped: printerProfiles.windowsQueueName }).from(printerProfiles).leftJoin(localBridgeAgents, eq(printerProfiles.printAgentId, localBridgeAgents.id)).where(and(eq(printerProfiles.organizationId, organizationId), eq(printerProfiles.isActive, true), sql`${printerProfiles.supportedDocuments} ? 'traveler'`));
    // Realtime wake keeps a durable queue viable while a workstation is
    // temporarily disconnected. `lastSeenAt` is therefore informational,
    // never a gate that makes an otherwise mapped destination unqueueable.
    res.json({ success: true, data: destinations.map((item) => ({ ...item, available: Boolean(item.agentId && item.agentStatus === "active" && canAgentServeQueue({ agentVersion: item.agentVersion, configuredTravelerPrinterName: item.configuredQueueName, knownWindowsQueues: item.knownWindowsQueues }, item.queueMapped)) })) });
  });

  // This preference is intentionally separate from Quick Note destinations:
  // Traveler selection is a per-user, per-organization operational default.
  app.get("/api/direct-print/traveler-preferences", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      const userId = getUserId(req.user);
      if (!organizationId || !userId) return res.status(401).json({ success: false, error: "Authentication is required" });
      const [stored] = await db.select({ settingsJson: listSettings.settingsJson })
        .from(listSettings)
        .where(and(
          eq(listSettings.organizationId, organizationId),
          eq(listSettings.userId, userId),
          eq(listSettings.listKey, TRAVELER_PRINTER_PREFERENCE_LIST_KEY),
        ))
        .limit(1);
      const savedDestinationId = !Array.isArray(stored?.settingsJson) && typeof stored?.settingsJson?.defaultDestinationId === "string"
        ? stored.settingsJson.defaultDestinationId
        : null;
      return res.json({ success: true, data: { defaultDestinationId: savedDestinationId, hasSavedDefault: Boolean(savedDestinationId) } });
    } catch (error) {
      return sendError(res, error, "Could not load your Traveler printer preference");
    }
  });

  app.put("/api/direct-print/traveler-preferences", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      const userId = getUserId(req.user);
      if (!organizationId || !userId) return res.status(401).json({ success: false, error: "Authentication is required" });
      const { defaultDestinationId } = travelerPrinterPreferenceSchema.parse(req.body || {});
      const destination = await getAvailableTravelerDestination(organizationId, defaultDestinationId);
      if (!destination) {
        return res.status(409).json({ success: false, code: "TRAVELER_DESTINATION_UNAVAILABLE", error: "This Traveler destination is not available for your organization." });
      }
      const settingsJson = { defaultDestinationId: destination.id };
      await db.insert(listSettings).values({
        organizationId,
        userId,
        listKey: TRAVELER_PRINTER_PREFERENCE_LIST_KEY,
        settingsJson,
        updatedAt: new Date(),
      }).onConflictDoUpdate({
        target: [listSettings.organizationId, listSettings.userId, listSettings.listKey],
        set: { settingsJson, updatedAt: new Date() },
      });
      return res.json({ success: true, data: { defaultDestinationId: destination.id, hasSavedDefault: true } });
    } catch (error) {
      return sendError(res, error, "Could not save your Traveler printer preference");
    }
  });

  app.post("/api/orders/:orderId/direct-print/traveler", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      if (!assertDirectPrintStaff(req,res)) return;
      const requestKey = printRequestKey(req);
      const job = await db.transaction(tx => operations.execute('printing.traveler.direct_job', staffActorFromRequest(req), { ...req.body, orderId:req.params.orderId, requestKey }, tx), { isolationLevel:'repeatable read' }) as {duplicate:boolean};
      return res.status(job.duplicate ? 200 : 202).json({success:true,data:job});
    } catch(error) { return sendError(res,error,'Could not submit print job'); }
  });

  operations.register(defineStaffRead({ id: 'printing.quickNote.destinations', description: 'Find compatible Quick Note printers in this organization.', transports: [{ method: 'GET', path: '/api/direct-print/quick-note-destinations' }], input: z.object({}).strict(), available: () => true, authorize: () => {}, read: async ({ organizationId }) => {
      const destinations = (await db.select({ id: printerProfiles.id, displayName: printerProfiles.displayName, location: printerProfiles.location, defaultCopies: printerProfiles.defaultCopies, isDefault: printerProfiles.isDefault, isActive: printerProfiles.isActive, supportedDocuments: printerProfiles.supportedDocuments, agentId: localBridgeAgents.id, agentVersion: localBridgeAgents.agentVersion, configuredQueueName: localBridgeAgents.configuredTravelerPrinterName, knownWindowsQueues: localBridgeAgents.knownWindowsQueues, queueMapped: printerProfiles.windowsQueueName }).from(printerProfiles).leftJoin(localBridgeAgents, and(eq(printerProfiles.printAgentId, localBridgeAgents.id), eq(localBridgeAgents.organizationId, organizationId), eq(localBridgeAgents.status, 'active'))).where(and(eq(printerProfiles.organizationId, organizationId), eq(printerProfiles.isActive, true)))).filter((item) => supportsDirectPrintDocument({ isActive: item.isActive, supportedDocuments: item.supportedDocuments, printAgentId: item.agentId, windowsQueueName: item.queueMapped }, "quick_note"));
      return destinations.map((item) => {
        const quickNoteSupported = supportsQuickNoteAgent(item.agentVersion);
        const mapped = Boolean(item.agentId && canAgentServeQueue({ agentVersion: item.agentVersion, configuredTravelerPrinterName: item.configuredQueueName, knownWindowsQueues: item.knownWindowsQueues }, item.queueMapped));
        return { id: item.id, displayName: item.displayName, location: item.location, defaultCopies: item.defaultCopies, isDefault: item.isDefault, agentVersion: item.agentVersion, quickNoteSupported, available: mapped && quickNoteSupported, unavailableReason: !item.agentId || !item.queueMapped ? "DIRECT_PRINT_UNAVAILABLE" : !quickNoteSupported ? "PRINT_AGENT_UPDATE_REQUIRED" : !mapped ? "PRINT_AGENT_CONFIGURATION_MISMATCH" : null };
      });
  } }));
  app.get("/api/direct-print/quick-note-destinations", isAuthenticated, tenantContext, async (req: any, res) => {
    const organizationId = getRequestOrganizationId(req);
    try {
      if (!assertDirectPrintStaff(req, res)) return;
      return res.json({ success: true, data: await operations.read('printing.quickNote.destinations', staffActorFromRequest(req), {}) });
    } catch (error) {
      if (error instanceof StaffOperationError) return sendError(res, error, 'Staff access required');
      const databaseError = error as { code?: unknown; message?: unknown };
      console.error("[QUICK NOTE DESTINATIONS] Failed", {
        operation: "list_quick_note_destinations",
        organizationId,
        code: typeof databaseError?.code === "string" ? databaseError.code : "UNKNOWN",
        message: typeof databaseError?.message === "string" ? databaseError.message : "Unknown database error",
      });
      return res.status(500).json({ success: false, code: "QUICK_NOTE_DESTINATIONS_UNAVAILABLE", error: "Could not load Quick Note destinations." });
    }
  });

  app.post("/api/direct-print/quick-note", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      if (!assertDirectPrintStaff(req, res)) return;
      const header = req.header('Idempotency-Key');
      if (header && req.body?.requestKey && header !== req.body.requestKey) throw new StaffOperationError(400, 'Print request keys must match');
      const actor = staffActorFromRequest(req);
      const job = await db.transaction(tx => operations.execute(noteId, actor, { ...req.body, requestKey: header ?? req.body?.requestKey }, tx)) as { duplicate: boolean };
      return res.status(job.duplicate ? 200 : 202).json({ success: true, data: job });
    } catch (error) { return sendError(res, error, "Failed to queue Quick Note print"); }
  });

  // Pickup tags use the same durable Traveler job and Windows agent. The
  // print-only context is validated against current remaining quantities but
  // never writes fulfillment, order, or line-item state.
  app.post("/api/orders/:orderId/direct-print/pickup-travelers", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      if (!assertDirectPrintStaff(req,res)) return;
      const requestKey = printRequestKey(req);
      const job = await db.transaction(tx => operations.execute('printing.traveler.pickup_job', staffActorFromRequest(req), { ...req.body, orderId:req.params.orderId, requestKey }, tx), { isolationLevel:'repeatable read' }) as {duplicate:boolean};
      return res.status(job.duplicate ? 200 : 202).json({success:true,data:job});
    } catch(error) { return sendError(res,error,'Could not submit print job'); }
  });

  app.post("/api/printer-profiles", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
    try { const data=await db.transaction(tx=>operations.execute('printing.profiles.create',staffActorFromRequest(req),{profile:req.body},tx)); return res.status(201).json({success:true,data}); } catch(error){return sendError(res,error,'Printer profile operation failed');}
  });

  app.patch("/api/printer-profiles/:id", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
    try { const data=await db.transaction(tx=>operations.execute('printing.profiles.edit',staffActorFromRequest(req),{profileId:req.params.id,profile:req.body},tx)); return res.status(200).json({success:true,data}); } catch(error){return sendError(res,error,'Printer profile operation failed');}
  });

  app.post("/api/printer-profiles/:id/test-print", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
    try {
      if (!assertDirectPrintStaff(req,res)) return;
      const requestKey = printRequestKey(req);
      const job = await db.transaction(tx => operations.execute('printing.profiles.test_job', staffActorFromRequest(req), { profileId:req.params.id, requestKey }, tx), { isolationLevel:'repeatable read' }) as {duplicate:boolean};
      return res.status(job.duplicate ? 200 : 202).json({success:true,data:job});
    } catch(error) { return sendError(res,error,'Could not submit print job'); }
  });

  app.get("/api/printer-profiles/:id/test-print/:jobId", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
    const organizationId = getRequestOrganizationId(req);
    const [job] = await db.select({ id: directPrintJobs.id, status: directPrintJobs.status, lastError: directPrintJobs.lastError,
      submittedAt: directPrintJobs.submittedAt, claimedAt: directPrintJobs.claimedAt })
      .from(directPrintJobs).where(and(eq(directPrintJobs.id, req.params.jobId), eq(directPrintJobs.destinationId, req.params.id),
        eq(directPrintJobs.organizationId, organizationId), eq(directPrintJobs.documentType, 'profile_test'))).limit(1);
    if (!job) return res.status(404).json({ code: 'TEST_PRINT_NOT_FOUND', error: 'Test print job not found.' });
    return res.json({ success: true, data: { ...job,
      lastError: job.lastError ? job.lastError.replace(/[\r\n\x00-\x1f]/g, ' ').slice(0, 240) : null } });
  });

  app.post("/api/printer-profiles/:id/default", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ success: false, error: "Missing organization context" });
      const updated = await db.transaction(tx => operations.execute('printing.profiles.default', staffActorFromRequest(req), { profileId: req.params.id }, tx));
      res.json({ success: true, data: updated });
    } catch (error) {
      sendError(res, error, "Failed to set default printer profile");
    }
  });

  app.post("/api/printer-profiles/:id/deactivate", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ success: false, error: "Missing organization context" });
      const updated = await db.transaction(tx => operations.execute('printing.profiles.deactivate', staffActorFromRequest(req), { profileId: req.params.id }, tx));
      res.json({ success: true, data: updated });
    } catch (error) {
      sendError(res, error, "Failed to deactivate printer profile");
    }
  });

  app.delete("/api/printer-profiles/:id", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
    try { const data=await db.transaction(tx=>operations.execute('printing.profiles.delete',staffActorFromRequest(req),{profileId:req.params.id},tx)); return res.status(200).json({success:true,data}); } catch(error){return sendError(res,error,'Printer profile operation failed');}
  });

  app.post("/api/printer-profiles/:id/used", isAuthenticated, tenantContext, async (req: any, res) => {
    try { const data=await db.transaction(tx=>operations.execute('printing.profiles.mark_used',staffActorFromRequest(req),{profileId:req.params.id},tx)); return res.status(200).json({success:true,data}); } catch(error){return sendError(res,error,'Printer profile operation failed');}
  });
}
