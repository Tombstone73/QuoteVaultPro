import { z } from 'zod';
import { platformAuditLogs } from '@shared/schema';
import { defineStaffProtected, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from './index';
import { fingerprint } from './readEvidence';
import { loadEditableOrganization, updateOrganizationForPlatform } from '../services/organizationEditorService';

const shape = {name:z.string().min(1).max(255).optional(),slug:z.string().min(1).max(100).optional(),isArchived:z.boolean().optional()};
const changed = (i: {name?:string;slug?:string;isArchived?:boolean}) => Object.keys(shape).some(k=>i[k as keyof typeof i] !== undefined);
export const platformEditBody = z.object(shape).strict().refine(changed,{message:'At least one editable field is required.'});
const input = z.object({organizationId:z.string().min(1),...shape}).strict().refine(changed);
type Edit = z.infer<typeof input>;
type Actor = Pick<StaffOperationActor,'userId'|'email'|'ipAddress'|'userAgent'>;

export async function editPlatformOrganization(actor:Actor, edit:Edit, tx:StaffOperationTransaction) {
  const {previous,organization} = await updateOrganizationForPlatform({...edit,actorUserId:actor.userId},tx);
  await tx.insert(platformAuditLogs).values({action:'org.update',actorUserId:actor.userId,actorEmail:actor.email ?? 'unknown',
    orgId:organization.id,ip:actor.ipAddress ?? 'unknown',userAgent:(actor.userAgent ?? '').slice(0,512),metadata:{organizationId:organization.id,
      previousName:previous.name,newName:organization.name,previousSlug:previous.slug,newSlug:organization.slug,
      previousArchiveState:previous.isArchived,newArchiveState:organization.isArchived}});
  return organization;
}
async function authorize(a:StaffOperationActor,_input:Edit,tx?:StaffOperationTransaction) {
  if (!await a.platformSession?.(a,'operator',false,tx)) throw new StaffOperationError(404,'Not Found');
  if (!await a.platformSession?.(a,'operator',true,tx)) throw new StaffOperationError(401,'STEP_UP_REQUIRED');
}
export const platformOrganizationEdit = defineStaffProtected({id:'platform.organizations.update', version:'1',
  transports:[{method:'PATCH',path:'/api/platform/orgs/:orgId'}],description:'Edit the selected platform organization after browser step-up.',
  input, effects:['Update the selected organization name, slug or archive state and write its platform audit entry.'],
  available:async (a,tx)=>(await a.platformSession?.(a,'operator',false,tx)) === true,authorize,
  async authorizeReceipt(a,i,tx) { await authorize(a,i,tx); await loadEditableOrganization(i.organizationId,tx); },
  async preview(a,i,tx) {
    const before=await loadEditableOrganization(i.organizationId,tx); await authorize(a,i,tx);
    const details={target:before,changes:i};return {details,revision:fingerprint(details),summary:`Update platform organization ${before.slug}.`};
  }, async execute(a,i,tx) { await authorize(a,i,tx);const result=await editPlatformOrganization(a,i,tx);await authorize(a,i,tx);return result; },
});
