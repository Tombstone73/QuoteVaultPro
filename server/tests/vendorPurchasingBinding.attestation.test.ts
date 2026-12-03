import { createVendorPurchasingBinding, loadVendorPurchasingProposal, type PurchasingState } from "../services/assistant/vendorPurchasingBinding";
import type { AssistantOperatorTrustedContext } from "../services/assistant/operatorRuntime";
import {createHash} from 'node:crypto';
import {resolvePurchasingReview} from '../services/assistant/vendorPurchasingPreparation';
import {applyVendorDocument} from '../services/purchasing/vendorDocumentService';
jest.mock('../services/purchasing/vendorDocumentService',()=>({applyVendorDocument:jest.fn(()=>{throw Error('Preparation cannot write');})}));
afterEach(()=>expect(applyVendorDocument).not.toHaveBeenCalled());

const scope = { organizationId:"shop", userId:"staff", conversationId:"conversation" };
const attachmentId = "aae77222-be94-4773-a5a8-54e2677e5b4a";
const evidence = { documentTitle:"Checkout", vendorName:"Paper Co", invoiceRef:null, currency:"USD", documentDate:null, poNumber:null,
  lines:[{description:"Paper", vendorSku:"V1", quantity:"1", unit:"case", unitCost:"10", lineTotal:"10", excerpt:"V1 Paper 1 case 10"}],
  subtotal:"10", tax:"0", freight:"0", otherCharges:[], total:"10" };

function session() {
  let row:{ id:string; state:PurchasingState } | null = null;
  const original = { attachmentId, fileRecordId:"file", sha256:"1".repeat(64), fileName:"scan.png", mimeType:"image/png" };
  const deps = { readState:async()=>row, saveState:async(_s:unknown,_v:number,state:PurchasingState)=>{ row={id:"review",state}; return row.id; },
    readOriginal:async()=>({original:{...original},text:"",complete:false}), readIdentity:async()=>({original:{...original}}), identity:async()=>({status:"new" as const}),
    catalog:{currency:async()=>"USD",vendors:async()=>[{id:"v",name:"Paper Co"}],materials:async()=>[{id:"m",name:"Paper",sku:"P1",vendorSku:"V1",purchaseUnit:"case",conversion:"100",inventoryUnit:"each"}],orders:async()=>[]} };
  const call = (args:Record<string,unknown>,goal:string,subjects:string[]=[]) => createVendorPurchasingBinding({attachmentIds:[attachmentId]},deps)
    .execute({arguments:args,context:{ scope, conversationId:scope.conversationId, goal, task:{missingInformation:subjects},
      permissions:["assistant.internal_staff","assistant.purchasing.attach_vendor_document","assistant.purchasing.create_draft_from_vendor_document"] } as unknown as AssistantOperatorTrustedContext});
  return { original, call, state:()=>row!.state, deps, extract:(tax:string|null="0")=>call({mode:"extract",attachmentId,evidence:{...evidence,tax},target:"draft"},"Create a new draft PO") };
}

test("answers only the one current verification question, never GO or combined approval",async()=>{
  const h=session(); const prompt=(await h.extract()).pendingQuestion!;
  expect(prompt.question).toMatch(/compare|comparing/i);
  for (const [reply, subjects] of [ ["yes",[]], ["yes",["vendor_purchasing.review"]], ["yes",[prompt.subject,"other"]],
    ["GO",[prompt.subject]], ["Yes, create the PO",[prompt.subject]], ["Yes, but the quantity is wrong",[prompt.subject]], ["Does it match?",[prompt.subject]] ] as const) {
    await h.call({mode:"inspect"},reply,[...subjects]); expect(h.state().visualVerification).toBeNull(); expect(h.state().review).toBeNull();
  }
  const result=await h.call({mode:"inspect"},"Yes, everything matches the original.",[prompt.subject]);
  expect(result.presentation?.cards[0]?.kind).toBe("action_proposal");
  const pinned=h.state().selections.defaultIssueDate!;
  expect(pinned).toMatch(/^\d{4}-\d{2}-\d{2}$/); expect(h.state().review?.documentDate).toBeNull();
  expect(await loadVendorPurchasingProposal(scope,"review",h.state().fingerprint,h.deps)).toMatchObject({target:{data:{issueDate:new Date(`${pinned}T00:00:00Z`)}}});
  const corrected=await h.call({mode:"correct",expectedVersion:h.state().version,changes:{header:{documentDate:"2026-01-01"}}},"Date 2026-01-01",[prompt.subject]);
  expect(h.state().visualVerification).toBeNull(); expect(corrected.pendingQuestion!.subject).not.toBe(prompt.subject);
  await h.call({mode:"inspect"},"yes",[prompt.subject]); expect(h.state().review).toBeNull();
  await h.call({mode:"inspect"},"yes",[corrected.pendingQuestion!.subject]); expect(h.state().review?.documentDate).toBe("2026-01-01");
});

test("a tax question cannot be answered with an attestation; replacement bytes invalidate a fresh prompt",async()=>{
  const h=session(); const tax=(await h.extract(null)).pendingQuestion!;
  expect(tax.question).toMatch(/how much tax/i);
  await h.call({mode:"inspect"},"I verified the complete vendor document transcription",[tax.subject]);
  expect(h.state().visualVerification).toBeNull();
  const prompt=(await h.call({mode:"correct",expectedVersion:h.state().version,changes:{header:{tax:"0"}}},"no tax",[tax.subject])).pendingQuestion!;
  expect(h.state()).toMatchObject({source:{tax:null},effective:{tax:'0'},staffTaxAnswer:{basis:'interpretation',utterance:'no tax'}});
  h.original.sha256="2".repeat(64);
  expect((await h.call({mode:"inspect"},"yes",[prompt.subject])).status).toBe("rejected");
  expect(h.state().visualVerification).toBeNull();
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
  const extracted=await call({mode:'extract',attachmentId,evidence:source,target:'draft'},'Create a new draft PO');
  expect(extracted.result?.data).toMatchObject({catalogLines:[{lineIndex:0,candidates:[material]}],version:1});
  expect(extracted.pendingQuestion).toBeUndefined();
  // Older releases could show tax first, with no per-field subject or catalog fingerprint.
  const state=h.state(), facts=await resolvePurchasingReview(scope.organizationId,source,state.selections,h.deps.catalog,attachmentId,'USD',false,text);
  const digest=(v:unknown)=>createHash('sha256').update(JSON.stringify(v,(_k,x)=>x && typeof x==='object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]])) : x)).digest('hex');
  const {fingerprint:_,unitPrompt:_prompt,...old}=state;
  const snapshot={...old,blockers:[facts.blockers.find(b=>b.startsWith('Confirm tax'))!],fieldPrompt:{field:'tax' as const,materialIds:['m'],factsFingerprint:digest([facts.vendor,facts.matches,facts.reviewedMaterials,facts.currency])}};
  await h.deps.saveState(scope,1,{...snapshot,fingerprint:digest({scope,...snapshot})});
  const correct={mode:'correct',expectedVersion:1,changes:{header:{tax:'0.00'}}};
  const answer=(args:Record<string,unknown>=correct,subjects=['vendor_purchasing.review'])=>call(args,'0.00',subjects);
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
