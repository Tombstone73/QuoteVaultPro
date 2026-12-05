import { expect, jest, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { staffOperationsFor } from '../operations';

const line = (n: number, org = 'shop') => ({
  id: `line-${n}`, orderId: `order-${n}`, organizationId: org, orderState: 'open', orderStatus: 'new',
  orderCanceledAt: null, statusPillId: 'pill-new', statusPillKey: 'new', statusPillValue: 'New',
  workflowState: 'new', lifecycleStatus: 'new', lineItemRole: 'standalone', parentLineItemId: null,
  parentPriceMode: 'sum_children', valueCents: 100, customerId: 'buyer', jobLabel: 'Banner',
  orderNumber: String(n), dueDate: '2026-11-01', customerName: 'Example', lineDescription: null, poNumber: null,
});
const candidates = jest.fn(async () => [...Array.from({length:51}, (_, i) => line(i)), line(51, 'foreign'),
  {...line(52), orderState:'closed'}, {...line(53), jobLabel:'Sticker'}]);
jest.unstable_mockModule('../db', () => ({
  db: drizzle(async (query, params) => {
    if (query.includes('from "inbound_order_records"') && query.includes('count(*)')) return { rows:[[params.includes('shop') ? 3 : 12]] };
    if (query.includes('from "materials" left join "vendors"')) {
      const items = [['shop-paper','Paper','1','3','sheets',null],['shop-vinyl','Vinyl','2','3','rolls',null]];
      return {rows:params.includes('shop') ? items.slice(0,Number(params.at(-1))) : []};
    }
    return { rows: [] };
  }), pool: {}, hasQuoteAttachmentPagesTable: () => false, hasPageCountStatusColumn: () => false,
}));
jest.unstable_mockModule('../storage', () => ({ storage: {} }));
jest.unstable_mockModule('../services/activeProductionValueService', () => ({
  listActiveProductionValueCandidates: candidates,
  getActiveProductionValue: async (org: string) => ({totalCents:org === 'shop' ? 100 : 900,newCents:0,inProductionCents:org === 'shop' ? 100 : 900}),
}));
jest.unstable_mockModule('../services/operationalCountCoordinator', () => ({operationalCountCoordinator: {}}));

test('mounted dashboard HTTP and application.dispatch share scoped projections and finance eligibility', async () => {
  const {registerSystemRoutes} = await import('../routes/system.routes');
  const {registerOperationalSummaryRoutes} = await import('../routes/operationalSummary.routes');
  const {createCleanCapabilityGateway} = await import('../services/assistant/cleanCapabilityGateway');
  const app = express();
  const middleware = {
    isAuthenticated: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
      Object.assign(req, { user:{id:'reader'}, organizationId:'shop', orgRole:req.get('test-role') }); next();
    }, tenantContext: (_req: any, _res: any, next: express.NextFunction) => next(), isAdmin: () => {},
  };
  registerSystemRoutes(app, middleware);
  registerOperationalSummaryRoutes(app, middleware);
  const registry = staffOperationsFor(app), gateway = createCleanCapabilityGateway({vision:false, staffOperations:registry});
  const financeActor = {organizationId:'shop',userId:'reader',organizationRole:'admin',permissions:[]};
  const {receipt} = await registry.readWithReceipt('reports.dashboard.summary',financeActor,{});
  expect(receipt).not.toBeNull();
  await expect(registry.verifyReadReceipt('reports.dashboard.summary',financeActor,receipt)).resolves.toBeUndefined();
  await expect(registry.verifyReadReceipt('reports.dashboard.summary',{...financeActor,organizationRole:'employee'},receipt)).rejects.toThrow();
  const dispatch = (organizationRole: string, operation: string, args = {}) => {
    const actor = {organizationId:'shop', userId:'reader', organizationRole, permissions:['assistant.internal_staff']};
    return gateway.execute({toolName:'application.dispatch', arguments:{operation,arguments:args}, context:{scope:actor, actor, permissions:actor.permissions} as any});
  };
  const compare = async (role: string, path: string, id: string, args = {}) => {
    const response = await request(app).get(`/api/${path}`).set('test-role', role).query({...args, organizationId:'foreign'}).expect(200);
    const dispatched = await dispatch(role,id,args);
    expect(dispatched.status).toBe('succeeded');
    expect(dispatched.result?.data).toEqual(response.body.data);
    expect((await dispatch(role,id,{...args,organizationId:'foreign'})).status).toBe('rejected');
    return response.body.data;
  };
  for (const role of ['admin','employee']) {
    const summary = await compare(role,'dashboard/summary','reports.dashboard.summary');
    expect(summary.activeProductionValue).toEqual(role === 'admin' ? {totalCents:100,newCents:0,inProductionCents:100} : null);
    expect(summary.ordersPipeline.newOrders).toBe(0);
    expect(summary.criticalAlerts.overdueInvoices).toBe(role === 'admin' ? 0 : null);
    expect(await compare(role,'dashboard/low-inventory','reports.dashboard.low_inventory',{limit:1})).toEqual({items:[
      {id:'shop-paper',name:'Paper',currentQty:1,reorderThreshold:3,unit:'sheets',supplier:null},
    ]});
    const badges=await compare(role,'operational-summary','reports.operations.summary');
    expect(badges.inboundOrders).toBe(3);
    expect(await compare(role,'operational-summary','reports.operations.summary',{view:'attention'})).toMatchObject({waitingArtwork:null,readyForFulfillment:badges.fulfillment,waitingProof:badges.proofing,waitingPrepress:badges.prepress,activeProductionOverview:badges.overview});
  }
  const id = 'reports.dashboard.work_value', path = 'dashboard/work-value';
  await request(app).get(`/api/${path}`).set('test-role','employee').expect(403);
  expect((await dispatch('employee',id)).status).toBe('rejected');
  expect(candidates).not.toHaveBeenCalled();
  const page = await compare('admin',path,id,{page:2,status:'new',search:'Banner', customerId:'buyer'});
  expect(page.filtered).toEqual({count:51,valueCents:5100});
  expect(page.rows.map((row:{id:string}) => row.id)).toEqual(['order-50']);
  for (const args of [{page:0},{dateFrom:'2026-02-30'},{dateFrom:'2026-12-02',dateTo:'2026-12-01'}]) {
    await request(app).get(`/api/${path}`).set('test-role','admin').query(args).expect(400);
    expect((await dispatch('admin',id,args)).status).toBe('rejected');
  }
});
