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
