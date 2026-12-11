import * as React from "react";
import { FileText, Mic, Paperclip, Square, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { apiFetchBlob, apiRequest } from "@/lib/queryClient";
import type { AssistantImageAttachment } from "@shared/assistantContracts";
import { assistantImageUrl, ASSISTANT_IMAGE_ACCEPT, isAssistantImageFile, type AssistantDraftImage } from "./useAssistantDraftImages";
import { appendDictation, useAssistantDictation } from "./useAssistantDictation";

function DocumentEvidence({url, image}: {url:string; image:AssistantImageAttachment}) {
  const table = /csv|spreadsheet|excel/.test(image.mimeType);
  const [result, setResult] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  async function inspect(form:HTMLFormElement) {
    const query = new URLSearchParams();
    for (const [key,value] of Array.from(new FormData(form))) if (typeof value === 'string' && value.trim()) query.set(key,value.trim());
    query.set('view', query.has('target') ? 'compare' : 'inspect');
    if (!query.has('target')) { query.delete('matchColumn'); query.delete('amountColumn'); }
    else if (!query.has('matchColumn')) { setResult('Enter the column header to match.'); return; }
    setBusy(true); setResult('');
    try {
      const {data} = await (await apiRequest('GET', `${url}?${query}`)).json();
      setResult('text' in data ? [data.text,data.notice,...data.warnings].filter(Boolean).join('\n\n') : JSON.stringify(data,null,2));
    } catch { setResult('Evidence unavailable. Check your access, sheet, page or column selection.'); }
    finally { setBusy(false); }
  }
  return <details className="text-xs"><summary>View attachment evidence</summary><form className="grid gap-2 py-2" onSubmit={e=>{e.preventDefault();void inspect(e.currentTarget);}}>
    {image.mimeType === 'application/pdf' && <label>PDF page (optional) <input type="number" name="pages" min="1" max="20" /></label>}
    {table && <><label>Sheet (if multiple) <input name="sheetName" maxLength={120} /></label>
      <label>Compare with <select name="target"><option value="">None (inspect rows)</option><option value="orders_by_number">Order number</option><option value="orders_by_customer_po">Customer PO</option><option value="customers_by_name">Customer name</option></select></label>
      <label>Match column <input name="matchColumn" maxLength={160}/></label><label>Amount column (optional) <input name="amountColumn" maxLength={160}/></label></>}
    <button type="submit" disabled={busy} className="text-primary underline">{busy?'Reading...':'Read evidence'}</button>
  </form>{result && <pre aria-live="polite" className="max-h-56 max-w-sm overflow-auto whitespace-pre-wrap break-words">{result}</pre>}</details>;
}

function AssistantSavedImage({ conversationId, image, onInspect }: { conversationId: string; image: AssistantImageAttachment; onInspect?: (attachmentId:string)=>void }) {
  const isImage = image.mimeType.startsWith("image/") && image.mimeType !== "image/tiff";
  const [objectUrl, setObjectUrl] = React.useState<string | null>(null);
  const [failed, setFailed] = React.useState(false);
  React.useEffect(() => {
    if (!isImage) return;
    let active = true;
    let url: string | null = null;
    setObjectUrl(null);
    setFailed(false);
    void apiFetchBlob(assistantImageUrl(conversationId, image.id), { method: "GET" })
      .then(blob => {
        url = URL.createObjectURL(blob);
        if (active) setObjectUrl(url);
        else URL.revokeObjectURL(url);
      })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; if (url) URL.revokeObjectURL(url); };
  }, [conversationId, image.id, isImage]);
  if (!isImage) return <div><button type="button" className="flex min-h-20 w-44 flex-col items-start gap-1 rounded border bg-background p-2 text-left text-xs text-foreground" onClick={() => {
    void apiFetchBlob(assistantImageUrl(conversationId, image.id), { method: "GET" }).then(blob => {
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url; link.download = image.fileName; link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
    }).catch(() => setFailed(true));
  }}><FileText className="h-5 w-5" /><span className="break-all font-medium">{image.fileName}</span><span>{image.mimeType} · {(image.sizeBytes / 1024).toFixed(1)} KB</span>{failed ? <span role="alert">File unavailable</span> : null}</button>{onInspect && <button type="button" className="text-xs text-primary underline" onClick={()=>onInspect(image.id)}>Inspect attachment</button>}<DocumentEvidence key={conversationId + image.id} url={assistantImageUrl(conversationId,image.id)} image={image}/></div>;
  if (failed) return <span className="flex h-24 w-24 items-center justify-center rounded border text-center text-xs">Image unavailable</span>;
  if (!objectUrl) return <span className="flex h-24 w-24 items-center justify-center rounded border text-xs">Loading image…</span>;
  return <a href={objectUrl} target="_blank" rel="noreferrer" aria-label={"View " + image.fileName}>
    <img src={objectUrl} alt={image.fileName} className="h-24 w-24 rounded border bg-background object-contain" />
  </a>;
}

export function AssistantImagePreviews({ conversationId, attachments, onInspect }: {
  conversationId: string; attachments: readonly AssistantImageAttachment[]; onInspect?: (attachmentId:string)=>void;
}) {
  if (!attachments.length) return null;
  return <div className="mt-2 flex flex-wrap gap-2" aria-label="Attached files">
    {attachments.map(image => <AssistantSavedImage key={image.id} conversationId={conversationId} image={image} onInspect={onInspect} />)}
  </div>;
}

export function AssistantComposerInputs({ value, onChange, disabled, images = [], onAddImages, onRemoveImage, onRetryImage, onInspectImage, fileError }: {
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  images?: AssistantDraftImage[];
  onAddImages?: (files: FileList | readonly File[]) => string | null;
  onRemoveImage?: (key: string) => void;
  onRetryImage?: (key: string) => void;
  onInspectImage?: (attachmentId:string)=>void;
  fileError?: string | null;
}) {
  const input = React.useRef<HTMLInputElement>(null);
  const latest = React.useRef(value);
  latest.current = value;
  const dictation = useAssistantDictation(text => onChange(appendDictation(latest.current, text)));
  return <>
    {images.length ? <div className="mb-2 flex max-h-40 gap-2 overflow-x-auto" aria-label="Files to send">
      {images.map(image => <div key={image.key} className="relative w-36 shrink-0 rounded border p-1 text-xs">
        {isAssistantImageFile(image.file) && !/\.tiff?$/i.test(image.file.name) ? <img src={image.previewUrl} alt={image.file.name} className="h-16 w-full object-contain" /> : <div className="flex h-16 items-center justify-center"><FileText className="h-8 w-8" /></div>}
        <p className="truncate" title={image.file.name}>{image.file.name}</p>
        <p className="truncate text-muted-foreground" title={image.file.type || "File"}>{image.file.type || image.file.name.split(".").pop()?.toUpperCase()} · {(image.file.size / 1024).toFixed(1)} KB</p>
        <p role={image.error ? "alert" : "status"} className={image.error ? "text-destructive" : "text-muted-foreground"}>
          {image.state === "uploading" ? "Uploading " + image.progress + "%" : image.state === "processing" ? "Processing file…" : image.error ?? (image.state === "ready" ? "Ready" : "Upload failed")}
        </p>
        {image.state === 'ready' && image.attachment && !value.trim() && !isAssistantImageFile(image.file) && onInspectImage &&
          <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={()=>onInspectImage(image.attachment!.id)}>Inspect attachment</Button>}
        {image.state === "failed" ? <Button type="button" size="sm" variant="ghost" className="h-6 px-1"
          onClick={() => onRetryImage?.(image.key)}>Retry</Button> : null}
        <Button type="button" size="icon" variant="ghost" className="absolute right-0 top-0 h-6 w-6 bg-background"
          aria-label={"Remove " + image.file.name} onClick={() => onRemoveImage?.(image.key)}><X className="h-3 w-3" /></Button>
      </div>)}
    </div> : null}
    <div className="flex items-center gap-1">
      <input ref={input} type="file" multiple accept={ASSISTANT_IMAGE_ACCEPT} className="sr-only" disabled={disabled || !onAddImages}
        aria-label="Choose assistant files" onChange={event => {
          if (event.target.files) onAddImages?.(event.target.files);
          event.target.value = "";
        }} />
      <Button type="button" variant="ghost" size="icon" aria-label="Attach files" title="Attach files"
        disabled={disabled || !onAddImages || images.length >= 4} onClick={() => input.current?.click()}>
        <Paperclip className="h-4 w-4" />
      </Button>
      {dictation.state === "recording" || dictation.state === "transcribing" || dictation.state === "starting" ? <>
        <Button type="button" variant="outline" size="icon" aria-label="Stop dictation" title="Stop dictation"
          disabled={dictation.state === "transcribing"} onClick={dictation.stop}><Square className="h-4 w-4" /></Button>
        <Button type="button" variant="ghost" size="icon" aria-label="Cancel dictation" title="Cancel dictation"
          onClick={dictation.cancel}><X className="h-4 w-4" /></Button>
      </> : <Button type="button" variant="ghost" size="icon" aria-label="Start dictation"
        title={dictation.supported ? "Start dictation" : "Dictation unavailable in this browser"}
        disabled={disabled || !dictation.supported} onClick={dictation.start}><Mic className="h-4 w-4" /></Button>}
      <span role="status" className="min-w-0 truncate text-xs text-muted-foreground">
        {dictation.state === "starting" ? "Starting microphone…" :
          dictation.state === "recording" ? "Listening (up to 60 seconds)…" :
          dictation.state === "transcribing" ? "Transcribing…" : ""}
      </span>
    </div>
    {dictation.error || fileError ? <p role="alert" className="text-xs text-destructive">{dictation.error || fileError}</p> : null}
  </>;
}
