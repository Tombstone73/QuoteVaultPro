import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Simulate } from "react-dom/test-utils";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ORDER_CUSTOMER_TRANSFER_STALE, type OrderCustomerTransferPreview } from "@shared/orderCustomerTransfer";
import { OrderCustomerTransferDialog } from "./OrderCustomerTransferDialog";

jest.mock("@/lib/queryClient", () => ({ apiFetch: (...args: unknown[]) => mockFetch(...args) }));
jest.mock("@/components/CustomerSelect", () => ({
  CustomerSelect: ({ onChange }: { onChange: (id: string) => void }) =>
    <button type="button" onClick={() => onChange("corrected")}>Select Correct Customer</button>,
}));
jest.mock("@/contexts/WorkspaceContext", () => ({
  WorkspaceLink: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to}>{children}</a>,
  useWorkspaceFieldProps: (props: object) => props,
}));
jest.mock("@/components/ui/dialog", () => ({
  Dialog: ({ children }: { children: React.ReactNode }) => <div role="dialog">{children}</div>,
  DialogContent: "section", DialogHeader: "header", DialogTitle: "h2", DialogDescription: "p", DialogFooter: "footer",
}));

const preview: OrderCustomerTransferPreview = {
  orderNumber: "21127", currentCustomer: { id: "original", name: "Original Customer" },
  newCustomer: { id: "corrected", name: "Correct Customer" },
  invoices: [{ id: "invoice", number: "21127-1", status: "billed", reapprove: true, resend: true, quickBooksReview: true }],
  notes: ["Historic delivery is preserved."], blockers: [], review: "a".repeat(64),
};
const mockFetch = jest.fn((..._args: unknown[]): Promise<{ ok: boolean; json: () => Promise<unknown> }> =>
  Promise.resolve({ ok: true, json: async () => ({ data: preview }) }));
function renderDialog(initialCustomerId?: string, hasOtherOrderEdits?: boolean) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div");
  const root = createRoot(host);
  const queryClient = new QueryClient();
  const close = jest.fn(), transferred = jest.fn();
  act(() => root.render(<QueryClientProvider client={queryClient}>
    <OrderCustomerTransferDialog orderId="order" currentCustomer="Original Customer" initialCustomerId={initialCustomerId} hasOtherOrderEdits={hasOtherOrderEdits} onClose={close} onTransferred={transferred} />
  </QueryClientProvider>));
  return { host, close, transferred, queryClient, cleanup: () => { act(() => root.unmount()); queryClient.clear(); } };
}
const button = (host: HTMLElement, text: string) => Array.from(host.querySelectorAll("button")).find(node => node.textContent === text)!;
const flushQuery = async () => { await new Promise(resolve => setTimeout(resolve, 0)); };
const press = async (node: HTMLButtonElement) => {
  await act(async () => { node.click(); });
  await act(flushQuery);
};

beforeEach(() => {
  mockFetch.mockReset().mockImplementation(() => Promise.resolve({ ok: true, json: async () => ({ data: preview }) }));
  Object.defineProperty(crypto, "randomUUID", { configurable: true, value: () => "f13d4934-5156-41f7-aad1-1bfba0679d4f" });
});

test("reviews the new Customer, requires a reason, reuses an ambiguous request key, and shows required follow-up", async () => {
  const fixture = renderDialog();
  const { host } = fixture;
  try {
    await press(button(host, "Select Correct Customer"));
    expect(host.textContent).toContain("Invoice 21127-1");
    expect(button(host, "Transfer Order").disabled).toBe(true);
    act(() => Simulate.change(host.querySelector("textarea")!, { target: { value: "Wrong company selected." } } as any));
    mockFetch.mockRejectedValueOnce(new Error("Connection closed"));
    await press(button(host, "Transfer Order"));
    expect(host.textContent).toContain("Connection closed");
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ data: {
      customerId: "corrected", previousCustomerId: "original", invoices: preview.invoices, notes: preview.notes,
    } }) });
    await press(button(host, "Transfer Order"));
    const submitted = mockFetch.mock.calls.filter(call => call[0] === "/api/orders/order/customer-transfer");
    expect(submitted).toHaveLength(2);
    expect(submitted[0][1]).toEqual(submitted[1][1]);
    expect(JSON.parse((submitted[1][1] as RequestInit).body as string)).toMatchObject({
      customerId: "corrected", review: preview.review, confirmed: true, reason: "Wrong company selected.",
    });
    expect(fixture.transferred).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("Accounting reapproval is required.");
    expect(host.textContent).toContain("resend the corrected Invoice");
  } finally { fixture.cleanup(); }
});

test("a payment dependency links to the existing Invoice and prevents a transfer request", async () => {
  const fixture = renderDialog();
  try {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ data: {
      ...preview, blockers: [{ message: "Resolve the payment through accounting first.", href: "/invoices/invoice" }],
    } }) });
    await press(button(fixture.host, "Select Correct Customer"));
    expect(fixture.host.querySelector('[role="alert"] a')?.getAttribute("href")).toBe("/invoices/invoice");
    act(() => Simulate.change(fixture.host.querySelector("textarea")!, { target: { value: "Wrong company selected." } } as any));
    expect(button(fixture.host, "Transfer Order").disabled).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  } finally { fixture.cleanup(); }
});

test("opens review with the staged Customer and cancels without writing ownership or other drafts", async () => {
  const fixture = renderDialog("corrected", true);
  try {
    await act(flushQuery);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledWith("/api/orders/order/customer-transfer/preview",
      expect.objectContaining({ body: JSON.stringify({ customerId: "corrected" }) }));
    expect(fixture.host.textContent).toContain("Your other edits stay pending.");
    expect(fixture.host.textContent).toContain("Correct Customer");
    await press(button(fixture.host, "Cancel"));
    expect(fixture.close).toHaveBeenCalledTimes(1);
    expect(fixture.transferred).not.toHaveBeenCalled();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  } finally { fixture.cleanup(); }
});

test("a stale review keeps the reason and requires a fresh preview before a single confirmation", async () => {
  const fixture = renderDialog("corrected", true);
  const { host } = fixture;
  const invalidate = jest.spyOn(fixture.queryClient, "invalidateQueries");
  try {
    await act(flushQuery);
    act(() => Simulate.change(host.querySelector("textarea")!, { target: { value: "Correct the billing owner." } } as any));
    mockFetch.mockResolvedValueOnce({ ok: false, json: async () => ({
      message: "The Invoice changed. Review again.", code: ORDER_CUSTOMER_TRANSFER_STALE,
    }) });
    await press(button(host, "Transfer Order"));
    expect(host.textContent).toContain("The Invoice changed. Review again.");
    expect(host.querySelector("textarea")!.value).toBe("Correct the billing owner.");
    expect(button(host, "Transfer Order").disabled).toBe(true);
    expect(fixture.transferred).not.toHaveBeenCalled();

    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ data: { ...preview, review: "b".repeat(64) } }) });
    await press(button(host, "Review again"));
    expect(button(host, "Transfer Order").disabled).toBe(false);
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ data: {
      customerId: "corrected", previousCustomerId: "original", invoices: preview.invoices, notes: preview.notes,
    } }) });
    const confirm = button(host, "Transfer Order");
    await act(async () => { confirm.click(); confirm.click(); });
    await act(flushQuery);
    const submits = mockFetch.mock.calls.filter(call => call[0] === "/api/orders/order/customer-transfer");
    expect(submits).toHaveLength(2);
    expect(JSON.parse((submits[1][1] as RequestInit).body as string)).toMatchObject({ review: "b".repeat(64), reason: "Correct the billing owner." });
    expect(host.textContent).toContain("Customer updated");
    expect(host.textContent).toContain("Order #21127 and its associated Invoice now belong to Correct Customer.");
    expect(fixture.transferred).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["orders", "detail", "order"] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["invoices"] });
  } finally { fixture.cleanup(); }
});
