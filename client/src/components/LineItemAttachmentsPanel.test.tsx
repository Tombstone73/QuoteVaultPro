import React from "react";
import { act, useState } from "react";
import { describe, expect, jest, test } from "@jest/globals";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { TextDecoder, TextEncoder } from "util";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createRoot } from "react-dom/client";
import { LineItemAttachmentsPanel } from "./LineItemAttachmentsPanel";
import { uploadAttachmentViaChunked } from "@/lib/uploads/chunkedAttachmentUpload";
import { downloadAuthenticatedFile } from "@/lib/authenticatedFileDownload";
import { downloadArtwork } from "@/lib/artworkAccess";

const mockAttachmentViewerDialog = jest.fn();

jest.mock("@/lib/uploads/chunkedAttachmentUpload", () => ({
  uploadAttachmentViaChunked: jest.fn(),
}));

jest.mock("@/lib/authenticatedFileDownload", () => ({
  downloadAuthenticatedFile: jest.fn(),
}));

jest.mock("@/lib/artworkAccess", () => ({
  downloadArtwork: jest.fn(),
}));

jest.mock("@/lib/apiConfig", () => ({
  objectsUrl: (value: string) => value,
  resolveObjectsPublicUrl: (value: string) => value,
}));

jest.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ user: { role: "staff" } }),
}));

jest.mock("@/lib/getThumbSrc", () => ({ getThumbSrc: () => null }));

jest.mock("@/components/AttachmentViewerDialog", () => ({
  AttachmentViewerDialog: (props: any) => {
    mockAttachmentViewerDialog(props);
    const current = props.attachments?.[props.initialIndex ?? 0];
    return <div data-testid="order-artwork-viewer" data-open={String(props.open)} data-file-record-id={current?.fileRecordId ?? ""} />;
  },
}));

(globalThis as any).TextEncoder = TextEncoder;
(globalThis as any).TextDecoder = TextDecoder;
const { renderToStaticMarkup } = require("react-dom/server") as typeof import("react-dom/server");

function renderPanel(doubleSided: boolean, useSameArtworkBothSides?: boolean) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["/api/orders/order-1/line-items/line-1/files"], [
    {
      id: "art-front",
      source: "attachment",
      fileName: "front.pdf",
      fileUrl: "/objects/front.pdf",
      mimeType: "application/pdf",
      createdAt: "2026-07-16T00:00:00.000Z",
      side: "front",
    },
  ]);

  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <LineItemAttachmentsPanel
        quoteId={null}
        parentType="order"
        orderId="order-1"
        lineItemId="line-1"
        defaultExpanded
        doubleSided={doubleSided}
        useSameArtworkBothSides={useSameArtworkBothSides}
      />
    </QueryClientProvider>,
  );
}

function TemporaryArtworkHarness() {
  const [pending, setPending] = useState<any[]>([]);
  const [savedNames, setSavedNames] = useState<string[]>([]);

  return (
    <>
      <div data-testid="artwork-dirty-state">{pending.length > 0 ? "dirty" : "clean"}</div>
      <div data-testid="saved-artwork">{savedNames.join(",")}</div>
      <button type="button" onClick={() => setSavedNames(pending.map((file) => file.fileName))}>Save Item</button>
      <LineItemAttachmentsPanel
        quoteId={null}
        parentType="order"
        orderId={null}
        lineItemId="temp-line-1"
        defaultExpanded
        pendingOrderAttachments={pending}
        onTemporaryOrderUpload={async (files) => {
          setPending((current) => [
            ...current,
            ...files.map((file, index) => ({
              uploadId: `staged-${current.length + index + 1}`,
              fileName: file.name,
              mimeType: file.type,
              sizeBytes: file.size,
              uploadedAt: "2026-07-20T00:00:00.000Z",
            })),
          ]);
        }}
        onTemporaryOrderAttachmentRemove={(uploadId) => {
          setPending((current) => current.filter((file) => file.uploadId !== uploadId));
        }}
      />
    </>
  );
}

function setInputFiles(input: HTMLInputElement, files: File[]) {
  Object.defineProperty(input, "files", { configurable: true, value: files });
}

function createDropEvent(files: File[]) {
  const event = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", {
    configurable: true,
    value: { files, dropEffect: "none" },
  });
  return event;
}

describe("LineItemAttachmentsPanel artwork controls", () => {
  test("a failed classification save keeps Reference selected and offers retry", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    const filesPath = "/api/orders/order-1/line-items/line-1/files";
    client.setQueryData([filesPath], [{ id: "attachment-1", fileRecordId: "record-1", role: "artwork", fileName: "art.pdf", mimeType: "application/pdf", createdAt: "2026-07-20T00:00:00.000Z", side: "na" }]);
    client.setQueryData(["/api/system/status"], { thumbnailsEnabled: true });
    const previousFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(async () => ({ ok: false, status: 409, json: async () => ({ error: "Active production assignment" }) })) as unknown as typeof fetch;
    const host = document.createElement("div"); document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(<QueryClientProvider client={client}>
        <LineItemAttachmentsPanel quoteId={null} parentType="order" orderId="order-1" lineItemId="line-1" defaultExpanded />
      </QueryClientProvider>));
      const select = host.querySelector('select[aria-label="Artwork role for art.pdf"]') as HTMLSelectElement;
      expect(select.value).toBe('artwork');
      await act(async () => { select.value = 'reference'; select.dispatchEvent(new Event('change', { bubbles: true })); await Promise.resolve(); });
      expect((host.querySelector('select[aria-label="Artwork role for art.pdf"]') as HTMLSelectElement).value).toBe('reference');
      expect(host.textContent).toContain('Save failed');
      expect(Array.from(host.querySelectorAll('button')).some((button) => button.textContent === 'Retry')).toBe(true);
    } finally {
      await act(async () => root.unmount()); host.remove(); globalThis.fetch = previousFetch;
    }
  });

  test("classification reports Saved only after a refreshed Reference readback", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    const filesPath = "/api/orders/order-1/line-items/line-1/files";
    const file = { id: "attachment-1", fileRecordId: "record-1", fileName: "art.pdf", mimeType: "application/pdf", createdAt: "2026-07-20T00:00:00.000Z", side: "na" };
    client.setQueryData([filesPath], [{ ...file, role: 'artwork' }]);
    client.setQueryData(["/api/system/status"], { thumbnailsEnabled: true });
    const previousFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(async (input) => String(input).includes('artwork-allocation')
      ? { ok: true, json: async () => ({ data: { ...file, role: 'reference' } }) }
      : { ok: true, json: async () => ({ data: [{ ...file, role: 'reference' }], assets: [] }) }) as unknown as typeof fetch;
    const host = document.createElement("div"); document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(<QueryClientProvider client={client}>
        <LineItemAttachmentsPanel quoteId={null} parentType="order" orderId="order-1" lineItemId="line-1" defaultExpanded />
      </QueryClientProvider>));
      const select = host.querySelector('select[aria-label="Artwork role for art.pdf"]') as HTMLSelectElement;
      await act(async () => { select.value = 'reference'; select.dispatchEvent(new Event('change', { bubbles: true })); await Promise.resolve(); });
      expect((host.querySelector('select[aria-label="Artwork role for art.pdf"]') as HTMLSelectElement).value).toBe('reference');
      expect(host.textContent).toContain('Saved');
      expect(client.getQueryData<any[]>([filesPath])?.[0]?.role).toBe('reference');
    } finally {
      await act(async () => root.unmount()); host.remove(); globalThis.fetch = previousFetch;
    }
  });

  test("a dropped Order file releases upload controls while the preview refresh is pending", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    const filesPath = "/api/orders/order-1/line-items/line-1/files";
    client.setQueryData([filesPath], []);
    client.setQueryData(["/api/system/status"], { thumbnailsEnabled: true });
    const previewKey = ["/api/orders", "order-1", "line-item-previews"];
    client.setQueryData(previewKey, {});
    const proofFiles = ["/api/orders", "order-1", "line-items", "line-1", "files"];
    client.setQueryData(proofFiles, []);
    const otherLine = ["/api/orders", "order-1", "line-items", "line-2", "files"];
    client.setQueryData(otherLine, []);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const preview = new QueryObserver(client, { queryKey: previewKey, queryFn: async () => { await pending; return {}; } });
    const unsubscribe = preview.subscribe(() => {});
    const previousFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ data: [], assets: [] }) })) as unknown as typeof fetch;
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    let finishUpload!: () => void;
    jest.mocked(uploadAttachmentViaChunked).mockImplementationOnce(() =>
      new Promise(resolve => { finishUpload = () => resolve({ uploadId: "upload", finalizedFileId: "file", linkResponse: {} }); }));
    try {
      await act(async () => root.render(<QueryClientProvider client={client}>
        <LineItemAttachmentsPanel quoteId={null} parentType="order" orderId="order-1" lineItemId="line-1" defaultExpanded />
      </QueryClientProvider>));
      const zone = host.querySelector('[data-testid="line-item-artwork-dropzone"]')!;
      const button = zone.querySelector("button")!;
      const drop = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(drop, "dataTransfer", { value: { files: [new File(["art"], "banner.jpg", {type: "image/jpeg"})] } });
      await act(async () => { button.dispatchEvent(drop); });
      expect(drop.defaultPrevented).toBe(true);
      expect(button.disabled).toBe(true);
      await act(async () => { finishUpload(); });
      expect(preview.getCurrentResult().isFetching).toBe(true);
      expect(client.getQueryState(proofFiles)?.isInvalidated).toBe(true);
      expect(client.getQueryState(otherLine)?.isInvalidated).toBe(false);
      expect(button.disabled).toBe(false);
      expect(button.textContent).toContain("Upload Artwork");
    } finally {
      release();
      unsubscribe();
      await act(async () => root.unmount());
      globalThis.fetch = previousFetch;
      host.remove();
    }
  });

  test("existing Order line-item Upload Artwork sends the canonical artwork role", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    const filesPath = "/api/orders/order-1/line-items/line-1/files";
    client.setQueryData([filesPath], []);
    client.setQueryData(["/api/system/status"], { thumbnailsEnabled: true });
    const uploadMock = jest.mocked(uploadAttachmentViaChunked);
    uploadMock.mockResolvedValueOnce({} as any);
    const previousFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ data: [], assets: [] }) })) as unknown as typeof fetch;
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => root.render(
        <QueryClientProvider client={client}>
          <LineItemAttachmentsPanel
            quoteId={null}
            parentType="order"
            orderId="order-1"
            lineItemId="line-1"
            defaultExpanded
          />
        </QueryClientProvider>,
      ));
      const input = host.querySelector("input[type='file']") as HTMLInputElement;
      setInputFiles(input, [new File(["art"], "order-art.pdf", { type: "application/pdf" })]);
      await act(async () => {
        input.dispatchEvent(new Event("change", { bubbles: true }));
        await Promise.resolve();
      });

      expect(uploadMock).toHaveBeenCalledWith(expect.objectContaining({
        purpose: "order-attachment",
        parentId: "order-1",
        linkUrl: "/api/orders/order-1/files",
        linkBody: { orderLineItemId: "line-1", role: "artwork", side: "na" },
      }));
      expect(uploadMock).not.toHaveBeenCalledWith(expect.objectContaining({
        linkBody: expect.objectContaining({ role: "other" }),
      }));
    } finally {
      await act(async () => root.unmount());
      host.remove();
      globalThis.fetch = previousFetch;
      uploadMock.mockReset();
    }
  });

  test("generic Order Attachments retain non-artwork classification", () => {
    const genericAttachments = readFileSync(path.join(process.cwd(), "client/src/components/AttachmentsPanel.tsx"), "utf8");
    expect(genericAttachments).toContain('? { role: "other", side: "na" }');
    expect(genericAttachments).toContain('attachPayload.role = "other"');
  });

  test("quote artwork upload remains quote-scoped without an Order role override", () => {
    const panel = readFileSync(path.join(process.cwd(), "client/src/components/LineItemAttachmentsPanel.tsx"), "utf8");
    const quoteBranch = panel.slice(panel.indexOf('purpose: "quote-attachment"'), panel.indexOf("successCount++;", panel.indexOf('purpose: "quote-attachment"')));
    expect(quoteBranch).toContain("parentId: targetQuoteId");
    expect(quoteBranch).toContain("linkUrl: uploadApiPath");
    expect(quoteBranch).not.toContain("linkBody");
  });

  test("Order artwork downloads resolve the same canonical original as the viewer", () => {
    const panel = readFileSync(path.join(process.cwd(), "client/src/components/LineItemAttachmentsPanel.tsx"), "utf8");
    expect(panel).toContain("await downloadArtwork(file.fileRecordId, originalName, orderNumber)");
    expect(panel).toContain('/api/orders/${orderId}/line-items/${lineItemId}/files/${file.id}/download/proxy');
    expect(panel).toContain("await downloadAuthenticatedFile(proxyUrl, fileName)");
  });

  test.each([false, true])("Order artwork uses the same fileRecordId for View and Download (workspace %s)", async (orderWorkspace) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    const filesPath = "/api/orders/order-1/line-items/line-1/files";
    client.setQueryData([filesPath], [{
      id: "saved-1",
      fileRecordId: "record-1",
      source: "canonical",
      fileName: "saved-art.pdf",
      originalFilename: "saved-art.pdf",
      displayFilename: "20685_saved-art.pdf",
      mimeType: "application/pdf",
      createdAt: "2026-07-20T00:00:00.000Z",
      side: "na",
    }]);
    client.setQueryData(["/api/system/status"], { thumbnailsEnabled: true });
    const previousFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ data: [], assets: [] }) })) as unknown as typeof fetch;
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => root.render(
        <QueryClientProvider client={client}>
          <LineItemAttachmentsPanel quoteId={null} parentType="order" orderId="order-1" lineItemId="line-1" orderWorkspace={orderWorkspace} defaultExpanded={!orderWorkspace} />
        </QueryClientProvider>,
      ));
      const downloadButton = (orderWorkspace ? Array.from(host.querySelectorAll("button")).find((button) => button.textContent?.trim() === "Download") : host.querySelector("button[title='Download original file']")) as HTMLButtonElement;
      const previewButton = host.querySelector("button[aria-label='Preview 20685_saved-art.pdf']") as HTMLButtonElement;
      await act(async () => previewButton.click());
      expect(host.querySelector("[data-testid='order-artwork-viewer']")?.getAttribute("data-open")).toBe("true");
      expect(host.querySelector("[data-testid='order-artwork-viewer']")?.getAttribute("data-file-record-id")).toBe("record-1");

      await act(async () => downloadButton.click());

      expect(downloadArtwork).toHaveBeenCalledWith("record-1", "20685_saved-art.pdf", undefined);
      expect(downloadAuthenticatedFile).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      globalThis.fetch = previousFetch;
      jest.mocked(downloadAuthenticatedFile).mockReset();
      jest.mocked(downloadArtwork).mockReset();
      mockAttachmentViewerDialog.mockClear();
    }
  });

  test("legacy Order artwork without a fileRecordId retains the authenticated relationship proxy", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    const filesPath = "/api/orders/order-1/line-items/line-1/files";
    client.setQueryData([filesPath], [{
      id: "legacy-relationship",
      fileName: "legacy-art.png",
      originalFilename: "legacy-art.png",
      fileUrl: "/objects/legacy-art.png",
      mimeType: "image/png",
      createdAt: "2026-07-20T00:00:00.000Z",
      side: "na",
    }]);
    client.setQueryData(["/api/system/status"], { thumbnailsEnabled: true });
    const previousFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ data: [], assets: [] }) })) as unknown as typeof fetch;
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => root.render(
        <QueryClientProvider client={client}>
          <LineItemAttachmentsPanel quoteId={null} parentType="order" orderId="order-1" lineItemId="line-1" defaultExpanded />
        </QueryClientProvider>,
      ));
      const downloadButton = host.querySelector("button[title='Download original file']") as HTMLButtonElement;
      await act(async () => downloadButton.click());

      expect(downloadAuthenticatedFile).toHaveBeenCalledWith(
        "/api/orders/order-1/line-items/line-1/files/legacy-relationship/download/proxy",
        "legacy-art.png",
      );
      expect(downloadArtwork).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      globalThis.fetch = previousFetch;
      jest.mocked(downloadAuthenticatedFile).mockReset();
      jest.mocked(downloadArtwork).mockReset();
    }
  });

  test('quote line editor opens an external reference by browser navigation rather than downloading a proxy blob', async () => {
    const client = new QueryClient({defaultOptions:{queries:{retry:false,staleTime:Infinity}}});
    const url='https://supplier.invalid/proof.pdf';
    client.setQueryData(['/api/quotes/q/line-items/line/files'],[{id:'ref',fileName:'proof.pdf',fileUrl:url,fileRecordId:null,thumbStatus:'thumb_failed',createdAt:new Date().toISOString()}]);
    client.setQueryData(['/api/system/status'],{thumbnailsEnabled:true});
    const open=jest.spyOn(window,'open').mockReturnValue(null);
    const host=document.createElement('div'),root=createRoot(host);document.body.appendChild(host);
    try {
      await act(async()=>root.render(<QueryClientProvider client={client}><LineItemAttachmentsPanel quoteId="q" lineItemId="line" parentType="quote" defaultExpanded /></QueryClientProvider>));
      const download=host.querySelector<HTMLButtonElement>("button[title='Download original file']");
      expect(download).toBeTruthy(); await act(async()=>download!.click());
      expect(open).toHaveBeenCalledWith(url,'_blank','noopener,noreferrer');
      expect(downloadAuthenticatedFile).not.toHaveBeenCalled();expect(downloadArtwork).not.toHaveBeenCalled();
    } finally {await act(async()=>root.unmount());open.mockRestore();client.clear();host.remove();}
  });

  test("Order line Download All uses its own scoped archive and does not request file IDs", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(["/api/orders/order-1/line-items/line-1/files"], [{
      id: "art-1", fileRecordId: "record-1", fileName: "art.pdf", mimeType: "application/pdf", createdAt: "2026-07-20T00:00:00.000Z",
    }]);
    client.setQueryData(["/api/system/status"], { thumbnailsEnabled: true });
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(<QueryClientProvider client={client}>
        <LineItemAttachmentsPanel quoteId={null} parentType="order" orderId="order-1" lineItemId="line-1" defaultExpanded />
      </QueryClientProvider>));
      const button = Array.from(host.querySelectorAll("button")).find((item) => item.textContent?.includes("Download All"));
      expect(button).toBeTruthy();
      await act(async () => button?.click());
      expect(downloadAuthenticatedFile).toHaveBeenCalledWith("/api/orders/order-1/line-items/line-1/files/download-all", "order-line-line-1-files.zip");
    } finally {
      await act(async () => root.unmount());
      host.remove();
      jest.mocked(downloadAuthenticatedFile).mockReset();
    }
  });

  test("canonical image artwork downloads its original filename through the same resolver", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    const filesPath = "/api/orders/order-1/line-items/line-1/files";
    client.setQueryData([filesPath], [{
      id: "image-relationship",
      fileRecordId: "image-record",
      fileName: "proof.png",
      originalFilename: "customer proof.png",
      fileUrl: "/objects/ignored-for-canonical.png",
      mimeType: "image/png",
      createdAt: "2026-07-20T00:00:00.000Z",
      side: "na",
    }]);
    client.setQueryData(["/api/system/status"], { thumbnailsEnabled: true });
    const previousFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ data: [], assets: [] }) })) as unknown as typeof fetch;
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => root.render(
        <QueryClientProvider client={client}>
          <LineItemAttachmentsPanel quoteId={null} parentType="order" orderId="order-1" lineItemId="line-1" defaultExpanded />
        </QueryClientProvider>,
      ));
      const downloadButton = host.querySelector("button[title='Download original file']") as HTMLButtonElement;
      await act(async () => downloadButton.click());

      expect(downloadArtwork).toHaveBeenCalledWith("image-record", "customer proof.png", undefined);
      expect(downloadAuthenticatedFile).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      globalThis.fetch = previousFetch;
      jest.mocked(downloadAuthenticatedFile).mockReset();
      jest.mocked(downloadArtwork).mockReset();
    }
  });

  test("shows explicit Front/Back assignment controls only for double-sided line items", () => {
    const doubleSided = renderPanel(true);
    expect(doubleSided).toContain("Use same artwork on both sides");
    expect(doubleSided).toContain("Front artwork");
    expect(doubleSided).toContain("Back artwork");
    expect(doubleSided).toContain("Back artwork not assigned");

    const singleSided = renderPanel(false);
    expect(singleSided).not.toContain("Use same artwork on both sides");

    const sameArtwork = renderPanel(true, true);
    expect(sameArtwork).toContain('data-testid="order-use-same-artwork-both-sides"');
    expect(sameArtwork).toContain('data-state="checked"');
    expect(sameArtwork).not.toContain("Back artwork not assigned");
  });

  test.each([null, 10])("reflects the saved back quantity %s in the manager and collapsed warning", (backQuantity) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    const filesPath = "/api/orders/order-1/line-items/line-1/files";
    const file = { source: "attachment", mimeType: "application/pdf", createdAt: "2026-12-11T00:00:00.000Z", productionGroupId: null };
    client.setQueryData([filesPath], [
      { ...file, id: "front", fileName: "Offset front.pdf", role: "artwork", side: "front", productionQuantity: 10 },
      { ...file, id: "back", fileName: "Offset back.pdf", role: "artwork", side: "back", productionQuantity: backQuantity },
      ...["cut", "dieline", "original"].map(id => ({ ...file, id, fileName: id + ".pdf", role: "reference", side: "na", productionQuantity: null })),
    ]);
    const render = (defaultExpanded: boolean) => {
      const wrapper = document.createElement("div");
      wrapper.innerHTML = renderToStaticMarkup(<QueryClientProvider client={client}>
        <LineItemAttachmentsPanel quoteId={null} parentType="order" orderId="order-1" lineItemId="line-1"
          defaultExpanded={defaultExpanded} orderWorkspace doubleSided lineQuantity={10} />
      </QueryClientProvider>);
      return wrapper;
    };
    const expanded = render(true);
    const collapsed = render(false);
    const quantity = (name: string) => expanded.querySelector<HTMLInputElement>('input[aria-label="Production quantity for ' + name + '"]')?.value;
    expect(quantity("Offset front.pdf")).toBe("10");
    expect(quantity("Offset back.pdf")).toBe(backQuantity == null ? "" : "10");
    expect(quantity("cut.pdf")).toBeUndefined();
    expect(expanded.querySelector<HTMLSelectElement>('[data-testid="order-front-artwork-select"]')?.value).toBe("front");
    expect(expanded.querySelector<HTMLSelectElement>('[data-testid="order-back-artwork-select"]')?.value).toBe("back");
    if (backQuantity == null) {
      expect(expanded.textContent).toContain("Assigned 0 of 10");
      expect(expanded.textContent).toContain("Set the production quantity for Offset back.pdf");
      expect(collapsed.textContent).toContain("Set the production quantity for Offset back.pdf");
    } else {
      expect(expanded.textContent).not.toContain("Assigned 20 of 10");
      expect(expanded.textContent).not.toContain("Set the production quantity");
      expect(collapsed.textContent).not.toContain("Artwork allocation needs attention");
    }
  });

  test("an untouched blank quantity does not save a fallback, and saving the Back quantity clears the warning", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    const filesPath = "/api/orders/order-1/line-items/line-1/files";
    const front = { id: "front", fileName: "Offset front.pdf", role: "artwork", side: "front", productionQuantity: 10 };
    let back = { id: "back", fileName: "Offset back.pdf", role: "artwork", side: "back", productionQuantity: null as number | null };
    client.setQueryData([filesPath], [front, back]);
    client.setQueryData(["/api/system/status"], { thumbnailsEnabled: true });
    const save = jest.fn();
    const beforeFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/back/artwork-allocation")) {
        const patch = JSON.parse(String(init?.body));
        save(patch);
        back = { ...back, productionQuantity: patch.productionQuantity };
        return { ok: true, json: async () => ({ data: back }) };
      }
      return { ok: true, json: async () => ({ data: [front, back], assets: [] }) };
    }) as unknown as typeof fetch;

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(<QueryClientProvider client={client}>
        <LineItemAttachmentsPanel quoteId={null} parentType="order" orderId="order-1" lineItemId="line-1"
          defaultExpanded orderWorkspace doubleSided lineQuantity={10} />
      </QueryClientProvider>));
      const input = () => host.querySelector<HTMLInputElement>('input[aria-label="Production quantity for Offset back.pdf"]')!;
      expect(input().value).toBe("");
      await act(async () => input().dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
      expect(save).not.toHaveBeenCalled();
      await act(async () => {
        input().value = "10";
        input().dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
      });
      expect(save).toHaveBeenCalledTimes(1);
      expect(save).toHaveBeenCalledWith({ role: "artwork", productionQuantity: 10, productionGroupId: null });
      expect(input().value).toBe("10");
      expect(host.querySelector('[data-testid="artwork-allocation-summary"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      globalThis.fetch = beforeFetch;
    }
  });

  test("shows saved production allocation quantities and excludes proof rows from the summary", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["/api/orders/order-1/line-items/line-1/files"], [
      {
        id: "art-1",
        source: "attachment",
        fileName: "front.pdf",
        fileUrl: "/objects/front.pdf",
        mimeType: "application/pdf",
        createdAt: "2026-07-16T00:00:00.000Z",
        role: "artwork",
        side: "front",
        productionQuantity: 1,
      },
      {
        id: "art-2",
        source: "attachment",
        fileName: "back.pdf",
        fileUrl: "/objects/back.pdf",
        mimeType: "application/pdf",
        createdAt: "2026-07-16T00:00:00.000Z",
        role: "artwork",
        side: "back",
        productionQuantity: 1,
      },
      {
        id: "proof-1",
        source: "attachment",
        fileName: "proof.pdf",
        fileUrl: "/objects/proof.pdf",
        mimeType: "application/pdf",
        createdAt: "2026-07-16T00:00:00.000Z",
        role: "proof",
        productionQuantity: 1,
      },
    ]);

    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <LineItemAttachmentsPanel
          quoteId={null}
          parentType="order"
          orderId="order-1"
          lineItemId="line-1"
          defaultExpanded
          lineQuantity={1}
        />
      </QueryClientProvider>,
    );

    expect(html).not.toContain("Assigned 1 of 1");
    expect(html).toContain('value="1"');
    expect(html).not.toContain("Assigned 3 of 2");
  });

  test("shows the resolved staged single-artwork allocation before the line is saved", () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <LineItemAttachmentsPanel
          quoteId={null}
          parentType="order"
          orderId={null}
          lineItemId="temp-line-1"
          defaultExpanded
          lineQuantity={4}
          pendingOrderAttachments={[{
            uploadId: "staged-1",
            fileName: "banner.pdf",
            mimeType: "application/pdf",
            sizeBytes: 1200,
            uploadedAt: "2026-07-31T00:00:00.000Z",
            productionQuantity: 4,
            allocationSource: "automatic",
          }]}
          onTemporaryOrderAttachmentUpdate={() => undefined}
        />
      </QueryClientProvider>,
    );

    expect(html).toContain("Auto-filled from line quantity");
    expect(html).toContain("Artwork allocation: Assigned 4 of 4");
    expect(html).toContain("Remaining 0");
  });

  test("shows role and quantity controls for staged reference and production artwork", () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <LineItemAttachmentsPanel
          quoteId={null}
          parentType="order"
          orderId={null}
          lineItemId="temp-line-1"
          defaultExpanded
          lineQuantity={6}
          pendingOrderAttachments={[
            { uploadId: "reference", fileName: "proof.pdf", mimeType: "application/pdf", sizeBytes: 1200, uploadedAt: "2026-07-31T00:00:00.000Z", role: "reference", productionQuantity: null, allocationSource: "automatic" },
            { uploadId: "production", fileName: "final.pdf", mimeType: "application/pdf", sizeBytes: 1200, uploadedAt: "2026-07-31T00:00:00.000Z", role: "artwork", productionQuantity: 6, allocationSource: "automatic" },
          ]}
          onTemporaryOrderAttachmentUpdate={() => undefined}
        />
      </QueryClientProvider>,
    );

    expect(html).toContain("Reference / proof");
    expect(html).toContain("Qty to Produce");
    expect(html).toContain('aria-label="Qty to Produce for staged final.pdf"');
    expect(html).toContain("Artwork allocation: Assigned 6 of 6");
    expect(html).toContain("Remaining 0");
  });

  test("renders a multilayer staged artwork group as one finished-output quantity", () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <LineItemAttachmentsPanel
          quoteId={null}
          parentType="order"
          orderId={null}
          lineItemId="temp-line-1"
          defaultExpanded
          lineQuantity={250}
          pendingOrderAttachments={[
            { uploadId: "color", fileName: "color.pdf", mimeType: "application/pdf", sizeBytes: 1200, uploadedAt: "2026-07-31T00:00:00.000Z", productionQuantity: 250, productionGroupId: "window-cling-a", allocationSource: "manual" },
            { uploadId: "white", fileName: "white.pdf", mimeType: "application/pdf", sizeBytes: 1200, uploadedAt: "2026-07-31T00:00:00.000Z", productionQuantity: 250, productionGroupId: "window-cling-a", allocationSource: "manual" },
          ]}
          onTemporaryOrderArtworkSetUpdate={() => undefined}
        />
      </QueryClientProvider>,
    );

    expect(html).toContain("Artwork Set 1 · 2 required layers");
    expect(html).toContain("Artwork allocation: Assigned 250 of 250");
    expect(html).toContain("Remaining 0");
    expect(html).not.toContain("Assigned 500 of 250");
  });

  test("automatically assigns the only artwork file to Both when shared-art intent is active", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    const filesPath = "/api/orders/order-1/line-items/line-1/files";
    client.setQueryData([filesPath], [{
      id: "only-art",
      source: "attachment",
      fileName: "only-art.pdf",
      fileUrl: "/objects/only-art.pdf",
      mimeType: "application/pdf",
      createdAt: "2026-07-20T00:00:00.000Z",
      side: "na",
    }]);
    client.setQueryData(["/api/system/status"], { thumbnailsEnabled: true });
    const fetchMock = jest.fn(async () => ({ ok: true, json: async () => ({ data: { id: "only-art", side: "both" } }) })) as unknown as typeof fetch;
    const previousFetch = globalThis.fetch;
    globalThis.fetch = fetchMock;
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <LineItemAttachmentsPanel
              quoteId={null}
              parentType="order"
              orderId="order-1"
              lineItemId="line-1"
              defaultExpanded
              doubleSided
              useSameArtworkBothSides
            />
          </QueryClientProvider>,
        );
        await Promise.resolve();
      });

      expect(fetchMock).toHaveBeenCalledWith(
        `${filesPath}/only-art/artwork-side`,
        expect.objectContaining({ method: "PATCH", body: JSON.stringify({ side: "both" }) }),
      );
    } finally {
      await act(async () => root.unmount());
      host.remove();
      globalThis.fetch = previousFetch;
    }
  });

  test("button-selected artwork still stages through the temporary order path", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => root.render(
      <QueryClientProvider client={client}><TemporaryArtworkHarness /></QueryClientProvider>,
    ));
    const input = host.querySelector("input[type='file']") as HTMLInputElement;
    const file = new File(["art"], "button-art.pdf", { type: "application/pdf" });
    setInputFiles(input, [file]);
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });

    expect(host.textContent).toContain("button-art.pdf");
    expect(host.querySelector("[data-testid='line-item-artwork-count']")?.textContent).toBe("1");
    expect(host.querySelector("[data-testid='artwork-dirty-state']")?.textContent).toBe("dirty");

    await act(async () => root.unmount());
    host.remove();
  });

  test("drag and drop prevents navigation, stages artwork, updates count and persists on Save Item", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => root.render(
      <QueryClientProvider client={client}><TemporaryArtworkHarness /></QueryClientProvider>,
    ));
    const dropzone = host.querySelector("[data-testid='line-item-artwork-dropzone']") as HTMLElement;
    const file = new File(["art"], "dropped-art.pdf", { type: "application/pdf" });
    const dragEnterEvent = new Event("dragenter", { bubbles: true, cancelable: true });
    Object.defineProperty(dragEnterEvent, "dataTransfer", {
      configurable: true,
      value: { files: [file], dropEffect: "none" },
    });
    await act(async () => dropzone.dispatchEvent(dragEnterEvent));
    expect(dropzone.textContent).toContain("Drop files to add artwork");

    const dropEvent = createDropEvent([file]);
    await act(async () => {
      dropzone.dispatchEvent(dropEvent);
      await Promise.resolve();
    });

    expect(dropEvent.defaultPrevented).toBe(true);
    expect(host.textContent).toContain("dropped-art.pdf");
    expect(host.querySelector("[data-testid='line-item-artwork-count']")?.textContent).toBe("1");
    expect(host.querySelector("[data-testid='artwork-dirty-state']")?.textContent).toBe("dirty");

    const saveButton = Array.from(host.querySelectorAll("button")).find((button) => button.textContent === "Save Item") as HTMLButtonElement;
    await act(async () => saveButton.click());
    expect(host.querySelector("[data-testid='saved-artwork']")?.textContent).toBe("dropped-art.pdf");

    await act(async () => root.unmount());
    host.remove();
  });

  test("removes staged artwork locally and updates the count", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    function Harness() {
      const [pending, setPending] = useState([{
        uploadId: "staged-1",
        fileName: "staged-art.pdf",
        mimeType: "application/pdf",
        sizeBytes: 1200,
        uploadedAt: "2026-07-20T00:00:00.000Z",
      }]);
      return (
        <QueryClientProvider client={client}>
          <LineItemAttachmentsPanel
            quoteId={null}
            parentType="order"
            orderId={null}
            lineItemId="temp-line-1"
            defaultExpanded
            pendingOrderAttachments={pending}
            onTemporaryOrderAttachmentRemove={(uploadId) => (
              setPending((current) => current.filter((file) => file.uploadId !== uploadId))
            )}
          />
        </QueryClientProvider>
      );
    }

    await act(async () => root.render(<Harness />));
    expect(host.querySelector("[data-testid='line-item-artwork-count']")?.textContent).toBe("1");
    const removeButton = host.querySelector("button[aria-label='Remove staged artwork staged-art.pdf']") as HTMLButtonElement;
    await act(async () => removeButton.click());
    expect(host.textContent).not.toContain("staged-art.pdf");
    expect(host.querySelector("[data-testid='line-item-artwork-count']")).toBeNull();

    await act(async () => root.unmount());
    host.remove();
  });

  test("unlinks saved artwork, reports its side assignment, and updates the count", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    const filesPath = "/api/orders/order-1/line-items/line-1/files";
    client.setQueryData([filesPath], [{
      id: "saved-1",
      fileRecordId: "record-1",
      source: "attachment",
      fileName: "saved-art.pdf",
      fileUrl: "/objects/saved-art.pdf",
      mimeType: "application/pdf",
      createdAt: "2026-07-20T00:00:00.000Z",
      side: "both",
    }]);
    client.setQueryData(["/api/system/status"], { thumbnailsEnabled: true });
    const savedLine = {lineItemId:"line-1",previousUpdatedAt:"2026-07-20T00:00:00.000Z",updatedAt:"2026-07-21T00:00:00.000Z",
      artworkSideAssignment:{useSameArtworkBothSides:false}};
    const fetchMock = jest.fn(async (_url: unknown, init?: RequestInit) => ({
      ok: true,
      json: async () => init?.method === "DELETE" ? { success: true, savedLine } : { data: [], assets: [] },
    })) as unknown as typeof fetch;
    const previousFetch = globalThis.fetch;
    globalThis.fetch = fetchMock;
    const removed = jest.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => root.render(
        <QueryClientProvider client={client}>
          <LineItemAttachmentsPanel
            quoteId={null}
            parentType="order"
            orderId="order-1"
            lineItemId="line-1"
            defaultExpanded
            onSavedOrderArtworkEdit={removed}
          />
        </QueryClientProvider>,
      ));
      expect(host.querySelector("[data-testid='line-item-artwork-count']")?.textContent).toBe("1");
      const removeButton = host.querySelector("button[aria-label='Remove saved artwork saved-art.pdf']") as HTMLButtonElement;
      await act(async () => removeButton.click());

      expect(fetchMock).toHaveBeenCalledWith(`${filesPath}/saved-1`, expect.objectContaining({ method: "DELETE" }));
      expect(removed).toHaveBeenCalledWith("line-1", false, savedLine);
      expect(host.querySelector("[data-testid='line-item-artwork-count']")).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      globalThis.fetch = previousFetch;
    }
  });
});


describe("Order workspace artwork presentation", () => {
  const file = { id: "art-1", source: "attachment", fileName: "customer-full-production-filename.pdf", fileUrl: "/objects/art.pdf", mimeType: "application/pdf", createdAt: "2026-07-16T00:00:00.000Z", role: "artwork", productionQuantity: 1, thumbStatus: "thumb_ready" };
  function renderWorkspace(count: number, expanded = false) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["/api/orders/order-1/line-items/line-1/files"], Array.from({ length: count }, (_, index) => ({ ...file, id: `art-${index}`, fileName: index ? `design-${index}.pdf` : file.fileName })));
    return renderToStaticMarkup(<QueryClientProvider client={client}><LineItemAttachmentsPanel quoteId={null} parentType="order" orderId="order-1" lineItemId="line-1" lineQuantity={count} orderWorkspace defaultExpanded={expanded} /></QueryClientProvider>);
  }
  test("shows original identity, role and file actions while healthy single-file bookkeeping stays quiet", () => {
    const html = renderWorkspace(1);
    expect(html).toContain(file.fileName);
    expect(html).toContain(`Artwork role for ${file.fileName}`);
    expect(html).toContain("Preview");
    expect(html).toContain("Download");
    expect(html).toContain("Upload artwork");
    expect(html).not.toContain("Download All");
    expect(html).not.toContain("Assigned 1 of 1");
    expect(html).not.toContain("Artwork Set 1");
    expect(html).not.toContain("Production quantity");
  });
  test("uses the server-computed Order name in the line-item list without changing stored original metadata", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["/api/orders/order-1/line-items/line-1/files"], [{
      ...file, originalFilename: "Banner.pdf", displayFilename: "20685_Banner.pdf",
    }]);
    const html = renderToStaticMarkup(<QueryClientProvider client={client}>
      <LineItemAttachmentsPanel quoteId={null} parentType="order" orderId="order-1" lineItemId="line-1" defaultExpanded />
    </QueryClientProvider>);
    expect(html).toContain("20685_Banner.pdf");
  });
  test("keeps every original and its allocation controls accessible in a bounded large collection", () => {
    const html = renderWorkspace(27, true);
    expect(html).toContain("Download All");
    expect(html).toContain("design-26.pdf");
    expect(html).toContain("Production quantity for design-26.pdf");
    expect(html).toContain("max-h-[24rem] overflow-y-auto");
    expect(html).not.toContain("Artwork Set 27");
  });
});
