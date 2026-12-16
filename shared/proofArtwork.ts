import {
  resolveProductionArtworkSideReadiness,
  type ProductionArtworkAssignment,
  type ProductionSides,
} from "./productionHydration";

export function getProofArtworkAllocationIssue(
  sources: ReadonlyArray<{ allocatedQuantity: number | null }>,
  allocationMode: "one_each_per_file" | "same_quantity_each" | "unspecified",
  lineQuantity: number | null,
) {
  if (sources.length > 1 && sources.some(source => !Number.isFinite(source.allocatedQuantity) || (source.allocatedQuantity ?? 0) <= 0)) {
    return { code: "proof_artwork_allocation_missing", message: "Each selected artwork file needs a positive allocation before a multi-artwork proof can be generated." };
  }
  if (allocationMode === "one_each_per_file" && lineQuantity != null &&
    sources.reduce((sum, source) => sum + (source.allocatedQuantity ?? 0), 0) > lineQuantity) {
    return { code: "proof_artwork_allocation_exceeds_line_quantity", message: "Selected artwork allocations exceed the line-item quantity." };
  }
  return null;
}

export type ProofArtworkPanel<T> = {
  label: "Artwork" | "Front" | "Back";
  source: T | null;
};

/**
 * Resolves customer-proof panels from the same per-file side metadata used by
 * Orders, Prepress, and Production. It never assigns sides by upload order.
 */
export function resolveProofArtworkLayout<T extends ProductionArtworkAssignment>(args: {
  printSides: ProductionSides;
  sources: T[];
  useSameArtworkBothSides: boolean;
  sameArtworkFileId?: string | null;
}) {
  const readiness = resolveProductionArtworkSideReadiness({
    sides: args.printSides,
    artwork: args.sources,
    useSameArtworkBothSides: args.useSameArtworkBothSides,
    sameArtworkFileId: args.sameArtworkFileId ?? null,
  });

  if (args.printSides !== "Double-sided") {
    return {
      complete: args.sources.length > 0,
      warning: args.sources.length > 0 ? null : "Artwork not assigned.",
      sameArtworkBothSides: false,
      // A single-sided product may still have several distinct designs. Keep
      // every selected canonical source so the proof composer can append one
      // proof page per design instead of silently using only the first file.
      panels: args.sources.map((source) => ({ label: "Artwork" as const, source })),
    };
  }

  const sameAssignedFile = readiness.front && readiness.back && (
    readiness.front.id === readiness.back.id ||
    (readiness.front.fileRecordId && readiness.front.fileRecordId === readiness.back.fileRecordId)
  );
  if (readiness.useSameArtworkBothSides || sameAssignedFile) {
    return {
      complete: readiness.complete,
      warning: readiness.warning,
      sameArtworkBothSides: true,
      panels: [{ label: "Artwork" as const, source: readiness.front }],
    };
  }

  return {
    complete: readiness.complete,
    warning: readiness.warning,
    sameArtworkBothSides: false,
    panels: [
      { label: "Front" as const, source: readiness.front },
      { label: "Back" as const, source: readiness.back },
    ],
  };
}
