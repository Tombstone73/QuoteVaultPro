import { afterAll, beforeAll, expect, test } from "@jest/globals";
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { db, pool } from "../db";
import { customers, orders, organizations, productionJobs, stations, users, products, orderLineItems, productionRuns, productionRunMembers } from "@shared/schema";
import { listProductionJobs } from "../services/productionJobList";
import { createProductionJobListTool } from "../services/assistant/productionJobListTool";
import { registerProductionJobsRoutes } from "../routes/productionJobs.routes";
import type { AssistantTrustedToolContext } from "../services/assistant/toolRegistry";

const org=randomUUID(), otherOrg=randomUUID(), actor=randomUUID();
const buyer=randomUUID(), unrelatedBuyer=randomUUID(), foreignBuyer=randomUUID();
const mainOrder=randomUUID(), unrelatedOrder=randomUUID(), foreignOrder=randomUUID();
const jobs: string[]=[];
const tool=createProductionJobListTool();
const context=(organizationId=org):AssistantTrustedToolContext=>({scope:{organizationId,userId:actor},actor:{userId:actor,email:null},permissions:["assistant.internal_staff"],context:{contextVersion:"v1",route:"/production",pageTitle:"Production",selectedRecordIds:[],activeFilters:[],capturedAt:"2026-11-30T12:00:00Z",unsavedChanges:false},correlationId:"synthetic-pg",signal:new AbortController().signal});
const read=async(input:unknown={},organizationId=org)=>tool.execute(input,context(organizationId));
const app=express();
app.use(express.json());

beforeAll(async()=>{
  const identity=(await pool.query("select current_database() as name,inet_server_port() as port,host(inet_server_addr()) as host,current_setting('data_directory') as data")).rows[0];
  expect(identity).toMatchObject({name:"printershero_job_list_test",port:55631,host:"127.0.0.1"});
  expect(identity.data.replaceAll('\\','/').toLowerCase()).toBe(`${process.cwd()}/.kilo/production-job-list-pg-55631/data`.replaceAll('\\','/').toLowerCase());
  await db.insert(organizations).values([org,otherOrg].map(id=>({id,name:"Synthetic job read",slug:id})));
  // Native config reads this existing JSON preference although its legacy TS
  // settings type does not yet enumerate Production preferences.
  await pool.query('update organizations set settings=$1::jsonb where id=any($2::varchar[])',[JSON.stringify({preferences:{production:{enabledViews:["roll","flatbed","cutting"]}}}),[org,otherOrg]]);
  await db.insert(users).values({id:actor,email:`${actor}@example.invalid`,role:"admin"});
  await db.insert(customers).values([{id:buyer,organizationId:org,companyName:"Customer A"},{id:unrelatedBuyer,organizationId:org,companyName:"Unrelated fixture"},{id:foreignBuyer,organizationId:otherOrg,companyName:"Foreign fixture"}]);
  await db.insert(orders).values([{id:mainOrder,organizationId:org,customerId:buyer,createdByUserId:actor,orderNumber:"QA-LIST-1",state:"open",status:"in_production"},{id:unrelatedOrder,organizationId:org,customerId:unrelatedBuyer,createdByUserId:actor,orderNumber:"QA-LIST-2",state:"closed",status:"completed"},{id:foreignOrder,organizationId:otherOrg,customerId:foreignBuyer,createdByUserId:actor,orderNumber:"QA-LIST-3",state:"open",status:"in_production"}]);
  await db.insert(stations).values([org,otherOrg].flatMap(organizationId=>["roll","flatbed","cutting","fulfillment"].map(key=>({id:randomUUID(),organizationId,key,name:key,active:true}))));
  const values=Array.from({length:23},(_,i)=>({id:randomUUID(),organizationId:org,orderId:mainOrder,stationKey:"cutting",stepKey:"queued",status:i%2?"in_progress":"queued",createdAt:new Date(Date.UTC(2026,0,i+1))}));
  jobs.push(...values.map(value=>value.id));
  await db.insert(productionJobs).values(values);
  await db.insert(productionJobs).values([
    {organizationId:org,orderId:mainOrder,stationKey:"cutting",stepKey:"queued",status:"done"},
    {organizationId:org,orderId:mainOrder,stationKey:"fulfillment",stepKey:"fulfillment",status:"queued"},
    {organizationId:org,orderId:unrelatedOrder,stationKey:"cutting",stepKey:"queued",status:"queued"},
    {organizationId:otherOrg,orderId:foreignOrder,stationKey:"cutting",stepKey:"queued",status:"queued"},
    // Corrupt parent linkage is possible with independent FK columns. A tenant
    // job must never acquire a foreign Order's identity through the native list.
    {organizationId:org,orderId:foreignOrder,stationKey:"cutting",stepKey:"queued",status:"queued"},
  ]);
  const auth=(req:any,_res:any,next:any)=>{req.organizationId=org;req.orgRole="admin";req.user={id:actor,role:"admin"};next();};
  registerProductionJobsRoutes(app,{isAuthenticated:auth,tenantContext:auth,isAdminOrOwner:auth,assertInternalUser:()=>true});
},120000);
afterAll(async()=>{await pool.end();});

test("customer-filtered unfinished jobs match actual native production-only HTTP list, not unrelated/terminal/fulfillment fixtures",async()=>{
  const native=await request(app).get(`/api/production/jobs?productionOnly=true&customerId=${buyer}`);
  expect(native.status).toBe(200);
  const result=await read({customerId:buyer,sortBy:"oldest"});
  const second=await read({customerId:buyer,sortBy:"oldest",page:2});
  expect((result.data as any).totalMatchingJobs).toBe(23);
  expect((result.data as any).pagination).toMatchObject({totalPages:2,hasMore:true});
  const all=[...(result.data as any).jobs,...(second.data as any).jobs];
  expect(all.map((row:any)=>row.jobId)).toEqual(jobs);
  expect(new Set(native.body.data.map((row:any)=>row.id))).toEqual(new Set(jobs));
  expect(all.every((row:any)=>row.customerId===buyer&&row.orderId===mainOrder&&row.stationKey!=="fulfillment")).toBe(true);
});
test("exact native job status, Order identity/state, configured station, and history filters are independent",async()=>{
  const queued=await read({customerId:buyer,status:"queued",station:"cutting"});
  expect((queued.data as any).totalMatchingJobs).toBe(12);
  expect((await read({orderId:mainOrder,orderState:"closed"})).data).toMatchObject({totalMatchingJobs:0});
  expect((await read({customerId:unrelatedBuyer,orderState:"closed"})).data).toMatchObject({totalMatchingJobs:1});
  expect((await read({customerId:buyer,completion:"terminal"})).data).toMatchObject({totalMatchingJobs:1,jobs:[{status:"done"}]});
  expect((await read({customerId:buyer,status:"done"})).data).toMatchObject({totalMatchingJobs:1,jobs:[{status:"done"}],appliedFilters:{completion:"terminal"}});
  expect((await read({customerId:buyer,completion:"all"})).data).toMatchObject({totalMatchingJobs:24});
  expect((await read({customerId:buyer,station:"disabled_station"})).data).toMatchObject({totalMatchingJobs:0});
});
test.each(["newest","oldest","due_date","customer","priority","status"] as const)("native postquery %s ordering matches paged read before truncation",async sortBy=>{
  for(const sortDirection of ["asc","desc"] as const){
    const native=await request(app).get(`/api/production/jobs?productionOnly=true&customerId=${buyer}&sortBy=${sortBy}&sortDirection=${sortDirection}`);
    expect(native.status).toBe(200);
    const first=await read({customerId:buyer,sortBy,sortDirection});
    const second=await read({customerId:buyer,sortBy,sortDirection,page:2});
    expect([...(first.data as any).jobs,...(second.data as any).jobs].map((r:any)=>r.jobId)).toEqual(native.body.data.map((r:any)=>r.id));
  }
});
test("tenant predicates bind job AND Order AND customer; simultaneous tenant reads cannot mix",async()=>{
  const results=await Promise.all([read({customerId:buyer}),read({customerId:buyer},otherOrg),read({customerId:foreignBuyer},otherOrg),read({orderId:foreignOrder})]);
  expect(results.map(r=>(r.data as any).totalMatchingJobs)).toEqual([23,0,1,0]);
  expect((results[2].data as any).jobs[0]).toMatchObject({orderId:foreignOrder,customerId:foreignBuyer});
});
test("empty later page preserves count and denies arbitrary model authority arguments",async()=>{
  const result=await read({customerId:buyer,page:5});
  expect(result).toMatchObject({status:"partial",data:{totalMatchingJobs:23,jobs:[],pagination:{hasMore:false}}});
  await expect(read({customerId:buyer,organizationId:otherOrg})).rejects.toBeDefined();
  expect(await tool.execute({}, {...context(),permissions:[]})).toEqual({status:"permission_denied",data:null});
});
test("a real separate connection's uncommitted job revision remains invisible, fresh reads observe commit",async()=>{
  const writer=await pool.connect();
  try{
    await writer.query('BEGIN');
    await writer.query("update production_jobs set status='in_progress' where id=$1",[jobs[0]]);
    const during=await Promise.all([read({customerId:buyer,status:"queued"}),read({customerId:buyer,status:"in_progress"})]);
    expect(during.map(r=>(r.data as any).totalMatchingJobs)).toEqual([12,11]);
    await writer.query('COMMIT');
    const after=await read({customerId:buyer,status:"queued"});
    expect((after.data as any).totalMatchingJobs).toBe(11);
  }finally{await writer.query('ROLLBACK');writer.release();}
});
test("run-managed current work follows the native population exception, not an invented all-unfinished claim",async()=>{
  const [product]=await db.insert(products).values({organizationId:org,name:"Synthetic grouped work",description:"QA",requiresProductionJob:true,isActive:true}).returning();
  const [order]=await db.insert(orders).values({organizationId:org,customerId:buyer,createdByUserId:actor,orderNumber:`QA-RUN-${randomUUID()}`,state:"open",status:"in_production"}).returning();
  const [line]=await db.insert(orderLineItems).values({orderId:order.id,productId:product.id,description:"Run-managed",quantity:1,unitPrice:"1",totalPrice:"1",workflowState:"in_production",status:"in_production"}).returning();
  const [job]=await db.insert(productionJobs).values({organizationId:org,orderId:order.id,lineItemId:line.id,stationKey:"cutting",stepKey:"queued",status:"in_progress"}).returning();
  const [run]=await db.insert(productionRuns).values({organizationId:org,runNumber:1,stationKey:"cutting",status:"in_production",createdByUserId:actor}).returning();
  await db.insert(productionRunMembers).values({organizationId:org,productionRunId:run.id,productionJobId:job.id,orderLineItemId:line.id,allocatedQuantity:1,remainingQuantity:1});
  expect((await read({orderId:order.id})).data).toMatchObject({totalMatchingJobs:0});
  expect((await read({orderId:order.id,completion:"all"})).data).toMatchObject({totalMatchingJobs:1});
  const native=await request(app).get(`/api/production/jobs?productionOnly=true&orderId=${order.id}`);
  expect(native.status).toBe(200);expect(native.body.data).toEqual([]);
});
test("a corrupt foreign-line FK is never returned as a validated linked line",async()=>{
  const [product]=await db.insert(products).values({organizationId:otherOrg,name:"Foreign line private",description:"QA",isActive:true}).returning();
  const [line]=await db.insert(orderLineItems).values({orderId:foreignOrder,productId:product.id,description:"Never expose foreign line",quantity:1,unitPrice:"1",totalPrice:"1",workflowState:"completed",status:"complete"}).returning();
  const [job]=await db.insert(productionJobs).values({organizationId:org,orderId:mainOrder,lineItemId:line.id,stationKey:"cutting",stepKey:"queued",status:"done"}).returning();
  const result=await read({orderId:mainOrder,status:"done"});
  expect((result.data as any).jobs.find((row:any)=>row.jobId===job.id)).toMatchObject({lineItemId:null});
  expect(JSON.stringify(result)).not.toContain(line.id);
  expect(JSON.stringify(result)).not.toContain("Never expose foreign line");
});
test("native and assistant reads preserve every persisted public table including parent/fulfillment state",async()=>{
  const snapshot=async()=>{
    const tables=(await pool.query("select tablename from pg_tables where schemaname='public' order by tablename")).rows;
    const out:Record<string,string>={};
    for(const {tablename} of tables){
      const name=tablename.replaceAll('"','""');
      out[tablename]=(await pool.query(`select md5(coalesce(string_agg(row_to_json(t)::text,E'\\n' order by row_to_json(t)::text),'')) as hash from public."${name}" t`)).rows[0].hash;
    }
    return out;
  };
  const before=await snapshot();
  await read({customerId:buyer});await read({customerId:buyer,completion:"terminal"});
  await listProductionJobs(org,{customerId:buyer,productionOnly:true});
  expect(await snapshot()).toEqual(before);
  expect((await db.select().from(orders).where(and(eq(orders.id,mainOrder),eq(orders.organizationId,org))))[0]).toMatchObject({state:"open",status:"in_production",productionCompletedAt:null});
});
