import { expect, jest, test } from "@jest/globals";
import { assistantContextEnvelopeSchema } from "@shared/assistantContracts";
import { OpenAiCompatibleBugReviewProvider } from "../services/ai/providers/configuredProvider";
import { CleanAssistantOperatorDecisionProvider } from "../services/assistant/operatorDecisionProvider";
import { CleanAssistantOperatorRuntime } from "../services/assistant/cleanOperatorRuntime";
import { AssistantOrchestrationService } from "../services/assistant/orchestration";
import { createAssistantOrderSearchToolAdapters } from "../services/assistant/orderSearchTools";
import { measureOperatorTurn } from "../services/assistant/operatorTurnMetrics";

test("native Chat calls page through an authorized PH read and finish with plain text", async () => {
  const list = jest.fn(async (_org: string, { page }: { page: number }) => ({ items: [{ id: `order-${page}`, orderNumber: `TEST-${page}`, state: "open", status: "new", total: "9.00", createdAt: new Date("2026-01-01"), priority: "normal", customer: { id: "customer-a", companyName: "Fixture" } }], totalCount: 2, page, pageSize: 1, totalPages: 2, hasNext: page === 1, hasPrev: page === 2 }));
  const service = new AssistantOrchestrationService(createAssistantOrderSearchToolAdapters({ getAllOrdersPaginated: list } as any));
  const provider = new CleanAssistantOperatorDecisionProvider("org-a", new OpenAiCompatibleBugReviewProvider(), { resolveProvider: async () => ({ enabled: true, provider: "openai", endpoint: "https://api.openai.com/v1/chat/completions", model: "gpt-4o-mini", apiKey: "synthetic", providerMode: "printershero_managed" }) } as any);
  const runtime = new CleanAssistantOperatorRuntime(provider, { catalog: c => service.catalog(c).filter(t => t.name === "orders.search"), execute: ({ toolName, arguments: args, context }) => service.executeTool(toolName, args, context) });
  const trace = jest.spyOn(console, "info").mockImplementation(() => {});
  let step = 0;
  const wire = jest.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const request = JSON.parse(String(init?.body));
    step++;
    expect(request.response_format).toBeUndefined();
    const reports = request.messages.filter((m: any) => m.role === "tool");
    if (step > 1) {
      const prior = JSON.parse(reports.at(-1).content);
      expect(prior.data.orders[0].orderNumber).toBe(`TEST-${step - 1}`);
      expect(prior.data.pagination.hasNext).toBe(step === 2);
    }
    const message = step <= 2 ? { role: "assistant", content: null, tool_calls: [{ id: `c${step}`, type: "function", function: { name: request.tools[0].function.name, arguments: JSON.stringify({ limit: 1, page: step }) } }] } : { role: "assistant", content: "The two returned orders are TEST-1 and TEST-2." };
    return new Response(JSON.stringify({ choices: [{ index: 0, finish_reason: step <= 2 ? "tool_calls" : "stop", message }] }), { status: 200, headers: { "content-type": "application/json" } });
  });
  const goal = "List the two most recent orders.";
  try {
    const result = await measureOperatorTurn("synthetic", () => runtime.run({ goal, taskId: "task-a", trustedContext: { goal, correlationId: "synthetic", conversationId: "conv-a", scope: { organizationId: "org-a", userId: "staff-a" }, actor: { userId: "staff-a", email: null }, permissions: ["assistant.internal_staff"], context: assistantContextEnvelopeSchema.parse({ contextVersion: "v1", route: "/orders", pageTitle: "Orders", capturedAt: new Date().toISOString(), unsavedChanges: false }) } }));
    expect(result.status).toBe("completed"); expect(result.response).toContain("TEST-1 and TEST-2");
    expect(list.mock.calls.map(([org, args]) => [org, args.page])).toEqual([["org-a", 1], ["org-a", 2]]);
    expect(wire).toHaveBeenCalledTimes(3);
    expect(trace).toHaveBeenCalledWith("[AI_OPERATOR_TRACE]", expect.objectContaining({ stage: "turn_metrics", toolCalls: 2, providerAttempts: 3, responseParseFailures: 0 }));
  } finally { wire.mockRestore(); trace.mockRestore(); }
});
