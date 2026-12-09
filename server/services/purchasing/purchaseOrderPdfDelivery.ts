import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { purchaseOrders } from '@shared/schema';
import { vendorCheckSchema } from '@shared/vendorCheck';
import { hasAdminOrOwnerOperationalRole } from '@shared/roleAccess';
import { db } from '../../db';
import { defineStaffRead, type StaffOperationActor, type StaffOperationRegistry } from '../../operations';
import { AccountingRepository } from '../../storage/accounting.repo';
import { generateVendorCheckPdf } from '../../lib/vendorCheckPdf';
import { purchaseOrderPdfFilename } from '../../lib/purchaseOrderPdf';

type Pdf = {filename:string;bytes:Buffer};
const native = new WeakMap<object,()=>Promise<Pdf>>();
export function renderNativePurchasePdf(result:unknown) {
  const render=native.get(result as object);
  if (!render) throw new Error('Invalid native PDF delivery.');
  native.delete(result as object);
  return render();
}

export function registerPurchaseOrderPdfDelivery(registry:StaffOperationRegistry) {
  const repo=new AccountingRepository();
  const target=z.object({purchaseOrderId:z.string().min(1)}).strict();
  const poPath=(id:string)=>`/api/purchase-orders/${encodeURIComponent(id)}`;
  registry.register(defineStaffRead({id:'purchase_orders.pdf',description:'Get the authenticated PDF link for a draft or a saved current revision.',
    transports:[{method:'GET',path:'/api/purchase-orders/:id/pdf'}],input:target,available:()=>true,authorize:()=>{},read:async(a,i)=>{
      const source=await repo.getCurrentPurchaseOrderPdfSource(a.organizationId,i.purchaseOrderId);
      const result={href:poPath(i.purchaseOrderId)+'/pdf?download=1',contentType:'application/pdf'};
      native.set(result,async()=>({filename:purchaseOrderPdfFilename(source.poNumber,source.revision),bytes:(await repo.renderCurrentPurchaseOrderPdf(a.organizationId,source)).pdfBytes}));
      return result;
    }}));

  // Short-lived previews, not a persistent check register. Only relative PH routes
  // leave this boundary; possession of a preview ID does not grant access.
  const previews=new Map<string,{pdf:Pdf;organizationId:string;userId:string;poId:string;until:number}>();
  async function scoped(a:StaffOperationActor,poId:string) {
    const [po]=await db.select({number:purchaseOrders.poNumber}).from(purchaseOrders).where(and(eq(purchaseOrders.id,poId),eq(purchaseOrders.organizationId,a.organizationId)));
    if(!po) throw Object.assign(new Error('Purchase order not found.'),{statusCode:404});
    return po;
  }
  const input=target.extend({body:vendorCheckSchema.extend({amount:z.union([z.string(),z.number().finite()])})});
  registry.register(defineStaffRead({id:'purchase_orders.check_pdf',description:'Prepare a vendor check PDF or alignment test with the specified print offsets. Generates a document only; never records or sends payment.',
    transports:[{method:'POST',path:'/api/purchase-orders/:id/check-pdf'}],input,available:a=>hasAdminOrOwnerOperationalRole(a.organizationRole),authorize:()=>{},read:async(a,i)=>{
      const fields=vendorCheckSchema.parse(i.body),po=await scoped(a,i.purchaseOrderId);
      const pdf={filename:fields.testPrint?'check-alignment-test.pdf':'vendor-check.pdf',bytes:await generateVendorCheckPdf(po.number,fields)};
      const result:{filename:string;contentType:string;href?:string}={filename:pdf.filename,contentType:'application/pdf'};
      if (a.sourceContext) {
        const now=Date.now();
        for(const [key,p] of Array.from(previews)) if(p.until<=now) previews.delete(key);
        if(previews.size>=128) previews.delete(previews.keys().next().value!);
        const id=randomUUID();previews.set(id,{pdf,organizationId:a.organizationId,userId:a.userId,poId:i.purchaseOrderId,until:now+300_000});
        result.href=poPath(i.purchaseOrderId)+'/check-pdf/'+id;
        const timer=setTimeout(()=>previews.delete(id),300_000);timer.unref();
      }
      native.set(result,async()=>pdf);return result;
    }}));
  return async(a:StaffOperationActor,poId:string,id:string)=>{
    const p=previews.get(id);
    if(!hasAdminOrOwnerOperationalRole(a.organizationRole)||!p||p.until<=Date.now()||p.poId!==poId||p.organizationId!==a.organizationId||p.userId!==a.userId) throw Object.assign(new Error('Preview unavailable.'),{statusCode:404});
    await scoped(a,poId);return p.pdf;
  };
}
