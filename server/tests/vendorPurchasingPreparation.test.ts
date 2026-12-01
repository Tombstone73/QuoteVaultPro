import { classifyVendorDocument, correctPurchasingReview, purchasingCorrectionSupported, resolvePurchasingReview, verifyPurchasingEvidence, vendorPurchasingRequestSchema, type Catalog, type Evidence } from "../services/assistant/vendorPurchasingPreparation";
import { createVendorPurchasingBinding, loadVendorPurchasingProposal, type PurchasingState, type Scope } from "../services/assistant/vendorPurchasingBinding";
import type { AssistantOperatorTrustedContext } from "../services/assistant/operatorRuntime";

const attachmentId="29deb76b-89fe-43d1-9dec-7e22baf36db8";
const scope={organizationId:"org",userId:"actor",conversationId:"chat"};
const sku="V-002", excerpt="V-002 Film 2.00 roll 1.2345 2.4690";
const source:Evidence={documentTitle:"Checkout",vendorName:"Acme",invoiceRef:null,documentDate:"2026-11-30",poNumber:null,currency:"USD",subtotal:"2.47",tax:null,freight:"0.00",total:"2.47",otherCharges:[],lines:[{description:"Film",vendorSku:sku,quantity:"2.00",unit:"roll",unitCost:"1.2345",lineTotal:"2.4690",excerpt}]};
const text="Acme Checkout 2026-11-30 USD 2.47 freight 0.00\n"+excerpt;
const material={id:"m",name:"Film",sku:"internal",vendorSku:sku,purchaseUnit:"roll"};
const catalog:Catalog={vendors:async()=>[{id:"v",name:"Acme"}],materials:async()=>[material],orders:async()=>[{id:"po",poNumber:"PO-1",version:7}]};
function session() {
  let row:{id:string;state:PurchasingState}|null=null;
  const readOriginal=jest.fn(async (_scope:Scope,id:string)=>({original:{attachmentId:id,fileRecordId:"original-record",fileName:"estimate.txt",mimeType:"text/plain",sha256:"1".repeat(64)},text,complete:true}));
  const deps={readState:async(s:Scope)=>Object.keys(scope).every(k=>s[k as keyof Scope]===scope[k as keyof Scope]) ? row : null,readOriginal,catalog,
    identity:jest.fn(async()=>({status:"new" as const})),saveState:jest.fn(async(_scope:Scope,version:number,state:PurchasingState)=>{
      expect(version).toBe(row?.state.version ?? 0);row={id:"task",state};return row.id;
    })};
  const call=(args:Record<string,unknown>,ids:readonly string[]=[attachmentId],permissions=["assistant.internal_staff","assistant.purchasing.attach_vendor_document","assistant.purchasing.create_draft_from_vendor_document"],goal="Use tax 0.00")=>createVendorPurchasingBinding({attachmentIds:ids},deps)
    .execute({arguments:args,context:{scope,conversationId:scope.conversationId,permissions,goal} as unknown as AssistantOperatorTrustedContext});
  return {deps,call,state:()=>row!.state};
}
describe("vendor purchasing preparation",()=>{
  it("does not interpret negated or conflicting instructions as a separate draft",()=>{
    expect(purchasingCorrectionSupported({target:"draft"},"Do not create a new draft; attach to existing PO-42")).toBe(false);
    expect(purchasingCorrectionSupported({target:"draft"},"Prepare a separate new draft purchase order; do not attach it to any existing PO.")).toBe(true);
  });
  it("only corrects the line and field that staff named",()=>{
    expect(purchasingCorrectionSupported({lines:[{index:1,changes:{quantity:"2"}}]},"Change line 1 quantity to 2")).toBe(false);
    expect(purchasingCorrectionSupported({lines:[{index:0,changes:{unitCost:"2"}}]},"Change line 1 quantity to 2")).toBe(false);
    expect(purchasingCorrectionSupported({lines:[{index:0,changes:{quantity:"2"}}]},"Change line 1 quantity to 2")).toBe(true);
  });
  it("requires explicit removal to clear additional charges",()=>{
    expect(purchasingCorrectionSupported({otherCharges:[]},"Change freight to 2")).toBe(false);
    expect(purchasingCorrectionSupported({otherCharges:[]},"Clear all other charges.")).toBe(true);
  });
  it.each([["Shopping cart","estimate"],["Pro forma invoice","estimate"],["Purchase Confirmation","final"],["Invoice","final"],["Statement","unknown"]])("classifies %s",(title,kind)=>expect(classifyVendorDocument(title)).toBe(kind));
  it("verifies actual line excerpts and rejects invented costs",()=>{
    expect(verifyPurchasingEvidence(source,text)).toBe(true);
    expect(verifyPurchasingEvidence({...source,lines:[{...source.lines[0]!,unitCost:"5.00"}]},text)).toBe(false);
    expect(vendorPurchasingRequestSchema.safeParse({mode:"inspect",organizationId:"other"}).success).toBe(false);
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
    await h.call({mode:"extract",attachmentId,evidence:{...source,tax:"0.00"}});expect(h.state().review).toBeNull();
    expect((await h.call({mode:"correct",expectedVersion:1,changes:{header:{unitCost:"100"}}})).status).toBe("rejected");
    expect((await h.call({mode:"correct",expectedVersion:1,changes:{header:{tax:"100"}}})).status).toBe("rejected");
    expect((await h.call({mode:"inspect"},["another-original"])).status).toBe("rejected");
    await h.call({mode:"inspect"},[],undefined,"GO");expect(h.state().review).toBeNull();
    await h.call({mode:"inspect"},[],undefined,"I verified the complete vendor document transcription.");expect(h.state().review).not.toBeNull();
    await h.call({mode:"correct",expectedVersion:2,changes:{header:{documentDate:"2026-12-01"}}},[],undefined,"Use date 2026-12-01");expect(h.state().review).toBeNull();
  });
  it("retains a non-executable estimate, issues a versioned review after correction, and invalidates a superseded GO",async()=>{
    const h=session(); const initial=await h.call({mode:"extract",attachmentId,evidence:source});
    expect(initial.presentation?.cards[0]?.kind).toBe("missing_information"); expect(h.state().source.tax).toBeNull();expect(h.state().blockers.join(" ")).toMatch(/tax or freight/);
    expect(h.deps.readOriginal).toHaveBeenCalledWith(expect.objectContaining(scope),attachmentId);
    const ready=await h.call({mode:"correct",expectedVersion:1,changes:{header:{tax:"0.00"}}},[]);
    expect(ready.presentation?.cards[0]).toMatchObject({kind:"action_proposal",plan:{action:"purchasing.create_draft_from_vendor_document",proposalId:"task",vendorId:"v"}});
    const state=h.state(); expect(state.source.tax).toBeNull(); expect(state.effective.tax).toBe("0.00");expect(state.review?.invoiceRef).toBeNull();
    const p=await loadVendorPurchasingProposal(scope,"task",state.fingerprint,h.deps); expect(p.target).toMatchObject({kind:"draft",data:{taxTotal:"0.00",lineItems:[{quantityOrdered:"2.00",unitCost:"1.2345"}]}});
    await expect(loadVendorPurchasingProposal({...scope,userId:"wrong"},"task",state.fingerprint,h.deps)).rejects.toThrow();
    expect((await h.call({mode:"correct",expectedVersion:1,changes:{header:{tax:"1.00"}}})).status).toBe("rejected");
    await h.call({mode:"correct",expectedVersion:2,changes:{header:{tax:"1.00"}}},[],undefined,"Change tax to 1.00");
    expect(h.state().review).toBeNull(); await expect(loadVendorPurchasingProposal(scope,"task",state.fingerprint,h.deps)).rejects.toThrow();
  });
});
import { jest } from "@jest/globals";
