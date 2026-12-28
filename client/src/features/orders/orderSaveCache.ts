import type { QueryClient, QueryFilters } from "@tanstack/react-query";
import { orderDetailQueryKey, type OrderWithRelations } from "./orderReadModel";
import { apiFetch } from "@/lib/queryClient";

export function isEarlierOrderRevision(incoming: unknown, current: unknown) {
  const next = Date.parse(String(incoming ?? ""));
  const saved = Date.parse(String(current ?? ""));
  return Number.isFinite(next) && Number.isFinite(saved) && next < saved;
}

// Bound a read-only verification request without replaying its write. The
// caller decides whether a verified receipt can stand on its own.
export async function readOrderForSave(orderId: string, view?: "line-editor") {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await apiFetch(`/api/orders/${encodeURIComponent(orderId)}${view ? "?view=" + view : ""}`, {
      credentials: "include", cache: "no-store", signal: controller.signal,
    });
    if (!response.ok) throw new Error("Could not read the saved Order.");
    const order: OrderWithRelations = await response.json();
    if (order?.id !== orderId) throw new Error("The Order read did not match the requested Order.");
    return order;
  } finally {
    clearTimeout(timeout);
  }
}

export function publishSavedOrder(queryClient: QueryClient, orderId: string, order: OrderWithRelations) {
  const key = orderDetailQueryKey(orderId);
  void queryClient.cancelQueries({ queryKey: key, exact: true });
  queryClient.setQueryData<OrderWithRelations>(key, current =>
    isEarlierOrderRevision(order.updatedAt, current?.updatedAt) ? current : { ...current, ...order },
  );
}

/**
 * Mark the write's read models stale even if a workspace is closed. Cancel
 * first because an initial read with no cached data otherwise gets reused by
 * refetchQueries, even when it started before the write committed.
 */
export function refreshOrderSaveQueries(queryClient: QueryClient, filters: QueryFilters) {
  void queryClient.cancelQueries(filters);
  // React Query leaves failed refreshes invalidated. The errored read model
  // can retry on mount without changing the write's outcome.
  void queryClient.invalidateQueries(filters);
}

type BillingScope = { customerId?: string | null; organizationId?: string | null;
  invoiceSummary?: { invoices: Array<{ id: string }> } };
type InvoiceRow = { orderId?: string; organizationId?: string };
type InvoiceCache = InvoiceRow[] | { items?: InvoiceRow[]; invoice?: InvoiceRow };
type InvoiceFilter = { customerId?: string; customerIds?: string; orderId?: string; organizationId?: string };

export function refreshOrderBillingViews(
  queryClient: QueryClient, orderId: string, before?: BillingScope, after?: BillingScope,
) {
  const saved = queryClient.getQueryData<OrderWithRelations>(orderDetailQueryKey(orderId));
  const customerIds = new Set([before?.customerId, after?.customerId, saved?.customerId].filter(Boolean));
  const invoiceIds = new Set([before, after, saved].flatMap(scope => scope?.invoiceSummary?.invoices?.map(row => row.id) ?? []));
  const orderInvoices = queryClient.getQueryData<Array<{ id: string }>>(["invoices", { orderId }]);
  if (Array.isArray(orderInvoices)) for (const invoice of orderInvoices) invoiceIds.add(invoice.id);
  const organizationId = after?.organizationId ?? before?.organizationId ?? saved?.organizationId;
  refreshOrderSaveQueries(queryClient, { predicate: query => {
    const [family, key, kind] = query.queryKey;
    if (family === "invoices") {
      if (query.queryKey.length !== 2) return false;
      const cached = query.state.data as InvoiceCache | undefined;
      if (typeof key === "string") {
        const invoice = Array.isArray(cached) ? undefined : cached?.invoice;
        return invoiceIds.has(key) || invoice?.orderId === orderId;
      }
      const filter = key as InvoiceFilter | undefined;
      const rows = Array.isArray(cached) ? cached : cached?.items;
      if (organizationId && (filter?.organizationId && filter.organizationId !== organizationId
        || rows?.length && rows.every(row => row.organizationId && row.organizationId !== organizationId))) return false;
      if (filter?.orderId) return filter.orderId === orderId;
      if (rows?.some(row => row.orderId === orderId)) return true;
      const filteredCustomers = [filter?.customerId, ...(filter?.customerIds?.split(",") ?? [])].filter(Boolean);
      // A match can enter a different page (or enter a previously empty list)
      // after billing owner, label, amount, or status changes.
      return !filteredCustomers.length || filteredCustomers.some(id => customerIds.has(id));
    }
    if (family === "/api/customers") return kind === "activity" && customerIds.has(String(key));
    if (family === "customer-current-statement") return customerIds.has(String(key));
    if (family === "accounts-receivable-report") return key === organizationId && (kind === "all" || customerIds.has(String(kind)));
    return Array.from(customerIds).some(id => family === `/api/customers/${id}` || family === `/api/customers/${id}/transactions`);
  } });
}
