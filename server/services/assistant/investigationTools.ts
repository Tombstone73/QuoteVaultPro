import {
  investigationGetInputSchema,
  investigationGetResultSchema,
  investigationHistoryInputSchema,
  investigationHistoryResultSchema,
  investigationRelatedInputSchema,
  investigationRelatedResultSchema,
  investigationSearchInputSchema,
  investigationSearchResultSchema,
  type InvestigationResourceReference,
  type AssistantSourceLink,
  type AssistantToolResultEnvelope,
} from "@shared/assistantContracts";
import { InvestigationAccessError, InvestigationService } from "../investigation/investigationService";
import type { AssistantToolAdapter, AssistantToolAdapters, AssistantTrustedToolContext } from "./toolRegistry";
import type { z } from "zod";

const entityTypes = new Set(["customer", "contact", "order", "order_line", "production_job", "fulfillment", "pickup_activity", "shipment", "quote", "product", "invoice"]);
const source = (resource: InvestigationResourceReference, capturedAt: string): AssistantSourceLink => ({
  label: resource.label.slice(0, 160),
  href: resource.href,
  ...(entityTypes.has(resource.type) ? { entityType: resource.type as AssistantSourceLink["entityType"] } : {}),
  entityId: resource.id,
  capturedAt,
});

function envelope(status: "succeeded" | "partial" | "not_found", data: unknown, resources: readonly InvestigationResourceReference[]): AssistantToolResultEnvelope {
  if (status === "not_found") return { status, data: null };
  const capturedAt = new Date().toISOString();
  return { status, data, provenance: { sourceLinks: resources.slice(0, 10).map((resource) => source(resource, capturedAt)), freshness: { capturedAt } } };
}

function withInvestigationAccess<T>(adapter: AssistantToolAdapter<T>): AssistantToolAdapter<T> {
  return { async execute(input, context) {
    try { return await adapter.execute(input, context); }
    catch (error) {
      if (error instanceof InvestigationAccessError) return { status: "permission_denied", data: null };
      throw error;
    }
  } };
}

/** Operator-facing bridge for the reusable resource service. The adapter owns
 * presentation/provenance only; identity, tenant scope, and grants stay in
 * the registry's trusted context. */
const scope = (context: AssistantTrustedToolContext) => ({ organizationId: context.scope.organizationId, permissions: context.permissions, investigationAccess: context.investigationAccess });

export function createAssistantInvestigationToolAdapters(service = new InvestigationService()): AssistantToolAdapters {
  const adapters: AssistantToolAdapters = {
    "investigation.search": { async execute(rawInput, context) {
      const input = investigationSearchInputSchema.parse(rawInput); const result = await service.search(scope(context), input);
      if (result.status === "not_found") return envelope(result.status, null, []);
      const data = investigationSearchResultSchema.parse(result.data);
      return { ...envelope(data.matches.length >= input.limit ? "partial" : result.status, data, data.matches.map((match) => match.resource)),
        warning: "Bounded identity matches, not an exhaustive or status-qualified population. No pagination; one returned match does not establish global uniqueness." };
    } },
    "investigation.get": createAssistantInvestigationGetTool(service),
    "investigation.related": { async execute(rawInput, context) {
      const input = investigationRelatedInputSchema.parse(rawInput); const result = await service.related(scope(context), input);
      if (result.status === "not_found") return envelope(result.status, null, []);
      const data = investigationRelatedResultSchema.parse(result.data);
      return { ...envelope(data.edges.length >= input.limit ? "partial" : result.status, data, [data.root, ...data.edges.flatMap((edge) => [edge.from, edge.to])]),
        warning: "Bounded relationship edges with no pagination; underlying reads also have per-relation caps. truncated=false does not certify an exhaustive job list. Read each job snapshot for its current status." };
    } },
    "investigation.history": { async execute(rawInput, context) {
      const input = investigationHistoryInputSchema.parse(rawInput); const result = await service.history(scope(context), input);
      if (result.status === "not_found") return envelope(result.status, null, []);
      const data = investigationHistoryResultSchema.parse(result.data);
      return envelope(result.status, data, [data.resource, ...data.events.map((event) => event.resource)]);
    } },
  };
  return Object.fromEntries(Object.entries(adapters).map(([name, adapter]) => [name, withInvestigationAccess(adapter!)]));
}

export function createAssistantInvestigationGetTool(service: Pick<InvestigationService, "get"> = new InvestigationService()): AssistantToolAdapter<z.output<typeof investigationGetInputSchema>> {
  return withInvestigationAccess({ async execute(rawInput, context) {
    const input = investigationGetInputSchema.parse(rawInput);
    const result = await service.get(scope(context), input.resource);
    if (result.status === "not_found") return envelope(result.status, null, []);
    const data = investigationGetResultSchema.parse(result.data);
    if (data.snapshot.type === "payment" && data.snapshot.allocationsTruncated) {
      return { ...envelope("partial", data, [data.snapshot.resource]), warning: "Payment receipt allocation entries are capped at 20. allocationCount covers the native receipt's entries; totals come from the full native receipt, not this slice. No pagination is available; omitted allocations do not prove an Invoice was unpaid." };
    }
    if (data.snapshot.type === "fulfillment" && (data.snapshot.shipments.length >= 20 || data.snapshot.pickupActivities.length >= 20)) {
      // The native snapshot slices both reference lists to 20 without exposing
      // their full counts. Hitting the cap is potentially incomplete evidence,
      // not proof of truncation or a basis for inventing matching totals.
      return {
        ...envelope("partial", data, [data.snapshot.resource]),
        warning: "Fulfillment shipment or pickup activity references reached the native cap of 20. These lists may be incomplete; total matching record counts are not established and no pagination is available.",
      };
    }
    return envelope(result.status, data, [data.snapshot.resource]);
  } });
}

export { InvestigationAccessError };
