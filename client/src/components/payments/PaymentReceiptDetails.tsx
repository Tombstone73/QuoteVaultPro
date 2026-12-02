import { WorkspaceLink } from "@/contexts/WorkspaceContext";
import { NewWorkspaceLink } from "@/features/workspaces/WorkspaceLinkActions";
import { ROUTES } from "@/config/routes";
import type { PaymentReceipt } from "@shared/paymentReceiptHistory";

const money = (cents: number) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100);

/** Same read-only allocation disclosure in customer and global payment history. */
export function PaymentReceiptDetails({ receipt, expanded = false }: { receipt: PaymentReceipt; expanded?: boolean }) {
  const InvoiceLink = expanded ? NewWorkspaceLink : WorkspaceLink;
  const invoiceCount = new Set(receipt.allocations.map(row => row.invoiceId)).size;
  const summary = <>{invoiceCount} invoice {invoiceCount === 1 ? "allocation" : "allocations"} · {money(receipt.allocatedCents)} allocated{receipt.refundedCents > 0 ? ` · ${money(receipt.refundedCents)} refunded` : ""}</>;
  const voidedCents = receipt.allocations.reduce((total, row) =>
    row.status === "voided" || row.status === "reversed" ? total + row.amountCents : total, 0);
  const details = <div className="mt-1 space-y-2 rounded border border-border bg-muted/30 p-2">
      <p>Unapplied: {receipt.unappliedCents === null ? "Requires review" : money(receipt.unappliedCents)}{receipt.refundedCents > 0 ? ` · Refund entries: ${money(receipt.refundedCents)}` : ""}</p>
      {voidedCents > 0 && <p>Voided or reversed amount: {money(voidedCents)}</p>}
      {receipt.amountCents > receipt.retainedCents && <p>Returned change: {money(receipt.amountCents - receipt.retainedCents)} · Retained: {money(receipt.retainedCents)}</p>}
      {receipt.linkageWarning && <p role="note" className="font-medium">Review: {receipt.linkageWarning}</p>}
      {receipt.provider === "customer_credit" && <p>Applied from the customer credit balance.</p>}
      <ul className="max-h-56 space-y-1 overflow-auto" aria-label="Invoice allocations">
        {receipt.allocations.map(allocation => <li key={allocation.paymentId} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-b border-border/60 pb-1 last:border-0">
          <InvoiceLink className="rounded text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" to={ROUTES.invoices.detail(allocation.invoiceId)}>Invoice {allocation.invoiceNumber}</InvoiceLink>
          <span>{money(allocation.amountCents)} · {allocation.status.replace(/_/g, " ")}</span>
          {allocation.reference && allocation.reference !== receipt.reference && <span className="w-full break-all text-muted-foreground">Reference: {allocation.reference}</span>}
        </li>)}
      </ul>
      {!receipt.allocations.length && <p>No invoice allocations.</p>}
      <p className="break-all text-muted-foreground">{receipt.batchId ? "Receipt" : receipt.creditId ? "Customer advance" : "Payment"} ID: {receipt.batchId || receipt.creditId || receipt.paymentId}</p>
      {!receipt.batchId && !receipt.creditId && <p className="text-muted-foreground">{receipt.allocations.some(row => row.originalPaymentId) ? "Refunds linked to the original payment." : "Shown separately; no verified shared receipt identity."}</p>}
    </div>;

  if (expanded) return <section aria-label="Receipt allocations">
    <h5 className="font-medium">{summary}</h5>
    {details}
  </section>;

  return <details className="mt-1 min-w-48 max-w-xl text-xs text-foreground" onClick={event => event.stopPropagation()}>
    <summary className="cursor-pointer rounded py-1 text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
      {summary}
    </summary>
    {details}
  </details>;
}
