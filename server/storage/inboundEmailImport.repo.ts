import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { db } from '../db';
import { countImports, type EmailRecovery, type ImportHeaders } from '@shared/inboundEmailImport';
import { auditLogs, inboundEmailImportJobs as jobs, inboundEmailMailboxes as mailboxes, inboundOrderEvents, inboundOrderRecords as records, organizations, userOrganizations, users, type InboundEmailMailbox } from '@shared/schema';
import { INBOUND_IMPORT_LEASE_MS, INBOUND_IMPORT_MAX_ATTEMPTS, type InboundEmailImportView, type InboundImportLinkedRequest } from '@shared/inboundEmailImport';
import { resolveInboundEmailIntakeSettingsFromPreferences } from '@shared/inboundEmailIntakeSettings';
import { inboundEmailRetryDelayMs } from '@shared/inboundEmailProcessing';
import { isWorkerEnabled } from '../workers/workerGates';
import { InboundEvidenceConflictError } from '../services/inboundOrders/inboundEmailEvidenceFingerprint';
import { reconcileDismissedImportJobs } from '../services/inboundOrders/inboundEmailImportDisposition';

import { inboundQueueBucketSql } from '../services/inboundOrders/inboundQueuePolicy';
import { inboundEmailMessageManifest } from '@shared/inboundEmailMessageManifest';

export type InboundImportJob = typeof jobs.$inferSelect;
export const importOrganizations = () => [...new Set((process.env.INBOUND_EMAIL_IMPORT_ORGANIZATION_IDS ?? '').split(',').map(value => value.trim()).filter(value => value && value !== '*'))];
export const isInboundImportRecoveryEnabled = (organizationId?: string) => isWorkerEnabled('INBOUND_EMAIL_IMPORTS', false) && importOrganizations().length > 0
  && (!organizationId || importOrganizations().includes(organizationId));
export const discoveryMailboxes = () => [...new Set((process.env.INBOUND_EMAIL_DISCOVERY_MAILBOX_IDS ?? '').split(',').map(value => value.trim()).filter(value => value && value !== '*'))];
export const isInboundDiscoveryEnabled = () => isWorkerEnabled('INBOUND_EMAIL_DISCOVERY', false)
  && isInboundImportRecoveryEnabled() && discoveryMailboxes().length > 0;
// Keep only bounded display metadata from provider reads already required by ingestion.
export function importHeaders(message: { senderName?: string | null; senderEmail?: string | null; subject?: string | null }): ImportHeaders {
  const { senderName, senderEmail } = message;
  return {
    sender: (senderName && senderEmail ? `${senderName} <${senderEmail}>` : senderEmail || senderName)?.slice(0, 640) || null,
    subject: message.subject?.slice(0, 500) || null,
  };
}

export class InboundEmailImportRepository {
  constructor(private readonly database = db) {}
  /** Railway's timer only schedules durable work. Mailbox row locks and the
   * existing unfinished-discovery index serialize replicas/restarts. No provider
   * call is made here. Failed windows require the existing staff retry action. */
  async scheduleDiscoveries(optionsFor: (mailbox: InboundEmailMailbox, now: Date) => NonNullable<InboundImportJob['discoveryJson']>) {
    if (!isInboundDiscoveryEnabled()) return 0;
    return this.database.transaction(async tx => {
      const candidates = await tx.select({ mailbox: mailboxes, settings: organizations.settings }).from(mailboxes)
        .innerJoin(organizations, eq(organizations.id, mailboxes.organizationId))
        .innerJoin(userOrganizations, and(eq(userOrganizations.organizationId, mailboxes.organizationId),
          eq(userOrganizations.userId, mailboxes.createdByUserId), inArray(userOrganizations.role, ['owner', 'admin'])))
        .innerJoin(users, and(eq(users.id, userOrganizations.userId), eq(users.accountType, 'INTERNAL_USER')))
        .where(and(inArray(mailboxes.id, discoveryMailboxes()), inArray(mailboxes.organizationId, importOrganizations()),
          eq(mailboxes.provider, 'gmail'), eq(mailboxes.enabled, true), eq(organizations.status, 'active'),
          eq(organizations.isArchived, false), eq(organizations.deleteState, 'active')))
        .orderBy(asc(mailboxes.id)).for('update', { of: mailboxes, skipLocked: true }).limit(20);
      let scheduled = 0;
      for (const { mailbox, settings: preferences } of candidates) {
        if (!isInboundDiscoveryEnabled()) break;
        const settings = resolveInboundEmailIntakeSettingsFromPreferences((preferences as any)?.preferences);
        if (!settings.inboundEmailIntakeEnabled || settings.inboundEmailPullPaused) continue;
        const [open] = await tx.select({ id: jobs.id }).from(jobs).where(and(eq(jobs.organizationId, mailbox.organizationId),
          eq(jobs.mailboxId, mailbox.id), eq(jobs.workKind, 'discovery'), sql`${jobs.status} not in ('complete','skipped')`)).limit(1);
        if (open) continue;
        const [latest] = await tx.select().from(jobs).where(and(eq(jobs.organizationId, mailbox.organizationId),
          eq(jobs.mailboxId, mailbox.id), eq(jobs.workKind, 'discovery'),
          sql`${jobs.discoveryJson}->>'scheduledThrough' is not null`)).orderBy(desc(jobs.createdAt)).limit(1);
        const now = new Date();
        if (latest && now.getTime() - latest.createdAt.getTime() < 300_000) continue;
        const options = optionsFor(mailbox, now);
        // Repeat the bounded lookback, including read mail. Provider indexing
        // delays must not turn the prior scan's end into an exclusion cutoff.
        // Message identity uniqueness makes this overlap safe.
        const [inserted] = await tx.insert(jobs).values({ organizationId: mailbox.organizationId, mailboxId: mailbox.id, provider: 'gmail',
          providerAccount: mailbox.emailAddress.trim().toLowerCase(), workKind: 'discovery', providerMessageId: `discovery:${randomUUID()}`,
          actorUserId: mailbox.createdByUserId, discoveryJson: { ...options, drainWindow: true, scheduledThrough: Math.floor(now.getTime() / 1000) } })
          .onConflictDoNothing().returning({ id: jobs.id });
        if (inserted) scheduled++;
      }
      return scheduled;
    });
  }
  async beginDiscovery(mailbox: InboundEmailMailbox, actorUserId: string, options: NonNullable<InboundImportJob['discoveryJson']>) {
    return this.database.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`inbound-evidence:${mailbox.organizationId}`}))`);
    const [eligible] = await tx.select({ id: mailboxes.id }).from(mailboxes).where(and(eq(mailboxes.id,mailbox.id),
      eq(mailboxes.organizationId,mailbox.organizationId),eq(mailboxes.provider,mailbox.provider),eq(mailboxes.enabled,true),
      sql`lower(${mailboxes.emailAddress}) = ${mailbox.emailAddress.trim().toLowerCase()}`)).limit(1);
    if (!eligible) throw new InboundEvidenceConflictError('Discovery mailbox account is not eligible for this organization.');
    if(options.staffPull){const [pending]=await tx.select().from(jobs).where(and(eq(jobs.organizationId,mailbox.organizationId),eq(jobs.mailboxId,mailbox.id),eq(jobs.workKind,'discovery'),sql`${jobs.discoveryJson}->'staffPull' is not null and ${jobs.discoveryJson}->'staffPull'->'result' is null`)).limit(1);
      if(pending){if(pending.actorUserId!==actorUserId||pending.providerAccount!==mailbox.emailAddress.trim().toLowerCase()||pending.discoveryJson?.limit!==options.limit)throw new InboundEvidenceConflictError('Mailbox already has a different staff pull in progress.');return pending.id;}}
    const [inserted]=await tx.insert(jobs).values({ organizationId: mailbox.organizationId, mailboxId: mailbox.id, provider: mailbox.provider,
      providerAccount: mailbox.emailAddress.trim().toLowerCase(), workKind: 'discovery', providerMessageId: `discovery:${randomUUID()}`,
       actorUserId, discoveryJson: options }).onConflictDoNothing().returning({id:jobs.id});
    if(!inserted&&options.staffPull)throw new InboundEvidenceConflictError('Mailbox already has an unfinished discovery. Review Email import progress.');
    return inserted?.id;
    });
  }
  async discoveryPage(job: InboundImportJob, mailbox: InboundEmailMailbox, identities: Array<{messageId: string; threadId: string | null}>,
    nextPageToken?: string) {
    if (mailbox.id !== job.mailboxId || mailbox.organizationId !== job.organizationId || mailbox.provider !== job.provider
      || mailbox.emailAddress.trim().toLowerCase() !== job.providerAccount) throw new InboundEvidenceConflictError('Discovery provider scope changed.');
    await this.database.transaction(async tx => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`inbound-evidence:${job.organizationId}`}))`);
      const [current] = await tx.select().from(jobs).where(this.owned(job)).for('update').limit(1);
      if (!current?.discoveryJson) throw new InboundEvidenceConflictError('Discovery claim expired or was replaced.');
      // Same transaction commits provider identities and the next cursor. A
      // crash before commit repeats this page using the saved absolute query.
      await new InboundEmailImportRepository(tx as any).discover(mailbox, job.actorUserId!, identities);
      const pull=current.discoveryJson.staffPull;
      if(pull && identities.length){const members=await tx.select({id:jobs.id}).from(jobs).where(and(eq(jobs.organizationId,job.organizationId),eq(jobs.mailboxId,job.mailboxId),eq(jobs.providerAccount,job.providerAccount),eq(jobs.workKind,'message'),inArray(jobs.providerMessageId,identities.map(i=>i.messageId)),sql`${jobs.status} in ('waiting','retrying','importing')`));pull.messageJobs=[...new Set([...pull.messageJobs,...members.map(m=>m.id)])];}
      const processed = current.discoveryJson.processed + identities.length;
      const continueWindow = Boolean(nextPageToken && current.discoveryJson.drainWindow && processed >= current.discoveryJson.limit);
      const complete = !nextPageToken || (!current.discoveryJson.drainWindow && processed >= current.discoveryJson.limit);
      await tx.update(jobs).set({ discoveryJson: {...current.discoveryJson, processed: continueWindow ? 0 : processed, pageToken: nextPageToken},
        ...(continueWindow ? {status:'waiting' as const, attempts:0, claimToken:null,claimExpiresAt:null} : {}),
        ...(complete ? {status:'complete' as const, claimToken:null,claimExpiresAt:null} : {}), updatedAt:new Date() }).where(eq(jobs.id,job.id));
    });
  }
  async discover(mailbox: InboundEmailMailbox, actorUserId: string, identities: Array<{ messageId: string; threadId: string | null; headers?: ImportHeaders }>) {
    if (!identities.length) return;
    await this.database.transaction(async tx => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`inbound-evidence:${mailbox.organizationId}`}))`);
      const [eligible] = await tx.select().from(mailboxes).where(and(eq(mailboxes.id, mailbox.id), eq(mailboxes.organizationId, mailbox.organizationId),
        eq(mailboxes.provider, mailbox.provider), eq(mailboxes.enabled, true))).limit(1);
      if (!eligible) throw new InboundEvidenceConflictError('Inbound mailbox is not eligible for discovery.');
      for (const identity of identities) {
        if (!identity.messageId) throw new Error('Missing provider message identity');
        await tx.insert(jobs).values({ organizationId: mailbox.organizationId, mailboxId: mailbox.id, provider: mailbox.provider,
          providerAccount: mailbox.emailAddress.trim().toLowerCase(),
          providerMessageId: identity.messageId, providerThreadId: identity.threadId, actorUserId,
          discoveryJson: identity.headers ? { query: '', processed: 0, limit: 0, headers: identity.headers } : null,
        }).onConflictDoNothing({
          target: [jobs.organizationId, jobs.mailboxId, jobs.provider, jobs.providerMessageId],
        });
      }
    });
  }
  /** One active import per mailbox. Row locking serializes different seeds in
   * the same thread without holding locks across Gmail or storage calls. */
  async claim(scope: { organizationId?: string; mailboxId?: string; jobId?:string; messageId?: string; actorUserId?: string; workKind?: 'message' | 'discovery'; automatic?: boolean } = {}): Promise<InboundImportJob | null> {
    const permitted = scope.automatic ? importOrganizations() : scope.organizationId ? [scope.organizationId] : [];
    if (!permitted.length || (scope.automatic && !isInboundImportRecoveryEnabled())) return null;
    // Reconcile before mailbox/job locks: evidence writers take the tenant
    // evidence lock first. This also fences stale jobs before any provider call.
    for (const organizationId of permitted) await this.reconcileDismissed(organizationId, scope.actorUserId ? scope.jobId : undefined);
    return this.database.transaction(async tx => {
      const candidates = await tx.select({ mailbox: mailboxes, settings: organizations.settings }).from(mailboxes)
        .innerJoin(organizations, eq(organizations.id, mailboxes.organizationId)).where(and(
          inArray(mailboxes.organizationId, permitted), eq(mailboxes.enabled, true), eq(mailboxes.provider, 'gmail'),
          ...(scope.mailboxId ? [eq(mailboxes.id, scope.mailboxId)] : []),
          sql`exists (select 1 from inbound_email_import_jobs j where j.mailbox_id = ${mailboxes.id} and j.organization_id = ${mailboxes.organizationId}
            and (j.status in ('waiting','retrying') and j.next_attempt_at <= now() or j.status = 'importing' and j.claim_expires_at <= now()))`,
          sql`not exists (select 1 from inbound_email_import_jobs j where j.mailbox_id = ${mailboxes.id} and j.organization_id = ${mailboxes.organizationId}
            and j.status = 'importing' and j.claim_expires_at > now())`,
        )).orderBy(asc(mailboxes.id)).for('update', { of: mailboxes, skipLocked: true }).limit(20);
      for (const candidate of candidates) {
        const settings = resolveInboundEmailIntakeSettingsFromPreferences((candidate.settings as any)?.preferences);
        if (!settings.inboundEmailIntakeEnabled || settings.inboundEmailPullPaused) continue;
        const mailbox = candidate.mailbox;
        await tx.update(jobs).set({ status: 'failed', claimToken: null, claimExpiresAt: null, errorCode: 'IMPORT_ABANDONED_LIMIT',
          message: 'Import worker stopped repeatedly. Source identity is retained; review and retry.', updatedAt: new Date() }).where(and(
          eq(jobs.organizationId, mailbox.organizationId), eq(jobs.mailboxId, mailbox.id), eq(jobs.status, 'importing'),
          sql`${jobs.claimExpiresAt} <= now()`, sql`${jobs.attempts} >= ${INBOUND_IMPORT_MAX_ATTEMPTS}`));
        const [job] = await tx.select().from(jobs).where(and(eq(jobs.organizationId, mailbox.organizationId), eq(jobs.mailboxId, mailbox.id),
          ...(scope.jobId?[eq(jobs.id,scope.jobId)]:[]),
          ...(scope.messageId ? [eq(jobs.providerMessageId, scope.messageId)] : []),
          ...(scope.workKind ? [eq(jobs.workKind, scope.workKind)] : []),
          sql`${jobs.attempts} < ${INBOUND_IMPORT_MAX_ATTEMPTS}`,
          sql`((${jobs.status} in ('waiting','retrying') and ${jobs.nextAttemptAt} <= now()) or (${jobs.status} = 'importing' and ${jobs.claimExpiresAt} <= now()))`,
        )).orderBy(asc(jobs.createdAt), asc(jobs.id)).for('update', { skipLocked: true }).limit(1);
        if (!job) continue;
        const [claimed] = await tx.update(jobs).set({ status: 'importing', attempts: job.attempts + 1,
          ...(scope.actorUserId ? { actorUserId: scope.actorUserId } : {}), claimToken: randomUUID(),
          claimExpiresAt: sql`now() + ${INBOUND_IMPORT_LEASE_MS} * interval '1 millisecond'`, updatedAt: new Date() }).where(eq(jobs.id, job.id)).returning();
        return claimed;
      }
      return null;
    });
  }
  private owned(job: InboundImportJob) { return and(eq(jobs.id, job.id), eq(jobs.organizationId, job.organizationId), eq(jobs.mailboxId, job.mailboxId),
    eq(jobs.status, 'importing'), eq(jobs.claimToken, job.claimToken!), sql`${jobs.claimExpiresAt} > now()`); }
  async heartbeat(job: InboundImportJob) {
    return (await this.database.update(jobs).set({ claimExpiresAt: sql`now() + ${INBOUND_IMPORT_LEASE_MS} * interval '1 millisecond'`, updatedAt: new Date() }).where(this.owned(job)).returning({ id: jobs.id })).length > 0;
  }
  async authorizeRecovery(job: InboundImportJob, recovery: EmailRecovery) {
    return this.database.transaction(async tx => {
      const [updated] = await tx.update(jobs).set({
        status: 'waiting', actorUserId: recovery.actorUserId, attempts: 0, nextAttemptAt: sql`now()`, updatedAt: new Date(),
        discoveryJson: { ...job.discoveryJson!, recovery },
      }).where(and(eq(jobs.id, job.id), eq(jobs.organizationId, job.organizationId), eq(jobs.mailboxId, job.mailboxId),
        eq(jobs.providerAccount, job.providerAccount), eq(jobs.provider, 'gmail'), eq(jobs.workKind, 'message'),
        eq(jobs.providerMessageId, recovery.messageId), eq(jobs.status, 'skipped'), isNull(jobs.inboundRecordId),
        isNull(jobs.errorCode), sql`${jobs.discoveryJson} = ${JSON.stringify(job.discoveryJson)}::jsonb`)).returning();
      if (updated) await this.auditRecovery(tx, updated, 'authorized');
      return updated;
    });
  }

  async auditRecovery(tx: Pick<typeof db, 'insert'>, job: InboundImportJob, result: string, recordId = job.inboundRecordId) {
    const recovery = job.discoveryJson?.recovery;
    if (!recovery) return;
    await tx.insert(auditLogs).values({
      organizationId: job.organizationId, userId: recovery.actorUserId, actionType: 'inbound_email_recovery',
      entityType: 'inbound_email_import_job', entityId: job.id, description: 'Selected Gmail message recovery: ' + result,
      oldValues: job.discoveryJson?.exclusion ?? { reason: 'Original reason not recorded' },
      newValues: { mailboxId: job.mailboxId, messageId: job.providerMessageId, rule: recovery.rule, result, recordId, attempt: job.attempts },
    });
  }

  async fail(job: InboundImportJob, code: string, permanent = false, resetDiscovery = false) {
    return this.database.transaction(async tx => {
      const updated = await tx.update(jobs).set({ status: permanent || job.attempts >= INBOUND_IMPORT_MAX_ATTEMPTS ? 'failed' : 'retrying',
      ...(resetDiscovery && job.discoveryJson ? {discoveryJson:{...job.discoveryJson,pageToken:undefined,processed:0}} : {}),
      claimToken: null, claimExpiresAt: null, errorCode: code,
      message: permanent ? 'Provider access or message is unavailable. Resolve access/source availability, then retry.' : 'Import could not complete. Evidence and provider identity are retained; retry is bounded to three attempts.',
      nextAttemptAt: sql`now() + ${inboundEmailRetryDelayMs(job.attempts)} * interval '1 millisecond'`, updatedAt: new Date() }).where(this.owned(job)).returning();
      if (updated[0]) await this.auditRecovery(tx, updated[0], updated[0].status);
      return updated;
    });
  }
  async reconcileDismissed(organizationId: string, jobId?: string) {
    return this.database.transaction(tx => reconcileDismissedImportJobs(tx, organizationId, undefined, jobId));
  }
  async list(organizationId: string, includeHistory = false): Promise<InboundEmailImportView[]> {
    await this.reconcileDismissed(organizationId);
    return this.listRecorded(organizationId, includeHistory);
  }
  async countOpen(organizationId: string) {
    const groups = await this.database.select({ status: jobs.status, n: sql<number>`count(*)::int` })
      .from(jobs).where(and(eq(jobs.organizationId, organizationId), sql`${jobs.status} not in ('complete','skipped')`))
      .groupBy(jobs.status);
    const counts = countImports([]);
    for (const { status, n } of groups) {
      if (status !== 'complete' && status !== 'skipped') counts[status] = n;
    }
    return counts;
  }

  async listRecorded(organizationId: string, includeHistory = false): Promise<InboundEmailImportView[]> {
    const rows = await this.database.select().from(jobs).where(and(eq(jobs.organizationId, organizationId),
      sql`${jobs.status} not in ('complete','skipped')`)).orderBy(asc(jobs.createdAt)).limit(100);
    if (includeHistory) rows.push(...await this.database.select().from(jobs).where(and(eq(jobs.organizationId, organizationId),
      inArray(jobs.status, ['complete', 'skipped']))).orderBy(desc(jobs.updatedAt), desc(jobs.id)).limit(100));
    if (!rows.length) return [];
    const [views, accounts, pulls] = await Promise.all([
      this.describeJobs(organizationId, rows),
      this.database.select({ id: mailboxes.id, emailAddress: mailboxes.emailAddress, provider: mailboxes.provider })
        .from(mailboxes).where(and(eq(mailboxes.organizationId, organizationId), eq(mailboxes.enabled, true))),
      this.database.select({ id: jobs.id, checkpoint: jobs.discoveryJson }).from(jobs).where(and(
        eq(jobs.organizationId, organizationId), eq(jobs.workKind, 'discovery'),
        sql`${jobs.discoveryJson}->'staffPull' is not null and ${jobs.discoveryJson}->'staffPull'->'result' is null`)),
    ]);
    const pending = new Set(pulls.flatMap(p => [p.id, ...p.checkpoint!.staffPull!.messageJobs]));
    // A pull can save the entire thread before a sibling has its own completed job.
    // Match exact message IDs, never infer linkage from a shared thread ID alone.
    const matches = new Map<string, InboundImportLinkedRequest>();
    const accountFor = (row: InboundImportJob) => accounts.find(account => account.id === row.mailboxId &&
      account.provider === row.provider && account.emailAddress.trim().toLowerCase() === row.providerAccount);
    for (const account of accounts) {
      const batch = rows.filter(row => accountFor(row) === account && row.workKind === 'message' &&
        !row.inboundRecordId && row.status !== 'skipped' && row.status !== 'complete');
      if (!batch.length) continue;
      const retained = await this.findRetainedMessages({ ...account, organizationId }, batch.map(row => row.providerMessageId));
      for (const row of batch) {
        const match = retained.get(row.providerMessageId);
        if (match) matches.set(row.id, match);
      }
    }
    return views.map((view, index) => {
      const row = rows[index];
      const match = view.linkedRequest ?? matches.get(row.id) ?? null;
      return {
        ...view, linkedRequest: match, staffPullPending: pending.has(row.id), mailboxUnavailable: !accountFor(row),
        headers: view.headers ?? (match?.messageIdentified ? importHeaders({
          subject: match.subject, senderName: match.senderName, senderEmail: match.sender,
        }) : undefined),
      };
    });
  }

  async describeJobs(organizationId: string, rows: InboundImportJob[]): Promise<InboundEmailImportView[]> {
    const linked = await this.linkedRecords(organizationId, rows.flatMap(job => job.inboundRecordId ? [job.inboundRecordId] : []));
    const byId = new Map(linked.map(record => [record.id, record]));
    return rows.map(job => ({ linkedRequest: describeLinkedRequest(byId.get(job.inboundRecordId ?? ''), job.providerMessageId), id: job.id, workKind:job.workKind, mailboxId: job.mailboxId, inboundRecordId: job.inboundRecordId, status: job.status,
      discoveredAt: job.createdAt.toISOString(), headers: job.discoveryJson?.headers,
      attempts: job.attempts, nextAttemptAt: job.nextAttemptAt.toISOString(), errorCode: job.errorCode, message: job.message,
      canRetry: ['failed','needs_attention'].includes(job.status) }));
  }
  async findJob(organizationId: string, id: string) {
    const [job] = await this.database.select().from(jobs)
      .where(and(eq(jobs.organizationId, organizationId), eq(jobs.id, id))).limit(1);
    return job ?? null;
  }

  async findMessageJobs(mailbox: InboundEmailMailbox, messageIds: string[]) {
    if (!messageIds.length) return [];
    return this.database.select().from(jobs).where(and(eq(jobs.organizationId, mailbox.organizationId),
      eq(jobs.mailboxId, mailbox.id), eq(jobs.provider, mailbox.provider), eq(jobs.workKind, 'message'),
      eq(jobs.providerAccount, mailbox.emailAddress.trim().toLowerCase()), inArray(jobs.providerMessageId, messageIds)));
  }

  async findRetainedMessages(mailbox: Pick<InboundEmailMailbox, 'id' | 'organizationId' | 'emailAddress'>, messageIds: string[]) {
    if (!messageIds.length) return new Map<string, InboundImportLinkedRequest>();
    const candidates = await this.database.select(linkedColumns()).from(records).where(and(
      eq(records.organizationId, mailbox.organizationId), eq(records.sourceType, 'email'), isNull(records.purchaseOrderEmailId),
      sql`${records.rawPayloadJson}#>>'{mailbox,id}' = ${mailbox.id}`,
      or(inArray(records.sourceMessageId, messageIds), inArray(sql`${records.rawPayloadJson}->>'messageId'`, messageIds),
        sql`exists (select 1 from jsonb_array_elements(case when jsonb_typeof(${records.rawPayloadJson}#>'{thread,messages}') = 'array'
          then ${records.rawPayloadJson}#>'{thread,messages}' else '[]'::jsonb end) as item
          where ${inArray(sql`coalesce(item->>'messageId', item->>'id')`, messageIds)})`),
    )).orderBy(desc(records.updatedAt), asc(records.id));
    const results = new Map<string, InboundImportLinkedRequest>();
    for (const record of candidates) {
      const manifest = inboundEmailMessageManifest(record);
      if (manifest?.providerAccount !== mailbox.emailAddress.trim().toLowerCase()) continue;
      for (const id of messageIds) {
        if (manifest.messageIds.includes(id) && !results.has(id)) {
          const request = describeLinkedRequest(record, id);
          if (request) results.set(id, request);
        }
      }
    }
    return results;
  }

  private async linkedRecords(organizationId: string, ids: string[]) {
    if (!ids.length) return [];
    return this.database.select(linkedColumns()).from(records).where(and(
      eq(records.organizationId, organizationId), inArray(records.id, Array.from(new Set(ids)))));
  }

  async retry(organizationId: string, id: string, actorUserId: string) {
    const retried = await this.database.transaction(tx => this.retryInTransaction(tx, organizationId, id, actorUserId));
    // Commit safe reconciliation even when a stale browser asks to retry a dismissed job.
    if (!retried) throw new InboundEvidenceConflictError('Only actionable failed or attention-required imports can be retried. Dismissed evidence requires deliberate reopening.');
  }
  async retryInTransaction(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], organizationId: string, id: string, actorUserId: string) {
    await reconcileDismissedImportJobs(tx, organizationId, undefined, id);
    const changed = await tx.update(jobs).set({ status: 'waiting', attempts: 0, actorUserId, nextAttemptAt: new Date(), errorCode: null, message: null, updatedAt: new Date() })
      .where(and(eq(jobs.organizationId, organizationId), eq(jobs.id, id), inArray(jobs.status, ['failed','needs_attention']))).returning({ id: jobs.id });
    if (!changed.length) return false;
    const [job] = await tx.select().from(jobs).where(eq(jobs.id,id)).limit(1);
    if (job.inboundRecordId) await tx.insert(inboundOrderEvents).values({organizationId,inboundRecordId:job.inboundRecordId,
      actorType:'user',actorUserId,eventType:'email.import_retry',message:'Staff queued a bounded import retry. Business disposition and staff edits are unchanged.',metadataJson:{importJobId:id}});
    return true;
  }
}

function linkedColumns() {
  return {
    id: records.id,
    sourceType: records.sourceType,
    sourceMessageId: records.sourceMessageId,
    disposition: inboundQueueBucketSql(),
    rawPayloadJson: records.rawPayloadJson,
  };
}

function describeLinkedRequest(
  record: { id: string; sourceMessageId: string | null; disposition: InboundImportLinkedRequest['disposition']; rawPayloadJson: Record<string, unknown> } | undefined,
  messageId: string,
): InboundImportLinkedRequest | null {
  if (!record) return null;
  const raw = record.rawPayloadJson as {
    messageId?: string; subject?: string; sender?: {name?: string; email?: string};
    thread?: { messages?: Array<{messageId?: string; id?: string; subject?: string; senderName?: string; senderEmail?: string}> };
  };
  const messages = raw.thread?.messages;
  const message = Array.isArray(messages) ? messages.find(item => (item?.messageId ?? item?.id) === messageId) : undefined;
  const name = message ? message.senderName : raw.sender?.name;
  const email = message ? message.senderEmail : raw.sender?.email;
  return {
    id: record.id, disposition: record.disposition,
    subject: message ? message.subject ?? null : raw.subject ?? null,
    senderName: email ? name : undefined,
    sender: email || name || null,
    messageIdentified: Boolean(message || (raw.messageId ?? record.sourceMessageId) === messageId),
  };
}
