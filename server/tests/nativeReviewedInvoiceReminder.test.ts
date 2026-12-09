import {beforeAll,beforeEach,expect,jest,test} from '@jest/globals';
import {fingerprint} from '../operations/readEvidence';
import {StaffOperationRegistry} from '../operations';

const org='shop',id='invoice',email='billing@example.test';
const actor={organizationId:org,userId:'user',organizationRole:'owner',permissions:[]};
const state={invoiceId:id,recipient:email,copy:null,pdfSha256:'abc',subject:'Reminder',html:'Invoice details',reminderNumber:1};
const sender={connected:true,connectedEmail:'sender@example.test'};
const execute=jest.fn<(...args:any[])=>Promise<any>>(),review=jest.fn<(...args:any[])=>Promise<any>>(),send=jest.fn<(...args:any[])=>Promise<any>>(),provider=jest.fn<(...args:any[])=>Promise<any>>();
jest.unstable_mockModule('../db',()=>({db:{execute}}));
jest.unstable_mockModule('../invoiceReminderService',()=>({getInvoiceReminderPreviewForOrg:async()=>({settings:{enabled:true},eligible:[{invoiceId:id}]})}));
jest.unstable_mockModule('../invoiceReminderJob',()=>({makeDefaultDeps:()=>({sendEmail:provider}),reviewManualReminder:review,sendManualInvoiceReminder:send}));
jest.unstable_mockModule('../operations/organizationEmail',()=>({activeEmailActor:async()=>true,emailConnectionState:async()=>sender,emailAdmin:(a:any)=>a.organizationRole==='owner'}));
let worker:typeof import('../operations/invoiceReminders').deliverReviewedReminder;
const registry=new StaffOperationRegistry();
beforeAll(async()=>{const mod=await import('../operations/invoiceReminders');worker=mod.deliverReviewedReminder;registry.register(mod.queueReminderRun);registry.register(mod.queueReminder);});
beforeEach(()=>{jest.clearAllMocks();execute.mockReset();review.mockResolvedValue(state);});
const job={id:'job',organization_id:org,related_id:id,to_address:email,reviewed_mail:{actorId:'user',role:'owner',email:null,scheduled:false,revision:fingerprint([state,sender,false])}};
test('review-only run includes exact recipient and PDF, stages once with no provider call',async()=>{
  const tx={execute:jest.fn<(...args:any[])=>Promise<any>>().mockResolvedValueOnce({rows:[{id:'job'}]}).mockResolvedValueOnce({rows:[]})};
  const prepared=await registry.preview('invoices.runReminders',actor,{},tx as any);expect(prepared.preview.details.deliveries).toEqual([{...state,from:sender.connectedEmail}]);expect(tx.execute).not.toHaveBeenCalled();
  expect(await registry.execute('invoices.runReminders',actor,{},tx as any)).toMatchObject({queued:1});await expect(registry.execute('invoices.runReminders',actor,{},tx as any)).rejects.toThrow('already');expect(provider).not.toHaveBeenCalled();
});
test('worker rejects drift before submission',async()=>{
  execute.mockResolvedValueOnce({rows:[job]}).mockResolvedValueOnce({rows:[]});send.mockImplementation(async opts=>{opts.verifyPrepared({...state,pdfSha256:'changed'});await opts.deps.sendEmail(org,{to:email});return {success:true};});
  expect(await worker()).toBe(true);expect(provider).not.toHaveBeenCalled();expect(execute).toHaveBeenCalledTimes(2);
});
test('worker fences a submitted mail; uncertain receipt is never automatically replayed',async()=>{
  execute.mockResolvedValueOnce({rows:[job]}).mockResolvedValueOnce({rows:[{id:'job'}]}).mockResolvedValueOnce({rows:[]}).mockResolvedValueOnce({rows:[]});
  provider.mockImplementationOnce(async(_org,mail)=>{await mail.beforeProviderSubmission();throw new Error('receipt lost');});
  send.mockImplementation(async opts=>{opts.verifyPrepared(state);await opts.deps.sendEmail(org,{to:email});return {success:true};});
  expect(await worker()).toBe(true);expect(await worker()).toBe(false);expect(provider).toHaveBeenCalledTimes(1);
});
