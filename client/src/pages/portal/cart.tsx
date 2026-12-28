import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Loader2, ShoppingCart } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import PortalArtworkUpload from '@/components/portal/PortalArtworkUpload';
import PortalCartFulfillment, { PortalShippingAddress } from '@/components/portal/PortalCartFulfillment';
import type { PortalStorefrontFulfillment } from '@shared/portalStorefrontFulfillment';
import { dateOnlyDeadline, formatOrderDeadline } from '@shared/orderDeadline';
import { customerPaymentTermsLabel } from '@shared/customerCommercialConfiguration';
import { DEFAULT_ORDER_IDENTIFIER_POLICY, ORDER_IDENTIFIER_POLICY_LABELS } from '@shared/orderIntakePolicy';
import {
  emptyPortalStorefrontOrderDetails, PORTAL_LINE_TITLE_MAX, PORTAL_ORDER_LABEL_MAX, PORTAL_ORDER_PO_MAX,
  type PortalStorefrontDetailsUpdate, type PortalStorefrontOrderDetails,
} from '@shared/portalStorefrontOrderDetails';
import {
  PortalApiError, portalCartRequest, usePortalCart, usePortalSession,
  type PortalCartDto, type PortalCartReviewDto, type PortalCartSubmitDto,
} from '@/hooks/usePortal';

function money(cents: number, currency: string) {
  return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(cents / 100);
}

export default function PortalCartPage() {
  const queryClient = useQueryClient();
  const cartQuery = usePortalCart();
  const sessionQuery = usePortalSession();
  const [review, setReview] = useState<PortalCartReviewDto | null>(null);
  const [placed, setPlaced] = useState<Extract<PortalCartSubmitDto, { status: 'placed' }> | null>(null);
  const [cartBusy, setBusy] = useState(false);
  const [artworkBusy, setArtworkBusy] = useState(false);
  const [draft, setDraft] = useState<PortalStorefrontDetailsUpdate | null>(null);
  const [fulfillmentDraft, setFulfillmentDraft] = useState<{ cartId: string; version: number; choice: PortalStorefrontFulfillment } | null>(null);
  const [savedMessage, setSavedMessage] = useState<string | null>(null);
  const busy = cartBusy || artworkBusy;
  const [error, setError] = useState<string | null>(null);
  const submissionKey = useRef<string | null>(null);
  const cart = cartQuery.data;
  const draftForCart = draft && draft.cartId === cart?.id ? draft : null;
  const fulfillmentDraftForCart = fulfillmentDraft && fulfillmentDraft.cartId === cart?.id ? fulfillmentDraft : null;
  const fulfillment = fulfillmentDraftForCart?.choice ?? cart?.fulfillment ?? { method: 'pickup' as const };
  const details = draftForCart?.orderDetails ?? cart?.orderDetails ?? emptyPortalStorefrontOrderDetails;
  const identifierPolicy = cart?.identifierPolicy ?? DEFAULT_ORDER_IDENTIFIER_POLICY;
  const currentReview = !draftForCart && !fulfillmentDraftForCart && review?.cartVersion === cart?.version ? review : null;
  const canOrder = sessionQuery.data?.permissions.canPlaceOrders === true && cart?.canOrder !== false;
  const orderingBlockedReason = cart?.orderingBlockedReason ?? sessionQuery.data?.permissions.orderingBlockedReason;

  function refreshOrderingAccess(cause: unknown) {
    if (cause instanceof PortalApiError && cause.status === 403) {
      void queryClient.invalidateQueries({ queryKey: ['/api/portal/me'] });
      void queryClient.invalidateQueries({ queryKey: ['/api/portal/cart'] });
    }
    if (cause instanceof PortalApiError && cause.status === 409) {
      void queryClient.invalidateQueries({ queryKey: ['/api/portal/cart'] });
    }
  }

  function editDetails(change: (current: PortalStorefrontDetailsUpdate) => PortalStorefrontDetailsUpdate) {
    if (!cart?.id) return;
    const { id, version } = cart;
    setSavedMessage(null);
    setDraft(current => change(current?.cartId === id ? current : {
      cartId: id, version, orderDetails: cart.orderDetails ?? emptyPortalStorefrontOrderDetails, lineTitles: {},
    }));
  }

  function editHeader(field: keyof PortalStorefrontOrderDetails, value: string) {
    editDetails(current => ({ ...current, orderDetails: { ...current.orderDetails, [field]: value || null } }));
  }

  async function saveDetails() {
    if (!draftForCart) return;
    const saved = await portalCartRequest<PortalCartDto>('/details', 'PATCH', draftForCart);
    queryClient.setQueryData(['/api/portal/cart'], saved);
    setDraft(null);
    setReview(null);
    submissionKey.current = null;
    setSavedMessage('Order details saved.');
    return saved;
  }

  function editFulfillment(choice: PortalStorefrontFulfillment) {
    if (!cart?.id) return;
    setSavedMessage(null);
    setFulfillmentDraft({ cartId: cart.id, version: fulfillmentDraftForCart?.version ?? cart.version, choice });
  }

  async function saveFulfillment(version = fulfillmentDraftForCart?.version) {
    if (!fulfillmentDraftForCart) return;
    const saved = await portalCartRequest<PortalCartDto>('/fulfillment', 'PATCH', {
      cartId: fulfillmentDraftForCart.cartId, version, fulfillment: fulfillmentDraftForCart.choice,
    });
    queryClient.setQueryData(['/api/portal/cart'], saved);
    setFulfillmentDraft(null);
    setReview(null);
    submissionKey.current = null;
    setSavedMessage('Fulfillment saved.');
    return saved;
  }

  async function run(action: () => Promise<unknown>) {
    if (busy || !canOrder) return;
    setBusy(true);
    setError(null);
    try {
      await action();
      setReview(null);
      submissionKey.current = null;
      await queryClient.invalidateQueries({ queryKey: ['/api/portal/cart'] });
    } catch (cause) {
      refreshOrderingAccess(cause);
      setError(cause instanceof Error ? cause.message : 'Could not update the cart. Please retry.');
    } finally { setBusy(false); }
  }

  async function requestReview() {
    if (busy || !canOrder) return;
    setBusy(true);
    setError(null);
    try {
      const savedDetails = await saveDetails();
      const shippingVersion = savedDetails && draftForCart?.version === fulfillmentDraftForCart?.version
        ? savedDetails.version : fulfillmentDraftForCart?.version;
      await saveFulfillment(shippingVersion);
      const next = await portalCartRequest<PortalCartReviewDto>('/review', 'POST');
      setReview(next);
      submissionKey.current = crypto.randomUUID();
    } catch (cause) {
      refreshOrderingAccess(cause);
      setReview(null);
      setError(cause instanceof Error ? cause.message : 'Could not calculate checkout totals.');
    } finally { setBusy(false); }
  }

  async function placeOrder() {
    if (busy || !currentReview || !canOrder) return;
    setBusy(true);
    setError(null);
    try {
      const key = submissionKey.current ?? crypto.randomUUID();
      submissionKey.current = key;
      const result = await portalCartRequest<PortalCartSubmitDto>('/submit', 'POST', {
        reviewToken: currentReview.reviewToken, submissionKey: key,
      });
      if (result.status === 'changed') {
        setReview(result.review);
        submissionKey.current = crypto.randomUUID();
        setError('Checkout changed. Review the updated Order details and total, then place the Order again.');
      } else {
        setPlaced(result);
        setReview(null);
        await queryClient.invalidateQueries({ queryKey: ['/api/portal/cart'] });
        await queryClient.invalidateQueries({ queryKey: ['/api/portal/orders'] });
      }
    } catch (cause) {
      refreshOrderingAccess(cause);
      // Keep the same submission key after a timeout, so a retry can only
      // recover the original Order. Re-review on a confirmed cart conflict.
      if (cause instanceof PortalApiError && cause.status === 409) {
        setReview(null);
        submissionKey.current = null;
      }
      setError(cause instanceof Error ? cause.message : 'Order submission failed. Retry safely.');
    } finally { setBusy(false); }
  }

  if (placed) return <div className="mx-auto max-w-3xl space-y-5">
    <h1 className="text-2xl font-semibold">Order received</h1>
    <Card><CardContent className="space-y-3 py-6">
      <p className="font-semibold">Order {placed.orderNumber}</p>
      <p>Total: {money(placed.totalCents, placed.currency)} · {placed.fulfillmentMethod === 'ship' ? 'Shipping' : 'Pickup'}</p>
      <p>{placed.artworkStatus}. Production will begin after staff intake and approval.</p>
      <p>No payment was taken and no Invoice was sent during checkout.</p>
      <Button asChild><Link to={`/portal/orders/${encodeURIComponent(placed.orderId)}`}>View Order</Link></Button>
    </CardContent></Card>
  </div>;

  return <div className="mx-auto max-w-5xl space-y-5">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div><h1 className="flex items-center gap-2 text-2xl font-semibold"><ShoppingCart className="h-6 w-6" />Cart</h1>
        {!cart?.shipping && fulfillment.method === 'pickup' ? <p className="text-sm text-muted-foreground">Pickup only for this account.</p> : null}</div>
      <Button asChild variant="outline"><Link to="/portal/store">Continue shopping</Link></Button>
    </header>
    {error ? <p role="alert" className="rounded-md border border-destructive/40 p-3 text-sm text-destructive">{error}</p> : null}
    {sessionQuery.data && !canOrder ? <p className="rounded-md border p-3 text-sm">{orderingBlockedReason ?? 'A Buyer or Company Admin portal account is required to order.'}</p> : null}
    {cartQuery.isPending ? <Loader2 className="animate-spin" aria-label="Loading cart" /> : cartQuery.isError ?
      <p role="alert">Could not load your cart. <Button variant="outline" onClick={() => void cartQuery.refetch()}>Retry</Button></p> :
      !cart?.lines.length ? <Card><CardContent className="py-8 text-center">Your cart is empty.</CardContent></Card> : <>
      <Card>
        <CardHeader><CardTitle className="text-base">Order details</CardTitle></CardHeader>
        <CardContent className="space-y-3 text-sm">
          <p className="text-muted-foreground">{ORDER_IDENTIFIER_POLICY_LABELS[identifierPolicy]}.</p>
          <div className="grid gap-3 sm:grid-cols-3">
            <label className="space-y-1 font-medium">Job Label
              <Input value={details.label ?? ''} maxLength={PORTAL_ORDER_LABEL_MAX}
                required={identifierPolicy === 'label_required'} disabled={busy || !canOrder}
                onChange={event => editHeader('label', event.target.value)} />
            </label>
            <label className="space-y-1 font-medium">Customer PO number
              <Input value={details.poNumber ?? ''} maxLength={PORTAL_ORDER_PO_MAX}
                required={identifierPolicy === 'po_required'} disabled={busy || !canOrder}
                onChange={event => editHeader('poNumber', event.target.value)} />
            </label>
            <label className="space-y-1 font-medium">{fulfillment.method === 'ship' ? 'Requested completion date' : 'Requested pickup date'}
              <Input type="date" value={details.requestedDate ?? ''} disabled={busy || !canOrder}
                aria-describedby="pickup-date-hint" onChange={event => editHeader('requestedDate', event.target.value)} />
              <span id="pickup-date-hint" className="block text-xs font-normal text-muted-foreground">Optional. The shop will confirm availability.</span>
            </label>
          </div>
          {draftForCart ? <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" disabled={busy || !canOrder} onClick={() => void run(async () => {
              const saved = await saveDetails();
              if (saved && fulfillmentDraftForCart?.version === draftForCart.version) {
                setFulfillmentDraft({ ...fulfillmentDraftForCart, version: saved.version });
              }
            })}>Save Order details</Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setDraft(null); setError(null); }}>Discard edits</Button>
          </div> : null}
          {savedMessage ? <p role="status" className="text-muted-foreground">{savedMessage}</p> : null}
        </CardContent>
      </Card>
      <PortalCartFulfillment value={fulfillment} available={cart.shipping} disabled={busy || !canOrder}
        dirty={!!fulfillmentDraftForCart} onChange={editFulfillment}
        onSave={() => void run(async () => {
          const saved = await saveFulfillment();
          if (saved && draftForCart && draftForCart.version === fulfillmentDraftForCart?.version) {
            setDraft({ ...draftForCart, version: saved.version });
          }
        })}
        onDiscard={() => { setFulfillmentDraft(null); setError(null); }} />
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_300px]">
        <div className="space-y-3">{cart.lines.map((line, index) => <Card key={line.id}><CardHeader><CardTitle className="text-base">{line.productName}</CardTitle></CardHeader>
          <CardContent className="space-y-3 text-sm">
            <p>Quantity {line.quantity}{line.widthIn && line.heightIn ? ` · ${line.widthIn} × ${line.heightIn} in` : ''}</p>
            {Object.keys(line.selections).length ? <p className="text-muted-foreground">Options: {Object.entries(line.selections).map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(', ') : String(value)}`).join(' · ')}</p> : null}
            <label className="block space-y-1 font-medium">Job description for item {index + 1}
              <Input placeholder="Optional" maxLength={PORTAL_LINE_TITLE_MAX} disabled={busy || !canOrder}
                value={draftForCart && Object.hasOwn(draftForCart.lineTitles, line.id) ? draftForCart.lineTitles[line.id] ?? '' : line.customTitle ?? ''}
                onChange={event => {
                  const title = event.target.value;
                  editDetails(current => ({ ...current, lineTitles: { ...current.lineTitles, [line.id]: title || null } }));
                }} />
            </label>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" asChild><Link to={`/portal/store/${encodeURIComponent(line.productId)}?cartLine=${encodeURIComponent(line.id)}`}>Edit configuration</Link></Button>
              <Button size="sm" variant="outline" disabled={busy || !canOrder} onClick={() => void run(() => portalCartRequest<PortalCartDto>(`/items/${encodeURIComponent(line.id)}`, 'DELETE'))}>Remove</Button>
            </div>
            <div className="border-t pt-3">
              <p className="mb-2 font-medium">Artwork for this item</p>
              {cart.files.filter(file => file.lineId === line.id).map(file => <div key={file.id} className="flex items-center justify-between gap-2 py-1">
                <span className="truncate">{file.fileName} · Pending staff review</span>
                <Button size="sm" variant="ghost" disabled={busy || !canOrder} onClick={() => void run(() => portalCartRequest<PortalCartDto>(`/files/${encodeURIComponent(file.id)}`, 'DELETE'))}>Remove</Button>
              </div>)}
              <p className="mb-2 text-xs text-muted-foreground">PDF, JPG, PNG, or TIFF.</p>
              <PortalArtworkUpload destination={{ kind: 'cart', id: line.id }} disabled={busy || !canOrder} onActivity={setArtworkBusy}
                onComplete={async () => {
                  setReview(null);
                  submissionKey.current = null;
                  await queryClient.invalidateQueries({ queryKey: ['/api/portal/cart'] });
                }} />
              <p className="mt-1 text-xs text-muted-foreground">You may send artwork later unless this Product requires it.</p>
            </div>
          </CardContent></Card>)}</div>
        <Card className="h-fit"><CardHeader><CardTitle className="text-base">Checkout</CardTitle></CardHeader><CardContent className="space-y-3 text-sm">
          <p>{fulfillment.method === 'ship' ? 'Review shipping charges before placing your Order.' : 'Pickup at the shop. Tax is calculated using the current policy.'}</p>
          {!currentReview ? <Button className="w-full" disabled={busy || !canOrder} onClick={() => void requestReview()}>{busy ? 'Calculating…' : 'Review totals'}</Button> : <>
            {currentReview.pickupLocation ? <>
              <p className="font-medium">{currentReview.pickupLocation.name}</p>
              <p>{currentReview.pickupLocation.line1}, {currentReview.pickupLocation.city}, {currentReview.pickupLocation.state} {currentReview.pickupLocation.postalCode}</p>
            </> : null}
            {currentReview.shipping ? <>
              <p className="font-medium">Ship to</p>
              <PortalShippingAddress address={currentReview.shipping.destination} />
              <p>{currentReview.shipping.carrier ?? 'Carrier selected by the shop'} · Shop-arranged carrier billing</p>
              {currentReview.shipping.blindSender ? <>
                <p className="font-medium">Blind shipping return address</p>
                <PortalShippingAddress address={currentReview.shipping.blindSender} />
              </> : null}
            </> : null}
            {currentReview.orderDetails?.label ? <p className="break-words">Job Label: {currentReview.orderDetails.label}</p> : null}
            {currentReview.orderDetails?.poNumber ? <p className="break-words">Customer PO: {currentReview.orderDetails.poNumber}</p> : null}
            {currentReview.orderDetails?.requestedDate ? <p>Requested {currentReview.fulfillmentMethod === 'ship' ? 'completion' : 'pickup'}: {formatOrderDeadline(dateOnlyDeadline(currentReview.orderDetails.requestedDate))} · Awaiting confirmation</p> : null}
            {currentReview.lines.map(line => <div key={line.id}>
              <p className="flex justify-between gap-2"><span>{line.productName} × {line.quantity}</span><span>{money(line.totalCents, currentReview.currency)}</span></p>
              {line.customTitle ? <p className="break-words text-muted-foreground">{line.customTitle}</p> : null}
            </div>)}
            <p className="flex justify-between"><span>Subtotal</span><span>{money(currentReview.subtotalCents, currentReview.currency)}</span></p>
            <p className="flex justify-between"><span>Tax</span><span>{money(currentReview.taxCents, currentReview.currency)}</span></p>
            {currentReview.fulfillmentMethod === 'ship' ? <p className="flex justify-between"><span>Shipping</span>
              <span>{currentReview.shippingCents ? money(currentReview.shippingCents, currentReview.currency) : 'No charge'}</span>
            </p> : null}
            <p className="flex justify-between font-semibold"><span>Total</span><span>{money(currentReview.totalCents, currentReview.currency)}</span></p>
            {currentReview.paymentTerms ? <p className="flex justify-between"><span>Invoice terms</span><span>{customerPaymentTermsLabel(currentReview.paymentTerms)}</span></p> : null}
            <p className="text-xs text-muted-foreground">Placing this Order creates an Invoice for staff review. It does not charge you or send the Invoice.</p>
            <Button className="w-full" disabled={busy || !canOrder} onClick={() => void placeOrder()}>{busy ? 'Placing Order…' : 'Place Order'}</Button>
            <Button className="w-full" variant="outline" disabled={busy} onClick={() => void requestReview()}>Refresh totals</Button>
          </>}
        </CardContent></Card>
      </div></>}
  </div>;
}
