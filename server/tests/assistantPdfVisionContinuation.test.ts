import { afterEach, expect, jest, test } from "@jest/globals";
import { PDFDocument } from "pdf-lib";
import { assistantContextEnvelopeSchema } from "@shared/assistantContracts";
import { AiProviderUnavailableError } from "../services/ai/providers/AiProviderAdapter";
import { OpenAiCompatibleBugReviewProvider } from "../services/ai/providers/configuredProvider";
import { resolveAiProviderCapabilities } from "../services/ai/providers/providerCapabilities";
import { extractAssistantAttachment } from "../services/assistantAttachmentExtraction";
import { renderAssistantPdfPages } from "../services/assistantPdfVision";
import { AssistantImageError } from "../services/assistantImageValidation";
import { StaffOperationRegistry } from '../operations';
import { attachmentEvidence } from '../services/documents/attachmentEvidence';

jest.unstable_mockModule("../db", () => ({ db: {}, pool: {}, hasQuoteAttachmentPagesTable: () => false, hasPageCountStatusColumn: () => false }));
const readInspection = jest.fn<typeof import('../services/assistantImageAttachments').readAssistantInspectionSource>();
const readPdfPages = jest.fn<typeof import('../services/assistantImageAttachments').readAssistantPdfPages>();
jest.unstable_mockModule('../services/assistantImageAttachments', () => ({readAssistantInspectionSource:readInspection, readAssistantPdfPages:readPdfPages}));
afterEach(() => { jest.restoreAllMocks(); });

const scope = { organizationId: "pdf-fixture-org", userId: "pdf-fixture-actor" };
const conversationId = "pdf-fixture-conversation", attachmentId = "00000000-0000-4000-8000-000000000042";
const config = (vision: boolean) => ({ enabled: true, feature: "assistant", mode: "printershero_managed", source: "printershero_managed_env", settings: null,
  provider: vision ? "openai" : "openai_compatible", model: vision ? "gpt-4o-mini" : "deepseek-v4-flash",
  endpoint: vision ? "https://api.openai.com/v1" : "https://api.deepseek.com/chat/completions", apiKey: "fixture-only" } as const);
const text = "Invoice FIX-42 from Fixture Paper Company. Two cartons of sample paper total USD 100.00.";

test("native inspection reports a specific inaccessible-file limit without releasing content", async () => {
  const { createCleanCapabilityGateway } = await import("../services/assistant/cleanCapabilityGateway");
  readInspection.mockReset().mockRejectedValue(new AssistantImageError(404,"File is unavailable."));
  const staffOperations=new StaffOperationRegistry();
  attachmentEvidence().forEach(operation=>staffOperations.register(operation));
  const gateway=createCleanCapabilityGateway({vision:false,staffOperations});
  const observation=await gateway.execute({toolName:"application.dispatch",arguments:{operation:"attachments.inspect",arguments:{attachmentId}},context:{
    goal:"Inspect the selected attachment",conversationId,scope,correlationId:"failed-read",actor:{userId:scope.userId,email:null,organizationRole:"employee"},
    permissions:["assistant.internal_staff"],activeAttachmentIds:[attachmentId],context:assistantContextEnvelopeSchema.parse({contextVersion:"v1",route:"/assistant",pageTitle:"Assistant",capturedAt:"2026-12-01T00:00:00Z",unsavedChanges:false}),
  }});
  expect(observation).toMatchObject({toolName:"attachments.inspect",status:"rejected",warning:"File is unavailable."});
  expect(observation.result).toBeUndefined();
});

test("DeepSeek-v4-flash rejects a direct native image request before HTTP", async () => {
  const wire = jest.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected HTTP"));
  await expect(new OpenAiCompatibleBugReviewProvider().generateOperatorDecision({ orgId: scope.organizationId, feature: "assistant", providerConfig: config(false),
    system: "Inspect the fixture", user: "Read page one", promptVersion: "fixture", toolCatalog: [],
    currentImages: [{ mimeType: "image/png", dataUrl: "data:image/png;base64,AA==" }] })).rejects.toBeInstanceOf(AiProviderUnavailableError);
  expect(wire).not.toHaveBeenCalled();
});

test.each([
  { name: "embedded text", scan: false, vision: false, pages: false },
  { name: "requested visual page with embedded text", scan: false, vision: false, pages: true },
  { name: "requested scan without vision", scan: true, vision: false, pages: true },
  { name: "requested scan with validated vision", scan: true, vision: true, pages: true },
  { name: "two inspections in one batch render six pages but supply only four", scan: true, vision: true, pages: true, batch: true },
])("native PDF continuation: $name", async ({ scan, vision, pages, batch = false }) => {
  const { CleanAssistantOperatorRuntime } = await import("../services/assistant/cleanOperatorRuntime");
  const { CleanAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
  const { createCleanCapabilityGateway } = await import("../services/assistant/cleanCapabilityGateway");
  const pdf = await PDFDocument.create();
  const pageCount = batch ? 6 : 1;
  for (let n = 1; n <= pageCount; n++) {
    const page = pdf.addPage([540, 120]);
    if (scan) page.drawRectangle({ x: 25 * n, y: 40, width: 100, height: 20 }); // distinct marks, no OCR layer
    else page.drawText(text, { x: 10, y: 45, size: 10 });
  }
  const fileName = "fixture.pdf", bytes = Buffer.from(await pdf.save());
  const extracted = await extractAssistantAttachment(bytes, fileName);
  readInspection.mockReset().mockResolvedValue({ kind: 'document', attachment: { id: attachmentId, fileName, mimeType: 'application/pdf', sizeBytes: bytes.length }, extracted });
  readPdfPages.mockReset().mockImplementation(async (_scope, _id, selected) => renderAssistantPdfPages(bytes, selected));
  const staffOperations = new StaffOperationRegistry();
  attachmentEvidence().forEach(op => staffOperations.register(op));
  const tools = createCleanCapabilityGateway({ vision: resolveAiProviderCapabilities(config(vision)).vision, staffOperations });
  const decision = new CleanAssistantOperatorDecisionProvider(scope.organizationId, new OpenAiCompatibleBugReviewProvider(), { resolveProvider: async () => config(vision) });
  const runtime = new CleanAssistantOperatorRuntime(decision, tools, 5);
  const selections = batch ? [[1, 2, 3], [4, 5, 6]] : [[1]];
  const rounds = [[{ tool: "application.inspect", args: { operation: "attachments.inspect" } }],
    selections.map(selection => ({ tool: "application.dispatch", args: { operation: "attachments.inspect", arguments: { attachmentId, ...(pages ? { pages: selection } : {}) } } }))];
  const answer = scan && !vision ? "Visual inspection was unavailable." : "Inspection complete.";
  const wire = jest.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init?.body)), index = wire.mock.calls.length - 1;
    const calls = rounds[index]?.map((call, i) => ({ type: "function", id: `pdf_call_${index}_${i}`, function: {
      name: body.tools.map((t: any) => t.function ?? t).find((t: any) => t.description.startsWith(`${call.tool}:`)).name, arguments: JSON.stringify(call.args) } }));
    return Response.json(vision ? { choices: [{ finish_reason: calls ? "tool_calls" : "stop", message: calls
      ? { role: "assistant", tool_calls: calls } : { role: "assistant", content: answer } }] }
      : { status: "completed", output: calls?.map(c => ({ type: "function_call", call_id: c.id, ...c.function })) ?? [{ type: "output_text", text: answer }] });
  });
  const goal = `Inspect the attached PDF ${attachmentId}. Do not make changes.`;
  const result = await runtime.run({ taskId: "pdf-task", goal, trustedContext: { goal, conversationId, scope, correlationId: "pdf-turn",
    actor: { userId: scope.userId, email: null, organizationRole:'employee' }, permissions: ["assistant.internal_staff"], activeAttachmentIds: [attachmentId],
    context: assistantContextEnvelopeSchema.parse({ contextVersion: "v1", route: "/assistant", pageTitle: "Assistant", capturedAt: "2026-12-01T00:00:00Z", unsavedChanges: false }) } });
  expect(result.observations.filter(o => o.status !== 'succeeded').map(o => ({name:o.toolName,warning:o.warning,code:o.failureCode}))).toEqual([]);
  expect(result.observations.map(o => [o.toolName, o.status])).toEqual(["application.inspect", ...selections.map(() => "attachments.inspect")].map(name => [name, "succeeded"]));
  expect(result).toMatchObject({ status: "completed", response: answer });
  expect(readInspection.mock.calls).toEqual(selections.map(selection => [{ ...scope, conversationId }, attachmentId, { metadataOnly: undefined, requestedPdfPages: pages ? selection : undefined, vision }]));
  expect(readPdfPages.mock.calls).toEqual(vision ? selections.map(s => [{ ...scope, conversationId }, attachmentId, s]) : []);
  expect(wire).toHaveBeenCalledTimes(3);
  const requests = wire.mock.calls.map(([, init]) => String(init?.body));
  for (const request of vision ? requests.slice(0, -1) : requests) expect(request).not.toMatch(/data:image|"(?:image_url|input_image)"/);
  const last = JSON.parse(requests[2]), history = vision ? last.messages : last.input;
  const outputs = history.filter((m: any) => vision ? m.role === "tool" : m.type === "function_call_output");
  expect(outputs.map((o: any) => o.tool_call_id ?? o.call_id)).toEqual(rounds.flatMap((r, i) => r.map((_, j) => `pdf_call_${i}_${j}`)));
  if (batch) {
    const first = JSON.parse(outputs[1].content);
    expect(first).toMatchObject({ status: "partial", data: { complete: false, notice: expect.stringMatching(/omitted.*image bound/i) } });
    expect(outputs[1].content).not.toContain("visually supplied");
  }
  const lastOutput = outputs[outputs.length - 1];
  const inspection = JSON.parse(lastOutput.content ?? lastOutput.output);
  expect(inspection).toMatchObject({ status: "succeeded", data: { fileName, pageCount } });
  if (!scan) expect(inspection.data.text).toContain("Invoice FIX-42");
  if (!vision) {
    expect(inspection.data).toMatchObject({ visualInspectionPerformed: false, complete: false, coverage: scan ? "unavailable" : "partial",
      ...(pages ? { requestedPages: [1] } : {}), ...(scan ? { text: "", notice: expect.stringMatching(/OCR|transcription/i) } : {}) });
  }
  if (vision) {
    expect(inspection.data).toMatchObject({ pages: selections[selections.length - 1], notice: expect.stringContaining("visually supplied") });
    const allPages = (await Promise.all(readPdfPages.mock.results.map(rendered => {
      if (rendered.type !== "return") throw new Error("Expected the scoped PDF renderer to return pages");
      return rendered.value;
    }))).flat().map(image => image.dataUrl);
    expect(new Set(allPages).size).toBe(pageCount);
    const parts = history.flatMap((m: any) => Array.isArray(m.content) ? m.content : []).filter((p: any) => p.type === "image_url");
    expect(parts.map((p: any) => p.image_url.url)).toEqual(batch ? allPages.slice(2) : allPages);
    if (batch) for (const omitted of allPages.slice(0, 2)) expect(requests[2]).not.toContain(omitted);
  }
  expect(JSON.stringify(result)).not.toMatch(/data:image|action_proposal/);
});
