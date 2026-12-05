// Test fixture for interactions persisted before retirement.
import { and, desc, eq, inArray, isNull, notInArray, or, sql } from 'drizzle-orm';
import { aiConversations, aiMessageAttachments, aiMessages, aiOperatorTasks, materials } from '@shared/schema';
import { assistantStructuredCardSchema, purchasingFieldDecisionSchema, purchasingMaterialSelectionSchema, purchasingUnitDecisionSchema, type VendorPurchasingInteraction } from '@shared/assistantContracts';
import { db } from '../../db';
import { runPurchasingReview, type PurchasingState, type Scope } from './historicalPurchasingReview';
import { catalogFor } from '../../services/assistant/vendorPurchasingStore';
import { purchasingMaterialCandidate } from '../../services/assistant/vendorPurchasingPreparation';

export class PurchasingInteractionUnavailable extends Error {}
const stale = () => new PurchasingInteractionUnavailable('This purchasing question is no longer available. Refresh the conversation.');

/** Refresh the same persisted answer, not a fabricated user turn. State and card advance together. */
export async function interactWithPurchasingReview(scope:Scope,permissions:readonly string[],input:VendorPurchasingInteraction) {
  if (!['assistant.internal_staff','assistant.purchasing.attach_vendor_document','assistant.purchasing.create_draft_from_vendor_document'].every(p=>permissions.includes(p))) throw stale();
  return db.transaction(async tx=>{
    const {organizationId:org,userId,conversationId}=scope;
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'vendor_purchasing:'+conversationId}))`);
    const [conversation]=await tx.select({id:aiConversations.id}).from(aiConversations).where(and(eq(aiConversations.id,conversationId),eq(aiConversations.orgId,org),eq(aiConversations.userId,userId),eq(aiConversations.status,'active'))).for('update');
    if (!conversation) throw stale();
    const taskScope=and(eq(aiOperatorTasks.orgId,org),eq(aiOperatorTasks.userId,userId),eq(aiOperatorTasks.conversationId,conversationId));
    const [task]=await tx.select().from(aiOperatorTasks).where(and(taskScope,eq(aiOperatorTasks.domain,'vendor_purchasing'))).orderBy(desc(aiOperatorTasks.updatedAt)).limit(1).for('update');
    const state=task?.semanticChanges.vendorPurchasing as PurchasingState|undefined;
    if (!task || task.id!==input.reviewId || task.status!=='awaiting_input' || !state || state.review || state.version!==input.expectedVersion || state.original.attachmentId!==input.sourceAttachmentId) throw stale();
    const [upload]=await tx.select({id:aiMessageAttachments.id}).from(aiMessageAttachments).where(and(eq(aiMessageAttachments.id,input.sourceAttachmentId),eq(aiMessageAttachments.fileRecordId,state.original.fileRecordId),eq(aiMessageAttachments.orgId,org),eq(aiMessageAttachments.uploadedByUserId,userId),eq(aiMessageAttachments.conversationId,conversationId),isNull(aiMessageAttachments.removedAt))).for('share');
    if (!upload) throw stale();
    const [message]=await tx.select().from(aiMessages).where(and(eq(aiMessages.orgId,org),eq(aiMessages.conversationId,conversationId))).orderBy(desc(aiMessages.sequence)).limit(1).for('update');
    if (!message?.turnId || message.role!=='assistant') throw stale();
    const index=message.structuredCards.findIndex(card=>{
      if (card.kind!=='missing_information' || card.details?.reviewKind!=='vendor_purchasing') return false;
      if (input.action==='currency' || input.action==='tax' || input.action==='separate') {
        const parsed=purchasingFieldDecisionSchema.safeParse(card.details.fieldDecision);
        return parsed.success && parsed.data.field===input.action && parsed.data.reviewId===task.id && parsed.data.expectedVersion===input.expectedVersion && parsed.data.sourceAttachmentId===upload.id;
      }
      if (input.action==='unit') {
        const unit=purchasingUnitDecisionSchema.safeParse(card.details.unitDecision);
        return unit.success && unit.data.reviewId===task.id && unit.data.expectedVersion===input.expectedVersion && unit.data.sourceAttachmentId===upload.id && unit.data.lineIndex===input.lineIndex && unit.data.materialId===input.materialId && (input.decision==='resume' ? unit.data.stage==='correction' : unit.data.stage==='question') && (input.decision!=='yes' || unit.data.canConfirm);
      }
      const parsed=purchasingMaterialSelectionSchema.safeParse(card.details.materialSelection);
      return parsed.success && parsed.data.reviewId===task.id && parsed.data.expectedVersion===input.expectedVersion && parsed.data.sourceAttachmentId===upload.id && parsed.data.lines.some(l=>l.lineIndex===input.lineIndex && (input.action==='search' || l.candidates.some(c=>c.materialId===input.materialId)));
    });
    if (index<0) throw stale();
    if (input.action==='currency' || input.action==='tax' || input.action==='separate') {
      const prompt=state.fieldPrompt;
      if (prompt?.field!==input.action) throw stale();
      if (prompt.materialIds.length) {
        const locked=await tx.select({id:materials.id}).from(materials).where(and(inArray(materials.id,prompt.materialIds),eq(materials.organizationId,org),eq(materials.isActive,true))).orderBy(materials.id).for('share');
        if (locked.length!==prompt.materialIds.length) throw stale();
      }
    }
    if (input.action==='unit') {
      // Hold the native terms stable across the check, resolution and stored response.
      const [material]=await tx.select({id:materials.id}).from(materials).where(and(eq(materials.id,input.materialId),eq(materials.organizationId,org),eq(materials.isActive,true))).for('share');
      if (!material) throw stale();
    }
    const result=await runPurchasingReview({attachmentIds:[upload.id]}, {
      catalog:catalogFor(tx),readState:async()=>({id:task.id,state}),saveState:async(_scope,previous,next)=>{
        if (previous!==input.expectedVersion || next.version!==previous+1) throw stale();
        await tx.update(aiOperatorTasks).set({semanticChanges:{...task.semanticChanges,vendorPurchasing:next},status:next.review?'awaiting_confirmation':'awaiting_input',updatedAt:new Date()}).where(and(taskScope,eq(aiOperatorTasks.id,task.id)));
        return task.id;
      },
    }, {mode:'resume_review'}, {scope,conversationId,permissions,goal:''}, {input,choices:async(vendorId,line,dismissed)=>{
      if (input.action!=='select' && input.action!=='dismiss' && input.action!=='search') throw stale();
      const literal = (column:typeof materials.name|typeof materials.sku|typeof materials.vendorSku,term:string)=>sql`strpos(lower(${column}),lower(${term}::text)) > 0`;
      const filter=input.action==='search' ? or(literal(materials.name,input.query),literal(materials.sku,input.query),and(eq(materials.preferredVendorId,vendorId),literal(materials.vendorSku,input.query))) : eq(materials.id,input.materialId);
      const rows=await tx.select({id:materials.id,name:materials.name,sku:materials.sku,vendorSku:materials.vendorSku,preferredVendorId:materials.preferredVendorId,purchaseUnit:materials.vendorCostUnit,conversion:materials.inventoryUnitsPerPurchaseUnit,minimum:materials.minimumPurchaseQuantity,type:materials.type,materialForm:materials.materialForm,inventoryUnit:materials.inventoryUnit,width:materials.width,rollLengthFt:materials.rollLengthFt}).from(materials).where(and(eq(materials.organizationId,org),eq(materials.isActive,true),dismissed.length?notInArray(materials.id,dismissed):undefined,filter)).orderBy(materials.name,materials.id).limit(12).for('share');
      return rows.map(row=>purchasingMaterialCandidate(line,row,vendorId));
    }});
    const card=result.presentation?.cards[0];
    if (result.status!=='succeeded' || !card || (card.kind!=='action_proposal' && card.kind!=='missing_information')) throw stale();
    const cards=[...message.structuredCards]; cards[index]=assistantStructuredCardSchema.parse(card);
    const content=card.summary;
    await tx.update(aiMessages).set({structuredCards:cards,content}).where(eq(aiMessages.id,message.id));
    await tx.update(aiConversations).set({lastMessagePreview:content.slice(0,240),updatedAt:new Date(),lastActivityAt:new Date()}).where(eq(aiConversations.id,conversationId));
    // A following chat reply must answer the new question, not the pre-click material prompt.
    await tx.update(aiOperatorTasks).set({missingInformation:result.pendingQuestion?[result.pendingQuestion.subject]:[],workingSummary:content.slice(0,2000),updatedAt:new Date()}).where(and(taskScope,eq(aiOperatorTasks.status,'active'),sql`${aiOperatorTasks.semanticChanges}->>'activeDocumentSource' = ${upload.id}`));
    return {turnId:message.turnId,cards,content};
  });
}
