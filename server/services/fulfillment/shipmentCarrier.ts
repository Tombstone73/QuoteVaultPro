import { sql } from "drizzle-orm";
import { allowsUpsShipping } from "@shared/shippingCarrier";
import { FulfillmentHttpError } from "./types";

// The creation event records conflicting Order preferences at the time of
// packing. A saved shipment carrier resolves that decision.
export const carrierSelectionRequiredSql = sql<boolean>`(
  shipments.status = 'DRAFT' and nullif(btrim(shipments.carrier), '') is null
  and exists (
    select 1 from fulfillment_events event
    where event.organization_id = shipments.organization_id
      and event.entity_type = 'SHIPMENT' and event.entity_id = shipments.id
      and event.event_type = 'SHIPMENT_CREATED'
      and event.payload_json->>'carrierSelectionRequired' = 'true'
  )
)`;

export const chooseShipmentCarrierMessage = "The linked Orders specify different carriers. Choose a carrier for this shipment.";

export function assertUpsShipmentCarrier(shipment: { carrier?: string | null; carrierSelectionRequired?: boolean }) {
  if (shipment.carrierSelectionRequired) {
    throw new FulfillmentHttpError(409, chooseShipmentCarrierMessage, "SHIPMENT_CARRIER_REQUIRED");
  }
  if (!allowsUpsShipping(shipment.carrier)) {
    throw new FulfillmentHttpError(409, "Select UPS as the shipment carrier before using UPS rates or labels.", "UPS_CARRIER_MISMATCH");
  }
}
