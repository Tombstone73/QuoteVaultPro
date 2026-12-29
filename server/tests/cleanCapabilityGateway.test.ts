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

test('initial catalog uses current native availability and includes new registrations', async () => {
  const {StaffOperationRegistry, defineStaffRead} = await import('../operations');
  const {z} = await import('zod');
  const registry = new StaffOperationRegistry();
  let mayRead = false;
  let member = true;
  const membership = jest.fn(async () => member);
  registry.useMembershipCheck(membership);
  const available = jest.fn((i:number) => i!==25 || mayRead);
  const register = (i:number) => registry.register(defineStaffRead({id:`test.item${String(i).padStart(3,'0')}`,description:`Item ${i}`, transports:[{method:'GET',path:`/api/test/${i}`}],
    input:z.object({}).strict(),available:()=>available(i),authorize:()=>{},read:async()=>i}));
  for(let i=0;i<110;i++) register(i);
  const gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry});
  const staffContext={...context,actor:{...context.actor,organizationRole:'admin'}};
  expect((await gateway.initialCatalog!(staffContext)).map(op=>op.id)).not.toContain('test.item025');
  const obs=await gateway.execute({toolName:'application.discover',arguments:{offset:25,limit:2},context:staffContext});
  expect(obs.result?.data).toMatchObject({total:109,nextOffset:27});
  register(110);
  mayRead=true;
  const catalog=await gateway.initialCatalog!(staffContext);
  expect(catalog).toContainEqual(expect.objectContaining({id:'test.item025',kind:'read'}));
  expect(catalog).toContainEqual(expect.objectContaining({id:'test.item110',kind:'read'}));
  expect(catalog).toHaveLength(111);
  member=false;
  expect(await gateway.initialCatalog!(staffContext)).toEqual([]);
  expect(membership).toHaveBeenCalled();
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
      input:z.object({}).strict(),available,authorize:()=>{},read:async()=>null}));
  }
  const gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry});
  const staffContext={...context,actor:{...context.actor,organizationRole:'admin'}};
  const page=async (options:{includeSchemas?:boolean}={}) => (await gateway.execute({toolName:'application.discover',context:staffContext,arguments:{query:'DEMO/Receipts',limit:1,...options}})).result?.data;
  const compact = await page();
  expect(compact).toMatchObject({total:2,nextOffset:1,operations:[{name:'demo.alpha'}]});
  expect(compact).not.toMatchObject({operations:[{inputSchema:expect.anything()}]});
  await expect(page({includeSchemas:true})).resolves.toMatchObject({total:2,nextOffset:1,operations:[{name:'demo.alpha',inputSchema:{type:'object',additionalProperties:false}}]});
  visible=false;
  await expect(page({includeSchemas:true})).resolves.toEqual({total:0,nextOffset:null,operations:[]});
  member=false;
  await expect(page()).resolves.toEqual({total:0,nextOffset:null,operations:[]});
  expect(membership).toHaveBeenCalledTimes(4);
  expect(matching).toHaveBeenCalledTimes(3);
  expect(denied).toHaveBeenCalledTimes(3);
  expect(unrelated).not.toHaveBeenCalled();
});

test('a native read can dispatch after authorization even when its legacy receipt capture fails', async () => {
  const {StaffOperationRegistry, defineStaffRead} = await import('../operations');
  const {z} = await import('zod');
  const registry = new StaffOperationRegistry();
  const def = {id:'demo.verified',description:'Return a history-verifiable result',transports:[{method:'GET' as const,path:'/api/demo'}],
    input:z.object({}).strict(),available:()=>true,authorize:()=>{},read:()=>({value:42}),requiresHistory:true};
  expect(()=>registry.register(defineStaffRead(def))).toThrow('Missing history policy');
  registry.register(defineStaffRead({...def,evidence:{version:1,capture(){throw Error('No receipt');},reauthorize:async()=>false}}));
  const gateway = createCleanCapabilityGateway({vision:false,staffOperations:registry});
  const denied = await gateway.execute({toolName:'application.dispatch',arguments:{operation:def.id,arguments:{}},context:{...context,actor:{...context.actor,organizationRole:'admin'}}});
  expect(denied.status).toBe('succeeded');
  expect(denied.result?.data).toEqual({value:42});
});

test('an explicit inspection turn can read but cannot prepare a purchasing change', async () => {
  const {StaffOperationRegistry,defineStaffRead,defineStaffProtected}=await import('../operations');
  const {z}=await import('zod');
  const registry=new StaffOperationRegistry();
  const input=z.object({}).strict();
  const base={description:'Fixture',transports:[{method:'GET' as const,path:'/api/fixture'}],input,available:()=>true,authorize:()=>{}};
  registry.register(defineStaffRead({...base,id:'fixture.inspect',read:()=>({text:'Known value'})}));
  const preview=jest.fn(()=>({summary:'Would create a PO',details:{},revision:'1'}));
  registry.register(defineStaffProtected({...base,id:'fixture.prepare_po',version:'1',effects:['purchase_order.create'],preview,execute:()=>null}));
  const gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry});
  const scoped={...context,readOnly:true,actor:{...context.actor,organizationRole:'admin'}};
  expect(await gateway.execute({toolName:'application.dispatch',arguments:{operation:'fixture.inspect',arguments:{}},context:scoped})).toMatchObject({status:'succeeded',result:{data:{text:'Known value'}}});
  expect(await gateway.execute({toolName:'application.dispatch',arguments:{operation:'fixture.prepare_po',arguments:{}},context:scoped})).toMatchObject({status:'rejected'});
  expect(preview).not.toHaveBeenCalled();
});

test('an unexpected native preparation failure gives no invented input explanation', async () => {
  const {StaffOperationRegistry,defineStaffProtected}=await import('../operations');
  const {z}=await import('zod');
  const registry=new StaffOperationRegistry();
  registry.register(defineStaffProtected({id:'fixture.prepare_po_failure',version:'1',description:'Prepare a draft',
    transports:[{method:'POST',path:'/api/fixture/preparation'}],input:z.object({}).strict(),effects:['purchase_order.create'],
    available:()=>true,authorize:()=>{},preview:()=>{throw Object.assign(new Error('private source detail'),{code:'PREVIEW_FAILED'});},execute:()=>null}));
  const logged=jest.spyOn(console,'error').mockImplementation(()=>{});
  try {
    const gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry});
    const result=await gateway.execute({toolName:'application.dispatch',arguments:{operation:'fixture.prepare_po_failure',arguments:{}},
      context:{...context,actor:{...context.actor,organizationRole:'admin'}}});
    expect(result).toMatchObject({status:'failed', failureCode:'native_server_error',warning:expect.stringContaining('Support reference: turn')});
    expect(result.warning).not.toContain('inputs');
    expect(logged).toHaveBeenCalledWith('[AI_OPERATOR_NATIVE_PREVIEW_FAILED]',
      {operation:'fixture.prepare_po_failure',correlationId:'turn',stage:'preview',errorName:'Error',errorCode:'PREVIEW_FAILED'});
    expect(JSON.stringify(logged.mock.calls)).not.toContain('private source detail');
  } finally { logged.mockRestore(); }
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

test('a staff-supplied public link exposes the reader and unrelated destinations are refused', async () => {
  const gate = createCleanCapabilityGateway({vision:false});
  const staff = {...context,staffSuppliedUrls:['https://catalog.example/item']};
  expect(gate.catalog(staff).map(tool=>tool.name)).toContain('web.open');
  for (const denied of [{...staff,readOnly:true},{...staff,permissions:[]},{...staff,actor:{...staff.actor,userId:'other'}}]) {
    expect(gate.catalog(denied).map(tool=>tool.name)).not.toContain('web.open');
    expect((await gate.execute({toolName:'web.open',arguments:{url:staff.staffSuppliedUrls[0]},context:denied})).status).not.toBe('succeeded');
  }
  expect(await gate.execute({toolName:'web.open',arguments:{url:'https://unrelated.example'},context:staff})).toMatchObject({status:'rejected'});
});
