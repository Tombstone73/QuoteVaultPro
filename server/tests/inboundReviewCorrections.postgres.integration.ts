import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { InboundOrderParsingService } from '../services/inboundOrders/InboundOrderParsingService';
import { InboundOrderEvidenceService } from '../services/inboundOrders/InboundOrderEvidenceService';
import { afterAll, beforeEach, expect, test } from '@jest/globals';
import { eq } from 'drizzle-orm';
import express from 'express';
import request from 'supertest';
import { db, pool } from '../db';
import * as schema from '@shared/schema';
import { inboundOrderParsedDraftSchema, inboundOrderReviewDraftSaveSchema, inboundOrderArtworkLinkSchema } from '@shared/inboundOrdersApi';
import { projectInboundReviewIssues } from '@shared/inboundReviewIssues';
import { InboundOrdersRepository } from '../storage/inboundOrders.repo';
import { InboundOrderService } from '../services/inboundOrders/InboundOrderService';
import { InboundEmailIntakeSettingsService } from '../services/inboundEmailIntakeSettingsService';
import { registerInboundOrderRoutes } from '../routes/inboundOrders.routes';
import { registerOrganizationRoutes } from '../routes/organization.routes';
import { priceLineItem } from '../services/pricing/PricingService';
import { storageApplicationService } from '../services/storage/StorageApplicationService';
import { PDFDocument } from 'pdf-lib';
import { deleteFile } from '../utils/fileStorage';
import { afterEach } from '@jest/globals';

let org: string, user: string, id: string;
const repo = new InboundOrdersRepository(db), service = new InboundOrderService(repo);
const identity = () => ({ organizationId:org, inboundRecordId:id, actorUserId:user });
beforeEach(async () => {
  org = randomUUID(); user = randomUUID(); id = randomUUID();
  await db.insert(schema.organizations).values({ id:org, name:'Isolated inbound review', slug:org });
  await db.insert(schema.users).values({ id:user, email:`${user}@example.invalid`, role:'owner' });
  await db.insert(schema.inboundOrderRecords).values({ id, organizationId:org, sourceType:'email', status:'needs_review',
    rawPayloadJson:{ subject:'Please Quote: Vinyl for Vehicle Trailer',bodyText:'Quantity 3, finished size 24 x 18 inches. Quote only.' } });
  await repo.completeEmailImport(org,id,user);
});
afterAll(async () => pool.end());
afterEach(async () => {
  const placements=await db.select({path:schema.storagePlacements.localPathRef}).from(schema.storagePlacements).innerJoin(schema.fileRecords,eq(schema.fileRecords.id,schema.storagePlacements.fileRecordId)).where(eq(schema.fileRecords.organizationId,org));
  for(const placement of placements)if(placement.path)await deleteFile(placement.path);
});
function app(role='employee', tenant=org) {
  const app = express(); app.use(express.json());
  const auth = (req:any,_res:any,next:()=>void) => { req.user={ id:user,role };req.organizationId=tenant;req.actorOrgRole=role;req.orgRole=role;next(); };
  registerInboundOrderRoutes(app,{ isAuthenticated:auth,tenantContext:auth,assertInternalUser:()=>true,inboundOrderService:service });
  registerOrganizationRoutes(app,{ isAuthenticated:auth,tenantContext:auth,requireOrgOwnerAdmin:(_req:any,_res:any,next:()=>void)=>next() });
  return app;
}
async function catalog(name = 'Vehicle trailer vinyl') {
  const [customer] = await db.insert(schema.customers).values({ organizationId:org,companyName:'Elite Printing Inc.' }).returning();
  const [product] = await db.insert(schema.products).values({ organizationId:org,name,description:'Synthetic vehicle application vinyl',isActive:true,
    measurementMode:'dimensions_required',pricingMode:'area',pricingProfileKey:'default' }).returning();
  const [version] = await db.insert(schema.pbv2TreeVersions).values({ organizationId:org,productId:product.id,status:'ACTIVE',schemaVersion:2,
    treeJson:{ schemaVersion:2,meta:{ pricingV2:{ tierBasis:'line_item_quantity',base:{ perSqftCents:400,minimumChargeCents:1200 },qtyTiers:[] } },rootNodeIds:[],nodes:{} } }).returning();
  await db.update(schema.products).set({pbv2ActiveTreeVersionId:version.id}).where(eq(schema.products.id,product.id));
  return { customer, product, version };
}
async function fixture(sourceQuantity=5) {
  const {customer, product, version} = await catalog();
  const parsed = inboundOrderParsedDraftSchema.parse({ customer:{companyName:customer.companyName},order:{intent:'quote',jobLabel:'Vehicle Trailer Vinyl'},
    lineItems:[{ productName:product.name,quantity:3,width:24,height:18,dimensionsUnit:'in', candidateProductIds:[product.id],productCandidates:[{id:product.id,label:product.name,confidence:99}] }],
    missingDecisions:[{field:'lineItems.0.quantity',label:'Confirm source quantity',reason:'Quantity differs from source evidence.',severity:'blocking'}],
    evidence:{reconciliation:{ quantity:{value:sourceQuantity,status:'confirmed',sources:[{sourceType:'EMAIL_BODY',label:'Email',sourceText:`Quantity ${sourceQuantity}`}]},product:{},dimensions:{},material:{},dueDate:{},rushStatus:{},artworkStatus:{},pricingStatus:{} } } });
  const fingerprint = (await repo.getEvidenceState(org,id)).fingerprint;
  await repo.createParseAttempt({ organizationId:org,inboundOrderRecordId:id,status:'success',parsedDraft:parsed,rawResponse:{inboundEvidenceFingerprint:fingerprint} });
  const initialized = await service.getReviewDraft(identity());
  const input = inboundOrderReviewDraftSaveSchema.parse({ ...initialized,expectedSnapshotId:initialized.snapshotId,expectedEvidenceFingerprint:fingerprint,
    reviewedCustomerJson:{...initialized.reviewedCustomerJson,selectedCustomerId:customer.id,selectedCustomerSource:'staff_selected',unresolvedCustomer:false},
    reviewedOrderJson:{...initialized.reviewedOrderJson,intent:'quote',jobLabel:'Vehicle Trailer Vinyl',internalNotes:'Keep customer request; quote only.'},
    reviewedLineItemsJson:[{...initialized.reviewedLineItemsJson[0],selectedProductId:product.id,selectedProductSource:'staff_selected',productUnresolved:false,pbv2TreeVersionId:version.id,quantity:3,width:24,height:18,dimensionsUnit:'in'}],
    reviewedArtworkJson:{...initialized.reviewedArtworkJson,status:'missing'} });
  return { parsed,input,fingerprint,customer,product,version,initialized };
}
async function confirm(f:Awaited<ReturnType<typeof fixture>>, reason?:string) {
  const issue = projectInboundReviewIssues(inboundOrderReviewDraftSaveSchema.parse(f.input),f.parsed).find(issue=>issue.field==='lineItems.0.quantity')!;
  return service.saveReviewDraft({...identity(),draft:{...f.input,reviewAction:{issueId:issue.id,action:'confirm_current',reason}}});
}
test('actual route records actor/evidence/value history and fresh database readback without an Order', async()=>{
  const f=await fixture(); const issue=projectInboundReviewIssues(f.input,f.parsed)[0];
  const response=await request(app()).put(`/api/inbound-orders/${id}/review-draft`).send({...f.input,reviewAction:{issueId:issue.id,action:'confirm_current'}});
  expect(response.status).toBe(200);expect(response.body.data.reviewResolutionsJson[0]).toMatchObject({actorUserId:user,confirmedValue:3,originalInterpretation:3,evidenceFingerprint:f.fingerprint,reason:null});
  const readback=await new InboundOrderService(new InboundOrdersRepository(db)).getReviewDraft(identity());
  expect(readback.reviewResolutionsJson).toEqual(response.body.data.reviewResolutionsJson);
  const write = inboundOrderReviewDraftSaveSchema.parse({...readback, expectedSnapshotId:readback.snapshotId});
  expect(write).not.toHaveProperty('reviewResolutionsJson');
  for (const history of [readback.reviewResolutionsJson, [{actorUserId:user}]]) {
    const rejected = await request(app()).put(`/api/inbound-orders/${id}/review-draft`).send({...write,reviewResolutionsJson:history});
    expect(rejected.status).toBe(400);
    expect(rejected.body.message).toContain('reserved authority key');
  }
  const second = await request(app()).put(`/api/inbound-orders/${id}/review-draft`).send({...write,reviewNotes:'Edit after decision'});
  expect(second.status).toBe(200);
  expect(second.body.data.reviewResolutionsJson).toEqual(readback.reviewResolutionsJson);
  expect(second.body.data.reviewNotes).toBe('Edit after decision');
  expect(readback.reviewedLineItemsJson[0]).toMatchObject({quantity:3,width:24,height:18});
  expect(projectInboundReviewIssues(readback,readback.reviewInterpretation??null)[0].status).toBe('resolved');
  expect(await db.select().from(schema.orders).where(eq(schema.orders.organizationId,org))).toEqual([]);
  expect((await repo.listEvents(org,id)).some(event=>event.eventType==='review_draft.saved'&&event.actorUserId===user)).toBe(true);
});
test('source 3 and AI 3 do not leave a stale conflict or require artwork to create a canonical Draft Quote', async()=>{
  const f=await fixture(3); const saved=await service.saveReviewDraft({...identity(),draft:f.input});
  const preview=await service.getQuoteDraftPreview(identity());expect(preview.blockingReasons).toEqual([]);
  const result=await service.createQuoteDraftFromInbound(identity());
  const quote=(await db.select().from(schema.quotes).where(eq(schema.quotes.id,result.quote.id)))[0];
  const lines=await db.select().from(schema.quoteLineItems).where(eq(schema.quoteLineItems.quoteId,quote.id));
  expect(quote).toMatchObject({status:'draft',customerId:f.customer.id,label:'Vehicle Trailer Vinyl'});
  expect(lines[0]).toMatchObject({productId:f.product.id,quantity:3,width:'24.00',height:'18.00'}); expect(Number(quote.totalPrice)).toBeGreaterThan(0);
  expect((await service.createQuoteDraftFromInbound(identity())).quote.id).toBe(quote.id);
  expect(await db.select().from(schema.orders).where(eq(schema.orders.organizationId,org))).toEqual([]);
  expect((await repo.listEvents(org,id)).find(event=>event.eventType==='review.quote_created')?.metadataJson).toMatchObject({snapshotId:saved.snapshotId});
});
test('concurrent refreshes of the same saved draft allow one write and repeated refresh preserves its decisions', async () => {
  const f = await fixture(3);
  const saved = await service.saveReviewDraft({ ...identity(), draft: { ...f.input, reviewNotes: 'Retain staff review' } });
  const endpoint = `/api/inbound-orders/${id}/review-draft/refresh-from-latest-parse`;
  const refresh = (expectedSnapshotId: string | null) => request(app()).post(endpoint).send({ expectedSnapshotId });
  const before = await repo.listReviewSnapshots(org, id);
  const responses = await Promise.all([refresh(saved.snapshotId), refresh(saved.snapshotId)]);
  expect(responses.map(response => response.status).sort()).toEqual([200, 409]);
  const successful = responses.find(response => response.status === 200)!.body.data;
  expect(responses.find(response => response.status === 409)!.body.message).toContain('Saved draft changed');
  expect(await repo.listReviewSnapshots(org, id)).toHaveLength(before.length + 1);

  const repeated = (await refresh(successful.snapshotId).expect(200)).body.data;
  expect(repeated.snapshotId).not.toBe(successful.snapshotId);
  expect(repeated.snapshotVersion).toBe(successful.snapshotVersion + 1);
  expect(repeated.sourceParseAttemptId).toBe(saved.sourceParseAttemptId);
  expect(repeated.reviewedCustomerJson).toEqual(successful.reviewedCustomerJson);
  expect(repeated.reviewedOrderJson).toEqual(successful.reviewedOrderJson);
  expect(repeated.reviewNotes).toBe('Retain staff review');
  expect(repeated.reviewedLineItemsJson[0]).toMatchObject({
    selectedProductId: f.product.id, selectedProductSource: 'staff_selected', quantity: 3, width: 24, height: 18,
  });
  expect((await service.getQuoteDraftPreview(identity())).blockingReasons).toEqual([]);
  expect(await db.select().from(schema.orders).where(eq(schema.orders.organizationId, org))).toEqual([]);
});
test('required reason is backend-enforced; accepting source is allowed; prior resolutions remain valid', async()=>{
  const f=await fixture();await new InboundEmailIntakeSettingsService().updateSettings(org,{requireAiReviewCorrectionReason:true},{userId:user});
  await expect(confirm(f)).rejects.toThrow('reason required');
  expect((await service.getReviewDraft(identity())).snapshotId).toBe(f.initialized.snapshotId);
  const confirmed=await confirm(f,'Customer confirmed quantity three');
  expect(confirmed.reviewResolutionsJson?.[0].reason).toBe('Customer confirmed quantity three');
  await new InboundEmailIntakeSettingsService().updateSettings(org,{requireAiReviewCorrectionReason:false},{userId:user});
  expect((await service.getReviewDraft(identity())).reviewResolutionsJson).toEqual(confirmed.reviewResolutionsJson);
});
test('unauthorized organization policy change and cross-tenant review save are rejected',async()=>{
  const f=await fixture();const forbidden=await request(app('staff')).patch('/api/organization/preferences/inbound-email-intake').send({requireAiReviewCorrectionReason:true});expect(forbidden.status).toBe(403);
  expect((await new InboundEmailIntakeSettingsService().getSettings(org)).requireAiReviewCorrectionReason).toBe(false);
  const foreign=randomUUID();await db.insert(schema.organizations).values({id:foreign,name:'Foreign tenant',slug:foreign});
  expect((await request(app('owner',foreign)).put(`/api/inbound-orders/${id}/review-draft`).send(f.input)).status).toBe(404);
});
test('stale draft/evidence confirmations roll back and cannot replace staff edits',async()=>{
  const f=await fixture();const saved=await confirm(f);
  await expect(confirm(f)).rejects.toThrow('Saved draft changed');
  await repo.updateRecordWithEvent({organizationId:org,inboundRecordId:id,patch:{rawPayloadJson:{subject:'Updated source',bodyText:'Quantity 7'}},event:{actorType:'system',eventType:'test.new_evidence'}});
  const issue=projectInboundReviewIssues(saved,f.parsed)[0];
  await expect(service.saveReviewDraft({...identity(),draft:{...saved,status:'draft',expectedSnapshotId:saved.snapshotId,expectedEvidenceFingerprint:f.fingerprint,reviewAction:{issueId:issue.id,action:'confirm_current'}}})).rejects.toThrow();
  expect((await service.getReviewDraft(identity())).reviewedLineItemsJson[0].quantity).toBe(3);
  await expect(service.createQuoteDraftFromInbound(identity())).rejects.toThrow();
  expect(await db.select().from(schema.quotes).where(eq(schema.quotes.organizationId,org))).toEqual([]);
});
test('reparse and explicit reconciliation preserve staff values; only changed field evidence reopens review',async()=>{
  const f=await fixture();const saved=await confirm(f);const updated=structuredClone(f.parsed);updated.order.requestedDueDate='2026-11-10';
  await repo.createParseAttempt({organizationId:org,inboundOrderRecordId:id,status:'success',parsedDraft:updated,rawResponse:{inboundEvidenceFingerprint:f.fingerprint}});
  const background=await service.getReviewDraft(identity());expect(background.reviewedLineItemsJson[0].quantity).toBe(3);
  expect(projectInboundReviewIssues(background,background.reviewInterpretation??null)[0].status).toBe('resolved');
  const refreshed=await service.refreshReviewDraftFromLatestParse({...identity(),expectedSnapshotId:saved.snapshotId});
  expect(refreshed.reviewedLineItemsJson[0].quantity).toBe(3);expect(projectInboundReviewIssues(refreshed,refreshed.reviewInterpretation??null)[0].status).toBe('resolved');
  updated.evidence.reconciliation!.quantity.value=7;updated.evidence.reconciliation!.quantity.sources[0].sourceText='Quantity 7';
  await repo.createParseAttempt({organizationId:org,inboundOrderRecordId:id,status:'success',parsedDraft:updated,rawResponse:{inboundEvidenceFingerprint:f.fingerprint}});
  const relevant=await service.refreshReviewDraftFromLatestParse({...identity(),expectedSnapshotId:refreshed.snapshotId});
  expect(relevant.reviewedLineItemsJson[0].quantity).toBe(3);expect(projectInboundReviewIssues(relevant,relevant.reviewInterpretation??null)[0].status).toBe('open');
});
test('failed canonical pricing and ambiguous products remain blocked, incomplete Save Draft remains available',async()=>{
  const f=await fixture(3);const incomplete=await service.saveReviewDraft({...identity(),draft:{...f.input,reviewedLineItemsJson:[{...f.input.reviewedLineItemsJson[0],selectedProductId:null,productUnresolved:true,quantity:null,width:null}]}});
  expect(incomplete.reviewedLineItemsJson[0].quantity).toBeNull();await expect(service.createQuoteDraftFromInbound(identity())).rejects.toThrow();
  expect(await db.select().from(schema.quotes).where(eq(schema.quotes.organizationId,org))).toEqual([]);
});
test('existing Order-to-Prepress path still requires deliberate artwork bypass and keeps source identity',async()=>{
  await db.insert(schema.stations).values({id:randomUUID(),organizationId:org,key:'prepress',name:'Prepress',active:true});
  const f=await fixture(3);const saved=await service.saveReviewDraft({...identity(),draft:{...f.input,reviewedOrderJson:{...f.input.reviewedOrderJson,intent:'order'},reviewedArtworkJson:{...f.input.reviewedArtworkJson,status:'to_follow',notes:'Artwork Required; prepare in Prepress'}}});
  const result=await service.createOrderFromReviewDraft({...identity(),draft:{...saved,status:'draft',expectedSnapshotId:saved.snapshotId}});
  expect(result.order.id).toBeTruthy();expect((await repo.getRecord(org,id))?.createdOrderId).toBe(result.order.id);
  const lines=await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.orderId,result.order.id));
  expect(lines[0].quantity).toBe(3);expect(lines[0].productionNotes).toContain('Artwork Required');
});

test('source 5 / AI 3 correction to 5 is confirmed, persisted and preserved during reparse',async()=>{
  const f=await fixture();const issue=projectInboundReviewIssues(f.input,f.parsed)[0];
  const saved=await service.saveReviewDraft({...identity(),draft:{...f.input,reviewedLineItemsJson:[{...f.input.reviewedLineItemsJson[0],quantity:5,quantitySource:'staff_selected'}],reviewAction:{issueId:issue.id,action:'confirm_current'}}});
  expect(saved.reviewResolutionsJson?.[0]).toMatchObject({originalInterpretation:3,confirmedValue:5,actorUserId:user});
  expect((await service.getReviewDraft(identity())).reviewedLineItemsJson[0].quantity).toBe(5);
  expect(projectInboundReviewIssues(saved,saved.reviewInterpretation??null)[0].status).toBe('resolved');
});
test('accepting an AI/source disagreement requires the configured reason, but an agreeing AI/source value does not',async()=>{
  const f=await fixture();await new InboundEmailIntakeSettingsService().updateSettings(org,{requireAiReviewCorrectionReason:true},{userId:user});
  const issue=projectInboundReviewIssues(f.input,f.parsed)[0];
  await expect(service.saveReviewDraft({...identity(),draft:{...f.input,reviewAction:{issueId:issue.id,action:'accept_source'}}})).rejects.toThrow('reason required');
  const saved=await service.saveReviewDraft({...identity(),draft:{...f.input,reviewAction:{issueId:issue.id,action:'accept_source',reason:'PO quantity reviewed'}}});
  expect(saved.reviewedLineItemsJson[0].quantity).toBe(5);
});
test('a concurrent staff save during pricing rejects Quote creation with no partial Quote writes',async()=>{
  const f=await fixture(3);const saved=await service.saveReviewDraft({...identity(),draft:f.input});let raced=false;
  const racing=new InboundOrderService(repo,undefined,async input=>{
    const result=await priceLineItem(input);
    if(!raced){raced=true;await service.saveReviewDraft({...identity(),draft:{...saved,status:'draft',expectedSnapshotId:saved.snapshotId,reviewNotes:'Concurrent staff edit retained'}});}
    return result;
  });
  await expect(racing.createQuoteDraftFromInbound({...identity(),expectedSnapshotId:saved.snapshotId})).rejects.toThrow('Saved draft changed');
  expect((await service.getReviewDraft(identity())).reviewNotes).toBe('Concurrent staff edit retained');
  expect(await db.select().from(schema.quotes).where(eq(schema.quotes.organizationId,org))).toEqual([]);
});
test('concurrent Quote submissions return one canonical Quote without duplicate attachments or Orders',async()=>{
  const f=await fixture(3);await service.saveReviewDraft({...identity(),draft:f.input});
  const results=await Promise.all([service.createQuoteDraftFromInbound(identity()),service.createQuoteDraftFromInbound(identity())]);
  expect(results[0].quote.id).toBe(results[1].quote.id);
  expect(await db.select().from(schema.quotes).where(eq(schema.quotes.organizationId,org))).toHaveLength(1);
  expect(await db.select().from(schema.orders).where(eq(schema.orders.organizationId,org))).toEqual([]);
});
test('canonical stored artwork and source-document provenance survive Quote conversion and retries',async()=>{
  const configs=await db.insert(schema.storageProviderConfigs).values((['canonical','intake'] as const).map(role=>({organizationId:org,providerType:'local_filesystem' as const,role,status:'validated' as const,displayName:'Isolated review storage',configJson:{}}))).returning();
  await db.insert(schema.organizationStorageProfiles).values({organizationId:org,mode:'byos_local',status:'active',primaryProviderConfigId:configs[0].id,intakeProviderConfigId:configs[1].id});
  const pdf=await PDFDocument.create();pdf.addPage([24*72,18*72]);const bytes=Buffer.from(await pdf.save());
  const stored=await storageApplicationService.finalizeUpload({organizationId:org,createdByUserId:user,resource:{organizationId:org,resourceType:'inbound_order',resourceId:id},
    source:{kind:'buffer',buffer:bytes,originalFilename:'Elite-synthetic-art.pdf',mimeType:'application/pdf'},persistLink:async(tx,result)=>{
      const [file]=await tx.insert(schema.inboundOrderFiles).values({organizationId:org,inboundRecordId:id,fileRecordId:result.fileRecord.id,sourceFilename:'Elite-synthetic-art.pdf',role:'artwork',mimeType:'application/pdf',sizeBytes:bytes.length,status:'available',checksum:result.fileRecord.checksum,providerMessageId:'synthetic-message',providerAttachmentId:'synthetic-art',metadataJson:{attachmentClassification:{classification:'ARTWORK',source:'manual_override',confidence:100}}}).returning();return file;
    }});
  const file=stored.linkedRecord;const f=await fixture(3);
  await service.saveReviewDraft({...identity(),draft:{...f.input,reviewedLineItemsJson:[{...f.input.reviewedLineItemsJson[0],artworkLinks:[inboundOrderArtworkLinkSchema.parse({fileId:file.id,fileRecordId:file.fileRecordId,filename:file.sourceFilename,role:'artwork',source:'staff_selected',assignmentSide:'both',classification:'ARTWORK'})]}]}});
  const created=await service.createQuoteDraftFromInbound(identity());await service.createQuoteDraftFromInbound(identity());
  const attachments=await db.select().from(schema.quoteAttachments).where(eq(schema.quoteAttachments.quoteId,created.quote.id));expect(attachments).toHaveLength(1);expect(attachments[0].fileRecordId).toBe(file.fileRecordId);
  expect(await repo.getFile(org,id,file.id)).toMatchObject({fileRecordId:file.fileRecordId,checksum:file.checksum,providerMessageId:'synthetic-message',providerAttachmentId:'synthetic-art',status:'available'});
});
test('confirmed contact, pickup and requested EOD survive canonical Quote persistence instead of stale record matches',async()=>{
  const f=await fixture(3);
  const contacts=await db.insert(schema.customerContacts).values([
    {organizationId:org,firstName:'Old',lastName:'Contact',email:'old@example.invalid'},
    {organizationId:org,firstName:'Staff',lastName:'Selected',email:'selected@example.invalid'},
  ]).returning();
  await db.insert(schema.customerContactLinks).values(contacts.map(contact=>({organizationId:org,customerId:f.customer.id,contactId:contact.id})));
  await db.update(schema.inboundOrderRecords).set({matchedCustomerId:f.customer.id,matchedContactId:contacts[0].id}).where(eq(schema.inboundOrderRecords.id,id));
  const deadline={date:'2026-11-10',kind:'eod' as const,localTime:null,timezone:null,instant:null,sourceText:'Requested November 10 EOD'};
  await service.saveReviewDraft({...identity(),draft:{...f.input,reviewedCustomerJson:{...f.input.reviewedCustomerJson,selectedContactId:contacts[1].id,selectedContactSource:'staff_selected'},reviewedOrderJson:{...f.input.reviewedOrderJson,dueDate:deadline.date,deadlineJson:{requested:deadline,accepted:null},fulfillmentType:'pickup'}}});
  const result=await service.createQuoteDraftFromInbound(identity());
  const [quote]=await db.select().from(schema.quotes).where(eq(schema.quotes.id,result.quote.id));
  expect(quote).toMatchObject({customerId:f.customer.id,contactId:contacts[1].id,billToName:'Staff Selected',billToEmail:'selected@example.invalid',shippingMethod:'pickup',deadlineJson:{requested:{...deadline,timezone:'UTC'},accepted:null}});
  // PostgreSQL renders this UTC instant in the connection's local timezone.
  expect(new Date(quote.requestedDueDate!).toISOString()).toBe('2026-11-10T00:00:00.000Z');
  expect((await repo.listEvents(org,id)).find(event=>event.eventType==='review.quote_created')?.metadataJson).toMatchObject({conversionMetadata:{reviewedOrder:{internalNotes:'Keep customer request; quote only.'}}});
});
test('a deliberately cleared contact does not return from the old inbound customer match during Quote conversion',async()=>{
  const f=await fixture(3);
  const [contact]=await db.insert(schema.customerContacts).values({organizationId:org,firstName:'Old',lastName:'Match',email:'old@example.invalid'}).returning();
  await db.insert(schema.customerContactLinks).values({organizationId:org,customerId:f.customer.id,contactId:contact.id});
  await db.update(schema.inboundOrderRecords).set({matchedCustomerId:f.customer.id,matchedContactId:contact.id}).where(eq(schema.inboundOrderRecords.id,id));
  await service.saveReviewDraft({...identity(),draft:{...f.input,reviewedCustomerJson:{...f.input.reviewedCustomerJson,selectedContactId:null,selectedContactSource:'staff_selected'}}});
  const result=await service.createQuoteDraftFromInbound(identity());
  const [quote]=await db.select().from(schema.quotes).where(eq(schema.quotes.id,result.quote.id));
  expect(quote.customerId).toBe(f.customer.id);expect(quote.contactId).toBeNull();
});

test('intake Quote classification hydrates legacy unknown intent, while a deliberate staff choice remains authoritative',async()=>{
  await db.update(schema.inboundOrderRecords).set({normalizedPayloadJson:{inboundIntent:'QUOTE_REQUEST'}}).where(eq(schema.inboundOrderRecords.id,id));
  const f=await fixture(3);expect(f.initialized.reviewedOrderJson.intent).toBe('quote');
  const saved=await service.saveReviewDraft({...identity(),draft:{...f.input,reviewedOrderJson:{...f.input.reviewedOrderJson,intent:'unknown',intentSource:'staff_selected'}}});
  expect(saved.reviewedOrderJson.intent).toBe('unknown');expect((await service.getReviewDraft(identity())).reviewedOrderJson.intent).toBe('unknown');
  await expect(service.createOrderFromReviewDraft({...identity(),draft:{...f.input,expectedSnapshotId:saved.snapshotId}})).rejects.toThrow('Quote request');
  expect(await db.select().from(schema.orders).where(eq(schema.orders.organizationId,org))).toEqual([]);
});

test('PDF review requires the current snapshot and evidence and resolves only page coverage', async () => {
  const {input, fingerprint} = await fixture();
  const pages = {field:'source.visualCoverage', label:'Review uninspected document pages',
    reason:'Review original pages.', status:'still_blocking' as const, severity:'blocking' as const, resolutionNote:null};
  const draft = await service.saveReviewDraft({...identity(), draft:{...input, missingDecisionsJson:[...input.missingDecisionsJson, pages]}});
  const forged = await service.saveReviewDraft({...identity(), draft:{...input, expectedSnapshotId:draft.snapshotId,
    missingDecisionsJson:[{...pages, status:'resolved'}]}});
  expect(forged.missingDecisionsJson).toContainEqual(pages);
  const command = {action:'review_pages' as const,expectedSnapshotId:forged.snapshotId,expectedEvidenceFingerprint:fingerprint};
  for (const invalid of [{...command,expectedSnapshotId:draft.snapshotId},{...command,expectedEvidenceFingerprint:'old'}]) {
    await request(app()).post(`/api/inbound-orders/${id}/review-draft/manual`).send(invalid).expect(409);
  }
  const result = await request(app()).post(`/api/inbound-orders/${id}/review-draft/manual`).send(command).expect(200);
  expect(result.body.data.missingDecisionsJson).toEqual(expect.arrayContaining([
    expect.objectContaining({field:pages.field, status:'resolved'}),
    expect.objectContaining({field:'lineItems.0.quantity',status:'still_blocking'}),
  ]));
  expect((await repo.listEvents(org,id)).some(event => event.eventType === 'review_draft.source_reviewed' && event.actorUserId === user)).toBe(true);
});

const bannerTest = process.env.INBOUND_BANNER_BROWSER === '1' ? test : test.skip;
bannerTest.each(['specified', 'pending', 'commercial'])('mounted banner review and Prepress (%s)', async mode => {
  const specified = mode === 'specified';
  const { customer, product, version } = await catalog('Banner');
  await db.insert(schema.stations).values({id:randomUUID(),organizationId:org,key:'prepress',name:'Prepress',active:true});
  const lines = [
    { quantity: 1, width: 84, height: 36, filename: 'large.pdf', sourceText: 'One 7 x 3 ft banner' },
    { quantity: 9, width: 48, height: 24, filename: 'small.pdf',
      sourceText: 'Nine 4 x 2 ft banners' + (specified ? ', 1 each of 9, one print per page' : '') },
  ];
  await db.update(schema.inboundOrderRecords).set({rawPayloadJson: {
    subject: 'Winter display', bodyText: lines.map(line => line.sourceText + ' from ' + line.filename).join('\n'),
  }}).where(eq(schema.inboundOrderRecords.id, id));
  const configs = await db.insert(schema.storageProviderConfigs).values((['canonical','intake'] as const).map(role => ({
    organizationId: org, providerType: 'local_filesystem' as const, role, status: 'validated' as const, displayName: 'Isolated review storage', configJson: {},
  }))).returning();
  await db.insert(schema.organizationStorageProfiles).values({organizationId: org, mode: 'byos_local', status: 'active',
    primaryProviderConfigId: configs[0].id, intakeProviderConfigId: configs[1].id});
  const files = [];
  const documents = mode === 'commercial'
    ? [...lines, {filename:'specification.pdf', quantity:6, width:8, height:11}]
    : lines;
  for (const line of documents) {
    const commercial = line.filename === 'specification.pdf';
    const pdf = await PDFDocument.create();
    for (let i = 0; i < line.quantity; i++) {
      const page = pdf.addPage([line.width * 72, line.height * 72]);
      page.drawRectangle({x: 2, y: 2, width: 40 + i, height: 100});
      if (!i) page.drawText(commercial ? 'Order specifications, see remaining pages for counts' : 'Synthetic banner for the winter display');
    }
    const bytes = Buffer.from(await pdf.save());
    const stored = await storageApplicationService.finalizeUpload({organizationId:org, createdByUserId:user,
      resource:{organizationId:org,resourceType:'inbound_order',resourceId:id},
      source:{kind:'buffer',buffer:bytes,originalFilename:line.filename,mimeType:'application/pdf'},persistLink:async(tx,result)=>{
        const [file] = await tx.insert(schema.inboundOrderFiles).values({organizationId:org,inboundRecordId:id,
          fileRecordId:result.fileRecord.id,sourceFilename:line.filename,role:commercial ? 'reference' : 'artwork',mimeType:'application/pdf',
          sizeBytes:bytes.length,status:'available',checksum:result.fileRecord.checksum,providerMessageId:'synthetic-message',
          providerAttachmentId:line.filename,metadataJson:{attachmentClassification:{classification:commercial ? 'REFERENCE' : 'ARTWORK',source:'manual_override',confidence:100}}}).returning();
        return file;
      }});
    files.push(stored.linkedRecord);
  }
  const {record, fingerprint} = await repo.getEvidenceState(org,id);
  const bundle = await new InboundOrderEvidenceService().buildEvidenceBundle({organizationId:org,record,files,vision:true});
  const parsed = new InboundOrderParsingService(repo).refineParsedDraft(record, inboundOrderParsedDraftSchema.parse({
    customer: { companyName: customer.companyName }, order: { intent: 'order', jobLabel: 'Winter display' },
    lineItems: lines.map((line, index) => ({...line, productName: String(bundle.reconciliation?.product.value ?? product.name), dimensionsUnit:'in', artworkRefs:[line.filename],
      productionNotes: specified && index === 1 ? 'Pages 1–9, one copy each' : null,
      proposedProductId:product.id, productCandidates:[{id:product.id,label:product.name,confidence:99}]})),
    artwork: lines.map((line, index) => ({filename:line.filename,likelyLineItemIndex:index,purpose:'artwork'})),
    globalWarnings:[{code:'evidence_quantity_conflict',fieldPath:'lineItems.0.quantity',severity:'warning',
      message:'Quantity evidence differs between 1 and 9.'}],
  }), bundle);
  expect(parsed.missingDecisions.map(d => d.field)).toContain('source.visualCoverage');
  await repo.createParseAttempt({ organizationId:org,inboundOrderRecordId:id,status:'success',parsedDraft:parsed,rawResponse:{inboundEvidenceFingerprint:fingerprint} });
  const initial = await service.getReviewDraft(identity());
  const input = inboundOrderReviewDraftSaveSchema.parse({...initial, expectedSnapshotId:initial.snapshotId,
    reviewedCustomerJson:{...initial.reviewedCustomerJson,selectedCustomerId:customer.id,selectedCustomerSource:'staff_selected',unresolvedCustomer:false},
    reviewedOrderJson:{...initial.reviewedOrderJson,intent:'order',fulfillmentType:'pickup'},
    missingDecisionsJson: specified ? initial.missingDecisionsJson : [...initial.missingDecisionsJson, {
      field:'lineItems.1.productionQuantity', label:'Production quantity', reason:'Allocation pending', severity:'blocking',
    }],
    reviewedLineItemsJson:initial.reviewedLineItemsJson.map((line,index) => ({...line,selectedProductId:product.id,selectedProductSource:'staff_selected',
      ...(!specified && index === 1 ? {quantity:null,quantitySource:null} : {}),
      productUnresolved:false,pbv2TreeVersionId:version.id})),
  });
  expect(input.reviewedLineItemsJson.map(line=>line.artworkLinks.map(link=>link.fileId))).toEqual(files.slice(0,2).map(file=>[file.id]));
  const saved = await service.saveReviewDraft({...identity(),draft:input});
  expect(projectInboundReviewIssues(saved,parsed).filter(issue => issue.status === 'open').map(issue=>issue.field)).toEqual(['lineItems.0.quantity']);
  if (specified) expect(saved.validationErrors).toEqual([]);
  else expect(saved.validationErrors).toContainEqual(expect.stringContaining('quantity is required'));
  const api = app();
  const { registerPrepressQueueRoutes } = await import('../routes/prepress.routes');
  const auth = (req:any,_res:any,next:()=>void) => { req.user={id:user,role:'admin'}; req.organizationId=org; req.actorOrgRole='admin'; next(); };
  registerPrepressQueueRoutes(api,{isAuthenticated:auth,tenantContext:auth,isAdminOrOwner:auth,assertInternalUser:()=>true});
  const listener = api.listen(0, '127.0.0.1');
  try {
    await new Promise<void>((resolve,reject)=>{ listener.once('listening',resolve); listener.once('error',reject); });
    const address = listener.address();
    if (!address || typeof address === 'string') throw Error('Missing local port');
    const result = await promisify(execFile)(process.execPath, ['e2e/local-inbound-workflow/verify-banner.mjs', String(address.port), id, mode],
      { windowsHide: true, timeout: 130000 }).catch(error => { throw Error(error.stdout + error.stderr); });
    console.info(result.stdout);
  } finally { listener.close(); }
  const [order] = await db.select().from(schema.orders).where(eq(schema.orders.organizationId,org));
  if (mode === 'commercial') {
    expect(order).toBeUndefined();
    return;
  }
  const items = await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.orderId,order.id)).orderBy(schema.orderLineItems.sortOrder);
  expect(items.map(line => [line.quantity,Number(line.width),Number(line.height)])).toEqual([[1,84,36],[9,48,24]]);
  expect(items[0].productionNotes).toBeFalsy();
  const attachments = await db.select().from(schema.orderAttachments).where(eq(schema.orderAttachments.orderId, order.id));
  expect(attachments).toHaveLength(2);
  for (const [i,line] of items.entries()) {
    expect(attachments.find(file => file.orderLineItemId === line.id)).toMatchObject({
      fileRecordId:files[i].fileRecordId, productionQuantity: i === 0 ? 1 : specified ? 9 : null,
    });
  }
  expect(items[1].productionNotes).toContain(specified ? 'Pages 1–9, one copy each' : 'Production allocation pending');
  expect(items[1].productionNotes).toContain('Artwork page review pending. Check all 9 pages of small.pdf');
  expect(items[1].requiresPrepress).toBe(true);
  expect(items[1].workflowState).toBe('ready_for_prepress');
  const owners = await db.select().from(schema.productionJobs).where(eq(schema.productionJobs.lineItemId,items[1].id));
  expect(owners.filter(job => job.stationKey === 'prepress' && job.status === 'queued')).toHaveLength(1);
  const session = await request(api).post('/api/prepress/session/start').send({lineItemId:items[1].id}).expect(200);
  if (specified) {
    const blocked = await request(api).post('/api/prepress/line-item/' + items[1].id + '/send-to-print').send({}).expect(400);
    expect(blocked.body.error).toContain('final file is required');
  } else {
    const blocked = await request(api).post('/api/prepress/session/' + session.body.data.id + '/complete').send({}).expect(409);
    expect(blocked.body.error).toMatch(/allocation|production quantity/i);
  }
}, 165000);
