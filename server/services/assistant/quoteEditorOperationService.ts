import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { boundedStaffDocument } from '../../operations/boundedStaffDocument';
import { assistantQuoteIntakeSessions, customerContacts, customers, organizations, products, quoteListNotes, type AssistantQuoteIntakeSessionRow } from "@shared/schema";
import { dimensionsForProductPricing } from "@shared/productMeasurementMode";
import { normalizeLineItemPriceOverride } from "@shared/lineItemPriceOverrides";
import { db } from "../../db";
import { storage } from "../../storage";
import { calculateQuoteAggregateTotals } from "../../routes/helpers/quoteTotals.helpers";
import { projectQuoteEditorHeader, quoteBundleParentPersistencePatch, quoteEditorHeaderSchema, quoteEditorSaveBodySchema, saveQuoteEditor } from "../../routes/quotes.routes";
import { buildQuoteLineItemPriceOverridePersistencePatch, haveLineItemPricingDriversChanged } from "../../lib/lineItemPricingPersistence";
import { priceLineItem } from "../pricing/PricingService";
import { calculateQuoteOrderTotals, getOrganizationTaxSettings } from "../../quoteOrderPricing";
import { quotePricingSnapshotForFingerprint, quoteProductPricingInputsForFingerprint } from "./quoteProposalFingerprint";
import { compareCustomerQuoteLinePrice, presentQuoteOptionSelections, quotePriceComparisonReviewText, type QuotePriceComparison } from "@shared/quoteProposalPresentation";
import type { QuoteDraftUpdatePreview, QuoteDraftUpdateCommandResult } from "./execution/quoteDraftUpdateCommand";
import { quoteDraftUpdatePreviewSchema } from "./execution/quoteDraftUpdateCommand";
import { materializeLineItemDesignSnapshot } from "../designLineItemSnapshot";
import { productDesignConfigRepository } from "../../storage/productDesignConfig.repo";
import { resolveLineItemProofApprovalRequirement, resolveProofApprovalLockEnabledFromOrgPreferences, resolveProofingPolicyFromOrgPreferences } from "@shared/proofApprovalLock";

const id = z.string().min(1).max(128);
const manualPrice = { manualTotalCents: z.number().int().min(0).max(100_000_000).optional(), manualPriceReason: z.string().trim().min(1).max(500).optional() };
const selections = boundedStaffDocument(z.record(z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])));
const lineFields = z.object({
  productId: id.optional(), width: z.number().positive().max(10_000).optional(), height: z.number().positive().max(10_000).optional(),
  quantity: z.number().int().min(1).max(100_000).optional(), optionSelections: selections.optional(),
  description: z.string().max(2_000).nullable().optional(), productionNotes: z.string().max(2_000).nullable().optional(),
  status: z.enum(["active", "canceled"]).optional(), requiresDesign: z.boolean().optional(),
  requiresPrepress: z.boolean().nullable().optional(), requiresProofApproval: z.boolean().nullable().optional(),
  displayOrder: z.number().int().optional(), ...manualPrice, clearManualPrice: z.boolean().optional(),
}).strict().refine((line) => line.manualTotalCents === undefined || Boolean(line.manualPriceReason), "A manual price requires a reason.").refine((line) => !line.clearManualPrice || line.manualTotalCents === undefined, "Cannot clear and set a manual price together.");
const createLine = z.object({
  productId: id, width: z.number().positive().max(10_000), height: z.number().positive().max(10_000),
  quantity: z.number().int().min(1).max(100_000), optionSelections: selections.optional(),
  description: z.string().max(2_000).nullable().optional(), productionNotes: z.string().max(2_000).nullable().optional(),
  requiresDesign: z.boolean().optional(), requiresPrepress: z.boolean().nullable().optional(), requiresProofApproval: z.boolean().nullable().optional(),
  displayOrder: z.number().int().optional(), ...manualPrice,
}).strict().refine((line) => line.manualTotalCents === undefined || Boolean(line.manualPriceReason), "A manual price requires a reason.");
export const quoteEditorRequestSchema = z.object({
  quoteId: id,
  header: z.object({
    customerId: id.nullable().optional(), contactId: id.nullable().optional(), label: z.string().max(255).nullable().optional(),
    requestedDueDate: z.string().datetime({ offset: true }).nullable().optional(),
    customerNotes: z.string().max(4_000).nullable().optional(), shippingInstructions: z.string().max(2_000).nullable().optional(),
    shippingMethod: z.enum(["pickup", "ship", "deliver"]).optional(), shippingCents: z.number().int().min(0).max(100_000_000).nullable().optional(),
    discountAmount: z.number().min(0).max(1_000_000).optional(), taxRate: z.number().min(0).max(1).optional(),
    visibleInCustomerPortal: z.boolean().optional(), tags: z.array(z.string().max(100)).max(30).optional(),
    shipToCompany: z.string().nullable().optional(), shipToName: z.string().nullable().optional(), shipToEmail: z.string().nullable().optional(),
    shipToPhone: z.string().nullable().optional(), shipToAddress1: z.string().nullable().optional(), shipToAddress2: z.string().nullable().optional(),
    shipToCity: z.string().nullable().optional(), shipToState: z.string().nullable().optional(), shipToPostalCode: z.string().nullable().optional(), shipToCountry: z.string().nullable().optional(),
  }).strict().default({}),
  lines: z.object({
    update: z.array(z.object({ id, changes: lineFields }).strict()).max(100).default([]),
    create: z.array(createLine).max(100).default([]), delete: z.array(id).max(100).default([]),
  }).strict().default({ update: [], create: [], delete: [] }),
}).strict().refine((request) => Object.keys(request.header).length > 0 || request.lines.update.length + request.lines.create.length + request.lines.delete.length > 0, "At least one Quote change is required.");
export type QuoteEditorRequest = z.infer<typeof quoteEditorRequestSchema>;
type EditorIntake = { kind: "editor_save"; request: QuoteEditorRequest; expectedRevision: number };
// JSONB does not preserve object-key insertion order. Preserve array order and
// values, but compare/fingerprint objects independently of serialization order.
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value ?? null, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item)).digest("hex");
const cents = (value: unknown) => Math.round(Number(value ?? 0) * 100);
const asDate = (value: unknown) => value ? new Date(String(value)).toISOString().slice(0, 10) : null;

export class QuoteEditorOperationError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

const designSnapshotFields = ["requiresDesignSnapshot", "designBriefRequiredSnapshot", "estimatedDesignMinutesSnapshot", "includedDesignMinutesSnapshot", "designPricingModeSnapshot", "flatFeeAmountSnapshot", "hourlyRateSnapshot", "overageRateSnapshot", "internalLaborRateSnapshot", "needsDesignOverride"] as const;

/** Complete editable/operational state; no generated IDs, timestamps or revision. */
export function quoteEditorReviewedLine(line: any) {
  return {
    productId: line.productId, product: line.productName ?? null, variantId: line.variantId ?? null, variantName: line.variantName ?? null,
    productType: line.productType ?? "wide_roll", quantity: Number(line.quantity), width: Number(line.width), height: Number(line.height),
    options: (line.optionSelectionsJson as any)?.selected ?? {},
    optionLabels: presentQuoteOptionSelections((line.optionSelectionsJson as any)?.selected ?? {}, line.pbv2SnapshotJson).map((option) => `${option.label}: ${option.choice}`).sort(),
    description: line.description ?? null, productionNotes: line.productionNotes ?? null, status: line.status ?? "active",
    requiresDesign: line.requiresDesign ?? false, requiresPrepress: line.requiresPrepress ?? null, requiresProofApproval: line.requiresProofApproval ?? null,
    designSnapshot: Object.fromEntries(designSnapshotFields.map((field) => [field, line[field] ?? null])),
    displayOrder: line.displayOrder ?? 0, parentLineItemId: line.parentLineItemId ?? null, lineItemRole: line.lineItemRole ?? "standalone",
    parentPriceMode: line.parentPriceMode ?? null, childCalculatedTotalCents: line.childCalculatedTotalCents ?? null,
    priceOverride: normalizeLineItemPriceOverride(line.specsJson?.priceOverride ?? line.priceOverride, line.overridePriceCents).override,
    manualPriceReason: line.overrideReason ?? null, pricingVersion: line.pbv2TreeVersionId ?? null, totalCents: cents(line.linePrice), isTaxable: line.isTaxableSnapshot ?? null,
  };
}

/** Keep every character visible within the existing review contract. Oversized
 * reviews are rejected as a whole, never silently sliced into apparent parity. */
export function completeQuoteEditorChanges(changes: QuoteDraftUpdatePreview["changes"]): QuoteDraftUpdatePreview["changes"] {
  return changes.flatMap((change) => {
    const count = Math.max(1, ...[change.before, change.after].map((value) => typeof value === "string" ? Math.ceil(value.length / 2000) : 1));
    return Array.from({ length: count }, (_, index) => ({
      field: count === 1 ? change.field : `${change.field} (part ${index + 1}/${count})`,
      before: typeof change.before === "string" ? change.before.slice(index * 2000, (index + 1) * 2000) : index === 0 ? change.before : null,
      after: typeof change.after === "string" ? change.after.slice(index * 2000, (index + 1) * 2000) : index === 0 ? change.after : null,
    }));
  });
}

const reviewHeaderValue = (field: string, value: unknown) => value == null ? null : field === "requestedDueDate" ? asDate(value) : ["taxRate", "discountAmount", "shippingCents"].includes(field) ? Number(value) : value;
type ReviewedSave = { header: Record<string, unknown>; lines: any[]; totals: ReturnType<typeof calculateQuoteAggregateTotals> };
export function assertQuoteEditorReviewMatches(expected: ReviewedSave, actual: any, created: Array<{ clientKey: string; id: string }>) {
  const matchesHeader = Object.entries(expected.header).every(([field, value]) => hash(reviewHeaderValue(field, actual[field])) === hash(reviewHeaderValue(field, value)));
  const actualLines = new Map<string, any>((actual.lineItems ?? []).map((line: any) => [line.id, line]));
  const createdIds = new Map(created.map((line) => [line.clientKey, line.id]));
  const matchesLines = actualLines.size === expected.lines.length && expected.lines.every((line) => {
    const saved = actualLines.get(createdIds.get(line.id) ?? line.id);
    return saved && hash(quoteEditorReviewedLine(saved)) === hash(quoteEditorReviewedLine(line)) &&
      hash(quotePricingSnapshotForFingerprint(saved.pbv2SnapshotJson) ?? null) === hash(quotePricingSnapshotForFingerprint(line.pbv2SnapshotJson) ?? null) &&
      (saved.pbv2TreeVersionId ?? null) === (line.pbv2TreeVersionId ?? null);
  });
  const matchesTotals = Object.entries(expected.totals).every(([field, value]) => cents(actual[field]) === cents(value));
  if (!matchesHeader || !matchesLines || !matchesTotals) throw new QuoteEditorOperationError("QUOTE_READBACK_MISMATCH", "The native Quote save differs from the reviewed header, lines, workflow or totals. No changes were saved; prepare a new review.");
}

export function changedLineData(line: any, changes: z.infer<typeof lineFields>) {
  const productId = changes.productId ?? line.productId;
  const productChanged = productId !== line.productId;
  const optionSelectionsJson = changes.optionSelections === undefined ? productChanged ? { selected: {} } : line.optionSelectionsJson : { selected: changes.optionSelections };
  const existingOverride = line.priceOverride ?? line.specsJson?.priceOverride;
  const manual = changes.clearManualPrice ? null : changes.manualTotalCents !== undefined
    ? { mode: "override_total_after_margin", valueCents: changes.manualTotalCents } : existingOverride ?? null;
  return {
    productId, productName: changes.productId && changes.productId !== line.productId ? undefined : line.productName,
    variantId: productChanged ? null : line.variantId ?? null, variantName: productChanged ? null : line.variantName ?? null, productType: line.productType ?? "wide_roll",
    width: changes.width ?? Number(line.width), height: changes.height ?? Number(line.height), quantity: changes.quantity ?? line.quantity,
    specsJson: line.specsJson ?? {}, optionSelectionsJson, description: changes.description === undefined ? line.description ?? null : changes.description,
    productionNotes: changes.productionNotes === undefined ? line.productionNotes ?? null : changes.productionNotes,
    status: changes.status ?? line.status ?? "active", requiresDesign: changes.requiresDesign ?? line.requiresDesign ?? false,
    requiresPrepress: changes.requiresPrepress === undefined ? line.requiresPrepress ?? null : changes.requiresPrepress,
    requiresProofApproval: changes.requiresProofApproval === undefined ? line.requiresProofApproval ?? null : changes.requiresProofApproval,
    displayOrder: changes.displayOrder ?? line.displayOrder ?? 0, priceOverride: manual,
    ...(manual ? { overrideReason: changes.manualPriceReason ?? line.overrideReason ?? null } : { overridePriceCents: null, overrideReason: null }),
  };
}

export class QuoteEditorOperationService {
  private async session(organizationId: string, sessionId: string) {
    const [row] = await db.select().from(assistantQuoteIntakeSessions).where(and(eq(assistantQuoteIntakeSessions.id, sessionId), eq(assistantQuoteIntakeSessions.organizationId, organizationId))).limit(1);
    if (!row) throw new QuoteEditorOperationError("QUOTE_PROPOSAL_NOT_FOUND", "Quote proposal not found.");
    return row;
  }

  async priceStructuredEdit(organizationId: string, request: QuoteEditorRequest) {
    const quote = await storage.getQuoteById(organizationId, request.quoteId);
    if (!quote || quote.status !== 'draft') throw new QuoteEditorOperationError('QUOTE_NOT_EDITABLE', 'An editable draft Quote is required.');
    return this.build(organizationId, { id: quote.id, quoteId: quote.id, intakeJson: { kind: 'editor_save', request, expectedRevision: quote.revision } });
  }

  private async build(organizationId: string, session: Pick<AssistantQuoteIntakeSessionRow, 'id' | 'quoteId' | 'intakeJson'>) {
    const intake = session.intakeJson as EditorIntake;
    if (intake.kind !== "editor_save" || session.quoteId !== intake.request.quoteId) throw new QuoteEditorOperationError("QUOTE_PROPOSAL_INVALID", "This is not a Quote editor proposal.");
    const request = quoteEditorRequestSchema.parse(intake.request);
    const quote = await storage.getQuoteById(organizationId, request.quoteId);
    if (!quote || quote.status !== "draft") throw new QuoteEditorOperationError("QUOTE_NOT_EDITABLE", "An editable draft Quote in this organization is required.");
    if (quote.revision !== intake.expectedRevision) throw new QuoteEditorOperationError("QUOTE_STALE", "The Quote changed after review. Prepare an updated review.");
    const current = quote.lineItems as any[];
    const byId = new Map(current.map((line) => [line.id, line]));
    const touched = [...request.lines.delete, ...request.lines.update.map((line) => line.id)];
    if (new Set(touched).size !== touched.length || touched.some((lineId) => !byId.has(lineId))) throw new QuoteEditorOperationError("QUOTE_LINE_STALE", "A requested Quote line is missing or touched twice.");
    if (current.length - request.lines.delete.length + request.lines.create.length < 1) throw new QuoteEditorOperationError("QUOTE_LINE_REQUIRED", "At least one line is required.");
    const customerId = request.header.customerId === undefined ? quote.customerId : request.header.customerId;
    const contactId = request.header.contactId === undefined ? quote.contactId : request.header.contactId;
    let targetCustomer: typeof customers.$inferSelect | undefined;
    let targetContact: { id: string; firstName: string | null; lastName: string | null } | undefined;
    if (customerId) {
      const [customer] = await db.select().from(customers).where(and(eq(customers.id, customerId), eq(customers.organizationId, organizationId))).limit(1);
      if (!customer) throw new QuoteEditorOperationError("CUSTOMER_NOT_FOUND", "The selected customer is not in this organization.");
      targetCustomer = customer;
      if (contactId) {
        const [contact] = await db.select({ id: customerContacts.id, firstName: customerContacts.firstName, lastName: customerContacts.lastName }).from(customerContacts).where(and(eq(customerContacts.id, contactId), eq(customerContacts.customerId, customerId), eq(customerContacts.organizationId, organizationId))).limit(1);
        if (!contact) throw new QuoteEditorOperationError("CONTACT_NOT_FOUND", "The selected contact does not belong to the customer.");
        targetContact = contact;
      }
    } else if (contactId) throw new QuoteEditorOperationError("CONTACT_REQUIRES_CUSTOMER", "Select the contact's customer first.");
    const [org] = await db.select().from(organizations).where(eq(organizations.id, organizationId)).limit(1);
    if (!org) throw new QuoteEditorOperationError("ORGANIZATION_NOT_FOUND", "Organization not found.");
    const priceSnapshots: unknown[] = [];
    const nextLines = current.filter((line) => !request.lines.delete.includes(line.id)).map((line) => ({ ...line }));
    const updates: Array<{ id: string; data: any }> = [];
    const creates: Array<{ clientKey: string; data: any }> = [];
    const lineChanges: QuoteDraftUpdatePreview["changes"] = [];
    const priceComparisons: QuotePriceComparison[] = [];
    const priceReviewWarnings: string[] = [];
    for (const change of request.lines.update) {
      const previous = byId.get(change.id)!;
      const data = changedLineData(previous, change.changes);
      const [product] = await db.select().from(products).where(and(eq(products.id, data.productId), eq(products.organizationId, organizationId))).limit(1);
      if (!product) throw new QuoteEditorOperationError("PRODUCT_NOT_FOUND", "A selected Product is unavailable.");
      if (change.changes.productId && change.changes.productId !== previous.productId) { data.productName = product.name; data.productType = product.productTypeId ?? "wide_roll"; }
      const pricingChanged = haveLineItemPricingDriversChanged({ existingLineItem: previous, incomingUpdate: data, pbv2ExplicitSelections: (data.optionSelectionsJson as any)?.selected });
      let baseCents = cents(previous.linePrice);
      let snapshot: unknown = null;
      let pricedSnapshot: unknown = previous.pbv2SnapshotJson;
      let pricedTreeVersionId = previous.pbv2TreeVersionId;
      let systemTotalCents: number | null = null;
      const size = dimensionsForProductPricing(product, data.width, data.height);
      const pricingInput = { organizationId, productId: product.id, quantity: data.quantity, widthIn: size.widthIn, heightIn: size.heightIn, pbv2ExplicitSelections: (data.optionSelectionsJson as any)?.selected ?? {} };
      if (pricingChanged) {
        let priced: Awaited<ReturnType<typeof priceLineItem>>;
        try {
          priced = await priceLineItem(pricingInput);
          if (!Number.isSafeInteger(priced.lineTotalCents) || priced.lineTotalCents < 0) throw new QuoteEditorOperationError("SYSTEM_PRICE_UNAVAILABLE", "The system price was not a valid line total.");
          systemTotalCents = priced.lineTotalCents;
        } catch (error) {
          if (change.changes.manualTotalCents === undefined) throw error;
          priced = await priceLineItem({ ...pricingInput, overridePriceCents: change.changes.manualTotalCents });
          if (priced.lineTotalCents !== change.changes.manualTotalCents) throw new QuoteEditorOperationError("MANUAL_PRICE_INVALID", "The canonical pricing service did not preserve the reviewed manual line total.");
        }
        baseCents = priced.lineTotalCents;
        pricedSnapshot = priced.pbv2SnapshotJson;
        pricedTreeVersionId = priced.pbv2TreeVersionId;
        snapshot = quotePricingSnapshotForFingerprint(priced.pbv2SnapshotJson);
      }
      if (change.changes.manualTotalCents !== undefined && !pricingChanged) {
        try {
          const compared = await priceLineItem(pricingInput);
          systemTotalCents = Number.isSafeInteger(compared.lineTotalCents) && compared.lineTotalCents >= 0 ? compared.lineTotalCents : null;
        } catch { systemTotalCents = null; }
      }
      const override = buildQuoteLineItemPriceOverridePersistencePatch({ existingLineItem: { ...previous, ...data, linePrice: baseCents / 100, pbv2SnapshotJson: pricedSnapshot }, incomingUpdate: data, baseCalculatedTotalCents: pricingChanged ? baseCents : null });
      const nextCents = cents(override.linePrice);
      priceSnapshots.push({ id: previous.id, product: quoteProductPricingInputsForFingerprint(product), snapshot, manualComparisonCents: change.changes.manualTotalCents === undefined ? undefined : systemTotalCents });
      if (change.changes.manualTotalCents !== undefined) {
        const comparison = compareCustomerQuoteLinePrice(change.changes.manualTotalCents, systemTotalCents, change.changes.manualPriceReason);
        priceComparisons.push(comparison);
        priceReviewWarnings.push(`${product.name}: ${quotePriceComparisonReviewText(comparison, data.quantity)}`);
      }
      updates.push({ id: change.id, data });
      const next = nextLines.find((line) => line.id === change.id)!;
      Object.assign(next, data, { specsJson: override.specsJson, pbv2SnapshotJson: pricedSnapshot, pbv2TreeVersionId: pricedTreeVersionId, linePrice: nextCents / 100, effectiveTotalCents: nextCents,
        hasPriceOverride: override.pricing.hasPriceOverride, overridePriceCents: override.overridePriceCents, isTaxableSnapshot: pricingChanged ? product.isTaxable ?? true : previous.isTaxableSnapshot });
      lineChanges.push({ field: `Line ${change.id}`, before: JSON.stringify(quoteEditorReviewedLine(previous)), after: JSON.stringify(quoteEditorReviewedLine(next)) });
    }
    for (let index = 0; index < request.lines.create.length; index++) {
      const line = request.lines.create[index];
      const [product] = await db.select().from(products).where(and(eq(products.id, line.productId), eq(products.organizationId, organizationId), eq(products.isActive, true))).limit(1);
      if (!product) throw new QuoteEditorOperationError("PRODUCT_NOT_FOUND", `New line ${index + 1} needs an active Product in this organization.`);
      const size = dimensionsForProductPricing(product, line.width, line.height);
      const pricingInput = { organizationId, productId: product.id, quantity: line.quantity, widthIn: size.widthIn, heightIn: size.heightIn, pbv2ExplicitSelections: line.optionSelections ?? {} };
      let priced: Awaited<ReturnType<typeof priceLineItem>>;
      let systemTotalCents: number | null = null;
      try {
        priced = await priceLineItem(pricingInput);
        if (!Number.isSafeInteger(priced.lineTotalCents) || priced.lineTotalCents < 0) throw new QuoteEditorOperationError("SYSTEM_PRICE_UNAVAILABLE", "The system price was not a valid line total.");
        systemTotalCents = priced.lineTotalCents;
      } catch (error) {
        if (line.manualTotalCents === undefined) throw error;
        priced = await priceLineItem({ ...pricingInput, overridePriceCents: line.manualTotalCents });
        if (priced.lineTotalCents !== line.manualTotalCents) throw new QuoteEditorOperationError("MANUAL_PRICE_INVALID", "The canonical pricing service did not preserve the reviewed manual line total.");
      }
      const nextCents = line.manualTotalCents ?? priced.lineTotalCents;
      priceSnapshots.push({ clientKey: `new-${index + 1}`, product: quoteProductPricingInputsForFingerprint(product), snapshot: quotePricingSnapshotForFingerprint(priced.pbv2SnapshotJson), manualComparisonCents: line.manualTotalCents === undefined ? undefined : systemTotalCents });
      if (line.manualTotalCents !== undefined) {
        const comparison = compareCustomerQuoteLinePrice(line.manualTotalCents, systemTotalCents, line.manualPriceReason);
        priceComparisons.push(comparison);
        priceReviewWarnings.push(`${product.name}: ${quotePriceComparisonReviewText(comparison, line.quantity)}`);
      }
      creates.push({ clientKey: `new-${index + 1}`, data: { productId: line.productId, productName: product.name, productType: product.productTypeId ?? "wide_roll", width: line.width, height: line.height, quantity: line.quantity, optionSelectionsJson: { selected: line.optionSelections ?? {} }, description: line.description ?? null, productionNotes: line.productionNotes ?? null, requiresDesign: line.requiresDesign, requiresPrepress: line.requiresPrepress, requiresProofApproval: line.requiresProofApproval, displayOrder: line.displayOrder ?? current.length + index, ...(line.manualTotalCents === undefined ? {} : { priceOverride: { mode: "override_total_after_margin", valueCents: line.manualTotalCents }, overrideReason: line.manualPriceReason }) } });
      const design = materializeLineItemDesignSnapshot({ config: await productDesignConfigRepository.getByProductId(organizationId, product.id), requestedEffectiveRequiresDesign: line.requiresDesign ?? false });
      const proof = resolveLineItemProofApprovalRequirement({ productRequiresProofApproval: Boolean(product.requiresProofApproval), requestedRequiresProofApproval: line.requiresProofApproval ?? undefined, proofApprovalLockEnabled: resolveProofApprovalLockEnabledFromOrgPreferences((org.settings as any)?.preferences), proofingPolicy: resolveProofingPolicyFromOrgPreferences((org.settings as any)?.preferences), customerRequiresProofApproval: targetCustomer?.alwaysRequireProof === true });
      nextLines.push({ ...creates[creates.length - 1].data, ...design, requiresDesign: design.effectiveRequiresDesign, requiresProofApproval: proof.requiresProofApproval,
        id: `new-${index + 1}`, pbv2SnapshotJson: priced.pbv2SnapshotJson, pbv2TreeVersionId: priced.pbv2TreeVersionId, linePrice: nextCents / 100, effectiveTotalCents: nextCents,
        hasPriceOverride: line.manualTotalCents !== undefined, overridePriceCents: line.manualTotalCents ?? null,
        status: "active", isTaxableSnapshot: product.isTaxable ?? true });
      lineChanges.push({ field: `New line ${index + 1}`, before: null, after: JSON.stringify(quoteEditorReviewedLine(nextLines[nextLines.length - 1])) });
    }
    for (const lineId of request.lines.delete) { const old = byId.get(lineId)!; lineChanges.push({ field: `Removed line ${lineId}`, before: JSON.stringify(quoteEditorReviewedLine(old)), after: null }); }
    const affectedParents = new Set(touched.map((lineId) => byId.get(lineId)?.parentLineItemId).filter(Boolean));
    for (const parentId of Array.from(affectedParents)) {
      const parent = nextLines.find((line) => line.id === parentId && line.lineItemRole === "parent");
      if (!parent) continue;
      const before = quoteEditorReviewedLine(parent);
      Object.assign(parent, quoteBundleParentPersistencePatch(parent, nextLines.filter((line) => line.parentLineItemId === parentId)));
      // Do not retain the enriched pre-edit amount over the native stored projection.
      delete parent.effectiveTotalCents;
      delete parent.effectiveUnitPriceCents;
      lineChanges.push({ field: `Bundle ${parentId}`, before: JSON.stringify(before), after: JSON.stringify(quoteEditorReviewedLine(parent)) });
    }
    const header: Record<string, unknown> = { ...request.header };
    if (customerId !== quote.customerId && customerId && request.header.taxRate === undefined) {
      const [customer] = await db.select().from(customers).where(and(eq(customers.id, customerId), eq(customers.organizationId, organizationId))).limit(1);
      const tax = await calculateQuoteOrderTotals(nextLines.map((line) => ({ productId: line.productId, linePrice: Number(line.linePrice), isTaxable: line.isTaxableSnapshot !== false })), getOrganizationTaxSettings(org), customer, null, { country: String(header.shipToCountry ?? quote.shipToCountry ?? "US"), state: String(header.shipToState ?? quote.shipToState ?? "") });
      header.taxRate = tax.taxRate;
    }
    const totals = calculateQuoteAggregateTotals({ lineItems: nextLines, discountAmount: header.discountAmount !== undefined ? header.discountAmount : quote.discountAmount, taxRate: header.taxRate !== undefined ? header.taxRate : quote.taxRate, shippingCents: header.shippingCents !== undefined ? header.shippingCents : quote.shippingCents });
    const display = (value: unknown): string | number | boolean | null => value == null ? null : value instanceof Date ? asDate(value) : typeof value === "object" ? JSON.stringify(value) : typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? value : String(value);
    const [listNote] = request.header.tags !== undefined ? await db.select({ listLabel: quoteListNotes.listLabel }).from(quoteListNotes).where(and(eq(quoteListNotes.organizationId, organizationId), eq(quoteListNotes.quoteId, quote.id))).limit(1) : [];
    const [priorContact] = request.header.contactId !== undefined && quote.contactId ? await db.select({ firstName: customerContacts.firstName, lastName: customerContacts.lastName }).from(customerContacts).where(and(eq(customerContacts.organizationId, organizationId), eq(customerContacts.id, quote.contactId))).limit(1) : [];
    const headerBefore = (field: string) => field === "tags" ? listNote?.listLabel ?? null : (quote as any)[field];
    const headerAfter = (field: string, value: unknown) => field === "customerId" ? targetCustomer?.companyName ?? null : field === "contactId" ? targetContact ? `${targetContact.firstName ?? ""} ${targetContact.lastName ?? ""}`.trim() : null : field === "requestedDueDate" ? asDate(value) : field === "tags" && Array.isArray(value) ? value.map((tag) => String(tag).trim()).filter(Boolean).join(", ") || null : value;
    const headerBeforeLabel = (field: string) => field === "customerId" ? quote.customerName ?? null : field === "contactId" ? priorContact ? `${priorContact.firstName ?? ""} ${priorContact.lastName ?? ""}`.trim() : quote.contactId ?? null : field === "requestedDueDate" ? asDate(headerBefore(field)) : headerBefore(field);
    const payload = quoteEditorSaveBodySchema.parse({ expectedRevision: quote.revision, header, lines: { update: updates, create: creates, delete: request.lines.delete } });
    const projectedHeader = await projectQuoteEditorHeader(organizationId, quote, payload.header);
    const changes = completeQuoteEditorChanges([...Object.entries({ ...projectedHeader, ...(request.header.tags === undefined ? {} : { tags: request.header.tags }) }).map(([field, after]) => ({ field, before: display(headerBeforeLabel(field)), after: display(headerAfter(field, after)) })), ...lineChanges]);
    if (changes.length > 200) throw new QuoteEditorOperationError("QUOTE_REVIEW_TOO_LARGE", "These changes exceed the complete review limit. Prepare smaller edits; no fields were truncated.");
    const reviewedHeader = Object.fromEntries(Array.from(new Set([...Object.keys(quoteEditorHeaderSchema.shape).filter((field) => field !== "tags" && field !== "customerName"), ...Object.keys(projectedHeader), "status", "convertedToOrderId"])).map((field) => [field, projectedHeader[field] === undefined ? (quote as any)[field] : projectedHeader[field]]));
    const reviewedSave: ReviewedSave = { header: reviewedHeader, lines: nextLines, totals };
    const expectedQuoteFingerprint = hash({ id: quote.id, revision: quote.revision, header: Object.fromEntries(Object.keys(reviewedHeader).map((field) => [field, (quote as any)[field]])), lines: current.map((line) => ({ id: line.id, ...quoteEditorReviewedLine(line) })) });
    const proposalFingerprint = hash({ sessionId: session.id, request, expectedQuoteFingerprint, priceSnapshots, totals, changes, reviewedHeader });
    if (priceComparisons.some((comparison) => comparison.status === "different")) {
      const difference = priceComparisons.reduce((sum, comparison) => sum + (comparison.differenceCents ?? 0), 0);
      priceReviewWarnings.push(`Total manual/customer pricing difference for comparable lines: $${(Math.abs(difference) / 100).toFixed(2)} ${difference > 0 ? "above" : difference < 0 ? "below" : "net difference from"} system pricing${priceComparisons.some((comparison) => comparison.status === "unavailable") ? "; other comparisons unavailable" : ""}.`);
    }
    const preview: QuoteDraftUpdatePreview = { quote: { id: quote.id, displayNumber: quote.displayNumber ?? String(quote.quoteNumber), status: "draft", sourceLink: `/quotes/${quote.id}` }, quoteIntakeSessionId: session.id, proposalFingerprint, expectedQuoteFingerprint, expectedRevision: quote.revision, changes, subtotalCentsBefore: cents(quote.subtotal), subtotalCentsAfter: cents(totals.subtotal), taxCentsBefore: cents(quote.taxAmount), taxCentsAfter: cents(totals.taxAmount), totalCentsBefore: cents(quote.totalPrice), totalCentsAfter: cents(totals.totalPrice), validationErrors: [], warnings: priceReviewWarnings, affectedQuoteCount: 1, downstreamActionsExcluded: ["order_creation", "production_job_creation", "inventory_reservation", "invoice_creation", "email_sending", "quote_acceptance_or_conversion"] };
    return { preview: quoteDraftUpdatePreviewSchema.parse(preview), payload, reviewedSave };
  }

  async prepare(input: { organizationId: string; userId: string; conversationId: string; request: QuoteEditorRequest }) {
    const request = quoteEditorRequestSchema.parse(input.request);
    const quote = await storage.getQuoteById(input.organizationId, request.quoteId);
    if (!quote || quote.status !== "draft") throw new QuoteEditorOperationError("QUOTE_NOT_EDITABLE", "Resolve an editable draft Quote in this organization before preparing changes.");
    const [session] = await db.insert(assistantQuoteIntakeSessions).values({ organizationId: input.organizationId, userId: input.userId, conversationId: input.conversationId, quoteId: quote.id, createdByUserId: input.userId, intakeJson: { kind: "editor_save", request, expectedRevision: quote.revision } }).returning();
    if (!session) throw new QuoteEditorOperationError("QUOTE_PROPOSAL_FAILED", "Could not save the proposal.");
    try {
      const built = await this.build(input.organizationId, session);
      await db.transaction(async (tx) => {
        await tx.update(assistantQuoteIntakeSessions).set({ status: "abandoned", updatedAt: new Date() }).where(and(eq(assistantQuoteIntakeSessions.organizationId, input.organizationId), eq(assistantQuoteIntakeSessions.userId, input.userId), eq(assistantQuoteIntakeSessions.conversationId, input.conversationId), eq(assistantQuoteIntakeSessions.quoteId, quote.id), eq(assistantQuoteIntakeSessions.status, "preview_ready")));
        await tx.update(assistantQuoteIntakeSessions).set({ status: "preview_ready", proposalFingerprint: built.preview.proposalFingerprint, updatedAt: new Date() }).where(eq(assistantQuoteIntakeSessions.id, session.id));
      });
      return built.preview;
    } catch (error) { await db.update(assistantQuoteIntakeSessions).set({ status: "abandoned" }).where(eq(assistantQuoteIntakeSessions.id, session.id)); throw error; }
  }

  async revalidate(input: { organizationId: string; quoteId: string; quoteIntakeSessionId: string; expectedProposalFingerprint: string; expectedQuoteFingerprint: string }) {
    try {
      const session = await this.session(input.organizationId, input.quoteIntakeSessionId);
      if (session.quoteId !== input.quoteId || session.proposalFingerprint !== input.expectedProposalFingerprint) return { valid: false as const, code: "QUOTE_PROPOSAL_NOT_READY", summary: "The Quote proposal was superseded or mismatched." };
      if (session.status === "created") {
        return { valid: false as const, code: "QUOTE_PROPOSAL_ALREADY_APPLIED", summary: "This reviewed edit was already applied. No new save was requested." };
      }
      if (session.status !== "preview_ready") return { valid: false as const, code: "QUOTE_PROPOSAL_NOT_READY", summary: "The Quote proposal was superseded." };
      const built = await this.build(input.organizationId, session);
      if (built.preview.proposalFingerprint !== input.expectedProposalFingerprint || built.preview.expectedQuoteFingerprint !== input.expectedQuoteFingerprint || session.proposalFingerprint !== input.expectedProposalFingerprint) return { valid: false as const, code: "QUOTE_PROPOSAL_STALE", summary: "The Quote or pricing changed. Review an updated proposal." };
      return { valid: true as const, proposal: built.preview };
    } catch (error) { return { valid: false as const, code: error instanceof QuoteEditorOperationError ? error.code : "QUOTE_PREVIEW_FAILED", summary: error instanceof QuoteEditorOperationError ? error.message : "Could not verify the Quote review." }; }
  }

  async execute(input: { organizationId: string; actorUserId: string; quoteId: string; quoteIntakeSessionId: string; proposalFingerprint: string; expectedQuoteFingerprint: string }): Promise<QuoteDraftUpdateCommandResult> {
    const session = await this.session(input.organizationId, input.quoteIntakeSessionId);
    if (session.userId !== input.actorUserId || session.quoteId !== input.quoteId || session.proposalFingerprint !== input.proposalFingerprint) throw new QuoteEditorOperationError("QUOTE_PROPOSAL_FORBIDDEN", "This proposal is not available to this user.");
    const checked = await this.revalidate({ organizationId: input.organizationId, quoteId: input.quoteId, quoteIntakeSessionId: input.quoteIntakeSessionId, expectedProposalFingerprint: input.proposalFingerprint, expectedQuoteFingerprint: input.expectedQuoteFingerprint });
    if (!checked.valid) throw new QuoteEditorOperationError(checked.code, checked.summary);
    const built = await this.build(input.organizationId, session);
    if (built.preview.proposalFingerprint !== input.proposalFingerprint || built.preview.expectedQuoteFingerprint !== input.expectedQuoteFingerprint) throw new QuoteEditorOperationError("QUOTE_PROPOSAL_STALE", "The review changed before save. Prepare a new review.");
    const { quote: actual } = await saveQuoteEditor({ organizationId: input.organizationId, actorUserId: input.actorUserId, quoteId: input.quoteId, body: built.payload, onSaved: async (tx, result) => {
      // This callback runs before the native commercial transaction commits or
      // records its audit. Policy corrections and pricing drift must roll back.
      assertQuoteEditorReviewMatches(built.reviewedSave, result.quote, result.created);
      if (built.payload.header.tags !== undefined) {
        const [note] = await tx.select({ listLabel: quoteListNotes.listLabel }).from(quoteListNotes).where(and(eq(quoteListNotes.organizationId, input.organizationId), eq(quoteListNotes.quoteId, input.quoteId))).limit(1);
        const expectedTags = built.payload.header.tags.map((tag) => tag.trim()).filter(Boolean).join(", ") || null;
        if ((note?.listLabel ?? null) !== expectedTags) throw new QuoteEditorOperationError("QUOTE_READBACK_MISMATCH", "The native Quote tags differ from the review. No changes were saved.");
      }
      const [locked] = await tx.select().from(assistantQuoteIntakeSessions).where(eq(assistantQuoteIntakeSessions.id, session.id)).for("update").limit(1);
      if (!locked || locked.status !== "preview_ready" || locked.proposalFingerprint !== input.proposalFingerprint) throw new QuoteEditorOperationError("QUOTE_PROPOSAL_STALE", "The Quote proposal was used or superseded.");
      await tx.update(assistantQuoteIntakeSessions).set({ status: "created", updatedAt: new Date() }).where(eq(assistantQuoteIntakeSessions.id, session.id));
    } });
    return { quote: { id: actual.id, displayNumber: actual.displayNumber ?? String(actual.quoteNumber), status: "draft", totalCents: cents(actual.totalPrice), sourceLink: `/quotes/${actual.id}` } };
  }

}

export const quoteEditorOperationService = new QuoteEditorOperationService();
