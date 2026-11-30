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
  description: "Search, filter, sort and page the current tenant's Orders using the native Orders UI query. Filters apply before ranking/paging; inspect totalMatchingOrders and pagination before claiming completeness. status and status sort use the legacy Order status, not the displayed pill; use resolved statusPillId/statusPillIds for pill filtering (empty IDs matches none). state uses native list buckets (open/production_complete/closed/canceled), not active production-job qualification. due uses the native active-Order dueDate calendar filter in the organization's timezone; due_date_asc ranks oldest Order dueDate first, not production-job deadlines. Do not interpret free-text query as workflow filtering. Use existing production reads for active jobs and orders.get_summary for one exact Order.",
  requiredPermission: "internal_staff", requiredContext: ["trusted_actor"],
  inputSchema: assistantOrderSearchInputSchema, resultSchema: assistantOrderSearchResultSchema,
  maxResults: 20, timeoutMs: 5_000, dataClassification: "internal", sourceLinkBehavior: "optional",
  auditCategory: "assistant_order_search", modelSummarizationAllowed: true,
  readSemantics: { classification: "read", sideEffects: ["execution_audit"], coverage: "native_filtered_page", pagination: "page", completeness: "totalMatchingOrders counts the native filtered population; orders covers only pagination.page. An empty later page does not establish zero matches." },
  createHandler: async () => (await import("./orderSearchTools")).createAssistantOrderSearchTool(),
});

export const investigationGetReadDescriptor = defineAssistantReadTool({
  name: "investigation.get",
  description: "Return one compact current snapshot for a resolved tenant-scoped investigation resource. For production jobs use resource {type:'production_job',id}; the snapshot includes the owning order, linked line, station, step and persisted status. An Order summary is not proof that related resources lack a fact; follow investigation.related for jobs, fulfillment quantities or pickup activity before drawing an absence conclusion.",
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
