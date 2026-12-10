import { afterAll, beforeAll, expect, test } from "@jest/globals";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import express from "express";
import request from "supertest";
import * as schema from "@shared/schema";
import { wrapPreviewPath } from "@shared/wrapNesting";
import { db, pool } from "../db";
import { staffOperationsFor } from "../operations";
import { registerWrapNestingRoutes } from "../operations/wrapNesting";
import { registerAssistantRoutes } from "../routes/assistant.routes";
import { AssistantService } from "../services/assistant/assistantService";
import type { AssistantOperatorDecisionProvider } from "../services/assistant/operatorRuntime";
import { DrizzleAssistantRepository } from "../storage/assistant.repo";
import { tenantContext } from "../tenantContext";

const app = express();
app.use(express.json());
const org = randomUUID(), other = randomUUID(), staff = randomUUID();
const headers = (tenant = org) => ({ "x-test-session": staff, "x-organization-id": tenant });
const authenticate: express.RequestHandler = (req, res, next) => {
  if (req.header("x-test-session") !== staff) { res.sendStatus(401); return; }
  Object.assign(req, { user: { id: staff, accountType: "INTERNAL_USER" } });
  next();
};
let decide: AssistantOperatorDecisionProvider["decide"];

beforeAll(async () => {
  await db.insert(schema.organizations).values([org, other].map(id => ({ id, name: "Synthetic wrap shop", slug: id })));
  await db.insert(schema.users).values({ id: staff, email: staff + "@example.invalid" });
  await db.insert(schema.userOrganizations).values([org, other].map(organizationId => ({ organizationId, userId: staff, role: "admin" as const })));
  await db.insert(schema.organizationAiSettings).values({ orgId: org, isEnabled: true, assistantEnabled: true });
  const guards = { isAuthenticated: authenticate, tenantContext, isAdmin: authenticate };
  registerWrapNestingRoutes(app, guards);
  const repository = new DrizzleAssistantRepository();
  const service = new AssistantService(repository,
    { getCapabilities: async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true }) },
    () => ({ decide: input => decide(input) }), { resolveProvider: async () => ({ enabled: true, model: "scripted", provider: "openai" }) } as never,
    staffOperationsFor(app));
  registerAssistantRoutes(app, guards, { repository, service });
});
afterAll(() => pool.end());

test("saved quote, saved order and ordinary chat use one native wrap preview", async () => {
  const [buyer] = await db.insert(schema.customers).values({ organizationId: org, companyName: "Synthetic customer" }).returning();
  const [film] = await db.insert(schema.materials).values({ organizationId: org, name: "Wrap film", sku: "WRAP-FILM", type: "roll", width: "54", costPerUnit: "1" }).returning();
  const [product] = await db.insert(schema.products).values({ organizationId: org, name: "Wrap print", description: "Film", primaryMaterialId: film.id, materialType: "roll" }).returning();
  const [quote] = await db.insert(schema.quotes).values({ organizationId: org, userId: staff, customerId: buyer.id, status: "draft", quoteNumber: 21224, totalPrice: "175" }).returning();
  const [order] = await db.insert(schema.orders).values({ organizationId: org, createdByUserId: staff, customerId: buyer.id, orderNumber: "21224", total: "175" }).returning();
  const dimensions = [[2,23.12,9.53],[2,28.52,12.25],[3,24,24],[4,24,13],[6,33,3.5],[2,12,12],[4,29,14.5]];
  const common = dimensions.map(([quantity, width, height]) => ({
    productId: product.id, width: String(width), height: String(height), quantity, productType: "wide_roll",
    pbv2SnapshotJson: { pbv2PricingSnapshot: { formulaVariables: { allow_rotation: true }, rollLayout: {
      materialId: film.id, printableWidthIn: 50, physicalRollWidthIn: 54,
    } } },
    selectedOptions: [{ optionId: "lamination", optionName: "Lamination", value: "Matte", setupCost: 0, calculatedCost: 0 }],
  }));
  const quoteLines = await db.insert(schema.quoteLineItems).values(common.map((line, i) => ({ ...line, quoteId: quote.id,
    productName: "Quote wrap " + (i + 1), displayOrder: i, linePrice: "25", priceBreakdown: { basePrice: 25, optionsPrice: 0, total: 25, formula: "fixture" },
  }))).returning();
  const orderLines = await db.insert(schema.orderLineItems).values(common.map((line, i) => ({ ...line, orderId: order.id,
    description: "Order wrap " + (i + 1), sortOrder: i, unitPrice: "25", totalPrice: "25",
  }))).returning();

  const quoteSetup = { kind: "quote", recordId: quote.id };
  const selection = { ...quoteSetup, lineIds: quoteLines.map(line => line.id), assumptions: {
    spacingIn: 0.1875, maxPanelLengthIn: 96,
  } };
  await request(app).post(wrapPreviewPath).set(headers(other)).send(quoteSetup).expect(404);
  await request(app).post(wrapPreviewPath).set(headers()).send({ ...selection, lineIds: [orderLines[0].id] }).expect(404);
  const initial = (await request(app).post(wrapPreviewPath).set(headers()).send(quoteSetup).expect(200)).body.data;
  expect(initial).toMatchObject({ assumptions: { physicalWidthIn: 54, usableWidthIn: 50, allowRotation: true }, result: null });
  expect(initial.lines[0]).toMatchObject({ film: { id: film.id, label: "Wrap film" }, laminate: { label: "Matte" } });
  const quoteNest = (await request(app).post(wrapPreviewPath).set(headers()).send(selection).expect(200)).body.data.result;
  const orderNest = (await request(app).post(wrapPreviewPath).set(headers()).send({ ...selection, kind: "order",
    recordId: order.id, lineIds: orderLines.map(line => line.id) }).expect(200)).body.data.result;
  expect(quoteNest).toMatchObject({ occupiedIn: orderNest.occupiedIn, placedCopies: 23 });
  expect(orderNest.runs[0].panels).toHaveLength(2);

  decide = async input => {
    if (!input.observations.length) {
      expect(input.operationCatalog?.map(op => op.id)).toContain("wrap_nesting.preview");
      return { kind: "call_tools", calls: [{ toolName: "application.dispatch", arguments: {
        operation: "wrap_nesting.preview", arguments: selection,
      } }] };
    }
    expect(input.observations.at(-1)?.result?.data).toMatchObject({ result: {
      occupiedIn: quoteNest.occupiedIn, requestedCopies: 23, placedCopies: 23,
    } });
    return { kind: "complete", response: "The 23 copies occupy " + quoteNest.occupiedIn.toFixed(2) + " inches in two panels." };
  };
  const chat = (await request(app).post("/api/assistant/conversations").set(headers()).send({}).expect(201)).body.data;
  const turn = await request(app).post("/api/assistant/conversations/" + chat.id + "/turns").set(headers()).send({
    clientRequestId: randomUUID(), message: "Recalculate the wrap footage for this quote.",
    context: { contextVersion: "v1", route: "/", pageTitle: "Workspace", capturedAt: new Date().toISOString(), unsavedChanges: false },
  }).expect(201);
  expect(turn.body.data.message.content).toContain(quoteNest.occupiedIn.toFixed(2));
  expect(turn.body.data.message.structuredCards.some((card: { kind: string }) => card.kind === "action_proposal")).toBe(false);
  expect((await db.select().from(schema.quoteLineItems).where(eq(schema.quoteLineItems.quoteId, quote.id))).map(row => row.linePrice)).toEqual(Array(7).fill("25.00"));
  // Simulate a committed editor quantity change before the next calculation.
  await db.update(schema.quoteLineItems).set({ quantity: 3 }).where(eq(schema.quoteLineItems.id, quoteLines[0].id));
  const changed = (await request(app).post(wrapPreviewPath).set(headers()).send(selection).expect(200)).body.data.result;
  expect(changed).toMatchObject({ requestedCopies: 24, placedCopies: 24 });
});
