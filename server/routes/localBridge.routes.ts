import { readProductionTicketPrintContext } from "../services/productionTicketDirectPrint";
import crypto from "crypto";
import { bridgeConnectionSchema } from "@shared/printBridgeConnection";
import { FulfillmentHttpError } from "../services/fulfillment/types";
import { renderUpsLabelImage } from "../services/ups/upsLabelRendering";
import path from "path";
import fs from "fs";
import archiver from "archiver";
import type { Express } from "express";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db";
import { ObjectStorageService } from "../objectStorage";
import { auditLogs, customers, directPrintJobs, localBridgeAgents, localFileCopyJobs, localFileDestinations, lineItemFiles, orders, printerProfiles, productionRuns } from "@shared/schema";
import { getRequestOrganizationId } from "../tenantContext";
import { getOrderTravelerSource } from "../services/orderTravelerSourceService";
import { buildClaimedTravelerWebUrl, getCanonicalTravelerWebOrigin } from "../lib/directTravelerPrintUrl";
import { getPublicWebOrigin } from "../lib/appRuntimeConfig";
import { getPrintAgentRealtimeConfiguration } from "../services/printAgentWake";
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
  app.post("/api/local-bridge/admin/agents", ...admin, async (req: any, res) => { const organizationId = getRequestOrganizationId(req); const rawToken = crypto.randomBytes(32).toString("base64url"); const [agent] = await db.insert(localBridgeAgents).values({ organizationId, name: String(req.body?.name || "Local Bridge"), tokenHash: tokenHash(rawToken), status: "active" }).returning(); res.json({ success: true, data: { agent, token: rawToken } }); });
  // Tokens are never returned. Revoked identities remain visible for audit
  // and for comparing historical registrations with current installations.
  app.get("/api/local-bridge/admin/agents", ...admin, async (req: any, res) => {
    const organizationId = getRequestOrganizationId(req);
    const [agents, profiles, outstanding, copyJobs] = await Promise.all([
      db.select({ id: localBridgeAgents.id, name: localBridgeAgents.name, status: localBridgeAgents.status,
        connectionHealth: localBridgeAgents.connectionHealth, machineLabel: localBridgeAgents.machineLabel, agentVersion: localBridgeAgents.agentVersion,
        configuredTravelerPrinterName: localBridgeAgents.configuredTravelerPrinterName,
        knownWindowsQueues: localBridgeAgents.knownWindowsQueues, inventoryReportedAt: localBridgeAgents.inventoryReportedAt,
        lastSeenAt: localBridgeAgents.lastSeenAt, createdAt: localBridgeAgents.createdAt, revokedAt: localBridgeAgents.revokedAt,
      }).from(localBridgeAgents).where(eq(localBridgeAgents.organizationId, organizationId)).orderBy(desc(localBridgeAgents.updatedAt)),
      db.select({ id: printerProfiles.id, printAgentId: printerProfiles.printAgentId, displayName: printerProfiles.displayName,
        windowsQueueName: printerProfiles.windowsQueueName, isActive: printerProfiles.isActive,
      }).from(printerProfiles).where(eq(printerProfiles.organizationId, organizationId)),
      db.select({ agentId: directPrintJobs.agentId, count: sql<number>`count(*)::int` }).from(directPrintJobs)
        .where(and(eq(directPrintJobs.organizationId, organizationId), inArray(directPrintJobs.status, ["queued", "claimed", "rendering"])))
        .groupBy(directPrintJobs.agentId),
      db.select({ agentId: localFileCopyJobs.claimedByAgentId, count: sql<number>`count(*)::int` }).from(localFileCopyJobs)
        .where(and(eq(localFileCopyJobs.organizationId, organizationId), eq(localFileCopyJobs.status, "claimed")))
        .groupBy(localFileCopyJobs.claimedByAgentId),
    ]);
    res.json({ success: true, data: agents.map(agent => ({ ...agent,
      servesMultipleQueues: supportsMultiQueueAgent(agent.agentVersion),
      profiles: profiles.filter(profile => profile.printAgentId === agent.id),
      outstandingPrintJobs: outstanding.find(row => row.agentId === agent.id)?.count ?? 0,
      outstandingCopyJobs: copyJobs.find(row => row.agentId === agent.id)?.count ?? 0,
    })) });
  });
  app.get("/api/local-bridge/admin/agents/:id/replacement-preview", ...admin, async (req: any, res) => {
    const organizationId = getRequestOrganizationId(req);
    const targetId = String(req.query.targetAgentId || "");
    const [source, target] = await Promise.all([req.params.id, targetId].map(async id =>
      (await db.select().from(localBridgeAgents).where(and(eq(localBridgeAgents.id, id),
        eq(localBridgeAgents.organizationId, organizationId))).limit(1))[0]));
    if (!source || !target || source.id === target.id || target.status !== "active")
      return res.status(409).json({ error: "Choose a different active Print Agent in this organization." });
    const [profiles, pending] = await Promise.all([
      db.select({ id: printerProfiles.id, displayName: printerProfiles.displayName,
        windowsQueueName: printerProfiles.windowsQueueName, isActive: printerProfiles.isActive })
        .from(printerProfiles).where(and(eq(printerProfiles.organizationId, organizationId), eq(printerProfiles.printAgentId, source.id))),
      db.select({ id: directPrintJobs.id }).from(directPrintJobs).where(and(eq(directPrintJobs.organizationId, organizationId),
        eq(directPrintJobs.agentId, source.id), inArray(directPrintJobs.status, ["queued", "claimed", "rendering"]))),
    ]);
    return res.json({ success: true, data: { sourceId: source.id, targetId: target.id,
      profiles: profiles.map(profile => ({ ...profile, targetHasQueue: canAgentServeQueue(target, profile.windowsQueueName) })),
      outstandingPrintJobs: pending.length,
      warning: pending.length ? "Existing unfinished jobs remain assigned to the old agent. Resolve those jobs before retiring it." : null,
    } });
  });
  app.post("/api/local-bridge/admin/agents/:id/reassign-profiles", ...admin, async (req: any, res) => {
    const parsed = z.object({ targetAgentId: z.string().uuid(), expectedProfileIds: z.array(z.string().uuid()).max(100) }).strict().safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Select a replacement agent and refresh the profile preview." });
    const organizationId = getRequestOrganizationId(req);
    try {
      const reassigned = await db.transaction(async tx => {
        const [source, target] = await Promise.all([req.params.id, parsed.data.targetAgentId].map(async id =>
          (await tx.select().from(localBridgeAgents).where(and(eq(localBridgeAgents.id, id),
            eq(localBridgeAgents.organizationId, organizationId))).limit(1))[0]));
        if (!source || !target || source.id === target.id || target.status !== "active")
          throw Object.assign(new Error("Choose a different active Print Agent in this organization."), { statusCode: 409 });
        const profiles = await tx.select().from(printerProfiles).where(and(eq(printerProfiles.organizationId, organizationId),
          eq(printerProfiles.printAgentId, source.id))).for("update");
        if (profiles.length !== parsed.data.expectedProfileIds.length ||
          profiles.some(profile => !parsed.data.expectedProfileIds.includes(profile.id)))
          throw Object.assign(new Error("Printer assignments changed. Refresh the replacement preview."), { statusCode: 409 });
        const unsupported = profiles.find(profile => !canAgentServeQueue(target, profile.windowsQueueName));
        if (unsupported) throw Object.assign(new Error(`The replacement workstation has not reported Windows queue “${unsupported.windowsQueueName}”. Install that queue there and refresh its agent before reassigning.`), { statusCode: 409 });
        for (const profile of profiles) {
          await tx.update(printerProfiles).set({ printAgentId: target.id, updatedAt: new Date() })
            .where(and(eq(printerProfiles.id, profile.id), eq(printerProfiles.organizationId, organizationId)));
          await tx.insert(auditLogs).values({ organizationId, userId: req.user?.claims?.sub ?? req.user?.id ?? null,
            actionType: "PRINT_PROFILE_AGENT_REASSIGNED", entityType: "printer_profile", entityId: profile.id,
            entityName: profile.displayName, description: "Future print jobs reassigned to a paired workstation.",
            oldValues: { printAgentId: source.id, windowsQueueName: profile.windowsQueueName },
            newValues: { printAgentId: target.id, windowsQueueName: profile.windowsQueueName },
          } as typeof auditLogs.$inferInsert);
        }
        return profiles.length;
      });
      return res.json({ success: true, data: { reassignedProfiles: reassigned, futureJobsOnly: true } });
    } catch (error: any) {
      return res.status(error?.statusCode ?? 500).json({ error: error?.statusCode ? error.message : "Could not reassign printer profiles." });
    }
  });
  app.post("/api/local-bridge/admin/agents/:id/revoke", ...admin, async (req: any, res) => {
    const organizationId = getRequestOrganizationId(req);
    const [outstanding] = await db.select({ id: directPrintJobs.id }).from(directPrintJobs)
      .where(and(eq(directPrintJobs.organizationId, organizationId), eq(directPrintJobs.agentId, req.params.id),
        inArray(directPrintJobs.status, ["queued", "claimed", "rendering"]))).limit(1);
    if (outstanding) return res.status(409).json({ error: "This agent has unfinished print jobs. Resolve them before retiring its identity." });
    const [copyJob, profile] = await Promise.all([
      db.select({ id: localFileCopyJobs.id }).from(localFileCopyJobs).where(and(eq(localFileCopyJobs.organizationId, organizationId),
        eq(localFileCopyJobs.claimedByAgentId, req.params.id), eq(localFileCopyJobs.status, "claimed"))).limit(1),
      db.select({ id: printerProfiles.id }).from(printerProfiles).where(and(eq(printerProfiles.organizationId, organizationId),
        eq(printerProfiles.printAgentId, req.params.id))).limit(1),
    ]);
    if (copyJob.length || profile.length) return res.status(409).json({ error: "This agent still owns a claimed local-copy job or printer profile. Resolve those assignments before retiring it." });
    const [revoked] = await db.update(localBridgeAgents).set({ status: "revoked", revokedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(localBridgeAgents.id, req.params.id), eq(localBridgeAgents.organizationId, organizationId), eq(localBridgeAgents.status, "active"))).returning({ id: localBridgeAgents.id });
    if (!revoked) return res.status(404).json({ error: "Active Print Agent not found." });
    res.json({ success: true, data: {} });
  });
  app.post("/api/local-bridge/admin/destinations", ...admin, async (req: any, res) => {
    const organizationId = getRequestOrganizationId(req); const customerId = String(req.body?.customerId || ""); const localPath = String(req.body?.localPath || "").trim();
    if (!customerId || !localPath) return res.status(400).json({ success: false, error: "customerId and localPath are required" });
    const [customer] = await db.select({ id: customers.id }).from(customers).where(and(eq(customers.id, customerId), eq(customers.organizationId, organizationId))).limit(1);
    if (!customer) return res.status(404).json({ success: false, error: "Customer not found" });
    const [existing] = await db.select({ id: localFileDestinations.id }).from(localFileDestinations).where(and(eq(localFileDestinations.organizationId, organizationId), eq(localFileDestinations.customerId, customerId), eq(localFileDestinations.destinationType, "customer_art_folder"))).orderBy(desc(localFileDestinations.updatedAt)).limit(1);
    const [destination] = existing
      ? await db.update(localFileDestinations).set({ localPath, enabled: req.body?.enabled !== false, updatedAt: new Date() }).where(eq(localFileDestinations.id, existing.id)).returning()
      : await db.insert(localFileDestinations).values({ organizationId, customerId, localPath, destinationType: "customer_art_folder", enabled: req.body?.enabled !== false }).returning();
    res.json({ success: true, data: destination });
  });
  app.delete("/api/local-bridge/admin/destinations", ...admin, async (req: any, res) => {
    const organizationId = getRequestOrganizationId(req); const customerId = String(req.body?.customerId || "");
    if (!customerId) return res.status(400).json({ success: false, error: "customerId is required" });
    const [customer] = await db.select({ id: customers.id }).from(customers).where(and(eq(customers.id, customerId), eq(customers.organizationId, organizationId))).limit(1);
    if (!customer) return res.status(404).json({ success: false, error: "Customer not found" });
    const updated = await db.update(localFileDestinations).set({ enabled: false, updatedAt: new Date() }).where(and(eq(localFileDestinations.organizationId, organizationId), eq(localFileDestinations.customerId, customerId), eq(localFileDestinations.destinationType, "customer_art_folder"))).returning();
    res.json({ success: true, data: updated[0] ?? null });
  });
  app.get("/api/local-bridge/admin/destinations", ...admin, async (req: any, res) => { const organizationId = getRequestOrganizationId(req); const customerId = String(req.query.customerId || ""); if (!customerId) return res.status(400).json({ error: "customerId is required" }); const [destination] = await db.select().from(localFileDestinations).where(and(eq(localFileDestinations.organizationId, organizationId), eq(localFileDestinations.customerId, customerId), eq(localFileDestinations.destinationType, "customer_art_folder"))).orderBy(desc(localFileDestinations.updatedAt)).limit(1); res.json({ success: true, data: destination ?? null }); });
  app.get("/api/local-bridge/admin/jobs", ...admin, async (req: any, res) => { const organizationId = getRequestOrganizationId(req); res.json({ success: true, data: await db.select().from(localFileCopyJobs).where(eq(localFileCopyJobs.organizationId, organizationId)).limit(50) }); });
  app.get("/api/local-bridge/admin/agent-package", ...admin, async (_req: any, res) => { const dir = [path.resolve(process.cwd(), "dist/local-bridge-agent"), path.resolve(process.cwd(), "local-bridge-agent")].find(fs.existsSync); if (!dir) return res.status(404).json({ error: "Agent package unavailable" }); res.attachment("printershero-local-bridge-agent-v1.zip"); const zip = archiver("zip"); zip.pipe(res); zip.directory(dir, "printershero-local-bridge-agent"); await zip.finalize(); });
  app.get("/api/local-bridge/admin/traveler-print-agent-package", ...admin, async (_req: any, res) => {
    const packagePath = [
      path.resolve(process.cwd(), "dist", "print-agent", travelerPrintAgentPackageName),
      path.resolve(process.cwd(), "server", "assets", "print-agent", travelerPrintAgentPackageName),
    ].find(fs.existsSync);
    if (!packagePath) return res.status(404).json({ error: "PrintersHero Print Agent package unavailable" });
    return res.download(packagePath, "PrintersHero-Print-Agent-win-x64.zip");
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
    await db.update(localBridgeAgents).set({ lastSeenAt: new Date(), machineLabel: String(req.body?.name || agent.name),
      agentVersion, ...(inventory ? { knownWindowsQueues: inventory, inventoryReportedAt: new Date() } : {}),
      ...(health?.success ? { connectionHealth: { ...health.data, reportedAt: new Date().toISOString() } } : {}),
      updatedAt: new Date() }).where(eq(localBridgeAgents.id, agent.id));
    const [pending] = await db.select({ id: directPrintJobs.id }).from(directPrintJobs).where(and(
      eq(directPrintJobs.organizationId, agent.organizationId), eq(directPrintJobs.agentId, agent.id),
      eq(directPrintJobs.status, 'queued'), inArray(directPrintJobs.documentType, supportedBridgeJobTypes(agentVersion)))).limit(1);
    res.json({ success: true, data: { status: "active", agentVersion, hasPendingDirectPrintJobs: !!pending } });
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
  app.get("/api/local-bridge/direct-print/jobs", bridgeAuth, async (req: any, res) => { const agent = req.bridgeAgent; await recordBridgeActivity(agent.id); const rows = await db.select({ id: directPrintJobs.id, orderId: directPrintJobs.orderId, documentType: directPrintJobs.documentType, printContext: sql`case when ${directPrintJobs.documentType} in ('production_ticket', 'quick_note') then null else ${directPrintJobs.printContext} end`, copies: directPrintJobs.copies, printNote: directPrintJobs.printNote, trailingFeedMm: directPrintJobs.trailingFeedMm, queueName: sql`case when ${directPrintJobs.documentType} = 'quick_note' then null else ${printerProfiles.windowsQueueName} end`, destinationName: printerProfiles.displayName, location: printerProfiles.location }).from(directPrintJobs).innerJoin(printerProfiles, and(eq(directPrintJobs.destinationId, printerProfiles.id), eq(printerProfiles.organizationId, agent.organizationId))).where(and(eq(directPrintJobs.organizationId, agent.organizationId), eq(directPrintJobs.agentId, agent.id), eq(directPrintJobs.status, "queued"), inArray(directPrintJobs.documentType, supportedBridgeJobTypes(agent.agentVersion)))).limit(10); res.json({ success: true, data: rows }); });
  app.post("/api/local-bridge/direct-print/jobs/:id/claim", bridgeAuth, async (req: any, res) => {
    let canonicalWebOrigin: string; try { canonicalWebOrigin = getCanonicalTravelerWebOrigin(getPublicWebOrigin()); } catch (error: any) { return res.status(503).json({ error: error?.message || "Print web application origin is unavailable." }); }

    const agent = req.bridgeAgent;
    const [job] = await db.update(directPrintJobs).set({ status: "claimed", claimedAt: new Date(), attempts: sql`${directPrintJobs.attempts} + 1`, updatedAt: new Date() }).where(and(eq(directPrintJobs.id, req.params.id), eq(directPrintJobs.organizationId, agent.organizationId), eq(directPrintJobs.agentId, agent.id), eq(directPrintJobs.status, "queued"), inArray(directPrintJobs.documentType, supportedBridgeJobTypes(agent.agentVersion)))).returning();
    if (!job) return res.status(409).json({ error: "Print job is no longer available" });
    await recordBridgeActivity(agent.id);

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
    const [destination] = await db.select({ windowsQueueName: printerProfiles.windowsQueueName }).from(printerProfiles).where(and(eq(printerProfiles.id, job.destinationId), eq(printerProfiles.organizationId, agent.organizationId))).limit(1);
    let travelerUrl: string;
    switch (job.documentType) {
      case "traveler":
      case "pickup_traveler":
        if (!job.orderId) return res.status(409).json({ error: "Traveler print job is missing its order" });
        travelerUrl = buildClaimedTravelerWebUrl(canonicalWebOrigin, job.orderId, job.id); break;
      case "packing_slip":
      case "shipment_manifest":
      case "package_ticket": travelerUrl = `${canonicalWebOrigin}/print-agent/documents/${encodeURIComponent(job.id)}`; break;
      case "ups_label": travelerUrl = `${canonicalWebOrigin}/print-agent/documents/${encodeURIComponent(job.id)}`; break;
      case "profile_test": travelerUrl = `${canonicalWebOrigin}/print-agent/documents/${encodeURIComponent(job.id)}`; break;
      default: return res.status(409).json({ error: "Unsupported print document type" });
    }
    return res.json({
      success: true,
      data: {
        ...job,
        queueName: destination?.windowsQueueName ?? null,
        travelerUrl,
      },
    });
  });
  // This endpoint is deliberately job-scoped: it returns the exact source
  // consumed by the existing React Traveler page, never an arbitrary URL or
  // file. A claimed job is the only way an agent credential can read it.
  app.get("/api/local-bridge/direct-print/jobs/:id/traveler", bridgeAuth, async (req: any, res) => { try { const agent = req.bridgeAgent; const [job] = await db.select({ orderId: directPrintJobs.orderId, documentType: directPrintJobs.documentType, printContext: directPrintJobs.printContext }).from(directPrintJobs).where(and(eq(directPrintJobs.id, req.params.id), eq(directPrintJobs.agentId, agent.id), eq(directPrintJobs.organizationId, agent.organizationId), eq(directPrintJobs.status, "claimed"), inArray(directPrintJobs.documentType, ["traveler", "pickup_traveler"]))).limit(1); if (!job || !job.orderId || !["traveler", "pickup_traveler"].includes(job.documentType)) return res.status(404).json({ error: "Print job not claimed" }); const context = job.documentType === "pickup_traveler" ? pickupTravelerContext(job.printContext) : null; if (job.documentType === "pickup_traveler" && !context) return res.status(409).json({ error: "Pickup traveler print context is unavailable" }); const traveler = await (context ? getOrderTravelerSource(agent.organizationId, job.orderId, context) : getOrderTravelerSource(agent.organizationId, job.orderId)); if (!traveler) return res.status(404).json({ error: "Order not found" }); res.json({ success: true, data: traveler }); } catch (error: any) { const status = Number(error?.status) || 500; if (status >= 500) console.error("[PICKUP TRAVELER] Source read failed", error); return res.status(status).json({ error: status < 500 ? error.message : "Could not load Traveler" }); } });

  async function readClaimedItemTag(agent: { id: string; organizationId: string }, id: string) {
    const [job] = await db.select().from(directPrintJobs).where(and(
      eq(directPrintJobs.id, id), eq(directPrintJobs.agentId, agent.id),
      eq(directPrintJobs.organizationId, agent.organizationId), eq(directPrintJobs.status, "claimed"),
      eq(directPrintJobs.documentType, "item_tag"),
    )).limit(1);
    const context = itemTagPrintContextSchema.safeParse(job?.printContext);
    return job?.orderId && context.success ? { orderId: job.orderId, context: context.data } : null;
  }

  app.get("/api/local-bridge/direct-print/jobs/:id/item-tag", bridgeAuth, async (req: any, res) => {
    try {
      const { organizationId } = req.bridgeAgent;
      const job = await readClaimedItemTag(req.bridgeAgent, req.params.id);
      if (!job) return res.status(404).json({ error: "Item tag job is not claimed by this agent." });
      const source = await getOrderTravelerSource(organizationId, job.orderId);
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
      if (!supportsProfileTestAgent(agent.agentVersion)) return res.status(409).json({ error: 'Print Agent 1.0.27 or newer required.' });
      const [profile] = await db.select({ displayName: printerProfiles.displayName, printerType: printerProfiles.printerType,
        windowsQueueName: printerProfiles.windowsQueueName, receiptWidthMm: printerProfiles.receiptWidthMm })
        .from(printerProfiles).where(and(eq(printerProfiles.id, testJob.destinationId), eq(printerProfiles.organizationId, agent.organizationId))).limit(1);
      if (!profile || !canAgentServeQueue(agent, profile.windowsQueueName)) return res.status(409).json({ error: 'Test print queue is not in the paired agent inventory. Update the agent or choose a reported queue.' });
      const mediaKind = profile.printerType === 'shipping_label' ? 'label' : profile.printerType === 'production_ticket' ? 'receipt' : 'document';
      res.setHeader('Cache-Control', 'private, no-store');
      return res.json({ success: true, data: { jobId: testJob.id, documentType: 'profile_test', profileName: profile.displayName,
        workstation: agent.machineLabel ?? agent.name, queueName: profile.windowsQueueName, createdAt: testJob.createdAt,
        mediaKind, receiptWidthMm: Number(profile.receiptWidthMm) || 80 } });
    }
    const [upsJob] = await db.select().from(directPrintJobs).where(and(eq(directPrintJobs.id, req.params.jobId),
      eq(directPrintJobs.agentId, agent.id), eq(directPrintJobs.organizationId, agent.organizationId),
      eq(directPrintJobs.status, 'claimed'), eq(directPrintJobs.documentType, 'ups_label'))).limit(1);
    if (upsJob) {
      if (!supportsUpsLabelAgent(agent.agentVersion)) return res.status(409).json({ error: 'Print Agent 1.0.26 or newer required.' });
      const context = upsJob.printContext as { shipmentId?: unknown; purchaseId?: unknown; packageId?: unknown } | null;
      if (typeof context?.shipmentId !== 'string' || typeof context.purchaseId !== 'string' || typeof context.packageId !== 'string')
        return res.status(404).json({ error: 'UPS label print context is unavailable.' });
      const history = await getUpsLabelHistory(agent.organizationId, context.shipmentId);
      const purchase = history.find(row => row.id === context.purchaseId);
      if (purchase?.status !== 'PURCHASED' || purchase.environment !== 'live' ||
        !purchase.labels.some(label => label.packageId === context.packageId && label.trackingNumber.toUpperCase() !== '1ZXXXXXXXXXXXXXXXX'))
        return res.status(409).json({ error: 'Only verified live UPS labels can be printed.' });
      const label = await readUpsPackageLabel(agent.organizationId, context.shipmentId, context.purchaseId, context.packageId);
      res.setHeader('Cache-Control', 'private, no-store');
      try {
      const rendered = await renderUpsLabelImage(label.bytes);
      return res.json({ success: true, data: { jobId: upsJob.id, documentType: 'ups_label',
        purchaseId: context.purchaseId, packageId: context.packageId, trackingNumber: label.trackingNumber,
        labelFormat: 'PNG', labelBase64: rendered.bytes.toString('base64'), copies: upsJob.copies } });
      } catch (error) {
        return res.status(error instanceof FulfillmentHttpError ? error.status : 500).json({ error: error instanceof FulfillmentHttpError ? error.message : 'UPS label rendering failed. Download original evidence for review.' });
      }
    }
    if (!supportsShippingDocumentAgent(agent.agentVersion)) return res.status(409).json({ error: "Print Agent update required" });
    const [job] = await db.select().from(directPrintJobs).where(and(eq(directPrintJobs.id, req.params.jobId),
      eq(directPrintJobs.agentId, agent.id), eq(directPrintJobs.organizationId, agent.organizationId), eq(directPrintJobs.status, "claimed"),
      inArray(directPrintJobs.documentType, ["packing_slip", "shipment_manifest", "package_ticket"]))).limit(1);
    const parsedContext = shippingPrintContextSchema.safeParse(job?.printContext);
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
