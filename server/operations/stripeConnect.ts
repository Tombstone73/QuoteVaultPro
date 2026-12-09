import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { auditLogs, integrationConnections } from '@shared/schema';
import { db } from '../db';
import { getPublicWebOrigin } from '../lib/appRuntimeConfig';
import { assertStripeServerConfig, getStripeClient } from '../lib/stripe';
import { decryptAiSecret, encryptAiSecret, isAiSecretEncryptionConfigured } from '../services/ai/aiSecretsEncryption';
import { afterOperationalCommit } from '../services/operationalDependencyEvents';
import { defineStaffProtected, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from './index';
import { hasCurrentStaffMembership } from './currentStaffMembership';
import { fingerprint } from './readEvidence';

const id = 'payments.startStripeConnect';
const unavailable = () => new StaffOperationError(409, 'Stripe onboarding needs reconciliation; no request was resent.');
const available = async (actor: StaffOperationActor, tx?: StaffOperationTransaction) =>
  ['admin','owner'].includes(actor.organizationRole ?? '') && await hasCurrentStaffMembership(actor,tx);

async function target(actor: StaffOperationActor, tx?: StaffOperationTransaction) {
  const config = assertStripeServerConfig(), origin = getPublicWebOrigin();
  if (!config.ok || config.mode === 'unknown') throw new StaffOperationError(409,'Stripe server mode is not configured.');
  if (!origin?.startsWith('https://') || !isAiSecretEncryptionConfigured()) throw new StaffOperationError(503,'Secure onboarding handoff is not configured.');
  const query = (tx ?? db).select().from(integrationConnections).where(and(eq(integrationConnections.organizationId,actor.organizationId),eq(integrationConnections.provider,'stripe')));
  const [row] = await (tx ? query.for('update') : query);
  if (row?.externalAccountId && row.mode !== config.mode) throw new StaffOperationError(409,'The linked account uses another Stripe mode. Disconnect it before reconnecting.');
  return {account:row?.externalAccountId ?? null, status:row?.status ?? null, origin, mode:config.mode, generation:fingerprint([row?.id,row?.externalAccountId,row?.updatedAt,row?.mode,row?.status])};
}

async function prepare(actor: StaffOperationActor, tx?: StaffOperationTransaction) {
  const t = await target(actor,tx);
  if (t.status === 'onboarding_claimed') throw unavailable();
  const runner=tx ?? db;
  const outstanding=await runner.execute(sql`select id from product_planning_provider_submissions where organization_id=${actor.organizationId} and operation=${id} and state in ('queued','claimed','uncertain') limit 1`);
  if(outstanding.rows.length)throw unavailable();
  const {rows:[last]} = await runner.execute(sql`select id,state,actor_user_id,result->>'generation' as generation,
    result->>'origin' as origin,result->>'expiresAt' as expires from product_planning_provider_submissions
    where organization_id=${actor.organizationId} and actor_user_id=${actor.userId} and operation=${id} and state='succeeded' order by created_at desc,id desc limit 1`);
  const reusable = last && last.actor_user_id === actor.userId && last.generation === t.generation && last.origin === t.origin && Number(last.expires)*1000 > Date.now();
  const action = reusable ? 'resume' : t.account ? 'link' : 'create';
  return {t,action,prior:reusable ? String(last.id) : null,revision:fingerprint([id,actor.organizationId,actor.userId,t,last?.id,action])};
}

export const stripeConnect = defineStaffProtected({
  id, version:'1', description:'Start Stripe Express onboarding for this organization; continue only in the authenticated integrations browser.',
  transports:[{method:'POST',path:'/api/integrations/stripe/connect'}],input:z.object({}).strict(),available,authorize:()=>{},
  effects:['Confirmation records an authorized claim. Stripe is contacted only after commit; uncertain delivery requires reconciliation, not another send.',
    'Continue in Settings > Integrations. No charge, transfer, payout, or default payment-provider change.'],
  async preview(a,_i,tx) {
    const p=await prepare(a,tx);
    const summary=p.action==='resume'?'Resume the existing onboarding handoff without contacting Stripe':p.action==='create'?'Create and link one Stripe Express account, request card payments and transfers, and issue an onboarding link':'Issue an onboarding link for the existing Stripe account without replacing it';
    return {summary,revision:p.revision,details:{organizationId:a.organizationId,mode:p.t.mode,action:p.action,returnOrigin:p.t.origin,
      sendsOrganizationId:p.action==='create',requestedCapabilities:p.action==='create'?['card_payments','transfers']:[]}};
  },
  async execute(a,_i,tx) {
    // Serialize native clicks and independent GO plans, even for different admins of one tenant.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${id+':'+a.organizationId},0))`);
    const p=await prepare(a,tx);
    if(a.confirmedReview && (a.confirmedReview.operation!==id || a.confirmedReview.revision!==p.revision)) throw new StaffOperationError(409,'Review current onboarding effects.');
    if(p.prior) return {submissionId:p.prior};
    const {rows:[row]}=await tx.execute(sql`insert into product_planning_provider_submissions
      (organization_id,actor_user_id,actor_role,operation,revision,input,provider_request,state,claimed_at)
      values (${a.organizationId},${a.userId},${a.organizationRole},${id},${p.revision},'{}',${JSON.stringify({action:p.action,mode:p.t.mode})}::jsonb,'claimed',now()) returning id`);
    const ticket=String(row.id);
    let claimed=p.t;
    if (!p.t.account) {
      // Keep an organization-owned fence even if the claiming user's submission is later cascade-deleted.
      const values={organizationId:a.organizationId,provider:'stripe',status:'onboarding_claimed',mode:p.t.mode,updatedAt:new Date()};
      const changed=await tx.insert(integrationConnections).values(values).onConflictDoUpdate({target:[integrationConnections.organizationId,integrationConnections.provider],set:values,setWhere:sql`${integrationConnections.externalAccountId} is null and ${integrationConnections.status} <> 'onboarding_claimed'`}).returning({id:integrationConnections.id});
      if(!changed.length)throw unavailable();
      claimed=await target(a,tx);
    }
    afterOperationalCommit(async()=>{
      try {
        const recheck=async(tx:StaffOperationTransaction)=>{
          if (!await available(a,tx) || fingerprint(await target(a,tx))!==fingerprint(claimed)) throw unavailable();
        };
        await db.transaction(recheck);
        const stripe=getStripeClient();
        const account=p.t.account ?? (await stripe.accounts.create({type:'express',capabilities:{card_payments:{requested:true},transfers:{requested:true}},metadata:{organizationId:a.organizationId}}, {idempotencyKey:ticket+':account'})).id;
        if(!p.t.account) claimed=await db.transaction(async save=>{
          await recheck(save);
          await save.update(integrationConnections).set({status:'connected',externalAccountId:account,connectedAt:new Date(),disconnectedAt:null,lastError:null,updatedAt:new Date()}).where(and(eq(integrationConnections.organizationId,a.organizationId),eq(integrationConnections.provider,'stripe')));
          return target(a,save);
        });
        const link=await stripe.accountLinks.create({account,type:'account_onboarding',return_url:p.t.origin+'/settings/integrations?stripe_connected=true',refresh_url:p.t.origin+'/settings/integrations?stripe_refresh=true'}, {idempotencyKey:ticket+':link'});
        const sealed=encryptAiSecret(link.url).encrypted;
        await db.transaction(async save=>{
          await recheck(save);
          const current=await target(a,save);
          await save.insert(auditLogs).values({organizationId:a.organizationId,userId:a.userId,actionType:'stripe.connect.started',entityType:'organization',entityId:a.organizationId,description:'Stripe Connect onboarding started',newValues:{mode:p.t.mode,action:p.action}});
          await save.execute(sql`update product_planning_provider_submissions set state='succeeded',finished_at=now(),result=${JSON.stringify({sealed,generation:current.generation,origin:p.t.origin,expiresAt:link.expires_at})}::jsonb where id=${ticket} and state='claimed'`);
        },{isolationLevel:'serializable'});
      } catch {
        await db.execute(sql`update product_planning_provider_submissions set state='uncertain',finished_at=now() where id=${ticket} and state='claimed'`);
      }
    });
    return {submissionId:ticket};
  },
  authorizeReceipt:async(a,_input,tx)=>{if(!await available(a,tx))throw new StaffOperationError(403,'Current staff authority required.');},
});

/** Browser-only response; registry receipts contain only a submission ID. */
export async function connectBrowserHandoff(a:StaffOperationActor,ticket:string) {
  return db.transaction(async tx=>{
    if(!await available(a,tx))throw new StaffOperationError(403,'Current staff authority required.');
    const t=await target(a,tx);
    const {rows:[row]}=await tx.execute(sql`select result from product_planning_provider_submissions where organization_id=${a.organizationId} and actor_user_id=${a.userId} and operation=${id} and id=${ticket} and state='succeeded'`);
    const r=row?.result as {generation:string;origin:string;sealed:string;expiresAt:number}|undefined;
    if(!t.account || !r || r.generation!==t.generation || r.origin!==t.origin || r.expiresAt*1000<=Date.now())throw unavailable();
    return {mode:t.mode,stripeAccountId:t.account,onboardingUrl:decryptAiSecret(r.sealed)};
  });
}
