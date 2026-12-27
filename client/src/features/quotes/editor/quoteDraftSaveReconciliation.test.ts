import { expect, test } from "@jest/globals";
import type { QuoteWithRelations } from "@shared/schema";
import { reconcileCreatedQuoteLines, reconcileUpdatedQuoteLines } from "./quoteDraftSaveReconciliation";
import type { QuoteLineItemDraft } from "./types";

const submitted: QuoteLineItemDraft = {
    tempId: "temp-line", productId: "product", productName: "Panel", variantId: null, variantName: null,
    productType: "wide_roll", width: 12, height: 12, quantity: 1, specsJson: {}, selectedOptions: [],
    linePrice: 10, priceBreakdown: {}, displayOrder: 0, description: "Submitted",
};

const savedLine = {
    id: "confirmed", quoteId: "quote", productId: "product", productName: "Panel", productType: "wide_roll",
    width: "12", height: "12", quantity: 1, description: "Submitted", linePrice: "12.00", status: "active",
} as QuoteWithRelations["lineItems"][number];
const confirmed = { id: "quote", revision: 2, lineItems: [savedLine] } as QuoteWithRelations;

test("initial create reconciles line identity independently of the latest editable fields", () => {
    const result = reconcileCreatedQuoteLines(confirmed, [submitted], [{ clientKey: "temp-line", id: "confirmed" }]);
    expect(result.getSavedLines()).toMatchObject([{ id: "confirmed", tempId: "temp-line", linePrice: 12, description: "Submitted" }]);
    expect(result.reconcileCurrentLines([{ ...submitted, description: "Later" }])).toEqual([
        { ...submitted, id: "confirmed", description: "Later" },
    ]);
});

test("initial create matches identical products to their acknowledged identities after reordered readback", () => {
    const second = { ...submitted, tempId: "second", description: "Second" };
    const reversed = {
        ...confirmed,
        lineItems: [{ ...savedLine, id: "second-id", productId: second.productId, description: "Second" }, savedLine],
    };
    const result = reconcileCreatedQuoteLines(reversed, [submitted, second], [{ clientKey: "temp-line", id: "confirmed" }, { clientKey: "second", id: "second-id" }]);
    expect(result.reconcileCurrentLines([submitted, second])).toMatchObject([
        { tempId: "temp-line", id: "confirmed" },
        { tempId: "second", id: "second-id" },
    ]);
});

test("initial creation rejects an unconfirmed identity rather than using readback position", () => {
    expect(() => reconcileCreatedQuoteLines(confirmed, [submitted], [])).toThrow("did not confirm every new line identity");
});

test("a transactional acknowledgement must confirm each requested created line in the saved quote", () => {
    expect(() => reconcileUpdatedQuoteLines({
        quote: confirmed, changed: true, created: [{ clientKey: "temp-line", id: "absent" }],
    }, [submitted], ["temp-line"])).toThrow("did not confirm every added line");
});
