import { expect, jest, test } from "@jest/globals";
import { PDFDocument } from "pdf-lib";

const scope = { organizationId: "org_fixture", userId: "staff_fixture", conversationId: "chat_fixture" };
const row = { id: "pdf_fixture", orgId: scope.organizationId, uploadedByUserId: scope.userId, conversationId: scope.conversationId, removedAt: null, fileRecordId: "file_fixture", mimeType: "application/pdf", originalFilename: "scan.pdf" };
jest.unstable_mockModule("../db", () => ({ db: { select: (columns?: unknown) => ({ from: () => ({ where: () => columns ? { limit: async () => [{ id: scope.conversationId }] } : [row] }) }) } }));
jest.unstable_mockModule("../services/storage/StorageApplicationService", () => ({ storageApplicationService: {} }));
jest.unstable_mockModule("../services/storage/storageReferenceGuard", () => ({ deleteStoredObjectKeysIfUnreferenced: jest.fn() }));
const readOriginal = jest.fn<() => Promise<{ buffer: Buffer }>>();
jest.unstable_mockModule("../services/artwork/ArtworkFileAccessService", () => ({ readArtworkFileForOrganization: readOriginal }));
const render = jest.fn(async (_bytes: Buffer, pages: number[]) => pages.map(() => ({ mimeType: "image/png", dataUrl: "data:image/png;base64,fixture" })));
jest.unstable_mockModule("../services/assistantPdfVision", () => ({ renderAssistantPdfPages: render }));

test("authorized originals are extracted, but scanned pages never reach the renderer without validated vision", async () => {
  const { loadAssistantProviderAttachmentContext } = await import("../services/assistantImageAttachments");
  const pdf = await PDFDocument.create();
  for (let i = 0; i < 5; i++) pdf.addPage();
  const buffer = Buffer.from(await pdf.save());
  readOriginal.mockResolvedValue({ buffer });
  for (const vision of [undefined, false]) {
    const result = await loadAssistantProviderAttachmentContext(scope, [row.id], vision);
    expect(result.images).toHaveLength(0);
    expect(result.documents.join("\n")).toMatch(/visual inspection was not performed.*OCR/i);
    expect(result.documents.join("\n")).not.toMatch(/first (four|4)|initially supplied/i);
    expect(render).not.toHaveBeenCalled();
  }
  const visual = await loadAssistantProviderAttachmentContext(scope, [row.id], true);
  expect(visual.images).toHaveLength(4);
  expect(render).toHaveBeenCalledTimes(1);
  expect(render).toHaveBeenCalledWith(buffer, [1, 2, 3, 4]);
  expect(readOriginal).toHaveBeenCalledWith({ organizationId: scope.organizationId, fileRecordId: row.fileRecordId, variant: "original" });
});
