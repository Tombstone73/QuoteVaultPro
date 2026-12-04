import { createVendorPurchasingBinding, loadVendorPurchasingProposal, runPurchasingReview, type MaterialInteraction, type PurchasingState } from "../services/assistant/vendorPurchasingBinding";
import type { AssistantOperatorTrustedContext } from "../services/assistant/operatorRuntime";
import {createHash} from 'node:crypto';
import {resolvePurchasingReview} from '../services/assistant/vendorPurchasingPreparation';
import {applyVendorDocument} from '../services/purchasing/vendorDocumentService';
jest.mock('../services/purchasing/vendorDocumentService',()=>({applyVendorDocument:jest.fn(()=>{throw Error('Preparation cannot write');})}));
afterEach(()=>expect(applyVendorDocument).not.toHaveBeenCalled());

const scope = { organizationId:"shop", userId:"staff", conversationId:"conversation" };
const attachmentId = "aae77222-be94-4773-a5a8-54e2677e5b4a";
const digest=(v:unknown)=>createHash('sha256').update(JSON.stringify(v,(_k,x)=>x && typeof x==='object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]])) : x)).digest('hex');
const evidence = { documentTitle:"Checkout", vendorName:"Paper Co", invoiceRef:null, currency:"USD", documentDate:null, poNumber:null,
  lines:[{description:"Paper", vendorSku:"V1", quantity:"1", unit:"case", unitCost:"10", lineTotal:"10", excerpt:"V1 Paper 1 case @ 10 = 10"}],
  subtotal:"10", tax:"0", freight:"0", otherCharges:[], total:"10" };

function session() {
  let row:{ id:string; state:PurchasingState } | null = null;
  const original = { attachmentId, fileRecordId:"file", sha256:"1".repeat(64), fileName:"scan.png", mimeType:"image/png" };
  const deps = { readState:async()=>row, saveState:async(_s:unknown,_v:number,state:PurchasingState)=>{ row={id:"review",state}; return row.id; },
    readOriginal:async()=>({original:{...original},text:"",complete:false}), readIdentity:async()=>({original:{...original}}), identity:async()=>({status:"new" as const}),
    catalog:{currency:async()=>"USD",vendors:async()=>[{id:"v",name:"Paper Co"}],materials:async()=>[{id:"m",name:"Paper",sku:"P1",vendorSku:"V1",purchaseUnit:"case",conversion:"100",inventoryUnit:"each"}],orders:async()=>[]} };
  const call = (args:Record<string,unknown>,goal:string,subjects:string[]=[]) => createVendorPurchasingBinding({attachmentIds:[attachmentId]},deps)
    .execute({arguments:{...((args.mode==='extract' || args.mode==='correct') && {staffQuote:goal}),...args},context:{ scope, conversationId:scope.conversationId, goal, task:{missingInformation:subjects},
      permissions:["assistant.internal_staff","assistant.purchasing.attach_vendor_document","assistant.purchasing.create_draft_from_vendor_document"] } as unknown as AssistantOperatorTrustedContext});
  return { original, call, state:()=>row!.state, deps, extract:(tax:string|null="0")=>call({mode:"prepare",attachmentId,evidence:{...evidence,tax},target:"draft"},"Create a new draft PO") };
}

test('reads scoped material candidates without changing the saved review or accepting a selection',async()=>{
  const h=session(); await h.extract(); const before=h.state();
  const read={mode:'read_material_evidence',lineIndex:0,expectedVersion:before.version};
  const lookup=jest.spyOn(h.deps.catalog,'materials');
  const result=await h.call(read,'Compare the material terms');
  expect(result.result?.data).toMatchObject({original:{attachmentId,sha256:h.original.sha256},lineIndex:0,source:evidence.lines[0],vendor:{id:'v'},candidates:[{id:'m',conversion:'100',purchaseUnit:'case'}],selectedMaterial:null,requiresGo:false});
  expect(result.presentation).toBeUndefined();
  expect(lookup).toHaveBeenCalledWith(scope.organizationId,'v','V1','Paper',null);
  lookup.mockClear();
  for(const args of [{...read,materialId:'other'},{...read,expectedVersion:99},{...read,lineIndex:1}]) expect((await h.call(args,'Inspect')).status).toBe('rejected');
  const denied=await runPurchasingReview({attachmentIds:[attachmentId]},h.deps,read,{scope,conversationId:scope.conversationId,goal:'Inspect',permissions:['assistant.internal_staff','assistant.purchasing.attach_vendor_document']});
  expect(denied.status).toBe('permission_denied');
  h.original.sha256='0'.repeat(64);
  expect((await h.call(read,'Inspect')).status).toBe('rejected');
  expect(lookup).not.toHaveBeenCalled(); expect(h.state()).toBe(before);
});

test("answers only the one current verification question, never GO or combined approval",async()=>{
  const h=session(); const prompt=(await h.extract()).pendingQuestion!;
  expect(prompt.question).toMatch(/compare|comparing/i);
  for (const [reply, subjects] of [ ["yes",[]], ["yes",["vendor_purchasing.review"]], ["yes",[prompt.subject,"other"]],
    ["GO",[prompt.subject]], ["Yes, create the PO",[prompt.subject]], ["Yes, but the quantity is wrong",[prompt.subject]], ["Does it match?",[prompt.subject]] ] as const) {
    await h.call({mode:"resume_review"},reply,[...subjects]); expect(h.state().visualVerification).toBeNull(); expect(h.state().review).toBeNull();
  }
  const result=await h.call({mode:"resume_review"},"Yes, everything matches the original.",[prompt.subject]);
  expect(result.presentation?.cards[0]?.kind).toBe("action_proposal");
  const pinned=h.state().selections.defaultIssueDate!;
  expect(pinned).toMatch(/^\d{4}-\d{2}-\d{2}$/); expect(h.state().review?.documentDate).toBeNull();
  expect(await loadVendorPurchasingProposal(scope,"review",h.state().fingerprint,h.deps)).toMatchObject({target:{data:{issueDate:new Date(`${pinned}T00:00:00Z`)}}});
  const corrected=await h.call({mode:"correct",expectedVersion:h.state().version,changes:{header:{documentDate:"2026-01-01"}}},"2026-01-01",[prompt.subject]);
  expect(h.state().visualVerification).toBeNull(); expect(corrected.pendingQuestion!.subject).not.toBe(prompt.subject);
  await h.call({mode:"resume_review"},"yes",[prompt.subject]); expect(h.state().review).toBeNull();
  await h.call({mode:"resume_review"},"yes",[corrected.pendingQuestion!.subject]); expect(h.state().review?.documentDate).toBe("2026-01-01");
});

test('legacy selections and GO are unavailable until explicit same-version reprepare from original bytes', async()=>{
  const h=session(), prompt=(await h.extract()).pendingQuestion!;
  await h.call({mode:'resume_review'},'yes',[prompt.subject]);
  const {selectionContract:_,fingerprint:__,...snapshot}=h.state();
  const legacy={...snapshot,fingerprint:digest({scope,...snapshot})}; await h.deps.saveState(scope,legacy.version,legacy);
  await expect(loadVendorPurchasingProposal(scope,'review',legacy.fingerprint,h.deps)).rejects.toThrow(/legacy/i);
  expect((await h.call({mode:'resume_review'},'continue')).status).toBe('rejected');
  const refresh={mode:'prepare',attachmentId,evidence,target:'draft',reprepareVersion:legacy.version};
  expect((await h.call({...refresh,reprepareVersion:legacy.version-1},'reprepare')).status).toBe('rejected');
  const result=await h.call(refresh,'reprepare'); expect(result.status).toBe('succeeded');
  expect(h.state()).toMatchObject({version:legacy.version+1,selectionContract:4,review:null,visualVerification:null});
  expect(h.state().fingerprint).not.toBe(legacy.fingerprint);
});

test("a tax question cannot be answered with an attestation; replacement bytes invalidate a fresh prompt",async()=>{
  const h=session(); const tax=(await h.extract(null)).pendingQuestion!;
  expect(tax.question).toMatch(/how much tax/i);
  await h.call({mode:"resume_review"},"I verified the complete vendor document transcription",[tax.subject]);
  expect(h.state().visualVerification).toBeNull();
  const answer={mode:"correct",expectedVersion:h.state().version,changes:{header:{tax:"0"}}};
  const before=h.state();
  for (const subjects of [[],['vendor_purchasing.review'],[tax.subject,'another question'],[`${tax.subject}:stale`]]) {
    expect((await h.call(answer,'0',subjects)).status).toBe('rejected');
    expect(h.state()).toBe(before);
  }
  expect((await h.call(answer,"no tax",[tax.subject])).status).toBe('rejected');
  expect(h.state()).toMatchObject({effective:{tax:null},review:null});
  const prompt=(await h.call(answer,"0",[tax.subject])).pendingQuestion!;
  expect(h.state()).toMatchObject({source:{tax:null},effective:{tax:'0'},staffTaxAnswer:{basis:'numeric',utterance:'0'}});
  h.original.sha256="2".repeat(64);
  expect((await h.call({mode:"resume_review"},"yes",[prompt.subject])).status).toBe("rejected");
  expect(h.state().visualVerification).toBeNull();
});

test("a source repair requires the same review version, original bytes, access and complete coverage", async () => {
  const h=session();
  const quote='Total before tax $10.00';
  const text=`Checkout Paper Co USD\n${evidence.lines[0]!.excerpt}\nSubtotal 10\nfreight 0\ntax 0\n${quote}`;
  let complete=true;
  h.deps.readOriginal=async()=>({original:{...h.original},text,complete});
  await h.call({mode:'prepare',attachmentId,target:'draft',evidence:{...evidence,total:null}},'Create a new draft PO');
  const before=h.state(); expect(before.review).toBeNull();
  const revision={mode:'revise_evidence',attachmentId,expectedVersion:before.version,additions:[{description:'Total before tax',amount:'10.00',quote,offset:0}]};
  const apply=(input=revision)=>h.call(input,'Continue the review');
  expect((await apply({...revision,expectedVersion:before.version+1})).status).toBe('rejected');
  expect((await apply({...revision,attachmentId:'00000000-0000-4000-8000-000000000123'})).status).toBe('rejected');
  const denied=await runPurchasingReview({attachmentIds:[attachmentId]},h.deps,revision,{scope,conversationId:scope.conversationId,goal:'Continue',permissions:[]});
  expect(denied.status).toBe('permission_denied');
  complete=false; expect((await apply()).status).toBe('rejected'); complete=true;
  const sha=h.original.sha256; h.original.sha256='2'.repeat(64); expect((await apply()).status).toBe('rejected'); h.original.sha256=sha;
  expect(h.state()).toBe(before);
  const bad=await apply({...revision,additions:[{...revision.additions[0]!,quote:'Total before tax $11.00'}]});
  expect(bad).toMatchObject({status:'rejected',failureCategory:'business_validation',failureCode:expect.any(String),warning:expect.stringContaining('additions.0.')});
  expect(h.state()).toBe(before);
  expect((await apply()).status).toBe('succeeded');
  expect(h.state().sourceRevisions?.[0]?.additions[0]).toMatchObject({quote,offset:text.indexOf(quote)});
  expect(h.state().version).toBe(before.version+1);
  expect((await apply()).status).toBe('rejected'); expect(h.state().version).toBe(before.version+1);
});

test.each([true,false])('a signed legacy tax-first question can continue directly to propose (valid references: %s)',async valid=>{
  const h=session();
  const line={...evidence.lines[0]!,unit:'item',description:'Film 54 in x 150 ft',excerpt:'V1 Film 54 in x 150 ft 1 item @ 10 = 10'};
  const source={...evidence,tax:null,lines:[line]};
  const text=`Checkout Paper Co USD\n${line.excerpt}\nSubtotal 10 freight 0 total 10`;
  const material={id:'m',name:'Film',sku:'V1',vendorSku:'V1',preferredVendorId:'v',materialForm:'roll',width:'54',rollLengthFt:'150',purchaseUnit:'roll',conversion:'150',inventoryUnit:'linear_foot'};
  h.deps.catalog.materials=async()=>[material];
  h.deps.readOriginal=async()=>({original:h.original,text,complete:true});
  const call=(args:Record<string,unknown>,goal:string,subjects:string[]=[])=>h.call(args,goal,subjects);
  const extracted=await call({mode:'prepare',attachmentId,evidence:source,target:'draft'},'Create a new draft PO');
  expect(extracted.result?.data).toMatchObject({catalogLines:[{lineIndex:0,candidates:[material]}],version:1});
  expect(extracted.pendingQuestion).toBeUndefined();
  // Older releases could show tax first, with no per-field subject or catalog fingerprint.
  const state=h.state(), facts=await resolvePurchasingReview(scope.organizationId,source,state.selections,h.deps.catalog,attachmentId,'USD',false,text);
  const {fingerprint:_,unitPrompt:_prompt,...old}=state;
  const snapshot={...old,blockers:[facts.blockers.find(b=>b.startsWith('Confirm tax'))!],fieldPrompt:{field:'tax' as const,materialIds:['m'],factsFingerprint:digest([facts.vendor,facts.matches,facts.reviewedMaterials,facts.currency])}};
  await h.deps.saveState(scope,1,{...snapshot,fingerprint:digest({scope,...snapshot})});
  const correct={mode:'correct',expectedVersion:1,changes:{header:{tax:'0.00'}}};
  const answer=(args:Record<string,unknown>=correct,subjects=[`vendor_purchasing.tax:1:${h.state().fingerprint}`])=>call(args,'0.00',subjects);
  expect((await answer({...correct,expectedVersion:2})).status).toBe('rejected');
  expect((await answer(correct,['wrong'])).status).toBe('rejected');
  material.conversion='140';expect((await answer()).status).toBe('rejected');material.conversion='150';
  const corrected=await answer();
  expect(corrected.pendingQuestion).toBeUndefined();
  expect(corrected.result?.data).toMatchObject({version:2,requiresGo:false,catalogLines:[{lineIndex:0,candidates:[material]}]});
  expect(h.state()).toMatchObject({source,effective:{tax:'0.00'},review:null,staffTaxAnswer:{questionVersion:1,utterance:'0.00',amount:'0.00'}});
  const proposed=await call({mode:'propose',expectedVersion:2,proposals:[{lineIndex:0,sourceAttachmentId:attachmentId,materialId:'m',purchaseUnit:'roll',quantity:'1',unitCost:'10',references:[{quote:'V1 Film 54 in x 150 ft'},{quote:valid?'1 item @ 10 = 10':'invented source'}]}]},'0.00');
  expect(proposed.presentation?.cards[0]?.kind).toBe(valid?'action_proposal':'missing_information');
  if (valid) expect(h.state().review?.target).toMatchObject({kind:'draft',data:{taxTotal:'0.00',lineItems:[{quantityOrdered:'1',unitCost:'10',materialId:'m'}]}});
  else expect(proposed.pendingQuestion?.question).toMatch(/Does one supplier item/);
  expect((await answer()).status).toBe('rejected');
});

test('recovery offers native investigation before the unit card; scoped Yes and tax form do not attest the document',async()=>{
  const h=session();
  const line={...evidence.lines[0]!,unit:'item',description:'Film 54 in x 150 ft',excerpt:'V1 Film 54 in x 150 ft 1 item @ 10 = 10'};
  const source={...evidence,tax:null,lines:[line]};
  const text=`Checkout Paper Co USD\n${line.excerpt}\nSubtotal 10 freight 0 total 10\nCard ending 9012`;
  h.deps.readOriginal=jest.fn(async()=>({original:h.original,text,complete:true}));
  h.deps.catalog.materials=async()=>[{id:'m',name:'Film',sku:'V1',vendorSku:'V1',preferredVendorId:'v',materialForm:'roll',width:'54',rollLengthFt:'150',purchaseUnit:'roll',conversion:'150',inventoryUnit:'linear_foot'}];
  await h.call({mode:'prepare',attachmentId,evidence:source,target:'draft'},'Create a new draft PO');
  const {fingerprint:_,...old}=h.state();
  const legacy={...old,sourceChecks:{printedCurrency:'USD',provisionalTaxEligible:false,verbatim:true,discount:false,needsAttestation:true}};
  await h.deps.saveState(scope,1,{...legacy,fingerprint:digest({scope,...legacy})});
  const binding=createVendorPurchasingBinding({attachmentIds:[]},h.deps);
  const context={scope,conversationId:scope.conversationId,goal:'Yes',permissions:['assistant.internal_staff','assistant.purchasing.attach_vendor_document','assistant.purchasing.create_draft_from_vendor_document']} as unknown as AssistantOperatorTrustedContext;
  const inspect=()=>binding.execute({arguments:{mode:'resume_review'},context});
  const recovered=await inspect();
  expect(recovered.pendingQuestion).toBeUndefined();
  expect(recovered.result?.data).toMatchObject({catalogLines:[{lineIndex:0}],version:2});
  expect(h.state().sourceChecks).toMatchObject({version:2,complete:true,reason:null});
  expect((await inspect()).pendingQuestion?.question).toMatch(/Does one supplier item/);
  const click=(input:MaterialInteraction['input'])=>runPurchasingReview({attachmentIds:[attachmentId]},h.deps,{mode:'resume_review'},context,{input,choices:async()=>[]});
  const yes={action:'unit' as const,decision:'yes' as const,reviewId:'review',expectedVersion:2,sourceAttachmentId:attachmentId,lineIndex:0,materialId:'m'};
  expect((await click({...yes,expectedVersion:1})).status).toBe('rejected');
  expect((await click(yes)).pendingQuestion?.question).toMatch(/how much tax/i);
  expect((await click({action:'tax',reviewId:'review',expectedVersion:3,sourceAttachmentId:attachmentId,amount:'0.00'})).presentation?.cards[0]?.kind).toBe('action_proposal');
  expect(h.state()).toMatchObject({source:{tax:null},effective:{tax:'0.00'},visualVerification:null,review:{target:{kind:'draft'}}});
});

test('a printed contradictory tax cannot be cleared by answering Yes',async()=>{
  const h=session();
  h.deps.readOriginal=async()=>({original:h.original,complete:true,text:`Checkout Paper Co USD\n${evidence.lines[0]!.excerpt}\nSubtotal 10 tax 7 freight 0 total 10`});
  const question=(await h.extract()).pendingQuestion!;
  expect(question.question).toMatch(/printed tax/i);
  await h.call({mode:'resume_review'},'yes',[question.subject]);
  expect(h.state().review).toBeNull();
});

test.each(['partial proposal','invalid citation','unit Yes'] as const)('%s leaves a source-backed investigation available for the other line',async(path)=>{
  const h=session();
  const lines=['Blue','Red'].map((color,i)=>({vendorSku:`V${i+1}`,description:`${color} film 54 in x 150 ft`,quantity:'1',unit:'item',unitCost:'10',lineTotal:'10',excerpt:`V${i+1} ${color} film 54 in x 150 ft 1 item @ 10 = 10`}));
  const source={...evidence,subtotal:'20',total:'20',lines};
  const text=`Checkout Paper Co USD\n${lines.map(l=>l.excerpt).join('\n')}\nSubtotal 20 tax 0 freight 0 total 20`;
  const deps={...h.deps,readOriginal:async()=>({original:h.original,text,complete:true}),catalog:{...h.deps.catalog,materials:async(_o:string,_v:string,sku:string|null)=>[{id:`m-${sku}`,name:'Film',sku,vendorSku:sku,preferredVendorId:'v',materialForm:'roll',width:'54',rollLengthFt:'150',purchaseUnit:'roll',conversion:'150',inventoryUnit:'linear_foot'}]}};
  const context={scope,conversationId:scope.conversationId,goal:'Create a new draft PO',permissions:['assistant.internal_staff','assistant.purchasing.attach_vendor_document','assistant.purchasing.create_draft_from_vendor_document']} as unknown as AssistantOperatorTrustedContext;
  const binding=createVendorPurchasingBinding({attachmentIds:[attachmentId]},deps);
  const call=(args:Record<string,unknown>)=>binding.execute({arguments:args,context});
  const propose=(i:number,valid=true)=>call({mode:'propose',expectedVersion:h.state().version,proposals:[{lineIndex:i,sourceAttachmentId:attachmentId,materialId:`m-V${i+1}`,purchaseUnit:'roll',quantity:'1',unitCost:'10',references:[{quote:`V${i+1} ${lines[i]!.description}`},{quote:valid?'1 item @ 10 = 10':'fabricated'}]}]});
  const extracted=await call({mode:'prepare',target:'draft',staffQuote:context.goal,attachmentId,evidence:source});
  expect(extracted.result?.data).toMatchObject({catalogLines:[{lineIndex:0},{lineIndex:1}]});
  if(path==='unit Yes') {
    expect((await call({mode:'resume_review'})).pendingQuestion?.question).toMatch(/Line 1:/);
    const clicked=await runPurchasingReview({attachmentIds:[attachmentId]},deps,{mode:'resume_review'},context,{input:{action:'unit',decision:'yes',reviewId:'review',sourceAttachmentId:attachmentId,expectedVersion:1,lineIndex:0,materialId:'m-V1'},choices:async()=>[]});
    expect(clicked.pendingQuestion).toBeUndefined();
    expect(clicked.presentation?.cards).toMatchObject([{kind:'missing_information',summary:expect.stringMatching(/continue preparing this draft/i),details:{continuePreparation:true,reviewId:'review',expectedVersion:2,sourceAttachmentId:attachmentId}}]);
    const card=clicked.presentation!.cards[0]!;
    if(card.kind!=='missing_information') throw new Error('Expected a continuation card');
    expect(card.details).not.toHaveProperty('unitDecision');
    expect(card.details).not.toHaveProperty('question');
    expect(h.state().review).toBeNull();
    expect((await call({mode:'resume_review'})).result?.data).toMatchObject({catalogLines:[{lineIndex:1}]});
  } else {
    const partial=await propose(0,path==='partial proposal');
    expect(partial.pendingQuestion).toBeUndefined();
    expect(partial.result?.data).toMatchObject({catalogLines:[{lineIndex:1}]});
  }
  const next=await propose(1);
  if(path==='invalid citation') {
    expect(next.pendingQuestion?.question).toMatch(/Line 1:/);
    expect(h.state().semanticUnitEvidence?.map(e=>e.lineIndex)).toEqual([1]);
  } else {
    expect(next.presentation?.cards[0]?.kind).toBe('action_proposal');
    expect(h.state().semanticUnitEvidence?.map(e=>e.lineIndex)).toEqual(path==='unit Yes'?[1]:[0,1]);
  }
});
