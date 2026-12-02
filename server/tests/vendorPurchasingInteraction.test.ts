import { purchasingMaterialCandidate, type Catalog, type Evidence } from '../services/assistant/vendorPurchasingPreparation';
import { runPurchasingReview, type PurchasingState } from '../services/assistant/vendorPurchasingBinding';
import { vendorPurchasingInteractionSchema, type VendorPurchasingInteraction } from '@shared/assistantContracts';

const sourceAttachmentId='9fa23487-669d-47b9-8362-d940aba1e731';
const scope={organizationId:'org',userId:'owner',conversationId:'conversation'};
const permissions=['assistant.internal_staff','assistant.purchasing.attach_vendor_document','assistant.purchasing.create_draft_from_vendor_document'];
const original={attachmentId:sourceAttachmentId,fileRecordId:'file',sha256:'a'.repeat(64),mimeType:'image/png',fileName:'test.png'};
const evidence:Evidence={documentTitle:'Shopping cart',vendorName:'Paper',documentDate:null,invoiceRef:null,poNumber:null,currency:'USD',subtotal:'10',freight:'0',tax:'0',otherCharges:[],total:'10',lines:[{vendorSku:'DUP',description:'Paper',unit:'box',quantity:'1',unitCost:'10',lineTotal:'10',excerpt:'1 box Paper DUP 10'}]};
const rows=['a','b','extra'].map(id=>({id,name:`Paper ${id}`,sku:id,vendorSku:'DUP',preferredVendorId:'vendor',purchaseUnit:'box'}));
const catalog:Catalog={vendors:async()=>[{id:'vendor',name:'Paper'}],materials:async(_org,_v,_sku,_desc,choice)=>choice?rows.filter(r=>r.id===choice):rows.slice(0,2),orders:async()=>[]};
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
  const click=(input:VendorPurchasingInteraction)=>runPurchasingReview(options,deps,{mode:'inspect'},{...context,goal:''},{input,choices:async(vendor,line,dismissed)=>rows.filter(r=>!dismissed.includes(r.id) && (input.action==='search' || r.id===input.materialId)).map(r=>purchasingMaterialCandidate(line,r,vendor))});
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
