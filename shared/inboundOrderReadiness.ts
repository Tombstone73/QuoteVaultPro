import { buildArtworkAllocationStatus } from "./artworkAllocation";
import type { InboundOrderArtworkLink, InboundOrderReviewDraftPayload, InboundOrderReviewDraftDto, InboundOrderProductOptionsResponse } from "./inboundOrdersApi";
import { inboundAttachmentRoleToClassification } from "./inboundAttachmentClassification";
import { resolveProductionSides } from "./productionHydration";
import { hasUsableInboundLinePrice } from "./inboundOrderPricing";
import { getMissingInboundPbv2RequiredOptions } from "./inboundOrderPbv2Options";
import { normalizeOrderJobLabel } from "./orderJobLabel";
import { checkOrderIdentifiers, DEFAULT_ORDER_IDENTIFIER_POLICY, type OrderIdentifierPolicy } from "./orderIntakePolicy";
type Draft = InboundOrderReviewDraftPayload & Pick<InboundOrderReviewDraftDto, "reviewInterpretation">;
type Decision = Draft["missingDecisionsJson"][number];
export type InboundProductConfiguration = InboundOrderProductOptionsResponse["data"];
/** Normalize parser field paths, not customer content or arbitrary decision text. */
function decisionField(value: string | null | undefined): string {
  return String(value ?? "").replace(/\[(\d+)\]/g, ".$1").replace(/[_\s-]/g, "")
    .replace(/^reviewedLineItemsJson/i, "lineItems").replace(/^reviewedCustomerJson/i, "customer")
    .replace(/^reviewedOrderJson/i, "order").toLowerCase();
}
export function inboundDecisionTarget(decision: Pick<Decision, "field">): "customer" | "contact" | "product" | "dimensions" | "quantity" | "artwork" | "product-options" | "dueDate" | "fulfillment" | null {
  const field = decisionField(decision.field).replace(/^lineitems(?:\.\d+)?\./, "").replace(/^order\./, "");
  if (/^(?:customer(?:\.(?:name|selectedcustomerid|companyname))?|selectedcustomerid)$/.test(field)) return "customer";
  if (/^(?:contact(?:\.(?:name|selectedcontactid))?|(?:customer\.)?(?:contactid|contactname|selectedcontactid)|customer\.contact)$/.test(field)) return "contact";
  if (/^(?:product|productname|productid|productselection|productconfirmation|selectedproductid)$/.test(field)) return "product";
  if (/^(?:dimensions?|finisheddimensions?|finishedsize|size|width|height)(?:\.|$)/.test(field)) return "dimensions";
  if (/^(?:quantity|qty|quantityconfirmation|quantityconfirmed)(?:\.|$)/.test(field)) return "quantity";
  if (/^(?:artwork|artworklinks|artworkassignment)(?:\.|$)/.test(field)) return "artwork";
  // Only the missing-selection contract is delegated to PBV2. A nested,
  // request-specific option decision may require an explicit staff decision.
  if (/^(?:options|optionselections(?:json)?|requiredoptions|pbv2options)$/.test(field)) return "product-options";
  if (/^(?:duedate|requestedduedate|requireddate)$/.test(field)) return "dueDate";
  if (/^(?:shipmethod|shippingmethod|requestedshipmethod|requestedpickup|shipping|pickup|fulfillment(?:type|method)?)$/.test(field)) return "fulfillment";
  return null;
}
export function isInboundOptionsDecision(decision: Pick<Decision, "field" | "label" | "reason">): boolean {
  return inboundDecisionTarget(decision) === "product-options"
    && /required|missing|not selected|unselected|incomplete/i.test(`${decision.field} ${decision.label} ${decision.reason}`);
}
export type InboundReadinessTarget = "page-review" | "jobLabel" | "po" | "customer" | "product" | "quantity" | "dimensions" | "artwork" | "dueDate" | "fulfillment" | "pricing" | "product-options" | "review";
export type InboundReadinessProblem = { label: string; target: InboundReadinessTarget; lineIndex: number | null; fieldPath?: string };
function inboundDecisionReadinessTarget(decision: Pick<Decision, "field" | "label" | "reason">): InboundReadinessTarget {
  if (isInboundEvidenceDecision(decision)) return "review";
  const target = inboundDecisionTarget(decision);
  return target === "contact" ? "customer" : target ?? "review";
}
/** Canonical review gates shared with the working draft. Evidence/version checks remain server-side. */
export function isActiveClassifiedArtworkLink(link: InboundOrderArtworkLink): boolean {
  return link.source !== "staff_removed"
    && (link.classification ?? inboundAttachmentRoleToClassification(link.role)) === "ARTWORK";
}

/** Coverage belongs to the saved interpretation. Never infer the affected files
 * from a name, page count or the presence of unrelated artwork on the draft. */
export function inboundArtworkPagesForPrepress(draft: Draft) {
  if (!draft.missingDecisionsJson.some(item => item.field === "source.visualCoverage" && item.status === "still_blocking")) return [];
  const limited = draft.reviewInterpretation?.evidence.items.filter(item =>
    item.warnings.some(warning => warning.code === "pdf_visual_coverage_limited")) ?? [];
  if (!limited.length) return [];
  const assigned = new Set(draft.reviewedLineItemsJson.flatMap(line =>
    line.artworkLinks.filter(isActiveClassifiedArtworkLink).map(link => link.fileId)));
  // A single coverage decision may span several PDFs. Keep it at intake for
  // mixed, unknown or unassigned evidence, including commercial documents.
  return limited.every(item => item.type === "PDF_ATTACHMENT" && item.sourceId && assigned.has(item.sourceId)
    && item.documentType === "artwork_reference" && !item.poSummary
    && (!item.finalClassification || item.finalClassification === "ARTWORK")) ? limited : [];
}

/** Only defer explicit production fields. Evidence conflicts and finishing options still require review. */
export function isInboundAllocationDecision(decision: Pick<Decision, "field" | "label" | "reason">): boolean {
  return /^(?:lineitems\.\d+\.)?(?:artworklinks\.\d+\.)?(?:productionquantity|artworkallocation)$/.test(decisionField(decision.field))
    && !isInboundEvidenceDecision(decision);
}

/** Allocation is a Prepress task. Never use it to supply or gate the sales quantity. */
export function inboundArtworkAllocation(line: Draft["reviewedLineItemsJson"][number]) {
  const links = line.artworkLinks.filter(isActiveClassifiedArtworkLink);
  if (!links.length || !hasValidLineItemQuantity(line)) return null;
  return buildArtworkAllocationStatus({
    lineQuantity: line.quantity,
    members: links.map(link => ({
      id: link.fileId, fileName: link.filename, side: link.assignmentSide,
      productionQuantity: link.productionQuantity, productionGroupId: link.productionGroupId,
    })),
  });
}

export function hasAssignedClassifiedArtwork(payload: Pick<InboundOrderReviewDraftPayload, "reviewedLineItemsJson">): boolean {
  return payload.reviewedLineItemsJson.some((lineItem) => lineItem.artworkLinks.some(isActiveClassifiedArtworkLink));
}

export function hasCompleteDoubleSidedArtwork(lineItem: InboundOrderReviewDraftPayload["reviewedLineItemsJson"][number]): boolean {
  const selected = lineItem.optionSelectionsJson?.selected ?? {};
  const rawSelectionIndicatesDoubleSided = Object.entries(selected).some(([key, entry]) => (
    /side|sides|print[_\s-]*side/i.test(key)
    && /double|two|2[_\s-]*sided|\bds\b/i.test(String(entry?.value ?? ""))
  ));
  if (resolveProductionSides(lineItem) !== "Double-sided" && !rawSelectionIndicatesDoubleSided) return true;
  const artwork = lineItem.artworkLinks.filter(isActiveClassifiedArtworkLink);
  return artwork.some((link) => link.assignmentSide === "both")
    || (artwork.some((link) => link.assignmentSide === "front") && artwork.some((link) => link.assignmentSide === "back"));
}

export function isArtworkDecision(decision: Pick<InboundOrderReviewDraftPayload["missingDecisionsJson"][number], "field" | "label" | "reason">): boolean {
  return /artwork/i.test(`${decision.field} ${decision.label} ${decision.reason}`);
}

export function isQuantityDecision(decision: Pick<InboundOrderReviewDraftPayload["missingDecisionsJson"][number], "field" | "label" | "reason">): boolean {
  return /quantity/i.test(`${decision.field} ${decision.label} ${decision.reason}`);
}

export function isDimensionsDecision(decision: Pick<InboundOrderReviewDraftPayload["missingDecisionsJson"][number], "field" | "label" | "reason">): boolean {
  const field = String(decision.field ?? "");
  if (inboundDecisionTarget({ field }) === "dimensions") return true;

  const text = `${decision.label} ${decision.reason}`;
  return /what\s+(?:size|dimensions?)\b.*\bneeded\b|\b(?:size|dimensions?)\b.*\b(?:missing|required|unclear)\b/i.test(text)
    && !/\bpole\s+pocket\b/i.test(text);
}

export function artworkLineIndex(value: string | null | undefined): number | null {
  const match = decisionField(value).match(/lineitems\.(\d+)\.artwork/i);
  return match ? Number(match[1]) : null;
}

export function quantityLineIndex(value: string | null | undefined): number | null {
  const match = decisionField(value).match(/lineitems\.(\d+)\.quantity/i);
  return match ? Number(match[1]) : null;
}

export function dimensionsLineIndex(value: string | null | undefined): number | null {
  const match = decisionField(value).match(/lineitems\.(\d+)\.(?:finished)?(?:dimensions?|size|width|height)/i);
  return match ? Number(match[1]) : null;
}

export function reviewedLineIndex(value: string | null | undefined): number | null {
  const match = decisionField(value).match(/lineitems\.(\d+)(?:\.|$)/i);
  return match ? Number(match[1]) : null;
}

export function decisionReferencesRemovedLine(
  payload: Pick<InboundOrderReviewDraftPayload, "reviewedLineItemsJson">,
  decision: Pick<InboundOrderReviewDraftPayload["missingDecisionsJson"][number], "field">,
): boolean {
  const lineIndex = reviewedLineIndex(decision.field);
  return lineIndex != null && lineIndex >= payload.reviewedLineItemsJson.length;
}

export function hasValidLineItemQuantity(
  lineItem: InboundOrderReviewDraftPayload["reviewedLineItemsJson"][number] | undefined,
): boolean {
  return typeof lineItem?.quantity === "number"
    && Number.isFinite(lineItem.quantity)
    && lineItem.quantity > 0;
}

export function hasValidLineItemDimensions(
  lineItem: InboundOrderReviewDraftPayload["reviewedLineItemsJson"][number] | undefined,
): boolean {
  return typeof lineItem?.width === "number"
    && Number.isFinite(lineItem.width)
    && lineItem.width > 0
    && typeof lineItem.height === "number"
    && Number.isFinite(lineItem.height)
    && lineItem.height > 0;
}

export function artworkDecisionIsResolvedByAssignment(
  payload: Pick<InboundOrderReviewDraftPayload, "reviewedLineItemsJson">,
  decision: Pick<InboundOrderReviewDraftPayload["missingDecisionsJson"][number], "field" | "label" | "reason">,
): boolean {
  const lineIndex = artworkLineIndex(decision.field);
  if (lineIndex == null) return payload.reviewedLineItemsJson.length > 0 && payload.reviewedLineItemsJson.every(line => line.artworkLinks.some(isActiveClassifiedArtworkLink));
  return payload.reviewedLineItemsJson[lineIndex]?.artworkLinks.some(isActiveClassifiedArtworkLink) ?? false;
}

export function quantityDecisionIsResolvedByLineItem(
  payload: Pick<InboundOrderReviewDraftPayload, "reviewedLineItemsJson">,
  decision: Pick<InboundOrderReviewDraftPayload["missingDecisionsJson"][number], "field" | "label" | "reason">,
): boolean {
  const lineIndex = quantityLineIndex(decision.field);
  const isConfirmed = (line: Draft["reviewedLineItemsJson"][number] | undefined) =>
    hasValidLineItemQuantity(line) && line?.quantitySource !== "entry_default";
  return lineIndex != null ? isConfirmed(payload.reviewedLineItemsJson[lineIndex])
    : payload.reviewedLineItemsJson.length > 0 && payload.reviewedLineItemsJson.every(isConfirmed);
}

export function dimensionsDecisionIsResolvedByLineItem(
  payload: Pick<InboundOrderReviewDraftPayload, "reviewedLineItemsJson">,
  decision: Pick<InboundOrderReviewDraftPayload["missingDecisionsJson"][number], "field" | "label" | "reason">,
): boolean {
  const lineIndex = dimensionsLineIndex(decision.field);
  if (lineIndex != null) return hasValidLineItemDimensions(payload.reviewedLineItemsJson[lineIndex]);
  return payload.reviewedLineItemsJson.length > 0 && payload.reviewedLineItemsJson.every(hasValidLineItemDimensions);
}

export function isStaleMissingArtworkWarning(
  payload: Pick<InboundOrderReviewDraftPayload, "reviewedLineItemsJson">,
  warning: Pick<InboundOrderReviewDraftPayload["warningsJson"][number], "code" | "message" | "fieldPath">,
): boolean {
  const text = `${warning.code ?? ""} ${warning.message ?? ""} ${warning.fieldPath ?? ""}`.toLowerCase();
  if (!text.includes("artwork") || !/(missing|not linked|not attached|unassigned)/.test(text)) return false;
  const lineIndex = artworkLineIndex(warning.fieldPath);
  if (lineIndex == null) return hasAssignedClassifiedArtwork(payload);
  return payload.reviewedLineItemsJson[lineIndex]?.artworkLinks.some(isActiveClassifiedArtworkLink) ?? false;
}

export function draftHasArtworkThatNeedsAssignment(payload: InboundOrderReviewDraftPayload | InboundOrderReviewDraftDto): boolean {
  if (hasAssignedClassifiedArtwork(payload)) return false;
  if (payload.reviewedArtworkJson.unassignedAttachments.some(isActiveClassifiedArtworkLink)) return true;
  if (payload.reviewedArtworkJson.refs.some((reference) => reference.purpose === "artwork")) return true;
  return payload.reviewedArtworkJson.status === "supplied";
}

/**
 * "to_follow" is the staff-confirmed inbound order bypass. It deliberately
 * remains distinct from supplied artwork so downstream work can see that the
 * source file is still outstanding.
 */
export function hasArtworkBypassForOrder(payload: Pick<InboundOrderReviewDraftPayload, "reviewedArtworkJson">): boolean {
  return payload.reviewedArtworkJson.status === "to_follow";
}

export function artworkIsRequiredForOrder(payload: InboundOrderReviewDraftPayload | InboundOrderReviewDraftDto): boolean {
  return !hasAssignedClassifiedArtwork(payload)
    && payload.reviewedArtworkJson.status !== "not_required";
}

export function inboundReviewDraftProblems(draft: Draft, configurations?: readonly (InboundProductConfiguration | null)[], purpose: 'order' | 'quote' = 'order', policy: OrderIdentifierPolicy = DEFAULT_ORDER_IDENTIFIER_POLICY): InboundReadinessProblem[] {
  const errors: InboundReadinessProblem[] = [];
  const add = (label: string, target: InboundReadinessTarget, lineIndex: number | null = null, fieldPath?: string) => errors.push({ label, target, lineIndex, ...(fieldPath ? { fieldPath } : {}) });
  if (purpose === 'order' && draft.reviewedOrderJson.intent === 'quote') add('This is a Quote request. Create a Draft Quote, or deliberately change Prepare as to Order after confirming the customer is ordering.', 'review');
  if (purpose === 'order' && draft.reviewedOrderJson.intent !== 'quote') {
    const { jobLabel, poNumber } = draft.reviewedOrderJson;
    const { issue } = checkOrderIdentifiers(policy, { label: jobLabel, poNumber });
    if (issue) add(issue.message, issue.field === 'poNumber' ? 'po' : 'jobLabel', null,
      issue.field === 'poNumber' ? 'reviewedOrderJson.poNumber' : 'reviewedOrderJson.jobLabel');
  }
  const customer = draft.reviewedCustomerJson;
  if (!customer.selectedCustomerId && customer.selectedCustomerSource !== "staff_selected" && (customer.buyerMatch?.candidates.length ?? 0) > 1) {
    add("More than one CRM customer matches the buyer. Choose the customer for this order.", "customer");
  } else if (!customer.selectedCustomerId && customer.senderMatch?.status === "ambiguous" && customer.selectedCustomerSource !== "staff_selected" && customer.selectedContactSource !== "staff_selected") {
    add("Sender email matches multiple customer/contact relationships. Confirm the correct customer and contact.", "customer");
  }
  if (!customer.selectedCustomerId && !customer.unresolvedCustomer) {
    add("Select a customer candidate or mark the customer unresolved.", "customer");
  }

  if (draft.reviewedLineItemsJson.length === 0) {
    add("At least one line item is required.", "product");
  }

  draft.reviewedLineItemsJson.forEach((lineItem, index) => {
    const label = lineItem.productName || lineItem.sourceText || `Line item ${index + 1}`;
    if (!hasValidLineItemQuantity(lineItem)) {
      add(`${label}: quantity is required. Enter the number of finished pieces ordered.`, "quantity", index);
    } else if (lineItem.quantitySource === "entry_default") {
      add(label + ": confirm the proposed quantity.", "quantity", index);
    }
    if (!lineItem.selectedProductId && !lineItem.productUnresolved) {
      add(`${label}: select a product candidate or mark product unresolved.`, "product", index);
    }
    if (lineItem.pricingReviewJson?.status === "mismatch" && (!lineItem.pricingReviewJson.acknowledged || !lineItem.pricingReviewJson.resolution)) {
      add(`${label}: PO price differs from system price. Acknowledge or resolve pricing before conversion.`, "pricing", index);
    }
    if (!hasUsableInboundLinePrice(lineItem.pricingReviewJson, lineItem.quantity)) {
      add(`${label}: system pricing is unavailable or zero. Enter a valid unit or total price override before conversion.`, "pricing", index);
    }
    const artworkBypassed = hasArtworkBypassForOrder(draft);
    if (purpose === 'order' && !artworkBypassed && draft.reviewedArtworkJson.status !== "not_required" && !hasCompleteDoubleSidedArtwork(lineItem)) {
      add(`${label}: assign Back artwork or choose the same artwork for both sides.`, "artwork", index);
    }
  });

  const artworkBypassed = hasArtworkBypassForOrder(draft);
  const artworkRequired = artworkIsRequiredForOrder(draft);
  if (purpose === 'order' && artworkRequired && !artworkBypassed) {
    add("Artwork is missing. Assign artwork or select Bypass artwork before marking the draft ready for order conversion.", "artwork");
  }

  if (purpose === 'order' && !artworkBypassed && draftHasArtworkThatNeedsAssignment(draft)) {
    const targetLineIndex = draft.reviewedLineItemsJson.findIndex((lineItem) => !lineItem.artworkLinks.some(isActiveClassifiedArtworkLink));
    add(`Line ${Math.max(0, targetLineIndex) + 1} needs artwork assignment.`, "artwork", Math.max(0, targetLineIndex));
  }

  draft.missingDecisionsJson.forEach((decision) => {
    if (decision.status !== "still_blocking") return;
    if (isInboundAllocationDecision(decision)) return;
    if (decision.field === "source.visualCoverage") {
      if (purpose === "order" && inboundArtworkPagesForPrepress(draft).length) return;
      add("PDF review required. The AI did not see every page. Review the original pages and confirm page review.", "page-review", null, decision.field);
      return;
    }
    if (purpose === 'quote' && isArtworkDecision(decision) && !isInboundEvidenceDecision(decision)) return;
    if (purpose === 'quote' && !isInboundEvidenceDecision(decision) && (
      ['fulfillment','dueDate'].includes(inboundDecisionTarget(decision) ?? '')
      || /^(?:(?:lineItems\.\d+\.)?(?:production|prepress|proof|station)|fulfillment\.(?:packages?|complete))/i.test(decision.field)
    )) return;
    if (inboundDecisionResolvedByCurrentDraft(draft, decision, configurations)) return;
    // Selected-product requirements need the current catalog tree. The server's
    // synchronous DTO is advisory; mark-ready/conversion always load that tree.
    if (isDimensionsDecision(decision) && !isInboundEvidenceDecision(decision)) return;
    if (!configurations && isInboundOptionsDecision(decision) && !isInboundEvidenceDecision(decision)) return;
    if (decision.severity === "blocking") {
      const target = inboundDecisionReadinessTarget(decision);
      const message = target === "product" ? decision.reason : `${decision.label}: resolve or acknowledge this blocking decision.`;
      add(message, target, reviewedLineIndex(decision.field), decision.field);
    } else if (isArtworkDecision(decision) && isInboundEvidenceDecision(decision)) {
      add(decision.reason, "review", artworkLineIndex(decision.field), decision.field);
    } else if (!artworkBypassed && isArtworkDecision(decision)) {
      add(`Line ${(artworkLineIndex(decision.field) ?? 0) + 1} needs artwork assignment or an explicit artwork-status decision.`, "artwork", artworkLineIndex(decision.field));
    }
  });

  return errors;
}

export function validateInboundReviewDraft(draft: Draft, configurations?: readonly (InboundProductConfiguration | null)[], policy?: OrderIdentifierPolicy): string[] {
  return Array.from(new Set(inboundReviewDraftProblems(draft, configurations, 'order', policy).map(problem => problem.label)));
}


/** Supplied fields supersede historical missing-field observations, never evidence conflicts or ambiguous choices. */
export function inboundDecisionResolvedByCurrentDraft(draft: Draft, decision: Pick<Decision, "field" | "label" | "reason">, configurations?: readonly (InboundProductConfiguration | null)[]): boolean {
  // The selected product's finished-size gate below still rejects missing or
  // invalid dimensions. Page geometry alone is a Prepress observation.
  if (isInboundArtworkSizeObservation(decision)) return true;
  if (isInboundEvidenceDecision(decision)) return false;
  if (decisionField(decision.field) === 'order.joblabel') return Boolean(normalizeOrderJobLabel(draft.reviewedOrderJson.jobLabel));
  if (decisionReferencesRemovedLine(draft, decision)) return true;
  const index = reviewedLineIndex(decision.field);
  const lines = index == null ? draft.reviewedLineItemsJson : draft.reviewedLineItemsJson.slice(index, index + 1);
  if (isInboundAllocationDecision(decision)) return lines.length > 0 && lines.every(line => inboundArtworkAllocation(line)?.valid);
  if (isArtworkDecision(decision) && hasArtworkBypassForOrder(draft)) return true;
  if (isArtworkDecision(decision) && artworkDecisionIsResolvedByAssignment(draft, decision)) return true;
  const target = inboundDecisionTarget(decision) ?? (isDimensionsDecision(decision) ? "dimensions" : null);
  if (target === "quantity" || (quantityLineIndex(decision.field) != null && isQuantityDecision(decision))) return quantityDecisionIsResolvedByLineItem(draft, decision);
  if (target === "dimensions" || target === "product-options") {
    if (target === "product-options" && !isInboundOptionsDecision(decision)) return false;
    if (!configurations) return target === "dimensions" && dimensionsDecisionIsResolvedByLineItem(draft, decision);
    return lines.length > 0 && lines.every((line, offset) => {
      const config = configurations[index ?? offset];
      if (!line.selectedProductId || config?.productId !== line.selectedProductId) return false;
      return target === "dimensions" ? !config.requiresEnteredDimensions || hasValidLineItemDimensions(line)
        : (!config.activeTreeVersionId || !line.pbv2TreeVersionId || config.activeTreeVersionId === line.pbv2TreeVersionId)
          && getMissingInboundPbv2RequiredOptions(config.treeJson, line.optionSelectionsJson).length === 0;
    });
  }
  if (target === "product") return lines.length > 0 && lines.every(line => Boolean(line.selectedProductId && !line.productUnresolved));
  if (target === "customer") return Boolean(draft.reviewedCustomerJson.selectedCustomerId && !draft.reviewedCustomerJson.unresolvedCustomer);
  // An identified customer can be entered without an individual contact.
  // Evidence conflicts are handled above and still require review.
  if (target === "contact") return Boolean(draft.reviewedCustomerJson.selectedCustomerId
    || (draft.reviewedCustomerJson.selectedContactId && !draft.reviewedCustomerJson.unresolvedContact));
  if (target === "dueDate") return Boolean(draft.reviewedOrderJson.dueDate?.trim());
  if (target === "fulfillment") {
    const field = decisionField(decision.field).replace(/^order\./, "");
    return Boolean(draft.reviewedOrderJson.shipMethod?.trim() || draft.reviewedOrderJson.fulfillmentType === "pickup"
      || (!/^(?:shipmethod|shippingmethod)$/.test(field) && draft.reviewedOrderJson.fulfillmentType === "shipping"));
  }
  return false;
}

export function isInboundArtworkSizeObservation(observation: { label?: string | null; reason?: string | null; message?: string | null }): boolean {
  const text = `${observation.label ?? ""} ${observation.reason ?? ""} ${observation.message ?? ""}`;
  return /(?:pdf|artwork)\s+(?:page\s+)?(?:size|dimensions?)/i.test(text)
    && /finished|requested|order line/i.test(text)
    && /differ|mismatch|discrepancy/i.test(text)
    && !/quarantin|unreadable|inaccessible|ownership|linkage|stale|unavailable/i.test(text);
}

/** These require source reconciliation, not merely a populated form field. */
export function isInboundEvidenceDecision(decision: Pick<Decision, "field" | "label" | "reason">): boolean {
  return /^(?:evidence|source)(?:\.|evidence|$)/i.test(decisionField(decision.field))
    || /ownership conflict|linkage conflict|quarantin|unreadable|inaccessible|reconcil|stale evidence|(?:source|documents?|email|\bpo\b).*(?:conflict|disagree|differ|mismatch)|(?:conflict|disagree|differ|mismatch).*(?:source|documents?|email|\bpo\b)/i.test(`${decision.label} ${decision.reason}`);
}
export function inboundProductConfigurationProblems(line: Draft["reviewedLineItemsJson"][number], config: InboundProductConfiguration | null, index: number): InboundReadinessProblem[] {
  if (!line.selectedProductId) return [];
  const label = line.productName || config?.productName || `Line item ${index + 1}`;
  const problem = (message: string, target: InboundReadinessTarget): InboundReadinessProblem => ({ label: message, target, lineIndex: index });
  if (!config || config.productId !== line.selectedProductId) return [problem(`${label}: selected active product configuration is unavailable. Review the selected product.`, "product")];
  if (config.activeTreeVersionId && line.pbv2TreeVersionId && line.pbv2TreeVersionId !== config.activeTreeVersionId) return [problem(`${label}: product options changed. Refresh the selected product and review its options before conversion.`, "product-options")];
  const errors: InboundReadinessProblem[] = [];
  if (config.requiresEnteredDimensions && !hasValidLineItemDimensions(line)) errors.push(problem(`${label}: width and height are required for this product type.`, "dimensions"));
  const missing = getMissingInboundPbv2RequiredOptions(config.treeJson, line.optionSelectionsJson);
  if (missing.length) errors.push(problem(`${label} requires ${missing.map(option => option.label).join(", ")} before conversion.`, "product-options"));
  return errors;
}

export function validateInboundProductConfiguration(line: Draft["reviewedLineItemsJson"][number], config: InboundProductConfiguration | null, index: number): string[] {
  return inboundProductConfigurationProblems(line, config, index).map(problem => problem.label);
}
