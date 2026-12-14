import type { Express } from "express";
import { getRequestOrganizationId } from "../tenantContext";
import type { DailyProductionReportView } from "@shared/dailyProductionReport";
import { staffActorFromRequest, staffOperationsFor } from '../operations';
import { productionReport, productionPdf, dailyView } from '../services/reportOperations';

type DailyProductionPdfDependencies = {
  getReport: (organizationId: string) => Promise<any>;
  generatePdf: (report: any, view: DailyProductionReportView) => Promise<Uint8Array>;
  buildFilename: (organizationName: string, asOf: string) => string;
};

async function loadDailyProductionPdfDependencies(): Promise<DailyProductionPdfDependencies> {
  const [reportService, pdf] = await Promise.all([
    import("../services/dailyProductionReport"),
    import("../lib/dailyProductionReportPdf"),
  ]);
  return {
    getReport: reportService.getDailyProductionReport,
    generatePdf: pdf.generateDailyProductionReportPdfBytes,
    buildFilename: pdf.buildDailyProductionReportPdfFilename,
  };
}

export function createDailyProductionPdfHandler(
  loadDependencies: () => Promise<DailyProductionPdfDependencies> = loadDailyProductionPdfDependencies,
) {
  return async (req: any, res: any) => {
    try {
      const view = req.query?.view;
      if (!pdfViewIsValid(view)) {
        return res.status(400).json({ success: false, error: "Invalid Daily Production report view" });
      }
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) {
        return res.status(500).json({ success: false, error: "Missing organization context" });
      }
      const { getReport, generatePdf, buildFilename } = await loadDependencies();
      const report = await getReport(organizationId);
      const pdfBytes = await generatePdf(report, view);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Disposition", `inline; filename="${buildFilename(report.organizationName, report.asOf)}"`);
      return res.status(200).send(Buffer.from(pdfBytes));
    } catch (error) {
      console.error("[DailyProductionReportPdf] Failed to generate PDF:", error);
      return res.status(500).json({ success: false, error: "Failed to generate the Daily Production List PDF" });
    }
  };
}

function pdfViewIsValid(value: unknown): value is DailyProductionReportView {
  return dailyView.safeParse(value).success;
}

export function registerDailyProductionReportRoutes(
  app: Express,
  middleware: { isAuthenticated: any; tenantContext: any },
): void {
  const { isAuthenticated, tenantContext } = middleware;
  const operations = staffOperationsFor(app);
  operations.register(productionReport);
  operations.register(productionPdf);

  app.get("/api/reports/daily-production", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const actor = staffActorFromRequest(req);
      const data = await operations.read(productionReport.id, actor, {});
      return res.json({ success: true, data, canEditOrderFields: actor.permissions.includes('assistant.orders.update_editable') });
    } catch (error) {
      console.error("[DailyProductionReport] Failed to build report:", error);
      return res.status(500).json({ success: false, error: "Failed to build the Daily Production List" });
    }
  });

  // Keep report/PDF dependencies behind this authenticated request boundary so a
  // report-generation error can never affect application startup or login.
  const renderPdf = createDailyProductionPdfHandler();
  app.get("/api/reports/daily-production/pdf", isAuthenticated, tenantContext, async (req, res, next) => {
    if (!pdfViewIsValid(req.query.view)) return res.status(400).json({ success: false, error: 'Invalid Daily Production report view' });
    try {
      await operations.read(productionPdf.id, staffActorFromRequest(req), { view: req.query.view });
      return await renderPdf(req, res);
    } catch (error) { next(error); }
  });
}
