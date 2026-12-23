import { getOrderTravelerSource } from "../services/orderTravelerSourceService";
import { getPortalOrder } from "../services/portal.service";
import { computeOperationalCounts } from "../services/operationalSummary";
import { afterAll, afterEach, beforeEach, expect, jest, test } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { setImmediate } from 'node:timers/promises';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { and, eq, sql } from 'drizzle-orm';
import * as schema from '@shared/schema';
import { db, pool } from '../db';
import { InboundOrdersRepository } from '../storage/inboundOrders.repo';
import { InboundEmailProcessingRepository } from '../storage/inboundEmailProcessing.repo';
import { InboundGmailAcknowledgementRepository } from '../storage/inboundGmailAcknowledgement.repo';
import { InboundOrderParsingService } from '../services/inboundOrders/InboundOrderParsingService';
import { InboundOrderService } from '../services/inboundOrders/InboundOrderService';
import { InboundEmailProcessingWorker } from '../services/inboundOrders/InboundEmailProcessingWorker';
import { inboundOrderParsedDraftSchema, inboundOrderReviewDraftSaveSchema, inboundOrderReviewedLineItemSchema } from '@shared/inboundOrdersApi';
import { InboundEvidenceConflictError } from '../services/inboundOrders/inboundEmailEvidenceFingerprint';
import { OrdersRepository } from '../storage/orders.repo';
import { QuotesRepository } from '../storage/quotes.repo';
import express from 'express';
import request from 'supertest';
import { PDFDocument } from 'pdf-lib';
import { registerInboundOrderRoutes } from '../routes/inboundOrders.routes';
import { storageApplicationService } from '../services/storage/StorageApplicationService';
import { inboundArchiveResolutionService } from '../services/inboundOrders/InboundArchiveResolutionService';
import { archiveEvidenceIdentity, archiveResolution } from '../services/inboundOrders/inboundArchiveResolution';
import { unavailableInboundImportFiles } from '../services/inboundOrders/inboundEmailImportContext';
import { deleteFile } from '../utils/fileStorage';
import { syntheticZip } from './helpers/syntheticZip';
import { priceLineItem } from '../services/pricing/PricingService';
import { auditInboundOrderConversions } from '../services/inboundOrders/inboundOrderConversionAudit';
import { inboundPdfFileIdentity } from '@shared/inboundPdfSizeAnalysis';
import { transitionLineItemWorkflowState } from '../services/lineItemWorkflowService';

async function storeInboundPdf(organizationId: string, actorUserId: string, recordId: string, filename: string, role: 'po' | 'artwork', contents: string) {
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText(contents, { x: 40, y: 720, size: 13, lineHeight: 20 });
  return (await storageApplicationService.finalizeUpload({
    organizationId, createdByUserId: actorUserId,
    resource: { organizationId, resourceType: 'inbound_order', resourceId: recordId },
    source: { kind: 'buffer', buffer: Buffer.from(await pdf.save()), originalFilename: filename, mimeType: 'application/pdf' },
    persistLink: async (tx, stored) => (await tx.insert(schema.inboundOrderFiles).values({
      organizationId, inboundRecordId: recordId, fileRecordId: stored.fileRecord.id, role, status: 'available',
      sourceFilename: filename, mimeType: 'application/pdf', sizeBytes: stored.fileRecord.sizeBytes, checksum: stored.fileRecord.checksum,
    }).returning())[0],
  })).linkedRecord;
}

const secondPool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, application_name: 'inbound-test-competitor' });
const secondDb = drizzle(secondPool, { schema });
const repo = new InboundOrdersRepository(db);
const other = new InboundOrdersRepository(secondDb as any);
const queue = new InboundEmailProcessingRepository(db);
const competing = new InboundEmailProcessingRepository(secondDb as any);
let org: string, user: string, id: string;
const envKeys = ['WORKER_INBOUND_EMAIL_DRAFTS_ENABLED', 'INBOUND_EMAIL_AUTO_DRAFT_ORGANIZATION_IDS', 'WORKERS_ENABLED'];
const originalEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
beforeEach(async () => {
  org = `inbound-test-${randomUUID()}`; user = randomUUID(); id = randomUUID();
  process.env.WORKER_INBOUND_EMAIL_DRAFTS_ENABLED = 'true';
  process.env.INBOUND_EMAIL_AUTO_DRAFT_ORGANIZATION_IDS = org;
  delete process.env.WORKERS_ENABLED;
  await db.insert(schema.organizations).values({ id: org, name: 'Isolated inbound test', slug: org });
  await db.insert(schema.users).values({ id: user, email: `${user}@example.invalid`, role: 'owner' });
  await db.insert(schema.inboundOrderRecords).values({ id, organizationId: org, sourceType: 'email', status: 'needs_review',
    rawPayloadJson: { subject: 'Synthetic request', bodyText: 'Please review this request' } });
});
afterAll(async () => {
  for (const key of envKeys) if (originalEnv[key] === undefined) delete process.env[key]; else process.env[key] = originalEnv[key];
  // Entire cluster belongs to the runner; it stops/removes it in finally, even
  // after failure. Never perform broad row cleanup in an application database.
  await secondPool.end(); await pool.end();
});
afterEach(async () => {
  const placements = await db.select({ localPathRef: schema.storagePlacements.localPathRef }).from(schema.storagePlacements)
    .innerJoin(schema.fileRecords, eq(schema.storagePlacements.fileRecordId, schema.fileRecords.id))
    .where(eq(schema.fileRecords.organizationId, org));
  for (const placement of placements) if (placement.localPathRef) await deleteFile(placement.localPathRef).catch(() => false);
});
const event = { actorType: 'user' as const, eventType: 'test.review' };
const identity = () => ({ organizationId: org, inboundRecordId: id });
const state = () => repo.getEvidenceState(org, id);
const record = () => repo.getRecord(org, id);
const jobs = () => db.select().from(schema.inboundEmailProcessingJobs).where(eq(schema.inboundEmailProcessingJobs.organizationId, org));
const importEmail = () => repo.completeEmailImport(org, id, user);
const change = (repository = repo, text = 'Revised request') => repository.updateRecordWithEvent({ ...identity(),
  patch: { rawPayloadJson: { subject: 'Synthetic request', bodyText: text } }, event: { actorType: 'system', eventType: 'email.updated' } });
const claimArgs = (job: any) => ({ jobId: job.id, claimToken: job.claimToken, evidenceFingerprint: job.evidenceFingerprint });
const expire = (job: any) => db.update(schema.inboundEmailProcessingJobs).set({ claimExpiresAt: new Date(0) }).where(eq(schema.inboundEmailProcessingJobs.id, job.id));
async function draft(fingerprint?: string | null) {
  const fp = fingerprint === undefined ? (await state()).fingerprint : fingerprint;
  const attempt = await repo.createParseAttempt({ organizationId: org, inboundOrderRecordId: id, status: 'success', rawResponse: { inboundEvidenceFingerprint: fp } });
  return (await repo.createReviewSnapshotWithEvent({ snapshot: { organizationId: org, inboundRecordId: id, snapshotType: 'approval',
    payloadJson: { metadata: { snapshotKind: 'editable_review_draft' }, reviewNotes: 'Staff edited: retain this text' } },
    ...(fp ? { evidenceSourceParseAttemptId: attempt.id } : {}), evidenceSourceSnapshotId: null, event })).snapshot;
}
const approve = (snapshot: any, repository = repo) => repository.createReviewSnapshotWithEvent({ snapshot: {
  organizationId: org, inboundRecordId: id, snapshotType: 'approval', payloadJson: { ...snapshot.payloadJson, status: 'ready_to_convert' } },
  evidenceSourceSnapshotId: snapshot.id, recordPatch: { status: 'ready' }, event });
const dismiss = (fingerprint: string, repository = repo) => repository.updateRecordWithEvent({ ...identity(), expectedEvidenceFingerprint: fingerprint,
  patch: { status: 'ignored', reviewOutcome: 'ignored' }, event: { actorType: 'user', actorUserId: user, eventType: 'review.ignored' } });

function bulkApp(organizationId = org, repository = repo) {
  const app = express();
  app.use(express.json());
  registerInboundOrderRoutes(app, {
    isAuthenticated: (req: any, _res: any, next: any) => { req.user = { id: user, role: 'admin' }; next(); },
    tenantContext: (req: any, _res: any, next: any) => { req.organizationId = organizationId; req.actorOrgRole = 'admin'; next(); },
    assertInternalUser: () => true,
    inboundOrderService: new InboundOrderService(repository),
  });
  return app;
}

async function bulkDelete(app: ReturnType<typeof bulkApp>, recordIds: string[], expectedEvidenceFingerprints: Record<string, string>) {
  return request(app).post('/api/inbound-orders/bulk-action').send({ recordIds, action: 'delete', expectedEvidenceFingerprints });
}

async function configureArchiveTestStorage() {
  const [canonical] = await db.insert(schema.storageProviderConfigs).values({ organizationId: org, providerType: 'local_filesystem',
    role: 'canonical', status: 'validated', displayName: 'Isolated archive test storage', configJson: {} }).returning();
  const [intake] = await db.insert(schema.storageProviderConfigs).values({ organizationId: org, providerType: 'local_filesystem',
    role: 'intake', status: 'validated', displayName: 'Isolated archive test intake', configJson: {} }).returning();
  await db.insert(schema.organizationStorageProfiles).values({ organizationId: org, mode: 'byos_local', status: 'active',
    primaryProviderConfigId: canonical.id, intakeProviderConfigId: intake.id });
}

async function syntheticStoredArchive(contents = Buffer.from('PK\x03\x04synthetic archive fixture')) {
  const stored = await storageApplicationService.finalizeUpload({ organizationId: org, createdByUserId: user,
    resource: { organizationId: org, resourceType: 'inbound_order', resourceId: id },
    source: { kind: 'buffer', buffer: contents, originalFilename: 'Archive.zip', mimeType: 'application/zip' },
    persistLink: async (tx, result) => {
      const [file] = await tx.insert(schema.inboundOrderFiles).values({ organizationId: org, inboundRecordId: id,
        fileRecordId: result.fileRecord.id, sourceFilename: 'Archive.zip', role: 'email_attachment',
        mimeType: 'application/zip', status: 'quarantined', checksum: result.fileRecord.checksum,
        providerMessageId: 'synthetic-message', providerAttachmentId: 'synthetic-archive',
        metadataJson: { attachmentState: 'scan_pending' } }).returning();
      return file;
    },
  });
  return stored.linkedRecord;
}

test('archive upload and explicit resolution preserve ZIP and reject stale or foreign evidence', async () => {
  await configureArchiveTestStorage();
  const archive = await syntheticStoredArchive();
  const mailboxId = randomUUID();
  await db.insert(schema.inboundEmailMailboxes).values({ id: mailboxId, organizationId: org, name: 'Synthetic mailbox', emailAddress: 'archive-qa@example.invalid' });
  await db.update(schema.inboundOrderRecords).set({ sourceMessageId: 'synthetic-message',
    rawPayloadJson: { subject: 'Synthetic request', bodyText: 'Please review this request', mailbox: { id: mailboxId } },
    normalizedPayloadJson: { importIncomplete: true } }).where(eq(schema.inboundOrderRecords.id, id));
  await db.insert(schema.inboundEmailImportJobs).values({ organizationId: org, mailboxId, provider: 'gmail',
    providerAccount: 'archive-qa@example.invalid', providerMessageId: 'synthetic-message', inboundRecordId: id,
    status: 'needs_attention', errorCode: 'IMPORT_EVIDENCE_UNAVAILABLE' });
  const app = bulkApp();
  const first = await state();
  const download = await request(app).get(`/api/inbound-orders/${id}/files/${archive.id}/download`);
  expect(download.status).toBe(200);
  expect(download.headers['content-disposition']).toContain('Archive.zip');
  const unsupported = await request(app).post(`/api/inbound-orders/${id}/archives/${archive.id}/extracted-files`)
    .field('expectedEvidenceFingerprint', first.fingerprint).field('role', 'artwork')
    .attach('file', Buffer.from('PK\x03\x04nested'), { filename: 'Nested.zip', contentType: 'application/zip' });
  expect(unsupported.status).toBe(409);
  expect((await repo.listFiles(org, id))).toHaveLength(1);
  const missingToken = await request(app).post(`/api/inbound-orders/${id}/archives/${archive.id}/extracted-files`)
    .field('role', 'artwork')
    .attach('file', Buffer.from('%PDF-1.4\nfixture'), { filename: 'Front.pdf', contentType: 'application/pdf' });
  expect(missingToken.status).toBe(400);
  expect((await repo.listFiles(org, id))).toHaveLength(1);
  const upload = await request(app).post(`/api/inbound-orders/${id}/archives/${archive.id}/extracted-files`)
    .field('expectedEvidenceFingerprint', first.fingerprint).field('role', 'artwork')
    .attach('file', Buffer.from('%PDF-1.4\nsynthetic extracted artwork'), { filename: 'Front.pdf', contentType: 'application/pdf' });
  expect(upload.status).toBe(200);
  const extracted = upload.body.data.file;
  expect(extracted).toMatchObject({ status: 'available', role: 'artwork', metadataJson: { extractedFromArchiveFileId: archive.id } });
  const replay = await request(app).post(`/api/inbound-orders/${id}/archives/${archive.id}/extracted-files`)
    .field('expectedEvidenceFingerprint', first.fingerprint).field('role', 'artwork')
    .attach('file', Buffer.from('%PDF-1.4\nsynthetic extracted artwork'), { filename: 'Front.pdf', contentType: 'application/pdf' });
  expect(replay.status).toBe(409);
  expect((await repo.listFiles(org, id))).toHaveLength(2);
  expect(unavailableInboundImportFiles((await state()).files).map((file) => file.id)).toContain(archive.id);
  await expect(repo.assertImportComplete(org, id)).rejects.toThrow();
  const current = await state();
  const incompleteDraft = await draft(current.fingerprint);
  const stale = await request(app).post(`/api/inbound-orders/${id}/archives/${archive.id}/resolve`).send({
    expectedEvidenceFingerprint: first.fingerprint, fileIds: [extracted.id], contentsReviewed: true,
  });
  expect(stale.status).toBe(409);
  const reviewed = await request(app).post(`/api/inbound-orders/${id}/archives/${archive.id}/resolve`).send({
    expectedEvidenceFingerprint: current.fingerprint, fileIds: [extracted.id], contentsReviewed: true,
  });
  expect(reviewed.status).toBe(200);
  expect(reviewed.body.data.evidenceFingerprint).not.toBe(current.fingerprint);
  await expect(approve(incompleteDraft)).rejects.toThrow();
  expect((await repo.getLatestReviewSnapshot(org, id))?.payloadJson?.reviewNotes).toBe('Staff edited: retain this text');
  expect((await repo.getFile(org, id, archive.id))?.status).toBe('quarantined');
  expect(archiveResolution((await repo.getFile(org, id, archive.id))!, (await state()).files)?.fileIds).toEqual([extracted.id]);
  expect((await record())?.normalizedPayloadJson?.importIncomplete).toBe(false);
  expect((await db.select().from(schema.inboundEmailImportJobs).where(eq(schema.inboundEmailImportJobs.inboundRecordId, id)))[0].status).toBe('complete');
  await repo.assertImportComplete(org, id);
  const events = await repo.listEvents(org, id);
  expect(events.map((item) => item.eventType)).toContain('archive.evidence_reviewed');
  expect(events.map((item) => item.eventType)).toContain('archive.extracted_file_uploaded');
  const repeat = await request(app).post(`/api/inbound-orders/${id}/archives/${archive.id}/resolve`).send({
    expectedEvidenceFingerprint: (await state()).fingerprint, fileIds: [extracted.id], contentsReviewed: true,
  });
  expect(repeat.status).toBe(200);
  expect((await repo.listEvents(org, id)).filter((item) => item.eventType === 'archive.evidence_reviewed')).toHaveLength(1);
  const foreignApp = bulkApp(`foreign-${randomUUID()}`);
  const crossTenant = await request(foreignApp).post(`/api/inbound-orders/${id}/archives/${archive.id}/resolve`).send({
    expectedEvidenceFingerprint: (await state()).fingerprint, fileIds: [extracted.id], contentsReviewed: true,
  });
  expect(crossTenant.status).toBe(409);
  const additional = await inboundArchiveResolutionService.uploadExtractedFile({ organizationId: org, inboundRecordId: id,
    archiveFileId: archive.id, actorUserId: user, expectedEvidenceFingerprint: (await state()).fingerprint,
    filename: 'Additional.pdf', mimeType: 'application/pdf', role: 'reference', buffer: Buffer.from('%PDF-1.4\nadditional evidence') });
  expect(archiveResolution((await repo.getFile(org, id, archive.id))!, (await state()).files)).toBeNull();
  await expect(repo.assertImportComplete(org, id)).rejects.toThrow();
  await inboundArchiveResolutionService.resolveArchive({ organizationId: org, inboundRecordId: id,
    archiveFileId: archive.id, actorUserId: user, expectedEvidenceFingerprint: additional.evidenceFingerprint,
    fileIds: [extracted.id, additional.file.id], contentsReviewed: true });
  expect(archiveResolution((await repo.getFile(org, id, archive.id))!, (await state()).files)?.fileIds).toHaveLength(2);
  await repo.updateFile({ organizationId: org, inboundRecordId: id, fileId: extracted.id, patch: { checksum: 'changed-extracted-bytes' } });
  expect(archiveResolution((await repo.getFile(org, id, archive.id))!, (await state()).files)).toBeNull();
  const changed = await repo.updateFile({ organizationId: org, inboundRecordId: id, fileId: archive.id, patch: { checksum: 'changed-archive-bytes' } });
  expect(changed?.status).toBe('quarantined');
  expect(archiveResolution(changed!, (await state()).files)).toBeNull();
  await expect(repo.assertImportComplete(org, id)).rejects.toThrow();
  expect(archiveEvidenceIdentity(changed!)).not.toBe(archiveEvidenceIdentity(archive));
});

test('archive resolution does not clear a separate unavailable document', async () => {
  await configureArchiveTestStorage();
  const archive = await syntheticStoredArchive();
  await repo.createFile({ organizationId: org, inboundRecordId: id, sourceFilename: 'Missing-PO.pdf', role: 'po', status: 'uploaded',
    providerMessageId: 'synthetic-message', providerAttachmentId: 'missing-po', metadataJson: { attachmentState: 'download_failed' } });
  const initial = await state();
  const uploaded = await inboundArchiveResolutionService.uploadExtractedFile({ organizationId: org, inboundRecordId: id,
    archiveFileId: archive.id, actorUserId: user, expectedEvidenceFingerprint: initial.fingerprint,
    filename: 'Specification.pdf', mimeType: 'application/pdf', role: 'reference', buffer: Buffer.from('%PDF-1.4\nfixture') });
  const resolved = await inboundArchiveResolutionService.resolveArchive({ organizationId: org, inboundRecordId: id,
    archiveFileId: archive.id, actorUserId: user, expectedEvidenceFingerprint: uploaded.evidenceFingerprint,
    fileIds: [uploaded.file.id], contentsReviewed: true });
  expect(resolved.remainingUnresolvedFileIds).toHaveLength(1);
  expect(unavailableInboundImportFiles((await state()).files).map((file) => file.sourceFilename)).toEqual(['Missing-PO.pdf']);
  await expect(repo.assertImportComplete(org, id)).rejects.toThrow();
});

test('stored ZIP inspection and batch import preserve provenance, reject stale evidence, and avoid duplicate files', async () => {
  await configureArchiveTestStorage();
  const archive = await syntheticStoredArchive(syntheticZip([
    { name: 'request/PO-123.pdf', data: Buffer.from('%PDF-1.4\nsynthetic purchase order') },
    { name: 'request/front.pdf', data: Buffer.from('%PDF-1.4\nsynthetic artwork') },
    { name: 'request/script.exe', data: Buffer.from('unsupported executable') },
  ]));
  const app = bulkApp();
  const originalFingerprint = (await state()).fingerprint;
  const inspect = await request(app).post(`/api/inbound-orders/${id}/archives/${archive.id}/inspect`)
    .send({ expectedEvidenceFingerprint: originalFingerprint });
  expect(inspect.status).toBe(200);
  expect(inspect.body.data.entries.map((entry: any) => [entry.filename, entry.supported])).toEqual([
    ['request/PO-123.pdf', true], ['request/front.pdf', true], ['request/script.exe', false],
  ]);
  const selected = inspect.body.data.entries.filter((entry: any) => entry.supported)
    .map((entry: any) => ({ id: entry.id, role: entry.suggestedRole }));
  expect(selected.map((entry: any) => entry.role)).toEqual(['po', 'artwork']);
  const importRequest = { expectedEvidenceFingerprint: originalFingerprint,
    archiveSha256: inspect.body.data.archiveSha256, entries: selected };
  const imported = await request(app).post(`/api/inbound-orders/${id}/archives/${archive.id}/import`).send(importRequest);
  expect(imported.status).toBe(200);
  expect(imported.body.data).toMatchObject({ importedCount: 2, skippedCount: 0 });
  expect(imported.body.data.files.map((file: any) => file.role)).toEqual(['po', 'artwork']);
  expect(imported.body.data.files.every((file: any) => file.metadataJson.extractedFromArchiveFileId === archive.id)).toBe(true);
  expect((await repo.getFile(org, id, archive.id))?.status).toBe('quarantined');
  const current = (await state()).fingerprint;
  expect(current).not.toBe(originalFingerprint);
  const stale = await request(app).post(`/api/inbound-orders/${id}/archives/${archive.id}/import`).send(importRequest);
  expect(stale.status).toBe(409);
  const retry = await request(app).post(`/api/inbound-orders/${id}/archives/${archive.id}/import`)
    .send({ ...importRequest, expectedEvidenceFingerprint: current });
  expect(retry.status).toBe(200);
  expect(retry.body.data).toMatchObject({ importedCount: 0, skippedCount: 2 });
  expect((await repo.listFiles(org, id))).toHaveLength(3);
  const foreign = await request(bulkApp(`foreign-${randomUUID()}`))
    .post(`/api/inbound-orders/${id}/archives/${archive.id}/inspect`)
    .send({ expectedEvidenceFingerprint: (await state()).fingerprint });
  expect(foreign.status).toBe(409);
  const badEntry = await request(app).post(`/api/inbound-orders/${id}/archives/${archive.id}/import`)
    .send({ ...importRequest, expectedEvidenceFingerprint: current, entries: [{ id: '0'.repeat(64), role: 'artwork' }] });
  expect(badEntry.status).toBe(409);
  const reviewed = await request(app).post(`/api/inbound-orders/${id}/archives/${archive.id}/resolve`).send({
    expectedEvidenceFingerprint: current, fileIds: imported.body.data.files.map((file: any) => file.id), contentsReviewed: true,
  });
  expect(reviewed.status).toBe(200);
  expect(archiveResolution((await repo.getFile(org, id, archive.id))!, (await state()).files)?.fileIds).toHaveLength(2);
  expect((await repo.listEvents(org, id)).filter((event) => event.eventType === 'archive.extracted_file_uploaded')).toHaveLength(2);
});

test('reviewed ZIP evidence converts a PO-only fixed-size quantity line once and routes it to Prepress', async () => {
  await configureArchiveTestStorage();
  await db.insert(schema.stations).values({ id: randomUUID(), organizationId: org, key: 'prepress',
    name: 'Prepress', sort: 0, active: true });
  const archive = await syntheticStoredArchive(syntheticZip([
    { name: 'PO-123.pdf', data: Buffer.from('%PDF-1.4\nsynthetic PO') },
    { name: 'front.pdf', data: Buffer.from('%PDF-1.4\nsynthetic front') },
  ]));
  const app = bulkApp();
  let fingerprint = (await state()).fingerprint;
  const inspected = await request(app).post(`/api/inbound-orders/${id}/archives/${archive.id}/inspect`)
    .send({ expectedEvidenceFingerprint: fingerprint });
  expect(inspected.status).toBe(200);
  const imported = await request(app).post(`/api/inbound-orders/${id}/archives/${archive.id}/import`).send({
    expectedEvidenceFingerprint: fingerprint, archiveSha256: inspected.body.data.archiveSha256,
    entries: inspected.body.data.entries.map((entry: any) => ({ id: entry.id, role: entry.suggestedRole })),
  });
  expect(imported.status).toBe(200);
  fingerprint = imported.body.data.evidenceFingerprint;
  const resolved = await request(app).post(`/api/inbound-orders/${id}/archives/${archive.id}/resolve`).send({
    expectedEvidenceFingerprint: fingerprint, contentsReviewed: true,
    fileIds: imported.body.data.files.map((file: any) => file.id),
  });
  expect(resolved.status).toBe(200);

  const [customer] = await db.insert(schema.customers).values({ organizationId: org,
    companyName: 'Synthetic QA buyer', email: 'qa-buyer@example.invalid' }).returning();
  const [product] = await db.insert(schema.products).values({ organizationId: org,
    name: 'Yard Signs 24x18', description: 'Synthetic quantity product', isActive: true,
    measurementMode: 'quantity_only', pricingMode: 'quantity', pricingProfileKey: 'default' }).returning();
  const tree = { schemaVersion: 2, meta: { fixedDimensions: { widthIn: 24, heightIn: 18 } },
    rootNodeIds: ['sides'], nodes: { sides: { id: 'sides', kind: 'question', label: 'Sides',
      input: { type: 'select', required: true, selectionKey: 'sides' }, choices: [
        { id: 'single', value: 'single', label: 'Single sided' },
        { id: 'double', value: 'double', label: 'Double sided' },
      ] } } };
  const [version] = await db.insert(schema.pbv2TreeVersions).values({ organizationId: org, productId: product.id,
    status: 'ACTIVE', schemaVersion: 2, treeJson: tree, publishedAt: new Date() }).returning();
  await db.update(schema.products).set({ pbv2ActiveTreeVersionId: version.id }).where(eq(schema.products.id, product.id));
  const parsed = inboundOrderParsedDraftSchema.parse({
    customer: { companyName: 'Synthetic QA buyer', sourceEmail: 'qa-buyer@example.invalid' },
    order: { requestedDueDate: '2026-11-02', requestedPickup: true },
    lineItems: [{ sourceText: '20 double-sided yard signs', productName: 'Yard Signs', quantity: 20,
      candidateProductIds: [product.id], productCandidates: [{ id: product.id, label: product.name,
        confidence: 98, reason: 'Synthetic catalog match' }], optionTexts: ['double-sided'] }],
  });
  await repo.createParseAttempt({ organizationId: org, inboundOrderRecordId: id, status: 'success',
    rawResponse: { inboundEvidenceFingerprint: (await state()).fingerprint }, parsedDraft: parsed });
  const service = new InboundOrderService(repo, new OrdersRepository(db));
  const initialized = await service.getReviewDraft({ ...identity(), actorUserId: user });
  expect(initialized.reviewedLineItemsJson[0]).toMatchObject({ selectedProductId: product.id,
    width: null, height: null, optionSelectionsJson: { selected: { sides: expect.objectContaining({ value: 'double' }) } } });
  const readyInput = inboundOrderReviewDraftSaveSchema.parse({
    status: 'draft' as const,
    reviewedCustomerJson: { ...initialized.reviewedCustomerJson, selectedCustomerId: customer.id,
      selectedCustomerSource: 'staff_selected' as const, unresolvedCustomer: false },
    reviewedOrderJson: { ...initialized.reviewedOrderJson, intent: 'order' as const, fulfillmentType: 'pickup' as const, jobLabel: null, poNumber: '  PO-123  ' },
    reviewedLineItemsJson: initialized.reviewedLineItemsJson.map((line) => ({ ...line, selectedProductId: product.id,
      selectedProductSource: 'staff_selected' as const, productUnresolved: false, quantity: 20, width: null, height: null,
      pbv2TreeVersionId: version.id, pricingReviewJson: { priceOverrideMode: 'override_total_after_margin' as const,
        priceOverrideValueCents: 16500, priceOverrideSource: 'staff' as const } })),
    reviewedArtworkJson: { ...initialized.reviewedArtworkJson, status: 'to_follow' as const },
    missingDecisionsJson: initialized.missingDecisionsJson.map((decision) => ({ ...decision,
      status: 'acknowledged' as const, resolutionNote: 'Send to Prepress' })),
    warningsJson: initialized.warningsJson, unsupportedRequestsJson: initialized.unsupportedRequestsJson,
    reviewNotes: 'Synthetic QA conversion',
  });
  const converted = await request(app).post(`/api/inbound-orders/${id}/create-order`).send(readyInput).expect(200);
  const result = converted.body.data;
  const order = await new OrdersRepository(db).getOrderById(org, result.orderId);
  expect(order).toMatchObject({ label: null, poNumber: 'PO-123' });
  expect(order?.lineItems).toHaveLength(1);
  expect(order?.lineItems[0]).toMatchObject({ productId: product.id, quantity: 20,
    workflowState: 'ready_for_prepress', requiresPrepress: true });
  expect(Number(order?.lineItems[0].width)).toBe(24);
  expect(Number(order?.lineItems[0].height)).toBe(18);
  expect(Number(order?.lineItems[0].totalPrice)).toBe(165);
  const attachments = await db.select().from(schema.orderAttachments).where(eq(schema.orderAttachments.orderId, result.orderId));
  expect(attachments.map((file) => file.fileRecordId).sort()).toEqual(imported.body.data.files.map((file: any) => file.fileRecordId).sort());
  expect(attachments.some((file) => file.fileRecordId === archive.fileRecordId)).toBe(false);
  const owners = await db.select().from(schema.productionJobs).where(and(eq(schema.productionJobs.organizationId, org),
    eq(schema.productionJobs.lineItemId, order!.lineItems[0].id)));
  expect(owners.filter((job) => job.status === 'queued' && job.stationKey === 'prepress')).toHaveLength(1);
  expect(owners.some((job) => job.stationKey === 'production')).toBe(false);
  const replay = await service.createOrderFromReviewDraft({ ...identity(), actorUserId: user, draft: readyInput });
  expect(replay.orderId).toBe(result.orderId);
  expect(await db.select().from(schema.orders).where(eq(schema.orders.organizationId, org))).toHaveLength(1);
  expect((await repo.getFile(org, id, archive.id))?.status).toBe('quarantined');
});

// Wait for a PostgreSQL-observed lock waiter, never for a guessed sleep. The
// deadline fails diagnostically if the participant does not use the protocol.
async function waitForBlocked(pid: number) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const result = await pool.query('select 1 from pg_locks where pid=$1 and not granted', [pid]);
    if (result.rowCount) return;
    await setImmediate();
  }
  throw new Error('Participant did not wait on the expected PostgreSQL lock');
}
async function blockedByEvidence<T>(action: (repository: InboundOrdersRepository) => Promise<T>, whileBlocked: () => Promise<void>) {
  const holder = await pool.connect(), participant = await secondPool.connect();
  let pending: Promise<T> | undefined;
  try {
    await holder.query('begin');
    await holder.query('select pg_advisory_xact_lock(hashtext($1))', [`inbound-evidence:${org}`]);
    const { rows } = await participant.query('select pg_backend_pid() as pid');
    pending = action(new InboundOrdersRepository(drizzle(participant, { schema }) as any));
    // Attach rejection handler immediately while the actual promise remains awaited below.
    void pending.catch(() => undefined);
    await waitForBlocked(rows[0].pid);
    await whileBlocked();
    await holder.query('commit');
    return await pending;
  } finally {
    await holder.query('rollback');
    if (pending) await pending.catch(() => undefined);
    holder.release(); participant.release();
  }
}

test('0240 has its real unique indexes, lease invariant and foreign keys', async () => {
  const result = await pool.query(`select indexname from pg_indexes where tablename='inbound_email_processing_jobs'`);
  expect(result.rows.map(row => row.indexname)).toEqual(expect.arrayContaining(['inbound_email_processing_evidence_uidx', 'inbound_email_processing_claim_idx', 'inbound_email_processing_record_idx']));
  await importEmail();
  await expect(db.update(schema.inboundEmailProcessingJobs).set({ status: 'processing' }).where(eq(schema.inboundEmailProcessingJobs.organizationId, org))).rejects.toThrow();
  const constraints = await pool.query(`select contype from pg_constraint where conrelid='inbound_email_processing_jobs'::regclass`);
  expect(constraints.rows.filter(row => row.contype === 'f')).toHaveLength(3);
});
test('concurrent completed imports schedule exactly one durable job', async () => {
  await Promise.all([importEmail(), other.completeEmailImport(org, id, user), importEmail()]);
  expect(await jobs()).toHaveLength(1); expect((await jobs())[0].attempts).toBe(0);
});
test('competing initial draft writes commit exactly one editable snapshot',async()=>{
  const outcomes=await Promise.allSettled([draft(),draft()]);
  expect(outcomes.filter(result=>result.status==='fulfilled')).toHaveLength(1);
  expect(outcomes.filter(result=>result.status==='rejected')).toHaveLength(1);
  expect(await repo.listReviewSnapshots(org,id)).toHaveLength(1);
});
test('competing real connections claim one owner and skip a locked candidate', async () => {
  await importEmail();
  const holder = await pool.connect();
  try {
    await holder.query('begin'); await holder.query('select id from inbound_email_processing_jobs where organization_id=$1 for update', [org]);
    expect(await competing.claim()).toBeNull();
    await holder.query('commit');
    const claims = await Promise.all([queue.claim(), competing.claim()]);
    expect(claims.filter(Boolean)).toHaveLength(1); expect((await jobs())[0].attempts).toBe(1);
  } finally { await holder.query('rollback'); holder.release(); }
});
test('expired claim recovers and fences old heartbeat, finish and draft publication', async () => {
  await importEmail(); const first = (await queue.claim())!; await expire(first);
  const replacement = (await competing.claim())!;
  expect(replacement.claimToken).not.toBe(first.claimToken); expect(replacement.attempts).toBe(2);
  expect(await queue.heartbeat(first)).toBe(false); expect(await queue.finish(first, 'review_ready')).toEqual([]);
  const attempt = await repo.createParseAttempt({ organizationId: org, inboundOrderRecordId: id, status: 'success', rawResponse: { inboundEvidenceFingerprint: first.evidenceFingerprint } });
  await expect(repo.createReviewSnapshotWithEvent({ snapshot: { organizationId: org, inboundRecordId: id, snapshotType: 'approval', payloadJson: {} },
    evidenceSourceParseAttemptId: attempt.id, automaticProcessing: claimArgs(first), event })).rejects.toBeInstanceOf(InboundEvidenceConflictError);
  expect(await repo.listReviewSnapshots(org, id)).toHaveLength(0);
});
test('abandoned claims stop after three attempts and staff retry is bounded and audited', async () => {
  await importEmail();
  for (let n=1;n<=3;n++) { const job=(await queue.claim())!; expect(job.attempts).toBe(n); await expire(job); }
  expect(await competing.claim()).toBeNull(); expect((await jobs())[0]).toMatchObject({ status: 'failed', errorCode: 'ABANDONED_CLAIM_LIMIT' });
  await repo.retryEmailProcessing(org, id, user);
  await expect(repo.retryEmailProcessing(org, id, user)).rejects.toThrow();
  expect((await queue.claim())?.attempts).toBe(1);
  expect((await repo.listEvents(org,id)).filter(e=>e.eventType==='email.automatic_processing_retry')).toHaveLength(1);
});
test('provider failures persist retry backoff and terminal failure without waiting for the clock', async () => {
  await importEmail();
  for(let n=1;n<=3;n++) {
    const job=(await queue.claim())!; await queue.fail(job);
    expect(await competing.claim()).toBeNull();
    expect((await jobs())[0].status).toBe(n===3?'failed':'waiting');
    if(n<3) await db.update(schema.inboundEmailProcessingJobs).set({nextAttemptAt:new Date(0)}).where(eq(schema.inboundEmailProcessingJobs.id,job.id));
  }
});
test('new evidence supersedes active work and preserves the newer waiting job', async () => {
  await importEmail(); const old=(await queue.claim())!; await change(other);
  expect(await jobs()).toHaveLength(2);
  expect((await jobs()).find(job=>job.id===old.id)?.status).toBe('superseded');
  await expect(repo.updateRecordWithEvent({ ...identity(), automaticProcessing:claimArgs(old), patch:{parsedAt:new Date()}, event })).rejects.toThrow();
  expect((await jobs()).find(job=>job.evidenceFingerprint!==old.evidenceFingerprint)?.status).toBe('waiting');
});
test('email and attachment changes retain staff edits and invalidate approval and both conversion claims', async () => {
  await importEmail(); const saved=await draft(); const prior=saved.payloadJson;
  await change(); await repo.createFile({ organizationId:org,inboundRecordId:id,sourceFilename:'revision.txt',checksum:'changed-content' });
  expect((await repo.listReviewSnapshots(org,id))[0].payloadJson).toEqual(prior);
  await expect(approve(saved)).rejects.toThrow();
  await expect(repo.claimInboundOrderForOrderConversion({...identity(),actorUserId:user,snapshotId:saved.id})).rejects.toThrow();
  await expect(repo.createQuoteDraftFromInboundReview(org,{...identity(),snapshotId:saved.id} as any)).rejects.toThrow();
  const currentFingerprint=(await state()).fingerprint;
  expect((await jobs()).find(job=>job.evidenceFingerprint===currentFingerprint)?.status).toBe('needs_attention');
});
test('current tracked evidence can approve and claim the existing conversion path', async () => {
  const saved=await draft(); const ready=await approve(saved);
  expect(await repo.claimInboundOrderForOrderConversion({...identity(),actorUserId:user,snapshotId:ready.snapshot.id})).toMatchObject({ status:'processing',reviewOutcome:'order_conversion_requested' });
});
test('legacy drafts cannot acquire coverage through ordinary saves or approval', async () => {
  const saved=await draft(null); await expect(approve(saved)).rejects.toThrow();
  expect((await repo.listReviewSnapshots(org,id))[0].payloadJson.metadata).toMatchObject({evidenceFingerprint:null});
});
test('approval waits for the evidence lock and rejects evidence committed before it acquires it', async () => {
  const saved=await draft();
  await expect(blockedByEvidence(r=>approve(saved,r),async()=>{
    // Writer uses the same lock-holding connection in this controlled transaction.
    // The public writer is separately proven to wait on this protocol below.
    await pool.query(`update inbound_order_records set raw_payload_json='{"bodyText":"Changed while approval waited"}' where id=$1`,[id]);
  })).rejects.toThrow();
  expect(await repo.listReviewSnapshots(org,id)).toHaveLength(1);
});
test('evidence writers participate in the same PostgreSQL advisory locking protocol', async () => {
  await blockedByEvidence(r=>change(r),async()=>{ expect((await record())?.rawPayloadJson).toMatchObject({bodyText:'Please review this request'}); });
  expect((await state()).record.rawPayloadJson.bodyText).toBe('Revised request');
});
test('an evidence writer waiting behind approval reopens review after that approval commits', async () => {
  const saved=await draft();
  const holder=await pool.connect(),participant=await secondPool.connect();
  let pending:Promise<unknown>|undefined;
  try {
    // Pass a real Drizzle transaction, so the canonical nested operation uses
    // a SAVEPOINT rather than issuing COMMIT on a raw client's outer BEGIN.
    await drizzle(holder as unknown as import('pg').PoolClient,{schema}).transaction(async tx=>{
      const approved=await approve(saved,new InboundOrdersRepository(tx as any));
      expect(approved.snapshot.payloadJson.status).toBe('ready_to_convert');
      const {rows}=await participant.query('select pg_backend_pid() as pid');
      pending=change(new InboundOrdersRepository(drizzle(participant,{schema}) as any));void pending.catch(()=>undefined);
      await waitForBlocked(rows[0].pid);
    });
    await pending;
    expect(await record()).toMatchObject({status:'needs_review',approvedAt:null});
    expect((await repo.listReviewSnapshots(org,id))[0].payloadJson.reviewNotes).toBe(saved.payloadJson.reviewNotes);
  } finally {await holder.query('rollback');if(pending)await pending.catch(()=>undefined);holder.release();participant.release();}
});
test('a conversion claim blocked by a committed revision fails without a partial status change', async () => {
  const saved=await draft(); const ready=await approve(saved);
  await expect(blockedByEvidence(r=>r.claimInboundOrderForOrderConversion({...identity(),actorUserId:user,snapshotId:ready.snapshot.id}),async()=>{
    await pool.query(`update inbound_order_records set raw_payload_json='{"bodyText":"Revision"}' where id=$1`,[id]);
  })).rejects.toThrow();
  expect((await record())?.reviewOutcome).not.toBe('order_conversion_requested');
});
test('dismissal is audited once, attachment revisions reopen it, and stale resolutions reject', async () => {
  const fp=(await state()).fingerprint; await Promise.all([dismiss(fp),dismiss(fp,other)]);
  expect((await repo.listEvents(org,id)).filter(e=>e.eventType==='review.ignored')).toHaveLength(1);
  expect(await repo.listRecords(org,{statusGroup:'active',limit:100,offset:0})).toHaveLength(0);
  await repo.createFile({organizationId:org,inboundRecordId:id,sourceFilename:'PO.txt',checksum:'revision'});
  await expect(dismiss(fp)).rejects.toThrow();
  expect(await repo.listRecords(org,{statusGroup:'active',limit:100,offset:0})).toHaveLength(1);
});

test('bulk route removes distinct current and legacy email evidence without deleting source, files or audit', async () => {
  const secondId = randomUUID();
  await db.insert(schema.inboundOrderRecords).values({ id: secondId, organizationId: org, sourceType: 'email', status: 'needs_review',
    sourceMessageId: `gmail-${secondId}`, rawPayloadJson: { subject: 'Second synthetic request', bodyText: 'Second email' } });
  await repo.createFile({ organizationId: org, inboundRecordId: secondId, sourceFilename: 'source.pdf', checksum: 'unchanged-source' });
  const service = new InboundOrderService(repo);
  const listed = await service.listRecords({ organizationId: org, filters: { statusGroup: 'active', limit: 100, offset: 0 } });
  const tokens = Object.fromEntries(listed.records.map(record => [record.id, (record.normalizedPayloadJson as any)?.evidenceFingerprint]));
  expect(tokens[id]).toMatch(/^v1:/);
  expect(tokens[secondId]).toMatch(/^v1:/);
  expect(tokens[id]).not.toBe(tokens[secondId]);
  expect((await repo.getRecord(org, id))?.normalizedPayloadJson?.evidenceFingerprint).toBe(tokens[id]);

  const app = bulkApp();
  const response = await bulkDelete(app, [id, secondId], tokens);
  expect(response.status).toBe(200);
  expect(response.body.data).toMatchObject({ updatedIds: [id, secondId], emailsProcessed: 2, emailsSkipped: 0, actualErrors: [] });
  expect(await repo.listRecords(org, { statusGroup: 'active', limit: 100, offset: 0 })).toHaveLength(0);
  expect(await repo.getRecord(org, secondId)).toMatchObject({ sourceMessageId: `gmail-${secondId}`, rawPayloadJson: { subject: 'Second synthetic request', bodyText: 'Second email' }, status: 'terminal', reviewOutcome: 'deleted' });
  expect(await repo.listFiles(org, secondId)).toHaveLength(1);
  expect((await repo.listEvents(org, secondId)).filter(event => event.eventType === 'review.queue_deleted')).toHaveLength(1);
  await repo.completeEmailImport(org, secondId, user); // Unchanged rediscovery must not reopen the dismissed evidence.
  expect(await repo.listRecords(org, { statusGroup: 'active', limit: 100, offset: 0 })).toHaveLength(0);
  const repeated = await bulkDelete(app, [secondId], { [secondId]: tokens[secondId] });
  expect(repeated.body.data).toMatchObject({ emailsProcessed: 1, emailsSkipped: 0 });
  expect((await repo.listEvents(org, secondId)).filter(event => event.eventType === 'review.queue_deleted')).toHaveLength(1);
  await repo.createFile({ organizationId: org, inboundRecordId: secondId, sourceFilename: 'revision.pdf', checksum: 'new-evidence' });
  await repo.getEvidenceState(org, secondId);
  expect((await repo.getRecord(org, secondId))?.reviewOutcome).toBe('new_evidence_requires_review');
  expect(await repo.listRecords(org, { statusGroup: 'active', limit: 100, offset: 0 })).toHaveLength(1);
});

test('bulk route keeps stale and foreign-tenant rows while removing only current evidence', async () => {
  const secondId = randomUUID();
  await db.insert(schema.inboundOrderRecords).values({ id: secondId, organizationId: org, sourceType: 'email', status: 'needs_review',
    rawPayloadJson: { subject: 'Synthetic stale request', bodyText: 'Original' } });
  const first = (await repo.getEvidenceState(org, id)).fingerprint;
  const stale = (await repo.getEvidenceState(org, secondId)).fingerprint;
  await repo.updateRecordWithEvent({ organizationId: org, inboundRecordId: secondId,
    patch: { rawPayloadJson: { subject: 'Synthetic stale request', bodyText: 'Changed' } },
    event: { actorType: 'system', eventType: 'email.updated' } });
  const response = await bulkDelete(bulkApp(), [id, secondId], { [id]: first, [secondId]: stale });
  expect(response.status).toBe(200);
  expect(response.body.data).toMatchObject({ updatedIds: [id], emailsProcessed: 1, emailsSkipped: 1 });
  expect(response.body.data.actualErrors[0]).toMatchObject({ id: secondId });
  expect((await repo.getRecord(org, secondId))?.status).toBe('needs_review');
  const foreign = await bulkDelete(bulkApp(`foreign-${randomUUID()}`), [secondId], { [secondId]: stale });
  expect(foreign.body.data).toMatchObject({ updatedIds: [], emailsProcessed: 0, emailsSkipped: 1 });
  expect((await repo.listEvents(org, secondId)).filter(event => event.eventType === 'review.queue_deleted')).toHaveLength(0);
});

test('bulk route rejects evidence changed while disposition waits on the PostgreSQL evidence lock', async () => {
  const fingerprint = (await repo.getEvidenceState(org, id)).fingerprint;
  const response = await blockedByEvidence(async repository => bulkDelete(bulkApp(org, repository), [id], { [id]: fingerprint }), async () => {
    await pool.query('update inbound_order_records set raw_payload_json = $1 where id = $2 and organization_id = $3',
      [JSON.stringify({ subject: 'Concurrent revision', bodyText: 'New source evidence' }), id, org]);
  });
  expect(response.body.data).toMatchObject({ updatedIds: [], emailsProcessed: 0, emailsSkipped: 1 });
  expect((await repo.getRecord(org, id))?.status).toBe('needs_review');
  expect((await repo.listEvents(org, id)).filter(event => event.eventType === 'review.queue_deleted')).toHaveLength(0);
});

test('bulk route cannot remove a converted record or its Order', async () => {
  const [order] = await db.insert(schema.orders).values({ organizationId: org, orderNumber: 'BULK-TEST-ORDER', createdByUserId: user }).returning();
  await db.update(schema.inboundOrderRecords).set({ createdOrderId: order.id, status: 'submitted' }).where(and(
    eq(schema.inboundOrderRecords.organizationId, org), eq(schema.inboundOrderRecords.id, id),
  ));
  const fingerprint = (await repo.getEvidenceState(org, id)).fingerprint;
  const response = await bulkDelete(bulkApp(), [id], { [id]: fingerprint });
  expect(response.body.data).toMatchObject({ updatedIds: [], emailsProcessed: 0, emailsSkipped: 1 });
  expect((await repo.getRecord(org, id))?.createdOrderId).toBe(order.id);
  expect(await db.select().from(schema.orders).where(eq(schema.orders.id, order.id))).toHaveLength(1);
  expect((await repo.listEvents(org, id)).filter(event => event.eventType === 'review.queue_deleted')).toHaveLength(0);
});
test('failed event persistence rolls back draft insertion, approval and evidence metadata', async () => {
  const saved=await draft(); const before=await record();
  await expect(repo.createReviewSnapshotWithEvent({snapshot:{organizationId:org,inboundRecordId:id,snapshotType:'approval',payloadJson:{...saved.payloadJson,status:'ready_to_convert'}},
    evidenceSourceSnapshotId:saved.id,recordPatch:{status:'ready'},event:{...event,actorUserId:'nonexistent-user-for-fk-failure'}})).rejects.toThrow();
  expect(await repo.listReviewSnapshots(org,id)).toHaveLength(1); expect(await record()).toEqual(before);
});
test('foreign tenant cannot read evidence, schedule, retry, approve, dismiss or inspect work', async () => {
  await importEmail(); const saved=await draft();
  const foreign=`foreign-${randomUUID()}`;
  await expect(repo.getEvidenceState(foreign,id)).rejects.toThrow();
  await expect(repo.completeEmailImport(foreign,id,user)).rejects.toThrow();
  await expect(repo.retryEmailProcessing(foreign,id,user)).rejects.toThrow();
  expect(await repo.updateRecordWithEvent({organizationId:foreign,inboundRecordId:id,patch:{status:'ignored'},event})).toBeNull();
  await expect(repo.createReviewSnapshotWithEvent({snapshot:{organizationId:foreign,inboundRecordId:id,snapshotType:'approval',payloadJson:saved.payloadJson},event})).rejects.toThrow();
  expect((await queue.view(foreign,id,(await state()).fingerprint)).job).toBeNull();
});

function deferred() { let resolve!:()=>void; const promise=new Promise<void>(r=>{resolve=r;}); return {promise,resolve}; }
function worker(provider: any) {
  const parser=new InboundOrderParsingService(repo,()=>provider,{buildEvidenceBundle:async()=>({items:[],conflicts:[]})} as any);
  return new InboundEmailProcessingWorker(queue,repo,parser,new InboundOrderService(repo),{getSettings:async()=>({inboundEmailIntakeEnabled:true})} as any);
}
const uncertain=()=>inboundOrderParsedDraftSchema.parse({customer:{},order:{},lineItems:[],artwork:[],globalWarnings:[{code:'possible_revision',severity:'warning',message:'Review synthetic request'}],missingDecisions:[]});

async function editablePersistenceFixture(
  customizeParse: (draft: ReturnType<typeof inboundOrderParsedDraftSchema.parse>) => unknown = (draft) => draft,
) {
  const [customer] = await db.insert(schema.customers).values({ organizationId: org, companyName: 'Draft concurrency QA' }).returning();
  const [product] = await db.insert(schema.products).values({ organizationId: org, name: 'Synthetic fixed print', description: 'QA', isActive: true,
    measurementMode: 'quantity_only', pricingMode: 'quantity', pricingProfileKey: 'default' }).returning();
  const [version] = await db.insert(schema.pbv2TreeVersions).values({ organizationId: org, productId: product.id, status: 'ACTIVE', schemaVersion: 2,
    treeJson: { schemaVersion: 2, meta: { fixedDimensions: { widthIn: 24, heightIn: 18 } }, rootNodeIds: ['sides'], nodes: { sides: { id: 'sides', kind: 'question', label: 'Sides',
      input: { type: 'select', required: true, selectionKey: 'sides' }, choices: [{ id: 'single', value: 'single', label: 'Single sided' }, { id: 'double', value: 'double', label: 'Double sided' }] } } } }).returning();
  await db.update(schema.products).set({ pbv2ActiveTreeVersionId: version.id }).where(eq(schema.products.id, product.id));
  const baseParse = inboundOrderParsedDraftSchema.parse({ customer: { companyName: customer.companyName }, order: {},
    lineItems: [{ productName: product.name, quantity: 2, candidateProductIds: [product.id], productCandidates: [{ id: product.id, label: product.name, confidence: 99 }], optionTexts: ['double-sided'] }] });
  const parsed = inboundOrderParsedDraftSchema.parse(customizeParse(baseParse));
  const parseAttempt = await repo.createParseAttempt({ organizationId: org, inboundOrderRecordId: id, status: 'success', parsedDraft: parsed,
    rawResponse: { inboundEvidenceFingerprint: (await state()).fingerprint } });
  const service = new InboundOrderService(repo);
  const initialized = await service.getReviewDraft({ ...identity(), actorUserId: user });
  const input = inboundOrderReviewDraftSaveSchema.parse({ ...initialized, expectedSnapshotId: initialized.snapshotId,
    reviewedOrderJson: { ...initialized.reviewedOrderJson, intent: 'order', fulfillmentType: 'pickup' },
    reviewedCustomerJson: { ...initialized.reviewedCustomerJson, selectedCustomerId: customer.id, selectedCustomerSource: 'staff_selected', unresolvedCustomer: false },
    reviewedLineItemsJson: initialized.reviewedLineItemsJson.map(line => ({ ...line, selectedProductId: product.id, selectedProductSource: 'staff_selected', productUnresolved: false,
      quantity: 28, pbv2TreeVersionId: version.id, pricingReviewJson: { priceOverrideMode: 'override_total_after_margin', priceOverrideValueCents: 16500, priceOverrideSource: 'staff' } })),
    reviewedArtworkJson: { ...initialized.reviewedArtworkJson, status: 'to_follow' },
    missingDecisionsJson: initialized.missingDecisionsJson.map(decision => ({ ...decision, status: 'acknowledged', resolutionNote: 'Isolated staff review' })),
    reviewNotes: 'Staff corrections retained' });
  return { service, initialized, input, parsed, parseAttempt, customer, product, version };
}


test.each(['current', 'split', 'proof-versions', 'upload-navigation'] as const)('inbound PDF artwork stays editable and removable (%s)', async representation => {
  if (['proof-versions', 'upload-navigation'].includes(representation) && process.env.INBOUND_LINE_ARTWORK_BROWSER !== '1') return;
  await configureArchiveTestStorage();
  const filename = representation === 'proof-versions' ? 'Synthetic Sign (SKU# 1602\uF020).pdf' : 'Synthetic Sign (SKU# 1602).pdf';
  const art = await storeInboundPdf(org, user, id, filename, 'artwork', 'Fixture artwork');
  const { service, input, version } = await editablePersistenceFixture();
  const reviewed = inboundOrderReviewDraftSaveSchema.parse({
    ...input,
    reviewedLineItemsJson: input.reviewedLineItemsJson.map(line => ({
      ...line, optionSelectionsJson: { schemaVersion: 2, selected: { sides: { choiceId: 'double', value: 'double' } } },
      pbv2TreeVersionId: version.id,
      artworkLinks: [{ fileId: art.id, fileRecordId: art.fileRecordId, filename, role: 'artwork',
        assignmentSide: 'both', productionQuantity: line.quantity, source: 'staff_selected' }],
    })),
    reviewedArtworkJson: { ...input.reviewedArtworkJson, status: 'supplied', unassignedAttachments: [] },
  });
  const { orderId } = await service.createOrderFromReviewDraft({ ...identity(), actorUserId: user, draft: reviewed });
  const [line] = await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.orderId, orderId));
  const [attachment] = await db.select().from(schema.orderAttachments).where(eq(schema.orderAttachments.orderLineItemId, line.id));
  const relations = await db.select().from(schema.lineItemArtwork).where(eq(schema.lineItemArtwork.lineItemId, line.id));
  expect(relations.map(row => row.side)).toEqual(['both']);
  expect(attachment).toMatchObject({ side: 'both', originalFilename: filename });
  if (representation === 'split') {
    // Persist exactly the previous inbound writer's front and back copies.
    const [original] = relations;
    await db.update(schema.lineItemArtwork).set({ side: 'front' }).where(eq(schema.lineItemArtwork.id, original.id));
    await db.insert(schema.lineItemArtwork).values({ ...original, id: randomUUID(), side: 'back' });
    await db.update(schema.orderAttachments).set({ side: 'front' }).where(eq(schema.orderAttachments.id, attachment.id));
    await db.insert(schema.orderAttachments).values({ ...attachment, id: randomUUID(), side: 'back' });
  }
  const app = express();
  app.use(express.json());
  const auth: express.RequestHandler = (req, _res, next) => {
    Object.assign(req, { user: { id: user, role: 'admin', accountType: 'INTERNAL_USER' }, organizationId: org, actorOrgRole: 'admin', orgRole: 'admin' });
    next();
  };
  const pass: express.RequestHandler = (_req, _res, next) => next();
  const guards = { isAuthenticated: auth, tenantContext: pass, isAdmin: pass, isAdminOrOwner: pass, platformIsAdmin: pass, assertInternalUser: () => true };
  const { registerOrderLineItemFileRoutes } = await import('../routes/orderLineItemFiles.routes');
  registerOrderLineItemFileRoutes(app, guards);
  const url = `/api/orders/${orderId}/line-items/${line.id}/files`;
  if (representation !== 'current' && process.env.INBOUND_LINE_ARTWORK_BROWSER === '1') {
    let sourceQuoteId: string | undefined;
    if (representation === 'proof-versions' || representation === 'upload-navigation') {
      await request(app).delete(url + '/' + attachment.id).expect(200);
    }
    if (representation === 'upload-navigation') {
      await db.insert(schema.orderLineItems).values({ ...line, id: randomUUID(), sortOrder: line.sortOrder + 1, quoteLineItemId: null });
    }
    if (representation === 'proof-versions') {
      await db.update(schema.orderLineItems).set({ requiresProofApproval: true, width: "36", height: "8" }).where(eq(schema.orderLineItems.id, line.id));
      await db.insert(schema.stations).values({ id: randomUUID(), organizationId: org, key: 'prepress', name: 'Prepress', active: true }).onConflictDoNothing();
      const [quote] = await db.insert(schema.quotes).values({ organizationId: org, userId: user, quoteNumber: 4001 }).returning();
      sourceQuoteId = quote.id;
      await db.update(schema.orders).set({ quoteId: quote.id }).where(eq(schema.orders.id, orderId));
      // Loopback fixture setup after the first real browser upload.
      app.post('/api/orders/' + orderId + '/fixture-share-original', async (_req, res) => {
        const [original] = await db.select().from(schema.orderAttachments).where(and(
          eq(schema.orderAttachments.orderId, orderId), eq(schema.orderAttachments.orderLineItemId, line.id),
          eq(schema.orderAttachments.role, 'artwork'),
        )).limit(1);
        if (!original?.fileRecordId) { res.sendStatus(404); return; }
        await db.insert(schema.quoteAttachments).values({
          organizationId: org, quoteId: quote.id, fileRecordId: original.fileRecordId, fileName: filename,
        });
        res.sendStatus(200);
      });
    }
    await db.insert(schema.userOrganizations).values({ organizationId: org, userId: user, role: 'admin', isDefault: true });
    const { registerOrderRoutes } = await import('../routes/orders.routes');
    const { registerArtworkAccessRoutes } = await import('../routes/artworkAccess.routes');
    const { registerAttachmentRoutes } = await import('../routes/attachments.routes');
    await registerAttachmentRoutes(app, guards);
    await registerOrderRoutes(app, guards);
    registerArtworkAccessRoutes(app, guards);
    const transport = sourceQuoteId ? jest.spyOn((await import("../emailService")).emailService, "sendEmail").mockResolvedValue("fixture-proof-delivery") : null;
    if (sourceQuoteId) {
      const { registerProofingRoutes } = await import("../routes/proofing.routes");
      registerProofingRoutes(app, guards);
    }
    const listener = app.listen(0, '127.0.0.1');
    try {
      await new Promise<void>((resolve, reject) => { listener.once('listening', resolve); listener.once('error', reject); });
      const address = listener.address();
      if (!address || typeof address === 'string') throw new Error('Disposable browser backend did not start');
      const child = spawn(process.execPath, ['e2e/local-inbound-workflow/verify-order-artwork.mjs', String(address.port), orderId, line.id, filename, representation],
        { cwd: process.cwd(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let log = '';
      child.stdout.on('data', chunk => { log += chunk; });
      child.stderr.on('data', chunk => { log += chunk; });
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', code => code === 0 ? resolve() : reject(new Error(log)));
      });
      console.info(log.trim());
      if (representation === 'upload-navigation') {
        const persisted = await db.select().from(schema.orderAttachments).where(eq(schema.orderAttachments.orderLineItemId, line.id));
        expect(persisted.map(row => row.fileName).sort()).toEqual(['Banner.jpg', 'Poster.pdf', 'Retry.jpg']);
        return;
      }
      if (sourceQuoteId) {
        const remaining = await db.select().from(schema.orderAttachments).where(eq(schema.orderAttachments.orderLineItemId, line.id));
        const artwork = remaining.filter(row => row.role === 'artwork');
        const proofs = await db.select().from(schema.lineItemProofVersions).where(eq(schema.lineItemProofVersions.lineItemId, line.id));
        expect(artwork).toHaveLength(1);
        expect(proofs).toHaveLength(4);
        expect(proofs.filter(proof => !proof.sentAt)).toEqual(expect.arrayContaining([
          expect.objectContaining({ status: 'superseded', customerVersionNumber: null }),
        ]));
        expect(proofs.filter(proof => proof.sentAt).map(proof => proof.customerVersionNumber).sort()).toEqual([1, 2]);
        expect(transport).toHaveBeenCalledTimes(2);
        const [quoteSource] = await db.select().from(schema.quoteAttachments).where(eq(schema.quoteAttachments.quoteId, sourceQuoteId));
        const proof = remaining.find(row => row.id === proofs[0].proofFileId);
        expect(proof?.fileRecordId).toBeTruthy();
        expect(quoteSource.fileRecordId).not.toBe(artwork[0].fileRecordId);
        const [stored] = await db.select().from(schema.fileRecords).where(eq(schema.fileRecords.id, quoteSource.fileRecordId!));
        expect(stored.lifecycleState).toBe('stored_hot');
        await request(app).delete(url + '/' + proof!.id).expect(409);
        await request(app).patch(url + '/' + proof!.id + '/artwork-side').send({ side: 'back' }).expect(409);
        await db.insert(schema.orderAttachments).values({ ...artwork[0], id: randomUUID() });
        await request(app).delete(url + '/' + artwork[0].id).expect(409);
        const [saved] = await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.id, line.id));
        expect(saved).toMatchObject({ quantity: line.quantity, unitPrice: line.unitPrice, totalPrice: line.totalPrice });
        expect((await db.select().from(schema.orderAuditLog).where(eq(schema.orderAuditLog.orderId, orderId)))
          .filter(row => row.actionType === 'artwork_relationship_repaired')).toHaveLength(0);
      }
    } finally {
      transport?.mockRestore();
      await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
    }
  } else {
    const loaded = await request(app).get(url).expect(200);
    expect(loaded.body.data).toEqual([expect.objectContaining({ id: attachment.id, fileName: filename, originalFilename: filename, side: 'both' })]);
    const target = `${url}/${attachment.id}`;
    await request(app).patch(target + '/artwork-allocation').send({ role: 'artwork', productionQuantity: 28 }).expect(200);
    expect((await request(app).get(url)).body.data[0]).toMatchObject({ productionQuantity: 28 });
    if (representation === 'current') {
      await request(app).patch(target + '/artwork-side').send({ side: 'front' }).expect(200);
      expect((await request(app).get(url)).body.data[0]).toMatchObject({ side: 'front' });
    }
    // A second order-level link to the same bytes must survive the line removal.
    const [otherLink] = await db.insert(schema.orderAttachments).values({ orderId, fileRecordId: art.fileRecordId, fileName: filename, role: 'reference' }).returning();
    await request(app).delete(target).expect(200);
    await request(app).delete(target).expect(404).expect(({ body }) => {
      expect(body.code).toBe('ORDER_ARTWORK_NOT_FOUND');
    });
    expect(await db.select().from(schema.orderAttachments).where(eq(schema.orderAttachments.id, otherLink.id))).toHaveLength(1);
  }
  if (representation !== 'proof-versions') expect((await request(app).get(url).expect(200)).body.data).toEqual([]);
  const original = await repo.getFile(org, id, art.id);
  expect(original).toMatchObject({ sourceFilename: filename, fileRecordId: art.fileRecordId, status: 'available' });
  const [originalRecord] = await db.select().from(schema.fileRecords).where(eq(schema.fileRecords.id, art.fileRecordId!));
  expect(originalRecord.lifecycleState).toBe('stored_hot');
}, 300_000);

test.each(['eod', 'time'] as const)('deadline %s survives inbound save/reload, reparse, explicit reconciliation and Prepress conversion', async kind => {
  await db.update(schema.organizations).set({settings:{timezone:'America/Indiana/Indianapolis'}}).where(eq(schema.organizations.id,org));
  const requested={date:'2026-11-10',kind,localTime:kind==='time'?'23:30':null,timezone:null,instant:null,sourceText:'November 10, 2026, end of day / specific customer deadline'};
  const {service,input,parsed}=await editablePersistenceFixture(draft => ({ ...draft, order: { ...draft.order, requestedDeadline: requested } }));
  expect(input.reviewedOrderJson.deadlineJson).toEqual({ requested, accepted: null });
  const accepted={...requested,date:'2026-11-11'};
  const submission=inboundOrderReviewDraftSaveSchema.parse({...input,reviewedOrderJson:{...input.reviewedOrderJson,dueDate:accepted.date,deadlineJson:{requested,accepted}},reviewedLineItemsJson:input.reviewedLineItemsJson.map(line=>({...line,quantitySource:'staff_selected'}))});
  const saved=await service.saveReviewDraft({...identity(),actorUserId:user,draft:submission});
  const readback=await new InboundOrderService(other).getReviewDraft({...identity(),actorUserId:user});
  expect(readback.reviewedOrderJson.deadlineJson).toEqual({requested,accepted});
  await repo.createParseAttempt({organizationId:org,inboundOrderRecordId:id,status:'success',parsedDraft:{...parsed,order:{...parsed.order,requestedDeadline:{...requested,date:'2026-11-12'}}},rawResponse:{inboundEvidenceFingerprint:(await state()).fingerprint}});
  expect((await new InboundOrderService(other).getReviewDraft({...identity(),actorUserId:user})).reviewedOrderJson.deadlineJson).toEqual({requested,accepted});
  const reconciled=await service.refreshReviewDraftFromLatestParse({...identity(),actorUserId:user,expectedSnapshotId:saved.snapshotId});
  expect(reconciled.reviewedOrderJson.deadlineJson).toEqual({requested,accepted});
  await expect(service.saveReviewDraft({...identity(),actorUserId:user,draft:{...submission,expectedSnapshotId:saved.snapshotId}})).rejects.toThrow('Saved draft changed');
  await db.insert(schema.stations).values({id:randomUUID(),organizationId:org,key:'prepress',name:'Prepress',active:true});
  const result=await service.createOrderFromReviewDraft({...identity(),actorUserId:user,draft:inboundOrderReviewDraftSaveSchema.parse({...reconciled,expectedSnapshotId:reconciled.snapshotId})});
  const order=await new OrdersRepository(secondDb as any).getOrderById(org,result.orderId);
  expect(order?.deadlineJson?.requested).toMatchObject({date:'2026-11-10',kind,sourceText:requested.sourceText});
  expect(order?.deadlineJson?.accepted).toMatchObject({date:'2026-11-11',kind,timezone:'America/Indiana/Indianapolis',instant:kind==='time'?'2026-11-12T04:30:00.000Z':null});
  expect(order?.dueDate?.slice(0,10)).toBe('2026-11-11');
  expect(order?.requestedDueDate?.slice(0,10)).toBe('2026-11-10');
  expect(order?.lineItems[0]).toMatchObject({quantity:28,totalPrice:165,workflowState:'ready_for_prepress'});
});

async function senderIdentityFixture(kind = 'contact') {
  const email = 'qa-buyer@example.invalid';
  const [customer] = await db.insert(schema.customers).values({ organizationId: org, companyName: 'Synthetic sender customer',
    email: kind === 'customer' || kind === 'both' || kind === 'duplicate-customer' ? email : 'billing@example.invalid' }).returning();
  const [alternative] = await db.insert(schema.customers).values({ organizationId: org, companyName: 'Synthetic alternative customer', email: kind === 'duplicate-customer' ? email : 'alternative@example.invalid' }).returning();
  const contacts = [];
  if (kind !== 'customer' && kind !== 'unknown' && kind !== 'duplicate-customer') {
    const [contact] = await db.insert(schema.customerContacts).values({ organizationId: org, firstName: 'Synthetic', lastName: 'Buyer', email }).returning();
    contacts.push(contact);
    await db.insert(schema.customerContactLinks).values({ organizationId: org, customerId: customer.id, contactId: contact.id });
    if (kind === 'duplicate-contact') {
      const [duplicate] = await db.insert(schema.customerContacts).values({ organizationId: org, firstName: 'Another', lastName: 'Buyer', email }).returning();
      contacts.push(duplicate);
      await db.insert(schema.customerContactLinks).values({ organizationId: org, customerId: customer.id, contactId: duplicate.id });
    }
    if (kind === 'multiple-links') await db.insert(schema.customerContactLinks).values({ organizationId: org, customerId: alternative.id, contactId: contact.id });
  }
  await db.update(schema.inboundOrderRecords).set({ rawPayloadJson: { sender: { name: 'Synthetic Buyer', email: '  QA-BUYER@example.invalid  ' },
    subject: 'Synthetic sender lookup', bodyText: 'Use the existing customer' } }).where(eq(schema.inboundOrderRecords.id, id));
  await importEmail();
  const parsed = inboundOrderParsedDraftSchema.parse({ customer: kind === 'unknown' ? {
    customerCandidates: [{ id: customer.id, label: customer.companyName, confidence: 100, reason: 'Synthetic AI guess' }] } : {}, order: {}, lineItems: [] });
  const attempt = await repo.createParseAttempt({ organizationId: org, inboundOrderRecordId: id, status: 'success', parsedDraft: parsed,
    rawResponse: { inboundEvidenceFingerprint: (await state()).fingerprint } });
  const service = new InboundOrderService(repo);
  return { customer, alternative, contacts, parsed, attempt, service, email };
}

test.each(['contact', 'both', 'customer', 'duplicate-customer', 'duplicate-contact', 'multiple-links', 'unknown'])('exact sender matching uses current tenant CRM relationships: %s', async kind => {
  const fixture = await senderIdentityFixture(kind);
  const before = await db.select({ id: schema.customers.id }).from(schema.customers).where(eq(schema.customers.organizationId, org));
  const draft = await fixture.service.getReviewDraft({ ...identity(), actorUserId: user });
  if (kind === 'duplicate-contact' || kind === 'multiple-links' || kind === 'duplicate-customer') {
    expect(draft.reviewedCustomerJson).toMatchObject({
      selectedCustomerId: kind === 'duplicate-contact' ? fixture.customer.id : null,
      selectedContactId: null, senderMatch: { status: 'ambiguous' },
    });
    expect(draft.reviewedCustomerJson.senderMatch?.candidates).toHaveLength(2);
    if (kind === 'duplicate-contact') expect(draft.validationErrors.join(' ')).not.toContain('multiple customer/contact relationships');
    else expect(draft.validationErrors.join(' ')).toContain('multiple customer/contact relationships');
  } else if (kind === 'unknown') {
    expect(draft.reviewedCustomerJson).toMatchObject({ selectedCustomerId: null, selectedContactId: null, senderMatch: { status: 'none' } });
  } else {
    expect(draft.reviewedCustomerJson).toMatchObject({ selectedCustomerId: fixture.customer.id,
      selectedContactId: kind === 'customer' ? null : fixture.contacts[0].id,
      senderMatch: { email: fixture.email, status: 'matched' } });
  }
  expect(await db.select({ id: schema.customers.id }).from(schema.customers).where(eq(schema.customers.organizationId, org))).toEqual(before);
  expect((await new InboundOrderService(other).getReviewDraft({ ...identity(), actorUserId: user })).reviewedCustomerJson).toEqual(draft.reviewedCustomerJson);
});

test('a document-specific PO matches its buyer independently of attachment trust and retains explicit CRM choices', async () => {
  await configureArchiveTestStorage();
  const buyerName = 'Fixture Brand Press';
  const [buyer] = await db.insert(schema.customers).values({ organizationId: org, companyName: buyerName, email: 'accounts@buyer.invalid' }).returning();
  const [supplier] = await db.insert(schema.customers).values({ organizationId: org, companyName: 'Fixture Supplier' }).returning();
  const [contact] = await db.insert(schema.customerContacts).values({ organizationId: org, firstName: 'Jane', lastName: 'Buyer', email: 'jane@buyer.invalid' }).returning();
  await db.insert(schema.customerContactLinks).values({ organizationId: org, customerId: buyer.id, contactId: contact.id });
  await repo.createEmailTrustRule({ organizationId: org, ruleType: 'sender_email_exact', ruleValue: 'trusted@forwarder.invalid', enabled: true, createdByUserId: user });
  const service = new InboundOrderService(repo);
  const provider = jest.fn(async ({ user: prompt }: { user: string }) => {
    expect(prompt).toContain(buyerName);
    expect(prompt).toContain('Fixture Supplier');
    const extracted = inboundOrderParsedDraftSchema.parse({
      customer: { companyName: buyerName, sourceName: 'Jane Buyer' }, order: { poNumber: '153265' }, lineItems: [],
    });
    return { provider: 'fixture', model: 'buyer-test', rawText: JSON.stringify(extracted), parsed: extracted, requestMetadata: {} };
  });
  const parser = new InboundOrderParsingService(repo, () => ({ generateJson: provider }) as any,
    undefined, undefined, undefined, async () => false);
  const app = express();
  app.use(express.json());
  registerInboundOrderRoutes(app, {
    isAuthenticated: (req: any, _res: any, next: () => void) => {
      req.user = { id: user, role: 'admin', accountType: 'INTERNAL_USER' }; next();
    },
    tenantContext: (req: any, _res: any, next: () => void) => {
      req.organizationId = org; req.actorOrgRole = 'admin'; req.orgRole = 'admin'; next();
    },
    assertInternalUser: () => true,
    inboundOrderService: service, inboundOrderParsingService: parser, inboundOrdersRepository: repo,
  });

  const open = async (sender: string) => {
    const parentId = randomUUID();
    await db.insert(schema.inboundOrderRecords).values({
      id: parentId, organizationId: org, sourceType: 'email', status: 'needs_review',
      rawPayloadJson: { subject: "Forwarded purchase order", sender: { email: sender } },
    });
    const file = await storeInboundPdf(org, user, parentId, 'PO 153265.pdf', 'po',
      'Purchase Order Number: 153265\nCustomer Name: Fixture Brand Press\nContact: Jane Buyer\nSupplier: Fixture Supplier');
    const opened = await request(app).post('/api/inbound-orders/' + parentId + '/purchase-order-reviews').send({ fileId: file.id }).expect(201);
    const reviewId = opened.body.data.reviewId;
    const base = '/api/inbound-orders/' + reviewId;
    await request(app).post(base + '/parse').send({}).expect(200);
    const detail = (await request(app).get(base).expect(200)).body.data;
    const draft = (await request(app).get(base + '/review-draft').expect(200)).body.data;
    return { reviewId, detail, draft };
  };

  const trusted = await open('trusted@forwarder.invalid');
  const untrusted = await open('untrusted@elsewhere.invalid');
  for (const result of [trusted, untrusted]) {
    expect(result.draft.reviewedCustomerJson).toMatchObject({
      selectedCustomerId: buyer.id, selectedCustomerSource: 'crm_match', selectedContactId: contact.id,
    });
    expect(result.draft.reviewedCustomerJson.selectedCustomerId).not.toBe(supplier.id);
  }
  expect(trusted.detail.record).toMatchObject({ senderTrustStatus: 'trusted_sender', attachmentDownloadPolicy: 'auto_download_allowed' });
  expect(untrusted.detail.record).toMatchObject({ senderTrustStatus: 'untrusted', attachmentDownloadPolicy: 'pending_trust' });
  expect(provider).toHaveBeenCalledTimes(2);

  const [snapshot] = await db.select().from(schema.inboundOrderReviewSnapshots).where(eq(schema.inboundOrderReviewSnapshots.id, untrusted.draft.snapshotId));
  await db.update(schema.inboundOrderReviewSnapshots).set({ payloadJson: { ...snapshot.payloadJson, reviewedCustomerJson: {
    ...untrusted.draft.reviewedCustomerJson, buyerMatch: null, selectedCustomerId: null, selectedContactId: null,
    selectedCustomerSource: null, selectedContactSource: null,
  } } }).where(eq(schema.inboundOrderReviewSnapshots.id, snapshot.id));
  const repaired = await service.getReviewDraft({ organizationId: org, inboundRecordId: untrusted.reviewId, actorUserId: user });
  expect(repaired.reviewedCustomerJson.selectedCustomerId).toBe(buyer.id);
  expect(provider).toHaveBeenCalledTimes(2);

  await db.update(schema.customerContacts).set({ status: 'archived' }).where(eq(schema.customerContacts.id, contact.id));
  const noContact = await open('untrusted@elsewhere.invalid');
  expect(noContact.draft.reviewedCustomerJson).toMatchObject({ selectedCustomerId: buyer.id, selectedContactId: null, unresolvedContact: true });
  const [duplicate] = await db.insert(schema.customers).values({ organizationId: org, companyName: buyerName, email: 'different-account@buyer.invalid' }).returning();
  const ambiguous = await open('untrusted@elsewhere.invalid');
  expect(ambiguous.draft.reviewedCustomerJson.selectedCustomerId).toBeNull();
  expect(ambiguous.draft.reviewedCustomerJson.buyerMatch.candidates.map((match: { customerId: string }) => match.customerId).sort())
    .toEqual([buyer.id, duplicate.id].sort());

  const target = { organizationId: org, inboundRecordId: ambiguous.reviewId, actorUserId: user };
  const overridden = await service.saveReviewDraft({ ...target, draft: inboundOrderReviewDraftSaveSchema.parse({
    ...ambiguous.draft, expectedSnapshotId: ambiguous.draft.snapshotId,
    reviewedCustomerJson: { ...ambiguous.draft.reviewedCustomerJson, selectedCustomerId: duplicate.id, selectedCustomerSource: 'staff_selected',
      selectedContactId: null, selectedContactSource: 'staff_selected', unresolvedCustomer: false, unresolvedContact: false },
  }) });
  await request(app).post('/api/inbound-orders/' + ambiguous.reviewId + '/parse').send({}).expect(200);
  const refreshed = await service.refreshReviewDraftFromLatestParse({ ...target, expectedSnapshotId: overridden.snapshotId });
  expect(refreshed.reviewedCustomerJson).toMatchObject({
    selectedCustomerId: duplicate.id, selectedCustomerSource: 'staff_selected', selectedContactId: null, selectedContactSource: 'staff_selected',
  });

  await db.update(schema.customers).set({ status: 'archived' }).where(eq(schema.customers.id, buyer.id));
  await db.update(schema.customers).set({ status: 'archived' }).where(eq(schema.customers.id, duplicate.id));
  await db.update(schema.customers).set({ email: 'supplier@forwarder.invalid' }).where(eq(schema.customers.id, supplier.id));
  const differentSenderCustomer = await open('supplier@forwarder.invalid');
  expect(differentSenderCustomer.draft.reviewedCustomerJson).toMatchObject({
    selectedCustomerId: null, buyerMatch: { companyName: buyerName, candidates: [] },
    senderMatch: { status: 'matched', candidates: [expect.objectContaining({ customerId: supplier.id })] },
  });
}, 90_000);

test('sender matching ignores foreign and archived contacts and uses literal email equality', async () => {
  const { service, customer, contacts, email } = await senderIdentityFixture();
  const foreign = `foreign-${randomUUID()}`;
  await db.insert(schema.organizations).values({ id: foreign, name: 'Synthetic foreign tenant', slug: foreign });
  const [foreignContact] = await db.insert(schema.customerContacts).values({ organizationId: foreign, firstName: 'Foreign', lastName: 'Buyer', email }).returning();
  await expect(db.insert(schema.customerContactLinks).values({ organizationId: foreign, customerId: customer.id, contactId: foreignContact.id }))
    .rejects.toThrow('Company contact relationship must stay in the same organization');
  const [foreignCustomer] = await db.insert(schema.customers).values({ organizationId: foreign, companyName: customer.companyName }).returning();
  await db.insert(schema.customerContactLinks).values({ organizationId: foreign, customerId: foreignCustomer.id, contactId: foreignContact.id });
  const [archived] = await db.insert(schema.customerContacts).values({ organizationId: org, firstName: 'Archived', lastName: 'Buyer', email, status: 'archived' }).returning();
  await db.insert(schema.customerContactLinks).values({ organizationId: org, customerId: customer.id, contactId: archived.id });
  const matched = await service.getReviewDraft({ ...identity(), actorUserId: user });
  expect(matched.reviewedCustomerJson).toMatchObject({ selectedCustomerId: customer.id, selectedContactId: contacts[0].id });
  expect(await repo.searchCustomerContacts(org, null, 'qa_buyer@example.invalid', 2, { exactEmail: true })).toEqual([]);
  await expect(new InboundOrderService(other).getReviewDraft({ organizationId: foreign, inboundRecordId: id, actorUserId: user })).rejects.toThrow();
});

test('legacy sender backfill is idempotent, retains draft fields and old parse coverage, and rejects stale saves', async () => {
  const { service, customer, contacts, parsed, attempt } = await senderIdentityFixture();
  const initial = await service.getReviewDraft({ ...identity(), actorUserId: user });
  const [snapshot] = await db.select().from(schema.inboundOrderReviewSnapshots).where(eq(schema.inboundOrderReviewSnapshots.id, initial.snapshotId!));
  const payload = snapshot.payloadJson as any;
  await db.update(schema.inboundOrderReviewSnapshots).set({ payloadJson: { ...payload, reviewNotes: 'Preserve legacy notes', reviewedCustomerJson: {
    ...payload.reviewedCustomerJson, selectedCustomerId: null, selectedContactId: null, selectedCustomerSource: null, selectedContactSource: null,
    unresolvedCustomer: true, unresolvedContact: true, senderMatch: null } } }).where(eq(schema.inboundOrderReviewSnapshots.id, snapshot.id));
  await repo.createParseAttempt({ organizationId: org, inboundOrderRecordId: id, status: 'success', parsedDraft: parsed,
    rawResponse: { inboundEvidenceFingerprint: (await state()).fingerprint } });
  const repaired = await service.getReviewDraft({ ...identity(), actorUserId: user });
  expect(repaired).toMatchObject({ reviewNotes: 'Preserve legacy notes', sourceParseAttemptId: attempt.id, hasNewerParse: true,
    reviewedCustomerJson: { selectedCustomerId: customer.id, selectedContactId: contacts[0].id } });
  expect(repaired.evidenceFingerprint).toBe(initial.evidenceFingerprint);
  expect((await new InboundOrderService(other).getReviewDraft({ ...identity(), actorUserId: user })).snapshotId).toBe(repaired.snapshotId);
  await expect(service.saveReviewDraft({ ...identity(), actorUserId: user,
    draft: inboundOrderReviewDraftSaveSchema.parse({ ...initial, expectedSnapshotId: initial.snapshotId }) })).rejects.toThrow('Saved draft changed');
});

test('legacy unmatched identity can repair after staff saved other fields without refreshing their draft', async () => {
  const { service, customer, contacts } = await senderIdentityFixture();
  const initial = await service.getReviewDraft({ ...identity(), actorUserId: user });
  const [snapshot] = await db.select().from(schema.inboundOrderReviewSnapshots).where(eq(schema.inboundOrderReviewSnapshots.id, initial.snapshotId!));
  const payload = snapshot.payloadJson as any;
  const unmatched = { ...payload.reviewedCustomerJson, selectedCustomerId: null, selectedContactId: null,
    selectedCustomerSource: null, selectedContactSource: null, senderMatch: null, unresolvedCustomer: true, unresolvedContact: true };
  await db.update(schema.inboundOrderReviewSnapshots).set({ payloadJson: { ...payload, reviewedCustomerJson: unmatched } }).where(eq(schema.inboundOrderReviewSnapshots.id, snapshot.id));
  const saved = await service.saveReviewDraft({ ...identity(), actorUserId: user, draft: inboundOrderReviewDraftSaveSchema.parse({ ...initial,
    expectedSnapshotId: initial.snapshotId, reviewedCustomerJson: unmatched, reviewNotes: 'Retain staff-saved notes',
    reviewedOrderJson: { ...initial.reviewedOrderJson, poNumber: 'STAFF-PO-28' } }) });
  const repaired = await new InboundOrderService(other).getReviewDraft({ ...identity(), actorUserId: user });
  expect(repaired.snapshotId).not.toBe(saved.snapshotId);
  expect(repaired).toMatchObject({ reviewNotes: 'Retain staff-saved notes', reviewedOrderJson: { poNumber: 'STAFF-PO-28' },
    reviewedCustomerJson: { selectedCustomerId: customer.id, selectedContactId: contacts[0].id } });
  expect(repaired.evidenceFingerprint).toBe(saved.evidenceFingerprint);
});

test('staff identity survives reparse, reconciliation and persistence and reaches held Prepress Order unchanged', async () => {
  const sender = await senderIdentityFixture();
  const fixture = await editablePersistenceFixture(draft => ({
    ...draft, customer: { ...draft.customer, companyName: sender.customer.companyName },
  }));
  expect(fixture.initialized.reviewedCustomerJson.selectedCustomerId).toBe(sender.customer.id);
  const [contact] = await db.insert(schema.customerContacts).values({ organizationId: org, firstName: 'Staff', lastName: 'Chosen', email: 'staff-chosen@example.invalid' }).returning();
  await db.insert(schema.customerContactLinks).values({ organizationId: org, customerId: fixture.customer.id, contactId: contact.id });
  const input = { ...fixture.input, reviewedCustomerJson: { ...fixture.input.reviewedCustomerJson, selectedCustomerSource: 'staff_selected' as const,
    selectedContactId: contact.id, selectedContactSource: 'staff_selected' as const } };
  const saved = await fixture.service.saveReviewDraft({ ...identity(), actorUserId: user, draft: input });
  await repo.createParseAttempt({ organizationId: org, inboundOrderRecordId: id, status: 'success', parsedDraft: fixture.parsed,
    rawResponse: { inboundEvidenceFingerprint: (await state()).fingerprint } });
  const afterParse = await new InboundOrderService(other).getReviewDraft({ ...identity(), actorUserId: user });
  expect(afterParse.snapshotId).toBe(saved.snapshotId);
  const reconciled = await fixture.service.refreshReviewDraftFromLatestParse({ ...identity(), actorUserId: user, expectedSnapshotId: saved.snapshotId });
  expect(reconciled.reviewedCustomerJson).toMatchObject({ selectedCustomerId: fixture.customer.id, selectedContactId: contact.id,
    selectedCustomerSource: 'staff_selected', selectedContactSource: 'staff_selected' });
  await db.insert(schema.stations).values({ id: randomUUID(), organizationId: org, key: 'prepress', name: 'Prepress', active: true });
  const converted = await fixture.service.createOrderFromReviewDraft({ ...identity(), actorUserId: user,
    draft: inboundOrderReviewDraftSaveSchema.parse({ ...input, expectedSnapshotId: reconciled.snapshotId }) });
  const order = await new OrdersRepository(secondDb as any).getOrderById(org, converted.orderId);
  expect(order).toMatchObject({ customerId: fixture.customer.id, contactId: contact.id });
  expect(order?.lineItems[0]).toMatchObject({ quantity: 28, totalPrice: 165, workflowState: 'ready_for_prepress' });
});

test('concurrent staff save wins over automatic sender backfill without a second write', async () => {
  const { service, alternative } = await senderIdentityFixture();
  const initial = await service.getReviewDraft({ ...identity(), actorUserId: user });
  const [snapshot] = await db.select().from(schema.inboundOrderReviewSnapshots).where(eq(schema.inboundOrderReviewSnapshots.id, initial.snapshotId!));
  const payload = snapshot.payloadJson as any;
  await db.update(schema.inboundOrderReviewSnapshots).set({ payloadJson: { ...payload, reviewedCustomerJson: { ...payload.reviewedCustomerJson,
    selectedCustomerId: null, selectedContactId: null, selectedCustomerSource: null, selectedContactSource: null, senderMatch: null } } }).where(eq(schema.inboundOrderReviewSnapshots.id, snapshot.id));
  let entered!: () => void; let release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const lookup = jest.spyOn(repo, 'searchCustomers').mockImplementationOnce(async (...args) => { entered(); await gate; return new InboundOrdersRepository(db).searchCustomers(...args); });
  try {
    const pending = service.getReviewDraft({ ...identity(), actorUserId: user });
    await started;
    const saved = await new InboundOrderService(other).saveReviewDraft({ ...identity(), actorUserId: user,
      draft: inboundOrderReviewDraftSaveSchema.parse({ ...initial, expectedSnapshotId: initial.snapshotId, reviewedCustomerJson: {
        ...initial.reviewedCustomerJson, selectedCustomerId: alternative.id, selectedContactId: null, selectedCustomerSource: 'staff_selected', selectedContactSource: 'staff_selected' } }) });
    release();
    const read = await pending;
    expect(read.snapshotId).toBe(saved.snapshotId);
    expect(read.reviewedCustomerJson.selectedCustomerId).toBe(alternative.id);
    expect(await other.listReviewSnapshots(org, id)).toHaveLength(2);
  } finally { release(); lookup.mockRestore(); }
});

test('staff-cleared identity stays cleared through reads, reparse and explicit reconciliation', async () => {
  const { service, parsed } = await senderIdentityFixture();
  const initial = await service.getReviewDraft({ ...identity(), actorUserId: user });
  const cleared = await service.saveReviewDraft({ ...identity(), actorUserId: user, draft: inboundOrderReviewDraftSaveSchema.parse({ ...initial,
    expectedSnapshotId: initial.snapshotId, reviewedCustomerJson: { ...initial.reviewedCustomerJson, selectedCustomerId: null, selectedContactId: null,
      selectedCustomerSource: 'staff_selected', selectedContactSource: 'staff_selected', unresolvedCustomer: false, unresolvedContact: false } }) });
  await repo.createParseAttempt({ organizationId: org, inboundOrderRecordId: id, status: 'success', parsedDraft: parsed,
    rawResponse: { inboundEvidenceFingerprint: (await state()).fingerprint } });
  expect((await new InboundOrderService(other).getReviewDraft({ ...identity(), actorUserId: user })).snapshotId).toBe(cleared.snapshotId);
  const reconciled = await service.refreshReviewDraftFromLatestParse({ ...identity(), actorUserId: user, expectedSnapshotId: cleared.snapshotId });
  expect(reconciled.reviewedCustomerJson).toMatchObject({ selectedCustomerId: null, selectedContactId: null, selectedCustomerSource: 'staff_selected' });
  expect(reconciled.validationErrors.join(' ')).toContain('Select a customer');
});

test('source evidence changing during sender backfill rejects the automatic update and retains reconciliation', async () => {
  const { service } = await senderIdentityFixture();
  const initial = await service.getReviewDraft({ ...identity(), actorUserId: user });
  const [snapshot] = await db.select().from(schema.inboundOrderReviewSnapshots).where(eq(schema.inboundOrderReviewSnapshots.id, initial.snapshotId!));
  const payload = snapshot.payloadJson as any;
  await db.update(schema.inboundOrderReviewSnapshots).set({ payloadJson: { ...payload, reviewedCustomerJson: { ...payload.reviewedCustomerJson,
    selectedCustomerId: null, selectedContactId: null, selectedCustomerSource: null, selectedContactSource: null, senderMatch: null } } }).where(eq(schema.inboundOrderReviewSnapshots.id, snapshot.id));
  const lookup = jest.spyOn(repo, 'searchCustomers').mockImplementationOnce(async (...args) => {
    await change(other, 'Source changed while CRM lookup was pending');
    return new InboundOrdersRepository(db).searchCustomers(...args);
  });
  try {
    const read = await service.getReviewDraft({ ...identity(), actorUserId: user });
    expect(read.snapshotId).toBe(initial.snapshotId);
    expect(read.evidenceReviewRequired).toBe(true);
    expect(read.reviewedCustomerJson.selectedCustomerId).toBeNull();
    expect(await other.listReviewSnapshots(org, id)).toHaveLength(1);
  } finally { lookup.mockRestore(); }
});

test('inbound Quote HTTP uses canonical numbering and preserves reviewed price, source and idempotent linkage',async()=>{
  const {input,service}=await editablePersistenceFixture();
  const saved=await service.saveReviewDraft({...identity(),actorUserId:user,draft:{...input,reviewedArtworkJson:{...input.reviewedArtworkJson,status:'to_follow',notes:'Customer artwork pending.'}}});
  const app=bulkApp(),create=()=>request(app).post(`/api/inbound-orders/${id}/create-quote-draft`).send({expectedSnapshotId:saved.snapshotId});
  const first=await create();expect(first.body).toMatchObject({success:true,data:{quote:{id:expect.any(String)}}});const [quote]=await db.select().from(schema.quotes).where(eq(schema.quotes.organizationId,org));
  expect(first.body.data.quote.id).toBe(quote.id);expect(quote.jobNumber).toBeGreaterThan(0);const [line]=await db.select().from(schema.quoteLineItems).where(eq(schema.quoteLineItems.quoteId,quote.id));
  expect(line.specsJson).toMatchObject({inboundRecordId:id,inboundReviewSnapshotId:saved.snapshotId});expect(Number(line.linePrice)).toBe(165);
  expect((await create()).status).toBe(200);expect(await db.select().from(schema.quotes).where(eq(schema.quotes.organizationId,org))).toHaveLength(1);
});

test('explicit missing-artwork decision survives Save Draft, creates one held Prepress Order, and stays completed with failed Gmail acknowledgement', async () => {
  const [mailbox] = await db.insert(schema.inboundEmailMailboxes).values({ organizationId: org, provider: 'gmail', name: 'Synthetic paused mailbox', emailAddress: 'qa@example.invalid', enabled: false, settingsJson: { gmailAcknowledgementEnabled: true }, authJson: {} }).returning();
  await db.update(schema.inboundOrderRecords).set({ sourceMessageId: 'synthetic-message', rawPayloadJson: { provider: 'gmail', mailbox: { id: mailbox.id, emailAddress: mailbox.emailAddress }, messageId: 'synthetic-message', subject: 'Synthetic request', bodyText: 'Artwork will follow' } }).where(eq(schema.inboundOrderRecords.id, id));
  const { input, service } = await editablePersistenceFixture();
  await db.insert(schema.stations).values({ id: randomUUID(), organizationId: org, key: 'prepress', name: 'Prepress', active: true });
  const submission = { ...input, reviewedArtworkJson: { ...input.reviewedArtworkJson, status: 'to_follow' as const, notes: 'Customer artwork to follow; prepare in Prepress.' } };
  const saved = await service.saveReviewDraft({ ...identity(), actorUserId: user, draft: submission });
  const readback = await new InboundOrderService(other).getReviewDraft({ ...identity(), actorUserId: user });
  expect(readback.reviewedArtworkJson).toMatchObject({ status: 'to_follow', notes: submission.reviewedArtworkJson.notes });
  expect(await secondDb.select().from(schema.orders).where(eq(schema.orders.organizationId, org))).toHaveLength(0);
  const created = await service.createOrderFromReviewDraft({ ...identity(), actorUserId: user, draft: { ...submission, expectedSnapshotId: saved.snapshotId } });
  const order = await new OrdersRepository(secondDb as any).getOrderById(org, created.orderId);
  const line = order!.lineItems[0];
  expect(line).toMatchObject({ requiresPrepress: true, workflowState: 'ready_for_prepress', quantity: 28, totalPrice: 165 });
  expect(line.productionNotes).toContain(submission.reviewedArtworkJson.notes);
  expect((line.specsJson as any).inbound).toMatchObject({ artworkBypassed: true, artworkBypassReason: submission.reviewedArtworkJson.notes });
  const owners = await secondDb.select().from(schema.productionJobs).where(and(eq(schema.productionJobs.organizationId, org), eq(schema.productionJobs.lineItemId, line.id)));
  expect(owners).toHaveLength(1); expect(owners[0].stationKey).toBe('prepress');
  expect(await secondDb.select().from(schema.orderAttachments).where(eq(schema.orderAttachments.orderId, order!.id))).toHaveLength(0);
  const detail = await new InboundOrderService(other).getDetail(identity());
  expect(detail?.linkedOrder).toEqual({ id: order!.id, orderNumber: order!.orderNumber, prepressLineItemId: line.id });
  // Gmail bookkeeping is independent of evidence and Order queue membership.
  const [ack] = await db.select().from(schema.inboundGmailAcknowledgements).where(eq(schema.inboundGmailAcknowledgements.organizationId, org));
  expect(ack).toMatchObject({ orderId: order!.id, status: 'reconnect_required' });
  await db.update(schema.inboundGmailAcknowledgements).set({ status: 'failed', errorCode: 'SYNTHETIC_PROVIDER_FAILURE' }).where(eq(schema.inboundGmailAcknowledgements.id, ack.id));
  await new InboundGmailAcknowledgementRepository(db).retry(org, ack.id, user);
  expect(await db.select().from(schema.inboundGmailAcknowledgements).where(eq(schema.inboundGmailAcknowledgements.organizationId, org))).toHaveLength(1);
  expect(await repo.listRecords(org, { statusGroup: 'active', limit: 50, offset: 0 })).toHaveLength(0);
  const history = await repo.listRecords(org, { statusGroup: 'converted', limit: 50, offset: 0 });
  expect(history).toMatchObject([{ id, linkedOrderNumber: order!.orderNumber }]);
  expect((await new InboundOrderService(other).createOrderFromReviewDraft({ ...identity(), actorUserId: user, draft: submission })).orderId).toBe(order!.id);
  expect(await new InboundOrderService(other).getDetail({ organizationId: 'foreign', inboundRecordId: id })).toBeNull();
  const report = await auditInboundOrderConversions(secondDb as any, org, [id]);
  expect(report[0]).toMatchObject({ linkedOrderId: order!.id, suspectedDuplicate: false, candidateOrders: [{ id: order!.id }] });
  const [duplicate] = await db.insert(schema.orders).values({ organizationId: org, customerId: order!.customerId, orderNumber: 'QA-SUSPECT-DUPLICATE', createdByUserId: user }).returning();
  await db.insert(schema.orderAuditLog).values({ orderId: duplicate.id, actionType: 'order_created_from_inbound', metadata: { inboundRecordId: id } });
  expect((await auditInboundOrderConversions(secondDb as any, org, [id]))[0].suspectedDuplicate).toBe(true);
  expect(await auditInboundOrderConversions(secondDb as any, 'foreign', [id])).toEqual([]);
});

test('ordinary New Order and inbound missing-artwork entry share the canonical held Prepress transition', async () => {
  const { customer, product } = await editablePersistenceFixture();
  await db.insert(schema.stations).values({ id: randomUUID(), organizationId: org, key: 'prepress', name: 'Prepress', active: true });
  const order = await new OrdersRepository(db).createOrder(org, { customerId: customer.id, createdByUserId: user, lineItems: [{ productId: product.id, description: 'Synthetic direct order without artwork', productType: 'wide_format', quantity: 28, width: 24, height: 18, unitPrice: 165 / 28, totalPrice: 165, requiresDesign: false, requiresPrepress: true, requiresProofApproval: false, workflowState: 'new' }] });
  const lineId = order.lineItems[0].id;
  const send = () => db.transaction(tx => transitionLineItemWorkflowState(tx, { organizationId: org, lineItemId: lineId, toState: 'ready_for_prepress', actorUserId: user, note: 'Staff requested artwork preparation in Prepress.' }));
  await send(); await send();
  const readback = await new OrdersRepository(secondDb as any).getOrderById(org, order.id);
  expect(readback?.lineItems[0]).toMatchObject({ workflowState: 'ready_for_prepress', requiresPrepress: true });
  expect(await secondDb.select().from(schema.orderAttachments).where(eq(schema.orderAttachments.orderId, order.id))).toHaveLength(0);
  expect(await secondDb.select().from(schema.productionJobs).where(and(eq(schema.productionJobs.organizationId, org), eq(schema.productionJobs.lineItemId, lineId)))).toMatchObject([{ stationKey: 'prepress' }]);
});

test('simple pickup without a PO creates exactly one Order and Prepress owner across concurrent submissions and process retries', async () => {
  const externalReference = 'qa-email-reference-not-a-po';
  await db.update(schema.inboundOrderRecords).set({ externalReference }).where(eq(schema.inboundOrderRecords.id, id));
  const { input, customer, initialized } = await editablePersistenceFixture(draft => ({ ...draft, order: { ...draft.order, requestedPickup: true } }));
  expect(initialized.reviewedOrderJson).toMatchObject({ poNumber: null, fulfillmentType: 'pickup' });
  expect(input.reviewedOrderJson).toMatchObject({ poNumber: null, fulfillmentType: 'pickup' });
  await db.insert(schema.stations).values({ id: randomUUID(), organizationId: org, key: 'prepress', name: 'Prepress', active: true });
  const results = await Promise.all([request(bulkApp()).post(`/api/inbound-orders/${id}/create-order`).send(input), request(bulkApp(org, other)).post(`/api/inbound-orders/${id}/create-order`).send(input)]);
  expect(results.every(result => [200, 409].includes(result.status))).toBe(true);
  const winners = results.filter(result => result.status === 200);
  expect(winners.length).toBeGreaterThan(0);
  const retries = await Promise.all([request(bulkApp()).post(`/api/inbound-orders/${id}/create-order`).send(input), request(bulkApp(org, other)).post(`/api/inbound-orders/${id}/create-order`).send(input)]);
  expect(retries.map(result => result.status)).toEqual([200, 200]);
  const orderId = winners[0].body.data.orderId;
  winners.forEach(result => expect(result.body.data.orderId).toBe(orderId));
  retries.forEach(result => expect(result.body.data).toMatchObject({ orderId, alreadyConverted: true }));
  expect(await secondDb.select().from(schema.orders).where(eq(schema.orders.organizationId, org))).toMatchObject([
    { id: orderId, customerId: customer.id, poNumber: null, shippingMethod: 'pickup', shippingMode: 'single_shipment' },
  ]);
  const order = await new OrdersRepository(secondDb as any).getOrderById(org, orderId);
  expect(order?.lineItems).toMatchObject([{ quantity: 28, requiresPrepress: true, workflowState: 'ready_for_prepress' }]);
  expect(await secondDb.select().from(schema.productionJobs).where(eq(schema.productionJobs.organizationId, org))).toMatchObject([
    { lineItemId: order?.lineItems[0].id, stationKey: 'prepress', status: 'queued' },
  ]);
  expect(await other.getRecord(org, id)).toMatchObject({ createdOrderId: orderId, externalReference, status: 'submitted' });
  expect((await repo.listEvents(org, id)).filter(event => event.eventType === 'convert.completed')).toHaveLength(1);
  const childEnv: NodeJS.ProcessEnv = { ...process.env, INBOUND_TEST_CONVERSION_CHILD: 'true', INBOUND_TEST_CONVERSION_INPUT: JSON.stringify({ ...identity(), actorUserId: user, expectedOrderId: orderId, draft: input }) };
  for (const key of ['DATABASE_URL', 'MIGRATION_DATABASE_URL', 'DIRECT_DATABASE_URL']) delete childEnv[key];
  const child = spawn(process.execPath, ['node_modules/jest/bin/jest.js', '--config', 'jest.inbound-postgres.config.js', '--runInBand', '--testMatch', '**/inboundConversionRestart.postgres.child.ts', '--runTestsByPath', 'server/tests/helpers/inboundConversionRestart.postgres.child.ts'], { cwd: process.cwd(), env: childEnv, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', chunk => { output += String(chunk); }); child.stderr.on('data', chunk => { output += String(chunk); });
  await new Promise<void>((resolve, reject) => {
    // Cold Jest startup includes transpiling the service graph and verifying the migration ledger.
    const timeout = setTimeout(() => { child.kill(); reject(new Error(`Fresh conversion process timed out: ${output.slice(-1500)}`)); }, 60000);
    child.once('error', error => { clearTimeout(timeout); reject(error); });
    child.once('close', code => { clearTimeout(timeout); code === 0 ? resolve() : reject(new Error(`Fresh conversion process failed: ${output.slice(-1500)}`)); });
  });
  expect(output).toContain('INBOUND_CONVERSION_RESTART_VERIFIED');
  expect(await secondDb.select().from(schema.orders).where(eq(schema.orders.organizationId, org))).toHaveLength(1);
  expect(await secondDb.select().from(schema.productionJobs).where(eq(schema.productionJobs.organizationId, org))).toHaveLength(1);
}, 90000);

test('create-order evidence conflict reports a confirmed saved review draft, then reconciles and creates exactly one Order', async () => {
  const { input: initialInput, parsed, initialized } = await editablePersistenceFixture(); const app = bulkApp();
  const input = { ...initialInput, reviewedLineItemsJson: initialInput.reviewedLineItemsJson.map(line => ({ ...line, quantitySource: 'staff_selected' as const })) };
  await change(other);
  const incomplete = await request(app).put(`/api/inbound-orders/${id}/review-draft`).send({ ...input, expectedSnapshotId: initialized.snapshotId,
    reviewedLineItemsJson: [{ ...input.reviewedLineItemsJson[0], selectedProductId: null, quantity: null }] });
  expect(incomplete.status).toBe(200);
  expect(incomplete.body.data.evidenceReviewRequired).toBe(true);
  const rejected = await request(app).post(`/api/inbound-orders/${id}/create-order`).send({ ...input, expectedSnapshotId: incomplete.body.data.snapshotId });
  expect(rejected.status).toBe(409);
  expect(rejected.body.errors.join(' ')).toContain('Parse current evidence');
  expect(rejected.body.reviewDraft.reviewedLineItemsJson[0]).toMatchObject({ quantity: 28, selectedProductId: input.reviewedLineItemsJson[0].selectedProductId });
  expect(rejected.body.reviewDraft.snapshotId).not.toBe(incomplete.body.data.snapshotId);
  expect((await secondDb.select().from(schema.orders).where(eq(schema.orders.organizationId, org)))).toHaveLength(0);
  expect((await record())?.createdOrderId).toBeNull();
  const staleRefresh = await request(app).post(`/api/inbound-orders/${id}/review-draft/refresh-from-latest-parse`).send({ expectedSnapshotId: rejected.body.reviewDraft.snapshotId });
  expect(staleRefresh.status).toBe(409);
  await repo.createParseAttempt({ organizationId: org, inboundOrderRecordId: id, status: 'success', parsedDraft: parsed,
    rawResponse: { inboundEvidenceFingerprint: (await state()).fingerprint } });
  const refreshed = await request(app).post(`/api/inbound-orders/${id}/review-draft/refresh-from-latest-parse`).send({ expectedSnapshotId: rejected.body.reviewDraft.snapshotId });
  expect(refreshed.status).toBe(200); expect(refreshed.body.data.evidenceReviewRequired).toBe(false);
  await db.insert(schema.stations).values({ id: randomUUID(), organizationId: org, key: 'prepress', name: 'Prepress', active: true });
  const submission = { ...refreshed.body.data, expectedSnapshotId: refreshed.body.data.snapshotId };
  const created = await request(app).post(`/api/inbound-orders/${id}/create-order`).send(submission);
  expect(created.status).toBe(200);
  const retry = await request(app).post(`/api/inbound-orders/${id}/create-order`).send(submission);
  expect(retry.status).toBe(200); expect(retry.body.data).toMatchObject({ orderId: created.body.data.orderId, alreadyConverted: true });
  const persisted = await new OrdersRepository(secondDb as any).getOrderById(org, created.body.data.orderId);
  expect(persisted?.lineItems[0]).toMatchObject({ quantity: 28, totalPrice: 165, workflowState: 'ready_for_prepress' });
  expect(persisted?.customerId).toBe(input.reviewedCustomerJson.selectedCustomerId);
  expect((await secondDb.select().from(schema.orders).where(eq(schema.orders.organizationId, org)))).toHaveLength(1);
});

test.each([1, 2])('create-order post-commit read failure resolves or safely retries the same persisted Order (%s failed reads)', async failures => {
  const expectedStatus = failures === 1 ? 200 : 500;
  const { input } = await editablePersistenceFixture();
  await db.insert(schema.stations).values({ id: randomUUID(), organizationId: org, key: 'prepress', name: 'Prepress', active: true });
  const spy = jest.spyOn(repo, 'getRecord').mockImplementation(async (...args) => {
    const value = await new InboundOrdersRepository(db).getRecord(...args);
    if (value?.createdOrderId && failures > 0) { failures--; throw new Error('Synthetic read outage with private database detail'); }
    return value;
  });
  try {
    const app = bulkApp(); const response = await request(app).post(`/api/inbound-orders/${id}/create-order`).send(input);
    expect(response.status).toBe(expectedStatus);
    if (response.status === 500) {
      expect(response.body.code).toBe('INBOUND_ORDER_OUTCOME_UNCONFIRMED');
      expect(JSON.stringify(response.body)).not.toContain('private database detail');
      expect(response.body.message).toContain('check for an existing Order');
    }
    const linked = (await other.getRecord(org, id))?.createdOrderId;
    expect(linked).toBeTruthy();
    const retry = await request(app).post(`/api/inbound-orders/${id}/create-order`).send(input);
    expect(retry.status).toBe(200); expect(retry.body.data).toMatchObject({ orderId: linked, alreadyConverted: true });
    expect(await secondDb.select().from(schema.orders).where(eq(schema.orders.organizationId, org))).toHaveLength(1);
    expect((await other.getRecord(org, id))?.status).toBe('submitted');
  } finally { spy.mockRestore(); }
});

test('create-order stops if another staff revision wins between save and readiness', async () => {
  const { input } = await editablePersistenceFixture();
  const spy = jest.spyOn(repo, 'createReviewSnapshotWithEvent').mockImplementationOnce(async args => {
    const saved = await new InboundOrdersRepository(db).createReviewSnapshotWithEvent(args);
    await new InboundOrderService(other).saveReviewDraft({ ...identity(), actorUserId: user, draft: { ...input, expectedSnapshotId: saved.snapshot.id,
      reviewedLineItemsJson: input.reviewedLineItemsJson.map(line => ({ ...line, quantity: 29 })) } });
    return saved;
  });
  try {
    const response = await request(bulkApp()).post(`/api/inbound-orders/${id}/create-order`).send(input);
    expect(response.status).toBe(409); expect(response.body.message).toContain('Saved draft changed');
    expect(response.body.reviewDraft).toBeUndefined();
    expect((await new InboundOrderService(other).getReviewDraft({ ...identity(), actorUserId: user })).reviewedLineItemsJson[0].quantity).toBe(29);
    expect(await secondDb.select().from(schema.orders).where(eq(schema.orders.organizationId, org))).toHaveLength(0);
  } finally { spy.mockRestore(); }
});

test('three-sticker readiness stays current through PostgreSQL saves, reparse, explicit reconciliation and held Prepress conversion', async () => {
  await configureArchiveTestStorage();
  const bytes = Buffer.from('%PDF synthetic sticker artwork');
  const stored = await storageApplicationService.finalizeUpload({ organizationId: org, createdByUserId: user,
    resource: { organizationId: org, resourceType: 'inbound_order', resourceId: id },
    source: { kind: 'buffer', buffer: bytes, originalFilename: 'three-stickers.pdf', mimeType: 'application/pdf' },
    persistLink: async (tx, result) => (await tx.insert(schema.inboundOrderFiles).values({ organizationId: org, inboundRecordId: id,
      fileRecordId: result.fileRecord.id, sourceFilename: 'three-stickers.pdf', role: 'artwork', mimeType: 'application/pdf',
      sizeBytes: bytes.length, status: 'available', checksum: result.fileRecord.checksum }).returning())[0] });
  const file = stored.linkedRecord;
  const { service, input, product, version, parsed } = await editablePersistenceFixture();
  await db.update(schema.products).set({ measurementMode: 'dimensions_required', pricingMode: 'area' }).where(eq(schema.products.id, product.id));
  await db.update(schema.pbv2TreeVersions).set({ treeJson: { ...version.treeJson as Record<string, unknown>, meta: {} } }).where(eq(schema.pbv2TreeVersions.id, version.id));
  const observations = ['lineItems[0].productName', 'lineItems[0].dimensions', 'lineItems[0].quantity', 'lineItems[0].options', 'order.requestedDueDate', 'order.shippingMethod'].map(field => ({
    field, label: `AI missing ${field}`, reason: 'Historical parsing observation', severity: 'blocking' as const, status: 'still_blocking' as const, resolutionNote: null }));
  const line = inboundOrderReviewedLineItemSchema.parse({ ...input.reviewedLineItemsJson[0], quantity: 3, quantitySource: 'staff_selected',
    width: 2, height: 2, dimensionsUnit: 'in', dimensionsSource: 'staff_selected',
    optionSelectionsJson: { schemaVersion: 2, selected: { sides: { value: 'single', origin: 'USER_SELECTED' } } },
    artworkLinks: [{ fileId: file.id, fileRecordId: file.fileRecordId, filename: file.sourceFilename, role: 'artwork', classification: 'ARTWORK', source: 'staff_selected', assignmentSide: 'both' }] });
  const saved = await service.saveReviewDraft({ ...identity(), actorUserId: user, draft: { ...input,
    reviewedOrderJson: { ...input.reviewedOrderJson, dueDate: '2026-11-09', shipMethod: 'UPS' },
    reviewedLineItemsJson: [line], reviewedArtworkJson: { ...input.reviewedArtworkJson, status: 'supplied' }, missingDecisionsJson: observations } });
  const independent = new InboundOrderService(other);
  expect((await independent.getReviewDraft({ ...identity(), actorUserId: user })).validationErrors).toEqual([]);
  // A new parse republishes the old observations and disagrees with staff fields.
  await repo.createParseAttempt({ organizationId: org, inboundOrderRecordId: id, status: 'success',
    parsedDraft: { ...parsed, order: { ...parsed.order, requestedDueDate: '2026-11-10', requestedShipMethod: 'USPS' },
      lineItems: [{ ...parsed.lineItems[0], quantity: 1, width: 99, height: 99 }], missingDecisions: observations },
    rawResponse: { inboundEvidenceFingerprint: (await state()).fingerprint } });
  const afterParse = await independent.getReviewDraft({ ...identity(), actorUserId: user });
  expect(afterParse.snapshotId).toBe(saved.snapshotId);
  expect(afterParse.reviewedLineItemsJson[0]).toMatchObject({ quantity: 3, width: 2, height: 2 });
  const refreshed = await service.refreshReviewDraftFromLatestParse({ ...identity(), actorUserId: user, expectedSnapshotId: saved.snapshotId });
  expect(refreshed.reviewedLineItemsJson[0]).toMatchObject({ selectedProductId: product.id, quantity: 3, width: 2, height: 2,
    optionSelectionsJson: line.optionSelectionsJson, artworkLinks: line.artworkLinks });
  expect(refreshed.reviewedOrderJson).toMatchObject({ dueDate: '2026-11-09', shipMethod: 'UPS' });
  expect(refreshed.validationErrors).toEqual([]);
  await expect(service.saveReviewDraft({ ...identity(), actorUserId: user, draft: { ...input, expectedSnapshotId: saved.snapshotId } })).rejects.toThrow('Saved draft changed');
  const conflict = await service.saveReviewDraft({ ...identity(), actorUserId: user, draft: inboundOrderReviewDraftSaveSchema.parse({ ...refreshed,
    expectedSnapshotId: refreshed.snapshotId, missingDecisionsJson: [...refreshed.missingDecisionsJson, {
      field: 'source.quantity', label: 'Source quantities conflict', reason: 'Source documents disagree', severity: 'blocking', status: 'still_blocking' }] }) });
  await expect(service.markReviewDraftReady({ ...identity(), actorUserId: user, expectedSnapshotId: conflict.snapshotId })).rejects.toThrow();
  const resolved = await service.saveReviewDraft({ ...identity(), actorUserId: user, draft: inboundOrderReviewDraftSaveSchema.parse({ ...conflict,
    expectedSnapshotId: conflict.snapshotId, missingDecisionsJson: conflict.missingDecisionsJson.map(decision => decision.field === 'source.quantity'
      ? { ...decision, status: 'resolved', resolutionNote: 'Deliberately reviewed synthetic source conflict' } : decision) }) });
  await db.insert(schema.stations).values({ id: randomUUID(), organizationId: org, key: 'prepress', name: 'Prepress', active: true });
  const converted = await service.createOrderFromReviewDraft({ ...identity(), actorUserId: user,
    draft: inboundOrderReviewDraftSaveSchema.parse({ ...resolved, expectedSnapshotId: resolved.snapshotId,
      reviewedArtworkJson: { ...resolved.reviewedArtworkJson, status: 'to_follow' } }) });
  const order = await new OrdersRepository(secondDb as any).getOrderById(org, converted.orderId);
  expect(order?.lineItems[0]).toMatchObject({ quantity: 3, width: '2.00', height: '2.00', totalPrice: 165, workflowState: 'ready_for_prepress' });
  const attachments = await secondDb.select().from(schema.orderAttachments).where(eq(schema.orderAttachments.orderId, converted.orderId));
  expect(attachments.some(attachment => attachment.fileRecordId === file.fileRecordId)).toBe(true);
  expect((await other.getFile(org, id, file.id))?.fileRecordId).toBe(file.fileRecordId);
});

test('fractional inbound pricing matches canonical Order pricing and preserves PDF size review through real Prepress conversion', async () => {
  await configureArchiveTestStorage();
  const bytes = Buffer.from('%PDF synthetic metadata fixture');
  const stored = await storageApplicationService.finalizeUpload({ organizationId: org, createdByUserId: user,
    resource: { organizationId: org, resourceType: 'inbound_order', resourceId: id },
    source: { kind: 'buffer', buffer: bytes, originalFilename: 'bleed-artwork.pdf', mimeType: 'application/pdf' },
    persistLink: async (tx, result) => {
      const [file] = await tx.insert(schema.inboundOrderFiles).values({ organizationId: org, inboundRecordId: id,
        fileRecordId: result.fileRecord.id, sourceFilename: 'bleed-artwork.pdf', role: 'artwork', mimeType: 'application/pdf',
        sizeBytes: bytes.length, status: 'available', checksum: result.fileRecord.checksum }).returning();
      await tx.update(schema.inboundOrderFiles).set({ metadataJson: { classification: 'ARTWORK', pdfSizeAnalysis: {
        status: 'succeeded', fileIdentity: inboundPdfFileIdentity(file), uniformPageSize: true,
        effectiveWidthInches: 2.25, effectiveHeightInches: 2, units: 'in', pages: [], pageCount: 1,
      } } }).where(eq(schema.inboundOrderFiles.id, file.id));
      return file;
    } });
  const file = stored.linkedRecord;
  const { service, input, product, version } = await editablePersistenceFixture();
  await db.update(schema.products).set({ measurementMode: 'dimensions_required', pricingMode: 'area' }).where(eq(schema.products.id, product.id));
  await db.update(schema.pbv2TreeVersions).set({ treeJson: { ...version.treeJson as Record<string, unknown>,
    meta: { pricingV2: { tierBasis: 'line_item_quantity', base: { perSqftCents: 400, minimumChargeCents: 1200 },
      qtyTiers: [{ id: 'bulk', minQty: 100, perSqftCents: 300 }] } } } }).where(eq(schema.pbv2TreeVersions.id, version.id));
  const base = inboundOrderReviewedLineItemSchema.parse({ ...input.reviewedLineItemsJson[0], width: 2, height: 2, dimensionsUnit: 'in', dimensionsSource: 'staff_selected' as const,
    quantity: 125, quantitySource: 'staff_selected' as const, pricingReviewJson: null,
    artworkLinks: [{ fileId: file.id, fileRecordId: file.fileRecordId, filename: file.sourceFilename, role: 'artwork' as const,
      classification: 'ARTWORK' as const, source: 'staff_selected' as const, assignmentSide: 'both' as const }] });
  const pricingApp=bulkApp(),{staffOperationsFor}=await import('../operations'),{createCleanCapabilityGateway}=await import('../services/assistant/cleanCapabilityGateway');
  const gateway=createCleanCapabilityGateway({vision:false,staffOperations:staffOperationsFor(pricingApp)}),before=await other.listReviewSnapshots(org,id);
  for (const [width, height, quantity] of [[2, 2, 125], [2.25, 2, 125], [12.75, 12.75, 125], [24, 36, 1]]) {
    const direct = await priceLineItem({ organizationId: org, productId: product.id, widthIn: width, heightIn: height, quantity,
      pbv2TreeVersionIdOverride: version.id, pbv2ExplicitSelections: base.optionSelectionsJson?.selected ?? {} });
    const inbound = await service.priceReviewLine({ organizationId: org, lineItem: { ...base, width, height, quantity } });
    expect(inbound.systemPriceCents).toBe(direct.lineTotalCents);
    const edits={lineItem:JSON.parse(JSON.stringify({...base,width,height,quantity}))};
    const http=await request(pricingApp).post('/api/inbound-orders/review-line-pricing').send(edits).expect(200);
    const ai=await gateway.execute({toolName:'application.dispatch',arguments:{operation:'inbound.line_pricing',arguments:edits},context:{scope:{organizationId:org,userId:user},actor:{userId:user,organizationRole:'owner'},permissions:['assistant.internal_staff'],conversationId:'pricing'} as any});
    expect(ai.status).toBe('succeeded');const {evaluatedAt,...httpPrice}=http.body.data.pricingReviewJson;
    expect(evaluatedAt).toEqual(expect.any(String));expect(ai.result?.data).toEqual({...httpPrice,evaluatedAt:expect.any(String)});expect(httpPrice.systemPriceCents).toBe(direct.lineTotalCents);
    expect(direct.lineTotalCents).toBeGreaterThan(0);
    if (width === 2) expect(direct.lineTotalCents).toBe(1200); // configured minimum
    if (width === 12.75) expect(direct.lineTotalCents).toBe(42334); // configured quantity break
    if (width === 24) expect(direct.lineTotalCents).toBe(2400);
  }
  expect(await other.listReviewSnapshots(org,id)).toEqual(before);
  const saved = await service.saveReviewDraft({ ...identity(), actorUserId: user, draft: { ...input, reviewedLineItemsJson: [base],
    missingDecisionsJson: [ { field: 'lineItems.0.product', label: 'Product missing', reason: 'AI did not resolve a product', severity: 'blocking', status: 'still_blocking', resolutionNote: null },
      { field: 'lineItems.0.dimensions', label: 'Artwork size differs', reason: 'PDF page differs from finished size', severity: 'blocking', status: 'still_blocking', resolutionNote: null } ] } });
  const readback = await new InboundOrderService(other).getReviewDraft({ ...identity(), actorUserId: user });
  expect(readback.reviewedLineItemsJson[0]).toMatchObject({ selectedProductId: product.id, quantity: 125, width: 2, height: 2 });
  expect(readback.validationErrors).toEqual([]);
  expect(readback.missingDecisionsJson.every(decision => decision.status === 'resolved')).toBe(true);
  await db.insert(schema.stations).values({ id: randomUUID(), organizationId: org, key: 'prepress', name: 'Prepress', active: true });
  const converted = await service.createOrderFromReviewDraft({ ...identity(), actorUserId: user,
    draft: inboundOrderReviewDraftSaveSchema.parse({ ...saved, expectedSnapshotId: saved.snapshotId }) });
  const order = await new OrdersRepository(secondDb as any).getOrderById(org, converted.orderId);
  expect(order?.lineItems[0]).toMatchObject({ width: '2.00', height: '2.00', quantity: 125 });
  expect(order?.lineItems[0].productionNotes).toContain('page 2.25 × 2 in; finished 2 × 2 in');
  expect(order?.lineItems[0].specsJson).toMatchObject({ inbound: { artworkSizeReviews: [{ fileId: file.id, discrepancy: true, blocking: false,
    finishedDimensions: { widthIn: 2, heightIn: 2 }, pdfDimensions: { widthIn: 2.25, heightIn: 2 } }] } });
  expect((await secondDb.select().from(schema.inboundOrderFiles).where(eq(schema.inboundOrderFiles.id, file.id)))[0].fileRecordId).toBe(file.fileRecordId);
});

test('current readiness field aliases stay resolved after Save Draft, PostgreSQL reload, explicit reconciliation and canonical Prepress conversion', async () => {
  const { service, input, product, customer, parsed } = await editablePersistenceFixture();
  const fields = ['product', 'quantity_confirmation', 'reviewedLineItemsJson[0].finished_dimensions', 'order.due_date', 'shipping_method', 'line_items[0].required_options'];
  const decisions = fields.map(field => ({ field, label: `Historical missing ${field}`, reason: 'Earlier AI observation', severity: 'blocking' as const, status: 'still_blocking' as const, resolutionNote: null }));
  const corrected = { ...input, reviewedOrderJson: { ...input.reviewedOrderJson, dueDate: '2026-11-09', shipMethod: 'UPS Ground' },
    reviewedLineItemsJson: input.reviewedLineItemsJson.map(line => ({ ...line, quantity: 3, quantitySource: 'staff_selected' as const })), missingDecisionsJson: decisions };
  const saved = await service.saveReviewDraft({ ...identity(), actorUserId: user, draft: corrected });
  const independent = new InboundOrderService(other);
  const readback = await independent.getReviewDraft({ ...identity(), actorUserId: user });
  expect(readback.snapshotId).toBe(saved.snapshotId);
  expect(readback.validationErrors).toEqual([]);
  expect(readback.reviewedOrderJson).toMatchObject({ dueDate: '2026-11-09', shipMethod: 'UPS Ground' });
  expect(readback.reviewedLineItemsJson[0]).toMatchObject({ selectedProductId: product.id, quantity: 3, pricingReviewJson: { effectiveTotalCents: 16500 } });
  expect(readback.missingDecisionsJson.filter(decision => ['product', 'quantity_confirmation', 'order.due_date', 'shipping_method'].includes(decision.field)).every(decision => decision.status === 'resolved')).toBe(true);
  await repo.createParseAttempt({ organizationId: org, inboundOrderRecordId: id, status: 'success', parsedDraft: parsed,
    rawResponse: { inboundEvidenceFingerprint: (await state()).fingerprint } });
  const afterParse = await independent.getReviewDraft({ ...identity(), actorUserId: user });
  expect(afterParse).toMatchObject({ snapshotId: saved.snapshotId, hasNewerParse: true, reviewedLineItemsJson: [{ quantity: 3 }] });
  const reconciled = await service.refreshReviewDraftFromLatestParse({ ...identity(), actorUserId: user, expectedSnapshotId: saved.snapshotId });
  expect(reconciled.reviewedOrderJson).toMatchObject({ dueDate: '2026-11-09', shipMethod: 'UPS Ground' });
  expect(reconciled.reviewedLineItemsJson[0]).toMatchObject({ selectedProductId: product.id, quantity: 3, pricingReviewJson: { effectiveTotalCents: 16500 } });
  expect(reconciled.reviewedArtworkJson.status).toBe('to_follow');
  expect(reconciled.validationErrors).toEqual([]);
  const ready = await service.markReviewDraftReady({ ...identity(), actorUserId: user });
  await db.insert(schema.stations).values({ id: randomUUID(), organizationId: org, key: 'prepress', name: 'Prepress', active: true });
  const converted = await service.createOrderFromReviewDraft({ ...identity(), actorUserId: user,
    draft: inboundOrderReviewDraftSaveSchema.parse({ ...ready, status: 'draft', expectedSnapshotId: ready.snapshotId }) });
  const order = await new OrdersRepository(secondDb as any).getOrderById(org, converted.orderId);
  expect(order).toMatchObject({ customerId: customer.id, lineItems: [{ productId: product.id, quantity: 3, requiresPrepress: true, workflowState: 'ready_for_prepress' }] });
  expect(Number(order?.lineItems[0].totalPrice)).toBe(165);
});

test('editable draft persistence retains staff fields and exact overrides through independent readback and new AI results', async () => {
  const { service, initialized, input, parsed, customer, product, version } = await editablePersistenceFixture();
  const saved = await service.saveReviewDraft({ ...identity(), actorUserId: user, draft: input });
  expect(saved.snapshotId).not.toBe(initialized.snapshotId);
  const independent = new InboundOrderService(other);
  const readback = await independent.getReviewDraft({ ...identity(), actorUserId: user });
  expect(readback).toMatchObject({ snapshotId: saved.snapshotId, reviewNotes: input.reviewNotes,
    reviewedCustomerJson: { selectedCustomerId: customer.id }, reviewedLineItemsJson: [{ selectedProductId: product.id, quantity: 28, pbv2TreeVersionId: version.id,
      optionSelectionsJson: { selected: { sides: { value: 'double' } } },
      pricingReviewJson: { priceOverrideValueCents: 16500, effectiveTotalCents: 16500 } }] });
  const stored = await other.listReviewSnapshots(org, id);
  expect(stored[0].payloadJson).toMatchObject({ reviewNotes: input.reviewNotes, reviewedLineItemsJson: [{ quantity: 28, pricingReviewJson: { priceOverrideValueCents: 16500 } }] });
  await repo.createParseAttempt({ organizationId: org, inboundOrderRecordId: id, status: 'success',
    parsedDraft: { ...parsed, lineItems: parsed.lineItems.map(line => ({ ...line, quantity: 99 })) }, rawResponse: { inboundEvidenceFingerprint: (await state()).fingerprint } });
  const afterAi = await independent.getReviewDraft({ ...identity(), actorUserId: user });
  expect(afterAi).toMatchObject({ snapshotId: saved.snapshotId, hasNewerParse: true, reviewNotes: input.reviewNotes, reviewedLineItemsJson: [{ quantity: 28 }] });
  await expect(service.refreshReviewDraftFromLatestParse({ ...identity(), actorUserId: user, expectedSnapshotId: initialized.snapshotId })).rejects.toThrow('Saved draft changed');
  expect((await independent.getReviewDraft({ ...identity(), actorUserId: user })).snapshotId).toBe(saved.snapshotId);
  const refreshed = await service.refreshReviewDraftFromLatestParse({ ...identity(), actorUserId: user, expectedSnapshotId: saved.snapshotId });
  expect(refreshed.snapshotId).not.toBe(saved.snapshotId);
  expect((await other.listReviewSnapshots(org, id)).find(snapshot => snapshot.id === saved.snapshotId)?.payloadJson).toMatchObject({ reviewNotes: input.reviewNotes });
});

test('stale draft writers are rejected transactionally across real connections without replacing the winner', async () => {
  const { service, input } = await editablePersistenceFixture();
  const competitor = new InboundOrderService(other);
  const writes = await Promise.allSettled([
    service.saveReviewDraft({ ...identity(), actorUserId: user, draft: { ...input, reviewNotes: 'Writer A' } }),
    competitor.saveReviewDraft({ ...identity(), actorUserId: user, draft: { ...input, reviewNotes: 'Writer B' } }),
  ]);
  expect(writes.filter(result => result.status === 'fulfilled')).toHaveLength(1);
  expect(writes.filter(result => result.status === 'rejected')).toHaveLength(1);
  const winner = writes.find(result => result.status === 'fulfilled') as PromiseFulfilledResult<Awaited<ReturnType<typeof service.saveReviewDraft>>>;
  const readback = await competitor.getReviewDraft({ ...identity(), actorUserId: user });
  expect(readback.reviewNotes).toBe(winner.value.reviewNotes); expect(readback.snapshotId).toBe(winner.value.snapshotId);
  const before = await other.listReviewSnapshots(org, id);
  await expect(service.saveReviewDraft({ ...identity(), actorUserId: user, draft: input })).rejects.toThrow('Saved draft changed');
  expect(await other.listReviewSnapshots(org, id)).toEqual(before);
  await expect(service.saveReviewDraft({ organizationId: 'foreign', inboundRecordId: id, actorUserId: user, draft: input })).rejects.toThrow();
});

test('a ready draft reopens, persists the corrected Job Label, and rejects a stale save before conversion', async () => {
  const { service, input } = await editablePersistenceFixture();
  const initialLabel = 'Synthetic sign run';
  const correctedLabel = 'Synthetic spring sign run';
  const app = bulkApp();
  const readApp = bulkApp(org, other);
  const url = `/api/inbound-orders/${id}/review-draft`;
  await db.insert(schema.stations).values({ id: randomUUID(), organizationId: org, key: 'prepress', name: 'Prepress', active: true });
  await request(app).put(url).send({ ...input, reviewedOrderJson: { ...input.reviewedOrderJson, jobLabel: initialLabel } }).expect(200);
  const ready = await service.markReviewDraftReady({ ...identity(), actorUserId: user });
  const reopened = (await request(readApp).post(`${url}/reopen`).expect(200)).body.data;
  expect(reopened).toMatchObject({ status: 'draft', reviewedOrderJson: { jobLabel: initialLabel } });
  expect(reopened.snapshotId).not.toBe(ready.snapshotId);
  const submission = { ...input, expectedSnapshotId: reopened.snapshotId,
    reviewedOrderJson: { ...reopened.reviewedOrderJson, jobLabel: correctedLabel } };
  const savedResponse = await request(app).put(url).send(submission);
  expect(savedResponse.body).toMatchObject({ success: true, data: { reviewedOrderJson: { jobLabel: correctedLabel } } });
  const saved = savedResponse.body.data;
  const before = await other.listReviewSnapshots(org, id);
  const stale = await request(readApp).put(url).send({ ...submission, reviewedOrderJson: reopened.reviewedOrderJson }).expect(409);
  expect(stale.body.message).toContain('Saved draft changed');
  expect(await other.listReviewSnapshots(org, id)).toEqual(before);
  const reloaded = (await request(readApp).get(url).expect(200)).body.data;
  expect(reloaded).toMatchObject({ snapshotId: saved.snapshotId, reviewedOrderJson: { jobLabel: correctedLabel } });
  const result = await request(readApp).post(`/api/inbound-orders/${id}/create-order`)
    .send({ ...submission, expectedSnapshotId: reloaded.snapshotId }).expect(200);
  const orderId = result.body.data.orderId;
  const orders = new OrdersRepository(secondDb as any);
  const readback = await orders.getOrderById(org, orderId);
  expect(readback?.label).toBe(correctedLabel);
  expect(readback?.lineItems[0]).toMatchObject({ quantity: 28, workflowState: 'ready_for_prepress', requiresPrepress: true });
  expect(Number(readback?.lineItems[0].totalPrice)).toBe(165);
  expect(Number(readback?.lineItems[0].width)).toBe(24); expect(Number(readback?.lineItems[0].height)).toBe(18);

  // Older Orders can still be edited after the tenant tightens its intake rule.
  await db.update(schema.organizations).set({ settings: { preferences: { orders: { identifierPolicy: 'po_required' } } } }).where(eq(schema.organizations.id, org));
  await db.update(schema.orders).set({ label: null, poNumber: null }).where(and(eq(schema.orders.organizationId, org), eq(schema.orders.id, orderId)));
  expect(await orders.getOrderById(org, orderId)).toMatchObject({ id: orderId, label: null, priority: 'normal' });
  const { canonicalOrderOperations } = await import('../services/orders/canonicalOrderOperations');
  const updated = await canonicalOrderOperations.updateEditableHeader({
    organizationId: org, actorUserId: user, actorOrgRole: 'owner', orderId, allowNonNew: true, changes: { priority: 'rush' },
  });
  expect(updated).toMatchObject({ id: orderId, label: null, priority: 'rush' });
  expect(await orders.getOrderById(org, orderId)).toMatchObject({ id: orderId, label: null, priority: 'rush',
    lineItems: [{ id: readback?.lineItems[0].id, workflowState: 'ready_for_prepress' }],
  });
});
test('real worker/parser/draft path publishes one editable uncertain draft with external AI stubbed',async()=>{
  await importEmail(); const output=uncertain();
  const provider={generateJson:jest.fn(async()=>({provider:'stub',model:'synthetic',rawText:JSON.stringify(output),parsed:output}))};
  await worker(provider).runOnce(1);
  expect(provider.generateJson).toHaveBeenCalledTimes(1);
  expect(await repo.listReviewSnapshots(org,id)).toHaveLength(1);
  expect((await jobs())[0].status).toBe('needs_attention');
  expect(await record()).toMatchObject({status:'needs_review',createdOrderId:null,createdQuoteId:null});
  await importEmail(); await worker(provider).runOnce(1);
  expect(await repo.listReviewSnapshots(org,id)).toHaveLength(1); expect(provider.generateJson).toHaveBeenCalledTimes(1);
});
test('restart after tracked parse persistence reuses the parse and never calls AI again',async()=>{
  await importEmail();const first=(await queue.claim())!;const output=uncertain();
  await repo.createParseAttempt({organizationId:org,inboundOrderRecordId:id,status:'success',parsedDraft:output as any,
    rawResponse:{inboundEvidenceFingerprint:first.evidenceFingerprint}});
  await expire(first);
  const provider={generateJson:jest.fn(async()=>{throw new Error('Should reuse the persisted parse');})};
  await worker(provider).runOnce(1);
  expect(provider.generateJson).not.toHaveBeenCalled();expect(await repo.listReviewSnapshots(org,id)).toHaveLength(1);
  expect((await jobs())[0]).toMatchObject({status:'needs_attention',attempts:2});
});
test('provider barrier allows evidence commit during AI call; late parse cannot cover the revision',async()=>{
  await importEmail(); const entered=deferred(),release=deferred(); const output=uncertain();
  const running=worker({generateJson:async()=>{entered.resolve();await release.promise;return{provider:'stub',model:'synthetic',rawText:JSON.stringify(output),parsed:output};}}).runOnce(1);
  try { await entered.promise; await change(other); } finally {release.resolve();}
  await running;
  expect(await repo.listReviewSnapshots(org,id)).toHaveLength(0);
  const currentFingerprint=(await state()).fingerprint;
  expect((await jobs()).find(job=>job.evidenceFingerprint===currentFingerprint)?.status).toBe('waiting');
  expect((await state()).record.status).toBe('needs_review');
});
test('rollout disabled leaves durable waiting work and never calls the provider',async()=>{
  await importEmail(); delete process.env.WORKER_INBOUND_EMAIL_DRAFTS_ENABLED;
  const provider={generateJson:jest.fn()}; expect(await worker(provider).runOnce()).toEqual({processed:0});
  expect(provider.generateJson).not.toHaveBeenCalled();expect((await jobs())[0].status).toBe('waiting');
});
test('killed worker process leaves a durable recoverable lease; a new worker publishes one draft',async()=>{
  await importEmail();
  const childEnv:NodeJS.ProcessEnv={...process.env,INBOUND_TEST_CRASH_CHILD:'true'};
  for(const key of ['DATABASE_URL','MIGRATION_DATABASE_URL','DIRECT_DATABASE_URL']) delete childEnv[key];
  const child=spawn(process.execPath,['node_modules/jest/bin/jest.js','--config','jest.inbound-postgres.config.js','--runInBand',
    '--testMatch','**/inboundWorkerCrash.postgres.child.ts','--runTestsByPath','server/tests/helpers/inboundWorkerCrash.postgres.child.ts'],
    {cwd:process.cwd(),env:childEnv,windowsHide:true,stdio:['ignore','pipe','pipe']});
  let entered=false,output='';
  const closed=new Promise<void>(resolve=>child.once('close',()=>resolve()));
  let deadline:ReturnType<typeof setTimeout>;
  try {
    await new Promise<void>((resolve,reject)=>{
      deadline=setTimeout(()=>reject(new Error('Child worker did not reach its stub provider boundary')),20000);
      child.stdout.on('data',chunk=>{output+=String(chunk);if(output.includes('INBOUND_TEST_PROVIDER_ENTERED')){entered=true;resolve();}});
      child.stderr.resume();
      child.once('error',reject);child.once('exit',()=>{if(!entered)reject(new Error('Child worker exited before its stub provider boundary'));});
    }).finally(()=>clearTimeout(deadline!));
    const abandoned=(await jobs())[0];expect(abandoned.status).toBe('processing');
    child.kill('SIGKILL');await closed;
    expect((await jobs())[0]).toMatchObject({status:'processing',claimToken:abandoned.claimToken});
    await expire(abandoned); // Advance the persisted lease deterministically.
    const restartedDraft=uncertain();
    await worker({generateJson:async()=>({provider:'stub',model:'restarted',rawText:JSON.stringify(restartedDraft),parsed:restartedDraft})}).runOnce(1);
    expect((await jobs())[0]).toMatchObject({status:'needs_attention',attempts:2});
    expect(await repo.listReviewSnapshots(org,id)).toHaveLength(1);
    expect(await record()).toMatchObject({createdOrderId:null,status:'needs_review'});
  } finally {child.kill('SIGKILL');await closed;}
},40000);

async function linkedQuote() {
  const customerId=randomUUID(), productId=randomUUID();
  await db.insert(schema.customers).values({id:customerId,organizationId:org,companyName:'Synthetic acceptance customer',creditLimit:'1000000',creditLimitConfiguredAt:new Date()});
  await db.insert(schema.products).values({id:productId,organizationId:org,name:'Synthetic item',description:'Isolated test fixture',requiresProductionJob:false,requiresProofApproval:false});
  const quote=await new QuotesRepository(db).createQuote(org,{
    userId:user,customerId,customerName:'Synthetic acceptance customer',source:'internal',status:'draft',subtotal:10,taxAmount:0,taxableSubtotal:10,totalPrice:10,
    lineItems:[{productId,productName:'Synthetic item',quantity:1,width:12,height:18,selectedOptions:[],linePrice:10,
      priceBreakdown:{basePrice:10,optionsPrice:0,total:10,formula:'test'},pbv2SnapshotJson:{},taxAmount:0,isTaxableSnapshot:true,requiresDesign:false,requiresPrepress:false}],
  } as any);
  const fp=(await state()).fingerprint;
  // Synthetic provenance represents a Quote prepared from this version. Actual
  // conversion below uses the unchanged canonical Order repository operation.
  await db.update(schema.inboundOrderRecords).set({createdQuoteId:quote.id,status:'submitted',
    normalizedPayloadJson:{evidenceFingerprint:fp,quoteEvidenceFingerprint:fp}}).where(eq(schema.inboundOrderRecords.id,id));
  return quote;
}
const convert=(quoteId:string,database:any=db)=>new OrdersRepository(database).convertQuoteToOrder(org,quoteId,user,{productionIntakePolicy:'deferred'});
test('quote-only records stay pending and real SQL counts and filters agree',async()=>{
  await linkedQuote();
  await repo.markLinkedQuoteCompleted({organizationId:org,quoteId:(await record())!.createdQuoteId!,quoteStatus:'active',completionSource:'quote_staff_approval'});
  const summary=await repo.getQueueSummary(org);
  expect(summary.waitingOnCustomer).toBe(1); expect(summary.convertedSubmitted).toBe(0);
  expect(await repo.listRecords(org,{statusGroup:'active',limit:100,offset:0})).toHaveLength(1);
  expect(await repo.listRecords(org,{statusGroup:'waiting',limit:100,offset:0})).toHaveLength(summary.waitingOnCustomer);
});
test('canonical concurrent Quote conversion links one Order and resolves only its covered evidence',async()=>{
  const quote=await linkedQuote();
  const [a,b]=await Promise.all([convert(quote.id),convert(quote.id,secondDb)]);
  expect(a.id).toBe(b.id);
  expect(await record()).toMatchObject({createdOrderId:a.id,status:'submitted'});
  expect(await repo.listRecords(org,{statusGroup:'active',limit:100,offset:0})).toHaveLength(0);
  expect((await repo.getQueueSummary(org)).convertedSubmitted).toBe(1);
  await state(); expect((await record())?.status).toBe('submitted');
  await change(other);
  expect(await record()).toMatchObject({createdOrderId:a.id,status:'needs_review'});
  await convert(quote.id);
  expect(await repo.listRecords(org,{statusGroup:'active',limit:100,offset:0})).toHaveLength(1);
  expect(await db.select().from(schema.orders).where(eq(schema.orders.organizationId,org))).toHaveLength(1);
  expect((await new OrdersRepository(db).getOrderById(org,a.id))?.lineItems).toHaveLength(1);
});

test('reviewed extracted PO and specification files reach a QA Order once without linking the ZIP', async () => {
  await configureArchiveTestStorage();
  const archive = await syntheticStoredArchive();
  let fingerprint = (await state()).fingerprint;
  const po = await inboundArchiveResolutionService.uploadExtractedFile({ organizationId: org, inboundRecordId: id,
    archiveFileId: archive.id, actorUserId: user, expectedEvidenceFingerprint: fingerprint,
    filename: 'PO.pdf', mimeType: 'application/pdf', role: 'po', buffer: Buffer.from('%PDF-1.4\nPO fixture') });
  fingerprint = po.evidenceFingerprint;
  const specs = await inboundArchiveResolutionService.uploadExtractedFile({ organizationId: org, inboundRecordId: id,
    archiveFileId: archive.id, actorUserId: user, expectedEvidenceFingerprint: fingerprint,
    filename: 'Specs.pdf', mimeType: 'application/pdf', role: 'reference', buffer: Buffer.from('%PDF-1.4\nspec fixture') });
  const art = await inboundArchiveResolutionService.uploadExtractedFile({ organizationId: org, inboundRecordId: id,
    archiveFileId: archive.id, actorUserId: user, expectedEvidenceFingerprint: specs.evidenceFingerprint,
    filename: 'Art.pdf', mimeType: 'application/pdf', role: 'artwork', buffer: Buffer.from('%PDF-1.4\nart fixture') });
  await inboundArchiveResolutionService.resolveArchive({ organizationId: org, inboundRecordId: id,
    archiveFileId: archive.id, actorUserId: user, expectedEvidenceFingerprint: art.evidenceFingerprint,
    fileIds: [po.file.id, specs.file.id, art.file.id], contentsReviewed: true });
  const quote = await linkedQuote();
  const order = await convert(quote.id);
  const files = await repo.listFiles(org, id);
  const service = new InboundOrderService(repo, new OrdersRepository(db));
  const linkDocuments = async () => repo.transaction(async (tx, conversionRepository) =>
    (service as any).materializeReviewedArchiveDocumentsForOrder({ organizationId: org, inboundRecordId: id,
      actorUserId: user, files, order, conversionRepository, orderRepository: new OrdersRepository(tx as any) }));
  await linkDocuments();
  await linkDocuments();
  const attachments = await db.select().from(schema.orderAttachments).where(eq(schema.orderAttachments.orderId, order.id));
  expect(attachments).toHaveLength(3);
  expect(attachments.map((item) => item.role).sort()).toEqual(['customer_po', 'other', 'reference']);
  expect(attachments.map((item) => item.fileRecordId).sort()).toEqual([po.file.fileRecordId, specs.file.fileRecordId, art.file.fileRecordId].sort());
  expect(attachments.some((item) => item.fileRecordId === archive.fileRecordId)).toBe(false);
  expect((await repo.getFile(org, id, po.file.id))?.createdOrderAttachmentId).toBeTruthy();
  expect((await repo.getFile(org, id, specs.file.id))?.createdOrderAttachmentId).toBeTruthy();
  expect((await repo.getFile(org, id, art.file.id))?.createdOrderAttachmentId).toBeTruthy();
  expect((await repo.getFile(org, id, archive.id))?.status).toBe('quarantined');
  expect((await new OrdersRepository(db).getOrderById(org, order.id))?.id).toBe(order.id);
});
test('stale explicit Order attachment rejects; current attachment resolves the revision without changing the job',async()=>{
  const quote=await linkedQuote();const order=await convert(quote.id);const old=(await state()).fingerprint;
  const before=await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.orderId,order.id));
  await repo.createFile({organizationId:org,inboundRecordId:id,sourceFilename:'new-evidence.txt',checksum:'new-evidence',
    metadataJson:{attachmentClassification:{source:'manual_override',classification:'OTHER'}}});
  const attach=(fingerprint:string)=>repo.updateRecordWithEvent({...identity(),expectedEvidenceFingerprint:fingerprint,
    patch:{status:'ignored',reviewOutcome:'attached_to_order',normalizedPayloadJson:{attachedOrderId:order.id}},
    event:{actorType:'user',actorUserId:user,eventType:'order.attached'}});
  await expect(attach(old)).rejects.toThrow();
  expect((await repo.getQueueSummary(org)).needsReview).toBe(1);
  const current=(await state()).fingerprint;await attach(current);await attach(current);
  expect(await repo.listRecords(org,{statusGroup:'active',limit:100,offset:0})).toHaveLength(0);
  expect((await repo.listEvents(org,id)).filter(e=>e.eventType==='order.attached')).toHaveLength(1);
  expect(await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.orderId,order.id))).toEqual(before);
  expect(await db.select().from(schema.orders).where(eq(schema.orders.organizationId,org))).toHaveLength(1);
});
test('new evidence committed while canonical Quote conversion waits remains unresolved',async()=>{
  const quote=await linkedQuote(); const before=(await state()).fingerprint;
  await blockedByEvidence(async r=>r.transaction(async (tx)=>{
    return new OrdersRepository(tx as any).convertQuoteToOrder(org,quote.id,user,{productionIntakePolicy:'deferred'});
  }),async()=>{
    await pool.query(`update inbound_order_records set raw_payload_json='{"bodyText":"New Quote revision"}' where id=$1`,[id]);
  });
  expect(await record()).toMatchObject({status:'needs_review',normalizedPayloadJson:{quoteEvidenceFingerprint:before}});
  expect((await record())?.createdOrderId).toBeTruthy();
  expect((await repo.getQueueSummary(org)).needsReview).toBe(1);
});
test('failure after inbound linkage rolls back Order, lines, Quote linkage and inbound audit together',async()=>{
  const quote=await linkedQuote();const before=await record();
  const original=InboundOrdersRepository.prototype.markLinkedQuoteOrderConverted;
  const fault=jest.spyOn(InboundOrdersRepository.prototype,'markLinkedQuoteOrderConverted').mockImplementation(async function(this:InboundOrdersRepository,args){
    await original.call(this,args);throw new Error('Synthetic post-linkage failure');
  });
  try {await expect(convert(quote.id)).rejects.toThrow('Synthetic post-linkage failure');} finally {fault.mockRestore();}
  expect(await db.select().from(schema.orders).where(eq(schema.orders.organizationId,org))).toHaveLength(0);
  expect((await repo.getQuote(org,quote.id))?.convertedToOrderId).toBeNull();
  expect(await record()).toEqual(before);
  expect((await repo.listEvents(org,id)).filter(e=>e.eventType==='order.linked_from_quote')).toHaveLength(0);
});
test('merged parent Order context is exact and cannot cross tenant boundaries',async()=>{
  const quote=await linkedQuote(); const order=await convert(quote.id);
  const child=randomUUID();
  await db.insert(schema.inboundOrderRecords).values({id:child,organizationId:org,sourceType:'email',status:'needs_review',normalizedPayloadJson:{combinedParentRecordId:id}});
  expect(await repo.getRecord(org,child)).toMatchObject({linkedParentOrderId:order.id});
  const foreign=`foreign-${randomUUID()}`;
  await db.insert(schema.organizations).values({id:foreign,name:'Synthetic foreign tenant',slug:foreign});
  const foreignChild=randomUUID();
  await db.insert(schema.inboundOrderRecords).values({id:foreignChild,organizationId:foreign,sourceType:'email',status:'submitted',createdOrderId:order.id,normalizedPayloadJson:{combinedParentRecordId:id}});
  expect(await repo.getRecord(foreign,foreignChild)).toMatchObject({linkedParentOrderId:null,accountabilityBucket:'needs_review'});
  expect(await repo.listRecords(foreign,{statusGroup:'active',limit:100,offset:0})).toHaveLength(1);
});


test('bounded PO parse excludes concurrent attempts across connections and preserves saved staff work',async()=>{
  await importEmail();const saved=await draft();const ready=deferred(),release=deferred();let calls=0;
  const provider={generateJson:async()=>{calls++;ready.resolve();await release.promise;return {rawText:JSON.stringify(uncertain()),provider:'stub',model:'test',requestMetadata:{}};}} as any;
  const evidence={buildEvidenceBundle:async()=>({items:[],conflicts:[]})} as any;
  const parsing=new InboundOrderParsingService(repo,()=>provider,evidence).parseInboundOrderRecord({...identity(),actorUserId:user});
  await ready.promise;
  await expect(new InboundOrderParsingService(other,()=>provider,evidence).parseInboundOrderRecord({...identity(),actorUserId:user})).rejects.toThrow('already in progress');
  await expect(new InboundOrderParsingService(other,()=>provider,evidence).parseInboundOrderRecord({organizationId:'foreign',inboundRecordId:id,actorUserId:user})).rejects.toThrow('not found');
  release.resolve();await parsing;expect(calls).toBe(1);
  expect(await repo.listReviewSnapshots(org,id)).toEqual([saved]);
  expect((await record())?.normalizedPayloadJson?.activeParseOperation).toBeNull();
  expect(await db.select().from(schema.orders).where(eq(schema.orders.organizationId,org))).toHaveLength(0);
});
test('bounded PO timeout persists a failure, ignores late provider output and allows a safe retry',async()=>{
  await importEmail();await repo.createFile({organizationId:org,inboundRecordId:id,sourceFilename:'source-artwork.pdf',mimeType:'application/pdf',role:'artwork',status:'uploaded'});
  const filesBefore=await repo.listFiles(org,id);const saved=await draft();const release=deferred();const entered=deferred();
  const evidence={buildEvidenceBundle:async()=>({items:[],conflicts:[]})} as any;
  const provider={generateJson:async()=>{entered.resolve();await release.promise;return {rawText:JSON.stringify(uncertain()),provider:'stub',model:'test',requestMetadata:{}};}} as any;
  const parser=new InboundOrderParsingService(repo,()=>provider,evidence,undefined,800);
  const pending=parser.parseInboundOrderRecord({...identity(),actorUserId:user});await entered.promise;
  const result=await pending;expect(result.latestAttempt).toMatchObject({status:'failed',parsedDraft:null});expect(result.latestAttempt.errors[0].code).toBe('parse_timeout');
  release.resolve();await setImmediate();
  const beforeRetry=await repo.listParseAttempts(org,id);expect(beforeRetry).toHaveLength(2); // original saved draft plus failure
  const retry=await new InboundOrderParsingService(other,()=>({generateJson:async()=>({rawText:JSON.stringify(uncertain()),provider:'stub',model:'test',requestMetadata:{}})} as any),evidence).parseInboundOrderRecord({...identity(),actorUserId:user});
  expect(retry.latestAttempt.status).toBe('success');expect(await other.listParseAttempts(org,id)).toHaveLength(3);
  expect(await other.listReviewSnapshots(org,id)).toEqual([saved]);expect(await other.listFiles(org,id)).toEqual(filesBefore);
  expect(await db.select().from(schema.orders).where(eq(schema.orders.organizationId,org))).toHaveLength(0);
});
test('bounded PO replacement fences an expired earlier parse and rolls back its late persisted attempt',async()=>{
  await importEmail();const saved=await draft();const ready=deferred(),release=deferred();
  const evidence={buildEvidenceBundle:async()=>({items:[],conflicts:[]})} as any;
  const old=new InboundOrderParsingService(repo,()=>({generateJson:async()=>{ready.resolve();await release.promise;return {rawText:JSON.stringify(uncertain()),provider:'stub',model:'test',requestMetadata:{}};}} as any),evidence)
    .parseInboundOrderRecord({...identity(),actorUserId:user});
  const rejected=expect(old).rejects.toThrow('newer parse');await ready.promise;
  const r=(await record())!;await db.update(schema.inboundOrderRecords).set({normalizedPayloadJson:{...r.normalizedPayloadJson,activeParseOperation:{...(r.normalizedPayloadJson?.activeParseOperation as object),expiresAt:0}}}).where(eq(schema.inboundOrderRecords.id,id));
  await new InboundOrderParsingService(other,()=>({generateJson:async()=>({rawText:JSON.stringify(uncertain()),provider:'stub',model:'test',requestMetadata:{}})} as any),evidence).parseInboundOrderRecord({...identity(),actorUserId:user});
  release.resolve();await rejected;expect(await repo.listParseAttempts(org,id)).toHaveLength(2);expect(await repo.listReviewSnapshots(org,id)).toEqual([saved]);
});
test('bounded PO changed evidence retains staff draft and requires explicit reconciliation',async()=>{
  await importEmail();const {service,input}=await editablePersistenceFixture();const saved=await service.saveReviewDraft({...identity(),actorUserId:user,draft:input});const ready=deferred(),release=deferred();const original=(await state()).fingerprint;
  const parser=new InboundOrderParsingService(repo,()=>({generateJson:async()=>{ready.resolve();await release.promise;return {rawText:JSON.stringify(uncertain()),provider:'stub',model:'test',requestMetadata:{}};}} as any),{buildEvidenceBundle:async()=>({items:[],conflicts:[]})} as any);
  const pending=parser.parseInboundOrderRecord({...identity(),actorUserId:user});await ready.promise;await change(other,'Changed PO source evidence');release.resolve();
  const result=await pending;expect(result.latestAttempt.rawResponse?.inboundEvidenceFingerprint).toBe(original);
  const current=await service.getReviewDraft({...identity(),actorUserId:user});expect(current.evidenceReviewRequired).toBe(true);
  expect(current.reviewedLineItemsJson).toEqual(saved.reviewedLineItemsJson);
  expect((await state()).fingerprint).not.toBe(original);
});

test('bounded PO late result cannot publish after deliberate staff dismissal',async()=>{
  await importEmail();const saved=await draft();const ready=deferred(),release=deferred();
  const pending=new InboundOrderParsingService(repo,()=>({generateJson:async()=>{ready.resolve();await release.promise;return {rawText:JSON.stringify(uncertain()),provider:'stub',model:'test',requestMetadata:{}};}} as any),{buildEvidenceBundle:async()=>({items:[],conflicts:[]})} as any)
    .parseInboundOrderRecord({...identity(),actorUserId:user});
  const rejected=expect(pending).rejects.toThrow('linked or dismissed');await ready.promise;await dismiss((await state()).fingerprint);release.resolve();await rejected;
  expect((await record())?.status).toBe('ignored');expect(await repo.listParseAttempts(org,id)).toHaveLength(1);expect(await repo.listReviewSnapshots(org,id)).toEqual([saved]);
});


test('manual fallback route persists incomplete work without AI, rejects stale evidence and retains canonical Prepress conversion idempotency', async () => {
  const fixture = await editablePersistenceFixture();
  id = randomUUID();
  await db.insert(schema.inboundOrderRecords).values({ id, organizationId: org, sourceType: 'email', status: 'needs_review', rawPayloadJson: { subject: 'Manual PO review', bodyText: 'Please review the attached order' } });
  await repo.createParseAttempt({ organizationId: org, inboundOrderRecordId: id, status: 'failed', errors: [{ code: 'provider_error', message: 'Synthetic provider failure' }] });
  await importEmail();
  const app = bulkApp(); const fingerprint = (await state()).fingerprint;
  const initialize = { action: 'initialize', expectedSnapshotId: null, expectedEvidenceFingerprint: fingerprint };
  const first = await request(app).post(`/api/inbound-orders/${id}/review-draft/manual`).send(initialize);
  expect(first.status).toBe(200); expect(first.body.data).toMatchObject({ sourceParseAttemptId: null, evidenceReviewRequired: false, reviewedLineItemsJson: [] });
  const again = await request(app).post(`/api/inbound-orders/${id}/review-draft/manual`).send(initialize);
  expect(again.body.data.snapshotId).toBe(first.body.data.snapshotId); expect(await repo.listReviewSnapshots(org, id)).toHaveLength(1);
  const incomplete = await request(app).put(`/api/inbound-orders/${id}/review-draft`).send({ ...first.body.data, expectedSnapshotId: first.body.data.snapshotId, reviewNotes: 'Keep incomplete staff work' });
  expect(incomplete.status).toBe(200);
  expect((await new InboundOrderService(other).getReviewDraft({ ...identity(), actorUserId: user })).reviewNotes).toBe('Keep incomplete staff work');
  const input = { ...fixture.input, expectedSnapshotId: incomplete.body.data.snapshotId, reviewNotes: 'Manual correction', reviewedLineItemsJson: fixture.input.reviewedLineItemsJson.map(line => ({ ...line, quantitySource: 'staff_selected' })) };
  const saved = await request(app).put(`/api/inbound-orders/${id}/review-draft`).send(input);
  expect(saved.status).toBe(200); expect(saved.body.data.sourceParseAttemptId).toBeNull();
  await change(other);
  const stale = await request(app).post(`/api/inbound-orders/${id}/review-draft/manual`).send({ action: 'review_evidence', expectedSnapshotId: saved.body.data.snapshotId, expectedEvidenceFingerprint: fingerprint });
  expect(stale.status).toBe(409);
  expect((await new InboundOrderService(other).getReviewDraft({ ...identity(), actorUserId: user })).evidenceReviewRequired).toBe(true);
  const current = (await state()).fingerprint;
  const reviewed = await request(app).post(`/api/inbound-orders/${id}/review-draft/manual`).send({ action: 'review_evidence', expectedSnapshotId: saved.body.data.snapshotId, expectedEvidenceFingerprint: current });
  expect(reviewed.status).toBe(200); expect(reviewed.body.data).toMatchObject({ evidenceReviewRequired: false, reviewNotes: 'Manual correction', reviewedLineItemsJson: [{ quantity: 28, selectedProductId: fixture.product.id }] });
  const events = await repo.listEvents(org, id);
  expect(events.some(e => e.eventType === 'review_draft.source_reviewed')).toBe(true);
  expect((await repo.listParseAttempts(org, id))[0].status).toBe('failed');
  await db.insert(schema.stations).values({ id: randomUUID(), organizationId: org, key: 'prepress', name: 'Prepress', active: true });
  await repo.createParseAttempt({ organizationId: org, inboundOrderRecordId: id, status: 'success', parsedDraft: fixture.parsed,
    rawResponse: { inboundEvidenceFingerprint: current } });
  const beforeReconcile = await new InboundOrderService(other).getReviewDraft({ ...identity(), actorUserId: user });
  expect(beforeReconcile).toMatchObject({ hasNewerParse: true, reviewedLineItemsJson: [{ quantity: 28 }], reviewNotes: 'Manual correction' });
  const reconciled = await request(app).post(`/api/inbound-orders/${id}/review-draft/refresh-from-latest-parse`).send({ expectedSnapshotId: reviewed.body.data.snapshotId });
  expect(reconciled.status).toBe(200); expect(reconciled.body.data.reviewedLineItemsJson[0].quantity).toBe(28);
  const submitted = { ...input, expectedSnapshotId: reconciled.body.data.snapshotId };
  const created = await request(app).post(`/api/inbound-orders/${id}/create-order`).send(submitted);
  expect(created.status).toBe(200);
  const order = await new OrdersRepository(secondDb as any).getOrderById(org, created.body.data.orderId);
  expect(order).toMatchObject({ customerId: fixture.customer.id, lineItems: [{ productId: fixture.product.id, quantity: 28, requiresPrepress: true, workflowState: 'ready_for_prepress' }] });
  expect(Number(order?.lineItems[0].totalPrice)).toBe(165);
  const repeated = await request(app).post(`/api/inbound-orders/${id}/create-order`).send(submitted);
  expect(repeated.status).toBe(200); expect(repeated.body.data.orderId).toBe(order?.id);
  expect(await secondDb.select().from(schema.orders).where(eq(schema.orders.organizationId, org))).toHaveLength(1);
  expect((await record())?.createdOrderId).toBe(order?.id);
});

test('manual source review cannot bypass unavailable files, concurrent evidence changes or tenant isolation', async () => {
  await repo.createFile({ organizationId: org, inboundRecordId: id, sourceFilename: 'PO.pdf', role: 'po', status: 'quarantined', mimeType: 'application/pdf', metadataJson: { attachmentState: 'scan_pending' } });
  const app = bulkApp(); const original = (await state()).fingerprint;
  const start = await request(app).post(`/api/inbound-orders/${id}/review-draft/manual`).send({ action: 'initialize', expectedSnapshotId: null, expectedEvidenceFingerprint: original });
  expect(start.status).toBe(200); const saved = (await repo.listReviewSnapshots(org, id))[0];
  await expect(approve(saved)).rejects.toThrow();
  const before = await repo.listReviewSnapshots(org, id);
  const foreign = await request(bulkApp('foreign')).post(`/api/inbound-orders/${id}/review-draft/manual`).send({ action: 'initialize', expectedSnapshotId: null, expectedEvidenceFingerprint: original });
  expect(foreign.status).toBe(404); expect(await repo.listReviewSnapshots(org, id)).toEqual(before);
  await expect(blockedByEvidence(async repository => repository.createReviewSnapshotWithEvent({ expectedDraftSnapshotId: saved.id,
    manuallyReviewedEvidenceFingerprint: original, snapshot: { organizationId: org, inboundRecordId: id, snapshotType: 'approval', payloadJson: saved.payloadJson },
    event: { ...event, actorUserId: user } }), async () => {
      await pool.query('update inbound_order_records set raw_payload_json=$1 where id=$2', [{ bodyText: 'Concurrent changed source' }, id]);
    })).rejects.toThrow();
  expect(await repo.listReviewSnapshots(org, id)).toEqual(before);
});


test('manual fallback competing initializations produce one canonical snapshot', async () => {
  const fingerprint = (await state()).fingerprint;
  const input = { action: 'initialize' as const, expectedSnapshotId: null, expectedEvidenceFingerprint: fingerprint };
  const results = await Promise.allSettled([new InboundOrderService(repo).prepareManualReviewDraft({ ...identity(), actorUserId: user, input }),
    new InboundOrderService(other).prepareManualReviewDraft({ ...identity(), actorUserId: user, input })]);
  expect(results.some(result => result.status === 'fulfilled')).toBe(true);
  expect(await repo.listReviewSnapshots(org, id)).toHaveLength(1);
  expect((await record())?.createdOrderId).toBeNull();
});

test('acceptance: Job Label is versioned, retains staff ownership across parsing and reaches one canonical Prepress Order',async()=>{
 const {service,input,parsed,customer,product}=await editablePersistenceFixture();
 const submission={...input,reviewedOrderJson:{...input.reviewedOrderJson,jobLabel:'Titan Bassett Yard Signs - staff'},reviewedLineItemsJson:input.reviewedLineItemsJson.map(line=>({...line,quantitySource:'staff_selected' as const}))};
 const saved=await service.saveReviewDraft({...identity(),actorUserId:user,draft:submission});const independent=new InboundOrderService(other);
 expect((await independent.getReviewDraft({...identity(),actorUserId:user})).reviewedOrderJson.jobLabel).toBe('Titan Bassett Yard Signs - staff');
 await repo.createParseAttempt({organizationId:org,inboundOrderRecordId:id,status:'success',parsedDraft:{...parsed,order:{...parsed.order,jobLabel:'Different AI suggestion'}},rawResponse:{inboundEvidenceFingerprint:(await state()).fingerprint}});
 const refreshed=await independent.getReviewDraft({...identity(),actorUserId:user});expect(refreshed.hasNewerParse).toBe(true);expect(refreshed.reviewedOrderJson.jobLabel).toBe('Titan Bassett Yard Signs - staff');
 const reconciled=await service.refreshReviewDraftFromLatestParse({...identity(),actorUserId:user,expectedSnapshotId:saved.snapshotId});expect(reconciled.reviewedOrderJson.jobLabel).toBe('Titan Bassett Yard Signs - staff');
 await expect(service.saveReviewDraft({...identity(),actorUserId:user,draft:{...submission,expectedSnapshotId:saved.snapshotId}})).rejects.toThrow('Saved draft changed');
 await expect(independent.getReviewDraft({organizationId:'foreign',inboundRecordId:id,actorUserId:user})).rejects.toThrow('not found');
 const ready=await service.markReviewDraftReady({...identity(),actorUserId:user});await db.insert(schema.stations).values({id:randomUUID(),organizationId:org,key:'prepress',name:'Prepress',active:true});
 const draft=inboundOrderReviewDraftSaveSchema.parse({...ready,status:'draft',expectedSnapshotId:ready.snapshotId});const created=await service.createOrderFromReviewDraft({...identity(),actorUserId:user,draft});
 const order=await new OrdersRepository(secondDb as any).getOrderById(org,created.orderId);expect(order).toMatchObject({label:'Titan Bassett Yard Signs - staff',customerId:customer.id,lineItems:[{productId:product.id,quantity:28,totalPrice:165,workflowState:'ready_for_prepress'}]});
 expect((await service.createOrderFromReviewDraft({...identity(),actorUserId:user,draft})).orderId).toBe(created.orderId);expect(await db.select().from(schema.orders).where(eq(schema.orders.organizationId,org))).toHaveLength(1);
});

test('synthetic yard-sign PO corrections reach the custom product, exact staff price, and held Prepress with source artwork', async () => {
  const poNumber = 'QA-SIGN-417';
  const sourceText = '12 yard signs, 16.25 x 24 in, 4mil Coro, contour cut, different artwork on each side';
  const source = { subject: 'Synthetic park opening signs', bodyText: `${sourceText}; $60 + $20 rush = $80`, messageId: 'qa-sign-message' };
  await db.update(schema.inboundOrderRecords).set({ sourceMessageId: source.messageId, rawPayloadJson: source })
    .where(eq(schema.inboundOrderRecords.id, id));
  await configureArchiveTestStorage();
  const bytes = Buffer.from('%PDF-1.4\nsynthetic front sign source');
  const filename = 'qa-sign-front.pdf';
  const { linkedRecord: front } = await storageApplicationService.finalizeUpload({ organizationId: org, createdByUserId: user,
    resource: { organizationId: org, resourceType: 'inbound_order', resourceId: id },
    source: { kind: 'buffer', buffer: bytes, originalFilename: filename, mimeType: 'application/pdf' },
    persistLink: async (tx, result) => (await tx.insert(schema.inboundOrderFiles).values({ organizationId: org, inboundRecordId: id,
      fileRecordId: result.fileRecord.id, sourceFilename: filename, role: 'artwork', mimeType: 'application/pdf',
      sizeBytes: bytes.length, status: 'available', checksum: result.fileRecord.checksum, providerMessageId: source.messageId }).returning())[0],
  });
  const f = await editablePersistenceFixture(parsed => ({ ...parsed,
    order: { ...parsed.order, poNumber, poTotalPriceCents: 8000, requestedPickup: true },
    lineItems: [{ ...parsed.lineItems[0], sourceText, quantity: 12, width: 24, height: 18,
      dimensionsUnit: 'in', materialText: '4mil Coro', finishingTexts: ['Contour cut'] }],
  }));
  expect(f.initialized.reviewedLineItemsJson).toMatchObject([{ selectedProductId: f.product.id, sourceText }]);
  await db.update(schema.products).set({ name: 'Yard Signs 24x18', category: 'Coroplast / Yard Signs', description: 'Corrugated plastic yard signs' })
    .where(eq(schema.products.id, f.product.id));
  const [custom] = await db.insert(schema.products).values({ organizationId: org, name: 'Coroplast', category: 'Coroplast / Yard Signs',
    description: 'Custom sized corrugated plastic yard signs', isActive: true, measurementMode: 'dimensions_required', pricingMode: 'area',
    pricingProfileKey: 'default' }).returning();
  const [version] = await db.insert(schema.pbv2TreeVersions).values({ organizationId: org, productId: custom.id, status: 'ACTIVE', schemaVersion: 2,
    treeJson: { schemaVersion: 2, rootNodeIds: [], nodes: {}, meta: { pricingV2: { base: { perSqftCents: 300 } } } } }).returning();
  await db.update(schema.products).set({ pbv2ActiveTreeVersionId: version.id }).where(eq(schema.products.id, custom.id));
  const search = { organizationId: org, productName: 'Yard Signs', width: 16.25, height: 24, dimensionsUnit: 'in', materialText: '4mil Coro', limit: 5 };
  expect((await repo.searchProductCandidates(search)).filter(row => row.confidence >= 72).map(row => row.id)).toEqual([custom.id]);
  expect((await repo.searchProductCandidates({ ...search, width: 24, height: 18 })).filter(row => row.confidence >= 72).map(row => row.id)).toEqual([f.product.id]);
  expect(await other.searchProductCandidates({ ...search, organizationId: 'foreign' })).toEqual([]);

  await db.insert(schema.stations).values({ id: randomUUID(), organizationId: org, key: 'prepress', name: 'Prepress', active: true });
  const draft = inboundOrderReviewDraftSaveSchema.parse({ ...f.input,
    reviewedArtworkJson: { ...f.input.reviewedArtworkJson, status: 'to_follow', notes: 'Back artwork will follow; keep out of Production.' },
    reviewedLineItemsJson: [{ ...f.input.reviewedLineItemsJson[0], selectedProductId: custom.id, pbv2TreeVersionId: version.id,
      width: 16.25, height: 24, dimensionsUnit: 'in', dimensionsSource: 'staff_selected', quantity: 12, quantitySource: 'staff_selected',
      optionSelectionsJson: null,
      pricingReviewJson: { priceOverrideMode: 'override_total_after_margin', priceOverrideValueCents: 9457, priceOverrideSource: 'staff' },
      artworkLinks: [{ fileId: front.id, fileRecordId: front.fileRecordId, filename, role: 'artwork', classification: 'ARTWORK', source: 'staff_selected', assignmentSide: 'front' }],
    }],
  });
  const saved = await f.service.saveReviewDraft({ ...identity(), actorUserId: user, draft });
  const reloaded = await new InboundOrderService(other).getReviewDraft({ ...identity(), actorUserId: user });
  expect(reloaded).toMatchObject({ snapshotId: saved.snapshotId, sourceParseAttemptId: f.parseAttempt.id,
    reviewedLineItemsJson: [{ selectedProductId: custom.id, quantity: 12, width: 16.25, height: 24, materialText: '4mil Coro', sourceText,
      pricingReviewJson: { status: 'mismatch', comparisonType: 'total', poTotalPriceCents: 8000, systemPriceCents: 9750,
        differenceCents: 1750, priceOverrideSource: 'staff', effectiveTotalCents: 9457 },
      artworkLinks: [expect.objectContaining({ fileId: front.id, assignmentSide: 'front' })] }],
  });
  const approvedPrice = await f.service.saveReviewDraft({ ...identity(), actorUserId: user, draft: inboundOrderReviewDraftSaveSchema.parse({
    ...reloaded, expectedSnapshotId: reloaded.snapshotId,
    reviewedLineItemsJson: reloaded.reviewedLineItemsJson.map(line => ({ ...line, pricingReviewJson: {
      ...line.pricingReviewJson, acknowledged: true, resolution: 'pricing_exception', resolutionNote: 'Synthetic staff-approved price for corrected size.',
    } })),
  }) });
  expect(approvedPrice.reviewedLineItemsJson[0].pricingReviewJson).toMatchObject({ status: 'resolved', effectiveTotalCents: 9457 });
  const result = await request(bulkApp(org, other)).post(`/api/inbound-orders/${id}/create-order`)
    .send({ ...approvedPrice, expectedSnapshotId: approvedPrice.snapshotId }).expect(200);
  const orderId = result.body.data.orderId;
  const order = await new OrdersRepository(secondDb as any).getOrderById(org, orderId);
  expect(order).toMatchObject({ poNumber, customerId: f.customer.id, lineItems: [{ productId: custom.id, quantity: 12,
    width: '16.25', height: '24.00', totalPrice: 94.57, requiresPrepress: true, workflowState: 'ready_for_prepress',
    specsJson: { inbound: { recordId: id, sourceText, materialText: '4mil Coro', finishingTexts: ['Contour cut'], artworkBypassed: true } },
  }] });
  const lineItemId = order!.lineItems[0].id;
  expect(await secondDb.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.orderId, orderId))).toMatchObject([
    { id: lineItemId, totalPrice: '94.57', overridePriceCents: 9457, pbv2SnapshotJson: { treeVersionId: version.id } },
  ]);
  expect(await secondDb.select().from(schema.lineItemArtwork).where(eq(schema.lineItemArtwork.orderId, orderId))).toMatchObject([
    { lineItemId, fileRecordId: front.fileRecordId, role: 'customer_source', side: 'front', status: 'current' },
  ]);
  const attachments = await secondDb.select().from(schema.orderAttachments).where(eq(schema.orderAttachments.orderId, orderId));
  expect(attachments).toMatchObject([{ orderLineItemId: lineItemId, fileRecordId: front.fileRecordId, role: 'artwork', side: 'front' }]);
  expect(await other.getFile(org, id, front.id)).toMatchObject({ providerMessageId: source.messageId, createdOrderAttachmentId: attachments[0].id });
  expect(await other.getRecord(org, id)).toMatchObject({ rawPayloadJson: source, sourceMessageId: source.messageId, createdOrderId: orderId });
  expect(await secondDb.select().from(schema.productionJobs).where(eq(schema.productionJobs.organizationId, org))).toMatchObject([
    { lineItemId, stationKey: 'prepress', status: 'queued' },
  ]);
  await db.update(schema.products).set({ isActive: false }).where(eq(schema.products.id, custom.id));
  expect(await repo.searchProductCandidates(search)).toEqual([]);
});

test('acceptance: PO classification API persists canonical tenant-scoped review without clearing quarantine or source history',async()=>{
 const file=await repo.createFile({organizationId:org,inboundRecordId:id,sourceFilename:'QA PO.pdf',mimeType:'application/pdf',role:'email_attachment',status:'quarantined',checksum:'qa-source-identity',metadataJson:{attachmentState:'scan_pending',providerMessageId:'qa-source-message'}});
 const app=bulkApp();const url=`/api/inbound-orders/${id}/files/${file.id}/classification`;
 const response=await request(app).post(url).send({classification:'PO',rememberForCustomer:false});expect(response.status).toBe(200);
 const saved=await other.getFile(org,id,file.id);expect(saved).toMatchObject({role:'po',status:'quarantined',checksum:'qa-source-identity',metadataJson:{attachmentState:'scan_pending',providerMessageId:'qa-source-message',attachmentClassification:{classification:'PO',source:'manual_override'}}});
 expect((await repo.listEvents(org,id)).filter(event=>event.eventType==='attachment.classification.updated')).toHaveLength(1);
 const foreign=await request(bulkApp('foreign',other)).post(url).send({classification:'ARTWORK'});expect(foreign.status).toBe(404);expect(await repo.getFile(org,id,file.id)).toEqual(saved);expect(await db.select().from(schema.orders).where(eq(schema.orders.organizationId,org))).toHaveLength(0);
});

test('ordinary single-PO conversion links the original with a blank PO number and recovers from a link failure', async () => {
  await configureArchiveTestStorage();
  const file = await storeInboundPdf(org, user, id, 'Single original.pdf', 'po', 'Customer purchase order supplied without a PO number');
  const { input } = await editablePersistenceFixture();
  await db.insert(schema.stations).values({ id: randomUUID(), organizationId: org, key: 'prepress', name: 'Prepress', active: true });
  const draft = { ...input, reviewedOrderJson: { ...input.reviewedOrderJson, poNumber: null } };
  const app = bulkApp();
  const url = `/api/inbound-orders/${id}/create-order`;
  const originalUpdate = InboundOrdersRepository.prototype.updateFile;
  const failure = jest.spyOn(InboundOrdersRepository.prototype, 'updateFile').mockImplementation(function (this: InboundOrdersRepository, args) {
    return args.patch.createdOrderAttachmentId ? Promise.resolve(null) : originalUpdate.call(this, args);
  });
  try {
    const failed = await request(app).post(url).send(draft).expect(409);
    expect(failed.body.message).toContain('Could not link the original Customer PO');
    expect(await db.select().from(schema.orders).where(eq(schema.orders.organizationId, org))).toHaveLength(0);
    expect((await repo.getFile(org, id, file.id))?.createdOrderAttachmentId).toBeNull();
  } finally { failure.mockRestore(); }

  const savedDraft = (await request(app).get(`/api/inbound-orders/${id}/review-draft`).expect(200)).body.data;
  const retry = { ...draft, expectedSnapshotId: savedDraft.snapshotId };
  const created = await request(app).post(url).send(retry).expect(200);
  const repeated = await request(app).post(url).send(retry).expect(200);
  const orderId = created.body.data.orderId;
  expect(repeated.body.data).toMatchObject({ orderId, alreadyConverted: true });
  const attachments = await db.select().from(schema.orderAttachments).where(eq(schema.orderAttachments.orderId, orderId));
  expect(attachments).toEqual([expect.objectContaining({
    fileRecordId: file.fileRecordId, originalFilename: 'Single original.pdf', role: 'customer_po',
    orderLineItemId: null, customerPoCurrent: true, customerVisible: false,
  })]);
  expect((await repo.getFile(org, id, file.id))?.createdOrderAttachmentId).toBe(attachments[0].id);
  const completed = await request(app).get("/api/inbound-orders").query({ statusGroup: "converted" }).expect(200);
  expect(completed.body.data).toEqual([expect.objectContaining({ id, accountabilityBucket: "converted", pendingPurchaseOrders: [] })]);
  expect(completed.body.summary).toMatchObject({ needsReview: 0, convertedSubmitted: 1, withWarnings: 0 });
  await expect(computeOperationalCounts(org, ["inbound.queue"])).resolves.toEqual({ "inbound.queue": 0 });

});

test('separate PO attachments retain independent drafts, artwork, order links and retry safety', async () => {
  const { customer, product, parsed, version, service } = await editablePersistenceFixture();
  const [contact] = await db.insert(schema.customerContacts).values({ organizationId: org, firstName: 'Purchase', lastName: 'Contact',
    email: 'buyer@example.invalid' }).returning();
  await db.insert(schema.customerContactLinks).values({ organizationId: org, customerId: customer.id, contactId: contact.id });
  await db.update(schema.inboundOrderRecords).set({ matchedCustomerId: customer.id, matchedContactId: contact.id,
    rawPayloadJson: { subject: 'Two separate purchases', bodyText: 'Please prepare both for pickup. PO 99999 is an older order.', sender: { email: 'forwarded@outside.invalid' } } })
    .where(eq(schema.inboundOrderRecords.id, id));
  await configureArchiveTestStorage();
  const staffNote = 'QA PRIVATE: protect the printed face.\nKeep this with the North line only.';
  const scenarios = [
    { po: '45101', filename: 'PO 45101.pdf', name: 'North Graphic', quantity: 7, art: 'North-artwork.pdf' },
    { po: null, filename: 'South PO.pdf', name: 'South Graphic', quantity: 12, art: 'South-artwork.pdf' },
  ];
  const storedPdf = (filename: string, role: 'po' | 'artwork', contents: string) => storeInboundPdf(org, user, id, filename, role, contents);
  type StoredFile = Awaited<ReturnType<typeof storedPdf>>;
  const files: Array<{ po: StoredFile; art: StoredFile }> = [];
  for (const row of scenarios) {
    files.push({ po: await storedPdf(row.filename, 'po', `${row.po ? `Purchase Order Number: ${row.po}\n` : ''}Product: ${row.name}\nQuantity: ${row.quantity}\nSize: 24 x 18 in`),
      art: await storedPdf(row.art, 'artwork', row.name) });
  }
  const revisionEmailId = randomUUID();
  await db.insert(schema.inboundOrderRecords).values({
    id: revisionEmailId, organizationId: org, sourceType: 'email', sourceTrustLevel: 'manual_internal',
    status: 'needs_review', matchedCustomerId: customer.id, matchedContactId: contact.id,
    receivedAt: new Date(), rawPayloadJson: { subject: 'Revised North Graphic purchase order' },
  });
  const revision = await storeInboundPdf(org, user, revisionEmailId, scenarios[0].filename, 'po', 'Revised North Graphic PO. New print instructions.');
  const modelCalls: string[][] = [];
  const parser = new InboundOrderParsingService(repo, () => ({
    generateJson: async ({ user: prompt }: {user: string}) => {
      const evidence = scenarios.filter(row => prompt.includes(`Product: ${row.name}`));
      modelCalls.push(evidence.map(row => row.name));
      expect(evidence).toHaveLength(1);
      expect(prompt).toContain('Please prepare both for pickup');
      expect(prompt).not.toContain('artwork.pdf');
      const [row] = evidence;
      const result = { ...parsed, customer: { ...parsed.customer, sourceName: 'Purchase Contact' },
        order: { ...parsed.order, poNumber: row.po ? '99999' : null, jobLabel: row.name, requestedPickup: true },
        lineItems: [{ ...parsed.lineItems[0], productName: product.name, sourceText: row.name, proposedProductId: product.id,
          quantity: row.quantity, width: 24, height: 18, dimensionsUnit: 'in', optionTexts: ['Single sided'] }] };
      return { provider: 'fixture', model: 'selected-document', rawText: JSON.stringify(result), parsed: result, requestMetadata: {} };
    },
  }) as any, undefined, undefined, undefined, async () => false);
  const competitor = randomUUID();
  await db.insert(schema.users).values({ id: competitor, email: `${competitor}@example.invalid`, role: 'admin' });
  function api(orgId = org, actorId = user, repository = repo) {
    const app = express();
    app.use(express.json());
    registerInboundOrderRoutes(app, {
      isAuthenticated: (req: any, _res: any, next: any) => { req.user = { id: actorId, role: 'admin', accountType: 'INTERNAL_USER' }; next(); },
      tenantContext: (req: any, _res: any, next: any) => { req.organizationId = orgId; req.actorOrgRole = 'admin'; req.orgRole = 'admin'; next(); },
      assertInternalUser: () => true,
      inboundOrderService: repository === repo ? service : new InboundOrderService(repository),
      inboundOrderParsingService: parser, inboundOrdersRepository: repository,
    });
    return app;
  }
  const app = api(), second = api(org, competitor, other);
  const base = '/api/inbound-orders';
  const open = (server: typeof app, fileId: string) => request(server).post(`${base}/${id}/purchase-order-reviews`).send({ fileId });
  expect((await open(api('foreign-org'), files[0].po.id)).status).toBe(409);
  expect((await open(app, randomUUID())).status).toBe(409);
  expect((await request(app).get(`${base}/${id}`)).body.data.purchaseOrderReviews).toEqual([]);
  const queue = (statusGroup: string, rest: Record<string, string> = {}) =>
    request(app).get(base).query({ statusGroup, ...rest }).expect(200);
  const checkQueue = async (remaining: string[]) => {
    const active = await queue("active");
    const row = active.body.data.find((item: { id: string }) => item.id === id);
    if (remaining.length) {
      expect(row.pendingPurchaseOrders.map((item: { sourceFileId: string }) => item.sourceFileId)).toEqual(remaining);
      expect(row.pendingPurchaseOrders.every((item: { canOpen: boolean }) => item.canOpen)).toBe(true);
      expect((await queue("active", { hasWarnings: "true" })).body.data).toContainEqual(expect.objectContaining({ id }));
    } else {
      expect(row).toBeUndefined();
      expect((await queue("active", { hasWarnings: "true" })).body.data).not.toContainEqual(expect.objectContaining({ id }));
      expect((await queue("converted", { search: scenarios[0].po! })).body.data)
        .toContainEqual(expect.objectContaining({ id, pendingPurchaseOrders: [], documentOrderCount: 2 }));
    }
    const completed = await queue("converted");
    expect(completed.body.summary.convertedSubmitted).toBe(completed.body.data.length);
    expect(active.body.data.length).toBe(active.body.summary.needsReview + active.body.summary.readyReviewed + active.body.summary.waitingOnCustomer);
    await expect(computeOperationalCounts(org, ["inbound.queue"])).resolves.toEqual({ "inbound.queue": active.body.data.length });
  };
  await checkQueue(files.map(row => row.po.id));
  const browser = process.env.INBOUND_PO_BROWSER_VALIDATION === '1';
  if (browser) {
    const auth: express.RequestHandler = (req, _res, next) => {
      Object.assign(req, { user: { id: user, role: 'admin', accountType: 'INTERNAL_USER' }, organizationId: org, actorOrgRole: 'admin', orgRole: 'admin' });
      next();
    };
    const pass: express.RequestHandler = (_req, _res, next) => next();
    const guards = { isAuthenticated: auth, tenantContext: pass, isAdmin: pass, isAdminOrOwner: pass, assertInternalUser: () => true };
    const { registerOrderRoutes } = await import('../routes/orders.routes');
    const { registerArtworkAccessRoutes } = await import('../routes/artworkAccess.routes');
    await registerOrderRoutes(app, guards);
    registerArtworkAccessRoutes(app, guards);
    const listener = app.listen(0, '127.0.0.1');
    try {
      await new Promise<void>((resolve, reject) => { listener.once('listening', resolve); listener.once('error', reject); });
      const address = listener.address();
      if (!address || typeof address === 'string') throw new Error('Disposable browser backend did not start');
      const child = spawn(process.execPath, ['e2e/local-inbound-workflow/verify-purchase-order-reviews.mjs', String(address.port), id, revisionEmailId],
        { cwd: process.cwd(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let log = '';
      child.stdout.on('data', chunk => { log += chunk; });
      child.stderr.on('data', chunk => { log += chunk; });
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', code => code === 0 ? resolve() : reject(new Error(log)));
      });
      console.info(log.trim());
    } finally { await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve())); }
  } else {
    for (let i = 0; i < scenarios.length; i++) {
      const [first, repeated] = await Promise.all([open(app, files[i].po.id), open(second, files[i].po.id)]);
      expect([first.status, repeated.status].sort()).toEqual([200, 201]);
      const reviewId = first.body.data.reviewId;
      expect(repeated.body.data.reviewId).toBe(reviewId);
      const url = `${base}/${reviewId}`;
      const result = await request(app).post(url + '/parse').send({});
      expect({ status: result.status, body: result.body }).toMatchObject({ status: 200, body: { success: true } });
      const detail = (await request(app).get(url)).body.data;
      expect(detail.files.filter((file: any) => file.role === 'po').map((file: any) => file.fileRecordId)).toEqual([files[i].po.fileRecordId]);
      const reviewed = (await request(app).get(url + '/review-draft')).body.data;
      expect(reviewed.reviewedCustomerJson).toMatchObject({ selectedCustomerId: customer.id, selectedContactId: contact.id });
      expect(reviewed.reviewedOrderJson.poNumber).toBe(scenarios[i].po);
      expect(reviewed.reviewedLineItemsJson).toMatchObject([{ quantity: scenarios[i].quantity, artworkLinks: [] }]);
      const art = reviewed.reviewedArtworkJson.unassignedAttachments.find((file: any) => file.fileRecordId === files[i].art.fileRecordId);
      const input = inboundOrderReviewDraftSaveSchema.parse({ ...reviewed, expectedSnapshotId: reviewed.snapshotId,
        reviewedOrderJson: { ...reviewed.reviewedOrderJson, intent: 'order', fulfillmentType: 'pickup' },
        reviewedLineItemsJson: reviewed.reviewedLineItemsJson.map((line: any) => ({ ...line, selectedProductId: product.id, pbv2TreeVersionId: version.id,
          optionSelectionsJson: { schemaVersion: 2, selected: { sides: { choiceId: 'single', value: 'single' } } },
          pricingReviewJson: { priceOverrideMode: 'override_unit_after_margin', priceOverrideValueCents: 125, priceOverrideSource: 'staff' },
          productionNotes: i === 0 ? staffNote : null,
          artworkLinks: [{ ...art, source: 'staff_selected', productionQuantity: scenarios[i].quantity }] })),
        reviewedArtworkJson: { ...reviewed.reviewedArtworkJson, status: 'supplied',
          unassignedAttachments: reviewed.reviewedArtworkJson.unassignedAttachments.filter((file: any) => file.fileId !== art.fileId) },
      });
      const saved = await request(app).put(url + '/review-draft').send({ ...input, reviewNotes: `Independent edit ${i + 1}` }).expect(200);
      expect((await request(second).get(url + '/review-draft').expect(200)).body.data.reviewNotes).toBe(`Independent edit ${i + 1}`);
      const submit = (server: typeof app) => request(server).post(url + '/create-order').send({ ...input, expectedSnapshotId: saved.body.data.snapshotId });
      const writes = await Promise.all([submit(app), submit(second)]);
      expect(writes.map(write => ({ status: write.status, errors: write.body.errors, message: write.body.message }))).toEqual(
        expect.arrayContaining([expect.objectContaining({ status: 200 })]),
      );
      expect((await submit(second).expect(200)).body.data.alreadyConverted).toBe(true);
      const email = await request(app).get(`${base}/${id}`).expect(200);
      expect(email.body.data.purchaseOrderReviews).toHaveLength(i + 1);
      expect(email.body.data.record.createdOrderId).toBeNull();
      await checkQueue(files.slice(i + 1).map(row => row.po.id));
      if (i === 0) {
        // A historical email-level link, including one to the already entered
        // first PO, cannot discharge the second document.
        await db.update(schema.inboundOrderRecords).set({ createdOrderId: email.body.data.purchaseOrderReviews[0].orderId })
          .where(eq(schema.inboundOrderRecords.id, id));
        await checkQueue([files[1].po.id]);
        await db.update(schema.inboundOrderRecords).set({ createdOrderId: null }).where(eq(schema.inboundOrderRecords.id, id));
      }
    }
  }
  expect(modelCalls).toEqual([['North Graphic'], ['South Graphic']]);
  const linked = await repo.listPurchaseOrderReviews(org, id);
  expect(linked).toHaveLength(2);
  await checkQueue([]);
  // Recreate the historical disagreement: exact document links, raw Needs Review,
  // a stale parser warning and no parent Order link or parent completion write.
  const [completedParent] = await db.select().from(schema.inboundOrderRecords).where(eq(schema.inboundOrderRecords.id, id));
  await db.update(schema.inboundOrderRecords).set({
    status: "needs_review", reviewOutcome: null, requiresHumanDecision: true, reviewRequiredReason: "Old parser warning",
    normalizedPayloadJson: { ...completedParent.normalizedPayloadJson, evidenceResolution: null,
      unresolvedEvidenceFingerprint: completedParent.normalizedPayloadJson.evidenceFingerprint },
  }).where(eq(schema.inboundOrderRecords.id, id));
  await db.insert(schema.inboundOrderWarnings).values({ organizationId: org, inboundRecordId: id, code: "OLD_PARSE_WARNING", message: "Old draft warning" });
  expect((await queue("active")).body.data).toContainEqual(expect.objectContaining({ id, hasNewEvidence: true }));
  await db.insert(schema.inboundOrderEvents).values({
    organizationId: org, inboundRecordId: id, eventType: "evidence.reopened", actorType: "system",
    createdAt: completedParent.createdAt, metadataJson: { evidenceFingerprint: completedParent.normalizedPayloadJson.evidenceFingerprint },
  });
  await checkQueue([]);
  await repo.getEvidenceState(org, id); // unchanged source rescan
  await checkQueue([]);
  await db.update(schema.inboundOrderRecords).set({ status: completedParent.status, reviewOutcome: completedParent.reviewOutcome,
    requiresHumanDecision: completedParent.requiresHumanDecision, reviewRequiredReason: completedParent.reviewRequiredReason,
    normalizedPayloadJson: completedParent.normalizedPayloadJson }).where(eq(schema.inboundOrderRecords.id, id));

  expect(new Set(linked.map(link => link.orderId)).size).toBe(2);
  const persisted = await db.select().from(schema.orders).where(eq(schema.orders.organizationId, org));
  expect(persisted).toHaveLength(2);
  for (let i = 0; i < scenarios.length; i++) {
    const source = linked.find(link => link.sourceFileId === files[i].po.id)!;
    const order = await new OrdersRepository(secondDb as any).getOrderById(org, source.orderId!);
    expect(order).toMatchObject({ customerId: customer.id, contactId: contact.id, poNumber: scenarios[i].po,
      lineItems: [{ productId: product.id, quantity: scenarios[i].quantity, productionNotes: i === 0 ? staffNote : null }] });
    expect(order!.lineItems[0].description).not.toContain('QA PRIVATE');
    const traveler = await getOrderTravelerSource(org, order!.id);
    expect(traveler?.lineItems[0].productionNotes).toBe(i === 0 ? staffNote : null);
    expect(await getOrderTravelerSource('foreign-org', order!.id)).toBeNull();
    const portalRequest = { organizationId: org, portalCustomerId: customer.id, portalCustomer: customer, user: { id: user } } as unknown as Parameters<typeof getPortalOrder>[0];
    const portal = await getPortalOrder(portalRequest, order!.id);
    expect(portal?.id).toBe(order!.id);
    expect(JSON.stringify(portal)).not.toContain('QA PRIVATE');
    const attachments = await db.select().from(schema.orderAttachments).where(eq(schema.orderAttachments.orderId, order!.id));
    const assigned = attachments.filter(attachment => attachment.orderLineItemId);
    expect(assigned.map(attachment => attachment.fileRecordId)).toEqual([files[i].art.fileRecordId]);
    const po = attachments.filter(attachment => attachment.role === 'customer_po');
    expect(po).toContainEqual(expect.objectContaining({ fileRecordId: files[i].po.fileRecordId, originalFilename: scenarios[i].filename,
      customerPoCurrent: i === 0 ? !browser : true, orderLineItemId: null, customerVisible: false }));
    expect(po.map(file => file.fileRecordId).sort()).toEqual(
      (browser && i === 0 ? [files[i].po.fileRecordId, revision.fileRecordId] : [files[i].po.fileRecordId]).sort());
    expect((await open(second, files[i].po.id).expect(200)).body.data).toMatchObject({ reviewId: source.id, orderId: order!.id, created: false });
  }
  expect(await repo.listFiles(org, id)).toHaveLength(4);
  expect((await record())?.createdOrderId).toBeNull();

  const previous = linked.find(link => link.sourceFileId === files[0].po.id)!;
  const later = !browser ? await storeInboundPdf(org, user, id, "New third PO.pdf", "po", "A later, separately actionable purchase") : null;
  if (later) {
    await checkQueue([later.id]);
    expect((await request(app).get(base + "/" + id).expect(200)).body.data.purchaseOrderReviews)
      .toEqual(expect.arrayContaining(linked));
  }
  const previousOrderId = previous.orderId!;
  const otherOrderId = linked.find(link => link.sourceFileId === files[1].po.id)!.orderId!;
  const orderFiles = (orderId: string) => db.select().from(schema.orderAttachments).where(eq(schema.orderAttachments.orderId, orderId));
  const original = (await orderFiles(previousOrderId)).find(file => file.fileRecordId === files[0].po.fileRecordId)!;
  const unrelated = (await orderFiles(otherOrderId)).find(file => file.fileRecordId === files[1].po.fileRecordId)!;
  if (!browser) {
    // Existing supporting-evidence classification does not change any Order.
    await request(app).post(`${base}/${revisionEmailId}/files/classification/bulk`).send({ fileIds: [revision.id], classification: 'REFERENCE' }).expect(200);
    await request(app).post(`${base}/${revisionEmailId}/purchase-order-reviews`).send({ fileId: revision.id }).expect(409);
    expect((await orderFiles(previousOrderId)).find(file => file.id === original.id)?.customerPoCurrent).toBe(true);

    const revisionOpened = await request(app).post(`${base}/${revisionEmailId}/purchase-order-reviews`).send({ fileId: revision.id, purpose: 'revision' }).expect(201);
    const revisionId = revisionOpened.body.data.reviewId;
    expect((await queue("active")).body.data).toContainEqual(expect.objectContaining({
      id: revisionEmailId, pendingPurchaseOrders: [expect.objectContaining({ sourceFileId: revision.id, purpose: "revision" })],
    }));
    expect((await repo.listFiles(org, revisionId)).map(file => file.fileRecordId)).toEqual([revision.fileRecordId]);
    const revisionDetail = (await request(app).get(`${base}/${revisionId}`).expect(200)).body.data;
    const attach = (target: string | undefined, server = app) => request(server).post(`${base}/${revisionId}/attach-to-order`).send({
      orderId: previousOrderId, expectedEvidenceFingerprint: revisionDetail.record.normalizedPayloadJson.evidenceFingerprint,
      replacesPurchaseOrderAttachmentId: target, includeMessageHistory: false, includeParsedNotes: false,
    });
    const [independent] = await db.insert(schema.orderAttachments).values({
      orderId: previousOrderId, fileRecordId: files[1].po.fileRecordId, fileName: scenarios[1].filename,
      role: 'customer_po', customerPoCurrent: true,
    }).returning();
    await attach(undefined).expect(409);
    await attach(unrelated.id).expect(409);

    const failure = jest.spyOn(OrdersRepository.prototype, 'updateOrderAttachment').mockRejectedValueOnce(new Error('Disposable fixture revision failure'));
    try { await attach(original.id).expect(500); }
    finally { failure.mockRestore(); }
    const rolledBack = await orderFiles(previousOrderId);
    expect(rolledBack.find(file => file.id === original.id)?.customerPoCurrent).toBe(true);
    expect(rolledBack.some(file => file.fileRecordId === revision.fileRecordId)).toBe(false);

    const attempts = await Promise.all([attach(original.id), attach(original.id, second)]);
    for (const attempt of attempts) expect(attempt.body).toMatchObject({ success: true });
    expect(attempts[0].body.data.createdAttachmentIds).toEqual(attempts[1].body.data.createdAttachmentIds);
    expect((await orderFiles(previousOrderId)).find(file => file.id === independent.id)?.customerPoCurrent).toBe(true);
  }

  const revised = (await orderFiles(previousOrderId)).filter(file => file.fileRecordId === revision.fileRecordId);
  expect(revised).toEqual([expect.objectContaining({ originalFilename: scenarios[0].filename, customerPoCurrent: true, customerVisible: false })]);
  expect((await orderFiles(previousOrderId)).find(file => file.id === original.id)?.customerPoCurrent).toBe(false);
  expect((await orderFiles(otherOrderId)).find(file => file.id === unrelated.id)?.customerPoCurrent).toBe(true);
  expect(await repo.listPurchaseOrderReviews(org, revisionEmailId)).toContainEqual(expect.objectContaining({
    sourceFileId: revision.id, orderId: previousOrderId, purpose: 'revision',
  }));
  const auditRows = await db.select().from(schema.orderAuditLog).where(eq(schema.orderAuditLog.orderId, previousOrderId));
  const revisionAudit = auditRows.filter(row => row.actionType === 'inbound_record_attached');
  expect(revisionAudit).toEqual([expect.objectContaining({ metadata: expect.objectContaining({
    purchaseOrderRevision: { sourceFileId: revision.id, attachmentId: revised[0].id, supersedesAttachmentId: original.id },
  }) })]);
  if (later) {
    const asOrder = await open(app, later.id).expect(201);
    const revisionReview = await request(app).post(base + "/" + id + "/purchase-order-reviews")
      .send({ fileId: later.id, purpose: "revision" }).expect(200);
    expect(revisionReview.body.data).toMatchObject({ reviewId: asOrder.body.data.reviewId, purpose: "revision" });
    const revisionPath = base + "/" + revisionReview.body.data.reviewId;
    const current = (await request(app).get(revisionPath).expect(200)).body.data.record;
    await request(app).post(revisionPath + "/attach-to-order").send({
      orderId: otherOrderId, expectedEvidenceFingerprint: current.normalizedPayloadJson.evidenceFingerprint,
      replacesPurchaseOrderAttachmentId: unrelated.id, includeMessageHistory: false, includeParsedNotes: false,
    }).expect(200);
    await checkQueue([]);
    expect(await repo.listPurchaseOrderReviews(org, id)).toEqual(expect.arrayContaining([...linked,
      expect.objectContaining({ sourceFileId: later.id, orderId: otherOrderId, purpose: "revision" })]));

    const supporting = await storeInboundPdf(org, user, id, "Supporting document.pdf", "po", "A reference mistaken for a new PO");
    await checkQueue([supporting.id]);
    await request(app).post(base + "/" + id + "/files/classification/bulk").send({
      fileIds: [supporting.id], classification: "REFERENCE",
    }).expect(200);
    await checkQueue([]);

    const further = await storeInboundPdf(org, user, id, "Later revision with unrelated instructions.pdf", "po", "A changed purchase document");
    const parentBeforeText = (await repo.getRecord(org, id))!;
    await repo.updateRecordWithEvent({
      organizationId: org, inboundRecordId: id,
      patch: { rawPayloadJson: { ...parentBeforeText.rawPayloadJson, bodyText: "Separate new instructions require review." } },
      event: { actorType: 'system', eventType: 'email.thread_source_refreshed' },
    });
    const reopened = await request(app).post(base + "/" + id + "/purchase-order-reviews")
      .send({ fileId: further.id, purpose: "revision" }).expect(201);
    const furtherPath = base + "/" + reopened.body.data.reviewId;
    const openRevision = (await request(app).get(furtherPath).expect(200)).body.data.record;
    const replaces = (await orderFiles(otherOrderId)).find(file => file.role === 'customer_po' && file.customerPoCurrent)!;
    await request(app).post(furtherPath + "/attach-to-order").send({
      orderId: otherOrderId, expectedEvidenceFingerprint: openRevision.normalizedPayloadJson.evidenceFingerprint,
      replacesPurchaseOrderAttachmentId: replaces.id, includeMessageHistory: false, includeParsedNotes: false,
    }).expect(200);
    expect((await queue("active")).body.data).toContainEqual(expect.objectContaining({
      id, documentOrderCount: 2, pendingPurchaseOrders: [], hasNewEvidence: true,
    }));
  }
  expect(await db.select().from(schema.orders).where(eq(schema.orders.organizationId, org))).toHaveLength(2);
}, 180_000);
