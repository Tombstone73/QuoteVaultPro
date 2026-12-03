import { purchasingMaterialCandidate, type Catalog, type Evidence } from '../services/assistant/vendorPurchasingPreparation';
import { runPurchasingReview, type PurchasingState } from '../services/assistant/vendorPurchasingBinding';
import { purchasingFieldDecisionSchema, purchasingUnitDecisionSchema, vendorPurchasingInteractionSchema, type VendorPurchasingInteraction } from '@shared/assistantContracts';

const sourceAttachmentId='9fa23487-669d-47b9-8362-d940aba1e731';
const scope={organizationId:'org',userId:'owner',conversationId:'conversation'};
const permissions=['assistant.internal_staff','assistant.purchasing.attach_vendor_document','assistant.purchasing.create_draft_from_vendor_document'];
const original={attachmentId:sourceAttachmentId,fileRecordId:'file',sha256:'a'.repeat(64),mimeType:'image/png',fileName:'test.png'};
const evidence:Evidence={documentTitle:'Shopping cart',vendorName:'Paper',documentDate:null,invoiceRef:null,poNumber:null,currency:'USD',subtotal:'10',freight:'0',tax:'0',otherCharges:[],total:'10',lines:[{vendorSku:'DUP',description:'Paper',unit:'case',quantity:'1',unitCost:'10',lineTotal:'10',excerpt:'1 case Paper DUP 10'}]};
const rows=['a','b','extra'].map(id=>({id,name:`Paper ${id}`,sku:id,vendorSku:'DUP',preferredVendorId:'vendor',type:'sheet',materialForm:'sheet',purchaseUnit:'case',inventoryUnit:'sheet',conversion:'500'}));
const catalog:Catalog={vendors:async()=>[{id:'vendor',name:'Paper'}],materials:async(_org,_v,_sku,_desc,choice)=>choice?rows.filter(r=>r.id===choice):rows.slice(0,2),orders:async()=>[]};
describe('versioned unit decision',()=>{
  function displayed(result:Awaited<ReturnType<typeof runPurchasingReview>>) {
    const card=result.presentation?.cards[0];
    return purchasingUnitDecisionSchema.parse(card?.kind==='missing_information' && card.details?.unitDecision);
  }
  const line={...evidence.lines[0]!,unit:'each',description:'Film',excerpt:'54 inches x 150 feet Film DUP 1 each @ 10'};
  const document={...evidence,lines:[line]};
  async function setup(source=document) {
    let saved:{id:string,state:PurchasingState}|null=null;
    const row={...rows[0]!,name:'Film',type:'roll',materialForm:'roll',inventoryUnit:'each',purchaseUnit:'roll',width:'54',rollLengthFt:'150',conversion:'1',minimum:'1'};
    const laminate={...row,id:'laminate',name:'Laminate',sku:'LAM',vendorSku:'LAM-54',inventoryUnit:'linear_foot',conversion:'150'};
    const deps={catalog:{...catalog,materials:async(_org:string,_vendor:string,sku:string|null)=>[row,laminate].filter(m=>m.vendorSku===sku)},readOriginal:async()=>({original,text:'',complete:false}),readIdentity:async()=>({original}),identity:async()=>({status:'new' as const}),readState:async()=>saved,
      saveState:async(_s:unknown,_previous:number,state:PurchasingState)=>{saved={id:'review',state};return 'review';}};
    const options={attachmentIds:[sourceAttachmentId]},context={scope,conversationId:scope.conversationId,permissions,goal:'Create a new draft PO'};
    const result=await runPurchasingReview(options,deps,{mode:'extract',evidence:source,target:'draft',attachmentId:sourceAttachmentId},context);
    const unit=displayed(result);
    const state=()=>saved!.state;
    const input={action:'unit' as const,reviewId:unit.reviewId,expectedVersion:unit.expectedVersion,sourceAttachmentId,lineIndex:0,materialId:row.id};
    const click=(input:VendorPurchasingInteraction)=>runPurchasingReview(options,deps,{mode:'inspect'},{...context,goal:''},{input,choices:async()=>{throw Error('Not a material search');}});
    const attest=(subject:string)=>runPurchasingReview(options,deps,{mode:'inspect'},{...context,goal:'It matches the original.',task:{id:'review',domain:'purchasing',canonicalProductIntentProposalId:null,entityReferences:[],missingInformation:[subject]}});
    return {row,input,click,state,unit,attest};
  }
  test('confirms film and laminate independently before offering one unchanged draft',async()=>{
    const source={...document,subtotal:'967.94',total:'967.94',lines:[
      {...line,quantity:'2',unitCost:'238.00',lineTotal:'476.00',excerpt:'DUP Film 54 in x 150 ft; 2 each @ 238.00 = 476.00'},
      {...line,vendorSku:'LAM-54',description:'Laminate',quantity:'3',unitCost:'163.98',lineTotal:'491.94',excerpt:'LAM-54 Laminate 54 in x 150 ft; 3 each @ 163.98 = 491.94'},
    ]};
    const {unit,input,click,state,attest}=await setup(source);
    expect(unit).toMatchObject({lineIndex:0,materialId:'a',canConfirm:true});
    const first={...input,decision:'yes' as const};
    const next=await click(first);
    const second=displayed(next);
    expect(second).toMatchObject({lineIndex:1,materialId:'laminate',canConfirm:true});
    expect(state().review).toBeNull();
    expect((await click(first)).status).toBe('rejected');
    const last=await click({...first,lineIndex:second.lineIndex,materialId:second.materialId,expectedVersion:second.expectedVersion});
    expect(last.pendingQuestion?.question).toMatch(/transcription/i);
    expect(state().review).toBeNull();
    expect((await attest(last.pendingQuestion!.subject)).presentation?.cards).toEqual([expect.objectContaining({kind:'action_proposal'})]);
    expect(state()).toMatchObject({source,effective:source,review:{target:{kind:'draft',data:{lineItems:[
      {materialId:'a',quantityOrdered:'2',unitCost:'238.00'},{materialId:'laminate',quantityOrdered:'3',unitCost:'163.98'},
    ]}}}});
  });
  test('confirmation binds only the displayed line, material, source and native facts',async()=>{
    const {input,row,click,state,unit}=await setup();
    expect(unit).toMatchObject({canConfirm:true,stage:'question'});
    const yes={...input,decision:'yes' as const};
    for(const change of [{lineIndex:1},{materialId:'b'},{expectedVersion:99},{sourceAttachmentId:'b'}]) expect((await click({...yes,...change})).status).toBe('rejected');
    row.conversion='2'; expect((await click(yes)).status).toBe('rejected'); row.conversion='1';
    const answer=await click(yes);
    expect(answer.pendingQuestion?.question).toMatch(/transcription/i);
    expect(state().source).toEqual(document); expect(state().effective).toEqual(document); expect(state().review).toBeNull();
    expect((await click(yes)).status).toBe('rejected');
    expect(vendorPurchasingInteractionSchema.safeParse({...yes,purchaseUnit:'roll'}).success).toBe(false);
  });
  test.each(['correct','no'] as const)('%s hands off to native Material; resume uses the current row, not client edits',async decision=>{
    const {input,row,click,state}=await setup();
    const handoff=await click({...input,decision});
    expect(displayed(handoff)).toMatchObject({stage:'correction',materialId:row.id});
    expect(state().review).toBeNull(); expect(row.purchaseUnit).toBe('roll');
    expect((await click({...input,expectedVersion:state().version,decision:'yes'})).status).toBe('rejected');
    row.inventoryUnit='linear_foot'; row.conversion='150'; // An independent native Material save.
    const refreshed=await click({...input,expectedVersion:state().version,decision:'resume'});
    expect(displayed(refreshed)).toMatchObject({stage:'question',canConfirm:true});
    expect(refreshed.pendingQuestion?.question).toMatch(/150 linear_foot/);
    expect(refreshed.presentation?.cards[0]).toHaveProperty('summary',expect.stringMatching(/Reloaded the saved Material terms for line 1/));
    expect(state().effective).toEqual(document); expect(state().review).toBeNull();
  });
  test.each(['0','1.25'])('answers only the next field and preserves prior facts for tax %s',async amount=>{
    const source={...document,currency:null,tax:null,total:amount==='0'?'10':'11.25'};
    const {input,click,state,row}=await setup(source);
    const card=(r:Awaited<ReturnType<typeof click>>)=>r.presentation?.cards[0];
    const first=card(await click({...input,decision:'yes'}));
    expect(first).toHaveProperty('summary',expect.stringMatching(/Confirmed the purchase unit.*US dollars/));
    const identity={reviewId:'review',sourceAttachmentId,expectedVersion:state().version};
    expect(purchasingFieldDecisionSchema.parse(first?.kind==='missing_information' && first.details?.fieldDecision)).toMatchObject({...identity,field:'currency'});
    const choices=structuredClone(state().selections);
    const yes={...identity,action:'currency' as const,decision:'yes' as const};
    expect((await click({...identity,action:'tax',amount})).status).toBe('rejected');
    row.minimum='2'; expect((await click(yes)).status).toBe('rejected'); row.minimum='1';
    const tax=card(await click(yes));
    expect(tax).toHaveProperty('summary',expect.stringMatching(/Currency confirmed as USD.*tax/));
    expect(tax).toHaveProperty('details.fieldDecision.field','tax');
    expect((await click(yes)).status).toBe('rejected');
    const answer={...identity,expectedVersion:state().version,action:'tax' as const,amount};
    for(const invalid of ['', '-1','1e1','1.234','100000000','no tax',0]) expect(vendorPurchasingInteractionSchema.safeParse({...answer,amount:invalid}).success).toBe(false);
    expect((await click({...answer,amount:'1.234'})).status).toBe('rejected');
    const next=await click(answer);
    expect(next.pendingQuestion?.question).toMatch(/transcription/);
    expect(card(next)).toHaveProperty('summary',expect.stringContaining(`Tax recorded as ${amount} USD.`));
    expect(state()).toMatchObject({source,effective:{...source,currency:'USD',tax:amount},selections:choices,original,review:null});
    expect((await click(answer)).status).toBe('rejected');
  });
  test('not USD blocks the draft without changing currency or offering tax',async()=>{
    const source={...document,currency:null,tax:null};
    const {input,click,state}=await setup(source);
    await click({...input,decision:'yes'});
    const answer={action:'currency' as const,decision:'no' as const,reviewId:'review',sourceAttachmentId,expectedVersion:state().version};
    const result=await click(answer);
    expect(result.presentation?.cards[0]).toHaveProperty('summary',expect.stringMatching(/not in USD.*No amounts were converted.*existing PO/));
    expect(result.presentation?.cards[0]).not.toHaveProperty('details.fieldDecision');
    expect(state()).toMatchObject({source,effective:source,nonUsd:true,review:null});
    expect((await click({...answer,expectedVersion:state().version,decision:'yes'})).status).toBe('rejected');
  });
});
test('an unresolved PO target takes precedence over a later ambiguous material', async () => {
  let saved: PurchasingState | undefined;
  const result = await runPurchasingReview({attachmentIds:[sourceAttachmentId]}, {
    catalog, readOriginal:async()=>({original,text:'',complete:false}), identity:async()=>({status:'new' as const}), readState:async()=>null,
    saveState:async(_scope,_version,state)=>{ saved=state; return 'review'; },
  }, {mode:'extract',attachmentId:sourceAttachmentId,evidence:{...evidence,documentTitle:'Invoice',invoiceRef:'F1'}}, {scope,conversationId:scope.conversationId,permissions,goal:'Review my invoice'});
  expect(result.pendingQuestion?.question).toMatch(/existing PO/i);
  expect(result.presentation?.cards[0]).not.toHaveProperty('details.materialSelection');
  expect(saved?.materialChoices?.[0]?.candidates).toHaveLength(2);
});
test('typed actions only amend a fresh displayed choice; dismissal, search and replay respect the stored revision',async()=>{
  let saved:{id:string,state:PurchasingState}|null=null;
  const state=():PurchasingState=>saved!.state;
  const deps={catalog,readOriginal:async()=>({original,text:'',complete:false}),readIdentity:async()=>({original}),identity:async()=>({status:'new' as const}),readState:async()=>saved,
    saveState:async(_s:unknown,previous:number,state:PurchasingState)=>{expect(previous).toBe(saved?.state.version??0); saved={id:'review',state}; return saved.id;}};
  const options={attachmentIds:[sourceAttachmentId]}, context={scope,conversationId:scope.conversationId,permissions,goal:'Create a new draft PO'};
  await runPurchasingReview(options,deps,{mode:'extract',evidence,target:'draft',attachmentId:sourceAttachmentId},context);
  const identity={reviewId:'review',sourceAttachmentId,lineIndex:0};
  const click=(input:VendorPurchasingInteraction)=>runPurchasingReview(options,deps,{mode:'inspect'},{...context,goal:''},{input,choices:async(vendor,line,dismissed)=>rows.filter(r=>!dismissed.includes(r.id) && (input.action==='search' || ('materialId' in input && r.id===input.materialId))).map(r=>purchasingMaterialCandidate(line,r,vendor))});
  const initial=state().version;
  expect((await click({...identity,expectedVersion:initial,action:'select',materialId:'extra'})).status).toBe('rejected');
  expect((await click({...identity,expectedVersion:initial,action:'dismiss',materialId:'a'})).status).toBe('succeeded');
  expect(state().selections).toMatchObject({dismissedMaterials:{0:['a']},materials:{}}); expect(state().materialChoices?.[0]?.candidates.map(c=>c.materialId)).toEqual(['b']);
  expect((await click({...identity,expectedVersion:initial,action:'select',materialId:'b'})).status).toBe('rejected');
  expect((await click({...identity,expectedVersion:state().version,action:'search',query:'paper'})).status).toBe('succeeded');
  expect(state().materialChoices?.[0]?.candidates.map(c=>c.materialId)).toEqual(['b','extra']);
  const select={...identity,expectedVersion:state().version,action:'select' as const,materialId:'extra'};
  const updated=await click(select); expect(updated.status).toBe('succeeded'); expect(state().selections.materials).toEqual({0:'extra'});
  expect(updated.pendingQuestion?.question).toMatch(/transcription/i); expect(state().review).toBeNull(); expect(state().source).toEqual(evidence);
  expect((await click(select)).status).toBe('rejected'); expect(state().version).toBe(select.expectedVersion+1);
  expect(vendorPurchasingInteractionSchema.safeParse({...select,action:'GO'}).success).toBe(false);
  expect(vendorPurchasingInteractionSchema.safeParse({...select,organizationId:'other'}).success).toBe(false);
});
