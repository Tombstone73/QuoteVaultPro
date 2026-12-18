export type Product = {
  id: string;
  name: string;
  sku: string;
  thicknessIn: number | null;
  thicknessLabel: string;
  weightLabel: string;
  basis: "sheet" | "sqft" | "each" | null;
  lb: number | null;
  width: number | null;
  height: number | null;
};
export const bases = [
  "lb/ft²",
  "g/m²",
  "lb/sheet",
  "lb/sample",
  "lb/piece",
] as const;
export type Basis = (typeof bases)[number];
export function pieceMass(
  basis: Basis,
  value: number,
  l: number,
  w: number,
  x?: number,
  y?: number,
  sample?: number,
) {
  if (!Number.isFinite(value) || value <= 0) return;
  if (basis === "lb/piece") return value;
  if (basis === "lb/sample")
    return sample && Number.isInteger(sample) && sample > 0
      ? value / sample
      : undefined;
  if (!(l > 0 && w > 0)) return;
  if (basis === "lb/sheet")
    return x && x > 0 && y && y > 0 ? (value * l * w) / (x * y) : undefined;
  return basis === "g/m²"
    ? (value * l * w * 0.0254 ** 2) / 453.59237
    : (value * l * w) / 144;
}
