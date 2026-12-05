import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "@jest/globals";

const source = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");

describe("invoice-scoped grouped Stripe refund contract", () => {
  const route = source("server/routes/mvpInvoicing.routes.ts");
  const operation = source('server/operations/stripeRefundRequest.ts');
  const lineage = source("server/services/stripePaymentLineage.service.ts");
  const recovery = source("server/services/stripeRefundRecovery.service.ts");
  const reconciliation = source("server/services/stripePaymentReconciliationService.ts");

  test("retains the established invoice-payment refund route and idempotency reservation", () => {
    expect(route).toContain("/api/invoices/:invoiceId/payments/:paymentId/stripe/refund");
    expect(operation).toContain("stripeRefundIdempotencyKey({originalPaymentId:i.paymentId,requestId:i.requestId})");
    expect(operation).toContain("stripe-refund:${a.organizationId}:${i.paymentId}");
    expect(operation).toContain("payment_intent:stripePaymentIntentId,amount:amountCents");
  });

  test("falls back from a grouped child allocation to its parent batch without copying provider identity to siblings", () => {
    expect(lineage).toContain("resolveStripeRefundProviderLineage");
    expect(lineage).toContain("payment.customerPaymentBatchId");
    expect(lineage).toContain("customerPaymentBatches.stripePaymentIntentId");
    expect(operation).toContain("resolveStripeRefundProviderLineage(db,{organizationId,payment})");
    expect(operation).toContain("intent.metadata.customerPaymentBatchId===lineage.batch.id");
  });

  test("keeps refund capacity and local effects scoped to the selected child payment and invoice", () => {
    expect(operation).toContain("originalPayment:{...payment,stripePaymentIntentId:lineage.paymentIntentId}");
    expect(operation).toContain("eq(stripeRefundRequests.paymentId,i.paymentId)");
    expect(operation).toContain("eq(payments.invoiceId,i.invoiceId)");
    expect(operation).toContain("validateStripeRefundAmount(i.amountCents,balance.remainingCents)");
    expect(operation).not.toContain("proportional refund");
  });

  test("recovery and signed refund reconciliation resolve the original child payment rather than fabricating sibling reversals", () => {
    expect(recovery).toContain("resolveStripeRefundProviderLineage(runner, { organizationId, payment })");
    expect(reconciliation).toContain('lineage?.source === "customer_payment_batch" && effect === "refunded"');
    expect(reconciliation).toContain("Grouped Stripe refund does not match a durable invoice refund request.");
    expect(reconciliation).toContain("eq(payments.id, refundRequest.paymentId)");
    expect(reconciliation).toContain("originalPaymentId: payment.id");
  });
});
