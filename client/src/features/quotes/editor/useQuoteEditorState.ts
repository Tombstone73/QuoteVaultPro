import { customLineTitle } from "@shared/lineItemTitle";
import { editorSemanticEqual, editorNumberEqual } from '@/lib/editorSemanticState';
import { useWorkspaceParams as useParams, useWorkspaceNavigate as useNavigate, useWorkspaceLocation as useLocation } from "@/contexts/WorkspaceContext";
import { deadlineIntentEqual, type OrderDeadlineState } from "@shared/orderDeadline";
import { LineCreateIntentStore, LineCreateSubmitGuard } from "@/lib/lineCreateIntent";
import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";

import { useToast } from "@/hooks/use-toast";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { isSessionExpiredError, notifySessionExpired } from "@/lib/authUtils";
import { useAuth } from "@/hooks/useAuth";
import { useOrgPreferences } from "@/hooks/useOrgPreferences";
import { useConvertQuoteToOrder } from "@/hooks/useOrders";
import { ROUTES } from "@/config/routes";
import type { CustomerWithContacts } from "@/components/CustomerSelect";
import { getContactCustomerConflict, resolveOrderCustomerIdFromContact, type ContactPickerContact } from "@/lib/contactPicker";
import type { Product, ProductVariant, QuoteWithRelations, ProductOptionItem, Organization } from "@shared/schema";
import type { LineItemOptionSelectionsV2 } from "@shared/optionTreeV2";
import { injectDerivedMaterialOptionIntoProductOptions } from "@shared/productOptionUi";
import { isPbv2Product } from "@/lib/pbv2Utils";
import type { QuoteLineItemDraft, Address, OptionSelection } from "./types";
import { buildDirectOrderPayloadFromEditorState, type DirectOrderPayload } from "./directOrderPayload";
import {
    mergeLineItemPatchSafely,
    reconcileLineItemListSafely,
    resolveLineItemDisplayPriceCents,
} from "@/components/orders/orderLineItemEditState";
import { buildQuoteLineItemSavePayload, buildQuoteLineUpdate, hasExplicitLineItemPriceOverride } from "./quoteLineItemSavePayload";
import { cloneQuoteLineItemDraft, createQuoteLineItemTempId } from "./quoteLineItemClone";
import { productRequiresEnteredDimensions } from "@shared/productMeasurementMode";
import { getProductWorkflowDefaults } from "@shared/productWorkflowIntent";
import { hydrateLineItemEditPricingState } from "@shared/lineItemPriceOverrides";
import { applyQuoteLineSequence } from "./quoteLineSequence";
import { getEffectiveWorkflowState, isQuoteLocked } from "@shared/quoteWorkflow";
import { getBillableBundleRoots } from "@shared/billableBundleLines";
import { calculateEditorCommercialTotals, percentForMonetaryDiscount } from "./editorCommercialTotals";

type QuoteEditorRouteParams = {
    id?: string;
    quoteId?: string;
};

/**
 * Result type for saveQuote operation
 */
export type SaveQuoteResult =
    | { kind: "created"; quoteId: string; quoteNumber?: string }
    | { kind: "updated"; quoteId: string; quoteNumber?: string };

export type QuoteDuplicateMode = "quote_only" | "quote_with_artwork";

/**
 * Helper: Get stable key for line item (TEMP-FIRST for consistency across TEMP → PERMANENT transitions)
 */
function getStableLineItemKey(li: QuoteLineItemDraft): string {
    return li.tempId || li.id || "";
}

function getHydratedPriceOverride(item: any): any | null {
    return item?.priceOverride ?? item?.specsJson?.priceOverride ?? null;
}

function mapQuoteApiLineItemToDraft(item: any, idx: number): QuoteLineItemDraft {
    const parsedLinePrice = Number.parseFloat(item.linePrice);
    const linePrice = Number.isFinite(parsedLinePrice)
        ? parsedLinePrice
        : resolveLineItemDisplayPriceCents(item) / 100;
    const priceOverride = getHydratedPriceOverride(item);
    const baseOverrideCents = Number(priceOverride?.baseCalculatedTotalCents);
    const hasExplicitOverride = hasExplicitLineItemPriceOverride(item);
    return {
        id: item.id,
        parentLineItemId: item.parentLineItemId ?? null,
        plannedPrinter: item.plannedPrinter ?? null,
        lineItemRole: item.lineItemRole ?? "standalone",
        productId: item.productId,
        productName: item.productName,
        variantId: item.variantId,
        variantName: item.variantName,
        productType: item.productType || 'wide_roll',
        isTaxableSnapshot: (item as any).isTaxableSnapshot ?? (item as any).product?.isTaxable ?? true,
        status: (item as any).status || 'active',
        width: Number.parseFloat(item.width),
        height: Number.parseFloat(item.height),
        quantity: item.quantity,
        specsJson: item.specsJson || {},
        optionSelectionsJson: (item as any).optionSelectionsJson ?? null,
        pbv2TreeVersionId: (item as any).pbv2TreeVersionId ?? null,
        pbv2SnapshotJson: (item as any).pbv2SnapshotJson ?? null,
        pricedAt: (item as any).pricedAt ?? null,
        materialUsages: (item as any).materialUsages ?? [],
        selectedOptions: item.selectedOptions || [],
        linePrice,
        priceOverride: hasExplicitOverride ? priceOverride : null,
        overridePriceCents: hasExplicitOverride && Number.isFinite(Number(item.overridePriceCents))
            ? Math.round(Number(item.overridePriceCents))
            : null,
        overrideAt: item.overrideAt || null,
        overrideByUserId: item.overrideByUserId || null,
        overrideReason: item.overrideReason || null,
        // Preserve the backend base price when an override is active.
        priceOverridden: false,
        overriddenPrice: null,
        formulaLinePrice: Number.isFinite(baseOverrideCents)
            ? baseOverrideCents / 100
            : linePrice,
        priceBreakdown: item.priceBreakdown,
        displayOrder: item.displayOrder ?? idx,
        description: item.description ?? null,
        notes: (item.specsJson as any)?.notes || undefined,
        productOptions: (item as any).productOptions || (item as any).product?.optionsJson || [],
        requiresDesign: typeof item.requiresDesign === "boolean" ? item.requiresDesign : undefined,
        requiresPrepress: typeof item.requiresPrepress === "boolean" ? item.requiresPrepress : null,
        requiresProofApproval: typeof item.requiresProofApproval === "boolean" ? item.requiresProofApproval : null,
    };
}

function hasQuoteLineItemPricingPatch(updates: Partial<QuoteLineItemDraft>): boolean {
    return [
        "linePrice",
        "formulaLinePrice",
        "priceBreakdown",
        "pbv2SnapshotJson",
        "pricedAt",
        "materialUsages",
        "priceOverride",
        "overridePriceCents",
        "overrideAt",
        "overrideByUserId",
        "overrideReason",
    ].some((field) => Object.prototype.hasOwnProperty.call(updates, field));
}

/**
 * Main hook for Quote Editor state management and business logic.
 * Centralizes all data fetching, state, and handlers for the quote editor.
 */
export function useQuoteEditorState({ contactOnlyOrder = false }: { contactOnlyOrder?: boolean } = {}) {
    const { toast } = useToast();
    const { user } = useAuth();
    const params = useParams<QuoteEditorRouteParams>();
    const navigate = useNavigate();
    const location = useLocation();
    const queryClientInstance = useQueryClient();
    const { preferences: orgPreferences } = useOrgPreferences();

    // ============================================================================
    // ROUTE PARAMS & FLAGS
    // ============================================================================

    // Accept either /quotes/:id or /quotes/:quoteId
    const routeQuoteId = params.quoteId ?? params.id ?? null;

    // Are we on the "new quote" route?
    const isNewQuoteRoute = location.pathname === ROUTES.quotes.new;

    // Track imperatively created quotes (e.g., via ensureQuoteId during artwork upload)
    // This ensures the editor adopts the quote even before route navigation completes.
    const [imperativeQuoteId, setImperativeQuoteId] = useState<string | null>(null);
    
    // Clear imperative quoteId when route changes to an actual quote (navigation completed)
    useEffect(() => {
        if (!isNewQuoteRoute && routeQuoteId) {
            setImperativeQuoteId(null);
        }
    }, [isNewQuoteRoute, routeQuoteId]);
    
    // Canonical quoteId: prefer imperatively created > route param > null
    const quoteId: string | null = imperativeQuoteId ?? (isNewQuoteRoute ? null : routeQuoteId);
    const isNewQuote = !quoteId;

    const isInternalUser = user && ['admin', 'owner', 'manager', 'employee'].includes(user.role || '');

    // ============================================================================
    // CUSTOMER STATE
    // ============================================================================

    const [selectedCustomerId, setSelectedCustomerId] = useState<string | null>(null);
    const [selectedContactId, setSelectedContactId] = useState<string | null>(null);
    const [selectedContact, setSelectedContact] = useState<ContactPickerContact | null>(null);
    const [selectedCustomer, setSelectedCustomer] = useState<CustomerWithContacts | undefined>(undefined);

    // ============================================================================
    // QUOTE META (label / due date / discount)
    // ============================================================================

    const [jobLabel, setJobLabel] = useState<string>("");
    // Store as ISO date string (YYYY-MM-DD) for simple input compatibility.
    const [requestedDueDate, setRequestedDueDate] = useState<string>("");
    const [deadlineJson, setDeadlineJson] = useState<OrderDeadlineState | null>(null);
    const [orderPoNumber, setOrderPoNumber] = useState<string>("");
    const [orderPromisedDate, setOrderPromisedDate] = useState<string>("");
    const [orderPriority, setOrderPriority] = useState<string>("normal");
    const [orderInternalNotes, setOrderInternalNotes] = useState<string>("");
    // Stored as absolute currency amount (not %).
    const [discountAmount, setDiscountAmount] = useState<number>(0);
    const [orderDiscountMode, setOrderDiscountMode] = useState<"amount" | "percent">("amount");
    const [orderDiscountPercent, setOrderDiscountPercent] = useState<number>(0);
    // Tags for quote/order (client-side only for now - backend doesn't support yet)
    const [tags, setTags] = useState<string[]>([]);
    // Quote-level tax override (overrides customer tax settings)
    const [quoteTaxExempt, setQuoteTaxExempt] = useState<boolean | null>(null);
    const [quoteTaxRateOverride, setQuoteTaxRateOverride] = useState<number | null>(null);
    const [visibleInCustomerPortal, setVisibleInCustomerPortalState] = useState<boolean>(false);
    const visibilityTouchedRef = useRef(false);
    const setVisibleInCustomerPortal = useCallback((next: boolean) => {
        visibilityTouchedRef.current = true;
        setVisibleInCustomerPortalState(next);
    }, []);

    // ============================================================================
    // FULFILLMENT STATE
    // ============================================================================

    const [deliveryMethod, setDeliveryMethod] = useState<'pickup' | 'ship' | 'deliver'>('pickup');
    const [shippingCents, setShippingCents] = useState<number | null>(null);
    const [useCustomerAddress, setUseCustomerAddress] = useState(false);
    const [shippingAddress, setShippingAddress] = useState<Address>({
        street1: '',
        street2: '',
        city: '',
        state: '',
        postalCode: '',
        country: 'USA'
    });
    const [quoteNotes, setQuoteNotes] = useState('');
    const [customerNotes, setCustomerNotes] = useState('');

    // ============================================================================
    // PRODUCT SEARCH STATE
    // ============================================================================

    const [productSearchOpen, setProductSearchOpen] = useState(false);
    const [productSearchQuery, setProductSearchQuery] = useState("");

    // ============================================================================
    // LINE ITEMS STATE
    // ============================================================================

    const [lineItems, setLineItems] = useState<QuoteLineItemDraft[]>([]);
    const [draftLineItemId, setDraftLineItemId] = useState<string | null>(null);
    const [isCreatingDraft, setIsCreatingDraft] = useState(false);
    const lineCreateIntents = useRef(new LineCreateIntentStore());
    const lineCreateGuard = useRef(new LineCreateSubmitGuard());
    const requestLineCreate = async (slot: string, url: string, payload: unknown, retainResult = false) => {
        const reconcileEdits = retainResult && !lineCreateIntents.current.payloadMatches(`${url}:${slot}`, payload);
        const result = await lineCreateIntents.current.run(`${url}:${slot}`, payload, async (frozen, key) => {
            const response = await apiRequest("POST", url, frozen, { headers: { "Idempotency-Key": key } });
            const created = await response.json();
            if (!(created?.data?.id ?? created?.id)) throw new Error("Server did not confirm the added item. Retry to reconcile the same request.");
            return created;
        }, retainResult);
        if (reconcileEdits) {
            const createdId = result?.data?.id ?? result?.id;
            if (!createdId) throw new Error("Server did not confirm a line item identity");
            const { displayOrder: _createOrder, ...currentEdits } = payload as Record<string, unknown>;
            await apiRequest("PATCH", `${url}/${createdId}`, currentEdits);
        }
        return new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json" } });
    };

    const [isDuplicatingQuote, setIsDuplicatingQuote] = useState(false);

    // Snapshot of last-saved state to support full discard.
    const [savedBaselineVersion, setSavedBaselineVersion] = useState(0);
    const savedSnapshotRef = useRef<{
        selectedCustomerId: string | null;
        selectedContactId: string | null;
        selectedCustomer: CustomerWithContacts | undefined;
        deliveryMethod: 'pickup' | 'ship' | 'deliver';
        shippingCents: number | null;
        useCustomerAddress: boolean;
        shippingAddress: Address;
        quoteNotes: string;
        customerNotes: string;
        jobLabel: string;
        requestedDueDate: string;
        deadlineJson?: OrderDeadlineState | null;
        orderPoNumber: string;
        orderPromisedDate: string;
        orderPriority: string;
        orderInternalNotes: string;
        discountAmount: number;
        tags: string[];
        quoteTaxExempt: boolean | null;
        quoteTaxRateOverride: number | null;
        visibleInCustomerPortal: boolean;
        lineItems: QuoteLineItemDraft[];
    } | null>(null);
    // A new editor also needs a baseline before its first server save. This is
    // the existing dirty/discard snapshot, not another draft or persistence path.
    if (isNewQuote && !savedSnapshotRef.current) {
        savedSnapshotRef.current = {
            selectedCustomerId, selectedContactId, selectedCustomer, deliveryMethod,
            shippingCents, useCustomerAddress, shippingAddress, quoteNotes, customerNotes,
            jobLabel, requestedDueDate, deadlineJson, orderPoNumber, orderPromisedDate,
            orderPriority, orderInternalNotes, discountAmount, tags, quoteTaxExempt,
            quoteTaxRateOverride, visibleInCustomerPortal, lineItems,
        };
    }
    // Tracks this editor's last confirmed server revision. A line-item save advances
    // the Quote revision even when the header query has not refetched yet.
    const confirmedQuoteRevisionRef = useRef<number | null>(null);
    // Lines persisted by this editor after its initial snapshot still belong to
    // the next full save's deletion set (including explicit upload persistence).
    const ownCreatedQuoteLinesRef = useRef(new Map<string, Set<string>>());
    const lineSaveInFlightRef = useRef<Promise<boolean> | null>(null);
    const normalSaveInFlightRef = useRef(false);

    const readCurrentQuote = async (id: string): Promise<QuoteWithRelations> => {
        const response = await apiRequest("GET", `/api/quotes/${id}`);
        return response.json() as Promise<QuoteWithRelations>;
    };

    const assertCurrentQuoteRevision = async (id: string): Promise<QuoteWithRelations> => {
        const current = await readCurrentQuote(id);
        if (confirmedQuoteRevisionRef.current !== current.revision) {
            throw new Error("This Quote changed in another session. Reload before saving your changes.");
        }
        return current;
    };

    const confirmOwnLineWrite = async (id: string, before: QuoteWithRelations, ownLineId: string | null) => {
        const current = await readCurrentQuote(id);
        if (ownLineId && !current.lineItems?.some((line) => line.id === ownLineId)) {
            throw new Error("The saved line could not be confirmed. Your draft is retained; retry before continuing.");
        }
        // An independent header or another line edit must not be accepted as our
        // own revision advance. Keep the old token so the next header save fails stale.
        const headerFields = ["customerId", "contactId", "label", "requestedDueDate", "deadlineJson", "shippingMethod", "shippingCents", "shippingInstructions", "customerNotes", "visibleInCustomerPortal", "shipToCompany", "shipToName", "shipToEmail", "shipToPhone", "shipToAddress1", "shipToAddress2", "shipToCity", "shipToState", "shipToPostalCode", "shipToCountry"] as const;
        const headerChanged = headerFields.some((field) => JSON.stringify(before[field]) !== JSON.stringify(current[field]));
        const otherLines = (value: QuoteWithRelations) => (value.lineItems ?? [])
            .filter((line) => line.id !== ownLineId)
            .map((line) => ({ id: line.id, updatedAt: (line as { updatedAt?: Date | string | null }).updatedAt ?? null }));
        if (headerChanged || JSON.stringify(otherLines(before)) !== JSON.stringify(otherLines(current))) {
            throw new Error("This Quote also changed in another session. Reload before saving the remaining changes.");
        }
        confirmedQuoteRevisionRef.current = current.revision;
        if (ownLineId && !before.lineItems?.some((line) => line.id === ownLineId)) {
            const ids = ownCreatedQuoteLinesRef.current.get(id) ?? new Set<string>();
            ids.add(ownLineId);
            ownCreatedQuoteLinesRef.current.set(id, ids);
        }
        queryClientInstance.setQueryData(["/api/quotes", id], current);
        return current;
    };

    // Track which quote we've hydrated tags from (prevent stomping on edits)
    const hydratedTagsForQuoteIdRef = useRef<string | null>(null);

    // Track which quote we've fully hydrated (prevent re-hydration on refetch)
    const hydratedQuoteIdRef = useRef<string | null>(null);

    // Track if there are unsaved changes
    const hasUnsavedChanges = useMemo(() => {
        const snap = savedSnapshotRef.current;
        if (!snap) return false; // Existing quote has not loaded yet
        if (quoteId && [...(ownCreatedQuoteLinesRef.current.get(quoteId) ?? [])].some(id => !lineItems.some(line => line.id === id))) return true;
        
        // Compare current state with saved snapshot
        if (selectedCustomerId !== snap.selectedCustomerId) return true;
        if (selectedContactId !== snap.selectedContactId) return true;
        if (jobLabel !== snap.jobLabel) return true;
        if (requestedDueDate !== snap.requestedDueDate) return true;
        if (!deadlineIntentEqual(deadlineJson,snap.deadlineJson)) return true;
        if (orderPoNumber !== snap.orderPoNumber) return true;
        if (orderPromisedDate !== snap.orderPromisedDate) return true;
        if (orderPriority !== snap.orderPriority) return true;
        if (orderInternalNotes !== snap.orderInternalNotes) return true;
        if (Math.abs(discountAmount - snap.discountAmount) > 0.01) return true;
        if (deliveryMethod !== snap.deliveryMethod) return true;
        if (useCustomerAddress !== snap.useCustomerAddress) return true;
        if (!editorSemanticEqual(shippingAddress, snap.shippingAddress)) return true;
        if ((shippingCents ?? null) !== snap.shippingCents) return true;
        if (quoteNotes !== snap.quoteNotes) return true;
        if (customerNotes !== snap.customerNotes) return true;
        if (!editorSemanticEqual(tags, snap.tags)) return true;
        if (quoteTaxExempt !== snap.quoteTaxExempt) return true;
        if (quoteTaxRateOverride !== snap.quoteTaxRateOverride) return true;
        if (visibleInCustomerPortal !== snap.visibleInCustomerPortal) return true;
        
        // Compare line items (using stable TEMP-FIRST keys)
        const currentIds = new Set(lineItems.map(li => getStableLineItemKey(li)).filter((id): id is string => !!id));
        const savedIds = new Set(snap.lineItems.map(li => getStableLineItemKey(li)).filter((id): id is string => !!id));
        if (currentIds.size !== savedIds.size) return true;
        const currentIdsArray = Array.from(currentIds);
        for (const id of currentIdsArray) {
            if (!savedIds.has(id)) return true;
            const current = lineItems.find(li => getStableLineItemKey(li) === id);
            const saved = snap.lineItems.find(li => getStableLineItemKey(li) === id);
            if (!current || !saved) return true;
            if (customLineTitle(current.specsJson) !== customLineTitle(saved.specsJson)) return true;
            if (!editorNumberEqual(current.linePrice, saved.linePrice)) return true;
            if (!editorNumberEqual(current.width, saved.width)) return true;
            if (!editorNumberEqual(current.height, saved.height)) return true;
            if (!editorNumberEqual(current.quantity, saved.quantity)) return true;
            if (!editorSemanticEqual(current.selectedOptions, saved.selectedOptions) || !editorSemanticEqual(current.optionSelectionsJson, saved.optionSelectionsJson)) return true;
            if (current.productId !== saved.productId || !editorSemanticEqual(current.description,saved.description) || !editorSemanticEqual(current.notes,saved.notes)) return true;
        }
        
        return false;
    }, [
        savedBaselineVersion,
        quoteId,
        selectedCustomerId,
        selectedContactId,
        jobLabel,
        requestedDueDate,
        deadlineJson,
        orderPoNumber,
        orderPromisedDate,
        orderPriority,
        orderInternalNotes,
        discountAmount,
        deliveryMethod,
        useCustomerAddress,
        shippingAddress,
        shippingCents,
        quoteNotes,
        customerNotes,
        tags,
        quoteTaxExempt,
        quoteTaxRateOverride,
        visibleInCustomerPortal,
        lineItems,
    ]);

    // ============================================================================
    // PRODUCT BUILDER STATE
    // ============================================================================

    const [selectedProductId, setSelectedProductId] = useState("");
    const [selectedVariantId, setSelectedVariantId] = useState<string | null>(null);
    const [width, setWidth] = useState("");
    const [height, setHeight] = useState("");
    const [quantity, setQuantity] = useState("1");
    const [calculatedPrice, setCalculatedPrice] = useState<number | null>(null);
    // PBV2 snapshot state (from /api/quotes/calculate response)
    const [pbv2TreeVersionId, setPbv2TreeVersionId] = useState<string | null>(null);
    const [pbv2SnapshotJson, setPbv2SnapshotJson] = useState<any>(null);
    const [isCalculating, setIsCalculating] = useState(false);
    const [calcError, setCalcError] = useState<string | null>(null);
    const [pricingStale, setPricingStale] = useState(false);
    const [isRepricingLineItems, setIsRepricingLineItems] = useState(false);
    const debounceTimerRef = useRef<NodeJS.Timeout | null>(null);
    const abortControllerRef = useRef<AbortController | null>(null);
    const calcRequestIdRef = useRef(0);
    const lastCalcInputsHashRef = useRef<string | null>(null);
    const repricingRequestIdRef = useRef(0);

    // ============================================================================
    // OPTION SELECTION STATE
    // ============================================================================

    const [optionSelections, setOptionSelections] = useState<Record<string, OptionSelection>>({});
    const [optionSelectionsJson, setOptionSelectionsJson] = useState<LineItemOptionSelectionsV2>({ schemaVersion: 2, selected: {} });
    const [lineItemNotes, setLineItemNotes] = useState<string>("");

    // ============================================================================
    // DATA FETCHING: Products
    // ============================================================================

    const { data: products } = useQuery<Product[]>({
        queryKey: ["/api/products"],
    });

    // ============================================================================
    // DATA FETCHING: Organization
    // ============================================================================

    const { data: organization } = useQuery<Organization>({
        queryKey: ["/api/organization/current"],
        queryFn: async () => {
            const response = await fetch("/api/organization/current", { credentials: "include" });
            if (!response.ok) throw new Error("Failed to fetch organization");
            return response.json();
        },
    });
    const savedQuotesVisibleByDefault =
        orgPreferences?.quotes?.savedQuotesVisibleInPortalByDefault ??
        ((organization as any)?.id === "org_titan_001");

    useEffect(() => {
        if (!isNewQuote) return;
        if (visibilityTouchedRef.current) return;
        if (savedSnapshotRef.current) savedSnapshotRef.current.visibleInCustomerPortal = savedQuotesVisibleByDefault === true;
        setVisibleInCustomerPortalState(savedQuotesVisibleByDefault === true);
    }, [isNewQuote, savedQuotesVisibleByDefault]);

    // ============================================================================
    // DATA FETCHING: Quote (existing quote only)
    // ============================================================================

    const {
        data: quote,
        isLoading: quoteLoading,
        isFetching: quoteFetching,
        error: quoteError,
    } = useQuery<QuoteWithRelations, Error>({
        queryKey: ["/api/quotes", quoteId],
        queryFn: async ({ signal }) => {
            if (!quoteId) throw new Error("Quote ID is required");
            const response = await fetch(`/api/quotes/${quoteId}`, { credentials: "include", signal });
            if (!response.ok) throw new Error("Failed to load quote");
            return response.json();
        },
        enabled: !!quoteId,
        staleTime: 60_000,
        placeholderData: (prev: any) => prev,
        retry: false,
        // @ts-expect-error onError is supported at runtime but not in this type version
        onError: (err: Error) => {
            console.error("[QuoteEditor] failed to load quote", { quoteId, err });
        },
    });

    const hasQuote = !!quote;
    const isInitialQuoteLoading = !!quoteId && quoteLoading && !hasQuote;
    const isQuoteRefreshing = !!quoteId && quoteFetching && hasQuote;

    console.log("[useQuoteEditorState] state", {
        quoteId,
        quoteLoading,
        quoteFetching,
        hasQuote,
        isInitialQuoteLoading,
        isQuoteRefreshing,
        hasError: !!quoteError,
    });

    // ============================================================================
    // DATA FETCHING: Customer Details
    // ============================================================================

    const { data: customerData } = useQuery<CustomerWithContacts>({
        queryKey: ["/api/customers", selectedCustomerId],
        queryFn: async () => {
            if (!selectedCustomerId) throw new Error("No customer ID");
            const response = await fetch(`/api/customers/${selectedCustomerId}`, { credentials: "include" });
            if (!response.ok) throw new Error("Failed to fetch customer");
            return response.json();
        },
        enabled: !!selectedCustomerId && !selectedCustomer,
    });

    // ============================================================================
    // DATA FETCHING: Product Variants
    // ============================================================================

    const { data: productVariants } = useQuery<ProductVariant[]>({
        queryKey: ["/api/products", selectedProductId, "variants"],
        enabled: !!selectedProductId,
    });

    // ============================================================================
    // COMPUTED VALUES: Selected Product
    // ============================================================================

    const selectedProduct = useMemo(() =>
        products?.find((p) => p.id === selectedProductId) ?? null,
        [products, selectedProductId]
    );

    const requiresDimensions = useMemo(() => {
        if (!selectedProduct) return false;
        return productRequiresEnteredDimensions(selectedProduct);
    }, [selectedProduct]);

    const productOptions = useMemo(() => {
        const base = (selectedProduct?.optionsJson as ProductOptionItem[] | undefined) || [];
        return injectDerivedMaterialOptionIntoProductOptions(selectedProduct, base);
    }, [selectedProduct]);

    const hasAttachmentOption = useMemo(
        () => productOptions.some((opt) => (opt as any).type === "attachment"),
        [productOptions]
    );

    // ============================================================================
    // COMPUTED VALUES: Filtered Products
    // ============================================================================

    const filteredProducts = useMemo(() => {
        if (!products) return [];
        const activeProducts = products.filter(p => p.isActive);
        
        // Apply search filter if query exists
        let result = activeProducts;
        if (productSearchQuery.trim()) {
            const query = productSearchQuery.toLowerCase();
            result = activeProducts.filter(p =>
                p.name.toLowerCase().includes(query) ||
                ((p as any).sku && String((p as any).sku).toLowerCase().includes(query)) ||
                ((p as any).category && String((p as any).category).toLowerCase().includes(query))
            );
        }
        
        // Sort alphabetically by product name (case-insensitive, stable sort)
        return [...result].sort((a, b) => {
            const nameA = (a.name || "").trim().toLowerCase();
            const nameB = (b.name || "").trim().toLowerCase();
            return nameA.localeCompare(nameB, undefined, { sensitivity: 'base' });
        });
    }, [products, productSearchQuery]);

    // ============================================================================
    // COMPUTED VALUES: Contacts
    // ============================================================================

    const contacts = selectedCustomer?.contacts || [];

    // ============================================================================
    // COMPUTED VALUES: Pricing (reactive - updates when lineItems change)
    // ============================================================================

    // activeLineItems for order/quote DISPLAY includes items being edited (including draft)
    // Excludes only explicitly canceled/deleted items
    const activeLineItems = useMemo(
        () => lineItems.filter((li) => li.status !== "canceled"),
        [lineItems]
    );

    const productTaxabilityById = useMemo(
        () => new Map((products ?? []).map((product) => [product.id, product.isTaxable !== false])),
        [products]
    );

    const effectiveTaxRate = useMemo(() => {
        // Organization-level disablement always wins. Document overrides then
        // take precedence over customer settings, followed by the org default.
        if (organization?.taxEnabled === false) {
            return 0;
        }
        if (quoteTaxExempt === true) {
            return 0;
        }
        if (quoteTaxRateOverride != null) {
            return Number(quoteTaxRateOverride);
        }
        // Fall back to customer settings
        return selectedCustomer?.isTaxExempt
            ? 0
            : selectedCustomer?.taxRateOverride != null
                ? Number(selectedCustomer.taxRateOverride)
                : Number(organization?.defaultTaxRate || 0);
    }, [quoteTaxExempt, quoteTaxRateOverride, selectedCustomer, organization]);

    const commercialLines = useMemo(() => (contactOnlyOrder
        ? activeLineItems.filter((item) => !!item.productId)
        : getBillableBundleRoots(activeLineItems)).map((item) => {
            // Explicit unit/total overrides win over the calculated base.
            const itemCents = hydrateLineItemEditPricingState(item).effectiveTotalCents;
            if (!Number.isFinite(itemCents)) {
                console.warn("[QuoteEditor] Invalid price for item:", item.id, item);
                return { totalCents: 0, isTaxable: false };
            }
            const isTaxable = contactOnlyOrder
                ? productTaxabilityById.get(item.productId) ?? true
                : item.isTaxableSnapshot ?? productTaxabilityById.get(item.productId) ?? true;
            return { totalCents: itemCents, isTaxable };
        }), [activeLineItems, productTaxabilityById, contactOnlyOrder]);

    // Single preview calculation; the server still recalculates saved Orders.
    const computedTotals = useMemo(() => calculateEditorCommercialTotals({
        lines: commercialLines,
        discountAmount,
        discountPercent: contactOnlyOrder && orderDiscountMode === "percent" ? orderDiscountPercent : null,
        taxRate: effectiveTaxRate,
        shippingCents,
        directOrder: contactOnlyOrder,
    }), [commercialLines, discountAmount, orderDiscountMode, orderDiscountPercent, effectiveTaxRate, shippingCents, contactOnlyOrder]);
    const effectiveDiscount = computedTotals.discount;

    const changeOrderDiscountMode = (next: "amount" | "percent") => {
        if (!contactOnlyOrder || next === orderDiscountMode) return;
        if (next === "percent") {
            setOrderDiscountPercent(percentForMonetaryDiscount(effectiveDiscount, computedTotals.subtotal));
        } else {
            setDiscountAmount(effectiveDiscount);
        }
        setOrderDiscountMode(next);
    };

    // Extract individual values for backward compatibility
    const subtotal = computedTotals.subtotal;
    const taxAmount = computedTotals.tax;
    const grandTotal = computedTotals.grandTotal;

    // Dev-only sanity check: log totals changes (guarded for production builds)
    useEffect(() => {
        if (process.env.NODE_ENV === "development") {
            console.debug("[QuoteEditor] Totals updated", {
                activeLineItemsCount: activeLineItems.length,
                lineItemPrices: activeLineItems.map(li => ({ id: li.id, linePrice: li.linePrice, status: li.status })),
                subtotal: computedTotals.subtotal,
                discount: computedTotals.discount,
                tax: computedTotals.tax,
                total: computedTotals.grandTotal,
            });
        }
    }, [computedTotals, activeLineItems]);

    // ============================================================================
    // COMPUTED VALUES: Save/Convert Flags
    // ============================================================================

    const hasCustomer = !!(selectedCustomer?.id ?? selectedCustomerId);
    const hasBuyerIdentity = hasCustomer || !!selectedContactId;
    const hasLineItems = lineItems.length > 0;
    const isExistingQuote = !!quoteId;
    const contactCustomerConflict = getContactCustomerConflict(
        selectedContact,
        selectedCustomer?.id ?? selectedCustomerId,
    );

    const saveQuoteMutation = useMutation({
        mutationFn: async (payload: any) => {
            if (!quoteId) {
                throw new Error("Missing quote id");
            }

            const response = await apiRequest("PATCH", `/api/quotes/${quoteId}/editor-save`, payload);
            return await response.json();
        },
    });

    const isSaving = saveQuoteMutation.isPending;
    const canSaveNewQuote = isNewQuote && hasBuyerIdentity && hasLineItems && !contactCustomerConflict;
    const canSaveExistingQuote = isExistingQuote && hasBuyerIdentity && hasLineItems && !contactCustomerConflict;
    const canSaveQuote = (canSaveNewQuote || canSaveExistingQuote) && !isSaving;
    const canConvertToOrder = isExistingQuote && hasBuyerIdentity && hasLineItems && !contactCustomerConflict;
    const canDuplicateQuote = isExistingQuote && hasLineItems;

    // ============================================================================
    // COMPUTED VALUES: Customer Info
    // ============================================================================

    const pricingTier = selectedCustomer?.pricingTier || 'default';
    const discountPercent = selectedCustomer?.defaultDiscountPercent ? Number(selectedCustomer.defaultDiscountPercent) : null;
    const markupPercent = selectedCustomer?.defaultMarkupPercent ? Number(selectedCustomer.defaultMarkupPercent) : null;
    const marginPercent = selectedCustomer?.defaultMarginPercent ? Number(selectedCustomer.defaultMarginPercent) : null;

    const customerHasAddress = selectedCustomer && (
        selectedCustomer.shippingStreet1 || selectedCustomer.billingStreet1 ||
        selectedCustomer.shippingCity || selectedCustomer.billingCity
    );

    // ============================================================================
    // EFFECT: Defensive redirect on quote load failure
    // ============================================================================

    // Unavailable records remain closable in their own workspace.

    // ============================================================================
    // EFFECT: Load existing quote data
    // ============================================================================

    useEffect(() => {
        // CRITICAL FIX: Only hydrate when quoteId changes, NOT on every refetch.
        // This prevents attachment upload (which refetches quote) from clobbering unsaved fields.
        if (!quote) return;
        if (!quoteId) return;
        if (hydratedQuoteIdRef.current === quoteId) return; // Already hydrated this quote

        // Mark as hydrated FIRST to prevent re-entrancy
        hydratedQuoteIdRef.current = quoteId;
        confirmedQuoteRevisionRef.current = (quote as unknown as { revision: number }).revision;

        // Sync customer ID and contact ID
        if ((quote as any).customerId && !selectedCustomerId) {
            setSelectedCustomerId((quote as any).customerId);
        }
        if ((quote as any).contactId && !selectedContactId) {
            setSelectedContactId((quote as any).contactId);
        }
        if ((quote as any).contact) {
            setSelectedContact((quote as any).contact as ContactPickerContact);
        }

        // If quote includes customer data, populate selectedCustomer
        if ((quote as any).customer && !selectedCustomer) {
            setSelectedCustomer((quote as any).customer as CustomerWithContacts);
        }

        // Quote meta (label / due date / discount / fulfillment)
        const q: any = quote as any;
        const hydratedTags: string[] = [...new Map(String(q.listLabel ?? "").split(/[,\n]/).map(tag=>tag.trim()).filter(Boolean).map(tag=>[tag.toLowerCase(),tag])).values()];
        const hydratedShippingAddress = {street1:q.shipToAddress1 || "",street2:q.shipToAddress2 || "",city:q.shipToCity || "",state:q.shipToState || "",postalCode:q.shipToPostalCode || "",country:q.shipToCountry || "USA"};
        setUseCustomerAddress(false);
        setShippingAddress(hydratedShippingAddress);
        setDeadlineJson(q.deadlineJson ?? null);
        setJobLabel(q.label || "");
        // Convert timestamp-ish value to YYYY-MM-DD if present
        if (q.requestedDueDate) {
            try {
                const d = new Date(q.requestedDueDate);
                if (!Number.isNaN(d.getTime())) {
                    const yyyy = d.getFullYear();
                    const mm = String(d.getMonth() + 1).padStart(2, "0");
                    const dd = String(d.getDate()).padStart(2, "0");
                    setRequestedDueDate(`${yyyy}-${mm}-${dd}`);
                }
            } catch {
                // ignore parse failures
            }
        } else {
            setRequestedDueDate("");
        }
        setDiscountAmount(Number.parseFloat(q.discountAmount || "0") || 0);
        
        // Hydrate fulfillment method from persisted shippingMethod
        const persistedShippingMethod = q.shippingMethod as string | null | undefined;
        if (persistedShippingMethod === "ship") {
            setDeliveryMethod("ship");
        } else if (persistedShippingMethod === "deliver") {
            setDeliveryMethod("deliver");
        } else {
            setDeliveryMethod("pickup");
        }
        
        // Hydrate shipping cost from persisted shippingCents
        setShippingCents(q.shippingCents ?? null);
        setQuoteNotes(q.shippingInstructions ?? "");
        setCustomerNotes(q.customerNotes ?? "");
        
        if (quoteId !== hydratedTagsForQuoteIdRef.current) {
            setTags(hydratedTags);
            hydratedTagsForQuoteIdRef.current = quoteId;
        }
        
        // Load quote-level tax overrides if present
        setQuoteTaxExempt((q as any).quoteTaxExempt ?? null);
        const savedTaxRateOverride = q.quoteTaxRateOverride ?? (q.sourceOrderId ? q.taxRate : null);
        setQuoteTaxRateOverride(savedTaxRateOverride == null ? null : Number(savedTaxRateOverride));
        visibilityTouchedRef.current = false;
        setVisibleInCustomerPortalState((q as any).visibleInCustomerPortal === true);

        const hydratedLineItems = ((quote as any).lineItems || []).map(mapQuoteApiLineItemToDraft);
        setLineItems((prev) =>
            reconcileLineItemListSafely(prev, hydratedLineItems, {
                patchKind: "hydration",
                preserveLocalDrafts: true,
            }) as QuoteLineItemDraft[]
        );

        // Update discard snapshot when we load a quote (and only once per loaded quote data).
        savedSnapshotRef.current = {
            selectedCustomerId: (quote as any).customerId ?? null,
            selectedContactId: (quote as any).contactId ?? null,
            selectedCustomer: (quote as any).customer as CustomerWithContacts | undefined,
            deliveryMethod: (quote as any).shippingMethod === "ship" ? "ship" : (quote as any).shippingMethod === "deliver" ? "deliver" : "pickup",
            shippingCents: (quote as any).shippingCents ?? null,
            useCustomerAddress: false,
            shippingAddress: {
                street1: (quote as any).shipToAddress1 || "",
                street2: (quote as any).shipToAddress2 || "",
                city: (quote as any).shipToCity || "",
                state: (quote as any).shipToState || "",
                postalCode: (quote as any).shipToPostalCode || "",
                country: (quote as any).shipToCountry || "USA",
            },
            quoteNotes: (quote as any).shippingInstructions || "",
            customerNotes: (quote as any).customerNotes || "",
            jobLabel: (quote as any).label || "",
            orderPoNumber: "",
            orderPromisedDate: "",
            orderPriority: "normal",
            orderInternalNotes: "",
            tags: hydratedTags,
            quoteTaxExempt: (quote as any).quoteTaxExempt ?? null,
            quoteTaxRateOverride: savedTaxRateOverride == null ? null : Number(savedTaxRateOverride),
            visibleInCustomerPortal: (quote as any).visibleInCustomerPortal === true,
            deadlineJson: (quote as any).deadlineJson ?? null,
            requestedDueDate: (() => {
                const raw = (quote as any).requestedDueDate;
                if (!raw) return "";
                try {
                    const d = new Date(raw);
                    if (Number.isNaN(d.getTime())) return "";
                    const yyyy = d.getFullYear();
                    const mm = String(d.getMonth() + 1).padStart(2, "0");
                    const dd = String(d.getDate()).padStart(2, "0");
                    return `${yyyy}-${mm}-${dd}`;
                } catch {
                    return "";
                }
            })(),
            discountAmount: Number.parseFloat((quote as any).discountAmount || "0") || 0,
            lineItems: hydratedLineItems.map((li: QuoteLineItemDraft) => ({ ...li })),
        };
        setSavedBaselineVersion(version=>version+1);
    }, [quote, quoteId]); // ONLY depend on quote and quoteId - removed individual field dependencies

    // ============================================================================
    // HANDLER: Inline price override (client-side only for now)
    // ============================================================================

    const setLineItemPriceOverride = useCallback((itemKey: string, nextPrice: number | null) => {
        if (!itemKey) return;

        setLineItems((prev) =>
            prev.map((item) => {
                const keyMatches = item.tempId === itemKey || item.id === itemKey;
                if (!keyMatches) return item;

                const formulaLinePrice = typeof item.formulaLinePrice === "number" ? item.formulaLinePrice : item.linePrice;

                if (nextPrice == null) {
                    // TODO: log price override to audit log
                    const restored = formulaLinePrice;
                    return {
                        ...item,
                        priceOverridden: false,
                        overriddenPrice: null,
                        priceOverride: null,
                        overridePriceCents: null,
                        overrideAt: null,
                        overrideByUserId: null,
                        linePrice: restored,
                        priceBreakdown: {
                            ...(item.priceBreakdown || {}),
                            basePrice: restored,
                            total: restored,
                        },
                    };
                }

                const sanitized = Number.isFinite(nextPrice) ? Math.max(0, nextPrice) : 0;
                const valueCents = Math.round(sanitized * 100);
                const baseCalculatedTotalCents = Math.round(formulaLinePrice * 100);
                const quantity = Number(item.quantity) > 0 ? Number(item.quantity) : 1;

                // TODO: log price override to audit log
                return {
                    ...item,
                    formulaLinePrice,
                    priceOverridden: true,
                    overriddenPrice: sanitized,
                    priceOverride: {
                        schemaVersion: 1,
                        mode: "override_total_after_margin",
                        valueCents,
                        valuePercent: null,
                        baseCalculatedUnitPriceCents: Math.round(baseCalculatedTotalCents / quantity),
                        baseCalculatedTotalCents,
                        effectiveUnitPriceCents: Math.round(valueCents / quantity),
                        effectiveTotalCents: valueCents,
                        appliedAt: new Date().toISOString(),
                    },
                    overridePriceCents: valueCents,
                    overrideAt: new Date().toISOString(),
                    overrideByUserId: null,
                    linePrice: sanitized,
                    priceBreakdown: {
                        ...(item.priceBreakdown || {}),
                        basePrice: formulaLinePrice,
                        total: sanitized,
                    },
                };
            })
        );
    }, []);

    // ============================================================================
    // EFFECT: Update selectedCustomer when customerData is fetched
    // ============================================================================

    useEffect(() => {
        if (customerData && !selectedCustomer) {
            setSelectedCustomer(customerData);
        }
    }, [customerData, selectedCustomer]);

    // ============================================================================
    // EFFECT: Populate form when editing a line item
    // ============================================================================

    useEffect(() => {
        if (draftLineItemId && lineItems.length > 0) {
            const itemToEdit = lineItems.find(item => item.id === draftLineItemId);
            if (itemToEdit) {
                setSelectedProductId(itemToEdit.productId);
                setSelectedVariantId(itemToEdit.variantId);
                setWidth(String(itemToEdit.width));
                setHeight(String(itemToEdit.height));
                setQuantity(String(itemToEdit.quantity));
                setLineItemNotes(itemToEdit.notes || '');

                // Populate option selections if available
                if (itemToEdit.selectedOptions && Array.isArray(itemToEdit.selectedOptions)) {
                    const selections: Record<string, any> = {};
                    itemToEdit.selectedOptions.forEach((opt: any) => {
                        selections[opt.optionId] = {
                            value: opt.value,
                            grommetsLocation: opt.grommetsLocation,
                            grommetsSpacingCount: opt.grommetsSpacingCount,
                            grommetsPerSign: opt.grommetsPerSign,
                            grommetsSpacingInches: opt.grommetsSpacingInches,
                            customPlacementNote: opt.customPlacementNote,
                            hemsType: opt.hemsType,
                            polePocket: opt.polePocket,
                        };
                    });
                    setOptionSelections(selections);
                }
            }
        }
    }, [draftLineItemId, lineItems]);

    // ============================================================================
    // EFFECT: Debug product options
    // ============================================================================

    useEffect(() => {
        if (selectedProduct) {
            console.log('[useQuoteEditorState] Selected product:', selectedProduct.name);
            console.log('[useQuoteEditorState] Product optionsJson:', selectedProduct.optionsJson);
            console.log('[useQuoteEditorState] Options length:', (selectedProduct.optionsJson as ProductOptionItem[])?.length || 0);
        }
    }, [selectedProduct]);

    // ============================================================================
    // HELPER: Upload attachment to line item
    // ============================================================================

    /**
     * Upload a single file attachment to a line item.
     * Reuses the same upload flow as LineItemAttachmentsPanel for consistency.
     */
    const uploadLineItemAttachment = useCallback(
        async (file: File, lineItemId: string, quoteId: string | null): Promise<void> => {
            // Step 1: Get signed upload URL from backend
            const urlResponse = await fetch("/api/objects/upload", {
                method: "POST",
                credentials: "include",
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({destination:quoteId?'quote':'draft-quote',parentId:quoteId??undefined,fileName:file.name,fileSizeBytes:file.size}),
            });

            if (!urlResponse.ok) {
                throw new Error("Failed to get upload URL");
            }

            const { url, method, path } = await urlResponse.json();

            // Step 2: Upload file to storage
            const uploadResponse = await fetch(url, {
                method: method || "PUT",
                body: file,
                headers: {
                    "Content-Type": file.type || "application/octet-stream",
                },
            });

            if (!uploadResponse.ok) {
                throw new Error(`Failed to upload ${file.name}`);
            }

            // Step 3: Extract the file URL (remove query params)
            const fileUrl = typeof path === "string" && path ? path : url.split("?")[0];

            // Step 4: Attach file to line item
            const filesApiPath = quoteId
                ? `/api/quotes/${quoteId}/line-items/${lineItemId}/files`
                : `/api/line-items/${lineItemId}/files`;

            const attachResponse = await fetch(filesApiPath, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                credentials: "include",
                body: JSON.stringify({
                    fileName: file.name,
                    fileUrl,
                    fileSize: file.size,
                    mimeType: file.type,
                }),
            });

            if (!attachResponse.ok) {
                throw new Error(`Failed to attach ${file.name}`);
            }
        },
        []
    );

    // ============================================================================
    // HELPER: Build selected options payload
    // ============================================================================

    const buildSelectedOptionsPayload = useCallback(() => {
        const payload: Record<string, any> = {};
        Object.entries(optionSelections).forEach(([optionId, selection]) => {
            payload[optionId] = {
                value: selection.value,
                grommetsLocation: selection.grommetsLocation,
                grommetsSpacingCount: selection.grommetsSpacingCount,
                grommetsPerSign: selection.grommetsPerSign,
                grommetsSpacingInches: selection.grommetsSpacingInches,
                customPlacementNote: selection.customPlacementNote,
                hemsType: selection.hemsType,
                polePocket: selection.polePocket,
            };
        });
        return payload;
    }, [optionSelections]);

    // ============================================================================
    // HELPER: Patch draft line item
    // ============================================================================

    const patchDraftLineItem = useCallback(
        async (updates: Record<string, any>) => {
            if (!quoteId || !draftLineItemId) return;
            try {
                await apiRequest("PATCH", `/api/quotes/${quoteId}/line-items/${draftLineItemId}`, updates);
            } catch (err) {
                console.error("Failed to patch draft line item", err);
            }
        },
        [quoteId, draftLineItemId]
    );

    // ============================================================================
    // EFFECT: Sync selected options to draft line item
    // ============================================================================

    useEffect(() => {
        if (!draftLineItemId || !quoteId || !selectedProduct) return;
        const productOptionsForSync = productOptions;
        const selectedOptionsArray: Array<{
            optionId: string;
            optionName: string;
            value: string | number | boolean;
            note?: string;
            setupCost: number;
            calculatedCost: number;
        }> = [];

        const widthVal = requiresDimensions ? parseFloat(width || "0") : 1;
        const heightVal = requiresDimensions ? parseFloat(height || "0") : 1;
        const quantityVal = parseInt(quantity || "1", 10) || 1;

        productOptionsForSync.forEach((option) => {
            const selection = optionSelections[option.id];
            if (!selection) return;

            const optionAmount = option.amount || 0;
            let setupCost = 0;
            let calculatedCost = 0;

            if (option.priceMode === "flat") {
                setupCost = optionAmount;
                calculatedCost = optionAmount;
            } else if (option.priceMode === "per_qty") {
                calculatedCost = optionAmount * quantityVal;
            } else if (option.priceMode === "per_sqft") {
                const sqft = widthVal * heightVal;
                calculatedCost = optionAmount * sqft * quantityVal;
            }

            if (option.config?.kind === "grommets" && selection.grommetsLocation) {
                if (
                    selection.grommetsLocation === "top_even" &&
                    selection.grommetsSpacingCount
                ) {
                    calculatedCost *= selection.grommetsSpacingCount;
                }
            }

            selectedOptionsArray.push({
                optionId: option.id,
                optionName: option.label,
                value: selection.value,
                note: typeof (selection as any).note === "string" ? (selection as any).note : undefined,
                setupCost,
                calculatedCost,
            });
        });

        patchDraftLineItem({ selectedOptions: selectedOptionsArray });
    }, [draftLineItemId, quoteId, optionSelections, selectedProduct, productOptions, requiresDimensions, width, height, quantity, patchDraftLineItem]);

    // ============================================================================
    // AUTO-CALCULATE PRICE
    // ============================================================================

    const triggerAutoCalculate = useCallback(async () => {
        // Check if all required fields are present and valid
        if (!selectedProductId || !quantity) {
            setCalculatedPrice(null);
            setPbv2TreeVersionId(null);
            setPbv2SnapshotJson(null);
            setCalcError(null);
            return;
        }

        // For dimension-requiring products, also need width/height
        if (requiresDimensions && (!width || !height)) {
            setCalculatedPrice(null);
            setPbv2TreeVersionId(null);
            setPbv2SnapshotJson(null);
            setCalcError(null);
            return;
        }

        const widthNum = requiresDimensions ? parseFloat(width) : 1;
        const heightNum = requiresDimensions ? parseFloat(height) : 1;
        const quantityNum = parseInt(quantity);

        if (requiresDimensions && (isNaN(widthNum) || widthNum <= 0 || isNaN(heightNum) || heightNum <= 0)) {
            setCalculatedPrice(null);
            setCalcError(null);
            return;
        }

        if (isNaN(quantityNum) || quantityNum <= 0) {
            setCalculatedPrice(null);
            setCalcError(null);
            return;
        }

        // Cancel previous request
        if (abortControllerRef.current) {
            abortControllerRef.current.abort();
            if (import.meta.env.DEV) {
                console.debug(`[CALC] Aborted previous request before starting #${calcRequestIdRef.current + 1}`);
            }
        }

        // Create new AbortController and increment request ID
        const controller = new AbortController();
        abortControllerRef.current = controller;
        calcRequestIdRef.current += 1;
        const requestId = calcRequestIdRef.current;

        // Build input hash for staleness detection
        const inputHash = JSON.stringify({
            productId: selectedProductId,
            variantId: selectedVariantId,
            width: widthNum,
            height: heightNum,
            quantity: quantityNum,
            options: buildSelectedOptionsPayload(),
            customerId: selectedCustomerId,
            quoteId,
        });

        setIsCalculating(true);
        // DO NOT clear calculatedPrice - keep last known price visible
        // DO NOT clear calcError here - will be cleared on success

        try {
            // Detect PBV2 product
            const selectedProduct = products?.find((p: any) => p.id === selectedProductId);
            const isPbv2 = isPbv2Product(selectedProduct);

            const payload: any = {
                productId: selectedProductId,
                variantId: selectedVariantId,
                width: widthNum,
                height: heightNum,
                quantity: quantityNum,
                customerId: selectedCustomerId,
                quoteId,
                debugSource: "useQuoteEditorState.calculate",
            };

            if (isPbv2) {
                // PBV2: send optionSelectionsJson (useQuoteEditorState doesn't support PBV2 options yet, send empty)
                payload.optionSelectionsJson = { schemaVersion: 2, selected: {} };
            } else {
                // Legacy: send selectedOptions
                payload.selectedOptions = buildSelectedOptionsPayload();
            }

            const response = await apiRequest(
                "POST",
                "/api/quotes/calculate",
                payload,
                { signal: controller.signal }
            );

            // Check if this response is stale
            if (requestId !== calcRequestIdRef.current) {
                if (import.meta.env.DEV) {
                    console.debug(`[CALC] Ignored stale response #${requestId}, latest is #${calcRequestIdRef.current}`);
                }
                return;
            }

            const data = await response.json();
            setCalculatedPrice(data.price || data.linePrice);
            // Capture PBV2 snapshot fields for persistence
            setPbv2TreeVersionId(data.pbv2TreeVersionId || null);
            setPbv2SnapshotJson(data.pbv2SnapshotJson || null);
            setCalcError(null);
            lastCalcInputsHashRef.current = inputHash;
        } catch (error) {
            // Ignore AbortError (expected when cancelling)
            if (error instanceof Error && error.name === "AbortError") {
                return;
            }

            // Only update error if this is still the latest request
            if (requestId === calcRequestIdRef.current) {
                let errorMsg = error instanceof Error ? error.message : "Calculation failed";
                try {
                    const jsonMatch = errorMsg.match(/\d+:\s*(\{[\s\S]*\})/);
                    if (jsonMatch) {
                        const parsed = JSON.parse(jsonMatch[1]);
                        if (parsed.code === "PBV2_PRICING_MATRIX_ERROR" && parsed.message) {
                            errorMsg = parsed.message;
                        } else if (parsed.code === "PBV2_E_SCHEMA_VERSION_MISMATCH") {
                            errorMsg = "PBV2_SCHEMA_MISMATCH";
                        } else if (parsed.message) {
                            errorMsg = parsed.message;
                        }
                    }
                } catch { /* keep original message */ }
                setCalcError(errorMsg);
                // Keep calculatedPrice as-is (preserve last known valid price)
            }
        } finally {
            // Only clear calculating flag if this is still the latest request
            if (requestId === calcRequestIdRef.current) {
                setIsCalculating(false);
            }
        }
    }, [selectedProductId, selectedVariantId, width, height, quantity, requiresDimensions, buildSelectedOptionsPayload, selectedCustomerId, quoteId]);

    const repriceExistingLineItemsForCustomer = useCallback(async (nextCustomerId: string | null) => {
        const itemsToReprice = lineItems.filter((li) => li.status !== "canceled" && !li.priceOverridden);
        if (!nextCustomerId || itemsToReprice.length === 0) {
            setPricingStale(false);
            return;
        }

        const requestId = (repricingRequestIdRef.current += 1);
        setPricingStale(true);
        setIsRepricingLineItems(true);

        try {
            const results = await Promise.all(
                itemsToReprice.map(async (li) => {
                    const key = getStableLineItemKey(li);
                    
                    // Detect PBV2 product
                    const product = products?.find((p: any) => p.id === li.productId);
                    const isPbv2 = product?.optionTreeJson && 
                        typeof product.optionTreeJson === 'object' && 
                        (product.optionTreeJson as any)?.schemaVersion === 2;

                    const payload: any = {
                        productId: li.productId,
                        variantId: li.variantId,
                        width: li.width,
                        height: li.height,
                        quantity: li.quantity,
                        customerId: nextCustomerId,
                        quoteId,
                        debugSource: "useQuoteEditorState.repricing",
                    };

                    if (isPbv2) {
                        // PBV2: send optionSelectionsJson from line item or empty
                        payload.optionSelectionsJson = (li as any).optionSelectionsJson ?? { schemaVersion: 2, selected: {} };
                    } else {
                        // Legacy: send selectedOptions
                        payload.selectedOptions = li.selectedOptions;
                    }

                    const response = await apiRequest("POST", "/api/quotes/calculate", payload);
                    const data = await response.json();
                    const price = Number(data?.price || data?.linePrice);
                    if (!Number.isFinite(price)) return { key, ok: false as const };
                    return { 
                        key, 
                        ok: true as const, 
                        price, 
                        priceBreakdown: data?.priceBreakdown || data?.breakdown,
                        pbv2TreeVersionId: data?.pbv2TreeVersionId,
                        pbv2SnapshotJson: data?.pbv2SnapshotJson,
                    };
                })
            );

            if (requestId !== repricingRequestIdRef.current) return;

            const byKey = new Map<string, { price: number; priceBreakdown: any; pbv2TreeVersionId?: string; pbv2SnapshotJson?: any }>();
            for (const r of results) {
                if (r.ok) byKey.set(r.key, { 
                    price: r.price, 
                    priceBreakdown: r.priceBreakdown,
                    pbv2TreeVersionId: r.pbv2TreeVersionId,
                    pbv2SnapshotJson: r.pbv2SnapshotJson,
                });
            }

            setLineItems((prev) =>
                prev.map((li) => {
                    if (li.status === "canceled" || li.priceOverridden) return li;
                    const key = getStableLineItemKey(li);
                    const hit = byKey.get(key);
                    if (!hit) return li;
                    return {
                        ...li,
                        linePrice: hit.price,
                        formulaLinePrice: hit.price,
                        priceBreakdown:
                            hit.priceBreakdown ||
                            ({
                                ...(li.priceBreakdown || {}),
                                basePrice: hit.price,
                                total: hit.price,
                            } as any),
                        // Store PBV2 snapshot fields for persistence
                        ...(hit.pbv2TreeVersionId && { pbv2TreeVersionId: hit.pbv2TreeVersionId }),
                        ...(hit.pbv2SnapshotJson && { pbv2SnapshotJson: hit.pbv2SnapshotJson }),
                    };
                })
            );

            setPricingStale(false);
        } catch {
            if (requestId !== repricingRequestIdRef.current) return;
            setPricingStale(true);
        } finally {
            if (requestId === repricingRequestIdRef.current) {
                setIsRepricingLineItems(false);
            }
        }
    }, [lineItems, quoteId]);

    // ============================================================================
    // EFFECT: Debounced auto-calculation
    // ============================================================================

    useEffect(() => {
        // Clear existing timer
        if (debounceTimerRef.current) {
            clearTimeout(debounceTimerRef.current);
        }

        // Set new timer for 200ms debounce (faster response)
        debounceTimerRef.current = setTimeout(() => {
            triggerAutoCalculate();
        }, 200);

        // Cleanup: clear timer and abort any in-flight request
        return () => {
            if (debounceTimerRef.current) {
                clearTimeout(debounceTimerRef.current);
            }
            if (abortControllerRef.current) {
                abortControllerRef.current.abort();
            }
        };
    }, [triggerAutoCalculate]);

    // ============================================================================
    // HANDLER: Add Line Item
    // ============================================================================

    const handleAddLineItem = async (pendingAttachments?: File[]) => lineCreateGuard.current.run(async () => {
        if (!selectedProductId) return;
        if (quoteId && !draftLineItemId) {
            toast({ title: "Item not confirmed", description: "Select the product again to safely confirm the original add request.", variant: "destructive" });
            return;
        }

        const product = products?.find((p) => p.id === selectedProductId);
        const variant = productVariants?.find((v) => v.id === selectedVariantId);

        // Dimensions
        const widthVal = requiresDimensions ? parseFloat(width) : 1;
        const heightVal = requiresDimensions ? parseFloat(height) : 1;
        const quantityVal = parseInt(quantity || "1", 10);

        // Build selectedOptions array from optionSelections
        const selectedOptionsArray: Array<{
            optionId: string;
            optionName: string;
            value: string | number | boolean;
            note?: string;
            setupCost: number;
            calculatedCost: number;
        }> = [];

        const productOptions = (product?.optionsJson as ProductOptionItem[]) || [];

        productOptions.forEach((option) => {
            const selection = optionSelections[option.id];
            if (!selection) return;

            const optionAmount = option.amount || 0;
            let setupCost = 0;
            let calculatedCost = 0;

            if (option.priceMode === "flat") {
                setupCost = optionAmount;
                calculatedCost = optionAmount;
            } else if (option.priceMode === "per_qty") {
                calculatedCost = optionAmount * quantityVal;
            } else if (option.priceMode === "per_sqft") {
                const sqft = widthVal * heightVal;
                calculatedCost = optionAmount * sqft * quantityVal;
            }

            if (option.config?.kind === "grommets" && selection.grommetsLocation) {
                if (
                    selection.grommetsLocation === "top_even" &&
                    selection.grommetsSpacingCount
                ) {
                    calculatedCost *= selection.grommetsSpacingCount;
                }
            }

            selectedOptionsArray.push({
                optionId: option.id,
                optionName: option.label,
                value: selection.value,
                note: typeof (selection as any).note === "string" ? (selection as any).note : undefined,
                setupCost,
                calculatedCost,
            });
        });

        // CRITICAL TEMP → PERMANENT BOUNDARY: Do not allow persisting null/zero price
        if (calculatedPrice === null) {
            setCalcError("Price is not calculated yet. Fix inputs or wait for calculation.");
            toast({
                title: "Cannot add line item",
                description: "Price calculation is not complete. Please wait or fix validation errors.",
                variant: "destructive",
            });
            return;
        }

        const linePrice = calculatedPrice;

        // If we have a draft line item and a quoteId, promote it to active
        if (draftLineItemId && quoteId) {
            const payload = {
                productId: selectedProductId,
                productName: product?.name || "",
                variantId: selectedVariantId,
                variantName: variant?.name || null,
                productType: "wide_roll",
                width: widthVal,
                height: heightVal,
                quantity: quantityVal,
                specsJson: lineItemNotes ? { notes: lineItemNotes } : {},
                pbv2TreeVersionId,
                pbv2SnapshotJson: pbv2SnapshotJson ?? undefined,
                selectedOptions: selectedOptionsArray,
                linePrice,
                priceBreakdown: {
                    basePrice: linePrice,
                    optionsPrice: 0,
                    total: linePrice,
                    formula: "",
                },
                displayOrder: lineItems.length,
                status: "active" as const,
            };

            try {
                await apiRequest("PATCH", `/api/quotes/${quoteId}/line-items/${draftLineItemId}`, payload);

                // Upload pending attachments after line item is created
                if (pendingAttachments && pendingAttachments.length > 0) {
                    let successCount = 0;
                    let errorCount = 0;

                    for (const file of pendingAttachments) {
                        try {
                            await uploadLineItemAttachment(file, draftLineItemId, quoteId);
                            successCount++;
                        } catch (fileError: any) {
                            console.error(`Error uploading ${file.name}:`, fileError);
                            errorCount++;
                        }
                    }

                    // Refresh queries to show uploaded attachments
                    if (successCount > 0) {
                        queryClientInstance.invalidateQueries({
                            queryKey: [`/api/quotes/${quoteId}/line-items/${draftLineItemId}/files`]
                        });
                    }

                    // Show upload results
                    if (errorCount > 0) {
                        toast({
                            title: "Some Attachments Failed",
                            description: `${errorCount} file${errorCount !== 1 ? "s" : ""} failed to upload. You can re-add them via the paperclip icon.`,
                            variant: "destructive",
                        });
                    }
                }

                const newItem: QuoteLineItemDraft = {
                    id: draftLineItemId,
                    productId: payload.productId,
                    productName: payload.productName,
                    variantId: payload.variantId || null,
                    variantName: payload.variantName || null,
                    productType: payload.productType,
                    isTaxableSnapshot: product?.isTaxable ?? true,
                    width: payload.width,
                    height: payload.height,
                    quantity: payload.quantity,
                    specsJson: payload.specsJson,
                    selectedOptions: payload.selectedOptions,
                    linePrice: payload.linePrice,
                    priceOverridden: false,
                    overriddenPrice: null,
                    formulaLinePrice: payload.linePrice,
                    priceBreakdown: payload.priceBreakdown,
                    displayOrder: payload.displayOrder,
                    notes: lineItemNotes || undefined,
                    productOptions: product?.optionsJson as ProductOptionItem[] | undefined,
                    status: "active",
                };
                setLineItems((prev) => prev.some((line) => line.id === newItem.id) ? prev : [...prev, newItem]);
                setDraftLineItemId(null);
                setSelectedProductId("");
                setSelectedVariantId(null);
                setWidth("");
                setHeight("");
                setQuantity("1");
                setCalculatedPrice(null);
                setPbv2TreeVersionId(null);
                setPbv2SnapshotJson(null);
                setCalcError(null);
                setOptionSelections({});
                setOptionSelectionsJson({ schemaVersion: 2, selected: {} });
                setLineItemNotes("");
            } catch (error: any) {
                toast({
                    title: "Error",
                    description: error.message || "Failed to publish line item",
                    variant: "destructive",
                });
            }
            return;
        }

        // Fallback to old behavior (no draft present or no quoteId)
        try {
            const response = await requestLineCreate("builder-temp", "/api/line-items/temp", {
                productId: selectedProductId,
                productName: product?.name || "",
                variantId: selectedVariantId,
                variantName: variant?.name || null,
                productType: "wide_roll",
                isTaxableSnapshot: product?.isTaxable ?? true,
                width: widthVal,
                height: heightVal,
                quantity: quantityVal,
                specsJson: lineItemNotes ? { notes: lineItemNotes } : {},
                optionSelectionsJson: optionSelectionsJson,
                pbv2TreeVersionId,
                pbv2SnapshotJson: pbv2SnapshotJson ?? undefined,
                selectedOptions: selectedOptionsArray,
                linePrice,
                priceBreakdown: {
                    basePrice: linePrice,
                    optionsPrice: 0,
                    total: linePrice,
                    formula: "",
                },
                displayOrder: lineItems.length,
            });
            if (!response.ok) {
                throw new Error("Failed to create temporary line item");
            }

            const json = await response.json();
            const createdLineItem = json.data;

            if (!createdLineItem || !createdLineItem.id) {
                throw new Error("Server did not return a valid line item id");
            }

            // Upload pending attachments after line item is created
            if (pendingAttachments && pendingAttachments.length > 0) {
                let successCount = 0;
                let errorCount = 0;

                for (const file of pendingAttachments) {
                    try {
                        await uploadLineItemAttachment(file, createdLineItem.id, null);
                        successCount++;
                    } catch (fileError: any) {
                        console.error(`Error uploading ${file.name}:`, fileError);
                        errorCount++;
                    }
                }

                // Refresh queries to show uploaded attachments
                if (successCount > 0) {
                    queryClientInstance.invalidateQueries({
                        queryKey: [`/api/line-items/${createdLineItem.id}/files`]
                    });
                }

                // Show upload results
                if (errorCount > 0) {
                    toast({
                        title: "Some Attachments Failed",
                        description: `${errorCount} file${errorCount !== 1 ? "s" : ""} failed to upload. You can re-add them via the paperclip icon.`,
                        variant: "destructive",
                    });
                }
            }

            const newItem: QuoteLineItemDraft = {
                id: createdLineItem.id,
                productId: selectedProductId,
                productName: product?.name || "",
                variantId: selectedVariantId || null,
                variantName: variant?.name || null,
                productType: "wide_roll",
                isTaxableSnapshot: product?.isTaxable ?? true,
                width: widthVal,
                height: heightVal,
                quantity: quantityVal,
                specsJson: lineItemNotes ? { notes: lineItemNotes } : {},
                selectedOptions: selectedOptionsArray,
                linePrice,
                priceOverridden: false,
                overriddenPrice: null,
                formulaLinePrice: linePrice,
                priceBreakdown: {
                    basePrice: linePrice,
                    optionsPrice: 0,
                    total: linePrice,
                    formula: "",
                },
                displayOrder: lineItems.length,
                notes: lineItemNotes || undefined,
                productOptions: product?.optionsJson as ProductOptionItem[] | undefined,
                status: (createdLineItem as any).status || "active",
            };

            setLineItems((prev) => prev.some((line) => line.id === newItem.id) ? prev : [...prev, newItem]);

            setSelectedProductId("");
            setSelectedVariantId(null);
            setWidth("");
            setHeight("");
            setQuantity("1");
            setCalculatedPrice(null);
            setCalcError(null);
            setOptionSelections({});
            setOptionSelectionsJson({ schemaVersion: 2, selected: {} });
            setLineItemNotes("");
        } catch (error: any) {
            console.error("Error creating temporary line item:", error);
            toast({
                title: "Error",
                description: error.message || "Failed to add line item",
                variant: "destructive",
            });
        }
    });

    // ============================================================================
    // HANDLER: Duplicate Line Item
    // ============================================================================

    const handleDuplicateLineItem = (itemId: string) => {
        const sourceIndex = lineItems.findIndex(item => getStableLineItemKey(item) === itemId);
        const source = lineItems[sourceIndex];
        if (!source) return;
        const duplicate = cloneQuoteLineItemDraft(source, sourceIndex + 1);
        setLineItems((currentLineItems) => {
            const index = currentLineItems.findIndex(item => getStableLineItemKey(item) === itemId);
            if (index < 0) return currentLineItems;
            return [
                ...currentLineItems.slice(0, index + 1),
                duplicate,
                ...currentLineItems.slice(index + 1),
            ].map((lineItem, index) => ({ ...lineItem, displayOrder: index }));
        });
        toast({
            title: "Line Item Duplicated",
            description: "Item duplicated successfully. Artwork remains on the original line.",
        });
        return getStableLineItemKey(duplicate);
    };

    // ============================================================================
    // HANDLER: Remove Line Item
    // ============================================================================

    const handleRemoveLineItem = (tempId: string) => {
        setLineItems(lineItems.filter(item => item.tempId !== tempId && item.id !== tempId));
    };

    // ============================================================================
    // HANDLER: Copy customer address to shipping
    // ============================================================================

    const handleCopyCustomerAddress = (checked: boolean) => {
        setUseCustomerAddress(checked);
        if (checked && selectedCustomer) {
            setShippingAddress({
                street1: selectedCustomer.shippingStreet1 || selectedCustomer.billingStreet1 || '',
                street2: selectedCustomer.shippingStreet2 || selectedCustomer.billingStreet2 || '',
                city: selectedCustomer.shippingCity || selectedCustomer.billingCity || '',
                state: selectedCustomer.shippingState || selectedCustomer.billingState || '',
                postalCode: selectedCustomer.shippingPostalCode || selectedCustomer.billingPostalCode || '',
                country: selectedCustomer.shippingCountry || selectedCustomer.billingCountry || 'USA'
            });
        }
    };

    // ============================================================================
    // HANDLER: Build quote payload
    // ============================================================================

    const buildQuotePayload = () => {
        if (!quoteId) {
            throw new Error("Missing quote id");
        }

        const payloadCustomerId = selectedCustomerId ?? selectedCustomer?.id ?? null;
        const payloadHasCustomerId = !!payloadCustomerId;
        const payloadHasLineItems = lineItems.length > 0;
        const payloadCustomerName = payloadCustomerId
            ? selectedCustomer?.companyName ?? (quote as any)?.customerName ?? null
            : null;

        return {
            customerId: payloadCustomerId,
            contactId: selectedContactId ?? null,
            customerName: payloadCustomerName,
            subtotal,
            taxRate: effectiveTaxRate,
            taxAmount,
            discountAmount: effectiveDiscount,
            totalPrice: grandTotal,
            label: jobLabel || null,
            requestedDueDate: requestedDueDate ? new Date(`${requestedDueDate}T00:00:00.000Z`).toISOString() : null,
            deadlineJson,
            shippingMethod: deliveryMethod,
            shippingCents: shippingCents,
            shippingInstructions: quoteNotes || null,
            customerNotes: customerNotes || null,
            source: "internal",
            hasCustomerId: payloadHasCustomerId,
            hasLineItems: payloadHasLineItems,
            visibleInCustomerPortal,
            // Tags and tax overrides (backend may not support yet, but include in payload)
            tags: tags, // Always include tags array (empty array if no tags)
            quoteTaxExempt: quoteTaxExempt ?? undefined,
            quoteTaxRateOverride: quoteTaxRateOverride ?? undefined,
        };
    };

    // ============================================================================
    // HANDLER: Validate quote
    // ============================================================================

    const validateQuote = (q: any): string | null => {
        if (!q?.customerId && !q?.contactId) return "Please select a customer or contact.";
        if (contactCustomerConflict) return "CONTACT_CUSTOMER_CONFLICT: Contact is not linked to the selected customer.";
        if (!q?.lineItems || q.lineItems.length === 0) return "Please add at least one line item.";
        return null;
    };

    const buildDirectOrderPayload = (idempotencyKey?: string): DirectOrderPayload => {
        return buildDirectOrderPayloadFromEditorState({
            selectedCustomer,
            selectedCustomerId,
            selectedContactId,
            quote,
            lineItems,
            subtotal,
            effectiveTaxRate,
            taxAmount,
            effectiveDiscount,
            jobLabel,
            orderPoNumber,
            requestedDueDate,
            deadlineJson,
            orderPromisedDate,
            orderPriority,
            orderInternalNotes,
            deliveryMethod,
            shippingCents,
            quoteNotes,
            idempotencyKey,
        });
    };

    // ============================================================================
    // HANDLER: Save Quote
    // ============================================================================

    const handleSaveQuote = async (shipToPatch: Record<string, string | null> = {}): Promise<SaveQuoteResult> => {
        if (normalSaveInFlightRef.current) throw new Error("A Quote save is already in progress.");
        const payloadCustomerId = selectedCustomerId ?? selectedCustomer?.id ?? null;
        const payloadHasCustomerId = !!payloadCustomerId;
        const payloadHasLineItems = lineItems.length > 0;
        const payloadCustomerName = payloadCustomerId
            ? selectedCustomer?.companyName ?? (quote as any)?.customerName ?? null
            : null;

        const workingQuote = {
            customerId: payloadCustomerId,
            contactId: selectedContactId ?? null,
            customerName: payloadCustomerName,
            lineItems,
            subtotal,
            taxRate: effectiveTaxRate,
            taxAmount,
            discountAmount: effectiveDiscount,
            totalPrice: grandTotal,
            label: jobLabel || null,
            requestedDueDate: requestedDueDate ? new Date(`${requestedDueDate}T00:00:00.000Z`).toISOString() : null,
            deadlineJson,
            shippingMethod: deliveryMethod,
            shippingCents,
            shippingInstructions: quoteNotes || null,
            customerNotes: customerNotes || null,
            source: "internal",
            hasCustomerId: payloadHasCustomerId,
            hasLineItems: payloadHasLineItems,
            visibleInCustomerPortal,
            ...shipToPatch,
            // Tags and tax overrides (backend may not support yet, but include in payload)
            tags: tags, // Always include tags array (empty array if no tags)
            quoteTaxExempt: quoteTaxExempt ?? undefined,
            quoteTaxRateOverride: quoteTaxRateOverride ?? undefined,
        };

        const error = validateQuote(workingQuote);
        if (error) {
            toast({
                title: "Cannot save quote",
                description: error,
                variant: "destructive",
            });
            throw new Error(error);
        }

        // Advance only from the confirmed server result; current edits stay untouched.
        const advanceSavedBaseline = (savedQuote: QuoteWithRelations, submittedLines: QuoteLineItemDraft[]) => {
                savedSnapshotRef.current = {
                    selectedCustomerId: savedQuote.customerId ?? null,
                    selectedContactId: savedQuote.contactId ?? null,
                    selectedCustomer,
                    deliveryMethod,
                    shippingCents,
                    useCustomerAddress,
                    shippingAddress,
                    quoteNotes: savedQuote.shippingInstructions ?? "",
                    customerNotes: savedQuote.customerNotes ?? "",
                    jobLabel: savedQuote.label ?? "",
                    requestedDueDate,
                    deadlineJson: savedQuote.deadlineJson ?? null,
                    orderPoNumber,
                    orderPromisedDate,
                    orderPriority,
                    orderInternalNotes,
                    discountAmount: effectiveDiscount,
                    tags,
                    quoteTaxExempt,
                    quoteTaxRateOverride,
                    visibleInCustomerPortal,
                    lineItems: submittedLines.map((line,index)=>{const saved=(savedQuote.lineItems ?? []).find(item=>item.id===line.id);return saved?{...mapQuoteApiLineItemToDraft(saved,index),tempId:line.tempId}:line;}),
                };
                setSavedBaselineVersion(version=>version+1);


        };
        normalSaveInFlightRef.current = true;
        try {
            if (isNewQuote) {
                const response = await apiRequest("POST", "/api/quotes", workingQuote);
                if (!response.ok) {
                    const errorBody = await response.json().catch(() => ({}));
                    throw new Error(errorBody?.message || "Failed to create quote");
                }
                const created = await response.json();
                const newId =
                    created?.id ||
                    created?.quote?.id ||
                    created?.data?.id ||
                    created?.data?.quote?.id;
                const newQuoteNumber =
                    created?.quoteNumber ||
                    created?.quote?.quoteNumber ||
                    created?.data?.quoteNumber ||
                    created?.data?.quote?.quoteNumber;
                if (!newId) throw new Error("Quote creation did not return an id");


                queryClientInstance.invalidateQueries({ queryKey: ["/api/quotes"] });
                
                // Adopt this quote as canonical immediately to prevent duplicate creation
                hydratedQuoteIdRef.current = newId;
                setImperativeQuoteId(newId);
                const persisted = await readCurrentQuote(newId);
                if (persisted.id !== newId || !Number.isSafeInteger(persisted.revision)) throw new Error('Quote was created, but its saved state could not be confirmed. Your edits remain; do not create another Quote.');
                confirmedQuoteRevisionRef.current = persisted.revision;
                const adoptedLines = lineItems.map((line,index)=>({...line,id:persisted.lineItems?.[index]?.id ?? line.id}));
                const ids = new Map(adoptedLines.map(line=>[getStableLineItemKey(line),line.id]));
                setLineItems(current=>current.map(line=>({...line,id:line.id ?? ids.get(getStableLineItemKey(line))})));
                queryClientInstance.setQueryData(['/api/quotes',newId],persisted);
                advanceSavedBaseline(persisted,adoptedLines);

                toast({ title: "Quote saved", description: "Your new quote has been created and read back." });
                // Return result instead of navigating
                return { kind: "created", quoteId: newId, quoteNumber: newQuoteNumber };
            } else {
                const pendingLineSave = lineSaveInFlightRef.current;
                if (pendingLineSave && !(await pendingLineSave)) {
                    throw new Error("Finish saving the line item before saving the Quote.");
                }
                const currentQuote = quote as QuoteWithRelations | undefined;
                if (!currentQuote || !Number.isSafeInteger(currentQuote.revision)) {
                    throw new Error("Wait for the current Quote to load before saving.");
                }
                // Freeze the reviewed input. Later edits remain in React state and dirty
                // against this submitted snapshot after the transaction commits.
                const snapshot = savedSnapshotRef.current;
                const prevIds = new Set((snapshot?.lineItems || []).map((li) => li.id).filter(Boolean) as string[]);
                for (const id of ownCreatedQuoteLinesRef.current.get(quoteId!) ?? []) prevIds.add(id);
                const nextIds = new Set(lineItems.map((li) => li.id).filter(Boolean) as string[]);
                const deletedIds = Array.from(prevIds).filter((id) => !nextIds.has(id));
                const savedById = new Map((snapshot?.lineItems || []).filter((li) => li.id).map((li) => [li.id!, li]));
                const changedLines = lineItems.filter((li) => li.productId && li.id &&
                    (!savedById.has(li.id) || JSON.stringify(buildQuoteLineItemSavePayload(li)) !== JSON.stringify(buildQuoteLineItemSavePayload(savedById.get(li.id)!))));
                const newLines = lineItems.filter((li) => li.productId && !li.id);
                const intendedHeader = { ...buildQuotePayload(), ...shipToPatch };
                const header: Record<string, unknown> = {};
                const compareHeaderField = (field: keyof typeof intendedHeader, saved: unknown = currentQuote[field as keyof QuoteWithRelations]) => {
                    const intended = intendedHeader[field];
                    if (intended !== undefined && JSON.stringify(intended) !== JSON.stringify(saved)) header[field] = intended;
                };
                for (const field of ["customerId", "contactId", "label", "shippingMethod", "shippingCents", "shippingInstructions", "customerNotes", "visibleInCustomerPortal"] as const) {
                    compareHeaderField(field);
                }
                if (header.customerId !== undefined || header.contactId !== undefined) header.customerName = intendedHeader.customerName;
                const savedDueDate = currentQuote.requestedDueDate ? new Date(String(currentQuote.requestedDueDate)).toISOString().slice(0, 10) : null;
                const intendedDueDate = intendedHeader.requestedDueDate ? intendedHeader.requestedDueDate.slice(0, 10) : null;
                if (savedDueDate !== intendedDueDate) header.requestedDueDate = intendedHeader.requestedDueDate;
                if (!deadlineIntentEqual(currentQuote.deadlineJson,intendedHeader.deadlineJson)) header.deadlineJson=intendedHeader.deadlineJson;
                if (Number(currentQuote.discountAmount ?? 0) !== intendedHeader.discountAmount) header.discountAmount = intendedHeader.discountAmount;
                for (const [field, value] of Object.entries(shipToPatch)) {
                    if (JSON.stringify(currentQuote[field as keyof QuoteWithRelations] ?? null) !== JSON.stringify(value)) header[field] = value;
                }
                // Tags live in the Quote list note. The server compares its persisted value
                // inside the same transaction, including an intentionally cleared list.
                header.tags = tags;
                const lineUpdates = changedLines.map(li => ({ id: li.id!, data: buildQuoteLineUpdate(li, savedById.get(li.id!)) }));
                const hasCommercialIntent = deletedIds.length > 0 || lineUpdates.some(line => !("customTitle" in line.data)) || newLines.length > 0 ||
                    ["customerId", "contactId", "shippingMethod", "shippingCents", "discountAmount"].some((field) => field in header) ||
                    quoteTaxExempt !== snapshot?.quoteTaxExempt || quoteTaxRateOverride !== snapshot?.quoteTaxRateOverride;
                if (hasCommercialIntent && Number(currentQuote.taxRate ?? 0) !== effectiveTaxRate) header.taxRate = effectiveTaxRate;
                const payload = {
                    expectedRevision: confirmedQuoteRevisionRef.current ?? currentQuote.revision,
                    header,
                    lines: {
                        delete: deletedIds,
                        update: lineUpdates,
                        create: newLines.map((li) => ({ clientKey: getStableLineItemKey(li), data: buildQuoteLineItemSavePayload(li) })),
                    },
                };
                const result = await saveQuoteMutation.mutateAsync(payload) as {
                    quote: QuoteWithRelations;
                    created: Array<{ clientKey: string; id: string }>;
                    changed: boolean;
                };
                if (!result.quote || !Number.isSafeInteger(result.quote.revision)) throw new Error("The server did not confirm the persisted Quote revision.");
                const createdIds = new Map((result.created ?? []).map((item) => [item.clientKey, item.id]));
                if (newLines.some((line) => !createdIds.get(getStableLineItemKey(line)) ||
                    !result.quote.lineItems?.some((saved) => saved.id === createdIds.get(getStableLineItemKey(line))))) {
                    throw new Error("The server did not confirm every added line. Your work is retained; reload the saved Quote before retrying.");
                }
                const submittedLines = lineItems.map((li) => ({
                    ...li, id: li.id ?? createdIds.get(getStableLineItemKey(li)),
                    status: li.status === "canceled" ? "canceled" as const : "active" as const,
                }));
                setLineItems((current) => current.map((li) => {
                    const id = li.id ?? createdIds.get(getStableLineItemKey(li));
                    const submitted = lineItems.find((line) => getStableLineItemKey(line) === getStableLineItemKey(li));
                    const saved = result.quote.lineItems?.find((line) => line.id === id);
                    // Adopt canonical pricing/options only if the user has not edited
                    // this row while the request was pending. Keep its stable UI key.
                    return saved && submitted && editorSemanticEqual(li, submitted)
                        ? { ...mapQuoteApiLineItemToDraft(saved, li.displayOrder ?? 0), tempId: li.tempId }
                        : { ...li, id };
                }));
                confirmedQuoteRevisionRef.current = result.quote.revision;
                for (const id of deletedIds) ownCreatedQuoteLinesRef.current.get(quoteId!)?.delete(id);
                queryClientInstance.setQueryData(["/api/quotes", quoteId], result.quote);

                toast({
                    title: result.changed ? "Quote saved" : "No changes to save",
                    description: result.changed ? "Your changes to this quote have been saved." : "This Quote is already up to date.",
                });
                queryClientInstance.invalidateQueries({ queryKey: ["/api/quotes"] });
                void queryClientInstance.invalidateQueries({ queryKey: ["/api/quotes", quoteId] });

                advanceSavedBaseline(result.quote, submittedLines);

                // Return result for existing quote
                return { kind: "updated", quoteId: quoteId!, quoteNumber: (quote as any)?.quoteNumber };
            }
        } catch (error: any) {
            console.error("Save quote failed", error);
            queryClientInstance.invalidateQueries({ queryKey: ["/api/quotes"] });
            if (quoteId) {
                queryClientInstance.invalidateQueries({ queryKey: ["/api/quotes", quoteId] });
            }
            if (isSessionExpiredError(error)) {
                notifySessionExpired("quote-save");
                throw error;
            }
            toast({
                title: "Failed to save quote",
                description: error?.message || "Please try again.",
                variant: "destructive",
            });
            throw error;
        } finally {
            normalSaveInFlightRef.current = false;
        }
    };

    // ============================================================================
    // HANDLER: Duplicate Quote (v1 - normal duplicate only)
    // ============================================================================

    const duplicateQuote = useCallback(async (mode: QuoteDuplicateMode = "quote_only") => {
        if (!quoteId || !quote) {
            toast({
                title: "Cannot duplicate",
                description: "This quote is not fully loaded yet.",
                variant: "destructive",
            });
            return;
        }

        const itemsToCopy = lineItems
            .filter((li) => li.status !== "draft")
            .map((li) => ({
                productId: li.productId,
                productName: li.productName,
                variantId: li.variantId || null,
                variantName: li.variantName || null,
                productType: li.productType || "wide_roll",
                status: li.status || "active",
                width: li.width,
                height: li.height,
                quantity: li.quantity,
                specsJson: li.specsJson || {},
                optionSelectionsJson: li.optionSelectionsJson ?? null,
                pbv2TreeVersionId: li.pbv2TreeVersionId ?? null,
                pbv2SnapshotJson: li.pbv2SnapshotJson ?? undefined,
                pricedAt: li.pricedAt ?? undefined,
                materialUsages: li.materialUsages ?? [],
                selectedOptions: Array.isArray(li.selectedOptions) ? li.selectedOptions : [],
                linePrice: li.linePrice ?? 0,
                priceBreakdown: li.priceBreakdown || {
                    basePrice: li.linePrice ?? 0,
                    optionsPrice: 0,
                    total: li.linePrice ?? 0,
                    formula: "",
                },
                displayOrder: li.displayOrder ?? 0,
            }));

        if (itemsToCopy.length === 0) {
            toast({
                title: "Cannot duplicate",
                description: "This quote has no line items to copy.",
                variant: "destructive",
            });
            return;
        }

        const includeArtwork = mode === "quote_with_artwork";

        setIsDuplicatingQuote(true);
        toast({
            title: "Duplicating…",
            description: includeArtwork
                ? "Creating a new quote copy with artwork links."
                : "Creating a new quote copy.",
        });

        try {
            const response = await apiRequest("POST", `/api/quotes/${quoteId}/duplicate`, { mode });
            if (!response.ok) {
                const errorBody = await response.json().catch(() => ({}));
                throw new Error(errorBody?.message || "Failed to duplicate quote");
            }

            const created = await response.json();
            const newQuoteId =
                created?.id ||
                created?.quote?.id ||
                created?.data?.id ||
                created?.data?.quote?.id ||
                created?.data?.data?.id;

            if (!newQuoteId) {
                throw new Error("Duplicate quote creation did not return an id");
            }

            queryClientInstance.invalidateQueries({ queryKey: ["/api/quotes"] });
            queryClient.invalidateQueries({ queryKey: ["/api/quotes", quoteId] });

            toast({
                title: "Duplicate created",
                description: includeArtwork
                    ? "A new quote copy is ready with artwork links preserved."
                    : "A new quote copy is ready.",
            });
            navigate(ROUTES.quotes.edit(newQuoteId), { replace: false });
        } catch (err: any) {
            const message = err?.message || "Failed to duplicate quote";
            toast({
                title: "Duplicate failed",
                description: message,
                variant: "destructive",
            });
            console.error("[duplicateQuote] failed", { err, quoteId, mode });
        } finally {
            setIsDuplicatingQuote(false);
        }
    }, [
        quoteId,
        quote,
        lineItems,
        toast,
        navigate,
        queryClientInstance,
    ]);

    // ============================================================================
    // HANDLER: Convert to Order
    // ============================================================================

    const convertToOrder = useConvertQuoteToOrder(quoteId);

    const handleConvertToOrder = async (values: import("@/components/convert-quote-to-order-dialog").ConvertQuoteFormValues) => {
        if (!convertToOrder || !quoteId) return;
        await convertToOrder.mutateAsync({
            dueDate: values.dueDate || undefined,
            deadlineJson: values.deadlineJson,
            selectedLineIds: values.selectedLineIds,
            expectedSourceFingerprint: values.expectedSourceFingerprint,
            promisedDate: values.promisedDate || undefined,
            priority: values.priority || undefined,
            notesInternal: values.notes || undefined,
            poNumber: orderPoNumber.trim() || undefined,
        });
    };

    // ============================================================================
    // HANDLER: Back navigation
    // ============================================================================

    const handleBack = () => {
        navigate(ROUTES.quotes.list);
    };

    // ============================================================================
    // HANDLER: Product selection (with draft creation)
    // ============================================================================

    const handleProductSelect = async (productId: string) => lineCreateGuard.current.run(async () => {
        setSelectedProductId(productId);
        setProductSearchOpen(false);
        setProductSearchQuery("");

        const product = products?.find(p => p.id === productId);
        if (!product) return;

        // Auto-create draft line item when a product is selected (only when quoteId exists)
        if (quoteId) {
            if (!draftLineItemId) {
                try {
                    setIsCreatingDraft(true);
                    const response = await requestLineCreate(`product:${productId}`, `/api/quotes/${quoteId}/line-items`, {
                        productId: product.id,
                        productName: product.name,
                        status: "draft",
                        productType: "wide_roll",
                        width: requiresDimensions ? parseFloat(width || "0") : 1,
                        height: requiresDimensions ? parseFloat(height || "0") : 1,
                        quantity: parseInt(quantity || "1", 10) || 1,
                        linePrice: 0,
                        priceBreakdown: {
                            basePrice: 0,
                            optionsPrice: 0,
                            total: 0,
                            formula: "",
                        },
                        displayOrder: lineItems.length,
                    });
                    const json = await response.json();
                    const created = json.data || json;
                    if (created?.id) {
                        setDraftLineItemId(created.id);
                    }
                } catch (err) {
                    console.error("Failed to create draft line item", err);
                } finally {
                    setIsCreatingDraft(false);
                }
            } else {
                // Update existing draft with new product
                patchDraftLineItem({
                    productId: product.id,
                    productName: product.name,
                    selectedOptions: [],
                });
                setOptionSelections({});
                setOptionSelectionsJson({ schemaVersion: 2, selected: {} });
            }
        }
    });

    // ============================================================================
    // HANDLER: Create a new draft line item immediately (for inline "Add Product" flow)
    // ============================================================================

    const createDraftLineItem = useCallback(
        async (productId: string): Promise<QuoteLineItemDraft | null> => lineCreateGuard.current.run(async () => {
            if (!products || !productId) return null;
            const product = products.find((p) => p.id === productId);
            if (!product) return null;
            const workflowDefaults = getProductWorkflowDefaults(product);

            // Default shape
            const base: QuoteLineItemDraft = {
                tempId: createQuoteLineItemTempId(),
                id: undefined,
                productId: product.id,
                productName: product.name,
                variantId: null,
                variantName: null,
                productType: "wide_roll",
                width: (product as any).measurementMode === "quantity_only" ? 0 : 1,
                height: (product as any).measurementMode === "quantity_only" ? 0 : 1,
                quantity: 1,
                specsJson: {},
                optionSelectionsJson: null,
                selectedOptions: [],
                linePrice: 0,
                priceOverridden: false,
                overriddenPrice: null,
                formulaLinePrice: 0,
                priceBreakdown: { basePrice: 0, optionsPrice: 0, total: 0, formula: "" },
                displayOrder: lineItems.length,
                status: "draft",
                productOptions: (product.optionsJson as any[]) || [],
                requiresDesign: workflowDefaults.requiresDesign ?? (product as any).requiresDesign === true,
                requiresPrepress: workflowDefaults.requiresPrepress ?? (typeof (product as any).requiresPrepress === "boolean" ? (product as any).requiresPrepress : null),
                requiresProofApproval: workflowDefaults.requiresProofApproval ?? (product as any).requiresProofApproval === true,
            };
            // A product may require options before it can be priced. Stage the row
            // locally for both routes; save/upload persists the configured line.
            if (quoteId) {
                try {
                    setIsCreatingDraft(true);
                    const current = await assertCurrentQuoteRevision(quoteId);
                    if (isQuoteLocked(getEffectiveWorkflowState(current.status, current.validUntil, !!current.convertedToOrderId))) {
                        throw new Error("This Quote is locked. Use Revise Quote to add items to a new draft.");
                    }
                } catch (err: any) {
                    toast({ title: "Cannot add item", description: err?.message || "Reload the Quote and try again.", variant: "destructive" });
                    return null;
                } finally {
                    setIsCreatingDraft(false);
                }
            }

            setLineItems((prev) => [...prev, base]);
            return base;
        }),
        [products, quoteId, lineItems.length]
    );

    const updateLineItemLocal = useCallback((itemKey: string, updates: Partial<QuoteLineItemDraft>) => {
        if (!itemKey) return;
        setLineItems((prev) =>
            prev.map((li) => {
                const key = getStableLineItemKey(li);
                if (key !== itemKey) return li;
                return mergeLineItemPatchSafely(li, updates, {
                    patchKind: hasQuoteLineItemPricingPatch(updates) ? "pricing" : "generic",
                });
            })
        );
    }, []);

    // Save a single line item to the server
    const saveLineItem = useCallback(async (itemKey: string, overrides: Partial<QuoteLineItemDraft> = {}): Promise<boolean> => {
        if (!quoteId || !itemKey) return false;

        const item = lineItems.find((li) => getStableLineItemKey(li) === itemKey);
        if (!item || !item.productId) return false;

        const precedingSave = lineSaveInFlightRef.current;
        let finishSave!: (saved: boolean) => void;
        const completion = new Promise<boolean>((resolve) => { finishSave = resolve; });
        lineSaveInFlightRef.current = completion;
        let saved = false;
        try {
            if (precedingSave && !(await precedingSave)) {
                throw new Error("A previous line item did not save. Review it before continuing.");
            }
            const before = await assertCurrentQuoteRevision(quoteId);
            const payload = buildQuoteLineItemSavePayload(item, overrides);

            if (item.id) {
                // Update existing line item
                const previous = savedSnapshotRef.current?.lineItems.find(line => line.id === item.id);
                const data = buildQuoteLineUpdate(item, previous, overrides);
                if ("customTitle" in data) {
                    await apiRequest("PATCH", `/api/quotes/${quoteId}/editor-save`, {
                        expectedRevision: before.revision, header: {}, lines: { create: [], delete: [], update: [{ id: item.id, data }] },
                    });
                } else {
                    await apiRequest("PATCH", `/api/quotes/${quoteId}/line-items/${item.id}`, data);
                }
                await confirmOwnLineWrite(quoteId, before, item.id);
                // Update local state to mark as saved
                setLineItems((prev) =>
                    prev.map((li) => {
                        if (getStableLineItemKey(li) === itemKey) {
                            return { ...li, status: "active" as const };
                        }
                        return li;
                    })
                );
            } else {
                // Create new line item
                const response = await requestLineCreate(`line:${itemKey}`, `/api/quotes/${quoteId}/line-items`, payload, true);
                const json = await response.json();
                const created = json?.data || json;
                const createdId = created?.id;
                if (!createdId) throw new Error("Server did not confirm a line item identity. Your draft is retained.");
                const confirmed = await confirmOwnLineWrite(quoteId, before, createdId);
                const canonicalLine = confirmed.lineItems!.find((line) => line.id === createdId)!;
                setLineItems((prev) => prev.map((li) => {
                    if (getStableLineItemKey(li) !== itemKey) return li;
                    return editorSemanticEqual(li, item)
                        ? { ...mapQuoteApiLineItemToDraft(canonicalLine, li.displayOrder ?? 0), tempId: li.tempId }
                        : { ...li, id: createdId, status: "active" as const };
                }));
            }

            toast({
                title: "Line item saved",
                description: "Changes have been saved.",
            });
            saved = true;
            return true;
        } catch (error: any) {
            toast({
                title: "Failed to save line item",
                description: error?.message || "Please try again.",
                variant: "destructive",
            });
            return false;
        } finally {
            finishSave(saved);
            if (lineSaveInFlightRef.current === completion) lineSaveInFlightRef.current = null;
        }
    }, [quoteId, lineItems, toast]);

    /**
     * Ensure a line item has a persisted ID (explicit intent on upload).
     * If the line item is TEMP (no id), persist it to get a real lineItemId.
     * If quoteId is missing, create quote WITH this line item atomically.
     * Returns both quoteId and lineItemId for use in attach requests.
     * 
     * CRITICAL: This function must NOT update savedSnapshotRef or trigger full save behavior.
     * It only creates the minimal persistence needed for attachments.
     */
    const ensureLineItemId = useCallback(
        async (itemKey: string): Promise<{ quoteId: string; lineItemId: string }> => {
            const item = lineItems.find((li) => getStableLineItemKey(li) === itemKey);
            if (!item) {
                throw new Error("Line item not found");
            }

            // If already persisted, return existing ids
            if (item.id && quoteId) {
                return { quoteId, lineItemId: item.id };
            }

            // CASE 1: Quote exists but line item needs persistence
            if (quoteId && !item.id) {
                const before = await assertCurrentQuoteRevision(quoteId);
                const payload = buildQuoteLineItemSavePayload(item);

                const response = await requestLineCreate(`line:${itemKey}`, `/api/quotes/${quoteId}/line-items`, payload, true);
                const json = await response.json();
                const created = json?.data || json;
                const createdId = created?.id;

                if (!createdId) {
                    throw new Error("Failed to create line item");
                }
                await confirmOwnLineWrite(quoteId, before, createdId);

                // Update local state with the new id (preserve all draft fields)
                setLineItems((prev) =>
                    prev.map((li) => {
                        if (getStableLineItemKey(li) === itemKey) {
                            return { ...li, id: createdId };
                        }
                        return li;
                    })
                );

                return { quoteId, lineItemId: createdId };
            }

            // CASE 2: No quote exists AND line item has no id
            // Create quote WITH this line item atomically to satisfy backend validation
            if (!quoteId && !item.id) {
                const payloadCustomerId = selectedCustomer?.id ?? selectedCustomerId ?? null;
                const payloadCustomerName = payloadCustomerId
                    ? selectedCustomer?.companyName ?? (quote as any)?.customerName ?? null
                    : null;

                // Build line item payload
                const lineItemPayload = {
                    productId: item.productId,
                    productName: item.productName,
                    variantId: item.variantId ?? null,
                    variantName: item.variantName ?? null,
                    productType: item.productType || "wide_roll",
                    width: item.width,
                    height: item.height,
                    quantity: item.quantity,
                    specsJson: item.specsJson || {},
                    optionSelectionsJson: (item as any).optionSelectionsJson ?? null,
                    pbv2TreeVersionId: item.pbv2TreeVersionId ?? null,
                    pbv2SnapshotJson: item.pbv2SnapshotJson ?? undefined,
                    pricedAt: item.pricedAt ?? undefined,
                    materialUsages: item.materialUsages ?? [],
                    selectedOptions: item.selectedOptions || [],
                    linePrice: item.linePrice ?? 0,
                    priceBreakdown: item.priceBreakdown || {
                        basePrice: item.linePrice ?? 0,
                        optionsPrice: 0,
                        total: item.linePrice ?? 0,
                        formula: "",
                    },
                    displayOrder: item.displayOrder ?? 0,
                    description: item.description ?? null,
                    status: "active",
                };

                // Create quote with this line item included
                const quoteWithLineItem = {
                    customerId: payloadCustomerId,
                    contactId: selectedContactId ?? null,
                    customerName: payloadCustomerName,
                    lineItems: [lineItemPayload], // Include the line item!
                    subtotal,
                    taxRate: effectiveTaxRate,
                    taxAmount,
                    discountAmount: effectiveDiscount,
                    totalPrice: grandTotal,
                    label: jobLabel || null,
                    requestedDueDate: requestedDueDate ? new Date(`${requestedDueDate}T00:00:00.000Z`).toISOString() : null,
                    deadlineJson,
                    shippingMethod: deliveryMethod,
                    shippingCents,
                    shippingInstructions: quoteNotes || null,
                    customerNotes: customerNotes || null,
                    source: "internal",
                    hasCustomerId: !!payloadCustomerId,
                    hasLineItems: true, // We're including a line item
                    visibleInCustomerPortal,
                    tags: tags,
                    quoteTaxExempt: quoteTaxExempt ?? undefined,
                    quoteTaxRateOverride: quoteTaxRateOverride ?? undefined,
                };

                const error = validateQuote(quoteWithLineItem);
                if (error) {
                    throw new Error(error);
                }

                const response = await apiRequest("POST", "/api/quotes", quoteWithLineItem);
                if (!response.ok) {
                    const errorBody = await response.json().catch(() => ({}));
                    throw new Error(errorBody?.message || "Failed to create quote");
                }
                const created = await response.json();
                const newQuoteId = created?.id || created?.quote?.id || created?.data?.id || created?.data?.quote?.id;
                
                if (!newQuoteId) {
                    throw new Error("Quote creation did not return an id");
                }

                // Extract the created line item ID from the response
                const createdLineItems = created?.finalizedLineItems || created?.quote?.lineItems || created?.data?.lineItems || [];
                const createdLineItem = createdLineItems[0];
                const newLineItemId = createdLineItem?.id;

                if (!newLineItemId) {
                    throw new Error("Quote created but line item ID not returned");
                }

                // Update local state: patch the line item with its new id (preserve tempId and draft fields)
                setLineItems((prev) =>
                    prev.map((li) => {
                        if (getStableLineItemKey(li) === itemKey) {
                            return { ...li, id: newLineItemId };
                        }
                        return li;
                    })
                );

                // Invalidate quote list but do NOT update snapshot (keeps dirty tracking active)
                queryClientInstance.invalidateQueries({ queryKey: ["/api/quotes"] });
                
                // Adopt this quote as canonical immediately to prevent duplicate creation
                setImperativeQuoteId(newQuoteId);

                return { quoteId: newQuoteId, lineItemId: newLineItemId };
            }

            // CASE 3: Quote just created, line item already has id
            if (item.id) {
                return { quoteId: quoteId!, lineItemId: item.id };
            }

            throw new Error("Unexpected state in ensureLineItemId");
        },
        [
            lineItems,
            quoteId,
            selectedCustomer,
            selectedCustomerId,
            quote,
            selectedContactId,
            subtotal,
            effectiveTaxRate,
            taxAmount,
            effectiveDiscount,
            grandTotal,
            jobLabel,
            requestedDueDate,
            deadlineJson,
            deliveryMethod,
            quoteNotes,
            customerNotes,
            tags,
            quoteTaxExempt,
            quoteTaxRateOverride,
            visibleInCustomerPortal,
            validateQuote,
        ]
    );

    const reorderInFlightRef = useRef(false);
    /** One sequence-only transaction; normal autosaves never own ordering. */
    const reorderLineItemsByKeys = useCallback(
        async (orderedKeys: string[]): Promise<{ ok: boolean }> => {
            if (reorderInFlightRef.current || !orderedKeys.length) return { ok: false };
            reorderInFlightRef.current = true;
            try {
                const orderedItems = applyQuoteLineSequence(lineItems, orderedKeys);
                if (!quoteId) {
                    setLineItems(orderedItems);
                    return { ok: true };
                }
                const orderedIds = orderedItems.filter((li) => li.id).map((li) => li.id!);
                const expectedIds = [...lineItems].filter((li) => li.id)
                    .sort((a, b) => (a.displayOrder ?? 0) - (b.displayOrder ?? 0) || a.id!.localeCompare(b.id!))
                    .map((li) => li.id!);
                if (orderedIds.length) {
                    await apiRequest("PATCH", `/api/quotes/${quoteId}/line-items/order`, { orderedIds, expectedIds });
                }
                // Cancel reads started before the commit, then align the editor,
                // discard snapshot and query cache before the authoritative refetch.
                await queryClientInstance.cancelQueries({ queryKey: ["/api/quotes", quoteId] });
                setLineItems((prev) => applyQuoteLineSequence(prev, orderedKeys, true));
                if (savedSnapshotRef.current) {
                    savedSnapshotRef.current.lineItems = applyQuoteLineSequence(savedSnapshotRef.current.lineItems, orderedKeys, true);
                }
                queryClientInstance.setQueryData<QuoteWithRelations>(["/api/quotes", quoteId], (current) => current ? {
                    ...current,
                    lineItems: applyQuoteLineSequence(current.lineItems, orderedIds, true),
                } : current);
                await queryClientInstance.invalidateQueries({ queryKey: ["/api/quotes", quoteId] });
                return { ok: true };
            } catch (error) {
                console.error("[reorderLineItemsByKeys] failed:", error);
                
                // Refetch to restore consistency
                queryClientInstance.invalidateQueries({ queryKey: ["/api/quotes", quoteId] });
                
                toast({
                    title: "Failed to save order",
                    description: error instanceof Error ? error.message : "Line item order could not be saved. Refresh and try again.",
                    variant: "destructive",
                });
                
                return { ok: false };
            } finally {
                reorderInFlightRef.current = false;
            }
        },
        [quoteId, lineItems, queryClientInstance, toast]
    );

    const discardAllChanges = useCallback(async () => {
        const snap = savedSnapshotRef.current;
        if (!snap) return;

        // Delete any newly created line items on the server (best effort) for existing quotes.
        if (quoteId) {
            const prevIds = new Set((snap.lineItems || []).map((li) => li.id).filter(Boolean) as string[]);
            const currentNewIds = (lineItems || [])
                .map((li) => li.id)
                .filter((id): id is string => !!id && !prevIds.has(id));

            await Promise.all(
                currentNewIds.map((id) =>
                    apiRequest("DELETE", `/api/quotes/${quoteId}/line-items/${id}`).catch((err) => {
                        console.error("[discardAllChanges] failed deleting new line item", { id, err });
                    })
                )
            );
        }

        // Reset local state
        setSelectedCustomerId(snap.selectedCustomerId);
        setSelectedCustomer(snap.selectedCustomer);
        setSelectedContactId(snap.selectedContactId);
        setSelectedContact(null);
        setDeliveryMethod(snap.deliveryMethod);
        setShippingCents(snap.shippingCents);
        setUseCustomerAddress(snap.useCustomerAddress);
        setShippingAddress(snap.shippingAddress);
        setQuoteNotes(snap.quoteNotes);
        setCustomerNotes(snap.customerNotes);
        setJobLabel(snap.jobLabel);
        setRequestedDueDate(snap.requestedDueDate);
        setDeadlineJson(snap.deadlineJson ?? null);
        setOrderPoNumber(snap.orderPoNumber);
        setOrderPromisedDate(snap.orderPromisedDate);
        setOrderPriority(snap.orderPriority);
        setOrderInternalNotes(snap.orderInternalNotes);
        setDiscountAmount(snap.discountAmount);
        setTags(snap.tags);
        setQuoteTaxExempt(snap.quoteTaxExempt);
        setQuoteTaxRateOverride(snap.quoteTaxRateOverride);
        visibilityTouchedRef.current = false;
        setVisibleInCustomerPortalState(snap.visibleInCustomerPortal);
        setLineItems(snap.lineItems.map((li) => ({ ...li })));
    }, [quoteId, lineItems]);

    // ============================================================================
    // SORTED LINE ITEMS (displayOrder → id tiebreaker)
    // ============================================================================

    // Always render line items in displayOrder, with id as stable tiebreaker
    const sortedLineItems = useMemo(() => {
        return [...lineItems].sort((a, b) => {
            // Primary: sort by displayOrder ascending
            const orderA = a.displayOrder ?? 0;
            const orderB = b.displayOrder ?? 0;
            if (orderA !== orderB) {
                return orderA - orderB;
            }
            // Tiebreaker: stable sort by id (tempId || id)
            const idA = a.tempId || a.id || "";
            const idB = b.tempId || b.id || "";
            return idA.localeCompare(idB);
        });
    }, [lineItems]);

    // ============================================================================
    // RETURN: Hook interface
    // ============================================================================

    return {
        // Route & loading state
        quoteLoadError: quoteError || (quoteId && !quoteLoading && !quote ? new Error("Quote unavailable") : null),
        quoteId,
        isNewQuote,
        isInitialQuoteLoading,
        isQuoteRefreshing,
        isInternalUser,

        // Data
        quote,
        products: products || [],
        organization,

        // Customer
        selectedCustomer,
        selectedCustomerId,
        selectedContactId,
        selectedContact,
        contacts,
        pricingTier,
        discountPercent,
        markupPercent,
        marginPercent,
        customerHasAddress,

        // Fulfillment
        deliveryMethod,
        shippingCents,
        shippingAddress,
        quoteNotes,
        customerNotes,
        useCustomerAddress,

        // Quote meta
        jobLabel,
        requestedDueDate,
        deadlineJson,
        orderPoNumber,
        orderPromisedDate,
        orderPriority,
        orderInternalNotes,
        discountAmount: contactOnlyOrder ? effectiveDiscount : discountAmount,
        orderDiscountMode,
        orderDiscountPercent,
        tags,
        quoteTaxExempt,
        quoteTaxRateOverride,
        visibleInCustomerPortal,

        // Line items (sorted by displayOrder)
        lineItems: sortedLineItems,
        draftLineItemId,
        isCreatingDraft,

        // Product builder state
        selectedProductId,
        selectedProduct,
        selectedVariantId,
        productVariants: productVariants || [],
        width,
        height,
        quantity,
        calculatedPrice,
        isCalculating,
        calcError,
        optionSelections,
        optionSelectionsJson,
        lineItemNotes,
        requiresDimensions,
        productOptions,
        hasAttachmentOption,

        // Product search
        productSearchOpen,
        productSearchQuery,
        filteredProducts,

        // Computed values
        subtotal,
        taxAmount,
        grandTotal,
        effectiveTaxRate,
        canSaveQuote,
        canConvertToOrder,
        isSaving,
        isDuplicatingQuote,
        canDuplicateQuote,
        hasUnsavedChanges,

        // Pricing status
        pricingStale,
        isRepricingLineItems,

        // Handlers
        handlers: {
            // Customer
            setCustomer: (customerId: string | null, customer?: CustomerWithContacts | undefined, contactId?: string | null | undefined) => {
                setSelectedCustomerId(customerId);
                setSelectedCustomer(customer);
                if (contactId) {
                    const contact = customer?.contacts?.find((candidate) => candidate.id === contactId) ?? null;
                    setSelectedContactId(contactId);
                    setSelectedContact(contact ? {
                        ...contact,
                        customerId: customerId ?? contact.customerId,
                        companyName: customer?.companyName ?? null,
                        customer: customer ? { id: customer.id, companyName: customer.companyName, status: customer.status } : null,
                    } : null);
                }
                void repriceExistingLineItemsForCustomer(customerId);
                // Pre-fill shipping address from customer if ship is selected
                if (customer && deliveryMethod === 'ship') {
                    setShippingAddress({
                        street1: customer.shippingStreet1 || '',
                        street2: customer.shippingStreet2 || '',
                        city: customer.shippingCity || '',
                        state: customer.shippingState || '',
                        postalCode: customer.shippingPostalCode || '',
                        country: customer.shippingCountry || 'USA'
                    });
                }
            },
            setContactId: (contactId: string | null, contact?: ContactPickerContact | null) => {
                setSelectedContactId(contactId);
                setSelectedContact(contact ?? null);
                if (contact && !contactOnlyOrder) {
                    const resolvedCustomerId = resolveOrderCustomerIdFromContact(selectedCustomerId, contact) || null;
                    if (resolvedCustomerId && resolvedCustomerId !== selectedCustomerId) {
                        setSelectedCustomerId(resolvedCustomerId);
                        setSelectedCustomer({
                            id: resolvedCustomerId,
                            companyName: contact.customer?.id === resolvedCustomerId
                                ? contact.customer.companyName
                                : contact.linkedCustomers?.find((customer) => customer.id === resolvedCustomerId)?.companyName ?? contact.companyName ?? null,
                        } as CustomerWithContacts);
                        void repriceExistingLineItemsForCustomer(resolvedCustomerId);
                    }
                }
            },
            setResolvedContact: setSelectedContact,

            // Fulfillment
            setDeliveryMethod,
            setShippingCents,
            updateShippingAddress: (updates: Partial<Address>) => {
                setUseCustomerAddress(false);
                setShippingAddress(prev => ({ ...prev, ...updates }));
            },
            setQuoteNotes,
            setCustomerNotes,
            handleCopyCustomerAddress,
            setJobLabel,
            setRequestedDueDate,
            setDeadlineJson,
            setOrderPoNumber,
            setOrderPromisedDate,
            setOrderPriority,
            setOrderInternalNotes,
            setDiscountAmount,
            setOrderDiscountMode: changeOrderDiscountMode,
            setOrderDiscountPercent: (value: number) => setOrderDiscountPercent(Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0),
            addTag: (tag: string) => {
                const trimmed = tag.trim();
                if (!trimmed) return; // Ignore empty tags
                
                // Check for duplicates case-insensitively
                const lowerTrimmed = trimmed.toLowerCase();
                const isDuplicate = tags.some(t => t.toLowerCase() === lowerTrimmed);
                
                if (!isDuplicate) {
                    setTags([...tags, trimmed]);
                }
            },
            removeTag: (tag: string) => {
                setTags(tags.filter(t => t !== tag));
            },
            setQuoteTaxExempt,
            setQuoteTaxRateOverride,
            setVisibleInCustomerPortal,

            // Product builder
            setSelectedProductId: handleProductSelect,
            setSelectedVariantId,
            setWidth: (w: string) => {
                setWidth(w);
                if (draftLineItemId && quoteId) {
                    const widthVal = requiresDimensions ? parseFloat(w || "0") : 1;
                    patchDraftLineItem({ width: widthVal });
                }
            },
            setHeight: (h: string) => {
                setHeight(h);
                if (draftLineItemId && quoteId) {
                    const heightVal = requiresDimensions ? parseFloat(h || "0") : 1;
                    patchDraftLineItem({ height: heightVal });
                }
            },
            setQuantity: (q: string) => {
                setQuantity(q);
                if (draftLineItemId && quoteId) {
                    const quantityVal = parseInt(q || "1", 10) || 1;
                    patchDraftLineItem({ quantity: quantityVal });
                }
            },
            setOptionSelections,
            setOptionSelectionsJson,
            setLineItemNotes,
            setProductSearchOpen,
            setProductSearchQuery,

            // Line item operations
            addLineItem: handleAddLineItem,
            duplicateLineItem: handleDuplicateLineItem,
            removeLineItem: handleRemoveLineItem,
            editLineItem: (id: string) => {
                setDraftLineItemId(id);
            },
            setLineItemPriceOverride,
            createDraftLineItem,
            updateLineItemLocal,
            saveLineItem,
            ensureLineItemId,
            reorderLineItemsByKeys,
            discardAllChanges,

            // Quote operations
            saveQuote: handleSaveQuote,
            buildDirectOrderPayload,
            duplicateQuote,
            convertToOrder: handleConvertToOrder,
            handleBack,
        },

        // Convert to order hook
        convertToOrderHook: convertToOrder,
    };
}
