import { useMutation, useQuery } from "@tanstack/react-query";
import { fileToBase64 } from "@/lib/uploads/fileToBase64";
import { PORTAL_ARTWORK_DEFAULT_MAX_BYTES, portalArtworkMimeType } from '@shared/portalArtworkUpload';

type PortalEnvelope<T> = {
  success: boolean;
  data?: T;
  message?: string;
  error?: string;
  code?: string;
  referenceId?: string;
};

export class PortalApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string, readonly referenceId?: string) {
    super(message);
  }
}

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
    orderingBlockedReason?: string | null;
    canRespondToQuotes: boolean;
    canRespondToProofs: boolean;
    canUploadFiles: boolean;
    canEditProfile: boolean;
  };
};

export type PortalImpersonationInvoiceDiagnostics = {
  invoiceNumber: string;
  customerName: string;
  contactName: string;
  portalAccessId: string;
  portalRole: string;
  invoiceStatus: string;
  customerReleased: boolean;
  accountingApproved: boolean;
  outstandingBalance: number;
  currency: string;
  customerInvoiceVisible: boolean;
  customerCanPayInvoices: boolean;
  selectedProvider: string | null;
  providerReadiness: "ready" | "unavailable" | "unverified";
  providerReason: string | null;
  customerCheckoutEligible: boolean;
  blockingReason: string | null;
  reasonCode: string | null;
  developerMayInitiatePayment: false;
  lastCheckoutFailure: string | null;
};

export type PortalStoreProductSummaryDto = {
  id: string;
  name: string;
  description: string | null;
  category: string | null;
  imageUrl: string | null;
  pricingAvailable: boolean;
  orderable: boolean;
};

export type PortalStoreCatalogDto = {
  items: PortalStoreProductSummaryDto[];
  categories: string[];
  hasMore: boolean;
  page: number;
};

export type PortalStoreCatalogFilters = { search: string; category: string | null; page: number };

export type PortalStoreOptionValue = string | number | boolean | string[];

export type PortalStoreOptionDto = {
  key: string;
  label: string;
  type: "boolean" | "checkbox" | "select" | "radio" | "multiselect" | "number" | "text" | "textarea";
  required: boolean;
  helpText: string | null;
  choices: Array<{ value: string; label: string; description: string | null }>;
  min: number | null;
  max: number | null;
  step: number | null;
};

export type PortalStoreProductDto = PortalStoreProductSummaryDto & {
  treeVersionId: string | null;
  artworkRequired: boolean;
  imageUrls: string[];
  measurementMode: string | null;
  dimensionsRequired: boolean;
  fixedDimensions: { widthIn: number; heightIn: number } | null;
  defaults: {
    quantity: number;
    widthIn: number | null;
    heightIn: number | null;
    selections: Record<string, PortalStoreOptionValue>;
  };
  options: PortalStoreOptionDto[];
};

export type PortalStorePriceRequest = {
  quantity: number;
  widthIn?: number;
  heightIn?: number;
  selections: Record<string, PortalStoreOptionValue>;
};

export type PortalStorePriceDto = {
  priceAvailable: boolean;
  unitPriceCents: number | null;
  totalCents: number | null;
  options: PortalStoreOptionDto[];
  effectiveSelections: Record<string, PortalStoreOptionValue>;
};

export type PortalCartLineDto = PortalStorePriceRequest & {
  id: string;
  productId: string;
  productName: string;
  treeVersionId: string;
  widthIn: number | null;
  heightIn: number | null;
  customTitle?: string | null;
};
export type PortalCartDto = {
  id: string | null;
  version: number;
  canOrder: boolean;
  orderingBlockedReason?: string | null;
  orderDetails?: import('@shared/portalStorefrontOrderDetails').PortalStorefrontOrderDetails;
  identifierPolicy?: import('@shared/orderIntakePolicy').OrderIdentifierPolicy;
  fulfillment?: import('@shared/portalStorefrontFulfillment').PortalStorefrontFulfillment;
  shipping?: {
    shippingCents: number;
    accountAddress: import('@shared/shippingDocuments').ShippingParty | null;
    blindShippingRequired: boolean;
  } | null;
  lines: PortalCartLineDto[];
  files: Array<{ id: string; lineId: string; fileName: string; sizeBytes: number }>;
};
export type PortalCartReviewDto = {
  cartVersion: number;
  reviewToken: string;
  currency: string;
  fulfillmentMethod: 'pickup' | 'ship';
  paymentTerms?: import('@shared/customerCommercialConfiguration').CustomerPaymentTerm;
  orderDetails?: import('@shared/portalStorefrontOrderDetails').PortalStorefrontOrderDetails;
  pickupLocation: { name: string; line1: string; line2: string | null; city: string; state: string; postalCode: string; country: string } | null;
  shipping?: {
    destination: import('@shared/shippingDocuments').ShippingParty;
    blindShipping: boolean;
    blindSender: import('@shared/shippingDocuments').ShippingParty | null;
    carrier: string | null;
    payer: 'company';
  } | null;
  lines: Array<{ id: string; productName: string; customTitle?: string | null; quantity: number; totalCents: number }>;
  subtotalCents: number;
  taxCents: number;
  shippingCents: number;
  totalCents: number;
};
export type PortalCartSubmitDto =
  | { status: 'placed'; orderId: string; orderNumber: string | number; totalCents: number; currency: string; artworkStatus: string; fulfillmentMethod?: 'pickup' | 'ship' }
  | { status: 'changed'; review: PortalCartReviewDto };

export function usePortalCart() {
  return useQuery({
    queryKey: ['/api/portal/cart'], queryFn: () => portalFetch<PortalCartDto>('/api/portal/cart'),
    refetchOnMount: 'always', refetchOnWindowFocus: 'always',
  });
}

export function portalCartRequest<T>(path: string, method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', body?: unknown) {
  return portalFetch<T>(`/api/portal/cart${path}`, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

export type PortalInvoiceDto = {
  paymentEligibility?: { payable: boolean; blockedReason: string | null; reasonCode?: string | null };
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

export type PortalCustomerStatementDto = {
  statementDate: string;
  organization: { companyName: string; email: string | null; phone: string | null; address: string | null };
  customer: { id: string; companyName: string; email: string | null; phone: string | null; billingAddress: string | null };
  summary: {
    outstandingCents: number;
    unappliedCreditCents: number;
    amountDueCents: number;
    agingCents: { current: number; oneToThirty: number; thirtyOneToSixty: number; sixtyOneToNinety: number; ninetyPlus: number; noDueDate: number };
  };
  openItems: Array<{ invoiceId: string; invoiceNumber: string; issueDate: string | null; dueDate: string | null; poNumber: string | null; orderNumber: string | null; originalCents: number; paidCents: number; sourceSettlementCents?: number; remainingCents: number; agingBucket: string }>;
  recentPayments: Array<{ id: string; invoiceId: string; amountCents: number; paidAt: string | null; method: string | null }>;
  unappliedCredits: Array<{ id: string; amountCents: number; sourceType: string; createdAt: string; reference: string | null; reason: string | null }>;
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

export type PortalOrderProofSummaryDto = {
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

export type PortalOrderFulfillmentSummaryDto = {
  trackingPackages?: import('@shared/shipmentTracking').ShipmentTrackingPackage[];
  methodLabel: string | null;
  statusLabel: string;
  trackingNumber: string | null;
  trackingUrl: string | null;
  shippedAt: string | null;
  pickupReadyAt: string | null;
};

export type PortalOrderInvoiceSummaryDto = {
  invoiceCount: number;
  openInvoiceCount: number;
  paidInvoiceCount: number;
  amountDue: number;
  total: number;
  currency: string;
};

export type PortalOrderListDto = {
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
  proofStatusSummary: PortalOrderProofSummaryDto;
  fulfillmentSummary: PortalOrderFulfillmentSummaryDto;
};

export type PortalOrderDetailDto = PortalOrderListDto & {
  lineItems: Array<{
    id: string;
    name: string;
    description: string | null;
    quantity: number;
    dimensions: { width: number | null; height: number | null };
    displayStatus: string;
    proofStatus: string | null;
    fulfillmentStatusLabel: string | null;
  }>;
  invoiceSummary: PortalOrderInvoiceSummaryDto | null;
};

export type PortalQuoteActionsDto = {
  canView: boolean;
  canApprove: boolean;
  canDecline: boolean;
  canRequestRevision: boolean;
  disabledReason: string | null;
};

export type PortalQuoteExpirationSummaryDto = {
  expired: boolean;
  expirationLabel: string;
  validUntil: string | null;
};

export type PortalQuoteListDto = {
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
  customerVisibleActions: PortalQuoteActionsDto;
};

export type PortalQuoteDetailDto = PortalQuoteListDto & {
  subtotal: number;
  tax: number;
  fulfillmentLabel: string;
  shippingLabel: string;
  shipping: number;
  discount: number;
  lineItems: Array<{
    id: string;
    name: string;
    description: string | null;
    quantity: number;
    dimensions: { width: number | null; height: number | null };
    unitPrice: number;
    lineTotal: number;
    displayOptions: string[];
  }>;
  expirationSummary: PortalQuoteExpirationSummaryDto;
};

export type PortalQuoteAction = "approve" | "decline" | "request_revision";

export type PortalQuoteActionResultDto = {
  quote: PortalQuoteDetailDto;
  order?: {
    id: string;
    orderNumber: string;
    displayNumber: string;
    displayStatus: string;
  };
  message: string;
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

export type PortalProfileUpdatePayload = {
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

export type PortalDashboardFileDto = PortalFileDto & {
  entityType: "invoice" | "order" | "quote";
  entityId: string;
  sourceLabel: string;
};

export type PortalDashboardActivityDto = {
  body?: string;
  id: string;
  type: "invoice" | "quote" | "order" | "file" | "proof";
  label: string;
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
  invoices: PortalInvoiceDto[];
  quotes: PortalQuoteListDto[];
  activeOrders: PortalOrderListDto[];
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
  issuedDocument?: import("@shared/issuedProofArtwork").IssuedProofDocument;
  issuedLineItems?: import("@shared/issuedProofArtwork").IssuedProofLineItem[];
  lineItemSummary: {
    id: string;
    name: string;
    quantity: number;
    dimensions: { width: number | null; height: number | null };
  };
  lineItemSummaries: Array<{
    id: string;
    name: string;
    quantity: number;
    dimensions: { width: number | null; height: number | null };
  }>;
  packageLineItemCount: number;
  orderSummary: {
    id: string;
    orderNumber: string;
    displayNumber: string;
    displayStatus: string;
  };
  customerActionRequired: boolean;
  history?: Array<{
    id: string;
    versionNumber: number;
    displayStatus: string;
    createdAt: string | null;
    respondedAt: string | null;
  }>;
};

export type PortalProofActionResultDto = {
  proof: PortalProofDto;
  message: string;
};

export type PortalFileSubmissionResultDto = {
  id: string;
  entityType: "quote" | "order";
  entityId: string;
  displayName: string;
  statusLabel: "Submitted for review";
  message: string;
};

// Keep this customer-facing limit aligned with the server's conservative
// first-release boundary. The server remains authoritative.
export const PORTAL_FILE_SUBMISSION_MAX_BYTES = 1024 * 1024;
export const PORTAL_FILE_SUBMISSION_ACCEPT_ATTRIBUTE = ".pdf,.jpg,.jpeg,.png,.tif,.tiff";
export const PORTAL_FILE_SUBMISSION_GUIDANCE = "PDF, JPG, PNG, or TIFF up to 1 MB.";

export const portalDashboardKeys = {
  all: ["portal", "dashboard"] as const,
};

export const portalStatementKeys = {
  current: ["portal", "statement"] as const,
};

export const portalInvoiceKeys = {
  all: ["portal", "invoices"] as const,
  detail: (invoiceId: string | undefined) => ["portal", "invoices", invoiceId] as const,
  payments: (invoiceId: string | undefined) => ["portal", "invoices", invoiceId, "payments"] as const,
  files: (invoiceId: string | undefined) => ["portal", "invoices", invoiceId, "files"] as const,
};

export const portalOrderKeys = {
  all: ["portal", "orders"] as const,
  detail: (orderId: string | undefined) => ["portal", "orders", orderId] as const,
  files: (orderId: string | undefined) => ["portal", "orders", orderId, "files"] as const,
};

export const portalQuoteKeys = {
  all: ["portal", "quotes"] as const,
  detail: (quoteId: string | undefined) => ["portal", "quotes", quoteId] as const,
  files: (quoteId: string | undefined) => ["portal", "quotes", quoteId, "files"] as const,
};

export const portalProofKeys = {
  all: ["portal", "proofs"] as const,
  detail: (proofId: string | undefined) => ["portal", "proofs", proofId] as const,
};

export const portalProfileKeys = {
  current: ["portal", "profile"] as const,
};

export const portalStoreKeys = {
  catalog: (filters: PortalStoreCatalogFilters) => ["portal", "store", "products", filters.search, filters.category, filters.page] as const,
  detail: (productId: string | undefined) => ["portal", "store", "products", productId] as const,
  price: (productId: string | undefined, configuration: PortalStorePriceRequest | null) =>
    ["portal", "store", "products", productId, "price", configuration] as const,
};

async function portalFetch<T>(path: string, init?: RequestInit): Promise<T> {
  if (!path.startsWith("/api/portal/")) {
    throw new Error("Portal requests must use the portal API boundary");
  }

  const response = await fetch(path, {
    ...init,
    credentials: "include",
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers || {}),
    },
  });

  const payload = (await response.json().catch(() => ({}))) as PortalEnvelope<T>;
  if (!response.ok || payload.success === false) {
    throw new PortalApiError(payload.message || payload.error || "Portal request failed", response.status, payload.code, payload.referenceId);
  }
  return (payload.data ?? ([] as T)) as T;
}

export type PortalArtworkDestination = { kind: 'cart' | 'order'; id: string; orderLineId?: string | null };
export type PortalArtworkUploadResult = { id: string; message?: string; status?: string; lineId?: string };
type PortalArtworkProgress = { percent: number; saving: boolean };
type PendingArtworkUpload = { uploadId: string; chunkSizeBytes: number; totalChunks: number; receivedChunks: number[] };

function portalArtworkPath(destination: PortalArtworkDestination) {
  return `/api/portal/artwork/${destination.kind}/${encodeURIComponent(destination.id)}/uploads`;
}

export async function uploadPortalArtwork(args: {
  destination: PortalArtworkDestination; file: File; note?: string; uploadId?: string | null; signal?: AbortSignal;
  onSession?: (uploadId: string) => void; onProgress?: (progress: PortalArtworkProgress) => void;
}) {
  const { file, destination, signal } = args;
  const path = portalArtworkPath(destination);
  if (!file.size) throw new Error('Choose a file to submit.');
  if (file.size > PORTAL_ARTWORK_DEFAULT_MAX_BYTES) throw new Error('Artwork must be 500 MiB or smaller.');
  if (!portalArtworkMimeType(file.name)) throw new Error('Choose a PDF, JPG, PNG, or TIFF file.');
  let session: PendingArtworkUpload | undefined;
  if (args.uploadId) {
    try {
      const current = await portalFetch<PendingArtworkUpload | { completed: PortalArtworkUploadResult }>(`${path}/${args.uploadId}`, { signal });
      if ('completed' in current) return current.completed;
      session = current;
    } catch (error) {
      // Expired or replaced staging can be restarted with the same selected original.
      if (!(error instanceof PortalApiError) || error.status !== 404) throw error;
    }
  }
  session ??= await portalFetch<PendingArtworkUpload>(path, { method: 'POST', signal, body: JSON.stringify({
    fileName: file.name, mimeType: file.type, sizeBytes: file.size, note: args.note?.trim() || null, orderLineId: destination.orderLineId ?? null,
  }) });
  const { uploadId, chunkSizeBytes, totalChunks, receivedChunks } = session;
  args.onSession?.(uploadId);
  const received = new Set(receivedChunks);
  const sizeOf = (index: number) => Math.min(chunkSizeBytes, file.size - index * chunkSizeBytes);
  let uploaded = receivedChunks.reduce((bytes, index) => bytes + sizeOf(index), 0);
  args.onProgress?.({ percent: Math.min(99, Math.floor(uploaded * 100 / file.size)), saving: false });
  for (let index = 0; index < totalChunks; index++) {
    if (received.has(index)) continue;
    const start = index * chunkSizeBytes;
    await portalFetch(`${path}/${uploadId}/chunks/${index}`, { method: 'PUT', signal,
      headers: { 'Content-Type': 'application/octet-stream' }, body: file.slice(start, start + sizeOf(index)),
    });
    uploaded += sizeOf(index);
    args.onProgress?.({ percent: Math.min(99, Math.floor(uploaded * 100 / file.size)), saving: false });
  }
  args.onProgress?.({ percent: 99, saving: true });
  return portalFetch<PortalArtworkUploadResult>(`${path}/${uploadId}/complete`, { method: 'POST', signal });
}

export function cancelPortalArtwork(destination: PortalArtworkDestination, uploadId: string) {
  return portalFetch(`${portalArtworkPath(destination)}/${uploadId}`, { method: 'DELETE' });
}

export function portalInvoicePdfUrl(invoiceId: string, download = false) {
  return `/api/portal/invoices/${encodeURIComponent(invoiceId)}/pdf${download ? "?download=1" : ""}`;
}

export function portalFileDownloadUrl(entity: "invoices" | "orders" | "quotes", entityId: string, fileId: string) {
  return `/api/portal/${entity}/${encodeURIComponent(entityId)}/files/${encodeURIComponent(fileId)}`;
}

export function portalProofFileUrl(proofId: string) {
  return `/api/portal/proofs/${encodeURIComponent(proofId)}/file`;
}

export function portalStatementPdfUrl(download = false) {
  return `/api/portal/statement/pdf${download ? "?download=1" : ""}`;
}

export function usePortalSession() {
  return useQuery({
    queryKey: ["portal", "me"],
    queryFn: () => portalFetch<PortalSessionDto>("/api/portal/me"),
    staleTime: 30000,
    refetchOnWindowFocus: 'always',
  });
}

export function usePortalDashboard() {
  return useQuery({
    queryKey: portalDashboardKeys.all,
    queryFn: () => portalFetch<PortalDashboardDto>("/api/portal/dashboard"),
  });
}

export function usePortalStatement() {
  return useQuery({
    queryKey: portalStatementKeys.current,
    queryFn: () => portalFetch<PortalCustomerStatementDto>("/api/portal/statement"),
  });
}

export function usePortalProfile() {
  return useQuery({
    queryKey: portalProfileKeys.current,
    queryFn: () => portalFetch<PortalProfileDto>("/api/portal/profile"),
  });
}

export function portalStoreCatalogPath(filters: PortalStoreCatalogFilters) {
  const params = new URLSearchParams({ page: String(filters.page) });
  if (filters.search) params.set("search", filters.search);
  if (filters.category) params.set("category", filters.category);
  return `/api/portal/products?${params.toString()}`;
}

export function usePortalStoreProducts(filters: PortalStoreCatalogFilters) {
  return useQuery({
    queryKey: portalStoreKeys.catalog(filters),
    queryFn: () => portalFetch<PortalStoreCatalogDto>(portalStoreCatalogPath(filters)),
  });
}

export function usePortalStoreProduct(productId: string | undefined) {
  return useQuery({
    queryKey: portalStoreKeys.detail(productId),
    queryFn: () => {
      if (!productId) throw new Error("Product ID required");
      return portalFetch<PortalStoreProductDto>(`/api/portal/products/${encodeURIComponent(productId)}`);
    },
    enabled: !!productId,
  });
}

export function usePortalStorePrice(productId: string | undefined, configuration: PortalStorePriceRequest | null) {
  return useQuery({
    queryKey: portalStoreKeys.price(productId, configuration),
    queryFn: () => {
      if (!productId || !configuration) throw new Error("Product configuration required");
      return portalFetch<PortalStorePriceDto>(`/api/portal/products/${encodeURIComponent(productId)}/price`, {
        method: "POST",
        body: JSON.stringify(configuration),
      });
    },
    enabled: !!productId && !!configuration,
    retry: false,
  });
}

export function useUpdatePortalProfile() {
  return useMutation({
    mutationFn: (payload: PortalProfileUpdatePayload) =>
      portalFetch<PortalProfileDto>("/api/portal/profile", {
        method: "PATCH",
        body: JSON.stringify(payload),
      }),
  });
}

export function usePortalInvoices() {
  return useQuery({
    queryKey: portalInvoiceKeys.all,
    queryFn: () => portalFetch<PortalInvoiceDto[]>("/api/portal/invoices"),
    refetchOnWindowFocus: 'always',
  });
}

export function usePortalInvoice(invoiceId: string | undefined) {
  return useQuery({
    queryKey: portalInvoiceKeys.detail(invoiceId),
    queryFn: () => {
      if (!invoiceId) throw new Error("Invoice ID required");
      return portalFetch<PortalInvoiceDto>(`/api/portal/invoices/${encodeURIComponent(invoiceId)}`);
    },
    enabled: !!invoiceId,
    refetchOnWindowFocus: 'always',
  });
}

export function usePortalImpersonationInvoiceDiagnostics(invoiceId: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: ["portal", "impersonation", "invoice-diagnostics", invoiceId],
    queryFn: () => portalFetch<PortalImpersonationInvoiceDiagnostics>(`/api/portal/invoices/${encodeURIComponent(invoiceId!)}/impersonation-diagnostics`),
    enabled: enabled && !!invoiceId,
    refetchOnWindowFocus: "always",
  });
}

export function usePortalInvoicePayments(invoiceId: string | undefined) {
  return useQuery({
    queryKey: portalInvoiceKeys.payments(invoiceId),
    queryFn: () => {
      if (!invoiceId) throw new Error("Invoice ID required");
      return portalFetch<PortalInvoicePaymentDto[]>(`/api/portal/invoices/${encodeURIComponent(invoiceId)}/payments`);
    },
    enabled: !!invoiceId,
  });
}

export function usePortalInvoiceFiles(invoiceId: string | undefined) {
  return useQuery({
    queryKey: portalInvoiceKeys.files(invoiceId),
    queryFn: () => {
      if (!invoiceId) throw new Error("Invoice ID required");
      return portalFetch<PortalFileDto[]>(`/api/portal/invoices/${encodeURIComponent(invoiceId)}/files`);
    },
    enabled: !!invoiceId,
  });
}

export function useMyQuotes() {
  return useQuery({
    queryKey: portalQuoteKeys.all,
    queryFn: () => portalFetch<PortalQuoteListDto[]>("/api/portal/quotes"),
  });
}

export function useMyOrders() {
  return useQuery({
    queryKey: portalOrderKeys.all,
    queryFn: () => portalFetch<PortalOrderListDto[]>("/api/portal/orders"),
    // Refresh the cached projection, never call a carrier from a customer browser.
    refetchInterval: query => query.state.data?.some(order => order.fulfillmentSummary.trackingPackages?.some(pkg => pkg.carrier === 'UPS' && pkg.status !== 'delivered')) ? 120_000 : false,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
  });
}

export function usePortalOrderFiles(orderId: string | undefined) {
  return useQuery({
    queryKey: portalOrderKeys.files(orderId),
    queryFn: () => {
      if (!orderId) throw new Error("Order ID required");
      return portalFetch<PortalFileDto[]>(`/api/portal/orders/${encodeURIComponent(orderId)}/files`);
    },
    enabled: !!orderId,
  });
}

export function usePortalQuoteFiles(quoteId: string | undefined) {
  return useQuery({
    queryKey: portalQuoteKeys.files(quoteId),
    queryFn: () => {
      if (!quoteId) throw new Error("Quote ID required");
      return portalFetch<PortalFileDto[]>(`/api/portal/quotes/${encodeURIComponent(quoteId)}/files`);
    },
    enabled: !!quoteId,
  });
}

export function usePortalOrder(orderId: string | undefined) {
  return useQuery({
    queryKey: portalOrderKeys.detail(orderId),
    queryFn: () => {
      if (!orderId) throw new Error("Order ID required");
      return portalFetch<PortalOrderDetailDto>(`/api/portal/orders/${encodeURIComponent(orderId)}`);
    },
    enabled: !!orderId,
    refetchInterval: query => query.state.data?.fulfillmentSummary.trackingPackages?.some(pkg => pkg.carrier === 'UPS' && pkg.status !== 'delivered') ? 120_000 : false,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
  });
}

export function useQuoteCheckout(quoteId: string | undefined) {
  return useQuery({
    queryKey: portalQuoteKeys.detail(quoteId),
    queryFn: () => {
      if (!quoteId) throw new Error("Quote ID required");
      return portalFetch<PortalQuoteDetailDto>(`/api/portal/quotes/${encodeURIComponent(quoteId)}`);
    },
    enabled: !!quoteId,
  });
}

export function usePortalQuoteAction(quoteId: string | undefined) {
  return useMutation({
    mutationFn: async ({ action, note }: { action: PortalQuoteAction; note?: string | null }) => {
      if (!quoteId) throw new Error("Quote ID required");
      const actionPath =
        action === "approve"
          ? "approve"
          : action === "decline"
            ? "decline"
            : "request-revision";

      return portalFetch<PortalQuoteActionResultDto>(`/api/portal/quotes/${encodeURIComponent(quoteId)}/${actionPath}`, {
        method: "POST",
        body: JSON.stringify(note ? { note } : {}),
      });
    },
  });
}

export function usePortalProofs() {
  return useQuery({
    queryKey: portalProofKeys.all,
    queryFn: () => portalFetch<PortalProofDto[]>("/api/portal/proofs"),
  });
}

export function usePortalProof(proofId: string | undefined) {
  return useQuery({
    queryKey: portalProofKeys.detail(proofId),
    queryFn: () => {
      if (!proofId) throw new Error("Proof ID required");
      return portalFetch<PortalProofDto>(`/api/portal/proofs/${encodeURIComponent(proofId)}`);
    },
    enabled: !!proofId,
  });
}

export function usePortalProofAction(proofId: string | undefined) {
  return useMutation({
    mutationFn: async ({ action, note }: { action: PortalProofAction; note?: string | null }) => {
      if (!proofId) throw new Error("Proof ID required");
      const actionPath =
        action === "approve"
          ? "approve"
          : action === "reject"
            ? "reject"
            : "request-revision";

      return portalFetch<PortalProofActionResultDto>(`/api/portal/proofs/${encodeURIComponent(proofId)}/${actionPath}`, {
        method: "POST",
        body: JSON.stringify(note ? { note } : {}),
      });
    },
  });
}

export function usePortalFileSubmission(entity: "orders" | "quotes", entityId: string | undefined) {
  return useMutation({
    mutationFn: async ({ file, note }: { file: File; note?: string | null }) => {
      if (!entityId) throw new Error("Record ID required");
      if (file.size <= 0) throw new Error("Choose a file to submit.");
      if (file.size > PORTAL_FILE_SUBMISSION_MAX_BYTES) throw new Error("Files must be 1 MB or smaller.");

      return portalFetch<PortalFileSubmissionResultDto>(`/api/portal/${entity}/${encodeURIComponent(entityId)}/files`, {
        method: "POST",
        body: JSON.stringify({
          fileName: file.name,
          mimeType: file.type,
          dataBase64: await fileToBase64(file),
          note: note?.trim() || null,
        }),
      });
    },
  });
}

export function useUploadOrderFile(orderId: string) {
  return usePortalFileSubmission("orders", orderId);
}

export function useOrderFiles(orderId: string | undefined) {
  return useQuery({
    queryKey: portalOrderKeys.files(orderId),
    queryFn: () => {
      if (!orderId) throw new Error("Order ID required");
      return portalFetch<PortalFileDto[]>(`/api/portal/orders/${encodeURIComponent(orderId)}/files`);
    },
    enabled: !!orderId,
  });
}
