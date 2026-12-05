import type { Express, Request, Response } from "express";
import { z } from "zod";
import { staffActorFromRequest, staffOperationsFor } from '../operations';
import { bindPreviewReads } from '../services/staffPreviewReadAuthority';

import {
  canStartStaffPortalPreview,
  endStaffPortalPreview,
  isStaffPortalPreviewExpired,
  startStaffPortalPreview,
} from "../services/staffPortalPreviewService";

const startPreviewSchema = z.object({
  customerId: z.string().min(1).max(128),
  returnTo: z.string().max(2048).optional().nullable(),
}).strict();

function getStatusCode(error: unknown): number {
  if (error instanceof z.ZodError) return 400;
  const status = (error as any)?.status;
  return typeof status === "number" ? status : 500;
}

function getErrorCode(error: unknown): string | undefined {
  const code = (error as any)?.code;
  return typeof code === "string" ? code : undefined;
}

function getErrorMessage(error: unknown): string {
  if (error instanceof z.ZodError) return 'Invalid portal preview request.';
  return error instanceof Error ? error.message : "Staff portal preview request failed";
}

function sendError(res: Response, error: unknown) {
  const status = getStatusCode(error);
  return res.status(status).json({
    success: false,
    code: getErrorCode(error),
    message: status >= 500 ? "Staff portal preview request failed" : getErrorMessage(error),
  });
}

function requireInternalPreviewActor(req: Request, res: Response): boolean {
  if (!canStartStaffPortalPreview(req.user)) {
    res.status(403).json({
      success: false,
      code: "STAFF_PORTAL_PREVIEW_INTERNAL_ONLY",
      message: "Only internal users can preview a customer portal.",
    });
    return false;
  }
  return true;
}

function requirePreviewSessionOwner(req: Request, res: Response): boolean {
  const preview = req.session.staffPortalPreview;
  if (preview && (preview.actorUserId !== (req.user as {id?:string} | undefined)?.id || preview.organizationId !== req.organizationId)) {
    res.status(403).json({ success: false, code: 'STAFF_PORTAL_PREVIEW_SCOPE_DENIED', message: 'Preview unavailable in this staff session.' });
    return false;
  }
  return true;
}

export function registerStaffPortalPreviewRoutes(
  app: Express,
  middleware: {
    isAuthenticated: any;
    tenantContext: any;
  },
): void {
  const { isAuthenticated, tenantContext } = middleware;

  // A GET only describes where the human can act. POSTs below and portal checkout remain the sole effectful transports.
  for (const action of ['start','end','payment'] as const) {
    app.get(`/api/portal/preview/handoff/${action}`, isAuthenticated, tenantContext, async (req: Request,res: Response) => {
      res.setHeader('Cache-Control','private, no-store');
      try {
        const actor = { ...staffActorFromRequest(req), previewReads: bindPreviewReads(req) };
        const data = await staffOperationsFor(app).read(`portal.preview.${action}_handoff`,actor,req.query);
        return res.json({success:true,data});
      } catch (err) { return sendError(res,err); }
    });
  }

  app.post("/api/portal/preview/start", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!requireInternalPreviewActor(req, res)) return;

      const payload = startPreviewSchema.parse(req.body ?? {});
      const user = req.user as any;
      const organizationId = req.organizationId;
      if (!user?.id || !organizationId) {
        return res.status(403).json({
          success: false,
          code: "STAFF_PORTAL_PREVIEW_CONTEXT_REQUIRED",
          message: "Organization context is required to start portal preview.",
        });
      }

      const preview = await startStaffPortalPreview({
        req,
        actorUserId: user.id,
        organizationId,
        customerId: payload.customerId,
        returnTo: payload.returnTo,
      });

      return res.json({
        success: true,
        data: {
          preview,
          redirectTo: "/portal?preview=1",
        },
      });
    } catch (error) {
      console.error("[StaffPortalPreview] start failed", error);
      return sendError(res, error);
    }
  });

  app.get("/api/portal/preview/session", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      res.setHeader('Cache-Control', 'private, no-store');
      if (!requireInternalPreviewActor(req, res) || !requirePreviewSessionOwner(req, res)) return;

      const preview = req.session.staffPortalPreview ?? null;
      if (!preview) {
        return res.json({ success: true, data: null });
      }

      if (isStaffPortalPreviewExpired(preview)) {
        await endStaffPortalPreview(req, "STAFF_PORTAL_PREVIEW_EXPIRED");
        return res.status(403).json({
          success: false,
          code: "STAFF_PORTAL_PREVIEW_EXPIRED",
          message: "Staff portal preview has expired.",
        });
      }

      return res.json({ success: true, data: preview });
    } catch (error) {
      console.error("[StaffPortalPreview] session failed", error);
      return sendError(res, error);
    }
  });

  app.post("/api/portal/preview/end", isAuthenticated, tenantContext, async (req: Request, res: Response) => {
    try {
      if (!requireInternalPreviewActor(req, res) || !requirePreviewSessionOwner(req, res)) return;

      const preview = await endStaffPortalPreview(req, "STAFF_PORTAL_PREVIEW_ENDED");
      return res.json({
        success: true,
        data: {
          returnTo: preview?.returnTo ?? "/customers",
        },
      });
    } catch (error) {
      console.error("[StaffPortalPreview] end failed", error);
      return sendError(res, error);
    }
  });
}
