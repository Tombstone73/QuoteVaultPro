import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useForm } from "react-hook-form";
import { useReceivePurchaseOrder, PurchaseOrder } from "@/hooks/usePurchaseOrders";
import { useToast } from "@/hooks/use-toast";
import { useState } from "react";
import { purchasePaymentMethodLabel, purchasePaymentTermsLabel } from "@shared/purchaseOrderWorkflow";

interface Props { open: boolean; onOpenChange: (o:boolean)=>void; purchaseOrder: PurchaseOrder; }
const localDate = () => { const d=new Date(); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; };

export function ReceivePurchaseOrderItemsForm({ open, onOpenChange, purchaseOrder }: Props) {
  const { toast } = useToast();
  const receiveMutation = useReceivePurchaseOrder(purchaseOrder.id);
  const [version] = useState(purchaseOrder.version);
  const [lines] = useState(() => purchaseOrder.lineItems.filter(line => Number(line.quantityReceived) < Number(line.quantityOrdered)));
  const landed = purchaseOrder.expectedLandedCosts;
  const landedByLine = new Map(landed?.error ? [] : landed?.lines.map(line => [purchaseOrder.lineItems[line.index].id, line]));
  const form = useForm<{ receivedDate:string; items: { lineItemId: string; quantityToReceive: number; }[] }>({
    defaultValues: {
      receivedDate: localDate(),
      items: lines.map(li => ({ lineItemId: li.id, quantityToReceive: 0 }))
    }
  });

  async function onSubmit(values: { receivedDate:string; items: { lineItemId: string; quantityToReceive: number; }[] }) {
    try {
      const filtered = values.items.filter(i => i.quantityToReceive > 0);
      if (filtered.length === 0) {
        toast({ title: "No quantities entered", variant: "destructive" });
        return;
      }
      await receiveMutation.mutateAsync({ expectedVersion: version, items: filtered.map(item=>({...item,receivedDate:new Date(`${values.receivedDate}T12:00:00.000Z`)})) });
      onOpenChange(false);
    } catch (e:any) {
      toast({ title: "Error", description: e.message, variant: "destructive" });
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>Receive Items</DialogTitle>
          <DialogDescription>Record received quantities for PO {purchaseOrder.poNumber}.</DialogDescription>
        </DialogHeader>
        <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
          <label className="block space-y-1 text-sm">Effective received date
            <Input type="date" aria-label="Effective received date" {...form.register('receivedDate',{required:true})} />
          </label>
          <p className="text-xs text-muted-foreground">The entry time and staff member are recorded separately in PO history.</p>
          <p className="text-sm text-muted-foreground">{purchasePaymentTermsLabel(purchaseOrder.paymentTerms)} · {purchasePaymentMethodLabel(purchaseOrder.paymentMethod)}</p>
          {purchaseOrder.paymentInstructions && <p className="break-words text-sm">{purchaseOrder.paymentInstructions}</p>}
          <div className="space-y-3 max-h-80 overflow-auto pr-1 text-xs">
            {lines.map((li, index) => {
              const ordered = parseFloat(li.quantityOrdered);
              const received = parseFloat(li.quantityReceived);
              const remaining = ordered - received;
              const expected = landedByLine.get(li.id);
              if (remaining <= 0) return null;
              return (
                <div key={li.id} className="border rounded p-3 flex flex-col gap-2">
                  <div className="flex justify-between">
                    <span className="font-medium">{li.description}</span>
                    <span>{received.toFixed(2)} / {ordered.toFixed(2)}</span>
                  </div>
                  {expected?.purchaseUnitCost && Number(expected.amount) > 0 && (
                    <p className="text-muted-foreground">Expected landed cost for review · ${expected.purchaseUnitCost} per purchase unit</p>
                  )}
                  <div className="flex items-center gap-2">
                    <label className="text-xs">Receive Qty</label>
                    <Input type="number" min="0" max={remaining.toFixed(2)} step="0.01" className="h-8" aria-label={"Receive quantity for " + li.description}
                      {...form.register(`items.${index}.quantityToReceive` as const, { valueAsNumber: true })} />
                    <span className="text-muted-foreground text-xs">Remaining: {remaining.toFixed(2)}</span>
                  </div>
                </div>
              );
            })}
          </div>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={()=> onOpenChange(false)}>Cancel</Button>
            <Button type="submit" disabled={receiveMutation.isPending}>Receive</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
