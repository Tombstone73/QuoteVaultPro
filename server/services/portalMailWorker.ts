import { sql } from 'drizzle-orm';
import { db } from '../db';
import { emailService } from '../emailService';
import type { StaffOperationTransaction as Tx } from '../operations';
import { loadPortalInviteContact, normalizePortalEmail, prepareStaffPortalMail } from './customerPortalAccessService';
import { portalMailAuthority, portalMailTarget } from './portalMailSubmissions';

type Spec = Parameters<typeof portalMailTarget>[1];
type Envelope = Awaited<ReturnType<typeof prepareStaffPortalMail>>;
type Send = (org:string, mail:Envelope['mail'] & {beforeProviderSubmission:()=>Promise<void>})=>Promise<unknown>;

async function finish(tx:Tx, id:string, state:'sent'|'uncertain'|'stale') {
  const {rows:[row]}=await tx.execute(sql`update portal_mail_submissions s set state=${state},updated_at=now() from portal_mail_requests r where s.id=${id} and r.id=s.request_id and s.state in ('claimed','sending') returning s.item_id,r.batch_id,s.organization_id,r.actor_user_id`);
  if (!row) return;
  // Serialize counters for concurrent recipients in the same batch.
  await tx.execute(sql`select id from customer_portal_onboarding_batches where id=${row.batch_id} and organization_id=${row.organization_id} for update`);
  await tx.execute(sql`update customer_portal_onboarding_batch_items set status=${state==='sent'?'sent':'failed'},failure_code=${state==='sent'?null:`PORTAL_MAIL_${state.toUpperCase()}`},updated_at=now() where id=${row.item_id} and organization_id=${row.organization_id}`);
  await tx.execute(sql`update customer_portal_onboarding_batches set pending=pending-1,sent=sent+${state==='sent'?1:0},failed=failed+${state==='sent'?0:1},error_message=case when ${state}='uncertain' then 'PORTAL_MAIL_RECONCILIATION_REQUIRED' else error_message end,updated_at=now(),completed_at=case when pending=1 then now() else null end,
    status=case when pending>1 then 'running' when failed>0 or ${state}<>'sent' then 'completed_with_failures' else 'completed' end where id=${row.batch_id} and organization_id=${row.organization_id}`);
}

export async function nextPortalMailReconciliationAt(): Promise<Date | null> {
  const { rows: [row] } = await db.execute(sql`select min(updated_at) + interval '1 hour' as due_at
    from portal_mail_submissions where state in ('claimed','sending')`);
  const due = row?.due_at;
  return due instanceof Date ? due : due ? new Date(String(due)) : null;
}

/** Claim only queued work. Once the claim commits, crash recovery never resends it. */
export async function deliverNextPortalMail(send:Send=(org,mail)=>emailService.sendEmail(org,mail), organizationId?:string):Promise<boolean> {
  const { job, reconciled }=await db.transaction(async tx=>{
    const interrupted=await tx.execute(sql`select id from portal_mail_submissions where state in ('claimed','sending') and updated_at <= now()-interval '1 hour' ${organizationId?sql`and organization_id=${organizationId}`:sql``} order by updated_at limit 1 for update skip locked`);
    if (interrupted.rows[0]) await finish(tx,String(interrupted.rows[0].id),'uncertain');
    const {rows:[r]}=await tx.execute(sql`select s.id,s.organization_id,s.revision,s.target,s.item_id,r.actor_user_id, s.created_at from portal_mail_submissions s join portal_mail_requests r on r.id=s.request_id and r.organization_id=s.organization_id
      where s.state='queued' ${organizationId?sql`and s.organization_id=${organizationId}`:sql``} order by s.created_at,s.id limit 1 for update of s skip locked`);
    const reconciled = Boolean(interrupted.rows[0]);
    if (!r) return {job:null,reconciled};
    await tx.execute(sql`update portal_mail_submissions set state='claimed',updated_at=now() where id=${r.id}`);
    return {reconciled, job:{id:String(r.id),org:String(r.organization_id),actor:String(r.actor_user_id),item:String(r.item_id),spec:r.target as Spec,revision:String(r.revision),createdAt:new Date(String(r.created_at)).getTime()}};
  });
  if (!job) return reconciled;
  let submitted=false;
  try {
    const envelope=await db.transaction(async tx=>{
      if (!Number.isFinite(job.createdAt) || Date.now()-job.createdAt>60*60*1000) throw new Error('Submission expired');
      await portalMailAuthority(job.org,job.actor,tx);
      const {target,revision}=await portalMailTarget(job.org,job.spec,tx,job.id);
      if (revision!==job.revision) throw new Error('Reviewed target changed');
      const prepared=await prepareStaffPortalMail({...target,organizationId:job.org,actorUserId:job.actor,tx});
      await tx.execute(sql`update customer_portal_onboarding_batch_items set access_id=${prepared.accessId} where id=${job.item} and organization_id=${job.org}`);
      return {prepared,target};
    },{isolationLevel:'serializable'});
    const {prepared,target}=envelope;
    await send(job.org,{...prepared.mail,beforeProviderSubmission:async()=>{
      await db.transaction(async tx=>{
        await portalMailAuthority(job.org,job.actor,tx);
        if (target.kind==='invite' && target.contactId) {
          const c=await loadPortalInviteContact({organizationId:job.org,customerId:target.customerId,contactId:target.contactId,tx});
          if (normalizePortalEmail(c.email)!==target.email) throw new Error('Contact changed');
        }
        const valid=await tx.execute(sql`select 1 from customer_portal_access a where a.id=${prepared.accessId} and a.organization_id=${job.org} and a.customer_id=${target.customerId} and a.contact_id is not distinct from ${target.contactId} and lower(trim(a.email))=${target.email} and a.access_role=${target.role} and a.status=${prepared.status} and a.user_id is not distinct from ${prepared.userId}
          and ${target.kind==='reset'?sql`exists(select 1 from password_reset_tokens t join users u on u.id=t.user_id where t.user_id=a.user_id and (u.account_type='PORTAL_CUSTOMER' or u.role='customer') and t.token_hash=${prepared.tokenHash} and t.used_at is null and t.expires_at>now())`:sql`exists(select 1 from customer_portal_invite_tokens t where t.access_id=a.id and t.organization_id=a.organization_id and t.token_hash=${prepared.tokenHash} and t.used_at is null and t.revoked_at is null and t.expires_at>now())`}`);
        if (!valid.rows.length) throw new Error('Delivery authority changed');
        const started=await tx.execute(sql`update portal_mail_submissions set state='sending',updated_at=now() where id=${job.id} and state='claimed' returning id`);
        if (!started.rows.length) throw new Error('Submission no longer available');
      });
      submitted=true;
    }});
    if (!submitted) throw new Error('Provider fence not crossed');
    await db.transaction(async tx=>{
      await tx.execute(sql`insert into audit_logs(organization_id,user_id,action_type,entity_type,entity_id,description) values(${job.org},${job.actor},${target.kind==='reset'?'PORTAL_PASSWORD_RESET_SENT':'PORTAL_INVITE_SENT'},'customer_portal_access',${prepared.accessId},'Reviewed portal mail delivered')`);
      await finish(tx,job.id,'sent');
    });
  } catch {
    // A failed acknowledgement or lost response is not a safe reason to send again.
    await db.transaction(tx=>finish(tx,job.id,submitted?'uncertain':'stale'));
  }
  return true;
}
