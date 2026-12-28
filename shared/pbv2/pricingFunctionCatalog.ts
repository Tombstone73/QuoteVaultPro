export interface PricingFunctionDefinition {
  key: string;
  signature: string;
  description: string;
  example: string;
  parameters?: Record<string, string>;
}

export const PBV2_PRICING_FUNCTIONS: PricingFunctionDefinition[] = [
  {
    key: "ceil",
    signature: "ceil(x)",
    description: "Rounds a number up to the nearest integer.",
    example: "ceil(36.6753) => 37",
  },
  {
    key: "floor",
    signature: "floor(x)",
    description: "Rounds a number down to the nearest integer.",
    example: "floor(36.6753) => 36",
  },
  {
    key: "round",
    signature: "round(x)",
    description: "Rounds to the nearest integer.",
    example: "round(36.5) => 37",
  },
  {
    key: "min",
    signature: "min(a, b, ...)",
    description: "Returns the smallest value.",
    example: "min(10, 3, 8) => 3",
  },
  {
    key: "max",
    signature: "max(a, b, ...)",
    description: "Returns the largest value.",
    example: "max(10, 3, 8) => 10",
  },
  {
    key: "abs",
    signature: "abs(x)",
    description: "Returns the absolute value.",
    example: "abs(-4.2) => 4.2",
  },
  {
    key: "sheet_consumption_sqft",
    signature:
      "sheet_consumption_sqft(w, h, q, sheet_width, sheet_length, usable_drop_min, billable_length_increment, minimum_billable_sqft)",
    description:
      "Calculates billable square footage from actual rectangular sheet yield. Tests normal and rotated orientations, chooses the orientation with the most pieces per sheet, bills full sheets at full sheet area, and applies usable-drop/minimum/increment rules to the final partial sheet.",
    example:
      "sheet_consumption_sqft(24, 18, 91, 48, 96, 24, 12, 32) => 320",
  },
  {
    key: "roll_nesting_billable_sqft",
    signature:
      "roll_nesting_billable_sqft(w, h, q, printable_width, piece_allowance_x, piece_allowance_y, billing_width_increment, billing_length_increment, allow_rotation?)",
    description:
      "Returns rounded billing-panel area in square feet for the whole nested job. It rounds occupied production width up to the width increment and nested length up to the length increment. Set the width increment equal to printable width to bill a full printable panel. A 12-inch width increment bills 12-inch panels. This is separate from physical roll consumption and does not include a selling rate.",
    example:
      "roll_nesting_billable_sqft(4, 4, 1, 48, 0.25, 0.25, 12, 12) => 1; changing the width increment to 48 yields 4",
    parameters: {
      w: "Finished piece width in inches.",
      h: "Finished piece height in inches.",
      q: "Total piece count.",
      printable_width: "Usable roll width in inches.",
      piece_allowance_x: "Total extra production width per piece in inches.",
      piece_allowance_y: "Total extra production length per piece in inches.",
      billing_width_increment: "Positive panel width increment in inches.",
      billing_length_increment: "Positive panel length increment in inches.",
      allow_rotation: "Optional boolean or 0/1. When omitted, follows configured rotation.",
    },
  },
];
