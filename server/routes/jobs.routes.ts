/**
 * jobs.routes.ts
 *
 * Job Status Config, Line Item Workflow Transition, and Jobs/Production Workflow routes
 * extracted from server/routes.ts.
 *
 * Routes:
 *   GET    /api/settings/job-statuses
 *   POST   /api/settings/job-statuses
 *   PATCH  /api/settings/job-statuses/:id
 *   DELETE /api/settings/job-statuses/:id
 *
 *   POST   /api/line-items/:lineItemId/workflow-transition
 *
 *   GET    /api/jobs
 *   GET    /api/jobs/:id
 *   PATCH  /api/jobs/:id
 *   POST   /api/jobs/:id/notes
 *
 * Placement: server/routes/jobs.routes.ts
 * Registered by: server/routes.ts via registerJobsRoutes
 */

import type { Express } from "express";
import { z } from "zod";
import { eq, and } from "drizzle-orm";
import { jobOperations } from '../operations/jobs';
import { db } from "../db";
import { withOperationalEventScope } from '../services/operationalDependencyEvents';
import { transitionLineItemWorkflowState } from "../services/lineItemWorkflowService";
import {defineStaffProtected,staffOperationsFor,staffActorFromRequest,StaffOperationError,type StaffOperationTransaction} from '../operations';
import {createHash} from 'node:crypto';
import { orderLineItems, orders, auditLogs, prepressSessions } from "@shared/schema";
import { inspectReturnUpstreamOrigin, returnUpstreamInTransaction, returnUpstreamRequestSchema } from "../services/returnUpstreamService";
import { loadLatestArtworkProofSource, retireProofAuthorityForUpstream } from '../services/proofingService';

export function registerJobsRoutes(
  app: Express,
  middleware: {
    isAuthenticated: any;
    tenantContext: any;
    requireOrgOwnerAdmin: any;
    assertInternalUser: (req: any, res: any) => boolean;
  },
): void {
  const { isAuthenticated, tenantContext, requireOrgOwnerAdmin, assertInternalUser } = middleware;

  const upstream=defineStaffProtected({id:'jobs.returnUpstream',version:'1',description:'Return active prepress or proofing work to proofing or design.',
    input:returnUpstreamRequestSchema.extend({lineItemId:z.string().min(1).max(255)}),transports:[{method:'POST',path:'/api/line-items/:lineItemId/return-upstream'}],
    available:a=>['owner','admin'].includes(a.organizationRole??''),authorize:()=>{},authorizeReceipt:async(a,i,tx)=>{await target(a.organizationId,i.lineItemId,tx);},
    effects:['Change the active workflow owner and close active prepress sessions','Retire prior proof authority, resume or synchronize proof as needed, and record the reason and prior work'],
    async preview(a,i,tx){const inspect=async(r:StaffOperationTransaction)=>{
      const args={...i,actorUserId:a.userId,organizationId:a.organizationId};const {line,order,owner,jobs}=await inspectReturnUpstreamOrigin(r,args);
      const proof=await retireProofAuthorityForUpstream(r,{...args,orderId:order.id,previewOnly:true});
      const sessions=await r.select({id:prepressSessions.id,updatedAt:prepressSessions.updatedAt}).from(prepressSessions).where(and(eq(prepressSessions.organizationId,a.organizationId),eq(prepressSessions.lineItemId,line.id),eq(prepressSessions.status,'active'))).orderBy(prepressSessions.id);
      const source=i.destination==='proofing'&&!proof.resumedProofVersionId?await loadLatestArtworkProofSource(r,args):null;
      const details={orderNumber:order.orderNumber,lineItemId:line.id,description:line.description,ownerJobId:owner.id,destination:i.destination,reason:i.reason,proof,artwork:source?.fileName??null,retiringSessions:sessions.map(s=>s.id)};
      return {summary:`Return ${line.description} to ${i.destination}`,details,revision:createHash('sha256').update(JSON.stringify([details,line.updatedAt,order.proofApprovalPolicyOverride,jobs.map((j:any)=>[j.id,j.status,j.updatedAt]).sort(),sessions,source?.sourceId,source?.checksum,source?.updatedAt])).digest('hex')};
    };return tx?inspect(tx):db.transaction(inspect);},execute:(a,i,tx)=>returnUpstreamInTransaction(tx,{...i,organizationId:a.organizationId,actorUserId:a.userId})});
  staffOperationsFor(app).register(upstream);
  app.post("/api/line-items/:lineItemId/return-upstream", isAuthenticated, tenantContext, requireOrgOwnerAdmin, async (req: any, res) => {
    if (!assertInternalUser(req, res)) return;
    try {
      const actor=staffActorFromRequest(req);const data=await withOperationalEventScope(()=>db.transaction(tx=>staffOps.execute(upstream.id,actor,{...req.body,lineItemId:req.params.lineItemId},tx)));
      return res.json({ success: true, data });
    } catch (error: any) {
      if(error instanceof StaffOperationError)return res.status(error.status).json({message:error.message});
      if (error.statusCode && error.statusCode < 500) return res.status(error.statusCode).json({ message: error.message, code: error.code });
      if (["40001", "40P01"].includes(error.code)) return res.status(409).json({ message: "Work changed concurrently. Refresh and try again.", code: "UPSTREAM_CONCURRENT_CHANGE" });
      console.error("Return upstream failed", error);
      return res.status(500).json({ message: "Unable to return work upstream" });
    }
  });

  // ============================================================
  // LINE ITEM WORKFLOW TRANSITION
  // ============================================================

  const workflowInput = z.object({lineItemId:z.string().min(1),
        toState: z.enum([
          "new",
          "needs_design",
          "in_design",
          "awaiting_proof_approval",
          "ready_for_prepress",
          "in_prepress",
          "ready_for_production",
          "in_production",
          "completed",
          "on_hold",
          "canceled",
        ]),
         note: z.string().max(2000).optional().nullable(),
      }).strict();
  async function target(organizationId:string,lineItemId:string,tx?:StaffOperationTransaction){
      const [currentLineItem] = await (tx??db)
        .select({
          id: orderLineItems.id,
          status: orderLineItems.status,
          workflowState: orderLineItems.workflowState,
          designStatus: orderLineItems.designStatus,
          number:orders.orderNumber,orderId:orders.id,description:orderLineItems.description,updatedAt:orderLineItems.updatedAt,
        })
        .from(orderLineItems)
        .innerJoin(orders, eq(orderLineItems.orderId, orders.id))
        .where(and(eq(orderLineItems.id, lineItemId), eq(orders.organizationId, organizationId)))
        .limit(1);

      if(!currentLineItem)throw new StaffOperationError(404,'Line item not found');return currentLineItem;
  }
  const workflow=defineStaffProtected({id:'orders.transitionLineWorkflow',version:'1',description:'Move an internal order line through the native workflow, subject to owner and stage guards.',input:workflowInput,available:actor=>!!actor.organizationRole&&!['customer','portal'].includes(actor.organizationRole),authorize:()=>{},authorizeReceipt:async(actor,input,tx)=>{await target(actor.organizationId,input.lineItemId,tx);},transports:[{method:'POST',path:'/api/line-items/:lineItemId/workflow-transition'}],effects:['Apply the reviewed state and owner station change; close the prior job when required','Reconcile parent production status, emit workflow dependencies, and record the transition audit'],
    async preview(actor,input,tx){const inspect=async(executor:StaffOperationTransaction)=>{const row=await target(actor.organizationId,input.lineItemId,executor);const projection=await transitionLineItemWorkflowState(executor,{...input,organizationId:actor.organizationId,previewWorkflow:true});const details={order:row.number,orderId:row.orderId,description:row.description,note:input.note??null,...projection};return {summary:`Move ${row.description} to ${input.toState}`,details,revision:createHash('sha256').update(JSON.stringify([row,details])).digest('hex')};};return tx?inspect(tx):db.transaction(inspect);},
    async execute(actor,input,tx){const {organizationId,userId}=actor,{lineItemId}=input;const currentLineItem=await target(organizationId,lineItemId,tx);const result=await transitionLineItemWorkflowState(tx, {
          organizationId,
          lineItemId,
          toState: input.toState,
          actorUserId: userId,
          note: input.note ?? null,
          metadata: { source: "api_line_item_workflow_transition" },
        });
      await tx.insert(auditLogs).values({
        organizationId,
        userId,
        userName: actor.email??null,
        actionType: "UPDATE",
        entityType: "order_line_item",
        entityId: lineItemId,
        entityName: `Line item ${lineItemId}`,
        description: `Workflow transition ${result.fromState} -> ${result.toState}`,
        oldValues: { workflowState: currentLineItem.workflowState, status: currentLineItem.status },
        newValues: {
          workflowState: result.toState,
          designStatus:
            input.toState === "needs_design" || input.toState === "in_design"
              ? input.toState
              : currentLineItem.designStatus,
          status: result.lifecycleStatus,
          ownerJobId: result.activeOwnerJobId,
          ownerStationKey: result.activeOwnerStationKey,
          ownerStepKey: result.activeOwnerStepKey,
        },
        ipAddress: actor.ipAddress??null,
        userAgent: actor.userAgent??null,
      } as any);

      return {success:true,data:result};}});
  const staffOps=staffOperationsFor(app);staffOps.register(workflow);
  app.post("/api/line-items/:lineItemId/workflow-transition", isAuthenticated, tenantContext, async (req:any,res)=>{
    try{if(!assertInternalUser(req,res))return;const actor=staffActorFromRequest(req);res.json(await withOperationalEventScope(()=>db.transaction(tx=>staffOps.execute(workflow.id,actor,{...req.body,lineItemId:req.params.lineItemId},tx))));
    } catch (error: any) {
      if(error instanceof StaffOperationError)return res.status(error.status).json({error:error.message});
      const status = error?.statusCode || 500;
      console.error("[Workflow] Error transitioning line item workflow:", error);
      return res.status(status).json({ error: error?.message || "Failed to transition workflow" });
    }
  });

  // ============================================================
  // JOBS & PRODUCTION WORKFLOW
  // ============================================================

  for(const op of jobOperations){
    staffOps.register(op);
    const {method,path}=op.transports[0];
    const handler=async(req:any,res:any)=>{try{
      if(!assertInternalUser(req,res))return;
      const actor=staffActorFromRequest(req), input={...(method==='GET'?req.query:req.body),...req.params};
      const data=op.kind==='read'?await staffOps.read(op.id,actor,input):await db.transaction(tx=>staffOps.execute(op.id,actor,input,tx));
      return res.json(method==='DELETE'?{success:true}:{success:true,data});
    }catch(error:any){const status=error.status??error.statusCode??500;
      return res.status(status).json({error:status>=500?'Job operation failed':error.message});}};
    const policy=path.startsWith('/api/settings/')?[requireOrgOwnerAdmin]:[];
    app[method.toLowerCase() as 'get'|'patch'|'post'|'delete'](path,isAuthenticated,tenantContext,...policy,handler);
  }
}
