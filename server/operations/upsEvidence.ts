import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { shipments, upsAccountConnections, upsLabelPurchases } from '@shared/schema';
import { hasAdminOrOwnerOperationalRole } from '@shared/roleAccess';
import { db } from '../db';
import { disconnectUps } from '../services/ups/upsConnection';
import { parseUpsPayerInput, saveShipmentUpsPayer } from '../services/ups/upsPayers';
import { finishPurchasedShipment, verifyUpsPackageLabelMapping, retireUpsSampleLabel, reportExternalUpsCancellation, readUpsPackageLabel, readUpsLabelEvidence, readUpsLabelArchive } from '../services/ups/upsLabels';
import { recordUpsCarrierAdjustment } from '../services/ups/upsProfitability';
import { FulfillmentHttpError } from '../services/fulfillment/types';
import { defineStaffProtected, defineStaffRead, type StaffOperationActor as Actor, type StaffOperationTransaction as Tx } from './index';
import { hasCurrentStaffMembership } from './currentStaffMembership';
import { capturedSettingsInput, privateRevision, settingsCapture, settingsReceiptOwner } from './settingsCapture';
import { afterOperationalCommit } from '../services/operationalDependencyEvents';
import { pureReadEvidence } from './readEvidence';

const base='/api/fulfillment/shipments/:shipmentId/ups-labels/:purchaseId';
const target=z.object({shipmentId:z.string().min(1).max(200),purchaseId:z.string().uuid()}).strict();
const staff={available:hasCurrentStaffMembership,authorize:()=>{}};
const admin={...staff,available:(a:Actor,tx?:Tx)=>hasAdminOrOwnerOperationalRole(a.organizationRole)&&hasCurrentStaffMembership(a,tx)};
const missing=()=>new FulfillmentHttpError(404,'Shipment or UPS purchase not found.','NOT_FOUND');
const get=(path:string)=>[{method:'GET' as const,path}];
const connectInstructions=()=>({href:'/settings/shipping',requiresBrowser:true,action:'Open shipping settings to authorize an account; this handoff does not change the connection.'});
export const connect=defineStaffRead({...admin,id:'ups.connectHandoff',description:'Open authenticated Shipping Settings for UPS account entry and consent. Only the initiating browser session can complete the single-use OAuth callback.',
  input:z.object({}).strict(),evidence:pureReadEvidence({},async()=>connectInstructions()),transports:[...get('/api/integrations/ups/connect-handoff'),{method:'POST',path:'/api/integrations/ups/connect',kind:'attended-selector'}],read:connectInstructions});
export const disconnect=defineStaffProtected({...admin,id:'ups.disconnect',version:'1',description:'Remove this organization\'s saved UPS authorization locally. Does not cancel shipments or revoke credentials at UPS.',input:z.object({}).strict(),transports:[{method:'POST',path:'/api/integrations/ups/disconnect'}],effects:['Remove the local UPS connection'],
  async preview(a,_i,tx){const [row]=await (tx??db).select({mode:upsAccountConnections.mode,updatedAt:upsAccountConnections.updatedAt}).from(upsAccountConnections).where(eq(upsAccountConnections.organizationId,a.organizationId));
    return {revision:privateRevision(row??null),summary:'Disconnect the saved UPS account locally',details:{hasSavedAccount:!!row,environment:row?.mode??null}};},execute:(a,_i,tx)=>disconnectUps(a.organizationId,tx)});

const assignments=z.object({assignments:z.array(z.object({labelId:z.string().uuid(),packageId:z.string().uuid()}).strict()).min(2).max(100),operatorConfirmed:z.literal(true)}).strict();
const retire=z.object({reason:z.string().trim().min(10).max(500),evidenceReference:z.string().trim().min(8).max(300).optional()}).strict();
const cancel=z.object({reason:z.string().trim().min(3).max(2000),reference:z.string().trim().max(160).optional(),confirmedTrackingNumbers:z.array(z.string().trim().min(8).max(80)).max(200).optional()}).strict();
const adjustment=z.object({kind:z.enum(['CONFIRMED_CREDIT','CARRIER_ADJUSTMENT']),amountCents:z.number().int().refine(n=>n!==0),currency:z.string().regex(/^[A-Z]{3}$/),providerReference:z.string().trim().min(1).max(160),note:z.string().trim().max(2000).optional()}).strict().refine(i=>i.kind!=='CONFIRMED_CREDIT'||i.amountCents>0,'A confirmed carrier credit must be positive.');

function captured<T>(id:string,method:'PATCH'|'POST',path:string,description:string,adminOnly:boolean,parse:(body:unknown)=>T,
  display:(v:T)=>object,write:(a:Actor,s:string,p:string,v:T,tx:Tx)=>Promise<unknown>){
  const policy=adminOnly?admin:staff;
  const drafts=settingsCapture<{shipmentId:string;purchaseId:string;body:T}>(()=>true);
  const op=defineStaffProtected({...policy,id,version:'1',description,input:capturedSettingsInput,transports:[{method,path}],effects:[description],authorizeReceipt:settingsReceiptOwner,
    async preview(a,i,tx){const d=drafts.resolve(a,i.handle);const r=tx??db;
      const [ship]=await r.select({status:shipments.status,updatedAt:shipments.updatedAt}).from(shipments).where(and(eq(shipments.organizationId,a.organizationId),eq(shipments.id,d.shipmentId)));
      if(!ship)throw missing();const [purchase]=d.purchaseId?await r.select({status:upsLabelPurchases.status,environment:upsLabelPurchases.environment,updatedAt:upsLabelPurchases.updatedAt}).from(upsLabelPurchases).where(and(eq(upsLabelPurchases.organizationId,a.organizationId),eq(upsLabelPurchases.shipmentId,d.shipmentId),eq(upsLabelPurchases.id,d.purchaseId))):[];
      if(d.purchaseId&&!purchase)throw missing();return {revision:privateRevision([i.handle,ship,purchase??null]),summary:description,details:{shipmentId:d.shipmentId,purchaseId:d.purchaseId||null,shipmentStatus:ship.status,labelStatus:purchase?.status??null,...display(d.body),ownerId:a.userId,organizationId:a.organizationId}};},
    async execute(a,i,tx){const d=drafts.resolve(a,i.handle);if(d.purchaseId){const [p]=await tx.select({id:upsLabelPurchases.id}).from(upsLabelPurchases).where(and(eq(upsLabelPurchases.organizationId,a.organizationId),eq(upsLabelPurchases.shipmentId,d.shipmentId),eq(upsLabelPurchases.id,d.purchaseId))).for('update');if(!p)throw missing();}
      const result=await write(a,d.shipmentId,d.purchaseId,d.body,tx);afterOperationalCommit(async()=>drafts.discard(i.handle));return result;}});
  return {op,method,path,adminOnly,async capture(a:Actor,shipmentId:string,purchaseId:string,body:unknown){if(!await policy.available(a))throw new FulfillmentHttpError(403,'Current staff authority required.','FORBIDDEN');return drafts.capture(a,{shipmentId,purchaseId,body:parse(body)});}};
}
export const forms={
  payer:captured('ups.savePayer','PATCH','/api/fulfillment/shipments/:shipmentId/ups-payer','Save the privately captured transportation payer and expire current rates.',false,parseUpsPayerInput,i=>({payerMode:i.mode}),(a,s,_p,i,tx)=>saveShipmentUpsPayer(a.organizationId,s,a.userId,i,tx)),
  mapping:captured('ups.mapPackages','POST',`${base}/map-packages`,'Apply the operator-confirmed physical box matches. Never infer matches from label order.',false,i=>assignments.parse(i),i=>({assignments:Array.from(i.assignments,({labelId,packageId})=>({labelId,packageId}))}),async (a,s,p,i,tx) => {
    const mapping = await verifyUpsPackageLabelMapping(a.organizationId,s,p,a.userId,i.assignments,tx);
    if (mapping.autoConfirmShipment) afterOperationalCommit(async () => { await finishPurchasedShipment(a, s, p); });
    return mapping;
  }),
  retire:captured('ups.retireSample','POST',`${base}/retire-sample`,'Retire a proven sample label locally. No UPS void or credit.',true,i=>retire.parse(i),i=>({hasEvidenceReference:!!i.evidenceReference}),(a,s,p,i,tx)=>retireUpsSampleLabel(a.organizationId,s,p,a.userId,i,tx)),
  cancellation:captured('ups.reportExternalCancellation','POST',`${base}/external-cancellation`,'Record operator-reported cancellation evidence. Does not void at UPS, reverse fulfillment, or issue a credit.',true,i=>cancel.parse(i),i=>({confirmedBoxes:i.confirmedTrackingNumbers?.length??0,hasReference:!!i.reference}),(a,s,p,i,tx)=>reportExternalUpsCancellation(a.organizationId,s,p,a.userId,i,tx)),
  adjustment:captured('ups.recordCarrierAdjustment','POST',`${base}/carrier-adjustments`,'Record evidenced carrier billing. Does not issue a refund or change the customer charge.',true,i=>adjustment.parse(i),i=>({kind:i.kind,amountCents:i.amountCents,currency:i.currency}),(a,_s,p,i,tx)=>recordUpsCarrierAdjustment({...i,organizationId:a.organizationId,purchaseId:p,actorUserId:a.userId},tx)),
};

// Only authorized native HTTP gets binary data. Dispatch receives a same-origin authenticated link.
const href=(s:string,p:string)=>`/api/fulfillment/shipments/${encodeURIComponent(s)}/ups-labels/${encodeURIComponent(p)}`;
const safeLink=(_a:Actor,v:unknown)=>({href:(v as {href:string}).href,requiresAuthentication:true});
export const image=defineStaffRead({...staff,id:'ups.packageLabelImage',description:'Open a saved package label through the authenticated browser; do not release label bytes or tracking numbers.',input:target.extend({packageId:z.string().uuid()}).strict(),transports:get(`${base}/packages/:packageId/image`),async read(a,i){return {label:await readUpsPackageLabel(a.organizationId,i.shipmentId,i.purchaseId,i.packageId),href:`${href(i.shipmentId,i.purchaseId)}/packages/${i.packageId}/image`};},projectForDispatch:safeLink});
export const evidence=defineStaffRead({...staff,id:'ups.labelEvidenceImage',description:'Open a saved carrier label for visual inspection, not proof of a valid shipping label.',input:target.extend({labelId:z.string().uuid()}).strict(),transports:get(`${base}/labels/:labelId/image`),async read(a,i){return {label:await readUpsLabelEvidence(a.organizationId,i.shipmentId,i.purchaseId,i.labelId),href:`${href(i.shipmentId,i.purchaseId)}/labels/${i.labelId}/image`};},projectForDispatch:safeLink});
export const zip=defineStaffRead({...staff,id:'ups.labelArchive',description:'Download the complete eligible live label archive through authenticated HTTP.',input:target,transports:get(`${base}/all-labels.zip`),async read(a,i){return {labels:await readUpsLabelArchive(a.organizationId,i.shipmentId,i.purchaseId),href:`${href(i.shipmentId,i.purchaseId)}/all-labels.zip`};},projectForDispatch:safeLink});
