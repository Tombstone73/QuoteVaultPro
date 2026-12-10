import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { SHOP_INSTRUCTION_LIMIT, shopInstructionFields, type ShopInstruction, type ShopInstructionFields } from "@shared/shopInstructions";

const endpoint = "/api/ai/shop-instructions";
type Edit = ShopInstructionFields & { id?: string; revision?: number };
const emptyEdit: Edit = { title: "", instruction: "", enabled: true };

export function ShopInstructionsCard() {
  const cache = useQueryClient();
  const [draft, setDraft] = useState<Edit | null>(null);
  const instructions = useQuery({ queryKey: [endpoint], queryFn: async () => {
    const res = await apiRequest("GET", endpoint);
    return (await res.json() as { data: ShopInstruction[] }).data;
  } });
  const save = useMutation({ mutationFn: async (input: Edit) => {
    const res = await apiRequest("POST", endpoint, input);
    return (await res.json() as { data: ShopInstruction[] }).data;
  }, onSuccess: data => { cache.setQueryData([endpoint], data); setDraft(null); } });
  const begin = (entry?: ShopInstruction) => {
    save.reset();
    setDraft(entry ? {id: entry.id, revision: entry.revision, title: entry.title, instruction: entry.instruction, enabled: entry.enabled} : {...emptyEdit});
  };
  return <Card>
    <CardHeader><CardTitle>Shop Instructions</CardTitle></CardHeader>
    <CardContent className="space-y-4">
      <p className="text-sm text-muted-foreground">Maintain shop guidance for staff chat and Inbound Orders Parse.</p>
      {instructions.isLoading && <p role="status">Loading instructions…</p>}
      {instructions.isError && <p role="alert">Shop Instructions could not be loaded. <Button type="button" variant="link" onClick={() => void instructions.refetch()}>Retry</Button></p>}
      {instructions.data?.length === 0 && <p className="text-sm text-muted-foreground">No instructions yet.</p>}
      {instructions.data?.map(entry => <article className="rounded-md border p-3" key={entry.id}>
        <div className="flex items-start justify-between gap-3">
          <div><h3 className="font-medium">{entry.title} {!entry.enabled && <span className="ml-2 text-xs text-muted-foreground">Disabled</span>}</h3>
            <p className="whitespace-pre-wrap break-words text-sm">{entry.instruction}</p>
            <p className="mt-1 text-xs text-muted-foreground">Updated by {entry.updatedBy} · {new Date(entry.updatedAt).toLocaleString()}</p></div>
          <Button variant="outline" size="sm" type="button" disabled={!!draft} aria-label={"Edit " + entry.title} onClick={() => begin(entry)}>Edit</Button>
        </div>
      </article>)}
      {draft ? <form className="space-y-3" onSubmit={event => { event.preventDefault(); if (shopInstructionFields.safeParse({ title: draft.title, instruction: draft.instruction, enabled: draft.enabled }).success) save.mutate(draft); }}>
        <div><Label htmlFor="shop-instruction-title">Title</Label><Input id="shop-instruction-title" required maxLength={100} value={draft.title} onChange={event => setDraft({...draft, title: event.target.value})} /></div>
        <div><Label htmlFor="shop-instruction-text">Instruction</Label><Textarea id="shop-instruction-text" required maxLength={1500} value={draft.instruction} onChange={event => setDraft({...draft, instruction: event.target.value})} /></div>
        <div className="flex items-center gap-2"><Switch id="shop-instruction-enabled" checked={draft.enabled} onCheckedChange={enabled => setDraft({...draft, enabled})} /><Label htmlFor="shop-instruction-enabled">Active</Label></div>
        {save.isError && <p role="alert" className="text-sm text-destructive">{save.error.message}</p>}
        <div className="flex gap-2"><Button type="submit" disabled={save.isPending || !draft.title.trim() || !draft.instruction.trim()}>Save instruction</Button>
          <Button type="button" variant="outline" disabled={save.isPending} onClick={() => { setDraft(null); void instructions.refetch(); }}>Cancel</Button></div>
      </form> : <Button type="button" disabled={!instructions.data || instructions.data.length >= SHOP_INSTRUCTION_LIMIT} onClick={() => begin()}>Add instruction</Button>}
    </CardContent>
  </Card>;
}
