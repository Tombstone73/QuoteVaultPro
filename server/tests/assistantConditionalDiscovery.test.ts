import { beforeEach, expect, jest, test } from "@jest/globals";
import { assistantContextEnvelopeSchema } from "@shared/assistantContracts";
import { PDFDocument } from "pdf-lib";
import * as extraction from "../services/assistantAttachmentExtraction";
import type { PurchasingState, Scope } from "../services/assistant/vendorPurchasingBinding";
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
const txt = { buffer: Buffer.from(text), fileRecordId: "fixture-original", fileName: "invoice.txt", mimeType: "text/plain" };
let file = txt;
const { assistantFileModelContext } = extraction;
const extractAssistantAttachment = jest.fn(extraction.extractAssistantAttachment);
jest.unstable_mockModule("../services/assistantAttachmentExtraction", () => ({ ...extraction, extractAssistantAttachment }));
const original = jest.fn(async () => file);
const extractedFile = jest.fn(async () => ({ attachment: { id: attachmentId, fileName: file.fileName, mimeType: file.mimeType }, extracted: await extractAssistantAttachment(file.buffer, file.fileName) }));
const applyVendorDocument = jest.fn(async () => { throw new Error("A review must not apply a purchasing change"); });
const states = new Map<string, PurchasingState>();
const selected = new Map<string,string[]>();
const pending = new Set<string>();
const key = (s: Scope) => JSON.stringify([s.organizationId, s.userId, s.conversationId]);
const readState = jest.fn(async (s: Scope) => {
  const state = states.get(key(s));
  return state ? { id: "fixture-review", state: structuredClone(state) } : null;
});
const saveState = jest.fn(async (s: Scope, previousVersion: number, state: PurchasingState) => {
  if ((states.get(key(s))?.version ?? 0) !== previousVersion) throw new Error("Stale purchasing review");
  states.set(key(s), structuredClone(state));
  return "fixture-review";
});
const vendor = { id: "fixture-mill", name: "Fixture Mill" };
const material = { id: "fixture-film", name: "Film", type: "roll", materialForm: "roll", purchaseUnit: "roll", inventoryUnit: "each", conversion: "1", sku: "FILM", vendorSku: "FM-7" };
const laminate = { ...material, id: "fixture-laminate", name: "Laminate", sku: "LAM", vendorSku: null };
const grimco = { id: "fixture-grimco", name: "GRIMCO" };
const roll = { purchaseUnit: "roll", type: "roll", materialForm: "roll", inventoryUnit: "each", width: "54.00", rollLengthFt: "150.00", conversion: "1", minimum: "1" };
const grimcoRolls = [
  { ...roll, id: "fixture-print-film", name: "Film", sku: "BL-PP541507030", vendorSku: "OTHER-17", preferredVendorId: "fixture-other-vendor", skuMatch: "internal" },
  { ...roll, id: "fixture-clear-laminate", name: "Laminate", sku: "CLEAR-LAM", vendorSku: "IM2201-54", preferredVendorId: grimco.id, skuMatch: "vendor" },
];
const nativeWrite = jest.fn(() => { throw new Error("Preparation must not write PO or inventory records"); });
jest.unstable_mockModule("../db", () => ({ db: { insert: nativeWrite, update: nativeWrite, delete: nativeWrite, transaction: nativeWrite, execute: nativeWrite }, pool: {}, hasQuoteAttachmentPagesTable: () => false, hasPageCountStatusColumn: () => false }));
jest.unstable_mockModule("../services/assistantImageAttachments", () => ({ assistantImageDto: jest.fn(), readAssistantOriginal: original, readAssistantExtractedFile: extractedFile,
  getAssistantImageRows: async (owner: Scope, ids: string[]) => {
    if (key(owner)!==key({...scope,conversationId})) throw Error('Foreign upload');
    return ids.map(id=>({id}));
  }, loadAssistantProviderAttachmentContext: async (_scope: unknown, ids: string[]) => ({ images: [],
    documents: await Promise.all(ids.map(async id => assistantFileModelContext(id, file.fileName, await extractAssistantAttachment(file.buffer, file.fileName), 16000))) }) }));
jest.unstable_mockModule("../services/purchasing/vendorDocumentService", () => ({ applyVendorDocument, readVendorDocumentIdentity: async () => ({ status: "new" }) }));
jest.unstable_mockModule("../services/assistant/vendorPurchasingStore", () => ({ readPurchasingState: readState, savePurchasingState: saveState,
  selectPurchasingSource: async (s: Scope, ids: string[]) => {
    const k = key(s), prior = states.get(k);
    selected.set(k,[...ids]); pending.add(k);
    if (prior && (ids.length !== 1 || prior.original.attachmentId !== ids[0])) states.delete(k);
  },
  recoverPurchasingSource: async (s: Scope) => {
    if (pending.has(key(s))) throw Error('Replacement not yet published');
    const state = states.get(key(s));
    return state ? {original:state.original, version:state.version, awaitingInput:!state.review, hasSourceChecks:!!state.sourceChecks, requiresDraftPermission:state.selections.target === 'draft'} : null;
  },
  purchasingCatalog: { currency: async (org: string) => org === scope.organizationId ? 'USD' : null,
    vendors: async (org: string, name: string) => org === scope.organizationId ? [vendor, grimco].filter(v => v.name === name) : [],
    materials: async (org: string, vendorId: string, sku: string | null, _description: string | null, choice: string | null) => {
      if (org !== scope.organizationId) return [];
      if (vendorId === grimco.id && !choice) return grimcoRolls.filter(m => m.sku === sku || (m.preferredVendorId === vendorId && m.vendorSku === sku));
      return vendorId !== vendor.id ? [] : choice === laminate.sku ? [laminate] : (sku === material.vendorSku || choice === material.sku) ? [material] : [];
    }, orders: async () => [] } }));
beforeEach(() => { jest.clearAllMocks(); states.clear(); selected.clear(); pending.clear(); file = txt; });

const list = { toolName: "application.operations", arguments: {} };
const prepare = { toolName: "application.prepare_change", arguments: { operation: purchasing, arguments: { mode: "extract", attachmentId, evidence } } };
const context = assistantContextEnvelopeSchema.parse({ contextVersion: "v1", route: "/", pageTitle: "Home", capturedAt: "2026-12-01T00:00:00Z", unsavedChanges: false });
const resolver = { resolveProvider: async () => ({ enabled: true, provider: "openai", model: "fixture", apiKey: "fixture", endpoint: "https://fixture.invalid" }) };

async function conversation(permissions: string[], conversationId = 'fixture-discovery', messages: any[] = []) {
  const { AssistantService } = await import("../services/assistant/assistantService");
  const row = { ...scope, id: conversationId, status: "active", messages };
  let task: any;
  const repo = { getConversation: async () => structuredClone(row), getLatestAssistantMessage: async () => messages.at(-1) ?? null,
    createFoundationTurn: async (input: any) => {
      if (input.attachmentIds.length) {
        expect(selected.get(key({...scope,conversationId}))).toEqual(input.attachmentIds);
        pending.delete(key({...scope,conversationId}));
      }
      if (input.materialTaskTransition) {
        expect(input.materialTaskTransition.taskId).toBe(task.id);
        expect(input.materialTaskTransition.expectedQuestion).toBeNull();
        Object.assign(task, structuredClone(input.materialTaskTransition.patch));
      }
      const turnId = `turn-${messages.length / 2 + 1}`;
      const common = { turnId, conversationId, correlationId: input.correlationId, createdAt: new Date() };
      const userMessage = { ...common, id: `${turnId}-u`, role: "user", content: input.message, attachments: input.attachmentIds.map((id: string) => ({ id, fileName: file.fileName, mimeType: file.mimeType })) };
      const assistantMessage = { ...common, id: `${turnId}-a`, role: "assistant", content: input.response, provider: input.provider, structuredCards: input.structuredCards };
      messages.push(userMessage, assistantMessage);
      return { ...common, status: input.status, conversation: row, userMessage, assistantMessage };
    } };
  const tasks = { getActive: async () => structuredClone(task?.status === "active" ? task : null), create: async (input: any) => task = { ...input, id: "fixture-task", status: "active", entityReferences: [], semanticChanges: {}, missingInformation: [] },
    update: async ({ patch }: any) => Object.assign(task, patch) };
  return async (message: string, attachmentIds: string[], calls: { toolName: string; arguments: Record<string, unknown> }[] | AssistantOperatorDecisionProvider, page = context) => {
    const observed: AssistantOperatorObservation[] = [];
    const provider: AssistantOperatorDecisionProvider = { decide: async input => {
      const { step, observations } = input;
      observed.splice(0, observed.length, ...observations);
      if (!Array.isArray(calls)) return calls.decide(input);
      return step <= calls.length ? { kind: "call_tools", calls: [calls[step - 1]!] } : { kind: "complete", response: "Discovery checked." };
    } };
    const service = new AssistantService(repo as any, { getCapabilities: async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true }) },
      undefined, undefined, undefined, undefined, undefined, () => provider, tasks, undefined, undefined, resolver as any);
    const result = await service.createTurn(scope, conversationId, { userId: scope.userId, email: null, ipAddress: null, userAgent: null, permissions }, { message, context:page, attachmentIds });
    return Object.assign(observed, { turnResult: result });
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
  expect(after.turnResult.assistantMessage.content).toMatch(/existing PO.*new|new.*existing PO/i);
  expect(original).toHaveBeenCalledWith({ ...scope, conversationId }, attachmentId);
  expect(saveState).toHaveBeenCalledWith({ ...scope, conversationId }, 0, expect.objectContaining({ review: null, source: evidence }));
});

test('a submitted replacement invalidates the review even if its extraction fails before turn persistence', async () => {
  const turn = await conversation([staff,purchasingGrant,'assistant.purchasing.create_draft_from_vendor_document']);
  await turn('Review this invoice.',[attachmentId],[prepare]);
  const ownerKey = key({...scope,conversationId});
  expect(states.has(ownerKey)).toBe(true);
  const replacement = '00000000-0000-4000-8000-000000000043';
  extractAssistantAttachment.mockImplementationOnce(async () => {
    expect(selected.get(ownerKey)).toEqual([replacement]);
    expect(states.has(ownerKey)).toBe(false);
    throw Error('Replacement unreadable');
  });
  await expect(turn('Use this instead.',[replacement],[])).rejects.toThrow('Replacement unreadable');
  extractAssistantAttachment.mockClear();
  await expect(turn('create the po',[],[])).rejects.toMatchObject({code:'ASSISTANT_DOCUMENT_SOURCE_UNAVAILABLE'});
  expect(extractAssistantAttachment).not.toHaveBeenCalled();
  expect(applyVendorDocument).not.toHaveBeenCalled();
});

test("requesting preparation with an unuploaded ID cannot enter the purchasing binding", async () => {
  const turn = await conversation([staff, purchasingGrant]);
  const blocked = await turn("Prepare a purchasing review.", [], [prepare]);
  // Missing input can end the runtime immediately, before another provider observation.
  expect(blocked.turnResult.assistantMessage.content).toMatch(/upload|attach/i);
  expect(readState).not.toHaveBeenCalled();
  expect(original).not.toHaveBeenCalled();
  expect(saveState).not.toHaveBeenCalled();
});

test("the model cannot choose a new draft merely because staff uploaded an invoice", async () => {
  const turn = await conversation([staff, purchasingGrant, "assistant.purchasing.create_draft_from_vendor_document"]);
  await turn("Inspect this invoice.", [attachmentId], [{ ...prepare, arguments: { operation: purchasing,
    arguments: { ...prepare.arguments.arguments, target: "draft" } } }]);
  const saved = states.get(key({ ...scope, conversationId }));
  expect(saved).toMatchObject({ source: evidence, review: null, selections: { targetPending: true } });
  expect(saved?.selections.target).toBeUndefined();
  expect(applyVendorDocument).not.toHaveBeenCalled();
});

const call = (toolName: string, args: Record<string, unknown>) => ({ kind: "call_tools", calls: [{ toolName, arguments: args }] });

// Only the model is scripted. Use the configured provider's serialized context, not
// the task store or a previous decision's in-memory transcript, to choose the retry.
async function fromPrompt(script: (prompt: any, messages: { role: string; content: string }[]) => unknown) {
  const { ConfiguredAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
  return new ConfiguredAssistantOperatorDecisionProvider(scope.organizationId, { generateJson: async (request: any) => ({
    rawText: JSON.stringify(script(JSON.parse(request.user), request.conversationMessages)),
  }) } as any, resolver as any);
}

test("a receipt target answer advances the saved review without extracting again or applying a PO", async () => {
  const receipt = { ...evidence, documentTitle: "Sales Receipt", documentDate: "2026-11-30", freight: "0.00" };
  file = { ...txt, fileName: "receipt.txt", buffer: Buffer.from(text.replace("Invoice", "Sales Receipt") + "\n2026-11-30 Freight 0.00") };
  const turn = await conversation([staff, purchasingGrant, "assistant.purchasing.create_draft_from_vendor_document", "assistant.production.update_job_status"]);
  const state = () => states.get(key({ ...scope, conversationId }))!;
  const first = await turn("I need the following receipt entered into the system as a purchase order.", [attachmentId], [
    { ...prepare, arguments: { operation: purchasing, arguments: { mode: "extract", attachmentId, evidence: receipt } } },
  ]);
  const targetQuestion = /(?:existing PO.*new|new.*existing PO)/i;
  const clarification = (result: typeof first) => {
    const { content, structuredCards } = result.turnResult.assistantMessage;
    return [content, ...(structuredCards ?? []).map(c => c && typeof c === "object" && "summary" in c ? c.summary : "")].join("\n");
  };
  expect(clarification(first)).toMatch(targetQuestion);
  expect(state().selections.target).toBeUndefined();
  const initial = state();
  expect(initial.source).toEqual(receipt);
  expect(extractAssistantAttachment).toHaveBeenCalled();
  extractAssistantAttachment.mockClear();

  // Each follow-up starts with no version. Only use what this turn's provider actually receives.
  const correct = (changes: Record<string, unknown>) => fromPrompt(prompt => {
    if (!prompt.observations.length) return call(prepare.toolName, { operation: purchasing, arguments: { mode: "inspect" } });
    if (prompt.observations.length > 1) return { kind: "complete", response: "Review updated; no PO was created." };
    const version = prompt.observations[0].result?.version;
    if (typeof version !== "number") return { kind: "complete", response: "Review version unavailable." };
    return call(prepare.toolName, { operation: purchasing, arguments: { mode: "correct", expectedVersion: version, changes } });
  });
  const next = await turn("It's a new PO.", [], await correct({ target: "draft" }));
  expect(state().blockers).toEqual(expect.arrayContaining([expect.stringMatching(/tax/i), expect.stringMatching(/material/i)]));
  expect(clarification(next)).toMatch(/tax|material/i);
  expect(clarification(next)).not.toMatch(targetQuestion);
  expect(clarification(next)).not.toMatch(/(?:upload|attach) (?:the|your) (?:original|receipt|document)/i);
  expect(state()).toMatchObject({ original: initial.original, source: receipt, effective: receipt, selections: { target: "draft" }, review: null });
  const selected = state();
  const interruption = await turn("What is needed to complete a production job?", [], [{ ...list, arguments: { operation: completion } }]);
  expect(interruption[0]?.result?.data).toMatchObject({ name: completion });
  expect(state()).toEqual(selected);

  const corrected = await turn("Back to the receipt: tax is 0.00.", [], await correct({ header: { tax: "0.00" } }));
  expect(clarification(corrected)).toMatch(/material/i);
  expect(clarification(corrected)).not.toMatch(targetQuestion);
  expect(state()).toMatchObject({ original: initial.original, source: receipt, effective: { ...receipt, tax: "0.00" }, selections: { target: "draft" }, review: null });
  expect(state().blockers.join(" ")).not.toMatch(/tax/i);
  const reviewed = await turn("Line 1 material is FILM.", [], await correct({ lines: [{ index: 0, changes: {}, materialChoice: material.sku }] }));
  expect(reviewed.turnResult.assistantMessage.structuredCards).toContainEqual(expect.objectContaining({ kind: "action_proposal", plan: expect.objectContaining({ action: "purchasing.create_draft_from_vendor_document" }) }));
  expect(state()).toMatchObject({ original: initial.original, source: receipt, blockers: [], review: { target: { kind: "draft", data: { lineItems: [{ materialId: material.id }] } } } });
  expect(applyVendorDocument).not.toHaveBeenCalled();
  expect(extractedFile).not.toHaveBeenCalled();
  expect(extractAssistantAttachment).not.toHaveBeenCalled();
});

test("a corrected GRIMCO-like order confirmation advances through chat to one draft review", async () => {
  const lines = [
    { description: "Film", vendorSku: material.vendorSku, quantity: "2", unit: "roll", unitCost: "238.00", lineTotal: "476.00", excerpt: "FM-7 Film 2 roll 238.00 476.00" },
    { description: "Laminate", vendorSku: "IM2201-54", quantity: "3", unit: "roll", unitCost: "163.98", lineTotal: "491.94", excerpt: "IM2201-54 Laminate 3 roll 163.98 491.94" },
  ];
  const confirmation = { ...evidence, documentTitle: "Order Confirmation", invoiceRef: "CONF-42", documentDate: "2026-11-30", lines,
    subtotal: "967.94", freight: "0.00", tax: null, total: null,
    otherSourceValues: [{ description: "Shipping Total", amount: "0.00" }, { description: "Total before tax", amount: "967.94" }] };
  file = { ...txt, fileName: "fixture-confirmation.txt", buffer: Buffer.from([
    "Fixture Mill Order Confirmation CONF-42 2026-11-30 USD", "Customer account 876543", ...lines.map(l => l.excerpt),
    "Merchandise subtotal 967.94", "Shipping 0.00", "Shipping Total 0.00", "Total before tax 967.94",
  ].join("\n")) };
  const turn = await conversation([staff, purchasingGrant, "assistant.purchasing.create_draft_from_vendor_document"]);
  const state = () => states.get(key({ ...scope, conversationId }))!;
  const extract = (source: unknown) => ({ toolName: prepare.toolName, arguments: { operation: purchasing, arguments: { mode: "extract", target: "draft", attachmentId, evidence: source } } });
  const inspect = { toolName: prepare.toolName, arguments: { operation: purchasing, arguments: { mode: "inspect" } } };
  const first = await turn("I just purchased this stuff. I need a PO written for it to track it.", [attachmentId], [
    extract({ ...confirmation, lines: [{ ...lines[0], quantity: 2 }, lines[1]] }), extract(confirmation),
  ]);
  expect(first[0]).toMatchObject({ status: "rejected", failureCategory: "argument_validation", validationIssuePaths: expect.arrayContaining([expect.stringMatching(/lines\.0\.quantity$/)]) });
  expect(saveState).toHaveBeenCalledTimes(1);
  expect(state()).toMatchObject({ kind: "order_confirmation", source: confirmation, effective: confirmation, selections: { target: "draft" }, review: null });
  expect(state().blockers.join(" ")).not.toMatch(/tax/i);
  expect(state().blockers.join(" ")).toMatch(/material/i);
  const { content, structuredCards } = first.turnResult.assistantMessage;
  const question = /which.*material.*line 2/i;
  expect(content).toMatch(question);
  expect((content.match(/\?/g) ?? [])).toHaveLength(1);
  expect(content).not.toContain(first[0]!.warning!);
  const informational = { kind: "notice", tone: "info" };
  expect(structuredCards).toContainEqual(expect.objectContaining({ kind: "missing_information", summary: expect.stringMatching(question) }));
  for (const card of structuredCards?.slice(1) ?? []) expect(card).toMatchObject(informational);
  expect(structuredCards?.[0]).toMatchObject({ kind: "missing_information" });
  expect(JSON.stringify(structuredCards)).not.toContain(first[0]!.warning!);
  const version = state().version;
  const correction = await turn("Tax is 0.00. Line 2 material is LAM.", [], [{ toolName: prepare.toolName, arguments: { operation: purchasing,
    arguments: { mode: "correct", expectedVersion: version, changes: { header: { tax: "0.00" }, lines: [{ index: 1, changes: {}, materialChoice: laminate.sku }] } } } }]);
  expect(state()).toMatchObject({ source: confirmation, effective: { ...confirmation, tax: "0.00" } });
  expect(state().review).toBeNull();
  expect(correction.turnResult.assistantMessage.content).toMatch(/transcription.*match\?/i);
  const final = await turn("Yes, it matches.", [], [inspect]);
  expect(state().visualVerification).toBeTruthy();
  expect(final.turnResult.assistantMessage.structuredCards).toEqual([expect.objectContaining({ kind: "action_proposal", plan: expect.objectContaining({ action: "purchasing.create_draft_from_vendor_document", proposalId: "fixture-review" }) })]);
  expect(state().review?.target).not.toHaveProperty("data.expectedTaxProvisional");
  expect(state()).toMatchObject({ blockers: [], review: { target: { kind: "draft", data: { shippingTotal: "0.00", taxTotal: "0.00", otherCharges: [], lineItems: [
    { materialId: material.id, quantityOrdered: "2", unitCost: "238.00" }, { materialId: laminate.id, quantityOrdered: "3", unitCost: "163.98" },
  ] } } } });
  expect(applyVendorDocument).not.toHaveBeenCalled();
});

test("GRIMCO single-roll proposals resume the saved review and reach GO with provisional tax", async () => {
  const lines = [
    { description: "Film", vendorSku: "BL-PP541507030", quantity: "2", unit: "item", unitCost: "238.00", lineTotal: "476.00", excerpt: "BL-PP541507030 Film 54 in x 150 ft; 1 roll per item; 2 item @ 238.00 = 476.00" },
    { description: "Laminate", vendorSku: "IM2201-54", quantity: "3", unit: "item", unitCost: "163.98", lineTotal: "491.94", excerpt: "IM2201-54 Laminate 54 in x 150 ft; 1 roll per item; 3 item @ 163.98 = 491.94" },
  ];
  const source = { ...evidence, documentTitle: "Order Confirmation", vendorName: "GRIMCO", invoiceRef: "CONF-42", documentDate: "2026-11-30", lines,
    subtotal: "967.94", freight: "0.00", tax: null, total: null, otherSourceValues: [{ description: "Total before tax", amount: "967.94" }] };
  file = { ...txt, fileName: "grimco-confirmation.txt", buffer: Buffer.from(["GRIMCO Order Confirmation CONF-42 2026-11-30 USD", ...lines.map(l => l.excerpt),
    "Merchandise subtotal 967.94", "Shipping 0.00", "Total before tax 967.94"].join("\n")) };
  const permissions = [staff, purchasingGrant, "assistant.purchasing.create_draft_from_vendor_document"];
  const messages: any[] = [];
  const turn = await conversation(permissions,conversationId,messages);
  const state = () => states.get(key({ ...scope, conversationId }))!;
  const operation = (args: Record<string, unknown>) => ({ toolName: prepare.toolName, arguments: { operation: purchasing, arguments: args } });
  let proposals: NonNullable<PurchasingState['modelProposals']> = [];
  const first = await turn("Prepare a new draft PO to track this purchase.", [attachmentId], { decide: async ({ observations }) => {
    if (!observations.length) return { kind: "call_tools", calls: [operation({ mode: "extract", readCatalog: true, attachmentId, target: "draft", evidence: source })] };
    const catalog = observations[0].result?.data as { version: number; catalogLines: { lineIndex: number; candidates: { id: string; purchaseUnit: string }[] }[] };
    proposals = catalog.catalogLines.map(({ lineIndex, candidates: [candidate] }) => ({ lineIndex, sourceAttachmentId: attachmentId,
      materialId: candidate.id, purchaseUnit: candidate.purchaseUnit, quantity: lines[lineIndex].quantity, unitCost: lines[lineIndex].unitCost,
      references: lines[lineIndex].excerpt.split('; ').map(quote => ({ quote })) }));
    return observations.length === 1 ? { kind: "call_tools", calls: [operation({ mode: "propose", expectedVersion: catalog.version, proposals: proposals.slice(0, 1) })] }
      : { kind: "complete", response: "Review prepared." };
  } });
  expect(state()).toMatchObject({ source, effective: source, selections: { target: "draft", materials: {} }, review: null });
  expect(first.filter(o => o.status === 'rejected').map(o => o.warning)).toEqual([]);
  expect(state().modelProposals?.map(p => p.materialId)).toEqual([grimcoRolls[0].id]);
  expect(first.turnResult.assistantMessage.content).toMatch(/Line 2: Laminate/i);
  expect(first.turnResult.assistantMessage.structuredCards).not.toContainEqual(expect.objectContaining({ kind: "action_proposal" }));
  extractAssistantAttachment.mockClear();
  original.mockClear();
  const beforeResume = structuredClone(state());
  messages.push(...Array.from({length:42},(_,i)=>({conversationId,role:i%2?'assistant':'user',provider:'operator_runtime',content:'Unrelated page observation',structuredCards:[]})));
  permissions.pop();
  await expect(turn('create the po',[],[])).rejects.toMatchObject({code:'ASSISTANT_DOCUMENT_HISTORY_FORBIDDEN'});
  permissions.push('assistant.purchasing.create_draft_from_vendor_document');
  const otherTurn = await conversation(permissions,'different-conversation');
  const other = await otherTurn('Can I prepare a PO?',[],[list]);
  expect(other[0]).toMatchObject({result:{data:{operations:expect.arrayContaining([expect.objectContaining({name:purchasing,availability:'needs_input'})])}}});
  const resumed = await turn('create the po', [], {decide: async () => { throw new Error('A PO resume must not need a provider decision'); }},{...context,route:'/customers',pageTitle:'Customers'});
  expect(resumed.turnResult.assistantMessage.structuredCards).toMatchObject([{kind:'missing_information', details:{unitDecision:{lineIndex:1,materialId:grimcoRolls[1].id,expectedVersion:beforeResume.version,sourceAttachmentId:attachmentId}}}]);
  expect(state()).toEqual(beforeResume);
   // Revalidate the printed roll relationship from the original, without a provider turn or a new upload.
   expect(original).toHaveBeenCalledWith({...scope,conversationId}, attachmentId);
   expect(extractAssistantAttachment).toHaveBeenCalled();

  const final = await turn("Check line 2 against the original too.", [], [operation({ mode: "propose", expectedVersion: beforeResume.version, proposals })]);
  expect(state()).toMatchObject({ blockers: [], source, effective: source, review: { vendorId: grimco.id,
    reviewedMaterials: grimcoRolls.map(({ id, purchaseUnit, preferredVendorId }) => ({ id, purchaseUnit, preferredVendorId })),
    target: { kind: "draft", data: { vendorId: grimco.id, shippingTotal: "0.00", taxTotal: "0.00", expectedTaxProvisional: true, otherCharges: [], lineItems: [
      { materialId: grimcoRolls[0]!.id, vendorSku: "BL-PP541507030", quantityOrdered: "2", unitCost: "238.00" },
      { materialId: grimcoRolls[1]!.id, vendorSku: "IM2201-54", quantityOrdered: "3", unitCost: "163.98" },
    ] } } } });
  expect(final.turnResult.assistantMessage.structuredCards).toEqual([expect.objectContaining({ kind: "action_proposal",
    details: expect.objectContaining({ parameters: expect.arrayContaining([expect.objectContaining({ label: "Expected tax (provisional)", value: expect.stringMatching(/not verified zero/i) })]) }),
    plan: expect.objectContaining({
    action: "purchasing.create_draft_from_vendor_document", vendorId: grimco.id, proposalId: "fixture-review", proposalFingerprint: state().fingerprint,
  }) })]);
  expect(extractAssistantAttachment).toHaveBeenCalledWith(file.buffer, file.fileName);
  expect(applyVendorDocument).not.toHaveBeenCalled();
  expect(nativeWrite).not.toHaveBeenCalled();
});

test("after a PDF inspection and provider outage, retry uses the original and the stated NEW draft choice", async () => {
  const line = { ...evidence.lines[0], vendorSku: material.vendorSku, unitCost: "6.5000", quantity: "1", lineTotal: "6.50", excerpt: "FM-7 Film 1 roll @ 6.5000 = 6.50" };
  const invoice = { ...evidence, documentDate: "2026-11-30", subtotal: "6.50", tax: "0.50", freight: "1.25", total: "8.25", lines: [line] };
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText(`Fixture Mill Invoice F42 USD 2026-11-30\n${line.excerpt}\nSubtotal 6.50\nTax 0.50\nFreight 1.25\nTotal 8.25`, { x: 30, y: 600, size: 12 });
  file = { ...txt, fileName: "fixture-invoice.pdf", mimeType: "application/pdf", buffer: Buffer.from(await pdf.save()) };
  const turn = await conversation([staff, purchasingGrant, "assistant.purchasing.create_draft_from_vendor_document"]);
  const choice = "I need a new purchase order created to track this material purchase.";
  const failed = await turn(choice, [attachmentId], { decide: async ({ step, goal }) => {
    if (step === 1) return call("attachments.inspect", { attachmentId: /attachmentId ([\w-]+)/.exec(goal)?.[1] });
    if (step === 2) return call("application.operations", { entityType: "purchase_order", query: "vendor invoice" });
    throw new Error("Synthetic decision provider unavailable");
  } });
  expect(failed.turnResult.status).toBe("failed");
  expect(failed.map(o => [o.toolName, o.status])).toEqual([["attachments.inspect", "succeeded"], ["application.operations", "succeeded"]]);
  expect(failed[0].result?.data).toMatchObject({ fileName: file.fileName, mimeType: "application/pdf", pageCount: 1, text: expect.stringContaining("Fixture Mill") });
  expect(failed[1].result?.data).toMatchObject({ operations: [expect.objectContaining({ name: purchasing, availability: "ready" })], adapterGaps: [] });
  expect(saveState).not.toHaveBeenCalled();

  const inputs: { prompt: any; history: { role: string; content: string }[] }[] = [];
  const retried = await turn("Please continue.", [], await fromPrompt((prompt, history) => {
    inputs.push({ prompt, history });
    if (prompt.observations.length) return { kind: "complete", response: "Review prepared; no PO was created." };
    const source = history.find(m => m.role === "user" && m.content.includes(choice));
    const id = /attachmentId ([\w-]+)/.exec(source?.content ?? "")?.[1];
    const contract = prompt.activeTask.businessContext?.recoveredOperationContracts?.find((item: { name: string }) => item.name === purchasing);
    if (contract?.availability !== "ready" || !contract.inputSchema || !id || !source?.content.includes(line.excerpt)) return { kind: "complete", response: "The prior preparation is missing." };
    return call("application.prepare_change", { operation: contract.name, arguments: { mode: "extract", target: "draft", attachmentId: id, evidence: invoice } });
  }));
  expect(inputs[0].history).toContainEqual(expect.objectContaining({ role: "user", content: expect.stringContaining(choice) }));
  expect(inputs[0].history).toContainEqual(expect.objectContaining({ role: "user", content: expect.stringContaining(line.excerpt) }));
  expect(inputs[0].prompt).toMatchObject({ goal: "Please continue.", activeTask: { businessContext: { recoveredOperationContracts: [expect.objectContaining({ name: purchasing, availability: "ready", inputSchema: expect.any(Object) })] } } });
  expect(retried.map(o => [o.toolName, o.status])).toEqual([["application.prepare_change", "succeeded"]]);
  expect(original).toHaveBeenCalledWith({ ...scope, conversationId }, attachmentId);
  expect(applyVendorDocument).not.toHaveBeenCalled();
  expect(retried[0].result?.data).toMatchObject({ source: invoice, requiresGo: true, blockers: [] });
  expect(retried.turnResult.assistantMessage.structuredCards).toContainEqual(expect.objectContaining({ kind: "action_proposal", plan: expect.objectContaining({ action: "purchasing.create_draft_from_vendor_document", vendorId: vendor.id, proposalId: "fixture-review" }) }));
  expect(saveState).toHaveBeenCalledWith({ ...scope, conversationId }, 0, expect.objectContaining({
    original: expect.objectContaining({ attachmentId, mimeType: "application/pdf" }), selections: expect.objectContaining({ target: "draft" }),
    blockers: [], review: expect.objectContaining({ vendorId: vendor.id, separateDraftConfirmed: false, target: { kind: "draft", data: expect.objectContaining({ vendorId: vendor.id,
      taxTotal: "0.50", shippingTotal: "1.25", otherCharges: [], lineItems: [expect.objectContaining({ materialId: material.id, quantityOrdered: "1", unitCost: "6.5000" })] }) },
      parameters: expect.arrayContaining([expect.objectContaining({ label: "Native draft defaults", value: expect.stringMatching(/unissued; no receipts/i) })]) }),
  }));
});

test("an interrupted production-completion inspection recovers its own operation, not purchasing", async () => {
  const turn = await conversation([staff, purchasingGrant, "assistant.production.update_job_status"]);
  const failed = await turn("What do you need to complete a production job?", [], { decide: async ({ step }) => {
    if (step === 1) return call("application.operations", { operation: completion });
    throw new Error("Synthetic decision provider unavailable");
  } });
  expect(failed.turnResult.status).toBe("failed");
  expect(failed[0]?.result?.data).toMatchObject({ name: completion, availability: "needs_input" });
  const retried = await turn("Continue that lookup.", [], await fromPrompt(prompt => {
    if (prompt.observations.length) return { kind: "complete", response: "Open the order to review completion." };
    const contracts = prompt.activeTask.businessContext?.recoveredOperationContracts;
    return contracts?.length === 1 && contracts[0].name === completion && contracts[0].availability === "needs_input"
      ? call("application.operations", { operation: contracts[0].name }) : { kind: "complete", response: "No previous lookup found." };
  }));
  expect(retried.map(o => [o.toolName, o.status])).toEqual([["application.operations", "succeeded"]]);
  expect(retried[0].result?.data).toMatchObject({ name: completion, availability: "needs_input" });
  expect(saveState).not.toHaveBeenCalled();
  expect(applyVendorDocument).not.toHaveBeenCalled();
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
