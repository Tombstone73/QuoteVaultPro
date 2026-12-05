import type { Express, RequestHandler } from "express";
import { z } from "zod";
import { defineStaffRead, staffOperationsFor } from "../operations";
import { getRequestOrganizationId } from "../tenantContext";
import { ArtworkOriginalAccessError, readArtworkFileForOrganization, type ArtworkAccessVariant } from "../services/artwork/ArtworkFileAccessService";
import { requestArtworkDerivativeRecovery } from "../services/artwork/requestArtworkDerivativeRecovery";

export function registerArtworkAccessRoutes(app: Express, middleware: {
  isAuthenticated: RequestHandler;
  tenantContext: RequestHandler;
  assertInternalUser: (req: any, res: any) => boolean;
}, dependencies: {
  readArtworkFileForOrganization?: typeof readArtworkFileForOrganization;
  requestArtworkDerivativeRecovery?: typeof requestArtworkDerivativeRecovery;
  inspectArtworkPdfSize?: typeof import("../services/artwork/ArtworkPdfSizeService").inspectArtworkPdfSize;
} = {}): void {
  const readArtwork = dependencies.readArtworkFileForOrganization ?? readArtworkFileForOrganization;
  const requestRecovery = dependencies.requestArtworkDerivativeRecovery ?? requestArtworkDerivativeRecovery;
  const sourceSchema = z.union([
    z.object({ uploadId: z.string().uuid() }).strict(),
    z.object({ fileRecordId: z.string().regex(/^[a-zA-Z0-9_-]{1,200}$/) }).strict(),
  ]);
  async function dimensions(organizationId: string, userId: string, source: z.infer<typeof sourceSchema>) {
    const inspect = dependencies.inspectArtworkPdfSize ?? (await import("../services/artwork/ArtworkPdfSizeService")).inspectArtworkPdfSize;
    return inspect({ organizationId, userId, source });
  }
  staffOperationsFor(app).register(defineStaffRead({ id: "artwork.pdfDimensions", description: "Inspect dimensions of an owned finalized upload or currently attached tenant PDF.",
    transports: [{ method: "POST", path: "/api/artwork/pdf-size" }], input: z.object({ source: sourceSchema }).strict(),
    available: () => true, authorize: () => {}, async read(actor, { source }) {
      try { return await dimensions(actor.organizationId, actor.userId, source); }
      catch { throw new Error("Dimensions unavailable."); }
    },
  }));
  app.post("/api/artwork/pdf-size", middleware.isAuthenticated, middleware.tenantContext, async (req: any, res) => {
    if (!middleware.assertInternalUser(req, res)) return;
    const organizationId = getRequestOrganizationId(req);
    const userId = req.user?.id ?? req.user?.claims?.sub;
    const source = sourceSchema.safeParse(req.body);
    if (!organizationId || !userId || !source.success) return res.status(400).json({ message: "Dimensions unavailable." });
    res.setHeader("Cache-Control", "no-store");
    try {
      const analysis = await dimensions(organizationId, userId, source.data);
      if (!analysis) return res.status(404).json({ message: "Dimensions unavailable." });
      return res.json({ success: true, data: { analysis } });
    } catch {
      return res.status(422).json({ message: "Dimensions unavailable." });
    }
  });
  app.get("/api/artwork/file-records/:fileRecordId/content", middleware.isAuthenticated, middleware.tenantContext, async (req: any, res) => {
    if (!middleware.assertInternalUser(req, res)) return;
    const organizationId = getRequestOrganizationId(req);
    const parsed = z.object({ fileRecordId: z.string().trim().min(1) }).safeParse(req.params);
    if (!organizationId || !parsed.success) return res.status(404).json({ message: "Artwork file is unavailable." });

    const variant: ArtworkAccessVariant = req.query?.variant === "thumbnail"
      ? "thumbnail"
      : req.query?.variant === "preview"
        ? "preview"
        : "original";
    try {
      const artwork = await readArtwork({ organizationId, fileRecordId: parsed.data.fileRecordId, variant });
      if (!artwork) {
        if (variant !== "original") {
          try {
            await requestRecovery({ organizationId, fileRecordId: parsed.data.fileRecordId, variant });
          } catch (recoveryError) {
            console.error("[ArtworkAccess] Could not request derivative recovery", recoveryError);
          }
        }
        return res.status(404).json({ message: "Artwork file is unavailable." });
      }

      const filename = artwork.filename.replace(/[\r\n\\"]/g, "_");
      res.setHeader("Cache-Control", "private, max-age=60");
      res.setHeader("Content-Disposition", `${req.query?.download === "1" ? "attachment" : "inline"}; filename="${filename}"`);
      res.type(artwork.mimeType);
      return res.send(artwork.buffer);
    } catch (error) {
      if (error instanceof ArtworkOriginalAccessError) {
        console.error("[ArtworkAccess] Original unavailable", { fileRecordId: parsed.data.fileRecordId, organizationId, code: error.code });
        return res.status(error.statusCode).json({
          code: error.code,
          message: error.code === "ARTWORK_ORIGINAL_MISSING"
            ? "The original artwork is unavailable. Ask for a new upload before production."
            : error.code === "ARTWORK_ORIGINAL_RESTORING"
              ? "The original artwork is archived or restoring. Request restoration, then retry."
            : "Artwork storage is temporarily unavailable. Retry the download.",
        });
      }
      console.error("[ArtworkAccess] Failed to read canonical artwork", { fileRecordId: parsed.data.fileRecordId, organizationId, error });
      return res.status(503).json({ code: "ARTWORK_STORAGE_UNAVAILABLE", message: "Artwork storage is temporarily unavailable. Retry the download." });
    }
  });
}
