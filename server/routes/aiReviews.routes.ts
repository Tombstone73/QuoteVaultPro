import { Router, type Request, type Response, type RequestHandler } from "express";
import {supportMutationQuota} from '../services/ai/supportMutationQuota';
import {defineStaffProtected,StaffOperationError} from '../operations';
import {withOperationalEventScope,afterOperationalCommit} from '../services/operationalDependencyEvents';
import {createHash} from 'node:crypto';
import {db} from '../db';
import { getRequestOrganizationId } from "../tenantContext";
import { AiReviewServiceError, aiReviewService } from "../services/ai/aiReviewService";
import { aiReviewQueue } from "../services/ai/aiReviewQueue";
import { aiProviderResolver } from "../services/ai/aiProviderResolver";
import {z} from 'zod';
import {defineStaffRead,staffOperationsFor,staffActorFromRequest} from '../operations';

function getUserEmail(user: any): string {
  return user?.email ?? user?.claims?.email ?? "";
}

function isOrgAdminOrOwner(req: Request): boolean {
  const orgRole = String((req as any).orgRole ?? "").toLowerCase();
  return orgRole === "owner" || orgRole === "admin";
}

function handleAiReviewError(res: Response, error: unknown): void {
  if(error instanceof StaffOperationError){res.status(error.status).json({success:false,message:error.message});return;}
  if (error instanceof AiReviewServiceError) {
    res.status(error.statusCode).json({
      success: false,
      code: error.code,
      message: error.message,
    });
    return;
  }

  console.error("[AiReviews] Unexpected route error:", error);
  res.status(500).json({
    success: false,
    code: "AI_REVIEW_INTERNAL_ERROR",
    message: "Failed to process AI review request.",
  });
}

const quota = supportMutationQuota(10, 'AI_REVIEW_RATE_LIMITED', 'Too many AI review requests. Please wait before trying again.');

export function registerAiReviewRoutes(
  app: import("express").Express,
  middleware: {
    isAuthenticated: RequestHandler;
    tenantContext: RequestHandler;
  },
): void {
  const { isAuthenticated, tenantContext } = middleware;
  const router = Router();
  const operations=staffOperationsFor(app);
  const current=defineStaffRead({id:'support.bugReview',description:'View the current organization bug review and feature availability.',transports:[{method:'GET',path:'/api/bug-reports/:id/ai-review'}],input:z.object({id:z.string().min(1)}).strict(),available:actor=>actor.organizationRole==='admin'||actor.organizationRole==='owner',authorize:()=>{},
    async read({organizationId},{id}) { const capabilities=await aiProviderResolver.getCapabilities(organizationId,{canManageSettings:true,canRunBugReview:true});return {review:await aiReviewService.getCurrentBugReview(organizationId,id),featureFlags:{enabled:capabilities.enabled && capabilities.features.bugReview,adminsOnly:true},canRun:capabilities.permissions.canRunBugReview}; }
  });
  operations.register(current);

  for (const [id, description, path] of [
    ['support.startBugReview','Start an AI bug review','/api/bug-reports/:id/ai-review'],
    ['support.rerunBugReview','Rerun an AI bug review','/api/ai-reviews/:id/rerun'],
  ] as const) {
    const rerun = id === 'support.rerunBugReview';
    operations.register(defineStaffProtected({id, description, transports:[{method:'POST',path}],version:'1',
    effects:['Persist pending review','Wake native worker after commit; processing may consume provider usage'],
    input:z.object({id:z.string().min(1)}).strict(),
    available:actor=>actor.organizationRole==='owner'||actor.organizationRole==='admin',
    async authorize(actor){const caps=await aiProviderResolver.getCapabilities(actor.organizationId,{canManageSettings:true,canRunBugReview:true});
      if(!caps.enabled||!caps.features.bugReview)throw new AiReviewServiceError('AI_BUG_REVIEW_DISABLED','AI bug review is disabled.',503);
      if(!caps.permissions.canRunBugReview)throw new StaffOperationError(403,'Access denied.');
    },
    async preview(actor,input,tx){const owner=tx?aiReviewService.inTransaction(tx):aiReviewService;
      const target=await owner.reviewTarget(actor.organizationId,input.id,rerun);
      return {summary:description,details:{reference:target.bug.referenceNumber,id:input.id},revision:createHash('sha256').update(JSON.stringify(target)).digest('hex')};},
    async execute(actor,input,tx){await quota.charge(actor);const orgId=actor.organizationId, requester={userId:actor.userId,email:actor.email??'',ipAddress:actor.ipAddress,userAgent:actor.userAgent};
      const service=aiReviewService.inTransaction(tx);
      const job=rerun?await service.rerunReview(orgId,input.id,requester):await service.requestBugReview({orgId,bugReportId:input.id,actor:requester});
      afterOperationalCommit(async()=>aiReviewQueue.enqueue({orgId,reviewId:job.id}));
      return {reviewId:job.id,status:job.status};}
  }));
  }

  router.get("/bug-reports/:id/ai-review", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    if (!isOrgAdminOrOwner(req)) {
      return res.status(403).json({
        success: false,
        code: "AI_REVIEW_PERMISSION_REQUIRED",
        message: "Access denied. Organization Owner or Admin role required.",
      });
    }

    try {
      return res.json({success:true,data:await operations.read(current.id,staffActorFromRequest(req),{id:req.params.id})});
    } catch (error) {
      return handleAiReviewError(res, error);
    }
  });

  router.post("/bug-reports/:id/ai-review", isAuthenticated, tenantContext, quota.middleware, async (req: Request, res: Response) => {
    const orgId = getRequestOrganizationId(req);
    const capabilities = await aiProviderResolver.getCapabilities(orgId, {
      canManageSettings: isOrgAdminOrOwner(req),
      canRunBugReview: isOrgAdminOrOwner(req),
    });
    if (!capabilities.enabled || !capabilities.features.bugReview) {
      return res.status(503).json({
        success: false,
        code: "AI_BUG_REVIEW_DISABLED",
        message: "AI bug review is disabled.",
      });
    }
    if (!isOrgAdminOrOwner(req)) {
      return res.status(403).json({
        success: false,
        code: "AI_REVIEW_PERMISSION_REQUIRED",
        message: "Access denied. Organization Owner or Admin role required.",
      });
    }
    try {
      const actor=quota.prepaid({...staffActorFromRequest(req),email:getUserEmail(req.user)});
      const data=await withOperationalEventScope(()=>db.transaction(tx=>operations.execute('support.startBugReview',actor,{id:req.params.id},tx)));
      return res.status(202).json({success:true,data,message:'AI bug review queued.'});
    } catch (error) {
      return handleAiReviewError(res, error);
    }
  });

  router.post("/ai-reviews/:id/rerun", isAuthenticated, tenantContext, quota.middleware, async (req: Request, res: Response) => {
    const orgId = getRequestOrganizationId(req);
    const capabilities = await aiProviderResolver.getCapabilities(orgId, {
      canManageSettings: isOrgAdminOrOwner(req),
      canRunBugReview: isOrgAdminOrOwner(req),
    });
    if (!capabilities.enabled || !capabilities.features.bugReview) {
      return res.status(503).json({
        success: false,
        code: "AI_BUG_REVIEW_DISABLED",
        message: "AI bug review is disabled.",
      });
    }
    if (!isOrgAdminOrOwner(req)) {
      return res.status(403).json({
        success: false,
        code: "AI_REVIEW_PERMISSION_REQUIRED",
        message: "Access denied. Organization Owner or Admin role required.",
      });
    }
    try {
      const actor=quota.prepaid({...staffActorFromRequest(req),email:getUserEmail(req.user)});
      const data=await withOperationalEventScope(()=>db.transaction(tx=>operations.execute('support.rerunBugReview',actor,{id:req.params.id},tx)));
      return res.status(202).json({success:true,data,message:'AI bug review rerun queued.'});
    } catch (error) {
      return handleAiReviewError(res, error);
    }
  });

  app.use("/api", router);
}
