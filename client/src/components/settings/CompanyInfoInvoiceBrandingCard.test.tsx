import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeAll, afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { TextDecoder, TextEncoder } from "util";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { INVOICE_LOGO_MAX_BYTES, INVOICE_LOGO_TOO_LARGE_MESSAGE, INVOICE_LOGO_UNSUPPORTED_TYPE_MESSAGE } from "@shared/companyInfoInvoiceBranding";

(globalThis as any).TextEncoder = TextEncoder;
(globalThis as any).TextDecoder = TextDecoder;

const mockApiRequest = jest.fn<(...args: any[]) => Promise<any>>();
const mockApiFetchBlob = jest.fn<(...args: any[]) => Promise<Blob>>();
const mockToast = jest.fn();

jest.mock("@/lib/queryClient", () => ({
  apiRequest: mockApiRequest,
  apiFetchBlob: mockApiFetchBlob,
}));

jest.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));

jest.mock("@/components/ui/switch", () => ({
  Switch: ({ checked, id }: { checked?: boolean; id?: string }) => (
    <input id={id} type="checkbox" readOnly checked={checked} />
  ),
}));

const { renderToStaticMarkup } = require("react-dom/server") as typeof import("react-dom/server");
const { CompanyInfoInvoiceBrandingCard } = require("./CompanyInfoInvoiceBrandingCard") as typeof import("./CompanyInfoInvoiceBrandingCard");
const logoDataUrl = "data:image/png;base64,bG9nbw==";

beforeAll(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  mockApiRequest.mockClear();
  mockApiFetchBlob.mockReset();
  mockApiFetchBlob.mockResolvedValue(new Blob(["logo"], { type: "image/png" }));
  mockToast.mockClear();
  Object.defineProperty(URL, "createObjectURL", { configurable: true, value: jest.fn(() => "blob:logo-preview") });
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: jest.fn() });
  Object.defineProperty(HTMLImageElement.prototype, "decode", { configurable: true, value: jest.fn(async () => {}) });
});

afterEach(() => {
  document.body.innerHTML = "";
});

function renderWithCompanySettings(settings: Record<string, unknown>) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, queryFn: async () => settings },
      mutations: { retry: false },
    },
  });
  queryClient.setQueryData(["/api/company-settings"], settings);

  return renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>
      <CompanyInfoInvoiceBrandingCard />
    </QueryClientProvider>,
  );
}

function renderInteractive(settings: Record<string, unknown> = {}) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, queryFn: async () => settings },
      mutations: { retry: false },
    },
  });
  queryClient.setQueryData(["/api/company-settings"], settings);

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <CompanyInfoInvoiceBrandingCard />
      </QueryClientProvider>,
    );
  });

  return { container, root, queryClient };
}

function cleanup(root: Root, container: HTMLElement) {
  act(() => root.unmount());
  container.remove();
}

function file(name: string, size: number, type: string): File {
  const f = new File(["x"], name, { type });
  Object.defineProperty(f, "size", { value: size });
  return f;
}

function attachLogo(container: HTMLElement, selected: File) {
  const input = container.querySelector("input[type='file']") as HTMLInputElement;
  Object.defineProperty(input, "files", { value: [selected], configurable: true });
  act(() => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function waitForExpectation(assertion: () => void) {
  let lastError: unknown = null;
  for (let i = 0; i < 30; i++) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
  }
  throw lastError;
}

function clickSave(container: HTMLElement) {
  const saveButton = Array.from(container.querySelectorAll("button"))
    .find((button) => button.textContent?.includes("Save Company Info")) as HTMLButtonElement | undefined;
  expect(saveButton).toBeTruthy();
  act(() => {
    saveButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

describe("CompanyInfoInvoiceBrandingCard", () => {
  it("groups company identity fields separately from invoice payment details", () => {
    const html = renderWithCompanySettings({
      id: "settings_1",
      companyDisplayName: "Acme Print",
      legalCompanyName: "Acme Print LLC",
      phone: "555-0100",
      email: "billing@acme.test",
      website: "https://acme.test",
      physicalAddress: { line1: "1 Shop Way", city: "Dayton", state: "OH" },
      remittanceAddress: { enabled: true, line1: "PO Box 100", city: "Dayton", state: "OH" },
      checksPayableTo: "Acme Print LLC",
      invoicePaymentInstructions: "ACH on request",
      invoiceFooterNote: "Thank you",
    });

    expect(html).toContain("Company Info &amp; Branding");
    expect(html).toContain("Display name");
    expect(html).toContain("Legal name");
    expect(html).toContain("Invoice logo");
    expect(html).toContain("Physical address");
    expect(html).toContain("Invoice &amp; Payment Details");
    expect(html).toContain("Use separate remittance address");
    expect(html).toContain("Checks payable to");
    expect(html).toContain("Payment instructions");
    expect(html).toContain("Invoice footer note");
  });

  it("does not render separate remittance address inputs when disabled", () => {
    const html = renderWithCompanySettings({
      id: "settings_1",
      companyDisplayName: "Acme Print",
      remittanceAddress: { enabled: false, line1: "PO Box 100" },
    });

    expect(html).toContain("Invoice &amp; Payment Details");
    expect(html).toContain("Use separate remittance address");
    expect(html).not.toContain("Send payments to");
    expect(html).not.toContain("PO Box 100");
  });

  it("rejects oversized invoice logos before calling the upload endpoint", () => {
    const { container, root } = renderInteractive({ id: "settings_1" });

    attachLogo(container, file("large-logo.png", INVOICE_LOGO_MAX_BYTES + 1, "image/png"));

    expect(mockApiRequest).not.toHaveBeenCalled();
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({
      title: "Logo upload rejected",
      description: INVOICE_LOGO_TOO_LARGE_MESSAGE,
      variant: "destructive",
    }));

    cleanup(root, container);
  });

  it("rejects unsupported invoice logo types before calling the upload endpoint", () => {
    const { container, root } = renderInteractive({ id: "settings_1" });

    attachLogo(container, file("logo.gif", 1000, "image/gif"));

    expect(mockApiRequest).not.toHaveBeenCalled();
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({
      title: "Logo upload rejected",
      description: INVOICE_LOGO_UNSUPPORTED_TYPE_MESSAGE,
      variant: "destructive",
    }));

    cleanup(root, container);
  });

  it("loads and saves the fixed UPS handling fee in cents", async () => {
    mockApiRequest.mockImplementation(async (_method, _url, data) => ({
      json: async () => ({ id: "settings_1", ...data }),
    }));
    const { container, root } = renderInteractive({ id: "settings_1", upsShippingHandlingFeeCents: 250 });
    try {
      const input = container.querySelector<HTMLInputElement>("#ups-shipping-handling-fee")!;
      expect(input.value).toBe("2.50");

      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      act(() => {
        setValue.call(input, "3.25");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      clickSave(container);
      await waitForExpectation(() => {
        expect(mockApiRequest).toHaveBeenCalledWith(
          "PATCH", "/api/company-settings/settings_1", expect.objectContaining({ upsShippingHandlingFeeCents: 325 }),
        );
      });
    } finally {
      cleanup(root, container);
    }
  });

  it("keeps newer edits dirty through an older save response and background refetch", async () => {
    let finishSave!: (response: any) => void;
    mockApiRequest.mockImplementation(() => new Promise(resolve => { finishSave = resolve; }));
    const { container, root, queryClient } = renderInteractive({ id: "settings_1", companyDisplayName: "Original" });
    try {
      const input = container.querySelector<HTMLInputElement>("#company-display-name")!;
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      const type = (value: string) => act(() => { setValue.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
      expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(true);
      type("First edit");
      expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(false);
      clickSave(container);
      type("Newer edit");
      await waitForExpectation(() => expect(finishSave).toBeDefined());
      await act(async () => finishSave({ json: async () => ({ id: "settings_1", companyDisplayName: "First edit" }) }));
      await waitForExpectation(() => expect(input.value).toBe("Newer edit"));
      act(() => queryClient.setQueryData(["/api/company-settings"], { id: "settings_1", companyDisplayName: "Stale server result" }));
      expect(input.value).toBe("Newer edit");
      expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(false);
    } finally {
      cleanup(root, container);
    }
  });

  it("auto-saves the logo without saving dirty company fields, and manual save excludes the logo", async () => {
    mockApiRequest.mockImplementation(async (method: string, url: string, data?: any) => {
      if (url === "/api/company-settings/invoice-logo") {
        return {
          json: async () => ({
            success: true,
            assetId: "asset_1",
            invoiceLogoAssetId: "asset_1",
            invoiceLogoUrl: "/objects/uploads/org_1/invoice-logo/logo.png",
            previewUrl: logoDataUrl,
            settings: { id: "settings_1", invoiceLogoAssetId: "asset_1", invoiceLogoUrl: "/objects/uploads/org_1/invoice-logo/logo.png", invoiceLogoOriginalUrl: "/objects/uploads/org_1/invoice-logo/logo.png", companyDisplayName: "Acme Print" },
          }),
        };
      }
      return {
        json: async () => ({ id: "settings_1", ...data }),
      };
    });
    const { container, root } = renderInteractive({ id: "settings_1", companyDisplayName: "Acme Print" });
    const displayName = container.querySelector<HTMLInputElement>("#company-display-name")!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => { setValue.call(displayName, "Unsaved edit"); displayName.dispatchEvent(new Event("input", { bubbles: true })); });

    attachLogo(container, file("logo.png", 1000, "image/png"));
    await waitForExpectation(() => {
      expect(mockApiRequest).toHaveBeenCalledWith(
        "POST",
        "/api/company-settings/invoice-logo",
        expect.objectContaining({ fileName: "logo.png", mimeType: "image/png" }),
      );
      expect(container.textContent).toContain("Saved and active");
    });
    expect(mockApiRequest.mock.calls.filter(call => call[0] === "PATCH")).toHaveLength(0);
    expect(displayName.value).toBe("Unsaved edit");

    clickSave(container);
    await waitForExpectation(() => {
      expect(mockApiRequest).toHaveBeenCalledWith(
        "PATCH",
        "/api/company-settings/settings_1",
        expect.objectContaining({ companyDisplayName: "Unsaved edit" }),
      );
    });

    const saveCall = mockApiRequest.mock.calls.find((call) => call[0] === "PATCH") as any[] | undefined;
    expect(saveCall?.[2]).not.toHaveProperty("invoiceLogoUrl");
    expect(saveCall?.[2]).not.toHaveProperty("invoiceLogoAssetId");

    cleanup(root, container);
  });

  it("shows the selected file immediately instead of the returned storage URL", async () => {
    mockApiRequest.mockResolvedValue({
      json: async () => ({
        success: true,
        assetId: "asset_1",
        invoiceLogoAssetId: "asset_1",
        invoiceLogoUrl: "/objects/uploads/org_1/invoice-logo/logo.png",
        previewUrl: logoDataUrl,
      }),
    } as any);
    const { container, root } = renderInteractive({ id: "settings_1" });

    attachLogo(container, file("logo.png", 1000, "image/png"));

    const immediatePreview = container.querySelector("img[alt='Invoice logo preview']") as HTMLImageElement | null;
    expect(immediatePreview?.getAttribute("src")).toBe("blob:logo-preview");

    await waitForExpectation(() => {
      const preview = container.querySelector("img[alt='Invoice logo preview']") as HTMLImageElement | null;
      expect(preview?.getAttribute("src")).toBe("blob:logo-preview");
    });
    expect(mockApiFetchBlob).not.toHaveBeenCalled();
    expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: "Logo uploaded" }));

    cleanup(root, container);
  });

  it("reads the saved logo through the authenticated object path on initial settings load", async () => {
    const { container, root } = renderInteractive({
      id: "settings_1",
      invoiceLogoAssetId: "asset_1",
      invoiceLogoUrl: "uploads/private/logo.png",
      invoiceLogoPreviewUrl: "/objects/uploads/org_1/invoice-logo/logo.png",
    });

    await waitForExpectation(() => {
      expect(mockApiFetchBlob).toHaveBeenCalledWith("/objects/uploads/org_1/invoice-logo/logo.png", expect.objectContaining({ method: "GET" }));
      const preview = container.querySelector("img[alt='Invoice logo preview']") as HTMLImageElement | null;
      expect(preview?.getAttribute("src")).toBe("blob:logo-preview");
      expect(container.textContent).toContain("Saved and active");
    });

    cleanup(root, container);
  });

  it("shows a friendly fallback when the saved logo cannot be resolved", () => {
    const { container, root } = renderInteractive({
      id: "settings_1",
      invoiceLogoAssetId: "asset_1",
      invoiceLogoUrl: "uploads/private/logo.png",
      invoiceLogoPreviewUrl: null,
    });

    expect(container.textContent).toContain("Logo could not be loaded");
    expect(container.querySelector("img[alt='Invoice logo preview']")).toBeNull();

    cleanup(root, container);
  });

  it("falls back from a missing derivative to the original image", async () => {
    mockApiFetchBlob.mockImplementation(async (url: string) => {
      if (url.includes("preview")) throw new Error("404");
      return new Blob(["original"], { type: "image/png" });
    });
    const { container, root } = renderInteractive({
      id: "settings_1", invoiceLogoAssetId: "asset_1",
      invoiceLogoPreviewUrl: "/objects/preview.png", invoiceLogoOriginalUrl: "/objects/original.png",
    });
    await waitForExpectation(() => expect(container.textContent).toContain("Saved and active"));
    expect(mockApiFetchBlob.mock.calls.map(call => call[0])).toEqual(["/objects/preview.png", "/objects/original.png"]);
    cleanup(root, container);
  });

  it("shows a saved-preview error after authorized and original image reads fail", async () => {
    mockApiFetchBlob.mockRejectedValue(new Error("403 Access denied"));
    const { container, root } = renderInteractive({
      id: "settings_1",
      invoiceLogoAssetId: "asset_1",
      invoiceLogoPreviewUrl: "/objects/missing-logo.png", invoiceLogoOriginalUrl: "/objects/broken-original.png",
    });
    await waitForExpectation(() => expect(container.textContent).toContain("Saved, but preview unavailable"));
    expect(mockApiFetchBlob).toHaveBeenCalledTimes(2);
    expect(container.querySelector("img[alt='Invoice logo preview']")).toBeNull();

    cleanup(root, container);
  });

  it("reports upload failure without claiming the logo is ready to save", async () => {
    mockApiRequest.mockRejectedValue(new Error("503: storage unavailable"));
    const { container, root } = renderInteractive({ id: "settings_1" });
    attachLogo(container, file("logo.png", 178 * 1024, "image/png"));
    await waitForExpectation(() => expect(container.textContent).toContain("Could not save logo. Previous logo retained."));
    expect(container.textContent).not.toContain("Saved and active");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("storage unavailable");
    expect(mockToast).not.toHaveBeenCalled();
    cleanup(root, container);
  });

  it("restores the previously saved preview when a replacement fails", async () => {
    mockApiRequest.mockRejectedValue(new Error("503: storage unavailable"));
    const { container, root } = renderInteractive({
      id: "settings_1", invoiceLogoAssetId: "asset_old",
      invoiceLogoOriginalUrl: "/objects/old.png", invoiceLogoUrl: "/objects/old.png",
    });
    try {
      await waitForExpectation(() => expect(container.textContent).toContain("Saved and active"));
      attachLogo(container, file("new.png", 1000, "image/png"));
      await waitForExpectation(() => expect(container.querySelector('[role="alert"]')?.textContent).toContain("Previous logo retained"));
      expect(mockApiFetchBlob).toHaveBeenCalledWith("/objects/old.png", expect.objectContaining({ method: "GET" }));
      expect(container.querySelector("img[alt='Invoice logo preview']")).toBeTruthy();
    } finally {
      cleanup(root, container);
    }
  });
});
