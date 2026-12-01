export const MINIMUM_QUICK_NOTE_AGENT_VERSION = "1.0.24";
export const MINIMUM_SHIPPING_DOCUMENT_AGENT_VERSION = "1.0.25";
export const MINIMUM_UPS_LABEL_AGENT_VERSION = "1.0.26";
export const MINIMUM_PROFILE_TEST_AGENT_VERSION = "1.0.27";
export const MINIMUM_MULTI_QUEUE_AGENT_VERSION = "1.0.28";
export const MINIMUM_PRODUCTION_TICKET_AGENT_VERSION = "1.0.33";
export const MINIMUM_PRODUCTION_LABEL_AGENT_VERSION = "1.0.32";

function parseNumericVersion(version: string | null | undefined): number[] | null {
  const normalized = version?.trim().replace(/^v/i, "");
  if (!normalized) return null;
  const components = normalized.split(".");
  if (!components.length || components.some((component) => !/^\d+$/.test(component))) return null;
  const values = components.map(Number);
  return values.every(Number.isSafeInteger) ? values : null;
}

export function isNumericAgentVersion(version: string | null | undefined): boolean {
  return parseNumericVersion(version) !== null;
}

export function isAgentVersionAtLeast(version: string | null | undefined, minimumVersion: string): boolean {
  const actual = parseNumericVersion(version);
  const minimum = parseNumericVersion(minimumVersion);
  if (!actual || !minimum) return false;
  const length = Math.max(actual.length, minimum.length);
  for (let index = 0; index < length; index += 1) {
    const difference = (actual[index] ?? 0) - (minimum[index] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return true;
}

export function supportsQuickNoteAgent(version: string | null | undefined): boolean {
  return isAgentVersionAtLeast(version, MINIMUM_QUICK_NOTE_AGENT_VERSION);
}

export function supportsShippingDocumentAgent(version: string | null | undefined): boolean {
  return isAgentVersionAtLeast(version, MINIMUM_SHIPPING_DOCUMENT_AGENT_VERSION);
}

export function supportsUpsLabelAgent(version: string | null | undefined): boolean {
  return isAgentVersionAtLeast(version, MINIMUM_UPS_LABEL_AGENT_VERSION);
}

export function supportsProfileTestAgent(version: string | null | undefined): boolean {
  return isAgentVersionAtLeast(version, MINIMUM_PROFILE_TEST_AGENT_VERSION);
}

export function supportsMultiQueueAgent(version: string | null | undefined): boolean {
  return isAgentVersionAtLeast(version, MINIMUM_MULTI_QUEUE_AGENT_VERSION);
}

export function supportedAgentDocumentTypes(version: string | null | undefined): string[] {
  return ["traveler", "pickup_traveler", ...(supportsQuickNoteAgent(version) ? ["quick_note"] : []),
    ...(supportsShippingDocumentAgent(version) ? ["packing_slip", "shipment_manifest", "package_ticket"] : []),
    ...(supportsUpsLabelAgent(version) ? ["ups_label"] : []),
    ...(supportsProfileTestAgent(version) ? ["profile_test"] : []),
    ...(isAgentVersionAtLeast(version, MINIMUM_PRODUCTION_LABEL_AGENT_VERSION) ? ["production_item_label"] : []),
    ...(isAgentVersionAtLeast(version, MINIMUM_PRODUCTION_TICKET_AGENT_VERSION) ? ["production_ticket"] : [])];
}
