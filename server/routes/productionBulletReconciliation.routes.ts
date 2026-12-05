import type { Express, RequestHandler } from 'express';
import { z } from 'zod';
import { hasAdminOrOwnerOperationalRole } from '@shared/roleAccess';
import { isPortalCustomerIdentity } from '../services/customerPortalAccessService';
import { auditProductionBullets, inspectProductionBullet, reconcileHistoricalProductionBulletInTransaction } from '../services/productionBulletReconciliationService';
import { withOperationalEventScope } from '../services/operationalDependencyEvents';
import { db } from '../db';
import { createHash } from 'node:crypto';
import { defineStaffRead, defineStaffProtected, staffOperationsFor, staffActorFromRequest, StaffOperationError, type StaffOperationActor } from '../operations';

const applySchema = z.object({
  orderId: z.string().min(1).max(80),
  reason: z.string().trim().min(10).max(1000),
}).strict();
const nativeApply = applySchema.extend({confirmOrderId:z.string().min(1)});
const auditInput = z.object({orderNumber:z.string().trim().min(1).max(100).optional()}).strict();
type RepairResult = Awaited<ReturnType<typeof reconcileHistoricalProductionBulletInTransaction>>;
class RepairConflict extends StaffOperationError {
  constructor(readonly result:RepairResult){super(409,result.before?.exclusionReason ?? 'PRODUCTION_BULLET_CONFLICT');}
}

export function registerProductionBulletReconciliationRoutes(app: Express, middleware: {
  isAuthenticated: RequestHandler; tenantContext: RequestHandler;
}) {
  const operations=staffOperationsFor(app);
  const policy={available:(actor:StaffOperationActor)=>hasAdminOrOwnerOperationalRole(actor.organizationRole),authorize:()=>{}};
  const audit=defineStaffRead({...policy,id:'production.bullets.audit',description:'Audit historical production status pills without changing orders',transports:[{method:'GET',path:'/api/production-bullet-reconciliation'}],input:auditInput,
    read:(actor,input)=>auditProductionBullets(actor.organizationId,input.orderNumber)});
  const apply=defineStaffProtected({...policy,id:'production.bullets.apply',version:'1',description:'Reconcile the production status pill of one historically completed order',transports:[{method:'POST',path:'/api/production-bullet-reconciliation/apply'}],input:applySchema,
    effects:['Synchronize the eligible order to Complete and record its status event and audit; do not send notifications'],
    humanChallenge:(input:z.output<typeof applySchema>)=>({kind:'type_phrase' as const,phrase:input.orderId}),
    preview:async(actor,input,tx)=>{
      const before=await inspectProductionBullet(actor.organizationId,input.orderId,tx);
      if(!before) throw new StaffOperationError(404,'ORDER_NOT_FOUND');
      if(!before.repairEligible && !(before.currentPillKey==='complete' && before.operationalComplete && !before.conflict)) throw new StaffOperationError(409,before.exclusionReason ?? 'PRODUCTION_BULLET_CONFLICT');
      const details={before,reason:input.reason}; return {summary:`Reconcile historical production status for order ${before.orderNumber}`,details,revision:createHash('sha256').update(JSON.stringify(details)).digest('hex')};
    },
    execute:async(actor,input,tx)=>{
      const result=await reconcileHistoricalProductionBulletInTransaction(tx,{...input,organizationId:actor.organizationId,actorUserId:actor.userId,actorUserName:(actor as StaffOperationActor & {displayName?:string}).displayName ?? actor.email});
      if(!result.before) throw new StaffOperationError(404,'ORDER_NOT_FOUND');
      if(!result.changed && !result.before.repairEligible && !(result.before.currentPillKey==='complete' && result.before.operationalComplete && !result.before.conflict)) throw new RepairConflict(result);
      return result;
    }});
  operations.register(audit); operations.register(apply);
  const authorize: RequestHandler = (req, res, next) => {
    if (!req.organizationId || !req.user || isPortalCustomerIdentity(req.user) || !hasAdminOrOwnerOperationalRole(req)) {
      return res.status(403).json({ success: false, code: 'PRODUCTION_BULLET_RECONCILIATION_FORBIDDEN', message: 'Owner or administrator access is required.' });
    }
    next();
  };
  app.get('/api/production-bullet-reconciliation', middleware.isAuthenticated, middleware.tenantContext, authorize, async (req, res) => {
    const parsed = auditInput.safeParse({orderNumber:req.query.orderNumber});
    if (!parsed.success) return res.status(400).json({ success: false, code: 'INVALID_ORDER_NUMBER' });
    try { return res.json({ success: true, dryRun: true, data: await operations.read(audit.id,staffActorFromRequest(req),parsed.data) }); }
    catch (error) {
      if(error instanceof StaffOperationError) return res.status(error.status).json({success:false,code:error.message});
      console.error('[ProductionBulletReconciliation] Audit failed', error); return res.status(500).json({ success: false, code: 'PRODUCTION_BULLET_AUDIT_FAILED' }); }
  });
  app.post('/api/production-bullet-reconciliation/apply', middleware.isAuthenticated, middleware.tenantContext, authorize, async (req, res) => {
    const parsed = nativeApply.safeParse(req.body ?? {});
    if (!parsed.success || parsed.data.orderId !== parsed.data.confirmOrderId) {
      return res.status(400).json({ success: false, code: 'EXPLICIT_ORDER_CONFIRMATION_REQUIRED', message: 'Confirm the exact Order ID and provide a reason.' });
    }
    const actorUserId = (req.user as { id?: string }).id;
    if (!actorUserId) return res.status(403).json({ success: false, code: 'ACTOR_REQUIRED' });
    try {
      const {confirmOrderId,...input}=parsed.data;
      const user=req.user as {firstName?:string;lastName?:string};
      const actor={...staffActorFromRequest(req),displayName:[user.firstName,user.lastName].filter(Boolean).join(' ') || null};
      const result=await withOperationalEventScope(()=>db.transaction(tx=>operations.execute(apply.id,actor,input,tx,{humanChallenge:confirmOrderId})),{origin:'staff'});
      return res.json({ success: true, data: result });
    } catch (error) {
      if(error instanceof RepairConflict) return res.status(409).json({success:false,code:error.message,data:error.result});
      if(error instanceof StaffOperationError) return res.status(error.status).json({success:false,code:error.message});
      console.error('[ProductionBulletReconciliation] Apply failed', error); return res.status(500).json({ success: false, code: 'PRODUCTION_BULLET_RECONCILIATION_FAILED' }); }
  });
}
