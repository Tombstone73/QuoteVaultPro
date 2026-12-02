import { useId, useRef, useState, type FormEvent } from "react";
import { format } from "date-fns";
import { useAuth } from "@/hooks/useAuth";
import type { PurchaseOrder } from "@/hooks/usePurchaseOrders";
import { openAuthenticatedPdfPreview } from "@/lib/authenticatedPdfPreview";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { PurchaseOrderPaymentHistory } from "@shared/purchaseOrderPayments";
import { formatScaledDecimal, scaledDecimal } from "@shared/purchaseOrderWorkflow";
import { vendorCheckAlignmentSchema, vendorCheckMaxDownMm, vendorCheckOffsetLimitMm, vendorCheckSchema, type VendorCheckAlignment } from "@shared/vendorCheck";

const DEFAULT_ALIGNMENT = { horizontalMm: 0, verticalMm: 0 };

function readAlignment(key: string | null): VendorCheckAlignment {
  if (key) {
    try {
      const alignment = vendorCheckAlignmentSchema.safeParse(JSON.parse(localStorage.getItem(key) ?? "null"));
      if (alignment.success) return alignment.data;
    } catch { /* The print dialog works when local storage is unavailable. */ }
  }
  return DEFAULT_ALIGNMENT;
}

function checkAmountDefault(po: PurchaseOrder, history?: PurchaseOrderPaymentHistory) {
  if (history?.balance != null) {
    return Number(history.balance) > 0
      ? { amount: history.balance, hint: "Based on finalized vendor costs less recorded payments." }
      : { amount: "", hint: "The recorded payments cover finalized costs. Enter the amount for this check." };
  }
  if (po.status !== "draft" && !history) {
    return { amount: "", hint: "Payment History is unavailable. Enter the amount for this check." };
  }
  const estimate = scaledDecimal(po.grandTotal, 2) - scaledDecimal(history?.totalPaid ?? "0", 2);
  return {
    amount: estimate > 0n ? formatScaledDecimal(estimate, 2) : "",
    hint: "Final payable costs are unavailable. The estimate uses the saved PO total less any recorded payments.",
  };
}

export function PurchaseOrderCheckDialog({ po, organizationId, history, onClose }: {
  po: PurchaseOrder;
  organizationId?: string | null;
  history?: PurchaseOrderPaymentHistory;
  onClose: () => void;
}) {
  const { user } = useAuth();
  const amountHintId = useId();
  const storageKey = user?.id && organizationId
    ? ["titanos:vendor-check:alignment:v1", encodeURIComponent(user.id), encodeURIComponent(organizationId)].join(":") : null;
  const [alignment] = useState(() => readAlignment(storageKey));
  const [defaults] = useState(() => checkAmountDefault(po, history));
  const [pending, setPending] = useState(false);
  const submitting = useRef(false);
  const [error, setError] = useState("");

  async function generate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    const form = new FormData(event.currentTarget);
    const mode = ((event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null)?.value;
    const parsed = vendorCheckSchema.safeParse({
      payee: form.get("payee"), amount: form.get("amount"), date: form.get("date"), memo: form.get("memo"),
      horizontalMm: Number(form.get("horizontalMm")), verticalMm: Number(form.get("verticalMm")), testPrint: mode === "test",
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0].message);
      return;
    }
    submitting.current = true;
    setPending(true);
    setError("");
    try {
      await openAuthenticatedPdfPreview("/api/purchase-orders/" + encodeURIComponent(po.id) + "/check-pdf", {
        postJson: parsed.data, requestPrint: mode === "print" || mode === "test",
      });
      if (storageKey) {
        try {
          const { horizontalMm, verticalMm } = parsed.data;
          localStorage.setItem(storageKey, JSON.stringify({ horizontalMm, verticalMm }));
        } catch { /* The PDF is already open. */ }
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not open the check PDF.");
    } finally {
      submitting.current = false;
      setPending(false);
    }
  }

  return <Dialog open onOpenChange={open => { if (!open && !submitting.current) onClose(); }}>
    <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
      <DialogHeader>
        <DialogTitle>Print Vendor Check</DialogTitle>
        <DialogDescription>Print on US Letter top-check voucher stock. Payment recording is a separate action.</DialogDescription>
      </DialogHeader>
      <form onSubmit={generate} className="space-y-4">
        <fieldset disabled={pending} className="space-y-3">
          <label className="grid gap-1 text-sm">Payee<Input name="payee" defaultValue={po.vendor?.name ?? ""} maxLength={160} required /></label>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="grid gap-1 text-sm">Date
              <Input name="date" type="date" defaultValue={format(new Date(), "yyyy-MM-dd")} required />
            </label>
            <label className="grid gap-1 text-sm">Amount (USD)
              <Input name="amount" type="number" min="0.01" max="99999999.99" step="0.01" defaultValue={defaults.amount}
                aria-describedby={amountHintId} required />
            </label>
          </div>
          <p id={amountHintId} className="text-sm text-muted-foreground">{defaults.hint}</p>
          <label className="grid gap-1 text-sm">Memo (optional)<Input name="memo" defaultValue={po.poNumber} maxLength={160} /></label>
          <details className="rounded-md border p-3 text-sm">
            <summary className="cursor-pointer font-medium">Print alignment</summary>
            <div className="mt-2 grid gap-3 sm:grid-cols-2">
              <label className="grid gap-1">Horizontal (mm)
                <Input name="horizontalMm" type="number" min={-vendorCheckOffsetLimitMm} max={vendorCheckOffsetLimitMm}
                  step="0.1" defaultValue={alignment.horizontalMm} />
              </label>
              <label className="grid gap-1">Vertical (mm)
                <Input name="verticalMm" type="number" min={-vendorCheckOffsetLimitMm} max={vendorCheckMaxDownMm}
                  step="0.1" defaultValue={alignment.verticalMm} />
              </label>
            </div>
            <p className="mt-2 text-muted-foreground">Positive offsets move the text right or down.</p>
          </details>
        </fieldset>
        <p className="text-sm text-muted-foreground">Use Letter, portrait, and Actual size (100%). Test on ordinary paper first. Use the PDF viewer’s Print button if the print dialog doesn’t open.</p>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="submit" value="preview" variant="outline" disabled={pending}>Preview Check</Button>
          <Button type="submit" value="test" variant="outline" disabled={pending}>Test Print</Button>
          <Button type="submit" value="print" disabled={pending}>Print Check</Button>
        </div>
      </form>
    </DialogContent>
  </Dialog>;
}
