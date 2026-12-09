import type { Express } from 'express';
import { staffActorFromRequest, staffOperationsFor } from '../operations';
import { arReport, arExport, arExportQuery, filteredReceivables, nativeArQuery } from '../services/reportOperations';
import { buildCsv } from '@shared/csv';
import { buildSimpleXlsx } from '../lib/simpleXlsx';

const headers = ['Customer', 'Contact', 'Invoice Number', 'Order Number', 'Job Name', 'PO Number', 'Issue Date', 'Due Date', 'Days Past Due', 'Aging Bucket', 'Invoice Status', 'Approval Status', 'Send Status', 'Terms', 'Total', 'Paid', 'Balance', 'Last Sent', 'QB Sync Status'];

function reportRow(row: any) { return [row.customerName, row.contactName, row.invoiceNumber, row.orderNumber, row.jobName, row.purchaseOrderNumber, row.issueDate, row.dueDate, row.daysPastDue, row.agingBucket, row.invoiceStatus, row.approvalStatus, row.sendStatus, row.terms, row.totalCents / 100, row.paidCents / 100, row.remainingCents / 100, row.lastSentAt, row.qbSyncStatus]; }

export function registerAccountsReceivableReportRoutes(app: Express, middleware: { isAuthenticated: any; tenantContext: any }): void {
  const operations = staffOperationsFor(app);
  operations.register(arReport);
  operations.register(arExport);
  app.get('/api/reports/accounts-receivable', middleware.isAuthenticated, middleware.tenantContext, async (req: any, res) => {
    try {
      const data = await operations.read(arReport.id, staffActorFromRequest(req), nativeArQuery(req.query, true));
      return res.json({ success: true, data });
    } catch (error) { console.error('[AccountsReceivableReport] Failed:', error); return res.status(500).json({ success: false, error: 'Failed to build Accounts Receivable report' }); }
  });

  app.get('/api/reports/accounts-receivable/export/:format', middleware.isAuthenticated, middleware.tenantContext, async (req: any, res) => {
    try {
      if (!['csv', 'xlsx'].includes(req.params.format)) return res.status(400).json({ success: false, error: 'Export format must be csv or xlsx' });
      const actor = staffActorFromRequest(req);
      const { format, ...query } = arExportQuery.parse({ ...nativeArQuery(req.query, false), format: req.params.format });
      await operations.read(arExport.id, actor, { ...query, format });
      const report = await filteredReceivables(actor.organizationId, query);
      const filename = `accounts-receivable-${report.asOf}`;
      if (req.params.format === 'csv') {
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}.csv"`);
        return res.send(buildCsv([headers, ...report.rows.map(reportRow), ['Totals', '', '', '', '', '', '', '', '', '', '', '', '', '', report.rows.reduce((sum, row) => sum + row.totalCents, 0) / 100, report.rows.reduce((sum, row) => sum + row.paidCents, 0) / 100, report.summary.totalOutstandingCents / 100]]));
      }
      if (req.params.format === 'xlsx') {
        const workbook = buildSimpleXlsx({ sheetName: 'Accounts Receivable', title: 'Accounts Receivable — Outstanding Invoices', generatedAt: new Date().toISOString(), filterSummary: JSON.stringify(report.filters), headers, rows: report.rows.map(reportRow), totals: ['Totals', '', '', '', '', '', '', '', '', '', '', '', '', '', report.rows.reduce((sum, row) => sum + row.totalCents, 0) / 100, report.rows.reduce((sum, row) => sum + row.paidCents, 0) / 100, report.summary.totalOutstandingCents / 100] });
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}.xlsx"`);
        return res.send(workbook);
      }
      return res.status(400).json({ success: false, error: 'Export format must be csv or xlsx' });
    } catch (error) { console.error('[AccountsReceivableReport] Export failed:', error); return res.status(500).json({ success: false, error: 'Failed to export Accounts Receivable report' }); }
  });
}
