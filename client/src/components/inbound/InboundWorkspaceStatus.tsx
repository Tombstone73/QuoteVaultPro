import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { apiRequest } from '@/lib/queryClient';
import { useAutomaticPolling } from '@/hooks/useAutomaticPolling';
import { InboundEmailImportStatus } from './InboundEmailImportStatus';
import { InboundGmailAcknowledgementStatus } from './InboundGmailAcknowledgementStatus';
import { InboundEmailProcessingStatus } from './InboundEmailProcessingStatus';
import type { InboundEmailImportView, InboundImportLinkedRequest } from '@shared/inboundEmailImport';
import type { GmailAcknowledgementView } from '@shared/inboundGmailAcknowledgement';
import type { InboundEmailProcessingView } from '@shared/inboundEmailProcessing';

export function InboundWorkspaceStatus({ recordId, onOpenRecord, onOpenRecoveryRecord, pullPaused, importEnabled = true }: {
  recordId: string | null;
  onOpenRecord: (recordId: string) => void;
  onOpenRecoveryRecord?: (request: InboundImportLinkedRequest) => void;
  pullPaused?: boolean;
  importEnabled?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const { allowed } = useAutomaticPolling();
  const imports = useQuery<{ data: { jobs: InboundEmailImportView[] } }>({
    queryKey: ['/api/inbound-orders/email-imports'],
    queryFn: async () => (await apiRequest('GET', '/api/inbound-orders/email-imports')).json(),
    enabled: importEnabled,
    refetchInterval: allowed ? 30_000 : false,
  });
  const gmail = useQuery<{ counts?: { pending: number; failed: number }; jobs: GmailAcknowledgementView[] }>({
    queryKey: ['/api/inbound-orders/gmail-acknowledgements', false],
    queryFn: async () => (await apiRequest('GET', '/api/inbound-orders/gmail-acknowledgements')).json(),
    refetchInterval: allowed ? 30_000 : false,
  });
  const processing = useQuery<{ data: InboundEmailProcessingView }>({
    queryKey: ['/api/inbound-orders', recordId, 'processing'],
    queryFn: async () => (await apiRequest('GET', `/api/inbound-orders/${encodeURIComponent(recordId!)}/processing`)).json(),
    enabled: Boolean(recordId),
    refetchInterval: allowed && recordId ? 30_000 : false,
  });
  const importJobs = imports.data?.data.jobs ?? [];
  const importAttention = importJobs.filter(job => job.status === 'needs_attention' || job.status === 'failed').length;
  const importActive = importJobs.filter(job => ['waiting', 'importing', 'retrying'].includes(job.status)).length;
  const gmailAttention = gmail.data?.counts?.failed ?? gmail.data?.jobs.filter(job => ['failed', 'reconnect_required', 'needs_attention'].includes(job.status)).length ?? 0;
  const gmailPending = gmail.data?.counts?.pending ?? gmail.data?.jobs.filter(job => ['waiting', 'processing', 'retrying'].includes(job.status)).length ?? 0;
  const draft = processing.data?.data.job;
  const summary = [
    importAttention || gmailAttention ? `${importAttention + gmailAttention} need attention` : null,
    importActive || gmailPending ? `${importActive + gmailPending} in progress` : null,
    draft?.status === 'needs_attention' || draft?.status === 'failed' ? 'AI draft needs attention' : null,
    draft?.status === 'waiting' || draft?.status === 'processing' ? 'AI draft preparing' : null,
    imports.isError || gmail.isError || processing.isError ? 'Status unavailable' : null,
  ].filter(Boolean).join(' · ') || 'No active issues';

  return <section aria-label="Inbound workspace status" className="mt-2 shrink-0 rounded-md border border-border bg-background text-foreground" data-testid="inbound-workspace-status">
    <button type="button" className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
      {expanded ? <ChevronDown className="h-4 w-4 shrink-0" /> : <ChevronRight className="h-4 w-4 shrink-0" />}
      <span className="font-medium">Inbox status</span><span className="min-w-0 truncate text-xs text-muted-foreground" role="status">{summary}</span>
    </button>
    <div hidden={!expanded} className="max-h-[50vh] overflow-auto border-t border-border px-2 pb-2">
      {importEnabled && <InboundEmailImportStatus onOpenRecord={onOpenRecord} onOpenRecoveryRecord={onOpenRecoveryRecord} pullPaused={pullPaused} />}
      <InboundGmailAcknowledgementStatus onOpenRecord={onOpenRecord} />
      {recordId && <InboundEmailProcessingStatus key={recordId} recordId={recordId} />}
    </div>
  </section>;
}
