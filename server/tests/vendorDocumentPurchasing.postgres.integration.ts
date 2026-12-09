import { afterAll, beforeAll, expect, test } from "@jest/globals";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import * as schema from "@shared/schema";
import { db, pool } from "../db";
import { registerProcurementRoutes } from "../routes/procurement.routes";
import { applyVendorDocument, readVendorDocumentIdentity } from "../services/purchasing/vendorDocumentService";
import { purchasingCatalog } from "./helpers/historicalPurchasingStore";
import { resolvePurchasingReview, type Evidence } from "../services/assistant/vendorPurchasingPreparation";
import { createVendorPurchasingBinding, runPurchasingReview } from "./helpers/historicalPurchasingReview";
import { readPurchasingState } from "./helpers/historicalPurchasingStore";
import { createPurchasingExecutionCommand } from "../services/assistant/execution/purchasingCommands";
import { ExecutionPlanningService } from "../services/assistant/execution/executionPlanningService";
import type { ExecutionActorScope } from "../services/assistant/execution/types";
import { DrizzleAssistantExecutionRepository } from "../storage/assistantExecution.repo";
import { assistantContextEnvelopeSchema } from "@shared/assistantContracts";

// Real PostgreSQL/canonical purchasing, synthetic documents and HTTP identity.
// No providers, mail dispatch, receiving, inventory mutation or production work.
const org = randomUUID(), foreignOrg = randomUUID(), actor = randomUUID(), employee = randomUUID();
const vendorA = randomUUID(), vendorB = randomUUID(), foreignVendor = randomUUID();
const stockA = randomUUID(), stockB = randomUUID();
const providerId = randomUUID();
let storageRoot: string;
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
function original(text = `Synthetic original ${randomUUID()}`) {
  const bytes = Buffer.from(text);
  return { attachmentId: randomUUID(), sha256: sha(bytes), fileName: "synthetic-vendor-invoice.txt", mimeType: "text/plain", bytes };
}
function draft(vendorId = vendorA, materialId = stockA) {
  return { vendorId, issueDate: new Date("2026-12-01T00:00:00.000Z"), shippingTotal: "7.00", taxTotal: "3.25",
    lineItems: [{ materialId, description: "Synthetic two purchase packs", vendorSku: "SKU-A", quantityOrdered: "2", unitCost: "12.50" }] };
}
function native(organizationId = org, userId = actor) {
  const api = express(); api.use(express.json());
  const authenticate: express.RequestHandler = (req, _res, next) => { Object.assign(req, { user: { id: userId, accountType: "STAFF" } }); next(); };
  const tenant: express.RequestHandler = (req, _res, next) => { Object.assign(req, { organizationId, orgRole:userId === actor ? 'owner' : 'member' }); next(); };
  const owner: express.RequestHandler = async (_req, res, next) => {
    const [membership] = await db.select().from(schema.userOrganizations).where(and(eq(schema.userOrganizations.organizationId, organizationId), eq(schema.userOrganizations.userId, userId)));
    if (membership && ["admin", "owner"].includes(membership.role)) { Object.assign(_req,{orgRole:membership.role}); next(); } else res.sendStatus(403);
  };
  registerProcurementRoutes(api, { isAuthenticated: authenticate, tenantContext: tenant, isAdminOrOwner: owner });
  return request(api);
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
async function readPo(id: string) {
  const response = await native().get(`/api/purchase-orders/${id}`);
  expect(response.status).toBe(200); return response.body.data;
}
function economics(po: Record<string, unknown>) {
  const { vendorId, status, subtotal, shippingTotal, taxTotal, grandTotal, landedCostAllocation } = po;
  const lines = po.lineItems as Array<Record<string, unknown>>;
  return { vendorId, status, subtotal, shippingTotal, taxTotal, grandTotal, landedCostAllocation,
    lines: lines.map(({ materialId, description, vendorSku, quantityOrdered, quantityReceived, unitCost, lineTotal, inventoryUnitsPerPurchaseUnit }) =>
      ({ materialId, description, vendorSku, quantityOrdered, quantityReceived, unitCost, lineTotal, inventoryUnitsPerPurchaseUnit })) };
}
beforeAll(async () => {
  const identity = (await pool.query("SELECT current_database() AS name,host(inet_server_addr()) AS host,inet_server_port() AS port")).rows[0];
  expect(identity).toEqual({ name: "printershero_vendor_purchasing_test", host: "127.0.0.1", port: 55636 });
  storageRoot = await mkdtemp("C:\\Users\\dale9\\AppData\\Local\\Temp\\kilo\\vendor-purchasing-files-");
  process.env.FILE_STORAGE_ROOT = storageRoot;
  await db.insert(schema.organizations).values([{ id: org, name: "Synthetic purchasing QA", slug: org }, { id: foreignOrg, name: "Synthetic foreign QA", slug: foreignOrg }]);
  await db.insert(schema.users).values([{ id: actor, role: "admin", accountType: "INTERNAL_USER" }, { id: employee, role: "employee", accountType: "INTERNAL_USER" }]);
  await db.insert(schema.userOrganizations).values([{ organizationId: org, userId: actor, role: "owner" }, { organizationId: org, userId: employee, role: "member" }, { organizationId: foreignOrg, userId: actor, role: "owner" }]);
  await db.insert(schema.vendors).values([{ id: vendorA, organizationId: org, name: "Synthetic Alpha Supply" }, { id: vendorB, organizationId: org, name: "Synthetic Beta Supply" }, { id: foreignVendor, organizationId: foreignOrg, name: "Synthetic Foreign Supply" }]);
  await db.insert(schema.materials).values([
    { id: stockA, organizationId: org, name: "Alpha stock", sku: "LOCAL-A", vendorSku: "SKU-A", preferredVendorId: vendorA, type: "sheet", inventoryUnit:"sheet", costPerUnit: "1.25", vendorCostUnit: "pack", inventoryUnitsPerPurchaseUnit: "10", stockQuantity: "37" },
    { id: stockB, organizationId: org, name: "Beta stock", sku: "LOCAL-B", vendorSku: "SKU-B", preferredVendorId: vendorB, type: "sheet", inventoryUnit:"sheet", costPerUnit: "2.50", vendorCostUnit: "pack", inventoryUnitsPerPurchaseUnit: "5", stockQuantity: "19" },
  ]);
  await db.insert(schema.storageProviderConfigs).values({ id: providerId, organizationId: org, providerType: "local_filesystem", role: "canonical", displayName: "Synthetic isolated fixture originals", status: "validated", configJson: {} });
});
afterAll(async () => {
  await pool.end();
  if (storageRoot) { await rm(storageRoot, { recursive: true, force: true }); await expect(access(storageRoot)).rejects.toThrow(); }
  delete process.env.FILE_STORAGE_ROOT;
});

const permissions = ["assistant.internal_staff", "assistant.purchasing.attach_vendor_document", "assistant.purchasing.create_draft_from_vendor_document"];
const executionScope = (): ExecutionActorScope => ({ organizationId: org, userId: actor, organizationRole: "owner", authorityStatus: "resolved", permissions, environment: "test" });
function planner() {
  const commands = (["purchasing.attach_vendor_document", "purchasing.create_draft_from_vendor_document"] as const).map(name => createPurchasingExecutionCommand(name));
  return new ExecutionPlanningService(new DrizzleAssistantExecutionRepository(), { get: name => commands.find(c => c.name === name), list: () => commands }, { allowProductionExecution: true });
}
async function attachedReview(evidence: Evidence, file?: { bytes: Buffer; fileName: string; mimeType: string }) {
  const printed=[evidence.documentTitle,evidence.vendorName,evidence.invoiceRef,evidence.poNumber,evidence.documentDate,evidence.currency,...evidence.lines.map(l=>l.excerpt),...(['subtotal','tax','freight','total'] as const).filter(k=>evidence[k]!==null).map(k=>`${k}: ${evidence[k]}`),...evidence.otherCharges.map(c=>`${c.description}: ${c.amount}`)].filter(Boolean).join('\n');
  const conversationId = randomUUID(), generated = original(printed), source = file ? { ...generated, ...file, sha256: sha(file.bytes) } : generated, fileId = randomUUID();
  await writeFile(path.join(storageRoot, source.attachmentId + ".txt"), source.bytes);
  await db.insert(schema.aiConversations).values({ id: conversationId, orgId: org, userId: actor, title: "Synthetic vendor review" });
  const messageId = randomUUID();
  await db.insert(schema.aiMessages).values({id:messageId,orgId:org,conversationId,actorUserId:actor,role:'user',sequence:0,content:'Review this original.'});
  await db.insert(schema.fileRecords).values({ id: fileId, organizationId: org, originalFilename: source.fileName, mimeType: source.mimeType, sizeBytes: source.bytes.length, checksum:source.sha256, lifecycleState: "stored_hot", createdByUserId: actor });
  await db.insert(schema.storagePlacements).values({ fileRecordId: fileId, providerConfigId: providerId, localPathRef: source.attachmentId + ".txt", sizeBytes: source.bytes.length });
  await db.insert(schema.aiMessageAttachments).values({ id: source.attachmentId, orgId: org, conversationId, messageId, uploadedByUserId: actor, fileRecordId: fileId, originalFilename: source.fileName, mimeType: source.mimeType, sizeBytes: source.bytes.length });
  const context = assistantContextEnvelopeSchema.parse({ contextVersion: "v1", route: "/purchase-orders", pageTitle: "Purchase orders", unsavedChanges: false, capturedAt: new Date().toISOString() });
  const trusted = { scope: { organizationId: org, userId: actor }, actor: { userId: actor, email: null, organizationRole: "owner" }, correlationId: randomUUID(), conversationId, permissions, context, goal: "Review this vendor document and prepare native purchasing for my confirmation." };
  const binding = createVendorPurchasingBinding({ attachmentIds: [source.attachmentId] });
  const execute = (args: Record<string, unknown>, goal = trusted.goal, pendingSubject?: string) => binding.execute({ arguments: {...(args.mode==='correct' && {staffQuote:goal}),...args}, context: { ...trusted, goal, ...(pendingSubject ? { task: { id: randomUUID(), domain: "vendor_purchasing", canonicalProductIntentProposalId: null, entityReferences: [], missingInformation: [pendingSubject] } } : {}) } });
  return { conversationId, source, context, trusted, execute };
}
function cleanEvidence(vendorName = "Synthetic Alpha Supply", vendorSku = "SKU-A"): Evidence {
  const description = vendorSku === "SKU-A" ? "Alpha stock" : "Beta stock";
  return { vendorName, invoiceRef: "QA-" + randomUUID(), documentDate: "2026-12-01", poNumber: null, currency: "USD", subtotal: "25.00", tax: "3.25", freight: "7.00", total: "35.25", documentTitle: "Invoice", otherCharges: [],
    lines: [{ description, vendorSku, quantity: "2", unit: "pack", unitCost: "12.50", lineTotal: "25.00", excerpt: `2 pack ${description} ${vendorSku} 12.50 25.00` }] };
}
async function chooseDraft(f:Awaited<ReturnType<typeof attachedReview>>,version:number) {
  const proposal=await f.execute({mode:'correct',expectedVersion:version,changes:{target:'draft'}},'Prepare a draft for review.');
  const saved=await readPurchasingState({...f.trusted.scope,conversationId:f.conversationId});
  if (proposal.status!=='succeeded' || saved?.state.fieldPrompt?.field!=='separate') return proposal;
  return runPurchasingReview({attachmentIds:[f.source.attachmentId]}, {}, {mode:'resume_review'}, f.trusted, {input:{action:'separate',reviewId:saved.id,expectedVersion:saved.state.version,sourceAttachmentId:f.source.attachmentId},choices:async()=>[]});
}
async function preparedPlan(evidence = cleanEvidence()) {
  const f = await attachedReview(evidence);
  const extracted = await f.execute({ mode: "extract", attachmentId: f.source.attachmentId, evidence });
  expect(extracted.status).toBe("succeeded");
  const pending = await readPurchasingState({ ...f.trusted.scope, conversationId: f.conversationId });
  const response = await chooseDraft(f,pending!.state.version);
  expect(response.status).toBe("succeeded");
  const card = response.presentation?.cards?.find(c => c.kind === "action_proposal");
  if (!card || card.kind !== "action_proposal" || !card.plan) throw new Error(`No executable purchasing review: ${JSON.stringify(response)}`);
  const args = { conversationId: f.conversationId, proposalId: card.plan.proposalId, proposalFingerprint: card.plan.proposalFingerprint, vendorId: card.plan.vendorId,
    ...(card.plan.purchaseOrderId ? { purchaseOrderId: card.plan.purchaseOrderId } : {}) };
  const service = planner();
  const plan = await service.createPlan(executionScope(), { conversationId: f.conversationId, commandName: String(card.plan.action), arguments: args, context: f.context });
  const issued = await service.issueConfirmation(executionScope(), plan.id, plan.version);
  const confirmation = { planId: plan.id, expectedVersion: issued.plan.version, token: issued.token, context: f.context };
  return { ...f, service, plan, confirmation, card };
}

test('GO holds both source locks through commit; staged alone is inert, submitted replacement fences stale saves and GO', async () => {
  const {lockVendorPurchasingProposal,selectPurchasingSource,savePurchasingState,publishPurchasingSource} = await import('./helpers/historicalPurchasingStore');
  const f = await preparedPlan(), scope = {...f.trusted.scope, conversationId:f.conversationId};
  const old = (await readPurchasingState(scope))!, replacement = randomUUID();
  await db.insert(schema.aiMessageAttachments).values({id:replacement,orgId:org,conversationId:f.conversationId,uploadedByUserId:actor,fileRecordId:old.state.original.fileRecordId,originalFilename:f.source.fileName,mimeType:f.source.mimeType,sizeBytes:f.source.bytes.length});
  await db.transaction(async tx => {
    await lockVendorPurchasingProposal(tx,scope,old.id,old.state.fingerprint);
    // Separate connection, nonblocking probe, no sleeps or scheduler assumptions.
    const {rows} = await pool.query('select pg_try_advisory_xact_lock(hashtext($1)) as publication, pg_try_advisory_xact_lock(hashtext($2)) as submission',[scope.conversationId,'vendor_purchasing:'+scope.conversationId]);
    expect(rows[0]).toEqual({publication:false,submission:false});
  });
  await selectPurchasingSource(scope,[replacement]); // intentionally never extract or publish it
  expect(await readPurchasingState(scope)).toBeNull();
  await expect(savePurchasingState(scope,old.state.version,old.state)).rejects.toThrow();
  await expect(savePurchasingState(scope,0,old.state)).rejects.toThrow();
  await expect(db.transaction(tx=>publishPurchasingSource(tx,scope,[old.state.original.attachmentId]))).rejects.toThrow();
  await expect(db.transaction(tx=>lockVendorPurchasingProposal(tx,scope,old.id,old.state.fingerprint))).rejects.toThrow();
  expect(await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId,f.source.attachmentId))).toHaveLength(0);
});

test("new document draft has native staff PO economics, preserved units and immutable original; no receiving", async () => {
  const source = original(), input = draft();
  const staff = await native().post("/api/purchase-orders/workflow").send(input);
  expect(staff.status).toBe(200);
  const before = await snapshot();
  const applied = await applyVendorDocument({ organizationId: org, userId: actor, vendorId: vendorA, separateDraftConfirmed: true, invoiceRef: randomUUID(), original: source, target: { kind: "draft", data: input } });
  expect(applied.outcome).toBe("created");
  const po = await readPo(applied.purchaseOrderId);
  expect(economics(po)).toEqual(economics(staff.body.data));
  expect(po).toMatchObject({ status: "draft", subtotal: "25.00", grandTotal: "35.25", lineItems: [{ quantityReceived: "0.00", inventoryUnitsPerPurchaseUnit: "10.000000" }] });
  const documents = await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.purchaseOrderId, applied.purchaseOrderId));
  expect(documents).toHaveLength(1);
  expect(documents[0]).toMatchObject({ sha256: source.sha256, originalBytes: source.bytes, attachmentId: source.attachmentId, createdByUserId: actor });
  onlyChanged(before, await snapshot(), ["purchase_orders", "purchase_order_line_items", "purchase_order_vendor_documents", "audit_logs", "global_variables"]);
});

test("association preserves existing native PO agreement and original supplier evidence", async () => {
  const staff = await native().post("/api/purchase-orders/workflow").send(draft(vendorB, stockB));
  expect(staff.status).toBe(200);
  const before = await readPo(staff.body.data.id), source = original();
  const result = await applyVendorDocument({ organizationId: org, userId: actor, vendorId: vendorB, invoiceRef: randomUUID(), original: source, target: { kind: "existing", purchaseOrderId: before.id, expectedVersion: before.version } });
  expect(result).toMatchObject({ outcome: "associated", purchaseOrderId: before.id });
  const after = await readPo(before.id);
  expect(economics(after)).toEqual(economics(before));
});

test("normal staff multipart upload links the original on the native PO, scoped list/download never exposes foreign evidence", async () => {
  const source = original(), invoiceRef = randomUUID();
  const [stock] = await db.select().from(schema.materials).where(eq(schema.materials.id, stockA));
  await native().post('/api/purchase-orders/workflow').send(draft()).expect(200);
  const review = { vendorId: vendorA, invoiceRef, documentType: "final", documentDate: "2026-12-01",
    reviewedMaterials: [{ id: stockA, conversion: stock.inventoryUnitsPerPurchaseUnit, minimum: stock.minimumPurchaseQuantity, purchaseUnit: stock.vendorCostUnit, inventoryUnit: stock.inventoryUnit, preferredVendorId: stock.preferredVendorId }], target: { kind: "draft", data: draft() } };
  const response = await native().post("/api/purchase-orders/vendor-documents/separate").set('x-purchase-confirmation','CREATE SEPARATE DRAFT').field("review", JSON.stringify(review)).attach("file", source.bytes, { filename: source.fileName, contentType: source.mimeType });
  expect({ status: response.status, error: response.body.error }).toEqual({ status: 200, error: undefined });
  const { purchaseOrderId, documentId } = response.body.data;
  const list = await native().get(`/api/purchase-orders/${purchaseOrderId}/vendor-documents`);
  expect(list.status).toBe(200); expect(list.body.data).toEqual([expect.objectContaining({ documentId, invoiceRef, fileName: source.fileName })]);
  expect(JSON.stringify(list.body)).not.toContain("originalBytes");
  const download = await native().get(`/api/purchase-orders/${purchaseOrderId}/vendor-documents/${documentId}/original`);
  expect(download.status).toBe(200); expect(download.body).toEqual(source.bytes);
  expect(download.headers["cache-control"]).toBe("private, no-store"); expect(download.headers["x-content-type-options"]).toBe("nosniff");
  expect((await native(foreignOrg).get(`/api/purchase-orders/${purchaseOrderId}/vendor-documents/${documentId}/original`)).status).toBe(404);
  expect((await native(org, employee).get(`/api/purchase-orders/${purchaseOrderId}/vendor-documents/${documentId}/original`)).status).toBe(403);
  expect((await native().get(`/api/purchase-orders/${randomUUID()}/vendor-documents/${documentId}/original`)).status).toBe(404);
  const duplicate = await native().post("/api/purchase-orders/vendor-documents").field("review", JSON.stringify(review)).attach("file", source.bytes, { filename: source.fileName, contentType: source.mimeType });
  expect(duplicate.status).toBe(200); expect(duplicate.body.data).toMatchObject({ outcome: "duplicate", purchaseOrderId, documentId });
});

test("two vendors: checkout is not assumed final; invoice unmatched SKU and unknown shipping/tax block then resolve without writes", async () => {
  const base: Evidence = { vendorName: "Synthetic Alpha Supply", invoiceRef: "CHECKOUT-42", documentDate: "2026-12-01", poNumber: null, currency: "USD", subtotal: "25.00", tax: null, freight: null, total: null, documentTitle: "Checkout", otherCharges: [],
    lines: [{ description: "Alpha stock", vendorSku: "UNMATCHED-SKU", quantity: "2", unit: "pack", unitCost: "12.50", lineTotal: "25.00", excerpt: "2 pack Alpha stock UNMATCHED-SKU 12.50 25.00" }] };
  const before = await snapshot();
  const blocked = await resolvePurchasingReview(org, base, { materials: {} }, purchasingCatalog);
  expect(blocked.target).toBeNull(); expect(blocked.kind).toBe("estimate"); expect(blocked.blockers.join(" ")).toMatch(/material/); expect(blocked.blockers.join(" ")).toMatch(/tax|freight/);
  const separateFrom = (await purchasingCatalog.similarOrders!(org, vendorA, [stockA], "35.25")).map(po => po.poNumber).sort();
  const resolved = await resolvePurchasingReview(org, { ...base, tax: "3.25", freight: "7.00", total: "35.25" }, { kind: "estimate", target: "draft", separateFrom, materials: { 0: stockA } }, purchasingCatalog);
  expect(resolved.blockers).toEqual([]); expect(resolved.target?.kind).toBe("draft");
  const separateBeta = (await purchasingCatalog.similarOrders!(org, vendorB, [stockB], "30.00")).map(po => po.poNumber).sort();
  const invoice = await resolvePurchasingReview(org, { ...base, vendorName: "Synthetic Beta Supply", documentTitle: "Invoice", invoiceRef: "INVOICE-42", tax: "0.00", freight: "5.00", total: "30.00", lines: [{ ...base.lines[0], description: "Beta stock", vendorSku: "SKU-B" }] }, { target: "draft", separateFrom: separateBeta, materials: {} }, purchasingCatalog);
  expect(invoice.blockers).toEqual([]); expect(invoice.vendor?.id).toBe(vendorB);
  expect(await snapshot()).toEqual(before);
});

test("same original and vendor reference replay once; conflicting references/bytes reject atomically", async () => {
  const source = original(), invoiceRef = `DUP-${randomUUID()}`;
  const input = { organizationId: org, userId: actor, vendorId: vendorA, separateDraftConfirmed: true, invoiceRef, original: source, target: { kind: "draft" as const, data: draft() } };
  const first = await applyVendorDocument(input), before = await snapshot();
  expect(await applyVendorDocument(input)).toEqual({ ...first, outcome: "duplicate" });
  expect(await readVendorDocumentIdentity({ organizationId: org, vendorId: vendorA, invoiceRef: invoiceRef.toLowerCase(), sha256: source.sha256, attachmentId: source.attachmentId })).toMatchObject({ status: "duplicate", purchaseOrderId: first.purchaseOrderId });
  await expect(applyVendorDocument({ ...input, original: original() })).rejects.toMatchObject({ code: "VENDOR_DOCUMENT_CONFLICT" });
  await expect(applyVendorDocument({ ...input, invoiceRef: randomUUID() })).rejects.toMatchObject({ code: "VENDOR_DOCUMENT_CONFLICT" });
  await expect(applyVendorDocument({ ...input, original: { ...source, bytes: Buffer.from("Tampered original") } })).rejects.toMatchObject({ code: "VENDOR_DOCUMENT_CONFLICT" });
  expect(await snapshot()).toEqual(before);
});

test("concurrent documents with distinct upload IDs but identical bytes produce one native PO and original", async () => {
  const source = original(), invoiceRef = randomUUID(), before = await db.select().from(schema.purchaseOrders);
  const run = (attachmentId: string) => applyVendorDocument({ organizationId: org, userId: actor, vendorId: vendorA, separateDraftConfirmed: true, invoiceRef, original: { ...source, attachmentId }, target: { kind: "draft", data: draft() } });
  const results = await Promise.all([run(source.attachmentId), run(randomUUID())]);
  expect(results.map(r => r.outcome).sort()).toEqual(["created", "duplicate"]);
  expect(results[0].purchaseOrderId).toBe(results[1].purchaseOrderId);
  expect(await db.select().from(schema.purchaseOrders)).toHaveLength(before.length + 1);
  expect(await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.purchaseOrderId, results[0].purchaseOrderId))).toHaveLength(1);
});

test("native document insert failure rolls back draft, lines, numbering and native audit", async () => {
  const source = original(), before = await snapshot();
  await pool.query("CREATE FUNCTION qa_vendor_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Synthetic original insert failure'; END $$");
  await pool.query("CREATE TRIGGER qa_vendor_fail BEFORE INSERT ON purchase_order_vendor_documents FOR EACH ROW EXECUTE FUNCTION qa_vendor_fail()");
  try { await expect(applyVendorDocument({ organizationId: org, userId: actor, vendorId: vendorA, separateDraftConfirmed: true, invoiceRef: randomUUID(), original: source, target: { kind: "draft", data: draft() } })).rejects.toThrow("Synthetic original insert failure"); }
  finally { await pool.query("DROP TRIGGER qa_vendor_fail ON purchase_order_vendor_documents"); await pool.query("DROP FUNCTION qa_vendor_fail()"); }
  expect(await snapshot()).toEqual(before);
});

test("foreign PO/vendor and current native employee role cannot apply document or create draft", async () => {
  const po = await native().post("/api/purchase-orders/workflow").send(draft()); expect(po.status).toBe(200);
  const before = await snapshot();
  expect((await native(org, employee).post("/api/purchase-orders/workflow").send(draft())).status).toBe(403);
  for (const input of [
    { organizationId: org, userId: employee, vendorId: vendorA, target: { kind: "draft" as const, data: draft() } },
    { organizationId: foreignOrg, userId: actor, vendorId: vendorA, target: { kind: "existing" as const, purchaseOrderId: po.body.data.id, expectedVersion: po.body.data.version } },
    { organizationId: org, userId: actor, vendorId: foreignVendor, target: { kind: "draft" as const, data: draft(foreignVendor) } },
  ]) await expect(applyVendorDocument({ ...input, invoiceRef: randomUUID(), original: original() })).rejects.toThrow();
  expect(await snapshot()).toEqual(before);
});

test("real original extraction and durable review correction retain source and untouched fields, then protected GO executes once", async () => {
  const evidence = { ...cleanEvidence(), documentTitle: "Checkout",
    lines: [{ ...cleanEvidence().lines[0], vendorSku: "UNMATCHED-SKU", excerpt: "2 pack Alpha stock UNMATCHED-SKU 12.50 25.00" }] };
  const f = await attachedReview(evidence), before = await snapshot();
  const first = await f.execute({ mode: "extract", attachmentId: f.source.attachmentId, evidence });
  expect(first.status).toBe("succeeded"); expect(first.presentation?.cards?.some(c => c.kind === "action_proposal")).not.toBe(true);
  const scope = { ...f.trusted.scope, conversationId: f.conversationId };
  const pending = await readPurchasingState(scope); expect(pending?.state.review).toBeNull();
  onlyChanged(before, await snapshot(), ["ai_operator_tasks"]);
  expect((await chooseDraft(f,pending!.state.version)).status).toBe("succeeded");
  const selected = await readPurchasingState(scope);
  const changes={kind:'estimate',lines:[{index:0,changes:{},materialChoice:stockA}]};
  let corrected = await f.execute({ mode: "correct", expectedVersion: selected!.state.version, changes },'Treat this as an estimate and use Alpha stock for the first line.');
  expect(corrected.status).toBe("succeeded");
  const financiallyResolved = await readPurchasingState(scope);
  // Changed commercial facts require a new explicit choice against the current
  // duplicate candidates, rather than carrying an earlier approval forward.
  corrected = await chooseDraft(f,financiallyResolved!.state.version);
  const state = await readPurchasingState(scope);
  expect(state?.state.source).toEqual(evidence);
  expect(state?.state.effective.lines[0]).toEqual(evidence.lines[0]);
  expect(state?.state.effective).toMatchObject({ tax: "3.25", freight: "7.00", total: "35.25", invoiceRef: evidence.invoiceRef });
  const card = corrected.presentation?.cards?.find(c => c.kind === "action_proposal");
  if (!card || card.kind !== "action_proposal" || !card.plan) throw new Error(`Correction did not resolve purchasing: ${JSON.stringify(corrected)}`);
  const service = planner();
  const plan = await service.createPlan(executionScope(), { conversationId: f.conversationId, commandName: String(card.plan.action), arguments: { conversationId: f.conversationId, proposalId: card.plan.proposalId, proposalFingerprint: card.plan.proposalFingerprint, vendorId: card.plan.vendorId }, context: f.context });
  const issued = await service.issueConfirmation(executionScope(), plan.id, plan.version);
  const confirmation = { planId: plan.id, expectedVersion: issued.plan.version, token: issued.token, context: f.context };
  expect(await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.source.attachmentId))).toHaveLength(0);
  await expect(service.confirmAndExecute(executionScope(), { ...confirmation, token: "GO" })).rejects.toThrow();
  const done = await service.confirmAndExecute(executionScope(), confirmation);
  expect(done.plan.status).toBe("succeeded"); expect(done.result?.status).toBe("succeeded");
  const [saved] = await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.source.attachmentId));
  expect(saved.originalBytes).toEqual(f.source.bytes);
  expect(await readPo(saved.purchaseOrderId)).toMatchObject({ status: "draft", grandTotal: "35.25" });
  const after = await snapshot();
  expect((await planner().confirmAndExecute(executionScope(), confirmation)).result).toEqual(done.result);
  expect(await snapshot()).toEqual(after);
  const staleCorrection = await f.execute({ mode: "correct", expectedVersion: pending!.state.version, changes: { header: { freight: "9" } } });
  expect(staleCorrection.status).toBe("rejected");
});

test("final second-vendor invoice uses persisted native GO and duplicate reference never creates a second obligation", async () => {
  const evidence = cleanEvidence("Synthetic Beta Supply", "SKU-B"), f = await preparedPlan(evidence);
  const before = await snapshot();
  const done = await f.service.confirmAndExecute(executionScope(), f.confirmation);
  expect(done.plan.status).toBe("succeeded");
  const [record] = await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.source.attachmentId));
  expect(record.vendorId).toBe(vendorB); expect((await readPo(record.purchaseOrderId)).lineItems[0].materialId).toBe(stockB);
  onlyChanged(before, await snapshot(), ["purchase_orders", "purchase_order_line_items", "purchase_order_vendor_documents", "global_variables", "audit_logs", "ai_execution_plans", "ai_confirmations", "ai_execution_steps", "ai_idempotency_records", "ai_audit_events"]);
  const duplicate = await f.execute({ mode: "resume_review" });
  expect(duplicate.status).toBe("succeeded"); expect(duplicate.presentation?.cards?.some(c => c.kind === "action_proposal")).not.toBe(true);
  expect(await db.select().from(schema.purchaseOrderVendorDocuments).where(and(eq(schema.purchaseOrderVendorDocuments.vendorId, vendorB), eq(schema.purchaseOrderVendorDocuments.invoiceRef, evidence.invoiceRef!)))).toHaveLength(1);
});

test("existing-PO protected GO attaches unmatched invoice evidence without rewriting historical prices, units or obligations", async () => {
  const staff = await native().post("/api/purchase-orders/workflow").send(draft()); expect(staff.status).toBe(200);
  const historical = await readPo(staff.body.data.id);
  const evidence = { ...cleanEvidence(), poNumber: historical.poNumber, lines: [{ ...cleanEvidence().lines[0], description: "Unknown historic supplier item", vendorSku: "HISTORIC-UNMATCHED", excerpt: "2 pack Unknown historic supplier item HISTORIC-UNMATCHED 12.50 25.00" }] };
  const f = await attachedReview(evidence);
  await db.update(schema.materials).set({ inventoryUnitsPerPurchaseUnit: "20", costPerUnit: "9.99" }).where(eq(schema.materials.id, stockA));
  try {
    await f.execute({ mode: "extract", attachmentId: f.source.attachmentId, evidence });
    const pending = (await readPurchasingState({ ...f.trusted.scope, conversationId: f.conversationId }))!.state;
    expect((await f.execute({ mode: "correct", expectedVersion: pending.version, changes: { header: { poNumber: historical.poNumber } } },historical.poNumber)).status).toBe("succeeded");
    const referenced = (await readPurchasingState({ ...f.trusted.scope, conversationId: f.conversationId }))!.state;
    const response = await f.execute({ mode: "correct", expectedVersion: referenced.version, changes: { target: "existing" } }, "Use existing PO.");
    const card = response.presentation?.cards?.find(c => c.kind === "action_proposal");
    if (!card || card.kind !== "action_proposal" || !card.plan) throw new Error(`Existing native PO review failed: ${JSON.stringify(response)}`);
    expect(card.plan.action).toBe("purchasing.attach_vendor_document");
    const service = planner();
    const plan = await service.createPlan(executionScope(), { conversationId: f.conversationId, commandName: String(card.plan.action), arguments: { conversationId: f.conversationId, proposalId: card.plan.proposalId, proposalFingerprint: card.plan.proposalFingerprint, vendorId: card.plan.vendorId, purchaseOrderId: card.plan.purchaseOrderId }, context: f.context });
    const issued = await service.issueConfirmation(executionScope(), plan.id, plan.version), before = await snapshot();
    const done = await service.confirmAndExecute(executionScope(), { planId: plan.id, expectedVersion: issued.plan.version, token: issued.token, context: f.context });
    expect(done.result?.status).toBe("succeeded");
    expect(economics(await readPo(historical.id))).toEqual(economics(historical));
    onlyChanged(before, await snapshot(), ["purchase_order_vendor_documents", "ai_execution_plans", "ai_confirmations", "ai_execution_steps", "ai_idempotency_records", "ai_audit_events"]);
    const [saved] = await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.source.attachmentId));
    expect(saved.purchaseOrderId).toBe(historical.id); expect(saved.originalBytes).toEqual(f.source.bytes);
  } finally { await db.update(schema.materials).set({ inventoryUnitsPerPurchaseUnit: "10", costPerUnit: "1.25" }).where(eq(schema.materials.id, stockA)); }
});

test("protected GO current actor, tenant, grants and persisted membership reject after review", async () => {
  const f = await preparedPlan();
  await expect(f.service.confirmAndExecute({ ...executionScope(), userId: employee }, f.confirmation)).rejects.toThrow();
  await expect(f.service.confirmAndExecute({ ...executionScope(), organizationId: foreignOrg }, f.confirmation)).rejects.toThrow();
  await expect(f.service.confirmAndExecute({ ...executionScope(), permissions: [] }, f.confirmation)).rejects.toThrow();
  // Grant denial may terminalize/version the first plan. A fresh distinct review
  // isolates persisted-membership revocation from that earlier boundary.
  const current = await preparedPlan();
  await db.update(schema.userOrganizations).set({ role: "member" }).where(and(eq(schema.userOrganizations.organizationId, org), eq(schema.userOrganizations.userId, actor)));
  try {
    const before = await snapshot();
    const outcome = await current.service.confirmAndExecute(executionScope(), current.confirmation);
    expect(outcome.result?.status).not.toBe("succeeded");
    expect(await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, current.source.attachmentId))).toHaveLength(0);
    onlyChanged(before, await snapshot(), ["ai_execution_plans", "ai_confirmations", "ai_execution_steps", "ai_idempotency_records", "ai_audit_events"]);
  } finally { await db.update(schema.userOrganizations).set({ role: "owner" }).where(and(eq(schema.userOrganizations.organizationId, org), eq(schema.userOrganizations.userId, actor))); }
});

test("simultaneous protected GO and reconstructed replay create one persisted draft and original", async () => {
  const f = await preparedPlan();
  const outcomes = await Promise.allSettled([f.service.confirmAndExecute(executionScope(), f.confirmation), planner().confirmAndExecute(executionScope(), f.confirmation)]);
  expect(outcomes.some(o => o.status === "fulfilled" && o.value.result?.status === "succeeded")).toBe(true);
  expect(await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.source.attachmentId))).toHaveLength(1);
  const before = await snapshot();
  expect((await planner().confirmAndExecute(executionScope(), f.confirmation)).result?.status).toBe("succeeded");
  expect(await snapshot()).toEqual(before);
});

test("checkout without an invoice number remains an estimate and hashes prevent a duplicate PO", async () => {
  const evidence = { ...cleanEvidence(), documentTitle: "Checkout", invoiceRef: null }, f = await preparedPlan(evidence);
  const done = await f.service.confirmAndExecute(executionScope(), f.confirmation); expect(done.result?.status).toBe("succeeded");
  const [saved] = await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.source.attachmentId));
  expect(saved).toMatchObject({ invoiceRef: null, invoiceKey: null, documentType: "estimate", documentDate: "2026-12-01" });
  const before = await snapshot();
  expect(await readVendorDocumentIdentity({ organizationId: org, vendorId: vendorA, invoiceRef: null, sha256: f.source.sha256, attachmentId: randomUUID() })).toMatchObject({ status: "duplicate", purchaseOrderId: saved.purchaseOrderId });
  expect(await snapshot()).toEqual(before);
});

test("synthetic checkout PNG cannot silently trust model transcription; separate staff verification precedes native purchasing GO", async () => {
  const evidence = { ...cleanEvidence(), documentTitle: "Checkout", invoiceRef: null };
  const sharp = (await import("sharp")).default;
  const lines = ["Checkout", "Synthetic Alpha Supply", "2026-12-01 USD", "2 pack Alpha stock SKU-A 12.50 25.00", "Subtotal 25.00", "Tax 3.25", "Freight 7.00", "Total 35.25"];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="500"><rect width="100%" height="100%" fill="white"/>${lines.map((line, i) => `<text x="20" y="${40 + i * 50}" font-size="26">${line}</text>`).join("")}</svg>`;
  const png = await sharp(Buffer.from(svg)).png().toBuffer();
  const f = await attachedReview(evidence, { bytes: png, fileName: "synthetic-checkout.png", mimeType: "image/png" });
  const extracted = await f.execute({ mode: "extract", attachmentId: f.source.attachmentId, evidence });
  expect(extracted.status).toBe("succeeded"); expect(extracted.presentation?.cards?.some(c => c.kind === "action_proposal")).not.toBe(true);
  let state = await readPurchasingState({ ...f.trusted.scope, conversationId: f.conversationId });
  expect(state?.state.review).toBeNull(); expect(state?.state.blockers.join(" ")).toMatch(/complete|transcription|verified/i);
  const before = await snapshot();
  const selected = await chooseDraft(f,state!.state.version);
  expect(selected.status).toBe("succeeded");
  const subject = selected.pendingQuestion?.subject;
  if (!subject?.startsWith("vendor_purchasing.verify:")) throw new Error(`Expected an authoritative transcription question: ${JSON.stringify(selected)}`);
  const corrected = await f.execute({ mode: "resume_review" }, "Yes, it matches.", subject);
  onlyChanged(before, await snapshot(), ["ai_operator_tasks"]);
  const card = corrected.presentation?.cards?.find(c => c.kind === "action_proposal");
  if (!card || card.kind !== "action_proposal" || !card.plan) throw new Error(`Image checkout did not yield a verified review: ${JSON.stringify(corrected)}`);
  const service = planner();
  const plan = await service.createPlan(executionScope(), { conversationId: f.conversationId, commandName: String(card.plan.action), arguments: { conversationId: f.conversationId, proposalId: card.plan.proposalId, proposalFingerprint: card.plan.proposalFingerprint, vendorId: card.plan.vendorId }, context: f.context });
  const issued = await service.issueConfirmation(executionScope(), plan.id, plan.version);
  const done = await service.confirmAndExecute(executionScope(), { planId: plan.id, expectedVersion: issued.plan.version, token: issued.token, context: f.context });
  expect(done.result?.status).toBe("succeeded");
  const [saved] = await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.source.attachmentId));
  expect(saved.originalBytes).toEqual(png); expect(saved).toMatchObject({ mimeType: "image/png", documentType: "estimate", invoiceRef: null });
});

test.each(["review", "conversion", "inventory_unit", "removed_original", "changed_original"] as const)("protected GO rejects changed %s without creating a purchasing obligation", async changed => {
  const f = await preparedPlan();
  if (changed === "review") {
    const state = await readPurchasingState({ ...f.trusted.scope, conversationId: f.conversationId });
    const changes={header:{documentDate:'2026-12-02'}};
    expect((await f.execute({ mode: "correct", expectedVersion: state!.state.version, changes },'Please use December second as the document date.')).status).toBe("succeeded");
  } else if (changed === "conversion") await db.update(schema.materials).set({ inventoryUnitsPerPurchaseUnit: "20" }).where(eq(schema.materials.id, stockA));
  else if (changed === "inventory_unit") await db.update(schema.materials).set({ inventoryUnit:"square_foot" }).where(eq(schema.materials.id, stockA));
  else if (changed === "removed_original") await db.update(schema.aiMessageAttachments).set({ removedAt: new Date() }).where(eq(schema.aiMessageAttachments.id, f.source.attachmentId));
  else await writeFile(path.join(storageRoot, f.source.attachmentId + ".txt"), "Changed original after review");
  const before = await snapshot();
  try {
    await expect(f.service.confirmAndExecute(executionScope(), f.confirmation)).rejects.toMatchObject({ code: "PLAN_STALE" });
    onlyChanged(before, await snapshot(), ["ai_execution_plans", "ai_confirmations", "ai_execution_steps", "ai_idempotency_records", "ai_audit_events"]);
    expect(await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.source.attachmentId))).toHaveLength(0);
  } finally {
    if (changed === "conversion") await db.update(schema.materials).set({ inventoryUnitsPerPurchaseUnit: "10" }).where(eq(schema.materials.id, stockA));
    if (changed === "inventory_unit") await db.update(schema.materials).set({ inventoryUnit:"sheet" }).where(eq(schema.materials.id, stockA));
  }
});

test("native callback inside transaction can reject a superseded review before any PO, audit, numbering or original persists", async () => {
  const source = original(), before = await snapshot();
  const [stock] = await db.select().from(schema.materials).where(eq(schema.materials.id, stockA));
  let observedTransaction = false;
  await expect(applyVendorDocument({ organizationId: org, userId: actor, vendorId: vendorA, separateDraftConfirmed: true, invoiceRef: randomUUID(), original: source,
    reviewedMaterials: [{ id: stockA, conversion: stock.inventoryUnitsPerPurchaseUnit, minimum: stock.minimumPurchaseQuantity, purchaseUnit: stock.vendorCostUnit, inventoryUnit: stock.inventoryUnit, preferredVendorId: stock.preferredVendorId }], target: { kind: "draft", data: draft() } }, async tx => {
    observedTransaction = true;
    const state = await tx.execute<{ pid: number; isolation: string }>(sql`SELECT pg_backend_pid() as pid,current_setting('transaction_isolation') as isolation`);
    expect(state.rows[0].pid).toBeGreaterThan(0);
    throw new Error("Synthetic scoped review changed before write");
  })).rejects.toThrow("Synthetic scoped review changed before write");
  expect(observedTransaction).toBe(true); expect(await snapshot()).toEqual(before);
});

test("correction committed while real GO is blocked on a PG vendor lock invalidates the in-flight review atomically", async () => {
  const f = await preparedPlan(), blocker = await pool.connect();
  let pending: ReturnType<typeof f.service.confirmAndExecute> | undefined;
  try {
    await blocker.query("BEGIN");
    const blockerPid = (await blocker.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    await blocker.query("SELECT id FROM vendors WHERE id=$1 FOR UPDATE", [vendorA]);
    pending = f.service.confirmAndExecute(executionScope(), f.confirmation);
    // Observe PostgreSQL's actual lock dependency, not an assumed scheduling delay.
    const deadline = Date.now() + 5000;
    let blocked = false;
    while (Date.now() < deadline) {
      blocked = (await pool.query("SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))) AS blocked", [blockerPid])).rows[0].blocked;
      if (blocked) break;
      await delay(25);
    }
    expect(blocked).toBe(true);
    const state = await readPurchasingState({ ...f.trusted.scope, conversationId: f.conversationId });
    const changes={header:{documentDate:'2026-12-02'}};
    const correction = await f.execute({ mode: "correct", expectedVersion: state!.state.version, changes },'The document date should be December second.');
    expect(correction.status).toBe("succeeded");
    const before = await snapshot();
    await blocker.query("COMMIT");
    const outcome = await pending;
    expect(outcome.result?.status).toBe("failed");
    expect(await db.select().from(schema.purchaseOrderVendorDocuments).where(eq(schema.purchaseOrderVendorDocuments.attachmentId, f.source.attachmentId))).toHaveLength(0);
    onlyChanged(before, await snapshot(), ["ai_execution_plans", "ai_confirmations", "ai_execution_steps", "ai_idempotency_records", "ai_audit_events"]);
  } finally {
    await blocker.query("ROLLBACK"); blocker.release();
    await pending?.catch(() => undefined);
  }
});

test("purchasing-only acceptance leaves zero inventory movements, receipts, shipments, Jobs and billing writes", async () => {
  expect((await db.select().from(schema.materials).where(eq(schema.materials.id, stockA)))[0]).toMatchObject({ stockQuantity: "37.000000", costPerUnit: "1.2500", inventoryUnitsPerPurchaseUnit: "10.000000" });
  expect((await db.select().from(schema.materials).where(eq(schema.materials.id, stockB)))[0]).toMatchObject({ stockQuantity: "19.000000" });
  for (const table of ["inventory_adjustments", "inventory_reservations", "production_jobs", "shipments", "invoices", "payments", "orders", "purchase_order_receipts"]) {
    if ((await pool.query("SELECT to_regclass($1) AS name", [`public.${table}`])).rows[0].name) expect((await pool.query(`SELECT count(*)::int AS count FROM public.${table}`)).rows[0].count).toBe(0);
  }
  expect((await pool.query("SELECT count(*)::int AS count FROM purchase_order_line_items WHERE quantity_received <> 0")).rows[0].count).toBe(0);
  expect((await pool.query("SELECT count(*)::int AS count FROM purchase_orders WHERE po_number LIKE 'TEMP%'")).rows[0].count).toBe(0);
});
