import {randomUUID} from 'node:crypto';
import {sql} from 'drizzle-orm';
import {z} from 'zod';
import {db} from '../db';
import {attendedPaymentDecision,defineStaffProtected,defineStaffRead,StaffOperationError,type StaffOperationActor,type StaffOperationRegistry,type StaffOperationTransaction} from './index';
import {hasCurrentStaffMembership} from './currentStaffMembership';
import {merchantAttestation,merchantCurrencySettings} from '../services/payments/epsMerchantCurrency';
import {fingerprint} from './readEvidence';

export const currencyEvidencePath='/api/payment-settings/eps-merchant-currency';
export const currencyEvidenceRead='payments.merchantCurrencyReadiness',currencyEvidenceApply='payments.applyMerchantCurrencyEvidence';
const staged='eps.attendedMerchantVerification';
const available=async(a:StaffOperationActor,tx?:StaffOperationTransaction)=>['owner','admin'].includes(a.organizationRole??'')&&await hasCurrentStaffMembership(a,tx);
const handle=z.object({attestationId:z.string().uuid()}).strict();

// Only the attended HTTP form can mint this handle. No operation accepts a model's assertion that it verified a merchant.
async function stageMerchantEvidence(a:StaffOperationActor,raw:unknown){
  const data=merchantAttestation.parse(raw),attestationId=randomUUID();return db.transaction(async tx=>{
    const settings=await merchantCurrencySettings(a,undefined,tx);if(settings[data.mode]?.snapshot!==data.snapshot)throw new StaffOperationError(409,'Merchant changed. Reload the panel.');
    const {rows:[prior]}=await tx.execute(sql`select id from product_planning_provider_submissions where organization_id=${a.organizationId} and actor_user_id=${a.userId} and operation=${staged} and state='queued' and created_at>now()-interval '15 minutes' and input=${JSON.stringify(data)}::jsonb limit 1`);
    if(prior)return {attestationId:prior.id};
    await tx.execute(sql`insert into product_planning_provider_submissions(id,organization_id,actor_user_id,actor_role,operation,revision,input,provider_request) values(${attestationId},${a.organizationId},${a.userId},${a.organizationRole},${staged},${attestationId},${JSON.stringify(data)}::jsonb,'{}'::jsonb)`);
    return {attestationId};});
}
export const merchantCapture=attendedPaymentDecision('/api/payment-settings/eps-merchant-currency/stage',merchantAttestation,async(a,data,_req,res)=>res.json(await stageMerchantEvidence(a,data)));
async function load(a:StaffOperationActor,id:string,tx?:StaffOperationTransaction){
  const {rows:[row]}=await(tx??db).execute(sql`select input from product_planning_provider_submissions where id=${id} and organization_id=${a.organizationId} and actor_user_id=${a.userId} and operation=${staged} and state='queued' and created_at>now()-interval '15 minutes' ${tx?sql`for update`:sql``}`);
  if(!row)throw new StaffOperationError(404,'Open the native EPS settings panel and stage your verification.');
  const data=merchantAttestation.parse(row.input);const settings=await merchantCurrencySettings(a,undefined,tx);if(settings[data.mode]?.snapshot!==data.snapshot)throw new StaffOperationError(409,'Review the current merchant again.');return data;
}
export function registerMerchantEvidence(ops:StaffOperationRegistry){
  ops.register(defineStaffRead({id:'payments.merchantCurrencyCapture',description:'Open Hosted merchant currency in Settings > Integrations, verify the source in person and choose Stage for review. Return here for your unexpired handles; apply separately.',
    transports:[merchantCapture,{method:'GET',path:currencyEvidencePath+'/capture'}],input:z.object({mode:z.enum(['test','live'])}).strict(),available,authorize:()=>{},
    async read(a,{mode}){const target=(await merchantCurrencySettings(a))[mode];if(!target)throw new StaffOperationError(409,'Save a merchant for this environment first.');
      const {rows}=await db.execute(sql`select id from product_planning_provider_submissions where organization_id=${a.organizationId} and actor_user_id=${a.userId} and operation=${staged} and state='queued' and created_at>now()-interval '15 minutes' and input->>'mode'=${mode} and input->>'snapshot'=${target.snapshot} order by created_at desc limit 20`);
      return {browserPath:'/settings/integrations#eps-merchant-currency',mode,attestations:rows.map(row=>({attestationId:row.id})),nextOperation:currencyEvidenceApply};}}));
  ops.register(defineStaffRead({id:currencyEvidenceRead,description:'Inspect verified EPS merchant currencies and tenant cutover readiness. No processor calls.',transports:[{method:'GET',path:currencyEvidencePath}],input:z.object({}).strict(),available,authorize:()=>{},read:a=>merchantCurrencySettings(a)}));
  ops.register(defineStaffProtected({id:currencyEvidenceApply,version:'1',description:'Apply an owner/admin verification already staged in Settings > Integrations > EPS. Cannot generate or infer processor evidence.',transports:[{method:'POST',path:currencyEvidencePath}],input:handle,available,authorize:()=>{},effects:['Version the currency evidence for the exact saved merchant and mode. Does not charge or contact EPS.'],
    async preview(a,i,tx){const d=await load(a,i.attestationId,tx);return {revision:fingerprint([a.organizationId,a.userId,i,d]),summary:'Apply attended merchant currency verification',details:{organizationId:a.organizationId,mode:d.mode,currency:d.currency,source:d.source,merchantSnapshot:d.snapshot}};},
    async execute(a,i,tx){const d=await load(a,i.attestationId,tx);const result=await merchantCurrencySettings(a,d,tx);await tx.execute(sql`update product_planning_provider_submissions set state='succeeded',finished_at=now() where id=${i.attestationId} and operation=${staged} and organization_id=${a.organizationId} and actor_user_id=${a.userId}`);return result;}}));
}
