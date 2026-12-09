import type { PBV2PricingSnapshot } from './PricingService';

/** Selling-price inputs recorded by PBV2. A formula may use a different basis from physical area. */
export function summarizeCatalogCalculation(snapshot: PBV2PricingSnapshot, size: {widthIn:number; heightIn:number}) {
  const runtime = snapshot.pbv2PricingSnapshot;
  const area = size.widthIn > 0 && size.heightIn > 0 ? size.widthIn * size.heightIn / 144 : null;
  const formula = runtime?.resolvedFormulaExpression || runtime?.formula || null;
  const names = new Set(formula?.match(/[A-Za-z_][A-Za-z_0-9]*/g) ?? []);
  const inputs = Object.fromEntries(Object.entries(runtime?.formulaVariables ?? {}).filter(([key])=>names.has(key)));
  const sheet = runtime?.sheetYield;
  return {
    finishedSqFtEach:area, finishedSqFtTotal:area===null?null:size.widthIn*size.heightIn*snapshot.quantity/144,
    formula, inputs, method:snapshot.pricing.pricingMethod ?? null,
    rounding:runtime?.lastCeilResult==null ? null : {operation:'ceil',input:runtime.lastCeilInput,result:runtime.lastCeilResult},
    quantityBasis:runtime?.quantityBasisUsed ?? null,
    configuredRates:runtime?.configuredRates ?? null,
    rate:runtime?.tierResolution?.finalBaseRateUsed ?? null, tier:runtime?.tierResolution?.matchedTierLabel ?? null,
    minimumApplied:runtime?.minimumApplied ?? null,
    billedSheets:sheet?.billedSheets ?? null,
    billableSqFt: typeof inputs.billable_sqft === 'number' ? inputs.billable_sqft :
      names.has('billed_sheet_sqft') ? sheet?.billedSheetSqft ?? null : null,
    baseCents:snapshot.pricing.baseCents, optionsCents:snapshot.pricing.optionsCents,
    lineTotalCents:snapshot.pricing.totalCents,
  };
}
