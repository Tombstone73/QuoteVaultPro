import type { OrderCreditHold } from "@shared/orderCreditHold";
import type { OrderDeadlineState } from "@shared/orderDeadline";
import type { OrderInvoiceStateSummary } from "@shared/orderInvoiceState";
import type { LineItemProofSummary, OrderProofCounts, OrderProofStatus } from "@shared/orderProofStatus";

/**
 * Query key for single order detail
 * Pattern: ["orders", "detail", orderId]
 */
export const orderDetailQueryKey = (orderId: string) =>
  ["orders", "detail", orderId] as const;

export type Order = {
  shipmentTracking?: import("@shared/shipmentTracking").OrderShipmentTrackingSummary | null;
  redoRootOrderId?: string | null;
  redoSourceOrderId?: string | null;
  redoReason?: string | null;
  redoExplanation?: string | null;
  redoDisposition?: string | null;
  redoOriginal?: import("@shared/orderRedo").RedoOrderReference | null;
  redoSource?: import("@shared/orderRedo").RedoOrderReference | null;
  relatedRedos?: import("@shared/orderRedo").RedoOrderReference[];
  id: string;
  organizationId?: string;
  orderNumber: string;
  quoteId: string | null;
  sourceQuoteNumber: number | null;
  customerId: string;
  contactId: string | null;
  status: string;
  state?: string | null;
  statusPillId?: string | null;
  statusPillValue?: string | null;
  workflowStatusId?: string | null;
  canonicalState?: "new" | "active" | "ready" | "completed" | "canceled" | "on_hold" | string | null;
  // Billing readiness (persisted)
  billingStatus?: "not_ready" | "ready" | "billed" | string;
  billingReadyAt?: string | null;
  billingReadyPolicy?: "all_line_items_done" | "manual" | "none" | null;
  billingReadyOverride?: boolean;
  billingReadyOverrideNote?: string | null;
  billingReadyOverrideAt?: string | null;
  priority: string;
  deadlineJson?: OrderDeadlineState | null;
  dueDate: string | null;
  promisedDate: string | null;
  subtotal: string;
  tax: string;
  taxRate?: string | null;
  taxAmount?: string | null;
  taxableSubtotal?: string | null;
  taxOverrideMode?: "auto" | "exempt" | "rate" | string | null;
  taxRateOverride?: string | number | null;
  taxOverrideReason?: string | null;
  total: string;
  discount: string;
  shippingCents: number;
  notesInternal: string | null;
  fulfillmentStatus: "pending" | "packed" | "shipped" | "delivered" | null;
  shippingAddress: any;
  packingSlipHtml: string | null;
  createdByUserId: string;
  createdAt: string;
  updatedAt: string;
  canceledAt?: string | null;
  canceledByUserId?: string | null;
  cancellationReason?: string | null;
  cancellationNotes?: string | null;
  label?: string | null; // Job label
  poNumber?: string | null; // PO number
};

export type OrderLineItem = {
  printerAssignment?: import("@shared/orderLinePrinter").OrderLinePrinterView | null;
  id: string;
  orderId: string;
  quoteLineItemId: string | null;
  productId: string;
  productVariantId: string | null;
  description: string;
  width: string | null;
  height: string | null;
  quantity: number;
  sqft: string | null;
  unitPrice: string;
  totalPrice: string;
  taxAmount?: string | null;
  isTaxableSnapshot?: boolean | null;
  taxabilityOverride?: boolean | null;
  baseCalculatedUnitPriceCents?: number;
  baseCalculatedTotalCents?: number;
  effectiveUnitPriceCents?: number;
  effectiveTotalCents?: number;
  priceOverrideMode?: string | null;
  priceOverrideValueCents?: number | null;
  priceOverrideValuePercent?: number | null;
  hasPriceOverride?: boolean;
  overridePriceCents?: number | null;
  status: string;
  workflowState?: string;
  designStatus?: "needs_design" | "in_design" | "design_complete" | "bypassed" | null;
  requiresDesign?: boolean;
  requiresPrepress?: boolean;
  requiresProofApproval?: boolean;
  approvedProofVersionId?: string | null;
  nestingConfigSnapshot: any;
  specsJson?: any;
  createdAt: string;
  updatedAt: string;
  sortOrder: number;
  proofSummary?: LineItemProofSummary;
};

export type OrderWithRelations = Order & {
  invoiceSummary?: OrderRow["invoiceSummary"];
  displayNumber?: string | null;
  numberCore?: number | null;
  creditHold?: OrderCreditHold;
  productionSummary?: OrderRow["productionSummary"];
  paymentSummary?: import('@shared/orderPaymentSummary').OrderPaymentSummary;
  customer: any;
  contact?: any;
  quote?: any;
  createdByUser: any;
  proofStatus?: OrderProofStatus;
  proofStatusLabel?: string;
  proofActionRequired?: boolean;
  proofCounts?: OrderProofCounts;
  proofLineItemId?: string | null;
  lineItems: (OrderLineItem & {
    pbv2SnapshotJson?: Record<string, unknown> | null;
    pbv2TreeVersionId?: string | null;
    pricedAt?: string | null;
    product: any;
    productVariant?: any;
    lineNumber?: number;
    activeOwnerJobId?: string | null;
    activeOwnerStationKey?: string | null;
    activeOwnerStepKey?: string | null;
    activeOwnerStatus?: string | null;
  })[];
};

// Order row for list views (matches Quotes pattern)
export type OrderRow = Order & {
  creditHold?: OrderCreditHold;
  customer: any;
  contact?: any;
  lineItemsCount?: number;
  proofStatus?: OrderProofStatus;
  proofStatusLabel?: string;
  proofActionRequired?: boolean;
  proofCounts?: OrderProofCounts;
  proofLineItemId?: string | null;
  productionSummary?: {
    requiredCount: number;
    handedOffCount: number;
    pendingHandoffCount: number;
    inProductionCount: number;
    completeCount: number;
    status: "none" | "clear" | "needs_handoff" | "partial" | "in_production" | "complete";
    printerNames?: string[];
    stationKeys?: string[];
    stationLabel?: string;
  };
  listLabel?: string | null; // List-only note (always editable)
  previewThumbnails?: string[]; // GCS thumbnail keys
  thumbsCount?: number; // Total attachment count
  previewThumbnailUrl?: string | null; // Signed URL for list preview image thumbnail
  previewThumbnailUrls?: string[]; // Up to 3 preview thumbnails for list row
  previewThumbnailCount?: number; // Total available items count for +N indicator
  previewImageUrl?: string | null; // Back-compat: older field name
  attachmentsSummary?: {
    totalCount: number;
    previews: Array<{
      id: string;
      fileRecordId?: string | null;
      orderLineItemId?: string | null;
      filename: string;
      mimeType?: string | null;
      thumbnailUrl?: string | null;
    }>;
  };
  // TitanOS State Architecture fields
  state?: string;
  statusPillId?: string | null;
  statusPillValue?: string | null;
  statusPillKey?: string | null;
  statusPillColor?: string | null;
  statusPillAssignedAt?: string | Date | null;
  statusPillAssignedByUserId?: string | null;
  /** Legacy persisted field; display paymentSummary instead. */
  paymentStatus?: string;
  paymentSummary?: import('@shared/orderPaymentSummary').OrderPaymentSummary;
  invoiceState?: OrderInvoiceStateSummary;
  invoiceSummary?: {
    invoiceCount: number;
    invoices: Array<{ id: string; invoiceNumber?: number | string | null; displayNumber?: string | null }>;
  };
  invoiceCreationEligibility?: { canCreate: boolean; reason?: string | null };
  routingTarget?: string | null;
};
