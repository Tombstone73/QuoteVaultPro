import { z } from "zod";
import { trackingCarrier } from "./shipmentTracking";

export const shippingCarrierOptions = ["Not Specified", "UPS", "FedEx", "USPS", "Other"] as const;
export const maxShippingCarrierLength = 100;

export function normalizeShippingCarrier(value: string | null | undefined): string | null {
  const text = value?.trim();
  if (!text || text.toLowerCase() === "not specified") return null;
  return trackingCarrier(text) ?? text;
}

const shipmentCarrierInputSchema = z.string().trim().max(maxShippingCarrierLength).nullable();
export const shippingCarrierSchema = shipmentCarrierInputSchema.transform(normalizeShippingCarrier);

export function allowsUpsShipping(carrier: string | null | undefined) {
  const selected = normalizeShippingCarrier(carrier);
  return selected === null || selected === "UPS";
}

export const defaultShipmentCarrierInputSchema = shipmentCarrierInputSchema.refine(
  value => value?.toLowerCase() !== "other", "Enter the carrier name."
);
export const defaultShipmentCarrierSchema = defaultShipmentCarrierInputSchema.transform(normalizeShippingCarrier);

export function defaultShipmentCarrierFromSettings(settings: unknown) {
  const result = z.object({ preferences: z.object({ defaultShipmentCarrier: defaultShipmentCarrierSchema }) }).safeParse(settings);
  return result.success ? result.data.preferences.defaultShipmentCarrier : null;
}

export function inheritedShipmentCarrier(preferences: Array<string | null>, defaultCarrier: string | null = null) {
  const choices = new Map<string, string>();
  for (const value of preferences) {
    const carrier = normalizeShippingCarrier(value);
    if (carrier && carrier.length <= maxShippingCarrierLength) choices.set(carrier.toLowerCase(), carrier);
  }
  if (!choices.size) return { carrier: defaultCarrier, carrierSelectionRequired: false };
  return {
    carrier: choices.size === 1 ? choices.values().next().value ?? null : null,
    carrierSelectionRequired: choices.size > 1,
  };
}
