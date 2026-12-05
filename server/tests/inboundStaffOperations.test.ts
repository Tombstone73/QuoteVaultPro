import express from 'express';
import { expect, jest, test } from '@jest/globals';
import { registerInboundOrderRoutes } from '../routes/inboundOrders.routes';
import { staffOperationsFor } from '../operations';
import request from 'supertest';
import { createCleanCapabilityGateway } from '../services/assistant/cleanCapabilityGateway';
import { inboundArchiveResolutionService } from '../services/inboundOrders/InboundArchiveResolutionService';

const actor={organizationId:'org',userId:'staff',organizationRole:'member',permissions:[]};
function mount(role='member'){
  const app=express();
  const imports={listRecorded:jest.fn(async(org:string,history:boolean)=>[{id:'j',org,history}]),list:jest.fn(),retry:jest.fn(),retryInTransaction:jest.fn()};
  const service={getInboundOrder:jest.fn(async()=>({record:{id:'r',senderTrustStatus:'unknown',attachmentDownloadPolicy:'pending_trust',rawPayloadJson:{private:'secret'}},
    files:[{id:'f',sourceFilename:'order.pdf',storageKey:'private',fileRecordId:'internal'}],warnings:[],decisionFlags:[]})),listRecords:jest.fn(async()=>({records:[],summary:{}}))};
  registerInboundOrderRoutes(app,{isAuthenticated:(req:any,_res:any,next:()=>void)=>{req.user={id:'staff',role};next();},tenantContext:(req:any,_res:any,next:()=>void)=>{req.organizationId='org';req.actorOrgRole=role;next();},assertInternalUser:()=>true,inboundOrderService:service as any,inboundEmailImportRepository:imports as any});
  return {registry:staffOperationsFor(app),imports,service,app};
}
test('recorded inbox views preserve tenant and trust without provider access or implicit reconciliation',async()=>{
  const {registry,imports,service}=mount();
  expect(await registry.read('inbound.imports',actor,{history:true})).toMatchObject({jobs:[{id:'j'}]});
  expect(imports.listRecorded).toHaveBeenCalledWith('org',true);expect(imports.list).not.toHaveBeenCalled();
  const detail=await registry.read('inbound.inspect',actor,{inboundRecordId:'r'});
  expect(service.getInboundOrder).toHaveBeenCalledWith({organizationId:'org',inboundRecordId:'r'});
  expect(detail).toMatchObject({record:{attachmentDownloadPolicy:'pending_trust'},files:[{id:'f',filename:'order.pdf'}]});
  expect(JSON.stringify(detail)).not.toMatch(/storageKey|rawPayloadJson|private|fileRecordId/);
  await expect(registry.read('inbound.inspect',actor,{organizationId:'other',inboundRecordId:'r'})).rejects.toMatchObject({status:400});
  await expect(registry.discover({...actor,organizationRole:'customer'})).rejects.toMatchObject({status:403});
});

test('staff HTTP and gateway return identical tenant import data and deny the same spoofed input and nonstaff identity',async()=>{
  const run=async(role:string,input:Record<string,unknown>)=>{
    const {app,registry,imports}=mount(role),gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry});
    const context={scope:{organizationId:'org',userId:'staff'},actor:{organizationRole:role},conversationId:'c',permissions:['assistant.internal_staff']} as any;
    const http=await request(app).get('/api/inbound-orders/email-imports').query(input);
    const ai=await gateway.execute({toolName:'application.dispatch',arguments:{operation:'inbound.imports',arguments:input},context});
    expect(imports.list).not.toHaveBeenCalled();return {http,ai,imports};
  };
  const ok=await run('employee',{history:true});expect(ok.http.status).toBe(200);expect(ok.ai).toMatchObject({status:'succeeded',result:{data:ok.http.body.data}});expect(ok.imports.listRecorded).toHaveBeenCalledTimes(2);
  for(const [role,input,status] of [['employee',{organizationId:'elsewhere'},400],['customer',{},403]] as const){const r=await run(role,input);expect(r.http.status).toBe(status);expect(['rejected','permission_denied']).toContain(r.ai.status);expect(r.imports.listRecorded).not.toHaveBeenCalled();}
});
test('business operations mount once per app; provider callbacks, binary download and pulls are not dispatchable',async()=>{
  const {registry,imports}=mount(), paths=registry.coverage().flatMap(c=>c.transports.map(t=>t.path));
  expect(paths).toContain('/api/inbound-orders/email-imports/:jobId/retry');
  expect(paths.join(' ')).not.toMatch(/gmail\/callback|gmail\/start|pull-latest/);
  expect(staffOperationsFor(express()).coverage()).toEqual([]);
  await expect(registry.read('inbound.retry_import',actor,{jobId:'job'})).rejects.toMatchObject({status:400});
  await expect(registry.execute('inbound.retry_import',actor,{jobId:'job'},undefined as any)).rejects.toThrow('transaction');
  await expect(registry.preview('inbound.create_manual',actor,{bodyText:'Review this PO',actorUserId:'spoofed'})).rejects.toMatchObject({status:400});
  expect(await registry.preview('inbound.create_manual',actor,{bodyText:'Review this PO'})).toMatchObject({preview:{details:{bodyText:'Review this PO',status:'needs_review'}}});
  expect(imports.retry).not.toHaveBeenCalled();expect(imports.retryInTransaction).not.toHaveBeenCalled();
});

test('mailbox mutation needs current owner/admin role, not grants or read access',async()=>{
  const {registry}=mount();
  for(const role of ['member','employee','manager','owner','admin']){
    const ids=(await registry.discover({...actor,organizationRole:role,permissions:['assistant.internal_staff','admin']})).map(o=>o.id);
    expect(ids).toContain('inbound.mailboxes');
    expect(ids.includes('inbound.configure_mailbox')).toBe(['owner','admin'].includes(role));
    expect(ids.includes('inbound.set_default_mailbox')).toBe(['owner','admin'].includes(role));
  }
});

test('multipart upload carries the exact selected bytes and staff scope, rejecting extra tenant fields before storage',async()=>{
  const {app}=mount(),record='00000000-0000-4000-a000-000000000001',archive='00000000-0000-4000-a000-000000000002';
  const url=`/api/inbound-orders/${record}/archives/${archive}/extracted-files`,bytes=Buffer.from('%PDF-fixture');
  const spy=jest.spyOn(inboundArchiveResolutionService,'uploadExtractedFile').mockResolvedValue({file:{id:'saved'},evidenceFingerprint:'next'} as any);
  try{
    const send=()=>request(app).post(url).field('expectedEvidenceFingerprint','frozen').field('role','po');
    expect((await send().field('organizationId','foreign').attach('file',bytes,{filename:'po.pdf',contentType:'application/pdf'})).status).toBe(400);expect(spy).not.toHaveBeenCalled();
    expect((await send().attach('file',bytes,{filename:'po.pdf',contentType:'application/pdf'})).status).toBe(200);
    expect(spy).toHaveBeenCalledWith({inboundRecordId:record,archiveFileId:archive,organizationId:'org',actorUserId:'staff',expectedEvidenceFingerprint:'frozen',role:'po',filename:'po.pdf',mimeType:'application/pdf',buffer:bytes});
  }finally{spy.mockRestore();}
});

test('account for every mounted inbound transport without treating OAuth, transfers or unfinished flows as operations',()=>{
  const {app,registry}=mount(),base='/api/inbound-orders';
  const routes=(app as any)._router.stack.flatMap((layer:any)=>layer.route?Object.keys(layer.route.methods).map(m=>`${m.toUpperCase()} ${layer.route.path.slice(base.length)}`):[]) as string[];
  const covered=registry.coverage().flatMap(c=>c.transports.map(t=>`${t.method} ${t.path.slice(base.length)}`));
  const oauth=['GET /email/mailboxes/gmail/start','GET /email/mailboxes/gmail/callback'];
  const transfer:string[]=[];
  const providerBacked=['POST /email/pull-latest','POST /:id/trust-action','POST /:id/email-reprocess',
    'POST /:id/files/:fileId/trust-action','POST /:id/archives/:archiveFileId/import','POST /:id/files/:fileId/pdf-size-scan','POST /:id/parse'];
  const businessGaps=['PUT /:id/review-draft',
    'POST /:id/create-order','POST /:id/review-draft/mark-ready','POST /:id/review-draft/refresh-from-latest-parse','POST /bulk-action','POST /combine','POST /:id/attach-to-order',
    'POST /:id/review-snapshot','POST /:id/line-items/:lineItemId/match-product','POST /:id/create-quote-draft','POST /:id/convert-to-order'];
  expect([...covered,...oauth,...transfer,...providerBacked,...businessGaps].sort()).toEqual(routes.sort());
});
