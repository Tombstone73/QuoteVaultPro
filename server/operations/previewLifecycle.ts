import type {Request} from 'express';
import {z} from 'zod';
import {db} from '../db';
import {buildStaffPortalPreviewSession,isStaffPortalPreviewExpired,loadCustomerForStaffPortalPreview,writeStaffPortalPreviewAudit} from '../services/staffPortalPreviewService';
import {defineStaffProtected,defineStaffRead,staffActorFromRequest,StaffOperationError,type StaffOperationActor,type StaffOperationRegistry,type StaffOperationTransaction} from './index';
import {fingerprint} from './readEvidence';

const start=z.object({customerId:z.string().min(1).max(128),returnTo:z.string().max(2048).nullable().optional()}).strict();
const empty=z.object({}).strict();
const native=new WeakMap<StaffOperationActor,Request>();
async function current(a:StaffOperationActor,tx?:StaffOperationTransaction) {
  if (!a.previewLifecycle) throw new StaffOperationError(403,'Authenticated staff session required.');
  return a.previewLifecycle(a,tx);
}
const available=async(a:StaffOperationActor)=>{try {await current(a);return true;}catch{return false;}};

export function mountPreviewLifecycle(ops:StaffOperationRegistry) {
  const inspect='portal.preview.inspect';
  ops.register(defineStaffRead({id:inspect,input:empty,available,authorize:()=>{},transports:[{method:'GET',path:'/api/portal/preview/session'}],description:'Inspect the current staff browser preview without starting it or clearing an expired marker.',
    async read(a){const {marker}=await current(a);if(marker && isStaffPortalPreviewExpired(marker))throw new StaffOperationError(403,'Staff portal preview has expired.');return marker;},
    pureReadFields:{}}));
  for(const action of ['start','end'] as const){
    const operation=`portal.preview.${action}`;
    const prepare=async(a:StaffOperationActor,i:{customerId?:string;returnTo?:string|null},tx?:StaffOperationTransaction)=>{
      const session=await current(a,tx);
      const customer=action==='start'&&i.customerId?await loadCustomerForStaffPortalPreview(a.organizationId,i.customerId,a.userId,tx):null;
      if(action==='start' && (!customer || customer.id!==i.customerId || customer.organizationId!==a.organizationId))throw new StaffOperationError(403,'Customer unavailable.');
      const details={sessionRef:session.sessionRef,customerId:customer?.id??session.marker?.customerId??null,customerName:customer?.companyName??session.marker?.customerName??null};
      return {session,customer,details,revision:fingerprint([operation,session.binding,i,details])};
    }
    ops.register(defineStaffProtected({id:operation,version:'1',description:`${action==='start'?'Start':'End'} a read-only customer preview in this signed-in staff session.`,input:action==='start'?start:empty,available,authorize:()=>{},
      transports:[{method:'POST',path:`/api/portal/preview/${action}`}],effects:['Update this browser session and record the preview audit. No customer login, billing access or customer write authority.'],
      async preview(a,i,tx){const {details,revision}=await prepare(a,i,tx);return {summary:`${action} staff portal preview`,details,revision};},
      async authorizeReceipt(a,_i,tx,details){const session=await current(a,tx);if(session.sessionRef!==details.sessionRef || (typeof details.customerId==='string'&&!await loadCustomerForStaffPortalPreview(a.organizationId,details.customerId,a.userId,tx)))throw new StaffOperationError(403,'Receipt unavailable.');},
      async execute(a,i,tx){const {session,customer,revision}=await prepare(a,i,tx);const req=native.get(a);
        if(!req && (a.confirmedReview?.operation!==operation || a.confirmedReview.revision!==revision))throw new StaffOperationError(403,'Matching session review required.');
        const marker=customer?buildStaffPortalPreviewSession({actorUserId:a.userId,organizationId:a.organizationId,customerId:customer.id,customerName:customer.companyName,returnTo:('returnTo' in i?i.returnTo:null) as string|null}):session.marker;
        if(marker){await session.save(customer?marker:null);await writeStaffPortalPreviewAudit({...marker,req,actionType:customer?'STAFF_PORTAL_PREVIEW_STARTED':'STAFF_PORTAL_PREVIEW_ENDED'},tx);}
        return customer?{preview:marker,redirectTo:'/portal?preview=1'}:{returnTo:marker?.returnTo??'/customers'};
      }}));
  }
  return async(req:Request,action:'start'|'end'|'inspect')=>{
    const a=staffActorFromRequest(req);native.set(a,req);
    if(action==='inspect'){
      const {marker}=await current(a);
      if(!marker||!isStaffPortalPreviewExpired(marker))return ops.read(inspect,a,{});
      // Expiry cleanup is native session maintenance, not part of the model read.
      const expired=await db.transaction(async tx=>{const session=await current(a,tx), marker=session.marker;
        if(!marker||!isStaffPortalPreviewExpired(marker))return false;
        await session.save(null);await writeStaffPortalPreviewAudit({...marker,req,actionType:'STAFF_PORTAL_PREVIEW_EXPIRED'},tx);return true;});
      if(expired)throw Object.assign(new StaffOperationError(403,'Staff portal preview has expired.'),{code:'STAFF_PORTAL_PREVIEW_EXPIRED'});
      return ops.read(inspect,a,{});
    }
    return db.transaction(tx=>ops.execute(`portal.preview.${action}`,a,action==='start'?req.body:{},tx));
  };
}
