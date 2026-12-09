import { Router, type Express, type Request, type RequestHandler, type Response } from "express";
import rateLimit from "express-rate-limit";
import { AssistantReportsRepository } from "../storage/assistantReports.repo";
import { db } from '../db';
import { staffActorFromRequest, staffOperationsFor, StaffOperationError } from '../operations';
import { savedReportOperations, ReportAccessError } from '../services/savedReportOperations';
import { takeStaffLinkDelivery } from '../operations/staffLinkDelivery';
import { ReportSharingService } from "../services/assistant/reportSharingService";
import { releasedRowAnalysis } from '../services/reporting/releasedRowOperation';
import { reportDefinitionSchema } from '@shared/aiReportingContracts';
import { customerHistoryReport } from '../services/reporting/customerHistory';

function isOrganizationReportManager(req: Request): boolean {
  const role = String(req.orgRole ?? "").toLowerCase();
  return role === "owner" || role === "admin";
}

function publicHeaders(res: Response): void {
  res.set({
    "Cache-Control": "no-store, private",
    "X-Robots-Tag": "noindex, nofollow, noarchive",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Content-Security-Policy": "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  });
}

/** Saved reports are internal artifacts. Public rendering intentionally lives
 * in a separate unauthenticated route with a token-hash lookup only. */
export function registerAiReportsRoutes(
  app: Express,
  middleware: { isAuthenticated: RequestHandler; tenantContext: RequestHandler },
  dependencies: { repository?: AssistantReportsRepository; sharingService?: ReportSharingService } = {},
): void {
  const repository = dependencies.repository ?? new AssistantReportsRepository();
  const sharingService = dependencies.sharingService ?? new ReportSharingService({ repository });
  const internal = Router();
  const operations = staffOperationsFor(app);
  const saved = savedReportOperations(repository);
  for (const op of Object.values(saved)) operations.register(op);
  operations.register(releasedRowAnalysis);
  const history = customerHistoryReport();
  operations.register(history);
  const operationError = (error: unknown, res: Response, code: string, message: string) => {
    if (error instanceof ReportAccessError) return res.status(error.status).json({ success: false, code: error.code, message: error.message });
    if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, code: error.status === 400 ? 'REPORT_INVALID' : 'REPORT_ACCESS_DENIED', message: error.message });
    console.error('[AiReports]', code, error); return res.status(500).json({ success: false, code, message });
  };
  const guarded: RequestHandler[] = [middleware.isAuthenticated, middleware.tenantContext];
  internal.post('/reports/customer-history', ...guarded, async (req, res) => {
    try { const data = await operations.read(history.id, staffActorFromRequest(req), req.body);
      return res.set('Cache-Control', 'private, no-store').json({success: true, data});
    } catch (error) { return operationError(error, res, 'CUSTOMER_HISTORY_FAILED', 'Unable to load customer history.'); }
  });
  const requireManager: RequestHandler = (req, res, next) => isOrganizationReportManager(req)
    ? next()
    : res.status(403).json({ success: false, code: "REPORT_PERMISSION_REQUIRED", message: "Organization Owner or Admin access is required for reports." });
  const targetedBody = (req: Request) => {
    const body = req.body ?? {};
    if (typeof body !== 'object' || Array.isArray(body) || Object.hasOwn(body, 'reportId')) throw new StaffOperationError(400, 'Expected report fields in request body');
    return { ...body, reportId: req.params.reportId };
  };

  internal.get("/ai-reports", ...guarded, requireManager, async (req, res) => {
    try {
      const data = await operations.read(saved.list.id, staffActorFromRequest(req), { archived: req.query.archived === 'true' });
      return res.json({ success: true, data });
    } catch (error) { console.error("[AiReports] list failed", error); return res.status(500).json({ success: false, code: "REPORT_LIST_FAILED", message: "Unable to list reports." }); }
  });

  internal.post("/ai-reports", ...guarded, requireManager, async (req, res) => {
    try {
      const data = await db.transaction(tx => operations.execute(saved.create.id, staffActorFromRequest(req), req.body ?? {}, tx));
      return res.status(201).json({ success: true, data });
    } catch (error) { return operationError(error, res, 'REPORT_CREATE_FAILED', 'Unable to save report.'); }
  });

  internal.get("/ai-reports/:reportId", ...guarded, async (req, res) => {
    try {
      const actor = staffActorFromRequest(req);
      const data = await operations.read(saved.get.id, actor, { reportId: req.params.reportId });
      if (req.query.table !== undefined || req.query.program !== undefined) {
        if (typeof req.query.table !== 'string' || !/^\d{1,3}$/.test(req.query.table) || typeof req.query.program !== 'string' || req.query.program.length > 8192) throw new StaffOperationError(400, 'Select a report table and bounded program.');
        const section = reportDefinitionSchema.parse((data as {definition: unknown}).definition).sections[Number(req.query.table)];
        if (section?.kind !== 'table') throw new StaffOperationError(400, 'Select a report table.');
        let program: unknown;
        try { program = JSON.parse(req.query.program); } catch { throw new StaffOperationError(400, 'Invalid table analysis program.'); }
        const analysis = await operations.read(releasedRowAnalysis.id, { ...actor, releasedDataset: () => section.rows }, {
          dataset: { toolName: saved.get.id, source: 'current_turn' }, purpose: 'Analyze selected saved report table', program,
        });
        return res.set('Cache-Control','private, no-store').json({ success: true, data: analysis });
      }
      return res.json({ success: true, data });
    }
    catch (error) { return operationError(error, res, 'REPORT_GET_FAILED', 'Unable to load report.'); }
  });

  internal.patch("/ai-reports/:reportId", ...guarded, async (req, res) => {
    try {
      const data = await db.transaction(tx => operations.execute(saved.update.id, staffActorFromRequest(req), targetedBody(req), tx));
      return res.json({ success: true, data });
    } catch (error) { return operationError(error, res, 'REPORT_UPDATE_FAILED', 'Unable to update report.'); }
  });

  internal.post("/ai-reports/:reportId/versions", ...guarded, async (req, res) => {
    try {
      const data = await db.transaction(tx => operations.execute(saved.version.id, staffActorFromRequest(req), targetedBody(req), tx));
      return res.status(201).json({ success: true, data });
    } catch (error) { return operationError(error, res, 'REPORT_VERSION_FAILED', 'Unable to create report version.'); }
  });

  internal.post("/ai-reports/:reportId/archive", ...guarded, async (req, res) => {
    try { const data = await db.transaction(tx => operations.execute(saved.archive.id, staffActorFromRequest(req), { reportId: req.params.reportId }, tx)); return res.json({ success: true, data }); }
    catch (error) { return operationError(error, res, 'REPORT_ARCHIVE_FAILED', 'Unable to archive report.'); }
  });

  internal.post("/ai-reports/:reportId/shares", ...guarded, async (req, res) => {
    try {
      const handle = await db.transaction(tx => operations.execute(saved.issue.id, staffActorFromRequest(req), targetedBody(req), tx));
      const data = takeStaffLinkDelivery(handle); if (!data) throw new Error('Missing staff delivery');
      return res.set('Cache-Control', 'private, no-store').status(201).json({ success: true, data });
    } catch (error) {
      if (error instanceof StaffOperationError && !(error instanceof ReportAccessError) && error.status === 400) return res.status(400).json({ success: false, code: 'REPORT_SHARE_INVALID', message: error.message });
      return operationError(error, res, 'REPORT_SHARE_FAILED', 'Unable to create report share link.');
    }
  });

  internal.delete("/ai-reports/:reportId/shares/:shareId", ...guarded, async (req, res) => {
    try { await db.transaction(tx => operations.execute(saved.revoke.id, staffActorFromRequest(req), { reportId: req.params.reportId, shareId: req.params.shareId }, tx)); return res.status(204).end(); }
    catch (error) { return operationError(error, res, 'REPORT_SHARE_REVOKE_FAILED', 'Unable to revoke report share link.'); }
  });

  const publicLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false, message: { success: false, code: "REPORT_UNAVAILABLE", message: "This report is unavailable." } });
  app.get("/api/shared/reports/:token", publicLimiter, async (req, res) => {
    publicHeaders(res);
    try {
      const result = await sharingService.resolvePublic(req.params.token);
      if (result.kind !== "available") return res.status(404).json({ success: false, code: "REPORT_UNAVAILABLE", message: "This report is unavailable." });
      return res.json({ success: true, data: result.report });
    } catch { return res.status(404).json({ success: false, code: "REPORT_UNAVAILABLE", message: "This report is unavailable." }); }
  });
  app.use("/api", internal);
}
