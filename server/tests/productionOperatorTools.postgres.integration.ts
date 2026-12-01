import { afterAll, beforeAll, expect, jest, test } from "@jest/globals";
import { createHash, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { db, pool } from "../db";
import { auditLogs, directPrintJobs, inventoryAdjustments, localBridgeAgents, materials, orders,
  organizations, printerProfiles, productionJobs, users } from "@shared/schema";
import { DEFAULT_TICKET_TEMPLATE } from "@shared/productionTicket";
import { type ProductionTicketSnapshot } from "@shared/productionTicketDirectPrint";
import { safeTestDatabaseUrl } from "./helpers/safeTestDatabase";

const url = safeTestDatabaseUrl({ TEST_DATABASE_URL: process.env.TEST_DATABASE_URL });
if (!url || url !== process.env.DATABASE_URL || !["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname))
  throw new Error("Disposable PostgreSQL required.");
const wake = jest.fn(async () => ({ published: true, attempts: 1 }));
jest.unstable_mockModule("../services/printAgentWake", () => ({
  publishPrintAgentWake: wake, getPrintAgentRealtimeConfiguration: () => null,
}));
const { registerProductionJobsRoutes } = await import("../routes/productionJobs.routes");
const { registerLocalBridgeRoutes } = await import("../routes/localBridge.routes");
const { registerPrinterProfileRoutes } = await import("../routes/printerProfiles.routes");

const org = randomUUID(), otherOrg = randomUUID(), actor = randomUUID(), agent = randomUUID(), otherAgent = randomUUID();
const orderId = randomUUID(), productionJob = randomUUID(), printer = randomUUID();
const bottle = randomUUID(), cartridge = randomUUID(), untracked = randomUUID();
const token = "synthetic-" + randomUUID(), otherToken = "synthetic-" + randomUUID();
const tokenHash = (value: string) => createHash("sha256").update(value).digest("hex");
const queue = "QA Thermal";
const machine = "Fixture Flatbed";
const originalOrigin = process.env.APP_PUBLIC_WEB_ORIGIN;
const app = express();
app.use(express.json());
const middleware = {
  isAuthenticated: (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (!req.header("x-staff")) return res.sendStatus(401);
    Object.assign(req, { user: { id: actor, role: req.header("x-staff") === "portal" ? "customer" : "employee" } });
    next();
  },
  tenantContext: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    Object.assign(req, { organizationId: req.header("x-foreign") ? otherOrg : org });
    next();
  },
  isAdminOrOwner: (_req: express.Request, _res: express.Response, next: express.NextFunction) => next(),
  assertInternalUser: (req: express.Request, res: express.Response) => {
    if ((req.user as { role: string }).role === "customer") { res.sendStatus(403); return false; }
    return true;
  },
};
registerProductionJobsRoutes(app, middleware);
registerPrinterProfileRoutes(app, middleware);
registerLocalBridgeRoutes(app, { ...middleware, requireOrgOwnerAdmin: middleware.isAdminOrOwner });
const api = request(app);
const employee = { "x-staff": "employee" };
const ticketUrl = `/api/production/jobs/${productionJob}/direct-print/ticket`;
const printerUrl = "/api/direct-print/production-ticket-destinations";
const inkUrl = "/api/production/ink-issues";
const agentUrl = "/api/local-bridge/direct-print/jobs";
const ticket = (reason: ProductionTicketSnapshot["reason"]): ProductionTicketSnapshot => ({
  reason, rows: [
    { key: "orderNumber", label: "Order #", value: "QA-741", format: DEFAULT_TICKET_TEMPLATE.fields.orderNumber },
    { key: "quantity", label: "Qty", value: reason === "partial" ? "20 of 30" : "30", format: DEFAULT_TICKET_TEMPLATE.fields.quantity },
  ], reprintCount: reason === "reprint" ? 1 : 0, artworkSets: [],
});
const print = (reason: ProductionTicketSnapshot["reason"], key = randomUUID()) =>
  api.post(ticketUrl).set(employee).set("Idempotency-Key", key).send({ destinationId: printer, requestKey: key, ticket: ticket(reason) });
const stock = async (id: string) => Number((await db.select().from(materials).where(eq(materials.id, id)))[0].stockQuantity);

beforeAll(async () => {
  process.env.APP_PUBLIC_WEB_ORIGIN = "https://dev.printershero.com";
  const settings = sql`${JSON.stringify({ preferences: { production: { printerOptionsByStation: { flatbed: [machine] } } } })}::jsonb`;
  await db.insert(organizations).values([
    { id: org, slug: org, name: "QA production", settings },
    { id: otherOrg, slug: otherOrg, name: "Foreign tenant", settings },
  ]);
  await db.insert(users).values({ id: actor, role: "employee" });
  await db.insert(orders).values({ id: orderId, organizationId: org, orderNumber: "QA-741", createdByUserId: actor });
  await db.insert(productionJobs).values({ id: productionJob, organizationId: org, orderId, stationKey: "flatbed", status: "queued" });
  await db.insert(localBridgeAgents).values([
    { id: agent, organizationId: org, name: "QA Agent", status: "active", tokenHash: tokenHash(token),
      agentVersion: "1.0.33", knownWindowsQueues: [queue], lastSeenAt: new Date() },
    { id: otherAgent, organizationId: otherOrg, name: "Foreign Agent", status: "active", tokenHash: tokenHash(otherToken),
      agentVersion: "1.0.33", knownWindowsQueues: [queue], lastSeenAt: new Date() },
  ]);
  await db.insert(printerProfiles).values([
    { id: printer, organizationId: org, displayName: "QA Ticket Printer", printerType: "production_ticket", windowsQueueName: queue,
      printAgentId: agent, supportedDocuments: ["traveler"] },
    { organizationId: org, displayName: "QA Labels Only", printerType: "production_ticket", windowsQueueName: queue,
      printAgentId: agent, supportedDocuments: ["production_item_label"], productionLabelWidthMm: "80", productionLabelHeightMm: "50" },
  ]);
  await db.insert(materials).values([
    { id: bottle, organizationId: org, sku: "CYAN-1L", name: "Cyan 1 L", color: "Cyan", category: "Ink", type: "liquid",
      materialForm: "liquid", inventoryUnit: "milliliter", consumptionUnit: "milliliter", vendorCostUnit: "each",
      inventoryUnitsPerPurchaseUnit: "1000", stockQuantity: "1500", costPerUnit: "0.07" },
    { id: cartridge, organizationId: org, sku: "CYAN-C", name: "Cyan cartridge", category: "Ink", type: "each",
      materialForm: "each", inventoryUnit: "each", consumptionUnit: "each", stockQuantity: "2", costPerUnit: "20" },
    { id: untracked, organizationId: org, sku: "OLD-INK", name: "Ink without configured units", type: "ink", costPerUnit: "0" },
  ]);
});

afterAll(async () => {
  if (originalOrigin === undefined) delete process.env.APP_PUBLIC_WEB_ORIGIN;
  else process.env.APP_PUBLIC_WEB_ORIGIN = originalOrigin;
  await pool.end();
});

test("staff discovers compatible printers with explicit offline and upgrade states", async () => {
  expect((await api.get(printerUrl)).status).toBe(401);
  expect((await api.get(printerUrl).set("x-staff", "portal")).status).toBe(403);
  expect((await api.get(printerUrl).set(employee).set("x-foreign", "1")).body.data).toEqual([]);
  expect((await api.get(printerUrl).set(employee)).body.data).toEqual([expect.objectContaining({ id: printer, available: true, queueName: queue })]);
  await db.update(localBridgeAgents).set({ lastSeenAt: new Date(0) }).where(eq(localBridgeAgents.id, agent));
  expect((await print("standard")).body.error).toMatch(/offline/);
  await db.update(localBridgeAgents).set({ agentVersion: "1.0.32", lastSeenAt: new Date() }).where(eq(localBridgeAgents.id, agent));
  expect((await print("standard")).body.error).toMatch(/1\.0\.33/);
  await db.update(localBridgeAgents).set({ agentVersion: "1.0.33" }).where(eq(localBridgeAgents.id, agent));
});

test("standard, partial and reprint tickets use one queue; retries and forged agent access cannot duplicate a print", async () => {
  const key = randomUUID();
  const before = await db.select().from(productionJobs).where(eq(productionJobs.id, productionJob));
  const [first, repeat] = await Promise.all([print("standard", key), print("standard", key)]);
  expect([first.status, repeat.status].sort()).toEqual([200, 202]);
  expect(first.body.data.id).toBe(repeat.body.data.id);
  expect((await print("partial", key)).status).toBe(409);
  const partial = await print("partial"), reprint = await print("reprint");
  const attempts = [first, partial, reprint];
  for (const [index, reason] of (["standard", "partial", "reprint"] as const).entries()) {
    const path = `${agentUrl}/${attempts[index].body.data.id}`;
    expect((await api.get(path + "/document").auth(token, { type: "bearer" })).status).toBe(404);
    expect((await api.post(path + "/claim").auth(otherToken, { type: "bearer" })).status).toBe(409);
    expect((await api.post(path + "/claim").auth(token, { type: "bearer" })).body.data)
      .toMatchObject({ documentType: "production_ticket", queueName: queue, travelerUrl: expect.stringContaining("/print-agent/documents/") });
    expect((await api.get(path + "/document").auth(token, { type: "bearer" })).body.data.ticket).toEqual(ticket(reason));
    expect((await api.get(path + "/document").auth(otherToken, { type: "bearer" })).status).toBe(404);
    const outcome = reason === "partial" ? "failed" : "submitted";
    expect((await api.post(path + "/" + outcome).auth(token, { type: "bearer" }).send({ error: "QA driver rejection" })).status).toBe(200);
    expect((await api.post(path + "/claim").auth(token, { type: "bearer" })).status).toBe(409);
    const status = await api.get("/api/direct-print/jobs/status?ids=" + attempts[index].body.data.id).set(employee);
    expect(status.body.data[0]).toMatchObject({ status: outcome, requestedByUserId: actor });
  }
  expect(await db.select().from(productionJobs).where(eq(productionJobs.id, productionJob))).toEqual(before);
  expect(await db.select().from(directPrintJobs).where(eq(directPrintJobs.organizationId, org))).toHaveLength(3);
  expect(wake).toHaveBeenCalledTimes(3);
});

function issue(overrides: Record<string, unknown> = {}, key = randomUUID()) {
  return api.post(inkUrl).set(employee).set("Idempotency-Key", key).send({
    requestId: key, station: "flatbed", machine, materialId: bottle, color: "Cyan", action: "ink_refill",
    quantity: 1, unit: "purchase", lot: "QA-45", ...overrides,
  });
}

test("ink options use the station, configured purchase units, and current Material stock", async () => {
  const response = await api.get("/api/production/ink-issue-options?station=flatbed").set(employee);
  expect(response.body.data).toMatchObject({ machines: [machine], materials: expect.arrayContaining([
    expect.objectContaining({ id: bottle, sku: "CYAN-1L", units: { unit: "milliliter", container: { unit: "each", factor: 1000 } } }),
    expect.objectContaining({ id: untracked, units: null }),
  ]) });
  expect((await issue({ machine: "Other machine" })).status).toBe(400);
  expect((await issue({ materialId: untracked })).status).toBe(409);
  expect((await issue().set("x-staff", "portal")).status).toBe(403);
  expect((await issue().set("x-foreign", "1")).status).toBe(404);
});

test("full bottle, partial refill and cartridge are auditable, concurrent deductions stop at available stock", async () => {
  const key = randomUUID();
  const [first, repeated] = await Promise.all([issue({}, key), issue({}, key)]);
  expect([first.status, repeated.status].sort()).toEqual([200, 201]);
  expect(first.body.data).toMatchObject({ inventoryQuantity: 1000, inventoryUnit: "milliliter" });
  expect(first.body.data.adjustmentId).toBe(repeated.body.data.adjustmentId);
  expect(await stock(bottle)).toBe(500);
  expect((await issue({ quantity: 0.5 }, key)).status).toBe(409);
  const partial = await issue({ quantity: 125.5, unit: "inventory" });
  expect(partial.status).toBe(201);
  expect(await stock(bottle)).toBe(374.5);
  const cartridges = await Promise.all([issue({ materialId: cartridge, action: "cartridge_replacement", unit: "inventory", quantity: 2 }),
    issue({ materialId: cartridge, action: "cartridge_replacement", unit: "inventory", quantity: 2 })]);
  expect(cartridges.map(item => item.status).sort()).toEqual([201, 409]);
  expect(await stock(cartridge)).toBe(0);
  const movements = await db.select().from(inventoryAdjustments).where(eq(inventoryAdjustments.organizationId, org));
  expect(movements).toHaveLength(3);
  expect(movements.every(item => !item.orderId && item.userId === actor)).toBe(true);
  const audits = await db.select().from(auditLogs).where(and(eq(auditLogs.organizationId, org), eq(auditLogs.entityId, key)));
  expect(audits).toHaveLength(1);
  expect(audits[0].newValues).toMatchObject({ lot: "QA-45", machine, color: "Cyan", materialSku: "CYAN-1L",
    receipt: { adjustmentId: first.body.data.adjustmentId } });
});
