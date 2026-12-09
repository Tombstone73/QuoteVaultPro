import { sql } from 'drizzle-orm';
import { db } from '../db';
import { emailService } from '../emailService';
import { getPublicWebOrigin } from '../lib/appRuntimeConfig';

type Send = (org:string, message:{to:string;subject:string;html:string;beforeProviderSubmission:()=>Promise<void>})=>Promise<unknown>;

/** A claimed notification is never automatically retried, including on lost provider acknowledgement. */
export async function deliverStaffAccountNotice(send:Send=(org,mail)=>emailService.sendEmail(org,mail), organizationId?:string) {
  const {rows:[job]}=await db.execute(sql`update outbound_notifications n set status='CLAIMED',updated_at=now() where n.id=(select id from outbound_notifications where status='PENDING' and related_type in ('staff_invitation','staff_password_reset') ${organizationId ? sql`and organization_id=${organizationId}` : sql``} order by created_at,id for update skip locked limit 1) returning id,organization_id,to_address,related_type`);
  if (!job) return false;
  let started=false;
  try {
    const origin = getPublicWebOrigin() || 'https://www.printershero.com';
    const link = new URL('/forgot-password',origin);
    if(link.protocol!=='https:') throw new Error('Secure recovery origin required');
    const invitation=job.related_type==='staff_invitation';
    await send(String(job.organization_id),{to:String(job.to_address),subject:invitation?'PrintersHero staff invitation':'PrintersHero staff password reset',
      html:`<p>${invitation?'You have been invited to PrintersHero. Sign in with your existing account, or set a password using your email address.':'Your staff password has been disabled. Request a recovery email to choose your new password.'}</p><p><a href="${link.href}">Request a password setup email</a></p>`,
      beforeProviderSubmission:async()=>{
        const result=await db.execute(sql`update outbound_notifications n set status='SENDING',updated_at=now() from audit_logs l, user_organizations a,user_organizations m,users actor,users recipient,organizations o
          where n.id=${job.id} and n.status='CLAIMED' and l.entity_id=n.id and l.organization_id=n.organization_id and l.action_type='staff.account_notice.queued' and l.entity_type='outbound_notification'
          and o.id=n.organization_id and not o.is_archived and o.delete_state='active' and a.organization_id=n.organization_id and a.user_id=l.user_id and a.is_active and a.role in ('owner','admin') and a.role::text=l.new_values->>'actorRole' and actor.id=a.user_id and actor.account_type='INTERNAL_USER' and actor.role <> 'customer'
          and m.organization_id=n.organization_id and m.user_id=n.related_id and m.is_active and m.role::text=l.new_values->>'targetRole' and recipient.id=m.user_id and lower(trim(recipient.email))=lower(trim(n.to_address)) and recipient.account_type='INTERNAL_USER' and recipient.role <> 'customer' and not recipient.is_platform_admin and not recipient.is_platform_developer
          and not exists(select 1 from customer_portal_access c where c.user_id=recipient.id)
          and (n.related_type='staff_invitation' or (recipient.must_set_password and not exists(select 1 from user_organizations x where x.user_id=recipient.id and x.organization_id<>n.organization_id))) returning n.id`);
        if (!result.rows.length) throw new Error('Delivery authority changed');
        started=true;
      }});
    if (!started) throw new Error('Missing provider fence');
    await db.execute(sql`update outbound_notifications set status='SENT',sent_at=now(),updated_at=now() where id=${job.id} and status='SENDING'`);
  } catch {
    await db.execute(sql`update outbound_notifications set status=${started?'UNCERTAIN':'STALE'},updated_at=now() where id=${job.id} and status in ('CLAIMED','SENDING')`);
  }
  return true;
}
