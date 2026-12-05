/**
 * Phase 3 Operator Index. It is deliberately concise, code-versioned
 * selection metadata. Phase 4 resolves only the selected, manifest-approved
 * knowledge into provider context; it never grants a capability or authority.
 */
export const operatorDomainValues = [
  "products", "pricing", "quotes", "orders", "proofing", "prepress", "production",
  "fulfillment", "invoicing", "payments", "customers_contacts", "materials", "purchasing",
  "settings_permissions", "public_research",
] as const;
export type OperatorDomain = (typeof operatorDomainValues)[number];

export const operatorCapabilityCategoryValues = ["read", "mutation", "pricing", "configuration", "lifecycle", "reporting", "research", "administration"] as const;
export type OperatorCapabilityCategory = (typeof operatorCapabilityCategoryValues)[number];

export type OperatorIndexEntry = {
  domain: OperatorDomain;
  purpose: string;
  relatedDomains: readonly OperatorDomain[];
  skillId: string;
  skillVersion: "v1";
  capabilityCategories: readonly OperatorCapabilityCategory[];
  contextHints?: readonly string[];
};

export const operatorIndex = Object.freeze([
  { domain: "products", purpose: "Product definitions, configuration, options, measurement modes, and product lifecycle.", relatedDomains: ["pricing", "materials", "proofing", "production"], skillId: "products.pbv2", skillVersion: "v1", capabilityCategories: ["read", "configuration", "lifecycle"] },
  { domain: "pricing", purpose: "PBV2 pricing, matrices, tiers, rates, and pricing change sets.", relatedDomains: ["products", "quotes", "materials"], skillId: "pricing.pbv2", skillVersion: "v1", capabilityCategories: ["read", "pricing", "configuration"] },
  { domain: "quotes", purpose: "Quote drafting, editing, conversion, and internal quote notes.", relatedDomains: ["orders", "customers_contacts", "pricing"], skillId: "quotes.operations", skillVersion: "v1", capabilityCategories: ["read", "mutation"] },
  { domain: "orders", purpose: "Order creation, editable-order updates, and order lifecycle context.", relatedDomains: ["quotes", "production", "fulfillment"], skillId: "orders.operations", skillVersion: "v1", capabilityCategories: ["read", "mutation", "lifecycle"] },
  { domain: "proofing", purpose: "Proof requirements and proof-related operating knowledge.", relatedDomains: ["products", "prepress", "production"], skillId: "proofing.operations", skillVersion: "v1", capabilityCategories: ["read", "lifecycle"] },
  { domain: "prepress", purpose: "Prepress preparation, files, and workflow context.", relatedDomains: ["proofing", "production", "orders"], skillId: "prepress.operations", skillVersion: "v1", capabilityCategories: ["read", "lifecycle"] },
  { domain: "production", purpose: "Production intake, queue operations, job status, and internal notes.", relatedDomains: ["orders", "prepress", "fulfillment"], skillId: "production.operations", skillVersion: "v1", capabilityCategories: ["read", "mutation", "reporting"] },
  { domain: "fulfillment", purpose: "Shipments, pickup tickets, shipping status, and fulfillment notes.", relatedDomains: ["orders", "production", "invoicing"], skillId: "fulfillment.operations", skillVersion: "v1", capabilityCategories: ["mutation", "lifecycle"] },
  { domain: "invoicing", purpose: "Invoice creation, drafts, sending, and invoice notes.", relatedDomains: ["payments", "orders", "customers_contacts"], skillId: "invoicing.operations", skillVersion: "v1", capabilityCategories: ["mutation", "reporting"] },
  { domain: "payments", purpose: "Manual payment recording and payment notes.", relatedDomains: ["invoicing", "customers_contacts"], skillId: "payments.operations", skillVersion: "v1", capabilityCategories: ["mutation", "reporting"] },
  { domain: "customers_contacts", purpose: "Customer profiles, commercial terms, contacts, and customer analysis.", relatedDomains: ["quotes", "orders", "invoicing", "payments"], skillId: "customers.contacts", skillVersion: "v1", capabilityCategories: ["read", "mutation", "reporting"] },
  { domain: "materials", purpose: "Material selection, inventory, and supplier-related operating context.", relatedDomains: ["products", "pricing", "production"], skillId: "materials.operations", skillVersion: "v1", capabilityCategories: ["read", "configuration"] },
  { domain: "purchasing", purpose: "Vendor and Purchase Order records and supplier purchasing context.", relatedDomains: ["materials", "invoicing"], skillId: "purchasing.operations", skillVersion: "v1", capabilityCategories: ["read"] },
  { domain: "settings_permissions", purpose: "Organization settings and permission concepts; AI policy controls remain unavailable.", relatedDomains: ["products"], skillId: "settings.permissions", skillVersion: "v1", capabilityCategories: ["read", "administration"] },
  { domain: "public_research", purpose: "Public research that remains separate from tenant business authority and persistence references.", relatedDomains: ["products", "materials"], skillId: "research.public", skillVersion: "v1", capabilityCategories: ["research"] },
] as const satisfies readonly OperatorIndexEntry[]);

export function renderOperatorIndexMarkdown(): string {
  const rows = operatorIndex.map((entry) => `| ${entry.domain} | ${entry.skillId}@${entry.skillVersion} | ${entry.relatedDomains.join(", ")} | ${entry.capabilityCategories.join(", ")} | ${entry.purpose} |`).join("\n");
  return `# AI Operator Index\n\n> Generated from \`server/services/assistant/operatorIndex.ts\`. It records domain metadata for the capability inventory. It never grants capabilities or authority.\n\n| Domain | Skill | Related domains | Capability categories | Purpose |\n|---|---|---|---|---|\n${rows}\n`;
}
