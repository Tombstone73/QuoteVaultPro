import { beforeEach, expect, jest, test } from "@jest/globals";
import { assistantContextEnvelopeSchema } from "@shared/assistantContracts";
import type { AssistantOperatorDecisionProvider, AssistantOperatorObservation } from "../services/assistant/operatorRuntime";

const scope = { organizationId: "fixture-shop", userId: "fixture-staff" };
const conversationId = "fixture-discovery";
const attachmentId = "00000000-0000-4000-8000-000000000042";
const purchasing = "purchasing.prepare_vendor_document";
const completion = "production.complete_job";
const staff = "assistant.internal_staff", purchasingGrant = "assistant.purchasing.attach_vendor_document";
const evidence = { documentTitle: "Invoice", vendorName: "Fixture Mill", invoiceRef: "F42", documentDate: null,
  poNumber: null, currency: "USD", subtotal: "3.00", tax: null, freight: null, total: "3.00", otherCharges: [],
  lines: [{ description: "Film", vendorSku: null, quantity: "1", unit: "roll", unitCost: "3.00", lineTotal: "3.00", excerpt: "1 roll Film 3.00" }] };
const text = "Fixture Mill Invoice F42 USD\n1 roll Film 3.00\nSubtotal 3.00 Total 3.00";
const original = jest.fn(async () => ({ buffer: Buffer.from(text), fileRecordId: "fixture-original", fileName: "invoice.txt", mimeType: "text/plain" }));
const readState = jest.fn(async () => null), saveState = jest.fn(async () => "fixture-review");
jest.unstable_mockModule("../db", () => ({ db: {}, pool: {}, hasQuoteAttachmentPagesTable: () => false, hasPageCountStatusColumn: () => false }));
jest.unstable_mockModule("../services/assistantImageAttachments", () => ({ assistantImageDto: jest.fn(), readAssistantOriginal: original,
  getAssistantImageRows: async () => [{ id: attachmentId }], loadAssistantProviderAttachmentContext: async () => ({ images: [], documents: [text] }) }));
jest.unstable_mockModule("../services/assistant/vendorPurchasingStore", () => ({ readPurchasingState: readState, savePurchasingState: saveState,
  purchasingCatalog: { vendors: async () => [], materials: async () => [], orders: async () => [] } }));
beforeEach(() => { jest.clearAllMocks(); });

const list = { toolName: "application.operations", arguments: {} };
const prepare = { toolName: "application.prepare_change", arguments: { operation: purchasing, arguments: { mode: "extract", attachmentId, evidence } } };
const context = assistantContextEnvelopeSchema.parse({ contextVersion: "v1", route: "/", pageTitle: "Home", capturedAt: "2026-12-01T00:00:00Z", unsavedChanges: false });

async function conversation(permissions: string[]) {
  const { AssistantService } = await import("../services/assistant/assistantService");
  const messages: any[] = [];
  const row = { ...scope, id: conversationId, status: "active", messages };
  let task: any;
  const repo = { getConversation: async () => structuredClone(row), getLatestAssistantMessage: async () => messages.at(-1) ?? null,
    createFoundationTurn: async (input: any) => {
      const turnId = `turn-${messages.length / 2 + 1}`;
      const common = { turnId, conversationId, correlationId: input.correlationId, createdAt: new Date() };
      const userMessage = { ...common, id: `${turnId}-u`, role: "user", content: input.message };
      const assistantMessage = { ...common, id: `${turnId}-a`, role: "assistant", content: input.response, provider: input.provider, structuredCards: input.structuredCards };
      messages.push(userMessage, assistantMessage);
      return { ...common, status: input.status, conversation: row, userMessage, assistantMessage };
    } };
  const tasks = { getActive: async () => task ?? null, create: async (input: any) => task = { ...input, id: "fixture-task", status: "active", entityReferences: [], semanticChanges: {}, missingInformation: [] },
    update: async ({ patch }: any) => Object.assign(task, patch) };
  const resolver = { resolveProvider: async () => ({ enabled: true, provider: "openai", model: "fixture", apiKey: "fixture", endpoint: "https://fixture.invalid" }) };
  return async (message: string, attachmentIds: string[], calls: { toolName: string; arguments: Record<string, unknown> }[]) => {
    const observed: AssistantOperatorObservation[] = [];
    const provider: AssistantOperatorDecisionProvider = { decide: async ({ step, observations }) => {
      observed.splice(0, observed.length, ...observations);
      return step <= calls.length ? { kind: "call_tools", calls: [calls[step - 1]!] } : { kind: "complete", response: "Discovery checked." };
    } };
    const service = new AssistantService(repo as any, { getCapabilities: async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true }) },
      undefined, undefined, undefined, undefined, undefined, () => provider, tasks, undefined, undefined, resolver as any);
    await service.createTurn(scope, conversationId, { userId: scope.userId, email: null, ipAddress: null, userAgent: null, permissions }, { message, context, attachmentIds });
    return observed;
  };
}

test("the same staff conversation discovers upload guidance, then prepares with the uploaded original", async () => {
  const turn = await conversation([staff, purchasingGrant, "assistant.production.update_job_status"]);
  const before = await turn("Can you review a vendor invoice if I upload it?", [], [list]);
  expect(before).toHaveLength(1);
  expect(before[0]).toMatchObject({ status: "succeeded", result: { data: { operations: expect.arrayContaining([
    expect.objectContaining({ name: purchasing, availability: "needs_input", missingInput: expect.stringMatching(/upload|attach/i) }),
    expect.objectContaining({ name: completion, availability: "needs_input", missingInput: expect.stringMatching(/order/i) }),
  ]) } } });
  expect(readState).not.toHaveBeenCalled();
  expect(original).not.toHaveBeenCalled();
  expect(saveState).not.toHaveBeenCalled();

  const after = await turn("Review this uploaded vendor invoice.", [attachmentId], [list, prepare]);
  expect(after[0]).toMatchObject({ result: { data: { operations: expect.arrayContaining([expect.objectContaining({ name: purchasing, availability: "ready" })]) } } });
  expect(after[1]).toMatchObject({ toolName: prepare.toolName, status: "succeeded", result: { data: { source: evidence, requiresGo: false } } });
  expect(original).toHaveBeenCalledWith({ ...scope, conversationId }, attachmentId);
  expect(saveState).toHaveBeenCalledWith({ ...scope, conversationId }, 0, expect.objectContaining({ review: null, source: evidence }));
});

test("requesting preparation with an unuploaded ID cannot enter the purchasing binding", async () => {
  const turn = await conversation([staff, purchasingGrant]);
  const [blocked] = await turn("Prepare a purchasing review.", [], [prepare]);
  expect(blocked).toMatchObject({ status: "rejected", warning: expect.stringMatching(/upload|attach/i) });
  expect(readState).not.toHaveBeenCalled();
  expect(original).not.toHaveBeenCalled();
  expect(saveState).not.toHaveBeenCalled();
});

test.each([[staff], [purchasingGrant]].map(permissions => ({ permissions })))("denied discovery and preparation with only $permissions", async ({ permissions }) => {
  const turn = await conversation(permissions);
  const [listed, prepared] = await turn("Review my vendor invoice.", [attachmentId], [list, prepare]);
  expect(listed).toMatchObject({ status: "succeeded", result: { data: { operations: expect.not.arrayContaining([expect.objectContaining({ name: purchasing })]) } } });
  expect(prepared).toMatchObject({ toolName: prepare.toolName, status: "rejected" });
  expect(readState).not.toHaveBeenCalled();
  expect(original).not.toHaveBeenCalled();
  expect(saveState).not.toHaveBeenCalled();
});
