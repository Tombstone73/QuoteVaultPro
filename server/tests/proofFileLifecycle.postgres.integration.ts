import { randomUUID } from "node:crypto";
import { mkdir, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import express from "express";
import request from "supertest";
import sharp from "sharp";
import { PDFDocument } from "pdf-lib";
import { afterAll, beforeAll, expect, jest, test } from "@jest/globals";
import { and, eq } from "drizzle-orm";
import { db, pool } from "../db";
import * as schema from "@shared/schema";
import { storageApplicationService } from "../services/storage/StorageApplicationService";
import { storageRegistry } from "../services/storage/StorageRegistry";
import { resolveLocalStoragePath } from "../services/localStoragePath";

// Only optional thumbnails are stubbed. Original file upload, verification,
// storage placement, reads, HTTP handlers, version persistence and locks are real.
jest.unstable_mockModule("../services/assets/AssetPreviewGenerator", () => ({ assetPreviewGenerator: { generateCanonicalFilePreviews: async () => "failed" } }));
let app: express.Express, proofing: typeof import("../services/proofingService");
let org: string, actor: string, customer: string, product: string;
const root = path.resolve("node_modules/.cache/proof-file-validation", randomUUID());
const previousRoot = process.env.FILE_STORAGE_ROOT;
beforeAll(async () => {
  process.env.FILE_STORAGE_ROOT = root; await mkdir(root, { recursive: true });
  org = randomUUID(); actor = randomUUID();
  await db.insert(schema.organizations).values({ id: org, name: "Synthetic proof readback", slug: org, settings: { preferences: { proofing: { policy: "manual_requested_only" } } } } as any);
  await db.insert(schema.users).values({ id: actor, email: `${actor}@example.test`, role: "admin" });
  await db.insert(schema.userOrganizations).values({ userId: actor, organizationId: org, role: "admin" });
  [{ id: customer }] = await db.insert(schema.customers).values({ organizationId: org, companyName: "Synthetic proof buyer", creditLimit: "100000", creditLimitConfiguredAt: new Date() }).returning();
  [{ id: product }] = await db.insert(schema.products).values({ organizationId: org, name: "Synthetic stickers", description: "Isolated test" }).returning();
  const [canonical] = await db.insert(schema.storageProviderConfigs).values({ organizationId: org, providerType: "local_filesystem", role: "canonical", status: "validated", displayName: "Isolated test files", configJson: {} }).returning();
  const [intake] = await db.insert(schema.storageProviderConfigs).values({ organizationId: org, providerType: "local_filesystem", role: "intake", status: "validated", displayName: "Isolated intake", configJson: {} }).returning();
  await db.insert(schema.organizationStorageProfiles).values({ organizationId: org, mode: "byos_local", status: "active", primaryProviderConfigId: canonical.id, intakeProviderConfigId: intake.id });
  await db.insert(schema.stations).values(["design", "prepress", "roll", "flatbed"].map(key => ({ id: randomUUID(), organizationId: org, key, name: key, active: true })));
  const auth = (req: any, res: any, next: any) => { if (req.headers["x-unauthenticated"]) return res.sendStatus(401); req.user = { id: actor, role: "admin" }; next(); };
  const tenant = (req: any, _res: any, next: any) => { req.organizationId = req.headers["x-test-org"] || org; req.orgRole = "admin"; next(); };
  app = express(); app.use(express.json());
  const { registerProofingRoutes } = await import("../routes/proofing.routes");
  registerProofingRoutes(app, { isAuthenticated: auth, tenantContext: tenant, isAdmin: auth, assertInternalUser: () => true });
  const { registerPortalProofRoutes } = await import("../routes/portalProof.routes");
  registerPortalProofRoutes(app);
  proofing = await import("../services/proofingService");
}, 120000);
afterAll(async () => {
  jest.restoreAllMocks();
  if (!root.startsWith(path.resolve("node_modules/.cache/proof-file-validation") + path.sep)) throw new Error("Unsafe cleanup target");
  await rm(root, { recursive: true, force: true });
  if (previousRoot === undefined) delete process.env.FILE_STORAGE_ROOT; else process.env.FILE_STORAGE_ROOT = previousRoot;
  await pool.end();
});
async function fixture() {
  const [order] = await db.insert(schema.orders).values({ organizationId: org, customerId: customer, createdByUserId: actor, orderNumber: `PROOF-QA-${randomUUID()}`, state: "open", status: "in_production", total: "10", subtotal: "10" } as any).returning();
  const [line] = await db.insert(schema.orderLineItems).values({ orderId: order.id, productId: product, description: "Synthetic stickers", quantity: 1, width: "2", height: "2", unitPrice: "10", totalPrice: "10", productType: "flatbed", requiresPrepress: true, requiresProofApproval: true, workflowState: "in_prepress", status: "new" } as any).returning();
  const buffer = await sharp({ create: { width: 32, height: 32, channels: 3, background: "white" } }).png().toBuffer();
  const stored = await storageApplicationService.finalizeUpload({ organizationId: org, createdByUserId: actor, resource: { organizationId: org, resourceType: "order", resourceId: order.id, lineItemId: line.id }, source: { kind: "buffer", buffer, originalFilename: "source.png", mimeType: "image/png" }, persistLink: async (tx, stored) => {
    const [attachment] = await tx.insert(schema.orderAttachments).values({ orderId: order.id, orderLineItemId: line.id, fileRecordId: stored.fileRecord.id, fileName: "source.png", mimeType: "image/png", fileUrl: stored.legacyFileUrl, relativePath: stored.legacyRelativePath, storageProvider: stored.legacyStorageProvider, fileSize: buffer.length, role: "artwork", side: "front" }).returning();
    await tx.insert(schema.lineItemArtwork).values({ organizationId: org, orderId: order.id, lineItemId: line.id, fileRecordId: stored.fileRecord.id, role: "customer_source", side: "front", origin: "staff_upload", allocationQuantity: 1 });
    return attachment;
  } });
  return { order, line, stored };
}
const generate = (lineId: string, key = randomUUID()) => request(app).post(`/api/proofing/line-item/${lineId}/versions`).set("Idempotency-Key", key).send({ mode: "generated" });
test('native and saved GO create-and-send preserve original handles, composer and one committed delivery in both modes',async()=>{
  const {registerAssistantExecutionRoutes}=await import('../routes/assistantExecution.routes');const {staffOperationsFor}=await import('../operations');const {createCleanCapabilityGateway}=await import('../services/assistant/cleanCapabilityGateway');const {dispatchNativeGoFixture}=await import('./helpers/nativeGoFixture');
  const pass=(req:any,_res:any,next:any)=>{Object.assign(req,{organizationId:org,orgRole:'admin',user:{id:actor,role:'admin'}});next();};registerAssistantExecutionRoutes(app,{isAuthenticated:pass,tenantContext:pass});
  await db.insert(schema.organizationAiSettings).values({orgId:org,mode:'printershero_managed',isEnabled:true,assistantEnabled:true}).onConflictDoNothing();
  const registry=staffOperationsFor(app),gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry}),operator={organizationId:org,userId:actor,organizationRole:'admin',permissions:['assistant.internal_staff']};const {emailService}=await import('../emailService');const fake=jest.spyOn(emailService,'sendEmail').mockResolvedValue('offline');const old=process.env.APP_PUBLIC_WEB_ORIGIN;process.env.APP_PUBLIC_WEB_ORIGIN='https://proof.example.invalid';
  try{for(const mode of ['generated','uploaded'] as const){for(const path of ['native','go']){
    const f=await fixture(),lineItemId=f.line.id,base=`/api/proofing/line-item/${lineItemId}`,draft=mode==='uploaded'?(await generate(lineItemId)).body.data.proofVersion:null,source=mode==='generated'?{mode}:{mode,proofFileId:draft.proofFileId};
    const composer={sentToEmail:'test-proof@example.invalid',sentToName:'Offline reviewer',subject:'Reviewed subject',customerMessage:'Use the approved crop.'};const before=fake.mock.calls.length;
    const nativeList=(await request(app).get(`${base}/eligible-artwork`).expect(200)).body.data;const projection=await registry.readWithReceipt('proofing.eligibleArtwork',operator,{lineItemId});const projected=projection.data as {sources:{id:string;authenticatedUrl:string}[]};expect(projected.sources.map(s=>s.id)).toEqual(nativeList.sources.map((s:any)=>s.id));expect(JSON.stringify(projected)).not.toMatch(/storageKey|fileUrl|signedUrl|sourceBuffer/);
    if(mode==='generated'){
      const selected=projected.sources[0];await request(app).get(selected.authenticatedUrl).set('x-unauthenticated','1').expect(401);
      const preview=await request(app).get(selected.authenticatedUrl).expect(200);expect(preview.headers['content-type']).toMatch(/^image\//);
      await db.update(schema.orderAttachments).set({thumbnailUrl:'/fixture-only/already-generated.png'}).where(eq(schema.orderAttachments.id,f.stored.linkedRecord.id));
      if(path==='native'){await request(app).post(`/api/proofing/line-items/${lineItemId}/generate-preview`).send({sourceId:selected.id}).expect(200);}else{const saved=await dispatchNativeGoFixture(app,gateway,operator,'proofing.generateArtworkPreview',{sourceId:selected.id,lineItemId});await saved.go().expect(200);await saved.go().expect(200);}
      expect(await db.select().from(schema.lineItemProofVersions).where(eq(schema.lineItemProofVersions.lineItemId,lineItemId))).toHaveLength(0);
      expect(registry.coverage().flatMap(o=>o.transports).filter(t=>t.kind==='authenticated-binary').map(t=>t.path)).toEqual(expect.arrayContaining(['/api/proofing/versions/:proofVersionId/file/content','/api/proofing/line-item/:lineItemId/eligible-artwork/:sourceType/:sourceId/preview']));
    }
    if(path==='native'){await request(app).post(`${base}/send-proof`).send({...source,...composer}).expect(200);}else{const staged=await request(app).post(`${base}/staged-render`).send(source).expect(201);const go=await dispatchNativeGoFixture(app,gateway,operator,'proofing.createAndSend',{lineItemId,sourceId:staged.body.data.sourceId,mode,...composer});expect(fake.mock.calls).toHaveLength(before);await go.go().expect(200);await go.go().expect(200);}
    expect(fake.mock.calls).toHaveLength(before+1);expect(fake.mock.calls[before][1]).toMatchObject({subject:composer.subject,to:composer.sentToEmail,html:expect.stringContaining(composer.customerMessage)});
    const t=(await request(app).get(base).expect(200)).body.data,review=(await registry.readWithReceipt('proofing.lineReview',operator,{lineItemId})).data as {versions:{proofVersionId:string;authenticatedUrl:string}[]};const v=t.currentActionableProofVersion;expect(v.status).toBe('awaiting_response');const file=review.versions.find(x=>x.proofVersionId===v.id)!;await request(app).get(file.authenticatedUrl).expect(200).expect('Cache-Control','private, no-store');if(draft)expect(v.proofFileId).toBe(draft.proofFileId);
    const [attempt]=await db.select().from(schema.auditLogs).where(and(eq(schema.auditLogs.entityId,v.id),eq(schema.auditLogs.entityType,'proof_email_delivery')));expect(attempt.newValues).toMatchObject({status:'accepted'});expect(JSON.stringify(attempt.newValues)).not.toMatch(/rawToken|\/portal\/proof\//);
  }}}finally{fake.mockRestore();if(old===undefined)delete process.env.APP_PUBLIC_WEB_ORIGIN;else process.env.APP_PUBLIC_WEB_ORIGIN=old;}
},120000);
test('reviewed proof delivery never submits before commit or replays a committed submission', async () => {
  const { staffOperationsFor } = await import('../operations');
  const { withOperationalEventScope } = await import('../services/operationalDependencyEvents');
  const { deliverQueuedStaffProof } = await import('../services/proofEmailDelivery');
  const { emailService } = await import('../emailService');
  const fake = jest.spyOn(emailService, 'sendEmail').mockResolvedValue('offline-proof-receipt');
  const oldOrigin = process.env.APP_PUBLIC_WEB_ORIGIN;
  process.env.APP_PUBLIC_WEB_ORIGIN = 'https://proof.example.invalid';
  try {
    const f = await fixture();
    await db.update(schema.customers).set({ email: 'proof-review@example.invalid' }).where(eq(schema.customers.id, customer));
    const version = (await generate(f.line.id)).body.data.proofVersion;
    const registry = staffOperationsFor(app), input = { proofVersionId: version.id }, operator = { organizationId: org, userId: actor, organizationRole: 'admin', permissions: [] };
    const snapshot = await registry.preview('proofing.sendForReview', operator, input);
    expect(snapshot.preview.details.recipient).toBe('proof-review@example.invalid');
    expect(JSON.stringify(snapshot)).not.toMatch(/\/portal\/proof\/|rawToken|storageKey/);
    const apply = (rollback: boolean) => withOperationalEventScope(() => db.transaction(async tx => {
      expect(await registry.preview('proofing.sendForReview', operator, input, tx)).toEqual(snapshot);
      await registry.execute('proofing.sendForReview', operator, input, tx);
      expect(fake).not.toHaveBeenCalled();
      if (rollback) throw Error('synthetic receipt failure');
    }));
    const attempts = () => db.select().from(schema.auditLogs).where(and(eq(schema.auditLogs.entityType, 'proof_email_delivery'), eq(schema.auditLogs.entityId, version.id)));
    await expect(apply(true)).rejects.toThrow('synthetic receipt failure');
    expect(await attempts()).toHaveLength(0);
    expect(fake).not.toHaveBeenCalled();
    await apply(false);
    const [attempt] = await attempts();
    expect(attempt.newValues).toMatchObject({ status: 'accepted' });
    expect(JSON.stringify(attempt.newValues)).not.toMatch(/\/portal\/proof\/|rawToken/);
    await deliverQueuedStaffProof(attempt.id);
    expect(fake).toHaveBeenCalledTimes(1);
  } finally { fake.mockRestore(); if (oldOrigin === undefined) delete process.env.APP_PUBLIC_WEB_ORIGIN; else process.env.APP_PUBLIC_WEB_ORIGIN = oldOrigin; }
}, 120000);

test('scoped staged originals link and replace atomically without exposing storage or file bytes', async () => {
  const { staffOperationsFor } = await import('../operations');
  const { stagePrepressOriginal } = await import('../operations/prepressOriginals');
  const { registerPrepressFileRoutes } = await import('../routes/prepressFiles.routes');
  const filesApp = express(), pass = (_req:any, _res:any, next:any) => next();
  registerPrepressFileRoutes(filesApp, { isAuthenticated: pass, tenantContext: pass, assertInternalUser: () => true });
  const registry = staffOperationsFor(filesApp), operator = { organizationId: org, userId: actor, organizationRole: 'admin', permissions: [] };
  const f = await fixture();
  const stage = (bytes: string) => stagePrepressOriginal(operator, f.line.id, Buffer.from(bytes), 'reference.txt', 'text/plain');
  const removed = await stage('old-original');
  const current = await stage('current-original');
  const input = { sourceId: current.sourceId, lineItemId: f.line.id, role: 'reference' };
  await expect(registry.preview('prepress.uploadFile', operator, { ...input, sourceId: removed.sourceId })).rejects.toThrow();
  await expect(registry.preview('prepress.uploadFile', { ...operator, userId: randomUUID() }, input)).rejects.toThrow();
  const snapshot = await registry.preview('prepress.uploadFile', operator, input);
  expect(JSON.stringify(snapshot)).not.toMatch(/current-original|storagePath|localPathRef|objectKey/);
  const file = await db.transaction(tx => registry.execute('prepress.uploadFile', operator, input, tx)) as { fileId: string };
  const replacement = await stage('replacement-original');
  const next = { sourceId: replacement.sourceId, fileId: file.fileId };
  const apply = (rollback: boolean) => db.transaction(async tx => { await registry.execute('prepress.replaceFile', operator, next, tx); if (rollback) throw Error('synthetic failure'); });
  const list = () => registry.read('prepress.listFiles', operator, { lineItemId: f.line.id });
  await expect(apply(true)).rejects.toThrow('synthetic failure');
  expect(await list()).toMatchObject([{ fileId: file.fileId, authenticatedUrl: `/api/prepress/files/${file.fileId}/download` }]);
  await apply(false);
  const links = await db.select().from(schema.lineItemFiles).where(eq(schema.lineItemFiles.lineItemId, f.line.id));
  expect(links.find(row => row.id === file.fileId)?.status).toBe('superseded');
  expect(links.find(row => row.status === 'active')?.supersedesFileId).toBe(file.fileId);
}, 120000);
test('prepress HTTP and reviewed writes enforce session scope, pure GETs and atomic replacement', async () => {
  const { staffOperationsFor } = await import('../operations');
  const { withOperationalEventScope } = await import('../services/operationalDependencyEvents');
  const { registerPrepressFileRoutes } = await import('../routes/prepressFiles.routes');
  const { stagePrepressOriginal } = await import('../operations/prepressOriginals');
  const api = express(); api.use(express.json());
  api.use((req:any,_res,next)=>{req.user={id:actor,role:'admin'};req.organizationId=org;req.orgRole='admin';next();});
  const pass = (_req:any,_res:any,next:any)=>next();
  registerPrepressFileRoutes(api,{isAuthenticated:pass,tenantContext:pass,assertInternalUser:()=>true});
  const { registerAssistantExecutionRoutes }=await import('../routes/assistantExecution.routes');
  const { createCleanCapabilityGateway }=await import('../services/assistant/cleanCapabilityGateway');
  const { dispatchNativeGoFixture }=await import('./helpers/nativeGoFixture');
  registerAssistantExecutionRoutes(api,{isAuthenticated:pass,tenantContext:pass});
  await db.insert(schema.organizationAiSettings).values({orgId:org,mode:'printershero_managed',isEnabled:true,assistantEnabled:true}).onConflictDoNothing();
  const registry=staffOperationsFor(api), principal={organizationId:org,userId:actor,organizationRole:'admin',permissions:['assistant.internal_staff']};
  const gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry});
  const save=(op:string,input:Record<string,unknown>)=>dispatchNativeGoFixture(api,gateway,principal,op,input);
  const go=(op:string,input:Record<string,unknown>,rollback=false)=>withOperationalEventScope(()=>db.transaction(async tx=>{
    await registry.preview(op,principal,input,tx); const result=await registry.execute(op,principal,input,tx);
    if(rollback)throw Error('forced rollback'); return result;
  }));
  const f=await fixture(), other=await fixture(), lineItemId=f.line.id;
  const session=(organizationId:string,orderId:string,lineId:string,status:'active'|'complete'='active')=>db.insert(schema.prepressSessions).values({organizationId,orderId,lineItemId:lineId,status,startedByUserId:actor,lockOwnerUserId:actor,completedAt:status==='complete'?new Date():null}).returning();
  const [valid]=await session(org,f.order.id,lineItemId);
  const foreign=randomUUID();await db.insert(schema.organizations).values({id:foreign,name:'Synthetic tenant',slug:foreign});
  const invalid=[(await session(foreign,f.order.id,lineItemId))[0],(await session(org,other.order.id,lineItemId,'complete'))[0],(await session(org,f.order.id,other.line.id))[0]];
  const stage=await stagePrepressOriginal(principal,lineItemId,Buffer.from('original'),'original.txt','text/plain');
  const upload=(sessionId:string)=>request(api).post('/api/prepress/files/upload').field('lineItemId',lineItemId).field('sessionId',sessionId).field('role','reference').attach('file',Buffer.from('original'),'original.txt');
  for(const bad of invalid){expect((await upload(bad.id)).status).toBe(404);await expect(go('prepress.uploadFile',{lineItemId,sessionId:bad.id,role:'reference',sourceId:stage.sourceId})).rejects.toMatchObject({status:404});}
  const native=await upload(valid.id);expect(native.status).toBe(200);const nativeId=native.body.data.id;
  const reviewed=await go('prepress.uploadFile',{lineItemId,sessionId:valid.id,role:'reference',sourceId:stage.sourceId}) as {fileId:string};
  const links=()=>db.select().from(schema.lineItemFiles).where(eq(schema.lineItemFiles.lineItemId,lineItemId));
  expect((await links()).map(f=>f.prepressSessionId)).toEqual([valid.id,valid.id]);
  const replacement=await stagePrepressOriginal(principal,lineItemId,Buffer.from('replacement'),'replacement.txt','text/plain');
  const httpReplace=()=>request(api).post(`/api/prepress/files/${nativeId}/replace`).attach('file',Buffer.from('replacement'),'replacement.txt');
  const saveReplacement=()=>save('prepress.replaceFile',{fileId:reviewed.fileId,sourceId:replacement.sourceId});
  // A late DB error after link insertion must leave neither a successor nor a superseded predecessor.
  const trigger='qa_replace_'+randomUUID().replace(/-/g,'');
  await pool.query(`create function ${trigger}() returns trigger language plpgsql as $$begin raise exception 'synthetic supersession failure'; end;$$; create trigger ${trigger} before update of status on line_item_files for each row when (old.line_item_id = '${lineItemId}' and new.status = 'superseded') execute function ${trigger}()`);
  try { expect((await httpReplace()).status).toBe(500);expect((await (await saveReplacement()).go()).status).toBeGreaterThanOrEqual(400);expect((await links()).map(f=>f.status)).toEqual(['active','active']); }
  finally {await pool.query(`drop trigger ${trigger} on line_item_files; drop function ${trigger}()`);}
  expect((await httpReplace()).status).toBe(200);const replacementReview=await saveReplacement();await replacementReview.go().expect(200);await replacementReview.go().expect(200);
  expect((await links()).filter(f=>f.status==='active').map(f=>f.supersedesFileId).sort()).toEqual([nativeId,reviewed.fileId].sort());
  const [final]=await db.insert(schema.lineItemFiles).values({organizationId:org,orderId:f.order.id,lineItemId,role:'final',originalFilename:'legacy.png',mimeType:'image/png',sizeBytes:1,storagePath:'synthetic/legacy.png',createdByUserId:actor}).returning();
  const readFile=async()=>(await links()).find(f=>f.id===final.id)!;
  const audits=()=>db.select().from(schema.orderAuditLog).where(and(eq(schema.orderAuditLog.orderLineItemId,lineItemId),eq(schema.orderAuditLog.actionType,'production_artwork_allocation_normalized')));
  const path=`/api/prepress/line-item/${lineItemId}`;
  expect((await request(api).get(`${path}/files`)).body.data.finals[0]).toMatchObject({productionQuantity:null,suggestedQuantity:1});
  expect(await registry.read('prepress.fileInventory',principal,{lineItemId})).toMatchObject({finals:[{productionQuantity:null,suggestedQuantity:1}]});
  await expect(go('prepress.normalizeAllocations',{lineItemId},true)).rejects.toThrow('forced rollback');
  expect((await readFile()).productionQuantity).toBeNull();expect(await audits()).toHaveLength(0);
  expect((await request(api).post(`${path}/normalize-allocations`)).status).toBe(200);expect((await readFile()).productionQuantity).toBe(1);expect(await audits()).toHaveLength(1);
  await db.update(schema.lineItemFiles).set({productionQuantity:null}).where(eq(schema.lineItemFiles.id,final.id));
  const allocationReview=await save('prepress.normalizeAllocations',{lineItemId});await allocationReview.go().expect(200);await allocationReview.go().expect(200);expect((await readFile()).productionQuantity).toBe(1);expect(await audits()).toHaveLength(2);
  const thumb=await request(api).get(`/api/prepress/files/${final.id}/thumbnail`);
  expect(thumb.body.data).toMatchObject({thumbnailStatus:'missing',repairAvailable:true});
  expect(await registry.read('prepress.thumbnailAvailability',principal,{fileId:final.id})).toMatchObject({status:'missing'});
  await expect(go('prepress.repairPreview',{fileId:final.id},true)).rejects.toThrow('forced rollback');
  expect((await readFile()).fileRecordId).toBeNull();
  await db.update(schema.lineItemFiles).set({status:'retired'}).where(eq(schema.lineItemFiles.id,final.id));
  expect((await request(api).post(`/api/prepress/files/${final.id}/ensure-preview`)).status).toBe(409);
  await expect(go('prepress.repairPreview',{fileId:final.id})).rejects.toMatchObject({status:409});
},120000);
test('reviewed uploaded revision commits on success and rolls back the version, supersession and audit together', async () => {
  const { staffOperationsFor } = await import('../operations');
  const { withOperationalEventScope } = await import('../services/operationalDependencyEvents');
  const f = await fixture();
  const original = (await generate(f.line.id)).body.data.proofVersion;
  const operator = { organizationId: org, userId: actor, organizationRole: 'admin', permissions: [] };
  const registry = staffOperationsFor(app), operation = 'proofing.reviseUploadedDraft';
  const input = { lineItemId: f.line.id, attachmentId: original.proofFileId, revisesProofVersionId: original.id };
  const preview = await registry.preview(operation, operator, input);
  await expect(registry.preview(operation, { ...operator, organizationId: randomUUID() }, input)).rejects.toThrow();
  const apply = (rollback: boolean) => withOperationalEventScope(() => db.transaction(async tx => {
    expect(await registry.preview(operation, operator, input, tx)).toEqual(preview);
    const result = await registry.execute(operation, operator, input, tx);
    if (rollback) throw Error('synthetic receipt failure');
    return result;
  }));
  const versions = () => db.select().from(schema.lineItemProofVersions).where(eq(schema.lineItemProofVersions.lineItemId, f.line.id));
  const audit = () => db.select({ id: schema.auditLogs.id }).from(schema.auditLogs).where(and(eq(schema.auditLogs.organizationId, org), eq(schema.auditLogs.entityType, 'line_item_proof_version')));
  const before = await audit();
  await expect(apply(true)).rejects.toThrow('synthetic receipt failure');
  expect(await versions()).toMatchObject([{ id: original.id, status: 'draft' }]);
  expect(await audit()).toHaveLength(before.length);
  await apply(false);
  expect((await versions()).map(v => v.status).sort()).toEqual(['draft', 'superseded']);
  expect(await audit()).toHaveLength(before.length + 1);
  await expect(registry.preview(operation, operator, input)).rejects.toThrow();
}, 120000);
test("generation stores a readable PDF; concurrent/replayed requests create one version; authenticated access and history stay exact", async () => {
  const f = await fixture(), key = randomUUID();
  const responses = await Promise.all([generate(f.line.id, key), generate(f.line.id, key)]);
  expect(responses.map(r => ({ status: r.status, error: r.body.error }))).toEqual([{ status: 200, error: undefined }, { status: 200, error: undefined }]);
  const first = responses[0].body.data.proofVersion;
  expect(responses[1].body.data.proofVersion.id).toBe(first.id);
  expect(await db.select().from(schema.lineItemProofVersions).where(eq(schema.lineItemProofVersions.lineItemId, f.line.id))).toHaveLength(1);
  const metadata = await request(app).get(`/api/proofing/versions/${first.id}/file`);
  expect(metadata.body.data).toMatchObject({ id: first.proofFileId, available: true });
  const read = await request(app).get(metadata.body.data.authenticatedUrl);
  expect(read.status).toBe(200); expect((await PDFDocument.load(read.body)).getPageCount()).toBeGreaterThan(0);
  expect((await request(app).get(metadata.body.data.authenticatedUrl).set("x-unauthenticated", "1")).status).toBe(401);
  expect((await request(app).get(metadata.body.data.authenticatedUrl).set("x-test-org", randomUUID())).status).toBe(404);
  const next = await generate(f.line.id);
  expect(next.status).toBe(200); expect(next.body.data.proofVersion.id).not.toBe(first.id);
  const history = await proofing.resolveLineItemProofingTruth(db, { organizationId: org, lineItemId: f.line.id });
  expect(history.proofVersionHistory).toHaveLength(2);
  await writeFile("node_modules/.cache/proof-browser-data.json", JSON.stringify({
    queue: await proofing.listProofingQueue(db, { organizationId: org }), detail: history,
    order: { ...f.order, lineItems: [f.line] }, file: (await request(app).get(`/api/proofing/versions/${next.body.data.proofVersion.id}/file`)).body.data,
    pdf: read.body.toString("base64"),
  }));
  const historicalRead = await request(app).get(metadata.body.data.authenticatedUrl);
  expect(historicalRead.body).toEqual(read.body);
  // Canonical send and approval continue to own the workflow (no customer email is sent).
  const versionId = next.body.data.proofVersion.id;
  await db.transaction(tx => proofing.markProofVersionSent(tx, { organizationId: org, proofVersionId: versionId, actorUserId: actor }));
  await db.transaction(tx => proofing.recordProofResponse(tx, { organizationId: org, proofVersionId: versionId, actorUserId: actor, decision: "approved" }));
  expect((await proofing.resolveLineItemProofingTruth(db, { organizationId: org, lineItemId: f.line.id })).approvedProofVersionId).toBe(versionId);
}, 120000);
test("acknowledged upload with failed original readback publishes no ready version", async () => {
  const f = await fixture();
  const failure = jest.spyOn(storageRegistry.getAdapter("local_filesystem"), "readObject").mockRejectedValueOnce(new Error("Synthetic readback unavailable"));
  const response = await generate(f.line.id); failure.mockRestore();
  expect(response.status).toBe(409); expect(response.body.reason).toBe("PROOF_FILE_UNAVAILABLE");
  expect(await db.select().from(schema.lineItemProofVersions).where(eq(schema.lineItemProofVersions.lineItemId, f.line.id))).toHaveLength(0);
}, 120000);
test("changed order inputs during generation cannot publish a proof of stale specifications", async () => {
  const f = await fixture();
  const adapter = storageRegistry.getAdapter("local_filesystem");
  const put = adapter.putObject.bind(adapter);
  const change = jest.spyOn(adapter, "putObject").mockImplementationOnce(async input => {
    const result = await put(input);
    await db.update(schema.orderLineItems).set({ quantity: 2, updatedAt: new Date() }).where(eq(schema.orderLineItems.id, f.line.id));
    return result;
  });
  const response = await generate(f.line.id); change.mockRestore();
  expect(response.status).toBe(409); expect(response.body.reason).toBe("PROOF_SOURCE_CHANGED");
  expect(await db.select().from(schema.lineItemProofVersions).where(eq(schema.lineItemProofVersions.lineItemId, f.line.id))).toHaveLength(0);
}, 120000);
test("legacy original remains readable and a missing reference is never ready", async () => {
  const f = await fixture(), created = await generate(f.line.id); expect(created.status).toBe(200);
  const version = created.body.data.proofVersion;
  await db.update(schema.orderAttachments).set({ fileRecordId: null }).where(eq(schema.orderAttachments.id, version.proofFileId));
  expect((await request(app).get(`/api/proofing/versions/${version.id}/file`)).body.data.available).toBe(true);
  await db.update(schema.orderAttachments).set({ fileUrl: "", relativePath: null }).where(eq(schema.orderAttachments.id, version.proofFileId));
  expect((await request(app).get(`/api/proofing/versions/${version.id}/file`)).body.data.available).toBe(false);
}, 120000);
test("a changed request cannot reuse a successful generation identity", async () => {
  const f = await fixture(), key = randomUUID(); expect((await generate(f.line.id, key)).status).toBe(200);
  const response = await request(app).post(`/api/proofing/line-item/${f.line.id}/versions`).set("Idempotency-Key", key).send({ mode: "generated", internalNotes: "Changed intent" });
  expect(response.status).toBe(409); expect(response.body.reason).toBe("PROOF_GENERATION_REQUEST_CHANGED");
  expect(await db.select().from(schema.lineItemProofVersions).where(eq(schema.lineItemProofVersions.lineItemId, f.line.id))).toHaveLength(1);
}, 120000);
test("combined proof generation reads back a durable multi-page original without blocking storage's attachment transaction", async () => {
  const f = await fixture();
  const [second] = await db.insert(schema.orderLineItems).values({ orderId: f.order.id, productId: product, description: "Second synthetic line", quantity: 1, width: "3", height: "2", unitPrice: "10", totalPrice: "10", productType: "flatbed", requiresPrepress: true, requiresProofApproval: true, workflowState: "in_prepress", status: "new" } as any).returning();
  await db.insert(schema.lineItemArtwork).values({ organizationId: org, orderId: f.order.id, lineItemId: second.id, fileRecordId: f.stored.fileRecord.id, role: "customer_source", side: "front", origin: "staff_upload", allocationQuantity: 1 });
  await db.insert(schema.orderAttachments).values({ orderId: f.order.id, orderLineItemId: second.id, fileRecordId: f.stored.fileRecord.id, fileName: "source.png", mimeType: "image/png", fileUrl: f.stored.linkedRecord.fileUrl, relativePath: f.stored.linkedRecord.relativePath, storageProvider: f.stored.linkedRecord.storageProvider, fileSize: f.stored.linkedRecord.fileSize, role: "artwork", side: "front" });
  const key = randomUUID();
  const generateCombined = () => request(app).post("/api/proofing/combined/versions").set("Idempotency-Key", key).send({ lineItemIds: [f.line.id, second.id] });
  const first = await generateCombined(); expect({ status: first.status, error: first.body.error }).toEqual({ status: 200, error: undefined });
  expect((await generateCombined()).body.data.proofVersion.id).toBe(first.body.data.proofVersion.id);
  const original = await proofing.readProofVersionFile(db, { organizationId: org, proofVersionId: first.body.data.proofVersion.id });
  expect((await PDFDocument.load(original.buffer)).getPageCount()).toBe(4);
  const primary = first.body.data.proofVersion.lineItemId;
  const truth = await proofing.resolveLineItemProofingTruth(db, { organizationId: org, lineItemId: primary });
  const updated = await request(app).post(`/api/proofing/line-item/${primary}/versions`).set("Idempotency-Key", randomUUID()).send({ mode: "existing_attachment", attachmentId: first.body.data.proofVersion.proofFileId,
    revisesProofVersionId: first.body.data.proofVersion.id, expectedUpdatedAt: truth.currentActionableProofVersion!.updatedAt, pdfNotes: "Combined package review instructions" });
  expect({ status: updated.status, error: updated.body.error }).toEqual({ status: 200, error: undefined });
  expect(await db.select().from(schema.proofVersionLineItems).where(eq(schema.proofVersionLineItems.proofVersionId, updated.body.data.proofVersion.id))).toHaveLength(2);
  expect((await PDFDocument.load((await proofing.readProofVersionFile(db, { organizationId: org, proofVersionId: updated.body.data.proofVersion.id })).buffer)).getPageCount()).toBe(5);

  const {registerAssistantExecutionRoutes}=await import('../routes/assistantExecution.routes');
  const {staffOperationsFor}=await import('../operations');
  const {createCleanCapabilityGateway}=await import('../services/assistant/cleanCapabilityGateway');
  const {dispatchNativeGoFixture}=await import('./helpers/nativeGoFixture');
  const pass=(req:any,_res:any,next:any)=>{Object.assign(req,{organizationId:org,orgRole:'admin',user:{id:actor,role:'admin'}});next();};
  registerAssistantExecutionRoutes(app,{isAuthenticated:pass,tenantContext:pass});
  await db.insert(schema.organizationAiSettings).values({orgId:org,mode:'printershero_managed',isEnabled:true,assistantEnabled:true}).onConflictDoNothing();
  const lineItemIds=[f.line.id,second.id]; const stage=await request(app).post('/api/proofing/combined/staged-render').send({lineItemIds}).expect(201);
  const go=await dispatchNativeGoFixture(app,createCleanCapabilityGateway({vision:false,staffOperations:staffOperationsFor(app)}),{organizationId:org,userId:actor,organizationRole:'admin',permissions:['assistant.internal_staff']},'proofing.createCombinedDraft',{lineItemIds,sourceId:stage.body.data.sourceId});
  const applied=await go.go(); expect({status:applied.status,error:applied.body.error,message:applied.body.message}).toEqual({status:200,error:undefined,message:undefined}); await go.go().expect(200);
  const versions=await db.select().from(schema.lineItemProofVersions).where(eq(schema.lineItemProofVersions.orderId,f.order.id));
  expect(versions).toHaveLength(3);
},120000);

test.each(['single','combined','copy'] as const)('protected %s staging: mounted HTTP and saved GO produce scoped handles only after commit',async kind=>{
  const {registerProofingRoutes}=await import('../routes/proofing.routes');
  const {registerPrepressFileRoutes}=await import('../routes/prepressFiles.routes');
  const {registerAssistantExecutionRoutes}=await import('../routes/assistantExecution.routes');
  const {staffOperationsFor}=await import('../operations');
  const {createCleanCapabilityGateway}=await import('../services/assistant/cleanCapabilityGateway');
  const {dispatchNativeGoFixture}=await import('./helpers/nativeGoFixture');
  const branch=express();branch.use(express.json());
  const pass=(req:any,_res:any,next:any)=>{Object.assign(req,{organizationId:org,orgRole:'admin',user:{id:actor,role:'admin'}});next();};
  const deps={isAuthenticated:pass,tenantContext:pass,isAdmin:pass,assertInternalUser:()=>true};
  registerProofingRoutes(branch,deps);registerPrepressFileRoutes(branch,deps);registerAssistantExecutionRoutes(branch,deps);
  await db.insert(schema.organizationAiSettings).values({orgId:org,mode:'printershero_managed',isEnabled:true,assistantEnabled:true}).onConflictDoNothing();
  const f=await fixture(),lineItemId=f.line.id,ids=[lineItemId],staff={organizationId:org,userId:actor,organizationRole:'admin',permissions:['assistant.internal_staff']};
  if(kind==='combined'){
    const [second]=await db.insert(schema.orderLineItems).values({...f.line,id:randomUUID(),description:'Second staged line'}).returning();ids.push(second.id);
    await db.insert(schema.lineItemArtwork).values({organizationId:org,orderId:f.order.id,lineItemId:second.id,fileRecordId:f.stored.fileRecord.id,role:'customer_source',side:'front',origin:'staff_upload',allocationQuantity:1});
    await db.insert(schema.orderAttachments).values({...f.stored.linkedRecord,id:randomUUID(),orderLineItemId:second.id});
  }
  const single={mode:'generated',lineItemId},combined={lineItemIds:ids},copy={lineItemId,sourceId:f.stored.linkedRecord.id,sourceKind:'order_attachment',tag:'final_print',artworkSide:'front'};
  const [operation,route,type]=kind==='single'?['proofing.stageSingleRender',`/api/proofing/line-item/${lineItemId}/staged-render`,'single_proof_render']:kind==='combined'?['proofing.stageCombinedRender','/api/proofing/combined/staged-render','combined_proof_render']:['prepress.stageProductionCopy',`/api/prepress/line-item/${lineItemId}/staged-production-copy`,'prepress_production_copy'];
  const body=kind==='single'?single:kind==='combined'?combined:copy,input=kind==='single'?{selection:single}:body;
  const registry=staffOperationsFor(branch),gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry});
  const review=()=>dispatchNativeGoFixture(branch,gateway,staff,operation,input);
  const handles=()=>db.select().from(schema.auditLogs).where(and(eq(schema.auditLogs.organizationId,org),eq(schema.auditLogs.entityType,type)));
  const files=()=>db.select({id:schema.fileRecords.id}).from(schema.fileRecords).where(eq(schema.fileRecords.organizationId,org));
  const key=kind==='copy'?'copyId':'sourceId';
  const native=await request(branch).post(route).send(body).expect(201);
  expect((await handles()).find(r=>r.id===native.body.data[key])).toMatchObject({userId:actor,newValues:{used:false}});
  const prior=await handles(),beforeFiles=await files();const stale=await review();
  await db.update(schema.orderLineItems).set({quantity:2,updatedAt:new Date()}).where(eq(schema.orderLineItems.id,lineItemId));
  await stale.go().expect(409);expect(await handles()).toEqual(prior);
  await db.update(schema.orderLineItems).set({quantity:1,updatedAt:new Date()}).where(eq(schema.orderLineItems.id,lineItemId));
  const rollback=await review(),name='qa_stage_'+randomUUID().replace(/-/g,'');
  // Deferred rejection occurs at commit, after the operation registered its follow-up.
  await pool.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Synthetic stage commit failure'; END $$`);
  try{await pool.query(`CREATE CONSTRAINT TRIGGER ${name} AFTER INSERT ON audit_logs DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.id='${rollback.plan.id}') EXECUTE FUNCTION ${name}()`);
    expect((await rollback.go()).status).toBeGreaterThanOrEqual(400);
    await request(branch).get(`/api/proofing/staging-requests/${rollback.plan.id}`).expect(404);expect(await handles()).toEqual(prior);expect(await files()).toEqual(beforeFiles);
  }finally{await pool.query(`DROP FUNCTION ${name}() CASCADE`);}
  const previousInline=process.env.ARTIFACT_STAGE_INLINE;process.env.ARTIFACT_STAGE_INLINE='false';
  const {recoverQueuedStages}=await import('../operations/stagingRequest');
  const status=async(id:string)=>(await pool.query('select state from artifact_stage_submissions where id=$1',[id])).rows[0]?.state;
  const settlePending=async()=>{const saved=await review();await saved.go().expect(200);expect(await status(saved.plan.id)).toBe('queued');return saved;};
  let saved:Awaited<ReturnType<typeof review>>;
  try{
    const authority=await settlePending();
    await db.update(schema.userOrganizations).set({isActive:false}).where(and(eq(schema.userOrganizations.organizationId,org),eq(schema.userOrganizations.userId,actor)));
    try{await recoverQueuedStages();expect(await status(authority.plan.id)).toBe('blocked');}finally{await db.update(schema.userOrganizations).set({isActive:true}).where(and(eq(schema.userOrganizations.organizationId,org),eq(schema.userOrganizations.userId,actor)));}
    const changed=await settlePending();await db.update(schema.orderLineItems).set({quantity:2,updatedAt:new Date()}).where(eq(schema.orderLineItems.id,lineItemId));
    await recoverQueuedStages();expect(await status(changed.plan.id)).toBe('blocked');await db.update(schema.orderLineItems).set({quantity:1,updatedAt:new Date()}).where(eq(schema.orderLineItems.id,lineItemId));
    expect(await files()).toEqual(beforeFiles);expect(await handles()).toEqual(prior);
    const ambiguous=await settlePending();const verify=jest.spyOn(storageRegistry.getAdapter('local_filesystem'),'verifyObject').mockRejectedValueOnce(new Error('Unknown storage write outcome'));
    try{await recoverQueuedStages();expect(await status(ambiguous.plan.id)).toBe('uncertain');await recoverQueuedStages();expect(verify).toHaveBeenCalledTimes(1);}finally{verify.mockRestore();}
    saved=await settlePending();
    if(kind==='single'){
      const {execFile}=await import('node:child_process');const {promisify}=await import('node:util');
      const childEnv={...process.env,PH_TEST_STAGE_RECOVERY_ID:saved.plan.id} as NodeJS.ProcessEnv;
      // The child runs the same loopback identity check before setting its own application URLs.
      for(const key of ['DATABASE_URL','MIGRATION_DATABASE_URL','DIRECT_DATABASE_URL'])delete childEnv[key];
      await promisify(execFile)(process.execPath,['--experimental-vm-modules','node_modules/jest/bin/jest.js','--config','jest.local-postgres.config.js','--runInBand','--runTestsByPath','server/tests/stageRecoveryProcess.postgres.integration.ts','--silent','--forceExit'],{env:childEnv,timeout:90000});
    }else await Promise.all([recoverQueuedStages(),recoverQueuedStages()]);
    await saved.go().expect(200);
  }finally{if(previousInline===undefined)delete process.env.ARTIFACT_STAGE_INLINE;else process.env.ARTIFACT_STAGE_INLINE=previousInline;}
  const receipt=(await request(branch).get(`/api/proofing/staging-requests/${saved.plan.id}`).expect(200)).body.data;
  expect(receipt).toEqual({requestId:saved.plan.id,operation,target:lineItemId,status:'ready',[key]:expect.any(String)});
  await expect(registry.read('proofing.stagingResult',{...staff,userId:randomUUID()},{requestId:saved.plan.id})).rejects.toMatchObject({status:404});
  const after=await handles();expect(after).toHaveLength(prior.length+1);expect(after.find(r=>r.id===receipt[key])).toMatchObject({organizationId:org,userId:actor,newValues:{used:false}});
  expect(await files()).toHaveLength(beforeFiles.length+1);
  expect(await db.select().from(schema.lineItemProofVersions).where(eq(schema.lineItemProofVersions.orderId,f.order.id))).toHaveLength(0);
  expect(await db.select().from(schema.lineItemFiles).where(and(eq(schema.lineItemFiles.lineItemId,lineItemId),eq(schema.lineItemFiles.role,'final')))).toHaveLength(0);
  const final=kind==='single'?'proofing.publishSingleDraft':kind==='combined'?'proofing.createCombinedDraft':'prepress.promoteCustomerArtwork';
  const args=kind==='single'?{lineItemId,sourceId:receipt.sourceId}:kind==='combined'?{lineItemIds:ids,sourceId:receipt.sourceId}:{...copy,copyId:receipt.copyId};
  const separate=await dispatchNativeGoFixture(branch,gateway,staff,final,args);await separate.go().expect(200);
  expect((await handles()).find(r=>r.id===receipt[key])?.newValues).toMatchObject({used:true});
  if (kind === 'combined') {
    const {startStaffRecoveryWorkers} = await import('../services/staffRecoveryWorkers');
    const {setTimeout: wait} = await import('node:timers/promises');
    const names = ['WORKERS_ENABLED', 'WORKER_ARTIFACT_STAGE_SUBMISSIONS_ENABLED', 'ARTIFACT_STAGE_INLINE'] as const;
    const previous = names.map(name => process.env[name]);
    process.env.WORKERS_ENABLED = 'true';
    process.env.WORKER_ARTIFACT_STAGE_SUBMISSIONS_ENABLED = 'true';
    process.env.ARTIFACT_STAGE_INLINE = 'false';
    const stop = startStaffRecoveryWorkers(async () => ({ processed: 0, nextDueAt: null }));
    try {
      const fresh = await review();
      const started = performance.now();
      await fresh.go().expect(200);
      let state = await status(fresh.plan.id);
      while (state !== 'ready' && performance.now() - started < 5_000) {
        await wait(25);
        state = await status(fresh.plan.id);
      }
      expect(state).toBe('ready');
      console.info('[artifact stage enqueue-to-ready ms]', Math.round(performance.now() - started));
    } finally {
      stop();
      names.forEach((name, index) => {
        const value = previous[index];
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      });
    }
  }
},120000);

test.each(['existing_attachment','generated','uploaded'] as const)('draft versions branch %s: native source identity, saved GO atomicity and replay',async mode=>{
  const {registerAssistantExecutionRoutes}=await import('../routes/assistantExecution.routes');
  const {staffOperationsFor}=await import('../operations');
  const {createCleanCapabilityGateway}=await import('../services/assistant/cleanCapabilityGateway');
  const {dispatchNativeGoFixture}=await import('./helpers/nativeGoFixture');
  const employee=randomUUID();
  await db.insert(schema.users).values({id:employee,email:`${employee}@example.invalid`,role:'employee'});
  await db.insert(schema.userOrganizations).values({userId:employee,organizationId:org,role:'member'});
  const staff={organizationId:org,userId:employee,organizationRole:'member',permissions:['assistant.internal_staff']};
  const branchApp=express();branchApp.use(express.json());
  const pass=(req:any,_res:any,next:any)=>{Object.assign(req,{organizationId:org,orgRole:'member',user:{id:employee,role:'employee'}});next();};
  const {registerProofingRoutes}=await import('../routes/proofing.routes');
  registerProofingRoutes(branchApp,{isAuthenticated:pass,tenantContext:pass,isAdmin:(_req:any,res:any)=>res.sendStatus(403),assertInternalUser:(req:any)=>req.orgRole==='member'});
  registerAssistantExecutionRoutes(branchApp,{isAuthenticated:pass,tenantContext:pass});
  await db.insert(schema.organizationAiSettings).values({orgId:org,mode:'printershero_managed',isEnabled:true,assistantEnabled:true}).onConflictDoNothing();
  const gateway=createCleanCapabilityGateway({vision:false,staffOperations:staffOperationsFor(branchApp)});
  const other=await fixture();
  for(const transport of ['staff','GO'] as const){
    const f=await fixture(), lineItemId=f.line.id, route=`/api/proofing/line-item/${lineItemId}`;
    const source=mode==='uploaded'?await manualPdf(f):f.stored;
    const originalId=source.linkedRecord.id, recordId=source.fileRecord.id;
    const eligible=(await request(branchApp).get(`${route}/eligible-artwork`).expect(200)).body.data.sources[0].id;
    const choose=(id:string)=>mode==='generated'?{mode,artworkSourceIds:[id]}:mode==='uploaded'?{mode,proofFileId:id}:{mode,attachmentId:id};
    const payload={...choose(mode==='generated'?eligible:originalId),internalNotes:'Private production note',customerMessage:'Please check placement'};
    const rows=()=>db.select().from(schema.lineItemProofVersions).where(eq(schema.lineItemProofVersions.lineItemId,lineItemId));
    const history=()=>db.select().from(schema.orderAuditLog).where(eq(schema.orderAuditLog.orderLineItemId,lineItemId));
    const foreign=mode==='generated'?(await request(branchApp).get(`/api/proofing/line-item/${other.line.id}/eligible-artwork`).expect(200)).body.data.sources[0].id:other.stored.linkedRecord.id;
    const rejected=await request(branchApp).post(`${route}/${transport==='staff'?'versions':'staged-render'}`).set('Idempotency-Key',randomUUID()).send(choose(foreign));
    expect([400,404,409]).toContain(rejected.status);expect(await rows()).toHaveLength(0);

    let replay:()=>PromiseLike<unknown>;
    if(transport==='staff'){
      const key=randomUUID(), post=()=>request(branchApp).post(`${route}/versions`).set('Idempotency-Key',key).send(payload);
      const created=await post().expect(200);replay=async()=>expect((await post().expect(200)).body.data.proofVersion.id).toBe(created.body.data.proofVersion.id);
    }else{
      const stage=async()=>{const r=await request(branchApp).post(`${route}/staged-render`).send(payload).expect(201);const sourceId=r.body.data.sourceId as string;return {sourceId,review:await dispatchNativeGoFixture(branchApp,gateway,staff,'proofing.publishSingleDraft',{lineItemId,sourceId})};};
      const stale=await stage();
      if(mode==='generated')await db.update(schema.orderLineItems).set({width:'3'}).where(eq(schema.orderLineItems.id,lineItemId));
      else await db.update(schema.orderAttachments).set({fileRecordId:other.stored.fileRecord.id}).where(eq(schema.orderAttachments.id,originalId));
      expect((await stale.review.go()).status).toBe(409);expect(await rows()).toHaveLength(0);
      if(mode!=='generated')await db.update(schema.orderAttachments).set({fileRecordId:recordId}).where(eq(schema.orderAttachments.id,originalId));
      const {sourceId,review}=await stage();
      // Fail the final handle-consumption write, after the version, native history and audit inserts.
      const trigger='qa_draft_'+randomUUID().replace(/-/g,'');
      const historyBefore=await history();
      // nextval survives rollback: it distinguishes our late failure from an earlier denial.
      await pool.query(`CREATE SEQUENCE ${trigger}_hits`);
      try{
        await pool.query(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM nextval('${trigger}_hits'); RAISE EXCEPTION 'synthetic final handle failure'; END $$`);
        await pool.query(`CREATE TRIGGER ${trigger} BEFORE UPDATE ON audit_logs FOR EACH ROW WHEN (OLD.id='${sourceId}') EXECUTE FUNCTION ${trigger}()`);
        expect((await review.go()).status).toBeGreaterThanOrEqual(400);
        expect((await pool.query(`SELECT is_called FROM ${trigger}_hits`)).rows[0].is_called).toBe(true);
        expect(await rows()).toHaveLength(0);expect(await history()).toEqual(historyBefore);
        expect((await db.select().from(schema.auditLogs).where(eq(schema.auditLogs.id,sourceId)))[0].newValues).toMatchObject({used:false});
        expect((await pool.query('SELECT id FROM audit_logs WHERE organization_id=$1 AND entity_type=$2 AND new_values->>\'lineItemId\'=$3',[org,'line_item_proof_version',lineItemId])).rows).toHaveLength(0);
      }finally{await pool.query(`DROP FUNCTION IF EXISTS ${trigger}() CASCADE`);await pool.query(`DROP SEQUENCE ${trigger}_hits`);}
      const fresh=await dispatchNativeGoFixture(branchApp,gateway,staff,'proofing.publishSingleDraft',{lineItemId,sourceId});
      await fresh.go().expect(200);replay=()=>fresh.go().expect(200);
    }
    const versions=await rows();expect(versions).toHaveLength(1);const [draft]=versions;
    expect(draft).toMatchObject({organizationId:org,orderId:f.order.id,lineItemId,createdByUserId:employee,status:'draft',versionNumber:1,sentAt:null,internalNotes:payload.internalNotes,customerMessage:payload.customerMessage});
    expect((await history()).find(e=>e.actionType==='proof_draft_created')?.metadata).toMatchObject({proofVersionId:draft.id,proofFileId:draft.proofFileId,manualSourceAttachmentId:mode==='generated'?null:originalId});
    const [artifact]=await db.select().from(schema.orderAttachments).where(eq(schema.orderAttachments.id,draft.proofFileId));
    expect(artifact).toMatchObject({orderId:f.order.id,orderLineItemId:lineItemId,role:'proof'});
    if(mode==='existing_attachment'){expect(artifact.id).not.toBe(originalId);expect(artifact.fileRecordId).toBe(recordId);expect(artifact.mimeType).toBe('image/png');}
    if(mode==='generated'){expect(artifact.id).not.toBe(originalId);expect(artifact.fileRecordId).not.toBe(recordId);expect(artifact.mimeType).toBe('application/pdf');}
    if(mode==='uploaded'){expect(artifact.id).toBe(originalId);expect(artifact.fileRecordId).toBe(recordId);}
    const [unchanged]=await db.select().from(schema.orderAttachments).where(eq(schema.orderAttachments.id,originalId));expect(unchanged).toMatchObject({fileRecordId:recordId,role:mode==='uploaded'?'proof':'artwork'});
    const artifactBytes=await request(branchApp).get(`/api/proofing/versions/${draft.id}/file/content`).expect(200);
    expect(Buffer.isBuffer(artifactBytes.body)).toBe(true);
    if(mode==='existing_attachment')expect((await sharp(artifactBytes.body).metadata()).format).toBe('png');else expect((await PDFDocument.load(artifactBytes.body)).getPageCount()).toBeGreaterThan(0);
    const audit=()=>db.select().from(schema.auditLogs).where(and(eq(schema.auditLogs.entityId,draft.id),eq(schema.auditLogs.organizationId,org)));
    const events=await history(),a=await audit();expect(a).toHaveLength(1);expect(a[0]).toMatchObject({entityType:'line_item_proof_version',actionType:'CREATE',userId:employee,newValues:{mode,lineItemId,versionNumber:1,status:'draft',proofFileId:artifact.id}});
    expect(events.map(e=>e.actionType).sort()).toEqual(['proof_draft_created',mode==='generated'?'proof_file_generated':'proof_file_uploaded'].sort());
    await replay();expect(await rows()).toEqual(versions);expect(await audit()).toEqual(a);expect(await history()).toEqual(events);
  }
},120000);

test('single proof and final artwork decisions share mounted HTTP, saved GO, reference guards and post-commit repair',async()=>{
  const {registerAssistantExecutionRoutes}=await import('../routes/assistantExecution.routes');
  const {staffOperationsFor}=await import('../operations');
  const {createCleanCapabilityGateway}=await import('../services/assistant/cleanCapabilityGateway');
  const {dispatchNativeGoFixture}=await import('./helpers/nativeGoFixture');
  const pass=(req:any,_res:any,next:any)=>{Object.assign(req,{organizationId:org,orgRole:'admin',user:{id:actor,role:'admin'}});next();};
  registerAssistantExecutionRoutes(app,{isAuthenticated:pass,tenantContext:pass});
  await db.insert(schema.organizationAiSettings).values({orgId:org,mode:'printershero_managed',isEnabled:true,assistantEnabled:true}).onConflictDoNothing();
  const single=await fixture(),operator={organizationId:org,userId:actor,organizationRole:'admin',permissions:['assistant.internal_staff']};
  const registry=staffOperationsFor(app),gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry});
  const stageSingle=await request(app).post(`/api/proofing/line-item/${single.line.id}/staged-render`).send({mode:'generated',pdfNotes:'Check the crop marks'}).expect(201);
  const handle={sourceId:stageSingle.body.data.sourceId,lineItemId:single.line.id};
  await expect(registry.preview('proofing.publishSingleDraft',{...operator,userId:randomUUID()},handle)).rejects.toThrow();
  const publish=await dispatchNativeGoFixture(app,gateway,operator,'proofing.publishSingleDraft',handle);await publish.go().expect(200);await publish.go().expect(200);
  const singles=await db.select().from(schema.lineItemProofVersions).where(eq(schema.lineItemProofVersions.lineItemId,single.line.id));expect(singles).toHaveLength(1);
  const cancel=await dispatchNativeGoFixture(app,gateway,operator,'proofing.cancelVersion',{proofVersionId:singles[0].id,reason:'Replace print notes'});await cancel.go().expect(200);await cancel.go().expect(200);
  expect((await db.select().from(schema.lineItemProofVersions).where(eq(schema.lineItemProofVersions.id,singles[0].id)))[0].status).toBe('cancelled');
  for(const mode of ['uploaded','existing_attachment'] as const){
    const body={mode,...(mode==='uploaded'?{proofFileId:singles[0].proofFileId}:{attachmentId:singles[0].proofFileId}),pdfNotes:`New ${mode} instructions`};
    const staged=await request(app).post(`/api/proofing/line-item/${single.line.id}/staged-render`).send(body).expect(201);
    const review=await dispatchNativeGoFixture(app,gateway,operator,'proofing.publishSingleDraft',{lineItemId:single.line.id,sourceId:staged.body.data.sourceId});await review.go().expect(200);
    const versions=await db.select().from(schema.lineItemProofVersions).where(eq(schema.lineItemProofVersions.lineItemId,single.line.id));const draft=versions.find(v=>v.status==='draft')!;expect(draft.proofFileId).not.toBe(singles[0].proofFileId);
    await request(app).post(`/api/proofing/versions/${draft.id}/cancel`).send({reason:'Replaced by operator'}).expect(200);
  }

  const {registerPrepressFileRoutes}=await import('../routes/prepressFiles.routes');
  registerPrepressFileRoutes(app,{isAuthenticated:pass,tenantContext:pass,assertInternalUser:()=>true});
  const input={lineItemId:single.line.id,sourceKind:'order_attachment',sourceId:single.stored.linkedRecord.id,tag:'final_print',artworkSide:'front'};
  const assigned=await dispatchNativeGoFixture(app,gateway,operator,'prepress.assignCustomerArtwork',input);await assigned.go().expect(200);await assigned.go().expect(200);
  const nativeAssign=await request(app).post(`/api/prepress/line-item/${single.line.id}/assign-customer-artwork`).send(input).expect(200);expect(nativeAssign.body.data.created).toBe(false);
  const fileId=nativeAssign.body.data.file.id;expect(nativeAssign.body.data.file.fileRecordId).toBe(single.stored.fileRecord.id);
  const stagedCopy=await request(app).post(`/api/prepress/line-item/${single.line.id}/staged-production-copy`).send(input).expect(201);
  const promoted=await dispatchNativeGoFixture(app,gateway,operator,'prepress.promoteCustomerArtwork',{...input,copyId:stagedCopy.body.data.copyId});await promoted.go().expect(200);await promoted.go().expect(200);
  const nativePromotion=await request(app).post(`/api/prepress/line-item/${single.line.id}/promote-customer-artwork`).send(input).expect(200);expect(nativePromotion.body.data.created).toBe(false);expect(nativePromotion.body.data.file.fileRecordId).not.toBe(single.stored.fileRecord.id);
  await expect(registry.preview('prepress.assignCustomerArtwork',operator,{...input,lineItemId:randomUUID()})).rejects.toThrow();
  const inventory=await registry.readWithReceipt('prepress.fileInventory',operator,{lineItemId:single.line.id});expect(JSON.stringify(inventory.data)).not.toMatch(/storagePath|storageKey|signedUrl|supabase|fileUrl/);
  expect((await request(app).get(`/api/prepress/line-item/${single.line.id}/files`).expect(200)).body.data.finals).toHaveLength(2);
  expect(await registry.read('prepress.fileDownload',operator,{fileId})).toMatchObject({hasStorageReference:true});
  const verify=jest.spyOn(storageRegistry.getAdapter('local_filesystem'),'verifyObject').mockRejectedValueOnce(new Error('Synthetic provider outage'));
  try {const failure=await request(app).post(`/api/prepress/line-item/${single.line.id}/staged-production-copy`).send({...input,tag:'alternate'});expect(failure.status).toBeGreaterThanOrEqual(400);expect(failure.body.data).toBeUndefined();}finally{verify.mockRestore();}
  await expect(registry.read('prepress.jobFileDownload',operator,{fileId,jobId:randomUUID()})).rejects.toThrow();
  const repair=await dispatchNativeGoFixture(app,gateway,operator,'prepress.repairPreview',{fileId});await repair.go().expect(200);await repair.go().expect(200);
  await db.update(schema.orderLineItems).set({workflowState:'completed'}).where(eq(schema.orderLineItems.id,single.line.id));
  await expect(registry.preview('prepress.removeFinal',{...operator,organizationRole:'manager'},{fileId,reason:'Use verified copy'})).rejects.toMatchObject({status:403});
  await expect(registry.preview('prepress.removeFinal',operator,{fileId})).rejects.toMatchObject({status:400});
  const retired=await dispatchNativeGoFixture(app,gateway,operator,'prepress.removeFinal',{fileId,reason:'Use verified copy'});await retired.go().expect(200);await retired.go().expect(200);
  expect((await request(app).post(`/api/prepress/files/${fileId}/remove`).send({reason:'Use verified copy'}).expect(200)).body.data.alreadyRemoved).toBe(true);
  expect((await db.select().from(schema.fileRecords).where(eq(schema.fileRecords.id,single.stored.fileRecord.id)))).toHaveLength(1);

}, 120000);
test("upload failure publishes no version and the same request can safely retry", async () => {
  const f = await fixture(), key = randomUUID();
  const failure = jest.spyOn(storageRegistry.getAdapter("local_filesystem"), "putObject").mockRejectedValueOnce(new Error("Synthetic storage upload unavailable"));
  const response = await generate(f.line.id, key); expect(response.status).toBe(500);
  expect(response.body.error).toContain("Synthetic storage upload unavailable"); failure.mockRestore();
  expect(await db.select().from(schema.lineItemProofVersions).where(eq(schema.lineItemProofVersions.lineItemId, f.line.id))).toHaveLength(0);
  expect((await generate(f.line.id, key)).status).toBe(200);
}, 120000);
test("missing original blocks readiness/readback and send without mutating proof history", async () => {
  const f = await fixture(), created = await generate(f.line.id); expect(created.status).toBe(200);
  const version = created.body.data.proofVersion;
  const [attachment] = await db.select().from(schema.orderAttachments).where(eq(schema.orderAttachments.id, version.proofFileId));
  const [placement] = await db.select().from(schema.storagePlacements).where(and(eq(schema.storagePlacements.fileRecordId, attachment.fileRecordId!), eq(schema.storagePlacements.placementState, "active")));
  await unlink(resolveLocalStoragePath(placement.localPathRef!));
  const metadata = await request(app).get(`/api/proofing/versions/${version.id}/file`);
  expect(metadata.body.data.available).toBe(false);
  expect((await request(app).get(metadata.body.data.authenticatedUrl)).status).toBe(409);
  await expect(db.transaction(tx => proofing.markProofVersionSent(tx, { organizationId: org, proofVersionId: version.id, actorUserId: actor }))).rejects.toMatchObject({ code: "PROOF_FILE_UNAVAILABLE" });
  const [saved] = await db.select().from(schema.lineItemProofVersions).where(eq(schema.lineItemProofVersions.id, version.id));
  expect(saved.status).toBe("draft");
}, 120000);


async function manualPdf(f: Awaited<ReturnType<typeof fixture>>, pages = 1) {
  const document = await PDFDocument.create();
  for (let page = 1; page <= pages; page++) document.addPage([2592, 576]).drawText(`Synthetic manual artwork proof, page ${page}`);
  const buffer = Buffer.from(await document.save());
  return storageApplicationService.finalizeUpload({ organizationId: org, createdByUserId: actor,
    resource: { organizationId: org, resourceType: "order", resourceId: f.order.id, lineItemId: f.line.id },
    source: { kind: "buffer", buffer, originalFilename: "manual-proof.pdf", mimeType: "application/pdf" },
    persistLink: async (tx, stored) => (await tx.insert(schema.orderAttachments).values({ orderId: f.order.id, orderLineItemId: f.line.id,
      fileRecordId: stored.fileRecord.id, fileName: "manual-proof.pdf", fileUrl: stored.legacyFileUrl, relativePath: stored.legacyRelativePath,
      storageProvider: stored.legacyStorageProvider, fileSize: buffer.length, mimeType: "application/pdf", role: "proof", side: "na" }).returning())[0],
  });
}

test("manual draft upload, PDF notes, immutable draft editing and duplicate retries persist exact readback", async () => {
  const f = await fixture(), uploaded = await manualPdf(f), key = randomUUID();
  const payload = { mode: "uploaded", proofFileId: uploaded.linkedRecord.id, pdfNotes: "Check the contour cut before approval.",
    customerMessage: "Please approve placement.", internalNotes: "Staff-only instruction" };
  const create = () => request(app).post(`/api/proofing/line-item/${f.line.id}/versions`).set("Idempotency-Key", key).send(payload);
  const [created, replay] = await Promise.all([create(), create()]);
  expect({ status: created.status, error: created.body.error }).toEqual({ status: 200, error: undefined });
  expect(replay.body.data.proofVersion.id).toBe(created.body.data.proofVersion.id);
  const first = created.body.data.proofVersion;
  const original = await proofing.readProofVersionFile(db, { organizationId: org, proofVersionId: first.id });
  expect((await PDFDocument.load(original.buffer)).getPageCount()).toBe(2);
  await writeFile("node_modules/.cache/proofing-notes.pdf", original.buffer);
  const { extractMachineReadablePdfText } = await import("../services/pdfDocumentText");
  const text = (await extractMachineReadablePdfText(original.buffer)).text;
  expect(text).toContain("Check the contour cut"); expect(text).not.toContain("Staff-only instruction"); expect(text).not.toContain("Please approve placement");
  const truth = await proofing.resolveLineItemProofingTruth(db, { organizationId: org, lineItemId: f.line.id });
  expect(truth.currentActionableProofVersion).toMatchObject({ pdfNotes: payload.pdfNotes, customerMessage: payload.customerMessage, internalNotes: payload.internalNotes, manualSourceAttachmentId: uploaded.linkedRecord.id });
  const revision = await request(app).post(`/api/proofing/line-item/${f.line.id}/versions`).set("Idempotency-Key", randomUUID()).send({ ...payload,
    revisesProofVersionId: first.id, expectedUpdatedAt: truth.currentActionableProofVersion!.updatedAt, pdfNotes: "Updated PDF notes" });
  expect({ status: revision.status, error: revision.body.error }).toEqual({ status: 200, error: undefined });
  expect(revision.body.data.proofVersion.versionNumber).toBe(2);
  const revised = await proofing.readProofVersionFile(db, { organizationId: org, proofVersionId: revision.body.data.proofVersion.id });
  const revisedText = (await extractMachineReadablePdfText(revised.buffer)).text;
  expect(revisedText).toContain("Updated PDF notes"); expect(revisedText).not.toContain("Check the contour cut");
  expect((await proofing.readProofVersionFile(db, { organizationId: org, proofVersionId: first.id })).buffer.equals(original.buffer)).toBe(true);
  const stale = await request(app).post(`/api/proofing/line-item/${f.line.id}/versions`).set("Idempotency-Key", randomUUID()).send({ ...payload, revisesProofVersionId: first.id, expectedUpdatedAt: first.updatedAt });
  expect(stale.status).toBe(409);
  expect(await db.select().from(schema.lineItemProofVersions).where(eq(schema.lineItemProofVersions.lineItemId, f.line.id))).toHaveLength(2);
}, 120000);

test("proof delivery failure is persisted separately; exact-version retry is duplicate safe and historical artifacts stay readable", async () => {
  const f = await fixture(), created = await generate(f.line.id); expect(created.status).toBe(200);
  const version = created.body.data.proofVersion;
  const { emailService } = await import("../emailService");
  const transport = jest.spyOn(emailService, "sendEmail").mockRejectedValueOnce((await import("../services/invoiceEmailDeliveryFailure")).markInvoiceEmailDeliveryFailure(new Error("Synthetic provider refused delivery"), "retryable"));
  const key = randomUUID();
  const sent = await request(app).post(`/api/proofing/versions/${version.id}/send`).set("Idempotency-Key", key).send({ sentToEmail: "qa@example.test" });
  expect(sent.status).toBe(200); expect(sent.body.data.delivery).toMatchObject({ status: "failed", retryable: true });
  const truth = await proofing.resolveLineItemProofingTruth(db, { organizationId: org, lineItemId: f.line.id });
  expect(truth.currentActionableProofVersion).toMatchObject({ id: version.id, status: "awaiting_response", delivery: { status: "failed" } });
  const [beforeRetry] = await db.select().from(schema.lineItemProofVersions).where(eq(schema.lineItemProofVersions.id, version.id));
  const retryKey = randomUUID(); transport.mockResolvedValue("synthetic-accepted");
  const sendAgain = () => request(app).post(`/api/proofing/versions/${version.id}/resend`).set("Idempotency-Key", retryKey).send({ sentToEmail: "qa@example.test" });
  const retries = await Promise.all([sendAgain(), sendAgain()]);
  expect(retries.map(result => result.status).sort()).toEqual([200, 409]);
  expect(transport).toHaveBeenCalledTimes(2);
  const [afterRetry] = await db.select().from(schema.lineItemProofVersions).where(eq(schema.lineItemProofVersions.id, version.id)); expect(afterRetry).toEqual(beforeRetry);
  const changedNotes = await request(app).post(`/api/proofing/versions/${version.id}/resend`).set("Idempotency-Key", randomUUID()).send({ sentToEmail: "qa@example.test", customerMessage: "Mutate sent approval notes" });
  expect(changedNotes.status).toBe(409); expect(transport).toHaveBeenCalledTimes(2);
  expect((await proofing.resolveLineItemProofingTruth(db, { organizationId: org, lineItemId: f.line.id })).currentActionableProofVersion?.delivery?.status).toBe("accepted");
  const revision = await generate(f.line.id);
  expect(revision.status).toBe(200);
  expect(revision.body.data.proofVersion).toMatchObject({ status: "draft", customerVersionNumber: null });
  expect((await proofing.readProofVersionFile(db, { organizationId: org, proofVersionId: version.id })).buffer.length).toBeGreaterThan(0);
  transport.mockRestore();
}, 120000);

test("only deliberate release counts customer proof versions and earlier approval links survive", async () => {
  const f = await fixture();
  const original = await manualPdf(f, 2), replacement = await manualPdf(f);
  const list = () => db.select().from(schema.lineItemProofVersions).where(eq(schema.lineItemProofVersions.lineItemId, f.line.id));
  for (const reason of ["artwork_saved", "artwork_deleted", "line_item_saved"] as const) {
    await db.transaction(tx => proofing.autoSyncCanonicalProofForLineItem(tx, { organizationId: org, lineItemId: f.line.id, actorUserId: actor, reason }));
    await request(app).get(`/api/proofing/line-item/${f.line.id}`).expect(200);
    expect(await list()).toEqual([]);
  }
  const legacy = await db.insert(schema.lineItemProofVersions).values([
    { organizationId: org, lineItemId: f.line.id, orderId: f.order.id, proofFileId: original.linkedRecord.id,
      versionNumber: 1, status: "superseded", createdByUserId: actor, internalNotes: "Auto-synced from persisted artwork (artwork_saved)" },
    { organizationId: org, lineItemId: f.line.id, orderId: f.order.id, proofFileId: replacement.linkedRecord.id,
      versionNumber: 2, status: "draft", createdByUserId: actor, internalNotes: "Auto-synced from persisted artwork (artwork_saved)" },
  ]).returning();
  await db.insert(schema.proofVersionLineItems).values(legacy.map(version => ({ organizationId: org, orderId: f.order.id,
    lineItemId: f.line.id, proofVersionId: version.id })));
  const { emailService } = await import("../emailService");
  const transport = jest.spyOn(emailService, "sendEmail").mockResolvedValue("synthetic-accepted");
  const send = (id: string, key = randomUUID()) => request(app).post(`/api/proofing/versions/${id}/send`)
    .set("Idempotency-Key", key).send({ sentToEmail: "proof-reviewer@example.test" });
  const detail = async () => (await request(app).get(`/api/proofing/line-item/${f.line.id}`).expect(200)).body.data;
  try {
    const legacyDetail = await detail();
    expect(legacyDetail.currentActionableProofVersion).toBeNull();
    expect(legacyDetail.proofVersionHistory.map((version: {id: string}) => version.id)).toEqual([legacy[1].id, legacy[0].id]);
    await send(legacy[1].id).expect(409);
    expect(transport).not.toHaveBeenCalled();
    const prepare = async (previous?: { id: string; updatedAt: string }) => {
      const response = await request(app).post(`/api/proofing/line-item/${f.line.id}/versions`).set("Idempotency-Key", randomUUID())
        .send({ mode: "uploaded", proofFileId: replacement.linkedRecord.id,
          ...(previous && { revisesProofVersionId: previous.id, expectedUpdatedAt: previous.updatedAt }) }).expect(200);
      const draft = response.body.data.proofVersion;
      expect(draft).toMatchObject({ status: "draft", customerVersionNumber: null });
      return draft;
    };
    const firstDraft = await prepare();
    const secondDraft = await prepare(firstDraft);
    const sendable = await prepare(secondDraft);
    expect((await detail()).currentActionableProofVersion).toMatchObject({ id: sendable.id, staffCreatedDraft: true, customerVersionNumber: null });
    expect((await list()).every(version => version.sentAt === null)).toBe(true);
    await send(secondDraft.id).expect(409);
    await send(sendable.id).expect(200);
    const token = transport.mock.calls[0][1].html?.match(/\/portal\/proof\/([A-Za-z0-9_-]+)/)?.[1];
    if (!token) throw new Error("Controlled delivery did not include an approval link");
    const portal = () => request(app).get(`/api/portal/proof/${token}`).expect(200);
    expect((await portal()).body.data.proofVersion).toMatchObject({ id: sendable.id, versionNumber: 1 });
    const firstAttachment = (await portal()).body.data.attachments[0];
    expect(firstAttachment.id).toBe(sendable.proofFileId);
    const firstFile = await proofing.readProofVersionFile(db, { organizationId: org, proofVersionId: sendable.id });
    expect((await PDFDocument.load(firstFile.buffer)).getPageCount()).toBe(1);
    await send(sendable.id).expect(409);
    expect(transport).toHaveBeenCalledTimes(1);
    const next = await prepare();
    expect((await portal()).body.data.proofVersion.versionNumber).toBe(1);
    await send(next.id).expect(200);
    expect(transport).toHaveBeenCalledTimes(2);
    const released = (await list()).filter(version => version.sentAt);
    expect(released.map(version => [version.id, version.customerVersionNumber])).toEqual(expect.arrayContaining([[sendable.id, 1], [next.id, 2]]));
    expect(released).toHaveLength(2);
    expect((await portal()).body.data.proofVersion).toMatchObject({ id: sendable.id, versionNumber: 1 });
    expect((await portal()).body.data.attachments[0]).toEqual(firstAttachment);
    expect((await proofing.readProofVersionFile(db, { organizationId: org, proofVersionId: sendable.id })).buffer).toEqual(firstFile.buffer);
    expect((await list()).find(version => version.id === legacy[0].id)).toMatchObject({ status: "superseded", sentAt: null });
  } finally {
    transport.mockRestore();
  }
}, 120000);

test("a previously released internal label and its customer decision survive a new release", async () => {
  const f = await fixture();
  const original = (await generate(f.line.id).expect(200)).body.data.proofVersion;
  const { createProofAccessToken } = await import("../services/proofAccessTokenService");
  const { rawToken } = await db.transaction(async tx => {
    await proofing.markProofVersionSent(tx, { organizationId: org, proofVersionId: original.id, actorUserId: actor });
    await tx.update(schema.lineItemProofVersions).set({ customerVersionNumber: null, versionNumber: 4 })
      .where(eq(schema.lineItemProofVersions.id, original.id));
    return createProofAccessToken(tx, { organizationId: org, lineItemId: f.line.id, proofVersionId: original.id,
      expiresAt: new Date(Date.now() + 3600000), createdBy: actor });
  });
  await db.transaction(tx => proofing.recordProofResponse(tx, { organizationId: org, proofVersionId: original.id, actorUserId: actor, decision: "approved" }));
  const portal = () => request(app).get(`/api/portal/proof/${rawToken}`).expect(200);
  const before = (await portal()).body.data;
  expect(before.proofVersion).toMatchObject({ id: original.id, versionNumber: 4 });
  const revision = (await generate(f.line.id).expect(200)).body.data.proofVersion;
  const result = await db.transaction(tx => proofing.markProofVersionSent(tx, { organizationId: org, proofVersionId: revision.id, actorUserId: actor }));
  expect(result.proofVersion.customerVersionNumber).toBe(5);
  const after = (await portal()).body.data;
  expect(after.proofVersion).toEqual(before.proofVersion);
  expect(after.attachments).toEqual(before.attachments);
  expect((await proofing.resolveLineItemProofingTruth(db, { organizationId: org, lineItemId: f.line.id })).proofDecisionHistory)
    .toContainEqual(expect.objectContaining({ proofVersionId: original.id, decision: "approved" }));
}, 120000);

test("unknown email outcome prevents duplicate notification and tenant-scoped file access remains protected", async () => {
  const f = await fixture(), created = await generate(f.line.id); const version = created.body.data.proofVersion;
  const { emailService } = await import("../emailService");
  const transport = jest.spyOn(emailService, "sendEmail").mockRejectedValueOnce(new Error("ETIMEDOUT"));
  const response = await request(app).post(`/api/proofing/versions/${version.id}/send`).send({ sentToEmail: "qa@example.test" });
  expect(response.body.data.delivery).toMatchObject({ status: "unknown", retryable: false });
  expect((await request(app).post(`/api/proofing/versions/${version.id}/resend`).send({ sentToEmail: "qa@example.test" })).status).toBe(409);
  expect(transport).toHaveBeenCalledTimes(1); transport.mockRestore();
  expect((await request(app).get(`/api/proofing/versions/${version.id}/file`).set("x-test-org", randomUUID())).status).toBe(404);
  expect((await request(app).get(`/api/proofing/versions/${version.id}/file`).set("x-unauthenticated", "1")).status).toBe(401);
}, 120000);

test("Order line heading changes invalidate proof once and acknowledge the resulting revision", async () => {
  const f = await fixture();
  const orderApp = express();
  orderApp.use(express.json());
  const pass: express.RequestHandler = (req, _res, next) => {
    Object.assign(req, { user: { id: actor, role: "admin", accountType: "INTERNAL_USER" }, organizationId: org, orgRole: "admin" });
    next();
  };
  const { registerOrderRoutes } = await import("../routes/orders.routes");
  await registerOrderRoutes(orderApp, { isAuthenticated: pass, tenantContext: pass, isAdmin: pass, isAdminOrOwner: pass });
  const path = `/api/order-line-items/${f.line.id}`;
  const readLine = async () => (await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.id, f.line.id)))[0];
  const readProof = async (id: string) => (await db.select().from(schema.lineItemProofVersions).where(eq(schema.lineItemProofVersions.id, id)))[0];
  const superseded = () => db.select().from(schema.orderAuditLog).where(and(
    eq(schema.orderAuditLog.orderLineItemId, f.line.id), eq(schema.orderAuditLog.actionType, "proof_superseded"),
  ));

  await request(orderApp).patch(path).send({ customTitle: "Original heading" }).expect(200);
  const draft = (await generate(f.line.id).expect(200)).body.data.proofVersion;
  await request(orderApp).patch(path).send({ customTitle: "Original heading" }).expect(200);
  expect((await readProof(draft.id)).status).toBe("draft");
  expect(await superseded()).toHaveLength(0);

  const rename = { customTitle: "Revised heading", expectedUpdatedAt: (await readLine()).updatedAt.toISOString() };
  const saved = await request(orderApp).patch(path).send(rename).expect(200);
  const row = await readLine();
  expect(saved.body).toMatchObject({ specsJson: { customTitle: rename.customTitle }, updatedAt: row.updatedAt.toISOString() });
  expect((await readProof(draft.id)).status).toBe("superseded");
  expect(await superseded()).toMatchObject([{ metadata: { proofVersionId: draft.id, reason: "line_item_saved" } }]);
  await request(orderApp).patch(path).send(rename).expect(409);
  expect(await readLine()).toEqual(row);
  expect(await superseded()).toHaveLength(1);

  const approved = (await generate(f.line.id).expect(200)).body.data.proofVersion;
  await db.transaction(tx => proofing.markProofVersionSent(tx, { organizationId: org, proofVersionId: approved.id, actorUserId: actor }));
  await db.transaction(tx => proofing.recordProofResponse(tx, { organizationId: org, proofVersionId: approved.id, actorUserId: actor, decision: "approved" }));
  const beforeClear = await readLine();
  expect(beforeClear.approvedProofVersionId).toBe(approved.id);
  const cleared = await request(orderApp).patch(path).send({ customTitle: "", expectedUpdatedAt: beforeClear.updatedAt.toISOString() }).expect(200);
  const current = await readLine();
  expect(current.specsJson).not.toHaveProperty("customTitle");
  expect(current.approvedProofVersionId).toBeNull();
  expect(cleared.body).toMatchObject({ updatedAt: current.updatedAt.toISOString(), workflowState: current.workflowState, approvedProofVersionId: null });
  expect((await readProof(approved.id)).status).toBe("approved");
  expect(await db.select().from(schema.lineItemProofApprovals).where(eq(schema.lineItemProofApprovals.proofVersionId, approved.id))).toHaveLength(1);
  expect(await superseded()).toHaveLength(1);
}, 120000);

test("canonical source replacement preserves originals and proofs, excludes old source and rejects stale or cross-tenant revisions", async () => {
  const f = await fixture(), proof = await generate(f.line.id); expect(proof.status).toBe(200);
  await db.transaction(tx => proofing.markProofVersionSent(tx, { organizationId: org, proofVersionId: proof.body.data.proofVersion.id, actorUserId: actor }));
  await db.transaction(tx => proofing.recordProofResponse(tx, { organizationId: org, proofVersionId: proof.body.data.proofVersion.id, actorUserId: actor, decision: "approved" }));
  const [prior] = await db.select().from(schema.lineItemArtwork).where(eq(schema.lineItemArtwork.lineItemId, f.line.id));
  const { canonicalArtworkWriteService } = await import("../services/artwork/CanonicalArtworkWriteService");
  const buffer = await sharp({ create: { width: 48, height: 24, channels: 3, background: "blue" } }).png().toBuffer();
  const replacement = await storageApplicationService.finalizeUpload({ organizationId: org, createdByUserId: actor,
    resource: { organizationId: org, resourceType: "order", resourceId: f.order.id, lineItemId: f.line.id },
    source: { kind: "buffer", buffer, originalFilename: "replacement.png", mimeType: "image/png" },
    persistLink: async (tx, stored) => {
      const art = await canonicalArtworkWriteService.attachSourceArtwork({ tx, organizationId: org, orderId: f.order.id, lineItemId: f.line.id,
        fileRecordId: stored.fileRecord.id, replacesArtworkId: prior.id, actorUserId: actor, side: "front", allocationQuantity: 1 });
      await tx.insert(schema.orderAttachments).values({ orderId: f.order.id, orderLineItemId: f.line.id, fileRecordId: stored.fileRecord.id,
        fileName: "replacement.png", mimeType: "image/png", fileUrl: stored.legacyFileUrl, relativePath: stored.legacyRelativePath, storageProvider: stored.legacyStorageProvider, role: "artwork", side: "front" });
      return art;
    },
  });
  const saved = await db.select().from(schema.lineItemArtwork).where(eq(schema.lineItemArtwork.lineItemId, f.line.id));
  expect(saved).toHaveLength(2); expect(saved.find(row => row.id === prior.id)?.status).toBe("superseded");
  const [lineAfterRevision] = await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.id, f.line.id)); expect(lineAfterRevision.approvedProofVersionId).toBeNull();
  const [historicalProof] = await db.select().from(schema.lineItemProofVersions).where(eq(schema.lineItemProofVersions.id, proof.body.data.proofVersion.id)); expect(historicalProof.status).toBe("approved");
  expect(await db.select().from(schema.lineItemProofApprovals).where(eq(schema.lineItemProofApprovals.proofVersionId, historicalProof.id))).toHaveLength(1);

  expect(replacement.linkedRecord).toMatchObject({ role: "customer_source", status: "current", parentArtworkId: prior.id, supersedesArtworkId: prior.id });
  const sources = await proofing.listEligibleProofArtworkSources(db, { organizationId: org, lineItemId: f.line.id });
  expect(sources).toHaveLength(1); expect(sources[0].canonicalArtworkId).toBe(replacement.linkedRecord.id);
  expect((await proofing.readProofVersionFile(db, { organizationId: org, proofVersionId: proof.body.data.proofVersion.id })).buffer.length).toBeGreaterThan(0);
  await expect(db.transaction(tx => canonicalArtworkWriteService.attachSourceArtwork({ tx, organizationId: org, orderId: f.order.id, lineItemId: f.line.id, fileRecordId: f.stored.fileRecord.id, replacesArtworkId: prior.id }))).rejects.toMatchObject({ statusCode: 409 });
  await expect(db.transaction(tx => canonicalArtworkWriteService.attachSourceArtwork({ tx, organizationId: randomUUID(), orderId: f.order.id, lineItemId: f.line.id, fileRecordId: replacement.fileRecord.id, replacesArtworkId: replacement.linkedRecord.id }))).rejects.toMatchObject({ statusCode: 404 });
}, 120000);

test("Proofing returns to Design with canonical ownership, instructions and preserved historical proof artifacts", async () => {
  const f = await fixture(), created = await generate(f.line.id); expect(created.status).toBe(200);
  await db.insert(schema.productionJobs).values({ organizationId: org, orderId: f.order.id, lineItemId: f.line.id, stationKey: "prepress", stepKey: "proofing", status: "queued" });
  const [owner] = await db.select().from(schema.productionJobs).where(eq(schema.productionJobs.lineItemId, f.line.id));
  await db.update(schema.orderLineItems).set({ workflowState: "awaiting_proof_approval", designStatus: "design_complete" }).where(eq(schema.orderLineItems.id, f.line.id));
  const { returnUpstreamInTransaction } = await import("../services/returnUpstreamService");
  const result = await db.transaction(tx => returnUpstreamInTransaction(tx, { organizationId: org, actorUserId: actor, lineItemId: f.line.id, destination: "design",
    reason: "Revise contour artwork", expectedWorkflowState: "awaiting_proof_approval", expectedOwnerJobId: owner.id, expectedUpdatedAt: f.line.updatedAt.toISOString() }));
  expect(result.transition.toState).toBe("needs_design"); expect(result.transition.activeOwnerStationKey).toBe("design");
  expect((await proofing.readProofVersionFile(db, { organizationId: org, proofVersionId: created.body.data.proofVersion.id })).buffer.length).toBeGreaterThan(0);
  const [saved] = await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.id, f.line.id)); expect(saved.approvedProofVersionId).toBeNull();
}, 120000);

test("renders v1, v1, v2 through staff Send, intentional Resend, and a distinct revision", async () => {
  const { spawn } = await import("node:child_process");
  const f = await fixture();
  const firstPdf = await manualPdf(f, 1), revisedPdf = await manualPdf(f, 2);
  const prepare = async (fileId: string, previous?: { id: string; updatedAt: string }) => {
    const outcome = await request(app).post("/api/proofing/line-item/" + f.line.id + "/versions")
      .set("Idempotency-Key", randomUUID())
      .send({ mode: "uploaded", proofFileId: fileId, pdfNotes: "Synthetic draft iteration " + randomUUID(),
        ...(previous && { revisesProofVersionId: previous.id, expectedUpdatedAt: previous.updatedAt }) }).expect(200);
    expect(outcome.body.data.proofVersion).toMatchObject({ status: "draft", customerVersionNumber: null });
    return outcome.body.data.proofVersion;
  };
  const first = await prepare(firstPdf.linkedRecord.id);
  const second = await prepare(firstPdf.linkedRecord.id, first);
  await prepare(firstPdf.linkedRecord.id, second);

  const { emailService } = await import("../emailService");
  const transport = jest.spyOn(emailService, "sendEmail").mockResolvedValue("offline-accepted");
  const previousOrigin = process.env.APP_URL;
  process.env.APP_URL = "http://127.0.0.1:4247";
  app.get("/api/orders/" + f.order.id, (_req, res) => res.json(f.order));
  app.get("/api/orders/" + f.order.id + "/proof-recipients", (_req, res) => res.json({ success: true, data: { defaultRecipient: null, contacts: [
    { id: "fixture-reviewer", name: "Fixture reviewer", email: "proof-qa@example.invalid" },
  ] } }));
  app.get("/__proof_email_fixture/deliveries", (_req, res) =>
    res.json(transport.mock.calls.map(([, message]) => ({ to: message.to, subject: message.subject, html: message.html }))));
  app.post("/__proof_email_fixture/prepare-revision", async (_req, res) => {
    try {
      const firstRevision = await prepare(revisedPdf.linkedRecord.id);
      const secondRevision = await prepare(revisedPdf.linkedRecord.id, firstRevision);
      await prepare(revisedPdf.linkedRecord.id, secondRevision);
      res.json({ ready: true });
    } catch (err) { res.status(500).json({ error: String(err) }); }
  });
  const listener = app.listen(0, "127.0.0.1");
  try {
    await new Promise<void>((resolve, reject) => { listener.once("listening", resolve); listener.once("error", reject); });
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error("Disposable proof listener missing");
    const child = spawn(process.execPath, ["e2e/local-proof-files/proof-email-regression.mjs", String(address.port), f.line.id],
      { cwd: process.cwd(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let log = "";
    child.stdout.on("data", chunk => { log += chunk; });
    child.stderr.on("data", chunk => { log += chunk; });
    const result = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
    const safeLog = log.replace(/\/portal\/proof\/[A-Za-z0-9_-]+/g, "/portal/proof/[redacted]");
    if (result !== 0) throw new Error(safeLog);
    console.info(safeLog.trim());
    expect(transport).toHaveBeenCalledTimes(3);
    const sent = await db.select().from(schema.lineItemProofVersions).where(eq(schema.lineItemProofVersions.lineItemId, f.line.id));
    expect(sent.filter(row => row.sentAt).map(row => row.customerVersionNumber).sort()).toEqual([1, 2]);
    const audit = await db.select({ entityName: schema.auditLogs.entityName, description: schema.auditLogs.description })
      .from(schema.auditLogs).where(and(eq(schema.auditLogs.organizationId, org), eq(schema.auditLogs.entityType, "line_item_proof_version")));
    expect(audit.filter(row => /^(Sent proof version|Resent proof notification)/.test(row.description ?? ""))).toEqual(expect.arrayContaining([
      { entityName: "Proof v1", description: "Sent proof version 1 for review" },
      { entityName: "Proof v1", description: "Resent proof notification for version 1" },
      { entityName: "Proof v2", description: "Sent proof version 2 for review" },
    ]));
  } finally {
    transport.mockRestore();
    if (previousOrigin === undefined) delete process.env.APP_URL; else process.env.APP_URL = previousOrigin;
    await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  }
}, 210000);


test("generates a proof after assigning artwork sides in the staff modal without changing allocation", async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { PDFName, PDFRawStream, decodePDFRawStream, rgb } = await import("pdf-lib");
  const { fileDerivativeRepository } = await import("../storage/fileDerivative.repo");
  const { registerOrderLineItemFileRoutes } = await import("../routes/orderLineItemFiles.routes");
  const { registerOrderRoutes } = await import("../routes/orders.routes");
  const { extractMachineReadablePdfText } = await import("../services/pdfDocumentText");
  const pass: express.RequestHandler = (req, _res, next) => {
    Object.assign(req, { user: { id: actor, role: "admin", accountType: "INTERNAL_USER" }, organizationId: org, orgRole: "admin" });
    next();
  };
  const guards = {
    isAuthenticated: pass, tenantContext: pass, isAdmin: pass, isAdminOrOwner: pass,
    platformIsAdmin: pass, assertInternalUser: () => true,
  };
  registerOrderLineItemFileRoutes(app, guards);

  const makeCase = async (mode: "same" | "separate" | "single") => {
    const f = await fixture();
    const lineId = f.line.id;
    const orderId = f.order.id;
    await db.delete(schema.lineItemArtwork).where(eq(schema.lineItemArtwork.lineItemId, lineId));
    await db.delete(schema.orderAttachments).where(eq(schema.orderAttachments.orderLineItemId, lineId));
    const double = mode !== "single";
    await db.update(schema.orderLineItems).set({
      width: "36", height: "8", quantity: 9100,
      optionSelectionsJson: { schemaVersion: 2, selected: { printSides: { value: double ? "double" : "single",
        label: double ? "Double-Sided" : "Single-Sided" } } },
    }).where(eq(schema.orderLineItems.id, lineId));
    const addArtwork = async (name: string, side: "front" | "na", color: [number, number, number]) => {
      const quantity = mode === "separate" ? 9100 : null;
      const groupId = mode === "separate" ? "proof-sides-fixture" : null;
      const resource = { organizationId: org, resourceType: "order" as const, resourceId: orderId, lineItemId: lineId };
      const doc = await PDFDocument.create();
      doc.addPage([2592, 576]).drawRectangle({ x: 0, y: 0, width: 2592, height: 576, color: rgb(color[0] / 255, color[1] / 255, color[2] / 255) });
      const buffer = Buffer.from(await doc.save());
      const preview = await sharp({ create: { width: 72, height: 16, channels: 3, background: { r: color[0], g: color[1], b: color[2] } } }).png().toBuffer();
      const previewStored = await storageApplicationService.finalizeUpload({
        organizationId: org, createdByUserId: actor, resource,
        source: { kind: "buffer", buffer: preview, originalFilename: name + ".png", mimeType: "image/png" },
        persistLink: async () => null,
      });
      const original = await storageApplicationService.finalizeUpload({
        organizationId: org, createdByUserId: actor, resource,
        source: { kind: "buffer", buffer, originalFilename: name, mimeType: "application/pdf" },
        persistLink: async (tx, stored) => {
          const [attachment] = await tx.insert(schema.orderAttachments).values({
            orderId, orderLineItemId: lineId, fileRecordId: stored.fileRecord.id, fileName: name, mimeType: "application/pdf",
            fileUrl: stored.legacyFileUrl, relativePath: stored.legacyRelativePath, storageProvider: stored.legacyStorageProvider,
            fileSize: buffer.length, role: "artwork", side, productionQuantity: quantity, productionGroupId: groupId,
          }).returning();
          await tx.insert(schema.lineItemArtwork).values({
            organizationId: org, orderId, lineItemId: lineId, fileRecordId: stored.fileRecord.id,
            role: "customer_source", side: side === "front" ? side : "unknown", origin: "staff_upload",
            allocationQuantity: quantity, allocationGroupId: groupId,
          });
          return attachment;
        },
      });
      await fileDerivativeRepository.replaceReady({
        fileRecordId: original.fileRecord.id, derivativeType: "preview", sourcePlacementId: original.placement.id,
        objectKey: previewStored.placement.localPathRef ?? previewStored.placement.objectKey, mimeType: "image/png", sizeBytes: preview.length,
      });
      return original.linkedRecord.id;
    };
    const firstFile = await addArtwork(mode === "separate" ? "front-36-by-8.pdf" : "replacement-36-by-8.pdf", double && mode !== "separate" ? "na" : "front", [255, 0, 0]);
    const files = mode === "separate" ? [firstFile, await addArtwork("back-36-by-8.pdf", "na", [0, 0, 255])] : [firstFile];
    if (mode === "separate") await manualPdf(f, 2);
    return { mode, orderId, lineId, files };
  };
  const cases = [await makeCase("same"), await makeCase("separate"), await makeCase("single")];
  await registerOrderRoutes(app, guards);
  const proofRows = (lineId: string) => db.select().from(schema.lineItemProofVersions).where(eq(schema.lineItemProofVersions.lineItemId, lineId));
  for (const c of cases) expect(await proofRows(c.lineId)).toHaveLength(0);

  const { emailService } = await import("../emailService");
  const transport = jest.spyOn(emailService, "sendEmail").mockRejectedValue(new Error("Side assignment must never send email"));
  const listener = app.listen(0, "127.0.0.1");
  try {
    await new Promise<void>((resolve, reject) => { listener.once("listening", resolve); listener.once("error", reject); });
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error("Disposable proof listener missing");
    const { stdout } = await promisify(execFile)(process.execPath,
      ["e2e/local-proof-files/proof-draft-artwork-sides.mjs", String(address.port), JSON.stringify(cases)],
      { windowsHide: true, timeout: 225000 });
    console.info(stdout.trim());
    for (const c of cases) {
      const files = await request(app).get("/api/orders/" + c.orderId + "/line-items/" + c.lineId + "/files").expect(200);
      // This is the same route read by Order Details and Proofing.
      const savedAttachments = Array.isArray(files.body) ? files.body : files.body.data;
      expect(savedAttachments).toEqual(expect.arrayContaining(c.files.map((id, index) => expect.objectContaining({
        id, side: c.mode === "same" ? "both" : index === 0 ? "front" : "back",
        productionQuantity: c.mode === "separate" ? 9100 : null,
      }))));
      const rows = await proofRows(c.lineId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ sentAt: null, status: "draft", customerVersionNumber: null });
      const proof = await proofing.readProofVersionFile(db, { organizationId: org, proofVersionId: rows[0].id });
      const doc = await PDFDocument.load(proof.buffer);
      const images = doc.context.enumerateIndirectObjects().flatMap(([, object]) =>
        object instanceof PDFRawStream && object.dict.get(PDFName.of("Subtype")) === PDFName.of("Form")
          ? [Buffer.from(decodePDFRawStream(object).decode()).toString()] : []);
      expect(images.some(content => content.includes("1 0 0 rg"))).toBe(true);
      if (c.mode === "separate") expect(images.some(content => content.includes("0 0 1 rg"))).toBe(true);
      const description = (await extractMachineReadablePdfText(proof.buffer)).text;
      expect(description).toContain("Inspect the proof sides.");
      expect(description).not.toContain("Staff-only proof fixture.");
      if (c.mode === "same") expect(description).toMatch(/same artwork.*front and back/i);
    }
    expect(transport).not.toHaveBeenCalled();
  } finally {
    transport.mockRestore();
    await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  }
}, 250000);


test("customer and staff preview review exactly the issued artwork, document, and download", async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { StandardFonts, degrees, rgb } = await import("pdf-lib");
  const { registerPortalRoutes } = await import("../routes/portal.routes");
  const { portalContext } = await import("../tenantContext");
  const { buildStaffPortalPreviewSession } = await import("../services/staffPortalPreviewService");
  const { createProofAccessToken } = await import("../services/proofAccessTokenService");
  const { canonicalArtworkWriteService } = await import("../services/artwork/CanonicalArtworkWriteService");
  const { extractMachineReadablePdfText } = await import("../services/pdfDocumentText");

  const buyer = randomUUID(), otherBuyer = randomUUID();
  const [other] = await db.insert(schema.customers).values({ organizationId: org, companyName: "Unrelated synthetic buyer" }).returning();
  await db.insert(schema.users).values([buyer, otherBuyer].map(id => ({ id, email: id + "@example.invalid", role: "customer", accountType: "PORTAL_CUSTOMER" as const })));
  await db.insert(schema.customerPortalAccess).values([
    { userId: buyer, customerId: customer }, { userId: otherBuyer, customerId: other.id },
  ].map(value => ({ ...value, organizationId: org, email: value.userId + "@example.invalid", accessRole: "BUYER" as const, status: "ACTIVE" as const })));
  const preview = buildStaffPortalPreviewSession({ actorUserId: actor, organizationId: org, customerId: customer, customerName: "Synthetic proof buyer" });
  const appSession = { passport: { user: actor }, staffPortalPreview: preview };
  const portalAuth: express.RequestHandler = (req, _res, next) => {
    const id = req.headers["x-proof-fixture-preview"] ? actor : req.headers["x-proof-fixture-other"] ? otherBuyer : buyer;
    Object.assign(req, {
      isAuthenticated: () => true, organizationId: org, orgRole: "admin", sessionID: "disposable-staff-proof-preview",
      session: id === actor ? appSession : { passport: { user: id } },
      sessionStore: { get: (_id: string, callback: (error: null, value: typeof appSession) => void) => callback(null, appSession) },
      user: { id, email: id + "@example.invalid", role: id === actor ? "admin" : "customer", accountType: id === actor ? "INTERNAL_USER" : "PORTAL_CUSTOMER" },
    });
    next();
  };
  registerPortalRoutes(app, { isAuthenticated: portalAuth, tenantContext: portalAuth, portalContext });

  const source = async (f: Awaited<ReturnType<typeof fixture>>, name: string, side: "both" | "front" | "back",
    pages: number, narrowText: string, replacementId?: string) => {
    const pdf = await PDFDocument.create();
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    for (let index = 0; index < pages; index++) {
      const p = pdf.addPage([2592, 576]);
      p.setTrimBox(12, 12, 2568, 552);
      p.setCropBox(12, 12, 2568, 552);
      if (index === 1) p.setRotation(degrees(90));
      p.drawRectangle({ x: 38, y: 38, width: 2516, height: 500, borderWidth: 3, borderColor: rgb(0, 0.23, 0.36) });
      p.drawLine({ start: { x: 5, y: 8 }, end: { x: 2584, y: 8 }, thickness: 3, color: rgb(1, 0, 1) });
      p.drawText(narrowText + " " + (index + 1), { font, x: 114, y: 458, size: 10 });
      p.drawText(name.replace(".pdf", ""), { font, x: 140, y: 290, size: 84, color: rgb(0, 0.23, 0.36) });
    }
    const buffer = Buffer.from(await pdf.save());
    const group = side === "both" ? null : "fixture-front-back";
    return storageApplicationService.finalizeUpload({
      organizationId: org, createdByUserId: actor,
      resource: { organizationId: org, resourceType: "order", resourceId: f.order.id, lineItemId: f.line.id },
      source: { kind: "buffer", buffer, originalFilename: name, mimeType: "application/pdf" },
      persistLink: async (tx, stored) => {
        const artwork = await canonicalArtworkWriteService.attachSourceArtwork({
          tx, organizationId: org, orderId: f.order.id, lineItemId: f.line.id, fileRecordId: stored.fileRecord.id,
          actorUserId: actor, origin: "staff_upload", side, allocationQuantity: side === "both" ? null : 9100,
          allocationGroupId: group, replacesArtworkId: replacementId ?? null,
        });
        await tx.insert(schema.orderAttachments).values({
          orderId: f.order.id, orderLineItemId: f.line.id, fileRecordId: stored.fileRecord.id, fileName: name,
          fileUrl: stored.legacyFileUrl, relativePath: stored.legacyRelativePath, storageProvider: stored.legacyStorageProvider,
          mimeType: "application/pdf", role: "artwork", side, productionQuantity: side === "both" ? null : 9100, productionGroupId: group,
        });
        return artwork;
      },
    });
  };
  const prepareLine = async (number: string, label: string, same: boolean) => {
    const f = await fixture();
    await db.update(schema.orders).set({ orderNumber: number }).where(eq(schema.orders.id, f.order.id));
    await db.update(schema.orderLineItems).set({
      description: label, width: "36", height: "8", quantity: 9100,
      specsJson: { artworkSideAssignment: { useSameArtworkBothSides: same } },
      optionSelectionsJson: { schemaVersion: 2, selected: { printSides: { value: "double", label: "Double-Sided" } } },
    }).where(eq(schema.orderLineItems.id, f.line.id));
    await db.delete(schema.lineItemArtwork).where(eq(schema.lineItemArtwork.lineItemId, f.line.id));
    await db.delete(schema.orderAttachments).where(eq(schema.orderAttachments.orderLineItemId, f.line.id));
    return f;
  };
  const release = async (f: Awaited<ReturnType<typeof fixture>>, input: Record<string, unknown>) => {
    const draft = await request(app).post("/api/proofing/line-item/" + f.line.id + "/versions")
      .set("Idempotency-Key", randomUUID()).send(input).expect(200);
    const version = draft.body.data.proofVersion;
    const token = await db.transaction(async tx => {
      await proofing.markProofVersionSent(tx, { organizationId: org, proofVersionId: version.id, actorUserId: actor,
        customerMessage: "Check the magenta trim line." });
      return createProofAccessToken(tx, { organizationId: org, lineItemId: f.line.id, proofVersionId: version.id,
        expiresAt: new Date(Date.now() + 3600000), createdBy: actor });
    });
    return { version, token: token.rawToken };
  };
  const same = await prepareLine("21288", "OppBogga", true);
  const original = await source(same, "OppBogga", "both", 1, "Microtext ORIGINAL-931");
  const s = await release(same, { mode: "generated", pdfNotes: "Inspect the magenta line at the lower edge." });
  const separated = await prepareLine("21290", "Distinct sides", false);
  await source(separated, "Front artwork", "front", 1, "FRONT-VECTOR-431");
  await source(separated, "Back artwork", "back", 2, "BACK-VECTOR-735");
  const d = await release(separated, { mode: "generated" });

  // Recreate the old output shape without granting this version any separate source artwork.
  const historic = await prepareLine("21289", "Legacy sign", false);
  const historicPdf = await PDFDocument.create();
  const thumbnail = await sharp({ create: { width: 320, height: 77, channels: 3, background: "#b7d1ed" } }).jpeg().toBuffer();
  const historicPage = historicPdf.addPage([612, 792]);
  historicPage.drawText("Historical proof - issued summary with thumbnail", { x: 42, y: 725, size: 17 });
  historicPage.drawImage(await historicPdf.embedJpg(thumbnail), { x: 42, y: 560, width: 320, height: 77 });
  const historicBytes = Buffer.from(await historicPdf.save());
  const old = await storageApplicationService.finalizeUpload({
    organizationId: org, createdByUserId: actor,
    resource: { organizationId: org, resourceType: "order", resourceId: historic.order.id, lineItemId: historic.line.id },
    source: { kind: "buffer", buffer: historicBytes, originalFilename: "proof-v1.pdf", mimeType: "application/pdf" },
    persistLink: async (tx, stored) => (await tx.insert(schema.orderAttachments).values({
      orderId: historic.order.id, orderLineItemId: historic.line.id, fileRecordId: stored.fileRecord.id,
      fileName: "proof-v1.pdf", mimeType: "application/pdf", fileUrl: stored.legacyFileUrl,
      relativePath: stored.legacyRelativePath, storageProvider: stored.legacyStorageProvider, role: "proof", side: "na",
    }).returning())[0],
  });
  const l = await release(historic, { mode: "existing_attachment", attachmentId: old.linkedRecord.id });
  await db.update(schema.orderAttachments).set({ fileRecordId: null, mimeType: null })
    .where(eq(schema.orderAttachments.id, old.linkedRecord.id));
  await db.update(schema.proofVersionLineItems).set({ lineItemLabelSnapshot: null, displaySizeSnapshot: null, quantitySnapshot: null })
    .where(eq(schema.proofVersionLineItems.proofVersionId, l.version.id));

  app.post("/__issued_proof_fixture/replace", async (_req, res) => {
    try {
      await source(same, "Replacement", "both", 1, "REPLACEMENT-533", original.linkedRecord.id);
      await db.update(schema.orderLineItems).set({ description: "Later replacement", height: "12" }).where(eq(schema.orderLineItems.id, same.line.id));
      res.json({ ready: true });
    } catch (error) {
      res.status(500).json({ error: String(error) });
    }
  });

  await request(app).get("/api/portal/proofs/" + s.version.id).set("x-proof-fixture-other", "1").expect(404);
  await request(app).get("/api/portal/proofs/" + s.version.id + "/file").set("x-proof-fixture-other", "1").expect(404);
  const issuedBefore = await request(app).get("/api/portal/proof/" + s.token + "/file").expect(200);
  const legacyFile = await request(app).get("/api/portal/proof/" + l.token + "/file?download=1").expect(200);
  expect(legacyFile.body).toEqual(historicBytes);
  const text = (await extractMachineReadablePdfText(issuedBefore.body)).text;
  expect(text).toContain("Microtext ORIGINAL-931");
  expect(text).toContain("Inspect the magenta line at the lower edge.");

  const listener = app.listen(0, "127.0.0.1");
  try {
    await new Promise<void>((resolve, reject) => { listener.once("listening", resolve); listener.once("error", reject); });
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error("Disposable portal listener missing");
    try {
      const { stdout } = await promisify(execFile)(process.execPath, [
        "e2e/local-proof-files/issued-proof-review.mjs", String(address.port),
        JSON.stringify({ shared: s.version.id, separate: d.version.id, legacy: l.version.id, sharedToken: s.token, legacyToken: l.token }),
      ], { windowsHide: true, timeout: 230000 });
      console.info(stdout.trim());
    } catch (error) {
      const output = error as { message: string; stdout?: string; stderr?: string };
      throw new Error([output.message, output.stdout, output.stderr].join("\n").replaceAll(s.token, "[proof-token]").replaceAll(l.token, "[proof-token]"));
    }
    const issuedAfter = await request(app).get("/api/portal/proof/" + s.token + "/file").expect(200);
    expect(issuedAfter.body).toEqual(issuedBefore.body);
    const [decision] = await db.select().from(schema.lineItemProofApprovals).where(eq(schema.lineItemProofApprovals.proofVersionId, d.version.id));
    expect(decision).toMatchObject({ decision: "approved", responderUserId: buyer });
    const [saved] = await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.id, same.line.id));
    expect(saved.description).toBe("Later replacement");
  } finally {
    await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  }
}, 280000);
