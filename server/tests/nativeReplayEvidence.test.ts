import {afterEach,expect,test} from '@jest/globals';
import {z} from 'zod';
import {defineStaffRead,StaffOperationRegistry} from '../operations';
import {nativeReplayEvidence} from '../operations/readEvidence';

const previousSecret=process.env.SESSION_SECRET;
afterEach(()=>{if(previousSecret===undefined) delete process.env.SESSION_SECRET; else process.env.SESSION_SECRET=previousSecret;});

test('native replay retains edited values and rejects lost fields, linked rows and authority',async()=>{
  process.env.SESSION_SECRET='disposable-native-replay-test-only';
  const registry=new StaffOperationRegistry();
  const actor={organizationId:'fixture-org',userId:'fixture-user',organizationRole:'admin',permissions:[]};
  let allowed=true, amount=12, linked=true, financial=true;
  const read=async()=>({id:'record-1',amount,
    ...(financial&&{financialTotal:amount}),links:linked?[{id:'linked-1',name:'Related'}]:[]});
  registry.useMembershipCheck(async()=>allowed);
  registry.register(defineStaffRead({id:'fixture.native',description:'Read native fixture',
    input:z.object({query:z.string()}).strict(),transports:[{method:'GET',path:'/api/fixture'}],
    available:()=>true,authorize:()=>{},read,
    evidence:nativeReplayEvidence('fixture.native',async()=>read())}));
  const receipt=(await registry.readWithReceipt('fixture.native',actor,{query:'private search'})).receipt;
  expect(receipt).not.toBeNull();
  expect(JSON.stringify(receipt)).not.toContain('private search');
  amount=19;
  await expect(registry.verifyReadReceipt('fixture.native',actor,receipt)).resolves.toBeUndefined();
  linked=false;
  await expect(registry.verifyReadReceipt('fixture.native',actor,receipt)).rejects.toThrow();
  linked=true;financial=false;
  await expect(registry.verifyReadReceipt('fixture.native',actor,receipt)).rejects.toThrow();
  financial=true;
  await expect(registry.verifyReadReceipt('fixture.native',{...actor,userId:'another'},receipt)).rejects.toThrow();
  allowed=false;
  await expect(registry.verifyReadReceipt('fixture.native',actor,receipt)).rejects.toThrow();
});
