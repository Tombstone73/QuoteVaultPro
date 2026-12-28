import { useQuery, useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { Invoice, Payment, InvoiceLineItem } from '@shared/schema';
import type { InvoiceAccountingDisplay, QuickBooksLineItemDisplay } from '@shared/invoiceAccountingDisplay';
import type { PaymentReceiptLink } from "@shared/paymentReceiptHistory";
import type { CustomerInvoiceFilter, CustomerInvoiceFilteredTotals, CustomerInvoiceReceivable } from '@shared/customerInvoiceReceivables';
import type { InvoiceEmailRecipient } from '@shared/invoiceEmailRecipients';
import { apiFetch, apiRequest } from '@/lib/queryClient';
import { useDebouncedValue } from './useCustomerSearch';

const invoicesKey = ['invoices'] as const;
const invoiceEmailQueueKey = [...invoicesKey, 'email-queue'] as const;
const invoiceKeys = {
  all: invoicesKey,
  list: (filters: object | undefined) => [...invoicesKey, filters] as const,
  detail: (id: string | undefined) => [...invoicesKey, id] as const,
  emailQueue: invoiceEmailQueueKey,
  emailQueuePage: (view: string, page: number) => [...invoiceEmailQueueKey, view, page] as const,
  emailRecipients: (id: string | undefined) => [...invoicesKey, id, 'email-recipients'] as const,
  emailDraft: (id: string | undefined) => [...invoicesKey, id, 'email-draft'] as const,
  payments: (id: string | undefined) => ['invoicePayments', id] as const,
  refundRequests: (id: string | undefined) => ['stripeInvoiceRefundRequests', id] as const,
  reminderHistory: (id: string | undefined) => ['invoiceReminderHistory', id] as const,
};

const orderListKey = ['orders'] as const;
const operationalSummaryKey = ['/api/operational-summary'] as const;
const timelineKey = ['/api/timeline'] as const;

function invalidateInvoiceListAndDetail(queryClient: QueryClient, invoiceId: string) {
  queryClient.invalidateQueries({ queryKey: invoiceKeys.all });
  queryClient.invalidateQueries({ queryKey: invoiceKeys.detail(invoiceId) });
}

function invalidateInvoicePaymentCaches(queryClient: QueryClient, invoiceId: string) {
  const customerId = queryClient.getQueryData<InvoiceWithRelations>(invoiceKeys.detail(invoiceId))?.invoice.customerId;
  queryClient.invalidateQueries({ queryKey: orderListKey });
  invalidateInvoiceListAndDetail(queryClient, invoiceId);
  queryClient.invalidateQueries({ queryKey: invoiceKeys.payments(invoiceId) });
  for (const queryKey of [['payments'], ['accounts-receivable-report'], ['customerFinancialExposure'], ['/api/customers']]) {
    void queryClient.invalidateQueries({ queryKey });
  }
  if (customerId) {
    for (const queryKey of [[`/api/customers/${customerId}`], [`/api/customers/${customerId}/transactions`], ['customer-current-statement', customerId]]) {
      void queryClient.invalidateQueries({ queryKey });
    }
  }
}

export type InvoiceEmailStatus = 'not_sent' | 'sent_current' | 'sent_outdated';
export type InvoiceEmailDeliveryStatus = 'queued' | 'processing' | 'retrying' | 'sent' | 'failed' | 'needs_review' | 'canceled' | 'superseded';

export type ReminderListStatus =
  | 'due'
  | 'sent'
  | 'disabled'
  | 'not_due'
  | 'stopped'
  | 'maxed_out'
  | 'blocked';

interface InvoiceCustomerVisibility { customerVisible?: boolean; customerReleaseEligible?: boolean; }

export interface InvoiceListItem extends Omit<Invoice, 'lastSentAt' | 'lastSentVia' | 'qbLineItemsSnapshot'>, InvoiceAccountingDisplay, InvoiceCustomerVisibility {
  customerReceivable?: CustomerInvoiceReceivable;
  customerName: string | null;
  companyName: string | null;
  contactName: string | null;
  contactEmail: string | null;
  orderNumber: string | null;
  orderName: string | null;
  jobName: string | null;
  purchaseOrderNumber: string | null;
  orderState: string | null;
  orderStatus: string | null;
  orderStatusPillValue: string | null;
  orderFulfillmentStatus: string | null;
  // Canonical customer-send checkpoint (email, manual acknowledgement, or portal delivery).
  lastSentAt: string | null;
  lastSentVia: 'email' | 'manual' | 'portal' | null;
  lastInvoiceEmailRecipient: string | null;
  /** Customer send state may be satisfied by email, manual acknowledgement, or portal delivery. */
  customerSendStatus?: InvoiceEmailStatus;
  /** Deprecated compatibility field; use customerSendStatus for customer-facing state. */
  emailStatus?: InvoiceEmailStatus;
  // Queue state is diagnostic only and does not determine customer send state.
  emailDeliveryStatus: InvoiceEmailDeliveryStatus | null;
  emailDeliveryJobId: string | null;
  emailDeliveryFailureReason: string | null;
  emailDeliveryUpdatedAt: string | null;
  // Reminder tracking
  reminderStatus: ReminderListStatus;
  lastReminderSentAt: string | null;
  lastReminderRecipient: string | null;
  nextReminderDueAt: string | null;
}

export interface InvoiceListPagination {
  page: number;
  pageSize: number;
  totalCount: number;
  totalPages: number;
}

export interface InvoiceDashboardSummary {
  totalInvoices: number;
  totalOutstandingCents: number;
  overdueCount: number;
  paidThisMonthCents: number;
}

export interface InvoiceListResponse {
  totalsByCurrency?: {currency: string; count: number; totalCents: number}[];
  items: InvoiceListItem[];
  pagination: InvoiceListPagination;
  summary: InvoiceDashboardSummary;
}

export type InvoiceEmailQueueJob = { id: string; deliveryType?: 'invoice' | 'customer_statement' | 'order_status'; statusOrderId?: string; sendAfter?: string; invoiceId: string | null; invoiceNumber: string | null; legacyInvoiceNumber: number | null; customerName: string | null; recipientEmail: string; status: InvoiceEmailDeliveryStatus; attemptCount: number; maxAttempts: number; queuedAt: string; claimedAt: string | null; claimExpiresAt: string | null; updatedAt: string; availableAt: string; sentAt: string | null; failureReason: string | null; providerMessageId: string | null; metadata: {
  kind?: "customer_email" | "customer_portal" | "staff_email";
  orderNumber?: string | number;
  statusLabel?: string;
  subject?: string;
  body?: string;
  queueStage?: string;
  providerSubmissionStartedAt?: string;
  lastStage?: string;
  lastStageAt?: string;
  statusDeliveryReview?: import("@shared/statusEmailReview").StatusEmailReviewHistory;
  cancellation?: { canceledAt: string; canceledByUserId: string; canceledByUserName?: string | null; reason?: string | null };
  supersession?: { replacementJobId: string; successfulSentAt: string; evidence: string };
  deliveryReview?: { resolution?: 'verified_not_sent'; reviewedAt?: string; reviewedByUserName?: string | null; replacementJobId?: string | null } }; };
export type InvoiceEmailQueueResponse = { items: InvoiceEmailQueueJob[]; pagination: InvoiceListPagination; counts: { active: number; failed: number; needsReview: number }; claimSeconds: number };

export function useInvoiceEmailQueue(open: boolean, view: 'active' | 'failed' | 'sent' | 'canceled' | 'superseded' | 'all', page: number) {
  return useQuery<InvoiceEmailQueueResponse>({
    queryKey: invoiceKeys.emailQueuePage(view, page), enabled: open,
    refetchInterval: (query) => open && Number(query.state.data?.counts.active || 0) > 0 ? 5_000 : false,
    queryFn: async () => {
      const response = await apiFetch(`/api/invoices/email-queue?view=${view}&page=${page}&pageSize=25`, { credentials: 'include' });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || 'Failed to load invoice email queue');
      return payload.data;
    },
  });
}

export type InvoiceListColumnFilterQuery = {
  accountingApproval?: 'approved' | 'not_approved' | 'needs_reapproval';
  customer?: string;
  contact?: string;
  jobName?: string;
  purchaseOrderNumber?: string;
  columnOrderNumber?: string;
  invoiceNumber?: string;
  issueDateFrom?: string;
  issueDateTo?: string;
  dueDateFrom?: string;
  dueDateTo?: string;
  sendStatus?: 'never_sent' | 'sent' | 'updated_after_sent';
  lastSent?: 'sent' | 'not_sent';
  totalMin?: string;
  totalMax?: string;
  paidMin?: string;
  paidMax?: string;
  balanceMin?: string;
  balanceMax?: string;
  jobStatus?: string;
  excludeCustomerId?: string;
  excludeCustomerIds?: string;
};

export interface InvoiceWithEmailTracking extends Omit<Invoice, 'lastSentAt' | 'lastSentVia'>, InvoiceAccountingDisplay, InvoiceCustomerVisibility {
  lastSentAt: string | null;
  lastSentVia: 'email' | 'manual' | 'portal' | null;
  lastInvoiceEmailRecipient: string | null;
  lastSuccessfulEmailAt: string | null;
  customerSendStatus?: InvoiceEmailStatus;
  emailStatus?: InvoiceEmailStatus;
}

export function useCancelInvoiceEmailQueueJobs() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: { jobIds: string[]; reason?: string }) => {
      const response = await apiFetch('/api/invoices/email-queue/cancel', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input), credentials: 'include' });
      const payload = await response.json();
      if (!response.ok || !payload.success) throw new Error(payload.error || 'Unable to cancel email jobs');
      return payload.data as { canceled: string[]; alreadyCanceled: string[]; skipped: Array<{ id: string; status: string; reason: string }> };
    },
    onSettled: () => { void queryClient.invalidateQueries({ queryKey: invoiceKeys.all }); },
  });
}

interface InvoiceWithRelations {
  invoice: InvoiceWithEmailTracking;
  billingParty?: { kind: "customer" | "contact"; id: string; name: string; email: string | null; phone: string | null; street1: string | null; street2: string | null; city: string | null; state: string | null; postalCode: string | null; country: string | null } | null;
  lineItems: InvoiceLineItem[];
  payments: Payment[];
  importedQuickBooksLineItems?: QuickBooksLineItemDisplay[];
  importedQuickBooksLineItemsUnavailableMessage?: string | null;
  importedInvoiceDiscovery?: { reference: string | null; referenceSource: string | null; jobDescription: string | null } | null;
}

export interface InvoicePaymentWithCreatedBy extends Payment {
  receiptLink: PaymentReceiptLink | null;
  createdBy?: { id: string; name: string | null; email: string | null } | null;
}

export type StripeInvoiceRefundRequest = {
  id: string;
  paymentId: string;
  status: 'reserved' | 'submitted' | 'succeeded' | 'failed' | string;
  amountCents: number;
  createdAt: string;
  updatedAt: string;
};

// List invoices
export function useInvoices(filters?: {
  status?: string;
  customerId?: string;
  customerIds?: string;
  orderId?: string;
  search?: string;
  sortBy?: string;
  sortDir?: 'asc' | 'desc';
}) {
  return useQuery<InvoiceListItem[]>({
    queryKey: invoiceKeys.list(filters),
    queryFn: async ({ signal }) => {
      const params = new URLSearchParams();
      if (filters?.status) params.append('status', filters.status);
      if (filters?.customerId) params.append('customerId', filters.customerId);
      if (filters?.customerIds) params.append('customerIds', filters.customerIds);
      if (filters?.orderId) params.append('orderId', filters.orderId);
      if (filters?.search) params.append('search', filters.search);
      if (filters?.sortBy) params.append('sortBy', filters.sortBy);
      if (filters?.sortDir) params.append('sortDir', filters.sortDir);
      const res = await apiFetch(`/api/invoices?${params}`, { signal, cache: 'no-store' });
      if (!res.ok) throw new Error('Failed to fetch invoices');
      const data = await res.json();
      return data.data as InvoiceListItem[];
    },
  });
}

/** Bounded list read for the Invoice dashboard. Legacy consumers retain useInvoices(). */
export function useInvoicesPage(filters: {
  status?: string;
  includePaidHistorical?: boolean;
  includeCanceled?: boolean;
  customerId?: string;
  customerIds?: string;
  orderId?: string;
  search?: string;
  sortBy?: string;
  sortDir?: 'asc' | 'desc';
  page?: number;
  pageSize?: number;
} & InvoiceListColumnFilterQuery) {
  const searchScope = JSON.stringify([filters.search, filters.jobName, filters.purchaseOrderNumber]);
  const searchReady = useDebouncedValue(searchScope) === searchScope;
  const query = useQuery<InvoiceListResponse>({
    queryKey: invoiceKeys.list(filters),
    enabled: searchReady,
    // Poll only while this visible page contains active delivery work. This
    // lets Queue → Sending → Sent/Failed replace the temporary queue label
    // with authoritative backend state without manufacturing Last Sent in
    // the browser or polling an idle invoice workspace.
    refetchInterval: (query) => {
      const items = query.state.data?.items ?? [];
      return items.some((invoice) => ["queued", "processing", "retrying"].includes(String(invoice.emailDeliveryStatus || "")))
        ? 5_000
        : false;
    },
    queryFn: async ({ signal }) => {
      const params = new URLSearchParams();
      if (filters?.status) params.append('status', filters.status);
      if (filters?.includePaidHistorical) params.append('includePaidHistorical', '1');
      if (filters?.includeCanceled) params.append('includeCanceled', '1');
      if (filters?.customerId) params.append('customerId', filters.customerId);
      if (filters?.customerIds) params.append('customerIds', filters.customerIds);
      if (filters?.orderId) params.append('orderId', filters.orderId);
      if (filters?.search) params.append('search', filters.search);
      if (filters?.sortBy) params.append('sortBy', filters.sortBy);
      if (filters?.sortDir) params.append('sortDir', filters.sortDir);
      if (filters?.page) params.append('page', String(filters.page));
      if (filters?.pageSize) params.append('pageSize', String(filters.pageSize));
      const columnKeys: Array<keyof InvoiceListColumnFilterQuery> = [
        'customer', 'contact', 'jobName', 'purchaseOrderNumber', 'columnOrderNumber', 'invoiceNumber',
        'accountingApproval',
        'issueDateFrom', 'issueDateTo', 'dueDateFrom', 'dueDateTo', 'sendStatus', 'lastSent',
        'totalMin', 'totalMax', 'paidMin', 'paidMax', 'balanceMin', 'balanceMax',
        'jobStatus', 'excludeCustomerId', 'excludeCustomerIds',
      ];
      for (const key of columnKeys) {
        const value = filters[key];
        if (value) params.append(key, value);
      }
      params.append('includeSummary', '1');
      // The production UI has an explicit API origin. Do not bypass it with a
      // same-origin fetch, which would send this authoritative list read to a
      // Vercel rewrite instead of the active production backend.
      const res = await apiFetch(`/api/invoices?${params}`, { signal, cache: 'no-store' });
      if (!res.ok) throw new Error('Failed to fetch invoices');
      const data = await res.json();
      if (!data.summary || !data.pagination) {
        throw new Error('Invoice dashboard data is unavailable. Refresh after the current backend deployment completes.');
      }
      return {
        items: (data.data || []) as InvoiceListItem[],
        pagination: data.pagination as InvoiceListPagination,
        summary: data.summary as InvoiceDashboardSummary,
        totalsByCurrency: data.totalsByCurrency,
      };
    },
  });
  return { ...query, isLoading: !searchReady || query.isLoading };
}

export function useCustomerInvoicesPage(filters: {
  customerId: string;
  customerInvoiceFilter: CustomerInvoiceFilter;
  search?: string;
  sortBy: string;
  sortDir: 'asc' | 'desc';
  page: number;
  pageSize: number;
}) {
  const search = filters.search ?? '';
  const searchReady = useDebouncedValue(search) === search;
  const query = useQuery<{ items: InvoiceListItem[]; pagination: InvoiceListPagination; totals: CustomerInvoiceFilteredTotals[] }>({
    queryKey: invoiceKeys.list(filters),
    enabled: searchReady,
    refetchInterval: query => query.state.data?.items.some(invoice =>
      ['queued', 'processing', 'retrying'].includes(invoice.emailDeliveryStatus || '')) ? 5_000 : false,
    queryFn: async ({ signal }) => {
      const params = new URLSearchParams({
        customerId: filters.customerId, customerInvoiceFilter: filters.customerInvoiceFilter,
        sortBy: filters.sortBy, sortDir: filters.sortDir, page: String(filters.page), pageSize: String(filters.pageSize),
        includePaidHistorical: '1', includeCanceled: '1',
      });
      if (filters.search) params.set('search', filters.search);
      const response = await apiFetch(`/api/invoices?${params}`, { signal, cache: 'no-store' });
      if (!response.ok) throw new Error('Unable to load customer invoices.');
      const result = await response.json();
      if (!result.pagination || !Array.isArray(result.customerReceivableTotals)) throw new Error('Customer invoice totals are unavailable.');
      return { items: result.data, pagination: result.pagination, totals: result.customerReceivableTotals };
    },
  });
  return { ...query, isLoading: !searchReady || query.isLoading };
}

export class InvoiceDetailRequestError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
    this.name = "InvoiceDetailRequestError";
  }
}

// Get invoice detail
export function useInvoice(id: string | undefined) {
  return useQuery({
    queryKey: invoiceKeys.detail(id),
    queryFn: async ({ signal }) => {
      if (!id) return null;
      // Invoice financial state must be authoritative after a payment settles.
      // Avoid accepting a browser-cached representation during settlement.
      const res = await apiFetch(`/api/invoices/${id}`, { credentials: 'include', cache: 'no-store', signal });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new InvoiceDetailRequestError(body?.error || 'Unable to load invoice', res.status);
      }
      const data = await res.json();
      return data.data as InvoiceWithRelations;
    },
    enabled: !!id,
  });
}

// Invoice-scoped payments list (tenant-scoped server-side)
export function useInvoicePayments(id: string | undefined) {
  return useQuery({
    queryKey: invoiceKeys.payments(id),
    queryFn: async () => {
      if (!id) return [] as InvoicePaymentWithCreatedBy[];
      // Keep payment history in lockstep with the invoice detail after Stripe
      // confirmation by requesting a fresh authoritative representation.
      const res = await apiFetch(`/api/invoices/${id}/payments`, { credentials: 'include', cache: 'no-store' });
      if (!res.ok) throw new Error('Failed to fetch invoice payments');
      const data = await res.json();
      return (data.data || []) as InvoicePaymentWithCreatedBy[];
    },
    enabled: !!id,
  });
}

export function useRecordManualInvoicePayment() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (payload: {
      invoiceId: string;
      amountCents: number;
      method: string;
      appliedAt?: string;
      notes?: string;
      reference?: string;
      idempotencyKey: string;
    }) => {
      const res = await apiFetch(`/api/invoices/${payload.invoiceId}/payments/manual`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': payload.idempotencyKey },
        body: JSON.stringify({
          amountCents: payload.amountCents,
          method: payload.method,
          appliedAt: payload.appliedAt,
          notes: payload.notes,
          reference: payload.reference,
        }),
        credentials: 'include',
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error((err as any).error || (err as any).message || 'Failed to record payment');
      }
      return res.json();
    },
    onSuccess: (_, variables) => {
      invalidateInvoicePaymentCaches(queryClient, variables.invoiceId);
      queryClient.invalidateQueries({ queryKey: operationalSummaryKey });
    },
  });
}

/** One server-authoritative customer payment batch; never loops invoice requests in the browser. */
export function useRecordCustomerInvoicePayment() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (payload: { idempotencyKey: string; expectedCustomerId: string; invoiceIds: string[]; amountCents: number; allocationMode: 'oldest_first' | 'proportional' | 'custom'; customAllocations?: { invoiceId: string; amountCents: number }[]; method: string; appliedAt?: string; notes?: string; reference?: string; expectedRemainingCents: Record<string, number>; expectedAllocations?: { invoiceId: string; amountCents: number }[]; requireExactSelection?: boolean; expectedCurrency?: string }) => {
      const response = await apiFetch('/api/invoices/customer-payment', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': payload.idempotencyKey }, credentials: 'include', body: JSON.stringify(payload) });
      const data = await response.json().catch(() => ({})); if (!response.ok) throw new Error((data as any).error || 'Failed to record customer payment'); return data;
    },
    onSuccess: (_, payload) => {
      queryClient.invalidateQueries({ queryKey: orderListKey });
      queryClient.invalidateQueries({ queryKey: invoiceKeys.all });
      queryClient.invalidateQueries({ queryKey: ['payments'] });
      queryClient.invalidateQueries({ queryKey: [`/api/customers/${payload.expectedCustomerId}/transactions`] });
      payload.invoiceIds.forEach((id) => {
        queryClient.invalidateQueries({ queryKey: invoiceKeys.detail(id) });
        queryClient.invalidateQueries({ queryKey: invoiceKeys.payments(id) });
      });
      queryClient.invalidateQueries({ queryKey: operationalSummaryKey });
      queryClient.invalidateQueries({ queryKey: ['accounts-receivable-report'] });
      queryClient.invalidateQueries({ queryKey: ['customerFinancialExposure'] });
    },
  });
}

export function useVoidInvoicePayment() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (payload: { invoiceId: string; paymentId: string }) => {
      const res = await apiFetch(`/api/invoices/${payload.invoiceId}/payments/${payload.paymentId}/void`, {
        method: 'POST',
        credentials: 'include',
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error((err as any).error || (err as any).message || 'Failed to void payment');
      }
      return res.json();
    },
    onSuccess: (_, variables) => {
      invalidateInvoicePaymentCaches(queryClient, variables.invoiceId);
    },
  });
}

/** Initiates a Stripe refund. Webhook reconciliation remains the source of truth for payment effects. */
export function useInitiateStripeInvoiceRefund() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (payload: {
      invoiceId: string;
      paymentId: string;
      amountCents: number;
      idempotencyKey: string;
    }) => {
      const res = await apiRequest(
        'POST',
        `/api/invoices/${encodeURIComponent(payload.invoiceId)}/payments/${encodeURIComponent(payload.paymentId)}/stripe/refund`,
        { amountCents: payload.amountCents },
        { headers: { 'Idempotency-Key': payload.idempotencyKey } },
      );
      return res.json();
    },
    onSuccess: (_, variables) => {
      invalidateInvoicePaymentCaches(queryClient, variables.invoiceId);
    },
  });
}

/** Owner/admin-only view of durable, non-financial Stripe refund requests. */
export function useStripeInvoiceRefundRequests(invoiceId: string | undefined, enabled: boolean) {
  return useQuery<StripeInvoiceRefundRequest[]>({
    queryKey: invoiceKeys.refundRequests(invoiceId),
    queryFn: async () => {
      if (!invoiceId) return [];
      const res = await apiFetch(`/api/invoices/${encodeURIComponent(invoiceId)}/stripe/refund-requests`, { credentials: 'include' });
      if (!res.ok) throw new Error('Failed to fetch Stripe refund requests');
      const body = await res.json();
      return (body.data || []) as StripeInvoiceRefundRequest[];
    },
    enabled: Boolean(invoiceId) && enabled,
  });
}

/** Reads an existing Stripe refund and delegates reconciliation to the server. */
export function useRecoverStripeInvoiceRefund() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (payload: { invoiceId: string; paymentId: string; refundRequestId: string }) => {
      const res = await apiRequest(
        'POST',
        `/api/invoices/${encodeURIComponent(payload.invoiceId)}/payments/${encodeURIComponent(payload.paymentId)}/stripe/refunds/${encodeURIComponent(payload.refundRequestId)}/reconcile`,
      );
      return res.json();
    },
    onSuccess: (_, variables) => {
      invalidateInvoicePaymentCaches(queryClient, variables.invoiceId);
      queryClient.invalidateQueries({ queryKey: invoiceKeys.refundRequests(variables.invoiceId) });
      queryClient.invalidateQueries({ queryKey: operationalSummaryKey });
    },
  });
}

// Create invoice from order
export function useCreateInvoice() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (payload: { orderId: string; terms: string; customDueDate?: string }) => {
      const res = await apiFetch('/api/invoices', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        credentials: 'include',
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || 'Failed to create invoice');
      }
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: orderListKey });
      queryClient.invalidateQueries({ queryKey: invoiceKeys.all });
    },
  });
}

// Create draft invoice from order (preferred endpoint)
export function useCreateOrderInvoice() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (payload: { orderId: string; terms?: string; customDueDate?: string }) => {
      const res = await apiFetch(`/api/orders/${payload.orderId}/invoices`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ terms: payload.terms || 'due_on_receipt', customDueDate: payload.customDueDate }),
        credentials: 'include',
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error((err as any).error || (err as any).message || 'Failed to create invoice');
      }
      return res.json();
    },
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({ queryKey: orderListKey });
      queryClient.invalidateQueries({ queryKey: invoiceKeys.all });
      queryClient.invalidateQueries({ queryKey: invoiceKeys.list({ orderId: variables.orderId }) });
    },
  });
}

// Update invoice
export function useUpdateInvoice() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      id,
      ...updates
    }: {
      id: string;
      notesPublic?: string;
      notesInternal?: string;
      terms?: string;
      customDueDate?: string;
      subtotalCents?: number;
      taxCents?: number;
      shippingCents?: number;
      customerId?: string;
    }) => {
      const res = await apiFetch(`/api/invoices/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updates),
        credentials: 'include',
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error((err as any).error || (err as any).message || 'Failed to update invoice');
      }
      return res.json();
    },
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({ queryKey: orderListKey });
      invalidateInvoiceListAndDetail(queryClient, variables.id);
    },
  });
}

// Retry QuickBooks sync for invoice
export function useRetryInvoiceQbSync() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const res = await apiFetch(`/api/invoices/${id}/retry-qb-sync`, {
        method: 'POST',
        credentials: 'include',
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error((err as any).error || (err as any).message || 'Failed to retry QuickBooks sync');
      }
      return res.json();
    },
    onSuccess: (_, id) => {
      invalidateInvoiceListAndDetail(queryClient, id);
    },
  });
}

// Queue invoice for explicit QuickBooks sync. Finalize/send do not sync automatically.
export function useQueueInvoiceQbSync() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const res = await apiFetch(`/api/invoices/${id}/qb/queue`, {
        method: 'POST',
        credentials: 'include',
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error((err as any).error || (err as any).message || 'Failed to queue QuickBooks sync');
      }
      return res.json();
    },
    onSuccess: (_, id) => {
      invalidateInvoiceListAndDetail(queryClient, id);
      queryClient.invalidateQueries({ queryKey: operationalSummaryKey });
      queryClient.invalidateQueries({ queryKey: operationalSummaryKey });
    },
  });
}

export function useApproveInvoicesForAccounting() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (invoiceIds: string[]) => {
      const endpoint = invoiceIds.length === 1
        ? `/api/invoices/${encodeURIComponent(invoiceIds[0])}/approve-for-accounting`
        : '/api/invoices/accounting-approval/bulk';
      const res = await apiFetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: invoiceIds.length === 1 ? undefined : JSON.stringify({ invoiceIds }),
        credentials: 'include',
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error((err as any).error || 'Failed to approve invoice for accounting');
      }
      return res.json();
    },
    onSuccess: (_, invoiceIds) => {
      queryClient.invalidateQueries({ queryKey: invoiceKeys.all });
      invoiceIds.forEach((id) => queryClient.invalidateQueries({ queryKey: invoiceKeys.detail(id) }));
      queryClient.invalidateQueries({ queryKey: ['quickbooksSyncQueue'] });
    },
  });
}

// Apply payment via invoice-scoped endpoint
export function useApplyInvoicePayment() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (payload: { invoiceId: string; amount: number; method: string; note?: string }) => {
      const res = await apiFetch(`/api/invoices/${payload.invoiceId}/payments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({ amount: payload.amount, method: payload.method, note: payload.note }),
        credentials: 'include',
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error((err as any).error || (err as any).message || 'Failed to apply payment');
      }
      return res.json();
    },
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({ queryKey: orderListKey });
      invalidateInvoiceListAndDetail(queryClient, variables.invoiceId);
      queryClient.invalidateQueries({ queryKey: operationalSummaryKey });
    },
  });
}

// Delete invoice
export function useDeleteInvoice() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const res = await apiFetch(`/api/invoices/${id}`, {
        method: 'DELETE',
        credentials: 'include',
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || 'Failed to delete invoice');
      }
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: orderListKey });
      queryClient.invalidateQueries({ queryKey: invoiceKeys.all });
    },
  });
}

// Mark invoice sent
export function useMarkInvoiceSent() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, via }: { id: string; via: 'email' | 'manual' | 'portal' }) => {
      const res = await apiFetch(`/api/invoices/${id}/mark-sent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ via }),
        credentials: 'include',
      });
      if (!res.ok) throw new Error('Failed to mark invoice sent');
      return res.json();
    },
    onSuccess: (_, variables) => {
      invalidateInvoiceListAndDetail(queryClient, variables.id);
      queryClient.invalidateQueries({ queryKey: operationalSummaryKey });
      queryClient.invalidateQueries({ queryKey: timelineKey });
    },
  });
}

export type BulkMarkInvoicesSentResult = {
  selected: number;
  marked: number;
  skipped: Array<{ invoiceId: string; reason: string; code: string }>;
};

/** Marks selected invoices as externally/manual sent without creating email work. */
export function useBulkMarkInvoicesSent() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (invoiceIds: string[]) => {
      if (!invoiceIds.length) throw new Error('Select at least one invoice to mark as sent');
      const response = await apiFetch('/api/invoices/mark-sent/bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ invoiceIds }),
        credentials: 'include',
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || 'Failed to mark selected invoices as sent');
      return payload.data as BulkMarkInvoicesSentResult;
    },
    onSuccess: (_, invoiceIds) => {
      queryClient.invalidateQueries({ queryKey: invoiceKeys.all });
      invoiceIds.forEach((id) => queryClient.invalidateQueries({ queryKey: invoiceKeys.detail(id) }));
      queryClient.invalidateQueries({ queryKey: operationalSummaryKey });
      queryClient.invalidateQueries({ queryKey: timelineKey });
    },
  });
}

// Send invoice via email
export function useSendInvoice() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, toEmail, recipientEmails, allowUnapproved = false, subject, message, idempotencyKey }: {
      id: string;
      toEmail?: string;
      recipientEmails?: string[];
      allowUnapproved?: boolean;
      subject?: string;
      message?: string;
      idempotencyKey?: string;
    }) => {
      const res = await apiFetch(`/api/invoices/${id}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey || crypto.randomUUID() },
        body: JSON.stringify({ toEmail, recipientEmails, allowUnapproved, subject, message }),
        credentials: 'include',
      });
      if (!res.ok) {
        const err = await res.json();
        const error = new Error(err.error || 'Failed to send invoice') as Error & { code?: string };
        error.code = err.code;
        throw error;
      }
      return res.json();
    },
    onSuccess: (_, variables) => {
      // A 202 confirms durable queueing, not provider acceptance. Reflect that
      // fact in every active Invoice List cache immediately, so the row action
      // cannot still invite a second Send click while the invalidated query is
      // fetching the authoritative delivery job state.
      const queuedAt = new Date().toISOString();
      queryClient.setQueriesData<InvoiceListResponse | InvoiceListItem[]>(
        { predicate: (query) => {
          const key = query.queryKey;
          return Array.isArray(key) && key[0] === invoiceKeys.all[0] && typeof key[1] === 'object' && key[1] !== null;
        }},
        (current) => {
          if (!current) return current;
          const markQueued = (invoice: InvoiceListItem): InvoiceListItem => invoice.id === variables.id
            ? {
              ...invoice,
              emailDeliveryStatus: 'queued',
              emailDeliveryFailureReason: null,
              emailDeliveryUpdatedAt: queuedAt,
            }
            : invoice;
          if (Array.isArray(current)) return current.map(markQueued);
          if ('items' in current && Array.isArray(current.items)) {
            return { ...current, items: current.items.map(markQueued) };
          }
          return current;
        },
      );
      invalidateInvoiceListAndDetail(queryClient, variables.id);
      queryClient.invalidateQueries({ queryKey: invoiceKeys.emailQueue });
      queryClient.invalidateQueries({ queryKey: operationalSummaryKey });
    },
  });
}

export type InvoiceEmailRecipientsResponse = {
  recipients: InvoiceEmailRecipient[];
  defaultRecipient: InvoiceEmailRecipient | null;
};

export type InvoiceEmailDraftResponse = {
  subject: string;
  message: string;
};

export function useInvoiceEmailRecipients(invoiceId?: string, enabled = true) {
  return useQuery<InvoiceEmailRecipientsResponse>({
    queryKey: invoiceKeys.emailRecipients(invoiceId),
    enabled: Boolean(invoiceId) && enabled,
    queryFn: async () => {
      const response = await apiFetch(`/api/invoices/${invoiceId}/email-recipients`, { credentials: 'include' });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || 'Failed to load invoice email recipients');
      return payload.data;
    },
  });
}

/** Loads the server-owned default human message for the interactive single-send dialog. */
export function useInvoiceEmailDraft(invoiceId?: string, enabled = true) {
  return useQuery<InvoiceEmailDraftResponse>({
    queryKey: invoiceKeys.emailDraft(invoiceId),
    enabled: Boolean(invoiceId) && enabled,
    staleTime: 0,
    refetchOnMount: 'always',
    queryFn: async () => {
      const response = await apiFetch(`/api/invoices/${invoiceId}/email-draft`, { credentials: 'include' });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || 'Unable to prepare invoice email');
      return payload.data;
    },
  });
}

export function useBatchSendInvoices() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ invoiceIds, dryRun = false, idempotencyKey, allowUnapproved = false }: { invoiceIds: string[]; dryRun?: boolean; idempotencyKey?: string; allowUnapproved?: boolean }) => {
      const res = await apiFetch('/api/invoices/batch-send', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
        },
        body: JSON.stringify({ invoiceIds, dryRun, allowUnapproved }),
        credentials: 'include',
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        const error = new Error((payload as any).error || (payload as any).message || 'Failed to send selected invoices') as Error & { code?: string; data?: unknown };
        error.code = (payload as any).code;
        error.data = (payload as any).data;
        throw error;
      }
      return payload as {
        success: boolean;
        data: {
          selected: number;
          eligible: number;
          queued?: number;
          alreadyQueued?: number;
          blocked?: Array<{ invoiceId: string; recipientEmail: string; status: 'queued' | 'processing' | 'retrying' | 'needs_review' }>;
          recipientGroups: number;
          unapprovedCount: number;
          requiresUnapprovedOverride: boolean;
          skipped: Array<{ invoiceId: string; reason: string }>;
          deliveryMode: 'individual_invoice_messages';
          campaignId?: string | null;
        };
      };
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: invoiceKeys.all });
      queryClient.invalidateQueries({ queryKey: operationalSummaryKey });
    },
  });
}

export function useResolveInvoiceEmailDeliveryReview() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ jobId, retryThroughQueue = false }: { jobId: string; retryThroughQueue?: boolean }) => {
      const response = await apiFetch(`/api/invoices/email-queue/${jobId}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'verified_not_sent', retryThroughQueue }),
        credentials: 'include',
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || 'Unable to resolve invoice email delivery');
      return payload.data as { originalJobId: string; replacementJob: { id: string; status: InvoiceEmailDeliveryStatus; attemptCount: number; maxAttempts: number } | null; replayed: boolean };
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: invoiceKeys.all });
      queryClient.invalidateQueries({ queryKey: invoiceKeys.emailQueue });
    },
  });
}

// Apply payment
export function useApplyPayment() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (payload: { invoiceId: string; amount: number; method: string; notes?: string }) => {
      const res = await apiFetch('/api/payments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify(payload),
        credentials: 'include',
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || 'Failed to apply payment');
      }
      return res.json();
    },
    onSuccess: (_, variables) => {
      invalidateInvoiceListAndDetail(queryClient, variables.invoiceId);
    },
  });
}

// Delete payment
export function useDeletePayment() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, invoiceId }: { id: string; invoiceId: string }) => {
      const res = await apiFetch(`/api/payments/${id}`, {
        method: 'DELETE',
        credentials: 'include',
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || 'Failed to delete payment');
      }
      return res.json();
    },
    onSuccess: (_, variables) => {
      invalidateInvoiceListAndDetail(queryClient, variables.invoiceId);
    },
  });
}

// ---- Reminder hooks --------------------------------------------------------

export interface ReminderLogEntry {
  id: string;
  sentAt: string;
  recipientEmail: string | null;
  status: 'sent' | 'failed';
  reminderNumber: number;
  messageId: string | null;
  failureReason: string | null;
}

// Fetch reminder history for one invoice
export function useInvoiceReminderHistory(invoiceId: string | undefined) {
  return useQuery<ReminderLogEntry[]>({
    queryKey: invoiceKeys.reminderHistory(invoiceId),
    queryFn: async () => {
      if (!invoiceId) return [];
      const res = await apiFetch(`/api/invoices/${invoiceId}/reminder-history`, { credentials: 'include' });
      if (!res.ok) throw new Error('Failed to fetch reminder history');
      const data = await res.json();
      return (data.data || []) as ReminderLogEntry[];
    },
    enabled: !!invoiceId,
  });
}

// Manually send a reminder for one invoice
export function useSendInvoiceReminder() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (invoiceId: string) => {
      const res = await apiFetch(`/api/invoices/${invoiceId}/send-reminder`, {
        method: 'POST',
        credentials: 'include',
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Failed to send reminder');
      }
      return data as { success: true; data: { queued: number; jobIds: string[] } };
    },
    onSuccess: (_, invoiceId) => {
      invalidateInvoiceListAndDetail(queryClient, invoiceId);
      queryClient.invalidateQueries({ queryKey: invoiceKeys.reminderHistory(invoiceId) });
    },
  });
}

// Refresh invoice status
export function useRefreshInvoiceStatus() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const res = await apiFetch(`/api/invoices/${id}/refresh-status`, {
        method: 'POST',
        credentials: 'include',
      });
      if (!res.ok) throw new Error('Failed to refresh invoice status');
      return res.json();
    },
    onSuccess: (_, id) => {
      queryClient.invalidateQueries({ queryKey: orderListKey });
      invalidateInvoiceListAndDetail(queryClient, id);
    },
  });
}
