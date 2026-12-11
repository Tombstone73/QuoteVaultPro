import {expect,jest,test} from '@jest/globals';
import express from 'express';
import request from 'supertest';
import {PDFDocument} from 'pdf-lib';
import {observationDocumentImages} from '../services/ai/documentImages';
import {aiConversations, aiMessageAttachments, customers} from '@shared/schema';
import {staffOperationsFor} from '../operations';

const id='00000000-0000-4000-8000-000000000042', conversationId='test-conversation';
const bytes=Buffer.from('Customer,Amount\nPaper Co,10.00');
const row={id,conversationId,orgId:'org',uploadedByUserId:'staff',removedAt:null,fileRecordId:'canonical',originalFilename:'source.csv',mimeType:'text/csv',sizeBytes:bytes.length};
let contents=bytes;
const original=jest.fn(async () => ({buffer:contents}));
jest.unstable_mockModule('../services/artwork/ArtworkFileAccessService',()=>({readArtworkFileForOrganization:original}));
jest.unstable_mockModule('../db',()=>({pool:{},hasQuoteAttachmentPagesTable:()=>false,hasPageCountStatusColumn:()=>false,db:{select:()=>({from:(table:unknown)=>({where:()=> table===aiMessageAttachments ? [row] : {limit:()=>table===aiConversations?[{id:conversationId}]:table===customers?[{id:'customer',key:'Paper Co'}]:[]}})})}}));

test('normal attachment route mount owns both chat reads and native views, with scoped originals',async()=>{
  const {registerAssistantRoutes}=await import('../routes/assistant.routes');
  const {createCleanCapabilityGateway}=await import('../services/assistant/cleanCapabilityGateway');
  const auth:express.RequestHandler=(req,_res,next)=>{Object.assign(req,{user:{id:'staff'},organizationId:'org',orgRole:'employee'});next();};
  const app=express(); registerAssistantRoutes(app,{isAuthenticated:auth,tenantContext:auth},{enablement:{isEnabled:async()=>true}});
  const registry=staffOperationsFor(app), url=`/api/assistant/conversations/${conversationId}/attachments/${id}`;
  const native=await request(app).get(url).query({view:'inspect',rowLimit:1}).expect(200);
  const comparison=await request(app).get(url).query({view:'compare',matchColumn:'Customer',target:'customers_by_name'}).expect(200);
  expect(comparison.body.data.matched).toBe(1);
  expect((await request(app).get(url).expect(200)).headers['content-disposition']).toContain('source.csv');
  expect(original).toHaveBeenCalledWith({organizationId:'org',fileRecordId:'canonical',variant:'original'});
  const context={scope:{organizationId:'org',userId:'staff'},actor:{userId:'staff',organizationRole:'employee'},conversationId,permissions:['assistant.internal_staff'],activeAttachmentIds:[id]} as any;
  for(const vision of [true,false]) {
    const gateway=createCleanCapabilityGateway({vision,staffOperations:registry});
    const inspect=await gateway.execute({toolName:'application.inspect',arguments:{operation:'attachments.inspect'},context});
    expect('pages' in (inspect.result?.data as any).inputSchema.properties).toBe(true);
    const read=(operation:string,args:Record<string,unknown>)=>gateway.execute({toolName:'application.dispatch',arguments:{operation,arguments:{attachmentId:id,...args}},context});
    expect((await read('attachments.inspect',{rowLimit:1})).result?.data).toEqual(native.body.data);
    expect(JSON.parse(JSON.stringify((await read('attachments.compare_records',{target:'customers_by_name',matchColumn:'Customer'})).result?.data))).toEqual(comparison.body.data);
    original.mockClear();
    for(const fields of [{url:'https://invalid.test'},{path:'local.txt'},{organizationId:'other'},{attachmentId:'00000000-0000-4000-8000-000000000043'}]) expect((await read('attachments.inspect',fields)).status).toBe('rejected');
    expect((await read('attachments.compare_records',{target:'orders_by_number',matchColumn:'Customer',amountColumn:'Amount'})).status).toBe('permission_denied');
    expect(original).not.toHaveBeenCalled();
  }
  await request(app).get(url).query({view:'inspect',pages:1}).expect(400);
  const pdf=await PDFDocument.create();
  pdf.addPage().drawText('First page fixture text'); pdf.addPage().drawText('Selected page fixture text');
  contents=Buffer.from(await pdf.save()); Object.assign(row,{originalFilename:'source.pdf',mimeType:'application/pdf',sizeBytes:contents.length});
  const selected=await request(app).get(url).query({view:'inspect',pages:2}).expect(200);
  expect(selected.body.data.text).toContain('Selected page fixture');
  expect(selected.body.data.text).not.toContain('First page');
  const result=await createCleanCapabilityGateway({vision:true,staffOperations:registry}).execute({toolName:'application.dispatch',arguments:{operation:'attachments.inspect',arguments:{attachmentId:id,pages:[2]}},context});
  expect(result.result?.data).toMatchObject({pages:[2],pageCount:2});
  expect(observationDocumentImages([result])).toHaveLength(1);
  expect(JSON.stringify(result)).not.toContain('data:image');
  original.mockClear();
  const inspectImage = (vision: boolean, metadataOnly = false) => createCleanCapabilityGateway({vision,staffOperations:registry})
    .execute({toolName:'application.dispatch',arguments:{operation:'attachments.inspect',arguments:{attachmentId:id,metadataOnly}},context});
  const metadata = await inspectImage(true, true);
  expect(metadata.result?.data).toMatchObject({fileName:'source.pdf', inspection:'metadata_only'});
  expect(original).not.toHaveBeenCalled();

  Object.assign(row, { originalFilename:'image.png', mimeType:'image/png' });
  const unavailable = await inspectImage(false);
  expect(unavailable.result?.data).toMatchObject({fileName:'image.png', inspection:'vision_unavailable', visualInspectionPerformed:false});
  expect(original).not.toHaveBeenCalled();
  original.mockResolvedValueOnce(null as never);
  const missing = await inspectImage(true);
  expect(missing).toMatchObject({status:'rejected', warning:'The original image is unavailable in storage.'});
  expect(observationDocumentImages([missing])).toEqual([]);
});
