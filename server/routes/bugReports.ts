/**
 * bugReports.ts — /api/bug-reports router
 *
 * Routes:
 *   POST /api/bug-reports/screenshot  — upload screenshot (authenticated)
 *   POST /api/bug-reports             — create bug report (authenticated, org-scoped)
 *   GET  /api/bug-reports             — list bug reports (org admin/owner only)
 *   GET  /api/bug-reports/:id         — get single bug report (org admin/owner only)
 *
 * Authorization:
 *   - All endpoints require isAuthenticated + tenantContext.
 *   - List/detail endpoints require org admin or owner role (checked via req.orgRole).
 *   - Severity validated at app layer: 'low' | 'medium' | 'high' | 'critical'.
 *   - Every DB query filters by org_id = req.organizationId.
 */

import { defineStaffRead, defineStaffProtected, staffOperationsFor, staffActorFromRequest, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from '../operations';
import { Router, type Request, type Response, type RequestHandler } from "express";
import BusBoy from "busboy";
import path from "path";
import { promises as fs } from "fs";
import { createHash, randomUUID } from "crypto";
import {supportFileDelivery} from '../services/bugReports/supportFileDelivery';
import archiver from "archiver";
import { z } from "zod";
import { db } from "../db";
import { bugReports, bugReportNotes, auditLogs, organizations, productPlanningWorkItems, type BugReportScreenshotAttachment } from "@shared/schema";
import { eq, and, desc, asc, or, sql } from "drizzle-orm";
import { getRequestOrganizationId } from "../tenantContext";
import { isSupabaseConfigured } from "../supabaseStorage";
import { mayReadBugReports, readSharedBugReport } from "../services/bugReports/readSharedBugReport";
import {
  imageExtension,
  packageScreenshotName,
  safeLocalScreenshotPath,
  safeScreenshotObjectPath,
} from "../lib/bugReportSharing";

// ─── Bug report screenshot storage configuration ─────────────────────────────

// Use "titan-private" bucket for bug screenshots (stored in org-scoped bug-screenshots/ folder)
const BUG_REPORT_SCREENSHOT_BUCKET = process.env.SUPABASE_BUG_REPORT_BUCKET ?? "titan-private";

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Handles both Replit (claims.sub) and local (id) auth user objects. */
function getUserId(user: any): string | undefined {
  return user?.claims?.sub ?? user?.id;
}

function getUserEmail(user: any): string {
  return user?.email ?? user?.claims?.email ?? "";
}

/** Returns true if the current user has admin or owner role in the active org. */
function isOrgAdminOrOwner(req: Request): boolean {
  const orgRole = (req as any).orgRole as string | undefined;
  return mayReadBugReports(orgRole);
}

const requireOrgAdmin: RequestHandler = (req, res, next) => {
  if (!isOrgAdminOrOwner(req)) {
    return res.status(403).json({ success: false, message: "Access denied. Admin or Owner role required." });
  }
  next();
};

// ─── Zod schemas ─────────────────────────────────────────────────────────────

const SEVERITY_VALUES = ["low", "medium", "high", "critical"] as const;
const BUG_REPORT_TYPE_VALUES = ["bug", "feature"] as const;

const createBugReportSchema = z.object({
  type:             z.enum(BUG_REPORT_TYPE_VALUES).optional().default("bug"),
  title:            z.string().min(3, "Title must be at least 3 characters").max(200),
  description:      z.string().min(3, "Description must be at least 3 characters").max(5000),
  severity:         z.enum(SEVERITY_VALUES),
  url:              z.string().min(1).max(2000),
  screenWidth:      z.number().int().positive().optional(),
  screenHeight:     z.number().int().positive().optional(),
  screenshotUrl:    z.string().max(4000).optional().nullable(), // DEPRECATED: backward compatibility (URL or path)
  screenshotUrls:   z.array(z.string().max(4000)).max(5).optional(), // Storage paths or URLs
  screenshotAttachments: z.array(z.object({
    filename: z.string().min(1).max(255),
    mimeType: z.string().min(1).max(120),
    size: z.number().int().nonnegative(),
    storagePath: z.string().min(1).max(4000),
    displayOrder: z.number().int().min(0),
  })).max(5).optional(),
  userAgent:        z.string().max(1024).optional(),
  metadata:         z.record(z.unknown()).optional(),
});

const listBugReportsQuerySchema = z.object({
  status:   z.string().optional(),
  severity: z.enum(SEVERITY_VALUES).optional(),
  type:     z.enum(["bug", "feature", "all"]).default("all"),
  search:   z.string().trim().max(120).optional(),
  sort:     z.enum(["newest", "oldest", "reference_asc", "reference_desc"]).default("newest"),
  limit:    z.coerce.number().int().min(1).max(200).default(50),
  cursor:   z.string().optional(), // createdAt-based ISO string cursor
});

const STATUS_VALUES = ["open", "in_review", "resolved", "closed"] as const;

const updateBugReportStatusSchema = z.object({
  status: z.enum(STATUS_VALUES),
});

const createNoteSchema = z.object({
  note: z.string().min(1, "Note cannot be empty").max(2000),
});

// ─── Screenshot upload constants ──────────────────────────────────────────────

const ALLOWED_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/jpg", "image/webp", "image/gif", "image/bmp"]);
const MAX_SCREENSHOTS = 5;
const MAX_SCREENSHOT_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_TOTAL_SCREENSHOT_BYTES = 25 * 1024 * 1024; // 25 MB

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function extensionForMime(mimeType: string): string {
  switch (mimeType) {
    case "image/jpeg":
    case "image/jpg":
      return ".jpg";
    case "image/webp":
      return ".webp";
    case "image/gif":
      return ".gif";
    case "image/bmp":
      return ".bmp";
    case "image/png":
    default:
      return ".png";
  }
}

function sanitizeFilename(filename: string | undefined, fallback: string): string {
  const clean = (filename || fallback).replace(/[^\w.\- ]+/g, "_").trim();
  return clean.slice(0, 255) || fallback;
}

function isLikelyImagePath(pathOrUrl: string): boolean {
  return /\.(png|jpe?g|webp|gif|bmp)(\?|#|$)/i.test(pathOrUrl);
}

function attachmentFromLegacyPath(pathOrUrl: string, displayOrder: number): BugReportScreenshotAttachment {
  const withoutQuery = pathOrUrl.split(/[?#]/)[0];
  const filename = sanitizeFilename(path.basename(withoutQuery) || `screenshot-${displayOrder + 1}.png`, `screenshot-${displayOrder + 1}.png`);
  return {
    filename,
    mimeType: "image/*",
    size: 0,
    storagePath: pathOrUrl,
    displayOrder,
  };
}

function normalizeScreenshotAttachments(input: {
  screenshotUrl?: string | null;
  screenshotUrls?: string[];
  screenshotAttachments?: BugReportScreenshotAttachment[];
}): { attachments: BugReportScreenshotAttachment[]; paths: string[]; legacyUrl: string | null; errors: string[] } {
  const rawAttachments = input.screenshotAttachments?.length
    ? input.screenshotAttachments
    : input.screenshotUrls?.length
      ? input.screenshotUrls.map(attachmentFromLegacyPath)
      : input.screenshotUrl
        ? [attachmentFromLegacyPath(input.screenshotUrl, 0)]
        : [];

  const errors: string[] = [];
  if (rawAttachments.length > MAX_SCREENSHOTS) {
    errors.push(`You can attach up to ${MAX_SCREENSHOTS} screenshots per bug report.`);
  }

  const sorted = rawAttachments
    .slice(0, MAX_SCREENSHOTS)
    .sort((a, b) => a.displayOrder - b.displayOrder)
    .map((attachment, index) => ({
      filename: sanitizeFilename(attachment.filename, `screenshot-${index + 1}${extensionForMime(attachment.mimeType)}`),
      mimeType: attachment.mimeType,
      size: attachment.size,
      storagePath: attachment.storagePath,
      displayOrder: index,
    }));

  for (const attachment of sorted) {
    const hasKnownImageMime = ALLOWED_MIME_TYPES.has(attachment.mimeType);
    const hasLegacyImagePath = attachment.mimeType === "image/*" && isLikelyImagePath(attachment.storagePath);
    const hasImageType = hasKnownImageMime || hasLegacyImagePath;
    if (!hasImageType) {
      errors.push(`${attachment.filename}: Only image attachments are allowed.`);
    }
    if (attachment.size > MAX_SCREENSHOT_BYTES) {
      errors.push(`${attachment.filename}: Each screenshot must be 10 MB or smaller.`);
    }
  }

  const totalBytes = sorted.reduce((sum, attachment) => sum + attachment.size, 0);
  if (totalBytes > MAX_TOTAL_SCREENSHOT_BYTES) {
    errors.push(`Screenshot attachments total ${formatMb(totalBytes)}. The total limit is 25 MB.`);
  }

  const paths = sorted.map((attachment) => attachment.storagePath);
  return {
    attachments: sorted,
    paths,
    legacyUrl: input.screenshotUrl ?? paths[0] ?? null,
    errors,
  };
}

// ─── Screenshot storage ───────────────────────────────────────────────────────

/**
 * Store screenshot and return STORAGE PATH (not URL).
 * Paths will be converted to signed URLs at view time.
 * 
 * @returns Storage path like "bug-reports/{bugReportId}/{timestamp}-{random}.png"
 */
async function storeScreenshot(
  bugReportId: string,
  fileBuffer: Buffer,
  mimeType: string,
  originalExt: string,
  req: Request
): Promise<string> {
  const orgId = getRequestOrganizationId(req);
  const timestamp = Date.now();
  const random = randomUUID().split('-')[0]; // First segment for brevity
  const filename = `${timestamp}-${random}${originalExt}`;
  const storagePath = `org_${orgId}/bug-screenshots/${bugReportId}/${filename}`;

  if (isSupabaseConfigured()) {
    const { SupabaseStorageService } = await import("../supabaseStorage");
    const svc = new SupabaseStorageService(BUG_REPORT_SCREENSHOT_BUCKET);
    
    console.log('[BugReports] Uploading screenshot:', {
      bucket: BUG_REPORT_SCREENSHOT_BUCKET,
      path: storagePath,
      size: fileBuffer.length,
      mimeType
    });
    
    try {
      await svc.uploadFile(storagePath, fileBuffer, mimeType);
      console.log('[BugReports] Upload successful:', storagePath);
      return storagePath; // Return PATH, not URL
    } catch (err) {
      console.error('[BugReports] Supabase upload failed:', err);
      throw err;
    }
  }

  // Local-dev fallback: write to disk, return local path
  const folder = `${localScreenshotPrefix(orgId)}${bugReportId}`;
  const uploadDir = path.resolve(process.cwd(), "uploads", "bug-screenshots", folder);
  await fs.mkdir(uploadDir, { recursive: true });
  await fs.writeFile(path.join(uploadDir, filename), fileBuffer);
  
  // Return path format (will be converted to URL at view time)
  return `local:bug-screenshots/${folder}/${filename}`;
}

function localScreenshotPrefix(orgId:string){return createHash('sha256').update(orgId).digest('hex')+'-';}
function scopedLocalScreenshot(storagePath:string,orgId:string){return storagePath.startsWith(`local:bug-screenshots/${localScreenshotPrefix(orgId)}`)?safeLocalScreenshotPath(storagePath):null;}

// ─── Route registration ───────────────────────────────────────────────────────

export function registerBugReportRoutes(
  app: import("express").Express,
  middleware: {
    isAuthenticated: RequestHandler;
    tenantContext: RequestHandler;
  }
): void {
  const { isAuthenticated, tenantContext } = middleware;
  const router = Router();
  const operations = staffOperationsFor(app);
  const policy = { available: (a: StaffOperationActor) => mayReadBugReports(a.organizationRole ?? undefined), authorize: () => {} };
  const byId = z.object({ id: z.string().min(1) }).strict();
  const transport = (method: 'GET'|'POST'|'PATCH', suffix: string) => [{ method, path: '/api/bug-reports' + suffix }];
  operations.register(defineStaffRead({ ...policy, id: 'bugReports.list', description: 'List organization bug reports and feature requests.', transports: transport('GET',''), input: listBugReportsQuerySchema.strict(),
    choices: () => ({status: STATUS_VALUES, severity: SEVERITY_VALUES, type: ['all', ...BUG_REPORT_TYPE_VALUES]}),
    async read({organizationId: orgId}, {status, severity, type, search, sort, limit, cursor}) {
      const conditions = [eq(bugReports.orgId, orgId)];
      if (status)   conditions.push(eq(bugReports.status, status));
      if (severity) conditions.push(eq(bugReports.severity, severity));
      if (type !== "all") conditions.push(eq(bugReports.type, type));
      if (search) {
        const pattern = `%${search.replace(/[%_]/g, "\\$&")}%`;
        conditions.push(or(
          sql`${bugReports.referenceNumber} ILIKE ${pattern} ESCAPE '\'`,
          sql`${bugReports.title} ILIKE ${pattern} ESCAPE '\'`,
        )!);
      }
      if (cursor) {
        conditions.push(sql`${bugReports.createdAt} < ${cursor}::timestamptz`);
      }

      const orderByColumns = sort === "oldest"
        ? [asc(bugReports.createdAt)]
        : sort === "reference_asc"
          ? [asc(bugReports.referenceNumber), asc(bugReports.createdAt)]
          : sort === "reference_desc"
            ? [desc(bugReports.referenceNumber), desc(bugReports.createdAt)]
            : [desc(bugReports.createdAt)];

      const rows = await db
        .select({
          id:               bugReports.id,
          referenceNumber:  bugReports.referenceNumber,
          type:             bugReports.type,
          title:            bugReports.title,
          severity:         bugReports.severity,
          status:           bugReports.status,
          createdAt:        bugReports.createdAt,
          createdByEmail:   bugReports.createdByEmail,
          url:              bugReports.url,
          productPlanningWorkItemId: sql<string | null>`(
            SELECT ppwi.id
            FROM ${productPlanningWorkItems} ppwi
            WHERE ppwi.organization_id = ${orgId}
              AND ppwi.source_bug_report_id = ${bugReports.id}
            ORDER BY ppwi.created_at DESC
            LIMIT 1
          )`,
          productPlanningReference: sql<string | null>`(
            SELECT ppwi.reference
            FROM ${productPlanningWorkItems} ppwi
            WHERE ppwi.organization_id = ${orgId}
              AND ppwi.source_bug_report_id = ${bugReports.id}
            ORDER BY ppwi.created_at DESC
            LIMIT 1
          )`,
        })
        .from(bugReports)
        .where(and(...conditions))
        .orderBy(...orderByColumns)
        .limit(limit);

      const nextCursor = rows.length === limit
        ? rows[rows.length - 1].createdAt?.toISOString() ?? null
        : null;
      return {rows,nextCursor};
    }
  }));
  operations.register(defineStaffRead({ ...policy, id:'bugReports.detail', description:'View an organization bug report.', transports:transport('GET','/:id'), input:byId,
    async read(actor,{id}) { const orgId=actor.organizationId;
      const [row] = await db
        .select({
          id: bugReports.id,
          orgId: bugReports.orgId,
          referenceNumber: bugReports.referenceNumber,
          createdByUserId: bugReports.createdByUserId,
          createdByEmail: bugReports.createdByEmail,
          type: bugReports.type,
          title: bugReports.title,
          description: bugReports.description,
          severity: bugReports.severity,
          url: bugReports.url,
          userAgent: bugReports.userAgent,
          screenWidth: bugReports.screenWidth,
          screenHeight: bugReports.screenHeight,
          screenshotUrl: bugReports.screenshotUrl,
          screenshotUrls: bugReports.screenshotUrls,
          screenshotAttachments: bugReports.screenshotAttachments,
          status: bugReports.status,
          metadata: bugReports.metadata,
          createdAt: bugReports.createdAt,
          productPlanningWorkItemId: sql<string | null>`(
            SELECT ppwi.id
            FROM ${productPlanningWorkItems} ppwi
            WHERE ppwi.organization_id = ${orgId}
              AND ppwi.source_bug_report_id = ${bugReports.id}
            ORDER BY ppwi.created_at DESC
            LIMIT 1
          )`,
          productPlanningReference: sql<string | null>`(
            SELECT ppwi.reference
            FROM ${productPlanningWorkItems} ppwi
            WHERE ppwi.organization_id = ${orgId}
              AND ppwi.source_bug_report_id = ${bugReports.id}
            ORDER BY ppwi.created_at DESC
            LIMIT 1
          )`,
        })
        .from(bugReports)
        .where(and(eq(bugReports.orgId, orgId), eq(bugReports.id, id)))
        .limit(1);
      if (!row) throw new StaffOperationError(404,'Bug report not found.');
      try {
        await db.insert(auditLogs).values({
          organizationId: orgId,
          userId: actor.userId,
          userName: actor.email ?? "",
          actionType: "READ",
          entityType: "bug_report",
          entityId: id,
          entityName: row.title,
          description: `Bug report viewed: ${row.referenceNumber} [${row.severity}] ${row.title}`,
          ipAddress: actor.ipAddress ?? null,
          userAgent: actor.userAgent ?? "",
        });
      } catch (auditErr) {
        console.error("[BugReports] View audit log failed:", auditErr);
      }
      const screenshots=visibleScreenshots(row,orgId).map((attachment,index)=>screenshotDescriptor(id,attachment,index));
      return {...row,screenshotAttachments:screenshots,screenshotUrls:screenshots.map(s=>s.url),screenshotUrl:screenshots[0]?.url??null};
    }
  }));
  operations.register(defineStaffRead({ ...policy, id:'bugReports.shareText', description:'Read formatted share text for an organization bug report.', transports:transport('GET','/:id/share-text'), input:byId,
    async read(actor,{id}) { const shared=await readSharedBugReport(actor.organizationId,{id}); if (!shared) throw new StaffOperationError(404,'Bug report not found.'); return shared.text; }
  }));
  async function report(actor:StaffOperationActor,id:string,tx?:StaffOperationTransaction) {
    const query=(tx ?? db).select({id:bugReports.id,status:bugReports.status,title:bugReports.title,referenceNumber:bugReports.referenceNumber}).from(bugReports).where(and(eq(bugReports.orgId,actor.organizationId),eq(bugReports.id,id))).limit(1);
    const [row]=await (tx ? query.for('update') : query); if (!row) throw new StaffOperationError(404,'Bug report not found.'); return row;
  }
  operations.register(defineStaffRead({ ...policy, id:'bugReports.notes', description:'List internal notes for an organization bug report.', transports:transport('GET','/:id/notes'), input:byId,
    async read(actor,{id}) { await report(actor,id); const orgId=actor.organizationId;
      const notes = await db
        .select()
        .from(bugReportNotes)
        .where(and(eq(bugReportNotes.orgId, orgId), eq(bugReportNotes.bugReportId, id)))
        .orderBy(asc(bugReportNotes.createdAt));
      return notes;
    }
  }));
  operations.register(defineStaffProtected({ ...policy, id:'bugReports.setStatus', description:'Update the status of an organization bug report.', transports:transport('PATCH','/:id'), input:byId.extend(updateBugReportStatusSchema.shape), version:'1', effects:['Update report status','Record audit event'],
    choices:()=>({status:STATUS_VALUES}),
    authorize: async (actor,{id},tx)=>{await report(actor,id,tx);},
    async preview(actor,{id,status},tx) { const row=await report(actor,id,tx); return {summary:'Change status of '+row.referenceNumber,details:{report:row,status},revision:JSON.stringify(row)}; },
    async execute(actor,{id,status},tx) { const orgId=actor.organizationId, userId=actor.userId, email=actor.email ?? ''; const existing=await report(actor,id,tx);
      const [updated] = await tx
        .update(bugReports)
        .set({ status })
        .where(and(eq(bugReports.orgId, orgId), eq(bugReports.id, id)))
        .returning({ id: bugReports.id, status: bugReports.status });
        await tx.insert(auditLogs).values({
          organizationId: orgId,
          userId: userId ?? undefined,
          userName: email,
          actionType: "UPDATE",
          entityType: "bug_report",
          entityId: id,
          entityName: existing.title,
          description: `Bug report status updated to '${status}': ${existing.referenceNumber} ${existing.title}`,
          ipAddress: actor.ipAddress ?? null,
          userAgent: actor.userAgent ?? "",
          newValues: { status, referenceNumber: existing.referenceNumber },
        });
      return updated;
    }
  }));
  operations.register(defineStaffProtected({ ...policy, id:'bugReports.addNote', description:'Add an internal note to an organization bug report.', transports:transport('POST','/:id/notes'), input:byId.extend(createNoteSchema.shape), version:'1', effects:['Append internal note','Record audit event'],
    authorize: async (actor,{id},tx)=>{await report(actor,id,tx);},
    async preview(actor,{id,note},tx) { const row=await report(actor,id,tx); return {summary:'Add note to '+row.referenceNumber,details:{report:row,note},revision:JSON.stringify(row)}; },
    async execute(actor,{id,note},tx) { const orgId=actor.organizationId, userId=actor.userId, email=actor.email ?? ''; const existing=await report(actor,id,tx);
      const [created] = await tx
        .insert(bugReportNotes)
        .values({
          bugReportId:     id,
          orgId,
          createdByUserId: userId,
          createdByEmail:  email,
          note,
        })
        .returning();
        await tx.insert(auditLogs).values({
          organizationId: orgId,
          userId: userId ?? undefined,
          userName: email,
          actionType: "CREATE",
          entityType: "bug_report_note",
          entityId: created.id,
          entityName: `Note on bug report ${existing.referenceNumber}`,
          description: `Internal note added to bug report ${existing.referenceNumber}`,
          ipAddress: actor.ipAddress ?? null,
          userAgent: actor.userAgent ?? "",
        });
      return created;
    }
  }));

  // ── Serve locally stored screenshots (dev only) ─────────────────────────────
  router.get("/screenshot/file/:bugReportId/:filename", isAuthenticated, tenantContext, requireOrgAdmin, async (req: Request, res: Response) => {
    const { bugReportId, filename } = req.params;

    // Basic path sanitisation
    if (!/^[a-zA-Z0-9_.-]+$/.test(filename) || !/^[a-zA-Z0-9_.-]+$/.test(bugReportId)) {
      return res.status(400).json({ success: false, message: "Invalid path" });
    }

    const filePath = scopedLocalScreenshot(`local:bug-screenshots/${bugReportId}/${filename}`,getRequestOrganizationId(req));
    if(!filePath)return res.sendStatus(404);
    try {
      const bytes=await fs.readFile(filePath);
      const ext=imageExtension(bytes);
      if(!ext || bytes.length>MAX_SCREENSHOT_BYTES)return res.sendStatus(404);
      res.set({'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'}).type(ext).send(bytes);
    } catch {
      res.status(404).json({ success: false, message: "Not found" });
    }
  });

  // ── POST /screenshot ─────────────────────────────────────────────────────────
  /**
   * Upload screenshot images (up to 5). Returns screenshot metadata and legacy paths.
   * Accepts multipart/form-data with "screenshots" file field(s).
   */
  router.post("/screenshot", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    const contentType = req.headers["content-type"] ?? "";
    if (!contentType.includes("multipart/form-data")) {
      return res.status(400).json({ success: false, message: "Expected multipart/form-data" });
    }

    let resolved = false;
    const respond = (status: number, body: object) => {
      if (!resolved) {
        resolved = true;
        res.status(status).json(body);
      }
    };

    try {
      const bb = BusBoy({ headers: req.headers, limits: { files: MAX_SCREENSHOTS + 1, fileSize: MAX_SCREENSHOT_BYTES + 1 } });

      const uploadedAttachments: BugReportScreenshotAttachment[] = [];
      const uploadErrors: string[] = [];
      let filesProcessed = 0;
      let totalFiles = 0;
      let totalUploadBytes = 0;
      let totalSizeExceeded = false;

      bb.on("file", async (fieldname, file, info) => {
        const { filename, mimeType } = info;
        totalFiles++;
        const displayOrder = totalFiles - 1;

        if (fieldname !== "screenshots") {
          file.resume();
          uploadErrors.push(`File ${filename}: Use the 'screenshots' field.`);
          filesProcessed++;
          return;
        }

        if (totalFiles > MAX_SCREENSHOTS) {
          file.resume();
          uploadErrors.push(`You can attach up to ${MAX_SCREENSHOTS} screenshots per bug report.`);
          filesProcessed++;
          return;
        }

        if (!ALLOWED_MIME_TYPES.has(mimeType)) {
          file.resume(); // drain
          uploadErrors.push(`File ${filename}: Only image files are allowed.`);
          filesProcessed++;
          return;
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let tooLarge = false;

        file.on("data", (chunk: Buffer) => {
          totalBytes += chunk.length;
          totalUploadBytes += chunk.length;
          if (totalBytes > MAX_SCREENSHOT_BYTES) {
            tooLarge = true;
            file.destroy();
          } else if (totalUploadBytes > MAX_TOTAL_SCREENSHOT_BYTES) {
            totalSizeExceeded = true;
            file.destroy();
          } else {
            chunks.push(chunk);
          }
        });

        file.on("limit", () => {
          tooLarge = true;
        });

        file.on("close", async () => {
          if (tooLarge) {
            uploadErrors.push(`File ${filename}: Each screenshot must be 10 MB or smaller.`);
            filesProcessed++;
            return;
          }

          if (totalSizeExceeded) {
            uploadErrors.push(`Screenshot attachments exceed the 25 MB total limit.`);
            filesProcessed++;
            return;
          }

          try {
            const buffer = Buffer.concat(chunks);
            const ext = path.extname(filename || "") || extensionForMime(mimeType);
            // Use temp ID for pre-create uploads (will be organized by bug report ID later)
            const tempId = `temp-${randomUUID()}`;
            const storagePath = await storeScreenshot(tempId, buffer, mimeType, ext, req);
            uploadedAttachments.push({
              filename: sanitizeFilename(filename, `screenshot-${displayOrder + 1}${ext}`),
              mimeType,
              size: buffer.length,
              storagePath,
              displayOrder,
            });
          } catch (err) {
            console.error("[BugReports] Screenshot upload failed:", err);
            uploadErrors.push(`File ${filename}: Upload failed.`);
          }
          filesProcessed++;
        });

        file.on("error", (err: Error) => {
          console.error("[BugReports] File stream error:", err);
          uploadErrors.push(`File ${filename}: Read error.`);
          filesProcessed++;
        });
      });

      bb.on("filesLimit", () => {
        uploadErrors.push(`You can attach up to ${MAX_SCREENSHOTS} screenshots per bug report.`);
      });

      bb.on("finish", () => {
        // Wait for all file processing to complete
        const checkComplete = setInterval(() => {
          if (filesProcessed >= totalFiles && !resolved) {
            clearInterval(checkComplete);
            const orderedAttachments = uploadedAttachments
              .sort((a, b) => a.displayOrder - b.displayOrder)
              .map((attachment, index) => ({ ...attachment, displayOrder: index }));
            const screenshotUrls = orderedAttachments.map((attachment) => attachment.storagePath);

            if (orderedAttachments.length === 0 && uploadErrors.length === 0) {
              respond(400, { success: false, message: "No files provided. Include 'screenshots' field(s)." });
            } else if (orderedAttachments.length > 0 && uploadErrors.length === 0) {
              respond(200, { success: true, screenshotUrls, screenshotAttachments: orderedAttachments });
            } else if (orderedAttachments.length > 0) {
              respond(400, {
                success: false,
                message: "Some screenshots could not be uploaded. Please fix the attachment errors and try again.",
                screenshotUrls,
                screenshotAttachments: orderedAttachments,
                errors: uploadErrors,
              });
            } else {
              respond(400, { success: false, message: "All uploads failed.", errors: uploadErrors });
            }
          }
        }, 50);
      });

      bb.on("error", (err: Error) => {
        console.error("[BugReports] Busboy error:", err);
        respond(400, { success: false, message: "Failed to parse multipart form." });
      });

      req.pipe(bb);
    } catch (err) {
      console.error("[BugReports] Screenshot endpoint error:", err);
      respond(500, { success: false, message: "Internal error." });
    }
  });

  // ── POST / (create bug report) ────────────────────────────────────────────────
  router.post("/", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    const parse = createBugReportSchema.safeParse(req.body);
    if (!parse.success) {
      return res.status(400).json({
        success: false,
        message: "Validation failed",
        errors: parse.error.flatten().fieldErrors,
      });
    }

    const { type, title, description, severity, url, screenWidth, screenHeight, screenshotUrl, screenshotUrls, screenshotAttachments, metadata } = parse.data;

    const orgId = getRequestOrganizationId(req);
    const userId = getUserId(req.user) ?? null;
    const email = getUserEmail(req.user);
    const userAgent = (req.get("user-agent") ?? "").slice(0, 1024);

    const normalizedScreenshots = normalizeScreenshotAttachments({ screenshotUrl, screenshotUrls, screenshotAttachments });
    if (normalizedScreenshots.errors.length > 0) {
      return res.status(400).json({
        success: false,
        message: "Screenshot attachment validation failed.",
        errors: { screenshots: normalizedScreenshots.errors },
      });
    }

    try {
      const [org] = await db
        .select({ id: organizations.id, name: organizations.name, slug: organizations.slug })
        .from(organizations)
        .where(eq(organizations.id, orgId))
        .limit(1);

      const authUser = req.user as any;
      const userName = [authUser?.firstName, authUser?.lastName].filter(Boolean).join(" ").trim();
      const finalMetadata = {
        ...((metadata as Record<string, unknown>) ?? {}),
        autoContextServer: {
          capturedAt: new Date().toISOString(),
          currentPageUrl: url,
          browserUserAgent: userAgent,
          user: {
            id: userId,
            name: userName || email || null,
            email: email || null,
          },
          organization: {
            id: org?.id ?? orgId,
            name: org?.name ?? null,
            slug: org?.slug ?? null,
          },
        },
      };

      const [created] = await db
        .insert(bugReports)
        .values({
          orgId,
          createdByUserId: userId,
          createdByEmail: email,
          type,
          title,
          description,
          severity,
          url,
          userAgent,
          screenWidth: screenWidth ?? null,
          screenHeight: screenHeight ?? null,
          screenshotUrl: normalizedScreenshots.legacyUrl,
          screenshotUrls: normalizedScreenshots.paths,
          screenshotAttachments: normalizedScreenshots.attachments,
          status: "open",
          metadata: finalMetadata,
        })
        .returning({ id: bugReports.id, referenceNumber: bugReports.referenceNumber });

      // Org-scoped audit log
      try {
        await db.insert(auditLogs).values({
          organizationId: orgId,
          userId: userId ?? undefined,
          userName: email,
          actionType: "CREATE",
          entityType: "bug_report",
          entityId: created.id,
          entityName: title,
          description: `Feedback submitted: ${created.referenceNumber} [${type}] [${severity}] ${title}`,
          ipAddress: req.ip ?? null,
          userAgent,
          newValues: { type, referenceNumber: created.referenceNumber },
        });
      } catch (auditErr) {
        console.error("[BugReports] Audit log failed:", auditErr);
      }

      return res.status(201).json({ success: true, data: { id: created.id, referenceNumber: created.referenceNumber }, message: "Bug report created." });
    } catch (err) {
      console.error("[BugReports] Create failed:", err);
      return res.status(500).json({ success: false, message: "Failed to create bug report." });
    }
  });

  // ── GET / (list — admin only) ─────────────────────────────────────────────────
  router.get("/", isAuthenticated, tenantContext, requireOrgAdmin, async (req: Request, res: Response) => {
    const parseQ = listBugReportsQuerySchema.safeParse(req.query);
    if (!parseQ.success) {
      return res.status(400).json({ success: false, message: "Invalid query parameters." });
    }

    try {
      const {rows,nextCursor} = await operations.read('bugReports.list',{...staffActorFromRequest(req),email:getUserEmail(req.user)},parseQ.data) as {rows:unknown[];nextCursor:string|null};

      return res.json({ success: true, data: rows, message: "Bug reports fetched.", nextCursor });
    } catch (err) {
      if (err instanceof StaffOperationError) return res.status(err.status).json({success:false,message:err.message});
      console.error("[BugReports] List failed:", err);
      return res.status(500).json({ success: false, message: "Failed to fetch bug reports." });
    }
  });

  const packageDelivery=supportFileDelivery<NonNullable<Awaited<ReturnType<typeof readSharedBugReport>>>>();
  const fileInput=z.object({id:z.string().regex(/^[A-Za-z0-9_-]+$/)}).strict();
  const reportPackage=defineStaffRead({...policy,id:'bugReports.package',description:'Open the authenticated bug report ZIP, including available screenshot files.',input:fileInput,transports:transport('GET','/:id/report-package'),
    async read(actor,{id}){const shared=await readSharedBugReport(actor.organizationId,{id});if(!shared)throw new StaffOperationError(404,'Bug report not found.');return packageDelivery.prepare(`/api/bug-reports/${id}/report-package`,shared);}});
  operations.register(reportPackage);

  // The text and package share the same org-scoped, admin-only source data.
  router.get("/:id/share-text", isAuthenticated, tenantContext, requireOrgAdmin, async (req: Request, res: Response) => {
    try {
      const text=await operations.read('bugReports.shareText',{...staffActorFromRequest(req),email:getUserEmail(req.user)},{id:req.params.id});
      res.set("Cache-Control", "private, no-store");
      return res.type('text/plain; charset=utf-8').send(text);
    } catch (err) {
      if (err instanceof StaffOperationError) return res.status(err.status).json({success:false,message:err.message});
      console.error("[BugReports] Share text failed:", err);
      return res.status(500).json({ success: false, message: "Failed to prepare bug report." });
    }
  });

  router.get("/:id/report-package", isAuthenticated, tenantContext, requireOrgAdmin, async (req: Request, res: Response) => {
    try {
      const shared=packageDelivery.take(await operations.read(reportPackage.id,staffActorFromRequest(req),{id:req.params.id}));

      // Resolve and validate every image before streaming, so storage errors can be
      // reported in the package rather than producing a broken partial download.
      const images: Array<{ name: string; bytes: Buffer }> = [];
      const unavailable: string[] = [];
      let totalBytes = 0;
      for (let index = 0; index < shared.attachments.length; index++) {
        const attachment = shared.attachments[index];
        try {
          let bytes: Buffer;
          if (attachment.storagePath.startsWith("local:")) {
            const localPath = scopedLocalScreenshot(attachment.storagePath,shared.orgId);
            if (!localPath) throw new Error("Invalid local screenshot path");
            bytes = await fs.readFile(localPath);
          } else {
            const objectPath = safeScreenshotObjectPath(
              attachment.storagePath,
              shared.orgId,
              BUG_REPORT_SCREENSHOT_BUCKET,
              process.env.SUPABASE_URL,
            );
            if (!objectPath || !isSupabaseConfigured()) throw new Error("Screenshot storage is unavailable or outside the current organization");
            const { SupabaseStorageService } = await import("../supabaseStorage");
            bytes = await new SupabaseStorageService(BUG_REPORT_SCREENSHOT_BUCKET).downloadFile(objectPath);
          }
          const extension = imageExtension(bytes);
          if (!extension || bytes.length > MAX_SCREENSHOT_BYTES || totalBytes + bytes.length > MAX_TOTAL_SCREENSHOT_BYTES) {
            throw new Error("Unsupported or oversized screenshot");
          }
          totalBytes += bytes.length;
          images.push({ name: packageScreenshotName(index, extension), bytes });
        } catch (err) {
          console.warn("[BugReports] Screenshot excluded from report package:", { reportId: req.params.id, index, reason: err instanceof Error ? err.message : "unknown" });
          unavailable.push(`Screenshot ${index + 1} was unavailable or invalid.`);
        }
      }

      const archive = archiver("zip", { zlib: { level: 6 } });
      archive.on("error", (err) => {
        console.error("[BugReports] Report package archive failed:", err);
        res.destroy(err);
      });
      res.set("Cache-Control", "private, no-store");
      res.set("Access-Control-Expose-Headers", "Content-Disposition, X-Report-Screenshots-Included, X-Report-Screenshots-Unavailable");
      res.set("X-Report-Screenshots-Included", String(images.length));
      res.set("X-Report-Screenshots-Unavailable", String(unavailable.length));
      const safeReference = shared.report.referenceNumber.replace(/[^a-zA-Z0-9_-]/g, "-");
      res.attachment(`titanos-bug-report-${safeReference}.zip`);
      archive.pipe(res);
      archive.append(shared.text, { name: "report.txt" });
      for (const image of images) archive.append(image.bytes, { name: image.name });
      if (unavailable.length) {
        archive.append(`The following stored screenshots could not be included:\n${unavailable.join("\n")}\n`, { name: "unavailable-screenshots.txt" });
      }
      await archive.finalize();
    } catch (err) {
      if(err instanceof StaffOperationError)return res.status(err.status).json({success:false,message:err.message});
      console.error("[BugReports] Report package failed:", err);
      if (!res.headersSent) return res.status(500).json({ success: false, message: "Failed to prepare report package." });
      res.destroy(err instanceof Error ? err : new Error("Report package failed"));
    }
  });

  // ── GET /:id (detail — admin only) ───────────────────────────────────────────
  router.get("/:id", isAuthenticated, tenantContext, requireOrgAdmin, async (req: Request, res: Response) => {
    try {
      const row=await operations.read('bugReports.detail',{...staffActorFromRequest(req),email:getUserEmail(req.user)},{id:req.params.id});
      return res.json({success:true,data:row});
    } catch (err) {
      if (err instanceof StaffOperationError) return res.status(err.status).json({success:false,message:err.message});
      console.error("[BugReports] Get by ID failed:", err);
      return res.status(500).json({ success: false, message: "Failed to fetch bug report." });
    }
  });

  async function reportScreenshots(orgId:string,id:string){
    const [row]=await db.select({screenshotAttachments:bugReports.screenshotAttachments,screenshotUrls:bugReports.screenshotUrls,screenshotUrl:bugReports.screenshotUrl}).from(bugReports).where(and(eq(bugReports.orgId,orgId),eq(bugReports.id,id))).limit(1);
    if(!row)throw new StaffOperationError(404,'Bug report not found.');
    return visibleScreenshots(row,orgId);
  }
  function visibleScreenshots(row:Pick<typeof bugReports.$inferSelect,'screenshotAttachments'|'screenshotUrls'|'screenshotUrl'>,orgId:string){
    const list=row.screenshotAttachments?.length?row.screenshotAttachments:(row.screenshotUrls?.length?row.screenshotUrls:row.screenshotUrl?[row.screenshotUrl]:[]).map(attachmentFromLegacyPath);
    return list.slice().sort((a,b)=>a.displayOrder-b.displayOrder).filter(a=>scopedLocalScreenshot(a.storagePath,orgId)||safeScreenshotObjectPath(a.storagePath,orgId,BUG_REPORT_SCREENSHOT_BUCKET,process.env.SUPABASE_URL));
  }
  function screenshotDescriptor(id:string,a:BugReportScreenshotAttachment,index:number){
    const url='/api/bug-reports/'+encodeURIComponent(id)+'/screenshots/'+index;
    return {url,path:url,storagePath:url,filename:sanitizeFilename(a.filename.split(/[?#]/)[0],`screenshot-${index+1}`),mimeType:ALLOWED_MIME_TYPES.has(a.mimeType)?a.mimeType:'image/*',displayOrder:a.displayOrder,size:a.size};
  }
  const screens=defineStaffRead({...policy,id:'bugReports.screenshots',description:'List authenticated screenshot files without exposing storage locations.',input:fileInput,transports:transport('GET','/:id/screenshot-urls'),
    async read(actor,{id}){return (await reportScreenshots(actor.organizationId,id)).map((a,i)=>screenshotDescriptor(id,a,i));}});
  const image=supportFileDelivery<{storagePath:string;orgId:string}>();
  const screen=defineStaffRead({...policy,id:'bugReports.screenshotFile',description:'Open one authenticated report screenshot.',input:fileInput.extend({index:z.number().int().min(0).max(4)}),transports:transport('GET','/:id/screenshots/:index'),
    async read(actor,{id,index}){const item=(await reportScreenshots(actor.organizationId,id))[index];if(!item)throw new StaffOperationError(404,'Screenshot unavailable.');return image.prepare('/api/bug-reports/'+id+'/screenshots/'+index,{storagePath:item.storagePath,orgId:actor.organizationId});}});
  operations.register(screens);operations.register(screen);
  router.get('/:id/screenshot-urls',isAuthenticated,tenantContext,requireOrgAdmin,async(req,res)=>{
    try{return res.set('Cache-Control','private, no-store').json({success:true,data:await operations.read(screens.id,staffActorFromRequest(req),{id:req.params.id})});}
    catch(err){return res.status(err instanceof StaffOperationError?err.status:500).json({success:false,message:'Screenshots unavailable.'});}
  });
  router.get('/:id/screenshots/:index',isAuthenticated,tenantContext,requireOrgAdmin,async(req,res)=>{
    try{const {storagePath,orgId}=image.take(await operations.read(screen.id,staffActorFromRequest(req),{id:req.params.id,index:Number(req.params.index)}));
      const local=scopedLocalScreenshot(storagePath,orgId),object=safeScreenshotObjectPath(storagePath,orgId,BUG_REPORT_SCREENSHOT_BUCKET,process.env.SUPABASE_URL);
      if(!local&&(!object||!isSupabaseConfigured()))return res.sendStatus(404);
      const bytes=local?await fs.readFile(local):await new (await import('../supabaseStorage')).SupabaseStorageService(BUG_REPORT_SCREENSHOT_BUCKET).downloadFile(object!);
      const ext=imageExtension(bytes);if(!ext||bytes.length>MAX_SCREENSHOT_BYTES)return res.sendStatus(404);
      return res.set({'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'}).type(ext).send(bytes);
    }catch(err){return res.status(err instanceof StaffOperationError?err.status:404).json({success:false,message:'Screenshot unavailable.'});}
  });

  // ── PATCH /:id (update status — admin only) ──────────────────────────────────
  router.patch("/:id", isAuthenticated, tenantContext, requireOrgAdmin, async (req: Request, res: Response) => {
    const parse = updateBugReportStatusSchema.safeParse(req.body);
    if (!parse.success) {
      return res.status(400).json({
        success: false,
        message: "Validation failed",
        errors: parse.error.flatten().fieldErrors,
      });
    }

    try {
      const updated=await db.transaction(tx=>operations.execute('bugReports.setStatus',{...staffActorFromRequest(req),email:getUserEmail(req.user)},{...parse.data,id:req.params.id},tx));
      return res.json({success:true,data:updated,message:'Bug report status updated.'});
    } catch (err) {
      if (err instanceof StaffOperationError) return res.status(err.status).json({success:false,message:err.message});
      console.error("[BugReports] Status update failed:", err);
      return res.status(500).json({ success: false, message: "Failed to update status." });
    }
  });

  // ── POST /:id/notes (add note — admin only) ───────────────────────────────────
  router.post("/:id/notes", isAuthenticated, tenantContext, requireOrgAdmin, async (req: Request, res: Response) => {
    const parse = createNoteSchema.safeParse(req.body);
    if (!parse.success) {
      return res.status(400).json({
        success: false,
        message: "Validation failed",
        errors: parse.error.flatten().fieldErrors,
      });
    }

    try {
      const created=await db.transaction(tx=>operations.execute('bugReports.addNote',{...staffActorFromRequest(req),email:getUserEmail(req.user)},{...parse.data,id:req.params.id},tx));
      return res.status(201).json({success:true,data:created});
    } catch (err) {
      if (err instanceof StaffOperationError) return res.status(err.status).json({success:false,message:err.message});
      console.error("[BugReports] Add note failed:", err);
      return res.status(500).json({ success: false, message: "Failed to add note." });
    }
  });

  // ── GET /:id/notes (list notes — admin only) ──────────────────────────────────
  router.get("/:id/notes", isAuthenticated, tenantContext, requireOrgAdmin, async (req: Request, res: Response) => {
    try {
      const notes=await operations.read('bugReports.notes',{...staffActorFromRequest(req),email:getUserEmail(req.user)},{id:req.params.id});
      return res.json({ success: true, data: notes });
    } catch (err) {
      if (err instanceof StaffOperationError) return res.status(err.status).json({success:false,message:err.message});
      console.error("[BugReports] List notes failed:", err);
      return res.status(500).json({ success: false, message: "Failed to fetch notes." });
    }
  });

  // Mount under /api/bug-reports
  app.use("/api/bug-reports", router);
}
