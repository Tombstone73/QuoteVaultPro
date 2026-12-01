import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, jest, test } from "@jest/globals";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import PurchaseOrderDetailPage from "./purchase-order-detail";

const fixture = { id: "order with space", poNumber: "PO-200", version: 1, revision: null as number | null,
  status: "draft", vendor: { name: "Synthetic vendor" }, lineItems: [], revisions: [], timeline: [] };
const mutation = { isPending: false };
const role = { isAdminOrOwner: true };

jest.mock("@/lib/apiConfig", () => ({ getApiUrl: (path: string) => "https://api.example.invalid" + path }));
jest.mock("@/contexts/WorkspaceContext", () => ({
  useWorkspaceNavigate: () => jest.fn(), useWorkspaceParams: () => ({ id: fixture.id }),
  useWorkspaceFieldProps: (props: object) => props,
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
jest.mock("@/components/PurchaseOrderEmailDialog", () => ({ PurchaseOrderEmailDialog: () => null }));
jest.mock("@/components/PurchaseOrderSummary", () => ({ PurchaseOrderSummary: () => null }));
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
const fetchList = jest.fn<typeof fetch>();
const response = (data: unknown) => ({ ok: true, json: async () => ({ success: true, data }) }) as Response;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  fixture.status = "draft";
  fixture.revision = null;
  mutation.isPending = false;
  role.isAdminOrOwner = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  globalThis.fetch = fetchList.mockReset().mockResolvedValue(response([]));
});
afterEach(() => { act(() => root.unmount()); host.remove(); queryClient.clear(); globalThis.fetch = previousFetch; });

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
  expect(link?.closest("li")?.textContent).toContain("Vendor invoice reference: REF-008");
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
