import { randomUUID } from 'node:crypto';
import { test, expect, jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import * as s from '@shared/schema';
import { db } from '../db';
import { registerOrderRoutes } from '../routes/orders.routes';
import { registerAssistantExecutionRoutes } from '../routes/assistantExecution.routes';
import { staffOperationsFor } from '../operations';
import { createCleanCapabilityGateway } from '../services/assistant/cleanCapabilityGateway';
import { dispatchNativeGoFixture } from './helpers/nativeGoFixture';
import { safeTestDatabaseUrl } from './helpers/safeTestDatabase';

const url = safeTestDatabaseUrl({TEST_DATABASE_URL:process.env.TEST_DATABASE_URL});
if (!url || url !== process.env.DATABASE_URL || new URL(url).hostname !== '127.0.0.1') throw Error('Dedicated loopback test database required');

const ops = ['saveWorkflowDraft','publishWorkflow','setWorkflowStatus','setState','configureStatusNotifications','updateWorkflowPillMapping'] as const;
test.each(ops)('%s: HTTP and approved GO commit the same business effects, roll back and replay safely', async name => {
    const org=randomUUID(), user=randomUUID();
    await db.insert(s.organizations).values({id:org,slug:org,name:'Order workflow test'});
    await db.insert(s.users).values({id:user,role:'admin',email:`${user}@example.test`});
    await db.insert(s.userOrganizations).values({userId:user,organizationId:org,role:'admin'});
    await db.insert(s.organizationAiSettings).values({orgId:org,mode:'printershero_managed',isEnabled:true,assistantEnabled:true});
    const [customer]=await db.insert(s.customers).values({organizationId:org,companyName:'Workflow'}).returning();
    const [order]=await db.insert(s.orders).values({organizationId:org,createdByUserId:user,customerId:customer.id,orderNumber:randomUUID(),state:'open',status:'new'}).returning();
    const [pill]=await db.insert(s.orderStatusPills).values({organizationId:org,key:'review',name:'Review',stateScope:'open',isActive:true,notificationTriggerEligible:true}).returning();
    const actor={organizationId:org,userId:user,organizationRole:'admin',permissions:['assistant.internal_staff']};
    let role='admin';
    const auth:express.RequestHandler=(req,_res,next)=>{Object.assign(req,{organizationId:org,orgRole:role,user:{id:user,email:`${user}@example.test`,accountType:'STAFF'}});next();};
    const app=express();app.use(express.json());
    await registerOrderRoutes(app,{isAuthenticated:auth,tenantContext:auth,isAdmin:auth,isAdminOrOwner:auth});
    registerAssistantExecutionRoutes(app,{isAuthenticated:auth,tenantContext:auth});
    const registry=staffOperationsFor(app), gateway=createCleanCapabilityGateway({staffOperations:registry,vision:false});
    const draft={statuses:[{key:'waiting',label:'Waiting',category:'on_hold'}]};
    const draftPath='/api/workflow/order/draft';
    const reset=async()=>{
        if(name==='publishWorkflow'||name==='setWorkflowStatus')await request(app).post(draftPath).send(draft).expect(200);
        if(name==='setWorkflowStatus')await request(app).post('/api/workflow/order/publish').send({}).expect(200);
        if(name==='setState')await db.update(s.orders).set({state:'open',status:'new',productionCompletedAt:null}).where(eq(s.orders.id,order.id));
    };
    await reset();
    const configs={
        saveWorkflowDraft:{method:'post',path:draftPath,body:draft,params:{}},
        publishWorkflow:{method:'post',path:'/api/workflow/order/publish',body:{},params:{}},
        setWorkflowStatus:{method:'post',path:`/api/orders/${order.id}/status`,body:{toStatus:'waiting',reason:'Fixture'},params:{orderId:order.id}},
        setState:{method:'patch',path:`/api/orders/${order.id}/state`,body:{nextState:'production_complete',notes:'Fixture'},params:{orderId:order.id}},
        configureStatusNotifications:{method:'put',path:`/api/settings/order-status-pills/${pill.id}/notifications`,body:{staff_email:{enabled:true,template:'staff_review',delaySeconds:20}},params:{pillId:pill.id}},
        updateWorkflowPillMapping:{method:'patch',path:'/api/settings/workflow-status-pill-mappings/order_completed',body:{targetStatusKey:'review',source:'system',isActive:true},params:{triggerKey:'order_completed'}},
    } as const;
    const {method,path,body,params}=configs[name];
    const native=()=>request(app)[method](path).send(body);
    const args={...params,...(name==='configureStatusNotifications'?{rules:body}:body)};
    const prepare=()=>dispatchNativeGoFixture(app,gateway,actor,`orders.${name}`,args);
    const snapshot=async()=>({
        versions:await db.select().from(s.orderWorkflowVersions).where(eq(s.orderWorkflowVersions.organizationId,org)).orderBy(s.orderWorkflowVersions.id),
        statuses:await db.select().from(s.orderWorkflowStatuses).where(eq(s.orderWorkflowStatuses.organizationId,org)).orderBy(s.orderWorkflowStatuses.id),
        transitions:await db.select().from(s.orderWorkflowTransitions).where(eq(s.orderWorkflowTransitions.organizationId,org)).orderBy(s.orderWorkflowTransitions.id),
        orders:await db.select().from(s.orders).where(eq(s.orders.id,order.id)),
        audit:await db.select().from(s.auditLogs).where(eq(s.auditLogs.organizationId,org)).orderBy(s.auditLogs.id),
        timeline:await db.select().from(s.orderAuditLog).where(eq(s.orderAuditLog.orderId,order.id)).orderBy(s.orderAuditLog.id),
        events:await db.select().from(s.orderStatusEvents).where(eq(s.orderStatusEvents.orderId,order.id)).orderBy(s.orderStatusEvents.id),
        pills:await db.select().from(s.orderStatusPills).where(eq(s.orderStatusPills.organizationId,org)),
        mappings:await db.select().from(s.workflowStatusPillMappings).where(eq(s.workflowStatusPillMappings.organizationId,org)),
    });
    const before=await snapshot();
    const failure=await prepare();
    const execute=registry.execute.bind(registry); let injections=0;
    const spy=jest.spyOn(registry,'execute').mockImplementation(async(...p)=>{const result=await execute(...p);if(p[0]===`orders.${name}`){injections++;throw Error('Injected after canonical writer');}return result;});
    try {
        await native().expect(name==='updateWorkflowPillMapping'?400:500);
        expect(await snapshot()).toEqual(before);
        expect((await failure.go()).status).not.toBe(200);expect(injections).toBe(2);expect(await snapshot()).toEqual(before);
    } finally {spy.mockRestore();}
    const stale=await prepare();
    await native().expect(200);
    const persisted=await snapshot();expect(persisted).not.toEqual(before);
    expect((await stale.go()).status).not.toBe(200);expect(await snapshot()).toEqual(persisted);
    const effect=(rows:typeof persisted)=>{
        if(name==='saveWorkflowDraft'||name==='publishWorkflow'){const version=rows.versions.find(v=>name==='saveWorkflowDraft'?!v.isActive&&!v.publishedAt:v.isActive);expect(version).toBeDefined();return rows.statuses.filter(r=>r.workflowVersionId===version!.id).map(r=>[r.key,r.label,r.category]);}
        if(name==='setState'||name==='setWorkflowStatus')return [rows.orders[0].state,rows.orders[0].status,rows.orders[0].routingTarget,rows.timeline.at(-1)?.actionType];
        if(name==='configureStatusNotifications')return rows.pills[0].notificationRules;
        return rows.mappings.map(r=>[r.triggerKey,r.targetStatusKey,r.source,r.isActive]);
    };
    const expected=effect(persisted);
    if(name==='publishWorkflow'||name==='setState')await reset();
    if(name==='saveWorkflowDraft')await request(app).post(draftPath).send({statuses:[{key:'alternate',label:'Alternate',category:'active'}]}).expect(200);
    if(name==='setWorkflowStatus')await db.update(s.orders).set({workflowStatusId:null,status:'new'}).where(eq(s.orders.id,order.id));
    if(name==='configureStatusNotifications')await db.update(s.orderStatusPills).set({notificationRules:{}}).where(eq(s.orderStatusPills.id,pill.id));
    if(name==='updateWorkflowPillMapping')await db.delete(s.workflowStatusPillMappings).where(eq(s.workflowStatusPillMappings.organizationId,org));
    const approved=await prepare();
    const adminOnly=!['setWorkflowStatus','setState'].includes(name);
    const roleBefore=await snapshot();
    role=adminOnly?'employee':'customer';
    expect((await native()).status).toBeGreaterThanOrEqual(400);
    expect((await approved.go()).status).toBeGreaterThanOrEqual(400);
    expect(await snapshot()).toEqual(roleBefore);role='admin';
    const final=await prepare();await final.go().expect(200);
    const committed=await snapshot();expect(effect(committed)).toEqual(expected);
    await final.go().expect(200);expect(await snapshot()).toEqual(committed);
},120000);
