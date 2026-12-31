import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { apiFetch } from "@/lib/queryClient";
import { ROUTES } from "@/config/routes";
import type { QuoteConversionPreview } from "@shared/quoteConversionSelection";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

import { OrderDueDateField } from "@/features/quotes/editor/components/OrderDetailsFields";
import { dateOnlyDeadline, formatOrderDeadline, type OrderDeadline, type OrderDeadlineState } from "@shared/orderDeadline";

const currency = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

export type ConvertQuoteFormValues = {
  selectedLineIds?: string[];
  expectedSourceFingerprint?: string;
  dueDate: string;
  deadlineJson?: OrderDeadlineState | null;
  promisedDate: string;
  priority: string;
  notes: string;
};

type Props = {
  open: boolean;
  quoteId?: string | null;
  onOpenChange: (open: boolean) => void;
  isLoading?: boolean;
  onSubmit: (values: ConvertQuoteFormValues) => void;
  defaultValues?: Partial<ConvertQuoteFormValues>;
  requestedDeadline?: OrderDeadline | null;
};

export function ConvertQuoteToOrderDialog({
  open,
  quoteId,
  onOpenChange,
  isLoading,
  onSubmit,
  defaultValues,
  requestedDeadline,
}: Props) {
  const previewQuery = useQuery<QuoteConversionPreview>({
    queryKey: ["/api/quotes", quoteId, "conversion-preview"],
    enabled: open && Boolean(quoteId),
    refetchOnWindowFocus: false,
    queryFn: async () => {
      const response = await apiFetch(`/api/quotes/${encodeURIComponent(quoteId!)}/conversion-preview`);
      if (!response.ok) throw new Error("The saved quote could not be loaded for conversion.");
      return response.json();
    },
  });
  const preview = previewQuery.data;
  const eligibleIds = preview?.lines.filter(line => line.state === "eligible").map(line => line.id) ?? [];
  const selectionKey = JSON.stringify([quoteId, preview?.sourceFingerprint, eligibleIds]);
  // Store excluded IDs so the current eligible set starts fully selected.
  const [excluded, setExcluded] = useState<{ key: string; ids: string[] }>({ key: "", ids: [] });
  const excludedIds = excluded.key === selectionKey ? excluded.ids : [];
  const selectedLines = preview?.lines.filter(line => line.state === "eligible" && !excludedIds.includes(line.id)) ?? [];
  const allSelected = selectedLines.length > 0 && selectedLines.length === eligibleIds.length;
  const selectedSubtotal = selectedLines.reduce((sum, line) => sum + line.subtotalCents, 0);
  const loadingPreview = Boolean(quoteId) && previewQuery.isFetching;
  const ready = !quoteId || Boolean(!loadingPreview && !previewQuery.isError && preview && selectedLines.length && !preview.blockReason
    && (!preview.splitBlockReason || allSelected));
  const changeGroup = (groupId: string, checked: boolean) => {
    const members = preview?.lines.filter(line => line.groupId === groupId && line.state === "eligible").map(line => line.id) ?? [];
    const remaining = excludedIds.filter(id => !members.includes(id));
    setExcluded({ key: selectionKey, ids: checked ? remaining : [...remaining, ...members] });
  };
  const close = (next: boolean) => {
    if (isLoading) return;
    if (!next) setExcluded({ key: "", ids: [] });
    onOpenChange(next);
  };

  const [deadline, setDeadline] = useState<OrderDeadline | null>(null);
  const [dueDate, setDueDate] = useState(defaultValues?.dueDate || "");
  const [promisedDate, setPromisedDate] = useState(defaultValues?.promisedDate || "");
  const [priority, setPriority] = useState(defaultValues?.priority || "normal");
  const [notes, setNotes] = useState(defaultValues?.notes || "");

  useEffect(() => {
    if (open) {
      setDueDate(defaultValues?.dueDate || "");
      setDeadline(defaultValues?.dueDate ? dateOnlyDeadline(defaultValues.dueDate) : null);
      setPromisedDate(defaultValues?.promisedDate || "");
      setPriority(defaultValues?.priority || "normal");
      setNotes(defaultValues?.notes || "");
    }
  }, [open, defaultValues?.dueDate, defaultValues?.promisedDate, defaultValues?.priority, defaultValues?.notes]);

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Convert Quote to Order</DialogTitle>
          <DialogDescription>
            {preview?.complete ? "This quote has already been converted." : "Create one order from the selected whole lines."}
          </DialogDescription>
        </DialogHeader>
        {quoteId && (
          <section aria-label="Quote lines for conversion" className="space-y-3">
            {loadingPreview && <p role="status" className="text-sm">Loading saved quote lines…</p>}
            {previewQuery.isError && <p role="alert" className="text-sm">
              The saved quote could not be loaded.{" "}
              <Button variant="outline" size="sm" onClick={() => void previewQuery.refetch()}>Retry</Button>
            </p>}
            {preview && !previewQuery.isError && <>
              {preview.blockReason && <p className="text-sm" role="status">{preview.blockReason}</p>}
              {!preview.blockReason && preview.splitBlockReason && !preview.complete && <p className="text-sm">{preview.splitBlockReason}</p>}
              {eligibleIds.length > 0 && (
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={allSelected} disabled={isLoading || Boolean(preview.splitBlockReason)}
                    onChange={event => setExcluded({ key: selectionKey, ids: event.target.checked ? [] : eligibleIds })} />
                  Select all eligible lines
                </label>
              )}
              <ul className="divide-y rounded border">
                {preview.lines.map(line => (
                  <li data-bulk-selected={line.state === "eligible" && !excludedIds.includes(line.id)} key={line.id} className="flex flex-wrap items-start gap-x-3 gap-y-1 px-3 py-2 text-sm">
                    <label className="flex min-w-0 flex-1 items-start gap-2">
                      <input type="checkbox" className="mt-1"
                        checked={line.state === "eligible" && !excludedIds.includes(line.id)}
                        disabled={line.state !== "eligible" || Boolean(preview.splitBlockReason) || isLoading || loadingPreview}
                        onChange={event => changeGroup(line.groupId, event.target.checked)} />
                      <span className="min-w-0">
                        <strong>Line {line.number}</strong>{" · "}{line.description}
                        <span className="block text-muted-foreground">
                          {line.width && line.height ? `${line.width} × ${line.height} in · ` : ""}Qty {line.quantity}
                          {line.groupId !== line.id ? " · Bundle member" : ""}
                        </span>
                      </span>
                    </label>
                    <span className="tabular-nums">{currency.format(line.totalCents / 100)}</span>
                    {line.order ? <span className="basis-full pl-5">
                      Converted · {line.order.id ? <Link className="underline" to={ROUTES.orders.detail(line.order.id)}>Order #{line.order.number}</Link> : `Order #${line.order.number} (unavailable)`}
                    </span> : line.state !== "eligible" ? <span className="basis-full pl-5 text-muted-foreground">{line.state === "inactive" ? "Inactive" : "Unavailable for conversion"}</span> : null}
                  </li>
                ))}
              </ul>
              {preview.orders.length > 0 && <p className="flex flex-wrap gap-2 text-sm">
                Linked orders
                {preview.orders.map(order => order.id ? <Link className="underline" key={order.id} to={ROUTES.orders.detail(order.id)}>Order #{order.number}</Link>
                  : <span key={order.number}>Order #{order.number} (unavailable)</span>)}
              </p>}
              {eligibleIds.length > 0 && <>
                <p className="flex flex-wrap justify-between gap-2 font-medium" aria-live="polite">
                  <span>{selectedLines.length} of {eligibleIds.length} eligible lines selected</span>
                  <span>Selected subtotal {currency.format(selectedSubtotal / 100)}</span>
                </p>
                {preview.apportionsQuoteAmounts && !preview.splitBlockReason && <p className="text-sm text-muted-foreground">
                  On split conversions, each order carries its share of the quote discount, tax, and shipping.
                </p>}
              </>}
            </>}
          </section>
        )}
        {(!quoteId || (preview && eligibleIds.length > 0)) && <div className="space-y-4 py-4">
          <div className="space-y-2">
            {requestedDeadline && <div className="text-sm">
              <p>Customer requested: {formatOrderDeadline(requestedDeadline)}</p>
              <p className="text-muted-foreground">Not a production commitment until explicitly accepted.</p>
              <Button variant="outline" size="sm" onClick={() => { setDeadline(requestedDeadline); setDueDate(requestedDeadline.date); }}>Accept requested deadline</Button>
            </div>}
            <OrderDueDateField id="convert-order-deadline" value={dueDate} onChange={setDueDate} deadline={deadline} onDeadlineChange={setDeadline} label="Accepted Order deadline (optional)" />
          </div>
          <div className="space-y-2">
            <Label htmlFor="promisedDate">Promised Date (Optional)</Label>
            <Input
              id="promisedDate"
              type="date"
              value={promisedDate}
              onChange={(e) => setPromisedDate(e.target.value)}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="priority">Priority</Label>
            <Select
              value={priority}
              onValueChange={setPriority}
            >
              <SelectTrigger id="priority">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="low">Low</SelectItem>
                <SelectItem value="normal">Normal</SelectItem>
                <SelectItem value="rush">Rush</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-2">
            <Label htmlFor="notes">Internal Notes (Optional)</Label>
            <Input
              id="notes"
              placeholder="Production notes, special instructions..."
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
          </div>
        </div>}
        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => close(false)}
            disabled={isLoading}
          >
            {preview?.complete ? "Close" : "Cancel"}
          </Button>
          {!preview?.complete && <Button
            onClick={() => onSubmit({
              dueDate, promisedDate, priority, notes,
              selectedLineIds: preview ? selectedLines.map(line => line.id) : undefined,
              expectedSourceFingerprint: preview?.sourceFingerprint,
              deadlineJson: requestedDeadline || deadline ? { requested: requestedDeadline ?? null, accepted: deadline } : undefined,
            })}
            disabled={isLoading || !ready}
          >
            {isLoading ? "Creating..." : "Create Order"}
          </Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

