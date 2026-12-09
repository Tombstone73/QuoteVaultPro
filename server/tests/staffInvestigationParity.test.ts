import { afterEach, expect, jest, test } from '@jest/globals';
import express from 'express';
import { staffOperationsFor } from '../operations';

const sessionSecret = process.env.SESSION_SECRET;
afterEach(() => {
  if (sessionSecret === undefined) delete process.env.SESSION_SECRET;
  else process.env.SESSION_SECRET = sessionSecret;
});

jest.unstable_mockModule('../db',()=>({db:{select:()=>({from:()=>({where:()=>({orderBy:async()=>[],limit:async()=>[]})})})},pool:{},hasQuoteAttachmentPagesTable:()=>false,hasPageCountStatusColumn:()=>false}));
jest.unstable_mockModule('../services/shipmentTrackingService',()=>({loadOrderTrackingSummaries:async()=>new Map(),projectOrderShipmentTracking:async(_org:string,rows:unknown[])=>rows,loadShipmentTrackingSources:async()=>[]}));
test('ordinary investigation uses the same native header/list/detail, not interchangeable row predicates',async()=>{
  const { registerQuoteRoutes } = await import('../routes/quotes.routes');
  const { registerSearchRoutes } = await import('../routes/search.routes');
  const { registerTimelineRoutes } = await import('../routes/timeline.routes');
  const { createCleanCapabilityGateway } = await import('../services/assistant/cleanCapabilityGateway');
  const { storage } = await import('../storage');
  const app=express(), next:express.RequestHandler=(_req,_res,n)=>n();
  registerQuoteRoutes(app,{isAuthenticated:next,tenantContext:next,isAdmin:next});
  registerSearchRoutes(app,{isAuthenticated:next,tenantContext:next});
  registerTimelineRoutes(app,{isAuthenticated:next,tenantContext:next,isOwner:next});
  const native=staffOperationsFor(app),gateway=createCleanCapabilityGateway({vision:false,staffOperations:native});
  const rows=[{id:'own',quoteNumber:'1001',userId:'u'},{id:'other',quoteNumber:'1002',userId:'v'}];
  jest.spyOn(storage,'getUserQuotesPaginated').mockImplementation(async(org,user,filter)=>({items:org==='org'?rows.filter(q=>filter?.userRole==='owner'||q.userId===user):[]}) as any);
  jest.spyOn(storage,'getAllQuotes').mockImplementation(async org=>(org==='org'?rows:[]) as any);
  jest.spyOn(storage,'getAllCustomers').mockResolvedValue([]);
  jest.spyOn(storage,'getAllContacts').mockResolvedValue([]);
  jest.spyOn(storage,'getAllOrders').mockResolvedValue([]);
  const load=jest.spyOn(storage,'getQuoteById').mockResolvedValue(undefined);
  const dispatch=(operation:string,args:Record<string,unknown>,org='org',role='member')=>gateway.execute({toolName:'application.dispatch',arguments:{operation,arguments:args},context:{scope:{organizationId:org,userId:'u'},actor:{userId:'u',organizationRole:role},permissions:['assistant.internal_staff'],conversationId:'c',correlationId:'t',context:{route:'/quotes'},goal:'inspect'} as any});
  const ui=async(path:string,query:Record<string,string>,org='org',role='member')=>{
    const layer=app._router.stack.find((s:any)=>s.route?.path===path && s.route.methods.get);
    const response={code:200,body:undefined as any,json(value:any){this.body=value;return this},status(code:number){this.code=code;return this}};
    await layer.route.stack.at(-1).handle({user:{id:'u'},actorOrgRole:role,organizationId:org,get:()=>undefined,query,params:{id:'other'}},response);
    return response;
  };
  for(const [org,role,expected] of [['org','member',['own']],['org','owner',['own','other']],['else','owner',[]]] as const){
    const browser=await ui('/api/quotes',{page:'1',pageSize:'8',search:'10'},org,role);
    expect(browser.body.items.map((q:any)=>q.id)).toEqual(expected);
    const search=await dispatch('investigation.search',{query:'10',resourceTypes:['quote']},org,role);
    expect((search.result?.data as any).matches.map((m:any)=>m.resource.id)).toEqual(expected);
  }
  const header=await ui('/api/search',{q:'10'});
  expect(header.body.quotes.map((q:any)=>q.id)).toEqual(['own','other']);
  expect((await dispatch('search.global',{query:'10'})).result?.data).toEqual(header.body);
  expect(await native.inspect('investigation.search',{organizationId:'org',userId:'u',organizationRole:'member',permissions:[]})).toMatchObject({choices:{resourceTypes:['quote']}});
  expect((await ui('/api/timeline',{quoteId:'other'},'else')).code).toBe(404);
  expect((await dispatch('investigation.history',{resource:{type:'quote',id:'other'}},'else')).status).not.toBe('succeeded');
  expect((await ui('/api/quotes/:id',{})).code).toBe(404);
  for(const operation of ['investigation.get','investigation.related']){
    expect((await dispatch(operation,{resource:{type:'quote',id:'other'}})).status).not.toBe('succeeded');
    expect(load).toHaveBeenLastCalledWith('org','other','u');
  }
  expect((await ui('/api/search',{q:'10'},'org','customer')).code).toBe(403);
  expect((await dispatch('search.global',{query:'10'},'org','customer')).status).not.toBe('succeeded');
  expect((await dispatch('investigation.search',{query:'10',organizationId:'other'})).status).toBe('rejected');
  jest.restoreAllMocks();
});

test('linked native workspace evidence has exact job state, no file capability, and does not confer protected financial document access',async()=>{
  process.env.SESSION_SECRET = 'isolated-investigation-receipt-fixture';
  const {registerFulfillmentRoutes}=await import('../routes/fulfillment.routes');
  const {registerProcurementRoutes}=await import('../routes/procurement.routes');
  const {registerSearchRoutes}=await import('../routes/search.routes');
  const {createCleanCapabilityGateway}=await import('../services/assistant/cleanCapabilityGateway');
  const {canonicalFulfillmentOperations:fulfillment}=await import('../services/fulfillment/canonicalFulfillmentOperations');
  const app=express(),next:express.RequestHandler=(_req,_res,n)=>n(),orderId='3cd2e462-1e73-4f73-a083-88db0e7d2546';
  const protectedDocument= 'purchase_orders.vendor_documents';
  registerFulfillmentRoutes(app,{isAuthenticated:next,tenantContext:next,requireOrgOwnerAdmin:next});
  registerProcurementRoutes(app,{isAuthenticated:next,tenantContext:next,isAdminOrOwner:next});
  registerSearchRoutes(app,{isAuthenticated:next,tenantContext:next});
  const native=staffOperationsFor(app),gateway=createCleanCapabilityGateway({vision:false,staffOperations:native});
  const req={organizationId:'org',actorOrgRole:'member',user:{id:'staff'},params:{orderId,id:'po'},get:()=>undefined};
  const call=(op:string,args:any,org='org',role='member',door='application.dispatch')=>gateway.execute({toolName:door,arguments:door==='application.inspect'?{operation:op}:{operation:op,arguments:args},context:{scope:{organizationId:org,userId:'staff'},actor:{userId:'staff',organizationRole:role},permissions:['assistant.internal_staff'],context:{route:'/fulfillment'},goal:'inspect',conversationId:'c',correlationId:'t'} as any});
  const w={orderId,orderNumber:'1002',pickupHandoffs:[],events:[],shipments:[],lineItems:[{id:'line',description:'Banner',quantity:2,production:{status:'queued'},artwork:[{id:'art',fileName:'banner.pdf',fileUrl:'hidden-storage',role:'final'}]}],productionSummary:[{id:'job',lineItemId:'line',status:'in_progress',stationKey:'flatbed',stepKey:'print'}]};
  jest.spyOn(fulfillment,'getOrderDetail').mockImplementation(async (org,key)=>{if(org!=='org'||key!==orderId)throw Error('not found');return w as any;});
  async function ui(path:string){const layer=app._router.stack.find((s:any)=>s.route?.path===path && s.route.methods.get);const res={code:200,body:{} as any,status(c:number){this.code=c;return this},json(x:any){this.body=x;return this}};await layer.route.stack.at(-1).handle(req,res);return res;}
  expect((await ui('/api/fulfillment/orders/:orderId')).body.data.productionSummary).toEqual(w.productionSummary);
  const links=await call('investigation.related',{resource:{type:'order_line',id:'line',orderId},relationships:['has_production_job']});
  expect(links.result?.data).toMatchObject({edges:[{from:{id:'line'},to:{type:'production_job',id:'job',orderId}}]});
  expect((await call('investigation.get',{resource:{type:'production_job',id:'job',orderId}})).result?.data).toMatchObject({snapshot:{status:'in_progress',station:'flatbed',step:'print',line:{id:'line'}}});
  const durableJobId='ba743eb2-7a06-4b02-a10b-6ed1190533bd';
  w.productionSummary.push({...w.productionSummary[0],id:durableJobId});
  const actor={organizationId:'org',userId:'staff',organizationRole:'member',permissions:['assistant.internal_staff']};
  const related=await native.readWithReceipt('investigation.related',actor,{resource:{type:'order_line',id:'line',orderId},relationships:['has_production_job']});
  expect(related.receipt?.projection).toMatchObject({rows:[],sealedPreview:expect.any(String)});
  await expect(native.verifyReadReceipt('investigation.related',actor,related.receipt)).resolves.toBeUndefined();
  await expect(native.verifyReadReceipt('investigation.related',{...actor,organizationId:'other'},related.receipt)).rejects.toMatchObject({status:403});
  const captured=await native.readWithReceipt('investigation.get',actor,{resource:{type:'production_job',id:durableJobId,orderId}});
  expect(captured.receipt).not.toBeNull();
  await expect(native.verifyReadReceipt('investigation.get',actor,captured.receipt)).resolves.toBeUndefined();
  w.productionSummary[1].status='paused';
  await expect(native.verifyReadReceipt('investigation.get',actor,captured.receipt)).rejects.toMatchObject({status:403});
  w.productionSummary.splice(0,1);
  await expect(native.verifyReadReceipt('investigation.related',actor,related.receipt)).rejects.toMatchObject({status:403});
  w.productionSummary.unshift({id:'job',lineItemId:'line',status:'in_progress',stationKey:'flatbed',stepKey:'print'});
  expect((await call('investigation.get',{resource:{type:'production_job',id:'job',orderId}},'other')).result?.data).toBeUndefined();
  const artwork=await call('investigation.get',{resource:{type:'artwork',id:'art',orderId}});
  expect(artwork.result?.data).toMatchObject({snapshot:{filename:'banner.pdf'}});expect(JSON.stringify(artwork)).not.toContain('hidden-storage');
  expect((await ui('/api/purchase-orders/:id/vendor-documents')).code).toBeGreaterThanOrEqual(400);
  expect((await call(protectedDocument,{purchaseOrderId:'po'})).status).not.toBe('succeeded');
  expect((await call(protectedDocument,{},'org','owner','application.inspect')).status).toBe('succeeded');
  expect((await call('investigation.get',{resource:{type:'vendor_document',id:'po'}})).status).toBe('rejected');
  expect(native.coverage().filter(x=>x.id.startsWith('investigation.')).every(x=>x.transports.length===0)).toBe(true);
  jest.restoreAllMocks();
});
