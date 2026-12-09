import {beforeAll,beforeEach,expect,jest,test} from '@jest/globals';
import express from 'express';
import request from 'supertest';
import {staffOperationsFor} from '../operations';
import {productionAlerts,productionAlertPresets,orders,auditLogs} from '@shared/schema';
import {PgDialect} from 'drizzle-orm/pg-core';

const actor={organizationId:'org-a',organizationRole:'admin',userId:'staff-a',permissions:[]};
const writes:unknown[]=[];
let alert={id:'alert-a',organizationId:actor.organizationId,orderId:'order-a',status:'active',visibleStations:['roll'],title:'Check red'};
const audits:unknown[]=[];
const presets:Array<typeof productionAlertPresets.$inferSelect>=[];
beforeEach(()=>{writes.length=0;presets.length=0;audits.length=0;});
const db={select:()=>({from:(table:unknown)=>({where:(predicate:any)=>{
    const params=new PgDialect().sqlToQuery(predicate).params;
    const rows=table===productionAlertPresets ? presets.filter(p=>params.includes(p.organizationId)&&(params.length===1||params.includes(p.name)||params.includes(p.id))) : table===orders && params.includes(actor.organizationId) ? [{id:'order-a'}] : table===productionAlerts && params.includes(actor.organizationId) && !params.includes('foreign') ? [alert] : [];
    return {orderBy:async()=>rows,limit:async()=>rows,then:(resolve:any)=>resolve(rows)};}})}),
  insert:(table:unknown)=>({values:(rows:any)=>{if(table===auditLogs)audits.push(rows);return {returning:async()=>[{id:'created-alert',...rows}],onConflictDoNothing:async()=>{writes.push(rows); for(const row of rows) if(!presets.some(p=>p.name===row.name&&p.organizationId===row.organizationId)) presets.push({...row,id:`preset-${presets.length+1}`});}};}}),
  update:(table:unknown)=>({set:(changes:object)=>({where:(predicate:any)=>({returning:async()=>{
    if(table!==productionAlertPresets)return [alert={...alert,...changes}];
    const params=new PgDialect().sqlToQuery(predicate).params,row=presets.find(p=>params.includes(p.organizationId)&&params.includes(p.id)); return row?[Object.assign(row,changes)]:[];
  }})})}),
  transaction:async(fn:(tx:unknown)=>Promise<unknown>)=>fn(db)};
const evidence={orderNumber:'1001',orderId:'order-a',repairEligible:true};
const apply=jest.fn(async (_tx:unknown,_input:unknown)=>({changed:true,before:evidence,after:evidence}));
jest.unstable_mockModule('../db',()=>({db}));
jest.unstable_mockModule('../services/customerPortalAccessService',()=>({isPortalCustomerIdentity:(user:any)=>user?.role==='customer'}));
jest.unstable_mockModule('../services/productionBulletReconciliationService',()=>({
  auditProductionBullets:async(organizationId:string,orderNumber:string)=>({organizationId,orderNumber}),
  inspectProductionBullet:async(org:string,id:string)=>org===actor.organizationId&&id===evidence.orderId?evidence:null,
  reconcileHistoricalProductionBulletInTransaction:apply,
}));
const app=express(); app.use(express.json());
const auth:express.RequestHandler=(req,_res,next)=>{Object.assign(req,{organizationId:actor.organizationId,orgRole:req.header('role')??actor.organizationRole,user:{id:actor.userId}}); next();};
const registry=staffOperationsFor(app);
beforeAll(async()=>{
  const middleware={isAuthenticated:auth,tenantContext:auth,assertInternalUser:()=>true};
  (await import('../routes/productionAlerts.routes')).registerProductionAlertRoutes(app,middleware);
  (await import('../routes/productionBulletReconciliation.routes')).registerProductionBulletReconciliationRoutes(app,middleware);
});

test('listing and preview never seed; explicit initialization writes the five tenant-scoped defaults',async()=>{
  const path='/api/production-alert-presets';
  const listed=await request(app).get(path).expect(200);
  expect(listed.body.data).toHaveLength(5);
  expect(await registry.read('production.alert_presets.list',actor,{includeInactive:true})).toEqual(listed.body.data);
  expect((await registry.preview('production.alert_presets.seed',actor,{})).preview.details).toMatchObject({before:{missing:expect.arrayContaining([expect.objectContaining({name:'Rick Red'})])}});
  expect(writes).toHaveLength(0);
  await request(app).post(path+'/seed').send({}).expect(200);
  expect(writes[0]).toHaveLength(5); expect(writes[0]).toEqual(expect.arrayContaining([expect.objectContaining({organizationId:actor.organizationId,name:'Rick Red'})]));
});

test('fresh org can select a starter in the ordinary staff alert flow without seeding or writing on view',async()=>{
  const path='/api/production-alert-presets';
  const first=(await request(app).get(path).expect(200)).body.data;
  const preset=first[0]; expect(preset).toMatchObject({name:'Rick Red',visibleStations:['roll'],severity:'critical'});
  expect((await request(app).get(path).expect(200)).body.data).toEqual(first);
  expect(presets).toHaveLength(0);expect(writes).toHaveLength(0);
  const result=await request(app).post('/api/production-alerts').send({orderId:'order-a',presetId:preset.id,title:preset.title,message:preset.message,severity:preset.severity,alertType:preset.alertType,visibleStations:preset.visibleStations}).expect(201);
  expect(presets).toHaveLength(1);
  expect(result.body.data.metadata).toMatchObject({productionAlertPresetId:presets[0].id,productionAlertPresetName:'Rick Red'});
  await request(app).patch(`${path}/${first[1].id}/archive`).send({}).expect(200);
  const archived=presets.find(p=>p.name===first[1].name)!;expect(archived.isActive).toBe(false);
  expect((await request(app).get(path).expect(200)).body.data.map((p:any)=>p.name)).not.toContain(archived.name);
  expect((await request(app).get(path+'?includeInactive=true').expect(200)).body.data).toContainEqual(expect.objectContaining({id:archived.id,isActive:false}));
  expect(writes).toHaveLength(2);expect(presets).toHaveLength(2);
});

test('alert input rejects unknown authority fields, empty edits, and metadata authority overrides',async()=>{
  for(const input of [{id:'a'},{id:'a',organizationId:'b'},{id:'a',metadata:{actorUserId:'x'}}]) {
    await expect(registry.preview('production.alert_presets.update',actor,input)).rejects.toMatchObject({status:400});
  }
});

test('bullet audit and repair are admin/owner only; review is scoped and requires a reason',async()=>{
  const employee={...actor,organizationRole:'employee'};
  expect((await registry.discover(employee)).some(op=>op.id.startsWith('production.bullets'))).toBe(false);
  await request(app).get('/api/production-bullet-reconciliation').set('role','employee').expect(403);
  await request(app).get('/api/production-bullet-reconciliation?orderNumber=1001').expect(200,{success:true,dryRun:true,data:{organizationId:actor.organizationId,orderNumber:'1001'}});
  const args={orderId:'order-a',reason:'Verified historical completion'};
  await expect(registry.preview('production.bullets.apply',actor,{...args,reason:'short'})).rejects.toMatchObject({status:400});
  await expect(registry.preview('production.bullets.apply',actor,{...args,confirmOrderId:'order-a'})).rejects.toMatchObject({status:400});
  await expect(registry.preview('production.bullets.apply',{...actor,organizationId:'other'},args)).rejects.toMatchObject({status:404});
  const review=await registry.preview('production.bullets.apply',actor,args);
  expect(review.humanChallenge).toEqual({kind:'type_phrase',phrase:args.orderId});
  expect(review.input).toEqual(args);
  await expect(registry.execute('production.bullets.apply',actor,args,db as never)).rejects.toMatchObject({status:403});
  await expect(registry.execute('production.bullets.apply',actor,args,db as never,{humanChallenge:'other'})).rejects.toMatchObject({status:400});
  const path='/api/production-bullet-reconciliation/apply';
  await request(app).post(path).send({...args,confirmOrderId:'other'}).expect(400);
  expect(apply).not.toHaveBeenCalled();
  await request(app).post(path).send({...args,confirmOrderId:args.orderId}).expect(200);
  expect(apply).toHaveBeenCalledWith(db,expect.objectContaining({...args,organizationId:actor.organizationId,actorUserId:actor.userId}));
});

test('alert scope, station visibility, acknowledgement and terminal conflict agree across native and shared paths',async()=>{
  expect(await registry.read('production.alerts.list',actor,{station:'flatbed'})).toEqual([]);
  const listed=await request(app).get('/api/production-alerts?station=roll').expect(200);
  expect(listed.body.data).toEqual([expect.objectContaining({id:'alert-a',status:'active'})]);
  const ack='production.alerts.acknowledge';
  await expect(registry.preview(ack,actor,{id:'foreign'})).rejects.toMatchObject({status:404});
  await registry.preview(ack,actor,{id:alert.id}); expect(audits).toHaveLength(0);
  await request(app).patch('/api/production-alerts/alert-a/acknowledge').expect(200);
  expect(alert).toMatchObject({status:'acknowledged',acknowledgedByUserId:actor.userId});
  await registry.execute('production.alerts.resolve',actor,{id:alert.id},db as never);
  expect(audits).toMatchObject([{actionType:'production_alert.acknowledged',organizationId:actor.organizationId},{actionType:'production_alert.resolved',organizationId:actor.organizationId}]);
  await request(app).patch('/api/production-alerts/alert-a/acknowledge').expect(409);
  expect(audits).toHaveLength(2);
});
