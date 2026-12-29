/**
 * Tests for formula variable resolution and function detection in PricingService.
 *
 * Covers:
 * - Lowercase variables (w, h, q, sqft, p, base_price) resolve correctly
 * - Uppercase bracket-style variables [W], [H], [Q] produce a helpful error
 * - Math.ceil / Math.round / Math.max produce a helpful "use ceil() instead" error
 * - ceil(...) evaluates correctly
 */

import { describe, expect, test } from "@jest/globals";
import { evaluatePricingPreviewFromTree } from "../PricingService";

// Minimal valid tree for evaluatePricingPreviewFromTree.
// Uses the optionTreeV2Schema-compatible structure (nodes as Record<id, node>,
// schemaVersion: 2, required node fields: id, kind, label).
function makeTree(formula?: string, metaOverrides?: Record<string, unknown>) {
  return {
    schemaVersion: 2 as const,
    rootNodeIds: ["root"],
    nodes: {
      root: {
        id: "root",
        kind: "question" as const,
        label: "Root",
        input: { type: "boolean" as const },
      },
    },
    meta: {
      pricingV2: {
        base: {
          perSqftCents: 100, // $1.00/sqft
        },
      },
      ...(metaOverrides ?? {}),
      ...(formula !== undefined ? { pricingFormula: formula } : {}),
    },
  };
}

describe("PricingService formula evaluation", () => {
  // Helper: evaluate with formula override and return result or catch error
  function runFormula(formula: string, w = 24, h = 36, q = 1) {
    return evaluatePricingPreviewFromTree({
      treeJson: makeTree(),
      widthIn: w,
      heightIn: h,
      quantity: q,
      pricingFormulaOverride: formula,
      debug: true,
    });
  }

  function runFormulaExpectError(formula: string, w = 24, h = 36, q = 1): any {
    try {
      runFormula(formula, w, h, q);
      return null; // no error thrown
    } catch (e: any) {
      return e;
    }
  }

  test("lowercase variable w resolves to ordered width", () => {
    const result = runFormula("w");
    expect(result.unitPrice).toBeCloseTo(24, 1);
  });

  test("lowercase variable h resolves to ordered height", () => {
    const result = runFormula("h");
    expect(result.unitPrice).toBeCloseTo(36, 1);
  });

  test("lowercase variable q resolves to quantity", () => {
    // Formula "q" contains the token q, so it's treated as a totalPrice formula.
    // totalPrice = q = 5; unitPrice = totalPrice / quantity = 5/5 = 1
    const result = runFormula("q", 24, 36, 5);
    expect(result.totalPrice).toBeCloseTo(5, 1);
  });

  test("sqft variable resolves to (w*h)/144", () => {
    // 24x36 = 864 in^2 / 144 = 6 sqft
    const result = runFormula("sqft");
    expect(result.unitPrice).toBeCloseTo(6, 2);
  });

  test("p variable resolves to base_price rate (per sqft rate)", () => {
    // $1.00/sqft => p = 1.0
    const result = runFormula("p");
    expect(result.unitPrice).toBeCloseTo(1.0, 2);
  });

  test("base_price alias resolves same as p", () => {
    const result = runFormula("base_price");
    expect(result.unitPrice).toBeCloseTo(1.0, 2);
  });

  test("working formula: ceil(((w + 0.25) * (h + 0.25)) * q / 144) * base_price", () => {
    // (24.25 * 36.25) * 1 / 144 = 6.0977... => ceil = 7
    // 7 * 1.0 = $7.00
    const result = runFormula("ceil(((w + 0.25) * (h + 0.25)) * q / 144) * base_price");
    expect(result.totalPrice).toBeCloseTo(7.0, 1);
  });

  test("ceil() function evaluates correctly", () => {
    // ceil(6.1) = 7
    const result = runFormula("ceil(6.1)");
    expect(result.unitPrice).toBeCloseTo(7.0, 1);
  });

  test("sqft * p * q produces total price for formula", () => {
    // sqft=6, p=1.0, q=2 => 12
    const result = runFormula("sqft * p * q", 24, 36, 2);
    expect(result.totalPrice).toBeCloseTo(12.0, 1);
  });

  test("roll_nesting_billable_sqft prices on billing layout and exposes physical consumption debug", () => {
    const result = evaluatePricingPreviewFromTree({
      treeJson: makeTree(undefined, {
        formulaVariables: {
          printable_width: 50,
          piece_allowance_x: 0.25,
          piece_allowance_y: 0.25,
          registration_waste: 4,
          billing_width_increment: 12,
          billing_length_increment: 12,
          allow_rotation: 0,
        },
      }),
      widthIn: 4,
      heightIn: 4,
      quantity: 100,
      pricingFormulaOverride:
        "roll_nesting_billable_sqft(w, h, q, printable_width, piece_allowance_x, piece_allowance_y, billing_width_increment, billing_length_increment) * base_price",
      debug: true,
    });

    expect(result.totalPrice).toBeCloseTo(16, 4);
    expect(result.debug?.rollLayout).toEqual(expect.objectContaining({
      billableSqft: 16,
      actualConsumedLinearFeet: 3.875,
    }));
  });

  test.each([
    [4, 4, 1, 20, 25],
    [4, 4, 34, 40, 50],
    [47, 12, 1, 20, 25],
    [47, 12.01, 1, 40, 50],
    [60, 10, 1, 100, 125],
  ])("48-inch full-width roll rates for %sx%s, qty %s", (widthIn, heightIn, quantity, single, double) => {
    const layout = {
      printable_width: 48, billing_width_increment: 48, billing_length_increment: 12,
      piece_allowance_x: 0.25, piece_allowance_y: 0.25, allow_rotation: 1,
    };
    for (const [rate, expected] of [[5, single], [6.25, double]]) {
      const result = evaluatePricingPreviewFromTree({
        treeJson: makeTree(undefined, { pricingV2: { base: { perSqftCents: rate * 100 } }, formulaVariables: layout }),
        widthIn, heightIn, quantity,
        pricingFormulaOverride: "billed_linear_feet * printable_width / 12 * base_price",
        debug: true,
      });
      expect(result.totalPrice).toBe(expected);
      expect(result.debug?.rollLayout?.billingPanelWidthIn).toBe(48);
    }
  });

  describe("configured roll pricing with one finishing choice", () => {
    const widthConfig = { printable_width: 48, billing_width_increment: 48, billing_length_increment: 1,
      allow_rotation: 1, minimum_billable_linear_feet: 1, linear_foot_rate: 20 };
    const tree = {
      ...makeTree(undefined, { formulaVariables: widthConfig }),
      rootNodeIds: ["layers", "finish"],
      nodes: {
        layers: { id: "layers", kind: "question", label: "Print layers", input: { type: "select", selectionKey: "layers" },
          choices: [{ value: "single", label: "Single Layer" }, { value: "double", label: "Double Layer" }] },
        finish: { id: "finish", kind: "question", label: "Finishing", input: { type: "select", selectionKey: "finish" },
          choices: [{ value: "none", label: "None" },
            { value: "underlaminate", label: "Underlaminate", pricingImpact: [{ mode: "addPercent", percent: 10, basis: "base" }] },
            { value: "mount", label: "Mounting", pricingImpact: [{ mode: "addPercent", percent: 20, basis: "base" }] },
            { value: "mount_roll", label: "Roll Mounting", pricingImpact: [{ mode: "addPerUnit", centsPerUnit: 400, unit: "perBilledRollFoot" }] },
            { value: "mount_area", label: "Finished Area Mounting", pricingImpact: [{ mode: "addPerSqft", amountCents: 100 }] }] },
      },
      pricingMatrix: { dimensions: ["layers"], rows: [
        { id: "single-rate", when: { layers: "single" }, variables: { linear_foot_rate: 20, allow_tiling: 1, tile_direction: 1 } },
        { id: "double-rate", when: { layers: "double" }, variables: { linear_foot_rate: 25 } },
      ] },
    };
    const price = (widthIn: number, heightIn: number, layers: string, finish: string | string[] = "none", formulaVariables?: Record<string, number>) =>
      evaluatePricingPreviewFromTree({ treeJson: tree, widthIn, heightIn, quantity: 1, formulaVariables,
        pricingFormulaOverride: "max(minimum_billable_linear_feet, billed_linear_feet) * linear_foot_rate",
        pbv2ExplicitSelections: { layers: { value: layers }, finish: { value: finish } }, debug: true });

    test.each([{ layers: "single", minimum: 20, tiledPrice: 320 }, { layers: "double", minimum: 25, tiledPrice: 400 }])("$layers uses the selected rate and one-foot minimum", ({ layers, minimum, tiledPrice }) => {
      expect(price(4, 4, layers).totalPrice).toBe(minimum);
      const tiled = price(56, 95.2, layers);
      expect(tiled.totalPrice).toBe(tiledPrice);
      expect(tiled.debug?.rollLayout).toMatchObject({ finishedWidthIn: 56, finishedHeightIn: 95.2, orientation: "normal",
        billingLengthIn: 192, tiling: { panelsPerPiece: 2, quantity: 1, direction: "vertical" } });
    });

    test("prices mounting by billed roll footage and preserves explicitly configured finished-area charges", () => {
      const tiled = price(56, 95.2, "double", "mount_roll");
      expect(tiled.breakdown).toMatchObject({ basePrice: 400, optionsPrice: 64 });
      expect(tiled.totalPrice).toBe(464);
      expect(price(56, 95.2, "double", "mount_area").breakdown.optionsPrice).toBe(37.02);

      const intact = price(48, 12, "double", "mount_roll", { registration_waste: 1 });
      expect(intact.debug?.rollLayout).toMatchObject({ billingLengthIn: 12, materialBilledLengthIn: 13 });
      expect(intact.breakdown).toMatchObject({ basePrice: 25, optionsPrice: 4.33 });
    });

    test("uses the product's explicit seam direction and overlap", () => {
      const tiled = price(56, 95.2, "double", "none", { tile_direction: 1, tile_overlap: 0 });
      expect(tiled.debug?.rollLayout).toMatchObject({ billingLengthIn: 112,
        tiling: { direction: "horizontal", overlapIn: 0 } });
    });

    test("percent finishes use the selected print base and cannot be applied together", () => {
      expect(price(4, 4, "single", "underlaminate").totalPrice).toBe(22);
      expect(price(4, 4, "double", "underlaminate").totalPrice).toBe(27.5);
      expect(price(4, 4, "double", "mount").totalPrice).toBe(30);
      expect(price(4, 4, "double", ["underlaminate", "mount"]).breakdown.optionsPrice).toBe(0);
    });

    test("a product prohibition wins over a pricing matrix row", () => {
      expect(() => price(56, 96, "single", "none", { allow_tiling: 0 })).toThrow("Tiling is disabled for this product.");
    });
  });

  test("Math.ceil produces helpful unsupported-function error", () => {
    const err = runFormulaExpectError("Math.ceil(sqft * q) * p");
    expect(err).not.toBeNull();
    expect(err.code).toBe("PBV2_FORMULA_ERROR");
    expect(Array.isArray(err.details)).toBe(true);
    const detail = err.details[0];
    expect(detail.code).toBe("PBV2_FORMULA_JS_MATH_UNSUPPORTED");
    expect(detail.message.toLowerCase()).toContain("math.ceil");
    expect(detail.message.toLowerCase()).toContain("use ceil");
  });

  test("Math.round produces helpful unsupported-function error", () => {
    const err = runFormulaExpectError("Math.round(sqft) * p");
    expect(err).not.toBeNull();
    expect(err.code).toBe("PBV2_FORMULA_ERROR");
    const detail = err.details[0];
    expect(detail.code).toBe("PBV2_FORMULA_JS_MATH_UNSUPPORTED");
    expect(detail.message.toLowerCase()).toContain("math.round");
    expect(detail.message.toLowerCase()).toContain("use round");
  });

  test("Math.max produces helpful unsupported-function error", () => {
    const err = runFormulaExpectError("Math.max(sqft, 1) * p");
    expect(err).not.toBeNull();
    expect(err.code).toBe("PBV2_FORMULA_ERROR");
    const detail = err.details[0];
    expect(detail.code).toBe("PBV2_FORMULA_JS_MATH_UNSUPPORTED");
    expect(detail.message.toLowerCase()).toContain("math.max");
    expect(detail.message.toLowerCase()).toContain("use max");
  });

  test("bracket variable [W] produces a helpful error", () => {
    const err = runFormulaExpectError("[W] * [H] / 144 * q * p");
    expect(err).not.toBeNull();
    expect(err.code).toBe("PBV2_FORMULA_ERROR");
    const detail = err.details[0];
    expect(detail.code).toBe("PBV2_FORMULA_MISSING_VARIABLE");
    expect(detail.message.toLowerCase()).toContain("[w]");
    expect(detail.message.toLowerCase()).toContain("use w instead");
  });

  test("bracket variable [H] produces a helpful error", () => {
    const err = runFormulaExpectError("[H]");
    expect(err).not.toBeNull();
    expect(err.code).toBe("PBV2_FORMULA_ERROR");
    const detail = err.details.find((d: any) => d.message.toLowerCase().includes("[h]"));
    expect(detail).toBeDefined();
    expect(detail.message.toLowerCase()).toContain("use h instead");
  });

  test("bracket variable [Q] produces a helpful error", () => {
    const err = runFormulaExpectError("[Q]");
    expect(err).not.toBeNull();
    expect(err.code).toBe("PBV2_FORMULA_ERROR");
    const detail = err.details.find((d: any) => d.message.toLowerCase().includes("[q]"));
    expect(detail).toBeDefined();
    expect(detail.message.toLowerCase()).toContain("use q instead");
  });

  test("uppercase undefined variable W (no brackets) produces missing-variable error", () => {
    // mathjs will throw 'Undefined symbol W'
    const err = runFormulaExpectError("W * H / 144 * q * p");
    expect(err).not.toBeNull();
    expect(err.code).toBe("PBV2_FORMULA_ERROR");
  });

  test("formula error debug includes raw formula and variables", () => {
    const err = runFormulaExpectError("Math.ceil(sqft)");
    expect(err.debug?.formulaRaw).toBe("Math.ceil(sqft)");
    expect(err.debug?.variables).toBeDefined();
    expect(typeof err.debug?.variables?.w).toBe("number");
    expect(typeof err.debug?.variables?.h).toBe("number");
    expect(typeof err.debug?.variables?.q).toBe("number");
  });

  test("preview debug normalizes shippingConfig base weight and computes shipping weight", () => {
    const result = evaluatePricingPreviewFromTree({
      treeJson: makeTree(undefined, {
        shippingConfig: {
          baseWeight: 0.5,
          weightUnit: "lb",
          weightBasis: "per_item",
        },
      }),
      widthIn: 24,
      heightIn: 36,
      quantity: 2,
      pricingFormulaOverride: "sqft * base_price * q",
      debug: true,
    });

    expect(result.debug?.weight?.baseWeightSource).toBe("shippingConfig.baseWeight");
    expect(result.debug?.weight?.baseWeightOz).toBeCloseTo(8, 4);
    expect(result.debug?.weight?.computedShippingWeightOz).toBeCloseTo(16, 4);
    expect(result.debug?.weight?.warningCode).toBeUndefined();
  });

  test("formula error debug still includes weight debug details", () => {
    try {
      evaluatePricingPreviewFromTree({
        treeJson: makeTree(undefined, {
          shippingConfig: {
            baseWeight: 1,
            weightUnit: "oz",
            weightBasis: "per_order",
          },
        }),
        widthIn: 24,
        heightIn: 36,
        quantity: 1,
        pricingFormulaOverride: "Math.ceil(sqft)",
        debug: true,
      });
      throw new Error("Expected formula error");
    } catch (error: any) {
      expect(error.code).toBe("PBV2_FORMULA_ERROR");
      expect(error.debug?.weight?.baseWeightOz).toBeCloseTo(1, 4);
      expect(error.debug?.weight?.computedShippingWeightOz).toBeCloseTo(1, 4);
    }
  });
});
