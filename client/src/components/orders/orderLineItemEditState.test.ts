import { describe, expect, it } from "@jest/globals";
import { buildLineItemOptionSummaryChips } from "@shared/lineItemOptionSelections";
import {
  buildOrderLineItemDuplicatePayload,
  buildOrderLinePricingChanges,
  buildProductReplacementDraft,
  buildSavedSnapshotAfterLineItemSave,
  changedWorkflowRequirements,
  hydrateExpandedOrderLineItemOptionState,
  hydratePersistedOrderLineItemOptionSelections,
  hydratePersistedArtworkSideIntent,
  mergeArtworkSideIntentIntoSpecs,
  hasOrderLineItemDraftChanges,
  mergeLineItemPatchSafely,
  reconcileLineItemListSafely,
  resolveLineItemDisplayPriceCents,
  type OrderLineItemSavedSnapshot,
} from "./orderLineItemEditState";

const savedSnapshot: OrderLineItemSavedSnapshot = {
  productId: "prod-old",
  productVariantId: null,
  pbv2TreeVersionId: "tree-old",
  width: 12,
  height: 24,
  quantity: 2,
  notes: "",
  productionNotes: "",
  requiresDesign: false,
  requiresPrepress: true,
  requiresProofApproval: false,
  optionSelections: {},
  optionSelectionsV2: {},
  useSameArtworkBothSides: false,
  totalPrice: 100,
};

describe("order line item edit state", () => {
  it("builds a safe duplicate payload with PBV2 selections and commercial state", () => {
    const payload = buildOrderLineItemDuplicatePayload({
      id: "11111111-1111-4111-8111-111111111111",
      orderId: "order-1",
      productId: "acm-product",
      productVariantId: "3mm",
      productType: "flat_sheet",
      description: "ACM panel",
      width: "96.00",
      height: "48.00",
      quantity: 2,
      unitPrice: "75.00",
      totalPrice: "150.00",
      sortOrder: 3,
      requiresDesign: true,
      requiresPrepress: true,
      requiresProofApproval: true,
      productionNotes: "Route carefully",
      workflowState: "in_prepress",
      status: "in_production",
      approvedProofVersionId: "proof-1",
      productionJobId: "job-1",
      inventoryReservationId: "reservation-1",
      optionSelectionsJson: {
        schemaVersion: 2,
        selected: { thickness: { value: "3mm" }, print_sides: { value: "single_sided" } },
      },
      specsJson: {
        customerNotes: "Keep this",
        artworkSideAssignment: { frontFileId: "file-1", useSameArtworkBothSides: true },
      },
    });

    expect(payload.pbv2ExplicitSelections).toEqual({
      thickness: { value: "3mm" },
      print_sides: { value: "single_sided" },
    });
    expect(payload.specsJson).toEqual({ customerNotes: "Keep this" });
    expect(payload).toMatchObject({
      duplicateSourceLineItemId: "11111111-1111-4111-8111-111111111111",
      productId: "acm-product",
      width: 96,
      height: 48,
      quantity: 2,
      requiresDesign: true,
      requiresPrepress: true,
      requiresProofApproval: true,
      productionNotes: "Route carefully",
      sortOrder: 4,
    });
    expect(payload).not.toHaveProperty("status");
    expect(payload).not.toHaveProperty("workflowState");
    expect(payload).not.toHaveProperty("approvedProofVersionId");
    expect(payload).not.toHaveProperty("productionJobId");
    expect(payload).not.toHaveProperty("inventoryReservationId");
  });

  it("preserves price override inputs on a duplicated line", () => {
    const payload = buildOrderLineItemDuplicatePayload({
      id: "22222222-2222-4222-8222-222222222222",
      orderId: "order-1",
      productId: "acm-product",
      description: "ACM panel",
      width: "48.00",
      height: "24.00",
      quantity: 2,
      unitPrice: "40.00",
      totalPrice: "80.00",
      hasPriceOverride: true,
      baseCalculatedTotalCents: 10000,
      effectiveTotalCents: 8000,
      priceOverrideMode: "override_unit_after_margin",
      priceOverrideValueCents: 4000,
    });

    expect(payload).toMatchObject({
      priceOverrideMode: "override_unit_after_margin",
      priceOverrideValueCents: 4000,
      overridePriceCents: 8000,
    });
  });

  it("hydrates persisted PBV2 selections without replacing them with product defaults", () => {
    const hydrated = hydratePersistedOrderLineItemOptionSelections({
      optionSelectionsJson: { selected: { printSides: { value: "double", label: "Double-Sided" } } },
      selectedOptions: [{ optionId: "printSides", optionName: "Print Sides", value: "double" }],
    });

    expect(hydrated.optionSelectionsV2.selected.printSides).toEqual({ value: "double", label: "Double-Sided" });
    expect(hydrated.optionSelections.printSides.value).toBe("double");

    const single = hydratePersistedOrderLineItemOptionSelections({
      optionSelectionsJson: { schemaVersion: 2, selected: { printSides: { value: "single", label: "Single-Sided" } } },
    });
    expect(single.optionSelectionsV2.selected.printSides).toEqual({ value: "single", label: "Single-Sided" });

    const snapshotOnly = hydratePersistedOrderLineItemOptionSelections({
      pbv2SnapshotJson: { selections: { printSides: { value: "double" } } },
    });
    expect(snapshotOnly.optionSelectionsV2.selected.printSides).toEqual({ value: "double" });

    const evaluatedOptionsOnly = hydratePersistedOrderLineItemOptionSelections({
      selectedOptions: [{ optionId: "printSides", optionName: "Print Sides", value: "double", selectedLabel: "Double-Sided" }],
    });
    expect(evaluatedOptionsOnly.optionSelectionsV2.selected.printSides).toEqual({ value: "double", label: "Double-Sided" });

    const mergedPersistedSources = hydratePersistedOrderLineItemOptionSelections({
      optionSelectionsJson: { schemaVersion: 2, selected: { thickness: { value: "4mm" } } },
      pbv2SnapshotJson: { selections: { printSides: { value: "double" }, thickness: { value: "10mm" } } },
    });
    expect(mergedPersistedSources.optionSelectionsV2.selected).toEqual({
      thickness: { value: "4mm" },
      printSides: { value: "double" },
    });

    const staleEvaluatedSelection = hydratePersistedOrderLineItemOptionSelections({
      optionSelectionsJson: { schemaVersion: 2, selected: { printSides: { value: "double", label: "Double-Sided" } } },
      selectedOptions: [{ optionId: "printSides", optionName: "Print Sides", value: "single", selectedLabel: "Single-Sided" }],
    });
    expect(staleEvaluatedSelection.optionSelectionsV2.selected.printSides?.value).toBe("double");
    expect(staleEvaluatedSelection.optionSelections.printSides?.value).toBe("double");

    const stableIdAlias = hydratePersistedOrderLineItemOptionSelections({
      optionSelectionsJson: { schemaVersion: 2, selected: { print_side: { value: "double_sided" } } },
      selectedOptions: [{ optionId: "node-print-sides", optionName: "Print Sides", value: "single_sided" }],
      pbv2SnapshotJson: {
        treeJson: {
          nodes: {
            "node-print-sides": {
              id: "node-print-sides",
              label: "Print Sides",
              input: { selectionKey: "print_side" },
            },
          },
        },
      },
    });
    expect(stableIdAlias.optionSelections.print_side?.value).toBe("double_sided");
    expect(stableIdAlias.optionSelections["node-print-sides"]?.value).toBe("double_sided");
  });

  it("hydrates saved PBV2 values against the live tree and defaults only missing keys", () => {
    const tree = {
      schemaVersion: 2,
      rootNodeIds: ["sides", "grommets"],
      nodes: {
        sides: {
          id: "sides",
          kind: "question",
          label: "Print Sides",
          input: { type: "select", selectionKey: "print_sides", defaultValue: "single" },
          choices: [{ value: "single", label: "Single-Sided" }, { value: "double", label: "Double-Sided" }],
        },
        grommets: {
          id: "grommets",
          kind: "question",
          label: "Grommet Placement",
          input: { type: "select", selectionKey: "grommet_placement", defaultValue: "none" },
          choices: [{ value: "none", label: "None" }, { value: "corners", label: "Corners" }],
        },
      },
      edges: [],
    } as any;
    const hydrated = hydratePersistedOrderLineItemOptionSelections({
      optionSelectionsJson: { schemaVersion: 2, selected: { print_sides: { value: "double" } } },
    }, tree);

    expect(hydrated.optionSelectionsV2.selected.print_sides.value).toBe("double");
    expect(hydrated.optionSelectionsV2.selected.grommet_placement.value).toBe("none");
    expect(hydrated.optionSelections.print_sides.value).toBe("double");
    expect(hydrated.optionSelections.grommet_placement.value).toBe("none");
  });

  it("converts saved PBV2 choice IDs into the values expected by editor dropdowns", () => {
    const tree = {
      schemaVersion: 2,
      rootNodeIds: ["thickness", "sides", "contour"],
      nodes: {
        thickness: {
          id: "thickness",
          kind: "question",
          label: "Thickness",
          input: { type: "select", selectionKey: "thickness", defaultValue: "4mm" },
          choices: [
            { id: "choice_1", value: "4mm", label: "4mm" },
            { id: "choice_2", value: "10mm", label: "10mm" },
          ],
        },
        sides: {
          id: "sides",
          kind: "question",
          label: "Print Sides",
          input: { type: "select", selectionKey: "print_sides", defaultValue: "single_sided" },
          choices: [
            { value: "single_sided", label: "Single-Sided" },
            { value: "double_sided", label: "Double-Sided" },
          ],
        },
        contour: {
          id: "contour",
          kind: "question",
          label: "Contour Cutting",
          input: { type: "select", selectionKey: "contour_cutting", defaultValue: "no" },
          choices: [{ value: "no", label: "No" }, { value: "yes", label: "Yes" }],
        },
      },
      edges: [],
    } as any;
    const hydrated = hydratePersistedOrderLineItemOptionSelections({
      optionSelectionsJson: {
        schemaVersion: 2,
        selected: {
          thickness: { value: "choice_2" },
          print_sides: { value: "single_sided" },
          contour_cutting: { value: "yes" },
        },
      },
    }, tree);

    expect(hydrated.optionSelectionsV2.selected.thickness).toMatchObject({ value: "10mm", label: "10mm" });
    expect(hydrated.optionSelectionsV2.selected.print_sides).toMatchObject({ value: "single_sided", label: "Single-Sided" });
    expect(hydrated.optionSelectionsV2.selected.contour_cutting).toMatchObject({ value: "yes", label: "Yes" });
  });

  it("seeds expanded controls from the same saved selections as summary chips", () => {
    const tree = {
      schemaVersion: 2,
      rootNodeIds: ["thickness", "sides", "grommets", "contour"],
      nodes: {
        thickness: {
          id: "thickness",
          kind: "question",
          label: "Thickness",
          input: { type: "select", selectionKey: "thickness", defaultValue: "4mm" },
          choices: [
            { id: "choice_1", value: "4mm", label: "4mm" },
            { id: "choice_2", value: "10mm", label: "10mm" },
          ],
        },
        sides: {
          id: "sides",
          kind: "question",
          label: "Print Sides",
          input: { type: "select", selectionKey: "print_sides", defaultValue: "double_sided" },
          choices: [
            { value: "single_sided", label: "Single-Sided" },
            { value: "double_sided", label: "Double-Sided" },
          ],
        },
        grommets: {
          id: "grommets",
          kind: "question",
          label: "Grommet Placement",
          input: { type: "select", selectionKey: "grommet_placement", defaultValue: "none" },
          choices: [
            { id: "choice_1", value: "none", label: "None" },
            { id: "choice_2", value: "every_2_feet", label: "Every 2 Feet" },
          ],
        },
        contour: {
          id: "contour",
          kind: "question",
          label: "Contour Cutting",
          input: { type: "select", selectionKey: "contour_cutting", defaultValue: "no" },
          choices: [
            { value: "no", label: "No" },
            { value: "yes", label: "Yes" },
          ],
        },
      },
      edges: [],
    } as any;
    const lineItem = {
      optionSelectionsJson: {
        schemaVersion: 2,
        selected: {
          thickness: { value: "choice_2" },
          print_sides: { value: "single_sided" },
          grommet_placement: { value: "choice_2" },
          contour_cutting: { value: "yes" },
        },
      },
    };

    const summary = buildLineItemOptionSummaryChips(lineItem, tree, 4);
    const editor = hydrateExpandedOrderLineItemOptionState(lineItem, tree);

    expect(summary.chips).toEqual([
      "10mm",
      "Single-Sided",
      "Every 2 Feet",
      "Contour Cutting: Yes",
    ]);
    expect(Object.fromEntries(
      Object.entries(editor.optionSelectionsV2.selected).map(([key, entry]) => [key, entry.value]),
    )).toEqual({
      thickness: "10mm",
      print_sides: "single_sided",
      grommet_placement: "every_2_feet",
      contour_cutting: "yes",
    });
    expect(editor.hasPersistedSelections).toBe(true);
    expect(editor.optionSelectionsV2.selected.thickness.value).not.toBe("4mm");
    expect(editor.optionSelectionsV2.selected.grommet_placement.value).not.toBe("none");
    expect(editor.optionSelectionsV2.selected.contour_cutting.value).not.toBe("no");
  });

  it("treats matching persisted V2 selections as clean and a changed side as dirty", () => {
    const persisted = hydratePersistedOrderLineItemOptionSelections({
      optionSelectionsJson: { selected: { printSides: { value: "double" } } },
    });
    const saved = { ...savedSnapshot, optionSelectionsV2: persisted.optionSelectionsV2.selected };
    const baseDraft = {
      ...saved,
      optionSelections: persisted.optionSelections,
      optionSelectionsV2: persisted.optionSelectionsV2.selected,
      isPbv2Mode: true,
      designBriefDraftJson: "{}",
      savedDesignBriefJson: "{}",
    };

    expect(hasOrderLineItemDraftChanges(saved, baseDraft)).toBe(false);
    expect(hasOrderLineItemDraftChanges(saved, {
      ...baseDraft,
      optionSelectionsV2: { printSides: { value: "single" } },
    })).toBe(true);
  });

  it("hydrates and dirty-checks the persisted same-artwork intent", () => {
    const savedSpecs = mergeArtworkSideIntentIntoSpecs(
      { notes: "Keep me", artworkSideAssignment: { frontFileId: "file-1" } },
      true,
    );
    expect(savedSpecs).toEqual({
      notes: "Keep me",
      artworkSideAssignment: { frontFileId: "file-1", useSameArtworkBothSides: true },
    });
    const persisted = hydratePersistedArtworkSideIntent({
      specsJson: savedSpecs,
    });
    expect(persisted).toEqual({ useSameArtworkBothSides: true, hasExplicitValue: true });

    const saved = { ...savedSnapshot, useSameArtworkBothSides: true };
    const draft = {
      ...saved,
      isPbv2Mode: true,
      designBriefDraftJson: "{}",
      savedDesignBriefJson: "{}",
    };
    expect(hasOrderLineItemDraftChanges(saved, draft)).toBe(false);
    expect(hasOrderLineItemDraftChanges(saved, { ...draft, useSameArtworkBothSides: false })).toBe(true);
  });
  it("marks a product replacement dirty even when quantity and dimensions are unchanged", () => {
    expect(
      hasOrderLineItemDraftChanges(savedSnapshot, {
        productId: "prod-new",
        productVariantId: null,
        pbv2TreeVersionId: "tree-new",
        width: 12,
        height: 24,
        quantity: 2,
        notes: "",
        productionNotes: "",
        requiresDesign: false,
        requiresPrepress: true,
        requiresProofApproval: false,
        optionSelections: {},
        optionSelectionsV2: {},
        isPbv2Mode: false,
        designBriefDraftJson: "{}",
        savedDesignBriefJson: "{}",
      }),
    ).toBe(true);
  });

  it("builds a product replacement draft that clears old PBV2 snapshot state", () => {
    const replacement = buildProductReplacementDraft({
      product: {
        id: "prod-new",
        name: "New Product",
        requiresDesign: true,
        requiresPrepress: false,
        requiresProofApproval: true,
        requiresProductionJob: true,
        pbv2ActiveTreeVersionId: null,
        requiresDimensions: false,
        pricingMode: "fee",
      },
      activeTree: null,
      orderId: "order-1",
      currentQuantity: 4,
    });

    expect(replacement.productId).toBe("prod-new");
    expect(replacement.productVariantId).toBeNull();
    expect(replacement.quantity).toBe(4);
    expect(replacement.width).toBe("0");
    expect(replacement.height).toBe("0");
    expect(replacement.optionSelections).toEqual({});
    expect(replacement.optionSelectionsV2).toEqual({ schemaVersion: 2, selected: {} });
    expect(replacement.pbv2SnapshotJson).toBeNull();
    expect(replacement.computedTotal).toBeNull();
    expect(replacement.computedTotalQty).toBeNull();
  });

  it("adopts the authoritative saved line item as the clean baseline after replacement save", () => {
    const adopted = buildSavedSnapshotAfterLineItemSave({
      savedLineItem: {
        productId: "prod-new",
        productVariantId: null,
        pbv2TreeVersionId: "tree-new",
        totalPrice: "250.50",
      },
      fallback: {
        ...savedSnapshot,
        productId: "prod-new",
        pbv2TreeVersionId: "tree-draft",
        totalPrice: 200,
      },
    });

    expect(adopted.productId).toBe("prod-new");
    expect(adopted.productVariantId).toBeNull();
    expect(adopted.pbv2TreeVersionId).toBe("tree-new");
    expect(adopted.totalPrice).toBe(250.5);

    expect(
      hasOrderLineItemDraftChanges(adopted, {
        productId: "prod-new",
        productVariantId: null,
        pbv2TreeVersionId: "tree-new",
        width: adopted.width,
        height: adopted.height,
        quantity: adopted.quantity,
        notes: adopted.notes,
        productionNotes: adopted.productionNotes,
        requiresDesign: adopted.requiresDesign,
        requiresPrepress: adopted.requiresPrepress,
        requiresProofApproval: adopted.requiresProofApproval,
        optionSelections: adopted.optionSelections,
        optionSelectionsV2: adopted.optionSelectionsV2,
        useSameArtworkBothSides: adopted.useSameArtworkBothSides,
        isPbv2Mode: true,
        designBriefDraftJson: "{}",
        savedDesignBriefJson: "{}",
      }),
    ).toBe(false);
  });

  it("uses saved physical size, quantity, options, and exact total for a replaced line summary", () => {
    const adopted = buildSavedSnapshotAfterLineItemSave({
      savedLineItem: {
        productId: "yard-product", pbv2TreeVersionId: "yard-tree",
        width: "24.00", height: "18.00", quantity: 28,
        optionSelectionsJson: { schemaVersion: 2, selected: { finish: { value: "standard" } } },
        unitPrice: "5.89", totalPrice: "165.00",
      },
      fallback: { ...savedSnapshot, productId: "yard-product", width: 1, height: 1, quantity: 28 },
    });
    expect(adopted).toMatchObject({
      productId: "yard-product", pbv2TreeVersionId: "yard-tree",
      width: 24, height: 18, quantity: 28, totalPrice: 165,
      optionSelectionsV2: { finish: { value: "standard" } },
    });
    expect(resolveLineItemDisplayPriceCents({
      quantity: 28, unitPrice: "5.89", totalPrice: "165.00",
      overridePriceCents: 16500, hasPriceOverride: true,
    })).toBe(16500);
  });

  it("preserves pricing/display fields when an attachment-only patch has no pricing fields", () => {
    const existing = {
      id: "li-1",
      quantity: 2,
      unitPrice: "50.00",
      totalPrice: "100.00",
      baseCalculatedTotalCents: 10000,
      effectiveTotalCents: 10000,
      hasPriceOverride: false,
      pbv2SnapshotJson: { pricing: { totalCents: 10000 } },
    };

    const merged = mergeLineItemPatchSafely(existing as any, {
      id: "li-1",
      attachments: [{ id: "file-1" }],
      updatedAt: "2026-05-31T22:00:00.000Z",
    } as any, { patchKind: "attachment" });

    expect(merged.attachments).toHaveLength(1);
    expect(merged.totalPrice).toBe("100.00");
    expect(merged.effectiveTotalCents).toBe(10000);
    expect(resolveLineItemDisplayPriceCents(merged)).toBe(10000);
  });

  it("does not let product-list reconciliation reset an existing priced row to zero", () => {
    const existingRows: any[] = [
      {
        id: "li-1",
        quantity: 2,
        totalPrice: "100.00",
        effectiveTotalCents: 10000,
        unitPrice: "50.00",
      },
    ];

    const nextRows = reconcileLineItemListSafely(existingRows, [
      { id: "li-1", quantity: 2, totalPrice: "0.00", unitPrice: "0.00" },
      { id: "li-2", quantity: 1, totalPrice: "25.00", unitPrice: "25.00" },
    ], { patchKind: "product_add", preserveLocalDrafts: false });

    expect(nextRows).toHaveLength(2);
    expect(nextRows[0].totalPrice).toBe("100.00");
    expect(resolveLineItemDisplayPriceCents(nextRows[0])).toBe(10000);
    expect(resolveLineItemDisplayPriceCents(nextRows[1])).toBe(2500);
  });

  it("allows an explicit pricing result of zero to replace a previous non-zero price", () => {
    const merged = mergeLineItemPatchSafely(
      { id: "li-1", quantity: 1, totalPrice: "100.00", effectiveTotalCents: 10000 },
      { id: "li-1", quantity: 1, totalPrice: "0.00", effectiveTotalCents: 0 } as any,
      { patchKind: "hydration" },
    );

    expect(merged.totalPrice).toBe("0.00");
    expect(resolveLineItemDisplayPriceCents(merged)).toBe(0);
  });

  it("keeps visible totals compatible through attachment, product add, override revert, and attachment removal", () => {
    let rows: any[] = [
      {
        id: "li-1",
        quantity: 3,
        unitPrice: "40.00",
        totalPrice: "120.00",
        baseCalculatedTotalCents: 12000,
        effectiveTotalCents: 12000,
        hasPriceOverride: false,
      },
    ];

    const initialTotal = resolveLineItemDisplayPriceCents(rows[0]);
    expect(initialTotal).toBe(12000);

    rows = reconcileLineItemListSafely(rows, [
      { id: "li-1", attachments: [{ id: "file-1" }], totalPrice: "0.00" } as any,
    ], { patchKind: "attachment", preserveLocalDrafts: false });
    expect(resolveLineItemDisplayPriceCents(rows[0])).toBe(initialTotal);

    rows = reconcileLineItemListSafely(rows, [
      { id: "li-1", totalPrice: "0.00" },
      { id: "li-2", quantity: 1, unitPrice: "15.00", totalPrice: "15.00" },
    ], { patchKind: "product_add", preserveLocalDrafts: false });
    expect(resolveLineItemDisplayPriceCents(rows[0])).toBe(initialTotal);

    rows = reconcileLineItemListSafely(rows, [
      {
        ...rows[0],
        hasPriceOverride: true,
        priceOverrideMode: "override_total_after_margin",
        priceOverrideValueCents: 9900,
        overridePriceCents: 9900,
        effectiveTotalCents: 9900,
        totalPrice: "99.00",
      },
      rows[1],
    ], { patchKind: "pricing", preserveLocalDrafts: false });
    expect(resolveLineItemDisplayPriceCents(rows[0])).toBe(9900);

    rows = reconcileLineItemListSafely(rows, [
      {
        ...rows[0],
        hasPriceOverride: false,
        priceOverrideMode: null,
        priceOverrideValueCents: null,
        overridePriceCents: null,
        effectiveTotalCents: 12000,
        totalPrice: "120.00",
      },
      rows[1],
    ], { patchKind: "pricing", preserveLocalDrafts: false });

    rows = reconcileLineItemListSafely(rows, [
      { id: "li-1", attachments: [], totalPrice: "0.00" } as any,
      rows[1],
    ], { patchKind: "attachment", preserveLocalDrafts: false });

    const visibleTotals = rows.map((row) => resolveLineItemDisplayPriceCents(row));
    expect(visibleTotals).toEqual([12000, 1500]);
    expect(visibleTotals.reduce((sum, cents) => sum + cents, 0)).toBe(13500);
  });
});

describe("order line pricing patch dimensions", () => {
  const draft = { ...savedSnapshot, width: 1, height: 1 };
  const options = { dimensionsRequired: false, pbv2: false, optionsEdited: false, legacySelectedOptions: [] };

  it("preserves the saved dimensions when the same flat-priced line has no dimension inputs", () => {
    expect(buildOrderLinePricingChanges(savedSnapshot, draft, options)).toEqual({});
  });

  it("includes edits to dimensions for a product with dimension inputs", () => {
    expect(buildOrderLinePricingChanges(savedSnapshot, { ...savedSnapshot, width: 15 }, {
      ...options, dimensionsRequired: true,
    })).toEqual({ width: 15 });
  });

  it.each([{ productId: "prod-new" }, { productVariantId: "new-variant" }])(
    "sends the explicit dimension reset for a replacement with no dimension inputs (%j)",
    (change) => {
      expect(buildOrderLinePricingChanges(savedSnapshot, { ...draft, ...change }, options)).toMatchObject({
        ...change, width: null, height: null,
      });
    },
  );
});

describe("workflow requirement payload", () => {
  const baseline = { requiresDesign: false, requiresPrepress: true, requiresProofApproval: false };
  it("sends only the changed requirement", () => {
    expect(changedWorkflowRequirements({ ...baseline, requiresPrepress: false }, baseline, false)).toEqual({ requiresPrepress: false });
  });
  it("sends the full selection for product changes", () => {
    expect(changedWorkflowRequirements(baseline, baseline, true)).toEqual(baseline);
  });
});
