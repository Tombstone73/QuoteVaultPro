import type { OrderDeadlineState } from "@shared/orderDeadline";
import type { AdministrativeCorrectionPreview } from '@shared/administrativeFulfillment';
import type { FulfillmentHistoryNote } from "@shared/fulfillmentHistoryNote";
import type { PickupReversalHistory, PickupTravelerHistoryEntry } from "@shared/pickupTravelerProgress";
export type FulfillmentType = 'SHIP' | 'PICKUP';

export type DerivedOrderFulfillmentStatus =
  | 'READY'
  | 'PARTIAL'
  | 'SHIPPED';

export interface QueueRowDto {
  deliveredQuantity?: number;
  pendingDeliveryQuantity?: number;
  dueDate?:string|null;
  deadlineJson?:OrderDeadlineState|null;
  orderId: string;
  orderNumber: string;
  customerName: string;
  fulfillmentType: FulfillmentType;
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
  productionJobs: Array<{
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

export interface FulfillmentDetailDto extends QueueRowDto {
  shipmentTracking?: import("@shared/shipmentTracking").OrderShipmentTrackingSummary | null;
  fulfillmentMethod?: "pickup" | "ship" | "deliver";
  administrativeCorrection?: AdministrativeCorrectionPreview;
  permissions?: {
    canRevertStatus: boolean;
    revertPermission: string;
    canReverseTerminalFulfillment?: boolean;
    canEditHistoryNotes?: boolean;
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
      relationshipId?: string;
      supersedesArtworkId?: string | null;
      sizeBytes?: number | null;
      previewStatus?: 'ready' | 'pending' | 'failed' | null;
      previewError?: string | null;
      thumbnailStatus?: 'ready' | 'pending' | 'failed' | null;
      /** Canonical file identity for authenticated thumbnail/preview access. */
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
      source: 'canonical' | 'order_attachment' | 'line_item_file' | 'asset';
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
  operationalPickupDate: string;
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
    scope: 'SINGLE_ORDER' | 'MULTI_ORDER';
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

export interface PaginationInput {
  page: number;
  pageSize: number;
}

export interface PaginationResult {
  page: number;
  pageSize: number;
  total: number;
}

export class FulfillmentHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string,
  ) {
    super(message);
    this.name = 'FulfillmentHttpError';
  }
}

export interface NotificationAttemptResult {
  notificationId: string;
  status: 'PENDING' | 'SENT' | 'FAILED';
  errorMessage?: string;
}
