import { expect, test } from "@jest/globals";
import { assertReviewedQuoteRevision, confirmIncrementalQuoteLineWrite } from "./quoteIncrementalWriteConfirmation";

test("incremental revision confirmation identifies a created ID separately from an existing one", () => {
    const before = { revision: 5, label: "Saved header", lineItems: [{ id: "untouched" }] };
    const readback = { ...before, revision: 8, lineItems: [{ id: "new" }, { id: "untouched", updatedAt: null }] };
    expect(confirmIncrementalQuoteLineWrite(before, readback, "new", 8)).toEqual({ revision: 8, createdLineId: "new" });
    expect(confirmIncrementalQuoteLineWrite(readback, { ...readback, revision: 9 }, "new", 9)).toEqual({
        revision: 9, createdLineId: null,
    });
});

test("the reviewed revision and ordered sibling readback are both required", () => {
    const lineItems = [{ id: "written" }, { id: "a" }, { id: "b" }];
    const before = { revision: 7, lineItems };
    expect(() => assertReviewedQuoteRevision(7, 7)).not.toThrow();
    expect(() => assertReviewedQuoteRevision(7, 8)).toThrow("Reload before saving your changes");
    expect(() => confirmIncrementalQuoteLineWrite(before, {
        revision: 8, lineItems: [lineItems[0], lineItems[2], lineItems[1]],
    }, "written", 8)).toThrow("Reload before saving the remaining changes");
});
