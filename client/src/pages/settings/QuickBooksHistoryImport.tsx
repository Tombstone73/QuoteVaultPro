import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/queryClient';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';

const path = '/api/integrations/quickbooks/history-import';

type Run = {
  id: string; companyId: string; cutoff: string; phase: 'count' | 'scan' | 'verify' | 'import' | 'complete';
  pausedReason: string | null; sourceCount: number | null; scanned: number; processed: number;
  imported: number; alreadyLinked: number; openAr: number; excluded: number; exceptions: number;
  importedFaceCents: number; attempts: number; nextAttemptAt: string;
};
type Detail = {
  run: Run;
  exceptions: Array<{ source_id: string; document_number: string; reason: string }>;
  nextAfter: string | null;
};

const stages = {
  count: 'Counting invoices in QuickBooks',
  scan: 'Scanning source invoices',
  verify: 'Verifying the source inventory',
  import: 'Importing closed invoices',
  complete: 'History import complete',
};
const pauses: Record<string, string> = {
  staff: 'Paused by staff. Work already saved will be kept.',
  connection: 'Reconnect the original QuickBooks company to continue.',
  company: 'The QuickBooks connection changed. Reconnect the original company to continue.',
  authority: 'The staff member who authorized this run no longer has permission. An authorized administrator can resume it.',
  source_changed: 'The QuickBooks inventory changed during the scan. Resume to scan again with the original cutoff. No invoices were imported by this run.',
  retry: 'Repeated requests failed. Check the QuickBooks connection, then resume this run.',
};

async function request<T>(url: string, body?: object): Promise<T> {
  const response = await apiFetch(url, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body) } : undefined);
  const data = await response.json();
  if (!response.ok) throw new Error(data?.error ?? 'The history import request failed.');
  return data;
}

export function QuickBooksHistoryImport({ organizationId, companyId, connected }: {
  organizationId: string; companyId?: string | null; connected: boolean;
}) {
  const client = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const [cursor, setCursor] = useState<string | null>(null);
  const requestId = useRef<string | null>(null);
  const previousImports = useRef<number | undefined>(undefined);
  const queryKey = ['quickbooks-history-import', organizationId] as const;
  const query = useQuery<Detail | null>({
    queryKey,
    queryFn: () => request(path),
    refetchInterval: query => {
      const run = query.state.data?.run;
      return run && run.phase !== 'complete' && !run.pausedReason ? 5000 : false;
    },
    refetchIntervalInBackground: false,
  });
  const run = query.data?.run;
  const page = useQuery<Detail | null>({
    queryKey: [...queryKey, run?.id, cursor],
    queryFn: () => request(path + '?id=' + run!.id + '&after=' + encodeURIComponent(cursor!)),
    enabled: Boolean(run && cursor),
  });
  const visible = cursor ? page.data : query.data;
  useEffect(() => {
    if (run && previousImports.current !== undefined && previousImports.current !== run.imported) {
      void client.invalidateQueries({ queryKey: ['invoices'] });
    }
    previousImports.current = run?.imported;
  }, [run?.imported, client]);

  const mutation = useMutation({
    mutationFn: (action: 'start' | 'pause' | 'resume') => {
      if (action !== 'start') return request<Run>(path + '/' + run!.id + '/control', { action });
      requestId.current ??= crypto.randomUUID();
      return request<Run>(path, { requestId: requestId.current, companyId, confirm: true });
    },
    onSuccess: () => {
      requestId.current = null;
      setConfirm(false);
      setCursor(null);
    },
    onSettled: () => client.invalidateQueries({ queryKey }),
  });

  const active = run && run.phase !== 'complete';
  const canResume = connected && companyId === run?.companyId;
  const mutationError = mutation.error?.message;
  if (!connected && !run && !query.isError) return null;

  return (
    <section className="my-4 space-y-3 rounded-md border p-3" aria-label="Unattended historical invoice import">
      <div>
        <h3 className="text-sm font-medium">Unattended historical invoice import</h3>
        <p className="text-sm text-muted-foreground">You can import and check one invoice first using Preview Historical. The remaining history runs on the server after you close this page. Open A/R stays in its existing workflow.</p>
      </div>
      {query.isError && <p role="alert">Could not load historical import progress. <Button variant="outline" onClick={() => void query.refetch()}>Retry</Button></p>}
      {mutationError && !confirm && <p role="alert">{mutationError}</p>}
      {run && (
        <>
          <div role="status" aria-live="polite" className="space-y-1 text-sm">
            <p className="font-medium">{run.pausedReason ? 'History import paused' : stages[run.phase]}</p>
            <p>QuickBooks company {run.companyId} · Source cutoff {new Date(run.cutoff).toLocaleString()}</p>
            {run.sourceCount !== null && <p>{run.scanned.toLocaleString()} of {run.sourceCount.toLocaleString()} scanned · {run.processed.toLocaleString()} classified</p>}
            <p>{run.imported.toLocaleString()} imported · {run.alreadyLinked.toLocaleString()} already linked · {run.openAr.toLocaleString()} Open A/R · {run.excluded.toLocaleString()} excluded · {run.exceptions.toLocaleString()} exceptions</p>
            <p>{(run.importedFaceCents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' })} imported face value · $0.00 added to Open A/R</p>
            {run.pausedReason && <p>{pauses[run.pausedReason]}</p>}
            {!run.pausedReason && run.attempts > 0 && <p>Waiting to retry after {new Date(run.nextAttemptAt).toLocaleString()}.</p>}
          </div>
          {active && (run.pausedReason
            ? <Button size="sm" variant="outline" disabled={!canResume || mutation.isPending} onClick={() => mutation.mutate('resume')}>Resume history import</Button>
            : <Button size="sm" variant="outline" disabled={mutation.isPending} onClick={() => mutation.mutate('pause')}>Pause history import</Button>)}
          {run.exceptions > 0 && (
            <div className="space-y-2 text-sm">
              <h4 className="font-medium">Invoices needing review</h4>
              {page.isError && cursor && <p role="alert">Could not load this page. <Button variant="outline" onClick={() => void page.refetch()}>Retry</Button></p>}
              <ul className="max-h-64 overflow-y-auto divide-y">
                {visible?.exceptions.map(item => (
                  <li key={item.source_id} className="py-1">
                    <span className="font-medium">{item.document_number || 'Invoice number missing'}</span>{' '}
                    <span className="text-muted-foreground">(QuickBooks ID {item.source_id})</span> · {item.reason.replace(/zero-face invoice/i, '$$0 invoice total')}
                  </li>
                ))}
              </ul>
              {cursor && <Button variant="outline" size="sm" onClick={() => setCursor(null)}>First exception page</Button>}
              {visible?.nextAfter && <Button variant="outline" size="sm" onClick={() => setCursor(visible.nextAfter)}>Next exception page</Button>}
            </div>
          )}
        </>
      )}
      {connected && companyId && !active && !query.isLoading && !query.isError && (
        <Button variant="outline" onClick={() => { mutation.reset(); setConfirm(true); }}>Import remaining history</Button>
      )}
      <Dialog open={confirm} onOpenChange={setConfirm}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Import remaining history</DialogTitle>
            <DialogDescription>
              Authorize an unattended scan and import of eligible closed invoices from QuickBooks company {companyId}.
              Already-linked invoices are skipped. Invoices needing review stay in the exceptions list. The import adds $0 to Open A/R and sends no invoice emails.
            </DialogDescription>
          </DialogHeader>
          {mutationError && <p role="alert">{mutationError}</p>}
          <DialogFooter>
            <Button variant="outline" disabled={mutation.isPending} onClick={() => setConfirm(false)}>Cancel</Button>
            <Button disabled={mutation.isPending || !connected} onClick={() => mutation.mutate('start')}>Authorize history import</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
