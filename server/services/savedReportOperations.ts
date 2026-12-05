import { createHash } from 'node:crypto';
import { z } from 'zod';
import { and, eq, isNull } from 'drizzle-orm';
import { aiReportShares } from '@shared/schema';
import { db } from '../db';
import { defineStaffRead, defineStaffProtected, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from '../operations';
import { AssistantReportsRepository, type AssistantReportRecord } from '../storage/assistantReports.repo';
import { tenantStaff } from './reportOperations';

export class ReportAccessError extends StaffOperationError {
  constructor(status: number, readonly code: string, message: string) { super(status, message); }
}
const missing = () => new ReportAccessError(404, 'REPORT_NOT_FOUND', 'Report not found.');
export const reportManager = (actor: StaffOperationActor) => tenantStaff(actor) && ['admin', 'owner'].includes(String(actor.organizationRole).toLowerCase());
const target = z.object({ reportId: z.string().min(1) }).strict();
const metadata = target.extend({ title: z.string().trim().min(1).max(240).optional(), description: z.string().trim().max(2000).nullable().optional(),
  audience: z.enum(['private', 'organization', 'shared_link', 'customer_safe']).optional() }).refine(input => Object.keys(input).length > 1, 'At least one metadata field is required.');

export function reportDto(report: AssistantReportRecord) {
  const { id, title, description, status, audience, definition, dataSnapshotAt, createdAt, updatedAt, archivedAt } = report;
  return { id, title, description, status, audience, definition, dataSnapshotAt: dataSnapshotAt.toISOString(), createdAt: createdAt.toISOString(), updatedAt: updatedAt.toISOString(), archivedAt: archivedAt?.toISOString() ?? null };
}

export function savedReportOperations(repository = new AssistantReportsRepository()) {
  // The existing repository types its client as db (which has $client), but its
  // queries use only Drizzle's transaction-compatible query methods.
  const repo = (tx?: StaffOperationTransaction) => tx ? new AssistantReportsRepository(tx as unknown as typeof db) : repository;
  const access = async (actor: StaffOperationActor, input: { reportId: string }, tx?: StaffOperationTransaction) => {
    const report = await repo(tx).get(actor.organizationId, input.reportId);
    if (!report) throw missing();
    if (actor.userId !== report.ownerUserId && !reportManager(actor)) throw new ReportAccessError(403, 'REPORT_ACCESS_DENIED', 'You do not have access to this report.');
    return report;
  };
  const rowPolicy = { available: tenantStaff, authorize: async (...args: Parameters<typeof access>) => { await access(...args); } };
  const managerPolicy = { available: reportManager, authorize: () => {} };
  const revision = (report: AssistantReportRecord) => createHash('sha256').update(JSON.stringify(report)).digest('hex');
  const affectedLinks = (a: StaffOperationActor, reportId: string, tx?: StaffOperationTransaction) => (tx ?? db)
    .select({ id: aiReportShares.id, expiresAt: aiReportShares.expiresAt }).from(aiReportShares)
    .where(and(eq(aiReportShares.organizationId, a.organizationId), eq(aiReportShares.reportId, reportId), isNull(aiReportShares.revokedAt)))
    .orderBy(aiReportShares.id).then(rows => rows.map(row => ({ id: row.id, expiresAt: row.expiresAt.toISOString() })));
  const list = defineStaffRead({ ...managerPolicy, id: 'reports.saved_list', description: 'List your saved reports.', input: z.object({ archived: z.boolean().optional() }).strict(),
    transports: [{ method: 'GET', path: '/api/ai-reports' }], read: async (a, i) => (await repository.listForOwner(a.organizationId, a.userId, i.archived)).map(reportDto) });
  const get = defineStaffRead({ ...rowPolicy, id: 'reports.saved_get', description: 'Open a saved report.', input: target, transports: [{ method: 'GET', path: '/api/ai-reports/:reportId' }], read: async (a, i) => reportDto(await access(a, i)) });
  const update = defineStaffProtected({ ...rowPolicy, id: 'reports.saved_update', version: '1', description: 'Update saved report metadata.', input: metadata, effects: ['Update report metadata', 'Metadata and audience changes can affect existing public links'],
    transports: [{ method: 'PATCH', path: '/api/ai-reports/:reportId' }],
    preview: async (a, i, tx) => { const r = await access(a, i, tx); return { summary: `Update report: ${r.title}`, revision: revision(r), details: { before: { title: r.title, description: r.description, audience: r.audience }, changes: i, unrevokedShares: await affectedLinks(a, r.id, tx) } }; },
    execute: async (a, i, tx) => { const r = await repo(tx).updateMetadata({ ...i, organizationId: a.organizationId }); if (!r) throw missing(); return reportDto(r); } });
  const archive = defineStaffProtected({ ...rowPolicy, id: 'reports.saved_archive', version: '1', description: 'Archive a saved report.', input: target, effects: ['Archive report', 'Disable existing public links'],
    transports: [{ method: 'POST', path: '/api/ai-reports/:reportId/archive' }],
    preview: async (a, i, tx) => { const r = await access(a, i, tx); return { summary: `Archive report: ${r.title}`, details: { reportId: i.reportId, title: r.title, status: r.status, unrevokedShares: await affectedLinks(a, r.id, tx) }, revision: revision(r) }; },
    execute: async (a, i, tx) => { const r = await repo(tx).archive(a.organizationId, i.reportId); if (!r) throw missing(); return reportDto(r); } });
  const noShare = () => new ReportAccessError(404, 'REPORT_SHARE_NOT_FOUND', 'Report share link not found.');
  const revoke = defineStaffProtected({ ...rowPolicy, id: 'reports.saved_revoke_share', version: '1', description: 'Revoke a report share by its share ID, not its bearer token.', input: target.extend({ shareId: z.string().min(1) }),
    transports: [{ method: 'DELETE', path: '/api/ai-reports/:reportId/shares/:shareId' }], effects: ['Revoke public access through this share'],
    preview: async (a, i, tx) => { const r = await access(a, i, tx); const [share] = await (tx ?? db).select({ id: aiReportShares.id, expiresAt: aiReportShares.expiresAt }).from(aiReportShares).where(and(eq(aiReportShares.organizationId, a.organizationId), eq(aiReportShares.reportId, r.id), eq(aiReportShares.id, i.shareId), isNull(aiReportShares.revokedAt))); if (!share) throw noShare();
      return { summary: `Revoke share for ${r.title}`, details: { ...i, expiresAt: share.expiresAt.toISOString() }, revision: revision(r) }; },
    execute: async (a, i, tx) => { if (!await repo(tx).revokeShare(a.organizationId, i.reportId, i.shareId)) throw noShare(); return { revoked: true }; } });
  return { list, get, update, archive, revoke, access };
}
