export function fulfillmentShippingPreferences(settings: { preferences?: { fulfillment?: {
  prefillPackageOne?: boolean;
  autoConfirmLabelPurchases?: boolean;
} } } | null | undefined) {
  const packing = settings?.preferences?.fulfillment;
  return { prefillPackageOne: packing?.prefillPackageOne !== false, autoConfirmLabelPurchases: packing?.autoConfirmLabelPurchases === true };
}

export type FulfillmentVerificationPolicy = 'strict_separate_verification' | 'packing_completes_fulfillment';
export type FulfillmentPackingMode = 'simple_verified_packing' | 'advanced_separate_packing';

export function parseShipmentDate(value: string | null | undefined): string | null {
  if (value == null || value === '') return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error('Ship date must use YYYY-MM-DD');
  const [year, month, day] = value.split('-').map(Number);
  const checked = new Date(Date.UTC(year, month - 1, day));
  if (checked.getUTCFullYear() !== year || checked.getUTCMonth() !== month - 1 || checked.getUTCDate() !== day) {
    throw new Error('Ship date is not a valid calendar date');
  }
  return value;
}

/** Drizzle's shipment DATE column uses mode: 'date', so writes require Date,
 * while API calendar dates remain YYYY-MM-DD strings. */
export function shipmentDateValue(value: string | Date | null | undefined): Date | null {
  if (value instanceof Date && !Number.isFinite(value.getTime())) throw new Error('Ship date is not a valid calendar date');
  const dateOnly = parseShipmentDate(value instanceof Date ? value.toISOString().slice(0, 10) : value);
  return dateOnly == null ? null : new Date(`${dateOnly}T00:00:00.000Z`);
}

export function fulfillmentVerificationPolicyFromSettings(settings: any): FulfillmentVerificationPolicy {
  return settings?.preferences?.fulfillment?.verificationPolicy === 'packing_completes_fulfillment'
    ? 'packing_completes_fulfillment'
    : 'strict_separate_verification';
}

/** The old packing-completes value remains a compatible spelling for the
 * simple workflow. Existing strict organizations retain explicit packing. */
export function fulfillmentPackingModeFromSettings(settings: any): FulfillmentPackingMode {
  return settings?.preferences?.fulfillment?.verificationPolicy === 'strict_separate_verification'
    ? 'advanced_separate_packing'
    : 'simple_verified_packing';
}

/** An actual allocation outside Package 1 is the durable signal that the
 * operator chose Split Shipment / Packages. Empty extra packages alone do not
 * disable simple automatic packing. */
export function hasExplicitSplitAllocations(shipment: {
  packages?: Array<{ id: string; ordinal?: number | null }> | null;
  items?: Array<{ packageId?: string | null }> | null;
}): boolean {
  const packages = [...(shipment.packages ?? [])].sort((a, b) => Number(a.ordinal ?? 0) - Number(b.ordinal ?? 0));
  if (packages.length < 2) return false;
  const defaultPackageId = packages[0]?.id;
  return Boolean(defaultPackageId && (shipment.items ?? []).some((item) => item.packageId && item.packageId !== defaultPackageId));
}
