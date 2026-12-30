import { WorkspaceLabel } from "@/contexts/WorkspaceContext";
import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ShieldCheck, X } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import { closeJobOverrideRequest, CloseJobOverrideTimeout } from './closeJobOverrideRequest';
import { invalidateOrderOperationalQueries } from '@/hooks/useOrders';

export type CloseJobOverrideTarget = {
  orderId: string;
  orderNumber?: string | null;
  jobName?: string | null;
  purchaseOrderNumber?: string | null;
  customerName?: string | null;
  invoiceId?: string | null;
  invoiceNumber?: string | number | null;
  jobStatus?: string | null;
};

type HistoricalFulfillmentPreview = {
  orderState: string | null;
  orderStatus: string | null;
  fulfillmentStatus: string | null;
  canceled: boolean;
  physicalLineCount: number;
  remainingProductionQuantity: number;
  remainingFulfillmentQuantity: number;
  productionComplete: boolean;
  alreadyOperationallyComplete: boolean;
  productionStarted: boolean;
  activeProductionJobCount: number;
  productionConflicts?: Array<{
    lineItemId: string; lineDescription: string; jobId: string | null;
    stationKey: string; jobStatus: string; runningTimer: boolean; runId: string | null;
  }>;
  requiresProductionBootstrap: boolean;
  productionBootstrapLineCount?: number;
  productionBootstrapLines?: Array<{ lineItemId: string; lineNumber: number; description: string; quantity: number; ownershipState: string; reason: string }>;
  previewToken?: string;
  requiresParentProductionRecovery: boolean;
  canCloseJobOverride: boolean;
  closeJobOverrideBlocker?: { code: string; message: string } | null;
};

function overrideErrorDescription(error: unknown): string {
  const raw = error instanceof Error ? error.message : "Unable to reconcile this job safely.";
  const jsonStart = raw.indexOf("{");
  if (jsonStart >= 0) {
    try {
      const payload = JSON.parse(raw.slice(jsonStart));
      if (payload?.code === "PRODUCTION_NOT_COMPLETE") {
        return "Could not close job: one or more physical line items still need production completion.";
      }
      if (typeof payload?.message === "string" && payload.message.trim()) return payload.message;
    } catch {
      // Keep the safe plain-text fallback below.
    }
  }
  return raw.replace(/^\d{3}:\s*/, "") || "Unable to reconcile this job safely.";
}

const terminalFulfillmentStates = new Set(["shipped", "delivered"]);

export function getOrderJobStatus(input: {
  orderId?: string | null;
  orderState?: string | null;
  orderStatus?: string | null;
  orderStatusPillValue?: string | null;
  orderFulfillmentStatus?: string | null;
}) {
  if (!input.orderId) return "No linked Order";
  if (String(input.orderState || "").toLowerCase() === "canceled") return "Cancelled";
  if (String(input.orderState || "").toLowerCase() === "closed") return "Closed";
  if (terminalFulfillmentStates.has(String(input.orderFulfillmentStatus || "").toLowerCase())) return "Fulfillment Complete";
  if (String(input.orderState || "").toLowerCase() === "production_complete") return "Production Complete";
  const value = input.orderStatusPillValue || input.orderStatus || input.orderState || "Open";
  return String(value).replace(/[_-]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

export function isCloseJobOverrideEligible(preview: Pick<HistoricalFulfillmentPreview, "canCloseJobOverride"> | null | undefined) {
  return preview?.canCloseJobOverride === true;
}

export function hasProductionBypassConflict(preview: HistoricalFulfillmentPreview | null | undefined) {
  return Boolean(preview?.productionConflicts?.length);
}

function previewPath(orderId: string | null | undefined, productionOnly: boolean) {
  return `/api/orders/${orderId}/historical-fulfillment-reconciliation${productionOnly ? '' : '?closeJobOverride=true'}`;
}

function previewKey(orderId: string | null | undefined, productionOnly: boolean) {
  return ["orders", orderId, "historical-fulfillment-reconciliation", productionOnly ? "production" : "close"];
}

export function useCloseJobOverrideEligibility(orderId: string | null | undefined, isAdminOrOwner: boolean, productionOnly = false) {
  return useQuery<HistoricalFulfillmentPreview>({
    queryKey: previewKey(orderId, productionOnly),
    enabled: Boolean(orderId && isAdminOrOwner),
    queryFn: async () => {
      const payload = await closeJobOverrideRequest("GET", previewPath(orderId, productionOnly), undefined, 15_000);
      return payload.data as HistoricalFulfillmentPreview;
    },
  });
}

/**
 * The list action deliberately waits for the same live, backend-derived
 * preview consumed by the dialog. This prevents a terminal-looking parent
 * from hiding real line obligations, and prevents completed jobs from
 * retaining a dead action after the relevant queries are invalidated.
 */
export function CloseJobOverrideAction({
  target,
  isAdminOrOwner,
  onOpen,
  className,
  label = "Close Job Override",
  productionOnly = false,
}: {
  target: CloseJobOverrideTarget | null;
  isAdminOrOwner: boolean;
  onOpen: (target: CloseJobOverrideTarget) => void;
  className?: string;
  label?: string;
  productionOnly?: boolean;
}) {
  const previewQuery = useCloseJobOverrideEligibility(target?.orderId, isAdminOrOwner, productionOnly);
  const productionConflict = productionOnly && hasProductionBypassConflict(previewQuery.data);
  if (productionOnly && previewQuery.data?.productionComplete && !productionConflict) return null;
  if (!target || !isAdminOrOwner || (!isCloseJobOverrideEligible(previewQuery.data) && !productionConflict && !previewQuery.data?.closeJobOverrideBlocker)) return null;
  return <Button variant="outline" size="sm" className={className} onClick={() => onOpen(target)}>
    <ShieldCheck className="mr-1 h-4 w-4" aria-hidden="true" />{productionConflict ? "Resolve production conflict" : label}
  </Button>;
}

export function CloseJobOverrideDialog({ target, onOpenChange, productionOnly = false }: {
  target: CloseJobOverrideTarget | null;
  onOpenChange: (open: boolean) => void;
  productionOnly?: boolean;
}) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [reason, setReason] = React.useState<"historical_backlog_cleanup" | "completed_outside_printershero" | "other">("historical_backlog_cleanup");
  const [note, setNote] = React.useState("");
  const [productionBootstrapAcknowledged, setProductionBootstrapAcknowledged] = React.useState(false);
  const [isSubmitting, setIsSubmitting] = React.useState(false);
  const [requiresFreshPreview, setRequiresFreshPreview] = React.useState(false);
  const [submissionMessage, setSubmissionMessage] = React.useState<string | null>(null);
  const submissionMessageRef = React.useRef<HTMLParagraphElement>(null);
  React.useEffect(() => {
    if (submissionMessage) {
      submissionMessageRef.current?.focus();
      submissionMessageRef.current?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [submissionMessage]);
  const submittingRef = React.useRef(false);
  const [productionConfirmed, setProductionConfirmed] = React.useState(false);
  const actionLabel = productionOnly ? "Production Completion Override" : "Close Job Override";
  const [conflictJobId, setConflictJobId] = React.useState("");
  const [resolution, setResolution] = React.useState<"production_completed" | "production_not_required" | "">("");
  const [conflictReason, setConflictReason] = React.useState("");
  const [conflictNote, setConflictNote] = React.useState("");
  const orderId = target?.orderId;
  const previewQuery = useCloseJobOverrideEligibility(orderId, Boolean(orderId), productionOnly);
  const productionConflict = productionOnly && hasProductionBypassConflict(previewQuery.data);

  React.useEffect(() => {
    if (productionOnly) { setProductionConfirmed(false); setProductionBootstrapAcknowledged(false); }
  }, [orderId, productionOnly, previewQuery.data]);

  React.useEffect(() => {
    setProductionBootstrapAcknowledged(false);
    setProductionConfirmed(false);
  }, [orderId, previewQuery.data?.previewToken]);

  const resetAndClose = () => {
    setReason("historical_backlog_cleanup");
    setNote("");
    setProductionBootstrapAcknowledged(false);
    setProductionConfirmed(false);
    setRequiresFreshPreview(false);
    setSubmissionMessage(null);
    setConflictJobId(""); setResolution(""); setConflictReason(""); setConflictNote("");
    onOpenChange(false);
  };

  const close = () => {
    if (!isSubmitting) resetAndClose();
  };

  const submit = async () => {
    if (!target || submittingRef.current || requiresFreshPreview || !isCloseJobOverrideEligible(previewQuery.data)
      || (productionOnly && (!productionConfirmed || previewQuery.data?.productionComplete)) || productionConflict) return;
    if (reason === "other" && !note.trim()) {
      toast({ variant: "destructive", title: "Reason required", description: "Add a note when selecting Other." });
      return;
    }
    if (productionOnly && previewQuery.data?.requiresProductionBootstrap && !productionBootstrapAcknowledged) {
      toast({ variant: "destructive", title: "Production acknowledgement required", description: "Confirm the production bootstrap before running Close Job Override." });
      return;
    }
    setIsSubmitting(true);
    setSubmissionMessage(null);
    submittingRef.current = true;
    try {
      if (productionOnly) {
        await closeJobOverrideRequest("POST", `/api/orders/${target.orderId}/complete-production`, {
          expectedPreviewToken: previewQuery.data?.previewToken,
          confirmBypass: true,
          ...(previewQuery.data?.requiresProductionBootstrap ? { confirmProductionBootstrap: true } : {}),
          closeJobOverride: true,
          sourceInvoiceId: target.invoiceId || undefined,
          reconciliationReason: reason,
          reconciliationNote: note.trim() || undefined,
        });
      } else {
        await closeJobOverrideRequest("POST", `/api/orders/${target.orderId}/reconcile-historical-fulfillment`, {
          closeJobOverride: true,
          expectedPreviewToken: previewQuery.data?.previewToken,
          reason,
          note: note.trim() || undefined,
          sourceInvoiceId: target.invoiceId || undefined,
        });
      }
      // The canonical response confirms the commit. Slow projection refetches
      // must not keep the operation spinning or turn success into a failure.
      invalidateOrderOperationalQueries(queryClient, target.orderId);
      void Promise.allSettled([
        queryClient.invalidateQueries({ queryKey: ["invoices"] }),
        queryClient.invalidateQueries({ queryKey: ["/api/operational-summary"] }),
        queryClient.invalidateQueries({ queryKey: ["dashboardSummary"] }),
        queryClient.invalidateQueries({ predicate: query => query.queryKey.some(key => typeof key === 'string' && (key.includes('production') || key.startsWith('/api/customers') || key === 'customers')) }),
      ]);
      toast(productionOnly
        ? { title: "Production completed", description: "Review Fulfillment quantities before shipping. No shipment, pickup, operational closure or payment was created." }
        : { title: "Order closed", description: "Outstanding work was resolved administratively. Financial records and physical fulfillment history were preserved." });
      resetAndClose();
    } catch (error) {
      invalidateOrderOperationalQueries(queryClient, target.orderId);
      // Production may have committed even if fulfillment failed. Refresh the
      // Invoice projection without assuming that either step completed.
      void queryClient.invalidateQueries({ queryKey: ["invoices"] });
      setRequiresFreshPreview(true);
      const uncertain = error instanceof CloseJobOverrideTimeout || error instanceof TypeError || error instanceof SyntaxError;
      let message = uncertain ? 'The result is not confirmed. The server may still be processing. No automatic retry will be made.'
        : `${overrideErrorDescription(error)} Refresh the live preview before retrying.`;
      if (uncertain) {
        try {
          const readback = await closeJobOverrideRequest('GET', previewPath(target.orderId, productionOnly), undefined, 15_000);
          const current = readback.data as HistoricalFulfillmentPreview;
          queryClient.setQueryData?.(previewKey(target.orderId, productionOnly), current);
          if (current.productionComplete && current.activeProductionJobCount === 0 &&
              (productionOnly || (current.orderState === 'closed' && current.alreadyOperationallyComplete && !current.canCloseJobOverride))) {
            // Earlier invalidations may have run before the server committed.
            // Refresh again now that readback has established completion.
            invalidateOrderOperationalQueries(queryClient, target.orderId);
            void Promise.allSettled([
              queryClient.invalidateQueries({ queryKey: ['invoices'] }),
              queryClient.invalidateQueries({ queryKey: ['dashboardSummary'] }),
              queryClient.invalidateQueries({ predicate: query => query.queryKey.some(key => typeof key === 'string' && (key.includes('production') || key.startsWith('/api/customers') || key === 'customers')) }),
            ]);
            toast({ title: 'Current completion confirmed', description: 'A read-only check confirms the canonical completion state. No operation was replayed.' });
            resetAndClose();
            return;
          }
          message += ' Readback has not confirmed completion. Review the live state before retrying.';
        } catch { message += ' Read-only outcome reconciliation is unavailable. Refresh the live preview before retrying; do not assume rollback.'; }
      }
      setSubmissionMessage(message);
      toast({ variant: "destructive", title: uncertain ? 'Completion outcome uncertain' : `${actionLabel} failed`, description: message });
    } finally {
      setIsSubmitting(false);
      submittingRef.current = false;
    }
  };

  const reconcileConflict = async () => {
    if (!target || !resolution || conflictReason.trim().length < 3) return;
    const conflict = previewQuery.data?.productionConflicts?.find((item) => item.jobId === conflictJobId);
    if (!conflict?.jobId || conflict.runId) return;
    setIsSubmitting(true);
    try {
      await closeJobOverrideRequest("POST", `/api/orders/${target.orderId}/production-bypass-conflict/reconcile`, {
        lineItemId: conflict.lineItemId, jobId: conflict.jobId,
        resolution, reason: conflictReason.trim(), note: conflictNote.trim() || undefined,
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["orders"] }),
        queryClient.invalidateQueries({ queryKey: ["fulfillment"] }),
        queryClient.invalidateQueries({ predicate: query => query.queryKey.some(key => typeof key === "string" && key.includes("production")) }),
      ]);
      await previewQuery.refetch();
      setConflictJobId(""); setResolution(""); setConflictReason(""); setConflictNote("");
      toast({ title: "Production conflict reconciled", description: "Review the refreshed preview before closing the job. Fulfillment was not reconciled." });
    } catch (error) {
      toast({ variant: "destructive", title: "Production reconciliation failed", description: overrideErrorDescription(error) });
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <Dialog open={Boolean(target)} onOpenChange={(open) => !open && close()}>
      <DialogContent hideClose={isSubmitting} className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
        {isSubmitting ? <p role="status" aria-live="polite">Processing canonical completion… Closing this screen does not cancel a submitted server operation. Do not submit another request.</p> : null}
        {submissionMessage ? <p ref={submissionMessageRef} role="alert" tabIndex={-1} className="text-sm text-destructive">{submissionMessage}</p> : null}
        {requiresFreshPreview ? <div role="alert" className="space-y-2 text-sm"><p>Completion was not fully confirmed. Refresh the live preview before retrying.</p>
          <Button variant="outline" disabled={previewQuery.isFetching} onClick={() => { void previewQuery.refetch().then(result => { if (!result.isError) setRequiresFreshPreview(false); }); }}>Refresh live preview</Button>
        </div> : null}
        <DialogHeader>
          <DialogTitle>{actionLabel}</DialogTitle>
          <DialogDescription>{productionConflict
            ? "Choose what happened to the active production work. This step will not reconcile fulfillment or change invoice and payment status."
            : productionOnly ? "Review and explicitly authorize completion of the remaining production. Fulfillment, shipment and financial records are not completed by this action."
            : "This closes the Order, retires remaining work and reconciles fulfillment administratively. It preserves production history, stock levels, invoices and payments."}</DialogDescription>
        </DialogHeader>
        {target ? <div className="space-y-4 text-sm">
          <dl className="grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-2">
            <div><dt className="text-muted-foreground">Customer</dt><dd>{target.customerName || "—"}</dd></div>
            <div><dt className="text-muted-foreground">Invoice</dt><dd>{target.invoiceNumber || "No linked invoice"}</dd></div>
            <div><dt className="text-muted-foreground">Order</dt><dd>{target.orderNumber || "—"}</dd></div>
            <div><dt className="text-muted-foreground">Job</dt><dd>{target.jobName || target.orderNumber || "—"}</dd></div>
            <div><dt className="text-muted-foreground">PO #</dt><dd>{target.purchaseOrderNumber || "—"}</dd></div>
            <div><dt className="text-muted-foreground">Current job status</dt><dd>{target.jobStatus || "—"}</dd></div>
          </dl>
          {previewQuery.isLoading ? <p className="text-muted-foreground">Checking remaining production and fulfillment quantities…</p> : null}
          {previewQuery.isError ? <p className="text-destructive">The live job state could not be verified. Close Job Override is unavailable until it can be checked.</p> : null}
          {previewQuery.data ? <div className="rounded-md border p-3">
            <p>Remaining production: <strong>{previewQuery.data.remainingProductionQuantity}</strong></p>
            <p>Remaining fulfillment: <strong>{previewQuery.data.remainingFulfillmentQuantity}</strong></p>
            <p>Production started: <strong>{previewQuery.data.productionStarted ? "Yes" : "No"}</strong></p>
            <p>Active production jobs: <strong>{previewQuery.data.activeProductionJobCount}</strong></p>
            {previewQuery.data.closeJobOverrideBlocker ? <p className="mt-2 text-destructive">{previewQuery.data.closeJobOverrideBlocker.message}</p> : null}
            {!productionOnly && previewQuery.data.productionConflicts?.map(conflict => (
              <p key={conflict.jobId || `${conflict.lineItemId}:${conflict.runId}`} className="mt-2">
                {conflict.lineDescription} · {conflict.stationKey} · {conflict.jobStatus}
              </p>
            ))}
            {productionConflict ? <div className="mt-3 rounded-md border border-destructive/50 bg-destructive/5 p-3">
              <p className="font-semibold text-destructive">Production conflict</p>
              {previewQuery.data.productionConflicts?.map((conflict) => <p key={conflict.jobId || conflict.runId} className="mt-1">
                {conflict.lineDescription}: production is not required, but {conflict.stationKey} {conflict.runId ? `Combined Run ${conflict.runId}` : `job ${conflict.jobId}`} is still {conflict.jobStatus}{conflict.runningTimer ? " with a running timer" : ""}.
              </p>)}
              <p className="mt-2">Resolve active production before closing this Order.</p>
              {previewQuery.data.productionConflicts?.some((conflict) => conflict.runId) ? <p className="mt-1 text-muted-foreground">Active Combined Runs must be resolved through the Combined Run workflow before this reconciliation is available.</p> : null}
            </div> : null}
            {productionOnly && previewQuery.data.requiresParentProductionRecovery ? <p className="mt-2 text-amber-700 dark:text-amber-300">Historical Order state will be repaired: this Order is marked Ready for Shipment while production remains incomplete. The override will temporarily restore In Production before completing canonical Production.</p> : null}
            <p className="mt-2 text-muted-foreground">No shipment, tracking, pickup handoff, delivery evidence, invoice, payment, email, QuickBooks update, or billing automation will be created.</p>
          </div> : null}
          {productionConflict ? <div className="space-y-3 rounded-md border p-3">
            <p className="font-medium">What actually happened?</p>
            <Select value={conflictJobId} onValueChange={setConflictJobId}>
              <SelectTrigger aria-label="Production job to reconcile"><SelectValue placeholder="Select the active production job" /></SelectTrigger>
              <SelectContent>{previewQuery.data?.productionConflicts?.filter((item) => item.jobId && !item.runId).map((item) =>
                <SelectItem key={item.jobId} value={item.jobId!}>{item.lineDescription} · {item.stationKey} · {item.jobId}</SelectItem>)}</SelectContent>
            </Select>
            <Select value={resolution} onValueChange={(value) => setResolution(value as typeof resolution)}>
              <SelectTrigger aria-label="Production resolution"><SelectValue placeholder="Choose the actual outcome" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="production_completed">Production was completed</SelectItem>
                <SelectItem value="production_not_required">Production was not required</SelectItem>
              </SelectContent>
            </Select>
            <WorkspaceLabel className="block text-sm font-medium" htmlFor="production-conflict-reason">Reason (required)</WorkspaceLabel>
            <Textarea id="production-conflict-reason" value={conflictReason} onChange={(event) => setConflictReason(event.target.value)} maxLength={2000} placeholder="Explain the production state reconciliation" />
            <WorkspaceLabel className="block text-sm font-medium" htmlFor="production-conflict-note">Note (optional)</WorkspaceLabel>
            <Textarea id="production-conflict-note" value={conflictNote} onChange={(event) => setConflictNote(event.target.value)} maxLength={2000} />
          </div> : null}
          {productionOnly && !productionConflict && previewQuery.data?.requiresProductionBootstrap ? <div className="space-y-3 rounded-md border border-amber-500/50 bg-amber-500/10 p-3">
            <p className="font-medium">{previewQuery.data.productionBootstrapLineCount && previewQuery.data.productionBootstrapLineCount > 1
              ? `${previewQuery.data.productionBootstrapLineCount} production lines need an administrative owner.`
              : previewQuery.data.productionStarted ? "A remaining production line has no active owner." : "Production has not been started for this Order."}</p>
            <p className="text-muted-foreground">Continuing will administratively create and resolve the required production ownership, mark the remaining production complete{productionOnly ? ". Fulfillment remains open." : ", and then reconcile fulfillment."}</p>
            <ul className="max-h-40 space-y-2 overflow-y-auto text-sm" aria-label="Lines requiring administrative ownership">
              {previewQuery.data.productionBootstrapLines?.map(line => <li key={line.lineItemId}>
                <strong>Line {line.lineNumber}: {line.description}</strong> · Qty {line.quantity}
                <span className="block">No active production owner. {line.reason}</span>
              </li>)}
            </ul>
            <WorkspaceLabel className="flex items-start gap-2" htmlFor="close-job-override-production-bootstrap">
              <Checkbox id="close-job-override-production-bootstrap" checked={productionBootstrapAcknowledged} onCheckedChange={(value) => setProductionBootstrapAcknowledged(value === true)} />
              <span>I understand production will be started and completed by this override.</span>
            </WorkspaceLabel>
          </div> : null}
          {productionOnly && !productionConflict && <WorkspaceLabel className="flex items-start gap-2" htmlFor="production-only-confirmation">
            <Checkbox id="production-only-confirmation" checked={productionConfirmed} onCheckedChange={value => setProductionConfirmed(value === true)} />
            <span>I reviewed the remaining production and authorize its completion, including any listed prerequisite bypasses. Shipping and pickup remain separate actions.</span>
          </WorkspaceLabel>}
          {!productionConflict ? <div className="space-y-2">
            <WorkspaceLabel className="text-sm font-medium" htmlFor="historical-reconciliation-reason">Reason</WorkspaceLabel>
            <Select value={reason} onValueChange={(value) => setReason(value as typeof reason)}>
              <SelectTrigger id="historical-reconciliation-reason"><SelectValue /></SelectTrigger>
              <SelectContent><SelectItem value="historical_backlog_cleanup">Historical backlog cleanup</SelectItem><SelectItem value="completed_outside_printershero">Completed outside PrintersHero</SelectItem><SelectItem value="other">Other</SelectItem></SelectContent>
            </Select>
          </div> : null}
          {!productionConflict ? <div className="space-y-2">
            <WorkspaceLabel className="text-sm font-medium" htmlFor="historical-reconciliation-note">Note {reason === "other" ? "(required)" : "(optional)"}</WorkspaceLabel>
            <Textarea id="historical-reconciliation-note" value={note} onChange={(event) => setNote(event.target.value)} maxLength={500} placeholder="Optional administrative reconciliation note" />
          </div> : null}
        </div> : null}
        <DialogFooter>
          <Button variant="outline" disabled={isSubmitting} onClick={close}><X className="mr-1.5 h-4 w-4" aria-hidden="true" />Cancel</Button>
          {productionConflict
            ? <Button disabled={isSubmitting || !conflictJobId || !resolution || conflictReason.trim().length < 3} onClick={() => void reconcileConflict()}><ShieldCheck className="mr-1.5 h-4 w-4" aria-hidden="true" />{isSubmitting ? "Reconciling…" : "Reconcile production"}</Button>
            : <Button disabled={requiresFreshPreview || isSubmitting || previewQuery.isLoading || previewQuery.isError || !isCloseJobOverrideEligible(previewQuery.data) || (productionOnly && (!productionConfirmed || previewQuery.data?.productionComplete || (previewQuery.data?.requiresProductionBootstrap && !productionBootstrapAcknowledged)))} onClick={() => void submit()}><ShieldCheck className="mr-1.5 h-4 w-4" aria-hidden="true" />{isSubmitting ? "Reconciling…" : actionLabel}</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
