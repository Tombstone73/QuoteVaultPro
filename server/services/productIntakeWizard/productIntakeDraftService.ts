import { randomUUID } from "crypto";
import { and, eq, inArray, or } from "drizzle-orm";
import {
  auditLogs,
  materials,
  pbv2OptionGroupTemplates,
  pbv2TreeVersions,
  pricingFormulas,
  productIntakeAnswers,
  productIntakeSessions,
  products,
  productTypes,
} from "@shared/schema";
import {
  productIntakeBriefSchema,
  productIntakeSessionSchema,
  type ProductIntakeBrief,
  type ProductIntakeDraftQuality,
  type ProductIntakeMatrixDraft,
  type ProductIntakeMatrixReadiness,
  type ProductIntakeOption,
  type ProductIntakeOptionChoice,
  type ProductIntakeSession,
} from "@shared/productIntakeWizardSchemas";
import {
  validateOptionTreeV2,
  type ChoicePricingOverride,
  type OptionTreeV2,
  type PricingImpact,
  type PricingV2Tier,
} from "@shared/optionTreeV2";
import type { Pbv2FixedDimensions } from "@shared/pbv2/fixedDimensions";
import type { ProductOptionPricingMatrix } from "@shared/productOptionPricingMatrix";
import type { ProductOptionRule } from "@shared/productOptionRules";
import { cloneTemplateIntoTree } from "@shared/pbv2/optionGroupTemplates";
import { buildProductIntakeQuantityMetadata, type ProductIntakeQuantityPricingBehavior } from "@shared/productIntakeQuantityMetadata";
import { isProductIntakeOptionQuestion } from "@shared/productIntakeWizardSchemas";
import { db as defaultDb } from "../../db";
import { productDesignConfigRepository } from "../../storage/productDesignConfig.repo";
import { normalizeChoicePricingAnswer, stripDefaultChoiceAnnotation } from "./productIntakeOptionHelpers";
import { correctedStateBlockers, ProductIntakeSessionError, validateProductIntakeCorrectionReferences } from "./productIntakeSessionService";
import { findIntakeSellingRate, intakePieceRates, intakeSqftRates } from "./productIntakeSellingRates";
import { explicitQuantityBreaks, hasQuantityTierLanguage, parseNaturalLanguageQuantityTiers, quantityTierTableLines } from "./quantityTierParsing";
import { canonicalProductMaterialProposalFromTrustedId, validateCanonicalProductMaterialSelection } from "../products/canonicalProductMaterialOperations";

export type ProductIntakeDraftTemplateRow = {
  id: string;
  templateTree: Record<string, any>;
};

export type ProductIntakeDraftCreationResult = {
  productId: string;
  pbv2TreeVersionId: string;
  draftQuality: ProductIntakeDraftQuality;
  session: ProductIntakeSession;
};

export type ProductIntakeDraftCreator = {
  createDraftFromSession(args: {
    organizationId: string;
    sessionId: string;
    userId: string | null;
    userName?: string | null;
    /** Present only for a confirmation-bound assistant command. */
    assistantAudit?: {
      command: "products.create_inactive_draft@v1";
      planId: string;
      idempotencyKey: string;
      correlationId: string;
      confirmationConsumed: true;
    };
  }): Promise<ProductIntakeDraftCreationResult>;
};

type IntakePricingBase = {
  perSqftCents?: number;
  perPieceCents?: number;
  minimumChargeCents?: number;
};

type IntakePricingAnalysis = {
  base: IntakePricingBase;
  qtyTiers: PricingV2Tier[];
  sources: string[];
  warnings: string[];
  likelyMatrixPricing: boolean;
  candidateDimensions: string[];
  matrixReadiness: ProductIntakeMatrixReadiness;
  matrixEvidence: string[];
};

type ProductIntakeAnswerLike = {
  questionKey: string;
  answer: unknown;
};

type ProductIntakeFormulaAssignment = {
  code: string;
  name: string;
  pricingProfileKey: string;
  expression: string;
  config: Record<string, unknown>;
  pricingFormulaId?: string | null;
  formulaTemplateId?: string;
};

const STICKER_ADJUSTED_ROUNDED_SQFT_FORMULA: ProductIntakeFormulaAssignment = {
  code: "STICKER_ADJUSTED_ROUNDED_SQFT",
  name: "Sticker adjusted rounded square feet",
  pricingProfileKey: "default",
  expression: "ceil(((w + 0.25) * (h + 0.25)) * q / 144) * base_price",
  config: { formulaOutputMeaning: "final_price" },
};

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapSession(row: typeof productIntakeSessions.$inferSelect): ProductIntakeSession {
  const brief = productIntakeBriefSchema.parse(row.aiBriefJson);
  return productIntakeSessionSchema.parse({
    id: row.id,
    organizationId: row.organizationId,
    sourceType: row.sourceType,
    sourceFingerprint: row.sourceFingerprint,
    brief,
    confidence: row.confidenceJson ?? null,
    missingDecisions: Array.isArray(row.missingDecisionsJson) ? row.missingDecisionsJson : null,
    status: row.status,
    createdProductId: row.createdProductId,
    createdPbv2TreeVersionId: row.createdPbv2TreeVersionId,
    createdByUserId: row.createdByUserId,
    updatedByUserId: row.updatedByUserId,
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
    abandonedAt: row.abandonedAt ? toIso(row.abandonedAt) : null,
  });
}

function compactText(value: string | null | undefined, fallback: string): string {
  const normalized = String(value ?? "").replace(/\s+/g, " ").trim();
  return normalized || fallback;
}

/** Only persist a nesting setting when the intake source stated it explicitly. */
function latestExplicitCorrection(sourceText: string): string {
  const marker = "Explicit Product Intake correction (new explicit values override all prior assumptions):";
  const markerIndex = sourceText.lastIndexOf(marker);
  return markerIndex >= 0 ? sourceText.slice(markerIndex) : sourceText;
}

function explicitAllowRotation(sourceText: string): boolean | null {
  const explicit = latestExplicitCorrection(sourceText);
  if (/\b(?:leave|clear|unset)\b[\s\S]{0,100}\brotation\b[\s\S]{0,40}\b(?:unset|clear|not set)\b|\bleave\s+rotation\s+unset\b/i.test(explicit)) return null;
  if (/\b(?:allow|allows|allowed)\s+rotation\b|\brotation\s+(?:allowed|enabled)\b/i.test(explicit)) return true;
  if (/\b(?:do not allow|no)\s+rotation\b|\brotation\s+(?:not allowed|disabled)\b/i.test(explicit)) return false;
  return null;
}

function explicitSheetOrRollConfig(sourceText: string): Record<string, unknown> {
  const explicit = latestExplicitCorrection(sourceText);
  if (/\b(?:leave|clear|unset)\b[\s\S]{0,100}\bsheet(?:\s+settings?)?\b[\s\S]{0,40}\b(?:unset|clear|not set)\b|\bleave\s+sheet(?:\s+settings?)?\s+unset\b/i.test(explicit)) return {};
  const match = explicit.match(/\b(\d{1,3}(?:\.\d+)?)\s*[x×]\s*(\d{1,3}(?:\.\d+)?)\s*(sheets?|sheet|rolls?|roll)\b/i);
  if (!match) return {};
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) return {};
  return /^roll/i.test(match[3])
    ? { rollWidthIn: width, rollLengthFt: height, materialType: "roll" }
    : { sheetWidth: width, sheetHeight: height, materialType: "sheet" };
}

function unique(values: Array<string | null | undefined>): string[] {
  return Array.from(new Set(values.map((value) => String(value ?? "").trim()).filter(Boolean)));
}

function collectBriefText(brief: ProductIntakeBrief, extraText?: string | null, sourceJson?: unknown): string {
  const values: string[] = [];
  const push = (value: unknown) => {
    if (typeof value === "string" && value.trim()) values.push(value.trim());
  };
  push(extraText);
  push(brief.pricingAnalysis.behavior);
  push(brief.pricingAnalysis.notes);
  push(brief.quantityBehavior.behavior);
  push(brief.quantityBehavior.notes);
  for (const evidence of [
    ...brief.sourceEvidence,
    ...brief.pricingAnalysis.evidence,
    ...brief.quantityBehavior.evidence,
    ...brief.draftWarnings.flatMap((warning) => warning.evidence),
  ]) {
    push(evidence.label);
    push(evidence.value);
    push(evidence.reason);
  }
  if (sourceJson != null) {
    try {
      push(JSON.stringify(sourceJson));
    } catch {
      // Ignore non-serializable debug payloads; source text/evidence still covers normal intake.
    }
  }
  return values.join("\n");
}

function dollarsToCents(value: string): number | null {
  const parsed = Number(value.replace(/,/g, ""));
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.round(parsed * 100);
}

function positiveCentsFromAnswer(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.round(value * 100);
  if (typeof value === "string" && value.trim()) return dollarsToCents(value.trim().replace(/^\$/, ""));
  return null;
}

function firstPriceMatch(text: string, patterns: RegExp[]): { cents: number; source: string } | null {
  const authoritativeText = latestExplicitCorrection(text);
  for (const pattern of patterns) {
    pattern.lastIndex = 0;
    const match = pattern.exec(authoritativeText);
    const amount = match?.[1];
    if (!amount) continue;
    const cents = dollarsToCents(amount);
    if (cents == null) continue;
    return { cents, source: match[0].trim() };
  }
  return null;
}

function extractPricingFromText(text: string): Pick<IntakePricingAnalysis, "base" | "sources"> {
  const base: IntakePricingBase = {};
  const sources: string[] = [];
  const perSqft = findIntakeSellingRate(latestExplicitCorrection(text), intakeSqftRates);
  if (perSqft) {
    base.perSqftCents = perSqft.cents;
    sources.push(perSqft.source);
  }
  const perPiece = findIntakeSellingRate(latestExplicitCorrection(text), intakePieceRates);
  if (perPiece) {
    base.perPieceCents = perPiece.cents;
    sources.push(perPiece.source);
  }
  const minimum = firstPriceMatch(text, [
    /(?:minimum|min(?:imum)?\s*(?:charge|order)?|setup\s*minimum)\s*[:=]?\s*\$(\d[\d,]*(?:\.\d{1,2})?)/i,
    /\$(\d[\d,]*(?:\.\d{1,2})?)\s*(?:minimum|min(?:imum)?(?:\s*charge)?)\b/i,
  ]);
  if (minimum) {
    base.minimumChargeCents = minimum.cents;
    sources.push(minimum.source);
  }
  return { base, sources };
}

function mergeAnswerPricing(base: IntakePricingBase, answers: ProductIntakeAnswerLike[] = []): { base: IntakePricingBase; sources: string[] } {
  const next = { ...base };
  const sources: string[] = [];
  for (const answer of answers) {
    const cents = positiveCentsFromAnswer(answer.answer);
    if (cents == null) continue;
    if (answer.questionKey === "base-price-per-sqft") {
      next.perSqftCents = cents;
      sources.push("Product Intake answer: base price per square foot");
    }
    if (answer.questionKey === "base-price-per-piece") {
      next.perPieceCents = cents;
      sources.push("Product Intake answer: base price per piece");
    }
    if (answer.questionKey === "minimum-charge") {
      next.minimumChargeCents = cents;
      sources.push("Product Intake answer: minimum charge");
    }
  }
  return { base: next, sources };
}

function hasBasePricing(base: IntakePricingBase): boolean {
  return Number(base.perSqftCents) > 0 || Number(base.perPieceCents) > 0 || Number(base.minimumChargeCents) > 0;
}

function hasConfiguredPricing(base: IntakePricingBase, qtyTiers: PricingV2Tier[]): boolean {
  return hasBasePricing(base) || qtyTiers.some((tier) => Number(tier.perPieceCents) > 0);
}

const NO_MATRIX_READINESS: ProductIntakeMatrixReadiness = {
  required: false,
  matrixType: "NONE",
  matrixDimensions: [],
  matrixConfidence: 0,
  reasoning: [],
  recommendedSetup: "No pricing matrix setup is recommended from the current intake signals.",
  detectedSizes: [],
  detectedQuantityBreaks: [],
  detectedMaterials: [],
  detectedPricingSignals: [],
  noMatrixRowsGenerated: true,
};

function extractSizeSignals(brief: ProductIntakeBrief, text: string): string[] {
  const sourceSizes = Array.from(text.matchAll(/\b(\d{1,3}(?:\.\d+)?)\s*(?:"|in|inch(?:es)?)?\s*(?:wide|w)?\s*(?:x|×|by)\s*(\d{1,3}(?:\.\d+)?)\s*(?:"|in|inch(?:es)?)?\s*(?:high|h)?\b/gi))
    .map((match) => `${match[1]}x${match[2]}`);
  const optionSizes = [...brief.requiredOptions, ...brief.optionalOptions]
    .filter(isSizeOption)
    .flatMap((option) => option.sampleValues)
    .filter((value) => /\d/.test(value));
  return unique([...sourceSizes, ...optionSizes]).slice(0, 30);
}

function extractQuantityBreaks(brief: ProductIntakeBrief, text: string): number[] {
  const values = new Set<number>();
  const pushNumber = (value: unknown) => {
    const parsed = Number(String(value ?? "").replace(/[^0-9.]/g, ""));
    if (Number.isInteger(parsed) && parsed > 0 && parsed <= 100000) values.add(parsed);
  };

  for (const option of [...brief.requiredOptions, ...brief.optionalOptions]) {
    const optionText = `${option.label} ${option.normalizedGroup}`.toLowerCase();
    if (!/\b(qty|quantity|quantities|tier|tiers|break|breaks)\b/.test(optionText)) continue;
    option.sampleValues.forEach(pushNumber);
  }

  explicitQuantityBreaks(text).forEach(pushNumber);

  return Array.from(values).sort((a, b) => a - b).slice(0, 30);
}

function parseFixedDimensionText(value: string): Pbv2FixedDimensions | null {
  const match = value.match(/\b(\d{1,3}(?:\.\d+)?)\s*(?:"|in|inch(?:es)?)?\s*(?:wide|w)?\s*(?:x|×|by)\s*(\d{1,3}(?:\.\d+)?)\s*(?:"|in|inch(?:es)?)?\s*(?:high|h)?\b/i);
  if (!match) return null;
  const widthIn = Number(match[1]);
  const heightIn = Number(match[2]);
  if (!Number.isFinite(widthIn) || widthIn <= 0 || !Number.isFinite(heightIn) || heightIn <= 0) return null;
  return {
    widthIn,
    heightIn,
    unit: "in",
    label: `${widthIn}" x ${heightIn}"`,
    source: "product_intake",
    confidence: 95,
  };
}

function fixedDimensionsForBrief(
  brief: ProductIntakeBrief,
  sizeOption: ProductIntakeOption | null,
  text: string,
  sizeMode: SizeMode,
): Pbv2FixedDimensions | null {
  if (sizeMode !== "fixed_dropdown" || hasMultipleSelectableFixedSizeChoices(sizeOption)) return null;
  const sources = [
    ...(sizeOption?.sampleValues ?? []),
    ...extractSizeSignals(brief, text),
    text,
  ];
  for (const source of sources) {
    const parsed = parseFixedDimensionText(String(source ?? ""));
    if (parsed) return parsed;
  }
  return null;
}

function sizeMetadataForBrief(args: {
  brief: ProductIntakeBrief;
  sizeOption: ProductIntakeOption | null;
  sizeMode: SizeMode;
  fixedDimensions: Pbv2FixedDimensions | null;
}) {
  const sourceOptions = args.sizeOption
    ? [{
      label: args.sizeOption.label,
      normalizedGroup: args.sizeOption.normalizedGroup,
      required: args.sizeOption.required,
      confidence: args.sizeOption.confidence,
      sampleValues: args.sizeOption.sampleValues,
      sourcePaths: args.sizeOption.sourcePaths,
    }]
    : [];

  if (args.fixedDimensions) {
    return {
      behavior: "fixed_dimensions" as const,
      fixedDimensions: args.fixedDimensions,
      customerFacingOptionGenerated: false,
      sourceOptions,
      warning: "Fixed size is stored as product metadata and was not generated as a PBV2 Size option.",
    };
  }

  if (args.sizeMode === "custom_dimension") {
    return {
      behavior: "custom_dimensions" as const,
      customerFacingOptionGenerated: false,
      sourceOptions,
      warning: "Custom width and height are stored as required line-item dimensions and were not generated as a PBV2 Size option.",
    };
  }

  return {
    behavior: "none" as const,
    customerFacingOptionGenerated: false,
    sourceOptions,
    warning: null,
  };
}

function hasProductSignal(text: string, patterns: RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(text));
}

function isStickerFormulaProduct(brief: ProductIntakeBrief, text: string): boolean {
  const haystack = `${text}\n${brief.productIdentity.likelyProductName.value ?? ""}\n${brief.productIdentity.category.value ?? ""}\n${brief.productIdentity.productType.value ?? ""}\n${brief.pricingAnalysis.behavior}\n${brief.pricingAnalysis.notes ?? ""}`;
  const isSticker = /sticker|stickers|decal|decals|label|labels|vinyl/i.test(haystack);
  const customSize = /custom\s+(?:size|width|height)|width\s*\/\s*height|width\s+and\s+height|custom_size/i.test(haystack) ||
    /custom|dimension|width|height/i.test(`${brief.sizeBehavior.behavior} ${brief.sizeBehavior.notes ?? ""}`);
  const formulaDriven = /formula|rounded\s+sqft|round(?:ed)?\s+square\s+foot|ceil|adjusted\s+dimensions|add\s+0\.25|0\.25"?\s+to\s+width|0\.25"?\s+to\s+height|square\s+footage|sqft/i.test(haystack);
  return isSticker && customSize && formulaDriven;
}

function formulaAssignmentForBrief(brief: ProductIntakeBrief, text: string, answers: ProductIntakeAnswerLike[] = []): ProductIntakeFormulaAssignment | null {
  if (brief.corrections?.pricingFormulaId === null || (brief.corrections?.pricingModel && brief.corrections.pricingModel !== "formula")) return null;
  const selected = answers.find(({ questionKey }) => questionKey === "choose-pricing-formula")?.answer;
  if (selected === "MANUAL_REVIEW") return null;
  if (selected === "STICKER_ADJUSTED_ROUNDED_SQFT") return STICKER_ADJUSTED_ROUNDED_SQFT_FORMULA;
  if (selected === "DEFAULT_SQFT") return null; // Native area pricing without a custom formula.
  if (!isStickerFormulaProduct(brief, text)) return null;
  return STICKER_ADJUSTED_ROUNDED_SQFT_FORMULA;
}

/**
 * Quantity-only is a product measurement contract, not merely a presentation
 * hint.  Prefer the normalized brief when it is available so an AI-derived
 * brief and its source text cannot disagree about whether dimensions apply.
 */
function isQuantityOnlyIntake(brief: ProductIntakeBrief, sourceText: string): boolean {
  if (brief.workflowIntent === "service_fee") return true;
  if (brief.corrections?.sizeBehavior) return brief.corrections.sizeBehavior === "none";
  return brief.sizeBehavior.behavior === "none"
    || /\b(?:quantity[-\s]?only|service\s+(?:product|fee)|service[-\s]?fee)\b/i.test(sourceText);
}

function explicitlyRequiresProductionJob(sourceText: string): boolean {
  const explicitRequirement = /\b(?:(?:requires?|needs?)\s+(?:a\s+)?production\s+job|production\s+job\s+(?:is\s+)?required)\b/i;
  const explicitExclusion = /\b(?:does\s+not|doesn't|do\s+not|no)\s+(?:require|need|have)\s+(?:a\s+)?production\s+job\b/i;
  return explicitRequirement.test(sourceText) && !explicitExclusion.test(sourceText);
}

function optionTextForMatrix(brief: ProductIntakeBrief): string {
  return [...brief.requiredOptions, ...brief.optionalOptions]
    .map((option) => `${option.label} ${option.normalizedGroup} ${option.sampleValues.join(" ")}`)
    .join(" ")
    .toLowerCase();
}

function recommendationForMatrixType(matrixType: ProductIntakeMatrixReadiness["matrixType"]): string {
  if (matrixType === "SIZE_QUANTITY") return "Create a PBV2 pricing matrix with Size as the selectable dimension and line item quantity tiers or row-level quantity tiers before publish.";
  if (matrixType === "QUANTITY_STOCK") return "Create a PBV2 pricing matrix using Stock/Material choices with quantity-tier pricing before publish.";
  if (matrixType === "SIZE_MATERIAL") return "Create a PBV2 pricing matrix using Size and Material/Stock dimensions before publish.";
  if (matrixType === "QUANTITY_TIER") return "Configure PBV2 quantity tiers before publish; a full option matrix may not be needed unless another selectable dimension affects price.";
  if (matrixType === "MULTI_DIMENSION") return "Create a PBV2 pricing matrix with each detected selectable dimension and review quantity-tier behavior before publish.";
  return NO_MATRIX_READINESS.recommendedSetup;
}

function detectMatrixPricing(brief: ProductIntakeBrief, text: string): Pick<IntakePricingAnalysis, "likelyMatrixPricing" | "candidateDimensions" | "matrixEvidence" | "matrixReadiness"> {
  const lower = text.toLowerCase();
  const dimensions = new Set<string>();
  const reasoning: string[] = [];
  const pricingSignals: string[] = [];
  const addReason = (value: string) => {
    if (value && !reasoning.includes(value)) reasoning.push(value);
  };
  const addSignal = (value: string) => {
    if (value && !pricingSignals.includes(value)) pricingSignals.push(value);
  };
  const hasQuantity = hasQuantityTierLanguage(text) || /tier/i.test(brief.quantityBehavior.behavior);
  const hasMatrixLanguage = /\b(matrix|rate\s*table|price\s*grid|pricing\s*grid|price\s*table|multiple\s+price\s+tables?|breakpoint\s+pricing|size\s*x\s*quantity|quantity\s*x\s*size|stock\s*x|coating\s*x)\b/i.test(text) ||
    /matrix|tier/i.test(`${brief.pricingAnalysis.behavior} ${brief.pricingAnalysis.notes ?? ""}`);
  const optionText = optionTextForMatrix(brief);
  const detectedSizes = extractSizeSignals(brief, text);
  const detectedQuantityBreaks = extractQuantityBreaks(brief, text);
  const sizeOption = [...brief.requiredOptions, ...brief.optionalOptions].find(isSizeOption) ?? null;
  const sizeMode = resolveSizeMode(brief, sizeOption);
  const hasSelectableSizeDimension = sizeMode === "fixed_dropdown" &&
    (hasMultipleSelectableFixedSizeChoices(sizeOption) || detectedSizes.length > 1);
  const materialNames = unique([
    ...brief.materialAnalysis.detectedMaterialReferences,
    ...brief.materialAnalysis.likelyMaterialMatches.map((match) => match.name),
  ]).slice(0, 12);

  if (hasSelectableSizeDimension) {
    dimensions.add("size");
    if (detectedSizes.length > 1) addReason("Multiple fixed sizes were detected.");
  }
  if (hasQuantity) dimensions.add("quantity");
  if (detectedQuantityBreaks.length > 1) {
    dimensions.add("quantity");
    addReason("Quantity breaks were detected.");
    addSignal("Quantity tier pricing present.");
  }
  const stockMatrixSignal = /\b(stock|paper|substrate)\s*x|x\s*(stock|paper|substrate)|business\s*cards?|postcards?/i.test(text);
  const coatingMatrixSignal = /\b(coating|coat|laminate|lamination)\s*x|x\s*(coating|coat|laminate|lamination)|business\s*cards?/i.test(text);
  const materialMatrixSignal = /\b(material|substrate)\s*x|x\s*(material|substrate)|size\s*x\s*material|material\s*x\s*size/i.test(text);
  const printedSidesMatrixSignal = /\b(sides?|printed\s*sides?)\s*x|x\s*(sides?|printed\s*sides?)|sides?\s+price\s+table|printed\s+sides/i.test(text);
  if (stockMatrixSignal && /\b(stock|paper|substrate)\b/.test(optionText)) dimensions.add("stock");
  if (coatingMatrixSignal && /\b(coating|coat|laminate|lamination)\b/.test(optionText)) dimensions.add("coating");
  if (materialMatrixSignal && /\b(material|substrate)\b/.test(optionText)) dimensions.add("material");
  if (printedSidesMatrixSignal && /\b(side|sides|printed)\b/.test(optionText)) dimensions.add("printed_sides");
  if (/\b(size\s*x\s*quantity|quantity\s*x\s*size)\b/i.test(text)) {
    addReason("Source references size x quantity pricing.");
    addSignal("Size x quantity pricing signal.");
  }
  if (/\b(rate\s*table|price\s*grid|pricing\s*grid|price\s*table|matrix|multiple\s+price\s+tables?|breakpoint\s+pricing)\b/i.test(text)) {
    addReason("Source references a pricing matrix, price table, or breakpoint pricing.");
    addSignal("Matrix/table pricing language present.");
  }
  if (hasProductSignal(text, [/business\s*cards?/i, /postcards?/i]) && hasQuantity && /\b(stock|paper|coating|coat|size)\b/.test(optionText)) {
    addReason("Common print product pattern suggests quantity plus stock/coating/size matrix pricing.");
  }
  if (hasProductSignal(text, [/yard\s*signs?/i, /coroplast/i, /\bcoro\b/i]) && hasQuantity && dimensions.has("size")) {
    addReason("Yard sign/coroplast products commonly use size x quantity pricing.");
  }
  const formulaFriendlySticker = isStickerFormulaProduct(brief, text);
  if (!formulaFriendlySticker && hasProductSignal(text, [/stickers?|decals?/i]) && hasQuantity && dimensions.has("size")) {
    addReason("Sticker products commonly use size x quantity or quantity-tier pricing.");
  }

  const dimensionList = Array.from(dimensions);
  const formulaFriendlyBanner = /\bbanner\b/i.test(text) &&
    /square\s*foot|sqft|per\s+sq|formula|custom_size|custom size/i.test(`${text} ${brief.sizeBehavior.behavior} ${brief.pricingAnalysis.behavior}`) &&
    !hasMatrixLanguage &&
    detectedQuantityBreaks.length === 0;
  let matrixType: ProductIntakeMatrixReadiness["matrixType"] = "NONE";
  if (!formulaFriendlyBanner && !formulaFriendlySticker) {
    if (dimensionList.length >= 3) matrixType = "MULTI_DIMENSION";
    else if (dimensions.has("size") && dimensions.has("quantity") && dimensionList.filter((dimension) => !["size", "quantity"].includes(dimension)).length === 0) matrixType = "SIZE_QUANTITY";
    else if (dimensions.has("quantity") && (dimensions.has("stock") || dimensions.has("coating")) && dimensionList.length <= 3) matrixType = "QUANTITY_STOCK";
    else if (dimensions.has("size") && (dimensions.has("material") || dimensions.has("stock")) && !dimensions.has("quantity")) matrixType = "SIZE_MATERIAL";
    else if (dimensions.has("quantity") && detectedQuantityBreaks.length > 1 && dimensionList.length === 1) matrixType = "QUANTITY_TIER";
    else if (dimensionList.length >= 2) matrixType = "MULTI_DIMENSION";
  }

  const required = matrixType !== "NONE" && (hasMatrixLanguage || reasoning.length > 0 || detectedQuantityBreaks.length > 1);
  const confidence = required
    ? Math.min(95, 55 + (hasMatrixLanguage ? 15 : 0) + Math.min(20, reasoning.length * 7) + (detectedQuantityBreaks.length > 1 ? 10 : 0))
    : 0;
  const matrixReadiness: ProductIntakeMatrixReadiness = required
    ? {
        required: true,
        matrixType,
        matrixDimensions: dimensionList,
        matrixConfidence: confidence,
        reasoning: reasoning.length ? reasoning : ["Matrix-style pricing signals were detected from intake behavior and options."],
        recommendedSetup: recommendationForMatrixType(matrixType),
        detectedSizes,
        detectedQuantityBreaks,
        detectedMaterials: materialNames,
        detectedPricingSignals: pricingSignals,
        noMatrixRowsGenerated: true,
      }
    : {
        ...NO_MATRIX_READINESS,
        detectedSizes,
        detectedQuantityBreaks,
        detectedMaterials: materialNames,
        detectedPricingSignals: pricingSignals,
      };

  return {
    likelyMatrixPricing: matrixReadiness.required,
    candidateDimensions: matrixReadiness.matrixDimensions,
    matrixEvidence: matrixReadiness.reasoning,
    matrixReadiness,
  };
}

function analyzeDraftPricing(args: {
  brief: ProductIntakeBrief;
  sourceText?: string | null;
  sourceJson?: unknown;
  answers?: ProductIntakeAnswerLike[];
}): IntakePricingAnalysis {
  const text = collectBriefText(args.brief, args.sourceText, args.sourceJson);
  const detected = extractPricingFromText(args.sourceText?.trim() || text);
  const answered = mergeAnswerPricing(detected.base, args.answers);
  const { corrections } = args.brief;
  for (const field of ["perSqftCents", "perPieceCents", "minimumChargeCents"] as const) {
    if (corrections?.[field] === undefined) continue;
    const amount = corrections[field];
    if (amount === null) delete answered.base[field];
    else answered.base[field] = amount;
  }
  const parsedTiers = parseNaturalLanguageQuantityTiers(
    corrections?.pricingModel && corrections.pricingModel !== "quantity_tiers" && corrections.pricingModel !== "matrix_or_tiered" ? "" : text,
  );
  const qtyTiers: PricingV2Tier[] = parsedTiers.errors.length === 0 && parsedTiers.missingRateQuestions.length === 0
    ? parsedTiers.tiers.map((tier) => ({
      id: `qty_${tier.minQty}`,
      label: tier.label,
      minQty: tier.minQty,
      perPieceCents: tier.perPieceCents,
    }))
    : [];
  // A complete tier family is authoritative. Do not retain its first rate as a
  // misleading scalar base price merely because the phrase contains "each".
  const base = qtyTiers.length > 0 ? {} : answered.base;
  const matrix = detectMatrixPricing(args.brief, text);
  const warnings: string[] = [];
  if (!hasConfiguredPricing(base, qtyTiers)) {
    warnings.push("Base pricing was not found in the intake source. PBV2 publish will remain blocked until per sqft, per piece, or minimum charge pricing is configured.");
  }
  warnings.push(...parsedTiers.errors, ...parsedTiers.missingRateQuestions);
  if (matrix.likelyMatrixPricing) {
    warnings.push("Likely matrix pricing detected. Product Intake will generate matrix rows only when explicit dimensions, tiers, and prices meet the confidence threshold.");
  }
  return {
    base,
    qtyTiers,
    sources: [...detected.sources, ...answered.sources],
    warnings,
    ...matrix,
  };
}

function safeKey(value: string, fallback: string): string {
  const normalized = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return normalized || fallback;
}

function uniqueKey(base: string, used: Set<string>): string {
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate)) {
    candidate = `${base}_${suffix}`;
    suffix += 1;
  }
  used.add(candidate);
  return candidate;
}

const TRUE_CONDITION = { op: "EXISTS", value: { op: "literal", value: true } };

type ProductIntakeDraftChoice = {
  value: string;
  label: string;
  sortOrder: number;
  pricingImpact?: PricingImpact[];
  pricingOverride?: ChoicePricingOverride;
  weightOz?: number;
  workflowTags?: string[];
};

function customOptionPrefix(option: ProductIntakeOption): string {
  return `custom-option-${safeKey(option.normalizedGroup || option.label, "option").replace(/_/g, "-")}`;
}

function parseChoiceAnswer(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String).map((entry) => stripDefaultChoiceAnnotation(entry).label).filter(Boolean);
  if (typeof value !== "string") return [];
  return value.split(/[,;\n]+/).map((entry) => stripDefaultChoiceAnnotation(entry).label).filter(Boolean);
}

function parseChoicePrices(value: unknown, choiceLabels: string[] = []): Map<string, number> {
  const prices = new Map<string, number>();
  const normalizedValue = normalizeChoicePricingAnswer(value, choiceLabels);
  for (const entry of parseChoiceAnswer(normalizedValue)) {
    const match = entry.match(/^(.+?)\s*=\s*\$?\s*(-?\d+(?:\.\d+)?)\s*%?$/);
    if (!match) continue;
    const amount = Number(match[2]);
    if (!Number.isFinite(amount) || amount < 0) continue;
    prices.set(safeKey(match[1], "choice"), amount);
  }
  return prices;
}

function pricingForChoice(args: {
  choice: ProductIntakeOptionChoice;
  modeOverride?: string | null;
  amountOverride?: number;
}): Pick<ProductIntakeDraftChoice, "pricingImpact" | "pricingOverride"> {
  const pricing = args.choice.pricing;
  const mode = args.amountOverride !== undefined
    ? args.modeOverride ?? pricing?.mode ?? "none"
    : pricing?.mode ?? "none";
  const amount = args.amountOverride ?? pricing?.amount;
  if (mode === "none" || amount == null || !Number.isFinite(Number(amount))) return {};
  const cents = Math.round(Number(amount) * 100);
  const label = pricing?.label ?? `${args.choice.label} pricing`;
  if (mode === "set_per_sqft") {
    return { pricingOverride: { mode: "set_base_rate", amount: cents, unit: "perSqft", appliesTo: "area", label } };
  }
  if (mode === "set_per_piece") {
    return { pricingOverride: { mode: "set_base_rate", amount: cents, unit: "perPiece", appliesTo: "quantity", label } };
  }
  if (mode === "add_flat") return { pricingImpact: [{ mode: "addFlat", amountCents: cents, label }] };
  if (mode === "add_per_piece") return { pricingImpact: [{ mode: "addPerQty", amountCents: cents, label }] };
  if (mode === "add_per_grommet") {
    const statedCount = Number(args.choice.label.match(/\b(\d+)\b/)?.[1] ?? NaN);
    const grommetCount = Number.isFinite(statedCount) && statedCount > 0
      ? statedCount
      : /corners?/i.test(args.choice.label)
        ? 4
        : 1;
    return { pricingImpact: [{ mode: "addPerQty", amountCents: cents * grommetCount, label }] };
  }
  if (mode === "add_per_sqft") return { pricingImpact: [{ mode: "addPerSqft", amountCents: cents, label }] };
  if (mode === "add_percent") return { pricingImpact: [{ mode: "addPercent", percent: Number(amount), basis: "base", label }] };
  return {};
}

function optionChoices(option: ProductIntakeOption, answers: ProductIntakeAnswerLike[] = []): ProductIntakeDraftChoice[] {
  const answerByKey = new Map(answers.map((answer) => [answer.questionKey, answer.answer]));
  const prefix = customOptionPrefix(option);
  const answeredChoices = parseChoiceAnswer(answerByKey.get(`${prefix}-choices`));
  const sourceChoices: ProductIntakeOptionChoice[] = answeredChoices.length > 0
    ? answeredChoices.map((label) => option.choices?.find((choice) => safeKey(choice.label, "choice") === safeKey(label, "choice")) ?? ({ value: safeKey(label, "choice"), label }))
    : option.choices?.length
      ? option.choices
      : option.sampleValues.map((label) => ({
      value: safeKey(label, "choice"),
      label,
    }));
  const pricingModeAnswer = typeof answerByKey.get(`${prefix}-pricing-model`) === "string"
    ? String(answerByKey.get(`${prefix}-pricing-model`))
    : null;
  const choiceLabels = sourceChoices.map((choice) => stripDefaultChoiceAnnotation(choice.label).label).filter(Boolean);
  const priceAnswers = parseChoicePrices(answerByKey.get(`${prefix}-pricing-values`), choiceLabels);
  const affectsRouting = typeof answerByKey.get(`${prefix}-routing`) === "boolean"
    ? Boolean(answerByKey.get(`${prefix}-routing`))
    : option.affectsRouting === true;
  const affectsProof = typeof answerByKey.get(`${prefix}-proof`) === "boolean"
    ? Boolean(answerByKey.get(`${prefix}-proof`))
    : option.affectsProof === true;
  const seen = new Set<string>();
  return sourceChoices
    .map((choice) => ({
      ...choice,
      label: compactText(stripDefaultChoiceAnnotation(choice.label).label, ""),
      value: stripDefaultChoiceAnnotation(choice.value).label || choice.value,
    }))
    .filter((choice) => Boolean(choice.label))
    .map((choice) => {
      const value = safeKey(choice.value || choice.label, "choice");
      const uniqueValue = uniqueKey(value, seen);
      const inactiveChoice = /^(?:no|none|not_applicable|n_a|standard|included)$/i.test(value);
      const workflowTags = unique([
        ...(choice.workflowTags ?? []),
        ...(choice.requiresProof || (affectsProof && !inactiveChoice) ? ["requires_proof"] : []),
        ...(affectsRouting && !inactiveChoice ? [`routing:${safeKey(option.normalizedGroup || option.label, "custom_option")}`] : []),
      ]);
      const price = pricingForChoice({
        choice,
        modeOverride: pricingModeAnswer,
        amountOverride: priceAnswers.get(safeKey(choice.label, "choice")),
      });
      return {
        value: uniqueValue,
        label: choice.label,
        sortOrder: seen.size - 1,
        ...price,
        ...(choice.pricingImpact?.length ? { pricingImpact: [...(price.pricingImpact ?? []), ...choice.pricingImpact] } : {}),
        ...(Number.isFinite(choice.weightOz) ? { weightOz: Number(choice.weightOz) } : {}),
        ...(workflowTags.length > 0 ? { workflowTags } : {}),
      };
    })
    .slice(0, 30);
}

function defaultChoiceValue(option: ProductIntakeOption, answers: ProductIntakeAnswerLike[] = [], choices: ProductIntakeDraftChoice[]): string | null {
  const answerByKey = new Map(answers.map((answer) => [answer.questionKey, answer.answer]));
  const prefix = customOptionPrefix(option);
  const raw = answerByKey.get(`${prefix}-default-choice`) ?? option.defaultChoice;
  const parsed = stripDefaultChoiceAnnotation(raw);
  if (!parsed.label) return null;
  return choices.find((choice) =>
    choice.label.toLowerCase() === parsed.label.toLowerCase() || choice.value.toLowerCase() === parsed.label.toLowerCase(),
  )?.value ?? null;
}

export function validateProductIntakeCustomOptions(
  brief: ProductIntakeBrief,
  answers: ProductIntakeAnswerLike[] = [],
): string[] {
  const errors: string[] = [];
  for (const option of [...brief.requiredOptions, ...brief.optionalOptions]) {
    if (option.source === "reusable_template" && option.reuseTemplateId) continue;
    const choices = optionChoices(option, answers);
    if (choices.length === 0) {
      errors.push(`${option.label}: add at least one choice.`);
      continue;
    }
    if (option.pricingRequired !== true) continue;
    const explicitNoChange = new Set((option.choices ?? [])
      .filter((choice) => choice.pricing?.mode === "none")
      .map((choice) => safeKey(choice.label, "choice")));
    const missing = choices.filter((choice) =>
      !explicitNoChange.has(safeKey(choice.label, "choice")) &&
      !choice.pricingOverride &&
      !(choice.pricingImpact?.length),
    );
    if (missing.length > 0) {
      errors.push(`${option.label}: pricing is required for ${missing.map((choice) => choice.label).join(", ")}.`);
    }
  }
  return errors;
}

type MatrixTierCandidate = {
  id: string;
  label: string;
  minQty: number;
  maxQty: number | null;
};

type MatrixChoiceCandidate = {
  value: string;
  label: string;
};

type MatrixDimensionCandidate = {
  selectionKey: string;
  label: string;
  choices: MatrixChoiceCandidate[];
};

type MatrixCombinationCandidate = {
  dimensions: MatrixDimensionCandidate[];
  choices: MatrixChoiceCandidate[];
  prices: Array<{ tier: MatrixTierCandidate; cents: number }>;
};

type GeneratedMatrixDraft = {
  matrix: ProductOptionPricingMatrix;
  draft: ProductIntakeMatrixDraft;
  readiness: ProductIntakeMatrixReadiness;
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeMatrixText(value: string): string {
  return value.replace(/\r\n/g, "\n").replace(/[–—]/g, "-");
}

function parseQuantityTierDefinitions(text: string, readiness: ProductIntakeMatrixReadiness): MatrixTierCandidate[] {
  const normalized = quantityTierTableLines(normalizeMatrixText(text));
  const tiers: MatrixTierCandidate[] = [];
  const seen = new Set<string>();
  const pushTier = (label: string, minQty: number, maxQty: number | null) => {
    if (!Number.isInteger(minQty) || minQty <= 0) return;
    if (maxQty != null && (!Number.isInteger(maxQty) || maxQty < minQty)) return;
    const id = safeKey(`qty_${label}`, `qty_${minQty}`);
    if (seen.has(id)) return;
    seen.add(id);
    tiers.push({ id, label, minQty, maxQty });
  };

  for (const match of Array.from(normalized.matchAll(/\b(\d{1,6})\s*-\s*(\d{1,6})\b/g))) {
    pushTier(`${match[1]}-${match[2]}`, Number(match[1]), Number(match[2]));
  }
  for (const match of Array.from(normalized.matchAll(/\b(\d{1,6})\s*\+/g))) {
    pushTier(`${match[1]}+`, Number(match[1]), null);
  }
  if (tiers.length > 0) return tiers.slice(0, 20);

  const detectedBreaks = readiness.detectedQuantityBreaks;
  for (const value of detectedBreaks) {
    pushTier(String(value), value, null);
  }
  return tiers.slice(0, 20);
}

function pricePatternForTier(tier: MatrixTierCandidate): RegExp {
  const labels = [tier.label, String(tier.minQty)];
  if (tier.maxQty != null) labels.push(`${tier.minQty}-${tier.maxQty}`);
  else labels.push(`${tier.minQty}+`);
  const alternatives = Array.from(new Set(labels.map(escapeRegExp))).join("|");
  return new RegExp(`(?:^|[^\\d])(?:${alternatives})(?:\\s+(?:signs?|pieces?|pcs?|items?|units?|each|ea))?\\s*(?:=|:)\\s*\\$?\\s*(\\d[\\d,]*(?:\\.\\d{1,4})?)\\b`, "i");
}

function extractChoicePriceBlock(text: string, choiceLabels: string[], targetLabel: string): string | null {
  const lines = normalizeMatrixText(text).split("\n").map((line) => line.trim()).filter(Boolean);
  const headerPatternFor = (label: string) => new RegExp(`^(?:[-*]\\s*)?${escapeRegExp(label)}\\s*:?(?:\\s*$|\\s+(?=\\d{1,6}\\b))`, "i");
  const stripTargetPattern = new RegExp(`^(?:[-*]\\s*)?${escapeRegExp(targetLabel)}\\s*:?\\s*`, "i");
  const targetPattern = headerPatternFor(targetLabel);
  const nextChoicePatterns = choiceLabels
    .filter((label) => label.toLowerCase() !== targetLabel.toLowerCase())
    .map(headerPatternFor);
  const startIndexes = lines
    .map((line, index) => targetPattern.test(line) ? index : -1)
    .filter((index) => index >= 0);
  for (const startIndex of startIndexes) {
    const block: string[] = [lines[startIndex].replace(stripTargetPattern, "").trim()];
    for (let index = startIndex + 1; index < lines.length; index += 1) {
      const line = lines[index];
      if (nextChoicePatterns.some((pattern) => pattern.test(line))) break;
      if (/^(?:pricing|prices|pricing matrix|matrix dimensions?|quantity tiers?|tiers?|stock|size|printed sides?)\s*:?\s*$/i.test(line)) continue;
      block.push(line);
    }
    const joined = block.join(" ").trim();
    if (/\b\d{1,6}\s*(?:-\s*\d{1,6}|\+)?\b.*(?:=|:)\s*\$?\s*\d/.test(joined)) return joined;
  }
  return null;
}

function centsFromTierBlock(block: string, tier: MatrixTierCandidate): number | null {
  const match = pricePatternForTier(tier).exec(block);
  if (!match?.[1]) return null;
  return dollarsToCents(match[1]);
}

function centsFromPipeTable(text: string, choiceLabel: string, tier: MatrixTierCandidate): number | null {
  const rows = normalizeMatrixText(text)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.includes("|"))
    .map((line) => line.split("|").map((cell) => cell.trim()).filter(Boolean));
  const headerIndex = rows.findIndex((cells) =>
    cells.some((cell) => /printed\s+sides?|sides?|option|dimension/i.test(cell)) &&
    cells.some((cell) => cell.toLowerCase() === tier.label.toLowerCase()),
  );
  if (headerIndex < 0) return null;
  const header = rows[headerIndex];
  const tierIndex = header.findIndex((cell) => cell.toLowerCase() === tier.label.toLowerCase());
  if (tierIndex < 0) return null;
  const row = rows.slice(headerIndex + 1).find((cells) => cells[0]?.toLowerCase() === choiceLabel.toLowerCase());
  if (!row?.[tierIndex]) return null;
  return dollarsToCents(row[tierIndex].replace(/^\$/, ""));
}

function choiceAliasPattern(label: string): RegExp {
  const escaped = escapeRegExp(label).replace(/\\ /g, "\\s+");
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?=$|[^a-z0-9])`, "i");
}

function headerContainsChoice(header: string, choice: MatrixChoiceCandidate): boolean {
  return choiceAliasPattern(choice.label).test(header) || choiceAliasPattern(choice.value.replace(/_/g, " ")).test(header);
}

function cartesianChoiceCombinations(dimensions: MatrixDimensionCandidate[]): MatrixChoiceCandidate[][] {
  return dimensions.reduce<MatrixChoiceCandidate[][]>((acc, dimension) => {
    const next: MatrixChoiceCandidate[][] = [];
    for (const prefix of acc) {
      for (const choice of dimension.choices) {
        next.push([...prefix, choice]);
      }
    }
    return next;
  }, [[]]);
}

function dimensionSubsets(dimensions: MatrixDimensionCandidate[], maxSize = 3): MatrixDimensionCandidate[][] {
  const out: MatrixDimensionCandidate[][] = [];
  const visit = (start: number, current: MatrixDimensionCandidate[]) => {
    if (current.length > 0) out.push([...current]);
    if (current.length >= maxSize) return;
    for (let index = start; index < dimensions.length; index += 1) {
      current.push(dimensions[index]);
      visit(index + 1, current);
      current.pop();
    }
  };
  visit(0, []);
  return out;
}

function extractCombinationPriceBlock(
  text: string,
  selectedChoices: MatrixChoiceCandidate[],
  excludedChoices: MatrixChoiceCandidate[],
): string | null {
  const lines = normalizeMatrixText(text).split("\n").map((line) => line.trim());
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line || !/:$/.test(line)) continue;
    const header = line.replace(/:\s*$/, "");
    if (!selectedChoices.every((choice) => headerContainsChoice(header, choice))) continue;
    if (excludedChoices.some((choice) => headerContainsChoice(header, choice))) continue;

    const block: string[] = [];
    for (let blockIndex = index + 1; blockIndex < lines.length; blockIndex += 1) {
      const blockLine = lines[blockIndex];
      if (!blockLine) {
        if (block.length > 0) break;
        continue;
      }
      if (/:$/.test(blockLine) && !/\b\d{1,6}\s*(?:-\s*\d{1,6}|\+)?\b.*(?:=|:)\s*\$?\s*\d/.test(blockLine)) break;
      block.push(blockLine);
    }
    const joined = block.join(" ").trim();
    if (/\b\d{1,6}\s*(?:-\s*\d{1,6}|\+)?\b.*(?:=|:)\s*\$?\s*\d/.test(joined)) return joined;
  }
  return null;
}

function matrixDimensionCandidatesFromTree(tree: OptionTreeV2): MatrixDimensionCandidate[] {
  return Object.values(tree.nodes)
    .filter((node: any) => String(node?.type ?? "").toUpperCase() === "INPUT" && node?.input?.type === "select")
    .map((node: any) => {
      const selectionKey = String(node.input?.selectionKey ?? node.key ?? "").trim();
      const choices = Array.isArray(node.choices)
        ? node.choices
            .map((choice: any) => ({ value: String(choice?.value ?? ""), label: String(choice?.label ?? "") }))
            .filter((choice: MatrixChoiceCandidate) => choice.value && choice.label)
        : [];
      return {
        selectionKey,
        label: String(node.label ?? selectionKey),
        choices,
      };
    })
    .filter((candidate) =>
      candidate.selectionKey &&
      candidate.selectionKey !== "quantity" &&
      candidate.choices.length >= 2,
    );
}

function appendMatrixAnswerSourceText(args: {
  sourceText: string;
  tree: OptionTreeV2;
  answers?: ProductIntakeAnswerLike[];
  readiness: ProductIntakeMatrixReadiness;
}): string {
  const answers = args.answers ?? [];
  if (answers.length === 0) return args.sourceText;
  const answerByKey = new Map(answers.map((answer) => [answer.questionKey, answer.answer]));
  const answeredTiers = answerByKey.get("confirm-matrix-quantity-tiers");
  const tierText = typeof answeredTiers === "string" && answeredTiers.trim()
    ? `\nQuantity Tiers: ${answeredTiers.trim()}`
    : "";
  const baseText = `${args.sourceText}${tierText}`;
  const tiers = parseQuantityTierDefinitions(baseText, args.readiness);
  if (tiers.length === 0) return baseText;

  const selectedDimension = typeof answerByKey.get("confirm-matrix-dimension") === "string"
    ? String(answerByKey.get("confirm-matrix-dimension"))
    : null;
  const dimensions = matrixDimensionCandidatesFromTree(args.tree)
    .filter((dimension) => !selectedDimension || dimension.selectionKey === selectedDimension);
  const lines: string[] = [];
  for (const dimension of dimensions) {
    for (const choice of dimension.choices) {
      const priceParts: string[] = [];
      for (const tier of tiers) {
        const answerKey = `matrix-price-${safeKey(dimension.selectionKey, "dimension")}-${safeKey(choice.value, "choice")}-${safeKey(tier.label, "tier")}`;
        const cents = positiveCentsFromAnswer(answerByKey.get(answerKey));
        if (cents == null) continue;
        priceParts.push(`${tier.label} = $${(cents / 100).toFixed(2)}`);
      }
      if (priceParts.length > 0) lines.push(`${choice.label}: ${priceParts.join(", ")}`);
    }
  }
  return lines.length > 0 ? `${baseText}\n${lines.join("\n")}` : baseText;
}

function buildGeneratedMatrixDraft(args: {
  tree: OptionTreeV2;
  sessionId: string;
  sourceText: string;
  pricingReadiness: IntakePricingAnalysis;
}): GeneratedMatrixDraft | null {
  const tiers = parseQuantityTierDefinitions(args.sourceText, args.pricingReadiness.matrixReadiness);
  if (tiers.length < 2) return null;

  const priceField = /\b(?:per\s+)?(?:sq\.?\s*ft|sqft|square\s*foot|square\s*feet|sf)\b/i.test(args.sourceText)
    ? "perSqftCents"
    : "perPieceCents";
  const dimensionCandidates = matrixDimensionCandidatesFromTree(args.tree);
  const parsedCandidates = dimensionSubsets(dimensionCandidates).map((dimensions) => {
    const selectedKeys = new Set(dimensions.map((dimension) => dimension.selectionKey));
    const excludedChoices = dimensionCandidates
      .filter((dimension) => !selectedKeys.has(dimension.selectionKey))
      .flatMap((dimension) => dimension.choices);
    const singleDimension = dimensions.length === 1 ? dimensions[0] : null;
    const singleChoiceLabels = singleDimension?.choices.map((choice) => choice.label) ?? [];
    const rows = cartesianChoiceCombinations(dimensions).map((choices): MatrixCombinationCandidate | null => {
      const block = dimensions.length === 1
        ? (extractChoicePriceBlock(args.sourceText, singleChoiceLabels, choices[0].label) ?? extractCombinationPriceBlock(args.sourceText, choices, excludedChoices) ?? "")
        : (extractCombinationPriceBlock(args.sourceText, choices, excludedChoices) ?? "");
      const prices = tiers.map((tier) => ({
        tier,
        cents: centsFromTierBlock(block, tier) ?? (singleDimension ? centsFromPipeTable(args.sourceText, choices[0].label, tier) : null),
      }));
      if (prices.some((price) => price.cents == null)) return null;
      return {
        dimensions,
        choices,
        prices: prices as Array<{ tier: MatrixTierCandidate; cents: number }>,
      };
    }).filter(Boolean) as MatrixCombinationCandidate[];
    return { dimensions, rows };
  }).filter((candidate) => candidate.rows.length >= 2);

  const selected = parsedCandidates.sort((a, b) => {
    const scoreA = a.rows.length * tiers.length * a.dimensions.length;
    const scoreB = b.rows.length * tiers.length * b.dimensions.length;
    if (scoreB !== scoreA) return scoreB - scoreA;
    return b.dimensions.length - a.dimensions.length;
  })[0];
  if (!selected) return null;

  const confidence = Math.max(85, Math.min(98, Math.max(args.pricingReadiness.matrixReadiness.matrixConfidence, 88 + Math.min(10, selected.rows.length + tiers.length))));
  if (confidence < 85) return null;

  const matrixRows = selected.rows.map((row) => {
    const rowKey = row.dimensions.map((dimension, index) => `${dimension.selectionKey}_${row.choices[index].value}`).join("_");
    const rowId = safeKey(`intake_matrix_${rowKey}`, "intake_matrix_row");
    const when = Object.fromEntries(row.dimensions.map((dimension, index) => [dimension.selectionKey, row.choices[index].value]));
    const qtyTiers: PricingV2Tier[] = row.prices.map(({ tier, cents }) => ({
      id: safeKey(`${rowId}_${tier.id}`, "tier"),
      label: tier.label,
      minQty: tier.minQty,
      [priceField]: cents,
    }));
    return {
      id: rowId,
      when,
      qtyTiers,
      tierBasis: "line_item_quantity" as const,
    };
  });

  const previewRows = selected.rows.map((row) => ({
    id: safeKey(`preview_${row.dimensions.map((dimension, index) => `${dimension.selectionKey}_${row.choices[index].value}`).join("_")}`, "preview_row"),
    label: row.choices.map((choice) => choice.label).join(" + "),
    when: Object.fromEntries(row.dimensions.map((dimension, index) => [dimension.selectionKey, row.choices[index].value])),
    prices: row.prices.map(({ tier, cents }) => ({
      tierId: tier.id,
      label: tier.label,
      minQty: tier.minQty,
      [priceField]: cents,
    })),
  }));

  const sourceSignals = unique([
    ...args.pricingReadiness.matrixReadiness.reasoning,
    ...args.pricingReadiness.matrixReadiness.detectedPricingSignals,
    `${selected.dimensions.map((dimension) => dimension.label).join(" + ")} rows matched explicit price values for ${tiers.length} quantity tiers.`,
  ]);
  const selectedDimensionKeys = selected.dimensions.map((dimension) => dimension.selectionKey);
  const readiness: ProductIntakeMatrixReadiness = {
    ...args.pricingReadiness.matrixReadiness,
    required: true,
    matrixType: args.pricingReadiness.matrixReadiness.matrixType === "NONE" ? "QUANTITY_TIER" : args.pricingReadiness.matrixReadiness.matrixType,
    matrixDimensions: unique([
      ...selectedDimensionKeys,
      ...args.pricingReadiness.matrixReadiness.matrixDimensions.filter((dimension) => !selectedDimensionKeys.includes(dimension)),
      "quantity",
    ]),
    matrixConfidence: confidence,
    reasoning: sourceSignals,
    recommendedSetup: "AI generated a PBV2 pricing matrix draft from explicit source tiers and prices. Review all rows in the PBV2 builder before publish.",
    detectedQuantityBreaks: unique([...args.pricingReadiness.matrixReadiness.detectedQuantityBreaks.map(String), ...tiers.map((tier) => String(tier.minQty))]).map(Number),
    detectedPricingSignals: sourceSignals,
    noMatrixRowsGenerated: false,
  };

  return {
    matrix: {
      id: safeKey(`intake_matrix_${args.sessionId}`, "intake_matrix"),
      dimensions: selectedDimensionKeys,
      rows: matrixRows,
    },
    draft: {
      generatedByAI: true,
      reviewRequired: true,
      matrixConfidence: confidence,
      generationReasoning: [
        "Explicit matrix dimension labels matched PBV2 option choices.",
        "Every generated row included every detected quantity tier price.",
      ],
      sourceSignals,
      dimensions: selectedDimensionKeys,
      tiers,
      rows: previewRows,
      warnings: [
        "AI generated this pricing matrix as an inactive draft artifact only.",
        "Publish and product activation remain separate review steps.",
      ],
    },
    readiness,
  };
}

type DraftGroupKey =
  | "size_quantity"
  | "print_setup"
  | "finishing"
  | "lamination"
  | "cutting"
  | "application_prep"
  | "hardware"
  | "materials"
  | "review";
type SizeMode = "fixed_dropdown" | "custom_dimension" | "none";

const DRAFT_GROUPS: Record<DraftGroupKey, { id: string; label: string; sortOrder: number }> = {
  size_quantity: { id: "group_size_quantity", label: "Size & Quantity", sortOrder: 10 },
  print_setup: { id: "group_print_setup", label: "Print Setup", sortOrder: 20 },
  finishing: { id: "group_finishing", label: "Finishing", sortOrder: 30 },
  lamination: { id: "group_lamination", label: "Lamination", sortOrder: 31 },
  cutting: { id: "group_cutting", label: "Cutting", sortOrder: 32 },
  application_prep: { id: "group_application_prep", label: "Application Prep", sortOrder: 33 },
  hardware: { id: "group_hardware", label: "Hardware", sortOrder: 40 },
  materials: { id: "group_materials", label: "Materials", sortOrder: 50 },
  review: { id: "group_review", label: "Review", sortOrder: 90 },
};

function ensureGroup(tree: OptionTreeV2, groupKey: DraftGroupKey, usedNodeIds: Set<string>): string {
  const group = DRAFT_GROUPS[groupKey];
  if (!tree.nodes[group.id]) {
    usedNodeIds.add(group.id);
    tree.nodes[group.id] = {
      id: group.id,
      kind: "group",
      type: "GROUP",
      status: "ENABLED",
      key: group.id,
      label: group.label,
      ui: { sortOrder: group.sortOrder, layoutHint: "stack" },
    };
  }
  return group.id;
}

function addQuestionNode(args: {
  tree: OptionTreeV2;
  key: string;
  label: string;
  inputType: "boolean" | "select" | "multiselect" | "number" | "dimension";
  required: boolean;
  defaultValue?: unknown;
  choices?: ProductIntakeDraftChoice[];
  usedNodeIds: Set<string>;
  usedEdgeIds: Set<string>;
  groupKey: DraftGroupKey;
  sortOrder: number;
}) {
  const nodeId = uniqueKey(`intake_${safeKey(args.key, "option")}`, args.usedNodeIds);
  const groupId = ensureGroup(args.tree, args.groupKey, args.usedNodeIds);
  args.tree.nodes[nodeId] = {
    id: nodeId,
    kind: "question",
    type: "INPUT",
    status: "ENABLED",
    key: args.key,
    label: args.label,
    ui: { groupKey: groupId, sortOrder: args.sortOrder },
    input: {
      type: args.inputType,
      required: args.required,
      selectionKey: args.key,
      valueType: args.inputType === "boolean" ? "BOOLEAN" : args.inputType === "number" || args.inputType === "dimension" ? "NUMBER" : "ENUM",
      ...(args.defaultValue !== undefined && args.defaultValue !== null ? { defaultValue: args.defaultValue } : {}),
      ...(args.inputType === "select" || args.inputType === "multiselect" ? { constraints: { select: { allowEmpty: !args.required } } } : {}),
      ...(args.inputType === "number" ? { constraints: { number: { min: 1, step: 1, integerOnly: true } } } : {}),
    },
    ...(args.choices && args.choices.length > 0 ? { choices: args.choices } : {}),
  };
  if (!args.tree.rootNodeIds.includes(nodeId)) {
    args.tree.rootNodeIds.push(nodeId);
  }
  args.tree.edges = args.tree.edges ?? [];
  args.tree.edges.push({
    id: uniqueKey(`edge_${groupId}_${nodeId}`, args.usedEdgeIds),
    fromNodeId: groupId,
    toNodeId: nodeId,
    status: "DISABLED",
    priority: args.sortOrder,
    condition: TRUE_CONDITION,
  });
}

/**
 * PBV2 requires an enabled runtime root even when a product has no
 * customer-selectable options. Quantity is supplied by the line item, so a
 * no-op compute root preserves that graph invariant without inventing a
 * customer-facing "Review Required" option.
 */
function addQuantityOnlyPricingRoot(tree: OptionTreeV2, usedNodeIds: Set<string>) {
  const nodeId = uniqueKey("intake_quantity_pricing", usedNodeIds);
  tree.nodes[nodeId] = {
    id: nodeId,
    kind: "computed",
    type: "COMPUTE",
    status: "ENABLED",
    key: "quantity_pricing",
    label: "Quantity pricing",
    compute: {
      outputs: { value: { type: "NUMBER" } },
      expression: { op: "literal", value: 0 },
    },
  } as any;
  tree.rootNodeIds.push(nodeId);
}

function selectionKeyForInputNode(node: any): string | null {
  const key = String(node?.input?.selectionKey ?? node?.key ?? "").trim();
  return key.length > 0 ? key : null;
}

function inputNodeBySelectionKey(tree: OptionTreeV2, selectionKey: string): any | null {
  return Object.values(tree.nodes).find((node: any) => {
    const nodeSelectionKey = selectionKeyForInputNode(node);
    return nodeSelectionKey === selectionKey || nodeSelectionKey?.startsWith(`${selectionKey}__`);
  }) ?? null;
}

function inputNodeByConcept(args: {
  tree: OptionTreeV2;
  selectionKeys: string[];
  labelPatterns: RegExp[];
}): any | null {
  for (const selectionKey of args.selectionKeys) {
    const node = inputNodeBySelectionKey(args.tree, selectionKey);
    if (node) return node;
  }
  return Object.values(args.tree.nodes).find((node: any) => {
    if (String(node?.type ?? "").toUpperCase() !== "INPUT") return false;
    const text = `${node?.label ?? ""} ${node?.key ?? ""} ${node?.input?.selectionKey ?? ""}`;
    return args.labelPatterns.some((pattern) => pattern.test(text));
  }) ?? null;
}

function yesChoiceValue(node: any): string | null {
  const choices = Array.isArray(node?.choices) ? node.choices : [];
  const choice = choices.find((entry: any) => /^yes$/i.test(String(entry?.label ?? entry?.value ?? "").trim()));
  return choice?.value ? String(choice.value) : null;
}

function percentImpactFromText(text: string, optionPatterns: RegExp | RegExp[]): number | null {
  const patterns = Array.isArray(optionPatterns) ? optionPatterns : [optionPatterns];
  for (const optionPattern of patterns) {
    optionPattern.lastIndex = 0;
    const match = optionPattern.exec(text);
    if (!match) continue;
    const parsed = Number(match[1]);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function assignChoicePercentImpact(args: {
  tree: OptionTreeV2;
  selectionKey: string;
  percent: number | null;
  label: string;
}) {
  if (args.percent == null) return;
  const node = inputNodeBySelectionKey(args.tree, args.selectionKey);
  if (!node || !Array.isArray(node.choices)) return;
  const choiceIndex = node.choices.findIndex((choice: any) => /^yes$/i.test(String(choice?.label ?? choice?.value ?? "").trim()));
  if (choiceIndex < 0) return;
  const choice = node.choices[choiceIndex];
  const existing = Array.isArray(choice.pricingImpact) ? choice.pricingImpact : [];
  if (existing.some((impact: any) => impact?.mode === "addPercent" && Number(impact?.percent) === args.percent && (impact?.basis ?? "base") === "base")) return;
  node.choices[choiceIndex] = {
    ...choice,
    pricingImpact: [
      ...existing,
      { mode: "addPercent", percent: args.percent, basis: "base", label: args.label },
    ],
  };
}

function applyFormulaProductBehaviors(tree: OptionTreeV2, sourceText: string, formulaAssignment: ProductIntakeFormulaAssignment | null, dependency?: unknown) {
  if (!formulaAssignment && dependency !== true) return;
  const contourNode = inputNodeByConcept({
    tree,
    selectionKeys: ["contour_cutting", "cut_type"],
    labelPatterns: [/\bcontour\s+cutting\b/i, /\bkiss\s+cut(?:ting)?\b/i],
  });
  const weedNode = inputNodeByConcept({
    tree,
    selectionKeys: ["weed_and_tape", "application_prep"],
    labelPatterns: [/\bweed\s+(?:and|&)\s+tape\b/i, /\bweeding\s+(?:and|&)\s+(?:transfer\s+)?tape\b/i],
  });
  const contourSelectionKey = selectionKeyForInputNode(contourNode);
  const weedSelectionKey = selectionKeyForInputNode(weedNode);
  const contourYes = yesChoiceValue(contourNode);
  const impactVerbPattern = String.raw`(?:\+\s*|add(?:s|ed)?\s+|increase(?:s|d)?(?:\s+by)?\s+)`;
  const contourPercent = percentImpactFromText(sourceText, [
    new RegExp(String.raw`\bcontour\s+cutting\b[\s\S]{0,260}?${impactVerbPattern}(\d+(?:\.\d+)?)\s*%`, "i"),
    new RegExp(String.raw`\bkiss\s+cut(?:ting)?\b[\s\S]{0,260}?${impactVerbPattern}(\d+(?:\.\d+)?)\s*%`, "i"),
  ]);
  const weedPercent = percentImpactFromText(sourceText, [
    new RegExp(String.raw`\bweed\s+(?:and|&)\s+tape\b[\s\S]{0,260}?${impactVerbPattern}(\d+(?:\.\d+)?)\s*%`, "i"),
    new RegExp(String.raw`\bweeding\s+(?:and|&)\s+(?:transfer\s+)?tape\b[\s\S]{0,260}?${impactVerbPattern}(\d+(?:\.\d+)?)\s*%`, "i"),
  ]);

  const impacts = [
    ...(contourSelectionKey ? [{ selectionKey: contourSelectionKey, percent: contourPercent, label: "Contour Cutting surcharge" }] : []),
    ...(weedSelectionKey ? [{ selectionKey: weedSelectionKey, percent: weedPercent, label: "Weed and Tape surcharge" }] : []),
  ];
  for (const impact of formulaAssignment ? impacts : []) {
    assignChoicePercentImpact({ tree, ...impact });
  }

  const applyDependency = dependency !== false && Boolean(contourSelectionKey && weedSelectionKey && contourYes);
  if (applyDependency && contourSelectionKey && weedSelectionKey && contourYes) {
    const rule: ProductOptionRule = {
      id: "rule_contour_cutting_weed_and_tape",
      label: "Contour Cutting controls Weed and Tape",
      enabled: true,
      when: {
        all: [{ optionGroup: contourSelectionKey, operator: "equals", value: contourYes }],
      },
      then: [{ action: "show", targetOptionGroup: weedSelectionKey }],
      else: [
        { action: "hide", targetOptionGroup: weedSelectionKey },
        { action: "clear", targetOptionGroup: weedSelectionKey },
      ],
    };
    const existingRules = Array.isArray((tree as any).rules) ? (tree as any).rules : [];
    if (!existingRules.some((existing: any) => existing?.id === rule.id)) {
      (tree as any).rules = [...existingRules, rule];
    }
  }

  if (!formulaAssignment) return;
  tree.meta = {
    ...(tree.meta ?? {}),
    pricingProfileKey: formulaAssignment.pricingProfileKey,
    pricingFormula: formulaAssignment.expression,
    ...(formulaAssignment.formulaTemplateId && {
      formulaVariables: formulaAssignment.config.formulaVariables as Record<string, number | boolean>,
    }),
    // Linked formulas retain the library's variables and output meaning via
    // the canonical product/preview formula resolver.
    ...(formulaAssignment.pricingFormulaId ? {} : { formulaOutputMeaning: "final_price", outputMeaning: "final_price" }),
    productIntake: {
      ...(tree.meta?.productIntake ?? { sessionId: "", productName: "", confidence: 0 }),
      productClassification: {
        type: "FORMULA_PRODUCT",
        confidence: 92,
        reasons: [
          formulaAssignment.pricingFormulaId ? "An active pricing formula is linked to the draft." : "The intake configuration uses a formula for dimensional pricing.",
        ],
      },
      formulaAssignment: {
        code: formulaAssignment.code,
        name: formulaAssignment.name,
        pricingProfileKey: formulaAssignment.pricingProfileKey,
        expression: formulaAssignment.expression,
        confidence: 92,
        source: "product_intake",
        pricingFormulaId: formulaAssignment.pricingFormulaId ?? null,
        ...(formulaAssignment.formulaTemplateId && { formulaTemplateId: formulaAssignment.formulaTemplateId }),
      },
      generatedBehaviors: {
        optionRules: applyDependency ? ["rule_contour_cutting_weed_and_tape"] : [],
        pricingImpacts: [
          ...(contourPercent != null && contourSelectionKey ? [{ selectionKey: contourSelectionKey, choice: "yes", mode: "addPercent", percent: contourPercent, basis: "base" }] : []),
          ...(weedPercent != null && weedSelectionKey ? [{ selectionKey: weedSelectionKey, choice: "yes", mode: "addPercent", percent: weedPercent, basis: "base" }] : []),
        ],
      },
    },
  };
}

function isSizeOption(option: ProductIntakeOption): boolean {
  const text = `${option.label} ${option.normalizedGroup}`.toLowerCase();
  return /\b(size|sizes|dimension|dimensions|width|height)\b/.test(text);
}

function hasFixedSizeChoices(option: ProductIntakeOption | null): boolean {
  if (!option) return false;
  const choices = option.sampleValues.map((value) => value.trim()).filter(Boolean);
  if (choices.length < 2) return false;
  return choices.some((value) => /\d+(\.\d+)?\s*(x|×|by)\s*\d+(\.\d+)?/i.test(value)) || choices.length >= 2;
}

function hasMultipleSelectableFixedSizeChoices(option: ProductIntakeOption | null): boolean {
  return Boolean(option && option.sampleValues.map((value) => value.trim()).filter(Boolean).length > 1);
}

function resolveSizeMode(brief: ProductIntakeBrief, sizeOption: ProductIntakeOption | null): SizeMode {
  const text = `${brief.sizeBehavior.behavior} ${brief.sizeBehavior.notes ?? ""}`.toLowerCase();
  const custom = /custom|dimension|width|height|area|sqft|square|linear/.test(text);
  const fixed = /fixed|standard|preset|predefined|dropdown|list|sizes/.test(text) || hasFixedSizeChoices(sizeOption);
  if (fixed && !custom) return "fixed_dropdown";
  if (custom) return "custom_dimension";
  if (fixed) return "fixed_dropdown";
  return "none";
}

function shouldCollectQuantity(brief: ProductIntakeBrief): boolean {
  const text = `${brief.quantityBehavior.behavior} ${brief.quantityBehavior.notes ?? ""}`.toLowerCase();
  return !/unknown|none|not applicable|fixed/.test(text);
}

function quantityPricingBehaviorForBrief(brief: ProductIntakeBrief): ProductIntakeQuantityPricingBehavior {
  const text = `${brief.pricingAnalysis.behavior} ${brief.pricingAnalysis.notes ?? ""}`.toLowerCase();
  if (/flat|fixed/.test(text)) return "flat_fee";
  if (/tier/.test(text)) return "quantity_tiers";
  if (/qty|quantity|piece|each/.test(text)) return "per_piece";
  return "per_square_foot";
}

function quantityMetadataForBrief(brief: ProductIntakeBrief, quantityOnly: boolean) {
  const behavior = compactText(brief.quantityBehavior.behavior, "unknown");
  const notes = compactText(brief.quantityBehavior.notes, "");
  const sourceOptions = [...brief.requiredOptions, ...brief.optionalOptions]
    .filter((option) => {
      const text = `${option.label} ${option.normalizedGroup}`.toLowerCase();
      return /\b(qty|quantity|quantities|tier|tiers|piece|pieces)\b/.test(text);
    })
    .map((option) => ({
      label: option.label,
      normalizedGroup: option.normalizedGroup,
      required: option.required,
      confidence: option.confidence,
      sampleValues: option.sampleValues,
      sourcePaths: option.sourcePaths,
    }));

  return buildProductIntakeQuantityMetadata({
    behavior,
    confidence: brief.quantityBehavior.confidence,
    notes: notes || null,
    quantityOnly,
    sourceOptions,
    pricingBehavior: quantityPricingBehaviorForBrief(brief),
  });
}

function pricingModeForBrief(brief: ProductIntakeBrief): "area" | "quantity" | "flat" {
  const text = `${brief.pricingAnalysis.behavior} ${brief.pricingAnalysis.notes ?? ""}`.toLowerCase();
  if (/flat|fixed/.test(text)) return "flat";
  if (/qty|quantity|tier|piece|each/.test(text)) return "quantity";
  return "area";
}

function collectTemplateIds(brief: ProductIntakeBrief, answers: ProductIntakeAnswerLike[] = []): string[] {
  const ids = new Set<string>();
  const answerByKey = new Map(answers.map((answer) => [answer.questionKey, answer.answer]));
  for (const option of [...brief.requiredOptions, ...brief.optionalOptions]) {
    if (option.source === "reusable_template" && option.reuseTemplateId) ids.add(option.reuseTemplateId);
    for (const match of option.templateMatches) {
      const answerKey = `review-template-${safeKey(option.normalizedGroup, "option").replace(/_/g, "-")}-${safeKey(match.templateId, "template").replace(/_/g, "-")}`;
      if (answerByKey.get(answerKey) === "reuse") ids.add(match.templateId);
    }
  }
  return Array.from(ids).slice(0, 20);
}

function applyTemplateMatches(tree: OptionTreeV2, templates: ProductIntakeDraftTemplateRow[]): { tree: OptionTreeV2; reusedTemplateIds: Set<string> } {
  let current: OptionTreeV2 = tree;
  const reusedTemplateIds = new Set<string>();
  for (const template of templates) {
    // Each template is imported once per new draft. Stable, tree-local IDs keep
    // the reviewed selection keys and pricing references identical at creation.
    const cloned = cloneTemplateIntoTree(current, template.templateTree, { sourceTemplateId: template.id, importInstanceId: `intake_${template.id}` });
    if (!cloned.ok) continue;
    current = cloned.tree as OptionTreeV2;
    reusedTemplateIds.add(template.id);
  }
  return { tree: current, reusedTemplateIds };
}

function optionUsesReusedTemplate(option: ProductIntakeOption, reusedTemplateIds: Set<string>): boolean {
  return Boolean(option.reuseTemplateId && reusedTemplateIds.has(option.reuseTemplateId)) ||
    option.templateMatches.some((match) => reusedTemplateIds.has(match.templateId));
}

function classifyOptionGroup(option: ProductIntakeOption): DraftGroupKey {
  const text = `${option.label} ${option.normalizedGroup}`.toLowerCase();
  if (/material|substrate|stock/.test(text)) return "materials";
  if (/side|sides|print|color|white ink|ink/.test(text)) return "print_setup";
  if (/stake|h-wire|h wire|standoff|stand off|hardware|frame|grommet stake/.test(text)) return "hardware";
  if (/laminate|lamination/.test(text)) return "lamination";
  if (/weed\s*(?:and|&)?\s*tape|weeding|transfer tape|application prep|mask/.test(text)) return "application_prep";
  if (/contour|kiss cut|die cut|cutting|cut type/.test(text)) return "cutting";
  if (/grommet|pole pocket|pocket|rounded|corner|hem|sew|finish|shape/.test(text)) return "finishing";
  return "finishing";
}

function conceptKeyForOption(option: ProductIntakeOption): string {
  const key = conceptKeyFromText(option.normalizedGroup || option.label);
  return key;
}

function conceptKeyFromText(value: string): string {
  const key = safeKey(value, "option").replace(/__.+$/, "");
  if (/qty|quantity|quantities|tier|tiers/.test(key)) return "quantity";
  if (/printed?_?sides?|sides?/.test(key)) return "printed_sides";
  if (/grommet/.test(key)) return "grommets";
  if (/pole.*pocket|pocket/.test(key)) return "pole_pockets";
  if (/laminat/.test(key)) return "laminate";
  if (/contour|cut_type|die_cut|kiss_cut/.test(key)) return "cut_type";
  if (/weed.*tape|weeding|transfer_tape/.test(key)) return "weed_and_tape";
  if (/h_?wire|stake/.test(key)) return "h_wire_stakes";
  if (/material|substrate/.test(key)) return "material";
  if (/size|dimension|width|height/.test(key)) return "size";
  return key;
}

function normalizeProductIntakeRuntimeRoots(tree: OptionTreeV2): OptionTreeV2 {
  const nodes = tree.nodes ?? {};
  const edges = tree.edges ?? [];
  const roots = new Set<string>();

  tree.edges = edges.map((edge) => {
    const from = nodes[edge.fromNodeId];
    const to = nodes[edge.toNodeId];
    if (String(from?.type ?? "").toUpperCase() !== "GROUP" && String(to?.type ?? "").toUpperCase() !== "GROUP") {
      return edge;
    }
    if (to && String(to.type ?? "").toUpperCase() !== "GROUP" && String(to.status ?? "ENABLED").toUpperCase() !== "DELETED") {
      roots.add(to.id);
    }
    return { ...edge, status: "DISABLED" as const };
  });

  for (const rootId of tree.rootNodeIds ?? []) {
    const node = nodes[rootId];
    if (!node || String(node.type ?? "").toUpperCase() === "GROUP" || String(node.status ?? "ENABLED").toUpperCase() === "DELETED") continue;
    roots.add(rootId);
  }

  for (const node of Object.values(nodes)) {
    if (String(node.type ?? "").toUpperCase() !== "INPUT") continue;
    if (String(node.status ?? "ENABLED").toUpperCase() === "DELETED") continue;
    roots.add(node.id);
  }

  tree.rootNodeIds = Array.from(roots);
  return tree;
}

function collectTreeConcepts(tree: OptionTreeV2): Set<string> {
  const concepts = new Set<string>();
  for (const node of Object.values(tree.nodes)) {
    const raw = String(node.input?.selectionKey ?? node.key ?? node.label ?? "");
    if (raw) concepts.add(conceptKeyFromText(raw));
  }
  return concepts;
}

function bestMaterialMatch(brief: ProductIntakeBrief) {
  if (brief.materialSelection === "unset") return null;
  return brief.materialAnalysis.likelyMaterialMatches
    .filter((match) => match.materialId)
    .sort((a, b) => b.confidence - a.confidence)[0] ?? null;
}

function selectedMaterialAnswerId(brief: ProductIntakeBrief, answers: ProductIntakeAnswerLike[]): string | null {
  const selectedId = answers.find((row) => row.questionKey === "select-material")?.answer;
  return typeof selectedId === "string" && brief.materialAnalysis.likelyMaterialMatches.some((candidate) => candidate.materialId === selectedId)
    ? selectedId : null;
}

function hasExactSourceMaterialReference(brief: ProductIntakeBrief, material: { name: string; sku?: string | null }): boolean {
  const normalize = (text: string | null | undefined) => text?.trim().toLowerCase().replace(/\s+/g, " ") || "";
  const names = [normalize(material.name), normalize(material.sku)].filter(Boolean);
  return brief.materialAnalysis.detectedMaterialReferences.some((reference) => names.includes(normalize(reference)));
}

function confirmedMaterialId(brief: ProductIntakeBrief, answers: ProductIntakeAnswerLike[] = []): string | null {
  if (brief.materialSelection === "unset" || brief.workflowIntent === "service_fee") return null;
  if (brief.corrections?.primaryMaterialId !== undefined) return brief.corrections.primaryMaterialId;
  const explicitId = selectedMaterialAnswerId(brief, answers);
  if (explicitId) return explicitId;
  const matches = new Set(brief.materialAnalysis.likelyMaterialMatches
    .filter((candidate) => candidate.materialId && hasExactSourceMaterialReference(brief, candidate))
    .map((candidate) => candidate.materialId!));
  return matches.size === 1 ? Array.from(matches)[0] : null;
}

function materialReviewMetadata(brief: ProductIntakeBrief, answers: ProductIntakeAnswerLike[]) {
  if (brief.materialSelection === "unset") {
    return {
      materialMatchStatus: "resolved" as const,
      materialAssociationRequired: false,
      sourceMaterialText: null,
      candidateMatches: [],
      confidence: 100,
      warnings: [],
    };
  }
  const sourceMaterialText = unique(brief.materialAnalysis.detectedMaterialReferences.map((value) => value.trim()).filter(Boolean)).join(", ") || null;
  const candidateMatches = brief.materialAnalysis.likelyMaterialMatches
    .slice(0, 10)
    .map((match) => ({
      materialId: match.materialId ?? null,
      sku: match.sku ?? null,
      name: match.name,
      confidence: match.confidence,
    }));
  const matchConfidence = Math.max(
    brief.materialAnalysis.confidence,
    ...candidateMatches.map((match) => match.confidence),
    0,
  );
  const resolved = confirmedMaterialId(brief, answers) !== null;
  const materialMatchStatus: "resolved" | "review_required" | "unresolved" = resolved
    ? "resolved"
    : candidateMatches.length > 0 || sourceMaterialText
      ? "review_required"
      : "unresolved";
  const materialAssociationRequired = materialMatchStatus !== "resolved";

  return {
    materialMatchStatus,
    materialAssociationRequired,
    sourceMaterialText,
    candidateMatches,
    confidence: matchConfidence,
    warnings: materialAssociationRequired ? ["Material association required."] : [],
  };
}

function assessDraftQuality(args: {
  brief: ProductIntakeBrief;
  tree: OptionTreeV2;
  sizeMode: SizeMode;
  pricingReadiness: IntakePricingAnalysis;
  skippedTemplateOptionCount: number;
  requestedTemplateCount: number;
  reusedTemplateCount: number;
}): ProductIntakeDraftQuality {
  let score = 100;
  const reasons: string[] = [];
  const warnings: string[] = [];
  const nodes = Object.values(args.tree.nodes);
  const inputNodes = nodes.filter((node) => node.kind === "question" || String(node.type ?? "").toUpperCase() === "INPUT");
  const selectionKeys = inputNodes.map((node) => String(node.input?.selectionKey ?? node.key ?? node.id));
  const labels = inputNodes.map((node) => safeKey(String(node.label ?? ""), "option"));
  const duplicateSelectionKeys = selectionKeys.filter((key, index) => selectionKeys.indexOf(key) !== index);
  const duplicateLabels = labels.filter((label, index) => labels.indexOf(label) !== index);
  const hasDimensionSize = inputNodes.some((node) => (node.input?.selectionKey === "size" || node.key === "size") && node.input?.type === "dimension");
  const hasDropdownSize = inputNodes.some((node) => (node.input?.selectionKey === "size" || node.key === "size") && node.input?.type === "select");
  const groupNodes = nodes.filter((node) => String(node.type ?? "").toUpperCase() === "GROUP");
  const invalidRootGroups = args.tree.rootNodeIds.some((nodeId) => {
    const node = args.tree.nodes[nodeId];
    return node && String(node.type ?? "").toUpperCase() === "GROUP";
  });
  const generatedMatrix = Boolean((args.tree as any).pricingMatrix?.rows?.length && args.tree.meta?.productIntake?.matrixDraft?.generatedByAI === true);

  if (duplicateSelectionKeys.length > 0) {
    score -= 15;
    warnings.push("Duplicate option selection keys detected.");
  }
  if (duplicateLabels.length > 0) {
    score -= 10;
    warnings.push("Duplicate option concepts detected.");
  }
  if (hasDimensionSize && hasDropdownSize) {
    score -= 25;
    warnings.push("Conflicting size controls detected.");
  }
  if (!bestMaterialMatch(args.brief) || args.brief.materialAnalysis.confidence < 65) {
    score -= 15;
    warnings.push("Material match needs review.");
  }
  if (args.brief.pricingAnalysis.behavior === "unknown" || args.brief.pricingAnalysis.confidence < 65) {
    score -= 15;
    warnings.push("Pricing setup required.");
  }
  if (!hasConfiguredPricing(args.pricingReadiness.base, args.pricingReadiness.qtyTiers)) {
    score -= 25;
    warnings.push("Base pricing is missing and must be configured before publish.");
  }
  if (!inputNodes.some((node) => node.input?.required === true)) {
    score -= 25;
    warnings.push("Missing required PBV2 inputs.");
  }
  if (generatedMatrix) {
    score += 5;
    warnings.push("AI-generated pricing matrix draft must be reviewed before publish.");
  }
  const unresolvedRequired = args.brief.missingDecisions.filter((decision) => decision.severity === "blocker");
  if (unresolvedRequired.length > 0) {
    score -= 20;
    warnings.push(`${unresolvedRequired.length} required decision(s) remain unresolved.`);
  }
  const templateAmbiguity = [
    ...args.brief.templateMatches,
    ...args.brief.requiredOptions.flatMap((option) => option.templateMatches),
    ...args.brief.optionalOptions.flatMap((option) => option.templateMatches),
  ].filter((match) => match.recommendation === "review_required");
  if (templateAmbiguity.length > 0) {
    score -= 10;
    warnings.push("Template ambiguity needs review.");
  }
  if (invalidRootGroups) {
    score -= 10;
    warnings.push("Runtime root organization needs review.");
  }
  if (args.requestedTemplateCount > args.reusedTemplateCount) {
    score -= 5;
    warnings.push("One or more reusable templates could not be applied.");
  }

  if (args.sizeMode === "fixed_dropdown") reasons.push("Fixed size is preserved as intake metadata unless multiple selectable sizes are present.");
  if (args.sizeMode === "custom_dimension") reasons.push("Custom size behavior is captured through required line-item dimensions.");
  if (args.skippedTemplateOptionCount > 0) reasons.push(`${args.skippedTemplateOptionCount} generic option(s) skipped because reusable templates were applied.`);
  if (groupNodes.length >= 2 && !invalidRootGroups) reasons.push("Options were organized into logical PBV2 groups.");
  reasons.push("Quote/order line item quantity remains outside customer-facing PBV2 options.");
  if (generatedMatrix) {
    reasons.push("High-confidence AI pricing matrix draft was generated for review.");
  } else if (args.pricingReadiness.matrixReadiness.required) {
    reasons.push("Matrix pricing guidance was preserved without generating matrix rows because source pricing was incomplete or below confidence threshold.");
  }
  if (warnings.length === 0) reasons.push("No draft quality penalties detected.");

  const normalizedScore = Math.max(0, Math.min(100, Math.round(score)));
  return {
    score: normalizedScore,
    label: normalizedScore >= 90 ? "Excellent" : normalizedScore >= 75 ? "Good" : "Needs Review",
    reasons,
    warnings,
  };
}

export function buildProductIntakeDraftTree(args: {
  brief: ProductIntakeBrief;
  sessionId: string;
  productName: string;
  userId: string | null;
  templates?: ProductIntakeDraftTemplateRow[];
  sourceText?: string | null;
  sourceJson?: unknown;
  answers?: ProductIntakeAnswerLike[];
  formulaAssignment?: ProductIntakeFormulaAssignment | null;
  now?: Date;
}): OptionTreeV2 {
  const now = args.now ?? new Date();
  const usedNodeIds = new Set<string>();
  const usedEdgeIds = new Set<string>();
  const sourceText = collectBriefText(args.brief, args.sourceText, args.sourceJson);
  const quantityOnly = isQuantityOnlyIntake(args.brief, sourceText);
  const fixedDimensionsRequested = !args.brief.corrections?.sizeBehavior && Boolean(parseFixedDimensionText(sourceText)) &&
    /\b(?:fixed(?:[-\s]?size|\s+dimensions?)?|does\s+not\s+(?:ask\s+for|require)\s+dimensions)\b/i.test(sourceText);
  const sizeOption = [...args.brief.requiredOptions, ...args.brief.optionalOptions].find(isSizeOption) ?? null;
  const sizeMode = quantityOnly ? "none" as const : fixedDimensionsRequested ? "fixed_dropdown" as const : resolveSizeMode(args.brief, sizeOption);
  const fixedDimensions = fixedDimensionsForBrief(args.brief, sizeOption, sourceText, sizeMode);
  const sizeMetadata = sizeMetadataForBrief({ brief: args.brief, sizeOption, sizeMode, fixedDimensions });
  const materialMatch = bestMaterialMatch(args.brief);
  const materialReview = materialReviewMetadata(args.brief, args.answers ?? []);
  const pricingReadiness = analyzeDraftPricing({
    brief: args.brief,
    sourceText: args.sourceText,
    sourceJson: args.sourceJson,
    answers: args.answers,
  });
  if (args.brief.minimumChargeExplicitlyUnset) {
    delete pricingReadiness.base.minimumChargeCents;
    pricingReadiness.warnings = pricingReadiness.warnings.filter((warning) => !/minimum charge/i.test(warning));
  }
  // A quantity-only product is priced by line-item quantity and its selected
  // tier. Never carry a category-derived square-foot formula into that tree.
  const formulaAssignment = quantityOnly && !args.formulaAssignment?.formulaTemplateId
    ? null
    : args.formulaAssignment ?? formulaAssignmentForBrief(args.brief, sourceText, args.answers);
  let tree: OptionTreeV2 = {
    schemaVersion: 2,
    status: "DRAFT",
    rootNodeIds: [],
    nodes: {},
    edges: [],
    meta: {
      title: `${args.productName} PBV2 Draft`,
      updatedAt: now.toISOString(),
      updatedByUserId: args.userId ?? undefined,
      notes: `Generated from Product Intake session ${args.sessionId}. Product remains inactive until the normal publish flow is completed.`,
      pricingProfileKey: quantityOnly ? "qty_only" : "default",
      pricingV2: {
        unitSystem: "imperial",
        tierBasis: "line_item_quantity",
        base: pricingReadiness.base,
        qtyTiers: pricingReadiness.qtyTiers,
      },
      requiresDimensions: !quantityOnly && sizeMode === "custom_dimension",
      ...(fixedDimensions ? { fixedDimensions } : {}),
      productIntake: {
        sessionId: args.sessionId,
        productName: args.productName,
        confidence: args.brief.overallConfidence,
        sizeMode,
        ...(fixedDimensions ? { fixedDimensions } : {}),
        size: sizeMetadata,
        quantity: quantityMetadataForBrief(args.brief, quantityOnly),
        pricingReadiness: {
          base: pricingReadiness.base,
          sources: pricingReadiness.sources,
          warnings: pricingReadiness.warnings,
          basePricingConfigured: hasConfiguredPricing(pricingReadiness.base, pricingReadiness.qtyTiers),
          likelyMatrixPricing: pricingReadiness.likelyMatrixPricing,
          candidateDimensions: pricingReadiness.candidateDimensions,
          matrixEvidence: pricingReadiness.matrixEvidence,
          matrixType: pricingReadiness.matrixReadiness.matrixType,
          matrixConfidence: pricingReadiness.matrixReadiness.matrixConfidence,
          detectedSizes: pricingReadiness.matrixReadiness.detectedSizes,
          detectedQuantityBreaks: pricingReadiness.matrixReadiness.detectedQuantityBreaks,
          detectedMaterials: pricingReadiness.matrixReadiness.detectedMaterials,
          detectedPricingSignals: pricingReadiness.matrixReadiness.detectedPricingSignals,
        },
        matrixReadiness: pricingReadiness.matrixReadiness,
        pricingWarnings: pricingReadiness.warnings,
        materialMatch: materialMatch ? {
          materialId: materialMatch.materialId,
          sku: materialMatch.sku,
          name: materialMatch.name,
          confidence: materialMatch.confidence,
        } : null,
        materialMatchStatus: materialReview.materialMatchStatus,
        materialAssociationRequired: materialReview.materialAssociationRequired,
        sourceMaterialText: materialReview.sourceMaterialText,
        materialCandidateMatches: materialReview.candidateMatches,
        materialWarnings: materialReview.warnings,
        materialSelection: args.brief.materialSelection ?? "auto",
        requiresProofApproval: args.brief.requiresProofApproval === true,
        requiresProductionJob: args.brief.requiresProductionJob ?? null,
        productionRoute: args.brief.productionRoute ?? null,
        missingDecisions: args.brief.missingDecisions.map((decision) => ({
          id: decision.id,
          question: decision.question,
          severity: decision.severity,
        })),
      },
    },
  };

  const requestedTemplateCount = collectTemplateIds(args.brief, args.answers).length;
  const requestedTemplateIds = new Set(collectTemplateIds(args.brief, args.answers));
  const templateResult = applyTemplateMatches(
    tree,
    (args.templates ?? []).filter((template) => requestedTemplateIds.has(template.id)).sort((a,b) => a.id.localeCompare(b.id)),
  );
  tree = templateResult.tree;
  const reusedTemplateIds = templateResult.reusedTemplateIds;
  usedNodeIds.clear();
  Object.keys(tree.nodes).forEach((nodeId) => usedNodeIds.add(nodeId));
  (tree.edges ?? []).forEach((edge) => {
    if (edge.id) usedEdgeIds.add(edge.id);
  });
  const templateConcepts = collectTreeConcepts(tree);

  let sortOrder = tree.rootNodeIds.length + 1;
  if (sizeMode === "fixed_dropdown" && sizeOption && hasMultipleSelectableFixedSizeChoices(sizeOption)) {
    const choices = optionChoices(sizeOption, args.answers);
    addQuestionNode({
      tree,
      key: "size",
      label: "Size",
      inputType: choices.length > 0 ? "select" : "boolean",
      required: sizeOption.required,
      choices: choices.length > 0 ? choices : undefined,
      usedNodeIds,
      usedEdgeIds,
      groupKey: "size_quantity",
      sortOrder: sortOrder++,
    });
  }

  if (shouldCollectQuantity(args.brief)) {
    const quantityWarnings = Array.isArray(tree.meta?.productIntake?.quantityWarnings)
      ? tree.meta.productIntake.quantityWarnings as string[]
      : [];
    tree.meta = {
      ...(tree.meta ?? {}),
      productIntake: {
        sessionId: args.sessionId,
        productName: args.productName,
        confidence: args.brief.overallConfidence,
        ...(tree.meta?.productIntake ?? {}),
        quantityWarnings: [
          ...quantityWarnings,
          "Quantity behavior found in intake. Quantity remains a quote/order line item field and was not generated as a PBV2 option.",
        ],
      },
    };
  }

  let skippedTemplateOptionCount = 0;
  for (const option of [...args.brief.requiredOptions, ...args.brief.optionalOptions]) {
    if (isSizeOption(option)) continue;
    const optionConcept = conceptKeyForOption(option);
    if (optionConcept === "quantity") {
      skippedTemplateOptionCount += 1;
      continue;
    }
    if (optionUsesReusedTemplate(option, reusedTemplateIds) || templateConcepts.has(conceptKeyForOption(option))) {
      skippedTemplateOptionCount += 1;
      continue;
    }
    const key = safeKey(option.normalizedGroup || option.label, "option");
    const answerByKey = new Map((args.answers ?? []).map((answer) => [answer.questionKey, answer.answer]));
    const optionPrefix = customOptionPrefix(option);
    const requiredAnswer = answerByKey.get(`${optionPrefix}-required`);
    const selectionModeAnswer = answerByKey.get(`${optionPrefix}-selection-mode`);
    const resolvedRequired = typeof requiredAnswer === "boolean" ? requiredAnswer : option.required;
    const resolvedSelectionMode = selectionModeAnswer === "multi" || selectionModeAnswer === "single"
      ? selectionModeAnswer
      : option.selectionMode ?? "single";
    const choices = optionChoices(option, args.answers);
    const defaultValue = defaultChoiceValue(option, args.answers, choices);
    addQuestionNode({
      tree,
      key,
      label: compactText(option.label, option.normalizedGroup),
      inputType: choices.length > 0 ? (resolvedSelectionMode === "multi" ? "multiselect" : "select") : "boolean",
      required: resolvedRequired,
      choices: choices.length > 0 ? choices : undefined,
      defaultValue,
      usedNodeIds,
      usedEdgeIds,
      groupKey: classifyOptionGroup(option),
      sortOrder: sortOrder++,
    });
  }

  if (tree.rootNodeIds.length === 0 && quantityOnly) {
    addQuantityOnlyPricingRoot(tree, usedNodeIds);
  } else if (tree.rootNodeIds.length === 0) {
    addQuestionNode({
      tree,
      key: "review_required",
      label: "Review Required",
      inputType: "boolean",
      required: true,
      usedNodeIds,
      usedEdgeIds,
      groupKey: "review",
      sortOrder,
    });
  }

  applyFormulaProductBehaviors(tree, sourceText, formulaAssignment,
    args.answers?.find(({ questionKey }) => questionKey === "confirm-weed-and-tape-contour-rule")?.answer,
  );

  const matrixSourceText = appendMatrixAnswerSourceText({
    sourceText,
    tree,
    answers: args.answers,
    readiness: pricingReadiness.matrixReadiness,
  });
  const correctedPricingModel = args.brief.corrections?.pricingModel;
  const generatedMatrix = formulaAssignment || (correctedPricingModel && !["quantity_tiers", "matrix_or_tiered"].includes(correctedPricingModel)) ? null : buildGeneratedMatrixDraft({
      tree,
      sessionId: args.sessionId,
      sourceText: matrixSourceText,
      pricingReadiness,
    });
  if (generatedMatrix) {
    (tree as any).pricingMatrix = generatedMatrix.matrix;
    pricingReadiness.matrixReadiness = generatedMatrix.readiness;
    pricingReadiness.likelyMatrixPricing = true;
    pricingReadiness.candidateDimensions = generatedMatrix.readiness.matrixDimensions;
    pricingReadiness.matrixEvidence = generatedMatrix.readiness.reasoning;
    pricingReadiness.warnings = pricingReadiness.warnings.filter((warning) => !/Likely matrix pricing detected/i.test(warning));
    pricingReadiness.warnings.push("AI generated a PBV2 Pricing Matrix draft from explicit source prices. Review rows before publish.");
    tree.meta = {
      ...(tree.meta ?? {}),
      productIntake: {
        sessionId: args.sessionId,
        productName: args.productName,
        confidence: args.brief.overallConfidence,
        ...(tree.meta?.productIntake ?? {}),
        pricingReadiness: {
          ...(tree.meta?.productIntake?.pricingReadiness ?? {}),
          base: pricingReadiness.base,
          sources: pricingReadiness.sources,
          warnings: pricingReadiness.warnings,
          basePricingConfigured: hasConfiguredPricing(pricingReadiness.base, pricingReadiness.qtyTiers),
          likelyMatrixPricing: true,
          candidateDimensions: generatedMatrix.readiness.matrixDimensions,
          matrixEvidence: generatedMatrix.readiness.reasoning,
          matrixType: generatedMatrix.readiness.matrixType,
          matrixConfidence: generatedMatrix.readiness.matrixConfidence,
          detectedSizes: generatedMatrix.readiness.detectedSizes,
          detectedQuantityBreaks: generatedMatrix.readiness.detectedQuantityBreaks,
          detectedMaterials: generatedMatrix.readiness.detectedMaterials,
          detectedPricingSignals: generatedMatrix.readiness.detectedPricingSignals,
        },
        matrixReadiness: generatedMatrix.readiness,
        matrixDraft: generatedMatrix.draft,
        pricingWarnings: pricingReadiness.warnings,
      },
    };
  }

  tree = normalizeProductIntakeRuntimeRoots(tree);

  const draftQuality = assessDraftQuality({
    brief: args.brief,
    tree,
    sizeMode,
    pricingReadiness,
    skippedTemplateOptionCount,
    requestedTemplateCount,
    reusedTemplateCount: reusedTemplateIds.size,
  });
  tree.meta = {
    ...(tree.meta ?? {}),
    productIntake: {
      ...(tree.meta?.productIntake ?? {
        sessionId: args.sessionId,
        productName: args.productName,
        confidence: args.brief.overallConfidence,
      }),
      draftQuality,
    },
  };

  const validation = validateOptionTreeV2(tree);
  if (!validation.ok) {
    throw new ProductIntakeSessionError(500, `Generated PBV2 draft tree is invalid: ${validation.errors.join("; ")}`, "PBV2_DRAFT_INVALID");
  }
  return tree;
}

export function buildProductIntakeProductValues(args: {
  organizationId: string;
  productId: string;
  brief: ProductIntakeBrief;
  productTypeId: string | null;
  formulaAssignment?: ProductIntakeFormulaAssignment | null;
  answers?: ProductIntakeAnswerLike[];
  sourceText?: string | null;
  sourceJson?: unknown;
}) {
  const productName = compactText(args.brief.productIdentity.likelyProductName.value, "Product Intake Draft");
  const summaryEvidence = args.brief.sourceEvidence
    .map((evidence) => `${evidence.label}: ${evidence.value ?? ""}`.trim())
    .filter(Boolean)
    .slice(0, 3)
    .join("; ");
  const sourceText = collectBriefText(args.brief, args.sourceText, args.sourceJson);
  const allowRotation = explicitAllowRotation(sourceText);
  const sheetOrRollConfig = explicitSheetOrRollConfig(sourceText);
  // Keep the persisted product lifecycle semantics aligned with the PBV2 DRAFT
  // generated from the same explicit intake text. The assistant must not turn a
  // service/quantity-only request into a dimensioned production product.
  const serviceFee = args.brief.workflowIntent === "service_fee" ||
    (!args.brief.corrections?.workflowIntent && /\b(?:service\s+(?:product|fee)|service[-\s]?fee)\b/i.test(sourceText));
  const quantityOnly = isQuantityOnlyIntake(args.brief, sourceText);
  const proofRequired = args.brief.requiresProofApproval ?? /\b(?:proof\s+(?:required|needed|mandatory)|requires?\s+proof)\b/i.test(sourceText);
  // The tree and product record must agree: quantity-only pricing uses the
  // canonical PBV2 quantity profile and cannot retain an area formula.
  const formulaAssignment = quantityOnly && !args.formulaAssignment?.formulaTemplateId ? null : args.formulaAssignment;
  const formulaConfig = formulaAssignment?.config ?? {};
  const templateRotation = args.brief.corrections?.formulaTemplate?.variables.allow_rotation;
  const pricingProfileConfig = Object.keys({ ...formulaConfig, ...sheetOrRollConfig }).length > 0 || allowRotation !== null
    ? { ...sheetOrRollConfig, ...(allowRotation === null ? {} : { allowRotation }), ...formulaConfig,
      ...(templateRotation === undefined ? {} : { allowRotation: Boolean(templateRotation) }) }
    : null;

  return {
    id: args.productId,
    organizationId: args.organizationId,
    name: productName,
    description: args.brief.corrections?.description ?? (summaryEvidence || `Inactive product draft generated from Product Intake for ${productName}.`),
    productTypeId: args.productTypeId,
    category: args.brief.productIdentity.category.value,
    pricingMode: formulaAssignment?.pricingProfileKey === "fee" ? "flat" :
      formulaAssignment?.formulaTemplateId && quantityOnly ? "quantity" : pricingModeForBrief(args.brief),
    pricingEngine: formulaAssignment
      ? (formulaAssignment.pricingFormulaId ? "formulaLibrary" as const : "pricingFormula" as const)
      : "pricingProfile" as const,
    pricingFormulaId: formulaAssignment?.pricingFormulaId ?? null,
    pricingFormula: formulaAssignment?.expression ?? null,
    pricingProfileKey: formulaAssignment?.pricingProfileKey ?? (quantityOnly ? "qty_only" : "default"),
    pricingProfileConfig: serviceFee && !formulaAssignment?.formulaTemplateId ? null : pricingProfileConfig,
    primaryMaterialId: serviceFee ? null : confirmedMaterialId(args.brief, args.answers),
    measurementMode: quantityOnly ? "quantity_only" as const : "dimensions_required" as const,
    workflowIntent: serviceFee ? "service_fee" as const : args.brief.workflowIntent ?? "standard_production" as const,
    requiresProductionJob: serviceFee ? false : args.brief.requiresProductionJob ?? (quantityOnly ? explicitlyRequiresProductionJob(sourceText) : true),
    requiresProofApproval: proofRequired,
    isTaxable: true,
    isService: serviceFee,
    isActive: false,
    optionTreeJson: null,
    pbv2ActiveTreeVersionId: null,
  };
}

function resolveProductTypeId(brief: ProductIntakeBrief, rows: Array<{ id: string; name: string }>): string | null {
  if (brief.corrections?.productTypeId !== undefined) return brief.corrections.productTypeId;
  const expected = compactText(brief.productIdentity.productType.value, "").toLowerCase();
  if (!expected) return null;
  const exact = rows.find((row) => row.name.toLowerCase() === expected);
  if (exact) return exact.id;
  return rows.find((row) => expected.includes(row.name.toLowerCase()) || row.name.toLowerCase().includes(expected))?.id ?? null;
}

export async function prepareIntakeDraft(tx: any, { organizationId, sessionId, userId }: {organizationId: string; sessionId: string; userId: string | null}, productId: string, now: Date) {
        const [sessionRow] = await tx
          .select()
          .from(productIntakeSessions)
          .where(and(eq(productIntakeSessions.id, sessionId), eq(productIntakeSessions.organizationId, organizationId)))
          .limit(1);

        if (!sessionRow) {
          throw new ProductIntakeSessionError(404, "Product Intake session not found.", "SESSION_NOT_FOUND");
        }
        if (sessionRow.createdProductId || sessionRow.createdPbv2TreeVersionId) {
          throw new ProductIntakeSessionError(409, "This intake session already created a draft product.", "INTAKE_DRAFT_ALREADY_CREATED");
        }
        if (sessionRow.status !== "ready_for_draft") {
          throw new ProductIntakeSessionError(409, "Only ready_for_draft intake sessions can create draft products.", "INTAKE_NOT_READY");
        }

        const brief = productIntakeBriefSchema.parse(sessionRow.aiBriefJson);
        const formulaTemplate = await validateProductIntakeCorrectionReferences(tx, organizationId, brief);
        const correctedStateErrors = correctedStateBlockers(brief, sessionRow.confidenceJson?.correctedStateContract);
        if (correctedStateErrors.length > 0) {
          throw new ProductIntakeSessionError(
            409,
            `The corrected Product Intake configuration is incomplete: ${correctedStateErrors.join(" ")}`,
            "INCOMPLETE_CORRECTED_STATE",
          );
        }
        const productName = compactText(brief.productIdentity.likelyProductName.value, "Product Intake Draft");
        const storedAnswers: ProductIntakeAnswerLike[] = await tx
          .select({
            questionKey: productIntakeAnswers.questionKey,
            answer: productIntakeAnswers.answerJson,
          })
          .from(productIntakeAnswers)
          .where(and(
            eq(productIntakeAnswers.organizationId, organizationId),
            eq(productIntakeAnswers.sessionId, sessionId),
          ));
        const answerRows = storedAnswers.filter(({ questionKey }) => !brief.corrections?.optionGroups?.some((group) =>
          isProductIntakeOptionQuestion(questionKey, group.normalizedGroup),
        ));
        const customOptionErrors = validateProductIntakeCustomOptions(brief, answerRows);
        if (customOptionErrors.length > 0) {
          throw new ProductIntakeSessionError(
            409,
            `Complete generated option setup before creating the PBV2 draft: ${customOptionErrors.join(" ")}`,
            "INCOMPLETE_CUSTOM_OPTIONS",
          );
        }
        const templateIds = collectTemplateIds(brief, answerRows);
        const templateRows = templateIds.length > 0
          ? await tx
            .select({ id: pbv2OptionGroupTemplates.id, templateTree: pbv2OptionGroupTemplates.templateTree })
            .from(pbv2OptionGroupTemplates)
            .where(and(
              inArray(pbv2OptionGroupTemplates.id, templateIds),
              eq(pbv2OptionGroupTemplates.state, "active"),
              or(
                eq(pbv2OptionGroupTemplates.organizationId, organizationId),
                eq(pbv2OptionGroupTemplates.isSystemTemplate, true),
              ),
            ))
          : [];
        const typeRows = await tx
          .select({ id: productTypes.id, name: productTypes.name })
          .from(productTypes)
          .where(eq(productTypes.organizationId, organizationId));
        const productTypeId = resolveProductTypeId(brief, typeRows);
        const formulaSourceText = collectBriefText(brief, sessionRow.sourceText, sessionRow.sourceJson);
        let formulaAssignment = isQuantityOnlyIntake(brief, formulaSourceText)
          ? null
          : formulaAssignmentForBrief(brief, formulaSourceText, answerRows);
        if (formulaTemplate && brief.corrections?.formulaTemplate) {
          const { variables } = brief.corrections.formulaTemplate;
          formulaAssignment = {
            code: formulaTemplate.id, name: formulaTemplate.name, expression: formulaTemplate.formula,
            pricingProfileKey: isQuantityOnlyIntake(brief, formulaSourceText)
              ? (variables.hourly_rate !== undefined ? "hourly" : variables.flatFee !== undefined ? "fee" : "qty_only")
              : "default",
            config: { formulaVariables: variables, formulaOutputMeaning: "final_price" },
            formulaTemplateId: formulaTemplate.id,
          };
        } else if (formulaAssignment || brief.corrections?.pricingFormulaId) {
          const requestedFormulaAssignment = formulaAssignment;
          const formulaRows = await tx
            .select({
              id: pricingFormulas.id,
              name: pricingFormulas.name,
              code: pricingFormulas.code,
              pricingProfileKey: pricingFormulas.pricingProfileKey,
              expression: pricingFormulas.expression,
              config: pricingFormulas.config,
            })
            .from(pricingFormulas)
            .where(and(
              eq(pricingFormulas.organizationId, organizationId),
              eq(pricingFormulas.isActive, true),
            ));
          const normalizedTargetCode = safeKey(formulaAssignment?.code ?? "", "formula");
          const matchedFormula = formulaRows.find((row: any) => {
            if (brief.corrections?.pricingFormulaId) return row.id === brief.corrections.pricingFormulaId;
            const rowCode = safeKey(String(row.code ?? ""), "formula");
            const rowName = safeKey(String(row.name ?? ""), "formula");
            const expression = String(row.expression ?? "").replace(/\s+/g, "");
            return rowCode === normalizedTargetCode ||
              rowName.includes("sticker_adjusted_rounded") ||
              rowName.includes("sticker_rounded") ||
              expression === requestedFormulaAssignment?.expression.replace(/\s+/g, "");
          });
          if (matchedFormula?.expression) {
            formulaAssignment = {
              pricingFormulaId: matchedFormula.id,
              code: matchedFormula.code ?? formulaAssignment?.code ?? matchedFormula.id,
              name: matchedFormula.name ?? formulaAssignment?.name ?? "Library formula",
              pricingProfileKey: matchedFormula.pricingProfileKey ?? formulaAssignment?.pricingProfileKey ?? "default",
              expression: matchedFormula.expression,
              config: matchedFormula.config && typeof matchedFormula.config === "object" && !Array.isArray(matchedFormula.config)
                ? matchedFormula.config as Record<string, unknown>
                : formulaAssignment?.config ?? {},
            };
          }
        }
        const productValues = buildProductIntakeProductValues({
          organizationId, productId, brief, productTypeId, formulaAssignment,
          answers: answerRows,
          sourceText: sessionRow.sourceText,
          sourceJson: sessionRow.sourceJson,
        });
        if (productValues.primaryMaterialId) {
          const [material] = await tx.select({ id: materials.id, name: materials.name, sku: materials.sku, organizationId: materials.organizationId, isActive: materials.isActive })
            .from(materials).where(and(eq(materials.organizationId, organizationId), eq(materials.id, productValues.primaryMaterialId))).limit(1);
          productValues.primaryMaterialId = material?.isActive &&
            (brief.corrections?.primaryMaterialId === material.id || selectedMaterialAnswerId(brief, answerRows) === material.id || hasExactSourceMaterialReference(brief, material))
            ? validateCanonicalProductMaterialSelection(canonicalProductMaterialProposalFromTrustedId(productValues.primaryMaterialId), material)?.id ?? null
            : null;
        }
        const treeJson = buildProductIntakeDraftTree({
          brief,
          sessionId,
          productName,
          userId,
          templates: templateRows,
          sourceText: sessionRow.sourceText,
          sourceJson: sessionRow.sourceJson,
          answers: answerRows,
          formulaAssignment,
          now,
        });
        if (formulaTemplate) {
          const { evaluatePricingPreviewFromTree } = await import("../pricing/PricingService");
          // Exercise the formula with valid sample choices. Keep the actual draft's defaults untouched.
          const pbv2ExplicitSelections = Object.fromEntries(Object.values(treeJson.nodes).flatMap(({ input, choices }) => {
            if (!input?.required || input.defaultValue != null || !choices?.length) return [];
            return [[input.selectionKey, input.type === "multiselect" ? [choices[0].value] : choices[0].value]];
          }));
          try {
            const result = evaluatePricingPreviewFromTree({
              treeJson, widthIn: 1, heightIn: 1, quantity: 1, measurementMode: productValues.measurementMode,
              pbv2ExplicitSelections,
              formulaSourceMode: "pricingFormula", pricingFormulaOverride: formulaTemplate.formula,
              pricingProfileKey: productValues.pricingProfileKey, pricingProfileConfig: productValues.pricingProfileConfig, debug: true,
            });
            const failure = result.debug?.errors?.[0];
            if (failure) throw new Error(failure.message);
            if (!(Number(result.debug?.resultValue) > 0)) throw new Error("Set a positive selling rate for the template.");
          } catch (error) {
            throw new ProductIntakeSessionError(422, error instanceof Error ? error.message : "The native calculator rejected the template.", "INTAKE_FORMULA_TEMPLATE_INVALID");
          }
        }
        const draftQuality = treeJson.meta?.productIntake?.draftQuality;
        if (!draftQuality) {
          throw new ProductIntakeSessionError(500, "Generated PBV2 draft tree is missing draft quality metadata.", "PBV2_DRAFT_INVALID");
        }

        return { productValues, treeJson, draftQuality, productName, requiresDesign: brief.corrections?.requiresDesign, sessionRevision: toIso(sessionRow.updatedAt) };
}

export function createDbProductIntakeDraftCreator(database: any = defaultDb): ProductIntakeDraftCreator {
  return {
    async createDraftFromSession({ organizationId, sessionId, userId, userName, assistantAudit }) {
      return database.transaction(async (tx: any) => {
        const now = new Date();
        const productId = randomUUID();
        const pbv2TreeVersionId = randomUUID();
        const { productValues, treeJson, draftQuality, productName, requiresDesign } = await prepareIntakeDraft(tx, {organizationId, sessionId, userId}, productId, now);
        await tx.insert(products).values(productValues);
        if (requiresDesign !== undefined) {
          await productDesignConfigRepository.upsertForProduct(organizationId, productId, { requiresDesign }, tx);
        }
        await tx.insert(pbv2TreeVersions).values({
          id: pbv2TreeVersionId,
          organizationId,
          productId,
          status: "DRAFT",
          schemaVersion: 2,
          treeJson: treeJson as any,
          publishedAt: null,
          createdByUserId: userId,
          updatedByUserId: userId,
          createdAt: now,
          updatedAt: now,
        });

        const [updatedSessionRow] = await tx
          .update(productIntakeSessions)
          .set({
            status: "draft_created",
            createdProductId: productId,
            createdPbv2TreeVersionId: pbv2TreeVersionId,
            updatedByUserId: userId,
            updatedAt: now,
          })
          .where(and(
            eq(productIntakeSessions.id, sessionId),
            eq(productIntakeSessions.organizationId, organizationId),
            eq(productIntakeSessions.status, "ready_for_draft"),
          ))
          .returning();

        if (!updatedSessionRow) {
          throw new ProductIntakeSessionError(409, "Draft product creation was already completed or the session is no longer ready.", "INTAKE_DRAFT_ALREADY_CREATED");
        }

        await tx.insert(auditLogs).values({
          organizationId,
          userId,
          userName: userName ?? null,
          actionType: "draft_created",
          entityType: "product_intake_session",
          entityId: sessionId,
          entityName: productName,
          description: `Product Intake draft_created: inactive product ${productId} and PBV2 DRAFT tree ${pbv2TreeVersionId} created.`,
          newValues: {
            sessionId,
            productId,
            pbv2TreeVersionId,
            productIsActive: false,
            pbv2Status: "DRAFT",
            activeTreeAssigned: false,
            draftQuality,
            assistant: assistantAudit ?? null,
          },
        });

        return {
          productId,
          pbv2TreeVersionId,
          draftQuality,
          session: mapSession(updatedSessionRow),
        };
      });
    },
  };
}
