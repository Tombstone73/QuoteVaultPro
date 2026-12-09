import type { Express, Request, Response } from 'express';
import { and,eq } from 'drizzle-orm';
import { payments } from '@shared/schema';
import { db } from '../db';
import { staffActorFromRequest, StaffOperationError } from '../operations';
import { executeNativeQuickBooks } from '../operations/quickbooks';
import { getInvoiceWithRelations } from '../invoicesService';
import { RecordSyncError, type RecordAction } from '../services/quickbooksRecordSync';

export function registerQuickBooksRecordRoutes(app:Express,{isAuthenticated,tenantContext}:{isAuthenticated:any;tenantContext:any}){
  const handle=(name:RecordAction)=>async(req:Request,res:Response)=>{
    try{
      const a=staffActorFromRequest(req),id=String(req.params.id);
      const receipt=await executeNativeQuickBooks(app,req,name,{id});
      if(receipt.state==='staged'||receipt.state==='claimed')return res.status(202).json({success:true,data:receipt});
      if(receipt.state!=='completed' && name!=='invoice_retry')return res.status(502).json({success:false,error:'QuickBooks sync not confirmed',code:name==='payment_sync'?'QB_PAYMENT_SYNC_FAILED':'QB_INVOICE_SYNC_FAILED'});
      if(name==='payment_sync'){
        const [p]=await db.select({qbPaymentId:payments.externalAccountingId}).from(payments).where(and(eq(payments.id,id),eq(payments.organizationId,a.organizationId))).limit(1);
        return res.json({success:true,data:p,...(receipt.result?.outcome==='already_synced'&&{message:'Payment already synced'})});
      }
      return res.json({success:true,data:await getInvoiceWithRelations(id,a.organizationId)});
    }catch(e){return res.status(e instanceof StaffOperationError?e.status:500).json({success:false,error:e instanceof StaffOperationError?e.message:'QuickBooks operation failed',...(e instanceof RecordSyncError && e.code && {code:e.code})});}
  };
  app.post('/api/invoices/:id/retry-qb-sync',isAuthenticated,tenantContext,handle('invoice_retry'));
  app.post('/api/invoices/:id/qb/queue',isAuthenticated,tenantContext,handle('invoice_queue'));
  app.post('/api/invoices/:id/qb/sync',isAuthenticated,tenantContext,handle('invoice_sync'));
  app.post('/api/payments/:id/qb/sync',isAuthenticated,tenantContext,handle('payment_sync'));
}
