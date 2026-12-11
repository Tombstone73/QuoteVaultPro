import { createHash } from 'node:crypto';
import type { Express } from 'express';
import { z } from 'zod';
import { inboundOrderAttachToOrderSchema, inboundOrderBulkActionSchema, inboundOrderCombineSchema, inboundOrderReviewDraftSaveSchema } from '@shared/inboundOrdersApi';
import { defineStaffProtected, staffOperationsFor, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from '../../operations';
import { boundedStaffDocument } from '../../operations/boundedStaffDocument';
import { db } from '../../db';
import { OrdersRepository } from '../../storage/orders.repo';
import { InboundOrdersRepository } from '../../storage/inboundOrders.repo';
import { InboundOrderService } from './InboundOrderService';
import { fingerprintInboundEmailEvidence } from './inboundEmailEvidenceFingerprint';

const id=z.string().trim().min(1).max(160), one=z.object({inboundRecordId:id}).strict();
const expected=one.extend({expectedSnapshotId:id.nullable().optional()});
const doc=boundedStaffDocument(z.record(z.unknown()));
const draftInput=one.extend({draft:boundedStaffDocument(inboundOrderReviewDraftSaveSchema.strict())});
const snapshot=one.extend({draft:boundedStaffDocument(z.object({customerDraft:z.record(z.unknown()).default({}),contactDraft:z.record(z.unknown()).default({}),orderNotes:z.string().trim().max(10000).nullish(),desiredOutputType:z.string().trim().max(255).nullish(),lineItemDrafts:z.array(z.record(z.unknown())).max(250).default([]),staffNotes:z.string().trim().max(10000).nullish(),metadata:z.record(z.unknown()).default({})}).strict())});
const actorScope=(a:StaffOperationActor)=>({organizationId:a.organizationId,actorUserId:a.userId});
const txService=(tx:StaffOperationTransaction)=>new InboundOrderService(new InboundOrdersRepository(tx as unknown as typeof db),new OrdersRepository(tx));

export function mountInboundReviewWorkflows(app:Express, native:InboundOrderService){
  const registry=staffOperationsFor(app);
  function workflow<S extends z.ZodType<Record<string,unknown>,z.ZodTypeDef,any>,R>(name:string,path:string,summary:string,effects:string[],schema:S,
    run:(service:InboundOrderService,a:StaffOperationActor,i:z.output<S>)=>Promise<R>,method:'POST'|'PUT'='POST'){
    const op=defineStaffProtected({id:'inbound.'+name,description:summary,version:'1',transports:[{method,path:'/api/inbound-orders'+path}],input:schema,effects,
      available:()=>true,authorize:()=>{},
      preview:async(a,i,tx)=>{
        const ids=typeof i.inboundRecordId==='string'?[i.inboundRecordId]:i.recordIds as string[];
        const svc=tx?txService(tx):native;
        const entries=await Promise.all([...new Set(ids)].map(async id=>{
          const d=await svc.getInboundOrder({organizationId:a.organizationId,inboundRecordId:id});
          // A bulk operation preserves per-row failure behavior; absence reveals no other tenant's record.
          if(!d){if(name==='bulk_action')return {id,unavailable:true};throw new StaffOperationError(404,'Inbound record not found');}
          const draft=d.latestReviewSnapshot;
          return {id,reference:d.record.externalReference,status:d.record.status,customerId:d.record.matchedCustomerId,contactId:d.record.matchedContactId,orderId:d.record.createdOrderId,quoteId:d.record.createdQuoteId,
            evidence:fingerprintInboundEmailEvidence(d.record,d.files),attachments:d.files.map(f=>({id:f.id,filename:f.sourceFilename,status:f.status,role:f.role})),snapshot:draft?.id??null,version:draft?.snapshotVersion??null,updatedAt:d.record.updatedAt,
            latestParseAttemptId:(await new InboundOrdersRepository(tx as unknown as typeof db|undefined).getLatestParseAttempt(a.organizationId,id))?.id??null};
        }));
        const preview=['create_quote','convert_order','create_order'].includes(name)?await svc.getQuoteDraftPreview({organizationId:a.organizationId,inboundRecordId:String(i.inboundRecordId)},false):undefined;
        const details={records:entries,request:i,...(preview?{commercialPreview:preview}:{})};return {summary,details,revision:createHash('sha256').update(JSON.stringify(details)).digest('hex')};
      },
      execute:(a,i,tx)=>run(txService(tx),a,i),
    });registry.register(op);
    // Keep native HTTP's transaction owner (including create-order's saved-draft recovery).
    // Only the outer immutable GO borrows an existing transaction. Both call this exact writer.
    return (actor:StaffOperationActor,input:z.input<S>)=>run(native,actor,schema.parse(input));
  }
  return {
    openPurchaseOrder:workflow('open_purchase_order_review','/:id/purchase-order-reviews','Open an independent review for the explicitly selected PO attachment.',['Reuse or start one draft for this source attachment; no Order is created'],one.extend({fileId:id,purpose:z.enum(["order","revision"]).default("order")}),(s,a,i)=>s.openPurchaseOrderReview({...actorScope(a),...i})),
    quote:workflow('create_quote','/:id/create-quote-draft','Create a draft Quote from the saved inbound review.',['Create or reuse the linked Quote, preserve selected artwork and record provenance'],expected,(s,a,i)=>s.createQuoteDraftFromInbound({...actorScope(a),...i})),
    convert:workflow('convert_order','/:id/convert-to-order','Convert a ready review into a draft Order.',['Create or reuse the tenant Order, transfer reviewed files and apply production intake policy'],one,(s,a,i)=>s.convertInboundReviewDraftToOrder({...actorScope(a),...i})),
    create:workflow('create_order','/:id/create-order','Save the reviewed edits, check readiness, and create the linked draft Order.',['Save review, validate evidence and pricing, create or reuse canonical Order and transfer artwork'],draftInput,(s,a,i)=>s.createOrderFromReviewDraft({...actorScope(a),...i})),
    save:workflow('save_draft','/:id/review-draft','Save reviewed inbound customer, line items and artwork assignments.',['Persist an editable revision and staff history'],draftInput,(s,a,i)=>s.saveReviewDraft({...actorScope(a),...i}),'PUT'),
    ready:workflow('mark_draft_ready','/:id/review-draft/mark-ready','Validate and mark the current inbound draft ready for conversion.',['Persist readiness after native evidence, pricing and artwork validation'],one,(s,a,i)=>s.markReviewDraftReady({...actorScope(a),...i})),
    refresh:workflow('refresh_draft','/:id/review-draft/refresh-from-latest-parse','Refresh saved review from the latest stored parse.',['Replace the editable revision with the latest parsed fields after native checks'],expected,(s,a,i)=>s.refreshReviewDraftFromLatestParse({...actorScope(a),...i})),
    combine:workflow('combine','/combine','Combine selected inbound records under the reviewed primary.',['Preserve combined-source identity, attachments and history; request renewed review'],inboundOrderCombineSchema.strict(),(s,a,i)=>s.combineInboundRecords({...actorScope(a),...i})),
    bulk:workflow('bulk_action','/bulk-action','Apply the selected queue action with per-record outcomes.',['May create or disable sender policies, dismiss records, or record individual errors according to the selected action'],inboundOrderBulkActionSchema.extend({expectedEvidenceFingerprints:boundedStaffDocument(z.record(z.string().trim().min(1).max(100).nullable())).optional()}).strict(),(s,a,i)=>s.applyBulkQueueAction({...actorScope(a),...i,note:i.note??null})),
    attach:workflow('attach_order','/:id/attach-to-order','Attach reviewed messages, files and assignments to an existing tenant Order.',['Copy selected evidence and staff notes to the specified Order; do not create an Order'],one.extend({body:boundedStaffDocument(inboundOrderAttachToOrderSchema.strict())}),(s,a,i)=>s.attachInboundRecordToOrder({...actorScope(a),inboundRecordId:i.inboundRecordId,...i.body})),
    snapshot:workflow('review_snapshot','/:id/review-snapshot','Save an inbound review snapshot.',['Record the reviewed fields, notes and staff audit event'],snapshot,(s,a,i)=>s.saveReviewSnapshot({...actorScope(a),inboundRecordId:i.inboundRecordId,draft:{...i.draft,orderNotes:i.draft.orderNotes??null,desiredOutputType:i.draft.desiredOutputType??null,staffNotes:i.draft.staffNotes??null}})),
    product:workflow('match_product','/:id/line-items/:lineItemId/match-product','Match an inbound line item to a product and variant.',['Update line item product selection and native option selections'],one.extend({lineItemId:id,productId:id,variantId:id.nullish(),optionSelectionsJson:doc.nullish(),staffNote:z.string().trim().max(2000).nullish()}),(s,a,i)=>s.matchLineItemProduct({...actorScope(a),...i,variantId:i.variantId??null,optionSelectionsJson:i.optionSelectionsJson??{},staffNote:i.staffNote??null})),
  };
}
