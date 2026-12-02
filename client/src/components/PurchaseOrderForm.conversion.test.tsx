/** @jest-environment jsdom */
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { PurchaseOrderForm } from "./PurchaseOrderForm";
import { configuredPurchaseConversion } from "@shared/purchaseOrderWorkflow";

const mockCreate = jest.fn().mockRejectedValue(new Error("end of submit fixture"));
jest.mock("@/hooks/usePurchaseOrders", () => ({ useCreatePurchaseOrder: () => ({ mutateAsync: mockCreate }), useUpdatePurchaseOrder: () => ({}), usePurchaseOrderRelatedOrderSearch: () => ({ data: [] }) }));
jest.mock("@/hooks/useMaterials", () => ({ useMaterials: () => ({ data: [
  { id: "configured", name: "Pack", inventoryUnitsPerPurchaseUnit: "12.000000" },
  { id: "missing", name: "Sheet", inventoryUnitsPerPurchaseUnit: null },
] }) }));
jest.mock("@/hooks/useVendors", () => ({ useVendors: () => ({ data: [] }) }));
jest.mock("@/contexts/navigationGuardRegistration", () => ({ useWorkspaceUnsavedChanges: () => {} }));
jest.mock("./PurchaseOrderMaterialPicker", () => ({ PurchaseOrderMaterialPicker: ({ onChange }: { onChange: (id: string) => void }) => <>{["configured", "missing", "none"].map(id => <button type="button" key={id} onClick={() => onChange(id)}>{id}</button>)}</> }));
jest.mock("@/components/titan", () => ({ DataCard: ({ children }: React.PropsWithChildren) => <section>{children}</section> }));

test("native buyer cannot save an unconfigured line or accidentally reuse the previous material's conversion", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const click = async (label: string) => act(async () => { Array.from(host.querySelectorAll("button")).find(b => b.textContent?.trim() === label)!.click(); });
  try {
    await act(async () => root.render(<PurchaseOrderForm initialVendorId="vendor" onCancel={jest.fn()} onSaved={jest.fn()} />));
    await click("configured"); expect(host.textContent).toContain("1 purchase unit = 12 inventory units");
    await click("missing"); expect(host.textContent).toContain("Set the conversion in the Material editor");
    expect(host.textContent).not.toContain("1 purchase unit =");
    await click("Save Draft"); expect(mockCreate).not.toHaveBeenCalled();
    await click("none"); await click("Save Draft");
    expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ lineItems: [expect.objectContaining({ materialId: null })] }));
  } finally { await act(async () => root.unmount()); host.remove(); }
});

test("explicit conversion accepts configured 1:1 and six-place decimals but rejects missing and invalid values", () => {
  for (const value of [undefined, null, "", " ", "0", 0, -1, Infinity, NaN, "12abc", "0.0000001"]) expect(configuredPurchaseConversion(value)).toBeNull();
  for (const value of ["1", "0.000001", "12345678.123456"]) expect(configuredPurchaseConversion(value)).toBe(value);
});
