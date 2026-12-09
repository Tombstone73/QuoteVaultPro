import type { Express, Request, RequestHandler, Response } from "express";
import { z } from "zod";
import { fromZodError } from "zod-validation-error";
import { staffActorFromRequest, staffOperationsFor, StaffOperationError } from "../operations";
import { db } from "../db";
import { registerProductPlanningOperations,
  AlreadyPushedError,
  createEpicDraftSchema,
  createFromBugSummarySchema,
  createReleaseSchema,
  createWorkItemSchema,
  csvPreviewSchema,
  listQuerySchema,
} from "../services/productPlanningOperations";

import {registerPlanningAnalysisOperations} from "../services/productPlanningAnalysisOperations";
import {type PlanningProviderDependencies, planningSubmissionResult, registerPlanningSubmissionStatus} from "../services/productPlanningProviderSubmissions";
import {withOperationalEventScope} from "../services/operationalDependencyEvents";


const updateWorkItemSchema = createWorkItemSchema.partial();

const csvCommitSchema = csvPreviewSchema.extend({
  allowDuplicates: z.boolean().optional().default(false),
  rows: z.array(z.unknown()).optional(),
});


const updateReleaseSchema = createReleaseSchema.partial();

function canAccessProductPlanning(req: Request): boolean {
  const user = req.user as any;
  if (user?.isPlatformAdmin || user?.isPlatformDeveloper) return true;
  const orgRole = ((req as any).orgRole ?? (req as any).actorOrgRole ?? user?.role ?? "").toLowerCase();
  return orgRole === "owner" || orgRole === "admin";
}

function requireProductPlanningAccess(req: Request, res: Response): boolean {
  if (!canAccessProductPlanning(req)) {
    res.status(403).json({
      success: false,
      message: "Access denied. Product Planning requires developer or admin access.",
    });
    return false;
  }
  return true;
}

export function registerProductPlanningRoutes(
  app: Express,
  middleware: {
    planningProvider?: PlanningProviderDependencies;
    isAuthenticated: RequestHandler;
    tenantContext: RequestHandler;
    assertInternalUser: (req: any, res: any) => boolean;
  },
): void {
  const { isAuthenticated, tenantContext, assertInternalUser } = middleware;
  const operations = staffOperationsFor(app);
  registerProductPlanningOperations(operations);
  registerPlanningAnalysisOperations(operations,middleware.planningProvider);
  registerPlanningSubmissionStatus(operations);
  app.get('/api/product-planning/provider-submissions',isAuthenticated,tenantContext,async(req,res)=>{
    if (!assertInternalUser(req,res) || !requireProductPlanningAccess(req,res)) return;
    try {
      const data = await operations.read('productPlanning.submissionStatus',staffActorFromRequest(req),req.query);
      res.json({success:true,data});
    } catch (error) {res.status(error instanceof StaffOperationError ? error.status : 500).json({success:false,message:'Could not inspect planning submissions.'});}
  });

  app.get("/api/product-planning/ai/readiness", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const data = await operations.read("productPlanning.inspectAiReadiness", actor, {});
      res.json({ success: true, data });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, message: error.message });
      console.error("[ProductPlanning] AI readiness failed:", error);
      res.status(500).json({ success: false, message: "Failed to check Product Planning AI readiness." });
    }
  });

  app.get("/api/product-planning/ai/analyses", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const data = await operations.read("productPlanning.listAnalyses", actor, req.query);
      res.json({ success: true, data });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, message: error.message });
      if (error instanceof z.ZodError) return res.status(400).json({ success: false, message: fromZodError(error).message });
      console.error("[ProductPlanning] AI analysis list failed:", error);
      res.status(500).json({ success: false, message: "Failed to list Product Planning AI analyses." });
    }
  });

  app.get("/api/product-planning/ai/analyses/latest", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const data = await operations.read("productPlanning.latestAnalysis", actor, req.query);
      res.json({ success: true, data });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, message: error.message });
      if (error instanceof z.ZodError) return res.status(400).json({ success: false, message: fromZodError(error).message });
      console.error("[ProductPlanning] Latest AI analysis failed:", error);
      res.status(500).json({ success: false, message: "Failed to load latest Product Planning AI analysis." });
    }
  });

  app.get("/api/product-planning/releases", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const data = await operations.read("productPlanning.listReleases", actor, { includeArchived: req.query.includeArchived === "true" });
      res.json({ success: true, data });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, message: error.message });
      console.error("[ProductPlanning] Release list failed:", error);
      res.status(500).json({ success: false, message: "Failed to list Product Planning releases." });
    }
  });

  app.post("/api/product-planning/releases", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const data = await db.transaction(tx => operations.execute("productPlanning.createRelease", actor, createReleaseSchema.parse(req.body ?? {}), tx));
      res.status(201).json({ success: true, data, message: "Product Planning release created." });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, message: error.message });
      if (error instanceof z.ZodError) return res.status(400).json({ success: false, message: fromZodError(error).message });
      const err = error as any;
      if (err?.code === "23505") return res.status(409).json({ success: false, message: "A release with this name already exists." });
      console.error("[ProductPlanning] Release create failed:", error);
      res.status(500).json({ success: false, message: "Failed to create Product Planning release." });
    }
  });

  app.patch("/api/product-planning/releases/:id", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const data = await db.transaction(tx => operations.execute("productPlanning.updateRelease", actor, { id: req.params.id, changes: updateReleaseSchema.parse(req.body ?? {}) }, tx));
      res.json({ success: true, data, message: "Product Planning release updated." });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, message: error.message });
      if (error instanceof z.ZodError) return res.status(400).json({ success: false, message: fromZodError(error).message });
      const err = error as any;
      if (err?.code === "23505") return res.status(409).json({ success: false, message: "A release with this name already exists." });
      console.error("[ProductPlanning] Release update failed:", error);
      res.status(500).json({ success: false, message: "Failed to update Product Planning release." });
    }
  });

  app.get("/api/product-planning/work-items", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const data = await operations.read("productPlanning.listWorkItems", actor, listQuerySchema.parse(req.query));
      res.json({ success: true, data });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, message: error.message });
      if (error instanceof z.ZodError) return res.status(400).json({ success: false, message: fromZodError(error).message });
      console.error("[ProductPlanning] List failed:", error);
      res.status(500).json({ success: false, message: "Failed to list Product Planning work items." });
    }
  });

  app.get("/api/product-planning/work-items/:id", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const data = await operations.read("productPlanning.inspectWorkItem", actor, { id: req.params.id });
      res.json({ success: true, data });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, message: error.message });
      console.error("[ProductPlanning] Detail failed:", error);
      res.status(500).json({ success: false, message: "Failed to fetch Product Planning work item." });
    }
  });

  app.get("/api/product-planning/work-items/:id/ai-suggestions", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const data = await operations.read("productPlanning.listSuggestions", actor, { id: req.params.id });
      res.json({ success: true, data });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, message: error.message });
      console.error("[ProductPlanning] AI suggestion list failed:", error);
      res.status(500).json({ success: false, message: "Failed to list Product Planning AI suggestions." });
    }
  });

  app.post("/api/product-planning/work-items/:id/ai-suggestions", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const {workItemId: _ignoredBodyTarget, ...fields} = req.body ?? {};
      const data = await db.transaction(tx => operations.execute("productPlanning.createSuggestion", actor, {...fields, id: req.params.id}, tx));
      res.status(201).json({success: true, data, message: "AI suggestion created."});
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({success: false, message: error.message});
      if (error instanceof z.ZodError) return res.status(400).json({ success: false, message: fromZodError(error).message });
      console.error("[ProductPlanning] AI suggestion create failed:", error);
      res.status(500).json({ success: false, message: "Failed to create Product Planning AI suggestion." });
    }
  });

  app.post(["/api/product-planning/work-items/:id/ai/analyze", "/api/product-planning/work-items/:id/ai-review"], isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const ticket = await withOperationalEventScope(() => db.transaction(tx => operations.execute('productPlanning.analyzeWorkItem', actor, {id: req.params.id}, tx))) as {submissionId: string};
      const data = await planningSubmissionResult(actor,ticket.submissionId);
      res.status(201).json({success:true, data, message: "AI review suggestions generated."});
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({success:false,message:error.message});
      console.error("[ProductPlanning] AI review failed:", error);
      res.status(500).json({ success: false, message: "Failed to generate Product Planning AI review." });
    }
  });

  app.post(["/api/product-planning/work-items/:id/find-duplicates", "/api/product-planning/work-items/:id/find-similar"], isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const data = await db.transaction(tx => operations.execute("productPlanning.suggestDuplicates", actor, {id: req.params.id}, tx));
      res.status(201).json({success: true, data, message: "Possible duplicates generated for review."});
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({success: false, message: error.message});
      console.error("[ProductPlanning] Similar item review failed:", error);
      res.status(500).json({ success: false, message: "Failed to find similar Product Planning items." });
    }
  });

  app.post("/api/product-planning/work-items/:id/generate-implementation-notes", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const ticket = await withOperationalEventScope(() => db.transaction(tx => operations.execute('productPlanning.generateImplementationNotes', actor, {id: req.params.id}, tx))) as {submissionId: string};
      const data = await planningSubmissionResult(actor,ticket.submissionId);
      res.status(201).json({success:true, data, message: "Implementation notes suggestion generated."});
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({success:false,message:error.message});
      console.error("[ProductPlanning] Implementation notes generation failed:", error);
      res.status(500).json({ success: false, message: "Failed to generate implementation notes." });
    }
  });

  app.post("/api/product-planning/work-items/:id/suggest-epic", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const ticket = await withOperationalEventScope(() => db.transaction(tx => operations.execute('productPlanning.suggestWorkItemEpic', actor, {id: req.params.id}, tx))) as {submissionId: string};
      const data = await planningSubmissionResult(actor,ticket.submissionId);
      res.status(201).json({success:true, data, message: "Epic suggestion generated."});
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({success:false,message:error.message});
      console.error("[ProductPlanning] Epic suggestion failed:", error);
      res.status(500).json({ success: false, message: "Failed to generate epic suggestion." });
    }
  });

  app.post("/api/product-planning/work-items/:id/suggest-roadmap-placement", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const data = await db.transaction(tx => operations.execute("productPlanning.suggestPlacement", actor, {id: req.params.id}, tx));
      res.status(201).json({success: true, data, message: "Roadmap placement suggestion generated."});
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({success: false, message: error.message});
      console.error("[ProductPlanning] Roadmap placement suggestion failed:", error);
      res.status(500).json({ success: false, message: "Failed to generate roadmap placement suggestion." });
    }
  });

  app.post(["/api/product-planning/ai-suggestions/:suggestionId/accept", "/api/product-planning/work-items/:id/ai-suggestions/:suggestionId/accept"], isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const data = await db.transaction(tx => operations.execute("productPlanning.acceptSuggestion", actor, {id: req.params.id, suggestionId: req.params.suggestionId}, tx));
      res.json({success: true, data, message: (data as {workItem: unknown}).workItem ? "AI suggestion accepted and applied." : "AI suggestion accepted for history."});
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({success: false, message: error.message});
      console.error("[ProductPlanning] AI suggestion accept failed:", error);
      res.status(500).json({ success: false, message: error instanceof Error ? error.message : "Failed to accept AI suggestion." });
    }
  });

  app.post(["/api/product-planning/ai-suggestions/:suggestionId/reject", "/api/product-planning/work-items/:id/ai-suggestions/:suggestionId/reject"], isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const data = await db.transaction(tx => operations.execute("productPlanning.rejectSuggestion", actor, {id: req.params.id, suggestionId: req.params.suggestionId}, tx));
      res.json({success: true, data, message: "AI suggestion rejected."});
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({success: false, message: error.message});
      console.error("[ProductPlanning] AI suggestion reject failed:", error);
      res.status(500).json({ success: false, message: "Failed to reject AI suggestion." });
    }
  });

  app.get("/api/product-planning/work-items/:id/dependencies", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const data = await operations.read("productPlanning.listDependencies", actor, { id: req.params.id });
      res.json({ success: true, data });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, message: error.message });
      console.error("[ProductPlanning] Dependency list failed:", error);
      res.status(500).json({ success: false, message: "Failed to list Product Planning dependencies." });
    }
  });

  app.post("/api/product-planning/work-items/:id/dependencies", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const data = await db.transaction(tx => operations.execute("productPlanning.addDependency", actor, {...req.body, id: req.params.id}, tx));
      res.status(201).json({success: true, data, message: "Product Planning dependency created."});
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({success: false, message: error.message});
      if (error instanceof z.ZodError) return res.status(400).json({ success: false, message: fromZodError(error).message });
      const err = error as any;
      if (err?.code === "23505") return res.status(409).json({ success: false, message: "This dependency already exists." });
      console.error("[ProductPlanning] Dependency create failed:", error);
      res.status(500).json({ success: false, message: "Failed to create Product Planning dependency." });
    }
  });

  app.delete("/api/product-planning/work-items/:id/dependencies/:dependencyId", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const data = await db.transaction(tx => operations.execute("productPlanning.removeDependency", actor, {id: req.params.id, dependencyId: req.params.dependencyId}, tx));
      res.json({success: true, data, message: "Product Planning dependency removed."});
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({success: false, message: error.message});
      console.error("[ProductPlanning] Dependency delete failed:", error);
      res.status(500).json({ success: false, message: "Failed to remove Product Planning dependency." });
    }
  });

  app.post("/api/product-planning/work-items", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const data = await db.transaction(tx => operations.execute("productPlanning.createWorkItem", actor, createWorkItemSchema.parse(req.body ?? {}), tx));
      res.status(201).json({success: true, data, message: "Product Planning work item created."});
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, message: error.message });
      if (error instanceof z.ZodError) {
        return res.status(400).json({ success: false, message: "Validation failed", errors: error.flatten().fieldErrors });
      }
      console.error("[ProductPlanning] Create failed:", error);
      res.status(500).json({ success: false, message: "Failed to create Product Planning work item." });
    }
  });

  app.patch("/api/product-planning/work-items/:id", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const data = await db.transaction(tx => operations.execute("productPlanning.updateWorkItem", actor, { id: req.params.id, changes: updateWorkItemSchema.parse(req.body ?? {}) }, tx));
      res.json({success: true, data, message: "Product Planning work item updated."});
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, message: error.message });
      if (error instanceof z.ZodError) {
        return res.status(400).json({ success: false, message: "Validation failed", errors: error.flatten().fieldErrors });
      }
      console.error("[ProductPlanning] Update failed:", error);
      res.status(500).json({ success: false, message: "Failed to update Product Planning work item." });
    }
  });

  app.post("/api/product-planning/work-items/:id/archive", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const data = await db.transaction(tx => operations.execute("productPlanning.archiveWorkItem", actor, { id: req.params.id }, tx));
      res.json({ success: true, data, message: "Product Planning work item archived." });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, message: error.message });
      console.error("[ProductPlanning] Archive failed:", error);
      res.status(500).json({ success: false, message: "Failed to archive Product Planning work item." });
    }
  });

  app.post("/api/product-planning/work-items/:id/move-status", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const data = await db.transaction(tx => operations.execute("productPlanning.moveStatus", actor, { ...req.body, id: req.params.id }, tx));
      res.json({ success: true, data, message: "Product Planning status updated." });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, message: error.message });
      if (error instanceof z.ZodError) return res.status(400).json({ success: false, message: fromZodError(error).message });
      console.error("[ProductPlanning] Move status failed:", error);
      res.status(500).json({ success: false, message: "Failed to move Product Planning work item status." });
    }
  });

  app.post("/api/product-planning/work-items/:id/move-phase", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const data = await db.transaction(tx => operations.execute("productPlanning.movePhase", actor, { ...req.body, id: req.params.id }, tx));
      res.json({ success: true, data, message: "Product Planning phase updated." });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, message: error.message });
      if (error instanceof z.ZodError) return res.status(400).json({ success: false, message: fromZodError(error).message });
      console.error("[ProductPlanning] Move phase failed:", error);
      res.status(500).json({ success: false, message: "Failed to move Product Planning work item phase." });
    }
  });

  app.post("/api/product-planning/work-items/reorder", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const data = await db.transaction(tx => operations.execute("productPlanning.reorderWorkItems", actor, req.body, tx));
      res.json({success: true, data, message: "Product Planning work items reordered."});
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, message: error.message });
      if (error instanceof z.ZodError) return res.status(400).json({ success: false, message: fromZodError(error).message });
      console.error("[ProductPlanning] Reorder failed:", error);
      res.status(500).json({ success: false, message: "Failed to reorder Product Planning work items." });
    }
  });

  app.get("/api/product-planning/dashboard", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const data = await operations.read("productPlanning.inspectDashboard", actor, {});
      res.json({ success: true, data });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, message: error.message });
      console.error("[ProductPlanning] Dashboard failed:", error);
      res.status(500).json({ success: false, message: "Failed to load Product Planning dashboard." });
    }
  });

  app.post("/api/product-planning/roadmap/suggest-grouping", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const data = await db.transaction(tx => operations.execute("productPlanning.suggestGrouping", actor, {}, tx));
      res.status(201).json({success: true, data, message: "Roadmap grouping suggestions generated."});
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({success: false, message: error.message});
      console.error("[ProductPlanning] Roadmap AI grouping failed:", error);
      res.status(500).json({ success: false, message: "Failed to generate roadmap suggestions." });
    }
  });

  app.post("/api/product-planning/ai/analyze-backlog", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const ticket = await withOperationalEventScope(() => db.transaction(tx => operations.execute('productPlanning.analyzeBacklog', actor, {}, tx))) as {submissionId: string};
      const data = await planningSubmissionResult(actor,ticket.submissionId);
      res.status(201).json({success:true, data, message: "Backlog analysis generated."});
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({success:false,message:error.message});
      console.error("[ProductPlanning] Backlog AI analysis failed:", error);
      res.status(500).json({ success: false, message: "Failed to generate backlog analysis." });
    }
  });

  app.post("/api/product-planning/ai/suggest-epics", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const ticket = await withOperationalEventScope(() => db.transaction(tx => operations.execute('productPlanning.suggestEpics', actor, {}, tx))) as {submissionId: string};
      const data = await planningSubmissionResult(actor,ticket.submissionId);
      res.status(201).json({success:true, data, message: "Epic suggestions generated."});
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({success:false,message:error.message});
      console.error("[ProductPlanning] Epic discovery failed:", error);
      res.status(500).json({ success: false, message: "Failed to generate epic suggestions." });
    }
  });

  app.post("/api/product-planning/ai/epic-drafts", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const data = await db.transaction(tx => operations.execute("productPlanning.createEpicDraft", actor, createEpicDraftSchema.parse(req.body), tx));
      res.status(201).json({success: true, data, message: "Epic draft created."});
    } catch (error) {
      if (error instanceof AlreadyPushedError) return res.status(409).json({success: false, code: "BUG_REPORT_ALREADY_PUSHED", message: error.message, data: error.item});
      if (error instanceof StaffOperationError) return res.status(error.status).json({success: false, message: error.message});
      if (error instanceof z.ZodError) return res.status(400).json({ success: false, message: fromZodError(error).message });
      console.error("[ProductPlanning] Epic draft create failed:", error);
      res.status(500).json({ success: false, message: "Failed to create Product Planning epic draft." });
    }
  });

  app.post("/api/product-planning/ai/go-live-readiness", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const ticket = await withOperationalEventScope(() => db.transaction(tx => operations.execute('productPlanning.goLiveReadiness', actor, {}, tx))) as {submissionId: string};
      const data = await planningSubmissionResult(actor,ticket.submissionId);
      res.status(201).json({success:true, data, message: "Go-live readiness generated."});
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({success:false,message:error.message});
      console.error("[ProductPlanning] Go-live readiness failed:", error);
      res.status(500).json({ success: false, message: "Failed to generate go-live readiness." });
    }
  });

  app.post("/api/product-planning/ai/backlog-health", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const ticket = await withOperationalEventScope(() => db.transaction(tx => operations.execute('productPlanning.backlogHealth', actor, {}, tx))) as {submissionId: string};
      const data = await planningSubmissionResult(actor,ticket.submissionId);
      res.status(201).json({success:true, data, message: "Backlog health generated."});
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({success:false,message:error.message});
      console.error("[ProductPlanning] Backlog health failed:", error);
      res.status(500).json({ success: false, message: "Failed to generate backlog health." });
    }
  });

  app.post("/api/product-planning/roadmap/analyze", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const ticket = await withOperationalEventScope(() => db.transaction(tx => operations.execute('productPlanning.analyzeRoadmap', actor, {}, tx))) as {submissionId: string};
      const data = await planningSubmissionResult(actor,ticket.submissionId);
      res.status(201).json({success:true, data, message: "Roadmap analysis generated."});
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({success:false,message:error.message});
      console.error("[ProductPlanning] Roadmap analysis failed:", error);
      res.status(500).json({ success: false, message: "Failed to generate roadmap analysis." });
    }
  });

  app.post("/api/product-planning/admin/reset", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const data = await db.transaction(tx => operations.execute('productPlanning.reset',actor,{},tx,{humanChallenge:req.body?.confirmation}),{isolationLevel:'serializable'});
      res.json({success:true,data,message:'Product Planning data reset completed for the current organization.'});
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({success:false,message:error.message});
      console.error("[ProductPlanning] Reset failed:", error);
      res.status(500).json({ success: false, message: "Failed to reset Product Planning data." });
    }
  });

  app.post("/api/product-planning/import/csv/preview", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const data = await operations.read("productPlanning.previewCsvImport", actor, req.body);
      res.json({success: true, data});
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, message: error.message });
      if (error instanceof z.ZodError) return res.status(400).json({ success: false, message: fromZodError(error).message });
      console.error("[ProductPlanning] CSV preview failed:", error);
      res.status(500).json({ success: false, message: "Failed to preview Product Planning CSV." });
    }
  });

  app.post("/api/product-planning/import/csv/ai-review", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const ticket = await withOperationalEventScope(() => db.transaction(tx => operations.execute('productPlanning.reviewCsvImport', actor, req.body, tx))) as {submissionId: string};
      const data = await planningSubmissionResult(actor,ticket.submissionId);
      res.status(201).json({success:true, data, message: "Import cleanup suggestions generated."});
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({success:false,message:error.message});
      if (error instanceof z.ZodError) return res.status(400).json({ success: false, message: fromZodError(error).message });
      console.error("[ProductPlanning] Import AI review failed:", error);
      res.status(500).json({ success: false, message: "Failed to generate import cleanup suggestions." });
    }
  });

  app.post("/api/product-planning/imports/:batchId/analyze", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const ticket = await withOperationalEventScope(() => db.transaction(tx => operations.execute('productPlanning.analyzeImportBatch', actor, {batchId: req.params.batchId}, tx))) as {submissionId: string};
      const data = await planningSubmissionResult(actor,ticket.submissionId);
      res.status(201).json({success:true, data, message: "Imported backlog analysis generated."});
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({success:false,message:error.message});
      console.error("[ProductPlanning] Import batch analysis failed:", error);
      res.status(500).json({ success: false, message: "Failed to analyze imported backlog." });
    }
  });

  app.post("/api/product-planning/import/csv/commit", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const {rows: _ignoredClientRows, ...source} = csvCommitSchema.parse(req.body ?? {});
      const actor = staffActorFromRequest(req);
      const data = await db.transaction(tx => operations.execute("productPlanning.commitCsvImport", actor, source, tx));
      res.status(201).json({success: true, data, message: "Product Planning CSV import completed."});
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({success: false, message: error.message});
      if (error instanceof z.ZodError) return res.status(400).json({ success: false, message: fromZodError(error).message });
      console.error("[ProductPlanning] CSV commit failed:", error);
      res.status(500).json({ success: false, message: "Failed to commit Product Planning CSV import." });
    }
  });

  app.get("/api/product-planning/imports", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const data = await operations.read("productPlanning.listImports", actor, {});
      res.json({ success: true, data });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, message: error.message });
      console.error("[ProductPlanning] Import history failed:", error);
      res.status(500).json({ success: false, message: "Failed to load Product Planning imports." });
    }
  });

  app.post("/api/bug-reports/:id/product-planning-summary", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const ticket = await withOperationalEventScope(() => db.transaction(tx => operations.execute('productPlanning.bugSummary', actor, {id: req.params.id}, tx))) as {submissionId: string};
      const data = await planningSubmissionResult(actor,ticket.submissionId);
      res.status(201).json({success:true, data, message: "Planning summary generated for review."});
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({success:false,message:error.message});
      console.error("[ProductPlanning] Bug summary generation failed:", error);
      res.status(500).json({ success: false, message: "Failed to generate Product Planning summary." });
    }
  });

  app.post("/api/bug-reports/:id/create-product-planning-from-summary", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const data = await db.transaction(tx => operations.execute("productPlanning.createFromBugSummary", actor, {...createFromBugSummarySchema.parse(req.body ?? {}), id: req.params.id}, tx));
      res.status(201).json({success: true, data, message: "Product Planning item created from reviewed summary."});
    } catch (error) {
      if (error instanceof AlreadyPushedError) return res.status(409).json({success: false, code: "BUG_REPORT_ALREADY_PUSHED", message: error.message, data: error.item});
      if (error instanceof StaffOperationError) return res.status(error.status).json({success: false, message: error.message});
      if (error instanceof z.ZodError) return res.status(400).json({ success: false, message: fromZodError(error).message });
      console.error("[ProductPlanning] Create from bug summary failed:", error);
      res.status(500).json({ success: false, message: "Failed to create Product Planning item from summary." });
    }
  });

  app.post("/api/bug-reports/push-to-product-planning/bulk", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const data = await db.transaction(tx => operations.execute("productPlanning.pushBugs", actor, req.body, tx));
      const matched = (data as {matchedCount: number}).matchedCount;
      res.status(matched ? 201 : 200).json({success: true, data, message: matched ? `Pushed ${matched} bug report(s) to Product Planning.` : "No eligible bug reports found to push."});
    } catch (error) {
      if (error instanceof AlreadyPushedError) return res.status(409).json({success: false, code: "BUG_REPORT_ALREADY_PUSHED", message: error.message, data: error.item});
      if (error instanceof StaffOperationError) return res.status(error.status).json({success: false, message: error.message});
      if (error instanceof z.ZodError) return res.status(400).json({ success: false, message: fromZodError(error).message });
      const err = error as any;
      if (err?.code === "23505") {
        return res.status(409).json({ success: false, code: "PRODUCT_PLANNING_DUPLICATE", message: "One or more Product Planning items already exists for the selected source reports." });
      }
      console.error("[ProductPlanning] Bulk bug report push failed:", error);
      res.status(500).json({ success: false, message: "Failed to bulk push bug reports to Product Planning." });
    }
  });

  app.post("/api/bug-reports/:id/push-to-product-planning", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const actor = staffActorFromRequest(req);
      const data = await db.transaction(tx => operations.execute("productPlanning.pushBug", actor, {id: req.params.id}, tx));
      res.status(201).json({success: true, data, message: "Bug report pushed to Product Planning."});
    } catch (error) {
      if (error instanceof AlreadyPushedError) return res.status(409).json({success: false, code: "BUG_REPORT_ALREADY_PUSHED", message: error.message, data: error.item});
      if (error instanceof StaffOperationError) return res.status(error.status).json({success: false, message: error.message});
      const err = error as any;
      if (err?.code === "23505") {
        return res.status(409).json({ success: false, code: "PRODUCT_PLANNING_DUPLICATE", message: "A Product Planning item already exists for this source." });
      }
      console.error("[ProductPlanning] Bug report push failed:", error);
      res.status(500).json({ success: false, message: "Failed to push bug report to Product Planning." });
    }
  });
}
