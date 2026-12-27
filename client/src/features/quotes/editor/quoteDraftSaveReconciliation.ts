import type { QuoteWithRelations } from "@shared/schema";
import { editorSemanticEqual } from "@/lib/editorSemanticState";
import { resolveLineItemDisplayPriceCents } from "@/components/orders/orderLineItemEditState";
import { hasExplicitLineItemPriceOverride } from "./quoteLineItemSavePayload";
import type { QuoteLineItemDraft } from "./types";

export type QuoteEditorSaveReceipt = {
    quote: QuoteWithRelations;
    created?: readonly { clientKey: string; id: string }[];
    changed: boolean;
};

type QuoteLineSaveReconciliation = {
    getSavedLines: () => QuoteLineItemDraft[];
    reconcileCurrentLines: (current: readonly QuoteLineItemDraft[]) => QuoteLineItemDraft[];
};

/**
 * Helper: Get stable key for line item (TEMP-FIRST for consistency across TEMP → PERMANENT transitions)
 */
export function getStableLineItemKey(li: QuoteLineItemDraft): string {
    return li.tempId || li.id || "";
}

function getHydratedPriceOverride(item: any): any | null {
    return item?.priceOverride ?? item?.specsJson?.priceOverride ?? null;
}

export function mapQuoteApiLineItemToDraft(item: any, idx: number): QuoteLineItemDraft {
    const parsedLinePrice = Number.parseFloat(item.linePrice);
    const linePrice = Number.isFinite(parsedLinePrice)
        ? parsedLinePrice
        : resolveLineItemDisplayPriceCents(item) / 100;
    const priceOverride = getHydratedPriceOverride(item);
    const baseOverrideCents = Number(priceOverride?.baseCalculatedTotalCents);
    const hasExplicitOverride = hasExplicitLineItemPriceOverride(item);
    return {
        id: item.id,
        parentLineItemId: item.parentLineItemId ?? null,
        plannedPrinter: item.plannedPrinter ?? null,
        lineItemRole: item.lineItemRole ?? "standalone",
        productId: item.productId,
        productName: item.productName,
        variantId: item.variantId,
        variantName: item.variantName,
        productType: item.productType || 'wide_roll',
        isTaxableSnapshot: (item as any).isTaxableSnapshot ?? (item as any).product?.isTaxable ?? true,
        status: (item as any).status || 'active',
        width: Number.parseFloat(item.width),
        height: Number.parseFloat(item.height),
        quantity: item.quantity,
        specsJson: item.specsJson || {},
        optionSelectionsJson: (item as any).optionSelectionsJson ?? null,
        pbv2TreeVersionId: (item as any).pbv2TreeVersionId ?? null,
        pbv2SnapshotJson: (item as any).pbv2SnapshotJson ?? null,
        pricedAt: (item as any).pricedAt ?? null,
        materialUsages: (item as any).materialUsages ?? [],
        selectedOptions: item.selectedOptions || [],
        linePrice,
        priceOverride: hasExplicitOverride ? priceOverride : null,
        overridePriceCents: hasExplicitOverride && Number.isFinite(Number(item.overridePriceCents))
            ? Math.round(Number(item.overridePriceCents))
            : null,
        overrideAt: item.overrideAt || null,
        overrideByUserId: item.overrideByUserId || null,
        overrideReason: item.overrideReason || null,
        // Preserve the backend base price when an override is active.
        priceOverridden: false,
        overriddenPrice: null,
        formulaLinePrice: Number.isFinite(baseOverrideCents)
            ? baseOverrideCents / 100
            : linePrice,
        priceBreakdown: item.priceBreakdown,
        displayOrder: item.displayOrder ?? idx,
        description: item.description ?? null,
        notes: (item.specsJson as any)?.notes || undefined,
        productOptions: (item as any).productOptions || (item as any).product?.optionsJson || [],
        requiresDesign: typeof item.requiresDesign === "boolean" ? item.requiresDesign : undefined,
        requiresPrepress: typeof item.requiresPrepress === "boolean" ? item.requiresPrepress : null,
        requiresProofApproval: typeof item.requiresProofApproval === "boolean" ? item.requiresProofApproval : null,
    };
}

function savedLineBaseline(quote: QuoteWithRelations, submitted: readonly QuoteLineItemDraft[]): QuoteLineItemDraft[] {
    return submitted.map((line, index) => {
        const saved = quote.lineItems?.find(item => item.id === line.id);
        return saved ? { ...mapQuoteApiLineItemToDraft(saved, index), tempId: line.tempId } : line;
    });
}

/** Use the identities acknowledged by the create transaction, independent of readback order. */
export function reconcileCreatedQuoteLines(
    quote: QuoteWithRelations,
    submitted: readonly QuoteLineItemDraft[],
    created: readonly { clientKey: string; id: string }[],
): QuoteLineSaveReconciliation {
    const createdIds = new Map(created.map(item => [item.clientKey, item.id]));
    const adopted = submitted.map(line => ({ ...line, id: createdIds.get(getStableLineItemKey(line)) ?? line.id }));
    const persistedIds = new Set(quote.lineItems?.map(line => line.id));
    if (createdIds.size !== created.length || new Set(adopted.map(line => line.id)).size !== adopted.length ||
        adopted.some(line => !line.id || !persistedIds.has(line.id))) {
        throw new Error("The server did not confirm every new line identity. Reload the saved Quote before saving again.");
    }
    const ids = new Map(submitted.map((line, index) => [getStableLineItemKey(line), adopted[index].id]));
    return {
        getSavedLines: () => savedLineBaseline(quote, adopted),
        reconcileCurrentLines: current => current.map(line => ({ ...line, id: ids.get(getStableLineItemKey(line)) ?? line.id })),
    };
}

/** The transaction acknowledges submitted lines while newer edits remain in the current draft. */
export function reconcileUpdatedQuoteLines(
    receipt: QuoteEditorSaveReceipt,
    submitted: readonly QuoteLineItemDraft[],
    expectedCreatedLineKeys: readonly string[],
): QuoteLineSaveReconciliation {
    const { quote } = receipt;
    if (!quote || !Number.isSafeInteger(quote.revision)) {
        throw new Error("The server did not confirm the persisted Quote revision.");
    }
    const createdIds = new Map((receipt.created ?? []).map(item => [item.clientKey, item.id]));
    if (expectedCreatedLineKeys.some(key => !createdIds.get(key) ||
        !quote.lineItems?.some(saved => saved.id === createdIds.get(key)))) {
        throw new Error("The server did not confirm every added line. Your work is retained; reload the saved Quote before retrying.");
    }
    const acknowledged = submitted.map(line => ({
        ...line,
        id: line.id ?? createdIds.get(getStableLineItemKey(line)),
        status: line.status === "canceled" ? "canceled" as const : "active" as const,
    }));
    return {
        getSavedLines: () => savedLineBaseline(quote, acknowledged),
        reconcileCurrentLines: current => current.map(line => {
            const key = getStableLineItemKey(line);
            const id = line.id ?? createdIds.get(key);
            const submittedLine = submitted.find(item => getStableLineItemKey(item) === key);
            const saved = quote.lineItems?.find(item => item.id === id);
            // Canonical pricing and options apply only when this row has no newer draft edits.
            return saved && submittedLine && editorSemanticEqual(line, submittedLine)
                ? { ...mapQuoteApiLineItemToDraft(saved, line.displayOrder ?? 0), tempId: line.tempId }
                : { ...line, id };
        }),
    };
}
