export type ProductionQueueSortBy = "newest" | "oldest" | "due_date" | "customer" | "priority" | "status";
export type ProductionQueueSortDirection = "asc" | "desc";

function compareNullableDates(left: unknown, right: unknown, direction: ProductionQueueSortDirection): number {
  const missingValue = direction === "asc" ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
  const leftTime = left ? new Date(left as any).getTime() : missingValue;
  const rightTime = right ? new Date(right as any).getTime() : missingValue;
  const safeLeft = Number.isFinite(leftTime) ? leftTime : missingValue;
  const safeRight = Number.isFinite(rightTime) ? rightTime : missingValue;
  if (safeLeft === safeRight) return 0;
  return direction === "asc" ? safeLeft - safeRight : safeRight - safeLeft;
}
function compareStrings(left: unknown, right: unknown, direction: ProductionQueueSortDirection): number {
  const comparison = String(left ?? "").localeCompare(String(right ?? ""), undefined, { sensitivity: "base", numeric: true });
  return direction === "asc" ? comparison : -comparison;
}
function priorityRank(value: unknown): number {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (normalized === "rush" || normalized === "urgent") return 0;
  if (normalized === "high") return 1;
  if (normalized === "normal" || normalized === "standard") return 2;
  if (normalized === "low") return 3;
  return 4;
}
function statusRank(value: unknown): number {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (normalized === "in_progress") return 0;
  if (normalized === "paused") return 1;
  if (normalized === "queued") return 2;
  if (normalized === "done" || normalized === "completed") return 3;
  return 4;
}
/** Exact native board's post-query comparator, shared before read pagination. */
export function sortProductionQueueJobs<T extends {
  id?: string | null; status?: string | null; createdAt?: unknown; updatedAt?: unknown;
  order?: {customerName?: string | null; dueDate?: unknown; priority?: string | null; orderNumber?: string | null};
}>(jobs: T[], sortBy: ProductionQueueSortBy, sortDirection: ProductionQueueSortDirection): T[] {
  return [...jobs].sort((left, right) => {
    let comparison = 0;
    switch (sortBy) {
      case "newest": comparison = compareNullableDates(left.createdAt, right.createdAt, "desc"); break;
      case "oldest": comparison = compareNullableDates(left.createdAt, right.createdAt, "asc"); break;
      case "due_date": comparison = compareNullableDates(left.order?.dueDate, right.order?.dueDate, sortDirection); break;
      case "customer": comparison = compareStrings(left.order?.customerName, right.order?.customerName, sortDirection); break;
      case "priority": {
        const leftRank = priorityRank(left.order?.priority), rightRank = priorityRank(right.order?.priority);
        comparison = sortDirection === "asc" ? leftRank - rightRank : rightRank - leftRank; break;
      }
      case "status": {
        const leftRank = statusRank(left.status), rightRank = statusRank(right.status);
        comparison = sortDirection === "asc" ? leftRank - rightRank : rightRank - leftRank; break;
      }
    }
    if (comparison !== 0) return comparison;
    const orderComparison = compareStrings(left.order?.orderNumber, right.order?.orderNumber, "asc");
    if (orderComparison !== 0) return orderComparison;
    return compareStrings(left.id, right.id, "asc");
  });
}
