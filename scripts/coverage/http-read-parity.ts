import express from 'express';
import {IncomingMessage,ServerResponse} from 'node:http';
import {Socket} from 'node:net';
import {mock} from 'node:test';
import assert from 'node:assert/strict';
import {db} from '../../server/db';
import {userOrganizations} from '../../shared/schema';
import {PgDialect} from 'drizzle-orm/pg-core';
import {staffOperationsFor} from '../../server/operations';
import {createCleanCapabilityGateway} from '../../server/services/assistant/cleanCapabilityGateway';
import {SharedRepository} from '../../server/storage/shared.repo';
import {AccountingRepository} from '../../server/storage/accounting.repo';
import {InventoryRepository} from '../../server/storage/inventory.repo';
import {JobsRepository} from '../../server/storage/jobs.repo';
import {DrizzleAssistantKnowledgeRepository} from '../../server/storage/assistantKnowledge.repo';
import {storage} from '../../server/storage';
import {resolveOrganizationRoleAuthority} from '../../shared/organizationRoleAuthority';

const uuid='3cd2e462-1e73-4f73-a083-88db0e7d2546', org='staff-org-a',userId='staff-reader';
const clean=(v:any)=>JSON.parse(JSON.stringify(v));
type Case={path:string,url?:string,id:string,input:any,gatewayInput?:any,repo:any,method:string,args:any[],admin?:boolean,envelope?:boolean,variant?:string,row?:(marker:string)=>any,expected?:(marker:string)=>any};
const cases:Case[]=[];
// Concrete native screen requests. No input, path, variant or expected repository
// call comes from catalog discovery, transport registration or generated evidence.
for(const [path,id,method,admin] of [
  ['/api/pricing-formulas','pricing.list_formulas','getPricingFormulas',false],
  ['/api/pricing-formulas/:id','pricing.inspect_formula','getPricingFormulaById',false],
  ['/api/pricing-formulas/:id/products','pricing.formula_products','getPricingFormulaWithProducts',false],
  ['/api/pricing-rules','pricing.list_rules','getAllPricingRules',false],
  ['/api/formula-templates','pricing.list_templates','getAllFormulaTemplates',true],
  ['/api/formula-templates/:id','pricing.inspect_template','getFormulaTemplateById',true],
  ['/api/formula-templates/:id/products','pricing.template_products','getProductsByFormulaTemplate',true],
] as const){const target=path.includes(':id');cases.push({path,id,repo:SharedRepository,method,admin,input:target?{id:uuid}:{},args:target?[org,uuid]:[org]});}
function accounting(path:string,id:string,method:string,input:any,args:any[],query='',variant?:string){cases.push({path,url:path.replace(':id',uuid)+query,id,repo:AccountingRepository,method,input,args,envelope:true,variant});}
accounting('/api/vendors','vendors.list','getVendors',{search:'ink',page:2,pageSize:8,isActive:true},[org,{search:'ink',page:2,pageSize:8,isActive:true}],'?search=ink&page=2&pageSize=8&isActive=true');
accounting('/api/vendors/:id','vendors.detail','getVendorById',{vendorId:uuid},[org,uuid],'','default');
accounting('/api/purchase-orders','purchase_orders.list','getPurchaseOrders',{status:'draft',search:'ink'},[org,{status:'draft',search:'ink'}],'?status=draft&search=ink');
accounting('/api/purchase-orders/related-orders/search','purchase_orders.related_orders','searchPurchaseOrderRelatedOrders',{query:'job',limit:7,recent:true},[org,{query:'job',limit:7,recent:true}],'?q=job&limit=7&recent=true');
accounting('/api/purchase-orders/:id','purchase_orders.detail','getPurchaseOrderWithLines',{purchaseOrderId:uuid},[org,uuid],'','default');
accounting('/api/purchase-orders/:id/payments','purchase_orders.payments','getPurchaseOrderPayments',{purchaseOrderId:uuid},[org,uuid]);
const vendor=(name:string)=>({id:uuid,name,isActive:true,email:null,phone:null,salesRepName:null,salesRepEmail:null,salesRepPhone:null,website:null,notes:null,paymentTerms:'NET30',defaultLeadTimeDays:3,leadTimeText:null});
const po=(poNumber:string)=>({id:uuid,poNumber,status:'issued',vendor:null,relatedOrder:null,issueDate:'2024-10-02T00:00:00.000Z',expectedDate:null,receivedDate:null,grandTotal:'10',subtotal:'10',taxTotal:'0',shippingTotal:'0',actualTotal:null,notes:null,lineItems:[]});
cases.push(
  {path:'/api/admin/quotes',url:'/api/admin/quotes?searchCustomer=ink',id:'quotes.admin_list',input:{searchCustomer:'ink'},args:[org,{searchCustomer:'ink'}],repo:storage,method:'getAllQuotes',admin:true,row:m=>[{id:uuid,name:m,previewThumbnails:['https://example.invalid/private'],logo:'https://example.invalid/bearer'}],expected:m=>[{id:uuid,name:m,previewThumbnails:[],logo:null}]},
  {path:'/api/vendors/:id',url:`/api/vendors/${uuid}?view=profile`,id:'vendors.get',variant:'profile',method:'getVendorById',repo:storage,input:{id:uuid},args:[org,uuid],envelope:true,row:m=>({...vendor(m),privateInternal:'do not expose'}),expected:m=>({vendor:{...vendor(m),sourceLink:{label:m,href:`/vendors/${uuid}`}}})},
  {path:'/api/purchase-orders/:id',url:`/api/purchase-orders/${uuid}?view=profile`,id:'purchase_orders.get',variant:'profile',method:'getPurchaseOrderWithLines',repo:storage,input:{id:uuid},args:[org,uuid],envelope:true,row:m=>({...po(m),privateInternal:'do not expose'}),expected:m=>({purchaseOrder:{...po(m),itemSummary:null,sourceLink:{label:m,href:`/purchase-orders/${uuid}`}}})},
);
for(const [path,id,method] of [['/api/materials/low-stock','inventory.lowStock','getMaterialLowStockAlerts'],['/api/material-reorder-requests','inventory.reorders','listMaterialReorderRequests'],['/api/materials/:id/adjustments','inventory.adjustments','getInventoryAdjustments']] as const){const target=path.includes(':id');cases.push({path,id,method,repo:InventoryRepository,input:target?{materialId:uuid}:{},args:target?[org,uuid]:[org],envelope:true});}
cases.push(
  {path:'/api/jobs',url:'/api/jobs?statusKey=working',id:'jobs.list',input:{statusKey:'working'},args:[org,{statusKey:'working'}],repo:JobsRepository,method:'getJobs',envelope:true,row:m=>[{id:uuid,name:m,specsJson:{private:true}}],expected:m=>[{id:uuid,name:m}]},
  {path:'/api/settings/job-statuses',id:'jobs.statuses.list',input:{},args:[org],repo:JobsRepository,method:'getJobStatuses',envelope:true,admin:true},
  {path:'/api/customers/:customerId/notes',url:`/api/customers/${uuid}/notes?noteType=job`,id:'customers.notes',input:{customerId:uuid,noteType:'job'},args:[org,uuid,{noteType:'job'}],repo:storage,method:'getCustomerNotesForOrganization'},
  {path:'/api/customers/:customerId/credit-transactions',url:`/api/customers/${uuid}/credit-transactions`,id:'customers.credit_transactions',input:{customerId:uuid},args:[org,uuid],repo:storage,method:'getCustomerCreditTransactionsForOrganization'},
  {path:'/api/contacts',url:'/api/contacts?search=ink&page=2&pageSize=8',id:'contacts.list',input:{search:'ink',page:2,pageSize:8},args:[org,{search:'ink',page:2,pageSize:8}],repo:storage,method:'getContactsPaged',row:m=>({items:[{id:uuid,name:m}],total:1}),expected:m=>({contacts:[{id:uuid,name:m}],total:1})},
  {path:'/api/ai/knowledge/search',url:'/api/ai/knowledge/search?q=labels&limit=4',id:'knowledge.search',input:{q:'labels',limit:'4'},gatewayInput:{q:'labels',limit:4},args:[{organizationId:org,query:'labels',limit:4}],repo:DrizzleAssistantKnowledgeRepository,method:'search',envelope:true,admin:true},
);

export async function httpReadParity(app:express.Express,only?:string){
  const registry=staffOperationsFor(app),gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry});
  const router=express.Router();router.stack.push(...app._router.stack.filter((l:any)=>l.route||l.handle?.stack));
  const transport=express();transport.use(router); // same ordered Express routes and middleware; session deserialization is the fixture boundary
  let role='member',allowed=true;
  const dialect=new PgDialect();
  const select=mock.method(db,'select',(fields:any)=>{assert.ok(!fields||fields.role && Object.keys(fields).every(k=>['role','deleteState','isArchived'].includes(k)),'unexpected persistence');let scoped=false;const q:any={from:(table:unknown)=>{assert.equal(table,userOrganizations);return q;},where:(sql:any)=>{const compiled=dialect.sqlToQuery(sql);assert.ok(compiled.params.includes(userId),'membership lacks actor constraint');assert.match(compiled.sql,/organization_id/);scoped=compiled.params.includes(org);return q;},innerJoin:()=>q,limit:async()=>allowed&&scoped?[{role,deleteState:'active',isArchived:false}]:[]};return q;});
  const read=mock.method(registry,'read'),receipt=mock.method(registry,'readWithReceipt');
  function http(url:string,logged=true,requestedOrg=org){return new Promise<{status:number,body:any,path:string}>((resolve,reject)=>{const req:any=new IncomingMessage(new Socket());req.url=url;req.method='GET';req.headers={'x-organization-id':requestedOrg};req.user={id:userId,accountType:'STAFF',email:'staff@example.invalid'};req.isAuthenticated=()=>logged;
    const res:any=new ServerResponse(req);res.end=(chunk:any)=>{try{resolve({status:res.statusCode,body:JSON.parse(String(chunk)),path:req.route?.path});}catch(e){reject(e);}return res;};
    transport.handle(req,res,(e:any)=>reject(e??Error('unmatched request '+url)));});}
  function dispatch(id:string,input:any,permissions=resolveOrganizationRoleAuthority(role).grants){return gateway.execute({toolName:'application.dispatch',arguments:{operation:id,arguments:input},context:{scope:{organizationId:org,userId},actor:{userId,organizationRole:role,email:'staff@example.invalid'},permissions,conversationId:'coverage',correlationId:'coverage',context:{route:'/staff'},goal:'inspect'} as any});}
  const records=[];
  try{for(const f of cases.filter(f=>!only||f.id===only)){const transportKey='GET '+f.path,url=f.url??f.path.replace(':id',uuid),record:any={transport:transportKey,id:f.id,variant:f.variant??'single',fixture:url,repositoryMethod:f.method,checks:[],passed:false};
    const calls:any[]=[];let output:any;
    const method=mock.method(f.repo.prototype??f.repo,f.method,async(...args:any[])=>{calls.push(clean(args));return output;});
    try{
      for(const requestedRole of ['owner','admin','member','manager','employee']){role=requestedRole;allowed=true;calls.length=0;
        const r=read.mock.callCount(),g=receipt.mock.callCount(),marker=f.method+':'+role;output=f.row?f.row(marker):[{id:uuid,name:marker}];
        const native=await http(url),nativeCalls=read.mock.calls.slice(r),ai=await dispatch(f.id,f.gatewayInput??f.input);
        assert.equal(native.path,f.path);
        if(f.admin&&!['owner','admin'].includes(role)){assert.equal(native.status,403);assert.ok(['permission_denied','rejected','not_found'].includes(ai.status));assert.equal(calls.length,0);record.checks.push(role+' denied');continue;}
        assert.equal(native.status,200);assert.equal(ai.status,'succeeded');
        const returned=f.envelope?native.body.data:native.body,expected=f.expected?f.expected(marker):output;assert.deepEqual(returned,expected);assert.deepEqual(clean(ai.result?.data),expected);
        assert.deepEqual(calls,[f.args,f.args]);assert.equal(nativeCalls.length,1);assert.equal(receipt.mock.calls.slice(g).length,1);
        for(const [i,call] of [nativeCalls[0],receipt.mock.calls[g]].entries()){const [id,a,input]=call.arguments;assert.equal(id,f.id);assert.deepEqual([a.userId,a.organizationId,a.organizationRole,a.email,a.permissions],[userId,org,role,'staff@example.invalid',resolveOrganizationRoleAuthority(role).grants]);assert.deepEqual(clean(input),i?(f.gatewayInput??f.input):f.input);}
        record.checks.push(role+' scope/input/result/repository');
      }
      role='owner';calls.length=0;allowed=false;assert.equal((await http(url)).status,403);allowed=true;assert.equal((await http(url,false)).status,401);
      assert.equal((await http(url,true,'other-org')).status,403);
      assert.equal((await dispatch(f.id,f.input,[])).status,'permission_denied');assert.equal((await dispatch(f.id,{...f.input,__unexpected:true})).status,'rejected');assert.equal(calls.length,0);
      record.checks.push('tenant membership required','foreign organization header denied by actor-scoped membership query','session required','gateway permission required','strict unexpected field rejected');record.passed=true;
    }catch(e){record.error=String(e);}finally{allowed=true;method.mock.restore();}records.push(record);
  }}finally{read.mock.restore();receipt.mock.restore();select.mock.restore();}return records;
}
