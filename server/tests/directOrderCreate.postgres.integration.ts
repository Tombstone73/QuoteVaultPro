import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import express from "express";
import request from "supertest";
import sharp from "sharp";
import { afterAll, beforeAll, expect, jest, test } from "@jest/globals";
import { and, eq, sql } from "drizzle-orm";
import * as schema from "@shared/schema";
import { db, pool } from "../db";
import { storage } from "../storage";
import { createUploadSession, finalizeUploadSession, writeUploadChunkFromStream } from "../services/chunkedUploads";

// Keep attachment persistence and proofing real. Only optional derivatives are stubbed.
jest.unstable_mockModule("../services/thumbnailGenerator", () => ({
  ensureSharp: async () => true,
  generateImageDerivatives: jest.fn(), isSupportedImageType: () => false, isThumbnailGenerationEnabled: () => false,
}));
jest.unstable_mockModule("../workers/thumbnailWorker", () => ({ triggerThumbnailGenerationForAttachment: jest.fn() }));
jest.unstable_mockModule("../services/assets/AssetPreviewGenerator", () => ({
  assetPreviewGenerator: { generateCanonicalFilePreviews: async () => "failed" },
}));

const org = randomUUID();
const actor = randomUUID();
const cache = path.resolve("node_modules/.cache/inbound-pg-validation");
const previousStorage = process.env.FILE_STORAGE_ROOT;
const previousTemp = process.env.FILE_UPLOAD_TEMP_ROOT;
let root: string | undefined;
let buyer: string;
let product: string;
let app: express.Express;

beforeAll(async () => {
  root = await mkdtemp(path.join(cache, "direct-order-"));
  process.env.FILE_STORAGE_ROOT = root;
  process.env.FILE_UPLOAD_TEMP_ROOT = path.join(root, "temp");
  await db.insert(schema.organizations).values({
    id: org, name: "Synthetic Direct Order", slug: org,
    settings: { preferences: { proofing: { policy: "manual_requested_only" } } },
  } as typeof schema.organizations.$inferInsert);
  await db.insert(schema.users).values({ id: actor, email: `${actor}@example.test`, role: "admin" });
  await db.insert(schema.userOrganizations).values({ userId: actor, organizationId: org, role: "admin" });
  [{ id: buyer }] = await db.insert(schema.customers).values({
    organizationId: org, companyName: "Synthetic buyer", creditLimit: "100000", creditLimitConfiguredAt: new Date(),
  }).returning();
  [{ id: product }] = await db.insert(schema.products).values({
    organizationId: org, name: "Synthetic direct-create product", description: "Isolated fixture", isTaxable: false,
  }).returning();
  await db.insert(schema.stations).values(["design", "prepress", "roll", "flatbed"].map(key => ({
    id: randomUUID(), organizationId: org, key, name: key, active: true,
  })));
  const [canonical, intake] = await db.insert(schema.storageProviderConfigs).values([
    { role: "canonical" as const, organizationId: org, providerType: "local_filesystem", status: "validated", displayName: "Fixture files", configJson: {} },
    { role: "intake" as const, organizationId: org, providerType: "local_filesystem", status: "validated", displayName: "Fixture intake", configJson: {} },
  ]).returning();
  await db.insert(schema.organizationStorageProfiles).values({
    organizationId: org, mode: "byos_local", status: "active", primaryProviderConfigId: canonical.id, intakeProviderConfigId: intake.id,
  });
  app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    if (req.header("x-fixture-drop-response")) {
      const send = res.json.bind(res);
      res.json = body => {
        if (body?.success) {
          res.socket?.destroy();
          return res;
        }
        return send(body);
      };
    }
    next();
  });
  const middleware: express.RequestHandler = (req, _res, next) => {
    req.organizationId = req.header("x-fixture-org") ?? org;
    req.orgRole = "admin";
    Object.assign(req,{user:{ id: req.header("x-fixture-actor") ?? actor, firstName: "Test", lastName: "Actor" }});
    next();
  };
  const { registerOrderRoutes } = await import("../routes/orders.routes");
  await registerOrderRoutes(app, { isAuthenticated: middleware, tenantContext: middleware, isAdmin: middleware, isAdminOrOwner: middleware });
  const {registerAssistantExecutionRoutes}=await import('../routes/assistantExecution.routes');
  registerAssistantExecutionRoutes(app,{isAuthenticated:middleware,tenantContext:middleware});
  await db.insert(schema.organizationAiSettings).values({orgId:org,isEnabled:true,assistantEnabled:true});
}, 120_000);

afterAll(async () => {
  jest.restoreAllMocks();
  await pool.end();
  if (root && path.dirname(root) === cache && path.basename(root).startsWith("direct-order-")) {
    await rm(root, { recursive: true, force: true });
  }
  if (previousStorage === undefined) delete process.env.FILE_STORAGE_ROOT;
  else process.env.FILE_STORAGE_ROOT = previousStorage;
  if (previousTemp === undefined) delete process.env.FILE_UPLOAD_TEMP_ROOT;
  else process.env.FILE_UPLOAD_TEMP_ROOT = previousTemp;
});

async function stagedPng(filename: string) {
  const buffer = await sharp({ create: { width: 8, height: 8, channels: 3, background: "white" } }).png().toBuffer();
  const { uploadId } = await createUploadSession({
    organizationId: org, createdByUserId: actor, purpose: "order-attachment",
    filename, mimeType: "image/png", sizeBytes: buffer.length,
  });
  await writeUploadChunkFromStream({ uploadId, chunkIndex: 0, stream: Readable.from([buffer]) });
  await finalizeUploadSession({ uploadId, organizationId: org });
  return uploadId;
}

const fixture = (label: string) => ({
  label, customerId: buyer, status: "new", shippingMethod: "pickup", routeAfterSave: "save_only", discount: 2,
  lineItems: [2000, 1000].map((cents, index) => ({
    productId: product, productType: "wide_roll", description: `${label} line ${index}`,
    width: 3, height: 4, quantity: 1, unitPrice: cents / 100, totalPrice: cents / 100,
    requiresProofApproval: index === 0, sortOrder: index,
    pbv2SnapshotJson: { pricing: { totalCents: cents } },
  })),
});

const post = (body: ReturnType<typeof fixture>) => request(app).post("/api/orders").send(body);
const keyed = (body: ReturnType<typeof fixture>, key: string) => post(body).set("Idempotency-Key", key);
const byLabel = (label: string) => db.select().from(schema.orders)
  .where(and(eq(schema.orders.organizationId, org), eq(schema.orders.label, label)));

test("an untouched quantity-one line is priced canonically before Order and Invoice creation", async () => {
  const [sign] = await db.insert(schema.products).values({
    organizationId: org, name: "Fixed-size sign", description: "Pricing fixture", isActive: true,
    isTaxable: false, pricingMode: "quantity", pricingProfileKey: "qty_only", requiresProductionJob: false,
  }).returning();
  const [version] = await db.insert(schema.pbv2TreeVersions).values({
    organizationId: org, productId: sign.id, status: "ACTIVE", schemaVersion: 2,
    treeJson: { schemaVersion: 2, rootNodeIds: [], nodes: {}, meta: { pricingV2: { base: { perPieceCents: 440 } } } },
  }).returning();
  await db.update(schema.products).set({ pbv2ActiveTreeVersionId: version.id }).where(eq(schema.products.id, sign.id));
  const label = "Untouched single sign";
  const line = {
    ...fixture(label).lineItems[0], productId: sign.id, width: 24, height: 18, quantity: 1,
    totalPrice: 0, unitPrice: 0, pbv2TreeVersionId: null, pbv2SnapshotJson: null,
  };
  const body = { ...fixture(label), discount: 0, lineItems: [line] };
  const key = randomUUID();
  await request(app).post("/api/orders").set("Idempotency-Key", key).send(body).expect(200);
  await request(app).post("/api/orders").set("Idempotency-Key", key).send(body).expect(200);
  const orders = await byLabel(label);
  expect(orders).toHaveLength(1);
  const [order] = orders;
  const [saved] = await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.orderId, order.id));
  expect(saved).toMatchObject({
    quantity: 1, totalPrice: "4.40", pbv2TreeVersionId: version.id, pbv2SnapshotJson: { pricing: { totalCents: 440 } },
  });
  const [invoice] = await db.select().from(schema.invoices).where(eq(schema.invoices.orderId, order.id));
  const [billed] = await db.select().from(schema.invoiceLineItems).where(eq(schema.invoiceLineItems.invoiceId, invoice.id));
  expect(billed).toMatchObject({ orderLineItemId: saved.id, lineTotalCents: 440 });
});

test("unpriced lines fail without an Order while authorized zero prices are preserved", async () => {
  const label = "Missing price";
  const line = {
    ...fixture(label).lineItems[0], discount: 0, totalPrice: 0, unitPrice: 0, pbv2SnapshotJson: null,
  };
  const body = { ...fixture(label), discount: 0, lineItems: [line] };
  await request(app).post("/api/orders").send(body).expect(422);
  expect(await byLabel(label)).toHaveLength(0);

  const manualLabel = "Authorized no-charge line";
  await request(app).post("/api/orders").send({
    ...body, label: manualLabel,
    lineItems: [{ ...line, priceOverrideMode: "override_total_after_margin", priceOverrideValueCents: 0 }],
  }).expect(200);
  const [manual] = await byLabel(manualLabel);
  expect(manual.total).toBe("0.00");

  const [freeProduct] = await db.insert(schema.products).values({
    organizationId: org, name: "Free catalog item", description: "Pricing fixture", isActive: true,
    isTaxable: false, allowZeroPrice: true, requiresProductionJob: false,
  }).returning();
  const freeLabel = "Free catalog line";
  await request(app).post("/api/orders").send({
    ...body, label: freeLabel, lineItems: [{ ...line, productId: freeProduct.id }],
  }).expect(200);
  const [free] = await byLabel(freeLabel);
  expect(free.total).toBe("0.00");
});

test("a new Invoice cannot bill an unpriced legacy Order line", async () => {
  const { createInvoiceFromOrder } = await import("../invoicesService");
  const [order] = await db.insert(schema.orders).values({
    organizationId: org, orderNumber: "99551", jobNumber: 99551, customerId: buyer, createdByUserId: actor,
    label: "Legacy unpriced only",
  }).returning();
  const [line] = await db.insert(schema.orderLineItems).values({
    orderId: order.id, productId: product, description: "Legacy unpriced line", quantity: 1,
    unitPrice: "0.00", totalPrice: "0.00",
  }).returning();
  await expect(createInvoiceFromOrder(org, order.id, actor, { terms: "due_on_receipt" }))
    .rejects.toMatchObject({ code: "UNPRICED_COMMERCIAL_LINE" });
  expect(await db.select().from(schema.invoices).where(eq(schema.invoices.orderId, order.id))).toHaveLength(0);
  expect((await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.id, line.id)))[0]).toEqual(line);
});

test('configured order saved review -> GO -> replay and native staff entry use the same priced lines and durable post-save effects', async () => {
  const {staffOperationsFor}=await import('../operations');
  const {createCleanCapabilityGateway}=await import('../services/assistant/cleanCapabilityGateway');
  const {dispatchNativeGoFixture}=await import('./helpers/nativeGoFixture');
  const {orderCreateEffects}=await import('../services/orders/orderCreateEffects');
  const existingEffects = await db.select().from(orderCreateEffects).where(eq(orderCreateEffects.organizationId, org));
  const {resolveOrganizationRoleAuthority}=await import('@shared/organizationRoleAuthority');
  const middleware:express.RequestHandler=(req,_res,next)=>{Object.assign(req,{organizationId:org,orgRole:'admin',actorOrgRole:'admin',user:{id:actor}});next();};
  (await import('../routes/jobs.routes')).registerJobsRoutes(app,{isAuthenticated:middleware,tenantContext:middleware,requireOrgOwnerAdmin:middleware,assertInternalUser:()=>true});
  const [p]=await db.insert(schema.products).values({organizationId:org,name:'Configured order sign',description:'Test',isActive:true,isTaxable:false,measurementMode:'quantity_only',pricingProfileKey:'qty_only',pricingMode:'quantity',requiresProductionJob:false}).returning();
  const [version]=await db.insert(schema.pbv2TreeVersions).values({organizationId:org,productId:p.id,status:'ACTIVE',schemaVersion:2,treeJson:{schemaVersion:2,rootNodeIds:['sides'],nodes:{sides:{id:'sides',kind:'question',label:'Sides',input:{type:'select',required:true,selectionKey:'sides'},choices:[{id:'single',value:'single',label:'Single'},{id:'double',value:'double',label:'Double'}]}},meta:{pricingV2:{base:{perPieceCents:400}}}}}).returning();
  await db.update(schema.products).set({pbv2ActiveTreeVersionId:version.id}).where(eq(schema.products.id,p.id));
  const registry=staffOperationsFor(app),gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry});
  const who={organizationId:org,userId:actor,organizationRole:'admin',permissions:[...resolveOrganizationRoleAuthority('admin').grants]};
  const choices=await request(app).get(`/api/orders/entry-choices/${p.id}`).expect(200);
  expect(choices.body.groups[0].choices.map((c:any)=>c.value)).toEqual(['single','double']);
  const make=async(label:string)=>({requestId:randomUUID(),header:{label,customerId:buyer},routeAfterSave:'route_eligible',lines:[{productId:p.id,quantity:2,selections:[{key:'sides',value:'double'}],uploads:[{uploadId:await stagedPng('configured.png'),role:'artwork',productionQuantity:2,productionGroupId:null}]}]});
  const input=await make('configured reviewed'),staffInput=await make('configured staff');
  const {registerAssistantRoutes}=await import('../routes/assistant.routes');
  const {DrizzleAssistantRepository}=await import('../storage/assistant.repo');
  const decide=jest.fn<import('../services/assistant/operatorRuntime').AssistantOperatorDecisionProvider['decide']>(async({observations})=>{
    if(observations.length===0)return {kind:'call_tools',calls:[{toolName:'application.dispatch',arguments:{operation:'orders.pendingEntry',arguments:{}}}]};
    if(observations.length===1)return {kind:'call_tools',calls:[{toolName:'application.dispatch',arguments:{operation:'orders.checkEntryFields',arguments:{header:input.header,lines:[{productId:p.id}]}}}]};
    if(observations.length===2)return {kind:'call_tools',calls:[{toolName:'application.dispatch',arguments:{operation:'orders.createConfigured',arguments:input}}]};
    return {kind:'complete',response:'Review the configured order.'};});
  const repository=new DrizzleAssistantRepository();
  registerAssistantRoutes(app,{isAuthenticated:middleware,tenantContext:middleware},{repository,capabilities:{getCapabilities:async()=>({enabled:true,toolsEnabled:true,providerConfigured:true})},decisionProvider:()=>({decide}),providerResolver:{resolveProvider:async()=>({enabled:true,provider:'openai',model:'synthetic'})} as never});
  const context={contextVersion:'v1',route:'/orders',pageTitle:'Orders',capturedAt:new Date().toISOString(),unsavedChanges:false};
  const conversation=await request(app).post('/api/assistant/conversations').send({}).expect(201);
  const conversationId=conversation.body.data.id;
  await db.insert(schema.assistantOrderIntakeSessions).values({id:input.requestId,organizationId:org,userId:actor,conversationId,status:'collecting',intakeJson:{kind:'direct',header:input.header,customerId:buyer,contactId:null,lines:[],preparationLines:[{productId:p.id}]}});
  const continuation=await request(app).get(`/api/assistant/conversations/${conversationId}/order-entry`).expect(200);expect(continuation.body).toMatchObject({status:'collecting',draft:{requestId:input.requestId,header:input.header,lines:[{productId:p.id}]}});
  expect((await request(app).get(`/api/assistant/conversations/${randomUUID()}/order-entry`).expect(200)).body).toEqual({status:'none'});
  const historicConversation=randomUUID(),historicFingerprint='b'.repeat(64);
  const [ready]=await db.insert(schema.assistantOrderIntakeSessions).values({organizationId:org,userId:actor,conversationId:historicConversation,status:'preview_ready',proposalFingerprint:historicFingerprint,intakeJson:{kind:'direct',purchaseOrder:{warnings:['not for redisplay']}}}).returning();
  const readyView=(await request(app).get(`/api/assistant/conversations/${historicConversation}/order-entry`).expect(200)).body;
  expect(readyView.status).toBe('existing_review');expect(readyView).not.toHaveProperty('draft');expect(JSON.stringify(readyView)).not.toContain(historicFingerprint);
  expect((await db.select().from(schema.assistantOrderIntakeSessions).where(eq(schema.assistantOrderIntakeSessions.id,ready.id)))[0]).toMatchObject({status:'preview_ready',proposalFingerprint:historicFingerprint});
  const fields=await request(app).post('/api/orders/check-entry-fields').send({header:input.header,lines:[{productId:p.id}]}).expect(200);expect(fields.body.issues.map((i:any)=>i.path)).toEqual(['lines.0.quantity','lines.0.selections']);expect(fields.body.choices[0].groups[0].choices.map((c:any)=>c.value)).toEqual(['single','double']);
  const turn=await request(app).post(`/api/assistant/conversations/${conversationId}/turns`).send({context,message:'Prepare two double-sided signs with my staged artwork and route the saved order.',clientRequestId:randomUUID()}).expect(201);
  expect(JSON.stringify(decide.mock.calls)).toContain('lines.0.quantity');expect(JSON.stringify(decide.mock.calls)).toContain(input.requestId);
  const plan=await request(app).post(`/api/assistant/conversations/${conversationId}/plans`).send({turnId:turn.body.data.turnId,context}).expect(201);
  const review={go:()=>request(app).post(`/api/assistant/plans/${plan.body.data.plan.id}/confirmations`).send({context,expectedPlanVersion:plan.body.data.plan.planVersion,confirmationToken:plan.body.data.confirmationToken})};
  expect(await byLabel(input.header.label)).toHaveLength(0);
  expect(await db.select().from(orderCreateEffects).where(eq(orderCreateEffects.organizationId,org))).toEqual(existingEffects);
  const confirmed=await review.go();expect({status:confirmed.status,error:confirmed.body.error}).toEqual({status:200,error:undefined});
  await review.go().expect(200);
  await request(app).post('/api/orders').send(staffInput).expect(200);
  await request(app).post('/api/orders').send(staffInput).expect(200);
  for (const body of [input,staffInput]) {
    const rows=await byLabel(body.header.label);expect(rows).toHaveLength(1);const [order]=rows;
    const lines=await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.orderId,order.id));
    expect(lines).toHaveLength(1);expect(lines[0]).toMatchObject({quantity:2,productId:p.id,pbv2TreeVersionId:version.id,optionSelectionsJson:{selected:{sides:{value:'double'}}}});
    expect(Number(order.total)).toBe(8);
    const effects=await db.select().from(orderCreateEffects).where(eq(orderCreateEffects.orderId,order.id)).orderBy(orderCreateEffects.ordinal);
    expect(effects.map(r=>[r.effect.kind,r.state])).toEqual([['order_saved','done'],['upload','done'],['route','done']]);
    expect(await db.select().from(schema.orderAttachments).where(eq(schema.orderAttachments.orderId,order.id))).toHaveLength(1);
    expect(await db.select().from(schema.lineItemFiles).where(eq(schema.lineItemFiles.orderId,order.id))).toHaveLength(1);
    expect(await db.select().from(schema.invoices).where(eq(schema.invoices.orderId,order.id))).toHaveLength(1);
  }
  const editable=[(await byLabel(input.header.label))[0],(await byLabel(staffInput.header.label))[0]];
  const proposal={sourceNodeId:'finishing',kind:'inlineSku',title:'Grommet',qty:2,unitPriceCents:50,amountCents:100,invoiceVisibility:'rollup',effectIndex:0};
  for(const [index,order] of Array.from(editable.entries())){
    const [line]=await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.orderId,order.id));
    const handoff=await registry.read('orders.openPayerEditor',who,{orderId:order.id});expect(handoff).toEqual((await request(app).get(`/api/orders/${order.id}/payer-editor`).expect(200)).body);
    await expect(registry.read('orders.openPayerEditor',who,{orderId:order.id,accountNumber:'synthetic'})).rejects.toMatchObject({status:400});
    const header={poNumber:'QA123',priority:'rush',shippingInstructions:'Use side entrance'};
    if(index===0){const review=await dispatchNativeGoFixture(app,gateway,who,'orders.editMetadata',{orderId:order.id,changes:header});await review.go().expect(200);await review.go().expect(200);}else await request(app).patch(`/api/orders/${order.id}`).send(header).expect(200);
    expect((await db.select().from(schema.orders).where(eq(schema.orders.id,order.id)))[0]).toMatchObject(header);
    const edit={description:'Updated fixture description',quantity:4};
    if(index===0){const review=await dispatchNativeGoFixture(app,gateway,who,'orders.editSavedLine',{lineItemId:line.id,changes:edit});await review.go().expect(200);await review.go().expect(200);}else await request(app).patch(`/api/order-line-items/${line.id}`).send(edit).expect(200);
    expect((await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.id,line.id)))[0]).toMatchObject(edit);
    const move={toState:'on_hold',note:'Pause fixture production'};
    await registry.preview('orders.transitionLineWorkflow',who,{lineItemId:line.id,...move});
    if(index===0){const review=await dispatchNativeGoFixture(app,gateway,who,'orders.transitionLineWorkflow',{lineItemId:line.id,...move});await review.go().expect(200);await review.go().expect(200);}else await request(app).post(`/api/line-items/${line.id}/workflow-transition`).send(move).expect(200);
    if(index===0){const review=await dispatchNativeGoFixture(app,gateway,who,'orders.recomputeLinePricing',{lineItemId:line.id});await review.go().expect(200);await review.go().expect(200);}
    else await request(app).post(`/api/order-line-items/${line.id}/pbv2/recompute`).send({}).expect(200);
    const [recomputed]=await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.id,line.id));
    const w=recomputed.width===null?undefined:Number(recomputed.width),h=recomputed.height===null?undefined:Number(recomputed.height);
    const env={quantity:recomputed.quantity,...(w!==undefined?{widthIn:w}:{}),...(h!==undefined?{heightIn:h}:{}),...(w!==undefined&&h!==undefined?{sqft:w*h/144,perimeterIn:2*(w+h)}:{})};
    const freshSnapshot={...(recomputed.pbv2SnapshotJson as object),explicitSelections:(recomputed.optionSelectionsJson as any)?.selected??{},env,pbv2InputSignature:null,childItems:[proposal]};
    await db.update(schema.orderLineItems).set({pbv2SnapshotJson:freshSnapshot}).where(eq(schema.orderLineItems.id,line.id));
    const price={priceOverrideMode:'override_total_after_margin',priceOverrideValueCents:1100};
    if(index===0){
      for(const [op,args] of [['orders.acceptLineComponents',{}],['orders.keepLineSnapshot',{}],['orders.correctLinePricing',price]] as const){
        const review=await dispatchNativeGoFixture(app,gateway,who,op,{lineItemId:line.id,...args});
        await review.go().expect(200);await review.go().expect(200);
      }
    }else{
      await request(app).post(`/api/order-line-items/${line.id}/pbv2/components/accept`).send({}).expect(200);
      await request(app).post(`/api/order-line-items/${line.id}/pbv2/keep-existing`).send({}).expect(200);
      await request(app).patch(`/api/order-line-items/${line.id}/commercial-pricing`).send(price).expect(200);
    }
    const components=await db.select().from(schema.orderLineItemComponents).where(eq(schema.orderLineItemComponents.orderLineItemId,line.id));
    expect(components).toHaveLength(1);expect(components[0]).toMatchObject({title:'Grommet',amountCents:100,status:'ACCEPTED'});
    const adjust=async(cents:number)=>db.update(schema.orderLineItems).set({pbv2SnapshotJson:{...freshSnapshot,childItems:[{...proposal,amountCents:cents}]}}).where(eq(schema.orderLineItems.id,line.id));
    await adjust(200);
    await registry.preview('orders.applyLineComponents',who,{lineItemId:line.id});
    if(index===0){const stale=await dispatchNativeGoFixture(app,gateway,who,'orders.applyLineComponents',{lineItemId:line.id});await adjust(210);await stale.go().expect(409);
      const args={lineItemId:line.id};await expect(db.transaction(async tx=>{await registry.execute('orders.applyLineComponents',who,args,tx);throw new Error('rollback component replacement');})).rejects.toThrow('rollback component replacement');
      expect((await db.select().from(schema.orderLineItemComponents).where(eq(schema.orderLineItemComponents.orderLineItemId,line.id)))).toHaveLength(1);
      const go=await dispatchNativeGoFixture(app,gateway,who,'orders.applyLineComponents',args);await go.go().expect(200);await go.go().expect(200);
    }else{await adjust(210);await request(app).post(`/api/order-line-items/${line.id}/pbv2/apply`).send({}).expect(200);}
    const replacement=await db.select().from(schema.orderLineItemComponents).where(eq(schema.orderLineItemComponents.orderLineItemId,line.id));expect(replacement).toHaveLength(2);expect(replacement.find(c=>c.status==='ACCEPTED')?.amountCents).toBe(210);
    const [revised]=await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.id,line.id));
    expect(revised.totalPrice).toBe('11.00');
    const correction={reason:'Count verified against completed work',matchesActualCompletedWork:true,data:{quantity:3}};
    await db.update(schema.orderLineItems).set({workflowState:'in_production'}).where(eq(schema.orderLineItems.id,line.id));
    if(index===0){const review=await dispatchNativeGoFixture(app,gateway,who,'orders.setTerminalLineStatus',{orderId:order.id,lineItemId:line.id,status:'complete'});
      expect((await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.id,line.id)))[0].workflowState).toBe('in_production');await review.go().expect(200);await review.go().expect(200);
    }else{await request(app).patch(`/api/orders/${order.id}/line-items/${line.id}/status`).send({status:'complete'}).expect(200);}
    if(index===0){const review=await dispatchNativeGoFixture(app,gateway,who,'orders.correctCompletedLineMeasurements',{...correction,lineItemId:line.id});
      expect((await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.id,line.id)))[0].quantity).toBe(4);
      await review.go().expect(200);await review.go().expect(200);
    }else{await request(app).post(`/api/order-line-items/${line.id}/record-correction`).send(correction).expect(200);}
    const [corrected]=await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.id,line.id));expect(corrected).toMatchObject({quantity:3,workflowState:'completed'});
    for(const action of ['line_item.commercial_pricing_corrected','line_item.pbv2.keep_existing'])expect(await db.select().from(schema.orderAuditLog).where(and(eq(schema.orderAuditLog.orderId,order.id),eq(schema.orderAuditLog.actionType,action)))).toHaveLength(1);
  }
  const [cancelTarget]=await byLabel(staffInput.header.label);
  const cancel=await dispatchNativeGoFixture(app,gateway,who,'orders.cancel',{orderId:cancelTarget.id,reason:'test_order'});
  const cancelResponse=await cancel.go();expect({code:cancelResponse.body.error?.code,status:cancelResponse.status}).toEqual({code:undefined,status:200});
  await cancel.go().expect(200);
  expect((await byLabel(staffInput.header.label))[0].state).toBe('canceled');
  expect((await db.select().from(schema.invoices).where(eq(schema.invoices.orderId,cancelTarget.id)))[0].status).toBe('void');
  expect(await db.select().from(schema.orderAuditLog).where(and(eq(schema.orderAuditLog.orderId,cancelTarget.id),eq(schema.orderAuditLog.actionType,'order_cancelled')))).toHaveLength(1);
  const [closeTarget]=await byLabel(input.header.label);
  await (await import('../services/orderStatusPillService')).seedDefaultPillsForOrg(org);
  await db.update(schema.products).set({workflowIntent:'service_fee'}).where(eq(schema.products.id,p.id));
  await db.update(schema.orders).set({state:'production_complete'}).where(eq(schema.orders.id,closeTarget.id));
  await db.update(schema.productionJobs).set({status:'done'}).where(eq(schema.productionJobs.orderId,closeTarget.id));
  await expect(registry.preview('orders.close',who,{orderId:closeTarget.id})).rejects.toMatchObject({status:409});
  await db.update(schema.invoices).set({total:'0',totalCents:0,balanceDue:'0'}).where(eq(schema.invoices.orderId,closeTarget.id));
  await registry.preview('orders.close',who,{orderId:closeTarget.id});
  const close=await dispatchNativeGoFixture(app,gateway,who,'orders.close',{orderId:closeTarget.id,notes:'Service fee completed'});
  expect((await byLabel(input.header.label))[0].state).toBe('production_complete');
  await close.go().expect(200);await close.go().expect(200);
  expect((await byLabel(input.header.label))[0].state).toBe('closed');
  const reopen=await dispatchNativeGoFixture(app,gateway,who,'orders.reopen',{orderId:closeTarget.id,reason:'Correct the service line',targetState:'open'});
  await reopen.go().expect(200);await reopen.go().expect(200);
  expect((await byLabel(input.header.label))[0].state).toBe('open');
},120000);


test('staff order intake applies all three policies to both identifier fields', async () => {
  const [previous] = await db.select().from(schema.organizations).where(eq(schema.organizations.id, org));
  const inputs = [
    { label: ' \t ', poNumber: ' \n ' },
    { label: '  Label only  ', poNumber: null },
    { label: null, poNumber: '  PO only  ' },
    { label: '  Both fields  ', poNumber: '  PO with label  ' },
  ];
  const cases = [
    [null, [false, true, true, true], 'ORDER_IDENTIFIER_REQUIRED', 'header.label'],
    ['label_required', [false, true, false, true], 'ORDER_JOB_LABEL_REQUIRED', 'header.label'],
    ['po_required', [false, false, true, true], 'ORDER_CUSTOMER_PO_REQUIRED', 'header.poNumber'],
  ] as const;
  try {
    for (const [mode, accepted, errorCode, path] of cases) {
      await db.update(schema.organizations).set({ settings: {
        preferences: { proofing: { policy: 'manual_requested_only' }, orders: mode ? { identifierPolicy: mode } : {} },
      } }).where(eq(schema.organizations.id, org));
      const policy = await request(app).get('/api/orders/intake-policy').expect(200);
      expect(policy.body.identifierPolicy).toBe(mode ?? 'label_or_po');
      for (const [index, header] of Array.from(inputs.entries())) {
        const fields = await request(app).post('/api/orders/check-entry-fields').send({ header: { customerId: buyer, ...header } }).expect(200);
        expect(fields.body.identifierPolicy).toBe(mode ?? 'label_or_po');
        const issues = fields.body.issues.filter((issue: { path: string }) => ['header.label', 'header.poNumber'].includes(issue.path));

        const id = randomUUID();
        const response = await request(app).post('/api/orders').set('Idempotency-Key', id)
          .send({ ...fixture(id), ...header });
        if (accepted[index]) {
          expect(response.status).toBe(200);
          const [saved] = await db.select().from(schema.orders).where(eq(schema.orders.id, response.body.data.order.id));
          expect(saved).toMatchObject({ label: header.label?.trim() || null, poNumber: header.poNumber?.trim() || null });
          expect(issues).toEqual([]);
        } else {
          expect(response.status).toBe(400);
          expect(response.body.code).toBe(errorCode);
          expect(issues).toEqual([{ path, message: response.body.message }]);
        }
      }
    }
  } finally {
    await db.update(schema.organizations).set({ settings: previous.settings }).where(eq(schema.organizations.id, org));
  }
});

test("line headings survive direct creation, rename and reload without changing the issued invoice", async () => {
  const input = fixture("Named Stickers");
  const titles = ["Raccoon stickers", "Jar labels"];
  const response = await post({ ...input, lineItems: input.lineItems.map((line, i) => ({
    ...line, specsJson: { customTitle: titles[i], notes: "Original note" },
  })) }).expect(200);
  const orderId = response.body.id;
  const reload = () => db.select().from(schema.orderLineItems)
    .where(eq(schema.orderLineItems.orderId, orderId)).orderBy(schema.orderLineItems.sortOrder);
  const before = await reload();
  expect(before.map(line => [line.specsJson?.customTitle, line.productId, line.totalPrice]))
    .toEqual([[titles[0], product, "20.00"], [titles[1], product, "10.00"]]);
  const rename = { customTitle: "Raccoon decals", expectedUpdatedAt: before[0].updatedAt.toISOString() };
  const renamed = await request(app).patch(`/api/order-line-items/${before[0].id}`).send(rename).expect(200);
  expect(renamed.body).toMatchObject({ id: before[0].id, orderId, specsJson: { customTitle: rename.customTitle } });
  const renamedRow = (await reload())[0];
  expect(renamed.body.updatedAt).toBe(renamedRow.updatedAt.toISOString());
  expect(renamedRow.updatedAt.getTime()).toBeGreaterThan(before[0].updatedAt.getTime());
  await request(app).patch(`/api/order-line-items/${before[0].id}`).send(rename).expect(409);
  expect((await reload())[0]).toEqual(renamedRow);

  const cleared = await request(app).patch(`/api/order-line-items/${before[1].id}`).send({ customTitle: "" }).expect(200);
  expect(cleared.body.specsJson).not.toHaveProperty("customTitle");
  const set = await request(app).patch(`/api/order-line-items/${before[1].id}?view=line-editor`)
    .send({ customTitle: "New heading", expectedUpdatedAt: cleared.body.updatedAt }).expect(200);
  expect(set.body).toMatchObject({ id: before[1].id, orderId });
  expect(set.body).not.toHaveProperty("specsJson");
  const fresh = await request(app).get(`/api/orders/${orderId}`).expect(200);
  expect(fresh.body.lineItems.find((line: { id: string }) => line.id === before[1].id))
    .toMatchObject({ updatedAt: set.body.updatedAt, specsJson: { customTitle: "New heading", notes: "Original note" } });
  await request(app).patch(`/api/order-line-items/${before[1].id}`).send({ customTitle: "", expectedUpdatedAt: set.body.updatedAt }).expect(200);
  const after = await reload();
  expect(after.map(line => line.specsJson?.customTitle)).toEqual(["Raccoon decals", undefined]);
  after.forEach((line, i) => {
    expect(line).toMatchObject({ productId: product, description: before[i].description, totalPrice: before[i].totalPrice,
      pricedAt: before[i].pricedAt, pbv2SnapshotJson: before[i].pbv2SnapshotJson, specsJson: { notes: "Original note" } });
  });
  const snapshots = await db.select().from(schema.invoiceLineItems)
    .where(eq(schema.invoiceLineItems.orderLineItemId, before[0].id));
  expect(snapshots[0].specsJson?.customTitle).toBe(titles[0]);
  const { getOrderTravelerSource } = await import("../services/orderTravelerSourceService");
  const traveler = await getOrderTravelerSource(org, orderId);
  expect(traveler?.lineItems.map(line => line.description)).toEqual(["Raccoon decals", before[1].description]);
  const { hydrateInvoiceLineItemsWithProductIdentity } = await import("../services/invoiceLinePresentation.service");
  const presented = await hydrateInvoiceLineItemsWithProductIdentity({ organizationId: org, lineItems: snapshots });
  expect(presented[0].productName).toBe("Raccoon stickers");
});

test("a database failure after a heading write rolls back the order line and returns an error", async () => {
  const response = await post(fixture("Heading rollback fixture")).expect(200);
  const orderId = response.body.id;
  const readLines = () => db.select().from(schema.orderLineItems)
    .where(eq(schema.orderLineItems.orderId, orderId)).orderBy(schema.orderLineItems.sortOrder);
  const readAudit = () => db.select().from(schema.orderAuditLog)
    .where(eq(schema.orderAuditLog.orderId, orderId)).orderBy(schema.orderAuditLog.id);
  const [before, audit] = await Promise.all([readLines(), readAudit()]);
  // The line UPDATE succeeds first. The later order totals UPDATE fails inside the same transaction.
  await db.execute(sql`alter table orders add constraint heading_rollback_fixture
    check (label is distinct from 'Heading rollback fixture') not valid`);
  try {
    await request(app).patch(`/api/order-line-items/${before[0].id}`)
      .send({ customTitle: "Must roll back", expectedUpdatedAt: before[0].updatedAt.toISOString() })
      .expect(500, { message: "Failed to update order line item" });
    expect(await readLines()).toEqual(before);
    expect(await readAudit()).toEqual(audit);
  } finally {
    await db.execute(sql`alter table orders drop constraint heading_rollback_fixture`);
  }
});

test("line headings stay with the duplicate below its source and flow into a new invoice draft", async () => {
  const input = fixture("Line copy");
  const root = await post({ ...input, lineItems: input.lineItems.map((line, index) => ({
    ...line, specsJson: { customTitle: index === 0 ? "Raccoon decals" : "Jar labels" },
  })) }).expect(200);
  const sourceLines = await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.orderId, root.body.id))
    .orderBy(schema.orderLineItems.sortOrder);
  const [replacement] = await db.insert(schema.orders).values({
    organizationId: org, orderNumber: randomUUID(), customerId: buyer, createdByUserId: actor,
    redoRootOrderId: root.body.id, redoSourceOrderId: root.body.id, redoReason: "Print quality",
    redoExplanation: "Invoice draft fixture", redoDisposition: "charge_customer", redoRequestKey: randomUUID(),
    redoRequestFingerprint: randomUUID(), promisedDate: "2026-12-15",
  }).returning();
  const lines = await db.insert(schema.orderLineItems).values(input.lineItems.map((line, index) => ({
    ...line, width: "3", height: "4", unitPrice: "10", totalPrice: "10", orderId: replacement.id,
    redoSourceLineItemId: sourceLines[index].id, specsJson: sourceLines[index].specsJson,
  }))).returning();
  const { createInvoiceFromOrder } = await import("../invoicesService");
  const draft = await createInvoiceFromOrder(org, replacement.id, actor, { terms: "net_30" });
  expect(draft.status).toBe("draft");
  const snapshotNames = async () => (await db.select().from(schema.invoiceLineItems)
    .where(eq(schema.invoiceLineItems.invoiceId, draft.id)).orderBy(schema.invoiceLineItems.sortOrder))
    .map(row => row.specsJson?.customTitle);
  expect(await snapshotNames()).toEqual(["Raccoon decals", "Jar labels"]);

  await request(app).patch(`/api/order-line-items/${lines[0].id}`).send({ customTitle: "Replacement decals" }).expect(200);
  expect(await snapshotNames()).toEqual(["Replacement decals", "Jar labels"]);

  const [tree] = await db.insert(schema.pbv2TreeVersions).values({
    organizationId: org, productId: product, status: "ACTIVE", schemaVersion: 2,
    treeJson: { schemaVersion: 2, status: "ACTIVE", rootNodeIds: [], nodes: {}, edges: [],
      meta: { pricingProfileKey: "qty_only", pricingV2: { base: { perPieceCents: 2000 } } } },
  }).returning();
  await db.update(schema.products).set({ pbv2ActiveTreeVersionId: tree.id, pricingProfileKey: "qty_only", measurementMode: "quantity_only", pricingMode: "quantity" }).where(eq(schema.products.id, product));
  const copied = await request(app).post("/api/order-line-items").set("Idempotency-Key", `${Date.now()}:${randomUUID()}`).send({
    ...input.lineItems[0], orderId: root.body.id, duplicateSourceLineItemId: sourceLines[0].id,
    specsJson: sourceLines[0].specsJson, sortOrder: 1,
  });
  expect({ status: copied.status, error: copied.body.message }).toEqual({ status: 200, error: undefined });
  const saved = await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.orderId, root.body.id))
    .orderBy(schema.orderLineItems.sortOrder);
  expect(saved.map(line => line.id)).toEqual([sourceLines[0].id, copied.body.id, sourceLines[1].id]);
  expect(saved[1]).toMatchObject({ productId: product, totalPrice: sourceLines[0].totalPrice, specsJson: { customTitle: "Raccoon decals" } });
});

test("direct create commits billed Invoice, snapshots, indexed artwork, and a linked proof", async () => {
  const uploadIds = await Promise.all([stagedPng("first.png"), stagedPng("second.png")]);
  const input = fixture("M4 successful create");
  const response = await post({
    ...input, routeAfterSave: "route_eligible",
    lineItems: input.lineItems.map((line, index) => ({ ...line, pendingOrderAttachmentUploadIds: [uploadIds[index]] })),
  });
  expect({ status: response.status, error: response.body.error, warnings: response.body.warnings })
    .toEqual({ status: 200, error: undefined, warnings: undefined });
  const [order] = await byLabel(input.label);
  expect(response.body.data.order.id).toBe(order.id);
  expect(response.body.id).toBe(order.id);
  expect(response.body.data.invoice).toBeUndefined();
  expect(order.total).toBe("28.00");
  const lines = await db.select().from(schema.orderLineItems)
    .where(eq(schema.orderLineItems.orderId, order.id)).orderBy(schema.orderLineItems.sortOrder);
  expect(lines.map(line => line.pbv2SnapshotJson)).toEqual(input.lineItems.map(line => line.pbv2SnapshotJson));
  const invoices = await db.select().from(schema.invoices).where(eq(schema.invoices.orderId, order.id));
  expect(invoices).toHaveLength(1);
  expect(invoices[0]).toMatchObject({ organizationId: org, customerId: buyer, status: "billed", issuedAt: expect.anything(), totalCents: 2800 });
  const invoiceLines = await db.select().from(schema.invoiceLineItems).where(eq(schema.invoiceLineItems.invoiceId, invoices[0].id));
  expect(invoiceLines.map(line => line.orderLineItemId).sort()).toEqual(lines.map(line => line.id).sort());
  expect(invoiceLines.map(line => line.lineTotalCents).sort()).toEqual([1000, 2000]);
  const attachments = await db.select().from(schema.orderAttachments).where(eq(schema.orderAttachments.orderId, order.id));
  for (const [index, filename] of [[0, "first.png"], [1, "second.png"]] as const) {
    const attachment = attachments.find(item => item.role === "artwork" && item.originalFilename === filename);
    expect(attachment).toMatchObject({ orderLineItemId: lines[index].id, fileRecordId: expect.any(String) });
    const original = await db.select().from(schema.lineItemFiles).where(eq(schema.lineItemFiles.lineItemId, lines[index].id));
    expect(original).toEqual(expect.arrayContaining([expect.objectContaining({
      role: "original", fileRecordId: attachment?.fileRecordId, sourceOrderAttachmentId: attachment?.id,
    })]));
  }
  const versions = await db.select().from(schema.lineItemProofVersions).where(eq(schema.lineItemProofVersions.lineItemId, lines[0].id));
  expect(versions).toHaveLength(1);
  expect(attachments.find(item => item.id === versions[0].proofFileId)).toMatchObject({
    role: "proof", orderLineItemId: lines[0].id,
    fileRecordId: attachments.find(item => item.role === "artwork" && item.orderLineItemId === lines[0].id)?.fileRecordId,
  });
  expect(response.body.data.routingResult).toEqual(expect.arrayContaining([
    expect.objectContaining({ lineItemId: lines[0].id, destination: "Proofing" }),
  ]));
});

test("rejecting the commercial transaction after its writes rolls back Order, lines and linked Invoice", async () => {
  const begin = db.transaction.bind(db);
  let insertedIds: string[] = [];
  const spy = jest.spyOn(db, "transaction").mockImplementationOnce(async run => begin(async tx => {
    const {order} = await run(tx) as {order:{ id: string; lineItems: { id: string }[] }};
    const [invoice] = await tx.select().from(schema.invoices).where(eq(schema.invoices.orderId, order.id));
    insertedIds = [order.id, ...order.lineItems.map(line => line.id), invoice.id];
    throw new Error("fixture rejection before commercial commit");
  }));
  const input = fixture("M4 rolled back create");
  try {
    const response = await post(input).expect(500);
    expect(response.body.error).toBe("fixture rejection before commercial commit");
  } finally {
    spy.mockRestore();
  }
  expect(insertedIds).toHaveLength(4);
  expect(await byLabel(input.label)).toHaveLength(0);
  expect(await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.orderId, insertedIds[0]))).toHaveLength(0);
  expect(await db.select().from(schema.invoices).where(eq(schema.invoices.id, insertedIds[3]))).toHaveLength(0);
});

function rejectAuditInsert(step:string) {
  const begin=db.transaction.bind(db);
  return jest.spyOn(db,'transaction').mockImplementationOnce(run=>begin(async tx=>{
    const insert=tx.insert.bind(tx);
    jest.spyOn(tx,'insert').mockImplementation(((table:typeof schema.auditLogs)=>{
      const statement=insert(table);
      if(table===schema.auditLogs){const values=statement.values.bind(statement);statement.values=((v:typeof schema.auditLogs.$inferInsert)=>{
        if(step==='proof override audit'?v.actionType==='PROOF_APPROVAL_MANUAL_OVERRIDE':v.actionType==='CREATE'&&(step==='route audit'?!!v.newValues:!v.newValues)) throw new Error('fixture transactional audit rejection');
        return values(v);
      }) as typeof statement.values;}
      return statement;
    }) as typeof tx.insert);
    return run(tx);
  }));
}
test("route audit failure rolls the unkeyed commercial submission back", async () => {
  const spy = rejectAuditInsert('route audit');
  const input = fixture("M4 post-commit failure");
  try {
    const response = await post(input).expect(500);
    expect(response.body).toMatchObject({ code: "ORDER_CREATE_FAILED", error: "fixture transactional audit rejection" });
  } finally {
    spy.mockRestore();
  }
  expect(await byLabel(input.label)).toHaveLength(0);
});

async function expectOneCommercialResult(label: string, expectedId: string, expectedActor = actor) {
  const orders = await byLabel(label);
  expect(orders.map(order => order.id)).toEqual([expectedId]);
  expect(orders[0].createdByUserId).toBe(expectedActor);
  const receipts = await db.select().from(schema.staffOrderCreateRequests)
    .where(eq(schema.staffOrderCreateRequests.orderId, expectedId));
  expect(receipts).toHaveLength(1);
  expect(receipts[0]).toMatchObject({ organizationId: org, actorUserId: expectedActor, operation: "orders:create" });
  const invoices = await db.select().from(schema.invoices).where(eq(schema.invoices.orderId, expectedId));
  expect(invoices).toHaveLength(1);
  expect(invoices[0]).toMatchObject({ organizationId: org, orderId: expectedId, status: "billed", issuedAt: expect.anything(), totalCents: 2800 });
  const lines = await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.orderId, expectedId));
  const invoiceLines = await db.select().from(schema.invoiceLineItems).where(eq(schema.invoiceLineItems.invoiceId, invoices[0].id));
  expect(invoiceLines.map(line => line.orderLineItemId).sort()).toEqual(lines.map(line => line.id).sort());
  for (const line of lines) {
    expect(invoiceLines.find(item => item.orderLineItemId === line.id)?.pbv2SnapshotJson).toEqual(line.pbv2SnapshotJson);
  }
  expect(lines.map(line => line.pbv2SnapshotJson).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))))
    .toEqual([{ pricing: { totalCents: 1000 } }, { pricing: { totalCents: 2000 } }]);
  return { receipt: receipts[0], invoiceId: invoices[0].id };
}

test.each(["canonical audit", "route audit", "proof override audit"])("keyed create recovers after %s rejection without replaying the follow-up", async step => {
  const input = fixture(`R1 ${step}`);
  const key = randomUUID();
  if (step === "proof override audit") {
    await db.update(schema.organizations).set({ settings: {} }).where(eq(schema.organizations.id, org));
    await db.update(schema.products).set({ requiresProofApproval: true }).where(eq(schema.products.id, product));
    input.lineItems = input.lineItems.map(line => ({ ...line, requiresProofApproval: false }));
  }
  const injection=rejectAuditInsert(step);
  try {
    const rejected=await keyed(input,key).expect(500);
    expect(rejected.body.error).toBe('fixture transactional audit rejection');
    expect(await byLabel(input.label)).toHaveLength(0);
    const first = await keyed(input, key).expect(200);
    const id = first.body.data.order.id;
    expect(first.body).toMatchObject({ success: true, id });
    const before = await expectOneCommercialResult(input.label, id);
    expect(before.receipt.followUpVerified).toBe(true);
    const auditRows=await db.select().from(schema.auditLogs).where(eq(schema.auditLogs.entityId,id));
    const second = await keyed(input, key).expect(200);
    expect(second.body).toMatchObject({ id, data: { recovered: true } });
    expect(await expectOneCommercialResult(input.label, id)).toEqual(before);
    expect(await db.select().from(schema.auditLogs).where(eq(schema.auditLogs.entityId,id))).toEqual(auditRows);
  } finally {
    injection.mockRestore();
    if (step === "proof override audit") {
      await db.update(schema.organizations).set({ settings: { preferences: { proofing: { policy: "manual_requested_only" } } } } as Partial<typeof schema.organizations.$inferInsert>).where(eq(schema.organizations.id, org));
      await db.update(schema.products).set({ requiresProofApproval: false }).where(eq(schema.products.id, product));
    }
  }
});

test("concurrent same-process requests, a lost response and a retry after two minutes recover one Order", async () => {
  const input = fixture("R1 lost response");
  const key = randomUUID();
  let disconnected = false;
  await Promise.all([
    keyed(input, key).set("x-fixture-drop-response", "yes").then(
      () => { throw new Error("Expected the response to be dropped"); },
      error => { if (error.code !== "ECONNRESET") throw error; disconnected = true; },
    ),
    keyed(input, key).expect(200),
  ]);
  expect(disconnected).toBe(true);
  const [saved] = await byLabel(input.label);
  const before = await expectOneCommercialResult(input.label, saved.id);
  const auditBefore = await db.select().from(schema.auditLogs).where(eq(schema.auditLogs.entityId, saved.id));
  const clock = jest.spyOn(Date, "now").mockReturnValue(Date.now() + 121_000);
  try {
    const retry = await keyed(input, key).expect(200);
    expect(retry.body).toMatchObject({ id: saved.id, data: { recovered: true } });
    expect(retry.body.data.followUpWarning).toBeUndefined();
  } finally {
    clock.mockRestore();
  }
  expect(await expectOneCommercialResult(input.label, saved.id)).toEqual(before);
  expect(await db.select().from(schema.auditLogs).where(eq(schema.auditLogs.entityId, saved.id))).toEqual(auditBefore);
  const conflict = await keyed({ ...input, lineItems: [] }, key).expect(409);
  expect(conflict.body.code).toBe("IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD");
});

test("a lost commit acknowledgment is recovered from the receipt before any follow-up", async () => {
  const input = fixture("R1 lost commit acknowledgement");
  const key = randomUUID();
  const begin = db.transaction.bind(db);
  const transaction = jest.spyOn(db, "transaction").mockImplementationOnce(async run => {
    await begin(run);
    throw new Error("Synthetic COMMIT acknowledgment lost");
  });
  try {
    const response = await keyed(input, key).expect(200);
    expect(response.body.data).toMatchObject({ recovered: true, followUpWarning: expect.any(String) });
    const id = response.body.id;
    expect((await expectOneCommercialResult(input.label, id)).receipt.followUpVerified).toBe(false);
    const audits=await db.select().from(schema.auditLogs).where(eq(schema.auditLogs.entityId,id));expect(audits).toHaveLength(2);
    expect((await keyed(input, key).expect(200)).body.id).toBe(id);
    await expectOneCommercialResult(input.label, id);
    expect(await db.select().from(schema.auditLogs).where(eq(schema.auditLogs.entityId, id))).toEqual(audits);

    const { orderCreateEffects, ORDER_EFFECT_RETRY_MS } = await import('../services/orders/orderCreateEffects');
    const effects = () => db.select().from(orderCreateEffects).where(eq(orderCreateEffects.orderId, id));
    const missed = await effects();
    expect(missed.length).toBeGreaterThan(0);
    const due = Math.min(...missed.map(effect => effect.updatedAt.getTime())) + ORDER_EFFECT_RETRY_MS;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(due - 1);
    try {
      expect((await app.locals.recoverPendingOrderCreateEffects()).nextDueAt).toEqual(new Date(due));
      expect(await effects()).toEqual(missed);
      clock.mockReturnValue(due);
      await Promise.all([app.locals.recoverPendingOrderCreateEffects(), app.locals.recoverPendingOrderCreateEffects()]);
      expect((await effects()).every(effect => effect.state === 'done')).toBe(true);
      expect((await expectOneCommercialResult(input.label, id)).receipt.followUpVerified).toBe(true);
      const finished = await effects();
      await app.locals.recoverPendingOrderCreateEffects();
      expect(await effects()).toEqual(finished);
    } finally { clock.mockRestore(); }
  } finally {
    transaction.mockRestore();
  }
});

test("body key precedence and normalized request fingerprint survive header-only replay", async () => {
  const input = fixture("R1 key precedence");
  const key = randomUUID();
  const created = await post({ ...input, ...{ idempotencyKey: ` ${key} ` } }).set("Idempotency-Key", "ignored-header").expect(200);
  const replayed = await post(input).set("X-Idempotency-Key", key).expect(200);
  expect(replayed.body).toMatchObject({ id: created.body.id, data: { recovered: true } });
  await expectOneCommercialResult(input.label, created.body.id);
});

test("receipt keys are actor- and tenant-scoped, and separate keys allow identical Orders", async () => {
  const input = fixture("R1 legitimately separate");
  const key = randomUUID();
  const original = await keyed(input, key).expect(200);
  expect(original.body.data.recovered).toBeUndefined();
  expect(original.body.data.followUpWarning).toBeUndefined();
  const sameDetailsNewKey = await keyed(input, randomUUID()).expect(200);
  const otherActor = randomUUID();
  await db.insert(schema.users).values({ id: otherActor, email: `${otherActor}@example.test`, role: "admin" });
  await db.insert(schema.userOrganizations).values({ userId: otherActor, organizationId: org, role: "admin" });
  const actorResult = await keyed(input, key).set("x-fixture-actor", otherActor).expect(200);
  expect(actorResult.body.createdByUserId).toBe(otherActor);
  expect(new Set([original.body.id, sameDetailsNewKey.body.id, actorResult.body.id]).size).toBe(3);

  const otherOrg = randomUUID();
  await db.insert(schema.organizations).values({ id: otherOrg, name: "Other synthetic tenant", slug: otherOrg });
  await db.insert(schema.userOrganizations).values({ userId: actor, organizationId: otherOrg, role: "admin" });
  const tenantResult = await keyed(input, key).set("x-fixture-org", otherOrg).expect(404);
  expect(tenantResult.body).toMatchObject({ code: "ORDER_CUSTOMER_NOT_FOUND" });
  expect(tenantResult.body.id).toBeUndefined();
  expect(await byLabel(input.label)).toHaveLength(3);
});

test("pre-commit rollback removes the keyed receipt with the Order and Invoice", async () => {
  const {orderCreateEffects}=await import('../services/orders/orderCreateEffects');
  const input = fixture("R1 atomic rollback");
  const key = randomUUID();
  const begin = db.transaction.bind(db);
  let rolledBackOrderId = "";
  const transaction = jest.spyOn(db, "transaction").mockImplementationOnce(async run => begin(async tx => {
    const result = await run(tx) as { order: { id: string } };
    rolledBackOrderId = result.order.id;
    expect(await tx.select().from(orderCreateEffects).where(eq(orderCreateEffects.orderId,rolledBackOrderId))).toHaveLength(2);
    expect(await tx.select().from(schema.staffOrderCreateRequests).where(eq(schema.staffOrderCreateRequests.orderId, rolledBackOrderId))).toHaveLength(1);
    expect(await tx.select().from(schema.invoices).where(eq(schema.invoices.orderId, rolledBackOrderId))).toHaveLength(1);
    throw new Error("R1 injected commercial rollback");
  }));
  try {
    await keyed(input, key).expect(500);
  } finally {
    transaction.mockRestore();
  }
  expect(rolledBackOrderId).toBeTruthy();
  expect(await db.select().from(orderCreateEffects).where(eq(orderCreateEffects.orderId,rolledBackOrderId))).toHaveLength(0);
  expect(await db.select().from(schema.staffOrderCreateRequests).where(eq(schema.staffOrderCreateRequests.orderId, rolledBackOrderId))).toHaveLength(0);
  expect(await db.select().from(schema.invoices).where(eq(schema.invoices.orderId, rolledBackOrderId))).toHaveLength(0);
  expect(await byLabel(input.label)).toHaveLength(0);
  const retry = await keyed(input, key).expect(200);
  await expectOneCommercialResult(input.label, retry.body.id);
});

test('same-order bundle relink uses identical native and reviewed prices and rejects cross-order parents',async()=>{
  const {staffOperationsFor}=await import('../operations');const registry=staffOperationsFor(app);
  const {resolveOrganizationRoleAuthority}=await import('@shared/organizationRoleAuthority');const who={organizationId:org,userId:actor,organizationRole:'admin',permissions:[...resolveOrganizationRoleAuthority('admin').grants]};
  const {createCleanCapabilityGateway}=await import('../services/assistant/cleanCapabilityGateway');const gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry});
  const {dispatchNativeGoFixture}=await import('./helpers/nativeGoFixture');
  const prices=[];let foreign='';
  for(const mode of ['go','native']){const order=(await request(app).post('/api/orders').send(fixture(`bundle ${mode}`)).expect(200)).body;
    const [parent,child]=order.lineItems;await db.update(schema.orderLineItems).set({lineItemRole:'parent'}).where(eq(schema.orderLineItems.id,parent.id));
    const args={lineItemId:child.id,parentLineItemId:parent.id};
    if(mode==='go'){foreign=parent.id;const review=await dispatchNativeGoFixture(app,gateway,who,'orders.relinkLine',args);await review.go().expect(200);await review.go().expect(200);}else{
      await expect(registry.preview('orders.relinkLine',who,{...args,parentLineItemId:foreign})).rejects.toThrow('same quote or order');
      await request(app).patch(`/api/order-line-items/${child.id}/parent`).send({parentLineItemId:parent.id}).expect(200);}
    const [saved]=await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.id,child.id));expect(saved.parentLineItemId).toBe(parent.id);
    const [bundle]=await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.id,parent.id));prices.push(bundle.totalPrice);
  }expect(prices[1]).toBe(prices[0]);
});

test('staff line detail, list, artwork projections and bulk status share scoped native contracts',async()=>{
  const {staffOperationsFor}=await import('../operations');const registry=staffOperationsFor(app);
  const {createCleanCapabilityGateway}=await import('../services/assistant/cleanCapabilityGateway');const gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry});
  const {dispatchNativeGoFixture}=await import('./helpers/nativeGoFixture');const {resolveOrganizationRoleAuthority}=await import('@shared/organizationRoleAuthority');
  const who={organizationId:org,userId:actor,organizationRole:'admin',permissions:[...resolveOrganizationRoleAuthority('admin').grants]};
  for(const mode of ['native','go']){
    const input=fixture('line projections '+mode);const uploadId=await stagedPng('fixture-preview.png');
    Object.assign(input.lineItems[0],{pendingOrderAttachmentUploadIds:[uploadId],pendingOrderArtworkAllocations:[{uploadId,role:'artwork',productionQuantity:1,productionGroupId:null}]});
    const order=(await post(input).expect(200)).body;const first=order.lineItems[0].id;
    for(const [id,args,path] of [['orders.lineItems',{orderId:order.id},`/api/orders/${order.id}/line-items`],['orders.lineItem',{lineItemId:first},`/api/order-line-items/${first}`],['orders.lineItemPreviews',{orderId:order.id},`/api/orders/${order.id}/line-item-previews`]] as const){const body=(await request(app).get(path).expect(200)).body;expect(JSON.parse(JSON.stringify(await registry.read(id,who,args)))).toEqual(body);await expect(registry.read(id,{...who,organizationId:randomUUID()},args)).rejects.toMatchObject({status:404});
      if(id==='orders.lineItemPreviews'){expect(body.data[first].thumbCount).toBe(1);const [thumb]=body.data[first].previews;expect(Object.keys(thumb).sort()).toEqual(['artworkId','fileRecordId','thumbnailUrl']);expect(thumb.thumbnailUrl).toBe(`/api/artwork/file-records/${thumb.fileRecordId}/content?variant=thumbnail`);}}
    const path=`/api/orders/${order.id}/line-items/status`;const fields={status:'canceled',lineItemIds:[first]};await request(app).patch(path).send({...fields,lineItemIds:[first,randomUUID()]}).expect(404);await request(app).patch(path).send({...fields,lineItemIds:'invalid'}).expect(400);
    const {withOperationalEventScope}=await import('../services/operationalDependencyEvents');await expect(withOperationalEventScope(()=>db.transaction(async tx=>{await registry.execute('orders.bulkLineStatus',who,{orderId:order.id,status:'canceled'},tx);throw new Error('rollback bulk statuses');}))).rejects.toThrow('rollback bulk statuses');expect((await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.orderId,order.id))).every(l=>l.status!=='canceled')).toBe(true);
    if(mode==='go'){const args={...fields,orderId:order.id};const stale=await dispatchNativeGoFixture(app,gateway,who,'orders.bulkLineStatus',args);await db.update(schema.orderLineItems).set({description:'Revised label'}).where(eq(schema.orderLineItems.id,first));await stale.go().expect(409);const go=await dispatchNativeGoFixture(app,gateway,who,'orders.bulkLineStatus',args);await go.go().expect(200);await go.go().expect(200);}else expect((await request(app).patch(path).send(fields).expect(200)).body.updatedCount).toBe(1);
    const lines=await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.orderId,order.id));expect(lines.filter(l=>l.status==='canceled').map(l=>l.id)).toEqual([first]);expect(await db.select().from(schema.orderAuditLog).where(and(eq(schema.orderAuditLog.orderId,order.id),eq(schema.orderAuditLog.actionType,'bulk_line_item_status_update')))).toHaveLength(1);
    expect((await request(app).patch(path).send({status:'canceled'}).expect(200)).body.updatedCount).toBe(1);expect((await request(app).patch(path).send({status:'canceled',lineItemIds:[]}).expect(200)).body.updatedCount).toBe(0);
    await db.update(schema.orders).set({state:'closed'}).where(eq(schema.orders.id,order.id));await request(app).patch(path).send(fields).expect(409);
  }
});

test('dimension-priced replacement, routing and subsequent size revision agree through native PATCH and GO',async()=>{
  const {staffOperationsFor}=await import('../operations');const registry=staffOperationsFor(app);
  const {createCleanCapabilityGateway}=await import('../services/assistant/cleanCapabilityGateway');const gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry});
  const {dispatchNativeGoFixture}=await import('./helpers/nativeGoFixture');const {resolveOrganizationRoleAuthority}=await import('@shared/organizationRoleAuthority');
  const who={organizationId:org,userId:actor,organizationRole:'admin',permissions:[...resolveOrganizationRoleAuthority('admin').grants]};
  const [product]=await db.insert(schema.products).values({organizationId:org,name:'Area replacement',description:'Local fixture',isActive:true,isTaxable:false,measurementMode:'dimensions_required',pricingProfileKey:'default',pricingMode:'area',requiresProductionJob:false}).returning();
  const [version]=await db.insert(schema.pbv2TreeVersions).values({organizationId:org,productId:product.id,status:'ACTIVE',schemaVersion:2,treeJson:{schemaVersion:2,rootNodeIds:['finish'],nodes:{finish:{id:'finish',kind:'question',label:'Finish',input:{type:'select',selectionKey:'finish',defaultValue:'matte'},choices:[{id:'matte',value:'matte',label:'Matte'}]}},meta:{pricingV2:{base:{perSqftCents:400}}}}}).returning();
  await db.update(schema.products).set({pbv2ActiveTreeVersionId:version.id}).where(eq(schema.products.id,product.id));
  const [newOwner]=await db.insert(schema.customers).values({organizationId:org,companyName:'Commercial owner fixture',status:'active'}).returning();
  const [primary]=await db.insert(schema.customerContacts).values({organizationId:org,customerId:newOwner.id,firstName:'Primary',lastName:'Fixture',isPrimary:true}).returning();
  for(const mode of ['go','native']){
    const order=(await post(fixture(`dimension ${mode}`)).expect(200)).body;const id=order.lineItems[0].id;
    const replace={productId:product.id,quantity:2,width:12,height:12,requiresDesign:true};
    const op='orders.editSavedLine',args={lineItemId:id,changes:replace};
    await expect(registry.preview(op,{...who,organizationRole:'employee'},args)).rejects.toMatchObject({status:404});
    const {withOperationalEventScope}=await import('../services/operationalDependencyEvents');
    await expect(withOperationalEventScope(()=>db.transaction(async tx=>{await registry.execute(op,who,args,tx);throw new Error('fixture rollback');}))).rejects.toThrow('fixture rollback');
    expect((await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.id,id)))[0].productId).not.toBe(product.id);
    for(const changes of [replace,{width:24,height:36}]){
      if(mode==='go'){const review=await dispatchNativeGoFixture(app,gateway,who,op,{lineItemId:id,changes});await review.go().expect(200);await review.go().expect(200);}
      else await request(app).patch(`/api/order-line-items/${id}`).send(changes).expect(200);
    }
    const [saved]=await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.id,id));expect(saved).toMatchObject({productId:product.id,quantity:2,requiresDesign:true,workflowState:'needs_design',pbv2TreeVersionId:version.id});
    expect([Number(saved.width),Number(saved.height),Number(saved.totalPrice)]).toEqual([24,36,48]);
    const mixed={customerId:newOwner.id,discount:3,taxOverrideMode:'exempt',poNumber:'QA-owner'};
    const [driftedBill]=await db.select().from(schema.invoices).where(eq(schema.invoices.orderId,order.id));
    await db.update(schema.invoiceLineItems).set({description:'Deliberately different billing snapshot'}).where(eq(schema.invoiceLineItems.invoiceId,driftedBill.id));
    await expect(withOperationalEventScope(()=>db.transaction(tx=>registry.execute('orders.editCommercialHeader',who,{orderId:order.id,changes:mixed},tx)))).rejects.toMatchObject({code:'ORDER_DISCOUNT_INVOICE_BLOCKED'});
    expect((await db.select().from(schema.invoices).where(eq(schema.invoices.orderId,order.id)))[0].customerId).toBe(buyer);
    const headerOrder=(await post(fixture(`financial ${mode}`)).expect(200)).body;
    const head={orderId:headerOrder.id,changes:mixed};
    await expect(registry.preview('orders.editCommercialHeader',{...who,organizationRole:'employee'},head)).rejects.toMatchObject({status:403});
    await expect(registry.preview('orders.editCommercialHeader',who,{...head,changes:{...mixed,upsPayer:{}}})).rejects.toMatchObject({status:400});
    await expect(withOperationalEventScope(()=>db.transaction(async tx=>{await registry.execute('orders.editCommercialHeader',who,head,tx);throw new Error('rollback header');}))).rejects.toThrow('rollback header');
    expect((await db.select().from(schema.invoices).where(eq(schema.invoices.orderId,order.id)))[0].customerId).toBe(buyer);
    if(mode==='go'){
      const stale=await dispatchNativeGoFixture(app,gateway,who,'orders.editCommercialHeader',head);
      // Same header, invoice and projected aggregate; a line tax value the writer replaces changed.
      const lineId=headerOrder.lineItems[0].id;
      await db.update(schema.orderLineItems).set({taxAmount:'7.89'}).where(eq(schema.orderLineItems.id,lineId));
      await stale.go().expect(409);
      expect((await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.id,lineId)))[0].taxAmount).toBe('7.89');
      expect((await db.select().from(schema.orders).where(eq(schema.orders.id,headerOrder.id)))[0].customerId).toBe(buyer);
      await db.update(schema.orderLineItems).set({taxAmount:headerOrder.lineItems[0].taxAmount}).where(eq(schema.orderLineItems.id,lineId));
      const review=await dispatchNativeGoFixture(app,gateway,who,'orders.editCommercialHeader',head);await review.go().expect(200);await review.go().expect(200);
    }
    else await request(app).patch(`/api/orders/${headerOrder.id}`).send(mixed).expect(200);
    const [changed]=await db.select().from(schema.orders).where(eq(schema.orders.id,headerOrder.id));const [bill]=await db.select().from(schema.invoices).where(eq(schema.invoices.orderId,headerOrder.id));
    expect(changed).toMatchObject({customerId:newOwner.id,contactId:primary.id,discount:'3.00',taxOverrideMode:'exempt',poNumber:'QA-owner'});expect(bill.customerId).toBe(newOwner.id);expect(Number(bill.total)).toBe(Number(changed.total));
    await db.update(schema.invoices).set({lastQbSyncedVersion:bill.invoiceVersion,syncedAt:new Date()}).where(eq(schema.invoices.id,bill.id));
    const override={customerId:buyer,contactId:null,invoiceId:bill.id,invoiceVersion:bill.invoiceVersion,orderUpdatedAt:new Date(changed.updatedAt).toISOString(),confirmed:true,reason:'Correct synthetic billing identity; accounting follow-up required'};
    const overrideArgs={orderId:changed.id,...override};
    await expect(registry.preview('orders.overrideBillingOwnership',{...who,organizationRole:'employee'},overrideArgs)).rejects.toMatchObject({status:404});
    if(mode==='go'){const stale=await dispatchNativeGoFixture(app,gateway,who,'orders.overrideBillingOwnership',overrideArgs);await db.update(schema.invoices).set({invoiceVersion:bill.invoiceVersion+1}).where(eq(schema.invoices.id,bill.id));await stale.go().expect(409);overrideArgs.invoiceVersion++;
      const review=await dispatchNativeGoFixture(app,gateway,who,'orders.overrideBillingOwnership',overrideArgs);expect((await db.select().from(schema.invoices).where(eq(schema.invoices.id,bill.id)))[0].customerId).toBe(newOwner.id);await review.go().expect(200);await review.go().expect(200);}
    else await request(app).post(`/api/orders/${changed.id}/billing-ownership-override`).send(override).expect(200);
    const [overridden]=await db.select().from(schema.invoices).where(eq(schema.invoices.id,bill.id));expect(overridden).toMatchObject({customerId:buyer,total:bill.total,qbSyncStatus:'needs_resync'});
    expect(await db.select().from(schema.auditLogs).where(and(eq(schema.auditLogs.entityId,bill.id),eq(schema.auditLogs.actionType,'invoice_billing_ownership_override')))).toHaveLength(1);
    await db.update(schema.orders).set({state:'canceled'}).where(eq(schema.orders.id,order.id));await expect(registry.preview(op,who,args)).rejects.toMatchObject({status:409});
    await expect(registry.preview('orders.editCommercialHeader',who,{...head,orderId:order.id})).rejects.toMatchObject({status:403});
  }
});

test("a retained receipt whose result is missing returns a controlled conflict", async () => {
  const input = fixture("R1 missing Order");
  const key = randomUUID();
  const first = await keyed(input, key).expect(200);
  const [receipt] = await db.select().from(schema.staffOrderCreateRequests).where(eq(schema.staffOrderCreateRequests.orderId, first.body.id));
  // Simulate a removed Order while keeping the independent receipt.
  await db.update(schema.staffOrderCreateRequests).set({ orderId: randomUUID() })
    .where(and(eq(schema.staffOrderCreateRequests.organizationId, org), eq(schema.staffOrderCreateRequests.keyHash, receipt.keyHash)));
  const confirmed = await keyed(input, key).expect(409);
  expect(confirmed.body.code).toBe("ORDER_CREATE_RESULT_REMOVED");
  expect(await byLabel(input.label)).toHaveLength(1);
});

function startWorker(input: ReturnType<typeof fixture>, key: string) {
  const { DATABASE_URL: _db, MIGRATION_DATABASE_URL: _migration, DIRECT_DATABASE_URL: _direct, ...fixtureEnv } = process.env;
  const child = spawn(process.execPath, [
    "--import", "tsx", "server/tests/helpers/staffOrderRetry.postgres.child.mjs",
  ], { env: { ...fixtureEnv, STAFF_ORDER_RETRY_FIXTURE: JSON.stringify({ org, actor, input, key }) },
    stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true });
  let output = "";
  child.stdout?.on("data", chunk => { output += String(chunk); });
  child.stderr?.on("data", chunk => { output += String(chunk); });
  const message = (kind: string) => new Promise<string>((resolve, reject) => {
    const timeout = setTimeout(() => finish(new Error(`Worker timed out: ${output.slice(-1200)}`)), 60_000);
    const onClose = (code: number) => finish(new Error(`Worker exited ${code}: ${output.slice(-1600)}`));
    const onMessage = (data: { kind?: string; orderId?: string }) => {
      if (data.kind === kind) finish(undefined, data.orderId ?? "");
    };
    function finish(error?: Error, value = "") {
      clearTimeout(timeout);
      child.off("message", onMessage);
      child.off("close", onClose);
      child.off("error", finish);
      if (error) reject(error);
      else resolve(value);
    }
    child.on("message", onMessage);
    child.once("close", onClose);
    child.once("error", finish);
  });
  return {
    ready: message("ready"),
    run: async () => {
      const done = message("result");
      const closed = once(child, "close");
      child.send({ kind: "submit" });
      const id = await done;
      const [code] = await closed;
      expect(code).toBe(0);
      return id;
    },
    stop: () => { if (child.exitCode === null) child.kill(); },
  };
}

test("independent API processes serialize concurrent creates and a fresh process replays the committed receipt", async () => {
  const input = fixture("R1 independent processes");
  const key = randomUUID();
  const workers = [startWorker(input, key), startWorker(input, key)];
  try {
    await Promise.all(workers.map(worker => worker.ready));
    const [first, second] = await Promise.all(workers.map(worker => worker.run()));
    expect(first).toBeTruthy();
    expect(second).toBe(first);
    const receipt = await expectOneCommercialResult(input.label, first);
    const restarted = startWorker(input, key);
    workers.push(restarted);
    await restarted.ready;
    expect(await restarted.run()).toBe(first);
    expect(await expectOneCommercialResult(input.label, first)).toEqual(receipt);
  } finally {
    workers.forEach(worker => worker.stop());
  }
}, 180_000);

test("creates shipping Orders with an optional encrypted UPS payer and safe idempotent readback", async () => {
  const previousKey = process.env.AI_SETTINGS_ENCRYPTION_KEY;
  process.env.AI_SETTINGS_ENCRYPTION_KEY = "disposable-order-ups-encryption";
  try {
    const companyInput = { ...fixture("UPS standard"), shippingMethod: "ship" };
    const standard = await post(companyInput);
    expect(standard.status).toBe(200);
    expect((await byLabel(companyInput.label))[0].carrier).toBeNull();
    const payerPath = (id: string) => `/api/orders/${id}/ups-payer`;
    expect((await request(app).get(payerPath(standard.body.id))).body.data).toEqual({ mode: "company" });
    const upsPayer = { mode: "third_party", accountNumber: "T1A2B3", country: "US", postalCode: "90210" };
    const input = { ...companyInput, label: "UPS external", shippingCents: null, carrier: "ups", upsPayer };
    const key = randomUUID();
    const created = await keyed(input, key);
    expect(created.status).toBe(200);
    const replay = await keyed(input, key);
    expect(replay.body.id).toBe(created.body.id);
    expect((await byLabel(input.label)).map(order => order.carrier)).toEqual(["UPS"]);
    expect(JSON.stringify([created.body, replay.body])).not.toContain(upsPayer.accountNumber);
    const readback = await request(app).get(payerPath(created.body.id));
    expect(readback.body.data).toEqual({ mode: "third_party", accountLast4: "A2B3", country: "US", postalCode: "90210" });
    expect(readback.headers["cache-control"]).toContain("no-store");
    const [stored] = await db.select().from(schema.upsTransportationPayers).where(eq(schema.upsTransportationPayers.orderId, created.body.id));
    expect(stored.encryptedPayer).toMatch(/^v1:/);
    expect(stored.encryptedPayer).not.toContain(upsPayer.accountNumber);
    const [invoice] = await db.select().from(schema.invoices).where(eq(schema.invoices.orderId, created.body.id));
    expect(invoice.shippingCents).toBe(0);
  } finally {
    if (previousKey === undefined) delete process.env.AI_SETTINGS_ENCRYPTION_KEY;
    else process.env.AI_SETTINGS_ENCRYPTION_KEY = previousKey;
  }
});

test.each(["FedEx", "USPS", "Regional Freight"])("creates a shipping Order with carrier %s without requiring an account", async carrier => {
  const input = { ...fixture(`Direct carrier ${carrier}`), shippingMethod: "ship", carrier, poNumber: "QA-Carrier" };
  const created = await post(input);
  expect(created.status).toBe(200);
  const read = await request(app).get(`/api/orders/${created.body.id}`);
  expect(read.body).toMatchObject({ id: created.body.id, carrier, poNumber: "QA-Carrier" });
});
