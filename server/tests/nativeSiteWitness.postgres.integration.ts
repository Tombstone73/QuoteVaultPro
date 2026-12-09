import {randomUUID} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import {afterAll,expect,test} from '@jest/globals';
import type {RequestHandler} from 'express';
import request from 'supertest';
import {eq} from 'drizzle-orm';
import {resolveOrganizationRoleAuthority} from '@shared/organizationRoleAuthority';
import {aiReports,customers,invoices,invoiceReminderSettings,organizations,users,userOrganizations,organizationAiSettings,vendors,jobStatuses} from '@shared/schema';
import {registerRoutes} from '../routes';
import {db,pool} from '../db';
import {tenantContext} from '../tenantContext';
import {registerAccountsReceivableReportRoutes} from '../routes/accountsReceivableReport.routes';
import {registerAiReportsRoutes} from '../routes/aiReports.routes';
import {registerMvpInvoicingRoutes} from '../routes/mvpInvoicing.routes';
import {registerProcurementRoutes} from '../routes/procurement.routes';
import {registerAssistantExecutionRoutes} from '../routes/assistantExecution.routes';
import {nativeSiteWitness} from './helpers/nativeSiteWitness';
import {runProductionTransitions} from './helpers/productionTransitionWitness';
import {stockCostWitness} from './helpers/stockCostWitness';
import {dashboardWitness} from './helpers/dashboardWitness';
import {materialImportBatches,materialImportRows,importJobs,importJobRows} from '@shared/schema';

afterAll(()=>pool.end());
test('paired native HTTP and independent chat observations survive only exact behavior',async()=>{
  expect((await pool.query("SELECT indexdef FROM pg_indexes WHERE tablename='ai_idempotency_records'")).rows.map(r=>r.indexdef)).toContainEqual(expect.stringContaining('org_id, actor_user_id, command_name, command_version, idempotency_key'));
  const org=randomUUID(), owner=randomUUID(), peer=randomUUID();
  const actor=(userId:string,role:'owner'|'member')=>({userId,organizationId:org,organizationRole:role,permissions:[...resolveOrganizationRoleAuthority(role).grants]});
  const staff=actor(owner,'owner'), member=actor(peer,'member');
  await db.insert(organizations).values({id:org,slug:org,name:'Native parity fixture'});
  await db.insert(users).values([owner,peer].map(id=>({id,email:`${id}@example.invalid`})));
  await db.insert(userOrganizations).values([staff,member].map(a=>({userId:a.userId,organizationId:org,role:a.organizationRole,isDefault:true})));
  await db.insert(organizationAiSettings).values({orgId:org,isEnabled:true,assistantEnabled:true});
  const w=nativeSiteWitness(), api=request(w.app), rows=[];
  w.app.use((req,res,next)=>{
    if(req.get('X-Fixture-Corrupt-Response')) {
      const send=res.json.bind(res);
      res.json=value=>send({...value,data:{...value.data,extraIncorrectRow:'fixture'}});
    }
    next();
  });
  const auth:RequestHandler=(req,_res,next)=>{Object.assign(req,{user:{id:req.get('X-Fixture-Peer')?peer:owner}});next();};
  const guards={isAuthenticated:auth,tenantContext,isAdminOrOwner:((req,res,next)=>req.orgRole==='member'?res.sendStatus(403):next()) as RequestHandler};
  await w.mount(async()=>{registerAccountsReceivableReportRoutes(w.app,guards);registerAiReportsRoutes(w.app,guards);registerProcurementRoutes(w.app,guards);
    await registerMvpInvoicingRoutes(w.app,guards);registerAssistantExecutionRoutes(w.app,guards);});
  const [included,excluded]=await db.insert(customers).values(['Included','Excluded'].map(companyName=>({organizationId:org,companyName}))).returning();
  await db.insert(invoices).values([included,included,excluded].map((c,i)=>({organizationId:org,customerId:c.id,invoiceNumber:1001+i,displayNumber:`AR-${i}`,createdByUserId:owner,accountingApprovedAt:new Date(),accountingApprovedVersion:1,invoiceVersion:1,status:'billed' as const,total:'100',totalCents:10000,balanceDue:'100',dueDate:new Date('2020-02-01')})));
  const filters={customerId:included.id,page:'1',pageSize:'1',sortBy:'invoiceNumber',sortDir:'desc'};
  w.bind(included.id,'includedCustomer');
  const report=()=>api.get('/api/reports/accounts-receivable').query(filters);
  const reportOracle=(v:any)=>expect(v).toMatchObject({totalCount:2,pageRows:[{invoiceNumber:'AR-1'}],summary:{totalOutstandingCents:20000}});
  rows.push(await w.inspect(report,staff,'reports.accounts_receivable',filters,reportOracle));
  // A real alternative input / principal must not be credited merely because it hits the same operation.
  await expect(w.inspect(report,staff,'reports.accounts_receivable',{...filters,pageSize:'2'},reportOracle)).rejects.toThrow('native arguments');
  await expect(w.inspect(report,member,'reports.accounts_receivable',filters,reportOracle)).rejects.toThrow('native actor');
  await expect(w.inspect(()=>report().set('X-Fixture-Corrupt-Response','1'),staff,'reports.accounts_receivable',filters,reportOracle)).rejects.toThrow('native response');

  const reportId=randomUUID(), title='Reviewed',args={title,reportId};
  w.bind(reportId,'ownerReport');
  const definition={version:'v1',title:'Monthly',audience:'private',timezone:'UTC',dataSnapshotAt:new Date().toISOString(),filters:{},sources:[],sections:[{kind:'kpi_grid',title:'Summary',items:[{label:'Count',value:'3'}]}]};
  await db.insert(aiReports).values({id:reportId,organizationId:org,ownerUserId:owner,title:'Monthly',definitionJson:definition,dataSnapshotAt:new Date()});
  const reportState=async()=>(await db.select({title:aiReports.title}).from(aiReports).where(eq(aiReports.id,reportId)))[0];
  const rename=()=>api.patch(`/api/ai-reports/${reportId}`).send({title});
  rows.push(await w.denied(()=>rename().set('X-Fixture-Peer','1'),member,'reports.saved_update',args,reportState));
  expect(await reportState()).toEqual({title:'Monthly'});
  rows.push(await w.change(rename,staff,'reports.saved_update',args,reportState,async()=>{await db.update(aiReports).set({title:'Monthly'}).where(eq(aiReports.id,reportId));},s=>expect(s).toEqual({title})));

  const [vendor]=await db.insert(vendors).values({organizationId:org,name:'Independent purchasing fixture'}).returning();
  w.bind(vendor.id,'vendor');
  const detail=()=>api.get(`/api/vendors/${vendor.id}`), vendorOracle=(v:any)=>expect(v).toMatchObject({id:vendor.id,name:vendor.name});
  rows.push(await w.inspect(detail,staff,'vendors.detail',{vendorId:vendor.id},vendorOracle));
  await expect(w.inspect(detail,staff,'vendors.list',{},vendorOracle)).rejects.toThrow('native target');
  const vendorState=async()=>(await db.select({phone:vendors.phone}).from(vendors).where(eq(vendors.id,vendor.id)))[0];
  const phone='5550101010',vendorArgs={vendorId:vendor.id,body:{phone}},edit=()=>api.patch(`/api/vendors/${vendor.id}`).send({phone});
  await edit().set('X-Fixture-Peer','1').expect(403);expect((await w.dispatch(member,'vendors.edit',vendorArgs)).status).toBe('rejected');
  expect(await vendorState()).toEqual({phone:vendor.phone});
  rows.push(await w.change(edit,staff,'vendors.edit',vendorArgs,vendorState,async()=>{await db.update(vendors).set({phone:vendor.phone}).where(eq(vendors.id,vendor.id));},s=>expect(s).toEqual({phone})));

  const settings={enabled:false,maxReminders:2}, path='/api/invoices/reminder-settings';
  const settingsState=()=>db.select({enabled:invoiceReminderSettings.enabled,maxReminders:invoiceReminderSettings.maxReminders}).from(invoiceReminderSettings).where(eq(invoiceReminderSettings.organizationId,org));
  rows.push(await w.change(()=>api.put(path).send(settings),staff,'invoices.replaceReminderSettings',settings,settingsState,async()=>{await db.delete(invoiceReminderSettings).where(eq(invoiceReminderSettings.organizationId,org));},s=>expect(s).toEqual([settings])));
  rows.push(await w.inspect(()=>api.get(path),staff,'invoices.reminderSettings',{},s=>expect(s).toMatchObject(settings)));

  // Shapes from job-status-settings.tsx and useJobs.ts. Mount the real job and
  // GO routes and their actual route guards; replace only session deserialization.
  const j=nativeSiteWitness(),japi=request(j.app);
  j.app.use(async(req,_res,next)=>{
    if(req.get('X-Fixture-Hidden-Write')) await db.update(customers).set({companyName:included.companyName}).where(eq(customers.id,included.id));
    next();
  });
  j.app.use((req,_res,next)=>{Object.assign(req,{user:{id:req.get('X-Fixture-Peer')?peer:owner,accountType:req.get('X-Fixture-External')?'PORTAL_CUSTOMER':'INTERNAL_USER'},isAuthenticated:()=>true});next();});
  const stack=j.app._router.stack,offset=stack.length;
  await j.mount(async()=>{await registerRoutes(j.app);});
  stack.splice(offset,stack.length-offset,...stack.slice(offset).filter((l:any)=>l.route||l.handle?.stack));
  const statusPath='/api/settings/job-statuses',otherOrg=randomUUID(),target=randomUUID(),outside=randomUUID();
  await db.insert(organizations).values({id:otherOrg,name:'Out of scope',slug:otherOrg});
  rows.push(...await dashboardWitness(j,staff,member,otherOrg));
  rows.push(...await runProductionTransitions(j,staff));
  rows.push(...await stockCostWitness(j,staff,member,otherOrg,vendor.id));
  const form={key:'press_ready',label:'Ready for press',position:3,badgeVariant:'secondary',isDefault:false};
  const initial={key:'press_old',label:'Old label',position:1,badgeVariant:'default',isDefault:false};
  const foreign={...initial,key:'foreign_only',label:'Foreign stage'};
  await db.insert(jobStatuses).values([{id:outside,organizationId:otherOrg,...foreign},{id:target,organizationId:org,...initial}]);j.bind(target,'jobStatus');
  const view=async()=>db.select({organizationId:jobStatuses.organizationId,key:jobStatuses.key,label:jobStatuses.label,position:jobStatuses.position,badgeVariant:jobStatuses.badgeVariant,isDefault:jobStatuses.isDefault}).from(jobStatuses).orderBy(jobStatuses.key);
  const foreignRow={organizationId:otherOrg,...foreign},original={organizationId:org,...initial},created={organizationId:org,...form};
  const jobList=()=>japi.get(statusPath);
  rows.push(await j.inspect(jobList,staff,'jobs.statuses.list',{},v=>{expect(v).toHaveLength(1);expect(v[0]).toEqual({...original,id:target,createdAt:expect.any(String),updatedAt:expect.any(String)});}));
  const post=()=>japi.post(statusPath).send(form);
  await post().set('X-Fixture-Peer','1').expect(403);expect((await j.dispatch(member,'jobs.statuses.create',form)).status).not.toBe('succeeded');expect(await view()).toEqual([foreignRow,original]);
  const rowResponse=(browser:any,result:any)=>expect(browser).toEqual({success:true,data:result});
  rows.push(await j.change(post,staff,'jobs.statuses.create',form,view,async()=>{await db.delete(jobStatuses).where(eq(jobStatuses.key,form.key));},v=>expect(v).toEqual([foreignRow,original,created]),rowResponse));
  const editFields={label:'Ready for finishing',position:2},editArgs={...editFields,id:target};
  const patch=()=>japi.patch(`${statusPath}/${target}`).send(editFields);
  rows.push(await j.change(patch,staff,'jobs.statuses.update',editArgs,view,async()=>{await db.update(jobStatuses).set(initial).where(eq(jobStatuses.id,target));},v=>expect(v).toEqual([foreignRow,{...original,...editFields},created]),rowResponse));
  const del=()=>japi.delete(`${statusPath}/${target}`);
  await japi.delete(`${statusPath}/${outside}`).expect(404);expect((await j.dispatch(staff,'jobs.statuses.delete',{id:outside})).status).not.toBe('succeeded');
  rows.push(await j.change(del,staff,'jobs.statuses.delete',{id:target},view,async()=>{await db.insert(jobStatuses).values({...original,...editFields,id:target});},v=>expect(v).toEqual([foreignRow,created]),(browser,result)=>{expect(browser).toEqual({success:true});expect(result).toBeNull();}));
  // MaterialsImportExport.tsx: open history, then select a specific batch (not the newest).
  const batches=await db.insert(materialImportBatches).values([org,org,otherOrg].map((organizationId,i)=>({organizationId,sourceFilename:`stock-${i}.csv`,createdAt:new Date(Date.UTC(2020,0,i+1))}))).returning();
  const detailRows=await db.insert(materialImportRows).values(batches.map((batch,i)=>({batchId:batch.id,organizationId:batch.organizationId,rowNumber:2,rawJson:{sku:`fixture-${i}`}}))).returning();
  const json=(v:unknown)=>JSON.parse(JSON.stringify(v)), batch=batches[0], batchArgs={batchId:batch.id};
  j.bind(batch.id,'importBatch');
  const historyPath='/api/admin/data/materials/imports', importDetail=()=>japi.get(`${historyPath}/${batch.id}`);
  const detailOracle=(v:unknown)=>expect(v).toEqual(json({batch,rows:[detailRows[0]]}));
  // settings/integrations.tsx: open validation results for the selected customer CSV job.
  const jobs=await db.insert(importJobs).values([org,otherOrg].map(organizationId=>({organizationId,resource:'customers' as const,sourceFilename:'accounts.csv'}))).returning();
  const jobRows=await db.insert(importJobRows).values(jobs.map((job,i)=>({organizationId:job.organizationId,jobId:job.id,rowNumber:2,rawJson:{'Company Name':`Account ${i}`}}))).returning();
  j.bind(jobs[0].id,'customerImportJob');
  // Disposable cluster only. Count DML statements (including no-op and rolled-back
  // writes), not row deltas: a hidden write outside the selected batch must also fail.
  await pool.query(`CREATE SEQUENCE witness_write_seq;
    CREATE FUNCTION witness_note_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM nextval('witness_write_seq'); RETURN NULL; END $$;
    DO $$ DECLARE t record; BEGIN FOR t IN SELECT tablename FROM pg_tables WHERE schemaname='public' LOOP
      EXECUTE format('CREATE TRIGGER witness_write AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION witness_note_write()', t.tablename);
    END LOOP; END $$`);
  const writePosition=async()=>(await pool.query('SELECT last_value, is_called FROM witness_write_seq')).rows;
  async function pureRead<T>(work:()=>Promise<T>){const before=await writePosition();const result=await work();if(JSON.stringify(await writePosition())!==JSON.stringify(before))throw Error('unexpected database write during read');return result;}
  rows.push(await pureRead(()=>j.inspect(()=>japi.get(historyPath),staff,'materials.listImports',{limit:20},v=>expect(v).toEqual(json([batches[1],batch])))));
  rows.push(await pureRead(()=>j.inspect(importDetail,staff,'materials.getImport',batchArgs,detailOracle)));
  await expect(j.inspect(importDetail,member,'materials.getImport',batchArgs,detailOracle)).rejects.toThrow('native actor');
  await expect(j.inspect(importDetail,staff,'materials.getImport',{batchId:batches[1].id},detailOracle)).rejects.toThrow('native arguments');
  await expect(pureRead(()=>j.inspect(()=>importDetail().set('X-Fixture-Hidden-Write','1'),staff,'materials.getImport',batchArgs,detailOracle))).rejects.toThrow('unexpected database write');
  const job=jobs[0];
  rows.push(await pureRead(()=>j.inspect(()=>japi.get(`/api/import/jobs/${job.id}`),staff,'importJobs.read',{jobId:job.id},v=>expect(v).toEqual(json({success:true,data:{job,rows:[jobRows[0]]}})),'body')));
  if(process.env.PH_NATIVE_SITE_OUTPUT)writeFileSync(process.env.PH_NATIVE_SITE_OUTPUT,JSON.stringify(rows,null,2)+'\n',{flag:'wx'});
},90000);
