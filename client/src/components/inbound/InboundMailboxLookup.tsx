import { useState, type ReactNode } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { inboundEmailImportLabels, inboundImportDispositionLabels, type InboundEmailImportView, type InboundImportLinkedRequest, type InboundMailboxLookup as LookupInput, type InboundMailboxLookupResult } from '@shared/inboundEmailImport';
import type { IgnoreSnapshot } from '@shared/inboundEmailImport';
import { InboundSenderException } from './InboundSenderException';
import { apiFetch } from '@/lib/queryClient';

export async function requestInboundRecovery<T>(path: string, body?: object): Promise<T> {
  const response = await apiFetch(path, body === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.message ?? 'Mailbox recovery is unavailable.');
  return data.data;
}

function ruleText(rule: IgnoreSnapshot) {
  const label = { sender_domain: 'Ignored domain', sender_email_exact: 'Blocked address',
    subject_contains: 'Subject contains', subject_exact: 'Exact subject' }[rule.ruleType];
  return `${label} “${rule.ruleValue}”`;
}

const endpoint = '/api/inbound-orders/email/mailbox-lookup';
type Mailbox = { id: string; address: string };
type ImportResult = { job: InboundEmailImportView | null; request: InboundImportLinkedRequest | null };

export function InboundMailboxLookup({ pullPaused, reviewActions, onImported, onResults }: {
  onResults?: (rows: InboundMailboxLookupResult['messages']) => void;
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
    onSuccess: (data, input) => { setPageInput(input); setLoaded(data); onResults?.(data.messages); },
  });
  const recover = useMutation({
    mutationFn: (row: InboundMailboxLookupResult['messages'][number]) => {
      const input = { mailboxId: pageInput?.mailboxId, messageId: row.messageId };
      return row.policy?.fingerprint
        ? requestInboundRecovery<ImportResult>(`${endpoint}/override`, { ...input, jobId: row.job?.id, fingerprint: row.policy.fingerprint })
        : requestInboundRecovery<ImportResult>(`${endpoint}/import`, input);
    },
    onMutate: () => setNotice(''),
    onSuccess: async (result, row) => {
      updateRow(row.messageId, result);
      setNotice(result.job?.message || (result.job ? inboundEmailImportLabels[result.job.status] : 'Found the existing inbound request.'));
      await onImported(result);
    },
  });

  function updateRow(messageId: string, result: ImportResult) {
    setLoaded(current => current && ({
      ...current, messages: current.messages.map(row => row.messageId === messageId ? { ...row, ...result, policy: undefined } : row),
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
        <label>Mailbox<select className="block h-9 rounded border bg-background px-2" value={activeMailbox} disabled={recover.isPending || lookup.isPending}
          onChange={event => { setMailboxId(event.target.value); setLoaded(null); setPageInput(null); setNotice(''); }}>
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
        {row.policy && <div className="w-full space-y-2 break-words text-sm">
          <p>{row.policy.original ? `Original exclusion · ${row.policy.original.rule ? ruleText(row.policy.original.rule) : row.policy.original.reason}`
            : 'Original reason not recorded.'}</p>
          <p>{row.policy.current ? `Matches today · ${ruleText(row.policy.current)}` : 'No ignore rule matches today.'}</p>
          {row.policy.restriction && <p>{row.policy.restriction}</p>}
          {row.policy.fingerprint && <>
            <p>Import only this message for review. Future mail policy stays unchanged.</p>
            <Button type="button" size="sm" disabled={pullPaused || recover.isPending || lookup.isPending}
              onClick={() => {
                const rule = row.policy?.current;
                if (window.confirm(`Import this message anyway?\n${row.sender}\n${row.subject || '(No subject)'}\n${rule ? ruleText(rule) : 'Previous exclusion · no current ignore rule'}\nOnly this message will be imported. Future mail policy stays unchanged.`)) recover.mutate(row);
              }}>Import this message anyway</Button>
          </>}
          {row.policy.conflict && <InboundSenderException pair={row.policy.conflict} canManage={row.policy.canManage}
            disabled={recover.isPending || lookup.isPending} onChanged={() => {
              setNotice('Updated future mail policy. No messages imported.');
              if (pageInput) { setLoaded(null); lookup.mutate(pageInput); }
            }} />}
        </div>}
        {reviewActions(row.job, row.request, result => updateRow(row.messageId, result))}
        {!row.job && !row.request && <Button type="button" size="sm" variant="outline" disabled={pullPaused || recover.isPending || lookup.isPending}
          onClick={() => recover.mutate(row)}>Import this message</Button>}
      </div>)}
      {pageInput && loaded?.nextPageToken && <Button type="button" size="sm" variant="outline" disabled={lookup.isPending || recover.isPending}
        onClick={() => lookup.mutate({ ...pageInput, pageToken: loaded.nextPageToken! })}>Next Gmail page</Button>}
    </div>}
  </div>;
}
