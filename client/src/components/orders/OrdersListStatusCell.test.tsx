import React from "react";
import { beforeEach, describe, expect, jest, test } from "@jest/globals";

const mockMutate = jest.fn();
const mockUseOrderStatusPills = jest.fn();
const mockUseAssignOrderStatusPill = jest.fn();

jest.mock("@/hooks/useOrderStatusPills", () => ({
  useOrderStatusPills: (...args: unknown[]) => mockUseOrderStatusPills(...args),
  useAssignOrderStatusPill: (...args: unknown[]) => mockUseAssignOrderStatusPill(...args),
}));

jest.mock("@/components/ui/select", () => {
  const React = require("react") as typeof import("react");
  return {
    Select: ({ value, onValueChange, children }: any) => (
      <div data-testid="status-select" data-selected-value={value}>
        {children}
        <button type="button" data-testid="choose-picked-up" onClick={() => onValueChange("pill-picked-up")}>Choose Picked Up</button>
      </div>
    ),
    SelectTrigger: ({ children }: any) => <div>{children}</div>,
    SelectValue: ({ children }: any) => <div data-testid="status-value">{children}</div>,
    SelectContent: ({ children }: any) => <div>{children}</div>,
    SelectItem: ({ children, value }: any) => <div data-pill-id={value}>{children}</div>,
  };
});

import { OrdersListStatusCell } from "./OrdersListStatusCell";

const pills = [
  {
    id: "pill-new",
    organizationId: "org-1",
    stateScope: "open",
    key: "new",
    name: "New",
    color: "#2563eb",
    customerVisible: false,
    notificationTriggerEligible: true,
    isDefault: true,
    isActive: true,
    sortOrder: 0,
    createdAt: "2026-07-19T00:00:00.000Z",
    updatedAt: "2026-07-19T00:00:00.000Z",
  },
  {
    id: "pill-design-needed",
    organizationId: "org-1",
    stateScope: "open",
    key: "design_needed",
    name: "Design Needed",
    color: "#b45309",
    customerVisible: false,
    notificationTriggerEligible: true,
    isDefault: false,
    isActive: true,
    sortOrder: 1,
    createdAt: "2026-07-19T00:00:00.000Z",
    updatedAt: "2026-07-19T00:00:00.000Z",
  },
  {
    id: "pill-picked-up",
    organizationId: "org-1",
    stateScope: "production_complete",
    key: "picked_up",
    name: "Picked Up",
    color: "#0369a1",
    customerVisible: false,
    notificationTriggerEligible: true,
    isDefault: false,
    isActive: true,
    sortOrder: 2,
    createdAt: "2026-07-19T00:00:00.000Z",
    updatedAt: "2026-07-19T00:00:00.000Z",
  },
];

const row = {
  id: "order-20000",
  state: "open",
  statusPillId: "pill-design-needed",
  statusPillValue: "Design Needed",
};

async function renderCell(currentRow: React.ComponentProps<typeof OrdersListStatusCell>['row'] = row, compactCompletionWarning = false, inlineTracking = false) {
  const { act } = require("react") as typeof import("react");
  const { createRoot } = require("react-dom/client") as typeof import("react-dom/client");
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(<OrdersListStatusCell row={currentRow} compactCompletionWarning={compactCompletionWarning} inlineTracking={inlineTracking} />));
  return { act, container, root };
}

describe("Orders list status cell", () => {
  test('operational completion takes precedence over an old ready-for-shipment pill', async () => {
    const { act, container, root } = await renderCell({ ...row, state: 'production_complete', status: 'operationally_complete', statusPillValue: 'Ready for Shipment' });
    expect(container.textContent).toBe('Operationally Complete');
    expect(container.querySelector('[data-testid="status-select"]')).toBeNull();
    await act(async () => root.unmount());
    delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  });
  beforeEach(() => {
    mockMutate.mockReset();
    mockUseOrderStatusPills.mockReturnValue({ data: pills, isLoading: false });
    mockUseAssignOrderStatusPill.mockReturnValue({ mutate: mockMutate, isPending: false });
  });

  test("shows the compact Customer Orders warning beneath the Complete pill only while the order is open", async () => {
    const completePill = { ...pills[0], id: "pill-complete", key: "complete", name: "Complete" };
    mockUseOrderStatusPills.mockReturnValue({ data: [...pills, completePill], isLoading: false });
    const completeRow = { ...row, statusPillId: completePill.id, statusPillValue: completePill.name };
    const { act, container, root } = await renderCell(completeRow, true);

    const warning = container.querySelector('[role="status"]');
    expect(warning?.textContent).toBe("Fulfillment Open");
    expect(warning?.previousElementSibling?.querySelector('[data-testid="status-value"]')?.textContent).toBe("Complete");
    expect(warning?.className.split(" ")).toEqual(expect.arrayContaining(["whitespace-nowrap", "text-xs", "text-red-700", "dark:text-red-300"]));

    await act(async () => root.render(<OrdersListStatusCell row={row} compactCompletionWarning />));
    expect(container.querySelector('[role="status"]')).toBeNull();
    await act(async () => root.render(<OrdersListStatusCell row={{ ...completeRow, state: "closed" }} compactCompletionWarning />));
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(mockMutate).not.toHaveBeenCalled();
    await act(async () => root.unmount());
    delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  });

  test("renders a persisted canonical New assignment in the Orders list", async () => {
    const { act, container, root } = await renderCell({
      id: "order-new",
      state: "open",
      statusPillId: "pill-new",
      statusPillValue: "New",
    });

    expect(container.querySelector('[data-testid="status-select"]')?.getAttribute("data-selected-value")).toBe("pill-new");
    expect(container.querySelector('[data-testid="status-value"]')?.textContent).toBe("New");
    await act(async () => root.unmount());
    delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  });

  test("shows Picked Up immediately after successful assignment without remounting the row", async () => {
    mockMutate.mockImplementation((_value, options: any) => options.onSuccess({
      data: { id: row.id, statusPillId: "pill-picked-up", statusPillValue: "Picked Up" },
      statusPill: { id: "pill-picked-up", key: "picked_up", name: "Picked Up", color: "#0369a1" },
    }));
    const { act, container, root } = await renderCell();

    expect(container.querySelector('[data-testid="status-value"]')?.textContent).toContain("Design Needed");
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="choose-picked-up"]')?.click());

    expect(container.querySelector('[data-testid="status-select"]')?.getAttribute("data-selected-value")).toBe("pill-picked-up");
    expect(container.querySelector('[data-testid="status-value"]')?.textContent).toBe("Picked Up");
    expect(container.querySelector('[data-testid="status-value"] [style]')?.getAttribute("style")).toContain("rgb(3, 105, 161)");

    await act(async () => root.unmount());
    delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  });

  test("rolls the visible row back to Design Needed when assignment fails", async () => {
    mockMutate.mockImplementation((_value, options: any) => options.onError(new Error("Rejected")));
    const { act, container, root } = await renderCell();

    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="choose-picked-up"]')?.click());

    expect(container.querySelector('[data-testid="status-select"]')?.getAttribute("data-selected-value")).toBe("pill-design-needed");
    expect(container.querySelector('[data-testid="status-value"]')?.textContent).toBe("Design Needed");

    await act(async () => root.unmount());
    delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  });
});

test.each(['invoiced', 'operationally_complete', 'completed'])('closed lifecycle overrides stale %s status and billing pill', async status => {
  mockMutate.mockReset();
  const { act, container, root } = await renderCell({ ...row, state: 'closed', status, statusPillValue: 'Invoiced' });
  expect(container.textContent).toBe('Closed');
  expect(container.querySelector('[data-testid="status-select"]')).toBeNull();
  expect(mockMutate).not.toHaveBeenCalled();
  await act(async () => root.unmount());
  delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
});

const held = { held: true, creditLimitCents: 0, exposureCents: 50000, requiredPaymentCents: 50000, overrideApplied: false };
test('financial hold remains a supplemental badge while the primary pill stays assigned', async () => {
  const props = { id: 'held-order', state: 'open', status: 'new', statusPillValue: 'New', creditHold: held, lineItemsCount: 1 };
  const { act, container, root } = await renderCell(props);
  expect(container.querySelector('[data-testid="status-value"]')?.textContent).toBe('New');
  expect(container.querySelector('[data-testid="awaiting-payment-badge"]')?.textContent).toBe('Awaiting Payment');
  await act(async () => root.render(<OrdersListStatusCell row={{ ...props, creditHold: { ...held, held: false }, proofActionRequired: true }} />));
  expect(container.querySelector('[data-testid="status-value"]')?.textContent).toBe('New');
  expect(container.querySelector('[data-testid="awaiting-payment-badge"]')).toBeNull();
  await act(async () => root.render(<OrdersListStatusCell row={{ ...props, creditHold: { ...held, held: false } }} />));
  expect(container.querySelector('[data-testid="status-value"]')?.textContent).toBe('New');
  await act(async () => root.render(<OrdersListStatusCell row={props} />));
  expect(container.querySelector('[data-testid="status-value"]')?.textContent).toBe('New');
  expect(container.querySelector('[data-testid="awaiting-payment-badge"]')?.textContent).toBe('Awaiting Payment');
  await act(async () => root.unmount());
});
test('historical completion outranks a stale financial hold', async () => {
  const { act, container, root } = await renderCell({ ...row, state: 'closed', status: 'operationally_complete', creditHold: held });
  expect(container.textContent).toBe('Closed');
  await act(async () => root.unmount());
});


test('the shared internal/customer Order cell shows tracking beside independent partial fulfillment status', async () => {
  const tracking = { shipmentId: 'shipment', packageId: null, carrier: 'UPS', serviceLevel: null, trackingNumber: '1Z1234567890123456', trackingUrl: 'https://evil.invalid', status: 'unavailable' as const, lastCarrierUpdateAt: null, lastCheckedAt: null, estimatedDeliveryDate: null, deliveredAt: null, updatesUnavailable: true };
  const { act, container, root } = await renderCell({ ...row, shipmentTracking: { statusLabel: 'Partially shipped', hasShipments: true, trackingPackages: [tracking, { ...tracking, shipmentId: 'shipment-2', carrier: 'USPS', trackingNumber: '9400111899223855481234' }] } });
  expect(container.textContent).toContain('Fulfillment: Partially shipped');
  expect(container.textContent).toContain('Design Needed');
  expect(container.querySelector('a')?.hostname).toBe('www.ups.com');
  expect(container.querySelectorAll('a')).toHaveLength(1);
  await act(async () => (container.querySelector('[aria-expanded]') as HTMLButtonElement).click());
  expect(container.querySelectorAll('a')).toHaveLength(2);
  expect(container.querySelector('button[aria-label="Copy tracking number 9400111899223855481234"]')).not.toBeNull();
  await act(async () => root.unmount());
  delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
});

const trackingPackage = {
  shipmentId: 'shipped-1', packageId: 'box-1', carrier: 'UPS', serviceLevel: 'Ground',
  trackingNumber: '1Z1234567890123456', trackingUrl: 'https://example.invalid',
  status: 'unavailable' as const, lastCarrierUpdateAt: null, lastCheckedAt: null,
  estimatedDeliveryDate: null, deliveredAt: null, updatesUnavailable: true,
};

test.each([
  { scenario: 'new', state: 'open', hasShipments: false, pill: 'New' },
  { scenario: 'in production', state: 'in_production', hasShipments: false, pill: 'In Production' },
  { scenario: 'awaiting fulfillment', state: 'production_complete', hasShipments: false, pill: 'Ready for Shipment' },
  { scenario: 'draft shipment', state: 'production_complete', hasShipments: true, pill: 'Ready for Shipment' },
  { scenario: 'voided shipment', state: 'production_complete', hasShipments: false, pill: 'Ready for Shipment' },
  { scenario: 'historical shipments only', state: 'closed', hasShipments: false, pill: 'Closed' },
])('keeps the $scenario row free of empty tracking details', async ({ state, hasShipments, pill }) => {
  const { act, container, root } = await renderCell({ ...row, state, statusPillId: null, statusPillValue: pill,
    shipmentTracking: { statusLabel: 'Not shipped', hasShipments, trackingPackages: [] },
  }, false, true);
  try {
    expect(container.textContent).toContain(pill);
    expect(container.textContent).not.toMatch(/Not shipped|Tracking Unavailable|No active tracking/);
    expect(container.querySelector('[aria-label^="Shipment tracking"]')).toBeNull();
  } finally { await act(async () => root.unmount()); }
});

test('shows an active tracking link on one line and keeps confirmed carrier exceptions visible', async () => {
  const { act, container, root } = await renderCell({ ...row, shipmentTracking: {
    statusLabel: 'Partially shipped', hasShipments: true, trackingPackages: [
      { ...trackingPackage, trackingNumber: null },
      trackingPackage,
      { ...trackingPackage, packageId: 'box-2', trackingNumber: '1Z9876543210987654',
        status: 'exception', lastCarrierUpdateAt: '2026-11-30T12:00:00Z' },
    ],
  } }, false, true);
  try {
    const summary = container.querySelector('[aria-label="Shipment tracking · Fulfillment: Partially shipped"]');
    expect(summary?.className).toContain('whitespace-nowrap');
    expect(summary?.querySelector('a')?.hostname).toBe('www.ups.com');
    expect(summary?.querySelector('a')?.className).toContain('truncate');
    expect(summary?.querySelector('a')?.title).toContain(trackingPackage.trackingNumber);
    expect(summary?.querySelector('[aria-label^="Copy tracking number"]')).not.toBeNull();
    expect(summary?.querySelector('[aria-label="Show 1 more tracking numbers"]')?.textContent).toBe('+1');
    expect(summary?.querySelector('[title="Delivery Exception"]')).not.toBeNull();
    expect(summary?.textContent).not.toMatch(/Tracking Unavailable|Carrier:|No tracking number/);
  } finally { await act(async () => root.unmount()); }
});

test.each(['Shipped', 'Fulfilled', 'Partially shipped'])('keeps %s without tracking as a single fulfillment label', async statusLabel => {
  const { act, container, root } = await renderCell({ ...row, shipmentTracking: {
    statusLabel, hasShipments: true, trackingPackages: [],
  } }, false, true);
  try {
    expect(container.querySelector(`[title="${statusLabel}"]`)?.textContent).toBe(statusLabel);
    expect(container.textContent).not.toMatch(/Tracking Unavailable|No active tracking/);
  } finally { await act(async () => root.unmount()); }
});

test('does not repeat the fulfillment label when the status pill already shows it', async () => {
  const { act, container, root } = await renderCell({ ...row, statusPillId: null, statusPillValue: 'Shipped',
    shipmentTracking: { statusLabel: 'Shipped', hasShipments: true, trackingPackages: [] },
  }, false, true);
  try {
    expect(container.querySelector('[data-testid="status-value"]')?.textContent).toBe('Shipped');
    expect(container.querySelector('[title="Shipped"]')).toBeNull();
  } finally { await act(async () => root.unmount()); }
});

test('leaves legacy tracking without a current shipment in the detailed views', async () => {
  const shipmentTracking = { statusLabel: 'Not shipped', hasShipments: false,
    trackingPackages: [{ ...trackingPackage, shipmentId: null, packageId: null, source: 'legacy' as const }],
  };
  const { act, container, root } = await renderCell({ ...row, shipmentTracking }, false, true);
  try {
    expect(container.textContent).not.toContain(trackingPackage.trackingNumber);
    await act(async () => root.render(<OrdersListStatusCell row={{ ...row, shipmentTracking }} />));
    expect(container.textContent).toContain(trackingPackage.trackingNumber);
  } finally { await act(async () => root.unmount()); }
});
