import React, { useState, useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams, useNavigate, useLocation } from "react-router-dom";
import { ROUTES } from "@/config/routes";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { Edit, Package, FileText } from "lucide-react";
import { format } from "date-fns";
import { QuoteSourceBadge } from "@/components/quote-source-badge";
import { useAuth } from "@/hooks/useAuth";
import { Page, PageHeader, ContentLayout, DataCard, StatusPill } from "@/components/titan";
import { useToast } from "@/hooks/use-toast";
import { ConvertQuoteToOrderDialog, type ConvertQuoteFormValues } from "@/components/convert-quote-to-order-dialog";
import { useConvertQuoteToOrder } from "@/hooks/useOrders";
import { QuoteAttachmentsPanel } from "@/components/QuoteAttachmentsPanel";
import { TimelinePanel } from "@/components/TimelinePanel";
import { QuoteWorkflowBadge } from "@/components/QuoteWorkflowBadge";
import { QuoteWorkflowActions } from "@/components/QuoteWorkflowActions";
import { useQuoteWorkflowState } from "@/hooks/useQuoteWorkflowState";
import { buildReferrer } from "@/lib/nav/smartBack";
import BackNavControls from "@/components/BackNavControls";
import { resolveDocumentDisplayNumber } from "@shared/documentNumbering";
import type { QuoteWithRelations } from "@shared/schema";

type QuoteDetailRouteParams = {
  id?: string;
  quoteId?: string;
};

type InboundReviewLink = {
  inboundRecordId: string;
  status: string;
  reviewOutcome: string | null;
  isActive: boolean;
  convertedLineItemCount: number | null;
  skippedLineItemCount: number | null;
  sourceType: string;
  sourceLabel: string | null;
  subject: string | null;
  senderName: string | null;
  senderEmail: string | null;
  receivedAt: string;
};

function InboundReviewBadge({ inboundReview }: { inboundReview?: InboundReviewLink | null }) {
  if (!inboundReview?.isActive) return null;

  const skipped = inboundReview.skippedLineItemCount ?? 0;

  return (
    <Badge
      variant="secondary"
      title={
        skipped > 0
          ? `${skipped} inbound line item${skipped === 1 ? "" : "s"} were skipped during quote draft creation.`
          : "Created from an inbound review record that remains available as the intake artifact."
      }
    >
      Inbound Review
    </Badge>
  );
}

export default function QuoteDetail() {
  const params = useParams<QuoteDetailRouteParams>();
  const navigate = useNavigate();
  const location = useLocation();
  const quoteId = params.quoteId ?? params.id ?? null;
  const { user } = useAuth();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [isRevising, setIsRevising] = useState(false);
  const [timelineOpen, setTimelineOpen] = useState(false);

  const isInternalUser = user && ['admin', 'owner', 'manager', 'employee'].includes(user.role || '');

  if (!quoteId) {
    console.error("[QuoteDetail] Missing quoteId in route params", { params });
    return (
      <div className="container mx-auto p-6">
        <p className="text-destructive">
          Unable to load quote: invalid or missing quote ID.
        </p>
      </div>
    );
  }

  const { data: quote, isLoading } = useQuery<QuoteWithRelations & { inboundReview?: InboundReviewLink | null }>({
    queryKey: ["/api/quotes", quoteId],
    queryFn: async () => {
      if (!quoteId) throw new Error("Quote ID is required");
      const response = await fetch(`/api/quotes/${quoteId}`, { credentials: "include" });
      if (!response.ok) {
        const text = await response.text();
        throw new Error(`${response.status}: ${text}`);
      }
      return response.json();
    },
    enabled: !!quoteId,
  });

  // Some deployments return a `convertedToOrderId` field; keep this optional in the UI without changing backend types.
  const convertedToOrderId =
    (quote as (QuoteWithRelations & { convertedToOrderId?: string | null }) | undefined)?.convertedToOrderId ?? null;

  // Get effective workflow state
  const workflowState = useQuoteWorkflowState(quote);

  const convertToOrder = useConvertQuoteToOrder(quoteId);
  const [showConvertDialog, setShowConvertDialog] = useState(false);

  const handleConvertToOrder = (values: ConvertQuoteFormValues) => {
    convertToOrder.mutate({
      selectedLineIds: values.selectedLineIds,
      expectedSourceFingerprint: values.expectedSourceFingerprint,
      deadlineJson: values.deadlineJson,
      dueDate: values.dueDate || undefined,
      promisedDate: values.promisedDate || undefined,
      priority: values.priority || undefined,
      notesInternal: values.notes || undefined,
    });
  };

  const handleBack = () => {
    if (quote?.source === 'customer_quick_quote' && !isInternalUser) {
      navigate(ROUTES.portal.myQuotes);
    } else if (isInternalUser) {
      navigate(ROUTES.quotes.list);
    } else {
      navigate(ROUTES.dashboard);
    }
  };

  if (isLoading) {
    return (
      <Page>
        <ContentLayout className="space-y-4">
          <Skeleton className="h-32 w-full bg-titan-bg-card-elevated" />
          <Skeleton className="h-96 w-full bg-titan-bg-card-elevated" />
        </ContentLayout>
      </Page>
    );
  }

  if (!quote) {
    return (
      <Page>
        <ContentLayout>
          <DataCard className="bg-titan-bg-card border-titan-border-subtle">
            <div className="py-16 text-center">
              <FileText className="w-12 h-12 mx-auto mb-4 text-titan-text-muted" />
              <p className="text-titan-text-secondary">Quote not found</p>
              <Button
                onClick={handleBack}
                className="mt-4 bg-titan-accent hover:bg-titan-accent-hover text-white rounded-titan-md"
              >
                Go Back
              </Button>
            </div>
          </DataCard>
        </ContentLayout>
      </Page>
    );
  }

  const partialConversion = Boolean(quote.conversionManifest && !convertedToOrderId);
  const isApprovedLocked = partialConversion || workflowState === 'approved' || workflowState === 'converted';
  const displayLineItems = (() => {
    const lineItems = quote.lineItems ?? [];
    const byId = new Map(lineItems.map((item: any) => [String(item.id), item] as const));
    const childrenByParent = new Map<string, typeof lineItems>();
    const roots: typeof lineItems = [];
    for (const item of lineItems) {
      const parentId = (item as any).parentLineItemId as string | null | undefined;
      if (parentId && byId.has(String(parentId))) {
        const children = childrenByParent.get(String(parentId)) ?? [];
        children.push(item);
        childrenByParent.set(String(parentId), children);
      } else {
        roots.push(item);
      }
    }
    return roots.flatMap((parent) => [parent, ...(childrenByParent.get(String(parent.id)) ?? [])]);
  })();
  const lockedHint = partialConversion ? 'Partially converted. Convert the remaining lines from this saved quote.' : workflowState === 'approved'
    ? 'Approved quotes are locked. Revise to change.'
    : workflowState === 'converted'
    ? 'This quote has been converted to an order.'
    : '';

  const handleReviseQuote = async () => {
    if (!quote?.id || isRevising) return;
    setIsRevising(true);
    try {
      const response = await fetch(`/api/quotes/${quote.id}/revise`, {
        method: 'POST',
        credentials: 'include',
      });
      const json = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(json?.message || json?.error || 'Failed to revise quote');
      }
      const newQuoteId = json?.id;
      if (!newQuoteId) {
        throw new Error('Server did not return a new quote id');
      }
      queryClient.invalidateQueries({ queryKey: ['/api/quotes'] });
      toast({
        title: 'Revision created',
        description: json?.quoteNumber ? `Created Quote #${json.quoteNumber}` : 'New draft quote created.',
      });
      navigate(ROUTES.quotes.detail(newQuoteId));
    } catch (err: any) {
      toast({
        title: 'Could not revise quote',
        description: err?.message || 'Please try again.',
        variant: 'destructive',
      });
    } finally {
      setIsRevising(false);
    }
  };

  return (
    <Page>
      <PageHeader
        title={`Quote ${resolveDocumentDisplayNumber({
          displayNumber: (quote as any).displayNumber,
          numberCore: (quote as any).numberCore,
          legacyNumber: quote.quoteNumber,
        }) || 'N/A'}`}
        subtitle={`Created ${format(new Date(quote.createdAt), 'MMMM d, yyyy')}`}
        className="pb-3"
        backButton={
          <BackNavControls onBack={handleBack} />
        }
        actions={
          <div className="flex items-center gap-2">
            {workflowState && <QuoteWorkflowBadge state={workflowState} />}
            <QuoteSourceBadge source={quote.source} />
            <InboundReviewBadge inboundReview={quote.inboundReview} />
            {isInternalUser && quote.source === 'internal' && !isApprovedLocked && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => navigate(ROUTES.quotes.edit(quote.id))}
                className="border-titan-border text-titan-text-secondary hover:text-titan-text-primary hover:bg-titan-bg-card-elevated rounded-titan-md"
              >
                <Edit className="w-4 h-4 mr-2" />
                Edit Quote
              </Button>
            )}
            {isInternalUser && quote.source === 'internal' && isApprovedLocked && (
              <Button
                variant="outline"
                size="sm"
                disabled
                title={lockedHint}
                className="border-titan-border text-titan-text-secondary rounded-titan-md"
              >
                <Edit className="w-4 h-4 mr-2" />
                Edit Quote
              </Button>
            )}
            {isInternalUser && isApprovedLocked && (
              <Button
                size="sm"
                variant="outline"
                onClick={handleReviseQuote}
                disabled={isRevising}
                className="border-titan-border text-titan-text-secondary hover:text-titan-text-primary hover:bg-titan-bg-card-elevated rounded-titan-md"
              >
                {isRevising ? 'Revising...' : 'Revise Quote'}
              </Button>
            )}
            {quote.status !== 'canceled' && !convertedToOrderId && (
              <Button
                size="sm"
                onClick={() => setShowConvertDialog(true)}
                disabled={convertToOrder.isPending}
                className="bg-titan-accent hover:bg-titan-accent-hover text-white rounded-titan-md"
              >
                <Package className="w-4 h-4 mr-2" />
                {convertToOrder.isPending ? 'Converting...' : 'Convert to Order'}
              </Button>
            )}
            {quote.conversionManifest && isInternalUser && (
              <Button variant="outline" onClick={() => setShowConvertDialog(true)}>View converted lines</Button>
            )}
            {convertedToOrderId && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => navigate(ROUTES.orders.detail(convertedToOrderId), { state: { referrer: buildReferrer(location) } })}
                className="border-titan-border text-titan-text-secondary hover:text-titan-text-primary hover:bg-titan-bg-card-elevated rounded-titan-md"
              >
                <Package className="w-4 h-4 mr-2" />
                View Order
              </Button>
            )}
            {isApprovedLocked && (
              <span className="text-xs text-titan-text-muted" title={lockedHint}>
                {lockedHint}
              </span>
            )}
          </div>
        }
      />

      <ContentLayout className="space-y-4">
        {/* Workflow Actions */}
        {isInternalUser && workflowState && (
          <DataCard className="bg-titan-bg-card border-titan-border-subtle">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-titan-sm font-medium text-titan-text-primary">Workflow Actions</h3>
                <p className="text-titan-xs text-titan-text-muted mt-0.5">
                  Manage quote status and transitions
                </p>
              </div>
              <QuoteWorkflowActions
                quoteId={quote.id}
                currentState={workflowState}
                hasOrder={!!convertedToOrderId}
                onTransitionComplete={() => {
                  queryClient.invalidateQueries({ queryKey: ["/api/quotes", quoteId] });
                }}
              />
            </div>
          </DataCard>
        )}

        {isInternalUser && quote.inboundReview && (
          <DataCard title="Internal Source" className="bg-titan-bg-card border-titan-border-subtle">
            <div className="grid gap-3 text-titan-sm md:grid-cols-2">
              <div><span className="text-titan-text-muted">Source type: </span><span className="text-titan-text-primary">Inbound Order</span></div>
              <div><span className="text-titan-text-muted">Inbound record: </span><span className="break-all font-mono text-titan-text-primary">{quote.inboundReview.inboundRecordId}</span></div>
              <div><span className="text-titan-text-muted">Subject: </span><span className="text-titan-text-primary">{quote.inboundReview.subject || "—"}</span></div>
              <div><span className="text-titan-text-muted">Sender: </span><span className="text-titan-text-primary">{[quote.inboundReview.senderName, quote.inboundReview.senderEmail].filter(Boolean).join(" · ") || "—"}</span></div>
              <div><span className="text-titan-text-muted">Received: </span><span className="text-titan-text-primary">{quote.inboundReview.receivedAt ? format(new Date(quote.inboundReview.receivedAt), "MMMM d, yyyy h:mm a") : "—"}</span></div>
              <div className="md:text-right">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => navigate(`${ROUTES.inboundOrders.list}?recordId=${encodeURIComponent(quote.inboundReview!.inboundRecordId)}`)}
                >
                  View original email and attachments
                </Button>
              </div>
            </div>
          </DataCard>
        )}

        {/* Quote Info Cards */}
        <div className="grid lg:grid-cols-3 gap-4">
          <div className="lg:col-span-2 grid md:grid-cols-2 gap-4">
            <DataCard
              title="Ship To"
              className="bg-titan-bg-card border-titan-border-subtle"
            >
              <div className="space-y-1 text-titan-sm">
                {quote.shipToName ? (
                  <>
                    <div className="font-medium text-titan-text-primary">{quote.shipToName}</div>
                    {quote.shipToCompany && (
                      <div className="text-titan-text-secondary">{quote.shipToCompany}</div>
                    )}
                    {quote.shipToAddress1 && (
                      <div className="text-titan-text-secondary">{quote.shipToAddress1}</div>
                    )}
                    {quote.shipToAddress2 && (
                      <div className="text-titan-text-secondary">{quote.shipToAddress2}</div>
                    )}
                    {(quote.shipToCity || quote.shipToState || quote.shipToPostalCode) && (
                      <div className="text-titan-text-secondary">
                        {quote.shipToCity && `${quote.shipToCity}, `}
                        {quote.shipToState && `${quote.shipToState} `}
                        {quote.shipToPostalCode}
                      </div>
                    )}
                    {quote.shippingMethod && (
                      <div className="mt-2">
                        <Badge variant="outline" className="border-titan-border text-titan-text-secondary">
                          {quote.shippingMethod}
                        </Badge>
                      </div>
                    )}
                  </>
                ) : (
                  <div className="text-titan-text-muted">—</div>
                )}
              </div>
            </DataCard>

            <DataCard
              title="Quote Information"
              className="bg-titan-bg-card border-titan-border-subtle"
            >
              <div className="space-y-2 text-titan-sm">
                <div>
                  <span className="text-titan-text-muted">Created by: </span>
                  <span className="text-titan-text-primary">
                    {quote.user ? `${quote.user.firstName || ''} ${quote.user.lastName || ''}`.trim() || quote.user.email : '—'}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-titan-text-muted">Source: </span>
                  <QuoteSourceBadge source={quote.source} />
                </div>
              </div>
            </DataCard>
          </div>

          <div className="space-y-4">
            <DataCard
              title="Bill To"
              className="bg-titan-bg-card border-titan-border-subtle"
            >
              <div className="space-y-1 text-titan-sm">
                {quote.billToName ? (
                  <>
                    <div className="font-medium text-titan-text-primary">{quote.billToName}</div>
                    {quote.billToCompany && (
                      <div className="text-titan-text-secondary">{quote.billToCompany}</div>
                    )}
                    {quote.billToAddress1 && (
                      <div className="text-titan-text-secondary">{quote.billToAddress1}</div>
                    )}
                    {quote.billToAddress2 && (
                      <div className="text-titan-text-secondary">{quote.billToAddress2}</div>
                    )}
                    {(quote.billToCity || quote.billToState || quote.billToPostalCode) && (
                      <div className="text-titan-text-secondary">
                        {quote.billToCity && `${quote.billToCity}, `}
                        {quote.billToState && `${quote.billToState} `}
                        {quote.billToPostalCode}
                      </div>
                    )}
                    {quote.billToPhone && (
                      <div className="text-titan-text-secondary">{quote.billToPhone}</div>
                    )}
                    {quote.billToEmail && (
                      <div className="text-titan-text-secondary">{quote.billToEmail}</div>
                    )}
                  </>
                ) : (
                  <div className="text-titan-text-muted">{quote.customerName || '—'}</div>
                )}
              </div>
            </DataCard>

            {quote?.id && (
              <div className="mt-4">
                <DataCard
                  title="Timeline"
                  noPadding={!timelineOpen}
                  headerActions={
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 text-titan-text-secondary hover:text-titan-text-primary hover:bg-titan-bg-card-elevated rounded-titan-md"
                      onClick={() => setTimelineOpen((v) => !v)}
                    >
                      {timelineOpen ? "Hide" : "Show"}
                    </Button>
                  }
                  className="bg-titan-bg-card border-titan-border-subtle"
                >
                  {timelineOpen ? (
                    <TimelinePanel quoteId={quote.id} orderId={convertedToOrderId ?? undefined} limit={100} />
                  ) : null}
                </DataCard>
              </div>
            )}
          </div>
        </div>

        {/* Two Column Layout: Main Content + Sidebar */}
        <div className="grid lg:grid-cols-3 gap-6">
          {/* Main Content - Left Column (Line Items + Totals) */}
          <div className="lg:col-span-2 space-y-4">
            {/* Line Items */}
            <DataCard
              title="Line Items"
              className="bg-titan-bg-card border-titan-border-subtle"
            >
              <div className="rounded-titan-lg border border-titan-border-subtle overflow-hidden">
                <Table>
                  <TableHeader>
                    <TableRow className="bg-titan-bg-card-elevated border-b border-titan-border-subtle">
                      <TableHead className="text-titan-text-secondary">Product</TableHead>
                      <TableHead className="text-titan-text-secondary">Variant</TableHead>
                      <TableHead className="text-titan-text-secondary">Dimensions</TableHead>
                      <TableHead className="text-center text-titan-text-secondary">Quantity</TableHead>
                      <TableHead className="text-right text-titan-text-secondary">Price</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {displayLineItems.map((item: any, idx: number) => (
                      <TableRow key={item.id} className="border-b border-titan-border-subtle hover:bg-titan-bg-card-elevated/50">
                        <TableCell>
                          <div className={item.parentLineItemId ? "ml-4 border-l-2 border-titan-accent/40 pl-3" : ""}>
                          <div className="font-medium text-titan-text-primary">{item.productName}</div>
                          {item.lineItemRole === "child" && <Badge variant="outline" className="mt-1">Add-on</Badge>}
                          {item.selectedOptions && item.selectedOptions.length > 0 && (
                            <div className="text-xs text-titan-text-muted mt-1">
                              {item.selectedOptions.map((opt: any) => (
                                <span key={opt.optionId} className="mr-2">
                                  {opt.optionName}
                                  {typeof opt.value !== 'boolean' && `: ${opt.value}`}
                                  {typeof opt.note === 'string' && opt.note.trim() !== '' && ` (${opt.note.trim()})`}
                                </span>
                              ))}
                            </div>
                          )}
                          </div>
                        </TableCell>
                        <TableCell className="text-titan-text-secondary">
                          {item.variantName || <span className="text-titan-text-muted">—</span>}
                        </TableCell>
                        <TableCell>
                          <span className="font-mono text-titan-sm text-titan-text-secondary">
                            {parseFloat(item.width).toFixed(2)}" × {parseFloat(item.height).toFixed(2)}"
                          </span>
                        </TableCell>
                        <TableCell className="text-center">
                          <Badge variant="outline" className="border-titan-border text-titan-text-secondary">
                            {item.quantity}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-right font-mono font-medium text-titan-text-primary">
                          ${parseFloat(item.linePrice).toFixed(2)}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </DataCard>

            {/* Totals - Now in main content area, bottom left */}
            <DataCard 
              title="Totals"
              className="bg-titan-bg-card border-titan-border-subtle"
            >
              <div className="space-y-2">
                <div className="flex justify-between text-titan-sm">
                  <span className="text-titan-text-muted">Subtotal</span>
                  <span className="font-mono text-titan-text-secondary">${parseFloat(quote.subtotal).toFixed(2)}</span>
                </div>
                {parseFloat(quote.discountAmount) > 0 && (
                  <div className="flex justify-between text-titan-sm">
                    <span className="text-titan-text-muted">Discount</span>
                    <span className="font-mono text-titan-success">
                      -${parseFloat(quote.discountAmount).toFixed(2)}
                    </span>
                  </div>
                )}
                {parseFloat(quote.taxRate ?? "0") > 0 && (
                  <div className="flex justify-between text-titan-sm">
                    <span className="text-titan-text-muted">
                      Tax ({(parseFloat(quote.taxRate ?? "0") * 100).toFixed(2)}%)
                    </span>
                    <span className="font-mono text-titan-text-secondary">
                      ${(parseFloat(quote.subtotal) * parseFloat(quote.taxRate ?? "0")).toFixed(2)}
                    </span>
                  </div>
                )}
                <div className="border-t border-titan-border-subtle pt-2"></div>
                <div className="flex justify-between text-titan-lg font-semibold">
                  <span className="text-titan-text-primary">Total</span>
                  <span className="font-mono text-titan-text-primary">${parseFloat(quote.totalPrice).toFixed(2)}</span>
                </div>
              </div>
            </DataCard>
          </div>

          {/* Sidebar - Right Column (Attachments) */}
          <div className="space-y-4">
            <DataCard
              title="Attachments"
              className="bg-titan-bg-card border-titan-border-subtle"
            >
              <QuoteAttachmentsPanel quoteId={quote.id} locked={isApprovedLocked} />
            </DataCard>
          </div>
        </div>
      </ContentLayout>
      <ConvertQuoteToOrderDialog
        quoteId={quote.id}
        requestedDeadline={quote.deadlineJson?.requested}
        open={showConvertDialog}
        onOpenChange={setShowConvertDialog}
        isLoading={convertToOrder.isPending}
        onSubmit={handleConvertToOrder}
      />
    </Page>
  );
}
