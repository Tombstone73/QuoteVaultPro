import { z } from "zod";
import { products, pbv2TreeVersions } from "@shared/schema";
import { pricingV2BaseSchema } from "@shared/optionTreeV2";
import { extractProductOptionPricingMatrix, resolveProductOptionPricingMatrixBaseRateCents } from "@shared/productOptionPricingMatrix";
import { StaffInputValidationError, StaffOperationError, type StaffOperationTransaction } from "../../operations";
import { boundedStaffDocument } from "../../operations/boundedStaffDocument";
import { fingerprint } from "../../operations/readEvidence";
import { productPricingCases, runSavedProductPricingCases } from "../../operations/productSandboxPreview";
import { applyPbv2OptionConfigurationMutations, CanonicalPbv2OptionConfigurationError, canonicalPbv2OptionConfigurationOperations, pbv2OptionConfigurationMutationsSchema } from "./canonicalPbv2OptionConfigurationOperations";
import { canonicalPricingMatrixReplacementSchema, CanonicalProductPricingError, validateCanonicalPricingMatrixReplacement } from "./canonicalProductPricingOperations";

const identity = z.string().trim().min(1).max(160);
const changes = z.object({
  options:pbv2OptionConfigurationMutationsSchema.optional(),
  base:pricingV2BaseSchema.strict().optional(),
  pricingMatrix:canonicalPricingMatrixReplacementSchema.optional(),
  matrixUnit:z.enum(["per_square_foot","per_piece"]).optional(),
  manualFormula:z.object({expression:z.string().trim().min(1).max(2000),outputMeaning:z.enum(["billable","final_price"])}).strict().optional(),
}).strict();

export const testedProductDraftInput = z.object({
  productId:identity,
  sourceTreeVersionId:z.string().uuid(),
  candidate:boundedStaffDocument(changes),
  pricingChecks:productPricingCases,
}).strict();

export const testedProductDraftGuidance = {
  sourceTreeVersionId:"Use the active or draft version ID returned by products.live_configuration. For a product with a saved draft and no active version, use the saved draft ID. PH copies that version into a separate unpublished draft, preserving untouched options and material consumption.",
  "candidate.options":"Use existing input IDs or selection keys. remove_input takes that input out of this draft. clear_input_pricing removes its direct price impacts and overrides while retaining material consumption. Set defaults with stored option values. For an existing choice's selling-price percentage (even if unpriced), send {kind:'set_choice_base_percentage',input,choice,percent,rounding}. Use unit_cent_up to round the adjusted unit price up before multiplying quantity, or line_total for existing extended-charge rounding. This preserves the selling rate. Add a select input only for a new input.",
  "candidate.pricingMatrix":"Native dimensions are selection keys. Each row uses when with every axis and stored values, and variables containing prices such as base_price. Currency variables support legacy values below 100 in dollars; use integer cents of at least 100 for new base price rates. Omit unused axes. Provide every combination once. See pricing.implementation_reference.",
  "candidate.manualFormula":"For a product already using Manual Formula, set the expression and its units. billable returns total billable units before the matrix rate; final_price returns extended dollars. The native calculator applies its base minimum after formula pricing and before separate option charges. Include any surcharge that must be inside the minimum in the matrix/formula rate, with no duplicate direct charges.",
  pricingChecks:"Supply all cases as one batch with a label, width/height in finished inches, whole quantity, and selections keyed by native selection keys. For a choice adjustment, test one unchanged choice and the adjusted choice at identical size and quantity. Include expectedTotalCents when staff supplied expected totals.",
} as const;

export async function prepareTestedProductDraft(
  product: typeof products.$inferSelect,
  source: typeof pbv2TreeVersions.$inferSelect,
  input: z.infer<typeof testedProductDraftInput>,
  tx?: StaffOperationTransaction,
) {
  if (!Object.keys(input.candidate).length) throw new StaffInputValidationError([{path:"candidate",code:"missing_changes"}],"Provide at least one Product Builder change.");
  if (input.sourceTreeVersionId!==source.id) throw new StaffOperationError(409,"The source configuration changed. Read it again before preparing the draft.");
  if (input.candidate.manualFormula && product.pricingEngine!=="pricingFormula") {
    throw new StaffInputValidationError([{path:"candidate.manualFormula",code:"formula_source_mismatch"}],"This product does not use Manual Formula. Preserve its current formula source or review a source change separately.");
  }
  const {options,base,matrixUnit,pricingMatrix,manualFormula}=input.candidate;
  try {
    const applied=options ? applyPbv2OptionConfigurationMutations(source.treeJson,options) : {tree:structuredClone(source.treeJson),changes:[]};
    const {tree}=applied;
    if (base || matrixUnit || manualFormula || pricingMatrix) {
      tree.meta={...tree.meta};
      if (base || matrixUnit || pricingMatrix) {
        const pricingV2=tree.meta.pricingV2 ?? {};
        tree.meta.pricingV2={...pricingV2,
          ...(base && {base:{...pricingV2.base,...base}}),
          ...(matrixUnit && {optionMatrixPricingUnit:matrixUnit}),
        };
      }
      if (pricingMatrix) {
        tree.pricingMatrix=validateCanonicalPricingMatrixReplacement(tree,pricingMatrix);
        delete tree.meta.pricingMatrix;
      }
      if (manualFormula) {
        tree.meta.pricingFormula=manualFormula.expression;
        tree.meta.formulaOutputMeaning=manualFormula.outputMeaning;
        tree.meta.applyManualFormulaOnPublish=true;
      }
    }
    const checked=canonicalPbv2OptionConfigurationOperations.prepareEditorDraft(tree);
    const pricingChecks=await runSavedProductPricingCases(product,checked.tree,input.pricingChecks,tx,"pricingChecks");
    const mismatches=pricingChecks.flatMap((check,index)=>check.matches===false ? [{
      path:"pricingChecks["+index+"].expectedTotalCents",code:"price_mismatch",
      reason:check.label+": calculator returned $"+(check.totalCents/100).toFixed(2)+", expected $"+(check.expectedTotalCents!/100).toFixed(2)+".",
    }] : []);
    if (mismatches.length) throw new StaffInputValidationError(mismatches,"The calculator found "+mismatches.length+" price mismatch(es) across "+pricingChecks.length+" cases. No review was prepared.");
    const revision=fingerprint([product.id,product.updatedAt,source.id,source.updatedAt,checked.tree,pricingChecks], Number.POSITIVE_INFINITY);
    const matrix=extractProductOptionPricingMatrix(checked.tree);
    return {tree:checked.tree,revision,details:{
      productId:product.id,productName:product.name,previousActiveVersion:product.pbv2ActiveTreeVersionId,
      ...(source.status === 'DRAFT' && { sourceDraftVersion: source.id }),
      activationAttempted:false,willActivate:false,changes:applied.changes,pricingChecks,
      minimumChargeCents:checked.tree.meta?.pricingV2?.base?.minimumChargeCents??null,
      matrix: matrix ? {dimensions:matrix.dimensions,rows:matrix.rows.length,
        ratesCents:Array.from(new Set(matrix.rows.map(resolveProductOptionPricingMatrixBaseRateCents).filter(rate=>rate!==null))).slice(0,30)} : null,
      ...(manualFormula && {formula:manualFormula,formulaEffect:"A separate Publish approval applies the reviewed manual formula."}),
      sanitizerChanges:checked.sanitizerChanges,
    }};
  } catch(error) {
    if (error instanceof z.ZodError) throw new StaffInputValidationError(error,"Check the native Product Builder fields.");
    if (error instanceof CanonicalPbv2OptionConfigurationError || error instanceof CanonicalProductPricingError) {
      const findings=(error.findings ?? []) as {path?:string;code?:string;message?:string}[];
      throw new StaffInputValidationError(findings.length ? findings.map(f=>({path:f.path??"candidate",code:f.code??error.code,reason:f.message}))
        : [{path:"candidate",code:error.code,reason:error.message}], "The Product Builder could not prepare this configuration.");
    }
    throw error;
  }
}
