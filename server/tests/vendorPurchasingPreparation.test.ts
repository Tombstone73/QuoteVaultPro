import { classifyVendorDocument, correctPurchasingReview, pendingPurchasingAnswer, purchasingAttestationReason, resolvePurchasingReview, verifyPurchasingEvidence, vendorPurchasingRequestSchema, type Catalog, type Evidence } from "../services/assistant/vendorPurchasingPreparation";
import { createVendorPurchasingBinding, loadVendorPurchasingProposal, runPurchasingReview, type PurchasingState, type Scope } from "../services/assistant/vendorPurchasingBinding";
import type { AssistantOperatorTrustedContext } from "../services/assistant/operatorRuntime";
import { jest } from "@jest/globals";
import { createHash } from 'node:crypto';

const applyVendorDocument=jest.fn();
jest.unstable_mockModule("../services/purchasing/vendorDocumentService",()=>({applyVendorDocument}));

const attachmentId="29deb76b-89fe-43d1-9dec-7e22baf36db8";
const scope={organizationId:"org",userId:"actor",conversationId:"chat"};
const sku="V-002", excerpt="V-002 Film 2.00 roll 1.2345 2.4690";
const source:Evidence={documentTitle:"Checkout",vendorName:"Acme",invoiceRef:null,documentDate:"2026-11-30",poNumber:null,currency:"USD",subtotal:"2.47",tax:null,freight:"0.00",total:"2.47",otherCharges:[],lines:[{description:"Film",vendorSku:sku,quantity:"2.00",unit:"roll",unitCost:"1.2345",lineTotal:"2.4690",excerpt}]};
const text="Acme Checkout 2026-11-30 USD 2.47 freight 0.00\n"+excerpt;
const material={id:"m",name:"Film",sku:"internal",vendorSku:sku,type:"roll",materialForm:"roll",purchaseUnit:"roll",inventoryUnit:"each",conversion:"1"};
const catalog:Catalog={currency:async()=>"USD",vendors:async()=>[{id:"v",name:"Acme"}],materials:async()=>[material],orders:async()=>[{id:"po",poNumber:"PO-1",version:7}]};
function session(originalText=text, nativeCatalog=catalog) {
  let row:{id:string;state:PurchasingState}|null=null;
  const readOriginal=jest.fn(async (_scope:Scope,id:string)=>({original:{attachmentId:id,fileRecordId:"original-record",fileName:"estimate.txt",mimeType:"text/plain",sha256:"1".repeat(64)},text:originalText,complete:true}));
  const deps={readState:async(s:Scope)=>Object.keys(scope).every(k=>s[k as keyof Scope]===scope[k as keyof Scope]) ? row : null,readOriginal,readIdentity:jest.fn(async()=>({original:row!.state.original})),catalog:nativeCatalog,
    identity:jest.fn(async()=>({status:"new" as const})),saveState:jest.fn(async(_scope:Scope,version:number,state:PurchasingState)=>{
      expect(version).toBe(row?.state.version ?? 0);row={id:"task",state};return row.id;
    })};
  const call=(args:Record<string,unknown>,ids:readonly string[]=[attachmentId],permissions=["assistant.internal_staff","assistant.purchasing.attach_vendor_document","assistant.purchasing.create_draft_from_vendor_document"],goal="0.00",subject?:string)=>createVendorPurchasingBinding({attachmentIds:ids},deps)
    .execute({arguments:args,context:{scope,conversationId:scope.conversationId,permissions,goal,...(subject && {task:{missingInformation:[subject]}})} as unknown as AssistantOperatorTrustedContext});
  return {deps,call,state:()=>row!.state};
}
describe("vendor purchasing preparation",()=>{
  describe('structured purchasing original',()=>{
    const row={description:'Synthetic film 54 in x 150 ft',vendorSku:'CONT-42',quantity:'2',unit:'item',unitCost:'238.00',lineTotal:'476.00',excerpt:'2 item Synthetic film 54 in x 150 ft CONT-42 @ 238.00 = 476.00'};
    const e={...source,vendorName:'Synthetic continuity supplier',invoiceRef:'CONT-12',documentTitle:'Invoice',documentDate:'2026-12-03',currency:null,subtotal:'476.00',tax:null,freight:'15.00',total:'491.00',lines:[row]};
    const encoded=JSON.stringify(e);
    it.each(['','\nInvoice\n'+row.excerpt,'\nTotal USD 491.00','\nCatalog SKU-CAD-123 supplier reference'])('accepts the continuity original and matching printed fields: %s',suffix=>{
      expect(purchasingAttestationReason(e,encoded+suffix,true)).toBeNull();
    });
    it.each([JSON.stringify({...e,tax:e.freight,freight:null}),JSON.stringify({...e,lines:[{...row,quantity:'3'}]}),JSON.stringify({...e,insurance:e.freight}),encoded.replace('"tax":null','"tax":"15.00","tax":null'),encoded+'\nHandling fee: 15.00',encoded+'\nUnknown charge TBD',encoded+'\n2',encoded+'\nTotal 476.00',encoded+'\n'+row.excerpt+'\n'+row.excerpt])('does not silently discard a field, duplicate key or extra document content',original=>{
      expect(purchasingAttestationReason(e,original,true)).not.toBeNull();
    });
    it('uses the exact clean native invoice, not just a matching total',()=>{
      const invoice={...e,documentTitle:'Invoice',vendorName:'Synthetic Alpha Supply',currency:'USD',subtotal:'25.00',tax:'3.25',freight:'7.00',total:'35.25',lines:[{description:'Alpha stock',vendorSku:'SKU-A',quantity:'2',unit:'pack',unitCost:'12.50',lineTotal:'25.00',excerpt:'2 pack Alpha stock SKU-A 12.50 25.00'}]};
      expect(purchasingAttestationReason(invoice,JSON.stringify(invoice),true)).toBeNull();
      expect(purchasingAttestationReason(invoice,JSON.stringify(invoice),false)).toMatch(/complete original/);
    });
  });
  it.each([[null,null],['$','$'],[null,'USD'],['$','USD']] as const)('preserves paper currency %s despite transcription %s and revalidates its default before GO',async (printed,transcribed)=>{
    let tenant:string|null='USD';
    const currency=jest.fn(async (_org:string)=>tenant);
    const h=session(text.replace('USD',printed ?? '').replace('freight','tax 0.00 freight'),{...catalog,currency});
    await h.call({mode:'prepare',target:'draft',attachmentId,evidence:{...source,currency:transcribed,tax:'0.00'}},undefined,undefined,'Prepare a draft');
    expect(currency).toHaveBeenCalledWith(scope.organizationId);
    expect(h.state()).toMatchObject({source:{currency:transcribed},effective:{currency:transcribed},review:{target:{kind:'draft'}},currency:{printed,basis:'USD (organization default)'}});
    await expect(loadVendorPurchasingProposal(scope,'task',h.state().fingerprint,h.deps)).resolves.toMatchObject({target:{kind:'draft'}});
    const old=h.state();tenant=null;
    await expect(loadVendorPurchasingProposal(scope,'task',old.fingerprint,h.deps)).rejects.toThrow(/currency provenance/i);
    await h.call({mode:'resume_review'},[]);
    expect(h.state()).toMatchObject({source:old.source,selections:old.selections,currency:{basis:'USD (system default)'},review:{target:{kind:'draft'}}});
    expect(h.deps.readOriginal).toHaveBeenCalledTimes(1);
    tenant='CAD';await expect(loadVendorPurchasingProposal(scope,'task',h.state().fingerprint,h.deps)).rejects.toThrow();
  });
  it('requires a fresh original check before using a legacy draft with model-derived printed currency',async()=>{
    const h=session(text.replace('USD','$').replace('freight','tax 0.00 freight'));
    await h.call({mode:'prepare',target:'draft',attachmentId,evidence:{...source,tax:'0.00'}},undefined,undefined,'Prepare a draft');
    const {fingerprint:_,sourceChecks,...rest}=h.state();
    const {currencyFromOriginal:_marker,...checks}=sourceChecks!;
    const legacy={...rest,sourceChecks:{...checks,printedCurrency:'USD'}};
    const fingerprint=createHash('sha256').update(JSON.stringify({scope,...legacy},(_k,v)=>v && typeof v==='object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v)).digest('hex');
    await h.deps.saveState(scope,rest.version,{...legacy,fingerprint});
    await expect(loadVendorPurchasingProposal(scope,'task',fingerprint,h.deps)).rejects.toThrow(/refresh.*currency/i);
    await h.call({mode:'resume_review'},[]);
    expect(h.deps.readOriginal).toHaveBeenCalledTimes(2);
    expect(h.state().currency).toMatchObject({printed:'$',basis:'USD (organization default)'});
    await expect(loadVendorPurchasingProposal(scope,'task',fingerprint,h.deps)).rejects.toThrow(/stale/i);
    await expect(loadVendorPurchasingProposal(scope,'task',h.state().fingerprint,h.deps)).resolves.toMatchObject({target:{kind:'draft'}});
  });
  it('attributes USD to staff only after a supported currency correction, even when the model already asserted USD',async()=>{
    const h=session(text.replace('USD','$').replace('freight','tax 0.00 freight'));
    await h.call({mode:'prepare',target:'draft',attachmentId,evidence:{...source,tax:'0.00'}},undefined,undefined,'Prepare a draft');
    const old=h.state();
    await h.call({mode:'correct',expectedVersion:old.version,changes:{header:{currency:'USD'}}},[],undefined,'USD');
    expect(h.state().currency).toMatchObject({printed:'$',basis:'USD (staff confirmation)'});
    await expect(loadVendorPurchasingProposal(scope,'task',old.fingerprint,h.deps)).rejects.toThrow(/stale/i);
    await expect(loadVendorPurchasingProposal(scope,'task',h.state().fingerprint,h.deps)).resolves.toMatchObject({target:{kind:'draft'}});
  });
  it.each([['CAD','USD','CAD'],[null,'USD','CAD'],['USD','USD','CAD'],['CAD','USD','$'],['USD','EUR','USD']] as const)('blocks paper %s in tenant %s with original text %s, even after USD correction',async (printed,tenant,marker)=>{
    const h=session(text.replace('USD',marker).replace('freight','tax 0.00 freight'),{...catalog,currency:async()=>tenant});
    await h.call({mode:'prepare',target:'draft',attachmentId,evidence:{...source,currency:printed,tax:'0.00'}},undefined,undefined,'Prepare a draft');
    expect(h.state().selections.target).toBe('draft');
    expect(h.state().review).toBeNull();expect(h.state().blockers.join(' ')).toMatch(/no amounts were converted/i);
    await h.call({mode:'correct',expectedVersion:h.state().version,changes:{header:{currency:'USD'}}},[],undefined,'USD');
    expect(h.state().review).toBeNull();expect(h.state().source.currency).toBe(printed);
    expect(h.state().blockers.join(' ')).toMatch(/no amounts were converted/i);
  });
  it("recognizes the staff purchase preamble without treating it as separate-draft confirmation",async()=>{
    const request="I just purchased this stuff. I need a PO written for it to track it.";
    const h=session(text.replace("freight", "tax 0.00 freight"),{...catalog,similarOrders:async()=>[{poNumber:"PO-7"}]});
    await h.call({mode:"prepare",attachmentId,evidence:{...source,tax:"0.00"},target:"draft"},undefined,undefined,request);
    expect(h.state()).toMatchObject({selections:{target:"draft"},candidateNumbers:["PO-7"],review:null});
  });
  it.each(["Create a new draft purchase order", "Enter this receipt as a purchase order", "Create a PO from this invoice", "I need a PO for these materials", "Add this purchase to purchasing as a PO", "Record this vendor purchase as a draft PO", "I need the following receipt entered into the system as a purchase order.", "I need a new purchase order created to track this material purchase."])("grounds the proposed draft in the requested destination: %s",async goal=>{
    const h=session();await h.call({mode:"prepare",attachmentId,evidence:source,target:"draft"},undefined,undefined,goal);
    expect(h.state().selections.target).toBe("draft");expect(h.state().blockers).toEqual([expect.stringMatching(/confirm tax/i)]);
  });
  it('cannot stage a draft from extraction alone or return an existing action card from inspection',async()=>{
    const h=session(text.replace('freight','tax 0.00 freight'));
    const extract={mode:'extract',attachmentId,evidence:{...source,tax:'0.00'}};
    const first=await h.call({...extract,target:'draft',staffQuote:'What was the vendor subtotal?'},undefined,undefined,'What was the vendor subtotal?');
    expect(first.result?.data).toMatchObject({requiresGo:false});
    expect(h.state().selections.target).toBeUndefined();
    expect(h.state()).toMatchObject({review:null,selections:{targetPending:true}});
    await expect(loadVendorPurchasingProposal(scope,'task',h.state().fingerprint,h.deps)).rejects.toThrow();
    await h.call({mode:'correct',expectedVersion:h.state().version,changes:{target:'draft'}},[],undefined,'Prepare a draft for review.');
    const prepared=h.state(); expect(prepared.review?.target.kind).toBe('draft');
    for(const args of [{mode:'inspect'},extract]) {
      const read=await h.call(args,undefined,undefined,'Show me the subtotal.');
      expect(read.result?.data).toMatchObject({source:extract.evidence,version:prepared.version,requiresGo:false});
      expect(read.presentation?.cards.map(c=>c.kind)).toEqual(['partial_result']); expect(read.pendingQuestion).toBeUndefined(); expect(h.state()).toBe(prepared);
    }
  });
  it('distinguishes a model-proposed destination from a staff selection and GO',async()=>{
    const h=session(text.replace('freight','tax 0.00 freight'));
    const req={mode:'prepare',attachmentId,evidence:{...source,tax:'0.00'},target:'draft'};
    expect((await h.call(req,undefined,undefined,'existing')).status).toBe('rejected');
    const response=await h.call(req,undefined,undefined,'Prepare the invoice for purchasing');
    expect(response.presentation?.cards[0]).toMatchObject({summary: expect.stringMatching(/proposed destination awaiting GO/i)});
    expect(h.state().selectionHistory).toMatchObject([{basis:'model',quote:'Prepare the invoice for purchasing'}]);
    const correct={mode:'correct',expectedVersion:h.state().version,changes:{target:'draft'}};
    expect((await h.call(correct,[],undefined,'existing')).status).toBe('rejected');
    await h.call(correct,[],undefined,'draft');
    expect(h.state().selectionHistory?.at(-1)?.basis).toBe('staff');
    expect(applyVendorDocument).not.toHaveBeenCalled();
  });
  it('does not infer missing freight or replace commercial facts, even with a consistent new total',async()=>{
    const h=session(text.replace('freight 0.00','tax 0.00'));
    const pending=await h.call({mode:'prepare',attachmentId,target:'draft',evidence:{...source,freight:null,tax:'0.00'}},undefined,undefined,'draft');
    expect(pending.pendingQuestion?.question).toContain('native purchasing');
    const before=h.state();
    for (const changes of [{header:{freight:'0'}},{header:{total:'7.47',freight:'5.00'}},{header:{total:null}},{lines:[{index:0,changes:{quantity:'1',unitCost:'2.4690'}}]}]) {
      expect((await h.call({mode:'correct',expectedVersion:before.version,changes},[],undefined,'Please check the shipping on this.')).status).toBe('rejected');
      expect(h.state()).toBe(before);
    }
  });
  it('records the current request, never a model-supplied quote, for a proposed destination',async()=>{
    for(const staffQuote of [undefined,'invented']) {
      const h=session(); await h.call({mode:'prepare',attachmentId,evidence:source,target:'draft',staffQuote},undefined,undefined,'My requested destination');
      expect(h.state()).toMatchObject({selections:{target:'draft'},review:null,originalObjective:'My requested destination',selectionHistory:[{basis:'model',quote:'My requested destination'}]});
    }
  });
  it('publishes separate evidence and preparation contracts; replay ignores only retired valid metadata',()=>{
    const binding=createVendorPurchasingBinding({attachmentIds:[attachmentId]},session().deps);
    const contract=JSON.stringify(binding.inputSchema);
    expect(contract).not.toMatch(/"staffQuote"|"offset"/);
    const extract={mode:'extract',attachmentId,evidence:source};
    expect(vendorPurchasingRequestSchema.safeParse({...extract,target:'draft'}).success).toBe(false);
    expect(vendorPurchasingRequestSchema.safeParse({...extract,mode:'prepare'}).success).toBe(false);
    expect(binding.canonicalReplayArguments!({...extract,target:'draft',staffQuote:'untrusted'})).toEqual(extract);
    const revision={mode:'revise_evidence',additions:[{description:'Subtotal',amount:'3.00',quote:'Subtotal $3.00'}]};
    expect(binding.canonicalReplayArguments!({...revision,additions:[{...revision.additions[0],offset:9}]})).toEqual(revision);
    expect(binding.canonicalReplayArguments!({...revision,additions:[{...revision.additions[0],offset:-1}]})).not.toEqual(revision);
  });
  it('retains the attachment objective through inspection, late destination proposal and replay',async()=>{
    const h=session(), extract={mode:'extract',attachmentId,evidence:source};
    const originalObjective='I need a tracking order for this shipment.';
    const options={attachmentIds:[attachmentId],attachedInstruction:{attachmentId,message:originalObjective}};
    await runPurchasingReview(options,h.deps,extract,{scope,conversationId:scope.conversationId,permissions:['assistant.internal_staff','assistant.purchasing.attach_vendor_document','assistant.purchasing.create_draft_from_vendor_document'],goal:'Pick up where we left off.'});
    const pending=h.state();
    expect((await h.call({mode:'inspect'},[],undefined,'Check progress')).result?.data).toMatchObject({originalObjective,target:null,requiresGo:false});
    expect(h.state()).toBe(pending);
    const proposal={...extract,mode:'prepare',target:'draft'};
    await h.call(proposal,undefined,undefined,'Continue');
    const prepared=h.state();
    expect(prepared).toMatchObject({originalObjective,selectionHistory:[{basis:'model',quote:originalObjective,changes:{target:'draft'}}]});
    await h.call(proposal,undefined,undefined,'Try again');
    expect((await h.call({...proposal,target:'existing'},undefined,undefined,'Try again')).status).toBe('rejected');
    expect(h.state()).toBe(prepared);
    const replacement='00000000-0000-4000-8000-000000000123';
    expect((await h.call({mode:'inspect'},[replacement])).status).toBe('rejected');
    await h.call({...proposal,attachmentId:replacement,target:'existing'},[replacement],undefined,'Different source and task');
    expect(h.state()).toMatchObject({originalObjective:'Different source and task',original:{attachmentId:replacement},selectionHistory:[{quote:'Different source and task'}]});
  });
  it("resumes an interrupted choice without re-extracting or losing earlier corrections",async()=>{
    const h=session(text.replace('freight','tax 0.00 freight'));await h.call({mode:"prepare",attachmentId,evidence:{...source,tax:'0.00'},target:"existing",staffQuote:undefined},undefined,undefined,"Review my receipt");
    const goal='Use December first instead of November thirtieth for the document date.';
    await h.call({mode:"correct",expectedVersion:1,changes:{header:{documentDate:'2026-12-01'}}},[],undefined,goal);
    const readsAfterCorrection=h.deps.readOriginal.mock.calls.length;
    await h.call({mode:"resume_review"},[],undefined,"What is the quantity?");
    expect(h.state().review).toBeNull();
    const choice={mode:"correct",expectedVersion:h.state().version,changes:{target:"draft"}};
    await h.call({...choice,staffQuote:'other turn'},[],undefined,"It's a new PO.");
    expect(h.state().selectionHistory?.at(-1)?.quote).toBe("It's a new PO.");
    expect(h.state()).toMatchObject({source:{documentDate:'2026-11-30'},effective:{documentDate:'2026-12-01'},selections:{target:"draft"},review:{separateDraftConfirmed:false}});
    expect(h.state().review?.parameters).toContainEqual({label:'Model proposal awaiting GO',value:expect.stringContaining(goal)});
    expect(h.state().review?.parameters).toContainEqual({label:'Correction: documentDate',value:'Source: 2026-11-30; reviewed: 2026-12-01'});
    expect(h.deps.readOriginal).toHaveBeenCalledTimes(readsAfterCorrection);expect(applyVendorDocument).not.toHaveBeenCalled();
  });
  it("does not use a related vendor order reference as an existing native PO even on an identifier collision",async()=>{
    const orders=jest.fn(catalog.orders), h=session(`${text}\nRelated vendor order number: 5544`,{...catalog,orders});
    await h.call({mode:"prepare",attachmentId,evidence:{...source,poNumber:"5544"},target:"existing"},undefined,undefined,"Attach this to an existing PO");
    expect(h.state().source.poNumber).toBe("5544");expect(orders).not.toHaveBeenCalled();expect(h.state().review).toBeNull();
  });
  it("reconfirms the same draft without changing the review and refuses a replaced original",async()=>{
    const h=session();await h.call({mode:"prepare",attachmentId,evidence:source,target:"draft"},undefined,undefined,"Enter this receipt as a purchase order");
    const previous=h.state();const response=await h.call({mode:"correct",expectedVersion:previous.version,changes:{target:"draft"}},[],undefined,"It's a new PO.");
    expect(response.status).toBe("succeeded");expect(h.state().source).toEqual(previous.source);expect(h.state().blockers).toEqual([expect.stringMatching(/tax/i)]);
    h.deps.readIdentity.mockResolvedValueOnce({original:{...previous.original,sha256:"0".repeat(64)}});
    expect((await h.call({mode:"resume_review"},[])).status).toBe("rejected");expect(h.deps.readOriginal).toHaveBeenCalledTimes(1);
  });
  it("requires a separate choice for the displayed duplicate candidates and rechecks them at GO",async()=>{
    const candidates=[{poNumber:"PO-7"}], h=session(text.replace("freight", "tax 0.00 freight"),{...catalog,similarOrders:async()=>candidates});
    await h.call({mode:"prepare",attachmentId,evidence:{...source,tax:"0.00"},target:"draft"},undefined,undefined,"Create a new draft purchase order");
    expect(h.state().review).toBeNull();expect(h.state().candidateNumbers).toEqual(["PO-7"]);
    const choice=()=>({mode:"correct",expectedVersion:h.state().version,changes:{target:"draft"}});
    await h.call(choice(),[],undefined,"Create a new draft purchase order");expect(h.state().review).toBeNull();
    const {runPurchasingReview}=await import('../services/assistant/vendorPurchasingBinding');
    await runPurchasingReview({attachmentIds:[attachmentId]},h.deps,{mode:'resume_review'},{scope,conversationId:scope.conversationId,permissions:['assistant.internal_staff','assistant.purchasing.attach_vendor_document','assistant.purchasing.create_draft_from_vendor_document'],goal:''},{input:{action:'separate',reviewId:'task',expectedVersion:h.state().version,sourceAttachmentId:attachmentId},choices:async()=>[]});
    expect(h.state().review?.separateDraftConfirmed).toBe(true);
    candidates.push({poNumber:"PO-8"});await expect(loadVendorPurchasingProposal(scope,"task",h.state().fingerprint,h.deps)).rejects.toThrow();
  });
  it.each([["Shopping cart","estimate"],["Pro forma invoice","estimate"],["Purchase Confirmation","order_confirmation"],["Invoice","final"],["Statement","unknown"]])("classifies %s",(title,kind)=>expect(classifyVendorDocument(title)).toBe(kind));
  it("verifies actual line excerpts and rejects invented costs",()=>{
    expect(verifyPurchasingEvidence(source,text)).toBe(true);
    expect(verifyPurchasingEvidence({...source,lines:[{...source.lines[0]!,unitCost:"5.00"}]},text)).toBe(false);
    expect(vendorPurchasingRequestSchema.safeParse({mode:"resume_review",organizationId:"other"}).success).toBe(false);
  });
  it("blocks missing financial values, unit differences, unreconciled totals, and ambiguous materials",async()=>{
    const facts=await resolvePurchasingReview("org",{...source, tax:"0",total:"100",lines:[{...source.lines[0]!,unit:"sheet"}]},{materials:{}},catalog);
    expect(facts.target).toBeNull();expect(facts.blockers.join(" ")).toMatch(/purchase unit.*totals/i);
    const ambiguous=await resolvePurchasingReview("org",source,{materials:{}},{...catalog,materials:async()=>[material,{...material,id:"m2",sku:"internal-2"}]});
    expect(ambiguous.target).toBeNull();expect(ambiguous.blockers.join(" ")).toMatch(/internal-2/);
  });
  it("does not silently choose between a new PO and an existing possible match",async()=>{
    const facts=await resolvePurchasingReview("org",{...source,tax:"0"},{materials:{}},{...catalog,similarOrders:async()=>[{poNumber:"PO-900"}]});
    expect(facts.target).toBeNull();expect(facts.blockers.join(" ")).toContain("PO-900");
  });
  it("does not need final charges to attach evidence to the exact version of an existing PO",async()=>{
    const facts=await resolvePurchasingReview("org",{...source,poNumber:"PO-1"},{materials:{}},catalog);
    expect(facts.target).toEqual({kind:"existing",purchaseOrderId:"po",expectedVersion:7});
  });
  it("keeps all untouched lines and fields when correcting an indexed line",()=>{
    const e={...source,lines:[source.lines[0]!,{...source.lines[0]!,description:"Second"}]};
    const updated=correctPurchasingReview(e,{materials:{"0":"m"}},{lines:[{index:1,changes:{quantity:"3.00"}}]});
    expect(updated.effective.lines).toEqual([e.lines[0],{...e.lines[1],quantity:"3.00"}]); expect(e.lines[1]!.quantity).toBe("2.00");
    expect(()=>correctPurchasingReview(e,{materials:{}},{lines:[{index:5,changes:{}}]})).toThrow();
  });
  it("requires current attachment and permissions before reading any bytes",async()=>{
    const h=session(); const req={mode:"extract",attachmentId,evidence:source};
    expect((await h.call(req,[])).status).toBe("rejected"); expect((await h.call(req,[attachmentId],[])).status).toBe("permission_denied");expect(h.deps.readOriginal).not.toHaveBeenCalled();
  });
  it("refuses model-only corrections, inspect after replacement, and unverified image transcriptions",async()=>{
    const h=session();h.deps.readOriginal.mockImplementation(async (_s,id)=>({original:{attachmentId:id,fileRecordId:"original-record",fileName:"cart.png",mimeType:"image/png",sha256:"2".repeat(64)},text:"",complete:false}));
    await h.call({mode:"prepare",target:'draft',attachmentId,evidence:{...source,tax:"0.00"}},undefined,undefined,'Prepare a draft');expect(h.state().review).toBeNull();
    expect((await h.call({mode:"correct",expectedVersion:1,changes:{header:{unitCost:"100"}}})).status).toBe("rejected");
    expect((await h.call({mode:"correct",expectedVersion:1,changes:{header:{tax:"100"}}})).status).toBe("rejected");
    expect((await h.call({mode:"resume_review"},["another-original"])).status).toBe("rejected");
    const pending=await h.call({mode:"resume_review"},[],undefined,"GO");expect(h.state().review).toBeNull();
    expect(pending.pendingQuestion?.subject).toBeTruthy();
    await h.call({mode:"resume_review"},[],undefined,"I verified the complete vendor document transcription.",pending.pendingQuestion!.subject);expect(h.state().review).not.toBeNull();
    await h.call({mode:"correct",expectedVersion:2,changes:{header:{documentDate:"2026-12-01"}}},[],undefined,"2026-12-01");expect(h.state().review).toBeNull();
  });
  it("retains a non-executable estimate, issues a versioned review after correction, and invalidates a superseded GO",async()=>{
    const h=session(); const initial=await h.call({mode:"prepare",target:'draft',attachmentId,evidence:source},undefined,undefined,'Prepare a draft');
    expect(initial.presentation?.cards[0]?.kind).toBe("missing_information"); expect(h.state().source.tax).toBeNull();
    expect(h.state().blockers).toEqual(["Confirm tax, including explicit zero when none. Missing is not zero."]);
    expect(h.deps.readOriginal).toHaveBeenCalledWith(expect.objectContaining(scope),attachmentId);
    const ready=await h.call({mode:"correct",expectedVersion:1,changes:{header:{tax:"0.00"}}},[],undefined,'0.00',initial.pendingQuestion!.subject);
    expect(ready.presentation?.cards[0]).toMatchObject({kind:"action_proposal",plan:{action:"purchasing.create_draft_from_vendor_document",proposalId:"task",vendorId:"v"}});
    const state=h.state(); expect(state.source.tax).toBeNull(); expect(state.effective.tax).toBe("0.00");expect(state.review?.invoiceRef).toBeNull();
    const p=await loadVendorPurchasingProposal(scope,"task",state.fingerprint,h.deps); expect(p.target).toMatchObject({kind:"draft",data:{taxTotal:"0.00",lineItems:[{quantityOrdered:"2.00",unitCost:"1.2345"}]}});
    await expect(loadVendorPurchasingProposal({...scope,userId:"wrong"},"task",state.fingerprint,h.deps)).rejects.toThrow();
    expect((await h.call({mode:"correct",expectedVersion:1,changes:{header:{tax:"1.00"}}})).status).toBe("rejected");
    expect((await h.call({mode:"correct",expectedVersion:2,changes:{header:{tax:"1.00"}}},[],undefined,"1.00")).status).toBe('rejected');
    await h.call({mode:'correct',expectedVersion:2,changes:{header:{documentDate:'2026-12-01'}}},[],undefined,'Use December first for the date.');
    await expect(loadVendorPurchasingProposal(scope,"task",state.fingerprint,h.deps)).rejects.toThrow();
  });
});
describe("purchasing confirmation reconciliation",()=>{
  const merchandise={description:"Merchandise Subtotal",amount:"200.00"};
  const beforeTax={description:"Total Before Tax",amount:"212.00"};
  const fee={description:"Handling Fee",amount:"2.00"};
  const confirmation:Evidence={...source,documentTitle:"Order Confirmation",vendorName:"GRIMCO",invoiceRef:"CONF-42",
    subtotal:"200.00",freight:"10.00",tax:"17.00",total:"229.00",otherCharges:[fee],otherSourceValues:[merchandise,beforeTax],
    lines:[{...source.lines[0]!,quantity:"2.00",unitCost:"100.0000",lineTotal:"200.0000",excerpt:"V-002 Film 2.00 roll 100.0000 200.0000"}]};
  const original=`GRIMCO Order Confirmation CONF-42 2026-11-30 USD
V-002 Film 2.00 roll 100.0000 200.0000
Subtotal 200.00
Merchandise Subtotal 200.00
Freight 10.00
Handling Fee 2.00
Total Before Tax 212.00
Sales Tax 17.00
Total 229.00`;
  const grimco:Catalog={...catalog,vendors:async()=>[{id:"v",name:"GRIMCO"}]};
  const resolve=(patch:Partial<Evidence>,lookup=grimco)=>resolvePurchasingReview("org",{...confirmation,...patch},{target:"draft",materials:{}},lookup);

  it("reconciles two roll lines to 967.94 without treating before-tax as zero tax",async()=>{
    const rows = [["BL-PP541507030","2","238.00","476.00"],["IM2201-54","3","163.98","491.94"]].map(([vendorSku,quantity,unitCost,lineTotal])=>({...confirmation.lines[0]!,vendorSku,quantity,unitCost,lineTotal}));
    const evidence = { lines:rows, subtotal:"967.94", freight:"0.00", total:null, otherCharges:[], otherSourceValues:[{description:"Merchandise Total",amount:"967.94"},{description:"Shipping",amount:"$0.00"},{description:"Total before tax",amount:"967.94"}] };
    const lookup = {...grimco, materials:async (_org:string,_vendor:string,sku:string|null)=>[{...material,id:`roll-${sku}`,vendorSku:sku,purchaseUnit:"roll"}]};
    expect(await resolve({...evidence,tax:null},lookup)).toMatchObject({blockers:[],target:{kind:'draft',data:{taxTotal:'0.00',expectedTaxProvisional:true}}});
    expect((await resolve({...evidence,tax:"0.00"},lookup)).target).toMatchObject({kind:"draft",data:{shippingTotal:"0.00",taxTotal:"0.00",otherCharges:[],lineItems:[{quantityOrdered:"2",unitCost:"238.00"},{quantityOrdered:"3",unitCost:"163.98"}]}});
  });
  it("cannot add a printed subtotal as an allocatable fee even without a grand total",async()=>{
    const result=await resolve({otherCharges:[merchandise],otherSourceValues:[],total:null});
    expect(result.target).toBeNull(); expect(result.blockers.join(" ")).toMatch(/cannot be added as a PO charge/i);
  });

  it("retains repeated nonzero shipping as source evidence and charges it once on an unrelated vendor draft",async()=>{
    const shipping={description:"Shipping",amount:"$10.00"};
    const evidence={...confirmation,vendorName:"Acme",otherSourceValues:[merchandise,beforeTax,shipping],otherCharges:[fee,{description:"Freight",amount:"10.00"}]};
    const h=session(original.replace("GRIMCO","Acme")+"\nShipping $10.00");
    await h.call({mode:"prepare",attachmentId,evidence,target:"draft"},undefined,undefined,"Create a draft PO");
    expect(h.state().source).toEqual(evidence);
    expect((await loadVendorPurchasingProposal(scope,"task",h.state().fingerprint,h.deps)).target).toMatchObject({kind:"draft",data:{shippingTotal:"10.00",otherCharges:[{...fee,allocatable:true}]}});
  });

  it.each([["10.00","10.01"],[null,"0.00"],["unknown","0.00"],["0.00",null],["0.00","unknown"],["10.00","-10.00"],["10.00","10.001"]])("blocks unresolved header freight %s vs source Shipping %s",async(freight,amount)=>{
    for (const key of ["otherSourceValues","otherCharges"]) {
      const facts=await resolve({freight,total:null,otherSourceValues:[],[key]:[{description:"Shipping",amount}]});
      expect(facts.target).toBeNull();expect(facts.blockers.join(" ")).toMatch(/cannot reconcile shipping/i);
    }
  });

  it("does not silently absorb an unidentified shipping-related charge",async()=>{
    const facts=await resolve({otherCharges:[{description:"Shipping and packing estimate",amount:"2.00"}]});
    expect(facts.target).toBeNull(); expect(facts.blockers.join(" ")).toContain("Shipping and packing estimate");
  });

  it("uses the captured UTC date only for a missing date, never to mask an invalid one",async()=>{
    const selections={target:"draft" as const,materials:{},defaultIssueDate:"2026-12-02"};
    const withDate=(documentDate:string|null)=>resolvePurchasingReview("org",{...confirmation,documentDate},selections,grimco);
    expect((await withDate(null)).target).toMatchObject({data:{issueDate:new Date("2026-12-02T00:00:00Z")}});
    expect((await withDate("2026-11-30")).target).toMatchObject({data:{issueDate:new Date("2026-11-30T00:00:00Z")}});
    expect((await withDate("2026-02-31")).target).toBeNull();
  });

  it("keeps the reviewed PO issue date at GO after UTC midnight without filling the printed date",async()=>{
    jest.useFakeTimers().setSystemTime(new Date("2026-12-02T23:59:59Z"));
    try {
      const h=session(original.replace("2026-11-30 ",""),grimco);
      await h.call({mode:"prepare",attachmentId,evidence:{...confirmation,documentDate:null},target:"draft"},undefined,undefined,"Create a draft PO");
      const reviewed=h.state();
      expect(reviewed).toMatchObject({source:{documentDate:null},effective:{documentDate:null},selections:{defaultIssueDate:"2026-12-02"},review:{documentDate:null}});
      jest.setSystemTime(new Date("2026-12-03T00:00:01Z"));
      const proposal=await loadVendorPurchasingProposal(scope,"task",reviewed.fingerprint,h.deps);
      expect(proposal.target).toMatchObject({kind:"draft",data:{issueDate:new Date("2026-12-02T00:00:00Z")}});
      expect(proposal.documentDate).toBeNull();
    } finally { jest.useRealTimers(); }
  });

  it("keeps both printed totals as evidence and prepares only the reconciled native draft proposal",async()=>{
    const h=session(original,grimco);
    const result=await h.call({mode:"prepare",attachmentId,evidence:confirmation,target:"draft"},[attachmentId],undefined,"Prepare a separate new draft purchase order.");
    expect(h.state().blockers).toEqual([]);
    expect(result.presentation?.cards).toEqual([expect.objectContaining({kind:"action_proposal",plan:expect.objectContaining({action:"purchasing.create_draft_from_vendor_document",proposalId:"task",proposalFingerprint:h.state().fingerprint})})]);
    expect(h.state().source).toEqual(confirmation);
    expect(h.state().kind).toBe("order_confirmation");
    const proposal=await loadVendorPurchasingProposal(scope,"task",h.state().fingerprint,h.deps);
    expect(proposal.summary).toMatch(/^Vendor order confirmation\b/i);
    expect(proposal.summary).not.toMatch(/\binvoice\b/i);
    expect(proposal.parameters).toEqual(expect.arrayContaining(confirmation.otherSourceValues!.map(v=>({label:`Additional source value: ${v.description}`,value:v.amount}))));
    expect(proposal.target).toEqual({kind:"draft",data:{vendorId:"v",issueDate:new Date("2026-11-30T00:00:00Z"),
      lineItems:[{materialId:"m",description:"Film",vendorSku:sku,quantityOrdered:"2.00",unitCost:"100.0000"}],
      shippingTotal:"10.00",taxTotal:"17.00",otherCharges:[{...fee,allocatable:true}]}});
    expect(h.deps.saveState).toHaveBeenCalledTimes(1);
    expect(applyVendorDocument).not.toHaveBeenCalled();
  });
  it("does not use the tax word in Total Before Tax as evidence of an actual tax charge",async()=>{
    const h=session(original.replace("\nSales Tax 17.00\nTotal 229.00",""),grimco);
    const result=await h.call({mode:"prepare",attachmentId,evidence:{...confirmation,tax:"212.00",total:null},target:"draft"},[attachmentId],undefined,"Prepare a separate new draft purchase order.");
    expect(result.presentation?.cards[0]?.kind).toBe("missing_information");
    expect(h.state().review).toBeNull();
  });
  it('grounds a single numeric answer in the persisted field and the entire current turn',()=>{
    const tax = {header:{tax:'1000.20'}};
    expect(pendingPurchasingAnswer(tax,'$1,000.2','tax')).toBe('supported');
    expect(pendingPurchasingAnswer({header:{tax:'12.50'}},'They charged $12.50 tax','tax')).toBe('unsupported');
    for (const reply of ["Tax isn't $7.","Don't use $7.","Tax was $7, but that was reversed."]) expect(pendingPurchasingAnswer({header:{tax:'7'}},reply,'tax')).toBe('unsupported');
    expect(pendingPurchasingAnswer(tax,'$1,000.2','currency')).toBe('unsupported');
    expect(pendingPurchasingAnswer(tax,'$1,000.2',undefined)).toBe('unsupported');
    expect(pendingPurchasingAnswer({...tax,target:'draft'},'$1,000.2','tax')).toBe('unsupported');
    for (const text of ['$1,000.21','$10,00.20','+1000.20','1000.200','1000.2%','1000.2 per cent','freight: 1000.20','1000.20?','1000.20 or 70','1000.20; actually 0']) {
      expect(pendingPurchasingAnswer(tax,text,'tax')).toBe('unsupported');
    }
    for (const amount of ['1e3','100000000','0.000','-0.00','1,000','$7']) {
      expect(pendingPurchasingAnswer({header:{tax:amount}},amount,'tax')).toBe('unsupported');
    }
  });
  it('does not convert prose without an amount into a staff tax value',()=>{
    const zero = {header:{tax:'0.00'}};
    for (const text of ['Tax-free','No tax',"We don't pay tax.",'We are tax exempt.','They did not charge us sales tax.', 'The order shipped','GO']) {
      expect(pendingPurchasingAnswer(zero,text,'tax')).toBe('unsupported');
      expect(pendingPurchasingAnswer(zero,text,'currency')).toBe('unsupported');
      expect(pendingPurchasingAnswer({header:{tax:'8.50'}},text,'tax')).toBe('unsupported');
    }
    for (const text of ['Tax-free?','Is this tax free','Maybe tax free','Tax free or taxable','Tax free, but tax is $7','Tax free at 7%','']) {
      expect(pendingPurchasingAnswer(zero,text,'tax')).toBe('unsupported');
    }
  });
  const missingTaxOriginal=original.replace('\nSales Tax 17.00\nTotal 229.00','');
  const missingTaxEvidence={...confirmation,tax:null,total:null};
  it.each([['',null],[' 2 rolls',/quantity/],[' $2.00',/amount/]] as const)('keeps dimensions distinct from unexplained commercial values (%s)',(extra,reason)=>{
    const old=missingTaxEvidence.lines[0]!, excerpt=`V-002 Film 54 in x 150 ft; 1 roll per item; 2.00 roll @ 100.0000 = 200.0000${extra}`;
    const paper=missingTaxOriginal.replace(old.excerpt,excerpt);
    const evidence={...missingTaxEvidence,lines:[{...old,excerpt}]};
    const actual=purchasingAttestationReason(evidence,paper,true);
    if(reason) expect(actual).toMatch(reason); else expect(actual).toBeNull();
  });
  it('does not turn an address, postal code or payment identifier into a commercial discrepancy',()=>{
    const paper=missingTaxOriginal+'\nShip to: 417 Main Street\nRichmond, VA 23220\nCredit card ending in 9876';
    expect(purchasingAttestationReason(missingTaxEvidence,paper,true)).toBeNull();
    expect(purchasingAttestationReason(missingTaxEvidence,paper,false)).toMatch(/complete original/);
  });
  it('does not use the pack size as the ordered quantity',()=>{
    const old=missingTaxEvidence.lines[0]!, excerpt='V-002 Film 2.00 rolls per case @ 100.0000 = 200.0000';
    const paper=missingTaxOriginal.replace(old.excerpt,excerpt);
    const e={...missingTaxEvidence,lines:[{...old,excerpt,unit:'case'}]};
    expect(purchasingAttestationReason(e,paper,true)).toMatch(/ordered quantity/);
  });
  it.each([
    ['Environmental fee 2.00',/additional charge/],['Freight 2.00',/freight/],['Tax 2.00',/tax/],['Total 200.00',/total/],
    ['V-003 Paper 2.00 roll 100.0000 200.0000',/item or quantity/],['Quantity: 2',/item or quantity/],
    ['Handling Fee 2.00',/additional charge/],['Unidentified $2.00',/monetary amount/],
  ] as const)('detects uncaptured commercial occurrences even when their digits are already cited: %s',(extra,expected)=>{
    const paper=missingTaxOriginal+'\n'+extra;
    expect(purchasingAttestationReason(missingTaxEvidence,paper,true)).toMatch(expected);
  });
  it('checks labeled quantities inside the cited row rather than trusting the whole excerpt',()=>{
    const old=missingTaxEvidence.lines[0]!, excerpt=old.excerpt+' Quantity: 3';
    const e={...missingTaxEvidence,lines:[{...old,excerpt}]};
    const paper=missingTaxOriginal.replace(old.excerpt,excerpt);
    expect(purchasingAttestationReason(e,paper,true)).toMatch(/line 1.*printed quantity/iu);
  });
  it('loads a reconciled tracking draft for GO without an explicit tax amount',async()=>{
    const h=session(missingTaxOriginal,grimco);
    await h.call({mode:'prepare',attachmentId,evidence:missingTaxEvidence,target:'draft'},[attachmentId],undefined,'Prepare a draft PO to track this purchase.');
    const state=h.state();
    expect(state).toMatchObject({source:{tax:null},effective:{tax:null},blockers:[]});
    await expect(loadVendorPurchasingProposal(scope,'task',state.fingerprint,h.deps)).resolves.toMatchObject({target:{data:{expectedTaxProvisional:true}}});
    expect(applyVendorDocument).not.toHaveBeenCalled();
  });
  it.each(['Sales Tax 0.00','VAT 12','Card charged 212.00','Total 219.50','Environmental fee 3','Packaging 7','Credit 2.00'])('blocks omitted printed amounts independently of provisional tax: %s',async(extra)=>{
    const h=session(missingTaxOriginal+'\n'+extra,grimco);
    await h.call({mode:'prepare',attachmentId,evidence:missingTaxEvidence,target:'draft'},[attachmentId],undefined,'Prepare a draft PO to track this purchase.');
    expect(h.state().review).toBeNull();expect(h.state().blockers.join(' ')).toMatch(/discrepancy/i);
  });
  it("does not turn a staff pre-tax subtotal into a tax correction",async()=>{
    const h=session(original,grimco);
    await h.call({mode:"prepare",attachmentId,evidence:{...confirmation,tax:null},target:"draft"},[attachmentId],undefined,"Prepare a separate new draft purchase order.");
    const result=await h.call({mode:"correct",expectedVersion:h.state().version,changes:{header:{tax:"212.00"}}},[attachmentId],undefined,"Total before tax 212.00");
    expect(result.status).toBe("rejected");expect(h.state().effective.tax).toBeNull();expect(h.state().review).toBeNull();
  });

  it.each([
    ["merchandise subtotal off by a cent",{otherSourceValues:[{...merchandise,amount:"200.01"},beforeTax]}],
    ["before-tax total omits the fee",{otherSourceValues:[merchandise,{...beforeTax,amount:"210.00"}]}],
    ["before-tax total includes actual tax",{otherSourceValues:[merchandise,{...beforeTax,amount:"229.00"}]}],
    ["conflicting copies of the merchandise subtotal",{otherSourceValues:[merchandise,{...merchandise,amount:"201.00"},beforeTax]}],
    ["grand total omits tax",{total:"212.00"}],
  ] satisfies [string,Partial<Evidence>][])('blocks %s',async(_case,patch)=>{
    const facts=await resolve(patch);
    expect(facts.target).toBeNull();
    expect(facts.blockers.join(" ")).toMatch(/total|reconcil/i);
  });

  it.each(["Discount","Store Credit","Merchandise Subtotal Adjustment","Total Before Tax Estimate","Balance carried forward"])("does not discard or map the source value %s",async description=>{
    const facts=await resolve({otherSourceValues:[merchandise,beforeTax,{description,amount:"200.00"}]});
    expect(facts.target).toBeNull();
    expect(facts.blockers.join(" ")).toContain(description);
  });
  it.each(["Discount","Credit"])("does not map %s to a positive charge even if the arithmetic reconciles",async description=>{
    const facts=await resolve({otherCharges:[{...fee,description}]});
    expect(facts.target).toBeNull();
    expect(facts.blockers.join(" ")).toMatch(/discount|credit/i);
  });
  const zero={tax:"0.00",freight:"0.00",total:"202.00",otherSourceValues:[merchandise,{...beforeTax,amount:"202.00"}]};
  it("preserves explicit zero tax and freight alongside a printed before-tax total",async()=>{
    const facts=await resolve(zero);
    expect(facts.blockers).toEqual([]);
    expect(facts.target).toMatchObject({kind:"draft",data:{taxTotal:"0.00",shippingTotal:"0.00",otherCharges:[{...fee,allocatable:true}]}});
  });
  it("does not infer missing freight as zero from a matching before-tax and grand total",async()=>{
    const facts=await resolve({...zero,freight:null});
    expect(facts.target).toBeNull();
    expect(facts.blockers.join(" ")).toMatch(/freight/i);
  });
  it("still requires an issue date",async()=>{
    const facts=await resolve({documentDate:null});
    expect(facts.target).toBeNull();expect(facts.blockers.join(" ")).toMatch(/date/i);
  });
  it("does not turn a roll into native items or create an unmatched material",async()=>{
    const mismatch=await resolve({},{...grimco,materials:async()=>[{...material,purchaseUnit:"item",conversion:"50"}]});
    expect(mismatch.target).toBeNull();expect(mismatch.blockers.join(" ")).toMatch(/line 1.*unit/i);
    const unmatched=await resolve({},{...grimco,materials:async()=>[]});
    expect(unmatched.target).toBeNull();expect(unmatched.blockers.join(" ")).toMatch(/line 1.*material/i);
  });
  it("reconciles the same printed amounts for an unrelated vendor",async()=>{
    const facts=await resolve({vendorName:"Acme"},catalog);
    expect(facts.blockers).toEqual([]);
    expect(facts.target).toMatchObject({kind:"draft",data:{vendorId:"v",taxTotal:"17.00",shippingTotal:"10.00",otherCharges:[{...fee,allocatable:true}]}});
  });
  it.each([false,true])("withholds a proposal for unmatched material (material setup permission: %s)",async canCreate=>{
    const h=session(original,{...grimco,materials:async()=>[]});
    const permissions=["assistant.internal_staff","assistant.purchasing.attach_vendor_document","assistant.purchasing.create_draft_from_vendor_document"];
    if(canCreate) permissions.push("assistant.materials.create");
    const result=await h.call({mode:"prepare",attachmentId,evidence:confirmation,target:"draft"},[attachmentId],permissions,"Prepare a separate new draft purchase order.");
    expect(result.presentation?.cards).toEqual([expect.objectContaining({kind:"missing_information"})]);
    expect(h.state().review).toBeNull();
    expect(h.state().blockers.join(" ")).toMatch(/line 1.*material/i);
    const card=result.presentation!.cards[0]!;
    if (card.kind !== "missing_information") throw new Error("Expected a blocked material review");
    expect(card.summary).toMatch(/which existing material/i);
    if(canCreate) expect(JSON.stringify(card.details)).toMatch(/material setup options separately/i);
    else expect(JSON.stringify(card)).not.toMatch(/material setup/i);
    expect(applyVendorDocument).not.toHaveBeenCalled();
  });
  it.each(["Merchandise Total","Items Subtotal","Subtotal"])("treats the exact label %s as a merchandise checkpoint, not a fee",async description=>{
    const facts=await resolve({otherSourceValues:[{...merchandise,description},beforeTax]});
    expect(facts.blockers).toEqual([]);
    expect(facts.target).toMatchObject({kind:"draft",data:{otherCharges:[{...fee,allocatable:true}]}});
  });
});
