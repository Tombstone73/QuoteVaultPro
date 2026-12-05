import {and,eq,inArray,sql} from 'drizzle-orm';
import {z} from 'zod';
import {invoices} from '@shared/schema';
import {db} from '../db';
import {recoverStripeInvoiceClaims,unresolved} from '../services/stripeInvoicePaymentClaims.service';
import {lockInvoicePaymentContext} from '../services/invoicePaymentSession.service';
import {afterOperationalCommit,withOperationalEventScope} from '../services/operationalDependencyEvents';
import {invoiceBulkGrantsForActor} from '../lib/invoiceBulkActionAuthority';
import {hasCurrentStaffMembership} from './currentStaffMembership';
import {fingerprint} from './readEvidence';
import {attendedPaymentDecision,defineStaffProtected,defineStaffRead,StaffOperationError,type StaffOperationActor as Actor,type StaffOperationTransaction as Tx,type StaffOperationRegistry} from './index';

const op='payments.recoverStripeSelection',root='/api/invoices/customer-payment/stripe/';
const selection=z.object({invoiceIds:z.array(z.string().uuid()).min(1).max(50).refine(ids=>new Set(ids).size===ids.length)}).strict();
const available=async(a:Actor,tx?:Tx)=>await hasCurrentStaffMembership(a,tx)&&(await invoiceBulkGrantsForActor(a.organizationId,a.userId,a.organizationRole)).payment;
const conflict=(msg:string)=>new StaffOperationError(409,msg);
const effects=['Resume only a lost original reservation under its original processor key.','Expire open sessions and cancel only an unsubmitted intent, or record a verified cancellation.','Settle a verified success through the ledger, retaining allocation discrepancies for accounting.','Stop on submitted, ambiguous or changed claims. Earlier completed effects remain recorded. Never create a replacement checkout.'];

async function payer(a:Actor,ids:string[],tx?:Tx){
  if(!await available(a,tx))throw new StaffOperationError(403,'Current payment grant required.');
  const rows=await(tx??db).select({id:invoices.id,customerId:invoices.customerId,currency:invoices.currency}).from(invoices).where(and(eq(invoices.organizationId,a.organizationId),inArray(invoices.id,ids))).orderBy(invoices.id);
  if(rows.length!==ids.length||!rows[0]?.customerId||rows.some(r=>r.customerId!==rows[0].customerId||r.currency!==rows[0].currency))throw conflict('Select invoices for one current payer and currency.');
  return {customerId:rows[0].customerId,currency:rows[0].currency};
}
async function inspect(a:Actor,ids:string[],tx:Tx){
  const invoiceIds=[...ids].sort();await lockInvoicePaymentContext(tx,a.organizationId,invoiceIds);const identity=await payer(a,invoiceIds,tx);
  const rows=await unresolved(tx,a.organizationId,invoiceIds);
  const alloc=z.array(z.object({invoiceId:z.string(),amountCents:z.number().int().positive()})).min(1);
  const claims=[...rows.batches.map(r=>({kind:'batch',id:r.id,payer:r.customerId,currency:r.currency,amountCents:r.amountCents,status:r.status,allocations:alloc.parse(r.providerEvidence.allocations),intent:r.stripePaymentIntentId,account:r.stripeAccountId,key:r.idempotencyKey,held:r.providerEvidence.reconciliationRequired})),
    ...rows.attempts.map(r=>({kind:'attempt',id:r.id,payer:r.metadata?.customerId,currency:r.currency,amountCents:r.amountCents,status:r.status,allocations:[{invoiceId:r.invoiceId,amountCents:r.amountCents}],intent:r.stripePaymentIntentId,account:r.stripeAccountId,key:r.idempotencyKey,held:r.metadata?.reconciliationRequired})),
    ...rows.legacy.map(r=>({kind:'legacy',id:r.id,payer:r.metadata?.customerId,currency:r.currency,amountCents:r.amountCents,status:r.status,allocations:[{invoiceId:r.invoiceId,amountCents:r.amountCents}],intent:r.stripePaymentIntentId,account:r.metadata?.stripeAccountId,key:null,held:r.metadata?.reconciliationRequired}))].sort((l,r)=>l.id.localeCompare(r.id));
  if(claims.length>100)throw conflict('Too many outstanding claims for a single review.');
  for(const c of claims){if(c.held||!c.account||(!c.intent&&!c.key)||c.payer!==identity.customerId||c.currency!==identity.currency||c.allocations.some(x=>!ids.includes(x.invoiceId))||new Set(c.allocations.map(x=>x.invoiceId)).size!==c.allocations.length||c.allocations.reduce((sum,x)=>sum+x.amountCents,0)!==c.amountCents)throw conflict('Claim, payer or allocation requires separate accounting review.');}
  const items=claims.filter(c=>!(c.kind==='legacy'&&c.intent&&claims.some(other=>other.kind==='attempt'&&other.intent===c.intent))).map(c=>{
    const linked=claims.filter(x=>x.id!==c.id&&x.intent&&x.intent===c.intent);if(linked.some(x=>c.kind!=='attempt'||x.kind!=='legacy'||x.account!==c.account||fingerprint(x.allocations)!==fingerprint(c.allocations)))throw conflict('Conflicting processor identities in selected claims.');
    const {intent,key,account,held,payer:_,...details}=c;
    return {...details,linkedPaymentIds:linked.map(x=>x.id),originalReservation:!intent,identity:fingerprint([account,key]),processorIdentity:intent?fingerprint(intent):null};
  });return {organizationId:a.organizationId,...identity,invoiceIds,items};
}
type Snapshot=Awaited<ReturnType<typeof inspect>>;
type Outcome={claimId:string;state:'recovered'|'uncertain'|'not_attempted';effect?:'posted'|'held'|'canceled'};
async function deliver(a:Actor,id:string,s:Snapshot){
  const outcomes:Outcome[]=s.items.map(c=>({claimId:c.id,state:'not_attempted'}));let recovered=0;
  for(let idx=0;idx<s.items.length;idx++){const claim=s.items[idx];let originalIntent:string|null=null;
    const check=async(tx?:Tx)=>{const compare=async(t:Tx)=>{const now=await inspect(a,s.invoiceIds,t);const expected=s.items.slice(idx);
      if(now.customerId!==s.customerId||now.currency!==s.currency||now.items.length!==expected.length||now.items.some((x,j)=>{
        const e=expected[j];return fingerprint(x)!==fingerprint(e)&&!(j===0&&e.originalReservation&&originalIntent&&x.processorIdentity===originalIntent&&fingerprint({...x,processorIdentity:null,originalReservation:true,status:e.status})===fingerprint(e));}))throw conflict('Selection changed since review.');};return tx?compare(tx):db.transaction(compare);};
    try{await check();const r=await recoverStripeInvoiceClaims({organizationId:a.organizationId,invoiceIds:s.invoiceIds,customerId:s.customerId,cancelUnfunded:true,selectionClaim:{kind:claim.kind,id:claim.id,check,linked:intent=>{originalIntent=fingerprint(intent);},outcome:effect=>{outcomes[idx].effect=effect;}}});
      if(r.recovered!==1)throw conflict('Claim changed while recovering.');outcomes[idx].state='recovered';recovered++;
      await db.execute(sql`update product_planning_provider_submissions set result=${JSON.stringify({recovered,outcomes})}::jsonb where id=${id} and state='claimed'`);
    }catch{outcomes[idx].state='uncertain';await db.execute(sql`update product_planning_provider_submissions set state='uncertain',finished_at=now(),result=${JSON.stringify({recovered,outcomes})}::jsonb where id=${id} and state='claimed'`);return;}
  }
  await db.execute(sql`update product_planning_provider_submissions set state='succeeded',finished_at=now(),result=${JSON.stringify({recovered,outcomes})}::jsonb where id=${id} and state='claimed'`);
}
async function submit(a:Actor,ids:string[],tx:Tx,attended=false){
  const s=await inspect(a,ids,tx),revision=fingerprint([op,a.userId,s]);if(!attended&&(a.confirmedReview?.operation!==op||a.confirmedReview.revision!==revision))throw conflict('Review the current exact selection.');
  // Invoice locks serialize overlapping admissions across actors. An ambiguous send is never a reclaimable lease.
  const {rows:[blocked]}=await tx.execute(sql`select id from product_planning_provider_submissions where operation=${op} and organization_id=${a.organizationId} and state in ('claimed','uncertain') and (input->'invoiceIds') ?| array[${sql.join(ids.map(id=>sql`${id}`),sql`, `)}] limit 1`);
  if(blocked)throw conflict('Overlapping selection has an unresolved submission. Inspect its ledger and do not resend.');
  const {rows:[row]}=await tx.execute(sql`insert into product_planning_provider_submissions(organization_id,actor_user_id,actor_role,operation,revision,input,provider_request,state,claimed_at) values(${a.organizationId},${a.userId},${a.organizationRole},${op},${revision},${JSON.stringify(s)}::jsonb,'{}','claimed',now()) on conflict do nothing returning id`);
  if(!row){const {rows:[existing]}=await tx.execute(sql`select id from product_planning_provider_submissions where operation=${op} and revision=${revision} and organization_id=${a.organizationId} and actor_user_id=${a.userId}`);return {submissionId:String(existing.id)};}
  const id=String(row.id);afterOperationalCommit(()=>deliver(a,id,s));return {submissionId:id};
}
async function receipt(a:Actor,id:string){const {rows:[r]}=await db.execute(sql`select state,result,input from product_planning_provider_submissions where id=${id} and organization_id=${a.organizationId} and actor_user_id=${a.userId} and operation=${op}`);if(!r)throw new StaffOperationError(404,'Recovery not found.');const s=r.input as Snapshot;const current=await payer(a,s.invoiceIds);if(current.customerId!==s.customerId||current.currency!==s.currency)throw new StaffOperationError(403,'Selection authority changed.');return {submissionId:id,state:r.state,...(r.result as {recovered?:number;outcomes?:Outcome[]})};}
export const selectionRecoveryBrowser=attendedPaymentDecision(root+'recover',selection,async(a,i,_req,res)=>{const {submissionId}=await withOperationalEventScope(()=>db.transaction(tx=>submit(a,i.invoiceIds,tx,true)),{origin:'staff'});const result=await receipt(a,submissionId);if(result.state!=='succeeded')return res.status(409).json({success:false,error:'Selection recovery incomplete. Inspect recorded outcomes before further action.',data:result});return res.json({success:true,data:result});});
export const selectionRecoveryStatus=defineStaffRead({id:'payments.selectionRecoveryStatus',description:'Inspect your selection recovery results without resending.',input:z.object({submissionId:z.string().uuid()}).strict(),transports:[{method:'POST',path:root+'recovery-status'}],available,authorize:()=>{},read:(a,i)=>receipt(a,i.submissionId)});
export function registerSelectionRecovery(ops:StaffOperationRegistry){ops.register(selectionRecoveryStatus);ops.register(defineStaffProtected({id:op,version:'1',description:'Recover all reviewed outstanding Stripe claims for one exact invoice selection and payer.',input:selection,available,authorize:()=>{},effects,transports:[selectionRecoveryBrowser],
  async preview(a,i,tx){const s=tx?await inspect(a,i.invoiceIds,tx):await db.transaction(t=>inspect(a,i.invoiceIds,t));return {revision:fingerprint([op,a.userId,s]),summary:`Recover ${s.items.length} selected Stripe claims`,details:{organizationId:s.organizationId,customerId:s.customerId,currency:s.currency,invoiceIds:s.invoiceIds,claims:s.items.map(({identity,processorIdentity,...safe})=>safe),effects}};},
  async authorizeReceipt(a,i,tx,details){const p=await payer(a,i.invoiceIds,tx);if(p.customerId!==details.customerId||p.currency!==details.currency)throw new StaffOperationError(403,'Receipt target changed.');},execute:(a,i,tx)=>submit(a,i.invoiceIds,tx)}));}
