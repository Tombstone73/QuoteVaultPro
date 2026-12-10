import { useState, type ReactNode } from "react";
import { useWorkspace } from "@/contexts/WorkspaceContext";
import { createPortal } from "react-dom";
import { Card, CardContent, CardHeader, CardTitle, CardFooter } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { Save, X, ArrowLeft, Ban, Mail, CheckCircle, Loader2, Eye, Download } from "lucide-react";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import type { QuoteWorkflowState } from "@shared/quoteWorkflow";
import {
    Tooltip,
    TooltipContent,
    TooltipProvider,
    TooltipTrigger,
} from "@/components/ui/tooltip";
import type { Product } from "@shared/schema";
import type { QuoteLineItemDraft } from "../types";
import type { CustomerWithContacts } from "@/components/CustomerSelect";
import type { AfterSaveNavigation } from "@/hooks/useUserPreferences";
import { getQuotePreviewEligibility, getQuoteSendEligibility } from "../quoteActionEligibility";
import { OrderCreateActions } from "./OrderCreateActions";
import { OrderEntrySubtotal } from "./OrderEntryWorkspace";
import { DetailTotalsCard } from "@/components/orders/DetailSurface";
import { OrderDiscountInput } from "./OrderDiscountInput";

type SummaryCardProps = {
    presentation?: "quote" | "order" | "detail";
    showSaveInFooter?: boolean;
    orderActionSettings?: ReactNode;
    showOrderActions?: boolean;
    actionPortalTarget?: Element | null;
    lineItems: QuoteLineItemDraft[];
    products: Product[];
    subtotal: number;
    taxAmount: number;
    grandTotal: number;
    effectiveTaxRate: number;
    discountAmount: number;
    orderDiscountMode?: "amount" | "percent";
    orderDiscountPercent?: number;
    shippingCents?: number | null;
    deliveryMethod: string;
    selectedCustomer: CustomerWithContacts | undefined;
    selectedContactId?: string | null;
    selectedContact?: { id?: string | null; email?: string | null } | null;
    pricingStale?: boolean;
    canSaveQuote: boolean;
    isSaving: boolean;
    hasUnsavedChanges?: boolean;
    canConvertToOrder?: boolean;
    convertToOrderPending?: boolean;
    readOnly?: boolean;
    showConvertToOrder?: boolean;
    showDiscard?: boolean;
    quoteId?: string | null;
    quoteNumber?: number | null;
    quoteStatus?: string | null;
    onSave: () => void;
    onSaveAndBack?: () => void;
    afterSaveNavigation?: AfterSaveNavigation;
    primaryActionLabel?: string;
    primaryActionSavingLabel?: string;
    onConvertToOrder: () => void;
    onPreviewQuote?: () => void;
    onDownloadQuote?: () => void;
    onSendQuote?: () => void;
    onDiscard: () => void;
    onCancelQuote?: () => void;
    onDiscountAmountChange: (next: number) => void;
    onOrderDiscountModeChange?: (next: "amount" | "percent") => void;
    onOrderDiscountPercentChange?: (next: number) => void;
    quoteTaxExempt?: boolean | null;
    quoteTaxRateOverride?: number | null;
    onQuoteTaxExemptChange?: (exempt: boolean | null) => void;
    onQuoteTaxRateOverrideChange?: (rate: number | null) => void;
    workflowState?: QuoteWorkflowState;
    requireApproval?: boolean;
    isInternalUser?: boolean;
    onApprove?: () => void;
    onApproveAndSend?: () => void;
    onRequestApproval?: () => void;
    isApproving?: boolean;
    isApprovingAndSending?: boolean;
    isRequestingApproval?: boolean;
    emailConfigured?: boolean;
};

function QuoteActionPortal({ enabled, target, children }: { enabled: boolean; target?: Element | null; children: ReactNode }) {
    const workspace = useWorkspace();
    if (workspace && !workspace.active) return null;
    if (workspace && target && !workspace.root.current?.contains(target)) return null;
    if (!enabled) return <>{children}</>;
    return target ? createPortal(children, target) : null;
}

export function SummaryCard({
    presentation = "quote",
    showSaveInFooter = true,
    orderActionSettings,
    showOrderActions = true,
    actionPortalTarget,
    lineItems,
    products,
    subtotal,
    taxAmount,
    grandTotal,
    effectiveTaxRate,
    discountAmount,
    orderDiscountMode = "amount",
    orderDiscountPercent = 0,
    shippingCents,
    deliveryMethod,
    selectedCustomer,
    selectedContactId,
    selectedContact,
    pricingStale = false,
    canSaveQuote,
    isSaving,
    hasUnsavedChanges = false,
    canConvertToOrder = true,
    convertToOrderPending,
    readOnly = false,
    showConvertToOrder = true,
    showDiscard = true,
    quoteId,
    quoteNumber,
    quoteStatus,
    onSave,
    onSaveAndBack,
    afterSaveNavigation = "stay",
    primaryActionLabel,
    primaryActionSavingLabel,
    onConvertToOrder,
    onPreviewQuote,
    onDownloadQuote,
    onSendQuote,
    onDiscard,
    onCancelQuote,
    onDiscountAmountChange,
    onOrderDiscountModeChange,
    onOrderDiscountPercentChange,
    quoteTaxExempt,
    quoteTaxRateOverride,
    onQuoteTaxExemptChange,
    onQuoteTaxRateOverrideChange,
    workflowState,
    requireApproval = false,
    isInternalUser = false,
    onApprove,
    onApproveAndSend,
    onRequestApproval,
    isApproving = false,
    isApprovingAndSending = false,
    isRequestingApproval = false,
    emailConfigured,
}: SummaryCardProps) {
    const [showTaxOverride, setShowTaxOverride] = useState(false);
    const safeDiscount = Number.isFinite(discountAmount) ? Math.max(0, discountAmount) : 0;
    const isTaxExempt = quoteTaxExempt === true || (quoteTaxExempt === null && selectedCustomer?.isTaxExempt);
    const displayTaxRate = quoteTaxRateOverride != null 
        ? quoteTaxRateOverride 
        : (selectedCustomer?.taxRateOverride != null 
            ? Number(selectedCustomer.taxRateOverride) 
            : effectiveTaxRate);
    
    // Determine if quote has a number assigned (fail-soft)
    const hasQuoteNumber = Boolean(quoteNumber);
    
    // Only show Cancel button for quotes with numbers that are drafts
    const showCancelQuote = hasQuoteNumber && quoteStatus === 'draft' && onCancelQuote;

    // Approval workflow logic (independent of Edit Mode)
    const isDraft = workflowState === 'draft';
    const isPendingApproval = workflowState === 'pending_approval';
    const isSent = workflowState === 'sent';
    
    // Draft state with approval required
    const showRequestApproval = requireApproval && isDraft && !isInternalUser;
    const showApprovalActions = requireApproval && (isDraft || isPendingApproval) && isInternalUser;
    
    // Pending approval state for non-approvers
    const showPendingApprovalHint = requireApproval && isPendingApproval && !isInternalUser;
    
    // Draft state for non-approvers
    const showApprovalRequiredHint = requireApproval && isDraft && !isInternalUser;
    
    // Hide Email Quote in draft/pending_approval when approval required
    const hideEmailInDraft = requireApproval && (isDraft || isPendingApproval);
    const previewEligibility = getQuotePreviewEligibility({ quoteId, isSaving, lineItems });
    const sendEligibility = getQuoteSendEligibility({
        quoteId,
        isSaving,
        lineItems,
        selectedCustomer,
        selectedContactId,
        selectedContact,
        workflowState,
        requireApproval,
        emailConfigured,
    });
    const previewDisabled = !previewEligibility.enabled || !onPreviewQuote;
    const previewDisabledReason = !onPreviewQuote
        ? "Quote PDF preview is unavailable."
        : previewEligibility.reason;
    const sendDisabled = sendEligibility.actionState === "blocked" || !sendEligibility.enabled || !onSendQuote;
    const sendDisabledReason = !onSendQuote
        ? sendEligibility.reason ?? "Quote email sending is not configured."
        : sendEligibility.reason;
    const TotalsContainer = presentation === "detail" ? DetailTotalsCard : Card;
    
    return (
        <TotalsContainer className={presentation === "order" || presentation === "detail" ? "min-w-0 rounded-lg border border-border/60 bg-card shadow-sm" : "rounded-lg border border-border/40 bg-card/50"}>
            {(presentation === "order" || presentation === "detail") && (
                <CardHeader className="px-4 py-3">
                    <CardTitle className="text-base font-medium">Totals</CardTitle>
                </CardHeader>
            )}
            <CardContent className={presentation === "detail" ? "space-y-2 px-4 pb-4 pt-0" : presentation === "order" ? "space-y-3 px-4 pb-4 pt-0" : "space-y-4 px-4 py-3 pt-4"}>
                {/* Dev-only diagnostics */}
                {import.meta.env.DEV && presentation === "quote" && (
                    <div className="bg-muted/50 text-muted-foreground p-2 mb-3 font-mono text-xs rounded border border-border/40">
                        <div className="font-bold text-sm mb-1">Dev Diagnostics:</div>
                        <div>Line Items: {lineItems.length} ({lineItems.filter(li => li.status === 'draft').length} draft, {lineItems.filter(li => li.status === 'canceled').length} canceled)</div>
                    </div>
                )}

                {presentation === "order" ? <OrderEntrySubtotal amount={subtotal} /> : <div className="flex justify-between text-sm">
                    <span className="text-muted-foreground">Subtotal</span>
                    <span className={presentation === "detail" ? "tabular-nums" : "font-mono font-medium"}>${subtotal.toFixed(2)}</span>
                </div>}

                <div className="flex items-center justify-between text-sm">
                    <span className="text-muted-foreground">Discount</span>
                    {readOnly ? (
                        <span className={safeDiscount > 0 ? (presentation === "detail" ? "tabular-nums text-green-600" : "font-mono text-green-600") : (presentation === "detail" ? "text-muted-foreground" : "font-mono text-muted-foreground")}>
                            {safeDiscount > 0 ? `-${safeDiscount.toFixed(2)}` : "—"}
                        </span>
                    ) : presentation === "order" ? (
                        <OrderDiscountInput
                            mode={orderDiscountMode} percent={orderDiscountPercent} amount={safeDiscount} maxAmount={subtotal}
                            onModeChange={(next) => onOrderDiscountModeChange?.(next)}
                            onPercentChange={(next) => onOrderDiscountPercentChange?.(next)}
                            onAmountChange={onDiscountAmountChange}
                        />
                    ) : (
                        <div className="w-28">
                            <Input
                                value={safeDiscount === 0 ? "" : String(safeDiscount.toFixed(2))}
                                onChange={(e) => {
                                    const raw = e.target.value.replace(/[$,]/g, "").trim();
                                    const n = raw === "" ? 0 : Number.parseFloat(raw);
                                    onDiscountAmountChange(Number.isFinite(n) ? Math.max(0, n) : 0);
                                }}
                                placeholder="0.00"
                                className="h-8 text-right font-mono"
                                inputMode="decimal"
                            />
                        </div>
                    )}
                </div>

                <Separator />

                {/* Shipping (before Tax) */}
                {deliveryMethod !== 'pickup' && (
                    <div className="flex justify-between text-sm">
                        <span className="text-muted-foreground">
                            {deliveryMethod === 'deliver' ? 'Delivery' : 'Shipping'}
                        </span>
                        <span className={presentation === "detail" ? "tabular-nums" : "font-mono"}>
                            {shippingCents != null ? `$${(shippingCents / 100).toFixed(2)}` : <span className="text-muted-foreground">—</span>}
                        </span>
                    </div>
                )}

                <div className="flex justify-between items-center text-sm">
                    <div className="flex items-center gap-2">
                        <span className="text-muted-foreground">
                            Tax ({(displayTaxRate * 100).toFixed(2)}%)
                            {isTaxExempt && (
                                <Badge variant="outline" className="ml-2 text-xs">Exempt</Badge>
                            )}
                        </span>
                        {!readOnly && presentation !== "order" && (
                            <button
                                type="button"
                                onClick={() => setShowTaxOverride(!showTaxOverride)}
                                className="text-xs text-muted-foreground hover:text-foreground underline"
                            >
                                {showTaxOverride ? "Hide" : "Override"}
                            </button>
                        )}
                    </div>
                    <span className={presentation === "detail" ? "tabular-nums" : "font-mono"}>${taxAmount.toFixed(2)}</span>
                </div>
                {!readOnly && presentation !== "order" && showTaxOverride && (
                    <div className="pl-4 space-y-2 border-l-2 border-border/50">
                        <div className="flex items-center gap-2">
                            <Checkbox
                                id="tax-exempt-override"
                                checked={quoteTaxExempt === true}
                                onCheckedChange={(checked) => {
                                    onQuoteTaxExemptChange?.(checked === true ? true : null);
                                    if (checked === true) {
                                        onQuoteTaxRateOverrideChange?.(null);
                                    }
                                }}
                            />
                            <Label htmlFor="tax-exempt-override" className="text-xs cursor-pointer">
                                Tax Exempt
                            </Label>
                        </div>
                        {quoteTaxExempt !== true && (
                            <div className="space-y-1">
                                <Label className="text-xs text-muted-foreground">Tax Rate Override</Label>
                                <Input
                                    type="number"
                                    step="0.01"
                                    min="0"
                                    max="30"
                                    value={quoteTaxRateOverride != null ? (quoteTaxRateOverride * 100).toFixed(2) : ""}
                                    onChange={(e) => {
                                        const val = e.target.value;
                                        if (val === "") {
                                            onQuoteTaxRateOverrideChange?.(null);
                                        } else {
                                            const num = Number.parseFloat(val) / 100;
                                            if (Number.isFinite(num) && num >= 0 && num <= 0.30) {
                                                onQuoteTaxRateOverrideChange?.(num);
                                            }
                                        }
                                    }}
                                    placeholder="0.00"
                                    className="h-8 text-xs"
                                />
                            </div>
                        )}
                        {(quoteTaxExempt === true || quoteTaxRateOverride != null) && (
                            <button
                                type="button"
                                onClick={() => {
                                    onQuoteTaxExemptChange?.(null);
                                    onQuoteTaxRateOverrideChange?.(null);
                                }}
                                className="text-xs text-muted-foreground hover:text-foreground underline"
                            >
                                Clear
                            </button>
                        )}
                    </div>
                )}

                <Separator className="my-4" />

                {/* Grand Total - emphasized */}
                <div className={presentation === "order" || presentation === "detail" ? "flex flex-wrap justify-between items-baseline gap-2 pt-2 pb-2" : "flex justify-between items-baseline pt-2 pb-2"}>
                    <div className="flex items-center gap-2">
                        <span className="text-base font-semibold">{presentation === "detail" ? "Total" : "Grand Total"}</span>
                        {pricingStale && (
                            <Badge variant="outline" className="text-[10px]">
                                Totals out of date
                            </Badge>
                        )}
                    </div>
                    <span className={presentation === "order" || presentation === "detail" ? "text-lg font-bold tabular-nums" : "text-3xl font-bold font-mono tracking-tight"}>${grandTotal.toFixed(2)}</span>
                </div>
            </CardContent>

            {(presentation !== "order" || showOrderActions) && <QuoteActionPortal enabled={presentation === "detail"} target={actionPortalTarget}><CardFooter className={presentation === "detail" ? "flex flex-col gap-2 p-0" : presentation === "order" ? "flex flex-col gap-3 border-t border-border/60 p-4" : "flex flex-col gap-2.5 pt-0 px-4 pb-4 border-t border-border/40"}>
                {presentation === "order" ? (
                    <>
                        {orderActionSettings}
                        <OrderCreateActions canSaveQuote={canSaveQuote} isSaving={isSaving} onSave={onSave} onDiscard={onDiscard} showDiscard={showDiscard} primaryActionLabel={primaryActionLabel} primaryActionSavingLabel={primaryActionSavingLabel} />
                    </>
                ) : !readOnly ? (
                    <>
                        {/* EDIT MODE */}
                        {/* Row 1: Save Changes */}
                        {showSaveInFooter && <Button
                            className="w-full h-10"
                            onClick={onSave}
                            disabled={!canSaveQuote || isSaving}
                        >
                            <Save className="w-4 h-4 mr-2" />
                            {primaryActionLabel
                                ? (isSaving ? (primaryActionSavingLabel || "Saving…") : primaryActionLabel)
                                : (isSaving
                                    ? "Saving…"
                                    : afterSaveNavigation === "back"
                                        ? "Save & Back"
                                        : "Save Changes")}
                        </Button>}

                        {/* Row 2: Save & Back (conditional, only shown when preference is "stay") */}
                        {onSaveAndBack && afterSaveNavigation === "stay" && (
                            <Button
                                variant="outline"
                                className="w-full h-10"
                                onClick={onSaveAndBack}
                                disabled={!canSaveQuote || isSaving}
                            >
                                <ArrowLeft className="w-4 h-4 mr-2" />
                                {isSaving ? "Saving…" : "Save & Back"}
                            </Button>
                        )}

                        {/* Row 3: Approval Workflow Actions */}
                        {presentation === "detail" ? null : showApprovalActions ? (
                            // Approvers see Approve + Approve & Send buttons
                            <>
                                <Button
                                    variant="default"
                                    className="w-full h-10"
                                    onClick={onApprove}
                                    disabled={isApproving || isApprovingAndSending || isSaving}
                                >
                                    {isApproving ? (
                                        <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                                    ) : (
                                        <CheckCircle className="w-4 h-4 mr-2" />
                                    )}
                                    {isApproving ? "Approving…" : "Approve"}
                                </Button>
                                <Button
                                    variant="default"
                                    className="w-full h-10"
                                    onClick={onApproveAndSend}
                                    disabled={isApproving || isApprovingAndSending || isSaving}
                                >
                                    {isApprovingAndSending ? (
                                        <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                                    ) : (
                                        <CheckCircle className="w-4 h-4 mr-2" />
                                    )}
                                    {isApprovingAndSending ? "Approving & Sending…" : "Approve & Send"}
                                </Button>
                            </>
                        ) : showRequestApproval ? (
                            // Non-approvers in draft state see Request Approval button
                            <>
                                <Button
                                    variant="default"
                                    className="w-full h-10"
                                    onClick={onRequestApproval}
                                    disabled={isRequestingApproval || isSaving}
                                >
                                    {isRequestingApproval ? (
                                        <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                                    ) : (
                                        <CheckCircle className="w-4 h-4 mr-2" />
                                    )}
                                    {isRequestingApproval ? "Requesting…" : "Request Approval"}
                                </Button>
                                <div className="w-full p-2 text-xs text-muted-foreground bg-muted/50 rounded-md border border-border/40">
                                    💡 This quote requires approval before it can be sent to the customer.
                                </div>
                            </>
                        ) : showPendingApprovalHint ? (
                            // Non-approvers in pending_approval state see disabled state
                            <div className="w-full p-3 text-sm text-muted-foreground bg-muted/50 rounded-md border border-border/40">
                                ⏳ <strong>Pending Approval</strong> — Waiting for an authorized user to approve this quote.
                            </div>
                        ) : !hideEmailInDraft ? (
                            <div className="w-full space-y-1">
                                <TooltipProvider>
                                    <Tooltip>
                                        <TooltipTrigger asChild>
                                            <span className="block w-full">
                                                <Button
                                                    variant="outline"
                                                    className="w-full h-10"
                                                    onClick={onSendQuote}
                                                    disabled={sendDisabled}
                                                >
                                                    <Mail className="w-4 h-4 mr-2" />
                                                    Send Quote
                                                </Button>
                                            </span>
                                        </TooltipTrigger>
                                        {sendDisabledReason && (
                                            <TooltipContent>
                                                <p className="text-xs">{sendDisabledReason}</p>
                                            </TooltipContent>
                                        )}
                                    </Tooltip>
                                </TooltipProvider>
                                {sendDisabledReason && (
                                    <p className="text-xs text-muted-foreground">{sendDisabledReason}</p>
                                )}
                            </div>
                        ) : null}

                        {/* Row 4: Cancel Quote (conditional, shown for quotes with numbers) */}
                        {showCancelQuote && (
                            <Button
                                variant="destructive"
                                className="w-full h-10"
                                onClick={onCancelQuote}
                                disabled={isSaving}
                            >
                                <Ban className="w-4 h-4 mr-2" />
                                Cancel Quote
                            </Button>
                        )}

                        {/* Row 5: Small button row - Discard + Preview */}
                        {presentation !== "detail" && <div className="grid grid-cols-2 gap-2 w-full">
                            {showDiscard && (
                                <TooltipProvider>
                                    <Tooltip>
                                        <TooltipTrigger asChild>
                                            <span className="w-full">
                                                <Button
                                                    variant="outline"
                                                    className="w-full"
                                                    onClick={onDiscard}
                                                    disabled={isSaving || hasQuoteNumber}
                                                >
                                                    <X className="w-4 h-4 mr-2" />
                                                    Discard
                                                </Button>
                                            </span>
                                        </TooltipTrigger>
                                        {hasQuoteNumber && (
                                            <TooltipContent>
                                                <p className="text-xs">Quote number assigned. Use Cancel Quote to keep an audit trail.</p>
                                            </TooltipContent>
                                        )}
                                    </Tooltip>
                                </TooltipProvider>
                            )}
                            <div className={`${!showDiscard ? "col-span-2" : ""} w-full space-y-1`}>
                                <TooltipProvider>
                                    <Tooltip>
                                        <TooltipTrigger asChild>
                                            <span className="block w-full">
                                                <Button
                                                    variant="outline"
                                                    className="w-full"
                                                    onClick={onPreviewQuote}
                                                    disabled={previewDisabled}
                                                >
                                                    <Eye className="w-4 h-4 mr-2" />
                                                    Preview Quote
                                                </Button>
                                            </span>
                                        </TooltipTrigger>
                                        {previewDisabledReason && (
                                            <TooltipContent>
                                                <p className="text-xs">{previewDisabledReason}</p>
                                            </TooltipContent>
                                        )}
                                    </Tooltip>
                                </TooltipProvider>
                                {previewDisabledReason && (
                                    <p className="text-xs text-muted-foreground">{previewDisabledReason}</p>
                                )}
                            </div>
                        </div>}

                        {quoteId && onDownloadQuote && <Button variant="outline" className="w-full" onClick={onDownloadQuote} disabled={previewDisabled}>
                            <Download className="w-4 h-4 mr-2" /> Download Quote
                        </Button>}

                        {/* Row 6: Convert to Order (conditional) */}
                        {showConvertToOrder && (
                            <Button
                                variant="secondary"
                                className="w-full h-10"
                                onClick={onConvertToOrder}
                                disabled={!canConvertToOrder || !!convertToOrderPending || isSaving}
                            >
                                {convertToOrderPending ? "Converting…" : "Convert to Order"}
                            </Button>
                        )}
                    </>
                ) : (
                    <>
                        {/* VIEW MODE */}
                        {/* Row 1: Small button row - Email Quote + Preview */}
                        {presentation !== "detail" && <div className="grid grid-cols-2 gap-2 w-full">
                            <div className="w-full space-y-1">
                                <TooltipProvider>
                                    <Tooltip>
                                        <TooltipTrigger asChild>
                                            <span className="block w-full">
                                                <Button variant="outline" className="w-full" onClick={onSendQuote} disabled={sendDisabled}>
                                                    <Mail className="w-4 h-4 mr-2" />
                                                    Send Quote
                                                </Button>
                                            </span>
                                        </TooltipTrigger>
                                        {sendDisabledReason && (
                                            <TooltipContent>
                                                <p className="text-xs">{sendDisabledReason}</p>
                                            </TooltipContent>
                                        )}
                                    </Tooltip>
                                </TooltipProvider>
                                {sendDisabledReason && <p className="text-xs text-muted-foreground">{sendDisabledReason}</p>}
                            </div>
                            <div className="w-full space-y-1">
                                <TooltipProvider>
                                    <Tooltip>
                                        <TooltipTrigger asChild>
                                            <span className="block w-full">
                                                <Button variant="outline" className="w-full" onClick={onPreviewQuote} disabled={previewDisabled}>
                                                    <Eye className="w-4 h-4 mr-2" />
                                                    Preview Quote
                                                </Button>
                                            </span>
                                        </TooltipTrigger>
                                        {previewDisabledReason && (
                                            <TooltipContent>
                                                <p className="text-xs">{previewDisabledReason}</p>
                                            </TooltipContent>
                                        )}
                                    </Tooltip>
                                </TooltipProvider>
                                {previewDisabledReason && <p className="text-xs text-muted-foreground">{previewDisabledReason}</p>}
                            </div>
                        </div>}

                        {quoteId && onDownloadQuote && <Button variant="outline" className="w-full" onClick={onDownloadQuote} disabled={previewDisabled}>
                            <Download className="w-4 h-4 mr-2" /> Download Quote
                        </Button>}

                        {/* Row 2: Convert to Order (primary action, full-width) */}
                        <Button
                            variant="default"
                            className="w-full h-10"
                            onClick={onConvertToOrder}
                            disabled={!canConvertToOrder || !!convertToOrderPending || isSaving}
                        >
                            {convertToOrderPending ? "Converting…" : "Convert to Order"}
                        </Button>
                    </>
                )}
            </CardFooter></QuoteActionPortal>}
        </TotalsContainer>
    );
}
