import { createVendorPurchasingBinding, loadVendorPurchasingProposal, type PurchasingState } from "../services/assistant/vendorPurchasingBinding";
import type { AssistantOperatorTrustedContext } from "../services/assistant/operatorRuntime";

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
  h.original.sha256="2".repeat(64);
  expect((await h.call({mode:"inspect"},"yes",[prompt.subject])).status).toBe("rejected");
  expect(h.state().visualVerification).toBeNull();
});
