import { Button } from "@/components/ui/button";
import { OrderArtworkSideSelect } from "@/components/orders/OrderArtworkSideSelect";
import type { OrderArtworkSide } from "@/lib/attachments/orderArtworkSideAssignment";

type ArtworkChoice = { id: string; label: string; side: "front" | "back" | "both" | "na" };

export function ProofDraftArtworkSides({ files, warning, disabled, onAssign }: {
  files: ArtworkChoice[];
  warning: string | null;
  disabled: boolean;
  onAssign: (id: string, side: OrderArtworkSide) => void;
}) {
  const shared = files.find(file => file.side === "both");
  const front = files.find(file => file.side === "front") ?? shared;
  const back = files.find(file => file.side === "back") ?? shared;
  return (
    <section aria-label="Order line artwork sides" className="min-w-0 space-y-2 rounded-md border bg-background p-3">
      <p className="text-sm font-medium text-foreground">Order line artwork sides</p>
      <p className="text-xs text-muted-foreground">Choosing artwork here saves the side assignment to the order line.</p>
      {warning && <p className="text-sm font-medium text-amber-700 dark:text-amber-300">{warning}</p>}
      {files.length === 0 ? (
        <p className="text-xs text-muted-foreground">No editable order-line artwork is available for side assignment.</p>
      ) : files.length === 1 ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <p className="min-w-0 break-all font-medium text-foreground">{files[0].label}</p>
          {shared ? <span className="text-xs text-muted-foreground">Assigned to Front and Back</span> : (
            <Button type="button" size="sm" variant="outline" className="h-auto max-w-full whitespace-normal" disabled={disabled}
              onClick={() => onAssign(files[0].id, "both")}>Use same artwork on both sides</Button>
          )}
        </div>
      ) : (
        <div className="min-w-0 space-y-2">
          <div className="grid min-w-0 gap-2 sm:grid-cols-2">
            <OrderArtworkSideSelect side="Front" files={files} value={front?.id ?? ""} disabled={disabled}
              onSelect={(id) => onAssign(id, "front")} />
            <OrderArtworkSideSelect side="Back" files={files} value={back?.id ?? ""} disabled={disabled}
              onSelect={(id) => onAssign(id, "back")} />
          </div>
          <label className="block min-w-0 text-xs text-muted-foreground">
            Use same artwork on both sides
            <select className="mt-1 h-8 w-full min-w-0 truncate rounded-md border bg-background px-2 text-xs text-foreground"
              value={shared?.id ?? ""} disabled={disabled}
              onChange={(event) => { if (event.target.value) onAssign(event.target.value, "both"); }}>
              <option value="">Choose artwork for both sides</option>
              {files.map((file) => <option key={file.id} value={file.id}>{file.label}</option>)}
            </select>
          </label>
        </div>
      )}
    </section>
  );
}
