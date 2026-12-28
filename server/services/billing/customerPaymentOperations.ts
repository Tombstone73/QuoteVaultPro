import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../db";
import { auditLogs, customerPaymentBatches, customers, invoices, orders, payments } from "../../../shared/schema";
import { allocateCustomerPayment, type CustomerPaymentAllocation, type CustomerPaymentAllocationMode } from "../../../shared/customerPaymentAllocation";
import { getInvoiceFinancialLifecycleStatus } from "../../../shared/rollups/invoicePaymentRollup";
import { computeCollectibleInvoicePaymentRollup, isImportedHistoricalInvoice } from '@shared/historicalArAuthority';
import { CUSTOMER_PAYMENT_INVOICE_LIMIT } from '@shared/customerInvoiceReceivables';
import { inspectCustomerPaymentInvoice } from '../../lib/customerPaymentInvoiceEligibility';
import { lockInvoicePaymentContext } from "../invoicePaymentSession.service";
import { afterOperationalCommit, withOperationalEventScope } from '../operationalDependencyEvents';
import { stageInvoiceTransition } from '../invoiceOperationalDependencies';

type BlockedInvoice = { invoiceId: string; invoiceNumber: string | number | null };
export class CustomerPaymentOperationError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 409, readonly blockedInvoice?: BlockedInvoice) { super(message); }
}
function invoiceBlocked(invoice: typeof invoices.$inferSelect, code: string, reason: string) {
  const label = invoice.displayNumber || invoice.invoiceNumber;
  return new CustomerPaymentOperationError(code, `Invoice ${label} cannot be included because ${reason} Remove this invoice from the selection or resolve its billing relationship before taking payment.`, 409, { invoiceId: invoice.id, invoiceNumber: label });
}
const heldQuickBooksReason = "Grouped customer payment is held for accounting review; grouped QuickBooks payment sync is not yet enabled.";
const cents = (value: number) => (value / 100).toFixed(2);
type Input = { staffSelection?: boolean; requireExactSelection?: boolean; expectedCurrency?: string; expectedCustomerId?: string; organizationId: string; actorUserId: string | null; invoiceIds: string[]; amountCents: number; allocationMode: CustomerPaymentAllocationMode; customAllocations?: CustomerPaymentAllocation[]; method: string; appliedAt: Date; notes?: string; reference?: string; idempotencyKey: string; expectedRemainingCents?: Record<string, number>; expectedAllocations?: CustomerPaymentAllocation[]; provider?: "manual" | "stripe"; stripePaymentIntentId?: string; stripeAccountId?: string; existingBatchId?: string };

function assertInput(input: Input) {
  if (!Array.isArray(input.invoiceIds) || input.invoiceIds.length === 0) throw new CustomerPaymentOperationError("INVOICES_REQUIRED", "Select at least one invoice.", 400);
  if (input.invoiceIds.length > CUSTOMER_PAYMENT_INVOICE_LIMIT) throw new CustomerPaymentOperationError("BULK_LIMIT_EXCEEDED", `A customer payment can allocate to at most ${CUSTOMER_PAYMENT_INVOICE_LIMIT} invoices.`, 400);
  if (new Set(input.invoiceIds).size !== input.invoiceIds.length) throw new CustomerPaymentOperationError("DUPLICATE_INVOICE_IDS", "Invoice IDs must be unique.", 400);
  if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) throw new CustomerPaymentOperationError("PAYMENT_AMOUNT_INVALID", "Payment amount must be a positive number of cents.", 400);
  if (!input.idempotencyKey.trim()) throw new CustomerPaymentOperationError("IDEMPOTENCY_KEY_REQUIRED", "An idempotency key is required.", 400);
}
async function load(tx: Pick<typeof db, 'select'>, organizationId: string, ids: string[], staffSelection = false) {
  // Drizzle detects a null joined object from its first selected column. The
  // full Order table now starts with nullable Redo provenance, not its identity.
  // Select only the canonical eligibility fields, with the non-null PK first.
  const rows = await tx.select({ invoice: invoices, order: { id: orders.id, organizationId: orders.organizationId, customerId: orders.customerId, contactId: orders.contactId, state: orders.state, status: orders.status, canceledAt: orders.canceledAt } }).from(invoices).leftJoin(orders, and(eq(orders.id, invoices.orderId), eq(orders.organizationId, organizationId))).where(and(eq(invoices.organizationId, organizationId), inArray(invoices.id, ids)));
  if (rows.length !== ids.length) throw new CustomerPaymentOperationError("INVOICE_NOT_FOUND", "A selected Invoice is unavailable in this organization. Refresh the invoice list and remove unavailable invoices from the selection.", 404, { invoiceId: ids.find(id => !rows.some(row => row.invoice.id === id))!, invoiceNumber: null });
  const paymentRows = await tx.select().from(payments).where(and(eq(payments.organizationId, organizationId), inArray(payments.invoiceId, ids)));
  const byInvoice = new Map<string, typeof paymentRows>(); for (const row of paymentRows) byInvoice.set(row.invoiceId, [...(byInvoice.get(row.invoiceId) || []), row]);
  return rows.map(row => {
    const invoice = row.invoice; const order = row.order;
    const rollup = computeCollectibleInvoicePaymentRollup(invoice, byInvoice.get(invoice.id) || []);
    const { owner, failure, excludedReason } = inspectCustomerPaymentInvoice(invoice, order, rollup.amountDueCents, staffSelection);
    if (failure) throw invoiceBlocked(invoice, failure.code, failure.reason);
    if (!staffSelection && excludedReason) throw new CustomerPaymentOperationError("INVOICE_NOT_PAYABLE", excludedReason);
    return { invoice, order, owner: { ...owner, customerId: owner.customerId! }, payments: byInvoice.get(invoice.id) || [], rollup, excludedReason };
  });
}
/** Validate the entire selection before filtering: paid rows never hide another Customer. */
function selectPayable(rows: Awaited<ReturnType<typeof load>>, input: { staffSelection?: boolean; expectedCustomerId?: string }) {
  const customers = new Set(rows.map(row => row.owner.customerId));
  if (customers.size !== 1 || (input.expectedCustomerId && !customers.has(input.expectedCustomerId))) {
    throw new CustomerPaymentOperationError("CUSTOMER_MISMATCH", "All selected invoices must belong to the same customer. Select one customer's invoices and try again.");
  }
  const eligible = input.staffSelection ? rows.filter(row => !row.excludedReason) : rows;
  if (input.staffSelection && rows.some(row => isImportedHistoricalInvoice(row.invoice))) {
    const excluded = rows.find(row => row.excludedReason);
    if (excluded) {
      const invoiceNumber = excluded.invoice.displayNumber || excluded.invoice.invoiceNumber;
      throw new CustomerPaymentOperationError('PAYMENT_ALLOCATION_STALE',
        `Remove invoice ${invoiceNumber} from the selection before taking payment. ${excluded.excludedReason}`,
        409, { invoiceId: excluded.invoice.id, invoiceNumber });
    }
    if (new Set(eligible.map(row => row.invoice.currency || 'USD')).size > 1) {
      throw new CustomerPaymentOperationError('PAYMENT_CURRENCY_MISMATCH', 'Select invoices in one currency for this customer payment.');
    }
  }
  return { rows: eligible, selectedCount: rows.length, eligibleCount: eligible.length,
    excludedCount: rows.length - eligible.length,
    excludedInvoices: input.staffSelection ? rows.filter(row => row.excludedReason).map(row => ({ invoiceId: row.invoice.id, invoiceNumber: row.invoice.displayNumber || row.invoice.invoiceNumber, reason: row.excludedReason })) : [] };
}
function allocations(rows: Awaited<ReturnType<typeof load>>, input: Input) {
  const customers = new Set(rows.map((x) => x.owner.customerId));
  if (customers.size !== 1) throw new CustomerPaymentOperationError("CUSTOMER_MISMATCH", "Selected invoices must belong to the same customer.");
  const totalOutstandingCents = rows.reduce((sum, row) => sum + row.rollup.amountDueCents, 0);
  try {
    const result = allocateCustomerPayment({ invoices: rows.map((x) => ({ invoiceId: x.invoice.id, remainingCents: x.rollup.amountDueCents, dueDate: x.invoice.dueDate, issueDate: x.invoice.issueDate, invoiceNumber: x.invoice.invoiceNumber })), amountCents: input.amountCents, mode: input.allocationMode, customAllocations: input.customAllocations });
    const totalAllocatedCents = result.reduce((sum, allocation) => sum + allocation.amountCents, 0);
    if (totalAllocatedCents > input.amountCents || totalAllocatedCents > totalOutstandingCents) throw new CustomerPaymentOperationError("ALLOCATION_EXCEEDS_OUTSTANDING", "Payment allocations cannot exceed the payment or current invoice balances.", 400);
    return result;
  }
  catch (error: any) {
    if (error instanceof CustomerPaymentOperationError) throw error;
    throw new CustomerPaymentOperationError(error.message === "Overpayment not allowed." ? "OVERPAYMENT_NOT_ALLOWED" : "ALLOCATION_INVALID", error.message, 400);
  }
}

function assertReviewedSelection(input: Input, rows: Awaited<ReturnType<typeof load>>) {
  if (!input.requireExactSelection) return;
  const balances = input.expectedRemainingCents;
  if (!input.expectedCustomerId || !input.expectedAllocations || !balances || rows.length !== input.invoiceIds.length
    || Object.keys(balances).length !== rows.length || rows.some(row => balances[row.invoice.id] !== row.rollup.amountDueCents)) {
    throw new CustomerPaymentOperationError('PAYMENT_ALLOCATION_STALE', 'Invoice eligibility or balances changed. Refresh and review this selection before recording payment.');
  }
  if (!input.expectedCurrency || rows.some(row => (row.invoice.currency || 'USD') !== input.expectedCurrency)) {
    throw new CustomerPaymentOperationError('PAYMENT_CURRENCY_MISMATCH', 'An invoice currency changed or does not match the reviewed payment. Review the selection before recording payment.');
  }
}

export async function previewCustomerPayment(input: Omit<Input, "actorUserId" | "idempotencyKey" | "method" | "appliedAt">,runner:Pick<typeof db,'transaction'>=db) {
  assertInput({ ...input, actorUserId: "preview", idempotencyKey: "preview", method: "other", appliedAt: new Date() });
  return runner.transaction(async (tx) => {
    if(runner!==db)await lockInvoicePaymentContext(tx,input.organizationId,input.invoiceIds);
    const selected = await load(tx, input.organizationId, input.invoiceIds, input.staffSelection);
    const { rows, ...selection } = selectPayable(selected, input);
    const totalOutstandingCents = rows.reduce((sum, row) => sum + row.rollup.amountDueCents, 0);
    // Preview caps tendered money. Staff posting recomputes this cap under locks;
    // provider finalization retains its strict exact-allocation contract.
    const appliedAmountCents = Math.min(input.amountCents, totalOutstandingCents);
    const result = rows.length ? allocations(rows, { ...input, amountCents: appliedAmountCents } as Input) : [];
    const [billingCustomer] = await tx.select({ companyName: customers.companyName }).from(customers).where(and(eq(customers.organizationId, input.organizationId), eq(customers.id, selected[0].owner.customerId))).limit(1);
    return { ...selection, customerName: billingCustomer?.companyName ?? null, customerId: selected[0].owner.customerId, message: rows.length ? null : "No selected invoices have an open balance.", totalOutstandingCents, tenderedAmountCents: input.amountCents, appliedAmountCents, allocations: result, invoices: rows.map((x) => ({ invoiceId: x.invoice.id, invoiceNumber: x.invoice.invoiceNumber, invoiceDisplayNumber: x.invoice.displayNumber, remainingCents: x.rollup.amountDueCents, currency: x.invoice.currency || "USD", status: x.invoice.status, dueDate: x.invoice.dueDate, issueDate: x.invoice.issueDate })) };
  });
}
export async function recordCustomerPayment(input: Input,runner:Pick<typeof db,'transaction'>=db) {
  assertInput(input);
  // Only the staff route opts into tendered-money recomputation. Provider batches
  // retain their exact frozen allocations and strict stale/overpayment guards.
  const staffSelection = input.staffSelection === true && input.provider !== "stripe" && !input.existingBatchId;
  const outcome = await withOperationalEventScope(() => runner.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`customer-payment:${input.organizationId}:${[...input.invoiceIds].sort().join(",")}`}))`);
    if (staffSelection) {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`customer-payment-key:${input.organizationId}:${input.idempotencyKey}`}))`);
      await lockInvoicePaymentContext(tx, input.organizationId, input.invoiceIds);
      for (const id of [...input.invoiceIds].sort()) {
        // Share the existing single-payment and reversal/reconciliation locks.
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`payment:${input.organizationId}:${id}`}))`);
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`invoice-rollup:${id}`}))`);
      }
      await tx.select({ id: invoices.id }).from(invoices).where(and(eq(invoices.organizationId, input.organizationId), inArray(invoices.id, input.invoiceIds))).orderBy(invoices.id).for("update");
    }
    const [existing] = await tx.select().from(customerPaymentBatches).where(and(eq(customerPaymentBatches.organizationId, input.organizationId), eq(customerPaymentBatches.idempotencyKey, input.idempotencyKey))).limit(1);
    if (existing && ((input.expectedCustomerId && existing.customerId !== input.expectedCustomerId)
      || (!input.existingBatchId && existing.status !== 'succeeded'))) {
      throw new CustomerPaymentOperationError('CUSTOMER_MISMATCH', 'The previous payment request is not reusable for this billing context. Start a new request.');
    }
    if (existing && (!input.existingBatchId || existing.id !== input.existingBatchId || String(existing.status) === "succeeded")) return { batch: existing, payments: await tx.select().from(payments).where(eq(payments.customerPaymentBatchId, existing.id)), newlyPaid: [], reused: true, appliedAmountCents: Number(existing.amountCents), changeDueCents: Math.max(0, input.amountCents - Number(existing.amountCents)) };
    if (!staffSelection) {
      // Webhook finalization also serializes with the ownership writer. Do not
      // reacquire the advisory lock held by browser confirmation's outer context.
      await tx.select({ id: invoices.id }).from(invoices).where(and(eq(invoices.organizationId, input.organizationId), inArray(invoices.id, input.invoiceIds))).orderBy(invoices.id).for("update");
    }
    const selected = await load(tx, input.organizationId, input.invoiceIds, staffSelection);
    const selection = selectPayable(selected, { ...input, staffSelection });
    const rows = selection.rows;
    if (staffSelection && selected.some(row => isImportedHistoricalInvoice(row.invoice))) {
      const [customer] = await tx.select({ id: customers.id }).from(customers)
        .where(and(eq(customers.organizationId, input.organizationId), eq(customers.id, selected[0].owner.customerId))).limit(1);
      if (!customer) throw new CustomerPaymentOperationError('CUSTOMER_MISMATCH', 'Verify the imported receivable customer before recording payment.');
    }
    assertReviewedSelection(input, rows);
    if (!rows.length) throw new CustomerPaymentOperationError("NO_PAYABLE_BALANCE", "No selected invoices have an open balance.");
    if ((!staffSelection || input.allocationMode === "custom" || input.expectedAllocations) && input.expectedRemainingCents && rows.some((x) => Number(input.expectedRemainingCents![x.invoice.id]) !== x.rollup.amountDueCents)) throw new CustomerPaymentOperationError("PAYMENT_ALLOCATION_STALE", "Invoice balances changed. Refresh the allocation preview and try again.");
    const totalOutstandingCents = rows.reduce((sum, row) => sum + row.rollup.amountDueCents, 0);
    const appliedAmountCents = staffSelection ? Math.min(input.amountCents, totalOutstandingCents) : input.amountCents;
    // Explicit custom allocations must be reviewed again if eligibility changed.
    if (staffSelection && input.allocationMode === "custom" && input.customAllocations?.some(x => !rows.some(row => row.invoice.id === x.invoiceId))) {
      throw new CustomerPaymentOperationError("PAYMENT_ALLOCATION_STALE", "Invoice balances changed. Refresh the allocation preview and try again.");
    }
    const result = allocations(rows, { ...input, amountCents: appliedAmountCents }); const customerId = rows[0].owner.customerId;
    if (input.expectedAllocations) {
      const expected = new Map(input.expectedAllocations.map(row => [row.invoiceId, row.amountCents]));
      if (!input.expectedRemainingCents || Object.keys(input.expectedRemainingCents).length !== rows.length
        || expected.size !== input.expectedAllocations.length || expected.size !== result.length
        || result.some(row => expected.get(row.invoiceId) !== row.amountCents)) {
        throw new CustomerPaymentOperationError("PAYMENT_ALLOCATION_STALE", "Invoice balances or allocations changed. Refresh and review the payment before confirming again.");
      }
    }
    let batch: any = existing;
    const managedAccountingTender = staffSelection && (input.provider ?? 'manual') === 'manual' && result.every(allocation => {
      const invoice = rows.find(row => row.invoice.id === allocation.invoiceId)!.invoice;
      return !isImportedHistoricalInvoice(invoice) || invoice.importSource?.trim().toLowerCase() === 'quickbooks';
    });
    const includesImportedReceivable = managedAccountingTender && result.some(allocation => {
      const invoice = rows.find(row => row.invoice.id === allocation.invoiceId)?.invoice;
      return invoice?.importSource?.trim().toLowerCase() === 'quickbooks' && isImportedHistoricalInvoice(invoice);
    });
    if (input.existingBatchId) {
      if (!existing || existing.id !== input.existingBatchId || String(existing.status) !== "pending") throw new CustomerPaymentOperationError("PAYMENT_BATCH_UNAVAILABLE", "Portal payment batch is unavailable.");
      if (existing.customerId !== customerId) throw new CustomerPaymentOperationError("CUSTOMER_MISMATCH", "The payment batch billing owner changed. Review the original payment context before allocation.");
      [batch] = await tx.update(customerPaymentBatches).set({ status: "succeeded", confirmedAt: input.appliedAt, providerEvidence: { ...(existing.providerEvidence as any), confirmedAt: input.appliedAt.toISOString() }, updatedAt: new Date() } as any).where(and(eq(customerPaymentBatches.id, input.existingBatchId), eq(customerPaymentBatches.status, "pending"))).returning();
      if (!batch) throw new CustomerPaymentOperationError("PAYMENT_BATCH_RACE", "Portal payment batch was already finalized.");
    } else {
      [batch] = await tx.insert(customerPaymentBatches).values({ organizationId: input.organizationId, customerId, amountCents: appliedAmountCents, method: input.method, allocationMode: input.allocationMode, provider: input.provider || "manual", status: "succeeded", currency: rows[0].invoice.currency || "USD", stripePaymentIntentId: input.stripePaymentIntentId || null, stripeAccountId: input.stripeAccountId || null, confirmedAt: input.provider === "stripe" ? input.appliedAt : null, idempotencyKey: input.idempotencyKey, reference: input.reference?.trim() || null, notes: input.notes?.trim() || null, appliedAt: input.appliedAt, createdByUserId: input.actorUserId } as any).returning();
    }
    const byId = new Map(rows.map((x) => [x.invoice.id, x])); const created: any[] = []; const newlyPaid: any[] = [];
    for (const allocation of result) { const row = byId.get(allocation.invoiceId)!; const [payment] = await tx.insert(payments).values({ organizationId: input.organizationId, invoiceId: row.invoice.id, customerPaymentBatchId: batch.id, provider: input.provider || "manual", providerIdempotencyKey: `customer-batch:${batch.id}:invoice:${row.invoice.id}`, status: "succeeded", currency: row.invoice.currency || "USD", amount: cents(allocation.amountCents), amountCents: allocation.amountCents, method: input.method, notes: input.notes?.trim() || null, note: input.notes?.trim() || null, paidAt: input.appliedAt, createdByUserId: input.actorUserId, ...(managedAccountingTender ? { syncStatus: 'pending', syncError: null } : { syncStatus: "skipped", syncError: heldQuickBooksReason }), metadata: { source: "customer_payment_batch", customerPaymentBatchId: batch.id, allocationMode: input.allocationMode, ...(managedAccountingTender ? { quickBooksBatchQueued: true } : {}), ...(includesImportedReceivable ? { quickBooksReceivableTender: true } : {}), ...(input.stripeAccountId ? { stripeAccountId: input.stripeAccountId } : {}), ...(input.reference ? { reference: input.reference } : {}) } } as any).returning();
      const next = computeCollectibleInvoicePaymentRollup(row.invoice, [...row.payments, payment]);
      const lifecycleStatus = getInvoiceFinancialLifecycleStatus({ invoiceStatus: row.invoice.status, rollup: next });
      const [updated] = await tx.update(invoices).set({ amountPaid: cents(next.amountPaidCents), balanceDue: cents(next.amountDueCents), status: lifecycleStatus, updatedAt: new Date() }).where(and(eq(invoices.id, row.invoice.id), eq(invoices.organizationId, input.organizationId))).returning();
      stageInvoiceTransition({ organizationId: input.organizationId, invoiceId: row.invoice.id,
        previous: row.invoice, next: updated, origin: input.provider === 'stripe' ? 'integration' : 'staff' });
      if (staffSelection && lifecycleStatus === "paid" && !isImportedHistoricalInvoice(row.invoice)) newlyPaid.push({ invoiceId: row.invoice.id, orderId: row.invoice.orderId, paymentId: payment.id }); created.push(payment);
    }
    await tx.insert(auditLogs).values({ organizationId: input.organizationId, userId: input.actorUserId, actionType: "customer_payment_allocated", entityType: "customer_payment_batch", entityId: batch.id, entityName: String(customerId), description: `Allocated one customer payment across ${created.length} invoices.`, newValues: { customerId, amountCents: appliedAmountCents, ...(staffSelection ? { tenderedAmountCents: input.amountCents, changeDueCents: input.amountCents - appliedAmountCents, selectedInvoiceIds: input.invoiceIds, excludedInvoices: selection.excludedInvoices } : {}), allocationMode: input.allocationMode, invoiceIds: result.map((x) => x.invoiceId), allocations: result, quickBooksSync: managedAccountingTender ? "queued_as_one_tender" : "held_for_accounting_review" } as any } as any);
    return { batch, payments: created, newlyPaid, reused: false, appliedAmountCents, changeDueCents: input.amountCents - appliedAmountCents };
  }), { origin: input.provider === 'stripe' ? 'integration' : 'staff' });
  const reconcile=async()=>{for (const paid of outcome.newlyPaid) if (paid.orderId) { try { const { applyWorkflowStatusPillFailSoft } = await import("../workflowStatusPillService"); await applyWorkflowStatusPillFailSoft({ organizationId: input.organizationId, orderId: paid.orderId, triggerKey: "payment_received", actorUserId: input.actorUserId, actorUserName: "System", source: "system", reason: "Invoice paid", metadata: { invoiceId: paid.invoiceId, paymentId: paid.paymentId, customerPaymentBatchId: outcome.batch.id } }); const { reconcileOrderAutoCloseFailSoft } = await import("../orderAutoCloseService"); await reconcileOrderAutoCloseFailSoft({ organizationId: input.organizationId, orderId: paid.orderId, actorUserId: input.actorUserId, actorUserName: "System", source: "manual_payment", metadata: { invoiceId: paid.invoiceId, paymentId: paid.paymentId, customerPaymentBatchId: outcome.batch.id } }); } catch (error) { console.error("Customer payment auto-close reconciliation failed", error); } }};
  if(!outcome.reused && outcome.newlyPaid.length){if(runner===db)await reconcile();else afterOperationalCommit(reconcile);}
  return outcome;
}
