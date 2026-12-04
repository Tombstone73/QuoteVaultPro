import { afterAll, beforeAll, expect, test } from "@jest/globals";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { eq } from "drizzle-orm";
import * as schema from "@shared/schema";
import { assistantContextEnvelopeSchema } from "@shared/assistantContracts";
import { purchasingMaterialSelectionSchema } from "@shared/assistantContracts";
import { db, pool } from "../db";
import { purchasingCatalog, readPurchasingState } from "../services/assistant/vendorPurchasingStore";
import { resolvePurchasingReview, type Evidence } from "../services/assistant/vendorPurchasingPreparation";
import { createVendorPurchasingBinding } from "../services/assistant/vendorPurchasingBinding";
import { createPurchasingExecutionCommand } from "../services/assistant/execution/purchasingCommands";
import { ExecutionPlanningService } from "../services/assistant/execution/executionPlanningService";
import { DrizzleAssistantExecutionRepository } from "../storage/assistantExecution.repo";
import { interactWithPurchasingReview } from "../services/assistant/vendorPurchasingInteraction";
import type { ExecutionActorScope } from "../services/assistant/execution/types";

// Synthetic tenant/catalog/originals only. Real SQL, native preparation, durable
// GO and native atomic re-resolution; no mocked purchasing or external transport.
const org = randomUUID(), foreignOrg = randomUUID(), actor = randomUUID();
const vendor = randomUUID(), otherVendor = randomUUID(), foreignVendor = randomUUID(), inactiveVendor = randomUUID();
const providerId = randomUUID();
const ids = Object.fromEntries(["primary", "alternate", "blank", "orphan", "inactive", "foreign", "foreignPreferred", "inactivePreferred", "conflictNative", "conflictSupplier", "duplicateA", "duplicateB"].map(key => [key, randomUUID()]));
let storageRoot: string;
const commandName = "purchasing.create_draft_from_vendor_document";
const permissions = ["assistant.internal_staff", "assistant.purchasing.attach_vendor_document", `assistant.${commandName}`];
const scope = (): ExecutionActorScope => ({ organizationId: org, userId: actor, organizationRole: "owner", authorityStatus: "resolved", permissions, environment: "test" });
function planner() {
  const command = createPurchasingExecutionCommand(commandName);
  return new ExecutionPlanningService(new DrizzleAssistantExecutionRepository(), { get: name => name === commandName ? command : undefined, list: () => [command] }, { allowProductionExecution: true });
}
function evidence(sku: string, description = "Synthetic stock"): Evidence {
  return { vendorName: "Synthetic Selected Supplier", invoiceRef: `MATCH-${randomUUID()}`, documentTitle: "Invoice", documentDate: "2026-12-02", poNumber: null, currency: "USD", subtotal: "25.00", freight: "7.00", tax: "3.25", total: "35.25", otherCharges: [],
    lines: [{ vendorSku: sku, description, quantity: "2", unit: "pack", unitCost: "12.50", lineTotal: "25.00", excerpt: `2 pack ${description} ${sku} 12.50 25.00` }] };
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
const aiWrites = ["ai_execution_plans", "ai_confirmations", "ai_execution_steps", "ai_idempotency_records", "ai_audit_events"];
async function lookup(sku: string | null, choice: string | null = null, description: string | null = "Synthetic stock") {
  return purchasingCatalog.materials(org, vendor, sku, description, choice);
}
async function resolved(sku: string) { return resolvePurchasingReview(org, evidence(sku), { target: "draft", separateFrom: (await purchasingCatalog.similarOrders!(org, vendor, [], "35.25")).map(p => p.poNumber), materials: {} }, purchasingCatalog); }

beforeAll(async () => {
  expect((await pool.query("SELECT current_database() AS name,host(inet_server_addr()) AS host,inet_server_port() AS port")).rows[0]).toEqual({ name: "printershero_vendor_match_test", host: "127.0.0.1", port: 55636 });
  storageRoot = await mkdtemp("C:\\Users\\dale9\\AppData\\Local\\Temp\\kilo\\vendor-match-files-");
  process.env.FILE_STORAGE_ROOT = storageRoot;
  await db.insert(schema.organizations).values([{ id: org, name: "Synthetic material match", slug: org }, { id: foreignOrg, name: "Synthetic foreign material", slug: foreignOrg }]);
  await db.insert(schema.users).values({ id: actor, role: "admin", accountType: "INTERNAL_USER" });
  await db.insert(schema.userOrganizations).values({ organizationId: org, userId: actor, role: "owner" });
  await db.insert(schema.vendors).values([{ id: vendor, organizationId: org, name: "Synthetic Selected Supplier" }, { id: otherVendor, organizationId: org, name: "Synthetic Other Supplier" }, { id: foreignVendor, organizationId: foreignOrg, name: "Synthetic Foreign Supplier" }, { id: inactiveVendor, organizationId: org, name: "Synthetic Inactive Supplier", isActive: false }]);
  const base = { organizationId: org, name: "Synthetic stock", type: "sheet", materialForm: "sheet" as const, inventoryUnit: "sheet" as const, consumptionUnit: "sheet" as const, costPerUnit: "1.25", vendorCostUnit: "pack", inventoryUnitsPerPurchaseUnit: "10", stockQuantity: "37", preferredVendorId: vendor };
  await db.insert(schema.materials).values([
    { ...base, id: ids.primary, sku: "LOCAL-PRIMARY", vendorSku: "SUP-PRIMARY" },
    { ...base, id: ids.alternate, sku: "LOCAL-OTHER", vendorSku: "SUP-OTHER", preferredVendorId: otherVendor },
    { ...base, id: ids.blank, sku: "LOCAL-BLANK", vendorSku: "  " },
    { ...base, id: ids.orphan, sku: "LOCAL-ORPHAN", vendorSku: "SUP-ORPHAN", preferredVendorId: null },
    { ...base, id: ids.inactive, sku: "LOCAL-INACTIVE", vendorSku: "SUP-INACTIVE", isActive: false },
    { ...base, id: ids.foreign, sku: "LOCAL-FOREIGN", vendorSku: "SUP-FOREIGN", organizationId: foreignOrg, preferredVendorId: foreignVendor },
    { ...base, id: ids.foreignPreferred, sku: "LOCAL-FOREIGN-PREFERRED", vendorSku: "SUP-FOREIGN-PREFERRED", preferredVendorId: foreignVendor },
    { ...base, id: ids.inactivePreferred, sku: "LOCAL-INACTIVE-PREFERRED", vendorSku: "SUP-INACTIVE-PREFERRED", preferredVendorId: inactiveVendor },
    { ...base, id: ids.conflictNative, sku: "CONFLICT-NATIVE", vendorSku: "DIFFERENT-SUPPLIER-SKU", preferredVendorId: otherVendor },
    { ...base, id: ids.conflictSupplier, sku: "LOCAL-CONFLICT", vendorSku: "CONFLICT-NATIVE" },
    { ...base, id: ids.duplicateA, sku: "LOCAL-DUP-A", vendorSku: "SUP-DUP" },
    { ...base, id: ids.duplicateB, sku: "LOCAL-DUP-B", vendorSku: "SUP-DUP" },
  ]);
  await db.insert(schema.storageProviderConfigs).values({ id: providerId, organizationId: org, providerType: "local_filesystem", role: "canonical", displayName: "Synthetic material-match originals", status: "validated", configJson: {} });
});
afterAll(async () => {
  await pool.end();
  if (storageRoot) { await rm(storageRoot, { recursive: true, force: true }); await expect(access(storageRoot)).rejects.toThrow(); }
  delete process.env.FILE_STORAGE_ROOT;
});

test.each([
  ["supplier identifier", "SUP-PRIMARY", "primary"],
  ["internal identifier despite different configured supplier SKU", "LOCAL-PRIMARY", "primary"],
  ["internal identifier under another preferred vendor", "LOCAL-OTHER", "alternate"],
  ["internal identifier with blank supplier SKU", "LOCAL-BLANK", "blank"],
  ["internal identifier without a preferred vendor", "LOCAL-ORPHAN", "orphan"],
  ["internal identifier despite foreign preferred-vendor configuration", "LOCAL-FOREIGN-PREFERRED", "foreignPreferred"],
  ["internal identifier despite inactive preferred-vendor configuration", "LOCAL-INACTIVE-PREFERRED", "inactivePreferred"],
])("automatic %s is a unique active tenant material without writes", async (_description, sku, key) => {
  const before = await snapshot(), candidates = await lookup(`  ${sku.toLowerCase()}  `);
  expect(candidates.map(m => m.id)).toEqual([ids[key]]);
  expect(candidates[0]).toMatchObject({ conversion: "10.000000", purchaseUnit: "pack" });
  const result = await resolved(sku);
  expect(result.blockers).toEqual([]); expect(result.target?.kind).toBe("draft");
  if (result.target?.kind === "draft") expect(result.target.data.lineItems[0]).toMatchObject({ materialId: ids[key], quantityOrdered: "2", unitCost: "12.50" });
  expect(await snapshot()).toEqual(before);
});

test("one material matching both SKU fields remains one identity, not an artificial ambiguity", async () => {
  await db.update(schema.materials).set({ vendorSku: "LOCAL-PRIMARY" }).where(eq(schema.materials.id, ids.primary));
  try {
    const before = await snapshot();
    const candidates = await lookup("LOCAL-PRIMARY");
    expect(candidates).toHaveLength(1); expect(candidates[0]).toMatchObject({ id: ids.primary, skuMatch: "internal_and_vendor" });
    expect((await resolved("LOCAL-PRIMARY")).blockers).toEqual([]);
    expect(await snapshot()).toEqual(before);
  } finally { await db.update(schema.materials).set({ vendorSku: "SUP-PRIMARY" }).where(eq(schema.materials.id, ids.primary)); }
});

test.each(["SUP-OTHER", "SUP-ORPHAN", "SUP-FOREIGN-PREFERRED", "SUP-INACTIVE-PREFERRED"])("%s is at most a non-authoritative alternate-supplier suggestion, never an automatic match", async sku => {
  const before = await snapshot(), candidates = await lookup(sku);
  expect(candidates).toHaveLength(1); expect(candidates[0]).toMatchObject({ skuMatch: "other_vendor_candidate" });
  const result = await resolved(sku); expect(result.target).toBeNull(); expect(result.blockers.length).toBeGreaterThan(0);
  expect(await snapshot()).toEqual(before);
});

test.each(["LOCAL-INACTIVE", "SUP-INACTIVE", "LOCAL-FOREIGN", "SUP-FOREIGN", "UNKNOWN-SKU"])("%s cannot borrow an inactive/foreign material or matching description", async sku => {
  const before = await snapshot();
  expect(await lookup(sku)).toEqual([]);
  const result = await resolved(sku); expect(result.target).toBeNull(); expect(result.missingMaterialLines).toEqual([0]);
  expect(await snapshot()).toEqual(before);
});

test.each([
  ["duplicate supplier SKUs", "SUP-DUP", ["duplicateA", "duplicateB"]],
  ["conflicting native and selected-vendor supplier SKUs", "CONFLICT-NATIVE", ["conflictNative", "conflictSupplier"]],
])("%s remain ambiguous instead of choosing a database first row", async (_label, sku, keys) => {
  const before = await snapshot();
  expect((await lookup(sku)).map(m => m.id).sort()).toEqual(keys.map(k => ids[k]).sort());
  const result = await resolved(sku); expect(result.target).toBeNull(); expect(result.blockers.join(" ")).toMatch(/existing material/);
  expect(await snapshot()).toEqual(before);
});

test("explicit native identity can select an alternate preferred vendor, but an unrelated supplier SKU cannot", async () => {
  const before = await snapshot();
  expect((await lookup("UNKNOWN-SKU", "LOCAL-OTHER")).map(m => m.id)).toEqual([ids.alternate]);
  expect((await lookup("UNKNOWN-SKU", ids.alternate)).map(m => m.id)).toEqual([ids.alternate]);
  expect(await lookup("UNKNOWN-SKU", "SUP-OTHER")).toEqual([]);
  expect((await lookup("UNKNOWN-SKU", "SUP-PRIMARY")).map(m => m.id)).toEqual([ids.primary]);
  expect(await lookup("UNKNOWN-SKU", ids.foreign)).toEqual([]);
  expect(await lookup("UNKNOWN-SKU", ids.inactive)).toEqual([]);
  expect(await snapshot()).toEqual(before);
});

test("foreign, inactive and missing selected vendors cannot resolve a native purchase", async () => {
  const before = await snapshot();
  for (const vendorName of [foreignVendor, inactiveVendor, randomUUID()]) {
    const result = await resolvePurchasingReview(org, { ...evidence("LOCAL-PRIMARY"), vendorName }, { target: "draft", materials: {} }, purchasingCatalog);
    expect(result.vendor).toBeNull(); expect(result.target).toBeNull();
  }
  expect(await snapshot()).toEqual(before);
});

async function sourceReview(sku: string) {
  const source = evidence(sku), conversationId = randomUUID(), attachmentId = randomUUID(), fileId = randomUUID();
  const bytes = Buffer.from(JSON.stringify(source));
  await writeFile(path.join(storageRoot, attachmentId + ".txt"), bytes);
  await db.insert(schema.aiConversations).values({ id: conversationId, orgId: org, userId: actor, title: "Synthetic material matching GO" });
  const uploadMessageId = randomUUID();
  await db.insert(schema.aiMessages).values({id:uploadMessageId,orgId:org,conversationId,actorUserId:actor,role:'user',sequence:0,content:'Review this original.'});
  await db.insert(schema.fileRecords).values({ id: fileId, organizationId: org, originalFilename: "synthetic-invoice.txt", mimeType: "text/plain", sizeBytes: bytes.length, checksum:createHash('sha256').update(bytes).digest('hex'), lifecycleState: "stored_hot", createdByUserId: actor });
  await db.insert(schema.storagePlacements).values({ fileRecordId: fileId, providerConfigId: providerId, localPathRef: attachmentId + ".txt", sizeBytes: bytes.length });
  await db.insert(schema.aiMessageAttachments).values({ id: attachmentId, orgId: org, conversationId, messageId:uploadMessageId, uploadedByUserId: actor, fileRecordId: fileId, originalFilename: "synthetic-invoice.txt", mimeType: "text/plain", sizeBytes: bytes.length });
  const context = assistantContextEnvelopeSchema.parse({ contextVersion: "v1", route: "/purchase-orders", pageTitle: "Purchasing", unsavedChanges: false, capturedAt: new Date().toISOString() });
  const trusted = { scope: { organizationId: org, userId: actor }, actor: { userId: actor, email: null, organizationRole: "owner" }, correlationId: randomUUID(), conversationId, permissions, context, goal: "Create a new draft purchase order from this invoice." };
  const binding = createVendorPurchasingBinding({ attachmentIds: [attachmentId] });
  const before = await snapshot();
  // Exercise the same native resolution directly too: an existing PO should
  // produce a duplicate-choice blocker, never an exception hidden by the UI.
  await resolvePurchasingReview(org, source, { target: "draft", materials: {} }, purchasingCatalog);
  let response = await binding.execute({ arguments: { mode: "prepare", target: "draft",staffQuote:trusted.goal, attachmentId, evidence: source }, context: trusted });
  if (response.status !== "succeeded") throw new Error(`Initial extraction failed: ${JSON.stringify(response)}`);
  const saved = await readPurchasingState({ ...trusted.scope, conversationId });
  if (saved?.state.candidateNumbers?.length) {
    const {runPurchasingReview}=await import('../services/assistant/vendorPurchasingBinding');
    response = await runPurchasingReview({attachmentIds:[attachmentId]}, {}, {mode:'resume_review'},trusted,{input:{action:'separate',reviewId:saved.id,expectedVersion:saved.state.version,sourceAttachmentId:attachmentId},choices:async()=>[]});
  }
  const verification = response.pendingQuestion;
  if (verification?.subject.startsWith("vendor_purchasing.verify:")) response = await binding.execute({ arguments: { mode: "resume_review" }, context: { ...trusted, goal: "Yes, it matches.", task: { id: randomUUID(), domain: "vendor_purchasing", canonicalProductIntentProposalId: null, entityReferences: [], missingInformation: [verification.subject] } } });
  onlyChanged(before, await snapshot(), ["ai_operator_tasks"]);
  return { source, conversationId, attachmentId, bytes, context, response };
}
async function reviewedPlan(sku = "LOCAL-OTHER") {
  const { source, conversationId, attachmentId, bytes, context, response } = await sourceReview(sku);
  const card = response.presentation?.cards?.find(c => c.kind === "action_proposal");
  if (!card || card.kind !== "action_proposal" || !card.plan) throw new Error(`No executable matched review: ${JSON.stringify(response)}`);
  const service = planner();
  const plan = await service.createPlan(scope(), { conversationId, commandName, arguments: { conversationId, vendorId: card.plan.vendorId, proposalId: card.plan.proposalId, proposalFingerprint: card.plan.proposalFingerprint }, context });
  const issued = await service.issueConfirmation(scope(), plan.id, plan.version);
  return { service, source, attachmentId, bytes, confirmation: { planId: plan.id, expectedVersion: issued.plan.version, token: issued.token, context } };
}

test("real protected GO uses cross-preferred native SKU without editing material/vendor/inventory; replay is write-free", async () => {
  const f = await reviewedPlan(), before = await snapshot();
  const result = await f.service.confirmAndExecute(scope(), f.confirmation);
  expect(result.result?.status).toBe("succeeded");
  const [document] = await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.attachmentId));
  const [line] = await db.select().from(schema.purchaseOrderLineItems).where(eq(schema.purchaseOrderLineItems.purchaseOrderId, document.purchaseOrderId));
  expect(line).toMatchObject({ materialId: ids.alternate, vendorSku: "LOCAL-OTHER", quantityOrdered: "2.00", unitCost: "12.5000", inventoryUnitsPerPurchaseUnit: "10.000000", quantityReceived: "0.00" });
  expect(document.originalBytes).toEqual(f.bytes);
  onlyChanged(before, await snapshot(), [...aiWrites, "purchase_orders", "purchase_order_line_items", "purchase_order_vendor_documents", "global_variables", "audit_logs"]);
  const applied = await snapshot();
  expect((await planner().confirmAndExecute(scope(), f.confirmation)).result).toEqual(result.result);
  expect(await snapshot()).toEqual(applied);
});

test.each(["sku", "supplier_sku", "preferred_vendor", "inactive"] as const)("GO re-resolves changed %s rather than trusting previously selected material", async changed => {
  const f = await reviewedPlan(changed === "supplier_sku" ? "SUP-PRIMARY" : "LOCAL-PRIMARY");
  const [prior] = await db.select().from(schema.materials).where(eq(schema.materials.id, ids.primary));
  try {
    if (changed === "sku") await db.update(schema.materials).set({ sku: "LOCAL-CHANGED" }).where(eq(schema.materials.id, ids.primary));
    else if (changed === "supplier_sku") await db.update(schema.materials).set({ vendorSku: "SUP-CHANGED" }).where(eq(schema.materials.id, ids.primary));
    else if (changed === "preferred_vendor") await db.update(schema.materials).set({ preferredVendorId: otherVendor }).where(eq(schema.materials.id, ids.primary));
    else await db.update(schema.materials).set({ isActive: false }).where(eq(schema.materials.id, ids.primary));
    const before = await snapshot();
    await expect(f.service.confirmAndExecute(scope(), f.confirmation)).rejects.toMatchObject({ code: "PLAN_STALE" });
    onlyChanged(before, await snapshot(), aiWrites);
    expect(await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.attachmentId))).toHaveLength(0);
  } finally { await db.update(schema.materials).set({ sku: prior.sku, vendorSku: prior.vendorSku, preferredVendorId: prior.preferredVendorId, isActive: prior.isActive }).where(eq(schema.materials.id, ids.primary)); }
});

test("new supplier-SKU conflict committed while native GO waits is discovered inside atomic apply", async () => {
  const f = await reviewedPlan("LOCAL-PRIMARY"), blocker = await pool.connect();
  let pending: ReturnType<typeof f.service.confirmAndExecute> | undefined;
  const conflictId = randomUUID();
  try {
    await blocker.query("BEGIN");
    const blockerPid = (await blocker.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    await blocker.query("SELECT id FROM vendors WHERE id=$1 FOR UPDATE", [vendor]);
    pending = f.service.confirmAndExecute(scope(), f.confirmation);
    const deadline = Date.now() + 5000;
    let blocked = false;
    while (Date.now() < deadline) {
      blocked = (await pool.query("SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))) AS blocked", [blockerPid])).rows[0].blocked;
      if (blocked) break; await delay(25);
    }
    expect(blocked).toBe(true);
    // The concurrent fixture writer uses the transaction already holding the
    // vendor lock, avoiding an artificial FK-lock deadlock in the test itself.
    await blocker.query("INSERT INTO materials (id,organization_id,name,type,sku,vendor_sku,preferred_vendor_id,cost_per_unit,vendor_cost_unit,inventory_units_per_purchase_unit,stock_quantity) VALUES ($1,$2,'Concurrent synthetic conflict','sheet',$3,'LOCAL-PRIMARY',$4,1.25,'pack',10,0)", [conflictId, org, `CONCURRENT-${conflictId}`, vendor]);
    await blocker.query("COMMIT");
    const before = await snapshot();
    expect((await pending).result?.status).toBe("failed");
    onlyChanged(before, await snapshot(), aiWrites);
    expect(await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.attachmentId))).toHaveLength(0);
  } finally {
    await blocker.query("ROLLBACK"); blocker.release(); await pending?.catch(() => undefined);
    await db.delete(schema.materials).where(eq(schema.materials.id, conflictId));
  }
});

async function presentedMaterialChoice(sku: string) {
  const f = await sourceReview(sku);
  const card = f.response.presentation?.cards?.find(c => c.kind === "missing_information");
  if (!card || card.kind !== "missing_information") throw new Error(`Expected an unresolved material choice: ${JSON.stringify(f.response)}`);
  const selection = purchasingMaterialSelectionSchema.parse(card.details?.materialSelection);
  const turnId = randomUUID(), messageId = randomUUID();
  await db.insert(schema.aiTurns).values({ id: turnId, orgId: org, conversationId: f.conversationId, userId: actor, correlationId: randomUUID(), status: "responded" });
  await db.insert(schema.aiMessages).values({ id: messageId, orgId: org, conversationId: f.conversationId, turnId, actorUserId: actor, role: "assistant", sequence: 1, content: card.summary, structuredCards: [card] });
  const owner = { organizationId: org, userId: actor, conversationId: f.conversationId };
  const common = { reviewId: selection.reviewId, expectedVersion: selection.expectedVersion, sourceAttachmentId: selection.sourceAttachmentId, lineIndex: 0 };
  return { ...f, owner, selection, common, turnId, messageId };
}

test("scoped material selection refreshes the actual persisted card and revision atomically without approving purchasing", async () => {
  const f = await presentedMaterialChoice("SUP-OTHER"), before = await snapshot();
  expect(f.selection.lines[0].candidates.map(c => c.materialId)).toEqual([ids.alternate]);
  const result = await interactWithPurchasingReview(f.owner, permissions, { ...f.common, action: "select", materialId: ids.alternate });
  expect(result.turnId).toBe(f.turnId);
  const saved = await readPurchasingState(f.owner);
  expect(saved?.state.version).toBe(f.common.expectedVersion + 1); expect(saved?.state.selections.materials[0]).toBe(ids.alternate);
  expect(saved?.state.source).toEqual(f.source);
  const [message] = await db.select().from(schema.aiMessages).where(eq(schema.aiMessages.id, f.messageId));
  expect(message.structuredCards).toEqual(result.cards); expect(message.content).toBe(result.content);
  onlyChanged(before, await snapshot(), ["ai_operator_tasks", "ai_messages", "ai_conversations"]);
  const selected = await snapshot();
  await expect(interactWithPurchasingReview(f.owner, permissions, { ...f.common, action: "select", materialId: ids.alternate })).rejects.toThrow();
  expect(await snapshot()).toEqual(selected);
});

test("dismissed ambiguous candidate never auto-selects the remainder; literal search does not mutate Materials", async () => {
  const f = await presentedMaterialChoice("SUP-DUP"), before = await snapshot();
  await interactWithPurchasingReview(f.owner, permissions, { ...f.common, action: "dismiss", materialId: ids.duplicateA });
  const saved = await readPurchasingState(f.owner);
  expect(saved?.state.review).toBeNull(); expect(saved?.state.selections.materials[0]).toBeUndefined();
  expect(saved?.state.selections.dismissedMaterials?.[0]).toContain(ids.duplicateA);
  onlyChanged(before, await snapshot(), ["ai_operator_tasks", "ai_messages", "ai_conversations"]);
  const current = { ...f.common, expectedVersion: saved!.state.version };
  const search = await interactWithPurchasingReview(f.owner, permissions, { ...current, action: "search", query: "%_" });
  const card = search.cards.find(c => c.kind === "missing_information");
  if (!card || card.kind !== "missing_information") throw new Error("Search fabricated a purchasing proposal");
  const selection = purchasingMaterialSelectionSchema.parse(card.details?.materialSelection);
  expect(selection.lines[0].candidates).toEqual([]);
  onlyChanged(before, await snapshot(), ["ai_operator_tasks", "ai_messages", "ai_conversations"]);
});

test("foreign/grantless/forged material clicks are write-free, and simultaneous genuine clicks consume one review revision", async () => {
  const f = await presentedMaterialChoice("SUP-DUP"), before = await snapshot();
  const click = { ...f.common, action: "select" as const, materialId: ids.duplicateA };
  await expect(interactWithPurchasingReview({ ...f.owner, organizationId: foreignOrg }, permissions, click)).rejects.toThrow();
  await expect(interactWithPurchasingReview(f.owner, [], click)).rejects.toThrow();
  await expect(interactWithPurchasingReview(f.owner, permissions, { ...click, materialId: ids.foreign })).rejects.toThrow();
  await expect(interactWithPurchasingReview(f.owner, permissions, { ...click, sourceAttachmentId: randomUUID() })).rejects.toThrow();
  expect(await snapshot()).toEqual(before);
  const outcomes = await Promise.allSettled([interactWithPurchasingReview(f.owner, permissions, click), interactWithPurchasingReview(f.owner, permissions, click)]);
  expect(outcomes.filter(o => o.status === "fulfilled")).toHaveLength(1);
  expect(outcomes.filter(o => o.status === "rejected")).toHaveLength(1);
  expect((await readPurchasingState(f.owner))?.state.version).toBe(f.common.expectedVersion + 1);
  onlyChanged(before, await snapshot(), ["ai_operator_tasks", "ai_messages", "ai_conversations"]);
});

test("all purchasing tests leave original material prices/stock/vendor links unchanged and no inventory/receiving obligations", async () => {
  const rows = await db.select().from(schema.materials).where(eq(schema.materials.organizationId, org));
  expect(rows).toHaveLength(11);
  expect(rows.every(m => m.costPerUnit === "1.2500" && m.stockQuantity === "37.000000" && m.inventoryUnitsPerPurchaseUnit === "10.000000")).toBe(true);
  expect(rows.find(m => m.id === ids.alternate)?.preferredVendorId).toBe(otherVendor);
  expect((await pool.query("SELECT count(*)::int AS n FROM purchase_order_line_items WHERE quantity_received <> 0")).rows[0].n).toBe(0);
  for (const table of ["inventory_adjustments", "inventory_reservations", "production_jobs", "shipments", "invoices", "orders"]) {
    if ((await pool.query("SELECT to_regclass($1) AS name", [`public.${table}`])).rows[0].name) expect((await pool.query(`SELECT count(*)::int AS n FROM public.${table}`)).rows[0].n).toBe(0);
  }
});
