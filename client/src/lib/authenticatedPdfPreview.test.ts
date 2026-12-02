import { afterEach, beforeEach, describe, expect, jest, test } from "@jest/globals";

import {
  downloadAuthenticatedPdf,
  openAuthenticatedPdfForPrint,
  openAuthenticatedPdfPreview,
} from "@/lib/authenticatedPdfPreview";
import { apiFetch } from "@/lib/queryClient";

jest.mock("@/lib/queryClient", () => ({
  apiFetch: jest.fn(),
}));

const mockedApiFetch = apiFetch as jest.MockedFunction<typeof apiFetch>;

function mockResponse(options: {
  ok: boolean;
  status: number;
  contentType: string;
  json?: unknown;
  text?: string;
  blob?: Blob;
}): Response {
  return {
    ok: options.ok,
    status: options.status,
    headers: {
      get: (name: string) => (name.toLowerCase() === "content-type" ? options.contentType : null),
    },
    clone: () => mockResponse(options),
    json: async () => {
      if (options.json === undefined) throw new Error("No JSON body");
      return options.json;
    },
    text: async () => options.text ?? "",
    blob: async () => options.blob ?? new Blob(),
  } as Response;
}

describe("openAuthenticatedPdfPreview", () => {
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  const originalOpen = window.open;
  const originalAppendChild = document.body.appendChild;

  beforeEach(() => {
    jest.useFakeTimers();
    mockedApiFetch.mockReset();
    URL.createObjectURL = jest.fn(() => "blob:quote-pdf");
    URL.revokeObjectURL = jest.fn();
    window.open = jest.fn(() => ({ closed: false } as Window));
  });

  afterEach(() => {
    jest.runOnlyPendingTimers();
    jest.useRealTimers();
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    window.open = originalOpen;
    document.body.appendChild = originalAppendChild;
    jest.restoreAllMocks();
  });

  test("fetches the quote PDF through the authenticated API path and opens a Blob URL", async () => {
    const previewWindow = { closed: false, opener: window } as unknown as Window;
    window.open = jest.fn(() => previewWindow);
    mockedApiFetch.mockResolvedValue(
      mockResponse({
        ok: true,
        status: 200,
        contentType: "application/pdf",
        blob: new Blob(["%PDF-1.4"], { type: "application/pdf" }),
      }),
    );

    await openAuthenticatedPdfPreview("/api/quotes/quote_123/pdf");

    expect(mockedApiFetch).toHaveBeenCalledWith("/api/quotes/quote_123/pdf", {
      method: "GET",
      credentials: "include",
      headers: {
        Accept: "application/pdf",
      },
    });
    expect(URL.createObjectURL).toHaveBeenCalledWith(expect.any(Blob));
    expect(window.open).toHaveBeenCalledWith("blob:quote-pdf", "_blank", "");
    expect(window.open).not.toHaveBeenCalledWith("/api/quotes/quote_123/pdf", "_blank", "noopener,noreferrer");
    expect(previewWindow.opener).toBeNull();
    jest.advanceTimersByTime(60_000);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    Object.defineProperty(previewWindow, "closed", { value: true });
    jest.advanceTimersByTime(5_000);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:quote-pdf");
  });

  test("reserves a native viewer during the click and submits edited PDF data through the authenticated API", async () => {
    const replace = jest.fn();
    const print = jest.fn();
    const previewWindow = { closed: false, location: { replace }, print } as unknown as Window;
    window.open = jest.fn(() => previewWindow);
    mockedApiFetch.mockImplementation(async () => {
      expect(window.open).toHaveBeenCalledWith("about:blank", "_blank", "");
      return mockResponse({ ok: true, status: 200, contentType: "application/pdf" });
    });
    const check = { amount: "25.07" };
    await openAuthenticatedPdfPreview("/api/purchase-orders/po/check-pdf", { postJson: check, requestPrint: true });
    expect(mockedApiFetch).toHaveBeenCalledWith("/api/purchase-orders/po/check-pdf", {
      method: "POST", credentials: "include",
      headers: { Accept: "application/pdf", "Content-Type": "application/json" }, body: JSON.stringify(check),
    });
    expect(replace).toHaveBeenCalledWith("blob:quote-pdf");
    expect(previewWindow.opener).toBeNull();
    jest.advanceTimersByTime(750);
    expect(print).toHaveBeenCalledTimes(1);
  });

  test("reports blocked pop-ups or closes a reserved window after a rejected PDF", async () => {
    window.open = jest.fn(() => null);
    await expect(openAuthenticatedPdfPreview("/check", { postJson: {} })).rejects.toThrow("Allow pop-ups");
    expect(mockedApiFetch).not.toHaveBeenCalled();
    const close = jest.fn();
    window.open = jest.fn(() => ({ close } as unknown as Window));
    mockedApiFetch.mockResolvedValue(mockResponse({
      ok: false, status: 422, contentType: "application/json", json: { error: "Payee is too long." },
    }));
    await expect(openAuthenticatedPdfPreview("/check", { postJson: {} })).rejects.toThrow("Payee is too long");
    expect(close).toHaveBeenCalledTimes(1);
  });

  test("reports expired authentication with a useful action", async () => {
    mockedApiFetch.mockResolvedValue(mockResponse({ ok: false, status: 401, contentType: "application/json", json: { message: "Unauthorized" } }));
    await expect(downloadAuthenticatedPdf("/api/orders/order_123/pdf?disposition=download", "Order_20727.pdf"))
      .rejects.toThrow("Sign in and try the PDF again");
  });

  test("surfaces JSON error messages without opening a direct PDF URL", async () => {
    mockedApiFetch.mockResolvedValue(
      mockResponse({
        ok: false,
        status: 401,
        contentType: "application/json",
        json: { message: "Unauthorized" },
      }),
    );

    await expect(openAuthenticatedPdfPreview("/api/quotes/quote_123/pdf")).rejects.toThrow("Sign in and try the PDF again");

    expect(window.open).not.toHaveBeenCalled();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  test("downloads the canonical Quote PDF through authenticated Blob fetch and retains it until the browser starts the download", async () => {
    const click = jest.fn();
    const remove = jest.fn();
    let downloadLink: HTMLAnchorElement | null = null;
    const originalCreateElement = document.createElement.bind(document);
    jest.spyOn(document, "createElement").mockImplementation((tagName: string) => {
      if (tagName === "a") {
        downloadLink = { click, remove, rel: "", href: "", download: "" } as any;
        return downloadLink!;
      }
      return originalCreateElement(tagName);
    });
    document.body.appendChild = jest.fn((node: Node) => node) as any;
    URL.createObjectURL = jest.fn(() => "blob:quote-pdf");
    mockedApiFetch.mockResolvedValue(
      mockResponse({
        ok: true,
        status: 200,
        contentType: "application/pdf",
        blob: new Blob(["%PDF-1.4"], { type: "application/pdf" }),
      }),
    );

    await downloadAuthenticatedPdf("/api/quotes/quote_123/pdf?disposition=download", "Quote-20595.pdf");

    expect(mockedApiFetch).toHaveBeenCalledWith("/api/quotes/quote_123/pdf?disposition=download", {
      method: "GET",
      credentials: "include",
      headers: {
        Accept: "application/pdf",
      },
    });
    expect(click).toHaveBeenCalled();
    expect(remove).toHaveBeenCalled();
    expect(downloadLink?.download).toBe("Quote-20595.pdf");
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    jest.runOnlyPendingTimers();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:quote-pdf");
  });

  test("opens an order PDF Blob for print without navigating to the raw API URL", async () => {
    const print = jest.fn();
    const focus = jest.fn();
    URL.createObjectURL = jest.fn(() => "blob:order-print");
    window.open = jest.fn(() => ({ closed: false, print, focus } as any));
    mockedApiFetch.mockResolvedValue(
      mockResponse({
        ok: true,
        status: 200,
        contentType: "application/pdf",
        blob: new Blob(["%PDF-1.4"], { type: "application/pdf" }),
      }),
    );

    await openAuthenticatedPdfForPrint("/api/orders/order_123/pdf?disposition=print");

    expect(window.open).toHaveBeenCalledWith("blob:order-print", "_blank", "noopener,noreferrer");
    expect(window.open).not.toHaveBeenCalledWith("/api/orders/order_123/pdf?disposition=print", "_blank", "noopener,noreferrer");

    jest.runOnlyPendingTimers();
    expect(focus).toHaveBeenCalled();
    expect(print).toHaveBeenCalled();
  });
});
