import {
  assistantOrderSearchInputSchema, assistantOrderSearchResultSchema,
  investigationGetInputSchema, investigationGetResultSchema,
  analyticsResolveCustomerInputSchema, analyticsResolveCustomerResultSchema,
} from "@shared/assistantContracts";
import { defineAssistantReadTool } from "./readToolDescriptor";

// These are entries of toolRegistry, not an independently callable allowlist.
// Contracts, read policy and the actual execution factory live together.
export const orderSearchReadDescriptor = defineAssistantReadTool({
  name: "orders.search",
  description: "Search, filter, sort and page tenant Orders using the native Orders repository. Use resolved customerId for one customer, not free-text query. Filters apply before ranking/paging; totalMatchingOrders counts the filtered population, returnedOrders and statusGrouping cover only this returned page. Groups contain observed saved statusPillId/value (legacy status fallback explicitly marked), never invented or zero-count states; status is not lifecycle state. summary contains existing native row labels/proof/production evidence only, not shipping eligibility. status filter/sort use legacy Order status; use resolved statusPillId/statusPillIds for pills (empty IDs matches none). state uses native list buckets: open excludes manually Complete pills, production_complete also includes lifecycle-open manually Complete Orders. Alternatively states selects persisted lifecycle values: use [open,production_complete] for nonterminal/unclosed Orders, not a fictional active state; do not combine state and states. No list bucket is active production-job qualification. due uses native active-Order dueDate semantics: excludes closed/canceled and operationally_complete legacy status, in tenant timezone. due_date_asc ranks oldest Order dueDate, not job deadlines. Do not interpret free text as workflow filtering. Use production reads for active jobs and orders.get_summary for one exact Order.",
  requiredPermission: "internal_staff", requiredContext: ["trusted_actor"],
  inputSchema: assistantOrderSearchInputSchema, resultSchema: assistantOrderSearchResultSchema,
  maxResults: 20, timeoutMs: 5_000, dataClassification: "internal", sourceLinkBehavior: "optional",
  auditCategory: "assistant_order_search", modelSummarizationAllowed: true,
  readSemantics: { classification: "read", sideEffects: ["execution_audit"], coverage: "native_filtered_page", pagination: "page", completeness: "totalMatchingOrders counts the native filtered population; orders and statusGrouping cover only pagination.page, not global status totals. An empty later page does not establish zero matches. Native count, rows and summaries use separate reads, not one atomic snapshot." },
  createHandler: async () => (await import("./orderSearchTools")).createAssistantOrderSearchTool(),
});

export const investigationGetReadDescriptor = defineAssistantReadTool({
  name: "investigation.get",
  description: "Return one compact current snapshot for a resolved tenant-scoped investigation resource. For production jobs use resource {type:'production_job',id}. For payments use type payment with the canonical receipt id (batch-, advance- or payment-prefixed) returned by investigation.search or related. Payment snapshots use the native staff receipt read, actual recorded method and receipt-grain totals, with at most 20 allocation entries and explicit allocationCount/allocationsTruncated. Refund allocations retain originalPaymentId; do not sum entries as new collections, infer settlement or net customer balance. An Order summary is not proof that related resources lack a fact; follow investigation.related before drawing an absence conclusion.",
  requiredPermission: "internal_staff", requiredContext: ["trusted_actor"],
  inputSchema: investigationGetInputSchema, resultSchema: investigationGetResultSchema,
  maxResults: 1, timeoutMs: 5_000, dataClassification: "internal", sourceLinkBehavior: "required",
  auditCategory: "assistant_investigation_get", modelSummarizationAllowed: true,
  readSemantics: { classification: "read", sideEffects: ["execution_audit"], coverage: "single_resource_snapshot", pagination: "none", completeness: "One current resource snapshot, not exhaustive related resources or history. Nested fulfillment lists retain existing bounded service coverage." },
  createHandler: async () => (await import("./investigationTools")).createAssistantInvestigationGetTool(),
});

export const customerResolutionReadDescriptor = defineAssistantReadTool({
  name: "analytics.resolve_customer",
  description: "Resolve a bounded tenant-scoped customer reference for analytical reporting. Supply query (customer or contact identity text). Ambiguous candidates are partial evidence, not permission to choose a customer or proof of global uniqueness. No pagination.",
  requiredPermission: "finance_read", requiredContext: ["trusted_actor"],
  inputSchema: analyticsResolveCustomerInputSchema, resultSchema: analyticsResolveCustomerResultSchema,
  maxResults: 10, timeoutMs: 3_000, dataClassification: "restricted_finance", sourceLinkBehavior: "required",
  auditCategory: "assistant_analytics_customer_resolution", modelSummarizationAllowed: true,
  readSemantics: { classification: "read", sideEffects: ["execution_audit"], coverage: "bounded_identity_candidates", pagination: "none", completeness: "Existing resolver confidence is authoritative. Up to ten alternatives; ambiguous results stay partial and must not be auto-selected." },
  createHandler: async () => (await import("./analyticsReportingTools")).createAssistantCustomerResolutionTool(),
});
