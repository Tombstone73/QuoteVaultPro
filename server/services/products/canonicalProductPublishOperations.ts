import { createHash } from "node:crypto";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Finding } from "@shared/pbv2/findings";
import { sanitizePbv2PricingMatrix } from "@shared/pbv2/pricingMatrixSanitizer";
import { DEFAULT_VALIDATE_OPTS, validateTreeForPublish } from "@shared/pbv2/validator";
import { validateTreeHasBasePrice } from "@shared/pbv2/validator/validateBasePrice";
import { auditLogs, materials, pbv2TreeVersions, pricingFormulas, products } from "@shared/schema";
import { normalizePbv2TreeLayout } from "@shared/pbv2/editorOptionGrouping";
import type { db as ProductDatabase } from "../../db";
import { collectPbv2MaterialValidationIds, validatePbv2MaterialReferences } from "../pbv2MaterialValidation";

type ProductRecord = Pick<typeof products.$inferSelect, "id" | "organizationId" | "name" | "isActive" | "primaryMaterialId" | "pbv2ActiveTreeVersionId" | "updatedAt" | "pricingEngine" | "pricingFormulaId"> & {exactStamp?:string};
type TreeRecord = Pick<typeof pbv2TreeVersions.$inferSelect, "id" | "organizationId" | "productId" | "status" | "schemaVersion" | "treeJson" | "publishedAt" | "updatedAt"> & {exactStamp?:string};
export type CanonicalProductPublishTarget = { product: ProductRecord; tree: TreeRecord; materials: Array<{ id: string; name: string; sku: string | null; weightOzPerBasis: string | null; isActive?: boolean }>; pricingFormula?: { id: string; isActive: boolean } | null };
type PublishRepository = {
  get(input: { organizationId: string; productId?: string; treeVersionId?: string }): Promise<CanonicalProductPublishTarget | null>;
  publish(input: { organizationId: string; actorUserId: string; product: ProductRecord; tree: TreeRecord; treeJson: Record<string, unknown>; reference: string; activateProduct: boolean }): Promise<{ product: typeof products.$inferSelect; tree: typeof pbv2TreeVersions.$inferSelect } | null>;
};

class PublishStoreStaleError extends Error {}

function stable(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stable(record[key])}`).join(",")}}`;
}
function fingerprint(value: unknown): string { return createHash("sha256").update(stable(value)).digest("hex"); }
function iso(value: Date | string): string { return new Date(value).toISOString(); }
function mergeFindings(...groups: readonly Finding[][]): Finding[] { return groups.flat(); }

export async function loadProductPublishReferences(
  database: Pick<typeof ProductDatabase, "select">,
  product: Pick<ProductRecord, "organizationId" | "primaryMaterialId" | "pricingFormulaId">,
  treeJson: unknown,
): Promise<Pick<CanonicalProductPublishTarget, "materials" | "pricingFormula">> {
  const materialIds = collectPbv2MaterialValidationIds({ treeJson, productPrimaryMaterialId: product.primaryMaterialId });
  const [materialRows, [pricingFormula]] = await Promise.all([
    materialIds.length
      ? database.select({ id: materials.id, name: materials.name, sku: materials.sku, weightOzPerBasis: materials.weightOzPerBasis, isActive: materials.isActive })
          .from(materials).where(and(eq(materials.organizationId, product.organizationId), inArray(materials.id, materialIds)))
      : [],
    product.pricingFormulaId
      ? database.select({ id: pricingFormulas.id, isActive: pricingFormulas.isActive }).from(pricingFormulas)
          .where(and(eq(pricingFormulas.organizationId, product.organizationId), eq(pricingFormulas.id, product.pricingFormulaId))).limit(1)
      : [],
  ]);
  return { materials: materialRows, pricingFormula: pricingFormula ?? null };
}

type PublishTransaction = Parameters<Parameters<typeof ProductDatabase.transaction>[0]>[0];
function publishRepository(transaction?: PublishTransaction): PublishRepository { return {
  async get(input) {
    const db = transaction ?? (await import("../../db")).db;
    const [tree] = input.treeVersionId
      ? await db.select({ id: pbv2TreeVersions.id, organizationId: pbv2TreeVersions.organizationId, productId: pbv2TreeVersions.productId, status: pbv2TreeVersions.status, schemaVersion: pbv2TreeVersions.schemaVersion, treeJson: pbv2TreeVersions.treeJson, publishedAt: pbv2TreeVersions.publishedAt, updatedAt: pbv2TreeVersions.updatedAt }).from(pbv2TreeVersions).where(and(eq(pbv2TreeVersions.organizationId, input.organizationId), eq(pbv2TreeVersions.id, input.treeVersionId))).limit(1)
      : input.productId
        ? await db.select({ id: pbv2TreeVersions.id, organizationId: pbv2TreeVersions.organizationId, productId: pbv2TreeVersions.productId, status: pbv2TreeVersions.status, schemaVersion: pbv2TreeVersions.schemaVersion, treeJson: pbv2TreeVersions.treeJson, publishedAt: pbv2TreeVersions.publishedAt, updatedAt: pbv2TreeVersions.updatedAt }).from(pbv2TreeVersions).where(and(eq(pbv2TreeVersions.organizationId, input.organizationId), eq(pbv2TreeVersions.productId, input.productId), eq(pbv2TreeVersions.status, "DRAFT"))).orderBy(desc(pbv2TreeVersions.updatedAt)).limit(1)
        : [];
    if (!tree) return null;
    const [product] = await db.select({ id: products.id, organizationId: products.organizationId, name: products.name, isActive: products.isActive, primaryMaterialId: products.primaryMaterialId, pbv2ActiveTreeVersionId: products.pbv2ActiveTreeVersionId, updatedAt: products.updatedAt, pricingEngine: products.pricingEngine, pricingFormulaId: products.pricingFormulaId }).from(products).where(and(eq(products.organizationId, input.organizationId), eq(products.id, tree.productId))).limit(1);
    if (!product || (input.productId && product.id !== input.productId)) return null;
    // DB defaults carry microseconds; comparing the JS Date loses precision on a newly created draft.
    const [stamps]=await db.select({product:sql<string>`${products.updatedAt}::text`,tree:sql<string>`${pbv2TreeVersions.updatedAt}::text`}).from(products).innerJoin(pbv2TreeVersions,eq(pbv2TreeVersions.productId,products.id)).where(and(eq(products.id,product.id),eq(pbv2TreeVersions.id,tree.id),eq(products.organizationId,input.organizationId))).limit(1);
    return { product:{...product,exactStamp:stamps.product},tree:{...tree,exactStamp:stamps.tree}, ...await loadProductPublishReferences(db, product, tree.treeJson) };
  },
  async publish(input) {
    const apply = async (tx: PublishTransaction) => {
      const now = new Date();
      if (input.product.pbv2ActiveTreeVersionId && input.product.pbv2ActiveTreeVersionId !== input.tree.id) {
        await tx.update(pbv2TreeVersions).set({ status: "DEPRECATED", updatedAt: now, updatedByUserId: input.actorUserId }).where(and(eq(pbv2TreeVersions.organizationId, input.organizationId), eq(pbv2TreeVersions.id, input.product.pbv2ActiveTreeVersionId), eq(pbv2TreeVersions.status, "ACTIVE")));
      }
      const nextTreeJson: Record<string,unknown> = normalizePbv2TreeLayout({ ...input.treeJson, schemaVersion: 2, status: "ACTIVE" });
      const meta=nextTreeJson.meta as Record<string,unknown>|undefined;
      const manualFormula=meta?.applyManualFormulaOnPublish===true && typeof meta.pricingFormula==='string' ? meta.pricingFormula : undefined;
      if (manualFormula !== undefined && meta) {
        const {applyManualFormulaOnPublish: _staged, ...publishedMeta}=meta;
        nextTreeJson.meta=publishedMeta;
      }
      const [tree] = await tx.update(pbv2TreeVersions).set({ status: "ACTIVE", publishedAt: now, updatedAt: now, updatedByUserId: input.actorUserId, treeJson: nextTreeJson }).where(and(eq(pbv2TreeVersions.organizationId, input.organizationId), eq(pbv2TreeVersions.id, input.tree.id), eq(pbv2TreeVersions.productId, input.product.id), eq(pbv2TreeVersions.status, "DRAFT"), sql`${pbv2TreeVersions.updatedAt} = ${input.tree.exactStamp}`)).returning();
      if (!tree) throw new PublishStoreStaleError();
      const pointerCondition = input.product.pbv2ActiveTreeVersionId ? eq(products.pbv2ActiveTreeVersionId, input.product.pbv2ActiveTreeVersionId) : isNull(products.pbv2ActiveTreeVersionId);
      const [product] = await tx.update(products).set({ pbv2ActiveTreeVersionId: tree.id, optionTreeJson: nextTreeJson, ...(manualFormula !== undefined && {pricingFormula:manualFormula}), ...(input.activateProduct ? { isActive: true } : {}), updatedAt: now }).where(and(eq(products.organizationId, input.organizationId), eq(products.id, input.product.id), sql`${products.updatedAt} = ${input.product.exactStamp}`, pointerCondition)).returning();
      if (!product) throw new PublishStoreStaleError();
      await tx.insert(auditLogs).values({ organizationId: input.organizationId, userId: input.actorUserId, entityType: "product", entityId: product.id, actionType: "product_configuration_published", description: `Published PBV2 configuration ${tree.id} for Product ${product.name}.`, oldValues: { activeTreeVersionId: input.product.pbv2ActiveTreeVersionId, draftTreeVersionId: input.tree.id, draftStatus: input.tree.status }, newValues: { activeTreeVersionId: tree.id, treeStatus: tree.status, operationReference: "products.publish_configuration.v1", reference: input.reference } });
      if (input.activateProduct && !input.product.isActive) await tx.insert(auditLogs).values({ organizationId: input.organizationId, userId: input.actorUserId, entityType: "product", entityId: product.id, actionType: "product_lifecycle_updated", description: "Product activated after its confirmed PBV2 configuration was published.", oldValues: { isActive: false }, newValues: { isActive: true, operationReference: "products.update_lifecycle.v1", reference: input.reference } });
      return { product, tree };
    };
    return transaction ? apply(transaction) : (await import('../../db')).db.transaction(apply);
  },
}; }

export type CanonicalProductPublishValidation = { treeJson: Record<string, unknown>; findings: Finding[]; warnings: Finding[]; errors: Finding[] };
export function validateCanonicalProductPublishTarget(target: CanonicalProductPublishTarget): CanonicalProductPublishValidation {
  const sanitized = sanitizePbv2PricingMatrix(target.tree.treeJson as Record<string, unknown>);
  const treeJson = sanitized.tree as Record<string, unknown>;
  const schemaVersion = Number((treeJson as any)?.schemaVersion ?? target.tree.schemaVersion ?? 1);
  const schemaFindings: Finding[] = schemaVersion === 2 ? [] : [{ code: "PBV2_E_SCHEMA_VERSION_UNSUPPORTED", severity: "ERROR", message: "Tree must be PBV2 schema version 2", path: "schemaVersion", actual: schemaVersion, expected: 2 } as Finding];
  const base = validateTreeHasBasePrice(treeJson as any);
  // The same structural rules apply when diagnosing an already ACTIVE tree;
  // validatePublish's status check is specific to the DRAFT→ACTIVE transition.
  const publishCandidate = String((treeJson as any).status).toUpperCase() === "ACTIVE" ? { ...treeJson, status: "DRAFT" } : treeJson;
  const publish = validateTreeForPublish(publishCandidate as any, DEFAULT_VALIDATE_OPTS);
  const materialFindings = validatePbv2MaterialReferences({ treeJson, productPrimaryMaterialId: target.product.primaryMaterialId, materials: target.materials });
  if ((treeJson as any).meta?.productIntake && target.product.primaryMaterialId) {
    const primaryMaterial = target.materials.find((material) => material.id === target.product.primaryMaterialId);
    if (!primaryMaterial || primaryMaterial.isActive === false) {
      const path = "product.primaryMaterialId";
      const previousFinding = materialFindings.findIndex((finding) => finding.path === path);
      if (previousFinding >= 0) materialFindings.splice(previousFinding, 1);
      materialFindings.push({ code: "PBV2_E_INTAKE_PRIMARY_MATERIAL_INVALID", severity: "ERROR", path,
        message: "Select an active Primary Material in this organization before publishing or activating this Product Intake draft." });
    }
  }
  const formulaFindings: Finding[] = target.product.pricingEngine === "formulaLibrary" && (!target.product.pricingFormulaId || !target.pricingFormula?.isActive)
    ? [{ code: "PBV2_E_FORMULA_LIBRARY_REFERENCE_MISSING", severity: "ERROR", message: "Formula Library pricing requires an active Formula Library entry in this organization.", path: "product.pricingFormulaId" } as Finding]
    : [];
  const stagedMeta=treeJson.meta as Record<string,unknown>|undefined;
  if (stagedMeta?.applyManualFormulaOnPublish===true &&
      (target.product.pricingEngine!=='pricingFormula' || typeof stagedMeta.pricingFormula!=='string' || !stagedMeta.pricingFormula.trim())) {
    formulaFindings.push({code:"PBV2_E_STAGED_MANUAL_FORMULA_UNAVAILABLE",severity:"ERROR",
      message:"The draft requires Manual Formula pricing. Review the product's current formula source before publishing.",path:"tree.meta.pricingFormula"});
  }
  const findings = mergeFindings(schemaFindings, base.findings, publish.findings, materialFindings, formulaFindings);
  return { treeJson, findings, warnings: findings.filter((item) => item.severity === "WARNING"), errors: findings.filter((item) => item.severity === "ERROR") };
}

export class CanonicalProductPublishError extends Error {
  constructor(readonly code: "ACTOR_REQUIRED" | "PRODUCT_PUBLISH_TARGET_NOT_FOUND" | "PBV2_DRAFT_REQUIRED" | "PBV2_PUBLISH_INVALID" | "PBV2_PUBLISH_WARNINGS_CONFIRM_REQUIRED" | "PBV2_PUBLISH_STALE", message: string, readonly findings: readonly Finding[] = []) { super(message); this.name = "CanonicalProductPublishError"; }
}

export class CanonicalProductPublishOperations {
  constructor(private readonly store: PublishRepository = publishRepository(), private readonly validate: (target: CanonicalProductPublishTarget) => CanonicalProductPublishValidation = validateCanonicalProductPublishTarget) {}

  static inTransaction(tx: PublishTransaction) { return new CanonicalProductPublishOperations(publishRepository(tx)); }

  async propose(input: { organizationId: string; productId?: string; treeVersionId?: string }) {
    const target = await this.store.get(input);
    if (!target) throw new CanonicalProductPublishError("PRODUCT_PUBLISH_TARGET_NOT_FOUND", "The tenant-scoped Product PBV2 configuration is no longer available.");
    const alreadyPublished = target.tree.status === "ACTIVE" && target.product.pbv2ActiveTreeVersionId === target.tree.id;
    if (!alreadyPublished && target.tree.status !== "DRAFT") throw new CanonicalProductPublishError("PBV2_DRAFT_REQUIRED", "Only the current PBV2 DRAFT configuration can be published.");
    // Reuse the same validator when an existing ACTIVE pointer is inspected by
    // lifecycle/repair paths.  Returning a no-op publish proposal must not
    // turn a legacy import or clone into an activation-validation bypass.
    const validation = this.validate(target);
    if (validation.errors.length) throw new CanonicalProductPublishError("PBV2_PUBLISH_INVALID", validation.errors[0]?.message ?? "PBV2 publish validation failed.", validation.findings);
    const expectedProductUpdatedAt = iso(target.product.updatedAt); const expectedTreeUpdatedAt = iso(target.tree.updatedAt);
    const meta=target.tree.treeJson.meta;
    return { ...(meta?.applyManualFormulaOnPublish===true && {manualFormula:meta.pricingFormula}), productId: target.product.id, productName: target.product.name, treeVersionId: target.tree.id, expectedProductUpdatedAt, expectedTreeUpdatedAt, alreadyPublished, warnings: validation.warnings, operationReference: "products.publish_configuration.v1" as const, fingerprint: fingerprint({ organizationId: input.organizationId, productId: target.product.id, treeVersionId: target.tree.id, expectedProductUpdatedAt, expectedTreeUpdatedAt, activeTreeVersionId: target.product.pbv2ActiveTreeVersionId, treeStatus: target.tree.status, warnings: validation.warnings.map((item) => ({ code: item.code, path: item.path })) }) };
  }

  async execute(input: { organizationId: string; actorUserId: string; productId?: string; treeVersionId: string; expectedProductUpdatedAt: string; expectedTreeUpdatedAt: string; confirmWarnings?: boolean; activateProduct?: boolean; auditContext?: { source: "product_editor" | "assistant_go"; reference?: string } }) {
    if (!input.actorUserId) throw new CanonicalProductPublishError("ACTOR_REQUIRED", "An authenticated actor is required.");
    const target = await this.store.get({ organizationId: input.organizationId, productId: input.productId, treeVersionId: input.treeVersionId });
    if (!target) throw new CanonicalProductPublishError("PRODUCT_PUBLISH_TARGET_NOT_FOUND", "The tenant-scoped Product PBV2 configuration is no longer available.");
    if (iso(target.product.updatedAt) !== input.expectedProductUpdatedAt || iso(target.tree.updatedAt) !== input.expectedTreeUpdatedAt) throw new CanonicalProductPublishError("PBV2_PUBLISH_STALE", "The Product or PBV2 DRAFT changed before publication. Review it again.");
    if (target.tree.status === "ACTIVE" && target.product.pbv2ActiveTreeVersionId === target.tree.id) return { product: target.product, tree: target.tree, appliedChanges: [], operationReference: "products.publish_configuration.v1" as const, auditReference: `publish:no-change:${target.tree.id}` };
    if (target.tree.status !== "DRAFT") throw new CanonicalProductPublishError("PBV2_DRAFT_REQUIRED", "Only the current PBV2 DRAFT configuration can be published.");
    const validation = this.validate(target);
    if (validation.errors.length) throw new CanonicalProductPublishError("PBV2_PUBLISH_INVALID", validation.errors[0]?.message ?? "PBV2 publish validation failed.", validation.findings);
    if (validation.warnings.length && input.confirmWarnings !== true) throw new CanonicalProductPublishError("PBV2_PUBLISH_WARNINGS_CONFIRM_REQUIRED", "PBV2 publish has warnings that must be included in the confirmed plan.", validation.findings);
    const reference = input.auditContext?.reference ?? `${input.auditContext?.source ?? "application"}:${target.product.id}:${target.tree.id}:${input.expectedTreeUpdatedAt}`;
    let result: Awaited<ReturnType<PublishRepository["publish"]>>;
    try {
      result = await this.store.publish({ organizationId: input.organizationId, actorUserId: input.actorUserId, product: target.product, tree: target.tree, treeJson: validation.treeJson, reference, activateProduct: input.activateProduct === true });
    } catch (error) {
      if (error instanceof PublishStoreStaleError) throw new CanonicalProductPublishError("PBV2_PUBLISH_STALE", "The Product or PBV2 DRAFT changed during publication. Review it again.");
      throw error;
    }
    if (!result) throw new CanonicalProductPublishError("PBV2_PUBLISH_STALE", "The Product or PBV2 DRAFT changed during publication. Review it again.");
    return { ...result, appliedChanges: [{ field: "PBV2 configuration", before: "DRAFT", after: "ACTIVE" }, ...(input.activateProduct && !target.product.isActive ? [{ field: "Lifecycle", before: "inactive", after: "active" }] : [])], operationReference: "products.publish_configuration.v1" as const, auditReference: reference };
  }
}

export const canonicalProductPublishOperations = new CanonicalProductPublishOperations();
