import { useState, type ReactNode } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { inboundEmailImportLabels, inboundImportDispositionLabels, type InboundEmailImportView, type InboundImportLinkedRequest, type InboundMailboxLookup as LookupInput, type InboundMailboxLookupResult } from '@shared/inboundEmailImport';
import { apiFetch } from '@/lib/queryClient';

export async function requestInboundRecovery<T>(path: string, body?: object): Promise<T> {
  const response = await apiFetch(path, body === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.message ?? 'Mailbox recovery is unavailable.');
  return data.data;
}

const endpoint = '/api/inbound-orders/email/mailbox-lookup';
type Mailbox = { id: string; address: string };
type ImportResult = { job: InboundEmailImportView | null; request: InboundImportLinkedRequest | null };

export function InboundMailboxLookup({ pullPaused, reviewActions, onImported }: {
  pullPaused?: boolean;
  reviewActions: (job: InboundEmailImportView | null, request: InboundImportLinkedRequest | null, onChanged: (result: ImportResult) => void) => ReactNode;
  onImported: (result: ImportResult) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [mailboxId, setMailboxId] = useState('');
  const [pageInput, setPageInput] = useState<LookupInput | null>(null);
  const [loaded, setLoaded] = useState<InboundMailboxLookupResult | null>(null);
  const [notice, setNotice] = useState('');
  const mailboxes = useQuery({
    enabled: open, queryKey: [endpoint],
    queryFn: () => requestInboundRecovery<Mailbox[]>(endpoint),
  });
  const activeMailbox = mailboxId || mailboxes.data?.[0]?.id || '';
  const lookup = useMutation({
    mutationFn: (input: LookupInput) => {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(input)) if (value) params.set(key, value);
      return requestInboundRecovery<InboundMailboxLookupResult>(`${endpoint}?${params}`);
    },
    onSuccess: (data, input) => { setPageInput(input); setLoaded(data); },
  });
  const recover = useMutation({
    mutationFn: (messageId: string) => requestInboundRecovery<ImportResult>(`${endpoint}/import`, { mailboxId: pageInput?.mailboxId, messageId }),
    onMutate: () => setNotice(''),
    onSuccess: async (result, messageId) => {
      updateRow(messageId, result);
      setNotice(result.job?.message || (result.job ? inboundEmailImportLabels[result.job.status] : 'Found the existing inbound request.'));
      await onImported(result);
    },
  });

  function updateRow(messageId: string, result: ImportResult) {
    setLoaded(current => current && ({
      ...current, messages: current.messages.map(row => row.messageId === messageId ? { ...row, ...result } : row),
    }));
  }

  return <div className="my-2 border-b pb-2">
    <Button type="button" size="sm" variant="outline" aria-expanded={open} onClick={() => setOpen(value => !value)}>Find email in Gmail</Button>
    {open && <div className="space-y-2 pt-2">
      {mailboxes.isPending && <p role="status">Loading connected Gmail mailboxes…</p>}
      {mailboxes.error && <p role="alert">{mailboxes.error.message}</p>}
      {mailboxes.data?.length === 0 && <p>No connected Gmail mailbox is available. Check <a className="underline" href="/settings/email">Settings → Email</a>.</p>}
      {!!mailboxes.data?.length && <form className="flex flex-wrap items-end gap-2" onSubmit={event => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        const value = (name: string) => String(fields.get(name) ?? '').trim();
        setNotice('');
        setLoaded(null);
        lookup.mutate({ mailboxId: activeMailbox, sender: value('sender'), subject: value('subject'), since: value('since'), through: value('through') });
      }}>
        <label>Mailbox<select className="block h-9 rounded border bg-background px-2" value={activeMailbox} onChange={event => setMailboxId(event.target.value)}>
          {mailboxes.data.map(mailbox => <option key={mailbox.id} value={mailbox.id}>{mailbox.address}</option>)}
        </select></label>
        <label>Sender<Input name="sender" maxLength={254} /></label>
        <label>Subject<Input name="subject" maxLength={160} /></label>
        <label>From date (UTC)<Input type="date" name="since" required /></label>
        <label>Through date (UTC)<Input type="date" name="through" required /></label>
        <Button type="submit" size="sm" disabled={lookup.isPending || recover.isPending}>Search Gmail</Button>
      </form>}
      {(lookup.error || recover.error) && <p role="alert" className="text-destructive">{(lookup.error || recover.error)?.message}</p>}
      {lookup.isPending && <p role="status">Searching Gmail messages…</p>}
      {notice && <p role="status">{notice}</p>}
      {loaded && !loaded.messages.length && <p>No messages found on this page.</p>}
      {loaded?.messages.map(row => <div key={row.messageId} className="flex flex-wrap items-center justify-between gap-2 border-t pt-2">
        <div>
          <p className="font-medium">{row.subject || '(No subject)'}</p>
          <p className="text-muted-foreground">{row.sender || 'Sender unavailable'}{row.receivedAt && ` · ${new Date(row.receivedAt).toLocaleString()}`}</p>
          <p>{row.job ? inboundEmailImportLabels[row.job.status] : row.request ? inboundImportDispositionLabels[row.request.disposition] : 'Missing from PrintersHero'}
            {row.request && row.job && ` · ${inboundImportDispositionLabels[row.request.disposition]}`}</p>
        </div>
        {reviewActions(row.job, row.request, result => updateRow(row.messageId, result))}
        {!row.job && !row.request && <Button type="button" size="sm" variant="outline" disabled={pullPaused || recover.isPending || lookup.isPending}
          onClick={() => recover.mutate(row.messageId)}>Import this message</Button>}
      </div>)}
      {pageInput && loaded?.nextPageToken && <Button type="button" size="sm" variant="outline" disabled={lookup.isPending || recover.isPending}
        onClick={() => lookup.mutate({ ...pageInput, pageToken: loaded.nextPageToken! })}>Next Gmail page</Button>}
    </div>}
  </div>;
}
