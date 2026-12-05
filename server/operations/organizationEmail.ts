import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { emailSettings } from '@shared/schema';
import { db } from '../db';
import { SharedRepository } from '../storage/shared.repo';
import { defineStaffProtected, defineStaffRead, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from './index';
import { fingerprint } from './readEvidence';

export const emailAdmin = (actor:StaffOperationActor) => ['admin','owner'].includes(actor.organizationRole ?? '');
export async function activeEmailActor(a:StaffOperationActor, tx?:StaffOperationTransaction) {
  const result=await (tx??db).execute(sql`select 1 from user_organizations m join users u on u.id=m.user_id join organizations o on o.id=m.organization_id
    where m.organization_id=${a.organizationId} and m.user_id=${a.userId} and m.role::text=${a.organizationRole} and m.is_active
      and not o.is_archived and o.delete_state='active' and u.account_type='INTERNAL_USER' and u.role <> 'customer' ${tx?sql`for share of m,u,o`:sql``}`);
  return !!result.rows.length;
}
const policy = { available:(a:StaffOperationActor,tx?:StaffOperationTransaction)=>emailAdmin(a)&&activeEmailActor(a,tx), authorize:()=>{} };
const empty = z.object({}).strict();
export async function emailConnectionState(org:string, tx?:StaffOperationTransaction) {
  const query = (tx ?? db).select({ status:emailSettings.connectionStatus, connectedEmail:emailSettings.fromAddress,
    fromName:emailSettings.fromName, settingsId:emailSettings.id, connectedAt:emailSettings.connectedAt }).from(emailSettings)
    .where(and(eq(emailSettings.organizationId,org),eq(emailSettings.isDefault,true),eq(emailSettings.isActive,true))).limit(1);
  const [row] = await (tx ? query.for('update') : query);
  return { status:row?.status ?? 'not_connected', connected:row?.status==='connected', connectedEmail:row?.connectedEmail ?? null,
    fromName:row?.fromName ?? null, settingsId:row?.settingsId ?? null, connectedAt:row?.connectedAt?.toISOString() ?? null,
    platformConfigured:!!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) };
}
export const connectionStatus = defineStaffRead({ ...policy,id:'email.connection',description:'Read organization email connection status and sender identity.',input:empty,
  transports:[{method:'GET',path:'/api/email/connection'}],read:a=>emailConnectionState(a.organizationId) });
export const disconnectEmail = defineStaffProtected({ ...policy,id:'email.disconnect',version:'1',input:empty,description:'Disconnect the organization Gmail account.',
  transports:[{method:'POST',path:'/api/email/disconnect'}],effects:['Clear the organization Gmail connection; keep its display name.'],
  async preview(a,i,tx){const details=await emailConnectionState(a.organizationId,tx);return {details,revision:fingerprint(details),summary:`Disconnect ${details.connectedEmail ?? 'organization email'}.`};},
  async execute(a,i,tx){await new SharedRepository(tx).disconnectGmailConnection(a.organizationId);return {success:true,message:'Gmail account disconnected'};}});
export const updateFromName = defineStaffProtected({ ...policy,id:'email.from_name',version:'1',input:z.object({fromName:z.string().trim().min(1).max(255).regex(/^[^\r\n]+$/)}).strict(),
  description:'Change the display name on organization email.',transports:[{method:'PATCH',path:'/api/email/from-name'}],effects:['Change the From name used for outgoing email.'],
  async preview(a,i,tx){const state=await emailConnectionState(a.organizationId,tx);if(!state.settingsId) throw new StaffOperationError(404,'No email settings found');
    return {details:{...state,newName:i.fromName},revision:fingerprint(state),summary:`Change the email From name to ${i.fromName}.`};},
  async execute(a,i,tx){const state=await emailConnectionState(a.organizationId,tx);if(!state.settingsId) throw new StaffOperationError(404,'No email settings found');
    await new SharedRepository(tx).updateEmailSettings(a.organizationId,state.settingsId,{fromName:i.fromName});return {success:true,fromName:i.fromName};}});
