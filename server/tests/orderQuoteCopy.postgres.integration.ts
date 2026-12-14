import { afterAll, beforeAll, expect, test } from "@jest/globals";
import { randomUUID } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import express from "express";
import request from "supertest";
import {
  customerContacts, customers, fileRecords, invoices, lineItemArtwork, orderAttachments, orderLineItems, orders,
  organizations, productionJobs, products, quoteAttachments, quoteLineItems, quotes, stations, userOrganizations, users,
} from "@shared/schema";
import { db, pool } from "../db";
import { registerOrderRoutes } from "../routes/orders.routes";
import { registerQuoteRoutes } from "../routes/quotes.routes";
import { registerQuoteLineItemFileRoutes } from "../routes/quoteLineItemFiles.routes";

const org = randomUUID(), foreignOrg = randomUUID(), userId = randomUUID();
const app = express();
app.use(express.json());
const context: express.RequestHandler = (req, _res, next) => {
  Object.assign(req, { organizationId: req.get("x-foreign") ? foreignOrg : org,
    orgRole: req.get("x-view-only") ? "member" : "admin", user: { id: userId, role: "admin" } });
  next();
};
const guards = { isAuthenticated: context, tenantContext: context, isAdmin: context, isAdminOrOwner: context,
  assertInternalUser: () => true };
const api = request(app);
let customerId: string, contactId: string, productId: string;

beforeAll(async () => {
  await db.insert(organizations).values([
    { id: org, name: "Quote copy fixture", slug: org, taxEnabled: true },
    { id: foreignOrg, name: "Other tenant", slug: foreignOrg },
  ]);
  await db.insert(users).values({ id: userId, email: userId + "@example.invalid", role: "admin" });
  await db.insert(userOrganizations).values({ organizationId: org, userId, role: "admin" });
  [{ id: customerId }] = await db.insert(customers).values({ organizationId: org, companyName: "Quote copy buyer",
    creditLimit: "100000", creditLimitConfiguredAt: new Date() }).returning();
  [{ id: contactId }] = await db.insert(customerContacts).values({
    organizationId: org, customerId, firstName: "Fixture", lastName: "Buyer",
  }).returning();
  [{ id: productId }] = await db.insert(products).values({
    organizationId: org, name: "Fixture print", description: "Disposable product", isTaxable: true,
    requiresProductionJob: false, requiresProofApproval: false,
  }).returning();
  await db.insert(stations).values(["prepress", "roll", "flatbed", "fulfillment"].map(key => ({
    id: randomUUID(), organizationId: org, key, name: key, active: true,
  })));
  await registerOrderRoutes(app, guards);
  registerQuoteRoutes(app, guards);
  registerQuoteLineItemFileRoutes(app, guards);
}, 120000);

afterAll(async () => { await pool.end(); });

const plannedRoll = { stationKey: "roll", printerName: "Fixture Roll", printerId: null } as const;
const plannedFlatbed = { stationKey: "flatbed", printerName: "Historical Flatbed", printerId: null } as const;
const sourceOrder = async () => {
  const [originalQuote] = await db.insert(quotes).values({ organizationId: org, userId, status: "active" }).returning();
  const [order] = await db.insert(orders).values({
    organizationId: org, customerId, contactId, quoteId: originalQuote.id, createdByUserId: userId,
    orderNumber: randomUUID(), label: "Repeat fixture", state: "open", status: "new", poNumber: "PREVIOUS-PO",
    dueDate: "2020-01-03T00:00:00Z", createdAt: "2020-01-02T00:00:00Z",
    subtotal: "60", tax: "3.85", taxAmount: "3.85", taxRate: "0.07", discount: "5", total: "63.85",
    shippingMethod: "ship", shippingCents: 500, shippingMode: "single_shipment",
    shipToAddress1: "42 Fixture Lane", shipToCity: "Sample", shipToState: "IN", shipToPostalCode: "46001",
  }).returning();
  await db.update(quotes).set({ convertedToOrderId: order.id }).where(eq(quotes.id, originalQuote.id));
  const [roll, flatbed] = await db.insert(orderLineItems).values([
    { orderId: order.id, productId, productType: "wide_roll", description: "Roll graphic", sortOrder: 0,
      quantity: 2, width: "18", height: "24", unitPrice: "12.50", totalPrice: "25.00", plannedPrinter: plannedRoll,
      specsJson: { customTitle: "Panel A", priceOverride: {
        mode: "override_total_after_margin", valueCents: 2500, baseCalculatedTotalCents: 2000,
      } }, overridePriceCents: 2500, overrideReason: "Saved custom rate", isTaxableSnapshot: true },
    { orderId: order.id, productId, productType: "flatbed", description: "Flatbed graphic", sortOrder: 1,
      quantity: 1, width: "20", height: "30", unitPrice: "35.00", totalPrice: "35.00", isTaxableSnapshot: true },
  ]).returning();
  await db.insert(productionJobs).values({
    organizationId: org, orderId: order.id, lineItemId: flatbed.id, stationKey: "flatbed", stepKey: "print",
    status: "done", assignedPrinterName: plannedFlatbed.printerName,
  });
  return { order, roll, flatbed, originalQuote };
};
const copy = (orderId: string, key = randomUUID().toString()) =>
  api.post("/api/orders/" + orderId + "/duplicate-as-quote").set("Idempotency-Key", key).send({});
const quoteLines = (quoteId: string) =>
  db.select().from(quoteLineItems).where(eq(quoteLineItems.quoteId, quoteId)).orderBy(asc(quoteLineItems.displayOrder));

async function attachArtwork(orderId: string, lineId: string) {
  const [front, back, reference, po] = await db.insert(fileRecords).values(
    ["front.pdf", "back.pdf", "notes.pdf", "customer-po.pdf"].map(originalFilename => ({
      organizationId: org, originalFilename, mimeType: "application/pdf", sizeBytes: 15, lifecycleState: "stored_hot" as const,
    })),
  ).returning();
  await db.insert(lineItemArtwork).values([{ file: front, side: "front" }, { file: back, side: "back" }].map(({ file, side }) => ({
    organizationId: org, orderId: orderId, lineItemId: lineId, fileRecordId: file.id, side: side as "front" | "back",
    role: "customer_source" as const, origin: "staff_upload" as const, allocationQuantity: 2, allocationGroupId: "paired",
  })));
  await db.insert(orderAttachments).values([
    { orderId: orderId, orderLineItemId: lineId, fileRecordId: reference.id, fileName: reference.originalFilename, role: "reference" },
    { orderId: orderId, fileRecordId: po.id, fileName: po.originalFilename, role: "customer_po" },
  ]);
  return { front, back, reference };
}

test("copies saved selling prices, artwork sides and historical printers, and the new draft converts selected lines", async () => {
  const { order, roll, flatbed, originalQuote } = await sourceOrder();
  const { front, back, reference } = await attachArtwork(order.id, roll.id);

  await copy(order.id).set("x-foreign", "true").expect(404);
  await copy(order.id).set("x-view-only", "true").expect(403);
  const key = randomUUID();
  const attempts = await Promise.all([copy(order.id, key), copy(order.id, key)]);
  expect(attempts.map(({ status, body }) => ({ status, error: body.message })).sort((a, b) => a.status - b.status))
    .toEqual([{ status: 200, error: undefined }, { status: 201, error: undefined }]);
  const { id: quoteId, quoteNumber } = attempts[0].body.data;
  expect(attempts[1].body.data.id).toBe(quoteId);
  expect(quoteNumber).toBeTruthy();
  const [draft] = await db.select().from(quotes).where(eq(quotes.id, quoteId));
  expect(draft).toMatchObject({ status: "draft", sourceOrderId: order.id, convertedToOrderId: null,
    customerId, contactId, label: "Repeat fixture", requestedDueDate: null, visibleInCustomerPortal: false,
    subtotal: "60.00", discountAmount: "5.00", taxAmount: "3.85", totalPrice: "63.85",
    shippingCents: 500, shipToAddress1: "42 Fixture Lane",
  });
  expect(draft.createdAt.getTime()).toBeGreaterThan(new Date(order.createdAt).getTime());
  const [rollQuote, flatbedQuote] = await quoteLines(quoteId);
  expect(rollQuote).toMatchObject({ productId, quantity: 2, description: roll.description, linePrice: "25.00",
    plannedPrinter: plannedRoll, overrideReason: "Saved custom rate", specsJson: { customTitle: "Panel A" } });
  expect(flatbedQuote).toMatchObject({ description: flatbed.description, plannedPrinter: plannedFlatbed, linePrice: "35.00" });
  const attachments = await db.select().from(quoteAttachments).where(eq(quoteAttachments.quoteId, quoteId));
  expect(attachments).toHaveLength(3);
  expect(attachments).toEqual(expect.arrayContaining([
    expect.objectContaining({ quoteLineItemId: rollQuote.id, fileRecordId: front.id, side: "front", productionQuantity: 2, productionGroupId: "paired" }),
    expect.objectContaining({ quoteLineItemId: rollQuote.id, fileRecordId: back.id, side: "back", productionQuantity: 2, productionGroupId: "paired" }),
    expect.objectContaining({ quoteLineItemId: rollQuote.id, fileRecordId: reference.id, productionRole: "reference" }),
  ]));
  expect(await db.select().from(invoices).where(eq(invoices.organizationId, org))).toEqual([]);
  expect(await db.select().from(productionJobs).where(eq(productionJobs.organizationId, org))).toHaveLength(1);

  const edited = await api.patch("/api/quotes/" + quoteId + "/editor-save").send({
    expectedRevision: draft.revision, header: {}, lines: { create: [], delete: [],
      update: [{ id: rollQuote.id, data: { customTitle: "Edited copy, independently" } }] },
  });
  expect({ status: edited.status, error: edited.body.message }).toEqual({ status: 200, error: undefined });
  expect((await quoteLines(quoteId))[0]).toMatchObject({
    plannedPrinter: plannedRoll, specsJson: { customTitle: "Edited copy, independently" }, linePrice: "25.00",
  });

  const preview = await api.get("/api/quotes/" + quoteId + "/conversion-preview").expect(200);
  expect(preview.body.lines.map((line: { id: string }) => line.id)).toEqual([rollQuote.id, flatbedQuote.id]);
  const converted = await api.post("/api/quotes/" + quoteId + "/convert-to-order").send({
    selectedLineIds: [rollQuote.id], expectedSourceFingerprint: preview.body.sourceFingerprint, poNumber: "NEW-FIXTURE-PO",
  });
  expect({ status: converted.status, error: converted.body.message }).toEqual({ status: 201, error: undefined });
  const convertedId = converted.body.data.order.id;
  expect(convertedId).not.toBe(order.id);
  const convertedLines = await db.select().from(orderLineItems).where(eq(orderLineItems.orderId, convertedId));
  expect(convertedLines).toHaveLength(1);
  expect(convertedLines[0]).toMatchObject({ productId, plannedPrinter: plannedRoll, totalPrice: "25.00" });
  const convertedAttachments = await db.select().from(orderAttachments).where(eq(orderAttachments.orderId, convertedId));
  expect(convertedAttachments).toEqual(expect.arrayContaining([
    expect.objectContaining({ fileRecordId: front.id, side: "front" }),
    expect.objectContaining({ fileRecordId: back.id, side: "back" }),
    expect.objectContaining({ fileRecordId: reference.id, role: "reference" }),
  ]));

  const deliberate = await copy(order.id).expect(201);
  expect(deliberate.body.data.id).not.toBe(quoteId);
  const [independent] = await quoteLines(deliberate.body.data.id);
  const [independentFront] = await db.select().from(quoteAttachments)
    .where(eq(quoteAttachments.quoteLineItemId, independent.id));
  await api.delete("/api/quotes/" + deliberate.body.data.id + "/line-items/" + independent.id + "/files/" + independentFront.id)
    .expect(200);
  expect((await db.select().from(fileRecords).where(eq(fileRecords.id, independentFront.fileRecordId!)))[0]).toBeTruthy();
  expect(await db.select().from(lineItemArtwork).where(eq(lineItemArtwork.orderId, order.id))).toHaveLength(2);
  expect((await db.select().from(orderLineItems).where(eq(orderLineItems.id, roll.id)))[0]).toEqual(roll);
  expect((await db.select().from(orders).where(eq(orders.id, order.id)))[0]).toEqual(order);
  expect((await db.select().from(quotes).where(eq(quotes.id, originalQuote.id)))[0].convertedToOrderId).toBe(order.id);
}, 120000);

test("keeps billable bundle roots and rejects a historical line whose saved price cannot be represented", async () => {
  const { order, roll, flatbed } = await sourceOrder();
  await db.update(orderLineItems).set({ lineItemRole: "parent", parentPriceMode: "manual_override" }).where(eq(orderLineItems.id, roll.id));
  await db.update(orderLineItems).set({ lineItemRole: "child", parentLineItemId: roll.id, childDisplayMode: "visible_detail" })
    .where(eq(orderLineItems.id, flatbed.id));
  await db.update(orders).set({ subtotal: "25", tax: "1.40", taxAmount: "1.40", total: "26.40" }).where(eq(orders.id, order.id));
  const { body } = await copy(order.id).expect(201);
  const [parent, child] = await quoteLines(body.data.id);
  expect(parent).toMatchObject({ lineItemRole: "parent", linePrice: "25.00", parentPriceMode: "manual_override" });
  expect(child).toMatchObject({ lineItemRole: "child", parentLineItemId: parent.id, linePrice: "35.00" });

  await db.update(orderLineItems).set({ totalPrice: "24" }).where(eq(orderLineItems.id, roll.id));
  const rejected = await copy(order.id).expect(422);
  expect(rejected.body.message).toMatch(/Line 1 \(Roll graphic\).*saved price and override/);
  expect(await db.select().from(quotes).where(eq(quotes.sourceOrderId, order.id))).toHaveLength(1);
}, 120000);

if (process.env.PH_ORDER_QUOTE_COPY_BROWSER === "1") {
  test("Order Details and Quote editor run copy, edit, and selected conversion in Chrome", async () => {
    const { order, roll } = await sourceOrder();
    await attachArtwork(order.id, roll.id);
    const server = app.listen(0, "127.0.0.1");
    try {
      await new Promise<void>((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
      const port = (server.address() as import("node:net").AddressInfo).port;
      const { execFile } = await import("node:child_process");
      const { promisify } = await import("node:util");
      const { stdout } = await promisify(execFile)(process.execPath, [
        "e2e/local-workspace-page-width/verify-order-quote-copy.mjs", String(port), order.id, userId, org, roll.id,
      ], { timeout: 160000 });
      console.log(stdout.trim());
      const [quote] = await db.select().from(quotes).where(eq(quotes.sourceOrderId, order.id));
      expect((await quoteLines(quote.id))[0]).toMatchObject({
        specsJson: { customTitle: "Browser edited quote only" }, plannedPrinter: plannedRoll,
      });
      const [converted] = await db.select().from(orders).where(eq(orders.quoteId, quote.id));
      const lines = await db.select().from(orderLineItems).where(eq(orderLineItems.orderId, converted.id));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ plannedPrinter: plannedRoll, totalPrice: "25.00" });
      expect((await db.select().from(orderLineItems).where(eq(orderLineItems.id, roll.id)))[0]).toEqual(roll);
    } finally {
      server.close();
    }
  }, 180000);
}
