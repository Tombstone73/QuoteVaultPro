import { createHash } from 'node:crypto';
import {listReadEvidence} from '../operations/readEvidence';
import { z } from 'zod';
import { and, eq, isNull } from 'drizzle-orm';
import { aiConversations, aiReportShares, aiTurns } from '@shared/schema';
import { customerSafeReportDefinition, reportDefinitionSchema } from '@shared/aiReportingContracts';
import { boundedStaffDocument } from '../operations/boundedStaffDocument';
import { prepareStaffLinkDelivery } from '../operations/staffLinkDelivery';
import { reportShareEligibility, ReportSharingService } from './assistant/reportSharingService';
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
const document = boundedStaffDocument(z.record(z.unknown()));
const snapshotFields = { definition: boundedStaffDocument(reportDefinitionSchema), dataSnapshot: document.default({}) };
const createInput = z.object({ ...snapshotFields, title: z.string().trim().min(1).max(240), description: z.string().trim().max(2000).optional(),
  snapshotMetadata: document.default({}), conversationId: z.string().trim().min(1).max(128).optional(), sourceTurnId: z.string().trim().min(1).max(128).optional() }).strict();
const versionInput = target.extend({ ...snapshotFields, changeSummary: z.string().trim().max(500).optional() });
const issueInput = target.extend({ expiresAt: z.string().datetime({ offset: true }).optional(), downloadAllowed: z.boolean().optional() });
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
  const receipt = async (actor: StaffOperationActor, input: {reportId: string}, tx: StaffOperationTransaction | undefined, details: Readonly<Record<string, unknown>>) => {
    const row = await repo(tx).get(actor.organizationId, input.reportId);
    const owner = row ? row.ownerUserId : details.ownerUserId;
    if (owner !== actor.userId && !reportManager(actor)) throw missing();
  };
  const managerPolicy = { available: reportManager, authorize: () => {} };
  const revision = (report: AssistantReportRecord) => createHash('sha256').update(JSON.stringify(report)).digest('hex');
  const affectedLinks = (a: StaffOperationActor, reportId: string, tx?: StaffOperationTransaction) => (tx ?? db)
    .select({ id: aiReportShares.id, expiresAt: aiReportShares.expiresAt }).from(aiReportShares)
    .where(and(eq(aiReportShares.organizationId, a.organizationId), eq(aiReportShares.reportId, reportId), isNull(aiReportShares.revokedAt)))
    .orderBy(aiReportShares.id).then(rows => rows.map(row => ({ id: row.id, expiresAt: row.expiresAt.toISOString() })));
  const list = defineStaffRead({ ...managerPolicy, id: 'reports.saved_list', description: 'List your saved reports.', input: z.object({ archived: z.boolean().optional() }).strict(),
    evidence:listReadEvidence(async (a,ids)=>(await repository.listForOwner(a.organizationId,a.userId,true,ids)).map(reportDto)),
    transports: [{ method: 'GET', path: '/api/ai-reports' }], read: async (a, i) => (await repository.listForOwner(a.organizationId, a.userId, i.archived)).map(reportDto) });
  const get = defineStaffRead({ ...rowPolicy, id: 'reports.saved_get', description: 'Open a saved report.', input: target, pureReadFields:{reportId:'uuid'}, transports: [{ method: 'GET', path: '/api/ai-reports/:reportId' }], read: async (a, i) => reportDto(await access(a, i)) });
  const update = defineStaffProtected({ ...rowPolicy, authorizeReceipt: receipt, id: 'reports.saved_update', version: '1', description: 'Update saved report metadata.', input: metadata, effects: ['Update report metadata', 'Metadata and audience changes can affect existing public links'],
    authorizeHistoricalReview: (actor, input) => rowPolicy.authorize(actor, input),
    transports: [{ method: 'PATCH', path: '/api/ai-reports/:reportId' }],
    preview: async (a, i, tx) => { const r = await access(a, i, tx); return { summary: `Update report: ${r.title}`, revision: revision(r), details: { ownerUserId: r.ownerUserId, before: { title: r.title, description: r.description, audience: r.audience }, changes: i, unrevokedShares: await affectedLinks(a, r.id, tx) } }; },
    execute: async (a, i, tx) => { const r = await repo(tx).updateMetadata({ ...i, organizationId: a.organizationId }); if (!r) throw missing(); return reportDto(r); } });
  const archive = defineStaffProtected({ ...rowPolicy, authorizeReceipt: receipt, id: 'reports.saved_archive', version: '1', description: 'Archive a saved report.', input: target, effects: ['Archive report', 'Disable existing public links'],
    transports: [{ method: 'POST', path: '/api/ai-reports/:reportId/archive' }],
    preview: async (a, i, tx) => { const r = await access(a, i, tx); return { summary: `Archive report: ${r.title}`, details: { reportId: i.reportId, ownerUserId: r.ownerUserId, title: r.title, status: r.status, unrevokedShares: await affectedLinks(a, r.id, tx) }, revision: revision(r) }; },
    execute: async (a, i, tx) => { const r = await repo(tx).archive(a.organizationId, i.reportId); if (!r) throw missing(); return reportDto(r); } });
  const noShare = () => new ReportAccessError(404, 'REPORT_SHARE_NOT_FOUND', 'Report share link not found.');
  const revoke = defineStaffProtected({ ...rowPolicy, authorizeReceipt: receipt, id: 'reports.saved_revoke_share', version: '1', description: 'Revoke a report share by its share ID, not its bearer token.', input: target.extend({ shareId: z.string().min(1) }),
    transports: [{ method: 'DELETE', path: '/api/ai-reports/:reportId/shares/:shareId' }], effects: ['Revoke public access through this share'],
    preview: async (a, i, tx) => { const r = await access(a, i, tx); const [share] = await (tx ?? db).select({ id: aiReportShares.id, expiresAt: aiReportShares.expiresAt }).from(aiReportShares).where(and(eq(aiReportShares.organizationId, a.organizationId), eq(aiReportShares.reportId, r.id), eq(aiReportShares.id, i.shareId), isNull(aiReportShares.revokedAt))); if (!share) throw noShare();
      return { summary: `Revoke share for ${r.title}`, details: { ...i, ownerUserId: r.ownerUserId, expiresAt: share.expiresAt.toISOString() }, revision: revision(r) }; },
    execute: async (a, i, tx) => { if (!await repo(tx).revokeShare(a.organizationId, i.reportId, i.shareId)) throw noShare(); return { revoked: true }; } });
  const create = defineStaffProtected({ ...managerPolicy, id: 'reports.saved_create', version: '1', description: 'Save a report and its initial version.', input: createInput,
    transports: [{ method: 'POST', path: '/api/ai-reports' }], effects: ['Create saved report', 'Create initial immutable version'],
    authorize: async (a, i, tx) => {
      const database = tx ?? db;
      if (i.conversationId && !(await database.select({ id: aiConversations.id }).from(aiConversations).where(and(eq(aiConversations.id, i.conversationId), eq(aiConversations.orgId, a.organizationId), eq(aiConversations.userId, a.userId))).limit(1)).length) throw missing();
      if (i.sourceTurnId && !(await database.select({ id: aiTurns.id }).from(aiTurns).where(and(eq(aiTurns.id, i.sourceTurnId), eq(aiTurns.orgId, a.organizationId), eq(aiTurns.userId, a.userId), i.conversationId ? eq(aiTurns.conversationId, i.conversationId) : undefined)).limit(1)).length) throw missing();
    },
    preview: (a, i) => ({ summary: `Save report: ${i.title}`, revision: 'new', details: { ownerUserId: a.userId, audience: i.definition.audience, initialVersion: 1 } }),
    execute: async (a, i, tx) => reportDto(await repo(tx).create({ ...i, organizationId: a.organizationId, ownerUserId: a.userId, audience: i.definition.audience, dataSnapshotAt: new Date(i.definition.dataSnapshotAt) })) });

  const version = defineStaffProtected({ ...rowPolicy, authorizeReceipt: receipt, id: 'reports.saved_version', version: '1', description: 'Append a version and replace the current report definition and snapshot.', input: versionInput,
    transports: [{ method: 'POST', path: '/api/ai-reports/:reportId/versions' }], effects: ['Append immutable report version', 'Replace current report and its content on eligible public links'],
    preview: async (a, i, tx) => { const r = await access(a, i, tx); if (r.archivedAt) throw missing(); return { summary: `Save version: ${r.title}`, revision: revision(r), details: { ownerUserId: r.ownerUserId, previousTitle: r.title, previousAudience: r.audience, unrevokedShares: await affectedLinks(a, r.id, tx) } }; },
    execute: async (a, i, tx) => { const v = await repo(tx).createVersion({ ...i, organizationId: a.organizationId, createdByUserId: a.userId, dataSnapshotAt: new Date(i.definition.dataSnapshotAt) }); if (!v) throw missing(); return { id: v.id, versionNumber: v.versionNumber, createdAt: v.createdAt.toISOString() }; } });

  const shareArgs = (a: StaffOperationActor, i: z.infer<typeof issueInput>) => ({ organizationId: a.organizationId, actorUserId: a.userId, canManageOrganizationReports: reportManager(a),
    reportId: i.reportId, expiresAt: i.expiresAt ? new Date(i.expiresAt) : undefined, downloadAllowed: i.downloadAllowed });
  const shareError = (kind: string) => new ReportAccessError(kind === 'forbidden' ? 403 : 400, `REPORT_SHARE_${kind.toUpperCase()}`, 'This report cannot be shared with a public link.');
  const issue = defineStaffProtected({ ...rowPolicy, authorizeReceipt: receipt, id: 'reports.saved_issue_share', version: '1', description: 'Issue a customer-safe public report link and deliver it privately to staff.', input: issueInput,
    transports: [{ method: 'POST', path: '/api/ai-reports/:reportId/shares' }], effects: ['Anyone holding this bearer link may view the customer-safe report until expiry or revocation'],
    preview: async (a, i, tx) => { const r = await access(a, i, tx); const policy = reportShareEligibility(r, shareArgs(a, i), new Date()); if (policy.kind !== 'eligible') throw shareError(policy.kind);
      return { summary: `Create a public link for ${r.title}`, revision: revision(r), details: { ownerUserId: r.ownerUserId, title: r.title, description: r.description, publicDefinition: customerSafeReportDefinition(r.definition), validity: policy.validity, downloadAllowed: i.downloadAllowed === true } }; },
    execute: async (a, i, tx) => { const result = await new ReportSharingService({repository: repo(tx)}).issue(shareArgs(a, i)); if (result.kind !== 'issued') throw shareError(result.kind);
      return prepareStaffLinkDelivery({ url: `/shared/reports/${result.token}`, expiresAt: result.expiresAt, shareId: result.shareId, downloadAllowed: result.downloadAllowed }); } });
  return { list, get, update, archive, revoke, create, version, issue };
}
