import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db } from '../db';
import { StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from '../operations';
import { qbAdmin } from '../operations/quickbooks';
import { fingerprint } from '../operations/readEvidence';
import { getActiveConnection, importClosedQuickBooksHistory, isVoidedQuickBooksInvoice, quickBooksHistoryNumberKey, readQuickBooksHistorySource } from '../quickbooksService';
import { withOperationalEventScope } from './operationalDependencyEvents';
import { readHistoryInvoiceLinks } from './quickBooksHistoryIdentity';

const pageSize = 500;
const batchSize = 50;
const leaseMs = 180_000;
const pacingMs = 1000;
const exceptionPageSize = 50;

type DatabaseDate = Date | string;
type Phase = 'count' | 'scan' | 'verify' | 'import' | 'complete';
type Pause = 'staff' | 'connection' | 'company' | 'authority' | 'source_changed' | 'retry';
type Outcome = 'imported' | 'already_linked' | 'open_ar' | 'excluded' | 'exception';
type Run = {
  id: string; organization_id: string; company_id: string; environment: string; authorized_by: string;
  cutoff: DatabaseDate; approved_at: DatabaseDate; phase: Phase; paused_reason: Pause | null; source_count: number | null;
  scanned: number; processed: number; imported: number; already_linked: number; open_ar: number;
  excluded: number; exceptions: number; imported_face_cents: string;
  attempts: number; next_attempt_at: DatabaseDate; lease_token: string | null; lease_until: DatabaseDate | null;
  completed_at: DatabaseDate | null;
};
type Item = { source_id: string; document_number: string; source_digest: string; duplicate_number: boolean };
type Result = { id: string; outcome: Outcome; reason?: string; faceCents?: number };
type Source = Pick<Run, 'organization_id' | 'company_id' | 'environment'>;
type Reader = typeof readQuickBooksHistorySource;

const environment = () => process.env.QUICKBOOKS_ENVIRONMENT === 'production' ? 'production' : 'sandbox';
const owner = (run: Run): StaffOperationActor => ({
  organizationId: run.organization_id, userId: run.authorized_by, organizationRole: 'admin', permissions: [],
});

class HistoryPause extends Error {
  constructor(readonly reason: Pause) { super(reason); }
}

async function assertCompany(source: Source, tx?: StaffOperationTransaction) {
  if (source.environment !== environment()) throw new HistoryPause('company');
  const connection = await getActiveConnection(source.organization_id, tx);
  if (!connection) throw new HistoryPause('connection');
  if (connection.companyId !== source.company_id) throw new HistoryPause('company');
}

async function authorize(actor: StaffOperationActor, tx?: StaffOperationTransaction) {
  if (!await qbAdmin.available(actor, tx)) throw new StaffOperationError(403, 'QuickBooks administration permission required.');
}

export async function startHistoryImport(actor: StaffOperationActor, requestId: string, companyId: string, wake = schedule) {
  const run = await db.transaction(async tx => {
    await authorize(actor, tx);
    const source = { organization_id: actor.organizationId, company_id: companyId, environment: environment() };
    try { await assertCompany(source, tx); }
    catch { throw new StaffOperationError(409, 'Connect the reviewed QuickBooks company before starting an import.'); }
    const { rows: [created] } = await tx.execute<Run>(sql`
      INSERT INTO quickbooks_history_runs (organization_id, company_id, environment, request_id, authorized_by, cutoff)
      VALUES (${actor.organizationId}, ${companyId}, ${source.environment}, ${requestId}, ${actor.userId}, date_trunc('second', clock_timestamp()))
      ON CONFLICT DO NOTHING RETURNING *
    `);
    if (created) return created;
    const { rows: [existing] } = await tx.execute<Run>(sql`
      SELECT * FROM quickbooks_history_runs
      WHERE organization_id=${actor.organizationId} AND (request_id=${requestId} OR phase <> 'complete')
      ORDER BY (request_id=${requestId}) DESC LIMIT 1
    `);
    if (!existing || existing.company_id !== companyId || existing.environment !== source.environment) {
      throw new StaffOperationError(409, 'This tenant has an unfinished run for a different QuickBooks connection.');
    }
    return existing;
  });
  wake(run);
  return publicRun(run);
}

export async function changeHistoryImport(actor: StaffOperationActor, id: string, pause: boolean, wake = schedule) {
  const run = await db.transaction(async tx => {
    await authorize(actor, tx);
    const { rows: [current] } = await tx.execute<Run>(sql`
      SELECT * FROM quickbooks_history_runs WHERE id=${id} AND organization_id=${actor.organizationId} FOR UPDATE
    `);
    if (!current) throw new StaffOperationError(404, 'History import not found.');
    if (current.phase === 'complete') return current;
    if (!pause) {
      try { await assertCompany(current, tx); }
      catch { throw new StaffOperationError(409, 'Reconnect the original QuickBooks company to resume this import.'); }
      if (!current.paused_reason) return current;
      if (current.paused_reason === 'source_changed') {
        // A census failure occurs before any import. Keep the authorization cutoff.
        await tx.execute(sql`DELETE FROM quickbooks_history_items WHERE run_id=${id}`);
        await tx.execute(sql`UPDATE quickbooks_history_runs SET phase='count', scanned=0, source_count=NULL WHERE id=${id}`);
      }
    }
    const pauseReason = pause ? current.paused_reason ?? 'staff' : null;
    const { rows: [updated] } = await tx.execute<Run>(sql`
      UPDATE quickbooks_history_runs SET paused_reason=${pauseReason},
        authorized_by=CASE WHEN ${pause} THEN authorized_by ELSE ${actor.userId} END,
        lease_token=NULL, lease_until=NULL, attempts=0, next_attempt_at=now()
      WHERE id=${id} RETURNING *
    `);
    return updated;
  });
  wake(run);
  return publicRun(run);
}

function publicRun(run: Run) {
  return {
    id: run.id, companyId: run.company_id, cutoff: new Date(run.cutoff), approvedAt: new Date(run.approved_at),
    phase: run.phase, pausedReason: run.paused_reason, sourceCount: run.source_count,
    scanned: run.scanned, processed: run.processed, imported: run.imported, alreadyLinked: run.already_linked,
    openAr: run.open_ar, excluded: run.excluded, exceptions: run.exceptions, importedFaceCents: Number(run.imported_face_cents),
    attempts: run.attempts, nextAttemptAt: new Date(run.next_attempt_at), completedAt: run.completed_at ? new Date(run.completed_at) : null,
  };
}

export async function getHistoryImport(actor: StaffOperationActor, id?: string, after?: string) {
  await authorize(actor);
  const { rows: [run] } = await db.execute<Run>(sql`
    SELECT * FROM quickbooks_history_runs WHERE organization_id=${actor.organizationId} ${id ? sql`AND id=${id}` : sql``}
    ORDER BY (phase <> 'complete') DESC, approved_at DESC LIMIT 1
  `);
  if (!run) return null;
  const { rows } = run.exceptions ? await db.execute<{ source_id: string; document_number: string; reason: string }>(sql`
    SELECT source_id, document_number, reason FROM quickbooks_history_items
    WHERE run_id=${run.id} AND outcome='exception' AND source_id > ${after ?? ''}
    ORDER BY source_id LIMIT ${exceptionPageSize + 1}
  `) : { rows: [] };
  const page = rows.slice(0, exceptionPageSize);
  const links = await readHistoryInvoiceLinks(actor.organizationId, run.company_id, page.map(row => row.source_id));
  return { run: publicRun(run), exceptions: page.map(row => {
    const link = links.get(row.source_id);
    return { ...row, resolvedInvoiceId: link?.invoice?.id ?? null };
  }), nextAfter: rows.length > exceptionPageSize ? rows[exceptionPageSize - 1].source_id : null };
}

function sourceIdentity(row: Record<string, unknown>) {
  if (typeof row.Id !== 'string' || !/^\d{1,64}$/.test(row.Id)) throw new Error('Invalid QuickBooks history source ID');
  return row.Id;
}
const sourceDigest = (row: Record<string, unknown>) => fingerprint(row, 4_000_000);

async function applyBatch(run: Run, items: Item[], rows: Record<string, unknown>[], tx: StaffOperationTransaction): Promise<Result[]> {
  const sources = new Map(rows.map(row => [sourceIdentity(row), row]));
  if (sources.size !== rows.length || Array.from(sources.keys()).some(id => !items.some(item => item.source_id === id))) {
    throw new Error('Invalid QuickBooks history batch');
  }
  const eligible = [];
  const results: Result[] = [];
  for (const item of items) {
    const id = item.source_id;
    const source = sources.get(id);
    if (!source) results.push({ id, outcome: 'exception', reason: 'The invoice disappeared from QuickBooks after the scan.' });
    else if (sourceDigest(source) !== item.source_digest) {
      results.push({ id, outcome: 'exception', reason: 'The source invoice changed after the scan. Review it in QuickBooks before importing.' });
    } else if (isVoidedQuickBooksInvoice(source)) {
      results.push({ id, outcome: 'excluded', reason: 'Voided invoice.' });
    } else if (source.Balance != null && Number(source.Balance) > 0) {
      results.push({ id, outcome: 'open_ar', reason: 'Use the Open A/R workflow for this invoice.' });
    } else eligible.push(source);
  }
  if (eligible.length) {
    const review = await importClosedQuickBooksHistory(run.organization_id, run.authorized_by,
      { companyId: run.company_id, invoices: eligible }, tx,
      new Set(items.filter(item => item.duplicate_number).map(item => item.source_id)));
    for (const row of review) {
      const id = row.id;
      if (row.action === 'historical') results.push({ id, outcome: 'imported', faceCents: Math.round((row.total ?? 0) * 100) });
      else if (row.local && row.skipReason === 'already_linked') results.push({ id, outcome: 'already_linked' });
      else results.push({ id, outcome: 'exception', reason: row.warnings[0] ?? 'The invoice needs individual review.' });
    }
  }
  if (results.length !== items.length) throw new Error('History batch outcomes do not reconcile');
  return results;
}

async function claim(id: string, now: Date) {
  const { rows: [run] } = await db.execute<Run>(sql`
    UPDATE quickbooks_history_runs SET lease_token=${randomUUID()}, lease_until=${new Date(now.getTime() + leaseMs)}
    WHERE id=${id} AND phase <> 'complete' AND paused_reason IS NULL
      AND next_attempt_at <= ${now} AND (lease_until IS NULL OR lease_until <= ${now})
    RETURNING *
  `);
  return run;
}

function failure(error: unknown, run: Run, now: Date) {
  const details = error as { statusCode?: number; errorCategory?: string; retryAfter?: string };
  const attempts = run.attempts + 1;
  if (error instanceof HistoryPause) return { pause: error.reason, attempts, due: now };
  if (details?.errorCategory === 'invalid_grant' || details?.errorCategory === 'missing_credentials' || details?.statusCode === 401) {
    return { pause: 'connection', attempts, due: now };
  }
  const throttle = details?.statusCode === 429;
  const retryAfter = details?.retryAfter;
  const requestedMs = retryAfter && /^\d+$/.test(retryAfter)
    ? Number(retryAfter) * 1000 : Date.parse(retryAfter ?? '') - now.getTime();
  const delay = Math.max(throttle ? 60_000 : 0, Number.isFinite(requestedMs) ? requestedMs : 0,
    Math.min(30 * 60_000, 5000 * 2 ** run.attempts));
  return { pause: attempts >= 8 ? 'retry' : null, attempts, due: new Date(now.getTime() + delay) };
}

// Network reads happen before the fenced transaction. Invoices and their checkpoint commit together.
export async function stepHistoryImport(id: string, read: Reader = readQuickBooksHistorySource, clock = () => new Date()) {
  const run = await claim(id, clock());
  if (!run) return;
  try {
    await assertCompany(run);
    if (!await qbAdmin.available(owner(run))) throw new HistoryPause('authority');
    const { rows: items } = run.phase === 'import' ? await db.execute<Item>(sql`
      SELECT item.source_id, item.document_number, item.source_digest, EXISTS(
        SELECT 1 FROM quickbooks_history_items other WHERE other.run_id=item.run_id
          AND other.number_key=item.number_key AND other.source_id<>item.source_id
      ) AS duplicate_number
      FROM quickbooks_history_items item WHERE item.run_id=${id} AND item.outcome='pending'
      ORDER BY item.source_id LIMIT ${batchSize}
    `) : { rows: [] };
    const source = run.phase === 'import'
      ? items.length ? await read(run.organization_id, run.company_id, { ids: items.map(item => item.source_id) }) : null
      : await read(run.organization_id, run.company_id, {
        cutoff: new Date(run.cutoff), start: run.phase === 'scan' ? run.scanned + 1 : undefined, count: pageSize,
      });

    await withOperationalEventScope(() => db.transaction(async tx => {
      const { rows: [live] } = await tx.execute<Run>(sql`
        SELECT * FROM quickbooks_history_runs WHERE id=${id} AND lease_token=${run.lease_token} FOR UPDATE
      `);
      if (!live || live.paused_reason) return;
      if (!await qbAdmin.available(owner(live), tx)) throw new HistoryPause('authority');
      await assertCompany(live, tx);

      let phase = live.phase;
      let scanned = live.scanned;
      let count = live.source_count;
      const chunk: Record<Outcome, number> = { imported: 0, already_linked: 0, open_ar: 0, excluded: 0, exception: 0 };
      let faceCents = 0;
      if (phase === 'count') {
        count = source!.count;
        phase = count === 0 ? 'verify' : 'scan';
      } else if (phase === 'scan') {
        const rows = source!.invoices;
        if (rows.length !== Math.min(pageSize, count! - scanned)) throw new HistoryPause('source_changed');
        const entries = rows.map(row => ({ source_id: sourceIdentity(row), document_number: String(row.DocNumber ?? '').slice(0, 200),
          number_key: quickBooksHistoryNumberKey(row.DocNumber), source_digest: sourceDigest(row) }));
        const inserted = await tx.execute(sql`
          INSERT INTO quickbooks_history_items (run_id, source_id, document_number, number_key, source_digest, outcome)
          SELECT ${id}, d.source_id, d.document_number, d.number_key, d.source_digest, 'pending'
          FROM jsonb_to_recordset(${JSON.stringify(entries)}::jsonb)
            AS d(source_id text, document_number text, number_key text, source_digest text)
          ON CONFLICT DO NOTHING
        `);
        if (inserted.rowCount !== rows.length) throw new HistoryPause('source_changed');
        scanned += rows.length;
        if (scanned === count) phase = 'verify';
      } else if (phase === 'verify') {
        if (source!.count !== count || scanned !== count) throw new HistoryPause('source_changed');
        phase = count ? 'import' : 'complete';
      } else if (phase === 'import') {
        if (items.length) {
          const outcomes = await applyBatch(live, items, source!.invoices, tx);
          const updated = await tx.execute(sql`
            UPDATE quickbooks_history_items item SET outcome=d.outcome, reason=d.reason
            FROM jsonb_to_recordset(${JSON.stringify(outcomes)}::jsonb) AS d(id text, outcome text, reason text)
            WHERE item.run_id=${id} AND item.source_id=d.id AND item.outcome='pending'
          `);
          if (updated.rowCount !== items.length) throw new Error('History checkpoint lost');
          for (const result of outcomes) {
            chunk[result.outcome]++;
            faceCents += result.faceCents ?? 0;
          }
        }
        if (live.processed + items.length === count) phase = 'complete';
        else if (!items.length) throw new Error('History checkpoint does not reconcile');
      }
      await tx.execute(sql`
        UPDATE quickbooks_history_runs SET phase=${phase}, scanned=${scanned}, source_count=${count},
          processed=processed+${items.length}, imported=imported+${chunk.imported},
          already_linked=already_linked+${chunk.already_linked}, open_ar=open_ar+${chunk.open_ar},
          excluded=excluded+${chunk.excluded}, exceptions=exceptions+${chunk.exception},
          imported_face_cents=imported_face_cents+${faceCents}, attempts=0, lease_token=NULL, lease_until=NULL,
          next_attempt_at=${new Date(clock().getTime() + pacingMs)},
          completed_at=CASE WHEN ${phase}='complete' THEN now() ELSE NULL END
        WHERE id=${id}
      `);
    }, { isolationLevel: 'serializable' }), { origin: 'integration' });
  } catch (error) {
    const result = failure(error, run, clock());
    await db.execute(sql`
      UPDATE quickbooks_history_runs SET paused_reason=${result.pause}, attempts=${result.attempts},
        next_attempt_at=${result.due}, lease_token=NULL, lease_until=NULL
      WHERE id=${id} AND lease_token=${run.lease_token}
    `);
    if (result.pause === 'retry') console.warn('[QB History Import] Run paused after repeated failures', { runId: id });
  }
}

type Wake = Pick<Run, 'id' | 'phase' | 'paused_reason' | 'lease_until' | 'next_attempt_at'>;
const timers = new Map<string, { due: number; timer: ReturnType<typeof setTimeout> }>();
function schedule(run: Wake) {
  if (run.phase === 'complete' || run.paused_reason) {
    clearTimeout(timers.get(run.id)?.timer);
    timers.delete(run.id);
    return;
  }
  const due = Math.max(new Date(run.next_attempt_at).getTime(), run.lease_until ? new Date(run.lease_until).getTime() : 0);
  if ((timers.get(run.id)?.due ?? Infinity) <= due) return;
  clearTimeout(timers.get(run.id)?.timer);
  const timer = setTimeout(async () => {
    timers.delete(run.id);
    try {
      await stepHistoryImport(run.id);
      const { rows: [latest] } = await db.execute<Wake>(sql`
        SELECT id, phase, paused_reason, lease_until, next_attempt_at FROM quickbooks_history_runs WHERE id=${run.id}
      `);
      if (latest) schedule(latest);
    } catch {
      // Keep the checkpoint and retry a known run if PostgreSQL is temporarily unavailable.
      schedule({ ...run, lease_until: null, next_attempt_at: new Date(Date.now() + 30_000) });
    }
  }, Math.max(0, Math.min(due - Date.now(), 2 ** 31 - 1)));
  timer.unref?.();
  timers.set(run.id, { due, timer });
}

export async function recoverHistoryImports() {
  const { rows } = await db.execute<Wake>(sql`
    SELECT id, phase, paused_reason, lease_until, next_attempt_at
    FROM quickbooks_history_runs WHERE phase <> 'complete' AND paused_reason IS NULL
  `);
  for (const run of rows) schedule(run);
}

export async function resumeHistoryAfterReconnect(organizationId: string, companyId: string, wake = schedule) {
  const { rows } = await db.execute<Wake>(sql`
    UPDATE quickbooks_history_runs SET paused_reason=NULL, attempts=0, next_attempt_at=now()
    WHERE organization_id=${organizationId} AND company_id=${companyId} AND environment=${environment()}
      AND phase <> 'complete' AND paused_reason IN ('connection', 'company')
    RETURNING id, phase, paused_reason, lease_until, next_attempt_at
  `);
  for (const run of rows) wake(run);
}
