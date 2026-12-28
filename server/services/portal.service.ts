import { customLineTitle } from "@shared/lineItemTitle";
import { portalRoleAllows } from '@shared/portalPermissions';
import { unsupportedPbv2AccountPricingFields } from './pricing/pbv2AccountPricing';
import { requirePortalAction, PortalPermissionError, portalAccessRole } from './portalAuthorization';
import { formatOrderDeadline } from "@shared/orderDeadline";
import { confirmGroupedStripePayment, validateGroupedStripePayment } from "./billing/groupedStripePaymentOperations";
import { loadPortalShipments } from './shipmentTrackingService';
import { carrierTrackingUrl, orderShippingProgressLabel, type ShipmentTrackingPackage } from '@shared/shipmentTracking';
import { recoverStripeInvoiceClaims, touchStripeCheckoutActivity, StripeInvoiceClaimError } from "./stripeInvoicePaymentClaims.service";
import { initiateGroupedStripePayment, GroupedStripeInitiationError } from "./groupedStripePaymentInitiation.service";
import { isFinancialPaymentHistory } from "@shared/financialPaymentHistory";
import { getInvoiceCustomerPaymentEligibility, type CustomerPaymentInvoice } from '../lib/invoiceCustomerPaymentEligibility';
import { quoteDisplayUnitPriceCents, quoteFulfillmentLabel, quoteShippingChargeLabel } from "@shared/quoteDocumentPresentation";
import { isInvoiceCustomerVisible } from '../lib/invoiceCustomerRelease';
import { normalizeInvoiceAccountingDisplay } from '@shared/invoiceAccountingDisplay';
import { resolveHistoricalArState } from '@shared/historicalArAuthority';
import { hasEstablishedInvoiceDate, hasFirstApprovalInvoiceDateAnchor } from '@shared/invoicePaymentTerms';
import { invoiceDocumentDatePart } from '../lib/invoiceDocumentDate';

import { scopedStorefrontAccessId, storefrontOrderingBlockedReason } from './portalStorefrontOrdering';
import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import type { Request } from "express";
import { z } from "zod";

import { db } from "../db";
import { recordOperationalDependency, withOperationalEventScope } from './operationalDependencyEvents';
import { stageQuoteApprovalTransition } from './quoteApprovalOperationalDependencies';
import {
  auditLogs,
  companySettings,
  customerContacts,
  customerContactLinks,
  customerPaymentBatches,
  customerPortalAccess,
  customers,
  integrationConnections,
  invoiceLineItems,
  invoices,
  fileRecords,
  lineItemArtwork,
  lineItemProofApprovals,
  lineItemProofVersions,
  proofVersionLineItems,
  orderAttachments,
  orderLineItems,
  orders,
  payments,
  stripePaymentAttempts,
  pickupTickets,
  quoteAttachmentPages,
  quoteAttachments,
  quoteLineItems,
  quoteWorkflowStates,
  quotes,
  shipmentOrders,
  shipments,
} from "@shared/schema";
import {
  computeInvoicePaymentRollup,
} from "@shared/rollups/invoicePaymentRollup";
import { resolveInvoicePdfFinancialSummary } from "@shared/invoiceAccountingDisplay";
import { getPortalFileCategoryLabel, normalizePortalFileCategory } from "@shared/portalFileVisibility";
import { getStripeClient } from "../lib/stripe";
import { captureAndApply as captureAndApplyStripeObservation } from "./stripePaymentReconciliationService";
import { generateInvoicePdfBytes } from "./invoicePdf";
import { hydrateInvoicePdfLineItemsWithArtwork } from "./invoicePdfArtwork";
import { getBillableBundleRoots, getCustomerVisibleBundleLines } from "./lineItemBundles";
import { projectCommercialDocumentLines } from "@shared/commercialDocumentLines";
import { getInvoiceOrderContext } from "./invoiceOrderContext";
import { storage } from "../storage";
import { canonicalOrderOperations } from "./orders/canonicalOrderOperations";
import { resolveOriginalFileAccess } from "../lib/supabaseObjectHelpers";
import type { IssuedProofDocument, IssuedProofLineItem } from "@shared/issuedProofArtwork";
import { issuedProofDocument, loadIssuedProofDetails } from "./issuedProofPresentation";
import { readProofFile } from "./proofFileAccess";
import { buildProofArtifactSummary, INCOMPLETE_PROOF_MESSAGE } from "./proofingService";
import { canonicalProofingOperations } from "./canonicalProofingOperations";
import { recordPortalFollowUpItem } from "./portalFollowUps";
import { resolveDocumentDisplayNumber } from "@shared/documentNumbering";
import { resolvePortalInvoiceIdentity } from "../lib/portalInvoiceIdentity";
import { storageApplicationService } from "./storage/StorageApplicationService";
import type { StagedPortalArtwork } from './portalArtworkSource';
import type { StaffOperationTransaction } from '../operations';
import { ArtworkOriginalAccessError, readArtworkFileForOrganization, resolveArtworkDownloadForOrganization } from "./artwork/ArtworkFileAccessService";
import { resolveStripeRuntimeConfig, type StripeBrowserRuntimeConfig } from "./stripeRuntimeConfig.service";
import { assertStripeAttemptIntent, findStripePaymentAttempt, retireCanceledStripeAttempt, recordStripePaymentAttemptIntent, reserveStripePaymentAttempt, resumeStripePaymentAttemptIntent } from "./stripePaymentAttempt.service";
import { canonicalInvoiceCustomerId } from "./invoiceCustomerProjection";
import { finalizeStripeCustomerPaymentBatch } from "./stripeCustomerPaymentBatchFinalization.service";
import { getCustomerStatement, type CustomerStatement } from "./customerStatement.service";
import { customerStatementPdfFilename, generateCustomerStatementPdfBytes } from "../lib/customerStatementPdf";
import { canExecuteStaffPortalPreviewPayment, PORTAL_PREVIEW_PAYMENT_EXECUTE } from "./staffPortalPreviewService";
import { assertCustomerCheckoutAccess, CUSTOMER_PAYMENT_UNAVAILABLE, getPortalPaymentAvailability } from "./portalPaymentAvailability";

export type PortalSessionDto = {
  userId: string;
  customerId: string;
  customerName: string;
  portalContactName: string | null;
  portalEmail: string | null;
  developerImpersonation: {
    active: true;
    accessId: string;
    contactName: string;
    email: string;
    role: string;
    startedAt: string;
    expiresAt: string;
    returnTo: string;
    readOnly: true;
  } | null;
  staffPreview: {
    active: boolean;
    actorUserId: string;
    canExecutePayments: boolean;
    startedAt: string;
    expiresAt: string;
    returnTo: string;
  } | null;
  accountPricing: { supported: boolean; unsupportedFields: string[] };
  permissions: {
    canViewInvoices: boolean;
    canPayInvoices: boolean;
    canViewOrders: boolean;
    canViewQuotes: boolean;
    canPlaceOrders: boolean;
    orderingBlockedReason: string | null;
    canRespondToQuotes: boolean;
    canRespondToProofs: boolean;
    canUploadFiles: boolean;
    canEditProfile: boolean;
  };
};

export type InvoicePortalDto = {
  paymentEligibility: { payable: boolean; blockedReason: string | null; reasonCode?: string | null };
  id: string;
  invoiceNumber: number;
  displayNumber: string;
  numberCore: number | null;
  status: string;
  issueDate: string | null;
  dueDate: string | null;
  subtotal: number;
  tax: number;
  total: number;
  amountPaid: number;
  amountDue: number;
  currency: string;
  customerPoNumber: string | null;
  jobLabel: string | null;
  orderNumber: string | null;
  pdfAvailable: boolean;
  paymentStatusLabel: string;
};

export type PortalInvoicePaymentDto = {
  id: string;
  amount: number;
  currency: string;
  status: string;
  paidAt: string | null;
  methodLabel: string;
  referenceNumber: string | null;
};

/** The portal reads the exact same A/R projection used by staff statements. */
export type PortalCustomerStatementDto = CustomerStatement;

export type PortalCustomerStatementPdfResult = {
  bytes: Uint8Array;
  filename: string;
};

export type PortalFileDto = {
  id: string;
  displayName: string;
  description: string | null;
  fileTypeLabel: string;
  uploadedAt: string | null;
  fileSize: number | null;
  categoryLabel: string;
  previewAvailable: boolean;
  downloadAvailable: boolean;
  customerUploadReviewStatus: "pending_review" | "accepted" | "rejected" | null;
  customerUploadReviewStatusLabel: string | null;
  customerUploadReviewNote: string | null;
  customerUploadPromotionType: "reference" | "artwork" | null;
  customerUploadPromotionLabel: string | null;
};

export type PortalFileDownloadResult = {
  filename: string;
  mimeType: string;
  bytes?: Buffer;
  objectPath?: string;
  handle?: { kind: 'signed_url' | 'local_path'; value: string };
  sizeBytes?: number | null;
};

export type PortalFileSubmissionResultDto = {
  id: string;
  entityType: "quote" | "order";
  entityId: string;
  displayName: string;
  statusLabel: "Submitted for review";
  message: string;
};

export const PORTAL_FILE_SUBMISSION_MAX_BYTES = 1024 * 1024;
export const PORTAL_FILE_SUBMISSION_MAX_SIZE_LABEL = "1 MB";
export const PORTAL_FILE_SUBMISSION_ACCEPTED_MIME_TYPES = [
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/tiff",
] as const;
export const PORTAL_FILE_SUBMISSION_ACCEPT_ATTRIBUTE = ".pdf,.jpg,.jpeg,.png,.tif,.tiff";

const portalFileSubmissionSchema = z.object({
  fileName: z.string().trim().min(1, "Choose a file to submit.").max(512, "File name is too long."),
  mimeType: z.string().trim().min(1, "File type is required.").max(255),
  dataBase64: z.string().min(1, "File is empty."),
  note: z.string().trim().max(1000, "Note must be 1,000 characters or fewer.").nullable().optional(),
}).strict();

const portalFileExtensionsByMimeType: Record<(typeof PORTAL_FILE_SUBMISSION_ACCEPTED_MIME_TYPES)[number], readonly string[]> = {
  "application/pdf": ["pdf"],
  "image/jpeg": ["jpg", "jpeg"],
  "image/png": ["png"],
  "image/tiff": ["tif", "tiff"],
};

export type PortalDashboardFileDto = PortalFileDto & {
  entityType: "invoice" | "order" | "quote";
  entityId: string;
  sourceLabel: string;
};

export type PortalDashboardActivityDto = {
  id: string;
  type: "invoice" | "quote" | "order" | "file" | "proof";
  label: string;
  body?: string;
  occurredAt: string | null;
  targetType: "invoice" | "quote" | "order" | "file" | "proof";
  targetId: string;
};

export type PortalDashboardDto = {
  summary: {
    openInvoiceCount: number;
    outstandingBalance: number;
    activeOrderCount: number;
    quotesNeedingAction: number;
    proofsAwaitingApproval: number;
  };
  invoices: InvoicePortalDto[];
  quotes: QuotePortalListDto[];
  activeOrders: OrderPortalListDto[];
  proofs: PortalProofDto[];
  recentFiles: PortalDashboardFileDto[];
  recentActivity: PortalDashboardActivityDto[];
};

export type PortalProofStatus =
  | "awaiting_customer"
  | "approved"
  | "rejected"
  | "revision_requested"
  | "cancelled"
  | "superseded"
  | "unavailable"
  | "under_review";

export type PortalProofAction = "approve" | "reject" | "request_revision";

export type PortalProofLineItemSummaryDto = {
  id: string;
  name: string;
  quantity: number;
  dimensions: {
    width: number | null;
    height: number | null;
  };
};

export type PortalProofOrderSummaryDto = {
  id: string;
  orderNumber: string;
  displayNumber: string;
  displayStatus: string;
};

export type PortalProofHistoryItemDto = {
  id: string;
  versionNumber: number;
  displayStatus: string;
  createdAt: string | null;
  respondedAt: string | null;
};

export type PortalProofDto = {
  id: string;
  versionNumber: number;
  status: PortalProofStatus;
  displayStatus: string;
  createdAt: string | null;
  updatedAt: string | null;
  previewAvailable: boolean;
  proofFileAvailable: boolean;
  proofNotes: string | null;
  issuedDocument?: IssuedProofDocument;
  issuedLineItems?: IssuedProofLineItem[];
  lineItemSummary: PortalProofLineItemSummaryDto;
  lineItemSummaries: PortalProofLineItemSummaryDto[];
  packageLineItemCount: number;
  orderSummary: PortalProofOrderSummaryDto;
  customerActionRequired: boolean;
  history?: PortalProofHistoryItemDto[];
};

export type PortalProofActionResultDto = {
  proof: PortalProofDto;
  message: string;
};

export type PortalStripePaymentIntentDto = {
  clientSecret: string;
  paymentId: string | null;
  paymentAttemptId?: string;
  invoiceId: string;
  amount: number;
  currency: string;
  stripeAccountId: string;
};

export type PortalGroupedStripePaymentIntentDto = {
  clientSecret: string;
  paymentBatchId: string;
  invoiceIds: string[];
  allocations: Array<{ invoiceId: string; amountCents: number }>;
  amount: number;
  currency: string;
  stripeAccountId: string;
  stale?: false;
};

export type PortalGroupedStripePaymentIntentResult = PortalGroupedStripePaymentIntentDto | {
  stale: true;
  invoiceIds: string[];
  allocations: Array<{ invoiceId: string; amountCents: number }>;
  amount: number;
  currency: string;
};

export type PortalStripeConfirmDto = {
  allocation: 'posted' | 'held' | 'not_posted' | 'unknown';
  payment: PortalInvoicePaymentDto | null;
  paymentStatus?: string;
  invoice: InvoicePortalDto;
};

export type PortalGroupedStripeConfirmDto = {
  finalized: boolean;
  paymentBatchId: string;
  invoiceIds: string[];
};

export type PortalInvoicePdfResult = {
  bytes: Buffer;
  filename: string;
};

export type OrderPortalLineItemDto = {
  id: string;
  name: string;
  description: string | null;
  quantity: number;
  dimensions: {
    width: number | null;
    height: number | null;
  };
  displayStatus: string;
  proofStatus: string | null;
  fulfillmentStatusLabel: string | null;
};

export type OrderPortalProofSummaryDto = {
  proofRequired: boolean;
  statusLabel: string;
  actionRequired: boolean;
  latestVersionNumber: number | null;
  proofLinkAvailable: boolean;
  requiredCount: number;
  approvedCount: number;
  pendingCount: number;
  revisionRequestedCount: number;
};

export type OrderPortalFulfillmentSummaryDto = {
  trackingPackages?: ShipmentTrackingPackage[];
  methodLabel: string | null;
  statusLabel: string;
  trackingNumber: string | null;
  trackingUrl: string | null;
  shippedAt: string | null;
  pickupReadyAt: string | null;
};

export type OrderPortalInvoiceSummaryDto = {
  invoiceCount: number;
  openInvoiceCount: number;
  paidInvoiceCount: number;
  amountDue: number;
  total: number;
  currency: string;
};

export type OrderPortalListDto = {
  deadlineLabel?:string|null;
  requestedDeadlineLabel?:string|null;
  id: string;
  orderNumber: string;
  displayNumber: string;
  numberCore: number | null;
  jobLabel: string | null;
  customerPoNumber: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  displayStatus: string;
  rawStatus: string | null;
  total: number;
  itemCount: number;
  proofStatusSummary: OrderPortalProofSummaryDto;
  fulfillmentSummary: OrderPortalFulfillmentSummaryDto;
};

export type OrderPortalDetailDto = OrderPortalListDto & {
  lineItems: OrderPortalLineItemDto[];
  invoiceSummary: OrderPortalInvoiceSummaryDto | null;
};

export type QuotePortalLineItemDto = {
  id: string;
  name: string;
  description: string | null;
  quantity: number;
  dimensions: {
    width: number | null;
    height: number | null;
  };
  unitPrice: number;
  lineTotal: number;
  displayOptions: string[];
};

export type QuotePortalActionsDto = {
  canView: boolean;
  canApprove: boolean;
  canDecline: boolean;
  canRequestRevision: boolean;
  disabledReason: string | null;
};

export type QuotePortalExpirationSummaryDto = {
  expired: boolean;
  expirationLabel: string;
  validUntil: string | null;
};

export type QuotePortalListDto = {
  id: string;
  quoteNumber: number | null;
  displayNumber: string | null;
  numberCore: number | null;
  jobLabel: string | null;
  customerNotes: string | null;
  customerPoNumber: string | null;
  createdAt: string | null;
  validUntil: string | null;
  displayStatus: string;
  total: number;
  itemCount: number;
  customerVisibleActions: QuotePortalActionsDto;
};

export type QuotePortalDetailDto = QuotePortalListDto & {
  subtotal: number;
  tax: number;
  fulfillmentLabel: string;
  shippingLabel: string;
  shipping: number;
  discount: number;
  lineItems: QuotePortalLineItemDto[];
  expirationSummary: QuotePortalExpirationSummaryDto;
};

export type QuotePortalAction = "approve" | "decline" | "request_revision";

export type QuotePortalOrderSummaryDto = {
  id: string;
  orderNumber: string;
  displayNumber: string;
  displayStatus: string;
};

export type QuotePortalActionResultDto = {
  quote: QuotePortalDetailDto;
  order?: QuotePortalOrderSummaryDto;
  message: string;
};

export type PortalQuoteDebugDto = {
  organizationId: string;
  customerId: string;
  beforeCustomerFilterCount: number | null;
  afterCustomerTenantScopeCount: number;
  afterVisibilityFilterCount: number;
  dtoCount: number;
  scopedStatusCounts: Record<string, number>;
  scopedWorkflowStatusCounts: Record<string, number>;
  visibleStatusCounts: Record<string, number>;
  visibleWorkflowStatusCounts: Record<string, number>;
  scopedRows: Array<{ id: string; status: string; workflowStatus: string; visibleInCustomerPortal: boolean; contactId: string | null }>;
  visibleRows: Array<{ id: string; status: string; workflowStatus: string; visibleInCustomerPortal: boolean; contactId: string | null }>;
};

type PortalScope = {
  userId: string | null;
  organizationId: string;
  customerId: string;
  contactId: string | null;
  customer: typeof customers.$inferSelect;
};

export type PortalProfileAddressDto = {
  street1: string | null;
  street2: string | null;
  city: string | null;
  state: string | null;
  postalCode: string | null;
  country: string | null;
};

export type PortalProfileDto = {
  company: {
    name: string;
    phone: string | null;
    email: string | null;
  };
  billingAddress: PortalProfileAddressDto;
  shippingAddress: PortalProfileAddressDto;
  contact: {
    firstName: string;
    lastName: string;
    phone: string | null;
    email: string | null;
    emailEditable: boolean;
    emailEditMessage: string | null;
  } | null;
  latestPortalUpdate: {
    updatedAt: string;
    updatedBy: string | null;
    fieldCount: number;
  } | null;
};

type PortalProfileUpdatePayload = {
  company?: {
    phone?: string | null;
    email?: string | null;
  };
  billingAddress?: Partial<PortalProfileAddressDto>;
  shippingAddress?: Partial<PortalProfileAddressDto>;
  contact?: {
    firstName?: string;
    lastName?: string;
    phone?: string | null;
    email?: string | null;
  };
};

type InvoicePortalRow = CustomerPaymentInvoice & Pick<
  typeof invoices.$inferSelect,
  | "id"
  | "invoiceNumber"
  | "displayNumber"
  | "numberCore"
  | "status"
  | "issueDate"
  | "issuedAt"
  | "dueDate"
  | "subtotal"
  | "tax"
  | "total"
  | "subtotalCents"
  | "taxCents"
  | "totalCents"
  | "currency"
  | "customerPoNumber"
  | "importSource"
  | "importedAt"
  | "isHistorical"
  | "historicalArState"
  | "historicalArSourceBalanceCents"
  | "historicalArApprovedAt"
  | "historicalArApprovedByUserId"
  | "historicalArApprovalEvidence"
>;

type InvoicePortalContextRow = InvoicePortalRow & {
  storedCustomerId?: string | null;
  billingCustomerId?: string | null;
  linkedOrderPoNumber: string | null;
  linkedOrderLabel: string | null;
  linkedOrderNumber: string | null;
  linkedOrderDisplayNumber: string | null;
  linkedOrderNumberCore: number | null;
};

type PaymentRollupRow = Pick<typeof payments.$inferSelect, "id" | "invoiceId" | "status" | "amountCents">;

type PaymentPortalRow = Pick<
  typeof payments.$inferSelect,
  | "id"
  | "invoiceId"
  | "provider"
  | "status"
  | "amountCents"
  | "currency"
  | "method"
  | "metadata"
  | "paidAt"
  | "succeededAt"
  | "appliedAt"
  | "stripePaymentIntentId"
  | "createdAt"
>;

type InvoicePaymentPortalRow = { invoiceVersion?: number } & CustomerPaymentInvoice & Pick<
  typeof invoices.$inferSelect,
  | "id"
  | "invoiceNumber"
  | "displayNumber"
  | "numberCore"
  | "status"
  | "issueDate"
  | "dueDate"
  | "subtotal"
  | "tax"
  | "total"
  | "subtotalCents"
  | "taxCents"
  | "shippingCents"
  | "totalCents"
  | "currency"
  | "orderId"
  | "notesPublic"
  | "terms"
  | "customTerms"
  | "importSource"
  | "importedAt"
  | "isHistorical"
> & { storedCustomerId: string | null; billingCustomerId: string | null };

type OrderPortalRow = Pick<
  typeof orders.$inferSelect,
  | "dueDate"
  | "deadlineJson"
  | "id"
  | "orderNumber"
  | "displayNumber"
  | "numberCore"
  | "label"
  | "poNumber"
  | "createdAt"
  | "updatedAt"
  | "status"
  | "state"
  | "statusPillValue"
  | "total"
  | "fulfillmentStatus"
  | "shippingMethod"
  | "shippedAt"
  | "trackingNumber"
>;

type OrderLineItemPortalRow = Pick<
  typeof orderLineItems.$inferSelect,
  | "id"
  | "orderId"
  | "description"
  | "width"
  | "height"
  | "quantity"
  | "status"
  | "workflowState"
  | "requiresProofApproval"
  | "approvedProofVersionId"
  | "parentLineItemId"
  | "lineItemRole"
  | "childDisplayMode"
>;

type ShipmentPortalRow = Pick<
  typeof shipments.$inferSelect,
  "orderId" | "primaryOrderId" | "status" | "trackingNumber" | "shippedAt" | "carrier"
> & { trackingPackages?: ShipmentTrackingPackage[] };

type PickupTicketPortalRow = Pick<typeof pickupTickets.$inferSelect, "orderId" | "status" | "readyAt" | "pickedUpAt">;

type OrderInvoiceSummaryRow = Pick<
  typeof invoices.$inferSelect,
  "id" | "orderId" | "status" | "totalCents" | "currency"
>;

type QuotePortalRow = Pick<
  typeof quotes.$inferSelect,
  | "id"
  | "organizationId"
  | "customerId"
  | "contactId"
  | "quoteNumber"
  | "displayNumber"
  | "numberCore"
  | "label"
  | "customerNotes"
  | "createdAt"
  | "validUntil"
  | "status"
  | "visibleInCustomerPortal"
  | "shippingMethod"
  | "shippingCents"
  | "discountAmount"
  | "subtotal"
  | "taxAmount"
  | "totalPrice"
  | "convertedToOrderId"
>;

type QuoteLineItemPortalRow = Pick<
  typeof quoteLineItems.$inferSelect,
  "id" | "quoteId" | "specsJson" | "productName" | "description" | "width" | "height" | "quantity" | "linePrice" | "selectedOptions" | "parentLineItemId" | "lineItemRole" | "childDisplayMode"
>;

type QuoteWorkflowPortalRow = Pick<
  typeof quoteWorkflowStates.$inferSelect,
  "quoteId" | "status" | "customerNotes" | "rejectionReason"
>;

type PortalAttachmentRow = {
  id: string;
  fileRecordId: string | null;
  fileName: string;
  originalFilename: string | null;
  mimeType: string | null;
  fileUrl: string | null;
  fileSize: number | null;
  sizeBytes: number | null;
  createdAt: unknown;
  role?: string | null;
  uploadedByUserId?: string | null;
  thumbKey?: string | null;
  previewKey?: string | null;
  thumbnailUrl?: string | null;
  bucket?: string | null;
  customerVisible?: boolean | null;
  portalFileCategory?: string | null;
  portalDisplayName?: string | null;
  portalDescription?: string | null;
  customerUploadReviewStatus?: string | null;
  customerUploadReviewNote?: string | null;
  customerUploadPromotionType?: string | null;
};

/** Ordinary order artwork is exposed only through the portal-scoped wrapper. */
type PortalCanonicalArtworkRow = {
  relationshipId: string;
  fileRecordId: string;
  originalFilename: string | null;
  mimeType: string | null;
  sizeBytes: number | null;
  createdAt: unknown;
  side: "front" | "back" | "both" | "unknown" | "not_applicable";
};

type PortalProofRow = {
  id: string;
  organizationId: string;
  orderId: string;
  orderNumber: string;
  orderDisplayNumber: string | null;
  orderNumberCore: number | null;
  orderStatus: string | null;
  orderState: string | null;
  orderStatusPillValue: string | null;
  fulfillmentStatus: string | null;
  shippingMethod: string | null;
  lineItemId: string;
  requiresPrepress: boolean | null;
  lineItemDescription: string;
  lineItemQuantity: number | null;
  lineItemWidth: unknown;
  lineItemHeight: unknown;
  proofFileId: string;
  versionNumber: number;
  status: string;
  customerMessage: string | null;
  customerVisibleDisclaimer: string | null;
  createdAt: unknown;
  updatedAt: unknown;
  proofFileName: string;
  proofOriginalFilename: string | null;
  proofDescription: string | null;
  proofRelativePath: string | null;
  proofStorageProvider: string | null;
  proofMimeType: string | null;
  proofFileRecordId: string | null;
  proofFileUrl: string | null;
  proofThumbKey: string | null;
  proofPreviewKey: string | null;
  proofThumbnailUrl: string | null;
  proofSizeBytes: number | null;
  respondedAt: unknown;
  decision: string | null;
};


export class PortalAccessError extends Error {
  statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

const ADDRESS_UPDATE_FIELDS = ["street1", "street2", "city", "state", "postalCode", "country"] as const;
const PROFILE_UPDATE_SHAPE = {
  company: new Set(["phone", "email"]),
  billingAddress: new Set(ADDRESS_UPDATE_FIELDS),
  shippingAddress: new Set(ADDRESS_UPDATE_FIELDS),
  contact: new Set(["firstName", "lastName", "phone", "email"]),
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function portalSubmissionError(message: string, statusCode = 400): never {
  throw new PortalAccessError(statusCode, message);
}

function normalizePortalSubmissionFilename(value: string): string {
  const baseName = value.split(/[\\/]+/).pop() ?? "";
  const normalized = baseName
    .normalize("NFKC")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!normalized || normalized === "." || normalized === "..") {
    return portalSubmissionError("File name is invalid.");
  }

  if (normalized.length > 255) {
    return portalSubmissionError("File name is too long.");
  }

  return normalized;
}

function extensionForPortalSubmission(filename: string): string {
  const suffix = filename.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase() ?? "";
  if (!suffix) {
    return portalSubmissionError("File name must include a supported extension.");
  }
  return suffix;
}

function decodePortalSubmissionBase64(dataBase64: string): Buffer {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(dataBase64)) {
    return portalSubmissionError("File content is invalid.");
  }

  const buffer = Buffer.from(dataBase64, "base64");
  if (!buffer.length) {
    return portalSubmissionError("File is empty.");
  }
  if (buffer.length > PORTAL_FILE_SUBMISSION_MAX_BYTES) {
    return portalSubmissionError(`Files must be ${PORTAL_FILE_SUBMISSION_MAX_SIZE_LABEL} or smaller.`, 413);
  }
  if (buffer.toString("base64") !== dataBase64) {
    return portalSubmissionError("File content is invalid.");
  }
  return buffer;
}

export function parsePortalFileSubmissionPayload(payload: unknown): {
  fileName: string;
  mimeType: (typeof PORTAL_FILE_SUBMISSION_ACCEPTED_MIME_TYPES)[number];
  buffer: Buffer;
  note: string | null;
} {
  const parsed = portalFileSubmissionSchema.safeParse(payload);
  if (!parsed.success) {
    return portalSubmissionError(parsed.error.issues[0]?.message || "File submission is invalid.");
  }

  const mimeType = parsed.data.mimeType.toLowerCase();
  if (!(PORTAL_FILE_SUBMISSION_ACCEPTED_MIME_TYPES as readonly string[]).includes(mimeType)) {
    return portalSubmissionError("Use a PDF, JPG, PNG, or TIFF file.");
  }

  const typedMime = mimeType as (typeof PORTAL_FILE_SUBMISSION_ACCEPTED_MIME_TYPES)[number];
  const fileName = normalizePortalSubmissionFilename(parsed.data.fileName);
  const extension = extensionForPortalSubmission(fileName);
  if (!portalFileExtensionsByMimeType[typedMime].includes(extension)) {
    return portalSubmissionError("File name and file type do not match.");
  }

  return {
    fileName,
    mimeType: typedMime,
    buffer: decodePortalSubmissionBase64(parsed.data.dataBase64),
    note: parsed.data.note?.trim() || null,
  };
}

function normalizeEditableText(value: unknown, fieldLabel: string, maxLength: number): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") {
    throw new PortalAccessError(400, `${fieldLabel} must be text.`);
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > maxLength) {
    throw new PortalAccessError(400, `${fieldLabel} is too long.`);
  }
  return trimmed;
}

function normalizeRequiredProfileName(value: unknown, fieldLabel: string): string {
  const text = normalizeEditableText(value, fieldLabel, 100);
  if (!text) {
    throw new PortalAccessError(400, `${fieldLabel} is required.`);
  }
  return text;
}

function normalizeEmail(value: unknown, fieldLabel = "Email"): string | null {
  const email = normalizeEditableText(value, fieldLabel, 255);
  if (!email) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new PortalAccessError(400, `${fieldLabel} must be a valid email address.`);
  }
  return email;
}

function assertAllowedSectionKeys(sectionName: keyof typeof PROFILE_UPDATE_SHAPE, section: Record<string, unknown>) {
  const allowed = PROFILE_UPDATE_SHAPE[sectionName];
  for (const key of Object.keys(section)) {
    if (!allowed.has(key as never)) {
      throw new PortalAccessError(400, `Restricted or unsupported profile field: ${sectionName}.${key}`);
    }
  }
}

export function normalizePortalProfileUpdatePayload(payload: unknown): PortalProfileUpdatePayload {
  if (!isRecord(payload)) {
    throw new PortalAccessError(400, "Profile update payload is required.");
  }

  const allowedTopLevel = new Set(Object.keys(PROFILE_UPDATE_SHAPE));
  for (const key of Object.keys(payload)) {
    if (!allowedTopLevel.has(key)) {
      throw new PortalAccessError(400, `Restricted or unsupported profile field: ${key}`);
    }
  }

  const update: PortalProfileUpdatePayload = {};
  if (payload.company !== undefined) {
    if (!isRecord(payload.company)) throw new PortalAccessError(400, "Company profile data must be an object.");
    assertAllowedSectionKeys("company", payload.company);
    update.company = {};
    if (Object.prototype.hasOwnProperty.call(payload.company, "phone")) {
      update.company.phone = normalizeEditableText(payload.company.phone, "Company phone", 50);
    }
    if (Object.prototype.hasOwnProperty.call(payload.company, "email")) {
      update.company.email = normalizeEmail(payload.company.email, "Company email");
    }
  }

  for (const sectionName of ["billingAddress", "shippingAddress"] as const) {
    const section = payload[sectionName];
    if (section === undefined) continue;
    if (!isRecord(section)) throw new PortalAccessError(400, `${sectionName} must be an object.`);
    assertAllowedSectionKeys(sectionName, section);
    update[sectionName] = {};
    for (const field of ADDRESS_UPDATE_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(section, field)) {
        update[sectionName]![field] = normalizeEditableText(section[field], field, 255);
      }
    }
  }

  if (payload.contact !== undefined) {
    if (!isRecord(payload.contact)) throw new PortalAccessError(400, "Contact profile data must be an object.");
    assertAllowedSectionKeys("contact", payload.contact);
    update.contact = {};
    if (Object.prototype.hasOwnProperty.call(payload.contact, "firstName")) {
      update.contact.firstName = normalizeRequiredProfileName(payload.contact.firstName, "First name");
    }
    if (Object.prototype.hasOwnProperty.call(payload.contact, "lastName")) {
      update.contact.lastName = normalizeRequiredProfileName(payload.contact.lastName, "Last name");
    }
    if (Object.prototype.hasOwnProperty.call(payload.contact, "phone")) {
      update.contact.phone = normalizeEditableText(payload.contact.phone, "Contact phone", 50);
    }
    if (Object.prototype.hasOwnProperty.call(payload.contact, "email")) {
      update.contact.email = normalizeEmail(payload.contact.email, "Contact email");
    }
  }

  return update;
}

const toMoney = (value: unknown): number => {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
};

const centsToMoney = (value: unknown): number => {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n) / 100;
};

const toIso = (value: unknown): string | null => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
};

function getUserId(user: any): string | undefined {
  return user?.claims?.sub ?? user?.id;
}

function getUserName(user: any): string | null {
  const name = `${user?.firstName || ""} ${user?.lastName || ""}`.trim();
  return name || user?.email || null;
}

function normalizeInvoiceStatus(raw: unknown): string {
  const status = String(raw || "").trim().toLowerCase();
  if (status === "billed") return "sent";
  if (status === "voided") return "void";
  return status || "draft";
}

function normalizeStatus(value: unknown): string {
  return String(value || "").trim().toLowerCase();
}

export function mapPortalOrderStatus(params: {
  state?: unknown;
  status?: unknown;
  statusPillValue?: unknown;
  fulfillmentStatus?: unknown;
  shippingMethod?: unknown;
  proofActionRequired?: boolean;
}): string {
  const state = normalizeStatus(params.state);
  const status = normalizeStatus(params.status);
  const pill = normalizeStatus(params.statusPillValue);
  const fulfillmentStatus = normalizeStatus(params.fulfillmentStatus);
  const shippingMethod = normalizeStatus(params.shippingMethod);

  if (state === "canceled" || status === "canceled" || status === "cancelled") return "Canceled";
  if (state === "closed" || status === "completed" || status === "complete") return "Completed";
  if (status === "operationally_complete") return "Completed";
  if (fulfillmentStatus === "delivered") return shippingMethod === "pickup" ? "Completed" : "Delivered";
  if (fulfillmentStatus === "shipped") return "Shipped";
  if (fulfillmentStatus === "packed") return shippingMethod === "pickup" ? "Ready for Pickup" : "Ready to Ship";
  if (params.proofActionRequired) return "Awaiting Proof Approval";
  if (state === "production_complete") return shippingMethod === "pickup" ? "Ready for Pickup" : "Ready to Ship";
  if (status === "on_hold" || pill === "on_hold" || pill === "hold") return "On Hold";
  if (status === "new" || status === "created" || pill === "new") return "Received";
  if (status === "in_production" || pill.includes("production")) return "In Production";
  return "In Progress";
}

export function mapPortalLineItemStatus(params: {
  status?: unknown;
  workflowState?: unknown;
  requiresProofApproval?: boolean;
  approvedProofVersionId?: string | null;
  proofStatuses?: string[];
  fulfillmentStatus?: unknown;
}): string {
  const raw = normalizeStatus(params.workflowState || params.status);
  const proofStatuses = (params.proofStatuses || []).map(normalizeStatus);
  const fulfillmentStatus = normalizeStatus(params.fulfillmentStatus);

  if (raw === "canceled" || raw === "cancelled") return "Canceled";
  if (raw === "on_hold") return "On Hold";
  if (params.requiresProofApproval && !params.approvedProofVersionId) {
    if (proofStatuses.includes("revision_requested") || proofStatuses.includes("rejected")) return "Revision Requested";
    return "Awaiting Proof Approval";
  }
  if (fulfillmentStatus === "shipped" || fulfillmentStatus === "delivered") return "Completed";
  if (raw === "completed" || raw === "complete" || raw === "production_complete") return "Completed";
  if (raw === "new" || raw === "created" || raw === "needs_design") return "Received";
  if (raw === "ready_for_prepress" || raw === "ready_for_production" || raw === "in_production") return "In Production";
  return "In Progress";
}

function isExpired(validUntil: unknown): boolean {
  if (!validUntil) return false;
  const date = validUntil instanceof Date ? validUntil : new Date(String(validUntil));
  return !Number.isNaN(date.getTime()) && date.getTime() < Date.now();
}

export function mapPortalQuoteStatus(params: {
  status?: unknown;
  validUntil?: unknown;
  convertedToOrderId?: unknown;
  workflowStatus?: unknown;
}): string {
  const status = normalizeStatus(params.status || "active");
  const workflowStatus = normalizeStatus(params.workflowStatus);
  if (params.convertedToOrderId) return "Converted to Order";
  if (workflowStatus === "customer_revision_requested" || workflowStatus === "revision_requested" || workflowStatus === "change_requested") {
    return "Revision Requested";
  }
  if (workflowStatus === "customer_approved" || workflowStatus === "staff_approved") return "Accepted";
  if (workflowStatus === "rejected" || workflowStatus === "customer_declined") return "Declined";
  if (status === "canceled" || status === "cancelled" || status === "void") return "Unavailable";
  if (isExpired(params.validUntil)) return "Expired";
  if (status === "accepted" || status === "approved") return "Accepted";
  if (status === "rejected" || status === "declined") return "Declined";
  if (status === "active" || status === "sent" || status === "pending" || status === "pending_approval") return "Ready for Review";
  if (status === "draft") return "Under Review";
  return "Under Review";
}

function buildQuoteExpirationSummary(validUntil: unknown, displayStatus: string): QuotePortalExpirationSummaryDto {
  const validUntilIso = toIso(validUntil);
  const expired = displayStatus === "Expired" || isExpired(validUntil);
  const expirationLabel = !validUntilIso
    ? "No expiration date"
    : expired
      ? `Expired ${formatShortDate(validUntilIso)}`
      : `Valid until ${formatShortDate(validUntilIso)}`;
  return { expired, expirationLabel, validUntil: validUntilIso };
}

function formatShortDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "date unavailable";
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }).format(date);
}

function mapQuoteActions(displayStatus: string): QuotePortalActionsDto {
  if (displayStatus === "Ready for Review") {
    return {
      canView: true,
      canApprove: true,
      canDecline: true,
      canRequestRevision: true,
      disabledReason: null,
    };
  }

  if (displayStatus === "Expired") {
    return {
      canView: true,
      canApprove: false,
      canDecline: true,
      canRequestRevision: true,
      disabledReason: "This quote has expired and cannot be approved.",
    };
  }

  return {
    canView: true,
    canApprove: false,
    canDecline: false,
    canRequestRevision: false,
    disabledReason:
      displayStatus === "Converted to Order"
        ? "This quote has already been converted to an order."
        : displayStatus === "Declined"
          ? "This quote has been declined."
          : displayStatus === "Revision Requested"
            ? "Your revision request has been recorded."
            : "Quote actions are unavailable for this quote.",
  };
}

type PortalQuoteVisibilityInput = {
  status?: unknown;
  workflowStatus?: unknown;
  convertedToOrderId?: unknown;
  visibleInCustomerPortal?: unknown;
};

export function getPortalQuoteVisibilityReason(input: PortalQuoteVisibilityInput): string | null {
  if (input.visibleInCustomerPortal === true) return "quote_visible";
  if (input.visibleInCustomerPortal === false) return null;

  const status = normalizeStatus(input.status);
  const workflowStatus = normalizeStatus(input.workflowStatus);

  if (input.convertedToOrderId) return "converted_history";
  if (status === "pending") return "sent";
  if (workflowStatus === "pending_customer_approval") return "sent";
  if (workflowStatus === "customer_approved") return "customer_approved";
  if (workflowStatus === "customer_revision_requested") return "customer_revision_requested";
  if (workflowStatus === "customer_declined" || workflowStatus === "rejected") {
    return status === "canceled" || status === "cancelled" ? "customer_declined" : null;
  }
  if (status === "active" && workflowStatus !== "staff_approved") return "accepted";
  if (status === "canceled" || status === "cancelled") return "rejected";

  return null;
}

export function isPortalQuoteVisibleToCustomer(input: PortalQuoteVisibilityInput): boolean {
  return getPortalQuoteVisibilityReason(input) !== null;
}

export function isPortalQuoteInCustomerScope(
  input: {
    organizationId?: string | null;
    customerId?: string | null;
  },
  scope: {
    organizationId: string;
    customerId: string;
  },
): boolean {
  return input.organizationId === scope.organizationId && input.customerId === scope.customerId;
}

export function mapPortalProofStatus(raw: unknown): { status: PortalProofStatus; displayStatus: string; customerActionRequired: boolean } {
  const status = normalizeStatus(raw);
  if (status === "awaiting_response" || status === "awaiting_customer") {
    return { status: "awaiting_customer", displayStatus: "Awaiting Your Approval", customerActionRequired: true };
  }
  if (status === "approved") return { status: "approved", displayStatus: "Approved", customerActionRequired: false };
  if (status === "rejected") return { status: "rejected", displayStatus: "Declined", customerActionRequired: false };
  if (status === "revision_requested") return { status: "revision_requested", displayStatus: "Revision Requested", customerActionRequired: false };
  if (status === "cancelled" || status === "canceled") return { status: "cancelled", displayStatus: "Cancelled", customerActionRequired: false };
  if (status === "superseded") return { status: "superseded", displayStatus: "Superseded", customerActionRequired: false };
  if (status === "void") {
    return { status: "unavailable", displayStatus: "Unavailable", customerActionRequired: false };
  }
  return { status: "under_review", displayStatus: "Under Review", customerActionRequired: false };
}

function portalProofActionMessage(action: PortalProofAction, displayStatus: string): string {
  if (displayStatus !== "Awaiting Your Approval") {
    return `This proof is ${displayStatus.toLowerCase()}.`;
  }
  if (action === "approve") return "Proof approved. Thank you.";
  if (action === "reject") return "Proof declined.";
  return "Your revision request has been recorded.";
}

function methodLabel(payment: Pick<PaymentPortalRow, "provider" | "method">): string {
  const provider = String(payment.provider || "").toLowerCase();
  const method = String(payment.method || "").toLowerCase();

  if (provider === "stripe" || method === "credit_card") return "Credit card";
  if (method === "bank_transfer") return "Bank transfer";
  if (method === "ach") return "ACH";
  if (method === "wire") return "Wire";
  if (method === "check") return "Check";
  if (method === "cash") return "Cash";
  return "Other";
}

function mapPayment(payment: PaymentPortalRow): PortalInvoicePaymentDto {
  const metadata = payment.metadata && typeof payment.metadata === "object" ? payment.metadata : {};
  const status = String(payment.status || "pending").toLowerCase();
  const permanentPaymentDate =
    status === "succeeded" || status === "refunded"
      ? payment.paidAt || payment.succeededAt || payment.appliedAt
      : null;

  return {
    id: payment.id,
    amount: centsToMoney(payment.amountCents),
    currency: String(payment.currency || "USD"),
    status,
    paidAt: toIso(permanentPaymentDate),
    methodLabel: methodLabel(payment),
    referenceNumber: typeof (metadata as any).reference === "string" ? String((metadata as any).reference) : null,
  };
}

export function getPortalScope(req: Request): PortalScope {
  const guestScope = (req as any).guestPaymentScope as PortalScope | undefined;
  if (guestScope) return guestScope;
  const userId = getUserId((req as any).user);
  const organizationId = req.organizationId;
  const customerId = (req as any).portalCustomerId;
  const customer = (req as any).portalCustomer;

  if (!userId || !organizationId || !customerId || !customer || customer.organizationId !== organizationId || customer.id !== customerId) {
    throw new PortalAccessError(403, "Portal customer scope is required");
  }

  const contactId = (req as any).portalAccess?.contactId ?? null;

  return { userId, organizationId, customerId, contactId, customer };
}

function requirePortalUserId(scope: PortalScope): string {
  if (scope.userId === null) throw new PortalAccessError(403, "Portal user context is required");
  return scope.userId;
}

function staffPreviewPaymentEvidence(req: Request) {
  const preview = req.staffPortalPreview;
  if (!preview) return null;
  return {
    capability: PORTAL_PREVIEW_PAYMENT_EXECUTE,
    actorUserId: preview.actorUserId,
    customerId: preview.customerId,
    organizationId: preview.organizationId,
    previewStartedAt: preview.startedAt,
  };
}

async function findPortalContactName(scope: PortalScope, email: string | null): Promise<string | null> {
  if (!email) return null;

  const [contact] = await db
    .select({
      firstName: customerContacts.firstName,
      lastName: customerContacts.lastName,
    })
    .from(customerContacts)
    .where(and(eq(customerContacts.customerId, scope.customerId), eq(customerContacts.email, email)))
    .limit(1);

  const fullName = contact ? `${contact.firstName ?? ""} ${contact.lastName ?? ""}`.trim() : "";
  return fullName || null;
}

export async function getPortalSession(req: Request): Promise<PortalSessionDto> {
  const scope = getPortalScope(req);
  const userId = requirePortalUserId(scope);
  const staffPreview = (req as any).staffPortalPreview ?? null;
  const portalEmail = String((req as any).user?.email || scope.customer.email || "").trim() || null;
  const userName = `${(req as any).user?.firstName || ""} ${(req as any).user?.lastName || ""}`.trim();
  const contactName = await findPortalContactName(scope, portalEmail);
  const canExecutePreviewPayments = staffPreview ? await canExecuteStaffPortalPreviewPayment(req) : false;
  const orderingBlockedReason = await storefrontOrderingBlockedReason(req, scope);

  return {
    userId,
    customerId: scope.customerId,
    customerName: scope.customer.companyName,
    portalContactName: contactName || userName || null,
    portalEmail,
    developerImpersonation: req.developerPortalImpersonation ? {
      active: true,
      accessId: req.developerPortalImpersonation.accessId,
      contactName: req.developerPortalImpersonation.contactName,
      email: req.developerPortalImpersonation.email,
      role: req.developerPortalImpersonation.role,
      startedAt: req.developerPortalImpersonation.startedAt,
      expiresAt: req.developerPortalImpersonation.expiresAt,
      returnTo: req.developerPortalImpersonation.returnTo,
      readOnly: true,
    } : null,
    staffPreview: staffPreview
      ? {
          active: true,
          actorUserId: staffPreview.actorUserId,
          canExecutePayments: canExecutePreviewPayments,
          startedAt: staffPreview.startedAt,
          expiresAt: staffPreview.expiresAt,
          returnTo: staffPreview.returnTo,
        }
      : null,
    accountPricing: { supported: unsupportedPbv2AccountPricingFields(scope.customer).length === 0, unsupportedFields: unsupportedPbv2AccountPricingFields(scope.customer) },
    permissions: {
      canViewInvoices: true,
      canPayInvoices: staffPreview ? canExecutePreviewPayments : portalRoleAllows(portalAccessRole(req), "payment"),
      canRespondToQuotes: !staffPreview && portalRoleAllows(portalAccessRole(req), "quote"),
      canRespondToProofs: !staffPreview && portalRoleAllows(portalAccessRole(req), "proof"),
      canUploadFiles: !staffPreview && portalRoleAllows(portalAccessRole(req), "file"),
      canEditProfile: !staffPreview && portalRoleAllows(portalAccessRole(req), "profile"),
      canViewOrders: true,
      canViewQuotes: true,
      canPlaceOrders: orderingBlockedReason === null,
      orderingBlockedReason,
    },
  };
}

function normalizeIdentityEmail(value: unknown): string | null {
  const email = String(value || "").trim().toLowerCase();
  return email || null;
}

function addressFromCustomer(customer: typeof customers.$inferSelect, prefix: "billing" | "shipping"): PortalProfileAddressDto {
  const keyPrefix = prefix === "billing" ? "billing" : "shipping";
  return {
    street1: (customer as any)[`${keyPrefix}Street1`] ?? null,
    street2: (customer as any)[`${keyPrefix}Street2`] ?? null,
    city: (customer as any)[`${keyPrefix}City`] ?? null,
    state: (customer as any)[`${keyPrefix}State`] ?? null,
    postalCode: (customer as any)[`${keyPrefix}PostalCode`] ?? null,
    country: (customer as any)[`${keyPrefix}Country`] ?? null,
  };
}

async function loadScopedPortalContact(scope: PortalScope): Promise<typeof customerContacts.$inferSelect | null> {
  if (!scope.contactId) return null;
  const [contact] = await db
    .select()
    .from(customerContacts)
    .where(and(eq(customerContacts.id, scope.contactId), eq(customerContacts.organizationId, scope.organizationId)))
    .limit(1);

  if (!contact) return null;
  if (contact.customerId === scope.customerId) return contact;

  const [link] = await db
    .select({ id: customerContactLinks.id })
    .from(customerContactLinks)
    .where(
      and(
        eq(customerContactLinks.organizationId, scope.organizationId),
        eq(customerContactLinks.customerId, scope.customerId),
        eq(customerContactLinks.contactId, contact.id),
        ne(customerContactLinks.status, "removed"),
      ),
    )
    .limit(1);

  return link ? contact : null;
}

async function loadPortalProfileCustomer(scope: PortalScope) {
  const [customer] = await db
    .select()
    .from(customers)
    .where(and(eq(customers.organizationId, scope.organizationId), eq(customers.id, scope.customerId)))
    .limit(1);
  if (!customer) {
    throw new PortalAccessError(404, "Customer profile not found.");
  }
  return customer;
}

function getPortalLoginEmail(req: Request): string | null {
  const access = (req as any).portalAccess as { email?: unknown } | null | undefined;
  return normalizeIdentityEmail((req as any).user?.email) ?? normalizeIdentityEmail(access?.email);
}

export function isPortalContactEmailLoginManaged(input: {
  contactEmail?: unknown;
  loginEmail?: unknown;
  accessEmail?: unknown;
}): boolean {
  const contactEmail = normalizeIdentityEmail(input.contactEmail);
  const loginEmail = normalizeIdentityEmail(input.loginEmail);
  const accessEmail = normalizeIdentityEmail(input.accessEmail);
  return Boolean(contactEmail && (contactEmail === loginEmail || contactEmail === accessEmail));
}

function isContactEmailLoginManaged(req: Request, contact: typeof customerContacts.$inferSelect | null): boolean {
  if (!contact?.email) return false;
  return isPortalContactEmailLoginManaged({
    contactEmail: contact.email,
    loginEmail: getPortalLoginEmail(req),
    accessEmail: ((req as any).portalAccess as any)?.email,
  });
}

async function loadLatestPortalProfileAudit(organizationId: string, customerId: string) {
  const [latest] = await db
    .select({
      createdAt: auditLogs.createdAt,
      userName: auditLogs.userName,
      newValues: auditLogs.newValues,
    })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.organizationId, organizationId),
        eq(auditLogs.entityType, "customer"),
        eq(auditLogs.entityId, customerId),
        eq(auditLogs.actionType, "CUSTOMER_PORTAL_PROFILE_UPDATE"),
      ),
    )
    .orderBy(desc(auditLogs.createdAt))
    .limit(1);

  if (!latest) return null;
  const fields = (latest.newValues as any)?.fields;
  return {
    updatedAt: toIso(latest.createdAt) ?? new Date().toISOString(),
    updatedBy: latest.userName ?? null,
    fieldCount: fields && typeof fields === "object" ? Object.keys(fields).length : 0,
  };
}

async function buildPortalProfileDto(
  req: Request,
  customer: typeof customers.$inferSelect,
  contact: typeof customerContacts.$inferSelect | null,
): Promise<PortalProfileDto> {
  const emailLoginManaged = isContactEmailLoginManaged(req, contact);
  return {
    company: {
      name: customer.companyName,
      phone: customer.phone ?? null,
      email: customer.email ?? null,
    },
    billingAddress: addressFromCustomer(customer, "billing"),
    shippingAddress: addressFromCustomer(customer, "shipping"),
    contact: contact
      ? {
          firstName: contact.firstName,
          lastName: contact.lastName,
          phone: contact.phone ?? contact.mobile ?? null,
          email: contact.email ?? null,
          emailEditable: !emailLoginManaged,
          emailEditMessage: emailLoginManaged
            ? "This email is used for portal login. Contact support to change login email."
            : null,
        }
      : null,
    latestPortalUpdate: await loadLatestPortalProfileAudit(customer.organizationId, customer.id),
  };
}

export async function getPortalProfile(req: Request): Promise<PortalProfileDto> {
  const scope = getPortalScope(req);
  const customer = await loadPortalProfileCustomer(scope);
  const contact = await loadScopedPortalContact(scope);
  return buildPortalProfileDto(req, customer, contact);
}

function valuesDiffer(oldValue: unknown, newValue: unknown): boolean {
  return (oldValue ?? null) !== (newValue ?? null);
}

function recordProfileChange(
  changes: { oldValues: Record<string, unknown>; newValues: Record<string, unknown> },
  field: string,
  oldValue: unknown,
  newValue: unknown,
) {
  if (!valuesDiffer(oldValue, newValue)) return;
  changes.oldValues[field] = oldValue ?? null;
  changes.newValues[field] = newValue ?? null;
}

export async function updatePortalProfile(req: Request): Promise<PortalProfileDto> {
  await requirePortalAction(req, "profile");
  const scope = getPortalScope(req);
  const payload = normalizePortalProfileUpdatePayload(req.body);
  const customer = await loadPortalProfileCustomer(scope);
  const contact = await loadScopedPortalContact(scope);

  if (payload.contact && !contact) {
    throw new PortalAccessError(400, "No portal contact is linked to this session.");
  }
  if (payload.contact && Object.prototype.hasOwnProperty.call(payload.contact, "email") && isContactEmailLoginManaged(req, contact)) {
    throw new PortalAccessError(409, "Contact email is used for portal login and cannot be changed here.");
  }

  const customerUpdates: Partial<typeof customers.$inferInsert> = {};
  const contactUpdates: Partial<typeof customerContacts.$inferInsert> = {};
  const changes = { oldValues: {} as Record<string, unknown>, newValues: {} as Record<string, unknown> };

  if (payload.company) {
    if (Object.prototype.hasOwnProperty.call(payload.company, "phone")) {
      customerUpdates.phone = payload.company.phone ?? null;
      recordProfileChange(changes, "company.phone", customer.phone, payload.company.phone ?? null);
    }
    if (Object.prototype.hasOwnProperty.call(payload.company, "email")) {
      customerUpdates.email = payload.company.email ?? null;
      recordProfileChange(changes, "company.email", customer.email, payload.company.email ?? null);
    }
  }

  for (const [sectionName, dbPrefix] of [
    ["billingAddress", "billing"],
    ["shippingAddress", "shipping"],
  ] as const) {
    const section = payload[sectionName];
    if (!section) continue;
    for (const field of ADDRESS_UPDATE_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(section, field)) continue;
      const dbField = `${dbPrefix}${field[0].toUpperCase()}${field.slice(1)}`;
      (customerUpdates as any)[dbField] = section[field] ?? null;
      recordProfileChange(changes, `${sectionName}.${field}`, (customer as any)[dbField], section[field] ?? null);
    }
  }

  if (payload.contact && contact) {
    if (Object.prototype.hasOwnProperty.call(payload.contact, "firstName")) {
      contactUpdates.firstName = payload.contact.firstName!;
      recordProfileChange(changes, "contact.firstName", contact.firstName, payload.contact.firstName);
    }
    if (Object.prototype.hasOwnProperty.call(payload.contact, "lastName")) {
      contactUpdates.lastName = payload.contact.lastName!;
      recordProfileChange(changes, "contact.lastName", contact.lastName, payload.contact.lastName);
    }
    if (Object.prototype.hasOwnProperty.call(payload.contact, "phone")) {
      contactUpdates.phone = payload.contact.phone ?? null;
      recordProfileChange(changes, "contact.phone", contact.phone, payload.contact.phone ?? null);
    }
    if (Object.prototype.hasOwnProperty.call(payload.contact, "email")) {
      contactUpdates.email = payload.contact.email ?? null;
      recordProfileChange(changes, "contact.email", contact.email, payload.contact.email ?? null);
    }
  }

  const changedFields = Object.keys(changes.newValues);
  if (changedFields.length === 0) {
    return buildPortalProfileDto(req, customer, contact);
  }

  const actorName = String(((req as any).portalAccess as any)?.displayName || (req as any).user?.email || "").trim() || null;
  const now = new Date();

  await db.transaction(async (tx) => {
    if (Object.keys(customerUpdates).length > 0) {
      await tx
        .update(customers)
        .set({ ...customerUpdates, updatedAt: now })
        .where(and(eq(customers.organizationId, scope.organizationId), eq(customers.id, scope.customerId)));
    }

    if (contact && Object.keys(contactUpdates).length > 0) {
      await tx
        .update(customerContacts)
        .set({ ...contactUpdates, updatedAt: now })
        .where(and(eq(customerContacts.organizationId, scope.organizationId), eq(customerContacts.id, contact.id)));
    }

    await tx.insert(auditLogs).values({
      organizationId: scope.organizationId,
      userId: scope.userId,
      userName: actorName,
      actionType: "CUSTOMER_PORTAL_PROFILE_UPDATE",
      entityType: "customer",
      entityId: scope.customerId,
      entityName: customer.companyName,
      description: "Profile updated via customer portal",
      oldValues: {
        source: "customer_portal",
        customerId: scope.customerId,
        contactId: contact?.id ?? null,
        fields: changes.oldValues,
      },
      newValues: {
        source: "customer_portal",
        customerId: scope.customerId,
        contactId: contact?.id ?? null,
        fields: changes.newValues,
      },
      ipAddress: req.ip,
      userAgent: req.get?.("user-agent"),
    });
  });

  const updatedCustomer = await loadPortalProfileCustomer(scope);
  const updatedContact = await loadScopedPortalContact(scope);
  return buildPortalProfileDto(req, updatedCustomer, updatedContact);
}

function mapInvoice(row: InvoicePortalContextRow, paymentRows: PaymentRollupRow[]): InvoicePortalDto {
  const accounting = normalizeInvoiceAccountingDisplay({
    ...row,
    payments: paymentRows.map((payment) => ({
      id: payment.id,
      status: payment.status,
      amountCents: Number(payment.amountCents || 0),
    })),
  });

  const identity = resolvePortalInvoiceIdentity({
    invoiceCustomerPoNumber: row.customerPoNumber,
    linkedOrderPoNumber: row.linkedOrderPoNumber,
    linkedOrderLabel: row.linkedOrderLabel,
    linkedOrderNumber: resolveDocumentDisplayNumber({
      displayNumber: row.linkedOrderDisplayNumber,
      numberCore: row.linkedOrderNumberCore,
      legacyNumber: row.linkedOrderNumber,
    }),
  });

  return {
    id: row.id,
    invoiceNumber: Number(row.invoiceNumber),
    displayNumber: resolveDocumentDisplayNumber({
      displayNumber: row.displayNumber,
      numberCore: row.numberCore,
      legacyNumber: row.invoiceNumber,
    }),
    numberCore: row.numberCore,
    status: normalizeInvoiceStatus(row.status),
    issueDate: !hasEstablishedInvoiceDate(row as Record<string, unknown>) ? null
      : hasFirstApprovalInvoiceDateAnchor(row as Record<string, unknown>)
        ? invoiceDocumentDatePart(row.issueDate)
        : toIso(row.issueDate),
    dueDate: hasFirstApprovalInvoiceDateAnchor(row as Record<string, unknown>)
      ? invoiceDocumentDatePart(row.dueDate)
      : toIso(row.dueDate),
    subtotal: row.subtotalCents ? centsToMoney(row.subtotalCents) : toMoney(row.subtotal),
    tax: row.taxCents ? centsToMoney(row.taxCents) : toMoney(row.tax),
    total: row.totalCents ? centsToMoney(row.totalCents) : toMoney(row.total),
    amountPaid: centsToMoney(accounting.paidCents),
    amountDue: centsToMoney(accounting.remainingCents),
    currency: String(row.currency || "USD"),
    customerPoNumber: identity.customerPoNumber,
    jobLabel: identity.jobLabel,
    orderNumber: identity.orderNumber,
    pdfAvailable: isInvoiceCustomerVisible(row),
    paymentStatusLabel: accounting.paymentStatusLabel,
    paymentEligibility: row.storedCustomerId !== undefined && row.storedCustomerId !== row.billingCustomerId
      ? { payable: false, blockedReason: "Invoice billing details need staff review before payment. Please contact us." }
      : getInvoiceCustomerPaymentEligibility(row, accounting.remainingCents),
  };
}

async function loadInvoicePayments(organizationId: string, invoiceIds: string[]): Promise<Map<string, PaymentRollupRow[]>> {
  if (invoiceIds.length === 0) return new Map();

  const rows = await db
    .select({
      id: payments.id,
      invoiceId: payments.invoiceId,
      status: payments.status,
      amountCents: payments.amountCents,
    })
    .from(payments)
    .where(and(eq(payments.organizationId, organizationId), inArray(payments.invoiceId, invoiceIds)));

  const byInvoiceId = new Map<string, PaymentRollupRow[]>();
  for (const row of rows) {
    const list = byInvoiceId.get(row.invoiceId) ?? [];
    list.push(row);
    byInvoiceId.set(row.invoiceId, list);
  }
  return byInvoiceId;
}

export async function listPortalInvoices(req: Request): Promise<InvoicePortalDto[]> {
  const scope = getPortalScope(req);
  const rows = await db
    .select({
      id: invoices.id,
      storedCustomerId: invoices.customerId,
      billingCustomerId: canonicalInvoiceCustomerId,
      invoiceNumber: invoices.invoiceNumber,
      displayNumber: invoices.displayNumber,
      numberCore: invoices.numberCore,
      status: invoices.status,
      customerReleasedAt: invoices.customerReleasedAt,
      invoiceVersion: invoices.invoiceVersion,
      accountingApprovedVersion: invoices.accountingApprovedVersion,
      accountingApprovedAt: invoices.accountingApprovedAt,
      accountingApprovalRevokedAt: invoices.accountingApprovalRevokedAt,
      qbSyncStatus: invoices.qbSyncStatus,
      qbInvoiceId: invoices.qbInvoiceId,
      externalAccountingId: invoices.externalAccountingId,
      lastQbSyncedVersion: invoices.lastQbSyncedVersion,
      importSource: invoices.importSource,
      importedAt: invoices.importedAt,
      isHistorical: invoices.isHistorical,
      historicalArState: invoices.historicalArState,
      historicalArSourceBalanceCents: invoices.historicalArSourceBalanceCents,
      historicalArApprovedAt: invoices.historicalArApprovedAt,
      historicalArApprovedByUserId: invoices.historicalArApprovedByUserId,
      historicalArApprovalEvidence: invoices.historicalArApprovalEvidence,
      issueDate: invoices.issueDate,
      issuedAt: invoices.issuedAt,
      dueDate: invoices.dueDate,
      subtotal: invoices.subtotal,
      tax: invoices.tax,
      total: invoices.total,
      subtotalCents: invoices.subtotalCents,
      taxCents: invoices.taxCents,
      totalCents: invoices.totalCents,
      currency: invoices.currency,
      customerPoNumber: invoices.customerPoNumber,
      linkedOrderPoNumber: orders.poNumber,
      linkedOrderLabel: orders.label,
      linkedOrderNumber: orders.orderNumber,
      linkedOrderDisplayNumber: orders.displayNumber,
      linkedOrderNumberCore: orders.numberCore,
    })
    .from(invoices)
    // Customer access follows the same live invoice projection used by staff.
    .leftJoin(orders, and(
      eq(orders.id, invoices.orderId),
      eq(orders.organizationId, scope.organizationId),
    ))
    .where(
      and(
        eq(invoices.organizationId, scope.organizationId),
        eq(canonicalInvoiceCustomerId, scope.customerId),

      ),
    )
    .orderBy(desc(invoices.issueDate), desc(invoices.createdAt));

  const visibleRows = rows.filter(isInvoiceCustomerVisible);
  const paymentsByInvoiceId = await loadInvoicePayments(scope.organizationId, visibleRows.map((row) => row.id));
  return applyPortalPaymentAvailability(req, scope.organizationId, visibleRows.map((row) => mapInvoice(row, paymentsByInvoiceId.get(row.id) ?? [])));
}

export async function getPortalInvoice(req: Request, invoiceId: string): Promise<InvoicePortalDto | null> {
  const scope = getPortalScope(req);
  const [row] = await db
    .select({
      id: invoices.id,
      storedCustomerId: invoices.customerId,
      billingCustomerId: canonicalInvoiceCustomerId,
      invoiceNumber: invoices.invoiceNumber,
      displayNumber: invoices.displayNumber,
      numberCore: invoices.numberCore,
      status: invoices.status,
      customerReleasedAt: invoices.customerReleasedAt,
      invoiceVersion: invoices.invoiceVersion,
      accountingApprovedVersion: invoices.accountingApprovedVersion,
      accountingApprovedAt: invoices.accountingApprovedAt,
      accountingApprovalRevokedAt: invoices.accountingApprovalRevokedAt,
      qbSyncStatus: invoices.qbSyncStatus,
      qbInvoiceId: invoices.qbInvoiceId,
      externalAccountingId: invoices.externalAccountingId,
      lastQbSyncedVersion: invoices.lastQbSyncedVersion,
      importSource: invoices.importSource,
      importedAt: invoices.importedAt,
      isHistorical: invoices.isHistorical,
      historicalArState: invoices.historicalArState,
      historicalArSourceBalanceCents: invoices.historicalArSourceBalanceCents,
      historicalArApprovedAt: invoices.historicalArApprovedAt,
      historicalArApprovedByUserId: invoices.historicalArApprovedByUserId,
      historicalArApprovalEvidence: invoices.historicalArApprovalEvidence,
      issueDate: invoices.issueDate,
      issuedAt: invoices.issuedAt,
      dueDate: invoices.dueDate,
      subtotal: invoices.subtotal,
      tax: invoices.tax,
      total: invoices.total,
      subtotalCents: invoices.subtotalCents,
      taxCents: invoices.taxCents,
      totalCents: invoices.totalCents,
      currency: invoices.currency,
      customerPoNumber: invoices.customerPoNumber,
      linkedOrderPoNumber: orders.poNumber,
      linkedOrderLabel: orders.label,
      linkedOrderNumber: orders.orderNumber,
      linkedOrderDisplayNumber: orders.displayNumber,
      linkedOrderNumberCore: orders.numberCore,
    })
    .from(invoices)
    .leftJoin(orders, and(
      eq(orders.id, invoices.orderId),
      eq(orders.organizationId, scope.organizationId),
    ))
    .where(
      and(
        eq(invoices.id, invoiceId),
        eq(invoices.organizationId, scope.organizationId),
        eq(canonicalInvoiceCustomerId, scope.customerId),

      ),
    )
    .limit(1);

  if (!row || !isInvoiceCustomerVisible(row)) return null;
  const paymentsByInvoiceId = await loadInvoicePayments(scope.organizationId, [row.id]);
  return (await applyPortalPaymentAvailability(req, scope.organizationId, [mapInvoice(row, paymentsByInvoiceId.get(row.id) ?? [])]))[0];
}

async function applyPortalPaymentAvailability(req: Request, organizationId: string, items: InvoicePortalDto[]): Promise<InvoicePortalDto[]> {
  if (!items.some((item) => item.paymentEligibility.payable)) return items;
  // Resolve once per request, never once per invoice in a list.
  const availability = await getPortalPaymentAvailability(req, organizationId);
  return items.map((item) => item.paymentEligibility.payable
    ? { ...item, paymentEligibility: availability }
    : item);
}

async function getPortalInvoiceForPayment(scope: PortalScope, invoiceId: string, store:Pick<typeof db,'select'>=db): Promise<InvoicePaymentPortalRow | null> {
  const [row] = await store
    .select({
      id: invoices.id,
      storedCustomerId: invoices.customerId,
      billingCustomerId: canonicalInvoiceCustomerId,
      invoiceNumber: invoices.invoiceNumber,
      displayNumber: invoices.displayNumber,
      numberCore: invoices.numberCore,
      status: invoices.status,
      customerReleasedAt: invoices.customerReleasedAt,
      invoiceVersion: invoices.invoiceVersion,
      accountingApprovedVersion: invoices.accountingApprovedVersion,
      accountingApprovedAt: invoices.accountingApprovedAt,
      accountingApprovalRevokedAt: invoices.accountingApprovalRevokedAt,
      qbSyncStatus: invoices.qbSyncStatus,
      qbInvoiceId: invoices.qbInvoiceId,
      externalAccountingId: invoices.externalAccountingId,
      lastQbSyncedVersion: invoices.lastQbSyncedVersion,
      importSource: invoices.importSource,
      importedAt: invoices.importedAt,
      isHistorical: invoices.isHistorical,
      historicalArState: invoices.historicalArState,
      historicalArSourceBalanceCents: invoices.historicalArSourceBalanceCents,
      historicalArApprovedAt: invoices.historicalArApprovedAt,
      historicalArApprovedByUserId: invoices.historicalArApprovedByUserId,
      historicalArApprovalEvidence: invoices.historicalArApprovalEvidence,
      issueDate: invoices.issueDate,
      issuedAt: invoices.issuedAt,
      dueDate: invoices.dueDate,
      subtotal: invoices.subtotal,
      tax: invoices.tax,
      total: invoices.total,
      subtotalCents: invoices.subtotalCents,
      taxCents: invoices.taxCents,
      shippingCents: invoices.shippingCents,
      totalCents: invoices.totalCents,
      currency: invoices.currency,
      orderId: invoices.orderId,
      notesPublic: invoices.notesPublic,
      terms: invoices.terms,
      customTerms: invoices.customTerms,
    })
    .from(invoices)
    .leftJoin(orders, and(eq(orders.id, invoices.orderId), eq(orders.organizationId, scope.organizationId)))
    .where(and(eq(invoices.id, invoiceId), eq(invoices.organizationId, scope.organizationId), eq(canonicalInvoiceCustomerId, scope.customerId)))
    .limit(1);

  return row ?? null;
}

async function loadPortalInvoicePaymentRows(organizationId: string, invoiceId: string, store:Pick<typeof db,'select'>=db): Promise<PaymentPortalRow[]> {
  return store
    .select({
      id: payments.id,
      invoiceId: payments.invoiceId,
      provider: payments.provider,
      status: payments.status,
      amountCents: payments.amountCents,
      currency: payments.currency,
      method: payments.method,
      metadata: payments.metadata,
      paidAt: payments.paidAt,
      succeededAt: payments.succeededAt,
      appliedAt: payments.appliedAt,
      refundedAt: payments.refundedAt,
      externalAccountingId: payments.externalAccountingId,
      quickbooksPaymentReference: payments.quickbooksPaymentReference,
      syncedAt: payments.syncedAt,
      qbReconciledAt: payments.qbReconciledAt,
      stripePaymentIntentId: payments.stripePaymentIntentId,
      createdAt: payments.createdAt,
    })
    .from(payments)
    .where(and(eq(payments.invoiceId, invoiceId), eq(payments.organizationId, organizationId)))
    .orderBy(desc(payments.createdAt));
}

function invoiceRollup(invoice: Pick<InvoicePaymentPortalRow, "totalCents">, paymentRows: PaymentPortalRow[]) {
  return computeInvoicePaymentRollup({
    invoiceTotalCents: Number(invoice.totalCents || 0),
    payments: paymentRows.map((payment) => ({
      id: payment.id,
      status: payment.status,
      amountCents: Number(payment.amountCents || 0),
    })),
  });
}

function assertPortalInvoicePayable(invoice: InvoicePaymentPortalRow, paymentRows: PaymentPortalRow[]): number {
  if (invoice.storedCustomerId !== invoice.billingCustomerId) {
    throw new PortalAccessError(409, "Invoice billing details need staff review before payment. Please contact us.");
  }
  if (resolveHistoricalArState(invoice) !== null) {
    throw new PortalAccessError(409, "Invoice is not payable in the portal");
  }

  const rollup = invoiceRollup(invoice, paymentRows);
  const amountDueCents = Math.max(0, Math.round(Number(rollup.amountDueCents || 0)));
  const paymentEligibility = getInvoiceCustomerPaymentEligibility(invoice, amountDueCents);
  if (!paymentEligibility.payable) {
    throw new PortalAccessError(409, paymentEligibility.blockedReason || "Invoice is not payable");
  }

  return amountDueCents;
}

async function getStripeRuntimeConfigForOrganization(organizationId: string): Promise<StripeBrowserRuntimeConfig> {
  const runtimeConfig = await resolveStripeRuntimeConfig(organizationId);
  if (!runtimeConfig.ok) {
    console.warn("[PORTAL_PAYMENT_AVAILABILITY]", { organizationId, code: runtimeConfig.code });
    throw new PortalAccessError(409, CUSTOMER_PAYMENT_UNAVAILABLE);
  }
  return runtimeConfig.data;
}

async function getStripeAccountId(organizationId: string): Promise<string> {
  return (await getStripeRuntimeConfigForOrganization(organizationId)).connectedAccountId;
}

async function markStripePaymentNonPending(paymentId: string, organizationId: string, status: "failed" | "canceled") {
  const now = new Date();
  await db
    .update(payments)
    .set({
      status,
      syncStatus: "skipped",
      ...(status === "failed" ? { failedAt: now } : { canceledAt: now }),
      updatedAt: now,
    } as any)
    .where(and(
      eq(payments.id, paymentId),
      eq(payments.organizationId, organizationId),
      ne(payments.status, "succeeded"),
      ne(payments.status, "captured"),
    ));
  await db.update(stripePaymentAttempts).set({
    status,
    updatedAt: now,
  } as any).where(and(
    eq(stripePaymentAttempts.organizationId, organizationId),
    eq(stripePaymentAttempts.paymentId, paymentId),
    inArray(stripePaymentAttempts.status, ["reserved", "pending"]),
  ));
}

async function reconcileSucceededStripePayment(params: {
  organizationId: string;
  invoiceId: string;
  paymentId: string;
  amountCents: number;
}) {
  const [payment] = await db.select({ stripePaymentIntentId: payments.stripePaymentIntentId, currency: payments.currency, metadata: payments.metadata })
    .from(payments)
    .where(and(eq(payments.id, params.paymentId), eq(payments.organizationId, params.organizationId), eq(payments.invoiceId, params.invoiceId)))
    .limit(1);
  if (!payment?.stripePaymentIntentId) throw new PortalAccessError(409, "Portal payment is missing its Stripe PaymentIntent identity");
  await captureAndApplyStripeObservation({
    eventId: `stripe-portal-confirm:v2:${payment.stripePaymentIntentId}:payment_intent.succeeded`,
    type: "payment_intent.succeeded",
    organizationId: params.organizationId,
    invoiceId: params.invoiceId,
    paymentIntentId: payment.stripePaymentIntentId,
    paymentAttemptId: typeof (payment.metadata as any)?.stripePaymentAttemptId === "string"
      ? String((payment.metadata as any).stripePaymentAttemptId)
      : null,
    stripeAccountId: (payment.metadata as any)?.stripeAccountId || null,
    amountCents: params.amountCents,
    currency: payment.currency,
    occurredAt: new Date(),
  });
}

async function refreshPortalInvoiceDto(req: Request, invoiceId: string): Promise<InvoicePortalDto> {
  const dto = await getPortalInvoice(req, invoiceId);
  if (!dto) throw new PortalAccessError(404, "Not found");
  return dto;
}

export async function listPortalInvoicePayments(req: Request, invoiceId: string): Promise<PortalInvoicePaymentDto[] | null> {
  const scope = getPortalScope(req);
  const invoice = await getPortalInvoiceForPayment(scope, invoiceId);
  if (!invoice || !isInvoiceCustomerVisible(invoice)) return null;

  const rows = await loadPortalInvoicePaymentRows(scope.organizationId, invoice.id);
  return rows.filter(isFinancialPaymentHistory).map(mapPayment);
}

/** Read-only diagnostic authority, using the same tenant/customer invoice scope. */
export async function getPortalStripeDiagnosticScope(req: Request, invoiceId: string) {
  const scope = getPortalScope(req);
  const invoice = await getPortalInvoiceForPayment(scope, invoiceId);
  return invoice && isInvoiceCustomerVisible(invoice) ? { organizationId: scope.organizationId, invoiceId: invoice.id } : null;
}

/** Browser-safe Stripe configuration, scoped to the authenticated portal invoice. */
export async function getPortalStripeRuntimeConfig(req: Request, invoiceId: string): Promise<StripeBrowserRuntimeConfig | null> {
  await assertCustomerCheckoutAccess(req);
  const scope = getPortalScope(req);
  const invoice = await getPortalInvoiceForPayment(scope, invoiceId);
  if (!invoice) return null;

  const paymentRows = await loadPortalInvoicePaymentRows(scope.organizationId, invoice.id);
  assertPortalInvoicePayable(invoice, paymentRows);
  return getStripeRuntimeConfigForOrganization(scope.organizationId);
}

const groupedPortalStripeInitiationSchema = z.object({
  invoiceIds: z.array(z.string().trim().min(1)).min(1).max(50),
  expectedRemainingCents: z.record(z.string(), z.number().int().min(0)).optional(),
  idempotencyKey: z.string().trim().min(8).max(200),
  restartCheckout: z.boolean().optional(),
});

/**
 * Starts one Stripe-funded portal checkout for one or more invoices. This is
 * intentionally an initiation-only operation: it owns the provider attempt on
 * the parent customer_payment_batches row and creates no invoice payment rows.
 * The later success reconciliation path must call recordCustomerPayment.
 */
export async function createPortalGroupedStripePaymentIntent(req: Request) {
  await assertCustomerCheckoutAccess(req);
  const scope = getPortalScope(req);
  const parsed = groupedPortalStripeInitiationSchema.safeParse(req.body);
  if (!parsed.success) throw new PortalAccessError(400, "invoiceIds and idempotencyKey are required");
  return createPortalGroupedStripePaymentIntentLocked(req);
}

async function createPortalGroupedStripePaymentIntentLocked(req: Request): Promise<PortalGroupedStripePaymentIntentResult> {
  const scope = getPortalScope(req);
  const previewPayment = staffPreviewPaymentEvidence(req);
  const parsed = groupedPortalStripeInitiationSchema.safeParse(req.body ?? {});
  if (!parsed.success) throw new PortalAccessError(400, "invoiceIds and idempotencyKey are required");

  const invoiceIds = parsed.data.invoiceIds.map((id) => id.trim());
  if (new Set(invoiceIds).size !== invoiceIds.length) {
    throw new PortalAccessError(400, "Each invoice can be selected only once");
  }

  const loaded = await Promise.all(invoiceIds.map(async (invoiceId) => {
    const invoice = await getPortalInvoiceForPayment(scope, invoiceId);
    if (!invoice) throw new PortalAccessError(404, "One or more selected invoices were not found");
    const paymentRows = await loadPortalInvoicePaymentRows(scope.organizationId, invoice.id);
    return { invoice, amountCents: assertPortalInvoicePayable(invoice, paymentRows) };
  }));
  const currency = String(loaded[0]?.invoice.currency || "USD").toUpperCase();
  if (loaded.some(({ invoice }) => String(invoice.currency || "USD").toUpperCase() !== currency)) {
    throw new PortalAccessError(409, "Selected invoices must use the same currency");
  }

  const allocations = loaded.map(({ invoice, amountCents }) => ({ invoiceId: invoice.id, amountCents }));
  const amountCents = allocations.reduce((total, allocation) => total + allocation.amountCents, 0);
  const stale = parsed.data.expectedRemainingCents && allocations.some((allocation) => (
    parsed.data.expectedRemainingCents?.[allocation.invoiceId] !== allocation.amountCents
  ));
  if (stale) {
    return {
      stale: true,
      invoiceIds,
      allocations,
      amount: centsToMoney(amountCents),
      currency,
    };
  }

  const providerEvidence = {
    portal: true,
    ...(previewPayment ? { staffPreviewPayment: previewPayment } : {}),
    invoiceIds, allocations,
    expectedRemainingCents: Object.fromEntries(allocations.map(({ invoiceId, amountCents }) => [invoiceId, amountCents])),
    invoiceCount: allocations.length,
    initiatedByCustomerId: scope.customerId,
  };
  try {
    return await initiateGroupedStripePayment({
      organizationId: scope.organizationId, customerId: scope.customerId, actorUserId: requirePortalUserId(scope),
      requestKey: parsed.data.idempotencyKey, stripeAccountId: await getStripeAccountId(scope.organizationId),
      restartUnsubmitted: parsed.data.restartCheckout,
      invoiceIds, allocations, amountCents, currency, providerEvidence,
      invoiceVersions: Object.fromEntries(loaded.map(({ invoice }) => [invoice.id, Number(invoice.invoiceVersion || 1)])),
    });
  } catch (error) {
    if (error instanceof GroupedStripeInitiationError) throw new PortalAccessError(error.statusCode, error.message);
    throw error;
  }
}

export async function createPortalStripePaymentIntent(req: Request, invoiceId: string) {
  await assertCustomerCheckoutAccess(req);
  const scope = getPortalScope(req);
  const authorizedInvoice = await getPortalInvoiceForPayment(scope, invoiceId);
  if (!authorizedInvoice) return null;
  if (!isInvoiceCustomerVisible(authorizedInvoice)) throw new PortalAccessError(409, "Not released to customer");
  await recoverStripeInvoiceClaims({ organizationId: scope.organizationId, invoiceIds: [invoiceId], customerId: scope.customerId,
    retireInactive: true, restartUnsubmitted: req.body?.restartCheckout === true, requestKey: typeof req.body?.checkoutKey === "string" ? req.body.checkoutKey.slice(0, 200) : undefined });
  return createPortalStripePaymentIntentLocked(req, invoiceId);
}

async function createPortalStripePaymentIntentLocked(req: Request, invoiceId: string): Promise<PortalStripePaymentIntentDto | null> {
  const scope = getPortalScope(req);
  const previewPayment = staffPreviewPaymentEvidence(req);
  // Guest links deliberately use this exact payment/reconciliation path.  The
  // source marker is audit-only; it does not create a separate ledger or
  // change the hosted-payment semantics.
  const isGuestPayment = Boolean((req as any).guestPaymentScope);
  const invoice = await getPortalInvoiceForPayment(scope, invoiceId);
  if (!invoice) return null;

  const paymentRows = await loadPortalInvoicePaymentRows(scope.organizationId, invoice.id);
  const amountDueCents = assertPortalInvoicePayable(invoice, paymentRows);
  const currency = String(invoice.currency || "USD").toUpperCase();
  const stripeAccountId = await getStripeAccountId(scope.organizationId);
  const now = new Date();

  // Do not locally cancel a pending PaymentIntent merely because the invoice
  // amount changed. Its external outcome is still authoritative and can only
  // be transitioned after Stripe reports a terminal state.
  const [differentAmountPending] = await db
    .select({ id: payments.id, stripePaymentIntentId: payments.stripePaymentIntentId, metadata: payments.metadata })
    .from(payments)
    .where(and(
      eq(payments.organizationId, scope.organizationId),
      eq(payments.invoiceId, invoice.id),
      eq(payments.provider, "stripe"),
      eq(payments.status, "pending"),
      ne(payments.amountCents, amountDueCents),
    ))
    .orderBy(desc(payments.createdAt))
    .limit(1);
  if (differentAmountPending && (!differentAmountPending.stripePaymentIntentId || (differentAmountPending.metadata as any)?.stripeAccountId !== stripeAccountId)) { throw new PortalAccessError(409, "Previous Stripe payment requires account/identity review"); }
  if (differentAmountPending?.stripePaymentIntentId) {
    const stripe = getStripeClient();
    const pi = await stripe.paymentIntents.retrieve(String(differentAmountPending.stripePaymentIntentId), { stripeAccount: stripeAccountId } as any);
    const piStatus = String((pi as any).status || "").toLowerCase();
    if (piStatus === "succeeded") {
      await reconcileSucceededStripePayment({
        organizationId: scope.organizationId,
        invoiceId: invoice.id,
        paymentId: differentAmountPending.id,
        amountCents: Math.max(0, Math.round(Number((pi as any).amount_received ?? (pi as any).amount ?? 0))),
      });
      throw new PortalAccessError(409, "Invoice is already paid");
    }
    if (piStatus !== "canceled" && piStatus !== "failed") {
      throw new PortalAccessError(409, "A previous portal payment is still awaiting completion");
    }
    await markStripePaymentNonPending(differentAmountPending.id, scope.organizationId, piStatus === "failed" ? "failed" : "canceled");
  }

  const [existingPending] = await db
    .select({
      id: payments.id,
      stripePaymentIntentId: payments.stripePaymentIntentId,
      metadata: payments.metadata,
    })
    .from(payments)
    .where(
      and(
        eq(payments.organizationId, scope.organizationId),
        eq(payments.invoiceId, invoice.id),
        eq(payments.provider, "stripe"),
        eq(payments.status, "pending"),
        eq(payments.amountCents, amountDueCents),
      ),
    )
    .orderBy(desc(payments.createdAt))
    .limit(1);

  if (existingPending && (!existingPending.stripePaymentIntentId || (existingPending.metadata as any)?.stripeAccountId !== stripeAccountId)) { throw new PortalAccessError(409, "Previous Stripe payment requires account/identity review"); }
  if (existingPending?.stripePaymentIntentId) {
    // Do not adopt a pending intent from a different portal actor/context.
    const existingPreviewActor = (existingPending.metadata as any)?.staffPreviewPayment?.actorUserId;
    if (Boolean(existingPreviewActor) !== Boolean(previewPayment) ||
      (previewPayment && existingPreviewActor !== previewPayment.actorUserId)) {
      throw new PortalAccessError(409, "A different portal payment attempt is already pending for this invoice");
    }
    try {
      const stripe = getStripeClient();
      const pi = await stripe.paymentIntents.retrieve(String(existingPending.stripePaymentIntentId), { stripeAccount: stripeAccountId } as any);
      if (pi.metadata?.customerId !== scope.customerId || pi.metadata?.invoiceId !== invoice.id ||
        pi.metadata?.organizationId !== scope.organizationId || pi.amount !== amountDueCents) {
        throw new PortalAccessError(409, "Payment billing context changed. Resolve the previous attempt first.");
      }
      const piStatus = String((pi as any).status || "").toLowerCase();

      if (piStatus === "succeeded") {
        const paidAmountCents = Math.max(0, Math.round(Number((pi as any).amount_received ?? (pi as any).amount ?? amountDueCents)));
        await reconcileSucceededStripePayment({
          organizationId: scope.organizationId,
          invoiceId: invoice.id,
          paymentId: existingPending.id,
          amountCents: paidAmountCents,
        });
        throw new PortalAccessError(409, "Invoice is already paid");
      }

      if (["processing", "requires_capture"].includes(piStatus)) throw new PortalAccessError(409, "Payment was submitted and is awaiting reconciliation. Check payment status before paying again.");
      if (piStatus !== "canceled" && piStatus !== "failed" && (pi as any).client_secret) {
        await touchStripeCheckoutActivity(scope.organizationId, invoice.id, pi.id);
        return {
          clientSecret: String((pi as any).client_secret),
          paymentId: existingPending.id,
          invoiceId: invoice.id,
          amount: centsToMoney(amountDueCents),
          currency,
          stripeAccountId,
        };
      }

      if (piStatus !== "canceled") throw new PortalAccessError(409, "Existing Stripe attempt requires review");
      await markStripePaymentNonPending(existingPending.id, scope.organizationId, "canceled");
    } catch (error) {
      if (error instanceof PortalAccessError) throw error;
      throw new PortalAccessError(502, "Unable to verify the existing Stripe payment attempt; it was left unchanged");
    }
  }

  const reservation = await reserveStripePaymentAttempt({
    organizationId: scope.organizationId,
    invoiceId: invoice.id,
    channel: isGuestPayment ? "guest" : "portal",
    checkoutRequestKey: typeof req.body?.checkoutKey === "string" ? req.body.checkoutKey.slice(0, 200) : undefined,
    restartUnsubmitted: req.body?.restartCheckout === true,
    expectedCustomerId: scope.customerId,
    expectedInvoiceVersion: Number(invoice.invoiceVersion || 1),
    amountCents: amountDueCents,
    currency,
    stripeAccountId,
    createdByUserId: scope.userId,
    metadata: { invoiceNumber: String(invoice.invoiceNumber), customerId: scope.customerId, guestPayment: isGuestPayment, ...(previewPayment ? { staffPreviewPayment: previewPayment } : {}) },
  });
  const attempt = reservation.attempt;
  const reservedPreviewActor = ((attempt as any).metadata as any)?.staffPreviewPayment?.actorUserId;
  if (Boolean(reservedPreviewActor) !== Boolean(previewPayment) ||
    (previewPayment && reservedPreviewActor !== previewPayment.actorUserId)) {
    throw new PortalAccessError(409, "A different portal payment attempt is already pending for this invoice");
  }
  if ((attempt as any).metadata?.customerId !== scope.customerId) throw new PortalAccessError(409, "Payment billing context changed. Resolve the previous attempt first.");
  if (Number(attempt.amountCents) !== amountDueCents || String(attempt.stripeAccountId) !== stripeAccountId) {
    throw new PortalAccessError(409, "A previous portal payment is still awaiting completion");
  }
  const stripe = getStripeClient();
  const pi = await resumeStripePaymentAttemptIntent(attempt);

      assertStripeAttemptIntent(attempt, pi);
  if (pi.status === 'canceled') {
    await retireCanceledStripeAttempt(scope.organizationId, attempt.id);
    throw new PortalAccessError(409, "Previous payment was canceled. Reopen checkout.");
  }
  if (['processing', 'requires_capture'].includes(pi.status)) throw new PortalAccessError(409, "Existing payment is still processing or awaiting capture.");
  if (!pi.client_secret) throw new PortalAccessError(502, "Payment processor did not return a client secret");

  const paymentIntentId = String(pi.id);
  await recordStripePaymentAttemptIntent({
    organizationId: scope.organizationId,
    attemptId: attempt.id,
    stripePaymentIntentId: paymentIntentId,
  });
  if (String((pi as any).status || "").toLowerCase() === "succeeded") {
    await captureAndApplyStripeObservation({
      eventId: `stripe-portal-create:${paymentIntentId}:payment_intent.succeeded`,
      type: "payment_intent.succeeded",
      organizationId: scope.organizationId,
      invoiceId: invoice.id,
      paymentIntentId,
      paymentAttemptId: attempt.id,
      stripeAccountId,
      amountCents: Math.max(0, Math.round(Number((pi as any).amount_received ?? (pi as any).amount ?? amountDueCents))),
      currency: String((pi as any).currency || currency),
      occurredAt: new Date(),
    });
    throw new PortalAccessError(409, "Invoice is already paid");
  }
  // No financial payment exists until canonical settlement.
  const paymentId = null;

  try {
    await db.insert(auditLogs).values({
      organizationId: scope.organizationId,
      userId: scope.userId,
      userName: getUserName((req as any).user),
      actionType: "portal_payment_intent_created",
      entityType: "invoice",
      entityId: invoice.id,
      entityName: String(invoice.invoiceNumber),
      description: `${previewPayment ? "Staff preview" : isGuestPayment ? "Guest invoice" : "Portal"} Stripe PaymentIntent created`,
      newValues: { paymentId, stripePaymentAttemptId: attempt.id, amountCents: amountDueCents, guestPayment: isGuestPayment, ...(previewPayment ? { staffPreviewPayment: previewPayment } : {}) } as any,
      createdAt: now,
    } as any);
  } catch {}

  return {
    clientSecret: String(pi.client_secret),
    paymentId,
    paymentAttemptId: attempt.id,
    invoiceId: invoice.id,
    amount: centsToMoney(amountDueCents),
    currency,
    stripeAccountId,
  };
}

/** Pre-submit check before Stripe.js confirmation; context changes also cancel
 * the intent, closing the race after this check returns. */
export async function validatePortalStripePayment(req: Request, invoiceId: string) {
  const save=await preparePortalStripeValidation(req,invoiceId);
  return save();
}

/** Verify provider readiness outside the GO transaction. Only the validated activity
 * renewal is persisted, in the transaction that records its receipt. */
export async function preparePortalStripeValidation(req: Request, invoiceId: string, reviewedRecordId?:string) {
  await requirePortalAction(req, "payment");
  const scope = getPortalScope(req);
  const invoice = await getPortalInvoiceForPayment(scope, invoiceId);
  if (!invoice) throw new PortalAccessError(404, "Not found");
  const intentId = String(req.body?.paymentIntentId || '');
  assertPortalInvoicePayable(invoice,await loadPortalInvoicePaymentRows(scope.organizationId,invoice.id));
  const stripeAccountId = await getStripeAccountId(scope.organizationId);
  const renew=async(tx:import('../operations').StaffOperationTransaction)=>{
    await requirePortalAction(req,'payment');
    const {lockInvoicePaymentContext}=await import('./invoicePaymentSession.service');
    await lockInvoicePaymentContext(tx,scope.organizationId,[invoice.id]);
    const current=await getPortalInvoiceForPayment(scope,invoiceId,tx);
    if (!current) throw new PortalAccessError(404,'Not found');
    const rows=await loadPortalInvoicePaymentRows(scope.organizationId,invoice.id,tx);
    const amount=assertPortalInvoicePayable(current,rows);
    const attempt=await findStripePaymentAttempt(scope.organizationId,invoice.id,intentId,tx);
    const payment=rows.find(row=>row.stripePaymentIntentId===intentId), context=attempt||payment;
    if(!context || (reviewedRecordId!==undefined && context.id!==reviewedRecordId) || !['pending','failed'].includes(context.status) || Number(context.amountCents)!==amount ||
      (context.metadata as any)?.customerId!==scope.customerId || (attempt?attempt.stripeAccountId:(payment?.metadata as any)?.stripeAccountId)!==stripeAccountId)throw new PortalAccessError(409,'Payment context changed. Close and reopen the payment form.');
    await touchStripeCheckoutActivity(scope.organizationId, invoice.id, intentId,tx);
    return {eligible:true};
  };
  return (tx?:import('../operations').StaffOperationTransaction)=>tx?renew(tx):db.transaction(renew);
}

function portalGroupedPaymentAccess(req: Request) {
  const scope = getPortalScope(req);
  return {
    organizationId: scope.organizationId, customerId: scope.customerId, actorUserId: requirePortalUserId(scope),
    paymentIntentId: String(req.body?.paymentIntentId || "").trim(),
    authorizeInvoice: async (invoiceId: string) => {
      const invoice = await getPortalInvoiceForPayment(scope, invoiceId);
      if (!invoice) throw new PortalAccessError(404, "Not found");
      if (!isInvoiceCustomerVisible(invoice)) throw new PortalAccessError(409, "Not released to customer");
    },
  };
}
export async function validatePortalGroupedStripePayment(req: Request, tx?:import('../operations').StaffOperationTransaction) {
  await requirePortalAction(req, "payment");
  return validateGroupedStripePayment(portalGroupedPaymentAccess(req),tx);
}
/** Both entry points release only the selected linked batch, never other claims on its invoices. */
export async function preparePortalPreviewBatchRelease(req:Request,batch:typeof customerPaymentBatches.$inferSelect,invoiceIds:string[]) {
  const {organizationId,customerId}=getPortalScope(req);
  const ids=batch.providerEvidence.allocations as {invoiceId:string}[]|undefined;
  if (!req.staffPortalPreview || batch.organizationId!==organizationId || batch.customerId!==customerId || batch.providerEvidence.portal!==true ||
      !batch.stripePaymentIntentId || !batch.stripeAccountId || !ids || ids.length!==invoiceIds.length ||
      new Set(invoiceIds).size!==ids.length || !ids.every(a=>invoiceIds.includes(a.invoiceId))) throw new PortalAccessError(409,'Select one complete linked portal batch for release.');
  const guard=()=>requirePortalAction(req,'payment');await guard();
  let persist:((tx:import('../operations').StaffOperationTransaction)=>Promise<void>)|undefined;
  const result=await recoverStripeInvoiceClaims({organizationId,customerId,invoiceIds,cancelUnfunded:true,reviewedBatch:{id:batch.id,intentId:batch.stripePaymentIntentId,
    account:batch.stripeAccountId,currency:batch.currency,amountCents:batch.amountCents,reauthorize:guard,defer:save=>{persist=save;}}});
  if(result.recovered!==1 || !persist) throw new PortalAccessError(409,'Cancellation not verified.');
  const save=persist;
  return async(tx:import('../operations').StaffOperationTransaction)=>{await guard();await save(tx);return result;};
}
export async function recoverPortalGroupedStripePayment(req: Request) {
  await requirePortalAction(req, "payment");
  const scope = getPortalScope(req);
  const selected = z.object({ invoiceIds: z.array(z.string().min(1)).min(1).max(50) }).parse(req.body);
  const access = portalGroupedPaymentAccess(req);
  for (const id of selected.invoiceIds) await access.authorizeInvoice(id);
  if (req.staffPortalPreview) {
    // Preview may release one linked, fully selected portal batch. Never sweep
    // unrelated claims or resume an unlinked intent under customer credentials.
    const batches=await db.select().from(customerPaymentBatches).where(and(eq(customerPaymentBatches.organizationId,scope.organizationId),
      eq(customerPaymentBatches.customerId,scope.customerId),eq(customerPaymentBatches.provider,'stripe'),eq(customerPaymentBatches.status,'pending'),
      sql`${customerPaymentBatches.providerEvidence}->'allocations' @> ${JSON.stringify([{invoiceId:selected.invoiceIds[0]}])}::jsonb`));
    const [batch]=batches;
    if(batches.length!==1) throw new PortalAccessError(409,'Select one complete linked portal batch for release.');
    return db.transaction(await preparePortalPreviewBatchRelease(req,batch,selected.invoiceIds));
  }
  return recoverStripeInvoiceClaims({ organizationId: scope.organizationId, customerId: scope.customerId,
    invoiceIds: selected.invoiceIds, cancelUnfunded: true });
}
export async function confirmPortalStripePayment(req: Request, invoiceId: string, reviewed?: {attemptId:string;amountCents:number;currency:string}): Promise<PortalStripeConfirmDto | null> {
  await requirePortalAction(req, "payment");
  const scope = getPortalScope(req);
  const invoice = await getPortalInvoiceForPayment(scope, invoiceId);
  if (!invoice) return null;

  if (!isInvoiceCustomerVisible(invoice)) throw new PortalAccessError(409, "Not released to customer");
  const paymentIntentId = String((req.body as any)?.paymentIntentId || "").trim();
  if (!paymentIntentId) {
    throw new PortalAccessError(400, "Missing payment intent");
  }

  const stripeAccountId = await getStripeAccountId(scope.organizationId);
  const stripe = getStripeClient();
  const pi = await stripe.paymentIntents.retrieve(paymentIntentId, { stripeAccount: stripeAccountId } as any);
  const piStatus = String((pi as any).status || "").toLowerCase();
  const metadata = ((pi as any).metadata || {}) as Record<string, any>;

  if (pi.id !== paymentIntentId || String(metadata.organizationId || "") !== scope.organizationId || String(metadata.invoiceId || "") !== invoice.id) {
    throw new PortalAccessError(404, "Not found");
  }

  const [payment] = await db
    .select({
      id: payments.id,
      invoiceId: payments.invoiceId,
      provider: payments.provider,
      status: payments.status,
      amountCents: payments.amountCents,
      currency: payments.currency,
      method: payments.method,
      metadata: payments.metadata,
      paidAt: payments.paidAt,
      succeededAt: payments.succeededAt,
      appliedAt: payments.appliedAt,
      stripePaymentIntentId: payments.stripePaymentIntentId,
      createdAt: payments.createdAt,
    })
    .from(payments)
    .where(and(eq(payments.organizationId, scope.organizationId), eq(payments.invoiceId, invoice.id), eq(payments.stripePaymentIntentId, paymentIntentId)))
    .limit(1);

  const attempt = await findStripePaymentAttempt(scope.organizationId, invoice.id, paymentIntentId);
  if (!payment && !attempt) return null;
  const contextMetadata = (attempt?.metadata || payment?.metadata) as any;
  if (contextMetadata?.customerId !== scope.customerId ||
    (attempt ? attempt.stripeAccountId : contextMetadata?.stripeAccountId) !== stripeAccountId) {
    throw new PortalAccessError(409, "Payment billing context changed");
  }
  if (attempt) {
    if (piStatus !== 'succeeded') assertStripeAttemptIntent(attempt as any, pi);
    else if (metadata.stripePaymentAttemptId !== attempt.id || metadata.stripeAccountId !== attempt.stripeAccountId) {
      throw new PortalAccessError(409,'Payment attempt identity changed.');
    }
  }
  if (reviewed) {
    if (!attempt || attempt.channel !== 'portal' || attempt.id !== reviewed.attemptId || attempt.amountCents !== reviewed.amountCents || attempt.currency.toUpperCase() !== reviewed.currency) {
      throw new PortalAccessError(409, 'Reviewed attempt changed.');
    }
  }
  if (req.staffPortalPreview) await requirePortalAction(req, 'payment');
  if (piStatus !== "succeeded" && !['succeeded', 'captured'].includes(String(payment?.status))) {
    assertPortalInvoicePayable(invoice, await loadPortalInvoicePaymentRows(scope.organizationId, invoice.id));
  }
  let allocation:PortalStripeConfirmDto['allocation']='not_posted';
  if (["succeeded", "payment_failed", "requires_payment_method", "canceled"].includes(piStatus)) {
    const type = piStatus === 'succeeded' ? 'payment_intent.succeeded'
      : piStatus === 'canceled' ? 'payment_intent.canceled' : 'payment_intent.payment_failed';
    const receipt=await captureAndApplyStripeObservation({
      eventId: `stripe-portal-confirm:v3:${paymentIntentId}:${type}`, type,
      organizationId: scope.organizationId, invoiceId: invoice.id, paymentIntentId,
      paymentAttemptId: attempt?.id || (payment?.metadata as any)?.stripePaymentAttemptId || null,
      stripeAccountId, providerPayerId:metadata.customerId ?? null, amountCents: Number(pi.amount_received), currency: pi.currency, occurredAt: new Date(),
    });
    if (piStatus==='succeeded') allocation=receipt.reconciliationRequired?'held':receipt.processed && receipt.effect==='succeeded'?'posted':'unknown';
  }
  const updatedPayment = (await loadPortalInvoicePaymentRows(scope.organizationId, invoice.id))
    .find(row => row.stripePaymentIntentId === paymentIntentId);
  if (!updatedPayment) return { allocation:allocation==='posted'?'unknown':allocation, payment: null, paymentStatus: piStatus, invoice: await refreshPortalInvoiceDto(req, invoice.id) };

  if (String(updatedPayment.status || "").toLowerCase() === "succeeded") {
    try {
      await recordPortalFollowUpItem(db, {
        organizationId: scope.organizationId,
        eventType: "INVOICE_PAYMENT_SUCCEEDED",
        customerId: scope.customerId,
        customerName: portalCustomerName(scope),
        entityType: "invoice",
        entityId: invoice.id,
        title: `Payment received for invoice #${invoice.invoiceNumber}`,
        description: null,
        followUpArea: "Accounting",
        actionUrl: `/invoices/${invoice.id}`,
        idempotencyKey: `portal:INVOICE_PAYMENT_SUCCEEDED:invoice:${invoice.id}:payment:${updatedPayment.id}`,
        metadata: {
          invoiceNumber: invoice.invoiceNumber,
          paymentId: updatedPayment.id,
        },
      });
    } catch (error) {
      console.error("[Portal Payments] failed to record portal follow-up", {
        invoiceId: invoice.id,
        paymentId: updatedPayment.id,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return {
    allocation,
    payment: mapPayment(updatedPayment),
    paymentStatus: piStatus,
    invoice: await refreshPortalInvoiceDto(req, invoice.id),
  };
}

/** Browser confirmation for a batch-owned PaymentIntent. Allocation remains in
 * finalizeStripeCustomerPaymentBatch so browser and signed webhook converge. */
export async function confirmPortalGroupedStripePayment(req: Request): Promise<PortalGroupedStripeConfirmDto> {
  await requirePortalAction(req, "payment");
  return confirmGroupedStripePayment({...portalGroupedPaymentAccess(req),...(req.staffPortalPreview && {reauthorize:async(batch:typeof customerPaymentBatches.$inferSelect)=>{
    if (batch.providerEvidence.portal!==true) throw new PortalAccessError(404,'Payment not found.');
    await requirePortalAction(req,'payment');
  }})});
}
async function visiblePortalInvoicePdf(req: Request, invoiceId: string) {
  const scope = getPortalScope(req);
  const invoice = await getPortalInvoiceForPayment(scope, invoiceId);
  if (!invoice || !isInvoiceCustomerVisible(invoice)) return null;
  return { scope, invoice };
}

export async function getPortalInvoicePdf(req: Request, invoiceId: string): Promise<PortalInvoicePdfResult | null> {
  const selected = await visiblePortalInvoicePdf(req, invoiceId);
  if (!selected) return null;
  const {scope, invoice} = selected;

  const orderContext = await getInvoiceOrderContext({
    organizationId: scope.organizationId,
    orderId: invoice.orderId,
    customerId: scope.customerId,
  });
  const job = orderContext
    ? { poNumber: orderContext.poNumber, jobNumber: orderContext.orderNumber, jobLabel: orderContext.jobLabel }
    : null;

  const [customer] = await db
    .select()
    .from(customers)
    .where(and(eq(customers.id, scope.customerId), eq(customers.organizationId, scope.organizationId)))
    .limit(1);

  const [orgCompany] = await db
    .select()
    .from(companySettings)
    .where(eq(companySettings.organizationId, scope.organizationId))
    .limit(1);

  const lineItems = await db
    .select()
    .from(invoiceLineItems)
    .where(eq(invoiceLineItems.invoiceId, invoice.id))
    .orderBy(invoiceLineItems.sortOrder, desc(invoiceLineItems.createdAt));

  const paymentRows = await loadPortalInvoicePaymentRows(scope.organizationId, invoice.id);
  const paymentSummary = resolveInvoicePdfFinancialSummary(invoice as any, paymentRows as any);
  const pdfLineItems = await hydrateInvoicePdfLineItemsWithArtwork({
    organizationId: scope.organizationId,
    lineItems: lineItems as any,
  });
  const pdfBytes = await generateInvoicePdfBytes({
    invoice: invoice as any,
    customer: (customer as any) || null,
    companySettings: (orgCompany as any) || null,
    paymentSummary,
    lineItems: pdfLineItems as any,
    job,
  });

  return {
    bytes: Buffer.from(pdfBytes),
    filename: `invoice-${invoice.invoiceNumber ? String(invoice.invoiceNumber) : invoice.id}.pdf`,
  };
}

function sanitizeDownloadFilename(value: unknown, fallback: string): string {
  const raw = String(value || fallback || "download").trim() || "download";
  return raw.replace(/[\r\n\t\0]/g, " ").replace(/"/g, "'").slice(0, 240);
}

function fileTypeLabel(mimeType: unknown, filename: unknown): string {
  const mime = String(mimeType || "").toLowerCase();
  const name = String(filename || "").toLowerCase();
  if (mime.includes("pdf") || name.endsWith(".pdf")) return "PDF";
  if (mime.startsWith("image/") || /\.(png|jpe?g|gif|webp|tiff?)$/.test(name)) return "Image";
  if (mime.includes("zip") || name.endsWith(".zip")) return "Archive";
  if (mime.includes("text") || /\.(txt|csv)$/.test(name)) return "Document";
  return "File";
}

function normalizeCustomerUploadReviewStatus(value: unknown): "pending_review" | "accepted" | "rejected" {
  return value === "accepted" || value === "rejected" ? value : "pending_review";
}

function customerUploadReviewStatusLabel(status: "pending_review" | "accepted" | "rejected"): string {
  if (status === "accepted") return "Accepted by staff";
  if (status === "rejected") return "Not accepted";
  return "Pending staff review";
}

function normalizeCustomerUploadPromotionType(value: unknown): "reference" | "artwork" | null {
  return value === "reference" || value === "artwork" ? value : null;
}

function customerUploadPromotionLabel(promotion: "reference" | "artwork"): string {
  return promotion === "artwork" ? "Promoted as artwork reference" : "Promoted as approved reference";
}

function mapPortalAttachmentFile(
  attachment: PortalAttachmentRow,
  categoryLabel: string,
  idPrefix = "",
): PortalFileDto {
  const displayName = sanitizeDownloadFilename(attachment.portalDisplayName || attachment.originalFilename || attachment.fileName, `file-${attachment.id}`);
  const reviewStatus = attachment.portalFileCategory === "customer_upload"
    ? normalizeCustomerUploadReviewStatus(attachment.customerUploadReviewStatus)
    : null;
  const promotion = reviewStatus === "accepted"
    ? normalizeCustomerUploadPromotionType(attachment.customerUploadPromotionType)
    : null;
  return {
    id: `${idPrefix}${attachment.id}`,
    displayName,
    description: attachment.portalDescription ? String(attachment.portalDescription) : null,
    fileTypeLabel: fileTypeLabel(attachment.mimeType, displayName),
    uploadedAt: toIso(attachment.createdAt),
    fileSize: attachment.sizeBytes ?? attachment.fileSize ?? null,
    categoryLabel,
    previewAvailable: Boolean(attachment.previewKey || attachment.thumbKey || attachment.thumbnailUrl),
    downloadAvailable: Boolean(attachment.fileRecordId || attachment.fileUrl),
    customerUploadReviewStatus: reviewStatus,
    customerUploadReviewStatusLabel: reviewStatus ? customerUploadReviewStatusLabel(reviewStatus) : null,
    customerUploadReviewNote: reviewStatus === "accepted" || reviewStatus === "rejected"
      ? attachment.customerUploadReviewNote || null
      : null,
    customerUploadPromotionType: promotion,
    customerUploadPromotionLabel: promotion ? customerUploadPromotionLabel(promotion) : null,
  };
}

function mapPortalCanonicalArtworkFile(artwork: PortalCanonicalArtworkRow): PortalFileDto {
  const displayName = sanitizeDownloadFilename(artwork.originalFilename, `artwork-${artwork.relationshipId}`);
  return {
    id: `lia_${artwork.relationshipId}`,
    displayName,
    description: artwork.side === "unknown" || artwork.side === "not_applicable" ? null : `${artwork.side[0].toUpperCase()}${artwork.side.slice(1)} artwork`,
    fileTypeLabel: fileTypeLabel(artwork.mimeType, displayName),
    uploadedAt: toIso(artwork.createdAt),
    fileSize: artwork.sizeBytes,
    categoryLabel: "Artwork",
    // Portal artwork previews intentionally use the scoped download wrapper;
    // proof previews remain proof-token artifacts below.
    previewAvailable: false,
    downloadAvailable: true,
    customerUploadReviewStatus: null,
    customerUploadReviewStatusLabel: null,
    customerUploadReviewNote: null,
    customerUploadPromotionType: null,
    customerUploadPromotionLabel: null,
  };
}

function mapInvoicePdfFile(invoice: InvoicePaymentPortalRow): PortalFileDto {
  const invoiceNumber = String(invoice.displayNumber || invoice.invoiceNumber || invoice.id);
  return {
    id: "pdf",
    displayName: `invoice-${invoiceNumber}.pdf`,
    description: null,
    fileTypeLabel: "PDF",
    uploadedAt: toIso(invoice.issueDate),
    fileSize: null,
    categoryLabel: "Invoice",
    previewAvailable: true,
    downloadAvailable: true,
    customerUploadReviewStatus: null,
    customerUploadReviewStatusLabel: null,
    customerUploadReviewNote: null,
    customerUploadPromotionType: null,
    customerUploadPromotionLabel: null,
  };
}

async function getScopedPortalOrderId(scope: PortalScope, orderId: string): Promise<string | null> {
  const [order] = await db
    .select({ id: orders.id })
    .from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.organizationId, scope.organizationId), eq(orders.customerId, scope.customerId)))
    .limit(1);
  return order?.id ?? null;
}

export async function resolvePortalOrderArtworkTarget(req: Request, orderId: string, lineId: string | null, tx?: StaffOperationTransaction) {
  await requirePortalAction(req, 'file');
  const scope = getPortalScope(req);
  const accessId = scopedStorefrontAccessId(req, scope);
  if (!accessId) throw new PortalPermissionError();
  const executor = tx ?? db;
  if (tx) {
    const [access] = await tx.select({ role: customerPortalAccess.accessRole }).from(customerPortalAccess).where(and(
      eq(customerPortalAccess.id, accessId), eq(customerPortalAccess.organizationId, scope.organizationId),
      eq(customerPortalAccess.customerId, scope.customerId), eq(customerPortalAccess.userId, scope.userId!),
      eq(customerPortalAccess.status, 'ACTIVE'), scope.contactId ? eq(customerPortalAccess.contactId, scope.contactId) : isNull(customerPortalAccess.contactId),
    )).limit(1).for('share');
    if (!portalRoleAllows(access?.role, 'file')) throw new PortalPermissionError();
  }
  const orderQuery = executor.select({ id: orders.id }).from(orders).where(and(
    eq(orders.id, orderId), eq(orders.organizationId, scope.organizationId), eq(orders.customerId, scope.customerId),
  )).limit(1);
  const [order] = await (tx ? orderQuery.for('share') : orderQuery);
  if (!order) throw new PortalAccessError(404, 'Order not found.');
  if (lineId) {
    const query = executor.select({ id: orderLineItems.id }).from(orderLineItems).where(and(
      eq(orderLineItems.id, lineId), eq(orderLineItems.orderId, order.id),
    )).limit(1);
    const [line] = await (tx ? query.for('share') : query);
    if (!line) throw new PortalAccessError(404, 'Order item not found.');
  }
  return { scope, accessId };
}

async function getScopedPortalQuoteId(scope: PortalScope, quoteId: string): Promise<string | null> {
  const [quote] = await db
    .select({
      id: quotes.id,
      organizationId: quotes.organizationId,
      customerId: quotes.customerId,
      status: quotes.status,
      visibleInCustomerPortal: quotes.visibleInCustomerPortal,
      convertedToOrderId: quotes.convertedToOrderId,
    })
    .from(quotes)
    .where(and(eq(quotes.id, quoteId), eq(quotes.organizationId, scope.organizationId), eq(quotes.customerId, scope.customerId)))
    .limit(1);
  if (!quote || !isPortalQuoteInCustomerScope(quote, scope)) return null;

  const workflowStatesByQuoteId = await loadQuoteWorkflowStates([quote.id]);
  const workflowState = workflowStatesByQuoteId.get(quote.id) ?? null;
  return isPortalQuoteVisibleToCustomer({
    status: quote.status,
    convertedToOrderId: quote.convertedToOrderId,
    workflowStatus: workflowState?.status,
    visibleInCustomerPortal: quote.visibleInCustomerPortal,
  })
    ? quote.id
    : null;
}

function portalSubmissionDescription(note: string | null): string {
  return [
    "Customer file submission — awaiting staff review.",
    note ? `Customer note: ${note}` : null,
  ].filter(Boolean).join(" ");
}

function portalSubmissionActorName(req: Request, scope: PortalScope): string {
  return getUserName((req as any).user) || scope.customer.companyName || scope.customer.email || "Portal customer";
}

async function submitPortalFile(args: {
  req: Request;
  entityType: "quote" | "order";
  entityId: string;
  staged?: StagedPortalArtwork;
  lineId?: string | null;
}): Promise<PortalFileSubmissionResultDto | null> {
  await requirePortalAction(args.req, "file");
  const scope = getPortalScope(args.req);
  const legacy = args.staged ? null : parsePortalFileSubmissionPayload(args.req.body);
  const submission = legacy ? { ...legacy, source: { kind: 'buffer' as const, buffer: legacy.buffer, originalFilename: legacy.fileName, mimeType: legacy.mimeType } } : args.staged!;
  const scopedEntityId = args.entityType === "quote"
    ? await getScopedPortalQuoteId(scope, args.entityId)
    : await getScopedPortalOrderId(scope, args.entityId);
  if (!scopedEntityId) return null;

  const actorName = portalSubmissionActorName(args.req, scope);
  const description = portalSubmissionDescription(submission.note);
  const finalized = await storageApplicationService.finalizeUpload({
    organizationId: scope.organizationId,
    createdByUserId: scope.userId,
    resource: {
      organizationId: scope.organizationId,
      resourceType: args.entityType,
      resourceId: scopedEntityId,
      lineItemId: args.lineId,
    },
    source: submission.source,
    persistLink: async (tx, stored) => {
      if (args.staged) await resolvePortalOrderArtworkTarget(args.req, scopedEntityId, args.lineId ?? null, tx);
      const attachmentValues = {
        organizationId: scope.organizationId,
        fileRecordId: stored.fileRecord.id,
        uploadedByUserId: scope.userId,
        uploadedByName: actorName,
        fileName: stored.storedObject.originalFilename,
        fileUrl: null,
        fileSize: stored.storedObject.sizeBytes,
        mimeType: stored.storedObject.mimeType,
        description,
        originalFilename: stored.storedObject.originalFilename,
        storedFilename: stored.storedObject.storedFilename,
        relativePath: null,
        storageProvider: null,
        extension: stored.storedObject.extension,
        sizeBytes: stored.storedObject.sizeBytes,
        checksum: stored.storedObject.checksum,
        thumbStatus: "uploaded" as const,
        customerVisible: true,
        portalFileCategory: "customer_upload",
        portalDisplayName: submission.fileName,
        portalDescription: description,
        customerUploadReviewStatus: "pending_review" as const,
      };
      const [attachment] = args.entityType === "quote"
        ? await tx.insert(quoteAttachments).values({
            ...attachmentValues,
            quoteId: scopedEntityId,
            quoteLineItemId: null,
            bucket: stored.storedObject.bucket ?? "titan-private",
          }).returning()
        : await tx.insert(orderAttachments).values({
            ...attachmentValues,
            ...(args.staged ? { id: args.staged.uploadId } : {}),
            orderId: scopedEntityId,
            orderLineItemId: args.lineId ?? null,
            quoteId: null,
            role: "reference",
            side: "na",
            isPrimary: false,
          }).returning();

      if (!attachment) {
        throw new Error("Failed to save customer file submission.");
      }

      await tx.insert(auditLogs).values({
        organizationId: scope.organizationId,
        userId: scope.userId,
        userName: actorName,
        actionType: "portal_customer_file_submitted",
        entityType: `${args.entityType}_attachment`,
        entityId: attachment.id,
        entityName: submission.fileName,
        description: `Customer submitted a file for ${args.entityType} review.`,
        oldValues: null,
        newValues: {
          relatedEntityType: args.entityType,
          relatedEntityId: scopedEntityId,
          fileRecordId: stored.fileRecord.id,
          originalFilename: submission.fileName,
          mimeType: submission.mimeType,
          category: "customer_upload",
          reviewStatus: "pending_review",
          customerNote: submission.note,
          finalArtwork: false,
        },
        ipAddress: args.req.ip || null,
        userAgent: args.req.get("user-agent") || null,
      });

      return attachment;
    },
  });

  return {
    id: String(finalized.linkedRecord.id),
    entityType: args.entityType,
    entityId: scopedEntityId,
    displayName: submission.fileName,
    statusLabel: "Submitted for review",
    message: "Your file was submitted for staff review. It will not be used for production until your team confirms it.",
  };
}

export async function submitPortalQuoteFile(req: Request, quoteId: string): Promise<PortalFileSubmissionResultDto | null> {
  return submitPortalFile({ req, entityType: "quote", entityId: quoteId });
}

export async function submitPortalOrderFile(req: Request, orderId: string): Promise<PortalFileSubmissionResultDto | null> {
  return submitPortalFile({ req, entityType: "order", entityId: orderId });
}

export async function submitStagedPortalOrderArtwork(req: Request, orderId: string, lineId: string | null, staged: StagedPortalArtwork) {
  return submitPortalFile({ req, entityType: 'order', entityId: orderId, lineId, staged });
}

async function getCustomerVisibleProofAttachmentIds(scope: PortalScope, orderId: string): Promise<Set<string>> {
  const proofRows = await db
    .select({ proofFileId: lineItemProofVersions.proofFileId })
    .from(lineItemProofVersions)
    .where(
      and(
        eq(lineItemProofVersions.organizationId, scope.organizationId),
        eq(lineItemProofVersions.orderId, orderId),
        isNotNull(lineItemProofVersions.sentAt),
        inArray(lineItemProofVersions.status, ["awaiting_response", "approved", "rejected", "revision_requested", "cancelled", "superseded"]),
      ),
    );
  return new Set(proofRows.map((row) => row.proofFileId).filter(Boolean));
}

function isCustomerVisibleOrderAttachment(attachment: PortalAttachmentRow, proofAttachmentIds: Set<string>, scope: PortalScope): boolean {
  void scope;
  if (proofAttachmentIds.has(attachment.id)) return true;
  return attachment.customerVisible === true;
}

function orderAttachmentCategory(attachment: PortalAttachmentRow, proofAttachmentIds: Set<string>): string {
  const role = normalizeStatus(attachment.role);
  if (attachment.customerVisible) return getPortalFileCategoryLabel(attachment.portalFileCategory);
  if (proofAttachmentIds.has(attachment.id) || role === "proof") return "Proof";
  return getPortalFileCategoryLabel(normalizePortalFileCategory(attachment.portalFileCategory));
}

async function loadVisibleOrderAttachments(scope: PortalScope, orderId: string): Promise<PortalAttachmentRow[] | null> {
  const scopedOrderId = await getScopedPortalOrderId(scope, orderId);
  if (!scopedOrderId) return null;
  const proofAttachmentIds = await getCustomerVisibleProofAttachmentIds(scope, scopedOrderId);
  const rows = await db
    .select({
      id: orderAttachments.id,
      fileRecordId: orderAttachments.fileRecordId,
      fileName: orderAttachments.fileName,
      originalFilename: orderAttachments.originalFilename,
      mimeType: orderAttachments.mimeType,
      fileUrl: orderAttachments.fileUrl,
      fileSize: orderAttachments.fileSize,
      sizeBytes: orderAttachments.sizeBytes,
      createdAt: orderAttachments.createdAt,
      role: orderAttachments.role,
      uploadedByUserId: orderAttachments.uploadedByUserId,
      thumbKey: orderAttachments.thumbKey,
      previewKey: orderAttachments.previewKey,
      thumbnailUrl: orderAttachments.thumbnailUrl,
      customerVisible: orderAttachments.customerVisible,
      portalFileCategory: orderAttachments.portalFileCategory,
      portalDisplayName: orderAttachments.portalDisplayName,
      portalDescription: orderAttachments.portalDescription,
      customerUploadReviewStatus: orderAttachments.customerUploadReviewStatus,
      customerUploadReviewNote: orderAttachments.customerUploadReviewNote,
      customerUploadPromotionType: orderAttachments.customerUploadPromotionType,
    })
    .from(orderAttachments)
    .where(eq(orderAttachments.orderId, scopedOrderId))
    .orderBy(desc(orderAttachments.createdAt));

  // `artwork` is now owned by line_item_artwork. These attachment rows are
  // compatibility metadata only and must never become an ownership fallback.
  return rows.filter((row) => row.role !== "artwork" && isCustomerVisibleOrderAttachment(row, proofAttachmentIds, scope));
}

async function loadPortalCanonicalOrderArtwork(scope: PortalScope, orderId: string): Promise<PortalCanonicalArtworkRow[] | null> {
  const scopedOrderId = await getScopedPortalOrderId(scope, orderId);
  if (!scopedOrderId) return null;
  return db
    .select({
      relationshipId: lineItemArtwork.id,
      fileRecordId: lineItemArtwork.fileRecordId,
      originalFilename: fileRecords.originalFilename,
      mimeType: fileRecords.mimeType,
      sizeBytes: fileRecords.sizeBytes,
      createdAt: lineItemArtwork.createdAt,
      side: lineItemArtwork.side,
    })
    .from(lineItemArtwork)
    .innerJoin(fileRecords, and(eq(fileRecords.id, lineItemArtwork.fileRecordId), eq(fileRecords.organizationId, scope.organizationId)))
    .where(and(
      eq(lineItemArtwork.organizationId, scope.organizationId),
      eq(lineItemArtwork.orderId, scopedOrderId),
      eq(lineItemArtwork.status, "current"),
    ))
    .orderBy(asc(lineItemArtwork.createdAt), asc(lineItemArtwork.id));
}

async function loadVisibleQuoteAttachments(scope: PortalScope, quoteId: string): Promise<PortalAttachmentRow[] | null> {
  const scopedQuoteId = await getScopedPortalQuoteId(scope, quoteId);
  if (!scopedQuoteId) return null;
  const rows = await db
    .select({
      id: quoteAttachments.id,
      fileRecordId: quoteAttachments.fileRecordId,
      fileName: quoteAttachments.fileName,
      originalFilename: quoteAttachments.originalFilename,
      mimeType: quoteAttachments.mimeType,
      fileUrl: quoteAttachments.fileUrl,
      fileSize: quoteAttachments.fileSize,
      sizeBytes: quoteAttachments.sizeBytes,
      createdAt: quoteAttachments.createdAt,
      uploadedByUserId: quoteAttachments.uploadedByUserId,
      thumbKey: quoteAttachments.thumbKey,
      previewKey: quoteAttachments.previewKey,
      bucket: quoteAttachments.bucket,
      customerVisible: quoteAttachments.customerVisible,
      portalFileCategory: quoteAttachments.portalFileCategory,
      portalDisplayName: quoteAttachments.portalDisplayName,
      portalDescription: quoteAttachments.portalDescription,
      customerUploadReviewStatus: quoteAttachments.customerUploadReviewStatus,
      customerUploadReviewNote: quoteAttachments.customerUploadReviewNote,
      customerUploadPromotionType: quoteAttachments.customerUploadPromotionType,
    })
    .from(quoteAttachments)
    .where(and(eq(quoteAttachments.quoteId, scopedQuoteId), eq(quoteAttachments.organizationId, scope.organizationId)))
    .orderBy(desc(quoteAttachments.createdAt));

  return rows.filter((row) => row.customerVisible === true);
}

export async function listPortalInvoiceFiles(req: Request, invoiceId: string): Promise<PortalFileDto[] | null> {
  const scope = getPortalScope(req);
  const invoice = await getPortalInvoiceForPayment(scope, invoiceId);
  if (!invoice || !isInvoiceCustomerVisible(invoice)) return null;
  return [mapInvoicePdfFile(invoice)];
}

export async function listPortalOrderFiles(req: Request, orderId: string): Promise<PortalFileDto[] | null> {
  const scope = getPortalScope(req);
  const [attachments, artwork] = await Promise.all([
    loadVisibleOrderAttachments(scope, orderId),
    loadPortalCanonicalOrderArtwork(scope, orderId),
  ]);
  if (!attachments || !artwork) return null;
  const proofAttachmentIds = await getCustomerVisibleProofAttachmentIds(scope, orderId);
  return [
    ...artwork.map(mapPortalCanonicalArtworkFile),
    ...attachments.map((attachment) => mapPortalAttachmentFile(attachment, orderAttachmentCategory(attachment, proofAttachmentIds), "oa_")),
  ];
}

export async function listPortalQuoteFiles(req: Request, quoteId: string): Promise<PortalFileDto[] | null> {
  const scope = getPortalScope(req);
  const attachments = await loadVisibleQuoteAttachments(scope, quoteId);
  if (!attachments) return null;
  return attachments.map((attachment) => mapPortalAttachmentFile(attachment, getPortalFileCategoryLabel(attachment.portalFileCategory), "qa_"));
}

async function portalAttachmentDownload(attachment: PortalAttachmentRow): Promise<PortalFileDownloadResult | null> {
  const access = await resolveOriginalFileAccess(attachment);
  if (!access.objectPath || access.availabilityStatus !== "available") return null;
  return {
    filename: sanitizeDownloadFilename(access.displayFilename || attachment.originalFilename || attachment.fileName, `file-${attachment.id}`),
    mimeType: access.mimeType || attachment.mimeType || "application/octet-stream",
    objectPath: access.objectPath,
  };
}

export async function getPortalInvoiceFileDownload(req: Request, invoiceId: string, fileId: string): Promise<PortalFileDownloadResult | null> {
  if (fileId !== "pdf") return null;
  const pdf = await getPortalInvoicePdf(req, invoiceId);
  if (!pdf) return null;
  return { filename: pdf.filename, mimeType: "application/pdf", bytes: pdf.bytes };
}

async function selectPortalOrderFile(req: Request, orderId: string, fileId: string) {
  const scope = getPortalScope(req);
  if (fileId.startsWith("lia_")) {
    const artwork = await loadPortalCanonicalOrderArtwork(scope, orderId);
    if (!artwork) return null;
    const relationshipId = fileId.slice(4);
    const matching = artwork.find((row) => row.relationshipId === relationshipId);
    if (!matching) return null;
    return {kind: 'artwork' as const, relationshipId, organizationId:scope.organizationId, fileRecordId: matching.fileRecordId};
  }
  const normalizedFileId = fileId.startsWith("oa_") ? fileId.slice(3) : fileId;
  const attachments = await loadVisibleOrderAttachments(scope, orderId);
  if (!attachments) return null;
  const attachment = attachments.find((row) => row.id === normalizedFileId);
  if (!attachment) return null;
  return {kind: 'attachment' as const, attachment};
}

export async function getPortalOrderFileDownload(req: Request, orderId: string, fileId: string): Promise<PortalFileDownloadResult | null> {
  const target = await selectPortalOrderFile(req, orderId, fileId);
  if (!target) return null;
  const fileRecordId = target.kind === 'attachment' ? target.attachment.fileRecordId : target.fileRecordId;
  if (!fileRecordId) return target.kind === 'attachment' ? portalAttachmentDownload(target.attachment) : null;
  try {
    const file = await resolveArtworkDownloadForOrganization(getPortalScope(req).organizationId, fileRecordId);
    return file ? { ...file, filename: sanitizeDownloadFilename(file.filename, `artwork-${fileId}`) } : null;
  } catch (error) {
    if (error instanceof ArtworkOriginalAccessError && error.statusCode === 404) return null;
    throw error;
  }
}

async function selectPortalQuoteFile(req: Request, quoteId: string, fileId: string) {
  const scope = getPortalScope(req);
  const normalizedFileId = fileId.startsWith("qa_") ? fileId.slice(3) : fileId;
  const attachments = await loadVisibleQuoteAttachments(scope, quoteId);
  if (!attachments) return null;
  return attachments.find((row) => row.id === normalizedFileId) ?? null;
}

export async function getPortalQuoteFileDownload(req: Request, quoteId: string, fileId: string): Promise<PortalFileDownloadResult | null> {
  const attachment = await selectPortalQuoteFile(req,quoteId,fileId);
  return attachment ? portalAttachmentDownload(attachment) : null;
}

// Non-bearer references only. The browser reauthorizes the GET before rendering,
// resolving storage, redirecting, or transferring bytes. A handle is not proof of delivery.
export async function portalArtifactHandle(req: Request, kind: 'statement'|'invoice'|'order'|'proof'|'quote', id?: string, fileId?: string) {
  const {customerId} = getPortalScope(req);
  const part = (value: string | undefined) => encodeURIComponent(value ?? '');
  let path: string;
  switch (kind) {
    case 'statement':
      await getPortalCustomerStatement(req);
      path = 'statement/pdf'; break;
    case 'invoice':
      if (!id || (fileId !== undefined && fileId !== 'pdf') || !await visiblePortalInvoicePdf(req,id)) return null;
      path = `invoices/${part(id)}/${fileId ? 'files/pdf' : 'pdf'}`; break;
    case 'order': {
      const selected = id && fileId ? await selectPortalOrderFile(req,id,fileId) : null;
      if (!selected || (selected.kind === 'attachment' && !(selected.attachment.fileRecordId || selected.attachment.fileUrl))) return null;
      path = `orders/${part(id)}/files/${part(fileId)}`; break;
    }
    case 'quote': {
      const attachment = id && fileId ? await selectPortalQuoteFile(req,id,fileId) : null;
      if (!(attachment?.fileRecordId || attachment?.fileUrl)) return null;
      path = `quotes/${part(id)}/files/${part(fileId)}`; break;
    }
    case 'proof': {
      const attachment = id ? await selectPortalProofFile(req,id) : null;
      if (!(attachment?.fileRecordId || attachment?.fileUrl)) return null;
      path = `proofs/${part(id)}/file`; break;
    }
  }
  return {browserOnly:true, customerId, href:`/api/portal/${path}`};
}

function proofArtifactReady(row: PortalProofRow): boolean {
  const artifact = buildProofArtifactSummary({
    attachment: {
      id: row.proofFileId,
      fileName: row.proofOriginalFilename || row.proofFileName,
      mimeType: row.proofMimeType ?? null,
      description: null,
      fileRecordId: row.proofFileRecordId ?? null,
      fileUrl: row.proofFileUrl ?? null,
      thumbKey: row.proofThumbKey ?? null,
      previewKey: row.proofPreviewKey ?? null,
      thumbnailUrl: row.proofThumbnailUrl ?? null,
      pagePreviewCount: 0,
      pageThumbCount: 0,
    },
    snapshot: null,
  });
  return artifact.previewStatus === "ready";
}

function mapPortalProofRow(
  row: PortalProofRow,
  history?: PortalProofHistoryItemDto[],
  packageLineItems?: PortalProofLineItemSummaryDto[],
): PortalProofDto {
  const mapped = mapPortalProofStatus(row.status);
  const orderDisplayStatus = mapPortalOrderStatus({
    state: row.orderState,
    status: row.orderStatus,
    statusPillValue: row.orderStatusPillValue,
    fulfillmentStatus: row.fulfillmentStatus,
    shippingMethod: row.shippingMethod,
    proofActionRequired: mapped.customerActionRequired,
  });
  const proofNotes = [row.customerMessage, row.customerVisibleDisclaimer]
    .map((value) => String(value || "").trim())
    .filter(Boolean)
    .join("\n\n") || null;

  const primaryLineItemSummary: PortalProofLineItemSummaryDto = {
    id: row.lineItemId,
    name: row.lineItemDescription,
    quantity: Number(row.lineItemQuantity || 0),
    dimensions: {
      width: row.lineItemWidth == null ? null : Number(row.lineItemWidth),
      height: row.lineItemHeight == null ? null : Number(row.lineItemHeight),
    },
  };
  const resolvedLineItemSummaries = packageLineItems?.length ? packageLineItems : [primaryLineItemSummary];

  return {
    id: row.id,
    versionNumber: Number(row.versionNumber || 0),
    status: mapped.status,
    displayStatus: mapped.displayStatus,
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
    previewAvailable: proofArtifactReady(row),
    proofFileAvailable: Boolean(row.proofFileRecordId || row.proofFileUrl),
    proofNotes,
    lineItemSummary: primaryLineItemSummary,
    lineItemSummaries: resolvedLineItemSummaries,
    packageLineItemCount: resolvedLineItemSummaries.length,
    orderSummary: {
      id: row.orderId,
      orderNumber: String(row.orderNumber),
      displayNumber: resolveDocumentDisplayNumber({
        displayNumber: row.orderDisplayNumber,
        numberCore: row.orderNumberCore,
        legacyNumber: row.orderNumber,
      }),
      displayStatus: orderDisplayStatus,
    },
    customerActionRequired: mapped.customerActionRequired,
    ...(history ? { history } : {}),
  };
}

async function loadPortalProofRows(scope: PortalScope, proofId?: string, tx: any = db): Promise<PortalProofRow[]> {
  return tx
    .select({
      id: lineItemProofVersions.id,
      organizationId: lineItemProofVersions.organizationId,
      orderId: lineItemProofVersions.orderId,
      orderNumber: orders.orderNumber,
      orderDisplayNumber: orders.displayNumber,
      orderNumberCore: orders.numberCore,
      orderStatus: orders.status,
      orderState: orders.state,
      orderStatusPillValue: orders.statusPillValue,
      fulfillmentStatus: orders.fulfillmentStatus,
      shippingMethod: orders.shippingMethod,
      lineItemId: lineItemProofVersions.lineItemId,
      requiresPrepress: orderLineItems.requiresPrepress,
      lineItemDescription: orderLineItems.description,
      lineItemQuantity: orderLineItems.quantity,
      lineItemWidth: orderLineItems.width,
      lineItemHeight: orderLineItems.height,
      proofFileId: lineItemProofVersions.proofFileId,
      versionNumber: sql<number>`coalesce(${lineItemProofVersions.customerVersionNumber}, ${lineItemProofVersions.versionNumber})`,
      status: lineItemProofVersions.status,
      customerMessage: lineItemProofVersions.customerMessage,
      customerVisibleDisclaimer: lineItemProofVersions.customerVisibleDisclaimer,
      createdAt: lineItemProofVersions.createdAt,
      updatedAt: lineItemProofVersions.updatedAt,
      proofFileName: orderAttachments.fileName,
      proofOriginalFilename: orderAttachments.originalFilename,
      proofDescription: orderAttachments.description,
      proofRelativePath: orderAttachments.relativePath,
      proofStorageProvider: orderAttachments.storageProvider,
      proofMimeType: orderAttachments.mimeType,
      proofFileRecordId: orderAttachments.fileRecordId,
      proofFileUrl: orderAttachments.fileUrl,
      proofThumbKey: orderAttachments.thumbKey,
      proofPreviewKey: orderAttachments.previewKey,
      proofThumbnailUrl: orderAttachments.thumbnailUrl,
      proofSizeBytes: orderAttachments.sizeBytes,
      respondedAt: lineItemProofApprovals.respondedAt,
      decision: lineItemProofApprovals.decision,
    })
    .from(lineItemProofVersions)
    .innerJoin(orderLineItems, eq(orderLineItems.id, lineItemProofVersions.lineItemId))
    .innerJoin(orders, eq(orders.id, lineItemProofVersions.orderId))
    .innerJoin(orderAttachments, eq(orderAttachments.id, lineItemProofVersions.proofFileId))
    .leftJoin(lineItemProofApprovals, eq(lineItemProofApprovals.proofVersionId, lineItemProofVersions.id))
    .where(
      and(
        eq(lineItemProofVersions.organizationId, scope.organizationId),
        eq(orders.customerId, scope.customerId),
        isNotNull(lineItemProofVersions.sentAt),
        inArray(lineItemProofVersions.status, ["awaiting_response", "approved", "rejected", "revision_requested", "cancelled", "superseded"]),
        proofId ? eq(lineItemProofVersions.id, proofId) : sql`true`,
      ),
    )
    .orderBy(desc(lineItemProofVersions.createdAt));
}

async function loadPortalProofHistory(scope: PortalScope, lineItemId: string, tx: any = db): Promise<PortalProofHistoryItemDto[]> {
  const rows: Array<{
    id: string;
    versionNumber: number;
    status: string;
    createdAt: unknown;
    respondedAt: unknown;
  }> = await tx
    .select({
      id: lineItemProofVersions.id,
      versionNumber: sql<number>`coalesce(${lineItemProofVersions.customerVersionNumber}, ${lineItemProofVersions.versionNumber})`,
      status: lineItemProofVersions.status,
      createdAt: lineItemProofVersions.createdAt,
      respondedAt: lineItemProofApprovals.respondedAt,
    })
    .from(lineItemProofVersions)
    .innerJoin(orderLineItems, eq(orderLineItems.id, lineItemProofVersions.lineItemId))
    .innerJoin(orders, eq(orders.id, lineItemProofVersions.orderId))
    .leftJoin(lineItemProofApprovals, eq(lineItemProofApprovals.proofVersionId, lineItemProofVersions.id))
    .where(
      and(
        eq(lineItemProofVersions.organizationId, scope.organizationId),
        eq(lineItemProofVersions.lineItemId, lineItemId),
        eq(orders.customerId, scope.customerId),
        isNotNull(lineItemProofVersions.sentAt),
        inArray(lineItemProofVersions.status, ["awaiting_response", "approved", "rejected", "revision_requested", "cancelled", "superseded"]),
      ),
    )
    .orderBy(desc(lineItemProofVersions.versionNumber));

  return rows.map((row) => ({
    id: row.id,
    versionNumber: Number(row.versionNumber || 0),
    displayStatus: mapPortalProofStatus(row.status).displayStatus,
    createdAt: toIso(row.createdAt),
    respondedAt: toIso(row.respondedAt),
  }));
}

async function loadPortalProofPackageLineItems(
  scope: PortalScope,
  proofVersionId: string,
  tx: any = db,
): Promise<PortalProofLineItemSummaryDto[]> {
  const rows = await tx
    .select({
      id: orderLineItems.id,
      name: orderLineItems.description,
      quantity: orderLineItems.quantity,
      width: orderLineItems.width,
      height: orderLineItems.height,
    })
    .from(proofVersionLineItems)
    .innerJoin(orderLineItems, eq(orderLineItems.id, proofVersionLineItems.lineItemId))
    .innerJoin(orders, eq(orders.id, proofVersionLineItems.orderId))
    .where(and(
      eq(proofVersionLineItems.organizationId, scope.organizationId),
      eq(proofVersionLineItems.proofVersionId, proofVersionId),
      eq(orders.customerId, scope.customerId),
    ))
    .orderBy(asc(proofVersionLineItems.sortOrder));
  return rows.map((row: any) => ({
    id: row.id,
    name: row.name,
    quantity: Number(row.quantity || 0),
    dimensions: {
      width: row.width == null ? null : Number(row.width),
      height: row.height == null ? null : Number(row.height),
    },
  }));
}

export async function listPortalProofs(req: Request): Promise<PortalProofDto[]> {
  const scope = getPortalScope(req);
  const rows = await loadPortalProofRows(scope);
  return Promise.all(rows.map(async (row) => mapPortalProofRow(
    row,
    undefined,
    await loadPortalProofPackageLineItems(scope, row.id),
  )));
}

export async function getPortalProof(req: Request, proofId: string): Promise<PortalProofDto | null> {
  const scope = getPortalScope(req);
  const [row] = await loadPortalProofRows(scope, proofId);
  if (!row) return null;
  const [history, packageLineItems, issued] = await Promise.all([
    loadPortalProofHistory(scope, row.lineItemId),
    loadPortalProofPackageLineItems(scope, row.id),
    loadIssuedProofDetails(scope.organizationId, row.orderId, row.id),
  ]);
  return {
    ...mapPortalProofRow(row, history, packageLineItems),
    issuedLineItems: issued.lineItems,
    issuedDocument: issuedProofDocument({
      orderNumber: issued.orderNumber, versionNumber: row.versionNumber, mimeType: row.proofMimeType,
      originalFilename: row.proofOriginalFilename || row.proofFileName,
      description: row.proofDescription, job: issued.lineItems.length === 1 ? issued.lineItems[0].productName : null,
    }),
  };
}

async function selectPortalProofFile(req: Request, proofId: string) {
  const scope = getPortalScope(req);
  const [row] = await loadPortalProofRows(scope, proofId);
  if (!row) return null;
  return {
    id: row.proofFileId,
    fileRecordId: row.proofFileRecordId,
    fileName: row.proofFileName,
    originalFilename: row.proofOriginalFilename,
    mimeType: row.proofMimeType,
    fileUrl: row.proofFileUrl,
    fileSize: row.proofSizeBytes,
    sizeBytes: row.proofSizeBytes,
    relativePath: row.proofRelativePath,
    storageProvider: row.proofStorageProvider,
    createdAt: row.createdAt,
    organizationId: scope.organizationId,
    orderId: row.orderId,
    versionNumber: row.versionNumber,
    description: row.proofDescription,
  };
}

export async function getPortalProofFileDownload(req: Request, proofId: string): Promise<PortalFileDownloadResult | null> {
  const attachment = await selectPortalProofFile(req,proofId);
  if (!attachment) return null;
  const [file, issued] = await Promise.all([
    readProofFile(attachment.organizationId, attachment)
      .then(original => ({ bytes: original.buffer, mimeType: original.mimeType }))
      .catch(() => portalAttachmentDownload({ ...attachment, fileRecordId: null })),
    loadIssuedProofDetails(attachment.organizationId, attachment.orderId, proofId),
  ]);
  if (!file) return null;
  const document = issuedProofDocument({
    orderNumber: issued.orderNumber, versionNumber: attachment.versionNumber, mimeType: file.mimeType,
    originalFilename: attachment.originalFilename || attachment.fileName,
    description: attachment.description, job: issued.lineItems.length === 1 ? issued.lineItems[0].productName : null,
  });
  return { ...file, mimeType: document.mimeType ?? file.mimeType, filename: document.filename };
}

function proofActionDecision(action: PortalProofAction): "approved" | "rejected" | "revision_requested" {
  if (action === "approve") return "approved";
  if (action === "reject") return "rejected";
  return "revision_requested";
}

export async function submitPortalProofAction(req: Request, proofId: string, action: PortalProofAction): Promise<PortalProofActionResultDto | null> {
  await requirePortalAction(req, "proof");
  const scope = getPortalScope(req);
  const note = typeof req.body?.note === "string" ? req.body.note.slice(0, 2000) : null;

  try {
    const result = await withOperationalEventScope(() => db.transaction(async (tx) => {
      const [row] = await loadPortalProofRows(scope, proofId, tx);
      if (!row) return null;

      const mapped = mapPortalProofStatus(row.status);
      if (!mapped.customerActionRequired) {
        if (mapped.status === "cancelled") {
          throw new PortalAccessError(409, "This proof has been cancelled and is no longer available for customer action.");
        }
        if (mapped.status === "superseded") {
          throw new PortalAccessError(409, "This proof has been replaced by a newer proof and is no longer available for customer action.");
        }
        if (mapped.status === "unavailable" || mapped.status === "under_review") {
          throw new PortalAccessError(409, "This proof is not available for customer action.");
        }
        return {
          proof: mapPortalProofRow(row, await loadPortalProofHistory(scope, row.lineItemId, tx)),
          message: portalProofActionMessage(action, mapped.displayStatus),
        };
      }

      if (!proofArtifactReady(row)) {
        throw new PortalAccessError(400, INCOMPLETE_PROOF_MESSAGE);
      }

      const responseResult = await canonicalProofingOperations.recordResponse(tx, {
        organizationId: scope.organizationId,
        proofVersionId: row.id,
        actorUserId: scope.userId,
        responderName: getUserName((req as any).user) || scope.customer.companyName || null,
        responderEmail: scope.customer.email || null,
        responderSource: "customer",
        decision: proofActionDecision(action),
        responseNotes: note,
      });
      recordOperationalDependency({ organizationId: scope.organizationId, entityId: row.lineItemId,
        dependencies: row.requiresPrepress ? ['proofing.queue', 'prepress.queue'] : ['proofing.queue'], origin: 'portal' });

      await tx.insert(auditLogs).values({
        organizationId: scope.organizationId,
        userId: scope.userId,
        userName: getUserName((req as any).user) || scope.customer.email || "Portal customer",
        actionType: "CREATE",
        entityType: "line_item_proof_approval",
        entityId: responseResult.approval.id,
        entityName: `Proof response ${responseResult.approval.id}`,
        description: `Portal customer recorded ${responseResult.approval.decision} response for proof version ${responseResult.approval.proofVersionId}`,
        newValues: {
          source: "customer_portal",
          lineItemId: responseResult.approval.lineItemId,
          proofVersionId: responseResult.approval.proofVersionId,
          decision: responseResult.approval.decision,
          workflowState: responseResult.workflowTransition.toState,
        },
        ipAddress: req.ip || null,
        userAgent: req.headers["user-agent"] || null,
      } as any);

      await recordPortalProofFollowUp(tx, {
        scope,
        eventType:
          action === "approve"
            ? "PROOF_APPROVED"
            : action === "reject"
              ? "PROOF_REJECTED"
              : "PROOF_REVISION_REQUESTED",
        proof: row,
        note,
      });

      const [updatedRow] = await loadPortalProofRows(scope, proofId, tx);
      if (!updatedRow) return null;
      return {
        proof: mapPortalProofRow(updatedRow, await loadPortalProofHistory(scope, updatedRow.lineItemId, tx)),
        message: portalProofActionMessage(action, "Awaiting Your Approval"),
      };
    }), { origin: 'portal' });

    return result;
  } catch (error: any) {
    const message = String(error?.message || "");
    if ((error?.statusCode === 409 || /already|awaiting response can be decided/i.test(message)) && /already|awaiting response can be decided/i.test(message)) {
      const current = await getPortalProof(req, proofId);
      if (current && !current.customerActionRequired) {
        return {
          proof: current,
          message: portalProofActionMessage(action, current.displayStatus),
        };
      }
    }
    throw error;
  }
}

export async function approvePortalProof(req: Request, proofId: string): Promise<PortalProofActionResultDto | null> {
  return submitPortalProofAction(req, proofId, "approve");
}

export async function rejectPortalProof(req: Request, proofId: string): Promise<PortalProofActionResultDto | null> {
  return submitPortalProofAction(req, proofId, "reject");
}

export async function requestPortalProofRevision(req: Request, proofId: string): Promise<PortalProofActionResultDto | null> {
  return submitPortalProofAction(req, proofId, "request_revision");
}

function timestampMs(value: string | null | undefined): number {
  if (!value) return 0;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function isDashboardActiveOrder(order: OrderPortalListDto): boolean {
  const status = normalizeStatus(order.displayStatus);
  return !["completed", "canceled", "cancelled", "delivered"].includes(status);
}

function dashboardFileSortValue(file: PortalDashboardFileDto): number {
  return timestampMs(file.uploadedAt);
}

function invoiceDashboardActivity(invoice: InvoicePortalDto): PortalDashboardActivityDto {
  const dueMs = timestampMs(invoice.dueDate);
  const isPastDue = invoice.amountDue > 0 && dueMs > 0 && dueMs < Date.now();
  return {
    id: `invoice-${invoice.id}`,
    type: "invoice",
    label: isPastDue
      ? `Invoice #${invoice.invoiceNumber} is past due`
      : invoice.amountDue > 0
        ? `Invoice #${invoice.invoiceNumber} is ready for payment`
        : `Invoice #${invoice.invoiceNumber} is paid`,
    occurredAt: invoice.dueDate || invoice.issueDate,
    targetType: "invoice",
    targetId: invoice.id,
  };
}

function customerQuoteReference(quote: { displayNumber?: string | null; quoteNumber?: string | number | null }): string {
  const number = quote.displayNumber?.trim() || (quote.quoteNumber == null ? "" : String(quote.quoteNumber));
  return number ? `Quote #${number}` : "Quote";
}

function quoteDashboardActivity(quote: QuotePortalListDto): PortalDashboardActivityDto {
  return {
    id: `quote-${quote.id}`,
    type: "quote",
    label:
      quote.displayStatus === "Ready for Review"
        ? `${customerQuoteReference(quote)} is ready for review`
        : `${customerQuoteReference(quote)} ${quote.displayStatus.toLowerCase()}`,
    occurredAt: quote.createdAt,
    targetType: "quote",
    targetId: quote.id,
  };
}

function orderDashboardActivity(order: OrderPortalListDto): PortalDashboardActivityDto {
  const status = order.displayStatus === "Awaiting Proof Approval" ? "is awaiting your approval" : `is ${order.displayStatus.toLowerCase()}`;
  return {
    id: `order-${order.id}`,
    type: "order",
    label: `Order #${order.orderNumber} ${status}`,
    occurredAt: order.updatedAt || order.createdAt,
    targetType: "order",
    targetId: order.id,
  };
}

function fileDashboardActivity(file: PortalDashboardFileDto): PortalDashboardActivityDto {
  return {
    id: `file-${file.entityType}-${file.entityId}-${file.id}`,
    type: "file",
    label: `${file.displayName} was added to ${file.sourceLabel}`,
    occurredAt: file.uploadedAt,
    targetType: "file",
    targetId: file.id,
  };
}

function proofDashboardActivity(proof: PortalProofDto): PortalDashboardActivityDto {
  return {
    id: `proof-${proof.id}`,
    type: "proof",
    label:
      proof.status === "awaiting_customer"
        ? `Proof for order #${proof.orderSummary.orderNumber} is awaiting your approval`
        : `Proof for order #${proof.orderSummary.orderNumber} is ${proof.displayStatus.toLowerCase()}`,
    occurredAt: proof.updatedAt || proof.createdAt,
    targetType: "proof",
    targetId: proof.id,
  };
}

export async function getPortalDashboard(req: Request): Promise<PortalDashboardDto> {
  const scope = getPortalScope(req);
  const { listPortalStatusNotifications } = await import("./orderStatusNotifications");

  const [invoices, orders, quotes, proofs, statusNotifications] = await Promise.all([
    listPortalInvoices(req),
    listPortalOrders(req),
    listPortalQuotes(req),
    listPortalProofs(req),
    listPortalStatusNotifications(scope.organizationId, scope.customerId),
  ]);

  const unpaidInvoices = invoices.filter((invoice) => Number(invoice.amountDue || 0) > 0);
  const payableInvoices = unpaidInvoices
    .filter((invoice) => invoice.paymentEligibility.payable)
    .sort((a, b) => timestampMs(a.dueDate || a.issueDate) - timestampMs(b.dueDate || b.issueDate))
    .slice(0, 4);

  const actionableQuotes = quotes
    .filter((quote) => quote.customerVisibleActions.canApprove || quote.customerVisibleActions.canDecline || quote.customerVisibleActions.canRequestRevision)
    .sort((a, b) => timestampMs(a.validUntil || a.createdAt) - timestampMs(b.validUntil || b.createdAt));

  const activeOrders = orders
    .filter(isDashboardActiveOrder)
    .sort((a, b) => timestampMs(b.updatedAt || b.createdAt) - timestampMs(a.updatedAt || a.createdAt));

  const fileSources: PortalDashboardFileDto[] = [];
  const invoiceFileSources = await Promise.all(
    invoices.slice(0, 4).map(async (invoice) => {
      const files = await listPortalInvoiceFiles(req, invoice.id);
      return (files ?? []).map((file) => ({
        ...file,
        entityType: "invoice" as const,
        entityId: invoice.id,
        sourceLabel: `Invoice #${invoice.invoiceNumber}`,
      }));
    }),
  );
  const orderFileSources = await Promise.all(
    orders.slice(0, 6).map(async (order) => {
      const files = await listPortalOrderFiles(req, order.id);
      return (files ?? []).map((file) => ({
        ...file,
        entityType: "order" as const,
        entityId: order.id,
        sourceLabel: `Order #${order.orderNumber}`,
      }));
    }),
  );
  const quoteFileSources = await Promise.all(
    quotes.slice(0, 6).map(async (quote) => {
      const files = await listPortalQuoteFiles(req, quote.id);
      return (files ?? []).map((file) => ({
        ...file,
        entityType: "quote" as const,
        entityId: quote.id,
        sourceLabel: customerQuoteReference(quote),
      }));
    }),
  );
  fileSources.push(...invoiceFileSources.flat(), ...orderFileSources.flat(), ...quoteFileSources.flat());
  const recentFiles = fileSources.sort((a, b) => dashboardFileSortValue(b) - dashboardFileSortValue(a)).slice(0, 8);

  const recentActivity = [
    ...statusNotifications.map((notice): PortalDashboardActivityDto => ({
      id: notice.id, type: "order", label: notice.label, body: notice.body,
      occurredAt: notice.sentAt?.toISOString() ?? null, targetType: "order", targetId: notice.orderId,
    })),
    ...unpaidInvoices.slice(0, 3).map(invoiceDashboardActivity),
    ...actionableQuotes.slice(0, 3).map(quoteDashboardActivity),
    ...activeOrders.slice(0, 3).map(orderDashboardActivity),
    ...proofs.slice(0, 3).map(proofDashboardActivity),
    ...recentFiles.slice(0, 3).map(fileDashboardActivity),
  ]
    .sort((a, b) => timestampMs(b.occurredAt) - timestampMs(a.occurredAt))
    .slice(0, 8);

  return {
    summary: {
      openInvoiceCount: unpaidInvoices.length,
      outstandingBalance: Math.round(unpaidInvoices.reduce((sum, invoice) => sum + Number(invoice.amountDue || 0), 0) * 100) / 100,
      activeOrderCount: activeOrders.length,
      quotesNeedingAction: actionableQuotes.length,
      proofsAwaitingApproval: proofs.filter((proof) => proof.customerActionRequired).length,
    },
    invoices: payableInvoices,
    quotes: actionableQuotes.slice(0, 4),
    activeOrders: activeOrders.slice(0, 4),
    proofs: proofs.filter((proof) => proof.customerActionRequired).slice(0, 4),
    recentFiles,
    recentActivity,
  };
}

function buildProofSummary(
  lineItems: Array<{ id: string; requiresProofApproval: boolean; approvedProofVersionId: string | null }>,
  proofVersions: Array<{ lineItemId: string; status: string; versionNumber: number }>,
): OrderPortalProofSummaryDto {
  const requiredLineItemIds = new Set(lineItems.filter((lineItem) => lineItem.requiresProofApproval).map((lineItem) => lineItem.id));
  const requiredCount = requiredLineItemIds.size;
  const approvedCount = lineItems.filter((lineItem) => lineItem.requiresProofApproval && lineItem.approvedProofVersionId).length;
  let revisionRequestedCount = 0;
  let awaitingResponseCount = 0;
  let latestVersionNumber: number | null = null;

  for (const version of proofVersions) {
    if (requiredLineItemIds.has(version.lineItemId)) {
      latestVersionNumber = Math.max(latestVersionNumber ?? 0, Number(version.versionNumber || 0)) || null;
    }
    if (requiredLineItemIds.has(version.lineItemId) && version.status === "revision_requested") {
      revisionRequestedCount += 1;
    }
    if (requiredLineItemIds.has(version.lineItemId) && version.status === "awaiting_response") {
      awaitingResponseCount += 1;
    }
  }

  const pendingCount = Math.max(0, requiredCount - approvedCount - revisionRequestedCount);
  const statusKey =
    requiredCount === 0
      ? "not_required"
      : approvedCount >= requiredCount
        ? "approved"
        : revisionRequestedCount > 0
          ? "revision_requested"
          : "pending";
  const actionRequired = awaitingResponseCount > 0;
  const statusLabel =
    statusKey === "not_required"
      ? "No proof required"
      : statusKey === "approved"
        ? "Proof approved"
        : statusKey === "revision_requested"
          ? "Revision requested"
          : "Awaiting customer approval";

  return {
    proofRequired: requiredCount > 0,
    statusLabel,
    actionRequired,
    latestVersionNumber,
    proofLinkAvailable: awaitingResponseCount > 0,
    requiredCount,
    approvedCount,
    pendingCount,
    revisionRequestedCount,
  };
}


async function loadPickupTicketsForOrders(organizationId: string, orderIds: string[]) {
  if (orderIds.length === 0) return new Map<string, PickupTicketPortalRow>();

  const rows = await db
    .select({
      orderId: pickupTickets.orderId,
      status: pickupTickets.status,
      readyAt: pickupTickets.readyAt,
      pickedUpAt: pickupTickets.pickedUpAt,
    })
    .from(pickupTickets)
    .where(and(eq(pickupTickets.organizationId, organizationId), inArray(pickupTickets.orderId, orderIds)));

  const byOrderId = new Map<string, PickupTicketPortalRow>();
  for (const row of rows) {
    byOrderId.set(row.orderId, row);
  }
  return byOrderId;
}

async function loadInvoiceSummariesForOrders(organizationId: string, customerId: string, orderIds: string[]) {
  if (orderIds.length === 0) return new Map<string, OrderPortalInvoiceSummaryDto>();

  const rows = await db
    .select({
      id: invoices.id,
      orderId: invoices.orderId,
      customerReleasedAt: invoices.customerReleasedAt,
      invoiceVersion: invoices.invoiceVersion,
      accountingApprovedAt: invoices.accountingApprovedAt,
      accountingApprovedVersion: invoices.accountingApprovedVersion,
      accountingApprovalRevokedAt: invoices.accountingApprovalRevokedAt,
      qbSyncStatus: invoices.qbSyncStatus,
      qbInvoiceId: invoices.qbInvoiceId,
      externalAccountingId: invoices.externalAccountingId,
      lastQbSyncedVersion: invoices.lastQbSyncedVersion,
      importSource: invoices.importSource,
      importedAt: invoices.importedAt,
      isHistorical: invoices.isHistorical,
      historicalArState: invoices.historicalArState,
      historicalArSourceBalanceCents: invoices.historicalArSourceBalanceCents,
      historicalArApprovedAt: invoices.historicalArApprovedAt,
      historicalArApprovedByUserId: invoices.historicalArApprovedByUserId,
      historicalArApprovalEvidence: invoices.historicalArApprovalEvidence,
      status: invoices.status,
      totalCents: invoices.totalCents,
      currency: invoices.currency,
    })
    .from(invoices)
    .leftJoin(orders, and(eq(orders.id, invoices.orderId), eq(orders.organizationId, organizationId)))
    .where(
      and(
        eq(invoices.organizationId, organizationId),
        eq(canonicalInvoiceCustomerId, customerId),
        inArray(invoices.orderId, orderIds),

      ),
    );

  const paymentsByInvoiceId = await loadInvoicePayments(organizationId, rows.map((row) => row.id));
  const byOrderId = new Map<string, OrderPortalInvoiceSummaryDto>();
  for (const row of rows.filter(isInvoiceCustomerVisible) as OrderInvoiceSummaryRow[]) {
    if (!row.orderId) continue;
    const accounting = normalizeInvoiceAccountingDisplay({
      ...row,
      payments: (paymentsByInvoiceId.get(row.id) ?? []).map((payment) => ({
        id: payment.id,
        status: payment.status,
        amountCents: Number(payment.amountCents || 0),
      })),
    });
    const current = byOrderId.get(row.orderId) ?? {
      invoiceCount: 0,
      openInvoiceCount: 0,
      paidInvoiceCount: 0,
      amountDue: 0,
      total: 0,
      currency: String(row.currency || "USD"),
    };
    current.invoiceCount += 1;
    current.amountDue += centsToMoney(accounting.remainingCents);
    current.total += centsToMoney(row.totalCents);
    if (accounting.remainingCents <= 0) current.paidInvoiceCount += 1;
    else current.openInvoiceCount += 1;
    byOrderId.set(row.orderId, current);
  }

  for (const summary of Array.from(byOrderId.values())) {
    summary.amountDue = Math.round(summary.amountDue * 100) / 100;
    summary.total = Math.round(summary.total * 100) / 100;
  }
  return byOrderId;
}

function methodLabelForOrder(raw: unknown): string | null {
  const method = normalizeStatus(raw);
  if (!method) return null;
  if (method === "pickup") return "Pickup";
  if (method === "ship") return "Shipping";
  if (method === "deliver" || method === "delivery") return "Delivery";
  return "Fulfillment";
}

export function buildFulfillmentSummary(
  order: OrderPortalRow,
  orderShipments: ShipmentPortalRow[],
  pickupTicket: PickupTicketPortalRow | null,
): OrderPortalFulfillmentSummaryDto {
  const method = normalizeStatus(order.shippingMethod);
  const fulfillment = normalizeStatus(order.fulfillmentStatus);
  const activeShipments = orderShipments.filter((shipment) => !["voided", "cancelled", "canceled"].includes(normalizeStatus(shipment.status)));
  const dispatched = activeShipments.filter(shipment => normalizeStatus(shipment.status) === 'shipped');
  const shippedShipment = dispatched[0];
  const trackingPackages: ShipmentTrackingPackage[] = dispatched.flatMap(shipment => shipment.trackingPackages ?? []);
  // Only true pre-shipment historical Orders use the legacy fallback. Do not resurrect voided labels.
  if (orderShipments.length === 0 && order.trackingNumber?.trim()) trackingPackages.push({ shipmentId: null, packageId: null,
    carrier: null, serviceLevel: null, trackingNumber: order.trackingNumber.trim(), trackingUrl: null, status: 'unavailable', lastCarrierUpdateAt: null,
    lastCheckedAt: null, estimatedDeliveryDate: null, deliveredAt: null, updatesUnavailable: true });
  const trackingNumber = trackingPackages.length === 1 ? trackingPackages[0].trackingNumber : null;
  const shippedAt = shippedShipment?.shippedAt || (!orderShipments.length ? order.shippedAt : null);
  const pickupStatus = normalizeStatus(pickupTicket?.status);

  let statusLabel = "Not ready";
  if (pickupTicket?.pickedUpAt || pickupStatus === "picked_up" || (method === "pickup" && fulfillment === "delivered")) {
    statusLabel = "Picked up";
  } else if (fulfillment === "shipped" || fulfillment === "delivered" || activeShipments.some(shipment => normalizeStatus(shipment.status) === "shipped")) {
    statusLabel = orderShippingProgressLabel(fulfillment, activeShipments.some(shipment => normalizeStatus(shipment.status) === "shipped"));
  } else if (pickupTicket?.readyAt || pickupStatus === "ready" || (method === "pickup" && fulfillment === "packed")) {
    statusLabel = "Ready for pickup";
  } else if (method !== "pickup" && fulfillment === "packed") {
    statusLabel = "Ready to ship";
  }

  return {
    methodLabel: methodLabelForOrder(order.shippingMethod),
    statusLabel,
    trackingNumber,
    trackingUrl: carrierTrackingUrl(trackingPackages[0]?.carrier, trackingNumber),
    trackingPackages,
    shippedAt: toIso(shippedAt),
    pickupReadyAt: toIso(pickupTicket?.readyAt),
  };
}

function mapOrderDetail(
  order: OrderPortalRow,
  lineItems: OrderLineItemPortalRow[],
  orderShipments: ShipmentPortalRow[],
  pickupTicket: PickupTicketPortalRow | null,
  proofVersions: Array<{ lineItemId: string; status: string; versionNumber: number }>,
  invoiceSummary: OrderPortalInvoiceSummaryDto | null,
): OrderPortalDetailDto {
  const proofSummary = buildProofSummary(
    lineItems.map((lineItem) => ({
      id: lineItem.id,
      requiresProofApproval: Boolean(lineItem.requiresProofApproval),
      approvedProofVersionId: lineItem.approvedProofVersionId ?? null,
    })),
    proofVersions,
  );
  const fulfillmentSummary = buildFulfillmentSummary(order, orderShipments, pickupTicket);
  const displayStatus = mapPortalOrderStatus({
    state: order.state,
    status: order.status,
    statusPillValue: order.statusPillValue,
    fulfillmentStatus: order.fulfillmentStatus,
    shippingMethod: order.shippingMethod,
    proofActionRequired: proofSummary.actionRequired,
  });
  const customerLineItems = getCustomerVisibleBundleLines(lineItems);
  const safeLineItems = customerLineItems.map((lineItem) => ({
    id: lineItem.id,
    name: lineItem.description,
    description: null,
    quantity: Number(lineItem.quantity || 0),
    dimensions: {
      width: lineItem.width == null ? null : Number(lineItem.width),
      height: lineItem.height == null ? null : Number(lineItem.height),
    },
    displayStatus: mapPortalLineItemStatus({
      status: lineItem.status,
      workflowState: lineItem.workflowState,
      requiresProofApproval: Boolean(lineItem.requiresProofApproval),
      approvedProofVersionId: lineItem.approvedProofVersionId ?? null,
      proofStatuses: proofVersions.filter((version) => version.lineItemId === lineItem.id).map((version) => version.status),
      fulfillmentStatus: order.fulfillmentStatus,
    }),
    proofStatus: lineItem.requiresProofApproval ? (lineItem.approvedProofVersionId ? "Approved" : "Awaiting proof approval") : null,
    fulfillmentStatusLabel: fulfillmentSummary.statusLabel,
  }));

  return {
    id: order.id,
    orderNumber: String(order.orderNumber),
    displayNumber: resolveDocumentDisplayNumber({
      displayNumber: order.displayNumber,
      numberCore: order.numberCore,
      legacyNumber: order.orderNumber,
    }),
    numberCore: order.numberCore,
    jobLabel: order.label?.trim() || null,
    customerPoNumber: order.poNumber ?? null,
    deadlineLabel: order.dueDate ? formatOrderDeadline(order.deadlineJson?.accepted,order.dueDate) : null,
    requestedDeadlineLabel: order.deadlineJson?.requested ? formatOrderDeadline(order.deadlineJson.requested) : null,
    createdAt: toIso(order.createdAt),
    updatedAt: toIso(order.updatedAt),
    displayStatus,
    rawStatus: null,
    total: toMoney(order.total),
    itemCount: getBillableBundleRoots(lineItems).length,
    proofStatusSummary: proofSummary,
    fulfillmentSummary,
    lineItems: safeLineItems,
    invoiceSummary,
  };
}

function mapOrderList(detail: OrderPortalDetailDto): OrderPortalListDto {
  const { lineItems: _lineItems, invoiceSummary: _invoiceSummary, ...listDto } = detail;
  return listDto;
}

async function loadOrderLineItems(orderIds: string[]) {
  if (orderIds.length === 0) return new Map<string, OrderLineItemPortalRow[]>();

  const rows = await db
    .select({
      id: orderLineItems.id,
      orderId: orderLineItems.orderId,
      description: orderLineItems.description,
      width: orderLineItems.width,
      height: orderLineItems.height,
      quantity: orderLineItems.quantity,
      status: orderLineItems.status,
      workflowState: orderLineItems.workflowState,
      requiresProofApproval: orderLineItems.requiresProofApproval,
      approvedProofVersionId: orderLineItems.approvedProofVersionId,
      sortOrder: orderLineItems.sortOrder,
      createdAt: orderLineItems.createdAt,
      parentLineItemId: orderLineItems.parentLineItemId,
      lineItemRole: orderLineItems.lineItemRole,
      childDisplayMode: orderLineItems.childDisplayMode,
    })
    .from(orderLineItems)
    .where(inArray(orderLineItems.orderId, orderIds))
    .orderBy(asc(orderLineItems.sortOrder), asc(orderLineItems.createdAt));

  const byOrderId = new Map<string, OrderLineItemPortalRow[]>();
  for (const row of rows) {
    const list = byOrderId.get(row.orderId) ?? [];
    list.push(row);
    byOrderId.set(row.orderId, list);
  }
  return byOrderId;
}

async function loadProofVersions(organizationId: string, lineItemIds: string[]) {
  if (lineItemIds.length === 0) return new Map<string, Array<{ lineItemId: string; status: string; versionNumber: number }>>();

  const rows = await db
    .select({
      lineItemId: lineItemProofVersions.lineItemId,
      status: lineItemProofVersions.status,
      versionNumber: sql<number>`coalesce(${lineItemProofVersions.customerVersionNumber}, ${lineItemProofVersions.versionNumber})`,
    })
    .from(lineItemProofVersions)
    .where(and(eq(lineItemProofVersions.organizationId, organizationId), inArray(lineItemProofVersions.lineItemId, lineItemIds), isNotNull(lineItemProofVersions.sentAt)));

  const byLineItemId = new Map<string, Array<{ lineItemId: string; status: string; versionNumber: number }>>();
  for (const row of rows) {
    const list = byLineItemId.get(row.lineItemId) ?? [];
    list.push(row);
    byLineItemId.set(row.lineItemId, list);
  }
  return byLineItemId;
}

export async function listPortalOrders(req: Request): Promise<OrderPortalListDto[]> {
  const scope = getPortalScope(req);
  const rows = await db
    .select({
      id: orders.id,
      orderNumber: orders.orderNumber,
      displayNumber: orders.displayNumber,
      numberCore: orders.numberCore,
      label: orders.label,
      poNumber: orders.poNumber,
      dueDate: orders.dueDate,
      deadlineJson: orders.deadlineJson,
      createdAt: orders.createdAt,
      updatedAt: orders.updatedAt,
      status: orders.status,
      state: orders.state,
      statusPillValue: orders.statusPillValue,
      total: orders.total,
      fulfillmentStatus: orders.fulfillmentStatus,
      shippingMethod: orders.shippingMethod,
      shippedAt: orders.shippedAt,
      trackingNumber: orders.trackingNumber,
    })
    .from(orders)
    .where(and(eq(orders.organizationId, scope.organizationId), eq(orders.customerId, scope.customerId)))
    .orderBy(desc(orders.createdAt));

  const orderIds = rows.map((row) => row.id);
  const lineItemsByOrderId = await loadOrderLineItems(orderIds);
  const allLineItemIds = Array.from(lineItemsByOrderId.values()).flat().map((lineItem) => lineItem.id);
  const proofVersionsByLineItemId = await loadProofVersions(scope.organizationId, allLineItemIds);
  const shipmentsByOrderId = await loadPortalShipments(scope.organizationId, scope.customerId, orderIds);
  const pickupTicketsByOrderId = await loadPickupTicketsForOrders(scope.organizationId, orderIds);
  const invoiceSummariesByOrderId = await loadInvoiceSummariesForOrders(scope.organizationId, scope.customerId, orderIds);

  return rows.map((order) => {
    const lineItems = lineItemsByOrderId.get(order.id) ?? [];
    const proofVersions = lineItems.flatMap((lineItem) => proofVersionsByLineItemId.get(lineItem.id) ?? []);
    return mapOrderList(
      mapOrderDetail(
        order,
        lineItems,
        shipmentsByOrderId.get(order.id) ?? [],
        pickupTicketsByOrderId.get(order.id) ?? null,
        proofVersions,
        invoiceSummariesByOrderId.get(order.id) ?? null,
      ),
    );
  });
}

export async function getPortalOrder(req: Request, orderId: string): Promise<OrderPortalDetailDto | null> {
  const scope = getPortalScope(req);
  const [order] = await db
    .select({
      id: orders.id,
      orderNumber: orders.orderNumber,
      displayNumber: orders.displayNumber,
      numberCore: orders.numberCore,
      label: orders.label,
      poNumber: orders.poNumber,
      dueDate: orders.dueDate,
      deadlineJson: orders.deadlineJson,
      createdAt: orders.createdAt,
      updatedAt: orders.updatedAt,
      status: orders.status,
      state: orders.state,
      statusPillValue: orders.statusPillValue,
      total: orders.total,
      fulfillmentStatus: orders.fulfillmentStatus,
      shippingMethod: orders.shippingMethod,
      shippedAt: orders.shippedAt,
      trackingNumber: orders.trackingNumber,
    })
    .from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.organizationId, scope.organizationId), eq(orders.customerId, scope.customerId)))
    .limit(1);

  if (!order) return null;

  const lineItemsByOrderId = await loadOrderLineItems([order.id]);
  const lineItems = lineItemsByOrderId.get(order.id) ?? [];
  const proofVersionsByLineItemId = await loadProofVersions(scope.organizationId, lineItems.map((lineItem) => lineItem.id));
  const shipmentsByOrderId = await loadPortalShipments(scope.organizationId, scope.customerId, [order.id]);
  const pickupTicketsByOrderId = await loadPickupTicketsForOrders(scope.organizationId, [order.id]);
  const invoiceSummariesByOrderId = await loadInvoiceSummariesForOrders(scope.organizationId, scope.customerId, [order.id]);
  const proofVersions = lineItems.flatMap((lineItem) => proofVersionsByLineItemId.get(lineItem.id) ?? []);
  return mapOrderDetail(
    order,
    lineItems,
    shipmentsByOrderId.get(order.id) ?? [],
    pickupTicketsByOrderId.get(order.id) ?? null,
    proofVersions,
    invoiceSummariesByOrderId.get(order.id) ?? null,
  );
}

function safeQuoteDisplayOptions(selectedOptions: unknown): string[] {
  if (!Array.isArray(selectedOptions)) return [];
  return selectedOptions
    .map((option) => {
      if (!option || typeof option !== "object") return null;
      const optionName = String((option as any).optionName || "").trim();
      const value = (option as any).value;
      if (!optionName || value == null || typeof value === "object") return null;
      return `${optionName}: ${String(value)}`.slice(0, 120);
    })
    .filter((value): value is string => Boolean(value));
}

export function mapQuoteDetail(
  quote: QuotePortalRow,
  lineItems: QuoteLineItemPortalRow[],
  workflowState: QuoteWorkflowPortalRow | null = null,
  customerPoNumber: string | null = null,
): QuotePortalDetailDto {
  const displayStatus = mapPortalQuoteStatus({
    status: quote.status,
    validUntil: quote.validUntil,
    convertedToOrderId: quote.convertedToOrderId,
    workflowStatus: workflowState?.status,
  });
  const customerLineItems = projectCommercialDocumentLines(lineItems, (line) => Math.round(toMoney(line.linePrice) * 100));
  const mappedLineItems = customerLineItems.map(({ line: lineItem, totalCents }) => {
    const quantity = Math.max(1, Number(lineItem.quantity || 0));
    const lineTotal = totalCents / 100;
    return {
      id: lineItem.id,
      name: customLineTitle(lineItem.specsJson) || lineItem.productName,
      description: lineItem.description ? String(lineItem.description) : null,
      quantity,
      dimensions: {
        width: lineItem.width == null ? null : Number(lineItem.width),
        height: lineItem.height == null ? null : Number(lineItem.height),
      },
      unitPrice: quoteDisplayUnitPriceCents(totalCents, quantity) / 100,
      lineTotal,
      displayOptions: safeQuoteDisplayOptions(lineItem.selectedOptions),
    };
  });
  return {
    id: quote.id,
    quoteNumber: quote.quoteNumber == null ? null : Number(quote.quoteNumber),
    displayNumber: resolveDocumentDisplayNumber({
      displayNumber: quote.displayNumber,
      numberCore: quote.numberCore,
      legacyNumber: quote.quoteNumber,
    }),
    numberCore: quote.numberCore,
    jobLabel: quote.label?.trim() || null,
    customerNotes: quote.customerNotes?.trim() || null,
    customerPoNumber,
    createdAt: toIso(quote.createdAt),
    validUntil: toIso(quote.validUntil),
    displayStatus,
    total: toMoney(quote.totalPrice),
    itemCount: mappedLineItems.length,
    customerVisibleActions: mapQuoteActions(displayStatus),
    subtotal: toMoney(quote.subtotal),
    tax: toMoney(quote.taxAmount),
    fulfillmentLabel: quoteFulfillmentLabel(quote.shippingMethod),
    shippingLabel: quoteShippingChargeLabel(quote.shippingMethod),
    shipping: Math.max(0, Number(quote.shippingCents || 0)) / 100,
    discount: toMoney(quote.discountAmount),
    lineItems: mappedLineItems,
    expirationSummary: buildQuoteExpirationSummary(quote.validUntil, displayStatus),
  };
}

function mapQuoteList(detail: QuotePortalDetailDto): QuotePortalListDto {
  const { subtotal: _subtotal, tax: _tax, fulfillmentLabel: _fulfillment, shippingLabel: _shippingLabel,
    shipping: _shipping, discount: _discount, lineItems: _lineItems, expirationSummary: _expirationSummary, ...listDto } = detail;
  return listDto;
}

async function loadQuoteLineItems(quoteIds: string[]) {
  if (quoteIds.length === 0) return new Map<string, QuoteLineItemPortalRow[]>();

  const rows = await db
    .select({
      id: quoteLineItems.id,
      quoteId: quoteLineItems.quoteId,
      productName: quoteLineItems.productName,
      specsJson: quoteLineItems.specsJson,
      description: quoteLineItems.description,
      width: quoteLineItems.width,
      height: quoteLineItems.height,
      quantity: quoteLineItems.quantity,
      linePrice: quoteLineItems.linePrice,
      selectedOptions: quoteLineItems.selectedOptions,
      parentLineItemId: quoteLineItems.parentLineItemId,
      lineItemRole: quoteLineItems.lineItemRole,
      childDisplayMode: quoteLineItems.childDisplayMode,
      displayOrder: quoteLineItems.displayOrder,
      createdAt: quoteLineItems.createdAt,
    })
    .from(quoteLineItems)
    .where(and(inArray(quoteLineItems.quoteId, quoteIds), eq(quoteLineItems.status, "active")))
    .orderBy(asc(quoteLineItems.displayOrder), asc(quoteLineItems.createdAt));

  const byQuoteId = new Map<string, QuoteLineItemPortalRow[]>();
  for (const row of rows) {
    if (!row.quoteId) continue;
    const list = byQuoteId.get(row.quoteId) ?? [];
    list.push(row);
    byQuoteId.set(row.quoteId, list);
  }
  return byQuoteId;
}

/**
 * The customer ID is deliberately resolved exclusively from the portal
 * session.  This avoids a customer-supplied ID becoming an authorization
 * input while keeping staff preview on the same scoped read path.
 */
export async function getPortalCustomerStatement(req: Request): Promise<PortalCustomerStatementDto> {
  const scope = getPortalScope(req);
  return getCustomerStatement({ organizationId: scope.organizationId, customerId: scope.customerId });
}

export async function getPortalCustomerStatementPdf(req: Request): Promise<PortalCustomerStatementPdfResult> {
  const statement = await getPortalCustomerStatement(req);
  return {
    bytes: await generateCustomerStatementPdfBytes(statement),
    filename: customerStatementPdfFilename(statement),
  };
}

async function loadConvertedQuotePurchaseOrders(scope: Pick<PortalScope, "organizationId" | "customerId">, quoteRows: QuotePortalRow[]) {
  const convertedOrderIds = Array.from(new Set(
    quoteRows.map((quote) => quote.convertedToOrderId).filter((id): id is string => Boolean(id)),
  ));
  if (convertedOrderIds.length === 0) return new Map<string, string | null>();

  const rows = await db
    .select({ id: orders.id, poNumber: orders.poNumber })
    .from(orders)
    .where(and(
      eq(orders.organizationId, scope.organizationId),
      eq(orders.customerId, scope.customerId),
      inArray(orders.id, convertedOrderIds),
    ));

  return new Map(rows.map((order) => [order.id, order.poNumber?.trim() || null]));
}

async function loadQuoteWorkflowStates(quoteIds: string[]) {
  if (quoteIds.length === 0) return new Map<string, QuoteWorkflowPortalRow>();

  const rows = await db
    .select({
      quoteId: quoteWorkflowStates.quoteId,
      status: quoteWorkflowStates.status,
      customerNotes: quoteWorkflowStates.customerNotes,
      rejectionReason: quoteWorkflowStates.rejectionReason,
    })
    .from(quoteWorkflowStates)
    .where(inArray(quoteWorkflowStates.quoteId, quoteIds));

  return new Map(rows.map((row) => [row.quoteId, row]));
}

function countQuoteStatuses(rows: Array<{ status?: unknown; workflowStatus?: unknown }>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of rows) {
    const status = normalizeStatus(row.status) || "unknown";
    counts[status] = (counts[status] ?? 0) + 1;
  }
  return counts;
}

function countQuoteWorkflowStatuses(rows: Array<{ workflowStatus?: unknown }>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of rows) {
    const status = normalizeStatus(row.workflowStatus) || "none";
    counts[status] = (counts[status] ?? 0) + 1;
  }
  return counts;
}

function logPortalQuoteHydrationDiagnostics(args: {
  scope: PortalScope;
  beforeCount: number;
  visibleCount: number;
  excludedRows: Array<{ status?: unknown; workflowStatus?: unknown; visibleInCustomerPortal?: unknown }>;
}) {
  if (args.visibleCount > 0) return;

  console.info("[Portal Quotes] scoped quote hydration returned no visible quotes", {
    organizationId: args.scope.organizationId,
    portalCustomerId: args.scope.customerId,
    portalContactId: args.scope.contactId,
    beforeVisibilityFilter: args.beforeCount,
    afterVisibilityFilter: args.visibleCount,
    excludedStatusCounts: countQuoteStatuses(args.excludedRows),
    excludedWorkflowStatusCounts: countQuoteWorkflowStatuses(args.excludedRows),
  });
}

type PortalQuoteTraceRow = {
  id: string;
  status?: unknown;
  workflowStatus?: unknown;
  visibleInCustomerPortal?: unknown;
};

function portalQuoteTraceEnabled(req: Request): boolean {
  const queryValue = String((req as any).query?.tracePortalQuotes || "").toLowerCase();
  return queryValue === "1" || queryValue === "true" || process.env.PORTAL_QUOTE_HYDRATION_TRACE === "1";
}

function summarizePortalQuoteTraceRows(rows: PortalQuoteTraceRow[]) {
  return rows.map((row) => ({
    id: row.id,
    status: normalizeStatus(row.status) || "unknown",
    workflowStatus: normalizeStatus(row.workflowStatus) || "none",
    visibleInCustomerPortal: row.visibleInCustomerPortal === true,
  }));
}

async function countOrgQuoteRowsBeforeCustomerFilter(organizationId: string): Promise<number | null> {
  try {
    const [row] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(quotes)
      .where(eq(quotes.organizationId, organizationId));
    return Number(row?.count ?? 0);
  } catch (error) {
    console.warn("PORTAL_QUOTE_HYDRATION_TRACE org quote prefilter count failed", {
      message: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

async function logPortalQuoteHydrationTrace(args: {
  req: Request;
  scope: PortalScope;
  scopedRows: PortalQuoteTraceRow[];
  visibleRows: PortalQuoteTraceRow[];
  dtoCount: number;
}) {
  if (!portalQuoteTraceEnabled(args.req)) return;

  const beforeCustomerFilterCount = await countOrgQuoteRowsBeforeCustomerFilter(args.scope.organizationId);
  const scopedRows = summarizePortalQuoteTraceRows(args.scopedRows);
  const visibleRows = summarizePortalQuoteTraceRows(args.visibleRows);

  console.info("PORTAL_QUOTE_HYDRATION_TRACE", {
    requestPath: args.req.originalUrl || args.req.path,
    authenticatedPortalUserId: args.scope.userId,
    resolvedOrganizationId: args.scope.organizationId,
    resolvedPortalCustomerId: args.scope.customerId,
    resolvedPortalContactId: args.scope.contactId,
    beforeCustomerFilterCount,
    afterCustomerTenantScopeCount: args.scopedRows.length,
    afterVisibilityFilterCount: args.visibleRows.length,
    scopedStatusCounts: countQuoteStatuses(args.scopedRows),
    scopedWorkflowStatusCounts: countQuoteWorkflowStatuses(args.scopedRows),
    visibleStatusCounts: countQuoteStatuses(args.visibleRows),
    visibleWorkflowStatusCounts: countQuoteWorkflowStatuses(args.visibleRows),
    scopedRows,
    visibleRows,
    dtoMappingRan: true,
    dtoCount: args.dtoCount,
  });
}

export async function listPortalQuotes(req: Request): Promise<QuotePortalListDto[]> {
  const scope = getPortalScope(req);
  const rows = await db
    .select({
      id: quotes.id,
      organizationId: quotes.organizationId,
      customerId: quotes.customerId,
      contactId: quotes.contactId,
      quoteNumber: quotes.quoteNumber,
      displayNumber: quotes.displayNumber,
      numberCore: quotes.numberCore,
      label: quotes.label,
      customerNotes: quotes.customerNotes,
      createdAt: quotes.createdAt,
      validUntil: quotes.validUntil,
      status: quotes.status,
      visibleInCustomerPortal: quotes.visibleInCustomerPortal,
      subtotal: quotes.subtotal,
      shippingMethod: quotes.shippingMethod,
      shippingCents: quotes.shippingCents,
      discountAmount: quotes.discountAmount,
      taxAmount: quotes.taxAmount,
      totalPrice: quotes.totalPrice,
      convertedToOrderId: quotes.convertedToOrderId,
    })
    .from(quotes)
    .where(and(eq(quotes.organizationId, scope.organizationId), eq(quotes.customerId, scope.customerId)))
    .orderBy(desc(quotes.createdAt));

  const lineItemsByQuoteId = await loadQuoteLineItems(rows.map((row) => row.id));
  const workflowStatesByQuoteId = await loadQuoteWorkflowStates(rows.map((row) => row.id));
  const rowsWithWorkflow = rows.map((quote) => ({
    quote,
    workflowState: workflowStatesByQuoteId.get(quote.id) ?? null,
  }));
  const visibleRows = rowsWithWorkflow.filter(({ quote, workflowState }) =>
    isPortalQuoteInCustomerScope(quote, scope) &&
    isPortalQuoteVisibleToCustomer({
      status: quote.status,
      convertedToOrderId: quote.convertedToOrderId,
      workflowStatus: workflowState?.status,
      visibleInCustomerPortal: quote.visibleInCustomerPortal,
    }),
  );
  logPortalQuoteHydrationDiagnostics({
    scope,
    beforeCount: rows.length,
    visibleCount: visibleRows.length,
    excludedRows: rowsWithWorkflow
      .filter(({ quote }) => !visibleRows.some((visible) => visible.quote.id === quote.id))
      .map(({ quote, workflowState }) => ({
        status: quote.status,
        workflowStatus: workflowState?.status,
        visibleInCustomerPortal: quote.visibleInCustomerPortal,
      })),
  });

  const convertedOrderPoById = await loadConvertedQuotePurchaseOrders(scope, visibleRows.map(({ quote }) => quote));
  const dtoRows = visibleRows.map(({ quote, workflowState }) =>
    mapQuoteList(mapQuoteDetail(
      quote,
      lineItemsByQuoteId.get(quote.id) ?? [],
      workflowState,
      quote.convertedToOrderId ? convertedOrderPoById.get(quote.convertedToOrderId) ?? null : null,
    )),
  );
  await logPortalQuoteHydrationTrace({
    req,
    scope,
    scopedRows: rowsWithWorkflow.map(({ quote, workflowState }) => ({
      id: quote.id,
      status: quote.status,
      workflowStatus: workflowState?.status,
      visibleInCustomerPortal: quote.visibleInCustomerPortal,
    })),
    visibleRows: visibleRows.map(({ quote, workflowState }) => ({
      id: quote.id,
      status: quote.status,
      workflowStatus: workflowState?.status,
      visibleInCustomerPortal: quote.visibleInCustomerPortal,
    })),
    dtoCount: dtoRows.length,
  });
  return dtoRows;
}

export function portalQuoteDebugStatus(req: Request): 200 | 403 | 404 {
  if (process.env.NODE_ENV === 'production') return 404;
  const user = req.user as {role?:string; accountType?:string} | undefined;
  return user?.accountType !== 'PORTAL_CUSTOMER' && ['owner','admin','manager','employee'].includes(String(user?.role ?? '').toLowerCase()) ? 200 : 403;
}

export async function getPortalCustomerQuoteDebug(organizationId: string, customerId: string): Promise<PortalQuoteDebugDto> {
  const beforeCustomerFilterCount = await countOrgQuoteRowsBeforeCustomerFilter(organizationId);
  const rows = await db
    .select({
      id: quotes.id,
      organizationId: quotes.organizationId,
      customerId: quotes.customerId,
      contactId: quotes.contactId,
      quoteNumber: quotes.quoteNumber,
      displayNumber: quotes.displayNumber,
      numberCore: quotes.numberCore,
      label: quotes.label,
      customerNotes: quotes.customerNotes,
      createdAt: quotes.createdAt,
      validUntil: quotes.validUntil,
      status: quotes.status,
      visibleInCustomerPortal: quotes.visibleInCustomerPortal,
      subtotal: quotes.subtotal,
      shippingMethod: quotes.shippingMethod,
      shippingCents: quotes.shippingCents,
      discountAmount: quotes.discountAmount,
      taxAmount: quotes.taxAmount,
      totalPrice: quotes.totalPrice,
      convertedToOrderId: quotes.convertedToOrderId,
    })
    .from(quotes)
    .where(and(eq(quotes.organizationId, organizationId), eq(quotes.customerId, customerId)))
    .orderBy(desc(quotes.createdAt));

  const workflowStatesByQuoteId = await loadQuoteWorkflowStates(rows.map((row) => row.id));
  const rowsWithWorkflow = rows.map((quote) => ({
    quote,
    workflowState: workflowStatesByQuoteId.get(quote.id) ?? null,
  }));
  const visibleRows = rowsWithWorkflow.filter(({ quote, workflowState }) =>
    isPortalQuoteInCustomerScope(quote, { organizationId, customerId }) &&
    isPortalQuoteVisibleToCustomer({
      status: quote.status,
      convertedToOrderId: quote.convertedToOrderId,
      workflowStatus: workflowState?.status,
      visibleInCustomerPortal: quote.visibleInCustomerPortal,
    }),
  );

  return {
    organizationId,
    customerId,
    beforeCustomerFilterCount,
    afterCustomerTenantScopeCount: rows.length,
    afterVisibilityFilterCount: visibleRows.length,
    dtoCount: visibleRows.length,
    scopedStatusCounts: countQuoteStatuses(rowsWithWorkflow.map(({ quote, workflowState }) => ({ status: quote.status, workflowStatus: workflowState?.status }))),
    scopedWorkflowStatusCounts: countQuoteWorkflowStatuses(rowsWithWorkflow.map(({ workflowState }) => ({ workflowStatus: workflowState?.status }))),
    visibleStatusCounts: countQuoteStatuses(visibleRows.map(({ quote, workflowState }) => ({ status: quote.status, workflowStatus: workflowState?.status }))),
    visibleWorkflowStatusCounts: countQuoteWorkflowStatuses(visibleRows.map(({ workflowState }) => ({ workflowStatus: workflowState?.status }))),
    scopedRows: rowsWithWorkflow.map(({ quote, workflowState }) => ({
      id: quote.id,
      status: normalizeStatus(quote.status) || "unknown",
      workflowStatus: normalizeStatus(workflowState?.status) || "none",
      visibleInCustomerPortal: quote.visibleInCustomerPortal === true,
      contactId: quote.contactId ?? null,
    })),
    visibleRows: visibleRows.map(({ quote, workflowState }) => ({
      id: quote.id,
      status: normalizeStatus(quote.status) || "unknown",
      workflowStatus: normalizeStatus(workflowState?.status) || "none",
      visibleInCustomerPortal: quote.visibleInCustomerPortal === true,
      contactId: quote.contactId ?? null,
    })),
  };
}

export async function getPortalQuote(req: Request, quoteId: string): Promise<QuotePortalDetailDto | null> {
  const scope = getPortalScope(req);
  const [quote] = await db
    .select({
      id: quotes.id,
      organizationId: quotes.organizationId,
      customerId: quotes.customerId,
      contactId: quotes.contactId,
      quoteNumber: quotes.quoteNumber,
      displayNumber: quotes.displayNumber,
      numberCore: quotes.numberCore,
      label: quotes.label,
      customerNotes: quotes.customerNotes,
      createdAt: quotes.createdAt,
      validUntil: quotes.validUntil,
      status: quotes.status,
      visibleInCustomerPortal: quotes.visibleInCustomerPortal,
      subtotal: quotes.subtotal,
      shippingMethod: quotes.shippingMethod,
      shippingCents: quotes.shippingCents,
      discountAmount: quotes.discountAmount,
      taxAmount: quotes.taxAmount,
      totalPrice: quotes.totalPrice,
      convertedToOrderId: quotes.convertedToOrderId,
    })
    .from(quotes)
    .where(and(eq(quotes.id, quoteId), eq(quotes.organizationId, scope.organizationId), eq(quotes.customerId, scope.customerId)))
    .limit(1);

  if (!quote) return null;
  const workflowStatesByQuoteId = await loadQuoteWorkflowStates([quote.id]);
  const workflowState = workflowStatesByQuoteId.get(quote.id) ?? null;
  if (
    !isPortalQuoteInCustomerScope(quote, scope) ||
    !isPortalQuoteVisibleToCustomer({
      status: quote.status,
      convertedToOrderId: quote.convertedToOrderId,
      workflowStatus: workflowState?.status,
      visibleInCustomerPortal: quote.visibleInCustomerPortal,
    })
  ) {
    return null;
  }

  const lineItemsByQuoteId = await loadQuoteLineItems([quote.id]);
  const convertedOrderPoById = await loadConvertedQuotePurchaseOrders(scope, [quote]);
  return mapQuoteDetail(
    quote,
    lineItemsByQuoteId.get(quote.id) ?? [],
    workflowState,
    quote.convertedToOrderId ? convertedOrderPoById.get(quote.convertedToOrderId) ?? null : null,
  );
}

function sanitizePortalActionNote(value: unknown): string | null {
  const note = String(value || "").trim();
  if (!note) return null;
  return note.slice(0, 1000);
}

function portalCustomerName(scope: PortalScope): string | null {
  return scope.customer.companyName || scope.customer.email || null;
}

async function recordPortalQuoteFollowUp(
  tx: any,
  args: {
    scope: PortalScope;
    eventType: "QUOTE_APPROVED" | "QUOTE_DECLINED" | "QUOTE_REVISION_REQUESTED";
    quote: QuotePortalRow;
    order?: QuotePortalOrderSummaryDto | null;
    note?: string | null;
  },
): Promise<void> {
  const quoteLabel = customerQuoteReference(args.quote);
  const orderLabel = args.order?.orderNumber ? ` as order #${args.order.orderNumber}` : "";
  const titles = {
    QUOTE_APPROVED: `${quoteLabel} approved${orderLabel}`,
    QUOTE_DECLINED: `${quoteLabel} declined`,
    QUOTE_REVISION_REQUESTED: `Revision requested for ${quoteLabel.replace(/^Quote/, "quote")}`,
  } as const;

  await recordPortalFollowUpItem(tx, {
    organizationId: args.scope.organizationId,
    eventType: args.eventType,
    customerId: args.scope.customerId,
    customerName: portalCustomerName(args.scope),
    entityType: "quote",
    entityId: args.quote.id,
    relatedOrderId: args.order?.id ?? null,
    relatedQuoteId: args.quote.id,
    title: titles[args.eventType],
    description: args.note || null,
    actionUrl: args.order?.id ? `/orders/${args.order.id}` : `/quotes/${args.quote.id}`,
    metadata: {
      quoteNumber: args.quote.quoteNumber ?? null,
      orderNumber: args.order?.orderNumber ?? null,
    },
  });
}

async function recordPortalProofFollowUp(
  tx: any,
  args: {
    scope: PortalScope;
    eventType: "PROOF_APPROVED" | "PROOF_REJECTED" | "PROOF_REVISION_REQUESTED";
    proof: PortalProofRow;
    note?: string | null;
  },
): Promise<void> {
  const orderLabel = args.proof.orderNumber ? `#${args.proof.orderNumber}` : args.proof.orderId.slice(0, 8);
  const titles = {
    PROOF_APPROVED: `Proof approved for order ${orderLabel}`,
    PROOF_REJECTED: `Proof declined for order ${orderLabel}`,
    PROOF_REVISION_REQUESTED: `Proof revision requested for order ${orderLabel}`,
  } as const;

  await recordPortalFollowUpItem(tx, {
    organizationId: args.scope.organizationId,
    eventType: args.eventType,
    customerId: args.scope.customerId,
    customerName: portalCustomerName(args.scope),
    entityType: "proof",
    entityId: args.proof.id,
    relatedOrderId: args.proof.orderId,
    relatedProofId: args.proof.id,
    title: titles[args.eventType],
    description: args.note || null,
    actionUrl: `/orders/${args.proof.orderId}`,
    metadata: {
      orderNumber: args.proof.orderNumber,
      lineItemId: args.proof.lineItemId,
      proofVersionNumber: args.proof.versionNumber,
    },
  });
}

async function lockPortalQuoteAction(tx: Pick<typeof db, "execute">, quoteId: string) {
  // Quote actions create permanent state, so retries/double-clicks are serialized per quote.
  // This transaction-level advisory lock is independent of the migration lock and releases
  // automatically at transaction end; it avoids unbounded session-level locks.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`portal_quote_action:${quoteId}`}))`);
}

async function getScopedPortalQuoteRecord(scope: PortalScope, quoteId: string): Promise<(QuotePortalRow & Pick<typeof quotes.$inferSelect, 'conversionManifest'>) | null> {
  const [quote] = await db
    .select({
      id: quotes.id,
      organizationId: quotes.organizationId,
      customerId: quotes.customerId,
      contactId: quotes.contactId,
      quoteNumber: quotes.quoteNumber,
      displayNumber: quotes.displayNumber,
      numberCore: quotes.numberCore,
      label: quotes.label,
      customerNotes: quotes.customerNotes,
      createdAt: quotes.createdAt,
      validUntil: quotes.validUntil,
      status: quotes.status,
      visibleInCustomerPortal: quotes.visibleInCustomerPortal,
      subtotal: quotes.subtotal,
      shippingMethod: quotes.shippingMethod,
      shippingCents: quotes.shippingCents,
      discountAmount: quotes.discountAmount,
      taxAmount: quotes.taxAmount,
      totalPrice: quotes.totalPrice,
      convertedToOrderId: quotes.convertedToOrderId,
      conversionManifest: quotes.conversionManifest,
    })
    .from(quotes)
    .where(and(eq(quotes.id, quoteId), eq(quotes.organizationId, scope.organizationId), eq(quotes.customerId, scope.customerId)))
    .limit(1);

  if (!quote?.visibleInCustomerPortal) return null;
  return quote;
}

async function getPortalWorkflowState(quoteId: string): Promise<QuoteWorkflowPortalRow | null> {
  const workflowStates = await loadQuoteWorkflowStates([quoteId]);
  return workflowStates.get(quoteId) ?? null;
}

async function upsertPortalQuoteWorkflowState(
  quoteId: string,
  values: Partial<typeof quoteWorkflowStates.$inferInsert> & { status: string },
) {
  const [existing] = await db
    .select({ id: quoteWorkflowStates.id })
    .from(quoteWorkflowStates)
    .where(eq(quoteWorkflowStates.quoteId, quoteId))
    .limit(1);

  if (existing) {
    await db
      .update(quoteWorkflowStates)
      .set({ ...values, updatedAt: new Date() })
      .where(eq(quoteWorkflowStates.id, existing.id));
    return;
  }

  await db.insert(quoteWorkflowStates).values({ quoteId, ...values } as typeof quoteWorkflowStates.$inferInsert);
}

async function getConvertedOrderSummary(scope: PortalScope, quote: QuotePortalRow): Promise<QuotePortalOrderSummaryDto | null> {
  const orderWhere = quote.convertedToOrderId
    ? and(
        eq(orders.id, String(quote.convertedToOrderId)),
        eq(orders.organizationId, scope.organizationId),
        eq(orders.customerId, scope.customerId),
      )
    : and(eq(orders.quoteId, quote.id), eq(orders.organizationId, scope.organizationId), eq(orders.customerId, scope.customerId),
        // An intentional partial conversion never implies approval of the remaining lines.
        sql`not exists (select 1 from ${quotes} where ${quotes.id} = ${quote.id} and ${quotes.conversionManifest} is not null)`);

  const [order] = await db
    .select({
      id: orders.id,
      orderNumber: orders.orderNumber,
      displayNumber: orders.displayNumber,
      numberCore: orders.numberCore,
      status: orders.status,
      state: orders.state,
      statusPillValue: orders.statusPillValue,
      fulfillmentStatus: orders.fulfillmentStatus,
      shippingMethod: orders.shippingMethod,
    })
    .from(orders)
    .where(orderWhere)
    .limit(1);

  if (!order) return null;

  if (!quote.convertedToOrderId) {
    await db
      .update(quotes)
      .set({ convertedToOrderId: order.id })
      .where(and(eq(quotes.id, quote.id), eq(quotes.organizationId, scope.organizationId), isNull(quotes.conversionManifest), isNull(quotes.convertedToOrderId)));
  }

  return {
    id: order.id,
    orderNumber: order.orderNumber,
    displayNumber: resolveDocumentDisplayNumber({
      displayNumber: order.displayNumber,
      numberCore: order.numberCore,
      legacyNumber: order.orderNumber,
    }),
    displayStatus: mapPortalOrderStatus(order),
  };
}

function assertPortalQuoteCanApprove(quote: QuotePortalRow, workflowState: QuoteWorkflowPortalRow | null) {
  const displayStatus = mapPortalQuoteStatus({
    status: quote.status,
    validUntil: quote.validUntil,
    convertedToOrderId: quote.convertedToOrderId,
    workflowStatus: workflowState?.status,
  });

  if (displayStatus === "Expired") {
    throw new PortalAccessError(409, "This quote has expired and cannot be approved.");
  }
  if (displayStatus === "Unavailable" || displayStatus === "Declined" || displayStatus === "Revision Requested") {
    throw new PortalAccessError(409, "This quote is not available for approval.");
  }
  if (normalizeStatus(quote.status) === "draft") {
    throw new PortalAccessError(404, "Not found");
  }
}

function assertPortalQuoteCanDeclineOrRevise(quote: QuotePortalRow & { conversionManifest?: unknown }, workflowState: QuoteWorkflowPortalRow | null) {
  if (quote.conversionManifest) throw new PortalAccessError(409, "Order creation has already started for this quote.");
  const displayStatus = mapPortalQuoteStatus({
    status: quote.status,
    validUntil: quote.validUntil,
    convertedToOrderId: quote.convertedToOrderId,
    workflowStatus: workflowState?.status,
  });

  if (displayStatus === "Converted to Order" || displayStatus === "Unavailable") {
    throw new PortalAccessError(409, "This quote is not available for this action.");
  }
  if (normalizeStatus(quote.status) === "draft") {
    throw new PortalAccessError(404, "Not found");
  }
}

async function writePortalQuoteAudit(args: {
  req: Request;
  scope: PortalScope;
  quote: QuotePortalRow;
  actionType: string;
  description: string;
  oldValues?: Record<string, unknown>;
  newValues?: Record<string, unknown>;
}) {
  try {
    await db.insert(auditLogs).values({
      organizationId: args.scope.organizationId,
      userId: args.scope.userId,
      userName: getUserName((args.req as any).user),
      actionType: args.actionType,
      entityType: "quote",
      entityId: args.quote.id,
      entityName: args.quote.quoteNumber != null ? String(args.quote.quoteNumber) : args.quote.id,
      description: args.description,
      oldValues: args.oldValues,
      newValues: args.newValues,
      ipAddress: args.req.ip,
      userAgent: args.req.get("user-agent") || null,
    });
  } catch (error) {
    console.error("[Portal Quote Action] audit log failed", {
      quoteId: args.quote.id,
      actionType: args.actionType,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

async function getRequiredPortalQuoteActionResult(
  req: Request,
  quoteId: string,
  message: string,
  order?: QuotePortalOrderSummaryDto | null,
): Promise<QuotePortalActionResultDto> {
  const quote = await getPortalQuote(req, quoteId);
  if (!quote) {
    throw new PortalAccessError(404, "Not found");
  }
  return order ? { quote, order, message } : { quote, message };
}

export async function approvePortalQuote(req: Request, quoteId: string): Promise<QuotePortalActionResultDto | null> {
  await requirePortalAction(req, "quote");
  const scope = getPortalScope(req);
  const actorUserId = requirePortalUserId(scope);
  const note = sanitizePortalActionNote((req.body as any)?.note ?? (req.body as any)?.customerNotes);

  return db.transaction(async (tx) => {
    await lockPortalQuoteAction(tx, quoteId);
    const quote = await getScopedPortalQuoteRecord(scope, quoteId);
    if (!quote) return null;

    let workflowState = await getPortalWorkflowState(quote.id);
    const existingOrder = await getConvertedOrderSummary(scope, quote);
    if (existingOrder) {
      await upsertPortalQuoteWorkflowState(quote.id, {
        status: "customer_approved",
        approvedByCustomerUserId: scope.userId,
        customerNotes: note ?? workflowState?.customerNotes ?? null,
      });
      await recordPortalQuoteFollowUp(tx, {
        scope,
        eventType: "QUOTE_APPROVED",
        quote,
        order: existingOrder,
        note,
      });
      return getRequiredPortalQuoteActionResult(req, quote.id, "Quote has already been converted to an order.", existingOrder);
    }

    assertPortalQuoteCanApprove(quote, workflowState);

    let createdOrder: QuotePortalOrderSummaryDto | null = null;
    try {
      const order = await withOperationalEventScope(() => canonicalOrderOperations.convertQuoteToOrder({
        organizationId: scope.organizationId,
        actorUserId,
        quoteId: quote.id,
      }), { origin: 'portal' });
      createdOrder = {
        id: order.id,
        orderNumber: order.orderNumber,
        displayNumber: resolveDocumentDisplayNumber({
          displayNumber: order.displayNumber,
          numberCore: order.numberCore,
          legacyNumber: order.orderNumber,
        }),
        displayStatus: mapPortalOrderStatus(order),
      };
    } catch (error) {
      const freshQuote = await getScopedPortalQuoteRecord(scope, quoteId);
      const retryOrder = freshQuote ? await getConvertedOrderSummary(scope, freshQuote) : null;
      if (retryOrder) {
        createdOrder = retryOrder;
      } else {
        throw error;
      }
    }

    workflowState = await getPortalWorkflowState(quote.id);
    await withOperationalEventScope(async () => {
      const [updated] = await db.update(quotes).set({ status: "active" })
        .where(and(eq(quotes.id, quote.id), eq(quotes.organizationId, scope.organizationId), eq(quotes.customerId, scope.customerId)))
        .returning({ status: quotes.status });
      if (updated) stageQuoteApprovalTransition({ organizationId: scope.organizationId, quoteId: quote.id,
        previousStatus: quote.status, nextStatus: updated.status, origin: 'portal' });
    }, { origin: 'portal' });
    await upsertPortalQuoteWorkflowState(quote.id, {
      status: "customer_approved",
      approvedByCustomerUserId: scope.userId,
      customerNotes: note ?? workflowState?.customerNotes ?? null,
    });
    await writePortalQuoteAudit({
      req,
      scope,
      quote,
      actionType: "PORTAL_QUOTE_APPROVE",
      description: createdOrder
        ? `Customer approved quote and converted it to order ${createdOrder.orderNumber}`
        : "Customer approved quote",
      oldValues: { status: quote.status, workflowStatus: workflowState?.status ?? null },
      newValues: { status: "active", workflowStatus: "customer_approved", orderId: createdOrder?.id ?? null },
    });
    await recordPortalQuoteFollowUp(tx, {
      scope,
      eventType: "QUOTE_APPROVED",
      quote,
      order: createdOrder,
      note,
    });

    return getRequiredPortalQuoteActionResult(req, quote.id, "Quote approved and converted to an order.", createdOrder);
  });
}

export async function declinePortalQuote(req: Request, quoteId: string): Promise<QuotePortalActionResultDto | null> {
  await requirePortalAction(req, "quote");
  const scope = getPortalScope(req);
  const note = sanitizePortalActionNote((req.body as any)?.note ?? (req.body as any)?.reason);

  return db.transaction(async (tx) => {
    await lockPortalQuoteAction(tx, quoteId);
    const quote = await getScopedPortalQuoteRecord(scope, quoteId);
    if (!quote) return null;
    const workflowState = await getPortalWorkflowState(quote.id);

    if (mapPortalQuoteStatus({ status: quote.status, validUntil: quote.validUntil, convertedToOrderId: quote.convertedToOrderId, workflowStatus: workflowState?.status }) === "Declined") {
      await recordPortalQuoteFollowUp(tx, {
        scope,
        eventType: "QUOTE_DECLINED",
        quote,
        note,
      });
      return getRequiredPortalQuoteActionResult(req, quote.id, "This quote has already been declined.");
    }

    assertPortalQuoteCanDeclineOrRevise(quote, workflowState);
    const order = await getConvertedOrderSummary(scope, quote);
    if (order) throw new PortalAccessError(409, "This quote has already been converted to an order.");

    await withOperationalEventScope(async () => {
      const [updated] = await db.update(quotes).set({ status: "canceled" })
        .where(and(eq(quotes.id, quote.id), eq(quotes.organizationId, scope.organizationId), eq(quotes.customerId, scope.customerId),
          isNull(quotes.conversionManifest), isNull(quotes.convertedToOrderId)))
        .returning({ status: quotes.status });
      if (!updated) throw new PortalAccessError(409, "Order creation has already started for this quote.");
      stageQuoteApprovalTransition({ organizationId: scope.organizationId, quoteId: quote.id,
        previousStatus: quote.status, nextStatus: updated.status, origin: 'portal' });
    }, { origin: 'portal' });
    await upsertPortalQuoteWorkflowState(quote.id, {
      status: "rejected",
      rejectedByUserId: scope.userId,
      rejectionReason: note,
    });
    await writePortalQuoteAudit({
      req,
      scope,
      quote,
      actionType: "PORTAL_QUOTE_DECLINE",
      description: note ? "Customer declined quote with a note" : "Customer declined quote",
      oldValues: { status: quote.status, workflowStatus: workflowState?.status ?? null },
      newValues: { status: "canceled", workflowStatus: "rejected" },
    });
    await recordPortalQuoteFollowUp(tx, {
      scope,
      eventType: "QUOTE_DECLINED",
      quote,
      note,
    });

    return getRequiredPortalQuoteActionResult(req, quote.id, "Quote declined.");
  });
}

export async function requestPortalQuoteRevision(req: Request, quoteId: string): Promise<QuotePortalActionResultDto | null> {
  await requirePortalAction(req, "quote");
  const scope = getPortalScope(req);
  const note = sanitizePortalActionNote((req.body as any)?.note ?? (req.body as any)?.customerNotes);

  return db.transaction(async (tx) => {
    await lockPortalQuoteAction(tx, quoteId);
    const quote = await getScopedPortalQuoteRecord(scope, quoteId);
    if (!quote) return null;
    const workflowState = await getPortalWorkflowState(quote.id);

    if (
      mapPortalQuoteStatus({
        status: quote.status,
        validUntil: quote.validUntil,
        convertedToOrderId: quote.convertedToOrderId,
        workflowStatus: workflowState?.status,
      }) === "Revision Requested"
    ) {
      await recordPortalQuoteFollowUp(tx, {
        scope,
        eventType: "QUOTE_REVISION_REQUESTED",
        quote,
        note,
      });
      return getRequiredPortalQuoteActionResult(req, quote.id, "Your revision request has already been recorded.");
    }

    assertPortalQuoteCanDeclineOrRevise(quote, workflowState);
    const order = await getConvertedOrderSummary(scope, quote);
    if (order) throw new PortalAccessError(409, "This quote has already been converted to an order.");

    await upsertPortalQuoteWorkflowState(quote.id, {
      status: "customer_revision_requested",
      customerNotes: note,
    });
    await writePortalQuoteAudit({
      req,
      scope,
      quote,
      actionType: "PORTAL_QUOTE_REVISION_REQUEST",
      description: note ? "Customer requested quote revision with a note" : "Customer requested quote revision",
      oldValues: { status: quote.status, workflowStatus: workflowState?.status ?? null },
      newValues: { status: quote.status, workflowStatus: "customer_revision_requested" },
    });
    await recordPortalQuoteFollowUp(tx, {
      scope,
      eventType: "QUOTE_REVISION_REQUESTED",
      quote,
      note,
    });

    return getRequiredPortalQuoteActionResult(req, quote.id, "Revision request recorded.");
  });
}

export function toPortalErrorResponse(error: unknown): { statusCode: number; message: string } {
  if (error instanceof PortalPermissionError || error instanceof PortalAccessError || error instanceof GroupedStripeInitiationError || error instanceof StripeInvoiceClaimError) {
    return { statusCode: error.statusCode, message: error.message };
  }
  return { statusCode: 500, message: "Portal request failed" };
}
