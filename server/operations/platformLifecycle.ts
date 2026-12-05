import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { auditLogs, organizations, platformAuditLogs } from '@shared/schema';
import { db } from '../db';
import { afterOperationalCommit } from '../services/operationalDependencyEvents';
import { notifyDev, notifyDevCritical } from '../services/devNotify';
import { defineStaffProtected, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from './index';
import { fingerprint } from './readEvidence';

type Mode = 'restore'|'finalize-delete';
type Actor = Pick<StaffOperationActor,'userId'|'email'|'userAgent'|'ipAddress'>;
const input = z.object({organizationId:z.string().min(1)}).strict();
async function load(id:string,tx?:StaffOperationTransaction) {
  const q=(tx??db).select({id:organizations.id,name:organizations.name,slug:organizations.slug,deleteState:organizations.deleteState,
    updatedAt:organizations.updatedAt,deleteRequestedAt:organizations.deleteRequestedAt,deletedAt:organizations.deletedAt}).from(organizations).where(eq(organizations.id,id));
  const [org]=await (tx?q.for('update'):q);if(!org)throw new StaffOperationError(404,'Organization not found');return org;
}
export class PlatformLifecycleConflict extends StaffOperationError {
  constructor(readonly code:string,message:string,readonly deleteState?:string){super(409,message);}
}
function check(mode:Mode,org:Awaited<ReturnType<typeof load>>) {
  if(mode==='restore' && org.deleteState==='active')throw new PlatformLifecycleConflict('ORG_ALREADY_ACTIVE','Organization is already active');
  if(mode==='finalize-delete' && org.deleteState!=='pending_delete')throw new PlatformLifecycleConflict('ORG_NOT_PENDING_DELETE',`Organization is in ${org.deleteState} state, must be pending_delete to finalize`,org.deleteState);
}
export async function transitionPlatformOrganization(mode:Mode,actor:Actor,id:string,tx:StaffOperationTransaction) {
  const org=await load(id,tx);check(mode,org);
  const restore=mode==='restore', deleteState=restore?'active':'soft_deleted', now=new Date();
  const ip=actor.ipAddress||'unknown', userAgent=actor.userAgent||'unknown', email=actor.email||'unknown';
  await tx.update(organizations).set(restore ? {deleteState:'active',deleteRequestedAt:null,deleteRequestedByUserId:null,
    deleteConfirmedAt:null,deleteConfirmedByUserId:null,deletedAt:null,deletedByUserId:null,deleteReason:null,deletedIp:null,deletedUserAgent:null}
    : {deleteState:'soft_deleted',deletedAt:now,deletedByUserId:actor.userId,deleteConfirmedAt:now,deleteConfirmedByUserId:actor.userId,deletedIp:ip,deletedUserAgent:userAgent})
    .where(and(eq(organizations.id,id),eq(organizations.deleteState,org.deleteState)));
  const action=restore?'org.delete.restored':'org.delete.finalized',verb=restore?'restored':'soft-deleted', metadata={orgId:id,orgSlug:org.slug,orgName:org.name};
  await tx.insert(auditLogs).values({organizationId:id,userId:actor.userId,actionType:action,entityType:'organization',entityId:id,
    description:`Organization "${org.slug}" ${verb} by platform admin`,newValues:{deleteState,orgSlug:org.slug,orgName:org.name,...(!restore&&{ip,userAgent})}});
  await tx.insert(platformAuditLogs).values({action,actorUserId:actor.userId,actorEmail:email,ip,userAgent:userAgent.slice(0,512),metadata});
  const message=`Organization "${org.slug}" (${org.name}) ${verb} by platform admin ${email}`;
  const notification={...metadata,platformAdminId:actor.userId,platformAdminEmail:email};
  afterOperationalCommit(()=>restore?notifyDev({eventName:action,priority:'high',organizationId:id,userId:actor.userId,message,metadata:notification}):notifyDevCritical(action,message,notification));
  return {success:true,message:`Organization "${org.slug}" has been ${verb} and is ${restore?'now accessible':'no longer accessible'}`,deleteState};
}
function contract(mode:Mode) {
  const authorize=async(a:StaffOperationActor,_i:z.infer<typeof input>,tx?:StaffOperationTransaction)=>{
    if(!await a.platformSession?.(a,'admin',false,tx))throw new StaffOperationError(404,'Not Found');
    if(!await a.platformSession?.(a,'admin',true,tx))throw new StaffOperationError(401,'STEP_UP_REQUIRED');
  };
  return defineStaffProtected({id:`platform.organizations.${mode==='restore'?'restore':'finalize_delete'}`,version:'1',input,
    transports:[{method:'POST',path:`/api/platform/orgs/:orgId/${mode}`}],description:`${mode==='restore'?'Restore a deleted or pending':'Finalize a pending deletion for an'} organization as a platform administrator.`,
    effects:[mode==='restore'?'Restore organization access and clear deletion tracking.':'Soft-delete the pending organization and remove access.','Record tenant and platform audit entries and notify developers.'],
    available:async(a,tx)=>(await a.platformSession?.(a,'admin',false,tx))===true,authorize,
    async authorizeReceipt(a,i,tx){await authorize(a,i,tx);await load(i.organizationId,tx);},
    async preview(a,i,tx){const org=await load(i.organizationId,tx);check(mode,org);await authorize(a,i,tx);
      const details={organization:org,transition:mode};return {details,revision:fingerprint(details),summary:`${mode==='restore'?'Restore':'Soft-delete'} ${org.slug}.`};},
    async execute(a,i,tx){await authorize(a,i,tx);const result=await transitionPlatformOrganization(mode,a,i.organizationId,tx);await authorize(a,i,tx);return result;},
  });
}
export const platformRestore=contract('restore'),platformFinalizeDelete=contract('finalize-delete');
