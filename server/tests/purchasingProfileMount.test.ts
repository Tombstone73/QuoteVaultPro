import { expect, jest, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { staffOperationsFor } from '../operations';

const id = '35b03cd4-9e19-476f-96fc-7ac7d6d993cb';
const profile = { id, name: 'Paper', email: null, phone: null, salesRepName: null, salesRepPhone: null, salesRepEmail: null,
  website: null, notes: null, leadTimeText: null, defaultLeadTimeDays: 3, paymentTerms: 'net_30', isActive: true, privateMarker: 'NEVER-PUBLISH' };
jest.unstable_mockModule('../db', () => ({ db: {}, pool: {}, hasQuoteAttachmentPagesTable: () => false, hasPageCountStatusColumn: () => false }));
jest.unstable_mockModule('../storage', () => ({ storage: { getVendorById: async (org: string, key: string) => org === 'my-org' && key === id ? profile : null } }));

test('procurement mounts the contract used by the authenticated route, operator, and narrower public bridge', async () => {
  const { registerProcurementRoutes } = await import('../routes/procurement.routes');
  const { createCleanCapabilityGateway } = await import('../services/assistant/cleanCapabilityGateway');
  const { createMcpAssistantReadBridge } = await import('../services/mcp/assistantReadBridge');
  const { vendorProfile } = await import('../services/purchasing/detailViews');
  const app = express(), staff = staffOperationsFor(app);
  const actor = { organizationId: 'my-org', userId: 'employee', email: null, organizationRole: 'employee', permissions: ['assistant.internal_staff'] };
  const pass: express.RequestHandler = (_req, _res, next) => next();
  registerProcurementRoutes(app, { isAuthenticated: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    Object.assign(req, { user: { id: actor.userId }, organizationId: actor.organizationId, orgRole: actor.organizationRole }); next();
  }, tenantContext: pass, isAdminOrOwner: pass });
  expect(staff.implementsRead(vendorProfile)).toBe(true);
  const http = await request(app).get(`/api/vendors/${id}?view=profile`).expect(200);
  const gateway = createCleanCapabilityGateway({ vision: false, staffOperations: staff });
  const names = (await gateway.listAuthorized(actor)).entries.map(e => e.name);
  expect(names.filter(name => name === 'vendors.get')).toHaveLength(1);
  expect(names).toContain('purchase_orders.get');
  const context = { scope: actor, actor, permissions: actor.permissions, conversationId: 'conv' } as any;
  const read = (id: string) => gateway.execute({ toolName: 'application.dispatch', arguments: { operation: 'vendors.get', arguments: { id } }, context });
  expect((await read(id)).result?.data).toEqual(http.body.data);
  expect(await read('absent')).toMatchObject({ status: 'not_found' });
  const mcp = createMcpAssistantReadBridge({}, staff);
  expect(mcp.discover(actor).capabilities.map(c => c.name)).toEqual(['vendors.get']);
  const owner = { ...actor, organizationRole: 'owner' };
  expect(mcp.discover(owner).capabilities.map(c => c.name).sort()).toEqual(['purchase_orders.get', 'vendors.get']);
  expect(await mcp.read(owner, 'vendors.get', { id })).toMatchObject({ status: 'succeeded', result: { data: http.body.data } });
  expect(await mcp.read({ ...owner, organizationId: 'other-org' }, 'vendors.get', { id })).toMatchObject({ status: 'not_found' });
  expect(await mcp.read(owner, 'vendors.detail', { vendorId: id })).toMatchObject({ status: 'rejected' });
  expect(JSON.stringify(http.body)).not.toContain('NEVER-PUBLISH');
  const empty = staffOperationsFor(express());
  expect(createMcpAssistantReadBridge({}, empty).discover(owner).capabilities).toEqual([]);
  expect((await createCleanCapabilityGateway({ vision:false, staffOperations: empty }).listAuthorized(actor)).entries.map(op => op.name)).not.toContain('vendors.get');
});

test('the report mount analyzes only the selected authorized saved table or the released chat observation', async () => {
  const {registerAiReportsRoutes} = await import('../routes/aiReports.routes');
  const {createCleanCapabilityGateway} = await import('../services/assistant/cleanCapabilityGateway');
  const now = new Date(), app = express();
  const definition = {version:'v1',title:'Monthly',audience:'private',timezone:'UTC',dataSnapshotAt:now.toISOString(),filters:{},sources:[],sections:[
    {kind:'table',title:'Totals', columns:[{key:'units',label:'Units'}],rows:[{units:3},{units:8}]}]};
  const pass: express.RequestHandler = (_req,_res,next) => next();
  registerAiReportsRoutes(app,{isAuthenticated:(req,_res,next) => {Object.assign(req,{user:{id:req.get('peer') || 'owner'},organizationId:'org',orgRole:'employee'}); next();}, tenantContext:pass},
    {repository:{get:async () => ({id,ownerUserId:'owner',definition,dataSnapshotAt:now,createdAt:now,updatedAt:now})} as any});
  const program = {operations:[{op:'summarize',metrics:[{as:'total',op:'sum',field:'units'}]}]};
  const url = `/api/ai-reports/${id}`;
  await request(app).get(url).set('peer','other').query({table:'0',program:JSON.stringify(program)}).expect(403);
  const http = await request(app).get(url).query({table:'0',program:JSON.stringify(program)}).expect(200);
  expect(http.body.data.summary).toEqual({total:11});
  const actor = {organizationId:'org',userId:'owner',organizationRole:'employee',permissions:['assistant.internal_staff']};
  const gateway = createCleanCapabilityGateway({vision:false,staffOperations:staffOperationsFor(app)});
  const dispatch = (toolName:string) => gateway.execute({toolName:'application.dispatch',arguments:{operation:'analysis.run',arguments:{purpose:'Analyze released rows',dataset:{toolName,source:'current_turn'},program}},
    context:{scope:actor,actor,permissions:actor.permissions,analysisObservations:[{toolName:'released',result:{data:[{units:5}]}}]} as any});
  expect(await dispatch('released')).toMatchObject({status:'succeeded',result:{data:{summary:{total:5}}}});
  expect(await dispatch('guessed')).toMatchObject({status:'rejected'});
});

test('summary pages keep native purchasing filters, stable page stride and a bounded projection', async () => {
  const {AccountingRepository}=await import('../storage/accounting.repo');
  const {registerProcurementRoutes}=await import('../routes/procurement.routes');
  const {createCleanCapabilityGateway}=await import('../services/assistant/cleanCapabilityGateway');
  const {createMcpAssistantReadBridge}=await import('../services/mcp/assistantReadBridge');
  const rows=[1,2,3,4,5].map(n=>({...profile,id:`35b03cd4-9e19-476f-96fc-7ac7d6d993c${n}`,name:`Vendor ${n}`,poNumber:`PO-${n}`,status:'issued',vendor:null,relatedOrder:null,issueDate:new Date('2026-01-01'),expectedDate:null,grandTotal:'10.00',itemSummary:'Paper'}));
  const page=(org:string,i:{page?:number;pageSize?:number;lookahead?:boolean}={})=>{
    const size=i.pageSize??20,offset=((i.page??1)-1)*size;
    return org==='org' ? rows.slice(offset,offset+size+(i.lookahead?1:0)) : [];
  };
  const vendors=jest.spyOn(AccountingRepository.prototype,'getVendors').mockImplementation(async(org,i,ids)=>(ids ? rows.filter(r=>org==='org' && ids.includes(r.id)) : page(org,i)) as never);
  const pos=jest.spyOn(AccountingRepository.prototype,'getPurchaseOrders').mockImplementation(async(org,i,ids)=>(ids ? rows.filter(r=>org==='org' && ids.includes(r.id)) : page(org,i)) as never);
  try {
    const app=express(), actor={organizationId:'org',userId:'staff',organizationRole:'owner',permissions:['assistant.internal_staff']};
    const auth:express.RequestHandler=(req,_res,next)=>{Object.assign(req,{organizationId:'org',orgRole:'owner',user:{id:'staff'}});next();};
    registerProcurementRoutes(app,{isAuthenticated:auth,tenantContext:auth,isAdminOrOwner:auth});
    const registry=staffOperationsFor(app), gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry});
    for(const [operation,path,key] of [['vendors.search','vendors','vendors'],['purchase_orders.search','purchase-orders','purchaseOrders']]) {
      const filters=operation==='vendors.search'?{search:'paper',isActive:true}:{status:'issued',vendorId:'v1'};
      for(const n of [1,2,3]) {
        const args={...filters,page:n,limit:2};
        const http=await request(app).get(`/api/${path}`).query({view:'summary',...args}).expect(200);
        expect(http.body.data[key].map((r:{id:string})=>r.id)).toEqual(rows.slice((n-1)*2,n*2).map(r=>r.id));
        expect(http.body.data.nextPage).toBe(n===3?null:n+1);
        const dispatch=(org:string)=>gateway.execute({toolName:'application.dispatch',arguments:{operation,arguments:args},context:{actor,permissions:actor.permissions,scope:{...actor,organizationId:org}} as any});
        expect((await dispatch('org')).result?.data).toEqual(http.body.data);
        expect((await dispatch('other')).result?.data).toMatchObject({[key]:[]});
        expect(JSON.stringify(http.body.data)).not.toContain('NEVER-PUBLISH');
        expect(operation==='vendors.search'?vendors:pos).toHaveBeenCalledWith('org',{...filters,page:n,pageSize:2,lookahead:true});
      }
      await request(app).get(`/api/${path}`).query({view:'summary',limit:21}).expect(400);
      expect(createMcpAssistantReadBridge({},registry).discover(actor).capabilities.map(c=>c.name)).not.toContain(operation);
      const {receipt}=await registry.readWithReceipt(operation,actor,{page:1,limit:2,search:'sensitive search'});
      expect(receipt?.projection.rows).toHaveLength(3);
      expect(JSON.stringify(receipt)).not.toContain('sensitive search');
      await registry.verifyReadReceipt(operation,actor,receipt);
      const removed=rows.splice(2,1)[0];
      await expect(registry.verifyReadReceipt(operation,actor,receipt)).rejects.toMatchObject({status:403});
      rows.splice(2,0,removed);
    }
  } finally {vendors.mockRestore();pos.mockRestore();}
});
