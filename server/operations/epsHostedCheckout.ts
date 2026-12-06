import {attendedPaymentDecision} from './index';
import {PaymentProviderError} from '../services/payments/paymentProvider.service';
const amountInvoiceSchema = z.object({
  invoiceId: z.string().trim().min(1),
  amountCents: z.coerce.number().int().positive(),
  idempotencyKey: z.string().trim().optional().nullable(),
});

const hostedSessionSchema = amountInvoiceSchema.extend({
  review:z.object({customerId:z.string().nullable(),contactId:z.string().nullable(),currency:z.string().regex(/^[A-Z]{3}$/)}),resumePaymentId:z.string().uuid().optional(),
  idempotencyKey: z.string().trim().max(160).optional().nullable(),
});

export const recordHostedResultSchema = z.object({
  paymentId: z.string().trim().min(1),
  epsTransactionId: z.string().trim().max(160).optional().nullable(),
  authCode: z.string().trim().max(100).optional().nullable(),
  tokenLast4: z.string().trim().regex(/^\d{4}$/, "EPS card last four digits must contain exactly four digits.").optional().nullable(),
  approvedAmountCents: z.coerce.number().int().min(0),
  responseCode: z.string().trim().max(100).optional().nullable(),
  responseMessage: z.string().trim().max(500).optional().nullable(),
  internalNote: z.string().trim().max(2000).optional().nullable(),
  result: z.enum(["approved", "failed", "canceled"]),
  amountOverride: z.boolean().optional(),
}).superRefine((value, context) => {
  if (value.result !== "approved") return;
  if (!value.epsTransactionId) context.addIssue({ code: z.ZodIssueCode.custom, path: ["epsTransactionId"], message: "EPS transaction id is required for an approved hosted payment." });
  if (!value.authCode) context.addIssue({ code: z.ZodIssueCode.custom, path: ["authCode"], message: "EPS auth code is required for an approved hosted payment." });
  if (!value.tokenLast4) context.addIssue({ code: z.ZodIssueCode.custom, path: ["tokenLast4"], message: "EPS card last four digits are required for an approved hosted payment." });
});


import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { invoices,payments,users } from '@shared/schema';
import { db } from '../db';
import { defineStaffProtected,defineStaffRead,StaffOperationError,type StaffOperationActor,type StaffOperationRegistry,type StaffOperationTransaction } from './index';
import { hasCurrentStaffMembership } from './currentStaffMembership';
import { fingerprint } from './readEvidence';
import { registerDurableProviderSubmission } from '../services/productPlanningProviderSubmissions';
import { encryptAiSecret,decryptAiSecret } from '../services/ai/aiSecretsEncryption';
import { createHostedSession,prepareEpsCheckout,recordHostedResult,type RecordHostedResultInput } from '../services/payments/paymentProvider.service';

const base='/api/payments/eps/';
export const epsBrowserStart=attendedPaymentDecision('/api/payments/eps/hosted-session',hostedSessionSchema,async(actor,body,req:any,res)=>{
    const organizationId = actor.organizationId;
    if (!organizationId) return res.status(500).json({ success: false, error: "Missing organization context" });
    try {
      const data = await createHostedSession({ ...body, organizationId, actor: {userId:actor.userId,userName:[req.user?.firstName,req.user?.lastName].filter(Boolean).join(' ')||req.user?.email||null} });
      return res.json({ success: true, data });
    } catch (error: any) {
      return res.status(error instanceof PaymentProviderError?error.statusCode:500).json({success:false,code:error instanceof PaymentProviderError?error.code:'PAYMENT_ERROR',error:error instanceof Error?error.message:'Payment request failed'});
    }
  });
export const epsBrowserResult=attendedPaymentDecision('/api/payments/eps/record-hosted-result',recordHostedResultSchema,async(actor,body,req:any,res)=>{
    const organizationId = actor.organizationId;
    if (!organizationId) return res.status(500).json({ success: false, error: "Missing organization context" });
    try {
      const data = await recordHostedResult({ ...body, organizationId, actor: {userId:actor.userId,userName:[req.user?.firstName,req.user?.lastName].filter(Boolean).join(' ')||req.user?.email||null} });
      return res.json({ success: true, data });
    } catch (error: any) {
      return res.status(error instanceof PaymentProviderError?error.statusCode:500).json({success:false,code:error instanceof PaymentProviderError?error.code:'PAYMENT_ERROR',error:error instanceof Error?error.message:'Payment request failed'});
    }
  });
const post=(path:string)=>[{method:'POST' as const,path:base+path},...(path==='start-reviewed'?[epsBrowserStart]:path==='apply-attestation'?[epsBrowserResult]:[])];
const id=z.string().uuid(), amount=z.number().int().positive().max(2147483647);
const invoice=z.object({invoiceId:id,amountCents:amount}).strict();
const reference=z.object({attestationId:id}).strict();
const start='payments.startHostedEps', apply='payments.applyHostedAttestation', staged='eps.browserAttestation';

export function hasPaymentRecordPermission(user:any):boolean {
  const role=String(user?.role||user?.orgRole||'').trim().toLowerCase();
  if(['owner','admin','manager','staff','employee'].includes(role))return true;
  if(Array.isArray(user?.permissions)&&user.permissions.some((p:unknown)=>['payments.record','payments:record','payment:record'].includes(String(p).toLowerCase())))return true;
  return (user?.paymentPermissions||user?.payments)?.record===true;
}
async function mayAttest(a:StaffOperationActor,tx?:StaffOperationTransaction){
  if(!await hasCurrentStaffMembership(a,tx))return false;
  const [u]=await(tx??db).select().from(users).where(eq(users.id,a.userId)).limit(1);
  return hasPaymentRecordPermission(u);
}
async function pending(a:StaffOperationActor,paymentId:string,tx?:StaffOperationTransaction){
  const q=(tx??db).select({paymentId:payments.id,invoiceId:invoices.id,customerId:invoices.customerId,contactId:invoices.contactId,
    amountCents:payments.amountCents,currency:payments.currency}).from(payments).innerJoin(invoices,and(eq(invoices.id,payments.invoiceId),eq(invoices.organizationId,payments.organizationId)))
    .where(and(eq(payments.id,paymentId),eq(payments.organizationId,a.organizationId),eq(payments.provider,'eps'),eq(payments.epsMode,'hosted_cnp'),eq(payments.status,'pending'))).limit(1);
  const [row]=await(tx?q.for('update'):q);
  if(!row||(!row.customerId&&!row.contactId))throw new StaffOperationError(409,'Pending hosted payment and payer required.');
  return row;
}
// Raw evidence is received only by the authenticated native browser route. Never store it in an operation input, review, result or receipt.
async function stageHostedAttestation(a:StaffOperationActor,evidence:Omit<RecordHostedResultInput,'actor'|'organizationId'>,tx:StaffOperationTransaction){
  if(!await mayAttest(a,tx))throw new StaffOperationError(403,'Current payment recording permission required.');
  const target=await pending(a,evidence.paymentId,tx),attestationId=randomUUID();
  if(evidence.result==='approved' && (evidence.approvedAmountCents<=0 || (target.amountCents!==evidence.approvedAmountCents&&!evidence.amountOverride)))throw new StaffOperationError(409,'Review the approved amount and override.');
  const details={organizationId:a.organizationId,...target,result:evidence.result,approvedAmountCents:evidence.approvedAmountCents,amountOverride:!!evidence.amountOverride};
  const {rows}=await tx.execute(sql`select id,provider_request from product_planning_provider_submissions where organization_id=${a.organizationId} and actor_user_id=${a.userId} and operation=${staged} and state='queued' and created_at>now()-interval '15 minutes' and input=${JSON.stringify(details)}::jsonb`);
  for(const row of rows)if(fingerprint(JSON.parse(decryptAiSecret((row.provider_request as {encrypted:string}).encrypted)))===fingerprint(evidence))return {attestationId:row.id,...details};
  const sealed=encryptAiSecret(JSON.stringify(evidence));
  await tx.execute(sql`insert into product_planning_provider_submissions(id,organization_id,actor_user_id,actor_role,operation,revision,input,provider_request) values (${attestationId},${a.organizationId},${a.userId},${a.organizationRole},${staged},${attestationId},${JSON.stringify(details)}::jsonb,${JSON.stringify(sealed)}::jsonb)`);
  return {attestationId,...details};
}
export const hostedCapture=attendedPaymentDecision('/api/payments/eps/stage-attestation',recordHostedResultSchema,async(a,body,_req,res)=>{
  try{return res.json({success:true,data:await db.transaction(tx=>stageHostedAttestation(a,body,tx))});}
  catch(e){if(e instanceof StaffOperationError)throw e;return res.status(409).json({success:false,error:'Could not stage the pending payment evidence.'});}
});
async function load(a:StaffOperationActor,attestationId:string,tx?:StaffOperationTransaction){
  const {rows:[r]}=await(tx??db).execute(sql`select input,provider_request from product_planning_provider_submissions where id=${attestationId} and organization_id=${a.organizationId} and actor_user_id=${a.userId} and operation=${staged} and state='queued' and created_at>now()-interval '15 minutes' ${tx?sql`for update`:sql``}`);
  if(!r)throw new StaffOperationError(404,'Current browser attestation not found.');
  const data=r.input as Awaited<ReturnType<typeof pending>>&{organizationId:string;result:string;approvedAmountCents:number;amountOverride:boolean};
  const target=await pending(a,data.paymentId,tx);
  for(const k of Object.keys(target) as (keyof typeof target)[])if(target[k]!==data[k])throw new StaffOperationError(409,'Payment or payer changed. Stage a fresh attestation.');
  return {details:data,sealed:(r.provider_request as {encrypted:string}).encrypted};
}
export function registerEpsOperations(ops:StaffOperationRegistry){
  ops.register(defineStaffRead({id:'payments.hostedResultCapture',description:'Open the invoice, select Record EPS Result for this pending payment and stage evidence in the authenticated browser. Refresh to retrieve your handle, then review apply separately.',
    transports:[hostedCapture,{method:'GET',path:base+'result-capture'}],input:z.object({paymentId:id}).strict(),available:mayAttest,authorize:()=>{},
    async read(a,{paymentId}){const target=await pending(a,paymentId);
      const {rows}=await db.execute(sql`select id from product_planning_provider_submissions where organization_id=${a.organizationId} and actor_user_id=${a.userId} and operation=${staged} and state='queued' and created_at>now()-interval '15 minutes' and input @> ${JSON.stringify(target)}::jsonb order by created_at desc limit 20`);
      return {browserPath:`/invoices/${target.invoiceId}`,paymentId,attestations:rows.map(row=>({attestationId:row.id})),nextOperation:apply};}}));
  ops.register(defineStaffRead({id:'payments.prepareHostedEps',description:'Review EPS hosted checkout eligibility, internal payer, amount and remaining balance; no processor request.',transports:post('prepare'),input:invoice,available:hasCurrentStaffMembership,authorize:()=>{},
    async read(a,i){const {settingsRevision,...review}=await prepareEpsCheckout(a.organizationId,i.invoiceId,i.amountCents);return {organizationId:a.organizationId,...i,...review};}}));
  const reviewed=invoice.extend({requestId:id,customerId:id.nullable(),contactId:id.nullable(),currency:z.string().regex(/^[A-Z]{3}$/),remainingCents:amount});
  registerDurableProviderSubmission(ops,{requireBoundGo:true,settledReceipt:true,id:start,description:'Create an EPS hosted session after GO; enter card details only on the attended page.',transports:post('start-reviewed'),input:reviewed,available:hasCurrentStaffMembership,
    effects:['After commit, create or reuse a pending hosted payment. Open the invoice in the authenticated browser to continue. Do not create another session if delivery is uncertain.'],
    async prepare(a,i,tx){const expected=await prepareEpsCheckout(a.organizationId,i.invoiceId,i.amountCents,tx);
      if(i.customerId!==expected.customerId||i.contactId!==expected.contactId||i.currency!==expected.currency||i.remainingCents!==expected.remainingCents)throw new StaffOperationError(409,'EPS payer or balance changed.');
      return {revision:fingerprint([a.organizationId,a.userId,i,expected]),request:{provider:'eps',model:null,mode:'hosted_cnp',promptVersion:'1',enabled:true},finish:async()=>{
        const r=await createHostedSession({organizationId:a.organizationId,invoiceId:i.invoiceId,amountCents:i.amountCents,actor:{userId:a.userId},expected,idempotencyKey:i.requestId});
        const paymentId=id.parse(r.payment?.id);return async()=>({paymentId,invoiceId:i.invoiceId});
      }};
    }});
  ops.register(defineStaffRead({id:'payments.hostedEpsStatus',description:'Inspect your reviewed EPS session request by request ID. Does not release the hosted URL or PTK.',transports:post('request-status'),input:z.object({requestId:id}).strict(),available:hasCurrentStaffMembership,authorize:()=>{},
    async read(a,i){const {rows}=await db.execute(sql`select state,result from product_planning_provider_submissions where organization_id=${a.organizationId} and actor_user_id=${a.userId} and operation=${start} and input->>'requestId'=${i.requestId} order by created_at desc limit 10`);return rows.map(r=>({state:r.state,paymentId:(r.result as {paymentId?:string}|null)?.paymentId??null}));}}));
  ops.register(defineStaffRead({id:'payments.hostedAttestations',description:'List your pending EPS browser attestations for an invoice. Stage evidence in Record EPS Result, never in chat.',transports:post('attestations'),input:z.object({invoiceId:id}).strict(),available:mayAttest,authorize:()=>{},
    async read(a,i){const {rows}=await db.execute(sql`select id from product_planning_provider_submissions where organization_id=${a.organizationId} and actor_user_id=${a.userId} and operation=${staged} and state='queued' and input->>'invoiceId'=${i.invoiceId} and created_at>now()-interval '15 minutes' order by created_at desc limit 20`);return rows.map(r=>({attestationId:r.id}));}}));
  ops.register(defineStaffProtected({id:apply,version:'1',description:'Record a previously staged staff attestation from EPS. This updates the local ledger; it is not a processor verification or a new charge.',transports:post('apply-attestation'),input:reference,available:mayAttest,authorize:()=>{},
    effects:['Apply exactly the browser-attested outcome and amount, including any explicitly reviewed override; refresh local invoice balances.'],
    async preview(a,i,tx){const {details,sealed}=await load(a,i.attestationId,tx);return {details,revision:fingerprint([a.organizationId,a.userId,i,details,sealed]),summary:'Record the reviewed EPS hosted result'};},
    async execute(a,i,tx){const {sealed,details}=await load(a,i.attestationId,tx);
      if(a.confirmedReview?.operation!==apply||a.confirmedReview.revision!==fingerprint([a.organizationId,a.userId,i,details,sealed]))throw new StaffOperationError(403,'Confirmed attestation review required.');
      const evidence=JSON.parse(decryptAiSecret(sealed)) as RecordHostedResultInput;
      if(evidence.paymentId!==details.paymentId||evidence.result!==details.result||evidence.approvedAmountCents!==details.approvedAmountCents||!!evidence.amountOverride!==details.amountOverride)throw new StaffOperationError(409,'Attestation changed.');
      const receipt=await recordHostedResult({...evidence,organizationId:a.organizationId,actor:{userId:a.userId}},tx);
      await tx.execute(sql`update product_planning_provider_submissions set state='succeeded',finished_at=now(),provider_request='{}'::jsonb where id=${i.attestationId} and organization_id=${a.organizationId} and actor_user_id=${a.userId} and operation=${staged}`);
      return {paymentId:details.paymentId,invoiceId:details.invoiceId,reconciliationRequired:!!(receipt.payment?.metadata as Record<string,unknown>|null)?.reconciliationRequired};
    }}));
}
