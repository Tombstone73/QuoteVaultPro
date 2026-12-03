import { describe, expect, it } from "@jest/globals";
import {
  formatBugReportForChatGPT,
  imageExtension,
  packageScreenshotName,
  redactReportText,
  reportScreenshotAttachments,
  safeLocalScreenshotPath,
  safeScreenshotObjectPath,
  type ShareableBugReport,
} from "../lib/bugReportSharing";

const base: ShareableBugReport = {
  referenceNumber: "B-0042",
  type: "bug",
  title: "Save fails",
  description: "The button did not respond.",
  severity: "high",
  status: "open",
  url: "https://dev.printershero.com/orders/42?token=secret123&tab=details",
  userAgent: "Example Browser",
  screenWidth: 1920,
  screenHeight: 1080,
  createdAt: "2026-12-03T10:00:00.000Z",
  createdByEmail: "reporter@example.com",
  metadata: { autoContext: { capturedAt: "2026-12-03T09:59:00.000Z", routePath: "/orders/42", routeName: "Order", pageTitle: "Edit order", organization: { name: "Do not export" }, secret: "hidden" } },
  screenshotUrl: null,
  screenshotUrls: null,
  screenshotAttachments: null,
};

describe("bug report sharing", () => {
  it("formats long descriptions and notes without truncation or unrelated metadata", () => {
    const description = "Reproduction step. ".repeat(450);
    const text = formatBugReportForChatGPT({ ...base, description }, [{ note: "Engineering reproduced it.", createdAt: base.createdAt, createdByEmail: "engineer@example.com" }], []);
    expect(text).toContain(description);
    expect(text).toContain("Engineering reproduced it.");
    expect(text).toContain("Environment: DEV");
    expect(text).toContain("Route name: Order");
    expect(text).not.toContain("Do not export");
    expect(text).not.toContain("hidden");
    expect(text).not.toContain("secret123");
  });

  it("redacts credentials in report fields and notes", () => {
    const text = formatBugReportForChatGPT({ ...base, title: "password=letmein", description: "Authorization: Bearer abc123xyz; api_key=supersecret; ghp_abcdefghijklmnopqrstuvwxyz123456" }, [{ note: "token: abcdef123456", createdAt: null, createdByEmail: null }], []);
    for (const secret of ["letmein", "abc123xyz", "supersecret", "ghp_abcdefghijklmnopqrstuvwxyz123456", "abcdef123456", "secret123"]) {
      expect(text).not.toContain(secret);
    }
    expect(redactReportText("-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----")).not.toContain("abc");
  });

  it("keeps multiple screenshots in display order and supports a legacy single URL", () => {
    const attachments = reportScreenshotAttachments({ ...base, screenshotAttachments: [
      { filename: "second.webp", mimeType: "image/webp", size: 2, storagePath: "org_org1/bug-screenshots/temp/2.webp", displayOrder: 1 },
      { filename: "first.png", mimeType: "image/png", size: 1, storagePath: "org_org1/bug-screenshots/temp/1.png", displayOrder: 0 },
    ] });
    expect(attachments.map((item) => item.filename)).toEqual(["first.png", "second.webp"]);
    expect(reportScreenshotAttachments({ ...base, screenshotUrl: "org_org1/bug-screenshots/temp/legacy.jpg" })).toHaveLength(1);
    expect(reportScreenshotAttachments(base)).toEqual([]);
  });

  it("rejects other tenant objects, arbitrary URLs, and invalid local paths", () => {
    expect(safeScreenshotObjectPath("org_org1/bug-screenshots/temp/a.png", "org1", "titan-private", undefined)).toBe("org_org1/bug-screenshots/temp/a.png");
    expect(safeScreenshotObjectPath("org_org2/bug-screenshots/temp/a.png", "org1", "titan-private", undefined)).toBeNull();
    expect(safeScreenshotObjectPath("https://other.example/a.png", "org1", "titan-private", "https://storage.example")).toBeNull();
    expect(safeScreenshotObjectPath("https://storage.example/storage/v1/object/sign/titan-private/org_org1/bug-screenshots/temp/a.png?token=xyz", "org1", "titan-private", "https://storage.example")).toBe("org_org1/bug-screenshots/temp/a.png");
    expect(safeLocalScreenshotPath("local:bug-screenshots/../../secret.png")).toBeNull();
  });

  it("validates image bytes and keeps original supported formats", () => {
    expect(imageExtension(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))).toBe(".png");
    expect(imageExtension(Buffer.from([255, 216, 255, 0]))).toBe(".jpg");
    expect(imageExtension(Buffer.from("GIF89a"))).toBe(".gif");
    expect(imageExtension(Buffer.from("RIFF0000WEBP"))).toBe(".webp");
    expect(imageExtension(Buffer.from("BM00"))).toBe(".bmp");
    expect(imageExtension(Buffer.from("not an image"))).toBeNull();
    expect(packageScreenshotName(1, ".png")).toBe("screenshots/screenshot-2.png");
  });

  it("handles malformed legacy values without exposing full metadata", () => {
    const text = formatBugReportForChatGPT({ ...base, url: "invalid-url", createdAt: "invalid", metadata: { autoContext: { user: { password: "bad" }, capturedAt: 123 } } }, [], []);
    expect(text).toContain("Environment: Unknown");
    expect(text).toContain("Submitted: Unavailable");
    expect(text).not.toContain("bad");
    const malformed = reportScreenshotAttachments({ ...base, screenshotAttachments: [{} as NonNullable<ShareableBugReport["screenshotAttachments"]>[number]] });
    expect(malformed[0].storagePath).toBe("");
  });

  it("includes the current generated review without provider metadata or embedded secrets", () => {
    const review = {
      status: "completed", completedAt: "2026-12-03T12:00:00Z", summary: "Fix save; token=review-secret",
      severityAssessment: "high", businessImpact: "medium", urgency: "high", implementationPriority: "high",
      workflowImpact: "major", revenueRisk: "low", suggestedOwner: "Orders",
      result: { affectedModules: ["Orders"], reasoning: ["Save call fails"], unknowns: ["Root cause"] },
      providerMetadata: { apiKey: "must-not-export" },
    } as unknown as NonNullable<Parameters<typeof formatBugReportForChatGPT>[3]>;
    const text = formatBugReportForChatGPT(base, [], [], review);
    expect(text).toContain("generated analysis; verify independently");
    expect(text).toContain("Affected module: Orders");
    expect(text).not.toContain("review-secret");
    expect(text).not.toContain("must-not-export");
  });
});
