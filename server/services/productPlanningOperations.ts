import { z } from "zod";
import { and, asc, desc, eq, ilike, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { defineStaffRead, defineStaffProtected, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from "../operations";
import { users, userOrganizations } from "@shared/schema";
import { createHash } from "node:crypto";
import { boundedStaffDocument } from "../operations/boundedStaffDocument";
import { db } from "../db";
import { auditLogs, bugReports, productPlanningAiAnalyses, productPlanningAiAnalysisTypeValues, productPlanningAiSuggestions, productPlanningAiSuggestionTypeValues, productPlanningBusinessValueValues, productPlanningComplexityValues, productPlanningDependencies, productPlanningDependencyTypeValues, productPlanningEvents, productPlanningImportBatches, productPlanningPhaseValues, productPlanningPriorityValues, productPlanningReleases, productPlanningReleaseStatusValues, productPlanningSourceTypeValues, productPlanningStatusValues, productPlanningWorkItems, productPlanningWorkItemTypeValues } from "@shared/schema";
import { parseProductPlanningCsv, type ProductPlanningImportMappedRow } from "./productPlanningCsv";
import { wouldCreateProductPlanningDependencyCycle } from "./productPlanningDependencies";
import { validateProductPlanningParent } from "./productPlanningHierarchy";
import { calculateProductPlanningPriorityScore } from "./productPlanningPriority";
import { aiProviderResolver } from "./ai/aiProviderResolver";
import { isAiSecretEncryptionConfigured } from "./ai/aiSecretsEncryption";
import { normalizeAiMode } from "@shared/aiFoundationContracts";
import { DrizzleAiFoundationRepository, toAiFeatureFlags } from "../storage/aiFoundation.repo";
import { findSimilarProductPlanningItems, generateRoadmapGroupingSuggestions, type ProductPlanningAiSuggestionDraft } from "./productPlanningAi";
import type { StaffOperationRegistry } from "../operations";

export type DbExecutor = typeof db | any;

const productPlanningAiSettingsRepo = new DrizzleAiFoundationRepository();

const PRODUCT_PLANNING_AI_FEATURE = "feature_review" as const;

export const listQuerySchema = z.object({
  search: z.string().trim().max(255).optional(),
  workItemType: z.enum(productPlanningWorkItemTypeValues).optional(),
  planningStatus: z.enum(productPlanningStatusValues).optional(),
  priority: z.enum(productPlanningPriorityValues).optional(),
  module: z.string().trim().max(255).optional(),
  phase: z.enum(productPlanningPhaseValues).optional(),
  sourceType: z.enum(productPlanningSourceTypeValues).optional(),
  ownerUserId: z.string().trim().max(255).optional(),
  releaseId: z.string().trim().max(255).optional(),
  importedBatchId: z.string().trim().max(255).optional(),
  parentId: z.string().trim().max(255).optional(),
  missingModule: z.enum(["true", "false"]).transform((value) => value === "true").optional(),
  missingPhase: z.enum(["true", "false"]).transform((value) => value === "true").optional(),
  missingPriority: z.enum(["true", "false"]).transform((value) => value === "true").optional(),
  missingRelease: z.enum(["true", "false"]).transform((value) => value === "true").optional(),
  orphanedEpic: z.enum(["true", "false"]).transform((value) => value === "true").optional(),
  possibleDuplicates: z.enum(["true", "false"]).transform((value) => value === "true").optional(),
  includeArchived: z.enum(["true", "false"]).transform((value) => value === "true").optional(),
  sortBy: z.enum(["createdAt", "updatedAt", "priority", "priorityScore", "reference", "module", "phase", "roadmapOrder", "sortOrder"]).default("updatedAt"),
  sortDirection: z.enum(["asc", "desc"]).default("desc"),
  limit: z.coerce.number().int().min(1).max(250).default(100),
});

export const nullableString = z.preprocess(
  (value) => {
    if (value == null) return null;
    const trimmed = String(value).trim();
    return trimmed ? trimmed : null;
  },
  z.string().max(10000).nullable(),
);

export const tagsSchema = z.preprocess(
  (value) => {
    if (Array.isArray(value)) return value;
    if (typeof value === "string") {
      return value.split(/[;,]/).map((tag) => tag.trim()).filter(Boolean);
    }
    return [];
  },
  z.array(z.string().trim().min(1).max(80)).max(20),
);

export const scoreMetricSchema = z.preprocess(
  (value) => {
    if (value == null || value === "") return null;
    return Number(value);
  },
  z.number().int().min(1).max(5).nullable(),
);

export const createWorkItemSchema = z.object({
  title: z.string().trim().min(1).max(500),
  description: nullableString.optional(),
  workItemType: z.enum(productPlanningWorkItemTypeValues).default("feature"),
  planningStatus: z.enum(productPlanningStatusValues).default("backlog"),
  priority: z.enum(productPlanningPriorityValues).default("medium"),
  businessValue: z.enum(productPlanningBusinessValueValues).nullable().optional(),
  complexity: z.enum(productPlanningComplexityValues).nullable().optional(),
  phase: z.enum(productPlanningPhaseValues).nullable().optional(),
  module: nullableString.optional(),
  submodule: nullableString.optional(),
  tags: tagsSchema.optional(),
  sortOrder: z.number().int().nullable().optional(),
  roadmapOrder: z.number().int().nullable().optional(),
  parentId: nullableString.optional(),
  sourceType: z.enum(productPlanningSourceTypeValues).nullable().optional(),
  sourceReference: nullableString.optional(),
  requestedBy: nullableString.optional(),
  ownerUserId: nullableString.optional(),
  dueDate: nullableString.optional(),
  releaseTarget: nullableString.optional(),
  releaseId: nullableString.optional(),
  userImpact: scoreMetricSchema.optional(),
  revenueImpact: scoreMetricSchema.optional(),
  operationalImpact: scoreMetricSchema.optional(),
  riskReduction: scoreMetricSchema.optional(),
  confidence: scoreMetricSchema.optional(),
  notes: nullableString.optional(),
});

export const csvPreviewSchema = z.object({
  csv: z.string().min(1),
  filename: z.string().trim().max(255).optional().nullable(),
});

const planningCsvInput = csvPreviewSchema.extend({csv: z.string().min(1).max(200000)}).strict();

const moveStatusSchema = z.object({
  planningStatus: z.enum(productPlanningStatusValues),
  sortOrder: z.number().int().nullable().optional(),
});

const movePhaseSchema = z.object({
  phase: z.enum(productPlanningPhaseValues).nullable(),
  roadmapOrder: z.number().int().nullable().optional(),
});

const reorderSchema = z.object({
  items: z.array(z.object({
    id: z.string().trim().min(1),
    sortOrder: z.number().int().nullable().optional(),
    roadmapOrder: z.number().int().nullable().optional(),
    planningStatus: z.enum(productPlanningStatusValues).optional(),
    phase: z.enum(productPlanningPhaseValues).nullable().optional(),
  }).strict()).min(1).max(250),
});

export const createReleaseSchema = z.object({
  name: z.string().trim().min(1).max(255),
  description: nullableString.optional(),
  targetDate: nullableString.optional(),
  status: z.enum(productPlanningReleaseStatusValues).default("planned"),
});

const createDependencySchema = z.object({
  dependsOnWorkItemId: z.string().trim().min(1),
  dependencyType: z.enum(productPlanningDependencyTypeValues).default("requires"),
});

const createAiSuggestionSchema = z.object({
  workItemId: z.string().trim().min(1).nullable().optional(),
  suggestionType: z.enum(productPlanningAiSuggestionTypeValues),
  currentValue: z.unknown().optional(),
  suggestedValue: z.unknown().optional(),
  confidence: z.coerce.number().int().min(0).max(100).nullable().optional(),
  reasoning: z.string().trim().max(10000).nullable().optional(),
});

export const createFromBugSummarySchema = z.object({
  title: z.string().trim().min(1).max(500),
  description: z.string().trim().min(1).max(10000),
  priority: z.enum(productPlanningPriorityValues),
  module: nullableString.optional(),
});

const analysisQuerySchema = z.object({
  analysisType: z.enum(productPlanningAiAnalysisTypeValues).optional(),
  limit: z.coerce.number().int().min(1).max(25).default(10),
});

export const createEpicDraftSchema = z.object({
  name: z.string().trim().min(1).max(500),
  description: nullableString.optional(),
  businessValue: z.enum(productPlanningBusinessValueValues).nullable().optional(),
  recommendedPhase: z.enum(productPlanningPhaseValues).nullable().optional(),
  confidence: z.coerce.number().min(0).max(100).nullable().optional(),
  reasoning: nullableString.optional(),
  relatedItemIds: z.array(z.string().trim().min(1)).max(100).optional(),
  relatedItemReferences: z.array(z.string().trim().min(1)).max(100).optional(),
});

const bulkBugReportPushSchema = z.object({
  mode: z.enum(["selected", "all_high_severity", "all_open", "current_filter"]),
  ids: z.array(z.string().trim().min(1)).max(200).optional(),
  filters: z.object({
    status: z.string().optional(),
    severity: z.enum(["low", "medium", "high", "critical", "all"]).optional(),
    type: z.enum(["bug", "feature", "all"]).optional(),
    search: z.string().trim().max(120).optional(),
  }).optional(),
});

type ProductPlanningAiReadinessStatus =
  | "live_ai_configured"
  | "rule_based_fallback"
  | "missing_org_ai_settings"
  | "missing_provider_env"
  | "missing_encrypted_api_key"
  | "feature_review_disabled";

function managedAiEnvStatus() {
  const provider = process.env.PRINTERSHERO_MANAGED_AI_PROVIDER?.trim()
    || process.env.AI_BUG_REVIEW_PROVIDER?.trim()
    || "openai";
  const endpointPresent = Boolean(process.env.PRINTERSHERO_MANAGED_AI_ENDPOINT?.trim() || process.env.AI_BUG_REVIEW_ENDPOINT?.trim());
  const apiKeyPresent = Boolean(process.env.PRINTERSHERO_MANAGED_AI_API_KEY?.trim() || process.env.AI_BUG_REVIEW_API_KEY?.trim());
  const modelPresent = Boolean(process.env.PRINTERSHERO_MANAGED_AI_MODEL?.trim() || process.env.AI_BUG_REVIEW_MODEL?.trim());
  return {
    provider,
    endpointPresent,
    apiKeyPresent,
    modelPresent,
    configured: endpointPresent && apiKeyPresent && modelPresent,
  };
}

async function getProductPlanningAiReadiness(organizationId: string) {
  const settings = await productPlanningAiSettingsRepo.getSettings(organizationId);
  const managedEnv = managedAiEnvStatus();
  const encryptionConfigured = isAiSecretEncryptionConfigured();
  const base = {
    feature: PRODUCT_PLANNING_AI_FEATURE,
    settingsPresent: Boolean(settings),
    isEnabled: Boolean(settings?.isEnabled),
    mode: settings ? normalizeAiMode(settings.mode) : "disabled",
    provider: settings?.provider ?? null,
    model: settings?.model ?? null,
    hasEncryptedApiKey: Boolean(settings?.encryptedApiKey),
    encryptionConfigured,
    featureReviewEnabled: Boolean(settings?.featureReviewEnabled),
    managedProviderEnv: managedEnv,
    resolverSource: "disabled" as string,
  };

  if (!settings) {
    return {
      ...base,
      status: "missing_org_ai_settings" as ProductPlanningAiReadinessStatus,
      label: "Missing org AI settings",
      message: "Product Planning is using rule-based fallback because this organization has no AI settings row.",
    };
  }

  const mode = normalizeAiMode(settings.mode);
  const features = toAiFeatureFlags(settings);
  if (!settings.isEnabled || mode === "disabled") {
    return {
      ...base,
      status: "rule_based_fallback" as ProductPlanningAiReadinessStatus,
      label: "Rule-based fallback",
      message: "Organization AI is disabled.",
    };
  }

  if (!features.featureReview) {
    return {
      ...base,
      status: "feature_review_disabled" as ProductPlanningAiReadinessStatus,
      label: "feature_review disabled",
      message: "Product Planning requires the Feature Review AI toggle to be enabled.",
    };
  }

  if (mode === "printershero_managed" && !managedEnv.configured) {
    return {
      ...base,
      status: "missing_provider_env" as ProductPlanningAiReadinessStatus,
      label: "Missing provider env",
      message: "Managed AI requires provider endpoint, API key, and model environment variables.",
    };
  }

  if (mode === "bring_your_own") {
    if (!settings.provider || !settings.model || !settings.encryptedApiKey) {
      return {
        ...base,
        status: "missing_encrypted_api_key" as ProductPlanningAiReadinessStatus,
        label: "Missing encrypted API key",
        message: "Bring Your Own AI requires provider, model, and an encrypted API key.",
      };
    }
    if (!encryptionConfigured) {
      return {
        ...base,
        status: "missing_encrypted_api_key" as ProductPlanningAiReadinessStatus,
        label: "Missing encrypted API key",
        message: "An encrypted API key exists, but the AI settings encryption key is not configured.",
      };
    }
  }

  const resolved = await aiProviderResolver.resolveProvider({ orgId: organizationId, feature: PRODUCT_PLANNING_AI_FEATURE });
  if (resolved.enabled) {
    return {
      ...base,
      resolverSource: resolved.source,
      status: "live_ai_configured" as ProductPlanningAiReadinessStatus,
      label: "Live AI configured",
      message: "Product Planning AI can use the configured provider.",
    };
  }

  return {
    ...base,
    resolverSource: resolved.source,
    status: "rule_based_fallback" as ProductPlanningAiReadinessStatus,
    label: "Rule-based fallback",
    message: "Product Planning could not resolve a usable live AI provider.",
  };
}

async function allocateProductPlanningReference(
  organizationId: string,
  executor: DbExecutor = db,
): Promise<string> {
  const result = await executor.execute(sql`
    INSERT INTO global_variables (
      id,
      organization_id,
      name,
      value,
      description,
      category,
      is_active,
      created_at,
      updated_at
    )
    VALUES (
      gen_random_uuid(),
      ${organizationId},
      'product_planning_next_reference',
      '2',
      'Next Product Planning reference number',
      'numbering',
      true,
      NOW(),
      NOW()
    )
    ON CONFLICT (organization_id, name) DO UPDATE
    SET
      value = (
        CASE
          WHEN global_variables.value ~ '^[0-9]+$' THEN global_variables.value::integer
          ELSE 1
        END + 1
      )::text,
      updated_at = NOW()
    RETURNING (value::integer - 1) AS number_core
  `);

  const rows = Array.isArray(result) ? result : ((result as any)?.rows ?? []);
  const numberCore = Math.floor(Number(rows[0]?.number_core ?? rows[0]?.numberCore));
  if (!Number.isFinite(numberCore) || numberCore < 1) {
    throw new Error("Failed to allocate Product Planning reference");
  }
  return `PP-${String(numberCore).padStart(4, "0")}`;
}

export async function recordPlanningEvent(params: {
  organizationId: string;
  workItemId: string;
  eventType: string;
  message?: string | null;
  metadata?: Record<string, unknown> | null;
  actorUserId?: string | null;
  executor?: DbExecutor;
}) {
  const executor = params.executor ?? db;
  await executor.insert(productPlanningEvents).values({
    organizationId: params.organizationId,
    workItemId: params.workItemId,
    eventType: params.eventType,
    message: params.message ?? null,
    metadata: params.metadata ?? null,
    createdByUserId: params.actorUserId ?? null,
  });
}

export async function recordProductPlanningAudit(params: {
  organizationId: string;
  actorUserId?: string | null;
  actionType: string;
  entityType: string;
  entityId?: string | null;
  entityName?: string | null;
  description: string;
  newValues?: Record<string, unknown> | null;
  executor?: StaffOperationTransaction;
}) {
  await (params.executor ?? db).insert(auditLogs).values({
    organizationId: params.organizationId,
    userId: params.actorUserId ?? null,
    actionType: params.actionType,
    entityType: params.entityType,
    entityId: params.entityId ?? null,
    entityName: params.entityName ?? null,
    description: params.description,
    newValues: params.newValues ?? null,
  });
}

function toWorkItemInsert(input: z.infer<typeof createWorkItemSchema>, organizationId: string, actorUserId: string | null, reference: string) {
  const score = calculateProductPlanningPriorityScore(input);
  return {
    organizationId,
    reference,
    title: input.title,
    description: input.description ?? null,
    workItemType: input.workItemType ?? "feature",
    planningStatus: input.planningStatus ?? "backlog",
    priority: input.priority ?? "medium",
    businessValue: input.businessValue ?? null,
    complexity: input.complexity ?? null,
    phase: input.phase ?? null,
    module: input.module ?? null,
    submodule: input.submodule ?? null,
    tags: input.tags ?? [],
    sortOrder: input.sortOrder ?? null,
    roadmapOrder: input.roadmapOrder ?? null,
    parentId: input.parentId ?? null,
    sourceType: input.sourceType ?? "manual",
    sourceReference: input.sourceReference ?? null,
    requestedBy: input.requestedBy ?? null,
    ownerUserId: input.ownerUserId ?? null,
    dueDate: input.dueDate ?? null,
    releaseTarget: input.releaseTarget ?? null,
    releaseId: input.releaseId ?? null,
    userImpact: input.userImpact ?? null,
    revenueImpact: input.revenueImpact ?? null,
    operationalImpact: input.operationalImpact ?? null,
    riskReduction: input.riskReduction ?? null,
    confidence: input.confidence ?? null,
    priorityScore: score.priorityScore,
    priorityScoreExplanation: score.priorityScoreExplanation,
    notes: input.notes ?? null,
    createdByUserId: actorUserId,
    updatedByUserId: actorUserId,
  };
}

function workItemValuesFromCsvRow(
  row: ProductPlanningImportMappedRow,
  organizationId: string,
  actorUserId: string | null,
  reference: string,
  batchId: string,
) {
  const warningNote = row.warnings.length ? `Import warnings:\n${row.warnings.map((warning) => `- ${warning}`).join("\n")}` : "";
  return {
    organizationId,
    reference,
    title: row.title,
    description: row.description,
    workItemType: row.workItemType,
    planningStatus: row.planningStatus,
    priority: row.priority,
    businessValue: row.businessValue,
    complexity: row.complexity,
    phase: row.phase,
    module: row.module,
    submodule: row.submodule,
    tags: row.tags,
    sourceType: "csv_import" as const,
    sourceReference: row.sourceReference,
    importedBatchId: batchId,
    requestedBy: row.requestedBy,
    releaseTarget: row.releaseTarget,
    notes: [row.notes, warningNote].filter(Boolean).join("\n\n") || null,
    createdByUserId: actorUserId,
    updatedByUserId: actorUserId,
  };
}

export async function findDuplicateByTitleModule(organizationId: string, title: string, moduleName: string | null, tx?: StaffOperationTransaction) {
  const conditions = [
    eq(productPlanningWorkItems.organizationId, organizationId),
    isNull(productPlanningWorkItems.archivedAt),
    sql`lower(${productPlanningWorkItems.title}) = lower(${title})`,
  ];

  if (moduleName) {
    conditions.push(sql`lower(coalesce(${productPlanningWorkItems.module}, '')) = lower(${moduleName})`);
  } else {
    conditions.push(sql`${productPlanningWorkItems.module} IS NULL`);
  }

  const [existing] = await (tx ?? db)
    .select({ id: productPlanningWorkItems.id, reference: productPlanningWorkItems.reference, title: productPlanningWorkItems.title })
    .from(productPlanningWorkItems)
    .where(and(...conditions))
    .orderBy(asc(productPlanningWorkItems.id))
    .limit(1);

  return existing ?? null;
}

function priorityFromBugSeverity(severity: string): "critical" | "high" | "medium" | "low" {
  if (severity === "critical") return "critical";
  if (severity === "high") return "high";
  if (severity === "low") return "low";
  return "medium";
}

function priorityFromBusinessValue(value: string | null | undefined): "critical" | "high" | "medium" | "low" {
  if (value === "very_high") return "critical";
  if (value === "high") return "high";
  if (value === "low") return "low";
  return "medium";
}

function orderExpression(sortBy: z.infer<typeof listQuerySchema>["sortBy"], sortDirection: "asc" | "desc") {
  if (sortBy === "priority") {
    const expr = sql`CASE ${productPlanningWorkItems.priority}
      WHEN 'critical' THEN 1
      WHEN 'high' THEN 2
      WHEN 'medium' THEN 3
      WHEN 'low' THEN 4
      ELSE 5
    END`;
    return sortDirection === "asc" ? asc(expr) : desc(expr);
  }

  const column = {
    createdAt: productPlanningWorkItems.createdAt,
    updatedAt: productPlanningWorkItems.updatedAt,
    reference: productPlanningWorkItems.reference,
    module: productPlanningWorkItems.module,
    phase: productPlanningWorkItems.phase,
    priorityScore: productPlanningWorkItems.priorityScore,
    roadmapOrder: productPlanningWorkItems.roadmapOrder,
    sortOrder: productPlanningWorkItems.sortOrder,
  }[sortBy];

  return sortDirection === "asc" ? asc(column) : desc(column);
}

function shouldRecalculatePriorityScore(input: Record<string, unknown>) {
  return ["businessValue", "complexity", "userImpact", "revenueImpact", "operationalImpact", "riskReduction", "confidence"]
    .some((key) => Object.prototype.hasOwnProperty.call(input, key));
}

function patchedValue<T extends Record<string, unknown>, K extends keyof T>(patch: Partial<T>, existing: T, key: K) {
  return Object.prototype.hasOwnProperty.call(patch, key) ? patch[key] : existing[key];
}

function rowsFromExecute<T = any>(result: unknown): T[] {
  return Array.isArray(result) ? result as T[] : ((result as any)?.rows ?? []);
}

async function validateParentForOrg(
  organizationId: string,
  workItemId: string,
  parentId: string | null | undefined,
  executor: DbExecutor = db,
) {
  return validateProductPlanningParent({
    workItemId,
    parentId,
    lookup: async (id) => {
      const [row] = await executor
        .select({ id: productPlanningWorkItems.id, parentId: productPlanningWorkItems.parentId })
        .from(productPlanningWorkItems)
        .where(and(eq(productPlanningWorkItems.organizationId, organizationId), eq(productPlanningWorkItems.id, id)))
        .limit(1);
      return row ?? null;
    },
  });
}

export async function getWorkItemForOrg(organizationId: string, id: string, tx?: StaffOperationTransaction) {
  const q = (tx ?? db)
    .select()
    .from(productPlanningWorkItems)
    .where(and(eq(productPlanningWorkItems.organizationId, organizationId), eq(productPlanningWorkItems.id, id)))
    .limit(1);
  const [item] = await (tx ? q.for("share") : q);
  return item ?? null;
}

export async function listAiCandidateWorkItems(organizationId: string, tx?: StaffOperationTransaction) {
  const q = (tx ?? db)
    .select()
    .from(productPlanningWorkItems)
    .where(and(
      eq(productPlanningWorkItems.organizationId, organizationId),
      isNull(productPlanningWorkItems.archivedAt),
      ne(productPlanningWorkItems.planningStatus, "archived"),
    ))
    .orderBy(desc(productPlanningWorkItems.updatedAt))
    .limit(250);
  return tx ? q.for("share") : q;
}

export async function persistAiSuggestions(
  organizationId: string,
  suggestions: ProductPlanningAiSuggestionDraft[],
  tx?: StaffOperationTransaction,
): Promise<Array<typeof productPlanningAiSuggestions.$inferSelect>> {
  if (suggestions.length === 0) return [];
  const targetIds = Array.from(new Set(suggestions.flatMap(s => s.workItemId ? [s.workItemId] : [])));
  if (targetIds.length) {
    const q = (tx ?? db).select({id:productPlanningWorkItems.id}).from(productPlanningWorkItems).where(and(eq(productPlanningWorkItems.organizationId,organizationId),inArray(productPlanningWorkItems.id,targetIds)));
    if ((await (tx ? q.for('share') : q)).length !== targetIds.length) throw new StaffOperationError(404,'Planning suggestion target unavailable.');
  }
  const textValue = (value: unknown): string | null => {
    if (value == null) return null;
    if (typeof value === "string") return value;
    return JSON.stringify(value);
  };
  return (tx ?? db)
    .insert(productPlanningAiSuggestions)
    .values(suggestions.map((suggestion) => ({
      organizationId,
      workItemId: suggestion.workItemId ?? null,
      suggestionType: suggestion.suggestionType,
      currentValue: textValue(suggestion.currentValue),
      suggestedValue: textValue(suggestion.suggestedValue),
      confidence: String(suggestion.confidence),
      reasoning: suggestion.reasoning,
      status: "pending" as const,
      createdByAi: true,
    })))
    .returning();
}

function scalarSuggestedValue(value: unknown): unknown {
  if (typeof value === "string") {
    try {
      return scalarSuggestedValue(JSON.parse(value));
    } catch {
      return value;
    }
  }
  if (value && typeof value === "object" && !Array.isArray(value) && "value" in value) {
    return (value as any).value;
  }
  return value;
}

async function patchForAcceptedSuggestion(
  organizationId: string,
  workItemId: string | null,
  suggestion: typeof productPlanningAiSuggestions.$inferSelect,
  executor: DbExecutor = db,
): Promise<Record<string, unknown> | null> {
  if (!workItemId) return null;
  const suggested = scalarSuggestedValue(suggestion.suggestedValue);

  if (suggestion.suggestionType === "priority") return { priority: suggested };
  if (suggestion.suggestionType === "business_value") return { businessValue: suggested };
  if (suggestion.suggestionType === "complexity") return { complexity: suggested };
  if (suggestion.suggestionType === "phase") return { phase: suggested };
  if (suggestion.suggestionType === "module") return { module: suggested };
  if (suggestion.suggestionType === "work_item_type") return { workItemType: suggested };

  if (suggestion.suggestionType === "parent_epic") {
    const parsedValue = typeof suggestion.suggestedValue === "string"
      ? (() => { try { return JSON.parse(suggestion.suggestedValue); } catch { return null; } })()
      : suggestion.suggestedValue;
    const parentId = parsedValue && typeof parsedValue === "object"
      ? (parsedValue as any).id
      : null;
    if (!parentId || typeof parentId !== "string") return null;
    const validation = await validateParentForOrg(organizationId, workItemId, parentId, executor);
    if (!validation.valid) {
      throw new Error(validation.message || "Suggested parent epic is not valid.");
    }
    return { parentId };
  }

  return null;
}

const planningRevision = (state: unknown) => createHash("sha256").update(JSON.stringify(state)).digest("hex");

const planningId = z.string().trim().min(1).max(255);

const planningReleaseSchema = createReleaseSchema.extend({ description: z.string().max(10000).nullable().optional(), targetDate: z.string().max(10000).nullable().optional() }).strict();

const planningWorkSchema = createWorkItemSchema.extend({
  description: z.string().max(10000).nullable().optional(),
  module: z.string().max(10000).nullable().optional(),
  submodule: z.string().max(10000).nullable().optional(),
  parentId: z.string().max(10000).nullable().optional(),
  sourceReference: z.string().max(10000).nullable().optional(),
  requestedBy: z.string().max(10000).nullable().optional(),
  ownerUserId: z.string().max(10000).nullable().optional(),
  dueDate: z.string().max(10000).nullable().optional(),
  releaseTarget: z.string().max(10000).nullable().optional(),
  releaseId: z.string().max(10000).nullable().optional(),
  notes: z.string().max(10000).nullable().optional(),
  tags: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
  userImpact: z.number().int().min(1).max(5).nullable().optional(),
  revenueImpact: z.number().int().min(1).max(5).nullable().optional(),
  operationalImpact: z.number().int().min(1).max(5).nullable().optional(),
  riskReduction: z.number().int().min(1).max(5).nullable().optional(),
  confidence: z.number().int().min(1).max(5).nullable().optional(),
}).strict();

const planningListSchema = listQuerySchema.extend({
  missingModule: z.boolean().optional(),
  missingPhase: z.boolean().optional(),
  missingPriority: z.boolean().optional(),
  missingRelease: z.boolean().optional(),
  orphanedEpic: z.boolean().optional(),
  possibleDuplicates: z.boolean().optional(),
  includeArchived: z.boolean().optional(),
}).strict();

export async function planningAvailable(actor: StaffOperationActor, tx?: StaffOperationTransaction) {
  if (actor.organizationRole === "owner" || actor.organizationRole === "admin") return true;
  const [row] = await (tx ?? db).select({ admin: users.isPlatformAdmin, developer: users.isPlatformDeveloper }).from(users).where(eq(users.id, actor.userId));
  return Boolean(row?.admin || row?.developer);
}

export async function itemChoices(actor: StaffOperationActor) {
  const items = await db.select({id: productPlanningWorkItems.id, reference: productPlanningWorkItems.reference, title: productPlanningWorkItems.title}).from(productPlanningWorkItems).where(eq(productPlanningWorkItems.organizationId, actor.organizationId)).orderBy(desc(productPlanningWorkItems.updatedAt), asc(productPlanningWorkItems.id)).limit(100);
  return { items, statuses: productPlanningStatusValues, phases: productPlanningPhaseValues };
}

async function releaseChoices(actor: StaffOperationActor) {
  return { releases: await db.select({id: productPlanningReleases.id, name: productPlanningReleases.name}).from(productPlanningReleases).where(eq(productPlanningReleases.organizationId, actor.organizationId)).orderBy(asc(productPlanningReleases.name)).limit(100), statuses: productPlanningReleaseStatusValues };
}

async function previewItem(actor: StaffOperationActor, input: {id: string}, action: string, tx?: StaffOperationTransaction) {
  const q = (tx ?? db).select().from(productPlanningWorkItems).where(and(eq(productPlanningWorkItems.organizationId, actor.organizationId), eq(productPlanningWorkItems.id, input.id)));
  const [item] = await (tx ? q.for("update") : q);
  if (!item) throw new StaffOperationError(404, "Product Planning work item not found.");
  return { revision: JSON.stringify([item.updatedAt, item.phase, item.planningStatus, item.sortOrder, item.roadmapOrder, item.archivedAt]), summary: item.reference + ": " + action, details: {reference: item.reference, title: item.title, currentPhase: item.phase, currentStatus: item.planningStatus, changes: input} };
}

async function planningLinkRevision(actor: {organizationId: string}, input: {releaseId?: string | null; parentId?: string | null; ownerUserId?: string | null}, tx?: StaffOperationTransaction, itemId?: string) {
  const executor = tx ?? db;
  const links = [];
  if (input.releaseId) {
    const q = executor.select({id: productPlanningReleases.id, name: productPlanningReleases.name, updatedAt: productPlanningReleases.updatedAt}).from(productPlanningReleases).where(and(eq(productPlanningReleases.organizationId, actor.organizationId), eq(productPlanningReleases.id, input.releaseId), isNull(productPlanningReleases.archivedAt)));
    const [release] = await (tx ? q.for("share") : q);
    if (!release) throw new StaffOperationError(400, "Product Planning release not found.");
    links.push(release);
  }
  if (input.parentId) {
    const valid = await validateParentForOrg(actor.organizationId, itemId ?? "", input.parentId, executor);
    if (!valid.valid) throw new StaffOperationError(400, valid.message ?? "Invalid Product Planning parent.");
    links.push(input.parentId);
  }
  if (input.ownerUserId) {
    const q = executor.select({id: userOrganizations.userId}).from(userOrganizations).where(and(eq(userOrganizations.organizationId, actor.organizationId), eq(userOrganizations.userId, input.ownerUserId)));
    const [owner] = await (tx ? q.for("share") : q);
    if (!owner) throw new StaffOperationError(400, "Planning owner not found in organization.");
    links.push(owner);
  }
  return JSON.stringify([actor.organizationId, links]);
}

async function reviewBoardItems(actor: {organizationId: string}, items: {id: string}[], tx?: StaffOperationTransaction) {
  const ids = Array.from(new Set(items.map(item => item.id)));
  if (ids.length !== items.length) throw new StaffOperationError(400, "Duplicate planning item in reorder.");
  const q = (tx ?? db).select({id: productPlanningWorkItems.id, reference: productPlanningWorkItems.reference, status: productPlanningWorkItems.planningStatus, phase: productPlanningWorkItems.phase, sortOrder: productPlanningWorkItems.sortOrder, roadmapOrder: productPlanningWorkItems.roadmapOrder, updatedAt: productPlanningWorkItems.updatedAt}).from(productPlanningWorkItems).where(and(eq(productPlanningWorkItems.organizationId, actor.organizationId), inArray(productPlanningWorkItems.id, ids))).orderBy(asc(productPlanningWorkItems.id));
  const rows = await (tx ? q.for("update") : q);
  if (rows.length !== ids.length) throw new StaffOperationError(404, "One or more Product Planning work items were not found.");
  return rows;
}

async function planDependency(organizationId: string, input: {id: string; dependsOnWorkItemId: string}, tx?: StaffOperationTransaction) {
  const executor = tx ?? db;
  if (input.id === input.dependsOnWorkItemId) throw new StaffOperationError(400, "A work item cannot depend on itself.");
  // Concurrent edge insertions must evaluate the same tenant graph in sequence.
  if (tx) await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${organizationId + ":planning-dependencies"}, 0))`);
  const q = executor.select({id: productPlanningWorkItems.id, reference: productPlanningWorkItems.reference}).from(productPlanningWorkItems).where(and(eq(productPlanningWorkItems.organizationId, organizationId), inArray(productPlanningWorkItems.id, [input.id, input.dependsOnWorkItemId]))).orderBy(asc(productPlanningWorkItems.id));
  const items = await (tx ? q.for("share") : q);
  if (items.length !== 2) throw new StaffOperationError(404, "Both Product Planning work items must exist in this organization.");
  const edges = await executor.select({from: productPlanningDependencies.workItemId, to: productPlanningDependencies.dependsOnWorkItemId}).from(productPlanningDependencies).where(eq(productPlanningDependencies.organizationId, organizationId)).orderBy(asc(productPlanningDependencies.id));
  if (edges.some(edge => edge.from === input.id && edge.to === input.dependsOnWorkItemId)) throw new StaffOperationError(409, "This dependency already exists.");
  if (await wouldCreateProductPlanningDependencyCycle({workItemId: input.id, dependsOnWorkItemId: input.dependsOnWorkItemId, lookupDependsOnIds: async id => edges.filter(edge => edge.from === id).map(edge => edge.to)})) throw new StaffOperationError(400, "Dependency would create a circular dependency chain.");
  return {items, edges};
}

async function pendingSuggestionChoices(actor: StaffOperationActor) {
  return { suggestions: await db.select({id: productPlanningAiSuggestions.id, workItemId: productPlanningAiSuggestions.workItemId, type: productPlanningAiSuggestions.suggestionType}).from(productPlanningAiSuggestions).where(and(eq(productPlanningAiSuggestions.organizationId, actor.organizationId), eq(productPlanningAiSuggestions.status, "pending"))).orderBy(desc(productPlanningAiSuggestions.createdAt)).limit(100) };
}

async function reviewSuggestion(actor: StaffOperationActor, input: {id?: string; suggestionId: string}, accept: boolean, tx?: StaffOperationTransaction) {
  const executor = tx ?? db;
  const q = executor.select().from(productPlanningAiSuggestions).where(and(eq(productPlanningAiSuggestions.organizationId, actor.organizationId), eq(productPlanningAiSuggestions.id, input.suggestionId), eq(productPlanningAiSuggestions.status, "pending"), input.id ? eq(productPlanningAiSuggestions.workItemId, input.id) : undefined));
  const [suggestion] = await (tx ? q.for("update") : q);
  if (!suggestion) throw new StaffOperationError(404, "Pending AI suggestion not found.");
  const itemRevision = suggestion.workItemId ? (await previewItem(actor, {id: suggestion.workItemId}, "Review suggestion", tx)).revision : null;
  const patch = accept ? await patchForAcceptedSuggestion(actor.organizationId, suggestion.workItemId, suggestion, executor) : null;
  if (patch) planningWorkSchema.partial().strict().parse(patch);
  return {suggestion, patch, itemRevision};
}

async function duplicateDrafts(organizationId: string, {id}: {id: string}, tx?: StaffOperationTransaction) {
  const item = await getWorkItemForOrg(organizationId, id, tx);
  if (!item) throw new StaffOperationError(404, "Product Planning work item not found.");
  const candidates = await listAiCandidateWorkItems(organizationId, tx);
  const similar = findSimilarProductPlanningItems(item, candidates, 8);
  const drafts: ProductPlanningAiSuggestionDraft[] = similar.map(candidate => ({
    workItemId: id, suggestionType: "duplicate_candidate", currentValue: {id, reference: item.reference, title: item.title},
    suggestedValue: {id: candidate.item.id, reference: candidate.item.reference, title: candidate.item.title, similarity: candidate.similarity},
    confidence: candidate.similarity, reasoning: candidate.reasoning,
  }));
  return {drafts, similar, item};
}

async function placementDrafts(organizationId: string, {id}: {id?: string}, tx?: StaffOperationTransaction) {
  const candidates = await listAiCandidateWorkItems(organizationId, tx);
  const all = generateRoadmapGroupingSuggestions(candidates);
  if (!id) return {drafts: all, item: null};
  const item = await getWorkItemForOrg(organizationId, id, tx);
  if (!item) throw new StaffOperationError(404, "Product Planning work item not found.");
  const drafts = all.filter(draft => draft.workItemId === id);
  if (!drafts.length) drafts.push({workItemId: id, suggestionType: "release_recommendation", currentValue: item.releaseTarget ?? item.releaseId ?? null, suggestedValue: {releaseTarget: item.phase === "go_live" ? "Go Live" : "Review release target"}, confidence: item.phase ? 66 : 55, reasoning: "No clear phase movement was detected, but release placement should be reviewed for sequencing."});
  return {drafts, item};
}

const suggestionScalar = z.union([z.string().max(10000), z.number().finite(), z.boolean(), z.null()]);

const suggestionValue = z.union([suggestionScalar, boundedStaffDocument(z.record(z.unknown())), z.array(suggestionScalar).max(100)]);

export class AlreadyPushedError extends StaffOperationError {
  constructor(readonly item: typeof productPlanningWorkItems.$inferSelect) {super(409, "This bug report is already in Product Planning.");}
}

async function reviewBug(organizationId: string, id: string, tx?: StaffOperationTransaction) {
  const executor = tx ?? db;
  const q = executor.select().from(bugReports).where(and(eq(bugReports.orgId, organizationId), eq(bugReports.id, id)));
  const [bug] = await (tx ? q.for("update") : q);
  if (!bug) throw new StaffOperationError(404, "Bug report not found.");
  const [existing] = await executor.select().from(productPlanningWorkItems).where(and(eq(productPlanningWorkItems.organizationId, organizationId), eq(productPlanningWorkItems.sourceBugReportId, id))).limit(1);
  if (existing) throw new AlreadyPushedError(existing);
  return bug;
}

export async function bugChoices(actor: StaffOperationActor) {
  return {bugs: await db.select({id: bugReports.id, reference: bugReports.referenceNumber, title: bugReports.title}).from(bugReports).where(eq(bugReports.orgId, actor.organizationId)).orderBy(desc(bugReports.createdAt), asc(bugReports.id)).limit(100)};
}

const planningBulkBugSchema = bulkBugReportPushSchema.extend({filters: bulkBugReportPushSchema.shape.filters.unwrap().strict().optional()}).strict();

async function bulkBugSelection(organizationId: string, input: z.output<typeof planningBulkBugSchema>, tx?: StaffOperationTransaction) {
      const conditions = [eq(bugReports.orgId, organizationId)];
      if (input.mode === "selected") {
        const ids = Array.from(new Set(input.ids ?? []));
        if (ids.length === 0) throw new StaffOperationError(400, "Select at least one bug report to push.");
        conditions.push(inArray(bugReports.id, ids));
      } else if (input.mode === "all_high_severity") {
        conditions.push(inArray(bugReports.severity, ["high", "critical"]));
      } else if (input.mode === "all_open") {
        conditions.push(eq(bugReports.status, "open"));
      } else if (input.mode === "current_filter") {
        const filters = input.filters ?? {};
        if (filters.status && filters.status !== "all") conditions.push(eq(bugReports.status, filters.status));
        if (filters.severity && filters.severity !== "all") conditions.push(eq(bugReports.severity, filters.severity));
        if (filters.type && filters.type !== "all") conditions.push(eq(bugReports.type, filters.type));
        if (filters.search) {
          const pattern = `%${filters.search.replace(/[%_]/g, "\\$&")}%`;
          conditions.push(or(
            sql`${bugReports.referenceNumber} ILIKE ${pattern} ESCAPE '\'`,
            sql`${bugReports.title} ILIKE ${pattern} ESCAPE '\'`,
          )!);
        }
      }

      conditions.push(sql`NOT EXISTS (
        SELECT 1
        FROM product_planning_work_items existing
        WHERE existing.organization_id = ${organizationId}
          AND existing.source_bug_report_id = ${bugReports.id}
      )`);

      const q = (tx ?? db)
        .select()
        .from(bugReports)
        .where(and(...conditions))
        .orderBy(desc(bugReports.createdAt), asc(bugReports.id))
        .limit(200);

  return tx ? q.for("update") : q;
}

const epicSchema = createEpicDraftSchema.extend({description: z.string().max(10000).nullable().optional(), reasoning: z.string().max(10000).nullable().optional()}).strict();

async function epicChildren(organizationId: string, input: z.output<typeof epicSchema>, tx?: StaffOperationTransaction) {
      const requestedReferences = Array.from(new Set(input.relatedItemReferences ?? []));
      const requestedIds = Array.from(new Set(input.relatedItemIds ?? []));

      const childConditions = [eq(productPlanningWorkItems.organizationId, organizationId), isNull(productPlanningWorkItems.archivedAt)];
      const matchers = [];
      if (requestedIds.length > 0) matchers.push(inArray(productPlanningWorkItems.id, requestedIds));
      if (requestedReferences.length > 0) matchers.push(inArray(productPlanningWorkItems.reference, requestedReferences));
      if (!matchers.length) return [];
      const q = (tx ?? db)
          .select()
          .from(productPlanningWorkItems)
          .where(and(...childConditions, or(...matchers)!))
          .orderBy(asc(productPlanningWorkItems.id)).limit(100);
      return tx ? q.for("update") : q;


}

export function registerProductPlanningOperations(operations: StaffOperationRegistry) {
  const policy = { available: planningAvailable, authorize: () => {} };
  operations.register(defineStaffRead({
    ...policy, id: "productPlanning.inspectAiReadiness", description: "inspect ai readiness in Product Planning.",
    transports: [{ method: "GET", path: "/api/product-planning/ai/readiness" }],
    input: z.object({}).strict(),
    read: async ({ organizationId }, input) => {
      const data = await getProductPlanningAiReadiness(organizationId);
      return data;
    },
  }));
  operations.register(defineStaffRead({
    ...policy, id: "productPlanning.listAnalyses", description: "list analyses in Product Planning.",
    transports: [{ method: "GET", path: "/api/product-planning/ai/analyses" }],
    input: analysisQuerySchema.strict(),
    read: async ({ organizationId }, query) => {
      const conditions = [eq(productPlanningAiAnalyses.organizationId, organizationId)];
      if (query.analysisType) conditions.push(eq(productPlanningAiAnalyses.analysisType, query.analysisType));
      const rows = await db
        .select()
        .from(productPlanningAiAnalyses)
        .where(and(...conditions))
        .orderBy(desc(productPlanningAiAnalyses.generatedAt))
        .limit(query.limit);
      return rows;
    },
  }));
  operations.register(defineStaffRead({
    ...policy, id: "productPlanning.latestAnalysis", description: "latest analysis in Product Planning.",
    transports: [{ method: "GET", path: "/api/product-planning/ai/analyses/latest" }],
    input: analysisQuerySchema.pick({ analysisType: true }).required().strict(),
    read: async ({ organizationId }, query) => {
      const [analysis] = await db
        .select()
        .from(productPlanningAiAnalyses)
        .where(and(
          eq(productPlanningAiAnalyses.organizationId, organizationId),
          eq(productPlanningAiAnalyses.analysisType, query.analysisType),
        ))
        .orderBy(desc(productPlanningAiAnalyses.generatedAt))
        .limit(1);
      return analysis ?? null;
    },
  }));
  operations.register(defineStaffRead({
    ...policy, id: "productPlanning.listReleases", description: "list releases in Product Planning.",
    transports: [{ method: "GET", path: "/api/product-planning/releases" }],
    input: z.object({ includeArchived: z.boolean().default(false) }).strict(),
    read: async ({ organizationId }, { includeArchived }) => {
      const conditions = [eq(productPlanningReleases.organizationId, organizationId)];
      if (!includeArchived) conditions.push(isNull(productPlanningReleases.archivedAt));

      const rows = await db
        .select()
        .from(productPlanningReleases)
        .where(and(...conditions))
        .orderBy(asc(productPlanningReleases.targetDate), asc(productPlanningReleases.createdAt))
        .limit(100);
      return rows;
    },
  }));
  operations.register(defineStaffRead({
    ...policy, id: "productPlanning.listWorkItems", description: "list work items in Product Planning.",
    transports: [{ method: "GET", path: "/api/product-planning/work-items" }],
    input: planningListSchema,
    read: async ({ organizationId }, query) => {
      const conditions = [eq(productPlanningWorkItems.organizationId, organizationId)];

      if (!query.includeArchived) {
        conditions.push(isNull(productPlanningWorkItems.archivedAt));
        conditions.push(ne(productPlanningWorkItems.planningStatus, "archived"));
      }
      if (query.workItemType) conditions.push(eq(productPlanningWorkItems.workItemType, query.workItemType));
      if (query.planningStatus) conditions.push(eq(productPlanningWorkItems.planningStatus, query.planningStatus));
      if (query.priority) conditions.push(eq(productPlanningWorkItems.priority, query.priority));
      if (query.module) conditions.push(ilike(productPlanningWorkItems.module, `%${query.module}%`));
      if (query.phase) conditions.push(eq(productPlanningWorkItems.phase, query.phase));
      if (query.sourceType) conditions.push(eq(productPlanningWorkItems.sourceType, query.sourceType));
      if (query.ownerUserId) conditions.push(eq(productPlanningWorkItems.ownerUserId, query.ownerUserId));
      if (query.releaseId) conditions.push(eq(productPlanningWorkItems.releaseId, query.releaseId));
      if (query.importedBatchId) conditions.push(eq(productPlanningWorkItems.importedBatchId, query.importedBatchId));
      if (query.parentId) conditions.push(eq(productPlanningWorkItems.parentId, query.parentId));
      if (query.missingModule) conditions.push(sql`(${productPlanningWorkItems.module} IS NULL OR btrim(${productPlanningWorkItems.module}) = '')`);
      if (query.missingPhase) conditions.push(isNull(productPlanningWorkItems.phase));
      if (query.missingPriority) conditions.push(sql`${productPlanningWorkItems.priority} IS NULL`);
      if (query.missingRelease) conditions.push(sql`(${productPlanningWorkItems.releaseId} IS NULL AND (${productPlanningWorkItems.releaseTarget} IS NULL OR btrim(${productPlanningWorkItems.releaseTarget}) = ''))`);
      if (query.orphanedEpic) {
        conditions.push(eq(productPlanningWorkItems.workItemType, "epic"));
        conditions.push(sql`NOT EXISTS (
          SELECT 1
          FROM product_planning_work_items child
          WHERE child.organization_id = ${organizationId}
            AND child.parent_id = ${productPlanningWorkItems.id}
            AND child.archived_at IS NULL
        )`);
      }
      if (query.possibleDuplicates) {
        conditions.push(sql`EXISTS (
          SELECT 1
          FROM product_planning_work_items duplicate
          WHERE duplicate.organization_id = ${organizationId}
            AND duplicate.id <> ${productPlanningWorkItems.id}
            AND duplicate.archived_at IS NULL
            AND duplicate.planning_status <> 'archived'
            AND lower(duplicate.title) = lower(${productPlanningWorkItems.title})
            AND lower(coalesce(duplicate.module, '')) = lower(coalesce(${productPlanningWorkItems.module}, ''))
        )`);
      }
      if (query.search) {
        const pattern = `%${query.search.replace(/[%_]/g, "\\$&")}%`;
        conditions.push(or(
          sql`${productPlanningWorkItems.reference} ILIKE ${pattern} ESCAPE '\'`,
          sql`${productPlanningWorkItems.title} ILIKE ${pattern} ESCAPE '\'`,
          sql`${productPlanningWorkItems.description} ILIKE ${pattern} ESCAPE '\'`,
          sql`${productPlanningWorkItems.module} ILIKE ${pattern} ESCAPE '\'`,
        )!);
      }

      const rows = await db
        .select()
        .from(productPlanningWorkItems)
        .where(and(...conditions))
        .orderBy(orderExpression(query.sortBy, query.sortDirection), desc(productPlanningWorkItems.updatedAt))
        .limit(query.limit);
      return rows;
    },
  }));
  operations.register(defineStaffRead({
    ...policy, id: "productPlanning.inspectWorkItem", description: "inspect work item in Product Planning.",
    transports: [{ method: "GET", path: "/api/product-planning/work-items/:id" }],
    input: z.object({id: planningId}).strict(),
    read: async ({ organizationId }, input) => {
      const { id } = input;
      const [item] = await db
        .select()
        .from(productPlanningWorkItems)
        .where(and(eq(productPlanningWorkItems.organizationId, organizationId), eq(productPlanningWorkItems.id, id)))
        .limit(1);

      if (!item) throw new StaffOperationError(404, "Product Planning work item not found.");

      const events = await db
        .select()
        .from(productPlanningEvents)
        .where(and(eq(productPlanningEvents.organizationId, organizationId), eq(productPlanningEvents.workItemId, id)))
        .orderBy(desc(productPlanningEvents.createdAt))
        .limit(50);

      const parent = item.parentId
        ? await db
          .select({
            id: productPlanningWorkItems.id,
            reference: productPlanningWorkItems.reference,
            title: productPlanningWorkItems.title,
            workItemType: productPlanningWorkItems.workItemType,
            planningStatus: productPlanningWorkItems.planningStatus,
          })
          .from(productPlanningWorkItems)
          .where(and(eq(productPlanningWorkItems.organizationId, organizationId), eq(productPlanningWorkItems.id, item.parentId)))
          .limit(1)
          .then((rows) => rows[0] ?? null)
        : null;

      const children = await db
        .select({
          id: productPlanningWorkItems.id,
          reference: productPlanningWorkItems.reference,
          title: productPlanningWorkItems.title,
          workItemType: productPlanningWorkItems.workItemType,
          planningStatus: productPlanningWorkItems.planningStatus,
          priority: productPlanningWorkItems.priority,
        })
        .from(productPlanningWorkItems)
        .where(and(
          eq(productPlanningWorkItems.organizationId, organizationId),
          eq(productPlanningWorkItems.parentId, id),
          isNull(productPlanningWorkItems.archivedAt),
        ))
        .orderBy(asc(productPlanningWorkItems.sortOrder), asc(productPlanningWorkItems.createdAt));

      const release = item.releaseId
        ? await db
          .select()
          .from(productPlanningReleases)
          .where(and(eq(productPlanningReleases.organizationId, organizationId), eq(productPlanningReleases.id, item.releaseId)))
          .limit(1)
          .then((rows) => rows[0] ?? null)
        : null;

      const sourceBugReport = item.sourceBugReportId
        ? await db
          .select({
            id: bugReports.id,
            referenceNumber: bugReports.referenceNumber,
            title: bugReports.title,
            status: bugReports.status,
            severity: bugReports.severity,
          })
          .from(bugReports)
          .where(and(eq(bugReports.orgId, organizationId), eq(bugReports.id, item.sourceBugReportId)))
          .limit(1)
          .then((rows) => rows[0] ?? null)
        : null;

      const importBatch = item.importedBatchId
        ? await db
          .select()
          .from(productPlanningImportBatches)
          .where(and(eq(productPlanningImportBatches.organizationId, organizationId), eq(productPlanningImportBatches.id, item.importedBatchId)))
          .limit(1)
          .then((rows) => rows[0] ?? null)
        : null;

      const dependencies = await db
        .select()
        .from(productPlanningDependencies)
        .where(and(eq(productPlanningDependencies.organizationId, organizationId), eq(productPlanningDependencies.workItemId, id)))
        .orderBy(desc(productPlanningDependencies.createdAt));

      const blockedBy = await db
        .select()
        .from(productPlanningDependencies)
        .where(and(eq(productPlanningDependencies.organizationId, organizationId), eq(productPlanningDependencies.dependsOnWorkItemId, id)))
        .orderBy(desc(productPlanningDependencies.createdAt));

      const dependencyItemIds = Array.from(new Set([
        ...dependencies.map((dependency) => dependency.dependsOnWorkItemId),
        ...blockedBy.map((dependency) => dependency.workItemId),
      ]));
      const dependencyItems = dependencyItemIds.length
        ? await db
          .select({
            id: productPlanningWorkItems.id,
            reference: productPlanningWorkItems.reference,
            title: productPlanningWorkItems.title,
            workItemType: productPlanningWorkItems.workItemType,
            planningStatus: productPlanningWorkItems.planningStatus,
            priority: productPlanningWorkItems.priority,
          })
          .from(productPlanningWorkItems)
          .where(and(eq(productPlanningWorkItems.organizationId, organizationId), inArray(productPlanningWorkItems.id, dependencyItemIds)))
        : [];
      const dependencyItemById = new Map(dependencyItems.map((dependencyItem) => [dependencyItem.id, dependencyItem]));
      return {
          ...item,
          parent,
          children,
          release,
          sourceBugReport,
          importBatch,
          dependencies: dependencies.map((dependency) => ({
            ...dependency,
            dependsOnWorkItem: dependencyItemById.get(dependency.dependsOnWorkItemId) ?? null,
          })),
          blockedBy: blockedBy.map((dependency) => ({
            ...dependency,
            workItem: dependencyItemById.get(dependency.workItemId) ?? null,
          })),
          events,
        };
    },
  }));
  operations.register(defineStaffRead({
    ...policy, id: "productPlanning.listSuggestions", description: "list suggestions in Product Planning.",
    transports: [{ method: "GET", path: "/api/product-planning/work-items/:id/ai-suggestions" }],
    input: z.object({id: planningId}).strict(),
    read: async ({ organizationId }, input) => {
      const { id } = input;
      const rows = await db
        .select()
        .from(productPlanningAiSuggestions)
        .where(and(eq(productPlanningAiSuggestions.organizationId, organizationId), eq(productPlanningAiSuggestions.workItemId, id)))
        .orderBy(desc(productPlanningAiSuggestions.createdAt))
        .limit(100);
      return rows;
    },
  }));
  operations.register(defineStaffRead({
    ...policy, id: "productPlanning.listDependencies", description: "list dependencies in Product Planning.",
    transports: [{ method: "GET", path: "/api/product-planning/work-items/:id/dependencies" }],
    input: z.object({id: planningId}).strict(),
    read: async ({ organizationId }, input) => {
      const { id } = input;
      const deps = await db
        .select()
        .from(productPlanningDependencies)
        .where(and(eq(productPlanningDependencies.organizationId, organizationId), eq(productPlanningDependencies.workItemId, id)))
        .orderBy(desc(productPlanningDependencies.createdAt));

      const itemIds = Array.from(new Set(deps.flatMap((dep) => [dep.workItemId, dep.dependsOnWorkItemId])));
      const items = itemIds.length
        ? await db
          .select({
            id: productPlanningWorkItems.id,
            reference: productPlanningWorkItems.reference,
            title: productPlanningWorkItems.title,
            workItemType: productPlanningWorkItems.workItemType,
            planningStatus: productPlanningWorkItems.planningStatus,
            priority: productPlanningWorkItems.priority,
          })
          .from(productPlanningWorkItems)
          .where(and(eq(productPlanningWorkItems.organizationId, organizationId), inArray(productPlanningWorkItems.id, itemIds)))
        : [];
      const itemById = new Map(items.map((item) => [item.id, item]));
      return deps.map((dep) => ({
          ...dep,
          workItem: itemById.get(dep.workItemId) ?? null,
          dependsOnWorkItem: itemById.get(dep.dependsOnWorkItemId) ?? null,
        }));
    },
  }));
  operations.register(defineStaffRead({
    ...policy, id: "productPlanning.inspectDashboard", description: "inspect dashboard in Product Planning.",
    transports: [{ method: "GET", path: "/api/product-planning/dashboard" }],
    input: z.object({}).strict(),
    read: async ({ organizationId }, input) => {
      const openCondition = and(
        eq(productPlanningWorkItems.organizationId, organizationId),
        isNull(productPlanningWorkItems.archivedAt),
        ne(productPlanningWorkItems.planningStatus, "archived"),
      );

      const [summary] = await db
        .select({
          totalBacklogCount: sql<number>`count(*) filter (where ${productPlanningWorkItems.planningStatus} = 'backlog')::int`,
          criticalOpenBugCount: sql<number>`count(*) filter (where ${productPlanningWorkItems.workItemType} = 'bug' and ${productPlanningWorkItems.priority} = 'critical')::int`,
          highOpenBugCount: sql<number>`count(*) filter (where ${productPlanningWorkItems.workItemType} = 'bug' and ${productPlanningWorkItems.priority} = 'high')::int`,
          openBugCount: sql<number>`count(*) filter (where ${productPlanningWorkItems.workItemType} = 'bug')::int`,
          itemsInTesting: sql<number>`count(*) filter (where ${productPlanningWorkItems.planningStatus} = 'testing')::int`,
          itemsInDevValidation: sql<number>`count(*) filter (where ${productPlanningWorkItems.planningStatus} = 'dev_validation')::int`,
          itemsInMainValidation: sql<number>`count(*) filter (where ${productPlanningWorkItems.planningStatus} = 'main_validation')::int`,
        })
        .from(productPlanningWorkItems)
        .where(openCondition);

      const byStatus = await db
        .select({ key: productPlanningWorkItems.planningStatus, count: sql<number>`count(*)::int` })
        .from(productPlanningWorkItems)
        .where(openCondition)
        .groupBy(productPlanningWorkItems.planningStatus);

      const byPhase = await db
        .select({ key: productPlanningWorkItems.phase, count: sql<number>`count(*)::int` })
        .from(productPlanningWorkItems)
        .where(and(openCondition!, isNotNull(productPlanningWorkItems.phase)))
        .groupBy(productPlanningWorkItems.phase);

      const byModule = await db
        .select({ key: productPlanningWorkItems.module, count: sql<number>`count(*)::int` })
        .from(productPlanningWorkItems)
        .where(and(openCondition!, isNotNull(productPlanningWorkItems.module)))
        .groupBy(productPlanningWorkItems.module)
        .orderBy(desc(sql`count(*)`))
        .limit(12);

      const topPrioritizedFeatures = await db
        .select()
        .from(productPlanningWorkItems)
        .where(and(
          openCondition!,
          or(eq(productPlanningWorkItems.workItemType, "feature"), eq(productPlanningWorkItems.workItemType, "enhancement"), eq(productPlanningWorkItems.workItemType, "epic"))!,
        ))
        .orderBy(orderExpression("priority", "asc"), asc(productPlanningWorkItems.createdAt))
        .limit(8);

      const majorBugs = await db
        .select()
        .from(productPlanningWorkItems)
        .where(and(
          openCondition!,
          eq(productPlanningWorkItems.workItemType, "bug"),
          or(eq(productPlanningWorkItems.priority, "critical"), eq(productPlanningWorkItems.priority, "high"))!,
        ))
        .orderBy(orderExpression("priority", "asc"), asc(productPlanningWorkItems.createdAt))
        .limit(8);

      const topPriorityScoreFeatures = await db
        .select()
        .from(productPlanningWorkItems)
        .where(and(
          openCondition!,
          isNotNull(productPlanningWorkItems.priorityScore),
          or(eq(productPlanningWorkItems.workItemType, "feature"), eq(productPlanningWorkItems.workItemType, "enhancement"), eq(productPlanningWorkItems.workItemType, "epic"))!,
        ))
        .orderBy(desc(productPlanningWorkItems.priorityScore), orderExpression("priority", "asc"), asc(productPlanningWorkItems.createdAt))
        .limit(10);

      const majorBugsBlockingGoLive = await db
        .select()
        .from(productPlanningWorkItems)
        .where(and(
          openCondition!,
          eq(productPlanningWorkItems.workItemType, "bug"),
          eq(productPlanningWorkItems.phase, "go_live"),
          or(eq(productPlanningWorkItems.priority, "critical"), eq(productPlanningWorkItems.priority, "high"))!,
        ))
        .orderBy(orderExpression("priority", "asc"), asc(productPlanningWorkItems.createdAt))
        .limit(10);

      const stalledSince = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      const itemsStalledInValidation = await db
        .select()
        .from(productPlanningWorkItems)
        .where(and(
          openCondition!,
          inArray(productPlanningWorkItems.planningStatus, ["testing", "dev_validation", "main_validation"]),
          sql`${productPlanningWorkItems.updatedAt} < ${stalledSince}`,
        ))
        .orderBy(asc(productPlanningWorkItems.updatedAt))
        .limit(10);

      const itemsWithUnresolvedDependencies = await db
        .select()
        .from(productPlanningWorkItems)
        .where(and(
          openCondition!,
          sql`EXISTS (
            SELECT 1
            FROM product_planning_dependencies dep
            INNER JOIN product_planning_work_items blocker
              ON blocker.id = dep.depends_on_work_item_id
             AND blocker.organization_id = dep.organization_id
            WHERE dep.organization_id = ${organizationId}
              AND dep.work_item_id = ${productPlanningWorkItems.id}
              AND blocker.archived_at IS NULL
              AND blocker.planning_status <> 'released'
          )`,
        ))
        .orderBy(orderExpression("priority", "asc"), asc(productPlanningWorkItems.createdAt))
        .limit(10);

      const [unresolvedDependencySummary] = await db
        .select({
          unresolvedDependencyCount: sql<number>`count(*)::int`,
        })
        .from(productPlanningWorkItems)
        .where(and(
          openCondition!,
          sql`EXISTS (
            SELECT 1
            FROM product_planning_dependencies dep
            INNER JOIN product_planning_work_items blocker
              ON blocker.id = dep.depends_on_work_item_id
             AND blocker.organization_id = dep.organization_id
            WHERE dep.organization_id = ${organizationId}
              AND dep.work_item_id = ${productPlanningWorkItems.id}
              AND blocker.archived_at IS NULL
              AND blocker.planning_status <> 'released'
          )`,
        ));

      const releaseProgress = rowsFromExecute(await db.execute(sql`
        SELECT
          r.id,
          r.name,
          r.status,
          r.target_date AS "targetDate",
          count(w.id)::int AS "totalCount",
          count(w.id) FILTER (WHERE w.planning_status = 'released')::int AS "releasedCount",
          count(w.id) FILTER (WHERE w.id IS NOT NULL AND w.archived_at IS NULL AND w.planning_status <> 'released')::int AS "openCount"
        FROM product_planning_releases r
        LEFT JOIN product_planning_work_items w
          ON w.release_id = r.id
         AND w.organization_id = r.organization_id
        WHERE r.organization_id = ${organizationId}
          AND r.archived_at IS NULL
        GROUP BY r.id, r.name, r.status, r.target_date, r.created_at
        ORDER BY r.target_date NULLS LAST, r.created_at
        LIMIT 8
      `));

      const [cleanupSummary] = rowsFromExecute<{
        missingModuleCount: number;
        missingPhaseCount: number;
        missingPriorityCount: number;
        orphanedEpicCount: number;
        unassignedReleaseCount: number;
      }>(await db.execute(sql`
        SELECT
          count(*) FILTER (WHERE module IS NULL OR btrim(module) = '')::int AS "missingModuleCount",
          count(*) FILTER (WHERE phase IS NULL)::int AS "missingPhaseCount",
          count(*) FILTER (WHERE priority IS NULL)::int AS "missingPriorityCount",
          count(*) FILTER (WHERE release_id IS NULL AND (release_target IS NULL OR btrim(release_target) = ''))::int AS "unassignedReleaseCount",
          count(*) FILTER (
            WHERE work_item_type = 'epic'
              AND NOT EXISTS (
                SELECT 1
                FROM product_planning_work_items child
                WHERE child.organization_id = product_planning_work_items.organization_id
                  AND child.parent_id = product_planning_work_items.id
                  AND child.archived_at IS NULL
              )
          )::int AS "orphanedEpicCount"
        FROM product_planning_work_items
        WHERE organization_id = ${organizationId}
          AND archived_at IS NULL
          AND planning_status <> 'archived'
      `));
      const [duplicateSummary] = rowsFromExecute<{ possibleDuplicateCount: number }>(await db.execute(sql`
        SELECT coalesce(sum(group_count), 0)::int AS "possibleDuplicateCount"
        FROM (
          SELECT count(*)::int AS group_count
          FROM product_planning_work_items
          WHERE organization_id = ${organizationId}
            AND archived_at IS NULL
            AND planning_status <> 'archived'
          GROUP BY lower(title), lower(coalesce(module, ''))
          HAVING count(*) > 1
        ) duplicate_groups
      `));
      const cleanupOpportunities = [
        {
          key: "possible_duplicates",
          label: "Possible duplicates",
          count: duplicateSummary?.possibleDuplicateCount ?? 0,
          href: "/product-planning/backlog?possibleDuplicates=true&sortBy=updatedAt",
        },
        {
          key: "missing_modules",
          label: "Items missing modules",
          count: cleanupSummary?.missingModuleCount ?? 0,
          href: "/product-planning/backlog?missingModule=true",
        },
        {
          key: "missing_phases",
          label: "Items missing phases",
          count: cleanupSummary?.missingPhaseCount ?? 0,
          href: "/product-planning/backlog?missingPhase=true",
        },
        {
          key: "missing_priorities",
          label: "Items missing priorities",
          count: cleanupSummary?.missingPriorityCount ?? 0,
          href: "/product-planning/backlog?missingPriority=true&sortBy=priority",
        },
        {
          key: "orphaned_epics",
          label: "Orphaned epics",
          count: cleanupSummary?.orphanedEpicCount ?? 0,
          href: "/product-planning/backlog?orphanedEpic=true&workItemType=epic",
        },
        {
          key: "unassigned_releases",
          label: "Unassigned releases",
          count: cleanupSummary?.unassignedReleaseCount ?? 0,
          href: "/product-planning/backlog?missingRelease=true&sortBy=updatedAt",
        },
      ];
      return {
          totalBacklogCount: summary?.totalBacklogCount ?? 0,
          criticalOpenBugCount: summary?.criticalOpenBugCount ?? 0,
          highOpenBugCount: summary?.highOpenBugCount ?? 0,
          openBugCount: summary?.openBugCount ?? 0,
          itemsInTesting: summary?.itemsInTesting ?? 0,
          itemsInDevValidation: summary?.itemsInDevValidation ?? 0,
          itemsInMainValidation: summary?.itemsInMainValidation ?? 0,
          topPrioritizedFeatures,
          majorBugs,
          topPriorityScoreFeatures,
          majorBugsBlockingGoLive,
          releaseProgress,
          itemsStalledInValidation,
          itemsWithUnresolvedDependencies,
          unresolvedDependencyCount: unresolvedDependencySummary?.unresolvedDependencyCount ?? 0,
          byModuleWorkload: byModule,
          cleanupOpportunities,
          byStatus,
          byPhase,
          byModule,
        };
    },
  }));
  operations.register(defineStaffRead({
    ...policy, id: "productPlanning.listImports", description: "list imports in Product Planning.",
    transports: [{ method: "GET", path: "/api/product-planning/imports" }],
    input: z.object({}).strict(),
    read: async ({ organizationId }, input) => {
      const rows = await db
        .select()
        .from(productPlanningImportBatches)
        .where(eq(productPlanningImportBatches.organizationId, organizationId))
        .orderBy(desc(productPlanningImportBatches.createdAt))
        .limit(50);
      return rows;
    },
  }));
  operations.register(defineStaffProtected({
    ...policy, id: "productPlanning.archiveWorkItem", description: "archive work item in Product Planning.",
    transports: [{ method: "POST", path: "/api/product-planning/work-items/:id/archive" }],
    input: z.object({id: planningId}).strict(),
    version: "1", effects: ["Update work item", "Append planning history"],
    choices: itemChoices,
    preview: (actor, input, tx) => previewItem(actor, input, "work item archived", tx),
    execute: async ({ organizationId, userId: actorUserId }, input, tx) => {
      const { id } = input;
      const [updated] = await tx
        .update(productPlanningWorkItems)
        .set({
          planningStatus: "archived",
          archivedAt: new Date(),
          updatedAt: new Date(),
          updatedByUserId: actorUserId,
        })
        .where(and(eq(productPlanningWorkItems.organizationId, organizationId), eq(productPlanningWorkItems.id, id)))
        .returning();

      if (!updated) throw new StaffOperationError(404, "Product Planning work item not found.");

      await recordPlanningEvent({
        executor: tx,
        organizationId,
        workItemId: id,
        eventType: "archived",
        message: `Archived ${updated.reference}`,
        actorUserId,
      });
      return updated;
    },
  }));
  operations.register(defineStaffProtected({
    ...policy, id: "productPlanning.moveStatus", description: "move status in Product Planning.",
    transports: [{ method: "POST", path: "/api/product-planning/work-items/:id/move-status" }],
    input: moveStatusSchema.extend({ id: planningId }).strict(),
    version: "1", effects: ["Update work item", "Append planning history"],
    choices: itemChoices,
    preview: (actor, input, tx) => previewItem(actor, input, "status updated", tx),
    execute: async ({ organizationId, userId: actorUserId }, input, tx) => {
      const { id } = input;
      const [existing] = await tx
        .select()
        .from(productPlanningWorkItems)
        .where(and(eq(productPlanningWorkItems.organizationId, organizationId), eq(productPlanningWorkItems.id, id)))
        .limit(1);
      if (!existing) throw new StaffOperationError(404, "Product Planning work item not found.");

      const [updated] = await tx
        .update(productPlanningWorkItems)
        .set({
          planningStatus: input.planningStatus,
          sortOrder: input.sortOrder ?? existing.sortOrder,
          archivedAt: input.planningStatus === "archived" ? (existing.archivedAt ?? new Date()) : existing.archivedAt,
          updatedAt: new Date(),
          updatedByUserId: actorUserId,
        })
        .where(and(eq(productPlanningWorkItems.organizationId, organizationId), eq(productPlanningWorkItems.id, id)))
        .returning();

      await recordPlanningEvent({
        executor: tx,
        organizationId,
        workItemId: id,
        eventType: "status_changed",
        message: `Status changed from ${existing.planningStatus} to ${updated.planningStatus}`,
        metadata: {
          previousStatus: existing.planningStatus,
          nextStatus: updated.planningStatus,
          previousSortOrder: existing.sortOrder,
          nextSortOrder: updated.sortOrder,
        },
        actorUserId,
      });
      return updated;
    },
  }));
  operations.register(defineStaffProtected({
    ...policy, id: "productPlanning.movePhase", description: "move phase in Product Planning.",
    transports: [{ method: "POST", path: "/api/product-planning/work-items/:id/move-phase" }],
    input: movePhaseSchema.extend({ id: planningId }).strict(),
    version: "1", effects: ["Update work item", "Append planning history"],
    choices: itemChoices,
    preview: (actor, input, tx) => previewItem(actor, input, "phase updated", tx),
    execute: async ({ organizationId, userId: actorUserId }, input, tx) => {
      const { id } = input;
      const [existing] = await tx
        .select()
        .from(productPlanningWorkItems)
        .where(and(eq(productPlanningWorkItems.organizationId, organizationId), eq(productPlanningWorkItems.id, id)))
        .limit(1);
      if (!existing) throw new StaffOperationError(404, "Product Planning work item not found.");

      const [updated] = await tx
        .update(productPlanningWorkItems)
        .set({
          phase: input.phase,
          roadmapOrder: input.roadmapOrder ?? existing.roadmapOrder,
          updatedAt: new Date(),
          updatedByUserId: actorUserId,
        })
        .where(and(eq(productPlanningWorkItems.organizationId, organizationId), eq(productPlanningWorkItems.id, id)))
        .returning();

      await recordPlanningEvent({
        executor: tx,
        organizationId,
        workItemId: id,
        eventType: "phase_changed",
        message: `Phase changed from ${existing.phase ?? "unassigned"} to ${updated.phase ?? "unassigned"}`,
        metadata: {
          previousPhase: existing.phase,
          nextPhase: updated.phase,
          previousRoadmapOrder: existing.roadmapOrder,
          nextRoadmapOrder: updated.roadmapOrder,
        },
        actorUserId,
      });
      return updated;
    },
  }));
  operations.register(defineStaffProtected({
    ...policy, id: "productPlanning.createRelease", description: "create release in Product Planning.",
    transports: [{ method: "POST", path: "/api/product-planning/releases" }],
    input: planningReleaseSchema,
    version: "1", effects: ["Create planning release"],
    preview: async (actor, input) => ({ revision: actor.organizationId, summary: "Create release " + input.name, details: { release: input } }),
    execute: async ({ organizationId, userId: actorUserId }, input, tx) => {
      const [release] = await tx
        .insert(productPlanningReleases)
        .values({
          organizationId,
          name: input.name,
          description: input.description ?? null,
          targetDate: input.targetDate ?? null,
          status: input.status,
          createdByUserId: actorUserId,
          updatedByUserId: actorUserId,
        })
        .returning();
      return release;
    },
  }));
  operations.register(defineStaffProtected({
    ...policy, id: "productPlanning.updateRelease", description: "update release in Product Planning.",
    transports: [{ method: "PATCH", path: "/api/product-planning/releases/:id" }],
    input: z.object({ id: planningId, changes: planningReleaseSchema.partial().strict() }).strict(),
    version: "1", effects: ["Update planning release, archiving it when requested"],
    choices: releaseChoices,
    preview: async (actor, {id, changes}, tx) => {
      const q = (tx ?? db).select().from(productPlanningReleases).where(and(eq(productPlanningReleases.organizationId, actor.organizationId), eq(productPlanningReleases.id, id)));
      const [release] = await (tx ? q.for("update") : q);
      if (!release) throw new StaffOperationError(404, "Product Planning release not found.");
      return {revision: planningRevision(release), summary: "Update release " + release.name, details: { id, name: release.name, changes }};
    },
    execute: async ({ organizationId, userId: actorUserId }, { id, changes: input }, tx) => {
      const updateValues = {
        ...input,
        archivedAt: input.status === "archived" ? new Date() : undefined,
        updatedByUserId: actorUserId,
        updatedAt: new Date(),
      };
      Object.keys(updateValues).forEach((key) => {
        if ((updateValues as any)[key] === undefined) delete (updateValues as any)[key];
      });

      const [release] = await tx
        .update(productPlanningReleases)
        .set(updateValues)
        .where(and(eq(productPlanningReleases.organizationId, organizationId), eq(productPlanningReleases.id, id)))
        .returning();

      if (!release) throw new StaffOperationError(404, "Product Planning release not found.");
      return release;
    },
  }));

  operations.register(defineStaffProtected({
    ...policy, id: "productPlanning.createWorkItem", description: "Create a backlog item with its planning reference and history.",
    transports: [{ method: "POST", path: "/api/product-planning/work-items" }],
    input: planningWorkSchema,
    version: "1", effects: ["Create work item and allocate planning reference","Append planning history"],
    choices: itemChoices,
    preview: async (actor, input, tx) => ({revision: await planningLinkRevision(actor, input, tx), summary: "Create planning item: " + input.title, details: { item: input }}),
    execute: async ({ organizationId, userId: actorUserId }, input, tx) => {
      await planningLinkRevision({organizationId}, input, tx);
      const reference = await allocateProductPlanningReference(organizationId, tx);
      const [item] = await tx
        .insert(productPlanningWorkItems)
        .values(toWorkItemInsert(input, organizationId, actorUserId, reference))
        .returning();
      await recordPlanningEvent({
        organizationId,
        workItemId: item.id,
        eventType: "created",
        message: `Created ${item.reference}`,
        actorUserId,
        executor: tx,
      });
      return item;
    },
  }));
  operations.register(defineStaffProtected({
    ...policy, id: "productPlanning.updateWorkItem", description: "Edit backlog item details, hierarchy, status and scoring.",
    transports: [{ method: "PATCH", path: "/api/product-planning/work-items/:id" }],
    input: z.object({ id: planningId, changes: planningWorkSchema.partial().strict() }).strict(),
    version: "1", effects: ["Update work item and recompute score when metrics change","Append planning history"],
    choices: itemChoices,
    preview: async (actor, {id, changes}, tx) => {
      const current = await previewItem(actor, {id}, "Edit work item", tx);
      const links = await planningLinkRevision(actor, changes, tx, id);
      return {...current, revision: planningRevision([current.revision, links]), details: {...current.details, changes}};
    },
    execute: async ({ organizationId, userId: actorUserId }, {id, changes: input}, tx) => {
      await planningLinkRevision({organizationId}, input, tx, id);
      const [existing] = await tx
        .select()
        .from(productPlanningWorkItems)
        .where(and(eq(productPlanningWorkItems.organizationId, organizationId), eq(productPlanningWorkItems.id, id)))
        .limit(1).for("update");
      if (!existing) throw new StaffOperationError(404, "Product Planning work item not found.");
      const updateValues = {
        ...input,
        tags: input.tags,
        updatedByUserId: actorUserId,
        updatedAt: new Date(),
      };
      if (shouldRecalculatePriorityScore(input)) {
        const score = calculateProductPlanningPriorityScore({
          businessValue: patchedValue(input, existing, "businessValue") as any,
          complexity: patchedValue(input, existing, "complexity") as any,
          userImpact: patchedValue(input, existing, "userImpact") as number | null,
          revenueImpact: patchedValue(input, existing, "revenueImpact") as number | null,
          operationalImpact: patchedValue(input, existing, "operationalImpact") as number | null,
          riskReduction: patchedValue(input, existing, "riskReduction") as number | null,
          confidence: patchedValue(input, existing, "confidence") as number | null,
        });
        Object.assign(updateValues, {
          priorityScore: score.priorityScore,
          priorityScoreExplanation: score.priorityScoreExplanation,
        });
      }
      Object.keys(updateValues).forEach((key) => {
        if ((updateValues as any)[key] === undefined) delete (updateValues as any)[key];
      });

      const [updated] = await tx
        .update(productPlanningWorkItems)
        .set(updateValues)
        .where(and(eq(productPlanningWorkItems.organizationId, organizationId), eq(productPlanningWorkItems.id, id)))
        .returning();

      await recordPlanningEvent({
        executor: tx,
        organizationId,
        workItemId: id,
        eventType: existing.planningStatus !== updated.planningStatus ? "status_changed" : "updated",
        message: existing.planningStatus !== updated.planningStatus
          ? `Status changed from ${existing.planningStatus} to ${updated.planningStatus}`
          : `Updated ${updated.reference}`,
        metadata: { previousStatus: existing.planningStatus, nextStatus: updated.planningStatus },
        actorUserId,
      });
      return updated;
    },
  }));
  operations.register(defineStaffProtected({
    ...policy, id: "productPlanning.reorderWorkItems", description: "Reorder a bounded selection on the planning board.",
    transports: [{ method: "POST", path: "/api/product-planning/work-items/reorder" }],
    input: reorderSchema.strict(),
    version: "1", effects: ["Update selected work item board positions, statuses or phases","Append planning history for each item"],
    choices: itemChoices,
    preview: async (actor, {items}, tx) => {
      const current = await reviewBoardItems(actor, items, tx);
      return {revision: planningRevision(current), summary: "Reorder " + items.length + " planning items", details: { current, changes: items }};
    },
    execute: async ({ organizationId, userId: actorUserId }, input, tx) => {
      await reviewBoardItems({organizationId}, input.items, tx);
      const rows = [];
      for (const item of input.items) {
        const updateValues: Record<string, unknown> = {
          updatedAt: new Date(),
          updatedByUserId: actorUserId,
        };
        if (Object.prototype.hasOwnProperty.call(item, "sortOrder")) updateValues.sortOrder = item.sortOrder ?? null;
        if (Object.prototype.hasOwnProperty.call(item, "roadmapOrder")) updateValues.roadmapOrder = item.roadmapOrder ?? null;
        if (Object.prototype.hasOwnProperty.call(item, "planningStatus")) updateValues.planningStatus = item.planningStatus;
        if (Object.prototype.hasOwnProperty.call(item, "phase")) updateValues.phase = item.phase ?? null;

        const [row] = await tx
          .update(productPlanningWorkItems)
          .set(updateValues)
          .where(and(eq(productPlanningWorkItems.organizationId, organizationId), eq(productPlanningWorkItems.id, item.id)))
          .returning();
        if (row) {
          rows.push(row);
          await recordPlanningEvent({
            organizationId,
            workItemId: row.id,
            eventType: "reordered",
            message: `Reordered ${row.reference}`,
            metadata: {
              sortOrder: row.sortOrder,
              roadmapOrder: row.roadmapOrder,
              planningStatus: row.planningStatus,
              phase: row.phase,
            },
            actorUserId,
            executor: tx,
          });
        }
      }
      return rows;
    },
  }));
  operations.register(defineStaffRead({
    ...policy, id: "productPlanning.previewCsvImport", description: "Preview mapped planning CSV rows and duplicate warnings without importing.",
    transports: [{ method: "POST", path: "/api/product-planning/import/csv/preview" }],
    input: planningCsvInput,
    read: async ({ organizationId, userId: actorUserId }, {csv}) => {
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

      return {...preview, duplicateWarnings};
    },
  }));

  operations.register(defineStaffProtected({
    ...policy, id: "productPlanning.addDependency", description: "Link planning items after checking the dependency graph.",
    transports: [{method: "POST", path: "/api/product-planning/work-items/:id/dependencies"}],
    input: createDependencySchema.extend({id: planningId}).strict(), version: "1",
    choices: itemChoices, effects: ["Insert dependency","Append planning history"],
    preview: async (actor, input, tx) => {
      const edges = await planDependency(actor.organizationId, input, tx);
      return {revision: planningRevision(edges), summary: "Add " + input.dependencyType + " planning dependency", details: {relationship: input, items: edges.items}};
    },
    execute: async (actor, input, tx) => {
      const {organizationId, userId: actorUserId} = actor;
      const {id} = input;
      await planDependency(organizationId, input, tx);
      const [dependency] = await tx
        .insert(productPlanningDependencies)
        .values({
          organizationId,
          workItemId: id,
          dependsOnWorkItemId: input.dependsOnWorkItemId,
          dependencyType: input.dependencyType,
          createdByUserId: actorUserId,
        })
        .returning();

      await recordPlanningEvent({
        executor: tx,
        organizationId,
        workItemId: id,
        eventType: "dependency_added",
        message: `Added ${input.dependencyType} dependency`,
        metadata: { dependsOnWorkItemId: input.dependsOnWorkItemId, dependencyType: input.dependencyType },
        actorUserId,
      });
      return dependency;
    },
  }));
  operations.register(defineStaffProtected({
    ...policy, id: "productPlanning.removeDependency", description: "Remove one existing dependency from its planning item.",
    transports: [{method: "DELETE", path: "/api/product-planning/work-items/:id/dependencies/:dependencyId"}],
    input: z.object({id: planningId, dependencyId: planningId}).strict(), version: "1",
    choices: itemChoices, effects: ["Delete reviewed dependency only","Append planning history"],
    preview: async (actor, input, tx) => {
      const q = (tx ?? db).select().from(productPlanningDependencies).where(and(eq(productPlanningDependencies.organizationId, actor.organizationId), eq(productPlanningDependencies.workItemId, input.id), eq(productPlanningDependencies.id, input.dependencyId)));
      const [edge] = await (tx ? q.for("update") : q);
      if (!edge) throw new StaffOperationError(404, "Product Planning dependency not found.");
      return {revision: planningRevision(edge), summary: "Remove " + edge.dependencyType + " planning dependency", details: {workItemId: edge.workItemId, dependsOn: edge.dependsOnWorkItemId, dependencyId: edge.id}};
    },
    execute: async (actor, input, tx) => {
      const {organizationId, userId: actorUserId} = actor;
      const {id, dependencyId} = input;
      const [deleted] = await tx
        .delete(productPlanningDependencies)
        .where(and(
          eq(productPlanningDependencies.organizationId, organizationId),
          eq(productPlanningDependencies.workItemId, id),
          eq(productPlanningDependencies.id, dependencyId),
        ))
        .returning();

      if (!deleted) throw new StaffOperationError(404, "Product Planning dependency not found.");

      await recordPlanningEvent({
        executor: tx,
        organizationId,
        workItemId: id,
        eventType: "dependency_removed",
        message: "Removed dependency",
        metadata: { dependsOnWorkItemId: deleted.dependsOnWorkItemId, dependencyType: deleted.dependencyType },
        actorUserId,
      });
      return deleted;
    },
  }));
  operations.register(defineStaffProtected({
    ...policy, id: "productPlanning.rejectSuggestion", description: "Reject a pending planning suggestion without changing the work item.",
    transports: [{method: "POST", path: "/api/product-planning/ai-suggestions/:suggestionId/reject"}, {method: "POST", path: "/api/product-planning/work-items/:id/ai-suggestions/:suggestionId/reject"}],
    input: z.object({id: planningId.optional(), suggestionId: planningId}).strict(), version: "1",
    choices: pendingSuggestionChoices, effects: ["Mark pending suggestion rejected","Append planning history"],
    preview: async (actor, input, tx) => {
      const {suggestion, patch, itemRevision} = await reviewSuggestion(actor, input, false, tx);
      return {revision: planningRevision([suggestion, itemRevision]), summary: "Reject " + suggestion.suggestionType + " planning suggestion", details: {suggestionId: suggestion.id, workItemId: suggestion.workItemId, proposedValue: suggestion.suggestedValue, appliedPatch: patch}};
    },
    execute: async (actor, input, tx) => {
      const {organizationId, userId: actorUserId} = actor;
      const {suggestionId, id: requestedWorkItemId} = input;
      const conditions = [
        eq(productPlanningAiSuggestions.organizationId, organizationId),
        eq(productPlanningAiSuggestions.id, suggestionId),
        eq(productPlanningAiSuggestions.status, "pending"),
      ];
      if (requestedWorkItemId) conditions.push(eq(productPlanningAiSuggestions.workItemId, requestedWorkItemId));
      const [suggestion] = await tx
        .update(productPlanningAiSuggestions)
        .set({ status: "rejected", reviewedAt: new Date(), reviewedByUserId: actorUserId, updatedAt: new Date() })
        .where(and(...conditions))
        .returning();
      if (!suggestion) throw new StaffOperationError(404, "Pending AI suggestion not found.");
      if (suggestion.workItemId) {
        await recordPlanningEvent({
          executor: tx,
          organizationId,
          workItemId: suggestion.workItemId,
          eventType: "ai_suggestion_rejected",
          message: `Rejected AI suggestion: ${suggestion.suggestionType.replace(/_/g, " ")}`,
          metadata: { suggestionId },
          actorUserId,
        });
      }
      return suggestion;
    },
  }));
  operations.register(defineStaffProtected({
    ...policy, id: "productPlanning.acceptSuggestion", description: "Accept a pending planning suggestion and apply its supported item changes.",
    transports: [{method: "POST", path: "/api/product-planning/ai-suggestions/:suggestionId/accept"}, {method: "POST", path: "/api/product-planning/work-items/:id/ai-suggestions/:suggestionId/accept"}],
    input: z.object({id: planningId.optional(), suggestionId: planningId}).strict(), version: "1",
    choices: pendingSuggestionChoices, effects: ["Mark pending suggestion accepted","Apply supported field changes and recalculate score when applicable","Append planning history"],
    preview: async (actor, input, tx) => {
      const {suggestion, patch, itemRevision} = await reviewSuggestion(actor, input, true, tx);
      return {revision: planningRevision([suggestion, itemRevision]), summary: "Accept " + suggestion.suggestionType + " planning suggestion", details: {suggestionId: suggestion.id, workItemId: suggestion.workItemId, proposedValue: suggestion.suggestedValue, appliedPatch: patch}};
    },
    execute: async (actor, input, tx) => {
      const {organizationId, userId: actorUserId} = actor;
      const {suggestion, patch} = await reviewSuggestion(actor, input, true, tx);
      const workItemId = suggestion.workItemId;
      const {suggestionId} = input;
      let updatedItem = null;
      if (patch) {
        const [currentItem] = await tx
          .select()
          .from(productPlanningWorkItems)
          .where(and(eq(productPlanningWorkItems.organizationId, organizationId), eq(productPlanningWorkItems.id, workItemId!)))
          .limit(1);
        if (!currentItem) throw new Error("Product Planning work item not found.");
        const updateValues: Record<string, unknown> = {
          ...patch,
          updatedByUserId: actorUserId,
          updatedAt: new Date(),
        };
        if (shouldRecalculatePriorityScore(updateValues)) {
          const scoreInput = {
            ...currentItem,
            ...updateValues,
            businessValue: patchedValue(updateValues, currentItem, "businessValue"),
            complexity: patchedValue(updateValues, currentItem, "complexity"),
            userImpact: patchedValue(updateValues, currentItem, "userImpact"),
            revenueImpact: patchedValue(updateValues, currentItem, "revenueImpact"),
            operationalImpact: patchedValue(updateValues, currentItem, "operationalImpact"),
            riskReduction: patchedValue(updateValues, currentItem, "riskReduction"),
            confidence: patchedValue(updateValues, currentItem, "confidence"),
          };
          const score = calculateProductPlanningPriorityScore(scoreInput);
          updateValues.priorityScore = score.priorityScore;
          updateValues.priorityScoreExplanation = score.priorityScoreExplanation;
        }
        const [row] = await tx
          .update(productPlanningWorkItems)
          .set(updateValues)
          .where(and(eq(productPlanningWorkItems.organizationId, organizationId), eq(productPlanningWorkItems.id, workItemId!)))
          .returning();
        updatedItem = row ?? null;
      }

      const [updatedSuggestion] = await tx
        .update(productPlanningAiSuggestions)
        .set({ status: "accepted", reviewedAt: new Date(), reviewedByUserId: actorUserId, updatedAt: new Date() })
        .where(and(eq(productPlanningAiSuggestions.organizationId, organizationId), eq(productPlanningAiSuggestions.id, suggestionId)))
        .returning();

      if (workItemId) {
        await recordPlanningEvent({
          organizationId,
          workItemId,
          eventType: "ai_suggestion_accepted",
          message: `Accepted AI suggestion: ${suggestion.suggestionType.replace(/_/g, " ")}`,
          metadata: { suggestionId, appliedPatch: patch ?? null },
          actorUserId,
          executor: tx,
        });
      }

      return { suggestion: updatedSuggestion, workItem: updatedItem };
    },
  }));

  operations.register(defineStaffProtected({
    ...policy, id: "productPlanning.suggestDuplicates", description: "Find similar planning items and save the duplicate candidates for review.",
    transports: [{method: "POST", path: "/api/product-planning/work-items/:id/find-duplicates"}, {method: "POST", path: "/api/product-planning/work-items/:id/find-similar"}],
    input: z.object({id: planningId}).strict(), version: "1",
    choices: itemChoices, effects: ["Save pending suggestions","Append planning history"],
    preview: async (actor, input, tx) => {
      const {drafts} = await duplicateDrafts(actor.organizationId, input, tx);
      return {revision: planningRevision(drafts), summary: "Save " + drafts.length + " pending planning suggestions", details: {suggestions: drafts}};
    },
    execute: async (actor, input, tx) => {
      const {organizationId, userId: actorUserId} = actor;
      const {id} = input;
      const {drafts, similar, item} = await duplicateDrafts(organizationId, input, tx);
      const suggestions = await persistAiSuggestions(organizationId, drafts, tx);
      await recordPlanningEvent({
          executor: tx,
        organizationId,
        workItemId: id,
        eventType: "ai_duplicate_reviewed",
        message: `AI reviewed possible duplicates for ${item.reference}`,
        metadata: { count: similar.length },
        actorUserId,
      });
      return {possibleDuplicates: similar, suggestions};
    },
  }));
  operations.register(defineStaffProtected({
    ...policy, id: "productPlanning.suggestPlacement", description: "Generate rule-based roadmap suggestions for one planning item.",
    transports: [{method: "POST", path: "/api/product-planning/work-items/:id/suggest-roadmap-placement"}],
    input: z.object({id: planningId}).strict(), version: "1",
    choices: itemChoices, effects: ["Save pending suggestions","Append planning history"],
    preview: async (actor, input, tx) => {
      const {drafts} = await placementDrafts(actor.organizationId, input, tx);
      return {revision: planningRevision(drafts), summary: "Save " + drafts.length + " pending planning suggestions", details: {suggestions: drafts}};
    },
    execute: async (actor, input, tx) => {
      const {organizationId, userId: actorUserId} = actor;
      const {id} = input;
      const {drafts, item} = await placementDrafts(organizationId, input, tx);
      const suggestions = await persistAiSuggestions(organizationId, drafts, tx);
      await recordPlanningEvent({
          executor: tx,
        organizationId,
        workItemId: id,
        eventType: "ai_roadmap_recommendation_generated",
        message: `AI suggested roadmap placement for ${item!.reference}`,
        metadata: { suggestionIds: suggestions.map((suggestion) => suggestion.id) },
        actorUserId,
      });
      return suggestions;
    },
  }));
  operations.register(defineStaffProtected({
    ...policy, id: "productPlanning.suggestGrouping", description: "Generate rule-based roadmap groupings for the active planning backlog.",
    transports: [{method: "POST", path: "/api/product-planning/roadmap/suggest-grouping"}],
    input: z.object({}).strict(), version: "1",
    choices: itemChoices, effects: ["Save pending suggestions","Append planning history"],
    preview: async (actor, input, tx) => {
      const {drafts} = await placementDrafts(actor.organizationId, input, tx);
      return {revision: planningRevision(drafts), summary: "Save " + drafts.length + " pending planning suggestions", details: {suggestions: drafts}};
    },
    execute: async (actor, input, tx) => {
      const {organizationId, userId: actorUserId} = actor;
      const {drafts} = await placementDrafts(organizationId, {}, tx);
      const suggestions = await persistAiSuggestions(organizationId, drafts, tx);
      for (const suggestion of suggestions) {
        if (!suggestion.workItemId) continue;
        await recordPlanningEvent({
          executor: tx,
          organizationId,
          workItemId: suggestion.workItemId,
          eventType: "ai_roadmap_recommendation_generated",
          message: "AI suggested roadmap grouping",
          metadata: { suggestionId: suggestion.id, suggestedValue: suggestion.suggestedValue },
          actorUserId,
        });
      }
      return suggestions;
    },
  }));
  operations.register(defineStaffProtected({
    ...policy, id: "productPlanning.createSuggestion", description: "Save a manually supplied pending suggestion for one planning item.",
    transports: [{method: "POST", path: "/api/product-planning/work-items/:id/ai-suggestions"}],
    input: createAiSuggestionSchema.omit({workItemId: true}).extend({id: planningId, currentValue: suggestionValue.optional(), suggestedValue: suggestionValue.optional()}).strict(), version: "1",
    choices: itemChoices, effects: ["Save pending suggestions","Append planning history"],
    preview: async (actor, input, tx) => previewItem(actor, input, "Create pending suggestion", tx),
    execute: async (actor, input, tx) => {
      const {organizationId, userId: actorUserId} = actor;
      const {id} = input;
      const item = await getWorkItemForOrg(organizationId, id, tx);
      if (!item) throw new StaffOperationError(404, "Product Planning work item not found.");
      const [suggestion] = await persistAiSuggestions(organizationId, [{
        workItemId: id,
        suggestionType: input.suggestionType,
        currentValue: input.currentValue ?? null,
        suggestedValue: input.suggestedValue ?? null,
        confidence: input.confidence ?? 50,
        reasoning: input.reasoning ?? "Manual AI suggestion created for review.",
      }], tx);
      await recordPlanningEvent({
        executor: tx,
        organizationId,
        workItemId: id,
        eventType: "ai_suggestion_created",
        message: `AI suggestion created for ${item.reference}`,
        metadata: { suggestionId: suggestion.id, suggestionType: suggestion.suggestionType },
        actorUserId,
      });
      return suggestion;
    },
  }));

  operations.register(defineStaffProtected({
    ...policy, id: "productPlanning.createFromBugSummary", description: "Create a backlog bug from reviewed summary text.",
    transports: [{ method: "POST", path: "/api/bug-reports/:id/create-product-planning-from-summary" }],
    input: createFromBugSummarySchema.extend({id: planningId, module: z.string().max(10000).nullable().optional()}).strict(), version: "1",
    choices: bugChoices, effects: ["Allocate planning reference and create bug work item","Append source linkage to planning history"],
    preview: async (actor, input, tx) => {
      const report = await reviewBug(actor.organizationId, input.id, tx);
      return {revision: planningRevision(report), summary: "Create planning bug from " + report.referenceNumber, details: {sourceReference: report.referenceNumber, title: input.title, description: input.description, priority: input.priority, sourcePage: report.url, requestedBy: report.createdByEmail}};
    },
    execute: async (actor, input, tx) => {
      const {organizationId, userId: actorUserId} = actor;
      const bugReport = await reviewBug(organizationId, input.id, tx);
      const reference = await allocateProductPlanningReference(organizationId, tx);
      const [item] = await tx
        .insert(productPlanningWorkItems)
        .values({
          organizationId,
          reference,
          title: input.title,
          description: input.description,
          workItemType: "bug",
          planningStatus: "backlog",
          priority: input.priority,
          module: input.module ?? null,
          sourceType: "bug_report",
          sourceBugReportId: bugReport.id,
          sourceReference: bugReport.referenceNumber,
          requestedBy: bugReport.createdByEmail,
          notes: bugReport.url ? `Source page: ${bugReport.url}` : null,
          createdByUserId: actorUserId,
          updatedByUserId: actorUserId,
        })
        .returning();
      await recordPlanningEvent({
        organizationId,
        workItemId: item.id,
        eventType: "ai_summary_generated",
        message: `Created ${item.reference} from reviewed AI bug summary`,
        metadata: { bugReportId: bugReport.id, sourceReference: bugReport.referenceNumber },
        actorUserId,
        executor: tx,
      });
      await recordPlanningEvent({
        organizationId,
        workItemId: item.id,
        eventType: "pushed_from_bug_report",
        message: `Pushed from bug report ${bugReport.referenceNumber}`,
        metadata: { bugReportId: bugReport.id },
        actorUserId,
        executor: tx,
      });
      return item;
    },
  }));
  operations.register(defineStaffProtected({
    ...policy, id: "productPlanning.pushBug", description: "Create a backlog bug from its source report.",
    transports: [{ method: "POST", path: "/api/bug-reports/:id/push-to-product-planning" }],
    input: z.object({id: planningId}).strict(), version: "1",
    choices: bugChoices, effects: ["Allocate planning reference and create bug work item","Append source linkage to planning history"],
    preview: async (actor, input, tx) => {
      const report = await reviewBug(actor.organizationId, input.id, tx);
      return {revision: planningRevision(report), summary: "Create planning bug from " + report.referenceNumber, details: {sourceReference: report.referenceNumber, title: report.title, description: report.description, priority: priorityFromBugSeverity(report.severity), sourcePage: report.url, requestedBy: report.createdByEmail}};
    },
    execute: async (actor, input, tx) => {
      const {organizationId, userId: actorUserId} = actor;
      const bugReport = await reviewBug(organizationId, input.id, tx);
      const reference = await allocateProductPlanningReference(organizationId, tx);
      const [item] = await tx
        .insert(productPlanningWorkItems)
        .values({
          organizationId,
          reference,
          title: bugReport.title,
          description: bugReport.description,
          workItemType: "bug",
          planningStatus: "backlog",
          priority: priorityFromBugSeverity(bugReport.severity),
          sourceType: "bug_report",
          sourceBugReportId: bugReport.id,
          sourceReference: bugReport.referenceNumber,
          requestedBy: bugReport.createdByEmail,
          notes: bugReport.url ? `Source page: ${bugReport.url}` : null,
          createdByUserId: actorUserId,
          updatedByUserId: actorUserId,
        })
        .returning();
      await recordPlanningEvent({
        organizationId,
        workItemId: item.id,
        eventType: "pushed_from_bug_report",
        message: `Pushed from bug report ${bugReport.referenceNumber}`,
        metadata: {
          bugReportId: bugReport.id,
          bugReportReference: bugReport.referenceNumber,
          severity: bugReport.severity,
          status: bugReport.status,
        },
        actorUserId,
        executor: tx,
      });
      return item;
    },
  }));
  operations.register(defineStaffProtected({
    ...policy, id: "productPlanning.pushBugs", description: "Push a bounded selection of eligible bug reports into planning.",
    transports: [{ method: "POST", path: "/api/bug-reports/push-to-product-planning/bulk" }],
    input: planningBulkBugSchema, version: "1",
    choices: bugChoices, effects: ["Create eligible backlog bugs and allocate references","Append history per bug and bulk audit"],
    preview: async (actor, input, tx) => {
      const reports = await bulkBugSelection(actor.organizationId, input, tx);
      return {revision: planningRevision(reports), summary: "Create " + reports.length + " backlog bug(s)", details: {reports: reports.map(r => ({id: r.id, reference: r.referenceNumber, title: r.title, priority: priorityFromBugSeverity(r.severity)}))}};
    },
    execute: async (actor, input, tx) => {
      const {organizationId, userId: actorUserId} = actor;
      const bugRows = await bulkBugSelection(organizationId, input, tx);
      if (!bugRows.length) return {created: [], skippedCount: 0, matchedCount: 0};
      const items = [];
      for (const bugReport of bugRows) {
        const reference = await allocateProductPlanningReference(organizationId, tx);
        const [item] = await tx
          .insert(productPlanningWorkItems)
          .values({
            organizationId,
            reference,
            title: bugReport.title,
            description: bugReport.description,
            workItemType: "bug",
            planningStatus: "backlog",
            priority: priorityFromBugSeverity(bugReport.severity),
            sourceType: "bug_report",
            sourceBugReportId: bugReport.id,
            sourceReference: bugReport.referenceNumber,
            requestedBy: bugReport.createdByEmail,
            notes: bugReport.url ? `Source page: ${bugReport.url}` : null,
            createdByUserId: actorUserId,
            updatedByUserId: actorUserId,
          })
          .returning();
        await recordPlanningEvent({
          organizationId,
          workItemId: item.id,
          eventType: "pushed_from_bug_report",
          message: `Bulk pushed from bug report ${bugReport.referenceNumber}`,
          metadata: {
            bugReportId: bugReport.id,
            bugReportReference: bugReport.referenceNumber,
            severity: bugReport.severity,
            status: bugReport.status,
            bulkMode: input.mode,
          },
          actorUserId,
          executor: tx,
        });
        items.push(item);
      }
      const created = items;
      await recordProductPlanningAudit({
        executor: tx,
        organizationId,
        actorUserId,
        actionType: "bug_reports_bulk_pushed_to_product_planning",
        entityType: "product_planning_work_item",
        description: `Bulk pushed ${created.length} bug reports to Product Planning.`,
        newValues: { mode: input.mode, createdCount: created.length, references: created.map((item) => item.reference) },
      });

      return {created, skippedCount: 0, matchedCount: bugRows.length};
    },
  }));
  operations.register(defineStaffProtected({
    ...policy, id: "productPlanning.createEpicDraft", description: "Create an epic draft and reparent its selected non-epic children.",
    transports: [{ method: "POST", path: "/api/product-planning/ai/epic-drafts" }],
    input: epicSchema, version: "1",
    choices: itemChoices, effects: ["Allocate reference and create epic","Reparent selected non-epic items","Append planning and audit history"],
    preview: async (actor, input, tx) => {
      const children = (await epicChildren(actor.organizationId, input, tx)).filter(item => item.workItemType !== "epic");
      return {revision: planningRevision(children), summary: "Create epic " + input.name + " and link " + children.length + " children", details: {epic: input, children: children.map(c => ({id: c.id, reference: c.reference, previousParent: c.parentId}))}};
    },
    execute: async (actor, input, tx) => {
      const {organizationId, userId: actorUserId} = actor;
      const relatedItems = await epicChildren(organizationId, input, tx);
      const reference = await allocateProductPlanningReference(organizationId, tx);
      const [epic] = await tx
        .insert(productPlanningWorkItems)
        .values({
          organizationId,
          reference,
          title: input.name,
          description: input.description ?? null,
          workItemType: "epic",
          planningStatus: "backlog",
          priority: priorityFromBusinessValue(input.businessValue),
          businessValue: input.businessValue ?? null,
          phase: input.recommendedPhase ?? null,
          sourceType: "manual",
          notes: [
            input.reasoning ? `AI reasoning:\n${input.reasoning}` : "",
            input.confidence != null ? `AI confidence: ${input.confidence}%` : "",
          ].filter(Boolean).join("\n\n") || null,
          createdByUserId: actorUserId,
          updatedByUserId: actorUserId,
        })
        .returning();

      const childrenToLink = relatedItems.filter((item) => item.id !== epic.id && item.workItemType !== "epic");
      if (childrenToLink.length > 0) {
        await tx
          .update(productPlanningWorkItems)
          .set({ parentId: epic.id, updatedByUserId: actorUserId, updatedAt: new Date() })
          .where(and(
            eq(productPlanningWorkItems.organizationId, organizationId),
            inArray(productPlanningWorkItems.id, childrenToLink.map((item) => item.id)),
          ));
      }

      await recordPlanningEvent({
        organizationId,
        workItemId: epic.id,
        eventType: "created",
        message: `Created epic draft ${epic.reference} from AI suggestion`,
        metadata: {
          confidence: input.confidence ?? null,
          relatedItemReferences: childrenToLink.map((item) => item.reference),
        },
        actorUserId,
        executor: tx,
      });

      for (const child of childrenToLink) {
        await recordPlanningEvent({
          organizationId,
          workItemId: child.id,
          eventType: "updated",
          message: `Linked to epic ${epic.reference}`,
          metadata: { parentId: epic.id, parentReference: epic.reference },
          actorUserId,
          executor: tx,
        });
      }

      const created = {epic, linkedChildren: childrenToLink};
      await recordProductPlanningAudit({
        executor: tx,
        organizationId,
        actorUserId,
        actionType: "ai_epic_draft_created",
        entityType: "product_planning_work_item",
        entityId: created.epic.id,
        entityName: created.epic.reference,
        description: `Created Product Planning epic draft ${created.epic.reference}.`,
        newValues: {
          relatedItemCount: created.linkedChildren.length,
          relatedItemReferences: created.linkedChildren.map((item) => item.reference),
        },
      });

      return created;
    },
  }));

  operations.register(defineStaffProtected({
    ...policy, id: "productPlanning.commitCsvImport", description: "Import validated CSV rows and record imported and skipped rows.",
    transports: [{method: "POST", path: "/api/product-planning/import/csv/commit"}],
    input: planningCsvInput.extend({allowDuplicates: z.boolean().default(false)}).strict(), version: "1",
    effects: ["Create import batch", "Allocate references and create validated planning items", "Append per-item import history and finalize batch counts"],
    preview: async ({organizationId}, input, tx) => {
      const preview = parseProductPlanningCsv(input.csv);
      const seen = new Set<string>();
      const rows = [];
      for (const row of preview.validRows) {
        const key = JSON.stringify([row.title.toLowerCase(), row.module?.toLowerCase() ?? null]);
        const existing = input.allowDuplicates ? null : await findDuplicateByTitleModule(organizationId, row.title, row.module, tx);
        const skip = !input.allowDuplicates && (Boolean(existing) || seen.has(key));
        rows.push({row: row.rowNumber, title: row.title, skip, existingReference: existing?.reference ?? null});
        seen.add(key);
      }
      const count = rows.filter(r => !r.skip).length;
      return {revision: planningRevision(rows), summary: "Import " + count + " planning items", details: {filename: input.filename ?? null, rows, invalid: preview.invalidRows.map(r => ({row: r.rowNumber, errors: r.errors}))}};
    },
    execute: async ({organizationId, userId: actorUserId}, input, tx) => {
      const preview = parseProductPlanningCsv(input.csv);
      const [createdBatch] = await tx
        .insert(productPlanningImportBatches)
        .values({
          organizationId,
          filename: input.filename ?? null,
          rowCount: preview.counts.parsed,
          status: "pending",
          createdByUserId: actorUserId,
        })
        .returning();

      let importedCount = 0;
      let skippedCount = preview.invalidRows.length;
      const importedItems = [];
      const skippedRows = preview.invalidRows.map((row) => ({
        rowNumber: row.rowNumber,
        title: row.title || null,
        reason: row.errors.join("; "),
      }));

      for (const row of preview.validRows) {
        if (!input.allowDuplicates) {
          const duplicate = await findDuplicateByTitleModule(organizationId, row.title, row.module, tx);
          if (duplicate) {
            skippedCount++;
            skippedRows.push({
              rowNumber: row.rowNumber,
              title: row.title,
              reason: `Duplicate of ${duplicate.reference}`,
            });
            continue;
          }
        }

        const reference = await allocateProductPlanningReference(organizationId, tx);
        const [item] = await tx
          .insert(productPlanningWorkItems)
          .values(workItemValuesFromCsvRow(row, organizationId, actorUserId, reference, createdBatch.id))
          .returning();
        importedCount++;
        importedItems.push(item);
        await recordPlanningEvent({
          organizationId,
          workItemId: item.id,
          eventType: "imported_from_csv",
          message: `Imported ${item.reference} from CSV`,
          metadata: { rowNumber: row.rowNumber, sourceReference: row.sourceReference, warnings: row.warnings },
          actorUserId,
          executor: tx,
        });
      }

      const status = preview.invalidRows.length > 0 || skippedRows.length > 0 ? "completed_with_errors" : "completed";
      const [updatedBatch] = await tx
        .update(productPlanningImportBatches)
        .set({
          importedCount,
          skippedCount,
          errorCount: preview.invalidRows.length,
          status,
        })
        .where(eq(productPlanningImportBatches.id, createdBatch.id))
        .returning();

      return { batch: updatedBatch, importedItems, skippedRows };
    },
  }));
}
