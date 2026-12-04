import { z } from "zod";
import { investigationGetInputSchema, investigationResourceInputSchema } from "@shared/investigationContracts";
import type { InvestigationAccessPolicy } from "../investigation/investigationService";
import { readInputJsonSchema } from "../assistant/readToolDescriptor";

// External v1 contract. Internal investigation additions are not MCP opt-ins.
export const mcpInvestigationAccess = {
  resourceTypes: ["order", "customer", "order_line", "production_job", "fulfillment", "pickup_activity", "shipment", "invoice", "contact", "quote", "artwork"],
  relationships: ["belongs_to_customer", "contains_line", "has_production_job", "has_fulfillment_workspace", "has_pickup_activity", "fulfills_order", "invoices_order", "has_contact", "originated_from_quote", "has_artwork", "supersedes_artwork"],
} as const satisfies InvestigationAccessPolicy;
const type = z.enum(mcpInvestigationAccess.resourceTypes);
const resource = investigationResourceInputSchema.extend({ type });
// The original compact provider schemas used a different display order.
const providerTypes = { enum: ["order", "customer", "contact", "quote", "order_line", "artwork", "production_job", "fulfillment", "pickup_activity", "shipment", "invoice"] satisfies Array<typeof type._type> };
const limit = { type: "integer", minimum: 1, maximum: 20 };
const providerResource = { type: "object", additionalProperties: false, required: ["type", "id"], properties: { type: providerTypes, id: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9:_-]+$" } } };

export const investigationSurface: Partial<Record<string, { description: string; inputSchema: Record<string, unknown>; selectors: z.ZodTypeAny }>> = {
  "investigation.search": {
    description: "Resolve tenant-scoped orders, customers, contacts, quotes, order lines, artwork, production jobs (production_job), fulfillment workspaces, pickup activity, shipments, or invoices by identity text. This is bounded identity discovery, not an exhaustive or status-qualified job list; no pagination. Never guess among returned matches. Use investigation.related with has_production_job for orders to jobs or jobs to orders, and investigation.get for current job state. Artwork exposes safe metadata only, never storage locations or files.",
    inputSchema: { type: "object", additionalProperties: false, required: ["query"], properties: { query: { type: "string", minLength: 1, maxLength: 160 }, resourceTypes: { type: "array", items: providerTypes, minItems: 1, maxItems: 6 }, limit } },
    selectors: z.object({ resourceTypes: type.array().optional() }),
  },
  "investigation.get": {
    description: "Return one compact current snapshot for a resolved tenant-scoped investigation resource. For production jobs use resource {type:'production_job',id}; the snapshot includes the owning order, linked line, station, step and persisted status. An Order summary is not proof that related resources lack a fact; follow investigation.related for jobs, fulfillment quantities or pickup activity before drawing an absence conclusion.",
    inputSchema: readInputJsonSchema(investigationGetInputSchema.extend({ resource })), selectors: z.object({ resource }),
  },
  "investigation.related": {
    description: "Traverse tenant-scoped relationships from resource {type,id}. For orders to production jobs use type order and relationships ['has_production_job']; for jobs to orders use type production_job with that same relationship. Job state comes from investigation.get, not relationship membership. Also follows lines, customers, fulfillment workspaces and pickup activity. Depth <=2, limit <=20, cycles suppressed; bounded edges with no pagination are not an exhaustive or unfinished-job list, even when truncated is false.",
    inputSchema: { type: "object", additionalProperties: false, required: ["resource"], properties: { resource: providerResource, relationships: { type: "array", minItems: 1, maxItems: 5, items: { enum: mcpInvestigationAccess.relationships } }, depth: { type: "integer", minimum: 1, maximum: 2 }, limit } },
    selectors: z.object({ resource, relationships: z.enum(mcpInvestigationAccess.relationships).array().optional() }),
  },
  "investigation.history": {
    description: "Return bounded recorded investigation events plus a clearly marked current snapshot. Events identify their recorded source and do not present inference as history.",
    inputSchema: { type: "object", additionalProperties: false, required: ["resource"], properties: { resource: { type: "object" }, limit } }, selectors: z.object({ resource }),
  },
};
