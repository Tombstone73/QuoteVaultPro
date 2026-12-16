import { z } from 'zod';
import { boundedStaffDocument } from './boundedStaffDocument';
import { StaffOperationError } from './index';
import * as qb from '../quickbooksService';

const id=z.string().trim().min(1).max(160);
const classification=z.enum(['open_ar','historical','skip']);
export const invoiceImportInput=z.object({
  invoices:z.array(z.object({qbId:id,classification}).strict()).min(1).max(100).optional(),
  quickBooksInvoiceIds:z.array(id).min(1).max(100).optional(),
  mode:z.enum(['suggested','auto','open_ar','historical']).optional(),
  invoiceModes:boundedStaffDocument(z.record(id,classification)).nullish(),
}).strict();
export const confirmedImportInput=invoiceImportInput.extend({reviewJobId:id,reviewDigest:z.string().regex(/^[a-f0-9]{64}$/)});

export function resolveInvoiceImport(input:z.infer<typeof invoiceImportInput>){
  if(input.invoices){
    const ids=Array.from(new Set(input.invoices.filter(row=>row.classification!=='skip').map(row=>row.qbId)));
    return {ids,mode:'auto' as const,modes:Object.fromEntries(input.invoices.map(row=>[row.qbId,row.classification])),skipped:input.invoices.length};
  }
  if(!input.quickBooksInvoiceIds || !input.mode || input.mode==='suggested')throw new StaffOperationError(400,'Provide invoices or explicit QuickBooks invoice IDs with auto, open_ar or historical mode.');
  return {ids:Array.from(new Set(input.quickBooksInvoiceIds)),mode:input.mode,modes:input.invoiceModes??{},skipped:0};
}

// Only the durable delivery owner can extract this private view for encrypted storage.
type BrowserReply={status:number;body:Record<string,unknown>};
const replies=new WeakMap<object,BrowserReply>();
export function browserReply(key:object){return replies.get(key);}
export function attachReply(key:object,reply:BrowserReply){replies.set(key,reply);}
function result(summary:Record<string,unknown>,body:Record<string,unknown>,status=200){
  attachReply(summary,{status,body});return summary;
}
export const previewInput=z.object({scope:z.enum(['open_ar','historical','all_unsynced']).default('open_ar'),page:z.number().int().positive().default(1),
  pageSize:z.union([z.literal(25),z.literal(50),z.literal(100),z.literal(200)]).default(50),debugReferenceFields:z.boolean().optional(),
  sourceCursor:z.string().regex(/^(?:start|[1-9][0-9]{0,8}\.[a-f0-9]{64})$/).optional()}).strict();
export async function invoicePreview(org:string,i:z.infer<typeof previewInput>){
  const data=await qb.fetchQBInvoicePreviewPage({organizationId:org,scope:i.scope,page:i.page,pageSize:i.pageSize,includeReferenceDebug:i.debugReferenceFields===true,sourceCursor:i.sourceCursor});
  return result({rows:data.rows.map(({qbInvoiceId,classification,canImport})=>({qbInvoiceId,classification,canImport}))},{success:true,data});
}
export async function inspectImport(org:string,user:string,input:z.infer<typeof invoiceImportInput>){
  const {ids,mode,modes}=resolveInvoiceImport(input);
  const review=await qb.inspectQBImport({organizationId:org,user,ids,mode,modes});
  return result({review},{success:true,data:review});
}
export function importResult(data:qb.QBInvoiceImportResult){
  const {created,updated,skipped,excluded,failed,importedOpenAr,importedHistorical,stagedForReview,numberingConflicts,netArCents}=data;
  return result({created,updated,skipped,excluded,failed,importedOpenAr,importedHistorical,stagedForReview,numberingConflicts,netArCents},{success:true,data});
}
export async function importInvoices(org:string,user:string,input:z.infer<typeof confirmedImportInput>,complete:Parameters<typeof qb.importQBInvoicesByIds>[6]){
  const {ids,mode,modes,skipped:skipCount}=resolveInvoiceImport(input);
  const data=await qb.importQBInvoicesByIds(org,ids,mode,user,modes,input.reviewDigest,async(tx,r)=>{if(!ids.length)r.skipped=skipCount;await complete(tx,r);});
  return importResult(data);
}
export async function customerPreview(org:string){
  const data=await qb.fetchQBCustomersForPreview(org);
  return result({total:data.length,needsReview:data.filter(r=>r.contactNeedsReview).length},{success:true,data});
}
export async function invoiceLookup(org:string,invoiceNumber:string,rawOnly=false){
  const r=await qb.fetchQBInvoiceByNumber(org,invoiceNumber);
  return r?result({found:true},{success:true,invoiceNumber,data:rawOnly?r.raw:r.transformed,...(!rawOnly&&{raw:r.raw})}):result({found:false},{success:false,error:`No QuickBooks invoice found with DocNumber "${invoiceNumber}"`},404);
}
export async function customerLookup(org:string,customerId:string){
  const r=await qb.fetchQBCustomerForInspection(org,customerId);
  return r?result({found:true},{success:true,customerId,data:r.inspection,raw:r.raw}):result({found:false},{success:false,error:`No QuickBooks customer found with Id "${customerId}"`},404);
}
export async function customerSearch(org:string,query:string){
  const data=await qb.searchQBCustomersForInspection(org,query);
  return result({ids:data.slice(0,50).map(row=>row.qbCustomerId)},{success:true,query,count:data.length,data});
}
