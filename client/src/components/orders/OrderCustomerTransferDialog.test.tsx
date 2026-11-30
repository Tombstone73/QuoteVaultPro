import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Simulate } from "react-dom/test-utils";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { OrderCustomerTransferPreview } from "@shared/orderCustomerTransfer";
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
function renderDialog() {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div");
  const root = createRoot(host);
  const queryClient = new QueryClient();
  const close = jest.fn(), transferred = jest.fn();
  act(() => root.render(<QueryClientProvider client={queryClient}>
    <OrderCustomerTransferDialog orderId="order" currentCustomer="Original Customer" onClose={close} onTransferred={transferred} />
  </QueryClientProvider>));
  return { host, close, transferred, cleanup: () => { act(() => root.unmount()); queryClient.clear(); } };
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
