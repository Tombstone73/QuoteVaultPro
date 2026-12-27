import { inboundOrderReviewDraftPayloadSchema, type InboundOrderArtworkLink, type InboundOrderReviewDraftPayload } from "@shared/inboundOrdersApi";
import { preserveInboundPricingResolution } from "@shared/inboundOrderPricing";

type ReviewedOrder = InboundOrderReviewDraftPayload["reviewedOrderJson"];

type PriorReviewDraft = {
  snapshotVersion: number;
  initializedFromParse: boolean;
  reviewedOrder: ReviewedOrder;
};

// Order fields have no value-source tags. Recover staff ownership from changes
// between saved drafts, including deliberate clears.
function staffReviewedOrderFields(history: readonly PriorReviewDraft[]): ReadonlySet<keyof ReviewedOrder> {
  const fields = new Set<keyof ReviewedOrder>();
  let previous: ReviewedOrder | null = null;
  for (const { initializedFromParse, reviewedOrder } of [...history].sort((left, right) => left.snapshotVersion - right.snapshotVersion)) {
    if (!initializedFromParse) {
      for (const key of Object.keys(reviewedOrder) as (keyof ReviewedOrder)[]) {
        if (!previous || JSON.stringify(reviewedOrder[key]) !== JSON.stringify(previous[key])) fields.add(key);
      }
    }
    previous = reviewedOrder;
  }
  return fields;
}

export function artworkLinkKey(link: Pick<InboundOrderArtworkLink, "fileId" | "fileRecordId">): string {
  return link.fileRecordId ? `record:${link.fileRecordId}` : `file:${link.fileId}`;
}

export function reconcileInboundReviewDraft(
  existingPayload: InboundOrderReviewDraftPayload | null,
  refreshedPayload: InboundOrderReviewDraftPayload,
  history: readonly PriorReviewDraft[],
): InboundOrderReviewDraftPayload {
  if (!existingPayload) return refreshedPayload;
  const staffOrderFields = staffReviewedOrderFields(history);
  const reviewedLineItemsJson = refreshedPayload.reviewedLineItemsJson.map((lineItem, index) => {
    // Line decisions follow the existing row position on refresh.
    const existingLineItem = existingPayload.reviewedLineItemsJson[index];
    if (!existingLineItem) return lineItem;
    const quantityWasStaffSelected = existingLineItem.quantitySource === "staff_selected";
    const staffLinks = existingLineItem.artworkLinks.filter((link) => (
      link.source === "staff_selected" || link.source === "staff_removed"
    ));
    const refreshedQuantity = quantityWasStaffSelected ? existingLineItem.quantity : lineItem.quantity;
    const pricingReviewJson = existingLineItem.pricingReviewJson?.acknowledged || existingLineItem.pricingReviewJson?.priceOverrideMode
      ? preserveInboundPricingResolution(existingLineItem.pricingReviewJson, lineItem.pricingReviewJson ?? {
        status: "not_available",
        message: null,
        acknowledged: false,
        resolution: null,
        resolutionNote: null,
        poPriceCents: null,
        poUnitPriceCents: null,
        poExtendedPriceCents: null,
        poRushFeesCents: null,
        poTotalPriceCents: null,
        systemPriceCents: null,
        systemUnitPriceCents: null,
        differenceCents: null,
        comparisonType: null,
        sourceEvidence: [],
        alternatePricingNotes: [],
        evaluatedAt: null,
        priceOverrideMode: null,
        priceOverrideValueCents: null,
        priceOverrideSource: null,
        effectiveUnitPriceCents: null,
        effectiveTotalCents: null,
      }, refreshedQuantity ?? 1)
      : lineItem.pricingReviewJson;
    const productWasStaffSelected = existingLineItem.selectedProductSource === "staff_selected";
    const dimensionsWereStaffSelected = existingLineItem.dimensionsSource === "staff_selected";
    const sameProduct = productWasStaffSelected || existingLineItem.selectedProductId === lineItem.selectedProductId;
    const staffOptions = Object.fromEntries(Object.entries(existingLineItem.optionSelectionsJson?.selected ?? {})
      .filter(([, selection]) => selection.origin === "USER_SELECTED"));
    const refreshedLineItem = {
      ...lineItem,
      ...(productWasStaffSelected ? {
        selectedProductId: existingLineItem.selectedProductId, selectedProductSource: existingLineItem.selectedProductSource,
        productName: existingLineItem.productName, productUnresolved: existingLineItem.productUnresolved,
        pbv2TreeVersionId: existingLineItem.pbv2TreeVersionId, optionSelectionsJson: existingLineItem.optionSelectionsJson,
      } : sameProduct && Object.keys(staffOptions).length ? {
        pbv2TreeVersionId: existingLineItem.pbv2TreeVersionId,
        optionSelectionsJson: existingLineItem.optionSelectionsJson,
      } : {}),
      ...(dimensionsWereStaffSelected ? {
        width: existingLineItem.width, height: existingLineItem.height, dimensionsUnit: existingLineItem.dimensionsUnit,
        dimensionsSource: existingLineItem.dimensionsSource, dimensionsArtworkFileId: existingLineItem.dimensionsArtworkFileId,
      } : {}),
      ...(existingLineItem.materialSource === "staff_selected" ? { materialText: existingLineItem.materialText, materialSource: existingLineItem.materialSource } : {}),
      ...(existingLineItem.printSpecsSource === "staff_selected" ? { printSpecs: existingLineItem.printSpecs, printSpecsSource: existingLineItem.printSpecsSource } : {}),
      ...(existingLineItem.optionTextsSource === "staff_selected" ? { optionTexts: existingLineItem.optionTexts, optionTextsSource: existingLineItem.optionTextsSource } : {}),
      ...(existingLineItem.finishingTextsSource === "staff_selected" ? { finishingTexts: existingLineItem.finishingTexts, finishingTextsSource: existingLineItem.finishingTextsSource } : {}),
      notes: existingLineItem.notes,
      productionNotes: existingLineItem.productionNotes === undefined ? lineItem.productionNotes : existingLineItem.productionNotes,
      quantity: refreshedQuantity,
      quantitySource: quantityWasStaffSelected ? existingLineItem.quantitySource : lineItem.quantitySource,
      pricingReviewJson,
    };
    if (staffLinks.length === 0) return refreshedLineItem;
    const staffKeys = new Set(staffLinks.map((link) => artworkLinkKey(link)));
    const retainedLinks = lineItem.artworkLinks.filter((link) => !staffKeys.has(artworkLinkKey(link)));
    return {
      ...refreshedLineItem,
      artworkLinks: [...retainedLinks, ...staffLinks],
    };
  });
  const staffSelectedKeys = new Set(
    reviewedLineItemsJson
      .flatMap((lineItem) => lineItem.artworkLinks)
      .filter((link) => link.source === "staff_selected")
      .map((link) => artworkLinkKey(link)),
  );
  const manualUnassignedByKey = new Map(existingPayload.reviewedArtworkJson.unassignedAttachments
    .filter((link) => link.manualOverride || link.classificationSource === "manual_override")
    .map((link) => [artworkLinkKey(link), link]));
  const refreshedUnassigned = refreshedPayload.reviewedArtworkJson.unassignedAttachments
    .filter((link) => !staffSelectedKeys.has(artworkLinkKey(link)))
    .map((link) => manualUnassignedByKey.get(artworkLinkKey(link)) ?? link);
  const refreshedUnassignedKeys = new Set(refreshedUnassigned.map((link) => artworkLinkKey(link)));
  return inboundOrderReviewDraftPayloadSchema.parse({
    ...refreshedPayload,
    reviewResolutionsJson: existingPayload.reviewResolutionsJson,
    reviewedCustomerJson: mergeStaffIdentity(existingPayload.reviewedCustomerJson, refreshedPayload.reviewedCustomerJson),
    reviewedLineItemsJson,
    reviewedOrderJson: {
      ...refreshedPayload.reviewedOrderJson,
      ...(existingPayload.reviewedOrderJson.dueDate ? { dueDate: existingPayload.reviewedOrderJson.dueDate } : {}),
      ...(existingPayload.reviewedOrderJson.shipMethod ? { shipMethod: existingPayload.reviewedOrderJson.shipMethod } : {}),
      ...(existingPayload.reviewedOrderJson.fulfillmentType !== "unknown" ? { fulfillmentType: existingPayload.reviewedOrderJson.fulfillmentType } : {}),
      ...Object.fromEntries(Array.from(staffOrderFields, key => [key, existingPayload.reviewedOrderJson[key]])),
    },
    reviewNotes: existingPayload.reviewNotes,
    reviewedArtworkJson: {
      ...refreshedPayload.reviewedArtworkJson,
      ...(["to_follow", "not_required"].includes(existingPayload.reviewedArtworkJson.status) ? { status: existingPayload.reviewedArtworkJson.status } : {}),
      unassignedAttachments: [
        ...refreshedUnassigned,
        ...Array.from(manualUnassignedByKey.values()).filter((link) => !refreshedUnassignedKeys.has(artworkLinkKey(link))),
      ],
    },
  });
}

function mergeStaffIdentity(
  existing: InboundOrderReviewDraftPayload["reviewedCustomerJson"],
  refreshed: InboundOrderReviewDraftPayload["reviewedCustomerJson"],
) {
  const retainContact = existing.selectedContactSource === "staff_selected";
  // Preserve the customer relationship of a contact explicitly selected by
  // staff. Clearing Contact alone leaves Customer matching independent.
  const retainCustomer = existing.selectedCustomerSource === "staff_selected" || (retainContact && Boolean(existing.selectedContactId));
  return {
    ...refreshed,
    ...(retainCustomer && {
      companyName: existing.companyName, selectedCustomerId: existing.selectedCustomerId,
      selectedCustomerSource: existing.selectedCustomerSource, selectedCustomerReason: existing.selectedCustomerReason,
      selectedCustomerConfidence: existing.selectedCustomerConfidence, unresolvedCustomer: existing.unresolvedCustomer,
    }),
    ...(retainContact ? {
      selectedContactId: existing.selectedContactId, selectedContactSource: existing.selectedContactSource,
      selectedContactReason: existing.selectedContactReason, selectedContactConfidence: existing.selectedContactConfidence,
      unresolvedContact: existing.unresolvedContact,
    } : retainCustomer && existing.selectedCustomerId !== refreshed.selectedCustomerId ? {
      selectedContactId: null, selectedContactSource: null, selectedContactReason: null,
      selectedContactConfidence: null, unresolvedContact: true,
    } : {}),
  };
}
