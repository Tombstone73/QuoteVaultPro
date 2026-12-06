import { randomUUID } from 'node:crypto';
import { expect } from '@jest/globals';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { auditLogs, customers, orderLineItems, orders, organizations, productionEvents, productionJobs, productionRunMembers, productionRuns, products } from '@shared/schema';
import { db, pool } from '../../db';
import { staffOperationsFor, type StaffOperationActor } from '../../operations';
import { createCleanCapabilityGateway } from '../../services/assistant/cleanCapabilityGateway';
import { dispatchNativeGoFixture } from './nativeGoFixture';
import type { nativeSiteWitness } from './nativeSiteWitness';

const transitions = [
  ['release', 'draft', 'ready_for_production', 'queued'],
  ['start', 'ready_for_production', 'in_production', 'in_progress'],
  ['pause', 'in_production', 'ready_for_production', 'paused'],
  ['complete', 'in_production', 'completed', 'in_progress'],
  ['cancel', 'ready_for_production', 'canceled', 'queued'],
] as const;

export async function runProductionTransitions(w: ReturnType<typeof nativeSiteWitness>, staff: StaffOperationActor) {
  const api = request(w.app), org = staff.organizationId, owner = staff.userId, reason = 'Fixture review';
  const gateway = createCleanCapabilityGateway({vision:false, staffOperations:staffOperationsFor(w.app)});
  const other = randomUUID();
  await db.insert(organizations).values({id:other,slug:other,name:'Other run tenant'});
  const [customer] = await db.insert(customers).values({organizationId:org, companyName:'Fixture buyer',creditLimit:'100000',creditLimitConfiguredAt:new Date()}).returning();
  const [product] = await db.insert(products).values({organizationId:org,name:'Fixture run item',description:'Synthetic',requiresProofApproval:false,requiresProductionJob:true}).returning();
  const receipts = [];
  for (const [action, initial, target, jobTarget] of transitions) {
    const number = receipts.length + 1, operation = `production.runs.${action}`;
    const [order] = await db.insert(orders).values({organizationId:org,customerId:customer.id,createdByUserId:owner,orderNumber:`W-${randomUUID()}`,state:'open',status:'in_production'}).returning();
    const [line] = await db.insert(orderLineItems).values({orderId:order.id,productId:product.id,description:'Fixture split allocation',quantity:10,unitPrice:'1',totalPrice:'10',workflowState:'in_production',status:'in_production',requiresProofApproval:false,requiresPrepress:false,requiresDesign:false,productType:'wide_roll'}).returning();
    const startedAt = initial === 'in_production' ? new Date('2020-01-01') : null;
    const [job] = await db.insert(productionJobs).values({organizationId:org,orderId:order.id,lineItemId:line.id,stationKey:'roll',stepKey:'queued',status:startedAt?'in_progress':'queued',startedAt,assignedPrinterName:'Fixture only'}).returning();
    const [run,foreign] = await db.insert(productionRuns).values([org,other].map(organizationId=>({organizationId,runNumber:number,stationKey:'roll',status:initial,startedAt,createdByUserId:owner,productionFileStrategy:'rip_managed' as const}))).returning();
    const [member] = await db.insert(productionRunMembers).values({organizationId:org,productionRunId:run.id,productionJobId:job.id,orderLineItemId:line.id,allocatedQuantity:3,remainingQuantity:3}).returning();
    w.bind(run.id,'productionRun');
    const args = {runId:run.id,reason}, post = (id=run.id)=>api.post(`/api/production/runs/${id}/transition`).send({action,reason});
    // Compare business records, not generated identifiers or wall-clock values.
    const state = async()=>{
      const [r] = await db.select().from(productionRuns).where(eq(productionRuns.id,run.id));
      const [j] = await db.select().from(productionJobs).where(eq(productionJobs.id,job.id));
      const [m] = await db.select().from(productionRunMembers).where(eq(productionRunMembers.id,member.id));
      const [parent] = await db.select({state:orders.state,status:orders.status,fulfillment:orders.fulfillmentStatus}).from(orders).where(eq(orders.id,order.id));
      const [item] = await db.select({quantity:orderLineItems.quantity,workflow:orderLineItems.workflowState,status:orderLineItems.status}).from(orderLineItems).where(eq(orderLineItems.id,line.id));
      const audit = await db.select({org:auditLogs.organizationId,actor:auditLogs.userId,description:auditLogs.description,old:auditLogs.oldValues,next:auditLogs.newValues}).from(auditLogs).where(eq(auditLogs.entityId,run.id));
      const events = await db.select({actor:productionEvents.actorUserId,payload:productionEvents.payload}).from(productionEvents).where(eq(productionEvents.productionJobId,job.id));
      return {run:r.status,released:!!r.releasedAt,started:!!r.startedAt,completed:!!r.completedAt,canceled:!!r.canceledAt,cancelReason:r.cancelReason,canceledBy:r.canceledByUserId,
        job:j.status,jobStarted:!!j.startedAt,successful:m.successfulQuantity,completedQty:m.completedQuantity,remaining:m.remainingQuantity,outcome:m.outcomeStatus,key:m.lastOutcomeIdempotencyKey,parent,item,audit,events};
    };
    const before = await state();
    expect(before).toMatchObject({run:initial,job:job.status,successful:0,remaining:3,audit:[],events:[]});
    await post().set('X-Fixture-External','1').expect(403);
    await post(foreign.id).expect(404);
    expect((await w.dispatch(staff,operation,{...args,runId:foreign.id})).status).not.toBe('succeeded');
    expect((await db.select().from(productionRuns).where(eq(productionRuns.id,foreign.id)))[0]).toEqual(foreign);
    expect(await state()).toEqual(before);

    const invalid = action === 'complete' ? 'draft' : action === 'cancel' ? 'in_production' : 'completed';
    await db.update(productionRuns).set({status:invalid}).where(eq(productionRuns.id,run.id));
    const constrained = await state();
    await post().expect(409);
    expect((await w.dispatch(staff,operation,args)).status).not.toBe('succeeded');
    expect(await state()).toEqual(constrained);
    await db.update(productionRuns).set({status:initial}).where(eq(productionRuns.id,run.id));

    const plan = await dispatchNativeGoFixture(w.app,gateway,staff,operation,args);
    expect([403,404]).toContain((await plan.go().set('X-Fixture-Peer','1')).status);
    // Fail at the final audit insert, after the native operation has changed rows.
    // This trigger exists only in the serial disposable PG fixture.
    await pool.query(`CREATE SEQUENCE witness_run_attempt;
      CREATE FUNCTION witness_run_abort() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM nextval('witness_run_attempt'); RAISE EXCEPTION 'fixture run audit abort'; END $$;
      CREATE TRIGGER witness_run_abort BEFORE INSERT ON audit_logs FOR EACH ROW WHEN (NEW.entity_id = '${run.id}') EXECUTE FUNCTION witness_run_abort()`);
    try {
      await post().expect(500);
      expect((await pool.query('SELECT last_value, is_called FROM witness_run_attempt')).rows).toEqual([{last_value:'1',is_called:true}]);
      expect(await state()).toEqual(before);
      const failed = await plan.go().expect(500);
      expect(failed.body.error.code).toBe('turn_failed');
      expect((await pool.query('SELECT last_value, is_called FROM witness_run_attempt')).rows).toEqual([{last_value:'2',is_called:true}]);
      expect(await state()).toEqual(before);
    } finally { await pool.query('DROP TRIGGER witness_run_abort ON audit_logs; DROP FUNCTION witness_run_abort(); DROP SEQUENCE witness_run_attempt'); }
    receipts.push(await w.change(()=>post(),staff,operation,args,state,async()=>{
      await db.delete(productionEvents).where(eq(productionEvents.productionJobId,job.id));
      await db.delete(auditLogs).where(eq(auditLogs.entityId,run.id));
      await db.update(productionJobs).set(job).where(eq(productionJobs.id,job.id));
      await db.update(productionRunMembers).set(member).where(eq(productionRunMembers.id,member.id));
      await db.update(productionRuns).set(run).where(eq(productionRuns.id,run.id));
    },s=>{
      expect(s.parent).toEqual(before.parent);expect(s.item).toEqual(before.item);
      expect(s).toMatchObject({run:target,job:jobTarget,released:action==='release',started:!!startedAt||action==='start',jobStarted:!!startedAt||action==='start',completed:action==='complete',canceled:action==='cancel',canceledBy:action==='cancel'?owner:null,cancelReason:action==='cancel'?reason:null,
        successful:action==='complete'?3:0,completedQty:action==='complete'?3:0,remaining:action==='complete'?0:3,
        audit:[{org,actor:owner,description:action==='complete'?'Production run member outcomes recorded':`Production run ${action}`,old:{status:initial},next:{status:target}}]});
      if(action==='complete')expect(s).toMatchObject({outcome:'completed',key:`complete-as-planned:${run.id}`,events:[{actor:owner,payload:{productionRunMemberId:member.id,successfulQuantity:3,remainingQuantity:0,operatorNote:reason}}]});
      else expect(s.events).toEqual([]);
      if(action==='cancel')expect(s.audit[0].next).toMatchObject({returnedToExistingQueueMemberJobIds:[job.id],unresolvedMemberJobIds:[],reconciliationRequired:false});
    },(browser,result)=>{expect(browser).toEqual({success:true,data:result});expect(browser.data).toMatchObject({id:run.id,status:target});}));
  }
  return receipts;
}
