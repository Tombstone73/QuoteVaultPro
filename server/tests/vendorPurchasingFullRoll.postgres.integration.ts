import { afterAll, beforeAll, expect, test } from "@jest/globals";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { z } from "zod";
import * as schema from "@shared/schema";
import { calculateUsableRollCapacity } from "@shared/materialUnits";
import { assistantContextEnvelopeSchema, purchasingFieldDecisionSchema, purchasingUnitDecisionSchema, type AssistantStructuredCard, type PurchasingUnitDecision } from "@shared/assistantContracts";
import { db, pool } from "../db";
import { createVendorPurchasingBinding } from "../services/assistant/vendorPurchasingBinding";
import { readPurchasingState, selectPurchasingSource } from "../services/assistant/vendorPurchasingStore";
import { interactWithPurchasingReview } from "../services/assistant/vendorPurchasingInteraction";
import { supportsProvisionalTax, type Evidence } from "../services/assistant/vendorPurchasingPreparation";
import { materialMutationService } from "../services/materialMutation.service";
import { createPurchasingExecutionCommand } from "../services/assistant/execution/purchasingCommands";
import { ExecutionPlanningService } from "../services/assistant/execution/executionPlanningService";
import { DrizzleAssistantExecutionRepository } from "../storage/assistantExecution.repo";
import { DrizzleAssistantRepository } from "../storage/assistant.repo";
import type { ExecutionActorScope } from "../services/assistant/execution/types";
import { registerProcurementRoutes } from "../routes/procurement.routes";

// Assigned isolated root only. Real local SQL, original-file reads, canonical
// material mutation and purchasing GO. Only the final explicit native-receipt
// regression receives stock; no external transport/provider calls are made.
const org = randomUUID(), foreignOrg = randomUUID(), actor = randomUUID(), otherActor = randomUUID(), providerId = randomUUID();
const commandName = "purchasing.create_draft_from_vendor_document";
const permissions = ["assistant.internal_staff", "assistant.purchasing.attach_vendor_document", `assistant.${commandName}`];
const aiWrites = ["ai_execution_plans", "ai_confirmations", "ai_execution_steps", "ai_idempotency_records", "ai_audit_events"];
const interactionWrites = ["ai_operator_tasks", "ai_messages", "ai_conversations"];
let storageRoot: string;
function planner() {
  const command = createPurchasingExecutionCommand(commandName);
  return new ExecutionPlanningService(new DrizzleAssistantExecutionRepository(), { get: name => name === commandName ? command : undefined, list: () => [command] }, { allowProductionExecution: true });
}
const executionScope = (): ExecutionActorScope => ({ organizationId: org, userId: actor, organizationRole: "owner", authorityStatus: "resolved", permissions, environment: "test" });
async function snapshot() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const tables = (await client.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows;
    const state: Record<string, string> = {};
    for (const { tablename } of tables) {
      const table = String(tablename).replaceAll('"', '""');
      state[tablename] = (await client.query(`SELECT md5(coalesce(string_agg(row_to_json(t)::text,E'\\n' ORDER BY row_to_json(t)::text),'')) AS hash FROM public."${table}" t`)).rows[0].hash;
    }
    await client.query("COMMIT"); return state;
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
}
function onlyChanged(before: Record<string, string>, after: Record<string, string>, allowed: string[]) {
  expect(Object.keys(after).filter(table => before[table] !== after[table] && !allowed.includes(table))).toEqual([]);
}
function unitDecision(cards: AssistantStructuredCard[]): PurchasingUnitDecision {
  const card = cards.find(c => c.kind === "missing_information" && c.details?.unitDecision);
  if (!card || card.kind !== "missing_information") throw new Error(`No structured unit decision: ${JSON.stringify(cards)}`);
  return purchasingUnitDecisionSchema.parse(card.details?.unitDecision);
}
const identity = (q: PurchasingUnitDecision) => ({ reviewId: q.reviewId, expectedVersion: q.expectedVersion, sourceAttachmentId: q.sourceAttachmentId, lineIndex: q.lineIndex, materialId: q.materialId });
beforeAll(async () => {
  expect((await pool.query("SELECT current_database() AS name,host(inet_server_addr()) AS host,inet_server_port() AS port")).rows[0]).toEqual({ name: "printershero_vendor_full_roll_test", host: "127.0.0.1", port: 55636 });
  storageRoot = await mkdtemp("C:\\Users\\dale9\\AppData\\Local\\Temp\\kilo\\vendor-full-roll-files-");
  process.env.FILE_STORAGE_ROOT = storageRoot;
  await db.insert(schema.organizations).values([{ id: org, name: "Synthetic full roll QA", slug: org }, { id: foreignOrg, name: "Synthetic foreign QA", slug: foreignOrg }]);
  await db.insert(schema.users).values([{ id: actor, role: "admin", accountType: "INTERNAL_USER" }, { id: otherActor, role: "employee", accountType: "INTERNAL_USER" }]);
  await db.insert(schema.userOrganizations).values([{ organizationId: org, userId: actor, role: "owner" }, { organizationId: org, userId: otherActor, role: "member" }]);
  await db.insert(schema.companySettings).values({ organizationId: org, companyName: "Synthetic Full Roll Purchasing" });
  await db.insert(schema.storageProviderConfigs).values({ id: providerId, organizationId: org, providerType: "local_filesystem", role: "canonical", displayName: "Synthetic full roll originals", status: "validated", configJson: {} });
});
afterAll(async () => {
  await pool.end();
  if (storageRoot) { await rm(storageRoot, { recursive: true, force: true }); await expect(access(storageRoot)).rejects.toThrow(); }
  delete process.env.FILE_STORAGE_ROOT;
});

async function fixture(conversion: string | null = "675", image = false, waste: { edgeWasteInPerSide?: string; leadWasteFt?: string; tailWasteFt?: string } = {}) {
  const materialId = randomUUID(), vendorId = randomUUID(), conversationId = randomUUID(), attachmentId = randomUUID(), fileId = randomUUID(), turnId = randomUUID(), messageId = randomUUID();
  const sku = `ROLL-${materialId}`, vendorName = `Synthetic roll supplier ${vendorId}`;
  await db.insert(schema.vendors).values({ id: vendorId, organizationId: org, name: vendorName });
  await db.insert(schema.materials).values({ id: materialId, organizationId: org, name: `Synthetic film ${materialId}`, sku, vendorSku: `SUP-${materialId}`, preferredVendorId: vendorId,
    type: "roll", materialForm: "roll", inventoryUnit: "square_foot", consumptionUnit: "square_foot", width: "54", rollLengthFt: "150", costPerRoll: "238", vendorCostPerUnit: "238", costPerUnit: "0.3526", vendorCostUnit: "each", inventoryUnitsPerPurchaseUnit: conversion, stockQuantity: "37", edgeWasteInPerSide: "0", leadWasteFt: "0", tailWasteFt: "0", ...waste });
  const evidence: Evidence = { vendorName, invoiceRef: `FULL-${randomUUID()}`, documentTitle: "Invoice", documentDate: "2026-12-02", poNumber: null, currency: "USD", subtotal: "476.00", tax: "0.00", freight: "0.00", total: "476.00", otherCharges: [],
    lines: [{ vendorSku: sku, description: "Synthetic film 54 in x 150 ft", quantity: "2", unit: "item", unitCost: "238.00", lineTotal: "476.00", excerpt: `2 item Synthetic film 54 in x 150 ft ${sku} @ 238.00 = 476.00` }] };
  const fileName = image ? "synthetic-roll-invoice.png" : "synthetic-roll-invoice.txt", mimeType = image ? "image/png" : "text/plain";
  const sharp = image ? (await import("sharp")).default : null;
  const imageLines = [evidence.documentTitle, evidence.vendorName, evidence.invoiceRef, evidence.documentDate, evidence.lines[0].excerpt, "Subtotal 476.00; tax 0.00; freight 0.00; total USD 476.00"];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="600"><rect width="100%" height="100%" fill="white"/>${imageLines.map((line, i) => `<text x="20" y="${50 + i * 70}" font-size="20">${line}</text>`).join("")}</svg>`;
  const bytes = sharp ? await sharp(Buffer.from(svg)).png().toBuffer() : Buffer.from(JSON.stringify(evidence)), localPath = attachmentId + (image ? ".png" : ".txt"), originalPath = path.join(storageRoot, localPath);
  await writeFile(originalPath, bytes);
  await db.insert(schema.aiConversations).values({ id: conversationId, orgId: org, userId: actor, title: "Synthetic full roll review" });
  const uploadMessageId = randomUUID();
  await db.insert(schema.aiMessages).values({id:uploadMessageId,orgId:org,conversationId,actorUserId:actor,role:'user',sequence:0,content:'Review this original.'});
  await db.insert(schema.fileRecords).values({ id: fileId, organizationId: org, originalFilename: fileName, mimeType, sizeBytes: bytes.length, checksum:createHash('sha256').update(bytes).digest('hex'), lifecycleState: "stored_hot", createdByUserId: actor });
  await db.insert(schema.storagePlacements).values({ fileRecordId: fileId, providerConfigId: providerId, localPathRef: localPath, sizeBytes: bytes.length });
  await db.insert(schema.aiMessageAttachments).values({ id: attachmentId, orgId: org, conversationId, messageId:uploadMessageId, uploadedByUserId: actor, fileRecordId: fileId, originalFilename: fileName, mimeType, sizeBytes: bytes.length });
  const context = assistantContextEnvelopeSchema.parse({ contextVersion: "v1", route: "/purchase-orders", pageTitle: "Purchasing", unsavedChanges: false, capturedAt: new Date().toISOString() });
  const owner = { organizationId: org, userId: actor, conversationId };
  const trusted = { scope: { organizationId: org, userId: actor }, actor: { userId: actor, email: null, organizationRole: "owner" }, correlationId: randomUUID(), conversationId, permissions, context, goal: "Prepare a new draft purchase order from this invoice for my confirmation." };
  const before = await snapshot();
  const binding = createVendorPurchasingBinding({ attachmentIds: [attachmentId] });
  const response = await binding.execute({ arguments: { mode: "extract", target: "draft", attachmentId, evidence }, context: trusted });
  expect(response.status).toBe("succeeded");
  onlyChanged(before, await snapshot(), ["ai_operator_tasks"]);
  const cards = response.presentation?.cards ?? [], question = unitDecision(cards);
  expect(question).toMatchObject({ sourceAttachmentId: attachmentId, lineIndex: 0, materialId });
  expect((await readPurchasingState(owner))?.state.review).toBeNull();
  await db.insert(schema.aiTurns).values({ id: turnId, orgId: org, conversationId, userId: actor, correlationId: randomUUID(), status: "responded" });
  await db.insert(schema.aiMessages).values({ id: messageId, orgId: org, conversationId, turnId, actorUserId: actor, role: "assistant", sequence: 1, content: question.question, structuredCards: cards });
  const click = (q: PurchasingUnitDecision, decision: "yes" | "no" | "correct" | "resume") => interactWithPurchasingReview(owner, permissions, { ...identity(q), action: "unit", decision });
  return { materialId, vendorId, owner, evidence, attachmentId, bytes, originalPath, context, question, click, turnId, messageId };
}
async function planFor(f: Pick<Awaited<ReturnType<typeof fixture>>, "owner" | "context">, cards: AssistantStructuredCard[]) {
  const card = cards.find(c => c.kind === "action_proposal");
  if (!card || card.kind !== "action_proposal" || !card.plan) throw new Error(`Expected a protected purchasing proposal: ${JSON.stringify(cards)}`);
  const service = planner();
  const plan = await service.createPlan(executionScope(), { conversationId: f.owner.conversationId, commandName, arguments: { conversationId: f.owner.conversationId, vendorId: card.plan.vendorId, proposalId: card.plan.proposalId, proposalFingerprint: card.plan.proposalFingerprint }, context: f.context });
  const issued = await service.issueConfirmation(executionScope(), plan.id, plan.version);
  return { service, confirmation: { planId: plan.id, expectedVersion: issued.plan.version, token: issued.token, context: f.context } };
}

test("structured full-roll Yes preserves supplier item evidence, Material and inventory; it is not purchasing GO", async () => {
  const f = await fixture(), before = await snapshot();
  expect(f.question).toMatchObject({ stage: "question", canConfirm: true });
  const result = await f.click(f.question, "yes");
  onlyChanged(before, await snapshot(), interactionWrites);
  expect(result.turnId).toBe(f.turnId);
  const saved = await readPurchasingState(f.owner);
  expect(saved?.state.source).toEqual(f.evidence); expect(saved?.state.effective.lines[0].unit).toBe("item");
  expect(saved?.state.review).not.toBeNull();
  expect(saved?.state.selections.unitEvidence?.[0]).toMatchObject({ materialId: f.materialId, nativePoUnit: "each", rollsPerItem: 1, inventoryUnitsPerPurchaseUnit: "675.000000" });
  expect(await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.attachmentId))).toHaveLength(0);
  const [message] = await db.select().from(schema.aiMessages).where(eq(schema.aiMessages.id, f.messageId));
  expect(message.structuredCards).toEqual(result.cards);
  const after = await snapshot();
  await expect(f.click(f.question, "yes")).rejects.toThrow(); expect(await snapshot()).toEqual(after);
});

async function modelFixture(quoteMode: "exact" | "wrong_quote" | "changed_quantity" = "exact", options: { multiline?: boolean; flattened?: boolean; carton?: boolean; provisional?: boolean; finalMissingTax?: boolean; explicitZero?: boolean } = {}) {
  const materialId = randomUUID(), vendorId = randomUUID(), conversationId = randomUUID(), attachmentId = randomUUID(), fileId = randomUUID();
  const sku = `MODEL-${materialId}`, vendorName = `Synthetic model supplier ${vendorId}`;
  await db.insert(schema.vendors).values({ id: vendorId, organizationId: org, name: vendorName });
  const description = options.carton ? "Synthetic coated sheet" : "Synthetic film 54 in x 150 ft", supplierUnit = options.carton ? "carton" : "item", unitCost = options.carton ? "12.00" : "238.00", extended = options.carton ? "24.00" : "476.00";
  await db.insert(schema.materials).values({ id: materialId, organizationId: org, name: options.carton ? description : "Synthetic film", sku, vendorSku: sku, preferredVendorId: vendorId, type: options.carton ? "sheet" : "roll", materialForm: options.carton ? "sheet" : "roll", inventoryUnit: options.carton ? "sheet" : "square_foot", consumptionUnit: options.carton ? "sheet" : "square_foot", width: options.carton ? null : "54", rollLengthFt: options.carton ? null : "150", costPerRoll: options.carton ? null : "238", vendorCostPerUnit: unitCost, costPerUnit: options.carton ? "1.00" : "0.3939", vendorCostUnit: options.carton ? "case" : "each", inventoryUnitsPerPurchaseUnit: options.carton ? "12" : "675", stockQuantity: "37", edgeWasteInPerSide: options.carton ? "0" : "2", leadWasteFt: options.carton ? "0" : "1", tailWasteFt: options.carton ? "0" : "4" });
  const fragments = options.multiline ? [`SKU ${sku}`, description, `Quantity 2 ${supplierUnit}`, `Unit cost USD ${unitCost}`, `Line total USD ${extended}`, ...(options.carton ? ["12 sheets per carton"] : [])] : [`2 ${supplierUnit} ${description} ${sku} @ ${unitCost} = ${extended}`];
  const provisionalMissing = options.provisional && !options.explicitZero;
  const evidence: Evidence = { vendorName, invoiceRef: `MODEL-${randomUUID()}`, documentTitle: options.provisional ? "Order confirmation" : "Invoice", documentDate: "2026-12-03", poNumber: null, currency: "USD", subtotal: extended, tax: (options.provisional || options.finalMissingTax) && !options.explicitZero ? null : "0.00", freight: "0.00", total: provisionalMissing ? null : extended, otherCharges: [], ...(provisionalMissing ? { otherSourceValues: [{ description: "Total before tax", amount: extended }] } : {}), lines: [{ vendorSku: sku, description, quantity: "2", unit: supplierUnit, unitCost, lineTotal: extended, excerpt: fragments.join(options.flattened ? " " : "\n") }] };
  // Native mapping proposals are separate from immutable source extraction;
  // neither proposal vocabulary nor source claims are manufactured in bytes.
  const bytes = Buffer.from([evidence.documentTitle, vendorName, `Document reference: ${evidence.invoiceRef}`, "Date: 2026-12-03", "USD", ...fragments, `Subtotal: ${extended}`, ...(evidence.tax === null ? [] : ["Tax: 0.00"]), "Freight: 0.00", `${provisionalMissing ? "Total before tax" : "Total"}: ${extended}`].join(options.flattened ? " " : "\n"));
  expect(bytes.toString()).not.toMatch(/modelProposals|purchaseUnit|one_full_roll_per_supplier_unit/);
  const sha256 = createHash("sha256").update(bytes).digest("hex"), originalPath = path.join(storageRoot, attachmentId + ".txt");
  await writeFile(originalPath, bytes);
  await db.insert(schema.aiConversations).values({ id: conversationId, orgId: org, userId: actor, title: "Synthetic model unit review" });
  await db.insert(schema.fileRecords).values({ id: fileId, organizationId: org, originalFilename: "synthetic-model-invoice.txt", mimeType: "text/plain", sizeBytes: bytes.length, checksum: sha256, lifecycleState: "stored_hot", createdByUserId: actor });
  await db.insert(schema.storagePlacements).values({ fileRecordId: fileId, providerConfigId: providerId, localPathRef: attachmentId + ".txt", sizeBytes: bytes.length });
  await db.insert(schema.aiMessageAttachments).values({ id: attachmentId, orgId: org, conversationId, uploadedByUserId: actor, fileRecordId: fileId, originalFilename: "synthetic-model-invoice.txt", mimeType: "text/plain", sizeBytes: bytes.length });
  const owner = { organizationId: org, userId: actor, conversationId }, context = assistantContextEnvelopeSchema.parse({ contextVersion: "v1", route: "/purchase-orders", pageTitle: "Purchasing", unsavedChanges: false, capturedAt: new Date().toISOString() });
  const trusted = { scope: { organizationId: org, userId: actor }, actor: { userId: actor, email: null, organizationRole: "owner" }, correlationId: randomUUID(), conversationId, permissions, context, goal: "Prepare a new draft PO from this original for my review." };
  await selectPurchasingSource(owner, [attachmentId]);
  const before = await snapshot(), binding = createVendorPurchasingBinding({ attachmentIds: [attachmentId] });
  if (provisionalMissing) expect(supportsProvisionalTax(evidence, bytes.toString())).toBe(true);
  const extracted = await binding.execute({ arguments: { mode: "extract", readCatalog: true, target: "draft", attachmentId, evidence }, context: trusted });
  if (extracted.status !== "succeeded") throw new Error(`readCatalog extraction failed: ${JSON.stringify(extracted)}`);
  expect(extracted.pendingQuestion).toBeUndefined();
  onlyChanged(before, await snapshot(), ["ai_operator_tasks"]);
  const catalog = z.object({ version: z.number().int(), catalogLines: z.array(z.object({ lineIndex: z.number().int(), candidates: z.array(z.object({ id: z.string(), purchaseUnit: z.string() })) })) }).parse(extracted.result?.data);
  const candidate = catalog.catalogLines.find(l => l.lineIndex === 0)?.candidates.find(c => c.id === materialId);
  expect(candidate).toBeDefined(); if (!candidate) throw new Error("Real scoped catalog omitted the fixture material");
  const citations = options.multiline ? fragments : [sku, description, `2 ${supplierUnit}`, `@ ${unitCost}`, `= ${extended}`];
  const proposals = [{ lineIndex: 0, materialId: candidate.id, purchaseUnit: candidate.purchaseUnit, quantity: quoteMode === "changed_quantity" ? "3" : "2", unitCost, sourceAttachmentId: attachmentId, references: (quoteMode === "wrong_quote" ? [sku, "An invented unsupported supplier line"] : citations).map(quote => ({ quote })) }];
  const beforeProposal = await snapshot();
  const response = await binding.execute({ arguments: { mode: "propose", expectedVersion: catalog.version, proposals }, context: trusted });
  onlyChanged(beforeProposal, await snapshot(), ["ai_operator_tasks"]);
  const cards = response.presentation?.cards ?? [];
  const beforePublication = await snapshot();
  expect(await new DrizzleAssistantRepository().createFoundationTurn({ ...owner, actor: { userId: actor, email: null, ipAddress: null, userAgent: null }, message: trusted.goal, attachmentIds: [attachmentId], context, response: "Synthetic model unit review.", correlationId: randomUUID(), status: "responded", structuredCards: cards })).not.toBeNull();
  onlyChanged(beforePublication, await snapshot(), Object.keys(beforePublication).filter(table => table.startsWith("ai_")));
  return { materialId, vendorId, owner, context, trusted, binding, evidence, proposals, bytes, sha256, attachmentId, originalPath, cards, response };
}

test("model interpretation from extracted source and real catalog prepares GO without fake staff confirmation; original, duplicates and replay stay safe with no stock", async () => {
  const f = await modelFixture(), saved = (await readPurchasingState(f.owner))!.state;
  expect(f.cards.some(c => c.kind === "action_proposal")).toBe(true);
  expect(f.cards.some(c => c.kind === "missing_information" && c.details?.unitDecision)).toBe(false);
  expect(saved.source).toEqual(f.evidence); expect(saved.original.sha256).toBe(f.sha256);
  expect(saved.selections.unitEvidence?.[0]).toBeUndefined();
  expect(saved.modelProposals).toEqual(f.proposals);
  expect((await db.select().from(schema.materials).where(eq(schema.materials.id, f.materialId)))[0].stockQuantity).toBe("37.000000");
  const p = await planFor(f, f.cards), beforeGo = await snapshot();
  expect((await p.service.confirmAndExecute(executionScope(), p.confirmation)).result?.status).toBe("succeeded");
  onlyChanged(beforeGo, await snapshot(), [...aiWrites, "purchase_orders", "purchase_order_line_items", "purchase_order_vendor_documents", "global_variables", "audit_logs"]);
  const [document] = await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.attachmentId));
  expect(document.originalBytes).toEqual(f.bytes); expect(document.sha256).toBe(f.sha256);
  const [line] = await db.select().from(schema.purchaseOrderLineItems).where(eq(schema.purchaseOrderLineItems.purchaseOrderId, document.purchaseOrderId));
  expect(line).toMatchObject({ materialId: f.materialId, inventoryUnitsPerPurchaseUnit: "675.000000", quantityOrdered: "2.00", quantityReceived: "0.00" });
  const applied = await snapshot(); expect((await planner().confirmAndExecute(executionScope(), p.confirmation)).result?.status).toBe("succeeded"); expect(await snapshot()).toEqual(applied);
  const duplicate = await f.binding.execute({ arguments: { mode: "inspect" }, context: f.trusted });
  expect(duplicate.presentation?.cards?.some(c => c.kind === "action_proposal")).not.toBe(true);
  expect(await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.attachmentId))).toHaveLength(1);
  expect((await db.select().from(schema.materials).where(eq(schema.materials.id, f.materialId)))[0].stockQuantity).toBe("37.000000");
});

test.each(["wrong_quote", "changed_quantity"] as const)("model interpretation with %s cannot invent source support or change the extracted purchase quantity", async mode => {
  const f = await modelFixture(mode), saved = (await readPurchasingState(f.owner))!.state;
  expect(f.cards.some(c => c.kind === "action_proposal")).toBe(false);
  expect(saved.review).toBeNull(); expect(saved.selections.unitEvidence?.[0]).toBeUndefined();
});

test("model interpretation uses multiple source fragments across genuine multiline evidence instead of a physical-row template", async () => {
  const f = await modelFixture("exact", { multiline: true }), saved = (await readPurchasingState(f.owner))!.state;
  expect(f.response.status).toBe("succeeded"); expect(f.cards.some(c => c.kind === "action_proposal")).toBe(true);
  expect(f.evidence.lines[0].excerpt.split("\n")).toHaveLength(5);
  expect(saved.source).toEqual(f.evidence); expect(saved.effective).toEqual(f.evidence); expect(saved.modelProposals).toEqual(f.proposals);
  expect(saved.selections.unitEvidence?.[0]).toBeUndefined();
  const p = await planFor(f, f.cards), before = await snapshot();
  expect((await p.service.confirmAndExecute(executionScope(), p.confirmation)).result?.status).toBe("succeeded");
  onlyChanged(before, await snapshot(), [...aiWrites, "purchase_orders", "purchase_order_line_items", "purchase_order_vendor_documents", "global_variables", "audit_logs"]);
  const [doc] = await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.attachmentId));
  expect(doc.originalBytes).toEqual(f.bytes); expect(doc.sha256).toBe(f.sha256);
});

test("model interpretation maps a flattened carton document to the real native case unit without a roll-only rule", async () => {
  const f = await modelFixture("exact", { multiline: true, flattened: true, carton: true }), saved = (await readPurchasingState(f.owner))!.state;
  expect(f.bytes.toString()).not.toContain("\n"); expect(f.proposals[0].references).toHaveLength(6);
  expect(f.evidence.lines[0].unit).toBe("carton"); expect(f.proposals[0].purchaseUnit).toBe("case");
  expect(saved.source).toEqual(f.evidence); expect(saved.effective).toEqual(f.evidence); expect(saved.modelProposals).toEqual(f.proposals);
  const p = await planFor(f, f.cards), before = await snapshot();
  expect((await p.service.confirmAndExecute(executionScope(), p.confirmation)).result?.status).toBe("succeeded");
  onlyChanged(before, await snapshot(), [...aiWrites, "purchase_orders", "purchase_order_line_items", "purchase_order_vendor_documents", "global_variables", "audit_logs"]);
  const [doc] = await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.attachmentId));
  const [line] = await db.select().from(schema.purchaseOrderLineItems).where(eq(schema.purchaseOrderLineItems.purchaseOrderId, doc.purchaseOrderId));
  expect(line).toMatchObject({ materialId: f.materialId, purchaseUnit: "case", quantityOrdered: "2.00", unitCost: "12.0000", inventoryUnitsPerPurchaseUnit: "12.000000", quantityReceived: "0.00" });
  expect(doc.originalBytes).toEqual(f.bytes);
});

function nativePoRead(organizationId = org) {
  const api = express(); api.use(express.json());
  registerProcurementRoutes(api, {
    isAuthenticated: (req: express.Request, _res: express.Response, next: express.NextFunction) => { Object.assign(req, { user: { id: actor, accountType: "STAFF" } }); next(); },
    tenantContext: (req: express.Request, _res: express.Response, next: express.NextFunction) => { Object.assign(req, { organizationId }); next(); },
    isAdminOrOwner: (_req: express.Request, _res: express.Response, next: express.NextFunction) => next(),
  });
  return request(api);
}

test("provisional tax absent from an order confirmation persists in native PO, source and audit beyond the AI plan without claiming actual zero", async () => {
  const f = await modelFixture("exact", { multiline: true, provisional: true }), saved = (await readPurchasingState(f.owner))!.state;
  expect(f.bytes.toString()).not.toMatch(/(?:^|\n)Tax\s*[:=]?\s*[$\d]/im); expect(saved.source.tax).toBeNull(); expect(saved.effective.tax).toBeNull();
  expect(saved.review?.target.kind).toBe("draft");
  if (saved.review?.target.kind !== "draft") throw new Error("Expected a provisional native draft proposal");
  expect(saved.review.target.data).toMatchObject({ expectedTaxProvisional: true, taxTotal: "0.00" });
  expect(JSON.stringify(f.cards)).toMatch(/provisional|tax.*not.*printed|unknown.*tax/i);
  const p = await planFor(f, f.cards), before = await snapshot();
  expect((await p.service.confirmAndExecute(executionScope(), p.confirmation)).result?.status).toBe("succeeded");
  onlyChanged(before, await snapshot(), [...aiWrites, "purchase_orders", "purchase_order_line_items", "purchase_order_vendor_documents", "global_variables", "audit_logs"]);
  const [doc] = await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.attachmentId));
  const [po] = await db.select().from(schema.purchaseOrders).where(eq(schema.purchaseOrders.id, doc.purchaseOrderId));
  expect(po).toMatchObject({ expectedTaxProvisional: true, taxTotal: "0.00", actualCosts: {}, actualTotal: null, actualProvisional: true, status: "draft" });
  expect(doc).toMatchObject({ documentType: "order_confirmation", sha256: f.sha256, originalBytes: f.bytes });
  const read = await nativePoRead().get(`/api/purchase-orders/${po.id}`);
  expect(read.status).toBe(200); expect(read.body.data).toMatchObject({ expectedTaxProvisional: true, taxTotal: "0.00", actualTotal: null });
  expect((await nativePoRead(foreignOrg).get(`/api/purchase-orders/${po.id}`)).status).toBe(404);
  const audit = await db.select().from(schema.auditLogs).where(eq(schema.auditLogs.entityId, po.id));
  expect(JSON.stringify(audit.map(row => row.newValues))).toContain('"expectedTaxProvisional":true');
  const applied = await snapshot(); expect((await planner().confirmAndExecute(executionScope(), p.confirmation)).result?.status).toBe("succeeded"); expect(await snapshot()).toEqual(applied);
  const api = nativePoRead(), url = `/api/purchase-orders/${po.id}`, beforeIssue = await snapshot();
  const issued = await api.post(url + "/issue").send({ expectedVersion: po.version });
  expect(issued.status).toBe(200);
  onlyChanged(beforeIssue, await snapshot(), ["purchase_orders", "purchase_order_revisions", "audit_logs"]);
  const revisions = await db.select().from(schema.purchaseOrderRevisions).where(eq(schema.purchaseOrderRevisions.purchaseOrderId, po.id));
  expect(revisions).toHaveLength(1); expect(revisions[0].snapshot.expectedTaxProvisional).toBe(true);
  const [line] = await db.select().from(schema.purchaseOrderLineItems).where(eq(schema.purchaseOrderLineItems.purchaseOrderId, po.id));
  const beforeActual = await snapshot();
  const merchandise = await api.post(url + "/actual-costs").send({ expectedVersion: issued.body.data.version, lineId: line.id, total: "476.00", final: true, reason: "Synthetic merchandise cost only; source tax was not provided", date: "2026-12-03" });
  expect(merchandise.status).toBe(200);
  expect(merchandise.body.data).toMatchObject({ actualTotal: "476.00", actualProvisional: true, expectedTaxProvisional: true });
  expect(merchandise.body.data.actualCosts.tax).toBeUndefined();
  expect((await api.get(url + "/payments")).body.data.totalPayable).toBeNull();
  const tax = await api.post(url + "/actual-costs").send({ expectedVersion: merchandise.body.data.version, charge: "tax", total: "0.00", final: true, reason: "Synthetic separate actual-tax confirmation: zero", date: "2026-12-03" });
  expect(tax.status).toBe(200);
  expect(tax.body.data).toMatchObject({ actualTotal: "476.00", actualProvisional: false, expectedTaxProvisional: true, actualCosts: { tax: { total: "0.00", final: true } } });
  onlyChanged(beforeActual, await snapshot(), ["purchase_orders", "audit_logs"]);
  expect((await db.select().from(schema.materials).where(eq(schema.materials.id, f.materialId)))[0].stockQuantity).toBe("37.000000");
  expect((await db.select().from(schema.purchaseOrderRevisions).where(eq(schema.purchaseOrderRevisions.purchaseOrderId, po.id)))[0].snapshot.expectedTaxProvisional).toBe(true);
});

test("provisional tax allowance never makes missing final-invoice tax a silent zero", async () => {
  const f = await modelFixture("exact", { multiline: true, finalMissingTax: true }), saved = (await readPurchasingState(f.owner))!.state;
  expect(saved.source.tax).toBeNull(); expect(saved.effective.tax).toBeNull(); expect(saved.review).toBeNull();
  expect(f.cards.some(c => c.kind === "action_proposal")).toBe(false);
  const card = f.cards.find(c => c.kind === "missing_information" && c.details?.fieldDecision);
  if (!card || card.kind !== "missing_information") throw new Error(`Missing final-invoice tax question: ${JSON.stringify(f.cards)}`);
  expect(purchasingFieldDecisionSchema.parse(card.details?.fieldDecision).field).toBe("tax");
});

test("provisional tax flag is false when the confirmation explicitly prints zero tax", async () => {
  const f = await modelFixture("exact", { multiline: true, provisional: true, explicitZero: true }), saved = (await readPurchasingState(f.owner))!.state;
  expect(saved.source.tax).toBe("0.00"); expect(saved.effective.tax).toBe("0.00");
  const p = await planFor(f, f.cards), before = await snapshot();
  expect((await p.service.confirmAndExecute(executionScope(), p.confirmation)).result?.status).toBe("succeeded");
  onlyChanged(before, await snapshot(), [...aiWrites, "purchase_orders", "purchase_order_line_items", "purchase_order_vendor_documents", "global_variables", "audit_logs"]);
  const [doc] = await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.attachmentId));
  expect((await db.select().from(schema.purchaseOrders).where(eq(schema.purchaseOrders.id, doc.purchaseOrderId)))[0]).toMatchObject({ expectedTaxProvisional: false, taxTotal: "0.00", actualTotal: null });
});

test("provisional tax correction changes review authority and rejects the previously confirmed GO", async () => {
  const f = await modelFixture("exact", { multiline: true, provisional: true }), p = await planFor(f, f.cards), saved = (await readPurchasingState(f.owner))!.state;
  const corrected = await f.binding.execute({ arguments: { mode: "correct", expectedVersion: saved.version, changes: { header: { tax: "0.00" } } }, context: { ...f.trusted, goal: "Tax is 0.00." } });
  expect(corrected.status).toBe("succeeded");
  const before = await snapshot(); await expect(p.service.confirmAndExecute(executionScope(), p.confirmation)).rejects.toMatchObject({ code: "PLAN_STALE" });
  onlyChanged(before, await snapshot(), aiWrites);
  expect(await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.attachmentId))).toHaveLength(0);
});

test.each(["conversion", "dimensions"] as const)("model interpretation rejects stale native %s before GO even with an unchanged original", async changed => {
  const f = await modelFixture(), p = await planFor(f, f.cards), [prior] = await db.select().from(schema.materials).where(eq(schema.materials.id, f.materialId));
  await materialMutationService.update({ organizationId: org, materialId: f.materialId, expectedUpdatedAt: prior.updatedAt.toISOString(), material: changed === "conversion" ? { inventoryUnitsPerPurchaseUnit: 700 } : { width: 53 } });
  const before = await snapshot(); await expect(p.service.confirmAndExecute(executionScope(), p.confirmation)).rejects.toMatchObject({ code: "PLAN_STALE" });
  onlyChanged(before, await snapshot(), aiWrites);
  expect(await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.attachmentId))).toHaveLength(0);
});

test("model interpretation is hash-bound and cannot survive changed original bytes or cross-tenant scope", async () => {
  const f = await modelFixture(), p = await planFor(f, f.cards), beforeForeign = await snapshot();
  const foreign = await f.binding.execute({ arguments: { mode: "extract", target: "draft", attachmentId: f.attachmentId, evidence: f.evidence }, context: { ...f.trusted, scope: { organizationId: foreignOrg, userId: actor } } });
  expect(foreign.status).not.toBe("succeeded"); expect(await snapshot()).toEqual(beforeForeign);
  await writeFile(f.originalPath, "Changed synthetic original after model interpretation");
  const before = await snapshot(); await expect(p.service.confirmAndExecute(executionScope(), p.confirmation)).rejects.toMatchObject({ code: "PLAN_STALE" });
  onlyChanged(before, await snapshot(), aiWrites);
});

test("model interpretation rechecks native dimensions inside real GO after a PostgreSQL authority-row wait", async () => {
  const f = await modelFixture(), p = await planFor(f, f.cards), blocker = await pool.connect();
  let pending: ReturnType<typeof p.service.confirmAndExecute> | undefined;
  try {
    await blocker.query("BEGIN"); const pid = (await blocker.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    await blocker.query("SELECT user_id FROM user_organizations WHERE organization_id=$1 AND user_id=$2 FOR UPDATE", [org, actor]);
    pending = p.service.confirmAndExecute(executionScope(), p.confirmation);
    let blocked = false; const deadline = Date.now() + 5000;
    while (Date.now() < deadline) { blocked = (await pool.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1::int=ANY(pg_blocking_pids(pid))) AS blocked", [pid])).rows[0].blocked; if (blocked) break; await delay(25); }
    expect(blocked).toBe(true);
    const [prior] = await db.select().from(schema.materials).where(eq(schema.materials.id, f.materialId));
    await materialMutationService.update({ organizationId: org, materialId: f.materialId, expectedUpdatedAt: prior.updatedAt.toISOString(), material: { width: 53 } });
    const before = await snapshot(); await blocker.query("COMMIT");
    expect((await pending).result?.status).toBe("failed"); onlyChanged(before, await snapshot(), aiWrites);
    expect(await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.attachmentId))).toHaveLength(0);
  } finally { await blocker.query("ROLLBACK"); blocker.release(); await pending?.catch(() => undefined); }
});

test("unverified image transcription does not circularly block the scoped unit decision, and Yes still cannot approve purchasing", async () => {
  const f = await fixture("675", true), before = await snapshot();
  expect((await readPurchasingState(f.owner))?.state.sourceChecks?.needsAttestation).toBe(true);
  const result = await f.click(f.question, "yes");
  expect(result.cards.some(c => c.kind === "action_proposal")).toBe(false);
  const saved = await readPurchasingState(f.owner);
  expect(saved?.state.review).toBeNull(); expect(saved?.state.visualVerification).toBeNull();
  expect(saved?.state.selections.unitEvidence?.[0]).toMatchObject({ materialId: f.materialId, rollsPerItem: 1 });
  expect(saved?.state.source).toEqual(f.evidence);
  onlyChanged(before, await snapshot(), interactionWrites);
});

test("No -> native correction -> actual guarded Material update -> authorized resume re-reads facts, then separate purchasing GO", async () => {
  const f = await fixture(), before = await snapshot();
  const declined = await f.click(f.question, "no"), correction = unitDecision(declined.cards);
  expect(correction.stage).toBe("correction");
  // Once No has produced correction stage, opening the native editor is a
  // client handoff, not a second unit decision. Resume consumes this revision.
  const awaitingSave = correction;
  onlyChanged(before, await snapshot(), interactionWrites);
  const [prior] = await db.select().from(schema.materials).where(eq(schema.materials.id, f.materialId));
  const beforeNative = await snapshot();
  const updated = await materialMutationService.update({ organizationId: org, materialId: f.materialId, expectedUpdatedAt: prior.updatedAt.toISOString(), material: { vendorCostUnit: "roll", inventoryUnitsPerPurchaseUnit: 675 } });
  expect(updated.material).toMatchObject({ vendorCostUnit: "roll", inventoryUnitsPerPurchaseUnit: "675.000000", stockQuantity: prior.stockQuantity, costPerUnit: prior.costPerUnit });
  onlyChanged(beforeNative, await snapshot(), ["materials"]);
  const beforeResume = await snapshot(), resumed = await f.click(awaitingSave, "resume"), fresh = unitDecision(resumed.cards);
  expect(fresh.stage).toBe("question"); expect(fresh.expectedVersion).toBeGreaterThan(awaitingSave.expectedVersion);
  onlyChanged(beforeResume, await snapshot(), interactionWrites);
  const affirmative = await f.click(fresh, "yes"), ready = await readPurchasingState(f.owner);
  expect(ready?.state.source).toEqual(f.evidence); expect(ready?.state.review?.reviewedMaterials[0]).toMatchObject({ id: f.materialId, purchaseUnit: "roll", conversion: "675.000000" });
  expect(await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.attachmentId))).toHaveLength(0);
  const { service, confirmation } = await planFor(f, affirmative.cards), beforeGo = await snapshot();
  await expect(service.confirmAndExecute(executionScope(), { ...confirmation, token: "GO" })).rejects.toThrow();
  expect(await snapshot()).toEqual(beforeGo);
  expect((await service.confirmAndExecute(executionScope(), confirmation)).result?.status).toBe("succeeded");
  onlyChanged(beforeGo, await snapshot(), [...aiWrites, "purchase_orders", "purchase_order_line_items", "purchase_order_vendor_documents", "global_variables", "audit_logs"]);
  const [document] = await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.attachmentId));
  expect(document.originalBytes).toEqual(f.bytes);
  const [line] = await db.select().from(schema.purchaseOrderLineItems).where(eq(schema.purchaseOrderLineItems.purchaseOrderId, document.purchaseOrderId));
  expect(line).toMatchObject({ materialId: f.materialId, purchaseUnit: "roll", inventoryUnitsPerPurchaseUnit: "675.000000", quantityOrdered: "2.00", quantityReceived: "0.00" });
});

test("explicit native-correction handoff does not save material terms or implicitly approve a PO", async () => {
  const f = await fixture(), before = await snapshot();
  const result = await f.click(f.question, "correct");
  expect(unitDecision(result.cards).stage).toBe("correction");
  onlyChanged(before, await snapshot(), interactionWrites);
});

test("missing native conversion is never silently one; canonical save and fresh resume are required before confirmation", async () => {
  const f = await fixture(null), before = await snapshot();
  expect(f.question.canConfirm).toBe(false);
  await expect(f.click(f.question, "yes")).rejects.toThrow(); expect(await snapshot()).toEqual(before);
  const correction = unitDecision((await f.click(f.question, "correct")).cards);
  const [prior] = await db.select().from(schema.materials).where(eq(schema.materials.id, f.materialId));
  await materialMutationService.update({ organizationId: org, materialId: f.materialId, expectedUpdatedAt: prior.updatedAt.toISOString(), material: { vendorCostUnit: "roll", inventoryUnitsPerPurchaseUnit: 675 } });
  const resumed = unitDecision((await f.click(correction, "resume")).cards);
  expect(resumed.canConfirm).toBe(true);
  await f.click(resumed, "yes");
  const state = await readPurchasingState(f.owner);
  expect(state?.state.source).toEqual(f.evidence);
  expect(state?.state.review?.reviewedMaterials[0]).toMatchObject({ id: f.materialId, inventoryUnit: "square_foot", conversion: "675.000000", purchaseUnit: "roll" });
  onlyChanged(before, await snapshot(), [...interactionWrites, "materials"]);
});

test("foreign actor/tenant, missing grants, forged identity and stale version cannot answer a scoped full-roll question", async () => {
  const f = await fixture(), input = { ...identity(f.question), action: "unit" as const, decision: "yes" as const }, before = await snapshot();
  await expect(interactWithPurchasingReview({ ...f.owner, organizationId: foreignOrg }, permissions, input)).rejects.toThrow();
  await expect(interactWithPurchasingReview({ ...f.owner, userId: otherActor }, permissions, input)).rejects.toThrow();
  await expect(interactWithPurchasingReview(f.owner, [], input)).rejects.toThrow();
  for (const patch of [{ sourceAttachmentId: randomUUID() }, { materialId: randomUUID() }, { lineIndex: 1 }, { expectedVersion: input.expectedVersion + 1 }]) await expect(interactWithPurchasingReview(f.owner, permissions, { ...input, ...patch })).rejects.toThrow();
  expect(await snapshot()).toEqual(before);
});

test("native terms change makes an old Yes stale and cannot silently confirm changed conversion", async () => {
  const f = await fixture();
  const [prior] = await db.select().from(schema.materials).where(eq(schema.materials.id, f.materialId));
  await materialMutationService.update({ organizationId: org, materialId: f.materialId, expectedUpdatedAt: prior.updatedAt.toISOString(), material: { inventoryUnitsPerPurchaseUnit: 700 } });
  const before = await snapshot(); await expect(f.click(f.question, "yes")).rejects.toThrow(); expect(await snapshot()).toEqual(before);
});

test("concurrent Yes clicks consume one revision and neither creates PO/receiving or changes Material", async () => {
  const f = await fixture(), before = await snapshot();
  const results = await Promise.allSettled([f.click(f.question, "yes"), f.click(f.question, "yes")]);
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1); expect(results.filter(r => r.status === "rejected")).toHaveLength(1);
  expect((await readPurchasingState(f.owner))?.state.version).toBe(f.question.expectedVersion + 1);
  onlyChanged(before, await snapshot(), interactionWrites);
});

test("changed original bytes cannot approve a full-roll question or write a purchasing obligation", async () => {
  const f = await fixture(); await writeFile(f.originalPath, "Changed synthetic original after question");
  const before = await snapshot(); await expect(f.click(f.question, "yes")).rejects.toThrow(); expect(await snapshot()).toEqual(before);
});

test.each(["conversion", "inventory_unit", "purchase_unit"] as const)("GO rejects changed native %s even after structured full-roll confirmation", async changed => {
  const f = await fixture(), yes = await f.click(f.question, "yes"), p = await planFor(f, yes.cards);
  const [prior] = await db.select().from(schema.materials).where(eq(schema.materials.id, f.materialId));
  const material = changed === "conversion" ? { inventoryUnitsPerPurchaseUnit: 700 } : changed === "inventory_unit" ? { inventoryUnit: "linear_foot" as const, consumptionUnit: "linear_foot" as const } : { vendorCostUnit: "roll" as const };
  await materialMutationService.update({ organizationId: org, materialId: f.materialId, expectedUpdatedAt: prior.updatedAt.toISOString(), material });
  const before = await snapshot();
  await expect(p.service.confirmAndExecute(executionScope(), p.confirmation)).rejects.toMatchObject({ code: "PLAN_STALE" });
  onlyChanged(before, await snapshot(), aiWrites);
});

test("native Material optimistic version and stock authority remain intact; zero receiving/production/billing obligations", async () => {
  const f = await fixture(), before = await snapshot();
  await expect(materialMutationService.update({ organizationId: org, materialId: f.materialId, expectedUpdatedAt: new Date(0).toISOString(), material: { vendorCostUnit: "roll" } })).rejects.toMatchObject({ code: "MATERIAL_STALE" });
  await expect(materialMutationService.update({ organizationId: org, materialId: f.materialId, material: { stockQuantity: 38 } })).rejects.toMatchObject({ code: "MATERIAL_STOCK_ADJUSTMENT_REQUIRED" });
  expect(await snapshot()).toEqual(before);
  expect((await db.select().from(schema.materials).where(eq(schema.materials.organizationId, org))).every(m => m.stockQuantity === "37.000000")).toBe(true);
  expect((await pool.query("SELECT count(*)::int AS n FROM purchase_order_line_items WHERE quantity_received<>0")).rows[0].n).toBe(0);
  for (const table of ["inventory_adjustments", "inventory_reservations", "production_jobs", "shipments", "orders", "invoices"]) if ((await pool.query("SELECT to_regclass($1) AS name", [`public.${table}`])).rows[0].name) expect((await pool.query(`SELECT count(*)::int AS n FROM public.${table}`)).rows[0].n).toBe(0);
});

test("gross 54in x 150ft full-roll GO with waste receives ONE historical purchased roll as exactly 675 inventory units", async () => {
  const f = await fixture("675", false, { edgeWasteInPerSide: "2", leadWasteFt: "1", tailWasteFt: "4" });
  const readMaterial = async () => (await db.select().from(schema.materials).where(eq(schema.materials.id, f.materialId)))[0];
  const adjustments = () => db.select().from(schema.inventoryAdjustments).where(eq(schema.inventoryAdjustments.materialId, f.materialId));
  const native = express(); native.use(express.json());
  registerProcurementRoutes(native, {
    isAuthenticated: (req: express.Request, _res: express.Response, next: express.NextFunction) => { Object.assign(req, { user: { id: actor, accountType: "STAFF" } }); next(); },
    tenantContext: (req: express.Request, _res: express.Response, next: express.NextFunction) => { Object.assign(req, { organizationId: org }); next(); },
    isAdminOrOwner: (_req: express.Request, _res: express.Response, next: express.NextFunction) => next(),
  });
  const initial = await readMaterial(), usable = calculateUsableRollCapacity(initial);
  expect(initial).toMatchObject({ width: "54.00", rollLengthFt: "150.00", edgeWasteInPerSide: "2.00", leadWasteFt: "1.00", tailWasteFt: "4.00", inventoryUnitsPerPurchaseUnit: "675.000000", stockQuantity: "37.000000" });
  expect(usable.ok).toBe(true);
  if (!usable.ok) throw new Error("Synthetic waste-adjusted capacity should remain valid");
  expect(usable.value.usableSquareFeet).toBeCloseTo(604.1666666667, 6);
  expect(f.question.canConfirm).toBe(true);
  const beforeConfirmation = await snapshot(), yes = await f.click(f.question, "yes");
  onlyChanged(beforeConfirmation, await snapshot(), interactionWrites);
  const state = await readPurchasingState(f.owner);
  expect(state?.state.source).toEqual(f.evidence);
  expect(state?.state.selections.unitEvidence?.[0]).toMatchObject({ rollsPerItem: 1, nativePoUnit: "each", inventoryUnitsPerPurchaseUnit: "675.000000" });
  expect(await readMaterial()).toEqual(initial); expect(await adjustments()).toEqual([]);
  const p = await planFor(f, yes.cards), beforeGo = await snapshot();
  expect((await p.service.confirmAndExecute(executionScope(), p.confirmation)).result?.status).toBe("succeeded");
  onlyChanged(beforeGo, await snapshot(), [...aiWrites, "purchase_orders", "purchase_order_line_items", "purchase_order_vendor_documents", "global_variables", "audit_logs"]);
  const [document] = await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.attachmentId));
  const [line] = await db.select().from(schema.purchaseOrderLineItems).where(eq(schema.purchaseOrderLineItems.purchaseOrderId, document.purchaseOrderId));
  expect(document.originalBytes).toEqual(f.bytes);
  expect(line).toMatchObject({ materialId: f.materialId, quantityOrdered: "2.00", quantityReceived: "0.00", purchaseUnit: "each", inventoryUnitsPerPurchaseUnit: "675.000000" });
  expect(await readMaterial()).toEqual(initial); expect(await adjustments()).toEqual([]);

  // A later catalog edit is legitimate but must not rewrite the agreed PO ratio.
  const beforeEdit = await snapshot();
  const changed = await materialMutationService.update({ organizationId: org, materialId: f.materialId, expectedUpdatedAt: initial.updatedAt.toISOString(), material: { inventoryUnitsPerPurchaseUnit: 700 } });
  expect(changed.material).toMatchObject({ inventoryUnitsPerPurchaseUnit: "700.000000", stockQuantity: "37.000000", edgeWasteInPerSide: "2.00", leadWasteFt: "1.00", tailWasteFt: "4.00" });
  onlyChanged(beforeEdit, await snapshot(), ["materials"]);
  const [po] = await db.select().from(schema.purchaseOrders).where(eq(schema.purchaseOrders.id, document.purchaseOrderId));
  const url = `/api/purchase-orders/${po.id}`;
  const issued = await request(native).post(url + "/issue").send({ expectedVersion: po.version });
  expect({ status: issued.status, error: issued.body.error }).toEqual({ status: 200, error: undefined });
  expect((await readMaterial()).stockQuantity).toBe("37.000000"); expect(await adjustments()).toEqual([]);
  const receive = (items: Array<{ lineItemId: string; quantityToReceive: string }>) => request(native).post(url + "/receipts").send({ expectedVersion: issued.body.data.version, items });
  const oneRoll = { lineItemId: line.id, quantityToReceive: "1" };
  const beforeInvalid = await snapshot();
  expect((await receive([oneRoll, { lineItemId: randomUUID(), quantityToReceive: "1" }])).status).toBe(400);
  expect(await snapshot()).toEqual(beforeInvalid); // receipt transaction rollback
  const beforeReceipt = await snapshot(), received = await receive([oneRoll]);
  expect(received.status).toBe(200); expect(received.body.data.status).toBe("partially_received");
  onlyChanged(beforeReceipt, await snapshot(), ["materials", "inventory_adjustments", "purchase_orders", "purchase_order_line_items", "audit_logs"]);
  const afterReceipt = await readMaterial(), delta = Number(afterReceipt.stockQuantity) - Number(initial.stockQuantity);
  expect(afterReceipt).toMatchObject({ stockQuantity: "712.000000", inventoryUnitsPerPurchaseUnit: "700.000000" });
  expect(delta).toBe(675); expect(delta).not.toBeCloseTo(604.17, 2); expect(delta).not.toBe(700);
  expect(await adjustments()).toEqual([expect.objectContaining({ type: "purchase_receipt", quantityChange: "675.000000", quantityBefore: "37.000000", quantityAfter: "712.000000" })]);
  const [historical] = await db.select().from(schema.purchaseOrderLineItems).where(eq(schema.purchaseOrderLineItems.id, line.id));
  expect(historical).toMatchObject({ quantityOrdered: "2.00", quantityReceived: "1.00", inventoryUnitsPerPurchaseUnit: "675.000000", purchaseUnit: "each" });
  const applied = await snapshot();
  expect((await receive([oneRoll])).status).toBe(409); expect(await snapshot()).toEqual(applied);
});
