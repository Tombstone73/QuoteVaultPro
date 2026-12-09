import {test,expect,jest} from '@jest/globals';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {defineStaffRead,StaffOperationRegistry} from '../operations';

test('exact receipts persist only reviewed selectors and recheck native row authority and the dispatched projection',async()=>{
  const registry=new StaffOperationRegistry(), id=randomUUID(), actor={organizationId:randomUUID(),userId:randomUUID(),organizationRole:'member',permissions:[]};
  let allowed=true, amount=1;
  const read=jest.fn(async()=>({amount,hidden:'private-native-field'}));
  registry.register(defineStaffRead({id:'test.statement',description:'Statement view',transports:[{method:'GET',path:'/api/test/statement'}],
    input:z.object({id:z.string(),asOf:z.string(),view:z.enum(['monthly','weekly']),search:z.string().optional()}).strict(),
    pureReadFields:{id:'uuid',asOf:'date',view:['monthly','weekly']},available:()=>true,authorize:()=>{if(!allowed)throw Error('denied');},read,
    projectForDispatch:(_actor,value)=>({amount:(value as {amount:number}).amount})}));
  const args={id,asOf:'2026-12-05',view:'weekly'};
  const {receipt,data}=await registry.readWithReceipt('test.statement',actor,args);
  expect(data).toEqual({amount:1});expect(receipt?.projection.exact?.selectors).toEqual([args.asOf,id,1]);
  expect(JSON.stringify(receipt)).not.toMatch(/weekly|private-native-field/);
  await registry.verifyReadReceipt('test.statement',actor,receipt);
  for(const changes of [{id:'unrestricted-text'},{asOf:'another-secret'},{search:'opaque-secret'}]) {
    expect((await registry.readWithReceipt('test.statement',actor,{...args,...changes})).receipt).toBeNull();
  }
  amount++;await expect(registry.verifyReadReceipt('test.statement',actor,receipt)).rejects.toThrow();
  allowed=false;read.mockClear();await expect(registry.verifyReadReceipt('test.statement',actor,receipt)).rejects.toThrow();expect(read).not.toHaveBeenCalled();
});

test('GET and UUID inputs alone never opt browser handoffs into history execution',async()=>{
  const registry=new StaffOperationRegistry(), actor={organizationId:randomUUID(),userId:randomUUID(),organizationRole:'member',permissions:[]};
  const read=jest.fn(async()=>({href:'/authenticated-handoff'}));
  registry.register(defineStaffRead({id:'test.handoff',description:'Open browser',transports:[{method:'GET',path:'/api/test/handoff'}],input:z.object({id:z.string().uuid()}).strict(),available:()=>true,authorize:()=>{},read}));
  const {receipt}=await registry.readWithReceipt('test.handoff',actor,{id:randomUUID()});expect(receipt).toBeNull();
  await expect(registry.verifyReadReceipt('test.handoff',actor,receipt)).rejects.toThrow();expect(read).toHaveBeenCalledTimes(1);
});
