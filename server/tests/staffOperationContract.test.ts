import express, { type Express } from 'express';
import request from 'supertest';
import { jest } from '@jest/globals';
import type { AssistantOperatorTrustedContext } from '../services/assistant/operatorRuntime';
import { z } from 'zod';
import { scopedReadEvidence } from '../operations/readEvidence';
import { defineStaffProtected, defineStaffRead, staffActorFromRequest, staffOperationsFor,
  type StaffOperationActor, type StaffOperationTransaction } from '../operations';

const owner: StaffOperationActor = { organizationId: 'north', userId: 'staff', organizationRole: 'owner', permissions: [] };
const member = { ...owner, organizationRole: 'member' };
const base = { id: 'sample.show', description: 'View one staff record',
  transports: [{ method: 'GET', path: '/api/sample/:id' }] as const,
  input: z.object({ id: z.string() }).strict(), available: (a: StaffOperationActor) => a.organizationRole === 'owner',
  authorize(a: StaffOperationActor, { id }: { id: string }) { if (id !== a.organizationId) throw new Error('Missing row'); } };

// A native module: no gateway imports or separate registration hook.
function mount(app: Express) {
  const registry = staffOperationsFor(app);
  registry.register(defineStaffRead({ ...base, choices: a => ({ ids: [a.organizationId] }), read: (a,input) => ({ id: input.id, by: a.userId }) }));
  app.get('/api/sample/:id', async (req, res, next) => {
    try { res.json(await registry.read(base.id, staffActorFromRequest(req), req.params)); } catch (err) { next(err); }
  });
}

test('a late native route is discoverable and callable through the existing gateway without another binding', async () => {
  jest.unstable_mockModule('../db', () => ({ db: {}, pool: {}, hasQuoteAttachmentPagesTable: () => false, hasPageCountStatusColumn: () => false }));
  const { createCleanCapabilityGateway } = await import('../services/assistant/cleanCapabilityGateway');
  const app = express();
  app.use((req, _res, next) => { req.user = { id: owner.userId }; req.organizationId = owner.organizationId; req.orgRole = 'owner'; next(); });
  const gateway = createCleanCapabilityGateway({ vision: false, staffOperations: staffOperationsFor(app) });
  mount(app);
  const context = { scope: { organizationId: owner.organizationId, userId: owner.userId }, actor: { userId: owner.userId, email: null, organizationRole: owner.organizationRole },
    permissions: ['assistant.internal_staff'], conversationId: 'conv', correlationId: 'turn', goal: 'Inspect sample', context: { route: '/' } } as AssistantOperatorTrustedContext;
  const discovery = await gateway.execute({ toolName: 'application.discover', arguments: { query: base.id }, context });
  expect(discovery.result?.data).toMatchObject({ operations: [{ name: base.id }] });
  const registry=staffOperationsFor(app);
  expect(await registry.readHistoryCoverage(owner)).toEqual({offered:[base.id],missingPolicy:[base.id]});
  expect(await registry.readHistoryCoverage(member)).toEqual({offered:[],missingPolicy:[]});
  const inspected = await gateway.execute({toolName:'application.inspect', arguments:{operation:base.id}, context});
  expect(inspected.result?.data).toMatchObject({name:base.id,inputSchema:{additionalProperties:false},choices:{ids:['north']}});
  const observation = await gateway.execute({ toolName: 'application.dispatch', arguments: { operation: base.id, arguments: { id: 'north' } }, context });
  const native = await request(app).get('/api/sample/north').expect(200);
  expect(native.body).toEqual({ by: owner.userId, id: 'north' });
  expect(observation.result?.data).toEqual(native.body);
  const denied = await gateway.execute({toolName:'application.dispatch', arguments:{operation:base.id,arguments:{id:'north'}},context:{...context,actor:{...context.actor,organizationRole:'member'}}});
  expect(denied.status).toBe('rejected');
  expect(denied.result).toBeUndefined();
  const invalid = await gateway.execute({ toolName: 'application.dispatch', arguments: { operation: base.id, arguments: { id: 9 } }, context });
  expect(invalid).toMatchObject({ status: 'rejected', validationIssuePaths: ['id'], validationIssueCodes: ['invalid_type'] });
});

test('shared availability is checked once per catalog but always rechecked at use', async () => {
  const registry = staffOperationsFor(express());
  let enabled = true;
  const policy = jest.fn(async (a: StaffOperationActor) => enabled && a.organizationRole === 'owner');
  for (const id of ['sample.first','sample.second']) registry.register(defineStaffRead({...base,id,available:policy,read:()=>true}));
  expect(await registry.discover(owner)).toHaveLength(2);
  expect(policy).toHaveBeenCalledTimes(1);
  expect(await registry.discover(member)).toEqual([]);
  enabled=false;
  await expect(registry.inspect('sample.first',owner)).rejects.toMatchObject({status:404});
  await expect(registry.read('sample.second',owner,{id:'north'})).rejects.toMatchObject({status:404});
  expect(await registry.discover(owner)).toEqual([]);
  expect(policy).toHaveBeenCalledTimes(5);
});

test('a new native read can reauthorize historical disclosure without an assistant registration', async () => {
  const { createCleanCapabilityGateway } = await import('../services/assistant/cleanCapabilityGateway');
  const { verifyNativeHistory } = await import('../services/assistant/nativeHistoryAuthority');
  const app=express(), registry=staffOperationsFor(app);
  const rowId='fed90ee8-2e10-4ac8-8047-ef29c43b6355';
  const actor={...owner,permissions:['assistant.internal_staff']};
  let membership=true, rowOwner=actor.userId, amount=15;
  registry.useMembershipCheck(async a=>membership && a.organizationId===actor.organizationId && a.userId===actor.userId);
  registry.register(defineStaffRead({...base,id:'sample.scoped',input:z.object({}).strict(),authorize:()=>{},
    read:a=>a.userId===rowOwner?[{id:rowId,amount}]:[],
    evidence:scopedReadEvidence({version:1,capture(){throw new Error('No legacy receipt');},reauthorize:async()=>false},
      result=>z.array(z.object({id:z.string().uuid()})).parse(result).map(row=>row.id),
      async a=>a.userId===rowOwner?[rowId]:[])}));
  const checks: import('@shared/assistantOperatorEvidence').NativeHistoryCheck[]=[];
  const gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry,recordHistoryCheck:check=>checks.push(check)});
  const result=await gateway.execute({toolName:'application.dispatch',arguments:{operation:'sample.scoped',arguments:{}},
    context:{scope:actor,actor,permissions:actor.permissions,conversationId:'fixture',correlationId:'turn',goal:'Read',context:{route:'/'}} as AssistantOperatorTrustedContext});
  expect(result.result?.data).toEqual([{id:rowId,amount:15}]);
  expect(checks).toHaveLength(1);
  const verify=(viewer=actor)=>verifyNativeHistory(checks,{structuredCards:[]} as Parameters<typeof verifyNativeHistory>[1],viewer,'fixture',registry);
  amount=20;
  await expect(verify()).resolves.toBeUndefined();
  await expect(verify({...actor,organizationId:'south'})).rejects.toThrow();
  rowOwner='other';
  await expect(verify()).rejects.toThrow();
  rowOwner=actor.userId; membership=false;
  await expect(verify()).rejects.toThrow();
});

test('receipt access without an explicit historical review policy still requires the exact preview', async () => {
  const registry = staffOperationsFor(express());
  let revision = 'before';
  const execute = jest.fn();
  registry.register(defineStaffProtected({...base, version:'1', effects:['Edit'], authorizeReceipt:()=>{},
    preview:()=>({revision,summary:'Edit',details:{}}), execute}));
  const snapshot = await registry.preview(base.id,owner,{id:'north'});
  await registry.authorizeCompletedReview(base.id,owner,snapshot);
  revision = 'after';
  await registry.authorizeReceipt(base.id,owner,snapshot);
  await expect(registry.authorizeCompletedReview(base.id,owner,snapshot)).rejects.toMatchObject({status:403});
  expect(execute).not.toHaveBeenCalled();
});

test('dispatch rejects a browser-only input before invoking the native reader', async () => {
  const registry = staffOperationsFor(express());
  const read = jest.fn(() => ({ id: 'north' }));
  registry.register(defineStaffRead({ ...base,
    input: base.input.extend({ browserFormat: z.literal('download').optional() }),
    dispatchInput: () => base.input, read }));
  const input = { id: 'north', browserFormat: 'download' };
  expect((await registry.inspect(base.id, owner)).inputSchema.properties).not.toHaveProperty('browserFormat');
  await expect(registry.readWithReceipt(base.id, owner, input)).rejects.toMatchObject({ status: 400 });
  expect(read).not.toHaveBeenCalled();
  await expect(registry.read(base.id, owner, input)).resolves.toEqual({ id: 'north' });
});

test.each([true, false])('native module registered once; consumer captured before mount: %s', async early => {
  const app = express();
  app.use((req, _res, next) => { req.user = { id: owner.userId }; req.organizationId = owner.organizationId; req.orgRole = 'owner'; next(); });
  const earlyConsumer = early ? staffOperationsFor(app) : undefined;
  mount(app);
  const consumer = earlyConsumer ?? staffOperationsFor(app);
  expect((await consumer.discover(owner)).map(x => x.id)).toEqual([base.id]);
  expect(consumer.coverage()).toEqual([{ id: base.id, transports: base.transports }]);
  expect(await consumer.inspect(base.id, owner)).toMatchObject({ inputSchema: { additionalProperties: false }, choices: { ids: ['north'] } });
  const native = await request(app).get('/api/sample/north').expect(200);
  expect(await consumer.read(base.id, owner, { id: 'north' })).toEqual(native.body);
  expect(await staffOperationsFor(express()).discover(owner)).toEqual([]);
  expect(() => mount(app)).toThrow('Duplicate');
});

test('inspect, discovery, row and argument checks fail closed', async () => {
  const app = express(); mount(app); const ops = staffOperationsFor(app);
  expect(await ops.discover(member)).toEqual([]);
  await expect(ops.inspect(base.id, member)).rejects.toMatchObject({ status: 404 });
  await expect(ops.read(base.id, member, {})).rejects.toMatchObject({ status: 404 });
  await expect(ops.discover({ ...owner, organizationRole: null })).rejects.toMatchObject({ status: 403 });
  await expect(ops.read(base.id, owner, { id: 'south' })).rejects.toThrow('Missing row');
  await expect(ops.read(base.id, owner, { id: 'north', organizationId: 'south' })).rejects.toMatchObject({ status: 400 });
  expect(() => ops.register(defineStaffRead({ ...base, id: 'unsafe', input: z.object({ id: z.string(), rows: z.array(z.object({})) }).strict(), read: () => null }))).toThrow('strict');
});

test('preview never executes; execution validates current row state inside the supplied transaction', async () => {
  const ops = staffOperationsFor(express());
  const tx = {} as StaffOperationTransaction;
  let open = true; let writes = 0;
  ops.register(defineStaffProtected({ ...base, id: 'sample.close', version: '1', effects: ['Close record'],
    transports: [{ method: 'POST', path: '/api/sample/:id/close' }],
    authorize(a, input, context) { base.authorize(a, input); if (context) expect(context).toBe(tx); if (!open) throw new Error('Already closed'); },
    preview(_a, input, context) { expect(context).toBe(tx); return { summary: 'Close record', details: { target: input.id, updated: new Date(0) }, revision: 'row-v4' }; },
    execute(_a, _input, context) { expect(context).toBe(tx); writes++; open = false; return writes; } }));
  const args = { id: 'north' };
  expect(await ops.preview('sample.close', owner, args, tx)).toEqual({ version: '1', effects: ['Close record'], revision: 'row-v4', input: args,
    preview: { summary: 'Close record', details: { target: 'north', updated: '1970-01-01T00:00:00.000Z' } } });
  expect(writes).toBe(0);
  await expect(ops.read('sample.close', owner, args)).rejects.toThrow('not a read');
  await expect(ops.execute('sample.close', owner, args, undefined!)).rejects.toThrow('transaction');
  await expect(ops.execute('sample.close', member, args, tx)).rejects.toMatchObject({ status: 404 });
  await ops.execute('sample.close', owner, args, tx);
  await expect(ops.execute('sample.close', owner, args, tx)).rejects.toThrow('Already closed');
  expect(writes).toBe(1);
});
