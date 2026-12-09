/** @jest-environment jsdom */
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MaterialForm } from "./MaterialForm";
import { PurchasingMaterialAdjustment } from "./PurchasingMaterialAdjustment";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
class TestResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
Object.assign(globalThis, { ResizeObserver: TestResizeObserver });

describe("Material form advanced fields", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    globalThis.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ success: true, data: [] }) })) as unknown as typeof fetch;
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    globalThis.fetch = originalFetch;
  });

  test.each(["saved", "denied", "stale", "wrong response target", "cancelled"])("separate purchasing Material review: %s", async outcome => {
    const material = { id: "m1", name: "Synthetic sheet", sku: "SHEET", materialForm: "sheet", inventoryUnit: "sheet", consumptionUnit: "sheet", vendorCostUnit: "pack", inventoryUnitsPerPurchaseUnit: "1", stockQuantity: "89", vendorCostPerUnit: "24", costPerUnit: "24", minStockAlert: "2", updatedAt: "2026-01-01T00:00:00.000Z" };
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    queryClient.setQueryData(["/api/materials", material.id], material);
    const onSaved = jest.fn(), onOpenChange = jest.fn();
    const request = jest.fn(async (_url: string, init?: RequestInit) => ({
      ok: outcome !== "denied" && outcome !== "stale", status: outcome === "denied" ? 403 : outcome === "stale" ? 409 : 200,
      json: async () => ({ success: true, data: { ...material, id: outcome === "wrong response target" && init?.method === "PATCH" ? "other" : material.id, inventoryUnitsPerPurchaseUnit: "12" }, ...(outcome === "stale" && { code: "MATERIAL_STALE", error: "Reopen the editor" }) }),
    }));
    globalThis.fetch = request as unknown as typeof fetch;
    await act(async () => root.render(<QueryClientProvider client={queryClient}><PurchasingMaterialAdjustment materialId={material.id} open onSaved={onSaved} onOpenChange={onOpenChange} /></QueryClientProvider>));
    const button = (text: string) => Array.from(document.querySelectorAll("button")).find(el => el.textContent === text)!;
    expect(document.querySelector('input[name="stockQuantity"]')).toBeNull();
    const input = document.querySelector<HTMLInputElement>('input[name="inventoryUnitsPerPurchaseUnit"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => { setter.call(input, "12"); input.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => button("Review Material changes").click());
    expect(document.body.textContent).toContain("1 to 12");
    expect(document.body.textContent).toContain("24 to 2.0000");
    expect(request).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
    await act(async () => button(outcome === "cancelled" ? "Cancel" : "GO: Save Material changes").click());
    const writes = request.mock.calls.filter(([, init]) => init?.method === "PATCH");
    if (outcome === "cancelled") expect(writes).toHaveLength(0);
    else {
      expect(writes).toHaveLength(1);
      expect(writes[0][0]).toBe("/api/materials/m1");
      expect(JSON.parse(String(writes[0][1]?.body))).toEqual({ inventoryUnitsPerPurchaseUnit: "12", expectedUpdatedAt: material.updatedAt });
    }
    expect(onSaved).toHaveBeenCalledTimes(outcome === "saved" ? 1 : 0);
    expect(onOpenChange).toHaveBeenCalledTimes(outcome === "saved" || outcome === "cancelled" ? 1 : 0);
  });

  test("keeps a collapsed JSON value and reopens and focuses it on validation failure", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => root.render(
      <QueryClientProvider client={queryClient}>
        <MaterialForm open onOpenChange={jest.fn()} familyAssignment={{ familyId: "family", familyName: "Canon M5 Ink", values: [{ dimensionId: "color", label: "Color", value: "Yellow" }] }} initialValues={{ name: "Canon M5 Ink - Yellow", sku: "CANON-M5-INK-YELLOW", materialForm: "liquid", inventoryUnit: "milliliter", consumptionUnit: "milliliter" }} />
      </QueryClientProvider>
    ));

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    const specsButton = Array.from(dialog!.querySelectorAll("button")).find((button) => button.textContent?.includes("Specs JSON"));
    const specs = dialog!.querySelector<HTMLTextAreaElement>('textarea[name="specsJson"]');
    expect(specsButton).toBeTruthy();
    expect(specs).toBeTruthy();
    expect(specs!.closest('[data-state="closed"]')).not.toBeNull();

    await act(async () => specsButton!.click());
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => { setter.call(specs, "{invalid"); specs!.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => specsButton!.click());
    expect(specs!.value).toBe("{invalid");
    expect(specs!.closest('[data-state="closed"]')).not.toBeNull();

    const save = Array.from(dialog!.querySelectorAll<HTMLButtonElement>('button[type="submit"]')).find((button) => button.textContent?.includes("Save & Finish"));
    await act(async () => save!.click());
    expect(dialog!.querySelector('[role="alert"]')?.textContent).toContain("Enter valid JSON");
    expect(specs!.closest('[data-state="open"]')).not.toBeNull();
    expect(document.activeElement).toBe(specs);
    expect(specs!.value).toBe("{invalid");
    expect(globalThis.fetch).not.toHaveBeenCalledWith(expect.stringContaining("/variants"), expect.objectContaining({ method: "POST" }));
  });
});
