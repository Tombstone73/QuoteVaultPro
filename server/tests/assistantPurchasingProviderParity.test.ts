import { expect, jest, test } from "@jest/globals";
import { assistantContextEnvelopeSchema } from "@shared/assistantContracts";
import { extractAssistantAttachment } from "../services/assistantAttachmentExtraction";
import { createVendorPurchasingBinding } from "../services/assistant/vendorPurchasingBinding";
import { createApplicationOperationTools } from "../services/assistant/applicationOperationTools";
import { createAssistantAttachmentAnalysisTools } from "../services/assistant/attachmentAnalysisTools";
import { OpenAiCompatibleBugReviewProvider } from "../services/ai/providers/configuredProvider";

const scope = { organizationId: "fixture-shop", userId: "fixture-staff" }, conversationId = "fixture-conversation";
const attachmentId = "00000000-0000-4000-8000-000000000042";
const fileName = "fixture-invoice.txt", mimeType = "text/plain";
const lineExcerpt = "1 roll Film @ 3.00 = 3.00";
const text = `Fixture Mill Invoice F42 for PO-12 USD\n${lineExcerpt}\nSubtotal 3.00 Total 3.00`;
const original = jest.fn(async () => ({ fileRecordId: "fixture-original", fileName, mimeType, buffer: Buffer.from(text) }));
const applyVendorDocument = jest.fn(async () => { throw new Error("GO disabled"); });
jest.unstable_mockModule("../db", () => ({ db: {}, pool: {}, hasQuoteAttachmentPagesTable: () => false, hasPageCountStatusColumn: () => false }));
jest.unstable_mockModule("../services/assistantImageAttachments", () => ({ readAssistantOriginal: original }));
jest.unstable_mockModule("../services/purchasing/vendorDocumentService", () => ({ applyVendorDocument }));

const operation = "purchasing.prepare_vendor_document";
const evidence = { documentTitle: "Invoice", vendorName: "Fixture Mill", invoiceRef: "F42", poNumber: "PO-12", currency: "USD",
  documentDate: null, subtotal: "3.00", total: "3.00", tax: null, freight: null, otherCharges: [],
  lines: [{ description: "Film", vendorSku: null, quantity: "1", unit: "roll", unitCost: "3.00", lineTotal: "3.00", excerpt: lineExcerpt }] };
const goal = `Review the vendor invoice (attachmentId ${attachmentId}) for attachment to its existing PO.`;
const calls = [
  { tool: "application.operations", args: { entityType: "purchase_order" } },
  { tool: "application.capabilities", args: { query: "attachments.inspect" } },
  { tool: "application.operations", args: { operation } },
  { tool: "attachments.inspect", args: { attachmentId } },
  { tool: "application.prepare_change", args: { operation, arguments: { mode: "extract", attachmentId, evidence, target:'existing', staffQuote:goal } } },
];
const finish = "The invoice is ready for review. No change has been applied.";

async function run(provider: "openai" | "deepseek", unavailableAfterReads = false) {
  const { ConfiguredAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
  const { AssistantOperatorRuntime } = await import("../services/assistant/operatorRuntime");
  const { createAssistantOperatorToolExecutor } = await import("../services/assistant/operatorToolExecutor");
  const chat = provider === "openai";
  const endpoint = chat ? "https://api.openai.com/v1/chat/completions" : "https://api.deepseek.com/chat/completions";
  const decision = new ConfiguredAssistantOperatorDecisionProvider(scope.organizationId, new OpenAiCompatibleBugReviewProvider(), {
    resolveProvider: async () => ({ enabled: true, provider: chat ? "openai" : "openai_compatible", model: chat ? "gpt-4o-mini" : "deepseek-v4-flash", endpoint,
      mode: "printershero_managed", source: "printershero_managed_env", settings: null, feature: "assistant", apiKey: "synthetic" }),
  });
  const saveState = jest.fn(async () => "fixture-review");
  const binding = createVendorPurchasingBinding({ attachmentIds: [attachmentId] }, {
    readState: async () => null, saveState, identity: async () => ({ status: "new" }),
    catalog: { currency: async org => org === scope.organizationId ? 'USD' : null,
      vendors: async (org, name) => org === scope.organizationId && name === evidence.vendorName ? [{ id: "mill", name }] : [],
      materials: async () => [], orders: async (org, vendor, poNumber) => org === scope.organizationId && vendor === "mill" && poNumber === evidence.poNumber ? [{ id: "po-12", poNumber, version: 3 }] : [] },
  });
  const extracted = await extractAssistantAttachment(Buffer.from(text), fileName);
  const readFile = jest.fn(async () => ({ extracted, attachment: { id: attachmentId, fileName, mimeType: "text/plain" as const, sizeBytes: Buffer.byteLength(text) } }));
  const tools = createAssistantOperatorToolExecutor(undefined, [...createApplicationOperationTools([binding]),
    ...createAssistantAttachmentAnalysisTools({ readFile })]);
  const runtime = new AssistantOperatorRuntime(decision, tools, 8);
  const wire = jest.spyOn(globalThis, "fetch");
  wire.mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init?.body)), index = wire.mock.calls.length - 1;
    if (unavailableAfterReads && index >= 4) return Response.json({ error: { code: "service_unavailable" } }, { status: 503 });
    const call = calls[index];
    const fns = body.tools.map((t: any) => chat ? t.function : t);
    const fn = call && { name: fns.find((f: any) => f.description.startsWith(`${call.tool}:`)).name, arguments: JSON.stringify(call.args) };
    const id = `call_${index}`;
    return Response.json(chat ? { choices: [{ index: 0, finish_reason: fn ? "tool_calls" : "stop", message: fn
      ? { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: fn }] } : { role: "assistant", content: finish } }] }
      : { status: "completed", output: fn ? [{ type: "reasoning", id: `reason_${index}`, summary: [] }, { type: "function_call", call_id: id, ...fn }]
        : [{ type: "message", role: "assistant", content: [{ type: "output_text", text: finish }] }] });
  });
  original.mockClear();
  try {
    const result = await runtime.run({ goal, taskId: "fixture-task", trustedContext: { goal, conversationId, scope, correlationId: "fixture-turn",
      actor: { userId: scope.userId, email: null }, permissions: ["assistant.internal_staff", "assistant.purchasing.attach_vendor_document"],
      context: assistantContextEnvelopeSchema.parse({ contextVersion: "v1", route: "/assistant", pageTitle: "Assistant", capturedAt: "2026-12-01T00:00:00Z", unsavedChanges: false }) } });
    if (unavailableAfterReads) {
      expect(result.status).toBe("failed");
      expect(result.observations.map(o => [o.toolName, o.status])).toEqual(calls.slice(0, 4).map(c => [c.tool, "succeeded"]));
      expect(wire).toHaveBeenCalledTimes(5);
      expect(readFile).toHaveBeenCalledTimes(1);
      expect(original).not.toHaveBeenCalled();
      expect(saveState).not.toHaveBeenCalled();
      expect(applyVendorDocument).not.toHaveBeenCalled();
      return;
    }
    expect(result.observations.map(o => [o.toolName, o.status])).toEqual(calls.map(c => [c.tool, "succeeded"]));
    expect(result).toMatchObject({ status: "completed", response: finish });
    expect(wire).toHaveBeenCalledTimes(calls.length + 1);
    const bytes: number[] = [];
    let fourReads: unknown;
    for (const [step, [url, init]] of wire.mock.calls.entries()) {
      expect(String(url)).toBe(chat ? endpoint : "https://api.deepseek.com/responses");
      const raw = String(init?.body), body = JSON.parse(raw);
      bytes.push(Buffer.byteLength(raw));
      const history = chat ? body.messages : body.input;
      const native = history.filter((m: any) => chat ? m.tool_calls || m.role === "tool" : ["function_call", "function_call_output"].includes(m.type));
      expect(native).toHaveLength(step * 2);
      const outputs = calls.slice(0, step).map(({ tool, args }, i) => {
        const [request, response] = native.slice(i * 2, i * 2 + 2);
        const fn = chat ? request.tool_calls[0].function : request;
        expect(fn.name).toMatch(new RegExp(`_${tool.replace(/\./g, "_")}$`));
        expect(JSON.parse(fn.arguments)).toEqual(args);
        expect(chat ? request.tool_calls.map((c: any) => c.id) : [request.call_id]).toEqual([`call_${i}`]);
        expect(chat ? response.tool_call_id : response.call_id).toBe(`call_${i}`);
        const output = JSON.parse(chat ? response.content : response.output);
        expect(output).toMatchObject({ status: "succeeded", data: result.observations[i]!.result!.data });
        return output;
      });
      if (step === 4) fourReads = outputs;
    }
    expect(fourReads).toMatchObject([{ data: { operations: [{ name: operation, availability: "ready" }] } },
      { data: { capabilities: expect.arrayContaining([expect.objectContaining({ name: "attachments.inspect" })]) } }, { data: { name: operation, inputSchema: expect.any(Object), nextTool: "application.prepare_change" } },
      { data: { fileName, text } }]);
    const prepared = result.observations[4]!;
    expect(prepared).toMatchObject({ result: { data: { requiresGo: true, blockers: [], source: evidence } }, presentation: { cards: [{ kind: "action_proposal",
      plan: { action: "purchasing.attach_vendor_document", vendorId: "mill", purchaseOrderId: "po-12", proposalId: "fixture-review", proposalFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) } }] } });
    for (const reader of [readFile, original]) {
      expect(reader).toHaveBeenCalledTimes(1);
      expect(reader).toHaveBeenCalledWith({ ...scope, conversationId }, attachmentId);
    }
    expect(saveState).toHaveBeenCalledTimes(1);
    expect(applyVendorDocument).not.toHaveBeenCalled();
    console.log("Purchasing provider parity", { provider, providerCalls: wire.mock.calls.length, toolCalls: result.observations.length, requestBytes: bytes });
    return { fourReads, review: prepared.presentation };
  } finally { wire.mockRestore(); }
}

test("DeepSeek Responses and official OpenAI Chat preserve four native reads and prepare the same GO review once", async () => {
  const trace = jest.spyOn(console, "info").mockImplementation(() => {});
  try { expect(await run("deepseek")).toEqual(await run("openai")); } finally { trace.mockRestore(); }
});

test.each(["deepseek", "openai"] as const)("%s outage after four reads does not replay or prepare", async provider => {
  const trace = jest.spyOn(console, "info").mockImplementation(() => {});
  try { await run(provider, true); } finally { trace.mockRestore(); }
});
