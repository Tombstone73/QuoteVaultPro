import { productionJobListInputSchema, productionJobListResultSchema } from "@shared/productionJobList";
import { isAuthorizedForAssistantTool, type AssistantToolAdapter } from "./toolRegistry";
import type { listProductionJobs } from "../productionJobList";
import { isTerminalProductionStatus } from "@shared/operationalState";

export function createProductionJobListTool(deps: { list?: typeof listProductionJobs; now?: () => Date } = {}): AssistantToolAdapter {
  return { async execute(rawInput, context) {
    const parsed = productionJobListInputSchema.parse(rawInput);
    const input = {...parsed, completion: parsed.completion ?? (parsed.status && isTerminalProductionStatus(parsed.status) ? "terminal" as const : "unfinished" as const)};
    // Registry/orchestration owns current native-equivalent internal staff auth.
    // Fail closed on direct adapter misuse too; never accept scope in arguments.
    if (!isAuthorizedForAssistantTool("internal_staff", context)) return {status: "permission_denied", data: null};
    const list = deps.list ?? (await import("../productionJobList")).listProductionJobs;
    const { rows } = await list(context.scope.organizationId, { ...input, productionOnly: true });
    const totalMatchingJobs = rows.length;
    const offset = (input.page - 1) * input.pageSize;
    const selected = rows.slice(offset, offset + input.pageSize);
    const capturedAt = (deps.now ?? (() => new Date()))().toISOString();
    const limitation = "Native Production queue population only; excludes fulfillment-station jobs. Job state is not Order completion, physical readiness or shipment status. Fresh pages are not a frozen snapshot.";
    const data = productionJobListResultSchema.parse({
      jobs: selected.map(row => ({
        jobId: row.id, orderId: row.orderId, orderNumber: row.displayNumber || row.orderNumber,
        lineItemId: row.lineItemId, customerId: row.customerId, customerName: row.customerName,
        stationKey: row.stationKey, stepKey: row.stepKey, status: row.status,
        orderState: row.orderState, orderStatus: row.orderStatus,
        dueDate: row.dueDate ? new Date(row.dueDate).toISOString() : null,
        href: `/production/jobs/${row.id}`,
      })),
      totalMatchingJobs,
      pagination: {page: input.page, pageSize: input.pageSize, totalPages: Math.ceil(totalMatchingJobs / input.pageSize), hasMore: offset + selected.length < totalMatchingJobs},
      appliedFilters: input, coverage: "native_production_queue_page", limitation,
    });
    const partial = selected.length < totalMatchingJobs;
    return {
      status: partial ? "partial" : "succeeded", data,
      ...(partial ? {warning: `This page contains ${selected.length} of ${totalMatchingJobs} native matching Production jobs. ${limitation}`} : {}),
      provenance: {freshness: {capturedAt}, sourceLinks: selected.slice(0, 10).map(row => ({label: `Production job for Order ${row.orderNumber}`, href: `/production/jobs/${row.id}`, entityType: "production_job" as const, entityId: row.id, capturedAt}))},
    };
  }};
}
