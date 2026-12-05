import { z, type ZodTypeAny } from "zod";
import { vendorProfile, purchaseOrderProfile } from '../purchasing/detailViews';
import type { StaffOperationRegistry } from '../../operations';
import {
  vendorSearchInputSchema, vendorSearchResultSchema, vendorGetInputSchema, vendorGetResultSchema,
  purchaseOrderSearchInputSchema, purchaseOrderSearchResultSchema, purchaseOrderGetInputSchema, purchaseOrderGetResultSchema,
} from "@shared/purchasingReadContracts";
import { productionJobListReadDescriptor } from "./productionJobListReadDescriptor";
import { customerResolutionReadDescriptor, investigationGetReadDescriptor, orderSearchReadDescriptor } from "./readToolDescriptors";
import type { AssistantReadSemantics } from "./readToolDescriptor";
import { currentReadinessInput, currentReadinessResult } from "./currentOrderReadinessTool";
import {
  assistantCurrentOrderStatusInputSchema,
  assistantCurrentOrderStatusResultSchema,
  analyticsCustomerBalanceInputSchema,
  analyticsCustomerBalanceResultSchema,
  assistantCustomerSummaryInputSchema,
  assistantCustomerSummaryResultSchema,
  assistantQuoteSearchInputSchema,
  assistantQuoteSearchResultSchema,
  assistantQuoteDetailInputSchema,
  assistantQuoteDetailResultSchema,
  assistantGlobalSearchInputSchema,
  assistantGlobalSearchResultSchema,
  investigationSearchInputSchema,
  investigationSearchResultSchema,
  investigationRelatedInputSchema,
  investigationRelatedResultSchema,
  investigationHistoryInputSchema,
  investigationHistoryResultSchema,
  assistantNavigationCurrentContextInputSchema,
  assistantNavigationCurrentContextResultSchema,
  assistantOperationalSummaryInputSchema,
  assistantOperationalSummaryResultSchema,
  assistantProductionQueueInputSchema,
  assistantProductionQueueResultSchema,
  assistantAttentionSummaryInputSchema,
  assistantAttentionSummaryResultSchema,
  assistantOrderDueSummaryInputSchema,
  assistantOrderDueSummaryResultSchema,
  assistantCompletedJobReportInputSchema,
  assistantCompletedJobReportResultSchema,
  analyticsCustomerProductSalesInputSchema,
  analyticsCustomerProductSalesResultSchema,
  analyticsCustomerUninvoicedOrdersInputSchema,
  analyticsCustomerUninvoicedOrdersResultSchema,
  analyticsInvoiceActivityInputSchema,
  analyticsInvoiceActivityResultSchema,
  assistantInvoiceFilterTotalInputSchema,
  assistantInvoiceFilterTotalResultSchema,
  assistantOrderSummaryInputSchema,
  assistantOrderSummaryResultSchema,
  assistantProductSummaryInputSchema,
  assistantProductSummaryResultSchema,
  assistantProductPricingInputSchema,
  assistantProductPricingResultSchema,
  assistantToolNameValues,
  assistantToolResultEnvelopeSchema,
  type AssistantContextEnvelope,
  type AssistantToolName,
  type AssistantToolResultEnvelope,
} from "@shared/assistantContracts";

/**
 * Trusted execution context is assembled by backend middleware.  Tool inputs
 * intentionally contain no organization, user, route URL, or permission data.
 */
export interface AssistantTrustedToolContext {
  investigationAccess?: import("../investigation/investigationService").InvestigationAccessPolicy;
  scope: { organizationId: string; userId: string };
  actor: { userId: string; email: string | null; organizationRole?: string | null };
  permissions: readonly string[];
  context: AssistantContextEnvelope;
  correlationId: string;
  signal: AbortSignal;
}

export type AssistantToolPermissionPolicy = "internal_staff" | "catalog_read" | "finance_read";
export type AssistantToolDataClassification = "internal" | "restricted_finance";
export type AssistantToolSourceLinkBehavior = "required" | "optional";

/**
 * Tool deadlines are policy, not adapter implementation details.  This cap
 * bounds every individual read while allowing a slower, known multi-query
 * lookup such as an order summary to receive its explicitly registered time.
 */
export const ASSISTANT_PLATFORM_MAX_TOOL_TIMEOUT_MS = 5_000;

export interface AssistantToolAdapter<TInput = unknown> {
  execute(input: TInput, context: AssistantTrustedToolContext): Promise<AssistantToolResultEnvelope>;
}

export interface AssistantToolDefinition<TInput = unknown> {
  name: AssistantToolName;
  version: "v1";
  description: string;
  readOnly: true;
  requiredPermission: AssistantToolPermissionPolicy;
  requiredContext: readonly ("trusted_actor" | "page_context")[];
  inputSchema: ZodTypeAny;
  /** Compact provider-facing schema. The Zod schema remains the execution
   * authority; this prevents native function callers from guessing names. */
  providerInputSchema?: Record<string, unknown>;
  resultSchema: ZodTypeAny;
  maxResults: number;
  timeoutMs: number;
  dataClassification: AssistantToolDataClassification;
  sourceLinkBehavior: AssistantToolSourceLinkBehavior;
  auditCategory: string;
  modelSummarizationAllowed: boolean;
  readSemantics?: AssistantReadSemantics;
  adapter?: AssistantToolAdapter<TInput>;
  nativeOwner?: (registry: StaffOperationRegistry) => boolean;
}

export type AssistantToolAdapters = Partial<Record<AssistantToolName, AssistantToolAdapter>>;

const toolMetadata = {
  "production.list_jobs": productionJobListReadDescriptor,
  "search.global": {
    description: "Find bounded tenant-scoped business records only when the relevant entity is genuinely unresolved. Arguments: query (required text), optional entityType customer|product, optional limit 1–20. For known product discovery, set entityType to product. Never rediscover a trusted task or page-context entity: use its applicable summary, detail, or pricing capability directly with the trusted product reference.",
    requiredPermission: "internal_staff",
    requiredContext: ["trusted_actor"] as const,
    inputSchema: assistantGlobalSearchInputSchema,
    providerInputSchema: { type: "object", additionalProperties: false, required: ["query"], properties: { query: { type: "string", minLength: 1, maxLength: 160 }, entityType: { enum: ["customer", "product"] }, limit: { type: "integer", minimum: 1, maximum: 20 } } },
    resultSchema: assistantGlobalSearchResultSchema,
    maxResults: 20,
    timeoutMs: 3_000,
    dataClassification: "internal",
    sourceLinkBehavior: "required",
    auditCategory: "assistant_search",
    modelSummarizationAllowed: true,
  },
  "investigation.search": {
    description: "Resolve tenant-scoped orders, customers, contacts, quotes, order lines, artwork, production jobs (production_job), fulfillment workspaces, pickup activity, shipments, invoices or payment receipts by identity text. Use resourceTypes ['payment'] for a payment reference; results identify canonical staff receipt IDs, not individual allocation collections. Native receipt identity search is bounded, not a settlement search or exhaustive population; no pagination. Never guess among returned matches. Follow investigation.get and related for receipt allocations, invoices, orders and customer identity. Artwork exposes safe metadata only, never storage locations or files.",
    requiredPermission: "internal_staff", requiredContext: ["trusted_actor"] as const,
    inputSchema: investigationSearchInputSchema,
    providerInputSchema: { type: "object", additionalProperties: false, required: ["query"], properties: { query: { type: "string", minLength: 1, maxLength: 160 }, resourceTypes: { type: "array", items: { enum: ["order", "customer", "contact", "quote", "order_line", "artwork", "production_job", "fulfillment", "pickup_activity", "shipment", "invoice", "payment"] }, minItems: 1, maxItems: 6 }, limit: { type: "integer", minimum: 1, maximum: 20 } } },
    resultSchema: investigationSearchResultSchema, maxResults: 20, timeoutMs: 5_000, dataClassification: "internal", sourceLinkBehavior: "optional", auditCategory: "assistant_investigation_search", modelSummarizationAllowed: true,
  },
  "investigation.get": investigationGetReadDescriptor,
  "investigation.related": {
    description: "Traverse tenant-scoped relationships from resource {type,id}. Use payment with applies_to_invoice for canonical receipt allocations to Invoices; then invoices_order links Invoices to Orders, belongs_to_customer links their customer. Invoice-to-receipt traversal uses applies_to_invoice too. For Orders/jobs use has_production_job. State comes from investigation.get, not relationship membership. Depth <=2, limit <=20, cycles suppressed; edges deduplicate target identities, so use the payment snapshot for per-allocation amounts/refund lineage. Bounded edges with no pagination are not an exhaustive population, even when truncated is false.",
    requiredPermission: "internal_staff", requiredContext: ["trusted_actor"] as const, inputSchema: investigationRelatedInputSchema,
    providerInputSchema: { type: "object", additionalProperties: false, required: ["resource"], properties: { resource: { type: "object", additionalProperties: false, required: ["type", "id"], properties: { type: { enum: ["order", "customer", "contact", "quote", "order_line", "artwork", "production_job", "fulfillment", "pickup_activity", "shipment", "invoice", "payment"] }, id: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9:_-]+$" } } }, relationships: { type: "array", minItems: 1, maxItems: 5, items: { enum: ["belongs_to_customer", "contains_line", "has_production_job", "has_fulfillment_workspace", "has_pickup_activity", "fulfills_order", "invoices_order", "has_contact", "originated_from_quote", "has_artwork", "supersedes_artwork", "applies_to_invoice"] } }, depth: { type: "integer", minimum: 1, maximum: 2 }, limit: { type: "integer", minimum: 1, maximum: 20 } } },
    resultSchema: investigationRelatedResultSchema, maxResults: 20, timeoutMs: 5_000, dataClassification: "internal", sourceLinkBehavior: "required", auditCategory: "assistant_investigation_related", modelSummarizationAllowed: true,
  },
  "investigation.history": {
    description: "Return bounded recorded investigation events plus a clearly marked current snapshot. Events identify their recorded source and do not present inference as history.",
    requiredPermission: "internal_staff", requiredContext: ["trusted_actor"] as const, inputSchema: investigationHistoryInputSchema,
    providerInputSchema: { type: "object", additionalProperties: false, required: ["resource"], properties: { resource: { type: "object" }, limit: { type: "integer", minimum: 1, maximum: 20 } } },
    resultSchema: investigationHistoryResultSchema, maxResults: 20, timeoutMs: 5_000, dataClassification: "internal", sourceLinkBehavior: "required", auditCategory: "assistant_investigation_history", modelSummarizationAllowed: true,
  },
  "quotes.search": {
    description: "Search a bounded tenant-wide quote list without requiring a customer. Arguments are all optional: customer (business name), quoteNumber, lifecycle open or closed, canonical status draft|pending_approval|sent|approved|rejected|expired|converted, createdAtRange {start,end} ISO datetimes, sort newest|oldest|total_desc|total_asc, and limit up to 20. Use lifecycle open for open quotes. Results include quote number, customer, total, canonical status, creation date, and trusted quote/customer references. Quote sent timestamps are not stored; sent quotes are ordered by creation date.",
    requiredPermission: "internal_staff",
    requiredContext: ["trusted_actor"] as const,
    inputSchema: assistantQuoteSearchInputSchema,
    resultSchema: assistantQuoteSearchResultSchema,
    maxResults: 20,
    timeoutMs: 5_000,
    dataClassification: "internal",
    sourceLinkBehavior: "optional",
    auditCategory: "assistant_quote_search",
    modelSummarizationAllowed: true,
  },
  "quotes.get_detail": {
    description: "Return one tenant-scoped quote's customer/contact, canonical status and total, line items, and authoritative quote-to-order relationship. Use a quoteId returned by quotes.search or trusted task context. A relatedOrder state of none is a normal authoritative result; only call orders.get_summary when state is linked.",
    requiredPermission: "internal_staff",
    requiredContext: ["trusted_actor"] as const,
    inputSchema: assistantQuoteDetailInputSchema,
    resultSchema: assistantQuoteDetailResultSchema,
    maxResults: 1,
    timeoutMs: 5_000,
    dataClassification: "internal",
    sourceLinkBehavior: "required",
    auditCategory: "assistant_quote_detail",
    modelSummarizationAllowed: true,
  },
  "customers.get_summary": {
    description: "Return a reduced customer summary with bounded related records. Supply customerId returned by search.global with entityType customer or by investigation.search; never guess an ID from a customer name.",
    requiredPermission: "internal_staff",
    requiredContext: ["trusted_actor"] as const,
    inputSchema: assistantCustomerSummaryInputSchema,
    providerInputSchema: { type: "object", additionalProperties: false, required: ["customerId"], properties: { customerId: { type: "string", minLength: 1, maxLength: 128 } } },
    resultSchema: assistantCustomerSummaryResultSchema,
    maxResults: 10,
    timeoutMs: 3_000,
    dataClassification: "internal",
    sourceLinkBehavior: "required",
    auditCategory: "assistant_customer_summary",
    modelSummarizationAllowed: true,
  },
  "orders.get_summary": {
    description: "Return a reduced read-only operational summary for one tenant-scoped order. Supply either orderId from a trusted lookup or orderNumber as the business document number, not an invented record ID.",
    requiredPermission: "internal_staff",
    requiredContext: ["trusted_actor"] as const,
    inputSchema: assistantOrderSummaryInputSchema,
    providerInputSchema: { type: "object", additionalProperties: false, anyOf: [{ required: ["orderId"] }, { required: ["orderNumber"] }], properties: { orderId: { type: "string", minLength: 1, maxLength: 128 }, orderNumber: { type: "string", minLength: 1, maxLength: 64 } } },
    resultSchema: assistantOrderSummaryResultSchema,
    maxResults: 1,
    // The order summary has a tenant-scoped core lookup plus bounded optional
    // enrichments.  Five seconds is the platform maximum and prevents an
    // outer deadline from pre-empting its registered execution budget.
    timeoutMs: 5_000,
    dataClassification: "internal",
    sourceLinkBehavior: "required",
    auditCategory: "assistant_order_summary",
    modelSummarizationAllowed: true,
  },
  "orders.current_status": {
    description: "Use for 'What is the status of this order?' on an Order page. Reads the open Order's saved workflow state and assigned status pill from PrintersHero. Takes no arguments. If no Order is open, ask which Order the user means.",
    requiredPermission: "internal_staff", requiredContext: ["trusted_actor", "page_context"] as const,
    inputSchema: assistantCurrentOrderStatusInputSchema,
    providerInputSchema: { type: "object", properties: {}, additionalProperties: false },
    resultSchema: assistantCurrentOrderStatusResultSchema, maxResults: 1, timeoutMs: 5_000,
    dataClassification: "internal", sourceLinkBehavior: "required", auditCategory: "assistant_order_status", modelSummarizationAllowed: true,
  },
  "orders.current_readiness": {
    description: "Read the current order's native readiness indicators (Christmas lights), blockers, proof and line states. Use view fulfillment for physical readiness, missing units or fulfillment actions. Read again for current evidence. Report only the native reasons and authority supplied; no immediate action needed is not an overall production-ready verdict. Never execute a correction.",
    requiredPermission: "internal_staff", requiredContext: ["trusted_actor", "page_context"],
    inputSchema: currentReadinessInput, providerInputSchema: { type: "object", additionalProperties: false, properties: { view: { enum: ["operational", "fulfillment"] } } },
    resultSchema: currentReadinessResult, maxResults: 1, timeoutMs: 5_000,
    dataClassification: "internal", sourceLinkBehavior: "required", auditCategory: "assistant_order_readiness", modelSummarizationAllowed: true,
  },
  "orders.search": orderSearchReadDescriptor,
  "products.get_summary": {
    description: "Return a reduced catalog, pricing-engine sheet-layout configuration, and production-routing summary for one product. This is not a calculated customer price. Product-level Allow Rotation / Mixed Sheet Layout is distinct from customer-selectable PBV2 options.",
    requiredPermission: "catalog_read",
    requiredContext: ["trusted_actor"] as const,
    inputSchema: assistantProductSummaryInputSchema,
    providerInputSchema: { type: "object", additionalProperties: false, properties: { productId: { type: "string", minLength: 1, maxLength: 128 }, query: { type: "string", minLength: 1, maxLength: 160 } } },
    resultSchema: assistantProductSummaryResultSchema,
    maxResults: 1,
    timeoutMs: 3_000,
    dataClassification: "internal",
    sourceLinkBehavior: "required",
    auditCategory: "assistant_product_summary",
    modelSummarizationAllowed: true,
  },
  "products.get_pricing": {
    description: "For a standalone named-product request, return authoritative Product pricing-engine configuration and semantic PBV2 pricing for one tenant-scoped product. Use search.global only for genuinely unresolved broad discovery. Product-level Allow Rotation / Mixed Sheet Layout is reported separately from customer-selectable options. This read never changes a product, quote, or order.",
    requiredPermission: "finance_read",
    requiredContext: ["trusted_actor"] as const,
    inputSchema: assistantProductPricingInputSchema,
    providerInputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        productId: { type: "string", minLength: 1, maxLength: 128 }, query: { type: "string", minLength: 1, maxLength: 160 },
        quantity: { type: "number", minimum: 1, maximum: 100000 }, widthIn: { type: "number", maximum: 10000 }, heightIn: { type: "number", maximum: 10000 },
        width: { type: "number", maximum: 10000 }, height: { type: "number", maximum: 10000 }, unit: { enum: ["in", "ft"] },
        optionSelections: { type: "object", additionalProperties: true },
      },
    },
    resultSchema: assistantProductPricingResultSchema,
    maxResults: 1,
    timeoutMs: 5_000,
    dataClassification: "restricted_finance",
    sourceLinkBehavior: "required",
    auditCategory: "assistant_product_pricing",
    modelSummarizationAllowed: true,
  },
  "reports.operational_summary": {
    description: "Return canonical tenant-scoped operational counters for the requested date and timezone.",
    requiredPermission: "internal_staff",
    requiredContext: ["trusted_actor"] as const,
    inputSchema: assistantOperationalSummaryInputSchema,
    resultSchema: assistantOperationalSummaryResultSchema,
    maxResults: 20,
    timeoutMs: 4_000,
    dataClassification: "internal",
    sourceLinkBehavior: "required",
    auditCategory: "assistant_operational_summary",
    modelSummarizationAllowed: true,
  },
  "navigation.get_current_context": {
    description: "Describe only the already validated current PrintersHero page context.",
    requiredPermission: "internal_staff",
    requiredContext: ["trusted_actor", "page_context"] as const,
    inputSchema: assistantNavigationCurrentContextInputSchema,
    resultSchema: assistantNavigationCurrentContextResultSchema,
    maxResults: 1,
    timeoutMs: 1_000,
    dataClassification: "internal",
    sourceLinkBehavior: "optional",
    auditCategory: "assistant_navigation_context",
    modelSummarizationAllowed: true,
  },
  "production.get_queue_summary": {
    description: "Read a bounded tenant-scoped queue of nonterminal production jobs for one configured station or all stations. Optional filters: stationKey (resolved against tenant stations), status queued|in_progress|paused, due overdue|today|tomorrow, includeOverdue, limit 1-20. Omit status for all nonterminal statuses; unfinished is not a status token. Jobs on closed/canceled orders are excluded. Due uses productionDueDate then dueDate then promisedDate, not Orders list dueDate. No pagination or exhaustive job-list guarantee; orderGroups groups only returned jobs. Oldest active job is omitted when deadline filters restrict this queue. No predicted lateness ranking.",
    requiredPermission: "internal_staff",
    requiredContext: ["trusted_actor"] as const,
    inputSchema: assistantProductionQueueInputSchema,
    providerInputSchema: { type: "object", additionalProperties: false, properties: {
      stationKey: { type: "string", minLength: 1, maxLength: 100, pattern: "^[A-Za-z0-9][A-Za-z0-9 _-]*$" },
      status: { enum: ["queued", "in_progress", "paused"] }, due: { enum: ["overdue", "today", "tomorrow"] },
      includeOverdue: { type: "boolean" }, limit: { type: "integer", minimum: 1, maximum: 20 },
    } },
    resultSchema: assistantProductionQueueResultSchema,
    maxResults: 20,
    timeoutMs: 5_000,
    dataClassification: "internal",
    sourceLinkBehavior: "required",
    auditCategory: "assistant_production_queue_summary",
    modelSummarizationAllowed: true,
  },
  "operations.get_attention_summary": {
    description: "Return bounded read-only production deadline and attention categories using canonical operational data.",
    requiredPermission: "internal_staff",
    requiredContext: ["trusted_actor"] as const,
    inputSchema: assistantAttentionSummaryInputSchema,
    resultSchema: assistantAttentionSummaryResultSchema,
    maxResults: 20,
    timeoutMs: 5_000,
    dataClassification: "internal",
    sourceLinkBehavior: "required",
    auditCategory: "assistant_operations_attention_summary",
    modelSummarizationAllowed: true,
  },
  "orders.get_due_summary": {
    description: "Return a bounded tenant-scoped list of unique orders due or overdue, with optional operational counts.",
    requiredPermission: "internal_staff",
    requiredContext: ["trusted_actor"] as const,
    inputSchema: assistantOrderDueSummaryInputSchema,
    resultSchema: assistantOrderDueSummaryResultSchema,
    maxResults: 20,
    timeoutMs: 5_000,
    dataClassification: "internal",
    // An empty due-date report is a successful, bounded read with no order to
    // link to. Non-empty results remain source-linked by the result schema.
    sourceLinkBehavior: "optional",
    auditCategory: "assistant_order_due_summary",
    modelSummarizationAllowed: true,
  },
  "production.get_completed_jobs": {
    description: "Return a bounded tenant-scoped list of completed production jobs for one resolved customer and calendar range.",
    requiredPermission: "internal_staff",
    requiredContext: ["trusted_actor"] as const,
    inputSchema: assistantCompletedJobReportInputSchema,
    resultSchema: assistantCompletedJobReportResultSchema,
    maxResults: 10,
    timeoutMs: 5_000,
    dataClassification: "internal",
    // A valid empty completed-job range has no record to link to. Each
    // non-empty row still requires both a production-job and order link.
    sourceLinkBehavior: "optional",
    auditCategory: "assistant_completed_job_report",
    modelSummarizationAllowed: true,
  },
  "analytics.resolve_customer": customerResolutionReadDescriptor,
  "analytics.customer_product_sales": {
    description: "Aggregate bounded posted invoice-line sales for one resolved customer and date range.",
    requiredPermission: "finance_read",
    requiredContext: ["trusted_actor"] as const,
    inputSchema: analyticsCustomerProductSalesInputSchema,
    resultSchema: analyticsCustomerProductSalesResultSchema,
    maxResults: 25,
    timeoutMs: 5_000,
    dataClassification: "restricted_finance",
    sourceLinkBehavior: "required",
    auditCategory: "assistant_analytics_customer_product_sales",
    modelSummarizationAllowed: true,
  },
  "analytics.customer_uninvoiced_orders": {
    description: "Return bounded operational order value and billing context, not revenue or current customer balance. Requires customer {id?,name?} and dateRange {start,end}; optional limit 1-25. The total covers returned orders only.",
    requiredPermission: "finance_read",
    requiredContext: ["trusted_actor"] as const,
    inputSchema: analyticsCustomerUninvoicedOrdersInputSchema,
    providerInputSchema: { type: "object", additionalProperties: false, required: ["customer", "dateRange"], properties: { customer: { type: "object", additionalProperties: false, anyOf: [{ required: ["id"] }, { required: ["name"] }], properties: { id: { type: "string" }, name: { type: "string" } } }, dateRange: { type: "object", additionalProperties: false, required: ["start", "end"], properties: { start: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" }, end: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" } } }, limit: { type: "integer", minimum: 1, maximum: 25 } } },
    resultSchema: analyticsCustomerUninvoicedOrdersResultSchema,
    maxResults: 25,
    timeoutMs: 5_000,
    dataClassification: "restricted_finance",
    sourceLinkBehavior: "required",
    auditCategory: "assistant_analytics_customer_uninvoiced_orders",
    modelSummarizationAllowed: true,
  },
  "analytics.invoice_activity": {
    description: "Release a bounded tenant-scoped list of posted invoice facts for a calendar range. Requires dateRange {start,end}; optional statuses, customerId from a trusted result, limit 1-200. Never send customer, query, or balance arguments. Date-limited or truncated rows cannot establish current customer balance; use analytics.customer_balance. Use analysis.run for grouping, comparisons, percentages, or rankings.",
    requiredPermission: "finance_read",
    requiredContext: ["trusted_actor"] as const,
    inputSchema: analyticsInvoiceActivityInputSchema,
    providerInputSchema: { type: "object", additionalProperties: false, required: ["dateRange"], properties: { dateRange: { type: "object", additionalProperties: false, required: ["start", "end"], properties: { start: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" }, end: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" } } }, statuses: { type: "array", minItems: 1, maxItems: 6, items: { enum: ["finalized", "billed", "sent", "partially_paid", "overdue", "paid"] } }, customerId: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 200 } } },
    resultSchema: analyticsInvoiceActivityResultSchema,
    maxResults: 200,
    timeoutMs: 5_000,
    dataClassification: "restricted_finance",
    sourceLinkBehavior: "required",
    auditCategory: "assistant_analytics_invoice_activity",
    modelSummarizationAllowed: true,
  },
  "analytics.invoice_filter_total": {
    description: "Return the full tenant-scoped Invoice count and invoice-total sum by currency for the Invoice page's named Ready to Finalize filter or its current filters. Ready to Finalize is a page preset (completed job/fulfillment and never successfully sent), not an Invoice status enum. No date range or 200-row cap. Use named_filter for 'ready to finalize'; current_filtered for 'these filtered invoices'; current_page or selected_rows only when explicitly requested. The metric is Invoice total, not balance or collected revenue.",
    requiredPermission: "finance_read", requiredContext: ["trusted_actor"] as const,
    inputSchema: assistantInvoiceFilterTotalInputSchema,
    providerInputSchema: { type: "object", additionalProperties: false, required: ["scope"], properties: {
      scope: { enum: ["named_filter", "current_filtered", "current_page", "selected_rows"] },
      namedFilter: { enum: ["ready_to_finalize"] },
    } },
    resultSchema: assistantInvoiceFilterTotalResultSchema, maxResults: 20, timeoutMs: 5_000,
    dataClassification: "restricted_finance", sourceLinkBehavior: "required",
    auditCategory: "assistant_analytics_invoice_filter_total", modelSummarizationAllowed: true,
  },
  "analytics.customer_balance": {
    description: "Read current customer invoice outstanding from the authoritative tenant-scoped Accounts Receivable summary, including qualifying reconciled historical A/R. Requires customer {id?,name?}; no date range or pagination. Supply the exact customer name or a trusted id. This is invoice outstanding, not uninvoiced order value or a net balance after unapplied account credits. Never infer zero if this read fails.",
    requiredPermission: "finance_read",
    requiredContext: ["trusted_actor"] as const,
    inputSchema: analyticsCustomerBalanceInputSchema,
    providerInputSchema: { type: "object", additionalProperties: false, required: ["customer"], properties: { customer: { type: "object", additionalProperties: false, anyOf: [{ required: ["id"] }, { required: ["name"] }], properties: { id: { type: "string", minLength: 1, maxLength: 128 }, name: { type: "string", minLength: 1, maxLength: 240 } } } } },
    resultSchema: analyticsCustomerBalanceResultSchema,
    maxResults: 1,
    timeoutMs: 5_000,
    dataClassification: "restricted_finance",
    sourceLinkBehavior: "required",
    auditCategory: "assistant_analytics_customer_balance",
    modelSummarizationAllowed: true,
  },
  "vendors.search": {
    description: "Search the current organization's Vendors by name or contact information. Returns one bounded native page with vendor IDs for detail reads.",
    requiredPermission: "internal_staff", requiredContext: ["trusted_actor"] as const,
    inputSchema: vendorSearchInputSchema, resultSchema: vendorSearchResultSchema,
    maxResults: 20, timeoutMs: 5_000, dataClassification: "internal", sourceLinkBehavior: "optional",
    auditCategory: "assistant_vendor_search", modelSummarizationAllowed: true,
  },
  "vendors.get": {
    nativeOwner: registry => registry.implementsRead(vendorProfile),
    description: "Read one tenant-scoped Vendor profile by a resolved vendor ID, including purchasing terms and contacts.",
    requiredPermission: "internal_staff", requiredContext: ["trusted_actor"] as const,
    inputSchema: vendorGetInputSchema, resultSchema: vendorGetResultSchema,
    maxResults: 1, timeoutMs: 5_000, dataClassification: "internal", sourceLinkBehavior: "required",
    auditCategory: "assistant_vendor_detail", modelSummarizationAllowed: true,
  },
  "purchase_orders.search": {
    description: "Search and page native Purchase Orders by vendor ID, saved status, PO number or note text, and issue dates. Use vendors.search to resolve a vendor first; follow a returned PO ID with purchase_orders.get.",
    requiredPermission: "finance_read", requiredContext: ["trusted_actor"] as const,
    inputSchema: purchaseOrderSearchInputSchema, resultSchema: purchaseOrderSearchResultSchema,
    maxResults: 20, timeoutMs: 5_000, dataClassification: "restricted_finance", sourceLinkBehavior: "optional",
    auditCategory: "assistant_purchase_order_search", modelSummarizationAllowed: true,
  },
  "purchase_orders.get": {
    nativeOwner: registry => registry.implementsRead(purchaseOrderProfile),
    description: "Read one tenant-scoped Purchase Order with vendor, related Order, charges, received quantities, and line items. Stored payment instructions and raw vendor document bytes are excluded.",
    requiredPermission: "finance_read", requiredContext: ["trusted_actor"] as const,
    inputSchema: purchaseOrderGetInputSchema, resultSchema: purchaseOrderGetResultSchema,
    maxResults: 1, timeoutMs: 5_000, dataClassification: "restricted_finance", sourceLinkBehavior: "required",
    auditCategory: "assistant_purchase_order_detail", modelSummarizationAllowed: true,
  },
} satisfies Record<AssistantToolName, Omit<AssistantToolDefinition, "name" | "version" | "readOnly" | "adapter">>;

export function createAssistantToolRegistry(adapters: AssistantToolAdapters = {}): ReadonlyMap<AssistantToolName, AssistantToolDefinition> {
  const tools = assistantToolNameValues.map((name) => [
    name,
    {
      name,
      version: "v1" as const,
      readOnly: true as const,
      ...toolMetadata[name],
      ...(adapters[name] ? { adapter: adapters[name] } : {}),
    },
  ] as const);
  for (const [, tool] of tools) {
    if (!Number.isInteger(tool.timeoutMs) || tool.timeoutMs <= 0 || tool.timeoutMs > ASSISTANT_PLATFORM_MAX_TOOL_TIMEOUT_MS) {
      throw new Error(`Assistant tool ${tool.name} has an unsafe timeout policy.`);
    }
  }
  return new Map(tools);
}

/** The authoritative, static assistant read-tool allowlist. Runtime adapters
 * may be injected, but cannot introduce another tool or alter its policy. */
export const assistantToolRegistry = createAssistantToolRegistry();

const ignoredIdentityArgumentKeys = new Set([
  "organizationid", "orgid", "tenantid", "userid", "permissions", "permission", "role", "roles",
]);
const forbiddenArgumentKeys = new Set(["url", "href", "sql", "querysql", "servicename"]);

/** Strip identity and authorization values proposed by a model. The trusted
 * context remains the sole source of those values. */
export function stripUntrustedModelIdentity(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripUntrustedModelIdentity);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter(([key]) => !ignoredIdentityArgumentKeys.has(key.replace(/[_-]/g, "").toLowerCase()))
    .map(([key, nested]) => [key, stripUntrustedModelIdentity(nested)]));
}

export function containsForbiddenModelArgument(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsForbiddenModelArgument);
  if (!value || typeof value !== "object") return false;
  return Object.entries(value as Record<string, unknown>).some(([key, nested]) => (
    forbiddenArgumentKeys.has(key.replace(/[_-]/g, "").toLowerCase())
    || containsForbiddenModelArgument(nested)
  ));
}

export function isAuthorizedForAssistantTool(
  policy: AssistantToolPermissionPolicy,
  context: Pick<AssistantTrustedToolContext, "permissions">,
): boolean {
  const permissions = new Set(context.permissions.map((permission) => permission.trim().toLowerCase()));
  // Portal identities are never granted this backend-only marker.  Route
  // integration must derive it from authenticated staff identity, never input.
  if (!permissions.has("assistant.internal_staff")) return false;
  if (policy === "catalog_read") return permissions.has("catalog.read") || permissions.has("catalog:read");
  if (policy === "finance_read") return permissions.has("finance.read") || permissions.has("finance:read");
  return true;
}

export function validateAssistantToolResult(
  tool: AssistantToolDefinition,
  rawResult: unknown,
): AssistantToolResultEnvelope {
  const envelope = assistantToolResultEnvelopeSchema.parse(rawResult);
  if (!Object.prototype.hasOwnProperty.call(rawResult as object, "data")) {
    throw new z.ZodError([{ code: z.ZodIssueCode.custom, path: ["data"], message: "Tool result data is required." }]);
  }
  if (envelope.status === "succeeded" || envelope.status === "partial") {
    if (tool.sourceLinkBehavior === "required" && envelope.provenance!.sourceLinks.length === 0) {
      throw new z.ZodError([{
        code: z.ZodIssueCode.custom,
        path: ["provenance", "sourceLinks"],
        message: "This tool requires at least one internal source link.",
      }]);
    }
    return { ...envelope, data: tool.resultSchema.parse(envelope.data) };
  }
  if (envelope.data !== null) {
    throw new z.ZodError([{ code: z.ZodIssueCode.custom, path: ["data"], message: "Non-successful tool results must not expose data." }]);
  }
  return envelope;
}
