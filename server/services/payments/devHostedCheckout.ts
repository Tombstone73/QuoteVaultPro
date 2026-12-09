// Native browser checkout from origin/dev (049d334d5). Never register as a chat operation.
import { and, desc, eq, sql } from "drizzle-orm";
import { customerContacts, customers, invoices, payments } from "../../../shared/schema";
import { normalizeInvoiceAccountingDisplay } from "../../../shared/invoiceAccountingDisplay";
import { db } from "../../db";
import { reconcileInvoicePaymentStateInTransaction, refreshInvoiceStatus } from "../../invoicesService";
import { withOperationalEventScope } from "../operationalDependencyEvents";
import { configuredEpsHostedUrls } from "./epsHostedUrls";
import { buildHostedPtkRequest, formatCentsAsEpsAmount, normalizeEpsResponse } from "./epsGatewayClient";
import {
  devHostedCheckoutSupport, mapHostedResultToPaymentStatus, PaymentProviderError,
  validateHostedResultAmount, type RecordHostedResultInput,
} from "./paymentProvider.service";

const {
  requireEpsSettings, assertAmountCanApply, existingPaymentResult, createEpsClient,
  getActiveEpsAccount, asString, insertEpsPayment, audit,
} = devHostedCheckoutSupport;
type Actor = RecordHostedResultInput["actor"];
type ProviderResult = ReturnType<typeof existingPaymentResult>;

async function getInvoiceContext(organizationId: string, invoiceId: string) {
  const [inv] = await db
    .select()
    .from(invoices)
    .where(and(eq(invoices.id, invoiceId), eq(invoices.organizationId, organizationId)))
    .limit(1);
  if (!inv) throw new PaymentProviderError("Invoice not found", "INVOICE_NOT_FOUND", 404);

  const rows = await db
    .select()
    .from(payments)
    .where(and(eq(payments.invoiceId, invoiceId), eq(payments.organizationId, organizationId)))
    .orderBy(desc(payments.createdAt));

  const status = asString((inv as any).status).toLowerCase();
  if (status === "void") throw new PaymentProviderError("Cannot pay a void invoice", "INVOICE_VOID", 400);
  if (Boolean((inv as any).isHistorical)) {
    throw new PaymentProviderError("Historical imported invoices cannot accept EPS payments.", "IMPORTED_INVOICE_LOCKED", 409);
  }

  const normalized = normalizeInvoiceAccountingDisplay({
    ...(inv as any),
    payments: rows.map((payment: any) => ({
      id: payment.id,
      status: payment.status,
      amountCents: Number(payment.amountCents || 0),
      syncStatus: payment.syncStatus,
      externalAccountingId: payment.externalAccountingId,
      qbReconciledAt: payment.qbReconciledAt,
    })),
  });

  return {
    invoice: inv as any,
    paymentRows: rows as any[],
    remainingCents: Math.max(0, Math.round(Number(normalized.displayRemainingCents || 0))),
  };
}

export async function createHostedSession(input: {
  organizationId: string;
  invoiceId: string;
  amountCents: number;
  actor?: Actor;
  idempotencyKey?: string | null;
}): Promise<ProviderResult> {
  const settings = await requireEpsSettings(input.organizationId, "hosted_cnp");
  const { invoice, remainingCents } = await getInvoiceContext(input.organizationId, input.invoiceId);
  assertAmountCanApply(input.amountCents, remainingCents);

  const [existingPending] = await db
    .select()
    .from(payments)
    .where(
      and(
        eq(payments.organizationId, input.organizationId),
        eq(payments.invoiceId, input.invoiceId),
        eq(payments.provider, "eps"),
        eq(payments.status, "pending"),
        eq(payments.epsMode, "hosted_cnp"),
        eq(payments.amountCents, input.amountCents),
      ),
    )
    .orderBy(desc(payments.createdAt))
    .limit(1);

  if (existingPending?.epsHostedPaymentUrl && existingPending?.epsPtk) {
    return existingPaymentResult(existingPending as any);
  }

  const [customer] = invoice.customerId ? await db
    .select()
    .from(customers)
    .where(and(eq(customers.id, invoice.customerId), eq(customers.organizationId, input.organizationId)))
    .limit(1) : [null];
  const [contact] = invoice.contactId ? await db
    .select()
    .from(customerContacts)
    .where(and(eq(customerContacts.id, invoice.contactId), eq(customerContacts.organizationId, input.organizationId)))
    .limit(1) : [null];
  if (!customer && !contact) throw new PaymentProviderError("Invoice billing owner is unavailable.", "INVOICE_BILLING_OWNER_UNAVAILABLE", 409);

  const client = createEpsClient(settings);
  const payload = buildHostedPtkRequest({
    hostedUrls: configuredEpsHostedUrls(),
    accountNumber: getActiveEpsAccount(settings),
    amountCents: input.amountCents,
    ticketId: asString(invoice.displayNumber) || String(invoice.invoiceNumber || invoice.id),
    userId: input.actor?.userName || input.actor?.userId || "TitanOS",
    firstName: contact?.firstName || (customer as any)?.contactFirstName || (customer as any)?.firstName || "",
    lastName: contact?.lastName || (customer as any)?.contactLastName || (customer as any)?.lastName || "",
    email: contact?.email || (customer as any)?.email || null,
    address: contact?.street1 || (customer as any)?.billingAddress || (customer as any)?.address || null,
    zip: contact?.postalCode || (customer as any)?.billingZip || (customer as any)?.zipCode || null,
  });
  const response = await client.getHostedPtk(payload);
  if (!response.ptk) {
    throw new PaymentProviderError("EPS PTK missing from response.", "EPS_PTK_MISSING", 502);
  }
  if (!response.pending) {
    throw new PaymentProviderError(response.responseMessage || "EPS did not return a hosted payment token.", "EPS_PTK_FAILED", 502);
  }

  const hostedPaymentUrl = client.buildHostedPaymentUrl(response.ptk);
  const payment = await insertEpsPayment({
    organizationId: input.organizationId,
    invoiceId: input.invoiceId,
    amountCents: input.amountCents,
    currency: asString(invoice.currency) || "USD",
    method: "credit_card",
    status: "pending",
    mode: "hosted_cnp",
    epsMethod: "creditsale",
    response,
    idempotencyKey: input.idempotencyKey || null,
    hostedPaymentUrl,
    actor: input.actor,
    notes: "EPS hosted payment session pending confirmation",
  });

  await audit({
    organizationId: input.organizationId,
    actor: input.actor,
    actionType: "eps_hosted_session_created",
    entityId: input.invoiceId,
    entityName: String(invoice.invoiceNumber),
    description: "EPS hosted payment session created",
    values: { paymentId: payment.id, amountCents: input.amountCents, hasPtk: true },
  });

  return { payment, response, hostedPaymentUrl };
}

export async function recordHostedResult(input: RecordHostedResultInput): Promise<ProviderResult & { invoice: Record<string, unknown> | null }> {
  const paymentId = asString(input.paymentId);
  const epsTransactionId = asString(input.epsTransactionId);
  const authCode = asString(input.authCode);
  const tokenLast4 = asString(input.tokenLast4);
  const result = input.result;
  const nextStatus = mapHostedResultToPaymentStatus(result);
  const approvedAmountCents = Math.max(0, Math.round(Number(input.approvedAmountCents || 0)));

  if (!paymentId) {
    throw new PaymentProviderError("paymentId is required.", "PAYMENT_ID_REQUIRED", 400);
  }
  if (result === "approved" && !epsTransactionId) {
    throw new PaymentProviderError("EPS transaction id is required.", "EPS_TRANSACTION_ID_REQUIRED", 400);
  }
  if (result === "approved" && !authCode) {
    throw new PaymentProviderError("EPS auth code is required for an approved hosted payment.", "EPS_AUTH_CODE_REQUIRED", 400);
  }
  if (result === "approved" && !/^\d{4}$/.test(tokenLast4)) {
    throw new PaymentProviderError("EPS card last four digits are required for an approved hosted payment.", "EPS_LAST4_REQUIRED", 400);
  }

  const resultRecord = await withOperationalEventScope(() => db.transaction(async (tx) => {
    const [pendingPayment] = await tx
      .select()
      .from(payments)
      .where(and(eq(payments.id, paymentId), eq(payments.organizationId, input.organizationId)))
      .limit(1);

    if (!pendingPayment) {
      throw new PaymentProviderError("Pending EPS payment not found.", "PAYMENT_NOT_FOUND", 404);
    }
    if (
      String((pendingPayment as any).provider || "").toLowerCase() !== "eps" ||
      String((pendingPayment as any).epsMode || "").toLowerCase() !== "hosted_cnp" ||
      String((pendingPayment as any).status || "").toLowerCase() !== "pending"
    ) {
      throw new PaymentProviderError("Only pending EPS hosted payments can be confirmed manually.", "EPS_HOSTED_PAYMENT_NOT_PENDING", 409);
    }
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`invoice-rollup:${pendingPayment.invoiceId}`}))`);

    const [duplicateTransaction] = epsTransactionId
      ? await tx
          .select({ id: payments.id })
          .from(payments)
          .where(
            and(
              eq(payments.organizationId, input.organizationId),
              eq(payments.provider, "eps"),
              eq(payments.providerTransactionId, epsTransactionId),
            ),
          )
          .limit(1)
      : [];

    if (duplicateTransaction) {
      throw new PaymentProviderError("This EPS transaction id has already been recorded.", "EPS_TRANSACTION_DUPLICATE", 409);
    }

    const pendingAmountCents = Math.max(0, Math.round(Number((pendingPayment as any).amountCents || 0)));
    validateHostedResultAmount({
      pendingAmountCents,
      approvedAmountCents,
      result,
      amountOverride: input.amountOverride,
    });

    const now = new Date();
    const amountOverride = result === "approved" && approvedAmountCents !== pendingAmountCents;
    const existingMetadata = ((pendingPayment as any).metadata && typeof (pendingPayment as any).metadata === "object")
      ? (pendingPayment as any).metadata
      : {};
    const nextAmountCents = result === "approved" ? approvedAmountCents : pendingAmountCents;

    const [updated] = await tx
      .update(payments)
      .set({
        status: nextStatus,
        amount: formatCentsAsEpsAmount(nextAmountCents),
        amountCents: nextAmountCents,
        providerTransactionId: epsTransactionId || null,
        epsAuthCode: authCode || null,
        epsTokenLast4: tokenLast4 || null,
        epsResponseCode: asString(input.responseCode) || null,
        epsResponseMessage: asString(input.responseMessage) || null,
        epsApprovedAmountCents: approvedAmountCents,
        metadata: {
          ...existingMetadata,
          eps: {
            ...((existingMetadata as any).eps || {}),
            manualHostedResult: {
              result,
              recordedAt: now.toISOString(),
              recordedByUserId: input.actor?.userId || null,
              amountOverride,
              responseCode: asString(input.responseCode) || null,
              internalNote: asString(input.internalNote) || null,
            },
          },
        } as any,
        notes:
          result === "approved"
            ? `EPS hosted payment manually confirmed from EPS portal${asString(input.internalNote) ? `\n${asString(input.internalNote)}` : ""}`
            : `EPS hosted payment manually marked ${result} from EPS portal${asString(input.internalNote) ? `\n${asString(input.internalNote)}` : ""}`,
        note:
          result === "approved"
            ? `EPS hosted payment manually confirmed from EPS portal${asString(input.internalNote) ? `\n${asString(input.internalNote)}` : ""}`
            : `EPS hosted payment manually marked ${result} from EPS portal${asString(input.internalNote) ? `\n${asString(input.internalNote)}` : ""}`,
        appliedAt: result === "approved" ? now : (pendingPayment as any).appliedAt,
        paidAt: result === "approved" ? now : null,
        succeededAt: result === "approved" ? now : null,
        failedAt: result === "failed" ? now : null,
        canceledAt: result === "canceled" ? now : null,
        syncStatus: result === "approved" ? "pending" : "skipped",
        updatedAt: now,
      } as any)
      .where(
        and(
          eq(payments.id, paymentId),
          eq(payments.organizationId, input.organizationId),
          eq(payments.provider, "eps"),
          eq(payments.status, "pending"),
          eq(payments.epsMode, "hosted_cnp"),
        ),
      )
      .returning();

    if (!updated) {
      throw new PaymentProviderError("Only pending EPS hosted payments can be confirmed manually.", "EPS_HOSTED_PAYMENT_NOT_PENDING", 409);
    }

    const reconciled = await reconcileInvoicePaymentStateInTransaction({
      tx,
      organizationId: input.organizationId,
      invoiceId: String(updated.invoiceId),
    });
    return { payment: updated as any, pendingAmountCents, invoice: reconciled?.updated ?? null };
  }), { origin: 'integration' });

  const updatedPayment = resultRecord.payment;
  // This repeat is now only the existing post-commit workflow-pillar hook; the
  // payment record and persisted invoice rollup were committed together above.
  const updatedInvoice = await refreshInvoiceStatus(String((updatedPayment as any).invoiceId), {
    reconcileOrderAutoClose: result === "approved",
    actorUserId: input.actor?.userId ?? null,
    actorUserName: input.actor?.userName ?? null,
    source: "eps_hosted_payment",
  });
  const invoiceName = String((updatedInvoice as any)?.invoiceNumber || (updatedPayment as any).invoiceId || "");
  const amountOverride = result === "approved" && approvedAmountCents !== resultRecord.pendingAmountCents;
  const auditValues = {
    paymentId: updatedPayment.id,
    epsTransactionId,
    amountCents: Number((updatedPayment as any).amountCents || 0),
    approvedAmountCents,
    responseCode: asString(input.responseCode) || null,
    amountOverride,
  };

  await audit({
    organizationId: input.organizationId,
    actor: input.actor,
    actionType: `eps_hosted_result_${result}`,
    entityId: String((updatedPayment as any).invoiceId),
    entityName: invoiceName,
    description:
      result === "approved"
        ? "EPS hosted payment result manually recorded as approved"
        : `EPS hosted payment result manually recorded as ${result}`,
    values: auditValues,
  });

  if (amountOverride) {
    await audit({
      organizationId: input.organizationId,
      actor: input.actor,
      actionType: "eps_hosted_amount_override",
      entityId: String((updatedPayment as any).invoiceId),
      entityName: invoiceName,
      description: "EPS hosted payment approved amount override recorded",
      values: auditValues,
    });
  }

  const response = normalizeEpsResponse({
    TransactionResult: result === "approved",
    ResponseMsg: asString(input.responseMessage) || result,
    ResponseCode: asString(input.responseCode) || null,
    TransactionID: epsTransactionId || null,
    ApprovedAmount: formatCentsAsEpsAmount(approvedAmountCents),
    AuthCode: authCode || null,
    AccountNum: tokenLast4 || null,
    Method: "creditsale",
  });

  return {
    payment: updatedPayment,
    invoice: (updatedInvoice as any) || null,
    response,
  };
}
