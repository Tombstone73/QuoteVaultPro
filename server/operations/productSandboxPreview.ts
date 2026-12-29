import {and, eq, inArray} from 'drizzle-orm';
import {materials,pbv2TreeVersions,pricingFormulas,products} from '@shared/schema';
import {pbv2ToRuntimeSelectionContext} from '@shared/pbv2/pricingAdapter';
import {db} from '../db';
import {collectPbv2WeightMaterialIds} from '../services/pbv2WeightResolver';
import {validatePricingPreviewRequest,type PreviewErrorEnvelope} from '../services/pricing/pricingPreviewValidation';
import {defineStaffRead,StaffInputValidationError,StaffOperationError,type StaffOperationTransaction} from './index';
import {z} from 'zod';
import { boundedStaffDocument } from './boundedStaffDocument';
export class PreviewRejected extends StaffInputValidationError {
  constructor(status:number,readonly envelope:PreviewErrorEnvelope){
    super(envelope.details.map(({path,message,expected}) => ({
      path, code:envelope.errorCode, reason:expected ? message + " Expected " + expected + "." : message,
    })),envelope.message);
    this.status = status;
  }

  override readonly status: number;
}
type Store = typeof db | StaffOperationTransaction;
async function evaluate(organizationId:string,body:Record<string,unknown>,store:Store = db){
      const {
        pricingFormulaOverride,
        manualFormulaText,
        pricingFormulaId,
        formulaSourceMode,
        pricingProfileKey,
        pricingProfileConfig,
        formulaVariables,
        productPrimaryMaterialId,
        debug,
      } = body;

      // Validate + normalize the (TEMP, editor-only) preview payload. On rejection
      // we return a structured envelope so the sandbox can show actionable detail.
      const validation = validatePricingPreviewRequest(body);
      if (!validation.ok) {
        throw new PreviewRejected(validation.status, validation.envelope);
      }
      const { treeJson, widthNum, heightNum, quantityNum, pbv2ExplicitSelections, measurementMode } = validation.normalized;
      const normalizedFormulaSourceMode = typeof formulaSourceMode === "string" && formulaSourceMode.trim()
        ? formulaSourceMode.trim()
        : undefined;
      const sourceModeIsLibrary = normalizedFormulaSourceMode === "library" || normalizedFormulaSourceMode === "formulaLibrary";
      const overrideFormula = !sourceModeIsLibrary && typeof pricingFormulaOverride === "string" && pricingFormulaOverride.trim()
        ? pricingFormulaOverride
        : undefined;
      let pricingFormulaLibrary: { id: string; name?: string | null; code?: string | null; expression: string; config?: Record<string, any> | null } | undefined;
      const normalizedPricingFormulaId = typeof pricingFormulaId === "string" && pricingFormulaId.trim()
        ? pricingFormulaId.trim()
        : "";
      if (normalizedPricingFormulaId) {
        const [formula] = await store
          .select({
            id: pricingFormulas.id,
            name: pricingFormulas.name,
            code: pricingFormulas.code,
            expression: pricingFormulas.expression,
            config: pricingFormulas.config,
          })
          .from(pricingFormulas)
          .where(and(eq(pricingFormulas.id, normalizedPricingFormulaId), eq(pricingFormulas.organizationId, organizationId)))
          .limit(1);
        if (typeof formula?.expression === "string" && formula.expression.trim()) {
          pricingFormulaLibrary = { id: formula.id, name: formula.name, code: formula.code, expression: formula.expression, config: formula.config as any };
        } else {
          return ({
            success: false,
            message: "Formula Library selection could not be resolved",
            errors: [{
              code: "PBV2_E_FORMULA_LIBRARY_NOT_FOUND",
              message: `Selected Formula Library item '${normalizedPricingFormulaId}' could not be resolved.`,
            }],
            debug: {
              pricingSystem: "pbv2",
              formulaRaw: "",
              variables: {},
              formulaSourceMode: "library",
              resolvedFormulaSource: "none",
              resolvedFormulaId: normalizedPricingFormulaId,
              resolvedFormulaName: null,
              resolvedFormulaExpression: "",
              manualFormulaPresent: (
                (typeof pricingFormulaOverride === "string" && pricingFormulaOverride.trim().length > 0) ||
                (typeof manualFormulaText === "string" && manualFormulaText.trim().length > 0)
              ),
              manualFormulaIgnored: (
                (typeof pricingFormulaOverride === "string" && pricingFormulaOverride.trim().length > 0) ||
                (typeof manualFormulaText === "string" && manualFormulaText.trim().length > 0)
              ),
              errors: [{
                code: "PBV2_E_FORMULA_LIBRARY_NOT_FOUND",
                message: `Selected Formula Library item '${normalizedPricingFormulaId}' could not be resolved.`,
              }],
            },
          });
        }
      } else if (sourceModeIsLibrary) {
        return ({
          success: false,
          message: "Formula Library mode is selected, but no Formula Library item is selected",
          errors: [{
            code: "PBV2_E_FORMULA_LIBRARY_NOT_FOUND",
            message: "Formula Library mode is selected, but no Formula Library item is selected.",
          }],
          debug: {
            pricingSystem: "pbv2",
            formulaRaw: "",
            variables: {},
            formulaSourceMode: "library",
            resolvedFormulaSource: "none",
            resolvedFormulaId: null,
            resolvedFormulaName: null,
            resolvedFormulaExpression: "",
            manualFormulaPresent: (
              (typeof pricingFormulaOverride === "string" && pricingFormulaOverride.trim().length > 0) ||
              (typeof manualFormulaText === "string" && manualFormulaText.trim().length > 0)
            ),
            manualFormulaIgnored: (
              (typeof pricingFormulaOverride === "string" && pricingFormulaOverride.trim().length > 0) ||
              (typeof manualFormulaText === "string" && manualFormulaText.trim().length > 0)
            ),
            errors: [{
              code: "PBV2_E_FORMULA_LIBRARY_NOT_FOUND",
              message: "Formula Library mode is selected, but no Formula Library item is selected.",
            }],
          },
        });
      }

      const { evaluatePricingPreviewFromTree } = await import("../services/pricing/PricingService");
      const normalizedPrimaryMaterialId = typeof productPrimaryMaterialId === "string" && productPrimaryMaterialId.trim()
        ? productPrimaryMaterialId.trim()
        : null;
      let materialRecords: any[] = [];
      if (debug) {
        const runtimeSelectionContext = pbv2ToRuntimeSelectionContext(treeJson, pbv2ExplicitSelections, {
          widthIn: widthNum,
          heightIn: heightNum,
          quantity: quantityNum,
          sqft: (widthNum * heightNum) / 144,
        });
        const materialIds = collectPbv2WeightMaterialIds({
          runtimeSelectionContext,
          productPrimaryMaterialId: normalizedPrimaryMaterialId,
        });
        if (materialIds.length > 0) {
          materialRecords = await store
            .select()
            .from(materials)
            .where(and(eq(materials.organizationId, organizationId), inArray(materials.id, materialIds)));
        }
      }

      const result = evaluatePricingPreviewFromTree({
        treeJson,
        widthIn: widthNum,
        heightIn: heightNum,
        quantity: quantityNum,
        pbv2ExplicitSelections,
        pricingFormulaOverride: overrideFormula,
        manualFormulaText: typeof manualFormulaText === "string" ? manualFormulaText : undefined,
        formulaSourceMode: normalizedFormulaSourceMode as any,
        pricingFormulaLibrary,
        pricingProfileKey: typeof pricingProfileKey === "string" ? pricingProfileKey : undefined,
        pricingProfileConfig: pricingProfileConfig ?? undefined,
        measurementMode,
        formulaVariables: formulaVariables && typeof formulaVariables === "object" && !Array.isArray(formulaVariables)
          ? formulaVariables as Record<string, number>
          : undefined,
        productPrimaryMaterialId: normalizedPrimaryMaterialId,
        materialRecords,
        debug: Boolean(debug),
      });

      return ({
        success: true,
        data: result,
      });
}

const selections = z.record(z.union([z.string().max(255), z.number().finite(), z.boolean(), z.array(z.string().max(255)).max(40),z.null()]));
export const productPricingCase = z.object({
  label: z.string().trim().min(1).max(100),
  width: z.number().positive().finite().optional(),
  height: z.number().positive().finite().optional(),
  quantity: z.number().int().positive().safe(),
  selections: boundedStaffDocument(selections).optional(),
  expectedTotalCents: z.number().int().nonnegative().safe().optional(),
}).strict();
export const productPricingCases = z.array(productPricingCase).min(1).max(20);

function rejectedPricing(error: unknown, prefix = ""): StaffInputValidationError {
  if (error instanceof StaffInputValidationError) {
    if (!prefix) return error;
    return new StaffInputValidationError(error.issues.map(issue => ({...issue,path:prefix + issue.path})),error.message);
  }
  if (error instanceof z.ZodError) {
    const validation = new StaffInputValidationError(error, "The PBV2 calculator rejected fields in the preview.");
    return rejectedPricing(validation,prefix);
  }
  const failure = error as {code?: unknown; details?: unknown} | null;
  const paths = {
    PBV2_FORMULA_ERROR: "pricingFormulaOverride",
    PBV2_PRICING_MATRIX_MISSING_SELECTION: "optionSelectionsJson",
    PBV2_PRICING_MATRIX_ROW_NOT_FOUND: "treeJson.pricingMatrix.rows",
    PBV2_PRICING_MATRIX_INVALID_VARIABLE: "treeJson.pricingMatrix.rows",
    PBV2_OPTION_RULE_VALIDATION_FAILED: "optionSelectionsJson",
  } as const;
  if (failure && typeof failure.code === 'string' && Object.hasOwn(paths,failure.code)) {
    const code = failure.code as keyof typeof paths;
    const details = Array.isArray(failure.details) ? failure.details : [];
    const issues = details.slice(0, 12).map(({path,message}: {path?:string;message?:string}) => ({
      path: prefix + (path || paths[code]), code, reason: message,
    }));
    return new StaffInputValidationError(issues.length ? issues : [{path:prefix + paths[code], code}], "The PBV2 calculator could not price this configuration.");
  }
  throw error;
}

type ProductPricingConfiguration = Pick<typeof products.$inferSelect, 'organizationId'> & Partial<Pick<typeof products.$inferSelect,
  'pricingFormula' | 'pricingEngine' | 'pricingFormulaId' | 'measurementMode' | 'pricingProfileKey' | 'pricingProfileConfig' | 'primaryMaterialId'>>;

export async function runSavedProductPricingCases(product: ProductPricingConfiguration, tree: Record<string, any>,
  cases: z.infer<typeof productPricingCases>, store: Store = db, path = 'cases') {
  const results = [];
  const formula = tree.meta?.applyManualFormulaOnPublish === true ? tree.meta.pricingFormula : product.pricingFormula;
  for (let index=0;index<cases.length;index++) {
    const {label,width,height,quantity,selections,expectedTotalCents}=cases[index];
    try {
      const raw = await evaluate(product.organizationId,{
        width,height,quantity,treeJson:tree,optionSelectionsJson:selections,
        formulaSourceMode:product.pricingEngine,pricingFormulaId:product.pricingFormulaId,
        pricingFormulaOverride:formula,manualFormulaText:formula,measurementMode:product.measurementMode,
        pricingProfileKey:product.pricingProfileKey,pricingProfileConfig:product.pricingProfileConfig,productPrimaryMaterialId:product.primaryMaterialId,
      },store);
      if (!raw.data) throw new StaffInputValidationError([{path:'pricingFormulaId', code:'PBV2_E_FORMULA_LIBRARY_NOT_FOUND'}],raw.message);
      const totalCents = Math.round(raw.data.totalPrice * 100);
      results.push({label,width:width??null,height:height??null,quantity,selections:selections??{},totalCents,
        ...(expectedTotalCents !== undefined && {expectedTotalCents, matches:totalCents === expectedTotalCents})});
    } catch(error) {
      const rejected = rejectedPricing(error, path + '[' + index + '].');
      throw new StaffInputValidationError(rejected.issues,label + ': ' + rejected.message);
    }
  }
  return results;
}
const savedCases = z.object({productId:z.string().min(1).max(160),treeVersionId:z.string().uuid(),cases:productPricingCases}).strict();
const previewInput=savedCases.partial().extend({formJson:z.string().min(2).optional()}).strict().refine(input=>
  input.formJson ? !input.productId && !input.treeVersionId && !input.cases : !!input.productId && !!input.treeVersionId && !!input.cases,
  {message:"Supply a native editor form or a saved product, tree version, and pricing cases."});

export const productSandboxPreview=defineStaffRead({
  id:'products.preview_draft_pricing',
  description:'Run the Product Builder calculator without saving. Use a saved product and tree version ID for a batch, or provide a native temporary form.',
  inputGuidance:{
    cases:'Width and height are finished inches. Quantity is whole pieces. Selections map native selection keys to stored choice values (not labels). Omit keys for defaults. Totals and references to expectedTotalCents are integer cents.',
    treeVersionId:'Take the active or draft ID from products.live_configuration. This uses that saved configuration and pricing settings; no tree payload is necessary.',
    formJson:'Editor compatibility: JSON object with treeJson, width, height, quantity, optionSelectionsJson and measurementMode. For manual formulas use pricingFormulaOverride. For library formulas use formulaSourceMode=library with pricingFormulaId. See pricing.implementation_reference for schema and working examples.',
  },
  available:()=>true,authorize:()=>{},transports:[{method:'POST',path:'/api/pbv2/pricing-preview'}],
  input:previewInput,
  read:async(actor,input)=>{
    if (input.formJson) {
      let form;
      try { form=JSON.parse(input.formJson); } catch { throw new StaffInputValidationError([{path:'formJson',code:'invalid_json'}],'Invalid preview JSON'); }
      // Preserve the native browser error envelope, including the calculator's richer debug response.
      try { return await evaluate(actor.organizationId,form??{}); }
      catch(error) {
        if (error instanceof z.ZodError && actor.sourceContext) throw rejectedPricing(error,'formJson.');
        if (!(error instanceof PreviewRejected) && actor.sourceContext) throw rejectedPricing(error,'formJson.');
        throw error;
      }
    }
    const {productId,treeVersionId,cases}=savedCases.parse(input);
    const [product]=await db.select().from(products).where(and(eq(products.id,productId),eq(products.organizationId,actor.organizationId))).limit(1);
    if(!product)throw new StaffOperationError(404,'Product not found');
    const [version]=await db.select().from(pbv2TreeVersions).where(and(eq(pbv2TreeVersions.organizationId,actor.organizationId),eq(pbv2TreeVersions.productId,product.id),
      eq(pbv2TreeVersions.id,treeVersionId),inArray(pbv2TreeVersions.status,['ACTIVE','DRAFT']))).limit(1);
    if(!version || (version.status==='ACTIVE' && product.pbv2ActiveTreeVersionId!==version.id))throw new StaffOperationError(409,'Choose a current active or draft configuration for this product.');
    if(version.status==='DRAFT' && actor.organizationRole!=='admin' && actor.organizationRole!=='owner')throw new StaffOperationError(403,'Product Builder draft access is required.');
    return {productId:product.id,treeVersionId:version.id,cases:await runSavedProductPricingCases(product,version.treeJson,cases)};
  },
  projectForDispatch:(_actor,raw)=>{
    const result=raw as Awaited<ReturnType<typeof evaluate>> | {cases:unknown};
    if ('cases' in result) return result;
    if(!result.data) return {success:false,message:result.message,errors:result.errors};
    const {totalPrice,unitPrice,breakdown}=result.data;
    return {success:true,totalPrice,unitPrice,basePrice:breakdown.basePrice,optionsPrice:breakdown.optionsPrice};
  },
});
