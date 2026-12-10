import { printAgentRecentlyAvailable } from './printAgentPresence';
import { createHash } from "node:crypto";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { directPrintJobs, localBridgeAgents, orders, printerProfiles, productionJobs } from "@shared/schema";
import {
  productionTicketPrintContextSchema, type ProductionTicketPrintRequest,
} from "@shared/productionTicketDirectPrint";
import { db } from "../db";
import { isAgentVersionAtLeast, MINIMUM_PRODUCTION_TICKET_AGENT_VERSION } from "../lib/directPrintAgentCapabilities";
import { canAgentServeQueue } from "./printAgentQueueMapping";
import { notifyPrintAgentOfQueuedWork } from "./printAgentWakeDelivery";

export class ProductionTicketPrintError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

function ticketPrinters(organizationId: string, id?: string) {
  return db.select({
    id: printerProfiles.id, displayName: printerProfiles.displayName, location: printerProfiles.location,
    isDefault: printerProfiles.isDefault, queueName: printerProfiles.windowsQueueName,
    trailingFeedMm: printerProfiles.trailingFeedMm, agentId: localBridgeAgents.id, agentName: localBridgeAgents.name,
    agentStatus: localBridgeAgents.status, lastSeenAt: localBridgeAgents.lastSeenAt,
    configuredTravelerPrinterName: localBridgeAgents.configuredTravelerPrinterName,
    knownWindowsQueues: localBridgeAgents.knownWindowsQueues, agentVersion: localBridgeAgents.agentVersion,
    tokenHash: localBridgeAgents.tokenHash, connectionHealth: localBridgeAgents.connectionHealth,
  }).from(printerProfiles).leftJoin(localBridgeAgents, and(eq(localBridgeAgents.id, printerProfiles.printAgentId),
    eq(localBridgeAgents.organizationId, organizationId))).where(and(
    eq(printerProfiles.organizationId, organizationId), eq(printerProfiles.isActive, true),
    eq(printerProfiles.intendedUse, "production_ticket"), eq(printerProfiles.printerType, "production_ticket"),
    sql`${printerProfiles.supportedDocuments} ? 'traveler'`,
    id ? eq(printerProfiles.id, id) : undefined,
  )).orderBy(desc(printerProfiles.isDefault), asc(printerProfiles.displayName));
}

type TicketPrinter = Awaited<ReturnType<typeof ticketPrinters>>[number];

function mappingError(printer: TicketPrinter) {
  if (!printer.agentId || printer.agentStatus !== "active") return "Pair this printer with an active Print Agent.";
  if (!isAgentVersionAtLeast(printer.agentVersion, MINIMUM_PRODUCTION_TICKET_AGENT_VERSION))
    return `Update the paired Print Agent to ${MINIMUM_PRODUCTION_TICKET_AGENT_VERSION} or newer.`;
  if (!canAgentServeQueue(printer, printer.queueName)) return "The agent does not report this Windows printer queue.";
  return null;
}

function availabilityError(printer: TicketPrinter) {
  return mappingError(printer) ?? (!printAgentRecentlyAvailable(printer)
    ? "The paired Print Agent appears offline. Open it on the workstation and refresh printers." : null);
}

export async function listProductionTicketPrinters(organizationId: string) {
  return (await ticketPrinters(organizationId)).map(printer => {
    const { id, displayName, location, agentName, queueName, isDefault } = printer;
    const unavailableReason = availabilityError(printer);
    return { id, displayName, location, agentName, queueName, isDefault, available: !unavailableReason, unavailableReason };
  });
}

export async function queueProductionTicket(
  organizationId: string, productionJobId: string, userId: string,
  request: ProductionTicketPrintRequest, wake = notifyPrintAgentOfQueuedWork,
) {
  const fingerprint = createHash("sha256").update(JSON.stringify(request.ticket)).digest("hex");
  const whereKey = and(eq(directPrintJobs.organizationId, organizationId), eq(directPrintJobs.requestKey, request.requestKey));
  const getExisting = async () => (await db.select().from(directPrintJobs).where(whereKey).limit(1))[0];
  const receipt = (job: typeof directPrintJobs.$inferSelect, duplicate: boolean) => {
    const context = productionTicketPrintContextSchema.safeParse(job.printContext);
    if (job.documentType !== "production_ticket" || !context.success ||
        context.data.productionJobId !== productionJobId || context.data.fingerprint !== fingerprint ||
        job.createdByUserId !== userId || job.destinationId !== request.destinationId) {
      throw new ProductionTicketPrintError(409, "This request belongs to a different print. Check the queue before preparing another ticket.");
    }
    return { id: job.id, status: job.status, duplicate, lastError: job.lastError };
  };
  const existing = await getExisting();
  if (existing) return receipt(existing, true);

  const [[printer], [job]] = await Promise.all([
    ticketPrinters(organizationId, request.destinationId),
    db.select({ orderId: orders.id }).from(productionJobs)
      .innerJoin(orders, and(eq(productionJobs.orderId, orders.id), eq(orders.organizationId, organizationId)))
      .where(and(eq(productionJobs.organizationId, organizationId), eq(productionJobs.id, productionJobId))).limit(1),
  ]);
  if (!job) throw new ProductionTicketPrintError(404, "Production job not found.");
  if (!printer) throw new ProductionTicketPrintError(409, "Choose an active Production Ticket printer or use Browser Print.");
  const error = availabilityError(printer);
  if (error || !printer.agentId || !printer.queueName || !printer.tokenHash)
    throw new ProductionTicketPrintError(409, error ?? "The selected printer is unavailable.");

  const [created] = await db.insert(directPrintJobs).values({
    organizationId, orderId: job.orderId, destinationId: printer.id, agentId: printer.agentId, copies: 1,
    documentType: "production_ticket", trailingFeedMm: printer.trailingFeedMm, requestKey: request.requestKey,
    createdByUserId: userId, printContext: { productionJobId, queueName: printer.queueName, fingerprint, ticket: request.ticket },
  }).onConflictDoNothing({ target: [directPrintJobs.organizationId, directPrintJobs.requestKey] }).returning();
  const confirmed = created ?? await getExisting();
  if (!confirmed) throw new ProductionTicketPrintError(503, "Print request could not be confirmed. Retry the same request.");
  const response = receipt(confirmed, !created);
  if (created) await wake(printer.tokenHash).catch(() => console.warn("[PRODUCTION TICKET] Agent wake unavailable; job remains queued."));
  return response;
}

export async function readProductionTicketPrintContext(job: typeof directPrintJobs.$inferSelect) {
  const context = productionTicketPrintContextSchema.safeParse(job.printContext);
  if (!context.success) return null;
  const [printer] = await ticketPrinters(job.organizationId, job.destinationId);
  if (!printer || printer.agentId !== job.agentId || printer.queueName !== context.data.queueName || mappingError(printer))
    return null;
  return context.data;
}
