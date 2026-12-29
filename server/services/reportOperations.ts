import { z } from 'zod';
import { defineStaffRead, type StaffOperationActor } from '../operations';
import type { AccountsReceivableFilters } from './accountsReceivableReport';

// tenantContext authenticates the organization for the native endpoints; neither
// A/R nor Daily Production has an additional finance/manager permission gate.
export const tenantStaff = (actor: StaffOperationActor) => Boolean(actor.organizationId && actor.userId && actor.organizationRole);
const scoped = { available: tenantStaff, authorize: () => {} };

const field = z.string().optional();
const quantity = z.union([z.string(), z.number()]).optional();
const filters = z.object({ customerId: field, agingBucket: field, invoiceStatus: field, sendStatus: field, jobStatus: field,
  overdue: z.union([z.string(), z.boolean()]).optional(), sortBy: field, sortDir: field }).strict();
export const arQuery = filters.extend({ page: quantity, pageSize: quantity });
export const arExportQuery = filters.extend({ format: z.enum(['csv', 'xlsx']) });
export const dailyView = z.enum(['overview', 'roll', 'flatbed', 'fulfillment']);

/** Express can supply arrays and nested objects. Historically only string filters are used. */
export function nativeArQuery(query: Record<string, unknown>, paging: boolean) {
  const keys = Object.keys(paging ? arQuery.shape : filters.shape);
  return Object.fromEntries(keys.filter(key => typeof query[key] === 'string').map(key => [key, query[key]]));
}

export async function filteredReceivables(organizationId: string, input: z.infer<typeof arQuery>) {
  const { getAccountsReceivableReport, normalizeAccountsReceivableSort } = await import('./accountsReceivableReport');
  const text = (v?: string) => v?.trim() || undefined;
  return getAccountsReceivableReport({ organizationId, page: Number(input.page) || 1, pageSize: Number(input.pageSize) || 50,
    sortBy: normalizeAccountsReceivableSort(text(input.sortBy)), sortDir: text(input.sortDir) === 'desc' ? 'desc' : 'asc',
    filters: { customerId: text(input.customerId), agingBucket: text(input.agingBucket) as AccountsReceivableFilters['agingBucket'],
      invoiceStatus: text(input.invoiceStatus), sendStatus: text(input.sendStatus) as AccountsReceivableFilters['sendStatus'],
      jobStatus: text(input.jobStatus) as AccountsReceivableFilters['jobStatus'], overdueOnly: String(input.overdue).toLowerCase() === 'true' } });
}

export const arReport = defineStaffRead({ ...scoped, id: 'reports.accounts_receivable', mcpRead: true, description: 'Outstanding invoices, filtered totals, and one page of matching rows.', input: arQuery,
  transports: [{ method: 'GET', path: '/api/reports/accounts-receivable' }],
  async read(actor, input) {
    const { rows, ...report } = await filteredReceivables(actor.organizationId, input);
    const customerOptions = Array.from(new Map(rows.filter(row => row.customerId && row.customerName).map(row => [row.customerId!, row.customerName!])).entries()).map(([id, name]) => ({ id, name }));
    return { ...report, customerOptions };
  } });

// Export handles are not stored artifacts or public links. Following the URL
// rechecks the native staff session and renders current data in memory.
export const arExport = defineStaffRead({ ...scoped, id: 'reports.accounts_receivable_export', description: 'Authenticated download of all matching A/R rows, not just the current page.', input: arExportQuery,
  transports: [{ method: 'GET', path: '/api/reports/accounts-receivable/export/:format' }],
  async read(_actor, { format, ...query }) {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) if (value !== undefined) search.set(key, String(value));
    return { href: `/api/reports/accounts-receivable/export/${format}${search.size ? `?${search}` : ''}`, format,
      contentType: format === 'csv' ? 'text/csv; charset=utf-8' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
  } });

export const productionReport = defineStaffRead({ ...scoped, id: 'reports.daily_production', mcpRead: true, description: 'Daily Production List for this organization.', input: z.object({}).strict(),
  transports: [{ method: 'GET', path: '/api/reports/daily-production' }],
  async read(actor) { const { getDailyProductionReport } = await import('./dailyProductionReport'); return getDailyProductionReport(actor.organizationId); } });
export const productionPdf = defineStaffRead({ ...scoped, id: 'reports.daily_production_pdf', description: 'Authenticated PDF download for a Daily Production List view.', input: z.object({ view: dailyView }).strict(),
  transports: [{ method: 'GET', path: '/api/reports/daily-production/pdf' }],
  async read(_actor, { view }) { return { href: `/api/reports/daily-production/pdf?view=${view}`, format: 'pdf', contentType: 'application/pdf' }; } });
