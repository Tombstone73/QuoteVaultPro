import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiRequest } from '@/lib/queryClient';
import { useAutomaticPolling } from '@/hooks/useAutomaticPolling';
import { Button } from '@/components/ui/button';
import { InboundMailboxLookup, requestInboundRecovery } from './InboundMailboxLookup';
import { InboundStatusDisclosure } from './InboundStatusDisclosure';
import { countImports, type ImportQueue, type ImportHeaders, inboundEmailImportLabels, inboundImportDispositionLabels, type InboundEmailImportView, type InboundImportLinkedRequest } from '@shared/inboundEmailImport';

const key = ['/api/inbound-orders/email-imports'];
type RecoveryResult = { job: InboundEmailImportView | null; request: InboundImportLinkedRequest | null };

export function InboundEmailImportStatus({ onOpenRecord, onOpenRecoveryRecord, pullPaused }: {
  onOpenRecord?: (recordId: string) => void;
  onOpenRecoveryRecord?: (request: InboundImportLinkedRequest) => void;
  pullPaused?: boolean;
}) {
  const { allowed: automaticPollingAllowed } = useAutomaticPolling();
  const client = useQueryClient();
  const [filter, setFilter] = useState('');
  const [lookupHeaders, setLookupHeaders] = useState(new Map<string, ImportHeaders>());
  const [feedback, setFeedback] = useState('');
  const [showHistory, setShowHistory] = useState(false);
  const query = useQuery<{ success: true; data: ImportQueue }>({
    queryKey: showHistory ? [...key, { history: true }] : key,
    placeholderData: previousData => previousData,
    queryFn: async () => (await apiRequest('GET', `${key[0]}${showHistory ? '?history=true' : ''}`)).json(),
    refetchInterval: current => automaticPollingAllowed && current.state.data?.data.jobs.some(job => job.status === 'importing' ||
      (current.state.data?.data.enabled && ['waiting', 'retrying'].includes(job.status))) ? 5_000 : automaticPollingAllowed ? 30_000 : false,
  });
  const retry = useMutation({
    mutationFn: async (jobId: string) => (await apiRequest('POST', `${key[0]}/${encodeURIComponent(jobId)}/retry`, {})).json(),
    onSuccess: async () => {
      setFeedback('Discovery retry queued for the background worker.');
      await client.invalidateQueries({ queryKey: key });
    },
  });
  const refreshRecovery = async (recordId?: string) => {
    await Promise.all([
      client.invalidateQueries({ queryKey: key }),
      client.invalidateQueries({ predicate: query => query.queryKey[0] === '/api/inbound-orders' &&
        (typeof query.queryKey[1] === 'object' || (query.queryKey.length === 2 && query.queryKey[1] === recordId)) }),
    ]);
  };
  const process = useMutation({
    mutationFn: (jobId: string) => requestInboundRecovery<RecoveryResult>(`${key[0]}/${encodeURIComponent(jobId)}/process`, {}),
    onMutate: () => setFeedback(''),
    onSuccess: async result => {
      if (result.request && result.job?.status === 'complete') openRequest(result.request);
      await refreshRecovery(result.request?.id);
      const job = result.job;
      setFeedback(!job ? 'Import status changed. Refresh to check its progress.'
        : job.status === 'waiting' ? 'Still waiting. The mailbox could not start this job. Try again when it is free.'
        : job.status === 'retrying' ? `Retry eligible ${new Date(job.nextAttemptAt).toLocaleString()}. ${job.message ?? ''}`
        : job.message || inboundEmailImportLabels[job.status]);
    },
  });
  const reopen = useMutation({
    mutationFn: (request: InboundImportLinkedRequest) => requestInboundRecovery(
      `/api/inbound-orders/${encodeURIComponent(request.id)}/reopen`, { note: 'Returned to review from email recovery.' },
    ),
    onMutate: () => setFeedback(''),
    onSuccess: async (_, request) => {
      openRequest({ ...request, disposition: 'needs_review' });
      await refreshRecovery(request.id);
      setFeedback('Returned to the review queue. Saved drafts and order links are retained.');
    },
  });
  function openRequest(request: InboundImportLinkedRequest) {
    if (onOpenRecoveryRecord) onOpenRecoveryRecord(request);
    else onOpenRecord?.(request.id);
  }
  function reviewActions(job: InboundEmailImportView | null, request: InboundImportLinkedRequest | null, fallbackId?: string | null, onChanged?: (result: RecoveryResult) => void) {
    const scheduled = job?.status === 'retrying' && Date.parse(job.nextAttemptAt) > Date.now();
    const automatic = !pullPaused && !job?.mailboxUnavailable && (job?.staffPullPending || query.data?.data.enabled);
    const mayProcess = !job?.mailboxUnavailable && job?.workKind === 'message' && (
      job.status === 'waiting' || job.canRetry ||
      (job.status === 'retrying' && !scheduled)
    );
    return <div className="flex flex-wrap items-center gap-2">
      {scheduled && <p className="w-full text-muted-foreground">
        {pullPaused || job.mailboxUnavailable ? 'Retry requires an active mailbox and resumed pulls. Earliest retry'
          : automatic ? 'Automatic retry eligible' : job.workKind === 'message' ? 'Manual retry available' : 'Discovery retry eligible'} after {new Date(job.nextAttemptAt).toLocaleString()}.
      </p>}
      {(request || fallbackId) && (onOpenRecoveryRecord || onOpenRecord) && <Button type="button" size="sm" variant="outline"
        onClick={() => request ? openRequest(request) : onOpenRecord?.(fallbackId!)}>Open inbound request</Button>}
      {request && ['deleted', 'ignored', 'rejected'].includes(request.disposition) &&
        <Button type="button" size="sm" variant="outline" disabled={reopen.isPending} onClick={() => reopen.mutate(request, { onSuccess: () => onChanged?.({ job, request: { ...request, disposition: "needs_review" } }) })}>Return to review queue</Button>}
      {mayProcess && !pullPaused && <span className="text-muted-foreground">Attempts now if the mailbox is free.</span>}
      {mayProcess && <Button type="button" size="sm" variant="outline" disabled={pullPaused || process.isPending}
        onClick={() => job && process.mutate(job.id, { onSuccess: result => onChanged?.(result) })}>{process.isPending && process.variables === job.id ? 'Processing…' : 'Process this message'}</Button>}
      {job?.workKind === 'discovery' && job.canRetry && !job.mailboxUnavailable && query.data?.data.enabled && <Button type="button" size="sm" variant="outline"
        disabled={pullPaused || retry.isPending} onClick={() => retry.mutate(job.id)}>Queue discovery retry</Button>}
    </div>;
  }
  const previous = useRef<InboundEmailImportView[]>([]);
  const jobs = query.data?.data.jobs;
  // A deadline can pass with automatic polling disabled. Re-evaluate locally, without a provider read.
  const [clock, setClock] = useState(Date.now);
  useEffect(() => {
    const now = Date.now();
    const next = Math.min(...(jobs ?? []).filter(job => job.status === 'retrying')
      .map(job => Date.parse(job.nextAttemptAt)).filter(time => time > now));
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(() => setClock(Date.now()), Math.min(next - now + 1, 2_147_483_647));
    return () => window.clearTimeout(timer);
  }, [jobs, clock]);
  useEffect(() => {
    if (!jobs) return;
    const pending = new Set(jobs.map(job => job.id));
    for (const finished of previous.current.filter(job => !pending.has(job.id))) {
      // Refresh persisted evidence visibility only; never replace unsaved staff draft edits.
      if (finished.inboundRecordId) void client.invalidateQueries({ queryKey: ['/api/inbound-orders', finished.inboundRecordId], exact: true });
      void client.invalidateQueries({ predicate:query=>query.queryKey[0]==='/api/inbound-orders' && (query.queryKey.length===1 || typeof query.queryKey[1]==='object') });
    }
    previous.current = jobs;
  }, [client, jobs]);
  if (query.isError) return <p role="status" className="mt-2 text-sm text-muted-foreground">Email import recovery status is unavailable. Refresh to check retained work.</p>;
  if (!jobs) return null;
  const { needs_attention: attentionCount, failed: failedCount, waiting, importing, retrying: retryingCount } =
    query.data?.data.counts ?? countImports(jobs);
  const total = attentionCount + failedCount + waiting + importing + retryingCount;
  const headersFor = (job: InboundEmailImportView) => job.headers ?? lookupHeaders.get(job.id)
    ?? (job.linkedRequest?.messageIdentified ? job.linkedRequest : undefined);
  const needle = filter.trim().toLowerCase();
  const visible = needle ? jobs.filter(job => {
    const headers = headersFor(job);
    return [headers?.subject, headers?.sender, job.linkedRequest?.subject, job.linkedRequest?.sender]
      .some(value => value?.toLowerCase().includes(needle));
  }) : jobs;
  const summary = [
    pullPaused ? 'Manual pulls and recovery paused' : query.data?.data.enabled ? 'Recovery active' : 'Background recovery · Paused',
    attentionCount ? `${attentionCount} need attention` : null,
    failedCount ? `${failedCount} failed` : null,
    waiting ? `${waiting} waiting` : null,
    importing ? `${importing} importing` : null,
    retryingCount ? `${retryingCount} waiting to retry` : null,
    !total ? 'No actionable import issues' : null,
  ].filter(Boolean).join(' · ');
  return <InboundStatusDisclosure preferenceKey="titanos.inboundOrders.emailImportExpanded" title="Email import progress" summary={summary}>
    <Button type="button" size="sm" variant="outline" aria-pressed={showHistory} onClick={() => setShowHistory(value => !value)}>
      {showHistory ? 'Hide import history' : 'Show import history'}
    </Button>
    {!query.data?.data.enabled && !pullPaused && <p className="text-muted-foreground">Background import recovery is paused. Pull Latest Emails still processes its own batch. Use Process this message to try one eligible message now.</p>}
    {pullPaused && <p className="text-muted-foreground">This organization has paused manual email pulls. Ask an admin to resume them under <a className="underline" href="/settings/email">Settings → Email → Inbound Email Intake</a>.</p>}
    <InboundMailboxLookup pullPaused={pullPaused}
      onResults={rows => setLookupHeaders(previous => {
        const next = new Map(previous);
        for (const row of rows) {
          if (row.job && jobs.some(job => job.id === row.job?.id)) next.set(row.job.id, { sender: row.sender, subject: row.subject });
        }
        return next;
      })}
      reviewActions={(job, request, onChanged) => reviewActions(jobs.find(row => row.id === job?.id) ?? job, request, undefined, onChanged)}
      onImported={async result => {
        if (result.request) openRequest(result.request);
        await refreshRecovery(result.request?.id);
      }} />
    {feedback && <p role="status">{feedback}</p>}
    {(process.error || reopen.error) && <p role="alert" className="text-destructive">{(process.error || reopen.error)?.message}</p>}
    <p className="text-muted-foreground">AI can prepare an incomplete review draft from available evidence. Unresolved attachments still block approval.</p>
    {total > 100 && <p>Showing the oldest 100 of {total} open jobs.</p>}
    <input type="search" className="mt-2 w-full rounded-md border bg-background px-2 py-1" aria-label="Filter displayed imports by sender or subject"
      placeholder="Filter displayed imports by sender or subject" value={filter} onChange={event => setFilter(event.target.value)} />
    {needle && !visible.length && <p>No displayed imports match. Messages with pending details may not appear in this search.</p>}
    {visible.map(job => {
      const headers = headersFor(job);
      return <div key={job.id} className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t pt-2" role="status" data-testid="email-import-row">
          <div className="min-w-0 break-words">
            {job.workKind === 'message' && <p className="font-medium">{headers
              ? <>{headers.subject || '(No subject)'} <span className="font-normal text-muted-foreground">{headers.sender || 'Sender unavailable'}</span></>
              : 'Sender and subject pending'}</p>}
            {job.discoveredAt && <p className="text-muted-foreground">Discovered {new Date(job.discoveredAt).toLocaleString()}</p>}
            {job.linkedRequest && <p className="text-muted-foreground">
              {inboundImportDispositionLabels[job.linkedRequest.disposition]}
              {!job.linkedRequest.messageIdentified && <> · Linked thread details. This message is outside the saved thread evidence. {job.linkedRequest.subject} {job.linkedRequest.sender}</>}
              {job.linkedRequest.messageIdentified && !job.inboundRecordId && ' · Already in the request’s email thread. The separate import job is still open.'}
            </p>}
            <p>{job.status === 'skipped' && job.errorCode === 'IMPORT_DISMISSED' ? 'Dismissed by staff · Not an order' : inboundEmailImportLabels[job.status]}
              {job.workKind === 'discovery' ? ' · Mailbox discovery' : job.inboundRecordId || job.linkedRequest ? ' · Linked inbound request' : ' · Discovered message'}</p>
            {job.status === 'skipped' && job.errorCode === 'IMPORT_DISMISSED' && <p className="text-muted-foreground">Prior failures and superseded attempts remain in the inbound request history. Reopen and review the request before retrying.</p>}
            {job.workKind === 'discovery' && !job.mailboxUnavailable && !job.staffPullPending && !query.data?.data.enabled && ['waiting', 'retrying', 'failed'].includes(job.status) && !pullPaused &&
              <p className="text-muted-foreground">Use Pull Latest Emails to continue mailbox discovery.</p>}
            {job.message && <p className="text-muted-foreground">{job.message}</p>}
            {job.mailboxUnavailable && <p>Mailbox disabled or account changed. Check Settings → Email.</p>}
            {!job.mailboxUnavailable && (job.status === 'waiting' || job.status === 'retrying') && <p className="text-muted-foreground">
              {pullPaused ? 'Manual pulls and recovery are paused.' : job.staffPullPending ? 'Part of an unfinished staff pull.'
                : !query.data?.data.enabled ? 'Outside an active staff pull. Background recovery is paused.'
                : job.status === 'waiting' ? 'Waiting for a background worker.' : null}
            </p>}
          </div>
          {reviewActions(job, job.linkedRequest ?? null, job.inboundRecordId)}
      </div>;
    })}
    {retry.isError && <p className="text-destructive">Retry could not be queued. Refresh and review the import state.</p>}
  </InboundStatusDisclosure>;
}
