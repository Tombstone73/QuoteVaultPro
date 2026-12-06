import { expect, jest, test } from '@jest/globals';
import type { AssistantOperatorTrustedContext } from '../services/assistant/operatorRuntime';

jest.unstable_mockModule('../db', () => ({ db: {}, pool: {}, hasQuoteAttachmentPagesTable: () => false, hasPageCountStatusColumn: () => false }));
const { createCleanCapabilityGateway } = await import('../services/assistant/cleanCapabilityGateway');
const context = { permissions: ['assistant.internal_staff', 'catalog.read', 'finance.read', 'assistant.quotes.update_draft'], scope: { organizationId: 'one', userId: 'staff' }, actor: { userId: 'staff', email: null }, context: { route: '/quotes' }, goal: 'inspect', conversationId: 'conv', correlationId: 'turn' } as AssistantOperatorTrustedContext;

test.each(['application.discover','application.inspect','application.dispatch'])('%s refuses mismatched authenticated actor and conversation owner', async toolName => {
  const gateway = createCleanCapabilityGateway({vision:false});
  const observation = await gateway.execute({toolName, context:{...context,actor:{...context.actor,userId:'other'}}, arguments:toolName==='application.discover'?{}:{operation:'quotes.search',...(toolName==='application.dispatch'?{arguments:{}}:{})}});
  expect(observation).toMatchObject({status:'permission_denied'});
  expect(observation.result).toBeUndefined();
});

test('without mounted routes the generic doors have no business operations', async () => {
  const gateway = createCleanCapabilityGateway({ vision: false });
  expect(gateway.catalog().map(t => t.name)).toEqual(['application.discover', 'application.inspect', 'application.dispatch']);
  expect((await gateway.execute({toolName:'application.discover',arguments:{},context})).result?.data).toEqual({operations:[], total:0, nextOffset:null});
  for (const operation of ['quotes.search','orders.current_status','orders.prepare_create','analysis.run','vendors.get']) {
    expect((await gateway.execute({toolName:'application.inspect',arguments:{operation}, context})).status).toBe('rejected');
    expect((await gateway.execute({toolName:'application.dispatch',arguments:{operation, arguments:{}}, context})).status).toBe('rejected');
  }
});

test('discovery history covers only the returned page, regardless of catalog size', async () => {
  const {StaffOperationRegistry, defineStaffRead} = await import('../operations');
  const {verifyNativeHistory} = await import('../services/assistant/nativeHistoryAuthority');
  const {z} = await import('zod');
  const registry = new StaffOperationRegistry();
  let mayRead = true;
  let member = true;
  const membership = jest.fn(async () => member);
  registry.useMembershipCheck(membership);
  const available = jest.fn((i:number) => i!==25 || mayRead);
  const register = (i:number) => registry.register(defineStaffRead({id:`test.item${String(i).padStart(3,'0')}`,description:`Item ${i}`, transports:[{method:'GET',path:`/api/test/${i}`}],
    input:z.object({}).strict(),available:()=>available(i),authorize:()=>{},read:async()=>i,pureReadFields:{}}));
  for(let i=0;i<110;i++) register(i);
  const checks: import('@shared/assistantOperatorEvidence').NativeHistoryCheck[]=[];
  const gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry,recordHistoryCheck:check=>checks.push(check)});
  const staffContext={...context,actor:{...context.actor,organizationRole:'admin'}};
  const obs=await gateway.execute({toolName:'application.discover',arguments:{offset:25,limit:2},context:staffContext});
  expect(obs.result?.data).toMatchObject({total:110,nextOffset:27,operations:[{name:'test.item025'},{name:'test.item026'}]});
  expect(checks).toMatchObject([{kind:'catalogEntries',entries:[{id:'test.item025'},{id:'test.item026'}]}]);
  expect(available).toHaveBeenCalledTimes(110);
  const actor={...context.scope,organizationRole:'admin',permissions:context.permissions};
  const verify=()=>verifyNativeHistory(checks,{structuredCards:[]} as Parameters<typeof verifyNativeHistory>[1],actor,'conv',registry);
  register(110);
  membership.mockClear();
  available.mockClear();
  await expect(verify()).resolves.toBeUndefined();
  expect(membership.mock.calls).toEqual([[actor]]);
  expect(available.mock.calls).toEqual([[25],[26]]);
  mayRead=false;
  await expect(verify()).rejects.toThrow('no longer available');
  mayRead=true;
  member=false;
  available.mockClear();
  await expect(verify()).rejects.toThrow('no longer available');
  expect(available).not.toHaveBeenCalled();
  member=true;
  const page = checks[0];
  if (page.kind !== 'catalogEntries') throw new Error('Expected page evidence');
  page.entries[0].digest='0'.repeat(64);
  await expect(verify()).rejects.toThrow('no longer available');
});

test('targeted discovery checks only text matches, reauthorizing them before counting or paging', async () => {
  const {StaffOperationRegistry, defineStaffRead} = await import('../operations');
  const {z} = await import('zod');
  const registry = new StaffOperationRegistry();
  let member = true;
  const membership = jest.fn(async () => member);
  registry.useMembershipCheck(membership);
  let visible = true;
  const matching = jest.fn(() => visible), denied = jest.fn(() => false), unrelated = jest.fn(() => true);
  for (const [id, available] of [['demo.alpha', matching], ['demo.beta', matching], ['demo.hidden', denied], ['other.gamma', unrelated]] as const) {
    registry.register(defineStaffRead({id,description:'Find receipts',transports:[{method:'GET',path:`/api/${id}`}],
      input:z.object({}).strict(),available,authorize:()=>{},read:async()=>null,pureReadFields:{}}));
  }
  const gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry});
  const staffContext={...context,actor:{...context.actor,organizationRole:'admin'}};
  const page=async () => (await gateway.execute({toolName:'application.discover',context:staffContext,arguments:{query:'DEMO/Receipts',limit:1}})).result?.data;
  await expect(page()).resolves.toMatchObject({total:2,nextOffset:1,operations:[{name:'demo.alpha',inputSchema:{type:'object',additionalProperties:false}}]});
  visible=false;
  await expect(page()).resolves.toEqual({total:0,nextOffset:null,operations:[]});
  member=false;
  await expect(page()).resolves.toEqual({total:0,nextOffset:null,operations:[]});
  expect(membership).toHaveBeenCalledTimes(3);
  expect(matching).toHaveBeenCalledTimes(2);
  expect(denied).toHaveBeenCalledTimes(2);
  expect(unrelated).not.toHaveBeenCalled();
});

test('ordinary chat never offers or executes a native read lacking history support, even without an opt-in flag', async () => {
  const {StaffOperationRegistry, defineStaffRead} = await import('../operations');
  const {z} = await import('zod');
  const registry = new StaffOperationRegistry();
  const read = jest.fn(() => ({private:'never sent'}));
  registry.register(defineStaffRead({id:'demo.unverified',description:'Read fixture',transports:[{method:'GET',path:'/api/demo'}],input:z.object({}).strict(),available:()=>true,authorize:()=>{},read}));
  const checks:unknown[]=[];
  const gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry,recordHistoryCheck:check=>checks.push(check)});
  const staffContext={...context,actor:{...context.actor,organizationRole:'admin'}};
  const call=(toolName:string, args:Record<string,unknown>)=>gateway.execute({toolName,arguments:args,context:staffContext});
  expect((await call('application.discover',{})).result?.data).toMatchObject({operations:[],total:0});
  expect((await call('application.inspect',{operation:'demo.unverified'})).status).toBe('rejected');
  expect((await call('application.dispatch',{operation:'demo.unverified',arguments:{}})).status).toBe('rejected');
  expect(checks).not.toContainEqual({kind:'blocked'});
  expect(read).not.toHaveBeenCalled();
  await expect(registry.read('demo.unverified',{...context.scope,organizationRole:'admin',permissions:context.permissions},{})).resolves.toEqual({private:'never sent'});
});

test('answer-ready native reads cannot advertise themselves without a history policy or release an unreceipted result', async () => {
  const {StaffOperationRegistry, defineStaffRead} = await import('../operations');
  const {z} = await import('zod');
  const registry = new StaffOperationRegistry();
  const def = {id:'demo.verified',description:'Return a history-verifiable result',transports:[{method:'GET' as const,path:'/api/demo'}],
    input:z.object({}).strict(),available:()=>true,authorize:()=>{},read:()=>({value:42}),requiresHistory:true};
  expect(()=>registry.register(defineStaffRead(def))).toThrow('Missing history policy');
  registry.register(defineStaffRead({...def,evidence:{version:1,capture(){throw Error('No receipt');},reauthorize:async()=>false}}));
  const checks: unknown[] = [];
  const gateway = createCleanCapabilityGateway({vision:false,staffOperations:registry,recordHistoryCheck:check=>checks.push(check)});
  const denied = await gateway.execute({toolName:'application.dispatch',arguments:{operation:def.id,arguments:{}},context:{...context,actor:{...context.actor,organizationRole:'admin'}}});
  expect(denied.status).toBe('rejected');
  expect(denied.result).toBeUndefined();
  expect(checks).toEqual([]);
});

test('exclusions are not dispatch addresses; old attachments are not active evidence', async () => {
  const gateway = createCleanCapabilityGateway({ vision: true });
  const ctx = { ...context, permissions: [...context.permissions, 'assistant.production.update_job_status'], activeAttachmentIds: ['new-document'] };
  const call = (door: string, args: Record<string, unknown>) => gateway.execute({ toolName: door, arguments: args, context: ctx });
  const operation = 'production.complete_job';
  const found = (await call('application.discover', { query: operation })).result?.data as { operations: unknown[] };
  expect(found).not.toHaveProperty('unavailable');
  expect(found.operations).not.toContainEqual(expect.objectContaining({ name: operation }));
  expect((await call('application.dispatch', { operation, arguments: {} })).status).toBe('rejected');
  expect(await call('application.dispatch', { operation: 'attachments.inspect', arguments: { attachmentId: 'replaced-document' } })).toMatchObject({ status: 'rejected' });
});
