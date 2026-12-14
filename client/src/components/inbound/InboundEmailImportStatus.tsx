import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiRequest } from '@/lib/queryClient';
import { useAutomaticPolling } from '@/hooks/useAutomaticPolling';
import { Button } from '@/components/ui/button';
import { InboundMailboxLookup, requestInboundRecovery } from './InboundMailboxLookup';
import { InboundStatusDisclosure } from './InboundStatusDisclosure';
import { inboundEmailImportLabels, inboundImportDispositionLabels, type InboundEmailImportView, type InboundImportLinkedRequest } from '@shared/inboundEmailImport';

const key = ['/api/inbound-orders/email-imports'];
type RecoveryResult = { job: InboundEmailImportView | null; request: InboundImportLinkedRequest | null };

export function InboundEmailImportStatus({ onOpenRecord, onOpenRecoveryRecord, pullPaused }: {
  onOpenRecord?: (recordId: string) => void;
  onOpenRecoveryRecord?: (request: InboundImportLinkedRequest) => void;
  pullPaused?: boolean;
}) {
  const { allowed: automaticPollingAllowed } = useAutomaticPolling();
  const client = useQueryClient();
  const [feedback, setFeedback] = useState('');
  const [showHistory, setShowHistory] = useState(false);
  const query = useQuery<{ success: true; data: { enabled: boolean; jobs: InboundEmailImportView[] } }>({
    queryKey: showHistory ? [...key, { history: true }] : key,
    placeholderData: previousData => previousData,
    queryFn: async () => (await apiRequest('GET', `${key[0]}${showHistory ? '?history=true' : ''}`)).json(),
    refetchInterval: current => automaticPollingAllowed && current.state.data?.data.jobs.some(job => job.status === 'importing' ||
      (current.state.data?.data.enabled && ['waiting', 'retrying'].includes(job.status))) ? 5_000 : automaticPollingAllowed ? 30_000 : false,
  });
  const retry = useMutation({
    mutationFn: async (jobId: string) => (await apiRequest('POST', `${key[0]}/${encodeURIComponent(jobId)}/retry`, {})).json(),
    onSuccess: async () => { await client.invalidateQueries({ queryKey: key }); },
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
      if (result.request) openRequest(result.request);
      await refreshRecovery(result.request?.id);
      setFeedback(result.job ? result.job.message || inboundEmailImportLabels[result.job.status] : 'Import status changed. Refresh to check its progress.');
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
    const mayProcess = job?.workKind === 'message' && (
      job.status === 'waiting' || job.canRetry ||
      (job.status === 'retrying' && Date.parse(job.nextAttemptAt) <= Date.now())
    );
    return <div className="flex flex-wrap gap-2">
      {(request || fallbackId) && (onOpenRecoveryRecord || onOpenRecord) && <Button type="button" size="sm" variant="outline"
        onClick={() => request ? openRequest(request) : onOpenRecord?.(fallbackId!)}>Open inbound request</Button>}
      {request && ['deleted', 'ignored', 'rejected'].includes(request.disposition) &&
        <Button type="button" size="sm" variant="outline" disabled={reopen.isPending} onClick={() => reopen.mutate(request, { onSuccess: () => onChanged?.({ job, request: { ...request, disposition: "needs_review" } }) })}>Return to review queue</Button>}
      {mayProcess && <Button type="button" size="sm" variant="outline" disabled={pullPaused || process.isPending}
        onClick={() => job && process.mutate(job.id, { onSuccess: result => onChanged?.(result) })}>Process this message</Button>}
      {job?.workKind === 'discovery' && job.canRetry && query.data?.data.enabled && <Button type="button" size="sm" variant="outline"
        disabled={pullPaused || retry.isPending} onClick={() => retry.mutate(job.id)}>Retry import</Button>}
    </div>;
  }
  const previous = useRef<InboundEmailImportView[]>([]);
  const jobs = query.data?.data.jobs;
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
  const attentionCount = jobs.filter(job => job.status === 'needs_attention').length;
  const failedCount = jobs.filter(job => job.status === 'failed').length;
  const activeCount = jobs.filter(job => job.status === 'waiting' || job.status === 'importing').length;
  const retryingCount = jobs.filter(job => job.status === 'retrying').length;
  const recoveryActive = query.data?.data.enabled && !pullPaused;
  const summary = [
    recoveryActive ? 'Recovery active' : 'Paused',
    attentionCount ? `${attentionCount} need attention` : null,
    failedCount ? `${failedCount} failed` : null,
    activeCount ? `${activeCount} active` : null,
    retryingCount ? `${retryingCount} retry scheduled` : null,
    !attentionCount && !failedCount && !activeCount && !retryingCount ? 'No actionable import issues' : null,
  ].filter(Boolean).join(' · ');
  return <InboundStatusDisclosure preferenceKey="titanos.inboundOrders.emailImportExpanded" title="Email import progress" summary={summary}>
    <Button type="button" size="sm" variant="outline" aria-pressed={showHistory} onClick={() => setShowHistory(value => !value)}>
      {showHistory ? 'Hide import history' : 'Show import history'}
    </Button>
    {!query.data?.data.enabled && !pullPaused && <p className="text-muted-foreground">Background import recovery is paused. Use Process this message to handle an eligible import now.</p>}
    {pullPaused && <p className="text-muted-foreground">This organization has paused manual email pulls. Ask an admin to resume them under <a className="underline" href="/settings/email">Settings → Email → Inbound Email Intake</a>.</p>}
    <InboundMailboxLookup pullPaused={pullPaused} reviewActions={(job, request, onChanged) => reviewActions(job, request, undefined, onChanged)}
      onImported={async result => {
        if (result.request) openRequest(result.request);
        await refreshRecovery(result.request?.id);
      }} />
    {feedback && <p role="status">{feedback}</p>}
    {(process.error || reopen.error) && <p role="alert" className="text-destructive">{(process.error || reopen.error)?.message}</p>}
    <p className="text-muted-foreground">AI can prepare an incomplete review draft from available evidence. Unresolved attachments still block approval.</p>
    {jobs.map(job => <div key={job.id} className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t pt-2" role="status">
      <div>
        {job.linkedRequest && <p className="font-medium">{job.linkedRequest.subject || 'Subject unavailable'}
          {job.linkedRequest.sender && <span className="ml-2 font-normal text-muted-foreground">{job.linkedRequest.sender}</span>}
        </p>}
        {job.linkedRequest && <p className="text-muted-foreground">
          {inboundImportDispositionLabels[job.linkedRequest.disposition]}
          {!job.linkedRequest.messageIdentified && ' · Linked thread details. This message is outside the saved thread evidence.'}
        </p>}
        <p>{job.status === 'skipped' && job.errorCode === 'IMPORT_DISMISSED' ? 'Dismissed by staff · Not an order' : inboundEmailImportLabels[job.status]}{job.workKind==='discovery' ? ' · Mailbox discovery' : job.inboundRecordId ? ' · Linked inbound request' : ' · Discovered message'}</p>
        {job.status === 'skipped' && job.errorCode === 'IMPORT_DISMISSED' && <p className="text-muted-foreground">Prior failures and superseded attempts remain in the inbound request history. Reopen and review the request before retrying.</p>}
        {job.workKind === 'discovery' && !query.data?.data.enabled && ['waiting', 'retrying', 'failed'].includes(job.status) && !pullPaused &&
          <p className="text-muted-foreground">Use Pull Latest Emails to continue mailbox discovery.</p>}
        {job.message && <p className="text-muted-foreground">{job.message}</p>}
        {job.status === 'retrying' && <p className="text-muted-foreground">Retry after {new Date(job.nextAttemptAt).toLocaleString()}.</p>}
      </div>
      {reviewActions(job, job.linkedRequest ?? null, job.inboundRecordId)}
    </div>)}
    {retry.isError && <p className="text-destructive">Retry could not be queued. Refresh and review the import state.</p>}
  </InboundStatusDisclosure>;
}
