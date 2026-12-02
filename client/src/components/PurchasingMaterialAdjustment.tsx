import { useEffect, useRef, useState } from "react";
import { calculateNormalizedMaterialCost, formatNormalizedMaterialCost } from "@shared/materialVendorCost";
import { MaterialForm, type PurchasingUnitDraft } from "./MaterialForm";
import { type Material, useMaterial, useUpdateMaterial } from "@/hooks/useMaterials";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

interface Props {
  materialId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void;
}

export function PurchasingMaterialAdjustment(props: Props) {
  return props.open ? <LoadMaterial key={props.materialId} {...props} /> : null;
}

function LoadMaterial(props: Props) {
  const query = useMaterial(props.materialId);
  if (!query.isError && query.data?.id === props.materialId && query.data.updatedAt) {
    return <ReviewMaterial {...props} material={query.data} />;
  }
  return <Dialog open onOpenChange={props.onOpenChange}><DialogContent><DialogHeader>
    <DialogTitle>Edit Material</DialogTitle>
    <DialogDescription>{query.isLoading ? "Loading Material..." : "Could not load the current Material. Close this dialog and reopen the review."}</DialogDescription>
  </DialogHeader></DialogContent></Dialog>;
}

function ReviewMaterial({ material, onOpenChange, onSaved }: Props & { material: Material }) {
  // Freeze both the before-values and optimistic concurrency version for this edit.
  const [original] = useState(material);
  const [draft, setDraft] = useState<PurchasingUnitDraft>();
  const mutation = useUpdateMaterial(original.id);
  const inFlight = useRef(false);
  const active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);

  async function confirm() {
    if (!draft || inFlight.current) return;
    inFlight.current = true;
    try {
      await mutation.mutateAsync({
        expectedUpdatedAt: draft.expectedUpdatedAt,
        ...(draft.vendorCostUnit !== original.vendorCostUnit && { vendorCostUnit: draft.vendorCostUnit }),
        ...(Number(draft.inventoryUnitsPerPurchaseUnit) !== Number(original.inventoryUnitsPerPurchaseUnit) && { inventoryUnitsPerPurchaseUnit: draft.inventoryUnitsPerPurchaseUnit }),
      });
    } catch {
      inFlight.current = false;
      return; // The native mutation exposes the server's error; never resume on failure.
    }
    if (active.current) {
      onSaved();
      onOpenChange(false);
    }
  }

  if (!draft) return <MaterialForm open material={original} onOpenChange={onOpenChange} onReviewPurchasingUnits={setDraft} />;
  const cost = Number(original.inventoryUnitsPerPurchaseUnit) !== Number(draft.inventoryUnitsPerPurchaseUnit)
    ? calculateNormalizedMaterialCost({ ...original, inventoryUnitsPerPurchaseUnit: draft.inventoryUnitsPerPurchaseUnit }) : null;
  return <Dialog open onOpenChange={open => { if (!inFlight.current) onOpenChange(open); }}>
    <DialogContent><DialogHeader>
      <DialogTitle>Review Material changes</DialogTitle>
      <DialogDescription>{original.name} ({original.sku}). This changes purchasing setup for future orders, not just this review.</DialogDescription>
    </DialogHeader>
    <dl className="space-y-2">
      <dt>Purchase unit</dt><dd>{original.vendorCostUnit ?? "Not specified"} to {draft.vendorCostUnit}</dd>
      <dt>Inventory units per purchase unit ({original.inventoryUnit})</dt><dd>{original.inventoryUnitsPerPurchaseUnit ?? "Not specified"} to {draft.inventoryUnitsPerPurchaseUnit}</dd>
      {cost !== null && <><dt>Calculated cost per inventory unit</dt><dd>{original.costPerUnit} to {formatNormalizedMaterialCost(cost)}</dd></>}
    </dl>
    <p className="text-sm text-muted-foreground">Saving updates the Material and returns to the purchasing review. It does not receive stock or approve the purchase order.</p>
    {mutation.error && <p role="alert">{mutation.error.message}</p>}
    <div className="flex justify-end gap-2">
      <Button variant="outline" disabled={mutation.isPending} onClick={() => onOpenChange(false)}>Cancel</Button>
      <Button disabled={mutation.isPending} onClick={confirm}>{mutation.isPending ? "Saving..." : "GO: Save Material changes"}</Button>
    </div>
    </DialogContent>
  </Dialog>;
}
