import { expect, jest, test } from "@jest/globals";
import { assistantContextEnvelopeSchema } from "@shared/assistantContracts";
import { AssistantOrchestrationService } from "../services/assistant/orchestration";
import { createAssistantOrderSearchTool } from "../services/assistant/orderSearchTools";

// Even a failing decision must not attempt to persist a diagnostic in a real DB.
jest.unstable_mockModule("../db", () => ({ db: {}, pool: {}, hasQuoteAttachmentPagesTable: () => false, hasPageCountStatusColumn: () => false }));

const prompts = ["Show me Brainstorm Print's active orders.", "Summarize.", "Audit them.",
  "What needs my attention?", "Tell me more about the second one."];
const scope = { organizationId: "synthetic-shop", userId: "synthetic-staff" };
const actor = { userId: scope.userId, email: null, ipAddress: null, userAgent: null, permissions: ["assistant.internal_staff", "finance:read"] };
const context = assistantContextEnvelopeSchema.parse({ contextVersion: "v1", route: "/orders", pageTitle: "Orders", capturedAt: new Date().toISOString(), unsavedChanges: false });
const customers = [{ id: "acct-p", companyName: "Brainstorm Print" }, { id: "acct-q", companyName: "Quartz Studio" }, { id: "acct-t", companyName: "T3 Signs" }];
const rows = customers.flatMap((customer, i) => [
  { id: `opaque-${i}-w`, orderNumber: `P${i}40`, statusPillValue: "Waiting proof", line: "Window graphics", product: "Clear vinyl", qty: 8 + i, dueDate: `2026-12-0${3 + i}`, total: i ? "115.25" : "98.50", billingStatus: "not_ready", blocker: "Billing is not ready for this order." },
  { id: `opaque-${i}-k`, orderNumber: `P${i}15`, statusPillValue: "Design", line: "Counter cards", product: "Tent card", qty: 125 + i, dueDate: `2026-12-0${6 + i}`, total: i ? "213.00" : "162.75", billingStatus: "ready", blocker: "Review 1 queued production job." },
].map((row, index) => ({ ...row, orderNumber: i === 2 ? ["20704", "20705"][index] : row.orderNumber, customer, state: "open", status: "new", priority: "normal", createdAt: new Date() })));

// Store only what AssistantService actually saved. Reopening the service on each turn
// prevents a script-local transcript or provider continuation from carrying the subject.
function storage() {
  const conversation = { ...scope, id: "conversation-depth", status: "active", messages: [] as any[] };
  let task: any;
  const repo = {
    getConversation: async () => structuredClone(conversation),
    getLatestAssistantMessage: async () => conversation.messages.at(-1) ?? null,
    createFoundationTurn: async (input: any) => {
      const turnId = `turn-${conversation.messages.length / 2 + 1}`;
      const common = { turnId, conversationId: conversation.id, correlationId: input.correlationId, createdAt: new Date() };
      const userMessage = { ...common, id: `${turnId}-u`, role: "user", content: input.message };
      const assistantMessage = { ...common, id: `${turnId}-a`, role: "assistant", content: input.response, provider: input.provider, structuredCards: input.structuredCards };
      conversation.messages.push(userMessage, assistantMessage);
      return { turnId, correlationId: input.correlationId, status: input.status, userMessage, assistantMessage, conversation };
    },
  };
  const tasks = { getActive: async () => structuredClone(task ?? null),
    create: async (input: any) => task = { ...input, id: "task-depth", status: "active", domain: null, entityReferences: [], semanticChanges: {}, missingInformation: [], canonicalProductIntentProposalId: null },
    update: async ({ patch }: any) => Object.assign(task, structuredClone(patch)) };
  return { conversation, repo, tasks };
}

test.each([
  { name: "five turns retain the displayed order through summary, audit and attention; a new customer replaces it", intakeCase: false },
  { name: "two turns bind T3 Signs' displayed order 20704 to a production review without GO", intakeCase: true },
])("$name", async ({ intakeCase }) => {
  process.env.DATABASE_URL ??= "postgresql://unused:unused@127.0.0.1:1/unused_test";
  const { AssistantService } = await import("../services/assistant/assistantService");
  const { createAssistantCustomerResolutionTool } = await import("../services/assistant/analyticsReportingTools");
  const { createStage2OrderProductToolAdapters } = await import("../services/assistant/orderProductOperationalTools");
  const { ConfiguredAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
  const { OpenAiCompatibleBugReviewProvider } = await import("../services/ai/providers/configuredProvider");
  const { createAssistantOperatorToolExecutor } = await import("../services/assistant/operatorToolExecutor");
  const { productionOperationsService } = await import("../services/assistant/productionOperationsService");
  const { conversation, repo, tasks } = storage();
  const resolveCustomer = jest.fn(async (org: string, name: string) => {
    const c = customers.find(customer => customer.companyName === name && org === scope.organizationId)!;
    return { confidence: "exact" as const, alternatives: [], customer: { id: c.id, displayName: c.companyName, resolutionType: "company" as const, contactName: null, contactId: null, explanation: "Exact company name", updatedAt: new Date() } };
  });
  const getAllOrdersPaginated = jest.fn(async (org: string, input: any) => {
    const items = rows.filter(row => org === scope.organizationId && row.customer.id === input.customerId && row.state === input.state);
    return { items, page: 1, totalPages: 1, pageSize: input.pageSize, totalCount: items.length, hasNext: false, hasPrev: false };
  });
  const getOrder = jest.fn(async (org: string, { orderId }: { orderId: string }) => {
    const row = rows.find(r => org === scope.organizationId && r.id === orderId);
    if (!row) return null;
    return { order: { ...row, label: row.line, updatedAt: new Date(), fulfillmentStatus: "pending", customerId: row.customer.id, customerName: row.customer.companyName },
      lineItems: [], invoices: [], production: [] };
  });
  const lines = rows.map(r => ({ orderId: r.id, id: `line-${r.id}`, description: r.line, productName: r.product, quantity: r.qty, status: "new", workflowState: "new" }));
  const jobs = customers.map((_, i) => ({ orderId: `opaque-${i}-k`, id: `job-${i}`, lineItemId: `line-opaque-${i}-k`, stationKey: "print", stepKey: "print", status: "queued" }));
  const invoices = customers.map((_, i) => ({ orderId: `opaque-${i}-k`, id: `invoice-${i}`, displayNumber: `INV-${700 + i}`, invoiceNumber: 700 + i, status: "draft" }));
  const scopedRead = <T extends { orderId: string }>(table: T[]) => jest.fn(async (org: string, orderId: string) =>
    table.filter(r => org === scope.organizationId && r.orderId === orderId));
  const getOrderLineItems = scopedRead(lines), getOrderProduction = scopedRead(jobs), getOrderInvoices = scopedRead(invoices);
  const adapters = {
    "analytics.resolve_customer": createAssistantCustomerResolutionTool({ repository: { resolveCustomer } as any }),
    "orders.search": createAssistantOrderSearchTool({ getAllOrdersPaginated } as any),
    "orders.get_summary": createStage2OrderProductToolAdapters({ repository: { getOrder, getOrderLineItems, getOrderProduction, getOrderInvoices } as any, logOrderSummaryStep: () => {} })["orders.get_summary"]!,
  };
  const gateway = new AssistantOrchestrationService(adapters);
  const intake = "production.intake_line_items";
  const target = rows.find(r => r.orderNumber === "20704")!;
  const [targetLine] = lines.filter(l => l.orderId === target.id);
  const summary = `Review production intake for order ${target.orderNumber}. GO is required; nothing has been scheduled.`;
  const fingerprint = "c".repeat(64), sessionId = "synthetic-intake-review";
  const prepare = jest.spyOn(productionOperationsService, "prepareIntake").mockImplementation(async input => ({
    version: "v1", status: "reviewed", readOnly: true, executionAvailable: true, fingerprint,
    input: { organizationId: input.organizationId, actorUserId: input.userId, orderId: input.orderId, lineItemIds: input.lineItemIds },
    limitations: ["Review only"], lines: [{ lineItemId: targetLine.id, currentStatus: "new", currentWorkflowState: "new", productionEligible: true,
      fingerprint, activeOwnerJobIds: [], historicalJobCount: 0, initialRoute: { stationKey: "print", stepKey: "queue", reason: "configured" },
      targetWorkflowState: "ready_for_production", routingMode: "initial_route", proofRelease: null, credit: null, blockers: [],
      expectedEffects: { action: "create_owner", stationKey: "print", stepKey: "queue", workflowState: "ready_for_production" } }],
    proposal: { commandName: intake, summary, reviewedLines: [`${targetLine.id}: would create job at print/queue`],
      sourceLinks: [{ label: "Open order", href: `/orders/${target.id}` }], productionIntakeSessionId: sessionId, proposalFingerprint: fingerprint },
  }));
  const confirmed = jest.spyOn(productionOperationsService, "executeConfirmed").mockImplementation(async () => { throw new Error("Unexpected GO"); });
  const execute = jest.fn(async (input: any, native: ReturnType<typeof createAssistantOperatorToolExecutor>) => {
    if (input.toolName in adapters) return gateway.executeTool(input.toolName, input.arguments, input.context);
    if (["application.operations", "application.prepare_change"].includes(input.toolName)) return native.execute(input);
    throw new Error(`Unexpected tool ${input.toolName}`);
  });
  const resolver = { resolveProvider: async () => ({ enabled: true, provider: "openai", endpoint: "https://api.openai.com/v1/chat/completions", model: "gpt-4o-mini", apiKey: "synthetic" }) };
  const sequence = intakeCase ? ["Show me T3 Signs' active orders.", "Put order 20704 into production."] : [...prompts, "Show me Quartz Studio's active orders.", prompts[4]];
  const scenarioCustomers = intakeCase ? [customers[2]] : customers.slice(0, 2);
  let turn = 0;
  let scriptError: unknown;
  const wire = jest.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    try {
      const { messages, tools } = JSON.parse(String(init?.body));
      const history = conversation.messages.map(({ role, content }) => ({ role, content }));
      expect(messages.slice(1, 1 + history.length)).toEqual(history);
      const current = JSON.parse(messages[1 + history.length].content);
      expect(current.goal).toBe(sequence[turn]);
      const observed = messages.filter((m: any) => m.role === "tool").map((m: any) => JSON.parse(m.content).data);
      const call = (name: string, args: object, index = 0) => ({ id: `c-${turn}-${observed.length}-${index}`, type: "function", function: { name: tools.find((t: any) => t.function.description.startsWith(`${name}:`)).function.name, arguments: JSON.stringify(args) } });
      let calls: ReturnType<typeof call>[] = [];
      let content: string | null = null;
      const customer = scenarioCustomers[turn < 5 ? 0 : 1];
      if (turn === 0 || turn === 5) {
        if (!observed.length) calls = [call("analytics.resolve_customer", { query: customer.companyName })];
        else if (observed.length === 1) calls = [call("orders.search", { customerId: observed[0].customer.id, state: "open" })];
        else {
          const orders = [...observed[1].orders].sort((a, b) => a.status.localeCompare(b.status));
          const statuses = Array.from(new Set(orders.map(o => o.status)));
          content = `${statuses.map(s => `${s}: ${orders.filter(o => o.status === s).length}`).join("; ")}\n${orders.map(o => `- ${o.orderNumber}: ${o.status}`).join("\n")}`;
        }
      } else {
        const records = current.activeTask.displayedOrderGroup?.records;
        const expected = rows.filter(r => r.customer === customer).reverse();
        expect(records).toEqual(expected.map(r => expect.objectContaining({ orderId: r.id, orderNumber: r.orderNumber })));
        if (intakeCase) {
          expect(current.activeTask.displayedOrderGroup.source).toBe("orders.search");
          const ref = records.find((r: any) => r.orderNumber === "20704");
          if (!observed.length) calls = [call("orders.get_summary", { orderId: ref.orderId }), call("application.operations", { operation: intake }, 1)];
          else if (observed.length === 2) {
            expect(observed[0]).toMatchObject({ canonicalOrderNumber: "20704", order: { recordId: ref.orderId },
              operational: { coverage: { lineItems: "complete" }, lineItems: [{ lineItemId: targetLine.id, sequence: 1 }] } });
            expect(observed[1]).toMatchObject({ name: intake, confirmation: "GO after review" });
            // The server must supply the IDs from verified evidence. The model supplies neither.
            calls = [call("application.prepare_change", { operation: observed[1].name, arguments: {} })];
          } else { expect(observed[2]).toMatchObject({ status: "reviewed", readOnly: true }); content = observed[2].response; }
        } else if (turn === 3) {
          // This is a synthesis of the immediately preceding audit, not a new read.
          content = history.at(-1)!.content.split("\n").map((line: string) => {
            return `${line.slice(0, line.indexOf(": "))}: ${line.split(" | Attention: ")[1]}`;
          }).join("\n");
        }
        else if (!observed.length) {
          const selected = turn === 4 || turn === 6 ? [records[1]] : records;
          calls = selected.map((r: any, i: number) => call("orders.get_summary", { orderId: r.orderId }, i));
        } else content = observed.map((o: any) => {
          const op = o.operational;
          expect(op.coverage).toMatchObject({ lineItems: "complete", production: "complete", invoices: "complete" });
          const items = op.lineItems.map((l: any) => `${l.orderedPieces} x ${l.productName} (${l.label})`);
          const detail = [items.join(", "), ...(o.dueDate ? [`due ${o.dueDate.slice(0, 10)}`] : []),
            ...(typeof op.orderTotal === "number" ? [`total $${op.orderTotal.toFixed(2)}`] : [])].join(", ");
          if (turn === 1) return `${o.order.label}: ${detail}`;
          const queued = op.production?.queuedJobs;
          const attention = [...(o.blockingIssues ?? []), ...(queued > 0 ? [`Review ${queued} queued production job.`] : [])];
          const invoice = o.invoice ? `, ${o.invoice.label} (${o.invoice.status})` : "";
          return `${o.order.label}: ${detail}${invoice} | Attention: ${attention.join(" ")}`;
        }).join("\n");
      }
      const message = { role: "assistant", content, ...(calls.length ? { tool_calls: calls } : {}) };
      return new Response(JSON.stringify({ choices: [{ index: 0, message, finish_reason: calls.length ? "tool_calls" : "stop" }] }), { status: 200 });
    } catch (e) { scriptError = e; throw e; }
  });
  const metrics = [];
  const traces = jest.spyOn(console, "info").mockImplementation(() => {});
  try {
    for (; turn < sequence.length; turn++) {
      const service = new AssistantService(repo as any, { getCapabilities: async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true }) }, undefined, undefined, undefined, undefined, undefined,
        () => new ConfiguredAssistantOperatorDecisionProvider(scope.organizationId, new OpenAiCompatibleBugReviewProvider(), resolver as any), tasks as any, undefined,
        (audit, semanticTools) => {
          const native = createAssistantOperatorToolExecutor(audit, semanticTools);
          return { ...native, execute: input => execute(input, native) };
        }, resolver as any);
      const start = performance.now(), wires = wire.mock.calls.length, reads = execute.mock.calls.length;
      const result = await service.createTurn(scope, conversation.id, intakeCase ? { ...actor, permissions: [...actor.permissions, "assistant.production.intake_line_items"] } : actor, { message: sequence[turn], context, attachmentIds: [] });
      if (scriptError) throw scriptError;
      const calls = execute.mock.calls.slice(reads).map(([input]) => [input.toolName, input.arguments]);
      metrics.push({ turn: turn + 1, ms: +(performance.now() - start).toFixed(1), providerCalls: wire.mock.calls.length - wires, toolCalls: calls.length });
      expect(result.status).toBe("responded");
      if (!intakeCase || turn === 0) expect(result.assistantMessage.structuredCards).not.toEqual(expect.arrayContaining([expect.objectContaining({ kind: "action_proposal" })]));
      const [second, first] = rows.filter(r => r.customer === scenarioCustomers[turn < 5 ? 0 : 1]);
      const answer = result.assistantMessage.content;
      if (turn === 0 || turn === 5) {
        expect(calls.map(([name]) => name)).toEqual(["analytics.resolve_customer", "orders.search"]);
        expect(answer).toBe(`Design: 1; Waiting proof: 1\n- ${first.orderNumber}: Design\n- ${second.orderNumber}: Waiting proof`);
      } else if (intakeCase) {
        expect(calls).toEqual([["orders.get_summary", { orderId: target.id }], ["application.operations", { operation: intake }], ["application.prepare_change", { operation: intake, arguments: {} }]]);
        expect(prepare).toHaveBeenCalledTimes(1);
        expect(prepare).toHaveBeenCalledWith({ ...scope, conversationId: conversation.id, orderId: target.id, lineItemIds: [targetLine.id], reviewOnly: false });
        expect(answer).toBe(summary);
        expect(result.assistantMessage.structuredCards?.filter(card => card && typeof card === "object" && "kind" in card && card.kind === "action_proposal")).toEqual([expect.objectContaining({ summary,
          sourceLinks: [{ label: "Open order", href: `/orders/${target.id}` }], plan: { action: intake, productionIntakeSessionId: sessionId, proposalFingerprint: fingerprint } })]);
      } else {
        const selected = turn === 4 || turn === 6 ? [second] : [first, second];
        expect(calls).toEqual(turn === 3 ? [] : selected.map(row => ["orders.get_summary", { orderId: row.id }]));
        for (const row of selected) {
          const line = answer.split("\n").find(text => text.startsWith(`Order ${row.orderNumber}:`));
          expect(line).toBeDefined();
          if (turn !== 1) expect(line).toContain(row.blocker);
          if (turn !== 3) expect(line).toContain(`${row.qty} x ${row.product} (${row.line}), due ${row.dueDate}, total $${row.total}`);
          const invoice = invoices.find(i => i.orderId === row.id);
          if (turn === 2 && invoice) expect(line).toContain(`${invoice.displayNumber} (${invoice.status})`);
        }
        if (selected.length === 1) expect(answer).not.toContain(first.orderNumber);
      }
      if (turn >= 5) expect(answer).not.toMatch(/P0(?:15|40)|Brainstorm/);
    }
    expect(conversation.messages).toHaveLength(sequence.length * 2);
    expect(confirmed).not.toHaveBeenCalled();
    expect(resolveCustomer.mock.calls).toEqual(scenarioCustomers.map(c => [scope.organizationId, c.companyName]));
    expect(getAllOrdersPaginated.mock.calls).toEqual(scenarioCustomers.map(c => [scope.organizationId, expect.objectContaining({ customerId: c.id, state: "open" })]));
    const detailLookups = getOrder.mock.calls.map(([org, { orderId }]) => [org, orderId]);
    expect(detailLookups).toHaveLength(intakeCase ? 1 : 6);
    for (const read of [getOrderLineItems, getOrderProduction, getOrderInvoices]) expect(read.mock.calls).toEqual(detailLookups);
    console.log("Synthetic createTurn observations (scripted HTTP transport, in-memory storage; NOT live model or database latency):", metrics);
  } finally { wire.mockRestore(); traces.mockRestore(); prepare.mockRestore(); confirmed.mockRestore(); }
});
