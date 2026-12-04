import { describe, expect, jest, test } from "@jest/globals";
import { AiProviderResponseError } from "../services/ai/providers/AiProviderAdapter";

process.env.DATABASE_URL ??= "postgresql://readonly:readonly@127.0.0.1:1/quotevault_test";

describe("ConfiguredAssistantOperatorDecisionProvider", () => {
  test.each<[AiProviderResponseError["kind"], number | null, string]>([
    ["network_failure", null, "unknown"], ["internal_error", null, "unknown"], ["malformed_response_json", null, "parse_failed"],
    ["http_failure", 503, "received"], ["authentication_failure", 401, "received"], ["rate_limit", 429, "received"],
    ["empty_response", null, "empty"], ["truncated_output", null, "received"], ["malformed_response", null, "parse_failed"],
  ])("reports the adapter's %s without exposing its message", async (kind, status, responseState) => {
    const { ConfiguredAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const provider = new ConfiguredAssistantOperatorDecisionProvider("org", { generateJson: async () => { throw new AiProviderResponseError({ kind, status, message: "private error content" }); } } as any,
      { resolveProvider: async () => ({ enabled: true, provider: "openai_compatible", endpoint: "https://provider.test", apiKey: "fixture", model: "test" }) } as any);
    const onTerminalFailure = jest.fn();
    const result = await provider.decide({ goal: "test", taskId: "task", step: 1, remainingSteps: 2, toolCatalog: [], observations: [], safeWorkingSummary: null, onTerminalFailure });
    expect(onTerminalFailure.mock.calls).toEqual([[{ kind, responseState }]]);
    expect(JSON.stringify(result)).not.toContain("private error content");
  });

  test("resolver exception is classified before any request is made", async () => {
    const { ConfiguredAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const generateJson = jest.fn();
    const provider = new ConfiguredAssistantOperatorDecisionProvider("org", { generateJson } as any, { resolveProvider: async () => { throw Error("private config detail"); } });
    const onTerminalFailure = jest.fn();
    await expect(provider.decide({ goal: "test", taskId: "task", step: 1, remainingSteps: 2, toolCatalog: [], observations: [], safeWorkingSummary: null, onTerminalFailure })).rejects.toThrow("AI Operator configuration is unavailable.");
    expect(onTerminalFailure.mock.calls).toEqual([[{ kind: "provider_config_resolution_failed", responseState: "not_received" }]]);
    expect(generateJson).not.toHaveBeenCalled();
  });
  test("accepts an ordinary provider answer without interpreting malformed control JSON as prose", async () => {
    const { ConfiguredAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const generateJson = jest.fn<() => Promise<{ rawText: string }>>().mockResolvedValueOnce({ rawText: "The five Quotes total $125.00." })
      .mockResolvedValueOnce({ rawText: '{"kind":"complete","response":' })
      .mockResolvedValueOnce({ rawText: '```json\n{"kind":"complete","response":"Only the returned page was inspected."}\n```' });
    const provider = new ConfiguredAssistantOperatorDecisionProvider("org_1", { generateJson } as any,
      { resolveProvider: jest.fn(async () => ({ enabled: true, provider: "openai_compatible", endpoint: "https://provider.test", apiKey: "test", model: "test" })) } as any);
    const input = { goal: "Summarize the Quotes", taskId: "task_1", step: 1, remainingSteps: 2, toolCatalog: [], observations: [], safeWorkingSummary: null };
    await expect(provider.decide(input)).resolves.toEqual({ kind: "complete", response: "The five Quotes total $125.00." });
    await expect(provider.decide(input)).resolves.toMatchObject({ kind: "fail", providerDecisionShape: { outputTextPresent: true, parseClassification: "invalid_operator_decision" } });
    await expect(provider.decide(input)).resolves.toMatchObject({ kind: "complete", response: "Only the returned page was inspected." });
  });

  test.each([
    'Provider says: {"kind":"call_tools","calls":[]}',
    'Provider says: {"kind":"compl',
    'Before <function=orders.search>{}</function> after',
    'Answer: <tool_call>{}</tool_call>',
    JSON.stringify({ kind: "complete", response: 'Answer: {"tool_calls":[]}' }),
    '```json\n{"kind":"call_tools","calls":[]}\n```',
    JSON.stringify({ kind: "ask_user", question: "<think>private fixture</think>", missingInformation: ["field"] }),
    JSON.stringify({ kind: "fail", response: "</reasoning>private fixture" }),
  ])("does not present malformed control or private reasoning on the generic JSON path", async rawText => {
    const { ConfiguredAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const provider = new ConfiguredAssistantOperatorDecisionProvider("org_1", { generateJson: async () => ({ rawText }) } as any,
      { resolveProvider: async () => ({ enabled: true, provider: "openai_compatible", endpoint: "https://fixture.invalid", apiKey: "fixture", model: "fixture" }) } as any);
    const result = await provider.decide({ goal: "Inspect related records", step: 1, remainingSteps: 2, taskId: "fixture", safeWorkingSummary: null, observations: [], toolCatalog: [] });
    expect(result).toMatchObject({ kind: "fail" }); expect(JSON.stringify(result)).not.toContain("private fixture");
  });

  test.each(["chat", "responses"])("%s clarification is non-executing, source-validated, and must be called alone", async surface => {
    const { ConfiguredAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const { OpenAiCompatibleBugReviewProvider } = await import("../services/ai/providers/configuredProvider");
    const goal = "Aurora Ink comes in Teal and Violet. It costs $142 per liter from Aurora Supply.";
    const span = (value: string) => ({ start: goal.indexOf(value), end: goal.indexOf(value) + value.length });
    const field = (value: string) => ({ value, span: span(value) });
    const materialCandidate = { familyName: field("Aurora Ink"), dimension: { key: "color", displayName: { value: "Color", span: span("comes in Teal and Violet") } }, colors: [field("Teal"), field("Violet")], supplier: field("Aurora Supply"), price: { amount: 142, unit: "liter", span: span("$142 per liter") }, sku: null };
    const args = { question: "Prepare this material family?", missingInformation: ["confirmation"], clarification: { kind: "binary_confirmation" }, materialCandidate };
    const config = surface === "chat" ? { provider: "openai", endpoint: "https://api.openai.com/v1", model: "gpt-4o-mini" } : { provider: "openai_compatible", endpoint: "https://api.deepseek.com", model: "deepseek-flash" };
    const provider = new ConfiguredAssistantOperatorDecisionProvider("fixture", new OpenAiCompatibleBugReviewProvider(), { resolveProvider: async () => ({ ...config, enabled: true, apiKey: "fixture" }) } as any);
    const input = { taskId: "fixture", goal, observations: [], step: 1, remainingSteps: 2, safeWorkingSummary: null, toolCatalog: [{ name: "quotes.search", description: "Search quotes" }] };
    const call = (name: string, id: string, parameters: unknown) => surface === "chat" ? { type: "function", id, function: { name, arguments: JSON.stringify(parameters) } } : { type: "function_call", name, call_id: id, arguments: JSON.stringify(parameters) };
    const ask = (parameters: unknown) => call("operator_ask_user", "ask-1", parameters);
    const wire = jest.spyOn(global, "fetch");
    try {
      for (const [calls, expected] of [
        [[ask(args)], { kind: "ask_user", ...args }],
        [[ask({ ...args, materialCandidate: { ...materialCandidate, price: { ...materialCandidate.price, amount: 1 } } })], { kind: "fail" }],
        [[ask({ ...args, missingInformation: [] })], { kind: "fail" }],
        [[call("ph_0_quotes_search", "app-1", {}), ask(args)], { kind: "fail" }],
      ] as const) {
        wire.mockResolvedValue(new Response(JSON.stringify(surface === "chat" ? { choices: [{ finish_reason: "tool_calls", message: { role: "assistant", tool_calls: calls } }] } : { status: "completed", output: calls })));
        await expect(provider.decide(input)).resolves.toMatchObject(expected);
      }
      const tools = JSON.parse(String(wire.mock.calls[0][1]?.body)).tools;
      expect(tools.map((tool: any) => (tool.function ?? tool).name)).toEqual(["ph_0_quotes_search", "operator_ask_user"]);
      expect(wire).toHaveBeenCalledTimes(4);
      wire.mockResolvedValue(new Response(JSON.stringify(surface === "chat" ? { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "No changes made." } }] } : { status: "completed", output: [{ type: "output_text", text: "No changes made." }] })));
      await expect(provider.decide({ ...input, finalSynthesis: true })).resolves.toEqual({ kind: "complete", response: "No changes made." });
      expect(JSON.parse(String(wire.mock.calls[4][1]?.body)).tools).toBeUndefined();
    } finally { wire.mockRestore(); }
  });
  test.each([false, true])("transports latest persisted role refusal across provider recreation (Responses=%s)", async (responses) => {
    const { ConfiguredAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const conversationMessages = [
      { role: "user" as const, content: "Show Coroplast pricing configuration." },
      { role: "assistant" as const, content: "Coroplast has configured pricing. No changes have been made." },
      { role: "user" as const, content: "Promote user Zayne to owner permissions." },
      { role: "assistant" as const, content: "I cannot change staff roles. This is intentionally AI-ineligible, not a Product GO restriction." },
    ];
    const generate = jest.fn(async (request: any) => {
      expect(request.conversationMessages).toEqual(conversationMessages);
      expect(request.system).toContain("latest explicit topic and immediate follow-up");
      expect(JSON.parse(request.user).goal).toBe("Are you not promoting him because of a rule or because you don't have the ability?");
      return { rawText: JSON.stringify({ kind: "complete", response: "An intentional AI eligibility restriction excludes staff role changes." }), requestMetadata: {} };
    });
    // A newly constructed provider represents reopening the persisted conversation;
    // continuity must not depend on a previous in-memory provider instance.
    const provider = new ConfiguredAssistantOperatorDecisionProvider("org_1", { generateJson: generate, generateOperatorDecision: generate } as any,
      { resolveProvider: jest.fn(async () => ({ enabled: true, provider: "openai_compatible", endpoint: responses ? "https://api.deepseek.com/chat/completions" : "https://provider.test", apiKey: "test", model: responses ? "deepseek-v4-flash" : "test" })) } as any);
    expect(await provider.decide({ goal: "Are you not promoting him because of a rule or because you don't have the ability?", taskId: "task_old_product", step: 1, remainingSteps: 2, toolCatalog: [], observations: [], safeWorkingSummary: "Retained Coroplast task", conversationMessages,
      task: { id: "task_old_product", domain: "products", canonicalProductIntentProposalId: null, entityReferences: [{ type: "product", id: "coroplast" }] },
    })).toMatchObject({ kind: "complete", response: expect.stringContaining("staff role changes") });
    expect(generate).toHaveBeenCalledTimes(1);
  });

  test("passes retained trusted observations to the provider for a direct follow-up answer", async () => {
    const { ConfiguredAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const generateJson = jest.fn(async (request: any) => {
      expect(request.system).toContain("A direct complete response is a first-class outcome");
      expect(request.system).toContain("Treat a user's requested presentation as part of the goal");
      expect(request.system).toContain("If multiple records share the extreme value");
      expect(request.system).toContain("PrintersHero is not read-only");
      expect(request.system).toContain("standalone request naming one product and asking for its current pricing");
      expect(request.system).toContain("Pass the business arguments to application.prepare_change");
      expect(request.system).toContain("businessContext.recoveredOperationContracts");
      expect(request.system).toContain("recentCompletedTurn is the bounded result");
      expect(request.system).toContain("canonical role-change adapter");
      expect(request.system).toContain("application authorization");
      expect(request.system).toContain("analytics.customer_balance");
      expect(request.system).toContain("Zero production jobs does not mean zero production-ready line items");
      const body = JSON.parse(request.user);
      expect(body.goal).toBe("all 5");
      expect(body.observations).toEqual([]);
      expect(body.activeTask.trustedObservations).toEqual([expect.objectContaining({
        toolName: "quotes.search",
        data: expect.objectContaining({ totalMatchingQuotes: 5 }),
      })]);
      expect(body.activeTask.businessContext).toMatchObject({
        taskType: "quote_investigation",
        businessStateSummary: "Five open quotes found.",
        unresolvedDecisions: [{ item: "quote selection" }],
        recentOperations: ["quotes.search"],
        trustedSelections: [{ field: "customer", label: "Acme", provenance: "trusted_read" }],
        readiness: "needs_input",
      });
      return { rawText: JSON.stringify({ kind: "complete", response: "**QT-1**\nCustomer: Acme\n\n**QT-2**\nCustomer: Beta" }) };
    });
    const provider = new ConfiguredAssistantOperatorDecisionProvider(
      "org_1",
      { generateJson } as any,
      { resolveProvider: jest.fn(async () => ({ enabled: true, provider: "openai_compatible", endpoint: "https://provider.test", apiKey: "test", model: "test" })) } as any,
    );

    const decision = await provider.decide({
      goal: "all 5",
      taskId: "task_quotes",
      step: 1,
      remainingSteps: 3,
      toolCatalog: [],
      observations: [],
      safeWorkingSummary: "Found five open quotes.",
      task: {
        id: "task_quotes",
        domain: "quotes",
        canonicalProductIntentProposalId: null,
        businessContext: {
          taskType: "quote_investigation", businessStateSummary: "Five open quotes found.",
          unresolvedDecisions: [{ item: "quote selection" }], recentOperations: ["quotes.search"],
          trustedSelections: [{ field: "customer", label: "Acme", provenance: "trusted_read" }], readiness: "needs_input",
          constraints: ["Use registered tools only."], capabilities: ["quotes.search"],
        },
        entityReferences: [],
        trustedObservations: [{
          toolName: "quotes.search",
          data: { totalMatchingQuotes: 5, quotes: [{ quoteNumber: "QT-1" }] },
          capturedAt: "2026-08-07T12:00:00.000Z",
        }],
        missingInformation: [],
      },
    });

    expect(decision).toEqual({ kind: "complete", response: "**QT-1**\nCustomer: Acme\n\n**QT-2**\nCustomer: Beta" });
    expect(generateJson).toHaveBeenCalledTimes(1);
    expect(generateJson.mock.calls[0]?.[0]).toMatchObject({ timeoutMs: 120000, timeoutUseCase: "assistant_operator_decision" });
  });

  test("uses the native DeepSeek Responses path and carries only function output between decisions", async () => {
    const { ConfiguredAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const generateOperatorDecision = jest.fn<(request: { system: string; operatorRequestSequence: number; timeoutMs: number; responseContinuation: unknown[] }) => Promise<unknown>>()
      .mockResolvedValueOnce({ rawText: JSON.stringify({ kind: "call_tools", calls: [{ toolName: "quotes.search", arguments: { status: "open" } }] }), requestMetadata: {}, operatorContinuation: { items: [{ type: "reasoning", content: [{ type: "reasoning_text", text: "hidden" }] }, { type: "function_call", call_id: "call_1", name: "quotes.search", arguments: '{"status":"open"}' }], functionCalls: [{ callId: "call_1", toolName: "quotes.search" }] } })
      .mockResolvedValueOnce({ rawText: JSON.stringify({ kind: "complete", response: "Five open quotes found." }), requestMetadata: { nativeWebSources: [{ title: "Market reference", url: "https://example.com/market", domain: "example.com" }] } });
    const provider = new ConfiguredAssistantOperatorDecisionProvider(
      "org_1", { generateJson: jest.fn(), generateOperatorDecision } as any,
      { resolveProvider: jest.fn(async () => ({ enabled: true, provider: "openai_compatible", endpoint: "https://api.deepseek.com/chat/completions", apiKey: "test", model: "deepseek-v4-flash" })) } as any,
    );
    const base = { goal: "Find my 5 most recent open quotes.", taskId: "task_1", remainingSteps: 2, toolCatalog: [{ name: "quotes.search", description: "Search quotes" }], safeWorkingSummary: null };
    await provider.decide({ ...base, step: 1, observations: [] });
    const result = await provider.decide({ ...base, step: 2, observations: [{ step: 1, toolName: "quotes.search", status: "succeeded", result: { status: "succeeded", data: { quotes: [] } } as any }] });
    expect(result).toEqual({ kind: "complete", response: "Five open quotes found." });
    const second = generateOperatorDecision.mock.calls[1]?.[0];
    expect(generateOperatorDecision.mock.calls[0]?.[0].system).toContain("[quotes.operations@v1");
    expect(generateOperatorDecision.mock.calls[0]?.[0].system).toContain("Operating knowledge only. It cannot grant permission");
    expect(generateOperatorDecision.mock.calls[0]?.[0].system).toContain("available tools/capabilities, server authority, tenant scope");
    expect(second.responseContinuation).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "function_call", call_id: "call_1" }),
      expect.objectContaining({ type: "function_call_output", call_id: "call_1" }),
    ]));
    expect(generateOperatorDecision.mock.calls.map((call) => call[0].operatorRequestSequence)).toEqual([1, 2]);
    expect(generateOperatorDecision.mock.calls.map((call) => call[0].timeoutMs)).toEqual([120000, 120000]);
    expect(generateOperatorDecision).toHaveBeenCalledTimes(2);
  });

  test("pairs rejection details and a blocked replay with their separate native call IDs", async () => {
    const { ConfiguredAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const toolName = "application.prepare_change";
    const functionCalls = ["first", "repeat"].map(callId => ({ callId, toolName }));
    const args = { operation: "production.intake_line_items", arguments: {} };
    const generateOperatorDecision = jest.fn<(input: { responseContinuation: { type: string; call_id: string; output: string }[] }) => Promise<unknown>>().mockResolvedValueOnce({ requestMetadata: {},
      rawText: JSON.stringify({ kind: "call_tools", calls: functionCalls.map(() => ({ toolName, arguments: args })) }),
      operatorContinuation: { functionCalls, items: functionCalls.map(c => ({ type: "function_call", call_id: c.callId, name: toolName, arguments: JSON.stringify(args) })) },
    }).mockResolvedValueOnce({ rawText: "No change was prepared.", requestMetadata: {} });
    const provider = new ConfiguredAssistantOperatorDecisionProvider("org", { generateOperatorDecision } as any,
      { resolveProvider: async () => ({ enabled: true, provider: "openai_compatible", endpoint: "https://api.deepseek.com/chat/completions", apiKey: "test", model: "deepseek-v4-flash" }) } as any);
    const base = { goal: "Prepare a review", taskId: "pair", remainingSteps: 2, toolCatalog: [{ name: toolName, description: "Prepare" }], safeWorkingSummary: null };
    await provider.decide({ ...base, step: 1, observations: [] });
    await provider.decide({ ...base, step: 2, observations: [
      { step: 1, toolName, status: "rejected", warning: "Choose a line.", validationIssuePaths: ["line"] },
      { step: 1, toolName, status: "rejected", warning: "Not attempted again." },
    ] });
    const outputs = generateOperatorDecision.mock.calls[1][0].responseContinuation.filter(item => item.type === "function_call_output");
    expect(outputs.map(item => [item.call_id, JSON.parse(item.output)])).toEqual([
      ["first", expect.objectContaining({ status: "rejected", warning: "Choose a line.", validationIssuePaths: ["line"] })],
      ["repeat", expect.objectContaining({ status: "rejected", warning: "Not attempted again." })],
    ]);
  });

  test("injects only selected bounded operating knowledge into the normal decision context", async () => {
    const { ConfiguredAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const generateJson = jest.fn(async (_request: { system: string }) => ({ rawText: JSON.stringify({ kind: "complete", response: "Ready." }) }));
    const provider = new ConfiguredAssistantOperatorDecisionProvider("org_1", { generateJson } as any, { resolveProvider: jest.fn(async () => ({ enabled: true, provider: "openai_compatible", endpoint: "https://provider.test", apiKey: "test", model: "test" })) } as any);
    await provider.decide({ goal: "Why can't this order ship?", taskId: "task_skills", step: 1, remainingSteps: 2, toolCatalog: [], observations: [], safeWorkingSummary: null, task: { id: "task_skills", domain: "orders", canonicalProductIntentProposalId: null, entityReferences: [], missingInformation: [] } });
    const system = generateJson.mock.calls[0]?.[0].system as string;
    expect(system).toContain("[orders.operations@v1");
    expect(system).toContain("[fulfillment.operations@v1");
    expect(system).not.toContain("[products.pbv2@v1");
    expect(system).not.toContain("[research.public@v1");
    expect(system).toContain("cannot grant permission");
  });

  test("converts a typed incomplete provider result into a useful safe failure", async () => {
    const { ConfiguredAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const provider = new ConfiguredAssistantOperatorDecisionProvider(
      "org_1", { generateJson: jest.fn(), generateOperatorDecision: jest.fn(async () => { throw new AiProviderResponseError({ kind: "truncated_output", message: "hidden provider detail" }); }) } as any,
      { resolveProvider: jest.fn(async () => ({ enabled: true, provider: "openai_compatible", endpoint: "https://api.deepseek.com/chat/completions", apiKey: "test", model: "deepseek-v4-flash" })) } as any,
    );

    await expect(provider.decide({ goal: "Research sidewalk vinyl.", taskId: "task_failure", step: 1, remainingSteps: 2, toolCatalog: [], observations: [], safeWorkingSummary: null }))
      .resolves.toEqual({ kind: "fail", response: "The AI provider reached its output limit before completing this request." });
  });

  test.each([
    ["Which overdue order has the highest total?", "orders.search"],
    ["Compare recently updated quotes", "quotes.search"],
  ])("rebuilds a rejected continuation from authorized evidence: %s", async (goal, toolName) => {
    const { ConfiguredAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const call = { toolName, arguments: {} };
    const generate = jest.fn<(request: { user: string; responseContinuation: unknown[]; repairAttempt: boolean }) => Promise<unknown>>()
      .mockResolvedValueOnce({ rawText: JSON.stringify({ kind: "call_tools", calls: [call] }), requestMetadata: {}, operatorContinuation: { items: [{ type: "function_call", call_id: "c", name: toolName, arguments: "{}" }], functionCalls: [{ callId: "c", toolName }] } })
      .mockRejectedValueOnce(new AiProviderResponseError({ kind: "http_failure", status: 413, message: "fixture" }))
      .mockResolvedValueOnce({ rawText: '{"kind":"complete","response":"Only the returned page was available."}', requestMetadata: {} });
    const provider = new ConfiguredAssistantOperatorDecisionProvider("org_1", { generateOperatorDecision: generate } as any, { resolveProvider: async () => ({ enabled: true, provider: "openai_compatible", endpoint: "https://api.deepseek.com", apiKey: "fixture", model: "deepseek-flash" }) } as any);
    const base = { goal, taskId: "fixture", remainingSteps: 2, toolCatalog: [{ name: toolName, description: "Search" }], safeWorkingSummary: null };
    await provider.decide({ ...base, step: 1, observations: [] });
    const data = { rows: ["fixture_record_1"], hasMore: true };
    const result = await provider.decide({ ...base, step: 2, observations: [{ step: 1, toolName, status: "succeeded", result: { status: "succeeded", data } as any }] });
    expect(result).toMatchObject({ kind: "complete" }); expect(generate).toHaveBeenCalledTimes(3);
    expect(generate.mock.calls.map(([request]) => request.repairAttempt)).toEqual([false, false, true]);
    const [first, recovered] = generate.mock.calls.slice(1).map(([request]) => request);
    expect(first.user).not.toContain("fixture_record_1");
    expect(JSON.stringify(first.responseContinuation)).toContain("fixture_record_1");
    expect(recovered.responseContinuation).toEqual([]);
    expect(JSON.parse(recovered.user).observations[0].result).toEqual(data);
  });

  test("retries one DeepSeek transport-protocol failure without exposing its control text", async () => {
    const { ConfiguredAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const generateOperatorDecision = jest.fn<(request: { operatorRequestSequence: number; repairAttempt: boolean }) => Promise<unknown>>()
      .mockRejectedValueOnce(new AiProviderResponseError({ kind: "provider_protocol_failure", message: "hidden DSML transport" }))
      .mockResolvedValueOnce({ rawText: JSON.stringify({ kind: "complete", response: "Banner results are ready." }), requestMetadata: {}, operatorContinuation: { items: [], functionCalls: [] } });
    const provider = new ConfiguredAssistantOperatorDecisionProvider(
      "org_1", { generateJson: jest.fn(), generateOperatorDecision } as any,
      { resolveProvider: jest.fn(async () => ({ enabled: true, provider: "openai_compatible", endpoint: "https://api.deepseek.com/chat/completions", apiKey: "test", model: "deepseek-v4-flash" })) } as any,
    );

    await expect(provider.decide({ goal: "Find banner products.", taskId: "task_retry", step: 3, remainingSteps: 2, toolCatalog: [], observations: [], safeWorkingSummary: null }))
      .resolves.toEqual({ kind: "complete", response: "Banner results are ready." });
    expect(generateOperatorDecision).toHaveBeenCalledTimes(2);
    expect(generateOperatorDecision.mock.calls.map((call) => call[0].operatorRequestSequence)).toEqual([1, 2]);
    expect(generateOperatorDecision.mock.calls.map((call) => call[0].repairAttempt)).toEqual([false, true]);
  });

  test("an oversized observation is explicitly omitted, not silently presented as a complete result", async () => {
    const { ConfiguredAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const generate = jest.fn<(request: { user: string }) => Promise<unknown>>().mockResolvedValue({ rawText: '{"kind":"complete","response":"A narrower read is needed."}', requestMetadata: {} });
    const provider = new ConfiguredAssistantOperatorDecisionProvider("org_1", { generateJson: generate } as any, { resolveProvider: async () => ({ enabled: true, provider: "openai", endpoint: "https://fixture.invalid", apiKey: "fixture", model: "fixture" }) } as any);
    await provider.decide({ goal: "Compare the catalog descriptions", step: 2, remainingSteps: 1, taskId: "fixture", safeWorkingSummary: null, toolCatalog: [], observations: [{ step: 1, toolName: "catalog.search", status: "succeeded", result: { status: "succeeded", data: { descriptions: ["x".repeat(34000)] } } as any }] });
    expect(JSON.parse(generate.mock.calls[0][0].user).observations[0].result).toMatchObject({ evidenceOmitted: true, arrayCoverage: { descriptions: { shown: 0, returned: 1 } } });
    const rows = Array.from({ length: 100 }, (_, id) => ({ id, description: "sample".repeat(100) }));
    await provider.decide({ goal: "Inspect dispatch records", step: 2, remainingSteps: 1, taskId: "fixture", safeWorkingSummary: null, toolCatalog: [], observations: [{ step: 1, toolName: "fixture.list", status: "succeeded", result: { status: "succeeded", data: { rows, hasMore: true } } as any }] });
    const projection = JSON.parse(generate.mock.calls[1][0].user).observations[0].result;
    expect(projection.partial.hasMore).toBe(true);
    expect(projection.arrayCoverage.rows).toEqual({ shown: projection.partial.rows.length, returned: 100 });
    expect(projection.partial.rows.length).toBeGreaterThan(0); expect(projection.partial.rows.length).toBeLessThan(100);
    expect(projection.partial.rows).toEqual(rows.slice(0, projection.partial.rows.length));
  });

  test("keeps a malformed or empty provider result as a safe failure", async () => {
    const { ConfiguredAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const provider = new ConfiguredAssistantOperatorDecisionProvider(
      "org_1", { generateJson: jest.fn(), generateOperatorDecision: jest.fn(async () => { throw new AiProviderResponseError({ kind: "empty_response", message: "empty", responseMetadata: { outputItemCount: 1, outputItemTypes: ["private fixture"], outputTextItemCount: 0, outputTextLengths: [], functionCallItemCount: 0, functionCallCount: 0, messageOutputTextPresent: false, finalTextLength: 0, responseStatus: "completed", terminalClassification: null, decisionDiscriminator: null, structuredDecisionPresent: false, parseClassification: "empty_response", controlProtocolDetected: false } }); }) } as any,
      { resolveProvider: jest.fn(async () => ({ enabled: true, provider: "openai_compatible", endpoint: "https://api.deepseek.com/chat/completions", apiKey: "test", model: "deepseek-v4-flash" })) } as any,
    );

    await expect(provider.decide({ goal: "Verify the active draft", taskId: "task_empty_provider", step: 1, remainingSteps: 2, toolCatalog: [], observations: [], safeWorkingSummary: null }))
      .resolves.toEqual(expect.objectContaining({ kind: "fail", response: "The AI provider did not return a usable response. Check any previously returned operation result before retrying.", providerDecisionShape: expect.objectContaining({ responseItemTypes: ["unknown"], functionCallItemCount: 0, outputTextItemCount: 0, decisionParseStage: "operator_decision_parse" }) }));
  });

  test("never returns provider control protocol as terminal assistant text", async () => {
    const { ConfiguredAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const provider = new ConfiguredAssistantOperatorDecisionProvider("org_1", { generateJson: jest.fn(), generateOperatorDecision: jest.fn(async () => ({ rawText: JSON.stringify({ kind: "complete", response: "<｜DSML｜tool_calls>" }), requestMetadata: {}, operatorContinuation: { items: [], functionCalls: [] } })) } as any, { resolveProvider: jest.fn(async () => ({ enabled: true, provider: "openai_compatible", endpoint: "https://api.deepseek.com/chat/completions", apiKey: "test", model: "deepseek-v4-flash" })) } as any);
    await expect(provider.decide({ goal: "Create product", taskId: "task_protocol", step: 1, remainingSteps: 15, toolCatalog: [], observations: [], safeWorkingSummary: null })).resolves.toEqual(expect.objectContaining({ kind: "fail", response: "The AI provider returned an unusable response. No application action was completed by this response.", providerDecisionShape: expect.objectContaining({ decisionParseStage: "operator_decision_parse" }) }));
  });

  test("rejects textual pricing calls without native call IDs or an allowed tool", async () => {
    const { ConfiguredAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const calls = Array.from({ length: 6 }, () => ({ toolName: "products.preview_draft_pricing", arguments: { scenarios: [{ squareFeet: 10 }] } }));
    const provider = new ConfiguredAssistantOperatorDecisionProvider("org_1", { generateJson: jest.fn(), generateOperatorDecision: jest.fn(async () => ({ rawText: JSON.stringify({ kind: "call_tools", calls }), requestMetadata: { requestSequence: 1 }, operatorContinuation: { items: [], functionCalls: [] } })) } as any, { resolveProvider: jest.fn(async () => ({ enabled: true, provider: "openai_compatible", endpoint: "https://api.deepseek.com/chat/completions", apiKey: "test", model: "deepseek-v4-flash" })) } as any);
    await expect(provider.decide({ goal: "Show six pricing scenarios", taskId: "task_six_calls", step: 1, remainingSteps: 15, toolCatalog: [], observations: [], safeWorkingSummary: null }))
      .resolves.toMatchObject({ kind: "fail" });
  });

  test("keeps a rejected provider decision's safe response shape", async () => {
    const { ConfiguredAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const provider = new ConfiguredAssistantOperatorDecisionProvider("org_1", { generateJson: jest.fn(), generateOperatorDecision: jest.fn(async () => ({
      rawText: JSON.stringify({ kind: "call_tools", calls: Array.from({ length: 13 }, () => ({ toolName: "products.get_pricing", arguments: {} })) }),
      requestMetadata: { outputItemCount: 13, outputItemTypes: ["function_call", "function_call"], functionCallCount: 13, functionArgumentDecodeSucceeded: true, messageOutputTextPresent: false, finalTextLength: 0, responseStatus: "completed", terminalClassification: "operator_decision", parseClassification: "function_calls", controlProtocolDetected: false },
      operatorContinuation: { items: [], functionCalls: [] },
    })) } as any, { resolveProvider: jest.fn(async () => ({ enabled: true, provider: "openai_compatible", endpoint: "https://api.deepseek.com/chat/completions", apiKey: "test", model: "deepseek-v4-flash" })) } as any);

    await expect(provider.decide({ goal: "Show six persisted pricing scenarios.", taskId: "task_pricing", step: 1, remainingSteps: 15, toolCatalog: [], observations: [], safeWorkingSummary: null }))
      .resolves.toEqual(expect.objectContaining({ kind: "fail", providerDecisionShape: expect.objectContaining({ responseItemCount: 13, functionCallCount: 13, outputTextPresent: false, decisionParseStage: "operator_decision_parse" }) }));
  });
});


test("on-demand page images reach the vision provider without entering serialized tool evidence", async () => {
  const { documentImages } = await import("../services/ai/documentImages");
  const { ConfiguredAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
  const image = { mimeType: "image/png", dataUrl: "data:image/png;base64,cGFnZQ==" };
  const generate = jest.fn(async (_request: unknown) => ({ rawText: '{"kind":"complete","response":"Page inspected."}', requestMetadata: {} }));
  const provider = new ConfiguredAssistantOperatorDecisionProvider("org_test", { generateOperatorDecision: generate } as any,
    { resolveProvider: async () => ({ enabled: true, provider: "openai_compatible", endpoint: "https://api.deepseek.com/chat/completions", apiKey: "fixture", model: "deepseek-flash" }) } as any);
  const observation = { step: 1, toolName: "attachments.inspect", status: "succeeded", result: { status: "succeeded", data: { pages: [5] } }, [documentImages]: [image] };
  await provider.decide({ goal: "Read page five", taskId: "fixture", step: 2, remainingSteps: 3, toolCatalog: [], observations: [observation] as any, safeWorkingSummary: null });
  const request = generate.mock.calls[0][0] as { currentImages: unknown; user: string };
  expect(request.currentImages).toEqual([image]);
  expect(request.user).not.toContain("data:image");
});
