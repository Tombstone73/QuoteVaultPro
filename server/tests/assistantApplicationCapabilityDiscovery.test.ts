import { expect, jest, test } from "@jest/globals";
import type { AssistantOperatorTrustedContext } from "../services/assistant/operatorRuntime";

jest.unstable_mockModule("../db", () => ({ db: {}, pool: {}, hasQuoteAttachmentPagesTable: () => false, hasPageCountStatusColumn: () => false }));
const { createCleanCapabilityGateway } = await import("../services/assistant/cleanCapabilityGateway");
const { OrganizationAssistantCapabilityResolver, getAssistantCapabilityProjection } = await import("../services/assistant/assistantCapabilities");
const { aiProviderResolver } = await import("../services/ai/aiProviderResolver");

test.each([{ grants: [] }, { grants: ["finance:read", "catalog.read", "assistant.quotes.update_draft", "assistant.orders.create"] }])("staff capability report matches every gateway discovery page for $grants", async ({ grants }) => {
  const permissions = ["assistant.internal_staff", ...grants];
  const context = { permissions } as AssistantOperatorTrustedContext;
  const gateway = createCleanCapabilityGateway({ vision: true });
  const operations: { name: string; kind: string }[] = [];
  let offset: number | null = 0;
  do {
    const response = await gateway.execute({ toolName: "application.discover", arguments: { offset }, context });
    const page = response.result!.data as { operations: typeof operations; nextOffset: number | null };
    operations.push(...page.operations);
    offset = page.nextOffset;
  } while (offset !== null);
  expect(await getAssistantCapabilityProjection(permissions)).toEqual({
    readTools: operations.filter(tool => tool.kind === "read").map(tool => tool.name),
    preparationTools: operations.filter(tool => tool.kind === "preparation").map(tool => tool.name),
  });
});

test("customer, product and pricing discovery rechecks the current grants", async () => {
  const gateway = createCleanCapabilityGateway({ vision: false });
  const staff = "assistant.internal_staff";
  const discover = async (query: string, permissions: string[]) => {
    const context = { scope: { organizationId: "org", userId: "staff" }, actor: { userId: "staff", email: null }, permissions, context: {}, correlationId: "fixture", conversationId: "fixture", goal: "discover" } as AssistantOperatorTrustedContext;
    const result = await gateway.execute({ toolName: "application.discover", arguments: { query }, context });
    expect(result.status).toBe("succeeded");
    return (result.result!.data as { operations: { name: string }[] }).operations.map(tool => tool.name);
  };
  for (const name of ["customers.get_summary", "products.get_summary", "products.get_pricing"]) {
    expect(await discover(name, [staff, "catalog.read", "finance.read"])).toContain(name);
    if (name.startsWith("products.")) expect(await discover(name, [staff])).not.toContain(name);
  }
});

test("product preparation reports a native field error and does not infer a target for a corrected edit", async () => {
  const gateway = createCleanCapabilityGateway({ vision: false });
  const operation = "products.apply_existing_operations";
  const context = { scope: { organizationId: "org", userId: "staff" }, actor: { userId: "staff", email: null }, permissions: ["assistant.internal_staff", "assistant.products.update_existing_product"], context: {}, correlationId: "product", conversationId: "chat", goal: "Update a product" } as AssistantOperatorTrustedContext;
  const dispatch = (workflowIntent: string) => gateway.execute({ toolName: "application.dispatch", arguments: { operation, arguments: { operations: [{ op: "update_product_configuration", changes: { workflowIntent } }] } }, context });
  expect(await dispatch("not-a-workflow")).toMatchObject({ status: "rejected", failureCode: "invalid_arguments", validationIssuePaths: expect.arrayContaining(["operations.0.changes.workflowIntent"]) });
  expect(await dispatch("standard_production")).toMatchObject({ status: "rejected", failureCode: "existing_product_target_unresolved" });
});

test("provider configuration never advertises web research to the clean operator", async () => {
  const resolve = jest.spyOn(aiProviderResolver, "resolveProvider").mockResolvedValue({ enabled: true, mode: "printershero_managed", provider: "openai_compatible", model: "fixture-model", endpoint: "https://provider.example.invalid/chat", apiKey: "fixture-not-secret", feature: "assistant", source: "printershero_managed_env", settings: null });
  const resolver = new OrganizationAssistantCapabilityResolver({ getSettings: async () => ({ isEnabled: true, assistantEnabled: true }) } as never);
  try {
    expect(await resolver.getCapabilities("org_fixture")).toMatchObject({ enabled: true, toolsEnabled: true, externalResearchEnabled: false });
    resolve.mockResolvedValueOnce({ enabled: false } as never);
    expect(await resolver.getCapabilities("org_fixture")).toMatchObject({ toolsEnabled: false, externalResearchEnabled: false });
    const disabled = new OrganizationAssistantCapabilityResolver({ getSettings: async () => ({ isEnabled: false, assistantEnabled: true }) } as never);
    expect(await disabled.getCapabilities("org_fixture")).toMatchObject({ enabled: false, externalResearchEnabled: false });
  } finally {
    resolve.mockRestore();
  }
});
