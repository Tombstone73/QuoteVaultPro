import { apiFetch } from "@/lib/queryClient";

const DEFAULT_PREVIEW_FEATURES = "";
const DEFAULT_NEW_TAB_FEATURES = "noopener,noreferrer";
const DEFAULT_BLOB_REVOKE_DELAY_MS = 60_000;
const PREVIEW_CLOSE_CHECK_MS = 5_000;

function getHeader(response: Response, name: string): string {
  return response.headers.get(name) ?? "";
}

async function readPdfErrorMessage(response: Response, fallback: string): Promise<string> {
  if (response.status === 401) return "Your session has expired. Sign in and try the PDF again.";
  if (response.status === 403) return "You do not have permission to open this PDF.";
  const jsonBody = await response
    .clone()
    .json()
    .catch(() => null);

  if (jsonBody && typeof jsonBody === "object") {
    const message = (jsonBody as { message?: unknown; error?: unknown }).message ?? (jsonBody as { message?: unknown; error?: unknown }).error;
    if (typeof message === "string" && message.trim()) {
      return message.trim();
    }
  }

  const text = await response.text().catch(() => "");
  return text.trim() || fallback;
}

export async function openAuthenticatedPdfPreview(
  url: string,
  options: {
    target?: string;
    features?: string;
    revokeDelayMs?: number;
    postJson?: object;
    requestPrint?: boolean;
  } = {},
): Promise<void> {
  const target = options.target ?? "_blank";
  const features = options.features ?? DEFAULT_PREVIEW_FEATURES;
  // The POST needs a new tab reserved while the click still has user activation.
  const reserved = options.postJson ? window.open("about:blank", target, features) : null;
  if (options.postJson && !reserved) throw new Error("Allow pop-ups for PrintersHero and try again.");

  let objectUrl: string | undefined;
  try {
    objectUrl = await fetchAuthenticatedPdfObjectUrl(url, options.postJson);
    const opened = reserved ?? window.open(objectUrl, target, features);
    if (!opened) throw new Error("PDF preview was blocked by the browser.");
    try { opened.opener = null; } catch { /* The viewer uses only the authenticated Blob URL. */ }
    if (reserved) reserved.location.replace(objectUrl);
    // Retain the Blob for the native viewer's Print and Download controls while it remains open.
    const previewUrl = objectUrl;
    const releaseWhenClosed = () => {
      if (opened.closed) URL.revokeObjectURL(previewUrl);
      else window.setTimeout(releaseWhenClosed, options.revokeDelayMs ?? PREVIEW_CLOSE_CHECK_MS);
    };
    window.setTimeout(releaseWhenClosed, options.revokeDelayMs ?? PREVIEW_CLOSE_CHECK_MS);
    if (options.requestPrint) requestBrowserPdfPrint(opened);
  } catch (error) {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    reserved?.close();
    throw error;
  }
}

function requestBrowserPdfPrint(opened: Window, delay = 750) {
  window.setTimeout(() => {
    try {
      if (opened.closed) return;
      opened.focus?.();
      opened.print?.();
    } catch {
      // Some viewers block programmatic printing. Their native Print control remains available.
    }
  }, delay);
}

export async function openAuthenticatedImagePreview(url: string): Promise<void> {
  const response = await apiFetch(url, {
    method: "GET",
    credentials: "include",
    headers: { Accept: "image/*" },
  });
  if (!response.ok) throw new Error(await readPdfErrorMessage(response, `Image request failed (${response.status})`));

  const contentType = getHeader(response, "content-type").toLowerCase();
  if (!contentType.startsWith("image/")) throw new Error("Image preview failed: server returned a non-image response.");
  const objectUrl = URL.createObjectURL(await response.blob());
  try {
    if (!window.open(objectUrl, "_blank", DEFAULT_NEW_TAB_FEATURES)) throw new Error("Image preview was blocked by the browser.");
  } catch (error) {
    URL.revokeObjectURL(objectUrl);
    throw error;
  }
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), DEFAULT_BLOB_REVOKE_DELAY_MS);
}

async function fetchAuthenticatedPdfObjectUrl(url: string, postJson?: object): Promise<string> {
  const response = await apiFetch(url, postJson ? {
    method: "POST", credentials: "include",
    headers: { Accept: "application/pdf", "Content-Type": "application/json" },
    body: JSON.stringify(postJson),
  } : {
    method: "GET", credentials: "include", headers: { Accept: "application/pdf" },
  });

  if (!response.ok) {
    const message = await readPdfErrorMessage(response, `PDF request failed (${response.status})`);
    throw new Error(message);
  }

  const contentType = getHeader(response, "content-type").toLowerCase();
  if (contentType && !contentType.includes("application/pdf")) {
    throw new Error("PDF preview failed: server returned a non-PDF response.");
  }

  const blob = await response.blob();
  const pdfBlob = blob.type === "application/pdf" ? blob : new Blob([blob], { type: "application/pdf" });
  return URL.createObjectURL(pdfBlob);
}

export async function downloadAuthenticatedPdf(url: string, filename: string): Promise<void> {
  const objectUrl = await fetchAuthenticatedPdfObjectUrl(url);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = filename;
  link.rel = "noopener noreferrer";
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    // Keep the Blob available until the browser has picked up the anchor click.
    // The existing bounded cleanup interval prevents retained object URLs.
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), DEFAULT_BLOB_REVOKE_DELAY_MS);
  }
}

export async function openAuthenticatedPdfForPrint(
  url: string,
  options: {
    target?: string;
    features?: string;
    revokeDelayMs?: number;
    printDelayMs?: number;
  } = {},
): Promise<void> {
  const objectUrl = await fetchAuthenticatedPdfObjectUrl(url);

  try {
    const opened = window.open(
      objectUrl,
      options.target ?? "_blank",
      options.features ?? DEFAULT_NEW_TAB_FEATURES,
    );

    if (!opened) {
      throw new Error("PDF preview was blocked by the browser.");
    }

    requestBrowserPdfPrint(opened, options.printDelayMs);
  } catch (error) {
    URL.revokeObjectURL(objectUrl);
    throw error;
  }

  window.setTimeout(
    () => URL.revokeObjectURL(objectUrl),
    options.revokeDelayMs ?? DEFAULT_BLOB_REVOKE_DELAY_MS,
  );
}
