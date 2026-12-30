import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { materials, pbv2TreeVersions, products } from "@shared/schema";
import { loadCurrentPbv2DraftTreeVersion } from "../pricing/PricingService";
import { CanonicalProductConfigurationError, canonicalProductConfigurationOperations, type ProductConfigurationChanges } from "../products/canonicalProductConfigurationOperations";
import { applyPbv2OptionConfigurationMutations, CanonicalPbv2OptionConfigurationError, canonicalPbv2OptionConfigurationOperations, readChoiceAreaSellingRate, type Pbv2OptionConfigurationMutations } from "../products/canonicalPbv2OptionConfigurationOperations";
import { CanonicalProductEditorSaveError, previewActiveProductEditorConfiguration, saveActiveProductEditorConfiguration } from "../products/canonicalProductEditorSaveOperations";
import { existingProductEditOperationsSchema, type ExistingProductEditOperations } from "./existingProductEditContract";
import { CanonicalProductMaterialError, canonicalProductMaterialOperations, canonicalProductMaterialProposalFromReference, resolveCanonicalProductMaterialProposal, type CanonicalProductMaterialProposal } from "../products/canonicalProductMaterialOperations";
import { CanonicalProductLifecycleError, canonicalProductLifecycleOperations } from "../products/canonicalProductLifecycleOperations";
import { CanonicalProductPublishError, canonicalProductPublishOperations } from "../products/canonicalProductPublishOperations";
import { CanonicalProductPricingEngineConfigurationError, canonicalProductPricingEngineConfigurationOperations, type ProductPricingEngineConfigurationChanges } from "../products/canonicalProductPricingEngineConfigurationOperations";
import { BlankCoroplastOperationError, canonicalBlankCoroplastOperations } from "../products/canonicalBlankCoroplastOperations";
import { readBlankCoroplastPricing, type BlankCoroplastPricing } from "@shared/blankCoroplast";
export { existingProductEditOperationsSchema, type ExistingProductEditOperations } from "./existingProductEditContract";

export type ExistingProductEditProposal = {
  productId: string;
  productName: string;
  productActive: boolean;
  treeId?: string;
  treeUpdatedAt?: string;
  sourceLifecycle: "DRAFT" | "ACTIVE" | "PRODUCT";
  canonicalOperationReference?: "products.update_configuration.v1" | "products.update_option_configuration.v1" | "products.update_material_configuration.v1" | "products.update_lifecycle.v1" | "products.publish_configuration.v1" | "products.update_pricing_engine_configuration.v1" | "products.save_live_editor_configuration.v1";
  expectedProductUpdatedAt?: string;
  materialProposal?: CanonicalProductMaterialProposal;
  publishProposal?: { treeVersionId: string; expectedProductUpdatedAt: string; expectedTreeUpdatedAt: string; activateAfterPublish: boolean; confirmWarnings: boolean; warnings: Array<{ code: string; message: string }> };
  blankCoroplastPricing?: BlankCoroplastPricing;
  liveOptionEdit?: {
    request: Parameters<typeof saveActiveProductEditorConfiguration>[0]["request"];
    warnings: Array<{ code: string; message: string }>;
  };
  changes: Array<{ field: string; before: string; after: string }>;
  fingerprint: string;
};

export type TrustedExistingProductEditContext = {
  name: string;
  lifecycle: "active" | "inactive";
  pricingLifecycle: "DRAFT" | "ACTIVE" | "UNAVAILABLE";
  primaryMaterial: { label: string; active: boolean } | null;
  availableMaterials: string[];
  optionGroups: Array<{ label: string; selectionKey?: string; inputType?: string; required?: boolean; defaultValue: string | null; values: string[]; choices?: Array<{ value: string; label: string; sellingBaseRatePerSqftCents?: number }> }>;
  blankCoroplastPricing?: BlankCoroplastPricing | null;
};

export class ExistingProductEditError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

function asNodes(tree: Record<string, any>): any[] {
  const raw = tree.nodes;
  return Array.isArray(raw) ? raw.filter((item) => item && typeof item === "object")
    : raw && typeof raw === "object" ? Object.values(raw).filter((item) => item && typeof item === "object")
      : [];
}

function displayDefault(node: any): string {
  const current = node?.input?.defaultValue;
  const choice = Array.isArray(node?.choices) ? node.choices.find((candidate: any) => candidate?.value === current) : null;
  return typeof choice?.label === "string" ? choice.label : typeof current === "string" ? current : "(none)";
}

function canonicalPbv2Mutations(operations: ExistingProductEditOperations): Pbv2OptionConfigurationMutations {
  const canonical = operations.operations.find((operation) => operation.op === "update_pbv2_option_configuration");
  if (canonical?.op === "update_pbv2_option_configuration") return canonical.mutations;
  return operations.operations.flatMap((operation) => operation.op === "set_option_default" ? [{ kind: "set_default" as const, input: operation.optionGroup, choice: operation.value }] : []);
}

export class ExistingProductEditService {
  private async editableTree(input: { organizationId: string; product: { id: string; isActive: boolean; pbv2ActiveTreeVersionId: string | null } }) {
    const { db } = await import("../../db");
    if (!input.product.isActive) {
      const draft = await loadCurrentPbv2DraftTreeVersion({ organizationId: input.organizationId, productId: input.product.id });
      if (draft) return draft;
    }
    if (!input.product.pbv2ActiveTreeVersionId) return null;
    const [active] = await db.select().from(pbv2TreeVersions).where(and(
      eq(pbv2TreeVersions.organizationId, input.organizationId), eq(pbv2TreeVersions.productId, input.product.id), eq(pbv2TreeVersions.id, input.product.pbv2ActiveTreeVersionId), eq(pbv2TreeVersions.status, "ACTIVE"),
    )).limit(1);
    return active ?? null;
  }

  async trustedContext(input: { organizationId: string; productId: string }): Promise<TrustedExistingProductEditContext | null> {
    const { db } = await import("../../db");
    const [product] = await db.select({ id: products.id, name: products.name, isActive: products.isActive, pbv2ActiveTreeVersionId: products.pbv2ActiveTreeVersionId, primaryMaterialId: products.primaryMaterialId })
      .from(products).where(and(eq(products.organizationId, input.organizationId), eq(products.id, input.productId))).limit(1);
    if (!product) return null;
    const [materialRows, currentMaterialRows] = await Promise.all([
      db.select({ name: materials.name }).from(materials).where(and(eq(materials.organizationId, input.organizationId), eq(materials.isActive, true))),
      product.primaryMaterialId ? db.select({ name: materials.name, isActive: materials.isActive }).from(materials).where(and(eq(materials.organizationId, input.organizationId), eq(materials.id, product.primaryMaterialId))).limit(1) : Promise.resolve([]),
    ]);
    const tree = await this.editableTree({ organizationId: input.organizationId, product });
    const optionGroups = !tree || !tree.treeJson || typeof tree.treeJson !== "object" || Array.isArray(tree.treeJson) ? [] : asNodes(tree.treeJson as Record<string, any>).flatMap((node) => {
      if (node.kind === "group" || String(node.status).toUpperCase() === "DELETED") return [];
      const label = typeof node.label === "string" && node.label.trim() ? node.label : node.input?.selectionKey;
      if (typeof label !== "string" || !label.trim() || !Array.isArray(node.choices)) return [];
      const choices = node.choices.flatMap((choice: any) => {
        if (typeof choice?.value !== "string" || !choice.value.trim()) return [];
        const rate = readChoiceAreaSellingRate(choice);
        return [{ value: choice.value, label: typeof choice.label === "string" && choice.label.trim() ? choice.label : choice.value, ...(rate !== null ? { sellingBaseRatePerSqftCents: rate } : {}) }];
      });
      return [{ label, selectionKey: String(node.input?.selectionKey ?? node.key ?? node.id), inputType: String(node.input?.type ?? "unknown"), required: Boolean(node.input?.required), defaultValue: displayDefault(node) === "(none)" ? null : displayDefault(node), values: choices.map((choice: any) => choice.label), choices }];
    }).slice(0, 24);
    return { name: product.name, lifecycle: product.isActive ? "active" : "inactive", pricingLifecycle: tree?.status === "DRAFT" ? "DRAFT" : tree?.status === "ACTIVE" ? "ACTIVE" : "UNAVAILABLE", primaryMaterial: currentMaterialRows[0] ? { label: currentMaterialRows[0].name, active: currentMaterialRows[0].isActive } : null, availableMaterials: materialRows.map((row) => row.name), optionGroups, blankCoroplastPricing: tree ? readBlankCoroplastPricing(tree.treeJson) : null };
  }

  async buildProposal(input: { organizationId: string; productId: string; operations: unknown }): Promise<ExistingProductEditProposal> {
    const { db } = await import("../../db");
    const operations = existingProductEditOperationsSchema.parse(input.operations);
    const blankOperation = operations.operations.find((operation) => operation.op === "configure_product_option_rates");
    if (blankOperation) {
      try {
        const proposal = await canonicalBlankCoroplastOperations.propose({ organizationId: input.organizationId, productId: input.productId, pricing: blankOperation.pricing });
        const price = (cents: number) => `$${(cents / 100).toFixed(2)}`;
        const unitLabel = (unit: BlankCoroplastPricing["unit"]) => unit === "per_piece" ? "per piece" : "per square foot";
        const tiersLabel = (value: BlankCoroplastPricing | null) => value?.quantityTiers?.length
          ? value.quantityTiers.map((tier) => `${tier.minQuantity}+ pieces: ${price(tier.rateCents)} ${unitLabel(value.unit)}`).join("; ")
          : "none";
        const ratesLabel = (value: BlankCoroplastPricing | null) => value?.optionRates
          ? value.optionRates.choices.map((choice) => `${choice.value}: ${price(choice.rateCents)} ${unitLabel(value.unit)}${choice.quantityTiers?.length ? ` (${choice.quantityTiers.map((tier) => `${tier.minQuantity}+ pieces: ${price(tier.rateCents)}`).join("; ")})` : ""}`).join("; ")
          : value?.rateCents ? `${price(value.rateCents)} ${unitLabel(value.unit)}` : "unavailable";
        return { productId: proposal.productId, productName: proposal.productName, productActive: true, sourceLifecycle: "ACTIVE",
          canonicalOperationReference: "products.save_live_editor_configuration.v1", expectedProductUpdatedAt: proposal.expectedProductUpdatedAt,
          treeId: proposal.expectedActiveTreeVersionId, blankCoroplastPricing: proposal.after, fingerprint: proposal.fingerprint,
          changes: [
            { field: "Print Mode", before: proposal.before ? "Printed and Unprinted" : "Printed only", after: "Printed and Unprinted / blank substrate" },
            { field: `Unprinted selling rates${proposal.after.optionRates ? ` by ${proposal.after.optionRates.selectionKey}` : ""}`, before: ratesLabel(proposal.before), after: ratesLabel(proposal.after) },
            { field: "Unprinted minimum", before: proposal.before ? price(proposal.before.minimumChargeCents) : "unavailable", after: price(proposal.after.minimumChargeCents) },
            { field: "Unprinted quantity tiers", before: tiersLabel(proposal.before), after: tiersLabel(proposal.after) },
            { field: "Production and artwork", before: "printed Product defaults", after: "blank selection skips print-only inputs, artwork, proof and prepress; cutting and finishing remain selectable; staff intake defers release, then Flatbed owns cutting work" },
            { field: "Print-only controls hidden for blank", before: "visible", after: proposal.hiddenPrintOnlyOptions.join(", ") || "none" },
            ...proposal.warnings.map((warning) => ({ field: `Product warning ${warning.code}${warning.path ? ` at ${warning.path}` : ""}`, before: proposal.newWarnings.some((item) => item.code === warning.code && item.path === warning.path) ? "requires review in GO" : "already present", after: warning.message })),
            ...proposal.examples.map((example) => ({ field: `Example ${example.optionLabel ? `${example.optionLabel}, ` : ""}${example.dimensions}, quantity ${example.quantity}`, before: "not available", after: price(example.totalCents) })),
          ] };
      } catch (error) { if (error instanceof BlankCoroplastOperationError) throw new ExistingProductEditError(error.code, error.message); throw error; }
    }
    const lifecycleOperation = operations.operations.find((operation) => operation.op === "update_product_lifecycle");
    if (lifecycleOperation) {
      try { const proposal = await canonicalProductLifecycleOperations.propose({ organizationId: input.organizationId, productId: input.productId, isActive: lifecycleOperation.isActive }); return { productId: proposal.productId, productName: proposal.productName, productActive: !lifecycleOperation.isActive, sourceLifecycle: "PRODUCT", canonicalOperationReference: proposal.operationReference, expectedProductUpdatedAt: proposal.expectedUpdatedAt, changes: proposal.appliedChanges.map((change) => ({ field: "Lifecycle", before: change.before ? "active" : "inactive", after: change.after ? "active" : "inactive" })), fingerprint: proposal.fingerprint }; } catch (error) {
        if (error instanceof CanonicalProductLifecycleError && error.code === "PBV2_DRAFT_MUST_BE_PUBLISHED" && lifecycleOperation.isActive) {
          try {
            const publish = await canonicalProductPublishOperations.propose({ organizationId: input.organizationId, productId: input.productId });
            const warnings = publish.warnings.map((item) => ({ code: item.code, message: item.message }));
            return { productId: publish.productId, productName: publish.productName, productActive: false, treeId: publish.treeVersionId, treeUpdatedAt: publish.expectedTreeUpdatedAt, sourceLifecycle: "DRAFT", canonicalOperationReference: publish.operationReference, expectedProductUpdatedAt: publish.expectedProductUpdatedAt, publishProposal: { treeVersionId: publish.treeVersionId, expectedProductUpdatedAt: publish.expectedProductUpdatedAt, expectedTreeUpdatedAt: publish.expectedTreeUpdatedAt, activateAfterPublish: true, confirmWarnings: warnings.length > 0, warnings }, changes: [{ field: "PBV2 configuration", before: "DRAFT", after: "ACTIVE" }, { field: "Lifecycle", before: "inactive", after: "active" }], fingerprint: publish.fingerprint };
          } catch (publishError) { if (publishError instanceof ExistingProductEditError) throw publishError; if (publishError instanceof CanonicalProductPublishError) throw new ExistingProductEditError(publishError.code, publishError.message); throw publishError; }
        }
        if (error instanceof CanonicalProductLifecycleError) throw new ExistingProductEditError(error.code, error.message); throw error;
      }
    }
    const publishOperation = operations.operations.find((operation) => operation.op === "publish_product_configuration");
    if (publishOperation) {
      try {
        const publish = await canonicalProductPublishOperations.propose({ organizationId: input.organizationId, productId: input.productId });
        const warnings = publish.warnings.map((item) => ({ code: item.code, message: item.message }));
        return { productId: publish.productId, productName: publish.productName, productActive: false, treeId: publish.treeVersionId, treeUpdatedAt: publish.expectedTreeUpdatedAt, sourceLifecycle: "DRAFT", canonicalOperationReference: publish.operationReference, expectedProductUpdatedAt: publish.expectedProductUpdatedAt, publishProposal: { treeVersionId: publish.treeVersionId, expectedProductUpdatedAt: publish.expectedProductUpdatedAt, expectedTreeUpdatedAt: publish.expectedTreeUpdatedAt, activateAfterPublish: false, confirmWarnings: warnings.length > 0, warnings }, changes: [{ field: "PBV2 configuration", before: "DRAFT", after: "ACTIVE" }], fingerprint: publish.fingerprint };
      } catch (error) { if (error instanceof ExistingProductEditError) throw error; if (error instanceof CanonicalProductPublishError) throw new ExistingProductEditError(error.code, error.message); throw error; }
    }
    const pricingEngineOperation = operations.operations.find((operation): operation is { op: "update_product_pricing_engine_configuration"; changes: ProductPricingEngineConfigurationChanges } => operation.op === "update_product_pricing_engine_configuration");
    if (pricingEngineOperation) {
      try { const proposal = await canonicalProductPricingEngineConfigurationOperations.propose({ organizationId: input.organizationId, productId: input.productId, changes: pricingEngineOperation.changes }); return { productId: proposal.productId, productName: proposal.productName, productActive: false, sourceLifecycle: "PRODUCT", canonicalOperationReference: proposal.operationReference, expectedProductUpdatedAt: proposal.expectedUpdatedAt, changes: proposal.appliedChanges.map((change) => ({ field: change.field, before: change.before ? "on" : "off", after: change.after ? "on" : "off" })), fingerprint: proposal.fingerprint }; } catch (error) { if (error instanceof CanonicalProductPricingEngineConfigurationError) throw new ExistingProductEditError(error.code, error.message); throw error; }
    }
    const materialOperation = operations.operations.find((operation): operation is { op: "update_product_material"; materialLabel: string | null } => operation.op === "update_product_material");
    if (materialOperation) {
      const candidates = await db.select({ id: materials.id, label: materials.name, isActive: materials.isActive }).from(materials).where(eq(materials.organizationId, input.organizationId));
      const materialProposal = materialOperation.materialLabel === null
        ? canonicalProductMaterialProposalFromReference({ state: "explicitly_unset" })
        : resolveCanonicalProductMaterialProposal(materialOperation.materialLabel, candidates);
      try {
        const proposal = await canonicalProductMaterialOperations.propose({ organizationId: input.organizationId, productId: input.productId, material: materialProposal });
        const beforeId = proposal.appliedChanges[0]?.before;
        const [before] = beforeId ? await db.select({ name: materials.name }).from(materials).where(and(eq(materials.organizationId, input.organizationId), eq(materials.id, beforeId))).limit(1) : [];
        return { productId: proposal.productId, productName: proposal.productName, productActive: (await db.select({ isActive: products.isActive }).from(products).where(and(eq(products.organizationId, input.organizationId), eq(products.id, input.productId))).limit(1))[0]?.isActive ?? false, sourceLifecycle: "PRODUCT", canonicalOperationReference: proposal.operationReference, expectedProductUpdatedAt: proposal.expectedUpdatedAt, materialProposal: { operationReference: proposal.operationReference, material: proposal.material }, changes: [{ field: "Primary material", before: before?.name ?? "(none)", after: proposal.material.state === "resolved" ? proposal.material.label : "(none)" }], fingerprint: proposal.fingerprint };
      } catch (error) {
        if (error instanceof CanonicalProductMaterialError) throw new ExistingProductEditError(error.code, error.message);
        throw error;
      }
    }
    const configuration = operations.operations.find((operation): operation is { op: "update_product_configuration"; changes: ProductConfigurationChanges } => operation.op === "update_product_configuration");
    if (configuration) {
      const proposal = await canonicalProductConfigurationOperations.propose({ organizationId: input.organizationId, productId: input.productId, changes: configuration.changes });
      const [product] = await db.select({ isActive: products.isActive }).from(products).where(and(eq(products.organizationId, input.organizationId), eq(products.id, input.productId))).limit(1);
      if (!product) throw new ExistingProductEditError("EXISTING_PRODUCT_NOT_FOUND", "The trusted product is no longer available.");
      return { productId: proposal.productId, productName: proposal.productName, productActive: product.isActive, sourceLifecycle: "PRODUCT", canonicalOperationReference: proposal.operationReference, expectedProductUpdatedAt: proposal.expectedUpdatedAt, changes: proposal.appliedChanges.map((change) => ({ field: String(change.field), before: String(change.before ?? "(none)"), after: String(change.after ?? "(none)") })), fingerprint: proposal.fingerprint };
    }
    try {
      const [product] = await db.select().from(products).where(and(
        eq(products.organizationId, input.organizationId), eq(products.id, input.productId),
      )).limit(1);
      if (product?.isActive) {
        const active = await this.editableTree({ organizationId: input.organizationId, product });
        if (!active) throw new ExistingProductEditError("PBV2_LIVE_UNAVAILABLE", "This product has no live PBV2 options. Open the Product Editor to configure them.");
        const mutations = canonicalPbv2Mutations(operations);
        const { tree, changes } = applyPbv2OptionConfigurationMutations(active.treeJson, mutations);
        const request = { expectedProductUpdatedAt: product.updatedAt.toISOString(),
          expectedActiveTreeVersionId: active.id, product: {}, treeJson: tree, confirmWarnings: true };
        const checked = await previewActiveProductEditorConfiguration(db, {
          organizationId: input.organizationId, productId: product.id, actorUserId: "", request,
        });
        const fingerprint = createHash("sha256")
          .update(JSON.stringify([input.organizationId, product.id, active.id, request.expectedProductUpdatedAt,
            active.updatedAt.toISOString(), mutations, checked.warnings])).digest("hex");
        return { productId: product.id, productName: product.name, productActive: true,
          sourceLifecycle: "ACTIVE", treeId: active.id, changes, fingerprint,
          canonicalOperationReference: "products.save_live_editor_configuration.v1",
          liveOptionEdit: { request, warnings: checked.warnings } };
      }
      const proposal = await canonicalPbv2OptionConfigurationOperations.propose({ organizationId: input.organizationId, productId: input.productId, mutations: canonicalPbv2Mutations(operations) });
      return { productId: proposal.productId, productName: proposal.productName, productActive: proposal.productActive, treeId: proposal.sourceTreeId, treeUpdatedAt: proposal.expectedTreeUpdatedAt, sourceLifecycle: proposal.sourceTreeStatus, canonicalOperationReference: proposal.operationReference, changes: proposal.changes, fingerprint: proposal.fingerprint };
    } catch (error) {
      if (error instanceof CanonicalPbv2OptionConfigurationError || error instanceof CanonicalProductEditorSaveError) {
        throw new ExistingProductEditError(error.code, error.message);
      }
      throw error;
    }
  }

  async revalidateProposal(input: { organizationId: string; productId: string; operations: unknown; expectedFingerprint: string }) {
    let proposal: ExistingProductEditProposal;
    try { proposal = await this.buildProposal(input); }
    catch (error) {
      if (error instanceof ExistingProductEditError || error instanceof Error && error.name === "ZodError") return { valid: false as const, code: "EXISTING_PRODUCT_EDIT_STALE", summary: "This proposal no longer satisfies the Product pricing contract. Prepare and review a complete new proposal." };
      throw error;
    }
    if (proposal.fingerprint !== input.expectedFingerprint) return { valid: false as const, code: "EXISTING_PRODUCT_EDIT_STALE", summary: "The Product configuration changed; review a fresh preview." };
    return { valid: true as const, proposal };
  }

  async execute(input: { organizationId: string; productId: string; operations: unknown; expectedFingerprint: string; userId: string }) {
    const validation = await this.revalidateProposal(input);
    if (!validation.valid) throw new ExistingProductEditError(validation.code, validation.summary);
    const operations = existingProductEditOperationsSchema.parse(input.operations);
    const blankOperation = operations.operations.find((operation) => operation.op === "configure_product_option_rates");
    if (blankOperation) {
      try {
        const result = await canonicalBlankCoroplastOperations.execute({ organizationId: input.organizationId, productId: input.productId,
          actorUserId: input.userId, pricing: blankOperation.pricing, confirmWarnings: true, expectedFingerprint: input.expectedFingerprint,
          operationId: `assistant-plan:${input.expectedFingerprint}` });
        return { ...validation.proposal, treeId: result.resultingActiveTreeVersionId, canonicalOperationReference: "products.save_live_editor_configuration.v1" as const };
      } catch (error) { if (error instanceof BlankCoroplastOperationError) throw new ExistingProductEditError(error.code === "PRODUCT_STALE" ? "EXISTING_PRODUCT_EDIT_STALE" : error.code, error.message); throw error; }
    }
    if (validation.proposal.publishProposal) {
      const publish = validation.proposal.publishProposal;
      try { const result = await canonicalProductPublishOperations.execute({ organizationId: input.organizationId, actorUserId: input.userId, productId: input.productId, treeVersionId: publish.treeVersionId, expectedProductUpdatedAt: publish.expectedProductUpdatedAt, expectedTreeUpdatedAt: publish.expectedTreeUpdatedAt, confirmWarnings: publish.confirmWarnings, activateProduct: publish.activateAfterPublish, auditContext: { source: "assistant_go", reference: `assistant-plan:${input.expectedFingerprint}` } }); return { ...validation.proposal, canonicalOperationReference: result.operationReference }; } catch (error) { if (error instanceof CanonicalProductPublishError) throw new ExistingProductEditError(error.code === "PBV2_PUBLISH_STALE" ? "EXISTING_PRODUCT_EDIT_STALE" : error.code, error.message); throw error; }
    }
    if (validation.proposal.liveOptionEdit) {
      const { request } = validation.proposal.liveOptionEdit;
      try {
        const result = await saveActiveProductEditorConfiguration({
          organizationId: input.organizationId, productId: input.productId, actorUserId: input.userId, request,
        });
        return { ...validation.proposal, treeId: result.activeTreeVersionId };
      } catch (error) {
        if (error instanceof CanonicalProductEditorSaveError) throw new ExistingProductEditError(error.code, error.message);
        throw error;
      }
    }
    const lifecycleOperation = operations.operations.find((operation) => operation.op === "update_product_lifecycle");
    if (lifecycleOperation) {
      if (!validation.proposal.expectedProductUpdatedAt) throw new ExistingProductEditError("EXISTING_PRODUCT_EDIT_STALE", "The Product lifecycle proposal is incomplete; review it again.");
      try { const result = await canonicalProductLifecycleOperations.execute({ organizationId: input.organizationId, actorUserId: input.userId, productId: input.productId, isActive: lifecycleOperation.isActive, expectedUpdatedAt: validation.proposal.expectedProductUpdatedAt, auditContext: { source: "assistant_go", reference: `assistant-plan:${input.expectedFingerprint}` } }); return { ...validation.proposal, canonicalOperationReference: result.operationReference }; } catch (error) { if (error instanceof CanonicalProductLifecycleError) throw new ExistingProductEditError(error.code === "PRODUCT_LIFECYCLE_STALE" ? "EXISTING_PRODUCT_EDIT_STALE" : error.code, error.message); throw error; }
    }
    const materialOperation = operations.operations.find((operation) => operation.op === "update_product_material");
    if (materialOperation) {
      if (!validation.proposal.expectedProductUpdatedAt || !validation.proposal.materialProposal) throw new ExistingProductEditError("EXISTING_PRODUCT_EDIT_STALE", "The Product material proposal is incomplete; review it again.");
      try {
        const result = await canonicalProductMaterialOperations.execute({ organizationId: input.organizationId, actorUserId: input.userId, productId: input.productId, material: validation.proposal.materialProposal, expectedUpdatedAt: validation.proposal.expectedProductUpdatedAt, auditContext: { source: "assistant_go", reference: `assistant-plan:${input.expectedFingerprint}` } });
        return { ...validation.proposal, canonicalOperationReference: result.operationReference };
      } catch (error) {
        if (error instanceof CanonicalProductMaterialError) throw new ExistingProductEditError(error.code === "PRODUCT_MATERIAL_STALE" ? "EXISTING_PRODUCT_EDIT_STALE" : error.code, error.message);
        throw error;
      }
    }
    const pricingEngineOperation = operations.operations.find((operation): operation is { op: "update_product_pricing_engine_configuration"; changes: ProductPricingEngineConfigurationChanges } => operation.op === "update_product_pricing_engine_configuration");
    if (pricingEngineOperation) {
      if (!validation.proposal.expectedProductUpdatedAt) throw new ExistingProductEditError("EXISTING_PRODUCT_EDIT_STALE", "The Product Pricing Engine proposal is incomplete; review it again.");
      try { const result = await canonicalProductPricingEngineConfigurationOperations.execute({ organizationId: input.organizationId, actorUserId: input.userId, productId: input.productId, changes: pricingEngineOperation.changes, expectedUpdatedAt: validation.proposal.expectedProductUpdatedAt, auditContext: { source: "assistant_go", reference: `assistant-plan:${input.expectedFingerprint}` } }); return { ...validation.proposal, canonicalOperationReference: result.operationReference }; } catch (error) { if (error instanceof CanonicalProductPricingEngineConfigurationError) throw new ExistingProductEditError(error.code === "PRODUCT_PRICING_ENGINE_STALE" ? "EXISTING_PRODUCT_EDIT_STALE" : error.code, error.message); throw error; }
    }
    const configuration = operations.operations.find((operation): operation is { op: "update_product_configuration"; changes: ProductConfigurationChanges } => operation.op === "update_product_configuration");
    if (configuration) {
      if (!validation.proposal.expectedProductUpdatedAt) throw new ExistingProductEditError("EXISTING_PRODUCT_EDIT_STALE", "The product configuration proposal is incomplete; review it again.");
      try {
        const result = await canonicalProductConfigurationOperations.execute({ organizationId: input.organizationId, actorUserId: input.userId, productId: input.productId, changes: configuration.changes, expectedUpdatedAt: validation.proposal.expectedProductUpdatedAt, auditContext: { source: "assistant_go", reference: `assistant-plan:${input.expectedFingerprint}` } });
        return { ...validation.proposal, changes: result.appliedChanges.map((change) => ({ field: String(change.field), before: String(change.before ?? "(none)"), after: String(change.after ?? "(none)") })), canonicalOperationReference: result.operationReference };
      } catch (error) {
        if (error instanceof CanonicalProductConfigurationError) throw new ExistingProductEditError(error.code === "PRODUCT_CONFIGURATION_STALE" ? "EXISTING_PRODUCT_EDIT_STALE" : error.code, error.message);
        throw error;
      }
    }
    if (!validation.proposal.treeId || !validation.proposal.treeUpdatedAt) throw new ExistingProductEditError("EXISTING_PRODUCT_EDIT_STALE", "The PBV2 option proposal is incomplete; review it again.");
    try {
      const result = await canonicalPbv2OptionConfigurationOperations.execute({ organizationId: input.organizationId, actorUserId: input.userId, productId: input.productId, mutations: canonicalPbv2Mutations(operations), expectedTreeId: validation.proposal.treeId, expectedTreeUpdatedAt: validation.proposal.treeUpdatedAt, auditContext: { source: "assistant_go", reference: `assistant-plan:${input.expectedFingerprint}` } });
      return { ...validation.proposal, changes: result.appliedChanges, canonicalOperationReference: result.operationReference };
    } catch (error) {
      if (error instanceof CanonicalPbv2OptionConfigurationError) throw new ExistingProductEditError(error.code === "PBV2_DRAFT_STALE" ? "EXISTING_PRODUCT_EDIT_STALE" : error.code, error.message);
      throw error;
    }
  }
}

export const existingProductEditService = new ExistingProductEditService();
