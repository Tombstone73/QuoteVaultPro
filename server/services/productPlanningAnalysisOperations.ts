import { z } from "zod";
import { and, eq, asc, isNull } from "drizzle-orm";
import { defineStaffProtected, StaffOperationError, type StaffOperationRegistry, type StaffOperationTransaction } from "../operations";
import { db } from "../db";
import { bugReports, globalVariables, productPlanningAiAnalyses, productPlanningAiAnalysisTypeValues, productPlanningAiSuggestions, productPlanningDependencies, productPlanningEvents, productPlanningImportBatches, productPlanningReleases, productPlanningWorkItems } from "@shared/schema";
import { parseProductPlanningCsv } from "../services/productPlanningCsv";
import { findSimilarProductPlanningItems } from "./productPlanningAi";
import { itemChoices, bugChoices, planningAvailable,
  csvPreviewSchema,
  findDuplicateByTitleModule,
  getWorkItemForOrg,
  listAiCandidateWorkItems,
  persistAiSuggestions,
  recordPlanningEvent,
  recordProductPlanningAudit,
} from "./productPlanningOperations";
import { planningDigest, planningWork, registerPlanningSubmission, type PlanningProviderDependencies } from "./productPlanningProviderSubmissions";
const planningResetPhrase = 'RESET PRODUCT PLANNING';

async function persistProductPlanningAnalysis(params: {
  organizationId: string;
  tx: StaffOperationTransaction;
  analysisType: typeof productPlanningAiAnalysisTypeValues[number];
  source: "live_ai" | "rule_based_fallback";
  fallbackReason?: string | null;
  results: Record<string, unknown>;
  actorUserId?: string | null;
}) {
  const [analysis] = await params.tx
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

async function getWorkItemAiContext(organizationId: string, id: string,tx?: StaffOperationTransaction) {
  const item = await getWorkItemForOrg(organizationId, id,tx);
  if (!item) return null;
  const [dependsOn, blockedBy] = await Promise.all([
    (tx ?? db)
      .select({ id: productPlanningDependencies.id })
      .from(productPlanningDependencies)
      .where(and(eq(productPlanningDependencies.organizationId, organizationId), eq(productPlanningDependencies.workItemId, id))),
    (tx ?? db)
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

export function registerPlanningAnalysisOperations(operations: StaffOperationRegistry, dependencies?: PlanningProviderDependencies) {
  registerPlanningSubmission(operations, {
    id: 'productPlanning.analyzeWorkItem', description: 'Review a work item with planning AI',
    transports: [{method: 'POST', path: "/api/product-planning/work-items/:id/ai/analyze"}, {method: 'POST', path: "/api/product-planning/work-items/:id/ai-review"}],
    input: z.object({id: z.string().trim().min(1).max(255)}).strict(), choices: itemChoices, effects: ['Submit exact planning request to the configured provider when enabled', 'Save pending suggestions', 'Append planning history'],
    load: async ({organizationId,userId:actorUserId}, {id}, tx) => {
      const item = await getWorkItemAiContext(organizationId, id,tx);
      if (!item) throw new StaffOperationError(404, "Product Planning work item not found.");
      const candidates = await listAiCandidateWorkItems(organizationId,tx);
      return planningWork([item,candidates], ai => ai.analyzeWorkItem(organizationId, item, candidates), async (analysis,tx) => {
      const suggestions = await persistAiSuggestions(organizationId, analysis.data.suggestions, tx);
      for (const suggestion of suggestions) {
        await recordPlanningEvent({
          executor: tx,
          organizationId,
          workItemId: id,
          eventType: "ai_suggestion_created",
          message: `AI suggested ${suggestion.suggestionType.replace(/_/g, " ")} for ${item.reference}`,
          metadata: { suggestionId: suggestion.id, confidence: suggestion.confidence, source: analysis.source, fallbackReason: analysis.fallbackReason },
          actorUserId,
        });
      }
        return { ...analysis.data, suggestions, source: analysis.source, fallbackReason: analysis.fallbackReason };
      });
    },
  }, dependencies);
  registerPlanningSubmission(operations, {
    id: 'productPlanning.generateImplementationNotes', description: 'Generate implementation notes for a work item',
    transports: [{method: 'POST', path: "/api/product-planning/work-items/:id/generate-implementation-notes"}],
    input: z.object({id: z.string().trim().min(1).max(255)}).strict(), choices: itemChoices, effects: ['Submit exact planning request to the configured provider when enabled', 'Save pending suggestions', 'Append planning history'],
    load: async ({organizationId,userId:actorUserId}, {id}, tx) => {
      const item = await getWorkItemForOrg(organizationId, id,tx);
      if (!item) throw new StaffOperationError(404, "Product Planning work item not found.");
      return planningWork(item, ai => ai.generateImplementationNotes(organizationId, item), async (analysis,tx) => {
      const [suggestion] = await persistAiSuggestions(organizationId, [analysis.data], tx);
      await recordPlanningEvent({
          executor: tx,
        organizationId,
        workItemId: id,
        eventType: "ai_implementation_notes_generated",
        message: `AI generated implementation notes for ${item.reference}`,
        metadata: { suggestionId: suggestion.id, source: analysis.source, fallbackReason: analysis.fallbackReason },
        actorUserId,
      });
        return { ...suggestion, source: analysis.source, fallbackReason: analysis.fallbackReason };
      });
    },
  }, dependencies);
  registerPlanningSubmission(operations, {
    id: 'productPlanning.suggestWorkItemEpic', description: 'Suggest epic assignment for a work item',
    transports: [{method: 'POST', path: "/api/product-planning/work-items/:id/suggest-epic"}],
    input: z.object({id: z.string().trim().min(1).max(255)}).strict(), choices: itemChoices, effects: ['Submit exact planning request to the configured provider when enabled', 'Save pending suggestions', 'Append planning history'],
    load: async ({organizationId,userId:actorUserId}, {id}, tx) => {
      const item = await getWorkItemForOrg(organizationId, id,tx);
      if (!item) throw new StaffOperationError(404, "Product Planning work item not found.");
      const candidates = await listAiCandidateWorkItems(organizationId,tx);
      return planningWork([item,candidates], ai => ai.suggestEpics(organizationId, candidates), async (analysis,tx) => {
      const drafts = analysis.data.suggestions.map((suggestion) => ({
        ...suggestion,
        workItemId: suggestion.workItemId ?? id,
      })).slice(0, 5);
      const suggestions = await persistAiSuggestions(organizationId, drafts, tx);
      await recordPlanningEvent({
          executor: tx,
        organizationId,
        workItemId: id,
        eventType: "ai_suggestion_created",
        message: `AI suggested epic placement for ${item.reference}`,
        metadata: { suggestionIds: suggestions.map((suggestion) => suggestion.id), source: analysis.source, fallbackReason: analysis.fallbackReason },
        actorUserId,
      });
        return { ...analysis.data, suggestions, source: analysis.source, fallbackReason: analysis.fallbackReason };
      });
    },
  }, dependencies);
  registerPlanningSubmission(operations, {
    id: 'productPlanning.analyzeBacklog', description: 'Analyze the active planning backlog',
    transports: [{method: 'POST', path: "/api/product-planning/ai/analyze-backlog"}],
    input: z.object({}).strict(), effects: ['Submit exact planning request to the configured provider when enabled', 'Save pending suggestions', 'Record planning audit'],
    load: async ({organizationId,userId:actorUserId}, _input, tx) => {
      const items = await listAiCandidateWorkItems(organizationId,tx);
      return planningWork(items, ai => ai.analyzeBacklog(organizationId, items), async (analysis,tx) => {
      const suggestions = await persistAiSuggestions(organizationId, analysis.data.suggestions, tx);
      const data = { ...analysis.data, suggestions, source: analysis.source, fallbackReason: analysis.fallbackReason };
      const storedAnalysis = await persistProductPlanningAnalysis({
          tx,
        organizationId,
        analysisType: "backlog_analysis",
        source: analysis.source,
        fallbackReason: analysis.fallbackReason,
        results: data as Record<string, unknown>,
        actorUserId,
      });
      await recordProductPlanningAudit({
          executor: tx,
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
        return { ...data, analysisId: storedAnalysis.id, generatedAt: storedAnalysis.generatedAt, generatedByUserId: storedAnalysis.generatedByUserId };
      });
    },
  }, dependencies);
  registerPlanningSubmission(operations, {
    id: 'productPlanning.suggestEpics', description: 'Identify epics in the planning backlog',
    transports: [{method: 'POST', path: "/api/product-planning/ai/suggest-epics"}],
    input: z.object({}).strict(), effects: ['Submit exact planning request to the configured provider when enabled', 'Save pending suggestions', 'Record planning audit'],
    load: async ({organizationId,userId:actorUserId}, _input, tx) => {
      const items = await listAiCandidateWorkItems(organizationId,tx);
      return planningWork(items, ai => ai.suggestEpics(organizationId, items), async (analysis,tx) => {
      const suggestions = await persistAiSuggestions(organizationId, analysis.data.suggestions, tx);
      const data = { ...analysis.data, suggestions, source: analysis.source, fallbackReason: analysis.fallbackReason };
      const storedAnalysis = await persistProductPlanningAnalysis({
          tx,
        organizationId,
        analysisType: "epic_suggestions",
        source: analysis.source,
        fallbackReason: analysis.fallbackReason,
        results: data as Record<string, unknown>,
        actorUserId,
      });
      await recordProductPlanningAudit({
          executor: tx,
        organizationId,
        actorUserId,
        actionType: "ai_epic_suggestions_generated",
        entityType: "product_planning_backlog",
        description: "AI epic discovery suggestions generated for Product Planning.",
        newValues: { suggestionCount: suggestions.length, source: analysis.source, fallbackReason: analysis.fallbackReason },
      });
        return { ...data, analysisId: storedAnalysis.id, generatedAt: storedAnalysis.generatedAt, generatedByUserId: storedAnalysis.generatedByUserId };
      });
    },
  }, dependencies);
  registerPlanningSubmission(operations, {
    id: 'productPlanning.goLiveReadiness', description: 'Analyze planning readiness for go-live',
    transports: [{method: 'POST', path: "/api/product-planning/ai/go-live-readiness"}],
    input: z.object({}).strict(), effects: ['Submit exact planning request to the configured provider when enabled', 'Save planning analysis or health report', 'Record planning audit'],
    load: async ({organizationId,userId:actorUserId}, _input, tx) => {
      const items = await listAiCandidateWorkItems(organizationId,tx);
      return planningWork(items, ai => ai.analyzeBacklog(organizationId, items), async (analysis,tx) => {
      const data = { ...analysis.data.goLiveReadiness, liveAi: analysis.data.liveAi, source: analysis.source, fallbackReason: analysis.fallbackReason };
      const storedAnalysis = await persistProductPlanningAnalysis({
          tx,
        organizationId,
        analysisType: "go_live_readiness",
        source: analysis.source,
        fallbackReason: analysis.fallbackReason,
        results: data as Record<string, unknown>,
        actorUserId,
      });
      await recordProductPlanningAudit({
          executor: tx,
        organizationId,
        actorUserId,
        actionType: "ai_go_live_readiness_generated",
        entityType: "product_planning_backlog",
        description: "AI go-live readiness analysis generated for Product Planning.",
        newValues: data,
      });
        return { ...data, analysisId: storedAnalysis.id, generatedAt: storedAnalysis.generatedAt, generatedByUserId: storedAnalysis.generatedByUserId };
      });
    },
  }, dependencies);
  registerPlanningSubmission(operations, {
    id: 'productPlanning.backlogHealth', description: 'Analyze planning backlog health',
    transports: [{method: 'POST', path: "/api/product-planning/ai/backlog-health"}],
    input: z.object({}).strict(), effects: ['Submit exact planning request to the configured provider when enabled', 'Save planning analysis or health report', 'Record planning audit'],
    load: async ({organizationId,userId:actorUserId}, _input, tx) => {
      const items = await listAiCandidateWorkItems(organizationId,tx);
      return planningWork(items, ai => ai.analyzeBacklog(organizationId, items), async (analysis,tx) => {
      const data = { healthScore: analysis.data.healthScore, issues: analysis.data.issues, suggestedFixes: analysis.data.nextActions, counts: analysis.data.counts, source: analysis.source, fallbackReason: analysis.fallbackReason };
      await recordProductPlanningAudit({
          executor: tx,
        organizationId,
        actorUserId,
        actionType: "ai_backlog_health_generated",
        entityType: "product_planning_backlog",
        description: "AI backlog health score generated for Product Planning.",
        newValues: data,
      });
        return data;
      });
    },
  }, dependencies);
  registerPlanningSubmission(operations, {
    id: 'productPlanning.analyzeRoadmap', description: 'Analyze the planning roadmap',
    transports: [{method: 'POST', path: "/api/product-planning/roadmap/analyze"}],
    input: z.object({}).strict(), effects: ['Submit exact planning request to the configured provider when enabled', 'Save pending suggestions', 'Record planning audit'],
    load: async ({organizationId,userId:actorUserId}, _input, tx) => {
      const items = await listAiCandidateWorkItems(organizationId,tx);
      return planningWork(items, ai => ai.analyzeRoadmap(organizationId, items), async (analysis,tx) => {
      const suggestions = await persistAiSuggestions(organizationId, analysis.data.suggestions, tx);
      const data = { ...analysis.data, suggestions, source: analysis.source, fallbackReason: analysis.fallbackReason };
      const storedAnalysis = await persistProductPlanningAnalysis({
          tx,
        organizationId,
        analysisType: "roadmap_analysis",
        source: analysis.source,
        fallbackReason: analysis.fallbackReason,
        results: data as Record<string, unknown>,
        actorUserId,
      });
      await recordProductPlanningAudit({
          executor: tx,
        organizationId,
        actorUserId,
        actionType: "ai_roadmap_analysis_generated",
        entityType: "product_planning_roadmap",
        description: "AI roadmap analysis generated for Product Planning.",
        newValues: { recommendations: analysis.data.recommendations, suggestionCount: suggestions.length, source: analysis.source, fallbackReason: analysis.fallbackReason },
      });
        return { ...data, analysisId: storedAnalysis.id, generatedAt: storedAnalysis.generatedAt, generatedByUserId: storedAnalysis.generatedByUserId };
      });
    },
  }, dependencies);
  registerPlanningSubmission(operations, {
    id: 'productPlanning.reviewCsvImport', description: 'Review a planning CSV before import',
    transports: [{method: 'POST', path: "/api/product-planning/import/csv/ai-review"}],
    input: csvPreviewSchema.extend({csv: z.string().min(1).max(200000)}).strict(), effects: ['Submit exact planning request to the configured provider when enabled', 'Save pending suggestions', 'Record planning audit'],
    load: async ({organizationId,userId:actorUserId}, {csv}, tx) => {
      const preview = parseProductPlanningCsv(csv);
      const duplicateWarnings: {rowNumber:number;message:string;existingWorkItemId:string;existingReference:string}[] = [];

      for (const row of preview.validRows) {
        const duplicate = await findDuplicateByTitleModule(organizationId, row.title, row.module,tx);
        if (duplicate) {
          duplicateWarnings.push({
            rowNumber: row.rowNumber,
            message: `Possible duplicate of ${duplicate.reference}: ${duplicate.title}`,
            existingWorkItemId: duplicate.id,
            existingReference: duplicate.reference,
          });
        }
      }

      return planningWork([preview,duplicateWarnings], ai => ai.analyzeImportCleanup(organizationId, { mappedRows: preview.mappedRows, duplicateWarnings }), async (analysis,tx) => {
      const suggestions = await persistAiSuggestions(organizationId, analysis.data.suggestions, tx);
      await recordProductPlanningAudit({
          executor: tx,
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
        return { ...analysis.data, suggestions, counts: { suggestions: suggestions.length, duplicateWarnings: duplicateWarnings.length }, source: analysis.source, fallbackReason: analysis.fallbackReason };
      });
    },
  }, dependencies);
  registerPlanningSubmission(operations, {
    id: 'productPlanning.analyzeImportBatch', description: 'Analyze an existing planning import batch',
    transports: [{method: 'POST', path: "/api/product-planning/imports/:batchId/analyze"}],
    input: z.object({batchId: z.string().trim().min(1).max(255)}).strict(), effects: ['Submit exact planning request to the configured provider when enabled', 'Save pending suggestions', 'Record planning audit'],
    load: async ({organizationId,userId:actorUserId}, {batchId}, tx) => {
      const [batch] = await (tx ?? db)
        .select()
        .from(productPlanningImportBatches)
        .where(and(eq(productPlanningImportBatches.organizationId, organizationId), eq(productPlanningImportBatches.id, batchId)))
        .limit(1);
      if (!batch) throw new StaffOperationError(404, "Product Planning import batch not found.");
      const importedItems = await (tx ?? db)
        .select()
        .from(productPlanningWorkItems)
        .where(and(
          eq(productPlanningWorkItems.organizationId, organizationId),
          eq(productPlanningWorkItems.importedBatchId, batchId),
          isNull(productPlanningWorkItems.archivedAt),
        ))
        .orderBy(asc(productPlanningWorkItems.id)).limit(250);
      const allItems = await listAiCandidateWorkItems(organizationId,tx);
      const importedIds = new Set(importedItems.map((item) => item.id));
      return planningWork([batch,importedItems,allItems], ai => ai.analyzeBacklog(organizationId, importedItems), async (analysis,tx) => {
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
      const suggestions = await persistAiSuggestions(organizationId, [...analysis.data.suggestions, ...duplicateSuggestions].slice(0, 100), tx);
      await recordProductPlanningAudit({
          executor: tx,
        organizationId,
        actorUserId,
        actionType: "ai_import_analysis_generated",
        entityType: "product_planning_import_batch",
        entityId: batchId,
        entityName: batch.filename ?? "CSV import",
        description: "AI imported backlog analysis generated for Product Planning.",
        newValues: { counts: analysis.data.counts, suggestionCount: suggestions.length, source: analysis.source, fallbackReason: analysis.fallbackReason },
      });
        return { ...analysis.data, suggestions, source: analysis.source, fallbackReason: analysis.fallbackReason };
      });
    },
  }, dependencies);
  registerPlanningSubmission(operations, {
    id: 'productPlanning.bugSummary', description: 'Generate a planning summary from a bug report',
    transports: [{method: 'POST', path: "/api/bug-reports/:id/product-planning-summary"}],
    input: z.object({id: z.string().trim().min(1).max(255)}).strict(), choices: bugChoices, effects: ['Submit exact planning request to the configured provider when enabled', 'Save pending suggestions'],
    load: async ({organizationId,userId:actorUserId}, {id}, tx) => {
      const [bugReport] = await (tx ?? db)
        .select()
        .from(bugReports)
        .where(and(eq(bugReports.orgId, organizationId), eq(bugReports.id, id)))
        .limit(1);
      if (!bugReport) throw new StaffOperationError(404, "Bug report not found.");

      return planningWork(bugReport, ai => ai.summarizeBugPlanning(organizationId, bugReport), async (analysis,tx) => {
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
      }], tx);

        return { summary: { ...summary, source: analysis.source, fallbackReason: analysis.fallbackReason }, suggestion: { ...suggestion, source: analysis.source, fallbackReason: analysis.fallbackReason }, source: analysis.source, fallbackReason: analysis.fallbackReason };
      });
    },
  }, dependencies);
  operations.register(defineStaffProtected({
    id: 'productPlanning.reset', description: 'Delete this organization’s planning data and reset its reference counter',
    transports: [{method:'POST',path:'/api/product-planning/admin/reset'}], input:z.object({}).strict(), available: planningAvailable, authorize: () => {}, version:'2',
    humanChallenge:{kind:'type_phrase',phrase:planningResetPhrase},
    effects:['Delete all tenant planning analyses, suggestions, events, dependencies, items, imports and releases','Reset planning reference counter','Record reset audit; source bug reports are preserved'],
    preview: async ({organizationId}, _input, tx) => {
      const executor=tx ?? db;
      const scope = [productPlanningAiAnalyses,productPlanningAiSuggestions,productPlanningEvents,productPlanningDependencies,productPlanningWorkItems,productPlanningImportBatches,productPlanningReleases];
      const rows = await Promise.all(scope.map(t => executor.select().from(t).where(eq(t.organizationId,organizationId)).orderBy(asc(t.id))));
      const counter = await executor.select().from(globalVariables).where(and(eq(globalVariables.organizationId,organizationId),eq(globalVariables.name,'product_planning_next_reference')));
      return {revision: planningDigest([rows,counter]),summary:'Reset all Product Planning data for this organization',details:{organizationId, analyses:rows[0].length,suggestions:rows[1].length,events:rows[2].length,dependencies:rows[3].length,workItems:rows[4].length,imports:rows[5].length,releases:rows[6].length,counters:counter.length,humanChallengeRequired:true}};
    },
    execute: async ({organizationId,userId:actorUserId},_input,tx) => {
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

        const result = {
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
          confirmation: planningResetPhrase,
        };
      await recordProductPlanningAudit({
        executor: tx,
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
      return result;
    },
  }));
}
