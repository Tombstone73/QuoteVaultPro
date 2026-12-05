import { expect, jest, test } from "@jest/globals";
import { assistantContextEnvelopeSchema } from "@shared/assistantContracts";
import type { AssistantOperatorDecisionProvider } from "../services/assistant/operatorRuntime";
import type { AssistantToolAdapters } from "../services/assistant/toolRegistry";

jest.unstable_mockModule("../db", () => ({ db: {}, pool: {}, hasQuoteAttachmentPagesTable: () => false, hasPageCountStatusColumn: () => false }));
let reads: AssistantToolAdapters;
jest.unstable_mockModule("../services/assistant/assistantToolAdapters", () => ({ createStage2AssistantToolAdapters: () => reads }));
const { AssistantService } = await import("../services/assistant/assistantService");
const { createAssistantOrderSearchTool } = await import("../services/assistant/orderSearchTools");

test("reopened turns answer from the latest scoped order list; a retired preparation cannot turn that evidence into a review", async () => {
  const scope = { organizationId: "shop-a", userId: "staff-a" };
  const actor = { userId: scope.userId, email: null, userAgent: null, ipAddress: null, permissions: ["assistant.internal_staff", "assistant.production.intake_line_items"] };
  const context = assistantContextEnvelopeSchema.parse({ contextVersion: "v1", route: "/orders", pageTitle: "Orders", capturedAt: new Date().toISOString(), unsavedChanges: false });
  const conversation = { ...scope, id: "fixture-chat", status: "active", operatorMode: "model_driven_v1", messages: [] as any[] };
  const repo = {
    getConversation: async () => structuredClone(conversation),
    withTurnReservation: async (_scope: unknown, fn: (signal: AbortSignal) => Promise<unknown>) => fn(new AbortController().signal),
    createFoundationTurn: async (input: any) => {
      const turnId = `turn-${conversation.messages.length / 2}`;
      const common = { turnId, conversationId: conversation.id, createdAt: new Date(), correlationId: input.correlationId };
      const userMessage = { ...common, id: `${turnId}-u`, role: "user", content: input.message };
      const assistantMessage = { ...common, id: `${turnId}-a`, role: "assistant", content: input.response, cleanEvidence: input.cleanEvidence, structuredCards: input.structuredCards };
      conversation.messages.push(userMessage, assistantMessage);
      return { conversation, turnId, correlationId: input.correlationId, userMessage, assistantMessage, status: input.status };
    },
  };
  const getAllOrdersPaginated = jest.fn(async (org: string, { customerId, pageSize }: { customerId: string; pageSize: number }) => {
    const items = org !== scope.organizationId ? [] : [1, 2].map(n => ({ id: `key-${customerId}-${n}`, orderNumber: `${customerId}-${n}`, status: "new", total: n, state: "open", createdAt: new Date(), customer: { id: customerId, companyName: customerId } }));
    return { items, page: 1, pageSize, totalPages: 1, totalCount: items.length, hasNext: false, hasPrev: false };
  });
  reads = { "orders.search": createAssistantOrderSearchTool({ getAllOrdersPaginated } as never) };
  const followup = "Tell me more about the second one.";
  const goals = ["List customer A's orders", followup, "List customer B's orders", followup, "Put that order into production."];
  const answers = ["A-1, A-2", "A-2: new", "B-1, B-2", "B-2: new", "No production review is available."];
  const dispatch = (operation: string, args: Record<string, unknown>) => ({ kind: "call_tools", calls: [{ toolName: "application.dispatch", arguments: { operation, arguments: args } }] });
  for (const [turn, goal] of goals.entries()) {
    const decide: AssistantOperatorDecisionProvider['decide'] = async ({ observations, trustedObservations, conversationMessages }) => {
      if (goal.startsWith("List")) {
        if (!observations.length) return dispatch("orders.search", { customerId: turn === 0 ? "A" : "B", state: "open" });
        const data = observations[0].result?.data as { orders: { orderNumber: string }[] };
        return { kind: "complete", response: data.orders.map(row => row.orderNumber).join(", ") };
      }
      const latest = trustedObservations?.filter(o => o.toolName === "orders.search").at(-1)?.data as { orders: { orderId: string; orderNumber: string; status: string }[] };
      const second = latest.orders[1];
      if (goal === followup) {
        expect(conversationMessages?.at(-1)?.content).toContain(second.orderNumber);
        return { kind: "complete", response: `${second.orderNumber}: ${second.status}` };
      }
      if (!observations.length) return dispatch("production.intake_line_items", { orderId: second.orderId });
      expect(observations[0]).toMatchObject({ status: "rejected" });
      return { kind: "complete", response: "No production review is available." };
    };
    const service = new AssistantService(repo as never, { getCapabilities: async () => ({ enabled: true, toolsEnabled: true }) }, () => ({ decide }), { resolveProvider: async () => ({ enabled: true, provider: "openai", model: "gpt-4o-mini" }) } as never);
    const result = await service.createTurn(scope, conversation.id, actor, { message: goal, context, attachmentIds: [] });
    expect(result.status).toBe("responded");
    expect(result.assistantMessage.content).toBe(answers[turn]);
    expect(result.assistantMessage.structuredCards).not.toContainEqual(expect.objectContaining({ kind: "action_proposal" }));
  }
  expect(getAllOrdersPaginated.mock.calls.map(([org, { customerId }]) => [org, customerId])).toEqual([[scope.organizationId, "A"], [scope.organizationId, "B"]]);
});
