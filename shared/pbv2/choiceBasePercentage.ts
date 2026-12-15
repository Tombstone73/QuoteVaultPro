import type { PricingImpact } from "../optionTreeV2";

export const choicePercentageRoundingModes = ["line_total", "unit_cent_up"] as const;
export type ChoicePercentageRounding = typeof choicePercentageRoundingModes[number];

function roundedUnitFormula(multiplier: number) {
  // In a choice formula base_price is the calculator's extended base in dollars.
  // Scale the integral line cents before dividing so exact-cent results stay exact.
  return `(ceil(round(base_price * 100) * ${multiplier} / (quantity * 10000)) * quantity - round(base_price * 100)) / 100`;
}

export function basePercentageImpact(percent: number, rounding: ChoicePercentageRounding): PricingImpact {
  return rounding === "unit_cent_up"
    ? { mode: "addFormula", formula: roundedUnitFormula(10000 + Math.round(percent * 100)) }
    : { mode: "addPercent", basis: "base", percent };
}

/** Recognize only the canonical template so arbitrary formulas stay formulas. */
export function readRoundedUnitPercentage(impact: unknown): number | null {
  const rule = impact as { mode?: unknown; formula?: unknown } | null;
  if (rule?.mode !== "addFormula" || typeof rule.formula !== "string") return null;
  const multiplier = Number(rule.formula.match(/ \* (\d+) \/ \(quantity/)?.[1]);
  if (!Number.isSafeInteger(multiplier) || multiplier < 0 || multiplier > 20000) return null;
  return rule.formula === roundedUnitFormula(multiplier) ? (multiplier - 10000) / 100 : null;
}
