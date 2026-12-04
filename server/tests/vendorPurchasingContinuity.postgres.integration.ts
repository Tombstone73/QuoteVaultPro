import { afterAll, beforeAll, expect, test } from "@jest/globals";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { and, desc, eq } from "drizzle-orm";
import * as schema from "@shared/schema";
import { assistantContextEnvelopeSchema, purchasingFieldDecisionSchema, purchasingUnitDecisionSchema, type AssistantStructuredCard, type VendorPurchasingInteraction } from "@shared/assistantContracts";
import { db, pool } from "../db";
import { materialMutationService } from "../services/materialMutation.service";
import { createVendorPurchasingBinding } from "../services/assistant/vendorPurchasingBinding";
import { readPurchasingState, recoverPurchasingSource, savePurchasingState, selectPurchasingSource } from "../services/assistant/vendorPurchasingStore";
import { interactWithPurchasingReview } from "../services/assistant/vendorPurchasingInteraction";
import { activeDocumentContext } from "../services/assistant/activeDocumentContext";
import type { Evidence } from "../services/assistant/vendorPurchasingPreparation";
import { createPurchasingExecutionCommand } from "../services/assistant/execution/purchasingCommands";
import { ExecutionPlanningService } from "../services/assistant/execution/executionPlanningService";
import { DrizzleAssistantExecutionRepository } from "../storage/assistantExecution.repo";
import { DrizzleAssistantRepository } from "../storage/assistant.repo";
import type { ExecutionActorScope } from "../services/assistant/execution/types";

// SQL, storage ownership, persisted cards/reviews, native material save and GO
// are real. Synthetic originals only; no model or external provider is invoked.
const org = randomUUID(), foreignOrg = randomUUID(), actor = randomUUID(), otherActor = randomUUID(), providerId = randomUUID();
const commandName = "purchasing.create_draft_from_vendor_document";
const permissions = ["assistant.internal_staff", "assistant.purchasing.attach_vendor_document", `assistant.${commandName}`];
const interactionWrites = ["ai_operator_tasks", "ai_messages", "ai_conversations"];
const aiWrites = ["ai_execution_plans", "ai_confirmations", "ai_execution_steps", "ai_idempotency_records", "ai_audit_events"];
let storageRoot: string;
const scope = (): ExecutionActorScope => ({ organizationId: org, userId: actor, organizationRole: "owner", authorityStatus: "resolved", permissions, environment: "test" });
function page(route: string) { return assistantContextEnvelopeSchema.parse({ contextVersion: "v1", route, pageTitle: "Synthetic native navigation", unsavedChanges: false, capturedAt: new Date().toISOString() }); }
function planner() {
  const command = createPurchasingExecutionCommand(commandName);
  return new ExecutionPlanningService(new DrizzleAssistantExecutionRepository(), { get: name => name === commandName ? command : undefined, list: () => [command] }, { allowProductionExecution: true });
}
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
function detail(cards: AssistantStructuredCard[], name: "unitDecision" | "fieldDecision") {
  const card = cards.find(c => c.kind === "missing_information" && c.details?.[name]);
  if (!card || card.kind !== "missing_information") throw new Error(`Missing ${name}: ${JSON.stringify(cards)}`);
  return card.details![name];
}
const unit = (cards: AssistantStructuredCard[]) => purchasingUnitDecisionSchema.parse(detail(cards, "unitDecision"));
const field = (cards: AssistantStructuredCard[]) => purchasingFieldDecisionSchema.parse(detail(cards, "fieldDecision"));
const fieldIdentity = (d: { reviewId: string; expectedVersion: number; sourceAttachmentId: string }) => ({ reviewId: d.reviewId, expectedVersion: d.expectedVersion, sourceAttachmentId: d.sourceAttachmentId });
const unitIdentity = (d: ReturnType<typeof unit>) => ({ ...fieldIdentity(d), materialId: d.materialId, lineIndex: d.lineIndex });

beforeAll(async () => {
  expect((await pool.query("SELECT current_database() AS name,host(inet_server_addr()) AS host,inet_server_port() AS port")).rows[0]).toEqual({ name: "printershero_vendor_continuity_test", host: "127.0.0.1", port: 55636 });
  storageRoot = await mkdtemp("C:\\Users\\dale9\\AppData\\Local\\Temp\\kilo\\vendor-continuity-files-");
  process.env.FILE_STORAGE_ROOT = storageRoot;
  await db.insert(schema.organizations).values([{ id: org, name: "Synthetic purchasing continuity", slug: org }, { id: foreignOrg, name: "Synthetic foreign continuity", slug: foreignOrg }]);
  await db.insert(schema.users).values([{ id: actor, role: "admin", accountType: "INTERNAL_USER" }, { id: otherActor, role: "employee", accountType: "INTERNAL_USER" }]);
  await db.insert(schema.userOrganizations).values([{ organizationId: org, userId: actor, role: "owner" }, { organizationId: org, userId: otherActor, role: "member" }]);
  await db.insert(schema.storageProviderConfigs).values({ id: providerId, organizationId: org, providerType: "local_filesystem", role: "canonical", displayName: "Synthetic continuity originals", status: "validated", configJson: {} });
});
afterAll(async () => {
  await pool.end();
  if (storageRoot) { await rm(storageRoot, { recursive: true, force: true }); await expect(access(storageRoot)).rejects.toThrow(); }
  delete process.env.FILE_STORAGE_ROOT;
});

async function fixture() {
  const materialId = randomUUID(), vendorId = randomUUID(), conversationId = randomUUID(), attachmentId = randomUUID(), fileId = randomUUID();
  const vendorName = `Synthetic continuity supplier ${vendorId}`, sku = `CONT-${materialId}`;
  await db.insert(schema.vendors).values({ id: vendorId, organizationId: org, name: vendorName });
  await db.insert(schema.materials).values({ id: materialId, organizationId: org, name: "Synthetic continuity roll", sku, vendorSku: `SUP-${materialId}`, preferredVendorId: vendorId, type: "roll", materialForm: "roll", inventoryUnit: "square_foot", consumptionUnit: "square_foot", width: "54", rollLengthFt: "150", edgeWasteInPerSide: "2", leadWasteFt: "1", tailWasteFt: "4", vendorCostPerUnit: "238", costPerRoll: "238", costPerUnit: "0.3939", vendorCostUnit: "each", inventoryUnitsPerPurchaseUnit: null, stockQuantity: "37" });
  const evidence: Evidence = { vendorName, invoiceRef: `CONT-${randomUUID()}`, documentTitle: "Invoice", documentDate: "2026-12-03", poNumber: null, currency: null, subtotal: "476.00", tax: null, freight: "15.00", total: "491.00", otherCharges: [], lines: [{ vendorSku: sku, description: "Synthetic film 54 in x 150 ft", quantity: "2", unit: "item", unitCost: "238.00", lineTotal: "476.00", excerpt: `2 item Synthetic film 54 in x 150 ft ${sku} @ 238.00 = 476.00` }] };
  const bytes = Buffer.from(JSON.stringify(evidence)), sha256 = createHash("sha256").update(bytes).digest("hex"), originalPath = path.join(storageRoot, attachmentId + ".txt");
  await writeFile(originalPath, bytes);
  await db.insert(schema.aiConversations).values({ id: conversationId, orgId: org, userId: actor, title: "Synthetic continuity conversation" });
  await db.insert(schema.fileRecords).values({ id: fileId, organizationId: org, originalFilename: "synthetic-continuity.txt", mimeType: "text/plain", sizeBytes: bytes.length, lifecycleState: "stored_hot", checksum: sha256, createdByUserId: actor });
  await db.insert(schema.storagePlacements).values({ fileRecordId: fileId, providerConfigId: providerId, localPathRef: attachmentId + ".txt", sizeBytes: bytes.length });
  await db.insert(schema.aiMessageAttachments).values({ id: attachmentId, orgId: org, conversationId, uploadedByUserId: actor, fileRecordId: fileId, originalFilename: "synthetic-continuity.txt", mimeType: "text/plain", sizeBytes: bytes.length });
  const owner = { organizationId: org, userId: actor, conversationId };
  let sequence = 2; // canonical initial publication stores user 1 / assistant 2
  const publish = async (cards: AssistantStructuredCard[], content: string) => {
    const turnId = randomUUID(), messageId = randomUUID();
    await db.insert(schema.aiTurns).values({ id: turnId, orgId: org, conversationId, userId: actor, correlationId: randomUUID(), status: "responded" });
    await db.insert(schema.aiMessages).values({ id: messageId, orgId: org, conversationId, turnId, actorUserId: actor, role: "assistant", sequence: ++sequence, content, structuredCards: cards });
    return { turnId, messageId };
  };
  const context = (goal: string, route = "/purchase-orders") => ({ scope: { organizationId: org, userId: actor }, actor: { userId: actor, email: null, organizationRole: "owner" }, correlationId: randomUUID(), conversationId, permissions, context: page(route), goal });
  const binding = createVendorPurchasingBinding({ attachmentIds: [attachmentId] });
  await selectPurchasingSource(owner, [attachmentId]);
  const before = await snapshot();
  const staffQuote="Prepare a new draft purchase order from this invoice for review.";
  const extracted = await binding.execute({ arguments: { mode: "extract", target: "draft",staffQuote, attachmentId, evidence }, context: context(staffQuote) });
  expect(extracted.status).toBe("succeeded");
  onlyChanged(before, await snapshot(), ["ai_operator_tasks"]);
  const cards = extracted.presentation?.cards ?? [], question = unit(cards);
  const beforePublication = await snapshot();
  const published = await new DrizzleAssistantRepository().createFoundationTurn({ ...owner, actor: { userId: actor, email: null, ipAddress: null, userAgent: null }, message: "Prepare a new draft purchase order from this uploaded invoice.", attachmentIds: [attachmentId], context: page("/purchase-orders"), response: question.question, correlationId: randomUUID(), status: "responded", structuredCards: cards });
  expect(published).not.toBeNull();
  onlyChanged(beforePublication, await snapshot(), Object.keys(beforePublication).filter(table => table.startsWith("ai_")));
  const click = (input: VendorPurchasingInteraction) => interactWithPurchasingReview(owner, permissions, input);
  const inspect = (goal: string, route: string) => createVendorPurchasingBinding({ attachmentIds: [] }).execute({ arguments: { mode: "resume_review" }, context: context(goal, route) });
  return { materialId, vendorId, owner, context, publish, click, inspect, question, evidence, attachmentId, fileId, originalPath, bytes, sha256 };
}
async function resolvedUnits() {
  const f = await fixture(), before = await snapshot();
  const correction = unit((await f.click({ ...unitIdentity(f.question), action: "unit", decision: "correct" })).cards);
  onlyChanged(before, await snapshot(), interactionWrites);
  const [prior] = await db.select().from(schema.materials).where(eq(schema.materials.id, f.materialId));
  const beforeSave = await snapshot();
  await materialMutationService.update({ organizationId: org, materialId: f.materialId, expectedUpdatedAt: prior.updatedAt.toISOString(), material: { vendorCostUnit: "roll", inventoryUnitsPerPurchaseUnit: 675 } });
  onlyChanged(beforeSave, await snapshot(), ["materials"]);
  const resume = await f.click({ ...unitIdentity(correction), action: "unit", decision: "resume" }), fresh = unit(resume.cards);
  const beforeYes = await snapshot(), answered = await f.click({ ...unitIdentity(fresh), action: "unit", decision: "yes" });
  onlyChanged(beforeYes, await snapshot(), interactionWrites);
  const tax = field(answered.cards); expect(tax.field).toBe("tax");
  const saved = await readPurchasingState(f.owner);
  expect(saved?.state.source).toEqual(f.evidence); expect(saved?.state.original).toMatchObject({ attachmentId: f.attachmentId, fileRecordId: f.fileId, sha256: f.sha256 });
  expect(saved?.state.selections.unitEvidence?.[0]).toMatchObject({ materialId: f.materialId, nativePoUnit: "roll", rollsPerItem: 1, inventoryUnitsPerPurchaseUnit: "675.000000" });
  return { ...f, tax };
}
async function answeredFields() {
  const f = await resolvedUnits(), before = await snapshot();
  const done = await f.click({ ...fieldIdentity(f.tax), action: "tax", amount: "0.00" });
  expect(done.content).toMatch(/0\.00/);
  onlyChanged(before, await snapshot(), interactionWrites);
  const state = await readPurchasingState(f.owner);
  expect(state?.state.source).toEqual(f.evidence); expect(state?.state.effective).toMatchObject({ tax: "0.00", freight: "15.00", total: "491.00" });
  expect(state?.state.review?.parameters).toContainEqual(expect.objectContaining({ value: expect.stringMatching(/USD from system default/i) }));
  expect(state?.state.original.sha256).toBe(f.sha256);
  return { ...f, done };
}
async function purchasingPlan(f: Awaited<ReturnType<typeof fixture>>, cards: AssistantStructuredCard[]) {
  const card = cards.find(c => c.kind === "action_proposal");
  if (!card || card.kind !== "action_proposal" || !card.plan) throw new Error(`No purchasing review: ${JSON.stringify(cards)}`);
  const service = planner(), context = page("/customers");
  const plan = await service.createPlan(scope(), { conversationId: f.owner.conversationId, commandName, arguments: { conversationId: f.owner.conversationId, vendorId: card.plan.vendorId, proposalId: card.plan.proposalId, proposalFingerprint: card.plan.proposalFingerprint }, context });
  const issued = await service.issueConfirmation(scope(), plan.id, plan.version);
  return { service, confirmation: { planId: plan.id, expectedVersion: issued.plan.version, token: issued.token, context } };
}
async function replacementSource(f: Awaited<ReturnType<typeof fixture>>, removed = false, batchSize = 1) {
  const createdAt = new Date(), attachmentIds: string[] = [];
  for (let i = 0; i < batchSize; i++) {
    const id = randomUUID(), fileId = randomUUID(), bytes = Buffer.from(`Synthetic superseding original ${id}`);
    await writeFile(path.join(storageRoot, id + ".txt"), bytes);
    await db.insert(schema.fileRecords).values({ id: fileId, organizationId: org, originalFilename: "synthetic-replacement.txt", mimeType: "text/plain", sizeBytes: bytes.length, lifecycleState: "stored_hot", checksum: createHash("sha256").update(bytes).digest("hex"), createdByUserId: actor });
    await db.insert(schema.storagePlacements).values({ fileRecordId: fileId, providerConfigId: providerId, localPathRef: id + ".txt", sizeBytes: bytes.length });
    await db.insert(schema.aiMessageAttachments).values({ id, orgId: org, conversationId: f.owner.conversationId, uploadedByUserId: actor, fileRecordId: fileId, originalFilename: "synthetic-replacement.txt", mimeType: "text/plain", sizeBytes: bytes.length, createdAt });
    attachmentIds.push(id);
  }
  const beforeSubmission = await snapshot();
  await selectPurchasingSource(f.owner, attachmentIds);
  if (removed) await db.update(schema.aiMessageAttachments).set({ removedAt: new Date() }).where(eq(schema.aiMessageAttachments.id, attachmentIds[0]));
  else expect(await new DrizzleAssistantRepository().createFoundationTurn({ ...f.owner, actor: { userId: actor, email: null, ipAddress: null, userAgent: null }, message: "Use the newly uploaded original instead.", attachmentIds, context: page("/dashboard"), response: "Synthetic extraction failed; no purchasing review was produced.", correlationId: randomUUID(), clientRequestId: randomUUID(), status: "failed", structuredCards: [], errorCode: "SYNTHETIC_EXTRACTION_FAILED" })).not.toBeNull();
  onlyChanged(beforeSubmission, await snapshot(), [...Object.keys(beforeSubmission).filter(table => table.startsWith("ai_"))]);
}

test("native save/resume/Yes uses default USD and asks only for tax, preserving the original without pre-GO business writes", async () => {
  const f = await answeredFields(), saved = await readPurchasingState(f.owner);
  expect(saved?.state.review).not.toBeNull();
  expect((await db.select().from(schema.materials).where(eq(schema.materials.id, f.materialId)))[0]).toMatchObject({ stockQuantity: "37.000000", vendorCostUnit: "roll", inventoryUnitsPerPurchaseUnit: "675.000000" });
  expect(await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.attachmentId))).toHaveLength(0);
});

test("durable recovery survives forty unrelated messages and a native page change, retaining verified source and unit answer through tax, review and GO", async () => {
  const f = await resolvedUnits(), prior = (await readPurchasingState(f.owner))!.state;
  for (let i = 0; i < 40; i++) await f.publish([], `Synthetic unrelated native page observation ${i}`);
  const shortHistory = await db.select().from(schema.aiMessages).where(eq(schema.aiMessages.conversationId, f.owner.conversationId)).orderBy(desc(schema.aiMessages.sequence)).limit(5);
  expect(shortHistory).toHaveLength(5); expect(shortHistory.every(m => !m.structuredCards?.length)).toBe(true);
  expect(JSON.stringify(shortHistory)).not.toContain(f.attachmentId);
  const beforeRecovery = await snapshot(), recovered = await recoverPurchasingSource(f.owner);
  expect(recovered).toMatchObject({ original: prior.original, version: prior.version, awaitingInput: true, hasSourceChecks: true, requiresDraftPermission: true });
  expect(await snapshot()).toEqual(beforeRecovery);
  if (!recovered) throw new Error("Persisted purchasing source disappeared outside the short history window");
  const active = activeDocumentContext(shortHistory.slice().reverse(), [], recovered.original.attachmentId);
  expect(active.activeAttachmentIds).toEqual([f.attachmentId]); expect(active.priorAttachmentIds).toEqual([]);
  expect(active.history).toHaveLength(5); expect(activeDocumentContext([], [], recovered.original.attachmentId).activeAttachmentIds).toEqual([f.attachmentId]);
  const restored = await createVendorPurchasingBinding({ attachmentIds: active.activeAttachmentIds }).execute({ arguments: { mode: "resume_review" }, context: f.context("Create PO", "/dashboard") });
  expect(restored.status).toBe("succeeded");
  expect(await snapshot()).toEqual(beforeRecovery);
  const cards = restored.presentation?.cards ?? [], tax = field(cards);
  expect(tax).toEqual(f.tax); expect(tax.expectedVersion).toBe(prior.version);
  await f.publish(cards, tax.question);
  const beforeAnswers = await snapshot();
  const done = await f.click({ ...fieldIdentity(tax), action: "tax", amount: "0.00" });
  onlyChanged(beforeAnswers, await snapshot(), interactionWrites);
  const saved = (await readPurchasingState(f.owner))!.state;
  expect(saved.original).toEqual(prior.original); expect(saved.source).toEqual(prior.source);
  expect(saved.selections.unitEvidence).toEqual(prior.selections.unitEvidence); expect(saved.sourceChecks?.verbatim).toBe(true);
  expect(saved.effective).toMatchObject({ tax: "0.00", total: "491.00" });
  const beforeReview = await snapshot(), reviewed = await f.inspect("Review this before GO", "/customers");
  expect(reviewed.status).toBe("succeeded"); expect(await snapshot()).toEqual(beforeReview);
  expect(done.cards.some(c => c.kind === "action_proposal")).toBe(true);
  const p = await purchasingPlan(f, reviewed.presentation?.cards ?? []), beforeGo = await snapshot();
  expect(await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.attachmentId))).toHaveLength(0);
  expect((await p.service.confirmAndExecute(scope(), p.confirmation)).result?.status).toBe("succeeded");
  onlyChanged(beforeGo, await snapshot(), [...aiWrites, "purchase_orders", "purchase_order_line_items", "purchase_order_vendor_documents", "global_variables", "audit_logs"]);
  const [document] = await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.attachmentId));
  expect(document.originalBytes).toEqual(f.bytes); expect(document.sha256).toBe(f.sha256);
});

test("durable source lookup is scoped, readonly and rejects unavailable metadata; recovered IDs never override missing current grants", async () => {
  const f = await resolvedUnits(), before = await snapshot();
  expect(await recoverPurchasingSource({ ...f.owner, organizationId: foreignOrg })).toBeNull();
  expect(await recoverPurchasingSource({ ...f.owner, userId: otherActor })).toBeNull();
  expect(await recoverPurchasingSource({ ...f.owner, conversationId: randomUUID() })).toBeNull();
  const denied = await createVendorPurchasingBinding({ attachmentIds: [f.attachmentId] }).execute({ arguments: { mode: "inspect" }, context: { ...f.context("Create PO", "/dashboard"), permissions: [] } });
  expect(denied.status).toBe("permission_denied"); expect(await snapshot()).toEqual(before);
  for (const patch of [{ checksum: "0".repeat(64) }, { lifecycleState: "deleted" as const }]) {
    await db.update(schema.fileRecords).set(patch).where(eq(schema.fileRecords.id, f.fileId));
    const unavailable = await snapshot(); await expect(recoverPurchasingSource(f.owner)).rejects.toThrow(); expect(await snapshot()).toEqual(unavailable);
    await db.update(schema.fileRecords).set({ checksum: f.sha256, lifecycleState: "stored_hot" }).where(eq(schema.fileRecords.id, f.fileId));
  }
  await db.update(schema.aiMessageAttachments).set({ removedAt: new Date() }).where(eq(schema.aiMessageAttachments.id, f.attachmentId));
  const removed = await snapshot(); await expect(recoverPurchasingSource(f.owner)).rejects.toThrow(); expect(await snapshot()).toEqual(removed);
});

test("page change and empty attachment turn inspect the same review; 'create PO' and review do not execute before GO; reconstructed replay is inert", async () => {
  const f = await answeredFields(), original = (await readPurchasingState(f.owner))!.state.original, before = await snapshot();
  const navigated = await f.inspect("Create PO", `/materials/${f.materialId}`);
  expect(navigated.status).toBe("succeeded");
  expect((await readPurchasingState(f.owner))?.state.original).toEqual(original);
  const review = await f.inspect("Review this purchase order", "/customers");
  expect(review.status).toBe("succeeded");
  expect(await snapshot()).toEqual(before);
  const { service, confirmation } = await purchasingPlan(f, review.presentation?.cards ?? []);
  expect(await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.attachmentId))).toHaveLength(0);
  const beforeGo = await snapshot(), done = await service.confirmAndExecute(scope(), confirmation);
  expect(done.result?.status).toBe("succeeded");
  onlyChanged(beforeGo, await snapshot(), [...aiWrites, "purchase_orders", "purchase_order_line_items", "purchase_order_vendor_documents", "global_variables", "audit_logs"]);
  const [document] = await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.attachmentId));
  expect(document.originalBytes).toEqual(f.bytes); expect(document.sha256).toBe(f.sha256);
  const [po] = await db.select().from(schema.purchaseOrders).where(eq(schema.purchaseOrders.id, document.purchaseOrderId));
  expect(po).toMatchObject({ taxTotal: "0.00", shippingTotal: "15.00", grandTotal: "491.00", status: "draft" });
  const applied = await snapshot(); expect((await planner().confirmAndExecute(scope(), confirmation)).result).toEqual(done.result); expect(await snapshot()).toEqual(applied);
});

test("stale, grantless, foreign, wrong-user and forged financial answers are write-free", async () => {
  const f = await resolvedUnits(), input = { ...fieldIdentity(f.tax), action: "tax" as const, amount: "0.00" }, before = await snapshot();
  await expect(interactWithPurchasingReview(f.owner, [], input)).rejects.toThrow();
  await expect(interactWithPurchasingReview({ ...f.owner, organizationId: foreignOrg }, permissions, input)).rejects.toThrow();
  await expect(interactWithPurchasingReview({ ...f.owner, userId: otherActor }, permissions, input)).rejects.toThrow();
  for (const patch of [{ reviewId: randomUUID() }, { sourceAttachmentId: randomUUID() }, { expectedVersion: input.expectedVersion + 1 }]) await expect(f.click({ ...input, ...patch })).rejects.toThrow();
  expect(await snapshot()).toEqual(before);
  await f.click(input); const after = await snapshot(); await expect(f.click(input)).rejects.toThrow(); expect(await snapshot()).toEqual(after);
});

test("removed original cannot resume financial continuation or consume a pending answer", async () => {
  const f = await resolvedUnits();
  await db.update(schema.aiMessageAttachments).set({ removedAt: new Date() }).where(eq(schema.aiMessageAttachments.id, f.attachmentId));
  const before = await snapshot();
  expect((await f.inspect("Create PO", "/dashboard")).status).toBe("rejected");
  await expect(f.click({ ...fieldIdentity(f.tax), action: "tax", amount: "0.00" })).rejects.toThrow();
  expect(await snapshot()).toEqual(before);
});

test("a persisted legacy currency decline prevents the USD default, zero tax, and a purchasing approval", async () => {
  const f = await resolvedUnits(), { state } = (await readPurchasingState(f.owner))!;
  // Older reviews could record a staff refusal before currency defaulting existed.
  const { fingerprint: _oldFingerprint, ...prior } = state;
  const legacy = { ...prior, effective: { ...state.effective, currency: null }, nonUsd: true as const, fieldPrompt: undefined, version: state.version + 1 };
  // Seed a valid persisted revision, not a tampered old fingerprint attached to new data.
  const fingerprint = createHash('sha256').update(JSON.stringify({ scope: f.owner, ...legacy }, (_key, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)).digest('hex');
  await savePurchasingState(f.owner, state.version, { ...legacy, fingerprint });
  const before = await snapshot(), response = await f.inspect("Review this purchase order", "/purchase-orders");
  expect(response.status).toBe("succeeded");
  const saved = await readPurchasingState(f.owner);
  expect(saved?.state.effective.currency).not.toBe("USD"); expect(saved?.state.effective.tax).toBeNull(); expect(saved?.state.review).toBeNull();
  expect(saved?.state.nonUsd).toBe(true); expect(saved?.state.blockers.join(" ")).toMatch(/non-USD/i);
  expect(response.presentation?.cards.some(c => c.kind === "action_proposal")).toBe(false);
  onlyChanged(before, await snapshot(), ["ai_operator_tasks"]);
});

test("currency and invalid tax replies cannot consume a scoped tax question", async () => {
  const f = await resolvedUnits(), before = await snapshot();
  await expect(f.click({ ...fieldIdentity(f.tax), action: "currency", decision: "yes" })).rejects.toThrow();
  for (const amount of ["-1", "NaN", "0.001"]) await expect(f.click({ ...fieldIdentity(f.tax), action: "tax", amount })).rejects.toThrow();
  expect(await snapshot()).toEqual(before);
});

test("two equivalent simultaneous tax answers consume one persisted revision with no business writes", async () => {
  const f = await resolvedUnits(), before = await snapshot();
  const outcomes = await Promise.allSettled(["0", "0.00"].map(amount => f.click({ ...fieldIdentity(f.tax), action: "tax", amount })));
  expect(outcomes.filter(o => o.status === "fulfilled")).toHaveLength(1); expect(outcomes.filter(o => o.status === "rejected")).toHaveLength(1);
  const accepted = outcomes[0].status === 'fulfilled' ? '0' : '0.00';
  expect((await readPurchasingState(f.owner))?.state).toMatchObject({ version: f.tax.expectedVersion + 1, effective: { tax: accepted } });
  onlyChanged(before, await snapshot(), interactionWrites);
});

test.each(["new_original", "removed_replacement", "ambiguous_new_batch"] as const)("%s without a new review cannot execute a stale old GO", async variant => {
  const f = await answeredFields(), p = await purchasingPlan(f, f.done.cards);
  await replacementSource(f, variant === "removed_replacement", variant === "ambiguous_new_batch" ? 2 : 1);
  expect(await readPurchasingState(f.owner)).toBeNull();
  const before = await snapshot();
  const outcome = await p.service.confirmAndExecute(scope(), p.confirmation).then(
    value => ({ status: "resolved", resultStatus: value.result?.status }),
    error => ({ status: "rejected", code: (error as { code?: unknown })?.code }),
  );
  onlyChanged(before, await snapshot(), aiWrites);
  expect(await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.attachmentId))).toHaveLength(0);
  expect(outcome).toMatchObject({ status: "rejected", code: "PLAN_STALE" });
});

test("a replacement upload committed after GO preflight while native vendor lock waits is rejected atomically", async () => {
  const f = await answeredFields(), p = await purchasingPlan(f, f.done.cards), blocker = await pool.connect();
  let pending: ReturnType<typeof p.service.confirmAndExecute> | undefined;
  try {
    await blocker.query("BEGIN");
    const pid = (await blocker.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    await blocker.query("SELECT id FROM vendors WHERE id=$1 FOR UPDATE", [f.vendorId]);
    pending = p.service.confirmAndExecute(scope(), p.confirmation);
    let blocked = false; const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      blocked = (await pool.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1::int=ANY(pg_blocking_pids(pid))) AS blocked", [pid])).rows[0].blocked;
      if (blocked) break; await delay(25);
    }
    expect(blocked).toBe(true);
    await replacementSource(f);
    const before = await snapshot(); await blocker.query("COMMIT");
    expect((await pending).result?.status).toBe("failed");
    onlyChanged(before, await snapshot(), aiWrites);
    expect(await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.attachmentId))).toHaveLength(0);
  } finally { await blocker.query("ROLLBACK"); blocker.release(); await pending?.catch(() => undefined); }
});

test("recovered review grants no cross-scope GO authority and native membership revocation blocks the final transaction", async () => {
  const f = await answeredFields(), p = await purchasingPlan(f, f.done.cards), before = await snapshot();
  await expect(p.service.confirmAndExecute({ ...scope(), organizationId: foreignOrg }, p.confirmation)).rejects.toThrow();
  await expect(p.service.confirmAndExecute({ ...scope(), userId: otherActor }, p.confirmation)).rejects.toThrow();
  expect(await snapshot()).toEqual(before);
  const membership = and(eq(schema.userOrganizations.organizationId, org), eq(schema.userOrganizations.userId, actor));
  await db.update(schema.userOrganizations).set({ role: "member" }).where(membership);
  try {
    const revoked = await snapshot();
    expect((await p.service.confirmAndExecute(scope(), p.confirmation)).result?.status).toBe("failed");
    onlyChanged(revoked, await snapshot(), aiWrites);
    expect(await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.attachmentId))).toHaveLength(0);
  } finally { await db.update(schema.userOrganizations).set({ role: "owner" }).where(membership); }
});

test("no continuity step receives stock or creates production, shipment or billing obligations", async () => {
  expect((await db.select().from(schema.materials).where(eq(schema.materials.organizationId, org))).every(m => m.stockQuantity === "37.000000")).toBe(true);
  expect((await pool.query("SELECT count(*)::int AS n FROM purchase_order_line_items WHERE quantity_received<>0")).rows[0].n).toBe(0);
  for (const table of ["inventory_adjustments", "inventory_reservations", "production_jobs", "shipments", "orders", "invoices"]) if ((await pool.query("SELECT to_regclass($1) AS name", [`public.${table}`])).rows[0].name) expect((await pool.query(`SELECT count(*)::int AS n FROM public.${table}`)).rows[0].n).toBe(0);
});
