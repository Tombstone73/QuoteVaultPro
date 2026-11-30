import { createHash } from "node:crypto";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import {
  auditLogs, customerAccountCreditApplications, customerAccountCredits, customerPaymentBatches, customers, customerStatementSnapshots,
  invoiceEmailDeliveryJobs, invoiceEmailLogs, invoiceGuestPaymentTokens, invoiceLineItems, invoices, lineItemProofVersions, localFileCopyJobs,
  orderLineItems, orders, outboundNotifications, payments, pickupTickets, portalFollowUpItems, proofAccessTokens, quotes, shipmentItems, shipmentOrders, shipments,
  stripePaymentAttempts, stripeRefundRequests, upsLabelPurchases,
} from "@shared/schema";
import type { OrderCustomerTransferPreview, OrderCustomerTransferResult } from "@shared/orderCustomerTransfer";
import { BILLING_OWNERSHIP_REVIEW_MESSAGE } from "@shared/billingOwnershipReview";
import { db } from "../../db";
import { lockInvoiceOrderCreation } from "../../invoicesService";
import { accountingApprovalRevocationPatch } from "../../lib/invoiceAccountingApproval";
import { hasAppliedInvoicePayment } from "../../lib/invoicePaymentEvidence";
import { BillingOwnershipReviewError, getBillingOwnershipReview, requireBillingOwnershipReviewer } from "../billingOwnershipReview.service";
import { updateCampaignCompletion } from "../emailQueueLifecycle.service";
import { resolveShipmentShippingContext } from "../fulfillment/shippingContext";
import { lockInvoicePaymentContext } from "../invoicePaymentSession.service";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Target = { organizationId: string; orderId: string; customerId: string; actorUserId: string; actorOrgRole: string };
type Confirmation = Target & { requestId: string; review: string; reason: string; confirmed: true };
type Customer = typeof customers.$inferSelect;
type Invoice = typeof invoices.$inferSelect;
const transferAction = "order_customer_transferred";
const payableTerminal = new Set(["failed", "canceled", "voided"]);
const unresolvedUps = new Set(["REQUESTING", "UNCERTAIN", "PURCHASED", "VOID_REQUESTING", "VOID_UNCERTAIN"]);
const invoiceNumber = (invoice: Invoice) => String(invoice.displayNumber || invoice.invoiceNumber);
const externalInvoice = (invoice: Invoice) => Boolean(invoice.qbInvoiceId || invoice.externalAccountingId || invoice.syncedAt ||
  invoice.lastQbSyncedVersion || invoice.qbSyncStatus === "synced" || invoice.syncStatus === "synced");

function customerSnapshots(customer: Customer) {
  const hasShipping = Boolean(customer.shippingStreet1);
  return {
    billToName: customer.displayName || customer.companyName,
    billToCompany: customer.companyName,
    billToAddress1: customer.billingStreet1, billToAddress2: customer.billingStreet2,
    billToCity: customer.billingCity, billToState: customer.billingState,
    billToPostalCode: customer.billingPostalCode, billToCountry: customer.billingCountry,
    billToPhone: customer.phone, billToEmail: customer.email,
    shipToName: customer.displayName || customer.companyName,
    shipToCompany: customer.companyName,
    shipToAddress1: hasShipping ? customer.shippingStreet1 : customer.billingStreet1,
    shipToAddress2: hasShipping ? customer.shippingStreet2 : customer.billingStreet2,
    shipToCity: hasShipping ? customer.shippingCity : customer.billingCity,
    shipToState: hasShipping ? customer.shippingState : customer.billingState,
    shipToPostalCode: hasShipping ? customer.shippingPostalCode : customer.billingPostalCode,
    shipToCountry: hasShipping ? customer.shippingCountry : customer.billingCountry,
    shipToPhone: customer.phone, shipToEmail: customer.email,
    carrierAccountNumber: null, shippingInstructions: null,
  };
}

function priorBillingSnapshot(order: typeof orders.$inferSelect) {
  return {
    name: order.billToName, company: order.billToCompany, address1: order.billToAddress1, address2: order.billToAddress2,
    city: order.billToCity, state: order.billToState, postalCode: order.billToPostalCode, country: order.billToCountry,
    phone: order.billToPhone, email: order.billToEmail,
  };
}

async function loadTransfer(tx: Tx, input: Target, lock: boolean) {
  const { organizationId, orderId, customerId } = input;
  const orderScope = and(eq(orders.organizationId, organizationId), eq(orders.id, orderId));
  const orderQuery = tx.select().from(orders).where(orderScope);
  const [order] = await (lock ? orderQuery.for("update") : orderQuery);
  if (!order) throw new BillingOwnershipReviewError("Order not found.", 404);

  const customerQuery = tx.select().from(customers).where(and(eq(customers.organizationId, organizationId), eq(customers.id, customerId)));
  const [customer] = await (lock ? customerQuery.for("share") : customerQuery);
  if (!customer || customer.isActive === false || customer.mergedIntoCustomerId) {
    throw new BillingOwnershipReviewError("Select an active Customer in this organization.", 404);
  }

  if (lock) await lockInvoiceOrderCreation(tx, organizationId, orderId);
  const invoiceScope = and(eq(invoices.organizationId, organizationId), eq(invoices.orderId, orderId));
  const invoiceQuery = tx.select().from(invoices).where(invoiceScope).orderBy(asc(invoices.id));
  if (lock) {
    const ids = await tx.select({ id: invoices.id }).from(invoices).where(invoiceScope);
    await lockInvoicePaymentContext(tx, organizationId, ids.map(row => row.id));
  }
  const allInvoices = await (lock ? invoiceQuery.for("update") : invoiceQuery);
  const activeInvoices = allInvoices.filter(invoice => !["void", "voided", "canceled", "cancelled"].includes(invoice.status.toLowerCase()));
  const invoiceIds = activeInvoices.map(invoice => invoice.id);

  const quoteQuery = tx.select().from(quotes).where(and(eq(quotes.organizationId, organizationId),
    or(eq(quotes.convertedToOrderId, orderId), order.quoteId ? eq(quotes.id, order.quoteId) : undefined))).orderBy(asc(quotes.id));
  const linkedQuotes = await (lock ? quoteQuery.for("update") : quoteQuery);
  const quoteIds = linkedQuotes.map(quote => quote.id);
  const siblings = quoteIds.length ? await tx.select({ id: orders.id, quoteId: orders.quoteId }).from(orders).where(and(
    eq(orders.organizationId, organizationId), inArray(orders.quoteId, quoteIds),
  )).orderBy(asc(orders.id)) : [];
  const transferableQuotes = linkedQuotes.filter(quote => (!quote.convertedToOrderId || quote.convertedToOrderId === orderId)
    && !siblings.some(other => other.id !== orderId && other.quoteId === quote.id)
    && (quote.customerId !== null || quote.contactId === order.contactId)
    && [order.customerId, customerId].includes(quote.customerId));

  const shipmentQuery = tx.select().from(shipments).where(and(eq(shipments.organizationId, organizationId), or(
    eq(shipments.orderId, orderId), eq(shipments.primaryOrderId, orderId),
    inArray(shipments.id, tx.select({ id: shipmentOrders.shipmentId }).from(shipmentOrders).where(and(
      eq(shipmentOrders.organizationId, organizationId), eq(shipmentOrders.orderId, orderId),
    ))),
    inArray(shipments.id, tx.select({ id: shipmentItems.shipmentId }).from(shipmentItems).where(and(
      eq(shipmentItems.organizationId, organizationId), eq(shipmentItems.orderId, orderId),
    ))),
  ))).orderBy(asc(shipments.id));
  const linkedShipments = await (lock ? shipmentQuery.for("update") : shipmentQuery);
  const drafts = linkedShipments.filter(shipment => shipment.status === "DRAFT");
  const draftIds = drafts.map(shipment => shipment.id);
  const draftLinks = draftIds.length ? await tx.select().from(shipmentOrders).where(and(eq(shipmentOrders.organizationId, organizationId),
    inArray(shipmentOrders.shipmentId, draftIds))) : [];
  const draftItemOrders = draftIds.length ? await tx.selectDistinct({ orderId: shipmentItems.orderId, shipmentId: shipmentItems.shipmentId })
    .from(shipmentItems).where(and(eq(shipmentItems.organizationId, organizationId), inArray(shipmentItems.shipmentId, draftIds))) : [];
  const labelAttempts = draftIds.length ? await tx.select().from(upsLabelPurchases).where(and(
    eq(upsLabelPurchases.organizationId, organizationId), inArray(upsLabelPurchases.shipmentId, draftIds))) : [];
  const affectedStatements = invoiceIds.length ? tx.select({ id: customerStatementSnapshots.id }).from(customerStatementSnapshots)
    .where(and(eq(customerStatementSnapshots.organizationId, organizationId), or(...invoiceIds.flatMap(invoiceId =>
      ["openItems", "recentPayments"].map(key =>
        sql`${customerStatementSnapshots.payload}->cast(${key} as text) @> ${JSON.stringify([{ invoiceId }])}::jsonb`
      ),
    )))) : null;
  const deliveryScope = and(eq(invoiceEmailDeliveryJobs.organizationId, organizationId), or(
    affectedStatements ? inArray(invoiceEmailDeliveryJobs.customerStatementSnapshotId, affectedStatements) : undefined,
    inArray(invoiceEmailDeliveryJobs.invoiceId, invoiceIds),
    and(eq(invoiceEmailDeliveryJobs.statusOrderId, orderId), sql`${invoiceEmailDeliveryJobs.metadata}->>'kind' IN ('customer_email', 'customer_portal')`),
  ));
  const jobQuery = tx.select().from(invoiceEmailDeliveryJobs).where(deliveryScope).orderBy(asc(invoiceEmailDeliveryJobs.id));
  const deliveryJobs = await (lock ? jobQuery.for("update") : jobQuery);
  const orderLines = tx.select({ id: orderLineItems.id }).from(orderLineItems).where(eq(orderLineItems.orderId, orderId));
  const copyScope = and(eq(localFileCopyJobs.organizationId, organizationId),
    or(eq(localFileCopyJobs.orderId, orderId), inArray(localFileCopyJobs.orderLineItemId, orderLines)));
  const copyQuery = tx.select().from(localFileCopyJobs).where(copyScope).orderBy(asc(localFileCopyJobs.id));
  const copyJobs = await (lock ? copyQuery.for("update") : copyQuery);
  const paymentRows = await tx.select().from(payments).where(and(eq(payments.organizationId, organizationId), inArray(payments.invoiceId, invoiceIds)));
  const attempts = await tx.select().from(stripePaymentAttempts).where(and(eq(stripePaymentAttempts.organizationId, organizationId),
    inArray(stripePaymentAttempts.invoiceId, invoiceIds)));
  const applications = await tx.select().from(customerAccountCreditApplications).where(and(
    eq(customerAccountCreditApplications.organizationId, organizationId), inArray(customerAccountCreditApplications.invoiceId, invoiceIds)));
  const credits = await tx.select().from(customerAccountCredits).where(and(eq(customerAccountCredits.organizationId, organizationId),
    inArray(customerAccountCredits.sourceInvoiceId, invoiceIds)));
  const refunds = await tx.select().from(stripeRefundRequests).where(and(eq(stripeRefundRequests.organizationId, organizationId),
    inArray(stripeRefundRequests.invoiceId, invoiceIds)));
  const batches = invoiceIds.length ? await tx.select({ status: customerPaymentBatches.status, evidence: customerPaymentBatches.providerEvidence })
    .from(customerPaymentBatches).where(and(eq(customerPaymentBatches.organizationId, organizationId),
      or(...invoiceIds.map(id => sql`${customerPaymentBatches.providerEvidence}->'allocations' @> ${JSON.stringify([{ invoiceId: id }])}::jsonb`)),
    )) : [];
  const sentLogs = await tx.select({ id: invoiceEmailLogs.id, invoiceId: invoiceEmailLogs.invoiceId, sentAt: invoiceEmailLogs.sentAt })
    .from(invoiceEmailLogs).where(and(eq(invoiceEmailLogs.organizationId, organizationId), inArray(invoiceEmailLogs.invoiceId, invoiceIds),
      eq(invoiceEmailLogs.type, "invoice_send"), eq(invoiceEmailLogs.status, "sent")))
    .orderBy(asc(invoiceEmailLogs.sentAt), asc(invoiceEmailLogs.id));
  const ticketQuery = tx.select().from(pickupTickets).where(and(eq(pickupTickets.organizationId, organizationId), eq(pickupTickets.orderId, orderId)))
    .orderBy(asc(pickupTickets.id));
  const tickets = await (lock ? ticketQuery.for("update") : ticketQuery);
  const currentTickets = tickets.filter(ticket => ["DRAFT", "READY_FOR_PICKUP"].includes(ticket.status));
  const [pendingPickupMessage] = await tx.select({ id: outboundNotifications.id }).from(outboundNotifications)
    .where(and(eq(outboundNotifications.organizationId, organizationId), eq(outboundNotifications.relatedType, "PICKUP_TICKET"),
      inArray(outboundNotifications.relatedId, tickets.map(ticket => ticket.id)), eq(outboundNotifications.status, "PENDING"))).limit(1);
  const [pendingProofMessage] = await tx.select({ id: auditLogs.id }).from(auditLogs).where(and(
    eq(auditLogs.organizationId, organizationId), eq(auditLogs.entityType, "proof_email_delivery"),
    inArray(auditLogs.entityId, tx.select({ id: lineItemProofVersions.id }).from(lineItemProofVersions).where(and(
      eq(lineItemProofVersions.organizationId, organizationId), eq(lineItemProofVersions.orderId, orderId)))),
    sql`${auditLogs.newValues}->>'status' = 'pending'`,
  )).limit(1);
  const currentInvoiceHolds = await Promise.all(invoiceIds.map(id => getBillingOwnershipReview(organizationId, id, tx)));

  const blockers: OrderCustomerTransferPreview["blockers"] = [];
  const notes = ["Existing prices, tax amounts, terms, documents already delivered, payments and operational history are preserved."];
  if (customerId === order.customerId) blockers.push({ message: "The Order already belongs to this Customer." });
  if (order.externalAccountingId || order.syncedAt) blockers.push({ message: "This Order has its own external accounting reference. Reconcile that reference with accounting before transferring the Order." });
  for (const invoice of activeInvoices) {
    const href = `/invoices/${invoice.id}`;
    const number = invoiceNumber(invoice);
    if (invoice.isHistorical || invoice.importedAt || invoice.importSource || invoice.lockedReason) {
      blockers.push({ href, message: `Invoice ${number} is an imported or locked accounting record. Review its historical A/R ownership before transfer.` });
    }
    if (currentInvoiceHolds.some(hold => hold?.invoiceId === invoice.id)) {
      blockers.push({ href, message: `Resolve the existing QuickBooks ownership review for Invoice ${number} first.` });
    }
    const settledHistory = paymentRows.some(row => {
      if (row.invoiceId !== invoice.id || !hasAppliedInvoicePayment(row)) return false;
      if (row.provider === "manual" && row.status === "voided" && row.canceledAt && row.metadata?.voidedByUserId &&
          !row.customerPaymentBatchId && !row.externalAccountingId && !row.syncedAt && !row.qbReconciledAt) return false;
      return !(row.customerAccountCreditApplicationId && row.status === "canceled" &&
        applications.some(application => application.id === row.customerAccountCreditApplicationId && application.status === "reversed"));
    });
    if (Number(invoice.amountPaid) !== 0 || ["paid", "partially_paid"].includes(invoice.status.toLowerCase()) || settledHistory) {
      blockers.push({ href, message: `Invoice ${number} has payment or settlement evidence. Open its payment history and have accounting reconcile the allocation or refund before transfer.` });
    }
    if (credits.some(credit => credit.sourceInvoiceId === invoice.id && !credit.reversedAt) ||
        applications.some(application => application.invoiceId === invoice.id && application.status !== "reversed") ||
        refunds.some(refund => refund.invoiceId === invoice.id && !["failed", "canceled"].includes(refund.status))) {
      blockers.push({ href, message: `Invoice ${number} has an account credit or refund that requires accounting review. Resolve credit applications or refunds on the original account first.` });
    }
    if (paymentRows.some(row => row.invoiceId === invoice.id && (row.status === "pending" ||
        (Boolean(row.stripePaymentIntentId) && !["canceled", "voided"].includes(row.status)))) ||
        attempts.some(row => row.invoiceId === invoice.id && (!payableTerminal.has(row.status) || (row.status === "failed" && row.stripePaymentIntentId)))) {
      blockers.push({ href, message: `Invoice ${number} has an unresolved payment session. Recover or cancel it from the Invoice before transfer.` });
    }
  }
  if (batches.some(batch => !payableTerminal.has(batch.status))) blockers.push({
    message: "A grouped payment includes an Invoice on this Order. Resolve that payment in the existing payment workflow without changing its other allocations.",
  });
  if (deliveryJobs.some(job => ["processing", "needs_review"].includes(job.status))) blockers.push({
    message: "A customer delivery is processing or needs review. Resolve it in the Email & Notification Queue before moving ownership.",
  });
  if (deliveryJobs.some(job => job.deliveryType === "customer_statement" && ["queued", "retrying", "failed"].includes(job.status))) {
    notes.push("Unsent statements that include these Invoices will be canceled. Generate a fresh statement for any balances that remain on the original account.");
  }
  if (pendingPickupMessage || pendingProofMessage) blockers.push({
    message: "A pickup or proof email is in progress. Wait for its delivery outcome before transferring the Order.",
  });
  if (copyJobs.some(job => job.status === "claimed")) blockers.push({ message: "A local artwork copy is in progress. Wait for it to resolve before transferring the Order." });
  for (const shipment of drafts) {
    if (shipment.scope === "MULTI_ORDER" || [...draftLinks, ...draftItemOrders].some(link => link.shipmentId === shipment.id && link.orderId !== orderId)) {
      blockers.push({ href: `/fulfillment/shipments/${shipment.id}`, message: "This Order is in a combined draft shipment. Separate it from the other Orders in Fulfillment first." });
    } else if (shipment.carrierShipmentId || shipment.labelStorageKey || shipment.externalShippingId ||
        labelAttempts.some(attempt => attempt.shipmentId === shipment.id && unresolvedUps.has(attempt.status))) {
      blockers.push({ href: `/fulfillment/shipments/${shipment.id}`, message: "A draft shipment has an existing or unresolved carrier label. Resolve or void the label in Fulfillment first." });
    }
  }
  if (drafts.length) notes.push("Unlabeled single-Order drafts use the new Customer's destination. Confirm Ship To and obtain fresh rates before dispatch.");
  if (linkedShipments.some(shipment => shipment.status !== "DRAFT")) notes.push("Completed and void shipment documents retain their original sender and destination as history.");
  if (currentTickets.length) notes.push("Current pickup tickets use the new Customer's contact details. Review the pickup instructions before handoff.");
  if (transferableQuotes.length !== linkedQuotes.length) notes.push("Shared or third-party Quotes keep their existing ownership and historical Order link.");
  if (allInvoices.length !== activeInvoices.length) notes.push("Voided Invoices retain their historical billing owner.");
  if (copyJobs.some(job => job.status === "succeeded")) notes.push("Files already copied to the previous Customer's local folder require staff review. Queued copies are canceled.");
  if (order.carrierAccountNumber || order.shippingInstructions || order.blindShippingAddress) notes.push("Review any custom shipping instructions, alternate sender, or carrier account before the next shipment.");
  if (order.poNumber || activeInvoices.some(invoice => invoice.customerPoNumber)) notes.push("The previous Customer's PO references are retained in history. Add the new Customer's reference if applicable.");
  notes.push("Prior guest payment and public proof links are revoked. New portal access follows the new Customer's existing permissions.");

  const [previousCustomer] = order.customerId ? await tx.select({ name: customers.companyName }).from(customers).where(and(
    eq(customers.organizationId, organizationId), eq(customers.id, order.customerId),
  )) : [];
  const invoiceReview = activeInvoices.map(invoice => ({
    id: invoice.id, number: invoiceNumber(invoice), status: invoice.status,
    reapprove: Boolean(invoice.accountingApprovedAt || invoice.accountingApprovedVersion || externalInvoice(invoice)),
    resend: Boolean(invoice.lastSentAt || invoice.lastSentVersion || sentLogs.some(log => log.invoiceId === invoice.id) ||
      deliveryJobs.some(job => job.invoiceId === invoice.id && job.status === "sent")),
    quickBooksReview: externalInvoice(invoice),
  }));
  const preview: OrderCustomerTransferPreview = {
    orderNumber: order.displayNumber || order.orderNumber,
    currentCustomer: { id: order.customerId, name: previousCustomer?.name || order.billToCompany || order.billToName || "Contact-only Order" },
    newCustomer: { id: customer.id, name: customer.companyName }, invoices: invoiceReview, blockers, notes,
    review: createHash("sha256").update(JSON.stringify({
      order: [order.id, order.updatedAt, order.customerId, order.contactId], customer: [customer.id, customer.updatedAt],
      invoices: allInvoices.map(invoice => [invoice.id, invoice.invoiceVersion, invoice.updatedAt, invoice.status]),
      quotes: linkedQuotes.map(quote => [quote.id, quote.revision]), transferableQuotes: transferableQuotes.map(quote => quote.id),
      shipments: linkedShipments.map(shipment => [shipment.id, shipment.updatedAt, shipment.status]),
      tickets: tickets.map(ticket => [ticket.id, ticket.updatedAt, ticket.status]),
      deliveries: deliveryJobs.map(job => [job.id, job.status]), copyJobs: copyJobs.map(job => [job.id, job.status]),
      blockers, invoiceReview,
    })).digest("hex"),
  };
  return { preview, order, customer, orderScope, activeInvoices, invoiceIds, transferableQuotes, drafts, deliveryJobs, copyJobs, currentTickets, sentLogs };
}

export async function previewOrderCustomerTransfer(input: Target) {
  requireBillingOwnershipReviewer(input.actorOrgRole);
  return db.transaction(async tx => (await loadTransfer(tx, input, false)).preview);
}

export async function transferOrderCustomer(input: Confirmation): Promise<OrderCustomerTransferResult> {
  requireBillingOwnershipReviewer(input.actorOrgRole);
  if (!input.confirmed || !input.reason.trim()) throw new BillingOwnershipReviewError("Confirm the transfer and provide a reason.", 400);
  const { orderId, organizationId, actorUserId, requestId } = input;
  const { result, campaignIds } = await db.transaction(async tx => {
    // The Order row serializes concurrent transfers and the audit-backed request key.
    const [locked] = await tx.select({ id: orders.id }).from(orders).where(and(
      eq(orders.organizationId, organizationId), eq(orders.id, orderId))).for("update");
    if (!locked) throw new BillingOwnershipReviewError("Order not found.", 404);
    const [prior] = await tx.select({ actor: auditLogs.userId, values: auditLogs.newValues }).from(auditLogs).where(and(
      eq(auditLogs.organizationId, organizationId), eq(auditLogs.entityType, "order"), eq(auditLogs.entityId, orderId),
      eq(auditLogs.actionType, transferAction), sql`${auditLogs.newValues}->>'requestId' = ${requestId}`,
    )).limit(1);
    if (prior) {
      const saved = prior.values as { reason: string; review: string; result: OrderCustomerTransferResult };
      if (prior.actor !== actorUserId || saved.result.customerId !== input.customerId || saved.reason !== input.reason.trim() || saved.review !== input.review) {
        throw new BillingOwnershipReviewError("This request ID belongs to a different transfer. Start a new review.");
      }
      return { result: saved.result, campaignIds: [] };
    }
    const transfer = await loadTransfer(tx, input, true);
    const { preview, order, customer, orderScope, activeInvoices, invoiceIds, transferableQuotes, drafts, deliveryJobs, copyJobs, currentTickets, sentLogs } = transfer;
    if (preview.review !== input.review) throw new BillingOwnershipReviewError("The Order or an associated record changed. Review the transfer again.");
    if (preview.blockers.length) throw new BillingOwnershipReviewError(preview.blockers.map(blocker => blocker.message).join(" "));

    const now = new Date();
    const snapshots = customerSnapshots(customer);
    const ownership = { customerId: customer.id, contactId: null, ...snapshots };
    await tx.update(orders).set({ ...ownership, poNumber: null, shippingAddress: null, packingSlipHtml: null,
      blindShippingAddress: null, blindShippingAddressSource: null, updatedAt: sql`clock_timestamp()` }).where(orderScope);
    const transferredQuoteIds = transferableQuotes.map(quote => quote.id);
    if (transferredQuoteIds.length) {
      await tx.update(quotes).set({ ...ownership, customerName: customer.companyName })
        .where(and(eq(quotes.organizationId, organizationId), inArray(quotes.id, transferredQuoteIds)));
    }
    for (const shipment of drafts) {
      const shippingContext = await resolveShipmentShippingContext(organizationId, [orderId], tx);
      await tx.update(shipments).set({ shippingContext, documentSnapshot: null, updatedAt: now })
        .where(and(eq(shipments.organizationId, organizationId), eq(shipments.id, shipment.id)));
    }
    await tx.update(pickupTickets).set({ contactName: customer.displayName || customer.companyName, contactEmail: customer.email,
      contactPhone: customer.phone, updatedAt: now }).where(and(eq(pickupTickets.organizationId, organizationId),
      inArray(pickupTickets.id, currentTickets.map(ticket => ticket.id))));
    const invoiceLines = await tx.select().from(invoiceLineItems).where(inArray(invoiceLineItems.invoiceId, invoiceIds))
      .orderBy(asc(invoiceLineItems.id));
    for (const invoice of activeInvoices) {
      const qb = externalInvoice(invoice);
      const invoiceScope = and(eq(invoices.organizationId, organizationId), eq(invoices.id, invoice.id));
      const nextVersion = invoice.invoiceVersion + 1;
      const previousEmail = sentLogs.filter(log => log.invoiceId === invoice.id).at(-1);
      await tx.update(invoices).set({
        ...accountingApprovalRevocationPatch(invoice, now),
        customerId: customer.id, contactId: null, customerPoNumber: null, invoiceVersion: nextVersion,
        modifiedAfterBilling: invoice.modifiedAfterBilling || invoice.status !== "draft",
        accountingUpdatedAt: now, updatedAt: now,
        ...(previousEmail && invoice.lastSentVersion == null ? {
          lastSentVersion: invoice.invoiceVersion, lastSentAt: invoice.lastSentAt ?? previousEmail.sentAt,
          lastSentVia: invoice.lastSentVia ?? "email",
        } : {}),
        ...(qb ? { accountingApprovedAt: null, accountingApprovedByUserId: null, accountingApprovalRevokedAt: now,
          qbSyncStatus: "needs_resync", qbLastError: BILLING_OWNERSHIP_REVIEW_MESSAGE,
          syncStatus: "skipped", syncError: BILLING_OWNERSHIP_REVIEW_MESSAGE } : {}),
      }).where(invoiceScope);
      await tx.insert(auditLogs).values({
        organizationId, userId: actorUserId, entityType: "invoice", entityId: invoice.id, entityName: invoiceNumber(invoice),
        actionType: qb ? "invoice_billing_ownership_override" : "invoice_customer_transferred",
        description: qb ? BILLING_OWNERSHIP_REVIEW_MESSAGE : "Transferred Invoice billing ownership with its Order.",
        oldValues: { invoice, billing: priorBillingSnapshot(order), lines: invoiceLines.filter(line => line.invoiceId === invoice.id) },
        newValues: { orderId, customerId: customer.id, invoiceVersion: nextVersion, requestId, reason: input.reason.trim(),
          ...(qb ? { accountingState: "ownership_review_required" } : {}) },
      });
    }
    const revokedGuestLinks = await tx.update(invoiceGuestPaymentTokens).set({ revokedAt: now }).where(and(
      eq(invoiceGuestPaymentTokens.organizationId, organizationId), inArray(invoiceGuestPaymentTokens.invoiceId, invoiceIds),
      isNull(invoiceGuestPaymentTokens.revokedAt),
    )).returning({ id: invoiceGuestPaymentTokens.id });
    const revokedProofLinks = await tx.update(proofAccessTokens).set({ revokedAt: now }).where(and(
      eq(proofAccessTokens.organizationId, organizationId), isNull(proofAccessTokens.revokedAt),
      inArray(proofAccessTokens.lineItemId, tx.select({ id: orderLineItems.id }).from(orderLineItems).where(eq(orderLineItems.orderId, orderId))),
    )).returning({ id: proofAccessTokens.id });
    const canceledJobs = await tx.update(invoiceEmailDeliveryJobs).set({
      status: "canceled", claimExpiresAt: null, updatedAt: now, failureReason: "Order customer transferred. Review the new recipient before sending.",
    }).where(and(eq(invoiceEmailDeliveryJobs.organizationId, organizationId),
      inArray(invoiceEmailDeliveryJobs.id, deliveryJobs.filter(job => ["queued", "retrying", "failed"].includes(job.status)).map(job => job.id)),
    )).returning({ id: invoiceEmailDeliveryJobs.id, campaignId: invoiceEmailDeliveryJobs.campaignId });
    const canceledCopies = await tx.update(localFileCopyJobs).set({
      status: "canceled", lastError: "Order customer transferred. Queue a new copy to the correct folder.", updatedAt: now,
    }).where(and(eq(localFileCopyJobs.organizationId, organizationId),
      inArray(localFileCopyJobs.id, copyJobs.filter(job => ["pending", "failed"].includes(job.status)).map(job => job.id)),
    )).returning({ id: localFileCopyJobs.id });
    const followUps = await tx.update(portalFollowUpItems).set({ customerId: customer.id, customerName: customer.companyName, updatedAt: now })
      .where(and(eq(portalFollowUpItems.organizationId, organizationId), inArray(portalFollowUpItems.status, ["new", "pending"]),
        or(eq(portalFollowUpItems.relatedOrderId, orderId), and(eq(portalFollowUpItems.entityType, "order"), eq(portalFollowUpItems.entityId, orderId)))))
      .returning({ id: portalFollowUpItems.id });
    const result = { customerId: customer.id, previousCustomerId: order.customerId, invoices: preview.invoices, notes: preview.notes };
    await tx.insert(auditLogs).values({
      organizationId, userId: actorUserId, entityType: "order", entityId: orderId, entityName: preview.orderNumber,
      actionType: transferAction, description: "Transferred Order and associated current ownership records.",
      oldValues: { customer: preview.currentCustomer, contactId: order.contactId, poNumber: order.poNumber, billing: priorBillingSnapshot(order),
        shipping: { address: order.shippingAddress, name: order.shipToName, company: order.shipToCompany,
          address1: order.shipToAddress1, address2: order.shipToAddress2, city: order.shipToCity, state: order.shipToState,
          postalCode: order.shipToPostalCode, country: order.shipToCountry, phone: order.shipToPhone, email: order.shipToEmail,
          carrierAccountNumber: order.carrierAccountNumber, shippingInstructions: order.shippingInstructions,
          blindShippingAddress: order.blindShippingAddress, blindShippingAddressSource: order.blindShippingAddressSource },
        drafts: drafts.map(shipment => ({ id: shipment.id, shippingContext: shipment.shippingContext })),
        pickupTickets: currentTickets.map(ticket => ({ id: ticket.id, contactName: ticket.contactName, contactEmail: ticket.contactEmail, contactPhone: ticket.contactPhone })),
        quotes: transferableQuotes.map(quote => ({ id: quote.id, customerId: quote.customerId, contactId: quote.contactId, revision: quote.revision })) },
      newValues: { requestId, review: input.review, reason: input.reason.trim(), transferredAt: now.toISOString(),
        customer: preview.newCustomer, orderNumber: preview.orderNumber, result,
        records: { quoteIds: transferredQuoteIds, invoiceIds, draftShipmentIds: drafts.map(shipment => shipment.id),
          pickupTicketIds: currentTickets.map(ticket => ticket.id),
          followUps, revokedGuestLinks, revokedProofLinks, canceledJobs, canceledCopies } },
    });
    return { result, campaignIds: [...new Set(canceledJobs.map(job => job.campaignId))] };
  });
  await Promise.allSettled(campaignIds.map(updateCampaignCompletion));
  return result;
}
