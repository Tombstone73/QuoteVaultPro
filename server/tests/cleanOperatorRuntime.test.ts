import { expect, jest, test } from "@jest/globals";
import type { AssistantOperatorTrustedContext, AssistantOperatorToolExecutor } from "../services/assistant/operatorRuntime";

process.env.DATABASE_URL ??= "postgresql://readonly:readonly@127.0.0.1:1/quotevault_test";
const input = {
  goal: "Inspect this item", taskId: "fixture", trustedContext: {
    activeAttachmentIds: ["current-file"], context: { pageTitle: "Current page" },
    scope: { organizationId: "private-tenant", userId: "private-user" }, permissions: ["private-grant"],
    task: { domain: "products", entityReferences: [], businessContext: { taskType: "legacy-sentinel" }, trustedObservations: [{ toolName: "fixture.read", capturedAt: "2026-12-01T00:00:00Z", data: { previousRecord: "scoped-continuity" } }] },
  } as unknown as AssistantOperatorTrustedContext,
};
const name = "application.dispatch";
const catalog = () => [{ name, description: "Dispatch a capability", inputSchema: { type: "object", properties: {} } }];
const call = { toolName: name, arguments: { operation: "fixture.read", arguments: {} } };

test.each(["responses", "chat"])("%s clean configured transport exposes only the gateway and generic clarification; binds the native result to its call", async surface => {
  const { CleanAssistantOperatorRuntime } = await import("../services/assistant/cleanOperatorRuntime");
  const { CleanAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
  const nativeCall = { name: "ph_0_application_dispatch", arguments: JSON.stringify(call.arguments) };
  const wire = jest.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(JSON.stringify(surface === "responses"
    ? { status: "completed", output: [{ type: "function_call", call_id: "pair-1", ...nativeCall }] }
    : { choices: [{ finish_reason: "tool_calls", message: { role: "assistant", tool_calls: [{ type: "function", id: "pair-1", function: nativeCall }] } }] })))
    .mockResolvedValueOnce(new Response(JSON.stringify(surface === "responses"
      ? { status: "completed", output: [{ type: "output_text", text: "The item is available." }] }
      : { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "The item is available." } }] })));
  try {
    const resolver = { resolveProvider: async () => ({ enabled: true, apiKey: "fixture", ...(surface === "responses"
      ? { provider: "openai_compatible", endpoint: "https://api.deepseek.com", model: "deepseek-flash" }
      : { provider: "openai", endpoint: "https://api.openai.com/v1", model: "gpt-4o-mini" }) }) };
    const execute = jest.fn<AssistantOperatorToolExecutor["execute"]>().mockResolvedValue({ toolName: "fixture.read", status: "succeeded",
      result: { status: "succeeded", data: { value: "released evidence" } } as any,
      presentation: { cards: [{ kind: "partial_result", title: "Private card", summary: "never send card contents", sourceLinks: [] }] } });
    const provider = new CleanAssistantOperatorDecisionProvider("fixture", undefined, resolver as any);
    const result = await new CleanAssistantOperatorRuntime(provider, { catalog, execute }).run(input);
    expect(result.status).toBe("completed");
    expect(result.observations[0].durationMs).toBeGreaterThanOrEqual(0);
    expect(execute).toHaveBeenCalledTimes(1);
    const [first, second] = wire.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    expect(first.tools.map((tool: any) => (tool.function ?? tool).name)).toEqual([nativeCall.name, "operator_ask_user"]);
    expect(JSON.stringify(first.tools)).not.toContain("materialCandidate");
    expect(JSON.stringify(first)).not.toMatch(/legacy-sentinel|products\.pbv2|private-tenant|private-user|private-grant/);
    expect(JSON.stringify(first)).toContain("current-file");
    expect(JSON.stringify(first)).toContain("scoped-continuity");
    expect(JSON.stringify(second)).not.toContain("never send card contents");
    const output = (second.input ?? second.messages).find((item: any) => item.type === "function_call_output" || item.role === "tool");
    expect(output.call_id ?? output.tool_call_id).toBe("pair-1");
    expect(JSON.parse(output.output ?? output.content)).toMatchObject({ status: "succeeded", data: { value: "released evidence" } });
  } finally { wire.mockRestore(); }
});

test("stops a batch at the first server-issued review without returning its payload to the model", async () => {
  const { CleanAssistantOperatorRuntime } = await import("../services/assistant/cleanOperatorRuntime");
  const decide = jest.fn(async () => ({ kind: "call_tools", calls: [call, call] }));
  const execute = jest.fn<AssistantOperatorToolExecutor["execute"]>().mockResolvedValue({ toolName: "fixture.prepare", status: "succeeded",
    presentation: { cards: [{ kind: "action_proposal", title: "Review", summary: "Review before confirmation.", sourceLinks: [], details: { token: "private" } }] } });
  const result = await new CleanAssistantOperatorRuntime({ decide }, { catalog, execute }).run(input);
  expect(result).toMatchObject({ status: "completed", response: "Review before confirmation." });
  expect(decide).toHaveBeenCalledTimes(1);
  expect(execute).toHaveBeenCalledTimes(1);
});

test("rejects an entire batch with an unoffered name and disallows more calls after exhaustion", async () => {
  const { CleanAssistantOperatorRuntime } = await import("../services/assistant/cleanOperatorRuntime");
  const execute = jest.fn<AssistantOperatorToolExecutor["execute"]>();
  const bad = { kind: "call_tools", calls: [call, { ...call, toolName: "not-offered" }] };
  const result = await new CleanAssistantOperatorRuntime({ decide: async () => bad }, { catalog, execute }).run(input);
  expect(result.status).toBe("failed");
  const decide = jest.fn<() => Promise<unknown>>().mockResolvedValueOnce({ kind: "continue" }).mockResolvedValueOnce({ kind: "call_tools", calls: [call] });
  const limited = await new CleanAssistantOperatorRuntime({ decide }, { catalog, execute }, 1).run(input);
  expect(limited.status).toBe("step_limit");
  expect(decide).toHaveBeenLastCalledWith(expect.objectContaining({ finalSynthesis: true, toolCatalog: [] }));
  expect(execute).not.toHaveBeenCalled();
});

test("cancellation after a model response prevents dispatch", async () => {
  const { CleanAssistantOperatorRuntime } = await import("../services/assistant/cleanOperatorRuntime");
  const controller = new AbortController();
  const execute = jest.fn<AssistantOperatorToolExecutor["execute"]>();
  const runtime = new CleanAssistantOperatorRuntime({ decide: async () => { controller.abort(); return { kind: "call_tools", calls: [call] }; } }, { catalog, execute });
  await expect(runtime.run({ ...input, signal: controller.signal })).rejects.toHaveProperty("name", "AbortError");
  expect(execute).not.toHaveBeenCalled();
});
