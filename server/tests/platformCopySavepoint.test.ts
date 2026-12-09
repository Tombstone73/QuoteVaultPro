import {expect,jest,test} from '@jest/globals';
import {organizations,organizationConfigurationCopyJobs as jobs} from '@shared/schema';
import {PgDialect} from 'drizzle-orm/pg-core';
// No pool or DB fallback: every write must use the supplied transaction.
jest.unstable_mockModule('../db',()=>({db:{}}));
jest.unstable_mockModule('../services/productionMapService',()=>({DEFAULT_PRODUCTION_STATIONS:[],assertProductionMapReady:jest.fn(),ensureProductionMapForOrg:jest.fn()}));
jest.unstable_mockModule('../services/orderStatusPillService',()=>({seedDefaultPillsForOrg:jest.fn()}));
const {retryConfigurationCopyJob}=await import('../services/organizationConfigurationCopyService');

test('copy failure rolls back graph changes but records failed job and destination status on the parent transaction',async()=>{
  const job={id:'job',sourceOrganizationId:'source',destinationOrganizationId:'dest',status:'failed'};
  const orgs:any={source:{id:'source',settings:{},deleteState:'active'},dest:{id:'dest',settings:{},deleteState:'active'}};
  let locks=0,station='original',saves=0;const dialect=new PgDialect();
  const tx:any={select:()=>({from:(table:unknown)=>({where:(cond:any)=>{
    const key=String(dialect.sqlToQuery(cond).params[0]);
    const rows=table===jobs?[job]:table===organizations?[orgs[key]]:[];return Object.assign([...rows],{limit:()=>Object.assign([...rows],{for:()=>{locks++;return rows;}})});
  }})}),update:(table:unknown)=>({set:(patch:any)=>({where:(cond:any)=>{const id=String(dialect.sqlToQuery(cond).params[0]);Object.assign(table===jobs?job:orgs[id],patch);}})}),
    execute:()=>{station='modified';throw Error('synthetic failure after graph write');},transaction:async(fn:Function)=>{saves++;const saved=station;try{return await fn(tx);}catch(e){station=saved;throw e;}}};
  const result=await retryConfigurationCopyJob('job','fixture-actor',tx);
  expect(result.status).toBe('failed');expect(saves).toBe(1);expect(locks).toBeGreaterThan(0);expect(station).toBe('original');
  expect(job).toMatchObject({status:'failed',errorSummary:'synthetic failure after graph write'});expect(orgs.dest.settings).toMatchObject({setupStatus:'COPY_FAILED',setupCopyJobId:'job'});
});
