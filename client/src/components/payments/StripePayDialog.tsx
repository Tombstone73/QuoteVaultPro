import { apiFetch } from '@/lib/queryClient';
import { checkApiConfig } from '@/lib/apiConfig';
import { DEVELOPMENT_API_ORIGIN, expectedApiOriginForWebHost } from '@/lib/apiRouting';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Elements, PaymentElement, useElements, useStripe } from '@stripe/react-stripe-js';

import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { useToast } from '@/hooks/use-toast';
import { getStripePromise } from '@/lib/stripeClient';
import { createStripePaymentDiagnostics, type StripePaymentDiagnostics } from '@/lib/stripePaymentDiagnostics';
import { safeStripeDiagnosticError } from '@shared/stripePaymentDiagnostics';
import { isStripePaymentConfirmSucceeded } from '@shared/stripePaymentConfirm';

/**
 * Fallback suffix for checkout idempotency in browsers without randomUUID.
 */
let sessionCounter = 0;
function nextSessionId() {
  return `stripe-session-${++sessionCounter}`;
}

function paymentIntentIdFromSecret(secret: string) {
  return /^(pi_[A-Za-z0-9]+)_secret_/.exec(secret)?.[1] ?? null;
}

function applyPaymentViewport(node: HTMLDivElement | null) {
  const viewport = window.visualViewport;
  const height = viewport?.height ?? window.innerHeight;
  node?.style.setProperty('--payment-viewport-height', `${height}px`);
  node?.style.setProperty('--payment-viewport-center', `${(viewport?.offsetTop ?? 0) + height / 2}px`);
}

/**
 * Inner component that renders the PaymentElement and handles payment confirmation.
 * 
 * CRITICAL: Must remain mounted once rendered to prevent Stripe Elements from unmounting.
 * confirmPayment requires a mounted PaymentElement; calling it before onReady throws.
 */
function StripePayInner(props: {
  invoiceId: string;
  /** Grouped checkout data; provider authorization is owned by the parent batch. */
  invoiceIds?: string[];
  invoiceSummaries?: Array<{ invoiceNumber: string; amountDue: number; currency?: string }>;
  groupedInitiation?: boolean;
  groupedApiBasePath?: string;
  checkoutKey?: string;
  onRecovery?: () => void;
  developerPreviewPayment?: boolean;
  showTestCard?: boolean;
  clientSecret: string;
  apiBasePath: string;
  onClose: () => void;
  onRestart: () => void;
  onSettled: (result: { serverConfirmed: boolean; paymentIntentId: string }) => Promise<{ reconciled: boolean }>;
  diagnostics: StripePaymentDiagnostics | null;
}) {
  const isMultiInvoice = (props.invoiceIds?.length || 1) > 1;
  const stripe = useStripe();
  const elements = useElements();
  const { toast } = useToast();
  const [submitting, setSubmitting] = useState(false);
  const [awaitingReconciliation, setAwaitingReconciliation] = useState(false);
  const [paymentElementReady, setPaymentElementReady] = useState(false);
  const [paymentError, setPaymentError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const lastActivitySentRef = useRef(0);
  const validationUrl = props.groupedInitiation ? `${props.groupedApiBasePath || '/api/portal/payments/stripe'}/validate`
    : `${props.apiBasePath}/${props.invoiceId}/payments/stripe/validate`;
  const recordActivity = () => {
    if (submitting || awaitingReconciliation || Date.now() - lastActivitySentRef.current < 30000) return;
    const paymentIntentId = paymentIntentIdFromSecret(props.clientSecret);
    if (!paymentIntentId) return;
    lastActivitySentRef.current = Date.now();
    void apiFetch(validationUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include',
      body: JSON.stringify({ paymentIntentId }) }).catch(() => {});
  };

  useEffect(() => {
    mountedRef.current = true;
    props.diagnostics?.emit('element_mount');

    return () => {
      mountedRef.current = false;
      props.diagnostics?.emit('element_unmount');
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    // Reset ready state if clientSecret changes (new intent).
    setPaymentElementReady(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.clientSecret]);

  const confirmOnServer = async (paymentIntentId: string): Promise<boolean> => {
    try {
      const url = props.groupedInitiation ? `${props.groupedApiBasePath || '/api/portal/payments/stripe'}/confirm`
        : `${props.apiBasePath}/${props.invoiceId}/payments/stripe/confirm`;
      const response = await apiFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        credentials: 'include', body: JSON.stringify({ paymentIntentId }) });
      const data = await response.json();
      return response.ok && (props.groupedInitiation ? data?.data?.finalized === true : isStripePaymentConfirmSucceeded(data));
    } catch { return false; }
  };
  const handleConfirm = async () => {
    // Guard: confirmPayment requires a mounted PaymentElement.
    if (!stripe || !elements || !props.clientSecret) {
      return;
    }
    const paymentElement = elements.getElement(PaymentElement);
    if (!paymentElementReady || !paymentElement) {
      toast({
        title: 'Payment form is still loading',
        description: 'Please wait for the card fields to load, then try again.',
        variant: 'destructive',
      });
      return;
    }

    setSubmitting(true);
    setPaymentError(null);
    let stage: 'submit_result' | 'confirm_result' = 'submit_result';
    try {
      // Validate form data before confirming
      const submitResult = await elements.submit();
      props.diagnostics?.emit('submit_result', { success: !submitResult.error,
        ...(submitResult.error ? { error: safeStripeDiagnosticError(submitResult.error) } : {}) });
      if (submitResult.error) {
        setPaymentError(submitResult.error.message || 'Please check your payment details.');
        toast({
          title: 'Validation failed',
          description: submitResult.error.message || 'Please check your payment details.',
          variant: 'destructive',
        });
        return;
      }

      {
        const validation = await apiFetch(validationUrl, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include',
          body: JSON.stringify({ paymentIntentId: paymentIntentIdFromSecret(props.clientSecret) }),
        });
        const eligibility = await validation.json().catch(() => null);
        if (!validation.ok || eligibility?.data?.eligible !== true) {
          const message = eligibility?.message || eligibility?.error || 'Payment eligibility changed. Close and reopen the payment form.';
          setPaymentError(message);
          toast({ title: 'Payment is not available', description: message, variant: 'destructive' });
          return;
        }
      }
      stage = 'confirm_result';
      const result = await stripe.confirmPayment({
        elements,
        confirmParams: {
          return_url: window.location.href,
        },
        redirect: 'if_required',
      });
      props.diagnostics?.emit('confirm_result', { success: !result.error,
        ...(result.error ? { error: safeStripeDiagnosticError(result.error) } : {}) });

      if (result.error) {
        setPaymentError(result.error.message || 'Please try again.');
        toast({
          title: 'Payment failed',
          description: result.error.message || 'Please try again.',
          variant: 'destructive',
        });
        return;
      }

      let serverConfirmed = false;

      // Frontend success is only a UX signal. The server confirms the PaymentIntent
      // with Stripe and refreshes invoice state before the UI refetches.
      if (result.paymentIntent) serverConfirmed = await confirmOnServer(result.paymentIntent.id);
      toast({
        title: serverConfirmed ? 'Payment confirmed' : 'Payment submitted',
        description: serverConfirmed
          ? 'Your invoice has been updated.'
          : 'Your payment was submitted and is awaiting processor reconciliation.',
      });

      // Always fetch server-authoritative invoice state before settling the
      // dialog. A failed confirmation remains safely convergent via webhook,
      // but must not silently close onto a stale invoice.
      let reconciled = false;
      try {
        reconciled = (await props.onSettled({
          serverConfirmed,
          paymentIntentId: result.paymentIntent.id,
        })).reconciled;
      } catch (refreshError) {
        // No raw exception payloads in payment diagnostics.
      }

      if (reconciled) {
        props.diagnostics?.emit('dialog_success');
        // Close only after the authoritative invoice and payment-history fetch
        // has observed the canonical succeeded payment.
        setTimeout(() => {
          props.onClose();
        }, 500);
      } else if (mountedRef.current) {
        setAwaitingReconciliation(true);
        toast({
          title: 'Payment submitted',
          description: 'Waiting for processor reconciliation. This invoice will remain open until its payment state is confirmed.',
        });
      }
    } catch (error) {
      props.diagnostics?.emit(stage, { success: false, error: safeStripeDiagnosticError(error) });
      const message = 'Unable to validate or submit payment. Please check your connection and try again.';
      setPaymentError(message);
      toast({ title: 'Payment could not continue', description: message, variant: 'destructive' });
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  };

  return (
    <>
      <div className="min-h-0 min-w-0 flex-1 space-y-4 overflow-y-auto overflow-x-hidden overscroll-contain pr-1" data-testid="stripe-payment-scroll-body">
        {isMultiInvoice ? <div className="flex min-h-0 shrink flex-col rounded-md border text-sm"><p className="shrink-0 px-3 pb-2 pt-3 font-medium">{props.invoiceIds?.length} invoices selected</p><div className="min-h-0 max-h-[min(15rem,32dvh)] space-y-2 overflow-y-auto overscroll-contain px-3 pb-3" data-testid="stripe-invoice-scroll-region">{props.invoiceSummaries?.map((invoice) => <div key={invoice.invoiceNumber} className="flex min-w-0 justify-between gap-4"><span className="min-w-0 truncate">Invoice {invoice.invoiceNumber}</span><span className="shrink-0">{new Intl.NumberFormat('en-US', { style: 'currency', currency: invoice.currency || 'USD' }).format(invoice.amountDue)}</span></div>)}</div><div className="flex shrink-0 justify-between gap-4 border-t px-3 py-3 font-semibold"><span>Total Due</span><span className="shrink-0">{new Intl.NumberFormat('en-US', { style: 'currency', currency: props.invoiceSummaries?.[0]?.currency || 'USD' }).format((props.invoiceSummaries || []).reduce((total, invoice) => total + invoice.amountDue, 0))}</span></div></div> : null}
        {/* Guard rendering with clientSecret in parent; onReady confirms the PaymentElement is mounted. */}
        {props.showTestCard && <div className="space-y-1 rounded-md border bg-muted/30 p-3 text-sm" aria-label="Stripe Test Card">
          <div className="font-medium">Stripe Test Card</div>
          <div className="flex flex-wrap items-center gap-2">
            <span>4242 4242 4242 4242</span>
            <Button type="button" variant="outline" size="sm" onClick={async () => {
              try {
                await navigator.clipboard.writeText('4242424242424242');
                toast({ title: 'Test card number copied' });
              } catch {
                toast({ title: 'Unable to copy test card number', description: 'Select and copy the number shown.', variant: 'destructive' });
              }
            }}>Copy</Button>
          </div>
          <p>Expiration: Any future date</p>
          <p>CVC: Any 3 digits</p>
          <p>Test payments only. No real charge.</p>
        </div>}
        <PaymentElement
          onFocus={recordActivity}
          onReady={() => {
            setPaymentElementReady(true);
            props.diagnostics?.emit('element_ready');
          }}
          onChange={(event) => { recordActivity(); props.diagnostics?.emit('element_change', { elementType: 'payment', complete: event.complete, empty: event.empty }); }}
          onLoadError={(event) => {
            setPaymentElementReady(false);
            setPaymentError(event.error.message || 'Unable to load the payment form. Please close and reopen it.');
            props.diagnostics?.emit('element_load_error', { error: safeStripeDiagnosticError(event.error) });
          }}
        />
        {paymentError ? <p role="alert" className="text-sm text-destructive">{paymentError}</p> : null}
        {paymentError && !awaitingReconciliation && <Button variant="outline" disabled={submitting} onClick={props.onRestart}>Start new checkout</Button>}
        {!paymentElementReady ? (
          <div className="text-sm text-muted-foreground">Loading payment form…</div>
        ) : null}
        {awaitingReconciliation ? (
          <div className="text-sm text-muted-foreground" role="status">
            Payment submitted. Waiting for processor reconciliation…
          </div>
        ) : null}
        {props.developerPreviewPayment ? (
          <p className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm font-medium text-amber-950">
            Developer preview: payment submission enabled. This will create a real payment.
          </p>
        ) : null}
        {props.diagnostics ? <p className="break-all text-xs text-muted-foreground">Payment reference: {props.diagnostics.sessionId}</p> : null}
      </div>
      <DialogFooter className="shrink-0">
        <Button variant="outline" onClick={props.onClose} disabled={submitting}>
          Close
        </Button>
        {awaitingReconciliation && <Button variant="outline" disabled={submitting} onClick={async () => {
          setSubmitting(true);
          try {
            const paymentIntentId = paymentIntentIdFromSecret(props.clientSecret);
            if (!paymentIntentId) throw new Error('Payment identity unavailable. Reopen the payment form.');
            const serverConfirmed = await confirmOnServer(paymentIntentId);
            const result = await props.onSettled({ serverConfirmed, paymentIntentId });
            if (result.reconciled) props.onClose();
          } catch { setPaymentError("Unable to refresh payment status. Retry the status check."); } finally { if (mountedRef.current) setSubmitting(false); }
        }}>Check payment status</Button>}
        <Button
          onClick={handleConfirm}
          disabled={!stripe || !elements || !props.clientSecret || !paymentElementReady || submitting || awaitingReconciliation}
        >
          {submitting ? 'Processing…' : 'Pay'}
        </Button>
      </DialogFooter>
    </>
  );
}

/**
 * Stripe payment dialog for paying invoices via Stripe Elements.
 * 
 * LIFECYCLE GUARANTEES:
 * 1. loadStripe() is called exactly once per (publishableKey + stripeAccountId) pair (singleton).
 * 2. Payment intent is created exactly once per dialog open.
 * 3. <Elements> options object is frozen for the lifetime of the open dialog.
 * 4. <Elements> and <PaymentElement> mount once and stay mounted until close.
 * 5. confirmPayment only runs from explicit Pay button click.
 * 
 * WHY THIS MATTERS:
 * - Stripe Elements will remount if options identity changes, causing UI flash.
 * - confirmPayment throws if PaymentElement is not mounted.
 * - Multiple intent creations waste API calls and confuse payment tracking.
 * - Server creates PaymentIntent on connected account; client MUST initialize
 *   Stripe.js with same stripeAccount context or Elements session will 400.
 */
export default function StripePayDialog(props: {
  review?:{customerId:string;currency:string;amountCents:number};
  open: boolean;
  onOpenChange: (open: boolean) => void;
  invoiceId: string;
  invoiceIds?: string[];
  invoiceSummaries?: Array<{ invoiceNumber: string; amountDue: number; currency?: string }>;
  apiBasePath: string;
  /** Uses the pending customer-payment-batch endpoint; allocation waits for reconciliation. */
  groupedInitiation?: boolean;
  groupedApiBasePath?: string;
  checkoutKey?: string;
  onRecovery?: () => void;
  disabled?: boolean;
  /** Staff preview stays read-only unless the server grants its explicit payment capability. */
  previewMode?: boolean;
  previewPaymentAuthorized?: boolean;
  onSettled: (result: { serverConfirmed: boolean; paymentIntentId: string }) => Promise<{ reconciled: boolean }>;
}) {
  const apiBasePath = props.apiBasePath;
  const isMultiInvoice = (props.invoiceIds?.length || 1) > 1;
  const [runtimeConfig, setRuntimeConfig] = useState<{
    provider: 'stripe';
    publishableKey: string;
    mode: 'test' | 'live';
    connectedAccountId: string;
    readyForPayments: true;
  } | null>(null);

  // The platform key and tenant Connect account are both returned by the
  // server after it has derived the authorized invoice scope. Never use a
  // Vite build variable or caller-provided connected-account ID here.
  const stripePromise = getStripePromise(runtimeConfig?.publishableKey, runtimeConfig?.connectedAccountId);

  const { toast } = useToast();

  // State machine for dialog lifecycle
  const [state, setState] = useState<'idle' | 'loading_runtime_config' | 'creating_intent' | 'ready' | 'preview' | 'error'>('idle');
  const [intentError, setIntentError] = useState<string | null>(null);
  const [initializationRetry, setInitializationRetry] = useState(0);
  const [recovering, setRecovering] = useState(false);

  // Freeze clientSecret and Elements options for the lifetime of an open dialog.
  // This prevents <Elements> from being unmounted/remounted due to state changes.
  const clientSecretRef = useRef<string | null>(null);
  const elementsOptionsRef = useRef<{ clientSecret: string } | null>(null);

  // Track if intent request has been initiated for this open session.
  const intentRequestedRef = useRef(false);

  const frozenClientSecret = clientSecretRef.current;
  const frozenElementsOptions = elementsOptionsRef.current;
  const checkoutIdempotencyKeyRef = useRef<string | null>(null);
  const restartCheckoutRef = useRef(false);
  const initializationGenerationRef = useRef(0);
  const diagnosticsRef = useRef<StripePaymentDiagnostics | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const attachDialog = useCallback((node: HTMLDivElement | null) => {
    dialogRef.current = node;
    applyPaymentViewport(node);
  }, []);

  useEffect(() => {
    if (!props.open) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const updateViewport = () => {
      applyPaymentViewport(dialogRef.current);
      clearTimeout(timer);
      timer = setTimeout(() => diagnosticsRef.current?.emit('viewport_change'), 250);
    };
    updateViewport();
    window.addEventListener('resize', updateViewport);
    window.visualViewport?.addEventListener('resize', updateViewport);
    window.visualViewport?.addEventListener('scroll', updateViewport);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('resize', updateViewport);
      window.visualViewport?.removeEventListener('resize', updateViewport);
      window.visualViewport?.removeEventListener('scroll', updateViewport);
    };
  }, [props.open]);

  useEffect(() => () => {
    diagnosticsRef.current?.emit('dialog_close');
    diagnosticsRef.current?.flush();
  }, []);

  useEffect(() => {
    if (!props.open) {
      initializationGenerationRef.current++;
      restartCheckoutRef.current = false;
      diagnosticsRef.current?.emit('dialog_close');
      diagnosticsRef.current?.flush();
      diagnosticsRef.current = null;
      // Dialog closed - reset everything for next open.
      setState('idle');
      setIntentError(null);
      clientSecretRef.current = null;
      elementsOptionsRef.current = null;
      intentRequestedRef.current = false;
      checkoutIdempotencyKeyRef.current = null;
      setRuntimeConfig(null);
      return;
    }

    // Dialog opened
    if (!props.invoiceId) return;
    if (props.previewMode && !props.previewPaymentAuthorized) {
      setState('preview');
      setIntentError(null);
      return;
    }
    if (intentRequestedRef.current) return;
    // Start a new payment session.
    intentRequestedRef.current = true;
    const generation = ++initializationGenerationRef.current;
    const sessionId = nextSessionId();
    try {
      diagnosticsRef.current = createStripePaymentDiagnostics(apiBasePath, props.invoiceId, props.groupedInitiation);
      diagnosticsRef.current.emit('dialog_open');
    } catch { diagnosticsRef.current = null; } // Unsupported telemetry must not stop checkout.
    checkoutIdempotencyKeyRef.current = (restartCheckoutRef.current ? checkoutIdempotencyKeyRef.current : props.checkoutKey) || checkoutIdempotencyKeyRef.current || (typeof crypto?.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${sessionId}-${Date.now()}`);

    const run = async () => {
      setState('loading_runtime_config');
      setIntentError(null);
      try {
        const configRes = await apiFetch(props.groupedApiBasePath ? `${props.groupedApiBasePath}/runtime-config` : `${apiBasePath}/${props.invoiceId}/payments/stripe/runtime-config`, {
          method: props.groupedApiBasePath ? 'POST' : 'GET', credentials: 'include',
          ...(props.groupedApiBasePath ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ invoiceIds: props.invoiceIds || [props.invoiceId] }) } : {}),
        });
        const configJson = await configRes.json().catch(() => ({}));
        if (generation !== initializationGenerationRef.current) return;
        if (!configRes.ok) throw new Error((configJson as any)?.message || (configJson as any)?.error || 'Stripe is unavailable for this invoice');

        const config = (configJson as any)?.data;
        const validMode = config?.mode === 'test' || config?.mode === 'live';
        const expectedPrefix = config?.mode === 'test' ? 'pk_test_' : 'pk_live_';
        if (config?.provider !== 'stripe' || !validMode || typeof config?.publishableKey !== 'string'
          || !config.publishableKey.startsWith(expectedPrefix) || typeof config?.connectedAccountId !== 'string'
          || !config.connectedAccountId.trim() || config?.readyForPayments !== true) {
          throw new Error('Stripe payment configuration is unavailable for this invoice.');
        }

        const frozenConfig = {
          provider: 'stripe' as const,
          publishableKey: config.publishableKey,
          mode: config.mode as 'test' | 'live',
          connectedAccountId: config.connectedAccountId.trim(),
          readyForPayments: true as const,
        };
        setRuntimeConfig(frozenConfig);
        setState('creating_intent');

        const createIntentUrl = props.groupedInitiation
          ? `${props.groupedApiBasePath || '/api/portal/payments/stripe'}/create-intent`
          : `${apiBasePath}/${props.invoiceId}/payments/stripe/create-intent`;
        const expectedRemainingCents = Object.fromEntries((props.invoiceIds || [props.invoiceId]).map((invoiceId, index) => [
          invoiceId,
          Math.round(Number(props.invoiceSummaries?.[index]?.amountDue || 0) * 100),
        ]));
        const res = await apiFetch(createIntentUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: props.groupedInitiation ? JSON.stringify({
            invoiceIds: props.invoiceIds || [props.invoiceId],
            expectedRemainingCents,
            expectedCustomerId:props.review?.customerId,expectedCurrency:props.review?.currency,
            idempotencyKey: checkoutIdempotencyKeyRef.current,
            restartCheckout: restartCheckoutRef.current,
          }) : JSON.stringify({ review:props.review,checkoutKey: checkoutIdempotencyKeyRef.current, restartCheckout: restartCheckoutRef.current }),
        });
        const json = await res.json().catch(() => ({}));
        if (generation !== initializationGenerationRef.current) return;
        if (!res.ok) throw new Error((json as any)?.message || (json as any)?.error || 'Failed to create payment intent');
        if ((json as any)?.data?.stale) throw new Error('One or more invoice balances changed. Refresh the invoices and review the updated total before paying.');

        const secret = (json as any)?.data?.clientSecret as string | undefined;
        if (!secret) throw new Error('Missing clientSecret');
        const nextStripeAccountId = (json as any)?.data?.stripeAccountId;
        if (typeof nextStripeAccountId !== 'string' || nextStripeAccountId.trim() !== frozenConfig.connectedAccountId) {
          throw new Error('Stripe payment account context changed. Please reopen the payment dialog.');
        }

        // Freeze the secret + options ONCE; never overwrite while the dialog is open.
        clientSecretRef.current = secret;
        elementsOptionsRef.current = { clientSecret: secret };
        setState('ready');
      } catch (e: any) {
        if (generation !== initializationGenerationRef.current) return;
        diagnosticsRef.current?.emit('initialization_error', { error: safeStripeDiagnosticError(e) });
        const message = e?.message || 'Please try again.';

        toast({
          title: 'Unable to start payment',
          description: message,
          variant: 'destructive',
        });
        setIntentError(message);
        setState('error');
      }
    };

    run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.open, props.invoiceId, apiBasePath, props.previewMode, props.previewPaymentAuthorized, props.groupedInitiation, props.invoiceIds, props.invoiceSummaries, props.groupedApiBasePath, props.checkoutKey, initializationRetry]);

  const close = () => props.onOpenChange(false);
  const startNewCheckout = () => {
    if (!restartCheckoutRef.current) {
      checkoutIdempotencyKeyRef.current = typeof crypto?.randomUUID === 'function' ? crypto.randomUUID() : `${nextSessionId()}-${Date.now()}`;
      restartCheckoutRef.current = true;
    }
    clientSecretRef.current = null;
    elementsOptionsRef.current = null;
    intentRequestedRef.current = false;
    setState('creating_intent');
    setInitializationRetry(value => value + 1);
  };

  // Never render Elements until we have a frozen clientSecret and Stripe.js is ready.
  // Once rendered, keep it mounted until dialog closes to prevent lifecycle issues.
  const shouldRenderElements = state === 'ready' && stripePromise && frozenElementsOptions && frozenClientSecret;

  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent ref={attachDialog} aria-describedby={undefined} style={{ top: 'var(--payment-viewport-center, 50%)' }} className="flex max-h-[calc(var(--payment-viewport-height,100dvh)-2rem)] min-w-0 flex-col overflow-hidden sm:max-h-[calc(var(--payment-viewport-height,100dvh)-4rem)]">
        <DialogHeader className="shrink-0">
          <DialogTitle>{props.previewMode ? 'Payment preview' : isMultiInvoice ? 'Pay Selected Invoices' : 'Pay Invoice'}</DialogTitle>
        </DialogHeader>

        {(state === 'loading_runtime_config' || state === 'creating_intent') && (
          <div className="text-sm text-muted-foreground">Loading payment form…</div>
        )}

        {state === 'error' && intentError && (
          <div className="space-y-3">
            <p role="alert" className="text-sm text-destructive">{intentError}</p>
            <p className="text-sm text-muted-foreground">We will check Stripe first. Received or submitted payments will not be charged again.</p>
            <Button disabled={recovering} onClick={startNewCheckout}>Start new checkout</Button>
            {props.groupedInitiation && <Button variant="outline" disabled={recovering} onClick={async () => {
              if (!window.confirm('Release unpaid Stripe attempts for these invoices? Processing or received payments will be reconciled instead of charged again.')) return;
              setRecovering(true);
              try {
                const response = await apiFetch(`${props.groupedApiBasePath || '/api/portal/payments/stripe'}/recover`, {
                  method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ invoiceIds: props.invoiceIds || [props.invoiceId] }),
                });
                const data = await response.json();
                if (!response.ok) throw new Error(data.error || data.message || 'Unable to recover the pending payment.');
                props.onRecovery?.();
                props.onOpenChange(false);
                toast({ title: 'Payment attempts checked', description: 'Refresh the invoice balances before starting a new checkout.' });
              } catch (error: any) { setIntentError(error.message); }
              finally { setRecovering(false); }
            }}>Release unpaid attempts</Button>}
          </div>
        )}

        {state === 'preview' && (
          <div className="space-y-4">
            <p className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">Staff preview: payment submission disabled. No payment processor request, payment record, or invoice update will be created.</p>
            <div className="space-y-3 rounded-md border p-4" aria-label="Payment method preview">
              <p className="text-sm font-medium">Payment method</p>
              <div className="h-10 rounded border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">Card number</div>
              <div className="grid grid-cols-2 gap-3"><div className="h-10 rounded border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">MM / YY</div><div className="h-10 rounded border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">CVC</div></div>
            </div>
          </div>
        )}

        {/* Once we have a clientSecret, keep <Elements> mounted until the dialog closes. */}
        {shouldRenderElements && (
          <Elements stripe={stripePromise!} options={frozenElementsOptions!}>
            <StripePayInner
              invoiceId={props.invoiceId}
              invoiceIds={props.invoiceIds}
              invoiceSummaries={props.invoiceSummaries}
              groupedInitiation={props.groupedInitiation}
              groupedApiBasePath={props.groupedApiBasePath}
              developerPreviewPayment={Boolean(props.previewMode && props.previewPaymentAuthorized)}
              showTestCard={typeof window !== 'undefined' && expectedApiOriginForWebHost(window.location.hostname) === DEVELOPMENT_API_ORIGIN
                && checkApiConfig().isValid && runtimeConfig?.mode === 'test'}
              clientSecret={frozenClientSecret!}
              apiBasePath={apiBasePath}
              onClose={close}
              onRestart={startNewCheckout}
              onSettled={props.onSettled}
              diagnostics={diagnosticsRef.current}
            />
          </Elements>
        )}

        {/* Show close button if no Elements rendered */}
        {!shouldRenderElements && state !== 'loading_runtime_config' && state !== 'creating_intent' && (
          <DialogFooter>
            <Button variant="outline" onClick={close}>
              Close
            </Button>
            {state === 'preview' ? <Button disabled>Staff preview: payment submission disabled</Button> : null}
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}
