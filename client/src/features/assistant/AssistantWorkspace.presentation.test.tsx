import React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { describe, expect, jest, test } from "@jest/globals";

jest.mock("@/lib/apiConfig", () => ({ apiUrl: (path: string) => path }));
import { apiFetchBlob } from "@/lib/queryClient";
jest.mock("@/lib/queryClient", () => ({ ...jest.requireActual<typeof import("@/lib/queryClient")>("@/lib/queryClient"), apiFetchBlob: jest.fn() }));
jest.mock("./AssistantWorkspaceProvider", () => ({ useAssistantWorkspace: () => ({}) }));

import { AssistantMessageContent, AssistantReplySources, ResultCards, responsePresentationForCards } from "./AssistantWorkspace";
import { TurnElapsed } from "./AssistantWorkingIndicator";
import { summarizeSavedNativeProposal } from '@shared/nativeReviewPresentation';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const context = {
  contextVersion: "v1", route: "/orders/order_1", pageTitle: "Order Details", entityType: "order", entityId: "order_1",
  selectedRecordIds: [], activeFilters: [], capturedAt: "2026-07-21T12:00:00.000Z", unsavedChanges: false,
} as const;

const orderLookup = { kind: "partial_result", title: "Record details", summary: "Retrieved the current order.", toolStatus: "succeeded", sourceLinks: [{ href: "/orders/order_1", label: "Order ORD-20003" }] };

function toggleLookups(container: HTMLElement) {
  const button = Array.from(container.querySelectorAll("button")).find(item => item.textContent?.includes("lookup details"))!;
  act(() => button.click());
}

function render(cards: any[], options: { diagnosticsEnabled?: boolean; correlationId?: string; presentation?: any; responseState?: any; onRetry?: () => void; onCreatePlan?: (turnId: string) => Promise<unknown>; onConfirmPlan?: (input: any) => Promise<unknown>; onMatchMaterial?: (selection:{turnId:string;lineIndex:number;materialId:string})=>Promise<unknown>; executionPlans?: Record<string, any>; conversationId?: string; narrativeContent?: string } = {}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(<ResultCards cards={cards as any} context={context as any} onCancelPlan={() => Promise.resolve()} onConfirmPlan={() => Promise.resolve()} onCreatePlan={() => Promise.resolve()} executionPlans={{}} {...options} />));
  return { container, root };
}

function renderSavedReply(cards: any[]) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(<article><AssistantMessageContent content="Jobs are overdue. [Open order](/orders/order_1)" />
    <ResultCards cards={cards} context={context as any} onCancelPlan={async () => {}} onConfirmPlan={async () => {}} onCreatePlan={async () => {}} executionPlans={{}} />
    <div><time>7:37 PM</time><TurnElapsed timing={{ elapsedMs: 48000, status: "success" }} /><AssistantReplySources cards={cards} /></div>
  </article>));
  return { container, root };
}


describe("Assistant workspace presentation", () => {
  test("opens a verified public citation from the collapsed Sources list", () => {
    const href = "https://manufacturer.example/products/hx-17";
    const { container, root } = renderSavedReply([{kind:"public_web_sources",sources:[{href,label:"Manufacturer specifications"}]}]);
    expect(container.querySelector('a[target="_blank"]')).toBeNull();
    const toggle = Array.from(container.querySelectorAll('button')).find(button => button.textContent === 'Sources (1)')!;
    act(() => toggle.click());
    const link = container.querySelector('a[target="_blank"]');
    expect(link?.textContent).toBe('Manufacturer specifications');
    expect(link?.getAttribute('href')).toBe(href);
    expect(link?.getAttribute('rel')).toBe('noreferrer');
    act(() => root.unmount());
  });

  afterEach(() => document.body.innerHTML = "");

  test("collapses repeated source groups into one reply toggle and keeps distinct jobs", () => {
    const cards = [
      {kind:"partial_result",title:"First read",summary:"Sources used in this response.",sourceLinks:[{label:"View order",href:"/orders/order_1"},{label:"View job",href:"/production/jobs/job_1"}]},
      {kind:"partial_result",title:"Second read",summary:"Sources used in this response.",sourceLinks:[{label:"View order",href:"/orders/order_1"},{label:"View job",href:"/production/jobs/job_2"}]},
    ];
    const {container,root} = renderSavedReply(cards);
    const toggle = container.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!;
    expect(toggle.textContent).toBe("Sources (3)");
    expect(container.textContent).not.toContain("Sources used in this response.");
    expect(container.querySelectorAll('a[href^="/production/jobs/"]')).toHaveLength(0);
    expect(container.querySelector('a[href="/orders/order_1"]')).not.toBeNull(); // Answer link stays visible.
    act(() => { toggle.focus(); toggle.click(); });
    expect(document.activeElement).toBe(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelectorAll('a[href="/orders/order_1"]')).toHaveLength(2); // Answer plus one source.
    expect(container.querySelectorAll('a[href^="/production/jobs/"]')).toHaveLength(2);
    act(() => root.unmount());
  });

  test("omits Sources for a reply without source metadata", () => {
    const {container,root} = renderSavedReply([]);
    expect(container.querySelector('button[aria-expanded]')).toBeNull();
    expect(container.textContent).toContain("7:37 PM");
    act(() => root.unmount());
  });

  test("reopened replies start collapsed and expand independently", () => {
    const savedCards = [{kind:"source",sources:[{label:"View job",href:"/production/jobs/job_1"}]}];
    const first = renderSavedReply(savedCards);
    act(() => first.container.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click());
    expect(first.container.querySelector('a[href="/production/jobs/job_1"]')).not.toBeNull();
    act(() => first.root.unmount());
    const reopened = renderSavedReply(JSON.parse(JSON.stringify(savedCards)));
    expect(reopened.container.querySelector('button[aria-expanded="false"]')).not.toBeNull();
    expect(reopened.container.querySelector('a[href="/production/jobs/job_1"]')).toBeNull();
    const second = renderSavedReply([{kind:"source",sources:[{label:"View order",href:"/orders/order_2"}]}]);
    act(() => reopened.container.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click());
    expect(second.container.querySelector('button[aria-expanded="false"]')).not.toBeNull();
    act(() => { reopened.root.unmount(); second.root.unmount(); });
  });

  test("does not repeat a saved operator failure beneath its narrative", () => {
    const message = "The AI provider did not return a usable response.";
    const {container,root} = render([{kind:"tool_warning",title:"Operator did not finish",summary:message,toolStatus:"failed",sourceLinks:[]}],{narrativeContent:message});
    expect(container.textContent).not.toContain(message);
    act(() => root.unmount());
  });

  const lines = [
    {description:'54-inch vinyl', materialId:'internal-film', quantityOrdered:'2', unitCost:'25.7500', vendorSku:'VIN-54'},
    {description:'Handling service', quantityOrdered:'1', unitCost:'0.0000'},
  ];
  const input = {vendorId:'internal-vendor', sourceId:'internal-file', invoiceRef:'SC-240',documentDate:'2026-11-28',documentType:'order_confirmation',target:{kind:'draft',data:{lineItems:lines,taxTotal:'0',expectedTaxProvisional:true}}};
  test('keeps a price comparison concise with the calculation available on demand',()=>{
    const {container,root}=render([{kind:'notice',tone:'warning',title:'PO line 2',detailSummary:'Line 2 calculation · PH $49.75 · PO $93.52',body:'25 sq ft × $1.99'}]);
    const details=container.querySelector('details')!;
    expect(details.open).toBe(false);
    expect(details.querySelector('summary')?.textContent).toContain('$49.75');
    expect(details.textContent).toContain('25 sq ft');
    act(()=>root.unmount());
  });
  const hash = 'f'.repeat(64);
  const headings=Array.from({length:8},(_,i)=>({lineId:'internal-line-'+i,position:i+1,current:'Panel vinyl',proposed:'Panel '+(i+1)}));
  const fixtures = [
    {operation:'quotes.editor_form',input:{quoteId:'internal-quote',form:{header:{},expectedRevision:2,lines:{update:headings.map(h=>({id:h.lineId,data:{customTitle:h.proposed}}))}}},
      summary:'Review heading changes.',details:{quoteNumber:'21253',lineCount:8,currentTotal:'5604.00',headings},effects:['Save quote editor'],
      expected:['Rename 8 lines','8 of 8','#21253','$5,604.00','Current heading','Proposed heading','Panel vinyl',...headings.map(h=>h.proposed)],summaryExpected:'Rename 8 lines'},
    {operation:'quotes.line_update',input:{changes:{productName:'Panel 1'}},summary:'Update Panel vinyl',details:{before:{productName:'Panel vinyl'}},effects:['Update the selected line'],
      expected:['Update product name on 1 quote line','Current product name','Panel vinyl','Proposed product name','Panel 1'],summaryExpected:'1 quote line'},
    {operation:'purchase_orders.create',input:{body:{vendorId:'internal-vendor',issueDate:'2026-12-08',notes:'Grimco Order Confirmation #36381989',
      lineItems:[{materialId:'internal-board',vendorSku:'UB8412W',description:'UltraBoard Classic 48 x 96 White 1/2',quantityOrdered:3,unitCost:'86.89'}],shippingTotal:'0.00'}},
      summary:'Create a draft purchase order for tracking.',details:{vendor:{name:'Grimco'},materials:[{id:'internal-board',name:'UltraBoard 1/2',unit:'sheet'}]},
      effects:['purchase_order.create'],expected:['Create draft purchase order','Grimco','36381989','Effective PO date','2026-12-08','UB8412W','3 sheet','$86.89','$260.67','$0.00','Original vendor PDF is not linked'],summaryExpected:'$260.67'},
    {operation:'purchase_orders.review_vendor_document', input, summary:'Create a tracking draft with this original. No issue, receipt or payment.',
      details:{source:{fileName:'Supplier confirmation.pdf',sha256:hash},vendor:{id:'internal-vendor',name:'Paper Supply'},identity:{status:'new'},review:input,
        materials:[{id:'internal-film',name:'Printable vinyl',purchaseUnit:'roll',inventoryUnit:'ft',conversion:'150'}],
        accounting:{subtotal:'51.50',grandTotal:'51.50',shippingTotal:null,taxTotal:'0.00',expectedTaxProvisional:true,otherCharges:[],lines:[
          {...lines[0],materialName:'Printable vinyl',purchaseUnit:'roll',lineTotal:'51.5000'}, {...lines[1],materialId:null,purchaseUnit:null,lineTotal:'0.0000'}]}},
      effects:['vendor_document.attach_original','purchase_order.create_only_if_draft_target'],
      expected:['Create a draft purchase order','Paper Supply','Supplier confirmation.pdf','Order confirmation','SC-240','2026-11-28','New tracking draft','Matched: Printable vinyl','2 roll','150 ft per roll','Free text','Shipping: Not supplied','Expected tax (provisional): $0.00','PO total: $51.50','No purchase order will be issued'],summaryExpected:'$51.50'},
    {operation:'orders.reopen',input:{orderId:'internal-order',reason:'Finish packing'},summary:'Reopen order SO-240', details:{orderId:'internal-order',number:'SO-240',from:'closed',to:'production_complete',reason:'Finish packing'},
      effects:['Change the order lifecycle state and its corresponding legacy status','Record the reopening reason on the order timeline'],expected:['Reopen order SO-240','Finish packing','Record the reopening reason on the order timeline'],summaryExpected:'SO-240'},
    {operation:'materials.create', input:{material:{name:'Window film',vendorSku:'BL-PP541507030',costPerUnit:238/675}},
      summary:'Create material Window film', details:{action:'create',fields:{name:'Window film',sku:'SHOP-FILM',preferredVendorName:'Film Supply',
        vendorSku:'BL-PP541507030',materialForm:'roll',width:54,rollLengthFt:150,vendorCostUnit:'roll',vendorCostPerUnit:238,
        inventoryUnit:'square_foot',inventoryUnitsPerPurchaseUnit:675,costPerUnit:'0.3526',stockQuantity:0,vendorProductUrl:'https://film.example/product'},
        links:{linkedProductIds:[],ignoredProductIds:[]}},effects:['Create material'],
      expected:['SHOP-FILM','Film Supply','BL-PP541507030','54 in','150 ft','675 sq ft per roll','$238.00 per roll','$0.3526 per sq ft','0 sq ft','https://film.example/product','No product links will be added.'],
      summaryExpected:'Window film'},
    {operation:'orders.createConfigured',input:{header:{poNumber:'153252'}},summary:'Prepare sales order',
      details:{customer:{id:'customer',name:'Brainstorm Print'},header:{poNumber:'153252'},printedTotalCents:16250,total:'162.52',
        lines:[{name:'iDot',quantity:18,dimensions:{widthIn:11,heightIn:17},totalCents:9352,comparison:{source:{width:24,height:36}}}]},
      effects:['Create a sales order'],expected:['Brainstorm Print','153252','$162.52','$162.50','18','11 × 17 in','24 × 36 in','$93.52','Order lines'],summaryExpected:'Brainstorm Print'},
  ];
  test.each(fixtures)('renders the saved $operation review on preparation and refresh without confirming', async f => {
    const plan = {action:'native.reviewed_operation',operation:f.operation,proposalFingerprint:hash,snapshot:{version:'1',revision:hash,input:f.input,preview:{summary:f.summary,details:f.details},effects:f.effects}};
    const card = {kind:'action_proposal',proposal:{...plan,turnId:'turn',snapshot:{...plan.snapshot,preview:{summary:'Untrusted outer copy',details:{}}}},title:'Untrusted outer title',summary:'Untrusted outer prose',sourceLinks:[],plan};
    const onConfirmPlan = jest.fn(async () => undefined), onCreatePlan = jest.fn(async () => undefined);
    const check = (host:HTMLElement) => {
      const clone = host.cloneNode(true) as HTMLElement;
      expect(host.querySelector('details')?.open).toBe(false);
      clone.querySelectorAll('details').forEach(node=>node.remove());
      for (const label of f.expected) expect(clone.textContent).toContain(label);
      for (const value of [f.operation,'native.reviewed_operation','internal-','Untrusted outer',hash,'saved-token','{"']) expect(clone.textContent).not.toContain(value);
      expect(onConfirmPlan).not.toHaveBeenCalled();
    };
    const summary = summarizeSavedNativeProposal(plan);
    expect(summary).toContain(f.summaryExpected);
    expect(summary).not.toMatch(/internal-|native\.reviewed|orders\.reopen|apply_vendor_document/);
    const proposal = render([card], {onCreatePlan,onConfirmPlan});
    await act(async()=>{}); check(proposal.container);
    expect(onCreatePlan).toHaveBeenCalledWith('turn');
    expect(proposal.container.querySelector('button[aria-label^="GO:"]')).toBeNull();
    const prepared = {turnId:'turn',confirmationToken:'saved-token',plan:{id:'saved-plan',action:plan.action,status:'awaiting_confirmation',planVersion:2,riskLevel:'high',confirmationAvailable:true,preview:{summary:f.summary,nativeReview:{operation:f.operation,input:f.input,details:f.details,revision:hash},sideEffects:f.effects}}};
    const plans = {turn:prepared};
    act(()=>proposal.root.render(<ResultCards cards={[card] as any} context={context as any} onCancelPlan={async()=>{}} onConfirmPlan={onConfirmPlan} onCreatePlan={onCreatePlan} executionPlans={plans}/>));
    check(proposal.container);
    if (f.operation === 'quotes.editor_form') expect(proposal.container.textContent).toContain('GO · Rename 8 lines');
    if (f.operation === 'purchase_orders.create') expect(proposal.container.textContent).toContain('GO · Create draft PO');
    if (f.operation === 'purchase_orders.review_vendor_document') {
      expect(proposal.container.textContent).toContain('Handling service is a free-text purchase line');
      expect(proposal.container.textContent).toContain('receiving them will not increase any material’s on-hand quantity');
      expect(proposal.container.textContent).not.toContain('54-inch vinyl is a free-text purchase line');
      expect(proposal.container.textContent).toContain('GO · Create draft PO as shown');
    }
    if (f.operation === 'purchase_orders.create') expect(proposal.container.textContent).not.toContain('Free-text lines will not update material stock');
    act(()=>proposal.root.unmount());
    const tokenless = render([card],{executionPlans:{turn:{...prepared,confirmationToken:null}},onCreatePlan,onConfirmPlan});
    check(tokenless.container); expect(tokenless.container.querySelector('button[aria-label^="GO:"]')).toBeNull();
    act(()=>tokenless.root.unmount());
    const refreshed = render([JSON.parse(JSON.stringify(card))], {executionPlans:JSON.parse(JSON.stringify(plans)),onConfirmPlan,onCreatePlan});
    check(refreshed.container);
    await act(async()=>refreshed.container.querySelector<HTMLButtonElement>('button[aria-label^="GO:"]')!.click());
    expect(onConfirmPlan).toHaveBeenCalledTimes(1);
    expect(onConfirmPlan).toHaveBeenCalledWith({planId:'saved-plan',expectedPlanVersion:2,confirmationToken:'saved-token',context});
    act(()=>refreshed.root.unmount());
  });

  test('free-text GO review searches native materials and submits only the chosen line and material',async()=>{
    const f=fixtures.find(f=>f.operation==='purchase_orders.review_vendor_document')!;
    const plan={action:'native.reviewed_operation',operation:f.operation,proposalFingerprint:hash,snapshot:{version:'2',revision:hash,input:f.input,preview:{summary:f.summary,details:f.details},effects:f.effects}};
    const card={kind:'action_proposal',turnId:'turn',plan};
    const prepared={turnId:'turn',confirmationToken:'saved-token',plan:{id:'plan',turnId:'turn',action:plan.action,status:'awaiting_confirmation',planVersion:2,riskLevel:'high',confirmationAvailable:true,preview:{summary:f.summary,nativeReview:{operation:f.operation,input:f.input,details:f.details,revision:hash},sideEffects:f.effects}}};
    const onMatchMaterial=jest.fn(async()=>undefined);
    const originalFetch=globalThis.fetch;
    const fetch=jest.fn(async()=>({ok:true,json:async()=>({success:true,data:{materials:[{id:'catalog-sheet',name:'Handling material',sku:'HM-1',vendorSku:null,purchaseUnit:'sheet'}]}})} as Response));
    Object.defineProperty(globalThis,'fetch',{configurable:true,writable:true,value:fetch});
    try {
      const {container,root}=render([card],{executionPlans:{turn:prepared},onMatchMaterial});
      const input=container.querySelector<HTMLInputElement>('input[placeholder="Material name or SKU"]')!;
      act(()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,'Handling');input.dispatchEvent(new Event('input',{bubbles:true}));});
      await act(async()=>{container.querySelector<HTMLFormElement>('form')!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));});
      expect(fetch).toHaveBeenCalledWith(expect.stringContaining('/api/purchase-orders/material-options?search=Handling'),{credentials:'include'});
      const choice=container.querySelector<HTMLSelectElement>('select[id^="material-choice-"]')!;
      act(()=>{choice.value='catalog-sheet';choice.dispatchEvent(new Event('change',{bubbles:true}));});
      await act(async()=>{Array.from(container.querySelectorAll('button')).find(button=>button.textContent==='Review with this material')!.click();});
      expect(onMatchMaterial).toHaveBeenCalledWith({turnId:'turn',lineIndex:1,materialId:'catalog-sheet'});
      expect(container.textContent).toContain('GO · Create draft PO as shown');
      act(()=>root.unmount());
    } finally {if(originalFetch)Object.defineProperty(globalThis,'fetch',{configurable:true,writable:true,value:originalFetch});else delete (globalThis as unknown as {fetch?:unknown}).fetch;}
  });

  test("keeps an unverified transcription closed until staff open the original and fields, without GO", async () => {
    const summary = "After comparing every line, amount and missing field with the original, does this transcription match?";
    const parameters = [
      { label: "Transcription", value: "Unverified transcription." }, { label: "Original", value: "invoice-scan.png" }, { label: "Date / currency", value: "not supplied / USD" },
      ...Array.from({ length: 32 }, (_, i) => ({ label: `Line ${i+1}`, value: `SKU-${i+1} | Paper | 4 packs @ 1.2345; extended 4.9380. No match` })),
      { label: "Totals", value: "Subtotal 158.0160; tax not supplied; freight 9.00; other none listed; total 165.0160" },
      { label: "Additional source value: credit", value: "-2.00" },
      { label: "Still needed", value: summary },
    ];
    const { container, root } = render([{ kind: "missing_information", title: "Vendor document review", summary, sourceLinks: [],
      details: { reviewKind: "vendor_purchasing", parameters, sourceAttachmentId:"doc1", vendorId: "internal-vendor-id", debug: { attachmentId: "private-upload-key" } } }], {conversationId:"conv1"});
    const details = container.querySelector("details")!;
    expect(details.open).toBe(false);
    expect(container.querySelector("section > p")?.textContent).toBe(summary);
    act(() => details.querySelector("summary")!.click());
    expect(details.open).toBe(true);
    expect(Array.from(container.querySelectorAll("dt"), row => row.textContent)).toEqual(parameters.map(row => row.label));
    expect(Array.from(container.querySelectorAll("dd"), row => row.textContent)).toEqual(parameters.map(row => row.value));
    const content = container.textContent!;
    expect(content).toContain("Checking the transcription is not GO");
    expect(content).not.toMatch(/internal-vendor-id|private-upload-key/);
    expect(Array.from(container.querySelectorAll("button"), b => b.textContent)).toEqual(["Download original: invoice-scan.png"]);
    expect(apiFetchBlob).not.toHaveBeenCalled();
    jest.mocked(apiFetchBlob).mockRejectedValueOnce(new Error("not available"));
    await act(async () => details.querySelector("button")!.click());
    expect(apiFetchBlob).toHaveBeenCalledWith("/api/assistant/conversations/conv1/attachments/doc1", {method:"GET"});
    expect(details.querySelector('[role="alert"]')?.textContent).toMatch(/do not verify/i);
    act(() => root.unmount());
  });

  test("incomplete purchasing fields do not prompt verification or expose nested data; unrelated clarifications stay unchanged", () => {
    const { container, root } = render([
      { kind: "missing_information", title: "Vendor document review", summary: "Attest now", sourceLinks: [], details: {
        reviewKind: "vendor_purchasing", parameters: [{ label: "Original", value: "scan.png" }, { label: "Internal", value: { id: "PRIVATE" } }] } },
      { kind: "missing_information", title: "Select a customer", summary: "Which customer?", sourceLinks: [], details: {
        parameters: [{ label: "Unrelated", value: "PRIVATE" }] } },
    ]);
    expect(container.textContent).toContain("scan.png");
    expect(container.textContent).toContain("The full transcription is unavailable");
    expect(container.textContent).toContain("Which customer?");
    expect(container.textContent).not.toMatch(/Attest now|PRIVATE|\[object Object\]/);
    act(() => root.unmount());
  });

  test("shows the next purchasing question while keeping every field and blocker inspectable", () => {
    const parameters = [{ label: "Vendor", value: "Paper Co" }, { label: "Date", value: "not supplied" },
      { label: "Still needed", value: "Which PO?" }, { label: "Still needed", value: "Which material?" }];
    const { container, root } = render([{ kind: "missing_information", title: "Vendor document review", summary: "Choose a PO and a material.", sourceLinks: [], details: { reviewKind: "vendor_purchasing", parameters } }]);
    expect(container.querySelector("section > p")?.textContent).toBe("Which PO?");
    const details = container.querySelector("details")!;
    expect(details.open).toBe(false);
    act(() => details.querySelector("summary")!.click());
    expect(details.open).toBe(true);
    expect(Array.from(details.querySelectorAll("dd"), row => row.textContent)).toEqual(parameters.map(row => row.value));
    act(() => root.unmount());
  });

  test("quote intake uses its existing missing list without exposing internal state", () => {
    const { container, root } = render([{ kind: "missing_information", title: "Quote information needed", summary: "Please provide: customer, dimensions.", sourceLinks: [], details: { missing: ["customer", "dimensions"], sessionId: "PRIVATE" } }]);
    expect(container.querySelector("section > p:nth-of-type(2)")?.textContent).toBe("Still needed: customer");
    expect(container.querySelector("details")!.open).toBe(false);
    expect(Array.from(container.querySelectorAll("details li"), item => item.textContent)).toEqual(["customer", "dimensions"]);
    expect(container.textContent).not.toContain("PRIVATE");
    act(() => root.unmount());
  });

  test("shows human-readable Quote options and total-price comparison without duplicating PO", () => {
    const { container, root } = render([{ kind: "quote_intake_summary", title: "New Quote preview", summary: "Review", sourceLinks: [], details: {
      customerName: "Brainstorm Print", poReference: "PO #152858", requestedDueDate: "2026-10-26T00:00:00.000Z",
      lineItems: [{ clientKey: "line-1", productName: "Foam Board", quantity: 8, dimensions: { width: 32, height: 24, unit: "in" },
        optionSelections: { "opt_opt_c1857862-93e5-48ed-b197-01e3109f7b2b": "choice_1" }, displayOptions: [{ label: "Printing", choice: "Double-sided", available: true }],
        lineSubtotalCents: 8436, taxCents: 0, priceComparison: { status: "different", customerTotalCents: 8436, systemTotalCents: 12000, differenceCents: -3564 }, manualPriceReason: "Customer PO" }],
      pricingDifferenceTotalCents: -3564, subtotalCents: 8436, totalCents: 8436,
    } }]);
    expect(container.textContent).toContain("PO 152858");
    expect(container.textContent).not.toContain("PO PO");
    expect(container.textContent).toContain("Printing: Double-sided");
    expect(container.textContent).toContain("$84.36 line total for 8 pieces");
    expect(container.textContent).toContain("$120.00 line total");
    expect(container.textContent).toContain("$35.64 below system price");
    expect(container.textContent).not.toContain("choice_1");
    act(() => root.unmount());
  });

  test("restores a reviewed Quote plan after refresh and advances to one GO control", () => {
    const proposal = { kind: "action_proposal", title: "Create draft Quote", summary: "QA Quote preview", sourceLinks: [], plan: { action: "quotes.create_draft", quoteIntakeSessionId: "session_qa", proposalFingerprint: "a".repeat(64) }, proposal: { action: "quotes.create_draft", quoteIntakeSessionId: "session_qa", proposalFingerprint: "a".repeat(64), turnId: "turn_qa" } };
    const plan = { id: "plan_qa", turnId: "turn_qa", action: "quotes.create_draft", status: "awaiting_confirmation", planVersion: 2, riskLevel: "high", confirmationAvailable: true, preview: { summary: "One QA draft Quote", sideEffects: [{ description: "Create one draft Quote" }] }, missingInformation: [], cancellationAvailable: true };
    const onCreatePlan = jest.fn(async () => undefined);
    const restored = render([proposal], { executionPlans: { turn_qa: { turnId: "turn_qa", plan, confirmationToken: null } }, onCreatePlan });
    expect(restored.container.textContent).toContain("Status: awaiting confirmation");
    expect(restored.container.textContent).toContain("Resume GO review");
    expect(restored.container.textContent).not.toContain("Review draft quote plan");
    act(() => restored.container.querySelector("button")?.click());
    expect(onCreatePlan).toHaveBeenCalledWith("turn_qa");
    act(() => restored.root.unmount());

    const ready = render([orderLookup, proposal], { executionPlans: { turn_qa: { turnId: "turn_qa", plan, confirmationToken: "server-only-token" } } });
    expect(ready.container.textContent).toContain("GO create draft quote");
    expect(ready.container.textContent).not.toContain(orderLookup.summary);
    toggleLookups(ready.container);
    expect(ready.container.textContent).toContain(orderLookup.summary);
    expect(ready.container.textContent).not.toContain("Review draft quote plan");
    act(() => ready.root.unmount());
  });

  test("shows Quote edit before/after fields and totals before GO", () => {
    const { container, root } = render([{ kind: "quote_intake_summary", title: "Quote edit preview", summary: "Review changes", sourceLinks: [], details: {
      quote: { id: "quote-1", displayNumber: "QT-1205" }, expectedRevision: 4,
      changes: [{ field: "label", before: "QA draft", after: "QA revised" }, { field: "Line line-1", before: '{"product":"QA Sign","quantity":1,"totalCents":100}', after: '{"product":"QA Sign","quantity":2,"totalCents":200}' }],
      subtotalCentsBefore: 100, subtotalCentsAfter: 200, taxCentsBefore: 7, taxCentsAfter: 14, totalCentsBefore: 107, totalCentsAfter: 214,
      warnings: ["Customer/PO supplied price $84.36 line total for 8 pieces; system $120.00 line total; difference $35.64 below system price; override retained."],
    } }]);
    expect(container.textContent).toContain("QT-1205");
    expect(container.textContent).toContain("QA draft");
    expect(container.textContent).toContain("QA revised");
    expect(container.textContent).toContain("product: QA Sign");
    expect(container.textContent).toContain("Total: $1.07 → $2.14");
    expect(container.textContent).toContain("$84.36 line total for 8 pieces");
    expect(container.querySelector('a[href="/quotes/quote-1"]')?.textContent).toBe("Open current Quote QT-1205");
    expect(container.textContent).not.toContain("Unresolved");
    act(() => root.unmount());
  });

  test("renders intentional line breaks and safe Markdown without interpreting raw HTML", () => {
    const content = "**QT-910322**\nCustomer: Test customer\n\n[Quote](/quotes/fixture)\n[Unsafe](jAvAsCrIpT&#58;alert(1))\n![Remote](https://example.invalid/image.png)\n<img src=x onerror=alert(1)>";
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => root.render(<AssistantMessageContent content={content} />));

    const message = container.querySelector("[data-testid='assistant-message-content']") as HTMLDivElement;
    expect(message).not.toBeNull();
    expect(message.querySelector("strong")?.textContent).toBe("QT-910322");
    expect(message.querySelector("br")).not.toBeNull();
    expect([...message.querySelectorAll("a")].map(link => link.getAttribute("href"))).toEqual(["/quotes/fixture"]);
    expect(message.querySelector("img, [onerror]")).toBeNull();
    expect(message.textContent).toContain("<img src=x onerror=alert(1)>");
    act(() => root.unmount());
  });

  test("keeps current-record answers conversational and hides the tool name", () => {
    const { container, root } = render([
      { kind: "current_context", title: "navigation.get_current_context", summary: "You're viewing Order ORD-20003 for T3 Signs.", sourceLinks: [{ label: "View order", href: "/orders/order_1" }] },
    ], { presentation: "conversational" });
    expect(container.textContent).not.toContain("View order");
    expect(container.textContent).not.toContain("navigation.get_current_context");
    expect(container.textContent).not.toContain("Response presentation");
    act(() => root.unmount());
  });

  test("renders a structured PBV2 option card with unselected defaults", () => {
    const { container, root } = render([{ kind: "order_option_selection", title: "Order options needed", summary: "Choose options.", sourceLinks: [], details: { orderOptionSelection: { orderIntakeSessionId: "session_1", productId: "product_1", productName: "ACM Tester", pbv2TreeVersionId: "tree_1", quantity: 1, dimensions: { widthIn: 12, heightIn: 12, unit: "in" }, helperText: "Validated before pricing.", groups: [{ nodeId: "thickness", selectionKey: "thickness", label: "Thickness", required: true, currentExplicitSelection: null, choices: [{ valueId: "3mm", label: "3mm", isDefault: true }, { valueId: "6mm", label: "6mm", isDefault: false }] }, { nodeId: "contour", selectionKey: "contour", label: "Contour Cutting", required: true, currentExplicitSelection: null, choices: [{ valueId: "no", label: "No", isDefault: true }, { valueId: "yes", label: "Yes", isDefault: false }] }] } } }], { conversationId: "conversation_1" });
    expect(container.querySelector("[data-testid='assistant-order-option-selection-card']")).not.toBeNull();
    expect(container.textContent).toContain("ACM Tester · Quantity: 1 · 12 × 12 in");
    expect(container.textContent).toContain("Thickness");
    expect(container.textContent).toContain("Contour Cutting");
    expect(container.querySelector('button, input, select, [role="radio"]')).toBeNull();
    expect(container.textContent).toContain("Default");
    act(() => root.unmount());
  });


  test("renders search results as compact rows while retaining server presentation metadata", () => {
    const cards = [
      { kind: "search_results", title: "search.global", summary: "I found one matching record.", sourceLinks: [], details: { matches: [{ label: "Order ORD-20003", status: "In Production", sourceLink: { label: "Order ORD-20003", href: "/orders/order_1" } }] } },
    ];
    const { container, root } = render(cards, { presentation: "collection" });
    expect(responsePresentationForCards("collection")).toBe("collection");
    toggleLookups(container);
    expect(container.textContent).toContain("Order ORD-20003");
    expect(container.textContent).not.toContain("search.global");
    act(() => root.unmount());
  });

  test("keeps diagnostic tool names and correlation IDs behind authorized disclosure", async () => {
    (globalThis as any).fetch = jest.fn(async () => ({ ok: true, json: async () => ({ success: true, data: [{ referenceId: "corr_123", operatorRuntime: { toolName: "navigation.get_current_context" } }] }) }));
    const cards = [
      { kind: "provider_unavailable", title: "navigation.get_current_context", summary: "I couldn't safely interpret that request.", sourceLinks: [], toolStatus: "failed", details: { diagnosticReference: "corr_123" } },
    ];
    const normal = render(cards, { presentation: "diagnostic", responseState: { kind: "retryable_failure", retryable: true, diagnosticsAvailable: true } });
    expect(normal.container.textContent).not.toContain("navigation.get_current_context");
    expect(normal.container.textContent).not.toContain("corr_123");
    act(() => normal.root.unmount());

    const authorized = render(cards, { diagnosticsEnabled: true, correlationId: "corr_123", presentation: "diagnostic", responseState: { kind: "retryable_failure", retryable: true, diagnosticsAvailable: true } });
    expect(authorized.container.textContent).toContain("Technical diagnostics");
    const button = authorized.container.querySelector("button") as HTMLButtonElement;
    await act(async () => button.click());
    expect(authorized.container.textContent).toContain("navigation.get_current_context");
    expect(authorized.container.textContent).toContain("corr_123");
    act(() => authorized.root.unmount());
  });

  test.each([
    [{ toolName: null, argumentValidationSucceeded: false }, "not run"],
    [{ toolName: "search.global", argumentValidationSucceeded: false }, "failed"],
    [{ toolName: null, argumentValidationSucceeded: false, toolObservations: [{ failureCategory: "argument_validation" }] }, "failed"],
    [{ toolName: "search.global", argumentValidationSucceeded: true }, "succeeded"],
  ] as const)("displays and copies argument validation for %j as %s", async (operatorRuntime, label) => {
    const data = [{ referenceId: "corr-validation", operatorRuntime }];
    (globalThis as any).fetch = jest.fn(async () => ({ ok: true, json: async () => ({ success: true, data }) }));
    const copy = jest.fn();
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: copy } });
    const { container, root } = render([{ kind: "tool_warning", title: "Technical diagnostic available", sourceLinks: [], details: { diagnosticReference: "corr-validation" } }], { diagnosticsEnabled: true });
    const button = (text: string) => Array.from(container.querySelectorAll("button")).find((candidate) => candidate.textContent === text)!;
    await act(async () => { button("Technical diagnostics").click(); });
    expect(container.textContent).toContain(`argument validation ${label};`);
    act(() => button("Copy diagnostics").click());
    expect(copy).toHaveBeenCalledWith(expect.stringContaining(`Argument validation: ${label}\n`));
    act(() => root.unmount());
  });

  test("lazy-loads sanitized technical diagnostics for admins and keeps validation paths readable", async () => {
    const fetchMock = jest.fn(async () => ({ ok: true, json: async () => ({ success: true, data: [{ referenceId: "aip-card-1", correlationId: "corr-card-1", diagnosticType: "ai_planner", stage: "invalid_contract", provider: "test", model: "model", parseMethod: "repaired_json", repairResult: "failed", validationIssuePaths: ["intent.optionGroups.2.values.0.priceImpactPercent"], selectedCapability: "canonical_product_intent_compiler", persistenceResult: "not_attempted", createdAt: "2026-08-06T10:00:00.000Z" }] }) }));
    (globalThis as any).fetch = fetchMock;
    const { container, root } = render([{ kind: "provider_unavailable", title: "Planner unavailable", summary: "Please retry. Reference: aip-11111111-1111-4111-8111-111111111111.", sourceLinks: [], toolStatus: "failed" }], { diagnosticsEnabled: true, correlationId: "corr-card-1", presentation: "diagnostic", responseState: { kind: "retryable_failure", retryable: true, diagnosticsAvailable: true }, onRetry: () => undefined });
    expect(fetchMock).not.toHaveBeenCalled();
    const button = Array.from(container.querySelectorAll("button")).find((candidate) => candidate.textContent === "Technical diagnostics") as HTMLButtonElement;
    await act(async () => { button.click(); await Promise.resolve(); });
    expect(fetchMock).toHaveBeenCalledWith("/api/assistant/diagnostics/aip-11111111-1111-4111-8111-111111111111", { credentials: "include" });
    expect(container.textContent).toContain("aip-11111111-1111-4111-8111-111111111111");
    expect(container.textContent).toContain("intent.optionGroups.2.values.0.priceImpactPercent");
    expect(container.textContent).not.toContain("[object Object]");
    expect(container.textContent).toContain("Try again");
    act(() => root.unmount());
  });

  test("exposes a canonical continuation diagnostic by its visible pic reference only to admins", async () => {
    const fetchMock = jest.fn(async () => ({ ok: true, json: async () => ({ success: true, data: [{ referenceId: "pic-2957ab77-f9bc-4cc5-a18b-bfc8cb421aca", correlationId: "pic-2957ab77-f9bc-4cc5-a18b-bfc8cb421aca", diagnosticType: "product_intent_compiler", stage: "patch_application", provider: "openai_compatible", model: "deepseek-test", parseMethod: "raw_json", repairResult: "not_attempted", validationSchema: "ProductDraftIntentPatch", validationIssuePaths: ["operations.0.value"], validationIssueCodes: ["invalid_type"], persistenceResult: "not_attempted", createdAt: "2026-08-07T10:00:00.000Z", rawProviderOutput: "never-copy" }] }) }));
    const copy = jest.fn(async () => undefined);
    (globalThis as any).fetch = fetchMock;
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: copy } });
    const cards = [{ kind: "product_validation_errors", title: "Canonical product intent needs correction", summary: "No new revision was created.", sourceLinks: [], details: { errors: ["I couldn't safely interpret that product request. Reference: pic-2957ab77-f9bc-4cc5-a18b-bfc8cb421aca"] } }];
    const normal = render(cards, { correlationId: "aip-planner-reference", responseState: { kind: "validation_error", retryable: false, diagnosticsAvailable: true } });
    expect(normal.container.textContent).not.toContain("Technical diagnostics");
    act(() => normal.root.unmount());

    const { container, root } = render(cards, { diagnosticsEnabled: true, correlationId: "aip-planner-reference", responseState: { kind: "validation_error", retryable: false, diagnosticsAvailable: true } });
    const button = Array.from(container.querySelectorAll("button")).find((candidate) => candidate.textContent === "Technical diagnostics") as HTMLButtonElement;
    await act(async () => { button.click(); await Promise.resolve(); });
    expect(fetchMock).toHaveBeenCalledWith("/api/assistant/diagnostics/pic-2957ab77-f9bc-4cc5-a18b-bfc8cb421aca", { credentials: "include" });
    expect(container.textContent).toContain("patch_application");
    expect(container.textContent).toContain("operations.0.value");
    expect(container.textContent).toContain("invalid_type");
    const copyButton = Array.from(container.querySelectorAll("button")).find((candidate) => candidate.textContent === "Copy diagnostics") as HTMLButtonElement;
    act(() => copyButton.click());
    expect(copy).toHaveBeenCalledWith(expect.stringContaining("pic-2957ab77-f9bc-4cc5-a18b-bfc8cb421aca"));
    expect(JSON.stringify(copy.mock.calls)).not.toContain("never-copy");
    act(() => root.unmount());
  });

  test("exposes a semantic product-operation diagnostic by its visible pso reference only to admins", async () => {
    const fetchMock = jest.fn(async () => ({ ok: true, json: async () => ({ success: true, data: [{ referenceId: "pso-ae39a6f3-0127-4b59-b62c-7b5b793f1785", correlationId: "pso-ae39a6f3-0127-4b59-b62c-7b5b793f1785", diagnosticType: "product_intent_compiler", stage: "semantic_operation_validation", provider: null, model: null, parseMethod: "none", repairResult: "not_attempted", validationSchema: null, validationIssuePaths: [], validationIssueCodes: [], semanticBatch: { operationCount: 4, operationTypes: ["set_option_default", "add_option_value"], failingOperation: { index: 1, type: "set_option_default", targetLabels: ["Grommets", "Yes"], validationStage: "semantic_operation_execution", dependsOnPriorBatchOperation: true, failureCode: "PRODUCT_INTENT_SEMANTIC_OPTION_VALUE_UNRESOLVED" }, originalRevisionUnchanged: true }, persistenceResult: "not_attempted", createdAt: "2026-08-12T12:17:00.000Z" }] }) }));
    (globalThis as any).fetch = fetchMock;
    const cards = [{ kind: "product_validation_errors", title: "Product change could not be applied", summary: "No new revision was created.", sourceLinks: [], details: { errors: ["I could not apply that product change safely. Reference: pso-ae39a6f3-0127-4b59-b62c-7b5b793f1785."] } }];
    const { container, root } = render(cards, { diagnosticsEnabled: true, responseState: { kind: "validation_error", retryable: false, diagnosticsAvailable: false } });
    const button = Array.from(container.querySelectorAll("button")).find((candidate) => candidate.textContent === "Technical diagnostics") as HTMLButtonElement;
    await act(async () => { button.click(); await Promise.resolve(); });
    expect(fetchMock).toHaveBeenCalledWith("/api/assistant/diagnostics/pso-ae39a6f3-0127-4b59-b62c-7b5b793f1785", { credentials: "include" });
    expect(container.textContent).toContain("semantic_operation_validation");
    expect(container.textContent).toContain("failed operation 1 (set_option_default) targeting Grommets / Yes");
    act(() => root.unmount());
  });

  test("terminates a canonical continuation diagnostic load failure", async () => {
    (globalThis as any).fetch = jest.fn(async () => ({ ok: false, json: async () => ({ success: false }) }));
    const cards = [{ kind: "product_validation_errors", title: "Canonical product intent needs correction", summary: "No new revision was created.", sourceLinks: [], details: { errors: ["Reference: pic-2957ab77-f9bc-4cc5-a18b-bfc8cb421aca"] } }];
    const { container, root } = render(cards, { diagnosticsEnabled: true, responseState: { kind: "validation_error", retryable: false, diagnosticsAvailable: true } });
    const button = Array.from(container.querySelectorAll("button")).find((candidate) => candidate.textContent === "Technical diagnostics") as HTMLButtonElement;
    await act(async () => { button.click(); await Promise.resolve(); });
    expect(container.textContent).toContain("Technical diagnostics could not be loaded. Reference: pic-2957ab77-f9bc-4cc5-a18b-bfc8cb421aca");
    expect(container.textContent).not.toContain("Loading technical diagnostics");
    act(() => root.unmount());
  });

  test("does not offer retry or diagnostics for a successful capability answer", () => {
    const { container, root } = render([
      { kind: "notice", title: "Assistant capabilities", body: "I can help with lookups.", tone: "info" },
    ], {
      diagnosticsEnabled: true,
      presentation: "conversational",
      responseState: { kind: "success", retryable: false, diagnosticsAvailable: false },
      onRetry: () => undefined,
    });
    expect(container.textContent).not.toContain("Try again");
    expect(container.textContent).not.toContain("Technical diagnostics");
    act(() => root.unmount());
  });

  test("offers retry only for a retryable failed response", () => {
    const { container, root } = render([
      { kind: "provider_unavailable", title: "Planner unavailable", summary: "Please retry.", sourceLinks: [], toolStatus: "failed" },
    ], {
      presentation: "diagnostic",
      responseState: { kind: "retryable_failure", retryable: true, diagnosticsAvailable: true },
      onRetry: () => undefined,
    });
    expect(container.textContent).toContain("Try again");
    act(() => root.unmount());
  });

  test("a failed investigation keeps its failure and retry visible, not every preceding read", () => {
    const onRetry = jest.fn();
    const cards = [
      { kind: "search_results", title: "Orders", summary: "Found five orders.", toolStatus: "succeeded", sourceLinks: Array.from({ length: 5 }, (_, i) => ({ label: `Order ${i}`, href: `/orders/order_${i}` })) },
      orderLookup,
      { kind: "tool_warning", title: "Order history", summary: "Order history could not be loaded.", toolStatus: "failed", sourceLinks: [] },
      { kind: "tool_warning", title: "Technical diagnostic available", summary: "A sanitized technical diagnostic was saved for this turn.", details: { diagnosticReference: "corr-lookup" }, sourceLinks: [] },
    ];
    const saved = JSON.stringify(cards);
    const { container, root } = render(cards, { responseState: { kind: "retryable_failure", retryable: true }, onRetry });
    expect(container.textContent).toContain("Order history could not be loaded.");
    expect(container.textContent).not.toContain("Found five orders.");
    expect(container.textContent).not.toContain("sanitized technical diagnostic");
    expect(container.querySelectorAll("a")).toHaveLength(0);
    act(() => Array.from(container.querySelectorAll("button")).find(b => b.textContent === "Try again")!.click());
    expect(onRetry).toHaveBeenCalledTimes(1);
    toggleLookups(container);
    expect(container.textContent).toContain("Found five orders.");
    expect(container.querySelector('a[href="/orders/order_4"]')).not.toBeNull();
    toggleLookups(container);
    expect(container.textContent).not.toContain(orderLookup.summary);
    expect(JSON.stringify(cards)).toBe(saved);
    act(() => root.unmount());
  });

  test("groups production rows by order while preserving line identity and honest progress", () => {
    const rows = [
      { productionJobId: "job-1", orderId: "order-1", orderNumber: "ORD-20002", customerName: "T3 Signs", orderLineItemId: "line-1", lineItemSequence: 1, lineItemLabel: "ACM sign", orderedQuantity: 1, completedQuantity: 0, remainingQuantity: 1, quantityUnit: "prints", stationLabel: "Flatbed", productionStatus: "Queued", dueState: "overdue", orderSourceLink: { label: "View order", href: "/orders/order-1" }, productionJobSourceLink: { label: "View job", href: "/production/jobs/job-1" } },
      { productionJobId: "job-2", orderId: "order-1", orderNumber: "ORD-20002", customerName: "T3 Signs", orderLineItemId: "line-2", lineItemSequence: 2, lineItemLabel: "ACM sign", orderedQuantity: 2, completedQuantity: 1, remainingQuantity: 1, quantityUnit: "prints", stationLabel: "Flatbed", productionStatus: "Queued", dueState: "overdue", orderSourceLink: { label: "View order", href: "/orders/order-1" }, productionJobSourceLink: { label: "View job", href: "/production/jobs/job-2" } },
      { productionJobId: "job-3", orderId: "order-1", orderNumber: "ORD-20002", orderLineItemId: "line-3", lineItemSequence: 3, lineItemLabel: "Packaging", stationLabel: "Fulfillment", productionStatus: "Pending", progressAvailable: false, progressWarning: "No canonical completed-print source", orderSourceLink: { label: "View order", href: "/orders/order-1" }, productionJobSourceLink: { label: "View job", href: "/production/jobs/job-3" } },
      { productionJobId: "job-4", orderId: "order-1", orderNumber: "ORD-20002", orderLineItemId: "line-4", lineItemSequence: 4, lineItemLabel: "Banner", orderedQuantity: 4, completedQuantity: 4, remainingQuantity: 0, quantityUnit: "prints", stationLabel: "Flatbed", productionStatus: "Done", orderSourceLink: { label: "View order", href: "/orders/order-1" }, productionJobSourceLink: { label: "View job", href: "/production/jobs/job-4" } },
      { productionJobId: "job-5", orderId: "order-1", orderNumber: "ORD-20002", orderLineItemId: "line-5", lineItemSequence: 5, lineItemLabel: "Yard sign", orderedQuantity: 3, completedQuantity: 1, remainingQuantity: 2, quantityUnit: "prints", stationLabel: "Flatbed", productionStatus: "In production", orderSourceLink: { label: "View order", href: "/orders/order-1" }, productionJobSourceLink: { label: "View job", href: "/production/jobs/job-5" } },
    ];
    const { container, root } = render([
      { kind: "attention_summary", title: "Production attention", summary: "", sourceLinks: [{ label: "View order", href: "/orders/order-1" }], details: { attentionItems: rows } },
    ], { presentation: "analytical" });

    toggleLookups(container);
    expect(container.textContent).toContain("Order ORD-20002 · T3 Signs");
    expect(container.textContent).toContain("Line 1 · ACM sign");
    expect(container.textContent).toContain("Line 2 · ACM sign");
    expect(container.textContent).toContain("Ordered: 2 prints · Completed: 1 prints · Remaining: 1 prints");
    expect(container.textContent).toContain("Print progress unavailable · No canonical completed-print source");
    expect(container.querySelectorAll('a[href="/orders/order-1"]')).toHaveLength(1); // grouped answer link
    expect(container.querySelectorAll('a[href^="/production/jobs/"]')).toHaveLength(5);
    act(() => root.unmount());
  });

  test("renders a useful operational order card without specialist actions", () => {
    const { container, root } = render([
      {
        kind: "order_summary", title: "Order summary", summary: "Order 20002 is in production.", sourceLinks: [{ label: "Order 20002", href: "/orders/order-1" }],
        details: {
          operational: {
            priority: "rush", fulfillmentStatus: "pending", billingStatus: "not_ready", orderTotal: 1240,
            lineItems: [{ sequence: 1, label: "ACM panel", productName: "ACM", materialName: "Aluminum composite", orderedPieces: 3, dimensions: { widthInches: 24, heightInches: 48 }, finishedSquareFeet: 24, sidedness: "double_sided", status: "in_production", workflowState: "production", stations: ["Flatbed"] }],
            production: { totalJobs: 1, queuedJobs: 0, inProductionJobs: 1, completedJobs: 0, stations: [{ stationLabel: "Flatbed", jobCount: 1 }], printProgressAvailable: false, printProgressWarning: "Authoritative print completion is unavailable." },
          },
          suggestedPrompts: [{ id: "show_line_item_details", label: "Show line-item details", prompt: "Show line-item details for Order 20002.", intent: "lookup", presentationPriority: 1 }],
        },
      },
    ], { presentation: "record_summary" });
    toggleLookups(container);
    expect(container.textContent).toContain("24 finished sq ft");
    expect(container.textContent).toContain("Authoritative print completion is unavailable.");
    act(() => root.unmount());
  });

  test("renders the dedicated configurable-product card from a hydrated persisted proposal", () => {
    const createdPlanTurns: string[] = [];
    const onCreatePlan = async (turnId: string) => { createdPlanTurns.push(turnId); };
    const configurableProduct = {
      kind: "configurable_product_confirmation", version: "v1", proposalId: "11111111-1111-4111-8111-111111111111", fingerprint: "a".repeat(64),
      product: { name: "AI VALIDATION 19K PVC", category: "Rigid Substrates", inactive: true, pbv2Status: "DRAFT", unpublished: true, nonLiveQuotable: true, requiresDimensions: true, materialForm: "sheet", sheetWidthIn: 48, sheetHeightIn: 96, allowRotation: true, route: "Flatbed", minimumChargeCents: 2500 },
      optionGroups: [{ key: "thickness", name: "Thickness", required: true, selectionMode: "single", values: [{ value: "3mm", label: "3mm" }, { value: "6mm", label: "6mm" }, { value: "12mm", label: "12mm" }, { value: "18mm", label: "18mm" }] }, { key: "printed_sides", name: "Printed Sides", required: true, selectionMode: "single", values: [{ value: "single", label: "Single-sided" }, { value: "double", label: "Double-sided" }] }],
      matrix: { rowValues: ["3mm", "6mm", "12mm", "18mm"], columnValues: ["Single-sided", "Double-sided"], cells: { "3mm:Single-sided": 450, "3mm:Double-sided": 575, "6mm:Single-sided": 625, "6mm:Double-sided": 775, "12mm:Single-sided": 975, "12mm:Double-sided": 1150, "18mm:Single-sided": 1250, "18mm:Double-sided": 1475 }, pricingComponent: "per_square_foot" },
      assumptions: [], warnings: ["Review before confirmation."], blockers: [], readiness: { ready: true, blockers: [], warnings: ["Review before confirmation."] }, goEligible: true,
    };
    const plan = { action: "products.create_configurable_draft", proposalId: configurableProduct.proposalId, fingerprint: configurableProduct.fingerprint, configurableProduct };
    const { container, root } = render([{ kind: "action_proposal", title: "Create configurable inactive product draft", summary: "", sourceLinks: [], plan, proposal: { ...plan, turnId: "turn_19k" } }], { onCreatePlan });

    expect(container.querySelector('[aria-label="Configurable product confirmation: AI VALIDATION 19K PVC"]')).not.toBeNull();
    expect(container.textContent).toContain("Inactive · PBV2 DRAFT · Unpublished");
    expect(container.textContent).toContain("48 × 96 in");
    expect(container.textContent).toContain("Rotation: Allowed");
    expect(container.textContent).toContain("Production route: Flatbed");
    expect(container.textContent).toContain("$25.00");
    expect(container.textContent).toContain("$14.75");
    expect(container.querySelectorAll("tbody tr")).toHaveLength(4);
    const review = Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Review configurable-product plan") as HTMLButtonElement;
    act(() => review.click());
    expect(createdPlanTurns).toEqual(["turn_19k"]);
    act(() => root.unmount());
  });

  test("uses the generic server-bound adapter for registered CRM proposals and reports an expired confirmation", async () => {
    const fingerprint = "a".repeat(64);
    const onConfirmPlan = jest.fn(async () => { throw new Error('409: {"error":{"message":"The confirmation has expired."}}'); });
    const cards = [
      orderLookup,
      { kind: "crm_operation_proposal", title: "Customer preview", summary: "", sourceLinks: [{ label: "Open Acme", href: "/customers/customer_1" }], details: { commandName: "customers.update_profile", changes: [{ field: "phone", after: "555-0100" }], warnings: ["Verify the new number."] } },
      { kind: "action_proposal", title: "Confirm customer change", summary: "Update one customer profile.", sourceLinks: [], plan: { action: "customers.update_profile", crmIntakeSessionId: "session_1", proposalFingerprint: fingerprint }, proposal: { action: "customers.update_profile", crmIntakeSessionId: "session_1", proposalFingerprint: fingerprint, turnId: "turn_crm" } },
    ];
    const executionPlans = { turn_crm: { turnId: "turn_crm", confirmationToken: "server-token", plan: { id: "plan_crm", action: "customers.update_profile", status: "awaiting_confirmation", planVersion: 1, riskLevel: "high", confirmationAvailable: true, expiresAt: "2030-01-01T00:10:00.000Z", preview: { summary: "Update one customer profile.", affectedEntities: [{ entityId: "customer_1", entityType: "customer", label: "Acme", sourceLink: { href: "/customers/customer_1" } }] }, missingInformation: [], cancellationAvailable: true, steps: [] } } };
    const { container, root } = render(cards, { executionPlans, onConfirmPlan });
    expect(container.textContent).toContain("Customers Update Profile");
    const go = container.querySelector<HTMLButtonElement>("button[aria-label='GO: Customers Update Profile']");
    expect(go).not.toBeNull();
    await act(async () => { go?.click(); go?.click(); });
    expect(onConfirmPlan).toHaveBeenCalledTimes(1);
    expect(onConfirmPlan).toHaveBeenCalledWith(expect.objectContaining({ planId: "plan_crm", confirmationToken: "server-token" }));
    expect(container.textContent).toContain("The confirmation has expired.");
    expect(container.textContent).not.toContain(orderLookup.summary);
    act(() => root.unmount());
  });

  test("reports generic plan-creation failure and renders a replayed successful result", async () => {
    const fingerprint = "b".repeat(64);
    const card = { kind: "action_proposal", title: "Confirm invoice", summary: "Create one invoice.", sourceLinks: [], plan: { action: "billing.create_invoice", billingIntakeSessionId: "session_2", proposalFingerprint: fingerprint }, proposal: { action: "billing.create_invoice", billingIntakeSessionId: "session_2", proposalFingerprint: fingerprint, turnId: "turn_billing" } };
    const onCreatePlan = jest.fn(async () => { throw new Error('409: {"error":{"message":"The invoice proposal changed."}}'); });
    const failed = render([card], { onCreatePlan });
    await act(async () => { await Promise.resolve(); });
    expect(onCreatePlan).toHaveBeenCalledTimes(1);
    expect(failed.container.textContent).toContain("The invoice proposal changed.");
    expect(failed.container.textContent).toContain("Retry plan preparation");
    act(() => failed.root.unmount());

    const replayed = render([card], { executionPlans: { turn_billing: { turnId: "turn_billing", confirmationToken: null, plan: { id: "plan_billing", action: "billing.create_invoice", status: "succeeded", planVersion: 3, riskLevel: "high", confirmationAvailable: false, preview: { summary: "Created invoice INV-1." }, missingInformation: [], cancellationAvailable: false, steps: [{ id: "step_1", label: "billing.create_invoice@v1", status: "succeeded", summary: "Created once." }] } } } });
    expect(replayed.container.textContent).toContain("Action completed successfully.");
    expect(replayed.container.querySelector("button[aria-label^='GO:']")).toBeNull();
    act(() => replayed.root.unmount());
  });
});
