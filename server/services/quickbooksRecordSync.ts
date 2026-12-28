import { and, eq, isNull, sql } from 'drizzle-orm';
import { auditLogs, invoices, payments } from '@shared/schema';
import { db } from '../db';
import { StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from '../operations';
import { getInvoiceQuickBooksApprovalEligibility, isInvoiceApprovedForAccounting } from '../lib/invoiceAccountingApproval';
import * as qb from '../quickbooksService';
import { withOperationalEventScope } from './operationalDependencyEvents';
import { stageInvoiceTimestampChange } from './invoiceOperationalDependencies';
import { previousGroupedPaymentError, readQuickBooksTenderBlockingReason } from './quickBooksTenderEligibility';

type Actor = StaffOperationActor;
type Store = StaffOperationTransaction | typeof db;
export type RecordAction = 'invoice_queue' | 'invoice_sync' | 'invoice_retry' | 'payment_sync';
export class RecordSyncError extends StaffOperationError {
  constructor(status:number,message:string,readonly code?:string){super(status,message);}
}
const invoiceScope=(org:string,id:string)=>and(eq(invoices.organizationId,org),eq(invoices.id,id));
const paymentScope=(org:string,id:string)=>and(eq(payments.organizationId,org),eq(payments.id,id));

export async function recordTarget(a:Actor,id:string,action:RecordAction,store:Store=db) {
  const [payment]=action==='payment_sync'?await store.select().from(payments).where(paymentScope(a.organizationId,id)).limit(1):[];
  if(action==='payment_sync' && !payment)throw new RecordSyncError(404,'Payment not found');
  if(payment && !payment.invoiceId)throw new RecordSyncError(400,'Payment is missing invoiceId','PAYMENT_MISSING_INVOICE');
  const [invoice]=await store.select().from(invoices).where(invoiceScope(a.organizationId,payment?.invoiceId??id)).limit(1);
  if(!invoice)throw new RecordSyncError(404,'Invoice not found');
  if(payment){
    if (payment.customerPaymentBatchId) {
      const reason = await readQuickBooksTenderBlockingReason(a.organizationId, payment.id, store);
      if (reason) throw new RecordSyncError(409, reason, 'QB_TENDER_REVIEW_REQUIRED');
      return { invoice, payment };
    }
    const managed = payment.metadata?.quickBooksImportedReceivable === true || payment.metadata?.quickBooksReceivableTender === true;
    if(!managed && !isInvoiceApprovedForAccounting(invoice))throw new RecordSyncError(409,'Approve the invoice for accounting before syncing its payment.','INVOICE_ACCOUNTING_APPROVAL_REQUIRED');
    if(payment.status!=='succeeded')throw new RecordSyncError(400,'Only succeeded payments can be synced to QuickBooks');
    if(!payment.externalAccountingId && payment.syncStatus!=='synced' && !invoice.qbInvoiceId)throw new RecordSyncError(409,'Invoice must be synced to QuickBooks before syncing payments','QB_INVOICE_NOT_SYNCED');
  }else{
    const approval=getInvoiceQuickBooksApprovalEligibility(invoice);
    if(!approval.eligible)throw new RecordSyncError(409,approval.reason??'Approve invoice for accounting before syncing.',approval.code);
    if(action==='invoice_queue' && invoice.status==='void')throw new RecordSyncError(400,'Void invoices cannot be queued for QuickBooks');
  }
  return {invoice,payment};
}

async function audit(store:Store,a:Actor,id:string,actionType:string,entityType:string,entityName:string,description:string){
  await store.insert(auditLogs).values({organizationId:a.organizationId,userId:a.userId,userName:a.email??a.userId,actionType,entityType,entityId:id,entityName,description});
}

export async function runRecordAction(a:Actor,id:string,action:RecordAction,store:Store=db){
  const {invoice,payment}=await recordTarget(a,id,action,store);
  if(payment){
    const where=paymentScope(a.organizationId,id);
    if(!payment.customerPaymentBatchId && (payment.externalAccountingId||payment.syncStatus==='synced')){
      if(payment.syncStatus!=='synced')await store.update(payments).set({syncStatus:'synced',syncError:null,syncedAt:payment.syncedAt??new Date(),updatedAt:new Date()}).where(where);
      return {outcome:'already_synced'};
    }
    try {
      const r=await qb.syncSinglePaymentToQuickBooksForOrganization(a.organizationId,id);
      await store.update(payments).set({externalAccountingId:r.qbPaymentId,syncStatus:'synced',syncError:null,syncedAt:new Date(),updatedAt:new Date()}).where(where);
    }catch(error){
      const reason = error instanceof Error ? error.message : 'QuickBooks payment sync failed';
      if ((error as { code?: string })?.code === 'QB_TENDER_BUSY') throw new RecordSyncError(409, reason, 'QB_TENDER_BUSY');
      await store.update(payments).set({syncStatus:'failed',syncError:reason,updatedAt:new Date(),
        ...(payment.customerPaymentBatchId ? { metadata: sql`case when ${payments.syncError} = ${previousGroupedPaymentError}
          then ${payments.metadata} || '{"quickBooksTenderSyncChecked":true}'::jsonb else ${payments.metadata} end` } : {}),
      }).where(and(where, isNull(payments.externalAccountingId)));
      await audit(store,a,id,'quickbooks.payment.sync.failed','payment',id,'QuickBooks payment sync failed (manual)');
      throw new RecordSyncError(502,reason,'QB_PAYMENT_SYNC_FAILED');
    }
    await audit(store,a,id,'quickbooks.payment.sync.succeeded','payment',id,'QuickBooks payment sync succeeded (manual)');
    return {outcome:'synced'};
  }
  const update=(fields:Partial<typeof invoices.$inferInsert>,version:number|null)=>withOperationalEventScope(async()=>{
    const rows=await store.update(invoices).set({...fields,updatedAt:new Date()}).where(and(invoiceScope(a.organizationId,id),eq(invoices.invoiceVersion,version??1))).returning({id:invoices.id});
    if(!rows.length)throw new RecordSyncError(409,'Invoice changed since review');
    stageInvoiceTimestampChange({organizationId:a.organizationId,invoiceId:id,status:invoice.status,isHistorical:invoice.isHistorical,origin:'staff'});
  },{origin:'staff'});
  if(action==='invoice_queue'){
    await update({qbSyncStatus:'pending',qbLastError:null},invoice.invoiceVersion);
    await audit(store,a,id,'invoice_qb_sync_queued','invoice',String(invoice.invoiceNumber),'Invoice queued for QuickBooks sync');
    return {outcome:'queued'};
  }
  await update({qbSyncStatus:'pending'},invoice.invoiceVersion);
  try{
    const r=await qb.syncSingleInvoiceToQuickBooksForOrganization(a.organizationId,id);
    await update({qbInvoiceId:r.qbInvoiceId,externalAccountingId:r.qbInvoiceId,qbSyncStatus:'synced',qbLastError:null,syncStatus:'synced',syncError:null,syncedAt:new Date(),lastQbSyncedVersion:r.invoiceVersion},r.invoiceVersion);
  }catch{
    await update({qbSyncStatus:'failed',qbLastError:'QuickBooks invoice sync failed',syncStatus:'error',syncError:'QuickBooks invoice sync failed'},invoice.invoiceVersion);
    await audit(store,a,id,'invoice_qb_sync_failed','invoice',String(invoice.invoiceNumber),'QuickBooks invoice sync failed');
    throw new RecordSyncError(502,'QuickBooks invoice sync failed','QB_INVOICE_SYNC_FAILED');
  }
  await audit(store,a,id,action==='invoice_retry'?'invoice_qb_sync_retried':'invoice_qb_sync_manual','invoice',String(invoice.invoiceNumber),'QuickBooks invoice sync succeeded');
  return {outcome:'synced'};
}
