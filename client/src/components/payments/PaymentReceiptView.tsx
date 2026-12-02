import { useQuery } from "@tanstack/react-query";
import { formatRecordedPaymentMethod } from "@shared/paymentMethodCatalog";
import type { PaymentReceipt } from "@shared/paymentReceiptHistory";
import { PaymentReceiptDetails } from "@/components/payments/PaymentReceiptDetails";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ROUTES } from "@/config/routes";
import { NewWorkspaceLink } from "@/features/workspaces/WorkspaceLinkActions";
import { apiFetch } from "@/lib/queryClient";

type ReceiptData = { receipt: PaymentReceipt; timezone: string };

function receiptTitle(receipt: PaymentReceipt) {
  if (receipt.provider === "customer_credit") return "Customer credit application";
  const check = receipt.method === "check" && receipt.reference ? "Check #" + receipt.reference : null;
  const method = check || formatRecordedPaymentMethod(receipt.method);
  return receipt.creditId ? "Customer advance · " + method : method;
}

export function PaymentReceiptView({ receiptId, invoiceId }: { receiptId: string; invoiceId?: string }) {
  const query = useQuery<ReceiptData | null>({
    queryKey: ["payments", "receipt", receiptId, invoiceId ?? null],
    staleTime: 0,
    queryFn: async ({ signal }) => {
      const scope = invoiceId ? "?" + new URLSearchParams({ invoiceId }).toString() : "";
      const response = await apiFetch("/api/payments/receipts/" + encodeURIComponent(receiptId) + scope, { signal });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error("Unable to load the payment receipt.");
      const payload: { success: boolean; data: ReceiptData } = await response.json();
      if (!payload.success) throw new Error("Unable to load the payment receipt.");
      return payload.data;
    },
  });

  if (query.isPending) return <p role="status" className="text-sm text-muted-foreground">Loading payment receipt…</p>;
  if (query.isError) return <div role="alert" className="flex flex-wrap items-center gap-3 text-sm">
    <span>Unable to load the payment receipt.</span>
    <Button type="button" variant="outline" size="sm" onClick={() => query.refetch()}>Retry</Button>
  </div>;
  if (!query.data) return <p role="status" className="text-sm text-muted-foreground">Payment receipt unavailable.</p>;

  const { receipt, timezone } = query.data;
  const date = new Date(receipt.appliedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: timezone });
  const total = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(receipt.amountCents / 100);
  return <div className="min-w-0 space-y-3 text-sm">
    <h4 className="break-words text-base font-semibold">{receiptTitle(receipt)} · {total} total</h4>
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
      <dt className="text-muted-foreground">Customer</dt><dd className="break-words">{receipt.customerName || "—"}</dd>
      <dt className="text-muted-foreground">Payment date</dt><dd>{date}</dd>
      <dt className="text-muted-foreground">Method</dt><dd>{receipt.provider === "customer_credit" ? "Customer credit" : formatRecordedPaymentMethod(receipt.method)}</dd>
      <dt className="text-muted-foreground">Status</dt><dd className="capitalize">{receipt.status.replace(/_/g, " ")}</dd>
      {receipt.reference && <><dt className="text-muted-foreground">Reference</dt><dd className="break-words">{receipt.reference}</dd></>}
      {receipt.notes && <><dt className="text-muted-foreground">Notes</dt><dd className="whitespace-pre-wrap break-words">{receipt.notes}</dd></>}
    </dl>
    <PaymentReceiptDetails receipt={receipt} expanded />
    {invoiceId && <Button asChild variant="outline" size="sm">
      <NewWorkspaceLink to={ROUTES.payments.list + "?" + new URLSearchParams({ receipt: receipt.id }).toString()}>Open in Payments</NewWorkspaceLink>
    </Button>}
  </div>;
}

export function PaymentReceiptDialog({ receiptId, invoiceId, onClose }: {
  receiptId: string;
  invoiceId: string;
  onClose: () => void;
}) {
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
      <DialogHeader>
        <DialogTitle>Payment Receipt</DialogTitle>
        <DialogDescription>Original payment and recorded Invoice allocations.</DialogDescription>
      </DialogHeader>
      <PaymentReceiptView receiptId={receiptId} invoiceId={invoiceId} />
    </DialogContent>
  </Dialog>;
}
