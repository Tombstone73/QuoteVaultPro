import { registerPaymentHistoryRoutes } from "./paymentHistory.routes";
import { invoiceDetailForDispatch, invoiceQueueForDispatch } from '../operations/invoiceReadProjection';
import { cancelInvoiceQueue, resolveInvoiceQueue, reviewStatusQueue } from '../operations/invoiceQueue';
import { previewInvoicePayment,previewInvoiceCredit,applyInvoiceCredit,postInvoicePayment } from '../operations/invoiceSettlement';
import { defineStaffProtected, defineStaffRead, staffActorFromRequest, staffOperationsFor, StaffOperationError, type StaffOperationActor } from '../operations';
import { voidManualPaymentOperation } from '../services/billing/manualPaymentVoidOperation';
import { recordManualPaymentOperation } from '../services/billing/manualPaymentRecordOperation';
import { issueFirstInvoice, markInvoiceSent, markSelectedSent, refreshInvoice } from '../services/billing/invoiceTransitionOperations';
import { invoiceEditOperation } from '../services/billing/invoiceEditOperation';
import { registerGroupedStripePaymentRoutes } from "./groupedStripePayments.routes";
import { registerInvoiceCustomerReleaseRoutes } from './invoiceCustomerRelease.routes';
import { getInvoiceCustomerReleaseDisplay, isInvoiceCustomerVisible } from '../lib/invoiceCustomerRelease';
import { getInvoiceCustomerPaymentEligibility } from '../lib/invoiceCustomerPaymentEligibility';
import { requireInvoiceBulkAction, resolveInvoiceBulkActionPermissions } from '../lib/invoiceBulkActionAuthority';
import { InvoicePaymentContextError } from '../services/invoicePaymentSession.service';
import type { Express } from "express";
import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { db } from "../db";
import { withOperationalEventScope } from '../services/operationalDependencyEvents';
import { stageInvoiceTimestampChange, stageInvoiceTransition } from '../services/invoiceOperationalDependencies';

import { auditLogs, companySettings, customerContactLinks, customerContacts, customerPortalAccess, customers, invoiceLineItems, invoiceReminderLogs, invoices, orders, organizations, payments, paymentWebhookEvents, manualPaymentMethodSchema, stripeRefundRequests } from "../../shared/schema";
import { stripeDiagnosticHandler, stripeDiagnosticLimiter } from "../services/stripePaymentDiagnostics";
import { createInvoiceEmailLog, createInvoiceFromOrder, getInvoiceSendStatus, getInvoiceSendStatuses, getInvoiceWithRelations, listInvoicesPageForOrganization, refreshInvoiceStatus, voidManualPaymentCanonical } from "../invoicesService";
import { invoiceListQueryValues, invoiceListQueryIds, invoiceListQueryBoolean, invoiceListColumnFilters } from "../invoiceListFilters";
import { READY_TO_FINALIZE_JOB_STATUSES, READY_TO_FINALIZE_SEND_STATUS } from '@shared/invoiceReadyToFinalize';
import { analyticsDateWindow } from '../services/reporting/calendarWindow';
import { getOrganizationTimezone } from '../services/orderDueDateService';
import { buildInvoiceEmailSentAudit } from "../lib/invoiceEmailAudit";
import { getInvoiceListReminderInfo, getInvoiceReminderPreviewForOrg, getInvoiceReminderSettingsForOrg, upsertInvoiceReminderSettingsForOrg } from "../invoiceReminderService";
import { queueReminder, queueReminderRun } from '../operations/invoiceReminders';
import { updateInvoiceReminderSettingsSchema } from "../../shared/schema";
import { readOrderBillingDecision, recomputeOrderBillingStatus } from "../services/orderBillingService";
import { fingerprint } from '../operations/readEvidence';
import { getValidAccessTokenForOrganization, syncSingleInvoiceToQuickBooksForOrganization, syncSinglePaymentToQuickBooksForOrganization } from "../quickbooksService";
import { computeInvoicePaymentRollup, getInvoicePaymentStatusLabel } from "../../shared/rollups/invoicePaymentRollup";
import { getStripeClient, getStripeWebhookSecret } from "../lib/stripe";
import { generateInvoicePdfBytes } from "../services/invoicePdf";
import { z } from "zod";
import { statusEmailReviewCommandSchema } from "@shared/statusEmailReview";
import { StatusEmailReviewError } from "../services/statusEmailReview";
import { integrationConnections } from "../../shared/schema";
import { resolveQuickBooksPreferencesFromOrgPreferences, type QuickBooksSyncPolicy } from "../../shared/quickBooksPreferences";
import { normalizeInvoiceAccountingDisplay, normalizeQuickBooksLineItemsSnapshot, resolveInvoicePdfFinancialSummary } from "../../shared/invoiceAccountingDisplay";
import { resolveHistoricalArState } from "../../shared/historicalArAuthority";
import { resolveHostedPaymentProvider, type HostedPaymentProvider } from "../../shared/paymentProviderResolution";
import { emailService } from "../emailService";
import { storage } from "../storage";
import { getPaymentSettings } from "../services/payments/paymentProvider.service";
import { resolveOrderPayment } from "../services/payments/paymentOrchestrator.service";
import { getPublicWebOrigin } from "../lib/appRuntimeConfig";
import { createInvoicePdfEmailAttachment } from "../services/invoiceEmailAttachment";
import { buildInvoiceEmailDraft, buildInvoiceEmailHtml, buildInvoiceEmailPlainText, buildInvoicePortalInvoiceUrl, resolveInvoiceEmailCompose } from "../services/invoiceEmailContent";
import { getInvoiceOrderContext } from "../services/invoiceOrderContext";
import { resolveInvoiceEmailPortalDestination } from "../services/customerPortalAccessService";
import { hydrateInvoicePdfLineItemsWithArtwork } from "../services/invoicePdfArtwork";
import { issueGuestInvoicePaymentToken } from "../services/guestInvoicePayment.service";
import { canonicalInvoiceOperations } from "../services/billing/canonicalInvoiceOperations";
import { approveInvoicesOperation, type approveInvoicesForAccounting } from "../services/invoiceAccountingApproval.service";
import { getInvoiceAccountingApprovalState, getInvoiceQuickBooksApprovalEligibility, isInvoiceApprovedForAccounting } from "../lib/invoiceAccountingApproval";
import { canonicalManualPaymentMethodValues, canonicalPaymentOperations, type CanonicalManualPaymentMethod } from "../services/billing/canonicalPaymentOperations";
import { customerPaymentAllocationModes } from "../../shared/customerPaymentAllocation";
import { buildInvoiceEmailRecipients, isValidInvoiceRecipientEmail, normalizeExplicitInvoiceRecipientEmails, type InvoiceEmailRecipient } from "../../shared/invoiceEmailRecipients";
import { captureAndApply as captureAndApplyStripeObservation, retryByEvent as retryStripeObservationByEvent } from "../services/stripePaymentReconciliationService";
import { resolveStripeReadiness } from "../services/stripeReadiness.service";
import { resolveStripeRuntimeConfig } from "../services/stripeRuntimeConfig.service";
import { getStripeRefundEligibility, stripeRefundIdempotencyKey, validateStripeRefundAmount } from "../services/stripeRefund.service";
import { recoverStripeRefundFromProcessor, StripeRefundRecoveryError } from "../services/stripeRefundRecovery.service";
import { resolveStripeRefundProviderLineage } from "../services/stripePaymentLineage.service";
import { applyInvoiceSendSuccessLifecycle } from "../services/invoiceSendLifecycleAutomation";
import { getInvoiceFinancialPaymentEligibility } from "../../shared/paymentOrchestration";
import { getCanonicalInvoiceCustomerContext } from "../services/invoiceCustomerProjection";
import { toInvoicePdfBillingParty } from "../../shared/invoiceBillingParty";
import {
  calculateDueDateFromSuccessfulCustomerSend,
  resolveInvoiceCustomerDeliveryTerms,
  resolveInvoiceSendAutomationPreferences,
  shouldRecalculateInvoiceDueDateAfterSuccessfulSend,
} from "../../shared/invoiceSendAutomation";
import type { StripePaymentConfirmSuccessResponse } from "../../shared/stripePaymentConfirm";
import { assertStripeAttemptIntent, findStripePaymentAttempt, retireCanceledStripeAttempt, markStripePaymentAttemptTerminalForPayment, recordStripePaymentAttemptIntent, reserveStripePaymentAttempt, resumeStripePaymentAttemptIntent } from "../services/stripePaymentAttempt.service";
import { recoverStripeInvoiceClaims, touchStripeCheckoutActivity, lockAndValidateStripeInvoices } from "../services/stripeInvoicePaymentClaims.service";
import {
  buildBulkInvoiceEmailRequestKey,
  enqueueBulkInvoiceEmailCampaign,
  enqueueInteractiveInvoiceEmailCampaign,
  getInvoiceEmailDeliveryStates,
  resolveCurrentInvoiceEmailDeliveryState,
  listInvoiceEmailDeliveryJobs,
  getBulkInvoiceEmailQueueConfig,
  getInvoiceEmailDeliveryFailureKind,
  markInvoiceEmailDeliveryFailure,
  recordInvoiceEmailDeliveryStage,
  registerCanonicalInvoiceEmailSender,
  resolveInvoiceEmailDeliveryNeedsReview,
  type BulkInvoiceEmailCandidate,
  type BulkInvoiceEmailSkip,
} from "../services/invoiceBulkEmailQueue.service";
import { cancelEmailQueueJobs, inspectInvoiceQueueSupersession } from "../services/emailQueueLifecycle.service";

// Minimal helper (matches server/routes.ts behavior)
async function commitInvoiceSyncMetadataWrite(
  organizationId: string, invoice: { id: string; status?: string | null; isHistorical?: boolean | null },
  write: () => Promise<Array<{ id: string }>>,
): Promise<void> {
  await withOperationalEventScope(async () => {
    const rows = await write();
    if (rows.some(row => row.id === invoice.id)) stageInvoiceTimestampChange({ organizationId,
      invoiceId: invoice.id, status: invoice.status, isHistorical: invoice.isHistorical, origin: 'staff' });
  }, { origin: 'staff' });
}

function getUserId(user: any): string | undefined {
  return user?.claims?.sub || user?.id;
}

function getRequestOrganizationId(req: any): string | undefined {
  return req.organizationId || (req.headers["x-organization-id"] as string);
}

function findCanonicalManualPaymentMethod(value: unknown): CanonicalManualPaymentMethod | undefined {
  const method = String(value);
  return canonicalManualPaymentMethodValues.find((candidate) => candidate === method);
}

function paymentsDebugLogsEnabled(): boolean {
  return String(process.env.PAYMENTS_DEBUG_LOGS || '').trim() === '1';
}

function getInvoiceEmailPublicWebOrigin(): string | null {
  const configured = getPublicWebOrigin() || String(process.env.APP_URL || "").trim() || null;
  if (!configured) return null;
  try {
    const parsed = new URL(configured);
    return parsed.protocol === "https:" ? parsed.origin : null;
  } catch {
    return null;
  }
}

const IMPORTED_QB_PAYMENT_RECONCILIATION_MESSAGE = 'Payments for imported QuickBooks invoices should be reconciled from QuickBooks until payment sync is enabled.';

/** Only wraps preparation steps that cannot submit email themselves. A timeout
 * here is a known pre-provider failure and is always safe for the queue to
 * retry. Provider submission has its own transport timeout in emailService. */
function withInvoiceEmailPreparationTimeout<T>(stage: string, operation: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(Object.assign(new Error(`${stage} timed out before the email provider was contacted.`), { invoiceEmailPreparationFailure: true })), timeoutMs);
    timer.unref?.();
    operation.then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
  });
}

function isImportedQuickBooksInvoice(invoice: Record<string, any> | null | undefined): boolean {
  return String(invoice?.importSource || '').trim().toLowerCase() === 'quickbooks';
}

function toInvoiceAccountingPayments(paymentRows: Array<Record<string, any>> | undefined) {
  return (paymentRows || []).map((payment) => ({
    id: payment.id,
    status: payment.status,
    amountCents: Number(payment.amountCents || 0),
    syncStatus: payment.syncStatus,
    externalAccountingId: payment.externalAccountingId,
    qbReconciledAt: payment.qbReconciledAt,
  }));
}

function withNormalizedInvoiceDisplay<T extends Record<string, any>>(invoice: T, paymentRows?: Array<Record<string, any>>) {
  return {
    ...invoice,
    ...getInvoiceCustomerReleaseDisplay(invoice),
    ...normalizeInvoiceAccountingDisplay({
      ...invoice,
      payments: paymentRows ? toInvoiceAccountingPayments(paymentRows) : undefined,
    }),
  };
}

function getImportedQuickBooksPaymentBlockReason(invoice: Record<string, any>, paymentRows: Array<Record<string, any>>) {
  if (resolveHistoricalArState(invoice) === null) return null;
  if (!isImportedQuickBooksInvoice(invoice)) return 'Imported invoices require an accounting-approved payment workflow.';
  if (resolveHistoricalArState(invoice) !== 'historical_open_ar_reconciled') return 'Imported invoice is not approved as open A/R.';

  const normalized = withNormalizedInvoiceDisplay(invoice, paymentRows) as any;
  if (Boolean(invoice.isHistorical)) return 'Historical imported QuickBooks invoices cannot accept payments.';
  if (!String(invoice.qbInvoiceId || '').trim()) return 'Imported QuickBooks invoice is missing its QuickBooks Invoice ID.';
  if (String(invoice.status || '').trim().toLowerCase() === 'void') return 'Cannot pay a void invoice';
  if (Number(normalized.displayRemainingCents || 0) <= 0) return 'Invoice is already paid';
  return null;
}

async function getQuickBooksSyncPolicyForOrganization(organizationId: string): Promise<QuickBooksSyncPolicy> {
  const [org] = await db
    .select({ settings: organizations.settings })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1);

  const rawPreferences = (org?.settings as any)?.preferences;
  const preferences = rawPreferences && typeof rawPreferences === "object" ? rawPreferences : {};
  return resolveQuickBooksPreferencesFromOrgPreferences(preferences).syncPolicy;
}

function logStripeCreateIntentDebug(params: {
  event:
    | 'stripe.create_intent.reuse_pending'
    | 'stripe.create_intent.reconcile_pending_succeeded'
    | 'stripe.create_intent.create_new';
  orgId: string;
  invoiceId: string;
  paymentId: string;
  stripePaymentIntentId: string;
  amountCents: number;
}) {
  if (!paymentsDebugLogsEnabled()) return;
  console.log(
    `event=${params.event} orgId=${params.orgId} invoiceId=${params.invoiceId} paymentId=${params.paymentId} hasStripePaymentIntentId=${Boolean(params.stripePaymentIntentId)} amountCents=${params.amountCents}`
  );
}

function extractQuickBooksErrorMessage(err: any): { message: string; statusCode: number } {
  const statusCode = Number(err?.statusCode || 500);

  const raw = String(err?.message || err || '').trim();
  if (!raw) return { message: 'QuickBooks sync failed', statusCode };

  // If the message contains embedded JSON (legacy "QuickBooks API error: <status> { ... }") attempt to extract Fault.Error[0].
  const jsonStart = raw.indexOf('{');
  if (jsonStart >= 0) {
    const maybeJson = raw.slice(jsonStart);
    try {
      const parsed = JSON.parse(maybeJson);
      const qbError = parsed?.Fault?.Error?.[0];
      const messagePart = qbError?.Message ? String(qbError.Message) : '';
      const detailPart = qbError?.Detail ? String(qbError.Detail) : '';
      const combined = [messagePart, detailPart].filter(Boolean).join(' - ');
      if (combined) return { message: combined, statusCode };
    } catch {
      // ignore
    }
  }

  return { message: raw.slice(0, 800), statusCode };
}

function toOneLineHumanMessage(input: unknown, maxLen = 220): string {
  const text = String(input || '').replace(/\s+/g, ' ').trim();
  if (!text) return 'QuickBooks sync failed';
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(0, maxLen - 1))}…`;
}

export async function registerMvpInvoicingRoutes(
  app: Express,
  deps: {
    isAuthenticated: any;
    tenantContext: any;
    requireOrgOwnerAdmin?: any;
  }
) {
  const { isAuthenticated, tenantContext, requireOrgOwnerAdmin } = deps;
  registerInvoiceCustomerReleaseRoutes(app, deps);
  const operations = staffOperationsFor(app);
  operations.register(voidManualPaymentOperation);
  operations.register(recordManualPaymentOperation);
  operations.register(issueFirstInvoice);
  operations.register(markInvoiceSent);
  operations.register(markSelectedSent);
  operations.register(refreshInvoice);
  operations.register(invoiceEditOperation);
  operations.register(cancelInvoiceQueue);
  operations.register(resolveInvoiceQueue);
  operations.register(reviewStatusQueue);
  operations.register(previewInvoicePayment);
  operations.register(previewInvoiceCredit);
  operations.register(applyInvoiceCredit);
  operations.register(postInvoicePayment);
  operations.register(queueReminder);
  operations.register(queueReminderRun);
  const postSettlement=(op:string,req:any,input:Record<string,unknown>)=>withOperationalEventScope(()=>db.transaction(tx=>operations.execute(op,staffActorFromRequest(req),input,tx)),{origin:'staff'});
  operations.register(approveInvoicesOperation);
  const postManual = (req: any, input: Record<string, unknown>) => withOperationalEventScope(() => db.transaction(tx => operations.execute(recordManualPaymentOperation.id, staffActorFromRequest(req), input, tx)), { origin: 'staff' });
  const ownerAdmin = (actor: StaffOperationActor) => actor.organizationRole === 'owner' || actor.organizationRole === 'admin';
  const reminderInput = updateInvoiceReminderSettingsSchema.omit({ organizationId: true }).strict();
  operations.register(defineStaffProtected({
    id: 'invoices.replaceReminderSettings', version: '1', description: 'Replace the organization reminder schedule and copy settings without running the reminder job.',
    transports: [{ method: 'PUT', path: '/api/invoices/reminder-settings' }], input: reminderInput, available: ownerAdmin, authorize: () => {},
    effects: ['Replace reminder intervals, limits, manual-billing pause and internal copy settings', 'Changes future reminder job eligibility; no immediate email'],
    async preview(actor, _input, tx) {
      const current = await getInvoiceReminderSettingsForOrg(actor.organizationId, tx);
      return { revision: JSON.stringify([current?.id, current?.updatedAt]), summary: 'Replace invoice reminder settings for this organization', details: { previouslyEnabled: current?.enabled ?? false } };
    },
    execute: (actor, input, tx) => upsertInvoiceReminderSettingsForOrg(actor.organizationId, input, tx),
  }));
  operations.register(defineStaffRead({
    id: 'invoices.emailQueue', description: 'Inspect the organization invoice email queue without processing delivery jobs.',
    transports: [{ method: 'GET', path: '/api/invoices/email-queue' }], available: ownerAdmin, authorize: () => {},
    input: z.object({ view: z.enum(['active','failed','sent','canceled','superseded','all']).default('active'), page: z.number().int().positive().default(1), pageSize: z.number().int().min(1).max(100).default(25) }).strict(),
    read: (actor, input) => listInvoiceEmailDeliveryJobs({ ...input, organizationId: actor.organizationId }),
    projectForDispatch: (_actor, data) => invoiceQueueForDispatch(data),
  }));
  operations.register(defineStaffRead({
    id: 'invoices.inspectQueueReconciliation', description: 'Inspect invoice email queue supersession without resolving or retrying delivery.',
    transports: [{ method: 'GET', path: '/api/invoices/email-queue/reconciliation' }], available: ownerAdmin, authorize: () => {},
    input: z.object({ invoiceId: z.string().min(1).max(128) }).strict(),
    read: (actor, { invoiceId }) => inspectInvoiceQueueSupersession(actor.organizationId, invoiceId),
  }));
  operations.register(defineStaffRead({
    id: 'invoices.reminderSettings', description: 'Read organization invoice reminder settings.',
    transports: [{ method: 'GET', path: '/api/invoices/reminder-settings' }], available: ownerAdmin, authorize: () => {}, input: z.object({}).strict(),
    read: actor => getInvoiceReminderSettingsForOrg(actor.organizationId),
  }));
  operations.register(defineStaffRead({
    id: 'invoices.reminderPreview', description: 'Read reminder eligibility for open invoices without sending email.',
    transports: [{ method: 'GET', path: '/api/invoices/reminder-preview' }], available: ownerAdmin, authorize: () => {}, input: z.object({}).strict(),
    read: actor => getInvoiceReminderPreviewForOrg(actor.organizationId),
  }));
  registerGroupedStripePaymentRoutes(app, deps);

  async function resolveInvoiceEmailRecipientsForOperations(input: {
    organizationId: string;
    invoiceId: string;
  }): Promise<{
    invoice: any;
    customer: any;
    recipients: InvoiceEmailRecipient[];
    defaultRecipient: InvoiceEmailRecipient | null;
  }> {
    const rel = await getInvoiceWithRelations(input.invoiceId);
    if (!rel || rel.invoice.organizationId !== input.organizationId) {
      throw Object.assign(new Error("Invoice not found"), { statusCode: 404 });
    }

    const invoice: any = rel.invoice;
    const customer = (rel as any).customer;
    const billingParty = (rel as any).billingParty;
    if (!billingParty) throw Object.assign(new Error("Invoice billing owner not found"), { statusCode: 404 });
    if (billingParty.kind === "contact") {
      const recipients = buildInvoiceEmailRecipients([{ email: billingParty.email, name: billingParty.name, source: "order_contact" as const }]);
      return { invoice, customer: billingParty, recipients, defaultRecipient: recipients[0] ?? null };
    }
    if (!customer) throw Object.assign(new Error("Customer not found"), { statusCode: 404 });

    let orderContact: { firstName: string; lastName: string; email: string | null } | null = null;
    if (invoice.orderId) {
      const [order] = await db
        .select({ contactId: orders.contactId })
        .from(orders)
        .where(and(eq(orders.id, invoice.orderId), eq(orders.organizationId, input.organizationId)))
        .limit(1);

      if (order?.contactId) {
        const [contact] = await db
          .select({ firstName: customerContacts.firstName, lastName: customerContacts.lastName, email: customerContacts.email })
          .from(customerContacts)
          .where(and(eq(customerContacts.id, order.contactId), eq(customerContacts.organizationId, input.organizationId)))
          .limit(1);
        orderContact = contact ?? null;
      }
    }

    const linkedContacts = await db
      .select({
        firstName: customerContacts.firstName,
        lastName: customerContacts.lastName,
        email: customerContacts.email,
        isPrimary: customerContactLinks.isPrimary,
        isBilling: customerContactLinks.isBilling,
      })
      .from(customerContactLinks)
      .innerJoin(customerContacts, and(
        eq(customerContactLinks.contactId, customerContacts.id),
        eq(customerContacts.organizationId, input.organizationId),
      ))
      .where(and(
        eq(customerContactLinks.organizationId, input.organizationId),
        eq(customerContactLinks.customerId, customer.id),
        eq(customerContactLinks.status, "active"),
        eq(customerContacts.status, "active"),
      ))
      .orderBy(desc(customerContactLinks.isPrimary), customerContacts.firstName, customerContacts.lastName);

    const contactName = (contact: { firstName: string; lastName: string }) =>
      `${contact.firstName || ""} ${contact.lastName || ""}`.trim() || "Contact";
    const primaryContacts = linkedContacts.filter((contact) => contact.isPrimary);
    const otherContacts = linkedContacts.filter((contact) => !contact.isPrimary);
    const billingContacts = linkedContacts.filter((contact) => contact.isBilling);
    const recipients = buildInvoiceEmailRecipients(billingContacts.length > 0
      ? billingContacts.map((contact) => ({ email: contact.email, name: contactName(contact), source: "billing_contact" as const }))
      : [
          ...(orderContact ? [{ email: orderContact.email, name: contactName(orderContact), source: "order_contact" as const }] : []),
          ...primaryContacts.map((contact) => ({ email: contact.email, name: contactName(contact), source: "customer_primary_contact" as const })),
          { email: customer.email, name: customer.companyName || "Customer account", source: "customer_account" as const },
          ...otherContacts.map((contact) => ({ email: contact.email, name: contactName(contact), source: "customer_contact" as const })),
        ]);

    return { invoice, customer: billingParty, recipients, defaultRecipient: recipients[0] ?? null };
  }

  /**
   * Builds the same server-owned default compose state used by delivery. The
   * projected first-send due date is deliberately not persisted here (or by
   * the draft endpoint); only provider-success lifecycle work can do that.
   */
  function buildInvoiceEmailComposeContext(input: {
    invoice: any;
    customer: any;
    companyName: string;
    organizationSettings: unknown;
    orderContext: Awaited<ReturnType<typeof getInvoiceOrderContext>>;
    useTemplates?: boolean;
    now: Date;
  }) {
    const automation = resolveInvoiceSendAutomationPreferences((input.organizationSettings as any)?.preferences);
    const projectedDueDate = shouldRecalculateInvoiceDueDateAfterSuccessfulSend({
      isFirstSuccessfulCustomerDelivery: !input.invoice.lastSentAt,
      automation,
    })
      ? calculateDueDateFromSuccessfulCustomerSend({
        successfulSentAt: input.now,
        terms: resolveInvoiceCustomerDeliveryTerms({
          invoiceTerms: input.invoice.terms,
          customerPaymentTerms: input.customer.paymentTerms,
        }),
      })
      : null;
    const invoiceForCustomerDelivery = projectedDueDate
      ? { ...input.invoice, dueDate: projectedDueDate }
      : input.invoice;
    const invoiceNumber = String(input.invoice.displayNumber || input.invoice.invoiceNumber || input.invoice.id);
    const templates = input.useTemplates === false ? {} : (input.organizationSettings as any)?.emailTemplates || {};
    const dueDate = projectedDueDate
      ? null
      : invoiceForCustomerDelivery.dueDate
        ? new Date(invoiceForCustomerDelivery.dueDate).toLocaleDateString()
        : null;
    return {
      invoiceForCustomerDelivery,
      invoiceNumber,
      draft: buildInvoiceEmailDraft({
        invoiceNumber,
        companyName: input.companyName,
        customerName: input.customer.name || input.customer.email || "Valued Customer",
        totalFormatted: (Number(input.invoice.totalCents || 0) / 100).toFixed(2),
        dueDate,
        orderNumber: input.orderContext?.orderNumber,
        poNumber: input.orderContext?.poNumber,
        jobLabel: input.orderContext?.jobLabel,
        subjectTemplate: templates.invoiceEmailSubject,
        bodyTemplate: templates.invoiceEmailBody,
      }),
    };
  }

  type InvoiceEmailOperationsResult =
    | { recipientEmail: string | null; recipientEmails: string[]; deliveries: InvoiceEmailOperationsResult[]; messageId?: string | null }
    | { invoiceId: string; invoiceNumber: string; recipientEmail: string; messageId: string | null; status: string };

  async function sendInvoiceEmailForOperations(input: {
    organizationId: string;
    invoiceId: string;
    userId?: string | null;
    userName?: string | null;
    toEmail?: string | null;
    recipientEmails?: unknown;
    deliveryJobId?: string | null;
    reviewedPdfSha256?: string | null;
    allowUnapproved?: boolean;
    subject?: unknown;
    message?: unknown;
  }): Promise<InvoiceEmailOperationsResult> {
    const logQueueDeliveryStage = async (stage: string, detail: Record<string, unknown> = {}) => {
      if (!input.deliveryJobId) return;
      console.log("[InvoiceEmailQueue]", { stage, jobId: input.deliveryJobId, invoiceId: input.invoiceId, organizationId: input.organizationId, ...detail });
      try {
        await recordInvoiceEmailDeliveryStage({
          organizationId: input.organizationId,
          deliveryJobId: input.deliveryJobId,
          stage,
        });
      } catch (error) {
        // Stage persistence is observability, never a reason to abandon a
        // customer email. The queue's own result persistence remains primary.
        console.warn("[InvoiceEmailQueue] stage persistence failed", {
          stage,
          jobId: input.deliveryJobId,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    };
    await logQueueDeliveryStage("email_settings_loading_started");
    const emailConfig = await storage.getDefaultEmailSettings(input.organizationId);
    if (!emailConfig) {
      throw Object.assign(
        new Error("Email is not configured. Please configure email settings in the admin panel before sending invoices."),
        { statusCode: 400 },
      );
    }

    await logQueueDeliveryStage("email_settings_loaded");
    let requestedRecipients: string[] | null = null;
    if (Array.isArray(input.recipientEmails)) {
      try {
        requestedRecipients = normalizeExplicitInvoiceRecipientEmails(input.recipientEmails);
      } catch (error: any) {
        throw Object.assign(new Error(error?.message || "Enter only valid recipient email addresses"), { statusCode: 400 });
      }
    }
    const requestedRecipient = requestedRecipients?.[0] ?? (input.toEmail == null ? null : String(input.toEmail).trim());
    if (requestedRecipient && !isValidInvoiceRecipientEmail(requestedRecipient)) {
      throw Object.assign(new Error("Enter a valid recipient email address"), { statusCode: 400 });
    }
    if (input.toEmail != null && !requestedRecipient) {
      throw Object.assign(new Error("Enter a valid recipient email address"), { statusCode: 400 });
    }

    await logQueueDeliveryStage("recipient_resolution_started");
    const recipientResolution = await resolveInvoiceEmailRecipientsForOperations({
      organizationId: input.organizationId,
      invoiceId: input.invoiceId,
    });
    await logQueueDeliveryStage("recipient_resolution_completed");
    let inv: any = recipientResolution.invoice;
    if (resolveHistoricalArState(inv) === 'historical_review_required') {
      throw Object.assign(new Error('Imported invoice requires accounting review before customer delivery.'), { statusCode: 409, code: 'HISTORICAL_AR_REVIEW_REQUIRED' });
    }
    const cust: any = recipientResolution.customer;
    const recipientsToSend = requestedRecipients
      ?? (requestedRecipient ? [requestedRecipient] : recipientResolution.recipients.map((recipient) => recipient.email));
    if (recipientsToSend.length > 1) {
      const deliveries = [];
      for (const recipientEmail of recipientsToSend) {
        deliveries.push(await sendInvoiceEmailForOperations({ ...input, recipientEmails: undefined, toEmail: recipientEmail }));
      }
      return {
        recipientEmail: recipientsToSend[0] ?? null,
        recipientEmails: recipientsToSend,
        deliveries,
      };
    }
    const recipientEmail = requestedRecipient || recipientResolution.defaultRecipient?.email || null;
    if (!recipientEmail) {
      throw Object.assign(new Error("No recipient email is available. Enter another email address before sending."), { statusCode: 400 });
    }

    const startingStatus = String(inv.status || "").toLowerCase();
    if (startingStatus === "void") throw Object.assign(new Error("Void invoices cannot be sent"), { statusCode: 400 });
    const sentWithUnapprovedOverride = !isInvoiceApprovedForAccounting(inv);
    if (sentWithUnapprovedOverride && !input.allowUnapproved) {
      throw Object.assign(new Error("Approve this invoice before sending, or explicitly choose Send Anyway."), {
        statusCode: 409,
        code: "INVOICE_APPROVAL_REQUIRED",
      });
    }
    // An Order-backed invoice is already a live receivable. Sending it is a
    // delivery action, not an implicit financial finalization transition.
    const [[orgCompany], [organization]] = await Promise.all([
      db.select().from(companySettings).where(eq(companySettings.organizationId, input.organizationId)),
      db.select({ settings: organizations.settings }).from(organizations).where(eq(organizations.id, input.organizationId)).limit(1),
    ]);
    const successfulSendCandidateAt = new Date();
    const companyName = orgCompany?.companyName || "QuoteVaultPro";
    const orderContext = await getInvoiceOrderContext({ organizationId: input.organizationId, orderId: inv.orderId, customerId: inv.customerId });
    const composeContext = buildInvoiceEmailComposeContext({
      invoice: inv,
      customer: cust,
      companyName,
      organizationSettings: organization?.settings,
      orderContext,
      useTemplates: !input.deliveryJobId,
      now: successfulSendCandidateAt,
    });
    // This is only a document preview. Durable invoice state is updated by the
    // post-provider-success lifecycle handler below, never when Send is pressed.
    const invoiceForCustomerDelivery = composeContext.invoiceForCustomerDelivery;
    const compose = resolveInvoiceEmailCompose({
      draft: composeContext.draft,
      subject: input.subject,
      message: input.message,
    });
    const {pdfBytes,paymentSummary}=await renderDeliveryAttachment({organizationId:input.organizationId,inv,cust,orgCompany,orderContext,invoiceForCustomerDelivery,logQueueDeliveryStage});
    if(input.reviewedPdfSha256 && createHash('sha256').update(pdfBytes).digest('hex')!==input.reviewedPdfSha256)throw new StaffOperationError(409,'Reviewed invoice attachment changed. Prepare a new send.');

    const invoiceNumber = composeContext.invoiceNumber;
    const filename = `invoice-${invoiceNumber}.pdf`;
    let pdfAttachment;
    try {
      await logQueueDeliveryStage("invoice_attachment_preparation_started");
      pdfAttachment = await withInvoiceEmailPreparationTimeout("Invoice PDF attachment preparation", createInvoicePdfEmailAttachment({ filename, pdfBytes }), 5_000);
      await logQueueDeliveryStage("invoice_attachment_preparation_completed");
    } catch (error) {
      console.error("[Invoice Send] PDF attachment validation failed", { invoiceId: input.invoiceId, organizationId: input.organizationId, message: error instanceof Error ? error.message : String(error) });
      throw error;
    }

    const canInvoiceBePaidOnline = cust.kind === "customer" && getInvoiceCustomerPaymentEligibility(inv, paymentSummary.amountDueCents).payable;
    const publicWebOrigin = getInvoiceEmailPublicWebOrigin();
    if (!publicWebOrigin && cust.kind === "customer") {
      throw Object.assign(new Error("A valid HTTPS public web origin is required for invoice portal delivery."), {
        status: 503,
        code: "INVOICE_PORTAL_ORIGIN_UNAVAILABLE",
      });
    }
    let portalDestination: Awaited<ReturnType<typeof resolveInvoiceEmailPortalDestination>> = null;
    await logQueueDeliveryStage("invoice_portal_destination_started");
    try {
      // A customer portal CTA is useful, but it is not a prerequisite for
      // delivering the invoice PDF.  Fall back to the canonical direct
      // invoice link if access preparation is unavailable.
      portalDestination = cust.kind === "customer" ? await withInvoiceEmailPreparationTimeout("Invoice portal link preparation", resolveInvoiceEmailPortalDestination({
        organizationId: input.organizationId,
        customerId: inv.customerId,
        recipientEmail,
        actorUserId: input.userId,
        returnTo: `/portal/invoices/${encodeURIComponent(inv.id)}`,
      }), 5_000) : null;
      await logQueueDeliveryStage("invoice_portal_destination_completed");
    } catch (error) {
      console.warn("[InvoiceEmailQueue] Invoice portal link omitted", {
        jobId: input.deliveryJobId,
        invoiceId: input.invoiceId,
        message: error instanceof Error ? error.message : String(error),
      });
      await logQueueDeliveryStage("invoice_portal_destination_omitted");
    }
    await logQueueDeliveryStage("invoice_rendering_completed", { pdfBytes: pdfBytes.length });
    const directInvoiceUrl = publicWebOrigin ? buildInvoicePortalInvoiceUrl({ publicWebOrigin, invoiceId: inv.id }) : null;
    const portalUrl = cust.kind === "contact" || !isInvoiceCustomerVisible(inv) ? null : portalDestination?.kind === "setup"
      ? portalDestination.url
      : directInvoiceUrl;
    let guestPaymentUrl: string | null = null;
    if (canInvoiceBePaidOnline) {
      await logQueueDeliveryStage("invoice_payment_link_started");
      try {
        const token = await withInvoiceEmailPreparationTimeout("Invoice payment link preparation", issueGuestInvoicePaymentToken({ organizationId: input.organizationId, invoiceId: inv.id, createdByUserId: input.userId }), 5_000);
        guestPaymentUrl = `${publicWebOrigin!}/pay/invoice/${encodeURIComponent(token)}`;
        await logQueueDeliveryStage("invoice_payment_link_completed");
      } catch (error) {
        console.warn("[InvoiceEmailQueue] Invoice payment link omitted", {
          jobId: input.deliveryJobId,
          invoiceId: input.invoiceId,
          message: error instanceof Error ? error.message : String(error),
        });
        await logQueueDeliveryStage("invoice_payment_link_omitted");
      }
    }

    const customerName = cust.name || cust.email || "Valued Customer";
    const totalFormatted = (Number(inv.totalCents || 0) / 100).toFixed(2);
    const dueDate = invoiceForCustomerDelivery.dueDate ? new Date(invoiceForCustomerDelivery.dueDate).toLocaleDateString() : "upon receipt";
    const emailHtml = buildInvoiceEmailHtml({
      invoiceNumber,
      companyName,
      customerName,
      totalFormatted,
      dueDate,
      poNumber: orderContext?.poNumber,
      jobLabel: orderContext?.jobLabel,
      portalUrl,
      hasBalanceDue: canInvoiceBePaidOnline,
      guestPaymentUrl,
      message: compose.message,
    });
    const emailText = buildInvoiceEmailPlainText({
      invoiceNumber,
      companyName,
      customerName,
      totalFormatted,
      dueDate,
      portalUrl,
      canPayOnline: canInvoiceBePaidOnline,
      guestPaymentUrl,
      message: compose.message,
    });

    const now = successfulSendCandidateAt;
    let messageId: string | null = null;
    let providerAccepted = false;
    try {
      // emailService records the durable provider boundary immediately before
      // Gmail's messages.send call.  Loading settings, templates, and OAuth
      // credentials is still pre-provider and must remain safely retryable.
      await logQueueDeliveryStage("email_provider_adapter_started");
      messageId = await emailService.sendEmail(input.organizationId, {
        to: recipientEmail,
        subject: compose.subject,
        html: emailHtml,
        text: emailText,
        attachments: [
          pdfAttachment,
        ] as any,
        deliveryJobId: input.deliveryJobId,
      });
      providerAccepted = true;
      await logQueueDeliveryStage("gmail_accepted", { providerMessageIdPresent: Boolean(messageId) });

      await createInvoiceEmailLog({
        organizationId: input.organizationId,
        invoiceId: input.invoiceId,
        recipientEmail,
        status: "sent",
        type: "invoice_send",
        messageId,
        sentAt: now,
      });
      await logQueueDeliveryStage("delivery_persistence_completed", { logStatus: "sent" });
    } catch (sendError) {
      if (!providerAccepted) {
        try {
          await createInvoiceEmailLog({
            organizationId: input.organizationId,
            invoiceId: input.invoiceId,
            recipientEmail,
            status: "failed",
            type: "invoice_send",
            messageId: null,
            sentAt: now,
          });
        } catch (logError) {
          console.error("[Invoice Send] Failed to write failed email log:", logError);
        }
      } else {
        // Gmail accepted the message but durable success recording did not
        // complete. A retry here could create a duplicate customer email.
        markInvoiceEmailDeliveryFailure(sendError as Error, "needs_review");
      }
      throw sendError;
    }

    const invoiceVersion = Number(inv.invoiceVersion || 1);
    let lifecycle;
    try {
      lifecycle = await applyInvoiceSendSuccessLifecycle({
        organizationId: input.organizationId,
        invoiceId: input.invoiceId,
        successfulSentAt: now,
        suppressAutomaticAccountingApproval: sentWithUnapprovedOverride,
      });
      await logQueueDeliveryStage("post_send_lifecycle_completed", {
        firstSuccessfulCustomerDelivery: lifecycle.isFirstSuccessfulCustomerDelivery,
        dueDateUpdated: lifecycle.dueDateUpdated,
        accountingApproved: lifecycle.accountingApproved,
      });
    } catch (persistenceError) {
      // Provider acceptance is already known. Preserve that uncertainty for
      // the worker instead of attempting another send on the next tick.
      throw markInvoiceEmailDeliveryFailure(persistenceError as Error, "needs_review");
    }

    if (inv.orderId) {
      const { applyWorkflowStatusPillFailSoft } = await import("../services/workflowStatusPillService");
      await applyWorkflowStatusPillFailSoft({
        organizationId: input.organizationId,
        orderId: String(inv.orderId),
        triggerKey: "invoice_finalized",
        actorUserId: String(input.userId || inv.createdByUserId),
        actorUserName: input.userName || "System",
        source: "system",
        reason: "Invoice sent",
        metadata: { invoiceId: inv.id, invoiceStatus: lifecycle.status },
      });
    }

    try {
      await db.insert(auditLogs).values(buildInvoiceEmailSentAudit({
        organizationId: input.organizationId,
        invoiceId: input.invoiceId,
        invoiceNumber: inv.invoiceNumber,
        actorUserId: input.userId,
        actorName: input.userName,
        recipientEmail,
        invoiceVersion,
        messageId,
        sentAt: now,
        sentWithUnapprovedOverride,
        subject: compose.subject,
        customizedSubject: compose.customizedSubject,
        customizedMessage: compose.customizedMessage,
      }) as any);
    } catch (auditError) {
      console.error("Audit log failed:", auditError);
    }

    return {
      invoiceId: input.invoiceId,
      invoiceNumber,
      recipientEmail,
      messageId,
      status: lifecycle.status,
    };
  }

  // The durable bulk worker delegates to this same canonical path. It never
  // duplicates recipient resolution, PDF generation, Gmail delivery, logging,
  // or invoice/audit mutations.
  registerCanonicalInvoiceEmailSender(sendInvoiceEmailForOperations);

  async function renderDeliveryAttachment({organizationId,inv,cust,orgCompany,orderContext,invoiceForCustomerDelivery,logQueueDeliveryStage=async()=>{}}:{organizationId:string;inv:any;cust:any;orgCompany:typeof companySettings.$inferSelect|undefined;orderContext:Awaited<ReturnType<typeof getInvoiceOrderContext>>;invoiceForCustomerDelivery:any;logQueueDeliveryStage?:(stage:string,detail?:Record<string,unknown>)=>Promise<void>}) {
    await logQueueDeliveryStage('invoice_data_loading_started');
    const lineItems=await db.select().from(invoiceLineItems).where(eq(invoiceLineItems.invoiceId,inv.id)).orderBy(invoiceLineItems.sortOrder,desc(invoiceLineItems.createdAt),invoiceLineItems.id);
    const paymentRows=await db.select().from(payments).where(and(eq(payments.invoiceId,inv.id),eq(payments.organizationId,organizationId))).orderBy(desc(payments.createdAt));
    const paymentSummary=resolveInvoicePdfFinancialSummary(inv,toInvoiceAccountingPayments(paymentRows));
    await logQueueDeliveryStage('invoice_data_loading_completed',{lineItemCount:lineItems.length});
    await logQueueDeliveryStage('invoice_rendering_started');await logQueueDeliveryStage('invoice_artwork_preparation_started');
    const pdfLineItems=await withInvoiceEmailPreparationTimeout('Invoice artwork preparation',hydrateInvoicePdfLineItemsWithArtwork({organizationId,lineItems:lineItems as any}),10000);
    await logQueueDeliveryStage('invoice_artwork_preparation_completed');await logQueueDeliveryStage('invoice_pdf_generation_started');
    const pdfBytes=await withInvoiceEmailPreparationTimeout('Invoice PDF generation',generateInvoicePdfBytes({invoice:invoiceForCustomerDelivery,customer:toInvoicePdfBillingParty(cust),companySettings:orgCompany?{...orgCompany,remittanceAddress:orgCompany.remittanceAddress?{...orgCompany.remittanceAddress,enabled:orgCompany.remittanceAddress.enabled===true}:null}:null,paymentSummary,lineItems:pdfLineItems,job:orderContext?{poNumber:orderContext.poNumber,jobNumber:orderContext.orderNumber,jobLabel:orderContext.jobLabel}:null}),15000);
    await logQueueDeliveryStage('invoice_pdf_generation_completed',{pdfBytes:pdfBytes.length});return {pdfBytes,paymentSummary};
  }

  /**
   * Validates one interactive Send/Resend request before it enters the durable
   * queue. Rendering, provider submission, audit, and invoice lifecycle work
   * remain in sendInvoiceEmailForOperations when the worker owns the claim.
   */
  async function prepareInteractiveInvoiceEmail(input: {
    organizationId: string;
    invoiceId: string;
    userId?: string | null;
    userName?: string | null;
    toEmail?: unknown;
    recipientEmails?: unknown;
    allowUnapproved?: boolean;
    subject?: unknown;
    message?: unknown;
    idempotencyKey?: string | null;
  }) {
    const emailConfig = await storage.getDefaultEmailSettings(input.organizationId);
    if (!emailConfig) {
      throw Object.assign(
        new Error("Email is not configured. Please configure email settings in the admin panel before sending invoices."),
        { statusCode: 400 },
      );
    }

    let requestedRecipients: string[] | null = null;
    if (Array.isArray(input.recipientEmails)) {
      try {
        requestedRecipients = normalizeExplicitInvoiceRecipientEmails(input.recipientEmails);
      } catch (error: any) {
        throw Object.assign(new Error(error?.message || "Enter only valid recipient email addresses"), { statusCode: 400 });
      }
    }
    const requestedRecipient = requestedRecipients?.[0] ?? (input.toEmail == null ? null : String(input.toEmail).trim());
    if (requestedRecipient && !isValidInvoiceRecipientEmail(requestedRecipient)) {
      throw Object.assign(new Error("Enter a valid recipient email address"), { statusCode: 400 });
    }
    if (input.toEmail != null && !requestedRecipient) {
      throw Object.assign(new Error("Enter a valid recipient email address"), { statusCode: 400 });
    }

    const resolution = await resolveInvoiceEmailRecipientsForOperations({
      organizationId: input.organizationId,
      invoiceId: input.invoiceId,
    });
    const invoice = resolution.invoice as any;
    if (resolveHistoricalArState(invoice) === 'historical_review_required') {
      throw Object.assign(new Error('Imported invoice requires accounting review before customer delivery.'), { statusCode: 409, code: 'HISTORICAL_AR_REVIEW_REQUIRED' });
    }
    const recipients = requestedRecipients
      ?? (requestedRecipient ? [requestedRecipient] : resolution.recipients.map((recipient) => recipient.email));
    if (recipients.length === 0) {
      throw Object.assign(new Error("No recipient email is available. Enter another email address before sending."), { statusCode: 400 });
    }
    if (String(invoice.status || "").toLowerCase() === "void") {
      throw Object.assign(new Error("Void invoices cannot be sent"), { statusCode: 400 });
    }
    if (!isInvoiceApprovedForAccounting(invoice) && !input.allowUnapproved) {
      throw Object.assign(new Error("Approve this invoice before sending, or explicitly choose Send Anyway."), {
        statusCode: 409,
        code: "INVOICE_APPROVAL_REQUIRED",
      });
    }

    const [[orgCompany], [organization]] = await Promise.all([
      db.select().from(companySettings).where(eq(companySettings.organizationId, input.organizationId)),
      db.select({ settings: organizations.settings }).from(organizations).where(eq(organizations.id, input.organizationId)).limit(1),
    ]);
    const orderContext=await getInvoiceOrderContext({organizationId:input.organizationId,orderId:invoice.orderId,customerId:invoice.customerId});
    const composeContext = buildInvoiceEmailComposeContext({
      invoice, customer: resolution.customer, companyName: orgCompany?.companyName || "QuoteVaultPro",
      organizationSettings: organization?.settings,
      orderContext,
      now: new Date(),
    });
    const defaultDraft=resolveInvoiceEmailCompose({draft:composeContext.draft,subject:input.subject,message:input.message});
    const attachment=await renderDeliveryAttachment({organizationId:input.organizationId,inv:invoice,cust:resolution.customer,orgCompany,orderContext,invoiceForCustomerDelivery:composeContext.invoiceForCustomerDelivery});
    const reviewedPdfSha256=createHash('sha256').update(attachment.pdfBytes).digest('hex');
    // UI requests retain this key across an uncertain HTTP response. External
    // callers without one still get a unique, explicit send attempt.
    return recipients.map((recipientEmail) => ({
        invoiceId: input.invoiceId,
        invoiceVersion: Math.max(1, Number(invoice.invoiceVersion || 1)),
        recipientEmail,
        allowUnapproved: input.allowUnapproved === true,
        subject: defaultDraft.subject,message:defaultDraft.message,reviewedPdfSha256,
      }));
  }

  // The browser configuration is scoped to an authorized invoice, rather than
  // trusting an account/org supplied by a client. It must be fetched before a
  // PaymentIntent is created so missing platform browser config cannot orphan
  // a pending payment attempt.
  app.get("/api/invoices/:id/payments/stripe/runtime-config", isAuthenticated, tenantContext, ...(requireOrgOwnerAdmin ? [requireOrgOwnerAdmin] : []), async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ success: false, error: "Missing organization context" });

      const rel = await getInvoiceWithRelations(req.params.id);
      if (!rel || (rel.invoice as any).organizationId !== organizationId) {
        return res.status(404).json({ success: false, error: "Invoice not found" });
      }

      const runtimeConfig = await resolveStripeRuntimeConfig(organizationId);
      if (!runtimeConfig.ok) {
        return res.status(409).json({ success: false, error: runtimeConfig.error, code: runtimeConfig.code });
      }

      return res.json({ success: true, data: runtimeConfig.data });
    } catch (error: any) {
      console.error("[StripeRuntimeConfig] staff invoice configuration failed", { message: String(error?.message || error) });
      return res.status(500).json({ success: false, error: "Unable to prepare Stripe payment configuration" });
    }
  });

  app.post("/api/invoices/:id/payments/stripe/diagnostics", stripeDiagnosticLimiter, isAuthenticated, tenantContext, ...(requireOrgOwnerAdmin ? [requireOrgOwnerAdmin] : []),
    stripeDiagnosticHandler(async (req) => {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return null;
      const rel = await getInvoiceWithRelations(req.params.id);
      return rel && rel.invoice.organizationId === organizationId ? { organizationId, invoiceId: rel.invoice.id } : null;
    }, ["staff_payment"]));

  // ------------------------------------------------------------
  // Stripe: Create PaymentIntent for invoice (full payment only)
  // ------------------------------------------------------------
  app.post("/api/invoices/:id/payments/stripe/create-intent", isAuthenticated, tenantContext, ...(requireOrgOwnerAdmin ? [requireOrgOwnerAdmin] : []), async (req: any, res) => {
    const paymentOrganizationId = getRequestOrganizationId(req);
    if (!paymentOrganizationId) return res.status(500).json({ success: false, error: "Missing organization context" });

    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ success: false, error: "Missing organization context" });

      // Defense in depth: this repeats the preflight used by the browser, so a
      // direct request cannot create an intent without valid platform browser
      // configuration or with a stale tenant account context.
      const runtimeConfig = await resolveStripeRuntimeConfig(organizationId);
      if (!runtimeConfig.ok) {
        return res.status(409).json({ success: false, error: runtimeConfig.error, code: runtimeConfig.code });
      }
      const stripeAccountId = runtimeConfig.data.connectedAccountId;

      const userId = getUserId(req.user);
      const userName = `${req.user?.firstName || ""} ${req.user?.lastName || ""}`.trim() || req.user?.email;
      if (!userId) return res.status(401).json({ success: false, error: "Missing user" });

      const rel = await getInvoiceWithRelations(req.params.id);
      if (!rel) return res.status(404).json({ success: false, error: "Invoice not found" });
      const inv: any = rel.invoice;
      if (inv.organizationId !== organizationId) return res.status(404).json({ success: false, error: "Invoice not found" });

      await recoverStripeInvoiceClaims({ organizationId, invoiceIds: [inv.id], retireInactive: true,
        restartUnsubmitted: req.body?.restartCheckout === true, requestKey: typeof req.body?.checkoutKey === "string" ? req.body.checkoutKey.slice(0, 200) : undefined });

      const paymentRows = await db
        .select()
        .from(payments)
        .where(and(eq(payments.invoiceId, inv.id), eq(payments.organizationId, organizationId)))
        .orderBy(desc(payments.createdAt));

      const importedPaymentBlockReason = getImportedQuickBooksPaymentBlockReason(inv, paymentRows as any);
      if (importedPaymentBlockReason) {
        return res.status(409).json({
          success: false,
          error: importedPaymentBlockReason,
          code: 'IMPORTED_QB_PAYMENT_RECONCILIATION_REQUIRED',
        });
      }

      const normalizedInvoice = withNormalizedInvoiceDisplay(inv, paymentRows as any) as any;
      const amountDueCents = Number(normalizedInvoice.displayRemainingCents || 0);
      const paymentEligibility = getInvoiceFinancialPaymentEligibility({ invoiceStatus: inv.status, remainingCents: amountDueCents });
      if (!paymentEligibility.payable) {
        return res.status(400).json({ success: false, error: paymentEligibility.blockedReason || "Invoice cannot accept payment" });
      }

      const currency = String(inv.currency || 'USD');

      // A changed invoice balance does not make an earlier PaymentIntent safe
      // to ignore. Verify its Stripe state before offering a second amount.
      const [differentAmountPending] = await db
        .select({ id: payments.id, stripePaymentIntentId: payments.stripePaymentIntentId, metadata: payments.metadata })
        .from(payments)
        .where(and(
          eq(payments.organizationId, organizationId),
          eq(payments.invoiceId, inv.id),
          eq(payments.provider, 'stripe'),
          eq(payments.status, 'pending'),
          ne(payments.amountCents, amountDueCents),
        ))
        .orderBy(desc(payments.createdAt))
        .limit(1);
      if (differentAmountPending && (!differentAmountPending.stripePaymentIntentId || (differentAmountPending.metadata as any)?.stripeAccountId !== stripeAccountId)) { return res.status(409).json({ success: false, error: 'Previous Stripe payment requires account/identity review' }); }
      if (differentAmountPending?.stripePaymentIntentId) {
        try {
          const stripe = getStripeClient();
          const pi = await stripe.paymentIntents.retrieve(String(differentAmountPending.stripePaymentIntentId), { stripeAccount: stripeAccountId } as any);
          const piStatus = String((pi as any).status || '').toLowerCase();
          if (piStatus === 'succeeded') {
            await captureAndApplyStripeObservation({
              eventId: `stripe-browser-create:${differentAmountPending.stripePaymentIntentId}:payment_intent.succeeded`,
              type: 'payment_intent.succeeded', organizationId, invoiceId: inv.id,
              paymentIntentId: String(differentAmountPending.stripePaymentIntentId), stripeAccountId,
              amountCents: Math.max(0, Math.round(Number((pi as any).amount_received ?? (pi as any).amount ?? 0))),
              currency: String((pi as any).currency || currency), occurredAt: new Date(),
            });
            return res.status(409).json({ success: false, error: 'Invoice is already paid' });
          }
          if (piStatus !== 'canceled' && piStatus !== 'failed') {
            return res.status(409).json({ success: false, code: 'STRIPE_PENDING_AMOUNT_MISMATCH', error: 'A previous Stripe payment is still awaiting completion.' });
          }
          await db.update(payments).set({
            status: piStatus === 'failed' ? 'failed' : 'canceled',
            ...(piStatus === 'failed' ? { failedAt: new Date() } : { canceledAt: new Date() }),
            updatedAt: new Date(),
          } as any).where(and(eq(payments.id, differentAmountPending.id), eq(payments.organizationId, organizationId)));
          await markStripePaymentAttemptTerminalForPayment({
            organizationId,
            paymentId: String(differentAmountPending.id),
            status: piStatus === 'failed' ? 'failed' : 'canceled',
          });
        } catch (error: any) {
          console.error('[StripeCreateIntent] failed to verify different-amount pending intent', { organizationId, invoiceId: inv.id, message: String(error?.message || error) });
          return res.status(502).json({ success: false, error: 'Unable to verify the previous Stripe payment attempt; it was left unchanged.' });
        }
      }

      // Idempotency: reuse existing pending Stripe payment for the same invoice + amountDue.
      const [existingPending] = await db
        .select()
        .from(payments)
        .where(
          and(
            eq(payments.organizationId, organizationId),
            eq(payments.invoiceId, inv.id),
            eq(payments.provider, 'stripe'),
            eq(payments.status, 'pending'),
            eq(payments.amountCents, amountDueCents)
          )
        )
        .orderBy(desc(payments.createdAt))
        .limit(1);

      if (existingPending && (!existingPending.stripePaymentIntentId || (existingPending.metadata as any)?.stripeAccountId !== stripeAccountId)) { return res.status(409).json({ success: false, error: 'Previous Stripe payment requires account/identity review' }); }
      if (existingPending) {
        const existingIntentId = (existingPending as any).stripePaymentIntentId ? String((existingPending as any).stripePaymentIntentId) : '';
        if (existingIntentId) {
          try {
            const stripe = getStripeClient();
            const pi = await stripe.paymentIntents.retrieve(existingIntentId, { stripeAccount: stripeAccountId } as any);
            const piStatus = String((pi as any).status || '').toLowerCase();

            // If Stripe already succeeded, reconcile to avoid any double-charge path.
            if (piStatus === 'succeeded') {
              logStripeCreateIntentDebug({
                event: 'stripe.create_intent.reconcile_pending_succeeded',
                orgId: organizationId,
                invoiceId: inv.id,
                paymentId: String((existingPending as any).id),
                stripePaymentIntentId: existingIntentId,
                amountCents: amountDueCents,
              });

              await captureAndApplyStripeObservation({
                eventId: `stripe-browser-create:${existingIntentId}:payment_intent.succeeded`,
                type: "payment_intent.succeeded",
                organizationId,
                invoiceId: inv.id,
                paymentIntentId: existingIntentId,
                stripeAccountId,
                amountCents: Math.max(0, Math.round(Number((pi as any).amount_received ?? (pi as any).amount ?? amountDueCents))),
                currency: String((pi as any).currency || currency),
                occurredAt: new Date(),
              });
              return res.status(400).json({ success: false, error: 'Invoice is already paid' });
            }

            if (['processing', 'requires_capture'].includes(piStatus)) return res.status(409).json({ success: false, error: 'Payment was submitted and is awaiting reconciliation. Check payment status before paying again.' });
            if (piStatus !== 'canceled' && (pi as any).client_secret) {
              await touchStripeCheckoutActivity(organizationId, inv.id, pi.id);
              logStripeCreateIntentDebug({
                event: 'stripe.create_intent.reuse_pending',
                orgId: organizationId,
                invoiceId: inv.id,
                paymentId: String((existingPending as any).id),
                stripePaymentIntentId: existingIntentId,
                amountCents: amountDueCents,
              });

              return res.json({
                success: true,
                data: {
                  clientSecret: String((pi as any).client_secret),
                  paymentId: (existingPending as any).id,
                  stripeAccountId,
                },
              });
            }

            if (piStatus !== 'canceled') return res.status(409).json({ success: false, error: 'Existing Stripe attempt requires review' });
            // Not usable: transition existing row out of pending, then continue to create a new PI.
            const now = new Date();
            await db
              .update(payments)
              .set({ status: 'canceled', syncStatus: 'skipped', canceledAt: now, failedAt: null, updatedAt: now } as any)
              .where(and(eq(payments.id, (existingPending as any).id), eq(payments.organizationId, organizationId)));
            await markStripePaymentAttemptTerminalForPayment({
              organizationId,
              paymentId: String((existingPending as any).id),
              status: 'canceled',
            });
          } catch (err: any) {
            console.error('[StripeCreateIntent] failed to retrieve existing intent', {
              organizationId,
              invoiceId: inv.id,
              paymentId: (existingPending as any).id,
              stripePaymentIntentId: existingIntentId,
              message: String(err?.message || err),
            });
            return res.status(502).json({ success: false, error: "Unable to verify the existing Stripe payment attempt; it was left unchanged." });
          }
        } else {
          return res.status(409).json({ success: false, error: 'Previous payment requires processor review' });
        }
      }

      // Reserve a durable collection attempt before contacting Stripe. Its
      // identity survives a network retry, but a Stripe-confirmed success is
      // terminal, so a later refund can reserve a distinct re-payment attempt.
      const invoiceDisplayNumber = String(inv.displayNumber || inv.invoiceNumber || inv.id);
      const reservation = await reserveStripePaymentAttempt({
        organizationId,
        invoiceId: inv.id,
        channel: 'staff',
        checkoutRequestKey: typeof req.body?.checkoutKey === "string" ? req.body.checkoutKey.slice(0, 200) : undefined,
        restartUnsubmitted: req.body?.restartCheckout === true,
        expectedCustomerId: inv.customerId,
        expectedInvoiceVersion: Number(inv.invoiceVersion || 1),
        amountCents: amountDueCents,
        currency,
        stripeAccountId,
        createdByUserId: userId,
        metadata: { invoiceNumber: invoiceDisplayNumber, importedQuickBooksInvoice: isImportedQuickBooksInvoice(inv), qbInvoiceId: inv.qbInvoiceId || null },
      });
      const attempt = reservation.attempt;
      if (Number(attempt.amountCents) !== amountDueCents || String(attempt.stripeAccountId) !== stripeAccountId) {
        return res.status(409).json({ success: false, code: 'STRIPE_PENDING_AMOUNT_MISMATCH', error: 'A previous Stripe payment is still awaiting completion.' });
      }

      const stripe = getStripeClient();
      const pi = await resumeStripePaymentAttemptIntent(attempt);

      assertStripeAttemptIntent(attempt, pi);
      if (pi.status === 'canceled') {
        await retireCanceledStripeAttempt(organizationId, attempt.id);
        return res.status(409).json({ success: false, error: 'Previous payment was canceled. Reopen checkout.' });
      }
      if (['processing', 'requires_capture'].includes(pi.status)) {
        return res.status(409).json({ success: false, error: 'Existing payment is still processing or awaiting capture.' });
      }
      if (!pi.client_secret) throw new Error('Stripe did not return client_secret');

      const paymentIntentId = pi.id;
      const clientSecret = pi.client_secret;

      await recordStripePaymentAttemptIntent({
        organizationId,
        attemptId: attempt.id,
        stripePaymentIntentId: paymentIntentId,
      });

      if (String((pi as any).status || '').toLowerCase() === 'succeeded') {
        await captureAndApplyStripeObservation({
          eventId: `stripe-browser-create:${paymentIntentId}:payment_intent.succeeded`,
          type: 'payment_intent.succeeded', organizationId, invoiceId: inv.id,
          paymentIntentId, paymentAttemptId: attempt.id, stripeAccountId,
          amountCents: Math.max(0, Math.round(Number((pi as any).amount_received ?? (pi as any).amount ?? amountDueCents))),
          currency: String((pi as any).currency || currency), occurredAt: new Date(),
        });
        return res.status(409).json({ success: false, error: 'Invoice is already paid' });
      }

      // Initiation is non-financial; settlement owns the payments ledger.
      const now = new Date();

      try {
        await db.insert(auditLogs).values({
          organizationId,
          userId: userId || null,
          userName,
          actionType: 'payment_intent_created',
          entityType: 'invoice',
          entityId: inv.id,
          entityName: String(inv.invoiceNumber),
          description: 'Stripe PaymentIntent created',
          newValues: { provider: 'stripe', stripePaymentIntentId: paymentIntentId, stripePaymentAttemptId: attempt.id, amountCents: amountDueCents } as any,
          createdAt: now,
        } as any);
      } catch {}

      return res.json({ success: true, data: { clientSecret, paymentId: null, paymentAttemptId: attempt.id, stripeAccountId } });
    } catch (error: any) {
      console.error('[StripeCreateIntent] failed', {
        invoiceId: String(req?.params?.id || ''),
        organizationId: getRequestOrganizationId(req) || null,
        message: String(error?.message || error),
      });
      return res.status(error.statusCode || 500).json({ success: false, error: error.message || 'Failed to create payment intent', code: error.code });
    }

  });

  // ------------------------------------------------------------
  // Confirm Stripe payment (called after client confirmPayment succeeds)
  // Checks PaymentIntent status and updates payment record immediately
  // ------------------------------------------------------------
  app.post("/api/invoices/:id/payments/stripe/validate", isAuthenticated, tenantContext, ...(requireOrgOwnerAdmin ? [requireOrgOwnerAdmin] : []), async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(401).json({ success: false });
      const rel = await getInvoiceWithRelations(req.params.id);
      if (!rel || rel.invoice.organizationId !== organizationId) return res.status(404).json({ success: false });
      const intentId = String(req.body?.paymentIntentId || "");
      const attempt = await findStripePaymentAttempt(organizationId, rel.invoice.id, intentId);
      const context = attempt || rel.payments.find(payment => payment.provider === "stripe" && payment.stripePaymentIntentId === intentId && ["pending", "failed"].includes(payment.status));
      if (!context) return res.status(409).json({ success: false, error: "Checkout is no longer active. Reopen the payment form." });
      await db.transaction(tx => lockAndValidateStripeInvoices(tx, organizationId, [{ invoiceId: rel.invoice.id,
        remainingCents: context.amountCents, currency: context.currency, allowApprovedImportedQuickBooks: true }]));
      await touchStripeCheckoutActivity(organizationId, rel.invoice.id, intentId);
      return res.json({ success: true, data: { eligible: true } });
    } catch (error: any) { return res.status(error.statusCode || 500).json({ success: false, error: error.message }); }
  });

  app.post("/api/invoices/:id/payments/stripe/confirm", isAuthenticated, tenantContext, ...(requireOrgOwnerAdmin ? [requireOrgOwnerAdmin] : []), async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ success: false, error: "Missing organization context" });

      const userId = getUserId(req.user);
      if (!userId) return res.status(401).json({ success: false, error: "Missing user" });

      const rel = await getInvoiceWithRelations(req.params.id);
      if (!rel) return res.status(404).json({ success: false, error: "Invoice not found" });
      const inv: any = rel.invoice;
      if (inv.organizationId !== organizationId) return res.status(404).json({ success: false, error: "Invoice not found" });
      const importedPaymentBlockReason = getImportedQuickBooksPaymentBlockReason(inv, rel.payments as any);
      if (importedPaymentBlockReason) {
        return res.status(409).json({
          success: false,
          error: importedPaymentBlockReason,
          code: 'IMPORTED_QB_PAYMENT_RECONCILIATION_REQUIRED',
        });
      }

      const { paymentIntentId } = req.body;
      if (!paymentIntentId || typeof paymentIntentId !== 'string') {
        return res.status(400).json({ success: false, error: "Missing paymentIntentId" });
      }

      const paymentSettings = await getPaymentSettings(organizationId);
      if (!paymentSettings.stripeEnabled) {
        return res.status(409).json({ success: false, error: 'Stripe is disabled for this organization.', code: 'STRIPE_NOT_ENABLED' });
      }

      const stripeReadiness = await resolveStripeReadiness(organizationId);
      const stripeAccountId = stripeReadiness.stripeAccountId;
      if (!stripeReadiness.readyForPayments || !stripeAccountId) {
        return res.status(409).json({
          success: false,
          error: stripeReadiness.lastError || 'Stripe is not ready for payments for this organization.',
          code: stripeReadiness.code || 'STRIPE_NOT_READY',
        });
      }

      // Retrieve PaymentIntent from Stripe
      const stripe = getStripeClient();
      const pi = await stripe.paymentIntents.retrieve(paymentIntentId, { stripeAccount: stripeAccountId } as any);
      const piStatus = String((pi as any).status || '').toLowerCase();

      const DEV = process.env.NODE_ENV === 'development';
      if (DEV) {
        console.log('[StripeConfirm] PaymentIntent status check', {
          invoiceId: inv.id,
          paymentIntentId,
          piStatus,
          organizationId,
        });
      }

      // Find the payment record
      const [payment] = await db
        .select()
        .from(payments)
        .where(and(
          eq(payments.organizationId, organizationId),
          eq(payments.invoiceId, inv.id),
          eq(payments.stripePaymentIntentId, paymentIntentId)
        ))
        .limit(1);

      const attempt = await findStripePaymentAttempt(organizationId, inv.id, paymentIntentId);
      if (!payment && !attempt) return res.status(404).json({ success: false, error: 'Payment attempt not found' });
      if (pi.metadata.organizationId !== organizationId || pi.metadata.invoiceId !== inv.id ||
        (attempt && attempt.stripeAccountId !== stripeAccountId) ||
        (payment && (payment as any).metadata?.stripeAccountId !== stripeAccountId)) {
        return res.status(409).json({ success: false, error: 'Payment identity changed' });
      }
      if (attempt) assertStripeAttemptIntent(attempt as any, pi);

      const currentStatus = String((payment as any)?.status || '').toLowerCase();
      const paymentAttemptId = typeof (payment as any)?.metadata?.stripePaymentAttemptId === 'string'
        ? (payment as any).metadata.stripePaymentAttemptId
        : attempt?.id || null;

      if (["succeeded", "payment_failed", "requires_payment_method", "canceled"].includes(piStatus)) {
        const type = piStatus === "succeeded"
          ? "payment_intent.succeeded"
          : piStatus === "canceled" ? "payment_intent.canceled" : "payment_intent.payment_failed";
        const expectedEffect = type === "payment_intent.succeeded"
          ? "succeeded"
          : type === "payment_intent.canceled" ? "canceled" : "failed";
        // A browser retry can encounter a previously captured observation for
        // this same PaymentIntent. Reapply that durable canonical observation
        // rather than returning a 500 and waiting for the background worker.
        const browserConfirmEventId = `stripe-browser-confirm:v2:${paymentIntentId}:${type}`;
        try {
          await captureAndApplyStripeObservation({
            // Version the synthetic browser observation so legacy observations
            // missing attempt identity cannot block the current fast path.
            eventId: browserConfirmEventId,
            type,
            organizationId,
            invoiceId: inv.id,
            paymentIntentId,
            paymentAttemptId,
            stripeAccountId,
            amountCents: Math.max(0, Math.round(Number((pi as any).amount_received ?? (pi as any).amount ?? (payment as any)?.amountCents ?? 0))),
            currency: String((pi as any).currency || (payment as any)?.currency || "USD"),
            occurredAt: new Date(),
          });
        } catch (captureError: any) {
          if (captureError?.code !== "STRIPE_EVENT_CONFLICT") throw captureError;

          const replay = await retryStripeObservationByEvent(browserConfirmEventId);
          if (!replay.processed || replay.effect !== expectedEffect || replay.invoiceId !== inv.id) {
            throw captureError;
          }
        }
      }

      // Fetch updated invoice with payments for rollup
      const updatedInvoice = await getInvoiceWithRelations(inv.id);
      const paymentRows = await db
        .select()
        .from(payments)
        .where(and(eq(payments.invoiceId, inv.id), eq(payments.organizationId, organizationId)))
        .orderBy(desc(payments.createdAt));

      const rollup = computeInvoicePaymentRollup({
        invoiceTotalCents: Number(inv.totalCents || 0),
        payments: paymentRows.map((p: any) => ({
          id: p.id,
          status: String(p.status || 'succeeded'),
          amountCents: Number(p.amountCents || 0),
        })),
      });

      const response: StripePaymentConfirmSuccessResponse = {
        success: true,
        data: {
          paymentStatus: piStatus,
          updated: piStatus === 'succeeded' && currentStatus !== 'succeeded',
          invoice: updatedInvoice?.invoice,
          rollup,
        },
      };
      return res.json(response);
    } catch (error: any) {
      console.error('[StripeConfirm] failed', {
        invoiceId: String(req?.params?.id || ''),
        organizationId: getRequestOrganizationId(req) || null,
        message: String(error?.message || error),
      });
      return res.status(500).json({ success: false, error: error.message || 'Failed to confirm payment' });
    }
  });

  registerPaymentHistoryRoutes(app, { isAuthenticated, tenantContext, getRequestOrganizationId });

  // ------------------------------------------------------------
  // Invoice PDF v1 (tenant-scoped)
  // ------------------------------------------------------------
  const invoiceTarget = z.object({ invoiceId: z.string().trim().min(1).max(128) }).strict();
  const staffInvoiceRead = { input: invoiceTarget, available: () => true, authorize: () => {} };
  async function renderInvoicePdf(organizationId: string, invoiceId: string) {

      const [inv] = await db
        .select()
        .from(invoices)
        .where(and(eq(invoices.id, invoiceId), eq(invoices.organizationId, organizationId)))
        .limit(1);

      if (!inv) throw new StaffOperationError(404, 'Invoice not found');

      const orderContext = await getInvoiceOrderContext({ organizationId, orderId: (inv as any).orderId });
      const job = orderContext
        ? { poNumber: orderContext.poNumber, jobNumber: orderContext.orderNumber, jobLabel: orderContext.jobLabel }
        : null;

      const customerContext = await getCanonicalInvoiceCustomerContext({ organizationId, invoiceId: inv.id });
      const cust = toInvoicePdfBillingParty(customerContext?.billingParty ?? null);

      // Company settings are optional; only include branding fields if present.
      const [orgCompany] = await db
        .select()
        .from(companySettings)
        .where(eq(companySettings.organizationId, organizationId))
        .limit(1);

      const lineItems = await db
        .select()
        .from(invoiceLineItems)
        .where(eq(invoiceLineItems.invoiceId, inv.id))
        .orderBy(invoiceLineItems.sortOrder, invoiceLineItems.createdAt, invoiceLineItems.id);

      const paymentRows = await db
        .select()
        .from(payments)
        .where(and(eq(payments.invoiceId, inv.id), eq(payments.organizationId, organizationId)))
        .orderBy(desc(payments.createdAt));

      const paymentSummary = resolveInvoicePdfFinancialSummary(inv, toInvoiceAccountingPayments(paymentRows));

      const pdfLineItems = await hydrateInvoicePdfLineItemsWithArtwork({
        organizationId,
        lineItems: lineItems as any,
      });
      const pdfCompanySettings = orgCompany ? {
        ...orgCompany,
        remittanceAddress: orgCompany.remittanceAddress
          ? { ...orgCompany.remittanceAddress, enabled: orgCompany.remittanceAddress.enabled === true }
          : null,
      } : null;
      const pdfBytes = await generateInvoicePdfBytes({
        invoice: inv,
        customer: cust,
        companySettings: pdfCompanySettings,
        paymentSummary,
        lineItems: pdfLineItems,
        job,
      });

      const invoiceNumber = (inv as any).displayNumber || ((inv as any).invoiceNumber ? String((inv as any).invoiceNumber) : inv.id);
      const filename = `invoice-${String(invoiceNumber).replace(/[^\w.-]/g, '_')}.pdf`;
      return { filename, pdfBytes, invoiceId };
  }
  const invoicePdfBytes = new WeakMap<object, Uint8Array>();
  operations.register(defineStaffRead({ ...staffInvoiceRead, input:invoiceTarget.extend({sha256:z.string().regex(/^[a-f0-9]{64}$/).optional()}), id: 'invoices.pdf', description: 'Render the exact invoice PDF for authenticated download.',
    transports: [{method:'GET', path:'/api/invoices/:id/pdf'}],
    async read(a,i) { const pdf=await renderInvoicePdf(a.organizationId,i.invoiceId);const sha256=createHash('sha256').update(pdf.pdfBytes).digest('hex');if(i.sha256 && sha256!==i.sha256)throw new StaffOperationError(409,'Invoice PDF has changed. Review the current invoice.');const artifact={filename:pdf.filename,contentType:'application/pdf',sha256,href:`/api/invoices/${encodeURIComponent(i.invoiceId)}/pdf?download=1&sha256=${sha256}`};invoicePdfBytes.set(artifact,pdf.pdfBytes);return artifact; },
  }));
  app.get('/api/invoices/:id/pdf', isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const artifact=await operations.read('invoices.pdf',staffActorFromRequest(req),{invoiceId:req.params.id,sha256:req.query.sha256}) as {filename:string};const {filename}=artifact;const pdfBytes=invoicePdfBytes.get(artifact);invoicePdfBytes.delete(artifact);if(!pdfBytes)throw new Error('Invoice PDF unavailable');
      const wantsDownload = String(req.query.download || '') === '1';

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader(
        'Content-Disposition',
        `${wantsDownload ? 'attachment' : 'inline'}; filename="${filename}"`
      );

      return res.status(200).send(Buffer.from(pdfBytes));
    } catch (error: any) {
      console.error('Error generating invoice PDF:', error);
      return res.status(error instanceof StaffOperationError ? error.status : 500).json({ error: error.message || 'Failed to generate PDF' });
    }
  });

  // ------------------------------------------------------------
  // One customer payment allocated across selected invoice balances.
  // This route deliberately never delegates to the single-invoice payment route.
  // ------------------------------------------------------------
  const customerPaymentSchema = z.object({ expectedCustomerId: z.string().min(1).optional(), invoiceIds: z.array(z.string().min(1)).min(1).max(100), amountCents: z.coerce.number().int().positive(), allocationMode: z.enum(customerPaymentAllocationModes), customAllocations: z.array(z.object({ invoiceId: z.string().min(1), amountCents: z.coerce.number().int().nonnegative() })).optional(), method: manualPaymentMethodSchema.optional(), appliedAt: z.string().optional(), notes: z.string().max(5000).optional(), reference: z.string().max(255).optional(), expectedRemainingCents: z.record(z.string(), z.coerce.number().int().nonnegative()).optional(), expectedAllocations: z.array(z.object({ invoiceId: z.string().min(1), amountCents: z.coerce.number().int().positive() })).min(1).max(100).optional() });
  app.get('/api/invoices/bulk-action-permissions', isAuthenticated, tenantContext, async (req: any, res) => {
    try { return res.json({ success: true, data: await resolveInvoiceBulkActionPermissions(req) }); }
    catch (error) { return res.status(500).json({ success: false, error: 'Unable to resolve Invoice permissions.' }); }
  });
  app.post('/api/invoices/customer-payment/preview', isAuthenticated, tenantContext, requireInvoiceBulkAction('payment'), async (req: any, res) => {
    try { const body = customerPaymentSchema.omit({ method: true, appliedAt: true, notes: true, reference: true, expectedRemainingCents: true, expectedAllocations: true }).parse(req.body || {}); return res.json({ success: true, data: await operations.read(previewInvoicePayment.id,staffActorFromRequest(req),body) }); }
    catch (error: any) { return res.status(error?.statusCode || error.status || (error?.name === 'ZodError' ? 400 : 500)).json({ error: error.message || 'Unable to preview customer payment.', code: error.code, blockedInvoice: error.blockedInvoice }); }
  });
  app.post('/api/invoices/customer-payment', isAuthenticated, tenantContext, requireInvoiceBulkAction('payment'), async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      const actorUserId = getUserId(req.user);
      if (!organizationId) return res.status(500).json({ error: 'Missing organization context' });
      if (!actorUserId) return res.status(401).json({ error: 'Missing user' });
      const body = customerPaymentSchema.extend({ method: manualPaymentMethodSchema }).parse(req.body || {});
      const appliedAt = body.appliedAt ? new Date(body.appliedAt) : new Date();
      if (Number.isNaN(appliedAt.getTime())) return res.status(400).json({ error: 'Invalid appliedAt' });
      const idempotencyKey = String(req.headers['idempotency-key'] || '').trim();
      if (!idempotencyKey) return res.status(400).json({ error: 'Idempotency-Key header is required', code: 'IDEMPOTENCY_KEY_REQUIRED' });
      const method = findCanonicalManualPaymentMethod(body.method);
      if (!method) return res.status(400).json({ error: 'Unsupported manual payment method' });
      const {expectedRemainingCents,...fields}=body;
      return res.json({success:true,data:await postSettlement(postInvoicePayment.id,req,{...fields,method,appliedAt:appliedAt.toISOString(),requestKey:idempotencyKey,expectedBalances:expectedRemainingCents?Object.entries(expectedRemainingCents).map(([invoiceId,remainingCents])=>({invoiceId,remainingCents})):undefined})});
    }
    catch (error: any) { const notFound = error?.code === 'INVOICE_NOT_FOUND' || error?.code === 'ORDER_NOT_FOUND'; return res.status(notFound ? 404 : error?.statusCode || error.status || (error?.name === 'ZodError' ? 400 : 500)).json({ error: error.message || 'Unable to record customer payment.', code: error.code, blockedInvoice: error.blockedInvoice }); }
  });

  // ------------------------------------------------------------
  // Manual payments v1: Record a non-Stripe payment
  // ------------------------------------------------------------
  app.post('/api/invoices/:id/payments/manual', isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ error: 'Missing organization context' });

      const userId = getUserId(req.user);
      const userName = `${req.user?.firstName || ''} ${req.user?.lastName || ''}`.trim() || req.user?.email;
      if (!userId) return res.status(401).json({ error: 'Missing user' });

      const body = z
        .object({
          amountCents: z.coerce.number().int().positive(),
          method: manualPaymentMethodSchema,
          appliedAt: z.string().optional(),
          notes: z.string().max(5000).optional(),
          reference: z.string().max(255).optional(),
        })
        .parse(req.body || {});

      const rel = await getInvoiceWithRelations(req.params.id);
      if (!rel) return res.status(404).json({ error: 'Invoice not found' });
      const inv: any = rel.invoice;
      if (inv.organizationId !== organizationId) return res.status(404).json({ error: 'Invoice not found' });
      const importedPaymentBlockReason = getImportedQuickBooksPaymentBlockReason(inv, rel.payments as any);
      if (importedPaymentBlockReason) {
        return res.status(409).json({
          error: importedPaymentBlockReason,
          code: 'IMPORTED_QB_PAYMENT_RECONCILIATION_REQUIRED',
        });
      }

      const status = String(inv.status || '').toLowerCase();
      if (status === 'void') return res.status(400).json({ error: 'Cannot record payment on a void invoice' });

      const appliedAt = body.appliedAt ? new Date(body.appliedAt) : undefined;
      if (appliedAt && Number.isNaN(appliedAt.getTime())) return res.status(400).json({ error: 'Invalid appliedAt' });

      const method = findCanonicalManualPaymentMethod(body.method);
      if (!method) {
        return res.status(400).json({ error: 'Unsupported manual payment method' });
      }
      const idempotencyKey = String(req.headers['idempotency-key'] || req.body?.idempotencyKey || '').trim();
      if (!idempotencyKey) return res.status(400).json({ error: 'Idempotency-Key header is required', code: 'IDEMPOTENCY_KEY_REQUIRED' });

      const payment = await postManual(req, { invoiceId: inv.id, amountCents: body.amountCents, method, appliedAt: appliedAt?.toISOString(), notes: body.notes, reference: body.reference, idempotencyKey });
      const refreshed = await getInvoiceWithRelations(inv.id, organizationId);
      if (!refreshed) return res.status(404).json({ error: 'Invoice not found' });
      const rollup = computeInvoicePaymentRollup({ invoiceTotalCents: Number(refreshed.invoice.totalCents || 0), payments: refreshed.payments.map(p => ({ id: p.id, status: p.status || 'succeeded', amountCents: Number(p.amountCents || 0) })) });
      return res.json({ success: true, data: { payment, invoice: refreshed.invoice, rollup } });
    } catch (error: any) {
      if (error?.name === 'ZodError') {
        return res.status(400).json({ error: error.message || 'Invalid request' });
      }
      if (error?.code) {
        const conflictCodes = new Set(['INVOICE_NOT_PAYABLE', 'IMPORTED_QB_PAYMENT_RECONCILIATION_REQUIRED', 'OVERPAYMENT_NOT_ALLOWED', 'IDEMPOTENCY_KEY_CONFLICT']);
        const notFound = error.code === 'INVOICE_NOT_FOUND' || error.code === 'ORDER_NOT_FOUND';
        return res.status(notFound ? 404 : conflictCodes.has(error.code) ? 409 : Number(error.statusCode || 400)).json({ error: error.message, code: error.code });
      }
      console.error('Error recording manual payment:', error);
      if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
      return res.status(500).json({ error: error.message || 'Failed to record manual payment' });
    }
  });

  // ------------------------------------------------------------
  // Manual payments v1: Void (soft-void) a manual payment
  // ------------------------------------------------------------
  app.post('/api/invoices/:id/payments/:paymentId/void', isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ error: 'Missing organization context' });

      const userId = getUserId(req.user);
      const userName = `${req.user?.firstName || ''} ${req.user?.lastName || ''}`.trim() || req.user?.email;
      if (!userId) return res.status(401).json({ error: 'Missing user' });

      const rel = await getInvoiceWithRelations(req.params.id);
      if (!rel) return res.status(404).json({ error: 'Invoice not found' });
      const inv: any = rel.invoice;
      if (inv.organizationId !== organizationId) return res.status(404).json({ error: 'Invoice not found' });

      const paymentId = String(req.params.paymentId || '');
      if (!paymentId) return res.status(400).json({ error: 'Missing paymentId' });

      const result = await withOperationalEventScope(() => db.transaction(tx => operations.execute(voidManualPaymentOperation.id, staffActorFromRequest(req), { invoiceId: inv.id, paymentId }, tx)), { origin: 'staff' }) as Awaited<ReturnType<typeof voidManualPaymentCanonical>>;
      const paymentRowsAfter = await db.select().from(payments).where(and(
        eq(payments.invoiceId, inv.id),
        eq(payments.organizationId, organizationId),
      ));
      const rollup = computeInvoicePaymentRollup({
        invoiceTotalCents: Number(inv.totalCents || 0),
        payments: paymentRowsAfter.map((p: any) => ({ id: p.id, status: String(p.status || 'succeeded'), amountCents: Number(p.amountCents || 0) })),
      });
      return res.json({ success: true, data: { payment: result.payment, invoice: result.invoice, rollup } });
    } catch (error: any) {
      console.error('Error voiding manual payment:', error);
      if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
      return res.status(500).json({ error: error.message || 'Failed to void payment' });
    }
  });

  // ------------------------------------------------------------
  // Stripe refunds: tenant-scoped initiation only. A signed webhook remains
  // authoritative for the immutable negative payment effect and invoice rollup.
  // ------------------------------------------------------------
  app.post('/api/invoices/:invoiceId/payments/:paymentId/stripe/refund', isAuthenticated, tenantContext, ...(requireOrgOwnerAdmin ? [requireOrgOwnerAdmin] : []), async (req: any, res) => {
    let initiatedRequest: any = null;
    let initiatedOrganizationId: string | null = null;
    let initiatedUserId: string | null = null;
    let initiatedUserName: string | null = null;
    const refundInput = z.object({ amountCents: z.number().int().positive().max(99_999_999) }).safeParse(req.body);
    const requestId = String(req.headers['idempotency-key'] || '').trim();
    if (!refundInput.success) return res.status(400).json({ success: false, code: 'STRIPE_REFUND_AMOUNT_REQUIRED', error: 'A positive integer refund amount in cents is required.' });
    if (!/^[A-Za-z0-9._:-]{8,128}$/.test(requestId)) {
      return res.status(400).json({ success: false, code: 'STRIPE_REFUND_IDEMPOTENCY_KEY_REQUIRED', error: 'A valid Idempotency-Key is required to initiate a refund.' });
    }

    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ success: false, error: 'Missing organization context' });
      const userId = getUserId(req.user);
      const userName = `${req.user?.firstName || ''} ${req.user?.lastName || ''}`.trim() || req.user?.email || null;
      if (!userId) return res.status(401).json({ success: false, error: 'Missing user' });
      initiatedOrganizationId = organizationId;
      initiatedUserId = userId;
      initiatedUserName = userName;

      const invoiceId = String(req.params.invoiceId || '').trim();
      const paymentId = String(req.params.paymentId || '').trim();
      const [payment] = await db.select().from(payments).where(and(
        eq(payments.id, paymentId),
        eq(payments.invoiceId, invoiceId),
        eq(payments.organizationId, organizationId),
      )).limit(1);
      if (!payment) return res.status(404).json({ success: false, error: 'Payment not found' });

      const providerLineage = await resolveStripeRefundProviderLineage(db, { organizationId, payment });
      if (!providerLineage) {
        return res.status(409).json({ success: false, code: 'STRIPE_REFUND_PAYMENT_INTENT_MISSING', error: 'The original Stripe payment reference is missing.' });
      }
      const originalAccountId = providerLineage.stripeAccountId;
      const paymentIntentId = providerLineage.paymentIntentId;
      const eligibility = getStripeRefundEligibility({ originalPayment: { ...(payment as any), stripePaymentIntentId: paymentIntentId }, refundEffects: [] });
      if (!eligibility.ok) return res.status(409).json({ success: false, code: eligibility.code, error: eligibility.error });
      if (!originalAccountId) {
        return res.status(409).json({ success: false, code: 'STRIPE_REFUND_ORIGINAL_ACCOUNT_MISSING', error: 'The original Stripe connected-account context is missing.' });
      }

      const readiness = await resolveStripeReadiness(organizationId);
      const stripeAccountId = String(readiness.stripeAccountId || '').trim();
      if (!readiness.readyForPayments || !stripeAccountId) {
        return res.status(409).json({ success: false, code: readiness.code || 'STRIPE_NOT_READY', error: readiness.lastError || 'Stripe is not ready for refunds for this organization.' });
      }
      if (stripeAccountId !== originalAccountId) {
        return res.status(409).json({ success: false, code: 'STRIPE_REFUND_CONNECTED_ACCOUNT_MISMATCH', error: 'The connected Stripe account does not match the original payment.' });
      }

      const stripe = getStripeClient();
      const intent: any = await stripe.paymentIntents.retrieve(paymentIntentId, { stripeAccount: stripeAccountId } as any);
      const intentAmountCents = Math.max(0, Math.round(Number(intent.amount_received ?? intent.amount ?? 0)));
      const legacyPaymentContextMatches = providerLineage.source === 'legacy_invoice_payment' &&
        intentAmountCents === Number((payment as any).amountCents || 0) &&
        String(intent.metadata?.invoiceId || '') === invoiceId && String(intent.metadata?.stripeAccountId || '') === stripeAccountId;
      const groupedPaymentContextMatches = providerLineage.source === 'customer_payment_batch' &&
        intentAmountCents === Number((providerLineage.batch as any).amountCents || 0) &&
        String(intent.metadata?.customerPaymentBatchId || '') === String((providerLineage.batch as any).id) &&
        String(intent.metadata?.customerId || '') === String((providerLineage.batch as any).customerId);
      if (String(intent.status || '').toLowerCase() !== 'succeeded' ||
        String(intent.metadata?.organizationId || '') !== organizationId ||
        (!legacyPaymentContextMatches && !groupedPaymentContextMatches)) {
        return res.status(409).json({ success: false, code: 'STRIPE_REFUND_PAYMENT_CONTEXT_MISMATCH', error: 'The original Stripe payment could not be verified for this invoice and connected account.' });
      }

      const idempotencyKey = stripeRefundIdempotencyKey({ originalPaymentId: paymentId, requestId });
      const reservation = await db.transaction(async (tx) => {
        // Serialize each original charge's refundable balance while retaining a
        // short transaction: never hold a database lock during a Stripe call.
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`stripe-refund:${organizationId}:${paymentId}`}))`);
        const [existing] = await tx.select().from(stripeRefundRequests).where(and(
          eq(stripeRefundRequests.organizationId, organizationId),
          eq(stripeRefundRequests.idempotencyKey, idempotencyKey),
        )).limit(1);
        if (existing) {
          if (String(existing.paymentId) !== paymentId || Number(existing.amountCents) !== refundInput.data.amountCents) {
            throw Object.assign(new Error('Idempotency key was already used for a different refund request.'), { code: 'STRIPE_REFUND_IDEMPOTENCY_CONFLICT' });
          }
          if (String(existing.status || '').toLowerCase() === 'failed') {
            throw Object.assign(new Error('This refund request was rejected. Submit a new request with a new Idempotency-Key after correcting the issue.'), { code: 'STRIPE_REFUND_REQUEST_FAILED' });
          }
          return { request: existing as any, reused: true };
        }

        const refundEffects = await tx.select({ status: payments.status, amountCents: payments.amountCents, metadata: payments.metadata })
          .from(payments)
          .where(and(eq(payments.organizationId, organizationId), eq(payments.invoiceId, invoiceId), eq(payments.provider, 'stripe'), eq(payments.status, 'refunded')));
        const pendingReservations = await tx.select({ amountCents: stripeRefundRequests.amountCents }).from(stripeRefundRequests).where(and(
          eq(stripeRefundRequests.organizationId, organizationId),
          eq(stripeRefundRequests.paymentId, paymentId),
          inArray(stripeRefundRequests.status, ['reserved', 'submitted']),
        ));
        const refreshedEligibility = getStripeRefundEligibility({
          originalPayment: payment as any,
          refundEffects: refundEffects as any,
          pendingReservationCents: pendingReservations.reduce((total, row) => total + Math.max(0, Number(row.amountCents || 0)), 0),
        });
        if (!refreshedEligibility.ok) throw Object.assign(new Error(refreshedEligibility.error), { code: refreshedEligibility.code });
        const amountValidation = validateStripeRefundAmount(refundInput.data.amountCents, refreshedEligibility.remainingCents);
        if (!amountValidation.ok) throw Object.assign(new Error(amountValidation.error), { code: amountValidation.code });

        const [created] = await tx.insert(stripeRefundRequests).values({
          organizationId,
          invoiceId,
          paymentId,
          stripePaymentIntentId: paymentIntentId,
          stripeAccountId,
          amountCents: amountValidation.amountCents,
          currency: String((payment as any).currency || 'USD').toUpperCase(),
          idempotencyKey,
          status: 'reserved',
          createdByUserId: userId,
          metadata: { requestId, originalPaymentId: paymentId },
        } as any).returning();
        await tx.insert(auditLogs).values({
          organizationId,
          userId,
          userName,
          actionType: 'stripe_refund_initiated',
          entityType: 'invoice_payment',
          entityId: paymentId,
          entityName: invoiceId,
          description: 'Stripe refund initiation reserved; webhook reconciliation is pending.',
          newValues: { invoiceId, paymentId, stripePaymentIntentId: paymentIntentId, amountCents: amountValidation.amountCents, requestId, status: 'reserved' } as any,
          createdAt: new Date(),
        } as any);
        return { request: created as any, reused: false };
      });
      initiatedRequest = reservation.request;

      // Stripe's idempotency layer is intentionally invoked even for a retry
      // after a process interruption. It is the money-moving authority; the
      // local reservation only controls concurrency and auditability.
      const refund: any = await stripe.refunds.create({
        payment_intent: paymentIntentId,
        amount: Number(reservation.request.amountCents),
        metadata: {
          organizationId,
          invoiceId,
          paymentId,
          stripeAccountId,
          refundRequestId: String(reservation.request.id),
        },
      }, { stripeAccount: stripeAccountId, idempotencyKey } as any);

      const processorStatus = String(refund.status || '').toLowerCase();
      const terminalFailure = ['failed', 'canceled'].includes(processorStatus);
      await db.transaction(async (tx) => {
        // Never overwrite a webhook-confirmed terminal state. A successful
        // synchronous Stripe response is still merely submitted locally until
        // the signed event is reconciled.
        await tx.update(stripeRefundRequests).set({
          stripeRefundId: String(refund.id || '') || null,
          status: terminalFailure ? 'failed' : 'submitted',
          updatedAt: new Date(),
        } as any).where(and(
          eq(stripeRefundRequests.id, reservation.request.id),
          eq(stripeRefundRequests.organizationId, organizationId),
          eq(stripeRefundRequests.status, 'reserved'),
        ));
        if (!reservation.reused) {
          await tx.insert(auditLogs).values({
            organizationId,
            userId,
            userName,
            actionType: terminalFailure ? 'stripe_refund_rejected' : 'stripe_refund_submitted',
            entityType: 'invoice_payment',
            entityId: paymentId,
            entityName: invoiceId,
            description: terminalFailure ? 'Stripe refund request was rejected before reconciliation.' : 'Stripe refund request submitted; signed webhook reconciliation is pending.',
            newValues: { invoiceId, paymentId, stripePaymentIntentId: paymentIntentId, amountCents: Number(reservation.request.amountCents), requestId, status: terminalFailure ? 'failed' : 'submitted' } as any,
            createdAt: new Date(),
          } as any);
        }
      });

      if (terminalFailure) {
        return res.status(409).json({
          success: false,
          code: 'STRIPE_REFUND_REQUEST_FAILED',
          error: 'Stripe rejected the refund request. No local payment state was changed.',
        });
      }

      return res.status(reservation.reused ? 200 : 202).json({
        success: true,
        data: {
          requestId: String(reservation.request.id),
          paymentId,
          amountCents: Number(reservation.request.amountCents),
          processor: 'stripe',
          status: 'pending_reconciliation',
          reused: reservation.reused,
        },
      });
    } catch (error: any) {
      const code = String(error?.code || '');
      const known = new Set([
        'STRIPE_REFUND_IDEMPOTENCY_CONFLICT', 'STRIPE_REFUND_AMOUNT_EXCEEDS_REMAINING', 'STRIPE_REFUND_AMOUNT_REQUIRED',
        'STRIPE_REFUND_PROVIDER_INVALID', 'STRIPE_REFUND_PAYMENT_NOT_SETTLED', 'STRIPE_REFUND_PAYMENT_INTENT_MISSING', 'STRIPE_REFUND_AMOUNT_INVALID', 'STRIPE_REFUND_REQUEST_FAILED',
      ]);
      if (known.has(code)) return res.status(409).json({ success: false, code, error: error.message });
      // A known Stripe validation/permission failure definitively created no
      // refund, so release the reservation. Network/timeout failures are left
      // reserved: retrying the same Idempotency-Key is the only safe outcome.
      const terminalStripeError = ['StripeInvalidRequestError', 'StripePermissionError'].includes(String(error?.type || error?.name || ''));
      if (terminalStripeError && initiatedRequest && initiatedOrganizationId) {
        try {
          await db.transaction(async (tx) => {
            await tx.update(stripeRefundRequests).set({ status: 'failed', updatedAt: new Date() } as any).where(and(
              eq(stripeRefundRequests.id, initiatedRequest.id),
              eq(stripeRefundRequests.organizationId, initiatedOrganizationId!),
              inArray(stripeRefundRequests.status, ['reserved', 'submitted']),
            ));
            await tx.insert(auditLogs).values({
              organizationId: initiatedOrganizationId!, userId: initiatedUserId, userName: initiatedUserName,
              actionType: 'stripe_refund_rejected', entityType: 'invoice_payment', entityId: String(initiatedRequest.paymentId), entityName: String(initiatedRequest.invoiceId),
              description: 'Stripe rejected the refund request before reconciliation.',
              newValues: { paymentId: initiatedRequest.paymentId, stripePaymentIntentId: initiatedRequest.stripePaymentIntentId, amountCents: initiatedRequest.amountCents, requestId: initiatedRequest.metadata?.requestId, status: 'failed' } as any,
              createdAt: new Date(),
            } as any);
          });
        } catch (auditError: any) {
          console.error('[StripeRefund] terminal failure audit update failed', { message: String(auditError?.message || auditError) });
        }
      }
      console.error('[StripeRefund] initiation failed', { organizationId: getRequestOrganizationId(req), invoiceId: req.params.invoiceId, paymentId: req.params.paymentId, code, message: String(error?.message || error) });
      return res.status(502).json({ success: false, code: 'STRIPE_REFUND_INITIATION_FAILED', error: 'Unable to initiate the Stripe refund. No local payment state was changed.' });
    }
  });

  // ------------------------------------------------------------
  // Stripe webhook (no auth) - idempotent + fail-soft
  // Uses req.rawBody (captured by express.json verify in server/index.ts)
  // ------------------------------------------------------------
  app.post('/api/payments/stripe/webhook', async (req: any, res) => {
    const signature = req.headers['stripe-signature'];
    if (!signature || typeof signature !== 'string') return res.status(400).send('Missing stripe-signature');

    let event: any;
    try {
      const stripe = getStripeClient();
      const webhookSecret = getStripeWebhookSecret();
      const rawBody: Buffer = Buffer.isBuffer(req.rawBody) ? req.rawBody : Buffer.from(req.rawBody || '');
      event = stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
    } catch (err: any) {
      console.error('[StripeWebhook] signature verification failed:', err);
      return res.status(400).send('Invalid signature');
    }

    const provider = 'stripe';
    const eventId = String(event.id);
    const type = String(event.type);
    const receivedAt = new Date();

    const stripeAccountIdFromEvent = event?.account ? String(event.account) : null;

    // Attempt to extract orgId from metadata (if available)
    const obj: any = event?.data?.object;
    const orgFromMetadata = obj?.metadata?.organizationId ? String(obj.metadata.organizationId) : null;

    let resolvedOrganizationId: string | null = orgFromMetadata;
    if (!resolvedOrganizationId && stripeAccountIdFromEvent) {
      const [conn] = await db
        .select()
        .from(integrationConnections)
        .where(and(eq(integrationConnections.provider, 'stripe'), eq(integrationConnections.externalAccountId, stripeAccountIdFromEvent)))
        .limit(1);
      resolvedOrganizationId = conn?.organizationId ? String(conn.organizationId) : null;
    }

    try {
      await db
        .insert(paymentWebhookEvents)
        .values({
          provider,
          eventId,
          type,
          organizationId: resolvedOrganizationId,
          status: 'received',
          receivedAt,
          payload: event as any,
        } as any)
        .onConflictDoNothing({ target: [paymentWebhookEvents.provider, paymentWebhookEvents.eventId] });

      const [existing] = await db
        .select()
        .from(paymentWebhookEvents)
        .where(and(eq(paymentWebhookEvents.provider, provider), eq(paymentWebhookEvents.eventId, eventId)))
        .limit(1);

      if (existing?.processedAt && String(existing.status) === 'processed') {
        return res.json({ received: true });
      }

      // Process events
      if (type === 'payment_intent.succeeded') {
        const pi: any = obj;
        const intentId = String(pi.id);
        const invoiceId = pi?.metadata?.invoiceId ? String(pi.metadata.invoiceId) : null;
        const customerPaymentBatchId = pi?.metadata?.customerPaymentBatchId ? String(pi.metadata.customerPaymentBatchId) : null;
        const organizationId = pi?.metadata?.organizationId ? String(pi.metadata.organizationId) : resolvedOrganizationId;
        const stripeAccountId = stripeAccountIdFromEvent || (pi?.metadata?.stripeAccountId ? String(pi.metadata.stripeAccountId) : null);

        if ((!invoiceId && !customerPaymentBatchId) || !organizationId) {
          console.error('[StripeWebhook] missing metadata', {
            eventId,
            type,
            hasStripePaymentIntentId: !!intentId,
            hasInvoiceId: !!invoiceId,
            hasCustomerPaymentBatchId: !!customerPaymentBatchId,
            hasOrganizationId: !!organizationId,
            hasStripeAccountId: !!stripeAccountId,
          });
          throw new Error('Missing invoiceId or customerPaymentBatchId/organizationId in PaymentIntent metadata');
        }

        if (stripeAccountId) {
          const [conn] = await db
            .select()
            .from(integrationConnections)
            .where(and(eq(integrationConnections.provider, 'stripe'), eq(integrationConnections.externalAccountId, stripeAccountId)))
            .limit(1);

          if (!conn || String(conn.organizationId) !== String(organizationId)) {
            console.error('[StripeWebhook] stripeAccountId org mismatch', {
              eventId,
              type,
              hasStripeAccountId: !!stripeAccountId,
              organizationId,
              resolvedOrganizationId,
            });
            throw new Error('Stripe account does not match organization');
          }
        }

        const amountCents = Math.max(0, Math.round(Number(pi.amount_received ?? pi.amount ?? 0)));
        const currency = String(pi.currency || 'usd').toUpperCase();
        const now = new Date();

        await captureAndApplyStripeObservation({
          eventId,
          type,
          organizationId,
          invoiceId,
          paymentIntentId: intentId,
          paymentAttemptId: pi?.metadata?.stripePaymentAttemptId ? String(pi.metadata.stripePaymentAttemptId) : null,
          stripeAccountId,
          amountCents,
          currency,
          occurredAt: receivedAt,
        });
        return res.json({ received: true });
      } else if (type === 'payment_intent.payment_failed') {
        const pi: any = obj;
        const intentId = String(pi.id);
        const organizationId = pi?.metadata?.organizationId ? String(pi.metadata.organizationId) : resolvedOrganizationId;
        const now = new Date();

        if (!organizationId) {
          console.error('[StripeWebhook] payment_failed missing organizationId', {
            eventId,
            type,
            hasStripePaymentIntentId: !!intentId,
            hasStripeAccountId: !!stripeAccountIdFromEvent,
          });
          throw new Error('Missing organizationId for payment_failed');
        }

        const stripeAccountId = stripeAccountIdFromEvent || (pi?.metadata?.stripeAccountId ? String(pi.metadata.stripeAccountId) : null);
        if (stripeAccountId) {
          const [conn] = await db.select({ organizationId: integrationConnections.organizationId }).from(integrationConnections).where(and(
            eq(integrationConnections.provider, "stripe"),
            eq(integrationConnections.externalAccountId, stripeAccountId),
          )).limit(1);
          if (!conn || String(conn.organizationId) !== String(organizationId)) throw new Error("Stripe account does not match organization");
        }

        await captureAndApplyStripeObservation({
          eventId,
          type,
          organizationId,
          invoiceId: pi?.metadata?.invoiceId ? String(pi.metadata.invoiceId) : null,
          paymentIntentId: intentId,
          paymentAttemptId: pi?.metadata?.stripePaymentAttemptId ? String(pi.metadata.stripePaymentAttemptId) : null,
          stripeAccountId,
          amountCents: Math.max(0, Math.round(Number(pi.amount_received ?? pi.amount ?? 0))),
          currency: String(pi.currency || "USD"),
          occurredAt: now,
        });
        return res.json({ received: true });
      } else if (type === 'payment_intent.canceled') {
        const pi: any = obj;
        const intentId = String(pi.id);
        const organizationId = pi?.metadata?.organizationId ? String(pi.metadata.organizationId) : resolvedOrganizationId;
        const now = new Date();

        if (!organizationId) {
          console.error('[StripeWebhook] canceled missing organizationId', {
            eventId,
            type,
            hasStripePaymentIntentId: !!intentId,
            hasStripeAccountId: !!stripeAccountIdFromEvent,
          });
          throw new Error('Missing organizationId for canceled');
        }

        const stripeAccountId = stripeAccountIdFromEvent || (pi?.metadata?.stripeAccountId ? String(pi.metadata.stripeAccountId) : null);
        if (stripeAccountId) {
          const [conn] = await db.select({ organizationId: integrationConnections.organizationId }).from(integrationConnections).where(and(
            eq(integrationConnections.provider, "stripe"),
            eq(integrationConnections.externalAccountId, stripeAccountId),
          )).limit(1);
          if (!conn || String(conn.organizationId) !== String(organizationId)) throw new Error("Stripe account does not match organization");
        }

        await captureAndApplyStripeObservation({
          eventId,
          type,
          organizationId,
          invoiceId: pi?.metadata?.invoiceId ? String(pi.metadata.invoiceId) : null,
          paymentIntentId: intentId,
          paymentAttemptId: pi?.metadata?.stripePaymentAttemptId ? String(pi.metadata.stripePaymentAttemptId) : null,
          stripeAccountId,
          amountCents: Math.max(0, Math.round(Number(pi.amount_received ?? pi.amount ?? 0))),
          currency: String(pi.currency || "USD"),
          occurredAt: now,
        });
        return res.json({ received: true });
      } else if (type === "refund.created" || type === "refund.updated") {
        const refund: any = obj;
        const organizationId = refund?.metadata?.organizationId ? String(refund.metadata.organizationId) : resolvedOrganizationId;
        const paymentIntentId = String(refund?.payment_intent || refund?.metadata?.paymentIntentId || "");
        if (!organizationId || !paymentIntentId) throw new Error("Stripe refund is missing organization or PaymentIntent identity");
        const stripeAccountId = stripeAccountIdFromEvent || (refund?.metadata?.stripeAccountId ? String(refund.metadata.stripeAccountId) : null);
        if (stripeAccountId) {
          const [conn] = await db.select({ organizationId: integrationConnections.organizationId }).from(integrationConnections).where(and(
            eq(integrationConnections.provider, "stripe"),
            eq(integrationConnections.externalAccountId, stripeAccountId),
          )).limit(1);
          if (!conn || String(conn.organizationId) !== organizationId) throw new Error("Stripe account does not match organization");
        }
        await captureAndApplyStripeObservation({
          eventId,
          type,
          organizationId,
          invoiceId: refund?.metadata?.invoiceId ? String(refund.metadata.invoiceId) : null,
          paymentIntentId,
          stripeAccountId,
          amountCents: Math.max(0, Math.round(Number(refund.amount ?? refund.amount_refunded ?? 0))),
          currency: String(refund.currency || "USD"),
          refundId: refund.id ? String(refund.id) : null,
          refundRequestId: refund?.metadata?.refundRequestId ? String(refund.metadata.refundRequestId) : null,
          refundAmountCents: Math.max(0, Math.round(Number(refund.amount ?? refund.amount_refunded ?? 0))),
          refundStatus: String(refund.status || "succeeded"),
          occurredAt: receivedAt,
        });
        return res.json({ received: true });
      } else {
        // ignore safely
      }

      await db
        .update(paymentWebhookEvents)
        .set({ status: 'processed', processedAt: new Date() } as any)
        .where(and(eq(paymentWebhookEvents.provider, provider), eq(paymentWebhookEvents.eventId, eventId)));

      return res.json({ received: true });
    } catch (err: any) {
      console.error('[StripeWebhook] processing failed', {
        eventId,
        type,
        hasStripeAccountId: !!stripeAccountIdFromEvent,
        message: String(err?.message || err),
      });
      try {
        await db
          .update(paymentWebhookEvents)
          .set({ status: 'error', error: String(err?.message || err), processedAt: new Date() } as any)
          .where(and(eq(paymentWebhookEvents.provider, provider), eq(paymentWebhookEvents.eventId, eventId)));
      } catch {}
      // Return 500 so Stripe retries (idempotency table prevents double-processing)
      return res.status(500).send('Webhook processing failed');
    }
  });

  // ------------------------------------------------------------
  // Invoices: list/detail (tenant-scoped)
  // ------------------------------------------------------------
  const text = z.string().optional();
  const values = z.union([z.string(), z.array(z.string())]).optional();
  const listQuery = z.object({ status: values, customerId: text, customerIds: values, invoiceIds: z.array(z.string().min(1).max(128)).max(200).optional(), orderId: text, search: text,
    preset: z.literal('ready_to_finalize').optional(), postedFrom: z.string().date().optional(), postedThrough: z.string().date().optional(),
    sortBy: text, sortDir: text, includePaidHistorical: text, includeCanceled: text, includeSummary: text, pageSize: text, limit: text,
    page: text, offset: text, accountingApproval: values, customer: text, contact: text, jobName: text, purchaseOrderNumber: text,
    columnOrderNumber: text, invoiceNumber: text, issueDateFrom: text, issueDateTo: text, dueDateFrom: text, dueDateTo: text,
    sendStatus: values, lastSent: text, totalMin: text, totalMax: text, paidMin: text, paidMax: text, balanceMin: text,
    balanceMax: text, jobStatus: values, excludeCustomerId: text, excludeCustomerIds: values }).strict();
  operations.register(defineStaffRead({ id: 'invoices.list', description: 'Invoice list with date, status, customer and selection filters. totalsByCurrency covers every filtered invoice before pagination, not balance or tenant-wide dashboard metrics.',
    transports: [{ method: 'GET', path: '/api/invoices' }], input: listQuery, available: () => true, authorize: () => {},
    async read({ organizationId, permissions }, query) {
      const statusValues = invoiceListQueryValues(query.status, ['draft', 'finalized', 'sent', 'unpaid', 'partially_paid', 'credit', 'paid', 'paid_historical', 'overdue', 'billed', 'void'], 'status');
      const { customerId, orderId, search, sortBy, sortDir } = query;
      const customerIds = invoiceListQueryIds(query.customerIds);
      const includePaidHistorical = invoiceListQueryBoolean(query.includePaidHistorical, 'includePaidHistorical');
      const includeCanceled = invoiceListQueryBoolean(query.includeCanceled, 'includeCanceled');
      const columnFilters = invoiceListColumnFilters(query.preset === 'ready_to_finalize'
        ? {...query, jobStatus: READY_TO_FINALIZE_JOB_STATUSES.join(','), sendStatus: READY_TO_FINALIZE_SEND_STATUS} : query);
      if (query.postedFrom && query.postedThrough && query.postedFrom > query.postedThrough) throw new StaffOperationError(400, 'Posted dates are out of order.');
      const date = query.postedFrom || query.postedThrough;
      const postedWindow = date ? analyticsDateWindow(query.postedFrom || date, query.postedThrough || date, await getOrganizationTimezone(organizationId)) : undefined;
      const includeSummary = query.includeSummary === '1';
      const requestedPageSize = Number.parseInt(query.pageSize ?? query.limit ?? "50", 10);
      const limit = Math.min(Math.max(Number.isFinite(requestedPageSize) ? requestedPageSize : 50, 1), 200);
      const requestedPage = Number.parseInt(query.page ?? "", 10);
      const requestedOffset = Number.parseInt(query.offset ?? "", 10);
      const offset = Number.isFinite(requestedOffset) && requestedOffset >= 0
        ? requestedOffset
        : (Math.max(Number.isFinite(requestedPage) ? requestedPage : 1, 1) - 1) * limit;

      const invoicePage = await listInvoicesPageForOrganization({
        organizationId,
        status: statusValues?.length === 1 ? statusValues[0] : undefined,
        statuses: statusValues && statusValues.length > 1 ? statusValues : undefined,
        customerId,
        customerIds,
        invoiceIds: query.invoiceIds,
        issuedAtStart: query.postedFrom ? postedWindow?.start : undefined,
        issuedAtEndExclusive: query.postedThrough ? postedWindow?.endExclusive : undefined,
        orderId,
        search,
        sortBy,
        sortDir,
        includePaidHistorical,
        includeCanceled,
        columnFilters,
        limit,
        offset,
        includeSummary,
      });
      const summary = includeSummary ? invoicePage.summary ?? null : null;
      const rows = invoicePage.items;

      const invoiceIds = rows.map((row) => row.id);
      const [sendStatuses, emailDeliveryStates] = await Promise.all([
        getInvoiceSendStatuses(
          rows.map((row) => ({
            id: row.id,
            invoiceVersion: (row as any).invoiceVersion,
            lastSentVersion: (row as any).lastSentVersion,
            lastSentAt: (row as any).lastSentAt,
            lastSentVia: (row as any).lastSentVia,
          })),
          organizationId,
        ),
        getInvoiceEmailDeliveryStates({ organizationId, invoiceIds }),
      ]);

      const paymentRows = invoiceIds.length > 0
        ? await db
            .select()
            .from(payments)
            .where(and(
              eq(payments.organizationId, organizationId),
              inArray(payments.invoiceId, invoiceIds),
            ))
        : [];
      const paymentsByInvoiceId = new Map<string, Array<Record<string, any>>>();
      for (const payment of paymentRows as any[]) {
        const invoiceId = String(payment.invoiceId || "");
        if (!invoiceId) continue;
        const bucket = paymentsByInvoiceId.get(invoiceId) ?? [];
        bucket.push(payment);
        paymentsByInvoiceId.set(invoiceId, bucket);
      }

      // Batch-fetch reminder list info — shares settings fetch with reminder preview
      const orgSettings = await getInvoiceReminderSettingsForOrg(organizationId);
      const reminderInfoMap = await getInvoiceListReminderInfo(
        rows.map((row) => ({
          id: row.id,
          invoiceNumber: row.invoiceNumber,
          status: row.status,
          dueDate: row.dueDate,
          totalCents: row.totalCents,
          balanceDue: (withNormalizedInvoiceDisplay(row as any, paymentsByInvoiceId.get(row.id) ?? []) as any).displayRemaining.toFixed(2),
          customerName: (row as any).customerName ?? '',
          recipientEmail: null, // not needed for list status derivation
        })),
        organizationId,
        orgSettings,
      );

      return {
        success: true,
        data: rows.map((row) => withNormalizedInvoiceDisplay(
          {
            ...row,
            ...(sendStatuses.get(row.id) || {
              lastSentAt: null,
              lastSentVia: null,
              customerSendStatus: 'not_sent' as const,
              lastInvoiceEmailRecipient: null,
              lastSuccessfulEmailAt: null,
            }),
            ...(() => {
              const currentDelivery = resolveCurrentInvoiceEmailDeliveryState({
                queueState: emailDeliveryStates.get(row.id),
                lastSuccessfulDeliveryAt: sendStatuses.get(row.id)?.lastSuccessfulEmailAt,
              });
              return currentDelivery ? {
                emailDeliveryJobId: currentDelivery.id,
                emailDeliveryStatus: currentDelivery.status,
                emailDeliveryFailureReason: currentDelivery.failureReason,
                emailDeliveryUpdatedAt: currentDelivery.updatedAt,
              } : {
                emailDeliveryJobId: null,
                emailDeliveryStatus: null,
                emailDeliveryFailureReason: null,
                emailDeliveryUpdatedAt: null,
              };
            })(),
            ...(reminderInfoMap.get(row.id) || {
              reminderStatus: 'not_due' as const,
              lastReminderSentAt: null,
              lastReminderRecipient: null,
              nextReminderDueAt: null,
            }),
          },
          paymentsByInvoiceId.get(row.id) ?? [],
        )),
        pagination: {
          page: invoicePage.page,
          pageSize: invoicePage.pageSize,
          totalCount: invoicePage.totalCount,
          totalPages: invoicePage.totalPages,
        },
        ...(permissions.includes('finance.read') ? { totalsByCurrency: invoicePage.totalsByCurrency } : {}),
        // Dashboard facts are tenant-wide by design. They intentionally do
        // not fluctuate with the current search/filter/page result.
        ...(summary ? { summary } : {}),
      };
    },
  }));
  app.get("/api/invoices", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      if (!getRequestOrganizationId(req)) return res.status(500).json({ error: 'Missing organization context' });
      // Preserve legacy HTTP tolerance of unrelated query parameters. Native inputs remain strict.
      const query = Object.fromEntries(Object.keys(listQuery.shape).filter(key => req.query[key] !== undefined).map(key => [key, req.query[key]]));
      res.json(await operations.read('invoices.list', staffActorFromRequest(req), query));
    } catch (error: any) {
      console.error("Error fetching invoices:", error);
      res.status(error?.statusCode || error?.status || 500).json({ error: error.message || "Failed to fetch invoices" });
    }
  });

  // Keep this concrete path ahead of /api/invoices/:id. Express matches in
  // registration order; otherwise "email-queue" is incorrectly treated as
  // an invoice id and the authoritative queue is never queried.
  app.get("/api/invoices/email-queue", isAuthenticated, tenantContext, ...(requireOrgOwnerAdmin ? [requireOrgOwnerAdmin] : []), async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ success: false, error: "Missing organization context" });
      const view = ["active", "failed", "sent", "canceled", "superseded", "all"].includes(String(req.query.view)) ? String(req.query.view) as any : "active";
      const data = await operations.read('invoices.emailQueue', staffActorFromRequest(req), { view, page: Math.max(1, Number(req.query.page || 1)), pageSize: Math.max(1, Math.min(100, Number(req.query.pageSize || 25))) });
      return res.json({ success: true, data });
    } catch (error: any) {
      return res.status(error instanceof StaffOperationError ? error.status : 500).json({ success: false, error: error.message || "Failed to list invoice email queue" });
    }
  });

  app.post("/api/invoices/email-queue/cancel", isAuthenticated, tenantContext, ...(requireOrgOwnerAdmin ? [requireOrgOwnerAdmin] : []), async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req), userId = getUserId(req.user);
      if (!organizationId || !userId) return res.status(401).json({ success: false, error: "Missing organization or user context" });
      const body = z.object({ jobIds: z.array(z.string().min(1)).max(100), reason: z.string().max(500).optional() }).parse(req.body);
      const data = await db.transaction(tx=>operations.execute(cancelInvoiceQueue.id,staffActorFromRequest(req),body,tx)) as Awaited<ReturnType<typeof cancelEmailQueueJobs>>;
      const singleConflict = body.jobIds.length === 1 && data.skipped.length === 1;
      return res.status(singleConflict ? data.skipped[0].status === "not_found" ? 404 : 409 : 200).json({
        success: !singleConflict, data, ...(singleConflict ? { error: data.skipped[0].reason } : {}),
      });
    } catch (error: any) {
      return res.status(error?.name === "ZodError" ? 400 : Number(error.statusCode || error.status || 500)).json({ success: false, error: error.message || "Unable to cancel email jobs" });
    }
  });

  app.get("/api/invoices/email-queue/reconciliation", isAuthenticated, tenantContext, ...(requireOrgOwnerAdmin ? [requireOrgOwnerAdmin] : []), async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(401).json({ success: false, error: "Missing organization context" });
      const invoiceId = z.string().min(1).parse(req.query.invoiceId);
      return res.json({ success: true, data: await operations.read('invoices.inspectQueueReconciliation', staffActorFromRequest(req), { invoiceId }), dryRun: true });
    } catch (error: any) {
      return res.status(error?.name === "ZodError" ? 400 : error instanceof StaffOperationError ? error.status : 500).json({ success: false, error: error.message || "Unable to inspect queue supersession" });
    }
  });

  // An uncertain provider result is never retried automatically. An
  // authorized operator first clears the review block, then may explicitly
  // choose a separate queue retry.
  app.post("/api/invoices/email-queue/:jobId/resolve", isAuthenticated, tenantContext, ...(requireOrgOwnerAdmin ? [requireOrgOwnerAdmin] : []), async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ success: false, error: "Missing organization context" });
      const result = await db.transaction(tx=>operations.execute(resolveInvoiceQueue.id,staffActorFromRequest(req),{jobId:req.params.jobId,retryThroughQueue:req.body?.retryThroughQueue===true},tx)) as Awaited<ReturnType<typeof resolveInvoiceEmailDeliveryNeedsReview>>;
      return res.json({ success: true, data: result, message: result.replayed ? "Delivery review was already resolved" : result.replacementJob ? "Verified-not-sent review recorded and replacement delivery queued" : "Verified-not-sent review recorded; delivery is no longer blocked" });
    } catch (error: any) {
      return res.status(Number(error?.statusCode || error.status || 500)).json({ success: false, error: error?.message || "Unable to resolve invoice email delivery" });
    }
  });

  app.post("/api/invoices/email-queue/:jobId/status-review", isAuthenticated, tenantContext,
    ...(requireOrgOwnerAdmin ? [requireOrgOwnerAdmin] : []), async (req: any, res) => {
      const organizationId = getRequestOrganizationId(req);
      const userId = getUserId(req.user);
      if (!organizationId || !userId) return res.status(401).json({ success: false, error: "Missing organization or user context." });
      const command = statusEmailReviewCommandSchema.safeParse(req.body);
      if (!command.success) return res.status(400).json({ success: false, error: "Verify the review evidence or explicitly confirm a new send." });
      try {
        const data = await db.transaction(tx=>operations.execute(reviewStatusQueue.id,staffActorFromRequest(req),{jobId:req.params.jobId,command:command.data},tx));
        return res.json({ success: true, data });
      } catch (error) {
        if (error instanceof StatusEmailReviewError || error instanceof StaffOperationError) return res.status(error instanceof StaffOperationError ? error.status : error.statusCode).json({ success: false, error: error.message });
        console.error("[EmailQueue] Status notification review failed", error);
        return res.status(500).json({ success: false, error: "Unable to save the status email review. Retry from the queue." });
      }
    });

  // ---------------------------------------------------------------------------
  // Match static reminder GETs before the parameterized Invoice detail route.
  // ---------------------------------------------------------------------------
  const reminderSettingsMiddlewares = requireOrgOwnerAdmin
    ? [isAuthenticated, tenantContext, requireOrgOwnerAdmin]
    : [isAuthenticated, tenantContext];

  // GET /api/invoices/reminder-settings
  app.get("/api/invoices/reminder-settings", ...reminderSettingsMiddlewares, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ success: false, error: "Missing organization context" });

      const settings = await operations.read('invoices.reminderSettings', staffActorFromRequest(req), {});
      return res.json({ success: true, data: settings ?? null });
    } catch (error) {
      console.error("Error fetching reminder settings:", error);
      if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, error: error.message });
      return res.status(500).json({ success: false, error: "Failed to fetch reminder settings" });
    }
  });

  // GET /api/invoices/reminder-preview
  // Read-only. Shows eligibility per open invoice. No emails sent. No mutations.
  app.get("/api/invoices/reminder-preview", ...reminderSettingsMiddlewares, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ success: false, error: "Missing organization context" });

      const preview = await operations.read('invoices.reminderPreview', staffActorFromRequest(req), {});
      return res.json({ success: true, data: preview });
    } catch (error) {
      console.error("Error generating reminder preview:", error);
      if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, error: error.message });
      return res.status(500).json({ success: false, error: "Failed to generate reminder preview" });
    }
  });

  async function readInvoiceDetail({organizationId}: StaffOperationActor, {invoiceId}: {invoiceId: string}) {
      const rel = await getInvoiceWithRelations(invoiceId, organizationId);
      if (!rel || rel.invoice.organizationId !== organizationId) throw new StaffOperationError(404, 'Invoice not found');

      const sendTracking = await getInvoiceSendStatus(invoiceId);
      const normalizedInvoice = withNormalizedInvoiceDisplay({ ...(rel.invoice as any), ...sendTracking }, rel.payments as any);
      const normalizedQuickBooksLines = normalizeQuickBooksLineItemsSnapshot((rel.invoice as any).qbLineItemsSnapshot);

      return {
        ...rel, invoice: normalizedInvoice, importedQuickBooksLineItems: normalizedQuickBooksLines.lines,
        importedQuickBooksLineItemsUnavailableMessage: normalizedQuickBooksLines.unavailableMessage,
      };
  }
  operations.register(defineStaffRead({ id: 'invoices.detail', description: 'Read the staff invoice detail, payment rollup and imported line presentation.',
    transports: [{ method: 'GET', path: '/api/invoices/:id' }], input: z.object({ invoiceId: z.string().min(1).max(128) }).strict(), available: () => true, authorize: () => {},
    read: readInvoiceDetail, projectForDispatch: (_actor, data) => invoiceDetailForDispatch(data),
  }));
  app.get("/api/invoices/:id", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      if (!getRequestOrganizationId(req)) return res.status(500).json({ error: 'Missing organization context' });
      const actor = staffActorFromRequest(req), invoiceId = req.params.id;
      const data = await operations.read('invoices.detail', actor, { invoiceId }) as Awaited<ReturnType<typeof readInvoiceDetail>>;
      const normalizedInvoice = data.invoice;
      if (normalizedInvoice.isImportedFromQuickBooks) {
        try {
          const userId = actor.userId;
          const userName = actor.email ?? null;
          await storage.createAuditLog(actor.organizationId, {
            userId,
            userName,
            actionType: 'quickbooks_invoice_detail_normalized',
            entityType: 'invoice',
            entityId: String(normalizedInvoice.id || invoiceId),
            entityName: String(normalizedInvoice.qbDocNumber || normalizedInvoice.invoiceNumber || invoiceId),
            description: 'Normalized QuickBooks invoice detail for display',
            newValues: {
              displayStatus: normalizedInvoice.displayStatus,
              displayPaid: normalizedInvoice.displayPaid,
              displayRemaining: normalizedInvoice.displayRemaining,
              isHistorical: normalizedInvoice.isHistorical,
              accountingSource: normalizedInvoice.accountingSource,
              importedQuickBooksLineItemCount: data.importedQuickBooksLineItems.length,
            },
            ipAddress: actor.ipAddress ?? null,
            userAgent: actor.userAgent ?? null,
          });
        } catch (auditError: any) {
          console.error('[InvoiceDetail] quickbooks_invoice_detail_normalized audit failed:', auditError?.message || auditError);
        }
      }

      res.json({ success: true, data });
    } catch (error: any) {
      console.error("Error fetching invoice:", error);
      if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
      res.status(500).json({ error: error.message || "Failed to fetch invoice" });
    }
  });

  // ------------------------------------------------------------
  // Rebuild the persisted payment rollup for one tenant-scoped invoice.
  // This is intentionally a reconciliation operation: it does not create,
  // update, or delete any payment/refund history.
  // ------------------------------------------------------------
  app.post("/api/invoices/:id/refresh-status", isAuthenticated, tenantContext, ...(requireOrgOwnerAdmin ? [requireOrgOwnerAdmin] : []), async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ success: false, error: "Missing organization context" });

      const invoiceId = String(req.params.id || "").trim();
      if (!invoiceId) return res.status(400).json({ success: false, error: "Missing invoice id" });

      const rel = await getInvoiceWithRelations(invoiceId);
      if (!rel || String((rel.invoice as any).organizationId) !== organizationId) {
        return res.status(404).json({ success: false, error: "Invoice not found" });
      }

      const refreshed = await withOperationalEventScope(() => db.transaction(tx => operations.execute(refreshInvoice.id, staffActorFromRequest(req), { invoiceId }, tx)), { origin: 'system' });
      if (!refreshed) return res.status(404).json({ success: false, error: "Invoice not found" });

      const refreshedRel = await getInvoiceWithRelations(invoiceId);
      if (!refreshedRel || String((refreshedRel.invoice as any).organizationId) !== organizationId) {
        return res.status(404).json({ success: false, error: "Invoice not found" });
      }

      return res.json({
        success: true,
        data: withNormalizedInvoiceDisplay(refreshedRel.invoice as any, refreshedRel.payments as any),
      });
    } catch (error: any) {
      console.error("Error refreshing invoice status:", error);
      if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
      return res.status(500).json({ success: false, error: error.message || "Failed to refresh invoice status" });
    }
  });

  // ------------------------------------------------------------
  // Read-only order payment resolution.
  // ------------------------------------------------------------
  app.get("/api/orders/:orderId/payment-resolution", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ success: false, error: "Missing organization context" });

      const data = await resolveOrderPayment({
        organizationId,
        orderId: String(req.params.orderId || ""),
      });

      if (!data) return res.status(404).json({ success: false, error: "Order not found" });
      return res.json({ success: true, data });
    } catch (error: any) {
      console.error("Error resolving order payment:", error);
      return res.status(500).json({ success: false, error: error.message || "Failed to resolve order payment" });
    }
  });

  // ------------------------------------------------------------
  // Preferred: create invoice from order
  // ------------------------------------------------------------
  app.post("/api/orders/:orderId/invoices", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ error: "Missing organization context" });

      const userId = getUserId(req.user);
      if (!userId) return res.status(401).json({ error: "Missing user" });

      const { orderId } = req.params;
      const { terms, customDueDate } = req.body || {};

      const dueDate = customDueDate ? new Date(customDueDate) : undefined;
      if (dueDate && Number.isNaN(dueDate.getTime())) return res.status(400).json({ error: 'Invalid custom due date' });
      const result = await withOperationalEventScope(() => db.transaction(tx => operations.execute(issueFirstInvoice.id, staffActorFromRequest(req), {
        orderId, terms: terms || 'due_on_receipt', customDueDate: dueDate?.toISOString(),
      }, tx)), { origin: 'staff' }) as Awaited<ReturnType<typeof canonicalInvoiceOperations.createFirstOrderBackedInvoice>>;

      // A stale screen or concurrent click receives the linked Invoice rather
      // than creating another first Invoice. The client refreshes its row.
      res.json({ success: true, data: result.invoice, created: result.created });
    } catch (error: any) {
      console.error("Error creating invoice from order:", error);
      const statusCode = Number(error?.statusCode || error?.status || 500);
      res.status(Number.isFinite(statusCode) ? statusCode : 500).json({
        error: error.message || "Failed to create invoice",
        code: error.code,
      });
    }
  });

  // ------------------------------------------------------------
  // Accounting approval is a hard gate for QuickBooks export. It is separate
  // from invoice payment and customer-portal availability.
  // ------------------------------------------------------------
  const accountingApprovalMiddlewares = [isAuthenticated, tenantContext, requireInvoiceBulkAction('approve')];

  app.post('/api/invoices/:id/approve-for-accounting', ...accountingApprovalMiddlewares, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      const userId = getUserId(req.user);
      if (!organizationId || !userId) return res.status(401).json({ error: 'Missing organization or user context' });
      const result = await withOperationalEventScope(() => db.transaction(tx => operations.execute(approveInvoicesOperation.id, staffActorFromRequest(req), { invoiceIds: [String(req.params.id)] }, tx)), { origin: 'staff' }) as Awaited<ReturnType<typeof approveInvoicesForAccounting>>;
      const row = result.results[0];
      if (row?.outcome === 'failed') return res.status(row.code === 'CUSTOM_PAYMENT_TERMS_DUE_DATE_REQUIRED' ? 400 : 404).json({ error: row.reason, code: row.code });
      const refreshed = await getInvoiceWithRelations(String(req.params.id));
      return res.json({ success: true, data: refreshed?.invoice ?? null, result });
    } catch (error: any) {
      return res.status(error?.statusCode || 500).json({ error: error?.message || 'Failed to approve invoice for accounting' });
    }
  });

  app.post('/api/invoices/accounting-approval/bulk', ...accountingApprovalMiddlewares, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      const userId = getUserId(req.user);
      const invoiceIds = Array.isArray(req.body?.invoiceIds) ? req.body.invoiceIds.map(String).filter(Boolean).slice(0, 100) : [];
      if (!organizationId || !userId) return res.status(401).json({ error: 'Missing organization or user context' });
      if (!invoiceIds.length) return res.status(400).json({ error: 'Select at least one invoice to approve.' });
      const result = await withOperationalEventScope(() => db.transaction(tx => operations.execute(approveInvoicesOperation.id, staffActorFromRequest(req), { invoiceIds }, tx)), { origin: 'staff' });
      return res.json({ success: true, data: result });
    } catch (error: any) {
      return res.status(error?.statusCode || 500).json({ error: error?.message || 'Failed to approve selected invoices for accounting' });
    }
  });

  // ------------------------------------------------------------
  // Retry QB sync (fail-soft)
  // ------------------------------------------------------------
  app.post("/api/invoices/:id/retry-qb-sync", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ error: "Missing organization context" });

      const userId = getUserId(req.user);
      const userName = `${req.user?.firstName || ""} ${req.user?.lastName || ""}`.trim() || req.user?.email;

      const rel = await getInvoiceWithRelations(req.params.id);
      if (!rel) return res.status(404).json({ error: "Invoice not found" });
      const inv: any = rel.invoice;
      if (inv.organizationId !== organizationId) return res.status(404).json({ error: "Invoice not found" });
      const approvalEligibility = getInvoiceQuickBooksApprovalEligibility(inv);
      if (!approvalEligibility.eligible) return res.status(409).json({ error: approvalEligibility.reason, code: approvalEligibility.code });

      await commitInvoiceSyncMetadataWrite(organizationId, inv, () => db.update(invoices)
        .set({ qbSyncStatus: "pending", updatedAt: new Date() } as any)
        .where(and(eq(invoices.id, inv.id), eq(invoices.organizationId, organizationId))).returning({ id: invoices.id }));

      try {
        const qb = await syncSingleInvoiceToQuickBooksForOrganization(organizationId, inv.id);
        await commitInvoiceSyncMetadataWrite(organizationId, inv, () => db
          .update(invoices)
          .set({ qbInvoiceId: qb.qbInvoiceId, externalAccountingId: qb.qbInvoiceId, qbSyncStatus: "synced", qbLastError: null, syncStatus: "synced", syncError: null, syncedAt: new Date(), lastQbSyncedVersion: qb.invoiceVersion, updatedAt: new Date() } as any)
          .where(and(eq(invoices.id, inv.id), eq(invoices.organizationId, organizationId), eq(invoices.invoiceVersion, qb.invoiceVersion))).returning({ id: invoices.id }));

        try {
          await db.insert(auditLogs).values({
            organizationId,
            userId: userId || null,
            userName,
            actionType: "invoice_qb_sync_retried",
            entityType: "invoice",
            entityId: inv.id,
            entityName: String(inv.invoiceNumber),
            description: "QuickBooks invoice sync retried (success)",
            createdAt: new Date(),
          } as any);
        } catch {}
      } catch (e: any) {
        await commitInvoiceSyncMetadataWrite(organizationId, inv, () => db
          .update(invoices)
          .set({ qbSyncStatus: "failed", qbLastError: String(e?.message || e), syncStatus: "error", syncError: String(e?.message || e), updatedAt: new Date() } as any)
          .where(and(eq(invoices.id, inv.id), eq(invoices.organizationId, organizationId))).returning({ id: invoices.id }));

        try {
          await db.insert(auditLogs).values({
            organizationId,
            userId: userId || null,
            userName,
            actionType: "invoice_qb_sync_failed",
            entityType: "invoice",
            entityId: inv.id,
            entityName: String(inv.invoiceNumber),
            description: "QuickBooks invoice sync retry failed",
            newValues: { error: String(e?.message || e) } as any,
            createdAt: new Date(),
          } as any);
        } catch {}
      }

      const refreshed = await getInvoiceWithRelations(inv.id);
      res.json({ success: true, data: refreshed });
    } catch (error: any) {
      console.error("Error retrying QB sync:", error);
      res.status(500).json({ error: error.message || "Failed to retry QB sync" });
    }
  });

  // ------------------------------------------------------------
  // QuickBooks: explicit sync endpoints (tenant-scoped)
  // ------------------------------------------------------------
  app.post("/api/invoices/:id/qb/queue", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ success: false, error: "Missing organization context" });

      const userId = getUserId(req.user);
      const userName = `${req.user?.firstName || ""} ${req.user?.lastName || ""}`.trim() || req.user?.email;

      const rel = await getInvoiceWithRelations(req.params.id);
      if (!rel) return res.status(404).json({ success: false, error: "Invoice not found" });
      const inv: any = rel.invoice;
      if (inv.organizationId !== organizationId) return res.status(404).json({ success: false, error: "Invoice not found" });
      const approvalEligibility = getInvoiceQuickBooksApprovalEligibility(inv);
      if (!approvalEligibility.eligible) return res.status(409).json({ success: false, error: approvalEligibility.reason, code: approvalEligibility.code });
      const status = String(inv.status || "").toLowerCase();
      if (status === "void") {
        return res.status(400).json({ success: false, error: "Void invoices cannot be queued for QuickBooks" });
      }

      await commitInvoiceSyncMetadataWrite(organizationId, inv, () => db
        .update(invoices)
        .set({ qbSyncStatus: "pending", qbLastError: null, updatedAt: new Date() } as any)
        .where(and(eq(invoices.id, inv.id), eq(invoices.organizationId, organizationId))).returning({ id: invoices.id }));

      try {
        await db.insert(auditLogs).values({
          organizationId,
          userId: userId || null,
          userName,
          actionType: "invoice_qb_sync_queued",
          entityType: "invoice",
          entityId: inv.id,
          entityName: String(inv.invoiceNumber),
          description: "Invoice queued for QuickBooks sync",
          createdAt: new Date(),
        } as any);
      } catch {}

      const refreshed = await getInvoiceWithRelations(inv.id);
      res.json({ success: true, data: refreshed });
    } catch (error: any) {
      console.error("Error queueing invoice for QB:", error);
      res.status(500).json({ success: false, error: error.message || "Failed to queue invoice for QuickBooks" });
    }
  });

  app.post("/api/invoices/:id/qb/sync", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ success: false, error: "Missing organization context" });

      const userId = getUserId(req.user);
      const userName = `${req.user?.firstName || ""} ${req.user?.lastName || ""}`.trim() || req.user?.email;

      const rel = await getInvoiceWithRelations(req.params.id);
      if (!rel) return res.status(404).json({ success: false, error: "Invoice not found" });
      const inv: any = rel.invoice;
      if (inv.organizationId !== organizationId) return res.status(404).json({ success: false, error: "Invoice not found" });
      const approvalEligibility = getInvoiceQuickBooksApprovalEligibility(inv);
      if (!approvalEligibility.eligible) return res.status(409).json({ success: false, error: approvalEligibility.reason, code: approvalEligibility.code });

      await commitInvoiceSyncMetadataWrite(organizationId, inv, () => db.update(invoices)
        .set({ qbSyncStatus: "pending", updatedAt: new Date() } as any)
        .where(and(eq(invoices.id, inv.id), eq(invoices.organizationId, organizationId))).returning({ id: invoices.id }));

      try {
        const qb = await syncSingleInvoiceToQuickBooksForOrganization(organizationId, inv.id);
        await commitInvoiceSyncMetadataWrite(organizationId, inv, () => db
          .update(invoices)
          .set({ qbInvoiceId: qb.qbInvoiceId, externalAccountingId: qb.qbInvoiceId, qbSyncStatus: "synced", qbLastError: null, syncStatus: "synced", syncError: null, syncedAt: new Date(), lastQbSyncedVersion: qb.invoiceVersion, updatedAt: new Date() } as any)
          .where(and(eq(invoices.id, inv.id), eq(invoices.organizationId, organizationId), eq(invoices.invoiceVersion, qb.invoiceVersion))).returning({ id: invoices.id }));

        try {
          await db.insert(auditLogs).values({
            organizationId,
            userId: userId || null,
            userName,
            actionType: "invoice_qb_sync_manual",
            entityType: "invoice",
            entityId: inv.id,
            entityName: String(inv.invoiceNumber),
            description: "QuickBooks invoice sync (manual)",
            createdAt: new Date(),
          } as any);
        } catch (logErr: any) {
          console.error('Failed to write audit log for QB invoice sync success:', {
            organizationId,
            invoiceId: inv.id,
            message: String(logErr?.message || logErr),
          });
        }
      } catch (e: any) {
        const extracted = extractQuickBooksErrorMessage(e);
        await commitInvoiceSyncMetadataWrite(organizationId, inv, () => db
          .update(invoices)
          .set({ qbSyncStatus: "failed", qbLastError: extracted.message, syncStatus: "error", syncError: extracted.message, updatedAt: new Date() } as any)
          .where(and(eq(invoices.id, inv.id), eq(invoices.organizationId, organizationId))).returning({ id: invoices.id }));

        try {
          await db.insert(auditLogs).values({
            organizationId,
            userId: userId || null,
            userName,
            actionType: "invoice_qb_sync_failed",
            entityType: "invoice",
            entityId: inv.id,
            entityName: String(inv.invoiceNumber),
            description: "QuickBooks invoice sync failed (manual)",
            newValues: { error: extracted.message } as any,
            createdAt: new Date(),
          } as any);
        } catch (logErr: any) {
          console.error('Failed to write audit log for QB invoice sync failure:', {
            organizationId,
            invoiceId: inv.id,
            message: String(logErr?.message || logErr),
          });
        }

        return res.status(extracted.statusCode).json({ success: false, error: extracted.message, code: 'QB_INVOICE_SYNC_FAILED' });
      }

      const refreshed = await getInvoiceWithRelations(inv.id);
      res.json({ success: true, data: refreshed });
    } catch (error: any) {
      console.error("Error syncing invoice to QB:", error);
      res.status(500).json({ success: false, error: error.message || "Failed to sync invoice to QuickBooks" });
    }
  });

  app.post("/api/payments/:id/qb/sync", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ success: false, error: "Missing organization context" });

      const userId = getUserId(req.user);
      const userName = `${req.user?.firstName || ""} ${req.user?.lastName || ""}`.trim() || req.user?.email;

      const paymentId = String(req.params.id);
      const existing = await db
        .select()
        .from(payments)
        .where(and(eq(payments.id, paymentId), eq(payments.organizationId, organizationId)))
        .limit(1);

      const p: any = existing[0];
      if (!p) return res.status(404).json({ success: false, error: "Payment not found" });

      // Future-compatibility guard:
      // This route intentionally assumes one payment applies to one invoice.
      // Multi-invoice and partial payment support will be implemented via
      // a PaymentReceipt + PaymentApplication model in a future milestone.
      const invoiceId = p?.invoiceId ? String(p.invoiceId).trim() : '';
      if (!invoiceId) {
        return res.status(400).json({ success: false, error: 'Payment is missing invoiceId', code: 'PAYMENT_MISSING_INVOICE' });
      }
      const [paymentInvoice] = await db.select().from(invoices).where(and(eq(invoices.id, invoiceId), eq(invoices.organizationId, organizationId))).limit(1);
      if (!paymentInvoice || !isInvoiceApprovedForAccounting(paymentInvoice as any)) {
        return res.status(409).json({ success: false, error: 'Approve the invoice for accounting before syncing its payment.', code: 'INVOICE_ACCOUNTING_APPROVAL_REQUIRED' });
      }

      const paymentStatus = String(p.status || '').toLowerCase();
      if (paymentStatus !== 'succeeded') {
        return res.status(400).json({ success: false, error: "Only succeeded payments can be synced to QuickBooks" });
      }

      const existingExternalId = p?.externalAccountingId ? String(p.externalAccountingId).trim() : '';
      const existingSyncStatus = String(p?.syncStatus || '').toLowerCase();

      // Idempotency: if already synced (or has external id), do NOT call QuickBooks again.
      if (existingExternalId || existingSyncStatus === 'synced') {
        const now = new Date();
        if (existingExternalId && existingSyncStatus !== 'synced') {
          // Normalize local state to reflect the known external accounting link.
          await db
            .update(payments)
            .set({
              syncStatus: 'synced',
              syncError: null,
              syncedAt: p?.syncedAt || now,
              updatedAt: now,
            } as any)
            .where(and(eq(payments.id, paymentId), eq(payments.organizationId, organizationId)));
        }

        return res.json({
          success: true,
          message: 'Payment already synced',
          data: { qbPaymentId: existingExternalId || null },
        });
      }

      // Preconditions: QB must be connected and invoice must already be synced (qbInvoiceId).
      const token = await getValidAccessTokenForOrganization(organizationId);
      if (!token) {
        return res.status(409).json({ success: false, error: 'QuickBooks is not connected for this organization', code: 'QB_NOT_CONNECTED' });
      }

      const [inv] = await db
        .select()
        .from(invoices)
        .where(and(eq(invoices.id, invoiceId), eq(invoices.organizationId, organizationId)))
        .limit(1);
      if (!inv) return res.status(404).json({ success: false, error: 'Invoice not found for payment' });

      const qbInvoiceId = String((inv as any).qbInvoiceId || '').trim();
      if (!qbInvoiceId) {
        return res.status(409).json({ success: false, error: 'Invoice must be synced to QuickBooks before syncing payments', code: 'QB_INVOICE_NOT_SYNCED' });
      }

      try {
        const qb = await syncSinglePaymentToQuickBooksForOrganization(organizationId, paymentId);

        // MVP canonical storage note:
        // QuickBooks is currently the only external accounting provider, so payments.externalAccountingId holds qbPaymentId.

        await db
          .update(payments)
          .set({
            externalAccountingId: qb.qbPaymentId,
            syncStatus: 'synced',
            syncError: null,
            syncedAt: new Date(),
            updatedAt: new Date(),
          } as any)
          .where(and(eq(payments.id, paymentId), eq(payments.organizationId, organizationId)));

        try {
          await db.insert(auditLogs).values({
            organizationId,
            userId: userId || null,
            userName,
            actionType: "quickbooks.payment.sync.succeeded",
            entityType: "payment",
            entityId: paymentId,
            entityName: String(p.referenceNumber || paymentId),
            description: "QuickBooks payment sync succeeded (manual)",
            newValues: { qbPaymentId: qb.qbPaymentId } as any,
            createdAt: new Date(),
          } as any);
        } catch (logErr: any) {
          console.error('Failed to write audit log for QB payment sync success:', {
            organizationId,
            paymentId,
            message: String(logErr?.message || logErr),
          });
        }

        return res.json({ success: true, data: { qbPaymentId: qb.qbPaymentId } });
      } catch (e: any) {
        const extracted = extractQuickBooksErrorMessage(e);
        const oneLine = toOneLineHumanMessage(extracted.message);

        await db
          .update(payments)
          .set({
            syncStatus: 'failed',
            syncError: oneLine,
            updatedAt: new Date(),
          } as any)
          .where(and(eq(payments.id, paymentId), eq(payments.organizationId, organizationId)));

        try {
          await db.insert(auditLogs).values({
            organizationId,
            userId: userId || null,
            userName,
            actionType: "quickbooks.payment.sync.failed",
            entityType: "payment",
            entityId: paymentId,
            entityName: String(p.referenceNumber || paymentId),
            description: "QuickBooks payment sync failed (manual)",
            newValues: { error: extracted.message } as any,
            createdAt: new Date(),
          } as any);
        } catch (logErr: any) {
          console.error('Failed to write audit log for QB payment sync failure:', {
            organizationId,
            paymentId,
            message: String(logErr?.message || logErr),
          });
        }

        return res.status(extracted.statusCode).json({ success: false, error: oneLine, code: 'QB_PAYMENT_SYNC_FAILED' });
      }
    } catch (error: any) {
      console.error("Error syncing payment to QB:", error);
      res.status(500).json({ success: false, error: error.message || "Failed to sync payment to QuickBooks" });
    }
  });

  // ------------------------------------------------------------
  // Record payment on invoice (invoice-scoped)
  // ------------------------------------------------------------
  app.post("/api/invoices/:id/payments", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ error: "Missing organization context" });

      const userId = getUserId(req.user);
      const userName = `${req.user?.firstName || ""} ${req.user?.lastName || ""}`.trim() || req.user?.email;
      if (!userId) return res.status(401).json({ error: "Missing user" });

      const rel = await getInvoiceWithRelations(req.params.id);
      if (!rel) return res.status(404).json({ error: "Invoice not found" });
      const inv: any = rel.invoice;
      if (inv.organizationId !== organizationId) return res.status(404).json({ error: "Invoice not found" });
      const importedPaymentBlockReason = getImportedQuickBooksPaymentBlockReason(inv, rel.payments as any);
      if (importedPaymentBlockReason) {
        return res.status(409).json({
          error: importedPaymentBlockReason,
          code: 'IMPORTED_QB_PAYMENT_RECONCILIATION_REQUIRED',
        });
      }

      const { amountCents, amount, method, note, notes } = req.body || {};
      const amt = amountCents !== undefined ? Number(amountCents) / 100 : Number(amount);
      if (!amt || !method) return res.status(400).json({ error: "amountCents/amount and method required" });

      const canonicalMethod = findCanonicalManualPaymentMethod(method);
      if (!canonicalMethod) return res.status(400).json({ error: "Unsupported manual payment method" });
      const idempotencyKey = String(req.headers["idempotency-key"] || req.body?.idempotencyKey || "").trim();
      if (!idempotencyKey) return res.status(400).json({ error: "Idempotency-Key header is required", code: "IDEMPOTENCY_KEY_REQUIRED" });
      const payment = await postManual(req, { invoiceId: inv.id, amountCents: amountCents !== undefined ? Number(amountCents) : Math.round(amt * 100), method: canonicalMethod, notes: note ?? notes, idempotencyKey });
      res.json({ success: true, data: payment });
    } catch (error: any) {
      console.error("Error recording payment:", error);
      if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
      res.status(500).json({ error: error.message || "Failed to record payment" });
    }
  });

  // ------------------------------------------------------------
  // Update invoice (financial edits rules) - tenant-scoped
  // ------------------------------------------------------------
  app.patch("/api/invoices/:id", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ error: "Missing organization context" });

      const { id } = req.params;
      const requestKeys = Object.keys(req.body || {});
      const forbiddenFinancialKeys = ["subtotalCents", "taxCents", "shippingCents", "totalCents", "subtotal", "tax", "total", "balanceDue", "amountPaid"];
      if (requestKeys.some((key) => forbiddenFinancialKeys.includes(key))) {
        return res.status(400).json({ error: "Invoice financial totals are derived from canonical lines and payments.", code: "INVOICE_FINANCIAL_PATCH_FORBIDDEN" });
      }
      const patch = { ...req.body };
      if (typeof patch.customDueDate === 'string') {
        const date = new Date(patch.customDueDate);
        if (Number.isNaN(date.getTime())) return res.status(400).json({ error: 'Invalid customDueDate', code: 'INVOICE_DUE_DATE_INVALID' });
        patch.customDueDate = date.toISOString();
      }
      await withOperationalEventScope(() => db.transaction(tx => operations.execute(invoiceEditOperation.id, staffActorFromRequest(req), { invoiceId: id, patch }, tx)), { origin: 'staff' });
      const refreshed = await getInvoiceWithRelations(id, organizationId);
      res.json({ success: true, data: refreshed?.invoice ?? null });
    } catch (error: any) {
      console.error("Error updating invoice:", error);
      if (error instanceof InvoicePaymentContextError) return res.status(409).json({ error: error.message, code: error.code });
      if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message, code: (error as any).code });
      res.status(500).json({ error: error.message || "Failed to update invoice" });
    }
  });

  // ------------------------------------------------------------
  // Resolve the exact default and saved customer recipients before send.
  // ------------------------------------------------------------
  operations.register(defineStaffRead({ ...staffInvoiceRead, id: 'invoices.emailRecipients', description: 'Read the resolved recipient choices for an invoice.',
    transports: [{ method:'GET', path:'/api/invoices/:id/email-recipients' }],
    async read(actor, {invoiceId}) {
      const {recipients, defaultRecipient} = await resolveInvoiceEmailRecipientsForOperations({organizationId:actor.organizationId,invoiceId});
      return {recipients, defaultRecipient};
    },
  }));
  app.get("/api/invoices/:id/email-recipients", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ success: false, error: "Missing organization context" });

      return res.json({success:true, data:await operations.read('invoices.emailRecipients',staffActorFromRequest(req),{invoiceId:req.params.id})});
    } catch (error: any) {
      return res.status(Number(error.statusCode || error.status || 500)).json({
        success: false,
        error: error.message || "Failed to resolve invoice email recipients",
      });
    }
  });

  // Existing customer-held value settlement. This intentionally creates only
  // internal customer_credit payment rows—not a second cash/check receipt.
  const customerCreditApplicationSchema = z.object({ customerId: z.string().min(1), invoiceIds: z.array(z.string().min(1)).min(1).max(100), amountCents: z.coerce.number().int().positive(), allocationMode: z.enum(customerPaymentAllocationModes), customAllocations: z.array(z.object({ invoiceId: z.string().min(1), amountCents: z.coerce.number().int().nonnegative() })).optional(), expectedRemainingCents: z.record(z.string(), z.coerce.number().int().nonnegative()).optional(), expectedAvailableCents: z.coerce.number().int().nonnegative().optional(), appliedAt: z.string().optional() });
  app.post('/api/invoices/customer-account-credit/preview', isAuthenticated, tenantContext, async (req: any, res) => {
    try { const body = customerCreditApplicationSchema.omit({ expectedRemainingCents: true, expectedAvailableCents: true, appliedAt: true }).parse(req.body || {}); return res.json({ success: true, data: await operations.read(previewInvoiceCredit.id,staffActorFromRequest(req),body) }); }
    catch (error: any) { return res.status(error?.statusCode || error.status || (error?.name === 'ZodError' ? 400 : 500)).json({ error: error.message || 'Unable to preview customer credit application.', code: error.code }); }
  });
  app.post('/api/invoices/customer-account-credit', isAuthenticated, tenantContext, async (req: any, res) => {
    try { const {expectedRemainingCents,...body}=customerCreditApplicationSchema.parse(req.body||{});const appliedAt=body.appliedAt?new Date(body.appliedAt):new Date();if(Number.isNaN(appliedAt.getTime()))return res.status(400).json({error:'Invalid appliedAt'});const key=String(req.headers['idempotency-key']||'').trim();if(!key)return res.status(400).json({error:'Idempotency-Key header is required',code:'IDEMPOTENCY_KEY_REQUIRED'});return res.json({success:true,data:await postSettlement(applyInvoiceCredit.id,req,{...body,appliedAt:appliedAt.toISOString(),requestKey:key,expectedBalances:expectedRemainingCents?Object.entries(expectedRemainingCents).map(([invoiceId,remainingCents])=>({invoiceId,remainingCents})):undefined})}); }
    catch (error: any) { return res.status(error?.statusCode || error.status || (error?.name === 'ZodError' ? 400 : 500)).json({ error: error.message || 'Unable to apply customer credit.', code: error.code }); }
  });

  // Compose is read-only. It deliberately shares the server's canonical
  // Invoice/customer context without creating delivery logs, portal tokens,
  // first-send due-date updates, or any Invoice mutation.
  operations.register(defineStaffRead({ ...staffInvoiceRead, id:'invoices.emailDraft', description:'Compose the default invoice email without creating a token or queue job.',
    transports:[{method:'GET',path:'/api/invoices/:id/email-draft'}], async read({organizationId},{invoiceId}) {
      const resolution = await resolveInvoiceEmailRecipientsForOperations({
        organizationId,
        invoiceId,
      });
      const [[orgCompany], [organization]] = await Promise.all([
        db.select().from(companySettings).where(eq(companySettings.organizationId, organizationId)),
        db.select({ settings: organizations.settings }).from(organizations).where(eq(organizations.id, organizationId)).limit(1),
      ]);
      const composeContext = buildInvoiceEmailComposeContext({
        invoice: resolution.invoice,
        customer: resolution.customer,
        companyName: orgCompany?.companyName || "QuoteVaultPro",
        organizationSettings: organization?.settings,
        orderContext: await getInvoiceOrderContext({ organizationId, orderId: resolution.invoice.orderId, customerId: resolution.invoice.customerId }),
        now: new Date(),
      });
      return composeContext.draft;
    },
  }));
  app.get("/api/invoices/:id/email-draft", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      return res.json({success:true, data:await operations.read('invoices.emailDraft',staffActorFromRequest(req),{invoiceId:req.params.id})});
    } catch (error: any) {
      const statusCode = Number(error.statusCode || error.status || 500);
      console.error("[Invoice Email Draft] failed", {
        invoiceId: String(req.params.id || ""),
        organizationId: getRequestOrganizationId(req),
        statusCode,
        code: error?.code,
        message: error?.message,
        stack: error?.stack,
      });
      return res.status(statusCode).json({
        success: false,
        code: error?.code || "INVOICE_EMAIL_DRAFT_FAILED",
        error: statusCode === 404 ? (error.message || "Invoice not found") : "Unable to prepare invoice email",
      });
    }
  });

  // Replays a durably captured provider observation only. It retrieves no
  // provider data and therefore cannot initiate or repeat a charge/refund.
  app.post('/api/payments/stripe/events/:eventId/reconcile', isAuthenticated, tenantContext, ...(requireOrgOwnerAdmin ? [requireOrgOwnerAdmin] : []), async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      const eventId = String(req.params.eventId || "").trim();
      const [event] = await db.select({ organizationId: paymentWebhookEvents.organizationId })
        .from(paymentWebhookEvents)
        .where(and(eq(paymentWebhookEvents.provider, "stripe"), eq(paymentWebhookEvents.eventId, eventId)))
        .limit(1);
      if (!event || event.organizationId !== organizationId) return res.status(404).json({ error: "Stripe reconciliation event not found" });
      const result = await retryStripeObservationByEvent(eventId);
      return res.json({ success: true, data: result });
    } catch (error: any) {
      const conflict = error?.code === "STRIPE_EVENT_CONFLICT" || error?.code === "STRIPE_EVENT_INVOICE_MISMATCH";
      return res.status(conflict ? 409 : 500).json({ success: false, error: error?.message || "Failed to reconcile Stripe payment", code: error?.code });
    }
  });

  // Owner/admin-only visibility for durable refund reservations. These records
  // are non-financial; they enable a staff operator to recover a missed webhook
  // without supplying any processor or financial authority from the browser.
  app.get('/api/invoices/:invoiceId/stripe/refund-requests', isAuthenticated, tenantContext, ...(requireOrgOwnerAdmin ? [requireOrgOwnerAdmin] : []), async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      const invoiceId = String(req.params.invoiceId || "").trim();
      if (!organizationId) return res.status(500).json({ success: false, error: "Missing organization context" });
      if (!invoiceId) return res.status(400).json({ success: false, error: "Missing invoice id" });
      const rows = await db.select({
        id: stripeRefundRequests.id,
        paymentId: stripeRefundRequests.paymentId,
        status: stripeRefundRequests.status,
        amountCents: stripeRefundRequests.amountCents,
        createdAt: stripeRefundRequests.createdAt,
        updatedAt: stripeRefundRequests.updatedAt,
      }).from(stripeRefundRequests).where(and(
        eq(stripeRefundRequests.organizationId, organizationId),
        eq(stripeRefundRequests.invoiceId, invoiceId),
      )).orderBy(desc(stripeRefundRequests.createdAt));
      return res.json({ success: true, data: rows });
    } catch (error: any) {
      return res.status(500).json({ success: false, error: error?.message || "Failed to load Stripe refund requests" });
    }
  });

  // Processor-truth fallback for a missed webhook. The service reads exactly
  // one server-trusted Stripe refund and delegates all financial mutations to
  // stripePaymentReconciliationService; it never creates or alters a refund.
  app.post('/api/invoices/:invoiceId/payments/:paymentId/stripe/refunds/:refundRequestId/reconcile', isAuthenticated, tenantContext, ...(requireOrgOwnerAdmin ? [requireOrgOwnerAdmin] : []), async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ success: false, error: "Missing organization context" });
      const result = await recoverStripeRefundFromProcessor({
        organizationId,
        invoiceId: String(req.params.invoiceId || "").trim(),
        paymentId: String(req.params.paymentId || "").trim(),
        refundRequestId: String(req.params.refundRequestId || "").trim(),
      });
      return res.json({ success: true, data: result });
    } catch (error: any) {
      const known = error instanceof StripeRefundRecoveryError;
      const statusCode = known ? error.statusCode : 500;
      return res.status(statusCode).json({
        success: false,
        code: known ? error.code : "STRIPE_REFUND_RECOVERY_FAILED",
        error: known ? error.message : "Unable to verify the existing Stripe refund.",
      });
    }
  });

  // ------------------------------------------------------------
  // One operator-requested Send/Resend is queued immediately. It uses the
  // same durable worker, provider boundary, and audit path as batch delivery;
  // the 202 response means queued, never that the provider accepted it.
  // ------------------------------------------------------------
  const sendInput=invoiceTarget.extend({toEmail:z.string().email().optional(),recipientEmails:z.array(z.string().email()).min(1).max(100).optional(),allowUnapproved:z.boolean().default(false),subject:z.string().max(998).optional(),message:z.string().max(50000).optional(),requestKey:z.string().min(1).max(180).optional()}).strict();
  // The GO re-preview and enqueue share a transaction. Do not re-resolve defaults after review.
  const reviewedCandidates=new WeakMap<object,{key:string,candidates:BulkInvoiceEmailCandidate[]}>();
  operations.register(defineStaffProtected({id:'invoices.queueEmail',version:'1',description:'Queue a single invoice email for the resolved recipients, without claiming provider delivery.',
    transports:[{method:'POST',path:'/api/invoices/:id/send'}],input:sendInput,available:()=>true,
    authorize:async(a,i,tx)=>{const q=(tx??db).select({id:invoices.id}).from(invoices).where(and(eq(invoices.organizationId,a.organizationId),eq(invoices.id,i.invoiceId)));if(!(await q).length)throw new StaffOperationError(404,'Invoice not found');},
    effects:['Queue the reviewed subject, message and invoice version for each selected address; the worker handles the PDF attachment and eventual delivery.'],
    async preview(a,i,tx){const candidates=await prepareInteractiveInvoiceEmail({...i,organizationId:a.organizationId});if(tx)reviewedCandidates.set(tx,{key:fingerprint([a.organizationId,a.userId,i]),candidates});const details={candidates};return {summary:'Queue invoice email for delivery',details,revision:fingerprint(details)};},
    async execute(a,i,tx){const cached=reviewedCandidates.get(tx);reviewedCandidates.delete(tx);const candidates=cached?.key===fingerprint([a.organizationId,a.userId,i])?cached.candidates:await prepareInteractiveInvoiceEmail({...i,organizationId:a.organizationId});return enqueueInteractiveInvoiceEmailCampaign({organizationId:a.organizationId,createdByUserId:a.userId,createdByUserName:a.email,invoiceId:i.invoiceId,idempotencyKey:`${i.invoiceId}:${i.requestKey??randomUUID()}`,candidates},tx);},
  }));
  app.post("/api/invoices/:id/send", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ success: false, error: "Missing organization context" });

      const userId = getUserId(req.user);
      const { id } = req.params;
      const { toEmail, recipientEmails, allowUnapproved, subject, message } = req.body || {};
      const result = await db.transaction(tx=>operations.execute('invoices.queueEmail',staffActorFromRequest(req),{invoiceId:id,toEmail:toEmail??undefined,recipientEmails:recipientEmails??undefined,allowUnapproved:allowUnapproved===true,subject:subject??undefined,message:message??undefined,requestKey:req.get('Idempotency-Key')||undefined},tx)) as Awaited<ReturnType<typeof enqueueInteractiveInvoiceEmailCampaign>>;
      const needsReview = result.blocked.some((job) => job.status === "needs_review");
      if (result.queued === 0 && needsReview) {
        return res.status(409).json({
          success: false,
          code: "INVOICE_EMAIL_DELIVERY_REVIEW_REQUIRED",
          error: "A previous delivery outcome is uncertain. Open Invoice List → Email Queue to review it before sending again to avoid a duplicate email.",
          data: result,
        });
      }
      return res.status(202).json({
        success: true,
        data: result,
        message: result.queued > 0
          ? "Invoice email queued for delivery"
          : "This invoice email is already queued for delivery",
      });
    } catch (error: any) {
      console.error("[Invoice Send] FAILED:", {
        error: error.message,
        stack: error.stack,
        code: error.code,
      });

      const errorMessage = error.message || "Failed to send invoice";
      const uncertain = getInvoiceEmailDeliveryFailureKind(error) === "needs_review";
      return res.status(Number(error.statusCode || error.status || 500)).json({
        success: false,
        code: error.code || undefined,
        error: uncertain
          ? "The email provider outcome is uncertain. Check Gmail Sent before trying again to avoid a duplicate email."
          : errorMessage.includes("Email settings not configured")
          ? "Email is not configured. Please configure email settings in the admin panel."
          : errorMessage,
      });
    }
  });

  async function prepareBatch(organizationId:string,invoiceIds:string[]) {
      const { maxBatchSize } = getBulkInvoiceEmailQueueConfig();
      if (invoiceIds.length > maxBatchSize) {
        throw new StaffOperationError(400,`Select no more than ${maxBatchSize} invoices at a time`);
      }

      const emailConfig = await storage.getDefaultEmailSettings(organizationId);
      if (!emailConfig) {
        throw new StaffOperationError(400,'Email is not configured. Please configure email settings before sending invoices.');
      }

      const [[orgCompany], [organization]] = await Promise.all([
        db.select().from(companySettings).where(eq(companySettings.organizationId, organizationId)),
        db.select({ settings: organizations.settings }).from(organizations).where(eq(organizations.id, organizationId)).limit(1),
      ]);

      const candidates: BulkInvoiceEmailCandidate[] = [];
      const skipped: BulkInvoiceEmailSkip[] = [];
      let unapprovedCount = 0;

      for (const invoiceId of invoiceIds) {
        try {
          const resolution = await resolveInvoiceEmailRecipientsForOperations({
            organizationId,
            invoiceId,
          });
          const status = String(resolution.invoice.status || "").toLowerCase();
          const recipientEmails = resolution.recipients.map((recipient) => recipient.email);
          if (status === "void") {
            skipped.push({ invoiceId, reason: "Void invoices cannot be sent" });
          } else if (status === "paid") {
            skipped.push({ invoiceId, reason: "Paid invoices do not need to be sent" });
          } else if (recipientEmails.length === 0) {
            skipped.push({ invoiceId, reason: "No recipient email is available" });
          } else {
            const allowUnapproved = !isInvoiceApprovedForAccounting(resolution.invoice as any);
            if (allowUnapproved) unapprovedCount += 1;
            const orderContext=await getInvoiceOrderContext({organizationId,orderId:resolution.invoice.orderId,customerId:resolution.invoice.customerId});
            const compose = buildInvoiceEmailComposeContext({
              invoice: resolution.invoice, customer: resolution.customer,
              companyName: orgCompany?.companyName || "QuoteVaultPro", organizationSettings: organization?.settings,
              orderContext,
              now: new Date(),
            });
            const draft=compose.draft;
            const attachment=await renderDeliveryAttachment({organizationId,inv:resolution.invoice,cust:resolution.customer,orgCompany,orderContext,invoiceForCustomerDelivery:compose.invoiceForCustomerDelivery});
            const reviewedPdfSha256=createHash('sha256').update(attachment.pdfBytes).digest('hex');
            for (const recipientEmail of recipientEmails) {
              candidates.push({
                invoiceId,
                invoiceVersion: Math.max(1, Number(resolution.invoice.invoiceVersion || 1)),
                recipientEmail,
                allowUnapproved,
                reviewedPdfSha256,
                subject: draft.subject,
                message: draft.message,
              });
            }
          }
        } catch (error: any) {
          // Do not disclose cross-tenant existence through a bulk operation.
          skipped.push({ invoiceId, reason: Number(error?.statusCode || error?.status) === 404 ? "Invoice is unavailable" : (error?.message || "Invoice cannot be queued") });
        }
      }

      const preview = {
        selected: invoiceIds.length,
        eligible: candidates.length,
        recipientGroups: new Set(candidates.map((candidate) => candidate.recipientEmail.trim().toLowerCase())).size,
        unapprovedCount,
        requiresUnapprovedOverride: unapprovedCount > 0,
        skipped,
        deliveryMode: "individual_invoice_messages",
      };
      return {candidates,skipped,preview};
  }
  const batchInput=z.object({invoiceIds:z.array(z.string().trim().min(1).max(128)).min(1).max(500),allowUnapproved:z.boolean().default(false),requestKey:z.string().trim().min(1).max(180).optional()}).strict();
  const batchPolicy={available:ownerAdmin,async authorize(a:StaffOperationActor,i:{invoiceIds:string[]}){const ids=new Set(i.invoiceIds);const rows=await db.select({id:invoices.id}).from(invoices).where(and(eq(invoices.organizationId,a.organizationId),inArray(invoices.id,Array.from(ids))));if(rows.length!==i.invoiceIds.length)throw new StaffOperationError(404,'Selected invoice unavailable');}};
  const batchTransport=[{method:'POST' as const,path:'/api/invoices/batch-send'}];
  operations.register(defineStaffRead({...batchPolicy,id:'invoices.previewBatchEmail',description:'Preview recipient count and skipped invoices without queueing email.',input:batchInput.pick({invoiceIds:true}),transports:batchTransport,read:async(a,i)=>(await prepareBatch(a.organizationId,i.invoiceIds)).preview}));
  const batchReviews=new WeakMap<object,{key:string,batch:Awaited<ReturnType<typeof prepareBatch>>}>();
  operations.register(defineStaffProtected({...batchPolicy,id:'invoices.queueBatchEmail',version:'1',description:'Queue the reviewed individual invoice messages.',input:batchInput,transports:batchTransport,
    effects:['Queue individual invoice PDFs and reviewed subjects/messages for eligible recipients. Approval overrides must be explicit.'],
    async preview(a,i,tx){const batch=await prepareBatch(a.organizationId,i.invoiceIds);if(batch.preview.requiresUnapprovedOverride&&!i.allowUnapproved)throw new StaffOperationError(409,'Review the unapproved invoices before requesting an override.');if(tx)batchReviews.set(tx,{key:fingerprint([a.organizationId,a.userId,i]),batch});return {summary:`Queue ${batch.candidates.length} invoice emails`,revision:fingerprint(batch),details:batch};},
    async execute(a,i,tx){const cached=batchReviews.get(tx);batchReviews.delete(tx);const {candidates,skipped,preview}=cached?.key===fingerprint([a.organizationId,a.userId,i])?cached.batch:await prepareBatch(a.organizationId,i.invoiceIds);
      if(preview.requiresUnapprovedOverride&&!i.allowUnapproved)throw Object.assign(new StaffOperationError(409,'Review the unapproved invoices and explicitly choose Send Anyway.'),{code:'INVOICE_APPROVAL_REQUIRED',data:preview});
      const idempotencyKey=buildBulkInvoiceEmailRequestKey({organizationId:a.organizationId,invoiceIds:i.invoiceIds,suppliedKey:i.requestKey});const queued=await enqueueBulkInvoiceEmailCampaign({organizationId:a.organizationId,createdByUserId:a.userId,createdByUserName:a.email,invoiceIds:i.invoiceIds,candidates,skipped,idempotencyKey},tx);return {...preview,...queued};},
  }));
  app.post("/api/invoices/batch-send", isAuthenticated, tenantContext, requireInvoiceBulkAction('send'), async (req: any, res) => {
    try {
      const actor=staffActorFromRequest(req);const invoiceIds=Array.isArray(req.body?.invoiceIds)?Array.from(new Set(req.body.invoiceIds)):[];
      if (req.body?.dryRun === true) {
        const preview=await operations.read('invoices.previewBatchEmail',actor,{invoiceIds}) as Awaited<ReturnType<typeof prepareBatch>>['preview'];
        return res.json({ success: true, data: preview, message: `${preview.eligible} invoice emails are ready to queue` });
      }
      const queued=await db.transaction(tx=>operations.execute('invoices.queueBatchEmail',actor,{invoiceIds,allowUnapproved:req.body?.allowUnapproved===true,requestKey:req.get('Idempotency-Key')||undefined},tx)) as Awaited<ReturnType<typeof enqueueBulkInvoiceEmailCampaign>>;
      return res.json({
        success: true,
        data: queued,
        message: `${queued.queued} invoice email${queued.queued === 1 ? "" : "s"} queued${queued.alreadyQueued ? `, ${queued.alreadyQueued} active or needing review` : ""}`,
      });
    } catch (error: any) {
      console.error("[Invoice Batch Send] failed:", error);
      res.status(error.status||error.statusCode||500).json({ success: false, error: error.message || "Failed to batch send invoices",code:error.code,data:error.data });
    }
  });

  // ------------------------------------------------------------
  // Mark invoice as sent (read-only semantics; does not change financial status)
  // ------------------------------------------------------------
  app.post("/api/invoices/mark-sent/bulk", isAuthenticated, tenantContext, requireInvoiceBulkAction('markSent'), async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      const userId = getUserId(req.user);
      const invoiceIds: string[] = Array.isArray(req.body?.invoiceIds)
        ? Array.from(new Set(req.body.invoiceIds.map((id: unknown) => String(id || "").trim()).filter(Boolean)))
        : [];
      if (!organizationId || !userId) return res.status(401).json({ success: false, error: "Missing organization or user context" });
      if (!invoiceIds.length) return res.status(400).json({ success: false, error: "Select at least one invoice to mark as sent" });
      if (invoiceIds.length > 100) return res.status(400).json({ success: false, error: "Select no more than 100 invoices at a time" });

      const result = await withOperationalEventScope(() => db.transaction(tx => operations.execute(markSelectedSent.id, staffActorFromRequest(req), { invoiceIds }, tx)), { origin: 'staff' }) as Awaited<ReturnType<typeof canonicalInvoiceOperations.markSentBulk>>;
      return res.json({
        success: true,
        data: result,
        message: `${result.marked} invoice${result.marked === 1 ? "" : "s"} marked as sent${result.skipped.length ? `, ${result.skipped.length} skipped` : ""}`,
      });
    } catch (error: any) {
      console.error("[Invoice Bulk Mark Sent] failed:", error);
      return res.status(error?.statusCode || 500).json({ success: false, error: error?.message || "Failed to mark selected invoices as sent", code: error?.code });
    }
  });

  app.post("/api/invoices/:id/mark-sent", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ error: "Missing organization context" });

      const userId = getUserId(req.user);
      const userName = `${req.user?.firstName || ""} ${req.user?.lastName || ""}`.trim() || req.user?.email;

      const { id } = req.params;
      const via = req.body?.via;
      if (via !== "email" && via !== "manual" && via !== "portal") {
        return res.status(400).json({ error: "Invalid via. Expected 'email' | 'manual' | 'portal'" });
      }

      if (!userId) return res.status(401).json({ error: "Missing user" });
      await withOperationalEventScope(() => db.transaction(tx => operations.execute(markInvoiceSent.id, staffActorFromRequest(req), { invoiceId: id, via }, tx)), { origin: 'staff' });

      res.json({ success: true });
    } catch (error: any) {
      console.error("Error marking invoice sent:", error);
      if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
      res.status(500).json({ error: error.message || "Failed to mark invoice sent" });
    }
  });

  // ------------------------------------------------------------
  // Orders: billing-ready override / clear override
  // ------------------------------------------------------------
  function billingOverride(clear:boolean) {
    const orderId=z.string().trim().min(1).max(128);
    return defineStaffProtected({id:clear?'orders.clearBillingReadyOverride':'orders.setBillingReadyOverride',version:'1',
      description:clear?'Clear the manual billing-ready override and restore policy-based status.':'Mark an order ready for billing with an optional note.',
      transports:[{method:'POST',path:clear?'/api/orders/:id/clear-billing-ready-override':'/api/orders/:id/billing-ready-override'}],
      available:()=>true,input:clear?z.object({orderId}).strict():z.object({orderId,note:z.string().max(5000).nullable().optional()}).strict(),
      authorize:async(a,i,tx)=>{const q=(tx??db).select({id:orders.id}).from(orders).where(and(eq(orders.id,i.orderId),eq(orders.organizationId,a.organizationId)));if(!(await(tx?q.for('update'):q)).length)throw new StaffOperationError(404,'Order not found');},
      effects:[clear?'Remove the override and recalculate billing readiness.':'Set billing ready, record the note, actor and timestamp.'],
      async preview(a,i,tx){const decision=await readOrderBillingDecision({organizationId:a.organizationId,orderId:i.orderId,executor:tx},clear);if(!decision)throw new StaffOperationError(404,'Order not found');const details={...i,before:decision.order,after:clear?decision.target:'ready'};return {details,revision:fingerprint(details),summary:clear?'Clear billing-ready override':'Set billing-ready override'};},
      async execute(a,i,tx){const now=sql`now()`;await tx.update(orders).set(clear?{billingReadyOverride:false,billingReadyOverrideAt:null,billingReadyOverrideNote:null,billingReadyOverrideByUserId:null,updatedAt:now}:{billingStatus:'ready',billingReadyAt:now,billingReadyOverride:true,billingReadyOverrideNote:'note' in i&&typeof i.note==='string'?i.note:null,billingReadyOverrideAt:now,billingReadyOverrideByUserId:a.userId,updatedAt:now}).where(and(eq(orders.id,i.orderId),eq(orders.organizationId,a.organizationId)));if(clear)await recomputeOrderBillingStatus({organizationId:a.organizationId,orderId:i.orderId,executor:tx});return {orderId:i.orderId};},
    });
  }
  operations.register(billingOverride(false));
  operations.register(billingOverride(true));
  app.post("/api/orders/:id/billing-ready-override", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ error: "Missing organization context" });

      const orderId = req.params.id;
      const note = typeof req.body?.note === "string" ? req.body.note : null;
      await db.transaction(tx=>operations.execute('orders.setBillingReadyOverride',staffActorFromRequest(req),{orderId,note},tx));

      res.json({ success: true });
    } catch (error: any) {
      console.error("Error setting billing override:", error);
      res.status(error.status||500).json({ error: error.message || "Failed to set override" });
    }
  });

  app.post("/api/orders/:id/clear-billing-ready-override", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ error: "Missing organization context" });

      const orderId = req.params.id;

      await db.transaction(tx=>operations.execute('orders.clearBillingReadyOverride',staffActorFromRequest(req),{orderId},tx));

      res.json({ success: true });
    } catch (error: any) {
      console.error("Error clearing billing override:", error);
      res.status(error.status||500).json({ error: error.message || "Failed to clear override" });
    }
  });

  // ------------------------------------------------------------
  // Legacy payment endpoints: POST /api/payments, DELETE /api/payments/:id
  // Extracted from server/routes.ts (do NOT re-add there)
  // ------------------------------------------------------------

  // Apply payment
  app.post('/api/payments', isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ error: 'Missing organization context' });
      const userId = getUserId(req.user);
      const { invoiceId, amount, method, notes } = req.body || {};
      if (!invoiceId || !amount || !method) return res.status(400).json({ error: 'invoiceId, amount, method required' });

      // Ensure invoice belongs to org
      const rel = await getInvoiceWithRelations(invoiceId);
      if (!rel) return res.status(404).json({ error: 'Invoice not found' });
      if ((rel.invoice as any).organizationId !== organizationId) return res.status(404).json({ error: 'Invoice not found' });

      if (!userId) return res.status(401).json({ error: 'Missing user' });
      const importedPaymentBlockReason = getImportedQuickBooksPaymentBlockReason(rel.invoice as any, rel.payments as any);
      if (importedPaymentBlockReason) return res.status(409).json({ error: importedPaymentBlockReason, code: 'IMPORTED_QB_PAYMENT_RECONCILIATION_REQUIRED' });
      const canonicalMethod = findCanonicalManualPaymentMethod(method);
      if (!canonicalMethod) return res.status(400).json({ error: 'Unsupported manual payment method' });
      const amountCents = Math.round(Number(amount) * 100);
      const idempotencyKey = String(req.headers['idempotency-key'] || req.body?.idempotencyKey || '').trim();
      if (!idempotencyKey) return res.status(400).json({ error: 'Idempotency-Key header is required', code: 'IDEMPOTENCY_KEY_REQUIRED' });
      const payment = await postManual(req, { invoiceId, amountCents, method: canonicalMethod, notes, idempotencyKey });
      res.json({ success: true, data: payment });
    } catch (error: any) {
      console.error('Error applying payment:', error);
      if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
      res.status(500).json({ error: error.message || 'Failed to apply payment' });
    }
  });

  // Legacy payment deletion endpoint: retain history by soft-voiding manual payments.
  app.delete('/api/payments/:id', isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ error: 'Missing organization context' });
      const userId = getUserId(req.user);
      if (!userId) return res.status(401).json({ error: 'Missing user' });

      const paymentId = req.params.id;
      const paymentRows = await db.select().from(payments).where(and(eq(payments.id, paymentId), eq(payments.organizationId, organizationId)));
      const payment = paymentRows[0];
      if (!payment) return res.status(404).json({ error: 'Payment not found' });
      const result = await withOperationalEventScope(() => db.transaction(tx => operations.execute(voidManualPaymentOperation.id, staffActorFromRequest(req), { invoiceId: payment.invoiceId, paymentId }, tx)), { origin: 'staff' });
      res.json({ success: true, data: result });
    } catch (error: any) {
      const code = error?.code;
      if (code === 'PAYMENT_VOID_NOT_ALLOWED') return res.status(400).json({ error: error.message, code });
      if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
      if (code === 'INVOICE_NOT_FOUND' || code === 'PAYMENT_NOT_FOUND') return res.status(404).json({ error: error.message, code });
      console.error('Error voiding legacy payment deletion:', error);
      res.status(500).json({ error: error.message || 'Failed to void payment' });
    }
  });

  // PUT /api/invoices/reminder-settings
  app.put("/api/invoices/reminder-settings", ...reminderSettingsMiddlewares, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ success: false, error: "Missing organization context" });

      const parsed = reminderInput.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ success: false, error: "Invalid settings payload", details: parsed.error.flatten() });
      }

      const updated = await db.transaction(tx => operations.execute('invoices.replaceReminderSettings', staffActorFromRequest(req), parsed.data, tx));
      return res.json({ success: true, data: updated });
    } catch (error) {
      console.error("Error saving reminder settings:", error);
      if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, error: error.message });
      return res.status(500).json({ success: false, error: "Failed to save reminder settings" });
    }
  });

  // ---------------------------------------------------------------------------
  // Admin: Manual reminder job trigger (testing / ops use only)
  // ---------------------------------------------------------------------------

  // POST /api/invoices/reminders/run
  // Runs the reminder job once for the current organization.
  // Requires active-org Owner/Admin authority. Returns the job summary.
  // Do not expose a frontend button for this unless a safe admin tools area exists.
  const adminMiddlewares = requireOrgOwnerAdmin
    ? [isAuthenticated, tenantContext, requireOrgOwnerAdmin]
    : [isAuthenticated, tenantContext];

  app.post("/api/invoices/reminders/run", ...adminMiddlewares, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ success: false, error: "Missing organization context" });

      console.log(`[InvoiceReminders] Manual run triggered by user ${getUserId(req.user)} for org ${organizationId}`);

      const summary = await db.transaction(tx=>operations.execute(queueReminderRun.id,staffActorFromRequest(req),{},tx));
      return res.status(202).json({ success: true, data: summary });
    } catch (error: any) {
      console.error("Error running reminder job:", error);
      return res.status(error.status||error.statusCode||500).json({ success: false, error: "Reminder job failed", details: error?.message });
    }
  });

  // ---------------------------------------------------------------------------
  // POST /api/invoices/:id/send-reminder
  // Manually send a reminder for a single invoice.
  // Same auth as invoice send. Returns success, lastReminderSentAt, reminderCount.
  // ---------------------------------------------------------------------------
  app.post("/api/invoices/:id/send-reminder", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ success: false, error: "Missing organization context" });

      const invoiceId = req.params.id;
      const userId = getUserId(req.user);
      const userName = `${req.user?.firstName || ""} ${req.user?.lastName || ""}`.trim() || req.user?.email || 'Unknown';

      if (!userId) return res.status(401).json({ success: false, error: "Missing user context" });

      console.log(`[SendReminder] User ${userId} sending manual reminder for invoice ${invoiceId} org ${organizationId}`);

      const data=await db.transaction(tx=>operations.execute(queueReminder.id,staffActorFromRequest(req),{invoiceId},tx));
      return res.status(202).json({success:true,data,message:'Reminder queued for delivery'});
    } catch (error: any) {
      console.error("[SendReminder] Unexpected error:", error);
      return res.status(error.status||error.statusCode||500).json({ success: false, error: error.message||'Failed to queue reminder' });
    }
  });

  // ---------------------------------------------------------------------------
  // GET /api/invoices/:id/reminder-history
  // Returns all reminder log entries for an invoice (sent + failed), newest first.
  // ---------------------------------------------------------------------------
  operations.register(defineStaffRead({ ...staffInvoiceRead, id:'invoices.reminderHistory', description:'Read the last 50 reminder delivery attempts for this invoice.',
    transports:[{method:'GET',path:'/api/invoices/:id/reminder-history'}], async read({organizationId},{invoiceId}) {

      // Verify the invoice belongs to this org
      const [inv] = await db
        .select({ id: invoices.id })
        .from(invoices)
        .where(and(eq(invoices.id, invoiceId), eq(invoices.organizationId, organizationId)))
        .limit(1);

      if (!inv) throw new StaffOperationError(404,'Invoice not found');

      const logs = await db
        .select({
          id: invoiceReminderLogs.id,
          sentAt: invoiceReminderLogs.sentAt,
          recipientEmail: invoiceReminderLogs.recipientEmail,
          status: invoiceReminderLogs.status,
          reminderNumber: invoiceReminderLogs.reminderNumber,
          messageId: invoiceReminderLogs.messageId,
          failureReason: invoiceReminderLogs.failureReason,
        })
        .from(invoiceReminderLogs)
        .where(
          and(
            eq(invoiceReminderLogs.invoiceId, invoiceId),
            eq(invoiceReminderLogs.organizationId, organizationId),
          ),
        )
        .orderBy(desc(invoiceReminderLogs.sentAt))
        .limit(50);

      return logs;
    },
  }));
  app.get("/api/invoices/:id/reminder-history", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      return res.json({success:true, data:await operations.read('invoices.reminderHistory',staffActorFromRequest(req),{invoiceId:req.params.id})});
    } catch (error: any) {
      console.error("[ReminderHistory] Error:", error);
      return res.status(error instanceof StaffOperationError ? error.status : 500).json({ success: false, error: error instanceof StaffOperationError ? error.message : 'Failed to fetch reminder history' });
    }
  });
}
