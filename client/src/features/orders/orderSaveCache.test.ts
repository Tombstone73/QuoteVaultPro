import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { orderDetailQueryKey, type OrderWithRelations } from "./orderReadModel";
import { publishSavedOrder, refreshOrderBillingViews } from "./orderSaveCache";

jest.mock("@/lib/queryClient", () => ({ apiFetch: jest.fn() }));

const order = { id: "order", customerId: "buyer", organizationId: "org", invoiceSummary: { invoices: [{ id: "invoice" }] } };
const list = ["invoices", { page: 2, status: "unpaid" }];
const detail = ["invoices", "invoice"];
const history = ["invoices", { customerId: "buyer", customerInvoiceFilter: "outstanding", page: 3 }];

function makeClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
}

test("refreshes invoice pages, both customers after a transfer, and affected financial views", async () => {
  const client = makeClient();
  const affected = [list, detail, history, ["invoices", { customerId: "previous-buyer", page: 2 }],
    ["/api/customers/buyer"], ["/api/customers", "buyer", "activity"], ["customer-current-statement", "buyer"],
    ["accounts-receivable-report", "org", "all", "page=2"]];
  const unrelated = [["invoices", { customerId: "someone-else" }], ["invoices", { organizationId: "another-org" }],
    ["invoices", "different-invoice"], ["invoices", "email-queue", "active"],
    ["accounts-receivable-report", "another-org", "all"], ["/api/customers/someone-else"]];
  for (const key of [...affected, ...unrelated]) client.setQueryData(key, {});

  refreshOrderBillingViews(client, order.id, { ...order, customerId: "previous-buyer" }, order);

  expect(affected.map(key => client.getQueryState(key)?.isInvalidated)).toEqual(affected.map(() => true));
  expect(unrelated.map(key => client.getQueryState(key)?.isInvalidated)).toEqual(unrelated.map(() => false));

  const observer = new QueryObserver(client, { queryKey: history, queryFn: async () => ({ total: 72 }) });
  const unsubscribe = observer.subscribe(() => {});
  try {
    await expect(observer.getCurrentQuery().promise).resolves.toEqual({ total: 72 });
    expect(observer.getCurrentResult().data).toEqual({ total: 72 });
  }
  finally { unsubscribe(); client.clear(); }
});

test("cancels a pre-save Invoice read, keeps failed refreshes stale, and accepts a later refresh", async () => {
  const client = makeClient();
  let resolveOld!: (value: number) => void;
  const hold = new Promise<number>(resolve => { resolveOld = resolve; });
  let originalSignal: AbortSignal | undefined;
  const fetchInvoice = jest.fn<Promise<number>, [{ signal: AbortSignal }]>()
    .mockImplementationOnce(({ signal }) => { originalSignal = signal; return hold; })
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(72);
  client.setQueryData(detail, 60);
  const observer = new QueryObserver(client, { queryKey: detail, queryFn: fetchInvoice, refetchOnMount: "always" });
  const unsubscribe = observer.subscribe(() => {});
  try {
    refreshOrderBillingViews(client, order.id, order);
    expect(originalSignal?.aborted).toBe(true);
    resolveOld(40);
    await expect(observer.getCurrentQuery().promise).rejects.toThrow("offline");
    expect(observer.getCurrentResult().isRefetchError).toBe(true);
    expect(client.getQueryData(detail)).toBe(60);
    expect(client.getQueryState(detail)?.isInvalidated).toBe(true);
    await observer.refetch();
    expect(client.getQueryData(detail)).toBe(72);
  } finally { unsubscribe(); client.clear(); }
});

test("a delayed Order receipt cannot overwrite a newer cached revision", () => {
  const client = makeClient();
  const key = orderDetailQueryKey(order.id);
  const current = { ...order, label: "Newer", updatedAt: "2026-12-01T12:01:00.000Z" };
  client.setQueryData(key, current);
  publishSavedOrder(client, order.id, { ...current, label: "Older", updatedAt: "2026-12-01T12:00:00.000Z" } as OrderWithRelations);
  expect(client.getQueryData(key)).toEqual(current);
  client.clear();
});
