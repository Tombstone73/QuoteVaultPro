import { z } from "zod";

// UPS U.S. Daily Rate and Service Guide, updated 2026-09-07, domestic
// corrugated parcels with individual package weights. See PRODUCTION.md.
export const daily = {
  version: "UPS US Daily 2026-09-07",
  divisor: 139,
  minSide: 1,
  irregularHeight: 1,
  handling: {
    weight: 50,
    length: 48,
    second: 30,
    girth: 105,
    cube: 10368,
    minimum: 40,
  },
  large: { weight: 110, length: 96, girth: 130, cube: 17280, minimum: 90 },
  maximum: { weight: 150, length: 108, girth: 165 },
};
export const modes = [
  "UPS",
  "Local delivery",
  "Customer pickup",
  "Freight",
] as const;
export type Mode = (typeof modes)[number];
export const shippingSettings = z.strictObject({
  mode: z.enum(modes),
  preferred: z.number().positive().max(10000),
  divisor: z.number().int().positive().max(1000),
  // Earlier economic alerts cannot suppress an official warning.
  weight: z.number().positive().max(daily.handling.weight),
  length: z.number().positive().max(daily.handling.length),
  second: z.number().positive().max(daily.handling.second),
});
export type Preferences = z.infer<typeof shippingSettings>;
export const titan: Preferences = {
  mode: "UPS",
  preferred: 48,
  divisor: daily.divisor,
  weight: 50,
  length: 48,
  second: 30,
};
export const closures = [
  "Tape",
  "Adhesive",
  "Tuck lock",
  "Telescoping lid",
] as const;
export type Closure = (typeof closures)[number];
