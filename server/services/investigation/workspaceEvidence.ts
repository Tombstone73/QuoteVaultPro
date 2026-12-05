import { fulfillmentShipmentDetailHref, fulfillmentWorkspaceHref } from '@shared/fulfillmentNavigation';
import { projectPickupActivity } from '@shared/pickupTravelerProgress';
import type { InvestigationRelationship, InvestigationResourceType } from '@shared/investigationContracts';
import type { FulfillmentDetailDto } from '../fulfillment/types';
import { toFulfillmentInvestigationSnapshot, toPickupActivityInvestigationSnapshot } from './investigationService';

export type EvidenceRef = {type:InvestigationResourceType;id:string;label:string;href:string;orderId?:string};
export type EvidenceEdge = {from:EvidenceRef;to:EvidenceRef;relationship:InvestigationRelationship};
export const workspaceKinds = ['order_line','production_job','artwork','fulfillment','pickup_activity','shipment'] as const;
export type WorkspaceKind = typeof workspaceKinds[number];
export const inWorkspace = (type:InvestigationResourceType):type is WorkspaceKind => workspaceKinds.some(t=>t===type);

// Every field below is displayed by the staff fulfillment workspace. Never spread a
// file, package, timeline payload, or the containing workspace into released data.
export function workspaceEvidence(w:FulfillmentDetailDto) {
  const orderId=w.orderId, url=fulfillmentWorkspaceHref(orderId);
  const ref=(type:InvestigationResourceType,id:string,label:string,href=url):EvidenceRef=>({type,id,orderId,label:label.slice(0,160),href});
  const order=ref('order',orderId,w.orderNumber,`/orders/${orderId}`);
  const workspace=ref('fulfillment',orderId,`Fulfillment for ${w.orderNumber}`);
  const snapshots=new Map<string,Record<string,unknown> & {resource:EvidenceRef}>(),edges:EvidenceEdge[]=[];
  function put(resource:EvidenceRef,fields:Record<string,unknown>){snapshots.set(`${resource.type}:${resource.id}`,{...fields,type:resource.type,resource});}
  function connect(from:EvidenceRef,to:EvidenceRef,relationship:InvestigationRelationship){edges.push({from,to,relationship},{from:to,to:from,relationship});}
  put(workspace,toFulfillmentInvestigationSnapshot(w));connect(order,workspace,'has_fulfillment_workspace');
  const lines=new Map<string,EvidenceRef>();
  for(const line of w.lineItems){
    const r=ref('order_line',line.id,line.description||line.productName||line.id);lines.set(r.id,r);
    put(r,{order,description:r.label,quantity:line.quantity,current:{status:line.production.status}});connect(order,r,'contains_line');
    for(const a of line.artwork){
      const artwork=ref('artwork',a.relationshipId||a.id,a.fileName);
      const prior=a.supersedesArtworkId?ref('artwork',a.supersedesArtworkId,'Superseded artwork'):null;
      put(artwork,{order,line:r,filename:a.fileName.slice(0,240),fileRecordId:a.fileRecordId,mimeType:a.mimeType,role:a.role,side:a.side,previewStatus:a.previewStatus,supersedesArtwork:prior});
      if(prior)edges.push({from:artwork,to:prior,relationship:'supersedes_artwork'});
      connect(r,artwork,'has_artwork');connect(order,artwork,'has_artwork');edges.push({from:artwork,to:r,relationship:'contains_line'});
    }
  }
  for(const job of w.productionSummary){
    const r=ref('production_job',job.id,`Production job ${job.id}`,`/production?jobId=${encodeURIComponent(job.id)}`),line=job.lineItemId?lines.get(job.lineItemId):undefined;
    put(r,{order,line:line??null,station:job.stationKey,step:job.stepKey,status:job.status,current:{status:job.status}});
    connect(order,r,'has_production_job');if(line){connect(line,r,'has_production_job');edges.push({from:r,to:line,relationship:'contains_line'});}
  }
  for(const h of w.pickupHandoffs){
    const r=ref('pickup_activity',h.id,`Pickup ${h.id}`),snapshot=toPickupActivityInvestigationSnapshot(w,projectPickupActivity(h,w.events));
    if(snapshot.type!=='pickup_activity')continue;
    put(r,{...snapshot,allocations:snapshot.allocations.slice(0,50),allocationCount:snapshot.allocations.length,reversalCount:snapshot.reversals.length,reversals:snapshot.reversals.slice(0,20).map(v=>({...v,reason:v.reason?.slice(0,500),allocationCount:v.allocations.length,allocations:v.allocations.slice(0,50)}))});
    connect(workspace,r,'has_pickup_activity');
  }
  for(const s of w.shipments){
    const r=ref('shipment',s.id,s.shipmentReference||s.id,fulfillmentShipmentDetailHref(s.id));
    put(r,{order,status:s.status,current:{status:s.status},carrier:s.carrier,trackingNumber:s.trackingNumber,allocationCount:s.allocations.length,allocations:s.allocations.slice(0,20).map(a=>({orderLineItemId:a.orderLineItemId,quantity:a.quantity,packageId:a.packageId}))});
    connect(order,r,'fulfills_order');connect(workspace,r,'fulfills_order');
  }
  return {order,snapshots,edges};
}
