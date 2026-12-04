import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, jest, test } from "@jest/globals";
import { AssistantMaterialChoice } from "./AssistantMaterialChoice";
import { AssistantDock, ResultCards } from "./AssistantWorkspace";
import { useAssistantWorkspace } from "./AssistantWorkspaceProvider";
import type { AssistantMessage } from "@shared/assistantContracts";
import { AssistantPlanCard } from "./AssistantPlanCard";
import { buildSafeAssistantContext } from "./assistantWorkspaceCore";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { useVendorPurchasingInteraction } from "@/hooks/useAssistantApi";
jest.mock("@/lib/apiConfig", () => ({ apiUrl: (path: string) => path }));
jest.mock("./AssistantWorkspaceProvider", () => ({useAssistantWorkspace: jest.fn()}));
jest.mock("@/lib/queryClient", () => ({ ...jest.requireActual<typeof import("@/lib/queryClient")>("@/lib/queryClient"), apiRequest: jest.fn() }));
jest.mock("@/components/PurchasingMaterialAdjustment", () => ({ PurchasingMaterialAdjustment: ({materialId, onSaved, onOpenChange}: {materialId:string; onSaved:()=>void; onOpenChange:(open:boolean)=>void}) =>
  <div role="dialog" data-material={materialId}><button onClick={() => onOpenChange(false)}>Cancel native edit</button><button onClick={onSaved}>Simulate native save</button></div> }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLElement;
const film = { materialId: "opaque-A", label: "Matte adhesive vinyl (MV-54), 54 in x 150 ft, roll", dimensionConflict: false };
const choose = jest.fn<React.ComponentProps<typeof AssistantMaterialChoice>["onChoice"]>();
beforeEach(() => { host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host); choose.mockReset().mockResolvedValue(undefined); });
afterEach(() => { act(() => root.unmount()); host.remove(); jest.restoreAllMocks(); });
function show(overrides: Partial<React.ComponentProps<typeof AssistantMaterialChoice>> = {}) {
  act(() => root.render(<AssistantMaterialChoice line="Line 2: White vinyl" candidates={[film]} onChoice={choose} {...overrides} />));
}
const button = (label: string) => Array.from(host.querySelectorAll("button")).find(node => node.textContent === label)!;

const unitIdentity = { reviewId: "review-A", expectedVersion: 3, lineIndex: 0, sourceAttachmentId: "12400000-0000-4000-b000-000000000123", materialId: film.materialId };
const postUnit = jest.fn<NonNullable<React.ComponentProps<typeof ResultCards>["onMaterialChoice"]>>();
function renderUnit({ stage = "question", canConfirm = true, disabledReason, unverified = false, attachmentId = unitIdentity.sourceAttachmentId, conversion = "1", version = 3, conflict = false, acknowledgement }:
  { stage?: "question" | "correction"; canConfirm?: boolean; disabledReason?: string; unverified?: boolean; attachmentId?: string; conversion?: string; version?: number; conflict?: boolean; acknowledgement?: string } = {}) {
  postUnit.mockReset().mockResolvedValue(undefined);
  const parameters = [{ label: "Transcription", value: unverified ? "Unverified transcription" : "Checked by staff against complete original; not machine-verified." }, { label: "Line 1", value: "VINYL | Film | 2 EA @ 50; extended 100.\nSource excerpt: 2 EA matte rolls" }];
  parameters.push({label:"Original", value:"invoice.pdf"}, {label:"Matched vendor",value:"Film supplier"}, ...Object.entries({Name:"Matte vinyl", SKU:"MV-54", Form:"roll", Width:"54 in", Length:"150 ft", "Purchase unit":"roll", "Inventory unit":"each", "Inventory units per purchase unit":conversion}).map(([label,value]) => ({label:`Material: ${label}`,value})));
  const details = { reviewKind: "vendor_purchasing", sourceAttachmentId: attachmentId, parameters, acknowledgement, unitDecision: { ...unitIdentity, expectedVersion:version, question: "Does each EA on this line mean one roll?", stage, canConfirm }, ...(conflict && {materialSelection:{reviewId:unitIdentity.reviewId, expectedVersion:version, sourceAttachmentId:attachmentId, lines:[{lineIndex:0,candidates:[{...film, dimensionConflict:true}]}]}}) };
  act(() => root.render(<article><ResultCards cards={[{kind:"missing_information", title:"Vendor document review", summary:"Review the units", sourceLinks:[], details}]} context={{} as never} executionPlans={{}} conversationId="chat/A" onCancelPlan={async () => {}} onCreatePlan={async () => {}} onConfirmPlan={async () => {}} onMaterialChoice={postUnit} materialDisabledReason={disabledReason} /></article>));
}

test.each([["Yes", "yes"], ["No", "no"], ["Correct details", "correct"]])("%s sends only the scoped unit decision", async (label, decision) => {
  renderUnit();
  expect(host.querySelector("h4")?.textContent).toBe("Does each EA on this line mean one roll?");
  expect(host.textContent).toContain("2 EA matte rolls");
  expect(host.querySelector("input, [role=dialog]")).toBeNull();
  await act(async () => { button(label).click(); button(label).click(); });
  expect(postUnit.mock.calls).toEqual([[{...unitIdentity, action:"unit", decision}]]);
});

test("incomplete native facts cannot be confirmed; unverified transcriptions can clarify units but not approve a PO", () => {
  renderUnit({canConfirm:false});
  expect(button("Yes").disabled).toBe(true);
  expect(button("Correct details").disabled).toBe(false);
  renderUnit({disabledReason:"Earlier review."});
  expect(["Yes", "No", "Correct details"].every(label => button(label).disabled)).toBe(true);
  renderUnit({unverified:true});
  expect(button("Yes").disabled).toBe(false);
  expect(host.querySelector("h5")?.parentElement?.textContent).toContain("Unverified transcription");
  expect(button("GO")).toBeUndefined();
  renderUnit({attachmentId:"another-attachment"});
  expect(button("Correct details")).toBeUndefined();
});

test("a dimension conflict offers another material instead of editing the unit", () => {
  renderUnit({conflict:true});
  expect(button("No, show alternatives").disabled).toBe(false);
  expect(button("Yes, use this material").disabled).toBe(true);
  expect(button("Correct details")).toBeUndefined();
});

test("a late resume cannot lock the replacement review", async () => {
  renderUnit({stage:"correction"});
  let finish!: () => void;
  postUnit.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(undefined); }));
  act(() => button("Recheck saved details").click());
  renderUnit({version:4});
  await act(async () => finish());
  expect(button("Yes").disabled).toBe(false);
  expect(host.querySelector('[role="status"]')?.textContent).not.toContain("Review updated.");
});

test.each(["Not configured", "1"])('displays the saved conversion "%s" verbatim alongside the reviewed document', conversion => {
  renderUnit({conversion, canConfirm:conversion === "1"});
  const groups = Array.from(host.querySelectorAll("h5"));
  const catalog = groups.find(node => node.textContent === "Material catalog")!.parentElement!;
  const read = (label:string) => Array.from(catalog.querySelectorAll("dt")).find(node => node.textContent === label)?.nextElementSibling?.textContent;
  expect(read("Inventory units per purchase unit")).toBe(conversion);
  expect([read("Name"),read("SKU"),read("Form"),read("Width"),read("Length"),read("Purchase unit"),read("Inventory unit")]).toEqual(["Matte vinyl","MV-54","roll","54 in","150 ft","roll","each"]);
  expect(catalog.textContent).not.toContain("675");
  const doc = groups.find(node => node.textContent === "Document context")!.parentElement!;
  for (const field of ["invoice.pdf", "Film supplier", "Checked by staff", "2 EA @ 50; extended 100"]) expect(doc.textContent).toContain(field);
});

test("native edit opens for the reviewed material, cancellation is inert, and save rechecks the same review", async () => {
  renderUnit({stage:"correction"});
  expect(button("Yes")).toBeUndefined();
  act(() => button("Open Material Editor").click());
  expect(host.querySelector('[role="dialog"]')?.getAttribute("data-material")).toBe(unitIdentity.materialId);
  act(() => button("Cancel native edit").click());
  expect(postUnit).not.toHaveBeenCalled();
  act(() => button("Open Material Editor").click());
  await act(async () => button("Simulate native save").click());
  expect(postUnit.mock.calls).toEqual([[{...unitIdentity, action:"unit", decision:"resume"}]]);
  expect(host.querySelector('[role="dialog"]')).toBeNull();
  renderUnit({version:4, acknowledgement:"Reloaded the saved Material terms for line 1."});
  expect(host.querySelector('[role="status"]')?.textContent).toBe("Reloaded the saved Material terms for line 1.");
  expect(button("Yes").disabled).toBe(false);
  expect(postUnit).not.toHaveBeenCalled();
});

const headerIdentity = {reviewId:unitIdentity.reviewId, sourceAttachmentId:unitIdentity.sourceAttachmentId};

test("a saved review keeps the printed currency separate from the tenant default at the tax question and at GO", () => {
  const provenance = [
    {label:"Printed currency", value:"not supplied"},
    {label:"Applied currency", value:"USD (organization default)"},
  ];
  const question = "How much tax did the vendor charge in USD? Enter 0 if none was charged.";
  const context = buildSafeAssistantContext("/assistant", "Assistant");
  const onConfirm = jest.fn(async () => undefined);
  const onAnswer = jest.fn(async () => undefined);
  const saved = {kind:"missing_information" as const, title:"Vendor document review", summary:question, sourceLinks:[], details:{
    reviewKind:"vendor_purchasing", sourceAttachmentId:headerIdentity.sourceAttachmentId, question,
    parameters:[{label:"Original", value:"invoice.pdf"}, ...provenance, {label:"Still needed", value:question}],
    fieldDecision:{...headerIdentity, expectedVersion:5, field:"tax", question},
  }};
  act(() => root.render(<ResultCards cards={[saved]} context={context} executionPlans={{}} conversationId="review-chat" onCancelPlan={async () => undefined} onCreatePlan={async () => undefined} onConfirmPlan={onConfirm} onMaterialChoice={onAnswer} />));
  expect(host.querySelector("h4")?.textContent).toBe(question);
  expect(host.querySelector("input")?.value).toBe("");
  expect(button("Save tax amount").disabled).toBe(true);
  expect(button("Yes, USD")).toBeUndefined();
  expect(button("No, another currency")).toBeUndefined();
  expect(host.querySelector("button[aria-label^='GO:']")).toBeNull();
  const details = host.querySelector("details")!;
  act(() => details.querySelector("summary")!.click());
  const values = (parent: HTMLElement) => Array.from(parent.querySelectorAll("dt"), term => [term.textContent?.trim().replace(/:$/, ""), term.nextElementSibling?.textContent]);
  const expected = provenance.map(row => [row.label, row.value]);
  expect(values(details)).toEqual(expect.arrayContaining(expected));
  expect(onAnswer).not.toHaveBeenCalled();

  const plan = {id:"draft-plan", action:"purchasing.create_draft_from_vendor_document", status:"awaiting_confirmation", planVersion:2, confirmationAvailable:true, confirmationToken:"review-token",
    preview:{summary:"Review draft purchase order", purchasingReview:[...provenance, {label:"Tax", value:"0.00"}]}};
  act(() => root.render(<AssistantPlanCard card={{kind:"action_plan", plan}} context={context} allowGenericConfirmation onConfirm={onConfirm} genericActionLabel="Create draft purchase order" />));
  const go = host.querySelector<HTMLButtonElement>("button[aria-label='GO: Create draft purchase order']")!;
  expect(values(host)).toEqual(expect.arrayContaining(expected));
  expect(onConfirm).not.toHaveBeenCalled();
  act(() => go.click());
  expect(onConfirm.mock.calls).toEqual([[{planId:"draft-plan", expectedPlanVersion:2, confirmationToken:"review-token", context}]]);
});

function renderField(field: "currency" | "tax" | "separate", version: number, acknowledgement: string, overrides: {sourceAttachmentId?: string; disabledReason?: string} = {}) {
  const question = field==='separate' ? 'Possible existing PO-7. Prepare a separate draft?' : field === "currency" ? "Are the amounts in USD?" : "How much tax did the vendor charge in USD?";
  const details = {reviewKind:"vendor_purchasing", sourceAttachmentId:overrides.sourceAttachmentId ?? headerIdentity.sourceAttachmentId, parameters:[{label:"Original", value:"invoice.pdf"}], acknowledgement, fieldDecision:{...headerIdentity, expectedVersion:version, field, question}};
  act(() => root.render(<article><ResultCards cards={[{kind:"missing_information", title:"Vendor document review", summary:"Review", sourceLinks:[], details}]} context={{} as never} executionPlans={{}} conversationId="chat/A" onCancelPlan={async () => {}} onCreatePlan={async () => {}} onConfirmPlan={async () => {}} onMaterialChoice={postUnit} materialDisabledReason={overrides.disabledReason} /></article>));
}

test('a separate draft requires a scoped click, not a chat command or GO',async()=>{
  postUnit.mockReset().mockResolvedValue(undefined);
  renderField('separate',7,'');
  expect(host.textContent).toContain('PO-7');
  await act(async()=>button('Prepare a separate draft for review').click());
  expect(postUnit.mock.calls).toEqual([[{...headerIdentity,expectedVersion:7,action:'separate'}]]);
  expect(button('GO')).toBeUndefined();
});

test.each([["Yes, USD", "yes"], ["No, another currency", "no"]])("unit acknowledgement precedes currency question; %s submits one scoped answer", async (label, decision) => {
  renderUnit();
  await act(async () => button("Yes").click());
  expect(host.textContent).not.toContain("Confirmed the purchase unit");
  renderField("currency", 4, "Confirmed the purchase unit for Matte vinyl on line 1.");
  expect(host.querySelector('[role="status"]')?.textContent).toBe("Confirmed the purchase unit for Matte vinyl on line 1.");
  expect(host.querySelector("h4")?.textContent).toBe("Are the amounts in USD?");
  expect(host.querySelector("input")).toBeNull();
  await act(async () => { button(label).click(); button(label).click(); });
  expect(postUnit.mock.calls).toEqual([[{...unitIdentity, action:"unit", decision:"yes"}], [{...headerIdentity, expectedVersion:4, action:"currency", decision}]]);
  expect(button("GO")).toBeUndefined();
});

test.each(["0", "12.30"])("tax requires explicit valid decimal input and sends %s exactly", async amount => {
  postUnit.mockReset().mockResolvedValue(undefined);
  renderField("tax", 5, "Currency confirmed as USD.");
  const input = host.querySelector("input")!;
  expect(input.labels?.[0].textContent).toBe("Tax amount (USD)");
  const change = (value:string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", {bubbles:true}));
  });
  for (const value of ["", "-1", "0.001", "1e2", "100000000"]) {
    change(value);
    expect(button("Save tax amount").disabled).toBe(true);
    act(() => { input.form!.dispatchEvent(new Event("submit", {bubbles:true, cancelable:true})); });
  }
  expect(postUnit).not.toHaveBeenCalled();
  change(amount);
  await act(async () => button("Save tax amount").click());
  expect(postUnit.mock.calls).toEqual([[{...headerIdentity, expectedVersion:5, action:"tax", amount}]]);
});

test("an earlier or mismatched field card cannot answer for another review", () => {
  renderField("currency", 3, "", {disabledReason:"Earlier review."});
  expect(button("Yes, USD").disabled).toBe(true);
  renderField("currency", 3, "", {sourceAttachmentId:"different-source"});
  expect(button("Yes, USD")).toBeUndefined();
});

test("a stale recheck never reopens the editor or silently confirms new terms", async () => {
  renderUnit({stage:"correction"});
  postUnit.mockRejectedValueOnce({status:409});
  await act(async () => button("Recheck saved details").click());
  expect(host.querySelector('[role="status"]')?.textContent).toContain("review has changed");
  expect(button("Open Material Editor").disabled).toBe(true);
  expect(button("Recheck saved details").disabled).toBe(true);
  expect(postUnit.mock.calls).toEqual([[{...unitIdentity, action:"unit", decision:"resume"}]]);
});

test("compares the document line with only supplied catalog facts and selects the opaque choice once", async () => {
  let finish!: () => void;
  choose.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
  show();
  for (const value of ["Line 2: White vinyl", film.label]) expect(host.textContent).toContain(value);
  expect(host.textContent).not.toContain(film.materialId);
  const yes = button("Yes, use this material");
  act(() => { yes.click(); yes.click(); });
  expect(choose.mock.calls).toEqual([[{ action: "select", materialId: film.materialId }]]);
  expect(yes.disabled).toBe(true);
  expect(host.querySelector('[role="status"]')?.textContent).toMatch(/Updating/);
  await act(async () => finish());
  expect(yes.disabled).toBe(true);
});

test("rejects the suggestion without selecting it; a stale response locks the old review", async () => {
  choose.mockRejectedValue({ status: 409 });
  show();
  await act(async () => button("No, show alternatives").click());
  expect(choose.mock.calls).toEqual([[{ action: "dismiss", materialId: film.materialId }]]);
  expect(host.textContent).toContain("review has changed");
  expect(button("Yes, use this material").disabled).toBe(true);
});

test("zero results provide a labeled search; Enter submits a query, not a material selection", async () => {
  show({ candidates: [] });
  expect(host.textContent).toMatch(/No matching materials/);
  const input = host.querySelector("input")!;
  expect(input.labels?.[0].textContent).toBe("Search for another material");
  expect(button("Search").disabled).toBe(true);
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "  film  ");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(choose.mock.calls).toEqual([[{ action: "search", query: "film" }]]);
});

test("multiple choices require an explicit selection, omit unavailable facts and honor disabled controls", async () => {
  const candidates = [film, { materialId: "opaque-B", label: "Uncoated vinyl", dimensionConflict: false }];
  show({ candidates, disabledReason: "Read-only review" });
  const options = host.querySelectorAll<HTMLButtonElement>("li button");
  expect(options).toHaveLength(2);
  expect(options[1].closest("li")!.textContent).not.toMatch(/SKU|Dimensions|Purchase unit/);
  act(() => options[1].click());
  expect(choose).not.toHaveBeenCalled();
  show({ candidates });
  await act(async () => options[1].click());
  expect(choose.mock.calls).toEqual([[{ action: "select", materialId: "opaque-B" }]]);
});

test("a dimension conflict cannot be accepted", () => {
  show({ candidates: [{ ...film, dimensionConflict: true }] });
  expect(host.textContent).toContain("Dimensions conflict");
  expect(button("Yes, use this material").disabled).toBe(true);
  expect(button("No, show alternatives").disabled).toBe(false);
});

test("the workspace posts revision-bound search, refreshes only that conversation, and keeps focus at the new result", async () => {
  const sourceAttachmentId = "12400000-0000-4000-b000-000000000123";
  const client = new QueryClient();
  const invalidate = jest.spyOn(client, "invalidateQueries");
  jest.mocked(apiRequest).mockResolvedValue(reply({cards: [], content: "Updated"}));
  function Review({ version, withSource }: { version: number; withSource: boolean }) {
    const mutation = useVendorPurchasingInteraction();
    const parameters = [{ label: "Original", value: "sample.pdf" }, ...(withSource ? [{ label: "Line 2", value: "SKU | source fields\nSource excerpt: White adhesive stock" }] : [])];
    const details = { reviewKind: "vendor_purchasing", sourceAttachmentId, parameters, materialSelection: { reviewId: "review-A", expectedVersion: version, sourceAttachmentId, lines: [{ lineIndex: 1, candidates: version === 1 ? [] : [film] }] } };
    const record = message("search", {kind: "missing_information", title: "Vendor document review", summary: "Choose a material", sourceLinks: [], details});
    return <article><ResultCards cards={record.structuredCards} context={{} as never} executionPlans={{}} conversationId="chat/A" onCancelPlan={async () => {}} onCreatePlan={async () => {}} onConfirmPlan={async () => {}} onMaterialChoice={interaction => mutation.mutateAsync({conversationId: "chat/A", message: record, interaction})} /></article>;
  }
  const renderVersion = (version: number, withSource: boolean) => act(() => root.render(<QueryClientProvider client={client}><Review version={version} withSource={withSource} /></QueryClientProvider>));
  renderVersion(1, false);
  expect(host.textContent).toContain("Source wording unavailable. Check the original document.");
  const input = host.querySelector("input")!;
  act(() => { input.focus(); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "white"); input.dispatchEvent(new Event("input", {bubbles:true})); });
  await act(async () => { input.form!.dispatchEvent(new Event("submit", {bubbles:true, cancelable:true})); });
  expect(jest.mocked(apiRequest).mock.calls).toEqual([["POST", "/api/assistant/conversations/chat%2FA/vendor-purchasing-interactions", { action: "search", query: "white", reviewId: "review-A", expectedVersion: 1, lineIndex: 1, sourceAttachmentId }]]);
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ["/api/assistant/conversations", "chat/A"], exact: true });
  renderVersion(2, true);
  expect(document.activeElement).toBe(host.querySelector("h4"));
  expect(host.querySelector('[role="status"]')?.textContent).toContain("1 material match.");
  expect(host.querySelector("section > div")?.textContent).toContain("Document line 2: White adhesive stock");
  expect(host.querySelector("li")?.textContent).toContain(film.label);
  expect(host.querySelector("details")?.textContent).toContain("sample.pdf");
  expect(Array.from(host.querySelectorAll("button"), b => b.textContent)).not.toContain("GO");
  client.clear();
});

function reply(data: unknown) { return {ok:true, json:async () => ({success:true, data})} as Response; }
function message(id: string, card: AssistantMessage["structuredCards"][number]): AssistantMessage {
  return {id, role:"assistant", content:"Review", structuredCards:[card], attachments:[], provider:null, model:null, correlationId:null, createdAt:"2026-12-01T00:00:00Z"};
}
function deferred<T>() {
  let resolve!: (value:T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes,no) => {resolve=yes; reject=no;});
  return {promise, resolve, reject};
}
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });

test.each(["advance", "conflict", "late success"])('mounted workspace follows the authoritative purchasing record: %s', async scenario => {
  const key = ["/api/assistant/conversations", "chat"];
  const parameters = [{label:"Line 1",value:"Film roll"}];
  const clarification = {kind:"missing_information" as const, title:"Vendor document review", summary:"Review units", sourceLinks:[]};
  const details = {reviewKind:"vendor_purchasing", sourceAttachmentId:unitIdentity.sourceAttachmentId, parameters};
  const unit = {...clarification, details:{...details, unitDecision:{...unitIdentity, stage:"question", canConfirm:true, question:"One roll?"}}};
  const tax = {...clarification, details:{...details, fieldDecision:{...headerIdentity, expectedVersion:4, field:"tax", question:"What was the tax?"}}};
  const action = "purchasing.create_draft_from_vendor_document";
  const proposal = {kind:"action_proposal" as const, title:"Prepare draft", summary:"Tax: 0", sourceLinks:[], plan:{action, turnId:"turn", proposalFingerprint:"a".repeat(64), proposalId:"proposal", vendorId:"vendor"}};
  const plan = {id:"plan",turnId:"turn",action,status:"awaiting_confirmation",planVersion:1,confirmationAvailable:true,preview:{summary:"Draft PO",purchasingReview:[{label:"Tax",value:"0.00"}]}};
  const unitMessage = message("current",unit);
  const history = [message("old-question", unit), message("old-proposal",proposal), unitMessage];
  const detail = {id:"chat",title:"Purchasing",status:"active",messages:history};
  const client = new QueryClient({defaultOptions:{queries:{staleTime:Infinity, retry:false}}});
  client.setQueryData(key, detail);
  client.setQueryData([key[0],"active"],[detail]); client.setQueryData([key[0],"archived"],[]); client.setQueryData([...key,"plans"],[]);
  jest.mocked(useAssistantWorkspace).mockImplementation(() => {
    const [executionPlans,setPlans] = React.useState({});
    return {capabilities:{enabled:true,conversationsEnabled:true,toolsEnabled:true},layout:{dockSize:400}, presentation:"dock_right", context:buildSafeAssistantContext("/assistant","Assistant"),activeConversationId:"chat",draft:"",draftImages:[],executionPlans,
      saveExecutionPlan:(entry:{turnId:string}) => setPlans({[entry.turnId]:entry})} as unknown as ReturnType<typeof useAssistantWorkspace>;
  });
  const yesRequest = deferred<Response>(), refresh = deferred<Response>();
  const api = jest.mocked(apiRequest).mockReset().mockImplementation(async (method,path,body) => {
    if (method === "GET") return path.endsWith("/chat") ? refresh.promise : reply([]);
    if (path.endsWith("/vendor-purchasing-interactions")) return (body as {action:string}).action === "tax" ? reply({cards:[proposal], content:"Tax: 0"}) : yesRequest.promise;
    if (path.endsWith("/plans")) return reply({plan, confirmationToken:"token"});
    throw Error(`Unexpected ${method} ${path}`);
  });
  const posts = () => api.mock.calls.filter(([method]) => method === "POST");
  act(() => root.render(<QueryClientProvider client={client}><AssistantDock side="right" /></QueryClientProvider>));
  const viewport = host.querySelector<HTMLElement>("[data-review-history]")!;
  jest.spyOn(HTMLElement.prototype,"getBoundingClientRect").mockImplementation(function(this:HTMLElement) {
    const top = this.matches('[data-review-question],button[aria-label^="GO:"]') ? 500 : 100;
    return {top,bottom:top+50} as DOMRect;
  });
  const yes = button("Yes");
  expect(host.querySelectorAll('article button')).toHaveLength(3); // only latest Yes/No/Correct
  act(() => { yes.click(); yes.click(); });
  await flush();
  expect(yes.disabled).toBe(true);
  expect(posts().map(call => call[2])).toEqual([{...unitIdentity, action:"unit",decision:"yes"}]);
  const next = {...detail,messages:[...history,message("newer",tax)]};
  if (scenario === "late success") {
    act(() => {client.setQueryData(key,next);}); await flush();
    yesRequest.resolve(reply({cards:[proposal],content:"Obsolete proposal"}));
  } else if (scenario === "conflict") {
    yesRequest.reject({status:409});
    refresh.resolve(reply(next));
  } else {
    yesRequest.resolve(reply({cards:[tax],content:"What was the tax?"})); // refetch deliberately remains pending
  }
  await flush(); await flush();
  expect(button("Yes")).toBeUndefined();
  expect(document.activeElement?.textContent).toBe("What was the tax?");
  if (scenario === "advance") expect(viewport.scrollTop).toBe(400);
  expect(posts()).toHaveLength(1);
  if (scenario === "advance") {
    const input = host.querySelector<HTMLInputElement>('article input')!;
    act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(input,"0"); input.dispatchEvent(new Event("input",{bubbles:true})); });
    const save = button("Save tax amount");
    act(() => { save.click(); save.click(); });
    await flush(); await flush();
    const go = host.querySelectorAll('button[aria-label^="GO:"]');
    expect(posts().map(([,path]) => path.split("/").pop())).toEqual(["vendor-purchasing-interactions","vendor-purchasing-interactions","plans"]);
    expect(go).toHaveLength(1); expect(document.activeElement).toBe(go[0]);
    expect(viewport.scrollTop).toBe(800);
    expect(posts()[1][2]).toEqual({...headerIdentity, expectedVersion:4,action:"tax",amount:"0"});
  }
  client.clear();
});
