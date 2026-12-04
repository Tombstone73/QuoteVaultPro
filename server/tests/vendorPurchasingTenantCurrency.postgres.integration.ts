import { afterAll, beforeAll, expect, test } from "@jest/globals";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import * as schema from "@shared/schema";
import { assistantContextEnvelopeSchema, purchasingFieldDecisionSchema, type AssistantStructuredCard } from "@shared/assistantContracts";
import { db, pool } from "../db";
import { createVendorPurchasingBinding } from "../services/assistant/vendorPurchasingBinding";
import { purchasingCatalog, readPurchasingState, recoverPurchasingSource, selectPurchasingSource } from "../services/assistant/vendorPurchasingStore";
import { interactWithPurchasingReview } from "../services/assistant/vendorPurchasingInteraction";
import { activeDocumentContext } from "../services/assistant/activeDocumentContext";
import type { Evidence } from "../services/assistant/vendorPurchasingPreparation";
import { createPurchasingExecutionCommand } from "../services/assistant/execution/purchasingCommands";
import { ExecutionPlanningService } from "../services/assistant/execution/executionPlanningService";
import { DrizzleAssistantExecutionRepository } from "../storage/assistantExecution.repo";
import { DrizzleAssistantRepository } from "../storage/assistant.repo";
import type { ExecutionActorScope } from "../services/assistant/execution/types";

// Every tenant, currency setting, original and catalog row is synthetic and
// local. No shared tenant data, model transport, provider or inventory receipts.
const actor = randomUUID(), foreignOrg = randomUUID();
const commandName = "purchasing.create_draft_from_vendor_document";
const permissions = ["assistant.internal_staff", "assistant.purchasing.attach_vendor_document", `assistant.${commandName}`];
const aiWrites = ["ai_execution_plans", "ai_confirmations", "ai_execution_steps", "ai_idempotency_records", "ai_audit_events"];
const interactionWrites = ["ai_operator_tasks", "ai_messages", "ai_conversations"];
let storageRoot: string;
function page(route: string) { return assistantContextEnvelopeSchema.parse({ contextVersion: "v1", route, pageTitle: "Synthetic native page", unsavedChanges: false, capturedAt: new Date().toISOString() }); }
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
function rows(cards: AssistantStructuredCard[]) { return cards.flatMap(card => card.kind === "action_proposal" || card.kind === "missing_information" ? z.array(z.object({ label: z.string(), value: z.string() })).parse(card.details?.parameters ?? []) : []); }
function field(cards: AssistantStructuredCard[]) {
  const card = cards.find(c => c.kind === "missing_information" && c.details?.fieldDecision);
  if (!card || card.kind !== "missing_information") throw new Error(`Missing structured field question: ${JSON.stringify(cards)}`);
  return purchasingFieldDecisionSchema.parse(card.details?.fieldDecision);
}
function noCurrencyQuestion(cards: AssistantStructuredCard[]) {
  expect(cards.some(c => c.kind === "missing_information" && c.details?.fieldDecision && purchasingFieldDecisionSchema.parse(c.details.fieldDecision).field === "currency")).toBe(false);
}
const fieldIdentity = (d: ReturnType<typeof field>) => ({ reviewId: d.reviewId, expectedVersion: d.expectedVersion, sourceAttachmentId: d.sourceAttachmentId });

beforeAll(async () => {
  expect((await pool.query("SELECT current_database() AS name,host(inet_server_addr()) AS host,inet_server_port() AS port")).rows[0]).toEqual({ name: "printershero_vendor_tenant_currency_test", host: "127.0.0.1", port: 55636 });
  storageRoot = await mkdtemp("C:\\Users\\dale9\\AppData\\Local\\Temp\\kilo\\vendor-tenant-currency-files-");
  process.env.FILE_STORAGE_ROOT = storageRoot;
  await db.insert(schema.users).values({ id: actor, role: "admin", accountType: "INTERNAL_USER" });
  // Insert a foreign default first to catch accidental unscoped LIMIT 1 reads.
  await db.insert(schema.organizations).values({ id: foreignOrg, name: "Synthetic unrelated currency tenant", slug: foreignOrg, settings: { currency: "EUR" } });
});
afterAll(async () => {
  await pool.end();
  if (storageRoot) { await rm(storageRoot, { recursive: true, force: true }); await expect(access(storageRoot)).rejects.toThrow(); }
  delete process.env.FILE_STORAGE_ROOT;
});

type FixtureOptions = { configured?: string; absentSetting?: boolean; printed?: string | null; dollar?: boolean; tax?: string | null; sourceSuffix?: string };
async function fixture(options: FixtureOptions = {}) {
  const org = randomUUID(), vendorId = randomUUID(), materialId = randomUUID(), conversationId = randomUUID(), attachmentId = randomUUID(), fileId = randomUUID(), providerId = randomUUID();
  const vendorName = `Synthetic currency supplier ${vendorId}`, sku = `CUR-${materialId}`, printed = options.printed ?? null, tax = options.tax === undefined ? "0.00" : options.tax;
  await db.insert(schema.organizations).values({ id: org, name: "Synthetic currency purchasing", slug: org, settings: options.absentSetting ? {} : { currency: options.configured ?? "USD" } });
  await db.insert(schema.userOrganizations).values({ organizationId: org, userId: actor, role: "owner" });
  await db.insert(schema.vendors).values({ id: vendorId, organizationId: org, name: vendorName });
  await db.insert(schema.materials).values({ id: materialId, organizationId: org, name: "Synthetic currency stock", sku, vendorSku: sku, preferredVendorId: vendorId, type: "sheet", materialForm: "sheet", inventoryUnit: "each", consumptionUnit: "each", costPerUnit: "1.25", vendorCostUnit: "pack", inventoryUnitsPerPurchaseUnit: "10", stockQuantity: "37" });
  await db.insert(schema.storageProviderConfigs).values({ id: providerId, organizationId: org, providerType: "local_filesystem", role: "canonical", displayName: "Synthetic currency originals", status: "validated", configJson: {} });
  const excerpt = `2 pack Synthetic currency stock ${sku} ${options.dollar ? "$" : ""}12.50 ${options.dollar ? "$" : ""}25.00`;
  const evidence: Evidence = { vendorName, invoiceRef: `CUR-${randomUUID()}`, documentTitle: "Invoice", documentDate: "2026-12-03", poNumber: null, currency: printed, subtotal: "25.00", tax, freight: "7.00", total: "32.00", otherCharges: [], lines: [{ vendorSku: sku, description: "Synthetic currency stock", quantity: "2", unit: "pack", unitCost: "12.50", lineTotal: "25.00", excerpt }] };
  const bytes = Buffer.from(JSON.stringify(evidence) + (options.sourceSuffix ?? "")), sha256 = createHash("sha256").update(bytes).digest("hex");
  if (!printed && !options.dollar && !options.sourceSuffix) { expect(bytes.toString()).not.toMatch(/USD|US\$|\$/); }
  await writeFile(path.join(storageRoot, attachmentId + ".txt"), bytes);
  await db.insert(schema.aiConversations).values({ id: conversationId, orgId: org, userId: actor, title: "Synthetic tenant currency review" });
  await db.insert(schema.fileRecords).values({ id: fileId, organizationId: org, originalFilename: "synthetic-currency.txt", mimeType: "text/plain", sizeBytes: bytes.length, lifecycleState: "stored_hot", checksum: sha256, createdByUserId: actor });
  await db.insert(schema.storagePlacements).values({ fileRecordId: fileId, providerConfigId: providerId, localPathRef: attachmentId + ".txt", sizeBytes: bytes.length });
  await db.insert(schema.aiMessageAttachments).values({ id: attachmentId, orgId: org, conversationId, uploadedByUserId: actor, fileRecordId: fileId, originalFilename: "synthetic-currency.txt", mimeType: "text/plain", sizeBytes: bytes.length });
  const owner = { organizationId: org, userId: actor, conversationId };
  const scope = (): ExecutionActorScope => ({ organizationId: org, userId: actor, organizationRole: "owner", authorityStatus: "resolved", permissions, environment: "test" });
  const context = (goal: string, route = "/purchase-orders") => ({ scope: { organizationId: org, userId: actor }, actor: { userId: actor, email: null, organizationRole: "owner" }, correlationId: randomUUID(), conversationId, permissions, context: page(route), goal });
  await selectPurchasingSource(owner, [attachmentId]);
  const before = await snapshot();
  const staffQuote="Prepare a new draft purchase order for my review.";
  const response = await createVendorPurchasingBinding({ attachmentIds: [attachmentId] }).execute({ arguments: { mode: "extract", target: "draft",staffQuote, attachmentId, evidence }, context: context(staffQuote) });
  expect(response.status).toBe("succeeded"); onlyChanged(before, await snapshot(), ["ai_operator_tasks"]);
  const cards = response.presentation?.cards ?? [], content = cards.find(c => c.kind === "missing_information")?.kind === "missing_information" ? "Synthetic currency review awaiting staff" : "Synthetic currency review ready";
  const beforePublication = await snapshot();
  expect(await new DrizzleAssistantRepository().createFoundationTurn({ ...owner, actor: { userId: actor, email: null, ipAddress: null, userAgent: null }, message: "Prepare a new draft purchase order from this uploaded invoice.", attachmentIds: [attachmentId], context: page("/purchase-orders"), response: content, correlationId: randomUUID(), status: "responded", structuredCards: cards })).not.toBeNull();
  onlyChanged(beforePublication, await snapshot(), Object.keys(beforePublication).filter(table => table.startsWith("ai_")));
  const inspect = (route = "/customers") => createVendorPurchasingBinding({ attachmentIds: [] }).execute({ arguments: { mode: "resume_review" }, context: context("Review this before creating a PO", route) });
  return { org, vendorId, materialId, owner, scope, context, inspect, evidence, bytes, sha256, attachmentId, fileId, cards };
}
async function readState(f: Awaited<ReturnType<typeof fixture>>) { const saved = await readPurchasingState(f.owner); if (!saved) throw new Error("Synthetic review state missing"); return saved.state; }
async function planFor(f: Awaited<ReturnType<typeof fixture>>, cards = f.cards) {
  const card = cards.find(c => c.kind === "action_proposal");
  if (!card || card.kind !== "action_proposal" || !card.plan) throw new Error(`No USD purchasing proposal: ${JSON.stringify(cards)}`);
  const service = planner(), context = page("/customers");
  const plan = await service.createPlan(f.scope(), { conversationId: f.owner.conversationId, commandName, arguments: { conversationId: f.owner.conversationId, vendorId: card.plan.vendorId, proposalId: card.plan.proposalId, proposalFingerprint: card.plan.proposalFingerprint }, context });
  const issued = await service.issueConfirmation(f.scope(), plan.id, plan.version);
  return { service, confirmation: { planId: plan.id, expectedVersion: issued.plan.version, token: issued.token, context } };
}
async function setCurrency(org: string, currency: string) { await db.update(schema.organizations).set({ settings: { currency } }).where(eq(schema.organizations.id, org)); }

const defaultCases: Array<[string, FixtureOptions, string]> = [
  ["configured USD without printed code or dollar sign", {}, "USD (organization default)"],
  ["established PH USD fallback on a verified tenant without a currency property", { absentSetting: true }, "USD (system default)"],
  ["bare dollar sign without a printed currency code", { dollar: true }, "USD (organization default)"],
];
test.each(defaultCases)("%s advances to tax without asserting printed or staff-confirmed USD", async (_label, options, basis) => {
  const f = await fixture({ ...options, tax: null }), saved = await readState(f);
  noCurrencyQuestion(f.cards); expect(field(f.cards).field).toBe("tax");
  expect(saved.source).toEqual(f.evidence); expect(saved.effective.currency).toBeNull(); expect(saved.review).toBeNull();
  expect(rows(f.cards).some(r => /staff correction.*currency/i.test(r.label))).toBe(false);
  expect(saved.currency).toMatchObject({ printed: options.dollar ? "$" : null, tenant: basis.includes("system") ? null : "USD", basis });
  expect(rows(f.cards)).toEqual(expect.arrayContaining([{ label: "Printed currency", value: options.dollar ? "$" : "not supplied" }, { label: "Applied currency", value: basis }]));
  const before = await snapshot(), tax = field(f.cards);
  const done = await interactWithPurchasingReview(f.owner, permissions, { ...fieldIdentity(tax), action: "tax", amount: "0.00" });
  onlyChanged(before, await snapshot(), interactionWrites); noCurrencyQuestion(done.cards);
  expect((await readState(f)).review).not.toBeNull();
  expect(await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.attachmentId))).toHaveLength(0);
});

test.each(["EUR", "CAD"])("explicit printed %s conflicts cannot be rewritten as tenant USD", async printed => {
  const f = await fixture({ printed }), saved = await readState(f);
  expect(saved.source.currency).toBe(printed); expect(saved.effective.currency).toBe(printed); expect(saved.review).toBeNull();
  expect(f.cards.some(c => c.kind === "action_proposal")).toBe(false);
  expect(saved.blockers.join(" ")).toMatch(/currency|USD|foreign/i);
  expect(saved.currency).toMatchObject({ printed, tenant: "USD", basis: "Not applied" });
});

test.each([["CAD", "\nTotal CAD $32.00\n"], ["€", "\nTotal €32.00\n"]])("foreign %s explicitly present in the actual original remains blocked even when transcription omits currency", async (printed, sourceSuffix) => {
  const f = await fixture({ sourceSuffix }), saved = await readState(f);
  expect(saved.source.currency).toBeNull(); expect(saved.effective.currency).toBeNull();
  expect(saved.currency).toMatchObject({ tenant: "USD", printed, basis: "Not applied" });
  expect(saved.review).toBeNull(); expect(f.cards.some(c => c.kind === "action_proposal")).toBe(false);
});

test("USD printed in the original is distinguished from an organization default without rewriting the transcription", async () => {
  const f = await fixture({ sourceSuffix: "\nTotal USD 32.00\n" }), saved = await readState(f);
  expect(saved.source.currency).toBeNull(); expect(saved.effective.currency).toBeNull();
  expect(saved.currency).toMatchObject({ tenant: "USD", printed: "USD", basis: "USD (printed on document)" });
  expect(rows(f.cards)).toEqual(expect.arrayContaining([{ label: "Printed currency", value: "USD" }, { label: "Applied currency", value: "USD (printed on document)" }]));
  noCurrencyQuestion(f.cards); expect(saved.review).not.toBeNull();
});

test("a foreign currency substring inside a catalog SKU is not misrepresented as printed monetary currency", async () => {
  const f = await fixture({ sourceSuffix: "\nCatalog SKU-CAD-123 supplier reference\n" }), saved = await readState(f);
  expect(saved.source.currency).toBeNull(); expect(saved.effective.currency).toBeNull();
  expect(saved.currency).toMatchObject({ tenant: "USD", printed: null, basis: "USD (organization default)" });
  noCurrencyQuestion(f.cards);
});

test.each(["EUR", "not_currency"])("unsupported tenant currency %s cannot silently become the USD fallback", async configured => {
  const f = await fixture({ configured }), saved = await readState(f);
  expect(saved.source.currency).toBeNull(); expect(saved.effective.currency).toBeNull(); expect(saved.review).toBeNull();
  expect(f.cards.some(c => c.kind === "action_proposal")).toBe(false);
});

test("page and truncated-history resume retain the same tenant USD basis; only protected GO creates a draft, and replay is inert", async () => {
  const f = await fixture(), initial = await readState(f);
  for (let i = 0; i < 20; i++) {
    const turnId = randomUUID();
    await db.insert(schema.aiTurns).values({ id: turnId, orgId: f.org, conversationId: f.owner.conversationId, userId: actor, correlationId: randomUUID(), status: "responded" });
    await db.insert(schema.aiMessages).values({ orgId: f.org, conversationId: f.owner.conversationId, turnId, actorUserId: actor, role: "assistant", sequence: i + 3, content: `Synthetic unrelated navigation ${i}`, structuredCards: [] });
  }
  const history = await db.select().from(schema.aiMessages).where(eq(schema.aiMessages.conversationId, f.owner.conversationId)).orderBy(desc(schema.aiMessages.sequence)).limit(3);
  expect(JSON.stringify(history)).not.toContain(f.attachmentId);
  const before = await snapshot(), source = await recoverPurchasingSource(f.owner);
  expect(source?.original).toEqual(initial.original);
  const active = activeDocumentContext(history.slice().reverse(), [], source!.original.attachmentId);
  const resumed = await createVendorPurchasingBinding({ attachmentIds: active.activeAttachmentIds }).execute({ arguments: { mode: "resume_review" }, context: f.context("Create PO", "/dashboard") });
  expect(resumed.status).toBe("succeeded"); expect(await snapshot()).toEqual(before);
  expect(await readState(f)).toEqual(initial); noCurrencyQuestion(resumed.presentation?.cards ?? []);
  const p = await planFor(f, resumed.presentation?.cards), beforeGo = await snapshot();
  expect((await p.service.confirmAndExecute(f.scope(), p.confirmation)).result?.status).toBe("succeeded");
  onlyChanged(beforeGo, await snapshot(), [...aiWrites, "purchase_orders", "purchase_order_line_items", "purchase_order_vendor_documents", "global_variables", "audit_logs"]);
  const [document] = await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.attachmentId));
  expect(document.originalBytes).toEqual(f.bytes); expect(document.sha256).toBe(f.sha256);
  const applied = await snapshot(); expect((await planner().confirmAndExecute(f.scope(), p.confirmation)).result?.status).toBe("succeeded"); expect(await snapshot()).toEqual(applied);
});

test("own tenant currency changed after review invalidates GO before any purchasing or inventory write", async () => {
  const f = await fixture(), p = await planFor(f);
  await setCurrency(f.org, "EUR"); const before = await snapshot();
  await expect(p.service.confirmAndExecute(f.scope(), p.confirmation)).rejects.toMatchObject({ code: "PLAN_STALE" });
  onlyChanged(before, await snapshot(), aiWrites);
  expect(await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.attachmentId))).toHaveLength(0);
});

test("tenant currency changed during real GO after preflight is rejected by the native transaction", async () => {
  const f = await fixture(), p = await planFor(f), blocker = await pool.connect();
  let pending: ReturnType<typeof p.service.confirmAndExecute> | undefined;
  try {
    await blocker.query("BEGIN"); const pid = (await blocker.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    await blocker.query("SELECT user_id FROM user_organizations WHERE organization_id=$1 AND user_id=$2 FOR UPDATE", [f.org, actor]);
    pending = p.service.confirmAndExecute(f.scope(), p.confirmation);
    let blocked = false; const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      blocked = (await pool.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1::int=ANY(pg_blocking_pids(pid))) AS blocked", [pid])).rows[0].blocked;
      if (blocked) break; await delay(25);
    }
    expect(blocked).toBe(true); await setCurrency(f.org, "EUR");
    const before = await snapshot(); await blocker.query("COMMIT");
    expect((await pending).result?.status).toBe("failed");
    onlyChanged(before, await snapshot(), aiWrites);
    expect(await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.attachmentId))).toHaveLength(0);
  } finally { await blocker.query("ROLLBACK"); blocker.release(); await pending?.catch(() => undefined); }
});

test("changing an unrelated synthetic tenant cannot replace or invalidate this tenant's USD default", async () => {
  const f = await fixture(), p = await planFor(f);
  await setCurrency(foreignOrg, "CAD"); const before = await snapshot();
  expect((await p.service.confirmAndExecute(f.scope(), p.confirmation)).result?.status).toBe("succeeded");
  onlyChanged(before, await snapshot(), [...aiWrites, "purchase_orders", "purchase_order_line_items", "purchase_order_vendor_documents", "global_variables", "audit_logs"]);
  expect((await db.select().from(schema.organizations).where(eq(schema.organizations.id, f.org)))[0].settings?.currency).toBe("USD");
});

test("missing organization cannot masquerade as a verified tenant using application USD", async () => {
  const before = await snapshot(), currency = purchasingCatalog.currency;
  expect(currency).toBeDefined(); if (!currency) throw new Error("Canonical tenant currency lookup unavailable");
  await expect(currency(randomUUID())).rejects.toThrow(); expect(await snapshot()).toEqual(before);
});

test("all default and currency-decision paths leave stock, receiving, production and billing unchanged", async () => {
  expect((await db.select().from(schema.materials)).every(m => m.stockQuantity === "37.000000")).toBe(true);
  expect((await pool.query("SELECT count(*)::int AS n FROM purchase_order_line_items WHERE quantity_received<>0")).rows[0].n).toBe(0);
  for (const table of ["inventory_adjustments", "inventory_reservations", "production_jobs", "shipments", "orders", "invoices"]) if ((await pool.query("SELECT to_regclass($1) AS name", [`public.${table}`])).rows[0].name) expect((await pool.query(`SELECT count(*)::int AS n FROM public.${table}`)).rows[0].n).toBe(0);
});
