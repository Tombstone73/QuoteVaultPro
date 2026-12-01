import { z } from "zod";
import { normalizeMaterialUnit, roundMaterialQuantity } from "./materialUnits";
import { normalizeMaterialPurchaseUnit } from "./materialVendorCost";

export const inkIssueStationSchema = z.enum(["roll", "flatbed"]);
export const productionInkIssueSchema = z.object({
  requestId: z.string().uuid(),
  station: inkIssueStationSchema,
  machine: z.string().trim().min(1).max(120),
  color: z.string().trim().min(1).max(100),
  materialId: z.string().min(1).max(160),
  action: z.enum(["cartridge_replacement", "ink_refill"]),
  quantity: z.number().positive().max(99_999_999).refine(value => roundMaterialQuantity(value) === value),
  unit: z.enum(["inventory", "purchase"]),
  notes: z.string().trim().max(800).default(""),
  lot: z.string().trim().max(120).default(""),
});

export type InkIssueStation = z.infer<typeof inkIssueStationSchema>;
export type ProductionInkIssue = z.infer<typeof productionInkIssueSchema>;
type MaterialUnits = {
  materialForm: string | null;
  inventoryUnit: string | null;
  consumptionUnit: string | null;
  vendorCostUnit: string | null;
  inventoryUnitsPerPurchaseUnit: string | null;
};

export function inkIssueUnits(material: MaterialUnits) {
  const unit = normalizeMaterialUnit(material.inventoryUnit);
  const consumption = normalizeMaterialUnit(material.consumptionUnit);
  if (unit !== consumption ||
      !((material.materialForm === "liquid" && unit === "milliliter") || (material.materialForm === "each" && unit === "each"))) {
    return null;
  }
  const purchaseUnit = normalizeMaterialPurchaseUnit(material.vendorCostUnit);
  const factor = Number(material.inventoryUnitsPerPurchaseUnit);
  const container = purchaseUnit && ["each", "pack", "case", "lot"].includes(purchaseUnit) && factor > 0 &&
    (unit !== "each" || Number.isInteger(factor)) ? { unit: purchaseUnit, factor } : null;
  return { unit, container };
}

export function inkIssueInventoryQuantity(units: NonNullable<ReturnType<typeof inkIssueUnits>>,
  quantity: number, mode: ProductionInkIssue["unit"]): number | null {
  if (mode === "purchase" && (!units.container || !Number.isInteger(quantity))) return null;
  const inventoryQuantity = roundMaterialQuantity(quantity * (mode === "purchase" ? units.container!.factor : 1));
  if (inventoryQuantity <= 0 || inventoryQuantity > 99_999_999 || (units.unit === "each" && !Number.isInteger(inventoryQuantity)))
    return null;
  return inventoryQuantity;
}

export type ProductionInkOptions = {
  machines: string[];
  materials: Array<{
    id: string; name: string; sku: string; color: string | null; stock: string;
    units: ReturnType<typeof inkIssueUnits>;
  }>;
};

export type ProductionInkIssueReceipt = {
  adjustmentId: string; materialId: string; inventoryQuantity: number;
  inventoryUnit: "each" | "milliliter"; stockAfter: string;
};
