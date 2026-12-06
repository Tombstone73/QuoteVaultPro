import { afterAll, expect, test } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { eq,sql } from 'drizzle-orm';
import { organizations,users,customers,invoices,globalVariables,accountingSyncJobs,userOrganizations } from '@shared/schema';
import { db,pool } from '../db';
import { inspectQBImport,importQBInvoicesByIds } from '../quickbooksService';
import { StaffOperationRegistry } from '../operations';
import { registerQuickBooksControls } from '../operations/quickbooks';
import { fingerprint } from '../operations/readEvidence';
import { makeNativeOperationCard } from '../services/assistant/execution/nativeOperationReview';

afterAll(()=>pool.end());
test('checked source batch, numbering effects, local writes and completion receipt are indivisible',async()=>{
  const org=randomUUID(),user=randomUUID();
  await db.insert(organizations).values({id:org,name:'QB review fixture',slug:org});await db.insert(users).values({id:user});
  await db.insert(customers).values({organizationId:org,companyName:'Fixture',externalAccountingId:'customer'});
  const sources=[{Id:'42',DocNumber:'45291',CustomerRef:{value:'customer'},Balance:0,TotalAmt:200,TxnDate:'2026-01-01',CurrencyRef:{value:'USD'}}];
  const read=async()=>structuredClone(sources),s={organizationId:org,user,ids:['42'],mode:'historical' as const,modes:{}};
  const reviewed=await inspectQBImport(s,read);
  expect(reviewed.rows[0]).toMatchObject({balance:0,total:200,currency:'USD',classification:'historical',ar:'historical_closed',numbering:'45291'});
  const apply=(done:Parameters<typeof importQBInvoicesByIds>[6])=>importQBInvoicesByIds(org,s.ids,s.mode,user,{},reviewed.digest,done,read);
  for(const change of [{TotalAmt:201},{Balance:50},{DocNumber:'45292'},{CurrencyRef:{value:'EUR'}}]){
    const original=structuredClone(sources[0]);Object.assign(sources[0],change);
    await expect(apply(async()=>{throw Error('unexpected write');})).rejects.toThrow('review changed');sources[0]=original;
  }
  await expect(apply(async()=>{throw Error('receipt unavailable');})).rejects.toThrow('receipt unavailable');
  expect(await db.select().from(invoices).where(eq(invoices.organizationId,org))).toHaveLength(0);
  const result=await apply(async()=>{});expect(result).toMatchObject({created:1,numberingConflicts:0,stagedForReview:0,importedHistorical:1});
  expect((await db.select().from(invoices).where(eq(invoices.organizationId,org)))[0]).toMatchObject({total:'200.00',balanceDue:'0.00',historicalArState:'historical_closed'});
  await expect(apply(async()=>{})).rejects.toThrow('review changed');
  sources[0]={...sources[0],Id:'43',Balance:90};
  const open={...s,ids:['43'],mode:'open_ar' as const};
  const openReview=await inspectQBImport(open,read);
  expect(openReview.rows[0]).toMatchObject({ar:'historical_review_required',numbering:expect.stringContaining('1000')});
  await db.insert(globalVariables).values({organizationId:org,name:'next_invoice_number',value:'2050',category:'numbering'});
  await expect(importQBInvoicesByIds(org,open.ids,open.mode,user,{},openReview.digest,async()=>{},read)).rejects.toThrow('review changed');
  const fresh=await inspectQBImport(open,read);
  const staged=await importQBInvoicesByIds(org,open.ids,open.mode,user,{},fresh.digest,async()=>{},read);
  expect(staged).toMatchObject({created:1,stagedForReview:1,importedOpenAr:0});
});

test('a local-only edit invalidates the whole overwrite batch; the receipt and overwrites roll back together',async()=>{
  const org=randomUUID(),user=randomUUID(),customer=randomUUID(),other=randomUUID();
  await db.insert(organizations).values({id:org,name:'Local overwrite fixture',slug:org});await db.insert(users).values({id:user});
  await db.insert(customers).values([{id:customer,organizationId:org,companyName:'Mapped',externalAccountingId:'cq'},{id:other,organizationId:org,companyName:'Prior'}]);
  const sources=['A','B'].map((Id,i)=>({Id,DocNumber:String(2001+i),CustomerRef:{value:'cq'},Balance:50,TotalAmt:200,TxnDate:'2026-01-01',CurrencyRef:{value:'USD'}}));
  const local=await db.insert(invoices).values(sources.map((r,i)=>({organizationId:org,createdByUserId:user,customerId:other,qbInvoiceId:r.Id,externalAccountingId:r.Id,invoiceNumber:2001+i,importSource:'quickbooks',status:'paid',invoiceVersion:7,total:'150.00',tax:'3.00',amountPaid:'140.00',balanceDue:'10.00',qbImportBalanceDue:'15.00',historicalArState:'historical_closed'}))).returning();
  const read=async()=>structuredClone(sources),s={organizationId:org,user,ids:['A','B'],mode:'auto' as const,modes:{}};
  const review=()=>inspectQBImport(s,read),confirm=(digest:string,done:Parameters<typeof importQBInvoicesByIds>[6])=>importQBInvoicesByIds(org,s.ids,s.mode,user,{},digest,done,read);
  const first=await review();const details=first.rows[1].warnings.join('\n');
  for(const value of [local[1].id,other,customer,'total 150.00 -> 200.00','Paid 140.00 -> 150.00','local balance due 10.00 -> 0.00','Local invoice version 7'])expect(details).toContain(value);
  // Confirm the real GO card preserves both full overwrite disclosures from the stored inspection.
  process.env.QB_TOKEN_ENCRYPTION_KEY='offline-test';
  await db.insert(userOrganizations).values({organizationId:org,userId:user,role:'admin',isActive:true});
  const [reviewJob]=await db.insert(accountingSyncJobs).values({organizationId:org,provider:'quickbooks',resourceType:'invoices',direction:'pull',status:'synced',payloadJson:{kind:'qb_staff_v1',actor:user,operation:'inspect_import',result:{review:first},selection:fingerprint({ids:s.ids,mode:'auto',modes:{},skipped:0}),connection:fingerprint([null,null])}}).returning();
  const registry=new StaffOperationRegistry();registerQuickBooksControls(registry,async()=>'queue_only');
  const op='quickbooks.import_invoices',prepared=await registry.preview(op,{organizationId:org,userId:user,organizationRole:'admin',permissions:[]},{mode:'auto',quickBooksInvoiceIds:s.ids,reviewJobId:reviewJob.id,reviewDigest:first.digest});
  expect(makeNativeOperationCard(op,prepared)).toMatchObject({plan:{snapshot:{preview:{details:{review:first}}}}});
  const changes:Partial<typeof invoices.$inferInsert>[]=[{total:'155.00'},{subtotalCents:502},{amountPaid:'133.00'},{balanceDue:'17.00'},{qbImportBalanceDue:'18.00'},{invoiceVersion:8},{status:'billed'},{customerId:customer},{externalAccountingId:null},{historicalArState:'historical_review_required'}];
  const current=()=>db.select().from(invoices).where(eq(invoices.organizationId,org)).orderBy(invoices.invoiceNumber);
  for(const change of changes){
    const prior=await review();await db.update(invoices).set(change).where(eq(invoices.id,local[1].id));const edited=await current();
    await expect(confirm(prior.digest,async()=>{throw Error('unexpected completion');})).rejects.toThrow('review changed');
    expect(await current()).toEqual(edited);
  }
  const before=await current(),last=await review();
  await expect(confirm(last.digest,async()=>{
    // A second session cannot acquire the invoice lock before the receipt commits.
    await expect(db.transaction(tx=>tx.execute(sql`select id from invoices where id=${local[1].id} for update nowait`))).rejects.toThrow();
    throw Error('receipt failed');
  })).rejects.toThrow('receipt failed');
  expect(await current()).toEqual(before);
  const clean=await review();expect(await confirm(clean.digest,async()=>{})).toMatchObject({updated:2,stagedForReview:2});
  expect((await current())[1]).toMatchObject({total:'200.00',totalCents:20000,amountPaid:'150.00',balanceDue:'0.00',customerId:customer});
});
