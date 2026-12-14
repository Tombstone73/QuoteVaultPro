import { afterAll, beforeAll, expect, test } from "@jest/globals";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { customers, jobs, lineItemFiles, orderLineItems, orders, organizations, prepressSessions, productionEvents, productionJobs,
  productionRunMembers, productionRuns, products, productTypes, stations, userOrganizations, users } from "@shared/schema";
import { db, pool } from "../db";
import { registerOrderRoutes } from "../routes/orders.routes";
import { registerPrepressQueueRoutes } from "../routes/prepress.routes";
import { registerProductionJobsRoutes } from "../routes/productionJobs.routes";
import { registerProductionConfigRoutes } from "../routes/productionConfig.routes";

const org = randomUUID(), otherOrg = randomUUID(), userId = randomUUID();
const app = express();
app.use(express.json());
const auth: express.RequestHandler = (req, _res, next) => {
  Object.assign(req, {
    organizationId: req.get("x-other-tenant") ? otherOrg : org,
    orgRole: req.get("x-view-only") ? "member" : "admin",
    user: { id: userId, role: "admin" },
  });
  next();
};
const guards = { isAuthenticated: auth, tenantContext: auth, isAdmin: auth, isAdminOrOwner: auth,
  assertInternalUser: () => true };
const api = request(app);
let customerId: string;
let rollProduct: string;
let flatbedProduct: string;

beforeAll(async () => {
  const settings = { preferences: { production: {
    printerOptionsByStation: { roll: ["Fixture Roll A", "Fixture Roll B"], flatbed: ["Fixture Flatbed A", "Fixture Flatbed B"] },
  } } };
  await db.insert(organizations).values([
    { id: org, name: "Printer fixture", slug: org, settings: sql`${JSON.stringify(settings)}::jsonb` },
    { id: otherOrg, name: "Other fixture", slug: otherOrg },
  ]);
  await db.insert(users).values({ id: userId, email: `${userId}@example.invalid`, role: "admin" });
  await db.insert(userOrganizations).values({ organizationId: org, userId, role: "admin" });
  [{ id: customerId }] = await db.insert(customers).values({ organizationId: org, companyName: "Fixture buyer",
    creditLimit: "100000", creditLimitConfiguredAt: new Date() }).returning();
  const [roll, flatbed] = await db.insert(productTypes).values([
    { organizationId: org, name: "Roll with Prepress", defaultStationKey: "roll", requiresPrepressOverride: true },
    { organizationId: org, name: "Direct flatbed", defaultStationKey: "flatbed", requiresPrepressOverride: false },
  ]).returning();
  const [rollItem, flatbedItem] = await db.insert(products).values([roll, flatbed].map(type => ({
    organizationId: org, productTypeId: type.id, name: type.name, description: type.name,
    requiresProductionJob: true, requiresProofApproval: false, isTaxable: false,
  }))).returning();
  rollProduct = rollItem.id;
  flatbedProduct = flatbedItem.id;
  await db.insert(stations).values(["roll", "flatbed", "prepress", "fulfillment"].map(key => ({
    id: randomUUID(), organizationId: org, key, name: key, active: true,
  })));
  await registerOrderRoutes(app, guards);
  registerProductionConfigRoutes(app, guards);
  registerProductionJobsRoutes(app, guards);
  registerPrepressQueueRoutes(app, guards);
}, 120000);

afterAll(async () => { await pool.end(); });

async function createTwoLines() {
  const [order] = await db.insert(orders).values({ organizationId: org, customerId, createdByUserId: userId,
    orderNumber: `QA-${randomUUID()}`, label: "Two printers", state: "open", status: "new", shippingMethod: "pickup",
  }).returning();
  const [roll, flatbed] = await db.insert(orderLineItems).values([rollProduct, flatbedProduct].map((productId, index) => ({
    orderId: order.id, productId, productType: index === 0 ? "wide_roll" : "flatbed",
    description: index === 0 ? "Roll artwork" : "Flatbed artwork", quantity: 2, width: "24", height: "24",
    unitPrice: "10", totalPrice: "20", updatedAt: new Date(), sortOrder: index, requiresPrepress: index === 0,
    requiresDesign: false, requiresProofApproval: false,
  }))).returning();
  return { order, roll, flatbed };
}
const byOrder = (id: string) => db.select().from(productionJobs).where(eq(productionJobs.orderId, id));
const pathFor = (orderId: string, lineId: string) => `/api/orders/${orderId}/line-items/${lineId}/printer-assignment`;
const readLines = async (orderId: string) => (await api.get(`/api/orders/${orderId}`).expect(200)).body.lineItems;

test("order printer selection survives both native handoffs, downstream reassignment, and ordinary duplication", async () => {
  const { order, roll, flatbed } = await createTwoLines();
  const rollChoice = { stationKey: "roll", printerName: "Fixture Roll A" };
  const flatbedChoice = { stationKey: "flatbed", printerName: "Fixture Flatbed A" };
  const rollPath = pathFor(order.id, roll.id);
  await api.patch(rollPath).set("x-other-tenant", "true").send(rollChoice).expect(404);
  await api.patch(rollPath).set("x-view-only", "true").send(rollChoice).expect(403);
  await api.patch(rollPath).send(flatbedChoice).expect(409);
  await api.patch(rollPath).send({ ...rollChoice, printerName: flatbedChoice.printerName }).expect(409);
  await api.patch(rollPath).send(rollChoice).expect(200);
  await api.patch(pathFor(order.id, flatbed.id)).send(flatbedChoice).expect(200);
  expect(await byOrder(order.id)).toEqual([]);
  const planned = await readLines(order.id);
  expect(planned.map((line: any) => [line.workflowState, line.printerAssignment.printerName])).toEqual([
    ["new", rollChoice.printerName], ["new", flatbedChoice.printerName],
  ]);
  const viewOnly = await api.get(`/api/orders/${order.id}`).set("x-view-only", "true").expect(200);
  expect(viewOnly.body.lineItems[0].printerAssignment).toMatchObject({ editable: false, printerName: rollChoice.printerName });

  await api.post(`/api/orders/${order.id}/route-eligible-line-items`).send({}).expect(200);
  await api.post(`/api/orders/${order.id}/production/schedule`).send({ lineItemIds: [flatbed.id] }).expect(200);
  const prepress = (await byOrder(order.id)).find(job => job.lineItemId === roll.id);
  expect(prepress).toMatchObject({ stationKey: "prepress", assignedPrinterName: null });
  const directJob = (await byOrder(order.id)).find(job => job.lineItemId === flatbed.id)!;
  expect(directJob).toMatchObject({
    stationKey: "flatbed", assignedPrinterName: flatbedChoice.printerName, status: "queued",
  });
  const started = await api.post("/api/prepress/session/start").send({ lineItemId: roll.id }).expect(200);
  const sessionId = started.body.data.id;
  await db.update(prepressSessions).set({ status: "complete", completedByUserId: userId, completedAt: new Date() })
    .where(eq(prepressSessions.id, sessionId));
  await db.insert(lineItemFiles).values({
    organizationId: org, orderId: order.id, lineItemId: roll.id, prepressSessionId: sessionId, role: "final",
    status: "active", storagePath: "synthetic/never-read.pdf", originalFilename: "fixture.pdf",
    mimeType: "application/pdf", sizeBytes: 1, createdByUserId: userId,
  });
  const handoff = await api.post(`/api/prepress/line-item/${roll.id}/send-to-print`).send({});
  expect(handoff.body.error ?? handoff.status).toBe(200);
  const production = (await byOrder(order.id)).find(job => job.id === handoff.body.productionJobId)!;
  expect(production).toMatchObject({ lineItemId: roll.id, stationKey: "roll", assignedPrinterName: rollChoice.printerName, status: "queued" });
  expect((await byOrder(order.id)).find(job => job.id === prepress?.id)?.status).toBe("done");

  const currentPrinter = "Fixture Roll B";
  await api.patch(`/api/production/jobs/${production.id}/printer-assignment`).send({ assignedPrinterName: currentPrinter }).expect(200);
  expect((await readLines(order.id))[0].printerAssignment.printerName).toBe(currentPrinter);

  // Model a legacy job-only machine saved before Order Details had a plan.
  await db.update(orderLineItems).set({ plannedPrinter: null }).where(eq(orderLineItems.id, flatbed.id));
  await db.update(productionJobs).set({ status: "done", completedAt: new Date() }).where(eq(productionJobs.id, directJob.id));
  const copyResponse = await api.post(`/api/orders/${order.id}/duplicate`).send({}).expect(201);
  const copy = copyResponse.body.data.order;
  expect(copy.id).not.toBe(order.id);
  const copyLines = await readLines(copy.id);
  expect(copyLines.map((line: any) => [line.description, line.printerAssignment.printerName])).toEqual([
    [roll.description, currentPrinter], [flatbed.description, flatbedChoice.printerName],
  ]);
  expect(copyLines.map((line: any) => [line.status, line.workflowState])).toEqual([
    ["new", "ready_for_prepress"], ["new", "ready_for_production"],
  ]);
  expect(await byOrder(copy.id)).toEqual([]);
  const freshLegacyJobs = await db.select().from(jobs).where(eq(jobs.orderId, copy.id));
  expect(freshLegacyJobs.map(job => [job.statusKey, job.assignedToUserId])).toEqual([["new", null], ["new", null]]);
  await api.patch(pathFor(copy.id, copyLines[0].id)).send(rollChoice).expect(200);
  expect((await readLines(copy.id))[0].printerAssignment.printerName).toBe(rollChoice.printerName);
  expect((await readLines(order.id))[0].printerAssignment.printerName).toBe(currentPrinter);
  expect((await db.select().from(productionEvents).where(eq(productionEvents.productionJobId, production.id)))
    .filter(event => event.type === "printer_assigned")).toHaveLength(1);
}, 120000);

test("active job writes use native assignment history, preserve old printer names and guard mixed jobs and Combined Runs", async () => {
  const { order, roll, flatbed } = await createTwoLines();
  const [active, runLead] = await db.insert(productionJobs).values([
    { organizationId: org, orderId: order.id, lineItemId: roll.id, stationKey: "roll", stepKey: "queued",
      status: "queued", assignedPrinterName: "Retired roll printer" },
    { organizationId: org, orderId: order.id, lineItemId: flatbed.id, stationKey: "flatbed", stepKey: "queued",
      status: "queued", assignedPrinterName: "Fixture Flatbed B" },
  ]).returning();
  const url = pathFor(order.id, roll.id);
  const choice = { stationKey: "roll", printerName: "Fixture Roll B" };
  expect((await readLines(order.id))[0].printerAssignment).toMatchObject({ printerName: "Retired roll printer", editable: true });
  await api.patch(url).send(choice).expect(200);
  expect((await byOrder(order.id)).find(job => job.id === active.id)).toMatchObject({
    assignedPrinterName: choice.printerName, status: "queued",
  });
  expect(await db.select().from(productionEvents).where(eq(productionEvents.productionJobId, active.id))).toEqual([
    expect.objectContaining({ type: "printer_assigned", actorUserId: userId }),
  ]);

  const [historical] = await db.insert(productionJobs).values({ organizationId: org, orderId: order.id, lineItemId: roll.id,
    stationKey: "flatbed", stepKey: "queued", status: "done", assignedPrinterName: "Earlier printer" }).returning();
  expect((await readLines(order.id))[0].printerAssignment).toMatchObject({ printerName: null, editable: false, block: "mixed" });
  await api.patch(url).send(choice).expect(409);
  expect((await byOrder(order.id)).find(job => job.id === historical.id)?.assignedPrinterName).toBe("Earlier printer");

  const [run] = await db.insert(productionRuns).values({ organizationId: org, stationKey: "flatbed",
    runNumber: 301, createdByUserId: userId }).returning();
  await db.insert(productionRunMembers).values({
    organizationId: org, productionRunId: run.id, productionJobId: runLead.id, orderLineItemId: flatbed.id,
    allocatedQuantity: 2, remainingQuantity: 2,
  });
  expect((await readLines(order.id))[1].printerAssignment).toMatchObject({
    printerName: "Fixture Flatbed B", editable: false, block: "combined_run", runNumber: 301,
  });
  await api.patch(pathFor(order.id, flatbed.id)).send({ stationKey: "flatbed", printerName: "Fixture Flatbed A" }).expect(409);
}, 120000);
