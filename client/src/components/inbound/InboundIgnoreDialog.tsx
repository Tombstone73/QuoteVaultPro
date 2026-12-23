import { useState } from 'react';
import { ignoreSenderScope } from '@shared/inboundEmailIgnoreRules';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';

export type InboundIgnoreRequest = {
  action: 'ignore_once' | 'ignore_sender' | 'ignore_domain' | 'ignore_subject' | 'ignore_sender_subject';
  recordIds: string[];
  affected: string[];
  scope: string;
  bulk: boolean;
};

export function InboundIgnoreDialog({ request, busy, onClose, onApply }: {
  request: InboundIgnoreRequest | null;
  busy: boolean;
  onClose: () => void;
  onApply: (note: string | null) => void;
}) {
  const [reason, setReason] = useState<'Spam / marketing' | 'Vendor / supplier' | 'Other'>('Spam / marketing');
  const [note, setNote] = useState('');
  const senderType = request?.action === 'ignore_sender' ? 'sender_email_exact'
    : request?.action === 'ignore_domain' ? 'sender_domain' : null;
  return <Dialog open={Boolean(request)} onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <DialogContent className="max-w-md">
      <DialogHeader>
        <DialogTitle>Ignore inbound email</DialogTitle>
        <DialogDescription>Choose a reason and review the scope before applying.</DialogDescription>
      </DialogHeader>
      <div className="space-y-3 text-sm">
        <div><strong>Scope:</strong> {request?.scope} · {request?.recordIds.length ?? 0} selected message{request?.recordIds.length === 1 ? '' : 's'}</div>
        <div className="max-h-28 overflow-auto rounded border border-border p-2" aria-label="Affected senders or domains">
          {request?.affected.length ? request.affected.map(value => <div key={value} className="break-all">{senderType ? ignoreSenderScope(senderType, value) : value}</div>) : 'No sender or domain captured'}
        </div>
        <div className="flex flex-wrap gap-2" role="group" aria-label="Ignore reason">
          {(['Spam / marketing', 'Vendor / supplier', 'Other'] as const).map(value => <Button key={value} type="button" size="sm" variant={reason === value ? 'default' : 'outline'} aria-pressed={reason === value} onClick={() => setReason(value)}>{value}</Button>)}
        </div>
        <Input aria-label="Optional note" value={note} onChange={event => setNote(event.target.value)} placeholder="Optional note" />
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose} disabled={busy}>Cancel</Button>
        <Button type="button" disabled={busy || !request} onClick={() => {
          onApply([reason, note.trim()].filter(Boolean).join(' · '));
          setReason('Spam / marketing');
          setNote('');
        }}>Apply ignore rule</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
