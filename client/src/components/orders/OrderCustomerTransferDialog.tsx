import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ORDER_CUSTOMER_TRANSFER_STALE, type OrderCustomerTransferPreview, type OrderCustomerTransferResult } from "@shared/orderCustomerTransfer";
import { WorkspaceLink } from "@/contexts/WorkspaceContext";
import { CustomerSelect } from "@/components/CustomerSelect";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { apiFetch } from "@/lib/queryClient";
import { invalidateOrderOperationalQueries } from "@/hooks/useOrders";

class TransferRequestError extends Error {
  constructor(message: string, readonly code?: string) { super(message); }
}

async function post<T>(url: string, body: object, signal?: AbortSignal): Promise<T> {
  const response = await apiFetch(url, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal,
  });
  const result = await response.json() as { data?: T; message?: string; code?: string };
  if (!response.ok || !result.data) throw new TransferRequestError(result.message || "Unable to complete the Order transfer.", result.code);
  return result.data;
}

export function OrderCustomerTransferDialog({
  orderId, currentCustomer, initialCustomerId, hasOtherOrderEdits, lineItemAlreadySaved, onClose, onTransferred,
}: {
  orderId: string; currentCustomer: string; initialCustomerId?: string | null;
  hasOtherOrderEdits?: boolean; lineItemAlreadySaved?: boolean;
  onClose: () => void; onTransferred: () => void;
}) {
  const queryClient = useQueryClient();
  const [customerId, setCustomerId] = useState(initialCustomerId ?? null);
  const [reason, setReason] = useState("");
  const [result, setResult] = useState<OrderCustomerTransferResult | null>(null);
  const request = useRef<{ key: string; review: string; requestId: string } | null>(null);
  const submitting = useRef(false);
  const endpoint = `/api/orders/${encodeURIComponent(orderId)}/customer-transfer`;
  const reviewQuery = useQuery({
    queryKey: ["order-customer-transfer", orderId, customerId],
    queryFn: ({ signal }) => post<OrderCustomerTransferPreview>(endpoint + "/preview", { customerId }, signal),
    enabled: Boolean(customerId) && !result, retry: false, gcTime: 0,
  });
  const preview = reviewQuery.data;
  const transfer = useMutation<OrderCustomerTransferResult, TransferRequestError>({
    mutationFn: async () => {
      if (!preview || !customerId) throw new Error("Review a destination Customer first.");
      const key = JSON.stringify([preview.review, reason.trim()]);
      if (request.current?.key !== key) request.current = { key, review: preview.review, requestId: crypto.randomUUID() };
      return post<OrderCustomerTransferResult>(endpoint, { customerId, review: preview.review, reason, confirmed: true,
        requestId: request.current.requestId });
    },
    onSuccess: async saved => {
      setResult(saved);
      onTransferred();
      invalidateOrderOperationalQueries(queryClient, orderId);
      const affectedCustomers = [saved.customerId, saved.previousCustomerId].filter(id => id != null);
      const keys = [
        ["invoices"], ["billing-ownership-review"], ["customers"], ["/api/customers"], ["/api/quotes"], ["quotes"],
        ...affectedCustomers.flatMap(id => [
          [`/api/customers/${id}`], [`/api/customers/${id}/transactions`], ["/api/customers", id, "contacts"],
        ]),
      ];
      await Promise.all(keys.map(queryKey => queryClient.invalidateQueries({ queryKey })));
    },
  });

  const staleReview = transfer.error?.code === ORDER_CUSTOMER_TRANSFER_STALE && request.current?.review === preview?.review;
  const confirmTransfer = async () => {
    if (submitting.current || staleReview) return;
    submitting.current = true;
    try {
      await transfer.mutateAsync();
    } catch {
      // The mutation exposes the error beside the preserved review and reason.
    } finally {
      submitting.current = false;
    }
  };

  return <Dialog open onOpenChange={open => { if (!open && !submitting.current) onClose(); }}>
    <DialogContent className="max-h-[90dvh] max-w-xl overflow-y-auto">
      <DialogHeader>
        <DialogTitle>Transfer Order to Another Customer</DialogTitle>
        <DialogDescription>Review the affected records and enter a reason to confirm the change.</DialogDescription>
      </DialogHeader>
      {hasOtherOrderEdits && <p className="text-sm text-muted-foreground">Your other edits stay pending. Save them separately after the Customer update.</p>}
      {lineItemAlreadySaved && <p className="text-sm text-muted-foreground">The line item was saved before the header required review.</p>}
      {result ? <div className="space-y-3 text-sm" role="status">
        <p className="font-medium">Customer updated</p>
        <p>Order #{preview?.orderNumber}{result.invoices.length === 1 ? " and its associated Invoice now belong" :
          result.invoices.length > 1 ? " and its associated Invoices now belong" : " now belongs"} to {preview?.newCustomer.name}.</p>
        {result.invoices.filter(invoice => invoice.reapprove || invoice.resend || invoice.quickBooksReview).map(invoice =>
          <div key={invoice.id} className="rounded-md border p-2">
            <WorkspaceLink className="font-medium underline" to={`/invoices/${invoice.id}`}>Invoice {invoice.number}</WorkspaceLink>
            {invoice.quickBooksReview && <p>Correct the customer in QuickBooks and acknowledge the ownership review on the Invoice.</p>}
            {invoice.reapprove && <p>Accounting reapproval is required.</p>}
            {invoice.resend && <p>Review and resend the corrected Invoice to the new Customer.</p>}
          </div>)}
        {result.notes.map(note => <p key={note}>{note}</p>)}
      </div> : <div className="space-y-3 text-sm">
        <p><span className="font-medium">Current billing owner</span> {preview?.currentCustomer.name || currentCustomer}</p>
        <CustomerSelect value={customerId} label="New Customer" autoFocus={false} disabled={transfer.isPending}
          onChange={id => { if (!submitting.current) { transfer.reset(); setCustomerId(id); } }} />
        {customerId && reviewQuery.isFetching && <p role="status">Reviewing Order and associated records…</p>}
        {reviewQuery.error && <p role="alert">{reviewQuery.error.message}</p>}
        {preview && <>
          <p className="font-medium">Order {preview.orderNumber} → {preview.newCustomer.name}</p>
          {preview.invoices.length > 0 && <ul className="space-y-1">
            {preview.invoices.map(invoice => <li key={invoice.id}>
              <WorkspaceLink className="font-medium underline" to={`/invoices/${invoice.id}`}>Invoice {invoice.number}</WorkspaceLink>
              {invoice.quickBooksReview ? " · QuickBooks review" : ""}{invoice.reapprove ? " · reapproval" : ""}{invoice.resend ? " · resend" : ""}
            </li>)}
          </ul>}
          {preview.blockers.length > 0 && <ul className="space-y-2 rounded-md border border-destructive p-3" role="alert">
            {preview.blockers.map(blocker => <li key={blocker.message}>{blocker.message}{" "}
              {blocker.href && <WorkspaceLink className="underline" to={blocker.href}>Open record</WorkspaceLink>}</li>)}
          </ul>}
          {preview.notes.map(note => <p className="text-muted-foreground" key={note}>{note}</p>)}
        </>}
        <label className="grid gap-1 font-medium">Correction reason
          <Textarea disabled={transfer.isPending} value={reason} maxLength={2000} onChange={event => setReason(event.target.value)} />
        </label>
        {transfer.error && <p role="alert" className="text-destructive">{transfer.error.message}</p>}
      </div>}
      <DialogFooter>
        <Button type="button" variant="outline" disabled={transfer.isPending} onClick={() => { if (!submitting.current) onClose(); }}>{result ? "Done" : "Cancel"}</Button>
        {!result && <>
          {(reviewQuery.isError || transfer.isError) && <Button type="button" variant="outline" disabled={reviewQuery.isFetching || transfer.isPending}
            onClick={() => void reviewQuery.refetch()}>Review again</Button>}
          <Button type="button" aria-busy={transfer.isPending}
            disabled={!preview || Boolean(preview.blockers.length) || !reason.trim() || staleReview || reviewQuery.isFetching || transfer.isPending}
            onClick={() => void confirmTransfer()}>{transfer.isPending ? "Transferring…" : "Transfer Order"}</Button>
        </>}
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
