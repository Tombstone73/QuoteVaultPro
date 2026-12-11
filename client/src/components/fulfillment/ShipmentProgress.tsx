import { staffShipmentStatus, type StaffShipmentProgress } from "@shared/shipmentTracking";
import { ShippingDocumentPrintDialog } from "@/components/production/ShippingDocumentPrintDialog";
import { Button } from "@/components/ui/button";

export function ShipmentProgress({ shipment, onOpen, showPrint = false }: {
  shipment: StaffShipmentProgress; onOpen?: () => void; showPrint?: boolean;
}) {
  const print = showPrint && shipment.labelPrint?.packageIds.length ? shipment.labelPrint : null;
  return <div className="space-y-1 rounded-md border bg-card px-3 py-2 text-sm">
    <p className="font-semibold">{shipment.shipmentReference ?? "Shipment"} · {staffShipmentStatus(shipment)}</p>
    <p className="text-muted-foreground">{shipment.packedQuantity} packed · {shipment.packageCount} {shipment.packageCount === 1 ? "package" : "packages"}
      {[shipment.carrier, shipment.serviceLevel].filter(Boolean).length > 0 && <> · {[shipment.carrier, shipment.serviceLevel].filter(Boolean).join(" · ")}</>}</p>
    {shipment.tracking.length > 0 && <ul className="break-all">{shipment.tracking.map(track =>
      <li key={track.number}>{track.source === "manual" ? "Manual tracking" : "Tracking"} {track.number}</li>)}</ul>}
    <div className="flex flex-wrap gap-2">{onOpen && <Button type="button" size="sm" variant="outline" onClick={onOpen}>
      {shipment.labelState === "needs_confirmation" ? "Review and finish shipment" : shipment.status === "SHIPPED" ? "Open shipment / reprint label" : "Open shipment"}
    </Button>}
      {print && <ShippingDocumentPrintDialog shipmentId={shipment.id} documentType="ups_label" purchaseId={print.purchaseId}
        packageId={print.packageIds.length === 1 ? print.packageIds[0] : undefined}
        packageIds={print.packageIds.length > 1 ? print.packageIds : undefined} label="Print / reprint label" />}
    </div>
  </div>;
}
