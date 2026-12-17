import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/queryClient';
import { useCustomerSearchPage, useDebouncedValue } from '@/hooks/useCustomerSearch';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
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
  exceptions: Array<{ source_id: string; document_number: string; reason: string; resolvedInvoiceId?: string | null }>;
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
  const [exception, setException] = useState<Detail['exceptions'][number] | null>(null);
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
                    <span className="text-muted-foreground">(QuickBooks ID {item.source_id})</span> ·{' '}
                    {item.resolvedInvoiceId
                      ? <a className="underline" href={'/invoices/' + item.resolvedInvoiceId}>Open resolved invoice</a>
                      : <>
                        {item.reason.replace(/zero-face invoice/i, '$$0 invoice total')}{' '}
                        {!active && canResume && <Button variant="link" size="sm" onClick={() => setException(item)}>Review exception {item.source_id}</Button>}
                      </>}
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
      {exception && run && <HistoryExceptionDialog item={exception} runId={run.id} close={() => setException(null)}
        refresh={() => { void client.invalidateQueries({ queryKey }); void client.invalidateQueries({ queryKey: ['invoices'] }); }} />}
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

const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
type ExceptionReview = {
  revision?: string;
  details?: {
    action: string; companyId: string; sourceId: string; sourceNumber: string; sourceCustomerId: string; sourceCustomer: string;
    customerName: string; activeQuickBooksId?: string; originalQuickBooksId?: string;
    total: number; balanceDue: number; issueDate: string; existingDueDate?: string; sourceDueDate?: string;
    attachCustomer: boolean; existingContactId?: string | null;
  };
  receipt?: { invoiceId: string; outcome: 'imported' | 'reconciled' | 'already_linked' };
};

function HistoryExceptionDialog({ item, runId, close, refresh }: {
  item: Detail['exceptions'][number]; runId: string; close: () => void; refresh: () => void;
}) {
  const [search, setSearch] = useState('');
  const [customer, setCustomer] = useState<{ id: string; name: string } | null>(null);
  const [invoice, setInvoice] = useState('');
  const [useExistingContact, setUseExistingContact] = useState(false);
  const [reason, setReason] = useState('');
  const query = useDebouncedValue(search);
  const candidates = useCustomerSearchPage({ search: query, pageSize: 10, enabled: query.trim().length >= 2 && !customer && !useExistingContact });
  const mutation = useMutation({
    mutationFn: (revision?: string) => {
      const invoiceId = invoice.trim().replace(/^https?:\/\/[^/]+\/invoices\//, '').split(/[?#]/)[0];
      return request<ExceptionReview>(path + '/' + runId + '/exceptions/' + item.source_id + '/review', {
        customerId: useExistingContact ? undefined : customer?.id, invoiceId: invoiceId || undefined,
        useExistingContact: useExistingContact ? true : undefined, reason, revision,
      });
    },
    onSuccess: result => { if (result.receipt) refresh(); },
  });
  const { details, revision, receipt } = mutation.data ?? {};
  return (
    <Dialog open onOpenChange={open => { if (!open && !mutation.isPending) close(); }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Review QuickBooks invoice {item.document_number}</DialogTitle>
          <DialogDescription>QuickBooks invoice ID {item.source_id}. A closed history review adds $0 to Open A/R.</DialogDescription>
        </DialogHeader>
        {receipt ? <p role="status">
          {receipt.outcome === 'imported' ? 'Imported historical invoice.' : 'Existing invoice accounted for.'}{' '}
          <a className="underline" href={'/invoices/' + receipt.invoiceId}>Open invoice</a>
        </p> : details ? (
          <div className="space-y-2 text-sm">
            <p className="font-semibold">{details.action}</p>
            <p>QuickBooks company {details.companyId} · {details.sourceCustomer} ({details.sourceCustomerId})</p>
            <p>PH customer {details.customerName}{details.activeQuickBooksId ? ' · Retain active QuickBooks ID ' + details.activeQuickBooksId : ''}</p>
            <p>Invoice {details.sourceNumber} · Issued {details.issueDate} · Total {money.format(details.total)} · Due {money.format(details.balanceDue)}</p>
            {details.originalQuickBooksId && <p>Retain existing QuickBooks invoice ID {details.originalQuickBooksId} and the saved amounts.</p>}
            {details.originalQuickBooksId && details.existingDueDate?.slice(0, 10) !== details.sourceDueDate && (
              <p>Retain PH due date {details.existingDueDate?.slice(0, 10) || 'none'}. The source due date is {details.sourceDueDate || 'none'}.</p>
            )}
            {details.existingContactId && <p>Create the individual Customer record and link the existing contact.</p>}
            {details.attachCustomer && <p>File the existing paid invoice under this individual customer. Keep the prior contact in the audit and preserve the original order and payments.</p>}
          </div>
        ) : (
          <div className="space-y-3">
            {!useExistingContact && (customer ? <div className="flex items-center justify-between gap-2">
              <span>{customer.name}</span><Button variant="outline" size="sm" onClick={() => setCustomer(null)}>Change customer</Button>
            </div> : <div className="space-y-1">
              <Label htmlFor="history-customer">Search PH customers</Label>
              <Input id="history-customer" value={search} onChange={event => setSearch(event.target.value)} />
              {candidates.isError && <p role="alert">Customer search failed.</p>}
              {candidates.data?.customers.map(row => (
                <Button variant="ghost" type="button" key={row.id} className="w-full justify-start" onClick={() => {
                  setCustomer({ id: row.id, name: row.companyName ?? row.id });
                }}>{row.companyName ?? row.id}</Button>
              ))}
            </div>)}
            <div className="space-y-1">
              <Label htmlFor="history-existing-invoice">Existing PH invoice link or ID (if reconciling)</Label>
              <Input id="history-existing-invoice" value={invoice} onChange={event => setInvoice(event.target.value)} />
            </div>
            {invoice.trim() && <Label className="flex items-center gap-2">
              <input type="checkbox" checked={useExistingContact} onChange={event => setUseExistingContact(event.target.checked)} />
              Use the invoice’s existing individual contact
            </Label>}
            <div className="space-y-1">
              <Label htmlFor="history-review-reason">Reason for the decision</Label>
              <Input id="history-review-reason" value={reason} maxLength={500} onChange={event => setReason(event.target.value)} />
            </div>
          </div>
        )}
        {mutation.error && <p role="alert">{mutation.error.message}</p>}
        <DialogFooter>
          <Button variant="outline" disabled={mutation.isPending} onClick={close}>{receipt ? 'Done' : 'Cancel'}</Button>
          {!receipt && (details
            ? <Button disabled={mutation.isPending || !revision} onClick={() => mutation.mutate(revision)}>Apply reviewed decision</Button>
            : <Button disabled={(useExistingContact ? !invoice.trim() : !customer) || reason.trim().length < 8 || mutation.isPending} onClick={() => mutation.mutate(undefined)}>Review decision</Button>)}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
