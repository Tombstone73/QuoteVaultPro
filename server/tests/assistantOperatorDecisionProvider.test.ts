import { describe, expect, jest, test } from "@jest/globals";
import { AiProviderResponseError } from "../services/ai/providers/AiProviderAdapter";

process.env.DATABASE_URL ??= "postgresql://readonly:readonly@127.0.0.1:1/quotevault_test";

describe("CleanAssistantOperatorDecisionProvider", () => {

  test("retains inspected inputs and discovery across a full DeepSeek continuation reset", async () => {
    const { CleanAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const tools = ["application.inspect", "application.discover", "application.dispatch", "application.dispatch"];
    const generateOperatorDecision = jest.fn<(request: { user: string; responseContinuation: unknown[] }) => Promise<unknown>>()
      .mockResolvedValueOnce({
        rawText: JSON.stringify({ kind: "call_tools", calls: tools.map(toolName => ({ toolName, arguments: {} })) }),
        requestMetadata: {},
        operatorContinuation: {
          items: tools.map((name, i) => ({ type: "function_call", call_id: String(i), name, arguments: "{}" })),
          functionCalls: tools.map((toolName, i) => ({ callId: String(i), toolName })),
        },
      })
      .mockResolvedValue({ rawText: JSON.stringify({ kind: "complete", response: "Checked." }), requestMetadata: {} });
    const provider = new CleanAssistantOperatorDecisionProvider("fixture", { generateOperatorDecision } as any,
      { resolveProvider: async () => ({ enabled: true, provider: "openai_compatible", endpoint: "https://api.deepseek.com", apiKey: "fixture", model: "deepseek-v4-flash" }) } as any);
    const base = { goal: "Check configuration", taskId: "retention", remainingSteps: 4,
      toolCatalog: [...new Set(tools)].map(name => ({ name, description: name })), safeWorkingSummary: null };
    await provider.decide({ ...base, step: 1, observations: [] });
    const spec = { name: "fixture.preview", inputSchema: { required: ["dimensions"] } };
    const page = { operations: [{ name: "fixture.create", kind: "preparation" }] };
    const observation = (toolName: string, data: object) => ({
      step: 1, toolName, status: "succeeded" as const, result: { status: "succeeded", data } as any,
    });
    const observations = [observation("application.inspect", spec), observation("application.discover", page),
      ...[1, 2].map(page => ({ ...observation("fixture.list", { page, text: "b".repeat(31980) }), gatewayToolName: "application.dispatch" }))];
    await provider.decide({ ...base, step: 2, observations });
    const request = generateOperatorDecision.mock.calls[1][0];
    expect(request.responseContinuation).toEqual([]);
    const sent = JSON.parse(request.user).observations;
    expect(sent[0].result).toEqual(spec);
    expect(sent[1].result).toEqual(page);
    expect(sent[2].result.evidenceOmitted).toBe(true);
    expect(sent[3].result.page).toBe(2);
    await provider.decide({ ...base, taskId: "other", step: 1, observations: [] });
    expect(JSON.parse(generateOperatorDecision.mock.calls[2][0].user).observations).toEqual([]);
  });

  test('initial provider request carries a sanitized native catalog before discovery', async () => {
    const { CleanAssistantOperatorDecisionProvider } = await import('../services/assistant/operatorDecisionProvider');
    const generateOperatorDecision = jest.fn(async (_request: unknown) => ({ rawText: JSON.stringify({kind:'complete',response:'Ready.'}), requestMetadata:{}, operatorContinuation:{items:[],functionCalls:[]} }));
    const provider = new CleanAssistantOperatorDecisionProvider('fixture', {generateOperatorDecision} as any,
      {resolveProvider:async()=>({enabled:true,provider:'openai_compatible',endpoint:'https://api.deepseek.com/chat/completions',apiKey:'synthetic',model:'deepseek-flash'})} as any);
    const operationCatalog=[{id:'fixture.authorized',kind:'read' as const,description:'Read fixture',input:'id:string'}];
    await provider.decide({goal:'Read fixture',taskId:'catalog',step:1,remainingSteps:3,toolCatalog:[{name:'application.dispatch',description:'Dispatch'}],operationCatalog,observations:[],safeWorkingSummary:null});
    const wire=generateOperatorDecision.mock.calls[0][0] as {user:string;toolCatalog:{name:string}[]};
    const initial=JSON.parse(wire.user);
    expect(initial.nativeOperations).toEqual(operationCatalog);
    expect(initial.observations).toEqual([]);
    expect(wire.toolCatalog.map(tool=>tool.name)).toEqual(['application.dispatch']);
    expect(wire.user).not.toContain('synthetic');
  });
  test.each<[AiProviderResponseError["kind"], number | null, string]>([
    ["network_failure", null, "unknown"], ["internal_error", null, "unknown"], ["malformed_response_json", null, "parse_failed"],
    ["http_failure", 503, "received"], ["authentication_failure", 401, "received"], ["rate_limit", 429, "received"],
    ["empty_response", null, "empty"], ["truncated_output", null, "received"], ["malformed_response", null, "parse_failed"],
  ])("reports the adapter's %s without exposing its message", async (kind, status, responseState) => {
    const { CleanAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const provider = new CleanAssistantOperatorDecisionProvider("org", { generateJson: async () => { throw new AiProviderResponseError({ kind, status, message: "private error content" }); } } as any,
      { resolveProvider: async () => ({ enabled: true, provider: "openai_compatible", endpoint: "https://provider.test", apiKey: "fixture", model: "test" }) } as any);
    const onTerminalFailure = jest.fn();
    const result = await provider.decide({ goal: "test", taskId: "task", step: 1, remainingSteps: 2, toolCatalog: [], observations: [], safeWorkingSummary: null, onTerminalFailure });
    expect(onTerminalFailure.mock.calls).toEqual([[{ kind, responseState }]]);
    expect(JSON.stringify(result)).not.toContain("private error content");
  });

  test("resolver exception is classified before any request is made", async () => {
    const { CleanAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const generateJson = jest.fn();
    const provider = new CleanAssistantOperatorDecisionProvider("org", { generateJson } as any, { resolveProvider: async () => { throw Error("private config detail"); } });
    const onTerminalFailure = jest.fn();
    await expect(provider.decide({ goal: "test", taskId: "task", step: 1, remainingSteps: 2, toolCatalog: [], observations: [], safeWorkingSummary: null, onTerminalFailure })).rejects.toThrow("AI Operator configuration is unavailable.");
    expect(onTerminalFailure.mock.calls).toEqual([[{ kind: "provider_config_resolution_failed", responseState: "not_received" }]]);
    expect(generateJson).not.toHaveBeenCalled();
  });
  test("accepts an ordinary provider answer without interpreting malformed control JSON as prose", async () => {
    const { CleanAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const generateJson = jest.fn<() => Promise<{ rawText: string }>>().mockResolvedValueOnce({ rawText: "The five Quotes total $125.00." })
      .mockResolvedValueOnce({ rawText: '{"kind":"complete","response":' })
      .mockResolvedValueOnce({ rawText: '```json\n{"kind":"complete","response":"Only the returned page was inspected."}\n```' });
    const provider = new CleanAssistantOperatorDecisionProvider("org_1", { generateJson } as any,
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
    const { CleanAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const provider = new CleanAssistantOperatorDecisionProvider("org_1", { generateJson: async () => ({ rawText }) } as any,
      { resolveProvider: async () => ({ enabled: true, provider: "openai_compatible", endpoint: "https://fixture.invalid", apiKey: "fixture", model: "fixture" }) } as any);
    const result = await provider.decide({ goal: "Inspect related records", step: 1, remainingSteps: 2, taskId: "fixture", safeWorkingSummary: null, observations: [], toolCatalog: [] });
    expect(result).toMatchObject({ kind: "fail" }); expect(JSON.stringify(result)).not.toContain("private fixture");
  });

  test.each(["chat", "responses"])("%s clarification is non-executing, source-validated, and must be called alone", async surface => {
    const { CleanAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const { OpenAiCompatibleBugReviewProvider } = await import("../services/ai/providers/configuredProvider");
    const goal = "Find the correct record.";
    const args = { question: "Which record?", missingInformation: ["record"] };
    const config = surface === "chat" ? { provider: "openai", endpoint: "https://api.openai.com/v1", model: "gpt-4o-mini" } : { provider: "openai_compatible", endpoint: "https://api.deepseek.com", model: "deepseek-flash" };
    const provider = new CleanAssistantOperatorDecisionProvider("fixture", new OpenAiCompatibleBugReviewProvider(), { resolveProvider: async () => ({ ...config, enabled: true, apiKey: "fixture" }) } as any);
    const input = { taskId: "fixture", goal, observations: [], step: 1, remainingSteps: 2, safeWorkingSummary: null, toolCatalog: [{ name: "quotes.search", description: "Search quotes" }] };
    const call = (name: string, id: string, parameters: unknown) => surface === "chat" ? { type: "function", id, function: { name, arguments: JSON.stringify(parameters) } } : { type: "function_call", name, call_id: id, arguments: JSON.stringify(parameters) };
    const ask = (parameters: unknown) => call("operator_ask_user", "ask-1", parameters);
    const wire = jest.spyOn(global, "fetch");
    try {
      for (const [calls, expected] of [
        [[ask(args)], { kind: "ask_user", ...args }],
        [[ask({ ...args, materialCandidate: {} })], { kind: "fail" }],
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
  test("uses the native DeepSeek Responses path and carries only function output between decisions", async () => {
    const { CleanAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const generateOperatorDecision = jest.fn<(request: { system: string; operatorRequestSequence: number; timeoutMs: number; responseContinuation: unknown[] }) => Promise<unknown>>()
      .mockResolvedValueOnce({ rawText: JSON.stringify({ kind: "call_tools", calls: [{ toolName: "quotes.search", arguments: { status: "open" } }] }), requestMetadata: {}, operatorContinuation: { items: [{ type: "reasoning", content: [{ type: "reasoning_text", text: "hidden" }] }, { type: "function_call", call_id: "call_1", name: "quotes.search", arguments: '{"status":"open"}' }], functionCalls: [{ callId: "call_1", toolName: "quotes.search" }] } })
      .mockResolvedValueOnce({ rawText: JSON.stringify({ kind: "complete", response: "Five open quotes found." }), requestMetadata: { nativeWebSources: [{ title: "Market reference", url: "https://example.com/market", domain: "example.com" }] } });
    const provider = new CleanAssistantOperatorDecisionProvider(
      "org_1", { generateJson: jest.fn(), generateOperatorDecision } as any,
      { resolveProvider: jest.fn(async () => ({ enabled: true, provider: "openai_compatible", endpoint: "https://api.deepseek.com/chat/completions", apiKey: "test", model: "deepseek-v4-flash" })) } as any,
    );
    const base = { goal: "Find my 5 most recent open quotes.", taskId: "task_1", remainingSteps: 2, toolCatalog: [{ name: "quotes.search", description: "Search quotes" }], safeWorkingSummary: null };
    await provider.decide({ ...base, step: 1, observations: [] });
    const result = await provider.decide({ ...base, step: 2, observations: [{ step: 1, toolName: "quotes.search", status: "succeeded", result: { status: "succeeded", data: { quotes: [] } } as any }] });
    expect(result).toEqual({ kind: "complete", response: "Five open quotes found." });
    const second = generateOperatorDecision.mock.calls[1]?.[0];
    expect(generateOperatorDecision.mock.calls[0]?.[0].system).toEqual(second.system);
    expect(second.responseContinuation).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "function_call", call_id: "call_1" }),
      expect.objectContaining({ type: "function_call_output", call_id: "call_1" }),
    ]));
    expect(generateOperatorDecision.mock.calls.map((call) => call[0].operatorRequestSequence)).toEqual([1, 2]);
    expect(generateOperatorDecision.mock.calls.map((call) => call[0].timeoutMs)).toEqual([120000, 120000]);
    expect(generateOperatorDecision).toHaveBeenCalledTimes(2);
  });

  test("DeepSeek receives generic unavailable-history status without a synthetic prior message", async () => {
    const { CleanAssistantOperatorDecisionProvider } = await import('../services/assistant/operatorDecisionProvider');
    const { OpenAiCompatibleBugReviewProvider } = await import('../services/ai/providers/configuredProvider');
    const wire = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify({status:'completed',output:[{type:'output_text',text:'An earlier reply is unavailable.'}]})));
    try {
      const provider = new CleanAssistantOperatorDecisionProvider('fixture', new OpenAiCompatibleBugReviewProvider(), {
        resolveProvider: async () => ({enabled:true,provider:'openai_compatible',endpoint:'https://api.deepseek.com',model:'deepseek-v4-flash',apiKey:'fixture'}),
      } as any);
      await expect(provider.decide({taskId:'fixture',goal:'Continue.',step:1,remainingSteps:2,safeWorkingSummary:null,observations:[],toolCatalog:[],
        priorReplyUnavailable:true,conversationMessages:[{role:'assistant',content:'An independent answer.'}]})).resolves.toMatchObject({response:'An earlier reply is unavailable.'});
      const body=JSON.parse(String(wire.mock.calls[0][1]?.body));
      expect(JSON.stringify(body.input)).toContain('An independent answer.');
      expect(body.input.find((item: {role?:string})=>item.role==='user').content).toEqual(expect.stringContaining('priorReplyUnavailable'));
    } finally { wire.mockRestore(); }
  });

  test("pairs rejection details and a blocked replay with their separate native call IDs", async () => {
    const { CleanAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const toolName = "application.prepare_change";
    const functionCalls = ["first", "repeat"].map(callId => ({ callId, toolName }));
    const args = { operation: "production.intake_line_items", arguments: {} };
    const generateOperatorDecision = jest.fn<(input: { responseContinuation: { type: string; call_id: string; output: string }[] }) => Promise<unknown>>().mockResolvedValueOnce({ requestMetadata: {},
      rawText: JSON.stringify({ kind: "call_tools", calls: functionCalls.map(() => ({ toolName, arguments: args })) }),
      operatorContinuation: { functionCalls, items: functionCalls.map(c => ({ type: "function_call", call_id: c.callId, name: toolName, arguments: JSON.stringify(args) })) },
    }).mockResolvedValueOnce({ rawText: "No change was prepared.", requestMetadata: {} });
    const provider = new CleanAssistantOperatorDecisionProvider("org", { generateOperatorDecision } as any,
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

  test("converts a typed incomplete provider result into a useful safe failure", async () => {
    const { CleanAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const provider = new CleanAssistantOperatorDecisionProvider(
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
    const { CleanAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const call = { toolName, arguments: {} };
    const generate = jest.fn<(request: { user: string; responseContinuation: unknown[]; repairAttempt: boolean }) => Promise<unknown>>()
      .mockResolvedValueOnce({ rawText: JSON.stringify({ kind: "call_tools", calls: [call] }), requestMetadata: {}, operatorContinuation: { items: [{ type: "function_call", call_id: "c", name: toolName, arguments: "{}" }], functionCalls: [{ callId: "c", toolName }] } })
      .mockRejectedValueOnce(new AiProviderResponseError({ kind: "http_failure", status: 413, message: "fixture" }))
      .mockResolvedValueOnce({ rawText: '{"kind":"complete","response":"Only the returned page was available."}', requestMetadata: {} });
    const provider = new CleanAssistantOperatorDecisionProvider("org_1", { generateOperatorDecision: generate } as any, { resolveProvider: async () => ({ enabled: true, provider: "openai_compatible", endpoint: "https://api.deepseek.com", apiKey: "fixture", model: "deepseek-flash" }) } as any);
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

  test("rebuilds a DeepSeek protocol failure from authorized observations without replaying the rejected continuation", async () => {
    const { CleanAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const generateOperatorDecision = jest.fn<(request: { operatorRequestSequence: number; repairAttempt: boolean; responseContinuation: unknown[]; user: string }) => Promise<unknown>>()
      .mockResolvedValueOnce({ rawText: JSON.stringify({kind:"call_tools",calls:[{toolName:"materials.list",arguments:{}}]}), requestMetadata:{}, operatorContinuation:{items:[{type:"function_call",call_id:"call_1",name:"ph_0_materials_list",arguments:"{}"}],functionCalls:[{callId:"call_1",toolName:"materials.list"}]} })
      .mockRejectedValueOnce(new AiProviderResponseError({ kind: "provider_protocol_failure", message: "hidden DSML transport" }))
      .mockResolvedValueOnce({ rawText: JSON.stringify({ kind: "complete", response: "Banner results are ready." }), requestMetadata: {}, operatorContinuation: { items: [], functionCalls: [] } });
    const provider = new CleanAssistantOperatorDecisionProvider(
      "org_1", { generateJson: jest.fn(), generateOperatorDecision } as any,
      { resolveProvider: jest.fn(async () => ({ enabled: true, provider: "openai_compatible", endpoint: "https://api.deepseek.com/chat/completions", apiKey: "test", model: "deepseek-v4-flash" })) } as any,
    );

    const base = {goal:"Find banner products.",taskId:"task_retry",remainingSteps:2,toolCatalog:[{name:"materials.list",description:"Read materials"}],safeWorkingSummary:null};
    await provider.decide({...base,step:1,observations:[]});
    await expect(provider.decide({ ...base, step: 2, observations: [{step:1,toolName:"materials.list",status:"succeeded",result:{status:"succeeded",data:{rows:[]}} as any}] }))
      .resolves.toEqual({ kind: "complete", response: "Banner results are ready." });
    expect(generateOperatorDecision).toHaveBeenCalledTimes(3);
    expect(generateOperatorDecision.mock.calls.map((call) => call[0].operatorRequestSequence)).toEqual([1, 2, 3]);
    expect(generateOperatorDecision.mock.calls.map((call) => call[0].repairAttempt)).toEqual([false, false, true]);
    expect(generateOperatorDecision.mock.calls[1]![0].responseContinuation.length).toBeGreaterThan(0);
    expect(generateOperatorDecision.mock.calls[2]![0].responseContinuation).toEqual([]);
    expect(JSON.parse(generateOperatorDecision.mock.calls[2]![0].user).observations[0].result).toEqual({rows:[]});
  });

  test("a new read-only turn can answer an empty lookup after substantial history and a failed reply", async () => {
    const { CleanAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const generateOperatorDecision = jest.fn<(request: {conversationMessages: {role:string;content:string}[];responseContinuation:unknown[]}) => Promise<unknown>>()
      .mockResolvedValue({rawText:JSON.stringify({kind:"complete",response:"No matching material was found in the available catalog."}),requestMetadata:{},operatorContinuation:{items:[],functionCalls:[]}});
    const provider = new CleanAssistantOperatorDecisionProvider("org_1", {generateOperatorDecision} as any,
      {resolveProvider:async()=>({enabled:true,provider:"openai_compatible",endpoint:"https://api.deepseek.com",apiKey:"fixture",model:"deepseek-v4-flash"})} as any);
    const conversationMessages = [{role:"user",content:"What jobs are overdue?"},{role:"assistant",content:"Order and job results. ".repeat(200)},
      {role:"user",content:"Which clear vinyls are available?"},{role:"assistant",content:"The AI provider did not return a usable response."}];
    const result = await provider.decide({goal:"What color is the next material?",taskId:"new_turn",step:1,remainingSteps:16,
      toolCatalog:[],observations:[],safeWorkingSummary:null,conversationMessages} as any);
    expect(result).toMatchObject({kind:"complete",response:"No matching material was found in the available catalog."});
    expect(generateOperatorDecision.mock.calls[0]![0].conversationMessages).toEqual(conversationMessages);
    expect(generateOperatorDecision.mock.calls[0]![0].responseContinuation).toEqual([]);
  });

  test("an oversized observation is explicitly omitted, not silently presented as a complete result", async () => {
    const { CleanAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const generate = jest.fn<(request: { user: string }) => Promise<unknown>>().mockResolvedValue({ rawText: '{"kind":"complete","response":"A narrower read is needed."}', requestMetadata: {} });
    const provider = new CleanAssistantOperatorDecisionProvider("org_1", { generateJson: generate } as any, { resolveProvider: async () => ({ enabled: true, provider: "openai", endpoint: "https://fixture.invalid", apiKey: "fixture", model: "fixture" }) } as any);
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
    const { CleanAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const provider = new CleanAssistantOperatorDecisionProvider(
      "org_1", { generateJson: jest.fn(), generateOperatorDecision: jest.fn(async () => { throw new AiProviderResponseError({ kind: "empty_response", message: "empty", responseMetadata: { outputItemCount: 1, outputItemTypes: ["private fixture"], outputTextItemCount: 0, outputTextLengths: [], functionCallItemCount: 0, functionCallCount: 0, messageOutputTextPresent: false, finalTextLength: 0, responseStatus: "completed", terminalClassification: null, decisionDiscriminator: null, structuredDecisionPresent: false, parseClassification: "empty_response", controlProtocolDetected: false } }); }) } as any,
      { resolveProvider: jest.fn(async () => ({ enabled: true, provider: "openai_compatible", endpoint: "https://api.deepseek.com/chat/completions", apiKey: "test", model: "deepseek-v4-flash" })) } as any,
    );

    await expect(provider.decide({ goal: "Verify the active draft", taskId: "task_empty_provider", step: 1, remainingSteps: 2, toolCatalog: [], observations: [], safeWorkingSummary: null }))
      .resolves.toEqual(expect.objectContaining({ kind: "fail", response: "The AI provider did not return a usable response.", providerDecisionShape: expect.objectContaining({ responseItemTypes: ["unknown"], functionCallItemCount: 0, outputTextItemCount: 0, decisionParseStage: "operator_decision_parse" }) }));
  });

  test("never returns provider control protocol as terminal assistant text", async () => {
    const { CleanAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const provider = new CleanAssistantOperatorDecisionProvider("org_1", { generateJson: jest.fn(), generateOperatorDecision: jest.fn(async () => ({ rawText: JSON.stringify({ kind: "complete", response: "<｜DSML｜tool_calls>" }), requestMetadata: {}, operatorContinuation: { items: [], functionCalls: [] } })) } as any, { resolveProvider: jest.fn(async () => ({ enabled: true, provider: "openai_compatible", endpoint: "https://api.deepseek.com/chat/completions", apiKey: "test", model: "deepseek-v4-flash" })) } as any);
    await expect(provider.decide({ goal: "Create product", taskId: "task_protocol", step: 1, remainingSteps: 15, toolCatalog: [], observations: [], safeWorkingSummary: null })).resolves.toEqual(expect.objectContaining({ kind: "fail", response: "The AI provider returned an unusable response. No application action was completed by this response.", providerDecisionShape: expect.objectContaining({ decisionParseStage: "operator_decision_parse" }) }));
  });

  test("rejects textual pricing calls without native call IDs or an allowed tool", async () => {
    const { CleanAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const calls = Array.from({ length: 6 }, () => ({ toolName: "products.preview_draft_pricing", arguments: { scenarios: [{ squareFeet: 10 }] } }));
    const provider = new CleanAssistantOperatorDecisionProvider("org_1", { generateJson: jest.fn(), generateOperatorDecision: jest.fn(async () => ({ rawText: JSON.stringify({ kind: "call_tools", calls }), requestMetadata: { requestSequence: 1 }, operatorContinuation: { items: [], functionCalls: [] } })) } as any, { resolveProvider: jest.fn(async () => ({ enabled: true, provider: "openai_compatible", endpoint: "https://api.deepseek.com/chat/completions", apiKey: "test", model: "deepseek-v4-flash" })) } as any);
    await expect(provider.decide({ goal: "Show six pricing scenarios", taskId: "task_six_calls", step: 1, remainingSteps: 15, toolCatalog: [], observations: [], safeWorkingSummary: null }))
      .resolves.toMatchObject({ kind: "fail" });
  });

  test("keeps a rejected provider decision's safe response shape", async () => {
    const { CleanAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const provider = new CleanAssistantOperatorDecisionProvider("org_1", { generateJson: jest.fn(), generateOperatorDecision: jest.fn(async () => ({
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
  const { CleanAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
  const image = { mimeType: "image/png", dataUrl: "data:image/png;base64,cGFnZQ==" };
  const generate = jest.fn(async (_request: unknown) => ({ rawText: '{"kind":"complete","response":"Page inspected."}', requestMetadata: {} }));
  const provider = new CleanAssistantOperatorDecisionProvider("org_test", { generateOperatorDecision: generate } as any,
    { resolveProvider: async () => ({ enabled: true, provider: "openai_compatible", endpoint: "https://api.deepseek.com/chat/completions", apiKey: "fixture", model: "deepseek-flash" }) } as any);
  const observation = { step: 1, toolName: "attachments.inspect", status: "succeeded", result: { status: "succeeded", data: { pages: [5] } }, [documentImages]: [image] };
  await provider.decide({ goal: "Read page five", taskId: "fixture", step: 2, remainingSteps: 3, toolCatalog: [], observations: [observation] as any, safeWorkingSummary: null });
  const request = generate.mock.calls[0][0] as { currentImages: unknown; user: string };
  expect(request.currentImages).toEqual([image]);
  expect(request.user).not.toContain("data:image");
});
