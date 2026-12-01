import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Droplet } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useAuth } from "@/hooks/useAuth";
import { useToast } from "@/hooks/use-toast";
import { apiFetch } from "@/lib/queryClient";
import {
  inkIssueInventoryQuantity, productionInkIssueSchema, type InkIssueStation, type ProductionInkIssue,
  type ProductionInkIssueReceipt, type ProductionInkOptions,
} from "@shared/productionInkIssue";

const selectClass = "h-11 w-full rounded-md border border-input bg-background px-3 text-sm";

export function ProductionInkDialog({ station, preferredMachine, inRail }: {
  station: InkIssueStation; preferredMachine?: string | null; inRail?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const holdOpen = useRef(false);
  return <Dialog open={open} onOpenChange={next => { if (next || !holdOpen.current) setOpen(next); }}>
    <DialogTrigger asChild>
      <Button type="button" size="sm" variant="outline" className={inRail ? "min-h-11 w-full justify-start" : "min-h-9"}>
        <Droplet aria-hidden="true" className="mr-1.5 size-4" /> Log Ink
      </Button>
    </DialogTrigger>
    {open && <InkIssueForm station={station} preferredMachine={preferredMachine} setHoldOpen={hold => { holdOpen.current = hold; }} close={() => { holdOpen.current = false; setOpen(false); }} />}
  </Dialog>;
}

function InkIssueForm({ station, preferredMachine, close, setHoldOpen }: {
  station: InkIssueStation; preferredMachine?: string | null; close: () => void; setHoldOpen: (hold: boolean) => void;
}) {
  const { user } = useAuth();
  const { toast } = useToast();
  const cache = useQueryClient();
  const options = useQuery({
    queryKey: ["production-ink-options", user?.lastActiveOrgId, station],
    queryFn: async ({ signal }) => {
      const response = await apiFetch(`/api/production/ink-issue-options?station=${station}`, { signal });
      const body = await response.json();
      if (!response.ok || !body.success) throw new Error(body.error || "Ink options could not be loaded.");
      return body.data as ProductionInkOptions;
    },
    staleTime: 0, retry: false,
  });
  const machines = options.data?.machines ?? [];
  const [machineChoice, setMachineChoice] = useState<string>();
  const machine = machineChoice ?? (machines.includes(preferredMachine ?? "") ? preferredMachine! : machines.length === 1 ? machines[0] : "");
  const [materialId, setMaterialId] = useState("");
  const material = options.data?.materials.find(item => item.id === materialId);
  const [color, setColor] = useState("");
  const [action, setAction] = useState<ProductionInkIssue["action"]>("cartridge_replacement");
  const [quantity, setQuantity] = useState("1");
  const [unit, setUnit] = useState<ProductionInkIssue["unit"]>("inventory");
  const [notes, setNotes] = useState("");
  const [lot, setLot] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const inFlight = useRef(false);
  const attempt = useRef<ProductionInkIssue | null>(null);
  const toDeduct = material?.units ? inkIssueInventoryQuantity(material.units, Number(quantity), unit) : null;

  async function submit() {
    if (inFlight.current) return;
    if (!attempt.current) {
      const parsed = productionInkIssueSchema.safeParse({
        requestId: crypto.randomUUID(), station, machine, materialId, color, action, quantity: Number(quantity), unit, notes, lot,
      });
      if (!parsed.success || toDeduct === null) {
        setError("Choose a machine and tracked ink, then check the color and quantity.");
        return;
      }
      attempt.current = parsed.data;
    }

    const input = attempt.current;
    inFlight.current = true;
    setHoldOpen(true);
    setPending(true);
    setError(null);
    try {
      const response = await apiFetch("/api/production/ink-issues", {
        method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": input.requestId },
        body: JSON.stringify(input),
      });
      const body = await response.json();
      if (!response.ok || !body.success) {
        if (response.status < 500 && response.status !== 408 && response.status !== 429) attempt.current = null;
        throw new Error(body.error || "Could not record the ink issue.");
      }
      const receipt: ProductionInkIssueReceipt = body.data;
      if (!receipt?.adjustmentId) throw new Error("The inventory response could not be confirmed.");
      toast({ title: "Ink issued", description: `${receipt.inventoryQuantity} ${receipt.inventoryUnit} deducted. ${Number(receipt.stockAfter)} remaining.` });
      void Promise.all([
        cache.invalidateQueries({ queryKey: ["production-ink-options"] }),
        cache.invalidateQueries({ queryKey: ["/api/materials"] }),
        cache.invalidateQueries({ queryKey: ["/api/materials/low-stock"] }),
      ]);
      close();
    } catch (failure) {
      setUncertain(Boolean(attempt.current));
      setHoldOpen(Boolean(attempt.current));
      setError((failure instanceof Error ? failure.message : "The inventory movement could not be confirmed.")
        + (attempt.current ? " Retry this request to avoid a duplicate deduction." : ""));
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  return <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl"
    onEscapeKeyDown={event => { if (pending || uncertain) event.preventDefault(); }}
    onInteractOutside={event => { if (pending || uncertain) event.preventDefault(); }}>
    <DialogHeader>
      <DialogTitle>Log Ink</DialogTitle>
      <DialogDescription>Issue ink from inventory to a printer during production or maintenance.</DialogDescription>
    </DialogHeader>
    <form onSubmit={event => { event.preventDefault(); void submit(); }} className="space-y-4">
      {options.isError && <div role="alert" className="flex items-center justify-between gap-2 text-sm text-destructive">
        {options.error.message}<Button type="button" variant="outline" size="sm" onClick={() => void options.refetch()}>Retry</Button>
      </div>}
      {options.data && !machines.length && <p className="text-sm text-muted-foreground">Configure a machine for this station in Production Settings.</p>}
      {options.data && !options.data.materials.length && <p className="text-sm text-muted-foreground">
        Add an active ink SKU in Materials. For new Materials, set the category to Ink and use the Liquid or Each form.
      </p>}
      <fieldset disabled={pending || uncertain || options.isLoading} className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor="ink-machine">Printer / machine</Label>
          <select id="ink-machine" value={machine} onChange={event => setMachineChoice(event.target.value)} className={selectClass} required>
            <option value="">Select machine</option>{machines.map(item => <option key={item}>{item}</option>)}
          </select>
        </div>
        <div className="space-y-1">
          <Label htmlFor="ink-action">Action</Label>
          <select id="ink-action" value={action} onChange={event => setAction(event.target.value === "ink_refill" ? "ink_refill" : "cartridge_replacement")} className={selectClass}>
            <option value="cartridge_replacement">Cartridge Replacement</option><option value="ink_refill">Ink Refill</option>
          </select>
        </div>
        <div className="space-y-1 sm:col-span-2">
          <Label htmlFor="ink-material">Ink Material / SKU</Label>
          <select id="ink-material" value={materialId} onChange={event => {
            const next = options.data?.materials.find(item => item.id === event.target.value);
            setMaterialId(event.target.value);
            setColor(next?.color ?? "");
            setQuantity(next?.units?.container || next?.units?.unit === "each" ? "1" : "");
            setUnit(next?.units?.container ? "purchase" : "inventory");
          }} className={selectClass} required>
            <option value="">Select ink</option>
            {options.data?.materials.map(item => <option key={item.id} value={item.id} disabled={!item.units}>
              {item.name} ({item.sku}){item.units ? "" : " · Configure inventory units"}
            </option>)}
          </select>
        </div>
        <div className="space-y-1">
          <Label htmlFor="ink-color">Color or channel</Label>
          <Input id="ink-color" className="h-11" value={color} onChange={event => setColor(event.target.value)} maxLength={100} required />
        </div>
        <div className="space-y-1">
          <Label htmlFor="ink-lot">Lot or batch (optional)</Label>
          <Input id="ink-lot" className="h-11" value={lot} onChange={event => setLot(event.target.value)} maxLength={120} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="ink-quantity">Quantity</Label>
          <Input id="ink-quantity" type="number" inputMode="decimal" className="h-11" value={quantity}
            onChange={event => setQuantity(event.target.value)} min={unit === "purchase" || material?.units?.unit === "each" ? 1 : 0.000001}
            step={unit === "purchase" || material?.units?.unit === "each" ? 1 : 0.000001} required />
        </div>
        <div className="space-y-1">
          <Label htmlFor="ink-unit">Unit</Label>
          <select id="ink-unit" value={unit} className={selectClass} disabled={!material?.units}
            onChange={event => setUnit(event.target.value === "purchase" ? "purchase" : "inventory")}>
            <option value="inventory">{material?.units?.unit === "milliliter" ? "Milliliters (mL)" : material?.units?.unit === "each" ? "Each" : "Inventory unit"}</option>
            {material?.units?.container && <option value="purchase">Purchase unit ({material.units.container.unit})</option>}
          </select>
        </div>
        {material?.units && <p className="text-sm text-muted-foreground sm:col-span-2">
          {toDeduct !== null ? `Deduct ${toDeduct} ${material.units.unit} from stock.` : "Enter a valid quantity for the selected unit."}
          {" "}Recorded stock {Number(material.stock)} {material.units.unit}.
        </p>}
        <div className="space-y-1 sm:col-span-2">
          <Label htmlFor="ink-notes">Notes (optional)</Label>
          <Textarea id="ink-notes" value={notes} onChange={event => setNotes(event.target.value)} maxLength={800} />
        </div>
      </fieldset>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <DialogFooter>
        <Button type="button" variant="outline" disabled={pending} onClick={() => {
          if (!uncertain || window.confirm("The stock deduction is unconfirmed. Check inventory history before recording this ink again. Close this form?")) close();
        }}>Close</Button>
        <Button type="submit" className="min-h-11" disabled={pending || (!uncertain && (!machine || !color.trim() || toDeduct === null))}>
          {pending ? "Recording…" : uncertain ? "Retry same issue" : "Issue Ink"}
        </Button>
      </DialogFooter>
    </form>
  </DialogContent>;
}
