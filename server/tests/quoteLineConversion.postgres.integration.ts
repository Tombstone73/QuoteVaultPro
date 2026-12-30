import { afterAll, beforeAll, expect, test } from "@jest/globals";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import express, { type RequestHandler } from "express";
import request from "supertest";
import { customers, orderLineItems, orders, organizations, products, quoteLineItems, quotes, stations, users } from "@shared/schema";
import { db, pool } from "../db";
import { QuotesRepository } from "../storage/quotes.repo";
import { OrdersRepository } from "../storage/orders.repo";
import { staffOperationsFor } from "../operations";

const org = randomUUID(), buyer = randomUUID(), product = randomUUID(), actor = randomUUID(), otherActor = randomUUID();
const quoteRepo = new QuotesRepository(db);
const orderRepo = new OrdersRepository(db);
const app = express();
const staff = (userId = actor) => ({ organizationId: org, userId, organizationRole: "owner" as const, permissions: ["assistant.internal_staff"] });
const base = (id: string) => "/api/quotes/" + id;
const preview = (id: string) => request(app).get(base(id) + "/conversion-preview");
const convert = (id: string, selectedLineIds?: string[], userId = actor, expectedSourceFingerprint?: string) => request(app)
  .post(base(id) + "/convert-to-order").set("x-fixture-actor", userId).send({ selectedLineIds, expectedSourceFingerprint });

async function createQuote(amounts: number[] = [20, 30, 50], options: { status?: "draft" | "active"; discount?: number; shipping?: number; tax?: number; bundle?: boolean } = {}) {
  const lineItems = amounts.map((linePrice, index) => ({
    productId: product, productName: "Fixture product", description: `Panel ${index + 1}`, productType: "wide_roll",
    width: 24, height: index === 1 ? 36 : 48, quantity: index + 1,
    selectedOptions: [], pbv2SnapshotJson: {}, linePrice, displayOrder: index, productionNotes: `Staff note ${index + 1}`, status: "active" as const,
    taxAmount: "0.00", isTaxableSnapshot: true, requiresDesign: false, requiresPrepress: true, requiresProofApproval: false,
    priceBreakdown: { basePrice: linePrice, optionsPrice: 0, total: linePrice, formula: "" },
  }));
  const subtotal = amounts.reduce((sum, amount) => sum + amount, 0) - (options.bundle ? amounts[1] : 0);
  const created = await quoteRepo.createQuote(org, { userId: actor, customerId: buyer, customerName: "Fixture buyer",
    source: "internal", status: options.status ?? "active",
    discountAmount: options.discount ?? 0, taxRate: options.tax ? .07 : 0, taxAmount: options.tax ?? 0,
    taxableSubtotal: subtotal - (options.discount ?? 0), shippingCents: options.shipping ?? 0, lineItems });
  const saved = (await quoteRepo.getQuoteById(org, created.id))!;
  for (let i = 0; i < saved.lineItems.length; i++) {
    await db.update(quoteLineItems).set({ productionNotes: lineItems[i].productionNotes }).where(eq(quoteLineItems.id, saved.lineItems[i].id));
  }
  if (options.bundle) {
    await db.update(quoteLineItems).set({ lineItemRole: "parent", parentPriceMode: "manual_override" }).where(eq(quoteLineItems.id, saved.lineItems[0].id));
    await db.update(quoteLineItems).set({ lineItemRole: "child", parentLineItemId: saved.lineItems[0].id }).where(eq(quoteLineItems.id, saved.lineItems[1].id));
    await db.update(quotes).set({ subtotal: subtotal.toFixed(2), taxableSubtotal: (subtotal - (options.discount ?? 0)).toFixed(2),
      taxAmount: (options.tax ?? 0).toFixed(2),
      totalPrice: (subtotal - (options.discount ?? 0) + (options.tax ?? 0) + (options.shipping ?? 0) / 100).toFixed(2),
    }).where(eq(quotes.id, saved.id));
  }
  return saved;
}

beforeAll(async () => {
  await db.insert(organizations).values({ id: org, slug: org, name: "Quote conversion fixture", settings: { timezone: "America/Indiana/Indianapolis" } });
  await db.insert(users).values([actor, otherActor].map(id => ({ id, role: "owner", accountType: "INTERNAL_USER" as const, email: id + "@example.invalid" })));
  await db.insert(customers).values({ id: buyer, organizationId: org, companyName: "Fixture buyer", status: "active", creditLimit: "100000" });
  await db.insert(products).values({ id: product, organizationId: org, name: "Fixture product", description: "Fixture product", requiresProductionJob: false });
  await db.insert(stations).values(["prepress", "design", "roll", "flatbed"].map(key => ({ id: randomUUID(), organizationId: org, key, name: key, active: true })));
  const identity: RequestHandler = (req, _res, next) => {
    Object.assign(req, { organizationId: org, orgRole: "owner", actorOrgRole: "owner",
      user: { id: req.get("x-fixture-actor") || actor, role: "owner", accountType: "INTERNAL_USER" } });
    next();
  };
  app.use(express.json());
  const guards = { isAuthenticated: identity, tenantContext: identity, isAdmin: identity, isAdminOrOwner: identity };
  await (await import("../routes/orders.routes")).registerOrderRoutes(app, guards);
  (await import("../routes/quotes.routes")).registerQuoteRoutes(app, guards);
});
afterAll(async () => pool.end());

test("the Quotes list and Converted tab count the first order without completing the other options", async () => {
  const quote = await createQuote([20, 30, 50], { status: "draft" });
  const ids = quote.lineItems.map(line => line.id);
  const list = async (status?: string) => (await request(app).get("/api/quotes")
    .query({ source: "internal", page: 1, pageSize: 25, search: String(quote.quoteNumber), status }).expect(200)).body;
  expect((await list()).items[0]).toMatchObject({ id: quote.id, workflowState: "draft" });
  expect((await list("converted")).totalCount).toBe(0);

  await convert(quote.id, [ids[1]]).expect(201);
  for (const status of [undefined, "converted"]) {
    expect(await list(status)).toMatchObject({ totalCount: 1, items: [{
      id: quote.id, workflowState: "converted", status: "draft", convertedToOrderId: null, lineItemsCount: 3,
    }] });
  }
  expect((await preview(quote.id).expect(200)).body.lines.map((line: any) => line.state))
    .toEqual(["eligible", "converted", "eligible"]);
  expect((await quoteRepo.getQuoteById(org, quote.id))!.lineItems.map(line => line.id)).toEqual(ids);
});

test("converting a legacy unpriced Quote line rolls back the Order and keeps its source intact", async () => {
  const quote = await createQuote([4.4]);
  const [line] = quote.lineItems;
  await db.update(quoteLineItems).set({ linePrice: "0.00" }).where(eq(quoteLineItems.id, line.id));
  const response = await convert(quote.id, [line.id]).expect(422);
  expect(response.body.code).toBe("UNPRICED_COMMERCIAL_LINE");
  expect(await db.select().from(orders).where(eq(orders.quoteId, quote.id))).toHaveLength(0);
  const [stored] = await db.select().from(quoteLineItems).where(eq(quoteLineItems.id, line.id));
  expect(stored.linePrice).toBe("0.00");
});

test("selected orders preserve source quantities, prices and notes, and finish the quote exactly once", async () => {
  const quote = await createQuote();
  const ids = quote.lineItems.map(line => line.id);
  const initial = (await preview(quote.id).expect(200)).body;
  expect(initial.lines.map((line: any) => [line.id, line.number, line.state])).toEqual(ids.map((id, i) => [id, i + 1, "eligible"]));
  if (process.env.PH_QUOTE_CONVERSION_BROWSER === "1") {
    const options = await createQuote([20, 30, 50], { status: "draft" });
    const untouched = await createQuote([20], { status: "draft" });
    const server = app.listen(0, "127.0.0.1");
    try {
      await new Promise<void>((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing disposable route server");
      const child = spawn(process.execPath, ["e2e/local-workspace-page-width/verify-quote-line-conversion.mjs", String(address.port),
        quote.id, actor, org, options.id, String(options.quoteNumber), String(untouched.quoteNumber)],
        { cwd: process.cwd(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      let log = "";
      child.stdout.on("data", chunk => { log += chunk; });
      child.stderr.on("data", chunk => { log += chunk; });
      await new Promise<void>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", code => code === 0 ? resolve() : reject(new Error(log)));
      });
      console.info(log.trim());
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  } else {
    const [first, repeated] = await Promise.all([convert(quote.id, [ids[0], ids[2]]), convert(quote.id, [ids[2], ids[0]], otherActor)]);
    expect(first.status).toBe(201);
    expect(repeated.body.data.order.id).toBe(first.body.data.order.id);
    const partial = (await preview(quote.id).expect(200)).body;
    expect(partial.complete).toBe(false);
    expect(partial.lines.map((line: any) => line.state)).toEqual(["converted", "eligible", "converted"]);
    expect(partial.lines[0].order.id).toBe(first.body.data.order.id);
    expect((await quoteRepo.getQuoteById(org, quote.id))!.convertedToOrderId).toBeNull();
    await convert(quote.id, [ids[0], ids[1]]).expect(409);
    await convert(quote.id, [ids[1]]).expect(201);
  }
  const all = (await preview(quote.id).expect(200)).body;
  expect(all.complete).toBe(true);
  expect(all.lines.map((line: any) => line.state)).toEqual(["converted", "converted", "converted"]);
  const first = all.lines[0].order.id, second = all.lines[1].order.id;
  expect(first).not.toBe(second);
  expect(all.lines[2].order.id).toBe(first);
  expect((await convert(quote.id, [ids[0], ids[2]]).expect(201)).body.data.order.id).toBe(first);
  const saved = (await quoteRepo.getQuoteById(org, quote.id))!;
  expect(saved.convertedToOrderId).toBe(second);
  expect(saved.lineItems.map(line => line.id)).toEqual(ids);
  const actual = await db.select().from(orderLineItems).where(inArray(orderLineItems.orderId, [first, second]));
  expect(actual.map(line => [line.quoteLineItemId, line.quantity, Number(line.totalPrice), line.productionNotes]).sort())
    .toEqual(ids.map((id, i) => [id, i + 1, [20, 30, 50][i], `Staff note ${i + 1}`]).sort());
  expect(await db.select().from(orders).where(and(eq(orders.quoteId, quote.id), eq(orders.organizationId, org)))).toHaveLength(2);
}, 180_000);

test("concurrent submissions from different actors reuse an exact selection and reject an overlap", async () => {
  const quote = await createQuote();
  const [first, second, third] = quote.lineItems.map(line => line.id);
  const [creation, retry] = await Promise.all([
    convert(quote.id, [first, third]).expect(201),
    convert(quote.id, [third, first], otherActor).expect(201),
  ]);
  expect(creation.body.data.order.id).toBe(retry.body.data.order.id);
  await convert(quote.id, [first, second]).expect(409);
  await request(app).delete(base(quote.id)).expect(409);
  const partial = (await preview(quote.id).expect(200)).body;
  expect(partial.complete).toBe(false);
  expect(partial.lines.map((line: any) => line.state)).toEqual(["converted", "eligible", "converted"]);
  expect(await db.select().from(orders).where(eq(orders.quoteId, quote.id))).toHaveLength(1);
});

test("quote-wide amounts are apportioned once and bundles stay together", async () => {
  const quote = await createQuote([50, 10, 50], { discount: 12.35, shipping: 725, tax: 6.14, bundle: true });
  const ids = quote.lineItems.map(line => line.id);
  const before = (await preview(quote.id).expect(200)).body;
  expect(before.splitBlockReason).toBeNull();
  expect(before.lines[1]).toMatchObject({ groupId: ids[0], subtotalCents: 0 });
  await convert(quote.id, [ids[0]]).expect(409);
  await convert(quote.id, [ids[2]]).expect(201);
  await convert(quote.id, [ids[0], ids[1]]).expect(201);
  const saved = await db.select().from(orders).where(eq(orders.quoteId, quote.id));
  const sumCents = (field: "subtotal" | "discount" | "tax" | "total") => saved.reduce((sum, order) => sum + Math.round(Number(order[field]) * 100), 0);
  expect(sumCents("subtotal")).toBe(10000);
  expect(sumCents("discount")).toBe(1235);
  expect(sumCents("tax")).toBe(614);
  expect(saved.reduce((sum, order) => sum + order.shippingCents, 0)).toBe(725);
  expect(sumCents("total")).toBe(10104);
  const rows = await db.select().from(orderLineItems).where(inArray(orderLineItems.quoteLineItemId, ids));
  const parent = rows.find(line => line.quoteLineItemId === ids[0])!;
  expect(rows.find(line => line.quoteLineItemId === ids[1])).toMatchObject({ orderId: parent.orderId, parentLineItemId: parent.id });
});

test("legacy all-lines converts once and ambiguous historical linkage stays closed", async () => {
  const quote = await createQuote();
  const order = (await convert(quote.id).expect(201)).body.data.order;
  expect(order.lineItems).toHaveLength(3);
  expect((await convert(quote.id).expect(201)).body.data.order.id).toBe(order.id);
  const historical = await createQuote();
  await db.update(orders).set({ quoteId: historical.id }).where(eq(orders.id, order.id));
  const legacy = (await preview(historical.id).expect(200)).body;
  expect(legacy).toMatchObject({ complete: true, orders: [{ id: order.id }], blockReason: expect.stringContaining("historical") });
  expect(legacy.lines.every((line: any) => line.state === "unavailable")).toBe(true);
  await convert(historical.id, [historical.lineItems[0].id]).expect(409);
});

test("the native protected preview selects exact saved lines and fails on stale or cross-tenant inputs", async () => {
  const quote = await createQuote();
  const id = quote.lineItems[0].id;
  const input = { quoteId: quote.id, selectedLineIds: [id] };
  const registry = staffOperationsFor(app);
  const review = await registry.preview("quotes.convert_to_order", staff(), input);
  expect(review.preview.details).toMatchObject({ lines: [{ id, number: 1 }], amounts: { subtotal: 2000 } });
  const previewToken = (await preview(quote.id).expect(200)).body.sourceFingerprint;
  await db.update(quoteLineItems).set({ description: "Revised after preview" }).where(eq(quoteLineItems.id, id));
  await convert(quote.id, [id], actor, previewToken).expect(409);
  await expect(orderRepo.convertQuoteToOrder(randomUUID(), quote.id, actor, { selectedLineIds: [id] })).rejects.toThrow("Quote not found");
  expect(await db.select().from(orders).where(eq(orders.quoteId, quote.id))).toHaveLength(0);
});
