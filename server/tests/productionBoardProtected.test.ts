import { beforeAll, beforeEach, expect, jest, test } from '@jest/globals';
import express from 'express';
import { PgDialect } from 'drizzle-orm/pg-core';
import { orderLineItems, orders, productionEvents, productionJobs, productionRunMembers } from '@shared/schema';
import { staffOperationsFor } from '../operations';

const actor={organizationId:'org',userId:'staff',organizationRole:'employee',permissions:[]};
const makeJob=(id:string)=>({id,organizationId:'org',lineItemId:`line-${id}`,orderId:'order',stationKey:'roll',station:'roll',status:'queued',updatedAt:new Date(0),stepKey:'queued',assignedPrinterName:null});
let jobs=[makeJob('a'),makeJob('b')], events:any[]=[],failOnSecond=false;
function select(fields?:Record<string,unknown>){let table:unknown, params:unknown[]=[]; const q:any={from:(t:unknown)=>{table=t;return q;},where:(p:any)=>{params=new PgDialect().sqlToQuery(p).params;return q;},innerJoin:()=>q,orderBy:()=>q,for:()=>q,limit:()=>q,
  then:(resolve:any)=>resolve(table===productionJobs?jobs.filter(j=>params.includes(j.organizationId)&&params.includes(j.id)).map(j=>fields?.id===productionJobs.lineItemId?{id:j.lineItemId}:j):table===orderLineItems?params.filter(id=>String(id).startsWith('line-')).map(id=>({id})):table===productionRunMembers?[]:table===orders?[{state:'open',status:'in_production'}]:[])};return q;}
const store={select,update:()=>({set:(value:any)=>({where:async(p:any)=>{const args=new PgDialect().sqlToQuery(p).params;Object.assign(jobs.find(j=>args.includes(j.id))!,value);}})}),insert:(table:unknown)=>({values:async(value:any)=>{if(table!==productionEvents)throw Error('Unexpected write');events.push(value);if(failOnSecond && events.length===2)throw Error('injected event failure');}}),
  transaction:async(fn:(tx:unknown)=>Promise<unknown>)=>{const before=structuredClone({jobs,events});try{return await fn(store);}catch(e){jobs=before.jobs;events=before.events;throw e;}}};
jest.unstable_mockModule('../db',()=>({db:store,pool:{},hasQuoteAttachmentPagesTable:()=>false,hasPageCountStatusColumn:()=>false,probeDatabaseSchema:()=>{}}));
jest.unstable_mockModule('../services/orderProductionGate',()=>({assertParentOrderInProductionForJob:async()=>{},assertParentOrderInProduction:async()=>{}}));
const app=express(),registry=staffOperationsFor(app);
beforeAll(async()=>{const middleware={isAuthenticated:()=>{},tenantContext:()=>{},isAdminOrOwner:()=>{},assertInternalUser:()=>true};
  (await import('../routes/productionJobs.routes')).registerProductionJobsRoutes(app,middleware);
  (await import('../routes/productionConfig.routes')).registerProductionConfigRoutes(app,middleware);
});
beforeEach(()=>{jobs=[makeJob('a'),makeJob('b')];events=[];failOnSecond=false;});
test('admin configuration and routing unavailable to employee; corrections require owner/admin',async()=>{
  for(const id of ['production.jobs.route','production.steps.create','production.steps.edit','production.line_rules.edit','production.configuration.repair','production.correction.return']){
    await expect(registry.inspect(id,actor)).rejects.toMatchObject({status:404});
    expect((await registry.inspect(id,{...actor,organizationRole:'owner'})).kind).toBe('protected');
  }
});
test('batch preview is read-only, detects stale revisions and rejects mixed station and foreign selection',async()=>{
  const input={station:'roll',jobIds:['a','b'],assignedPrinterName:'Press A'},id='production.jobs.bulk_assign_printer';
  const first=await registry.preview(id,actor,input);jobs[1].updatedAt=new Date(1000);
  expect((await registry.preview(id,actor,input)).revision).not.toBe(first.revision);expect(events).toEqual([]);
  jobs[1].stationKey='flatbed';await expect(registry.preview(id,actor,input)).rejects.toMatchObject({code:'invalid_bulk_selection'});
  await expect(registry.preview(id,{...actor,organizationId:'foreign'},input)).rejects.toMatchObject({status:404});
});
test('one event per unique assignment; a later event failure rolls back all members',async()=>{
  const input={station:'roll',jobIds:['a','b','a'],assignedPrinterName:'Press A'};
  // Native assignment requires real line links, not parent-only records.
  for(const j of jobs) Object.assign(j,{lineItemId:`line-${j.id}`});
  const run=()=>store.transaction(tx=>registry.execute('production.jobs.bulk_assign_printer',actor,input,tx as never));
  failOnSecond=true;await expect(run()).rejects.toThrow('injected event failure');expect(events).toEqual([]);expect(jobs.map(j=>j.assignedPrinterName)).toEqual([null,null]);
  failOnSecond=false;await expect(run()).resolves.toMatchObject({requestedItemCount:3,uniqueItemCount:2,updatedItemCount:2});expect(events.map(e=>e.type)).toEqual(['printer_assigned','printer_assigned']);
});

test('mounted PATCH handler delegates its checked selection to the common batch writer without a socket',async()=>{
  const route=(app as any)._router.stack.find((layer:any)=>layer.route?.path==='/api/production/jobs/bulk-printer-assignment').route;
  const json=jest.fn(),res={json,status:()=>res};const run=jest.spyOn(registry,'execute');
  try {await route.stack.at(-1).handle({user:{id:'staff'},orgRole:'employee',organizationId:'org',get:()=>null,body:{station:'roll',jobIds:['a','b'],assignedPrinterName:'Press B'}},res);
    expect(run).toHaveBeenCalledWith('production.jobs.bulk_assign_printer',expect.objectContaining({organizationId:'org'}),expect.objectContaining({jobIds:['a','b']}),store);
    expect(json).toHaveBeenCalledWith({success:true,data:expect.objectContaining({updatedItemCount:2})});expect(events).toHaveLength(2);
  } finally {run.mockRestore();}
});
