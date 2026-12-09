import {expect,jest,test} from '@jest/globals';
import {StaffOperationRegistry} from '../operations';

jest.unstable_mockModule('../db',()=>({db:{},pool:{},hasQuoteAttachmentPagesTable:()=>false,hasPageCountStatusColumn:()=>false}));

test('the commercial editor advertises and enforces the same field policy for the current actor',async()=>{
  const {orderCommercialHeaderOperation}=await import('../operations/orderCommercialHeader');
  const op=orderCommercialHeaderOperation(async()=>({})),registry=new StaffOperationRegistry();
  registry.register(op);
  const actor={organizationId:'shop',userId:'user',organizationRole:'employee',permissions:[]};
  const fields=async(role:string)=>(await registry.inspect(op.id,{...actor,organizationRole:role})).inputSchema as {properties:{changes:{properties:Record<string,unknown>}}};
  const employee=(await fields('employee')).properties.changes.properties;
  expect(employee).toHaveProperty('taxOverrideMode');
  expect(employee).not.toHaveProperty('discount');
  expect(employee).not.toHaveProperty('billingReadyPolicy');
  expect((await fields('admin')).properties.changes.properties).toHaveProperty('discount');
  const args={orderId:'order',changes:{discount:2}};
  await expect(registry.preview(op.id,actor,args)).rejects.toMatchObject({status:403});
  await expect(registry.execute(op.id,actor,args,{} as never)).rejects.toMatchObject({status:403});
});
