import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { organizations, userOrganizations, auditLogs } from '@shared/schema';
import { db } from '../db';
import { nativeHumanChallengeMaxLength } from '@shared/nativeHumanChallenge';
import { afterOperationalCommit, recordOperationalRecovery } from '../services/operationalDependencyEvents';
import { applyResetManifest, guardMutation, tenantResetManifest } from './tenantResetManifest';
import { defineStaffProtected, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from './index';
import { fingerprint } from './readEvidence';

const target = z.object({ organizationSlug: z.string().min(1).max(nativeHumanChallengeMaxLength) }).strict();
const owner = {
  version: '1',
  async available(actor: StaffOperationActor, tx?: StaffOperationTransaction) {
    if (actor.organizationRole !== 'owner') return false;
    const query = (tx ?? db).select({role:userOrganizations.role}).from(userOrganizations).where(and(
      eq(userOrganizations.userId,actor.userId), eq(userOrganizations.organizationId,actor.organizationId), eq(userOrganizations.isActive,true)));
    return (await (tx ? query.for('share') : query))[0]?.role === 'owner';
  },
  async authorize(a: StaffOperationActor, input: z.infer<typeof target>, tx?: StaffOperationTransaction) {
    const query = (tx ?? db).select({slug:organizations.slug, state:organizations.deleteState}).from(organizations)
      .where(eq(organizations.id,a.organizationId));
    const [org] = await (tx ? query.for('update') : query);
    if (!org || input.organizationSlug !== org.slug) throw new StaffOperationError(409,'Organization selection changed.');
    if (org.state !== 'active') throw new InactiveOrganization(org.state);
  },
  humanChallenge: (i: z.infer<typeof target>) => ({kind:'type_phrase' as const, phrase:i.organizationSlug}),
};

export class InactiveOrganization extends StaffOperationError {
  constructor(readonly state: string | null) { super(409, `Organization is already in ${state} state`); }
}

async function guardPendingRequest(tx: StaffOperationTransaction) {
  await guardMutation(tx,'organizations',16);
  await guardMutation(tx,'audit_logs',4);
  const refs=await tx.execute(sql`select 1 from pg_constraint f join pg_attribute a on a.attrelid=f.confrelid and a.attnum=any(f.confkey)
    where f.contype='f' and f.confrelid='public.organizations'::regclass and a.attname in ('delete_state','delete_requested_at','delete_requested_by_user_id','delete_reason') limit 1`);
  if(refs.rows.length)throw new StaffOperationError(409,'Unmodeled dependency on organization deletion request fields.');
}

export const requestDeletion = defineStaffProtected({...owner, id:'organization.requestDeletion',
  description:'Request platform review of deletion for the current tenant. Does not finalize or delete any records.',
  transports:[{method:'DELETE',path:'/api/admin/org'}], input:target.extend({reason:z.string().max(1000).optional()}),
  effects:['Set the active organization to pending_delete; record the requester, request time and reason, one audit and one developer notification. No finalization.'],
  preview:async(a,i,tx)=>{
    const inspect=async(t:StaffOperationTransaction)=>{
      await guardPendingRequest(t);
      return t.select({version:sql<string>`xmin::text`}).from(organizations).where(eq(organizations.id,a.organizationId));
    };
    const [row]=await (tx?inspect(tx):db.transaction(inspect));
    const details={organizationId:a.organizationId,slug:i.organizationSlug,from:'active',to:'pending_delete',requester:a.userId,reason:i.reason||null,
      inserts:['org.delete.requested','dev.notify.org.delete.requested']};
    return {summary:'Request deletion; a platform administrator must finalize separately.', details,revision:fingerprint([row,details])};
  },
  execute:async(a,i,tx)=>{
    await guardPendingRequest(tx);
    const now=new Date(), reason=i.reason||null;
    const [org]=await tx.update(organizations).set({deleteState:'pending_delete',deleteRequestedAt:now,deleteRequestedByUserId:a.userId,deleteReason:reason})
      .where(and(eq(organizations.id,a.organizationId),eq(organizations.deleteState,'active'))).returning({slug:organizations.slug});
    if (!org) throw new StaffOperationError(409,'Organization state changed.');
    const common={organizationId:a.organizationId,userId:a.userId}, message=`Organization "${org.slug}" deletion requested by user ${a.userId}`;
    await tx.insert(auditLogs).values([{...common,actionType:'org.delete.requested',entityType:'organization',entityId:a.organizationId,
      description:`Organization deletion requested${reason ? `: ${reason}` : ''}`,newValues:{deleteState:'pending_delete',reason}},
      {...common,actionType:'dev.notify.org.delete.requested',entityType:'system',entityId:null,description:message,
        newValues:{priority:'high',metadata:{orgId:a.organizationId,orgSlug:org.slug,reason:reason||'No reason provided'},timestamp:now.toISOString()}}]);
    afterOperationalCommit(async()=>{console.warn('[DEV NOTIFY HIGH] org.delete.requested:',message);});
    return {success:true,message:'Deletion request submitted. A platform administrator must finalize this action.',deleteState:'pending_delete'};
  },
});

const resetInput=target.extend({requestKey:z.string().uuid().optional()});
const qbInput=resetInput.extend({disconnectOAuth:z.boolean().default(false),deleteQBCustomers:z.boolean().default(true)});
type ResetInput=z.infer<typeof resetInput> & Partial<z.infer<typeof qbInput>>;
function reset(qb:boolean){
  const id=qb?'organization.resetQuickBooksImport':'organization.resetTransactionalData';
  const actionType=qb?'org.qb_import_reset.completed':'org.transactional_reset.completed';
  const options=(i:ResetInput)=>qb?{disconnectOAuth:i.disconnectOAuth??false,deleteQBCustomers:i.deleteQBCustomers??true}:undefined;
  const manifest=(tx:StaffOperationTransaction,a:StaffOperationActor,i:ResetInput)=>tenantResetManifest(tx,a.organizationId,options(i));
  const reviewed=new WeakMap<StaffOperationTransaction,{binding:string;manifest:Awaited<ReturnType<typeof manifest>>}>();
  const reviewBinding=(a:StaffOperationActor,i:ResetInput)=>fingerprint([id,a.organizationId,a.userId,i]);
  return defineStaffProtected({...owner,id,version:'2',description:qb?'Reset scoped QuickBooks import artifacts and sync mappings.':'Reset scoped organization transactional records after exact dependency review.',
    transports:[{method:'POST',path:qb?'/api/admin/org/reset-quickbooks-import':'/api/admin/org/reset'}],input:qb?qbInput:resetInput,
    effects:['Apply all deletions and field updates bound to the reviewed manifest digest, insert one completion audit and invalidate operational views.'],
    preview:async(a,i,tx)=>{
      const entries=await (tx?manifest(tx,a,i):db.transaction(t=>manifest(t,a,i),{isolationLevel:'repeatable read'}));
      if(tx)reviewed.set(tx,{binding:reviewBinding(a,i),manifest:entries});
      const details={organizationId:a.organizationId,slug:i.organizationSlug,rows:entries.rows,total:entries.total,sampleTruncated:entries.rows.length<entries.total,
        groups:entries.groups.map(({kind,...group})=>group),digest:entries.digest,audit:actionType,options:options(i)??null};
      return {summary:`${qb?'QuickBooks import':'Transactional data'} reset: ${entries.total} existing rows affected.`,details,revision:fingerprint([id,'2',a.organizationId,i,entries.digest])};
    },
    execute:async(a,i,tx)=>{
      const binding=fingerprint([id,'1',a.organizationId,a.userId,i]);
      if(i.requestKey){
        const [existing]=await tx.select({values:auditLogs.newValues}).from(auditLogs).where(and(eq(auditLogs.id,i.requestKey),eq(auditLogs.organizationId,a.organizationId),eq(auditLogs.userId,a.userId),eq(auditLogs.actionType,actionType)));
        if(existing){const receipt=existing.values as {binding?:string;result?:unknown}|null;
          if(receipt?.binding!==binding)throw new StaffOperationError(409,'Request key already used.');return receipt.result;}
      }
      const saved=reviewed.get(tx);
      const entries=saved?.binding===reviewBinding(a,i)?saved.manifest:await manifest(tx,a,i);
      const deletedCounts=await applyResetManifest(tx,entries);
      const warnings:string[]=[];
      if(qb&&!deletedCounts.invoices)warnings.push('No QB-imported invoices found.');
      if(qb&&entries.groups.some(e=>e.table==='customers'&&e.action==='update'))warnings.push('Retained customers had their QuickBooks sync fields cleared.');
      const preservedCategories=['organization, users & memberships','products, materials & pricing config','company settings & email OAuth'];
      if(!options(i)?.disconnectOAuth)preservedCategories.push('QuickBooks OAuth connection');
      const result={success:true,data:{deletedCounts,warnings,preservedCategories}};
      await tx.insert(auditLogs).values({id:i.requestKey,organizationId:a.organizationId,userId:a.userId,entityType:'organization',entityId:a.organizationId,actionType,description:'Organization reset completed',newValues:{binding,result,deletedCounts,manifestVersion:2,digest:entries.digest,...options(i)}});
      recordOperationalRecovery(a.organizationId);return result;
    },
  });
}
export const resetTransactional=reset(false), resetQuickBooks=reset(true);
