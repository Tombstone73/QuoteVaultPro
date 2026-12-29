import { beforeAll, beforeEach, expect, jest, test } from '@jest/globals';
import { createHash, randomUUID } from 'node:crypto';
import { auditLogs, orderLineItems } from '@shared/schema';
import { StaffOperationRegistry } from '../operations';

const bytes=Buffer.from([0x00,0xff,0x0a,0x0d,0x80]);
const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const attachmentId=randomUUID(), input={lineItemId:'line',attachmentId};
const actor={organizationId:'org',userId:'user',organizationRole:'employee',permissions:[],sourceContext:{conversationId:'thread',activeAttachmentIds:[attachmentId]}};
const current=jest.fn<(...args:any[])=>Promise<any>>();
const receipts:any[]=[];
const tx:any={execute:jest.fn(),select:(fields:any)=>({from:(table:unknown)=>{
  const rows=table===orderLineItems?[{lineItemId:'line',orderId:'order'}]:receipts.filter(x=>x.newValues.current).map(r=>({id:r.id,data:fields.data?r.newValues:undefined}));
  const q:any={innerJoin:()=>q,where:()=>q,limit:async()=>rows};return q;
}}),update:()=>({set:()=>({where:async()=>{receipts.forEach(r=>r.newValues.current=false);}})}),insert:(table:unknown)=>({values:(v:any)=>({returning:async()=>{
  expect(table).toBe(auditLogs);const row={...v,id:randomUUID()};receipts.push(row);return [{sourceId:row.id}];
}})})};
const transfer=jest.fn<(v:any)=>Promise<any>>(async v=>{
  expect(v.source.buffer.equals(bytes)).toBe(true);
  return {linkedRecord:await v.persistLink(tx,{fileRecord:{id:'browser-file'}})};
});
jest.unstable_mockModule('../db',()=>({db:{...tx,transaction:(work:(executor:typeof tx)=>unknown)=>work(tx)},pool:{},hasQuoteAttachmentPagesTable:()=>false,hasPageCountStatusColumn:()=>true}));
jest.unstable_mockModule('../tenantContext',()=>({getRequestOrganizationId:(req:any)=>req.organizationId}));
jest.unstable_mockModule('../objectStorage',()=>({getStorageAuthMode:()=> 'test'}));
jest.unstable_mockModule('../lib/supabaseObjectHelpers',()=>({resolveDerivativeFileAccess:jest.fn()}));
jest.unstable_mockModule('../services/storage/scopedFileArchive',()=>({sendScopedFileArchive:jest.fn()}));
jest.unstable_mockModule('../services/artwork/LineItemArtworkReadResolver',()=>({lineItemArtworkReadResolver:{},resolveProductionArtworkReferences:jest.fn()}));
jest.unstable_mockModule('../services/workflowMutationLock',()=>({lockWorkflowLines:jest.fn()}));
jest.unstable_mockModule('../prepressFileService',()=>({assertPrepressUploadScope:jest.fn(),getFileUploadNamingPolicy:jest.fn(),linkPrepressOriginal:jest.fn(),queueLineItemFilePreviewRepair:jest.fn(),assignCustomerArtworkAsProductionArtwork:jest.fn(),currentCustomerArt:jest.fn(),finishProductionFile:jest.fn(),persistPromotedArtwork:jest.fn()}));
jest.unstable_mockModule('../services/artwork/ArtworkFileAccessService',()=>({readArtworkFileForOrganization:jest.fn()}));
jest.unstable_mockModule('../services/purchasing/currentDocumentOriginal',()=>({readCurrentDocumentOriginal:current}));
jest.unstable_mockModule('../services/storage/StorageApplicationService',()=>({storageApplicationService:{finalizeUpload:transfer}}));
type Originals=typeof import('../operations/prepressOriginals');
let stagePrepressOriginal:Originals['stagePrepressOriginal'],op:Originals['stageOriginalOperation'];
const registry=new StaffOperationRegistry();
beforeAll(async()=>{({stagePrepressOriginal,stageOriginalOperation:op}=await import('../operations/prepressOriginals'));registry.register(op);});
beforeEach(()=>{receipts.length=0;jest.clearAllMocks();current.mockResolvedValue({fileRecordId:'conversation-file',fileName:'sample.bin',mimeType:'application/octet-stream',bytes,sha256:sha(bytes)});});

test('browser transfer and workspace staging use the same scoped slot and reuse identical originals',async()=>{
  const native=await stagePrepressOriginal(actor,'line',bytes,'sample.bin','application/octet-stream');
  expect(op.transports).toContainEqual({method:'POST',path:'/api/prepress/line-item/:lineItemId/staged-original'});
  expect(receipts).toHaveLength(1);
  await expect(registry.execute(op.id,actor,input,tx)).rejects.toMatchObject({status:400});
  const result=await registry.runWorkspace(op.id,actor,input,tx);
  expect(await registry.runWorkspace(op.id,actor,input,tx)).toEqual(result);
  expect(result).toEqual({sourceId:receipts[1].id,filename:'sample.bin',sizeBytes:5});
  expect(receipts).toMatchObject([{id:native.sourceId,organizationId:'org',userId:'user',entityId:'line',newValues:{current:false,fileRecordId:'browser-file',digest:sha(bytes)}},
    {organizationId:'org',userId:'user',entityId:'line',newValues:{current:true,fileRecordId:'conversation-file',attachmentId,conversationId:'thread',digest:sha(bytes)}}]);
  expect(transfer).toHaveBeenCalledTimes(1); // no transcoding or second upload of the conversation original
  expect(JSON.stringify(result)).not.toMatch(/browser-file|conversation-file|"bytes"|storagePath|base64/);
});
test('no substitution of stale selections, forged metadata, URLs, bytes, or canonical file IDs',async()=>{
  for(const field of ['bytes','base64','url','fileRecordId','organizationId','conversationId'])await expect(registry.runWorkspace(op.id,actor,{...input,[field]:'invented'},tx)).rejects.toMatchObject({status:400});
  await expect(registry.runWorkspace(op.id,{...actor,sourceContext:undefined},input,tx)).rejects.toMatchObject({status:409});
  await expect(registry.runWorkspace(op.id,actor,{...input,attachmentId:randomUUID()},tx)).rejects.toMatchObject({status:409});
  expect(current).not.toHaveBeenCalled();
  current.mockRejectedValueOnce(Error('removed in canonical source resolver'));
  await expect(registry.runWorkspace(op.id,actor,input,tx)).rejects.toMatchObject({status:409});
  current.mockResolvedValueOnce({bytes,fileRecordId:'canonical',fileName:'sample.bin',mimeType:'application/octet-stream',sha256:sha(Buffer.from('different'))});
  await expect(registry.runWorkspace(op.id,actor,input,tx)).rejects.toMatchObject({status:409});expect(receipts).toHaveLength(0);
});
test('a verified same-size byte change replaces the handle instead of replaying the old handle',async()=>{
  const first=await registry.runWorkspace(op.id,actor,input,tx), changed=Buffer.from(bytes).reverse();
  current.mockResolvedValueOnce({bytes:changed,filename:'sample.bin',fileName:'sample.bin',fileRecordId:'conversation-file',mimeType:'application/octet-stream',sha256:sha(changed)});
  const replacement=await registry.runWorkspace(op.id,actor,input,tx);
  expect(replacement).not.toEqual(first);
  expect(receipts.map(r=>r.newValues.current)).toEqual([false,true]);
});

test('ordinary chat discovery and dispatch save a scoped handle without an approval card',async()=>{
  const {createCleanCapabilityGateway}=await import('../services/assistant/cleanCapabilityGateway');
  const gateway=createCleanCapabilityGateway({staffOperations:registry,vision:false});
  const context:any={scope:{organizationId:actor.organizationId,userId:actor.userId},actor,permissions:['assistant.internal_staff'],conversationId:'thread',activeAttachmentIds:[attachmentId],correlationId:'turn',context:{route:'/'},goal:'Stage this selected original'};
  const found=await gateway.execute({toolName:'application.discover',arguments:{query:op.id},context});
  expect(found.result?.data).toMatchObject({operations:[{name:op.id,kind:'workspace'}]});
  const result=await gateway.execute({toolName:'application.dispatch',arguments:{operation:op.id,arguments:input},context});
  expect(result).toMatchObject({status:'succeeded',result:{data:{filename:'sample.bin',sizeBytes:5}}});
  expect(result.presentation).toBeUndefined();
  expect(JSON.stringify(result)).not.toMatch(/conversation-file|storagePath|"bytes"/);
  expect(receipts).toHaveLength(1);expect(transfer).not.toHaveBeenCalled();
});

test('mounted native handler consumes only a browser binary body and returns the scoped receipt',async()=>{
  const {default:express}=await import('express');
  const {registerPrepressFileRoutes}=await import('../routes/prepressFiles.routes');
  const {staffOperationsFor}=await import('../operations');
  const app=express(), pass=(_req:any,_res:any,next:any)=>next();
  registerPrepressFileRoutes(app,{isAuthenticated:pass,tenantContext:pass,assertInternalUser:()=>true});
  const path='/api/prepress/line-item/:lineItemId/staged-original';
  expect(staffOperationsFor(app).coverage().find(row=>row.id===op.id)?.transports).toContainEqual({method:'POST',path});
  const route=(app as any)._router.stack.find((layer:any)=>layer.route?.path===path).route;
  const handler=route.stack[route.stack.length-1].handle;
  const req:any={organizationId:'org',orgRole:'employee',user:{id:'user'},params:{lineItemId:'line'},body:bytes,get:(h:string)=>({'X-File-Name':'sample.bin','X-File-Type':'application/octet-stream'}[h])};
  const res:any={status:jest.fn().mockReturnThis(),json:jest.fn()};
  await handler({...req,body:{url:'untrusted'}},res);expect(res.status).toHaveBeenCalledWith(400);expect(receipts).toHaveLength(0);
  await handler(req,res);expect(res.status).toHaveBeenCalledWith(201);expect(res.json).toHaveBeenLastCalledWith({success:true,data:{sourceId:receipts[0].id,filename:'sample.bin',sizeBytes:5}});
});
