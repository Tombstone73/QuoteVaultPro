import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { randomUUID,createHash } from 'node:crypto';
import { customerAccountCredits, invoices } from '@shared/schema';
import { db } from '../db';
import { issueCustomerCredit,recordCustomerAdvance, creditReversalImpact,applicationReversalImpact,reverseCustomerCredit,reverseCustomerCreditApplication } from '../services/billing/customerAccountCreditOperations';
import { canManageCustomerCommercialConfiguration } from '../services/customerCommercialConfigurationAccess';
import { defineStaffProtected,StaffOperationError,type StaffOperationTransaction,type StaffOperationActor } from './index';
import { getCustomerAccountCreditSummary } from '../services/billing/customerAccountCreditOperations';

const base=z.object({customerId:z.string().min(1),amountCents:z.number().int().positive(),requestKey:z.string().min(1).optional(),notes:z.string().max(5000).optional(),reference:z.string().max(255).optional()}).strict();
const issued=base.extend({reason:z.string().min(1).max(100),sourceInvoiceId:z.string().nullable().optional()}).strict();
const advance=base.extend({receivedMethod:z.string().max(50).optional(),receivedAt:z.string().datetime().optional()}).strict();
const policy={version:'1',available:(a:StaffOperationActor)=>canManageCustomerCommercialConfiguration(a.organizationRole),authorize:()=>{},effects:['Create the customer account-credit lot and audit entry. Accounting review is required; no QuickBooks payment is created.']};

async function fundsPreview(a:StaffOperationActor,i:z.infer<typeof issued>|z.infer<typeof advance>,tx?:StaffOperationTransaction){
  const runner=tx??db;let invoice=null;
  if ('sourceInvoiceId' in i && i.sourceInvoiceId){const q=runner.select({id:invoices.id,number:invoices.invoiceNumber}).from(invoices).where(and(eq(invoices.organizationId,a.organizationId),eq(invoices.customerId,i.customerId),eq(invoices.id,i.sourceInvoiceId)));
    const [r]=await(tx?q.for('update'):q);if(!r)throw new StaffOperationError(404,'Source invoice is unavailable for this customer.');invoice=r;}
  const ledger=await getCustomerAccountCreditSummary({organizationId:a.organizationId,customerId:i.customerId},tx);
  const existing=i.requestKey?ledger.credits.find(c=>c.idempotencyKey===`ui:${i.requestKey}`):undefined;
  if(existing&&(existing.originalAmountCents!==i.amountCents||existing.sourceType!==('reason' in i?'issued_credit':'customer_advance')))throw new StaffOperationError(409,'Request key already identifies another credit.');
  const details={...i,invoice,reusedCreditId:existing?.id??null,beforeAvailableCents:ledger.availableCents,afterAvailableCents:ledger.availableCents+(existing?0:i.amountCents)};
  return {summary:`${'reason' in i?'Issue credit':'Record funds'}: ${(i.amountCents/100).toFixed(2)} USD`,revision:createHash('sha256').update(JSON.stringify([details,ledger.credits.map(c=>[c.id,c.remainingCents])])).digest('hex'),details};
}

// The native adapter supplies its required UI key; confirmed generic writes have the existing one-shot GO receipt.
const issueFunds=(a:StaffOperationActor,i:z.infer<typeof issued>,tx:StaffOperationTransaction)=>issueCustomerCredit({...i,organizationId:a.organizationId,actorUserId:a.userId,idempotencyKey:i.requestKey?`ui:${i.requestKey}`:`review:${randomUUID()}`},tx);
const recordFunds=(a:StaffOperationActor,i:z.infer<typeof advance>,tx:StaffOperationTransaction)=>recordCustomerAdvance({...i,receivedAt:i.receivedAt?new Date(i.receivedAt):undefined,organizationId:a.organizationId,actorUserId:a.userId,idempotencyKey:i.requestKey?`ui:${i.requestKey}`:`review:${randomUUID()}`},tx);
export const issue=defineStaffProtected({...policy,id:'customers.issue_account_credit',description:'Issue customer account credit.',input:issued,transports:[{method:'POST',path:'/api/customers/:customerId/account-credit/issue'}],preview:fundsPreview,execute:issueFunds});
export const record=defineStaffProtected({...policy,id:'customers.record_advance',description:'Record customer funds as an advance.',input:advance,transports:[{method:'POST',path:'/api/customers/:customerId/account-credit/advance'}],preview:fundsPreview,execute:recordFunds});

const reversal=z.object({customerId:z.string().min(1),reason:z.string().trim().min(1).max(5000)}).strict();
function reviewed(summary:string,details:Record<string,unknown>){return {summary,details,revision:createHash('sha256').update(JSON.stringify(details)).digest('hex')};}
export const reverseLot=defineStaffProtected({...policy,id:'customers.reverse_account_credit',description:'Reverse an unapplied credit lot.',input:reversal.extend({creditId:z.string().min(1)}).strict(),
  transports:[{method:'POST',path:'/api/customers/:customerId/account-credit/:creditId/reverse'}],effects:['Reverse the lot and remove its remaining funds from available credit. Record the actor, reason and impact; no invoice or external payment changes.'],
  async preview(a,i,tx){const work=(t:StaffOperationTransaction)=>creditReversalImpact(t,{...i,organizationId:a.organizationId});return reviewed('Reverse customer account credit',await(tx?work(tx):db.transaction(work)));},
  execute:(a,i,tx)=>reverseCustomerCredit({...i,organizationId:a.organizationId,actorUserId:a.userId},tx)});
export const reverseAllocation=defineStaffProtected({...policy,id:'customers.reverse_credit_application',description:'Undo one invoice allocation of customer credit.',input:reversal.extend({applicationId:z.string().min(1)}).strict(),
  transports:[{method:'POST',path:'/api/customers/:customerId/account-credit-applications/:applicationId/reverse'}],effects:['Reverse the allocation, cancel its internal settlement, restore the credit lot and recalculate the invoice. Preserve the batch and other payments; record actor, reason and impact.'],
  async preview(a,i,tx){const work=(t:StaffOperationTransaction)=>applicationReversalImpact(t,{...i,organizationId:a.organizationId});return reviewed('Reverse customer credit invoice allocation',await(tx?work(tx):db.transaction(work)));},
  execute:(a,i,tx)=>reverseCustomerCreditApplication({...i,organizationId:a.organizationId,actorUserId:a.userId},tx)});
