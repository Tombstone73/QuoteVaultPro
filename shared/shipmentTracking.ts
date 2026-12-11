export const carrierTrackingStatuses = ['label_created', 'awaiting_package', 'in_transit', 'out_for_delivery', 'delivered', 'exception', 'unavailable'] as const;
export type CarrierTrackingStatus = typeof carrierTrackingStatuses[number];
export const carrierTrackingLabels: Record<CarrierTrackingStatus, string> = {
  label_created: 'Label Created', awaiting_package: 'Carrier Awaiting Package', in_transit: 'In Transit',
  out_for_delivery: 'Out for Delivery', delivered: 'Delivered', exception: 'Delivery Exception', unavailable: 'Tracking Unavailable',
};
export const trackingCarriers = ['UPS', 'FedEx', 'USPS', 'DHL'] as const;
export type TrackingCarrier = typeof trackingCarriers[number];
export const normalizeTrackingNumber = (value: string) => value.trim().toUpperCase().replace(/[\s-]+/g, '');
export const validManualTrackingNumber = (value: string) => /^[A-Z0-9]{5,80}$/.test(value) && value !== '1ZXXXXXXXXXXXXXXXX';
export type ManualPackageTracking = { packageId: string; carrier: TrackingCarrier | null; trackingNumber: string | null };
export function trackingCarrier(value: string | null | undefined): TrackingCarrier | null {
  const key = value?.trim().toLowerCase().replace(/[\s._-]/g, '');
  const carriers: Record<string, TrackingCarrier> = { ups: 'UPS', unitedparcelservice: 'UPS', fedex: 'FedEx', federalexpress: 'FedEx', usps: 'USPS', unitedstatespostalservice: 'USPS', dhl: 'DHL', dhlexpress: 'DHL' };
  return key && Object.prototype.hasOwnProperty.call(carriers, key) ? carriers[key] : null;
}
/** Never accept stored/user/provider URLs. Only generate links to known HTTPS carrier endpoints. */
export function carrierTrackingUrl(carrier: string | null | undefined, number: string | null | undefined): string | null {
  const value = number?.trim();
  if (!value || !/^[a-zA-Z0-9 -]{5,80}$/.test(value)) return null;
  const encoded = encodeURIComponent(value);
  switch (trackingCarrier(carrier)) {
    case 'UPS': return `https://www.ups.com/track?tracknum=${encoded}`;
    case 'FedEx': return `https://www.fedex.com/fedextrack/?trknbr=${encoded}`;
    case 'USPS': return `https://tools.usps.com/go/TrackConfirmAction?tLabels=${encoded}`;
    case 'DHL': return `https://www.dhl.com/global-en/home/tracking.html?tracking-id=${encoded}`;
    default: return null;
  }
}
export type ShipmentTrackingPackage = {
  shipmentId: string | null; packageId: string | null; carrier: string | null; trackingNumber: string | null; serviceLevel: string | null;
  trackingUrl: string | null; status: CarrierTrackingStatus; lastCarrierUpdateAt: string | null;
  lastCheckedAt: string | null; estimatedDeliveryDate: string | null; deliveredAt: string | null; updatesUnavailable: boolean;
  source?: 'purchased' | 'manual' | 'legacy';
  packageReference?: string | null;
};
export type CarrierTrackingEvent = {
  status: CarrierTrackingStatus; occurredAt: string; description: string; estimatedDeliveryDate?: string | null;
};

/** Read-only presentation of canonical fulfillment; carrier scans never complete an Order. */
export function orderShippingProgressLabel(fulfillmentStatus: string | null | undefined, hasShippedShipment: boolean): string {
  const status = fulfillmentStatus?.toLowerCase();
  if (status === 'delivered') return 'Fulfilled';
  if (status === 'shipped') return 'Shipped';
  if (status === 'packed') return hasShippedShipment ? 'Partially shipped' : 'Ready to ship';
  return 'Not shipped';
}

export type StaffShipmentProgress = {
  id: string;
  shipmentReference: string | null;
  status: string;
  carrier: string | null;
  serviceLevel: string | null;
  updatedAt: string | null;
  packageCount: number;
  packedQuantity: number;
  hasPackingWork?: boolean;
  labelState: 'purchased' | 'mapping_required' | 'needs_confirmation' | null;
  labelPrint?: { purchaseId: string; packageIds: string[] };
  tracking: Array<{ number: string; source: 'purchased' | 'manual' | 'legacy' }>;
};

export function preferredShipmentDraft<T extends Pick<StaffShipmentProgress, 'id' | 'status' | 'updatedAt' | 'labelState' | 'packedQuantity' | 'hasPackingWork'>>(shipments: T[]): T | undefined {
  const priority = (shipment: T) => shipment.labelState ? 2 : shipment.packedQuantity > 0 || shipment.hasPackingWork ? 1 : 0;
  return shipments.filter(shipment => shipment.status === 'DRAFT').sort((a, b) =>
    priority(b) - priority(a) || (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') || a.id.localeCompare(b.id))[0];
}

export function staffShipmentStatus(shipment: Pick<StaffShipmentProgress, 'status' | 'labelState' | 'packedQuantity' | 'hasPackingWork' | 'tracking'>) {
  if (shipment.status !== 'DRAFT') return shipment.status === 'SHIPPED' ? 'Shipped' : shipment.status;
  if (shipment.labelState === 'needs_confirmation') return 'Label purchased · Shipment needs confirmation';
  if (shipment.labelState === 'mapping_required') return 'UPS labels purchased · Match labels to packages';
  if (shipment.labelState === 'purchased') return 'UPS label purchased · Awaiting shipment confirmation';
  if (shipment.tracking.some(track => track.source === 'manual')) return 'Manual tracking saved · Draft';
  return shipment.packedQuantity > 0 ? 'Packed draft' : shipment.hasPackingWork ? 'Packing started' : 'Empty draft';
}

export type OrderShipmentTrackingSummary = {
  statusLabel: string;
  hasShipments: boolean;
  staffShipments?: StaffShipmentProgress[];
  trackingPackages: ShipmentTrackingPackage[];
};
