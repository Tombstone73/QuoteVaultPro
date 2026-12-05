/**
 * Attachment Routes Module
 * 
 * Handles all file attachment operations across quotes, line items, and orders:
 * - Object storage proxy endpoints (/objects/*)
 * - Quote-level attachments
 * - Quote line-item attachments (artwork)
 * - Order attachments
 * - Chunked uploads for large files
 * - Thumbnail generation
 * 
 * Extracted from monolithic routes.ts for better maintainability.
 */

import type { Express, RequestHandler } from "express";
import { customerUploadReviewSchema, customerUploadPromotionSchema, reviewQuoteUpload, promoteQuoteUpload, listQuoteAttachments, quoteDocuments } from '../operations/quoteUploads';
import { StaffOperationError, staffActorFromRequest, staffOperationsFor } from '../operations';
import { assetTicket, assetTransfer, decodeSelection, selectedOriginals, transferDigest, validTransferDigest, type ArchiveManifest, type AssetManifest } from '../operations/staffFileTransfers';
import { legacyOriginalLocation } from '../services/storage/legacyOriginalLocation';
import { sendScopedFileArchive } from '../services/storage/scopedFileArchive';
import { quoteFileLinks, quoteArtworkScope, quoteArtworkArchive, scopedArtwork, quoteVisibility, applyQuoteVisibility, removeQuoteArtwork, allocateArtwork, allocateQuoteArtwork, attachQuoteArtwork, linkCanonicalQuoteArtwork } from '../operations/quoteArtwork';
import { withOperationalEventScope } from "../services/operationalDependencyEvents";
import path from "path";
import { Readable } from "stream";
import { isEpsArtwork } from '@shared/artworkPreview';
import { promises as fsPromises } from "fs";
import { db } from "../db";
import {
  quotes,
  quoteAttachments,
  quoteLineItems,
  orderAttachments,
  orders,
  orderLineItems,
  assets,
  assetLinks,
} from "@shared/schema";
import { eq, desc, and, isNull, isNotNull, inArray, sql } from "drizzle-orm";
import { storage } from "../storage";
import {
  getRequestOrganizationId,
  portalContext,
  tenantContext
} from "../tenantContext";
import { isPortalCustomerIdentity } from "../services/customerPortalAccessService";
import { canPortalAccessStorefrontImage } from "../services/portalStorefront.service";
import {
  getEffectiveWorkflowState,
  isQuoteLocked,
  type QuoteStatusDB,
  type QuoteWorkflowState,
} from "@shared/quoteWorkflow";
import { SupabaseStorageService, isSupabaseConfigured } from "../supabaseStorage";
import { getSignedUrlFromCache, setSignedUrlInCache, getSignedUrlMeta, patchSignedUrlMeta } from "../lib/signedUrlCache";
import {
  createRequestLogOnce,
  enrichAttachmentWithUrls,
  normalizeObjectKeyForDb,
  resolveOriginalFileAccess,
  scheduleSupabaseObjectSelfCheck,
  tryExtractSupabaseObjectKeyFromUrl
} from "../lib/supabaseObjectHelpers";
import type { FileRole, FileSide } from "../lib/supabaseObjectHelpers";
import { ObjectStorageService, ObjectNotFoundError } from "../objectStorage";
import { ObjectPermission } from "../objectAcl";
import { legacyObjectSelection, objectPolicy, publishObjectPolicy } from '../operations/objectPermissions';
import { resolveLocalStoragePath } from "../services/localStoragePath";
import { storageApplicationService } from "../services/storage/StorageApplicationService";
import { canonicalFileReadResolver } from "../services/storage/CanonicalFileReadResolver";
import { canonicalDerivativeReadResolver } from '../services/storage/CanonicalDerivativeReadResolver';
import { pipeline } from 'node:stream/promises';
import { deleteStoredObjectKeysIfUnreferenced } from "../services/storage/storageReferenceGuard";
import { CustomerUploadReviewError, promoteCustomerUpload, reviewCustomerUpload } from "../services/customerUploadReview.service";
import { storageRegistry } from "../services/storage/StorageRegistry";
import { storageProviderConfigRepository } from "../storage/storageProviderConfig.repo";
import { fileDerivativeRepository } from "../storage/fileDerivative.repo";
import { fileRecordRepository } from "../storage/fileRecord.repo";
import { canReadProductImageKey, extractNormalizedOrgIdFromKey, getTenantObjectKeyCandidates, normalizeTenantObjectKey } from "../utils/orgKeys";
import type { DownloadIntent } from "@shared/schema";

let hasLoggedPdfObjectsResponse = false;

const objectReadContext: RequestHandler = (req, res, next) =>
  isPortalCustomerIdentity(req.user) ? portalContext(req, res, next) : tenantContext(req, res, next);

function isThumbDiagnosticsPath(keyOrPath: string | null | undefined): boolean {
  const raw = (keyOrPath ?? "").trim().toLowerCase();
  if (!raw) return false;
  const normalized = raw.startsWith("/") ? raw.slice(1) : raw;
  return (
    normalized.startsWith("thumbs/") ||
    normalized.startsWith("thumbnails/") ||
    normalized.startsWith("objects/thumbs/") ||
    normalized.startsWith("objects/thumbnails/")
  );
}

function logThumb4xx(req: any, status: number, reason: "not_found" | "unauthorized" | "error", keyOrPath: string): void {
  if (!isThumbDiagnosticsPath(keyOrPath)) return;
  const host = typeof req.get === "function" ? req.get("host") : req.headers?.host;
  const cleanPath = keyOrPath.replace(/\?.*$/, "").replace(/^\/+/, "");
  console.warn(`[objects:thumb4xx] method=${req.method} path=/${cleanPath} status=${status} host=${host || "unknown"} reason=${reason}`);
}

function isNotFoundError(err: any): boolean {
  if (!err) return false;
  const code = (err as any)?.code;
  if (code === "ENOENT") return true;

  const status = (err as any)?.status;
  if (status === 404) return true;

  const msg = String((err as any)?.message ?? "").toLowerCase();
  // Supabase + our own upstream wrapper errors.
  if (msg.includes("object not found")) return true;
  if (msg.includes("upstream fetch failed") && msg.includes("404")) return true;
  return false;
}

function parseOrigins(val?: string) {
  return (val ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function toOrigin(u: string | null | undefined): string | null {
  const raw = (u ?? "").toString().trim();
  if (!raw) return null;
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

function uniq(list: (string | null | undefined)[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const s = (item ?? "").toString().trim();
    if (!s) continue;
    if (seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

function getFrameAncestors(req: any): string[] {
  // Prod: use env allowlist (APP_ORIGINS, APP_ORIGIN, PUBLIC_APP_URL)
  const envOrigins = uniq([
    ...parseOrigins(process.env.APP_ORIGINS).map(toOrigin),
    toOrigin(process.env.APP_ORIGIN),
    toOrigin(process.env.PUBLIC_APP_URL),
  ]);
  if (envOrigins.length > 0) {
    return uniq(["'self'", ...envOrigins]);
  }

  // Dev: derive the UI origin from request headers (no hardcoded ports).
  // Prefer Referer (includes path) and fall back to Origin.
  const referer = typeof req.get === "function" ? req.get("referer") : undefined;
  const origin = typeof req.get === "function" ? req.get("origin") : undefined;
  const inferred = toOrigin(referer) ?? toOrigin(origin);
  return inferred ? uniq(["'self'", inferred]) : ["'self'"];
}

async function resolveAttachmentDownloadTarget(
  attachment: {
    id: string;
    fileName: string;
    fileRecordId?: string | null;
    originalFilename?: string | null;
  },
  intent: DownloadIntent
): Promise<{ displayFilename: string; objectPath: string | null; availabilityStatus: string }> {
  void intent;
  const resolved = await resolveOriginalFileAccess(attachment);
  return {
    displayFilename: resolved.displayFilename,
    objectPath: resolved.objectPath,
    availabilityStatus: resolved.availabilityStatus,
  };
}

// Type alias for authentication
type AuthenticatedRequest = Express.Request & { user: any };

/**
 * Helper to extract user ID from authenticated user (handles both Replit and local auth formats)
 */
function getUserId(user: any): string | null {
  if (!user) return null;
  return user.id || user.claims?.sub || null;
}

function assertInternalStaffUser(req: any, res: any): boolean {
  if (req.user?.role === "customer" || !req.orgRole) {
    res.status(403).json({ error: "Access denied" });
    return false;
  }
  return true;
}

// ────────────────────────────────────────────────────────────────────────────
// Quote Workflow Enforcement Helpers
// ────────────────────────────────────────────────────────────────────────────

const APPROVED_LOCK_MESSAGE =
  "Cannot modify approved quote. Unapprove or create revision to make changes.";
const CONVERTED_LOCK_MESSAGE =
  "Cannot modify quote after order conversion. Create quote revision for changes.";

/**
 * Get effective workflow state for a quote
 */
function getQuoteWorkflowState(quote: any): QuoteWorkflowState {
  const dbStatus = quote.status as QuoteStatusDB;
  const validUntil = quote.validUntil;
  const hasOrder = !!quote.convertedToOrderId;
  return getEffectiveWorkflowState(dbStatus, validUntil, hasOrder);
}

/**
 * Assert quote is editable, return false and send error response if locked
 */
function assertQuoteEditable(res: any, quote: any): boolean {
  const state = getQuoteWorkflowState(quote);
  if (isQuoteLocked(state)) {
    const message = state === "approved" ? APPROVED_LOCK_MESSAGE : CONVERTED_LOCK_MESSAGE;
    res.status(409).json({ error: message });
    return false;
  }
  return true;
}

// ────────────────────────────────────────────────────────────────────────────
// Attachment Enrichment Helpers
// ────────────────────────────────────────────────────────────────────────────



// ────────────────────────────────────────────────────────────────────────────
// Type definitions for file roles and sides
// ────────────────────────────────────────────────────────────────────────────



// ────────────────────────────────────────────────────────────────────────────
// Route Registration Function
// ────────────────────────────────────────────────────────────────────────────

export async function registerAttachmentRoutes(
  app: Express,
  middleware: {
    isAuthenticated: any;
    tenantContext: any;
    isAdmin: any;
    platformIsAdmin: any;
  }
) {
  const { isAuthenticated, isAdmin, platformIsAdmin, tenantContext: tenantContextMiddleware } = middleware;
  staffOperationsFor(app).register(reviewQuoteUpload);
  staffOperationsFor(app).register(promoteQuoteUpload);
  staffOperationsFor(app).register(quoteDocuments);
  staffOperationsFor(app).register(attachQuoteArtwork);
  staffOperationsFor(app).register(allocateArtwork);
  staffOperationsFor(app).register(quoteVisibility);
  staffOperationsFor(app).register(quoteArtworkArchive);
  staffOperationsFor(app).register(quoteFileLinks);
  staffOperationsFor(app).register(selectedOriginals);
  staffOperationsFor(app).register(assetTransfer);
  staffOperationsFor(app).register(objectPolicy);
  staffOperationsFor(app).register(publishObjectPolicy);

  app.patch("/api/quotes/:quoteId/line-items/:lineItemId/attachments/:attachmentId/artwork-allocation", isAuthenticated, tenantContextMiddleware, async (req: any, res) => {
    const organizationId = getRequestOrganizationId(req);
    const quantity = req.body?.productionQuantity == null || req.body?.productionQuantity === "" ? null : Number(req.body.productionQuantity);
    const role = req.body?.role === "reference" ? "reference" : req.body?.role === "artwork" ? "artwork" : null;
    const groupId = typeof req.body?.productionGroupId === "string" && req.body.productionGroupId.trim() ? req.body.productionGroupId.trim() : null;
    if (!organizationId || !role || (role === "artwork" && quantity !== null && (!Number.isInteger(quantity) || quantity <= 0)) || (role === "reference" && (quantity !== null || groupId !== null))) {
      return res.status(400).json({ error: "Invalid artwork allocation" });
    }
    try {
      const actor = staffActorFromRequest(req);
      const parsed = allocateArtwork.input.safeParse({ ...req.params, role, productionQuantity: quantity, productionGroupId: groupId });
      if (!parsed.success) return res.status(400).json({ error: 'Invalid artwork allocation' });
      const updated = await db.transaction(tx => allocateQuoteArtwork(tx, actor, parsed.data));
      return res.json({ success: true, data: updated });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
      return res.status(500).json({ error: 'Failed to update artwork allocation' });
    }
  });

  const tryResolveProviderHandle = async (args: {
    organizationId: string;
    providerConfigId: string | null;
    key: string;
  }): Promise<{ kind: "signed_url" | "local_path"; value: string } | null> => {
    if (!args.providerConfigId) {
      return null;
    }

    const providerConfig = await storageProviderConfigRepository.getByIdForOrganization(args.organizationId, args.providerConfigId);
    if (!providerConfig) {
      return null;
    }

    const adapter = storageRegistry.getAdapter(providerConfig.providerType);
    return adapter.getDownloadHandle({
      providerConfig,
      objectKey: providerConfig.providerType === "local_filesystem" ? null : args.key,
      localPathRef: providerConfig.providerType === "local_filesystem" ? args.key : null,
    });
  };

  const removeFile = removeQuoteArtwork(false, async (args, attachment, pageDerivativeRows) => {
    try {
      const resolvedOriginal = attachment.fileRecordId
        ? await canonicalFileReadResolver.resolveOriginal(String(attachment.fileRecordId))
        : null;
      const storageKey = String(resolvedOriginal?.objectKey ?? resolvedOriginal?.localPathRef ?? attachment.fileUrl ?? "");
      const storageProvider = resolvedOriginal?.providerType === "local_filesystem"
        ? "local"
        : resolvedOriginal?.providerType === "s3"
          ? "s3"
          : resolvedOriginal?.objectKey
            ? "supabase"
            : ((attachment.storageProvider as "local" | "s3" | "gcs" | "supabase" | null | undefined) ?? null);

      if (!storageKey) {
        return true;
      }

      const [{ quoteRefs = 0 } = {}] = attachment.fileRecordId
        ? await db
            .select({ quoteRefs: sql<number>`count(*)` })
            .from(quoteAttachments)
            .where(
              and(
                eq(quoteAttachments.organizationId, args.organizationId),
                eq(quoteAttachments.fileRecordId, String(attachment.fileRecordId))
              )
            )
        : !storageProvider
          ? [{ quoteRefs: 0 }]
          : await db
              .select({ quoteRefs: sql<number>`count(*)` })
              .from(quoteAttachments)
              .where(
                and(
                  eq(quoteAttachments.organizationId, args.organizationId),
                  eq(quoteAttachments.fileUrl, storageKey),
                  eq(quoteAttachments.storageProvider, storageProvider)
                )
              );

      const [{ orderRefs = 0 } = {}] = attachment.fileRecordId
        ? await db
            .select({ orderRefs: sql<number>`count(*)` })
            .from(orderAttachments)
            .where(eq(orderAttachments.fileRecordId, String(attachment.fileRecordId)))
        : !storageProvider
          ? [{ orderRefs: 0 }]
          : await db
              .select({ orderRefs: sql<number>`count(*)` })
              .from(orderAttachments)
              .where(
                and(
                  eq(orderAttachments.fileUrl, storageKey),
                  eq(orderAttachments.storageProvider, storageProvider)
                )
              );

      console.log('[QuoteAttachments:DELETE] final cleanup gate', {
        quoteId: args.quoteId,
        attachmentId: attachment.id,
        fileRecordId: attachment.fileRecordId ?? null,
        storageKey,
        storageProvider,
        quoteRefs: Number(quoteRefs),
        orderRefs: Number(orderRefs),
      });

      let hasRemainingAssetLinksForFile = false;
      try {
        const matchingAssets = attachment.fileRecordId
          ? await db
              .select({ id: assets.id })
              .from(assets)
              .where(and(eq(assets.organizationId, args.organizationId), eq(assets.fileRecordId, String(attachment.fileRecordId))))
          : await db
              .select({ id: assets.id })
              .from(assets)
              .where(and(eq(assets.organizationId, args.organizationId), eq(assets.fileKey, normalizeObjectKeyForDb(storageKey))));

        if (matchingAssets.length > 0) {
          const linkCounts = await Promise.all(
            matchingAssets.map(async (asset) => {
              const [{ cnt = 0 } = {}] = await db
                .select({ cnt: sql<number>`count(*)` })
                .from(assetLinks)
                .where(and(eq(assetLinks.organizationId, args.organizationId), eq(assetLinks.assetId, asset.id)));
              return Number(cnt);
            })
          );

          hasRemainingAssetLinksForFile = linkCounts.some((count) => count > 0);
        }
      } catch (assetRefError) {
        console.error("[QuoteAttachments:DELETE] Asset reference check failed (non-blocking):", assetRefError);
        return;
      }

      if (Number(quoteRefs) + Number(orderRefs) === 0 && !hasRemainingAssetLinksForFile && storageProvider) {
        const derivativeRows = attachment.fileRecordId
          ? await fileDerivativeRepository.listByFileRecordId(String(attachment.fileRecordId))
          : [];
        const derivativeKeys = attachment.fileRecordId
          ? derivativeRows.map((row) => row.objectKey ?? null)
          : [(attachment as any).thumbKey ?? null, (attachment as any).previewKey ?? null];

        const derivativeDeletion = await deleteStoredObjectKeysIfUnreferenced({
          organizationId: args.organizationId,
          fileRecordId: attachment.fileRecordId ? String(attachment.fileRecordId) : null,
          legacyStorageProvider: storageProvider,
          keys: [storageKey, ...derivativeKeys],
          logContext: {
            route: "quote-attachment-delete",
            quoteId: args.quoteId,
            attachmentId: attachment.id,
          },
        });

        console.log('[QuoteAttachments:DELETE] top-level derivative cleanup result', {
          quoteId: args.quoteId,
          attachmentId: attachment.id,
          keys: [storageKey, ...derivativeKeys],
          deletedKeys: derivativeDeletion.deletedKeys,
          failedKeys: derivativeDeletion.failedKeys,
        });

        for (const pageDerivativeRow of pageDerivativeRows) {
          const pageDerivativeCandidates = [
            {
              fileRecordId: pageDerivativeRow.thumbFileRecordId,
              fallbackKey: pageDerivativeRow.thumbKey,
            },
            {
              fileRecordId: pageDerivativeRow.previewFileRecordId,
              fallbackKey: pageDerivativeRow.previewKey,
            },
          ];

          for (const candidate of pageDerivativeCandidates) {
            const fileRecordId = candidate.fileRecordId ? String(candidate.fileRecordId) : null;
            const resolvedPageOriginal = fileRecordId
              ? await canonicalFileReadResolver.resolveOriginal(fileRecordId)
              : null;
            const pageStorageKey = resolvedPageOriginal?.objectKey ?? resolvedPageOriginal?.localPathRef ?? candidate.fallbackKey ?? null;
            console.log('[QuoteAttachments:DELETE] page derivative candidate', {
              quoteId: args.quoteId,
              attachmentId: attachment.id,
              fileRecordId,
              fallbackKey: candidate.fallbackKey ?? null,
              resolvedPageStorageKey: pageStorageKey,
              resolvedProviderType: resolvedPageOriginal?.providerType ?? null,
              resolvedStatus: resolvedPageOriginal?.status ?? null,
            });
            if (!pageStorageKey) {
              console.warn('[QuoteAttachments:DELETE] page derivative key missing; skipping physical delete', {
                quoteId: args.quoteId,
                attachmentId: attachment.id,
                fileRecordId,
                fallbackKey: candidate.fallbackKey ?? null,
              });
              continue;
            }

            const pageDeletion = await deleteStoredObjectKeysIfUnreferenced({
              organizationId: args.organizationId,
              fileRecordId,
              legacyStorageProvider: storageProvider,
              keys: [pageStorageKey],
              logContext: {
                route: "quote-attachment-page-derivative-delete",
                quoteId: args.quoteId,
                attachmentId: attachment.id,
              },
            });

            console.log('[QuoteAttachments:DELETE] page derivative delete result', {
              quoteId: args.quoteId,
              attachmentId: attachment.id,
              fileRecordId,
              pageStorageKey,
              deletedKeys: pageDeletion.deletedKeys,
              failedKeys: pageDeletion.failedKeys,
            });

            if (fileRecordId && !pageDeletion.skipped && pageDeletion.failedKeys.length === 0) {
              await fileRecordRepository.deleteById(fileRecordId);
            } else if (fileRecordId && (pageDeletion.skipped || pageDeletion.failedKeys.length > 0)) {
              console.warn("[QuoteAttachments:DELETE] Skipped page derivative fileRecord cleanup due to storage delete failures", {
                fileRecordId,
                failedKeys: pageDeletion.failedKeys,
                skipped: pageDeletion.skipped,
                reason: pageDeletion.reason ?? null,
              });
            }
          }
        }

        if (attachment.fileRecordId && !derivativeDeletion.skipped && derivativeDeletion.failedKeys.length === 0) {
          await fileDerivativeRepository.deleteByFileRecordId(String(attachment.fileRecordId));
        } else if (attachment.fileRecordId && (derivativeDeletion.skipped || derivativeDeletion.failedKeys.length > 0)) {
          console.warn("[QuoteAttachments:DELETE] Skipped derivative row cleanup due to storage delete failures", {
            fileRecordId: String(attachment.fileRecordId),
            failedKeys: derivativeDeletion.failedKeys,
            skipped: derivativeDeletion.skipped,
            reason: derivativeDeletion.reason ?? null,
          });
        }
      }
    } catch (cleanupError) {
      console.error("[QuoteAttachments:DELETE] Storage cleanup failed (non-blocking):", cleanupError);
    }

    return true;
  });
  staffOperationsFor(app).register(removeFile);

  const persistQuoteAttachment = async (args: {
    quoteId: string;
    organizationId: string;
    userId: string | null;
    userName: string;
    description?: string | null;
    requestedTarget?: string | null;
    thumbStatus?: typeof quoteAttachments.$inferInsert.thumbStatus;
    pageCountStatus?: typeof quoteAttachments.$inferInsert.pageCountStatus;
    source:
      | {
          kind: "buffer";
          buffer: Buffer;
          originalFilename: string;
          mimeType: string;
        }
      | {
          kind: "upload-session";
          uploadId: string;
          expectedPurpose: "quote-attachment";
          expectedParentId: string;
        }
      | {
          kind: "existing-key";
          fileUrl: string;
          originalFilename: string;
          mimeType?: string | null;
          fileSize?: number | null;
          checksum?: string | null;
          storedFilename?: string | null;
          extension?: string | null;
        };
  }) => {
    const finalized = await storageApplicationService.finalizeUpload({
      organizationId: args.organizationId,
      createdByUserId: args.userId,
      requestedTarget: args.requestedTarget,
      resource: {
        organizationId: args.organizationId,
        resourceType: "quote",
        resourceId: args.quoteId,
      },
      source: args.source,
      persistLink: (tx, stored) => linkCanonicalQuoteArtwork(tx, args, stored.fileRecord.id, stored.storedObject),
    });

    void import("../workers/thumbnailWorker")
      .then(({ triggerThumbnailGenerationForAttachment }) => {
        triggerThumbnailGenerationForAttachment({
          attachmentType: "quote",
          attachmentId: String(finalized.linkedRecord.id),
          reason: "quote-attachment-upload",
        });
      })
      .catch((error) => {
        console.error("[QuoteAttachments:POST] Failed to trigger thumbnail generation:", error);
      });

    return finalized.linkedRecord;
  };

  app.get("/objects/health", (req: any, res) => {
    return res.json({
      ok: true,
      host: req.get("host") ?? null,
      time: new Date().toISOString(),
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // OBJECT STORAGE PROXY ROUTES
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Redeem an authenticated asset selection. The client never chooses a storage key.
   */
  app.get("/api/objects/download", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });

      const actor = staffActorFromRequest(req);
      if ('key' in req.query) {
        const location = await legacyOriginalLocation(actor.organizationId, req.query);
        if (!location) return res.sendStatus(404);
        res.setHeader('Cache-Control', 'private, no-store');
        return res.redirect(302, location);
      }
      const { assetId, variant, handle: ticket } = req.query;
      const expires = Number(req.query.expires);
      if (Object.keys(req.query).some(k => !['assetId','variant','handle','expires'].includes(k)) || !Number.isSafeInteger(expires) || expires <= Date.now() || typeof ticket !== 'string' || !['download','thumb'].includes(variant)) return res.status(400).json({ error: 'Invalid download handle' });
      const { asset } = await staffOperationsFor(app).read(assetTransfer.id, actor, {assetId, variant}) as AssetManifest;
      if (!validTransferDigest(ticket, assetTicket(actor, asset, variant, expires))) return res.status(404).json({ error: 'Download unavailable' });
      const source = variant === 'thumb' ? await canonicalDerivativeReadResolver.resolveDerivative(asset.fileRecordId!, 'thumbnail') : await canonicalFileReadResolver.resolveOriginal(asset.fileRecordId!);
      const key = ('localPathRef' in source ? source.localPathRef : null) ?? source.objectKey;
      if (source.status !== 'available' || !source.providerConfigId || !key) return res.sendStatus(404);
      const resolvedName = (asset.fileName || 'download')
        .replace(/[\r\n\t\0]/g, " ")
        .replace(/"/g, "'")
        .slice(0, 240);

      const handle = await tryResolveProviderHandle({ organizationId, providerConfigId: source.providerConfigId, key });
      if (!handle) return res.sendStatus(404);
      res.setHeader('Cache-Control','private, no-store');
      if (variant === 'download') res.attachment(resolvedName);
      res.type(variant === 'thumb' ? (source.mimeType && /^image\/(png|webp|jpeg|gif)$/i.test(source.mimeType) ? source.mimeType : 'application/octet-stream') : 'application/octet-stream');
      res.setHeader('X-Content-Type-Options','nosniff');
      if (handle.kind === 'local_path') return res.sendFile(path.resolve(handle.value), {dotfiles:'deny'});
      const upstream = await fetch(handle.value, {redirect:'error'});
      if (!upstream.ok || !upstream.body) return res.sendStatus(503);
      await pipeline(Readable.fromWeb(upstream.body as any), res);
    } catch (error: any) {
      if (error instanceof ObjectNotFoundError) {
        return res.status(404).json({ error: "Object not found" });
      }
      console.error("[objects:download] Error:", error);
      if (res.headersSent) return res.destroy();
      return res.status(error instanceof StaffOperationError ? error.status : 500).json({ error: 'Download unavailable' });
    }
  });

  /**
   * GET /objects/:objectPath
   * Proxy endpoint for serving files from Supabase/local/GCS storage
   * Handles automatic fallback: Supabase → local → GCS
   */
  app.get("/objects/:objectPath(*)", isAuthenticated, objectReadContext, async (req: any, res) => {
    const userId = getUserId(req.user);
    const isDev = process.env.NODE_ENV === "development";

    let hasLoggedExpectedNotFound = false;
    const logExpectedNotFoundOnce = (provider: string, key: string, detail?: string) => {
      if (!isDev) return;
      if (hasLoggedExpectedNotFound) return;
      hasLoggedExpectedNotFound = true;
      const suffix = detail ? ` (${detail})` : "";
      console.log(`[objects] not-found provider=${provider} key="${key}"${suffix}`);
    };

    const organizationId = getRequestOrganizationId(req);

    // Extract and decode object path properly
    const rawObjectPath = req.params.objectPath || req.params[0] || "";
    const objectPath = decodeURIComponent(rawObjectPath);

    // Canonicalize obvious key mistakes early (but keep original for logging).
    const requestedKeyRaw = normalizeObjectKeyForDb(objectPath);
    const requestedKey = normalizeTenantObjectKey(requestedKeyRaw);
    const candidateKeys = getTenantObjectKeyCandidates(requestedKeyRaw);

    if (isDev) {
      const compatKey = normalizeTenantObjectKey(requestedKeyRaw);
      console.log(
        `[objects] request="${objectPath}" key="${requestedKeyRaw}"` +
          (requestedKeyRaw !== compatKey ? ` compat="${compatKey}"` : "")
      );
    }

    if (!requestedKeyRaw) {
      logThumb4xx(req, 400, "error", objectPath);
      return res.status(400).json({ error: "Invalid object path" });
    }

    if (isPortalCustomerIdentity(req.user)) {
      try {
        const allowed = await canPortalAccessStorefrontImage(req, `/objects/${requestedKeyRaw}`);
        if (!allowed) return res.status(403).json({ error: "Access denied" });
      } catch {
        return res.status(503).json({ error: "Image temporarily unavailable" });
      }
    }

    // Tenant safety (compatible with legacy keys):
    // - If the key contains an org segment anywhere, enforce it matches organizationId.
    // - New product images also carry an explicit tenant segment, including UUID org IDs.
    // - Other legacy keys without a tenant segment keep their existing behavior.
    const orgInKey = extractNormalizedOrgIdFromKey(requestedKeyRaw);
    if (!canReadProductImageKey(requestedKeyRaw, organizationId)) {
      logThumb4xx(req, 403, "unauthorized", requestedKeyRaw);
      return res.status(403).json({ error: "Access denied" });
    }
    if (orgInKey && orgInKey !== organizationId) {
      logThumb4xx(req, 403, "unauthorized", requestedKeyRaw);
      return res.status(403).json({ error: "Access denied" });
    }

    const wantsDownload =
      req.query.download === "1" ||
      req.query.download === "true" ||
      req.query.disposition === "attachment";

    const rawFilename = (req.query.filename ?? "").toString();

    const bucketParamRaw = (req.query.bucket ?? "").toString().trim();
    const bucketParam = /^[a-z0-9._-]+$/i.test(bucketParamRaw) ? bucketParamRaw : "";
    const providerConfigId = typeof req.query.providerConfigId === "string" ? req.query.providerConfigId : null;

    // Optional DB lookup: map object key -> original uploaded filename/mimeType (scoped to org).
    // This allows /objects/uploads/<uuid> to still download as the original filename.
    let assetMeta: { fileName: string | null; mimeType: string | null } | null = null;
    if (!rawFilename) {
      try {
        const [row] = await db
          .select({ fileName: assets.fileName, mimeType: assets.mimeType })
          .from(assets)
          .where(and(eq(assets.organizationId, organizationId), inArray(assets.fileKey, candidateKeys)))
          .limit(1);
        if (row) assetMeta = { fileName: row.fileName ?? null, mimeType: row.mimeType ?? null };
      } catch (error) {
        if (isDev) {
          console.warn("[objects] asset meta lookup failed (fail-soft):", (error as any)?.message || error);
        }
      }
    }

    // Per requirements: safeName = filename ?? assets.file_name ?? path.basename(objectPath)
    // objectPath should reflect what the client requested, not any normalized variant.
    let safeName = (rawFilename || assetMeta?.fileName || path.basename(objectPath) || "download")
      .replace(/[\r\n\t\0]/g, " ")
      .replace(/"/g, "'")
      .slice(0, 240);

    try {
      // Try Supabase then local filesystem for each candidate key.
      for (const keyToTry of candidateKeys) {
        if (providerConfigId) {
          try {
            const handle = await tryResolveProviderHandle({
              organizationId,
              providerConfigId,
              key: keyToTry,
            });

            if (handle) {
              const ext = path.extname(keyToTry).toLowerCase();
              const contentTypes: { [key: string]: string } = {
                ".jpg": "image/jpeg",
                ".jpeg": "image/jpeg",
                ".png": "image/png",
                ".gif": "image/gif",
                ".webp": "image/webp",
                ".pdf": "application/pdf",
              };
              const dbMimeLower = (assetMeta?.mimeType ?? "").toLowerCase();
              const safeLower = safeName.toLowerCase();
              const isPdf = ext === ".pdf" || safeLower.endsWith(".pdf") || dbMimeLower.includes("pdf");
              const isImage =
                [".jpg", ".jpeg", ".png", ".gif", ".webp"].includes(ext) ||
                safeLower.endsWith(".jpg") ||
                safeLower.endsWith(".jpeg") ||
                safeLower.endsWith(".png") ||
                safeLower.endsWith(".gif") ||
                safeLower.endsWith(".webp") ||
                dbMimeLower.startsWith("image/");

              if (handle.kind === "local_path") {
                await fsPromises.access(handle.value, fsPromises.constants.R_OK);
                const contentType = isPdf
                  ? (!wantsDownload ? contentTypes[".pdf"] : (assetMeta?.mimeType || contentTypes[".pdf"]))
                  : (contentTypes[ext] || assetMeta?.mimeType || "application/octet-stream");

                res.setHeader("Content-Type", contentType);
                res.setHeader(
                  "Content-Disposition",
                  `${wantsDownload ? "attachment" : "inline"}; filename="${safeName}"`
                );
                res.setHeader("Cache-Control", wantsDownload ? "private, max-age=0, must-revalidate" : "public, max-age=86400");
                res.removeHeader("X-Frame-Options");
                const ancestors = getFrameAncestors(req);
                res.setHeader("Content-Security-Policy", `frame-ancestors ${ancestors.join(" ")};`);
                return res.sendFile(path.resolve(handle.value));
              }

              const upstream = await fetch(handle.value);
              if (!upstream.ok) {
                const e: any = new Error(`Upstream fetch failed: ${upstream.status} ${upstream.statusText}`);
                e.status = upstream.status;
                throw e;
              }

              const upstreamType = upstream.headers.get("content-type") || "";
              const inferredType = contentTypes[ext] || "";
              const contentType = isPdf
                ? (!wantsDownload ? "application/pdf" : (upstreamType || assetMeta?.mimeType || "application/pdf"))
                : isImage
                  ? (upstreamType || assetMeta?.mimeType || inferredType || "image/*")
                  : (upstreamType || assetMeta?.mimeType || inferredType || "application/octet-stream");

              res.setHeader("Content-Type", contentType);
              res.setHeader(
                "Content-Disposition",
                `${wantsDownload ? "attachment" : "inline"}; filename="${safeName}"`
              );
              res.setHeader("Cache-Control", wantsDownload ? "private, max-age=0, must-revalidate" : "public, max-age=86400");
              res.removeHeader("X-Frame-Options");
              const ancestors = getFrameAncestors(req);
              res.setHeader("Content-Security-Policy", `frame-ancestors ${ancestors.join(" ")};`);

              const body: any = (upstream as any).body;
              if (body && typeof Readable.fromWeb === "function") {
                const nodeStream = Readable.fromWeb(body);
                nodeStream.on("error", (err) => {
                  console.error("[objects] upstream stream error:", err);
                  if (!res.headersSent) res.status(500).end();
                });
                return nodeStream.pipe(res);
              }

              return res.send(Buffer.from(await upstream.arrayBuffer()));
            }
          } catch (providerError: any) {
            if (isNotFoundError(providerError)) {
              logExpectedNotFoundOnce("provider", keyToTry);
            } else if (isDev) {
              console.warn(`[objects] provider error key="${keyToTry}":`, providerError?.message || providerError);
            } else {
              console.error("[objects] provider error:", providerError);
            }
          }
        }

        // 1) Supabase
        if (isSupabaseConfigured()) {
          const supabaseService = new SupabaseStorageService(bucketParam || undefined);
          const ext = path.extname(keyToTry).toLowerCase();
          const dbMimeLower = (assetMeta?.mimeType ?? "").toLowerCase();
          const safeLower = safeName.toLowerCase();
          const isPdf = ext === ".pdf" || safeLower.endsWith(".pdf") || dbMimeLower.includes("pdf");
          const isImage =
            [".jpg", ".jpeg", ".png", ".gif", ".webp"].includes(ext) ||
            safeLower.endsWith(".jpg") ||
            safeLower.endsWith(".jpeg") ||
            safeLower.endsWith(".png") ||
            safeLower.endsWith(".gif") ||
            safeLower.endsWith(".webp") ||
            dbMimeLower.startsWith("image/");
          const contentTypes: { [key: string]: string } = {
            ".jpg": "image/jpeg",
            ".jpeg": "image/jpeg",
            ".png": "image/png",
            ".gif": "image/gif",
            ".webp": "image/webp",
            ".pdf": "application/pdf",
          };

          try {
            const _bucket = supabaseService.bucketName;
            const _cached = getSignedUrlFromCache(_bucket, keyToTry);
            const signedUrl = _cached ?? await supabaseService.getSignedDownloadUrl(keyToTry, 3600);
            if (!_cached) setSignedUrlInCache(_bucket, keyToTry, signedUrl);

            if (isDev) {
              const via = keyToTry === requestedKey ? "direct" : "fallback";
              console.log(`[objects] resolved provider=supabase via=${via} key="${keyToTry}" cache=${_cached ? "hit" : "miss"}`);
            }

            // ETag: serve 304 Not Modified without an upstream fetch when the client's
            // If-None-Match matches our cached upstream ETag for this object.
            // Only applies to inline (non-download) responses which carry public Cache-Control.
            if (!wantsDownload) {
              const ifNoneMatch = ((req.headers["if-none-match"] as string) || "").trim();
              if (ifNoneMatch && ifNoneMatch !== "*") {
                const _meta = getSignedUrlMeta(_bucket, keyToTry);
                if (_meta?.etag) {
                  const clientTags = ifNoneMatch.split(",").map((t) => t.trim());
                  if (clientTags.includes(_meta.etag)) {
                    res.setHeader("ETag", _meta.etag);
                    if (_meta.lastModified) res.setHeader("Last-Modified", _meta.lastModified);
                    res.removeHeader("X-Frame-Options");
                    const _304ancestors = getFrameAncestors(req);
                    res.setHeader("Content-Security-Policy", `frame-ancestors ${_304ancestors.join(" ")};`);
                    if (isDev) console.log(`[objects] 304 key="${keyToTry}" etag=${_meta.etag}`);
                    return res.status(304).end();
                  }
                }
              }
            }

            // Always proxy bytes for Supabase so:
            // - Same-origin (iframe-friendly)
            // - We can control Content-Disposition (inline vs attachment)
            // - We can override missing/incorrect Content-Type metadata
            const upstream = await fetch(signedUrl);
            if (!upstream.ok) {
              const e: any = new Error(`Upstream fetch failed: ${upstream.status} ${upstream.statusText}`);
              e.status = upstream.status;
              throw e;
            }

            // Capture upstream validators; patch cache entry so future requests can 304 without fetching.
            const _upstreamETag = upstream.headers.get("etag") ?? undefined;
            const _upstreamLastModified = upstream.headers.get("last-modified") ?? undefined;
            if (_upstreamETag || _upstreamLastModified) {
              patchSignedUrlMeta(_bucket, keyToTry, _upstreamETag, _upstreamLastModified);
            }

            const upstreamType = upstream.headers.get("content-type") || "";
            const inferredType = contentTypes[ext] || "";
            const upstreamLower = upstreamType.toLowerCase();
            const contentType = isPdf
              ? (!wantsDownload
                  ? "application/pdf"
                  : (upstreamType || assetMeta?.mimeType || "application/pdf"))
              : isImage
                ? (upstreamType || assetMeta?.mimeType || inferredType || "image/*")
                : (upstreamType || assetMeta?.mimeType || inferredType || "application/octet-stream");

            // ALWAYS include extension when known.
            if (isPdf && safeName && !safeLower.endsWith(".pdf")) safeName = `${safeName}.pdf`;
            if (!path.extname(safeName)) {
              const ctLower = contentType.toLowerCase();
              if (ctLower.includes("application/pdf")) safeName = `${safeName}.pdf`;
              else if (ctLower.includes("image/png")) safeName = `${safeName}.png`;
              else if (ctLower.includes("image/jpeg")) safeName = `${safeName}.jpg`;
              else if (ctLower.includes("image/webp")) safeName = `${safeName}.webp`;
              else if (ctLower.includes("image/gif")) safeName = `${safeName}.gif`;
            }

            res.setHeader("Content-Type", contentType);
            res.setHeader(
              "Content-Disposition",
              `${wantsDownload ? "attachment" : "inline"}; filename="${safeName}"`
            );
            res.setHeader("Cache-Control", wantsDownload ? "private, max-age=0, must-revalidate" : "public, max-age=86400");
            if (!wantsDownload) {
              if (_upstreamETag) res.setHeader("ETag", _upstreamETag);
              if (_upstreamLastModified) res.setHeader("Last-Modified", _upstreamLastModified);
            }
            res.removeHeader("X-Frame-Options");
            const ancestors = getFrameAncestors(req);
            res.setHeader("Content-Security-Policy", `frame-ancestors ${ancestors.join(" ")};`);

            if (isDev && isPdf && !hasLoggedPdfObjectsResponse) {
              hasLoggedPdfObjectsResponse = true;
              console.log(
                `[objects] ok url="${req.originalUrl}" key="${keyToTry}" content-type="${contentType}" disposition="${wantsDownload ? "attachment" : "inline"}" filename="${safeName}"`
              );
            }

            const body: any = (upstream as any).body;
            if (body && typeof Readable.fromWeb === "function") {
              const nodeStream = Readable.fromWeb(body);
              nodeStream.on("error", (err) => {
                console.error("[objects] upstream stream error:", err);
                if (!res.headersSent) res.status(500).end();
              });
              return nodeStream.pipe(res);
            }

            const buf = Buffer.from(await upstream.arrayBuffer());
            return res.send(buf);
          } catch (supabaseError: any) {
            if (isNotFoundError(supabaseError)) {
              logExpectedNotFoundOnce("supabase", keyToTry);
              // fall through to local/GCS
            } else if (isDev) {
              console.warn(`[objects] supabase error key="${keyToTry}":`, supabaseError?.message || supabaseError);
            } else {
              console.error("[objects] supabase error:", supabaseError);
            }
          }
        }

        // 2) Local filesystem (FILE_STORAGE_ROOT)
        try {
          const localPath = resolveLocalStoragePath(keyToTry);
          await fsPromises.access(localPath, fsPromises.constants.R_OK);

          const ext = path.extname(keyToTry).toLowerCase();
          const contentTypes: { [key: string]: string } = {
            ".jpg": "image/jpeg",
            ".jpeg": "image/jpeg",
            ".png": "image/png",
            ".gif": "image/gif",
            ".webp": "image/webp",
            ".pdf": "application/pdf",
          };
          const dbMimeLower = (assetMeta?.mimeType ?? "").toLowerCase();
          const safeLower = safeName.toLowerCase();
          const isPdf = ext === ".pdf" || safeLower.endsWith(".pdf") || dbMimeLower.includes("pdf");
          const isImage =
            [".jpg", ".jpeg", ".png", ".gif", ".webp"].includes(ext) ||
            safeLower.endsWith(".jpg") ||
            safeLower.endsWith(".jpeg") ||
            safeLower.endsWith(".png") ||
            safeLower.endsWith(".gif") ||
            safeLower.endsWith(".webp") ||
            dbMimeLower.startsWith("image/");

          const contentType = isPdf
            ? (!wantsDownload ? contentTypes[".pdf"] : (assetMeta?.mimeType || contentTypes[".pdf"]))
            : (contentTypes[ext] || assetMeta?.mimeType || "application/octet-stream");

          // ALWAYS include extension when known.
          if (isPdf && safeName && !safeName.toLowerCase().endsWith(".pdf")) safeName = `${safeName}.pdf`;
          if (!path.extname(safeName)) {
            const ctLower = contentType.toLowerCase();
            if (ctLower.includes("application/pdf")) safeName = `${safeName}.pdf`;
            else if (ctLower.includes("image/png")) safeName = `${safeName}.png`;
            else if (ctLower.includes("image/jpeg")) safeName = `${safeName}.jpg`;
            else if (ctLower.includes("image/webp")) safeName = `${safeName}.webp`;
            else if (ctLower.includes("image/gif")) safeName = `${safeName}.gif`;
          }

          res.setHeader("Content-Type", contentType);
          res.setHeader(
            "Content-Disposition",
            `${wantsDownload ? "attachment" : "inline"}; filename="${safeName}"`
          );
          res.setHeader("Cache-Control", wantsDownload ? "private, max-age=0, must-revalidate" : "public, max-age=86400"); // 1 day cache
          res.removeHeader("X-Frame-Options");
          const ancestors = getFrameAncestors(req);
          res.setHeader("Content-Security-Policy", `frame-ancestors ${ancestors.join(" ")};`);

          if (isDev && isPdf && !hasLoggedPdfObjectsResponse) {
            hasLoggedPdfObjectsResponse = true;
            console.log(
              `[objects] ok url="${req.originalUrl}" key="${keyToTry}" content-type="${contentType}" disposition="${wantsDownload ? "attachment" : "inline"}" filename="${safeName}"`
            );
          }

          if (isDev) {
            const via = keyToTry === requestedKey ? "direct" : "fallback";
            console.log(`[objects] resolved provider=local via=${via} key="${keyToTry}" path="${localPath}"`);
          }

          return res.sendFile(path.resolve(localPath));
        } catch (localError: any) {
          if (isNotFoundError(localError)) {
            logExpectedNotFoundOnce("local", keyToTry, "ENOENT");
            if (process.env.DEBUG_THUMBNAILS && keyToTry.includes('thumbs/')) {
              try {
                const attemptedPath = resolveLocalStoragePath(keyToTry);
                console.log(`[objects] Thumbnail not found:`, {
                  requestedKey: keyToTry,
                  attemptedPath,
                  error: localError?.code,
                });
              } catch {
                console.log(`[objects] Thumbnail not found:`, {
                  requestedKey: keyToTry,
                  error: localError?.code,
                });
              }
            }
          } else if (isDev) {
            console.warn(`[objects] local error key="${keyToTry}":`, localError?.message || localError);
          } else {
            console.error("[objects] local error:", localError);
          }
        }
      }

      // Try GCS via Replit ObjectStorage (requires sidecar)
      // Check if GCS credentials are accessible
      const hasGCSAccess = process.env.GOOGLE_APPLICATION_CREDENTIALS || process.env.REPL_ID !== "local-dev-repl-id";

      if (!hasGCSAccess) {
        if (isDev) {
          console.log(`[objects] 404 - File not found in any storage. Object path: "${requestedKey}"`);
        }
        logThumb4xx(req, 404, "not_found", requestedKey);
        return res.status(404).json({
          error: "File not found",
          message: "File not available in Supabase or local storage, and GCS not configured",
          path: req.path,
          objectPath: requestedKey,
        });
      }

      // 3) GCS (Replit ObjectStorage) - try candidate keys as well
      const objectStorageService = new ObjectStorageService();
      for (const keyToTry of candidateKeys) {
        try {
          const objectRoutePath = `/objects/${keyToTry}`;
          const objectFile = await objectStorageService.getObjectEntityFile(objectRoutePath);

          const canAccess = await objectStorageService.canAccessObjectEntity({
            objectFile,
            userId: userId ?? undefined,
            requestedPermission: ObjectPermission.READ,
          });

          if (!canAccess) {
            if (isDev) {
              console.log(`[objects] 403 - Access denied. Object path: "${keyToTry}"`);
            }
            logThumb4xx(req, 403, "unauthorized", keyToTry);
            return res.status(403).json({ error: "Access denied", path: req.path, objectPath: keyToTry });
          }

          if (isDev) {
            const via = keyToTry === requestedKey ? "direct" : "fallback";
            console.log(`[objects] resolved provider=gcs via=${via} key="${keyToTry}"`);
          }

          // Ensure /objects embed policy is consistent across providers.
          res.removeHeader("X-Frame-Options");
          const ancestors = getFrameAncestors(req);
          res.setHeader("Content-Security-Policy", `frame-ancestors ${ancestors.join(" ")};`);
          res.setHeader(
            "Content-Disposition",
            `${wantsDownload ? "attachment" : "inline"}; filename="${safeName}"`
          );

          return objectStorageService.downloadObject(objectFile, res);
        } catch {
          // keep trying candidates
        }
      }

      throw new ObjectNotFoundError();
    } catch (error: any) {
      if (error instanceof ObjectNotFoundError) {
        // Missing objects (e.g. thumbnails) are expected sometimes; keep 404 response but avoid scary logs.
        logExpectedNotFoundOnce("any", requestedKeyRaw);
        if (isDev) {
          console.log(`[objects] 404 - Object not found. Object path: "${objectPath}", Error:`, error.message);
        }
        logThumb4xx(req, 404, "not_found", requestedKeyRaw || objectPath);
        return res.status(404).json({ error: "Object not found", path: req.path, objectPath });
      }

      console.error("[objects] Error serving object:", error);

      // Check if this is a credential/connection error (don't return 500 for config issues)
      if (error.message?.includes("ECONNREFUSED") || error.message?.includes("credential")) {
        return res.status(501).json({
          error: "Storage unavailable",
          message: isDev ? "GCS sidecar not running (local dev)" : "Storage service unavailable",
          ...(isDev && { details: error.message }),
        });
      }

      // True internal errors
      return res.status(500).json({
        error: "Internal server error",
        ...(isDev && { details: error.message || String(error) }),
      });
    }
  });

  /**
   * GET /api/assets/:id/download
   * Download an asset file by ID
   * Proxies through /objects/ endpoint
   */
  app.get("/api/assets/:id/download", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const { authenticatedUrl } = await staffOperationsFor(app).read(assetTransfer.id, staffActorFromRequest(req), { assetId: req.params.id, variant: 'download' }) as AssetManifest;
      return res.redirect(302, authenticatedUrl);
    } catch (error) {
      console.error("[/api/assets/:id/download] Error:", error);
      if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
      return res.status(500).json({ error: "Failed to download asset" });
    }
  });

  /**
   * GET /api/assets/:id/thumb
   * Get thumbnail for an asset by ID
   * Proxies through /objects/ endpoint
   */
  app.get("/api/assets/:id/thumb", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const { authenticatedUrl } = await staffOperationsFor(app).read(assetTransfer.id, staffActorFromRequest(req), { assetId: req.params.id, variant: 'thumb' }) as AssetManifest;
      return res.redirect(302, authenticatedUrl);
    } catch (error) {
      console.error("[/api/assets/:id/thumb] Error:", error);
      if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
      return res.status(500).json({ error: "Failed to fetch thumbnail" });
    }
  });

  /**
   * POST /api/objects/upload
   * Get signed upload URL for direct file upload to storage
   * Admin-only endpoint
   */
  app.post("/api/objects/upload", isAuthenticated, tenantContextMiddleware, isAdmin, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });

      const body = (req.body ?? {}) as any;
      const fileName = typeof body.fileName === "string" ? body.fileName : null;
      const fileSizeBytes =
        body.fileSizeBytes != null
          ? Number(body.fileSizeBytes)
          : body.fileSize != null
            ? Number(body.fileSize)
            : 0;
      const requestedStorageTarget =
        typeof body.requestedStorageTarget === "string"
          ? body.requestedStorageTarget
          : typeof body.storageTarget === "string"
            ? body.storageTarget
            : null;

      const initiated = await storageApplicationService.initiateUpload({
        organizationId,
        fileName,
        fileSizeBytes: Number.isFinite(fileSizeBytes) ? fileSizeBytes : 0,
        requestedTarget: requestedStorageTarget,
        uploadPurpose: body.uploadPurpose === "product-image" ? "product-image" : undefined,
      });

      res.json(initiated);
    } catch (error: any) {
      console.error("Error getting upload URL:", error);
      res.status(error?.statusCode ?? 500).json({
        message: error?.message || "Failed to get upload URL",
        code: error?.code ?? null,
        maxUploadBytes: error?.maxUploadBytes ?? null,
      });
    }
  });

  /**
   * POST /api/objects/acl
   * Set ACL policy for an object (GCS only)
   * Admin-only endpoint
   */
  app.get('/api/objects/acl/:fileRecordId', isAuthenticated, platformIsAdmin, tenantContextMiddleware, async (req: any, res) => {
    try {
      res.json(await staffOperationsFor(app).read(objectPolicy.id, staffActorFromRequest(req), req.params));
    } catch (e) {
      res.status(e instanceof StaffOperationError ? e.status : 500).json({ message: 'Object policy unavailable' });
    }
  });
  app.post("/api/objects/acl", isAuthenticated, platformIsAdmin, tenantContextMiddleware, async (req: any, res) => {
    try {
      const actor = staffActorFromRequest(req);
      const { path, selection, publicationId } = await withOperationalEventScope(() => db.transaction(async tx => {
        const target = await legacyObjectSelection(actor, req.body, tx);
        const {publicationId} = await staffOperationsFor(app).execute(publishObjectPolicy.id, actor, target.selection, tx) as {publicationId:string};
        return {...target,publicationId};
      }));
      const current = await staffOperationsFor(app).read(objectPolicy.id,actor,selection) as {visibility:string;ownerId:string|null;publication?:{id:string;state:string}};
      if (current.publication?.id !== publicationId) throw new StaffOperationError(409,'Publication target changed');
      if (current.publication.state !== 'applied' || current.visibility !== 'public' || current.ownerId !== actor.userId) {
        return res.status(current.publication.state === 'queued' ? 202 : 409).json({publicationId,state:current.publication.state,message:'Publication not confirmed'});
      }
      res.json({ path });
    } catch (e) {
      res.status(e instanceof StaffOperationError ? e.status : 500).json({ message: e instanceof StaffOperationError ? e.message : 'Failed to set object ACL' });
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // QUOTE FILE ATTACHMENTS (LEGACY ROUTES - quote-level, not line-item)
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * GET /api/quotes/:id/files
   * List all attachments for a quote (quote-level only, not line items)
   */
  app.get("/api/quotes/:id/files", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });

      const files = await listQuoteAttachments(organizationId, req.params.id, false);

      const logOnce = createRequestLogOnce();
      // Enrich each attachment with signed URLs
      const enrichedFiles = await Promise.all(files.map((f) => enrichAttachmentWithUrls(f, { logOnce })));

      res.json({ success: true, data: enrichedFiles });
    } catch (error) {
      console.error("Error fetching quote files:", error);
      if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
      res.status(500).json({ error: "Failed to fetch quote files" });
    }
  });

  /**
   * POST /api/quotes/:id/files
   * Attach file to quote (quote-level, not line-item)
   */
  app.post("/api/quotes/:id/files", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
      const userId = getUserId(req.user);

      // Validate quote belongs to org (prevents cross-tenant access)
      const [quote] = await db
        .select({ id: quotes.id, status: quotes.status })
        .from(quotes)
        .where(and(eq(quotes.id, req.params.id), eq(quotes.organizationId, organizationId)))
        .limit(1);
      if (!quote) return res.status(404).json({ error: "Quote not found" });

      if (!assertQuoteEditable(res, quote)) return;

      const { uploadId, fileName, fileUrl, fileSize, mimeType, description, fileBuffer, originalFilename, storageTarget, requestedStorageTarget } = req.body;

      const requestedTarget =
        (typeof requestedStorageTarget === 'string' ? requestedStorageTarget : null) ||
        (typeof storageTarget === 'string' ? storageTarget : null);
      const { hasPageCountStatusColumn } = await import("../db");
      const pdfColumnsExist = hasPageCountStatusColumn() === true;

      const bufferForDecision = fileBuffer ? Buffer.from(fileBuffer, 'base64') : null;

      // Detect if this is a PDF (by mimeType or filename)
      const resolvedUploadName = (originalFilename || fileName || "") as string;
      const lowerMime = (mimeType || "").toString().toLowerCase();
      const epsUpload = isEpsArtwork(resolvedUploadName, mimeType);
      const isPdfEarly = !epsUpload && (lowerMime.includes("pdf") || resolvedUploadName.toLowerCase().endsWith(".pdf"));

      const thumbStatus = isPdfEarly && pdfColumnsExist ? ("thumb_pending" as const) : ("uploaded" as const);
      const pageCountStatus = pdfColumnsExist ? (isPdfEarly ? ("detecting" as const) : ("unknown" as const)) : undefined;

      if (isPdfEarly && !pdfColumnsExist) {
        console.warn(
          `[QuoteFiles:POST] PDF detected but page_count_status column missing; PDF processing disabled for ${resolvedUploadName}`
        );
      }

      if (uploadId && typeof uploadId === "string") {
        const attachment = await persistQuoteAttachment({
          quoteId: req.params.id,
          organizationId,
          userId,
          userName: `${req.user.firstName || ""} ${req.user.lastName || ""}`.trim() || req.user.email,
          description,
          requestedTarget,
          thumbStatus,
          pageCountStatus,
          source: {
            kind: "upload-session",
            uploadId,
            expectedPurpose: "quote-attachment",
            expectedParentId: req.params.id,
          },
        });

        const enrichedAttachment = await enrichAttachmentWithUrls(attachment);
        return res.json({ success: true, data: enrichedAttachment });
      }

      // Support both legacy and new upload methods
      if (!fileName && !originalFilename) {
        return res.status(400).json({ error: "fileName or originalFilename is required" });
      }
      if (!fileBuffer && !fileUrl) {
        return res.status(400).json({ error: "fileUrl is required for legacy uploads" });
      }
      if (epsUpload && typeof fileUrl === 'string' && /^https?:\/\//i.test(fileUrl)) {
        return res.status(400).json({ error: 'EPS artwork must be uploaded through canonical storage for signature validation.' });
      }

      const attachment = fileBuffer && originalFilename
        ? await persistQuoteAttachment({
            quoteId: req.params.id,
            organizationId,
            userId,
            userName: `${req.user.firstName || ""} ${req.user.lastName || ""}`.trim() || req.user.email,
            description,
            requestedTarget,
            thumbStatus,
            pageCountStatus,
            source: {
              kind: "buffer",
              buffer: bufferForDecision || Buffer.from(fileBuffer, 'base64'),
              originalFilename,
              mimeType: (mimeType || 'application/octet-stream') as string,
            },
          })
        : fileUrl && (fileUrl.startsWith("http://") || fileUrl.startsWith("https://"))
          ? (
              await db.insert(quoteAttachments).values({
                quoteId: req.params.id,
                organizationId,
                uploadedByUserId: userId,
                uploadedByName: `${req.user.firstName || ""} ${req.user.lastName || ""}`.trim() || req.user.email,
                description: description || null,
                fileName,
                fileUrl,
                fileSize: fileSize || null,
                mimeType: mimeType || null,
                originalFilename: originalFilename || fileName || null,
                storageProvider: undefined,
                bucket: "titan-private",
                thumbStatus,
                pageCountStatus: pageCountStatus as any,
              }).returning()
            )[0]
          : await persistQuoteAttachment({
              quoteId: req.params.id,
              organizationId,
              userId,
              userName: `${req.user.firstName || ""} ${req.user.lastName || ""}`.trim() || req.user.email,
              description,
              requestedTarget,
              thumbStatus,
              pageCountStatus,
              source: {
                kind: "existing-key",
                fileUrl: normalizeObjectKeyForDb(fileUrl),
                originalFilename: (originalFilename || fileName) as string,
                mimeType: mimeType || null,
                fileSize: fileSize || null,
              },
            });

      const canonicalOriginal = attachment.fileRecordId
        ? await canonicalFileReadResolver.resolveOriginal(String(attachment.fileRecordId))
        : null;
      const canonicalStorageKey = canonicalOriginal?.objectKey ?? canonicalOriginal?.localPathRef ?? null;
      const canonicalStorageProvider = canonicalOriginal?.providerType
        ?? (canonicalOriginal?.localPathRef ? "local_filesystem" : canonicalOriginal?.objectKey ? "supabase" : null);

      // Best-effort self-check for Supabase-backed keys (non-blocking)
      if (canonicalStorageProvider === "supabase" && canonicalStorageKey) {
        res.on("finish", () => {
          scheduleSupabaseObjectSelfCheck({
            bucket: "titan-private",
            path: canonicalStorageKey,
            context: { attachmentType: "quote", quoteId: req.params.id, attachmentId: attachment.id },
          });
        });
      }

      // Fire-and-forget thumbnail generation for images (non-blocking)
      // Use isSupportedImageType helper which supports both mimeType and fileName-based detection
      const { isSupportedImageType } = await import("../services/thumbnailGenerator");
      const attachmentFileNameForThumb = attachment.originalFilename || attachment.fileName || null;
      const isSupportedImage = isSupportedImageType(attachment.mimeType, attachmentFileNameForThumb);
      const hasStorageProviderForThumb = !!canonicalStorageProvider;
      const isNotHttpUrlForThumb = !!canonicalStorageKey;

      if (
        isSupportedImage &&
        hasStorageProviderForThumb &&
        isNotHttpUrlForThumb &&
        canonicalStorageKey &&
        (canonicalStorageProvider === "local_filesystem" || canonicalStorageProvider === "supabase")
      ) {
        const { generateImageDerivatives, isThumbnailGenerationEnabled } = await import(
          "../services/thumbnailGenerator"
        );
        if (isThumbnailGenerationEnabled()) {
          void generateImageDerivatives(
            attachment.id,
            "quote",
            canonicalStorageKey,
            attachment.mimeType || null,
            canonicalStorageProvider,
            organizationId,
            attachmentFileNameForThumb
          ).catch((error) => {
            // Errors are already logged inside generateImageDerivatives
            console.error(`[QuoteFiles:POST] Thumbnail generation failed for ${attachment.id}:`, error);
          });
        } else {
          console.log(`[QuoteFiles:POST] Thumbnail generation disabled, skipping for ${attachment.id}`);
        }
      } else if (isSupportedImage && (!hasStorageProviderForThumb || !isNotHttpUrlForThumb)) {
        console.log(
          `[QuoteFiles:POST] Skipping thumbnail generation for ${attachment.id}: canonicalStorageProvider=${canonicalStorageProvider}, canonicalStorageKey=${canonicalStorageKey}`
        );
      }

      // Fire-and-forget PDF thumbnail generation for PDFs (non-blocking)
      const attachmentFileNameForPdf = (
        (attachment.originalFilename ?? attachment.fileName ?? "") as string
      ).toLowerCase();
      const isPdf = !isEpsArtwork(attachmentFileNameForPdf, attachment.mimeType) && (
        (attachment.mimeType ?? "").toLowerCase().includes("pdf") || attachmentFileNameForPdf.endsWith(".pdf"));
      const normalizedStorageProvider = canonicalStorageProvider;

      if (
        isPdf &&
        pdfColumnsExist &&
        normalizedStorageProvider &&
        isNotHttpUrlForThumb &&
        canonicalStorageKey
      ) {
        res.on("finish", () => {
          setImmediate(() => {
            void (async () => {
              try {
                const { processPdfAttachmentDerivedData } = await import("../services/pdfProcessing");
                await processPdfAttachmentDerivedData({
                  orgId: organizationId,
                  attachmentId: attachment.id,
                  storageKey: canonicalStorageKey,
                  storageProvider: normalizedStorageProvider,
                  mimeType: attachment.mimeType || null,
                  attachmentType: "quote",
                });
              } catch (error: any) {
                console.error(`[QuoteFiles:POST] PDF kickoff failed for ${attachment.id}:`, error);
              }
            })();
          });
        });
      }

      const enrichedAttachment = await enrichAttachmentWithUrls(attachment);
      res.json({ success: true, data: enrichedAttachment });
    } catch (error) {
      if ((error as any)?.code === 'INVALID_ARTWORK_CONTENT') return res.status(400).json({ error: 'Invalid EPS artwork content' });
      console.error("Error attaching file to quote:", error);
      res.status(500).json({ error: "Failed to attach file to quote" });
    }
  });

  /**
   * DELETE /api/quotes/:id/files/:fileId
   * Delete quote attachment (quote-level only)
   */
  app.delete("/api/quotes/:id/files/:fileId", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const actor = staffActorFromRequest(req);
      await withOperationalEventScope(() => db.transaction(tx => staffOperationsFor(app).execute(removeFile.id, actor, { quoteId: req.params.id, attachmentId: req.params.fileId }, tx)));
      return res.json({ success: true });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
      console.error("Error deleting quote file:", error);
      res.status(500).json({ error: "Failed to delete quote file" });
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // CHUNKED UPLOADS (for large files)
  // ══════════════════════════════════════════════════════════════════════════

  // Start background cleanup for temp chunked uploads (fail-soft)
  try {
    const { startUploadCleanupTimerOnce } = await import("../services/chunkedUploads");
    startUploadCleanupTimerOnce();
  } catch {
    // fail-soft
  }

  /**
   * POST /api/uploads/init
   * Initialize a chunked upload session
   */
  app.post("/api/uploads/init", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
      const userId = getUserId(req.user);
      if (!userId) return res.status(401).json({ error: "Unauthorized" });

      const { filename, mimeType, size, purpose, quoteId, orderId, temporary } = req.body || {};
      if ((temporary === true && (purpose !== 'order-attachment' || quoteId || orderId)) || (quoteId && orderId)) return res.status(400).json({ error: 'Invalid upload target' });
      if (!filename || typeof filename !== "string") return res.status(400).json({ error: "filename is required" });
      if (!mimeType || typeof mimeType !== "string") return res.status(400).json({ error: "mimeType is required" });
      if (size == null || Number.isNaN(Number(size))) return res.status(400).json({ error: "size is required" });
      if (purpose !== "quote-attachment" && purpose !== "order-attachment")
        return res.status(400).json({ error: "Unsupported purpose" });

      if (purpose === "quote-attachment") {
        if (!quoteId || typeof quoteId !== "string")
          return res.status(400).json({ error: "quoteId is required for quote-attachment" });

        // Validate quote belongs to org
        const [quote] = await db
          .select({ id: quotes.id, status: quotes.status })
          .from(quotes)
          .where(and(eq(quotes.id, quoteId), eq(quotes.organizationId, organizationId)))
          .limit(1);
        if (!quote) return res.status(404).json({ error: "Quote not found" });
        if (!assertQuoteEditable(res, quote)) return;
      } else if (purpose === "order-attachment") {
        const isTemporaryOrderUpload = temporary === true;
        if (!isTemporaryOrderUpload && (!orderId || typeof orderId !== "string"))
          return res.status(400).json({ error: "orderId is required for order-attachment" });

        // Validate order belongs to org
        if (!isTemporaryOrderUpload) {
          const order = await storage.getOrderById(organizationId, orderId);
          if (!order) return res.status(404).json({ error: "Order not found" });
        }
      }

      // Chunk staging is temporary, but this checks the eventual canonical
      // destination before accepting potentially large data onto Railway disk.
      const intake = await storageApplicationService.preflightCanonicalUpload({
        organizationId,
        fileName: filename,
        fileSizeBytes: Number(size),
      });

      const { createUploadSession } = await import("../services/chunkedUploads");
      const session = await createUploadSession({
        organizationId,
        createdByUserId: userId,
        purpose,
        quoteId: purpose === "quote-attachment" ? quoteId : null,
        orderId: purpose === "order-attachment" && typeof orderId === "string" ? orderId : null,
        filename,
        mimeType,
        sizeBytes: Number(size),
      });

      return res.json({
        success: true,
        data: {
          uploadId: session.uploadId,
          chunkSizeBytes: session.chunkSizeBytes,
          totalChunks: session.totalChunks,
          expiresAt: session.expiresAt,
          storageTarget: intake.storageTarget,
          maxUploadBytes: intake.maxUploadBytes ?? null,
        },
      });
    } catch (error: any) {
      console.error("[Uploads:Init] Error:", error);
      return res.status(error?.statusCode ?? 500).json({
        error: error?.message || "Failed to initialize upload",
        code: error?.code ?? null,
        maxUploadBytes: error?.maxUploadBytes ?? null,
      });
    }
  });

  /**
   * PUT /api/uploads/:uploadId/chunks/:chunkIndex
   * Upload a single chunk
   */
  app.put("/api/uploads/:uploadId/chunks/:chunkIndex", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
      const userId = getUserId(req.user);
      if (!userId) return res.status(401).json({ error: "Unauthorized" });

      const { uploadId, chunkIndex } = req.params;
      const idx = Number(chunkIndex);
      if (!uploadId) return res.status(400).json({ error: "uploadId is required" });
      if (!Number.isInteger(idx) || idx < 0) return res.status(400).json({ error: "Invalid chunkIndex" });

      const { loadOwnedUpload, writeUploadChunkFromStream, saveUploadSessionMeta } = await import(
        "../services/chunkedUploads"
      );
      const meta = await loadOwnedUpload(uploadId, organizationId, userId);
      if (meta.status === 'finalized') return res.status(409).json({ error: 'Upload already finalized' });
      if (idx >= meta.totalChunks) return res.status(400).json({ error: "chunkIndex out of bounds" });

      // Stream chunk directly to disk (no base64, no buffering the whole file in memory).
      await writeUploadChunkFromStream({ uploadId, chunkIndex: idx, stream: req });

      if (meta.status === "initiated") {
        meta.status = "uploading";
        await saveUploadSessionMeta(uploadId, meta);
      }

      return res.json({ success: true, data: { received: true } });
    } catch (error) {
      console.error("[Uploads:Chunk] Error:", error);
      return res.status((error as any)?.statusCode ?? 500).json({ error: "Failed to upload chunk" });
    }
  });

  /**
   * POST /api/uploads/:uploadId/finalize
   * Finalize chunked upload (assemble chunks and create attachment)
   */
  app.post("/api/uploads/:uploadId/finalize", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
      const userId = getUserId(req.user);
      if (!userId) return res.status(401).json({ error: "Unauthorized" });

      const { uploadId } = req.params;
      const { quoteId, orderId, temporary } = req.body || {};
      if (!uploadId) return res.status(400).json({ error: "uploadId is required" });

      const isTemporaryOrderUpload = temporary === true;
      // Require either quoteId/orderId, except finalized TEMP order uploads during /orders/new.
      if (!quoteId && !orderId && !isTemporaryOrderUpload) return res.status(400).json({ error: "quoteId or orderId is required" });
      if (quoteId && orderId) return res.status(400).json({ error: "Cannot specify both quoteId and orderId" });

      if (quoteId) {
        // Validate quote belongs to org
        const [quote] = await db
          .select({ id: quotes.id, status: quotes.status })
          .from(quotes)
          .where(and(eq(quotes.id, quoteId), eq(quotes.organizationId, organizationId)))
          .limit(1);
        if (!quote) return res.status(404).json({ error: "Quote not found" });
        if (!assertQuoteEditable(res, quote)) return;
      } else if (orderId) {
        // Validate order belongs to org
        const order = await storage.getOrderById(organizationId, orderId);
        if (!order) return res.status(404).json({ error: "Order not found" });
      }

      const { finalizeUploadSession, loadOwnedUpload } = await import("../services/chunkedUploads");
      const meta = await loadOwnedUpload(uploadId, organizationId, userId);
      if (meta.orderId !== (orderId ?? null) || meta.quoteId !== (quoteId ?? null)) return res.status(404).json({ error: 'Upload session not found' });
      const finalized = await finalizeUploadSession({
        uploadId,
        organizationId,
        quoteId: quoteId || undefined,
        orderId: orderId || undefined,
      });

      return res.json({
        success: true,
        data: {
          fileId: finalized.fileId,
          filename: finalized.filename,
          mimeType: finalized.mimeType,
          size: finalized.sizeBytes,
          checksum: finalized.checksum,
        },
      });
    } catch (error: any) {
      console.error("[Uploads:Finalize] Error:", error);
      return res.status(error?.statusCode ?? 500).json({ error: 'Failed to finalize upload' });
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // QUOTE ATTACHMENTS (Modern API - quote-level attachments with atomic uploads)
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * GET /api/quotes/:quoteId/attachments
   * List all quote attachments (optionally include line-item attachments)
   */
  app.get("/api/quotes/:quoteId/attachments", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const { quoteId } = req.params;
      const { includeLineItems } = req.query;
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });

      const files = await listQuoteAttachments(organizationId, quoteId, includeLineItems === 'true');

      const logOnce = createRequestLogOnce();
      const enrichedFiles = await Promise.all(files.map((f) => enrichAttachmentWithUrls(f, { logOnce })));
      return res.json({ success: true, data: enrichedFiles });
    } catch (error) {
      console.error("[QuoteAttachments:GET] Error:", error);
      if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
      return res.status(500).json({ error: "Failed to fetch quote attachments" });
    }
  });

  app.post("/api/quotes/:quoteId/attachments/:attachmentId/customer-upload-review", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      if (!assertInternalStaffUser(req, res)) return;
      const organizationId = getRequestOrganizationId(req);
      const userId = getUserId(req.user);
      if (!organizationId) return res.status(500).json({ error: "Missing organization context" });
      if (!userId) return res.status(401).json({ error: "Authentication required" });

      const parsed = customerUploadReviewSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: parsed.error.issues.map((issue) => issue.message).join("; ") });

      const updated = await reviewCustomerUpload({
        organizationId,
        entityType: "quote",
        entityId: req.params.quoteId,
        attachmentId: req.params.attachmentId,
        status: parsed.data.status,
        reviewNote: parsed.data.reviewNote,
        actorUserId: userId,
        actorUserName: `${req.user?.firstName || ""} ${req.user?.lastName || ""}`.trim() || req.user?.email || null,
        ipAddress: req.ip,
        userAgent: req.get?.("user-agent") || null,
      });
      return res.json({ success: true, data: await enrichAttachmentWithUrls(updated) });
    } catch (error: any) {
      if (error instanceof CustomerUploadReviewError) return res.status(error.statusCode).json({ error: error.message });
      console.error("[QuoteAttachments:CustomerUploadReview] Error:", error);
      return res.status(500).json({ error: "Failed to review customer upload" });
    }
  });

  app.post("/api/quotes/:quoteId/attachments/:attachmentId/customer-upload-promotion", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      if (!assertInternalStaffUser(req, res)) return;
      const organizationId = getRequestOrganizationId(req);
      const userId = getUserId(req.user);
      if (!organizationId) return res.status(500).json({ error: "Missing organization context" });
      if (!userId) return res.status(401).json({ error: "Authentication required" });

      const parsed = customerUploadPromotionSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: parsed.error.issues.map((issue) => issue.message).join("; ") });

      const updated = await promoteCustomerUpload({
        organizationId,
        entityType: "quote",
        entityId: req.params.quoteId,
        attachmentId: req.params.attachmentId,
        promotion: parsed.data.promotion,
        actorUserId: userId,
        actorUserName: `${req.user?.firstName || ""} ${req.user?.lastName || ""}`.trim() || req.user?.email || null,
        ipAddress: req.ip,
        userAgent: req.get?.("user-agent") || null,
      });
      return res.json({ success: true, data: await enrichAttachmentWithUrls(updated) });
    } catch (error: any) {
      if (error instanceof CustomerUploadReviewError) return res.status(error.statusCode).json({ error: error.message });
      console.error("[QuoteAttachments:CustomerUploadPromotion] Error:", error);
      return res.status(500).json({ error: "Failed to promote customer upload" });
    }
  });

  app.patch("/api/quotes/:quoteId/attachments/:attachmentId/portal-visibility", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      if (!assertInternalStaffUser(req, res)) return;

      const actor = staffActorFromRequest(req);
      const parsed = quoteVisibility.input.safeParse({ ...req.body, ...req.params });
      if (!parsed.success) return res.status(400).json({ error: 'Invalid portal visibility payload' });
      const updated = await db.transaction(tx => applyQuoteVisibility(actor, parsed.data, tx));
      const enriched = await enrichAttachmentWithUrls(updated);
      return res.json({ success: true, data: enriched });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
      console.error("[QuoteAttachments:PortalVisibility] Error:", error);
      return res.status(500).json({ error: "Failed to update portal visibility" });
    }
  });

  /**
   * POST /api/quotes/:quoteId/attachments
   * Upload/link a quote-level attachment (expects storage key from /api/objects/upload or atomic upload)
   */
  app.post("/api/quotes/:quoteId/attachments", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const { quoteId } = req.params;
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
      const userId = getUserId(req.user);

      const {
        // Chunked upload (preferred for large files)
        uploadId,
        // Atomic upload contract (preferred)
        files,
        description,
        requestedStorageTarget,
        storageTarget,
        // Legacy link-only contract (fallback)
        fileName,
        fileUrl,
        fileSize,
        mimeType,
      } = req.body;

      const requestedTarget =
        (typeof requestedStorageTarget === 'string' ? requestedStorageTarget : null) ||
        (typeof storageTarget === 'string' ? storageTarget : null);
      const { hasPageCountStatusColumn } = await import("../db");
      const pdfColumnsExist = hasPageCountStatusColumn() === true;

      // Validate quote belongs to org
      const [quote] = await db
        .select({ id: quotes.id, status: quotes.status })
        .from(quotes)
        .where(and(eq(quotes.id, quoteId), eq(quotes.organizationId, organizationId)))
        .limit(1);
      if (!quote) return res.status(404).json({ error: "Quote not found" });

      if (!assertQuoteEditable(res, quote)) return;

      // Chunked upload link: finalize happens via /api/uploads/:uploadId/finalize.
      // This endpoint links a finalized upload into quote_attachments.
      if (uploadId && typeof uploadId === "string") {
        let created = await persistQuoteAttachment({
          quoteId,
          organizationId,
          userId,
          userName: `${req.user.firstName || ""} ${req.user.lastName || ""}`.trim() || req.user.email,
          description,
          requestedTarget,
          source: {
            kind: "upload-session",
            uploadId,
            expectedPurpose: "quote-attachment",
            expectedParentId: quoteId,
          },
        });

        const createdFileName = (created.originalFilename ?? created.fileName ?? "").toString();
        const createdMimeType = (created.mimeType ?? "").toString().toLowerCase();
        const isPdfUpload = !isEpsArtwork(createdFileName, createdMimeType) && (createdMimeType.includes("pdf") || createdFileName.toLowerCase().endsWith(".pdf"));

        if (isPdfUpload && pdfColumnsExist) {
          const [updated] = await db
            .update(quoteAttachments)
            .set({
              thumbStatus: "thumb_pending",
              pageCountStatus: "detecting" as any,
              updatedAt: new Date(),
            })
            .where(and(eq(quoteAttachments.id, created.id), eq(quoteAttachments.organizationId, organizationId)))
            .returning();

          if (updated) {
            created = updated;
          }
        }

        try {
          const canonicalOriginal = created.fileRecordId
            ? await canonicalFileReadResolver.resolveOriginal(String(created.fileRecordId))
            : null;
          const canonicalStorageKey = canonicalOriginal?.objectKey ?? canonicalOriginal?.localPathRef ?? null;
          const canonicalStorageProvider = canonicalOriginal?.providerType
            ?? (canonicalOriginal?.localPathRef ? "local_filesystem" : canonicalOriginal?.objectKey ? "supabase" : null);

          if (isPdfUpload && pdfColumnsExist && canonicalStorageKey && canonicalStorageProvider) {
            res.on("finish", () => {
              setImmediate(() => {
                void (async () => {
                  try {
                    const { processPdfAttachmentDerivedData } = await import("../services/pdfProcessing");
                    await processPdfAttachmentDerivedData({
                      orgId: organizationId,
                      attachmentId: created.id,
                      storageKey: canonicalStorageKey,
                      storageProvider: canonicalStorageProvider,
                      mimeType: created.mimeType || null,
                      attachmentType: "quote",
                    });
                  } catch (error: any) {
                    console.error(`[QuoteAttachments:POST] PDF kickoff failed for ${created.id}:`, error);
                  }
                })();
              });
            });
          }
        } catch (kickoffPreparationError: any) {
          console.error(`[QuoteAttachments:POST] PDF kickoff preparation failed (non-blocking) for ${created.id}:`, kickoffPreparationError);
        }

        const enriched = await enrichAttachmentWithUrls(created);
        return res.json({ success: true, data: [enriched] });
      }

      // Preferred: atomic upload+link in a single request.
      // Body format:
      // { files: [{ originalFilename, mimeType, sizeBytes, fileBufferBase64 }], description? }
      if (Array.isArray(files) && files.length > 0) {
        try {
          const inserted = [];

          for (const f of files) {
            const originalFilename = (f?.originalFilename ?? f?.fileName ?? "").toString();
            const fileBufferBase64 = (f?.fileBufferBase64 ?? f?.fileBuffer ?? "").toString();
            const fileMimeType = (f?.mimeType ?? "application/octet-stream").toString();

            if (!originalFilename) {
              throw new Error("originalFilename is required");
            }
            if (!fileBufferBase64) {
              throw new Error(`fileBufferBase64 is required for ${originalFilename}`);
            }

            const created = await persistQuoteAttachment({
              quoteId,
              organizationId,
              userId,
              userName: `${req.user.firstName || ""} ${req.user.lastName || ""}`.trim() || req.user.email,
              description,
              requestedTarget,
              source: {
                kind: "buffer",
                buffer: Buffer.from(fileBufferBase64, "base64"),
                originalFilename,
                mimeType: fileMimeType,
              },
            });

            inserted.push(created);
          }

          const enrichedInserted = await Promise.all(inserted.map((file) => enrichAttachmentWithUrls(file)));
          return res.json({ success: true, data: enrichedInserted });
        } catch (error: any) {
          if (error?.code === 'INVALID_ARTWORK_CONTENT') return res.status(400).json({ error: 'Invalid EPS artwork content' });
          console.error("[QuoteAttachments:POST] Atomic upload failed:", error);
          return res.status(500).json({ error: error?.message || "Failed to upload attachments" });
        }
      }

      // Fallback: link-only (legacy) contract
      if (!fileName) return res.status(400).json({ error: "fileName is required" });
      if (!fileUrl) return res.status(400).json({ error: "fileUrl is required" });

      const isHttp = fileUrl.startsWith('http://') || fileUrl.startsWith('https://');
      if (isHttp && isEpsArtwork(fileName, mimeType)) return res.status(400).json({ error: 'EPS artwork must be uploaded through canonical storage for signature validation.' });
      const attachment = isHttp
        ? (
            await db.insert(quoteAttachments).values({
              quoteId,
              quoteLineItemId: null,
              organizationId,
              uploadedByUserId: userId,
              uploadedByName: `${req.user.firstName || ""} ${req.user.lastName || ""}`.trim() || req.user.email,
              fileName,
              originalFilename: fileName,
              fileUrl,
              relativePath: null,
              fileSize: fileSize || null,
              mimeType: mimeType || null,
              description: description || null,
              bucket: "titan-private",
              storageProvider: undefined,
            }).returning()
          )[0]
        : await persistQuoteAttachment({
            quoteId,
            organizationId,
            userId,
            userName: `${req.user.firstName || ""} ${req.user.lastName || ""}`.trim() || req.user.email,
            description,
            requestedTarget,
            source: {
              kind: "existing-key",
              fileUrl: normalizeObjectKeyForDb(fileUrl),
              originalFilename: fileName,
              mimeType: mimeType || null,
              fileSize: fileSize || null,
            },
          });

      const enrichedAttachment = await enrichAttachmentWithUrls(attachment);
      return res.json({ success: true, data: enrichedAttachment });
    } catch (error) {
      if ((error as any)?.code === 'INVALID_ARTWORK_CONTENT') return res.status(400).json({ error: 'Invalid EPS artwork content' });
      console.error("[QuoteAttachments:POST] Error:", error);
      return res.status(500).json({ error: "Failed to attach file to quote" });
    }
  });

  /**
   * GET /api/quotes/:quoteId/attachments/:attachmentId/download/proxy
   * Download proxy for quote-level attachment - streams file with correct filename and content-type.
   * Supports optional ?intent=original|print|proof|preferred query param (defaults to "original").
   */
  app.get(
    "/api/quotes/:quoteId/attachments/:attachmentId/download/proxy",
    isAuthenticated,
    tenantContext,
    async (req: any, res) => {
      try {
        const { quoteId, attachmentId } = req.params;
        const intentParam = (req.query.intent || "original").toString();
        const downloadIntent: DownloadIntent = ["original", "print", "proof", "preferred"].includes(intentParam)
          ? (intentParam as DownloadIntent)
          : "original";
        
        const organizationId = getRequestOrganizationId(req);
        if (!organizationId) return res.status(500).json({ message: "Missing organization context" });

        const { row: attachment } = await scopedArtwork({ organizationId, quoteId, attachmentId });

        // Use resolver to get target file (currently returns original regardless of intent)
        const resolved = await resolveAttachmentDownloadTarget(attachment, downloadIntent);
        if (!resolved.objectPath) {
          return res.status(404).json({ error: "File unavailable", availabilityStatus: resolved.availabilityStatus });
        }
        return res.redirect(`/objects/${resolved.objectPath}?download=1&filename=${encodeURIComponent(resolved.displayFilename)}`);
      } catch (error: any) {
        console.error("[QuoteAttachments:DOWNLOAD:PROXY] Error:", error);
        if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
        return res.status(500).json({ error: error.message || "Failed to download file" });
      }
    }
  );

  /**
   * DELETE /api/quotes/:quoteId/attachments/:attachmentId
   * Remove/unlink a quote-level attachment
   */
  app.delete("/api/quotes/:quoteId/attachments/:attachmentId", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const actor = staffActorFromRequest(req);
      await withOperationalEventScope(() => db.transaction(tx => staffOperationsFor(app).execute(removeFile.id, actor, { quoteId: req.params.quoteId, attachmentId: req.params.attachmentId }, tx)));
      return res.json({ success: true });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
      console.error("[QuoteAttachments:DELETE] Error:", error);
      return res.status(500).json({ error: "Failed to delete quote attachment" });
    }
  });

  /**
   * GET /api/quotes/:quoteId/attachments.zip
   * Download all quote-level and line-item attachments as a zip file
   */
  app.get('/api/quotes/:quoteId/attachments.zip', isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const { quoteId } = req.params;
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: 'Missing organization context' });

      // Verify quote access
      const quoteRow = await quoteArtworkScope({ organizationId, quoteId });

      // Collect all quote-level attachments
      const attachmentRows = await db
        .select({
          id: quoteAttachments.id,
          fileRecordId: quoteAttachments.fileRecordId,
          fileName: quoteAttachments.fileName,
          originalFilename: quoteAttachments.originalFilename,
        })
        .from(quoteAttachments)
        .where(
          and(
            eq(quoteAttachments.quoteId, quoteId),
            isNull(quoteAttachments.quoteLineItemId),
            eq(quoteAttachments.organizationId, organizationId)
          )
        )
        .orderBy(quoteAttachments.createdAt);

      // Collect line-item attachment rows
      const lineItemAttachmentRows = await db
        .select({
          id: quoteAttachments.id,
          fileRecordId: quoteAttachments.fileRecordId,
          fileName: quoteAttachments.fileName,
          originalFilename: quoteAttachments.originalFilename,
          quoteLineItemId: quoteAttachments.quoteLineItemId,
        })
        .from(quoteAttachments)
        .where(
          and(
            eq(quoteAttachments.quoteId, quoteId),
            isNotNull(quoteAttachments.quoteLineItemId),
            eq(quoteAttachments.organizationId, organizationId)
          )
        )
        .orderBy(quoteAttachments.createdAt);

      // Build file list with paths
      const files: Array<{ filename: string; objectPath: string }> = [];

      for (const att of attachmentRows) {
        const resolved = await resolveAttachmentDownloadTarget(att, "original");
        if (resolved.objectPath) files.push({ filename: resolved.displayFilename, objectPath: resolved.objectPath });
      }

      for (const att of lineItemAttachmentRows) {
        const resolved = await resolveAttachmentDownloadTarget(att, "original");
        const filenameWithLabel = `line-item-${att.quoteLineItemId}/${resolved.displayFilename}`;
        if (resolved.objectPath) files.push({ filename: filenameWithLabel, objectPath: resolved.objectPath });
      }

      if (files.length === 0) {
        return res.status(404).json({ error: 'No attachments found for this quote' });
      }

      // Stream zip using archiver
      const archiver = (await import('archiver')).default;
      const { Readable } = await import('stream');
      const { promises: fsPromises } = await import('fs');
      const path = await import('path');

      const archive = archiver('zip', { zlib: { level: 9 } });

      const zipFilename = `Quote-${quoteRow.quoteNumber || quoteId}-attachments.zip`;
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${zipFilename}"`);

      archive.on('error', (err: Error) => {
        console.error('[QuoteAttachmentsZip] Archiver error:', err);
        if (!res.headersSent) {
          res.status(500).json({ error: 'Failed to create zip archive' });
        }
      });

      archive.pipe(res);

      // Helper to get file stream (mirrors /objects endpoint logic)
      const resolveLocalStoragePath = (key: string): string => {
        const root = process.env.FILE_STORAGE_ROOT || './data/uploads';
        return path.join(root, key);
      };

      for (const file of files) {
        try {
          const keyToTry = file.objectPath;
          let streamAdded = false;

          // 1) Try Supabase
          if (isSupabaseConfigured()) {
            try {
              const supabaseService = new SupabaseStorageService();
              const signedUrl = await supabaseService.getSignedDownloadUrl(keyToTry, 3600);
              const upstream = await fetch(signedUrl);
              if (upstream.ok) {
                const body: any = (upstream as any).body;
                if (body && typeof Readable.fromWeb === 'function') {
                  const nodeStream = Readable.fromWeb(body);
                  const safeFilename = file.filename.replace(/[<>:"/\\|?*]/g, '_');
                  archive.append(nodeStream, { name: safeFilename });
                  streamAdded = true;
                }
              }
            } catch (supabaseError) {
              // fall through to local
            }
          }

          // 2) Try local filesystem
          if (!streamAdded) {
            const localPath = resolveLocalStoragePath(keyToTry);
            await fsPromises.access(localPath, fsPromises.constants.R_OK);
            const fs = await import('fs');
            const nodeStream = fs.createReadStream(localPath);
            const safeFilename = file.filename.replace(/[<>:"/\\|?*]/g, '_');
            archive.append(nodeStream, { name: safeFilename });
            streamAdded = true;
          }

          if (!streamAdded) {
            console.warn(`[QuoteAttachmentsZip] Could not resolve file: ${file.filename} (${keyToTry})`);
          }
        } catch (err) {
          console.error(`[QuoteAttachmentsZip] Failed to add ${file.filename}:`, err);
          // Continue with other files
        }
      }

      await archive.finalize();
    } catch (error) {
      console.error('[QuoteAttachmentsZip:GET] Error:', error);
      if (error instanceof StaffOperationError && !res.headersSent) return res.status(error.status).json({ error: error.message });
      if (!res.headersSent) {
        return res.status(500).json({ error: 'Failed to generate zip archive' });
      }
    }
  });

  app.get('/api/attachments/zip/:handle', isAuthenticated, tenantContext, async (req, res) => {
    try {
      const actor = staffActorFromRequest(req);
      const { scope, revision } = decodeSelection(actor, req.params.handle);
      const manifest = await staffOperationsFor(app).read(selectedOriginals.id, actor, scope) as ArchiveManifest;
      if (!validTransferDigest(revision, transferDigest(manifest.files))) throw new StaffOperationError(409, 'Attachment selection changed');
      await sendScopedFileArchive({ ...manifest, organizationId: actor.organizationId, res });
    } catch (e) { if (!res.headersSent) res.status(e instanceof StaffOperationError ? e.status : 500).json({ error: 'Attachment selection unavailable' }); }
  });
  // The historical variant names all resolved to the original. The modal and
  // native contract deliberately offer originals only.
  app.post('/api/attachments/zip', isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ error: 'Missing organization context' });

      const { attachmentIds, scope, parentType, parentId, intent = "original" } = req.body;
      if (intent !== 'original' || (!attachmentIds && scope !== 'modal')) throw new StaffOperationError(400, 'Expected an original attachment selection');
      const actor = staffActorFromRequest(req);
      const manifest = await staffOperationsFor(app).read(selectedOriginals.id, actor, { parentType, parentId, attachmentIds }) as ArchiveManifest;
      await sendScopedFileArchive({ ...manifest, organizationId, res });
    } catch (error) {
      console.error('[AttachmentsZip:POST] Error:', error);
      if (!res.headersSent) {
        return res.status(error instanceof StaffOperationError ? error.status : 500).json({ error: 'Attachment selection unavailable' });
      }
    }
  });

  console.log("[AttachmentRoutes] Registered attachment routes successfully");
}
