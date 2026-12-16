import fs from "node:fs";
import path from "node:path";

describe("Proofing artwork PDF preview contract", () => {
  const page = fs.readFileSync(path.join(process.cwd(), "client/src/pages/StaffProofingPage.tsx"), "utf8");

  test("uses the authenticated Blob preview helper instead of directly navigating to protected artwork", () => {
    expect(page).toContain('openAuthenticatedImagePreview, openAuthenticatedPdfPreview');
    expect(page).toContain("await openAuthenticatedPdfPreview(url)");
    expect(page).toContain('title: "Unable to open artwork preview"');
    expect(page).toContain("openingArtworkPreviewId");
    expect(page).toContain("onClick={() => void openArtworkPreview(source)}");
    expect(page).toContain("<AttachmentViewerDialog inline open");
    expect(page).toContain('aria-label="Open full proof"');
  });
});
