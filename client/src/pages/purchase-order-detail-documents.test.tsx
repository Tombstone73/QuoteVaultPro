import { randomUUID } from "node:crypto";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, jest, test } from "@jest/globals";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import PurchaseOrderDetailPage from "./purchase-order-detail";
import { openAuthenticatedPdfPreview } from "@/lib/authenticatedPdfPreview";

const fixture = { id: "order with space", poNumber: "PO-200", version: 1, revision: null as number | null,
  status: "draft", issueDate:'2026-12-03T12:00:00.000Z', grandTotal: "500.75", paymentMethod: "check", vendor: { name: "Synthetic vendor" }, lineItems: [],
  revisions: [] as Array<{ revision: number; source: string; createdAt: string; total: string }>,
  timeline: [] as Array<{id:string;actionType:string;description:string;createdAt:string;userName:string;effectiveReceivedDate?:string}> };
const mutation = { isPending: false };
const role = { isAdminOrOwner: true, activeOrgId: "org-1" };
const checkAlignmentKey = "titanos:vendor-check:alignment:v1:user-1:org-1";
const openPreview = jest.mocked(openAuthenticatedPdfPreview);

jest.mock("@/lib/authenticatedPdfPreview", () => ({ openAuthenticatedPdfPreview: jest.fn() }));
jest.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ user: { id: "user-1" } }) }));

jest.mock("@/lib/apiConfig", () => ({ getApiUrl: (path: string) => "https://api.example.invalid" + path }));
jest.mock("@/contexts/WorkspaceContext", () => ({
  useWorkspaceNavigate: () => jest.fn(), useWorkspaceParams: () => ({ id: fixture.id }),
  useWorkspaceFieldProps: (props: object) => props,
  useWorkspace: () => null,
}));
jest.mock("@/features/workspaces/WorkspaceTitle", () => ({ useWorkspaceTitle: () => undefined }));
jest.mock("@/hooks/useActiveOrganizationRole", () => ({ useActiveOrganizationRole: () => role }));
jest.mock("@/hooks/usePurchaseOrders", () => ({
  ...jest.requireActual<typeof import("@/hooks/usePurchaseOrders")>("@/hooks/usePurchaseOrders"),
  usePurchaseOrder: () => ({ data: fixture }), useSendPurchaseOrder: () => mutation,
  useUpdatePurchaseOrder: () => mutation, useDeletePurchaseOrder: () => mutation,
}));
jest.mock("@/components/PurchaseOrderForm", () => ({
  PurchaseOrderForm: ({ onDirtyChange, onSaved }: { onDirtyChange: (dirty: boolean) => void; onSaved: () => void }) => <>
    <button onClick={() => onDirtyChange(true)}>Make unsaved change</button>
    <button onClick={onSaved}>Save draft fixture</button>
  </>,
}));
jest.mock("@/components/ReceivePurchaseOrderItemsForm", () => ({ ReceivePurchaseOrderItemsForm: () => null }));
jest.mock("@/components/PurchaseOrderActualCostDialog", () => ({ PurchaseOrderActualCostDialog: () => null }));
jest.mock("@/components/PurchaseOrderEmailDialog", () => ({
  ...jest.requireActual<typeof import("@/components/PurchaseOrderEmailDialog")>("@/components/PurchaseOrderEmailDialog"),
  PurchaseOrderEmailDialog: () => null,
}));
jest.mock("@/components/PurchaseOrderSummary", () => ({
  ...jest.requireActual<typeof import("@/components/PurchaseOrderSummary")>("@/components/PurchaseOrderSummary"),
  PurchaseOrderSummary: () => null,
}));
jest.mock("@/components/titan", () => ({
  Page: ({ children }: { children: ReactNode }) => <main>{children}</main>,
  PageHeader: ({ actions }: { actions: ReactNode }) => <header>{actions}</header>,
  ContentLayout: ({ children }: { children: ReactNode }) => <section>{children}</section>,
  DataCard: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

let host: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;
const previousFetch = globalThis.fetch;
const previousRandomUUID = Object.getOwnPropertyDescriptor(crypto, "randomUUID");
const fetchList = jest.fn<typeof fetch>();
const response = (data: unknown) => ({ ok: true, json: async () => ({ success: true, data }) }) as Response;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(crypto, "randomUUID", { configurable: true, value: randomUUID });
  fixture.status = "draft";
  openPreview.mockReset().mockResolvedValue(undefined);
  localStorage.removeItem(checkAlignmentKey);
  fixture.revision = null;
  fixture.revisions = [];
  fixture.timeline = [];
  fixture.issueDate = '2026-12-03T12:00:00.000Z';
  mutation.isPending = false;
  role.isAdminOrOwner = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  globalThis.fetch = fetchList.mockReset().mockResolvedValue(response([]));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  queryClient.clear();
  globalThis.fetch = previousFetch;
  if (previousRandomUUID) Object.defineProperty(crypto, "randomUUID", previousRandomUUID);
  else Reflect.deleteProperty(crypto, "randomUUID");
});

function render() { act(() => root.render(<QueryClientProvider client={queryClient}><PurchaseOrderDetailPage /></QueryClientProvider>)); }
function action<T extends HTMLElement>(tag: string, label: string) {
  return Array.from(host.querySelectorAll<T>(tag)).find(element => element.textContent === label);
}

test.each(["draft", "issued"])("%s opens the saved PDF for printing and downloads it from the header", status => {
  fixture.status = status;
  fixture.revision = status === "issued" ? 0 : null;
  render();
  const path = "https://api.example.invalid/api/purchase-orders/order%20with%20space/pdf";
  const download = action<HTMLAnchorElement>("header a", "Download PDF");
  const print = action<HTMLAnchorElement>("header a", "Print PO");
  expect(download?.href).toBe(path + "?download=1");
  expect(print?.href).toBe(path);
  expect(print?.target).toBe("_blank");
});

test("opens the original archived revision through its own PDF endpoint", () => {
  fixture.status = "issued";
  fixture.revision = 0;
  fixture.revisions = [{ revision: 0, source: "issued", createdAt: "2026-12-01T12:00:00Z", total: "500.75" }];
  render();
  const archived = action<HTMLAnchorElement>("a", "Open archived PDF");
  expect(archived?.getAttribute("href")).toBe("/api/purchase-orders/order%20with%20space/revisions/0/pdf");
  expect(archived?.target).toBe("_blank");
});

test("unsaved changes remove both PDF links until the form saves", () => {
  render();
  act(() => action("button", "Make unsaved change")!.click());
  for (const name of ["Download PDF", "Print PO"]) {
    expect(action("header a", name)).toBeUndefined();
    expect(action<HTMLButtonElement>("header button", name)?.disabled).toBe(true);
  }
  expect(host.textContent).toContain("Save your changes before opening a PDF");
  act(() => action("button", "Save draft fixture")!.click());
  expect(action("header a", "Download PDF")).toBeDefined();
  expect(action("header a", "Print PO")).toBeDefined();
});

test("legacy issued POs without an agreement keep the existing explicit archive action", () => {
  fixture.status = "sent";
  render();
  expect(action<HTMLButtonElement>("header button", "Print PO")?.disabled).toBe(true);
  expect(action("header button", "Save Current Agreement PDF")).toBeDefined();
  expect(host.textContent).toContain("No saved agreement PDF");
});

test('shows separate effective and entry dates and submits corrections without a receipt quantity', async () => {
  fixture.status='received';
  fixture.timeline=[{id:'receipt-1',actionType:'RECEIVE',description:'Received UltraBoard',
    createdAt:'2026-12-08T16:00:00.000Z',userName:'Synthetic Buyer',effectiveReceivedDate:'2026-12-05T12:00:00.000Z'}];
  render();
  expect(host.textContent).toContain('Effective received date: 2026-12-05');
  expect(host.textContent).toContain('Synthetic Buyer');
  expect(host.querySelector('input[aria-label="Correct effective PO date"]')).toBeTruthy();
  const input=host.querySelector<HTMLInputElement>('input[aria-label="Effective received date for receipt-1"]')!;
  act(()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,'2026-12-04');input.dispatchEvent(new Event('input',{bubbles:true}));});
  await act(async()=>{input.closest('div')!.querySelector('button')!.click();});
  const request=fetchList.mock.calls.find(call=>String(call[0]).includes('/receipts/receipt-1/date'));
  expect(request?.[0]).toBe('/api/purchase-orders/order%20with%20space/receipts/receipt-1/date');
  expect(request?.[1]).toMatchObject({method:'PATCH'});
  expect(JSON.parse(String(request?.[1]?.body))).toEqual({expectedVersion:1,receivedDate:'2026-12-04T12:00:00.000Z'});
});

test("shows retained metadata and downloads through the PO, not storage or receiving", async () => {
  fetchList.mockResolvedValue(response([{ documentId: "doc/1", fileName: "supplier.pdf", mimeType: "application/pdf",
    invoiceRef: "REF-008", createdAt: "2026-11-30T12:00:00Z", downloadUrl: "https://storage.invalid/private-file" }]));
  await act(async () => { render(); });
  render();
  expect(fetchList).toHaveBeenCalledTimes(1);
  expect(fetchList).toHaveBeenCalledWith("/api/purchase-orders/order%20with%20space/vendor-documents", expect.objectContaining({ credentials: "include" }));
  const link = action<HTMLAnchorElement>("a", "Download original");
  expect(link?.href).toBe("https://api.example.invalid/api/purchase-orders/order%20with%20space/vendor-documents/doc%2F1/original");
  expect(link?.closest("li")?.textContent).toContain("supplier.pdf");
  expect(link?.closest("li")?.textContent).toContain("File type: application/pdf");
  expect(link?.closest("li")?.textContent).toContain("Vendor document reference: REF-008");
  expect(link?.closest("li")?.querySelector("time")?.dateTime).toBe("2026-11-30T12:00:00Z");
  expect(host.textContent).toContain("They do not record receipt of items.");
  expect(host.innerHTML).not.toContain("storage.invalid");
});

test("does not request protected vendor originals without the native purchasing role", () => {
  role.isAdminOrOwner = false;
  render();
  expect(fetchList).not.toHaveBeenCalled();
  expect(action("a", "Download original")).toBeUndefined();
});

test("a denied list is not reported as an empty list", async () => {
  fetchList.mockResolvedValueOnce({ ok: false, status: 403 } as Response);
  await act(async () => { render(); });
  render();
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("Could not load vendor originals.");
  expect(action("a", "Download original")).toBeUndefined();
  await act(async () => action("button", "Retry")!.click());
  render();
  expect(host.textContent).toContain("No vendor originals linked to this purchase order.");
  expect(fetchList).toHaveBeenCalledTimes(2);
});

test("records a closed PO payment with the saved method and pays the reliable balance only once", async () => {
  fixture.status = "closed";
  const payment = { id: "entry-1", method: "check", amount: "400.00", paymentDate: "2026-12-01", reference: "001570",
    recordedBy: "Synthetic Buyer", voidedAt: null };
  let resolveWrite: (value: Response) => void = () => { throw new Error("Expected a pending vendor payment"); };
  const outstanding = { currency: "USD", entries: [], totalPayable: "400.00", totalPaid: "0.00", balance: "400.00", status: "unpaid" };
  queryClient.setQueryData(["/api/purchase-orders", fixture.id, "payments"], outstanding);
  let paid = false;
  fetchList.mockImplementation(async (input, init) => {
    if (!String(input).endsWith("/payments")) return response([]);
    if (init?.method === "POST") return new Promise(resolve => {
      resolveWrite = value => { paid = true; resolve(value); };
    });
    return response(paid ? { ...outstanding, entries: [payment], totalPaid: "400.00", balance: "0.00", status: "paid" } : outstanding);
  });
  await act(async () => render());
  await act(async () => action<HTMLButtonElement>("header button", "Record Payment")!.click());
  const modal = document.querySelector('[role="dialog"]')!;
  const form = modal.querySelector('form')!;
  expect(modal.querySelector<HTMLInputElement>('input[name="amount"]')?.value).toBe("400.00");
  expect(modal.querySelector<HTMLInputElement>('input[name="paymentDate"]')?.value).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(modal.querySelector('select')?.value).toBe("check");
  const checkNumber = modal.querySelector<HTMLInputElement>('input[name="reference"]')!;
  expect(checkNumber.required).toBe(true);
  const submit = () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  act(() => { submit(); });
  expect(modal.textContent).toContain("Enter the check number.");
  expect(fetchList.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
  checkNumber.value = "001570";
  act(() => { submit(); submit(); });
  const writes = fetchList.mock.calls.filter(([, init]) => init?.method === "POST");
  expect(writes).toHaveLength(1);
  expect(writes[0][0]).toBe("/api/purchase-orders/order%20with%20space/payments");
  expect(JSON.parse(String(writes[0][1]?.body))).toMatchObject({
    requestId: expect.any(String), method: "check", amount: "400.00", reference: "001570",
  });
  await act(async () => resolveWrite(response(payment)));
  render();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(host.textContent).toContain("Check 001570");
  expect(host.textContent).toContain("Total paid $400.00");
  expect(host.textContent).toContain("QuickBooks synchronization and bank clearance are unverified");
  expect(host.textContent).toContain("closed");
});

test("hides unreliable balances and restricts payment actions to the purchasing role", async () => {
  fixture.status = "partially_received";
  role.isAdminOrOwner = false;
  const provisional = { currency: "USD", entries: [], totalPayable: null, totalPaid: "600.00", balance: null, status: null };
  queryClient.setQueryData(["/api/purchase-orders", fixture.id, "payments"], provisional);
  fetchList.mockResolvedValue(response(provisional));
  await act(async () => render());
  expect(action("header button", "Record Payment")).toBeUndefined();
  expect(action("header button", "Print Check")).toBeUndefined();
  expect(host.textContent).toContain("Total paid $600.00");
  expect(host.textContent).toContain("Balance pending final vendor costs");
  expect(host.textContent).not.toContain("Remaining balance");
});

test("defaults to the saved vendor and PO estimate, accepts edits, and opens each check PDF mode", async () => {
  localStorage.setItem(checkAlignmentKey, JSON.stringify({ horizontalMm: 2, verticalMm: -1.5 }));
  await act(async () => render());
  await act(async () => action("header button", "Print Check")!.click());
  const dialog = document.querySelector('[role="dialog"]')!;
  const form = dialog.querySelector("form")!;
  const field = (name: string) => form.querySelector<HTMLInputElement>('input[name="' + name + '"]')!;
  expect(field("payee").value).toBe("Synthetic vendor");
  expect(field("date").value).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(field("amount").value).toBe("500.75");
  expect(field("memo").value).toBe("PO-200");
  expect(field("horizontalMm").value).toBe("2");
  expect(field("verticalMm").value).toBe("-1.5");
  expect(dialog.textContent).toContain("Final payable costs are unavailable");

  field("payee").value = "Edited Vendor";
  field("date").value = "2026-12-02";
  field("amount").value = "123.07";
  field("memo").value = "Supplies";
  field("horizontalMm").value = "3.5";
  for (const [label, requestPrint, testPrint] of [
    ["Preview Check", false, false], ["Test Print", true, true], ["Print Check", true, false],
  ] as const) {
    const submitter = Array.from(form.querySelectorAll("button")).find(button => button.textContent === label);
    const event = new Event("submit", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "submitter", { value: submitter });
    await act(async () => { form.dispatchEvent(event); });
    expect(openPreview).toHaveBeenLastCalledWith("/api/purchase-orders/order%20with%20space/check-pdf", {
      postJson: { payee: "Edited Vendor", date: "2026-12-02", amount: "123.07", memo: "Supplies",
        horizontalMm: 3.5, verticalMm: -1.5, testPrint }, requestPrint,
    });
  }
  expect(JSON.parse(localStorage.getItem(checkAlignmentKey)!)).toEqual({ horizontalMm: 3.5, verticalMm: -1.5 });
  expect(fetchList.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
});

test("prefers the finalized outstanding balance instead of the PO estimate", async () => {
  fixture.status = "closed";
  const history = { currency: "USD", entries: [], totalPayable: "400.00", totalPaid: "300.00", balance: "100.00", status: "partially_paid" };
  queryClient.setQueryData(["/api/purchase-orders", fixture.id, "payments"], history);
  fetchList.mockImplementation(async input => response(String(input).endsWith("/payments") ? history : []));
  await act(async () => render());
  await act(async () => action("header button", "Print Check")!.click());
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.querySelector<HTMLInputElement>('input[name="amount"]')?.value).toBe("100.00");
  expect(dialog.textContent).toContain("Based on finalized vendor costs less recorded payments");
});
