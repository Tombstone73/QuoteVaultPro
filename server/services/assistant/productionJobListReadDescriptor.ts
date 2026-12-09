import { productionJobListInputSchema, productionJobListResultSchema } from "@shared/productionJobList";
import { defineAssistantReadTool } from "./readToolDescriptor";

export const productionJobListReadDescriptor = defineAssistantReadTool({
  name: "production.list_jobs",
  description: "List current tenant Production jobs with native Production-board filtering, sorting and paging. Resolve customerId first for customer-filtered jobs; orderId, persisted orderState and station are optional exact filters. completion unfinished uses the native current-owner queue and excludes terminal jobs; terminal and all include history, not current-owner qualification. When completion is omitted, exact terminal status selects terminal history, otherwise unfinished is the default. Contradictory status/completion rejects. Optional status is an exact persisted job status, not an Order status. Station accepts configured native station keys/aliases, not names inferred as routes. Fulfillment-station jobs are excluded; no shipment, physical readiness or fulfillment completion is implied. Filters and native board sorting run before pagination. Inspect totalMatchingJobs and pagination.hasMore; an empty later page is not zero overall. Native current queue omits run-managed/superseded work, so this is not all database unfinished records. Reads are fresh but separate pages are not a frozen snapshot.",
  requiredPermission: "internal_staff", requiredContext: ["trusted_actor"],
  inputSchema: productionJobListInputSchema, resultSchema: productionJobListResultSchema,
  maxResults: 20, timeoutMs: 5000, dataClassification: "internal", sourceLinkBehavior: "optional",
  auditCategory: "assistant_production_job_list", modelSummarizationAllowed: true,
  readSemantics: {classification: "read", sideEffects: ["execution_audit"], coverage: "native_filtered_page", pagination: "page", completeness: "Exact native filtered queue count before output paging, not all unfinished database jobs. Pages are fresh reads, not a frozen cross-page snapshot."},
  createHandler: async () => (await import("./productionJobListTool")).createProductionJobListTool(),
});
