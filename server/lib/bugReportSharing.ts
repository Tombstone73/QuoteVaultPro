import path from "path";
import type { BugReportScreenshotAttachment } from "@shared/schema";
import type { AiReviewDto } from "@shared/aiReviewContracts";

export interface ShareableBugReport {
  referenceNumber: string;
  type: string;
  title: string;
  description: string;
  severity: string;
  status: string;
  url: string;
  userAgent: string | null;
  screenWidth: number | null;
  screenHeight: number | null;
  createdAt: Date | string | null;
  createdByEmail: string | null;
  metadata: Record<string, unknown> | null;
  screenshotUrl: string | null;
  screenshotUrls: string[] | null;
  screenshotAttachments: BugReportScreenshotAttachment[] | null;
}

export interface ShareableNote {
  note: string;
  createdAt: Date | string | null;
  createdByEmail: string | null;
}

const SECRET_KEY = /(?:token|secret|password|passwd|api[_-]?key|access[_-]?key|auth|credential|session|signature|client[_-]?secret|code)/i;

export function redactReportText(value: unknown): string {
  if (value == null) return "Unavailable";
  return String(value)
    .replace(/-----BEGIN (?:[A-Z ]*PRIVATE KEY)-----[\s\S]*?-----END (?:[A-Z ]*PRIVATE KEY)-----/g, "[REDACTED PRIVATE KEY]")
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+\/-]+=*/gi, "[REDACTED AUTHORIZATION]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[REDACTED TOKEN]")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|AKIA[0-9A-Z]{16})\b/g, "[REDACTED CREDENTIAL]")
    .replace(/(https?:\/\/)[^\s/@]+@/gi, "$1[REDACTED]@")
    .replace(/([?&](?:[^=&#\s]*?(?:token|secret|password|passwd|key|auth|credential|session|signature|code)[^=&#\s]*?)=)[^&#\s]*/gi, "$1[REDACTED]")
    .replace(/\b((?:api[_-]?key|access[_-]?key|token|secret|password|passwd|authorization|credential|session[_-]?id|client[_-]?secret)["']?\s*[=:]\s*["']?)[^\s,;"'}]+/gi, "$1[REDACTED]");
}

function safeUrl(value: string): string {
  const redacted = redactReportText(value);
  try {
    const url = new URL(redacted);
    if (url.protocol !== "https:" && url.protocol !== "http:") return redacted;
    if (url.username || url.password) {
      url.username = "REDACTED";
      url.password = "";
    }
    url.searchParams.forEach((_value, key) => url.searchParams.set(key, "[REDACTED]"));
    if (url.hash && SECRET_KEY.test(url.hash)) url.hash = "[REDACTED]";
    return url.toString();
  } catch {
    return redacted;
  }
}

function stringField(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function objectField(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function reviewStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string").slice(0, 12) : [];
}

function timestamp(value: Date | string | null): string {
  if (!value) return "Unavailable";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Unavailable" : date.toISOString();
}

export function reportScreenshotAttachments(report: ShareableBugReport): BugReportScreenshotAttachment[] {
  const raw = Array.isArray(report.screenshotAttachments) && report.screenshotAttachments.length
    ? report.screenshotAttachments
    : Array.isArray(report.screenshotUrls) && report.screenshotUrls.length
      ? report.screenshotUrls.map((storagePath, displayOrder) => ({
          storagePath, displayOrder, filename: typeof storagePath === "string" ? path.basename(storagePath.split(/[?#]/)[0]) : "", mimeType: "image/*", size: 0,
        }))
      : typeof report.screenshotUrl === "string" && report.screenshotUrl
        ? [{ storagePath: report.screenshotUrl, displayOrder: 0, filename: path.basename(report.screenshotUrl.split(/[?#]/)[0]), mimeType: "image/*", size: 0 }]
        : [];
  return raw.slice(0, 5).map((item, index) => ({
    storagePath: typeof item?.storagePath === "string" ? item.storagePath : "",
    filename: typeof item?.filename === "string" ? item.filename : `screenshot-${index + 1}`,
    mimeType: typeof item?.mimeType === "string" ? item.mimeType : "image/*",
    size: typeof item?.size === "number" ? item.size : 0,
    displayOrder: typeof item?.displayOrder === "number" && Number.isFinite(item.displayOrder) ? item.displayOrder : index,
  })).sort((a, b) => a.displayOrder - b.displayOrder);
}

export function formatBugReportForChatGPT(report: ShareableBugReport, notes: ShareableNote[], attachments: BugReportScreenshotAttachment[], review?: AiReviewDto | null): string {
  const client = objectField(report.metadata?.autoContext);
  const server = objectField(report.metadata?.autoContextServer);
  const capture = (key: string) => stringField(client[key]) ?? stringField(server[key]);
  const url = safeUrl(report.url);
  let environment = "Unknown";
  try {
    const host = new URL(report.url).hostname.toLowerCase();
    if (host === "dev.printershero.com" || host === "api-dev.printershero.com") environment = "DEV";
    if (host === "printershero.com" || host === "www.printershero.com" || host === "api.printershero.com") environment = "MAIN";
  } catch { /* Invalid legacy URLs retain an unknown environment. */ }

  const lines = [
    `TitanOS bug report ${redactReportText(report.referenceNumber)}`,
    `Title: ${redactReportText(report.title)}`,
    `Type: ${redactReportText(report.type)}`,
    `Severity: ${redactReportText(report.severity)}`,
    `Status: ${redactReportText(report.status)}`,
    `Submitted: ${timestamp(report.createdAt)}`,
    `Submitted by: ${redactReportText(report.createdByEmail)}`,
    `Environment: ${environment} (inferred from captured URL)`,
    `Page URL: ${url}`,
    "",
    "Description",
    redactReportText(report.description),
    "",
    "Capture context",
    `Captured at: ${redactReportText(capture("capturedAt"))}`,
    `Route: ${redactReportText(capture("routePath"))}`,
    `Route name: ${redactReportText(capture("routeName"))}`,
    `Page title: ${redactReportText(capture("pageTitle"))}`,
    `Screen: ${report.screenWidth ?? "?"} x ${report.screenHeight ?? "?"}`,
    `Browser: ${redactReportText(report.userAgent ?? capture("browserUserAgent"))}`,
    "",
    `Screenshots: ${attachments.length}`,
    ...attachments.map((item, index) => `- ${index + 1}. ${redactReportText(item.filename || `screenshot-${index + 1}`)}`),
    "",
    `Internal notes: ${notes.length}`,
    ...notes.flatMap((note, index) => [
      `Note ${index + 1} (${timestamp(note.createdAt)}, ${redactReportText(note.createdByEmail)}):`,
      redactReportText(note.note),
    ]),
    "",
    "Current AI review (generated analysis; verify independently)",
    ...(review ? [
      `Status: ${redactReportText(review.status)}`,
      `Completed: ${timestamp(review.completedAt)}`,
      `Summary: ${redactReportText(review.summary)}`,
      `Severity assessment: ${redactReportText(review.severityAssessment)}`,
      `Business impact: ${redactReportText(review.businessImpact)}`,
      `Urgency: ${redactReportText(review.urgency)}`,
      `Implementation priority: ${redactReportText(review.implementationPriority)}`,
      `Workflow impact: ${redactReportText(review.workflowImpact)}`,
      `Revenue risk: ${redactReportText(review.revenueRisk)}`,
      `Suggested owner: ${redactReportText(review.suggestedOwner)}`,
      ...(reviewStrings(review.result?.affectedModules).map((value) => `Affected module: ${redactReportText(value)}`)),
      ...(reviewStrings(review.result?.reasoning).map((value) => `Reasoning: ${redactReportText(value)}`)),
      ...(reviewStrings(review.result?.unknowns).map((value) => `Unknown: ${redactReportText(value)}`)),
    ] : ["No current AI review."]),
    "",
    "Screenshots are separate image files in the report package. Review original images for sensitive content before sharing them.",
  ];
  return lines.join("\n") + "\n";
}

export function safeScreenshotObjectPath(storagePath: string, orgId: string, bucket: string, supabaseUrl: string | undefined): string | null {
  let objectPath = storagePath;
  if (/^https?:\/\//i.test(storagePath)) {
    if (!supabaseUrl) return null;
    try {
      const url = new URL(storagePath);
      if (url.origin !== new URL(supabaseUrl).origin) return null;
      const prefix = `/storage/v1/object/`;
      const match = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length).match(/^(?:public|sign)\/([^/]+)\/(.+)$/) : null;
      if (!match || decodeURIComponent(match[1]) !== bucket) return null;
      objectPath = decodeURIComponent(match[2]);
    } catch { return null; }
  }
  const expectedPrefix = `org_${orgId}/bug-screenshots/`;
  if (!objectPath.startsWith(expectedPrefix)) return null;
  const remainder = objectPath.slice(expectedPrefix.length);
  if (!/^[a-zA-Z0-9_-]+\/[a-zA-Z0-9_.-]+$/.test(remainder) || remainder.includes("..")) return null;
  return objectPath;
}

export function safeLocalScreenshotPath(storagePath: string): string | null {
  const match = /^local:bug-screenshots\/([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_.-]+)$/.exec(storagePath);
  if (!match || match[2].includes("..")) return null;
  return path.resolve(process.cwd(), "uploads", "bug-screenshots", match[1], match[2]);
}

export function imageExtension(bytes: Buffer): string | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return ".png";
  if (bytes.length >= 3 && bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return ".jpg";
  if (bytes.length >= 6 && /^GIF8[79]a$/.test(bytes.subarray(0, 6).toString("ascii"))) return ".gif";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return ".webp";
  if (bytes.length >= 2 && bytes.subarray(0, 2).toString("ascii") === "BM") return ".bmp";
  return null;
}

export function packageScreenshotName(index: number, extension: string): string {
  return `screenshots/screenshot-${index + 1}${extension}`;
}
