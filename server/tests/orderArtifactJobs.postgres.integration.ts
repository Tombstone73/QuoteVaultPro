import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { expect, jest, test } from '@jest/globals';
import { eq } from 'drizzle-orm';
import * as s from '@shared/schema';
import { db } from '../db';
import { staffOperationsFor } from '../operations';
import { createCleanCapabilityGateway } from '../services/assistant/cleanCapabilityGateway';
import { dispatchNativeGoFixture } from './helpers/nativeGoFixture';
import { safeTestDatabaseUrl } from './helpers/safeTestDatabase';
import { createHash } from 'node:crypto';

const local=safeTestDatabaseUrl({ TEST_DATABASE_URL:process.env.TEST_DATABASE_URL });
if(!local || local!==process.env.DATABASE_URL || new URL(local).hostname!=='127.0.0.1') throw Error('Disposable loopback database required');

async function artifactFixture(){
  const organizationId=randomUUID(),userId=randomUUID();
  await db.insert(s.organizations).values({id:organizationId,slug:organizationId,name:'Order artifact test'});
  await db.insert(s.users).values({id:userId,role:'admin'});
  await db.insert(s.userOrganizations).values({organizationId,userId,role:'admin'});
  await db.insert(s.organizationAiSettings).values({orgId:organizationId,mode:'printershero_managed',isEnabled:true,assistantEnabled:true});
  const [customer]=await db.insert(s.customers).values({organizationId,companyName:'Synthetic'}).returning();
  const [product]=await db.insert(s.products).values({organizationId,name:'Sample',description:'Sample'}).returning();
  const [order]=await db.insert(s.orders).values({organizationId,customerId:customer.id,createdByUserId:userId,orderNumber:randomUUID(),status:'in_production',state:'open'} as any).returning();
  const [line]=await db.insert(s.orderLineItems).values({orderId:order.id,productId:product.id,description:'Line',quantity:2,unitPrice:'1',totalPrice:'2',workflowState:'in_prepress',status:'new'} as any).returning();
  const [job]=await db.insert(s.jobs).values({organizationId,orderId:order.id,orderLineItemId:line.id,productType:'print',statusKey:'queued'}).returning();
  const [file]=await db.insert(s.orderAttachments).values({orderId:order.id,fileName:'sample.pdf',fileUrl:'PRIVATE_FILE_KEY',role:'artwork'}).returning();
  const actor={organizationId,userId,organizationRole:'admin',permissions:['assistant.internal_staff']};
  const identity:express.RequestHandler=(req,_res,next)=>{Object.assign(req,{user:{id:userId,role:'admin'},organizationId,orgRole:'admin'});next();};
  const app=express();app.use(express.json());const gates={tenantContext:identity,isAuthenticated:identity,isAdmin:identity,isAdminOrOwner:identity,assertInternalUser:()=>true};
  await (await import('../routes/orders.routes')).registerOrderRoutes(app,gates);
  (await import('../routes/orderLineItemFiles.routes')).registerOrderLineItemFileRoutes(app,gates);
  (await import('../routes/assistantExecution.routes')).registerAssistantExecutionRoutes(app,gates);
  const registry=staffOperationsFor(app),gateway=createCleanCapabilityGateway({staffOperations:registry,vision:false});
  return {organizationId,userId,order,line,job,file,actor,app,registry,gateway};
}

test('order POST and GO preserve external references, canonical bytes and exact line mirrors',async()=>{
  const {organizationId,order,line,app,registry,gateway,actor}=await artifactFixture(),orderId=order.id;
  const [sibling]=await db.insert(s.orderLineItems).values({orderId,productId:line.productId,description:'Sibling',quantity:2,unitPrice:'1',totalPrice:'2',workflowState:'in_prepress',status:'new'} as any).returning();
  const bytes=Buffer.from('isolated original'),checksum=createHash('sha256').update(bytes).digest('hex');
  const [provider]=await db.insert(s.storageProviderConfigs).values({organizationId,providerType:'local_filesystem',role:'canonical',status:'validated',displayName:'Isolated store',configJson:{}}).returning();
  const reader=jest.spyOn((await import('../services/storage/StorageRegistry')).storageRegistry.getAdapter('local_filesystem'),'readObject').mockResolvedValue(bytes);
  const finalize=jest.spyOn((await import('../services/storage/StorageApplicationService')).storageApplicationService,'finalizeUpload').mockImplementation(async(input:any)=>{
    expect(input.source.buffer).toEqual(bytes);return db.transaction(async tx=>{const [f]=await tx.insert(s.fileRecords).values({organizationId,originalFilename:'sample.png',mimeType:'image/png',sizeBytes:bytes.length,checksum,lifecycleState:'stored_hot'}).returning();const [placement]=await tx.insert(s.storagePlacements).values({fileRecordId:f.id,providerConfigId:provider.id,localPathRef:'isolated',placementRole:'canonical',placementState:'active'}).returning();return {fileRecord:f,placement,linkedRecord:await input.persistLink(tx,{fileRecord:f,placement,storedObject:{...f,storedFilename:'sample.png',extension:'png'}})} as any;});
  });
  const retrieve=jest.spyOn(globalThis,'fetch').mockImplementation(async()=>{throw Error('No external retrieval');});
  try{
    const url=`/api/orders/${orderId}`,link={fileUrl:'https://example.invalid/reference',fileName:'reference.txt',fileSize:12,mimeType:'text/plain'};
    for(const [route,op] of [['attachments','documents.linkOrderAttachment'],['files','documents.linkOrderFile']]){
      const params=route==='files'?{...link,orderLineItemId:line.id,role:'reference'}:link;
      await request(app).post(`${url}/${route}`).send(params).expect(200);const go=await dispatchNativeGoFixture(app,gateway,actor,op,{...params,orderId});await go.go().expect(200);await go.go().expect(200);
    }
    const links=(await db.select().from(s.orderAttachments).where(eq(s.orderAttachments.orderId,orderId))).filter(r=>r.fileUrl===link.fileUrl);expect(links).toHaveLength(4);expect(links.every(r=>!r.fileRecordId)).toBe(true);
    expect(await db.select().from(s.assetLinks).where(eq(s.assetLinks.parentId,orderId))).toHaveLength(2);expect(retrieve).not.toHaveBeenCalled();expect(reader).not.toHaveBeenCalled();
    const upload={originalFilename:'sample.png',fileBuffer:bytes.toString('base64'),mimeType:'image/png',role:'artwork',side:'front',productionQuantity:2};
    await db.update(s.orderLineItems).set({requiresProofApproval:true}).where(eq(s.orderLineItems.orderId,orderId));
    const staff=await request(app).post(`${url}/files`).send({...upload,orderLineItemId:line.id}).expect(200);
    const [original]=await db.select().from(s.orderAttachments).where(eq(s.orderAttachments.id,staff.body.data.id));
    const args={orderId,source:'order_attachment',sourceId:original.id,orderLineItemId:sibling.id,role:'artwork',side:'front',productionQuantity:2};
    const op='documents.attachOrderFile';await expect(registry.preview(op,{...actor,organizationId:randomUUID()},args)).rejects.toMatchObject({status:404});
    await request(app).post(`${url}/files`).send({...upload,orderLineItemId:randomUUID()}).expect(404);expect(finalize).toHaveBeenCalledTimes(1);
    const {withOperationalEventScope}=await import('../services/operationalDependencyEvents');await expect(withOperationalEventScope(()=>db.transaction(async tx=>{await registry.preview(op,actor,args,tx);await registry.execute(op,actor,args,tx);throw Error('rollback');}))).rejects.toThrow('rollback');
    expect(await db.select().from(s.lineItemFiles).where(eq(s.lineItemFiles.lineItemId,sibling.id))).toHaveLength(0);
    const go=await dispatchNativeGoFixture(app,gateway,actor,op,args);await go.go().expect(200);await go.go().expect(200);
    const canonical=(await db.select().from(s.orderAttachments).where(eq(s.orderAttachments.fileRecordId,original.fileRecordId!))).filter(a=>a.role==='artwork');expect(canonical).toHaveLength(2);
    for(const row of canonical){expect(row).toMatchObject({checksum,fileSize:bytes.length,role:'artwork',side:'front',productionQuantity:2});const mirrors=await db.select().from(s.lineItemFiles).where(eq(s.lineItemFiles.sourceOrderAttachmentId,row.id));expect(mirrors).toMatchObject([{fileRecordId:original.fileRecordId,lineItemId:row.orderLineItemId}]);}
    expect(new Set(canonical.map(r=>r.orderLineItemId))).toEqual(new Set([line.id,sibling.id]));expect((await db.select().from(s.lineItemArtwork).where(eq(s.lineItemArtwork.fileRecordId,original.fileRecordId!))).map(r=>r.lineItemId).sort()).toEqual([line.id,sibling.id].sort());expect(retrieve).not.toHaveBeenCalled();
    const proofs=await db.select().from(s.lineItemProofVersions).where(eq(s.lineItemProofVersions.orderId,orderId));expect(proofs.map(p=>p.lineItemId).sort()).toEqual([line.id,sibling.id].sort());
  }finally{finalize.mockRestore();reader.mockRestore();retrieve.mockRestore();}
},150000);

test('real job link, selected GO, replay, stale rollback and tenant-safe reads',async()=>{
  const {organizationId,userId,order,line,job,file,actor,app,registry,gateway}=await artifactFixture();
  const args={jobId:job.id,attachmentId:file.id,role:'artwork'};
  await expect(registry.preview('documents.attachJobFile',{...actor,organizationId:randomUUID()},args)).rejects.toMatchObject({status:404});
  const stale=await dispatchNativeGoFixture(app,gateway,actor,'documents.attachJobFile',args);
  await db.update(s.orderAttachments).set({fileName:'renamed.pdf'}).where(eq(s.orderAttachments.id,file.id));
  expect((await stale.go()).status).not.toBe(200);
  expect(await db.select().from(s.jobFiles).where(eq(s.jobFiles.jobId,job.id))).toHaveLength(0);
  const go=await dispatchNativeGoFixture(app,gateway,actor,'documents.attachJobFile',args);await go.go().expect(200);await go.go().expect(200);
  const receipt=await registry.readWithReceipt('documents.jobFiles',actor,{jobId:job.id});expect(receipt.receipt).toBeTruthy();expect(JSON.stringify(receipt)).not.toContain('PRIVATE_FILE_KEY');
  const native=await request(app).get(`/api/jobs/${job.id}/files`).expect(200);expect(native.body.data).toHaveLength(1);
  await request(app).delete(`/api/jobs/${randomUUID()}/files/${native.body.data[0].id}`).expect(404);
  const detach=await dispatchNativeGoFixture(app,gateway,actor,'documents.detachJobFile',{jobId:job.id,linkId:native.body.data[0].id});await detach.go().expect(200);await detach.go().expect(200);
  await expect(registry.verifyReadReceipt('documents.jobFiles',actor,receipt.receipt)).rejects.toThrow();
  expect(await db.select().from(s.orderAttachments).where(eq(s.orderAttachments.id,file.id))).toHaveLength(1);

  const orderId=order.id, attachmentId=file.id;
  await db.update(s.orderAttachments).set({portalFileCategory:'customer_upload',customerUploadReviewStatus:'pending_review',role:'reference',side:'na',isPrimary:false}).where(eq(s.orderAttachments.id,file.id));
  const upload={orderId,attachmentId}, assign={...upload,targetOrderId:orderId,targetLineItemId:line.id};
  for (const [action,input] of [
    ['Review',{...upload,status:'accepted'}],['Promotion',{...upload,promotion:'artwork',confirmPromotion:true}],
    ['Assignment',{...assign,assignmentType:'reference_for_line_item',confirmAssignment:true}],
    ['ArtworkSelection',{...assign,artworkSelectionType:'artwork_side_intake',confirmArtworkSelection:true}],
    ['ArtworkSideDesignation',{...assign,side:'front',confirmArtworkSideDesignation:true}],
    ['PrimaryArtworkCandidate',{...assign,side:'front',confirmPrimaryArtworkCandidate:true}],
  ] as const){
    const confirmed=await dispatchNativeGoFixture(app,gateway,actor,`documents.orderUpload${action}`,input);await confirmed.go().expect(200);
  }
  const [candidate]=await db.select().from(s.orderAttachments).where(eq(s.orderAttachments.id,file.id));expect(candidate.customerUploadPrimaryCandidateSide).toBe('front');expect(candidate.isPrimary).toBe(false);
  const scope={orderId,lineItemId:line.id};
  await expect(registry.preview('orderArtwork.repairRelationships',{...actor,organizationRole:'employee'},scope)).rejects.toMatchObject({status:404});
  const repair=await dispatchNativeGoFixture(app,gateway,actor,'orderArtwork.repairRelationships',scope);await repair.go().expect(200);
  const art=await Promise.all(['one.pdf','two.pdf'].map(async name=>{
    const [record]=await db.insert(s.fileRecords).values({organizationId,originalFilename:name,mimeType:'application/pdf',sizeBytes:20,lifecycleState:'stored_hot'}).returning();
    const [row]=await db.insert(s.lineItemArtwork).values({organizationId,orderId,lineItemId:line.id,fileRecordId:record.id,role:'customer_source',status:'current',side:'not_applicable',origin:'staff_upload',createdByUserId:userId}).returning();return row.id;
  }));
  const set=await dispatchNativeGoFixture(app,gateway,actor,'orderArtwork.createSet',{...scope,artworkIds:art,productionQuantity:2});await set.go().expect(200);
  const [member]=await db.select().from(s.lineItemArtwork).where(eq(s.lineItemArtwork.id,art[0]));expect(member.allocationGroupId).toBeTruthy();
  const qty=await dispatchNativeGoFixture(app,gateway,actor,'orderArtwork.updateSetQuantity',{...scope,productionGroupId:member.allocationGroupId,productionQuantity:1});await qty.go().expect(200);
  const [last]=await db.select().from(s.lineItemArtwork).where(eq(s.lineItemArtwork.id,art[1]));expect(last.allocationQuantity).toBe(1);

  const [provider]=await db.insert(s.storageProviderConfigs).values({organizationId,providerType:'local_filesystem',role:'canonical',status:'validated',displayName:'Isolated fixture',configJson:{}}).returning();
  const [original]=await db.insert(s.fileRecords).values({organizationId,originalFilename:'guarded.pdf',mimeType:'application/pdf',sizeBytes:20,lifecycleState:'stored_hot'}).returning();
  await db.insert(s.storagePlacements).values({fileRecordId:original.id,providerConfigId:provider.id,localPathRef:'synthetic-original',placementRole:'canonical',placementState:'active'});
  const [first,second]=await db.insert(s.orderAttachments).values(['first','second'].map(name=>({orderId,fileName:name+'.pdf',fileRecordId:original.id}))).returning();
  const physical=jest.spyOn((await import('../services/storage/StorageRegistry')).storageRegistry.getAdapter('local_filesystem'),'deleteObject').mockResolvedValue(true);
  try {
    const target={orderId,attachmentId:first.id};
    const visibility=await dispatchNativeGoFixture(app,gateway,actor,'documents.orderAttachmentVisibility',{...target,customerVisible:true,portalDisplayName:'Customer reference'});await visibility.go().expect(200);
    const meta=await dispatchNativeGoFixture(app,gateway,actor,'documents.updateOrderFile',{...target,description:'Reviewed file'});await meta.go().expect(200);
    expect((await db.select().from(s.orderAttachments).where(eq(s.orderAttachments.id,first.id)))[0]).toMatchObject({customerVisible:true,description:'Reviewed file'});
    const remove=await dispatchNativeGoFixture(app,gateway,actor,'documents.removeOrderAttachment',target);await remove.go().expect(200);await remove.go().expect(200);expect(physical).not.toHaveBeenCalled();
    const removeLast=await dispatchNativeGoFixture(app,gateway,actor,'documents.removeOrderFile',{orderId,attachmentId:second.id});expect(physical).not.toHaveBeenCalled();await removeLast.go().expect(200);await removeLast.go().expect(200);expect(physical).toHaveBeenCalledTimes(1);
  } finally { physical.mockRestore(); }
},240000);

test('order and line asset DELETE and confirmed GO unlink every selected role, never the original',async()=>{
  const {organizationId,order,line,actor,app,registry,gateway}=await artifactFixture();
  const [file]=await db.insert(s.fileRecords).values({organizationId,originalFilename:'fixture.pdf',mimeType:'application/pdf',sizeBytes:8,lifecycleState:'stored_hot'}).returning();
  const [asset]=await db.insert(s.assets).values({organizationId,fileRecordId:file.id,fileName:'fixture.pdf'}).returning();
  const [variant]=await db.insert(s.assetVariants).values({organizationId,assetId:asset.id,kind:'thumb',key:'fixture-only',status:'ready'}).returning();
  const base={organizationId,assetId:asset.id}, input={orderId:order.id,assetId:asset.id};
  const sibling=await db.insert(s.orderLineItems).values({orderId:order.id,productId:line.productId,description:'Other',quantity:1,unitPrice:'1',totalPrice:'1'} as any).returning();
  const [untouched]=await db.insert(s.assetLinks).values({...base,parentType:'order_line_item',parentId:sibling[0].id,role:'primary'}).returning();
  const readLinks=()=>db.select().from(s.assetLinks).where(eq(s.assetLinks.assetId,asset.id)).orderBy(s.assetLinks.id);
  const targets=[
    {op:'documents.unlinkOrderAsset',type:'order',parent:order.id,args:input,path:`/api/orders/${order.id}/assets/${asset.id}`},
    {op:'documents.unlinkOrderLineAsset',type:'order_line_item',parent:line.id,args:{...input,lineItemId:line.id},path:`/api/orders/${order.id}/line-items/${line.id}/assets/${asset.id}`},
  ] as const;
  for(const t of targets) await db.insert(s.assetLinks).values((['proof','reference'] as const).map(role=>({...base,parentType:t.type,parentId:t.parent,role})));
  for(const t of targets){
    const before=await readLinks(),selected=before.filter(l=>l.parentId===t.parent),others=before.filter(l=>l.parentId!==t.parent);
    expect(selected).toHaveLength(2);
    await expect(registry.preview(t.op,{...actor,organizationId:randomUUID()},t.args)).rejects.toMatchObject({status:404});
    await expect(db.transaction(async tx=>{await registry.execute(t.op,actor,t.args,tx);throw Error('rollback unlink');})).rejects.toThrow('rollback unlink');
    expect(await readLinks()).toEqual(before);
    await request(app).delete(t.path).expect(200,{success:true});expect(await readLinks()).toEqual(others);
    await request(app).delete(t.path).expect(404);await db.insert(s.assetLinks).values(selected);
    const stale=await dispatchNativeGoFixture(app,gateway,actor,t.op,t.args);
    await db.update(s.assetLinks).set({role:'other'}).where(eq(s.assetLinks.id,selected[0].id));
    const changed=await readLinks();expect((await stale.go()).status).not.toBe(200);expect(await readLinks()).toEqual(changed);
    const fresh=await dispatchNativeGoFixture(app,gateway,actor,t.op,t.args);await fresh.go().expect(200);await fresh.go().expect(200);
    expect(await readLinks()).toEqual(others);
  }
  // Even unlinking the last consumer cannot turn into a purge.
  expect(await readLinks()).toEqual([untouched]);
  await request(app).delete(`/api/orders/${order.id}/line-items/${untouched.parentId}/assets/${asset.id}`).expect(200);
  expect(await readLinks()).toHaveLength(0);
  expect(await db.select().from(s.assets).where(eq(s.assets.id,asset.id))).toEqual([asset]);
  expect(await db.select().from(s.assetVariants).where(eq(s.assetVariants.id,variant.id))).toEqual([variant]);
  expect(await db.select().from(s.fileRecords).where(eq(s.fileRecords.id,file.id))).toEqual([file]);
},120000);
