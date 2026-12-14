import { expect, jest, test } from '@jest/globals';
import express from 'express';
import { directPrintJobs, localBridgeAgents, orders, printerProfiles } from '@shared/schema';
import { staffOperationsFor } from '../operations';
import { withOperationalEventScope } from '../services/operationalDependencyEvents';

// Socket-free store for the single scoped fixture. PostgreSQL integration tests cover query predicates.
const jobs: any[] = [];
const agent = {id: 'agent', status: 'active', agentVersion: '1.0.32', knownWindowsQueues: ['A','B'],
  connectionHealth: {state: 'connected', reportedAt: new Date().toISOString()}};
const profile = {id: 'printer', displayName: 'Shop', windowsQueueName: 'A', supportedDocuments: ['production_item_label'],
  productionLabelWidthMm: 80, productionLabelHeightMm: 50 as number | null};
const order = {state: 'open', status: 'new', updatedAt: '2026-01-01 01:00:00.123456'};
const line = {orderLineItemId: 'line', description: 'Poster', quantity: 4};
const store = {
  transaction: (work: (tx: unknown) => Promise<unknown>) => work(store),
  select: () => ({from: (table: unknown) => {
    if (table === printerProfiles) return {leftJoin: () => ({where: () => [{profile, agent}]})};
    if (table === localBridgeAgents) return {where: () => [{tokenHash:'synthetic'}]};
    const rows = table === orders ? [order] : table === directPrintJobs ? jobs : null;
    if (!rows) throw new Error('Unexpected table');
    return {where: () => ({limit: () => rows})};
  }}),
  insert: (table: unknown) => { expect(table).toBe(directPrintJobs); return {values: (job: object) => ({onConflictDoNothing: () => ({returning: () => {
    jobs.push({...job, id: 'job', status:'queued'}); return jobs;
  }})})}; },
};
const wake = jest.fn(async () => ({published:true, attempts:1}));
jest.unstable_mockModule('../db', () => ({db: store}));
jest.unstable_mockModule('../services/printAgentWake', () => ({publishPrintAgentWake: wake}));
jest.unstable_mockModule('../services/orderTravelerSourceService', () => ({getOrderTravelerSource: async (org: string) => org === 'org' ? {orderNumber:'42', lineItems:[line]} : null}));
const {registerProductionItemLabelRoutes} = await import('../routes/productionItemLabels.routes');
const {validateClaimedProductionLabelDestination} = await import('../services/productionItemLabelService');

test('read, review, frozen writer, replay and bridge validation without a printer or socket', async () => {
  const app = express();
  registerProductionItemLabelRoutes(app, {isAuthenticated: jest.fn(), tenantContext: jest.fn(), assertInternalUser: () => true});
  const registry = staffOperationsFor(app), actor = {organizationId:'org',userId:'staff',organizationRole:'employee',permissions:['assistant.internal_staff']};
  const read = 'printing.item_labels.destinations', preview = 'printing.item_labels.preview', print = 'printing.item_labels.queue';
  const target = {orderId:'order'};
  expect(await registry.read(read, actor, target)).toMatchObject({source:{orderNumber:'42'}, destinations:[{queueName:'A'}]});
  profile.productionLabelHeightMm = null;
  try {
    expect(await registry.read(read, actor, target)).toMatchObject({
      destinations: [{ name: "Shop", media: null, needsProfileSetup: true, unavailableReason: "Set the production label width and height in Printer Settings." }],
    });
  } finally {
    profile.productionLabelHeightMm = 50;
  }
  await expect(registry.read(read, {...actor,organizationRole:'customer'}, target)).rejects.toMatchObject({status:403});
  await expect(registry.read(read, {...actor,organizationId:'other'}, target)).rejects.toMatchObject({status:404});
  const options = {mode:'description',scope:'line',lines:[{lineItemId:'line'}],fields:{orderNumber:true,lineNumber:true,description:true,dimensions:false}};
  const image = await registry.read(preview, actor, {...target,options,destination:{type:'printer',id:'printer'}}) as {previewFingerprint:string};
  const input = {...target, options, destinationId:'printer', confirmedLargeJob:false, requestKey:'key', previewFingerprint:image.previewFingerprint};
  const review = () => registry.preview(print, actor, input);
  const execute = (arg = input) => registry.execute(print, actor, arg, store as never);
  expect((await review()).preview.details).toMatchObject({agentId:'agent',labelCount:1,destination:{queueName:'A'}});
  for (const [record, key, value] of [[line,'quantity',10],[order,'state','closed'],[order,'updatedAt','2026-01-01 01:00:00.123457'],[profile,'windowsQueueName','B']] as const) {
    const fixture = record as Record<string, unknown>, original = fixture[key]; fixture[key] = value;
    await expect(review()).rejects.toMatchObject({status:409}); await expect(execute()).rejects.toMatchObject({status:409}); fixture[key] = original;
  }
  expect(jobs).toHaveLength(0); expect(wake).not.toHaveBeenCalled();
  await withOperationalEventScope(async () => { await expect(execute()).resolves.toMatchObject({duplicate:false}); expect(wake).not.toHaveBeenCalled(); });
  expect(await validateClaimedProductionLabelDestination(jobs[0])).toBe(true);
  profile.windowsQueueName = 'B'; expect(await validateClaimedProductionLabelDestination(jobs[0])).toBe(false);
  await expect(execute()).resolves.toMatchObject({id:'job',duplicate:true});
  await expect(execute({...input, confirmedLargeJob:true})).rejects.toMatchObject({status:409});
  expect(jobs).toHaveLength(1); expect(wake).toHaveBeenCalledTimes(1);
});

test('mounted staff HTTP handlers enforce trusted roles, matching keys, preview and replay', async () => {
  jobs.length = 0; wake.mockClear(); profile.windowsQueueName = 'A';
  const app = express(), base = '/api/orders/:orderId/production-item-labels';
  registerProductionItemLabelRoutes(app, {isAuthenticated: jest.fn(), tenantContext: jest.fn(), assertInternalUser: () => true});
  // Invoke the mounted application handler with an already authenticated request; do not bind a listener.
  const invoke = async (path: string, body: object, role = 'employee', key = 'http-key') => {
    const route = app._router.stack.find((layer: any) => layer.route?.path === path).route;
    const req = {organizationId:'org', orgRole:role, user:{id:'staff',role}, params:{orderId:'order'}, body, get:() => undefined, header:() => key};
    const res = {code:200, payload:null as any, setHeader:jest.fn(), status(code:number){this.code=code; return this;}, json(value:unknown){this.payload=value;return this;}};
    await route.stack.at(-1).handle(req,res); return res;
  };
  expect((await invoke(base, {}, 'customer')).code).toBe(403);
  expect((await invoke(base, {}, 'unmapped')).code).toBe(403);
  expect((await invoke(base, {}, 'employee')).payload.data.source.orderNumber).toBe('42');
  const options = {mode:'description',scope:'line',lines:[{lineItemId:'line'}],fields:{orderNumber:true,lineNumber:true,description:true,dimensions:false}};
  const response = await invoke(base+'/preview', {options,destination:{type:'printer',id:'printer'}});
  const input = {options, destinationId:'printer',requestKey:'http-key',previewFingerprint:response.payload.data.previewFingerprint,confirmedLargeJob:false};
  expect((await invoke(base+'/print',input,'employee','wrong')).code).toBe(400);
  expect(jobs).toHaveLength(0);
  expect((await invoke(base+'/print',input)).code).toBe(202);
  expect((await invoke(base+'/print',input)).code).toBe(200);
  expect(jobs).toHaveLength(1); expect(wake).toHaveBeenCalledTimes(1);
});
