import { z } from "zod";

export const shipmentRateBlockerText = {
  choose_carrier: "Choose a shipment carrier before requesting rates.",
  other_carrier: "Get UPS Rates is available when the shipment carrier allows UPS.",
  not_draft: "UPS rates require a draft shipment.",
  payer_loading: "Wait for the saved UPS payer to load.",
  payer_unavailable: "Retry loading the UPS payer.",
  payer_conflict: "Choose a UPS payer for this shipment.",
  payer_edit: "Save or cancel the UPS payer edit.",
  payer_saving: "Wait for the UPS payer to save.",
  shipment_locked: "Resolve the current UPS label or wait for the shipment action to finish.",
  no_boxes: "Add a saved box before requesting UPS rates.",
  all_boxes_tracked: "All saved boxes already have tracking for labels obtained elsewhere.",
  getting_rates: "Wait for UPS rates to return.",
  manual_tracking_saving: "Wait for manual tracking to save.",
  manual_tracking_number_missing: "A manual tracking edit has a carrier without a tracking number. Discard manual tracking edits to get rates, or enter and save the number if you already have a label.",
  manual_tracking_carrier_missing: "A manual tracking edit has a tracking number without a carrier. Discard manual tracking edits to get rates, or choose and save the carrier if you already have a label.",
  manual_tracking_pending: "Save manual tracking for labels you already have, or discard manual tracking edits to get rates.",
  packing_saving: "Wait for the box and quantity changes to save.",
} as const;

const blocker = z.enum(Object.keys(shipmentRateBlockerText) as [
  keyof typeof shipmentRateBlockerText, ...(keyof typeof shipmentRateBlockerText)[],
]);
export type ShipmentRateBlocker = z.infer<typeof blocker>;

export const shipmentRatePageContextSchema = z.object({
  shipmentId: z.string().min(1).max(128).regex(/^[A-Za-z0-9:_-]+$/),
  blockers: z.array(blocker).max(10),
  savedUnitsInRatedBoxes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  ratedBoxCount: z.number().int().min(0).max(1000),
  unsavedShipmentEdits: z.boolean(),
}).strict();
export type ShipmentRatePageContext = z.infer<typeof shipmentRatePageContextSchema>;
