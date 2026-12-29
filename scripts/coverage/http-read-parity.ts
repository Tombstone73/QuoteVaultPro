import express from 'express';
import {IncomingMessage,ServerResponse} from 'node:http';
import {Socket} from 'node:net';
import {mock} from 'node:test';
import assert from 'node:assert/strict';
import {db} from '../../server/db';
import {membershipFixture} from './membership-fixture';
import {staffOperationsFor} from '../../server/operations';
import {createCleanCapabilityGateway} from '../../server/services/assistant/cleanCapabilityGateway';
import {SharedRepository} from '../../server/storage/shared.repo';
import {AccountingRepository} from '../../server/storage/accounting.repo';
import {CustomersRepository} from '../../server/storage/customers.repo';
import {InventoryRepository} from '../../server/storage/inventory.repo';
import {JobsRepository} from '../../server/storage/jobs.repo';
import {DrizzleAssistantKnowledgeRepository} from '../../server/storage/assistantKnowledge.repo';
import {storage} from '../../server/storage';
import {resolveOrganizationRoleAuthority} from '../../shared/organizationRoleAuthority';
import {PgDialect} from 'drizzle-orm/pg-core';
import {productTypes,inkMasterPrinters,inkMasterSavedSpecs} from '../../shared/schema';

const uuid='3cd2e462-1e73-4f73-a083-88db0e7d2546', org='staff-org-a',userId='staff-reader';
const clean=(v:any)=>JSON.parse(JSON.stringify(v));
type ReadStep={repo:any,method:string,args:any[],row?:(marker:string)=>any};
type Case=ReadStep&{path:string,url?:string,id:string,input:any,gatewayInput?:any,admin?:boolean,ownerOnly?:boolean,envelope?:boolean,variant?:string,then?:ReadStep[],expected?:(marker:string)=>any,browserExpected?:(marker:string)=>any,sql?:{table:any,name:string,columns?:string[],sort:string[]}};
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
accounting('/api/purchase-orders/related-orders/search','purchase_orders.related_orders','searchPurchaseOrderRelatedOrders',{query:'job',limit:7,recent:true},[org,{query:'job',limit:7,recent:true}],'?q=job&limit=7&recent=true');
accounting('/api/purchase-orders/:id/payments','purchase_orders.payments','getPurchaseOrderPayments',{purchaseOrderId:uuid},[org,uuid]);
const vendor=(name:string)=>({id:uuid,name,isActive:true,email:null,phone:null,salesRepName:null,salesRepEmail:null,salesRepPhone:null,website:null,notes:null,paymentTerms:'NET30',defaultLeadTimeDays:3,leadTimeText:null});
const po=(poNumber:string)=>({id:uuid,poNumber,status:'issued',vendor:null,relatedOrder:null,issueDate:'2024-10-02T00:00:00.000Z',expectedDate:null,receivedDate:null,grandTotal:'10',subtotal:'10',taxTotal:'0',shippingTotal:'0',actualTotal:null,notes:null,lineItems:[]});
const related={id:'job-1',orderNumber:'302',displayNumber:'PH-302'},supplier={id:'vendor-1',name:'Ink vendor'};
const charge={id:'lift',description:'Lift gate',amount:'2.25',allocatable:true};
const listPo=(m:string)=>({id:uuid,poNumber:m,status:'issued',version:3,revision:2,vendor:supplier,relatedOrder:related,itemSummary:'Cyan ink',grandTotal:'42.25',subtotal:'40.00',taxTotal:'0.00',shippingTotal:'0.00',originalTotal:'39.00',actualTotal:'43.00',actualProvisional:false,expectedTaxProvisional:true,otherCharges:[charge],paymentTerms:'net_30',paymentMethod:'wire'});
// The ordinary list columns show terms/method, not instructions. ExpandedPurchaseOrder fetches
// detail: PurchaseOrderSummary (also used on the detail screen) visibly renders paymentInstructions.
// Keep that authorized browser handoff intact; the text may contain private bank details.
const privateData={paymentInstructions:'PRIVATE bank routing instructions',futureField:{secret:'PRIVATE future key'}};
const browserPo=(m:string)=>({...listPo(m),...privateData,vendor:{...supplier,...privateData},relatedOrder:{...related,...privateData},otherCharges:[{...charge,...privateData}]});
const event={id:'event-1',actionType:'EMAIL_ACCEPTED',description:'Supplier email accepted',userName:'Staff',createdAt:'2026-01-01T00:00:00Z'};
const line={id:'line-1',description:'Ink',quantityOrdered:'2',quantityReceived:'1',unitCost:'20.00',lineTotal:'40.0000'};
const originalLine={id:line.id,quantityOrdered:'2',unitCost:'19.00',lineTotal:'38.0000'};
const cost={quantity:'2',unitCost:'20.25',total:'40.50',final:true},actualCharge={quantity:null,unitCost:null,total:'2.50',final:true};
const landedLine={index:0,amount:'2.25',purchaseUnitCost:'21.1250',inventoryUnitCost:'0.8450'};
const landed={eligibleTotal:'2.25',allocatedTotal:'2.25',unallocatedTotal:'0.00',lines:[landedLine]};
const priorCharge={...charge,amount:'1.00'},originalCharges={shippingTotal:'0',taxTotal:'0',expectedTaxProvisional:true,otherCharges:[priorCharge]};
const detailPo=(m:string)=>({...listPo(m),lineItems:[line],originalLines:[originalLine],originalCharges,actualCosts:{[line.id]:cost,'other:lift':actualCharge},landedCostAllocation:{method:'value',includeFreight:true},expectedLandedCosts:landed,actualLandedCosts:{...landed,allocatedTotal:'2.50',final:true},revisions:[{revision:2,total:'42.25'}]});
const browserDetailPo=(m:string)=>{const d=detailPo(m);return {...d,...browserPo(m),lineItems:[{...line,...privateData}],originalLines:[{...originalLine,...privateData}],originalCharges:{...originalCharges,...privateData,otherCharges:[{...priorCharge,...privateData}]},actualCosts:{[line.id]:{...cost,...privateData},'other:lift':{...actualCharge,...privateData},'PRIVATE unknown cost key':cost},landedCostAllocation:{...d.landedCostAllocation,...privateData},expectedLandedCosts:{...landed,...privateData,lines:[{...landedLine,...privateData}]},actualLandedCosts:{...d.actualLandedCosts,...privateData,lines:[{...landedLine,...privateData}]},revisions:[{...d.revisions[0],snapshot:privateData}],timeline:[{...event,...privateData,oldValues:{paymentInstructions:'PRIVATE old account'},newValues:{revision:2,...privateData,recipients:{bcc:['blind@example.invalid']}}}]};};
cases.push(
  {path:'/api/purchase-orders',url:'/api/purchase-orders?status=issued&search=ink',id:'purchase_orders.list',variant:'default',input:{status:'issued',search:'ink'},repo:AccountingRepository,method:'getPurchaseOrders',args:[org,{status:'issued',search:'ink'}],envelope:true,row:m=>[browserPo(m)],browserExpected:m=>[browserPo(m)],expected:m=>[listPo(m)]},
  {path:'/api/purchase-orders/:id',id:'purchase_orders.detail',variant:'default',input:{purchaseOrderId:uuid},repo:AccountingRepository,method:'getPurchaseOrderWithLines',args:[org,uuid],envelope:true,row:browserDetailPo,browserExpected:browserDetailPo,expected:m=>({...detailPo(m),timeline:[{...event,newValues:{revision:2}}]})},
);
for(const page of [2,3]){
  const input={vendorId:supplier.id,status:'issued',page,limit:1},number=`PO-${page}`,id=`po/${page}`;
  const summary=(m:string)=>({id,poNumber:number,status:'issued',vendor:supplier,relatedOrder:related,issueDate:'2026-01-01T00:00:00.000Z',expectedDate:null,grandTotal:'42.25',itemSummary:m});
  cases.push({path:'/api/purchase-orders',url:`/api/purchase-orders?view=summary&vendorId=vendor-1&status=issued&page=${page}&limit=1`,id:'purchase_orders.search',variant:'summary',input,repo:AccountingRepository,method:'getPurchaseOrders',args:[org,{vendorId:supplier.id,status:'issued',page,pageSize:1,lookahead:true}],envelope:true,
    row:m=>{const r={...summary(m),issueDate:new Date('2026-01-01'),paymentInstructions:'PRIVATE',relatedOrder:{...related,sourceLink:{href:'https://example.invalid/private'}}};return page===2?[r,{...r,id:'po/3',poNumber:'PO-3'}]:[r];},
    expected:m=>({page,nextPage:page===2?3:null,purchaseOrders:[{...summary(m),sourceLink:{label:number,href:`/purchase-orders/po%2F${page}`}}]})});
}
cases.push(
  {path:'/api/admin/quotes',url:'/api/admin/quotes?searchCustomer=ink',id:'quotes.admin_list',input:{searchCustomer:'ink'},args:[org,{searchCustomer:'ink'}],repo:storage,method:'getAllQuotes',admin:true,row:m=>[{id:uuid,name:m,carrier:'UPS',carrierAccountNumber:'PRIVATE-CARRIER',totalPrice:'42.25',previewThumbnails:['https://example.invalid/private'],logo:'https://example.invalid/bearer'}],expected:m=>[{id:uuid,name:m,carrier:'UPS',totalPrice:'42.25',previewThumbnails:[],logo:null}]},
  {path:'/api/vendors/:id',url:`/api/vendors/${uuid}?view=profile`,id:'vendors.get',variant:'profile',method:'getVendorById',repo:storage,input:{id:uuid},args:[org,uuid],envelope:true,row:m=>({...vendor(m),privateInternal:'do not expose'}),expected:m=>({vendor:{...vendor(m),sourceLink:{label:m,href:`/vendors/${uuid}`}}})},
  {path:'/api/purchase-orders/:id',url:`/api/purchase-orders/${uuid}?view=profile`,id:'purchase_orders.get',variant:'profile',method:'getPurchaseOrderWithLines',repo:storage,input:{id:uuid},args:[org,uuid],envelope:true,row:m=>({...po(m),...privateData,vendor:{...supplier,...privateData},relatedOrder:{...related,...privateData},lineItems:[{...line,materialId:null,notes:null,vendorSku:null,...privateData}],timeline:[{oldValues:privateData}]}),expected:m=>({purchaseOrder:{...po(m),vendor:supplier,relatedOrder:related,lineItems:[{...line,materialId:null,notes:null,vendorSku:null}],itemSummary:'Ink',sourceLink:{label:m,href:`/purchase-orders/${uuid}`}}})},
);
const alert=(name:string)=>({id:uuid,name,stockQuantity:'1.250000',minStockAlert:'3.00',inventoryUnit:'each',costPerUnit:'5.0000'});
cases.push({path:'/api/materials/low-stock',id:'inventory.lowStock',method:'getMaterialLowStockAlerts',repo:InventoryRepository,input:{},args:[org],envelope:true,row:m=>[{...alert(m),unitOfMeasure:'legacy',sellPriceUnit:'box',wholesalePriceUnit:'case',wholesaleBaseRate:'9',wholesaleMinCharge:'10',retailBaseRate:'11',retailMinCharge:'12'}],expected:m=>[alert(m)]});
for(const [path,id,method] of [['/api/material-reorder-requests','inventory.reorders','listMaterialReorderRequests'],['/api/materials/:id/adjustments','inventory.adjustments','getInventoryAdjustments']] as const){const target=path.includes(':id');cases.push({path,id,method,repo:InventoryRepository,input:target?{materialId:uuid}:{},args:target?[org,uuid]:[org],envelope:true});}
cases.push(
  {path:'/api/jobs',url:'/api/jobs?statusKey=working',id:'jobs.list',input:{statusKey:'working'},args:[org,{statusKey:'working'}],repo:JobsRepository,method:'getJobs',envelope:true,row:m=>[{id:uuid,name:m,specsJson:{private:true}}],expected:m=>[{id:uuid,name:m}]},
  {path:'/api/settings/job-statuses',id:'jobs.statuses.list',input:{},args:[org],repo:JobsRepository,method:'getJobStatuses',envelope:true,admin:true},
  {path:'/api/customers/:customerId/notes',url:`/api/customers/${uuid}/notes?noteType=job`,id:'customers.notes',input:{customerId:uuid,noteType:'job'},args:[org,uuid,{noteType:'job'}],repo:storage,method:'getCustomerNotesForOrganization'},
  {path:'/api/customers/:customerId/credit-transactions',url:`/api/customers/${uuid}/credit-transactions`,id:'customers.credit_transactions',input:{customerId:uuid},args:[org,uuid],repo:storage,method:'getCustomerCreditTransactionsForOrganization'},
  {path:'/api/contacts',url:'/api/contacts?search=ink&page=2&pageSize=8',id:'contacts.list',input:{search:'ink',page:2,pageSize:8},args:[org,{search:'ink',page:2,pageSize:8}],repo:storage,method:'getContactsPaged',row:m=>({items:[{id:uuid,name:m}],total:1}),expected:m=>({contacts:[{id:uuid,name:m}],total:1})},
  {path:'/api/ai/knowledge/search',url:'/api/ai/knowledge/search?q=labels&limit=4',id:'knowledge.search',input:{q:'labels',limit:'4'},gatewayInput:{q:'labels',limit:4},args:[{organizationId:org,query:'labels',limit:4}],repo:DrizzleAssistantKnowledgeRepository,method:'search',envelope:true,admin:true},
);

const numbering=(m:string)=>[{id:uuid,name:'next_quote_number',value:'123',isActive:true},{id:'private',name:'private_custom_variable',value:m,isActive:true}];
const asset=(m:string)=>[{id:uuid,filename:m,url:'https://example.invalid/private',fileSize:71,mimeType:'image/png'}];
const audit=(m:string)=>[{id:uuid,actionType:'note',entityType:'order',entityId:'o',createdAt:'2020-01-01',description:m,ipAddress:'127.0.0.1'}];
const customer=(m:string)=>({id:uuid,companyName:m,status:'active',customerType:'retail',email:null,phone:null});
const customerContact=(firstName:string)=>({id:'contact',organizationId:org,firstName});
cases.push(
  {path:'/api/printer-profiles',url:'/api/printer-profiles?active=true&intendedUse=labels&printerType=thermal',id:'printing.profiles.list',input:{activeOnly:true,intendedUse:'labels',printerType:'thermal'},repo:storage,method:'listPrinterProfiles',args:[org,{activeOnly:true,intendedUse:'labels',printerType:'thermal'}],envelope:true},
  {path:'/api/audit-logs',url:'/api/audit-logs?limit=3&actionType=note&startDate=2020-01-01',id:'timeline.audit_logs',input:{limit:3,actionType:'note',startDate:'2020-01-01'},repo:storage,method:'getAuditLogs',args:[org,{limit:3,actionType:'note',startDate:'2020-01-01T00:00:00.000Z'}],ownerOnly:true,row:audit,browserExpected:audit,expected:()=>[{id:uuid,actionType:'note',entityType:'order',entityId:'o',createdAt:'2020-01-01'}]},
  {path:'/api/media',id:'media.list',input:{},repo:SharedRepository,method:'getAllMediaAssets',args:[org],admin:true,row:asset,browserExpected:asset,expected:()=>[{id:uuid,fileSize:71,category:'image'}]},
  {path:'/api/global-variables',id:'catalog.numbering_variables',input:{},repo:storage,method:'getAllGlobalVariables',args:[org],row:numbering,browserExpected:numbering,expected:()=>[numbering('')[0]]},
  {path:'/api/customers/:customerId/contacts',url:`/api/customers/${uuid}/contacts`,id:'customers.contacts',input:{customerId:uuid},repo:storage,method:'getCustomerById',args:[org,uuid],row:customer,
    then:[{repo:storage,method:'getCustomerContacts',args:[uuid],row:m=>[customerContact(m),{id:'foreign-contact',organizationId:'staff-org-b',firstName:'Other tenant'}]}],
    expected:m=>[customerContact(m)]},
  {path:'/api/customers',url:'/api/customers?view=summary&search=ink&pageSize=3',id:'customers.list',variant:'summary',input:{view:'summary',search:'ink',pageSize:3},repo:CustomersRepository,method:'getCustomersPaged',args:[org,{view:'summary',search:'ink',page:1,pageSize:3}],row:m=>({items:[{...customer(m),currentBalance:'9999'}],page:1,pageSize:3,total:1,totalPages:1}),expected:m=>({page:1,pageSize:3,total:1,totalPages:1,customers:[{...customer(m),sourceLink:{entityType:'customer',entityId:uuid,label:m,href:`/customers/${uuid}`}}]})},
  {path:'/api/customers/:id',url:`/api/customers/${uuid}?view=summary`,id:'customers.detail',variant:'summary',input:{customerId:uuid,view:'summary'},repo:storage,method:'getCustomerById',args:[org,uuid],row:m=>({...customer(m),website:null,currentBalance:'9999'}),then:[{repo:storage,method:'getContactsPaged',args:[org,{customerId:uuid,page:1,pageSize:10}],row:m=>({total:1,items:[{id:'contact',firstName:m,lastName:'Test',email:null,phone:null,privateNote:'never project'}]})}],expected:m=>({...customer(m),website:null,contactCount:1,contacts:[{id:'contact',firstName:m,lastName:'Test',email:null,phone:null}],sourceLink:{entityType:'customer',entityId:uuid,label:m,href:`/customers/${uuid}`}})},
);

const date=new Date('2025-06-01T12:00:00Z'),usage={cyan:1,magenta:2,yellow:3,black:4,white:5};
cases.push(
  {path:'/api/product-types',id:'catalog.product_types',input:{},repo:null,method:'selectProductTypes',args:[org],sql:{table:productTypes,name:'product_types',columns:['id','name','description','sortOrder','defaultStationKey','defaultStepKey','sendToProductionDefault','requiresPrepressOverride'],sort:['sort_order','name','id']},row:m=>[{id:uuid,name:m,sortOrder:0,description:null,defaultStationKey:null,defaultStepKey:null,sendToProductionDefault:false,requiresPrepressOverride:null}]},
  {path:'/api/mini-apps/ink-master/printers',id:'inkMaster.printers',input:{},repo:null,method:'selectCalculatorPrinters',args:[org],envelope:true,sql:{table:inkMasterPrinters,name:'ink_master_printers',sort:['"ink_master_printers"."created_at" asc','"ink_master_printers"."name" asc']},row:m=>[{id:uuid,name:m,containerSizeLiters:'1.25',restockTargetLiters:'4.5',createdAt:date,updatedAt:date}],expected:m=>[{id:uuid,name:m,containerSizeLiters:1.25,restockTargetLiters:4.5,createdAt:date.toISOString(),updatedAt:date.toISOString()}]},
  {path:'/api/mini-apps/ink-master/specs',id:'inkMaster.specs',input:{},repo:null,method:'selectCalculatorSpecs',args:[org],envelope:true,sql:{table:inkMasterSavedSpecs,name:'ink_master_saved_specs',sort:['"ink_master_saved_specs"."name" asc']},row:m=>[{id:uuid,name:m,usageMlPerSheetSide:usage,createdAt:date,updatedAt:date}],expected:m=>[{id:uuid,name:m,usageMlPerSheetSide:usage,createdAt:date.toISOString(),updatedAt:date.toISOString()}]},
  {path:'/api/ai/knowledge',id:'knowledge.list',input:{},repo:DrizzleAssistantKnowledgeRepository,method:'listDocuments',args:[{organizationId:org}],admin:true,row:m=>[{id:uuid,title:m}],then:[{repo:DrizzleAssistantKnowledgeRepository,method:'status',args:[org],row:()=>({count:1})}],expected:m=>({data:[{id:uuid,title:m}],status:{count:1}})},
);
export async function httpReadParity(app:express.Express,only?:string){
  const registry=staffOperationsFor(app),gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry});
  const router=express.Router();router.stack.push(...app._router.stack.filter((l:any)=>l.route||l.handle?.stack));
  const transport=express();transport.use(router); // same ordered Express routes and middleware; session deserialization is the fixture boundary
  let role='member',allowed=true;
  const membership=membershipFixture(userId,org,()=>({role,active:allowed})),dialect=new PgDialect();
  let queryFixture:((fields:any,table:any)=>any)|undefined;
  const select=mock.method(db,'select',(fields:any)=>({from:(table:any)=>queryFixture?.(fields,table)??membership(fields).from(table)}));
  const read=mock.method(registry,'read'),receipt=mock.method(registry,'readWithReceipt');
  function http(url:string,logged=true,requestedOrg=org){return new Promise<{status:number,body:any,path:string}>((resolve,reject)=>{const req:any=new IncomingMessage(new Socket());req.url=url;req.method='GET';req.headers={'x-organization-id':requestedOrg};req.user={id:userId,accountType:'STAFF',email:'staff@example.invalid'};req.isAuthenticated=()=>logged;
    const res:any=new ServerResponse(req);res.end=(chunk:any)=>{try{resolve({status:res.statusCode,body:JSON.parse(String(chunk)),path:req.route?.path});}catch(e){reject(e);}return res;};
    transport.handle(req,res,(e:any)=>reject(e??Error('unmatched request '+url)));});}
  function dispatch(id:string,input:any,permissions=resolveOrganizationRoleAuthority(role).grants){return gateway.execute({toolName:'application.dispatch',arguments:{operation:id,arguments:input},context:{scope:{organizationId:org,userId},actor:{userId,organizationRole:role,email:'staff@example.invalid'},permissions,conversationId:'coverage',correlationId:'coverage',context:{route:'/staff'},goal:'inspect'} as any});}
  const records=[];
  try{for(const f of cases.filter(f=>!only||f.id===only)){const transportKey='GET '+f.path,url=f.url??f.path.replace(':id',uuid),record:any={transport:transportKey,id:f.id,variant:f.variant??'single',fixture:url,repositoryMethod:f.method,expectedEffects:[f,...f.then??[]].map(s=>({method:s.method,args:s.args})),nativeInput:f.input,gatewayInput:f.gatewayInput??f.input,projection:f.browserExpected?'separate browser and gateway oracles':'shared DTO oracle',checks:[],passed:false};
    const calls:any[]=[],steps=[f,...f.then??[]];let marker='';
    const customerSearch=f.id==='customers.list'&&f.variant==='summary';
    const runSearchTransaction:typeof db.transaction=async(callback,settings)=>{
      assert.deepEqual(settings,{isolationLevel:'repeatable read',accessMode:'read only'});
      return callback({} as Parameters<typeof callback>[0]);
    };
    const transaction=customerSearch?mock.method(db,'transaction',runSearchTransaction):undefined;
    const methods=steps.filter(s=>s.repo).map(s=>mock.method(s.repo.prototype??s.repo,s.method,async(...args:any[])=>{
      if(customerSearch) {
        assert.equal(args.length,3);
        assert.equal(typeof args[2],'function');
        args[2]({customers:[uuid],links:[]});
        args=args.slice(0,2);
      }
      calls.push([s.method,clean(args)]);
      return s.row?s.row(marker):[{id:uuid,name:marker}];
    }));
    if(f.sql){const {table,name,columns,sort}=f.sql;
      queryFixture=(fields,actual)=>{if(actual!==table)return undefined;
        if(columns){assert.deepEqual(Object.keys(fields),columns);for(const col of columns)assert.equal(fields[col],table[col]);}else assert.equal(fields,undefined);
        return {where:(pred:any)=>{const q=dialect.sqlToQuery(pred);assert.equal(q.sql,`"${name}"."organization_id" = $1`);assert.deepEqual(q.params,[org]);return {orderBy:(...order:any[])=>{
          assert.deepEqual(order.map(v=>v.name??dialect.sqlToQuery(v).sql),sort);calls.push([f.method,[org]]);return Promise.resolve(f.row!(marker));}};}};};}
    try{
      for(const requestedRole of ['owner','admin','member','manager','employee']){role=requestedRole;allowed=true;calls.length=0;
        const r=read.mock.callCount(),g=receipt.mock.callCount(),transactionsBefore=transaction?.mock.callCount();marker=f.method+':'+role;
        const native=await http(url),nativeCalls=read.mock.calls.slice(r),nativeEffects=calls.splice(0),ai=await dispatch(f.id,f.gatewayInput??f.input);
        assert.equal(native.path,f.path);
        if(f.ownerOnly&&role!=='owner'||f.admin&&!['owner','admin'].includes(role)){assert.equal(native.status,403);assert.ok(['permission_denied','rejected','not_found'].includes(ai.status));assert.equal(calls.length+nativeEffects.length,0);assert.equal(nativeCalls.length,0,'HTTP guard must reject before dispatch');record.checks.push(role+' denied');continue;}
        assert.equal(native.status,200);assert.equal(ai.status,'succeeded');
         const returned=f.envelope?native.body.data:native.body,expected=(f.expected??f.row)?.(marker)??[{id:uuid,name:marker}];assert.deepEqual(returned,f.browserExpected?f.browserExpected(marker):expected);assert.deepEqual(clean(ai.result?.data),expected);
         if(f.id==='purchase_orders.detail')assert.deepEqual(ai.result?.provenance?.sourceLinks,[{entityId:uuid,label:marker,href:`/purchase-orders/${uuid}`}]);
         if(['purchase_orders.detail','purchase_orders.list','purchase_orders.search','purchase_orders.get'].includes(f.id))assert.doesNotMatch(JSON.stringify(ai),/paymentInstructions|futureField|PRIVATE|blind@example\.invalid|example\.invalid\/private/);
        const expectedCalls=steps.map(s=>[s.method,s.args]);assert.deepEqual(nativeEffects,expectedCalls);assert.deepEqual(calls,expectedCalls);assert.equal(nativeCalls.length,1);assert.equal(receipt.mock.calls.slice(g).length,1);
         if(transaction&&transactionsBefore!==undefined)assert.equal(transaction.mock.callCount()-transactionsBefore,2);
        for(const [i,call] of [nativeCalls[0],receipt.mock.calls[g]].entries()){const [id,a,input]=call.arguments;assert.equal(id,f.id);assert.deepEqual([a.userId,a.organizationId,a.organizationRole,a.email,a.permissions],[userId,org,role,'staff@example.invalid',resolveOrganizationRoleAuthority(role).grants]);assert.deepEqual(clean(input),i?(f.gatewayInput??f.input):f.input);}
        record.checks.push(role+' scope/input/result/repository');
      }
       if(f.id==='purchase_orders.detail'){
         const missingId='02cc49ab-e9df-4a4d-921e-c12dacff7172';
         methods[0].mock.mockImplementation(async(...args:any[])=>{assert.deepEqual(args,[org,missingId]);return undefined;});
         assert.equal((await http(`/api/purchase-orders/${missingId}`)).status,404);
         assert.equal((await dispatch(f.id,{purchaseOrderId:missingId})).status,'not_found');
         record.checks.push('absent PO yields native 404 and gateway not_found');
       }
       const transactionsBeforeDenial=transaction?.mock.callCount();
       role='owner';calls.length=0;allowed=false;assert.equal((await http(url)).status,403);allowed=true;assert.equal((await http(url,false)).status,401);
      assert.equal((await http(url,true,'other-org')).status,403);
      assert.equal((await dispatch(f.id,f.input,[])).status,'permission_denied');assert.equal((await dispatch(f.id,{...f.input,__unexpected:true})).status,'rejected');assert.equal(calls.length,0);
      assert.equal(transaction?.mock.callCount(),transactionsBeforeDenial);
      record.checks.push('tenant membership required','foreign organization header denied by actor-scoped membership query','session required','gateway permission required','strict unexpected field rejected');record.passed=true;
    }catch(e){record.error=String(e);}finally{allowed=true;queryFixture=undefined;transaction?.mock.restore();for(const m of methods)m.mock.restore();}records.push(record);
  }}finally{read.mock.restore();receipt.mock.restore();select.mock.restore();}return records;
}
