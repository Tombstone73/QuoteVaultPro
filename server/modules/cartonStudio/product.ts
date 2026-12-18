import { sql } from "drizzle-orm";
import { normalizeMaterialWeightMetadata } from "@shared/materialWeight";
import type { Product } from "@shared/cartonStudio/finder/product";
import { fail, rows, type Context } from "./context";
type Row = Pick<Product, "id" | "name" | "sku" | "width" | "height"> & {
  thickness: number | null;
  unit: string | null;
  weightValue: number | null;
  weightUnit: string | null;
  weightBasis: string | null;
  normalized: number | null;
};
export async function product(
  c: Context,
  key: { id?: string; sku?: string },
): Promise<Product> {
  const list = await rows<Row>(
    c,
    sql`select id, name, sku, thickness::float8, thickness_unit as unit, width::float8,height::float8,
 weight_value::float8 as "weightValue",weight_unit as "weightUnit",weight_basis as "weightBasis",weight_oz_per_basis::float8 as normalized
 from materials where organization_id=${c.org} and is_active and ${key.id ? sql`id=${key.id}` : sql`lower(trim(sku))=lower(${key.sku})`} limit 2`,
  );
  if (list.length !== 1)
    return fail(
      404,
      "No unique active product material found. Check the SKU or enter measurements manually.",
    );
  const r = list[0],
    t = r.thickness;
  const thicknessIn =
    t && t > 0
      ? r.unit === "in"
        ? t
        : r.unit === "mm"
          ? t / 25.4
          : r.unit === "mil"
            ? t / 1000
            : null
      : null;
  const oz = normalizeMaterialWeightMetadata(r).weightOzPerBasis;
  const basis =
    r.weightBasis === "sheet" ||
    r.weightBasis === "sqft" ||
    r.weightBasis === "each"
      ? r.weightBasis
      : null;
  const lb =
    oz &&
    basis &&
    (r.normalized == null || Math.abs(oz - r.normalized) < 0.000001)
      ? oz / 16
      : null;
  return {
    id: r.id,
    name: r.name,
    sku: r.sku,
    thicknessIn,
    thicknessLabel: thicknessIn
      ? t + " " + r.unit
      : "Thickness unavailable or unsupported",
    weightLabel: lb
      ? r.weightValue + " " + r.weightUnit + " / " + basis
      : "Weight unavailable, inconsistent or unsupported",
    basis,
    lb,
    width: r.width,
    height: r.height,
  };
}
