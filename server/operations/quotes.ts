import { z } from 'zod';
import {isOpenQuoteWorkflowState, type QuoteWorkflowState} from '@shared/quoteWorkflow';
import { storage } from '../storage';
import { defineStaffRead, StaffOperationError } from './index';
import { hasAdminOrOwnerOperationalRole } from '@shared/roleAccess';
import {listReadEvidence} from './readEvidence';

const text = z.string().optional();
const fields = { search: text, searchCustomer: text, searchProduct: text, startDate: text, endDate: text,
  minPrice: text, maxPrice: text, source: text, status: text, sortBy: text };
const listInput = z.object({ ...fields, customerId:z.string().optional(),view:z.literal('summary').optional(), lifecycle:z.enum(['open','closed']).optional(), portalVisibility: z.enum(['visible', 'hidden']).optional(),
  page: z.number().int().min(1).optional(), pageSize: z.number().int().min(1).max(200).optional(),
  sortDir: z.enum(['asc', 'desc']).optional(), includeThumbnails: z.boolean().optional() }).strict();

export function quoteListQuery(query: Record<string, unknown>) {
  return {
    ...(query.view==='summary' && {view:'summary'}), ...(query.lifecycle!==undefined && {lifecycle:query.lifecycle}),
    ...(query.customerId!==undefined && {customerId:query.customerId}),
    ...Object.fromEntries(Object.keys(fields).filter(key => typeof query[key] === 'string').map(key => [key, query[key]])),
    portalVisibility: ['visible', 'hidden'].includes(String(query.portalVisibility)) ? query.portalVisibility : undefined,
    sortDir: query.sortDir === 'asc' ? 'asc' : 'desc',
    ...(query.page !== undefined || query.pageSize !== undefined ? {
      page: Math.max(1, parseInt(String(query.page), 10) || 1),
      pageSize: Math.min(200, Math.max(1, parseInt(String(query.pageSize), 10) || 25)),
      includeThumbnails: query.includeThumbnails === 'true' || query.includeThumbnails === '1',
    } : {}),
  };
}

// A joined legacy user can contain a password hash; never publish it as list data.
export function projectQuoteRow<T>(row:T):T {
  function clean(value:any):any {
    // Remote asset URLs may encode a bearer grant in either their path or query.
    // Only the application's authenticated routes deliver downloadable quote files.
    if(typeof value==='string' && /(?:https?:\/\/|[?&](?:x-amz-|x-goog-|signature=|sig=|token=)|\/storage\/v1\/object\/sign\/|\/shared\/reports\/)/i.test(value))return null;
    if(Array.isArray(value))return value.map(clean);
    if(!value || typeof value!=='object' || Object.prototype.toString.call(value)==='[object Date]')return value;
    return Object.fromEntries(Object.entries(value).filter(([key])=>key!=='carrierAccountNumber').map(([key,v])=>{
      if(key==='user' && v && typeof v==='object')return [key,Object.fromEntries(Object.entries(v).filter(([k])=>['id','firstName','lastName','email'].includes(k)).map(([k,x])=>[k,clean(x)]))];
      return [key,key==='previewThumbnails'?[]:clean(v)];
    }));
  }
  return clean(row);
}
const projectListRow=projectQuoteRow;
type QuotePage = Awaited<ReturnType<typeof storage.getUserQuotesPaginated>>;
function quoteSummaryPage(page:QuotePage) {
  return {...page,items:page.items.map(row=>{
    const number=row.displayNumber??String(row.numberCore??row.quoteNumber), status=row.workflowState!;
    return {id:row.id,quoteNumber:number,customerName:row.customerName,total:row.totalPrice,status,open:isOpenQuoteWorkflowState(status),createdAt:row.createdAt,
      sourceLink:{entityType:'quote' as const,entityId:row.id,label:`Quote ${number}`,href:`/quotes/${encodeURIComponent(row.id)}`}};
  })};
}
export const internalQuoteRole=(role:string|null)=>['owner','admin','manager','employee'].includes(role??'');
export const quoteTarget=z.object({quoteId:z.string().min(1)}).strict();
const adminFilters=z.object({searchUser:text,searchCustomer:text,searchProduct:text,startDate:text,endDate:text,minQuantity:text,maxQuantity:text}).strict();
const admin=(a:{organizationRole:string|null})=>hasAdminOrOwnerOperationalRole(a.organizationRole);
export const adminQuotes=defineStaffRead({id:'quotes.admin_list', mcpRead: true,description:'List active quotes using native administrator filters.',transports:[{method:'GET',path:'/api/admin/quotes'}],input:adminFilters,available:admin,authorize:()=>{},read:async(a,i)=>(await storage.getAllQuotes(a.organizationId,i)).map(projectQuoteRow)});
export const adminQuoteCsv=defineStaffRead({id:'quotes.admin_export',description:'Download the administrator active-quote line CSV.',transports:[{method:'GET',path:'/api/admin/quotes/export'}],input:z.object({}).strict(),available:admin,authorize:()=>{},read:()=>({authenticatedUrl:'/api/admin/quotes/export'})});
export const quoteCsv=defineStaffRead({id:'quotes.export',description:'Download all matching ordinary quote list rows as CSV with the selected columns.',transports:[{method:'GET',path:'/api/quotes/export.csv'}],input:z.object({...fields,sortDir:text,columns:text,includeHeaders:text}).strict(),available:()=>true,authorize:()=>{},read:(_a,i)=>({authenticatedUrl:'/api/quotes/export.csv?'+new URLSearchParams(Object.entries(i).filter((p):p is [string,string]=>p[1]!==undefined)).toString()})});
export const quotePdf=defineStaffRead({id:'quotes.pdf',description:'Open an authenticated staff quote PDF preview or download.',transports:[{method:'GET',path:'/api/quotes/:id/pdf'}],input:quoteTarget.extend({disposition:z.enum(['inline','download']).optional()}),available:a=>internalQuoteRole(a.organizationRole),authorize:async(a,i)=>{if(!await storage.getQuoteById(a.organizationId,i.quoteId))throw new StaffOperationError(404,'Quote not found');},read:(_a,i)=>({authenticatedUrl:`/api/quotes/${encodeURIComponent(i.quoteId)}/pdf?disposition=${i.disposition??'inline'}`})});

export const quoteListOperation = defineStaffRead({
  id: 'quotes.list', description: 'Search the staff quote list. Use view summary for a bounded page of quote links, customer names, totals and effective workflow states. Sort by date or total; sent dates are not stored. Pending status is not the tenant-wide approval queue.',
  mcpRead: { input: listInput.omit({ includeThumbnails: true }).extend({ view: z.literal('summary').default('summary') }) },
  evidence:listReadEvidence(async (actor,onlyIds,view)=>{
    const filters={onlyIds,userRole:actor.organizationRole ?? undefined};
    if (view===1) {
      const page=await storage.getUserQuotesPaginated(actor.organizationId,actor.userId,{...filters,page:1,pageSize:Math.max(1,onlyIds.length),includeThumbnails:false});
      return {...page,items:page.items.map(projectListRow)};
    }
    return (await storage.getUserQuotes(actor.organizationId,actor.userId,filters)).map(projectListRow);
  }),
  transports: [{ method: 'GET', path: '/api/quotes' }], input: listInput,
  available: () => true, authorize: () => {}, // Actor predicates are applied by the repository before count and pagination.
  async read(actor, input) {
    const filters = { ...input, status: input.status as QuoteWorkflowState | undefined, userRole: actor.organizationRole ?? undefined };
    if (input.page !== undefined || input.pageSize !== undefined || input.view || input.lifecycle || input.customerId) {
      const paged = await storage.getUserQuotesPaginated(actor.organizationId, actor.userId, {
        ...filters, page: input.page ?? 1, pageSize: input.view ? Math.min(input.pageSize??20,20) : input.pageSize ?? 25, includeThumbnails: !input.view && (input.includeThumbnails ?? false),
      });
      if (input.view) return quoteSummaryPage(paged);
      return { ...paged, items: paged.items.map(projectListRow) };
    }
    return (await storage.getUserQuotes(actor.organizationId, actor.userId, filters)).map(projectListRow);
  },
  sourceLinks:(data,input)=>input.view==='summary'?(data as ReturnType<typeof quoteSummaryPage>).items.map(row=>row.sourceLink):[],
});
