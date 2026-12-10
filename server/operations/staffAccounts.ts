import { afterOperationalCommit } from '../services/operationalDependencyEvents';
import { staffAccountNoticeScheduler } from '../services/accountMailScheduling';
import { sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { db } from '../db';
import { canAssignOrgRole } from '../lib/orgPermissions';
import { defineStaffProtected, StaffOperationError, type StaffOperationActor as Actor, type StaffOperationTransaction as Tx } from './index';
import { tenantAdmin } from './memberships';

const email = z.string().trim().email().max(254).regex(/^[^,;<>\s]+$/);
const invite = z.object({ email, orgRole: z.enum(['owner','admin','manager','member']).default('member') }).strict();
const create = z.object({ email, firstName: z.string().trim().max(128).optional(), lastName: z.string().trim().max(128).optional(), role: z.enum(['owner','admin','manager','employee']).default('employee') }).strict();
const reset = z.object({ memberId: z.string().min(1).max(256) }).strict();
type Input = z.output<typeof invite> | z.output<typeof create> | z.output<typeof reset>;
const unavailable = () => new StaffOperationError(409, 'Staff account action unavailable for this target');

async function currentAdmin(a: Actor, tx?: Tx) {
  if (!tenantAdmin(a)) throw new StaffOperationError(403, 'Current tenant administrator required');
  const check = await (tx ?? db).execute(sql`select m.role from user_organizations m join users u on u.id=m.user_id join organizations o on o.id=m.organization_id
    where m.organization_id=${a.organizationId} and m.user_id=${a.userId} and m.is_active and m.role=${a.organizationRole} and u.account_type='INTERNAL_USER' and u.role <> 'customer' and not o.is_archived and o.delete_state='active' ${tx ? sql`for share of m,u,o` : sql``}`);
  if (!check.rows.length) throw new StaffOperationError(403, 'Current tenant administrator required');
}

async function reviewed(a: Actor, i: Input, tx?: Tx) {
  await currentAdmin(a, tx);
  const store = tx ?? db;
  if ('memberId' in i) {
    if (i.memberId === a.userId) throw unavailable();
    // Password identities are global. A single tenant cannot reset a shared, platform, or portal identity.
    const { rows: [r] } = await store.execute(sql`select u.email,m.role,p.updated_at from user_organizations m join users u on u.id=m.user_id join auth_identities p on p.user_id=u.id and p.provider='password'
      where m.organization_id=${a.organizationId} and m.user_id=${i.memberId} and m.is_active and u.account_type='INTERNAL_USER' and u.role <> 'customer' and not u.is_platform_admin and not u.is_platform_developer
      and (not u.is_admin and u.role not in ('owner','admin') or ${a.organizationRole}='owner') and p.password_hash is not null
      and not exists(select 1 from user_organizations x where x.user_id=u.id and x.organization_id<>m.organization_id)
      and not exists(select 1 from customer_portal_access c where c.user_id=u.id) ${tx ? sql`for update of u,m,p` : sql``}`);
    if (!r || !email.safeParse(r.email).success || !canAssignOrgRole(a.organizationRole!, String(r.role))) throw unavailable();
    return { email: String(r.email), role: String(r.role), revision: JSON.stringify([r.email,r.role,r.updated_at]), existingId: i.memberId };
  }
  const role = 'orgRole' in i ? i.orgRole : ['owner','admin'].includes(i.role) ? 'admin' : 'member';
  if (!canAssignOrgRole(a.organizationRole!, role) || ('role' in i && i.role==='owner' && a.organizationRole!=='owner')) throw new StaffOperationError(403,'Cannot assign the requested role');
  const address = i.email.toLowerCase();
  if (tx) await tx.execute(sql`select pg_advisory_xact_lock(hashtext('staff-account-email'),hashtext(${address}))`);
  const { rows } = await store.execute(sql`select u.id,u.account_type,u.role,u.is_platform_admin,u.is_platform_developer,
    exists(select 1 from customer_portal_access c where c.user_id=u.id) as portal,
    exists(select 1 from user_organizations m where m.user_id=u.id and m.organization_id=${a.organizationId}) as member from users u where lower(trim(u.email))=${address} ${tx ? sql`for update of u` : sql``}`);
  const existing = rows[0];
  if (rows.length > 1 || (existing && ('role' in i || existing.member || existing.account_type!=='INTERNAL_USER' || existing.role==='customer' || existing.portal || existing.is_platform_admin || existing.is_platform_developer))) throw unavailable();
  return { email: address, role, revision: JSON.stringify([address, role, existing?.id ?? null]), existingId: existing ? String(existing.id) : null };
}

async function apply(a: Actor, i: Input, tx: Tx) {
  const r = await reviewed(a, i, tx);
  let id = r.existingId;
  const kind = 'memberId' in i ? 'staff_password_reset' : 'staff_invitation';
  if ('memberId' in i) {
    await tx.execute(sql`update auth_identities set password_hash=null,password_set_at=null,updated_at=now() where provider='password' and user_id=${id}`);
    await tx.execute(sql`update users set password_hash=null,must_set_password=true where id=${id}`);
    await tx.execute(sql`delete from sessions where sess->'passport'->>'user'=${id}`);
    await tx.execute(sql`update password_reset_tokens set used_at=now() where user_id=${id} and used_at is null`);
  } else {
    if (!id) {
      const { rows: [row] } = await tx.execute(sql`insert into users(email,first_name,last_name,account_type,role,is_admin,must_set_password) values(${r.email},${'firstName' in i ? i.firstName ?? null : null},${'lastName' in i ? i.lastName ?? null : null},'INTERNAL_USER','employee',false,true) returning id`);
      id = String(row.id);
    }
    await tx.execute(sql`insert into user_organizations(user_id,organization_id,role,is_default) values(${id},${a.organizationId},${r.role},${!r.existingId})`);
  }
  const { rows: [notice] } = await tx.execute(sql`insert into outbound_notifications(organization_id,related_type,related_id,channel,to_address,status) values(${a.organizationId},${kind},${id},'email',${r.email},'PENDING') returning id`);
  await tx.execute(sql`insert into audit_logs(organization_id,user_id,action_type,entity_type,entity_id,description,new_values) values(${a.organizationId},${a.userId},'staff.account_notice.queued','outbound_notification',${notice.id},'Staff account notice queued',${JSON.stringify({actorRole:a.organizationRole,targetRole:r.role})}::jsonb)`);
  afterOperationalCommit(async () => staffAccountNoticeScheduler.wake());
  return { success: true, delivery: 'queued', message: 'Staff account notice queued.', data: { user: { id, email:r.email, orgRole:r.role }, id, email:r.email, orgRole:r.role } };
}
const policy = { available: async (a:Actor,tx?:Tx) => {
    if (!tenantAdmin(a)) return false;
    try { await currentAdmin(a,tx); return true; } catch (e) { if (e instanceof StaffOperationError) return false; throw e; }
  }, version:'1', authorize: async (a: Actor,i: Input,tx?: Tx) => { await reviewed(a,i,tx); },
  authorizeReceipt: async (a:Actor,_i:Input,tx:Tx|undefined,details:Readonly<Record<string,unknown>>) => {
    await currentAdmin(a,tx);
    if (a.organizationRole !== details.authorizingRole) throw unavailable();
  },
  preview: async (a:Actor,i:Input,tx?:Tx) => { const r=await reviewed(a,i,tx); return { summary:'memberId' in i ? 'Disable the current staff password and queue recovery instructions' : 'Grant tenant membership and queue setup instructions', revision:createHash('sha256').update(r.revision).digest('hex'), details:{ email:r.email, organizationRole:r.role, authorizingRole:a.organizationRole } }; }, execute:apply };
export const inviteStaff = defineStaffProtected({ ...policy, id:'memberships.invite', input:invite, description:'Invite a staff member to the current organization without replacing an existing account password.', effects:['Grant tenant membership and queue an email notice'], transports:[{method:'POST',path:'/api/users/invite'}] });
export const createStaff = defineStaffProtected({ ...policy, id:'memberships.admin_create', input:create, description:'Create a staff account with tenant membership, not global administration rights.', effects:['Create a staff account, grant tenant membership and queue an email notice'], transports:[{method:'POST',path:'/api/admin/users'}] });
export const resetStaff = defineStaffProtected({ ...policy, id:'memberships.reset_password', input:reset, description:'Invalidate the local password for a single-tenant staff member and queue mailbox recovery instructions.', effects:['Invalidate the current password and outstanding reset links; queue recovery instructions'], transports:[{method:'POST',path:'/api/admin/users/:id/reset-password'}] });
