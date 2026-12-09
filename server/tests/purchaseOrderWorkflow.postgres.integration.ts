import { beforeAll, expect, jest, test } from "@jest/globals";
import { randomUUID } from "node:crypto";
import { AccountingRepository } from '../storage/accounting.repo';
import { createHash } from 'node:crypto';
import { mkdtemp,writeFile,rm } from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import { DrizzleAssistantRepository } from '../storage/assistant.repo';
import { presentNativeReview } from '@shared/nativeReviewPresentation';
import { assistantContextEnvelopeSchema } from '@shared/assistantContracts';
import { storageProviderConfigs,fileRecords,storagePlacements,aiMessageAttachments } from '@shared/schema';
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { db } from "../db";
import { accountingSyncJobs, auditLogs, companySettings, customers, inventoryAdjustments, materialProductLinks, materials, orders, organizations, payments, products, purchaseOrderLineItems, purchaseOrderPayments, purchaseOrderRevisions, purchaseOrders, users, vendors } from "@shared/schema";
import { registerProcurementRoutes } from "../routes/procurement.routes";
import { registerAssistantExecutionRoutes } from '../routes/assistantExecution.routes';
import { staffOperationsFor } from '../operations';
import { createCleanCapabilityGateway } from '../services/assistant/cleanCapabilityGateway';
import { dispatchNativeGoFixture } from './helpers/nativeGoFixture';
import { userOrganizations, organizationAiSettings, purchaseOrderVendorDocuments, purchaseOrderEmailQueue } from '@shared/schema';
import { deliverQueuedPurchaseOrderEmail } from '../services/purchasing/purchaseOrderEmailDelivery';
import { registerOrderRoutes } from "../routes/orders.routes";
import { safeTestDatabaseUrl } from "./helpers/safeTestDatabase";
import type { emailService } from "../emailService";
import { markInvoiceEmailDeliveryFailure } from "../services/invoiceEmailDeliveryFailure";
import { materialFamilyCreationService as families } from "../services/materialFamilyCreation.service";
import { materialFamilyAssignmentService } from "../services/materialFamilyAssignment.service";
import { materialMutationService } from "../services/materialMutation.service";
import { InventoryRepository } from "../storage/inventory.repo";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { tenantContext } from "../tenantContext";
import type { PurchaseAllocation } from "@shared/purchaseOrderWorkflow";

const url = safeTestDatabaseUrl({ TEST_DATABASE_URL: process.env.TEST_DATABASE_URL });
if (!url || url !== process.env.DATABASE_URL || !["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname)) throw new Error("Disposable PostgreSQL required.");

const org = randomUUID();
const otherOrg = randomUUID();
const actor = randomUUID();
const vendorId: string = randomUUID();
const foreignVendor = randomUUID();
const alternateVendor = randomUUID();
let orderId: string;
const sendEmail = jest.fn<typeof emailService.sendEmail>().mockResolvedValue("gmail-accepted");
function purchaseApp(tenant = org, canWrite = true, identity: "staff" | "anonymous" | "portal" = "staff") {
  const api = express();
  api.use(express.json());
  registerProcurementRoutes(api, {
    isAuthenticated: (req: express.Request, res: express.Response, next: express.NextFunction) => {
      if (identity === "anonymous") { res.sendStatus(401); return; }
      Object.assign(req, { user: { id: req.get('x-fixture-user')??actor, firstName: "Synthetic Buyer", accountType: identity === "portal" ? "PORTAL_CUSTOMER" : "STAFF" } });
      next();
    },
    tenantContext: identity === "portal" ? tenantContext : (req: express.Request, _res: express.Response, next: express.NextFunction) => {
      Object.assign(req, { organizationId: tenant, orgRole: canWrite ? 'admin' : 'member' });
      next();
    },
    isAdminOrOwner: (_req: express.Request, res: express.Response, next: express.NextFunction) => {
      if (canWrite) next(); else res.sendStatus(403);
    },
  }, sendEmail);
  return api;
}
const app=(...args:Parameters<typeof purchaseApp>)=>request(purchaseApp(...args));

beforeAll(async () => {
  await db.insert(organizations).values([{ id: org, name: "Purchasing fixture", slug: org }, { id: otherOrg, name: "Other tenant", slug: otherOrg }]);
  await db.insert(users).values({ id: actor, role: "admin" });
  await db.insert(companySettings).values({
    organizationId: org, companyName: "Synthetic Purchasing Company", phone: "555-0101",
    physicalAddress: { line1: "110 Fixture Avenue", city: "Indianapolis", state: "IN", postalCode: "46204" },
  });
  await db.insert(vendors).values([
    { id: vendorId, organizationId: org, name: "Synthetic Vendor", email: "orders@example.invalid", salesRepEmail: "rep@example.invalid" },
    { id: foreignVendor, organizationId: otherOrg, name: "Foreign Vendor" },
    { id: alternateVendor, organizationId: org, name: "Alternate Vendor" },
  ]);
  const [customer] = await db.insert(customers).values({ organizationId: org, companyName: "Synthetic buyer" }).returning();
  const [order] = await db.insert(orders).values({ organizationId: org, orderNumber: "21029", customerId: customer.id, createdByUserId: actor }).returning();
  orderId = order.id;
});

const endpoint = "/api/purchase-orders";
test('document-backed preview derives a same-unit conversion and keeps the original without saving a PO', async () => {
  const api = express(); api.use(express.json());
  const identity: express.RequestHandler = (req, _res, next) => { Object.assign(req, {user:{id:actor,accountType:'INTERNAL_USER',role:'admin'},organizationId:org,orgRole:'owner'}); next(); };
  const middleware = {isAuthenticated:identity,tenantContext:identity,isAdminOrOwner:identity};
  registerProcurementRoutes(api,middleware); registerAssistantExecutionRoutes(api,middleware);
  await db.insert(userOrganizations).values({organizationId:org,userId:actor,role:'owner'}).onConflictDoNothing();
  await db.insert(organizationAiSettings).values({orgId:org,mode:'printershero_managed',isEnabled:true,assistantEnabled:true}).onConflictDoNothing();
  const registry = staffOperationsFor(api);
  const gateway = createCleanCapabilityGateway({vision:false,staffOperations:registry});
  const staff = {organizationId:org,userId:actor,organizationRole:'owner',permissions:['assistant.internal_staff']};
  const [vendor] = await db.insert(vendors).values({organizationId:org,name:'Conversion fixture '+randomUUID()}).returning();
  const [material] = await db.insert(materials).values({organizationId:org,name:'Sheet fixture',sku:randomUUID(),vendorSku:'UB8412W',type:'sheet',materialForm:'sheet',inventoryUnit:'sheet',consumptionUnit:'sheet',vendorCostUnit:'sheet',inventoryUnitsPerPurchaseUnit:null,costPerUnit:'86.89',stockQuantity:'0'}).returning();
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText('Confirmation #36381989, UB8412W, 3 sheets at $86.89, shipping $0', {x:40,y:700,font:await pdf.embedFont(StandardFonts.Helvetica),size:12});
  const bytes = Buffer.from(await pdf.save());
  const source = (await request(api).post(endpoint+'/vendor-documents/stage').attach('file',bytes,{filename:'confirmation.pdf',contentType:'application/pdf'}).expect(200)).body.data;
  const input = {sourceId:source.sourceId,vendorId:vendor.id,invoiceRef:'36381989',documentType:'order_confirmation' as const,documentDate:null,target:{kind:'draft' as const,data:{vendorId:vendor.id,issueDate:'2026-12-08',shippingTotal:'0.00',lineItems:[{materialId:material.id,description:'Sheet fixture',vendorSku:'UB8412W',quantityOrdered:'3',unitCost:'86.89'}]}}};
  const preview = await registry.preview('purchase_orders.apply_vendor_document',staff,input);
  expect(preview.preview.details).toMatchObject({source:{attachmentId:source.sourceId},accounting:{subtotal:'260.67',shippingTotal:'0.00',lines:[{materialId:material.id,purchaseUnit:'sheet',quantityOrdered:'3',unitCost:'86.89',inventoryUnitsPerPurchaseUnit:'1.000000'}]}});
  const [unlike] = await db.insert(materials).values({organizationId:org,name:'Pack fixture',sku:randomUUID(),type:'sheet',inventoryUnit:'sheet',vendorCostUnit:'pack',inventoryUnitsPerPurchaseUnit:null,costPerUnit:'86.89',stockQuantity:'0'}).returning();
  await expect(registry.preview('purchase_orders.apply_vendor_document',staff,{...input,target:{...input.target,data:{...input.target.data,lineItems:[{...input.target.data.lineItems[0],materialId:unlike.id}]}}})).rejects.toThrow('needs a positive inventory-units-per-purchase-unit conversion');
  const review = await dispatchNativeGoFixture(api,gateway,staff,'purchase_orders.apply_vendor_document',input);
  expect(await db.select().from(purchaseOrders).where(eq(purchaseOrders.vendorId,vendor.id))).toHaveLength(0);
  expect(await db.select().from(inventoryAdjustments).where(eq(inventoryAdjustments.materialId,material.id))).toHaveLength(0);
  const created = await review.go().expect(200);
  const [document] = await db.select().from(purchaseOrderVendorDocuments).where(eq(purchaseOrderVendorDocuments.attachmentId,source.sourceId));
  expect(document.originalBytes).toEqual(bytes);
  const [po] = await db.select().from(purchaseOrders).where(eq(purchaseOrders.id,document.purchaseOrderId));
  const [savedLine] = await db.select().from(purchaseOrderLineItems).where(eq(purchaseOrderLineItems.purchaseOrderId,po.id));
  expect(po).toMatchObject({status:'draft',subtotal:'260.67',shippingTotal:'0.00'});
  expect(savedLine).toMatchObject({materialId:material.id,purchaseUnit:'sheet',inventoryUnitsPerPurchaseUnit:'1.000000',quantityOrdered:'3.00',quantityReceived:'0.00'});
  async function checkCompletion(plan: typeof review.plan, result: unknown, action: string) {
    const expected = {details:{purchaseOrder:{action,number:po.poNumber,href:`/purchase-orders/${po.id}`}}};
    expect(result).toMatchObject(expected);
    const history = await request(api).get(`/api/assistant/conversations/${plan.conversationId}/plans`).expect(200);
    expect(history.body.data).toContainEqual(expect.objectContaining({id:plan.id,executionResult:expect.objectContaining(expected)}));
  }
  await checkCompletion(review.plan, created.body.data.result, 'Created draft');
  expect(Number((await db.select().from(materials).where(eq(materials.id,material.id)))[0].stockQuantity)).toBe(0);
  const issue = await dispatchNativeGoFixture(api,gateway,staff,'purchase_orders.issue',{purchaseOrderId:po.id,body:{expectedVersion:po.version}});
  await checkCompletion(issue.plan,(await issue.go().expect(200)).body.data.result,'Issued');
  const [issued] = await db.select().from(purchaseOrders).where(eq(purchaseOrders.id,po.id));
  const receive = await dispatchNativeGoFixture(api,gateway,staff,'purchase_orders.receive',{purchaseOrderId:po.id,
    body:{expectedVersion:issued.version,items:[{lineItemId:savedLine.id,quantityToReceive:'3'}]}});
  await checkCompletion(receive.plan,(await receive.go().expect(200)).body.data.result,'Received 3 sheets against');
  // The received confirmation remains in vendor history while a different purchase
  // goes through ordinary GO. A correction replaces the first unexecuted review.
  const vinyl = await db.insert(materials).values(['Vinyl A','Vinyl B'].map((name, index) => ({
    organizationId:org, name, sku:randomUUID(), vendorSku:index===0?'BL-PP541507030':'IM2201-54', type:'roll' as const,
    inventoryUnit:'linear_foot', inventoryUnitsPerPurchaseUnit:'150', vendorCostUnit:index===0?'each':'roll', costPerUnit:'1', stockQuantity:'0',
  }))).returning();
  const vinylPdf = await PDFDocument.create();
  vinylPdf.addPage().drawText('Confirmation 36374766 - Vinyl A and Vinyl B');
  const vinylBytes = Buffer.from(await vinylPdf.save());
  const staged = (await request(api).post(endpoint+'/vendor-documents/stage').attach('file',vinylBytes,{filename:'vinyl.pdf',contentType:'application/pdf'}).expect(200)).body.data;
  const operation = 'purchase_orders.apply_vendor_document';
  const draftInput = {...input, sourceId:staged.sourceId, invoiceRef:'36374766',
    target:{kind:'draft',data:{...input.target.data,lineItems:vinyl.map((m,index)=>({
      materialId:m.id,description:m.name,vendorSku:m.vendorSku,quantityOrdered:index===0?'2':'3',unitCost:index===0?'238.00':'163.98',
    }))}}};
  const originalReview = await dispatchNativeGoFixture(api,gateway,staff,operation,draftInput);
  const corrected = {...draftInput,target:{...draftInput.target,data:{...draftInput.target.data,issueDate:'2026-12-01'}}};
  const current = await dispatchNativeGoFixture(api,gateway,staff,operation,corrected,originalReview.plan.conversationId);
  expect(current.turn.assistantMessage.structuredCards).toContainEqual(expect.objectContaining({plan:expect.objectContaining({
    supersedesProposalId:originalReview.plan.id, snapshot:expect.objectContaining({preview:expect.objectContaining({
      details:expect.objectContaining({separateDraft:{required:false,candidates:[],candidateCount:0},
        accounting:expect.objectContaining({subtotal:'967.94'}),source:expect.objectContaining({attachmentId:staged.sourceId})}),
    })}),
  })}));
  await originalReview.prepare().expect(409);
  await originalReview.go().expect(409);
  expect(await db.select().from(purchaseOrders).where(eq(purchaseOrders.vendorId,vendor.id))).toHaveLength(1);
  await current.go().expect(200);
  await current.go().expect(200);
  const [attached] = await db.select().from(purchaseOrderVendorDocuments).where(eq(purchaseOrderVendorDocuments.attachmentId,staged.sourceId));
  expect(attached.originalBytes).toEqual(vinylBytes);
  const [saved] = await db.select().from(purchaseOrders).where(eq(purchaseOrders.id,attached.purchaseOrderId));
  expect(saved.issueDate.toISOString().slice(0,10)).toBe('2026-12-01');
  const items = await db.select().from(purchaseOrderLineItems).where(eq(purchaseOrderLineItems.purchaseOrderId,saved.id)).orderBy(purchaseOrderLineItems.position);
  expect(items).toMatchObject([
    {materialId:vinyl[0].id,vendorSku:'BL-PP541507030',quantityOrdered:'2.00',unitCost:'238.0000',purchaseUnit:'each'},
    {materialId:vinyl[1].id,vendorSku:'IM2201-54',quantityOrdered:'3.00',unitCost:'163.9800',purchaseUnit:'roll'},
  ]);
  expect((await registry.preview(operation,staff,corrected)).preview.details).toMatchObject({identity:{status:'duplicate',purchaseOrderId:saved.id}});

  const duplicate = await request(api).post(endpoint+'/vendor-documents').send(corrected).expect(200);
  expect(duplicate.body.data).toMatchObject({outcome:'duplicate',purchaseOrderId:saved.id});
  // Without comparable references, matching line identity, quantity and price warrant review.
  const extra = (await request(api).post(endpoint+'/vendor-documents/stage').attach('file',Buffer.from('Estimate'),{filename:'estimate.txt',contentType:'text/plain'}).expect(200)).body.data;
  await expect(registry.preview(operation,staff,{...corrected,sourceId:extra.sourceId})).rejects.toThrow(/36374766.*conflicting original/);
  const distinct = await registry.preview(operation,staff,{...corrected,sourceId:extra.sourceId,invoiceRef:'ANOTHER-CONFIRMATION'});
  expect(distinct.preview.details).toMatchObject({separateDraft:{required:false,candidates:[]}});
  const estimate = {...corrected,invoiceRef:null,documentType:'estimate',sourceId:extra.sourceId};
  await expect(registry.preview(operation,staff,estimate)).rejects.toThrow(/Matching line: Vinyl/);
  const possible = await registry.preview('purchase_orders.separate_vendor_draft',staff,estimate);
  expect(presentNativeReview('purchase_orders.separate_vendor_draft',possible)?.fields).toContainEqual({label:'Existing purchase orders',value:expect.stringContaining(saved.poNumber+' - Matching line: Vinyl')});
  expect(possible.preview.details).toMatchObject({separateDraft:{candidateCount:1,candidates:[{number:saved.poNumber,reason:expect.stringContaining('Vinyl')}] }});
  expect(await db.select().from(purchaseOrders).where(eq(purchaseOrders.vendorId,vendor.id))).toHaveLength(2);

});
test('mounted draft preview is inert and canonical GO saves exactly one tracking PO', async () => {
  const api = express(); api.use(express.json());
  const identity:express.RequestHandler = (req,_res,next) => {Object.assign(req,{user:{id:actor,accountType:'INTERNAL_USER',role:'admin'},organizationId:org,orgRole:'owner'}); next();};
  const middleware = {isAuthenticated:identity,tenantContext:identity,isAdminOrOwner:identity};
  registerProcurementRoutes(api,middleware); registerAssistantExecutionRoutes(api,middleware);
  await db.insert(userOrganizations).values({organizationId:org,userId:actor,role:'owner'}).onConflictDoNothing();
  await db.insert(organizationAiSettings).values({orgId:org,mode:'printershero_managed',isEnabled:true,assistantEnabled:true}).onConflictDoNothing();
  const staff = {organizationId:org,userId:actor,organizationRole:'owner',permissions:['assistant.internal_staff']};
  const registry = staffOperationsFor(api);
  const gateway = createCleanCapabilityGateway({vision:false,staffOperations:registry});
  const notes = randomUUID();
  const args = {body:{...draft(),notes}};
  const rows = () => db.select().from(purchaseOrders).where(and(eq(purchaseOrders.organizationId,org),eq(purchaseOrders.notes,notes)));
  await expect(registry.preview('purchase_orders.create',{...staff,organizationRole:'member'},args)).rejects.toThrow();
  const preview = await registry.preview('purchase_orders.create',staff,args);
  expect(preview.effects).toEqual(['purchase_order.create']);
  const prepared = await dispatchNativeGoFixture(api,gateway,staff,'purchase_orders.create',args);
  expect(await rows()).toHaveLength(0);
  const go = await prepared.go(); expect({status:go.status,error:go.body.error}).toEqual({status:200,error:undefined});
  await prepared.go().expect(200);
  const saved = await rows(); expect(saved).toHaveLength(1);
  const po = (await app().get(endpoint+'/'+saved[0].id)).body.data;
  expect(po).toMatchObject({status:'draft',lineItems:[{quantityReceived:'0.00'},{quantityReceived:'0.00'}],revisions:[]});
  expect((await app().get(endpoint+'/'+po.id+'/payments')).body.data.entries).toEqual([]);

  const [material] = await db.insert(materials).values({organizationId:org,name:'Reviewed purchase pack',sku:randomUUID(),type:'sheet',inventoryUnit:'each',costPerUnit:'3',vendorCostUnit:'pack',inventoryUnitsPerPurchaseUnit:'10',stockQuantity:'2'}).returning();
  const receiving = await create(draft([{...line('Ten pack','1','20'),materialId:material.id}]));
  const issued = await issue(receiving);
  const receiptArgs = {purchaseOrderId:receiving.id,body:{expectedVersion:issued.version,items:[{lineItemId:receiving.lineItems[0].id,quantityToReceive:'1'}]}};
  const receiptPreview = await registry.preview('purchase_orders.receive',staff,receiptArgs);
  expect(receiptPreview.preview.details).toMatchObject({statusAfter:'received',affectedStock:[{id:material.id,inventoryCost:material.costPerUnit}],receipt:[{inventoryUnitsAdded:10,stockAfter:12}]});
  const pendingReceipt = await dispatchNativeGoFixture(api,gateway,staff,'purchase_orders.receive',receiptArgs);
  await db.update(materials).set({costPerUnit:'7'}).where(eq(materials.id,material.id));
  await pendingReceipt.go().expect(409);
  expect((await db.select().from(materials).where(eq(materials.id,material.id)))[0].stockQuantity).toEqual(material.stockQuantity);
  expect(await db.select().from(inventoryAdjustments).where(eq(inventoryAdjustments.materialId,material.id))).toHaveLength(0);

  const upload=(bytes:Buffer)=>request(api).post(endpoint+'/vendor-documents/stage').attach('file',bytes,{filename:'vendor-original.txt',contentType:'text/plain'}).expect(200);
  const bytes=Buffer.from('Synthetic vendor invoice '+randomUUID());
  const old=(await upload(bytes)).body.data;
  const choices=(await request(api).get(endpoint+'/material-options').query({search:material.sku}).expect(200)).body.data.materials;
  expect(choices).toMatchObject([{id:material.id,name:material.name,sku:material.sku}]);
  const inspect=await registry.inspect('purchase_orders.apply_vendor_document',staff);
  expect(inspect.choices).toMatchObject({vendorId:{options:expect.arrayContaining([expect.objectContaining({id:vendorId,name:'Synthetic Vendor'})])},'target.data.lineItems[].materialId':{options:expect.arrayContaining([expect.objectContaining({id:material.id,sku:material.sku})]),whenOmitted:'Free text'}});
  expect(JSON.stringify(inspect.choices)).not.toContain(foreignVendor);
  const choiceRead=await registry.readWithReceipt('purchase_orders.material_options',staff,{search:material.sku});
  expect(choiceRead.data).toMatchObject({materials:choices});await registry.verifyReadReceipt('purchase_orders.material_options',staff,choiceRead.receipt);
  const review = {sourceId:old.sourceId,vendorId,invoiceRef:randomUUID(),documentType:'final',target:{kind:'draft',data:{...draft([{...line('Ten pack','2.50','20.0123'),materialId:choices[0].id},line('Handling','1','3.70')]),shippingTotal:'0.00'}}};
  await create(draft([line('Handling','1','3.70')]));
  const operation='purchase_orders.separate_vendor_draft',human={humanChallenge:'CREATE SEPARATE DRAFT'};
  const obsolete=await dispatchNativeGoFixture(api,gateway,staff,operation,review);
  const current=(await upload(bytes)).body.data;
  await obsolete.go(human).expect(409);
  const evidence=()=>db.select().from(purchaseOrderVendorDocuments).where(eq(purchaseOrderVendorDocuments.invoiceRef,review.invoiceRef));
  expect(await evidence()).toHaveLength(0);
  const argsWithOriginal={...review,sourceId:current.sourceId};
  await expect(registry.preview('purchase_orders.apply_vendor_document',staff,{...argsWithOriginal,separateDraftConfirmed:true})).rejects.toThrow('human confirmation');
  await expect(registry.preview('purchase_orders.apply_vendor_document',{...staff,userId:randomUUID()},argsWithOriginal)).rejects.toThrow();
  await request(api).post(endpoint+'/vendor-documents').send({...argsWithOriginal,separateDraftConfirmed:true}).expect(409);
  const snapshot=await registry.preview(operation,staff,argsWithOriginal);
  expect(snapshot.input).toEqual(argsWithOriginal);
  expect(snapshot.preview.details).toMatchObject({vendor:{id:vendorId,name:'Synthetic Vendor'},accounting:{shippingTotal:'0.00',taxTotal:null,savedShippingTotal:'0.00',savedTaxTotal:'0',paymentTerms:'cod',paymentMethod:'check',relatedOrderId:orderId,subtotal:'53.73',grandTotal:'53.73',lines:[{materialKind:'Catalog material',materialId:material.id,materialName:material.name,lineTotal:'50.0308',inventoryUnitsPerPurchaseUnit:'10.000000'},{materialKind:'Free text',materialId:null,vendorSku:null,lineTotal:'3.7000'}]}});
  const before=await db.select().from(purchaseOrders).where(eq(purchaseOrders.organizationId,org));
  const ready=await dispatchNativeGoFixture(api,gateway,staff,operation,argsWithOriginal);
  await db.update(materials).set({name:'Renamed material'}).where(eq(materials.id,material.id));
  await ready.go(human).expect(409);
  await expect(registry.verifyReadReceipt('purchase_orders.material_options',staff,choiceRead.receipt)).rejects.toThrow();
  await db.update(materials).set({name:material.name}).where(eq(materials.id,material.id));
  await ready.go().expect(400);expect(await evidence()).toHaveLength(0);
  expect(await db.select().from(purchaseOrders).where(eq(purchaseOrders.organizationId,org))).toHaveLength(before.length);
  await ready.go(human).expect(200); await ready.go(human).expect(200);
  const docs=await evidence(); expect(docs).toHaveLength(1);
  expect(docs[0]).toMatchObject({originalBytes:bytes,sha256:current.sha256,attachmentId:current.sourceId,mimeType:'text/plain'});
  const linked=await registry.read('purchase_orders.document_original',staff,{purchaseOrderId:docs[0].purchaseOrderId,documentId:docs[0].id}) as {href:string};
  expect((await request(api).get(linked.href).expect(200)).body).toEqual(bytes);
  expect((await request(api).get(endpoint+'/'+docs[0].purchaseOrderId).expect(200)).body.data).toMatchObject({vendorId,status:'draft',grandTotal:'53.73',shippingTotal:'0.00',lineItems:[{materialId:material.id,quantityOrdered:'2.50',unitCost:'20.0123',lineTotal:'50.0308',quantityReceived:'0.00'},{materialId:null,description:'Handling',lineTotal:'3.7000',quantityReceived:'0.00'}]});
  expect((await request(api).get(endpoint+'/'+docs[0].purchaseOrderId+'/payments')).body.data.entries).toEqual([]);
  const duplicate=await request(api).post(endpoint+'/vendor-documents').send(argsWithOriginal).expect(200);
  expect(duplicate.body.data).toMatchObject({purchaseOrderId:docs[0].purchaseOrderId,outcome:'duplicate'});

  const vendorName='Reviewed vendor '+randomUUID();
  const vendorCreate=await dispatchNativeGoFixture(api,gateway,staff,'vendors.create',{body:{name:vendorName}});
  await vendorCreate.go().expect(200);await vendorCreate.go().expect(200);
  const [supplier]=await db.select().from(vendors).where(and(eq(vendors.organizationId,org),eq(vendors.name,vendorName)));
  expect(supplier).toBeDefined();
  await request(api).patch('/api/vendors/'+supplier.id).send({phone:'1234567890'}).expect(200);
  await request(api).delete('/api/vendors/'+supplier.id).expect(200);
  await request(api).get('/api/vendors/'+supplier.id).expect(404);

  const emailArgs={purchaseOrderId:receiving.id,requestKey:randomUUID(),body:{revision:issued.revision,subject:'Exact revision',message:'Please confirm.',recipients:{to:'vendor@example.invalid',bcc:'buyer@example.invalid'}}};
  const mail=await dispatchNativeGoFixture(api,gateway,staff,'purchase_orders.email',emailArgs);
  const jobs=()=>db.select().from(purchaseOrderEmailQueue).where(eq(purchaseOrderEmailQueue.requestKey,emailArgs.requestKey));
  expect(await jobs()).toHaveLength(0);
  sendEmail.mockClear();await mail.go().expect(200);await mail.go().expect(200);
  expect(sendEmail).not.toHaveBeenCalled();const queued=await jobs();expect(queued).toHaveLength(1);expect(queued[0].status).toBe('queued');
  await Promise.all([deliverQueuedPurchaseOrderEmail(queued[0].id,sendEmail),deliverQueuedPurchaseOrderEmail(queued[0].id,sendEmail)]);
  expect(sendEmail).toHaveBeenCalledTimes(1);expect((await jobs())[0].status).toBe('sent');
});

test('selected chat original survives generic dispatch, persisted turn and GO with no provider or print service',async()=>{
  const api=express();api.use(express.json());
  const identity:express.RequestHandler=(req,_res,next)=>{Object.assign(req,{user:{id:actor,accountType:'INTERNAL_USER',role:'admin'},organizationId:org,orgRole:'owner'});next();};
  const middleware={isAuthenticated:identity,tenantContext:identity,isAdminOrOwner:identity};
  registerProcurementRoutes(api,middleware);registerAssistantExecutionRoutes(api,middleware);
  await db.insert(userOrganizations).values({organizationId:org,userId:actor,role:'owner'}).onConflictDoNothing();
  await db.insert(organizationAiSettings).values({orgId:org,mode:'printershero_managed',isEnabled:true,assistantEnabled:true}).onConflictDoNothing();
  const gateway=createCleanCapabilityGateway({vision:false,staffOperations:staffOperationsFor(api)}),repo=new DrizzleAssistantRepository();
  const scope={userId:actor,organizationId:org}, conversationId=(await repo.createConversation(scope)).id,sourceId=randomUUID(),fileRecordId=randomUUID(),providerId=randomUUID();
  const bytes=Buffer.from('Exact chat source '+randomUUID()),sha256=createHash('sha256').update(bytes).digest('hex');
  const prior=process.env.FILE_STORAGE_ROOT,root=await mkdtemp(path.join(tmpdir(),'ph-purchase-chat-'));process.env.FILE_STORAGE_ROOT=root;
  try {
    await writeFile(path.join(root,'original.txt'),bytes);
    await db.insert(storageProviderConfigs).values({id:providerId,organizationId:org,providerType:'local_filesystem',role:'canonical',displayName:'Isolated chat fixture',status:'validated',configJson:{}});
    await db.insert(fileRecords).values({id:fileRecordId,organizationId:org,originalFilename:'original.txt',mimeType:'text/plain',sizeBytes:bytes.length,checksum:sha256,lifecycleState:'stored_hot',createdByUserId:actor});
    await db.insert(storagePlacements).values({fileRecordId,providerConfigId:providerId,localPathRef:'original.txt',sizeBytes:bytes.length});
    await db.insert(aiMessageAttachments).values({id:sourceId,orgId:org,conversationId,uploadedByUserId:actor,fileRecordId,originalFilename:'original.txt',mimeType:'text/plain',sizeBytes:bytes.length});
    const context=assistantContextEnvelopeSchema.parse({contextVersion:'v1',route:'/',pageTitle:'Purchasing',capturedAt:new Date().toISOString(),unsavedChanges:false});
    const staff={...scope,organizationRole:'owner',email:null,permissions:['assistant.internal_staff'],ipAddress:null,userAgent:null},correlationId=randomUUID();
    const trusted={scope,context,actor:staff,correlationId,conversationId,permissions:staff.permissions,goal:'Use the attached original to create a tracking draft',activeAttachmentIds:[sourceId]};
    const invoiceRef=randomUUID(),op={operation:'purchase_orders.apply_vendor_document',arguments:{sourceId,vendorId:alternateVendor,invoiceRef,documentType:'final',target:{kind:'draft',data:{...draft(),vendorId:alternateVendor}}}};
    const result=await gateway.execute({toolName:'application.dispatch',arguments:op,context:trusted});
    expect(result.status).toBe('succeeded');
    expect(result.presentation?.cards[0]).toMatchObject({plan:{operation:op.operation,snapshot:{version:'2',input:op.arguments,preview:{details:{accounting:{grandTotal:'1920.00',savedShippingTotal:'0',savedTaxTotal:'0',shippingTotal:null,taxTotal:null}}}}}});
    const turn=await repo.createFoundationTurn({...scope,actor:staff,conversationId,context,message:trusted.goal,response:'Review ready.',correlationId,attachmentIds:[sourceId],structuredCards:result.presentation!.cards});
    const prepared=await request(api).post(`/api/assistant/conversations/${conversationId}/plans`).send({turnId:turn!.turnId,context}).expect(201);
    const {plan,confirmationToken}=prepared.body.data;
    const go=()=>request(api).post(`/api/assistant/plans/${plan.id}/confirmations`).send({expectedPlanVersion:plan.planVersion,confirmationToken,context});
    const docs=()=>db.select().from(purchaseOrderVendorDocuments).where(eq(purchaseOrderVendorDocuments.invoiceRef,invoiceRef));
    await writeFile(path.join(root,'original.txt'),Buffer.alloc(bytes.length,65));await go().expect(409);expect(await docs()).toHaveLength(0);
    await writeFile(path.join(root,'original.txt'),bytes);await go().expect(200);await go().expect(200);
    const saved=await docs();expect(saved).toHaveLength(1);expect(saved[0]).toMatchObject({attachmentId:sourceId,sha256,originalBytes:bytes});
    const [audit]=await db.select().from(auditLogs).where(and(eq(auditLogs.entityId,saved[0].purchaseOrderId),eq(auditLogs.actionType,'DOCUMENT_ATTACHED')));
    expect(audit.newValues).toMatchObject({fileRecordId,attachmentId:sourceId,sha256,documentId:saved[0].id});
    expect((await request(api).get(`${endpoint}/${saved[0].purchaseOrderId}/vendor-documents/${saved[0].id}/original`).expect(200)).body).toEqual(bytes);
  }finally{if(prior===undefined)delete process.env.FILE_STORAGE_ROOT;else process.env.FILE_STORAGE_ROOT=prior;await rm(root,{recursive:true,force:true});}
});

test('native vendor document creates a tracking draft with original provenance, not an inventory receipt or payment', async () => {
  await db.insert(userOrganizations).values({organizationId:org,userId:actor,role:'owner'}).onConflictDoNothing();
  const original = Buffer.from('Synthetic supplier invoice '+randomUUID());
  const [unique]=await db.insert(vendors).values({organizationId:org,name:'New supplier'}).returning();
  const review = {vendorId:unique.id,invoiceRef:randomUUID(),documentType:'final',target:{kind:'draft',data:{...draft(),vendorId:unique.id}}};
  const result = await app().post(endpoint+'/vendor-documents').field('review',JSON.stringify(review)).attach('file',original,{filename:'invoice.txt',contentType:'text/plain'});
  expect(result.status).toBe(200); const {purchaseOrderId,documentId} = result.body.data;
  const [document] = await db.select().from(purchaseOrderVendorDocuments).where(eq(purchaseOrderVendorDocuments.id,documentId));
  expect(document).toMatchObject({originalBytes:original,invoiceRef:review.invoiceRef,purchaseOrderId,createdByUserId:actor});
  expect((await app().get(endpoint+'/'+purchaseOrderId)).body.data).toMatchObject({status:'draft',lineItems:[{quantityReceived:'0.00'},{quantityReceived:'0.00'}]});
  expect((await app().get(endpoint+'/'+purchaseOrderId+'/payments')).body.data.entries).toEqual([]);
});
const line = (description: string, quantityOrdered: string, unitCost: string) => ({ description, quantityOrdered, unitCost });
const frames = line("36x36x60 Real Estate Frames", "60", "31.50");
const freight = line("Delivery", "1", "30");
const draft = (lineItems: Array<ReturnType<typeof line> & { materialId?: string; manualLandedAmount?: string; vendorSku?: string; notes?: string }> = [frames, freight]) => ({
  vendorId, relatedOrderId: orderId, issueDate: "2026-11-12", expectedDate: "2026-11-20",
  paymentTerms: "cod", paymentMethod: "check", paymentInstructions: "Collect check at delivery", lineItems,
});
async function create(input: ReturnType<typeof draft> & {
  notes?: string;
  shippingTotal?: string;
  taxTotal?: string;
  otherCharges?: Array<{ description: string; amount: string; allocatable?: boolean }>;
  landedCostAllocation?: PurchaseAllocation;
} = draft()) {
  const result = await app().post(endpoint + "/workflow").send(input);
  expect(result.status).toBe(200);
  return result.body.data;
}
async function issue(po: { id: string; version: number }) {
  const result = await app().post(endpoint + "/" + po.id + "/issue").send({ expectedVersion: po.version });
  expect(result.status).toBe(200);
  return result.body.data;
}

test('backdated PO and partial receipts retain effective dates, actual audit time and exactly-once stock', async () => {
  const material=(await db.insert(materials).values({organizationId:org,name:'UltraBoard fixture',sku:randomUUID(),type:'sheet',
    materialForm:'sheet',inventoryUnit:'each',consumptionUnit:'each',vendorCostUnit:'sheet',inventoryUnitsPerPurchaseUnit:'1',stockQuantity:'0',costPerUnit:'86.89'}).returning())[0];
  const po=await create({...draft([{...line('UltraBoard fixture','3','86.89'),materialId:material.id,vendorSku:'UB8412W'}]),
    issueDate:'2026-12-03',notes:'Vendor confirmation #36381989',shippingTotal:'0.00'});
  expect(po).toMatchObject({status:'draft',vendorId,subtotal:'260.67',taxTotal:'0.00',shippingTotal:'0.00',
    lineItems:[{materialId:material.id,purchaseUnit:'sheet',quantityOrdered:'3.00',quantityReceived:'0.00',unitCost:'86.8900'}]});
  expect(po.issueDate.slice(0,10)).toBe('2026-12-03');
  expect(Number((await db.select().from(materials).where(eq(materials.id,material.id)))[0].stockQuantity)).toBe(0);
  expect(await db.select().from(purchaseOrderVendorDocuments).where(eq(purchaseOrderVendorDocuments.purchaseOrderId,po.id))).toHaveLength(0);
  const issued=await issue(po);
  const path=`${endpoint}/${po.id}/receipts`;
  const first={expectedVersion:issued.version,items:[{lineItemId:po.lineItems[0].id,quantityToReceive:'1',receivedDate:'2026-12-05T12:00:00.000Z'}]};
  const nativeApi=purchaseApp(),registry=staffOperationsFor(nativeApi);
  const nativeActor={organizationId:org,userId:actor,organizationRole:'owner',permissions:['assistant.internal_staff']};
  const receiptReview=await registry.preview('purchase_orders.receive',nativeActor,{purchaseOrderId:po.id,body:first});
  expect(receiptReview.preview.details).toMatchObject({receipt:[{receivedDate:'2026-12-05T12:00:00.000Z'}],statusAfter:'partially_received'});
  const firstResult=await app().post(path).send(first).expect(200);
  expect(firstResult.body.data).toMatchObject({status:'partially_received',lineItems:[{quantityReceived:'1.00'}]});
  await app().post(path).send(first).expect(409);
  const second={expectedVersion:firstResult.body.data.version,items:[{lineItemId:po.lineItems[0].id,quantityToReceive:'2',receivedDate:'2026-12-06T12:00:00.000Z'}]};
  const secondResult=await app().post(path).send(second).expect(200);
  expect(secondResult.body.data).toMatchObject({status:'received',lineItems:[{quantityReceived:'3.00'}]});
  const history=(await app().get(`${endpoint}/${po.id}`).expect(200)).body.data.timeline;
  const receipts=history.filter((event: {actionType:string})=>event.actionType==='RECEIVE');
  expect(receipts.map((event: {effectiveReceivedDate:string})=>event.effectiveReceivedDate.slice(0,10)).sort()).toEqual(['2026-12-05','2026-12-06']);
  expect(receipts.map((event: {userId:string})=>event.userId)).toEqual([actor,actor]);
  expect(receipts.every((event: {createdAt:string})=>Number.isFinite(new Date(event.createdAt).getTime()) &&
    !['2026-12-05','2026-12-06'].includes(event.createdAt.slice(0,10)))).toBe(true);
  const correctionsPath=`${endpoint}/${po.id}/receipts/${receipts[1].id}/date`;
  const correctionReview=await registry.preview('purchase_orders.correct_receipt_date',nativeActor,{purchaseOrderId:po.id,receiptEventId:receipts[1].id,
    body:{expectedVersion:secondResult.body.data.version,receivedDate:'2026-12-04T12:00:00.000Z'}});
  expect(correctionReview.preview.details).toMatchObject({receiptDateCorrection:{receiptEventId:receipts[1].id,receivedDate:'2026-12-05T12:00:00.000Z'}});
  await app().patch(correctionsPath).send({expectedVersion:secondResult.body.data.version,receivedDate:'2026-12-04T12:00:00.000Z'}).expect(200);
  const afterReceiptDate=(await app().get(`${endpoint}/${po.id}`).expect(200)).body.data;
  expect(afterReceiptDate.timeline.find((event: {id:string})=>event.id===receipts[1].id).effectiveReceivedDate.slice(0,10)).toBe('2026-12-04');
  expect(afterReceiptDate.timeline.find((event: {actionType:string})=>event.actionType==='RECEIPT_DATE_CORRECT')).toMatchObject({userId:actor});
  await app().patch(correctionsPath).send({expectedVersion:afterReceiptDate.version,receivedDate:'2026-12-03T12:00:00.000Z'}).expect(200);
  const afterSecondCorrection=(await app().get(`${endpoint}/${po.id}`).expect(200)).body.data;
  expect(afterSecondCorrection.timeline.find((event: {id:string})=>event.id===receipts[1].id).effectiveReceivedDate.slice(0,10)).toBe('2026-12-03');
  await app().patch(`${endpoint}/${po.id}/workflow`).send({expectedVersion:afterSecondCorrection.version,issueDate:'2026-12-02'}).expect(200);
  const corrected=(await app().get(`${endpoint}/${po.id}`).expect(200)).body.data;
  expect(corrected.issueDate.slice(0,10)).toBe('2026-12-02');
  expect(corrected.timeline.find((event: {actionType:string})=>event.actionType==='PO_DATE_CORRECT')).toMatchObject({userId:actor});
  expect(Number((await db.select().from(materials).where(eq(materials.id,material.id)))[0].stockQuantity)).toBe(3);
  expect(await db.select().from(inventoryAdjustments).where(eq(inventoryAdjustments.materialId,material.id))).toHaveLength(2);
  await app(org,false).patch(correctionsPath).send({expectedVersion:corrected.version,receivedDate:'2026-12-03T12:00:00.000Z'}).expect(403);
  await app(otherOrg).patch(correctionsPath).send({expectedVersion:corrected.version,receivedDate:'2026-12-03T12:00:00.000Z'}).expect(404);
});

test("persists header charges and allocation with tenant, version, and archived revision boundaries", async () => {
  const [stock] = await db.insert(materials).values([
    { organizationId: org, name: "Allocation fixture", type: "sheet", costPerUnit: "1",
      vendorCostUnit: "sheet", inventoryUnitsPerPurchaseUnit: "10", sku: randomUUID() },
  ]).returning();
  const stockLines = [
    { ...line("Two sheets", "2", "12.5"), materialId: stock.id },
    { ...line("One sheet", "1", "25"), materialId: stock.id },
    line("Vendor service", "1", "10"),
  ];
  const input = { ...draft(stockLines), shippingTotal: "3.01", taxTotal: "2.25",
    otherCharges: [{ description: "Handling", amount: "1" }, { description: "Packaging", amount: "0.50", allocatable: false }] };
  expect((await app().post(endpoint + "/workflow").send({ ...input, shippingTotal: "-0.01" })).status).toBe(400);
  expect((await app().post(endpoint + "/workflow").send({ ...input, otherCharges: [{ description: "Handling", amount: "0.005" }] })).status).toBe(400);
  expect((await app(org, false).post(endpoint + "/workflow").send(input)).status).toBe(403);
  const po = await create(input);
  const path = endpoint + "/" + po.id;
  const reload = await app().get(path);
  expect(reload.body.data).toMatchObject({
    subtotal: "60.00", grandTotal: "66.76", shippingTotal: "3.01", taxTotal: "2.25",
    landedCostAllocation: { method: "value", includeFreight: true },
    expectedLandedCosts: { allocatedTotal: "4.01", unallocatedTotal: "0.50", lines: [
      { amount: "2.01", purchaseUnitCost: "13.5050", inventoryUnitCost: "1.3505" },
      { amount: "2.00", purchaseUnitCost: "27.0000" },
    ] },
    otherCharges: [
      { id: expect.any(String), description: "Handling", amount: "1.00", allocatable: true },
      { id: expect.any(String), description: "Packaging", amount: "0.50", allocatable: false },
    ],
  });
  expect(reload.body.data.lineItems).toHaveLength(3);
  expect((await app(otherOrg).patch(path + "/workflow").send({ expectedVersion: po.version, shippingTotal: "5" })).status).toBe(404);
  const issued = await issue(po);
  const [original] = await db.select().from(purchaseOrderRevisions)
    .where(and(eq(purchaseOrderRevisions.purchaseOrderId, po.id), eq(purchaseOrderRevisions.revision, issued.revision)));
  expect(original.snapshot).toMatchObject({ grandTotal: "66.76", otherCharges: reload.body.data.otherCharges });
  expect((await app().patch(path + "/workflow").send({ expectedVersion: issued.version, shippingTotal: "4.01" })).status).toBe(400);
  expect((await app().patch(path + "/workflow").send({ expectedVersion: po.version, shippingTotal: "4.01", revisionReason: "Stale" })).status).toBe(409);
  const updated = await app().patch(path + "/workflow").send({
    expectedVersion: issued.version, shippingTotal: "4.01", revisionReason: "Vendor revised freight",
    landedCostAllocation: { method: "quantity", includeFreight: true },
  });
  expect(updated.status).toBe(200);
  expect(updated.body.data).toMatchObject({ grandTotal: "67.76", originalTotal: "66.76",
    expectedLandedCosts: { lines: [{ amount: "3.34" }, { amount: "1.67" }] } });
  const [archived] = await db.select().from(purchaseOrderRevisions)
    .where(and(eq(purchaseOrderRevisions.purchaseOrderId, po.id), eq(purchaseOrderRevisions.revision, issued.revision)));
  expect(archived.snapshot).toEqual(original.snapshot);
  expect(archived.pdfBytes).toEqual(original.pdfBytes);
  expect((await app().get(path)).body.data).toMatchObject({ grandTotal: "67.76", originalCharges: { shippingTotal: "3.01" } });
});

test("retains received inventory costs through provisional and final actual acquisition charges", async () => {
  const [stock] = await db.insert(materials).values({ organizationId: org, name: "Landed receipt fixture", type: "sheet",
    materialForm: "sheet", inventoryUnit: "each", consumptionUnit: "each",
    costPerUnit: "0.1", vendorCostUnit: "pack", inventoryUnitsPerPurchaseUnit: "100", sku: randomUUID() }).returning();
  const [product] = await db.insert(products).values({ organizationId: org, name: "Synthetic linked product", description: "Purchasing isolation fixture" }).returning();
  await db.insert(materialProductLinks).values({ organizationId: org, materialId: stock.id, productId: product.id });
  const created = await create({
    ...draft([{ ...line("Two packs", "2", "10"), materialId: stock.id, manualLandedAmount: "6" }]), shippingTotal: "4", taxTotal: "2",
    otherCharges: [{ description: "Fuel", amount: "2" }], landedCostAllocation: { method: "manual", includeFreight: true },
  });
  const path = endpoint + "/" + created.id;
  const lineId = created.lineItems[0].id;
  const otherChargeId = created.otherCharges[0].id;
  const issued = await issue(created);
  const receive = (expectedVersion: number) => app().post(path + "/receive").send({ expectedVersion, items: [{ lineItemId: lineId, quantityToReceive: "1" }] });
  const record = (expectedVersion: number, values: Record<string, unknown>) => app().post(path + "/actual-costs")
    .send({ expectedVersion, reason: "Vendor invoice", date: "2026-11-23", final: true, ...values });
  const partial = await receive(issued.version);
  expect(partial.status).toBe(200);
  expect(partial.body.data).toMatchObject({ status: "partially_received", actualLandedCosts: null,
    expectedLandedCosts: { lines: [{ purchaseUnitCost: "13.0000", inventoryUnitCost: "0.1300" }] } });
  const freight = await record(partial.body.data.version, { charge: "freight", total: "5" });
  expect(freight.status).toBe(200);
  expect(freight.body.data.actualLandedCosts).toBeNull();
  const finalReceipt = await receive(freight.body.data.version);
  expect(finalReceipt.status).toBe(200);
  expect(finalReceipt.body.data.status).toBe("received");
  const lineCost = await record(finalReceipt.body.data.version, { lineId, quantity: "2", unitCost: "12" });
  expect(lineCost.status).toBe(200);
  const tax = await record(lineCost.body.data.version, { charge: "tax", total: "7" });
  expect(tax.status).toBe(200);
  const provisional = await record(tax.body.data.version, { otherChargeId, total: "3", final: false });
  expect(provisional.status).toBe(200);
  expect(provisional.body.data).toMatchObject({ grandTotal: "28.00", actualTotal: "39.00", actualProvisional: true,
    actualLandedCosts: { final: false, allocatedTotal: "8.00", lines: [{ purchaseUnitCost: "16.0000", inventoryUnitCost: "0.1600" }] } });
  const final = await record(provisional.body.data.version, { otherChargeId, total: "3" });
  expect(final.status).toBe(200);
  expect(final.body.data).toMatchObject({ actualTotal: "39.00", actualProvisional: false, actualLandedCosts: { final: true } });
  const [material] = await db.select().from(materials).where(eq(materials.id, stock.id));
  expect(material).toMatchObject({ stockQuantity: "200.000000", vendorCostPerUnit: "10.0000", costPerUnit: "0.1000" });
  expect((await db.select().from(products).where(eq(products.id, product.id)))[0]).toEqual(product);
  expect(await db.select().from(inventoryAdjustments).where(eq(inventoryAdjustments.materialId, stock.id))).toHaveLength(2);
  const reloaded = await app().get(path);
  expect(reloaded.body.data.actualLandedCosts).toEqual(final.body.data.actualLandedCosts);
  expect(reloaded.body.data.timeline).toEqual(expect.arrayContaining([
    expect.objectContaining({ actionType: "RECEIVE", newValues: expect.objectContaining({ expectedLandedPurchaseUnitCost: "13.0000" }) }),
    expect.objectContaining({ actionType: "ACTUAL_COST", newValues: expect.objectContaining({ scope: "other:" + otherChargeId }) }),
  ]));
});

test("mixed edit with dates and multiple manual lines persists, preserving IDs and vendor/Order projection", async () => {
  const po = await create();
  const path = endpoint + "/" + po.id;
  const [original] = po.lineItems;
  const response = await app().patch(path + "/workflow").send({
    ...draft(), expectedVersion: po.version, expectedDate: "2026-12-01", paymentTerms: "net_30", paymentMethod: "ach",
    lineItems: [{ ...frames, id: original.id, description: "Frame corrected", quantityOrdered: "2", unitCost: "10.125" },
      line("24x36x60 Real Estate Frames", "3", "25.1"), line("Pickup packaging", "1", "5")],
  });
  expect(response.status).toBe(200);
  expect(response.body.data).toMatchObject({ grandTotal: "100.55", expectedDate: "2026-12-01T00:00:00.000Z", paymentTerms: "net_30", paymentMethod: "ach" });
  const reload = await app().get(path);
  expect(reload.body.data.lineItems).toEqual(response.body.data.lineItems);
  expect(reload.body.data.lineItems[0].id).toBe(original.id);
  expect(reload.body.data.timeline.map((event: { actionType: string }) => event.actionType)).toEqual(expect.arrayContaining(["DRAFT_SAVE", "LINE_ADD", "LINE_EDIT", "LINE_REMOVE", "EXPECTED_DELIVERY"]));
  const list = await app().get(endpoint).query({ search: po.poNumber, vendorId, status: "draft" });
  expect(list.body.data).toHaveLength(1);
  expect(list.body.data[0]).toMatchObject({ vendor: { id: vendorId, name: "Synthetic Vendor" }, relatedOrder: { id: orderId, orderNumber: "21029" }, itemSummary: expect.stringContaining("Frame corrected") });
  expect(list.body.data[0]).not.toHaveProperty("lineItems");
  const clear = await app().patch(path + "/workflow").send({ expectedVersion: response.body.data.version, expectedDate: null });
  expect(clear.body.data.expectedDate).toBeNull();
});

test("duplicate submits and stale writes are rejected, invalid edits roll back all changes", async () => {
  const po = await create();
  const path = endpoint + "/" + po.id;
  const body = { expectedVersion: po.version, lineItems: [{ ...frames, id: po.lineItems[0].id }, line("New frame", "1", "5")] };
  expect((await app().patch(path).send({ lineItems: body.lineItems })).status).toBe(400);
  const [first, second] = await Promise.all([app().patch(path + "/workflow").send(body), app().patch(path + "/workflow").send(body)]);
  expect([first.status, second.status].sort()).toEqual([200, 409]);
  const stable = (await app().get(path)).body.data;
  expect(stable.lineItems).toHaveLength(2);
  const failed = await app().patch(path + "/workflow").send({ expectedVersion: stable.version, lineItems: [{ ...frames, materialId: randomUUID() }] });
  expect(failed.status).toBe(400);
  expect((await app().get(path)).body.data).toEqual(stable);
});

test("saved drafts download and open inline with their saved values and no issue or revision", async () => {
  const po = await create({
    ...draft([{ ...line("Saved roll stock", "3", "12.50"), vendorSku: "ROLL-QA", notes: "Use unopened stock" }]),
    notes: "Hold for morning pickup", shippingTotal: "4", taxTotal: "2",
  });
  const path = endpoint + "/" + po.id;
  const before = (await app().get(path)).body.data;
  const emailCalls = sendEmail.mock.calls.length;
  const inline = await app(org, false).get(path + "/pdf");
  const download = await app(org, false).get(path + "/pdf?download=1");
  expect(inline.status).toBe(200);
  expect(download.status).toBe(200);
  expect(inline.headers["content-type"]).toBe("application/pdf");
  expect(inline.headers["cache-control"]).toBe("private, no-store");
  expect(inline.headers["content-disposition"]).toBe('inline; filename="' + po.poNumber + '-draft.pdf"');
  expect(download.headers["content-disposition"]).toBe('attachment; filename="' + po.poNumber + '-draft.pdf"');

  const document = await getDocument({ data: Uint8Array.from(download.body), useSystemFonts: true }).promise;
  try {
    const { items } = await (await document.getPage(1)).getTextContent();
    const text = items.map(item => "str" in item ? item.str : "").join(" ");
    for (const value of [po.poNumber, "DRAFT", "Synthetic Vendor", "Saved roll stock", "ROLL-QA",
      "$12.5000", "Grand Total", "$43.50", "Synthetic Purchasing Company", "110 Fixture Avenue", "Hold for morning pickup", "Use unopened stock"]) {
      expect(text).toContain(value);
    }
    expect(text).not.toContain("Issue date");
  } finally {
    await document.destroy();
  }
  expect(before).toMatchObject({ status: "draft", revision: null, revisions: [] });
  expect((await app().get(path)).body.data).toEqual(before);
  expect(sendEmail.mock.calls).toHaveLength(emailCalls);
  expect((await app(otherOrg).get(path + "/pdf")).status).toBe(404);
  expect((await app(org, false, "anonymous").get(path + "/pdf")).status).toBe(401);
  expect((await app(org, false, "portal").get(path + "/pdf")).status).toBe(403);
});

test("formats a legacy revision for print and download while preserving archived bytes, email and snapshot history", async () => {
  const [frozenVendor] = await db.insert(vendors).values({
    organizationId: org, name: "Frozen vendor name", email: "old-vendor@example.invalid",
  }).returning();
  const po = await create({ ...draft([line("10,000 grommet fixture", "10000", "0.08")]), vendorId: frozenVendor.id,
    notes: "Unclassified note that belongs in the draft only" });
  await issue(po);
  const id = eq(purchaseOrderRevisions.purchaseOrderId, po.id);
  const [issued] = await db.select().from(purchaseOrderRevisions).where(id);
  expect(issued.snapshot.company).toMatchObject({ name: "Synthetic Purchasing Company", phone: "555-0101" });
  const { company: _newBranding, ...legacy } = issued.snapshot;
  const oldStyle = await PDFDocument.create();
  oldStyle.addPage([612, 792]).drawText("Original archived purchasing document", { x: 44, y: 744 });
  const archived = Buffer.from(await oldStyle.save());
  await db.update(purchaseOrderRevisions).set({ snapshot: legacy, pdfBytes: archived }).where(id);
  await db.update(vendors).set({ name: "Updated vendor profile", email: "new-vendor@example.invalid" }).where(eq(vendors.id, frozenVendor.id));

  const path = endpoint + "/" + po.id;
  const before = (await app().get(path)).body.data;
  const revisionsBefore = await db.select().from(purchaseOrderRevisions).where(id);
  const inline = await app(org, false).get(path + "/pdf");
  const download = await app(org, false).get(path + "/pdf?download=1");
  expect(inline.status).toBe(200);
  expect(download.status).toBe(200);
  expect(inline.headers["content-disposition"]).toBe('inline; filename="' + po.poNumber + '-r0.pdf"');
  expect(download.headers["content-disposition"]).toBe('attachment; filename="' + po.poNumber + '-r0.pdf"');
  expect(download.body).toEqual(inline.body);
  expect(download.body.equals(archived)).toBe(false);

  const document = await getDocument({ data: Uint8Array.from(download.body), useSystemFonts: true }).promise;
  try {
    const { items } = await (await document.getPage(1)).getTextContent();
    const text = items.map(item => "str" in item ? item.str : "").join(" ");
    for (const value of ["Frozen vendor name", "old-vendor@example.invalid", "Synthetic Purchasing Company",
      "110 Fixture Avenue", "Description / SKU", "$0.0800", "Grand Total", "$800.00"]) expect(text).toContain(value);
    expect(text).not.toMatch(/Updated vendor profile|Unclassified note|Original archived purchasing document/);
  } finally {
    await document.destroy();
  }
  const original = await app().get(path + "/revisions/0/pdf");
  expect(original.status).toBe(200);
  expect(original.body).toEqual(archived);
  expect((await app().get(path)).body.data).toEqual(before);
  expect(await db.select().from(purchaseOrderRevisions).where(id)).toEqual(revisionsBefore);
  expect((await app(otherOrg).get(path + "/pdf")).status).toBe(404);

  sendEmail.mockClear();
  const sent = await app().post(path + "/email").set("Idempotency-Key", randomUUID()).send({
    revision: 0, subject: "Synthetic archived PO", message: "", recipients: { to: ["old-vendor@example.invalid"] },
  });
  expect(sent.status).toBe(200);
  expect(sendEmail).toHaveBeenCalledTimes(1);
  expect(sendEmail.mock.calls[0][1]).toMatchObject({ attachments: [{ content: archived }] });
  expect(await db.select().from(purchaseOrderRevisions).where(id)).toEqual(revisionsBefore);
});

test('current PDF availability and vendor-check artifacts match native HTTP and gateway without exposing original bytes', async()=>{
  const api=purchaseApp(), http=request(api), gateway=createCleanCapabilityGateway({vision:false,staffOperations:staffOperationsFor(api)});
  const po=await create(),base=endpoint+'/'+po.id;
  const context=assistantContextEnvelopeSchema.parse({contextVersion:'v1',route:'/purchase-orders',pageTitle:'Purchase orders',capturedAt:new Date().toISOString(),unsavedChanges:false});
  const dispatch=(operation:string,args:Record<string,unknown>,role='admin',tenant=org)=>gateway.execute({toolName:'application.dispatch',arguments:{operation,arguments:args},context:{scope:{userId:actor,organizationId:tenant},actor:{userId:actor,email:null,organizationRole:role},permissions:['assistant.internal_staff'],goal:'Preview document',context,conversationId:randomUUID(),correlationId:randomUUID()}});
  const target={purchaseOrderId:po.id};
  const current=()=>dispatch('purchase_orders.pdf',target);
  for (const stage of ['draft','issued']) {
    if(stage==='issued')await issue(po);
    const preview=await current();expect(preview.status).toBe('succeeded');
    expect(preview.result?.data).toEqual({href:base+'/pdf?download=1',contentType:'application/pdf'});
    const source=jest.spyOn(AccountingRepository.prototype,'getCurrentPurchaseOrderPdfSource');
    try {expect((await http.get(base+'/pdf?download=1').expect(200)).type).toBe('application/pdf');expect(source).toHaveBeenCalledTimes(1);} finally{source.mockRestore();}
  }
  for(const [revision,status] of [[null,409],[98765,404]] as const){
    await db.update(purchaseOrders).set({revision}).where(eq(purchaseOrders.id,po.id));
    await http.get(base+'/pdf').expect(status);
    expect(await current()).toMatchObject({status:'failed',warning:'PrintersHero could not complete this request. Check the inputs or try again.'});
  }
  expect((await dispatch('purchase_orders.pdf',target,'admin',otherOrg)).status).toBe('failed');
  const fields={payee:'Private payee',memo:'Private memo',amount:'23.71',date:'2026-12-05',horizontalMm:2,verticalMm:-1,testPrint:false};
  for(const testPrint of [false,true]){
    const body={...fields,testPrint},name=testPrint?'check-alignment-test.pdf':'vendor-check.pdf';
    const result=await dispatch('purchase_orders.check_pdf',{...target,body});expect(result.status).toBe('succeeded');
    const data=result.result?.data as {href:string;filename:string};expect(data).toEqual({href:expect.stringMatching(/^\/api\/purchase-orders\/[\w-]+\/check-pdf\/[\w-]+$/),filename:name,contentType:'application/pdf'});
    const download=await http.get(data.href).expect(200);expect(download.headers['content-disposition']).toContain(name);expect(download.body.subarray(0,5).toString()).toBe('%PDF-');
    await http.get(data.href.replace(po.id,randomUUID())).expect(404);
    await http.get(data.href).set('x-fixture-user',randomUUID()).expect(404);
    await app(org,false).get(data.href).expect(403);await app(org,true,'anonymous').get(data.href).expect(401);
    expect((await http.post(base+'/check-pdf').send(body).expect(200)).headers['content-disposition']).toBe(download.headers['content-disposition']);
  }
  expect((await dispatch('purchase_orders.check_pdf',{...target,body:fields},'member')).status).not.toBe('succeeded');
  expect((await dispatch('purchase_orders.check_pdf',{...target,body:fields},'admin',otherOrg)).status).toBe('failed');
  expect(await db.select().from(purchaseOrderPayments).where(eq(purchaseOrderPayments.purchaseOrderId,po.id))).toHaveLength(0);
});

test("vendor check PDFs are authorized, tenant scoped, and keep payments, inventory, and PO lifecycle intact", async () => {
  const po = await create();
  const path = endpoint + "/" + po.id + "/check-pdf";
  const input = { payee: "Synthetic Vendor", date: "2026-12-02", amount: "25.07", memo: "Synthetic test",
    horizontalMm: 2, verticalMm: -1, testPrint: true };
  const poBefore = await db.select().from(purchaseOrders).where(eq(purchaseOrders.id, po.id));
  const linesBefore = await db.select().from(purchaseOrderLineItems).where(eq(purchaseOrderLineItems.purchaseOrderId, po.id));
  const auditBefore = await db.select().from(auditLogs).where(eq(auditLogs.entityId, po.id));
  const stockBefore = await db.select({ id: inventoryAdjustments.id }).from(inventoryAdjustments);
  const qbBefore = await db.select({ id: accountingSyncJobs.id }).from(accountingSyncJobs);
  expect((await app(org, false).post(path).send(input)).status).toBe(403);
  expect((await app(org, true, "anonymous").post(path).send(input)).status).toBe(401);
  expect((await app(org, true, "portal").post(path).send(input)).status).toBe(403);
  expect((await app(otherOrg).post(path).send(input)).status).toBe(404);
  expect((await app().post(path).send({ ...input, amount: "0" })).status).toBe(400);

  const [sample, print] = await Promise.all([
    app().post(path).send(input), app().post(path).send({ ...input, testPrint: false }),
  ]);
  expect([sample.status, print.status]).toEqual([200, 200]);
  expect(sample.headers["content-disposition"]).toBe('inline; filename="check-alignment-test.pdf"');
  expect(print.type).toBe("application/pdf");
  expect(print.headers["cache-control"]).toBe("private, no-store");
  expect(await db.select().from(purchaseOrders).where(eq(purchaseOrders.id, po.id))).toEqual(poBefore);
  expect(await db.select().from(purchaseOrderLineItems).where(eq(purchaseOrderLineItems.purchaseOrderId, po.id))).toEqual(linesBefore);
  expect(await db.select().from(auditLogs).where(eq(auditLogs.entityId, po.id))).toEqual(auditBefore);
  expect(await db.select().from(purchaseOrderPayments).where(eq(purchaseOrderPayments.purchaseOrderId, po.id))).toEqual([]);
  expect(await db.select({ id: inventoryAdjustments.id }).from(inventoryAdjustments)).toEqual(stockBefore);
  expect(await db.select({ id: accountingSyncJobs.id }).from(accountingSyncJobs)).toEqual(qbBefore);
});

test("issued revision preserves original snapshot and received quantities", async () => {
  const po = await create();
  const issued = await issue(po);
  const path = endpoint + "/" + po.id;
  const noReason = await app().patch(path + "/workflow").send({ expectedVersion: issued.version, notes: "Unapproved" });
  expect(noReason.status).toBe(400);
  const receive = { expectedVersion: issued.version, items: [{ lineItemId: po.lineItems[0].id, quantityToReceive: "2" }] };
  const received = await app().post(path + "/receipts").send(receive);
  expect(received.status).toBe(200);
  expect((await app().post(path + "/receipts").send(receive)).status).toBe(409);
  const removal = await app().patch(path + "/workflow").send({ expectedVersion: received.body.data.version, revisionReason: "Remove frame", lineItems: [{ ...freight, id: po.lineItems[1].id }] });
  expect(removal.status).toBe(400);
  const next = await app().patch(path + "/workflow").send({
    expectedVersion: received.body.data.version, revisionReason: "Vendor approved expanded order",
    lineItems: [{ ...frames, id: po.lineItems[0].id, unitCost: "32" }, { ...freight, id: po.lineItems[1].id }, line("Extra frame", "1", "12")],
  });
  expect(next.status).toBe(200);
  expect(next.body.data).toMatchObject({ revision: 1, originalTotal: "1920.00", grandTotal: "1962.00", status: "partially_received" });
  expect(next.body.data.lineItems[0]).toMatchObject({ id: po.lineItems[0].id, quantityReceived: "2.00" });
  const detail = (await app().get(path)).body.data;
  expect(detail.originalLines[0].unitCost).toBe("31.5000");
  expect(detail.revisions.map((entry: { source: string }) => entry.source)).toEqual(["issued", "revision"]);
  const pdf0 = await app().get(path + "/revisions/0/pdf");
  const pdf1 = await app().get(path + "/revisions/1/pdf");
  expect(pdf0.status).toBe(200);
  expect(pdf0.body.equals(pdf1.body)).toBe(false);
  const current = await app(org, false).get(path + "/pdf");
  const download = await app(org, false).get(path + "/pdf?download=1");
  expect(current.status).toBe(200);
  expect(download.status).toBe(200);
  expect(current.headers["content-disposition"]).toBe('inline; filename="' + po.poNumber + '-r1.pdf"');
  expect(download.headers["content-disposition"]).toBe('attachment; filename="' + po.poNumber + '-r1.pdf"');
  expect(current.body.equals(pdf1.body)).toBe(true);
  expect(download.body.equals(pdf1.body)).toBe(true);
  expect((await app().get(path + "/revisions/0/pdf")).body.equals(pdf0.body)).toBe(true);
  expect((await app().get(path)).body.data).toEqual(detail);
  expect((await app(otherOrg).get(path + "/pdf?download=1")).status).toBe(404);
});

test("actual adjustments stay provisional until complete and retain both overage and credit history", async () => {
  const po = await create();
  const issued = await issue(po);
  const path = endpoint + "/" + po.id;
  const originalOrder = (await db.select().from(orders).where(eq(orders.id, orderId)))[0];
  const paymentCount = (await db.select({ id: payments.id }).from(payments)).length;
  const adjust = (expectedVersion: number, values: Record<string, unknown>) => app().post(path + "/actual-costs")
    .send({ expectedVersion, final: true, reason: "Vendor invoice", reference: "Vendor-42", date: "2026-11-22", ...values });
  const cost = await adjust(issued.version, { lineId: po.lineItems[0].id, quantity: "60", unitCost: "33" });
  expect(cost.status).toBe(200);
  expect(cost.body.data).toMatchObject({ actualTotal: "1980.00", actualProvisional: true, originalTotal: "1920.00" });
  expect((await adjust(cost.body.data.version, { charge: "freight", total: "30" })).status).toBe(400);
  const delivered = await adjust(cost.body.data.version, { lineId: po.lineItems[1].id, total: "30" });
  expect(delivered.body.data).toMatchObject({ actualTotal: "2010.00", actualProvisional: false });
  const credited = await adjust(delivered.body.data.version, { lineId: po.lineItems[0].id, quantity: "60", unitCost: "30" });
  expect(credited.body.data).toMatchObject({ actualTotal: "1830.00", actualProvisional: false, grandTotal: "1920.00", originalTotal: "1920.00" });
  const updated = (await app().get(path)).body.data;
  const changes = updated.timeline.filter((event: { actionType: string }) => event.actionType === "ACTUAL_COST");
  expect(changes).toHaveLength(3);
  expect(changes[0]).toMatchObject({ userId: actor, oldValues: { total: "1980.00" }, newValues: { total: "1800.00", reference: "Vendor-42" } });
  expect((await db.select().from(orders).where(eq(orders.id, orderId)))[0]).toEqual(originalOrder);
  expect((await db.select({ id: payments.id }).from(payments)).length).toBe(paymentCount);
});

test("tenant scope and staff permissions protect vendor, purchase orders, revisions and cost writes", async () => {
  const invalid = await app().post(endpoint + "/workflow").send({ ...draft(), vendorId: foreignVendor });
  expect(invalid.status).toBe(400);
  const po = await create();
  const issued = await issue(po);
  const path = endpoint + "/" + po.id;
  expect((await app(otherOrg).get(path)).status).toBe(404);
  expect((await app(otherOrg).get(path + "/revisions/0/pdf")).status).toBe(404);
  expect((await app(otherOrg).get(endpoint)).body.data).toEqual([]);
  expect((await app(org, false).patch(path + "/workflow").send({ expectedVersion: issued.version })).status).toBe(403);
  expect((await app(org, false).post(path + "/actual-costs").send({})).status).toBe(403);
  expect((await app(org, false).post(path + "/email").send({})).status).toBe(403);
});

test("new material lines require an explicit conversion without changing historical or manual lines", async () => {
  const [material] = await db.insert(materials).values({ organizationId: org, name: "Conversion fixture", sku: randomUUID(), type: "sheet", costPerUnit: "5", vendorCostUnit: "pack" }).returning();
  const stock = { ...line("Stock", "2", "5"), materialId: material.id };
  // The stock column permits NULL; its database constraint already rejects zero and negative numbers.
  const result = await app().post(endpoint + "/workflow").send(draft([stock]));
  expect(result.status).toBe(400);
  expect(JSON.stringify(result.body)).toContain("Set it in the Material editor");
  await db.update(materials).set({ inventoryUnitsPerPurchaseUnit: "1" }).where(eq(materials.id, material.id));
  const original = await create(draft([stock, freight]));
  expect(original.lineItems[0].inventoryUnitsPerPurchaseUnit).toBe("1.000000");
  await db.update(materials).set({ inventoryUnitsPerPurchaseUnit: null }).where(eq(materials.id, material.id));
  const path = `${endpoint}/${original.id}/workflow`;
  const lines = [{ ...stock, id: original.lineItems[0].id, quantityOrdered: "3" }, { ...freight, id: original.lineItems[1].id }];
  const update = await app().patch(path).send({ expectedVersion: original.version, lineItems: lines });
  expect(update.status).toBe(200);
  expect(update.body.data.lineItems.map((item: { inventoryUnitsPerPurchaseUnit: string }) => item.inventoryUnitsPerPurchaseUnit)).toEqual(["1.000000", "1.000000"]);
  for (const changed of [[...lines, stock], [lines[0], { ...stock, id: lines[1].id }]]) {
    expect((await app().patch(path).send({ expectedVersion: update.body.data.version, lineItems: changed })).status).toBe(400);
  }
  const reload = (await app().get(`${endpoint}/${original.id}`)).body.data;
  expect(reload.version).toBe(update.body.data.version);
  expect(reload.lineItems).toEqual(update.body.data.lineItems);
});

test("vendor payments persist before receipt and after close, reconcile finalized PO costs, and preserve financial and inventory boundaries", async () => {
  const [material] = await db.insert(materials).values({
    organizationId: org, name: "Payment stock fixture", sku: randomUUID(), type: "sheet", costPerUnit: "5",
    inventoryUnitsPerPurchaseUnit: "1",
    materialForm: "sheet", inventoryUnit: "each", consumptionUnit: "each",
  }).returning();
  const po = await create(draft([{ ...line("Stock", "2", "500"), materialId: material.id }]));
  const issued = await issue(po);
  const poPath = endpoint + "/" + po.id;
  const path = poPath + "/payments";
  const check = { requestId: randomUUID(), amount: "600", method: "check", paymentDate: "2026-12-01", reference: "1524", notes: "Prepayment" };
  const [stockBefore] = await db.select().from(materials).where(eq(materials.id, material.id));
  const receivingBefore = await db.select().from(purchaseOrderLineItems).where(eq(purchaseOrderLineItems.purchaseOrderId, po.id));
  const customerPayments = await db.select({ id: payments.id }).from(payments);
  const qbJobs = await db.select({ id: accountingSyncJobs.id }).from(accountingSyncJobs);
  const fetchSpy = jest.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Vendor payment recording unexpectedly called an external service"));
  try {
    const [recorded, retry] = await Promise.all([app().post(path).send(check), app().post(path).send({ ...check, amount: "600.00" })]);
    expect([recorded.status, retry.status]).toEqual([200, 200]);
    expect(recorded.body.data).toEqual(retry.body.data);
    expect(recorded.body.data).toMatchObject({ method: "check", amount: "600.00", currency: "USD", reference: "1524", recordedBy: "Synthetic Buyer" });
    expect((await app().post(path).send({ ...check, amount: "601" })).status).toBe(409);
    expect((await app().get(path)).body.data).toMatchObject({ totalPaid: "600.00", totalPayable: null, balance: null, status: null });
    expect((await app().get(poPath)).body.data).toMatchObject({ status: "issued", version: issued.version, actualTotal: null });
    expect(await db.select().from(materials).where(eq(materials.id, material.id))).toEqual([stockBefore]);
    expect(await db.select().from(purchaseOrderLineItems).where(eq(purchaseOrderLineItems.purchaseOrderId, po.id))).toEqual(receivingBefore);
    expect((await app().patch(poPath + "/workflow").send({
      expectedVersion: issued.version, revisionReason: "Vendor correction", vendorId: alternateVendor,
    })).status).toBe(409);

    const receipt = await app().post(poPath + "/receipts").send({ expectedVersion: issued.version,
      items: [{ lineItemId: po.lineItems[0].id, quantityToReceive: "2" }] });
    expect(receipt.status).toBe(200);
    const recordCost = (version: number, final: boolean) => app().post(poPath + "/actual-costs").send({
      expectedVersion: version, lineId: po.lineItems[0].id, quantity: "2", unitCost: "500", final,
      reason: "Vendor invoice verified", date: "2026-12-01",
    });
    const provisional = await recordCost(receipt.body.data.version, false);
    expect(provisional.status).toBe(200);
    expect((await app().get(path)).body.data).toMatchObject({ totalPaid: "600.00", totalPayable: null, balance: null, status: null });
    const final = await recordCost(provisional.body.data.version, true);
    expect(final.status).toBe(200);
    expect((await app().get(path)).body.data).toMatchObject({
      totalPayable: "1000.00", totalPaid: "600.00", balance: "400.00", status: "partially_paid",
    });
    const closed = await app().patch(poPath + "/workflow").send({ expectedVersion: final.body.data.version, status: "closed" });
    expect(closed.status).toBe(200);
    const [poBefore] = await db.select().from(purchaseOrders).where(eq(purchaseOrders.id, po.id));
    const [receivedStock] = await db.select().from(materials).where(eq(materials.id, material.id));
    const receivedLines = await db.select().from(purchaseOrderLineItems).where(eq(purchaseOrderLineItems.purchaseOrderId, po.id));

    for (const payment of [{ method: "ach", amount: "250.00", reference: "ACH-1" }, { method: "credit_card", amount: "150.00", reference: "CARD-1" }]) {
      const response = await app().post(path).send({ ...payment, requestId: randomUUID(), paymentDate: "2026-12-02" });
      expect(response.status).toBe(200);
      expect(response.body.data).toMatchObject(payment);
    }
    const history = (await app().get(path)).body.data;
    expect(history).toMatchObject({ totalPayable: "1000.00", totalPaid: "1000.00", balance: "0.00", status: "paid" });
    expect(history.entries).toHaveLength(3);
    expect(await db.select().from(purchaseOrderPayments).where(eq(purchaseOrderPayments.purchaseOrderId, po.id))).toEqual(
      expect.arrayContaining([expect.objectContaining({ organizationId: org, vendorId, recordedByUserId: actor, requestId: check.requestId })]));
    expect(await db.select().from(purchaseOrders).where(eq(purchaseOrders.id, po.id))).toEqual([poBefore]);
    expect(await db.select().from(materials).where(eq(materials.id, material.id))).toEqual([receivedStock]);
    expect(await db.select().from(purchaseOrderLineItems).where(eq(purchaseOrderLineItems.purchaseOrderId, po.id))).toEqual(receivedLines);
    expect(await db.select({ id: payments.id }).from(payments)).toEqual(customerPayments);
    expect(await db.select({ id: accountingSyncJobs.id }).from(accountingSyncJobs)).toEqual(qbJobs);
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally { fetchSpy.mockRestore(); }
});

test("vendor payment permissions and an audited one-time void protect original payment evidence", async () => {
  const po = await create();
  const path = endpoint + "/" + po.id + "/payments";
  const body = { requestId: randomUUID(), amount: "100", method: "check", paymentDate: "2026-12-01", reference: "000219" };
  expect((await app().post(path).send(body)).status).toBe(409);
  await issue(po);
  expect((await app().post(path).send({ ...body, reference: " " })).status).toBe(400);
  expect((await app(org, false).post(path).send(body)).status).toBe(403);
  expect((await app(org, true, "anonymous").get(path)).status).toBe(401);
  expect((await app(org, true, "portal").get(path)).status).toBe(403);
  expect((await app(otherOrg).get(path)).status).toBe(404);
  expect((await app(otherOrg).post(path).send(body)).status).toBe(404);
  const recorded = await app().post(path).send(body);
  expect(recorded.status).toBe(200);
  const id = recorded.body.data.id;
  const voidPath = path + "/" + id + "/void";
  const reason = { reason: "Entered the wrong check amount" };
  expect((await app(org, false).post(voidPath).send(reason)).status).toBe(403);
  expect((await app(otherOrg).post(voidPath).send(reason)).status).toBe(404);
  expect((await app().post(voidPath).send({ reason: " " })).status).toBe(400);
  const [first, retry] = await Promise.all([app().post(voidPath).send(reason), app().post(voidPath).send(reason)]);
  expect([first.status, retry.status]).toEqual([200, 200]);
  expect(first.body.data).toEqual(retry.body.data);
  expect((await app().post(voidPath).send({ reason: "Different correction" })).status).toBe(409);
  const history = (await app().get(path)).body.data;
  expect(history).toMatchObject({ totalPaid: "0.00", entries: [{ id, amount: "100.00", reference: "000219",
    voidedBy: "Synthetic Buyer", voidReason: reason.reason, voidedAt: expect.any(String) }] });
  const events = await db.select().from(auditLogs).where(and(eq(auditLogs.organizationId, org), eq(auditLogs.entityId, po.id)));
  expect(events.filter(event => event.actionType === "PAYMENT_RECORDED")).toHaveLength(1);
  expect(events.filter(event => event.actionType === "PAYMENT_VOIDED")).toEqual([expect.objectContaining({
    userId: actor, oldValues: { paymentId: id, amount: "100.00", currency: "USD" },
    newValues: { paymentId: id, reason: reason.reason, voidedAt: expect.any(String) },
  })]);
  await expect(db.update(purchaseOrderPayments).set({ amount: "1.00" }).where(eq(purchaseOrderPayments.id, id))).rejects.toThrow();
  await expect(db.delete(purchaseOrderPayments).where(eq(purchaseOrderPayments.id, id))).rejects.toThrow();
  const replay = await app().post(path).send(body);
  expect(replay.body.data).toMatchObject({ id, voidedAt: first.body.data.voidedAt });
  const corrected = await app().post(path).send({ ...body, requestId: randomUUID(), amount: "90" });
  expect(corrected.status).toBe(200);
  expect(corrected.body.data.id).not.toBe(id);
  expect((await app().get(path)).body.data).toMatchObject({ totalPaid: "90.00" });
});

test("email submits one exact saved PDF with To, CC and BCC and records Gmail acceptance once", async () => {
  const po = await create();
  await issue(po);
  const path = endpoint + "/" + po.id;
  const pdf = await app().get(path + "/revisions/0/pdf");
  const key = randomUUID();
  const body = { revision: 0, subject: "Synthetic PO", message: "Please review", recipients: {
    to: "orders@example.invalid; manual@example.invalid", cc: "rep@example.invalid", bcc: ["copy@example.invalid"],
  } };
  const send = () => app().post(path + "/email").set("Idempotency-Key", key).send(body);
  sendEmail.mockClear();
  expect((await send()).status).toBe(200);
  expect((await send()).status).toBe(200);
  expect(sendEmail).toHaveBeenCalledTimes(1);
  expect(sendEmail.mock.calls[0][1]).toMatchObject({
    to: ["orders@example.invalid", "manual@example.invalid"], cc: ["rep@example.invalid"], bcc: ["copy@example.invalid"],
    attachments: [{ content: pdf.body, contentType: "application/pdf" }],
  });
  const events = (await app().get(path)).body.data.timeline;
  expect(events.filter((event: { actionType: string }) => event.actionType === "EMAIL_ACCEPTED")).toEqual([
    expect.objectContaining({ newValues: expect.objectContaining({ revision: 0, providerMessageId: "gmail-accepted" }) }),
  ]);
});

test("ambiguous Gmail failure cannot trigger a second matching send even with a new key", async () => {
  const po = await create();
  await issue(po);
  const path = endpoint + "/" + po.id;
  const body = { revision: 0, subject: "Synthetic PO", message: "Please review", recipients: { to: "one@example.invalid" } };
  sendEmail.mockClear();
  sendEmail.mockRejectedValueOnce(markInvoiceEmailDeliveryFailure(new Error("synthetic timeout"), "needs_review"));
  const send = (key: string) => app().post(path + "/email").set("Idempotency-Key", key).send(body);
  const key = randomUUID();
  expect((await send(key)).status).toBe(409);
  expect((await send(key)).status).toBe(409);
  expect((await send(randomUUID())).status).toBe(409);
  expect(sendEmail).toHaveBeenCalledTimes(1);
});

test("legacy issued audit reconstructs original cost without treating the current total as historical", async () => {
  const po = await create();
  const path = endpoint + "/" + po.id;
  await db.insert(auditLogs).values({
    organizationId: org, userId: actor, entityType: "purchase_order", entityId: po.id, actionType: "ISSUE", description: "Legacy issuance",
    oldValues: po, newValues: { ...po, status: "issued" },
  });
  await db.update(purchaseOrders).set({ status: "issued" }).where(eq(purchaseOrders.id, po.id));
  expect((await app().get(path)).body.data.originalTotal).toBe("1920.00");
  const result = await app().patch(path + "/workflow").send({
    expectedVersion: po.version, revisionReason: "New vendor pricing",
    lineItems: [{ ...frames, id: po.lineItems[0].id, unitCost: "30" }, { ...freight, id: po.lineItems[1].id }],
  });
  expect(result.status).toBe(200);
  expect(result.body.data).toMatchObject({ originalTotal: "1920.00", grandTotal: "1830.00" });
  expect((await app().get(path)).body.data.revisions[0]).toMatchObject({ revision: 0, source: "issued", reason: expect.stringContaining("recorded issuance") });

  const withoutHistory = await create();
  await db.update(purchaseOrders).set({ status: "issued", vendorId: foreignVendor }).where(eq(purchaseOrders.id, withoutHistory.id));
  const missingPath = endpoint + "/" + withoutHistory.id;
  const revised = await app().patch(missingPath).send({ expectedVersion: withoutHistory.version, revisionReason: "Document the current agreement" });
  expect(revised.status).toBe(200);
  expect(revised.body.data).toMatchObject({ originalTotal: null, vendor: null });
  expect((await app().get(missingPath)).body.data.revisions[0].source).toBe("legacy_capture");
  expect((await app().get(endpoint).query({ search: withoutHistory.poNumber })).body.data[0].vendor).toBeNull();
});

test("a legacy received PO can archive and send its saved agreement without fabricating original costs or reopening it", async () => {
  const po = await create();
  await db.update(purchaseOrders).set({ status: "received" }).where(eq(purchaseOrders.id, po.id));
  const path = endpoint + "/" + po.id;
  const archive = await app().post(path + "/archive-current").send({ expectedVersion: po.version });
  expect(archive.status).toBe(200);
  expect(archive.body.data).toMatchObject({ status: "received", originalTotal: null, revision: 0, grandTotal: "1920.00" });
  expect((await app().post(path + "/archive-current").send({ expectedVersion: archive.body.data.version })).status).toBe(409);
  expect((await app().get(path + "/revisions/0/pdf")).status).toBe(200);
  const send = await app().post(path + "/email").set("Idempotency-Key", randomUUID()).send({
    revision: 0, recipients: { to: ["orders@example.invalid"] }, subject: "Current agreement", message: "",
  });
  expect(send.status).toBe(200);
  const reloaded = (await app().get(path)).body.data;
  expect(reloaded.lineItems).toEqual(po.lineItems);
  expect(reloaded.timeline.map((event: { actionType: string }) => event.actionType)).toEqual(expect.arrayContaining(["ARCHIVE_AGREEMENT", "EMAIL_ACCEPTED"]));
});

test("receipts use the original purchase conversion atomically and actual costs never change stock or valuation", async () => {
  const [material] = await db.insert(materials).values({
    organizationId: org, name: "Synthetic frame stock", sku: randomUUID(), type: "sheet", costPerUnit: "1.00",
    materialForm: "sheet", inventoryUnit: "each", consumptionUnit: "each",
    inventoryUnitsPerPurchaseUnit: "12.000000", minimumPurchaseQuantity: "1.000000",
  }).returning();
  const materialLine = { ...line("Case of frames", "5", "24"), materialId: material.id };
  const po = await create(draft([materialLine]));
  const issued = await issue(po);
  const path = endpoint + "/" + po.id;
  const lineId = po.lineItems[0].id;
  const readMaterial = async () => (await db.select().from(materials).where(eq(materials.id, material.id)))[0];
  await db.update(materials).set({ inventoryUnitsPerPurchaseUnit: "6.000000" }).where(eq(materials.id, material.id));
  const before = await readMaterial();
  const receive = (items: { lineItemId: string; quantityToReceive: string }[]) =>
    app().post(path + "/receipts").send({ expectedVersion: issued.version, items });
  const valid = { lineItemId: lineId, quantityToReceive: "2" };
  expect((await receive([valid, { lineItemId: randomUUID(), quantityToReceive: "1" }])).status).toBe(400);
  expect(await readMaterial()).toEqual(before);
  const receipt = await receive([valid]);
  expect(receipt.status).toBe(200);
  expect((await readMaterial()).stockQuantity).toBe("24.000000");
  const adjustedMaterial = await readMaterial();
  const adjust = (quantity: string, final: boolean, expectedVersion: number) =>
    app().post(path + "/actual-costs").send({ lineId, quantity, unitCost: "29", final, expectedVersion, reason: "Vendor invoice", date: "2026-11-23" });
  expect((await adjust("3", true, receipt.body.data.version)).status).toBe(400);
  const provisional = await adjust("3", false, receipt.body.data.version);
  expect(provisional.body.data).toMatchObject({ actualTotal: "87.00", actualProvisional: true, status: "partially_received" });
  const confirmed = await adjust("2", true, provisional.body.data.version);
  expect(confirmed.body.data).toMatchObject({ actualTotal: "58.00", actualProvisional: false, status: "partially_received" });
  expect(await readMaterial()).toEqual(adjustedMaterial);
});

test("variant identity and receipt economics remain isolated across sibling Materials", async () => {
  const family = await families.createFamily({ organizationId: org, name: "Synthetic Canon M-Series Ink", dimensions: [{ key: "color", displayName: "Color" }, { key: "pack_size", displayName: "Pack Size" }] });
  const [color, size] = family.dimensions;
  const dimensions = (value: string, pack = "2 L") => [{ dimensionId: color.id, value }, { dimensionId: size.id, value: pack }];
  const fields = (name: string, sku: string, vendorCostPerUnit = 350, conversion = 2000) => ({
    name, sku, materialForm: "liquid", inventoryUnit: "milliliter", consumptionUnit: "milliliter",
    vendorCostUnit: "pack", inventoryUnitsPerPurchaseUnit: conversion, vendorCostPerUnit,
    preferredVendorId: vendorId, vendorSku: `V-${sku}`, stockQuantity: 0, minStockAlert: 20, costPerUnit: 0,
  });
  const variant = (material: ReturnType<typeof fields>, values: ReturnType<typeof dimensions>, organizationId = org) => families.createVariant({ organizationId, familyId: family.id, material, values });
  const [product] = await db.insert(products).values({ organizationId: org, name: "Synthetic Ink Product", description: "Receipt fixture" }).returning();
  const existing = await materialMutationService.create({ organizationId: org, material: fields("Cyan", "INK-STANDALONE") });
  const { material: cyan } = await families.createVariant({ organizationId: org, familyId: family.id, material: { ...fields("Cyan", "INK-CYAN"), linkedProductIds: [product.id] }, values: dimensions("Cyan") });
  const { material: magenta } = await variant(fields("Magenta", "INK-MAGENTA", 300), dimensions("Magenta"));
  const { material: yellow } = await variant(fields("Yellow", "INK-YELLOW"), dimensions("Yellow"));
  const { material: cyanSmall } = await variant(fields("Cyan small", "INK-CYAN-SMALL", 190, 1000), dimensions("Cyan", "1 L"));
  expect(new Set([cyan.id, magenta.id, yellow.id, cyanSmall.id]).size).toBe(4);
  expect((await families.getFamilyContext(org, family.id))?.variants).toHaveLength(4);
  const familyApi = express();
  familyApi.use(express.json());
  const pass: express.RequestHandler = (_req, _res, next) => next();
  await registerOrderRoutes(familyApi, {
    isAuthenticated: pass, isAdmin: pass, isAdminOrOwner: pass,
    tenantContext: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
      Object.assign(req, { organizationId: req.get("x-fixture-tenant") ?? org, user:{id:actor},orgRole:'admin' });
      next();
    },
  });
  const familyUrl = `/api/material-families/${family.id}`;
  const detail = await request(familyApi).get(familyUrl);
  expect(detail.status).toBe(200);
  expect(detail.body.data).toMatchObject({ id: family.id, name: "Synthetic Canon M-Series Ink" });
  expect(detail.body.data.variants).toContainEqual(expect.objectContaining({
    id: cyan.id, sku: "INK-CYAN", variantValues: expect.arrayContaining([expect.objectContaining(dimensions("Cyan")[0])]),
  }));
  expect((await request(familyApi).get(familyUrl).set("x-fixture-tenant", otherOrg)).status).toBe(404);
  expect((await request(familyApi).patch(familyUrl).send({ description: "Synthetic color-specific inventory" })).status).toBe(200);
  expect((await request(familyApi).get(familyUrl)).body.data.description).toBe("Synthetic color-specific inventory");
  const readMaterial = async (id: string) => (await db.select().from(materials).where(and(eq(materials.id, id), eq(materials.organizationId, org))))[0];
  expect((await readMaterial(existing.material.id)).materialFamilyId).toBeNull();
  expect(await db.select().from(materialProductLinks).where(eq(materialProductLinks.materialId, cyan.id))).toEqual([expect.objectContaining({ productId: product.id })]);

  await expect(variant(fields("SKU duplicate", " ink-cyan "), dimensions("Other"))).rejects.toMatchObject({ code: "MATERIAL_DUPLICATE_SKU" });
  await expect(variant(fields("Variant duplicate", "INK-OTHER"), dimensions(" cyan ").reverse())).rejects.toMatchObject({ code: "DUPLICATE_VARIANT" });
  await expect(materialFamilyAssignmentService.assign({ organizationId: org, materialId: existing.material.id, familyId: family.id, values: dimensions("CYAN") })).rejects.toMatchObject({ code: "DUPLICATE_VARIANT" });
  await expect(variant(fields("Missing dimensions", "INK-MISSING"), [{ dimensionId: color.id, value: "Missing" }])).rejects.toMatchObject({ code: "MISSING_DIMENSION_VALUE" });
  await expect(variant({ ...fields("Wrong tenant", "INK-WRONG"), preferredVendorId: foreignVendor }, dimensions("Other"), otherOrg)).rejects.toMatchObject({ code: "FAMILY_NOT_FOUND" });
  await expect(variant({ ...fields("Wrong vendor", "INK-WRONG-VENDOR"), preferredVendorId: foreignVendor }, dimensions("Other"))).rejects.toMatchObject({ code: "MATERIAL_VENDOR_NOT_FOUND" });
  await expect(materialMutationService.create({ organizationId: org, material: { ...fields("Bypass", "INK-BYPASS"), materialFamilyId: family.id } })).rejects.toMatchObject({ code: "MATERIAL_FAMILY_ASSIGNMENT_REQUIRED" });
  for (const sku of ["INK-OTHER", "INK-MISSING", "INK-WRONG", "INK-WRONG-VENDOR", "INK-BYPASS"]) expect(await db.select().from(materials).where(eq(materials.sku, sku))).toHaveLength(0);
  await expect(materialMutationService.create({ organizationId: otherOrg, material: { ...fields("Other tenant cyan", "INK-CYAN"), preferredVendorId: foreignVendor } })).resolves.toMatchObject({ created: true });

  const concurrent = async (attempts: ReturnType<typeof variant>[], code: string) => {
    const outcomes = await Promise.allSettled(attempts);
    expect(outcomes.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    expect(outcomes).toContainEqual(expect.objectContaining({ status: "rejected", reason: expect.objectContaining({ code }) }));
  };
  await concurrent([variant(fields("White", "INK-WHITE"), dimensions("White")), variant(fields("White alternate", "INK-WHITE-2"), dimensions("WHITE"))], "DUPLICATE_VARIANT");
  await concurrent([variant(fields("Black", "INK-SAME"), dimensions("Black")), variant(fields("Grey", "ink-same"), dimensions("Grey"))], "MATERIAL_DUPLICATE_SKU");
  expect((await families.getFamilyContext(org, family.id))?.variants).toHaveLength(6);

  const po = await create(draft([{ ...line("Cyan", "2", "360"), materialId: cyan.id }, { ...line("Magenta", "2", "300"), materialId: magenta.id }]));
  expect(po.lineItems).toMatchObject([{ materialId: cyan.id, inventoryUnitsPerPurchaseUnit: "2000.000000" }, { materialId: magenta.id }]);
  const issued = await issue(po);
  const receipt = { expectedVersion: issued.version, items: [{ lineItemId: po.lineItems[0].id, quantityToReceive: "1" }] };
  const path = `${endpoint}/${po.id}/receipts`;
  const beforeCyan = await readMaterial(cyan.id);
  const beforeMagenta = await readMaterial(magenta.id);
  expect((await app().post(path).send({ ...receipt, items: [...receipt.items, { lineItemId: randomUUID(), quantityToReceive: "1" }] })).status).toBe(400);
  expect(await readMaterial(cyan.id)).toEqual(beforeCyan);
  expect((await app().post(path).send(receipt)).status).toBe(200);
  expect((await app().post(path).send(receipt)).status).toBe(409);
  expect(await readMaterial(cyan.id)).toMatchObject({ stockQuantity: "2000.000000", costPerUnit: "0.1800", vendorLastPriceCents: 36000, minStockAlert: "20.00" });
  expect(await readMaterial(magenta.id)).toEqual(beforeMagenta);
  expect(await db.select().from(inventoryAdjustments).where(eq(inventoryAdjustments.materialId, cyan.id))).toEqual([expect.objectContaining({ type: "purchase_receipt", reason: `PO receipt ${po.poNumber}`, quantityChange: "2000.000000" })]);
  expect(await db.select().from(inventoryAdjustments).where(eq(inventoryAdjustments.materialId, magenta.id))).toHaveLength(0);
});

test("existing Material metadata saves despite unrelated legacy roll configuration and preserves inventory and PO history", async () => {
  const api = express();
  api.use(express.json());
  const pass: express.RequestHandler = (_req, _res, next) => next();
  const writeAccess: express.RequestHandler = (req, res, next) => { if (req.get("x-fixture-denied")) res.sendStatus(403); else next(); };
  await registerOrderRoutes(api, {
    isAuthenticated: pass, isAdmin: writeAccess, isAdminOrOwner: writeAccess,
    tenantContext: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
      Object.assign(req, { organizationId: req.get("x-fixture-tenant") ?? org, user:{id:actor},orgRole:'admin' });
      next();
    },
  });
  const [vinyl] = await db.insert(materials).values({
    organizationId: org, name: "Synthetic Substance Vinyl", sku: "SUB-ORIGINAL", type: "roll", materialForm: "roll",
    inventoryUnit: "linear_foot", consumptionUnit: "linear_foot", width: "54", rollLengthFt: "150", costPerRoll: "0",
    vendorCostUnit: "roll", inventoryUnitsPerPurchaseUnit: "150", minStockAlert: "3", costPerUnit: "1.25",
    preferredVendorId: vendorId, vendorLastPriceCents: 18750, vendorLastPriceUpdatedAt: new Date("2026-11-11T00:00:00Z"),
  }).returning();
  const inventory = new InventoryRepository();
  await inventory.adjustInventory(org, vinyl.id, "manual_increase", 12, actor, "Synthetic fixture");
  const [product] = await db.insert(products).values({ organizationId: org, name: "Vinyl fixture", description: "Synthetic only" }).returning();
  await inventory.replaceProductsForMaterial(org, vinyl.id, [product.id]);
  const po = await create(draft([{ ...line("Substance Vinyl", "2", "180"), materialId: vinyl.id }]));
  const readOrderLine = async () => (await db.select().from(purchaseOrderLineItems).where(eq(purchaseOrderLineItems.id, po.lineItems[0].id)))[0];
  const originalLine = await readOrderLine();
  const beforeMovements = await inventory.getInventoryAdjustments(org, vinyl.id);
  const before = await inventory.getMaterialById(org, vinyl.id);
  const path = `/api/materials/${vinyl.id}`;
  const patch = (data: Record<string, unknown>) => request(api).patch(path).send(data);
  const saved = await patch({ expectedUpdatedAt: before!.updatedAt.toISOString(), sku: "SUB-NEW", preferredVendorId: alternateVendor,
    preferredVendorName: "Alternate order desk", vendorSku: "V-SUB", vendorProductUrl: "https://example.invalid/substance", vendorNotes: "Send PO",
    vendorCostPerUnit: 200, inventoryUnitsPerPurchaseUnit: 200, minimumPurchaseQuantity: 2 });
  expect(saved.status).toBe(200);
  expect(saved.body.data).toMatchObject({ id: vinyl.id, sku: "SUB-NEW", preferredVendorId: alternateVendor,
    preferredVendorName: "Alternate order desk", vendorSku: "V-SUB", vendorProductUrl: "https://example.invalid/substance", vendorNotes: "Send PO",
    vendorCostPerUnit: "200.0000", inventoryUnitsPerPurchaseUnit: "200.000000", minimumPurchaseQuantity: "2.000000",
    stockQuantity: "12.000000", minStockAlert: "3.00", costPerRoll: "0.0000", vendorLastPriceCents: 18750,
    vendorLastPriceUpdatedAt: vinyl.vendorLastPriceUpdatedAt?.toISOString(), linkedProductIds: [product.id], materialFamilyId: null });
  expect((await request(api).get(path)).body.data).toMatchObject(saved.body.data);
  expect((await patch({ sku: "SUB-ONLY" })).body.data.preferredVendorId).toBe(alternateVendor);
  expect((await patch({ vendorSku: "V-ONLY" })).body.data.sku).toBe("SUB-ONLY");
  expect((await patch({ minimumPurchaseQuantity: null, vendorNotes: null })).body.data).toMatchObject({ minimumPurchaseQuantity: null, vendorNotes: null });
  expect((await patch({ expectedUpdatedAt: before!.updatedAt.toISOString(), sku: "SUB-STALE" })).body.code).toBe("MATERIAL_STALE");
  expect((await patch({ sku: "SUB-BAD-VENDOR", preferredVendorId: foreignVendor })).body).toMatchObject({ code: "MATERIAL_VENDOR_NOT_FOUND", field: "preferredVendorId" });
  expect((await patch({ sku: "SUB-BAD-CONVERSION", inventoryUnitsPerPurchaseUnit: 0 })).body.field).toBe("inventoryUnitsPerPurchaseUnit");
  expect((await patch({ width: 48 })).body.field).toBe("costPerRoll");
  const [other] = await db.insert(materials).values({ organizationId: org, name: "Other vinyl", sku: "EXISTING-SKU", type: "sheet", costPerUnit: "1" }).returning();
  expect((await patch({ sku: other.sku.toLowerCase() })).body).toMatchObject({ code: "MATERIAL_DUPLICATE_SKU", field: "sku" });
  expect((await patch({ stockQuantity: 0 })).body.code).toBe("MATERIAL_STOCK_ADJUSTMENT_REQUIRED");
  expect((await request(api).patch(path).set("x-fixture-denied", "yes").send({ sku: "DENIED" })).status).toBe(403);
  expect((await request(api).patch(path).set("x-fixture-tenant", otherOrg).send({ sku: "WRONG-TENANT" })).status).toBe(404);

  const failLinkWrite = jest.spyOn(InventoryRepository.prototype, "replaceProductsForMaterial").mockRejectedValueOnce(new Error("Synthetic product-link write failure"));
  try {
    expect((await patch({ sku: "SUB-ROLLBACK", linkedProductIds: [] })).status).toBe(500);
    expect(failLinkWrite).toHaveBeenCalled();
  } finally {
    failLinkWrite.mockRestore();
  }
  expect(await inventory.getMaterialById(org, vinyl.id)).toMatchObject({ sku: "SUB-ONLY", vendorSku: "V-ONLY", stockQuantity: "12.000000" });
  expect(await inventory.getInventoryAdjustments(org, vinyl.id)).toEqual(beforeMovements);
  expect(await readOrderLine()).toEqual(originalLine);
  expect(await inventory.listProductsForMaterial(org, vinyl.id)).toMatchObject([{ id: product.id }]);

  const family = await families.createFamily({ organizationId: org, name: "Synthetic vinyl color", dimensions: [{ key: "color", displayName: "Color" }] });
  await materialFamilyAssignmentService.assign({ organizationId: org, materialId: vinyl.id, familyId: family.id, values: [{ dimensionId: family.dimensions[0].id, value: "White" }] });
  const version = (await request(api).get(path)).body.data.updatedAt;
  const concurrent = await Promise.all(["Desk A", "Desk B"].map((preferredVendorName) => patch({ expectedUpdatedAt: version, preferredVendorName })));
  const committed = concurrent.find(({ status }) => status === 200);
  expect(concurrent.map(({ status }) => status).sort()).toEqual([200, 409]);
  expect(committed?.body.data).toMatchObject({ id: vinyl.id, materialFamilyId: family.id });
  expect((await inventory.getMaterialById(org, vinyl.id))?.preferredVendorName).toBe(committed?.body.data.preferredVendorName);
  expect(await families.getVariantValues(org, vinyl.id)).toMatchObject([{ dimensionId: family.dimensions[0].id, value: "White" }]);
});
