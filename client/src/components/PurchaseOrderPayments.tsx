import { useRef, useState, type FormEvent } from "react";
import { format } from "date-fns";
import { useQueryClient } from "@tanstack/react-query";
import { purchaseOrderPaymentsPath, purchaseOrderRequest } from "@/hooks/usePurchaseOrders";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { purchasePaymentMethodLabel, purchasePaymentMethods } from "@shared/purchaseOrderWorkflow";
import {
  recordPurchaseOrderPaymentSchema, voidPurchaseOrderPaymentSchema,
  type PurchaseOrderPaymentEntry, type PurchaseOrderPaymentHistory,
} from "@shared/purchaseOrderPayments";

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const paymentStatuses = { unpaid: "Unpaid", partially_paid: "Partially Paid", paid: "Paid" } as const;

export function PurchaseOrderPaymentHistoryPanel({ history, canManage, onVoid }: {
  history: PurchaseOrderPaymentHistory;
  canManage: boolean;
  onVoid: (entry: PurchaseOrderPaymentEntry) => void;
}) {
  const balance = history.balance === null ? null : Number(history.balance);
  return <div className="space-y-3">
    <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-sm">
      {history.status && <Badge variant="outline">{paymentStatuses[history.status]}</Badge>}
      {history.totalPayable !== null && <span>Total payable <strong>{usd.format(Number(history.totalPayable))}</strong></span>}
      <span>Total paid <strong>{usd.format(Number(history.totalPaid))}</strong></span>
      {balance === null ? <span className="text-muted-foreground">Balance pending final vendor costs</span>
        : <span>{balance < 0 ? "Amount overpaid" : "Remaining balance"} <strong>{usd.format(Math.abs(balance))}</strong></span>}
    </div>
    <p className="text-sm text-muted-foreground">Recorded in PrintersHero. QuickBooks synchronization and bank clearance are unverified.</p>
    {history.entries.length === 0 ? <p className="text-sm text-muted-foreground">No payments recorded.</p>
      : <ul className="divide-y rounded-md border">
        {history.entries.map(entry => <li key={entry.id} className="p-3 text-sm">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <strong>{usd.format(Number(entry.amount))}</strong>
            <time dateTime={entry.paymentDate}>{entry.paymentDate}</time>
            <span>{purchasePaymentMethodLabel(entry.method)}</span>
            {entry.reference && <span className="break-all">{entry.method === "check" ? "Check " : "Reference "}{entry.reference}</span>}
            <span className="text-muted-foreground">Recorded by {entry.recordedBy ?? "Staff"}</span>
            {entry.voidedAt ? <Badge variant="outline">Voided</Badge>
              : canManage && <Button type="button" size="sm" variant="outline" onClick={() => onVoid(entry)}>Void entry</Button>}
          </div>
          {entry.notes && <p className="mt-1 whitespace-pre-wrap break-words text-muted-foreground">{entry.notes}</p>}
          {entry.voidedAt && <p className="mt-1 break-words text-muted-foreground">
            Voided by {entry.voidedBy ?? "Staff"} on <time dateTime={entry.voidedAt}>{new Date(entry.voidedAt).toLocaleString()}</time>
            {entry.voidReason && <> · {entry.voidReason}</>}
          </p>}
        </li>)}
      </ul>}
  </div>;
}

export function PurchaseOrderPaymentDialog({ poId, method, balance, entry, onClose }: {
  poId: string;
  method: string | null;
  balance: string | null;
  entry?: PurchaseOrderPaymentEntry;
  onClose: () => void;
}) {
  const cache = useQueryClient();
  const [requestId] = useState(() => crypto.randomUUID());
  const [paymentMethod, setPaymentMethod] = useState<string>(purchasePaymentMethods.find(item => item.id === method)?.id ?? "");
  const submitting = useRef(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    const form = new FormData(event.currentTarget);
    const input = entry ? voidPurchaseOrderPaymentSchema.safeParse({ reason: form.get("reason") })
      : recordPurchaseOrderPaymentSchema.safeParse({
        requestId, method: paymentMethod, amount: form.get("amount"), paymentDate: form.get("paymentDate"),
        reference: form.get("reference"), notes: form.get("notes"),
      });
    if (!input.success) {
      setError(input.error.issues[0].message);
      return;
    }
    submitting.current = true;
    setSaving(true);
    setError("");
    try {
      const path = purchaseOrderPaymentsPath(poId);
      await purchaseOrderRequest<PurchaseOrderPaymentEntry>(entry ? path + "/" + encodeURIComponent(entry.id) + "/void" : path, input.data);
      await cache.invalidateQueries({ queryKey: ["/api/purchase-orders", poId] });
      onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not confirm this payment entry.");
      void cache.invalidateQueries({ queryKey: ["/api/purchase-orders", poId, "payments"] });
    } finally {
      submitting.current = false;
      setSaving(false);
    }
  }

  return <Dialog open onOpenChange={open => { if (!open && !submitting.current) onClose(); }}>
    <DialogContent className="max-h-[90dvh] overflow-y-auto">
      <DialogHeader>
        <DialogTitle>{entry ? "Void vendor payment entry" : "Record vendor payment"}</DialogTitle>
        <DialogDescription>{entry
          ? "Remove this entry from the total while keeping its history. Enter a replacement if the payment details need correction."
          : "Record a payment already made to the vendor. This entry will appear in PrintersHero only."}</DialogDescription>
      </DialogHeader>
      <form onSubmit={save} className="space-y-3">
        <fieldset disabled={saving} className="space-y-3">
          {entry ? <>
            <p className="text-sm font-medium">{usd.format(Number(entry.amount))} · {purchasePaymentMethodLabel(entry.method)} · {entry.paymentDate}</p>
            <label className="grid gap-1 text-sm">Reason for voiding<Textarea name="reason" maxLength={1000} rows={2} required /></label>
          </> : <>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="grid gap-1 text-sm">Amount (USD)
                <Input name="amount" type="number" min="0.01" max="99999999.99" step="0.01" required
                  defaultValue={balance && Number(balance) > 0 ? balance : ""} />
              </label>
              <label className="grid gap-1 text-sm">Payment date
                <Input type="date" name="paymentDate" defaultValue={format(new Date(), "yyyy-MM-dd")} required />
              </label>
            </div>
            <label className="grid gap-1 text-sm">Payment method
              <select className="h-9 rounded-md border border-input bg-background px-2" value={paymentMethod}
                onChange={event => setPaymentMethod(event.target.value)} required>
                <option value="">Select a method</option>
                {purchasePaymentMethods.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
              </select>
            </label>
            <label className="grid gap-1 text-sm">{paymentMethod === "check" ? "Check number" : "Transaction or reference number"}
              <Input name="reference" maxLength={150} required={paymentMethod === "check"} />
            </label>
            <label className="grid gap-1 text-sm">Notes (optional)<Textarea name="notes" maxLength={1000} rows={2} /></label>
          </>}
        </fieldset>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button type="submit" variant={entry ? "destructive" : "default"} disabled={saving}>
            {saving ? "Saving…" : entry ? "Void entry" : "Record Payment"}
          </Button>
        </div>
      </form>
    </DialogContent>
  </Dialog>;
}
