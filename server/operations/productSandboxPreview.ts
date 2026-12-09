import {and, eq, inArray} from 'drizzle-orm';
import {materials,pricingFormulas} from '@shared/schema';
import {pbv2ToRuntimeSelectionContext} from '@shared/pbv2/pricingAdapter';
import {db} from '../db';
import {collectPbv2WeightMaterialIds} from '../services/pbv2WeightResolver';
import {validatePricingPreviewRequest,type PreviewErrorEnvelope} from '../services/pricing/pricingPreviewValidation';
import {defineStaffRead,StaffOperationError} from './index';
import {z} from 'zod';
export class PreviewRejected extends StaffOperationError {constructor(status:number,readonly envelope:PreviewErrorEnvelope){super(status,envelope.message);}}
async function evaluate(organizationId:string,body:Record<string,unknown>){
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
        const [formula] = await db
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
          materialRecords = await db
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
export const productSandboxPreview=defineStaffRead({id:'products.preview_draft_pricing',description:'Evaluate a temporary PBV2 editor form without saving a tree. Use the native pricing-preview fields in formJson.',available:()=>true,authorize:()=>{},transports:[{method:'POST',path:'/api/pbv2/pricing-preview'}],input:z.object({formJson:z.string().min(2)}).strict(),read:async(actor,{formJson})=>{let form;try{form=JSON.parse(formJson);}catch{throw new StaffOperationError(400,'Invalid preview JSON');}return evaluate(actor.organizationId,form??{});},projectForDispatch:(_actor,raw)=>{const result=raw as Awaited<ReturnType<typeof evaluate>>;if(!('data' in result)||!result.data)return {success:false};const {totalPrice,unitPrice,breakdown}=result.data;return {success:true,totalPrice,unitPrice,basePrice:breakdown.basePrice,optionsPrice:breakdown.optionsPrice};}});
