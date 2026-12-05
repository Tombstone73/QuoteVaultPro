import type { Express, Request, RequestHandler, Response } from "express";
import { z } from "zod";
import { fromZodError } from "zod-validation-error";
import { and, eq, isNull, or } from "drizzle-orm";
import { staffActorFromRequest, staffOperationsFor, StaffOperationError } from "../operations";
import { db } from "../db";
import { getRequestOrganizationId } from "../tenantContext";
import { bugReports, globalVariables, productPlanningAiAnalyses, productPlanningAiAnalysisTypeValues, productPlanningAiSuggestions, productPlanningDependencies, productPlanningEvents, productPlanningImportBatches, productPlanningReleases, productPlanningWorkItems } from "@shared/schema";
import { parseProductPlanningCsv } from "../services/productPlanningCsv";
import { findSimilarProductPlanningItems, ProductPlanningAiAssistant } from "../services/productPlanningAi";
import { registerProductPlanningOperations,
  AlreadyPushedError,
  DbExecutor,
  createEpicDraftSchema,
  createFromBugSummarySchema,
  createReleaseSchema,
  createWorkItemSchema,
  csvPreviewSchema,
  findDuplicateByTitleModule,
  getWorkItemForOrg,
  listAiCandidateWorkItems,
  listQuerySchema,
  nullableString,
  persistAiSuggestions,
  recordPlanningEvent,
  recordProductPlanningAudit,
  scoreMetricSchema,
  tagsSchema
} from "../services/productPlanningOperations";

const productPlanningAiAssistant = new ProductPlanningAiAssistant();

const PRODUCT_PLANNING_RESET_CONFIRMATION = "RESET PRODUCT PLANNING";

const updateWorkItemSchema = createWorkItemSchema.partial();

const csvCommitSchema = csvPreviewSchema.extend({
  allowDuplicates: z.boolean().optional().default(false),
  rows: z.array(z.unknown()).optional(),
});

const productPlanningResetSchema = z.object({
  confirmation: z.literal(PRODUCT_PLANNING_RESET_CONFIRMATION),
});

const updateReleaseSchema = createReleaseSchema.partial();

function getUserId(user: any): string | undefined {
  return user?.claims?.sub ?? user?.id;
}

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

async function persistProductPlanningAnalysis(params: {
  organizationId: string;
  analysisType: typeof productPlanningAiAnalysisTypeValues[number];
  source: "live_ai" | "rule_based_fallback";
  fallbackReason?: string | null;
  results: Record<string, unknown>;
  actorUserId?: string | null;
}) {
  const [analysis] = await db
    .insert(productPlanningAiAnalyses)
    .values({
      organizationId: params.organizationId,
      analysisType: params.analysisType,
      source: params.source,
      fallbackReason: params.fallbackReason ?? null,
      results: params.results,
      generatedByUserId: params.actorUserId ?? null,
    })
    .returning();
  return analysis;
}

async function getWorkItemAiContext(organizationId: string, id: string) {
  const item = await getWorkItemForOrg(organizationId, id);
  if (!item) return null;
  const [dependsOn, blockedBy] = await Promise.all([
    db
      .select({ id: productPlanningDependencies.id })
      .from(productPlanningDependencies)
      .where(and(eq(productPlanningDependencies.organizationId, organizationId), eq(productPlanningDependencies.workItemId, id))),
    db
      .select({ id: productPlanningDependencies.id })
      .from(productPlanningDependencies)
      .where(and(eq(productPlanningDependencies.organizationId, organizationId), eq(productPlanningDependencies.dependsOnWorkItemId, id))),
  ]);
  return {
    ...item,
    dependencyCount: dependsOn.length,
    blockedByCount: blockedBy.length,
  };
}

export function registerProductPlanningRoutes(
  app: Express,
  middleware: {
    isAuthenticated: RequestHandler;
    tenantContext: RequestHandler;
    assertInternalUser: (req: any, res: any) => boolean;
  },
): void {
  const { isAuthenticated, tenantContext, assertInternalUser } = middleware;
  const operations = staffOperationsFor(app);
  registerProductPlanningOperations(operations);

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
      const organizationId = getRequestOrganizationId(req);
      const id = String(req.params.id);
      const item = await getWorkItemAiContext(organizationId, id);
      if (!item) return res.status(404).json({ success: false, message: "Product Planning work item not found." });
      const candidates = await listAiCandidateWorkItems(organizationId);
      const analysis = await productPlanningAiAssistant.analyzeWorkItem(organizationId, item, candidates);
      const suggestions = await persistAiSuggestions(organizationId, analysis.data.suggestions);
      for (const suggestion of suggestions) {
        await recordPlanningEvent({
          organizationId,
          workItemId: id,
          eventType: "ai_suggestion_created",
          message: `AI suggested ${suggestion.suggestionType.replace(/_/g, " ")} for ${item.reference}`,
          metadata: { suggestionId: suggestion.id, confidence: suggestion.confidence, source: analysis.source, fallbackReason: analysis.fallbackReason },
          actorUserId: getUserId(req.user) ?? null,
        });
      }
      res.status(201).json({ success: true, data: { ...analysis.data, suggestions, source: analysis.source, fallbackReason: analysis.fallbackReason }, message: "AI review suggestions generated." });
    } catch (error) {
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
      const organizationId = getRequestOrganizationId(req);
      const id = String(req.params.id);
      const item = await getWorkItemForOrg(organizationId, id);
      if (!item) return res.status(404).json({ success: false, message: "Product Planning work item not found." });
      const analysis = await productPlanningAiAssistant.generateImplementationNotes(organizationId, item);
      const [suggestion] = await persistAiSuggestions(organizationId, [analysis.data]);
      await recordPlanningEvent({
        organizationId,
        workItemId: id,
        eventType: "ai_implementation_notes_generated",
        message: `AI generated implementation notes for ${item.reference}`,
        metadata: { suggestionId: suggestion.id, source: analysis.source, fallbackReason: analysis.fallbackReason },
        actorUserId: getUserId(req.user) ?? null,
      });
      res.status(201).json({ success: true, data: { ...suggestion, source: analysis.source, fallbackReason: analysis.fallbackReason }, message: "Implementation notes suggestion generated." });
    } catch (error) {
      console.error("[ProductPlanning] Implementation notes generation failed:", error);
      res.status(500).json({ success: false, message: "Failed to generate implementation notes." });
    }
  });

  app.post("/api/product-planning/work-items/:id/suggest-epic", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const organizationId = getRequestOrganizationId(req);
      const id = String(req.params.id);
      const actorUserId = getUserId(req.user) ?? null;
      const item = await getWorkItemForOrg(organizationId, id);
      if (!item) return res.status(404).json({ success: false, message: "Product Planning work item not found." });
      const candidates = await listAiCandidateWorkItems(organizationId);
      const analysis = await productPlanningAiAssistant.suggestEpics(organizationId, candidates);
      const drafts = analysis.data.suggestions.map((suggestion) => ({
        ...suggestion,
        workItemId: suggestion.workItemId ?? id,
      })).slice(0, 5);
      const suggestions = await persistAiSuggestions(organizationId, drafts);
      await recordPlanningEvent({
        organizationId,
        workItemId: id,
        eventType: "ai_suggestion_created",
        message: `AI suggested epic placement for ${item.reference}`,
        metadata: { suggestionIds: suggestions.map((suggestion) => suggestion.id), source: analysis.source, fallbackReason: analysis.fallbackReason },
        actorUserId,
      });
      res.status(201).json({ success: true, data: { ...analysis.data, suggestions, source: analysis.source, fallbackReason: analysis.fallbackReason }, message: "Epic suggestion generated." });
    } catch (error) {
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
      const organizationId = getRequestOrganizationId(req);
      const actorUserId = getUserId(req.user) ?? null;
      const items = await listAiCandidateWorkItems(organizationId);
      const analysis = await productPlanningAiAssistant.analyzeBacklog(organizationId, items);
      const suggestions = await persistAiSuggestions(organizationId, analysis.data.suggestions);
      const data = { ...analysis.data, suggestions, source: analysis.source, fallbackReason: analysis.fallbackReason };
      const storedAnalysis = await persistProductPlanningAnalysis({
        organizationId,
        analysisType: "backlog_analysis",
        source: analysis.source,
        fallbackReason: analysis.fallbackReason,
        results: data as Record<string, unknown>,
        actorUserId,
      });
      await recordProductPlanningAudit({
        organizationId,
        actorUserId,
        actionType: "ai_backlog_analysis_generated",
        entityType: "product_planning_backlog",
        description: "AI backlog analysis generated for Product Planning.",
        newValues: {
          counts: analysis.data.counts,
          healthScore: analysis.data.healthScore,
          suggestionCount: suggestions.length,
          nextActions: analysis.data.nextActions,
          source: analysis.source,
          fallbackReason: analysis.fallbackReason,
        },
      });
      res.status(201).json({
        success: true,
        data: { ...data, analysisId: storedAnalysis.id, generatedAt: storedAnalysis.generatedAt, generatedByUserId: storedAnalysis.generatedByUserId },
        message: "Backlog analysis generated.",
      });
    } catch (error) {
      console.error("[ProductPlanning] Backlog AI analysis failed:", error);
      res.status(500).json({ success: false, message: "Failed to generate backlog analysis." });
    }
  });

  app.post("/api/product-planning/ai/suggest-epics", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const organizationId = getRequestOrganizationId(req);
      const actorUserId = getUserId(req.user) ?? null;
      const items = await listAiCandidateWorkItems(organizationId);
      const analysis = await productPlanningAiAssistant.suggestEpics(organizationId, items);
      const suggestions = await persistAiSuggestions(organizationId, analysis.data.suggestions);
      const data = { ...analysis.data, suggestions, source: analysis.source, fallbackReason: analysis.fallbackReason };
      const storedAnalysis = await persistProductPlanningAnalysis({
        organizationId,
        analysisType: "epic_suggestions",
        source: analysis.source,
        fallbackReason: analysis.fallbackReason,
        results: data as Record<string, unknown>,
        actorUserId,
      });
      await recordProductPlanningAudit({
        organizationId,
        actorUserId,
        actionType: "ai_epic_suggestions_generated",
        entityType: "product_planning_backlog",
        description: "AI epic discovery suggestions generated for Product Planning.",
        newValues: { suggestionCount: suggestions.length, source: analysis.source, fallbackReason: analysis.fallbackReason },
      });
      res.status(201).json({ success: true, data: { ...data, analysisId: storedAnalysis.id, generatedAt: storedAnalysis.generatedAt, generatedByUserId: storedAnalysis.generatedByUserId }, message: "Epic suggestions generated." });
    } catch (error) {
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
      const organizationId = getRequestOrganizationId(req);
      const actorUserId = getUserId(req.user) ?? null;
      const analysis = await productPlanningAiAssistant.analyzeBacklog(organizationId, await listAiCandidateWorkItems(organizationId));
      const data = { ...analysis.data.goLiveReadiness, liveAi: analysis.data.liveAi, source: analysis.source, fallbackReason: analysis.fallbackReason };
      const storedAnalysis = await persistProductPlanningAnalysis({
        organizationId,
        analysisType: "go_live_readiness",
        source: analysis.source,
        fallbackReason: analysis.fallbackReason,
        results: data as Record<string, unknown>,
        actorUserId,
      });
      await recordProductPlanningAudit({
        organizationId,
        actorUserId,
        actionType: "ai_go_live_readiness_generated",
        entityType: "product_planning_backlog",
        description: "AI go-live readiness analysis generated for Product Planning.",
        newValues: data,
      });
      res.status(201).json({ success: true, data: { ...data, analysisId: storedAnalysis.id, generatedAt: storedAnalysis.generatedAt, generatedByUserId: storedAnalysis.generatedByUserId }, message: "Go-live readiness generated." });
    } catch (error) {
      console.error("[ProductPlanning] Go-live readiness failed:", error);
      res.status(500).json({ success: false, message: "Failed to generate go-live readiness." });
    }
  });

  app.post("/api/product-planning/ai/backlog-health", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const organizationId = getRequestOrganizationId(req);
      const actorUserId = getUserId(req.user) ?? null;
      const analysis = await productPlanningAiAssistant.analyzeBacklog(organizationId, await listAiCandidateWorkItems(organizationId));
      const data = { healthScore: analysis.data.healthScore, issues: analysis.data.issues, suggestedFixes: analysis.data.nextActions, counts: analysis.data.counts, source: analysis.source, fallbackReason: analysis.fallbackReason };
      await recordProductPlanningAudit({
        organizationId,
        actorUserId,
        actionType: "ai_backlog_health_generated",
        entityType: "product_planning_backlog",
        description: "AI backlog health score generated for Product Planning.",
        newValues: data,
      });
      res.status(201).json({ success: true, data, message: "Backlog health generated." });
    } catch (error) {
      console.error("[ProductPlanning] Backlog health failed:", error);
      res.status(500).json({ success: false, message: "Failed to generate backlog health." });
    }
  });

  app.post("/api/product-planning/roadmap/analyze", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const organizationId = getRequestOrganizationId(req);
      const actorUserId = getUserId(req.user) ?? null;
      const analysis = await productPlanningAiAssistant.analyzeRoadmap(organizationId, await listAiCandidateWorkItems(organizationId));
      const suggestions = await persistAiSuggestions(organizationId, analysis.data.suggestions);
      const data = { ...analysis.data, suggestions, source: analysis.source, fallbackReason: analysis.fallbackReason };
      const storedAnalysis = await persistProductPlanningAnalysis({
        organizationId,
        analysisType: "roadmap_analysis",
        source: analysis.source,
        fallbackReason: analysis.fallbackReason,
        results: data as Record<string, unknown>,
        actorUserId,
      });
      await recordProductPlanningAudit({
        organizationId,
        actorUserId,
        actionType: "ai_roadmap_analysis_generated",
        entityType: "product_planning_roadmap",
        description: "AI roadmap analysis generated for Product Planning.",
        newValues: { recommendations: analysis.data.recommendations, suggestionCount: suggestions.length, source: analysis.source, fallbackReason: analysis.fallbackReason },
      });
      res.status(201).json({ success: true, data: { ...data, analysisId: storedAnalysis.id, generatedAt: storedAnalysis.generatedAt, generatedByUserId: storedAnalysis.generatedByUserId }, message: "Roadmap analysis generated." });
    } catch (error) {
      console.error("[ProductPlanning] Roadmap analysis failed:", error);
      res.status(500).json({ success: false, message: "Failed to generate roadmap analysis." });
    }
  });

  app.post("/api/product-planning/admin/reset", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const input = productPlanningResetSchema.parse(req.body ?? {});
      const organizationId = getRequestOrganizationId(req);
      const actorUserId = getUserId(req.user) ?? null;

      const result = await db.transaction(async (tx) => {
        const deletedAiAnalyses = await tx
          .delete(productPlanningAiAnalyses)
          .where(eq(productPlanningAiAnalyses.organizationId, organizationId))
          .returning({ id: productPlanningAiAnalyses.id });
        const deletedAiSuggestions = await tx
          .delete(productPlanningAiSuggestions)
          .where(eq(productPlanningAiSuggestions.organizationId, organizationId))
          .returning({ id: productPlanningAiSuggestions.id });
        const deletedEvents = await tx
          .delete(productPlanningEvents)
          .where(eq(productPlanningEvents.organizationId, organizationId))
          .returning({ id: productPlanningEvents.id });
        const deletedDependencies = await tx
          .delete(productPlanningDependencies)
          .where(eq(productPlanningDependencies.organizationId, organizationId))
          .returning({ id: productPlanningDependencies.id });
        const deletedWorkItems = await tx
          .delete(productPlanningWorkItems)
          .where(eq(productPlanningWorkItems.organizationId, organizationId))
          .returning({ id: productPlanningWorkItems.id });
        const deletedImportBatches = await tx
          .delete(productPlanningImportBatches)
          .where(eq(productPlanningImportBatches.organizationId, organizationId))
          .returning({ id: productPlanningImportBatches.id });
        const deletedReleases = await tx
          .delete(productPlanningReleases)
          .where(eq(productPlanningReleases.organizationId, organizationId))
          .returning({ id: productPlanningReleases.id });
        const deletedReferenceCounters = await tx
          .delete(globalVariables)
          .where(and(
            eq(globalVariables.organizationId, organizationId),
            eq(globalVariables.name, "product_planning_next_reference"),
          ))
          .returning({ id: globalVariables.id });

        return {
          counts: {
            productPlanningAiSuggestions: deletedAiSuggestions.length,
            productPlanningAiAnalyses: deletedAiAnalyses.length,
            productPlanningEvents: deletedEvents.length,
            productPlanningDependencies: deletedDependencies.length,
            productPlanningWorkItems: deletedWorkItems.length,
            productPlanningImportBatches: deletedImportBatches.length,
            productPlanningReleases: deletedReleases.length,
            productPlanningReferenceCounters: deletedReferenceCounters.length,
          },
          referenceCounterReset: deletedReferenceCounters.length > 0,
          confirmation: input.confirmation,
        };
      });

      await recordProductPlanningAudit({
        organizationId,
        actorUserId,
        actionType: "product_planning_reset",
        entityType: "product_planning_admin",
        description: "Product Planning data reset for current organization.",
        newValues: {
          counts: result.counts,
          referenceCounterReset: result.referenceCounterReset,
        },
      });
      console.warn("[ProductPlanning] Product Planning data reset completed.", {
        organizationId,
        actorUserId,
        counts: result.counts,
        referenceCounterReset: result.referenceCounterReset,
      });

      res.status(200).json({
        success: true,
        data: result,
        message: "Product Planning data reset completed for the current organization.",
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({
          success: false,
          message: `Confirmation must exactly match "${PRODUCT_PLANNING_RESET_CONFIRMATION}".`,
        });
      }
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
      const { csv } = csvPreviewSchema.parse(req.body ?? {});
      const organizationId = getRequestOrganizationId(req);
      const actorUserId = getUserId(req.user) ?? null;
      const preview = parseProductPlanningCsv(csv);
      const duplicateWarnings = [];

      for (const row of preview.validRows) {
        const duplicate = await findDuplicateByTitleModule(organizationId, row.title, row.module);
        if (duplicate) {
          duplicateWarnings.push({
            rowNumber: row.rowNumber,
            message: `Possible duplicate of ${duplicate.reference}: ${duplicate.title}`,
            existingWorkItemId: duplicate.id,
            existingReference: duplicate.reference,
          });
        }
      }

      const analysis = await productPlanningAiAssistant.analyzeImportCleanup(organizationId, { mappedRows: preview.mappedRows, duplicateWarnings });
      const suggestions = await persistAiSuggestions(organizationId, analysis.data.suggestions);
      await recordProductPlanningAudit({
        organizationId,
        actorUserId,
        actionType: "ai_import_review_generated",
        entityType: "product_planning_import_preview",
        description: "AI import cleanup review generated for Product Planning CSV preview.",
        newValues: {
          suggestionCount: suggestions.length,
          duplicateWarningCount: duplicateWarnings.length,
          parsedRowCount: preview.counts.parsed,
          source: analysis.source,
          fallbackReason: analysis.fallbackReason,
        },
      });
      res.status(201).json({
        success: true,
        data: { ...analysis.data, suggestions, counts: { suggestions: suggestions.length, duplicateWarnings: duplicateWarnings.length }, source: analysis.source, fallbackReason: analysis.fallbackReason },
        message: "Import cleanup suggestions generated.",
      });
    } catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ success: false, message: fromZodError(error).message });
      console.error("[ProductPlanning] Import AI review failed:", error);
      res.status(500).json({ success: false, message: "Failed to generate import cleanup suggestions." });
    }
  });

  app.post("/api/product-planning/imports/:batchId/analyze", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!assertInternalUser(req, res) || !requireProductPlanningAccess(req, res)) return;
      const organizationId = getRequestOrganizationId(req);
      const actorUserId = getUserId(req.user) ?? null;
      const batchId = String(req.params.batchId);
      const [batch] = await db
        .select()
        .from(productPlanningImportBatches)
        .where(and(eq(productPlanningImportBatches.organizationId, organizationId), eq(productPlanningImportBatches.id, batchId)))
        .limit(1);
      if (!batch) return res.status(404).json({ success: false, message: "Product Planning import batch not found." });
      const importedItems = await db
        .select()
        .from(productPlanningWorkItems)
        .where(and(
          eq(productPlanningWorkItems.organizationId, organizationId),
          eq(productPlanningWorkItems.importedBatchId, batchId),
          isNull(productPlanningWorkItems.archivedAt),
        ))
        .limit(250);
      const allItems = await listAiCandidateWorkItems(organizationId);
      const importedIds = new Set(importedItems.map((item) => item.id));
      const analysis = await productPlanningAiAssistant.analyzeBacklog(organizationId, importedItems);
      const duplicateSuggestions = importedItems.flatMap((item) =>
        findSimilarProductPlanningItems(item, allItems.filter((candidate) => !importedIds.has(candidate.id)), 2).map((candidate) => ({
          workItemId: item.id,
          suggestionType: "duplicate_candidate" as const,
          currentValue: { id: item.id, reference: item.reference, title: item.title },
          suggestedValue: {
            id: candidate.item.id,
            reference: candidate.item.reference,
            title: candidate.item.title,
            similarity: candidate.similarity,
          },
          confidence: candidate.similarity,
          reasoning: candidate.reasoning,
        }))
      );
      const suggestions = await persistAiSuggestions(organizationId, [...analysis.data.suggestions, ...duplicateSuggestions].slice(0, 100));
      await recordProductPlanningAudit({
        organizationId,
        actorUserId,
        actionType: "ai_import_analysis_generated",
        entityType: "product_planning_import_batch",
        entityId: batchId,
        entityName: batch.filename ?? "CSV import",
        description: "AI imported backlog analysis generated for Product Planning.",
        newValues: { counts: analysis.data.counts, suggestionCount: suggestions.length, source: analysis.source, fallbackReason: analysis.fallbackReason },
      });
      res.status(201).json({ success: true, data: { ...analysis.data, suggestions, source: analysis.source, fallbackReason: analysis.fallbackReason }, message: "Imported backlog analysis generated." });
    } catch (error) {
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
      const organizationId = getRequestOrganizationId(req);
      const id = String(req.params.id);
      const [bugReport] = await db
        .select()
        .from(bugReports)
        .where(and(eq(bugReports.orgId, organizationId), eq(bugReports.id, id)))
        .limit(1);
      if (!bugReport) return res.status(404).json({ success: false, message: "Bug report not found." });

      const analysis = await productPlanningAiAssistant.summarizeBugPlanning(organizationId, bugReport);
      const summary = analysis.data;
      const [suggestion] = await persistAiSuggestions(organizationId, [{
        workItemId: null,
        suggestionType: "implementation_notes",
        currentValue: {
          bugReportId: bugReport.id,
          referenceNumber: bugReport.referenceNumber,
          title: bugReport.title,
          severity: bugReport.severity,
        },
        suggestedValue: summary,
        confidence: analysis.source === "live_ai" ? 84 : 74,
        reasoning: summary.reasoning,
      }]);

      res.status(201).json({ success: true, data: { summary: { ...summary, source: analysis.source, fallbackReason: analysis.fallbackReason }, suggestion: { ...suggestion, source: analysis.source, fallbackReason: analysis.fallbackReason }, source: analysis.source, fallbackReason: analysis.fallbackReason }, message: "Planning summary generated for review." });
    } catch (error) {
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
