/**
 * companySettings.routes.ts
 *
 * Company Settings routes extracted from server/routes.ts.
 *
 * Routes:
 *   GET   /api/company-settings
 *   POST  /api/company-settings
 *   PATCH /api/company-settings/:id
 *
 * Placement: server/routes/companySettings.routes.ts
 * Registered by: server/routes.ts via registerCompanySettingsRoutes
 */

import type { Express } from "express";
import { z } from "zod";
import sharp from "sharp";
import { fromZodError } from "zod-validation-error";
import { storage } from "../storage";
import { getRequestOrganizationId } from "../tenantContext";
import { assets, companySettings } from "@shared/schema";
import { and, eq, sql } from "drizzle-orm";
import {
  INVOICE_LOGO_MAX_BYTES,
  INVOICE_LOGO_TOO_LARGE_MESSAGE,
  INVOICE_LOGO_UNSUPPORTED_TYPE_MESSAGE,
  companyInfoInvoiceBrandingSchema,
  isInvoiceLogoAcceptedMimeType,
  normalizeCompanySettingsDto,
  toCompanySettingsDbPayload,
} from "@shared/companyInfoInvoiceBranding";
import { storageApplicationService } from "../services/storage/StorageApplicationService";
import { enrichAssetWithUrls } from "../services/assets/enrichAssetWithUrls";

function getUserId(user: any): string | null {
  return user?.claims?.sub || user?.id || null;
}

const logoUploadSchema = z.object({
  fileName: z.string().min(1).max(255),
  mimeType: z.string().refine(isInvoiceLogoAcceptedMimeType, INVOICE_LOGO_UNSUPPORTED_TYPE_MESSAGE),
  dataBase64: z.string().min(1, "Logo file is empty"),
});

async function decodeLogoUpload(body: unknown): Promise<{ fileName: string; mimeType: string; buffer: Buffer }> {
  const parsed = logoUploadSchema.parse(body);
  const buffer = Buffer.from(parsed.dataBase64, "base64");
  if (!buffer.length) {
    throw new Error("Logo file is empty");
  }
  if (buffer.length > INVOICE_LOGO_MAX_BYTES) {
    const error = new Error(INVOICE_LOGO_TOO_LARGE_MESSAGE) as Error & { statusCode?: number };
    error.statusCode = 413;
    throw error;
  }
  try {
    const metadata = await sharp(buffer).metadata();
    const expectedFormat = parsed.mimeType === "image/png" ? "png" : "jpeg";
    if (metadata.format !== expectedFormat || !metadata.width || !metadata.height) {
      throw new Error("Logo file contents do not match its PNG or JPG type.");
    }
  } catch {
    throw new Error("Logo file is not a valid PNG or JPG image.");
  }
  return {
    fileName: parsed.fileName,
    mimeType: parsed.mimeType,
    buffer,
  };
}

function getZodMessage(error: z.ZodError): string {
  return error.issues[0]?.message || fromZodError(error).message;
}

async function withInvoiceLogoDisplayUrls(rawSettings: unknown, organizationId: string) {
  const normalized = normalizeCompanySettingsDto(rawSettings);
  const assetId = typeof normalized.invoiceLogoAssetId === "string" ? normalized.invoiceLogoAssetId.trim() : "";

  if (assetId) {
    try {
      const { assetRepository } = await import("../services/assets/AssetRepository");
      const assetRecord = await assetRepository.getAssetById(organizationId, assetId);
      if (assetRecord) {
        const asset = await enrichAssetWithUrls(assetRecord as any);
        const originalUrl = asset.originalUrl ?? asset.fileUrl ?? null;
        const displayUrl = asset.previewUrl ?? originalUrl;
        return {
          ...normalized,
          invoiceLogoPreviewUrl: asset.previewUrl ?? null,
          invoiceLogoOriginalUrl: originalUrl,
          invoiceLogoDisplayUrl: displayUrl,
        };
      }
    } catch {
      // A saved asset must resolve within this organization before exposing a URL.
    }
    return { ...normalized, invoiceLogoPreviewUrl: null, invoiceLogoOriginalUrl: null, invoiceLogoDisplayUrl: null };
  }

  const stableUrl = normalized.invoiceLogoUrl || null;
  const displayUrl = stableUrl && (stableUrl.startsWith("/objects/") || stableUrl.startsWith("http://") || stableUrl.startsWith("https://"))
    ? stableUrl
    : null;

  return {
    ...normalized,
    invoiceLogoPreviewUrl: displayUrl,
    invoiceLogoOriginalUrl: displayUrl,
    invoiceLogoDisplayUrl: displayUrl,
  };
}

async function updateLogoReference(tx: any, organizationId: string, assetId: string | null, logoUrl: string | null) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${organizationId}), hashtext('company-logo'))`);
  const [existing] = await tx.select({ id: companySettings.id }).from(companySettings)
    .where(eq(companySettings.organizationId, organizationId)).limit(1);
  const values = { invoiceLogoAssetId: assetId, invoiceLogoUrl: logoUrl, logoUrl };
  if (existing) {
    const [updated] = await tx.update(companySettings).set(values)
      .where(and(eq(companySettings.id, existing.id), eq(companySettings.organizationId, organizationId))).returning();
    return updated;
  }
  const [created] = await tx.insert(companySettings).values({ organizationId, companyName: "Company", ...values }).returning();
  return created;
}

export function registerCompanySettingsRoutes(
  app: Express,
  middleware: {
    isAuthenticated: any;
    tenantContext: any;
    requireOrgOwnerAdmin: any;
  },
): void {
  const { isAuthenticated, tenantContext, requireOrgOwnerAdmin } = middleware;

  // Company Settings routes
  app.get("/api/company-settings", isAuthenticated, tenantContext, requireOrgOwnerAdmin, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
      const settings = await storage.getCompanySettings(organizationId);
      res.json(await withInvoiceLogoDisplayUrls(settings ?? null, organizationId));
    } catch (error) {
      console.error("Error fetching company settings:", error);
      res.status(500).json({ message: "Failed to fetch company settings" });
    }
  });

  app.post("/api/company-settings", isAuthenticated, tenantContext, requireOrgOwnerAdmin, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
      const settingsData = companyInfoInvoiceBrandingSchema.parse(req.body);
      const { logoUrl: _legacyLogo, invoiceLogoUrl: _logoUrl, invoiceLogoAssetId: _logoAsset, ...settingsPayload } = toCompanySettingsDbPayload(settingsData);
      const existing = await storage.getCompanySettings(organizationId);
      const settings = existing
        ? await storage.updateCompanySettings(organizationId, existing.id, settingsPayload)
        : await storage.createCompanySettings(organizationId, settingsPayload);
      res.json(await withInvoiceLogoDisplayUrls(settings, organizationId));
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: getZodMessage(error) });
      }
      console.error("Error creating company settings:", error);
      res.status(500).json({ message: "Failed to create company settings" });
    }
  });

  app.patch("/api/company-settings/:id", isAuthenticated, tenantContext, requireOrgOwnerAdmin, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
      const settingsData = companyInfoInvoiceBrandingSchema.partial().parse(req.body);
      const existing = await storage.getCompanySettings(organizationId);
      const merged = companyInfoInvoiceBrandingSchema.parse({
        ...normalizeCompanySettingsDto(existing ?? null),
        ...settingsData,
      });
      const { logoUrl: _legacyLogo, invoiceLogoUrl: _logoUrl, invoiceLogoAssetId: _logoAsset, ...updateData } = toCompanySettingsDbPayload({
        ...merged,
        upsShippingHandlingFeeCents: settingsData.upsShippingHandlingFeeCents,
      });
      const settings = existing
        ? await storage.updateCompanySettings(organizationId, req.params.id, updateData)
        : await storage.createCompanySettings(organizationId, updateData);
      res.json(await withInvoiceLogoDisplayUrls(settings, organizationId));
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: getZodMessage(error) });
      }
      console.error("Error updating company settings:", error);
      res.status(500).json({ message: "Failed to update company settings" });
    }
  });

  app.post("/api/company-settings/invoice-logo", isAuthenticated, tenantContext, requireOrgOwnerAdmin, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });

      const upload = await decodeLogoUpload(req.body);
      let persistedSettings: unknown = null;
      const finalized = await storageApplicationService.finalizeUpload({
        organizationId,
        createdByUserId: getUserId(req.user),
        resource: {
          organizationId,
          resourceType: "organization",
          resourceId: organizationId,
        },
        source: {
          kind: "buffer",
          buffer: upload.buffer,
          originalFilename: upload.fileName,
          mimeType: upload.mimeType,
        },
        persistLink: async (tx, stored) => {
          const [created] = await tx.insert(assets).values({
            organizationId,
            fileRecordId: stored.fileRecord.id,
            fileKey: stored.storedObject.objectKey ?? stored.storedObject.localPathRef ?? null,
            fileName: stored.storedObject.originalFilename,
            mimeType: stored.storedObject.mimeType,
            sizeBytes: stored.storedObject.sizeBytes,
            sha256: stored.storedObject.checksum,
            status: "uploaded",
            previewStatus: "pending",
          }).returning();

          if (!created) throw new Error("Failed to create invoice logo asset");
          const logoUrl = stored.storedObject.objectKey
            ? `/objects/${stored.storedObject.objectKey}`
            : stored.storedObject.localPathRef;
          if (!logoUrl) {
            throw new Error("Failed to save company logo reference");
          }
          persistedSettings = await updateLogoReference(tx, organizationId, created.id, logoUrl);
          if (!persistedSettings) throw new Error("Failed to save company logo reference");
          return created;
        },
      });

      // URL enrichment is display-only. The asset and settings reference have
      // already committed, so a missing derivative must not report a failed save.
      const asset = await enrichAssetWithUrls(finalized.linkedRecord as any)
        .catch(() => finalized.linkedRecord as any);
      const savedLogoUrl = asset.originalUrl ?? asset.fileUrl ?? asset.objectPath ?? null;

      res.json({
        success: true,
        assetId: asset.id,
        invoiceLogoAssetId: asset.id,
        invoiceLogoUrl: savedLogoUrl,
        originalUrl: asset.originalUrl ?? null,
        fileUrl: asset.fileUrl ?? null,
        objectPath: asset.objectPath ?? null,
        previewUrl: asset.previewUrl ?? asset.originalUrl ?? asset.fileUrl ?? null,
        fileName: asset.fileName,
        mimeType: asset.mimeType,
        settings: await withInvoiceLogoDisplayUrls(persistedSettings ?? await storage.getCompanySettings(organizationId), organizationId),
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ success: false, message: getZodMessage(error) });
      }
      const message = error instanceof Error ? error.message : "Failed to upload invoice logo";
      const status = typeof (error as any)?.statusCode === "number" ? (error as any).statusCode : 400;
      if (status >= 500) {
        console.error("Error uploading invoice logo:", error);
      }
      res.status(status).json({ success: false, message });
    }
  });

  app.delete("/api/company-settings/invoice-logo", isAuthenticated, tenantContext, requireOrgOwnerAdmin, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
      const { db } = await import("../db");
      const settings = await db.transaction(tx => updateLogoReference(tx, organizationId, null, null));
      res.json(await withInvoiceLogoDisplayUrls(settings, organizationId));
    } catch (error) {
      console.error("Error removing company logo:", error);
      res.status(500).json({ message: "Could not remove company logo" });
    }
  });
}
