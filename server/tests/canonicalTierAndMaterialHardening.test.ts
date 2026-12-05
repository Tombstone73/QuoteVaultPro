import { resolvePricingV2BaseRates } from "@shared/pbv2/pricingAdapter";
import { productDraftIntentSchema } from "@shared/productDraftIntent";
import { projectProductDraftIntentToProductBuilderDraft } from "../services/productIntentCompiler/productIntentProjection";
import { resolveAndValidateProductDraftIntent } from "../services/productIntentCompiler/productIntentResolver";

describe("canonical quantity-tier and material hardening", () => {
  test.each([
    [1, 300, 300], [24, 300, 7200], [25, 250, 6250], [49, 250, 12250], [50, 200, 10000], [100, 200, 20000],
  ])("projects quantity tiers and evaluates quantity %i at the correct all-units rate", (quantity, unitCents, totalCents) => {
    const source = productDraftIntentSchema.parse({
      contractVersion: 1, intentId: "tier-intent", organizationId: "org-1", revision: 0, state: "ready_for_review", operation: "new_product", identity: { name: "Sticker Tier Test", description: "", category: { state: "resolved", id: "signs", label: "Signs" } }, lifecycle: { productStatus: "inactive", published: false }, measurement: { mode: "quantity_only" }, quantity: { behavior: "customer_entered", minimum: 1 }, pricing: { model: "quantity_tiers", unit: "per_piece", tiers: [{ minimumQuantity: 1, maximumQuantity: 24, priceCents: 300 }, { minimumQuantity: 25, maximumQuantity: 49, priceCents: 250 }, { minimumQuantity: 50, maximumQuantity: null, priceCents: 200 }] }, material: { state: "explicitly_unset" }, optionGroups: [], workflow: { kind: "standard_production", requiresProofApproval: false, requiresProductionJob: true }, production: { route: { state: "explicitly_unset" }, configuration: {} }, visibility: { catalogVisible: false }, unresolvedFields: [], fieldMetadata: {}, revisionMetadata: { parentRevision: null }, operationContext: {},
    });
    const projected = projectProductDraftIntentToProductBuilderDraft(source);
    expect(projected.product).toMatchObject({ measurementMode: "quantity_only", pricingProfileKey: "qty_only" });
    expect((projected.treeJson.meta as any).productIntake.quantity).toMatchObject({ configured: true, behavior: "customer_entered", mapping: { pricingBehavior: "quantity_tiers", variable: "q" } });
    const evaluated = resolvePricingV2BaseRates(projected.treeJson, {}, { quantity, widthIn: 0, heightIn: 0, sqft: 0 });
    expect(evaluated.perPieceCents).toBe(unitCents);
    expect(evaluated.perPieceCents * quantity).toBe(totalCents);
  });

  test("rejects quantity-tier overlap and non-final open ranges", async () => {
    const base = productDraftIntentSchema.parse({
      contractVersion: 1, intentId: "invalid-tier-intent", organizationId: "org-1", revision: 0, state: "compiling", operation: "new_product", identity: { name: "Invalid tiers", description: "", category: { state: "resolved", id: "signs", label: "Signs" } }, lifecycle: { productStatus: "inactive", published: false }, measurement: { mode: "quantity_only" }, quantity: { behavior: "customer_entered", minimum: 1 }, pricing: { model: "quantity_tiers", unit: "per_piece", tiers: [{ minimumQuantity: 1, maximumQuantity: 24, priceCents: 300 }, { minimumQuantity: 25, maximumQuantity: null, priceCents: 250 }, { minimumQuantity: 50, maximumQuantity: 99, priceCents: 200 }] }, material: { state: "explicitly_unset" }, optionGroups: [], workflow: { kind: "standard_production", requiresProofApproval: false, requiresProductionJob: true }, production: { route: { state: "explicitly_unset" }, configuration: {} }, visibility: { catalogVisible: false }, unresolvedFields: [], fieldMetadata: {}, revisionMetadata: { parentRevision: null }, operationContext: {},
    });
    const validation = await resolveAndValidateProductDraftIntent(base, { categoryLabels: ["Signs"] });
    expect(validation.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "PRODUCT_PRICING_INVALID", message: "Only the final quantity tier may be open ended." }),
      expect.objectContaining({ code: "PRODUCT_PRICING_INVALID", message: "Quantity tiers overlap or are out of order." }),
    ]));
  });

  test("rejects a finite final quantity tier", async () => {
    const source = productDraftIntentSchema.parse({
      contractVersion: 1, intentId: "finite-final-tier", organizationId: "org-1", revision: 0, state: "compiling", operation: "new_product", identity: { name: "Finite final", description: "", category: { state: "resolved", id: "signs", label: "Signs" } }, lifecycle: { productStatus: "inactive", published: false }, measurement: { mode: "quantity_only" }, quantity: { behavior: "customer_entered", minimum: 1 }, pricing: { model: "quantity_tiers", unit: "per_piece", tiers: [{ minimumQuantity: 1, maximumQuantity: 24, priceCents: 300 }, { minimumQuantity: 25, maximumQuantity: 49, priceCents: 250 }] }, material: { state: "explicitly_unset" }, optionGroups: [], workflow: { kind: "standard_production", requiresProofApproval: false, requiresProductionJob: true }, production: { route: { state: "explicitly_unset" }, configuration: {} }, visibility: { catalogVisible: false }, unresolvedFields: [], fieldMetadata: {}, revisionMetadata: { parentRevision: null }, operationContext: {},
    });
    const validation = await resolveAndValidateProductDraftIntent(source, { categoryLabels: ["Signs"] });
    expect(validation.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: "PRODUCT_PRICING_INVALID", message: "The final quantity tier must be open ended." })]));
  });

  test("blocks unresolved material only when a server-owned deterministic requirement says it is needed", async () => {
    const intent = productDraftIntentSchema.parse({
      contractVersion: 1, intentId: "required-material", organizationId: "org-1", revision: 0, state: "compiling", operation: "new_product",
      identity: { name: "Coroplast Sign", description: "", category: { state: "resolved", id: "signs", label: "Signs" } }, lifecycle: { productStatus: "inactive", published: false },
      measurement: { mode: "fixed_size", dimensions: { widthIn: 18, heightIn: 24, allowRotation: false } }, quantity: { behavior: "customer_entered", minimum: 1 }, pricing: { model: "scalar", unit: "per_piece", priceCents: 1500 },
      material: { state: "unresolved", label: "Coroplast" }, optionGroups: [], workflow: { kind: "standard_production", requiresProofApproval: false, requiresProductionJob: true }, production: { route: { state: "explicitly_unset" }, configuration: { materialDependentEvaluator: true } }, visibility: { catalogVisible: false }, unresolvedFields: [], fieldMetadata: { material: { source: "unresolved" } }, revisionMetadata: { parentRevision: null }, operationContext: {},
    });
    const materials = [{ id: "c4", label: "Coroplast 4mm" }, { id: "c10", label: "Coroplast 10mm" }, { id: "banner", label: "Banner Material" }, { id: "vinyl", label: "Adhesive Vinyl" }];
    const context = { categoryLabels: ["Signs"], materialLabels: materials.map((item) => item.label), requiresMaterial: (value: typeof intent) => value.production.configuration.materialDependentEvaluator === true };
    const validation = await resolveAndValidateProductDraftIntent(intent, context);
    expect(validation.ready).toBe(false);
    expect(validation.issues).toEqual([expect.objectContaining({ code: "MATERIAL_UNRESOLVED", path: "material" })]);

    const explicitlyUnset = await resolveAndValidateProductDraftIntent({ ...intent, material: { state: "explicitly_unset" }, production: { ...intent.production, configuration: {} } }, context);
    expect(explicitlyUnset.issues).toEqual([]);
  });

});
