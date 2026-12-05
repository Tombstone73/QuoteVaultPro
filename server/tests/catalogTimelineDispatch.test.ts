import {expect,jest,test} from '@jest/globals';
import express from 'express';
import request from 'supertest';
import * as schema from '@shared/schema';
import {staffOperationsFor} from '../operations';

const audit={id:'event',entityType:'order',actionType:'changed',description:'private audit diff',newValues:{token:'not-for-model'},entityId:'order'};
const template={id:'finishing',name:'Finishing',category:'test',state:'active',isSystemTemplate:false};
const rows=new Map<unknown,unknown[]>([[schema.orders,[{id:'order'}]],[schema.auditLogs,[audit]],
  [schema.invoices,[{id:'inv',orderId:'order',invoiceNumber:5,status:'paid'}]],
  [schema.payments,[{id:'payment',invoiceId:'inv',amount:25,method:'cash',notes:'private payment note'}]],
  [schema.pbv2OptionGroupTemplates,[template]]]);
const db={select:()=>({from:(table:unknown)=>{
  const chain:any={where:()=>chain,orderBy:()=>chain,limit:()=>chain,innerJoin:()=>chain,
    then:(resolve:any,reject:any)=>Promise.resolve(rows.get(table)??[]).then(resolve,reject)};
  return chain;
}}),update:jest.fn()};
const pill={id:'new',name:'New',stateScope:'open',notificationRules:{enabled:true}};
const seed=jest.fn(), promote=jest.fn();
jest.unstable_mockModule('../db',()=>({db,pool:{},hasQuoteAttachmentPagesTable:()=>false,hasPageCountStatusColumn:()=>false}));
jest.unstable_mockModule('../storage',()=>({storage:{getAuditLogs:async()=>[audit]}}));
jest.unstable_mockModule('../services/orderStatusPillService',()=>({listStatusPills:async(org:string)=>org==='shop'?[pill]:[],
  seedDefaultPillsForOrg:seed,createStatusPill:jest.fn(),updateStatusPill:jest.fn(),deleteStatusPill:jest.fn(),setDefaultPill:promote}));

test('mounted native routes and PH dispatch enforce row projections, actor-specific choices and review-only writes',async()=>{
  const {registerTimelineRoutes}=await import('../routes/timeline.routes');
  const {registerPbv2OptionGroupTemplateRoutes}=await import('../routes/pbv2OptionGroupTemplates.routes');
  const {registerOrderStatusPillCatalogRoutes}=await import('../routes/orderStatusPillCatalog.routes');
  const {createCleanCapabilityGateway}=await import('../services/assistant/cleanCapabilityGateway');
  const app=express();
  const middleware={isAuthenticated:(req:any,_res:any,next:any)=>{Object.assign(req,{organizationId:'shop',orgRole:req.get('test-role')??'employee',user:{id:'staff'}});next();},
    tenantContext:(_req:any,_res:any,next:any)=>next(),isAdmin:(req:any,res:any,next:any)=>['admin','owner'].includes(req.orgRole)?next():res.sendStatus(403),
    isAdminOrOwner:(req:any,res:any,next:any)=>['admin','owner'].includes(req.orgRole)?next():res.sendStatus(403),isOwner:(req:any,res:any,next:any)=>req.orgRole==='owner'?next():res.sendStatus(403)};
  registerTimelineRoutes(app,middleware);registerPbv2OptionGroupTemplateRoutes(app,middleware);registerOrderStatusPillCatalogRoutes(app,middleware);
  const gateway=createCleanCapabilityGateway({vision:false,staffOperations:staffOperationsFor(app)});
  const run=(role:string,operation:string,args:object={},inspect=false)=>{
    const actor={organizationId:'shop',userId:'staff',organizationRole:role,permissions:['assistant.internal_staff']};
    return gateway.execute({toolName:inspect?'application.inspect':'application.dispatch',arguments:inspect?{operation}:{operation,arguments:args},context:{scope:actor,actor,permissions:actor.permissions} as any});
  };
  const native=await request(app).get('/api/timeline?orderId=order').expect(200);
  expect(JSON.stringify(native.body.data)).toContain('private audit diff');
  const events=await run('employee','timeline.events',{orderId:'order'});
  expect(events.result?.data).toEqual(expect.arrayContaining([expect.objectContaining({id:'audit:event',message:'changed'}),expect.objectContaining({id:'payment:payment',message:'Payment $25.00 (cash) applied to Invoice #5'})]));
  expect(JSON.stringify(events)).not.toMatch(/private|not-for-model/);
  await request(app).get('/api/audit-logs').set('test-role','admin').expect(403);
  expect((await run('admin','timeline.audit_logs')).status).toBe('rejected');
  expect((await run('owner','timeline.audit_logs')).result?.data).toEqual([{id:'event',entityType:'order',entityId:'order',actionType:'changed'}]);
  const catalog='orders.status_pills.';
  const nativePills=await request(app).get('/api/order-status-pills').expect(200);
  expect((await run('employee',catalog+'catalog')).result?.data).toEqual(nativePills.body.pills);
  expect(seed).toHaveBeenCalledTimes(1);
  expect((await run('employee',catalog+'settings')).status).toBe('rejected');
  expect((await run('admin',catalog+'settings')).result?.data).toEqual([pill]);
  expect((await run('employee',catalog+'make_default',{},true)).status).toBe('rejected');
  expect(JSON.stringify(await run('admin',catalog+'make_default',{},true))).toContain('New');
  expect((await run('admin',catalog+'make_default',{pillId:'new'})).presentation?.cards?.[0].kind).toBe('action_proposal');
  expect(promote).not.toHaveBeenCalled();
  const templates='pbv2.option_templates.';
  const listed=await request(app).get('/api/pbv2/option-group-templates').expect(200);
  expect((await run('member',templates+'list')).result?.data).toEqual(listed.body.data);
  expect((await run('member',templates+'archive',{id:template.id})).status).toBe('rejected');
  expect((await run('admin',templates+'archive',{id:template.id})).presentation?.cards?.[0].kind).toBe('action_proposal');
  expect((await run('owner',templates+'get',{id:template.id,organizationId:'foreign'})).status).toBe('rejected');
  expect(db.update).not.toHaveBeenCalled();
});
