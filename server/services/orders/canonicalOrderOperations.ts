import { BILLING_OWNERSHIP_REVIEW_MESSAGE, type BillingOwnershipOverrideContext } from '@shared/billingOwnershipReview';
import { hasAdminOrOwnerOperationalRole } from '@shared/roleAccess';
import { isCanceledOrder } from "@shared/operationalState";
import type { OrderCustomerChangeRequirement } from "@shared/orderCustomerTransfer";
import { accountingApprovalRevocationPatch } from '../../lib/invoiceAccountingApproval';
import { assertBillingOwnershipReconciled, requireBillingOwnershipReviewer, BillingOwnershipReviewError } from '../billingOwnershipReview.service';
import { hasAppliedInvoicePayment } from '../../lib/invoicePaymentEvidence';
import { InvoicePaymentContextError, lockInvoicePaymentContext, retireInvoicePaymentSessions } from '../invoicePaymentSession.service';
import { and, eq, ne, sql } from "drizzle-orm";

import { auditLogs, stripePaymentAttempts, customerPaymentBatches, invoiceGuestPaymentTokens, customerAccountCreditApplications, customerAccountCredits, stripeRefundRequests, invoiceEmailDeliveryJobs, invoiceEmailLogs, customers, invoices, orders, payments, type OrderWithRelations } from "@shared/schema";
import { db } from "../../db";
import { withOperationalEventScope } from '../operationalDependencyEvents';
import { stageInvoiceTransition } from '../invoiceOperationalDependencies';
import { storage } from "../../storage";
import { OrdersRepository } from "../../storage/orders.repo";
import { resolveOrderCustomerContactIds } from "../orderCustomerResolutionService";
import { orderChangesRequireOrderBackedInvoiceSynchronization } from "./orderHeaderUpdatePolicy";
import { getInvoiceBillingOwnerTransitionBlocker } from "./invoiceBillingOwnerTransition";
import { previewOrderCustomerTransfer, transferOrderCustomer } from "./orderCustomerTransfer";

import { writeOrderUpsPayer } from "../ups/upsPayers";
import type { UpsTransportationPayerInput } from "@shared/upsTransportationPayer";
import { loadOrderIdentifierPolicy, requireOrderIdentifiers } from './orderIntakePolicy';

type CreateOrderPayload = Parameters<typeof storage.createOrder>[1];
type UpdateOrderPayload = Parameters<typeof storage.updateOrder>[2];
type OrderTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type OrderCreationActor = { organizationId: string; actorUserId: string; auditDescription?: string };
export type CanonicalQuoteConversionOptions = Parameters<typeof storage.convertQuoteToOrder>[3];

export class CanonicalOrderOperationError extends Error {
  constructor(readonly code: "ORDER_NOT_FOUND" | "ORDER_NOT_EDITABLE" | "ORDER_STALE" | "ORDER_IDENTITY_REQUIRED" | "ORDER_INVOICE_CUSTOMER_REVIEW_REQUIRED" | "ORDER_DISCOUNT_FORBIDDEN" | "ORDER_DISCOUNT_INVOICE_BLOCKED", message: string, readonly details?: { billingOwnershipOverride: BillingOwnershipOverrideContext }, readonly statusCode = 400) { super(message); }
}

const multipleInvoiceReview = "This Order has multiple live Invoices. Resolve billing ownership through a reviewed correction.";

function linkedOrderInvoices(tx: Pick<OrderTransaction, "select">, organizationId: string, orderId: string) {
  return tx.select().from(invoices).where(and(
    eq(invoices.organizationId, organizationId), eq(invoices.orderId, orderId), ne(invoices.status, "void"),
  ));
}

async function loadInvoiceOwnerTransitionEvidence(tx: Pick<OrderTransaction, "select">, organizationId: string, invoiceId: string) {
  const [paymentRows, [email], [delivery], [autoCreated], [credit], [creditSource], [refund]] = await Promise.all([
    tx.select().from(payments).where(and(eq(payments.organizationId, organizationId), eq(payments.invoiceId, invoiceId))),
    tx.select({ id: invoiceEmailLogs.id }).from(invoiceEmailLogs).where(and(eq(invoiceEmailLogs.organizationId, organizationId), eq(invoiceEmailLogs.invoiceId, invoiceId), eq(invoiceEmailLogs.status, "sent"))).limit(1),
    tx.select({ id: invoiceEmailDeliveryJobs.id }).from(invoiceEmailDeliveryJobs).where(and(eq(invoiceEmailDeliveryJobs.organizationId, organizationId), eq(invoiceEmailDeliveryJobs.invoiceId, invoiceId))).limit(1),
    tx.select({ id: auditLogs.id }).from(auditLogs).where(and(eq(auditLogs.organizationId, organizationId), eq(auditLogs.entityId, invoiceId), eq(auditLogs.entityType, "invoice"), eq(auditLogs.actionType, "invoice_order_backed_created"))).limit(1),
    tx.select({ id: customerAccountCreditApplications.id }).from(customerAccountCreditApplications).where(and(eq(customerAccountCreditApplications.organizationId, organizationId), eq(customerAccountCreditApplications.invoiceId, invoiceId))).limit(1),
    tx.select({ id: customerAccountCredits.id }).from(customerAccountCredits).where(and(eq(customerAccountCredits.organizationId, organizationId), eq(customerAccountCredits.sourceInvoiceId, invoiceId))).limit(1),
    tx.select({ id: stripeRefundRequests.id }).from(stripeRefundRequests).where(and(eq(stripeRefundRequests.organizationId, organizationId), eq(stripeRefundRequests.invoiceId, invoiceId))).limit(1),
  ]);
  return { paymentRows, evidence: { paymentExists: paymentRows.some(hasAppliedInvoicePayment), creditExists: !!credit || !!creditSource, refundExists: !!refund, successfulEmailExists: !!email, deliveryJobExists: !!delivery, autoCreatedInvoiceEvidence: !!autoCreated } };
}

/** Normal editor only. Exported/synchronized invoices require a separate native ownership review. */
export async function reviewEditableInvoiceOwner(tx:Pick<OrderTransaction,'select'>,organizationId:string,orderId:string,current:{customerId:string|null;contactId:string|null},next:{customerId:string|null;contactId:string|null}) {
  const rows=await linkedOrderInvoices(tx,organizationId,orderId);
  const contactId=next.customerId?null:next.contactId;
  const change=next.customerId!==current.customerId||(!next.customerId&&next.contactId!==current.contactId);
  const affected=rows.filter(i=>change||i.customerId!==next.customerId||i.contactId!==contactId);
  if(rows.length>1&&affected.length)throw new CanonicalOrderOperationError('ORDER_INVOICE_CUSTOMER_REVIEW_REQUIRED',multipleInvoiceReview);
  return Promise.all(affected.map(async invoice=>{
    const {evidence,paymentRows}=await loadInvoiceOwnerTransitionEvidence(tx,organizationId,invoice.id);
    const blocker=getInvoiceBillingOwnerTransitionBlocker(invoice,evidence);
    if(blocker)throw new CanonicalOrderOperationError('ORDER_INVOICE_CUSTOMER_REVIEW_REQUIRED',`${blocker} Review the Invoice first.`);
    return {id:invoice.id,number:invoice.invoiceNumber,version:invoice.invoiceVersion,previousCustomer:invoice.customerId,previousContact:invoice.contactId,nextCustomer:next.customerId,nextContact:contactId,paymentRecords:paymentRows.map(p=>({id:p.id,status:p.status})).sort((a,b)=>a.id.localeCompare(b.id))};
  }));
}

/** Shared boundary for Order header/create/conversion writes. */
class CanonicalOrderOperations {
  previewCustomerTransfer = previewOrderCustomerTransfer;
  transferCustomer = transferOrderCustomer;

  async checkCustomerChange(input: { organizationId: string; orderId: string; customerId: string; actorOrgRole: string }): Promise<OrderCustomerChangeRequirement> {
    const { organizationId, orderId, customerId } = input;
    const [order] = await db.select().from(orders).where(and(eq(orders.id, orderId), eq(orders.organizationId, organizationId))).limit(1);
    if (!order) throw new CanonicalOrderOperationError("ORDER_NOT_FOUND", "Order not found.", undefined, 404);
    if (order.customerId === customerId) return { reviewRequired: false };
    if (isCanceledOrder(order)) {
      throw new CanonicalOrderOperationError("ORDER_NOT_EDITABLE", "Cancelled orders require the dedicated recovery workflow for customer-identity changes.", undefined, 403);
    }
    if ((order.status === "completed" || order.state === "closed" || order.state === "production_complete") && !hasAdminOrOwnerOperationalRole(input.actorOrgRole)) {
      throw new CanonicalOrderOperationError("ORDER_NOT_EDITABLE", "An organization Admin or Owner must change the Customer on a completed Order.", undefined, 403);
    }
    const [customer] = await db.select({ id: customers.id }).from(customers).where(and(
      eq(customers.organizationId, organizationId), eq(customers.id, customerId),
    )).limit(1);
    if (!customer) throw new CanonicalOrderOperationError("ORDER_IDENTITY_REQUIRED", "Select an existing Customer in this organization.", undefined, 400);

    const linkedInvoices = await linkedOrderInvoices(db, organizationId, orderId);
    if (linkedInvoices.length > 1) return { reviewRequired: true, reason: multipleInvoiceReview };
    const [invoice] = linkedInvoices;
    if (!invoice) return { reviewRequired: false };
    const { evidence } = await loadInvoiceOwnerTransitionEvidence(db, organizationId, invoice.id);
    const reason = getInvoiceBillingOwnerTransitionBlocker(invoice, evidence);
    return reason ? { reviewRequired: true, reason } : { reviewRequired: false };
  }

  async normalizeOwnerIdentity(input: { organizationId: string; customerId?: string | null; contactId?: string | null; preserveExplicitCustomerClear?: boolean }) { return resolveOrderCustomerContactIds(input); }

  /** Checkout and Assistant compose creation with their own state changes in one transaction. */
  async createInTransaction(tx: OrderTransaction, input: { organizationId: string; actorUserId: string; source: 'assistant' | 'storefront'; payload: CreateOrderPayload; auditDescription?: string }) {
    // Storefront checkout does not collect staff intake identifiers.
    const payload = input.source === 'storefront' ? input.payload : {
      ...input.payload, ...requireOrderIdentifiers(await loadOrderIdentifierPolicy(input.organizationId, tx), input.payload),
    };
    const identity = await this.normalizeOwnerIdentity({ organizationId: input.organizationId, customerId: input.payload.customerId, contactId: input.payload.contactId });
    if (identity.customerId !== input.payload.customerId || identity.contactId !== input.payload.contactId) {
      throw new CanonicalOrderOperationError('ORDER_IDENTITY_REQUIRED', 'Customer or Contact access changed. Refresh checkout and try again.', undefined, 409);
    }
    const order = await new OrdersRepository(tx, true).createOrder(input.organizationId, {
      ...payload, createdByUserId: input.actorUserId, customerId: identity.customerId, contactId: identity.contactId,
    });
    await tx.insert(auditLogs).values({ organizationId: input.organizationId, userId: input.actorUserId, actionType: "CREATE", entityType: "order", entityId: order.id, entityName: order.displayNumber || order.orderNumber, description: input.auditDescription ?? `Created order ${order.displayNumber || order.orderNumber}.` });
    return order;
  }

  async create(input: { organizationId: string; actorUserId: string; actorOrgRole?: string | null; creditOverride?: boolean; creditOverrideReason?: string | null; payload: CreateOrderPayload; upsPayer?: UpsTransportationPayerInput; auditDescription?: string }) {
    const order = await this.createCommercialOrder(input);
    await this.auditCreatedOrder(input, order);
    return order;
  }

  async createCommercialOrder(input: OrderCreationActor & { payload: CreateOrderPayload; upsPayer?: UpsTransportationPayerInput }, tx?: OrderTransaction) {
    const identifiers = requireOrderIdentifiers(await loadOrderIdentifierPolicy(input.organizationId, tx), input.payload);
    const identity = await resolveOrderCustomerContactIds({
      organizationId: input.organizationId, customerId: input.payload.customerId, contactId: input.payload.contactId,
      preserveExplicitCustomerClear: input.payload.customerId === null,
    }, tx);
    const payload = { ...input.payload, ...identifiers, createdByUserId: input.actorUserId, ...identity };
    const persist = async (runner: OrderTransaction) => {
      const order = await new OrdersRepository(runner, true).createOrder(input.organizationId, payload);
      if (input.upsPayer && input.upsPayer.mode !== "company") {
        await writeOrderUpsPayer(runner, input.organizationId, order, input.actorUserId, input.upsPayer, true);
      }
      return order;
    };
    if (tx) return persist(tx);
    if (input.upsPayer && input.upsPayer.mode !== "company") return withOperationalEventScope(() => db.transaction(persist));
    return storage.createOrder(input.organizationId, payload);
  }

  async auditCreatedOrder(input: OrderCreationActor, order: Pick<OrderWithRelations, "id" | "displayNumber" | "orderNumber">, executor: OrderTransaction | typeof db = db) {
    await executor.insert(auditLogs).values({ organizationId: input.organizationId, userId: input.actorUserId, actionType: "CREATE", entityType: "order", entityId: order.id, entityName: order.displayNumber || order.orderNumber, description: input.auditDescription ?? `Created order ${order.displayNumber || order.orderNumber}.` });
  }

  async updateEditableHeader(input: { organizationId: string; actorUserId: string; actorOrgRole?: string | null; creditOverride?: boolean; creditOverrideReason?: string | null; orderId: string; changes: UpdateOrderPayload; upsPayer?: UpsTransportationPayerInput; expectedUpdatedAt?: Date | string | null; billingOwnershipOverride?: BillingOwnershipOverrideContext & { reason: string; confirmed: boolean }; allowNonNew?: boolean; requireInvoiceParity?: boolean; auditDescription?: string }, transaction?: OrderTransaction, inspectOverride?: (facts:Record<string,unknown>)=>never) {
    if (input.changes.discount !== undefined && !hasAdminOrOwnerOperationalRole(input.actorOrgRole)) {
      throw new CanonicalOrderOperationError("ORDER_DISCOUNT_FORBIDDEN", "Only an Admin or Owner can change a saved Order discount.", undefined, 403);
    }
    const override = input.billingOwnershipOverride;
    if(inspectOverride&&!override) throw new BillingOwnershipReviewError('Select the explicit billing ownership override.');
    if (override) {
      if (input.upsPayer) throw new BillingOwnershipReviewError('Save the UPS payer separately from the ownership override.', 400);
      requireBillingOwnershipReviewer(input.actorOrgRole);
      if (override.confirmed !== true || !override.reason?.trim()) throw new BillingOwnershipReviewError('Confirm the ownership override and provide a reason.', 400);
      if (Object.keys(input.changes).some(key => !['customerId', 'contactId'].includes(key))) throw new BillingOwnershipReviewError('The override may change only Customer and Contact.', 400);
    }
    const query = (transaction ?? db).select().from(orders).where(and(eq(orders.id, input.orderId), eq(orders.organizationId, input.organizationId))).limit(1);
    const [existing] = await (transaction ? query.for('update') : query);
    if (!existing) throw new CanonicalOrderOperationError("ORDER_NOT_FOUND", "Order not found.");
    if (!input.allowNonNew && existing.status !== "new") throw new CanonicalOrderOperationError("ORDER_NOT_EDITABLE", "Only new orders can be changed by this operation.");
    if (input.expectedUpdatedAt && String(existing.updatedAt) !== String(input.expectedUpdatedAt)) throw new CanonicalOrderOperationError("ORDER_STALE", "The order changed after this proposal was prepared.");
    const ownerTouched = input.changes.customerId !== undefined || input.changes.contactId !== undefined;
    const identity = ownerTouched ? await resolveOrderCustomerContactIds({ organizationId: input.organizationId, customerId: input.changes.customerId !== undefined ? input.changes.customerId as string | null : existing.customerId, contactId: input.changes.contactId !== undefined ? input.changes.contactId as string | null : existing.contactId, preserveExplicitCustomerClear: input.changes.customerId === null || (existing.customerId === null && input.changes.customerId === undefined) }, transaction) : null;
    const nextCustomerId = identity ? identity.customerId : existing.customerId;
    const nextContactId = identity ? identity.contactId : existing.contactId;
    if (override && (nextCustomerId !== input.changes.customerId || nextContactId !== input.changes.contactId)) throw new BillingOwnershipReviewError('The selected Contact does not match the requested Customer. Review the intended billing owner.', 400);
    if (!nextCustomerId && !nextContactId) throw new CanonicalOrderOperationError("ORDER_IDENTITY_REQUIRED", "Select a customer or contact for this order.");
    const billingOwnerChanges = nextCustomerId !== existing.customerId || (!nextCustomerId && nextContactId !== existing.contactId);
    if (override && (!billingOwnerChanges || !Number.isFinite(Date.parse(override.orderUpdatedAt)))) throw new BillingOwnershipReviewError('Select a different billing owner and retry normal Save first.', 400);
    // Credit controls forward physical release, never commercial Order capture.
    const persist = async (tx: OrderTransaction) => {
      if (input.changes.shippingCents !== undefined && !ownerTouched) {
        await tx.execute(sql`select id from ${orders} where ${orders.id} = ${input.orderId} and ${orders.organizationId} = ${input.organizationId} for update`);
        const [lockedOrder] = await tx.select({ updatedAt: orders.updatedAt }).from(orders).where(and(
          eq(orders.id, input.orderId), eq(orders.organizationId, input.organizationId))).limit(1);
        if (!lockedOrder || (input.expectedUpdatedAt && new Date(lockedOrder.updatedAt).getTime() !== new Date(input.expectedUpdatedAt).getTime())) {
          throw new CanonicalOrderOperationError('ORDER_STALE', 'The Order changed while applying the shipping charge. Reload and retry.', undefined, 409);
        }
      }
      if (ownerTouched) {
        // Lock the Order before inspecting the Invoice. A simultaneous send,
        // payment, or owner edit must not observe a partially changed owner.
        await tx.execute(sql`select id from ${orders} where ${orders.id} = ${input.orderId} and ${orders.organizationId} = ${input.organizationId} for update`);
        const [lockedOrder] = await tx.select().from(orders).where(and(eq(orders.id, input.orderId), eq(orders.organizationId, input.organizationId))).limit(1);
        if (!lockedOrder || lockedOrder.customerId !== existing.customerId || lockedOrder.contactId !== existing.contactId) {
          throw new CanonicalOrderOperationError("ORDER_STALE", "Order ownership changed while saving. Reload the Order and try again.");
        }
        if (override && new Date(lockedOrder.updatedAt).getTime() !== Date.parse(override.orderUpdatedAt)) throw new CanonicalOrderOperationError('ORDER_STALE', 'Order changed. Reload and attempt normal Save again.');
        const linkedInvoices = await linkedOrderInvoices(tx, input.organizationId, input.orderId);
        const differsFromInvoiceOwner = (invoice: typeof invoices.$inferSelect) =>
          invoice.customerId !== nextCustomerId || invoice.contactId !== (nextCustomerId ? null : nextContactId);
        if (linkedInvoices.length > 1 && (billingOwnerChanges || linkedInvoices.some(differsFromInvoiceOwner))) {
          throw new CanonicalOrderOperationError("ORDER_INVOICE_CUSTOMER_REVIEW_REQUIRED", multipleInvoiceReview);
        }
        let invoice = linkedInvoices[0];
        if (override && !invoice) throw new BillingOwnershipReviewError("No linked Invoice requires an override.");
        // Reselecting the current Order owner must also inspect a legacy stale
        // Invoice. Run the same financial-history protections, never a blind repair.
        if (invoice && (billingOwnerChanges || differsFromInvoiceOwner(invoice))) {
          await lockInvoicePaymentContext(tx, input.organizationId, [invoice.id]);
          await tx.execute(sql`select id from ${invoices} where ${invoices.id} = ${invoice.id} for update`);
          [invoice] = await tx.select().from(invoices).where(and(eq(invoices.id, invoice.id), eq(invoices.organizationId, input.organizationId))).limit(1);
          if (!invoice) throw new CanonicalOrderOperationError("ORDER_INVOICE_CUSTOMER_REVIEW_REQUIRED", "Invoice changed while its billing owner was being reviewed. Retry the Order edit.");
          const { paymentRows, evidence } = await loadInvoiceOwnerTransitionEvidence(tx, input.organizationId, invoice.id);
          const reason = getInvoiceBillingOwnerTransitionBlocker(invoice, evidence);
          const synced = Boolean(invoice.lastQbSyncedVersion || invoice.syncedAt || invoice.syncStatus === 'synced' || invoice.qbSyncStatus === 'synced');
          let overrideEligible = false;
          if (synced && (override || hasAdminOrOwnerOperationalRole(input.actorOrgRole))) {
            // Only the export/approval checkpoints may be overridden. All other
            // immutable evidence (including delivery, money, credits) still blocks.
            const otherBlocker = getInvoiceBillingOwnerTransitionBlocker({ ...invoice, qbInvoiceId: null, externalAccountingId: null,
              lastQbSyncedVersion: null, syncedAt: null, syncStatus: null, qbSyncStatus: null,
              accountingApprovedAt: null, accountingApprovedVersion: null, termsStartedAt: null }, evidence);
            const [attempts, batches] = await Promise.all([
              tx.select().from(stripePaymentAttempts).where(and(eq(stripePaymentAttempts.organizationId, input.organizationId), eq(stripePaymentAttempts.invoiceId, invoice.id))),
              tx.select().from(customerPaymentBatches).where(and(eq(customerPaymentBatches.organizationId, input.organizationId),
                sql`${customerPaymentBatches.providerEvidence}->'allocations' @> ${JSON.stringify([{ invoiceId: invoice.id }])}::jsonb`)),
            ]);
            // This override never transfers/cancels payment records. Even an
            // unresolved checkout must be resolved through its existing workflow.
            const unresolved = paymentRows.some(row => !['failed', 'canceled', 'voided'].includes(row.status) || !!row.stripePaymentIntentId)
              || attempts.some(row => !['failed', 'canceled'].includes(row.status))
              || batches.some(row => !['failed', 'canceled'].includes(row.status));
            overrideEligible = !otherBlocker && !unresolved;
          }
          if (override) {
            if (!overrideEligible) throw new BillingOwnershipReviewError('Override is unavailable: only previously synchronized, unpaid Invoices without other immutable history or unresolved payment sessions qualify.');
            if (override.invoiceId !== invoice.id || override.invoiceVersion !== Number(invoice.invoiceVersion || 1)) throw new CanonicalOrderOperationError('ORDER_STALE', 'Invoice changed. Reload and attempt normal Save again.');
            await assertBillingOwnershipReconciled(input.organizationId, invoice.id, tx);
            if(inspectOverride){const tokens=await tx.select({id:invoiceGuestPaymentTokens.id,revoked:invoiceGuestPaymentTokens.revokedAt}).from(invoiceGuestPaymentTokens).where(and(eq(invoiceGuestPaymentTokens.organizationId,input.organizationId),eq(invoiceGuestPaymentTokens.invoiceId,invoice.id)));
              inspectOverride({orderId:lockedOrder.id,orderNumber:lockedOrder.displayNumber||lockedOrder.orderNumber,invoiceId:invoice.id,invoiceNumber:invoice.displayNumber||invoice.invoiceNumber,invoiceVersion:invoice.invoiceVersion,previousOrderOwner:{customerId:lockedOrder.customerId,contactId:lockedOrder.contactId},previousInvoiceOwner:{customerId:invoice.customerId,contactId:invoice.contactId},nextOrderOwner:{customerId:nextCustomerId,contactId:nextContactId},nextInvoiceOwner:{customerId:nextCustomerId,contactId:nextCustomerId?null:nextContactId},amount:invoice.total,guestLinksToRevoke:tokens.filter(t=>!t.revoked).length,accountingApprovalRevoked:true,accountingState:'ownership_review_required',reason:override.reason.trim()});}
            await tx.update(invoiceGuestPaymentTokens).set({ revokedAt: new Date() }).where(and(eq(invoiceGuestPaymentTokens.organizationId, input.organizationId), eq(invoiceGuestPaymentTokens.invoiceId, invoice.id)));
          } else {
            if (reason) throw new CanonicalOrderOperationError('ORDER_INVOICE_CUSTOMER_REVIEW_REQUIRED', `${reason} Billing ownership cannot be changed through the Order editor; review the Invoice first.`,
              overrideEligible ? { billingOwnershipOverride: { invoiceId: invoice.id, invoiceVersion: Number(invoice.invoiceVersion || 1), orderUpdatedAt: new Date(lockedOrder.updatedAt).toISOString() } } : undefined);
            await retireInvoicePaymentSessions(tx, { organizationId: input.organizationId, invoiceId: invoice.id, expectedVersion: Number(invoice.invoiceVersion || 1), ownerChange: true });
          }
          const [updatedInvoice] = await tx.update(invoices).set({
            ...(override ? { ...accountingApprovalRevocationPatch(invoice), accountingApprovedAt: null, accountingApprovedByUserId: null,
              accountingApprovalRevokedAt: new Date(), qbSyncStatus: 'needs_resync', qbLastError: BILLING_OWNERSHIP_REVIEW_MESSAGE,
              syncStatus: 'skipped', syncError: BILLING_OWNERSHIP_REVIEW_MESSAGE } : {}),
            customerId: nextCustomerId,
            contactId: nextCustomerId ? null : nextContactId,
            invoiceVersion: Number(invoice.invoiceVersion || 1) + 1,
            accountingUpdatedAt: new Date(),
            updatedAt: new Date(),
          }).where(and(eq(invoices.id, invoice.id), eq(invoices.organizationId, input.organizationId))).returning();
          stageInvoiceTransition({ organizationId: input.organizationId, invoiceId: invoice.id,
            previous: invoice, next: updatedInvoice, origin: 'staff' });
          if (override) await tx.insert(auditLogs).values({ organizationId: input.organizationId, userId: input.actorUserId,
            actionType: 'invoice_billing_ownership_override', entityType: 'invoice', entityId: invoice.id,
            entityName: String(invoice.displayNumber || invoice.invoiceNumber), description: BILLING_OWNERSHIP_REVIEW_MESSAGE,
            oldValues: { orderCustomerId: lockedOrder.customerId, orderContactId: lockedOrder.contactId, customerId: invoice.customerId, contactId: invoice.contactId },
            newValues: { orderId: lockedOrder.id, orderNumber: lockedOrder.displayNumber || lockedOrder.orderNumber, invoiceId: invoice.id,
              invoiceNumber: invoice.displayNumber || invoice.invoiceNumber, orderCustomerId: nextCustomerId, orderContactId: nextContactId,
              customerId: nextCustomerId, contactId: nextCustomerId ? null : nextContactId, reason: override.reason.trim(),
              overriddenAt: new Date().toISOString(), accountingState: 'ownership_review_required',
              priorQuickBooks: { qbInvoiceId: invoice.qbInvoiceId, externalAccountingId: invoice.externalAccountingId,
                syncedAt: invoice.syncedAt, lastQbSyncedVersion: invoice.lastQbSyncedVersion } } });
          else await tx.insert(auditLogs).values({ organizationId: input.organizationId, userId: input.actorUserId, actionType: "invoice_billing_owner_changed", entityType: "invoice", entityId: invoice.id, entityName: String(invoice.displayNumber || invoice.invoiceNumber), description: "Changed an untouched Invoice billing owner with its Order in one transaction.", oldValues: { customerId: invoice.customerId, contactId: invoice.contactId } as any, newValues: { customerId: nextCustomerId, contactId: nextCustomerId ? null : nextContactId } as any } as any);
        }
      }
      if (input.upsPayer) {
        const [locked] = await tx.select().from(orders).where(and(
          eq(orders.id, input.orderId), eq(orders.organizationId, input.organizationId))).for("update").limit(1);
        if (!locked) throw new CanonicalOrderOperationError("ORDER_NOT_FOUND", "Order not found.");
        await writeOrderUpsPayer(tx, input.organizationId, {
          ...locked, shippingMethod: input.changes.shippingMethod ?? locked.shippingMethod,
        }, input.actorUserId, input.upsPayer);
      }
      let order = await new OrdersRepository(tx).updateOrder(input.organizationId, input.orderId, {
        ...input.changes,
        ...(identity ? { customerId: identity.customerId, contactId: identity.contactId } : {}),
      });
      // Customer identity and every commercial header amount must derive a
      // complete financial snapshot from persisted billable lines. In
      // particular, a shipping-price correction must not reuse a stale Order
      // subtotal after historical line removal.
      if (!override && (input.changes.customerId !== undefined || orderChangesRequireOrderBackedInvoiceSynchronization(input.changes))) {
        const { recalculateEditableOrderFinancialsInTransaction } = await import("./orderTaxCalculationService");
        order = await recalculateEditableOrderFinancialsInTransaction(tx, {
          organizationId: input.organizationId,
          orderId: order.id,
          actorUserId: input.actorUserId,
          requireDiscountParity: input.changes.discount !== undefined,
          requireInvoiceParity: input.requireInvoiceParity === true,
        }) ?? order;
      }
      await tx.insert(auditLogs).values({ organizationId: input.organizationId, userId: input.actorUserId, actionType: "UPDATE", entityType: "order", entityId: order.id, entityName: order.displayNumber || order.orderNumber, description: input.auditDescription ?? `Updated order ${order.displayNumber || order.orderNumber}.`,
        ...(ownerTouched ? { oldValues: { customerId: existing.customerId, contactId: existing.contactId }, newValues: { customerId: nextCustomerId, contactId: nextContactId } } : {}) });
      return order;
    };
    return (transaction ? persist(transaction) : withOperationalEventScope(() => db.transaction(persist), { origin: 'staff' })).catch((error: unknown) => {
      if (error instanceof InvoicePaymentContextError) {
        if (input.changes.discount !== undefined) {
          throw new CanonicalOrderOperationError('ORDER_DISCOUNT_INVOICE_BLOCKED', error.message, undefined, 409);
        }
        throw new CanonicalOrderOperationError('ORDER_INVOICE_CUSTOMER_REVIEW_REQUIRED', error.message, undefined,
          input.requireInvoiceParity ? 409 : 400);
      }
      throw error;
    });
  }

  /** Used only inside a Fulfillment-owned transaction after its locks and eligibility checks. */
  async updateFulfillmentMethodInTransaction(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], input: {
    organizationId: string; orderId: string; actorUserId: string; method: "pickup" | "ship" | "deliver";
    shippingCents?: number;
  }) {
    const [existing] = await tx.select().from(orders).where(and(eq(orders.organizationId, input.organizationId), eq(orders.id, input.orderId))).limit(1);
    if (!existing) throw new CanonicalOrderOperationError("ORDER_NOT_FOUND", "Order not found.", undefined, 404);
    const previousShippingCents = Number(existing.shippingCents || 0);
    const switchingPickupToShipping = existing.shippingMethod === 'pickup' && input.method === 'ship';
    const shippingChargeChanged = input.shippingCents !== undefined && previousShippingCents !== input.shippingCents;
    const linkedInvoices = shippingChargeChanged || switchingPickupToShipping
      ? await tx.select({ id: invoices.id }).from(invoices).where(and(eq(invoices.organizationId, input.organizationId), eq(invoices.orderId, input.orderId), ne(invoices.status, "void")))
      : [];
    if (shippingChargeChanged && linkedInvoices.length > 1) throw new CanonicalOrderOperationError("ORDER_NOT_EDITABLE", "Multiple live Invoices require billing review before changing the shipping charge.", undefined, 409);
    let updated = await new OrdersRepository(tx).updateOrder(input.organizationId, input.orderId, {
      shippingMethod: input.method,
      ...(shippingChargeChanged ? { shippingCents: input.shippingCents } : {}),
      ...(switchingPickupToShipping && previousShippingCents === 0 ? {
        shippingChargeDecision: 'unset', shippingChargeRateQuoteId: null,
        shippingChargeRateServiceCode: null, shippingChargeRateOptionId: null,
      } : {}),
    });
    if (shippingChargeChanged) {
      const { recalculateEditableOrderFinancialsInTransaction } = await import("./orderTaxCalculationService");
      updated = await recalculateEditableOrderFinancialsInTransaction(tx, {
        organizationId: input.organizationId, orderId: input.orderId, actorUserId: input.actorUserId,
        requireInvoiceParity: linkedInvoices.length === 1,
      }) ?? updated;
    }
    await tx.insert(auditLogs).values({
      organizationId: input.organizationId, userId: input.actorUserId,
      actionType: "FULFILLMENT_METHOD_CHANGED", entityType: "order", entityId: input.orderId,
      entityName: existing.displayNumber || existing.orderNumber,
      description: "Changed fulfillment method through Fulfillment.",
      oldValues: { shippingMethod: existing.shippingMethod, shippingCents: previousShippingCents },
      newValues: { shippingMethod: input.method, shippingCents: Number(updated.shippingCents || 0),
        ...(switchingPickupToShipping && linkedInvoices.length ? { requiresShippingDecision: true } : {}) },
    } as any);
    return updated;
  }
  async convertQuoteToOrder(input: { organizationId: string; actorUserId: string; quoteId: string; options?: CanonicalQuoteConversionOptions }, tx?: OrderTransaction) {
    if (tx) return new OrdersRepository(tx, true).convertQuoteToOrder(input.organizationId, input.quoteId, input.actorUserId, input.options);
    return storage.convertQuoteToOrder(input.organizationId, input.quoteId, input.actorUserId, input.options);
  }
}

export const canonicalOrderOperations = new CanonicalOrderOperations();
