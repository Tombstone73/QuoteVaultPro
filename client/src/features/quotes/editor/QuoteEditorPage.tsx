import { ShippingCarrierField } from '@/components/orders/ShippingCarrierField';
import { normalizeShippingCarrier } from '@shared/shippingCarrier';
import { UpsPayerFields } from '@/components/orders/UpsPayerFields';
import { upsTransportationPayerInputSchema, type UpsTransportationPayerInput } from '@shared/upsTransportationPayer';
import { editorSemanticEqual, remainingEditorPatch } from '@/lib/editorSemanticState';
import { useWorkspaceTitle } from "@/features/workspaces/WorkspaceTitle";
import { workspaceNumberTitle } from "@/features/workspaces/workspaceTitles";
import { resolveDocumentDisplayNumber } from "@shared/documentNumbering";
import { WorkspaceLabel } from "@/contexts/WorkspaceContext";
import { useWorkspaceDom } from "@/contexts/WorkspaceContext";
import { useWorkspaceNavigate as useNavigate, useWorkspaceLocation as useLocation } from "@/contexts/WorkspaceContext";
import { useEffect, useMemo, useState, useRef } from "react";

import { buildReferrer } from "@/lib/nav/smartBack";
import { Skeleton } from "@/components/ui/skeleton";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { ArrowLeft, Lock, ExternalLink, StickyNote, ChevronDown, Eye, Mail, CheckCircle, Loader2 } from "lucide-react";
import { PageHeader } from "@/components/titan";
import { useMutation } from "@tanstack/react-query";
import { ConvertQuoteToOrderDialog } from "@/components/convert-quote-to-order-dialog";
import { ROUTES } from "@/config/routes";
import { useUserPreferences } from "@/hooks/useUserPreferences";
import { useAuth } from "@/hooks/useAuth";
import { useOrgPreferences } from "@/hooks/useOrgPreferences";
import { useOrderIdentifierPolicy } from "@/hooks/useOrderIdentifierPolicy";
import { checkOrderIdentifiers } from "@shared/orderIntakePolicy";
import { useToast } from "@/hooks/use-toast";
import { ApiRequestError, apiFetch, apiRequest, queryClient } from "@/lib/queryClient";
import type { QuoteEmailRequest, QuoteEmailResult } from "@shared/documentEmailRecipients";
import { downloadAuthenticatedPdf, openAuthenticatedPdfPreview } from "@/lib/authenticatedPdfPreview";
import { isSessionExpiredError, notifySessionExpired, SESSION_EXPIRED_MESSAGE } from "@/lib/authUtils";
import {
    beginCreateOrderSubmit,
    createInitialOrderSubmitGuardState,
    isDefiniteFirstOrderRejection,
    markCreateOrderSubmitFailed,
    markCreateOrderSubmitSucceeded,
    prepareCreateOrderSubmission,
    type CreateOrderSubmission,
} from "@/lib/createOrderSubmitGuard";
import { useQuoteEditorState } from "./useQuoteEditorState";
import type { QuoteDuplicateMode } from "./useQuoteEditorState";
import { QuoteHeader } from "./components/QuoteHeader";
import { CustomerCard, type CustomerCardRef } from "./components/CustomerCard";
import { useWorkspaceFieldId } from "@/contexts/WorkspaceContext";
import { LineItemsSection } from "./components/LineItemsSection";
import { SummaryCard } from "./components/SummaryCard";
import { OrderEntryWorkspace } from "./components/OrderEntryWorkspace";
import { OrderCreateActions } from "./components/OrderCreateActions";
import { QuoteRecipientFallbackDialog } from "./components/QuoteRecipientFallbackDialog";
import { getQuotePreviewEligibility, getQuoteSendEligibility } from "./quoteActionEligibility";
import {
    buildQuoteEmailDraftDefaults,
    getContactDisplayName,
    resolveAttachQuotePdfDefault,
    resolveSelectedContactEmail,
    type QuoteRecipientContactLike,
} from "./quoteRecipientFallback";
import { VoidQuoteDialog } from "@/components/VoidQuoteDialog";
import { getPendingExpandedLineItemId, clearPendingExpandedLineItemId } from "@/lib/ui/persistExpandedLineItem";
import { getPendingScrollPosition, clearPendingScrollPosition } from "@/lib/ui/persistScrollPosition";
import { QuoteAttachmentsPanel } from "@/components/QuoteAttachmentsPanel";
import { TimelinePanel } from "@/components/TimelinePanel";
import { OrderFulfillmentPanel } from "@/components/orders/OrderFulfillmentPanel";
import { DetailBottomGrid, DetailUtilitySection } from "@/components/orders/DetailSurface";
import { ORDER_DETAIL_SECONDARY_ACTION_CLASS } from "@/components/orders/orderDetailActionStyles";
import type { CustomerSelectRef } from "@/components/CustomerSelect";
import { useQuoteWorkflowState } from "@/hooks/useQuoteWorkflowState";
import { useNavigationGuard } from "@/contexts/NavigationGuardContext";
import { useListDetailNavigation } from "@/lib/listDetailNavigation";
import type { ReactNode } from "react";

type QuoteEditorPageProps = {
    mode?: "view" | "edit";
    createTarget?: "quote" | "order";
};

function QuoteBottomLayout({ detail, children }: { detail: boolean; children: ReactNode }) {
    return detail ? <DetailBottomGrid>{children}</DetailBottomGrid> : <div className="h-fit space-y-6 lg:sticky lg:top-4">{children}</div>;
}

export function QuoteEditorPage({ mode = "edit", createTarget = "quote" }: QuoteEditorPageProps = {}) {
    // ALL HOOKS MUST BE CALLED UNCONDITIONALLY AT THE TOP
    const workspace = useWorkspaceDom();
    const navigate = useNavigate();
    const location = useLocation();
    const { registerGuard } = useNavigationGuard();
    const { preferences } = useUserPreferences();
    const { user, isAuthenticated } = useAuth();
    const { preferences: orgPreferences } = useOrgPreferences();
    const { toast } = useToast();
    const [shippingCarrier, setShippingCarrier] = useState("");
    const preferredCarrier = normalizeShippingCarrier(shippingCarrier);
    const [upsPayer, setUpsPayer] = useState<UpsTransportationPayerInput>({ mode: "company" });
    const state = useQuoteEditorState({ contactOnlyOrder: createTarget === "order" });
    const identifierPolicy = useOrderIdentifierPolicy(createTarget === "order");
    const { issue: identifierIssue } = checkOrderIdentifiers(identifierPolicy, { label: state.jobLabel, poNumber: state.orderPoNumber });
    const workspaceQuote = state.quote as { displayNumber?: string | null; numberCore?: number | null; quoteNumber?: string | number } | undefined;
    useWorkspaceTitle(state.isNewQuote || createTarget === "order" ? undefined : workspaceNumberTitle("Quote", workspaceQuote && resolveDocumentDisplayNumber({
        displayNumber: workspaceQuote.displayNumber, numberCore: workspaceQuote.numberCore, legacyNumber: workspaceQuote.quoteNumber,
    }), state.isInitialQuoteLoading));
    const quoteListNavigation = useListDetailNavigation("quote", createTarget === "quote" ? state.quoteId ?? undefined : undefined);
    const isQuoteDetail = createTarget === "quote" && !state.isNewQuote;
    const [newQuoteEditMode, setNewQuoteEditMode] = useState(true);
    const [detailActionTarget, setDetailActionTarget] = useState<HTMLDivElement | null>(null);
    const [draftShipToData, setDraftShipToData] = useState<Record<string, string | null>>({});
    const draftShipToDataRef = useRef<Record<string, string | null>>({});
    const hasUnsavedQuoteChanges = (createTarget === "order" && state.deliveryMethod === "ship" && preferredCarrier !== null) || state.hasUnsavedChanges || Object.entries(mapShipToPayloadToQuotePatch(draftShipToData)).some(([field,value])=>!editorSemanticEqual(value,(state.quote as unknown as Record<string,unknown> | undefined)?.[field]));
    const unsavedQuoteRef=useRef(hasUnsavedQuoteChanges);unsavedQuoteRef.current=hasUnsavedQuoteChanges;
    const clearDraftShipToData = (submitted?:Record<string,string|null>) => {
        const remaining=submitted ? remainingEditorPatch(draftShipToDataRef.current,submitted) : {};
        draftShipToDataRef.current = remaining;
        setDraftShipToData(remaining);
    };
    async function saveCurrentQuoteDraft() {
        const submitted={...draftShipToDataRef.current};
        const result=await state.handlers.saveQuote(mapShipToPayloadToQuotePatch(submitted));
        clearDraftShipToData(submitted);
        return result;
    }
    const shipToDraftQuoteIdRef = useRef(state.quoteId);
    useEffect(() => {
        if (shipToDraftQuoteIdRef.current === state.quoteId) return;
        const previous = shipToDraftQuoteIdRef.current;
        shipToDraftQuoteIdRef.current = state.quoteId;
        if (previous == null) return; // First canonical save adopts this editor; preserve any newer shipping edits.
        draftShipToDataRef.current = {};
        setDraftShipToData({});
    }, [state.quoteId]);
    const [createOrderSubmitting, setCreateOrderSubmitting] = useState(false);
    const [showOrderIdentifierError, setShowOrderIdentifierError] = useState(false);
    const workspaceFieldId = useWorkspaceFieldId();
    const [recoveringOrderCreate, setRecoveringOrderCreate] = useState(false);
    const [orderRouteAfterSave, setOrderRouteAfterSave] = useState<"save_only" | "route_eligible" | null>(null);
    const [recipientFallbackOpen, setRecipientFallbackOpen] = useState(false);
    const [recipientFallbackDefaults, setRecipientFallbackDefaults] = useState<{
        email: string;
        subject: string;
        body: string;
    }>({ email: "", subject: "", body: "" });
    const createOrderSubmitGuardRef = useRef(createInitialOrderSubmitGuardState());

    const configuredOrderSaveRouting = orgPreferences.orders?.saveRoutingMode ?? "save_only";
    useEffect(() => {
        if (createTarget !== "order") return;
        setOrderRouteAfterSave(configuredOrderSaveRouting === "ask_each_time" ? null : configuredOrderSaveRouting);
    }, [createTarget, configuredOrderSaveRouting]);

    const backPath = createTarget === "order" ? ROUTES.orders.list : quoteListNavigation.backPath ?? ROUTES.quotes.list;

    // Get effective workflow state (includes derived states like converted)
    const workflowState = useQuoteWorkflowState(state.quote as any);
    const conversionQuote = state.quote as Pick<import('@shared/schema').Quote, 'conversionManifest' | 'convertedToOrderId'> | undefined;
    const convertedToOrderId = conversionQuote?.convertedToOrderId ?? null;
    const partialConversion = Boolean(conversionQuote?.conversionManifest && !convertedToOrderId);
    const isLocked = partialConversion || workflowState === 'approved' || workflowState === 'converted';
    const lockedHint = partialConversion ? 'Partially converted. Convert the remaining lines from this saved quote.' : workflowState === 'approved'
        ? 'Approved quotes are locked. Use Revise Quote to create a new draft.'
        : workflowState === 'converted'
        ? 'Converted quotes are locked. View the order for changes or use Revise Quote for a new draft.'
        : '';
    const lockToastShownRef = useRef(false);

    const handleSessionExpired = (source: string) => {
        notifySessionExpired(source);
    };

    const ensureAuthenticatedForSave = async () => {
        if (!isAuthenticated) {
            handleSessionExpired("quote-editor-preflight-cache");
            return false;
        }

        try {
            const res = await fetch("/api/auth/session", { credentials: "include" });
            if (res.status === 401 || res.status === 403) {
                handleSessionExpired("quote-editor-preflight");
                return false;
            }
            if (!res.ok) {
                return true;
            }
            const session = await res.json().catch(() => null);
            if (session?.authenticated !== true) {
                handleSessionExpired("quote-editor-preflight");
                return false;
            }
            return true;
        } catch {
            handleSessionExpired("quote-editor-preflight-network");
            return false;
        }
    };

    function mapShipToPayloadToQuotePatch(payload: Record<string, any>) {
        const mappedPayload: Record<string, any> = {};
        if (payload.company !== undefined) mappedPayload.shipToCompany = payload.company;
        if (payload.name !== undefined) mappedPayload.shipToName = payload.name;
        if (payload.email !== undefined) mappedPayload.shipToEmail = payload.email;
        if (payload.phone !== undefined) mappedPayload.shipToPhone = payload.phone;
        if (payload.address1 !== undefined) mappedPayload.shipToAddress1 = payload.address1;
        if (payload.address2 !== undefined) mappedPayload.shipToAddress2 = payload.address2;
        if (payload.city !== undefined) mappedPayload.shipToCity = payload.city;
        if (payload.state !== undefined) mappedPayload.shipToState = payload.state;
        if (payload.postalCode !== undefined) mappedPayload.shipToPostalCode = payload.postalCode;
        if (payload.country !== undefined) mappedPayload.shipToCountry = payload.country;
        return mappedPayload;
    };

    const fulfillmentShipToData = useMemo(() => {
        const value = (field: string, persisted: string | null | undefined) =>
            Object.prototype.hasOwnProperty.call(draftShipToData, field) ? draftShipToData[field] : persisted;
        const saved = state.quote as typeof state.quote & {
            shipToCompany?: string | null; shipToName?: string | null; shipToEmail?: string | null;
            shipToPhone?: string | null; shipToAddress1?: string | null; shipToAddress2?: string | null;
            shipToCity?: string | null; shipToState?: string | null; shipToPostalCode?: string | null;
            shipToCountry?: string | null;
        };
        return {
            company: value("company", saved?.shipToCompany),
            name: value("name", saved?.shipToName),
            email: value("email", saved?.shipToEmail),
            phone: value("phone", saved?.shipToPhone),
            address1: value("address1", saved?.shipToAddress1),
            address2: value("address2", saved?.shipToAddress2),
            city: value("city", saved?.shipToCity),
            state: value("state", saved?.shipToState),
            postalCode: value("postalCode", saved?.shipToPostalCode),
            country: value("country", saved?.shipToCountry),
        };
    }, [draftShipToData, state.quote]);

    // Revise quote mutation (creates new draft from approved/converted)
    const reviseMutation = useMutation({
        mutationFn: async (quoteId: string) => {
            const res = await fetch(`/api/quotes/${quoteId}/revise`, {
                method: "POST",
                credentials: "include",
            });
            if (!res.ok) {
                const error = await res.json().catch(() => ({ message: "Failed to revise quote" }));
                throw new Error(error.message || "Failed to revise quote");
            }
            return res.json() as Promise<{ id: string; quoteNumber: number }>;
        },
        onSuccess: (data, quoteId) => {
            // Invalidate old quote detail and list
            queryClient.invalidateQueries({ queryKey: ["/api/quotes", quoteId] });
            queryClient.invalidateQueries({ queryKey: ["/api/quotes"] });

            // Navigate to new draft quote
            navigate(`/quotes/${data.id}`);

            toast({
                title: "Quote Revised",
                description: `Created new draft quote #${data.quoteNumber}`,
            });
        },
        onError: (error: Error) => {
            toast({
                title: "Failed to revise quote",
                description: error.message,
                variant: "destructive",
            });
        },
    });

    const portalVisibilityMutation = useMutation({
        mutationFn: async (visibleInCustomerPortal: boolean) => {
            if (!state.quoteId) return null;
            const res = await apiRequest("PATCH", `/api/quotes/${state.quoteId}`, { visibleInCustomerPortal });
            if (!res.ok) {
                const body = await res.json().catch(() => ({}));
                throw new Error(body?.message || "Failed to update portal visibility");
            }
            return res.json();
        },
        onMutate: () => {
            return { previousVisibleInCustomerPortal: state.visibleInCustomerPortal };
        },
        onSuccess: () => {
            queryClient.invalidateQueries({ queryKey: ["/api/quotes"] });
            if (state.quoteId) {
                queryClient.invalidateQueries({ queryKey: ["/api/quotes", state.quoteId] });
            }
        },
        onError: (error: Error, _visible, context) => {
            state.handlers.setVisibleInCustomerPortal(context?.previousVisibleInCustomerPortal ?? state.visibleInCustomerPortal);
            toast({
                title: "Visibility not updated",
                description: error.message,
                variant: "destructive",
            });
        },
    });

    const createDirectOrderMutation = useMutation({
        mutationFn: async (submission: CreateOrderSubmission) => {
            let response: Response;
            try {
                response = await apiFetch("/api/orders", {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        "Idempotency-Key": submission.key,
                    },
                    body: submission.body,
                });
            } catch (error) {
                throw new Error(
                    error instanceof Error
                        ? `Network/CORS error creating order: ${error.message}`
                        : "Network/CORS error creating order.",
                );
            }
            const data = await response.json().catch(() => null);
            if (!response.ok) {
                throw new ApiRequestError(data?.message || data?.error || `Failed to create order (${response.status})`,
                    response.status, data?.code ?? null, null);
            }
            const order = data?.data?.order ?? data;
            if (!order?.id) {
                throw new Error("Order creation did not return an id");
            }
            const details = data?.data;
            const hasArtworkWarning = Array.isArray(details?.attachmentPromotionWarnings) && details.attachmentPromotionWarnings.length > 0;
            const hasRoutingWarning = Array.isArray(details?.routingResult)
                && details.routingResult.some((line: { status: string }) => line.status === "failed" || line.status === "blocked");
            const warning = details?.followUpWarning
                || (hasArtworkWarning || hasRoutingWarning ? "Some artwork or routing work needs review on the saved Order." : undefined);
            return { order, warning, recovered: details?.recovered === true };
        },
        onSuccess: ({ order, warning, recovered }) => {
            markCreateOrderSubmitSucceeded(createOrderSubmitGuardRef.current);
            setUpsPayer({ mode: "company" });
            setShippingCarrier("");
            queryClient.invalidateQueries({ queryKey: ["orders", "list"] });
            queryClient.invalidateQueries({ queryKey: ["/api/orders", order.id] });
            queryClient.invalidateQueries({ queryKey: ["/api/operational-summary"] });
            queryClient.invalidateQueries({ queryKey: ["/api/prepress/queue"] });
            queryClient.invalidateQueries({ queryKey: ["/api/design/queue"] });
            queryClient.invalidateQueries({ queryKey: ["/api/proofing/queue"] });
            queryClient.invalidateQueries({ queryKey: ["/api/fulfillment/queue"] });
            queryClient.invalidateQueries({ queryKey: ["customers"] });
            toast({
                title: warning ? "Order saved with a warning" : recovered ? "Saved Order recovered" : "Order created",
                description: warning ?? (recovered
                    ? (order.orderNumber ? `Order ${order.orderNumber} was recovered.` : "The saved Order was recovered.")
                    : (order.orderNumber ? `Order ${order.orderNumber} was created.` : "Order was created.")),
                ...(warning ? { variant: "destructive" as const } : {}),
            });
            navigate(ROUTES.orders.detail(order.id), { state: { titanWorkspaceSaved: true } });
        },
        onError: (error: Error) => {
            toast({
                title: "Error",
                description: error.message,
                variant: "destructive",
            });
        },
    });

    const handlePortalVisibilityChange = (checked: boolean) => {
        state.handlers.setVisibleInCustomerPortal(checked);
        const shouldPersistImmediately = mode === "view" || workflowState === "approved" || workflowState === "converted";
        if (state.quoteId && shouldPersistImmediately) {
            portalVisibilityMutation.mutate(checked);
        }
    };

    const handleReviseQuote = () => {
        if (!state.quoteId) return;
        reviseMutation.mutate(state.quoteId);
    };

    const handleDuplicateChoice = async (mode: QuoteDuplicateMode) => {
        setShowDuplicateDialog(false);
        await state.handlers.duplicateQuote(mode);
    };

    // Approval workflow mutations
    const approveMutation = useMutation({
        mutationFn: async (quoteId: string) => {
            const res = await fetch(`/api/quotes/${quoteId}/transition`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ toState: "approved" }),
                credentials: "include",
            });
            if (!res.ok) {
                const error = await res.json();
                throw new Error(error.error || error.message || "Failed to approve quote");
            }
            return res.json();
        },
        onSuccess: () => {
            queryClient.invalidateQueries({ queryKey: ["/api/quotes"] });
            queryClient.invalidateQueries({ queryKey: ["/api/quotes", state.quoteId] });
            queryClient.invalidateQueries({ queryKey: ["/api/timeline"] });
            queryClient.invalidateQueries({ queryKey: ["/api/quotes/pending-approvals"] });
            toast({ title: "Quote Approved", description: "Quote has been approved and locked" });
        },
        onError: (error: Error) => {
            toast({ title: "Approval Failed", description: error.message, variant: "destructive" });
        },
    });

    const approveAndSendMutation = useMutation({
        mutationFn: async (quoteId: string) => {
            // Step 1: Approve
            const approveRes = await fetch(`/api/quotes/${quoteId}/transition`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ toState: "approved" }),
                credentials: "include",
            });
            if (!approveRes.ok) {
                const error = await approveRes.json();
                throw new Error(error.error || error.message || "Failed to approve quote");
            }

            // Step 2: Send
            const sendRes = await fetch(`/api/quotes/${quoteId}/transition`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ toState: "sent" }),
                credentials: "include",
            });
            if (!sendRes.ok) {
                const error = await sendRes.json();
                throw new Error(error.error || error.message || "Failed to send quote");
            }

            return sendRes.json();
        },
        onSuccess: () => {
            queryClient.invalidateQueries({ queryKey: ["/api/quotes"] });
            queryClient.invalidateQueries({ queryKey: ["/api/quotes", state.quoteId] });
            queryClient.invalidateQueries({ queryKey: ["/api/timeline"] });
            queryClient.invalidateQueries({ queryKey: ["/api/quotes/pending-approvals"] });
            toast({ title: "Quote Approved & Sent", description: "Quote has been approved and marked as sent" });
        },
        onError: (error: Error) => {
            toast({ title: "Approve & Send Failed", description: error.message, variant: "destructive" });
        },
    });

    const requestApprovalMutation = useMutation({
        mutationFn: async (quoteId: string) => {
            const res = await fetch(`/api/quotes/${quoteId}/transition`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ toState: "pending_approval" }),
                credentials: "include",
            });
            if (!res.ok) {
                const error = await res.json();
                throw new Error(error.error || error.message || "Failed to request approval");
            }
            return res.json();
        },
        onSuccess: () => {
            queryClient.invalidateQueries({ queryKey: ["/api/quotes"] });
            queryClient.invalidateQueries({ queryKey: ["/api/quotes", state.quoteId] });
            queryClient.invalidateQueries({ queryKey: ["/api/timeline"] });
            queryClient.invalidateQueries({ queryKey: ["/api/quotes/pending-approvals"] });
            toast({ title: "Approval Requested", description: "Quote submitted for approval" });
        },
        onError: (error: Error) => {
            toast({ title: "Request Failed", description: error.message, variant: "destructive" });
        },
    });

    const handleApprove = () => {
        if (!state.quoteId) return;
        approveMutation.mutate(state.quoteId);
    };

    const handleApproveAndSend = () => {
        if (!state.quoteId) return;
        approveAndSendMutation.mutate(state.quoteId);
    };

    const handleRequestApproval = () => {
        if (!state.quoteId) return;
        requestApprovalMutation.mutate(state.quoteId);
    };

    const quoteEmailAttempt = useRef<{ fingerprint: string; id: string } | null>(null);
    const sendQuoteEmailMutation = useMutation({
        mutationFn: async (payload: QuoteEmailRequest): Promise<QuoteEmailResult> => {
            if (!state.quoteId) throw new Error("Save the quote before sending.");
            const fingerprint = JSON.stringify([state.quoteId, payload]);
            if (quoteEmailAttempt.current?.fingerprint !== fingerprint) {
                quoteEmailAttempt.current = { fingerprint, id: crypto.randomUUID() };
            }
            try {
                const res = await apiRequest("POST", `/api/quotes/${state.quoteId}/email`, payload,
                    { headers: { "Idempotency-Key": quoteEmailAttempt.current.id } });
                return await res.json();
            } catch (error) {
                if (error instanceof ApiRequestError) {
                    const body = error.message.slice(`${error.status}: `.length);
                    let message: string | undefined;
                    try { message = JSON.parse(body).message; } catch { /* non-JSON response */ }
                    if (message) throw Object.assign(new Error(message), { code: error.code });
                }
                throw error;
            }
        },
        onSuccess: (result) => {
            queryClient.invalidateQueries({ queryKey: ["/api/quotes"] });
            queryClient.invalidateQueries({ queryKey: ["/api/quotes", state.quoteId] });
            queryClient.invalidateQueries({ queryKey: ["/api/timeline"] });
            queryClient.invalidateQueries({ queryKey: ["customers"] });
            if (state.selectedCustomerId) {
                queryClient.invalidateQueries({ queryKey: ["/api/customers", state.selectedCustomerId] });
                queryClient.invalidateQueries({ queryKey: [`/api/customers/${state.selectedCustomerId}/contacts`] });
            }

            setRecipientFallbackOpen(false);
            if (result?.contactSave && result.contactSave.success === false) {
                toast({
                    title: "Quote email submitted",
                    description: result.message,
                    variant: "destructive",
                });
                return;
            }

            toast({
                title: "Quote email submitted",
                description: result.message,
            });
        },
    });

    const handleSendQuote = () => {
        const sendEligibility = getQuoteSendEligibility({
            quoteId: state.quoteId,
            isSaving: state.isSaving || createOrderSubmitting,
            lineItems: state.lineItems,
            selectedCustomer: state.selectedCustomer,
            selectedContactId: state.selectedContactId,
            workflowState,
            requireApproval: orgPreferences?.quotes?.requireApproval || false,
        });

        if (sendEligibility.actionState === "blocked") {
            toast({
                title: "Cannot send quote",
                description: sendEligibility.reason ?? "This quote is not ready to send.",
                variant: "destructive",
            });
            return;
        }

        const selectedPickerContact = state.selectedContact as QuoteRecipientContactLike | null;
        const contacts = selectedPickerContact?.id
            ? [
                selectedPickerContact,
                ...((state.contacts || []) as QuoteRecipientContactLike[]).filter((contact) => contact.id !== selectedPickerContact.id),
            ]
            : (state.contacts || []) as QuoteRecipientContactLike[];
        const selectedEmail = resolveSelectedContactEmail(contacts, state.selectedContactId);
        const selectedContact = contacts.find((contact) => contact.id === state.selectedContactId);
        const recipientName = selectedContact ? getContactDisplayName(selectedContact) : "";
        const quoteNumber = (state.quote as any)?.displayNumber
            || ((state.quote as any)?.quoteNumber ? `QT-${(state.quote as any).quoteNumber}` : "Quote");
        const emailDraft = buildQuoteEmailDraftDefaults({
            quoteReference: String(quoteNumber),
            companyName: String((state.organization as any)?.name || "our company"),
            recipientName,
            customerName: state.selectedCustomer?.companyName ?? (state.quote as any)?.customerName ?? null,
            jobLabel: state.jobLabel,
            subjectTemplate: orgPreferences?.emailTemplates?.quoteEmailSubject,
            bodyTemplate: orgPreferences?.emailTemplates?.quoteEmailBody,
        });
        setRecipientFallbackDefaults({
            email: selectedEmail ?? "",
            subject: emailDraft.subject,
            body: emailDraft.body,
        });
        quoteEmailAttempt.current = null;
        sendQuoteEmailMutation.reset();
        setRecipientFallbackOpen(true);
    };

    const handlePreviewQuote = async () => {
        if (!state.quoteId) return;
        try {
            await openAuthenticatedPdfPreview(`/api/quotes/${encodeURIComponent(state.quoteId)}/pdf`);
        } catch (error) {
            toast({
                title: "Preview failed",
                description: error instanceof Error ? error.message : "Could not open the quote PDF.",
                variant: "destructive",
            });
        }
    };

    const handleDownloadQuote = async () => {
        if (!state.quoteId) return;
        const displayNumber = (state.quote as any)?.displayNumber || (state.quote as any)?.quoteNumber || "document";
        const safeNumber = String(displayNumber).replace(/[^a-z0-9._-]+/gi, "-");
        try {
            await downloadAuthenticatedPdf(
                `/api/quotes/${encodeURIComponent(state.quoteId)}/pdf?disposition=download`,
                `Quote-${safeNumber}.pdf`,
            );
        } catch (error) {
            toast({
                title: "Download failed",
                description: error instanceof Error ? error.message : "Could not download the quote PDF.",
                variant: "destructive",
            });
        }
    };

    // Keep Quote fulfillment edits together until the explicit Quote save.
    const saveShipTo = (payload: Record<string, string | null>) => {
        const next = { ...draftShipToDataRef.current, ...payload };
        draftShipToDataRef.current = next;
        setDraftShipToData(next);
    };

    // Save shipping cost
    const saveShippingCents = (cents: number | null) => {
        state.handlers.setShippingCents(cents);
    };

    // Save fulfillment method
    const saveFulfillmentMethod = (method: "pickup" | "ship" | "deliver") => {
        state.handlers.setDeliveryMethod(method);
    };

    // Existing Quotes edit inline; workflow locks remain authoritative.
    const readOnly = isLocked || (createTarget === "quote" && state.isNewQuote && !newQuoteEditMode);

    // Enforce enterprise locking: approved/converted quotes are view-only
    useEffect(() => {
        if (!isLocked) return;

        if (!lockToastShownRef.current) {
            lockToastShownRef.current = true;
            toast({ title: 'Locked', description: lockedHint, variant: 'destructive' });
        }
    }, [isLocked, toast, lockedHint]);

    // Expanded line item (accordion) state
    // Stored as lineItemId (tempId || id) - persists across refetches
    // NOT derived from quote object identity, so it survives quote refetches
    const [expandedKey, setExpandedKey] = useState<string | null>(null);

    // Track whether we've already attempted restoration (one-shot)
    const didRestoreRef = useRef<boolean>(false);

    // Dialog state (convert is still a dialog for now; core editing stays inline)
    const [showConvertDialog, setShowConvertDialog] = useState(false);
    const [showUnsavedChangesDialog, setShowUnsavedChangesDialog] = useState(false);
    const [showDuplicateDialog, setShowDuplicateDialog] = useState(false);
    const [voidDialogOpen, setVoidDialogOpen] = useState(false);
    const [pendingNavigation, setPendingNavigation] = useState<(() => void) | null>(null);
    const [timelineOpen, setTimelineOpen] = useState(false);

    // Ref for customer select to enable initial focus
    const customerSelectRef = useRef<(CustomerSelectRef & CustomerCardRef) | null>(null);
    // Track if we've already attempted focus for current route to prevent re-runs
    const hasAttemptedFocusRef = useRef<string | null>(null);

    // Ref to prevent autosave when discard is in progress
    const discardInProgressRef = useRef<boolean>(false);

    // Preserve expanded state across refetches: ensure expandedKey still matches a line item
    // This prevents collapse when quote refetches after attachment upload
    // Only clear expandedKey if the line item was actually removed (not just refetched)
    useEffect(() => {
        if (!expandedKey) return;

        // Check if the expanded line item still exists in the current lineItems
        // Match by checking both tempId and id (handles tempId→id transitions during save)
        const stillExists = state.lineItems.some(li => {
            const itemKey = li.tempId || li.id || "";
            // Match if expandedKey equals the item's key, OR if expandedKey matches either tempId or id
            // This handles the case where expandedKey was set to tempId but item now only has id
            return itemKey === expandedKey || 
                   li.tempId === expandedKey || 
                   li.id === expandedKey;
        });

        // If the item no longer exists, clear expandedKey (item was removed)
        // Otherwise, keep it (item still exists, just refetched or transitioned tempId→id)
        if (!stillExists) {
            setExpandedKey(null);
        } else {
            // Update expandedKey to the current stable key (tempId || id) to handle tempId→id transitions
            const matchingItem = state.lineItems.find(li => {
                const itemKey = li.tempId || li.id || "";
                return itemKey === expandedKey || li.tempId === expandedKey || li.id === expandedKey;
            });
            if (matchingItem) {
                const currentKey = matchingItem.tempId || matchingItem.id || "";
                if (currentKey && currentKey !== expandedKey) {
                    setExpandedKey(currentKey);
                }
            }
        }
    }, [state.lineItems, expandedKey]);

    // Restore expansion state after route transition (e.g., when uploading artwork creates quote)
    // This provides seamless UX: line item stays expanded through /quotes/new → /quotes/:id navigation
    // TIMING CRITICAL: Only runs after quote data is fully loaded
    useEffect(() => {
        if (!workspace.active) return;
        // Guard 1: One-shot restoration (prevent repeated attempts)
        if (didRestoreRef.current) return;

        // Guard 2: Only attempt restoration if we don't already have an expanded item
        if (expandedKey) return;

        // Guard 3: Must have a pending restoration
        const pending = getPendingExpandedLineItemId(workspace.id);
        if (!pending.key && pending.index === null) return;

        // Guard 4: Data must be loaded (wait for permanent quote with line items)
        // This prevents running during /quotes/new phase or before data arrives
        const dataLoaded = state.quoteId && // Have permanent quote ID
                          state.lineItems.length > 0 && // Have line items
                          !state.isInitialQuoteLoading; // Not in initial load

        if (!dataLoaded) return;

        // Try to find matching line item by key first
        let matchingItem = state.lineItems.find(li => {
            const itemKey = li.tempId || li.id || "";
            return itemKey === pending.key || li.tempId === pending.key || li.id === pending.key;
        });

        // Fallback: If key doesn't match (first-save transition), try index
        if (!matchingItem && pending.index !== null && pending.index >= 0 && pending.index < state.lineItems.length) {
            matchingItem = state.lineItems[pending.index];
        }

        if (matchingItem) {
            // Restore expansion to the current key (prefer tempId, fall back to id)
            const currentKey = matchingItem.tempId || matchingItem.id || "";
            if (currentKey) {
                setExpandedKey(currentKey);
            }
            // Mark restoration complete and clear storage
            didRestoreRef.current = true;
            clearPendingExpandedLineItemId(workspace.id);
            // Scroll to the expanded card top instead of raw scrollY restore.
            // The saved scrollY was captured while the card was already expanded, so
            // restoring it on a page where the card is initially collapsed puts the
            // viewport at the footer.  We consume the pending position here so the
            // raw-scrollTo effect below is a no-op.
            if (getPendingScrollPosition(workspace.id) !== null) {
                clearPendingScrollPosition(workspace.id);
                const restoredId = matchingItem.id;
                if (restoredId) {
                    requestAnimationFrame(() => {
                        requestAnimationFrame(() => {
                            const el = workspace.getElementById(`line-item-${restoredId}`);
                            if (el) el.scrollIntoView({ block: "start", behavior: "instant" as ScrollBehavior });
                        });
                    });
                }
            }
        } else if (state.lineItems.length > 0) {
            // Data is loaded but target doesn't exist - restoration is invalid
            // Mark as attempted to prevent retries
            didRestoreRef.current = true;
            clearPendingExpandedLineItemId(workspace.id);
        }
        // If data not loaded yet, do nothing (will retry when deps change)
    }, [state.lineItems, state.quoteId, state.isInitialQuoteLoading, expandedKey, workspace.active]);

    // Restore scroll position after route transition
    // Runs AFTER data is loaded to ensure layout height exists
    useEffect(() => {
        if (!workspace.active) return;
        const pendingScrollY = getPendingScrollPosition(workspace.id);
        if (pendingScrollY === null) return;

        // Data must be loaded before restoring scroll (same guard as expansion restore)
        const dataLoaded = state.quoteId && 
                          state.lineItems.length > 0 && 
                          !state.isInitialQuoteLoading;

        if (!dataLoaded) return;

        // Restore scroll position immediately (no smooth scroll - instant)
        // Use requestAnimationFrame to ensure DOM layout is complete
        requestAnimationFrame(() => {
            if (!workspace.isActive()) return;
            workspace.scrollTo(pendingScrollY);
            clearPendingScrollPosition(workspace.id);
        });
    }, [state.lineItems, state.quoteId, state.isInitialQuoteLoading, workspace.active]);


    // Register with the app-level explicit navigation guard. Avoid React Router
    // internals here: BrowserRouter cannot safely pre-block every history
    // transition, and URL/render desync is worse than a missed prompt.
    useEffect(() => {
        return registerGuard(
            () => createTarget === "order" && createOrderSubmitGuardRef.current.submission
                ? "This Order submission is unresolved. Recover the submitted Order before leaving."
                : unsavedQuoteRef.current ? "You have unsaved changes. Leave without saving?" : false,
            () => unsavedQuoteRef.current || (createTarget === "order" && !!createOrderSubmitGuardRef.current.submission),
            "quote-editor",
            createTarget === "quote" ? {save: async()=>{
                customerSelectRef.current?.commitPendingFlags?.();
                await saveCurrentQuoteDraft();
            }} : undefined,
        );
    }, [registerGuard, hasUnsavedQuoteChanges, state.handlers.saveQuote, createTarget]);

    // Warn user before leaving page if there are unsaved changes (browser navigation)
    useEffect(() => {
        if (!hasUnsavedQuoteChanges && !recoveringOrderCreate && !createOrderSubmitting) return;

        const handleBeforeUnload = (e: BeforeUnloadEvent) => {
            e.preventDefault();
            e.returnValue = ""; // Modern browsers require this for the dialog to show
        };

        window.addEventListener("beforeunload", handleBeforeUnload);
        return () => window.removeEventListener("beforeunload", handleBeforeUnload);
    }, [hasUnsavedQuoteChanges, recoveringOrderCreate, createOrderSubmitting]);

    // Reset focus attempt tracking when route changes
    useEffect(() => {
        hasAttemptedFocusRef.current = null;
    }, [location.pathname]);

    // Initial focus: focus customer search input on new quote/new order pages
    useEffect(() => {
        // Only attempt focus once per route
        if (hasAttemptedFocusRef.current === location.pathname) return;

        // Only focus if:
        // 1. Not read-only (edit mode)
        // 2. On new quote/new order route OR no customer selected yet
        // 3. User hasn't already focused an editable field
        // 4. No dialog is open
        // 5. Not still loading initial quote data
        if (readOnly) return;
        if (showConvertDialog) return;
        if (state.isInitialQuoteLoading) return; // Wait for initial load to complete

        // Check if we're on a new quote/new order route
        const isNewRoute = location.pathname === ROUTES.quotes.new || location.pathname === ROUTES.orders.new;

        // Only focus on new routes or when customer is not selected
        const shouldFocus = isNewRoute || !state.selectedCustomerId;
        if (!shouldFocus) {
            hasAttemptedFocusRef.current = location.pathname; // Mark as attempted even if we don't focus
            return;
        }

        // Check if user has already focused something (skip if they have)
        const activeEl = document.activeElement;
        const isUserFocused = activeEl && activeEl !== document.body && (
            activeEl.tagName === 'INPUT' ||
            activeEl.tagName === 'TEXTAREA' ||
            activeEl.tagName === 'SELECT' ||
            activeEl.getAttribute('role') === 'combobox' ||
            activeEl.getAttribute('contenteditable') === 'true'
        );

        if (isUserFocused) {
            hasAttemptedFocusRef.current = location.pathname;
            return;
        }

        // Mark that we've attempted focus for this route
        hasAttemptedFocusRef.current = location.pathname;

        // Use multiple animation frames + longer delay to ensure we focus after user menu/other components
        // This ensures the customer input gets focus after any header/menu components
        requestAnimationFrame(() => {
            requestAnimationFrame(() => {
                setTimeout(() => {
                    // Double-check conditions haven't changed
                    if (!workspace.isActive() || readOnly || showConvertDialog) return;
                    const stillNewRoute = location.pathname === ROUTES.quotes.new || location.pathname === ROUTES.orders.new;
                    if (!stillNewRoute && state.selectedCustomerId) return;

                    customerSelectRef.current?.focus();
                }, 250);
            });
        });
    }, [readOnly, showConvertDialog, state.isNewQuote, state.selectedCustomerId, state.isInitialQuoteLoading, location.pathname]);

    const lastUpdatedLabel = useMemo(() => {
        const q: any = state.quote as any;
        const raw = q?.updatedAt || q?.createdAt;
        if (!raw) return undefined;
        const t = new Date(raw).getTime();
        if (!Number.isFinite(t)) return undefined;
        const mins = Math.max(0, Math.round((Date.now() - t) / 60000));
        if (mins <= 1) return "just now";
        if (mins < 60) return `${mins} mins ago`;
        const hours = Math.round(mins / 60);
        return `${hours} hr${hours !== 1 ? "s" : ""} ago`;
    }, [state.quote]);

    const updatedByLabel = useMemo(() => {
        const u: any = (state.quote as any)?.user;
        if (!u) return undefined;
        const name = `${u.firstName || ""} ${u.lastName || ""}`.trim();
        return name || u.email || undefined;
    }, [state.quote]);

    /**
     * Centralized navigation decision after successful save.
     * Respects user preference for after-save navigation behavior.
     */
    const handlePostSaveNavigation = (result: { kind: "created" | "updated"; quoteId: string; quoteNumber?: string }) => {
        // Newly saved quotes use the canonical detail route.
        // (this is required for the quote to be properly loaded)
        if (result.kind === "created") {
            // /orders/new is handled by handleCreateOrder so direct orders do not
            // create quotes or consume quote numbers.
            if (createTarget === "order") {
                return;
            }

            navigate(ROUTES.quotes.detail(result.quoteId), {
                replace: true,
                preventScrollReset: true,
                state: { quoteId: result.quoteId, titanWorkspaceSaved: true },
            });
            return;
        }

        // For EXISTING quotes, check user preference
        if (preferences.afterSaveNavigation === "back") {
            navigate(backPath);
        }
        // If preference is "stay", do nothing (stay on page)
    };

    /**
     * Wrapper for save quote - saves and navigates based on user preference
     */
    const handleSave = async () => {
        try {
            if (!(await ensureAuthenticatedForSave())) return;

            // Commit any pending flags before saving
            customerSelectRef.current?.commitPendingFlags?.();

            const result = await saveCurrentQuoteDraft();
            handlePostSaveNavigation(result);
        } catch (err) {
            if (isSessionExpiredError(err)) {
                handleSessionExpired("quote-editor-save");
                return;
            }
            // Error handling is already done inside saveQuote (toast shown)
            console.error("[QuoteEditorPage] Save failed", err);
        }
    };

    /**
     * /orders/new primary action.
     * Creates an order directly without creating or converting a quote.
     */
    const handleCreateOrder = async () => {
        const guard = createOrderSubmitGuardRef.current;
        const recovering = !!guard.submission;
        if (!recovering && identifierIssue) {
            setShowOrderIdentifierError(true);
            document.getElementById(workspaceFieldId(identifierIssue.field === "label" ? "order-job-label" : "order-po-number"))?.focus();
            return;
        }
        const carrier = state.deliveryMethod === "ship" ? preferredCarrier : null;
        if (!recovering && carrier === "Other") {
            toast({ title: "Enter the carrier name", variant: "destructive" });
            return;
        }
        const externalPayer = carrier === "UPS" && upsPayer.mode !== "company" ? upsPayer : undefined;
        if (!recovering && externalPayer && (!externalPayer.accountNumber || !upsTransportationPayerInputSchema.safeParse(externalPayer).success)) {
            toast({ title: "Check the UPS payer details", description: "Enter the six-character account number and its registered billing postal code and country.", variant: "destructive" });
            return;
        }
        if (!recovering && configuredOrderSaveRouting === "ask_each_time" && !orderRouteAfterSave) {
            toast({ title: "Choose what happens after save", description: "Select whether to keep line items on the order or route eligible items.", variant: "destructive" });
            return;
        }
        const idempotencyKey = beginCreateOrderSubmit(guard);
        if (!idempotencyKey) return;
        setCreateOrderSubmitting(true);

        try {
            if (!(await ensureAuthenticatedForSave())) {
                markCreateOrderSubmitFailed(guard);
                setCreateOrderSubmitting(false);
                return;
            }

            const submission = prepareCreateOrderSubmission(guard, idempotencyKey, () => {
                customerSelectRef.current?.commitPendingFlags?.();
                return {
                    ...state.handlers.buildDirectOrderPayload(idempotencyKey),
                    ...mapShipToPayloadToQuotePatch(draftShipToData),
                    ...(carrier ? { carrier } : {}),
                    ...(externalPayer ? { upsPayer: externalPayer } : {}),
                    routeAfterSave: orderRouteAfterSave ?? "save_only",
                };
            });
            await createDirectOrderMutation.mutateAsync(submission);
        } catch (err) {
            markCreateOrderSubmitFailed(guard, !recovering && err instanceof ApiRequestError
                && isDefiniteFirstOrderRejection(err.status, err.code));
            setRecoveringOrderCreate(!!guard.submission);
            setCreateOrderSubmitting(false);
            if (isSessionExpiredError(err)) {
                handleSessionExpired("quote-editor-create-order");
                return;
            }
            // Direct order mutation handles user-facing errors; just fail-soft here.
            console.error("[QuoteEditorPage] Create Order failed", err);
        }
    };

    /**
     * Ensure quote exists and return its ID.
     * For new quotes, this saves the quote first.
     * For existing quotes, returns the current quoteId.
     * Used by artwork upload to ensure we have a quote to attach to.
     */
    const ensureQuoteId = async (): Promise<string> => {
        if (state.quoteId) {
            return state.quoteId;
        }

        if (!(await ensureAuthenticatedForSave())) {
            throw new Error(SESSION_EXPIRED_MESSAGE);
        }

        // New quote - save it first
        const result = await saveCurrentQuoteDraft();

        // In the standard quote flow, we navigate to the newly created quote so the editor adopts
        // it as canonical. In the /orders/new flow, we intentionally avoid route changes.
        if (createTarget !== "order") {
            // CRITICAL: Navigate to the newly created quote so the editor adopts it as canonical.
            // This prevents "Save Changes" from creating a duplicate quote and orphaning attachments.
            navigate(ROUTES.quotes.detail(result.quoteId), {
                replace: true,
                preventScrollReset: true,
                state: { quoteId: result.quoteId, titanWorkspaceSaved: true },
            });
        }

        return result.quoteId;
    };

    /**
     * Save quote and navigate back to quotes list
     */
    const handleSaveAndBack = async () => {
        try {
            // Commit any pending flags before saving
            customerSelectRef.current?.commitPendingFlags?.();

            await saveCurrentQuoteDraft();
            navigate(backPath, { replace: true });
        } catch (err) {
            // Error handling is already done inside saveQuote (toast shown)
            console.error("[QuoteEditorPage] Save & Back failed", err);
        }
    };

    /**
     * Handle canceling/voiding a quote (for quotes with numbers)
     * Opens modal to collect reason, then updates status to 'canceled' to maintain audit trail
     */
    const handleCancelQuote = () => {
        if (!state.quoteId) return;
        setVoidDialogOpen(true);
    };

    /**
     * Confirm void quote with reason
     */
    const handleConfirmVoid = async (reason: string) => {
        if (!state.quoteId) return;

        try {
            // Update quote status to 'canceled'
            await apiRequest("PATCH", `/api/quotes/${state.quoteId}`, {
                status: "canceled",
            });

            toast({
                title: "Quote voided",
                description: `Quote has been marked as canceled. Reason: "${reason}" (Note: Reason not saved to database yet - no server support).`,
            });

            // Invalidate queries to refresh data
            await queryClient.invalidateQueries({ queryKey: ["/api/quotes", state.quoteId] });
            await queryClient.invalidateQueries({ queryKey: ["/api/quotes"] });

            // Navigate back to quotes list
            navigate(backPath, { replace: true });
        } catch (error) {
            console.error("[handleConfirmVoid] Error voiding quote:", error);
            toast({
                title: "Error voiding quote",
                description: error instanceof Error ? error.message : "Failed to void quote",
                variant: "destructive",
            });
            throw error; // Re-throw so dialog can handle it
        }
    };

    const handleDiscard = async () => {
        if (createTarget === "order" && createOrderSubmitGuardRef.current.submission) {
            toast({ title: "Order submission unresolved", description: "Recover the submitted Order before discarding this draft.", variant: "destructive" });
            return;
        }
        // Prevent any autosave during discard
        discardInProgressRef.current = true;

        try {
            // If quote exists (persisted), delete it from server
            if (state.quoteId) {
                const confirmed = window.confirm(
                    "Discard this draft quote? This will permanently remove the quote and all line items/attachments."
                );

                if (!confirmed) {
                    discardInProgressRef.current = false;
                    return;
                }

                // Call DELETE API
                await apiRequest("DELETE", `/api/quotes/${state.quoteId}`);

                toast({
                    title: "Draft discarded",
                    description: "Quote has been deleted.",
                });
            }

            // Reset local state (for both persisted and unpersisted quotes)
            await state.handlers.discardAllChanges();
            clearDraftShipToData();
            setExpandedKey(null);

            // Navigate back to quotes list
            navigate(backPath, { replace: true });
        } catch (error) {
            console.error("[handleDiscard] Error discarding quote:", error);
            toast({
                title: "Error discarding draft",
                description: error instanceof Error ? error.message : "Failed to discard quote",
                variant: "destructive",
            });
        } finally {
            discardInProgressRef.current = false;
        }
    };

    /**
     * Handle back navigation with unsaved changes check
     * Uses a local dialog for this page's explicit Back button. Global
     * sidebar/topbar navigation is handled by NavigationGuardContext.
     */
    const handleBack = () => {
        if (hasUnsavedQuoteChanges) {
            // Set up pending navigation for the back button
            setPendingNavigation(() => () => navigate(backPath));
            setShowUnsavedChangesDialog(true);
        } else {
            navigate(backPath);
        }
    };

    const handleQuoteListStep = async (direction: -1 | 1) => {
        if (hasUnsavedQuoteChanges) {
            setPendingNavigation(() => () => { void quoteListNavigation.go(direction); });
            setShowUnsavedChangesDialog(true);
            return;
        }
        await quoteListNavigation.go(direction);
    };

    /**
     * Handle "Save & Leave" from unsaved changes dialog
     */
    const handleSaveAndLeave = async () => {
        try {
            await saveCurrentQuoteDraft();
            setShowUnsavedChangesDialog(false);

            if (pendingNavigation) {
                pendingNavigation();
                setPendingNavigation(null);
            } else {
                navigate(backPath);
            }
        } catch (err) {
            // Error is already shown via toast in saveQuote
            console.error("[QuoteEditorPage] Save & Leave failed", err);
            // Keep dialog open so user can try again or choose another option
        }
    };

    /**
     * Handle "Discard & Leave" from unsaved changes dialog
     */
    const handleDiscardAndLeave = () => {
        clearDraftShipToData();
        setShowUnsavedChangesDialog(false);

        if (pendingNavigation) {
            pendingNavigation();
            setPendingNavigation(null);
        } else {
            navigate(backPath);
        }
    };

    /**
     * Handle "Cancel" from unsaved changes dialog
     */
    const handleCancelNavigation = () => {
        setShowUnsavedChangesDialog(false);
        setPendingNavigation(null);
    };

    const orderInternalNotesPanel = (
        <details className="group rounded-md border border-border/60 bg-muted/20" data-testid="order-internal-notes">
            <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 text-sm font-medium">
                <StickyNote className="h-4 w-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1">Internal Notes<span className="block text-xs font-normal text-muted-foreground">{state.orderInternalNotes.trim() ? "Notes added" : "Staff only"}</span></span>
                <ChevronDown className="h-4 w-4 text-muted-foreground group-open:rotate-180" />
            </summary>
            <div className="px-3 pb-3">
                <Label htmlFor="order-internal-notes" className="sr-only">Internal notes</Label>
                <Textarea
                    id={workspace.fieldId("order-internal-notes")}
                    placeholder="Visible to internal staff only"
                    value={state.orderInternalNotes}
                    onChange={e => state.handlers.setOrderInternalNotes(e.target.value)}
                    readOnly={readOnly}
                    rows={3}
                    className="min-h-[80px]"
                />
            </div>
        </details>
    );

    const identityPanel = (
        <CustomerCard
            ref={customerSelectRef}
            selectedCustomerId={state.selectedCustomerId}
            selectedCustomer={state.selectedCustomer}
            selectedContactId={state.selectedContactId}
            selectedContact={state.selectedContact}
            contacts={state.contacts}
            effectiveTaxRate={state.effectiveTaxRate}
            pricingTier={state.pricingTier}
            discountPercent={state.discountPercent}
            markupPercent={state.markupPercent}
            marginPercent={state.marginPercent}
            deliveryMethod={state.deliveryMethod}
            readOnly={readOnly}
            detailPresentation={isQuoteDetail}
            quoteValidUntil={(state.quote as any)?.validUntil ?? null}
            detailInternalNotes={isQuoteDetail ? <details className="group rounded-md border border-border/60 bg-muted/20" data-testid="quote-internal-notes"><summary className="cursor-pointer px-3 py-2 text-sm font-medium">Internal Notes{state.quoteNotes.trim() ? ` · ${state.quoteNotes.trim().slice(0, 60)}` : ""}</summary><div className="border-t border-border/50 p-3"><Textarea id={workspace.fieldId("quote-job-notes")} placeholder="Visible to internal staff only" value={state.quoteNotes} onChange={e => state.handlers.setQuoteNotes(e.target.value)} readOnly={readOnly} rows={3} className="min-h-[80px]" /></div></details> : undefined}
            detailFulfillmentControl={isQuoteDetail ? <Select value={state.deliveryMethod} onValueChange={value => saveFulfillmentMethod(value as "pickup" | "ship" | "deliver")} disabled={readOnly}><SelectTrigger className="h-9 min-w-0" aria-label="Quote fulfillment method"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="pickup">Pickup</SelectItem><SelectItem value="ship">Ship</SelectItem><SelectItem value="deliver">Deliver</SelectItem></SelectContent></Select> : undefined}
            jobLabel={state.jobLabel}
            identifierPolicy={identifierPolicy}
            identifierIssue={createTarget === "order" && showOrderIdentifierError ? identifierIssue : null}
            requestedDueDate={state.requestedDueDate}
            deadlineJson={state.deadlineJson}
            onDeadlineChange={state.handlers.setDeadlineJson}
            poNumber={state.orderPoNumber}
            promisedDate={state.orderPromisedDate}
            priority={state.orderPriority}
            showOrderFields={createTarget === "order"}
            orderInternalNotes={createTarget === "order" ? orderInternalNotesPanel : undefined}
            orderFulfillment={createTarget === "order" ? (
                <>
                    <div className="space-y-1.5">
                        <div className="text-sm font-medium text-muted-foreground">Fulfillment</div>
                        <div className="text-sm font-medium">{state.deliveryMethod === "pickup" ? "Pickup" : state.deliveryMethod === "deliver" ? "Deliver" : "Ship"}</div>
                    </div>
                    <div className="flex min-w-0 items-center justify-between gap-2 border-t border-border/50 pt-3 text-sm text-muted-foreground">
                        <span className="min-w-0 break-words">{state.deliveryMethod === "pickup" ? "Pickup by customer" : (fulfillmentShipToData.company || fulfillmentShipToData.name || "Address pending")}</span>
                        <Button type="button" variant="outline" size="sm" className="h-8 shrink-0 px-2" onClick={() => workspace.getElementById("new-order-fulfillment")?.scrollIntoView({ behavior: "smooth", block: "start" })}>Edit</Button>
                    </div>
                </>
            ) : undefined}
            tags={state.tags}
            onCustomerChange={state.handlers.setCustomer}
            onContactChange={state.handlers.setContactId}
            onContactResolved={state.handlers.setResolvedContact}
            onJobLabelChange={state.handlers.setJobLabel}
            onRequestedDueDateChange={state.handlers.setRequestedDueDate}
            onPoNumberChange={state.handlers.setOrderPoNumber}
            onPromisedDateChange={state.handlers.setOrderPromisedDate}
            onPriorityChange={state.handlers.setOrderPriority}
            onAddTag={state.handlers.addTag}
            onRemoveTag={state.handlers.removeTag}
        />
    );

    const lineItemsPanel = (
        <LineItemsSection
            quoteId={state.quoteId}
            customerId={state.selectedCustomerId}
            readOnly={readOnly}
            lineItems={state.lineItems}
            products={state.products}
            expandedKey={expandedKey}
            onExpandedKeyChange={setExpandedKey}
            isCreatingDraft={state.isCreatingDraft}
            onCreateDraftLineItem={state.handlers.createDraftLineItem}
            onUpdateLineItem={state.handlers.updateLineItemLocal}
            onSaveLineItem={state.handlers.saveLineItem}
            onDuplicateLineItem={state.handlers.duplicateLineItem}
            onRemoveLineItem={state.handlers.removeLineItem}
            onReorderLineItems={state.handlers.reorderLineItemsByKeys}
            ensureQuoteId={createTarget === "order" ? undefined : ensureQuoteId}
            ensureLineItemId={createTarget === "order" ? undefined : state.handlers.ensureLineItemId}
            createTarget={createTarget}
            detailPresentation={isQuoteDetail}
        />
    );

    const fulfillmentPanel = (
        <OrderFulfillmentPanel
            presentation={createTarget === "order" ? "order-entry" : isQuoteDetail ? "order-detail" : "default"}
            mode="quote"
            parentType="quote"
            fulfillmentMethod={state.deliveryMethod as 'pickup' | 'ship' | 'deliver'}
            shipToData={fulfillmentShipToData}
            shippingInstructions={state.quoteNotes}
            shippingCents={state.shippingCents}
            shippingCarrierFields={createTarget === "order" && state.deliveryMethod === "ship" ? (
                <ShippingCarrierField label="Preferred Shipping Carrier" value={shippingCarrier} onChange={setShippingCarrier}
                    disabled={readOnly || createOrderSubmitting || recoveringOrderCreate} />
            ) : undefined}
            upsBillingFields={createTarget === "order" && state.deliveryMethod === "ship" && preferredCarrier === "UPS" ? (
                <UpsPayerFields value={upsPayer} onChange={setUpsPayer} disabled={readOnly || createOrderSubmitting || recoveringOrderCreate} />
            ) : undefined}
            shippingPriceLabel={createTarget === "order" && state.deliveryMethod === "ship" && preferredCarrier === "UPS" && upsPayer.mode !== "company" ? "Separate handling charge" : undefined}
            canEditOrder={!readOnly}
            isEditingFulfillment={!readOnly}
            onFulfillmentMethodChange={!readOnly ? saveFulfillmentMethod : undefined}
            onShippingInstructionsChange={!readOnly ? ((instructions: string | null) => state.handlers.setQuoteNotes(instructions ?? '')) : undefined}
            onShipToChange={!readOnly ? saveShipTo : undefined}
            onShippingCentsChange={!readOnly ? saveShippingCents : undefined}
            defaultCustomer={state.selectedCustomer}
        />
    );

    const renderSummaryCard = () => (
        <SummaryCard
            lineItems={state.lineItems}
            products={state.products}
            subtotal={state.subtotal}
            taxAmount={state.taxAmount}
            grandTotal={state.grandTotal}
            effectiveTaxRate={state.effectiveTaxRate}
            discountAmount={state.discountAmount}
            orderDiscountMode={createTarget === "order" ? state.orderDiscountMode : undefined}
            orderDiscountPercent={createTarget === "order" ? state.orderDiscountPercent : undefined}
            shippingCents={state.shippingCents}
            deliveryMethod={state.deliveryMethod}
            selectedCustomer={state.selectedCustomer}
            selectedContactId={state.selectedContactId}
            selectedContact={state.selectedContact as QuoteRecipientContactLike | null}
            pricingStale={state.pricingStale}
            canSaveQuote={state.canSaveQuote || (createTarget === "order" && recoveringOrderCreate)}
            isSaving={createTarget === "order" ? (createOrderSubmitting || createDirectOrderMutation.isPending) : state.isSaving}
            hasUnsavedChanges={hasUnsavedQuoteChanges}
            readOnly={readOnly}
            showSaveInFooter={!isQuoteDetail}
            onSave={createTarget === "order" ? handleCreateOrder : handleSave}
            onSaveAndBack={createTarget === "order" ? undefined : (preferences.afterSaveNavigation === "back" ? undefined : handleSaveAndBack)}
            afterSaveNavigation={preferences.afterSaveNavigation}
            primaryActionLabel={createTarget === "order" ? (recoveringOrderCreate ? "Recover submitted Order" : orderRouteAfterSave === "route_eligible" ? "Create & Route Eligible Items" : "Create Order") : undefined}
            primaryActionSavingLabel={createTarget === "order" ? (recoveringOrderCreate ? "Recovering Order…" : "Creating Order…") : undefined}
            onConvertToOrder={createTarget === "order" ? (() => {}) : (() => setShowConvertDialog(true))}
            canConvertToOrder={state.canConvertToOrder}
            convertToOrderPending={state.convertToOrderHook?.isPending}
            showConvertToOrder={createTarget !== "order" && !!state.quoteId}
            onDiscard={handleDiscard}
            quoteId={state.quoteId}
            quoteNumber={(state.quote as any)?.quoteNumber ?? null}
            quoteStatus={(state.quote as any)?.status ?? null}
            onDiscountAmountChange={state.handlers.setDiscountAmount}
            onOrderDiscountModeChange={createTarget === "order" ? state.handlers.setOrderDiscountMode : undefined}
            onOrderDiscountPercentChange={createTarget === "order" ? state.handlers.setOrderDiscountPercent : undefined}
            quoteTaxExempt={state.quoteTaxExempt}
            quoteTaxRateOverride={state.quoteTaxRateOverride}
            onQuoteTaxExemptChange={state.handlers.setQuoteTaxExempt}
            onQuoteTaxRateOverrideChange={state.handlers.setQuoteTaxRateOverride}
            workflowState={workflowState || undefined}
            requireApproval={orgPreferences?.quotes?.requireApproval || false}
            isInternalUser={user ? ['owner', 'admin', 'manager', 'employee'].includes((user.role || '').toLowerCase()) : false}
            onPreviewQuote={handlePreviewQuote}
            onDownloadQuote={handleDownloadQuote}
            onSendQuote={handleSendQuote}
            onApprove={handleApprove}
            onApproveAndSend={handleApproveAndSend}
            onRequestApproval={handleRequestApproval}
            isApproving={approveMutation.isPending}
            isApprovingAndSending={approveAndSendMutation.isPending}
            isRequestingApproval={requestApprovalMutation.isPending}
            showOrderActions={createTarget !== "order"}
            actionPortalTarget={isQuoteDetail ? detailActionTarget : undefined}
            presentation={createTarget === "order" ? "order" : isQuoteDetail ? "detail" : "quote"}
        />
    );

    const quotePrimaryActions = isQuoteDetail ? (() => {
        const preview = getQuotePreviewEligibility({ quoteId: state.quoteId, isSaving: state.isSaving, lineItems: state.lineItems });
        const send = getQuoteSendEligibility({
            quoteId: state.quoteId,
            isSaving: state.isSaving,
            lineItems: state.lineItems,
            selectedCustomer: state.selectedCustomer,
            selectedContactId: state.selectedContactId,
            selectedContact: state.selectedContact as QuoteRecipientContactLike | null,
            workflowState: workflowState || undefined,
            requireApproval: orgPreferences?.quotes?.requireApproval || false,
        });
        const requiresApproval = orgPreferences?.quotes?.requireApproval || false;
        const isApprover = user ? ["owner", "admin", "manager", "employee"].includes((user.role || "").toLowerCase()) : false;
        const approvalStage = workflowState === "draft" || workflowState === "pending_approval";
        const actionClass = "h-10 rounded-md px-3 text-xs font-semibold";
        return <>
            <Button type="button" variant="outline" size="sm" className={ORDER_DETAIL_SECONDARY_ACTION_CLASS} onClick={handlePreviewQuote} disabled={!preview.enabled} title={preview.reason ?? "Preview Quote"}><Eye className="mr-1.5 h-4 w-4" />Preview</Button>
            {requiresApproval && approvalStage && isApprover ? <>
                <Button type="button" size="sm" className={actionClass} onClick={handleApprove} disabled={approveMutation.isPending || approveAndSendMutation.isPending || state.isSaving}><CheckCircle className="mr-1.5 h-4 w-4" />{approveMutation.isPending ? "Approving…" : "Approve"}</Button>
                <Button type="button" size="sm" className={actionClass} onClick={handleApproveAndSend} disabled={approveMutation.isPending || approveAndSendMutation.isPending || state.isSaving}>{approveAndSendMutation.isPending ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <Mail className="mr-1.5 h-4 w-4" />}{approveAndSendMutation.isPending ? "Sending…" : "Approve & Send"}</Button>
            </> : requiresApproval && workflowState === "draft" && !isApprover ?
                <Button type="button" size="sm" className={actionClass} onClick={handleRequestApproval} disabled={requestApprovalMutation.isPending || state.isSaving}>{requestApprovalMutation.isPending ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <CheckCircle className="mr-1.5 h-4 w-4" />}{requestApprovalMutation.isPending ? "Requesting…" : "Request Approval"}</Button>
            : !(requiresApproval && approvalStage) ?
                <Button type="button" size="sm" className={actionClass} onClick={handleSendQuote} disabled={send.actionState === "blocked" || !send.enabled} title={send.reason ?? "Send Quote"}><Mail className="mr-1.5 h-4 w-4" />Send Quote</Button>
            : null}
        </>;
    })() : null;

    const orderRoutingPanel = createTarget === "order" && !readOnly && recoveringOrderCreate ? (
        <p className="text-sm text-muted-foreground">Recovery uses the details from your original submission.</p>
    ) : createTarget === "order" && !readOnly ? (
        <div className="min-w-0 space-y-1 sm:w-60">
            <Label htmlFor="order-route-after-save" className="text-xs font-medium text-muted-foreground">After creating the order</Label>
            <Select value={orderRouteAfterSave ?? undefined} onValueChange={(value) => setOrderRouteAfterSave(value as "save_only" | "route_eligible")}>
                <SelectTrigger id="order-route-after-save" className="h-9">
                    <SelectValue placeholder="Choose routing" />
                </SelectTrigger>
                <SelectContent>
                    <SelectItem value="save_only">Keep line items on Order</SelectItem>
                    <SelectItem value="route_eligible">Route eligible line items</SelectItem>
                </SelectContent>
            </Select>
            <p className="sr-only">
                {orderRouteAfterSave === "route_eligible"
                    ? "Eligible lines enter Design, Proofing, or Prepress after artwork checks."
                    : "Create the order without starting production workflows."}
            </p>
        </div>
    ) : null;

    // EARLY RETURNS MUST COME AFTER ALL HOOKS
    // Permission check
    if (!state.isInternalUser) {
        return (
            <div className="container mx-auto p-6">
                <Card>
                    <CardContent className="py-16 text-center">
                        <p className="text-muted-foreground">Access denied. This page is for internal staff only.</p>
                    </CardContent>
                </Card>
            </div>
        );
    }

    if (state.quoteLoadError) return <div className="p-6" role="alert"><h2 className="font-semibold">Quote unavailable</h2><p className="text-sm text-muted-foreground">This record could not be loaded. It may have been removed or you may no longer have access. You can close this tab or retry from the Quotes list.</p></div>;

    // Show loading placeholder only for initial load of a valid quoteId
    if (state.isInitialQuoteLoading && !state.isQuoteRefreshing) {
        return (
            <div className="max-w-7xl mx-auto px-4 py-6 space-y-6">
                <div className="space-y-3">
                    <Skeleton className="h-8 w-40" />
                    <Skeleton className="h-10 w-64" />
                </div>
                <div className="grid gap-4 md:grid-cols-2">
                    <Skeleton className="h-44 w-full" />
                    <Skeleton className="h-44 w-full" />
                </div>
                <div className="grid gap-6 md:grid-cols-[2fr_1fr]">
                    <div className="space-y-4">
                        <Skeleton className="h-10 w-48" />
                        <Skeleton className="h-56 w-full" />
                        <Skeleton className="h-40 w-full" />
                    </div>
                    <div className="space-y-4">
                        <Skeleton className="h-72 w-full" />
                    </div>
                </div>
            </div>
        );
    }

    return (
        <div className="min-h-screen bg-background">
            <div className={createTarget === "order" ? "mx-auto w-full max-w-none px-4 py-6 sm:px-6 lg:px-8" : isQuoteDetail ? "w-full px-4 py-6 sm:px-5 lg:px-5" : "mx-auto w-full max-w-[1600px] px-6 py-4"}>
                {/* Top bar: Back + Quote # + Status + Actions */}
                {createTarget === "order" ? (
                    <PageHeader
                        title="New Order"
                        subtitle="Build line items and review the order."
                        backButton={<Button type="button" variant="outline" size="sm" onClick={handleBack} className="shrink-0 gap-2"><ArrowLeft className="h-4 w-4" />Orders</Button>}
                        className="items-start gap-4 pb-3 [&>div:first-child]:items-start"
                    />
                ) : <QuoteHeader
                    quoteNumber={(state.quote as any)?.quoteNumber || ""}
                    quoteId={state.quoteId}
                    newTitle={undefined}
                    canDuplicateQuote={state.canDuplicateQuote}
                    isDuplicatingQuote={state.isDuplicatingQuote}
                    status={(state.quote as any)?.status}
                    effectiveWorkflowState={workflowState}
                    detailPresentation={isQuoteDetail}
                    editMode={newQuoteEditMode}
                    editModeDisabled={state.isSaving || isLocked}
                    onEditModeChange={setNewQuoteEditMode}
                    showReviseButton={isLocked && !partialConversion}
                    isRevisingQuote={reviseMutation.isPending}
                    onBack={handleBack}
                    onSectionHome={handleBack}
                    listNavigation={isQuoteDetail ? { ...quoteListNavigation, go: handleQuoteListStep } : undefined}
                    primaryActions={quotePrimaryActions}
                    onDuplicateQuote={() => setShowDuplicateDialog(true)}
                    onReviseQuote={handleReviseQuote}
                    onSave={handleSave}
                    canSaveQuote={!readOnly && state.canSaveQuote}
                    isSaving={state.isSaving}
                />}

                {isLocked && lockedHint && (
                    <Alert className="mt-4 border-amber-200 bg-amber-50 dark:border-amber-800 dark:bg-amber-950">
                        <Lock className="h-4 w-4 text-amber-600 dark:text-amber-400" />
                        <AlertDescription className="flex items-center justify-between text-amber-900 dark:text-amber-100">
                            <span>{lockedHint}</span>
                            {conversionQuote?.conversionManifest && (
                                <Button variant="outline" onClick={() => setShowConvertDialog(true)}>View converted lines</Button>
                            )}
                            {workflowState === 'converted' && convertedToOrderId && (
                                <Button
                                    variant="link"
                                    size="sm"
                                    className="text-amber-900 dark:text-amber-100 underline"
                                    onClick={() => navigate(`/orders/${convertedToOrderId}`, { state: { referrer: buildReferrer(location) } })}
                                >
                                    View Order <ExternalLink className="ml-1 h-3 w-3" />
                                </Button>
                            )}
                        </AlertDescription>
                    </Alert>
                )}

                {createTarget === "order" ? (
                    <OrderEntryWorkspace
                        identity={identityPanel}
                        lineItems={lineItemsPanel}
                        fulfillment={fulfillmentPanel}
                        actions={
                            <div className="flex min-w-0 flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
                                {orderRoutingPanel}
                                <OrderCreateActions
                                    inline
                                    canSaveQuote={state.canSaveQuote || recoveringOrderCreate}
                                    isSaving={createOrderSubmitting || createDirectOrderMutation.isPending}
                                    onSave={handleCreateOrder}
                                    onDiscard={handleDiscard}
                                    primaryActionLabel={recoveringOrderCreate ? "Recover submitted Order" : orderRouteAfterSave === "route_eligible" ? "Create & Route Eligible Items" : "Create Order"}
                                    primaryActionSavingLabel={recoveringOrderCreate ? "Recovering Order…" : "Creating Order…"}
                                />
                            </div>
                        }
                        summary={renderSummaryCard()}
                    />
                ) : (
                    <div className={isQuoteDetail ? "space-y-4" : "mt-6 grid gap-6 lg:grid-cols-[1fr_400px]"}>
                        <div className={isQuoteDetail ? "space-y-4" : "space-y-6"}>
                            {identityPanel}
                            {lineItemsPanel}
                            {!isQuoteDetail && renderSummaryCard()}
                        </div>
                        <QuoteBottomLayout detail={isQuoteDetail}>
                          {isQuoteDetail && <div className="min-w-0 xl:order-1">{renderSummaryCard()}</div>}
                          <div className={isQuoteDetail ? "min-w-0 xl:order-2" : "min-w-0"}>{fulfillmentPanel}</div>
                          <div className={isQuoteDetail ? "min-w-0 space-y-3 xl:order-3" : "space-y-6"}>
                            {isQuoteDetail ? <>
                                {!!state.quoteId && <DetailUtilitySection title="Attachments"><QuoteAttachmentsPanel quoteId={state.quoteId} locked={isLocked} /></DetailUtilitySection>}
                                {state.isInternalUser && <DetailUtilitySection title="Customer Portal"><div className="flex items-start justify-between gap-3"><div><Label htmlFor="quote-portal-visibility" className="text-sm font-medium">Visible in customer portal</Label><p className="text-xs text-muted-foreground">{state.visibleInCustomerPortal ? "Customers can see this quote." : "Hidden until staff turns this on."}</p></div><Switch id="quote-portal-visibility" checked={state.visibleInCustomerPortal} onCheckedChange={handlePortalVisibilityChange} disabled={state.isSaving || portalVisibilityMutation.isPending} /></div></DetailUtilitySection>}
                                <DetailUtilitySection title="Customer-Facing Notes" icon={<StickyNote className="h-4 w-4 text-muted-foreground" />}><Textarea id="quote-customer-notes" value={state.customerNotes} onChange={e => state.handlers.setCustomerNotes(e.target.value)} placeholder="Shown on the customer Quote" readOnly={readOnly} rows={4} className="w-full" /><p className="mt-2 text-xs text-muted-foreground">Shown on the customer Quote, PDF, email, and portal.</p></DetailUtilitySection>
                                <DetailUtilitySection title="Timeline"><TimelinePanel quoteId={state.quoteId ?? undefined} orderId={convertedToOrderId ?? undefined} limit={100} /></DetailUtilitySection>
                                <DetailUtilitySection title="Secondary Actions" forceMount><div ref={setDetailActionTarget} /></DetailUtilitySection>
                            </> : <>
                            {state.isInternalUser && (
                                <Card className="rounded-lg border border-border/40 bg-card/50">
                                    <CardHeader className="pb-3">
                                        <CardTitle className="text-base font-medium">Customer Portal</CardTitle>
                                        <CardDescription>
                                            Staff can control whether this saved quote appears for the customer.
                                        </CardDescription>
                                    </CardHeader>
                                    <CardContent>
                                        <div className="flex items-start justify-between gap-4 rounded-md border border-border/50 bg-background/40 p-3">
                                            <div className="space-y-1">
                                                <Label htmlFor="quote-portal-visibility" className="cursor-pointer text-sm font-medium">
                                                    Visible in customer portal
                                                </Label>
                                                <p className="text-xs text-muted-foreground">
                                                    {state.visibleInCustomerPortal
                                                        ? "Customers can see this quote in Dashboard and Quotes."
                                                        : "Hidden from customer portal until staff turns this on."}
                                                </p>
                                            </div>
                                            <Switch
                                                id="quote-portal-visibility"
                                                checked={state.visibleInCustomerPortal}
                                                onCheckedChange={handlePortalVisibilityChange}
                                                disabled={state.isSaving || portalVisibilityMutation.isPending}
                                            />
                                        </div>
                                    </CardContent>
                                </Card>
                            )}

                            {/* Quote documents and attachments use the Order utility column. */}
                            {!!state.quoteId && (
                                <Card>
                                    <CardHeader className="px-4 py-3">
                                        <CardTitle className="text-base font-medium">Attachments</CardTitle>
                                    </CardHeader>
                                    <CardContent className="px-4 pb-4 pt-0">
                                        <QuoteAttachmentsPanel quoteId={state.quoteId} locked={isLocked} />
                                    </CardContent>
                                </Card>
                            )}

                            {createTarget === "quote" && (
                                <Card>
                                    <CardHeader className="pb-3">
                                        <CardTitle className="text-base font-medium">
                                            <WorkspaceLabel htmlFor="quote-customer-notes">Customer-Facing Notes</WorkspaceLabel>
                                        </CardTitle>
                                    </CardHeader>
                                    <CardContent>
                                        <Textarea
                                            id="quote-customer-notes"
                                            value={state.customerNotes}
                                            onChange={(e) => state.handlers.setCustomerNotes(e.target.value)}
                                            placeholder="Shown on the customer Quote"
                                            readOnly={readOnly}
                                            rows={4}
                                            className="w-full"
                                        />
                                        <p className="mt-2 text-xs text-muted-foreground">Shown on the customer Quote, PDF, email, and portal.</p>
                                    </CardContent>
                                </Card>
                            )}

                            {/* Internal Notes (uses existing quote shippingInstructions / editor quoteNotes field) */}
                            <Card>
                                <CardHeader className="pb-3">
                                    <CardTitle className="text-base font-medium">
                                        <WorkspaceLabel htmlFor="quote-job-notes">Internal Quote / Job Notes</WorkspaceLabel>
                                    </CardTitle>
                                </CardHeader>
                                <CardContent>
                                    <Textarea
                                        id={workspace.fieldId("quote-job-notes")}
                                        placeholder="Visible to internal staff only"
                                        value={state.quoteNotes}
                                        onChange={(e) => state.handlers.setQuoteNotes(e.target.value)}
                                        readOnly={readOnly}
                                        rows={5}
                                        className="w-full"
                                    />
                                    {!readOnly && state.quoteNotes.trim().length === 0 && (
                                        <div className="mt-2 text-xs text-muted-foreground">
                                            Saved with the Quote; carried into the Order on conversion. Not shown on the customer Quote.
                                        </div>
                                    )}
                                </CardContent>
                            </Card>

                            {/* Timeline */}
                            <Card>
                                <CardContent className="p-4">
                                    <div className="flex items-start justify-between gap-3">
                                        <div className="text-[11px] font-medium text-muted-foreground">Timeline</div>
                                        <button
                                            type="button"
                                            onClick={() => setTimelineOpen(v => !v)}
                                            className="shrink-0 text-[11px] text-muted-foreground hover:text-foreground underline underline-offset-4"
                                        >
                                            {timelineOpen ? "Hide" : "Show"}
                                        </button>
                                    </div>

                                    {timelineOpen ? (
                                        <div className="mt-3">
                                            <TimelinePanel
                                                quoteId={state.quoteId ?? undefined}
                                                orderId={convertedToOrderId ?? undefined}
                                                limit={100}
                                            />
                                        </div>
                                    ) : null}
                                </CardContent>
                            </Card>
                            </>}
                        </div>
                    </QuoteBottomLayout>
                    </div>
                )}
            </div>

            {/* Convert to Order Dialog */}
            <ConvertQuoteToOrderDialog
                quoteId={state.quoteId}
                open={showConvertDialog}
                onOpenChange={setShowConvertDialog}
                isLoading={state.convertToOrderHook?.isPending}
                onSubmit={state.handlers.convertToOrder}
                requestedDeadline={state.deadlineJson?.requested}
            />

            <QuoteRecipientFallbackDialog
                open={recipientFallbackOpen}
                contacts={
                    state.selectedContact?.id
                        ? [
                            state.selectedContact as QuoteRecipientContactLike,
                            ...((state.contacts || []) as QuoteRecipientContactLike[]).filter((contact) => contact.id !== state.selectedContact?.id),
                        ]
                        : (state.contacts || []) as QuoteRecipientContactLike[]
                }
                selectedContactId={state.selectedContactId}
                initialRecipientEmail={recipientFallbackDefaults.email}
                initialSubject={recipientFallbackDefaults.subject}
                initialBody={recipientFallbackDefaults.body}
                attachPdfDefault={resolveAttachQuotePdfDefault(orgPreferences)}
                isSending={sendQuoteEmailMutation.isPending}
                error={sendQuoteEmailMutation.error?.message}
                deliveryUnconfirmed={(sendQuoteEmailMutation.error as { code?: string } | null)?.code === "EMAIL_DELIVERY_UNCONFIRMED"}
                onOpenChange={setRecipientFallbackOpen}
                onSubmit={sendQuoteEmailMutation.mutateAsync}
            />

            <AlertDialog open={showDuplicateDialog} onOpenChange={setShowDuplicateDialog}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>Duplicate Quote</AlertDialogTitle>
                        <AlertDialogDescription>
                            Choose whether the new draft should copy only quote data or also relink existing artwork and attachment records.
                        </AlertDialogDescription>
                    </AlertDialogHeader>

                    <div className="grid gap-3">
                        <div className="rounded-lg border border-border/60 bg-muted/20 p-3">
                            <div className="text-sm font-medium text-foreground">Quote only</div>
                            <div className="mt-1 text-sm text-muted-foreground">
                                Copies quote details and line items. Artwork and attachments stay on the original quote.
                            </div>
                        </div>
                        <div className="rounded-lg border border-border/60 bg-muted/20 p-3">
                            <div className="text-sm font-medium text-foreground">Quote + artwork</div>
                            <div className="mt-1 text-sm text-muted-foreground">
                                Copies quote details, line items, and attachment links without duplicating the underlying files.
                            </div>
                        </div>
                    </div>

                    <AlertDialogFooter>
                        <AlertDialogCancel disabled={state.isDuplicatingQuote}>Cancel</AlertDialogCancel>
                        <AlertDialogAction
                            onClick={(event) => {
                                event.preventDefault();
                                void handleDuplicateChoice("quote_only");
                            }}
                            disabled={state.isDuplicatingQuote}
                            className="bg-secondary text-secondary-foreground hover:bg-secondary/80"
                        >
                            Duplicate quote only
                        </AlertDialogAction>
                        <AlertDialogAction
                            onClick={(event) => {
                                event.preventDefault();
                                void handleDuplicateChoice("quote_with_artwork");
                            }}
                            disabled={state.isDuplicatingQuote}
                        >
                            Duplicate quote + artwork
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>

            {/* Unsaved Changes Dialog - for both Back button and navigation blocking */}
            {showUnsavedChangesDialog && (
                <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
                    <Card className="max-w-md w-full">
                        <CardHeader>
                            <CardTitle>Unsaved Changes</CardTitle>
                            <CardDescription>
                                You have unsaved changes. What would you like to do?
                            </CardDescription>
                        </CardHeader>
                        <CardContent className="flex flex-col gap-3">
                            <Button
                                onClick={handleSaveAndLeave}
                                disabled={state.isSaving}
                                className="w-full"
                            >
                                {state.isSaving ? "Saving..." : "Save & Leave"}
                            </Button>
                            <Button
                                variant="destructive"
                                onClick={handleDiscardAndLeave}
                                disabled={state.isSaving}
                                className="w-full"
                            >
                                Discard & Leave
                            </Button>
                            <Button
                                variant="outline"
                                onClick={handleCancelNavigation}
                                disabled={state.isSaving}
                                className="w-full"
                            >
                                Cancel
                            </Button>
                        </CardContent>
                    </Card>
                </div>
            )}

            {/* Void Quote Dialog */}
            <VoidQuoteDialog
                open={voidDialogOpen}
                onOpenChange={setVoidDialogOpen}
                quoteNumber={(state.quote as any)?.quoteNumber}
                onConfirm={handleConfirmVoid}
            />
        </div>
    );
}
