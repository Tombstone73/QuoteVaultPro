import { afterOperationalCommit } from './operationalDependencyEvents';
import { portalMailScheduler } from './accountMailScheduling';
import { createHash, randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { defaultPortalRole, PORTAL_ROLES, type PortalRole } from '@shared/portalPermissions';
import { customers, customerContacts, customerPortalAccess, customerPortalOnboardingBatches, customerPortalOnboardingBatchItems } from '@shared/schema';
import { db } from '../db';
import { defineStaffProtected, StaffOperationError, type StaffOperationActor, type StaffOperationRegistry, type StaffOperationTransaction } from '../operations';
import { getAccessForAdmin, loadPortalInviteContact, normalizePortalEmail } from './customerPortalAccessService';
import { candidateTargets, type PortalOnboardingActionInput } from './customerPortalOnboardingService';

type Tx = StaffOperationTransaction;
type Kind = 'invite' | 'resend' | 'reset';
type Spec = { kind: Kind; customerId: string; contactId: string | null; accessId: string | null; requestedRole?: PortalRole; batchAction?: PortalOnboardingActionInput['action'] };
const id = z.string().min(1).max(128);
const key = z.string().uuid().optional();
const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v, (_k,x) => x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map(k => [k,x[k]])) : x)).digest('hex');
const fail = (message = 'Portal mail target unavailable.') => new StaffOperationError(409, message);
export const mailAvailable = (a: StaffOperationActor) => a.organizationRole === 'owner' || a.organizationRole === 'admin';
export async function portalMailAuthority(organizationId: string, actorId: string, tx?: Tx) {
  const r = await (tx ?? db).execute(sql`select 1 from user_organizations m join users u on u.id=m.user_id join organizations o on o.id=m.organization_id
    where m.organization_id=${organizationId} and m.user_id=${actorId} and m.is_active and m.role in ('owner','admin') and u.account_type <> 'PORTAL_CUSTOMER' and u.role <> 'customer' and not o.is_archived and o.delete_state='active'`);
  if (!r.rows.length) throw new StaffOperationError(403, 'Current organization administrator required.');
}

/** The reviewed target contains only native IDs, role, recipient and state. Never load a bearer or provider payload here. */
export async function portalMailTarget(org: string, spec: Spec, tx?: Tx, claimedId?: string) {
  const store = tx ?? db;
  let email: string | null, role: PortalRole, customerId = spec.customerId, contactId = spec.contactId;
  let access: typeof customerPortalAccess.$inferSelect | undefined;
  if (spec.kind === 'invite') {
    if (!contactId) throw fail();
    const c = await loadPortalInviteContact({ organizationId: org, customerId, contactId, tx });
    [access] = await store.select().from(customerPortalAccess).where(and(eq(customerPortalAccess.organizationId,org),eq(customerPortalAccess.contactId,contactId))).limit(1);
    if (access && (access.customerId !== customerId || !['PENDING_INVITE','DISABLED'].includes(access.status))) throw fail();
    email = normalizePortalEmail(c.email); role = access?.accessRole ?? spec.requestedRole ?? c.portalAccessRole ?? defaultPortalRole(c.hasOtherContacts ? 1 : 0);
  } else {
    if (!spec.accessId) throw fail();
    access = await getAccessForAdmin(org, spec.accessId, tx);
    if (spec.kind === 'resend' ? access.status !== 'PENDING_INVITE' : (!access.userId || !['ACTIVE','SUSPENDED'].includes(access.status))) throw fail();
    if (spec.kind === 'reset') {
      const identity = await store.execute(sql`select 1 from users where id=${access.userId} and (account_type='PORTAL_CUSTOMER' or role='customer')`);
      if (!identity.rows.length) throw fail();
    }
    customerId = access.customerId; contactId = access.contactId; email = normalizePortalEmail(access.email); role = access.accessRole;
  }
  if (!email || !z.string().email().max(255).safeParse(email).success || /[,;<>\r\n]/.test(email)) throw fail('A single valid portal recipient is required.');
  if (spec.batchAction && claimedId) {
    const [t] = await candidateTargets(org, { action:'invite_selected_contacts', contactIds:[contactId!] }, tx);
    if (!t || t.customerId !== customerId || !t.eligible || ['active','suspended','invited'].includes(t.contactPortalState) || (spec.kind === 'resend' && t.contactPortalState !== 'invitation_expired')) throw fail();
  }
  const target = { ...spec, customerId, contactId, email, role, accessId: access?.id ?? null };
  const targetKey = contactId ? `contact:${contactId}` : `access:${access!.id}`;
  const prior = await store.execute(sql`select id,state from portal_mail_submissions where organization_id=${org} and target_key=${targetKey} and id is distinct from ${claimedId ?? null}::uuid order by created_at desc,id desc limit 1`);
  if (prior.rows.length && ['queued','claimed','sending','uncertain'].includes(String(prior.rows[0].state))) throw fail('An earlier delivery is pending or requires reconciliation.');
  const revision = digest([target,access?.userId,access?.updatedAt, access?.status,prior.rows[0]?.id]);
  return { target, revision, targetKey };
}

type Entry = { spec: Spec; skip?: 'skipped' | 'accepted'; email?: string | null; role?: PortalRole };
const batch = z.object({ action: z.enum(['invite_selected_contacts','invite_all_eligible_contacts','resend_expired_invitations']), customerIds:z.array(id).max(500).optional(), contactIds:z.array(id).max(500).optional(), roles:z.array(z.object({contactId:id,role:z.enum(PORTAL_ROLES)}).strict()).max(500).optional(), requestKey:key }).strict();

export function registerPortalMailOperations(ops: StaffOperationRegistry) {
  function register<S extends z.ZodType<Record<string,unknown>,z.ZodTypeDef,any>>(name:string, path:string, schema:S, resolve:(org:string,args:z.output<S>,tx?:Tx)=>Promise<Entry[]>) {
    async function review(a: StaffOperationActor, args:z.output<S>, tx?:Tx) {
      await portalMailAuthority(a.organizationId,a.userId,tx);
      const entries = await resolve(a.organizationId,args,tx);
      if (!entries.length || entries.length > 500) throw fail('Select between one and 500 portal targets.');
      const items = await Promise.all(entries.map(async e => e.skip ? { ...e, delivery:null } : { ...e, delivery:await portalMailTarget(a.organizationId,e.spec,tx) }));
      return items.sort((l,r) => (l.delivery?.targetKey ?? l.spec.contactId ?? '').localeCompare(r.delivery?.targetKey ?? r.spec.contactId ?? ''));
    }
    ops.register(defineStaffProtected({ id:`portal.${name}`, version:'1', description:`Submit ${name.replaceAll('_',' ')} for portal mail delivery.`, effects:['Queue reviewed recipients for one-time delivery','Issue portal mail only after a committed claim'], input:schema,
      transports:[{method:'POST',path}], available:mailAvailable, authorize:async (a,_input,tx)=>portalMailAuthority(a.organizationId,a.userId,tx),
      preview:async(a,args,tx)=>{ const items=await review(a,args,tx); return {revision:digest(items),summary:`Submit ${items.filter(i=>i.delivery).length} portal email(s)`,details:{recipients:items.map(i=>i.delivery ? {kind:i.spec.kind,customerId:i.delivery.target.customerId,email:i.delivery.target.email,role:i.delivery.target.role} : {contactId:i.spec.contactId,status:i.skip})}}; },
      execute:async(a,args,tx)=>{
        await portalMailAuthority(a.organizationId,a.userId,tx);
        const inputHash=digest([name,args]), requestKey=String(args.requestKey ?? randomUUID());
        const req=await tx.execute(sql`insert into portal_mail_requests(organization_id,actor_user_id,request_key,input_digest) values(${a.organizationId},${a.userId},${requestKey},${inputHash}) on conflict do nothing returning id`);
        if (!req.rows.length) {
          const {rows:[prev]}=await tx.execute(sql`select id,input_digest,batch_id from portal_mail_requests where organization_id=${a.organizationId} and actor_user_id=${a.userId} and request_key=${requestKey}`);
          if (!prev || prev.input_digest!==inputHash) throw fail('Submission key already used.');
          return {submissionId:prev.id,batchId:prev.batch_id,replayed:true};
        }
        const requestId=String(req.rows[0].id), items=await review(a,args,tx), pending=items.filter(i=>i.delivery).length;
        const [b]=await tx.insert(customerPortalOnboardingBatches).values({organizationId:a.organizationId,initiatedByUserId:a.userId,action:String(args.action ?? name),status:pending?'running':'completed',total:items.length,pending,skipped:items.filter(i=>i.skip==='skipped').length,accepted:items.filter(i=>i.skip==='accepted').length,startedAt:new Date(),completedAt:pending?null:new Date()}).returning({id:customerPortalOnboardingBatches.id});
        await tx.execute(sql`update portal_mail_requests set batch_id=${b.id} where id=${requestId}`);
        for (const i of items) {
          const d=i.delivery, t=d?.target ?? i.spec;
          const [item]=await tx.insert(customerPortalOnboardingBatchItems).values({organizationId:a.organizationId,batchId:b.id,customerId:t.customerId,contactId:t.contactId,accessId:t.accessId,email:d?.target.email ?? i.email,accessRole:d?.target.role ?? i.role,status:i.skip ?? 'pending'}).returning({id:customerPortalOnboardingBatchItems.id});
          if (d) {
            const inserted=await tx.execute(sql`insert into portal_mail_submissions(request_id,organization_id,target_key,target,revision,item_id) values(${requestId},${a.organizationId},${d.targetKey},${JSON.stringify(i.spec)}::jsonb,${d.revision},${item.id}) on conflict do nothing returning id`);
            if (!inserted.rows.length) throw fail('A delivery for this recipient is pending or needs reconciliation. No new mail was submitted.');
          }
        }
        if (pending) afterOperationalCommit(async () => portalMailScheduler.wake());
        return { submissionId:requestId,batchId:b.id,queued:pending };
      } }));
  }
  register('invite_contact','/api/customers/:customerId/contacts/:contactId/portal-access',z.object({customerId:id,contactId:id,requestKey:key}).strict(),async(_org,args)=>[{spec:{kind:'invite',customerId:args.customerId,contactId:args.contactId,accessId:null}}]);
  for (const [name,kind,action] of [['resend_invite','resend','resend-invite'],['reset_password','reset','reset-password']] as const) {
    register(name,`/api/customer-portal-access/:accessId/${action}`,z.object({accessId:id,requestKey:key}).strict(),async(_org,args)=>[{spec:{kind,accessId:args.accessId,customerId:'',contactId:null}}]);
  }
  register('onboarding_mail','/api/customer-portal-onboarding/actions',batch,async(org,args,tx)=>{
    const store=tx ?? db;
    if (args.action==='invite_all_eligible_contacts') {
      if (!args.customerIds?.length || args.contactIds?.length) throw fail('Select companies for this action.');
      const owned=await store.select({id:customers.id}).from(customers).where(and(eq(customers.organizationId,org),inArray(customers.id,args.customerIds)));
      if (owned.length!==new Set(args.customerIds).size) throw new StaffOperationError(404,'Company selection unavailable.');
    } else {
      if (args.customerIds?.length || (args.action==='invite_selected_contacts' && !args.contactIds?.length)) throw fail('Select contacts for this action.');
      if (args.contactIds?.length) {
        const owned=await store.select({id:customerContacts.id}).from(customerContacts).where(and(eq(customerContacts.organizationId,org),inArray(customerContacts.id,args.contactIds)));
        if (owned.length!==new Set(args.contactIds).size) throw new StaffOperationError(404,'Contact selection unavailable.');
      }
    }
    const targets=await candidateTargets(org,args,tx);
    const roles=new Map(args.roles?.map(r=>[r.contactId,r.role]));
    if (roles.size!==(args.roles?.length ?? 0) || Array.from(roles.keys()).some(id=>!targets.some(t=>t.contactId===id))) throw fail('Invalid role selection.');
    return targets.map(t=>({spec:{kind:t.contactPortalState==='invitation_expired'?'resend':'invite',customerId:t.customerId,contactId:t.contactId,accessId:t.accessId,requestedRole:t.accessId?undefined:roles.get(t.contactId),batchAction:args.action},
      skip:!t.eligible || t.contactPortalState==='invited'?'skipped':t.contactPortalState==='active'?'accepted':undefined,email:t.email,role:t.accessRole}));
  });
}
