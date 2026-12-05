import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../db";
import { withOperationalEventScope } from '../operationalDependencyEvents';
import { stageInvoiceTransition } from '../invoiceOperationalDependencies';
import { auditLogs, customerAccountCreditApplicationBatches, customerAccountCreditApplications, customerAccountCredits, invoices, payments } from "../../../shared/schema";
import { allocateCustomerPayment, type CustomerPaymentAllocation, type CustomerPaymentAllocationMode } from "../../../shared/customerPaymentAllocation";
import { computeInvoicePaymentRollup, getInvoiceFinancialLifecycleStatus } from "../../../shared/rollups/invoicePaymentRollup";
import { getInvoiceFinancialPaymentEligibility } from "../../../shared/paymentOrchestration";
import { resolveHistoricalArState } from "../../../shared/historicalArAuthority";
import { lockInvoicePaymentContext } from "../invoicePaymentSession.service";

export class CustomerAccountCreditError extends Error { constructor(readonly code: string, message: string, readonly statusCode = 409) { super(message); } }
const cents = (value: number) => (value / 100).toFixed(2);
const creditSyncHold = "Customer account credit requires explicit accounting review; no QuickBooks payment was created.";
const assertCents = (value: number) => { if (!Number.isInteger(value) || value <= 0) throw new CustomerAccountCreditError("AMOUNT_INVALID", "Amount must be a positive number of cents.", 400); };
type BillingTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function customer(tx: BillingTransaction, organizationId: string, customerId: string) {
  const row = await tx.execute(sql`SELECT id FROM customers WHERE id = ${customerId} AND organization_id = ${organizationId} FOR UPDATE`);
  if (!row.rows?.length) throw new CustomerAccountCreditError("CUSTOMER_NOT_FOUND", "Customer not found.", 404);
}

async function creditLots(tx: BillingTransaction, organizationId: string, customerId: string) {
  const credits = await tx.select().from(customerAccountCredits).where(and(eq(customerAccountCredits.organizationId, organizationId), eq(customerAccountCredits.customerId, customerId), eq(customerAccountCredits.status, "active"))).orderBy(asc(customerAccountCredits.createdAt), asc(customerAccountCredits.id));
  if (!credits.length) return { credits, remaining: new Map<string, number>(), availableCents: 0 };
  const apps = await tx.select().from(customerAccountCreditApplications).where(and(eq(customerAccountCreditApplications.organizationId, organizationId), eq(customerAccountCreditApplications.customerId, customerId), eq(customerAccountCreditApplications.status, "active"), inArray(customerAccountCreditApplications.customerAccountCreditId, credits.map((x) => x.id))));
  const used = new Map<string, number>(); for (const app of apps) used.set(app.customerAccountCreditId, (used.get(app.customerAccountCreditId) || 0) + Number(app.amountCents));
  const remaining = new Map<string, number>(); for (const credit of credits) remaining.set(credit.id, Math.max(0, Number(credit.originalAmountCents) - (used.get(credit.id) || 0)));
  return { credits, remaining, availableCents: Array.from(remaining.values()).reduce((sum, value) => sum + value, 0) };
}

export async function getCustomerAccountCreditSummary(input: { organizationId: string; customerId: string }, runner:Pick<typeof db,'transaction'> = db) {
  return runner.transaction(async (tx) => {
    await customer(tx, input.organizationId, input.customerId);
    const ledger = await creditLots(tx, input.organizationId, input.customerId);
    return { availableCents: ledger.availableCents, credits: ledger.credits.map((credit) => ({ ...credit, appliedCents: Number(credit.originalAmountCents) - (ledger.remaining.get(credit.id) || 0), remainingCents: ledger.remaining.get(credit.id) || 0 })) };
  });
}

type CreateInput = { organizationId: string; customerId: string; actorUserId: string; amountCents: number; idempotencyKey: string; sourceType: "customer_advance" | "issued_credit"; receivedMethod?: string; receivedAt?: Date; sourceInvoiceId?: string | null; reference?: string; reason?: string; notes?: string };
async function createCredit(input: CreateInput, runner:Pick<typeof db,'transaction'> = db) {
  assertCents(input.amountCents); if (!input.idempotencyKey.trim()) throw new CustomerAccountCreditError("IDEMPOTENCY_KEY_REQUIRED", "An idempotency key is required.", 400);
  return runner.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`customer-account-credit:${input.organizationId}:${input.customerId}`}))`);
    const [existing] = await tx.select().from(customerAccountCredits).where(and(eq(customerAccountCredits.organizationId, input.organizationId), eq(customerAccountCredits.idempotencyKey, input.idempotencyKey))).limit(1);
    if (existing) {
      if(existing.customerId!==input.customerId || existing.sourceType!==input.sourceType || Number(existing.originalAmountCents)!==input.amountCents) throw new CustomerAccountCreditError('IDEMPOTENCY_KEY_CONFLICT','This request key already identifies a different credit.');
      return { credit: existing, reused: true };
    }
    await customer(tx, input.organizationId, input.customerId);
    if (input.sourceInvoiceId) {
      await lockInvoicePaymentContext(tx, input.organizationId, [input.sourceInvoiceId]);
      const [invoice] = await tx.select({ id: invoices.id, customerId: invoices.customerId }).from(invoices).where(and(eq(invoices.organizationId, input.organizationId), eq(invoices.id, input.sourceInvoiceId))).limit(1);
      if (!invoice) throw new CustomerAccountCreditError("SOURCE_INVOICE_NOT_FOUND", "Source invoice not found.", 404);
      if (String(invoice.customerId) !== input.customerId) throw new CustomerAccountCreditError("SOURCE_INVOICE_CUSTOMER_MISMATCH", "Source invoice belongs to another customer.", 400);
    }
    const [credit] = await tx.insert(customerAccountCredits).values({ organizationId: input.organizationId, customerId: input.customerId, sourceType: input.sourceType, originalAmountCents: input.amountCents, currency: "USD", receivedMethod: input.sourceType === "customer_advance" ? input.receivedMethod || "other" : null, receivedAt: input.sourceType === "customer_advance" ? input.receivedAt || new Date() : null, sourceInvoiceId: input.sourceInvoiceId || null, reference: input.reference?.trim() || null, reason: input.reason?.trim() || null, notes: input.notes?.trim() || null, status: "active", accountingStatus: "accounting_review_required", idempotencyKey: input.idempotencyKey, createdByUserId: input.actorUserId } as any).returning();
    await tx.insert(auditLogs).values({ organizationId: input.organizationId, userId: input.actorUserId, actionType: input.sourceType === "customer_advance" ? "customer_account_advance_recorded" : "customer_account_credit_issued", entityType: "customer_account_credit", entityId: credit.id, entityName: input.customerId, description: input.sourceType === "customer_advance" ? "Recorded customer funds held as account credit." : "Issued customer account credit.", newValues: { customerId: input.customerId, amountCents: input.amountCents, sourceInvoiceId: input.sourceInvoiceId || null, accountingStatus: "accounting_review_required" } as any } as any);
    return { credit, reused: false };
  });
}
export const recordCustomerAdvance = (input: Omit<CreateInput, "sourceType">,runner?:Pick<typeof db,'transaction'>) => createCredit({ ...input, sourceType: "customer_advance" },runner);
export const issueCustomerCredit = (input: Omit<CreateInput, "sourceType">,runner?:Pick<typeof db,'transaction'>) => createCredit({ ...input, sourceType: "issued_credit" },runner);

type ApplyInput = { organizationId: string; customerId: string; actorUserId: string; invoiceIds: string[]; amountCents: number; allocationMode: CustomerPaymentAllocationMode; customAllocations?: CustomerPaymentAllocation[]; expectedRemainingCents?: Record<string, number>; expectedAvailableCents?: number; idempotencyKey: string; appliedAt: Date };
async function loadInvoices(tx: BillingTransaction, input: ApplyInput) {
  if (!input.invoiceIds.length || input.invoiceIds.length > 100 || new Set(input.invoiceIds).size !== input.invoiceIds.length) throw new CustomerAccountCreditError("INVOICES_REQUIRED", "Select unique invoices to apply credit.", 400);
  await lockInvoicePaymentContext(tx, input.organizationId, input.invoiceIds);
  const invoiceRows = await tx.select().from(invoices).where(and(eq(invoices.organizationId, input.organizationId), inArray(invoices.id, input.invoiceIds)));
  if (invoiceRows.length !== input.invoiceIds.length) throw new CustomerAccountCreditError("INVOICE_NOT_FOUND", "One or more invoices are unavailable.", 404);
  const paymentRows = await tx.select().from(payments).where(and(eq(payments.organizationId, input.organizationId), inArray(payments.invoiceId, input.invoiceIds)));
  return invoiceRows.map((invoice) => { if (resolveHistoricalArState(invoice) !== null) throw new CustomerAccountCreditError("IMPORTED_AR_CREDIT_REVIEW_REQUIRED", "Imported invoice credits require accounting reconciliation."); if (String(invoice.customerId) !== input.customerId) throw new CustomerAccountCreditError("CUSTOMER_MISMATCH", "Selected invoices must belong to this customer.", 400); const existing = paymentRows.filter((p) => p.invoiceId === invoice.id); const rollup = computeInvoicePaymentRollup({ invoiceTotalCents: Number(invoice.totalCents || 0), payments: existing.map((p) => ({ id: p.id, status: p.status, amountCents: Number(p.amountCents || 0) })) }); const eligibility = getInvoiceFinancialPaymentEligibility({ invoiceStatus: invoice.status, remainingCents: rollup.amountDueCents }); if (!eligibility.payable) throw new CustomerAccountCreditError("INVOICE_NOT_PAYABLE", eligibility.blockedReason || "Invoice cannot accept customer credit."); return { invoice, payments: existing, rollup }; });
}
function allocate(rows: Awaited<ReturnType<typeof loadInvoices>>, input: ApplyInput, availableCents: number) { const outstanding = rows.reduce((sum, row) => sum + row.rollup.amountDueCents, 0); if (input.amountCents > availableCents) throw new CustomerAccountCreditError("ACCOUNT_CREDIT_INSUFFICIENT", "Customer account credit is insufficient.", 400); if (input.amountCents > outstanding) throw new CustomerAccountCreditError("INVOICE_OVERAPPLICATION", "Customer credit cannot exceed selected invoice balances.", 400); try { return allocateCustomerPayment({ invoices: rows.map((row) => ({ invoiceId: row.invoice.id, remainingCents: row.rollup.amountDueCents, dueDate: row.invoice.dueDate, issueDate: row.invoice.issueDate, invoiceNumber: row.invoice.invoiceNumber })), amountCents: input.amountCents, mode: input.allocationMode, customAllocations: input.customAllocations }); } catch (error: any) { throw new CustomerAccountCreditError("ALLOCATION_INVALID", error?.message || "Invalid allocation.", 400); } }
export async function previewCustomerCreditApplication(input: Omit<ApplyInput, "actorUserId" | "idempotencyKey" | "appliedAt">, runner:Pick<typeof db,'transaction'>=db) {
  assertCents(input.amountCents);
  return runner.transaction(async tx=>{
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`customer-account-credit:${input.organizationId}:${input.customerId}`}))`);
    await customer(tx,input.organizationId,input.customerId);const ledger=await creditLots(tx,input.organizationId,input.customerId);const rows=await loadInvoices(tx,input as ApplyInput);
    return {availableCents:ledger.availableCents, allocations:allocate(rows,input as ApplyInput,ledger.availableCents),invoices:rows.map(row=>({invoiceId:row.invoice.id,invoiceNumber:row.invoice.invoiceNumber,remainingCents:row.rollup.amountDueCents})),creditLots:ledger.credits.map(lot=>({id:lot.id,remainingCents:ledger.remaining.get(lot.id)??0}))};
  });
}
export async function applyCustomerCredit(input: ApplyInput,runner:Pick<typeof db,'transaction'>=db) {
  assertCents(input.amountCents); if (!input.idempotencyKey.trim()) throw new CustomerAccountCreditError("IDEMPOTENCY_KEY_REQUIRED", "An idempotency key is required.", 400);
  return withOperationalEventScope(() => runner.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`customer-account-credit:${input.organizationId}:${input.customerId}`}))`);
    const [existing] = await tx.select().from(customerAccountCreditApplicationBatches).where(and(eq(customerAccountCreditApplicationBatches.organizationId, input.organizationId), eq(customerAccountCreditApplicationBatches.idempotencyKey, input.idempotencyKey))).limit(1);
    if (existing) {if(existing.customerId!==input.customerId)throw new CustomerAccountCreditError('IDEMPOTENCY_KEY_CONFLICT','Request key belongs to a different credit application.');return { batch: existing, reused: true };}
    await customer(tx, input.organizationId, input.customerId); const ledger = await creditLots(tx, input.organizationId, input.customerId);
    if (input.expectedAvailableCents !== undefined && input.expectedAvailableCents !== ledger.availableCents) throw new CustomerAccountCreditError("ACCOUNT_CREDIT_STALE", "Account credit changed. Refresh and try again.");
    const rows = await loadInvoices(tx, input); if (input.expectedRemainingCents && rows.some((row) => input.expectedRemainingCents![row.invoice.id] !== row.rollup.amountDueCents)) throw new CustomerAccountCreditError("CREDIT_APPLICATION_STALE", "Invoice balances changed. Refresh and try again.");
    const allocations = allocate(rows, input, ledger.availableCents); const [batch] = await tx.insert(customerAccountCreditApplicationBatches).values({ organizationId: input.organizationId, customerId: input.customerId, allocationMode: input.allocationMode, idempotencyKey: input.idempotencyKey, appliedAt: input.appliedAt, createdByUserId: input.actorUserId } as any).returning();
    const lotCursor = ledger.credits.map((credit) => ({ credit, remaining: ledger.remaining.get(credit.id) || 0 })); const byInvoice = new Map(rows.map((row) => [row.invoice.id, row])); const applications: any[] = [];
    for (const allocation of allocations) { let pending = allocation.amountCents; const row = byInvoice.get(allocation.invoiceId)!; while (pending > 0) { const lot = lotCursor.find((entry) => entry.remaining > 0); if (!lot) throw new CustomerAccountCreditError("ACCOUNT_CREDIT_INSUFFICIENT", "Account credit changed before it could be applied."); const amountCents = Math.min(pending, lot.remaining); const [application] = await tx.insert(customerAccountCreditApplications).values({ organizationId: input.organizationId, customerAccountCreditId: lot.credit.id, applicationBatchId: batch.id, customerId: input.customerId, invoiceId: row.invoice.id, amountCents, appliedAt: input.appliedAt, appliedByUserId: input.actorUserId, status: "active" } as any).returning(); const [payment] = await tx.insert(payments).values({ organizationId: input.organizationId, invoiceId: row.invoice.id, customerAccountCreditApplicationId: application.id, provider: "customer_credit", providerIdempotencyKey: `customer-credit:${application.id}`, status: "succeeded", amount: cents(amountCents), amountCents, currency: row.invoice.currency || "USD", method: "other", notes: "Customer Account Credit", note: "Customer Account Credit", paidAt: input.appliedAt, createdByUserId: input.actorUserId, syncStatus: "skipped", syncError: creditSyncHold, metadata: { source: "customer_account_credit", customerAccountCreditId: lot.credit.id, customerAccountCreditApplicationId: application.id, accountingStatus: "accounting_review_required" } } as any).returning(); row.payments.push(payment); lot.remaining -= amountCents; pending -= amountCents; applications.push(application); }
      const next = computeInvoicePaymentRollup({ invoiceTotalCents: Number(row.invoice.totalCents || 0), payments: row.payments.map((p: any) => ({ id: p.id, status: p.status, amountCents: Number(p.amountCents || 0) })) });
      const [updated] = await tx.update(invoices).set({ amountPaid: cents(next.amountPaidCents), balanceDue: cents(next.amountDueCents), status: getInvoiceFinancialLifecycleStatus({ invoiceStatus: row.invoice.status, rollup: next }), updatedAt: new Date() }).where(and(eq(invoices.id, row.invoice.id), eq(invoices.organizationId, input.organizationId))).returning();
      stageInvoiceTransition({ organizationId: input.organizationId, invoiceId: row.invoice.id,
        previous: row.invoice, next: updated, origin: 'staff' });
    }
    for (const lot of lotCursor) if (lot.remaining === 0) await tx.update(customerAccountCredits).set({ status: "fully_applied" }).where(eq(customerAccountCredits.id, lot.credit.id));
    await tx.insert(auditLogs).values({ organizationId: input.organizationId, userId: input.actorUserId, actionType: "customer_account_credit_applied", entityType: "customer_account_credit_application_batch", entityId: batch.id, entityName: input.customerId, description: "Applied existing customer account credit to invoice balances.", newValues: { customerId: input.customerId, amountCents: input.amountCents, allocationMode: input.allocationMode, allocations, accountingStatus: "accounting_review_required" } as any } as any);
    return { batch, applications, availableCents: ledger.availableCents - input.amountCents, reused: false };
  }), { origin: 'staff' });
}
type Reversal = { organizationId: string; customerId: string; reason: string };
type LotReversal = Reversal & { creditId: string };
type ApplicationReversal = Reversal & { applicationId: string };

async function reversalLock(tx: BillingTransaction, input: Reversal) {
  if (!input.reason.trim()) throw new CustomerAccountCreditError('REVERSAL_REASON_REQUIRED', 'A reversal reason is required.', 400);
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`customer-account-credit:${input.organizationId}:${input.customerId}`}))`);
  await customer(tx, input.organizationId, input.customerId);
}

async function lotImpact(tx: BillingTransaction, i: LotReversal) {
  const [credit] = await tx.select().from(customerAccountCredits).where(and(eq(customerAccountCredits.organizationId, i.organizationId), eq(customerAccountCredits.customerId, i.customerId), eq(customerAccountCredits.id, i.creditId))).for('update');
  if (!credit) throw new CustomerAccountCreditError('CREDIT_NOT_FOUND', 'Customer account credit not found.', 404);
  if (credit.status === 'reversed') throw new CustomerAccountCreditError('CREDIT_REVERSED', 'Credit was already reversed.');
  const allocations = await tx.select({ id: customerAccountCreditApplications.id, amountCents: customerAccountCreditApplications.amountCents,
    invoiceId: customerAccountCreditApplications.invoiceId, batchId: customerAccountCreditApplications.applicationBatchId,
    organizationId: customerAccountCreditApplications.organizationId, customerId: customerAccountCreditApplications.customerId }).from(customerAccountCreditApplications)
    .where(and(eq(customerAccountCreditApplications.customerAccountCreditId, credit.id), eq(customerAccountCreditApplications.status, 'active'))).orderBy(customerAccountCreditApplications.id).for('update');
  if (allocations.some(a => a.organizationId !== i.organizationId || a.customerId !== i.customerId)) throw new CustomerAccountCreditError('ALLOCATION_MISMATCH','Credit allocations require reconciliation.');
  const remaining = credit.originalAmountCents - allocations.reduce((n,a) => n+a.amountCents,0);
  if (remaining < 0 || (remaining === 0 ? 'fully_applied' : 'active') !== credit.status) throw new CustomerAccountCreditError('CREDIT_INCONSISTENT','Credit balance and status require reconciliation.');
  const {availableCents} = await creditLots(tx,i.organizationId,i.customerId);
  return {creditId:credit.id, sourceType:credit.sourceType, sourceInvoiceId:credit.sourceInvoiceId, currency:credit.currency, status:credit.status, originalAmountCents:credit.originalAmountCents,
    remainingCents:remaining, availableCents, allocations:allocations.map(({organizationId,customerId,...a}) => a)};
}

export async function creditReversalImpact(tx: BillingTransaction, i: LotReversal) {
  await reversalLock(tx,i);
  const lot = await lotImpact(tx,i);
  if (lot.allocations.length) throw new CustomerAccountCreditError('CREDIT_HAS_APPLICATIONS','Reverse its invoice applications before reversing this credit.');
  return {customerId:i.customerId,reason:i.reason.trim(),credit:lot,after:{status:'reversed',remainingCents:0,availableCents:lot.availableCents-lot.remainingCents},invoiceChanges:[]};
}

export async function reverseCustomerCredit(input: LotReversal & {actorUserId:string}, runner:Pick<typeof db,'transaction'>=db) {
  return runner.transaction(async tx=>{
    const impact=await creditReversalImpact(tx,input);
    const [reversed]=await tx.update(customerAccountCredits).set({status:'reversed',reversedAt:new Date(),reversedByUserId:input.actorUserId,reversalReason:impact.reason})
      .where(and(eq(customerAccountCredits.id,input.creditId),eq(customerAccountCredits.organizationId,input.organizationId),eq(customerAccountCredits.customerId,input.customerId),eq(customerAccountCredits.status,'active'))).returning();
    if(!reversed)throw new CustomerAccountCreditError('CREDIT_STALE','Credit changed before reversal.');
    await tx.insert(auditLogs).values({organizationId:input.organizationId,userId:input.actorUserId,actionType:'customer_account_credit_reversed',entityType:'customer_account_credit',entityId:reversed.id,entityName:input.customerId,description:'Reversed customer account credit.',newValues:impact});
    return reversed;
  });
}

async function applicationState(tx:BillingTransaction,i:ApplicationReversal){
  await reversalLock(tx,i);
  const [app]=await tx.select().from(customerAccountCreditApplications).where(and(eq(customerAccountCreditApplications.organizationId,i.organizationId),eq(customerAccountCreditApplications.customerId,i.customerId),eq(customerAccountCreditApplications.id,i.applicationId),eq(customerAccountCreditApplications.status,'active'))).for('update');
  if(!app)throw new CustomerAccountCreditError('APPLICATION_NOT_FOUND','Active customer credit application not found.',404);
  const lot=await lotImpact(tx,{...i,creditId:app.customerAccountCreditId});
  await lockInvoicePaymentContext(tx,i.organizationId,[app.invoiceId]);
  const [invoice]=await tx.select().from(invoices).where(and(eq(invoices.organizationId,i.organizationId),eq(invoices.id,app.invoiceId),eq(invoices.customerId,i.customerId))).for('update');
  if(!invoice)throw new CustomerAccountCreditError('INVOICE_NOT_FOUND','Invoice not found for this customer.',404);
  const rows=await tx.select().from(payments).where(and(eq(payments.organizationId,i.organizationId),eq(payments.invoiceId,invoice.id))).orderBy(payments.id).for('update');
  const settlements=rows.filter(p=>p.customerAccountCreditApplicationId===app.id);
  const payment=settlements[0];
  if(settlements.length!==1 || payment.provider!=='customer_credit' || payment.status!=='succeeded' || payment.amountCents!==app.amountCents || payment.currency!==lot.currency || payment.currency!==invoice.currency)throw new CustomerAccountCreditError('SETTLEMENT_MISMATCH','A matching successful internal credit settlement is required.');
  const entries=rows.map(p=>({id:p.id,status:p.status,amountCents:Number(p.amountCents||0)}));
  const next=computeInvoicePaymentRollup({invoiceTotalCents:Number(invoice.totalCents||0),payments:entries.map(p=>p.id===payment.id?{...p,status:'canceled'}:p)});
  const afterInvoice={amountPaid:cents(next.amountPaidCents),balanceDue:cents(next.amountDueCents),status:getInvoiceFinancialLifecycleStatus({invoiceStatus:invoice.status,rollup:next})};
  const impact={customerId:i.customerId,reason:i.reason.trim(),applicationId:app.id,applicationBatchId:app.applicationBatchId,invoiceId:invoice.id,amountCents:app.amountCents,
    credit:lot,invoice:{version:invoice.invoiceVersion,status:invoice.status,totalCents:invoice.totalCents,amountPaid:invoice.amountPaid,balanceDue:invoice.balanceDue,payments:entries},
    settlement:{id:payment.id,status:payment.status},after:{invoice:afterInvoice,applicationStatus:'reversed',paymentStatus:'canceled',creditStatus:'active',remainingCents:lot.remainingCents+app.amountCents,availableCents:lot.availableCents+app.amountCents}};
  return {invoice,payment,app,impact};
}

export async function applicationReversalImpact(tx:BillingTransaction,i:ApplicationReversal){return (await applicationState(tx,i)).impact;}

export async function reverseCustomerCreditApplication(i:ApplicationReversal & {actorUserId:string},runner:Pick<typeof db,'transaction'>=db){
  return withOperationalEventScope(()=>runner.transaction(async tx=>{
    const {invoice,payment,app,impact}=await applicationState(tx,i);
    const now=new Date();
    await tx.update(customerAccountCreditApplications).set({status:'reversed',reversedAt:now,reversedByUserId:i.actorUserId,reversalReason:impact.reason}).where(and(eq(customerAccountCreditApplications.id,app.id),eq(customerAccountCreditApplications.organizationId,i.organizationId),eq(customerAccountCreditApplications.status,'active')));
    await tx.update(payments).set({status:'canceled',canceledAt:now,updatedAt:now,notes:`${payment.notes||'Customer Account Credit'} — reversed: ${impact.reason}`}).where(and(eq(payments.id,payment.id),eq(payments.organizationId,i.organizationId),eq(payments.invoiceId,invoice.id)));
    const [updated]=await tx.update(invoices).set({...impact.after.invoice,updatedAt:now}).where(and(eq(invoices.id,invoice.id),eq(invoices.organizationId,i.organizationId))).returning();
    await tx.update(customerAccountCredits).set({status:'active'}).where(and(eq(customerAccountCredits.organizationId,i.organizationId),eq(customerAccountCredits.id,impact.credit.creditId)));
    await tx.insert(auditLogs).values({organizationId:i.organizationId,userId:i.actorUserId,actionType:'customer_account_credit_application_reversed',entityType:'customer_account_credit_application',entityId:app.id,entityName:i.customerId,description:'Reversed customer account credit invoice application.',newValues:impact});
    stageInvoiceTransition({organizationId:i.organizationId,invoiceId:invoice.id,previous:invoice,next:updated,origin:'staff'});
    return {applicationId:app.id,invoiceId:invoice.id};
  }),{origin:'staff'});
}
