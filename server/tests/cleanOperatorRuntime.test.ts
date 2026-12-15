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
    const shopInstructions = [{ id: "fixture-instruction", title: "Stock preference", instruction: "Use the current catalog to select stock." }];
    const result = await new CleanAssistantOperatorRuntime(provider, { catalog, execute }).run({ ...input, shopInstructions });
    expect(result.status).toBe("completed");
    expect(result.observations[0].durationMs).toBeGreaterThanOrEqual(0);
    expect(execute).toHaveBeenCalledTimes(1);
    const [first, second] = wire.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    expect(first.tools.map((tool: any) => (tool.function ?? tool).name)).toEqual([nativeCall.name, "operator_ask_user"]);
    expect(JSON.stringify(first.tools)).not.toContain("materialCandidate");
    expect(JSON.stringify(first)).not.toMatch(/legacy-sentinel|products\.pbv2|private-tenant|private-user|private-grant/);
    expect(JSON.stringify(first)).toContain("current-file");
    expect(JSON.stringify(first)).toContain("scoped-continuity");
    expect(JSON.stringify(first)).toContain("Stock preference");
    expect(JSON.stringify(first)).toContain("Use the current catalog to select stock.");
    expect(JSON.stringify(second)).not.toContain("never send card contents");
    const output = (second.input ?? second.messages).find((item: any) => item.type === "function_call_output" || item.role === "tool");
    expect(output.call_id ?? output.tool_call_id).toBe("pair-1");
    expect(JSON.parse(output.output ?? output.content)).toMatchObject({ status: "succeeded", data: { value: "released evidence" } });
  } finally { wire.mockRestore(); }
});

test("cutoff recovery preserves authorized business evidence ahead of discovery and drops unfinished or protected calls", async () => {
  const { CleanAssistantOperatorRuntime } = await import("../services/assistant/cleanOperatorRuntime");
  const { CleanAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
  const calls = [
    { type: "function_call", status: "completed", call_id: "completed-read", name: "ph_0_application_dispatch",
      arguments: JSON.stringify(call.arguments) },
    { type: "function_call", status: "incomplete", call_id: "partial-write", name: "ph_0_application_dispatch",
      arguments: '{"operation":"fixture.prepare","arguments":' },
    { type: "function_call", status: "completed", call_id: "discarded-write", name: "ph_0_application_dispatch",
      arguments: JSON.stringify({ operation: "fixture.prepare", arguments: {} }) },
  ];
  const wire = jest.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: calls }))
    .mockResolvedValueOnce(Response.json({ status: "completed", output: [{ type: "output_text", text: "The $0.22 discrepancy is unresolved." }] }));
  try {
    const provider = new CleanAssistantOperatorDecisionProvider("fixture", undefined, { resolveProvider: async () => ({
      enabled: true, apiKey: "fixture", provider: "openai_compatible", endpoint: "https://api.deepseek.com", model: "deepseek-flash",
    }) } as any);
    const initialCalls = [
      { toolName: name, arguments: { operation: "fixture.confirmation", arguments: {} } },
      ...Array.from({ length: 3 }, (_, index) => ({ toolName: "application.discover", arguments: { offset: index * 20 } })),
    ];
    const execute = jest.fn<AssistantOperatorToolExecutor["execute"]>().mockImplementation(async ({ toolName, arguments: args }) => {
      if (toolName === "application.discover") {
        return { toolName, status: "succeeded", result: { status: "succeeded", data: { schemaPage: "s".repeat(30_000) } } };
      }
      const operation = String(args.operation);
      const data = operation === "fixture.confirmation"
        ? { discrepancyCents: 22, evidence: "document".repeat(2_000) } : { retainedMaterial: true };
      return { toolName: operation, status: "succeeded", result: { status: "succeeded", data } };
    });
    const initialCatalog = async () => [
      { id: "fixture.read", kind: "read" as const, description: "Read the existing material", input: "" },
      { id: "fixture.prepare", kind: "preparation" as const, description: "Prepare a protected update", input: "" },
    ];
    const result = await new CleanAssistantOperatorRuntime(provider, { catalog, execute, initialCatalog }).run({ ...input, initialCalls });
    expect(result).toMatchObject({ status: "completed", response: "The $0.22 discrepancy is unresolved." });
    expect(execute).toHaveBeenCalledTimes(5);
    expect(execute.mock.calls.at(-1)?.[0].arguments).toEqual(call.arguments);
    const body = JSON.parse(String(wire.mock.calls[1][1]?.body));
    const message = JSON.parse(body.input.find((item: { role?: string }) => item.role === "user").content);
    expect(message.outputRecovery).toContain("Keep completed observations");
    expect(message.observations[0].result.discrepancyCents).toBe(22);
    expect(message.activeAttachmentIds).toEqual(["current-file"]);
    expect(body.input.some((item: { call_id?: string }) => item.call_id === "completed-read")).toBe(true);
    expect(JSON.stringify(body.input)).not.toMatch(/partial-write|discarded-write/);
  } finally { wire.mockRestore(); }
});

test("prose cutoff switches once to an evidence-only answer without redispatching reads", async () => {
  const { CleanAssistantOperatorRuntime } = await import("../services/assistant/cleanOperatorRuntime");
  const { CleanAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
  const wire = jest.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" },
      output: [{ type: "message", status: "incomplete", content: [{ type: "output_text", text: "Repeated export row" }] }] }))
    .mockResolvedValueOnce(Response.json({ status: "completed", output: [{ type: "output_text", text: "Verified the $0.22 discrepancy. The full export is incomplete." }] }));
  try {
    const provider = new CleanAssistantOperatorDecisionProvider("fixture", undefined, { resolveProvider: async () => ({
      enabled: true, apiKey: "fixture", provider: "openai_compatible", endpoint: "https://api.deepseek.com", model: "deepseek-flash",
    }) } as any);
    const execute = jest.fn<AssistantOperatorToolExecutor["execute"]>().mockResolvedValue({
      toolName: "fixture.read", status: "succeeded", result: { status: "succeeded", data: { discrepancyCents: 22 } },
    });
    const result = await new CleanAssistantOperatorRuntime(provider, { catalog, execute }).run({ ...input, initialCalls: [call] });
    expect(result).toMatchObject({ status: "completed", response: "Verified the $0.22 discrepancy. The full export is incomplete." });
    expect(wire).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenCalledTimes(1);
    const recovery = JSON.parse(String(wire.mock.calls[1][1]?.body));
    expect(recovery.tools).toBeUndefined();
    expect(recovery.input[0].content).toContain("answer-only recovery");
    expect(JSON.stringify(recovery.input)).toContain("discrepancyCents");
    expect(JSON.stringify(recovery.input)).not.toContain("Repeated export row");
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

test("trusted inspection read reaches the first model decision for only the selected attachment", async () => {
  const { CleanAssistantOperatorRuntime } = await import("../services/assistant/cleanOperatorRuntime");
  const selected = "selected-file", other = "other-file";
  const execute = jest.fn<AssistantOperatorToolExecutor["execute"]>().mockImplementation(async ({arguments:args,context}) => ({
    toolName:"attachments.inspect",status:"succeeded",result:{status:"succeeded",data:{fileName:"selected.pdf",text:"Item A: $12.00",coverage:"partial"}},
  }));
  const decide = jest.fn(async ({observations}: Parameters<import("../services/assistant/operatorRuntime").AssistantOperatorDecisionProvider["decide"]>[0]) => {
    expect(observations).toHaveLength(1);
    expect(observations[0].result?.data).toMatchObject({fileName:"selected.pdf",text:"Item A: $12.00"});
    return {kind:"complete" as const,response:"selected.pdf has a readable Item A line for $12.00; remaining content was not verified."};
  });
  const initialCalls=[{toolName:"application.dispatch",arguments:{operation:"attachments.inspect",arguments:{attachmentId:selected}}}];
  const result=await new CleanAssistantOperatorRuntime({decide},{catalog,execute}).run({...input,initialCalls,
    trustedContext:{...input.trustedContext,activeAttachmentIds:[selected],readOnly:true}});
  expect(result.status).toBe("completed");
  expect(execute).toHaveBeenCalledTimes(1);
  expect(execute.mock.calls[0][0].arguments).toEqual(initialCalls[0].arguments);
  expect(JSON.stringify(decide.mock.calls)).not.toContain(other);
});

test("a failed initial attachment read is reported to the model with its specific limitation", async () => {
  const { CleanAssistantOperatorRuntime } = await import("../services/assistant/cleanOperatorRuntime");
  const execute=jest.fn<AssistantOperatorToolExecutor["execute"]>().mockResolvedValue({toolName:"attachments.inspect",status:"permission_denied",warning:"File is unavailable."});
  const decide=jest.fn(async ({observations}: Parameters<import("../services/assistant/operatorRuntime").AssistantOperatorDecisionProvider["decide"]>[0]) => {
    expect(observations[0]).toMatchObject({status:"permission_denied",warning:"File is unavailable."});
    return {kind:"complete" as const,response:"I could not inspect the selected file because it is unavailable."};
  });
  const result=await new CleanAssistantOperatorRuntime({decide},{catalog,execute}).run({...input,
    initialCalls:[{toolName:"application.dispatch",arguments:{operation:"attachments.inspect",arguments:{attachmentId:"current-file"}}}]});
  expect(result).toMatchObject({status:"completed",response:"I could not inspect the selected file because it is unavailable."});
});

test("the initial provider request contains the selected PDF result and inspection-only scope", async () => {
  const {CleanAssistantOperatorRuntime}=await import("../services/assistant/cleanOperatorRuntime");
  const {CleanAssistantOperatorDecisionProvider}=await import("../services/assistant/operatorDecisionProvider");
  const wire=jest.spyOn(globalThis,"fetch").mockResolvedValue(new Response(JSON.stringify({status:"completed",output:[{type:"output_text",text:"Selected PDF has one readable line; the rest is unknown."}]})));
  try {
    const provider=new CleanAssistantOperatorDecisionProvider("fixture",undefined,{resolveProvider:async()=>({enabled:true,apiKey:"fixture",provider:"openai_compatible",endpoint:"https://api.deepseek.com",model:"deepseek-flash"})} as any);
    const execute=jest.fn<AssistantOperatorToolExecutor["execute"]>().mockResolvedValue({toolName:"attachments.inspect",status:"succeeded",result:{status:"succeeded",data:{fileName:"selected.pdf",text:"One readable line",coverage:"partial",visualInspectionPerformed:false}}});
    const result=await new CleanAssistantOperatorRuntime(provider,{catalog,execute}).run({...input,goal:"Inspect the selected attachment and summarize what is readable.",
      trustedContext:{...input.trustedContext,activeAttachmentIds:["selected-file"],readOnly:true},
      initialCalls:[{toolName:"application.dispatch",arguments:{operation:"attachments.inspect",arguments:{attachmentId:"selected-file"}}}]});
    expect(result.status).toBe("completed");
    const request=JSON.parse(String(wire.mock.calls[0][1]?.body));
    expect(execute).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(request)).toContain("When a user sends a document, inspect its contents before replying.");
    expect(JSON.stringify(request)).toContain("One readable line");
    expect(JSON.stringify(request)).toContain("selected.pdf");
    expect(JSON.stringify(request)).toContain("unreadable or absent amount is not zero");
    expect(JSON.stringify(request)).not.toContain("other-file");
  } finally {wire.mockRestore();}
});

test("ordinary file-only turn receives document guidance, attachment ID, and native inspection access", async () => {
  const {CleanAssistantOperatorRuntime}=await import("../services/assistant/cleanOperatorRuntime");
  const {CleanAssistantOperatorDecisionProvider}=await import("../services/assistant/operatorDecisionProvider");
  const attachmentId="file-only-attachment";
  const wire=jest.spyOn(globalThis,"fetch")
    .mockResolvedValueOnce(Response.json({status:"completed",output:[{type:"function_call",call_id:"inspect-1",name:"ph_0_application_dispatch",
      arguments:JSON.stringify({operation:"attachments.inspect",arguments:{attachmentId}})}]}))
    .mockResolvedValueOnce(Response.json({status:"completed",output:[{type:"output_text",text:"The document contains one readable item."}]}));
  try {
    const provider=new CleanAssistantOperatorDecisionProvider("fixture",undefined,{resolveProvider:async()=>({enabled:true,apiKey:"fixture",provider:"openai_compatible",endpoint:"https://api.deepseek.com",model:"deepseek-flash"})} as any);
    const execute=jest.fn<AssistantOperatorToolExecutor["execute"]>().mockResolvedValue({toolName:"attachments.inspect",status:"succeeded",
      result:{status:"succeeded",data:{fileName:"uploaded.pdf",text:"One readable item"}}});
    const gateway={catalog,execute,initialCatalog:async()=>[{id:"attachments.inspect",kind:"read" as const,description:"Inspect a private attachment",input:"attachmentId: string"}]};
    const result=await new CleanAssistantOperatorRuntime(provider,gateway).run({...input,goal:"",trustedContext:{...input.trustedContext,goal:"",activeAttachmentIds:[attachmentId]}});
    expect(result).toMatchObject({status:"completed",response:"The document contains one readable item."});
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({toolName:"application.dispatch",arguments:{operation:"attachments.inspect",arguments:{attachmentId}}}));
    const first=JSON.stringify(JSON.parse(String(wire.mock.calls[0][1]?.body)));
    expect(first).toContain("When a user sends a document, inspect its contents before replying.");
    expect(first).toContain(attachmentId);
    expect(first).toContain("attachments.inspect");
    expect(JSON.stringify(JSON.parse(String(wire.mock.calls[1][1]?.body)))).toContain("One readable item");
  } finally {wire.mockRestore();}
});

test('configured DeepSeek transport offers the supplied-link reader and returns the bounded public result to the model', async () => {
  const { CleanAssistantOperatorRuntime } = await import('../services/assistant/cleanOperatorRuntime');
  const { CleanAssistantOperatorDecisionProvider } = await import('../services/assistant/operatorDecisionProvider');
  const { createCleanCapabilityGateway } = await import('../services/assistant/cleanCapabilityGateway');
  const { PublicWebResearchClient } = await import('../services/assistant/publicWebResearch');
  const url='https://catalog.example/film';
  const open=jest.spyOn(PublicWebResearchClient.prototype,'open').mockResolvedValue({
    url,domain:'catalog.example',contentType:'text/html',title:'Window film',text:'54 inch public specification',truncated:false,redirects:0});
  const wire=jest.spyOn(globalThis,'fetch').mockImplementationOnce(async (_url,init)=>{
    const body=JSON.parse(String(init?.body));
    const reader=body.tools.find((tool:{name:string})=>tool.name?.endsWith('web_open'));
    expect(reader.parameters.required).toContain('url');
    return Response.json({status:'completed',output:[{type:'function_call',call_id:'read1',name:reader.name,arguments:JSON.stringify({url})}]});
  }).mockResolvedValueOnce(Response.json({status:'completed',output:[{type:'output_text',text:'The public specification is 54 inches.'}]}));
  try {
    const resolver={resolveProvider:async()=>({enabled:true,apiKey:'fixture',provider:'openai_compatible',endpoint:'https://api.deepseek.com',model:'deepseek-flash'})};
    const provider=new CleanAssistantOperatorDecisionProvider('fixture',undefined,resolver as never);
    const goal='Read the product specifications at '+url;
    const run=await new CleanAssistantOperatorRuntime(provider,createCleanCapabilityGateway({vision:false})).run({...input,goal,
      trustedContext:{...input.trustedContext,goal,actor:{userId:'private-user',email:null},permissions:['assistant.internal_staff'],staffSuppliedUrls:[url]}});
    expect(open).toHaveBeenCalledWith(url, expect.any(Function));
    expect(run.response).toContain('54 inches');
    expect(JSON.stringify(wire.mock.calls[1]?.[1]?.body)).toContain('54 inch public specification');
  } finally {wire.mockRestore();open.mockRestore();}
});

test('an identical rejected preparation returns the original correction without rerunning the native preview', async () => {
  const { CleanAssistantOperatorRuntime }=await import('../services/assistant/cleanOperatorRuntime');
  const execute=jest.fn<AssistantOperatorToolExecutor['execute']>().mockResolvedValue({toolName:'fixture.read',status:'rejected',warning:'Correct line 1.'});
  const gateway={catalog,execute,initialCatalog:async()=>[{id:'fixture.read',kind:'preparation' as const,description:'Fixture',input:'{}'}]};
  const run=await new CleanAssistantOperatorRuntime({decide:async({observations})=>observations.length<2
    ? {kind:'call_tools',calls:[call]} : {kind:'complete',response:observations[1].warning!}},gateway).run(input);
  expect(execute).toHaveBeenCalledTimes(1);
  expect(run.response).toContain('Identical preparation already rejected');
  expect(run.response).toContain('Correct line 1.');
});

test("ordinary provider receives the active shipment's shared rate blockers without tracking values", async () => {
  const { CleanAssistantOperatorRuntime } = await import("../services/assistant/cleanOperatorRuntime");
  const { CleanAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
  const { assistantContextEnvelopeSchema } = await import("@shared/assistantContracts");
  const wire = jest.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
    status: "completed", output: [{ type: "output_text", text: "Discard manual tracking edits to get an estimate." }],
  })));
  const page = { contextVersion: "v1", route: "/fulfillment/shipments/current", entityType: "shipment",
    entityId: "current", pageTitle: "Shipment", capturedAt: new Date().toISOString(), unsavedChanges: true,
    shipmentRateAction: { shipmentId: "current", blockers: ["manual_tracking_number_missing"], savedUnitsInRatedBoxes: 3000, ratedBoxCount: 1, unsavedShipmentEdits: true },
  };
  try {
    expect(assistantContextEnvelopeSchema.safeParse({ ...page, entityId: "other" }).success).toBe(false);
    expect(assistantContextEnvelopeSchema.safeParse({ ...page, shipmentRateAction: {
      ...page.shipmentRateAction, trackingNumber: "private",
    } }).success).toBe(false);
    const context = assistantContextEnvelopeSchema.parse(page);
    const provider = new CleanAssistantOperatorDecisionProvider("fixture", undefined, { resolveProvider: async () => ({
      enabled: true, apiKey: "fixture", provider: "openai_compatible", endpoint: "https://api.deepseek.com", model: "deepseek-flash",
    }) } as never);
    const execute = jest.fn<AssistantOperatorToolExecutor["execute"]>();
    const result = await new CleanAssistantOperatorRuntime(provider, { catalog, execute }).run({
      ...input, goal: "Why can’t I get rates for this half shipment?", trustedContext: { ...input.trustedContext, context },
      shopInstructions: [{ id: "fixture", title: "Packing guidance", instruction: "Keep carton weights documented." }],
    });
    expect(result.status).toBe("completed");
    expect(execute).not.toHaveBeenCalled();
    const body = String(wire.mock.calls[0]?.[1]?.body);
    for (const fact of ["active_shipment_editor_at_send", "Get UPS Rates", "without a tracking number", "Discard manual tracking edits", "3000", "confer no authority", "Packing guidance", "Only the Shop Instructions supplied for this turn"]) {
      expect(body).toContain(fact);
    }
  } finally { wire.mockRestore(); }
});
