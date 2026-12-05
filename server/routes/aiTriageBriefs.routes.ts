import { Router, type Request, type Response, type RequestHandler } from "express";
import {supportMutationQuota} from '../services/ai/supportMutationQuota';
import {defineStaffProtected,StaffOperationError} from '../operations';
import {withOperationalEventScope,afterOperationalCommit} from '../services/operationalDependencyEvents';
import {createHash} from 'node:crypto';
import {db} from '../db';
import { z } from "zod";
import { defineStaffRead, staffOperationsFor, staffActorFromRequest, type StaffOperationActor } from '../operations';
import { getRequestOrganizationId } from "../tenantContext";
import { aiProviderResolver } from "../services/ai/aiProviderResolver";
import {
  AiTriageBriefServiceError,
  aiTriageBriefService,
} from "../services/ai/aiTriageBriefService";
import { aiTriageBriefQueue } from "../services/ai/aiTriageBriefQueue";
import { buildAiTriageBriefPdfFilename, generateAiTriageBriefPdfBytes } from "../lib/aiTriageBriefPdf";
import {supportFileDelivery} from '../services/bugReports/supportFileDelivery';
import {activeTriageFeedbackStatusValues} from '@shared/aiTriageBriefContracts';

function getUserEmail(user: any): string {
  return user?.email ?? user?.claims?.email ?? "";
}

function isOrgAdminOrOwner(req: Request): boolean {
  const orgRole = String((req as any).orgRole ?? "").toLowerCase();
  return orgRole === "owner" || orgRole === "admin";
}

function handleTriageBriefError(res: Response, error: unknown): void {
  if(error instanceof StaffOperationError){res.status(error.status).json({success:false,message:error.message});return;}
  if (error instanceof AiTriageBriefServiceError) {
    res.status(error.statusCode).json({
      success: false,
      code: error.code,
      message: error.message,
    });
    return;
  }

  console.error("[AiTriageBriefs] Unexpected route error:", error);
  res.status(500).json({
    success: false,
    code: "AI_TRIAGE_BRIEF_INTERNAL_ERROR",
    message: "Failed to process AI triage brief request.",
  });
}

const triageBriefFilterSchema = z.object({
  status: z.string().optional(),
  severity: z.enum(["low", "medium", "high", "critical", "all"]).optional(),
  type: z.enum(["bug", "feature", "all"]).default("all"),
  limit: z.coerce.number().int().min(1).max(200).default(100),
}).strict();

const quota = supportMutationQuota(5, 'AI_TRIAGE_BRIEF_RATE_LIMITED', 'Too many AI triage brief requests. Please wait before trying again.');

export function registerAiTriageBriefRoutes(
  app: import("express").Express,
  middleware: {
    isAuthenticated: RequestHandler;
    tenantContext: RequestHandler;
  },
): void {
  const { isAuthenticated, tenantContext } = middleware;
  const router = Router();
  const operations = staffOperationsFor(app);
  const policy = { available: (actor:StaffOperationActor) => actor.organizationRole === 'owner' || actor.organizationRole === 'admin', authorize: () => {} };
  const list = defineStaffRead({...policy, id:'support.triageBriefs',description:'List organization triage briefs with current generation availability.',input:z.object({}).strict(),transports:[{method:'GET',path:'/api/bug-reports/ai-triage-briefs'}],
    async read({organizationId}) { const capabilities=await aiProviderResolver.getCapabilities(organizationId,{canManageSettings:true,canRunBugReview:true});return {briefs:await aiTriageBriefService.listBriefs(organizationId),canGenerate:capabilities.permissions.canGenerateTriageBrief,featureEnabled:capabilities.enabled && capabilities.features.triageBrief}; }
  });
  const detail = defineStaffRead({...policy,id:'support.triageBrief',description:'View an organization triage brief.',input:z.object({id:z.string().min(1)}).strict(),transports:[{method:'GET',path:'/api/bug-reports/ai-triage-briefs/:id'}],
    read:({organizationId},{id})=>aiTriageBriefService.getBrief(organizationId,id)
  });
  operations.register(list);
  operations.register(detail);
  const pdf=supportFileDelivery<NonNullable<Awaited<ReturnType<typeof aiTriageBriefService.getBrief>>>>();
  const pdfOperation=defineStaffRead({...policy,id:'support.triageBriefPdf',description:'Open the authenticated PDF for a completed organization brief.',transports:[{method:'GET',path:'/api/bug-reports/ai-triage-briefs/:id/pdf'}],input:z.object({id:z.string().regex(/^[A-Za-z0-9_-]+$/)}).strict(),
    async read(actor,{id}){const brief=await aiTriageBriefService.getBrief(actor.organizationId,id);
      if(!brief)throw new AiTriageBriefServiceError('AI_TRIAGE_BRIEF_NOT_FOUND','AI triage brief not found.',404);
      if(brief.status!=='completed'||!brief.result)throw new AiTriageBriefServiceError('AI_TRIAGE_BRIEF_NOT_COMPLETED','Only completed AI triage briefs can be exported as PDF.',409);
      return pdf.prepare(`/api/bug-reports/ai-triage-briefs/${id}/pdf`,brief);}});
  operations.register(pdfOperation);

  operations.register(defineStaffProtected({
    id:'support.generateTriageBrief',description:'Generate an AI triage brief', transports:[{method:'POST',path:'/api/bug-reports/ai-triage-brief'}],version:'1',
    effects:['Persist pending brief','Wake native worker after commit; processing may consume provider usage'],
    input:z.object({filters:triageBriefFilterSchema}).strict(),
    choices:()=>({status:['all',...activeTriageFeedbackStatusValues],severity:['all','low','medium','high','critical'],type:['all','bug','feature']}),
    available:actor=>actor.organizationRole==='owner'||actor.organizationRole==='admin',
    async authorize(actor){const caps=await aiProviderResolver.getCapabilities(actor.organizationId,{canManageSettings:true,canRunBugReview:true});
      if(!caps.enabled||!caps.features.triageBrief)throw new AiTriageBriefServiceError('AI_TRIAGE_BRIEF_DISABLED','AI Triage Brief is disabled.',503);
      if(!caps.permissions.canGenerateTriageBrief)throw new StaffOperationError(403,'Access denied.');
    },
    async preview(actor,input,tx){const owner=tx?aiTriageBriefService.inTransaction(tx):aiTriageBriefService;
      const target=await owner.briefTargets(actor.organizationId,input.filters);
      if(!target.length)throw new StaffOperationError(400,'No matching open or in-review feedback items.');
      return {summary:'Generate an AI triage brief',details:{filters:input.filters,reports:target.length},revision:createHash('sha256').update(JSON.stringify(target)).digest('hex')};},
    async execute(actor,input,tx){await quota.charge(actor);const orgId=actor.organizationId, requester={userId:actor.userId,email:actor.email??'',ipAddress:actor.ipAddress,userAgent:actor.userAgent};
      const job=await aiTriageBriefService.inTransaction(tx).requestTriageBrief({orgId,filters:input.filters,actor:requester});
      afterOperationalCommit(async()=>aiTriageBriefQueue.enqueue({orgId,briefId:job.id}));
      return {briefId:job.id,status:job.status};}
  }));

  router.get("/bug-reports/ai-triage-briefs", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    if (!isOrgAdminOrOwner(req)) {
      return res.status(403).json({
        success: false,
        code: "AI_TRIAGE_BRIEF_PERMISSION_REQUIRED",
        message: "Access denied. Organization Owner or Admin role required.",
      });
    }

    try {
      return res.json({ success:true, data:await operations.read(list.id,staffActorFromRequest(req),{}) });
    } catch (error) {
      return handleTriageBriefError(res, error);
    }
  });

  router.get("/bug-reports/ai-triage-briefs/:id", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    if (!isOrgAdminOrOwner(req)) {
      return res.status(403).json({
        success: false,
        code: "AI_TRIAGE_BRIEF_PERMISSION_REQUIRED",
        message: "Access denied. Organization Owner or Admin role required.",
      });
    }

    try {
      const brief = await operations.read(detail.id,staffActorFromRequest(req),{id:req.params.id});
      if (!brief) {
        return res.status(404).json({
          success: false,
          code: "AI_TRIAGE_BRIEF_NOT_FOUND",
          message: "AI triage brief not found.",
        });
      }
      return res.json({ success: true, data: brief });
    } catch (error) {
      return handleTriageBriefError(res, error);
    }
  });

  router.get("/bug-reports/ai-triage-briefs/:id/pdf", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    if (!isOrgAdminOrOwner(req)) {
      return res.status(403).json({
        success: false,
        code: "AI_TRIAGE_BRIEF_PERMISSION_REQUIRED",
        message: "Access denied. Organization Owner or Admin role required.",
      });
    }

    try {
      const brief=pdf.take(await operations.read(pdfOperation.id,staffActorFromRequest(req),{id:req.params.id}));

      const pdfBytes = await generateAiTriageBriefPdfBytes(brief);
      const filename = buildAiTriageBriefPdfFilename(brief.completedAt ?? brief.createdAt);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      return res.status(200).send(Buffer.from(pdfBytes));
    } catch (error) {
      return handleTriageBriefError(res, error);
    }
  });

  router.post("/bug-reports/ai-triage-brief", isAuthenticated, tenantContext, quota.middleware, async (req: Request, res: Response) => {
    if (!isOrgAdminOrOwner(req)) {
      return res.status(403).json({
        success: false,
        code: "AI_TRIAGE_BRIEF_PERMISSION_REQUIRED",
        message: "Access denied. Organization Owner or Admin role required.",
      });
    }

    const parse = triageBriefFilterSchema.safeParse(req.body?.filters ?? {});
    if (!parse.success) {
      return res.status(400).json({
        success: false,
        code: "AI_TRIAGE_BRIEF_INVALID_FILTERS",
        message: "Invalid AI triage brief filters.",
        errors: parse.error.flatten().fieldErrors,
      });
    }

    const orgId = getRequestOrganizationId(req);
    const capabilities = await aiProviderResolver.getCapabilities(orgId, {
      canManageSettings: isOrgAdminOrOwner(req),
      canRunBugReview: isOrgAdminOrOwner(req),
    });
    if (!capabilities.enabled || !capabilities.features.triageBrief) {
      return res.status(503).json({
        success: false,
        code: "AI_TRIAGE_BRIEF_DISABLED",
        message: "AI Triage Brief is disabled.",
      });
    }
    if (!capabilities.permissions.canGenerateTriageBrief) {
      return res.status(403).json({
        success: false,
        code: "AI_TRIAGE_BRIEF_PERMISSION_REQUIRED",
        message: "Access denied. Organization Owner or Admin role required.",
      });
    }

    try {
      const actor=quota.prepaid({...staffActorFromRequest(req),email:getUserEmail(req.user)});
      const data=await withOperationalEventScope(()=>db.transaction(tx=>operations.execute('support.generateTriageBrief',actor,{filters:parse.data},tx)));
      return res.status(202).json({success:true,data,message:'AI triage brief queued.'});
    } catch (error) {
      return handleTriageBriefError(res, error);
    }
  });

  app.use("/api", router);
}
