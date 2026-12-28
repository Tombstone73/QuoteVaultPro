import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { cancelPortalArtwork, PortalApiError, uploadPortalArtwork, type PortalArtworkDestination, type PortalArtworkUploadResult } from '@/hooks/usePortal';

export default function PortalArtworkUpload({ destination, disabled, lines, onActivity, onComplete }: {
  destination: PortalArtworkDestination;
  disabled?: boolean;
  lines?: Array<{ id: string; name: string }>;
  onActivity?: (active: boolean) => void;
  onComplete: (result: PortalArtworkUploadResult) => void | Promise<void>;
}) {
  const input = useRef<HTMLInputElement>(null);
  const transfer = useRef<{ controller: AbortController; done: Promise<unknown> } | null>(null);
  const session = useRef<string | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [note, setNote] = useState('');
  const [lineId, setLineId] = useState('');
  const [id, setId] = useState<string | null>(null);
  const [progress, setProgress] = useState(0);
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const selected = { ...destination, orderLineId: lineId || null };
  const controlId = `artwork-file-${destination.id}`;

  useEffect(() => () => { transfer.current?.controller.abort(); }, []);

  function reset() {
    setFile(null);
    setId(null);
    session.current = null;
    setProgress(0);
    setNote('');
    if (input.current) input.current.value = '';
  }

  async function upload() {
    if (!file || disabled || transfer.current || canceling) return;
    setBusy(true);
    setError(null);
    setStatus(null);
    onActivity?.(true);
    const controller = new AbortController();
    const done = uploadPortalArtwork({ destination: selected, file, note, uploadId: id, signal: controller.signal,
      onSession: value => { session.current = value; setId(value); },
      onProgress: next => { setProgress(next.percent); setSaving(next.saving); },
    });
    transfer.current = { controller, done };
    try {
      const result = await done;
      setStatus(result.message || result.status || 'Artwork uploaded.');
      reset();
      await onComplete(result);
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : 'Artwork upload failed. Retry to continue.');
    } finally {
      transfer.current = null;
      setBusy(false);
      setSaving(false);
      if (!controller.signal.aborted) onActivity?.(false);
    }
  }

  async function cancel() {
    const current = transfer.current;
    if (saving || canceling) return;
    setCanceling(true);
    onActivity?.(true);
    setError(null);
    current?.controller.abort();
    await current?.done.catch(() => undefined);
    try {
      if (session.current) {
        try { await cancelPortalArtwork(selected, session.current); }
        catch (cause) { if (!(cause instanceof PortalApiError) || cause.status !== 404) throw cause; }
      }
      reset();
      setStatus('Upload canceled.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not cancel this upload. Try again.');
    } finally { setCanceling(false); onActivity?.(false); }
  }

  return <div className="space-y-2">
    {lines?.length ? <div className="space-y-1"><Label htmlFor={`${controlId}-line`}>Order item</Label>
      <select id={`${controlId}-line`} className="block w-full rounded-md border bg-background px-2 py-2 text-sm"
        value={lineId} disabled={disabled || busy || canceling || !!id} onChange={event => setLineId(event.target.value)}>
        <option value="">Entire Order</option>
        {lines.map(line => <option key={line.id} value={line.id}>{line.name}</option>)}
      </select></div> : null}
    <Label htmlFor={controlId}>Artwork file</Label>
    <Input ref={input} id={controlId} type="file" accept=".pdf,.jpg,.jpeg,.png,.tif,.tiff" disabled={disabled || busy || canceling || !!id}
      onChange={event => { setFile(event.target.files?.[0] ?? null); setError(null); setStatus(null); }} />
    {destination.kind === 'order' ? <div className="space-y-1"><Label htmlFor={`${controlId}-note`}>Note (optional)</Label>
      <Textarea id={`${controlId}-note`} maxLength={1000} value={note} disabled={disabled || busy || canceling || !!id}
        onChange={event => setNote(event.target.value)} /></div> : null}
    {busy || id ? <div className="space-y-1 text-sm">
      <progress className="block w-full" max={100} value={progress} aria-label="Artwork upload progress" />
      <p role="status">{saving ? 'Verifying and saving the original…' : `${progress}% uploaded`}</p>
    </div> : null}
    {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
    {status ? <p role="status" className="text-sm">{status}</p> : null}
    <div className="flex flex-wrap gap-2">
      <Button type="button" size="sm" disabled={disabled || !file || busy || canceling} onClick={() => void upload()}>
        {id ? 'Retry upload' : 'Upload artwork'}
      </Button>
      {file ? <Button type="button" size="sm" variant="outline" disabled={saving || canceling} onClick={() => void cancel()}>
        {canceling ? 'Canceling…' : 'Cancel upload'}
      </Button> : null}
    </div>
  </div>;
}
