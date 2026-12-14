/** @jest-environment jsdom */
import React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TooltipProvider } from "@/components/ui/tooltip";
import { TextDecoder, TextEncoder } from "util";

Object.assign(globalThis, { TextEncoder, TextDecoder });
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const apiRequest = jest.fn();
const apiFetchBlob = jest.fn();
jest.mock("@/lib/queryClient", () => ({
  apiRequest: (...args: unknown[]) => apiRequest(...args),
  apiFetchBlob: (...args: unknown[]) => apiFetchBlob(...args),
}));

jest.mock("@/hooks/useActiveOrganizationRole", () => ({ useActiveOrganizationRole: () => ({ activeOrgId: "fixture" }) }));
jest.mock("@/hooks/useOrders", () => ({}));
jest.mock("@/components/OrderStatusPillSelector", () => ({ OrderStatusPillSelector: () => null }));

const { MemoryRouter } = require("react-router-dom");
const DailyProductionListPage = require("./daily-production-list").default;

const report = {
  organizationName: "Titan Graphics", asOf: "2026-09-14", timezone: "America/Indiana/Indianapolis",
  summary: { open: 2, dueToday: 1, dueTomorrow: 0, overdue: 1, noDueDate: 0 },
  diagnostics: { unclassifiedProductionLines: 1, mixedOrders: 0, nonstandardFulfillmentOrders: 0, activeOrdersOutsideReportStatus: 0 },
   overview: [{ orderId: "1", customerId: "customer-1", orderNumber: "1001", customerName: "Acme", jobLabel: "Lobby", poNumber: "PO-1", dueDate: "2026-09-14", dueState: "today", quantity: 2, destination: "roll", fulfillment: "Ship", orderStatus: { label: "Press Running", color: "#aabbcc" } }],
   roll: [{ orderId: "1", customerId: "customer-1", orderNumber: "1001", customerName: "Acme", jobLabel: "Lobby", poNumber: "PO-1", dueDate: "2026-09-14", dueState: "today", quantity: 2, destination: "roll", fulfillment: "Ship", orderStatus: { label: "Press Running", color: "#aabbcc" } }],
  flatbed: [],
   fulfillment: [{ orderId: "2", customerId: "customer-2", orderNumber: "1002", customerName: "Beta", jobLabel: null, poNumber: null, dueDate: "2026-09-15", dueState: "tomorrow", quantity: 4, destination: "none", fulfillment: "Delivery", orderStatus: { label: "Ready for Delivery", color: "#123456" } }],
};

describe("Daily Production List renderer", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let queryClient: QueryClient;

  async function renderReport() {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider><MemoryRouter><DailyProductionListPage /></MemoryRouter></TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  }

  beforeEach(() => {
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container);
    apiRequest.mockResolvedValue({ json: async () => ({ success: true, data: report }) });
    apiFetchBlob.mockResolvedValue(new Blob(["%PDF-fixture"], { type: "application/pdf" }));
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: jest.fn(() => "blob:daily-production") });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: jest.fn() });
    window.open = jest.fn(() => ({ location: { replace: jest.fn() }, close: jest.fn() })) as any;
  });
  afterEach(() => { act(() => root.unmount()); queryClient.clear(); container.remove(); jest.clearAllMocks(); });

  test("renders the operational report, urgency, and generated-PDF action", async () => {
    await renderReport();
    expect(container.textContent).toContain("OPEN PRODUCTION REPORT");
    expect(container.textContent).toContain("DUE TODAY");
    expect(container.textContent).toContain("Unclassified");
    const printButton = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("Print"));
    await act(async () => { printButton?.click(); });
    expect(apiFetchBlob).toHaveBeenCalledWith("/api/reports/daily-production/pdf?view=overview", { method: "GET" });
    expect(window.open).toHaveBeenCalledWith("", "_blank");
    expect(container.textContent).not.toContain("Browser Print");
  });

  test("uses four isolated report tabs, direct links, and physical checkoffs", async () => {
    await renderReport();
    expect(container.querySelector("thead")?.textContent).toContain("Roll / Flatbed");
    expect(container.querySelector("thead th[aria-label='Check off']")).toBeTruthy();
    expect(container.querySelectorAll(".daily-production-checkoff")).toHaveLength(1);
    expect(container.querySelectorAll("input[type='checkbox']")).toHaveLength(0);
    expect(container.querySelector(".daily-production-report-row")?.className).toContain("break-inside-avoid");
    expect(container.textContent).toContain("Roll Printing");
    expect(container.textContent).toContain("Flatbed Printing");
    expect(container.textContent).toContain("Fulfillment");
    expect(container.querySelector("a[href='/orders/1']"))?.toBeTruthy();
    expect(container.querySelector("a[href='/customers/customer-1']"))?.toBeTruthy();
    const fulfillment = Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Fulfillment");
    await act(async () => { fulfillment?.click(); });
    const sections = Array.from(container.querySelectorAll("section.daily-production-section"));
    expect(sections).toHaveLength(1);
    expect(container.querySelectorAll(".daily-production-checkoff")).toHaveLength(1);
    expect(sections[0].textContent).toContain("1002");
    expect(sections[0].textContent).not.toContain("1001");
    expect(container.textContent).not.toContain("Open Jobs");
    expect(container.textContent).not.toContain("not routed to Roll or Flatbed");
  });

  test("requests a PDF for each selected department view", async () => {
    await renderReport();
    const print = () => Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("Print"));
    for (const [label, view] of [["Overview", "overview"], ["Roll Printing", "roll"], ["Flatbed Printing", "flatbed"], ["Fulfillment", "fulfillment"]] as const) {
      const tab = Array.from(container.querySelectorAll("button")).find((button) => button.textContent === label);
      await act(async () => { tab?.click(); });
      expect(container.querySelector("thead")?.textContent).toContain("Status");
      if (view === "overview" || view === "roll") {
        expect(container.querySelector("tbody")?.textContent).toContain("Press Running");
        expect(container.querySelector('span[style]')?.getAttribute("style")).toContain("rgb(170, 187, 204)");
      }
      if (view === "flatbed") expect(container.querySelector("tbody td")?.getAttribute("colspan")).toBe("8");
      if (view === "fulfillment") expect(container.querySelector("tbody")?.textContent).toContain("Ready for Delivery");
      await act(async () => { print()?.click(); });
      expect(apiFetchBlob).toHaveBeenLastCalledWith(`/api/reports/daily-production/pdf?view=${view}`, { method: "GET" });
      if (view !== "overview") expect(container.textContent).not.toContain("Open Jobs");
    }
  });

  test("renders a configured status pill on a populated Flatbed view", async () => {
    apiRequest.mockResolvedValue({ json: async () => ({ data: { ...report, flatbed: report.roll } }) });
    await renderReport();
    const tab = Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Flatbed Printing");
    await act(async () => { tab?.click(); });
    expect(container.querySelector("tbody")?.textContent).toContain("Press Running");
    expect(container.querySelector('span[style]')?.getAttribute("style")).toContain("rgb(170, 187, 204)");
    expect(container.querySelectorAll(".daily-production-checkoff")).toHaveLength(1);
  });

  test("flags a completed parent with unresolved production while preserving its status pill", async () => {
    apiRequest.mockResolvedValue({ json: async () => ({ data: {
      ...report,
      diagnostics: { ...report.diagnostics, completedOrdersWithOutstandingProduction: 1, completedOrderConflictIds: ["1"] },
    } }) });
    await renderReport();
    expect(container.querySelector("[role='alert']")?.textContent).toContain("1 operationally complete Order has unresolved production obligations");
    expect(container.querySelector("tbody")?.textContent).toContain("Press Running");
    expect(container.querySelector("tbody")?.textContent).toContain("Production conflict");
  });
});
