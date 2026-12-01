import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, jest, test } from "@jest/globals";
import PurchaseOrderDetailPage from "./purchase-order-detail";

const fixture = { id: "order with space", poNumber: "PO-200", version: 1, revision: null as number | null,
  status: "draft", vendor: { name: "Synthetic vendor" }, lineItems: [], revisions: [], timeline: [] };
const mutation = { isPending: false };

jest.mock("@/lib/apiConfig", () => ({ getApiUrl: (path: string) => "https://api.example.invalid" + path }));
jest.mock("@/contexts/WorkspaceContext", () => ({
  useWorkspaceNavigate: () => jest.fn(), useWorkspaceParams: () => ({ id: fixture.id }),
  useWorkspaceFieldProps: (props: object) => props,
}));
jest.mock("@/features/workspaces/WorkspaceTitle", () => ({ useWorkspaceTitle: () => undefined }));
jest.mock("@/hooks/useActiveOrganizationRole", () => ({ useActiveOrganizationRole: () => ({ isAdminOrOwner: true }) }));
jest.mock("@/hooks/usePurchaseOrders", () => ({
  usePurchaseOrder: () => ({ data: fixture }), useSendPurchaseOrder: () => mutation,
  useUpdatePurchaseOrder: () => mutation, useDeletePurchaseOrder: () => mutation,
}));
jest.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: jest.fn() }) }));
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
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  fixture.status = "draft";
  fixture.revision = null;
  mutation.isPending = false;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

function render() { act(() => root.render(<PurchaseOrderDetailPage />)); }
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
