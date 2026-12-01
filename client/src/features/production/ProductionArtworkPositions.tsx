import type { ComponentProps } from "react";
import { resolveProductionArtworkSides } from "@shared/productionHydration";
import type { ProductionOrderArtworkSummary } from "@/hooks/useProduction";
import { AuthenticatedArtworkThumbnail } from "@/components/artwork/AuthenticatedArtworkThumbnail";

type Side = "front" | "back";

export function normalizeArtworkForSides(sides: string | boolean, artwork: ProductionOrderArtworkSummary[]) {
  const showBackSlot = typeof sides === "boolean" ? sides : /double|^(2|ds)$/i.test(sides.trim());
  const resolved = resolveProductionArtworkSides(artwork);
  // Older single-sided jobs used one representative, unassigned image.
  const front = resolved.front ?? (showBackSlot ? null : resolved.unassigned.find(file => file.isPrimary) ?? resolved.unassigned[0] ?? null);
  return {
    front,
    back: showBackSlot ? resolved.back : null,
    unassigned: resolved.unassigned,
    isSameArtwork: showBackSlot && (resolved.isSameArtwork || Boolean(resolved.back?.sameAsFront)),
    showBackSlot,
    backMissingReason: showBackSlot && !resolved.back ? "not_uploaded" as const : null,
  };
}

export function ProductionArtworkPositions({ sides, artwork, compact = false, onPreview, objectUrlCache }: {
  sides: string | boolean;
  artwork: ProductionOrderArtworkSummary[];
  compact?: boolean;
  onPreview: (side: Side) => void;
  objectUrlCache?: ComponentProps<typeof AuthenticatedArtworkThumbnail>["objectUrlCache"];
}) {
  const { front, back, showBackSlot, isSameArtwork, unassigned } = normalizeArtworkForSides(sides, artwork);
  const positions: Array<{ side: Side; file: ProductionOrderArtworkSummary | null }> = [{ side: "front", file: front }];
  if (showBackSlot) positions.push({ side: "back", file: back });
  return <div className="min-w-0">
    <div className={`grid gap-2 ${showBackSlot ? "grid-cols-2" : "grid-cols-1"} ${compact ? "max-w-32" : ""}`}>
      {positions.map(({ side, file }) => {
        const name = side === "front" ? "Front" : "Back";
        const frame = "flex aspect-square w-full min-w-0 items-center justify-center overflow-hidden rounded border bg-titan-bg-subtle";
        return <div className="min-w-0 text-center" key={side}>
          <div className="text-[10px] font-semibold uppercase tracking-wide">{name}</div>
          {file ? <button type="button" aria-label={`Preview ${name.toLowerCase()} artwork`} className={`${frame} hover:border-primary focus-visible:outline focus-visible:outline-primary`}
            onClick={event => { event.stopPropagation(); onPreview(side); }}>
            <AuthenticatedArtworkThumbnail fileRecordId={file.fileRecordId} fileName={file.fileName} mimeType={file.mimeType}
              previewStatus={file.thumbStatus} previewError={file.thumbError} objectUrlCache={objectUrlCache}
              alt={`${name} artwork`} className="h-full w-full object-contain"
              fallback={<span className="p-1 text-[10px] text-muted-foreground">No preview</span>} />
          </button> : <div className={`${frame} border-dashed p-1 text-[10px] text-muted-foreground`} aria-label={`${name} artwork missing`}>Missing</div>}
          {side === "back" && isSameArtwork && <span className="text-[10px] text-muted-foreground">Same as front</span>}
        </div>;
      })}
    </div>
    {!compact && showBackSlot && unassigned.length > 0 && <p className="mt-1 text-xs text-muted-foreground">Unassigned artwork is available on the Order line.</p>}
  </div>;
}
