import type { OrderDeadlineState } from "@shared/orderDeadline";
import type { AdministrativeCorrectionPreview } from '@shared/administrativeFulfillment';
import type { FulfillmentHistoryNote } from "@shared/fulfillmentHistoryNote";
import type { ShipmentShippingContext, ShippingDocumentSource, ShippingDocumentType, ShippingParty } from "@shared/shippingDocuments";
import type { PickupReversalHistory, PickupTravelerHistoryEntry } from "@shared/pickupTravelerProgress";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getApiUrl } from "@/lib/apiConfig";

export type FulfillmentQueueTypeFilter = "all" | "ship" | "pickup";

export interface FulfillmentQueueRow {
  deliveredQuantity?: number;
  pendingDeliveryQuantity?: number;
  dueDate?:string|null;
  deadlineJson?:OrderDeadlineState|null;
  orderId: string;
  orderNumber: string;
  customerName: string;
  fulfillmentType: "SHIP" | "PICKUP";
  status: string;
  itemsRemaining: string;
  physicalLineCount: number;
  orderedQuantity: number;
  productionCompleteQuantity: number;
  fulfilledQuantity: number;
  eligibleQuantity: number;
  blockedQuantity: number;
  shippedQuantity: number;
  pickedUpQuantity: number;
  readyWaitingQuantity: number;
  notReadyQuantity: number;
  remainingQuantity: number;
  readySince: string | null;
  shipTo: string;
  overdue: boolean;
  pickupTicketId?: string | null;
  shipmentId?: string | null;
  isArchived: boolean;
  isHistorical?: boolean;
  archivedReason?: string | null;
  productionJobs?: Array<{
    id: string;
    lineItemId: string | null;
    quantity: number | null;
  }>;
  productionContext?: {
    primaryPrinterName: string | null;
    printerNames: string[];
    finishingRequirements: string[];
    lamination: string | null;
    registrationMarks: string[];
    productionNotes: string[];
    completedAt: string | null;
  };
}

export interface FulfillmentDetail extends FulfillmentQueueRow {
  shipmentTracking?: import("@shared/shipmentTracking").OrderShipmentTrackingSummary | null;
  fulfillmentMethod?: "pickup" | "ship" | "deliver";
  administrativeCorrection?: AdministrativeCorrectionPreview;
  permissions?: {
    canRevertStatus: boolean;
    revertPermission: string;
    canReverseTerminalFulfillment?: boolean;
    canEditHistoryNotes?: boolean;
    canConfirmPhysicalReadiness?: boolean;
    canCompleteProductionOverride?: boolean;
    canEditPickupDate?: boolean;
  };
  billingAutomation?: {
    status: string;
    policy: string;
    trigger: string;
    invoice?: {
      id: string;
      invoiceNumber: number;
      status: string;
      totalCents?: number | null;
    } | null;
    message: string;
    code?: string;
  } | null;
  customer: {
    name: string;
    email: string | null;
    phone: string | null;
  };
  lineItems: Array<{
    id: string;
    stock?: import("@shared/fulfillmentReadiness").FulfillmentStockAvailability;
    productName: string | null;
    description: string | null;
    productType: string | null;
    quantity: number | null;
    size: string | null;
    materialName: string | null;
    optionSummary: string[];
    finishing: {
      requirements: string[];
      lamination: string | null;
    };
    production: {
      jobId: string | null;
      activeOwnerJobId?: string | null;
      activeOwnerStatus?: string | null;
      stationKey: string | null;
      stationLabel: string | null;
      status: string | null;
      completedAt: string | null;
      eligible: boolean;
      label: string;
      productionRequired: boolean;
      orderedQuantity: number;
      productionCompleteQuantity: number;
      fulfilledQuantity: number;
      administrativelyReconciledQuantity?: number;
      eligibleQuantity: number;
      blockedQuantity: number;
      shippedQuantity: number;
      pickedUpQuantity: number;
      readyWaitingQuantity: number;
      availableForAllocationQuantity: number;
      notReadyQuantity: number;
      remainingQuantity: number;
    };
    artwork: Array<{
      id: string;
      fileRecordId: string | null;
      productionQuantity?: number | null;
      productionGroupId?: string | null;
      fileName: string;
      fileUrl: string | null;
      originalUrl: string | null;
      downloadUrl: string | null;
      previewUrl: string | null;
      thumbUrl: string | null;
      thumbnailUrl: string | null;
      thumbKey: string | null;
      previewKey: string | null;
      objectPath: string | null;
      mimeType: string | null;
      side: string | null;
      role: string | null;
      source: "canonical" | "order_attachment" | "line_item_file" | "asset";
      previewStatus?: string | null;
      previewError?: string | null;
      thumbnailStatus?: "ready" | "pending" | "failed" | null;
      sizeBytes?: number | null;
    }>;
    checklist: {
      id: string;
      checked: boolean;
      fulfilledQuantity: number;
      checkedByUserId: string | null;
      checkedAt: string | null;
      notes: string | null;
    };
  }>;
  checklistComplete: boolean;
  checklistSummary: {
    total: number;
    checked: number;
    unchecked: number;
  };
  productionSummary: Array<{
    id: string;
    lineItemId: string | null;
    stationKey: string;
    stepKey: string;
    status: string;
    completedAt: string | null;
    assignedPrinterName: string | null;
  }>;
  pickupTicket: {
    id: string;
    status: string;
    readyAt: string | null;
    pickedUpAt: string | null;
    stagingLocation: string | null;
    pickupNotes: string | null;
    contactName: string | null;
    contactEmail: string | null;
    contactPhone: string | null;
  } | null;
  pickupTravelers?: PickupTravelerHistoryEntry[];
  operationalPickupDate?: string;
  pickupHandoffs: Array<Partial<PickupReversalHistory> & {
    id: string;
    handedOffAt: string;
    recordedAt: string;
    recordedDate: string;
    effectivePickupDate: string;
    dateAdjustments: Array<{ previousEffectiveDate: string; newEffectiveDate: string; editedAt: string; actorName: string | null }>;
    handedOffByUserId: string | null;
    handedOffByName: string | null;
    notes: string | null;
    historyNote?: FulfillmentHistoryNote | null;
    items: Array<{ orderLineItemId: string; quantity: number; productName: string | null; description: string | null }>;
  }>;
  shipments: Array<{
    id: string;
    shipmentReference: string | null;
    status: string;
    scope: "SINGLE_ORDER" | "MULTI_ORDER";
    orderCount: number;
    carrier: string | null;
    serviceLevel: string | null;
    trackingNumber: string | null;
    shippedAt: string | null;
    updatedAt: string | null;
    packages: Array<{ id: string; ordinal: number; packageReference: string }>;
    allocations: Array<{ id: string; orderLineItemId: string; quantity: number; packageId: string | null }>;
  }>;
  events: Array<{
    id: string;
    entityType: string;
    entityId: string;
    eventType: string;
    actorUserId: string | null;
    actorName: string | null;
    payloadJson: Record<string, any>;
    createdAt: string;
  }>;
}

export interface FulfillmentQueueFilters {
  page?: number;
  pageSize?: number;
  type: FulfillmentQueueTypeFilter;
  status: string;
  overdueOnly: boolean;
  showArchived: boolean;
  search: string;
  printer?: string;
  sortBy?: "orderNumber" | "customer" | "fulfillmentType" | "status" | "dueDate" | "createdAt" | "readyQuantity" | "destination";
  sortDirection?: "asc" | "desc";
}

export interface ShipmentDetail {
  canInitializeAllocations?: boolean;
  autoConfirmLabelPurchases?: boolean;
  labelState?: import("@shared/shipmentTracking").StaffShipmentProgress["labelState"];
  repackSourceId?: string | null;
  reversal?: { originalShipmentId: string; replacementShipmentId: string; reversedAt: string; reversedBy: string | null } | null;
  trackingPackages?: import('@shared/shipmentTracking').ShipmentTrackingPackage[];
  id: string;
  shipmentReference: string | null;
  status: "DRAFT" | "SHIPPED" | "VOIDED";
  scope: "SINGLE_ORDER" | "MULTI_ORDER";
  orderId: string | null;
  primaryOrderId: string | null;
  carrierSelectionRequired?: boolean;
  carrier: string | null;
  serviceLevel: string | null;
  trackingNumber: string | null;
  carrierShipmentId: string | null;
  shipDate: string | null;
  boxCount: number | null;
  packingMode?: "simple_verified_packing" | "advanced_separate_packing";
  weightLbs: string | null;
  dimLengthIn: string | null;
  dimWidthIn: string | null;
  dimHeightIn: string | null;
  internalNotes: string | null;
  shippingContext?: ShipmentShippingContext | null;
  orderingCustomer?: { sender: ShippingParty | null; issue: string | null } | null;
  documentSnapshot?: ShippingDocumentSource | null;
  shippedAt: string | null;
  createdAt: string;
  updatedAt: string;
  orders: Array<{
    shipmentOrderId: string;
    orderId: string;
    orderNumber: string;
    customerName: string | null;
  }>;
  items: Array<{
    id: string;
    orderId: string;
    orderLineItemId: string;
    quantity: number;
    packageId: string | null;
  }>;
  lineAvailability?: Array<{
    orderLineItemId: string;
    stock?: import("@shared/fulfillmentReadiness").FulfillmentStockAvailability;
    orderedQuantity: number;
    readyQuantity: number;
    shippedQuantity: number;
    remainingQuantity: number;
    reservedHere: number;
    reservedElsewhere: number;
  }>;
  packages: Array<{
    id: string;
    ordinal: number;
    packageReference: string;
    manualTrackingCarrier?: import('@shared/shipmentTracking').TrackingCarrier | null;
    manualTrackingNumber?: string | null;
    weightLbs: string | null;
    dimLengthIn: string | null;
    dimWidthIn: string | null;
    dimHeightIn: string | null;
    upsPackagingType: '02' | '21';
    notes: string | null;
  }>;
}

export interface FulfillmentApiError {
  code?: string;
  message: string;
  status?: number;
  payload?: unknown;
}

interface ApiEnvelope<T> {
  success: boolean;
  data?: T;
  message?: string;
  code?: string;
}

class ApiError extends Error implements FulfillmentApiError {
  code?: string;
  status?: number;
  payload?: unknown;

  constructor(message: string, options?: { code?: string; status?: number; payload?: unknown }) {
    super(message);
    this.name = "ApiError";
    this.code = options?.code;
    this.status = options?.status;
    this.payload = options?.payload;
  }
}

export async function apiCall<T>(
  path: string,
  init?: RequestInit,
): Promise<T> {
  const { headers: customHeaders, credentials = "include", ...requestInit } = init ?? {};
  const headers = new Headers({ "Content-Type": "application/json" });
  new Headers(customHeaders).forEach((value, name) => headers.set(name, value));
  const response = await fetch(getApiUrl(path), {
    ...requestInit,
    credentials,
    headers,
  });

  let payload: any = null;
  const contentType = response.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    payload = await response.json().catch(() => null);
  } else {
    const text = await response.text().catch(() => "");
    payload = text ? { message: text } : null;
  }

  const envelope = payload as ApiEnvelope<T> | null;

  if (!response.ok) {
    throw new ApiError(
      envelope?.message || `Request failed (${response.status})`,
      { code: envelope?.code, status: response.status, payload },
    );
  }

  if (envelope && envelope.success === false) {
    throw new ApiError(envelope.message || "Request failed", {
      code: envelope.code,
      status: response.status,
      payload,
    });
  }

  if (envelope && "data" in envelope) {
    return envelope.data as T;
  }

  return payload as T;
}

export function toFulfillmentError(error: unknown): FulfillmentApiError {
  if (error instanceof ApiError) {
    return {
      code: error.code,
      message: error.message,
      status: error.status,
      payload: error.payload,
    };
  }
  if (error instanceof Error) return { message: error.message };
  return { message: "Unknown error" };
}

export function useFulfillmentQueueQuery(filters: FulfillmentQueueFilters) {
  return useQuery({
    queryKey: ["fulfillment", "queue", filters],
    queryFn: async () => {
      const params = new URLSearchParams();
      params.set("type", filters.type);
      params.set("status", filters.status);
      params.set("overdueOnly", String(filters.overdueOnly));
      params.set("showArchived", String(filters.showArchived));
      params.set("search", filters.search);
      params.set("printer", filters.printer ?? "all");
      params.set("sortBy", filters.sortBy ?? "createdAt");
      params.set("sortDirection", filters.sortDirection ?? "asc");
      params.set("page", String(filters.page ?? 1));
      params.set("pageSize", String(filters.pageSize ?? 200));

      return apiCall<{ rows: FulfillmentQueueRow[]; total: number }>(`/api/fulfillment/queue?${params.toString()}`);
    },
    staleTime: 30_000,
  });
}

export function invalidateFulfillment(queryClient: ReturnType<typeof useQueryClient>, orderId?: string) {
  queryClient.invalidateQueries({ queryKey: ["fulfillment", "queue"] });
  queryClient.invalidateQueries({ queryKey: orderId ? ["fulfillment", "order", orderId] : ["fulfillment", "order"] });
  queryClient.invalidateQueries({ queryKey: orderId ? ["orders", "detail", orderId] : ["orders", "detail"] });
  queryClient.invalidateQueries({ queryKey: orderId ? ["orders", "timeline", orderId] : ["orders", "timeline"] });
  queryClient.invalidateQueries({ queryKey: ["orders", "list"] });
  queryClient.invalidateQueries({ queryKey: ["fulfillment", "shipping-document"] });
  queryClient.invalidateQueries({ queryKey: ["dashboardSummary"] });
  queryClient.invalidateQueries({ queryKey: ["/api/operational-summary"] });
  queryClient.invalidateQueries({ queryKey: ["invoices"] });
  queryClient.invalidateQueries({ predicate: query => query.queryKey.some(key => typeof key === 'string' && key.includes('production')) });
}

export function useFulfillmentOrderDetailQuery(orderId: string | undefined) {
  return useQuery({
    queryKey: ["fulfillment", "order", orderId],
    queryFn: () => apiCall<FulfillmentDetail>(`/api/fulfillment/orders/${orderId}`),
    enabled: !!orderId,
  });
}

export function useChangeFulfillmentMethodMutation(orderId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (method: "pickup" | "deliver" | "ship") =>
      apiCall<{ orderId: string; fulfillmentMethod: string; voidedDraftIds: string[]; shippingCents: number }>(
        `/api/fulfillment/orders/${orderId}/change-method`,
        { method: "POST", body: JSON.stringify({ method }) },
      ),
    onSuccess: () => invalidateFulfillment(queryClient, orderId),
  });
}
export function useMarkFulfillmentReadyMutation(orderId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => apiCall<FulfillmentDetail>(`/api/fulfillment/orders/${orderId}/ready`, { method: "POST" }),
    onSuccess: () => invalidateFulfillment(queryClient, orderId),
  });
}

export type FulfillmentReadyQuantityAdjustment = {
  items: Array<{ orderLineItemId: string; quantityDelta: number }>;
  reason: string;
  expectedReadyByLine?: Record<string, number>;
  /** UUID retained for the exact reviewed request, including ambiguous retries.
   * HTTP keys require a complete expectedReadyByLine map. */
  clientRequestId?: string;
};

export function useAdjustFulfillmentReadyQuantitiesMutation(orderId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (payload: FulfillmentReadyQuantityAdjustment) =>
      apiCall<FulfillmentDetail>(`/api/fulfillment/orders/${orderId}/ready-quantities`, {
        method: "POST",
        body: JSON.stringify(payload),
      }),
    onSuccess: () => invalidateFulfillment(queryClient, orderId),
  });
}

export function useCompleteProductionFromFulfillmentMutation(orderId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (payload: { lineItemId: string; jobId: string; quantity: number; clientRequestId: string }) =>
      apiCall<FulfillmentDetail>(`/api/fulfillment/orders/${orderId}/lines/${payload.lineItemId}/complete-production`, {
        method: "POST",
        body: JSON.stringify({ jobId: payload.jobId, quantity: payload.quantity, clientRequestId: payload.clientRequestId }),
      }),
    onSuccess: (detail) => {
      queryClient.setQueryData(["fulfillment", "order", orderId], detail);
      invalidateFulfillment(queryClient, orderId);
      queryClient.invalidateQueries({ queryKey: ["fulfillment", "shipment"] });
      queryClient.invalidateQueries({ queryKey: ["/api/production/jobs"] });
      queryClient.invalidateQueries({ queryKey: ["/api/production/jobs/recently-completed"] });
    },
  });
}

export function useMarkOrderReadyForPickupMutation(orderId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (payload?: {
      stagingLocation?: string | null;
      pickupNotes?: string | null;
      contactName?: string | null;
      contactEmail?: string | null;
      contactPhone?: string | null;
    }) => apiCall<FulfillmentDetail>(`/api/fulfillment/orders/${orderId}/ready-for-pickup`, {
      method: "POST",
      body: JSON.stringify(payload ?? {}),
    }),
    onSuccess: () => invalidateFulfillment(queryClient, orderId),
  });
}

export function useUpdatePickupHistoryNoteMutation(orderId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ handoffId, note }: { handoffId: string; note: string }) => apiCall<{ pickupHandoffId: string }>(
      `/api/fulfillment/orders/${orderId}/pickup-handoffs/${handoffId}/note`,
      { method: "PUT", body: JSON.stringify({ note }) },
    ),
    onSuccess: () => invalidateFulfillment(queryClient, orderId),
  });
}

export function useUpdatePickupDetailsMutation(orderId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ handoffId, effectivePickupDate, note }: { handoffId: string; effectivePickupDate?: string; note?: string }) =>
      apiCall<{ pickupHandoffId: string }>(`/api/fulfillment/orders/${orderId}/pickup-handoffs/${handoffId}/details`, {
        method: "PATCH", body: JSON.stringify({ ...(effectivePickupDate === undefined ? {} : { effectivePickupDate }), ...(note === undefined ? {} : { note }) }),
      }),
    onSuccess: () => invalidateFulfillment(queryClient, orderId),
  });
}

export function useAddFulfillmentNoteMutation(orderId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (note: string) => apiCall<{ orderId: string }>(`/api/fulfillment/orders/${orderId}/note`, {
      method: "POST",
      body: JSON.stringify({ note }),
    }),
    onSuccess: () => invalidateFulfillment(queryClient, orderId),
  });
}

export function useReopenAdministrativeFulfillmentMutation(orderId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (payload: { expectedState: string; clientRequestId: string; reason: string; items: Array<{ orderLineItemId: string; quantity: number }> }) =>
      apiCall(`/api/fulfillment/orders/${orderId}/reopen-administrative`, { method: 'POST', body: JSON.stringify(payload) }),
    onSuccess: () => invalidateFulfillment(queryClient, orderId),
  });
}

export function useUnreadyFulfillmentOrderMutation(orderId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (payload: { reason: string }) => apiCall<FulfillmentDetail>(`/api/fulfillment/orders/${orderId}/unready`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
    onSuccess: () => invalidateFulfillment(queryClient, orderId),
  });
}

export function useUpdateFulfillmentChecklistItemMutation(orderId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (payload: { lineItemId: string; checked: boolean; fulfilledQuantity?: number; notes?: string | null }) =>
      apiCall<FulfillmentDetail>(`/api/fulfillment/orders/${orderId}/checklist/${payload.lineItemId}`, {
        method: "PATCH",
        body: JSON.stringify({ checked: payload.checked, fulfilledQuantity: payload.fulfilledQuantity, notes: payload.notes ?? null }),
      }),
    onSuccess: () => invalidateFulfillment(queryClient, orderId),
  });
}

export function useCreateShipmentMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (payload: {
      scope: "SINGLE_ORDER" | "MULTI_ORDER";
      orderIds: string[];
      primaryOrderId?: string;
    }) => apiCall<{ shipmentId: string; shipment: ShipmentDetail }>("/api/fulfillment/shipments", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
    onSuccess: () => {
      invalidateFulfillment(queryClient);
    },
  });
}

export function useShipmentDetailQuery(shipmentId: string | undefined) {
  return useQuery({
    queryKey: ["fulfillment", "shipment", shipmentId],
    queryFn: () => apiCall<ShipmentDetail>(`/api/fulfillment/shipments/${shipmentId}`),
    enabled: !!shipmentId,
  });
}

export function useShippingDocumentSourceQuery(shipmentId: string | undefined, documentType: ShippingDocumentType = "packing_slip") {
  return useQuery({
    queryKey: ["fulfillment", "shipping-document", shipmentId, documentType],
    queryFn: () => apiCall<ShippingDocumentSource>(`/api/fulfillment/shipments/${shipmentId}/documents/${documentType}`),
    enabled: !!shipmentId,
    retry: false,
  });
}

export function useUpdateShipmentMutation(shipmentId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (payload: {
      expectedUpdatedAt?: string;
      clientRequestId?: string;
      initializeAllocations?: true;
      carrier?: string | null;
      serviceLevel?: string | null;
      trackingNumber?: string | null;
      shipDate?: string | null;
      boxCount?: number | null;
      weight?: number | null;
      dims?: { length?: number | null; width?: number | null; height?: number | null };
      internalNotes?: string | null;
      shippingContext?: ShipmentShippingContext;
      shipmentItems?: Array<{ orderId: string; orderLineItemId: string; quantity: number; packageId?: string | null }>;
      packages?: Array<{ id: string; upsPackagingType?: '02' | '21'; weightLbs?: number | null; dims?: { length?: number | null; width?: number | null; height?: number | null }; notes?: string | null }>;
    }) => apiCall<ShipmentDetail>(`/api/fulfillment/shipments/${shipmentId}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
    onSuccess: (saved) => {
      queryClient.setQueryData<ShipmentDetail>(["fulfillment", "shipment", shipmentId], previous => {
        if (previous && Date.parse(previous.updatedAt) > Date.parse(saved.updatedAt)) return previous;
        return { ...previous, ...saved };
      });
      queryClient.invalidateQueries({ queryKey: ["fulfillment", "shipment", shipmentId] });
      invalidateFulfillment(queryClient);
    },
  });
}

export function getFulfillmentOrderDetail(orderId: string) {
  return apiCall<FulfillmentDetail>(`/api/fulfillment/orders/${orderId}`);
}

export function useCreateShipmentPackageMutation(shipmentId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (payload?: { weightLbs?: number | null; dims?: { length?: number | null; width?: number | null; height?: number | null };
      upsPackagingType?: '02' | '21'; notes?: string | null; allocateReady?: boolean; expectedUpdatedAt?: string }) =>
      apiCall<ShipmentDetail["packages"][number] & { shipmentUpdatedAt: string }>(
        `/api/fulfillment/shipments/${shipmentId}/packages`, { method: "POST", body: JSON.stringify(payload ?? {}) }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["fulfillment", "shipment", shipmentId] });
      invalidateFulfillment(queryClient);
    },
  });
}

export function useMarkShippedMutation(shipmentId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => apiCall<ShipmentDetail>(`/api/fulfillment/shipments/${shipmentId}/mark-shipped`, {
      method: "POST",
    }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["fulfillment", "shipment", shipmentId] });
      invalidateFulfillment(queryClient);
    },
  });
}

export function getCurrentOrderDestination(shipmentId: string) {
  return apiCall<{ orderId: string; destination: ShippingParty }>(
    '/api/fulfillment/shipments/' + encodeURIComponent(shipmentId) + '/current-order-destination',
  );
}

export function useVoidShipmentMutation(shipmentId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => apiCall<ShipmentDetail>(`/api/fulfillment/shipments/${shipmentId}/void`, {
      method: "POST",
    }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["fulfillment", "shipment", shipmentId] });
      invalidateFulfillment(queryClient);
    },
  });
}

export function useShipmentRepackAvailability(shipmentId: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: ['fulfillment', 'shipment-repack', shipmentId], enabled: Boolean(shipmentId && enabled), retry: false,
    queryFn: () => apiCall<{ eligible: boolean; blocker?: string; replacementShipmentId?: string; packageCount?: number; quantity?: number }>(
      `/api/fulfillment/shipments/${shipmentId}/reopen-for-shipping`,
    ),
  });
}

export function useReopenShipmentForShipping(shipmentId: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (reason: string) => apiCall<{ replacementShipmentId: string; replayed: boolean }>(
      `/api/fulfillment/shipments/${shipmentId}/reopen-for-shipping`, {
        method: 'POST', body: JSON.stringify({ reason, confirmedNotHandedToCarrier: true }),
      },
    ),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['fulfillment', 'shipment', shipmentId] });
      void queryClient.invalidateQueries({ queryKey: ['fulfillment', 'shipment-repack', shipmentId] });
      void queryClient.invalidateQueries({ queryKey: ['fulfillment', 'bulk-context'] });
      invalidateFulfillment(queryClient);
    },
  });
}

export function useReverseTerminalFulfillmentMutation(orderId?: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (payload: {
      sourceType: "SHIPMENT" | "PICKUP_HANDOFF";
      sourceId: string;
      items: Array<{ orderLineItemId: string; quantity: number }>;
      reason: string;
      clientRequestId: string;
    }) => apiCall<any>(
      payload.sourceType === "SHIPMENT"
        ? `/api/fulfillment/shipments/${payload.sourceId}/reverse`
        : `/api/fulfillment/pickup/handoffs/${payload.sourceId}/reverse`,
      {
        method: "POST",
        headers: { "Idempotency-Key": payload.clientRequestId },
        body: JSON.stringify({ items: payload.items, reason: payload.reason, clientRequestId: payload.clientRequestId }),
      },
    ),
    onSuccess: () => invalidateFulfillment(queryClient, orderId),
  });
}

export function useCreatePickupTicketMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (orderId: string) => apiCall<{ id: string; orderId: string; status: string }>(`/api/fulfillment/pickup/${orderId}`, {
      method: "POST",
    }),
    onSuccess: () => {
      invalidateFulfillment(queryClient);
    },
  });
}

export function useMarkPickupReadyMutation(orderId?: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (payload: {
      ticketId: string;
      stagingLocation?: string | null;
      pickupNotes?: string | null;
      contactName?: string | null;
      contactEmail?: string | null;
      contactPhone?: string | null;
    }) => apiCall<any>(`/api/fulfillment/pickup/${payload.ticketId}/ready`, {
      method: "POST",
      body: JSON.stringify({
        stagingLocation: payload.stagingLocation,
        pickupNotes: payload.pickupNotes,
        contactName: payload.contactName,
        contactEmail: payload.contactEmail,
        contactPhone: payload.contactPhone,
      }),
    }),
    onSuccess: () => invalidateFulfillment(queryClient, orderId),
  });
}

export function useMarkPickupPickedUpMutation(ticketId: string, orderId?: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => apiCall<any>(`/api/fulfillment/pickup/${ticketId}/picked-up`, { method: "POST" }),
    onSuccess: () => invalidateFulfillment(queryClient, orderId),
  });
}

export function useRecordPickupHandoffMutation(orderId?: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (payload: { ticketId: string; travelerJobIds?: string[]; items: Array<{ orderLineItemId: string; quantity: number }>; notes?: string | null; effectivePickupDate?: string; clientRequestId?: string }) => apiCall<any>(`/api/fulfillment/pickup/${payload.ticketId}/handoffs`, {
      method: "POST",
      headers: payload.clientRequestId ? { "Idempotency-Key": payload.clientRequestId } : undefined,
      body: JSON.stringify({ items: payload.items, notes: payload.notes, effectivePickupDate: payload.effectivePickupDate, clientRequestId: payload.clientRequestId, ...(payload.travelerJobIds?.length ? { travelerJobIds: payload.travelerJobIds } : {}) }),
    }),
    onSuccess: () => invalidateFulfillment(queryClient, orderId),
  });
}

export async function getOrderShipments(orderId: string) {
  return apiCall<Array<{ id: string; status: string; updatedAt?: string }>>(`/api/orders/${orderId}/shipments`);
}

export async function getOrderLineItems(orderId: string) {
  return getOrderDetails(orderId)
    .then((order: any) => Array.isArray(order?.lineItems) ? order.lineItems : []);
}

export async function getOrderDetails(orderId: string) {
  return apiCall<any>(`/api/orders/${orderId}`);
}
