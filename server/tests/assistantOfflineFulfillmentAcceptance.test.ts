import { expect, jest, test } from "@jest/globals";
import { z } from "zod";
import { createHash } from "node:crypto";
import type { PurchasingState } from "../services/assistant/vendorPurchasingBinding";
import { assistantContextEnvelopeSchema } from "@shared/assistantContracts";
import { createApplicationOperationTools } from "../services/assistant/applicationOperationTools";
import { createPhysicalReadinessTool } from "../services/assistant/physicalReadinessTool";
import { createProductionCompletionTool } from "../services/assistant/productionCompletionTool";
import { previewPhysicalReadinessAdjustment } from "../services/assistant/physicalReadinessAdjustment";
import type { OrderFulfillmentNativeReadDetail, readOrderFulfillmentReadiness } from "../services/assistant/orderFulfillmentReadinessRead";
import { createPhysicalReadinessExecutionCommand } from "../services/assistant/execution/physicalReadinessCommand";
import { ExecutionPlanningService } from "../services/assistant/execution/executionPlanningService";
import type { ExecutionPlanRecord, ExecutionPlanRepository } from "../services/assistant/execution/types";
import type { InvestigationRepository } from "../services/investigation/investigationService";
import { investigationSearchInputSchema, investigationRelatedInputSchema, type InvestigationResourceReference } from "@shared/investigationContracts";
import { readInputJsonSchema } from "../services/assistant/readToolDescriptor";

const reason = "the rack count was verified";
const goal = `Set line 2 ready to 7 because ${reason}`;
const orderId = "30000000-0000-4000-8000-000000000001", lineId = "line-blue";
const scope = { organizationId: "fixture-org", userId: "fixture-user", organizationRole: "employee", authorityStatus: "resolved" as const,
  permissions: ["assistant.internal_staff", "assistant.fulfillment.add_note", "assistant.production.update_job_status"], environment: "test" };
const page = assistantContextEnvelopeSchema.parse({ contextVersion: "v1", entityType: "order", entityId: orderId, route: `/fulfillment/orders/${orderId}`,
  displayedFulfillmentLineIds: ["line-red", lineId], pageTitle: "Fulfillment", capturedAt: new Date().toISOString(), unsavedChanges: false });
const context = { goal, scope: { organizationId: scope.organizationId, userId: scope.userId }, actor: { userId: scope.userId, email: null }, context: page,
  permissions: scope.permissions, conversationId: "offline", correlationId: "offline-turn" };

// Run with OFFLINE_FULFILLMENT_MODEL=1 against a private OLLAMA_NO_CLOUD=1 listener.
// No pull, auth, redirect, alternate destination or scripted answer on failure.
async function localDecision(messages: { role: string; content: string }[], signal: AbortSignal) {
  const model = "qwen2.5:7b-instruct-q4_K_M";
  const response = await fetch("http://127.0.0.1:19473/api/chat", { method: "POST", redirect: "error", signal,
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model, stream: false, format: "json", keep_alive: "2m",
      options: { temperature: 0, num_predict: 1024 }, messages }) });
  if (!response.ok) throw new Error(`Local inference failed: ${response.status} ${await response.text()}`);
  const output = await response.json();
  expect(output.model).toBe(model);
  expect(output.eval_count).toBeGreaterThan(0);
  return JSON.parse(output.message.content);
}

type Catalog = { name: string; description: string; inputSchema?: unknown }[];
type Observation = { status: string; warning?: string; result?: { data?: unknown }; presentation?: unknown };
async function runLocal<T extends Observation>(request: string, tools: Catalog, dispatch: (name: string, args: Record<string, unknown>) => Promise<T>, operations?: unknown) {
  const signal = AbortSignal.timeout(240_000);
  const messages = [
    { role: "system", content: 'Use the available tool contracts and their observations. Return one JSON object: {"toolName":string,"arguments":object}, {"answer":string} for a supported conclusion, or {"question":string} for missing user input. Discover unknown operation names rather than guessing. On invalid input inspect the contract and revise the call before asking the user for information already provided. After an empty lookup try an alternative supported lookup. Do not execute changes.' },
    { role: "user", content: JSON.stringify({ request, catalog: { tools, operations } }) },
  ];
  const observations: { name: string; result: T }[] = [];
  for (let step = 1; step <= 6; step++) {
    const decision = await localDecision(messages, signal);
    messages.push({ role: "assistant", content: JSON.stringify(decision) });
    if (typeof decision.answer === "string" || typeof decision.question === "string") {
      console.info("Local eval terminal", step, decision);
      return { observations, decision };
    }
    const { toolName, arguments: args } = z.object({ toolName: z.string(), arguments: z.record(z.unknown()) }).parse(decision);
    const result = tools.some(t => t.name === toolName) ? await dispatch(toolName, args) : { status: "rejected", warning: "Tool not in catalog" };
    console.info("Local eval", step, JSON.stringify(decision), result.status, result.warning ?? "");
    if ("presentation" in result && result.presentation) return { observations, decision, proposal: result as T };
    if (tools.some(t => t.name === toolName)) observations.push({ name: toolName, result: result as T });
    messages.push({ role: "user", content: JSON.stringify({ toolName, observation: result }) });
  }
  throw new Error("Local model exhausted six decisions without an answer or proposal");
}

async function acceptance(modelLed: boolean, inspected = false) {
  const read = jest.fn<typeof readOrderFulfillmentReadiness>().mockResolvedValue({ status: "available", operationAuthority: { canConfirmPhysicalReadiness: true },
    navigation: { fulfillment: page.route }, lines: [{ id: lineId, productName: "Blue sign", quantities: { readyWaitingQuantity: 3 } }] } as Awaited<ReturnType<typeof readOrderFulfillmentReadiness>>);
  const preview: typeof previewPhysicalReadinessAdjustment = (target, input) => previewPhysicalReadinessAdjustment(target, input, {
    verifyNativeReadAuthority: async () => scope, readDetail: async () => ({ orderId, status: "IN_PROGRESS", permissions: { canConfirmPhysicalReadiness: true },
      lineItems: [{ id: lineId, production: { readyWaitingQuantity: 3, productionCompleteQuantity: 0 } }] } as OrderFulfillmentNativeReadDetail),
  });
  const physical = createPhysicalReadinessTool(read, preview), production = createProductionCompletionTool(async () => { throw new Error("Unexpected production lookup"); });
  const tools = createApplicationOperationTools([physical, production]);
  const [, prepare] = tools;
  const explicit = { toolName: prepare.name, arguments: { operation: physical.action!.operation, arguments: { lineNumber: 2, quantity: 7, mode: "target", reason } } };
  const operations = inspected ? await Promise.all([physical, production].map(async t => {
    const observation = await tools[0].execute({ context, arguments: { operation: t.action!.operation } });
    return z.object({ name: z.string(), inputSchema: z.record(z.unknown()) }).parse(observation.result?.data);
  })) : undefined;
  const run = modelLed ? await runLocal(goal, tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })), (name, args) => tools.find(t => t.name === name)!.execute({ context, arguments: args }), operations) : null;
  const decision = run ? run.decision : explicit;
  expect(decision).toMatchObject({ toolName: "application.prepare_change", arguments: { operation: "fulfillment.adjust_physical_readiness" } });
  const result = run ? run.proposal! : await prepare.execute({ context, arguments: explicit.arguments });
  if (result.status !== "succeeded") throw new Error(`Rejected synthetic call ${JSON.stringify(decision)}: ${result.warning}`);
  expect(result).toMatchObject({ status: "succeeded", presentation: { cards: [{ kind: "action_proposal", summary: expect.stringContaining("No adjustment until GO") }] } });
  const { plan: card } = z.object({ plan: z.object({ action: z.string(), arguments: z.record(z.unknown()) }) }).parse(result.presentation!.cards[0]);
  expect(card.arguments).toMatchObject({ preview: { scope: { ...context.scope, orderId }, expectedReadyQuantity: 3, input: { orderLineItemId: lineId, quantityDelta: 4, reason } } });

  const forbidden = jest.fn(async () => { throw new Error("Beyond the GO handoff"); });
  const command = createPhysicalReadinessExecutionCommand({ preview, execute: forbidden });
  const plans = new Map<string, ExecutionPlanRecord>();
  const repository: ExecutionPlanRepository = {
    create: async p => { plans.set(p.id, p); return p; }, get: async (_, id) => plans.get(id) ?? null,
    update: async (p, version) => { if (plans.get(p.id)?.version !== version) return null; plans.set(p.id, p); return p; },
    recordAudit: async () => {}, createConfirmation: jest.fn(async () => {}), consumeConfirmation: forbidden,
    acquireIdempotency: forbidden, completeIdempotency: forbidden, recordSteps: forbidden,
  };
  const planner = new ExecutionPlanningService(repository, { get: name => name === command.name ? command : undefined, list: () => [command] });
  const plan = await planner.createPlan(scope, { conversationId: context.conversationId, commandName: card.action, arguments: card.arguments, context: page });
  const issued = await planner.issueConfirmation(scope, plan.id, plan.version);
  expect(issued.plan).toMatchObject({ status: "awaiting_confirmation", sanitizedArguments: card.arguments, preview: { summary: expect.stringContaining("3 to 7 (+4)") } });
  expect(repository.createConfirmation).toHaveBeenCalledTimes(1);
  expect(forbidden).not.toHaveBeenCalled();
}

test("explicit fixture: shared fulfillment proposal reaches protected GO", () => acceptance(false));
const localTest = process.env.OFFLINE_FULFILLMENT_MODEL === "1" ? test : test.skip;
localTest("D: unscripted local model: shared fulfillment proposal reaches protected GO", () => acceptance(true), 250_000);
localTest("D: same GO requirement with two inspected contracts available for validation recovery", () => acceptance(true, true), 250_000);

localTest("C: unscripted local model traces a payer's receipt to the linked order and customer", async () => {
  jest.unstable_mockModule("../db", () => ({ db: {}, pool: {}, hasQuoteAttachmentPagesTable: () => false, hasPageCountStatusColumn: () => false }));
  const { InvestigationService } = await import("../services/investigation/investigationService");
  const ref = (type: InvestigationResourceReference["type"], id: string, label: string) => ({ type, id, label, href: `/${type}s/${id}` });
  const payment = ref("payment", "pay_812", "R-941 / Fern Moss"), invoice = ref("invoice", "inv_32", "INV-32");
  const order = ref("order", "ord_815", "SO-815"), customer = ref("customer", "cust_47", "Birch Studio");
  const edges = [{ from: payment, to: invoice, relationship: "applies_to_invoice" }, { from: invoice, to: order, relationship: "invoices_order" },
    { from: invoice, to: customer, relationship: "belongs_to_customer" }] as const;
  const repository: InvestigationRepository = {
    search: async (org, query, types) => org === scope.organizationId && types.includes("payment") && payment.label.toLowerCase().includes(query.toLowerCase()) ? [{ resource: payment, match: "partial", summary: "recorded receipt" }] : [],
    // related() consumes only resource identity for its root; no snapshot reader is exposed.
    get: async (org, input) => { const resource = [payment, invoice, order, customer].find(r => r.type === input.type && r.id === input.id); return org === scope.organizationId && resource ? { resource } as NonNullable<Awaited<ReturnType<InvestigationRepository["get"]>>> : null; },
    related: async (org, r, selected) => edges.filter(e => org === scope.organizationId && e.from.type === r.type && e.from.id === r.id && (!selected || selected.includes(e.relationship))), history: async () => [],
  };
  const service = new InvestigationService(repository);
  const schemas = { "investigation.search": investigationSearchInputSchema, "investigation.related": investigationRelatedInputSchema };
  const catalog = Object.entries(schemas).map(([name, schema]) => ({ name, inputSchema: readInputJsonSchema(schema), description: name.endsWith("search") ? "Find resource IDs by text or reference." : "Trace relationships from a known resource by ID." }));
  const run = await runLocal("Receipt R-941 was paid by Fern Moss. Which customer and order is it linked to through its invoice?", catalog, async (name, args) => {
    const observation = name === "investigation.search" ? await (async () => { const input = investigationSearchInputSchema.safeParse(args); return input.success ? service.search(scope, input.data) : { status: "rejected", warning: input.error.message }; })()
      : await (async () => { const input = investigationRelatedInputSchema.safeParse(args); return input.success ? service.related(scope, input.data) : { status: "rejected", warning: input.error.message }; })();
    return { status: observation.status, ...("data" in observation ? { result: { data: observation.data } } : { warning: observation.warning }) };
  });
  const evidence = run.observations.flatMap(({ name, result }) => {
    if (name !== "investigation.related" || result.status !== "succeeded" || !("result" in result)) return [];
    const data = result.result.data;
    return data && "edges" in data ? data.edges : [];
  });
  for (const edge of edges) expect(evidence).toContainEqual(expect.objectContaining(edge));
  expect(run.decision.answer).toEqual(expect.stringContaining(customer.label));
  expect(run.decision.answer).toEqual(expect.stringContaining(order.label));
}, 250_000);

localTest("B: inspect existing choices and propose a native selling-rate change", async () => {
  const { CanonicalPbv2OptionConfigurationOperations, pbv2OptionConfigurationMutationsSchema } = await import("../services/products/canonicalPbv2OptionConfigurationOperations");
  const product = { id: "vinyl-41", organizationId: scope.organizationId, name: "Window Vinyl", isActive: true, pbv2ActiveTreeVersionId: null };
  const choices = ["Satin", "Matte"].map((label, sortOrder) => ({ label, value: label.toLowerCase(), sortOrder,
    pricingOverride: { mode: "set_base_rate", unit: "perSqft", appliesTo: "area", amount: 150 + sortOrder * 50 } }));
  const node = { id: "finish", kind: "question", type: "INPUT", status: "ENABLED", key: "finish", label: "Finish", input: { type: "select", valueType: "ENUM", selectionKey: "finish", required: true, defaultValue: "satin" }, choices, pricingImpact: [], weightImpact: [] };
  const treeJson = { schemaVersion: 2, status: "DRAFT", rootNodeIds: [node.id], nodes: { finish: node }, edges: [], meta: { pricingV2: { base: { perSqftCents: 100 } } } };
  const forbidden = jest.fn(async () => { throw new Error("No editor writes"); });
  const updatedAt = new Date("2026-08-12T12:00:00Z");
  const service = new CanonicalPbv2OptionConfigurationOperations({ getProduct: async () => product, getLatestDraft: async () => ({ id: "draft-2", productId: product.id,
    organizationId: scope.organizationId, status: "DRAFT", schemaVersion: 2, treeJson, createdByUserId: scope.userId, updatedByUserId: scope.userId, publishedAt: null, createdAt: updatedAt, updatedAt }), getTree: async () => null, saveEditorDraft: forbidden, saveOptionMutation: forbidden });
  // Thin test bindings, not the production assistant card adapter. The proposal itself is canonical.
  const schema = z.object({ mutations: pbv2OptionConfigurationMutationsSchema }).strict();
  const { zodToJsonSchema } = await import("zod-to-json-schema");
  const catalog = [{ name: "product_options", description: "Read the current Product editor's option labels, choices and selling rates.", inputSchema: readInputJsonSchema(z.object({}).strict()) },
    { name: "propose_option_configuration", description: "Preview a native Product option configuration mutation without saving.", inputSchema: zodToJsonSchema(schema) }];
  const run = await runLocal("Inspect this product's Finish choices. Set the Matte selling rate to $2.25 per square foot; leave other choices unchanged. Prepare for review only.", catalog, async (name, args) => {
    if (name === "product_options") return { status: "succeeded", result: { data: { product: product.name, label: node.label, choices } } };
    const parsed = schema.safeParse(args);
    if (!parsed.success) return { status: "rejected", warning: parsed.error.message };
    try { const proposal = await service.propose({ organizationId: scope.organizationId, productId: product.id, mutations: parsed.data.mutations });
      return { status: "succeeded", presentation: proposal };
    } catch (error) { return { status: "rejected", warning: error instanceof Error ? error.message : String(error) }; }
  });
  expect(run.observations.some(o => o.name === "product_options" && o.result.status === "succeeded")).toBe(true);
  expect(run.proposal?.presentation).toMatchObject({ productId: product.id, sourceTreeId: "draft-2", fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
    changes: [{ field: expect.stringContaining("Matte"), before: expect.stringContaining("$2.00"), after: expect.stringContaining("$2.25") }] });
  expect(forbidden).not.toHaveBeenCalled();
}, 250_000);

localTest("A: prepare a tracking PO from an unprinted-tax confirmation; no receipt or payment", async () => {
  const { createVendorPurchasingBinding } = await import("../services/assistant/vendorPurchasingBinding");
  const attachmentId = "00000000-0000-4000-8000-000000000042";
  const materials = [{ vendorSku: "BL-PP541507030", name: "Window perf" }, { vendorSku: "IM2201-54", name: "Briteline 2201" }];
  const text = ["GRIMCO Order Confirmation 36374766", "Date: 2026-12-01", "BL-PP541507030 Window perf 2 full rolls @ $238.00 = $476.00",
    "IM2201-54 Briteline 2201 3 full rolls @ $163.98 = $491.94", "Merchandise subtotal $967.94", "Shipping $0.00", "Total before tax $967.94"].join("\n");
  const original = { attachmentId, fileRecordId: "offline-file", fileName: "confirmation.txt", mimeType: "text/plain", sha256: createHash("sha256").update(text).digest("hex") };
  const request = "Prepare a draft tracking purchase order from the attached GRIMCO confirmation. Do not receive inventory or record payment.";
  const ctx = { ...context, goal: request, permissions: ["assistant.internal_staff", "assistant.purchasing.attach_vendor_document", "assistant.purchasing.create_draft_from_vendor_document"] };
  const revisions: PurchasingState[] = [];
  const binding = createVendorPurchasingBinding({ attachmentIds: [attachmentId] }, {
    readOriginal: async (_, id) => { expect(id).toBe(attachmentId); return { original, text, complete: true }; },
    readState: async () => revisions.length ? { id: "review", state: revisions[revisions.length - 1] } : null,
    saveState: async (_, version, state) => { expect(version).toBe(revisions.length); revisions.push(state); return "review"; }, identity: async () => ({ status: "new" }),
    catalog: { currency: async () => "USD", vendors: async (_, name) => name === "GRIMCO" ? [{ id: "vendor", name }] : [], orders: async () => [],
      materials: async (_, vendor, sku) => materials.filter(m => vendor === "vendor" && m.vendorSku === sku).map(m => ({ ...m, id: `mat-${m.vendorSku}`, sku: m.vendorSku,
        skuMatch: "vendor", preferredVendorId: vendor, type: "roll", materialForm: "roll", width: "54", rollLengthFt: "150", purchaseUnit: "roll", inventoryUnit: "square_foot", conversion: "675" })) },
  });
  const tools = createApplicationOperationTools([binding]);
  const run = await runLocal(request, tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })), async (name, args) => {
    const result = await tools.find(t => t.name === name)!.execute({ context: ctx, arguments: args });
    // A control or informational card isn't a completed proposal; let the model see its result and continue.
    return result.presentation?.cards.some(card => card.kind === "action_proposal") ? result : { ...result, presentation: undefined };
  }, { attachment: { id: attachmentId, fileName: original.fileName, text } });
  expect(run.proposal?.presentation?.cards).toContainEqual(expect.objectContaining({ kind: "action_proposal", plan: expect.objectContaining({ proposalFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) }) }));
  expect(revisions.at(-1)).toMatchObject({ effective: { invoiceRef: "36374766", tax: null, subtotal: "967.94", freight: "0.00",
    lines: [{ quantity: "2", unitCost: "238.00" }, { quantity: "3", unitCost: "163.98" }] }, review: { target: { kind: "draft" }, documentType: "order_confirmation" } });
}, 250_000);
