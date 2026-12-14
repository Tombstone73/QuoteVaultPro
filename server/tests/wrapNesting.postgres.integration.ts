import { afterAll, beforeAll, expect, test } from "@jest/globals";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import express from "express";
import request from "supertest";
import * as schema from "@shared/schema";
import { wrapPreviewPath, type WrapPreview, type WrapPreviewInput } from "@shared/wrapNesting";
import { db, pool } from "../db";
import { staffOperationsFor } from "../operations";
import { registerWrapNestingRoutes } from "../operations/wrapNesting";
import { registerAssistantRoutes } from "../routes/assistant.routes";
import { AssistantService } from "../services/assistant/assistantService";
import type { AssistantOperatorDecisionProvider } from "../services/assistant/operatorRuntime";
import { DrizzleAssistantRepository } from "../storage/assistant.repo";
import { tenantContext } from "../tenantContext";

const dimensions = [[2,23.12,9.53],[2,28.52,12.25],[3,24,24],[4,24,13],[6,33,3.5],[2,12,12],[4,29,14.5]];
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

  const oversized = orderLines[0];
  await db.update(schema.orderLineItems).set({ width: "73", height: "59" }).where(eq(schema.orderLineItems.id, oversized.id));
  const staffPreview = { kind: "order", recordId: order.id, lineIds: [oversized.id],
    assumptions: { usableWidthIn: 50, allowRotation: false, leadIn: 0, trailIn: 0, billingScope: "run", billingIncrementIn: 12 },
  };
  const partial = (await request(app).post(wrapPreviewPath).set(headers()).send(staffPreview).expect(200)).body.data.result;
  expect(partial).toMatchObject({ requestedCopies: 2, placedCopies: 0, productionIn: null, billableIn: null });
  const tilePlan = { lineId: oversized.id, overlapIn: 1, rotated: false, finishedWidthsIn: [40] };
  const tiled = (await request(app).post(wrapPreviewPath).set(headers()).send({ ...staffPreview, tilePlans: [tilePlan] })
    .expect(200)).body.data.result;
  expect(tiled).toMatchObject({ requestedCopies: 2, placedCopies: 2, placedTiles: 4, productionIn: 236, billableIn: 240 });
  const rejected = await request(app).post(wrapPreviewPath).set(headers()).send({
    ...staffPreview, tilePlans: [{ ...tilePlan, finishedWidthsIn: [50] }],
  }).expect(400);
  expect(rejected.body.message).toContain("including overlap");
  const [unchanged] = await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.id, oversized.id));
  expect(unchanged).toMatchObject({ width: "73.00", height: "59.00", quantity: 2, totalPrice: "25.00" });
});

test("per-line rotation overrides respect selection and leave saved defaults and preferences intact", async () => {
  const [buyer] = await db.insert(schema.customers).values({ organizationId: org, companyName: "Rotation fixture" }).returning();
  const [product] = await db.insert(schema.products).values({ organizationId: org, name: "Rotation fixture",
    description: "Roll", materialType: "roll", pricingProfileConfig: { allowRotation: false } }).returning();
  const [order] = await db.insert(schema.orders).values({ organizationId: org, createdByUserId: staff, customerId: buyer.id,
    orderNumber: "QA-ROTATION", total: "0" }).returning();
  const settings = [
    { formulaVariables: { allow_rotation: 0 }, formulaVariableSources: { allow_rotation: "default.allow_rotation=false" } },
    { formulaVariables: { allow_rotation: false }, formulaVariableSources: { allow_rotation: "product.pricingProfileConfig.allowRotation" } },
    { formulaVariables: { allow_rotation: false }, formulaVariableSources: { allow_rotation: "pbv2.choice:direction" }, rawSelections: { direction: "no" } },
    { formulaVariables: { allow_rotation: 0 } },
    null,
  ];
  const lines = await db.insert(schema.orderLineItems).values(settings.map((pricing, index) => ({
    orderId: order.id, productId: product.id, productType: "wide_roll", description: "Shape " + index,
    unitPrice: "0", totalPrice: "0", width: "55", height: "16", quantity: 1, sortOrder: index,
    pbv2SnapshotJson: pricing ? { pbv2PricingSnapshot: pricing } : null,
  }))).returning();
  const input = { kind: "order", recordId: order.id };
  async function preview(allowRotation?: boolean, rotationOverrides?: WrapPreviewInput["rotationOverrides"]): Promise<WrapPreview> {
    const response = await request(app).post(wrapPreviewPath).set(headers()).send({
      ...input, lineIds: lines.map(line => line.id), assumptions: { usableWidthIn: 50, allowRotation }, rotationOverrides,
    }).expect(200);
    return response.body.data;
  }
  const off = await preview();
  expect(off.assumptions.allowRotation).toBe(false);
  expect(off.result?.placedCopies).toBe(0);
  expect(off.lines.map(line => line.rotationLock)).toEqual([undefined, undefined, "explicit", "unverified", undefined]);
  const on = await preview(true);
  expect(on.assumptions.allowRotation).toBe(true);
  expect(on.lines.map(line => line.rotationLocked)).toEqual([false, false, true, true, false]);
  expect(on.result?.placedCopies).toBe(3);
  expect(on.result?.runs.flatMap(run => run.panels.flatMap(panel => panel.placements)).map(piece => [piece.w, piece.h, piece.rotated]))
    .toEqual([[16,55,true],[16,55,true],[16,55,true]]);
  expect(on.result?.runs.flatMap(run => run.unplaced)).toMatchObject([
    { lineId: lines[2].id, reason: "width" },
    { lineId: lines[3].id, reason: "width" },
  ]);
  expect(off.supportsLineRotationOverrides).toBe(true);
  const lineAllow = await preview(false, [lines[0], lines[2], lines[3]].map(line => ({ lineId: line.id, rotation: "allow" })));
  expect(lineAllow.result?.runs.flatMap(run => run.panels.flatMap(panel => panel.placements))
    .map(piece => [piece.lineId, piece.w, piece.h, piece.rotated])).toEqual(
      [lines[0], lines[2], lines[3]].map(line => [line.id, 16, 55, true]),
    );
  const lineKeep = await preview(true, [{ lineId: lines[0].id, rotation: "keep" }]);
  expect(lineKeep.result?.runs.flatMap(run => run.unplaced)).toMatchObject([
    { lineId: lines[0].id }, { lineId: lines[2].id }, { lineId: lines[3].id },
  ]);
  expect((await preview()).result?.placedCopies).toBe(0);
  expect(lineKeep.lines).toEqual(off.lines);

  await request(app).post(wrapPreviewPath).set(headers()).send({
    ...input, lineIds: [lines[0].id], rotationOverrides: [{ lineId: lines[1].id, rotation: "keep" }],
  }).expect(400);
  await request(app).post(wrapPreviewPath).set(headers()).send({
    ...input, lineIds: [lines[0].id],
    rotationOverrides: [{ lineId: lines[0].id, rotation: "allow" }, { lineId: lines[0].id, rotation: "keep" }],
  }).expect(400);
});

test("mixed saved laminate formats share a run, while different or missing materials stay separate", async () => {
  const [buyer] = await db.insert(schema.customers).values({ organizationId: org, companyName: "Laminate fixture" }).returning();
  const [film, otherFilm] = await db.insert(schema.materials).values(["Same", "Different"].map(name => ({
    organizationId: org, name: name + " film", sku: "FIXTURE-" + name, type: "roll", width: "54", costPerUnit: "1",
  }))).returning();
  const tree = { schemaVersion: 2, rootNodeIds: ["finish-node"], edges: [], nodes: {
    "finish-node": { id: "finish-node", kind: "question", label: "Lamination", input: {
      type: "select", selectionKey: "surface_finish", defaultValue: "gloss",
    }, choices: [
      { id: "laminate-choice-1", value: "gloss", label: "Gloss" },
      { id: "laminate-choice-2", value: "matte", label: "Matte" },
      { id: "laminate-choice-3", value: "none", label: "No Lamination" },
    ] },
  } };
  const historicalTree = { ...tree, nodes: { "finish-node": { ...tree.nodes["finish-node"],
    kind: undefined, type: "INPUT", key: "surface_finish", input: { type: "select" },
  } } };
  const [product] = await db.insert(schema.products).values({ organizationId: org, name: "Fixture Wrap", description: "Film",
    primaryMaterialId: film.id, materialType: "roll", optionTreeJson: tree }).returning();
  const [order] = await db.insert(schema.orders).values({ organizationId: org, createdByUserId: staff, customerId: buyer.id,
    orderNumber: "QA-LAMINATE", total: "0" }).returning();
  const choices = (value: unknown) => ({ schemaVersion: 2, selected: { surface_finish: { value } } });
  const summary = (value: string) => [{ optionId: "finish-node", optionName: "Lamination", value, setupCost: 0, calculatedCost: 0 }];
  const common = { orderId: order.id, productId: product.id, productType: "wide_roll", description: "Fixture line",
    unitPrice: "0", totalPrice: "0", width: "15", height: "20", quantity: 1, pbv2SnapshotJson: { treeJson: tree } };
  const [first, second, third, fourth, fifth, sixth, seventh, matte, blank, missing, differentFilm, noLaminate] =
    await db.insert(schema.orderLineItems).values([
      ...dimensions.map(([quantity, width, height], i) => ({
        ...common, quantity, width: String(width), height: String(height), sortOrder: i,
        ...(i === 1 ? { selectedOptions: summary("gloss"), pbv2SnapshotJson: null } :
          i === 2 ? { specsJson: { selectedOptions: summary("laminate-choice-1") }, pbv2SnapshotJson: { treeJson: historicalTree } } :
          i === 3 ? { pbv2SnapshotJson: { treeJson: tree, selections: choices("laminate-choice-1") } } :
          { optionSelectionsJson: choices({ choiceId: "laminate-choice-1" }) }),
      })),
      { ...common, sortOrder: 7, optionSelectionsJson: choices("matte") },
      { ...common, sortOrder: 8, optionSelectionsJson: choices(null) },
      { ...common, sortOrder: 9 },
      { ...common, sortOrder: 10, materialId: otherFilm.id, optionSelectionsJson: choices("gloss") },
      { ...common, sortOrder: 11, optionSelectionsJson: choices("none") },
    ]).returning();
  const benchmarkIds = [first, second, third, fourth, fifth, sixth, seventh].map(line => line.id);
  const assumptions = { usableWidthIn: 50, spacingIn: 0.1875, allowRotation: true, maxPanelLengthIn: 96 };
  async function preview(lineIds: string[]): Promise<WrapPreview> {
    const response = await request(app).post(wrapPreviewPath).set(headers()).send({
      kind: "order", recordId: order.id, lineIds, assumptions,
    }).expect(200);
    return response.body.data;
  }
  const benchmark = await preview(benchmarkIds);
  const { result } = benchmark;
  expect({
    labels: benchmark.lines.map(line => typeof line.laminate === "object" ? line.laminate?.label : line.laminate),
    runs: result!.runs.length, placed: result!.placedCopies,
  }).toEqual({ labels: Array(7).fill("Gloss"), runs: 1, placed: 23 });
  expect(result!.runs[0].lineIds).toEqual(benchmarkIds);

  const contrasted = await preview([first, second, matte, blank, missing, differentFilm, noLaminate].map(line => line.id));
  expect(contrasted.lines.map(line => line.laminate === "none" ? "none" : line.laminate?.label ?? null))
    .toEqual(["Gloss", "Gloss", "Matte", null, null, "Gloss", "none"]);
  expect(contrasted.result!.runs.map(run => run.lineIds)).toEqual([
    [first.id, second.id], [matte.id], [blank.id], [missing.id], [differentFilm.id], [noLaminate.id],
  ]);
});
