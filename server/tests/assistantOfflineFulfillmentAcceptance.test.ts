import { expect, jest, test } from "@jest/globals";
import { z } from "zod";
import type { InvestigationRepository } from "../services/investigation/investigationService";
import { investigationSearchInputSchema, investigationRelatedInputSchema, type InvestigationResourceReference } from "@shared/investigationContracts";
import { readInputJsonSchema } from "../services/assistant/readToolDescriptor";

const scope = { organizationId: "fixture-org", userId: "fixture-user", organizationRole: "employee", authorityStatus: "resolved" as const,
  permissions: ["assistant.internal_staff", "assistant.fulfillment.add_note", "assistant.production.update_job_status"], environment: "test" };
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

const localTest = process.env.OFFLINE_FULFILLMENT_MODEL === "1" ? test : test.skip;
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
