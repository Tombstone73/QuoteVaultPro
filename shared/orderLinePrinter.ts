import { normalizeProductionStationKey, type CanonicalProductionStation } from "./productionStations";

export type PlannedLinePrinter = {
  stationKey: CanonicalProductionStation;
  printerName: string;
  printerId: string | null;
};

export type OrderLinePrinterView = {
  stationKey: CanonicalProductionStation | null;
  printerName: string | null;
  options: string[];
  editable: boolean;
  block?: "mixed" | "combined_run" | "multiple_jobs";
  runNumber?: number;
};

/** A choice for one station must never move the line or be applied at another station. */
export function plannedPrinterForStation(plan: PlannedLinePrinter | null | undefined, station: unknown, step?: string) {
  return plan?.stationKey === normalizeProductionStationKey(station) &&
    !["prepress", "design"].includes(step?.trim().toLowerCase() ?? "") ? plan : null;
}
