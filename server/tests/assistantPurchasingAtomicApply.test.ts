import { createHash } from "node:crypto";
import { beforeEach, describe, expect, jest, test } from "@jest/globals";

const bytes = Buffer.from("original");
const original = {attachmentId:"upload",fileRecordId:"file",fileName:"evidence.txt",mimeType:"text/plain",sha256:createHash("sha256").update(bytes).digest("hex")};
const material = {id:"stock",conversion:"12.00",minimum:"1.00",preferredVendorId:"v",purchaseUnit:"pack"};
const review = {original,vendorId:"v",invoiceRef:"I-01",documentType:"final",documentDate:null,target:{kind:"existing",purchaseOrderId:"po",expectedVersion:2},reviewedMaterials:[material],separateDraftConfirmed:false,summary:"Attach invoice",parameters:[{label:"Invoice",value:"I-01"}]};
const args = {conversationId:"c",proposalId:"p",proposalFingerprint:"a".repeat(64),vendorId:"v",purchaseOrderId:"po"};
const actor = {organizationId:"org",actorUserId:"u",planId:"plan",correlationId:"corr",idempotencyKey:"key",signal:new AbortController().signal};
const lockedRows = jest.fn(async()=>[{id:original.fileRecordId}]);
const tx = {select:()=>({from:()=>{const query={innerJoin:()=>query,where:()=>query,for:lockedRows};return query;}})};
const lock = jest.fn(async()=>review);
const reread = jest.fn(async()=>({buffer:bytes}));
const source = jest.fn(async()=>({...original,buffer:bytes}));
const write = jest.fn(async()=>({outcome:"associated",purchaseOrderId:"po",poNumber:"PO-1",documentId:"receipt"}));
const apply = jest.fn(async(_input:unknown,precondition:(trx:typeof tx)=>Promise<void>)=>{await precondition(tx);return write();});
jest.unstable_mockModule("../services/assistant/historicalPurchasingProposal",()=>({loadVendorPurchasingProposal:async()=>review}));
jest.unstable_mockModule("../services/assistant/vendorPurchasingStore",()=>({lockVendorPurchasingProposal:lock}));
jest.unstable_mockModule("../services/assistantImageAttachments",()=>({readAssistantOriginal:source}));
jest.unstable_mockModule("../services/artwork/ArtworkFileAccessService",()=>({readArtworkFileForOrganization:reread}));
jest.unstable_mockModule("../services/purchasing/vendorDocumentService",()=>({applyVendorDocument:apply,readVendorDocumentIdentity:async()=>({status:"new"})}));

describe("purchasing native apply precondition",()=>{
  beforeEach(()=>{jest.clearAllMocks();});
  const execute = async()=> (await import("../services/assistant/execution/purchasingCommands")).createPurchasingCommandDefinition("purchasing.attach_vendor_document").adapter.execute(args,actor);
  test("checks the exact current review and the locked canonical original before allowing the native write",async()=>{
    await expect(execute()).resolves.toMatchObject({documentId:"receipt"});
    expect(lock).toHaveBeenCalledWith(tx,{organizationId:"org",userId:"u",conversationId:"c"},"p",args.proposalFingerprint);
    expect(lockedRows).toHaveBeenCalledWith("share");expect(reread).toHaveBeenCalledWith({organizationId:"org",fileRecordId:"file",variant:"original"});expect(write).toHaveBeenCalledTimes(1);
  });
  test.each(["correction", "rematched", "preferred vendor", "conversion", "removed", "bytes", "relinked"])("rejects a %s race without applying a purchasing write",async race=>{
    if(race === "correction")lock.mockRejectedValueOnce(new Error("Review superseded"));
    if(race === "rematched")lock.mockResolvedValueOnce({...review,target:{...review.target,purchaseOrderId:"different"}});
    if(race === "preferred vendor")lock.mockResolvedValueOnce({...review,reviewedMaterials:[{...material,preferredVendorId:"other"}]});
    if(race === "conversion")lock.mockResolvedValueOnce({...review,reviewedMaterials:[{...material,conversion:"24.00"}]});
    if(race === "removed")lockedRows.mockResolvedValueOnce([]);
    if(race === "bytes")reread.mockResolvedValueOnce({buffer:Buffer.from("replaced")});
    if(race === "relinked") source.mockResolvedValueOnce({...original,fileRecordId:"different",buffer:bytes});
    await expect(execute()).rejects.toThrow();expect(write).not.toHaveBeenCalled();
  });
});
