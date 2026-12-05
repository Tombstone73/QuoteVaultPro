import { afterAll, expect, test } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { organizations,users,customers,invoices,globalVariables } from '@shared/schema';
import { db,pool } from '../db';
import { inspectQBImport,importQBInvoicesByIds } from '../quickbooksService';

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
