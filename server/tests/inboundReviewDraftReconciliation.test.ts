import { expect, test } from "@jest/globals";
import { inboundOrderReviewDraftPayloadSchema } from "@shared/inboundOrdersApi";
import { reconcileInboundReviewDraft } from "../services/inboundOrders/inboundReviewDraftReconciliation";

test("reconciles typed drafts deterministically from chronological field ownership", () => {
  const initial = inboundOrderReviewDraftPayloadSchema.parse({
    reviewedCustomerJson: {},
    reviewedOrderJson: { jobLabel: "Parsed label", poNumber: "PO-1" },
    reviewedArtworkJson: {},
  });
  const staff = inboundOrderReviewDraftPayloadSchema.parse({
    ...initial,
    reviewedOrderJson: { ...initial.reviewedOrderJson, jobLabel: null },
    reviewNotes: "Read by staff",
  });
  const refreshed = inboundOrderReviewDraftPayloadSchema.parse({
    ...initial,
    reviewedOrderJson: { ...initial.reviewedOrderJson, poNumber: "PO-2", jobLabel: "New parse label" },
    reviewedLineItemsJson: [{
      sourceLineItemIndex: 0, sourceText: "New evidence", productUnresolved: true, productionNotes: "Evidence note",
    }],
  });
  const history = [
    { snapshotVersion: 2, initializedFromParse: false, reviewedOrder: staff.reviewedOrderJson },
    { snapshotVersion: 1, initializedFromParse: true, reviewedOrder: initial.reviewedOrderJson },
  ];
  const expected = {
    ...refreshed,
    reviewedOrderJson: { ...refreshed.reviewedOrderJson, jobLabel: null },
    reviewNotes: staff.reviewNotes,
    reviewResolutionsJson: undefined,
  };
  expect(reconcileInboundReviewDraft(null, refreshed, [])).toBe(refreshed);
  const merged = reconcileInboundReviewDraft(staff, refreshed, history);
  expect(merged).toStrictEqual(expected);
  const repeatedHistory = [...history, { snapshotVersion: 3, initializedFromParse: true, reviewedOrder: merged.reviewedOrderJson }];
  expect(reconcileInboundReviewDraft(merged, refreshed, repeatedHistory)).toStrictEqual(expected);
  expect(history.map((snapshot) => snapshot.snapshotVersion)).toEqual([2, 1]);
  expect(refreshed.reviewedOrderJson.jobLabel).toBe("New parse label");
  expect(staff.reviewedOrderJson.poNumber).toBe("PO-1");
});
