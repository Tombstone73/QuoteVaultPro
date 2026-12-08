import { expect, jest, test } from '@jest/globals';
import { z } from 'zod';
import type { AssistantOperatorTrustedContext } from '../services/assistant/operatorRuntime';

jest.unstable_mockModule('../db', () => ({ db: {}, pool: {}, hasQuoteAttachmentPagesTable: () => false, hasPageCountStatusColumn: () => false }));
const { StaffOperationRegistry, defineStaffProtected, defineStaffRead } = await import('../operations');
const { orderListContract } = await import('../operations/orders');
const { registerVendorDocumentOperation } = await import('../services/purchasing/vendorDocumentOperation');
const { createCleanCapabilityGateway } = await import('../services/assistant/cleanCapabilityGateway');
const { CleanAssistantOperatorRuntime } = await import('../services/assistant/cleanOperatorRuntime');
const { CleanAssistantOperatorDecisionProvider } = await import('../services/assistant/operatorDecisionProvider');
const { OpenAiCompatibleBugReviewProvider } = await import('../services/ai/providers/configuredProvider');

type Call = { name: string; args: Record<string, unknown> };
type Wire = { tools: {name: string}[]; input: {type?: string; output?: string}[] };
const scope = {organizationId:'wire-tenant', userId:'wire-staff'};
const context: AssistantOperatorTrustedContext = {
  scope, actor:{userId:scope.userId,email:null,organizationRole:'owner'}, permissions:['assistant.internal_staff'],
  goal:'Local wire fixture', conversationId:'wire-chat', correlationId:'wire-turn',
  context:{contextVersion:'v1',route:'/orders',pageTitle:'Orders',selectedRecordIds:[],activeFilters:[],capturedAt:'2026-12-07T00:00:00Z',unsavedChanges:false},
};
const registry = () => { const staff = new StaffOperationRegistry(); staff.useMembershipCheck(async a => a.organizationId===scope.organizationId && a.userId===scope.userId); return staff; };
const invoke = (name: string, args: Record<string, unknown>): Call => ({name,args});
const inspect = (operation: string) => invoke('application.inspect',{operation});
const dispatch = (operation: string, args: Record<string, unknown>) => invoke('application.dispatch',{operation,arguments:args});

async function capture(staff: ReturnType<typeof registry>, calls: Call[]) {
  const requests: Wire[]=[];
  const fetch=jest.spyOn(globalThis,'fetch').mockImplementation(async (url,options)=>{
    expect(String(url)).toBe('https://api.deepseek.com/responses');
    const body: Wire=JSON.parse(String(options?.body));
    const call=calls[requests.length];
    requests.push(body);
    const output=call ? [{type:'function_call',name:body.tools.find(t=>t.name.endsWith(call.name.replaceAll('.','_')))?.name,
      call_id:`wire-${requests.length}`,arguments:JSON.stringify(call.args)}] : [{type:'output_text',text:'Fixture complete.'}];
    return new Response(JSON.stringify({status:'completed',output}));
  });
  const trace=jest.spyOn(console,'info').mockImplementation(()=>{});
  try {
    const provider=new CleanAssistantOperatorDecisionProvider(scope.organizationId,new OpenAiCompatibleBugReviewProvider(),{
      resolveProvider:async()=>({enabled:true,provider:'openai_compatible',endpoint:'https://api.deepseek.com',model:'deepseek-v4-flash',apiKey:'synthetic',providerMode:'printershero_managed'} as const),
    });
    const runtime=new CleanAssistantOperatorRuntime(provider,createCleanCapabilityGateway({vision:false,staffOperations:staff}));
    const result=await runtime.run({goal:context.goal,taskId:'wire-task',trustedContext:context});
    expect(result.status).toBe('completed');
    expect(requests).toHaveLength(calls.length+1);
    return requests.slice(1).map(request=>JSON.parse(request.input.filter(i=>i.type==='function_call_output').at(-1)!.output!));
  } finally { fetch.mockRestore(); trace.mockRestore(); }
}

test('native ranked open-order discovery and amounts reach the DeepSeek Responses wire',async()=>{
  const staff=registry();
  const args={state:'open',sortBy:'total',sortDir:'desc',pageSize:1,view:'summary'};
  const read=jest.fn(async()=>({items:[{id:'fixture-order',orderNumber:'42',state:'open',total:'125.00'}],hasNext:true}));
  staff.register(orderListContract(read));
  const [discovery,reply]=await capture(staff,[invoke('application.discover',{query:'orders.list',limit:1}),dispatch('orders.list',args)]);
  const native=await staff.inspect('orders.list',{...scope,organizationRole:'owner',permissions:context.permissions});
  expect(discovery.data).toEqual({total:1,nextOffset:null,operations:[{name:'orders.list',kind:'read',description:native.description,inputSchema:native.inputSchema,
    inputGuidance:{state:expect.stringContaining('use open'),pageSize:expect.stringContaining('caps this at 20')}}]});
  expect(discovery.data.operations[0].inputSchema.properties).toMatchObject({sortDir:{enum:['asc','desc']},view:{const:'summary'}});
  const properties=discovery.data.operations[0].inputSchema.properties;
  expect(properties[properties.sortBy.$ref.split('/').at(-1)]).toMatchObject({type:'string'});
  expect(native.description).toContain('sortBy total, sortDir desc and pageSize');
  expect(read).toHaveBeenCalledWith(scope.organizationId,{...args,page:1},false);
  expect(reply.data).toMatchObject({hasNext:true,items:[{orderNumber:'42',total:'125.00'}]});
});

test('native vendor draft choices and nested rejection reach DeepSeek without running preview',async()=>{
  const staff=registry();
  const original=jest.fn(async()=>{throw Error('Must not resolve the original on invalid input');});
  registerVendorDocumentOperation(staff,original);
  for(const [id,data] of [['vendors.search',{vendors:[{id:'vendor-fixture',name:'Fixture vendor'}],nextPage:null}],
    ['purchase_orders.material_options',{materials:[{id:'material-fixture'}],nextPage:null}]] as const) {
    staff.register(defineStaffRead({id,description:'Fixture choices',transports:[{method:'GET',path:`/api/fixture/${id}`}],
      input:z.object({isActive:z.boolean().optional(),limit:z.number()}).strict(),available:()=>true,authorize:()=>{},read:()=>data}));
  }
  const operation='purchase_orders.apply_vendor_document';
  const [contract,rejection]=await capture(staff,[inspect(operation),dispatch(operation,{sourceId:'fixture-original',vendorId:'vendor-fixture',invoiceRef:'fixture-ref',
    target:{kind:'draft',data:{vendorId:'vendor-fixture',issueDate:'2026-12-07',lineItems:[{description:'Fixture line',quantityOrdered:0,unitCost:3}]}}})]);
  expect(contract.data.evidenceOmitted).toBeUndefined();
  expect(contract.data.inputGuidance).toMatchObject({
    'target.data.lineItems[].quantityOrdered':'Positive decimal quantity with up to two fractional digits.',
    'target.data.taxTotal':expect.stringContaining('Omit when the document does not supply tax'),
    'target.data.paymentMethod':expect.stringContaining('Omit unless the document or user establishes'),
    'target.data.relatedOrderId':expect.stringContaining('Optional'),
    'target.data.issueDate':expect.stringContaining('tracking draft'),
    documentDate:expect.stringContaining('filename'),
  });
  expect(contract.data).toMatchObject({confirmation:'GO after review',choices:{vendorId:{lookup:'vendors.search'},
    'target.data.lineItems[].materialId':{lookup:'purchase_orders.material_options'},'target.purchaseOrderId':{lookup:'purchase_orders.search'}}});
  expect(rejection).toMatchObject({status:'rejected',inputIssues:[{path:'target.data.lineItems.0.quantityOrdered',code:'custom',reason:'Quantity must be positive.'}]});
  expect(original).not.toHaveBeenCalled();
});

test('native provisional-tax rejection explains the nested condition on the DeepSeek wire',async()=>{
  const staff=registry();
  const original=jest.fn(async()=>{throw Error('Must not resolve the original on invalid input');});
  registerVendorDocumentOperation(staff,original);
  const [rejection]=await capture(staff,[dispatch('purchase_orders.apply_vendor_document',{
    sourceId:'fixture-original',vendorId:'vendor-fixture',invoiceRef:'fixture-ref',documentType:'order_confirmation',
    target:{kind:'draft',data:{vendorId:'vendor-fixture',issueDate:'2026-12-08',expectedTaxProvisional:true,
      lineItems:[{description:'Fixture line',quantityOrdered:3,unitCost:'86.89'}]}},
  })]);
  expect(rejection).toMatchObject({status:'rejected',inputIssues:[{path:'target.data',code:'custom',
    reason:expect.stringContaining('set taxTotal to 0')}]});
  expect(original).not.toHaveBeenCalled();
});

test('native payment-method rejection provides valid choices without asking for a method',async()=>{
  const staff=registry();
  registerVendorDocumentOperation(staff,async()=>{throw Error('Must not resolve the original on invalid input');});
  const [rejection]=await capture(staff,[dispatch('purchase_orders.apply_vendor_document',{
    sourceId:'fixture-original',vendorId:'vendor-fixture',invoiceRef:'fixture-ref',
    target:{kind:'draft',data:{vendorId:'vendor-fixture',issueDate:'2026-12-08',paymentMethod:'card details from PDF',
      lineItems:[{description:'Fixture line',quantityOrdered:3,unitCost:'86.89'}]}},
  })]);
  expect(rejection).toMatchObject({status:'rejected',inputIssues:expect.arrayContaining([{path:'target.data.paymentMethod',code:'custom',
    reason:expect.stringContaining('omit paymentMethod')}])});
});

test('unrelated protected operation advertises enum choices and returns safe validation reasons on the same wire',async()=>{
  const staff=registry();
  const preview=jest.fn(async()=>({summary:'Fixture',details:{},revision:'fixture'}));
  const execute=jest.fn(async()=>null);
  staff.register(defineStaffProtected({id:'fixture.set_label',description:'Set fixture label',version:'1',effects:['fixture.label'],
    transports:[{method:'POST',path:'/api/fixture/label'}],available:()=>true,authorize:()=>{},preview,execute,
    input:z.object({style:z.enum(['short','full'])}).strict()}));
  const [contract,rejection]=await capture(staff,[inspect('fixture.set_label'),dispatch('fixture.set_label',{style:'do-not-echo-fixture-value'})]);
  expect(contract.data.inputSchema.properties.style.enum).toEqual(['short','full']);
  expect(rejection.inputIssues).toEqual([{path:'style',code:'invalid_enum_value',reason:'Use one of: short, full.'}]);
  expect(JSON.stringify(rejection)).not.toContain('do-not-echo-fixture-value');
  expect(preview).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
});
