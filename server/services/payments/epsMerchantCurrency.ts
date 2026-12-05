import {createHash} from 'node:crypto';
import {eq,sql} from 'drizzle-orm';
import {z} from 'zod';
import {organizationPaymentSettings} from '@shared/schema';
import {db} from '../../db';
import {StaffOperationError,type StaffOperationActor,type StaffOperationTransaction} from '../../operations';
import {hasCurrentStaffMembership} from '../../operations/currentStaffMembership';

const digest=(account:string)=>createHash('sha256').update(account.trim()).digest('hex');
type Mode='test'|'live';
export const merchantAttestation=z.object({mode:z.enum(['test','live']),snapshot:z.string().length(64),currency:z.string().regex(/^[A-Z]{3}$/),source:z.enum(['merchant_portal','processor_statement','processor_confirmation']),confirmed:z.literal(true)}).strict();
async function latest(org:string,account:string,mode:string,tx?:StaffOperationTransaction){
  const {rows:[row]}=await(tx??db).execute(sql`select currency,revision,source,verified_at from eps_merchant_currency_evidence where organization_id=${org} and mode=${mode} and merchant_fingerprint=${digest(account)} order by revision desc limit 1`);return row;
}
export async function verifiedHostedMerchantCurrency(org:string,account:string,mode:string,tx?:StaffOperationTransaction){
  const row=await latest(org,account,mode,tx);return row?{currency:String(row.currency),revision:Number(row.revision)}:null;
}
export async function merchantCurrencySettings(actor:StaffOperationActor,change?:z.infer<typeof merchantAttestation>,outer?:StaffOperationTransaction){
  const work=async(tx:StaffOperationTransaction)=>{
    if(!['admin','owner'].includes(actor.organizationRole??'')||!await hasCurrentStaffMembership(actor,tx))throw new StaffOperationError(403,'Active organization administrator required.');
    const [settings]=await tx.select({test:organizationPaymentSettings.epsTestAccountNumber,live:organizationPaymentSettings.epsLiveAccountNumber}).from(organizationPaymentSettings).where(eq(organizationPaymentSettings.organizationId,actor.organizationId)).limit(1).for('update');
    async function state(mode:Mode){const account=settings?.[mode]?.trim();if(!account)return null;
      const row=await latest(actor.organizationId,account,mode,tx),revision=Number(row?.revision??0);
      return {mode,merchantEnding:account.slice(-4),revision,currency:row?.currency??null,source:row?.source??null,verifiedAt:row?.verified_at??null,snapshot:digest(JSON.stringify([actor.organizationId,mode,digest(account),revision]))};}
    if(change){const target=await state(change.mode);if(!target||target.snapshot!==change.snapshot)throw new StaffOperationError(409,'Saved merchant or verification changed. Reload and verify the merchant again.');
      // Hosted EPS sends fixed two-decimal amounts. Reject ISO currencies with other minor units.
      const supported=(Intl as unknown as {supportedValuesOf:(key:string)=>string[]}).supportedValuesOf('currency');
      if(!supported.includes(change.currency)||new Intl.NumberFormat('en',{style:'currency',currency:change.currency}).resolvedOptions().maximumFractionDigits!==2)throw new StaffOperationError(400,'A supported two-decimal ISO currency is required.');
      await tx.execute(sql`insert into eps_merchant_currency_evidence(organization_id,mode,merchant_fingerprint,revision,currency,source,verified_by) values (${actor.organizationId},${change.mode},${digest(settings[change.mode]!)},${target.revision+1},${change.currency},${change.source},${actor.userId})`);
    }
    const test=await state('test'),live=await state('live');
    const {rows:[{legacy}]}=await tx.execute(sql`select count(*) as legacy from payments where organization_id=${actor.organizationId} and provider='eps' and eps_mode='hosted_cnp' and status='pending' and metadata->>'currencyEvidenceVersion' is distinct from '1'`);
    const missing=[test,live].filter(m=>m&&!m.currency).length;
    return {test,live,preflight:{missingMappings:missing,pendingLegacy:Number(legacy),ready:missing===0&&Number(legacy)===0}};
  };return outer?work(outer):db.transaction(work);
}
